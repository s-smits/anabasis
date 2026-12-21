import {
  differenceOf,
  isSignificant,
  isSignificantTwoSided,
  isStepResult,
  judgeIn,
  type Paired,
  pointsOf,
  poweredFloor,
  scoresIn,
  type StepTest,
  stepTestIn,
  type Tally,
  testedSet,
  testOf,
  wholePoints,
} from "../kernel/compare.ts";
import { OPENING, writersOf } from "../kernel/solves.ts";
import { type EventKind, eventsOf, isReferenceChange, type LogEvent } from "../kernel/log.ts";
import { type ComparisonReport, freshIncumbent, lastReports, pairsReported } from "../kernel/reports.ts";
import { heldAtGate } from "../kernel/task.ts";
import {
  asArray,
  asRecord,
  asString,
  isBoolean,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  numberOf,
  textOf,
} from "../meta/json-shape.ts";
import { keysIf } from "../meta/optional-key.ts";

interface ControlSlice {
  readonly controls: number;
  readonly errors: number;
}

export interface FalsePromotion {
  readonly attempts: number;
  readonly errors: number;
  readonly either: number;
  readonly controls: number;
  readonly incapable: number;
  readonly tied: number;
  readonly byMeasure: Readonly<Record<"validity" | "objective", ControlSlice>>;
  readonly levels: readonly number[];
  readonly union: number;
}

export interface Epoch {
  readonly nth: number;
  readonly reference: string;
  readonly from: number;
  readonly to: number | null;
  readonly promoted: string | null;
  readonly tasks: readonly string[];
  readonly sessions: number;
  readonly comparisons: readonly { readonly id: string; readonly reading: string }[];
  readonly incumbentOnly?: true;
  readonly starter_tally: Tally | null;
  readonly starter_read: string | null;
  readonly confirmed: boolean | null;
  readonly reverted?: boolean;
  readonly falsePromotion: FalsePromotion;
}

export const TASK_COHORTS = ["selection", "prior-unseen", "post-promotion"] as const;
export type TaskCohort = (typeof TASK_COHORTS)[number];

export interface Split {
  readonly whole: Tally;
  readonly validity: Tally;
  readonly rest: Tally;
}

export const POST_PROMOTION_OUTCOMES = ["gain", "regression", "inconclusive", "underpowered"] as const;
type PostPromotionOutcome = (typeof POST_PROMOTION_OUTCOMES)[number];

interface StarterRow {
  readonly task: string;
  readonly cohort: TaskCohort;
  readonly writer: string;
  readonly margin: number;
  readonly pair: Paired;
}

export interface StarterRead {
  readonly session: string;
  readonly promotedAt: number;
  readonly reference: string;
  readonly starter: string;
  readonly stored: Tally;
  readonly confirmed: boolean;
  readonly level: number;
  readonly test: StepTest;
  readonly cohorts: Readonly<Record<TaskCohort, Split>>;
  readonly authors: readonly { readonly session: string; readonly tally: Tally }[];
  readonly after: PostPromotionOutcome;
  readonly unseenTasks: { readonly tally: Tally; readonly outcome: PostPromotionOutcome };
  readonly levelled: boolean;
  readonly rows: readonly StarterRow[];
  readonly key: string;
}

const levelOf = ({ data }: ComparisonReport) => numberOf(data.level);

const TASK_EPOCH_KINDS: readonly EventKind[] = ["harness.promoted", "harness.reverted", "task.gate"];
const EPOCH_SLICE_KINDS: readonly EventKind[] = [
  ...TASK_EPOCH_KINDS,
  "build.started",
  "build.checkpoint",
  "build.turn",
  "build.call",
  "build.compacted",
  "build.finished",
  "comparison.reported",
];

export function testsBySession(events: readonly LogEvent[], upTo = events.length - 1): Map<string, StepTest> {
  return new Map(
    eventsOf(events, "comparison.started", upTo).flatMap(({ event: { data } }) =>
      isString(data.session) ? [[data.session, stepTestIn(data)] as const] : [],
    ),
  );
}

