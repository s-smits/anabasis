import { isScreenLosing, judgeIn, type JudgeWeights, type ObjectiveRule, THRIFT } from "../kernel/compare.ts";
import {
  auditErrorOf,
  countedSolves,
  ended,
  familiesOf,
  passed,
  ranUnder,
  solvesIn,
} from "../kernel/solves.ts";
import { append, CALL_KINDS, eventsOf, type LogEvent, readCompact, TRACE_KINDS } from "../kernel/log.ts";
import {
  canonicalFamily,
  type Cap,
  capHolds,
  poolOf,
  publicDraw,
  thriftLossBudget,
} from "../kernel/reports.ts";
import { billedFor } from "../kernel/meter.ts";
import { checkCouldNotRun, type Ending, nonRetryableProvider } from "../kernel/solve.ts";
import { taskSets, taskStates } from "../kernel/task.ts";
import { asRecord, isString, type JsonObject, keyIfDefined } from "../meta/json-shape.ts";
import { asError, errorMessage } from "../meta/process.ts";
import { sameJsonValue } from "../meta/digest.ts";
import { plural } from "../meta/text.ts";
import type { MarkRequest } from "../audit/judge.ts";
import type { AuditFinding } from "../audit/auditor.ts";
import { billedRate, judgingCost, Refused } from "./admission.ts";
import { BudgetExhausted, budgetLeft } from "./opening.ts";
import {
  CHECK_DEFECT,
  compared,
  type ComparisonSpec,
  coverageOf,
  effectiveFixed,
  fixedIn,
  judgingLeft,
  NO_LABELS,
  NOTHING,
  passesIn,
  rejections,
  type Report,
  reported,
  REPORTED,
  reportIn,
  screenedReading,
  solvesUnder,
  stage1Thrifty,
  STARTED,
  startOf,
  toLabel,
  UNSETTLED,
  wrongAsFailed,
} from "./comparison.ts";
import type { Practised } from "../builder/session.ts";
import type { PassLabel, Ruling } from "../audit/agreement.ts";

interface Kept {
  readonly dir: string;
  readonly digest: string;
}

export interface Judging {
  readonly weights: JudgeWeights;
  readonly reviewer: string;
  readonly mark: (version: string, asked: MarkRequest, kill: AbortSignal) => Promise<void>;
}

export interface CheckpointRequest {
  readonly log: string;
  readonly id: string;
  readonly old: Kept;
  readonly fresh: Kept;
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
    ((solve: string, version: string, kill: AbortSignal) => Promise<AuditFinding>) | undefined;
  readonly judge?: Judging | undefined;
  readonly screen?: number | undefined;
  readonly kill?: AbortSignal | undefined;
}

interface Job {
  readonly task: string;
  readonly under: Kept;
}
const SILENT = 3;
const TASK_STATE = "task.state";
const DISPUTABLE: ReadonlySet<string> = new Set(["held", "released"]);
const UNCOMPARED: ReadonlySet<string> = new Set([
  "session",
  "tasks",
  "retained",
  "screen",
  "test",
  "priced",
  "margin",
  "thrift",
  "thriftLoss",
  "scoring",
]);

const screenSplit = ({ screen, tasks }: Pick<ComparisonSpec, "screen" | "tasks">) =>
  screen !== undefined && screen < tasks.length
    ? ([tasks.slice(0, screen), tasks.slice(screen)] as const)
    : null;

export function scoredSet(events: readonly LogEvent[], target: number, contract: string) {
  const families = familiesOf(events);
  const inTurn = [
    ...Map.groupBy(publicDraw(events, poolOf(events).frontier, contract), (version) =>
      canonicalFamily(families.get(version) ?? version),
    ).values(),
  ].flatMap((family) => family.map((version, turn) => ({ version, turn })));
  const chosen = inTurn
    .toSorted((a, b) => a.turn - b.turn)
    .slice(0, target)
    .map(({ version }) => version);
  return { tasks: publicDraw(events, chosen, `${contract}:order`) };
}

