import { isScreenLosing, type JudgeWeights, type ObjectiveRule, type StepTest } from "../kernel/compare.ts";
import { familiesOf } from "../kernel/history.ts";
import {
  append,
  CALL_KINDS,
  type EventKind,
  eventsOf,
  type LogEvent,
  read,
  readCompact,
  TRACE_KINDS,
} from "../kernel/log.ts";
import {
  type Cap,
  capHolds,
  freshIncumbent,
  lastReports,
  pendingDecision,
  poolOf,
  publicDraw,
} from "../kernel/reports.ts";
import { billedFor } from "../kernel/meter.ts";
import { checkCouldNotRun, type Ending, nonRetryableProvider } from "../kernel/solve.ts";
import { auditErrorOf, ranUnder, rejected, solvesIn } from "../kernel/solves.ts";
import { taskSets, taskStates } from "../kernel/task.ts";
import { asRecord, asStrings, isString, type JsonObject } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { asError, errorMessage } from "../meta/runtime-values.ts";
import { sameJsonValue } from "../meta/stable-json.ts";
import { plural } from "../meta/text.ts";
import type { PairRequest } from "../audit/judge.ts";
import type { AuditFinding } from "../audit/auditor.ts";
import { judgePairCost, Refused } from "./admission.ts";
import { tasksByEpoch } from "./climb.ts";
import { BudgetExhausted, budgetLeft } from "./opening.ts";
import {
  CHECK_DEFECT,
  compared,
  coverageOf,
  executedTasks,
  fixedIn,
  judgingLeft,
  NO_LABELS,
  NOTHING,
  rejections,
  reported,
  REPORTED,
  solvesUnder,
  STARTED,
  startOf,
  UNSETTLED,
} from "./comparison.ts";
import type { ComparisonSpec, Report } from "./comparison.ts";
import type { Practised } from "../builder/session.ts";

interface Kept {
  readonly dir: string;
  readonly digest: string;
}

interface Terms {
  readonly starter: Kept;
  readonly tasks: readonly string[];
  readonly solves: number;
  readonly level: number;
  readonly objective?: ObjectiveRule | undefined;
  readonly defects: number;
  readonly concurrency: number;
  readonly solve: (
    version: string,
    harness: Kept,
    comparison: string,
    kill: AbortSignal,
  ) => Promise<Practised>;
  readonly setting: string;
  readonly cap?: Cap | undefined;
  readonly prediction?: string | undefined;
  readonly auditor?:
    | ((solve: string, version: string, kill: AbortSignal) => Promise<AuditFinding>)
    | undefined;
  readonly judge?: Judging | undefined;
  readonly screen?: number | undefined;
  readonly test?: StepTest | undefined;
}

export interface Judging {
  readonly weights: JudgeWeights;
  readonly reviewer: string;
  readonly pair: (version: string, asked: PairRequest, kill: AbortSignal) => Promise<void>;
}

export interface CheckpointRequest extends Terms {
  readonly log: string;
  readonly id: string;
  readonly old: Kept;
  readonly fresh: Kept;
  readonly kill?: AbortSignal | undefined;
}

interface Job {
  readonly task: string;
  readonly under: Kept;
}
const SILENT = 3;
const FAMILY_SHARE = 0.4;
export const OVERLAP_LIMIT = 0.8;
export { SCREEN_MIN_TASKS, SCREEN_TASKS } from "../kernel/compare.ts";
const TASK_STATE = "task.state";
const DISPUTABLE: ReadonlySet<string> = new Set(["held", "released"]);
const UNCOMPARED: ReadonlySet<string> = new Set([
  "session",
  "tasks",
  "retained",
  "screen",
  "test",
  "scoring",
]);

const REF_KINDS: readonly EventKind[] = ["harness.promoted", "harness.reverted"];

