import { testsBySession } from "#src/campaign/climb.ts";
import { isAblationPaused, PAUSE, pausePointReached, reachedPausesSince } from "#src/campaign/opening.ts";
import { installedDocs, installedPrograms } from "#src/harness/programs.ts";
import {
  type EventKind,
  eventsOf,
  type LogEvent,
  logIndexAt,
  readCompact,
  TRACE_KINDS,
} from "#src/kernel/log.ts";
import { billedAll } from "#src/kernel/meter.ts";
import { effectiveEndedOf, lastReports } from "#src/kernel/reports.ts";
import { examinerSessions, type Solve, solvesIn } from "#src/kernel/solves.ts";
import { heldAtGate } from "#src/kernel/task.ts";
import { modelService, unfinished } from "#src/kernel/trace.ts";
import { TOOL_TREE_DIR } from "#src/meta/bundle-layout.ts";
import { DAY_MS, HOUR_MS, plural } from "#src/meta/text.ts";
import { sha256 } from "#src/meta/digest.ts";
import { existsSync, readFileSync, rmSync, statfsSync } from "#src/meta/filesystem.ts";
import { mainTree } from "#src/meta/git.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { isNumber, isString, keyIfDefined, textOf } from "#src/meta/json-shape.ts";
import { availableParallelism, loadavg } from "#src/meta/os.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { basename, dirname, isSafePathSegment, join, resolve } from "#src/meta/path.ts";
import { argsOf, hostsOf, Misused } from "./host-config.ts";
import {
  lastLaunch,
  launchOf,
  type Life,
  lifeOf,
  pauseDrainWindowMs,
  runReason,
  runState,
  type RunState,
  stateOf,
  unlaunchedSeed,
} from "./receipt.ts";
import {
  ARCHIVE,
  archiveOf,
  campaignsIn,
  everyRun,
  fileStat,
  HERE,
  logEvents,
  openComparisons,
  processes,
  readLog,
  remember,
  type Run,
  runs,
  withinDeadline,
  writers,
} from "./registry.ts";
import { asked, hosts } from "./snapshots.ts";
import {
  climbAt,
  dollars,
  DRIVER,
  ENDED,
  EVENT_FORMATTERS,
  minutes,
  progressOf,
  PROMOTED,
  promotionsOf,
  REPORTED,
  reportLine,
  short,
  TRIGGER_AT,
  triggerOf,
  word,
} from "./summary.ts";
import { examSupply, firstComparisonDelay } from "./view.ts";

interface Seen {
  readonly lines: number;
  readonly open: boolean;
  readonly quiet: boolean;
  readonly heldOff?: boolean;
  readonly easy?: number;
  readonly due?: boolean | string;
  readonly state?: string;
  readonly pause?: string;
}
interface Look {
  readonly state: RunState;
  readonly status: string;
  readonly said: readonly string[];
  readonly seen: Seen;
}
interface Memory {
  readonly freeGiB: number | null;
  readonly logs: Record<string, Seen>;
  readonly acks?: Readonly<Record<string, string>>;
}

const RECENT_MS = DAY_MS;
const NEWEST = 3;
const GIB = 2 ** 30;
const BEGAN: EventKind = "comparison.started";
const START_KINDS: readonly EventKind[] = ["draft.started", "build.started", "exam.started", BEGAN];
const LOAD_WAIT_MS = 15 * 60_000;
const GATE_REFUSAL_BURST = 3;
const SILENT_MS = 5 * 60_000;
const LITTLE_ROOM = { tried: 4, share: 0.25 } as const;
const PEERS_MS = 33_000;
const ACK_LINE = /^ack ([0-9a-f]+)$/u;

const count = (log: readonly LogEvent[], kind: EventKind) => eventsOf(log, kind).length;

