import { countedSolves, ended, marksOf, passed, ranUnder, settingId, verdictsOf } from "./solves.ts";
import { compareCodeUnits, sha256 } from "../meta/digest.ts";
import {
  asNumber,
  asNumbers,
  asRecord,
  asStrings,
  isNumber,
  isString,
  type JsonObject,
  keyIfDefined,
} from "../meta/json-shape.ts";
import { mean, plural } from "../meta/text.ts";
import { eventsOf, type LogEvent } from "./log.ts";
import { taskSets } from "./task.ts";
import { objectiveOf } from "./verify.ts";

interface SolveCost {
  readonly billed: number | null;
}

export interface ObjectiveRule {
  readonly direction: "lower" | "higher";
  readonly scale?: "unit";
}

export interface Paired {
  readonly task: string;
  readonly old: readonly boolean[];
  readonly fresh: readonly boolean[];
  readonly objective?: ObjectiveRule & {
    readonly old: readonly (number | null)[];
    readonly fresh: readonly (number | null)[];
  };
  readonly solves?: { readonly old: readonly string[]; readonly fresh: readonly string[] };
  readonly used?: { readonly old: readonly SolveCost[]; readonly fresh: readonly SolveCost[] };
  readonly judged?: { readonly weights: JudgeWeights; readonly votes: readonly Vote[] };
  readonly marked?: { readonly code: Measured | null; readonly shares: Measured };
}

interface Measured {
  readonly old: readonly (number | null)[];
  readonly fresh: readonly (number | null)[];
}

export interface JudgeWeights {
  readonly code: number;
  readonly judge: number;
  readonly step?: number;
  readonly tieBreak?: true;
  readonly marks?: true;
}

interface Vote {
  readonly fresh: number;
  readonly old: number;
  readonly judge: number;
  readonly holistic: number;
}

export type Measures = Readonly<Record<"validity" | "objective", number>>;

export interface Tally {
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
}

export type StepTest = "wilcoxon" | "sign";

export type DecidingFactor = "validity" | "code" | "judge";

interface PairScope {
  readonly setting: string;
  readonly comparison: string;
  readonly objective?: ObjectiveRule | undefined;
  readonly judge?: JudgeWeights | undefined;
  readonly upTo?: number | undefined;
}

export const SIZE = { tasks: 20, solves: 2 } as const;
export const EXAMINE_BATCH = SIZE.tasks;
export const MIN_POWERED_TASKS = 15;
export const THRIFT = { ratio: 0.8, level: 0.05, loss: 20 } as const;
const DETECTION_CHANCE = 0.8;
export const DEFAULT_LEVEL = 0.15;
export const SCREEN_TASKS = 10;
export const SCREEN_MIN_TASKS = 12;
export const TIE_TOLERANCE = 0.01;
export const TIE_FLOOR = `${String(TIE_TOLERANCE * 100)}%`;
const ZERO_FLOOR = 1e-12;
export const POINTS_SCALE = 1000;
const JUDGE_STEP = 0.15;
const TIE_BREAK_STEP = 0.05;
export const MARKED: ObjectiveRule = { direction: "higher", scale: "unit" };
const BOUND_TAIL = 0.05;

const sumOf = (values: Iterable<number>): number => {
  let total = 0;
  for (const one of values) total += one;
  return total;
};
export const validCount = (flags: readonly boolean[]) => flags.filter(Boolean).length;
const applyGapTolerance = (gain: number) => (Math.abs(gain) < TIE_TOLERANCE ? 0 : gain);
const isZeroGain = (total: number) => Math.abs(total) <= ZERO_FLOOR;

export function judgeIn(data: JsonObject): JudgeWeights | undefined {
  const { code, judge, step, tieBreak, marks } = asRecord(asRecord(data.judge)?.weights) ?? {};
  if (!isNumber(code) || !isNumber(judge)) return undefined;
  return {
    code,
    judge,
    ...keyIfDefined("step", asNumber(step) ?? undefined),
    ...keyIfDefined("tieBreak", tieBreak === true ? true : undefined),
    ...keyIfDefined("marks", marks === true ? true : undefined),
  };
}

type PairSwapStatus = "skipped" | "disagreed" | "consistent";

export function pairSwapStatus(data: JsonObject, item?: string): PairSwapStatus {
  if (data.swap === "skipped") return "skipped";
  const disagreed = asStrings(data.disagreed);
  return (item === undefined ? disagreed.length > 0 : disagreed.includes(item)) ? "disagreed" : "consistent";
}

