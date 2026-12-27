import {
  differenceOf,
  isSignificant,
  isSignificantTwoSided,
  isStepResult,
  judgeIn,
  type Paired,
  pointsOf,
  scoresIn,
  type StepTest,
  stepTestIn,
  type Tally,
  testedSet,
  testOf,
  wholePoints,
} from "../kernel/compare.ts";
import { OPENING, type Ran, writersOf } from "../kernel/solves.ts";
import {
  type EventKind,
  eventsOf,
  isReferenceChange,
  type LogEvent,
  REFERENCE_KINDS,
} from "../kernel/log.ts";
import {
  type ComparisonReport,
  freshIncumbent,
  lastReports,
  pairsReported,
  referenceAtStart,
} from "../kernel/reports.ts";
import { heldAtGate } from "../kernel/task.ts";
import {
  asArray,
  asRecord,
  asString,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  keysIf,
  numberOf,
  textOf,
} from "../meta/json-shape.ts";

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

const EPOCH_SLICE_KINDS: readonly EventKind[] = [
  ...REFERENCE_KINDS,
  "task.gate",
  "build.started",
  "build.checkpoint",
  "build.turn",
  "build.call",
  "build.compacted",
  "build.finished",
  "comparison.reported",
];

export function testsBySession(events: readonly LogEvent[], upTo = events.length): Map<string, StepTest> {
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

export function epochSlices(
  events: readonly LogEvent[],
  reports: readonly ComparisonReport[],
  upTo = events.length,
) {
  const reportAt = new Map(reports.map((report) => [report.index, report]));
  let current = makeSlice(0, "starter");
  const slices = [current];
  for (const {
    index: at,
    event: { kind, data },
  } of eventsOf(events, EPOCH_SLICE_KINDS, upTo)) {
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

export function starterIn(events: readonly LogEvent[], upTo = events.length): string | null {
  return asString(eventsOf(events, "comparison.started", upTo)[0]?.event.data.starter);
}

export function byReference(events: readonly LogEvent[]) {
  const met = new Map(lastReports(events, "all").map(({ session, data }) => [session, data.old]));
  const practised = referenceAtStart(events);
  return ({ start, started, under }: Ran): boolean =>
    under.harness === (isString(start.comparison) ? met.get(start.comparison) : practised(started));
}

function entriesOf(events: readonly LogEvent[], upTo = events.length) {
  const reports = lastReports(events, "current", upTo);
  const tests = testsBySession(events, upTo);
  const splits = starterSplits(events, reports, tests);
  const controls = controlsIn(reports, splits.bySession, tests);
  return { reports, splits, controls, entries: epochsWithReports(events, reports, tests, controls, upTo) };
}

export const epochsOf = (events: readonly LogEvent[], upTo = events.length): Epoch[] =>
  entriesOf(events, upTo).entries.map(({ epoch }) => epoch);

function epochsWithReports(
  events: readonly LogEvent[],
  reports: readonly ComparisonReport[],
  tests = testsBySession(events),
  controls: readonly ReturnType<typeof controlOf>[] = [],
  upTo = events.length,
) {
  const starter = starterIn(events, upTo);
  const slices = epochSlices(events, reports, upTo);
  const isFresh = freshIncumbent(events, upTo);
  const confirmedDigests = new Set<string>();
  return slices.map(({ index: from, harness: reference, reverted, tasks, sessions, reports: own }, nth) => {
    const next = slices[nth + 1];
    const to = next?.index ?? null;
    const comparisons = own.map(({ session, data }) => ({ id: session, reading: textOf(data.reading) }));
    const isStarter = reference === "starter" || reference === starter;
    const referenceDigest = isStarter ? starter : reference;
    const { starter: starterHit, ...starterCheck } =
      reverted && confirmedDigests.has(reference)
        ? { starter_tally: null, starter_read: null, confirmed: true, starter: null }
        : againstStarter(own, isStarter ? null : referenceDigest, starter, tests);
    if (starterCheck.confirmed === true) confirmedDigests.add(reference);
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
  const unread = { starter_tally: null, starter_read: null, starter: null };
  if (reference === null) return { ...unread, confirmed: null };
  const first = reports.find(
    ({ data }) =>
      starter !== null &&
      data.old === reference &&
      data.fresh === starter &&
      data.reading !== "not-scored" &&
      asRecord(data.scored) !== null,
  );
  if (first === undefined) return { ...unread, confirmed: false };
  const scoredRow = asRecord(first.data.scored) ?? undefined;
  const method: StepTest = stepTestIn(scoredRow, tests.get(first.session) ?? "wilcoxon");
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
  readonly thrifty?: boolean;
  readonly thriftAble?: boolean;
  readonly thriftEither?: boolean;
}) {
  const {
    index,
    level,
    scores,
    slice,
    method = "wilcoxon",
    vetoed = false,
    thrifty = false,
    thriftAble = false,
    thriftEither = false,
  } = input;
  const able = isSignificant(scores.map(Math.abs), level, method) || thriftAble;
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
    step: isStepResult(scores, level, method, vetoed, thrifty),
    either: isSignificantTwoSided(scores, level, method) || (!vetoed && (thrifty || thriftEither)),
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
      thrifty: aaControl.thrifty === true,
      thriftAble: aaControl.thriftAble === true,
      thriftEither: aaControl.thriftEither === true,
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
      (harnesses.reference === null || data.old === harnesses.reference) &&
      data.fresh !== harnesses.starter &&
      asRecord(data.frontier) !== null,
  );
  const able = read.filter((one) => one.able);
  const sliceCount = (slice: "validity" | "objective"): ControlSlice => {
    const own = read.filter((one) => one.slice === slice);
    return { controls: own.filter((one) => one.able).length, errors: own.filter((one) => one.step).length };
  };
  let rateSum = 0;
  for (const attempt of attempts) {
    const rate = testedSet(asRecord(attempt.data.scored), asRecord(attempt.data.frontier))?.falseRate;
    rateSum += isNumber(rate) ? rate : levelOf(attempt);
  }
  const union = Math.min(1, rateSum);
  return {
    attempts: attempts.length,
    errors: read.filter((one) => one.step).length,
    either: read.filter((one) => one.either).length,
    controls: able.length,
    incapable: read.length - able.length,
    tied: read.filter((one) => one.tied).length,
    byMeasure: { validity: sliceCount("validity"), objective: sliceCount("objective") },
    levels: [...new Set(able.map(({ level }) => level))],
    union,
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

export function starterReads(events: readonly LogEvent[], upTo = events.length): StarterRead[] {
  return starterReadsFrom(events, entriesOf(events, upTo).entries);
}

function starterReadsFrom(
  events: readonly LogEvent[],
  entries: ReturnType<typeof epochsWithReports>,
): StarterRead[] {
  const writers = writersOf(events);
  const writerOrder = [...new Set(writers.values())];
  const writtenEarlier = new Set<string>();
  const priorSteps: { readonly fresh: JsonValue | undefined; readonly tasks: readonly string[] }[] = [];
  const out: StarterRead[] = [];
  for (const { epoch, reports, starter } of entries) {
    if (starter !== null) {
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
      const byWriter = Map.groupBy(scored, ({ row }) => row.writer);
      const unseen = margins(scored.filter(({ row }) => !anySelected.has(row.task)));
      out.push({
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
        authors: writerOrder.flatMap((session) => {
          const own = byWriter.get(session);
          return own === undefined ? [] : [{ session, tally: tallyOf(margins(own)) }];
        }),
        after: postPromotionOutcome(margins(byCohort.get("post-promotion") ?? []), at, test),
        unseenTasks: { tally: tallyOf(unseen), outcome: postPromotionOutcome(unseen, at, test) },
        levelled: isNumber(report.data.level),
        rows: scored.map(({ row }) => row),
        key: `${epoch.reference}|${fresh}|${scored
          .map(({ row }) => row.task)
          .toSorted()
          .join(",")}`,
      });
    }
    for (const task of epoch.tasks) writtenEarlier.add(task);
    for (const r of reports) {
      if (r.data.reading === "step") {
        priorSteps.push({ fresh: r.data.fresh, tasks: pairsReported(events, r).map(({ task }) => task) });
      }
    }
  }
  return out;
}

export type ControlReading = ReturnType<typeof controlOf>;

export function climbReportData(events: readonly LogEvent[]) {
  const { reports, splits, controls, entries } = entriesOf(events);
  return {
    reports,
    splits,
    controls,
    epochs: entries.map(({ epoch }) => epoch),
    reads: starterReadsFrom(events, entries),
  };
}

export function standingEpochs(epochs: readonly Epoch[]): Epoch[] {
  let standing: Epoch[] = [];
  const promoted = new Map<string, Epoch>();
  for (const epoch of epochs.slice(1)) {
    const { reference } = epoch;
    if (epoch.reverted === true) {
      const at = standing.findLastIndex((each) => each.reference === reference);
      const earlier = promoted.get(reference);
      standing = at === -1 && earlier !== undefined ? [earlier] : standing.slice(0, at + 1);
    } else {
      standing = [...standing.filter((each) => each.reference !== reference), epoch];
      promoted.set(reference, epoch);
    }
  }
  return standing;
}

export const retainedPromotedDigests = (events: readonly LogEvent[]): string[] =>
  standingEpochs(epochsOf(events)).map(({ reference }) => reference);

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
  const solves = steps.flatMap(({ valid }) => (valid == null ? [] : [valid.old]));
  const counted = (counts: readonly number[]) => counts.reduce((sum, count) => sum + count, 0);
  const starter = starterIn(events);
  const stepped = steps.flatMap(({ fresh, reading, points }) =>
    reading === "step" && fresh !== starter && points != null ? [points] : [],
  );
  return {
    scored: counted(solves.flat()),
    room: counted(solves.flatMap((byPasses) => byPasses.slice(0, -1))),
    onValidity: stepped.filter(({ validity }) => validity > 0).length,
    stepped: stepped.length,
  };
}