function standing(run: Run, log: readonly LogEvent[]) {
  const examIds = examinerSessions(log);
  const [solves, calSolves]: [Solve[], Solve[]] = [[], []];
  for (const s of solvesIn(log)) (examIds.has(s.start.comparison) ? calSolves : solves).push(s);
  const { index: begun, at: begunAt } = launchOf(run, log);
  const start = eventsOf(log, START_KINDS).at(-1)?.index ?? 0;
  const workStart = Math.max(start, eventsOf(log, "solve.started").at(-1)?.index ?? 0);
  const led = eventsOf(log, "campaign.opened").length > 0;
  const end: EventKind = led
    ? ENDED
    : log[start]?.kind === "exam.started"
      ? "exam.finished"
      : "comparison.reported";
  const active = (list: readonly Solve[]) =>
    list.filter(({ finished, started }) => finished === null && started >= begun).length;
  const [running, runningCal] = [active(solves), active(calSolves)];
  const hasEnd = eventsOf(log, end).some(({ index }) => index >= workStart);
  const ended = effectiveEndedOf(log) !== null || (!led && running === 0 && runningCal === 0 && hasEnd);
  return { solves, calSolves, start, workStart, end, running, runningCal, begun, begunAt, ended };
}
type Standing = ReturnType<typeof standing>;

function stage(log: readonly LogEvent[], stand: Standing, state: RunState, open: boolean): string {
  const { workStart, running, runningCal, solves, begun } = stand;
  const lastRep = eventsOf(log, REPORTED).at(-1);
  const report = lastRep !== undefined && lastRep.index >= workStart ? lastRep.event : undefined;
  if (!open) return report !== undefined ? `closed, reported ${word(report.data.reading)}` : "closed";
  if (state.kind === "waiting") {
    const until = Number.isFinite(state.wait.until)
      ? ` until ${new Date(state.wait.until).toISOString().slice(0, 16)}Z`
      : "";
    return `waiting for ${state.wait.for}${until}`;
  }
  const openComparison = openComparisons(log).at(-1);
  if (openComparison !== undefined) {
    const started = eventsOf(log, BEGAN).findLast(({ event: { data } }) => data.session === openComparison)
      ?.event.data;
    const starter = isString(started?.starter) && started.fresh === started.starter ? " starter" : "";
    const expected =
      Array.isArray(started?.tasks) && isNumber(started.solves)
        ? started.tasks.length * started.solves * 2
        : 0;
    const done = solves.filter(
      ({ start: s, finished, ending }) =>
        s.comparison === openComparison && finished !== null && ending?.outcome !== "non-result",
    ).length;
    return `compare ${openComparison}${starter}${expected > 0 ? ` ${String(done)}/${String(expected)}` : ""}`;
  }
  const launched = log[begun]?.at;
  const openSeats = unfinished(log).filter(({ last }) => launched !== undefined && last >= launched);
  const auditing = openSeats.some(({ of }) => of === "referee");
  const seats = openSeats
    .filter(({ of }) => ["draft", "build", "exam"].includes(of))
    .map(({ of, id, turns }) => {
      const base = `${of}${isString(id) ? ` ${id}` : ""} turn ${String(turns)}`;
      return of !== "draft"
        ? base
        : runningCal > 0
          ? `${base} (calibrating ${String(runningCal)})`
          : auditing
            ? `${base} (auditing)`
            : base;
    });
  if (seats.length > 0) return seats.join(" + ");
  return report !== undefined ? `reported ${word(report.data.reading)}` : running > 0 ? "solving" : "working";
}

