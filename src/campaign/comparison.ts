import {
  decidedBy,
  type DecidingFactor,
  differenceOf,
  informative,
  isSignificant,
  judgedPairs,
  judgeIn,
  type JudgeWeights,
  type Measures,
  minDetectableWinRate,
  needsTieBreak,
  type ObjectiveRule,
  objectiveRuleIn,
  pairArms,
  type Paired,
  pinComparisonBuilds,
  pointsOf,
  power,
  scored,
  splitMirroredAA,
  type StepTest,
  type Tally,
  testOf,
  TIE_BREAK_STEP,
  UNMEASURED,
  unsolved,
  wholePoints,
} from "../kernel/compare.ts";
import { settingId } from "../kernel/condition.ts";
import { failWrongPasses, familiesOf, wrongPasses } from "../kernel/history.ts";
import { eventsOf, type LogEvent } from "../kernel/log.ts";
import { lastReports, poolOf } from "../kernel/reports.ts";
import {
  countedSolves,
  passed,
  ranUnder,
  rejected,
  rulingsOf,
  solvesIn,
  verdictsOf,
} from "../kernel/solves.ts";
import type { Solve } from "../kernel/solves.ts";
import { taskSets, taskStates } from "../kernel/task.ts";
import { parseJsonAs } from "../meta/json-runtime.ts";
import { asRecord, asString, isNumber, isString } from "../meta/json-shape.ts";
import type { JsonObject, JsonValue } from "../meta/json-shape.ts";
import { median } from "../meta/tally.ts";
import type { PassLabel } from "../audit/agreement.ts";
import type { Ruling } from "../audit/auditor.ts";

type Reading = "step" | "no-step" | "not-scored" | "check-defects" | "no-change";
type Tested = ReturnType<typeof scored>;
type Entered = Tested & {
  readonly tasks: readonly string[];
  readonly aside: readonly string[];
  readonly of?: readonly string[];
};
interface Valid {
  readonly old: readonly number[];
  readonly fresh: readonly number[];
  readonly informative: { readonly old: number; readonly fresh: number };
}
export interface Report {
  readonly old: string;
  readonly fresh: string | null;
  readonly starter: string;
  readonly scored:
    | (Tested & {
        readonly unsolved: number;
        readonly detectable?: number | null;
        readonly falseRate?: number;
      })
    | null;
  readonly valid: Valid | null;
  readonly billed: { readonly old: number | null; readonly fresh: number | null } | null;
  readonly frontier: (Entered & { readonly detectable?: number | null; readonly falseRate?: number }) | null;
  readonly retained: Entered | typeof UNMEASURED | null;
  readonly families: Readonly<Record<string, { readonly frontier: Tally }>> | null;
  readonly overlap: { readonly with: string; readonly tasks: readonly string[] } | null;
  readonly noise:
    | (Tested & {
        readonly flips: number | null;
        readonly detectable?: number | null;
        readonly judging?: "none" | "measured" | "omitted";
      })
    | null;
  readonly counted: Tested | null;
  readonly versions: readonly string[];
  readonly disputed: readonly string[];
  readonly aside: readonly string[];
  readonly short: readonly string[];
  readonly flagged: readonly string[];
  readonly withdrawn: readonly string[];
  readonly capped: boolean;
  readonly reading: Reading;
  readonly objective: ObjectiveRule | null;
  readonly points: Measures | null;
  readonly carried: Readonly<Record<DecidingFactor, readonly [number, number]>> | null;
  readonly turns: Readonly<
    Record<string, { readonly old: number | null; readonly fresh: number | null }>
  > | null;
  readonly settled:
    | typeof UNSETTLED
    | {
        readonly labelled: number;
        readonly defects: number;
        readonly disputed: readonly string[];
        readonly restored: readonly string[];
        readonly labels: Readonly<Record<string, Ruling>>;
        readonly passes: Readonly<Record<string, PassLabel>>;
      }
    | null;
}
interface ToLabel {
  readonly aside: readonly string[];
  readonly others: readonly string[];
}
export interface ComparisonSpec {
  readonly id: string;
  readonly old: string;
  readonly fresh: string;
  readonly starter: string;
  readonly setting: string;
  readonly solves: number;
  readonly level: number;
  readonly tasks: readonly string[];
  readonly objective: ObjectiveRule | undefined;
  readonly judge?: JudgeWeights | undefined;
  readonly screen?: number | undefined;
  readonly test?: StepTest | undefined;
  readonly defects?: number | undefined;
}