function votesIn(events: readonly LogEvent[], comparison: string, upTo: number) {
  const votes = new Map<string, { readonly judge: number; readonly holistic: number }>();
  for (const { event } of eventsOf(events, "referee.pair", upTo)) {
    const { solve, old, judge, holistic } = event.data;
    if (event.data.comparison !== comparison || !isString(solve) || !isString(old)) continue;
    if (!isNumber(judge) || !isNumber(holistic)) continue;
    votes.set(`${solve}\u0000${old}`, { judge, holistic });
    votes.set(`${old}\u0000${solve}`, { judge: -judge, holistic: -holistic });
  }
  return votes;
}

function binomialAtMost(k: number, n: number, p: number): number {
  if (p > 0.5) return 1 - binomialAtMost(n - k - 1, n, 1 - p);
  let [sum, term] = [0, (1 - p) ** n];
  const ratio = p / (1 - p);
  for (let at = 0; at <= k; at += 1) {
    sum += term;
    term = (term * (n - at) * ratio) / (at + 1);
  }
  return sum;
}

function plusTotalChances(sizes: readonly number[], share: number): Float64Array {
  let chances = Float64Array.of(1);
  for (const size of sizes) {
    const before = chances;
    const won = new Float64Array(before.length + size);
    won.set(
      before.map((mass) => mass * share),
      size,
    );
    chances = won.map((mass, at) => mass + (before[at] ?? 0) * (1 - share));
  }
  return chances;
}

export function upperBound(hits: number, trials: number): number {
  let [lo, hi] = [0, 1];
  while (hi - lo > ZERO_FLOOR) {
    const mid = (lo + hi) / 2;
    if (binomialAtMost(hits, trials, mid) > BOUND_TAIL) lo = mid;
    else hi = mid;
  }
  return hi;
}

export function signedRanks(differences: readonly number[]): number[] {
  const untied = differences.filter((one) => one !== 0);
  const sizes = Float64Array.from(untied, Math.abs).toSorted();
  return untied.map((one) => {
    const size = Math.abs(one);
    return Math.sign(one) * (sizes.indexOf(size) + sizes.lastIndexOf(size) + 2);
  });
}

function stepThreshold(sizes: readonly number[], level: number): number {
  const fair = plusTotalChances(sizes, 0.5);
  let tail = 0;
  for (const [back, chance] of fair.toReversed().entries()) {
    tail += chance;
    if (tail > level) return fair.length - back;
  }
  return 0;
}

export function signFlipP(differences: readonly number[]): number {
  const sizes = differences.flatMap((one) => (one === 0 ? [] : [Math.abs(one)]));
  const total = sumOf(sizes);
  const from = Math.ceil((sumOf(differences) + total) / 2);
  return from === total ? 0.5 ** sizes.length : sumOf(plusTotalChances(sizes, 0.5).subarray(from));
}

export const signTestP = (differences: readonly number[]) =>
  binomialAtMost(
    differences.filter((one) => one < 0).length,
    differences.filter((one) => one !== 0).length,
    0.5,
  );
const ranksFor = (differences: readonly number[], method: StepTest) =>
  method === "sign" ? differences.map(Math.sign).filter((one) => one !== 0) : signedRanks(differences);
export const wilcoxonP = (differences: readonly number[]) => signFlipP(signedRanks(differences));
export function isScreenLosing(differences: readonly number[], method: StepTest = "wilcoxon"): boolean {
  const ranks = ranksFor(differences, method);
  return ranks.length >= 2 && sumOf(ranks) <= 0;
}
export const isSignificant = (scores: readonly number[], level: number, method: StepTest = "wilcoxon") =>
  (method === "sign" ? signTestP(scores) : wilcoxonP(scores)) <= level;
export const isStepResult = (
  scores: readonly number[],
  level: number,
  method: StepTest = "wilcoxon",
  vetoed = false,
  thrifty = false,
) => !vetoed && (thrifty || isSignificant(scores, level, method));

export interface CostComparison {
  readonly ratio: number;
  readonly gaps: readonly number[];
  readonly rawRatio: number;
  readonly rawGaps: readonly number[];
  readonly minRatio: number;
}

const snapLog = (value: number): number =>
  Math.abs(value) <= ZERO_FLOOR ? 0 : Math.round(value * 1e9) / 1e9;