function unsolvedJobs(
  request: Pick<CheckpointRequest, "id" | "old" | "fresh" | "solves">,
  fixed: ComparisonSpec,
  tasks: readonly string[],
  events: readonly LogEvent[],
): { readonly tasks: Job[][]; readonly short: Set<string> } {
  const { old, fresh, solves } = request;
  const wanted = new Set(tasks);
  const counted = Map.groupBy(
    solvesUnder(events, fixed).filter(({ counts: own }) => own),
    ({ under }) => under.task,
  );
  const short = new Set<string>();
  const stages = screenSplit(fixed) ?? [fixed.tasks];
  const jobs = stages.flatMap((slice) =>
    publicDraw(events, slice, fixed.id).flatMap((task, index) => {
      if (!wanted.has(task)) return [];
      const prior = (counted.get(task) ?? []).map(({ under }) => under.harness);
      const mirror = Array.from({ length: solves }, (_, at) =>
        index % 2 === at % 2 ? [old, fresh] : [fresh, old],
      ).flat();
      if (prior.every((digest, at) => digest === mirror[at]?.digest)) {
        return [mirror.slice(prior.length).map((under) => ({ task, under }))];
      }
      short.add(task);
      const oldDone = prior.filter((digest) => digest === old.digest).length;
      return [
        mirror
          .filter((under) => under === old)
          .slice(oldDone)
          .map((under) => ({ task, under })),
      ];
    }),
  );
  return { tasks: jobs, short };
}