export function scoredSet(events: readonly LogEvent[], target: number, contract: string) {
  const scoredStarts = eventsOf(events, STARTED).filter(({ event: { data } }) => data.ladder !== true);
  const began = scoredStarts.at(-1)?.index ?? -1;
  const since = new Set(tasksByEpoch(events, began + 1).flat());
  const bySession = new Map(lastReports(events).map((report) => [report.session, report.data]));
  const drawCounts = new Map<string, number>();
  for (const {
    event: { data },
  } of scoredStarts) {
    const report = isString(data.session) ? bySession.get(data.session) : undefined;
    for (const version of executedTasks(data, report)) {
      drawCounts.set(version, (drawCounts.get(version) ?? 0) + 1);
    }
  }
  const refAt =
    freshIncumbent(events) && pendingDecision(events) === null
      ? (eventsOf(events, REF_KINDS).at(-1)?.index ?? -1)
      : -1;
  const postPromo = refAt >= 0 ? new Set(tasksByEpoch(events, refAt + 1).flat()) : null;
  const held = new Set(poolOf(events).frontier.filter((v) => postPromo === null || postPromo.has(v)));
  const count = Math.min(target, held.size);
  const rank = (version: string) => (since.has(version) ? -1 : (drawCounts.get(version) ?? 0));
  const tiers = tasksByEpoch(events)
    .toReversed()
    .flatMap((epoch) => {
      const byRank = Map.groupBy(
        epoch.filter((v) => held.has(v)),
        rank,
      );
      return [...byRank.keys()].toSorted((a, b) => a - b).map((k) => byRank.get(k) ?? []);
    });
  const families = familiesOf(events);
  const familyOf = (version: string) => families.get(version) ?? version;
  const cap = new Set([...held].map(familyOf)).size >= 3 ? Math.ceil(count * FAMILY_SHARE) : count;
  const order = tiers.flatMap((tier) => {
    const groups = [...Map.groupBy(publicDraw(events, tier, contract), familyOf).values()];
    const most = Math.max(0, ...groups.map((g) => g.length));
    return Array.from({ length: most }, (_, pass) => groups.flatMap((g) => g.slice(pass, pass + 1))).flat();
  });
  const tasks: string[] = [];
  const taken = new Map<string, number>();
  for (const capped of [true, false]) {
    for (const version of order) {
      const family = familyOf(version);
      const had = taken.get(family) ?? 0;
      if (tasks.length < count && !tasks.includes(version) && (!capped || had < cap)) {
        tasks.push(version);
        taken.set(family, had + 1);
      }
    }
  }
  return { tasks };
}

export function frontierOverlap(
  events: readonly LogEvent[],
  target: number,
  contract: string,
  reference: string,
) {
  const promotedAt = eventsOf(events, REF_KINDS).at(-1)?.index ?? -1;
  const prior = lastReports(events).findLast(
    ({ index, data }) =>
      index > promotedAt &&
      data.old === reference &&
      data.fresh !== data.starter &&
      data.reading !== "not-scored",
  );
  if (prior?.data.reading !== "no-step") return null;
  const priorStart = eventsOf(events, STARTED).findLast(
    ({ event: { data } }) => data.session === prior.session,
  )?.event.data;
  const retained = new Set(asStrings(priorStart?.retained));
  const priorFrontier = new Set(executedTasks(priorStart, prior.data).filter((task) => !retained.has(task)));
  const frontier = scoredSet(events, target, contract).tasks;
  if (priorFrontier.size === 0 || frontier.length === 0) return null;
  const overlap = frontier.filter((task) => priorFrontier.has(task)).length;
  return { ratio: overlap / frontier.length, overlap, total: frontier.length, priorSession: prior.session };
}

function unsolvedJobs(
  request: Pick<CheckpointRequest, "id" | "old" | "fresh" | "solves">,
  fixed: ComparisonSpec,
  tasks: readonly string[],
  events: readonly LogEvent[],
  proposed: readonly LogEvent[] = events,
): Job[][] {
  const { old, fresh, solves } = request;
  const { screen, tasks: all, id } = fixed;
  const wanted = new Set(tasks);
  const counted = Map.groupBy(
    solvesUnder(events, fixed)
      .filter(({ counts: own }) => own)
      .toSorted((a, b) => a.started - b.started),
    ({ under }) => under.task,
  );
  const stages =
    screen !== undefined && screen >= 2 && screen < all.length
      ? [all.slice(0, screen), all.slice(screen)]
      : [all];
  return stages.flatMap((slice) =>
    publicDraw(proposed, slice, id).flatMap((task, index) => {
      if (!wanted.has(task)) return [];
      const prior = (counted.get(task) ?? []).map(({ under }) => under.harness);
      const mirror = Array.from({ length: solves }, (_, at) =>
        (index + at) % 2 === 0 ? [old, fresh] : [fresh, old],
      ).flat();
      if (prior.length <= mirror.length && prior.every((digest, at) => digest === mirror[at]?.digest)) {
        return [mirror.slice(prior.length).map((under) => ({ task, under }))];
      }
      const oldDone = prior.filter((digest) => digest === old.digest).length;
      return [Array.from({ length: Math.max(0, solves - oldDone) }, () => ({ task, under: old }))];
    }),
  );
}