const makeSlice = (index: number, harness: string, reverted = false) => {
  const [tasks, sessions, reports]: [string[], Set<string>, ComparisonReport[]] = [[], new Set(), []];
  return { index, harness, reverted, tasks, sessions, reports };
};

function epochSlices(
  events: readonly LogEvent[],
  reports: readonly ComparisonReport[] | null = [],
  upTo = events.length - 1,
  from = 0,
) {
  const reportAt = new Map((reports ?? []).map((report) => [report.index, report]));
  let current = makeSlice(from, "starter");
  const slices = [current];
  for (const {
    index: at,
    event: { kind, data },
  } of eventsOf(events, reports === null ? TASK_EPOCH_KINDS : EPOCH_SLICE_KINDS, upTo)) {
    if (at < from) continue;
    if (isReferenceChange(kind) && isString(data.harness)) {
      current = makeSlice(at, data.harness, kind === "harness.reverted");
      slices.push(current);
    } else if (kind === "task.gate" && heldAtGate(data.outcome) && isString(data.version)) {
      current.tasks.push(data.version);
    } else if (kind.startsWith("build.") && isString(data.session)) {
      current.sessions.add(data.session);
    } else if (kind === "comparison.reported") {
      const report = reportAt.get(at);
      if (report !== undefined) current.reports.push(report);
    }
  }
  return slices;
}

export const gatedSince = (events: readonly LogEvent[], from = 0, upTo = events.length - 1): string[] =>
  eventsOf(events, "task.gate", upTo).flatMap(({ index, event: { data } }) =>
    index >= from && heldAtGate(data.outcome) && isString(data.version) ? [data.version] : [],
  );

export const tasksByEpoch = (events: readonly LogEvent[], from = 0, upTo = events.length - 1): string[][] =>
  epochSlices(events, null, upTo, from).map(({ tasks }) => tasks);

export function starterIn(events: readonly LogEvent[], upTo = events.length - 1): string | null {
  return asString(eventsOf(events, "comparison.started", upTo)[0]?.event.data.starter);
}

export const epochsOf = (
  events: readonly LogEvent[],
  withControls = true,
  upTo = events.length - 1,
): Epoch[] => {
  const reports = lastReports(events, "current", upTo);
  const tests = testsBySession(events, upTo);
  return epochsWithReports(
    events,
    reports,
    tests,
    withControls ? controlsIn(reports, starterSplits(events, reports, tests).bySession, tests) : [],
    upTo,
  ).map(({ epoch }) => epoch);
};

export function starterAction(last: Epoch | undefined): "check" | "revert" | null {
  if (
    last === undefined ||
    last.incumbentOnly === true ||
    last.reference === "starter" ||
    last.confirmed === true
  )
    return null;
  if (last.starter_tally === null) return "check";
  return last.confirmed === false ? "revert" : null;
}

export const needsStarterCheck = (events: readonly LogEvent[]) =>
  !freshIncumbent(events) && starterAction(epochsOf(events, false).at(-1)) === "check";

export function starterTarget(
  source: readonly LogEvent[] | boolean,
  level: number,
  target: number,
  judged: boolean,
): number {
  const owed = isBoolean(source) ? source : needsStarterCheck(source);
  if (judged || !(level > 0 && level < 1) || !owed) return target;
  return Math.min(target, poweredFloor(level, target));
}

