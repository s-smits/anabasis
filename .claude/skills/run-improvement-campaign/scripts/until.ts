#!/usr/bin/env bun
import { type CommandArgs, CommandFailure, runCommand } from "#skills/main/cli.ts";
import { campaignName } from "#skills/main/logs.ts";
import { isAblationPaused } from "#src/campaign/opening.ts";
import { type EventKind, eventsOf, isKind, type LogEvent } from "#src/kernel/log.ts";
import { effectiveEndedOf } from "#src/kernel/reports.ts";
import { resolve } from "#src/meta/path.ts";
import { HOUR_MS, MINUTE_MS } from "#src/meta/text.ts";
import { logEvents } from "#tools/runs/registry.ts";
import { PROMOTED, REPORTED } from "#tools/runs/summary.ts";
import { launchOf, stateOf } from "#tools/runs/receipt.ts";
import { logAcross } from "#tools/runs/snapshots.ts";

type BoundSpec = { readonly kind: EventKind; readonly target: number | "next" };
type Wait = {
  readonly bound: { readonly kind: EventKind; readonly count: number } | null;
  readonly hours: number | null;
  readonly quiet: number | null;
  readonly say: string | null;
};

const POLL_MS = 30_000;
const MAX_READ_FAILS = 10;
const USAGE =
  "usage: until.ts <log | folder | name> [--at <kind>[:<count>|next]] [--quiet <minutes>] [--hours <n>] [--say <text>]";

function boundOf(text: string): BoundSpec {
  const [kind = "", count = "1"] = text.split(":");
  if (!isKind(kind)) throw new Error(`--at ${text}: ${kind} is no event kind`);
  if (count === "next") return { kind, target: "next" };
  if (!/^[1-9]\d*$/u.test(count)) {
    throw new Error(`--at ${text}: the count is a whole number >= 1 or "next"`);
  }
  return { kind, target: Number(count) };
}

function untilLine(log: string, events: readonly LogEvent[], wait: Wait, now: number): string | null {
  const name = campaignName(log);
  const launched = launchOf(log, events);
  const { bound, hours, quiet, say } = wait;
  const count = bound === null ? 0 : eventsOf(events, bound.kind).length;
  const opened = eventsOf(events, "campaign.opened")[0]?.event.at;
  const since = opened === undefined ? null : (now - Date.parse(opened)) / HOUR_MS;
  const ablationPaused = isAblationPaused(events);
  const state = stateOf(events, { writing: true, kept: false }, now, launched.index, launched.at);
  const silent = state.kind === "quiet" ? (now - state.since) / MINUTE_MS : 0;
  const why = [
    bound !== null && count >= bound.count ? `${String(bound.count)} ${bound.kind}` : null,
    effectiveEndedOf(events) !== null ? "an ending before any bound" : null,
    ablationPaused ? "an ablation pause before any bound" : null,
    quiet !== null && silent >= quiet ? `${String(quiet)} minutes without a new event` : null,
    hours !== null && since !== null && since >= hours
      ? `${String(hours)} raw hours with no bound reached`
      : null,
  ].find((reason) => reason !== null);
  if (why === undefined) return null;
  const promos = eventsOf(events, PROMOTED).length;
  const compared = eventsOf(events, REPORTED).length;
  const counted = bound === null ? "" : `; ${String(count)} ${bound.kind}`;
  const summary = ` (${String(promos)} promoted in ${String(compared)} compared, ${String(events.length)} events)`;
  const raw = since === null ? "no opening in the log" : `${since.toFixed(1)} raw hours since it opened`;
  const at = `${new Date(now).toISOString().slice(0, 16)}Z`;
  const decision = ablationPaused
    ? " The run rests on --ablation: read its comparisons and settle its forecasts."
    : bound?.kind === PROMOTED || bound?.kind === REPORTED
      ? " Read the comparison and settle the forecasts it can settle, then continue or pause."
      : "";
  return `UNTIL (automated, not operator input) at ${at}: ${name} reached ${why}${counted}${summary}; ${raw}.${decision}${say === null ? "" : ` ${say}`}`;
}

function pollLog(
  log: string,
  prev: { readonly sig: string; readonly events: LogEvent[] },
): { readonly sig: string; readonly events: LogEvent[] } | null {
  try {
    const file = Bun.file(log);
    const sig = `${String(file.size)}:${String(file.lastModified)}`;
    if (sig === prev.sig && prev.events.length > 0) return prev;
    const events = logEvents(log);
    return { sig, events };
  } catch {
    return null;
  }
}

if (import.meta.main) {
  await runCommand(
    {
      name: "until",
      usage: USAGE,
      options: { at: "text", hours: "number", quiet: "number", say: "text" },
      positionals: 1,
    },
    async (args: CommandArgs) => {
      const at = args.value("at");
      const hours = args.number("hours");
      const quiet = args.number("quiet");
      const spec = at === null ? null : boundOf(at);
      if (hours !== null && !(hours > 0)) args.die("--hours must be a number above 0");
      if (quiet !== null && !(quiet > 0)) args.die("--quiet must be a number above 0");
      if (spec === null && hours === null && quiet === null) args.die("name --at, --quiet or --hours");
      const log = resolve(await logAcross(args.positionals[0] ?? ""));
      if (log.includes("/data/runs/"))
        args.die(`${log} is a copy nobody writes to: wait on the host that writes the log`);
      let state = pollLog(log, { sig: "", events: [] });
      if (state === null || state.events.length === 0) {
        throw new CommandFailure(`${log} holds no readable event`);
      }
      const initial = spec === null ? 0 : eventsOf(state.events, spec.kind).length;
      const bound =
        spec === null ? null : { kind: spec.kind, count: spec.target === "next" ? initial + 1 : spec.target };
      const wait: Wait = { bound, hours, quiet, say: args.value("say") };
      let misses = 0;
      for (;;) {
        const next = pollLog(log, state);
        if (next === null) {
          misses += 1;
          if (misses >= MAX_READ_FAILS) {
            throw new CommandFailure(
              `${log} stayed unreadable for ${String(misses)} consecutive checks (ENOENT or partial write)`,
            );
          }
          await Bun.sleep(POLL_MS);
          continue;
        }
        misses = 0;
        state = next;
        const line = untilLine(log, state.events, wait, Date.now());
        if (line !== null) return console.log(line);
        await Bun.sleep(POLL_MS);
      }
    },
  );
}