export function refuseTerms(terms: Terms, of: { readonly log: string; readonly id: string }): void {
  const events = readCompact(of.log, TRACE_KINDS);
  if (reported(events, of.id) !== null) return;
  const ok = (value: number, least: number) => Number.isInteger(value) && value >= least;
  if (!ok(terms.solves, 1) || !ok(terms.concurrency, 1) || !ok(terms.defects, 0)) {
    throw new Error(
      "a comparison needs whole numbers: at least one solve a harness, one solve at a time, and no fewer than no check defects",
    );
  }
  if (!(terms.level > 0 && terms.level < 1)) throw new Error("a sign test's level lies between 0 and 1");
  if (terms.cap !== undefined && !capHolds(terms.cap)) {
    throw new Error("a cap and its reserve are dollars, and both are more than nothing");
  }
  if (startOf(events, of.id) !== undefined) return;
  const { tasks } = terms;
  if (tasks.length === 0) {
    throw new Refused("no held-out task to score: call examine to hold out fresh tasks, then compare");
  }
  const twice = tasks.find((version, index) => tasks.indexOf(version) !== index);
  if (twice !== undefined) throw new Error(`task ${twice} is listed twice among the tasks to score`);
  const sets = taskSets(events);
  const unfit = tasks.find((v) => !sets.held.includes(v) && sets.states.get(v) !== "disputed");
  if (unfit !== undefined) {
    const state = sets.states.get(unfit);
    const why = state === undefined ? "not proposed" : state === "held" ? "short of its gate" : state;
    throw new Error(`task ${unfit} is ${why}, and only a held-out task is scored`);
  }
}

export function dispute(
  log: string,
  id: string,
  version: string,
  found: { solve: string; reason: string },
): boolean {
  const state = taskStates(readCompact(log, TRACE_KINDS)).get(version);
  if (state === undefined || !DISPUTABLE.has(state)) return false;
  append(log, TASK_STATE, { version, state: "disputed", session: id, ...found });
  return true;
}

function unanswered(log: string, id: string, { solve, ending }: Practised): string | null {
  const ran = solvesIn(readCompact(log, TRACE_KINDS)).find((each) => each.id === solve);
  if (ran?.start.comparison !== id) {
    throw new Error(
      `solve ${solve} does not name comparison ${id} at its start, so no reading would count it: the caller's solve hands the comparison on to its solve request`,
    );
  }
  if (ending.outcome !== "non-result") return null;
  if (ending.kind === "sandbox-crash") return ending.reason;
  if (ending.kind !== "provider") return null;
  if (nonRetryableProvider(ending.reason)) {
    throw new Error(
      `the provider refused in a way no retry clears (${ending.reason}), so the comparison stops. Run it again once the login works and it goes on from its log`,
    );
  }
  return asRecord(ran.end?.tokens)?.output === 0 ? ending.reason : null;
}

function silence(log: string, id: string, from: number) {
  const [silent, provider] = [new Set<string>(), new Set<string>()];
  let answered = false;
  const resumedAnswered = () => {
    const earlier = ranUnder(readCompact(log, CALL_KINDS)).filter(
      ({ start, started }) => start.comparison === id && started < from,
    );
    const last = new Map(
      earlier.map(({ condition, under, ending }) => [condition, { task: under.task, kind: ending?.kind }]),
    );
    const silentBefore = new Set(
      [...last.values()].flatMap(({ task, kind }) => (kind === "provider" ? [task] : [])),
    );
    return (
      earlier.some(({ ending }) => ending !== null && ending.outcome !== "non-result") &&
      [...provider].some((task) => !silentBefore.has(task))
    );
  };
  return {
    note(task: string, why: string | null, ending: Ending): void {
      answered ||= why === null;
      if (ending.outcome === "non-result" && ending.kind === "provider") provider.add(task);
      if (why === null) {
        silent.clear();
        provider.clear();
      } else if (silent.add(task).size >= SILENT) {
        throw new Error(
          `no solve of ${String(SILENT)} tasks in a row ran, so the comparison stops: ${why}. Run it again and it goes on from its log`,
        );
      }
    },
    tail(): void {
      if (provider.size === 0 || !(answered || resumedAnswered())) return;
      throw new Error(
        `the provider answered this run, then wrote nothing for its last ${plural(silent.size, "task")}, so the comparison stops before its report. Run it again and it goes on from its log`,
      );
    },
  };
}