function epochsWithReports(
  events: readonly LogEvent[],
  reports: readonly ComparisonReport[],
  tests = testsBySession(events),
  controls: readonly ReturnType<typeof controlOf>[] = [],
  upTo = events.length - 1,
) {
  const starter = starterIn(events, upTo);
  const slices = epochSlices(events, reports, upTo);
  const isFresh = freshIncumbent(events, upTo);
  const confirmedDigests = new Set<string>();
  return slices.map(({ index: from, harness: reference, reverted, tasks, sessions, reports: own }, nth) => {
    const next = slices[nth + 1];
    const to = next?.index ?? null;
    const comparisons = own.map(({ session, data }) => ({ id: session, reading: textOf(data.reading) }));
    const isStarter = reference === "starter" || (starter !== null && reference === starter);
    const referenceDigest = isStarter ? starter : reference;
    const { starter: starterHit, ...starterCheck } =
      reverted && !isStarter && confirmedDigests.has(reference)
        ? { starter_tally: null, starter_read: null, confirmed: true, starter: null }
        : againstStarter(own, isStarter ? null : referenceDigest, starter, tests);
    if (starterCheck.confirmed === true && !isStarter) confirmedDigests.add(reference);
    const epoch: Epoch = {
      nth: nth + 1,
      reference: isStarter ? "starter" : reference,
      from,
      to,
      promoted: next === undefined || next.reverted ? null : next.harness,
      tasks,
      sessions: sessions.size,
      comparisons,
      ...starterCheck,
      ...keysIf(isFresh && !isStarter, () => ({ incumbentOnly: true as const })),
      ...keysIf(reverted, () => ({ reverted: true })),
      falsePromotion: falsePromotionOf(own, controls, { reference: referenceDigest, starter }),
    };
    return { epoch, reports: own, starter: starterHit };
  });
}

function againstStarter(
  reports: readonly ComparisonReport[],
  reference: string | null,
  starter: string | null,
  tests: ReadonlyMap<string, StepTest>,
) {
  if (reference === null) {
    return { starter_tally: null, starter_read: null, confirmed: null, starter: null };
  }
  const first = reports.find(
    ({ data }) =>
      starter !== null &&
      data.old === reference &&
      data.fresh === starter &&
      data.reading !== "not-scored" &&
      asRecord(data.scored) !== null,
  );
  if (first === undefined) {
    return { starter_tally: null, starter_read: null, confirmed: false, starter: null };
  }
  const scoredRow = asRecord(first.data.scored);
  const method: StepTest = stepTestIn(scoredRow ?? undefined, tests.get(first.session) ?? "wilcoxon");
  const ahead = scoresIn(scoredRow).map((one) => -one);
  const { wins, losses, ties } = testOf(ahead, method);
  const tally = { wins, losses, ties };
  const level = levelOf(first);
  return {
    starter_tally: tally,
    starter_read: first.session,
    confirmed: isSignificant(ahead, level, method),
    starter: { report: first, tally, test: method },
  };
}

function measureSliceOf(data: JsonObject, aaControl?: JsonObject): "validity" | "objective" {
  if (isNumber(aaControl?.flips)) return aaControl.flips > 0 ? "validity" : "objective";
  const counts = asRecord(data.valid)?.old;
  return asArray(counts)
    .slice(1, -1)
    .some((count) => numberOf(count) > 0)
    ? "validity"
    : "objective";
}

function controlOf(input: {
  readonly index: number;
  readonly level: number;
  readonly scores: readonly number[];
  readonly slice: "validity" | "objective";
  readonly method?: StepTest | undefined;
  readonly vetoed?: boolean;
}) {
  const { index, level, scores, slice, method = "wilcoxon", vetoed = false } = input;
  const able = isSignificant(scores.map(Math.abs), level, method);
  const tied = scores.length > 0 && scores.every((one) => one === 0);
  const rawStep = isSignificant(scores, level, method);
  return {
    index,
    level,
    scores,
    slice,
    able,
    tied,
    rawStep,
    vetoed,
    step: isStepResult(scores, level, method, vetoed),
    either: isSignificantTwoSided(scores, level, method),
  };
}