export const STARTED = "comparison.started";
export const REPORTED = "comparison.reported";
export const UNSETTLED = "unsettled";
const NOTHING_TO_LABEL: ToLabel = { aside: [], others: [] };
export const CHECK_DEFECT = "check-defect";
const SOLVER_FAIL = "solver-fail";
type Labels = ReadonlyMap<string, Ruling>;
export const NO_LABELS: Labels = new Map();
export const NOTHING = {
  scored: null,
  frontier: null,
  retained: null,
  families: null,
  overlap: null,
  valid: null,
  billed: null,
  noise: null,
  counted: null,
  versions: [],
  disputed: [],
  aside: [],
  short: [],
  flagged: [],
  withdrawn: [],
  capped: false,
  settled: null,
  objective: null,
  points: null,
  carried: null,
  turns: null,
} as const;

const REPORT_KEYS = [
  "old",
  "fresh",
  "starter",
  "reading",
  // SAFETY: `NOTHING` is a literal, so its keys are the ones it names.
  ...(Object.keys(NOTHING) as (keyof typeof NOTHING)[]),
] satisfies readonly (keyof Report)[];

const reportedIndex = (events: readonly LogEvent[], id: string): number =>
  eventsOf(events, REPORTED).find(({ event }) => event.data.session === id)?.index ?? -1;

function asReported(events: readonly LogEvent[], id: string): readonly LogEvent[] {
  const own = reportedIndex(events, id);
  return own === -1 || own === events.length - 1 ? events : events.slice(0, own + 1);
}

export function validTotals(histogram: readonly number[]) {
  let [tasks, valid] = [0, 0];
  for (const [k, c] of histogram.entries()) {
    tasks += c;
    valid += c * k;
  }
  const total = Math.max(0, histogram.length - 1) * tasks;
  return { none: histogram[0] ?? 0, tasks, passed: valid, total, share: total > 0 ? valid / total : null };
}

function referenceInformativeCount(
  events: readonly LogEvent[],
  fixed: ComparisonSpec,
  ctx: {
    readonly labels: Labels;
    readonly pairs: readonly Paired[];
    readonly pool: Pick<ReturnType<typeof poolOf>, "referenceFeasible" | "bests">;
    readonly scorable: (task: string) => boolean;
  },
): number {
  const { labels, pairs, pool, scorable } = ctx;
  const heldSet = new Set(taskSets(events).held);
  const live = fixed.tasks.filter((task) => scorable(task) && heldSet.has(task));
  const ownSolves = solvesUnder(events, fixed).filter(({ under }) => under.harness === fixed.old);
  const ownIds = new Set(ownSolves.map(({ id }) => id));
  const ownAside = new Set(
    rejections(events, fixed, labels).flatMap(({ solve, task, ruling }) =>
      ruling !== SOLVER_FAIL && ownIds.has(solve) ? [task] : [],
    ),
  );
  const byTask = Map.groupBy(
    ownSolves
      .filter((solve) => solve.finished !== null && solve.counts)
      .toSorted((a, b) => a.started - b.started),
    ({ under }) => under.task,
  );
  const verdicts = fixed.objective === undefined ? null : verdictsOf(events);
  const pairByTask =
    fixed.judge !== undefined && fixed.objective === undefined
      ? new Map(pairs.map((pair) => [pair.task, pair]))
      : null;
  let count = 0;
  for (const task of live) {
    if (ownAside.has(task)) continue;
    const list = (byTask.get(task) ?? []).slice(0, fixed.solves);
    if (list.length < fixed.solves) continue;
    const oldValid = list.map((solve) => passed(solve) === true);
    const oldMeasures =
      fixed.objective === undefined
        ? null
        : list.map((solve) => {
            const checker = passed(solve) === true ? verdicts?.get(solve.id)?.checker : null;
            return checker?.kind === "pass" ? (checker.objective ?? null) : null;
          });
    const existing = pairByTask?.get(task);
    const pair: Paired = {
      task,
      old: oldValid,
      fresh: existing?.fresh ?? [],
      ...(existing?.judged === undefined ? {} : { judged: existing.judged }),
      ...(fixed.objective === undefined || oldMeasures === null
        ? {}
        : { objective: { ...fixed.objective, old: oldMeasures, fresh: [] } }),
    };
    if (informative(pair, "old", pool.referenceFeasible, pool.bests)) count += 1;
  }
  return Math.min(pairs.length, count);
}

