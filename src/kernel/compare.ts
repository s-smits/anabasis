import { sha256 } from "../meta/digest.ts";
import { asNumber, asRecord, isNumber, isString } from "../meta/json-shape.ts";
import type { JsonObject } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { compareCodeUnits } from "../meta/stable-json.ts";
import { settingId } from "./condition.ts";
import { eventsOf } from "./log.ts";
import type { LogEvent } from "./log.ts";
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

export interface Vote {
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

interface ArmSpec {
  readonly old: string;
  readonly fresh: string;
  readonly setting: string;
  readonly comparison: string;
  readonly objective?: ObjectiveRule | undefined;
  readonly judge?: JudgeWeights | undefined;
  readonly upTo?: number | undefined;
}

interface MirroredArmSpec {
  readonly harness: string;
  readonly setting: string;
  readonly comparison: string;
  readonly objective?: ObjectiveRule | undefined;
  readonly judge?: JudgeWeights | undefined;
  readonly upTo?: number | undefined;
}

type PairSpec = ArmSpec & { readonly mirrored: boolean };

export function judgeIn(data: JsonObject): JudgeWeights | undefined {
  const { code, judge, step, tieBreak } = asRecord(asRecord(data.judge)?.weights) ?? {};
  if (!isNumber(code) || !isNumber(judge)) return undefined;
  return {
    code,
    judge,
    ...keyIfDefined("step", isNumber(step) ? step : undefined),
    ...keyIfDefined("tieBreak", tieBreak === true ? true : undefined),
  };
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

const DETECTION_CHANCE = 0.8;
export const UNMEASURED = "unmeasured" as const;
export const TIE_TOLERANCE = 0.01;
const ZERO_FLOOR = 1e-12;
const POINTS_SCALE = 1000;
export const JUDGE_STEP = 0.15;
export const TIE_BREAK_STEP = TIE_TOLERANCE;
const BOUND_TAIL = 0.05;

function plusTotalChances(sizes: readonly number[], share: number): number[] {
  const keep = 1 - share;
  let prev = [1];
  for (const size of sizes) {
    const current = prev;
    prev = Array.from(
      { length: current.length + size },
      (_, at) => (current[at] ?? 0) * keep + (current[at - size] ?? 0) * share,
    );
  }
  return prev;
}

const sumOf = (values: readonly number[]) => values.reduce((sum, one) => sum + one, 0);
const chanceOfAtLeast = (chances: readonly number[], from: number) => sumOf(chances.slice(Math.max(0, from)));

export function upperBound(hits: number, trials: number): number {
  const units = Array.from({ length: trials }, () => 1);
  let [lo, hi] = [0, 1];
  for (let halving = 0; halving < 40; halving += 1) {
    const mid = (lo + hi) / 2;
    if (chanceOfAtLeast(plusTotalChances(units, mid), hits + 1) < 1 - BOUND_TAIL) lo = mid;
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
  const from = Math.ceil((sumOf(differences) + sumOf(sizes)) / 2);
  return Math.min(1, chanceOfAtLeast(plusTotalChances(sizes, 0.5), from));
}

export type StepTest = "wilcoxon" | "sign";

export function signTestP(differences: readonly number[]): number {
  const signs = differences.flatMap((one) => (one === 0 ? [] : [Math.sign(one)]));
  return signFlipP(signs);
}

export function wilcoxonP(differences: readonly number[]): number {
  return signFlipP(signedRanks(differences));
}

export function isSignificant(scores: readonly number[], level: number): boolean {
  return wilcoxonP(scores) <= level;
}

export function isSignificantBy(
  scores: readonly number[],
  level: number,
  method: StepTest = "wilcoxon",
): boolean {
  return (method === "sign" ? signTestP(scores) : wilcoxonP(scores)) <= level;
}

export function isSignificantTwoSided(scores: readonly number[], level: number): boolean {
  return (
    isSignificant(scores, level) ||
    isSignificant(
      scores.map((one) => -one),
      level,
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
  return Math.min(1, chanceOfAtLeast(plusTotalChances(sizes, share), stepThreshold(sizes, level)));
}

export function minDetectableWinRate(
  differences: readonly number[],
  level: number,
  method: StepTest = "wilcoxon",
): number | null {
  const sizes = testSizes(differences, method);
  const threshold = stepThreshold(sizes, level);
  for (let pct = 50; pct <= 100; pct += 1) {
    if (chanceOfAtLeast(plusTotalChances(sizes, pct / 100), threshold) >= DETECTION_CHANCE) return pct / 100;
  }
  return null;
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

export function objectiveRuleOf(declared: ObjectiveRule | undefined): ObjectiveRule | undefined {
  return declared === undefined
    ? undefined
    : { direction: declared.direction, ...keyIfDefined("scale", declared.scale) };
}

export function gapBasis(rule: ObjectiveRule | undefined): string {
  return rule?.scale === "unit" ? "on the [0, 1] scale" : "of the larger measure";
}

export function objectiveRuleIn(data: JsonObject): ObjectiveRule | undefined {
  const { direction, scale } = asRecord(data.objective) ?? {};
  if (direction !== "lower" && direction !== "higher") return undefined;
  return { direction, ...keyIfDefined("scale", scale === "unit" ? "unit" : undefined) };
}

export function objectiveCeiling(
  rule: { readonly direction: "lower" | "higher"; readonly scale?: "unit" },
  best: number | undefined,
): number | null {
  if (best !== undefined) {
    return rule.scale === "unit"
      ? rule.direction === "higher"
        ? Math.min(1, best)
        : Math.max(0, best)
      : best;
  }
  return rule.scale === "unit" ? (rule.direction === "higher" ? 1 : 0) : null;
}

export function observedObjectiveCeiling(
  rule: ObjectiveRule,
  best: number | null | undefined,
  observed: readonly number[],
  fallbackToObserved: boolean,
): number | null {
  const bestOf = rule.direction === "lower" ? Math.min : Math.max;
  const known =
    best === null || best === undefined
      ? fallbackToObserved && observed.length > 0
        ? bestOf(...observed)
        : undefined
      : bestOf(best, ...observed);
  return objectiveCeiling(rule, known);
}

function knownBest(
  rule: NonNullable<Paired["objective"]>,
  best: number | null | undefined,
): number | undefined {
  if (!isNumber(best)) return undefined;
  const observed = [...rule.old, ...rule.fresh].filter(isNumber);
  const bestOf = rule.direction === "lower" ? Math.min : Math.max;
  return bestOf(best, ...observed);
}

function hasScoredJudgeVote(weights: JudgeWeights, votes: readonly Vote[]): boolean {
  return !isZeroGain(orderFreeSum(votes.map((vote) => applyGapTolerance(judgedGain(weights, 0, vote)))));
}

export function needsJudgeVotes(pair: Paired): boolean {
  if (pair.judged === undefined || pair.objective !== undefined) return false;
  const { weights, votes } = pair.judged;
  const expected = Math.min(pair.old.filter(Boolean).length, pair.fresh.filter(Boolean).length);
  return votes.length < expected || hasScoredJudgeVote(weights, votes);
}

const meanOf = (values: readonly (number | null)[]): number | null => {
  const nums = values.filter(isNumber);
  return nums.length === 0 ? null : sumOf(nums) / nums.length;
};

export function informative(
  pair: Paired,
  side: "old" | "fresh",
  knownValidAnswers: ReadonlySet<string>,
  bests: ReadonlyMap<string, number> = new Map(),
): boolean {
  const valid = pair[side].filter(Boolean).length;
  if (valid === 0) return knownValidAnswers.has(pair.task);
  if (valid < pair[side].length || needsJudgeVotes(pair)) return true;
  const rule = pair.objective;
  if (rule === undefined) return false;
  const other = meanOf(rule[side === "old" ? "fresh" : "old"]);
  const best = knownBest(rule, bests.get(pair.task));
  const ceiling = best === undefined ? null : objectiveCeiling(rule, best);
  return hasHeadroomAgainst(pair, side, [other, ceiling]);
}

export function spreadApart(pair: Paired, side: "old" | "fresh"): boolean {
  const rule = pair.objective;
  if (rule === undefined) return false;
  const own = rule[side].filter(isNumber);
  const [low, high] = [Math.min(...own), Math.max(...own)];
  return (
    objectiveScoreDelta(
      rule,
      rule.direction === "lower" ? low : high,
      rule.direction === "lower" ? high : low,
    ) >= TIE_TOLERANCE
  );
}

export function hasHeadroomAgainst(
  pair: Paired,
  side: "old" | "fresh",
  against: readonly (number | null)[],
): boolean {
  const rule = pair.objective;
  if (rule === undefined) return false;
  const avg = meanOf(rule[side]);
  return against.filter(isNumber).some((other) => objectiveScoreDelta(rule, other, avg) >= TIE_TOLERANCE);
}

export function objectiveScoreDelta(
  rule: ObjectiveRule,
  one: number | null | undefined,
  other: number | null | undefined,
): number {
  if (!isNumber(one) || !isNumber(other)) return 0;
  const delta = rule.direction === "lower" ? other - one : one - other;
  if (rule.scale === "unit") {
    const snapped = Math.round(delta * 1e9) / 1e9;
    return snapped === 0 ? 0 : snapped;
  }
  const larger = Math.max(Math.abs(one), Math.abs(other));
  if (larger < ZERO_FLOOR) return 0;
  return Math.max(-1, Math.min(1, delta / larger));
}

function applyGapTolerance(gain: number): number {
  return Math.abs(gain) < TIE_TOLERANCE ? 0 : gain;
}

function codeGain(pair: Paired, f: number, o: number): number {
  const rule = pair.objective;
  return rule === undefined ? 0 : objectiveScoreDelta(rule, rule.fresh[f], rule.old[o]);
}

function validCodeGains(pair: Paired): number[] {
  const gains: number[] = [];
  for (const [f, freshValid] of pair.fresh.entries()) {
    for (const [o, oldValid] of pair.old.entries()) {
      if (freshValid && oldValid) gains.push(applyGapTolerance(codeGain(pair, f, o)));
    }
  }
  return gains;
}

const TIE_EPSILON = 1e-12;
function isZeroGain(total: number): boolean {
  return Math.abs(total) <= TIE_EPSILON;
}

export function needsTieBreak(pair: Paired): boolean {
  if (pair.judged?.weights.tieBreak !== true) return false;
  if (pair.fresh.filter(Boolean).length !== pair.old.filter(Boolean).length) return false;
  const gains = validCodeGains(pair);
  return gains.length > 0 && isZeroGain(orderFreeSum(gains));
}

export function judgedGain(weights: JudgeWeights, code: number, vote: Vote): number {
  const meanVote = 0.5 * (vote.judge + vote.holistic);
  const step = weights.step ?? (weights.tieBreak === true ? TIE_BREAK_STEP : JUDGE_STEP);
  if (weights.tieBreak === true) {
    const g = applyGapTolerance(code);
    if (g !== 0) return g;
    return Math.abs(meanVote) >= 1 ? Math.sign(meanVote) * step : 0;
  }
  if (weights.code === 0) return Math.abs(meanVote) >= 1 ? Math.sign(meanVote) : 0;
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

export function pointsOf(pair: Paired): Measures {
  let validity = 0;
  const gains: number[] = [];
  for (const [f, freshValid] of pair.fresh.entries()) {
    for (const [o, oldValid] of pair.old.entries()) {
      if (freshValid !== oldValid) validity += freshValid ? 1 : -1;
      else if (freshValid) gains.push(applyGapTolerance(codeGain(pair, f, o)));
    }
  }
  const each = POINTS_SCALE / (pair.fresh.length * pair.old.length);
  const codeTotal = orderFreeSum(gains);
  const { weights, votes = [] } = pair.judged ?? {};
  const tieBreak = weights?.tieBreak === true;
  const objective =
    weights === undefined || votes.length === 0 || (tieBreak && !isZeroGain(codeTotal))
      ? codeTotal
      : (orderFreeSum(
          votes.map((vote) =>
            applyGapTolerance(
              judgedGain(
                weights,
                tieBreak ? 0 : applyGapTolerance(codeGain(pair, vote.fresh, vote.old)),
                vote,
              ),
            ),
          ),
        ) *
          gains.length) /
        votes.length;
  return {
    validity: validity * each,
    objective: objective * each,
  };
}

function orderFreeSum(gains: readonly number[]): number {
  const sizes = (sign: number) =>
    gains
      .filter((gain) => Math.sign(gain) === sign)
      .map(Math.abs)
      .toSorted((one, other) => one - other);
  return sumOf(sizes(1)) - sumOf(sizes(-1));
}

export function wholePoints(points: number): number {
  const rounded = Math.sign(points) * Math.round(Math.abs(points));
  return rounded === 0 ? 0 : rounded;
}

export function differenceOf(pair: Paired): number {
  const { validity, objective } = pointsOf(pair);
  return wholePoints(validity + objective);
}

export type DecidingFactor = "validity" | "code" | "judge";

export function decidedBy(pair: Paired): DecidingFactor | null {
  const { validity, objective } = pointsOf(pair);
  const sign = Math.sign(wholePoints(validity + objective));
  if (sign === 0) return null;
  if (Math.sign(wholePoints(validity)) === sign) return "validity";
  const { judged } = pair;
  if (judged === undefined) return "code";
  const silent = judged.votes.map((vote) => ({ ...vote, judge: 0, holistic: 0 }));
  const code = pointsOf({ ...pair, judged: { ...judged, votes: silent } }).objective;
  return Math.sign(wholePoints(code)) === sign ? "code" : "judge";
}

export function unsolved({ old, fresh }: Paired): boolean {
  return ![...old, ...fresh].some(Boolean);
}

export function testOf(
  differences: readonly number[],
  method: StepTest = "wilcoxon",
): Tally & { readonly p: number } {
  const count = (sign: number) => differences.filter((one) => Math.sign(one) === sign).length;
  return {
    wins: count(1),
    losses: count(-1),
    ties: count(0),
    p: method === "sign" ? signTestP(differences) : wilcoxonP(differences),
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
  spec: ArmSpec,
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
  spec: MirroredArmSpec,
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

function collectPairs(
  events: readonly LogEvent[],
  versions: readonly string[],
  sides: PairSpec,
  solves: number,
) {
  const { old, fresh, setting, comparison, mirrored, objective, judge, upTo = events.length - 1 } = sides;
  const { states, held } = taskSets(events, upTo);
  const heldOut = new Set(held);
  const ownSolves = countedSolves(events, upTo).filter(
    (solve) => solve.start.comparison === comparison && passed(solve) !== null,
  );
  const solved = ended(ranUnder(events, ownSolves, upTo));
  const counted = solved
    .filter((solve) => solve.under.side === "test" && settingId(solve.under) === setting)
    .toSorted((a, b) => a.started - b.started);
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
    const outer = (slot: number) =>
      (place * 2 * solves + slot) % 4 === 0 || (place * 2 * solves + slot) % 4 === 3;
    const [before, after] = mirrored
      ? [reference.filter((_, slot) => outer(slot)), reference.filter((_, slot) => !outer(slot))]
      : [reference, under(fresh)];
    if (before.length < solves || after.length < solves) {
      short.push(task);
      return [];
    }
    const side = <T>(of: (solve: (typeof counted)[number]) => T) => ({
      old: before.slice(0, solves).map(of),
      fresh: after.slice(0, solves).map(of),
    });
    const measured = side(({ id }) => measures.get(id) ?? null);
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
        ...keyIfDefined("objective", objective === undefined ? undefined : { ...objective, ...measured }),
      },
    ];
  });
  return { pairs, short, disputed };
}