function capReached(
  events: readonly LogEvent[],
  id: string,
  cap: Cap | undefined,
  running: number,
  unitCost?: number,
): boolean {
  const unit = (reserve: number) => unitCost ?? reserve;
  const left = budgetLeft(events);
  return (
    (cap !== undefined && billedFor(events, id) + (running + 1) * unit(cap.reserve) > cap.dollars) ||
    (left !== null && left.dollars < (running + 1) * unit(left.reserve))
  );
}

async function judgeAll(
  request: CheckpointRequest,
  fixed: ComparisonSpec,
  within: {
    readonly kill: AbortSignal;
    readonly faults: string[];
    readonly open: (laneSize: number) => number;
    readonly going: () => boolean;
    readonly includeAA: boolean;
  },
): Promise<void> {
  const { judge, log, id, concurrency } = request;
  if (judge === undefined) return;
  const { kill, faults, open, going, includeAA } = within;
  const width = Math.max(1, Math.min(concurrency, 2));
  const scope = includeAA ? NO_LABELS : ("cross-only" as const);
  let silent = 0;
  let fatal: string | null = null;
  const left = judgingLeft(readCompact(log, TRACE_KINDS), fixed, scope);
  const ask = async ({ task, first, second }: (typeof left)[number]) => {
    try {
      await judge.pair(task, { comparison: id, first, second }, kill);
      silent = 0;
    } catch (error) {
      const message = errorMessage(error);
      faults.push(`${first} against ${second}: ${message}`);
      silent += 1;
      if (nonRetryableProvider(message)) fatal ??= message;
    }
  };
  for (let at = 0; at < left.length; ) {
    if (fatal !== null || silent >= SILENT) break;
    const size = open(Math.min(width, left.length - at));
    if (size === 0) break;
    await Promise.all(left.slice(at, at + size).map(ask));
    at += size;
  }
  const still = going() ? judgingLeft(readCompact(log, TRACE_KINDS), fixed, scope) : [];
  if (still.length > 0) {
    throw new Error(
      `the judge gave no vote on ${plural(still.length, "pair")}, so the comparison stops before its report: run it again and it goes on from its log (${faults.at(-1) ?? "no fault recorded"})`,
    );
  }
}

async function ruleAll(
  request: Pick<CheckpointRequest, "log" | "concurrency" | "auditor">,
  stageFixed: ComparisonSpec,
  state: { readonly going: () => boolean; readonly rule: (solve: string, task: string) => Promise<void> },
): Promise<void> {
  const { log, concurrency, auditor } = request;
  const scope = new Set(stageFixed.tasks);
  const unruled = (ev: readonly LogEvent[]) => {
    const held = new Set(taskSets(ev).held);
    return rejections(ev, stageFixed, NO_LABELS).filter(
      ({ task, ruling }) => ruling === null && held.has(task) && scope.has(task),
    );
  };
  const left = unruled(readCompact(log, TRACE_KINDS));
  for (let at = 0; at < left.length && state.going(); at += concurrency) {
    await Promise.all(left.slice(at, at + concurrency).map(({ solve, task }) => state.rule(solve, task)));
  }
  const events = readCompact(log, TRACE_KINDS);
  const still = auditor === undefined || !state.going() ? [] : unruled(events);
  if (still.length > 0) {
    const silent = still.map(({ solve }) => solve);
    const why = auditErrorOf(events, silent);
    throw new Error(
      `the Referee gave no ruling on ${silent.join(", ")}, so the comparison stops before its report: run it again and it goes on from its log, where they are put to the Referee again${why === null ? "" : ` (${why})`}`,
    );
  }
}