function validOf(
  pairs: readonly Paired[],
  solves: number,
  pool: Pick<ReturnType<typeof poolOf>, "referenceFeasible" | "bests">,
  referenceInformative: number | null,
): Valid {
  const { referenceFeasible, bests } = pool;
  const census = (side: "old" | "fresh") => {
    const tasks = Array.from({ length: solves + 1 }, () => 0);
    for (const pair of pairs) {
      const valid = pair[side].filter(Boolean).length;
      tasks[valid] = (tasks[valid] ?? 0) + 1;
    }
    return tasks;
  };
  const informativeFor = (side: "old" | "fresh") => {
    if (side === "old" && referenceInformative !== null) return referenceInformative;
    const other = side === "old" ? "fresh" : "old";
    const knownValidAnswers = new Set([
      ...referenceFeasible,
      ...pairs.flatMap((pair) => (pair[other].some(Boolean) ? [pair.task] : [])),
    ]);
    return pairs.filter((pair) => informative(pair, side, knownValidAnswers, bests)).length;
  };
  return {
    old: census("old"),
    fresh: census("fresh"),
    informative: { old: informativeFor("old"), fresh: informativeFor("fresh") },
  };
}

function turnsOf(solves: readonly Solve[], pairs: readonly Paired[]): NonNullable<Report["turns"]> {
  if (pairs.length === 0) return {};
  const turnsBySolve = new Map(solves.map((solve) => [solve.id, solve.end?.turns]));
  const side = (pair: Paired, named: "old" | "fresh") =>
    median(
      (pair.solves?.[named] ?? [])
        .flatMap((id, at) => (pair[named][at] === true ? [turnsBySolve.get(id)] : []))
        .filter(isNumber),
    );
  return Object.fromEntries(
    pairs.map((pair) => [pair.task, { old: side(pair, "old"), fresh: side(pair, "fresh") }]),
  );
}

export function reported(events: readonly LogEvent[], id: string): Report | null {
  const found = eventsOf(events, REPORTED).findLast(({ event }) => event.data.session === id)?.event.data;
  if (found === undefined) return null;
  const data: JsonObject = { ...NOTHING, ...found, counted: asRecord(found.counted) };
  return parseJsonAs<Report>(Object.fromEntries(REPORT_KEYS.map((key) => [key, data[key] ?? null])));
}

export function comparisonToolsPinner(readEvents: () => readonly LogEvent[]) {
  const pinned = new Map<string, string>();
  const seeded = new Set<string>();
  return (comparison: string, harness: string, solverTools: string): void => {
    if (!seeded.has(comparison)) {
      seeded.add(comparison);
      const events = readEvents();
      const prior = pinComparisonBuilds(
        ranUnder(
          events,
          countedSolves(events, events.length, comparison).filter(
            (solve) => solve.finished !== null && passed(solve) !== null,
          ),
        ).filter((solve) => solve.under.side === "test"),
      );
      for (const solve of prior) {
        const key = `${comparison}\u0000${solve.under.harness}`;
        if (!pinned.has(key)) pinned.set(key, solve.under.solverTools ?? solve.under.harness);
      }
    }
    const key = `${comparison}\u0000${harness}`;
    const expected = pinned.get(key);
    if (expected !== undefined && expected !== solverTools) {
      throw new Error(
        `comparison ${comparison}: harness ${harness} build identity changed from ${expected} to ${solverTools}`,
      );
    }
    pinned.set(key, solverTools);
  };
}

