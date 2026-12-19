import { sha256 } from "../meta/digest.ts";
import { asNumber, asRecord, isNumber, isString, type JsonObject } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { compareCodeUnits } from "../meta/stable-json.ts";
import { mean } from "../meta/tally.ts";
import { settingId } from "./condition.ts";
import { eventsOf, type LogEvent } from "./log.ts";
import { checkerVerdict, countedSolves, ended, passed, ranUnder } from "./solves.ts";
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
}

export interface JudgeWeights {
  readonly code: number;
  readonly judge: number;
  readonly step?: number;
  readonly tieBreak?: true;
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

const DETECTION_CHANCE = 0.8;
export const UNMEASURED = "unmeasured" as const;
export const DEFAULT_LEVEL = 0.03;
export const TIE_TOLERANCE = 0.01;
const ZERO_FLOOR = 1e-12;
const POINTS_SCALE = 1000;
export const JUDGE_STEP = 0.15;
export const TIE_BREAK_STEP = 0.05;
const LEGACY_TIE_BREAK_STEP = 0.002;
const BOUND_TAIL = 0.05;

function sumOf(values: Iterable<number>): number {
  let total = 0;
  for (const one of values) total += one;
  return total;
}

const validCount = (flags: readonly boolean[]): number => flags.filter(Boolean).length;
const applyGapTolerance = (gain: number): number => (Math.abs(gain) < TIE_TOLERANCE ? 0 : gain);
const isZeroGain = (total: number): boolean => Math.abs(total) <= ZERO_FLOOR;

export function judgeIn(data: JsonObject): JudgeWeights | undefined {
  const { code, judge, step, tieBreak } = asRecord(asRecord(data.judge)?.weights) ?? {};
  if (!isNumber(code) || !isNumber(judge)) return undefined;
  const resolvedStep = isNumber(step) ? step : tieBreak === true ? LEGACY_TIE_BREAK_STEP : undefined;
  return {
    code,
    judge,
    ...keyIfDefined("step", resolvedStep),
    ...keyIfDefined("tieBreak", tieBreak === true ? true : undefined),
  };
}

type PairSwapStatus = "skipped" | "disagreed" | "consistent";

export function pairSwapStatus(data: JsonObject, item?: string): PairSwapStatus {
  if (data.swap === "skipped") return "skipped";
  const disagreed = Array.isArray(data.disagreed) ? data.disagreed.filter(isString) : [];
  const hit = item === undefined ? disagreed.length > 0 : disagreed.includes(item);
  return hit ? "disagreed" : "consistent";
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
  const chances = new Float64Array(sumOf(sizes) + 1);
  chances[0] = 1;
  const keep = 1 - share;
  let reached = 0;
  for (const size of sizes) {
    for (let at = reached; at >= 0; at -= 1) {
      const mass = chances[at] ?? 0;
      chances[at] = mass * keep;
      chances[at + size] = (chances[at + size] ?? 0) + mass * share;
    }
    reached += size;
  }
  return chances;
}

export function upperBound(hits: number, trials: number): number {
  let [lo, hi] = [0, 1];
  for (let halving = 0; halving < 40; halving += 1) {
    const mid = (lo + hi) / 2;
    if (binomialAtMost(hits, trials, mid) > BOUND_TAIL) lo = mid;
    else hi = mid;
  }
  return hi;
}

export function signedRanks(differences: readonly number[]): number[] {
  const untied = differences.filter((one) => one !== 0);
  const sizes = untied.map(Math.abs).toSorted((one, other) => one - other);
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
  return from === total
    ? 0.5 ** sizes.length
    : Math.min(1, sumOf(plusTotalChances(sizes, 0.5).subarray(from)));
}

export function signTestP(differences: readonly number[]): number {
  return binomialAtMost(
    differences.filter((one) => one < 0).length,
    differences.filter((one) => one !== 0).length,
    0.5,
  );
}

export function wilcoxonP(differences: readonly number[]): number {
  return signFlipP(signedRanks(differences));
}

export function isScreenLosing(differences: readonly number[], method: StepTest = "wilcoxon"): boolean {
  const untied = differences.filter((one) => one !== 0);
  if (untied.length < 2) return false;
  return sumOf(method === "sign" ? untied.map(Math.sign) : signedRanks(differences)) < 0;
}

export function isSignificant(
  scores: readonly number[],
  level: number,
  method: StepTest = "wilcoxon",
): boolean {
  return (method === "sign" ? signTestP(scores) : wilcoxonP(scores)) <= level;
}

export const stepTestIn = (data: JsonObject | undefined): StepTest =>
  data?.test === "sign" ? "sign" : "wilcoxon";

export function isSignificantTwoSided(
  scores: readonly number[],
  level: number,
  method: StepTest = "wilcoxon",
): boolean {
  return (
    isSignificant(scores, level, method) ||
    isSignificant(
      scores.map((one) => -one),
      level,
      method,
    )
  );
}

export function scoresIn(test: unknown): number[] {
  const { unbilled, differences } = asRecord(test) ?? {};
  const found = Array.isArray(unbilled) ? unbilled : differences;
  return Array.isArray(found) ? found.filter(isNumber) : [];
}

const testSizes = (differences: readonly number[], method: StepTest): number[] =>
  method === "sign"
    ? differences.flatMap((one) => (one === 0 ? [] : [1]))
    : signedRanks(differences).map(Math.abs);

export function power(
  differences: readonly number[],
  share: number,
  level: number,
  method: StepTest = "wilcoxon",
): number {
  const sizes = testSizes(differences, method);
  return Math.min(1, sumOf(plusTotalChances(sizes, share).subarray(stepThreshold(sizes, level))));
}

export function minDetectableWinRate(
  differences: readonly number[],
  level: number,
  method: StepTest = "wilcoxon",
): number | null {
  const sizes = testSizes(differences, method);
  const threshold = stepThreshold(sizes, level);
  if (threshold > sumOf(sizes)) return null;
  let [lo, hi] = [50, 100];
  for (let step = 0; step < 6; step += 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (sumOf(plusTotalChances(sizes, mid / 100).subarray(threshold)) >= DETECTION_CHANCE) hi = mid;
    else lo = mid + 1;
  }
  return lo / 100;
}

export function minUnanimousTasks(level: number): number {
  let sweep = 1;
  while (0.5 ** sweep > level) sweep += 1;
  return sweep;
}

export function testedSet<S extends { readonly falseRate?: unknown }, F>(
  whole: S | null,
  frontier: F,
): S | F {
  return whole?.falseRate === undefined ? frontier : whole;
}

export function gapBasis(rule: ObjectiveRule | undefined): string {
  return rule?.scale === "unit" ? "on the [0, 1] scale" : "of the larger measure";
}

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
    : fallbackToObserved && observed.length > 0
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
  const best = bests.get(pair.task);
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
  const ceiling = observedObjectiveCeiling(rule, best);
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
  const ceiling = observedObjectiveCeiling(obj, best, true);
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
    gains
      .filter((gain) => Math.sign(gain) === sign)
      .map(Math.abs)
      .toSorted((one, other) => one - other);
  return sumOf(sizes(1)) - sumOf(sizes(-1));
}

