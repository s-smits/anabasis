#!/usr/bin/env bun
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { lastAt } from "#skills/main/logs.ts";
import { eventsOf, type LogEvent } from "#src/kernel/log.ts";
import { lastReports } from "#src/kernel/reports.ts";
import { sha256 } from "#src/meta/digest.ts";
import { asRecord, isNumber, type JsonObject } from "#src/meta/json-shape.ts";
import { HOUR_MS, plural } from "#src/meta/text.ts";
import { existsSync, readdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { mainTree } from "#src/meta/git.ts";
import { basename, join } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { stillRunning } from "#tools/runs/receipt.ts";
import {
  domainOf,
  everyRun,
  logEvents,
  processes,
  promptOpeningOf,
  readable,
  type Run,
} from "#tools/runs/registry.ts";
import { DRIVER, type Progress, progressOf, triggerOf } from "#tools/runs/summary.ts";
import { openForecasts, outcomesOf } from "#tools/wri/findings.ts";
import DOMAINS from "#tools/runs/domains.json" with { type: "json" };

const FORGOTTEN_DAYS = 14;
const USAGE = `usage: bun ${DRIVER} due [<part> ...] [--days 2]`;

type Row = Progress & { readonly name: string };

function held<T>(path: string, reader: (path: string) => T, lenient = false): T | null {
  try {
    return reader(path);
  } catch (cause) {
    if (!lenient && existsSync(path)) throw cause;
    return null;
  }
}

interface Forecast {
  readonly path: string;
  readonly open: readonly string[] | null;
  readonly unread: readonly string[];
}

const tallyOf = (scored: JsonObject | null): string =>
  scored === null
    ? "without a score"
    : [scored.wins, scored.losses, scored.ties].map((n) => (isNumber(n) ? String(n) : "?")).join("-");

function writtenFor(folder: string, name: string): { readonly path: string; readonly written: string } {
  const named = `\`${name}\``;
  const own = join(folder, `${name}.md`);
  const text = (path: string) => readFileSync(path, "utf8");
  const path = existsSync(own)
    ? own
    : ((existsSync(folder) ? readdirSync(folder) : [])
        .filter((file) => file.endsWith(".md"))
        .map((file) => join(folder, file))
        .find((file) =>
          text(file)
            .split("\n")
            .some((line) => line.startsWith("Runs: ") && line.includes(named)),
        ) ?? own);
  return { path, written: existsSync(path) ? text(path) : "" };
}

export function forecastOf(folder: string, name: string, events: readonly LogEvent[]): Forecast {
  const named = `\`${name}\``;
  const { path, written } = writtenFor(folder, name);
  const lines = written.split("\n");
  return {
    path,
    open: outcomesOf(written).size === 0 ? null : openForecasts(written, events.length),
    unread: lastReports(events).flatMap(({ session, data }) =>
      lines.some((line) => line.startsWith(`Read ${session} of ${named}`))
        ? []
        : [`${session} ${tallyOf(asRecord(data.scored))}`],
    ),
  };
}

export function unfrozen(events: readonly LogEvent[]): string | null {
  const drafts = eventsOf(events, "draft.finished").length;
  return drafts === 0 || eventsOf(events, "contract.frozen").length > 0
    ? null
    : `${plural(drafts, "drafting session")} ended without an accepted exam`;
}

export function stepOf(
  row: Pick<Row, "name" | "live" | "ablationPaused" | "compared">,
  trigger: string | null,
  { path, open, unread }: Forecast,
): string | null {
  const file = join("predictions", basename(path));
  if (unread.length > 0)
    return `read · ${row.name} · ${unread.join(", ")} · no "Read" line for it in ${file}`;
  if (row.live && row.ablationPaused !== true)
    return row.compared === 0 && trigger !== null
      ? `look · ${row.name} · ${trigger}, no comparison yet`
      : null;
  if (open === null ? row.compared === 0 : open.length === 0) return null;
  const left = open === null ? "no forecast this command can read" : `${open.join(", ")} still open`;
  return `settle · ${row.name} · ${trigger ?? "closed"} · ${left} in ${file}`;
}

const isCounted = (run: Run) => run.seed !== true && !/^(?:test|sim)-/u.test(run.name);

export function longRested(folder: string, name: string): string[] {
  const { path, written } = writtenFor(folder, name);
  const open = openForecasts(written, 0);
  return open.length === 0
    ? []
    : [`settle · ${name} · closed · ${open.join(", ")} still open in ${join("predictions", basename(path))}`];
}

function stepsDue(args: CommandArgs, repo: string, known: readonly Run[]) {
  const [now, days, running] = [Date.now(), args.int("days") ?? 2, processes()];
  const folder = join(mainTree(repo), ".ana", "wri", "predictions");
  return known.filter(isCounted).flatMap((run) => {
    const [last, live] = [held(run.path, lastAt), stillRunning(run, running)];
    const rested = last === null || live ? 0 : (now - Date.parse(last)) / (24 * HOUR_MS);
    if (last === null || rested >= Math.max(days, FORGOTTEN_DAYS)) return [];
    if (rested >= days)
      return longRested(folder, run.name).map((step) => ({ path: run.path, name: run.name, live, step }));
    const events = held(run.path, logEvents);
    if (events === null) return [];
    const row = progressOf({ name: run.name, live }, events, now);
    const step = stepOf(row, unfrozen(events) ?? triggerOf(row), forecastOf(folder, run.name, events));
    return [{ path: run.path, name: run.name, live, step }];
  });
}

export const LAUNCH_TEXTS: ReadonlyMap<string, string> = new Map(
  Object.entries(DOMAINS).map(([domain, { prompt }]) => [domain, prompt]),
);

export function promptDrift(
  known: readonly Run[],
  texts: ReadonlyMap<string, string>,
  lenient = false,
): string[] {
  const openings = known.flatMap((run) => {
    if (!isCounted(run) || !texts.has(domainOf(run.name))) return [];
    const opening = held(run.path, promptOpeningOf, lenient);
    if (opening === null) return [];
    if (opening.project !== null && domainOf(opening.project) !== domainOf(run.name)) return [];
    return [{ name: run.name, ...opening }];
  });
  return [...texts].flatMap(([domain, prompt]) => {
    const newest = openings
      .filter(({ name }) => domainOf(name) === domain)
      .toSorted((a, b) => b.opened - a.opened)[0];
    const next = sha256(prompt);
    return newest === undefined || newest.promptHash === next
      ? []
      : [
          `prompt-drift · ${domain} · the text to launch (${next.slice(0, 10)}) is not the one ${newest.name} opened with (${newest.promptHash.slice(0, 10)}): name the change the operator approved before launching`,
        ];
  });
}

function main(args: CommandArgs): number {
  const [repo, [verb, ...parts]] = [runtimeProcess.cwd(), args.positionals];
  if (verb !== "due") args.die(USAGE);
  const [all, own] = [everyRun(repo), new Set(readable(repo).map(({ path }) => path))];
  const known = stepsDue(args, repo, all);
  const shown = known.filter(
    ({ path, name }) => own.has(path) && (parts.length === 0 || parts.some((p) => name.includes(p))),
  );
  const steps = shown.flatMap(({ step }) => step ?? []);
  const live = shown.filter((each) => each.live).length;
  console.log(`${String(steps.length)} step(s) due · ${String(live)} run(s) live`);
  const texts = [...LAUNCH_TEXTS].filter(
    ([domain]) => parts.length === 0 || parts.some((p) => p.includes(domain)),
  );
  for (const line of [...steps, ...promptDrift(all, new Map(texts))]) console.log(line);
  return 0;
}

if (import.meta.main) {
  await runCommand({ name: "wri2p2", usage: USAGE, options: { days: "int" }, positionals: [0, 64] }, main);
}