function armedPauseLabel(log: readonly LogEvent[], begun: number, open: boolean, now: number): string | null {
  if (isAblationPaused(log)) return "ablation paused";
  if (!open) return null;
  const windowMs = pauseDrainWindowMs(log);
  const activeOrdinary = new Set(
    reachedPausesSince(log, logIndexAt(log, begun))
      .filter(({ bounded, reached }) => !bounded && now - reached < windowMs)
      .map(({ event }) => event),
  );
  for (const { event, index } of eventsOf(log, "campaign.word").toReversed()) {
    if (index < begun) break;
    if (event.data.word !== PAUSE || event.data.after === "ablation") continue;
    const { after, base, why } = event.data;
    if (isString(after) && after !== "next") {
      if (!isNumber(base)) continue;
      try {
        if (!pausePointReached(log, after, base)) return `pause armed (${after})`;
      } catch {
        continue;
      }
      continue;
    }
    if (!activeOrdinary.has(event)) continue;
    return after === "next" || textOf(why).includes("--after next") ? "pause armed (next)" : "pause armed";
  }
  return null;
}

function solveCounts(list: readonly Solve[], runningCount: number): string[] {
  const said = ["pass", "fail", "flagged", "non-result"].flatMap((outcome) => {
    const n = list.filter(({ ending }) => ending?.outcome === outcome).length;
    return n === 0 ? [] : [`${String(n)} ${outcome}`];
  });
  const unfinishedSolves = list.filter(({ finished }) => finished === null).length;
  if (runningCount > 0) said.push(`${String(runningCount)} running`);
  if (unfinishedSolves > runningCount) said.push(`${String(unfinishedSolves - runningCount)} unfinished`);
  return said;
}

type ExamSupply = NonNullable<ReturnType<typeof examSupply>>;

const triesText = ({ short: hard, tried }: Pick<ExamSupply, "short" | "tried">) =>
  `the plain agent fell short on ${String(hard)} of ${plural(tried, "new task")}`;

const supplyText = ({ scaled, held, needed, hard, untried, ...tries }: ExamSupply) =>
  [
    `${String(held)} of ${String(needed)} tasks ready to compare${scaled ? ` (${String(hard)} hard, ${String(held - hard - untried)} easy, ${String(untried)} untried)` : ""}`,
    ...(tries.tried === 0 ? [] : [triesText(tries)]),
  ].join(", ");

function clock(log: readonly LogEvent[], open: boolean, now: number): string[] {
  const [first, last] = [log[0], log.at(-1)];
  if (first === undefined || last === undefined) return ["no events"];
  const [began, ended] = [Date.parse(first.at), Date.parse(last.at)];
  const hours = (((open ? now : ended) - began) / HOUR_MS).toFixed(1);
  return [
    open ? `${hours} h since the start` : `ran ${hours} h`,
    ...(now - ended >= SILENT_MS ? [`${minutes(now - ended)} since the last event`] : []),
  ];
}

function status(
  run: Run,
  log: readonly LogEvent[],
  {
    stand,
    state,
    open,
    now,
    pauseLabel,
  }: {
    readonly stand: Standing;
    readonly state: RunState;
    readonly open: boolean;
    readonly now: number;
    readonly pauseLabel: string | null;
  },
): string {
  const { solves, calSolves } = stand;
  const calOnly = solves.length === 0 && calSolves.length > 0;
  const said = calOnly
    ? solveCounts(calSolves, open ? stand.runningCal : 0)
    : solveCounts(solves, open ? stand.running : 0);
  const compared = lastReports(log).length;
  if (compared > 0) said.push(`${String(compared)} compared`);
  const promoted = promotionsOf(log);
  if (promoted.length > 0) {
    const confirmed = promoted.filter(({ read }) => read?.confirmed === true).length;
    said.push(
      promoted.some((p) => p.incumbentOnly === true)
        ? `${String(promoted.length)} promoted`
        : `${String(promoted.length)} promoted, ${String(confirmed)} confirmed`,
    );
  }
  const supply = open && openComparisons(log).length === 0 ? examSupply(log) : null;
  return [
    `${run.name}${run.seed === true ? " (a seed)" : ""}  ${stage(log, stand, state, open)}`,
    `${calOnly ? "cal" : "solves"} ${said.join(", ") || "none"}`,
    ...(supply === null ? [] : [supplyText(supply)]),
    ...(pauseLabel === null ? [] : [pauseLabel]),
    dollars(billedAll(log)),
    ...clock(log, open, now),
  ].join(" · ");
}