export function costOf(pairs: readonly Paired[]): CostComparison | null {
  if (pairs.length === 0) return null;
  const oldValid = validCount(pairs.flatMap((pair) => pair.old));
  const freshValid = validCount(pairs.flatMap((pair) => pair.fresh));
  const allowance =
    oldValid > 0 ? Math.max(1, freshValid / oldValid) : freshValid > 0 ? Number.POSITIVE_INFINITY : 1;
  const [oldAll, freshAll, gaps, rawGaps]: [number[], number[], number[], number[]] = [[], [], [], []];
  let [minSum, maxSum] = [0, 0];
  for (const pair of pairs) {
    const oldBills = pair.used?.old.map(({ billed }) => billed);
    const freshBills = pair.used?.fresh.map(({ billed }) => billed);
    if (
      oldBills === undefined ||
      freshBills === undefined ||
      oldBills.length === 0 ||
      freshBills.length === 0 ||
      !oldBills.every((value): value is number => isNumber(value) && value > 0) ||
      !freshBills.every((value): value is number => isNumber(value) && value > 0)
    ) {
      return null;
    }
    oldAll.push(...oldBills);
    freshAll.push(...freshBills);
    const [oldMean, freshMean] = [mean(oldBills), mean(freshBills)];
    if (oldMean === null || freshMean === null) return null;
    minSum += Math.min(oldMean, freshMean);
    maxSum += Math.max(oldMean, freshMean);
    const rawDiff =
      oldMean === freshMean
        ? 0
        : Math.sign(oldMean - freshMean) *
          Math.log(Math.max(oldMean, freshMean) / Math.min(oldMean, freshMean));
    rawGaps.push(snapLog(rawDiff));
    if (Number.isFinite(allowance)) gaps.push(snapLog(rawDiff + Math.log(allowance)));
  }
  const [oldMean, freshMean] = [mean(oldAll), mean(freshAll)];
  return oldMean === null || freshMean === null
    ? null
    : {
        ratio: Number.isFinite(allowance) ? freshMean / (oldMean * allowance) : 0,
        gaps,
        rawRatio: freshMean / oldMean,
        rawGaps,
        minRatio: maxSum > 0 ? minSum / maxSum : 1,
      };
}

export const isDearer = (cost: CostComparison | null, margin = true): boolean =>
  cost !== null &&
  (margin
    ? cost.ratio >= 1 / THRIFT.ratio - ZERO_FLOOR && wilcoxonP(cost.gaps.map((gap) => -gap)) <= THRIFT.level
    : cost.ratio > 1 + ZERO_FLOOR);

export const isCheaper = (cost: CostComparison | null): boolean =>
  cost !== null && cost.rawRatio <= THRIFT.ratio + ZERO_FLOOR && wilcoxonP(cost.rawGaps) <= THRIFT.level;

export const isThriftAble = (
  pairs: readonly Paired[],
  cost: CostComparison | null,
  minTasks = MIN_POWERED_TASKS,
): boolean =>
  pairs.length >= minTasks &&
  cost !== null &&
  cost.minRatio <= THRIFT.ratio + ZERO_FLOOR &&
  wilcoxonP(cost.rawGaps.map(Math.abs)) <= THRIFT.level;

export function isThrifty(
  pairs: readonly Paired[],
  differences: readonly number[],
  level: number,
  method: StepTest = "wilcoxon",
  options: {
    readonly maxLoss?: number;
    readonly minTasks?: number;
    readonly cost?: CostComparison | null;
  } = {},
): boolean {
  const { maxLoss = THRIFT.loss, minTasks = MIN_POWERED_TASKS, cost = costOf(pairs) } = options;
  const freshValid = validCount(pairs.flatMap((pair) => pair.fresh));
  return (
    pairs.length >= minTasks &&
    freshValid > 0 &&
    freshValid >= validCount(pairs.flatMap((pair) => pair.old)) &&
    (mean(differences) ?? Number.NEGATIVE_INFINITY) >= -maxLoss - ZERO_FLOOR &&
    !isSignificant(
      differences.map((one) => -one),
      level,
      method,
    ) &&
    isCheaper(cost)
  );
}
export const stepTestIn = (data: JsonObject | undefined, fallback: StepTest = "wilcoxon"): StepTest => {
  const test = data?.test;
  return test === "sign" || test === "wilcoxon" ? test : fallback;
};
export const isSignificantTwoSided = (
  scores: readonly number[],
  level: number,
  method: StepTest = "wilcoxon",
) =>
  isSignificant(scores, level, method) ||
  isSignificant(
    scores.map((one) => -one),
    level,
    method,
  );