const codeGain = (pair: Paired, f: number, o: number): number =>
  pair.objective === undefined
    ? 0
    : objectiveScoreDelta(pair.objective, pair.objective.fresh[f], pair.objective.old[o]);

function codeGainTotal(pair: Paired): number {
  const gains: number[] = [];
  for (const [f, freshValid] of pair.fresh.entries()) {
    for (const [o, oldValid] of pair.old.entries()) {
      if (freshValid && oldValid) gains.push(applyGapTolerance(codeGain(pair, f, o)));
    }
  }
  return orderFreeSum(gains);
}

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

const roundedCodePoints = (pair: Paired): number =>
  wholePoints(codeGainTotal(pair) * (POINTS_SCALE / (pair.fresh.length * pair.old.length)));

export function validTied({ fresh, old }: Paired): boolean {
  const freshValid = validCount(fresh) * old.length;
  return freshValid > 0 && freshValid === validCount(old) * fresh.length;
}

export function needsTieBreak(pair: Paired): boolean {
  return pair.judged?.weights.tieBreak === true && validTied(pair) && roundedCodePoints(pair) === 0;
}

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
  const { weights, votes = [] } = pair.judged ?? {};
  const tieBreak = weights?.tieBreak === true;
  if (weights !== undefined && votes.length > 0 && (!tieBreak || roundedCodePoints(pair) === 0)) {
    const scale = (freshValid * oldValid * each) / votes.length;
    const raw = judgedGainTotal(pair, weights, votes) * scale;
    const objective = tieBreak ? Math.sign(raw) * Math.max(1, Math.abs(raw)) : raw;
    return {
      validity,
      objective,
      judged: { weights, votes, scale },
    };
  }
  return { validity, objective: codeGainTotal(pair) * each, judged: null };
}