function starterSplits(
  events: readonly LogEvent[],
  reports: readonly ComparisonReport[],
  tests: ReadonlyMap<string, StepTest>,
) {
  const starter = starterIn(events);
  const judged = new Set(
    eventsOf(events, "comparison.started").flatMap(({ event: { data } }) =>
      judgeIn(data) === undefined ? [] : [data.session],
    ),
  );
  const reads = reports.filter(
    ({ data }) => starter !== null && data.fresh === starter && data.old !== starter,
  );
  const bySession = new Map(
    reads.flatMap((report) => {
      const pairs = judged.has(report.session) ? [] : pairsReported(events, report, "fresh");
      const flips = pairs.some(({ old, fresh }) => new Set([...old, ...fresh]).size > 1);
      const slice = flips ? "validity" : "objective";
      const control = controlOf({
        index: report.index,
        level: levelOf(report),
        scores: pairs.map(differenceOf),
        slice,
        method: tests.get(report.session),
      });
      return pairs.length === 0 ? [] : [[report.session, control] as const];
    }),
  );
  return { bySession, judgedCount: reads.filter(({ session }) => judged.has(session)).length };
}

function controlsIn(
  reports: readonly ComparisonReport[],
  splits: ReadonlyMap<string, ReturnType<typeof controlOf>>,
  tests: ReadonlyMap<string, StepTest>,
) {
  return reports.flatMap((each) => {
    const aaControl = asRecord(each.data.noise);
    if (!Array.isArray(aaControl?.differences) || aaControl.judging === "omitted") return [];
    const own = controlOf({
      index: each.index,
      level: levelOf(each),
      scores: scoresIn(aaControl),
      slice: measureSliceOf(each.data, aaControl),
      method: stepTestIn(aaControl, tests.get(each.session) ?? "wilcoxon"),
      vetoed: aaControl.vetoed === true,
    });
    const fallback = own.able ? undefined : splits.get(each.session);
    return [fallback?.able === true ? fallback : own];
  });
}

function falsePromotionOf(
  reports: readonly ComparisonReport[],
  read: readonly ReturnType<typeof controlOf>[],
  harnesses: { readonly reference: string | null; readonly starter: string | null },
): FalsePromotion {
  const attempts = reports.filter(
    ({ data }) =>
      data.old === harnesses.reference &&
      data.fresh !== harnesses.starter &&
      asRecord(data.frontier) !== null,
  );
  const rateOf = (attempt: ComparisonReport) => {
    const rate = testedSet(asRecord(attempt.data.scored), asRecord(attempt.data.frontier))?.falseRate;
    return isNumber(rate) ? rate : levelOf(attempt);
  };
  const controls = read.filter(({ able }) => able).length;
  const sliceCount = (slice: "validity" | "objective"): ControlSlice => {
    const own = read.filter((one) => one.slice === slice);
    return { controls: own.filter(({ able }) => able).length, errors: own.filter(({ step }) => step).length };
  };
  const rates = attempts.map(rateOf);
  return {
    attempts: attempts.length,
    errors: read.filter(({ step }) => step).length,
    either: read.filter(({ either }) => either).length,
    controls,
    incapable: read.length - controls,
    tied: read.filter(({ tied }) => tied).length,
    byMeasure: { validity: sliceCount("validity"), objective: sliceCount("objective") },
    levels: [...new Set(read.filter(({ able }) => able).map(({ level }) => level))],
    union: Math.min(
      1,
      rates.reduce((sum, rate) => sum + rate, 0),
    ),
  };
}

export const aloneOf = (reads: readonly Pick<StarterRead, "after">[]) =>
  `post-promotion tasks alone: ${POST_PROMOTION_OUTCOMES.map((one) => `${one} ${String(reads.filter(({ after }) => after === one).length)}`).join(", ")}`;

const tallyOf = (margins: readonly number[]): Tally => {
  const { wins, losses, ties } = testOf(margins);
  return { wins, losses, ties };
};

export function postPromotionOutcome(
  ahead: readonly number[],
  level: number,
  method: StepTest = "wilcoxon",
): PostPromotionOutcome {
  const behind = ahead.map((one) => -one);
  if (isSignificant(ahead, level, method)) return "gain";
  if (isSignificant(behind, level, method)) return "regression";
  return isSignificant(ahead.map(Math.abs), level, method) ? "inconclusive" : "underpowered";
}