function troubles(log: readonly LogEvent[], from: number): string[] {
  const [loaded, errors, compacted, notes]: [LogEvent["data"][], string[], LogEvent[], string[]] = [
    [],
    [],
    [],
    [],
  ];
  let refused = 0;
  for (let i = from; i < log.length; i += 1) {
    const e = log[i];
    if (e === undefined) continue;
    const { kind, data } = e;
    if (kind === "campaign.waited" && !isString(data.for) && isNumber(data.ms) && data.ms > LOAD_WAIT_MS)
      loaded.push(data);
    else if (kind.endsWith(".turn") && isString(data.error)) errors.push(data.error);
    else if (kind.endsWith(".compacted") && isString(data.error)) compacted.push(e);
    else if (kind === "task.gate" && !heldAtGate(data.outcome)) refused += 1;
    if (Array.isArray(data.environmentNotes)) {
      const seat = kind.split(".")[0] ?? "seat";
      for (const note of data.environmentNotes) if (isString(note)) notes.push(`${seat}: ${short(note)}`);
    }
  }
  const lines: string[] = [];
  const longest = loaded.toSorted((a, b) => Number(b.ms) - Number(a.ms))[0];
  if (longest !== undefined)
    lines.push(
      `⚠ ${plural(loaded.length, "solve")} waited over ${minutes(LOAD_WAIT_MS)} for the load, the longest ${minutes(Number(longest.ms))} at load ${isNumber(longest.load) ? longest.load.toFixed(1) : "?"} on ${word(longest.cores)} cores`,
    );
  if (errors.length > 0)
    lines.push(`⚠ ${plural(errors.length, "failed turn")}: ${[...new Set(errors)].map(short).join("; ")}`);
  const others = modelService(log, from).rows;
  if (others.length > 0)
    lines.push(
      `⚠ ${plural(
        others.reduce((s, r) => s + r.turns, 0),
        "turn",
      )} served by another model: ${[...new Set(others.map((r) => `${r.served} for ${r.asked}`))].join("; ")}`,
    );
  if (compacted.length > 0) {
    const parts = [...Map.groupBy(compacted, ({ kind }) => kind.split(".")[0] ?? "seat")].map(
      ([seat, list]) => `${seat} ×${String(list.length)}`,
    );
    lines.push(`⚠ compaction failed: ${parts.join(", ")}`);
  }
  for (const note of [...new Set(notes)].slice(0, 3)) lines.push(`⚠ environment note (${note})`);
  if (refused >= GATE_REFUSAL_BURST) lines.push(`⚠ ${plural(refused, "task")} refused at gate`);
  return lines;
}

function harnessFootprintLines(runPath: string, log: readonly LogEvent[], from: number): string[] {
  const digests = new Set<string>();
  for (let i = from; i < log.length; i += 1) {
    const e = log[i];
    if (
      e !== undefined &&
      ((e.kind === "build.finished" && e.data.changed === true) || e.kind === PROMOTED) &&
      isString(e.data.harness)
    )
      digests.add(e.data.harness);
  }
  const statesDir = join(dirname(runPath), "states");
  return [...digests].flatMap((digest) => {
    if (!isSafePathSegment(digest)) return [];
    const tree = join(statesDir, digest, TOOL_TREE_DIR);
    if (!existsSync(tree)) return [];
    try {
      const [programs, docs] = [installedPrograms(tree), installedDocs(tree)];
      return [
        `◆ harness ${digest.slice(0, 8)} footprint: ${plural(programs.length, "program")}${docs.length > 0 ? `, ${plural(docs.length, "doc")}` : ""}`,
      ];
    } catch {
      return [];
    }
  });
}