function floor(request: CheckpointRequest, fixed: ComparisonSpec) {
  const { log, id, cap } = request;
  const halt = new AbortController();
  const kill = AbortSignal.any([halt.signal, ...(request.kill ? [request.kill] : [])]);
  const faults: string[] = [];
  let thrown: Error | null = null;
  let [running, capped] = [0, false];
  const before = readCompact(log, CALL_KINDS);
  const defects = new Set([
    ...before.flatMap(({ kind, data }) =>
      kind === TASK_STATE && data.session === id && data.state === "disputed" && isString(data.version)
        ? [data.version]
        : [],
    ),
    ...rejections(before, fixed, NO_LABELS).flatMap(({ task, ruling }) =>
      ruling === CHECK_DEFECT ? [task] : [],
    ),
  ]);
  const checkFailure = (task: string, harness: string, solve: string) => {
    defects.add(task);
    if (harness === fixed.old)
      dispute(log, id, task, { solve, reason: "its own check could not run on an answer" });
  };
  for (const { id: solve, under, ending } of solvesUnder(before, fixed)) {
    if (checkCouldNotRun(ending)) checkFailure(under.task, under.harness, solve);
  }
  const going = () => thrown === null && !kill.aborted && !capped && defects.size <= request.defects;
  const quiet = silence(log, id, before.length);
  const rule = async (solve: string, task: string): Promise<void> => {
    if (request.auditor === undefined) return;
    try {
      if ((await request.auditor(solve, task, kill)).ruling === CHECK_DEFECT) defects.add(task);
    } catch (error) {
      faults.push(`${solve}: ${errorMessage(error)}`);
    }
  };
  const drain = async (tasks: Job[][]): Promise<void> => {
    const sequence = async (jobs: Job[]): Promise<"reserve" | void> => {
      for (let job = jobs[0]; job !== undefined && going(); job = jobs[0]) {
        const events = readCompact(log, CALL_KINDS);
        if (!taskSets(events).held.includes(job.task)) return;
        if (capReached(events, id, cap, running)) {
          tasks.unshift(jobs);
          capped = running === 0;
          return "reserve";
        }
        running += 1;
        try {
          const solved = await request.solve(job.task, job.under, id, kill);
          quiet.note(job.task, unanswered(log, id, solved), solved.ending);
          if (checkCouldNotRun(solved.ending)) checkFailure(job.task, job.under.digest, solved.solve);
          if (rejected(solved.ending)) await rule(solved.solve, job.task);
          if (solved.ending.outcome !== "non-result") jobs.shift();
          else if (job.under.digest === fixed.old) return;
          else jobs.splice(0, jobs.length, ...jobs.filter(({ under }) => under.digest === fixed.old));
        } catch (error) {
          if (error instanceof BudgetExhausted) {
            tasks.unshift(jobs);
            capped = true;
            return "reserve";
          }
          if (!kill.aborted || error !== kill.reason) thrown ??= asError(error);
          halt.abort();
        } finally {
          running -= 1;
        }
      }
    };
    const worker = async () => {
      for (let jobs = tasks.shift(); jobs !== undefined && going(); jobs = tasks.shift()) {
        if ((await sequence(jobs)) === "reserve") return;
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, request.concurrency) }, worker));
  };
  const openJudge = (laneSize: number) => {
    if (!going()) return 0;
    const now = readCompact(log, CALL_KINDS);
    const cost = judgePairCost(now);
    if (laneSize > 1 && !capReached(now, id, cap, laneSize - 1, cost)) return laneSize;
    capped = capReached(now, id, cap, 0, cost);
    return capped ? 0 : 1;
  };
  const killed = () => {
    if (kill.aborted) throw new Error("the comparison was killed; run it again and it goes on from its log");
  };
  const solveAll = async (tasks: readonly string[], drainTasks = tasks, includeAA = true) => {
    const stageFixed: ComparisonSpec = { ...fixed, tasks };
    await drain(
      unsolvedJobs(
        request,
        fixed,
        drainTasks,
        readCompact(log, TRACE_KINDS),
        read(log, (kind) => kind !== "task.proposed"),
      ),
    );
    if (thrown !== null) throw thrown;
    killed();
    quiet.tail();
    await ruleAll(request, stageFixed, { going, rule });
    await judgeAll(request, stageFixed, { kill, faults, open: openJudge, going, includeAA });
    killed();
    return going();
  };
  return { solveAll, ruleLeft: () => ruleAll(request, fixed, { going, rule }), faults, capped: () => capped };
}