export const scoresIn = (test: unknown): number[] => {
  const { unbilled, differences } = asRecord(test) ?? {};
  return asNumbers(Array.isArray(unbilled) ? unbilled : differences);
};

const testSizes = (differences: readonly number[], method: StepTest) =>
  ranksFor(differences, method).map(Math.abs);

export const power = (
  differences: readonly number[],
  share: number,
  level: number,
  method: StepTest = "wilcoxon",
) => {
  const sizes = testSizes(differences, method);
  return sumOf(plusTotalChances(sizes, share).subarray(stepThreshold(sizes, level)));
};

export function minDetectableWinRate(
  differences: readonly number[],
  level: number,
  method: StepTest = "wilcoxon",
): number | null {
  const sizes = testSizes(differences, method);
  const threshold = stepThreshold(sizes, level);
  if (threshold > sumOf(sizes)) return null;
  let [lo, hi] = [50, 100];
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (sumOf(plusTotalChances(sizes, mid / 100).subarray(threshold)) >= DETECTION_CHANCE) hi = mid;
    else lo = mid + 1;
  }
  return lo / 100;
}

export const minUnanimousTasks = (level: number): number => Math.max(1, Math.ceil(-Math.log2(level)));

export const testedSet = <S extends { readonly falseRate?: unknown }, F>(
  whole: S | null,
  frontier: F,
): S | F => (whole?.falseRate === undefined ? frontier : whole);
export const gapBasis = (rule: ObjectiveRule | undefined) =>
  rule?.scale === "unit" ? "on the [0, 1] scale" : "of the larger measure";

export function objectiveRuleIn(data: JsonObject): ObjectiveRule | undefined {
  const { direction, scale } = asRecord(data.objective) ?? {};
  if (direction !== "lower" && direction !== "higher") return undefined;
  return { direction, ...keyIfDefined("scale", scale === "unit" ? "unit" : undefined) };
}

export function objectiveCeiling(rule: ObjectiveRule, best: number | undefined): number | null {
  if (rule.scale !== "unit") return best ?? null;
  const higher = rule.direction === "higher";
  if (best === undefined) return higher ? 1 : 0;
  return higher ? Math.min(1, best) : Math.max(0, best);
}

function observedObjectiveCeiling(
  rule: NonNullable<Paired["objective"]>,
  best: number | null | undefined,
  fallbackToObserved = false,
): number | null {
  const observed = [...rule.old, ...rule.fresh].filter(isNumber);
  const bestOf = rule.direction === "lower" ? Math.min : Math.max;
  const peak = isNumber(best)
    ? bestOf(best, ...observed)
    : fallbackToObserved
      ? bestOf(...observed)
      : undefined;
  return objectiveCeiling(rule, peak);
}

export const expectedVotes = (pair: Paired): number => Math.min(validCount(pair.old), validCount(pair.fresh));

function needsJudgeVotes(pair: Paired): boolean {
  if (pair.judged === undefined || pair.objective !== undefined) return false;
  const { weights, votes } = pair.judged;
  return votes.length < expectedVotes(pair) || !isZeroGain(judgedGainTotal(pair, weights, votes));
}

const topOf = (pair: Paired, best: number | null | undefined) => (pair.marked === undefined ? best : 1);

function hasHeadroomAgainst(
  rule: NonNullable<Paired["objective"]>,
  side: "old" | "fresh",
  ceiling: number | null,
): boolean {
  const avg = mean(rule[side].filter(isNumber));
  const other = mean(rule[side === "old" ? "fresh" : "old"].filter(isNumber));
  return [other, ceiling]
    .filter(isNumber)
    .some((target) => objectiveScoreDelta(rule, target, avg) >= TIE_TOLERANCE);
}

export function informative(
  pair: Paired,
  side: "old" | "fresh",
  knownValidAnswers: ReadonlySet<string>,
  bests: ReadonlyMap<string, number> = new Map(),
): boolean {
  const valid = validCount(pair[side]);
  if (valid === 0) return knownValidAnswers.has(pair.task);
  if (valid < pair[side].length || needsJudgeVotes(pair) || pair.judged?.weights.tieBreak === true) {
    return true;
  }
  const rule = pair.objective;
  if (rule === undefined) return false;
  if (pair.marked !== undefined && !rule[side].some(isNumber)) return true;
  const best = topOf(pair, bests.get(pair.task));
  return hasHeadroomAgainst(rule, side, isNumber(best) ? observedObjectiveCeiling(rule, best) : null);
}