function folded(
  events: readonly { readonly line: string | null; readonly below: readonly string[] }[],
  lines: readonly string[],
): string[] {
  const heads: readonly { readonly line: string; readonly below: readonly string[] }[] = [
    ...events.flatMap(({ line, below }) => (line === null ? [] : [{ line, below }])),
    ...lines.map((line) => ({ line, below: [] })),
  ];
  const alike = Map.groupBy(heads, ({ line, below }, at) => (below.length === 0 ? line : at));
  return [...alike.values()].flatMap((same) =>
    same
      .slice(0, 1)
      .flatMap(({ line, below }) => [
        same.length === 1 ? line : `${line} (×${String(same.length)})`,
        ...below.map((one) => `  ${one}`),
      ]),
  );
}

function dueNotice(
  live: boolean,
  log: readonly LogEvent[],
  before: Seen | undefined,
  now: number,
): { dueKey: boolean | string; line: string | null } {
  const progress = progressOf({ live }, log, now);
  const due = triggerOf(progress);
  if (due === null) return { dueKey: false, line: null };
  const dueKey = progress.promotions > 0 ? due : progress.allTied ? "tied" : live ? "hours" : "closed";
  if (
    before?.due === undefined ||
    before.due === dueKey ||
    (before.due === true && progress.promotions === 0)
  ) {
    return { dueKey, line: null };
  }
  const label =
    live && progress.promotions > 0 && progress.promotions < TRIGGER_AT.ceilingPromotions
      ? "decision point"
      : "investigation due";
  return { dueKey, line: `⚠ ${label}, ${due}: bun ${DRIVER} due` };
}

function eventLines(
  log: readonly LogEvent[],
  from: number,
  climb: ReadonlyMap<number, string[]>,
  tests: ReadonlyMap<string, ReturnType<typeof testsBySession> extends Map<string, infer V> ? V : never>,
) {
  const out: { readonly line: string | null; readonly below: readonly string[] }[] = [];
  for (let i = from; i < log.length; i += 1) {
    const entry = log[i];
    if (entry === undefined) continue;
    const { kind, data } = entry;
    const climbed = climb.get(i) ?? [];
    const line =
      kind === PROMOTED
        ? (climbed[0] ?? null)
        : kind === REPORTED
          ? reportLine(data, isString(data.session) ? tests.get(data.session) : undefined)
          : (EVENT_FORMATTERS[kind]?.(data) ?? null);
    out.push({ line, below: kind === PROMOTED ? climbed.slice(1) : climbed });
  }
  return out;
}

export function pulse(
  run: Run,
  log: readonly LogEvent[],
  life: Life,
  before: Seen | undefined,
  { now }: { readonly now: number },
): Look {
  const stand = standing(run, log);
  const state = stateOf(log, life, now, stand.begun, stand.begunAt);
  const open = life.writing;
  const from =
    before?.lines ??
    (effectiveEndedOf(log) !== null ? log.findLastIndex(({ kind }) => kind === ENDED) : log.length);
  const events = eventLines(log, from, climbAt(run.name, log, from), testsBySession(log));
  const pauseLabel = armedPauseLabel(log, stand.begun, open, now);
  const lines = [
    ...troubles(log, from),
    ...harnessFootprintLines(run.path, log, from),
    ...(before !== undefined && pauseLabel !== null && pauseLabel !== before.pause
      ? [`· ${pauseLabel}`]
      : []),
    ...(state.kind === "quiet" && before?.quiet !== true
      ? [`⚠ quiet for ${minutes(now - state.since)}`]
      : []),
    ...(state.kind !== "quiet" && before?.quiet === true ? ["· not quiet any more"] : []),
    ...(before?.open === true && !open && !stand.ended
      ? [
          state.kind === "stopped" && state.pause !== undefined
            ? `· stopped by a pause left at ${state.pause.at} (${state.pause.why}) before ${stand.end}`
            : `⚠ the process is gone before ${stand.end}`,
        ]
      : []),
  ];
  const read = run.seed !== true;
  const due = read ? dueNotice(open || life.kept, log, before, now) : null;
  if (due?.line != null) lines.push(due.line);
  const waits = read && open && before?.heldOff !== true && eventsOf(log, BEGAN).length === 0;
  const delay = waits ? firstComparisonDelay(log) : null;
  if (delay?.long === true) {
    lines.push(`⚠ first comparison admissible for ${delay.hours.toFixed(2)} h without starting`);
  }
  const supply = open ? examSupply(log) : null;
  const easy =
    read &&
    supply !== null &&
    supply.tried >= LITTLE_ROOM.tried &&
    supply.short < supply.tried * LITTLE_ROOM.share;
  if (easy && before?.easy !== supply.round) lines.push(`⚠ little room: ${triesText(supply)}`);
  return {
    state,
    status: status(run, log, { stand, state, open, now, pauseLabel }),
    said: [...folded(events, lines), ...events.flatMap(({ line, below }) => (line === null ? below : []))],
    seen: {
      lines: log.length,
      open,
      quiet: state.kind === "quiet",
      state: state.kind,
      ...keyIfDefined("pause", pauseLabel ?? undefined),
      ...keyIfDefined("due", due?.dueKey ?? before?.due),
      ...keyIfDefined("easy", easy ? supply.round : before?.easy),
      ...keyIfDefined("heldOff", delay?.long === true || before?.heldOff === true ? true : undefined),
    },
  };
}

