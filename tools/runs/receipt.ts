import { Type } from "typebox";
import { Value } from "typebox/value";
import { AGENT_ROLES } from "#src/campaign/opening.ts";
import { pauseWaitMs, pendingSignals, reachedPausesSince } from "#src/campaign/signal.ts";
import { eventsOf, type LogEvent, logIndexAt, readCompact, TRACE_KINDS } from "#src/kernel/log.ts";
import { effectiveEndedOf } from "#src/kernel/reports.ts";
import { boundText } from "#src/meta/bounded-text.ts";
import {
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe } from "#src/meta/git.ts";
import { capturedJsonParse, capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asString, isNumber, isString } from "#src/meta/json-shape.ts";
import { keysIf } from "#src/meta/optional-key.ts";
import { dirname, join } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { capturedSpawn, parseArgs } from "#src/meta/process.ts";
import { compareCodeUnits, hashJsonValue } from "#src/meta/stable-json.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { hasText } from "#src/meta/text.ts";
import { toolchainPathDirs } from "#src/sandbox/policy.ts";
import { flagOf, HERE, keepers, ownArgs, processes, remember, runs, SEAT, writers } from "./registry.ts";
import type { Run, Running } from "./registry.ts";

interface Wait {
  readonly for: string;
  readonly until: number;
}
export interface WaitOwner {
  readonly role: "builder" | "examiner" | "reviewer" | "solver";
  readonly id: string;
}
interface StandingWait {
  readonly wait: Wait;
  readonly owner: WaitOwner | null;
}

const OWNER_FIELDS = [
  ["solve", "solver"],
  ["referee", "reviewer"],
  ["exam", "examiner"],
  ["build", "builder"],
] as const;
const solveOf = (attempt: string): string => attempt.replace(/-\d+$/u, "");

function ownerOf({ data }: LogEvent): WaitOwner | null {
  for (const [field, role] of OWNER_FIELDS) {
    const id = asString(data[field]);
    if (id !== null) return { role, id };
  }
  return null;
}

function goesOn(owner: WaitOwner | null, event: LogEvent): boolean {
  const { kind, data } = event;
  if (owner === null || kind === "campaign.ended") return true;
  if (owner.role === "builder") return kind.startsWith("build.");
  if (owner.role === "examiner") return kind.startsWith("exam.") || kind.startsWith("draft.");
  if (
    (kind === "comparison.reported" &&
      data.abandoned !== true &&
      (isString(data.session) || isString(data.comparison))) ||
    kind === "build.finished"
  )
    return true;
  return owner.role === "reviewer"
    ? data.reader === owner.id
    : kind === "solve.started" && solveOf(asString(data.solve) ?? "") === solveOf(owner.id);
}

export function standingWaits(launchEvents: readonly LogEvent[]): StandingWait[] {
  let waits: StandingWait[] = [];
  for (const event of launchEvents) {
    const { at, kind, data } = event;
    if (kind === "campaign.word" || kind.endsWith(".call")) continue;
    if (kind.endsWith(".turn") && data.stopReason === "error") continue;
    if (kind !== "campaign.waited") waits = waits.filter(({ owner }) => !goesOn(owner, event));
    else if (isString(data.for) && isNumber(data.ms)) {
      waits.push({ wait: { for: data.for, until: Date.parse(at) + data.ms }, owner: ownerOf(event) });
    }
  }
  return waits;
}

const standingWait = (launchEvents: readonly LogEvent[]): Wait | null =>
  standingWaits(launchEvents)
    .map(({ wait }) => wait)
    .toSorted((a, b) => a.until - b.until)
    .at(-1) ?? null;

export { effectiveEndedOf } from "#src/kernel/reports.ts";

interface Asked {
  readonly holds: readonly string[];
  readonly has: readonly string[];
}

export interface Receipt {
  readonly at: string;
  readonly pid: number;
  readonly flags: readonly string[];
  readonly envFile: string | null;
  readonly commit: string;
  readonly dirty: boolean;
  readonly load: number;
  readonly cores: number;
  readonly bun?: string;
  readonly login?: string;
  readonly python?: HostPython | null;
}