export function cohortSplitSummary(read: Pick<StarterRead, "cohorts">): string {
  const pair = (t: Tally) => `${String(t.wins)}-${String(t.losses)}-${String(t.ties)}`;
  return `selection ${pair(read.cohorts.selection.whole)}, post-promotion ${pair(read.cohorts["post-promotion"].whole)}`;
}

export function starterReads(events: readonly LogEvent[], upTo = events.length - 1): StarterRead[] {
  const reports = lastReports(events, "current", upTo);
  return starterReadsFrom(events, epochsWithReports(events, reports, testsBySession(events, upTo), [], upTo));
}

function starterReadsFrom(
  events: readonly LogEvent[],
  entries: ReturnType<typeof epochsWithReports>,
): StarterRead[] {
  const lastRead = entries.findLastIndex(({ starter }) => starter !== null);
  if (lastRead === -1) return [];
  const writers = writersOf(events);
  const writerOrder = [...new Set(writers.values())];
  const writtenEarlier = new Set<string>();
  const priorSteps: { readonly fresh: JsonValue | undefined; readonly tasks: readonly string[] }[] = [];
  return entries.slice(0, lastRead + 1).flatMap(({ epoch, reports, starter }, nth) => {
    const read =
      starter === null
        ? []
        : (() => {
            const { report, tally, test } = starter;
            const fresh = textOf(report.data.fresh);
            const at = levelOf(report);
            const selected = new Set(priorSteps.flatMap((s) => (s.fresh === epoch.reference ? s.tasks : [])));
            const anySelected = new Set(priorSteps.flatMap((s) => (s.fresh !== fresh ? s.tasks : [])));
            const scored = pairsReported(events, report).map((pair) => {
              const { validity, objective } = pointsOf(pair);
              const cohort: TaskCohort = selected.has(pair.task)
                ? "selection"
                : writtenEarlier.has(pair.task)
                  ? "prior-unseen"
                  : "post-promotion";
              return {
                row: {
                  task: pair.task,
                  cohort,
                  writer: writers.get(pair.task) ?? OPENING,
                  margin: -wholePoints(validity + objective),
                  pair,
                },
                validity: validity !== 0,
              };
            });
            const margins = (list: typeof scored) => list.map(({ row }) => row.margin);
            const byCohort = Map.groupBy(scored, ({ row }) => row.cohort);
            const splitOf = (cohort: TaskCohort): Split => {
              const own = byCohort.get(cohort) ?? [];
              return {
                whole: tallyOf(margins(own)),
                validity: tallyOf(margins(own.filter(({ validity }) => validity))),
                rest: tallyOf(margins(own.filter(({ validity }) => !validity))),
              };
            };
            const byWriter = Map.groupBy(scored, ({ row }) => writers.get(row.task));
            const authors = writerOrder.flatMap((session) => {
              const own = byWriter.get(session);
              return own === undefined ? [] : [{ session, tally: tallyOf(margins(own)) }];
            });
            const unseen = margins(scored.filter(({ row }) => !anySelected.has(row.task)));
            return [
              {
                session: report.session,
                promotedAt: epoch.from,
                reference: epoch.reference,
                starter: fresh,
                stored: tally,
                confirmed: epoch.confirmed === true,
                level: at,
                test,
                cohorts: {
                  selection: splitOf("selection"),
                  "prior-unseen": splitOf("prior-unseen"),
                  "post-promotion": splitOf("post-promotion"),
                },
                authors,
                after: postPromotionOutcome(margins(byCohort.get("post-promotion") ?? []), at, test),
                unseenTasks: { tally: tallyOf(unseen), outcome: postPromotionOutcome(unseen, at, test) },
                levelled: isNumber(report.data.level),
                rows: scored.map(({ row }) => row),
                key: `${epoch.reference}|${fresh}|${scored
                  .map(({ row }) => row.task)
                  .toSorted()
                  .join(",")}`,
              },
            ];
          })();
    if (nth < lastRead) {
      for (const task of epoch.tasks) writtenEarlier.add(task);
      for (const r of reports) {
        if (r.data.reading === "step") {
          priorSteps.push({ fresh: r.data.fresh, tasks: pairsReported(events, r).map(({ task }) => task) });
        }
      }
    }
    return read;
  });
}