export function pointsOf(pair: Paired): Measures {
  const { validity, objective } = scoreComponents(pair);
  return { validity, objective };
}

export function wholePoints(points: number): number {
  const rounded = Math.sign(points) * Math.round(Math.abs(points));
  return rounded === 0 ? 0 : rounded;
}

export function differenceOf(pair: Paired): number {
  const { validity, objective } = scoreComponents(pair);
  return wholePoints(validity + objective);
}

export function decidedBy(pair: Paired): DecidingFactor | null {
  const { validity, objective, judged } = scoreComponents(pair);
  const sign = Math.sign(wholePoints(validity + objective));
  if (sign === 0) return null;
  if (Math.sign(wholePoints(validity)) === sign) return "validity";
  if (judged === null) return "code";
  const codeOnly = judgedGainTotal(pair, judged.weights, judged.votes, true) * judged.scale;
  return Math.sign(wholePoints(codeOnly)) === sign ? "code" : "judge";
}

export const unsolved = ({ old, fresh }: Paired): boolean => [...old, ...fresh].every((valid) => !valid);

export function testOf(
  differences: readonly number[],
  method: StepTest = "wilcoxon",
): Tally & { readonly p: number } {
  const count = (sign: number) => differences.filter((one) => Math.sign(one) === sign).length;
  const [wins, losses, ties] = [count(1), count(-1), count(0)];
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

export function splitMirroredAA(
  events: readonly LogEvent[],
  versions: readonly string[],
  spec: PairScope & { readonly harness: string },
  solvesPerHalf: number,
) {
  const { harness, ...rest } = spec;
  return collectPairs(
    events,
    versions,
    { ...rest, old: harness, fresh: harness, mirrored: true },
    solvesPerHalf,
  );
}

export function pinComparisonBuilds<
  T extends {
    readonly started: number;
    readonly under: { readonly harness: string; readonly solverTools?: string | undefined };
  },
>(solves: readonly T[]): T[] {
  const ordered = solves.toSorted((a, b) => a.started - b.started);
  const pinned = new Map<string, string>();
  const kept: T[] = [];
  for (const solve of ordered) {
    const tools = solve.under.solverTools ?? solve.under.harness;
    const first = pinned.get(solve.under.harness);
    if (first === undefined) {
      pinned.set(solve.under.harness, tools);
      kept.push(solve);
    } else if (tools === first) {
      kept.push(solve);
    }
  }
  return kept;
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
  const ownSolves = countedSolves(events, upTo, comparison).filter((solve) => passed(solve) !== null);
  const counted = pinComparisonBuilds(
    ended(ranUnder(events, ownSolves, upTo)).filter(
      (solve) => solve.under.side === "test" && settingId(solve.under) === setting,
    ),
  );
  const byKey = Map.groupBy(counted, ({ under }) => `${under.task}\u0000${under.harness}`);
  const measures = new Map(
    objective === undefined
      ? []
      : eventsOf(events, "verdict", upTo).flatMap(({ event: { data } }) =>
          isString(data.solve) ? [[data.solve, objectiveOf(checkerVerdict(data))] as const] : [],
        ),
  );
  const disputed = versions.filter((task) => states.get(task) === "disputed");
  const short: string[] = [];
  const cast = judge === undefined ? null : votesIn(events, comparison, upTo);
  const pairs = versions.flatMap((task, place): Paired[] => {
    const state = states.get(task);
    if (state === "disputed") return [];
    if (!heldOut.has(task)) {
      const why =
        state === undefined
          ? "is not proposed"
          : state === "held"
            ? "has not passed its gate"
            : `is ${state}`;
      throw new Error(`task ${task} ${why}; only a held-out task is scored`);
    }
    const under = (harness: string) => byKey.get(`${task}\u0000${harness}`) ?? [];
    const reference = under(old);
    const outer = (slot: number) => {
      const mod = (place * 2 * solves + slot) % 4;
      return mod === 0 || mod === 3;
    };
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
    const valid = side((solve) => passed(solve) === true);
    const ids = side(({ id }) => id);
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
        ...keyIfDefined("judged", judge === undefined ? undefined : { weights: judge, votes }),
        used: side(({ end }): SolveCost => ({ billed: asNumber(end.billed) })),
        ...keyIfDefined(
          "objective",
          objective === undefined
            ? undefined
            : { ...objective, ...side(({ id }) => measures.get(id) ?? null) },
        ),
      },
    ];
  });
  return { pairs, short, disputed };
}