export function refuseTerms(
  terms: Pick<CheckpointRequest, "tasks" | "solves" | "level" | "defects" | "concurrency" | "cap">,
  of: { readonly log: string; readonly id: string },
): void {
  const events = readCompact(of.log, TRACE_KINDS);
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
    throw new Refused("no held-out task to score: call compare again once the Examiner has written tasks");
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

function dispute(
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
  const lost = ending.outcome === "non-result" ? ending : null;
  if (lost?.kind === "sandbox-crash") return lost.reason;
  if (lost?.kind !== "provider") return null;
  if (nonRetryableProvider(lost.reason)) {
    throw new Error(
      `the provider refused in a way no retry clears (${lost.reason}), so the comparison stops. Run it again once the login works and it goes on from its log`,
    );
  }
  return asRecord(ran.end?.tokens)?.output === 0 ? lost.reason : null;
}

function silence(before: readonly LogEvent[], id: string) {
  const [silent, provider] = [new Set<string>(), new Set<string>()];
  let [answered, lastWhy] = [false, ""];
  const earlier = ranUnder(before).filter(({ start }) => start.comparison === id);
  const resumedAnswered = () => {
    const last = new Map(earlier.map((s) => [s.condition, { task: s.under.task, kind: s.ending?.kind }]));
    const prev = new Set([...last.values()].flatMap(({ task, kind }) => (kind === "provider" ? [task] : [])));
    return earlier.some((s) => passed(s) !== null) && [...provider].some((task) => !prev.has(task));
  };
  return {
    note(task: string, why: string | null, ending: Ending): void {
      answered ||= why === null;
      if (ending.outcome === "non-result" && ending.kind === "provider") {
        provider.add(task);
        if (why !== null) lastWhy = why;
      }
      if (why === null) {
        silent.clear();
        provider.clear();
        lastWhy = "";
      } else if (silent.add(task).size >= SILENT) {
        throw new Error(
          `no solve of ${String(SILENT)} tasks in a row ran, so the comparison stops: ${why}. Run it again and it goes on from its log`,
        );
      }
    },
    tail(): void {
      if (provider.size === 0 || !(answered || resumedAnswered())) return;
      const detail = lastWhy === "" ? "" : ` (${lastWhy})`;
      throw new Error(
        `the provider answered this run, then wrote nothing for its last ${plural(silent.size, "task")}${detail}, so the comparison stops before its report. Run it again and it goes on from its log`,
      );
    },
  };
}

type Need = (price: { readonly reserve: number; readonly solve: number; readonly mark: number }) => number;

function affords({ log, id, cap }: CheckpointRequest, need: Need): boolean {
  const events = readCompact(log, CALL_KINDS);
  const [left, mark] = [budgetLeft(events), judgingCost(events)];
  const rate = billedRate(ended(countedSolves(events, events.length, id)));
  const cost = (reserve: number) => need({ reserve, solve: rate ?? reserve, mark });
  return (
    (cap === undefined || billedFor(events, id) + cost(cap.reserve) <= cap.dollars) &&
    (left === null || left.dollars >= cost(left.reserve))
  );
}

const lanes = (width: number, lane: () => Promise<void>) => Promise.all(Array.from({ length: width }, lane));

function priorUnmarked(
  events: readonly LogEvent[],
  stage: ComparisonSpec,
  short: ReadonlySet<string>,
): number {
  const held = new Set(taskSets(events).held);
  const marked = new Set(
    eventsOf(events, "referee.marks").flatMap(({ event: { data } }) =>
      data.comparison === stage.id && isString(data.solve) ? [data.solve] : [],
    ),
  );
  return solvesUnder(events, stage).filter(
    ({ id, under, ending }) =>
      ending?.outcome === "pass" && held.has(under.task) && !short.has(under.task) && !marked.has(id),
  ).length;
}

function marker(
  request: CheckpointRequest,
  judge: Judging,
  stage: ComparisonSpec,
  {
    kill,
    faults,
    going,
    claim,
    initialUnmarked,
  }: {
    readonly kill: AbortSignal;
    readonly faults: string[];
    readonly going: () => boolean;
    readonly claim: (active: number, need: Need) => boolean;
    readonly initialUnmarked: number;
  },
) {
  const { log, id, concurrency } = request;
  const tries = new Map<string, number>();
  const left = () => [...judgingLeft(readCompact(log, TRACE_KINDS), stage).values()];
  let [silent, active, unmarked] = [0, 0, initialUnmarked];
  let fatal: string | null = null;
  const tripped = () => silent >= SILENT * concurrency;
  const live = () => fatal === null && going();
  const open = () => !tripped() && live();
  const markNeed: Need = ({ mark: each }) => (active + 1) * each;
  const mark = async (task: string, solve: string): Promise<void> => {
    active += 1;
    tries.set(solve, (tries.get(solve) ?? 0) + 1);
    try {
      await judge.mark(task, { comparison: id, solve }, kill);
      unmarked -= 1;
      silent = 0;
    } catch (error) {
      const message = errorMessage(error);
      faults.push(`${solve}: ${message}`);
      silent += 1;
      if (nonRetryableProvider(message)) fatal ??= message;
    } finally {
      active -= 1;
    }
  };
  const runPass = async (queue: { readonly task: string; readonly solve: string }[][]): Promise<void> => {
    await lanes(concurrency, async () => {
      for (let group = queue.shift(); group !== undefined; group = queue.shift()) {
        for (const [at, { task, solve }] of group.entries()) {
          if (!open()) return;
          if (!claim(active, markNeed)) {
            queue.unshift(group.slice(at));
            return;
          }
          await mark(task, solve);
        }
      }
    });
  };
  return {
    active: () => active,
    queue: (
      task: string,
      solve: string,
      unsolved: () => number,
      wanted: () => boolean,
    ): (() => Promise<void>) => {
      unmarked += 1;
      return async () => {
        if (!wanted()) {
          unmarked -= 1;
          return;
        }
        const total = unsolved();
        const whole: Need = (price) =>
          concurrency * price.reserve + total * price.solve + (unmarked + total) * price.mark;
        if (open() && affords(request, whole)) await mark(task, solve);
      };
    },
    finish: async (): Promise<void> => {
      for (let trips = Number(tripped()); trips < 2 && live(); trips += Number(tripped())) {
        silent = 0;
        const again = left().filter(({ solve }) => tries.get(solve) !== 2);
        if (again.length === 0) break;
        await runPass([...Map.groupBy(again, ({ task }) => task).values()]);
      }
      const still = going() ? left() : [];
      if (still.length > 0) {
        throw new Error(
          `the judge marked no point of ${plural(still.length, "answer")}, so the comparison stops before its report: run it again and it goes on from its log (${fatal ?? faults.at(-1) ?? "no fault recorded"})`,
        );
      }
    },
  };
}

function unruled(events: readonly LogEvent[], fixed: ComparisonSpec) {
  const held = new Set(taskSets(events).held);
  return rejections(events, fixed, NO_LABELS).filter(
    ({ task, ruling }) => ruling === null && held.has(task) && fixed.tasks.includes(task),
  );
}

async function ruleAll(
  request: Pick<CheckpointRequest, "log" | "concurrency" | "auditor">,
  stageFixed: ComparisonSpec,
  state: { readonly going: () => boolean; readonly rule: (solve: string, task: string) => Promise<void> },
): Promise<void> {
  const { log, concurrency, auditor } = request;
  const left = unruled(readCompact(log, TRACE_KINDS), stageFixed);
  await lanes(concurrency, async () => {
    for (let next = left.shift(); next !== undefined && state.going(); next = left.shift())
      await state.rule(next.solve, next.task);
  });
  const events = readCompact(log, TRACE_KINDS);
  const still = auditor === undefined || !state.going() ? [] : unruled(events, stageFixed);
  if (still.length > 0) {
    const silent = still.map(({ solve }) => solve);
    const why = auditErrorOf(events, silent);
    throw new Error(
      `the Referee gave no ruling on ${silent.join(", ")}, so the comparison stops before its report: run it again and it goes on from its log, where they are put to the Referee again${why === null ? "" : ` (${why})`}`,
    );
  }
}

function defectTracker(before: readonly LogEvent[], log: string, id: string, fixed: ComparisonSpec) {
  const defects = new Set(
    rejections(before, fixed, NO_LABELS).flatMap(({ task, ruling }) =>
      ruling === CHECK_DEFECT ? [task] : [],
    ),
  );
  const checkFailure = (task: string, harness: string, solve: string) => {
    defects.add(task);
    if (harness === fixed.old)
      dispute(log, id, task, { solve, reason: "its own check could not run on an answer" });
  };
  for (const { id: solve, under, ending } of solvesUnder(before, fixed)) {
    if (checkCouldNotRun(ending)) checkFailure(under.task, under.harness, solve);
  }
  return { defects, checkFailure };
}

async function drainTasks(
  request: CheckpointRequest,
  fixed: ComparisonSpec,
  ctx: {
    readonly tasks: Job[][];
    readonly short: Set<string>;
    readonly marks: ReturnType<typeof marker> | null;
    readonly kill: AbortSignal;
    readonly going: () => boolean;
    readonly claim: (active: number, need: Need) => boolean;
    readonly fail: (error: Error) => void;
    readonly cap: () => void;
    readonly quiet: ReturnType<typeof silence>;
    readonly checkFailure: (task: string, harness: string, solve: string) => void;
    readonly rule: (solve: string, task: string) => Promise<void>;
  },
): Promise<void> {
  const { log, id, concurrency } = request;
  const { tasks, short, marks } = ctx;
  const all = [...tasks];
  let running = 0;
  const remaining = () => running + all.reduce((sum, jobs) => sum + jobs.length, 0);
  const need: Need = ({ reserve, mark }) => (running + 1) * reserve + (marks?.active() ?? 0) * mark;
  const failUnknown = (error: unknown) => ctx.fail(asError(error));
  const ruleTask = async (task: string) => {
    for (const { solve: bad } of unruled(readCompact(log, TRACE_KINDS), { ...fixed, tasks: [task] }))
      if (ctx.going()) await ctx.rule(bad, task);
  };
  const sequence = async (jobs: Job[]): Promise<"reserve" | void> => {
    let marked = Promise.resolve();
    try {
      for (let job = jobs[0]; job !== undefined && ctx.going(); job = jobs[0]) {
        const { task, under } = job;
        if (!taskSets(readCompact(log, TRACE_KINDS)).held.includes(task)) {
          short.add(task);
          jobs.length = 0;
          return;
        }
        if (!affords(request, need)) {
          await marked;
          if (!ctx.going()) return;
          if (!ctx.claim(running + (marks?.active() ?? 0), need)) {
            tasks.unshift(jobs);
            return "reserve";
          }
        }
        jobs.shift();
        try {
          let solved: Practised;
          running += 1;
          try {
            solved = await request.solve(task, under, id, ctx.kill);
          } finally {
            running -= 1;
          }
          const { solve, ending } = solved;
          ctx.quiet.note(task, unanswered(log, id, solved), ending);
          if (checkCouldNotRun(ending)) ctx.checkFailure(task, under.digest, solve);
          if (ending.outcome === "non-result") {
            short.add(task);
            jobs.splice(
              0,
              jobs.length,
              ...(under.digest === fixed.old ? [] : jobs.filter((one) => one.under.digest === fixed.old)),
            );
          }
          if (marks !== null && !short.has(task) && ending.outcome === "pass") {
            marked = marked
              .then(marks.queue(task, solve, remaining, () => !short.has(task)))
              .catch(failUnknown);
          }
          if (jobs.length === 0) await ruleTask(task);
        } catch (error) {
          if (error instanceof BudgetExhausted) {
            ctx.cap();
            return "reserve";
          }
          failUnknown(error);
        }
      }
    } finally {
      await marked;
    }
  };
  await lanes(concurrency, async () => {
    for (let jobs = tasks.shift(); jobs !== undefined && ctx.going(); jobs = tasks.shift())
      if ((await sequence(jobs)) === "reserve") return;
  });
}

function floor(request: CheckpointRequest, fixed: ComparisonSpec) {
  const { log, id } = request;
  const halt = new AbortController();
  const kill = AbortSignal.any([halt.signal, ...(request.kill ? [request.kill] : [])]);
  const faults: string[] = [];
  let thrown: Error | null = null;
  let capped = false;
  const before = readCompact(log, CALL_KINDS);
  const { defects, checkFailure } = defectTracker(before, log, id, fixed);
  const going = () => thrown === null && !kill.aborted && !capped && defects.size <= request.defects;
  const quiet = silence(before, id);
  const claim = (active: number, need: Need): boolean => {
    if (affords(request, need)) return true;
    capped = active <= 0;
    return false;
  };
  const fail = (error: Error) => {
    if (error !== kill.reason) thrown ??= error;
    halt.abort();
  };
  const rule = async (solve: string, task: string): Promise<void> => {
    if (request.auditor === undefined) return;
    try {
      if ((await request.auditor(solve, task, kill)).ruling === CHECK_DEFECT) defects.add(task);
    } catch (error) {
      faults.push(`${solve}: ${errorMessage(error)}`);
    }
  };
  const killed = () => {
    if (kill.aborted) throw new Error("the comparison was killed; run it again and it goes on from its log");
  };
  const solveAll = async (tasks: readonly string[], drainList: readonly string[]) => {
    const stage: ComparisonSpec = { ...fixed, tasks };
    const snapshot = readCompact(log, TRACE_KINDS);
    const { tasks: queued, short } = unsolvedJobs(request, fixed, drainList, snapshot);
    const marks =
      request.judge === undefined
        ? null
        : marker(request, request.judge, stage, {
            kill,
            faults,
            going,
            claim,
            initialUnmarked: priorUnmarked(snapshot, stage, short),
          });
    const cap = () => {
      capped = true;
    };
    await drainTasks(request, fixed, {
      tasks: queued,
      short,
      marks,
      kill,
      going,
      claim,
      fail,
      cap,
      quiet,
      checkFailure,
      rule,
    });
    if (thrown !== null) throw thrown;
    killed();
    quiet.tail();
    await ruleAll(request, stage, { going, rule });
    await marks?.finish();
    killed();
    return going();
  };
  return { solveAll, ruleLeft: () => ruleAll(request, fixed, { going, rule }), faults, capped: () => capped };
}

function begin(request: CheckpointRequest): ComparisonSpec {
  const { log, id } = request;
  const before = readCompact(log, TRACE_KINDS);
  const thrift = request.judge === undefined;
  const thriftLoss = thrift ? thriftLossBudget(before) : undefined;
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
    ...keyIfDefined("test", request.judge?.weights.marks === true ? "sign" : undefined),
    priced: true,
    margin: true,
    ...keyIfDefined("thrift", thrift ? true : undefined),
    ...keyIfDefined(
      "thriftLoss",
      thriftLoss !== undefined && thriftLoss < THRIFT.loss ? thriftLoss : undefined,
    ),
    ...keyIfDefined("objective", request.objective === undefined ? undefined : { ...request.objective }),
    ...keyIfDefined(
      "judge",
      request.judge === undefined
        ? undefined
        : { weights: { ...request.judge.weights }, reviewer: request.judge.reviewer },
    ),
  };
  const was = startOf(before, id);
  const weights = was === undefined ? request.judge?.weights : judgeIn(was);
  if (weights !== undefined && weights.marks !== true) {
    throw new Error(`comparison ${id} began under votes between two answers: continue it at its own commit`);
  }
  if (was === undefined) {
    append(log, STARTED, { session: id, ...terms, tasks: [...request.tasks] });
  } else {
    const moved = [...new Set([...Object.keys(terms), ...Object.keys(was)])]
      .filter((name) => !UNCOMPARED.has(name) && !sameJsonValue(was[name], terms[name]))
      .toSorted();
    if (moved.length > 0) {
      throw new Error(
        `comparison ${id} began on other terms (${moved.join(", ")}), and its solves so far were made for those: run it as it began, or under another id`,
      );
    }
  }
  const fixed = fixedIn(was === undefined ? readCompact(log, TRACE_KINDS) : before, id);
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
  const split = screenSplit(fixed);
  const runScreen =
    split !== null &&
    !solvesUnder(readCompact(log, TRACE_KINDS), fixed).some(({ under }) => !split[0].includes(under.task));
  if (runScreen && (await work.solveAll(split[0], split[0]))) {
    const stage1Events = readCompact(log, TRACE_KINDS);
    const screened = { ...fixed, tasks: split[0] };
    const stage1 = compared(stage1Events, screened, NO_LABELS);
    const { scored } = stage1;
    if (
      scored !== null &&
      isScreenLosing(scored.differences, fixed.test) &&
      !stage1Thrifty(stage1Events, screened, NO_LABELS)
    ) {
      return finish(
        screened.tasks,
        stage1Events,
        { ...stage1, reading: "no-step", settled: UNSETTLED },
        true,
      );
    }
  }
  const went = await work.solveAll(fixed.tasks, runScreen ? split[1] : fixed.tasks);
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

export function settleReading(
  log: string,
  id: string,
  labels: ReadonlyMap<string, Ruling>,
  passes: ReadonlyMap<string, PassLabel> = new Map(),
): Report {
  const before = readCompact(log, TRACE_KINDS);
  const last = eventsOf(before, REPORTED).findLast(({ event }) => event.data.session === id)?.event.data;
  if (last === undefined) throw new Error(`comparison ${id} has no report to settle`);
  const [report, fixed] = [reportIn(last), fixedIn(before, id)];
  if (report.settled !== null && report.settled !== UNSETTLED) {
    const was = { ...report.settled.labels, ...report.settled.passes };
    const given = new Map<string, string>([...labels, ...passes]);
    const other = [...new Set([...given.keys(), ...Object.keys(was)])].filter(
      (solve) => given.get(solve) !== was[solve],
    );
    if (other.length > 0) {
      throw new Error(
        `comparison ${id} is settled already, and these labels are not the ones it was settled on (${other.join(", ")}): a comparison is settled once`,
      );
    }
    return report;
  }
  if (fixed === null) {
    throw new Error(
      `comparison ${id} reads ${report.reading} and compared nothing, so there is nothing to settle`,
    );
  }
  const { aside, others } = toLabel(before, id);
  const known = new Set([...aside, ...others]);
  const stray = [...labels.keys()].find((solve) => !known.has(solve));
  if (stray !== undefined) throw new Error(`${stray} is no rejected answer of comparison ${id}`);
  const valid = new Set(passesIn(before, id));
  const unpassed = [...passes.keys()].find((solve) => !valid.has(solve));
  if (unpassed !== undefined) throw new Error(`${unpassed} is no answer that passed in comparison ${id}`);
  const versionOf = new Map(ranUnder(before).map((solve) => [solve.id, solve.under.task] as const));
  const defects = [...labels].flatMap(([solve, label]) => (label === CHECK_DEFECT ? [solve] : []));
  const reason = "a person labelled the rejection a check defect";
  const screened = last.screened === true;
  const effective = effectiveFixed(fixed, screened);
  const passEntries = Object.fromEntries(passes);
  const preview = wrongAsFailed(before, labels, passEntries);
  if (report.scored !== null) {
    const open = judgingLeft(before, effective);
    const missing = [...judgingLeft(preview.events, effective, preview.labels).keys()].filter(
      (one) => !open.has(one),
    );
    if (missing.length > 0) {
      throw new Error(
        `comparison ${id} cannot settle: relabelling leaves ${plural(missing.length, "answer")} unjudged`,
      );
    }
  }
  const disputed = defects.flatMap((solve) => {
    const version = versionOf.get(solve) ?? "";
    return dispute(log, id, version, { solve, reason }) ? [version] : [];
  });
  const failed =
    disputed.length === 0 ? preview : wrongAsFailed(readCompact(log, TRACE_KINDS), labels, passEntries);
  let raw: Omit<Report, "old" | "fresh" | "starter" | "disputed" | "capped" | "settled">;
  if (report.scored === null) {
    const { short, aside: nextAside, withdrawn } = coverageOf(failed.events, effective, failed.labels);
    const states = taskStates(failed.events);
    raw = { ...report, short, aside: nextAside.filter((task) => states.get(task) !== "disputed"), withdrawn };
  } else {
    raw = compared(failed.events, effective, failed.labels);
  }
  const found = { ...raw, reading: screenedReading(raw.reading, screened) };
  const settled: Report = {
    ...report,
    ...found,
    disputed: [...new Set([...report.disputed, ...disputed])],
    settled: {
      labelled: labels.size,
      defects: defects.length,
      disputed,
      restored:
        report.scored === null ? [] : found.versions.filter((version) => report.aside.includes(version)),
      labels: Object.fromEntries(labels),
      passes: passEntries,
    },
  };
  append(log, REPORTED, { ...last, ...asRecord(settled) });
  return settled;
}