function begin(request: CheckpointRequest): ComparisonSpec {
  const { log, id } = request;
  const terms: JsonObject = {
    old: request.old.digest,
    fresh: request.fresh.digest,
    starter: request.starter.digest,
    setting: request.setting,
    solves: request.solves,
    level: request.level,
    defects: request.defects,
    cap: request.cap === undefined ? null : { ...request.cap },
    ...keyIfDefined("prediction", request.prediction),
    ...keyIfDefined("screen", request.screen),
    ...keyIfDefined("test", request.test),
    ...keyIfDefined("objective", request.objective === undefined ? undefined : { ...request.objective }),
    ...keyIfDefined(
      "judge",
      request.judge === undefined
        ? undefined
        : { weights: { ...request.judge.weights }, reviewer: request.judge.reviewer },
    ),
  };
  const was = startOf(readCompact(log, TRACE_KINDS), id);
  if (was === undefined) {
    append(log, STARTED, { session: id, ...terms, tasks: [...request.tasks] });
  } else {
    const moved = [...new Set([...Object.keys(terms), ...Object.keys(was)])]
      .filter(
        (name) =>
          !UNCOMPARED.has(name) &&
          !(name === "defects" && was.defects === undefined) &&
          !sameJsonValue(was[name], terms[name]),
      )
      .toSorted();
    if (moved.length > 0) {
      throw new Error(
        `comparison ${id} began on other terms (${moved.join(", ")}), and its solves so far were made for those: run it as it began, or under another id`,
      );
    }
  }
  const fixed = fixedIn(readCompact(log, TRACE_KINDS), id);
  if (fixed === null) throw new Error(`comparison ${id} wrote no start the log reads back`);
  return fixed;
}

export async function checkpoint(request: CheckpointRequest): Promise<Report> {
  const { log, id, old, fresh } = request;
  const before = reported(readCompact(log, TRACE_KINDS), id);
  if (before !== null) return before;
  if (old.digest === fresh.digest) {
    throw new Error(
      `a comparison sets two harnesses against each other, and both sides are ${old.digest}; the reference harness is read against itself beside every comparison`,
    );
  }
  refuseTerms(request, { log, id });
  const fixed = begin(request);
  const work = floor(request, fixed);
  await work.ruleLeft();
  const finish = (
    tasks: readonly string[],
    events: readonly LogEvent[],
    body: Omit<Report, "old" | "fresh" | "starter" | "disputed" | "capped">,
    screened = false,
  ): Report => {
    const states = taskStates(events);
    const report: Report = {
      old: fixed.old,
      fresh: fixed.fresh,
      starter: fixed.starter,
      ...body,
      disputed: tasks.filter((task) => states.get(task) === "disputed"),
      capped: work.capped(),
    };
    append(log, REPORTED, {
      session: id,
      tasks: tasks.length,
      solves: request.solves,
      level: request.level,
      setting: request.setting,
      broken: null,
      reviewFaults: [...work.faults],
      ...keyIfDefined("screened", screened ? true : undefined),
      ...asRecord(report),
    });
    return report;
  };
  const { screen } = fixed;
  const screenTasks =
    screen !== undefined && screen >= 2 && screen < fixed.tasks.length ? fixed.tasks.slice(0, screen) : null;
  const priorEvents = readCompact(log, TRACE_KINDS);
  const priorSolves = solvesUnder(priorEvents, fixed);
  const runScreen =
    screenTasks !== null && !priorSolves.some(({ under }) => !screenTasks.includes(under.task));
  if (runScreen && (await work.solveAll(screenTasks, screenTasks, false))) {
    const stage1Events = readCompact(log, TRACE_KINDS);
    const stage1 = compared(stage1Events, { ...fixed, tasks: screenTasks }, NO_LABELS);
    const { scored } = stage1;
    const scores =
      scored === null
        ? []
        : fixed.fresh === fixed.starter
          ? scored.differences.map((one) => -one)
          : scored.differences;
    if (scored !== null && isScreenLosing(scores, scored.test ?? fixed.test)) {
      return finish(screenTasks, stage1Events, { ...stage1, reading: "no-step", settled: UNSETTLED }, true);
    }
  }
  const went = await work.solveAll(
    fixed.tasks,
    runScreen && screen !== undefined ? fixed.tasks.slice(screen) : fixed.tasks,
    true,
  );
  const events = readCompact(log, TRACE_KINDS);
  if (went) return finish(fixed.tasks, events, { ...compared(events, fixed, NO_LABELS), settled: UNSETTLED });
  const { short, aside, withdrawn } = coverageOf(events, fixed);
  const objective = fixed.objective === undefined ? null : { ...fixed.objective, decided: 0 };
  return finish(fixed.tasks, events, {
    ...NOTHING,
    objective,
    short,
    aside,
    withdrawn,
    settled: UNSETTLED,
    reading: work.capped() ? "not-scored" : "check-defects",
  });
}