async function look(names: readonly string[], memory: Memory): Promise<{ lines: string[]; memory: Memory }> {
  const running = processes();
  const all = runs().map((run) => ({ run, life: lifeOf(run, running), before: memory.logs[run.path] }));
  const chosen = all
    .filter(({ run, life, before }) =>
      names.length > 0
        ? names.some((n) => run.name.includes(n))
        : life.writing || life.kept || before?.open === true,
    )
    .flatMap((each) => {
      const read = readLog(each.run.path);
      return read === null ? [] : [{ ...each, ...read }];
    });
  const now = Date.now();
  const disk = statfsSync(".");
  const free = Math.round((disk.bavail * disk.bsize) / GIB);
  const gained = memory.freeGiB === null ? 0 : free - memory.freeGiB;
  const since =
    memory.freeGiB === null ? "" : ` (${gained >= 0 ? "+" : ""}${String(gained)} since the last look)`;
  const head = `${new Date(now).toISOString().slice(11, 16)}Z ${String(all.filter(({ life }) => life.writing).length)} open · load ${(loadavg()[0] ?? 0).toFixed(1)} of ${String(availableParallelism())} cores · ${String(free)} GiB free${since}`;
  const logs: Record<string, Seen> = { ...memory.logs };
  const said: string[] = [];
  for (const { run, life, before, events } of chosen) {
    const one = pulse(run, events, life, before, { now });
    const reasons = before?.state === one.state.kind ? [] : await runReason(run, one.state);
    const lines = [...one.said, ...reasons];
    if (before === undefined || lines.length > 0) said.push(one.status, ...lines.map((l) => `  ${l}`));
    logs[run.path] = one.seen;
  }
  return { lines: said.length === 0 ? [] : [head, ...said], memory: { ...memory, freeGiB: free, logs } };
}

function settle(state: string, ack: string): void {
  const pending = `${state}.pending`;
  if (!existsSync(pending)) return;
  try {
    const { token, memory } = parseJsonAs<{ token: string; memory: Memory }>(readFileSync(pending, "utf8"));
    if (token === ack) remember(state, capturedJsonStringify(memory));
  } catch {
    // Discard unreadable pending state.
  } finally {
    rmSync(pending, { force: true });
  }
}