export function solvesUnder(events: readonly LogEvent[], fixed: ComparisonSpec, upTo = events.length) {
  const harnesses = new Set([fixed.old, fixed.fresh, fixed.starter]);
  const own = countedSolves(events, upTo, fixed.id);
  const matched = ranUnder(events, own, upTo).flatMap((solve) =>
    solve.under.side === "test" &&
    harnesses.has(solve.under.harness) &&
    settingId(solve.under) === fixed.setting
      ? [{ ...solve, counts: passed(solve) !== null }]
      : [],
  );
  const pinnedTools = new Map<string, string>();
  for (const solve of pinComparisonBuilds(matched.filter(({ counts: c }) => c))) {
    if (!pinnedTools.has(solve.under.harness)) {
      pinnedTools.set(solve.under.harness, solve.under.solverTools ?? solve.under.harness);
    }
  }
  return matched.filter((solve) => {
    const expected = pinnedTools.get(solve.under.harness);
    return expected === undefined || (solve.under.solverTools ?? solve.under.harness) === expected;
  });
}

export function rejections(
  events: readonly LogEvent[],
  fixed: ComparisonSpec,
  labels: Labels,
  upTo?: number,
) {
  const end = upTo ?? events.length - 1;
  const ruled = rulingsOf(events, end);
  return solvesUnder(events, fixed, end).flatMap(({ id, ending, under }) =>
    rejected(ending)
      ? [{ solve: id, task: under.task, ruling: labels.get(id) ?? ruled.get(id) ?? null }]
      : [],
  );
}

function setsOf(
  events: readonly LogEvent[],
  fixed: ComparisonSpec,
  pairs: readonly Paired[],
  aside: readonly string[],
  tested: Tested,
) {
  const named = familiesOf(events);
  const familyOf = (task: string) => named.get(task) ?? "unnamed";
  const frontier: Entered = {
    tasks: fixed.tasks,
    aside,
    ...tested,
    of: pairs.map(({ task }) => task),
  };
  const families = Object.fromEntries(
    [...new Set(fixed.tasks.map(familyOf))].map((family) => {
      const diffs = tested.differences.filter((_, at) => familyOf(pairs[at]?.task ?? "") === family);
      const { wins, losses, ties } = testOf(diffs, "sign");
      return [family, { frontier: { wins, losses, ties } }] as const;
    }),
  );
  return { frontier, retained: UNMEASURED, families };
}

const pairScope = ({ id, setting, objective, judge }: ComparisonSpec) => ({
  comparison: id,
  setting,
  objective,
  judge,
});

export function coverageOf(all: readonly LogEvent[], fixed: ComparisonSpec, labels: Labels = NO_LABELS) {
  const events = asReported(all, fixed.id);
  const { states, held: heldList } = taskSets(events);
  const held = new Set(heldList);
  const scorable = fixed.tasks.filter((task) => states.get(task) !== "disputed");
  const live = scorable.filter((task) => held.has(task));
  const open = new Set(
    rejections(events, fixed, labels).flatMap(({ task, ruling }) => (ruling === SOLVER_FAIL ? [] : [task])),
  );
  const sides = { ...pairScope(fixed), old: fixed.old, fresh: fixed.fresh };
  const first = pairArms(events, live, sides, fixed.solves);
  return {
    short: first.short,
    aside: live.filter((task) => open.has(task)),
    disputed: fixed.tasks.filter((task) => states.get(task) === "disputed"),
    withdrawn: scorable.filter((task) => !held.has(task)),
    pairs: first.pairs,
  };
}

function mirroredPairs(events: readonly LogEvent[], fixed: ComparisonSpec, pairs: readonly Paired[]) {
  if (fixed.solves % 2 !== 0) return [];
  const spec = { ...pairScope(fixed), harness: fixed.old };
  return splitMirroredAA(
    events,
    pairs.map(({ task }) => task),
    spec,
    fixed.solves / 2,
  ).pairs;
}

function tieBreakCanDecide(pairs: readonly Paired[], fixed: ComparisonSpec): boolean {
  const cap = Math.max(1, Math.round((fixed.judge?.step ?? TIE_BREAK_STEP) * 1000));
  if (fixed.test !== "sign" && cap > 2) return true;
  const settled: number[] = [];
  let pending = 0;
  for (const pair of pairs) {
    if (needsTieBreak(pair) && pair.solves !== undefined && pair.judged !== undefined) {
      if (pair.judged.votes.length > 0) return true;
      pending += 1;
    } else {
      settled.push(differenceOf(pair));
    }
  }
  if (pending === 0) return false;
  const maxStep = fixed.test === "sign" ? 1 : cap;
  const reachable = (wantStep: boolean) => {
    const stepSign = wantStep ? 1 : -1;
    const maxTwo = maxStep >= 2 ? pending : 0;
    for (let n2 = 0; n2 <= maxTwo; n2 += 1) {
      for (let n1 = 0; n1 <= pending - n2; n1 += 1) {
        const trial = [...settled];
        for (let i = 0; i < n2; i += 1) trial.push(stepSign * 2);
        for (let i = 0; i < n1; i += 1) trial.push(stepSign);
        if (isSignificant(trial, fixed.level, fixed.test) === wantStep) return true;
      }
    }
    return false;
  };
  return reachable(true) && reachable(false);
}