export type ControlReading = ReturnType<typeof controlOf>;

export function climbReportData(events: readonly LogEvent[]) {
  const reports = lastReports(events);
  const tests = testsBySession(events);
  const splits = starterSplits(events, reports, tests);
  const controls = controlsIn(reports, splits.bySession, tests);
  const entries = epochsWithReports(events, reports, tests, controls);
  const epochs = entries.map(({ epoch }) => epoch);
  const reads = starterReadsFrom(events, entries);
  return { reports, splits, controls, epochs, reads };
}

function starterDigestsOf(events: readonly LogEvent[], upTo = events.length - 1): Set<string> {
  const sources = [
    eventsOf(events, "campaign.opened", upTo)[0]?.event.data.starter,
    starterIn(events, upTo),
    eventsOf(events, "harness.promoted", upTo)[0]?.event.data.from,
  ];
  return new Set(sources.filter((value): value is string => isString(value) && value !== ""));
}

export function standingEpochs(
  events: readonly LogEvent[],
  epochs: readonly Epoch[] = epochsOf(events, false),
  upTo = events.length - 1,
): Epoch[] {
  const starters = starterDigestsOf(events, upTo);
  const isStarter = (ref: string) => ref === "starter" || starters.has(ref);
  const standing: Epoch[] = [];
  const seenPromoted = new Map<string, Epoch>();
  for (const epoch of epochs.slice(1)) {
    if (isStarter(epoch.reference)) {
      standing.length = 0;
    } else if (epoch.reverted === true) {
      const target = standing.findLastIndex(({ reference }) => reference === epoch.reference);
      if (target >= 0) {
        standing.length = target + 1;
      } else {
        const historical = seenPromoted.get(epoch.reference);
        if (historical !== undefined) {
          standing.splice(0, standing.length, historical);
        } else if (starters.size === 0) {
          standing.length = 0;
        } else {
          throw new Error(`revert target ${epoch.reference.slice(0, 8)} is not in standing chain`);
        }
      }
    } else {
      standing.push(epoch);
      seenPromoted.set(epoch.reference, epoch);
    }
  }
  const latest = epochs.at(-1);
  if (latest !== undefined) {
    const unknownStarterRevert = latest.reverted === true && standing.length === 0 && starters.size === 0;
    if (
      isStarter(latest.reference)
        ? standing.length > 0
        : !unknownStarterRevert && standing.at(-1)?.reference !== latest.reference
    ) {
      throw new Error(`standing promotions disagree with active reference ${latest.reference}`);
    }
  }
  return standing;
}

export const retainedPromotedDigests = (events: readonly LogEvent[], epochs?: readonly Epoch[]): string[] =>
  standingEpochs(events, epochs).map(({ reference }) => reference);

export function validityOf(
  steps: readonly Partial<{
    readonly step: string;
    readonly fresh: string;
    readonly reading: string | null;
    readonly valid: { readonly old: readonly number[] } | null;
    readonly points: { readonly validity: number } | null;
  }>[],
  events: readonly LogEvent[],
) {
  const shares = steps.flatMap(({ valid }) => (valid == null ? [] : [valid.old]));
  const scored = shares.reduce((sum, old) => sum + old.reduce((a, b) => a + b, 0), 0);
  const starter = starterIn(events);
  const stepped = steps.flatMap(({ fresh, reading, points }) =>
    reading === "step" && fresh !== starter && points != null ? [points] : [],
  );
  return {
    scored,
    room: scored - shares.reduce((sum, old) => sum + (old.at(-1) ?? 0), 0),
    onValidity: stepped.filter(({ validity }) => validity > 0).length,
    stepped: stepped.length,
  };
}