export function isReferenceSaturated(
  pair: Paired,
  best: number | null | undefined,
  side: "old" | "fresh" = "old",
): boolean {
  if (pair[side].length === 0 || !pair[side].every(Boolean) || needsJudgeVotes(pair)) return false;
  const rule = pair.objective;
  if (rule === undefined) return true;
  if (rule[side].filter(isNumber).length !== pair[side].length) return false;
  const ceiling = observedObjectiveCeiling(rule, topOf(pair, best));
  return ceiling !== null && !hasHeadroomAgainst(rule, side, ceiling);
}

export function remainingCodeHeadroom(
  pair: Paired,
  side: "old" | "fresh" | null,
  best: number | undefined,
): { readonly mean: number; readonly headroom: number | null } | null {
  const obj = pair.objective;
  if (obj === undefined || side === null) return null;
  const avg = mean(obj[side].filter(isNumber));
  if (avg === null) return null;
  const ceiling = observedObjectiveCeiling(obj, topOf(pair, best), true);
  return {
    mean: avg,
    headroom: ceiling === null ? null : Math.max(0, objectiveScoreDelta(obj, ceiling, avg)),
  };
}

export function spreadApart(pair: Paired, side: "old" | "fresh"): boolean {
  const rule = pair.objective;
  if (rule === undefined) return false;
  const own = rule[side].filter(isNumber);
  const [low, high] = [Math.min(...own), Math.max(...own)];
  const [better, worse] = rule.direction === "lower" ? [low, high] : [high, low];
  return objectiveScoreDelta(rule, better, worse) >= TIE_TOLERANCE;
}

export function objectiveScoreDelta(
  rule: ObjectiveRule,
  one: number | null | undefined,
  other: number | null | undefined,
): number {
  if (!isNumber(one) || !isNumber(other)) return 0;
  const delta = rule.direction === "lower" ? other - one : one - other;
  const larger = Math.max(Math.abs(one), Math.abs(other));
  const raw =
    rule.scale === "unit" ? delta : larger < ZERO_FLOOR ? 0 : Math.max(-1, Math.min(1, delta / larger));
  const scale = rule.scale === "unit" ? 1e9 : 1e12;
  const snapped = (Math.sign(raw) * Math.round(Math.abs(raw) * scale)) / scale;
  return snapped === 0 ? 0 : snapped;
}

function orderFreeSum(gains: readonly number[]): number {
  const sizes = (sign: number) =>
    Float64Array.from(
      gains.filter((gain) => Math.sign(gain) === sign),
      Math.abs,
    ).toSorted();
  return sumOf(sizes(1)) - sumOf(sizes(-1));
}

const codeGain = (pair: Paired, f: number, o: number): number =>
  pair.objective === undefined
    ? 0
    : objectiveScoreDelta(pair.objective, pair.objective.fresh[f], pair.objective.old[o]);

function codeGains(pair: Paired): number[] {
  const gains: number[] = [];
  for (const [f, okF] of pair.fresh.entries())
    for (const [o, okO] of pair.old.entries())
      if (okF && okO) gains.push(applyGapTolerance(codeGain(pair, f, o)));
  return gains;
}

const codeGainTotal = (pair: Paired) => orderFreeSum(codeGains(pair));

function judgedGainTotal(
  pair: Paired,
  weights: JudgeWeights,
  votes: readonly Vote[],
  silent = false,
): number {
  return orderFreeSum(
    votes.map((vote) => {
      const gain = judgedGain(
        weights,
        weights.tieBreak === true ? 0 : applyGapTolerance(codeGain(pair, vote.fresh, vote.old)),
        silent ? undefined : vote,
      );
      return weights.tieBreak === true ? gain : applyGapTolerance(gain);
    }),
  );
}

function codeAgrees(pair: Paired): boolean {
  const gains = codeGains(pair);
  return gains.every((gain) => gain > 0) || gains.every((gain) => gain < 0);
}

export const validTied = ({ fresh, old }: Paired): boolean => {
  const freshValid = validCount(fresh) * old.length;
  return freshValid > 0 && freshValid === validCount(old) * fresh.length;
};

export const needsTieBreak = (pair: Paired): boolean =>
  pair.judged?.weights.tieBreak === true && validTied(pair) && !codeAgrees(pair);