export function executedTasks(start: JsonObject | undefined, report?: JsonObject): string[] {
  const tasks = Array.isArray(start?.tasks) ? start.tasks.filter(isString) : [];
  if (report?.screened !== true) return tasks;
  const limit = isNumber(start?.screen) ? start.screen : isNumber(report.tasks) ? report.tasks : tasks.length;
  return tasks.slice(0, limit);
}

export function screenedReading(reading: Reading, screened: boolean): Reading {
  return screened && reading === "step" ? "not-scored" : reading;
}

function missingVotes(comparisonId: string, pair: Paired) {
  const { task, fresh, old, solves, judged } = pair;
  if (solves === undefined || judged === undefined) return [];
  if (judged.weights.tieBreak === true && !needsTieBreak(pair)) return [];
  const cast = new Set(judged.votes.map((vote) => `${String(vote.fresh)}:${String(vote.old)}`));
  return judgedPairs(`${comparisonId}:${task}`, solves, { fresh, old }).flatMap(([f, o]) =>
    cast.has(`${String(f)}:${String(o)}`)
      ? []
      : [{ task, first: solves.fresh[f] ?? "", second: solves.old[o] ?? "" }],
  );
}

export function judgingLeft(
  all: readonly LogEvent[],
  fixed: ComparisonSpec,
  scope: "all" | "mirrored" = "all",
) {
  if (fixed.judge === undefined) return [];
  const events = asReported(all, fixed.id);
  const { pairs, aside, short } = coverageOf(events, fixed, NO_LABELS);
  const starterRead = fixed.fresh === fixed.starter && fixed.old !== fixed.starter;
  const keepAll =
    fixed.judge.tieBreak !== true ||
    starterRead ||
    short.length > 0 ||
    aside.length > 0 ||
    rejections(events, fixed, NO_LABELS).length > 0;
  const candidate = scope === "mirrored" ? [] : keepAll || tieBreakCanDecide(pairs, fixed) ? pairs : [];
  const asked = [...candidate, ...mirroredPairs(events, fixed, pairs)];
  return asked.flatMap((pair) => missingVotes(fixed.id, pair));
}

