import type { JudgeWeights, ObjectiveRule, StepTest } from "../kernel/compare.ts";
import { familiesOf } from "../kernel/history.ts";
import { append, isReferenceChange, type LogEvent, read } from "../kernel/log.ts";
import { type Cap, capHolds, lastReports, poolOf, publicDraw } from "../kernel/reports.ts";
import { billedFor } from "../kernel/meter.ts";
import { checkCouldNotRun, type Ending, nonRetryableProvider } from "../kernel/solve.ts";
import { auditErrorOf, ranUnder, rejected, solvesIn } from "../kernel/solves.ts";
import { taskSets, taskStates } from "../kernel/task.ts";
import { asRecord, isString, type JsonObject } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { asError, errorMessage } from "../meta/runtime-values.ts";
import { sameJsonValue } from "../meta/stable-json.ts";
import { plural } from "../meta/text.ts";
import type { PairRequest } from "../audit/judge.ts";
import type { AuditFinding } from "../audit/auditor.ts";
import { JUDGED_TASK_DOLLARS, Refused } from "./admission.ts";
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
  readonly again: boolean;
}
const SILENT = 3;
const FAMILY_SHARE = 0.4;
export const OVERLAP_LIMIT = 0.8;
export const SCREEN_TASKS = 8;
export const SCREEN_MIN_TASKS = 12;
const TASK_STATE = "task.state";
const DISPUTABLE: ReadonlySet<string> = new Set(["held", "released"]);
const UNCOMPARED: ReadonlySet<string> = new Set(["session", "tasks", "retained", "screen", "test"]);