async function pollPeerHosts(
  away: readonly { name: string; ask: ReturnType<typeof asked> }[],
  started: number,
  acks: Memory["acks"] = {},
): Promise<{ acks: Record<string, string>; unanswered: boolean }> {
  const tokens = new Map(Object.entries(acks));
  let unanswered = false;
  for (const { name, ask } of away) {
    const [answer] = (await withinDeadline(ask, PEERS_MS - (performance.now() - started))) ?? [];
    const elapsed = ((answer?.elapsedMs ?? performance.now() - started) / 1000).toFixed(1);
    const lines = answer?.lines ?? null;
    if (lines === null) {
      if (answer === undefined) {
        unanswered = true;
        console.log(`── ${name} (${elapsed} s): no answer`);
      }
      continue;
    }
    const token = ACK_LINE.exec(lines.at(-1) ?? "")?.[1];
    const said = token === undefined ? lines : lines.slice(0, -1);
    if (token === undefined) tokens.delete(name);
    else tokens.set(name, token);
    if (said.some((l) => l.trim() !== "")) console.log(`── ${name} (${elapsed} s)\n${said.join("\n")}`);
  }
  return { acks: Object.fromEntries(tokens), unanswered };
}

export async function watch(args: readonly string[]): Promise<void> {
  const { values, positionals: names } = argsOf(args, {
    every: { type: "string" },
    state: { type: "string", default: ".ana/runs-pulse.json" },
    here: { type: "boolean", default: false },
    ack: { type: "string" },
  });
  const every = values.every === undefined ? null : Number(values.every);
  if (every !== null && !(every > 0)) {
    throw new Misused(`--every takes a number of seconds above 0, not ${String(values.every)}`);
  }
  const cwd = runtimeProcess.cwd();
  const state = values.here ? resolve(mainTree(cwd), values.state) : values.state;
  const cursor = sha256(`${cwd}\n${values.state}`).slice(0, 24);
  for (;;) {
    const started = performance.now();
    if (values.ack !== undefined) settle(state, values.ack);
    const memory: Memory = existsSync(state)
      ? parseJsonAs<Memory>(readFileSync(state, "utf8"))
      : { freeGiB: null, logs: {} };
    const away = (values.here ? [] : hostsOf()).map((host) => ({
      name: host.name,
      ask: asked(
        [
          "pulse",
          ...names,
          "--here",
          "--state",
          `.ana/pulse/${cursor}.json`,
          "--ack",
          memory.acks?.[host.name] ?? "none",
        ],
        [host],
      ),
    }));
    const here = await look(names, memory);
    if (values.ack !== undefined && here.lines.length > 0) {
      const token = sha256(`${String(Date.now())}\n${String(runtimeProcess.pid)}`).slice(0, 16);
      remember(`${state}.pending`, capturedJsonStringify({ token, memory: here.memory }));
      console.log([...here.lines, `ack ${token}`].join("\n"));
    } else {
      if (here.lines.length > 0) {
        console.log(
          [...(values.here || hostsOf().length === 0 ? [] : ["── here"]), ...here.lines].join("\n"),
        );
      }
      remember(state, capturedJsonStringify(here.memory));
    }
    const { unanswered, ...peers } = await pollPeerHosts(away, started, memory.acks);
    if (away.length > 0) remember(state, capturedJsonStringify({ ...here.memory, ...peers }));
    if (every === null && unanswered) runtimeProcess.exit(0);
    if (every === null) break;
    await Bun.sleep(every * 1000);
  }
}

export const onStatus = (run: Run, writing: "open" | "closed", age: number): boolean =>
  writing === "open" || (!run.name.startsWith("test-") && !unlaunchedSeed(run) && age <= RECENT_MS);