export interface HostPython {
  readonly version: string;
  readonly packages: readonly string[];
}

const RECEIPT = /^launch-(.+)\.json$/u;
const SHOWN = 3;
const SHOWN_CHARS = 40;
const CODE = ["src", "tools", "packages"];
export const PYTHON_PROBE = `import importlib, importlib.metadata as m, json, re, sys
found = {}
for d in m.distributions():
    try: name, version = d.metadata["Name"], d.version
    except Exception: continue
    if name: found.setdefault(re.sub("[-_.]+", "-", name).lower(), []).append((name, version))
def named(many):
    name, version = many[0]
    if len(many) > 1:
        try: version = importlib.import_module(name.replace("-", "_")).__version__
        except Exception: pass
    return name + "==" + version
print(json.dumps([sys.version.split()[0], [named(many) for many in found.values()]]))`;
const PYTHON_SECONDS = 10;
const runOf = (session: string) => Number(/^run-(\d+)$/u.exec(session)?.[1] ?? 0);

export function hostPython(dirs: readonly string[] = toolchainPathDirs()): HostPython | null {
  const path = dirs.map((dir) => join(dir, "python3")).find((file) => existsSync(file));
  if (path === undefined) return null;
  const { exitCode, stdout } = runSync([path, "-I", "-c", PYTHON_PROBE], { timeout: PYTHON_SECONDS * 1000 });
  return exitCode === 0 ? pythonIn(decodeOutput(stdout)) : null;
}

export function pythonIn(said: string): HostPython | null {
  try {
    const [version, packages] = parseJsonAs<[string, string[]]>(said);
    return { version, packages: packages.toSorted(compareCodeUnits) };
  } catch {
    return null;
  }
}

function flagsOf({ flags }: Receipt): Map<string, string | true> {
  const named = new Map<string, string | true>();
  for (const [at, word] of flags.entries()) {
    if (!word.startsWith("-")) continue;
    const [name = word, inline] = word.split(/=(.*)/su);
    const next = flags[at + 1];
    named.set(name, inline ?? (next === undefined || next.startsWith("-") ? true : next));
  }
  return named;
}

function shown(name: string, value: string | true): string {
  if (value === true) return "";
  const hidden = /env|login/u.test(name) || /[/~\\\s]|^\./u.test(value) || value.length > SHOWN_CHARS;
  return hidden ? " (not shown)" : ` ${value}`;
}

function flagLines(launch: Receipt, before: Receipt | undefined): string[] {
  const now = flagsOf(launch);
  if (before === undefined) return [`  flags ${[...now.keys()].join(" ") || "none"}`];
  const was = flagsOf(before);
  const moved = [
    ...[...now].flatMap(([name, value]) =>
      was.has(name)
        ? was.get(name) === value
          ? []
          : [`${name}${shown(name, value) || " now bare"} (changed)`]
        : [`added ${name}${shown(name, value)}`],
    ),
    ...[...was.keys()].filter((name) => !now.has(name)).map((name) => `dropped ${name}`),
  ];
  return [
    `  ${launch.login === before.login ? "same login" : "login changed"}; flags ${moved.length === 0 ? "as before" : moved.join(", ")}`,
  ];
}

function pythonLines({ python }: Receipt): string[] {
  if (python === undefined) return [];
  if (python === null) return ["  no python3 answered on the wall's path"];
  return [
    `  python ${python.version}, ${String(python.packages.length)} packages ${hashJsonValue(python.packages).slice(0, 8)}`,
  ];
}

export function writeReceipt(log: string, session: string, receipt: Receipt): void {
  writeFileSync(join(dirname(log), `launch-${session}.json`), `${capturedJsonStringify(receipt, null, 2)}\n`);
}

const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?Z$/u;