export function scoredSet(
  events: readonly LogEvent[],
  target: number,
  contract: string,
): { tasks: string[] } {
  const isScoredStart = ({ kind, data }: LogEvent) => kind === STARTED && data.ladder !== true;
  const began = events.findLastIndex(isScoredStart);
  const since = new Set(tasksByEpoch(events.slice(began + 1)).flat());
  const reportsBySession = new Map(lastReports(events).map((report) => [report.session, report.data]));
  const drawCounts = new Map<string, number>();
  for (const { data } of events.filter(isScoredStart)) {
    const report = isString(data.session) ? reportsBySession.get(data.session) : undefined;
    for (const version of executedTasks(data, report)) {
      drawCounts.set(version, (drawCounts.get(version) ?? 0) + 1);
    }
  }
  const held = new Set(poolOf(events).frontier);
  const count = Math.min(target, held.size);
  const rank = (version: string) => (since.has(version) ? -1 : (drawCounts.get(version) ?? 0));
  const tiers = tasksByEpoch(events)
    .toReversed()
    .flatMap((epoch) => {
      const byRank = Map.groupBy(
        epoch.filter((version) => held.has(version)),
        rank,
      );
      return [...byRank.keys()].toSorted((a, b) => a - b).map((key) => byRank.get(key) ?? []);
    });
  const families = familiesOf(events);
  const familyOf = (version: string) => families.get(version) ?? version;
  const cap = new Set([...held].map(familyOf)).size >= 3 ? Math.ceil(count * FAMILY_SHARE) : count;
  const order = tiers.flatMap((tier) => {
    const byFamily = Map.groupBy(publicDraw(events, tier, contract), familyOf);
    const most = Math.max(0, ...[...byFamily.values()].map((group) => group.length));
    return Array.from({ length: most }, (_, pass) =>
      [...byFamily.values()].flatMap((group) => group.slice(pass, pass + 1)),
    ).flat();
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
): {
  readonly ratio: number;
  readonly overlap: number;
  readonly total: number;
  readonly priorSession: string;
} | null {
  const promotedAt = events.findLastIndex(({ kind }) => isReferenceChange(kind));
  const prior = lastReports(events).findLast(
    ({ index, data }) =>
      index > promotedAt &&
      data.old === reference &&
      data.fresh !== data.starter &&
      data.reading !== "not-scored",
  );
  if (prior?.data.reading !== "no-step") return null;
  const priorStart = events.findLast(
    ({ kind, data }) => kind === STARTED && data.session === prior.session,
  )?.data;
  const priorTasks = executedTasks(priorStart, prior.data);
  const priorRetained = new Set(
    Array.isArray(priorStart?.retained) ? priorStart.retained.filter(isString) : [],
  );
  const priorFrontier = new Set(priorTasks.filter((task) => !priorRetained.has(task)));
  if (priorFrontier.size === 0) return null;
  const frontier = scoredSet(events, target, contract).tasks;
  if (frontier.length === 0) return null;
  const overlap = frontier.filter((task) => priorFrontier.has(task)).length;
  return { ratio: overlap / frontier.length, overlap, total: frontier.length, priorSession: prior.session };
}

function stageDraws(events: readonly LogEvent[], fixed: ComparisonSpec): readonly (readonly string[])[] {
  const { screen, tasks, id } = fixed;
  if (screen !== undefined && screen >= 2 && screen < tasks.length) {
    return [publicDraw(events, tasks.slice(0, screen), id), publicDraw(events, tasks.slice(screen), id)];
  }
  return [publicDraw(events, tasks, id)];
}

function unsolvedJobs(
  request: Pick<CheckpointRequest, "id" | "old" | "fresh" | "solves">,
  fixed: ComparisonSpec,
  tasks: readonly string[],
  events: readonly LogEvent[],
): Job[][] {
  const { old, fresh, solves } = request;
  const wanted = new Set(tasks);
  const counted = Map.groupBy(
    solvesUnder(events, fixed)
      .filter(({ counts: own }) => own)
      .toSorted((a, b) => a.started - b.started),
    ({ under }) => under.task,
  );
  return stageDraws(events, fixed).flatMap((stage) =>
    stage.flatMap((task, index) => {
      if (!wanted.has(task)) return [];
      const prior = (counted.get(task) ?? []).map(({ under }) => under.harness);
      const mirror = Array.from({ length: solves }, (_, at) =>
        (index + at) % 2 === 0 ? [old, fresh] : [fresh, old],
      ).flat();
      if (prior.length <= mirror.length && prior.every((digest, at) => digest === mirror[at]?.digest)) {
        return [mirror.slice(prior.length).map((under) => ({ task, under, again: false }))];
      }
      const oldDone = prior.filter((digest) => digest === old.digest).length;
      return [
        Array.from({ length: Math.max(0, solves - oldDone) }, () => ({ task, under: old, again: false })),
      ];
    }),
  );
}

function counts(value: number, least: number): boolean {
  return Number.isInteger(value) && value >= least;
}

function refuseUnscorable({ tasks }: Terms, log: string): void {
  if (tasks.length === 0) {
    throw new Refused("no held-out task to score: call examine to hold out fresh tasks, then compare");
  }
  const twice = tasks.find((version, index) => tasks.indexOf(version) !== index);
  if (twice !== undefined) throw new Error(`task ${twice} is listed twice among the tasks to score`);
  const events = read(log);
  const sets = taskSets(events);
  const unfit = tasks.find(
    (version) => !sets.held.includes(version) && sets.states.get(version) !== "disputed",
  );
  if (unfit !== undefined) {
    const state = sets.states.get(unfit);
    const why = state === undefined ? "not proposed" : state === "held" ? "short of its gate" : state;
    throw new Error(`task ${unfit} is ${why}, and only a held-out task is scored`);
  }
}

function refuseUnreadable(terms: Terms): void {
  if (!counts(terms.solves, 1) || !counts(terms.concurrency, 1) || !counts(terms.defects, 0)) {
    throw new Error(
      "a comparison needs whole numbers: at least one solve a harness, one solve at a time, and no fewer than no check defects",
    );
  }
  if (!(terms.level > 0 && terms.level < 1)) throw new Error("a sign test's level lies between 0 and 1");
  if (terms.cap !== undefined && !capHolds(terms.cap)) {
    throw new Error("a cap and its reserve are dollars, and both are more than nothing");
  }
}

export function refuseTerms(terms: Terms, of: { readonly log: string; readonly id: string }): void {
  const events = read(of.log);
  if (reported(events, of.id) !== null) return;
  refuseUnreadable(terms);
  if (startOf(events, of.id) === undefined) refuseUnscorable(terms, of.log);
}

export function dispute(
  log: string,
  id: string,
  version: string,
  found: { solve: string; reason: string },
): boolean {
  const state = taskStates(read(log)).get(version);
  if (state === undefined || !DISPUTABLE.has(state)) return false;
  append(log, TASK_STATE, { version, state: "disputed", session: id, ...found });
  return true;
}

function unanswered(log: string, id: string, { solve, ending }: Practised): string | null {
  const ran = solvesIn(read(log)).find((each) => each.id === solve);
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

function unruledOf(events: readonly LogEvent[], fixed: ComparisonSpec) {
  const held = new Set(taskSets(events).held);
  const scope = new Set(fixed.tasks);
  return rejections(events, fixed, NO_LABELS).filter(
    ({ task, ruling }) => ruling === null && held.has(task) && scope.has(task),
  );
}

function silence(log: string, id: string, from: number) {
  const [silent, provider] = [new Set<string>(), new Set<string>()];
  let answered = false;
  const resumedAnswered = () => {
    const earlier = ranUnder(read(log)).filter(
      ({ start, started }) => start.comparison === id && started < from,
    );
    const lastByCondition = new Map<string, { readonly task: string; readonly kind: unknown }>();
    for (const { condition, under, ending } of earlier) {
      lastByCondition.set(condition, { task: under.task, kind: ending?.kind });
    }
    const silentBefore = new Set(
      [...lastByCondition.values()].flatMap(({ task, kind }) => (kind === "provider" ? [task] : [])),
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

function knownDefects(before: readonly LogEvent[], id: string, fixed: ComparisonSpec): Set<string> {
  return new Set([
    ...before.flatMap(({ kind, data }) =>
      kind === TASK_STATE && data.session === id && data.state === "disputed" && isString(data.version)
        ? [data.version]
        : [],
    ),
    ...rejections(before, fixed, NO_LABELS).flatMap(({ task, ruling }) =>
      ruling === CHECK_DEFECT ? [task] : [],
    ),
  ]);
}

function capReached(
  events: readonly LogEvent[],
  id: string,
  cap: Cap | undefined,
  running: number,
  reserveCap?: number,
): boolean {
  const unit = (reserve: number) => (reserveCap === undefined ? reserve : Math.min(reserve, reserveCap));
  const overCap =
    cap !== undefined && billedFor(events, id) + (running + 1) * unit(cap.reserve) > cap.dollars;
  const left = budgetLeft(events);
  return overCap || (left !== null && left.dollars < (running + 1) * unit(left.reserve));
}

export function capStopped(
  events: readonly LogEvent[],
  id: string,
  cap: Cap | undefined,
  shortCount: number,
  judgingLeftCount: number,
): boolean {
  return (
    (shortCount > 0 && capReached(events, id, cap, 0)) ||
    (judgingLeftCount > 0 &&
      capReached(events, id, cap, Math.min(1, judgingLeftCount - 1), JUDGED_TASK_DOLLARS))
  );
}

async function judgeAll(
  request: CheckpointRequest,
  fixed: ComparisonSpec,
  within: {
    readonly kill: AbortSignal;
    readonly faults: string[];
    readonly open: (laneSize: number) => boolean;
    readonly going: () => boolean;
  },
  scope: "all" | "mirrored" = "all",
): Promise<void> {
  const { judge, log, id, concurrency } = request;
  if (judge === undefined) return;
  const { kill, faults, open, going } = within;
  const width = Math.max(1, Math.min(concurrency, 2));
  let silent = 0;
  let fatal: string | null = null;
  const ask = async (what: string, asked: () => Promise<void>): Promise<boolean> => {
    try {
      await asked();
      silent = 0;
      return true;
    } catch (error) {
      const message = errorMessage(error);
      faults.push(`${what}: ${message}`);
      silent += 1;
      if (nonRetryableProvider(message)) fatal ??= message;
      return false;
    }
  };
  const active = (laneSize: number) => open(laneSize) && fatal === null && silent < SILENT;
  const left = judgingLeft(read(log), fixed, scope);
  for (let at = 0; at < left.length; at += width) {
    const lane = left.slice(at, at + width);
    if (!active(lane.length)) break;
    await Promise.all(
      lane.map(({ task, first, second }) =>
        ask(`${first} against ${second}`, () => judge.pair(task, { comparison: id, first, second }, kill)),
      ),
    );
  }
  const still = going() ? judgingLeft(read(log), fixed, scope) : [];
  if (still.length > 0) {
    throw new Error(
      `the judge gave no vote on ${plural(still.length, "pair")}, so the comparison stops before its report: run it again and it goes on from its log (${faults.at(-1) ?? "no fault recorded"})`,
    );
  }
}

async function ruleAll(
  request: Pick<CheckpointRequest, "log" | "concurrency" | "auditor">,
  stageFixed: ComparisonSpec,
  state: {
    readonly going: () => boolean;
    readonly rule: (solve: string, task: string) => Promise<void>;
  },
): Promise<void> {
  const { log, concurrency, auditor } = request;
  const left = unruledOf(read(log), stageFixed);
  for (let at = 0; at < left.length; at += concurrency) {
    if (!state.going()) break;
    const lane = left.slice(at, at + concurrency);
    await Promise.all(lane.map(({ solve, task }) => state.rule(solve, task)));
  }
  const events = read(log);
  const still = auditor === undefined || !state.going() ? [] : unruledOf(events, stageFixed);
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
  const before = read(log);
  const defects = knownDefects(before, id, fixed);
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
  const run = async ({ task, under }: Job): Promise<Practised> => {
    const solved = await request.solve(task, under, id, kill);
    const { solve, ending } = solved;
    quiet.note(task, unanswered(log, id, solved), ending);
    if (checkCouldNotRun(ending)) {
      defects.add(task);
      const reason = "its own check could not run on an answer";
      if (under.digest === fixed.old) dispute(log, id, task, { solve, reason });
    }
    return solved;
  };
  const drain = async (tasks: Job[][]): Promise<void> => {
    const sequence = async (jobs: Job[]): Promise<"reserve" | void> => {
      for (let job = jobs[0]; job !== undefined && going(); job = jobs[0]) {
        const events = read(log);
        if (!taskSets(events).held.includes(job.task)) return;
        if (capReached(events, id, cap, running)) {
          tasks.unshift(jobs);
          capped = running === 0;
          return "reserve";
        }
        running += 1;
        try {
          const solved = await run(job);
          if (rejected(solved.ending)) await rule(solved.solve, job.task);
          if (solved.ending.outcome !== "non-result") jobs.shift();
          else if (checkCouldNotRun(solved.ending) || job.again) {
            if (job.under.digest === fixed.old) return;
            jobs.splice(0, jobs.length, ...jobs.filter(({ under }) => under.digest === fixed.old));
          } else jobs[0] = { ...job, again: true };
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
    const worker = async (): Promise<void> => {
      for (let jobs = tasks.shift(); jobs !== undefined && going(); jobs = tasks.shift()) {
        if ((await sequence(jobs)) === "reserve") return;
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, request.concurrency) }, worker));
  };
  const ruleLeft = (stageFixed: ComparisonSpec = fixed) => ruleAll(request, stageFixed, { going, rule });
  const openJudge = (laneSize: number) => {
    capped ||= going() && capReached(read(log), id, cap, Math.max(0, laneSize - 1), JUDGED_TASK_DOLLARS);
    return going();
  };
  const judgeLeft = (stageFixed: ComparisonSpec = fixed, scope: "all" | "mirrored" = "all") =>
    judgeAll(request, stageFixed, { kill, faults, open: openJudge, going }, scope);
  const killed = () => {
    if (kill.aborted) throw new Error("the comparison was killed; run it again and it goes on from its log");
  };
  const solveAll = async (
    tasks: readonly string[],
    screening = false,
    drainTasks: readonly string[] = tasks,
  ): Promise<boolean> => {
    const stageFixed: ComparisonSpec = { ...fixed, tasks };
    await drain(unsolvedJobs(request, fixed, drainTasks, read(log)));
    if (thrown !== null) throw thrown;
    killed();
    quiet.tail();
    await ruleLeft(stageFixed);
    if (!screening || fixed.judge?.tieBreak !== true) await judgeLeft(stageFixed);
    killed();
    return going();
  };
  const judgeMirrored = async (stageFixed: ComparisonSpec): Promise<boolean> => {
    await judgeLeft(stageFixed, "mirrored");
    killed();
    return going();
  };
  return { solveAll, ruleLeft, judgeMirrored, faults, capped: () => capped };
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
  const was = startOf(read(log), id);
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
  const fixed = fixedIn(read(log), id);
  if (fixed === null) throw new Error(`comparison ${id} wrote no start the log reads back`);
  return fixed;
}

function write(
  request: Pick<CheckpointRequest, "log" | "id" | "tasks" | "solves" | "level" | "setting">,
  report: Report,
  beside: {
    readonly broken: string | null;
    readonly reviewFaults: readonly string[];
    readonly screened?: true;
  },
): Report {
  append(request.log, REPORTED, {
    session: request.id,
    tasks: request.tasks.length,
    solves: request.solves,
    level: request.level,
    setting: request.setting,
    broken: beside.broken,
    reviewFaults: [...beside.reviewFaults],
    ...keyIfDefined("screened", beside.screened),
    ...asRecord(report),
  });
  return report;
}

export async function checkpoint(request: CheckpointRequest): Promise<Report> {
  const { log, id, old, fresh } = request;
  const before = reported(read(log), id);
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
    return write({ ...request, tasks }, report, {
      broken: null,
      reviewFaults: work.faults,
      ...(screened ? { screened: true } : {}),
    });
  };
  const { screen } = fixed;
  const screenTasks =
    screen !== undefined && screen >= 2 && screen < fixed.tasks.length ? fixed.tasks.slice(0, screen) : null;
  const screenSet = screenTasks === null ? null : new Set(screenTasks);
  const priorEvents = read(log);
  const priorSolves = solvesUnder(priorEvents, fixed);
  const startedTasks = new Set(priorSolves.map(({ under }) => under.task));
  const heldTasks = new Set(taskSets(priorEvents).held);
  const runScreen =
    screenTasks !== null &&
    screenSet !== null &&
    !priorSolves.some(({ under }) => !screenSet.has(under.task));
  const skipStage1 =
    screenTasks !== null &&
    (runScreen || screenTasks.every((task) => !heldTasks.has(task) || startedTasks.has(task)));
  if (runScreen && (await work.solveAll(screenTasks, true))) {
    const stage1Fixed = { ...fixed, tasks: screenTasks };
    const stage1Events = read(log);
    const stage1 = compared(stage1Events, stage1Fixed, NO_LABELS);
    const { scored } = stage1;
    if (
      scored !== null &&
      scored.wins + scored.losses >= 2 &&
      scored.differences.reduce((total, one) => total + one, 0) < 0
    ) {
      if (fixed.judge?.tieBreak === true && !(await work.judgeMirrored(stage1Fixed))) {
        const stoppedEvents = read(log);
        return finish(
          screenTasks,
          stoppedEvents,
          stopped(stoppedEvents, stage1Fixed, work.capped() ? "not-scored" : "check-defects"),
          true,
        );
      }
      const finalEvents = fixed.judge?.tieBreak === true ? read(log) : stage1Events;
      const finalStage1 =
        fixed.judge?.tieBreak === true ? compared(finalEvents, stage1Fixed, NO_LABELS) : stage1;
      return finish(
        screenTasks,
        finalEvents,
        { ...finalStage1, reading: "no-step", settled: UNSETTLED },
        true,
      );
    }
  }
  const went = await work.solveAll(
    fixed.tasks,
    false,
    skipStage1 && screen !== undefined ? fixed.tasks.slice(screen) : fixed.tasks,
  );
  const events = read(log);
  return finish(
    fixed.tasks,
    events,
    went
      ? { ...compared(events, fixed, NO_LABELS), settled: UNSETTLED }
      : stopped(events, fixed, work.capped() ? "not-scored" : "check-defects"),
  );
}

function stopped(
  events: readonly LogEvent[],
  fixed: ComparisonSpec,
  reading: "not-scored" | "check-defects",
) {
  const { short, aside, disputed, withdrawn } = coverageOf(events, fixed);
  return {
    ...NOTHING,
    objective: fixed.objective === undefined ? null : { ...fixed.objective, decided: 0 },
    short,
    aside,
    disputed,
    withdrawn,
    settled: UNSETTLED,
    reading,
  } as const;
}
