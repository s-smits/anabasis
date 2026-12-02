/**
 * Run liveness, state fold, remote observations, stderr tailing, and live campaign/seat listing
 * shared by pulse, alerts, keeper, placement, usage, and view.
 */
import { Type } from "typebox";
import { Value } from "typebox/value";
import { SEATS } from "#src/campaign/opening.ts";
import { pauseSince } from "#src/campaign/signal.ts";
import { type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { endingOf } from "#src/kernel/reports.ts";
import { boundText } from "#src/meta/bounded-text.ts";
import { existsSync, lstatSync, readdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { isNumber, isString } from "#src/meta/json-shape.ts";
import { keysIf } from "#src/meta/optional-key.ts";
import { dirname, join } from "#src/meta/path.ts";
import { parseArgs } from "#src/meta/process.ts";
import { hasText } from "#src/meta/text.ts";
import { remember } from "./pulse-readers.ts";
import { lastLaunch } from "./receipt.ts";
import {
  flagOf,
  HERE,
  keepers,
  ownArgs,
  processes,
  type Run,
  type Running,
  runs,
  SEAT,
  writers,
} from "./registry.ts";

interface Observation {
  readonly open: boolean;
  readonly kept?: boolean;
  readonly stderr: string | null;
  readonly wholeBytes?: number;
}

export interface Life {
  readonly writing: boolean;
  readonly kept: boolean;
}

export interface Live {
  readonly name: string;
  readonly login: string | null;
  readonly host: string;
  readonly unwritten?: true;
}

interface Wait {
  readonly for: string;
  readonly until: number;
}

export type RunState =
  | { readonly kind: "live"; readonly kept: boolean }
  | { readonly kind: "waiting"; readonly kept: boolean; readonly wait: Wait }
  | { readonly kind: "quiet"; readonly kept: boolean; readonly since: number }
  | { readonly kind: "kept"; readonly ending?: typeof GOES_ON }
  | { readonly kind: "ended"; readonly ending: string }
  | { readonly kind: "stopped"; readonly pause?: { readonly at: string; readonly why: string } };

export const GOES_ON = "environment";
export const CODEX = "codex";

const OBSERVATION = "observation.json";
const QUIET_MS = 20 * 60_000;
const WAIT_BOUND_MS = 60 * 60_000;
const SEAT_OPTIONS = Object.fromEntries(
  [...SEATS, "solver"].map((name) => [name, { type: "string" as const }]),
);
const LIVE_SCHEMA = Type.Array(
  Type.Object({
    name: Type.String(),
    login: Type.Union([Type.String(), Type.Null()]),
    unwritten: Type.Optional(Type.Unknown()),
  }),
);

export async function stderrTail(log: string): Promise<string | null> {
  const folder = dirname(log);
  const newest = readdirSync(folder)
    .filter((file) => /^launch-.*\.err$/.test(file))
    .map((file) => ({ path: join(folder, file), stat: lstatSync(join(folder, file)) }))
    .filter((file) => file.stat.isFile())
    .toSorted((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)[0];
  if (newest === undefined) return null;
  const tail = await Bun.file(newest.path)
    .slice(Math.max(0, newest.stat.size - 8192), newest.stat.size)
    .text();
  return boundText(tail, 2048, "tail", 20).shown;
}

export const keepObservation = (folder: string, observation: Observation) =>
  remember(join(folder, OBSERVATION), capturedJsonStringify(observation));

export function observationAt(folder: string): Observation | null {
  const stored = join(folder, OBSERVATION);
  return existsSync(stored) ? parseJsonAs<Observation>(readFileSync(stored, "utf8")) : null;
}

function observationOf(run: Run): Observation | null {
  return run.archived !== undefined && run.archived !== HERE ? observationAt(dirname(run.path)) : null;
}

export function lifeOf(run: Run, running: readonly Running[]): Life {
  const seen = observationOf(run);
  return seen === null
    ? { writing: writers(run, running).length > 0, kept: keepers(run.name, running).length > 0 }
    : { writing: seen.open, kept: seen.kept === true };
}

export const stillRunning = (run: Run, running: readonly Running[]): boolean => {
  const { writing, kept } = lifeOf(run, running);
  return writing || kept;
};

function waitOf({ at, kind, data }: LogEvent): Wait | null {
  if (kind !== "campaign.waited" || !isString(data.for)) return null;
  const until = isString(data.until)
    ? Date.parse(data.until)
    : Date.parse(at) + (isNumber(data.ms) ? data.ms : WAIT_BOUND_MS);
  return { for: data.for, until };
}

export function stateOf(events: readonly LogEvent[], life: Life, now: number, launched = 0): RunState {
  if (!life.writing) {
    const ending = endingOf(events);
    const pause = ending === null ? pauseSince(events, launched) : undefined;
    if (pause !== undefined) {
      return {
        kind: "stopped",
        pause: { at: pause.at, why: isString(pause.data.why) ? pause.data.why : "a pause" },
      };
    }
    if (life.kept && ending === GOES_ON) return { kind: "kept", ending };
    if (life.kept && ending === null) return { kind: "kept" };
    return ending === null ? { kind: "stopped" } : { kind: "ended", ending };
  }
  const ends = events.slice(launched).flatMap((event) => waitOf(event)?.until ?? []);
  const at = events.findLastIndex(
    ({ kind, data }) => !kind.endsWith(".call") && !(kind.endsWith(".turn") && data.stopReason === "error"),
  );
  const standing = at >= launched ? events[at] : undefined;
  const wait = standing === undefined ? null : waitOf(standing);
  if (wait !== null && wait.until > now) return { kind: "waiting", kept: life.kept, wait };
  const since = Math.max(Date.parse(events.at(-1)?.at ?? ""), ...ends);
  return now - since > QUIET_MS
    ? { kind: "quiet", kept: life.kept, since }
    : { kind: "live", kept: life.kept };
}

export function launchedIn(run: Run, events: readonly LogEvent[]): number {
  const kept = lastLaunch(run.path);
  const at =
    kept === undefined ? 0 : events.findIndex((event) => Date.parse(event.at) >= Date.parse(kept.at));
  return at === -1 ? events.length : at;
}

export const runState = (
  run: Run,
  events: readonly LogEvent[],
  running: readonly Running[],
  now = Date.now(),
): RunState => stateOf(events, lifeOf(run, running), now, launchedIn(run, events));

export async function runReason(run: Run, state: RunState): Promise<string[]> {
  if (state.kind === "waiting") {
    return [`waiting for ${state.wait.for} until ${new Date(state.wait.until).toISOString()}`];
  }
  if (state.kind === "live" || state.kind === "ended") return [];
  if (state.kind === "stopped" && state.pause !== undefined) {
    return [`stopped by a pause left at ${state.pause.at} (${state.pause.why})`];
  }
  const said =
    state.kind === "quiet"
      ? `quiet since ${new Date(state.since).toISOString()}`
      : `process gone without a campaign ending${state.kind === "kept" ? "; its keeper starts it again" : ""}`;
  const remote = run.archived !== undefined && run.archived !== HERE;
  const stderr = remote ? observationOf(run)?.stderr : await stderrTail(run.path);
  return hasText(stderr) ? [said, `newest stderr:\n${stderr}`] : [said];
}

export function seatFlagsOf(flags: readonly string[]): Record<string, string | undefined> {
  const { values } = parseArgs({
    args: [...flags],
    options: SEAT_OPTIONS,
    allowNegative: true,
    strict: false,
  });
  return Object.fromEntries(
    Object.entries(values).flatMap(([key, value]) =>
      key in SEAT_OPTIONS && isString(value) ? [[key, value]] : [],
    ),
  );
}

export const payerOf = (login: string | undefined, flags: readonly string[]): string | undefined =>
  login ??
  (Object.values(seatFlagsOf(flags)).some((value) => isString(value) && value.startsWith("openai-codex/"))
    ? CODEX
    : undefined);

export function seatsIn(table: readonly { readonly args: readonly string[] }[], host: string): Live[] {
  const seats = table.flatMap(({ args }) => {
    const own = ownArgs(args);
    const flag = (name: string) => flagOf(own, name) ?? null;
    const name = flag("--name");
    return own.some((arg) => arg.endsWith(SEAT)) && own.includes("start") && name !== null
      ? [{ name, login: flag("--login"), host }]
      : [];
  });
  return [...new Map(seats.map((seat) => [seat.name, seat])).values()];
}

export function liveHere(host = "here", running = processes(), found = runs()): Live[] {
  const seats = seatsIn(running, host);
  const live = found
    .filter((run) => !seats.some(({ name }) => name === run.name))
    .flatMap((run) => {
      const { writing, kept } = lifeOf(run, running);
      if (!writing && !kept) return [];
      if (!writing && runState(run, read(run.path, TRACE_KINDS), running).kind !== "kept") return [];
      const launch = lastLaunch(run.path);
      const login = payerOf(launch?.login, launch?.flags ?? []) ?? null;
      return [{ name: run.name, login, host, ...keysIf(!writing, () => ({ unwritten: true as const })) }];
    });
  return [...live, ...seats];
}

export function countedAgainst(live: readonly Live[], name: string): Live[] {
  const kept = live.some((run) => run.name === name && run.unwritten === true);
  return live.filter((run) => run.name !== name && !(kept && run.unwritten === true && run.name > name));
}

export function liveOf(host: string, lines: readonly string[] | null): Live[] | null {
  if (lines === null) return null;
  try {
    const value = capturedJsonParse(lines.join("\n"));
    if (!Value.Check(LIVE_SCHEMA, value)) return null;
    return value.map(({ name, login, unwritten }) => ({
      name,
      login,
      host,
      ...keysIf(unwritten === true, () => ({ unwritten: true as const })),
    }));
  } catch {
    return null;
  }
}