export function parseReceiptTimestamp(raw: unknown): number | null {
  if (!isString(raw)) return null;
  const match = ISO_UTC.exec(raw);
  if (match === null) return null;
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return null;
  const head = `${match[1] ?? ""}-${match[2] ?? ""}-${match[3] ?? ""}T${match[4] ?? ""}:${match[5] ?? ""}:${match[6] ?? ""}`;
  return new Date(ms).toISOString().startsWith(head) ? ms : null;
}

export function receipts(log: string): (Receipt & { readonly session: string })[] {
  const folder = dirname(log);
  if (!existsSync(folder)) return [];
  const canonFolder = realpathSync(folder);
  return readdirSync(folder)
    .flatMap((file) => {
      const session = RECEIPT.exec(file)?.[1];
      if (session === undefined) return [];
      const full = join(folder, file);
      if (!containsPath(realpathSync(full), canonFolder)) {
        throw new Error(`${full} escapes ${folder}`);
      }
      return [{ ...parseJsonAs<Receipt>(readFileSync(full, "utf8")), session }];
    })
    .toSorted((a, b) => compareCodeUnits(a.at, b.at) || runOf(a.session) - runOf(b.session));
}

export const lastLaunch = (log: string) =>
  receipts(log).findLast(({ session }) => session.startsWith("run-"));

export const unlaunchedSeed = (run: Pick<Run, "path" | "seed">): boolean =>
  run.seed === true && lastLaunch(run.path) === undefined;

export const nextRun = (log: string): string =>
  `run-${String(receipts(log).filter(({ session }) => session.startsWith("run-")).length + 1)}`;

export function launchRun(
  command: readonly string[],
  log: string,
  { cwd, env }: { cwd: string; env: Readonly<Record<string, string | undefined>> },
): { pid: number; err: string } {
  const out = join(dirname(log), `launch-${nextRun(log)}`);
  const child = capturedSpawn([...command], {
    cwd,
    env,
    detached: true,
    stdin: "ignore",
    stdout: openSync(`${out}.out`, "a"),
    stderr: openSync(`${out}.err`, "a"),
  });
  child.unref();
  return { pid: child.pid, err: `${out}.err` };
}

export function sources(log: string, repo: string, fixes: readonly string[]): string[] {
  const launches = receipts(log);
  if (launches.length === 0) {
    return ["no launch receipt: every round here was started by hand, and its commit is on no record"];
  }
  return launches.flatMap((launch, at) => {
    const branches = (
      gitMaybe(
        repo,
        "for-each-ref",
        "--contains",
        launch.commit,
        "--format=%(refname:lstrip=2)",
        "refs/remotes",
        "refs/tags",
      ) ?? ""
    )
      .split("\n")
      .filter((line) => line !== "" && !line.endsWith("/HEAD"));
    const more = branches.length > SHOWN ? ` and ${String(branches.length - SHOWN)} more` : "";
    const published =
      branches.length === 0 ? "on no remote branch" : `on ${branches.slice(0, SHOWN).join(", ")}${more}`;
    return [
      `${launch.session}  ${launch.at}  ${launch.commit.slice(0, 9)}  ${launch.dirty ? "with uncommitted changes" : "clean"}  load ${launch.load.toFixed(1)} on ${String(launch.cores)} cores  bun ${launch.bun ?? "unknown"}`,
      `  published ${published}`,
      ...flagLines(launch, launches[at - 1]),
      ...pythonLines(launch),
      ...fixes.map(
        (fix) =>
          `  ${gitMaybe(repo, "merge-base", "--is-ancestor", fix, launch.commit) === null ? "does not hold" : "holds"} ${fix.slice(0, 9)}`,
      ),
    ];
  });
}

export function ranWith(log: string, repo: string, asked: Asked): boolean {
  const launches = receipts(log);
  return (
    launches.length > 0 &&
    launches.every(
      ({ commit }) =>
        asked.holds.every((fix) => gitMaybe(repo, "merge-base", "--is-ancestor", fix, commit) !== null) &&
        asked.has.every(
          (text) => gitMaybe(repo, "grep", "-q", "-F", "-e", text, commit, "--", ...CODE) !== null,
        ),
    )
  );
}