export function compared(all: readonly LogEvent[], fixed: ComparisonSpec, labels: Labels) {
  const events = asReported(all, fixed.id);
  const coverage = coverageOf(events, fixed, labels);
  const states = taskStates(all);
  const scorable = (task: string) => states.get(task) !== "disputed";
  const first = coverage.pairs.filter(({ task }) => scorable(task));
  const open = new Set(coverage.aside);
  const kept = (pairs: readonly Paired[]) => pairs.filter(({ task }) => !open.has(task));
  const pairs = kept(first);
  const aside = coverage.aside.filter(scorable);
  const tested = scored(pairs, fixed.test);
  const sets = setsOf(all, fixed, pairs, aside, tested);
  const mirroredOf = (halves: readonly Paired[]) => {
    const aa = scored(halves, fixed.test);
    const omitted =
      fixed.judge !== undefined && halves.some((pair) => missingVotes(fixed.id, pair).length > 0);
    return {
      ...aa,
      flips: replicateFlipRate(halves),
      detectable: minDetectableWinRate(aa.differences, fixed.level, fixed.test),
      judging:
        fixed.judge === undefined
          ? ("none" as const)
          : omitted
            ? ("omitted" as const)
            : ("measured" as const),
    };
  };
  const mirrored = fixed.solves % 2 === 0 ? mirroredOf(kept(mirroredPairs(events, fixed, pairs))) : null;
  const stepped = tested.p <= fixed.level;
  const reading: Reading = pairs.length === 0 ? "not-scored" : stepped ? "step" : "no-step";
  const solves = pairs.length === 0 ? [] : solvesIn(events);
  const pool = poolOf(events);
  const referenceInformative =
    reading === "step" || fixed.fresh === fixed.starter
      ? null
      : referenceInformativeCount(events, fixed, { labels, pairs, pool, scorable });
  return {
    scored: {
      ...tested,
      unsolved: pairs.filter(unsolved).length,
      detectable: minDetectableWinRate(tested.differences, fixed.level, fixed.test),
      falseRate: power(tested.differences, 0.5, fixed.level, fixed.test),
    },
    frontier: sets.frontier,
    retained: sets.retained,
    families: sets.families,
    overlap: overlapOf(all, fixed),
    valid: validOf(pairs, fixed.solves, pool, referenceInformative),
    billed: { old: billedMean(pairs, "old"), fresh: billedMean(pairs, "fresh") },
    noise: mirrored,
    counted: pairs.length === first.length ? null : scored(first, fixed.test),
    versions: pairs.map(({ task }) => task),
    aside,
    short: coverage.short.filter(scorable),
    flagged: flaggedIn(solves, pairs),
    withdrawn: coverage.withdrawn.filter(scorable),
    reading,
    turns: turnsOf(solves, pairs),
    objective: fixed.objective ?? null,
    points: pairs.length === 0 ? null : pointsIn(pairs),
    carried: pairs.length === 0 ? null : decidingFactors(pairs),
  };
}

function decidingFactors(
  pairs: readonly Paired[],
): Readonly<Record<DecidingFactor, readonly [number, number]>> {
  const tally: Record<DecidingFactor, [number, number]> = { validity: [0, 0], code: [0, 0], judge: [0, 0] };
  for (const pair of pairs) {
    const by = decidedBy(pair);
    if (by !== null) tally[by][differenceOf(pair) > 0 ? 0 : 1] += 1;
  }
  return tally;
}

function pointsIn(pairs: readonly Paired[]): Measures {
  const each = pairs.map(pointsOf);
  const sum = (measure: keyof Measures) =>
    wholePoints(each.reduce((total, points) => total + points[measure], 0));
  return { validity: sum("validity"), objective: sum("objective") };
}

function billedMean(pairs: readonly Paired[], side: "old" | "fresh"): number | null {
  const billed = pairs.flatMap((pair) => (pair.used?.[side] ?? []).flatMap((used) => used.billed ?? []));
  return billed.length === 0 ? null : billed.reduce((sum, each) => sum + each, 0) / billed.length;
}

function flaggedIn(solves: readonly Solve[], pairs: readonly Paired[]): string[] {
  if (pairs.length === 0) return [];
  const flags = new Set(solves.flatMap((solve) => (solve.ending?.outcome === "flagged" ? [solve.id] : [])));
  return pairs.flatMap(({ task, solves: pairSolves }) =>
    [...(pairSolves?.old ?? []), ...(pairSolves?.fresh ?? [])].some((solve) => flags.has(solve))
      ? [task]
      : [],
  );
}

function replicateFlipRate(pairs: readonly Paired[]): number | null {
  const each = pairs.map(({ old, fresh }) => {
    const solves = [...old, ...fresh];
    const valid = solves.filter(Boolean).length;
    return (valid * (solves.length - valid)) / ((solves.length * (solves.length - 1)) / 2);
  });
  return each.length === 0 ? null : each.reduce((sum, one) => sum + one, 0) / each.length;
}

export function overlapOf(events: readonly LogEvent[], fixed: ComparisonSpec) {
  const starts = eventsOf(events, STARTED);
  const began = starts.find(({ event }) => event.data.session === fixed.id)?.index ?? -1;
  const kindOf = (fresh: JsonValue | undefined) => fresh === fixed.starter;
  const before = starts.findLast(
    ({ index, event: { data } }) =>
      index < began && data.old === fixed.old && kindOf(data.fresh) === kindOf(fixed.fresh),
  )?.event;
  if (before === undefined || !isString(before.data.session)) return null;
  const priorReport = lastReports(events).find(({ session }) => session === before.data.session)?.data;
  const drawnThen = new Set(executedTasks(before.data, priorReport));
  return { with: before.data.session, tasks: fixed.tasks.filter((task) => drawnThen.has(task)) };
}