export function judgedGain(weights: JudgeWeights, code: number, vote?: Vote): number {
  const meanVote = vote === undefined ? 0 : 0.5 * (vote.judge + vote.holistic);
  const unanimous = Math.abs(meanVote) >= 1 ? Math.sign(meanVote) : 0;
  const step = weights.step ?? (weights.tieBreak === true ? TIE_BREAK_STEP : JUDGE_STEP);
  if (weights.tieBreak === true) {
    const g = applyGapTolerance(code);
    return g !== 0 ? g : unanimous * step;
  }
  if (weights.code === 0) return unanimous;
  return (weights.code * code + weights.judge * step * meanVote) / (weights.code + weights.judge);
}

export function judgedPairs(
  key: string,
  solves: { readonly old: readonly string[]; readonly fresh: readonly string[] },
  valid: { readonly old: readonly boolean[]; readonly fresh: readonly boolean[] },
): [fresh: number, old: number][] {
  const ranked = (side: "old" | "fresh") =>
    solves[side]
      .flatMap((solve, at) => (valid[side][at] === true ? [{ at, rank: sha256(`${key}:${solve}`) }] : []))
      .toSorted((one, other) => compareCodeUnits(one.rank, other.rank))
      .map(({ at }) => at);
  const old = ranked("old");
  return ranked("fresh").flatMap((f, index) => {
    const o = old[index];
    return o === undefined ? [] : [[f, o]];
  });
}

function scoreComponents(pair: Paired) {
  const [freshValid, oldValid] = [validCount(pair.fresh), validCount(pair.old)];
  const each = POINTS_SCALE / (pair.fresh.length * pair.old.length);
  const validity = (freshValid * pair.old.length - oldValid * pair.fresh.length) * each;
  if (validity !== 0) return { validity, objective: 0, judged: null };
  if (pair.judged !== undefined) {
    const { weights, votes } = pair.judged;
    const tieBreak = weights.tieBreak === true;
    if (votes.length > 0 && (!tieBreak || !codeAgrees(pair))) {
      const scale = (freshValid * oldValid * each) / votes.length;
      const raw = judgedGainTotal(pair, weights, votes) * scale;
      const objective = tieBreak ? Math.sign(raw) * Math.max(1, Math.abs(raw)) : raw;
      return { validity, objective, judged: { weights, votes, scale } };
    }
  }
  return { validity, objective: codeGainTotal(pair) * each, judged: null };
}

export const pointsOf = (pair: Paired): Measures => {
  const { validity, objective } = scoreComponents(pair);
  return { validity, objective };
};
export function wholePoints(points: number): number {
  const rounded = Math.sign(points) * Math.round(Math.abs(points));
  return rounded === 0 ? 0 : rounded;
}
export function hasMaterialRegression(pairs: readonly Paired[]): boolean {
  const regressed = (diffs: readonly number[]) => {
    const { wins, losses } = testOf(diffs, "sign");
    return losses - wins >= 2 && sumOf(diffs) < 0;
  };
  const [valid, code]: [number[], number[]] = [[], []];
  for (const { judged: _judged, ...pair } of pairs) {
    const { validity, objective } = pointsOf(pair);
    const delta = wholePoints(validity);
    if (delta !== 0) valid.push(delta);
    else if (pair.marked === undefined) code.push(wholePoints(codeAgrees(pair) ? objective : 0));
  }
  return regressed(valid) || regressed(code);
}
export const differenceOf = (pair: Paired) => {
  const { validity, objective } = scoreComponents(pair);
  return wholePoints(validity + objective);
};

export function decidedBy(pair: Paired): DecidingFactor | null {
  const { validity, objective, judged } = scoreComponents(pair);
  const sign = Math.sign(wholePoints(validity + objective));
  if (sign === 0) return null;
  if (Math.sign(wholePoints(validity)) === sign) return "validity";
  if (pair.marked !== undefined) {
    const { code, shares } = pair.marked;
    if (code === null) return "judge";
    const [codeTotal, shareTotal] = [
      codeGainTotal({ ...pair, objective: { ...MARKED, ...code } }),
      codeGainTotal({ ...pair, objective: { ...MARKED, ...shares } }),
    ];
    return sign * codeTotal > 0 && sign * codeTotal >= sign * shareTotal ? "code" : "judge";
  }
  if (judged === null) return "code";
  return Math.sign(wholePoints(judgedGainTotal(pair, judged.weights, judged.votes, true) * judged.scale)) ===
    sign
    ? "code"
    : "judge";
}

export const unsolved = ({ old, fresh }: Paired) => [...old, ...fresh].every((valid) => !valid);