export function askedIn(args: readonly string[]): { asked: Asked; names: string[] } {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      holds: { type: "string", multiple: true, default: [] },
      has: { type: "string", multiple: true, default: [] },
    },
  });
  return { asked: values, names: positionals };
}

interface Observation {
  readonly open: boolean;
  readonly kept?: boolean;
  readonly stderr: string | null;
  readonly wholeBytes?: number;
}

export interface Life {
  readonly writing: boolean;
  readonly kept: boolean;
  readonly afterMove?: boolean;
}

export interface Live {
  readonly name: string;
  readonly login: string | null;
  readonly host: string;
  readonly unwritten?: true;
}

export type RunState =
  | { readonly kind: "live"; readonly kept: boolean }
  | { readonly kind: "waiting"; readonly kept: boolean; readonly wait: Wait; readonly draining?: true }
  | { readonly kind: "quiet"; readonly kept: boolean; readonly since: number }
  | { readonly kind: "kept"; readonly ending?: typeof GOES_ON }
  | { readonly kind: "ended"; readonly ending: string }
  | { readonly kind: "stopped"; readonly pause?: { readonly at: string; readonly why: string } };

export const GOES_ON = "environment";
export const CODEX = "codex";
export const ANTIGRAVITY = "antigravity";

const OBSERVATION = "observation.json";
const QUIET_MS = 20 * 60_000;
const SEAT_OPTIONS = Object.fromEntries(
  [...AGENT_ROLES, "solver"].map((name) => [name, { type: "string" as const }]),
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
    .filter((file) => /^launch-.*\.err$/u.test(file))
    .map((file) => ({ path: join(folder, file), stat: lstatSync(join(folder, file)) }))
    .filter((file) => file.stat.isFile())
    .toSorted((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)[0];
  if (newest === undefined) return null;
  const tail = await Bun.file(newest.path)
    .slice(Math.max(0, newest.stat.size - 8192), newest.stat.size)
    .text();
  return boundText(tail, 2048, "tail", 20).shown;
}

export const keepObservation = (folder: string, observation: Observation): void =>
  remember(join(folder, OBSERVATION), capturedJsonStringify(observation));

export const observationAt = (folder: string): Observation | null => {
  const stored = join(folder, OBSERVATION);
  return existsSync(stored) ? parseJsonAs<Observation>(readFileSync(stored, "utf8")) : null;
};

const observationOf = (run: Run): Observation | null =>
  run.archived !== undefined && run.archived !== HERE ? observationAt(dirname(run.path)) : null;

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

const DEFAULT_WALL_SECONDS = 1800;

const RESUMED_PHASE_KINDS = new Set(["build.started", "exam.started", "comparison.started", "draft.started"]);

export function pauseDrainWindowMs(events: readonly LogEvent[]): number {
  const minutes = eventsOf(events, "campaign.setting").at(-1)?.event.data.minutes;
  const wallSeconds = isNumber(minutes) && minutes > 0 ? minutes * 60 : DEFAULT_WALL_SECONDS;
  return pauseWaitMs(wallSeconds) + 60_000;
}

export function activePauseSince(
  events: readonly LogEvent[],
  launched: number,
  now: number,
  writing = false,
) {
  const windowMs = pauseDrainWindowMs(events);
  const hasStop = pendingSignals(events).some(({ kind }) => kind === "stop");
  for (const found of reachedPausesSince(events, logIndexAt(events, launched))) {
    if (found.bounded) {
      if (hasStop) continue;
      const resumed = events.slice(found.reachedIndex + 1).some(({ kind }) => RESUMED_PHASE_KINDS.has(kind));
      if (!resumed) return found;
      continue;
    }
    if (now - found.reached < windowMs) return found;
    if (writing) continue;
    const expiry = found.reached + windowMs;
    const newerWork = events
      .slice(launched)
      .some(
        ({ kind, at }) =>
          kind !== "campaign.word" &&
          kind !== "campaign.ended" &&
          !TRACE_KINDS.has(kind) &&
          Date.parse(at) >= expiry,
      );
    if (!newerWork) return found;
  }
  return null;
}

export function stateOf(
  events: readonly LogEvent[],
  life: Life,
  now: number,
  launched = 0,
  launchedAt?: number,
): RunState {
  const reached = activePauseSince(events, launched, now, life.writing || life.afterMove === true);
  if (!life.writing) {
    const ending = effectiveEndedOf(events)?.ending ?? null;
    const pause = ending === null || ending === GOES_ON ? reached?.event : undefined;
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
  const launchEvents = events.slice(launched);
  const wait = standingWait(launchEvents);
  const drainingPause = reached?.bounded === true && reached.immediate !== true;
  const waitDuringBoundedPause = drainingPause && wait !== null;
  if ((reached === null || waitDuringBoundedPause) && wait !== null && wait.until > now) {
    return {
      kind: "waiting",
      kept: life.kept,
      wait,
      ...(waitDuringBoundedPause ? { draining: true as const } : {}),
    };
  }
  const lastActivity = launchEvents.findLast(({ kind }) => kind !== "campaign.word");
  const activityAt =
    lastActivity !== undefined
      ? Date.parse(lastActivity.at)
      : (launchedAt ?? Date.parse(launchEvents.at(-1)?.at ?? ""));
  const waitGrace =
    wait === null
      ? []
      : [
          reached !== null && !waitDuringBoundedPause
            ? reached.reached
            : wait.until <= now
              ? wait.until
              : Number.NaN,
        ].filter(Number.isFinite);
  const since = Math.max(activityAt, ...waitGrace);
  return now - since > QUIET_MS
    ? { kind: "quiet", kept: life.kept, since }
    : { kind: "live", kept: life.kept };
}

function readLaunchSnapshot(
  log: string,
  events: readonly LogEvent[],
): { readonly index: number; readonly at: number | undefined } {
  const kept = lastLaunch(log);
  const parsed = kept === undefined ? null : parseReceiptTimestamp(kept.at);
  if (parsed === null) return { index: 0, at: undefined };
  const at = events.findIndex((event) => Date.parse(event.at) >= parsed);
  return { index: at === -1 ? events.length : at, at: parsed };
}

export const launchIndexOf = (log: string, events: readonly LogEvent[]): number =>
  readLaunchSnapshot(log, events).index;

export const launchOf = (
  run: Run,
  events: readonly LogEvent[],
): { readonly index: number; readonly at: number | undefined } => readLaunchSnapshot(run.path, events);

export const launchedIn = (run: Run, events: readonly LogEvent[]): number => launchOf(run, events).index;

export const runState = (
  run: Run,
  events: readonly LogEvent[],
  running: readonly Running[],
  now = Date.now(),
): RunState => {
  const { index, at } = launchOf(run, events);
  return stateOf(events, lifeOf(run, running), now, index, at);
};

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

export function payerOf(login: string | undefined, flags: readonly string[]): string | undefined {
  if (login !== undefined) return login;
  const models = Object.values(seatFlagsOf(flags)).filter(isString);
  if (models.some((value) => value.startsWith("openai-codex/"))) return CODEX;
  if (models.some((value) => value.startsWith("antigravity/"))) return ANTIGRAVITY;
  return undefined;
}

export function seatsIn(table: readonly { readonly args: readonly string[] }[], host: string): Live[] {
  const seats = table.flatMap(({ args }) => {
    const own = ownArgs(args);
    const name = flagOf(own, "--name") ?? null;
    return own.some((arg) => arg.endsWith(SEAT)) && own.includes("start") && name !== null
      ? [{ name, login: flagOf(own, "--login") ?? null, host }]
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
      if (!writing && runState(run, readCompact(run.path, TRACE_KINDS), running).kind !== "kept") return [];
      const launch = lastLaunch(run.path);
      return [
        {
          name: run.name,
          login: payerOf(launch?.login, launch?.flags ?? []) ?? null,
          host,
          ...keysIf(!writing, () => ({ unwritten: true as const })),
        },
      ];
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