export async function closedOnStatus(live: readonly { readonly name: string }[]): Promise<string[]> {
  const [running, now, names] = [processes(), Date.now(), new Set(live.map(({ name }) => name))];
  const closed = await Promise.all(
    everyRun()
      .map((run) => ({ run, age: now - (fileStat(run.path)?.mtimeMs ?? 0) }))
      .filter(({ run, age }) => !names.has(run.name) && onStatus(run, "closed", age))
      .toSorted((a, b) => a.age - b.age)
      .map(async ({ run, age }) => {
        const log = logEvents(run.path);
        const state = runState(run, log, running);
        const [why = state.kind] =
          state.kind === "ended" ? [`ended ${state.ending}`] : await runReason(run, state);
        return `  ${run.name} (${run.archived ?? HERE}) · login ${lastLaunch(run.path)?.login ?? "none"} · ${plural(count(log, PROMOTED), "promotion")} · ${minutes(age)} ago · ${why}`;
      }),
  );
  return closed.length === 0 ? [] : ["closed in the last day:", ...closed];
}

export async function runsStatus(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({ args: [...args], options: { all: { type: "boolean", default: false } } });
  const [running, now] = [processes(), Date.now()];
  const away = hostsOf().length > 0 ? hosts(args) : undefined;
  let [promoted, compared, quiet] = [0, 0, 0];
  for (const run of runs()) {
    const open = writers(run, running).length > 0;
    const at = fileStat(run.path)?.mtimeMs;
    if (at === undefined) continue;
    const age = now - at;
    if (!values.all && !onStatus(run, open ? "open" : "closed", age)) {
      if (age > RECENT_MS && !unlaunchedSeed(run)) quiet += 1;
      continue;
    }
    const log = logEvents(run.path);
    const kept = lastLaunch(run.path);
    const ending = effectiveEndedOf(log)?.ending ?? null;
    const comparing = openComparisons(log);
    const [steps, reads] = [count(log, PROMOTED), lastReports(log).length];
    [promoted, compared] = [promoted + steps, compared + reads];
    const where = [
      basename(run.tree),
      kept?.commit.slice(0, 9) ?? "",
      kept?.login === undefined ? "" : `login ${kept.login}`,
      comparing.length > 0 ? `comparing ${comparing.join(", ")}` : "",
      `${String(reads)} compared`,
      steps > 0 ? `* ${String(steps)}x promotion *` : "",
      open || ending === null ? "" : `ended ${ending}`,
      open || age > RECENT_MS ? "" : `off status in ${String(Math.ceil((RECENT_MS - age) / HOUR_MS))}h`,
    ];
    const stand = standing(run, log);
    const state = stateOf(log, { writing: open, kept: false }, now, stand.begun, stand.begunAt);
    const pauseLabel = armedPauseLabel(log, stand.begun, open, now);
    console.log(
      `${status(run, log, { stand, state, open, now, pauseLabel })}\n  ${where.filter(Boolean).join(" · ")}`,
    );
  }
  console.log(`${plural(promoted, "promotion")} in ${plural(compared, "comparison")} over the runs shown`);
  const main = mainTree(runtimeProcess.cwd());
  const archive = campaignsIn(archiveOf(main, HERE), main).filter((r) => !unlaunchedSeed(r));
  const newest = archive
    .map((run) => ({ run, at: fileStat(run.path)?.mtimeMs }))
    .filter((each): each is { run: Run; at: number } => each.at !== undefined)
    .toSorted((a, b) => b.at - a.at)
    .slice(0, NEWEST)
    .map(({ run, at }) => {
      const steps = eventsOf(readCompact(run.path, TRACE_KINDS), PROMOTED).length;
      return [
        run.name,
        `${String(Math.floor((now - at) / DAY_MS))}d`,
        steps > 0 ? `${String(steps)}x promotion` : "",
      ]
        .filter(Boolean)
        .join(" · ");
    });
  if (quiet > 0) console.log(`${plural(quiet, "closed run")} quiet over a day not shown: \`status --all\``);
  if (archive.length > 0) {
    console.log(
      `${plural(archive.length, "campaign")} in the archive (${ARCHIVE}), newest: ${newest.join("; ")}`,
    );
    console.log(
      "  `runs view <name>` reads one; `runs copy <name> --to <worktree>` brings one back to continue",
    );
  }
  await away;
}