export function wrongAsFailed(
  events: readonly LogEvent[],
  labels: Labels,
  passes: Readonly<Record<string, JsonValue>>,
): { events: readonly LogEvent[]; labels: Map<string, Ruling> } {
  const wrong = wrongPasses(passes);
  return {
    events: failWrongPasses(events, wrong),
    labels: new Map<string, Ruling>([...labels, ...[...wrong].map((solve) => [solve, SOLVER_FAIL] as const)]),
  };
}

export function swapped(
  events: readonly LogEvent[],
  id: string,
): { decided: Reading; unlabelled: Reading; swapped: Reading; scored: Tested } | null {
  const own = asReported(events, id);
  const settled = reported(events, id)?.settled ?? null;
  const fixed = fixedIn(events, id);
  const original = reported(own, id);
  if (fixed === null || original === null) return null;
  if (original.scored === null || settled === null || settled === UNSETTLED) return null;
  const defects = new Set(
    Object.keys(settled.labels).filter((solve) => settled.labels[solve] === CHECK_DEFECT),
  );
  const failed = wrongAsFailed(own, new Map(Object.entries(settled.labels)), settled.passes);
  const swappedIn = failed.events.map((event) =>
    event.kind === "solve.finished" && isString(event.data.solve) && defects.has(event.data.solve)
      ? { ...event, data: { ...event.data, ending: { outcome: "pass" } } }
      : event,
  );
  const last = eventsOf(events, REPORTED).findLast(({ event }) => event.data.session === id)?.event.data;
  const screened = last?.screened === true;
  const effective =
    screened && fixed.screen !== undefined ? { ...fixed, tasks: fixed.tasks.slice(0, fixed.screen) } : fixed;
  const found = compared(swappedIn, effective, failed.labels);
  return {
    decided: original.reading,
    unlabelled: screenedReading(compared(own, effective, NO_LABELS).reading, screened),
    swapped: screenedReading(found.reading, screened),
    scored: found.scored,
  };
}

export function predicted(events: readonly LogEvent[], id: string): string | null {
  const hypothesis = startOf(events, id)?.prediction;
  return asString(hypothesis);
}

export function startOf(events: readonly LogEvent[], id: string): JsonObject | undefined {
  return eventsOf(events, STARTED).find(({ event }) => event.data.session === id)?.event.data;
}

export function fixedIn(events: readonly LogEvent[], id: string): ComparisonSpec | null {
  const start = startOf(events, id) ?? {};
  const { old, fresh, starter, setting, solves, level, tasks } = start;
  return isString(old) &&
    isString(fresh) &&
    isString(starter) &&
    isString(setting) &&
    isNumber(solves) &&
    isNumber(level)
    ? {
        id,
        old,
        fresh,
        starter,
        setting,
        solves,
        level,
        tasks: Array.isArray(tasks) ? tasks.filter(isString) : [],
        objective: objectiveRuleIn(start),
        judge: judgeIn(start),
        ...(isNumber(start.screen) ? { screen: start.screen } : {}),
        ...(start.test === "sign" ? { test: "sign" as const } : {}),
        ...(isNumber(start.defects) ? { defects: start.defects } : {}),
      }
    : null;
}

export function passesIn(events: readonly LogEvent[], id: string): string[] {
  return solvesIn(events).flatMap((solve) =>
    solve.start.comparison === id && passed(solve) === true ? [solve.id] : [],
  );
}

export function toLabel(events: readonly LogEvent[], id: string): ToLabel {
  const report = reported(events, id);
  const fixed = fixedIn(events, id);
  if (report === null || fixed === null) return NOTHING_TO_LABEL;
  const own = reportedIndex(events, id);
  const upTo = own === -1 ? events.length - 1 : own;
  const states = taskStates(events, upTo);
  const undisputed = rejections(events, fixed, NO_LABELS, upTo).filter(
    ({ task }) => states.get(task) !== "disputed",
  );
  const pick = (set: "aside" | "others") =>
    undisputed.flatMap(({ solve, ruling }) =>
      (ruling !== SOLVER_FAIL) === (set === "aside") ? [solve] : [],
    );
  return { aside: pick("aside"), others: pick("others") };
}