export function testOf(differences: readonly number[], method: StepTest = "wilcoxon") {
  let [wins, losses, ties] = [0, 0, 0];
  for (const one of differences) {
    if (one > 0) wins += 1;
    else if (one < 0) losses += 1;
    else ties += 1;
  }
  return {
    wins,
    losses,
    ties,
    p: method === "sign" ? binomialAtMost(losses, wins + losses, 0.5) : wilcoxonP(differences),
  };
}

export function scored(pairs: readonly Paired[], method: StepTest = "wilcoxon") {
  const differences = pairs.map((pair) => {
    const { task, old, fresh } = pair;
    if (old.length === 0 || old.length !== fresh.length) {
      throw new Error(
        `task ${task} has ${String(old.length)} solve(s) under the old harness and ${String(fresh.length)} under the new; a comparison needs as many of each`,
      );
    }
    return differenceOf(pair);
  });
  return { ...testOf(differences, method), differences };
}

export function draw(versions: readonly string[], count: number, seed: string): string[] {
  const pool = [...new Set(versions)];
  if (pool.length < count) {
    throw new Error(`a draw of ${String(count)} needs as many task versions; ${String(pool.length)} given`);
  }
  return pool
    .map((version) => ({ version, rank: sha256(`${seed}:${version}`) }))
    .toSorted((a, b) => compareCodeUnits(a.rank, b.rank))
    .slice(0, count)
    .map(({ version }) => version);
}

export function solveScore(judge: JudgeWeights | undefined, code: number | null, share: number | null) {
  if (judge === undefined) return code;
  if (share === null || judge.code === 0) return share;
  return code === null ? null : (judge.code * code + judge.judge * share) / (judge.code + judge.judge);
}

export function pairArms(
  events: readonly LogEvent[],
  versions: readonly string[],
  spec: PairScope & { readonly old: string; readonly fresh: string },
  solves: number,
) {
  if (spec.old === spec.fresh) {
    throw new Error(`a comparison sets two harnesses against each other, and both sides are ${spec.old}`);
  }
  return collectPairs(events, versions, { ...spec, mirrored: false }, solves);
}

export const splitMirroredAA = (
  events: readonly LogEvent[],
  versions: readonly string[],
  { harness, ...rest }: PairScope & { readonly harness: string },
  solvesPerHalf: number,
) => collectPairs(events, versions, { ...rest, old: harness, fresh: harness, mirrored: true }, solvesPerHalf);

interface Built {
  readonly under: { readonly harness: string; readonly solverTools?: string | undefined };
}
const buildOf = ({ harness, solverTools }: Built["under"]) => solverTools ?? harness;

export const firstBuilds = (solves: readonly Built[]) =>
  new Map(solves.toReversed().map(({ under }) => [under.harness, buildOf(under)]));

export function pinComparisonBuilds<T extends Built>(
  solves: readonly T[],
  pinned: ReadonlyMap<string, string> = firstBuilds(solves),
): T[] {
  return solves.filter(({ under }) => (pinned.get(under.harness) ?? buildOf(under)) === buildOf(under));
}

function collectPairs(
  events: readonly LogEvent[],
  versions: readonly string[],
  sides: PairScope & { readonly old: string; readonly fresh: string; readonly mirrored: boolean },
  solves: number,
) {
  const { old, fresh, setting, comparison, mirrored, objective, judge, upTo = events.length } = sides;
  const { states, held } = taskSets(events, upTo);
  const heldOut = new Set(held);
  const ownSolves = countedSolves(events, upTo, comparison).filter((s) => passed(s) !== null);
  const counted = pinComparisonBuilds(
    ended(ranUnder(events, ownSolves, upTo))
      .filter((s) => s.under.side === "test" && settingId(s.under) === setting)
      .toSorted((a, b) => a.started - b.started),
  );
  const byKey = Map.groupBy(counted, ({ under }) => `${under.task}\u0000${under.harness}`);
  const verdicts = objective === undefined ? null : verdictsOf(events, upTo);
  const codeOf = (id: string) => objectiveOf(verdicts?.get(id)?.checker);
  const shares = judge?.marks === true ? marksOf(events, upTo) : null;
  const shareOf = (id: string) => shares?.get(id)?.share ?? null;
  const totalOf = (id: string) => solveScore(judge, codeOf(id), shareOf(id));
  const short: string[] = [];
  const cast = judge === undefined || shares !== null ? null : votesIn(events, comparison, upTo);
  const pairs = versions.flatMap((task, place): Paired[] => {
    const state = states.get(task);
    if (state === "disputed") return [];
    if (!heldOut.has(task)) {
      throw new Error(
        `task ${task} ${state === undefined ? "is not proposed" : state === "held" ? "has not passed its gate" : `is ${state}`}; only a held-out task is scored`,
      );
    }
    const under = (harness: string) => byKey.get(`${task}\u0000${harness}`) ?? [];
    const reference = under(old);
    const outer = (slot: number) => ((place * 2 * solves + slot) % 4) % 3 === 0;
    const [before, after] = mirrored
      ? [reference.filter((_, slot) => outer(slot)), reference.filter((_, slot) => !outer(slot))]
      : [reference, under(fresh)];
    if (before.length < solves || after.length < solves) {
      short.push(task);
      return [];
    }
    const [oldArm, freshArm] = [before.slice(0, solves), after.slice(0, solves)];
    const side = <T>(of: (solve: (typeof counted)[number]) => T) => ({
      old: oldArm.map(of),
      fresh: freshArm.map(of),
    });
    const [valid, ids] = [side((s) => passed(s) === true), side(({ id }) => id)];
    const votes =
      cast === null
        ? []
        : judgedPairs(`${comparison}:${task}`, ids, valid).flatMap(([f, o]) => {
            const vote = cast.get(`${ids.fresh[f] ?? ""}\u0000${ids.old[o] ?? ""}`);
            return vote === undefined ? [] : [{ fresh: f, old: o, ...vote }];
          });
    return [
      {
        task,
        ...valid,
        solves: ids,
        ...keyIfDefined(
          "judged",
          judge === undefined || cast === null ? undefined : { weights: judge, votes },
        ),
        ...keyIfDefined(
          "marked",
          shares === null
            ? undefined
            : {
                code: judge?.code === 0 ? null : side(({ id }) => codeOf(id)),
                shares: side(({ id }) => shareOf(id)),
              },
        ),
        used: side(({ end }): SolveCost => ({ billed: asNumber(end.billed) })),
        ...keyIfDefined(
          "objective",
          shares !== null
            ? { ...MARKED, ...side(({ id }) => totalOf(id)) }
            : objective === undefined
              ? undefined
              : { ...objective, ...side(({ id }) => codeOf(id)) },
        ),
      },
    ];
  });
  return { pairs, short };
}

const COMPARISON_MARGIN = 2;
const RESULTS_SHOWN = 3;

export const comparisonFloor = (level: number): number => minUnanimousTasks(level) + COMPARISON_MARGIN;

export const poweredFloor = (level: number, target: number): number =>
  Math.max(
    comparisonFloor(level),
    Math.min(target, MIN_POWERED_TASKS),
    Math.ceil((target * MIN_POWERED_TASKS) / SIZE.tasks),
  );

export const screenOf = (tasks: number, solves: number): number | undefined =>
  tasks >= SCREEN_MIN_TASKS && solves >= 2 ? Math.max(SCREEN_TASKS, Math.floor(tasks / 2)) : undefined;

export const validityConsistency = (valid: readonly boolean[]): "all" | "partial" | "none" =>
  valid.every(Boolean) ? "all" : valid.includes(true) ? "partial" : "none";

export function minSignificantTallies(
  tasks: number,
  level: number,
): { readonly wins: number; readonly losses: number }[] {
  const results: { readonly wins: number; readonly losses: number }[] = [];
  let [wins, losses] = [1, 0];
  for (let total = 1; total <= tasks; total += 1) {
    if (binomialAtMost(losses, total, 0.5) <= level) {
      results.push({ wins, losses });
      losses += 1;
    } else wins += 1;
  }
  return results;
}

export function sizeLines(tasks: number, level: number): string[] {
  const results = minSignificantTallies(tasks, level);
  const countText = `${tasks === 0 ? "no held-out task" : plural(tasks, "held-out task")} can be scored`;
  if (results.length === 0) {
    return [
      `${countText}; at alpha = ${String(level)}, significance requires at least ${String(minUnanimousTasks(level))} unanimous wins, so this comparison cannot reach significance`,
    ];
  }
  const said = results
    .slice(0, RESULTS_SHOWN)
    .map(({ wins, losses }) => `${String(wins)}-${String(losses)}`)
    .join(", ");
  return [
    `${countText}; at alpha = ${String(level)} with equal margins, significance requires at least ${said}`,
  ];
}
