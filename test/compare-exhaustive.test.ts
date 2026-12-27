import { settingId } from "../src/kernel/solves.ts";
import { describe, expect, it } from "bun:test";
import {
  costOf,
  decidedBy,
  DEFAULT_LEVEL,
  differenceOf,
  draw,
  EXAMINE_BATCH,
  hasMaterialRegression,
  informative,
  isCheaper,
  isDearer,
  isReferenceSaturated,
  isScreenLosing,
  isSignificant,
  isSignificantTwoSided,
  isStepResult,
  isThriftAble,
  isThrifty,
  minDetectableWinRate,
  minSignificantTallies,
  minUnanimousTasks,
  objectiveRuleIn,
  objectiveScoreDelta,
  type Paired,
  pointsOf,
  power,
  remainingCodeHeadroom,
  scored,
  scoresIn,
  SCREEN_TASKS,
  signFlipP,
  SIZE,
  sizeLines,
  spreadApart,
  testOf,
  THRIFT,
  TIE_TOLERANCE,
  upperBound,
  validityConsistency,
  wholePoints,
  wilcoxonP,
} from "../src/kernel/compare.ts";
import { keyIfDefined } from "../src/meta/json-shape.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
import { conditionOf } from "./helpers/logged-round.ts";
import {
  headroomStatus,
  MAX_STALLED_ROUNDS,
  maxStalledRoundsOf,
  poolOf,
  thriftLossBudget,
} from "../src/kernel/reports.ts";
import { logged } from "./helpers/logged.ts";

const LEVELS = [0.02, 0.05, 0.1, 0.25];

const CLOSE = 1e-12;

function multisets(alphabet: readonly number[], length: number): number[][] {
  if (length === 0) return [[]];
  const found: number[][] = [];
  const walk = (from: number, taken: readonly number[]): void => {
    if (taken.length === length) {
      found.push([...taken]);
      return;
    }
    for (let at = from; at < alphabet.length; at += 1) walk(at, [...taken, alphabet[at] ?? 0]);
  };
  walk(0, []);
  return found;
}

const upTo = (alphabet: readonly number[], most: number) =>
  Array.from({ length: most + 1 }, (_, length) => multisets(alphabet, length)).flat();

function doubledRanks(scores: readonly number[]): number[] {
  const nonzero = scores.filter((one) => one !== 0);
  const abs = nonzero.map(Math.abs);
  return nonzero.map((one) => {
    const size = Math.abs(one);
    const smaller = abs.filter((other) => other < size).length;
    const equal = abs.filter((other) => other === size).length;
    return Math.sign(one) * (2 * smaller + equal + 1);
  });
}

function patterns(scores: readonly number[]) {
  const margins = doubledRanks(scores).map(Math.abs);
  return Array.from({ length: 2 ** margins.length }, (_, bits) => {
    const flipped = margins.map((margin, at) => ((bits >> at) & 1 ? margin : -margin));
    return { flipped, wins: flipped.filter((one) => one > 0).length, untied: margins.length };
  });
}

const sum = (values: readonly number[]) => values.reduce((total, one) => total + one, 0);

const countedP = (scores: readonly number[]) => {
  const observed = sum(doubledRanks(scores));
  const all = patterns(scores);
  return all.filter(({ flipped }) => sum(flipped) >= observed).length / all.length;
};

function talliedP(scores: readonly number[]): number {
  const ranked = doubledRanks(scores);
  const margins = ranked.map(Math.abs);
  let sums = new Map<number, bigint>([[0, 1n]]);
  for (const margin of margins) {
    const reached = new Map<number, bigint>();
    for (const [total, ways] of sums) {
      for (const signed of [total + margin, total - margin]) {
        reached.set(signed, (reached.get(signed) ?? 0n) + ways);
      }
    }
    sums = reached;
  }
  const observed = sum(ranked);
  let atLeast = 0n;
  for (const [at, ways] of sums) if (at >= observed) atLeast += ways;
  return Number(atLeast) / 2 ** margins.length;
}

describe("the sign-flip p", () => {
  it("equals the share of sign patterns at least as favourable, on every multiset of up to eight small scores", () => {
    for (const scores of upTo([-3, -2, -1, 0, 1, 2, 3], 8)) {
      expect(Math.abs(wilcoxonP(scores) - countedP(scores))).toBeLessThan(CLOSE);
    }
  });

  it("equals it on every multiset of up to five scores at the scale of real thousandths", () => {
    for (const scores of upTo([-900, -600, -300, -60, -3, 0, 3, 60, 300, 600, 900], 5)) {
      expect(Math.abs(wilcoxonP(scores) - countedP(scores))).toBeLessThan(CLOSE);
    }
  });

  it("equals an exact count of the sums at the 20 to 100 tasks production draws, to a relative 1e-9", () => {
    let seed = 7;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    for (const [tasks, alphabet] of [
      [20, [-900, -300, -60, -3, 0, 3, 60, 300, 900]],
      [31, [-3, -2, -1, 0, 1, 2, 3]],
      [32, [-900, -300, -60, -3, 0, 3, 60, 300, 900]],
      [40, [-3, -2, -1, 0, 1, 2, 3]],
      [53, [-3, -2, -1, 0, 1, 2, 3]],
      [60, [-3, -2, -1, 0, 1, 2, 3]],
      [100, [-3, -2, -1, 0, 1, 2, 3]],
    ] as const) {
      for (const drift of [0, 0.15, 0.3, 0.5]) {
        const scores = Array.from({ length: tasks }, () => {
          const at = Math.min(alphabet.length - 1, Math.floor((next() + drift) * alphabet.length));
          return alphabet[at] ?? 0;
        });
        const exact = talliedP(scores);
        expect(Math.abs(wilcoxonP(scores) - exact)).toBeLessThanOrEqual(1e-9 * exact);
      }
    }
  });

  it("does not depend on the order of the scores", () => {
    for (const scores of upTo([-3, -1, 0, 2, 3], 6)) {
      const reversed = scores.toReversed();
      const rotated = [...scores.slice(1), ...scores.slice(0, 1)];
      expect(wilcoxonP(reversed)).toBe(wilcoxonP(scores));
      expect(wilcoxonP(rotated)).toBe(wilcoxonP(scores));
    }
  });

  it("reads a step at a level exactly where p is at or under it, and an A/A step the same either way", () => {
    let mixed = 0;
    for (const scores of upTo([-2, -1, 0, 1, 2], 8)) {
      if (scores.some((one) => one < 0) && isSignificant(scores, 0.05)) mixed += 1;
      const negated = scores.map((one) => -one);
      for (const level of LEVELS) {
        expect(isSignificant(scores, level)).toBe(countedP(scores) <= level);
        expect(isSignificantTwoSided(scores, level)).toBe(isSignificantTwoSided(negated, level));
        expect(isSignificantTwoSided(scores, level)).toBe(
          countedP(scores) <= level || countedP(negated) <= level,
        );
      }
    }
    expect(mixed).toBeGreaterThan(0);
    const outlier = [10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, -300];
    expect(wilcoxonP(outlier)).toBeLessThanOrEqual(0.02);
    expect(signFlipP(outlier)).toBeGreaterThan(0.5);
    expect(signFlipP([1, 1, 1, 1, 1])).toBeCloseTo(1 / 32, 12);
    expect(wilcoxonP([1, 1, 2, 3, 4, 5])).toBeCloseTo(1 / 64, 12);
    for (const method of ["sign", "wilcoxon"] as const) {
      expect(isScreenLosing([-500, 0], method)).toBe(false);
      expect(isScreenLosing([0, 0], method)).toBe(false);
      expect(isScreenLosing([50, -50], method)).toBe(true);
      expect(isScreenLosing([-500, -1], method)).toBe(true);
    }
    expect(isScreenLosing([50, -49], "sign")).toBe(true);
    expect(isScreenLosing([50, -49], "wilcoxon")).toBe(false);
    expect(isScreenLosing([50, 50, 50, 50, 50, 50, 50, -500])).toBe(false);
    expect(isScreenLosing([-500, 338, 16, 63, 153, -143, 18, 0])).toBe(false);
    expect(isScreenLosing([28, -8, 427, -167, -20, -61, -24, -102])).toBe(true);
    expect(isScreenLosing([1000, -1, -1], "sign")).toBe(true);
    expect(isScreenLosing([1000, -1, -1], "wilcoxon")).toBe(true);
    expect(isScreenLosing([1000, 10, -2, -1], "sign")).toBe(true);
    expect(isScreenLosing([1000, 10, -2, -1], "wilcoxon")).toBe(false);
  });
});

describe("the exact upper bound", () => {
  const atMost = (hits: number, trials: number, chance: number) => {
    let [ways, below] = [1, 0];
    for (let at = 0; at <= hits; at += 1) {
      below += ways * chance ** at * (1 - chance) ** (trials - at);
      ways = (ways * (trials - at)) / (at + 1);
    }
    return below;
  };

  it("leaves exactly 5% below the observed count, and never falls under the observed rate, up to 40 trials", () => {
    for (let trials = 1; trials <= 40; trials += 1) {
      for (let hits = 0; hits < trials; hits += 1) {
        const bound = upperBound(hits, trials);
        expect(bound).toBeGreaterThan(hits / trials);
        expect(atMost(hits, trials, bound)).toBeCloseTo(0.05, 6);
      }
      expect(upperBound(trials, trials)).toBe(1);
      expect(upperBound(0, trials)).toBeCloseTo(1 - 0.05 ** (1 / trials), 9);
    }
    expect(upperBound(199, 200)).toBeGreaterThan(199 / 200);
    expect(upperBound(199, 200)).toBeLessThan(1);
  });
});

describe("the test's power", () => {
  const weighed = (
    drawn: readonly { p: number; wins: number; untied: number }[],
    share: number,
    level: number,
  ) =>
    sum(
      drawn.map(({ p, wins, untied }) => (p <= level ? share ** wins * (1 - share) ** (untied - wins) : 0)),
    );

  it("equals the weighed share of stepping sign patterns, and never passes the level at a share of one half", () => {
    for (const scores of upTo([-3, -1, 0, 2, 4], 7)) {
      const all = patterns(scores);
      const sums = all.map(({ flipped }) => sum(flipped));
      const drawn = all.map(({ wins, untied }, at) => ({
        p: sums.filter((one) => one >= (sums[at] ?? 0)).length / all.length,
        wins,
        untied,
      }));
      for (const level of [...LEVELS, 1]) {
        expect(power(scores, 0.5, level)).toBeLessThanOrEqual(level + CLOSE);
        const signs = scores.map(Math.sign);
        for (const share of [0, 0.5, 0.7, 0.9, 1]) {
          expect(Math.abs(power(scores, share, level) - weighed(drawn, share, level))).toBeLessThan(1e-9);
          expect(Math.abs(power(scores, share, level, "sign") - power(signs, share, level))).toBeLessThan(
            1e-9,
          );
        }
      }
    }
  });

  it("names as the sweep the fewest tasks, every one won, that read a step", () => {
    for (const level of [...LEVELS, 0.01, 0.2, 0.5]) {
      const sweep = minUnanimousTasks(level);
      expect(
        isSignificant(
          Array.from({ length: sweep }, () => 1),
          level,
        ),
      ).toBe(true);
      expect(
        isSignificant(
          Array.from({ length: sweep - 1 }, () => 1),
          level,
        ),
      ).toBe(false);
    }
  });

  it("names as detectable the smallest hundredth of wins that reads a step four times in five", () => {
    for (const scores of upTo([-3, -1, 0, 2, 4], 6)) {
      for (const level of [...LEVELS, 1]) {
        const share = minDetectableWinRate(scores, level);
        expect(minDetectableWinRate(scores, level, "sign")).toBe(
          minDetectableWinRate(scores.map(Math.sign), level),
        );
        if (share === null) {
          expect(power(scores, 1, level)).toBeLessThan(0.8);
          continue;
        }
        expect(power(scores, share, level)).toBeGreaterThanOrEqual(0.8);
        const below = (Math.round(share * 100) - 1) / 100;
        expect(share === 0.5 || power(scores, below, level) < 0.8).toBe(true);
      }
    }
    expect(minDetectableWinRate([1], 0.5)).toBe(0.8);
    expect(
      minDetectableWinRate(
        Array.from({ length: 25 }, () => 1),
        0.5 ** 25,
      ),
    ).toBe(1);
    expect(
      minDetectableWinRate(
        Array.from({ length: 3 }, () => 1),
        0.05,
      ),
    ).toBeNull();
  });
});

describe("a task's score", () => {
  const lists = (count: number): boolean[][] =>
    Array.from({ length: 2 ** count }, (_, bits) =>
      Array.from({ length: count }, (_v, at) => ((bits >> at) & 1) === 1),
    );
  const MEASURES = [8, 10, 10.05, 12, null];
  const swap = (pair: Paired): Paired => ({
    task: pair.task,
    old: pair.fresh,
    fresh: pair.old,
    ...keyIfDefined(
      "objective",
      pair.objective && {
        direction: pair.objective.direction,
        ...keyIfDefined("scale", pair.objective.scale),
        old: pair.objective.fresh,
        fresh: pair.objective.old,
      },
    ),
    ...keyIfDefined(
      "judged",
      pair.judged && {
        weights: pair.judged.weights,
        votes: pair.judged.votes.map(({ fresh, old, judge, holistic }) => ({
          fresh: old,
          old: fresh,
          judge: -judge,
          holistic: -holistic,
        })),
      },
    ),
  });
  function pairsAt(solves: number): Paired[] {
    const measuresOf = (valid: readonly boolean[]) => {
      let sets: (number | null)[][] = [[]];
      for (const one of valid) {
        sets = sets.flatMap((set) => (one ? MEASURES : [null]).map((measure) => [...set, measure]));
      }
      return sets;
    };
    const objectivesOf = (old: readonly boolean[], fresh: readonly boolean[]) =>
      (["lower", "higher"] as const).flatMap((direction) =>
        measuresOf(old).flatMap((oldMeasures) =>
          measuresOf(fresh).map((freshMeasures) => ({ direction, old: oldMeasures, fresh: freshMeasures })),
        ),
      );
    return lists(solves).flatMap((old) =>
      lists(solves).flatMap((fresh): Paired[] => [
        { task: "t", old, fresh },
        ...(solves > 2
          ? []
          : objectivesOf(old, fresh).map((objective) => ({ task: "t", old, fresh, objective }))),
      ]),
    );
  }
  const every = [1, 2, 3].flatMap(pairsAt);

  it("counts validity as the share of pairings that one side alone answered validly", () => {
    for (const pair of every) {
      const n = pair.old.length * pair.fresh.length;
      const freshOnly = pair.fresh.filter(Boolean).length * pair.old.filter((one) => !one).length;
      const oldOnly = pair.old.filter(Boolean).length * pair.fresh.filter((one) => !one).length;
      expect(Math.abs(pointsOf(pair).validity - (1000 * (freshOnly - oldOnly)) / n)).toBeLessThan(1e-9);
    }
  });

  it("negates exactly when the sides are exchanged, stays within the scale, and names a carrier only for an untied score", () => {
    const most = 1000;
    for (const pair of every) {
      const score = differenceOf(pair);
      expect(differenceOf(swap(pair))).toBe(score === 0 ? 0 : -score);
      expect(Object.is(differenceOf(pair), -0)).toBe(false);
      expect(Math.abs(score)).toBeLessThanOrEqual(most);
      expect(decidedBy(pair) === null).toBe(score === 0);
      if (pair.objective === undefined) expect(pointsOf(pair).objective).toBe(0);
    }
  });

  it("credits the judged criteria only with a vote that turns the score, and with every turned score that code items leave tied", () => {
    let turned = 0;
    for (const pair of every) {
      expect(decidedBy(pair)).not.toBe("judge");
      const [fresh, old] = [pair.fresh.indexOf(true), pair.old.indexOf(true)];
      if (fresh < 0 || old < 0) continue;
      for (const sign of [-1, 0, 1]) {
        const votes = [{ fresh, old, judge: sign, holistic: sign }];
        const judged = { ...pair, judged: { weights: { code: 1, judge: 1 }, votes } };
        const judgedScore = differenceOf(judged);
        expect(differenceOf(swap(judged))).toBe(judgedScore === 0 ? 0 : -judgedScore);
        const by = decidedBy(judged);
        if (sign === 0) expect(by).not.toBe("judge");
        if (pair.objective === undefined && wholePoints(pointsOf(judged).validity) === 0 && by !== null) {
          expect(by).toBe("judge");
          turned += 1;
        }
      }
    }
    expect(turned).toBeGreaterThan(0);
  });

  it("gives no objective points to a pairing in which either answer is invalid or two answers tie under the floor, and some to one exactly at it", () => {
    for (const pair of every) {
      const { objective } = pair;
      if (objective === undefined) continue;
      const counts = pair.fresh.flatMap((freshValid, f) =>
        pair.old.map((oldValid, o) => {
          const [mine, theirs] = [objective.fresh[f], objective.old[o]];
          return (
            freshValid &&
            oldValid &&
            mine !== null &&
            mine !== undefined &&
            theirs !== null &&
            theirs !== undefined &&
            Math.abs(mine - theirs) / Math.max(mine, theirs) >= 0.01
          );
        }),
      );
      if (!counts.includes(true)) expect(pointsOf(pair).objective).toBe(0);
    }
    const once = (scale: "unit" | undefined, fresh: number, old: number) =>
      pointsOf({
        task: "t",
        old: [true],
        fresh: [true],
        objective: { direction: "higher", ...keyIfDefined("scale", scale), old: [old], fresh: [fresh] },
      }).objective;
    expect(once(undefined, 100, 99)).toBeGreaterThan(0);
    expect(once("unit", TIE_TOLERANCE, 0)).toBeGreaterThan(0);
    for (let k = 0; k < 100; k += 1) {
      expect(once("unit", (k + 1) / 100, k / 100)).toBeGreaterThan(0);
    }
  });

  it("rounds every half away from zero and leaves no negative zero", () => {
    for (let tenths = -50; tenths <= 50; tenths += 1) {
      const points = tenths / 10;
      const rounded = wholePoints(points);
      expect(wholePoints(-points)).toBe(rounded === 0 ? 0 : -rounded);
      expect(Object.is(rounded, -0)).toBe(false);
      expect(Math.abs(rounded - points)).toBeLessThanOrEqual(0.5);
      if (Math.abs(points % 1) === 0.5) expect(Math.abs(rounded)).toBe(Math.abs(points) + 0.5);
    }
  });

  it("ranks a task one side alone answered validly above every task the objective alone decides, and never lets objective cancel or reverse unequal validity", () => {
    const byObjective = every.filter((pair) => pointsOf(pair).validity === 0).map(differenceOf);
    const byValidity = every
      .filter((pair) => pair.fresh.every(Boolean) && !pair.old.some(Boolean))
      .map(differenceOf);
    expect(Math.min(...byValidity)).toBeGreaterThan(Math.max(...byObjective));
    for (const solves of [1, 2, 3, 4]) {
      for (const oldValid of lists(solves)) {
        for (const freshValid of lists(solves)) {
          const oldCount = oldValid.filter(Boolean).length;
          const freshCount = freshValid.filter(Boolean).length;
          if (oldCount === freshCount) continue;
          const pair: Paired = {
            task: "t-lex",
            old: oldValid,
            fresh: freshValid,
            objective: {
              direction: "higher",
              scale: "unit",
              old: oldValid.map((v) => (v ? 1 : null)),
              fresh: freshValid.map((v) => (v ? 0 : null)),
            },
          };
          const pts = pointsOf(pair);
          expect(pts.objective).toBe(0);
          expect(Math.sign(differenceOf(pair))).toBe(Math.sign(freshCount - oldCount));
          expect(decidedBy(pair)).toBe("validity");
        }
      }
    }
    for (const [solves, expected] of [
      [2, 500],
      [3, 333],
      [4, 250],
    ] as const) {
      const pair: Paired = {
        task: "t-astra",
        fresh: Array.from({ length: solves }, () => true),
        old: Array.from({ length: solves }, (_, i) => i > 0),
        objective: {
          direction: "higher",
          scale: "unit",
          fresh: Array.from({ length: solves }, () => 0),
          old: Array.from({ length: solves }, (_, i) => (i > 0 ? 1 : null)),
        },
      };
      expect(differenceOf(pair)).toBe(expected);
    }
  });
});

describe("a recorded test's scores", () => {
  it("are the unbilled ones where a report kept them, else its differences, numbers only", () => {
    expect(scoresIn({ differences: [1, -2] })).toEqual([1, -2]);
    expect(scoresIn({ unbilled: [3], differences: [1, -2] })).toEqual([3]);
    expect(scoresIn({ differences: [1, "x", null] })).toEqual([1]);
    expect(scoresIn({})).toEqual([]);
    expect(scoresIn(null)).toEqual([]);
  });
});

function sidesOf(solves: number, measures: readonly (number | null)[]) {
  const valid = Array.from({ length: 2 ** solves }, (_, bits) =>
    Array.from({ length: solves }, (__, at) => ((bits >> at) & 1) === 1),
  );
  return valid.flatMap((side) => {
    let measuredLists: (number | null)[][] = [[]];
    for (const ok of side) {
      measuredLists = measuredLists.flatMap((list) => (ok ? measures : [null]).map((one) => [...list, one]));
    }
    return measuredLists.map((measured) => ({ valid: side, measured }));
  });
}

describe("how much better one measure is than another", () => {
  const values = [null, -8, -1, 0, 1, 3, 8, 100];
  it("is the difference in the rule's direction over the larger size, within one either way, and none where either is missing or both are zero", () => {
    for (const direction of ["higher", "lower"] as const) {
      for (const one of values) {
        for (const other of values) {
          const gain = objectiveScoreDelta({ direction }, one, other);
          if (one === null || other === null || (one === 0 && other === 0)) {
            expect(gain).toBe(0);
            continue;
          }
          const raw =
            (direction === "higher" ? one - other : other - one) / Math.max(Math.abs(one), Math.abs(other));
          expect(gain).toBeCloseTo(Math.max(-1, Math.min(1, raw)), 12);
          expect(objectiveScoreDelta({ direction }, other, one)).toBeCloseTo(-gain, 12);
        }
      }
      for (const [one, other] of [
        [0, 1e-13],
        [1e-13, 0],
        [-5e-13, 5e-13],
      ] as const) {
        expect(objectiveScoreDelta({ direction }, one, other)).toBe(0);
      }
      expect(objectiveScoreDelta({ direction }, 0, 1e-9)).toBe(direction === "lower" ? 1 : -1);
      expect(objectiveScoreDelta({ direction }, 1e-12, 0)).toBe(direction === "higher" ? 1 : -1);
    }
    expect(objectiveScoreDelta({ direction: "lower" }, 1.5, 1.485)).toBe(-0.01);
    expect(objectiveScoreDelta({ direction: "lower" }, 10, 9.9)).toBe(-0.01);
    expect(objectiveScoreDelta({ direction: "lower" }, -9.9, -10)).toBe(-0.01);
    expect(objectiveScoreDelta({ direction: "higher" }, 1.485, 1.5)).toBe(-0.01);
    expect(objectiveScoreDelta({ direction: "higher" }, 1.486, 1.5)).toBeGreaterThan(-0.01);
    expect(objectiveScoreDelta({ direction: "higher", scale: "unit" }, 0.5099999997, 0.5)).toBe(0.01);
  });
});

describe("the room a task leaves a harness", () => {
  const RULE = { direction: "higher" } as const;
  const room = sidesOf(2, [10, 10.05, 12, 99]);
  const others = [null, 10, 12, 30, 100];
  it("is room on the objective where an external reference beats the side's mean by the floor, while spreadApart measures self-variance separately", () => {
    for (const { measured } of room) {
      for (const against of others) {
        const pair: Paired = {
          task: "t",
          old: [true, true],
          fresh: [true, true],
          objective: { ...RULE, old: measured, fresh: [against, against] },
        };
        const own = measured.filter((one) => one !== null);
        const avg = own.length === 0 ? null : own.reduce((acc, one) => acc + one, 0) / own.length;
        const expected =
          avg !== null && against !== null && objectiveScoreDelta(RULE, against, avg) >= TIE_TOLERANCE;
        expect(informative(pair, "old", new Set())).toBe(expected);
        expect(
          informative({ task: pair.task, old: [true, true], fresh: [true, true] }, "old", new Set()),
        ).toBe(false);
        const selfExpected = own.some((mine) =>
          own.some((other) => objectiveScoreDelta(RULE, other, mine) >= TIE_TOLERANCE),
        );
        expect(spreadApart(pair, "old")).toBe(selfExpected);
      }
    }
    expect(
      spreadApart(
        {
          task: "edge",
          old: [true, true],
          fresh: [true, true],
          objective: {
            direction: "higher",
            scale: "unit",
            old: [0.5, 0.5 + TIE_TOLERANCE],
            fresh: [0.5, 0.5],
          },
        },
        "old",
      ),
    ).toBe(true);
    expect(
      pointsOf({
        task: "stray-invalid",
        old: [false],
        fresh: [true],
        objective: { direction: "higher", old: [100], fresh: [10] },
      }).objective,
    ).toBe(0);
  });

  it("is room where the reference's side meets the sweep floor for the report level or the count is missing, else none where a reference solve was valid, else too hard", () => {
    const triples = [0, 1].flatMap((a) => [0, 1].flatMap((b) => [0, 1].map((c) => [a, b, c])));
    const levels = [undefined, 0, 0.1, 0.02] as const;
    const cases = (["old", "fresh"] as const).flatMap((side) =>
      levels.flatMap((level) =>
        [undefined, 0, 1, 3, 4, 5, 6].flatMap((count) =>
          triples.flatMap((old) => triples.map((fresh) => ({ side, level, count, old, fresh }))),
        ),
      ),
    );
    for (const { side, level, count, old, fresh } of cases) {
      const counts = { [side === "old" ? "fresh" : "old"]: 6, ...keyIfDefined(side, count) };
      const someValid = (side === "old" ? old : fresh).slice(1).some((n) => n > 0);
      const floor = level !== undefined && level > 0 && level < 1 ? minUnanimousTasks(level) : 1;
      const expected =
        count === undefined || count >= floor ? "open" : someValid ? "saturated" : "unsolvable";
      expect(
        headroomStatus({ ...keyIfDefined("level", level), valid: { informative: counts, old, fresh } }, side),
      ).toBe(expected);
    }
  });

  it("is informative where the side was valid in some solves only, valid nowhere on a task with a valid answer on record, or valid everywhere with room", () => {
    const cases = room.flatMap((mine) =>
      sidesOf(2, [12]).flatMap((theirs) =>
        [undefined, 30].flatMap((best) =>
          [false, true].map((onRecord) => ({ mine, theirs, best, onRecord })),
        ),
      ),
    );
    for (const { mine, theirs, best, onRecord } of cases) {
      const pair: Paired = {
        task: "t",
        old: mine.valid,
        fresh: theirs.valid,
        objective: { ...RULE, old: mine.measured, fresh: theirs.measured },
      };
      const count = mine.valid.filter(Boolean).length;
      const theirNums = theirs.measured.filter((one) => one !== null);
      const theirMean =
        theirNums.length === 0 ? null : theirNums.reduce((acc, one) => acc + one, 0) / theirNums.length;
      const observed = [...mine.measured, ...theirs.measured].filter((one): one is number => one !== null);
      const effectiveBest =
        best === undefined ? null : observed.length === 0 ? best : Math.max(best, ...observed);
      const ownNums = mine.measured.filter((one) => one !== null);
      const ownMean =
        ownNums.length === 0 ? null : ownNums.reduce((acc, one) => acc + one, 0) / ownNums.length;
      const hasRoom = [theirMean, effectiveBest].some(
        (other) => other !== null && objectiveScoreDelta(RULE, other, ownMean) >= TIE_TOLERANCE,
      );
      const expected = count === 0 ? onRecord : count < mine.valid.length || hasRoom;
      const bests = new Map(best === undefined ? [] : [["t", best]]);
      expect(informative(pair, "old", new Set(onRecord ? ["t"] : []), bests)).toBe(expected);
    }
  });
});

describe("a comparison's tally", () => {
  it("counts each task by the sign of its score, tests the scores, and refuses a pair with unequal or no solves", () => {
    const sides = sidesOf(2, [1, 5]);
    const pairs = sides.flatMap((old) =>
      sides.map((fresh): Paired => ({
        task: "t",
        old: old.valid,
        fresh: fresh.valid,
        objective: { direction: "higher", old: old.measured, fresh: fresh.measured },
      })),
    );
    const differences = pairs.map(differenceOf);
    const signs = (sign: number) => differences.filter((one) => Math.sign(one) === sign).length;
    expect(scored(pairs)).toEqual({
      wins: signs(1),
      losses: signs(-1),
      ties: signs(0),
      p: wilcoxonP(differences),
      differences,
    });
    expect(testOf([3, -1, 0, 0])).toEqual({ wins: 1, losses: 1, ties: 2, p: wilcoxonP([3, -1, 0, 0]) });
    expect(() => scored([{ task: "t", old: [true, true], fresh: [true] }])).toThrow("task t has 2 solve(s)");
    expect(() => scored([{ task: "t", old: [], fresh: [] }])).toThrow("task t has 0 solve(s)");
  });
});

describe("the draw of a scored set", () => {
  const pool = Array.from({ length: 12 }, (_, at) => `v${String(at)}`);
  it("ranks each version by the seed alone, so a smaller draw is the start of a larger and a new version moves no other", () => {
    for (const seed of ["a", "b", "c"]) {
      const whole = draw(pool, pool.length, seed);
      expect(whole.toSorted()).toEqual(pool.toSorted());
      for (let count = 0; count <= pool.length; count += 1) {
        expect(draw(pool, count, seed)).toEqual(whole.slice(0, count));
      }
      expect(draw([...pool, "v99"], pool.length + 1, seed).filter((one) => one !== "v99")).toEqual(whole);
      expect(draw([...pool, ...pool], 4, seed)).toEqual(whole.slice(0, 4));
    }
    expect(new Set(["a", "b", "c"].map((seed) => draw(pool, 4, seed).join(","))).size).toBe(3);
    expect(() => draw(pool, pool.length + 1, "a")).toThrow(
      "a draw of 13 needs as many task versions; 12 given",
    );
  });
});

describe("a comparison's size, said before it runs", () => {
  const tails = new Map<string, number>();
  const tailOf = (wins: number, losses: number) => {
    const key = `${String(wins)}-${String(losses)}`;
    const known = tails.get(key);
    if (known !== undefined) return known;
    const p = talliedP([
      ...Array.from({ length: wins }, () => 1),
      ...Array.from({ length: losses }, () => -1),
    ]);
    tails.set(key, p);
    return p;
  };
  const SIZE_LEVELS = [0.0001, 0.02, 1 / 32, 0.05, 0.1, 0.2, 0.5];

  it("names, for each count of losses, the fewest wins that read a step within the tasks", () => {
    for (const level of SIZE_LEVELS) {
      for (let tasks = 0; tasks <= 30; tasks += 1) {
        const expected = Array.from({ length: tasks + 1 }, (_, losses) => losses).flatMap((losses) => {
          const wins = Array.from({ length: tasks - losses + 1 }, (_, at) => at).find(
            (at) => tailOf(at, losses) <= level,
          );
          return wins === undefined ? [] : [{ wins, losses }];
        });
        expect(minSignificantTallies(tasks, level)).toEqual(expected);
      }
    }
    expect(minSignificantTallies(24, 0.02).slice(0, 4)).toEqual([
      { wins: 6, losses: 0 },
      { wins: 8, losses: 1 },
      { wins: 10, losses: 2 },
      { wins: 12, losses: 3 },
    ]);
  });

  it("prints the smallest equal-margin steps, or says the comparison cannot read a step", () => {
    for (const level of SIZE_LEVELS) {
      for (let tasks = 0; tasks <= 30; tasks += 3) {
        const lines = sizeLines(tasks, level);
        const steps = minSignificantTallies(tasks, level);
        expect(lines).toHaveLength(1);
        if (steps.length === 0) {
          expect(lines[0]).toContain(
            `significance requires at least ${String(minUnanimousTasks(level))} unanimous wins, so this comparison cannot reach significance`,
          );
          continue;
        }
        const results = steps.slice(0, 3).map(({ wins, losses }) => `${String(wins)}-${String(losses)}`);
        expect(lines[0]).toContain(`${String(tasks)} held-out task${tasks === 1 ? "" : "s"} can be scored`);
        expect(lines[0]).toContain(`significance requires at least ${results.join(", ")}`);
      }
    }
  });

  it("reads a side as valid in every, some or no solve", () => {
    for (const { valid } of sidesOf(3, [1])) {
      const count = valid.filter(Boolean).length;
      expect(validityConsistency(valid)).toBe(count === 3 ? "all" : count === 0 ? "none" : "partial");
    }
  });
});

describe("the protocol's measured constants", () => {
  it("hold the values chosen from measurement, pinned once, since a check derived from them would only restate them", () => {
    expect({ DEFAULT_LEVEL, TIE_TOLERANCE, SIZE, EXAMINE_BATCH, MAX_STALLED_ROUNDS, SCREEN_TASKS }).toEqual({
      DEFAULT_LEVEL: 0.15,
      TIE_TOLERANCE: 0.01,
      SIZE: { tasks: 20, solves: 2 },
      EXAMINE_BATCH: 20,
      MAX_STALLED_ROUNDS: 6,
      SCREEN_TASKS: 10,
    });
    expect(maxStalledRoundsOf([])).toBe(MAX_STALLED_ROUNDS);
    expect(maxStalledRoundsOf([logged("2026-11-21T00:00:00.000Z", "campaign.opened", { patience: 2 })])).toBe(
      2,
    );
  });

  it("scores unit-scale objectives by antisymmetric absolute difference on [0, 1] without a cliff at zero", () => {
    const grid = [0, 0.005, 0.01, 0.25, 0.5, 0.75, 0.99, 1];
    for (const direction of ["higher", "lower"] as const) {
      const rule = { direction, scale: "unit" as const };
      for (const a of grid) {
        for (const b of grid) {
          const got = objectiveScoreDelta(rule, a, b);
          const expected = Math.max(-1, Math.min(1, direction === "lower" ? b - a : a - b));
          expect(got).toBeCloseTo(expected, 12);
          expect(objectiveScoreDelta(rule, b, a)).toBeCloseTo(-got, 12);
        }
      }
    }
    expect(objectiveScoreDelta({ direction: "lower", scale: "unit" }, 0, 0.02)).toBeCloseTo(0.02, 12);
    expect(objectiveScoreDelta({ direction: "higher", scale: "unit" }, 0.85, 0)).toBeCloseTo(0.85, 12);
    expect(
      differenceOf({
        task: "u1",
        old: [true],
        fresh: [true],
        objective: { direction: "higher", scale: "unit", old: [0.85], fresh: [0.855] },
      }),
    ).toBe(0);
    expect(
      differenceOf({
        task: "u2",
        old: [true],
        fresh: [true],
        objective: { direction: "higher", scale: "unit", old: [0.7], fresh: [0.85] },
      }),
    ).toBe(150);
    expect(objectiveRuleIn({ objective: { direction: "higher", scale: "unit" } })).toEqual({
      direction: "higher",
      scale: "unit",
    });
    expect(objectiveRuleIn({ objective: { direction: "higher" } })).toEqual({ direction: "higher" });
    const roundTripped = objectiveRuleIn({ objective: { direction: "higher", scale: "unit" } });
    expect(roundTripped).toEqual({ direction: "higher", scale: "unit" });
    expect(
      differenceOf({
        task: "u-zero",
        old: [true],
        fresh: [true],
        objective: { ...(roundTripped ?? { direction: "higher" }), old: [0], fresh: [0.02] },
      }),
    ).toBe(20);
    expect(
      differenceOf({
        task: "r-zero",
        old: [true],
        fresh: [true],
        objective: { direction: "higher", old: [0], fresh: [0.02] },
      }),
    ).toBe(1000);
  });

  it("pins codeHeadroom unit ceiling, poolOf awaitingReview/feasible/bestScores", () => {
    const unitPair: Paired = {
      task: "t1",
      old: [true],
      fresh: [true],
      objective: { direction: "higher", scale: "unit", old: [0.6], fresh: [0.7] },
    };
    expect(remainingCodeHeadroom(unitPair, "old", undefined)).toEqual({ mean: 0.6, headroom: 0.1 });
    expect(
      remainingCodeHeadroom(
        { ...unitPair, objective: { direction: "higher", scale: "unit", old: [0.6], fresh: [0.6] } },
        "old",
        undefined,
      ),
    ).toEqual({ mean: 0.6, headroom: 0 });
    expect(
      remainingCodeHeadroom(
        { ...unitPair, objective: { direction: "higher", old: [6], fresh: [8] } },
        "old",
        undefined,
      ),
    ).toEqual({ mean: 6, headroom: 0.25 });
    const tbJudge = { weights: { code: 1, judge: 0, tieBreak: true as const }, votes: [] };
    expect(isReferenceSaturated({ ...unitPair, judged: tbJudge }, 0.7)).toBe(false);
    expect(
      isReferenceSaturated(
        {
          ...unitPair,
          objective: { direction: "higher", scale: "unit", old: [0.7], fresh: [0.7] },
          judged: tbJudge,
        },
        0.7,
      ),
    ).toBe(true);

    const ev = (kind: LogEvent["kind"], data: LogEvent["data"]): LogEvent => ({
      at: "2026-10-01T00:00:00.000Z",
      kind,
      data,
    });
    const setting = settingId(conditionOf("v1", "h0"));
    const condEv = (task: string, harness: string): [string, LogEvent] => {
      const c = conditionOf(task, harness);
      const id = hashJsonValue(c);
      return [id, ev("condition.recorded", { id, condition: requireJsonValue(c) })];
    };
    const solved = (
      id: string,
      session: string,
      task: string,
      condition: string,
      ending: LogEvent["data"],
    ) => [
      ev("solve.started", { solve: id, comparison: session, task, condition }),
      ev("solve.finished", { solve: id, ending }),
    ];
    const reported = (session: string, versions: string[], aside: string[] = []) =>
      ev("comparison.reported", {
        session,
        old: "h0",
        fresh: "h1",
        setting,
        solves: 1,
        versions,
        aside,
        scored: { wins: 0, losses: 0, ties: versions.length, p: 1 },
      });

    const [[c0, c0Ev], [c1, c1Ev]] = [condEv("v1", "h0"), condEv("v1", "h1")];
    const base: LogEvent[] = [
      ev("campaign.opened", { starter: "h0" }),
      c0Ev,
      c1Ev,
      ...["v1", "v2", "v3"].flatMap((version, i) => [
        ev("task.proposed", { version }),
        ev("task.gate", { version, gate: 1, outcome: "passed", reference: { valid: i === 2 ? 1 : 0 } }),
        ev("task.state", { version, state: "held" }),
      ]),
      ev("task.feasible", {
        version: "v1",
        objective: { measure: 10, direction: "lower", scores: { q: 0.8 } },
      }),
      ev("task.feasible", { version: "v1", objective: { measure: 10, direction: "lower" } }),
      ev("comparison.started", { session: "g-1", old: "h0", fresh: "h1" }),
      ...solved("s1", "g-1", "v1", c0, { outcome: "fail", kind: "rejected" }),
      reported("g-1", [], ["v1"]),
    ];
    const p1 = poolOf(base);
    expect([
      p1.feasible.has("v1"),
      p1.feasible.has("v2"),
      p1.feasible.has("v3"),
      p1.bestScores.get("v1"),
      p1.awaitingReview,
    ]).toEqual([true, false, true, { q: 0.8 }, ["v1"]]);
    expect(poolOf([...base, ev("task.state", { version: "v1", state: "held" })]).awaitingReview).toEqual([]);
    expect(
      poolOf([
        ...base,
        ev("comparison.started", { session: "g-2", old: "h0", fresh: "h1" }),
        ...solved("s2", "g-2", "v1", c0, { outcome: "pass" }),
        ...solved("s3", "g-2", "v1", c1, { outcome: "pass" }),
        reported("g-2", ["v1"]),
      ]).awaitingReview,
    ).toEqual([]);
    const passedOnce = (passes: LogEvent["data"]) => {
      const { data, ...rest } = reported("g-3", ["v2"]);
      const [id, recorded] = condEv("v2", "h0");
      const pool = poolOf([
        ...base,
        recorded,
        ev("comparison.started", { session: "g-3", old: "h0", fresh: "h1" }),
        ...solved("s4", "g-3", "v2", id, { outcome: "pass" }),
        { ...rest, data: { ...data, settled: { labels: {}, passes } } },
      ]);
      return [pool.feasible.has("v2"), pool.referenceFeasible.has("v2")];
    };
    expect([passedOnce({}), passedOnce({ s4: "wrong" })]).toEqual([
      [true, true],
      [false, false],
    ]);
  });

  it("rounds unit objective deltas symmetrically so identical arms score zero in every order and permutation", () => {
    const boundaries = [
      0,
      0.5e-9,
      1.5e-9,
      TIE_TOLERANCE - 0.5e-9,
      TIE_TOLERANCE,
      TIE_TOLERANCE + 0.5e-9,
      0.25,
      0.5,
      1,
    ];
    for (const direction of ["higher", "lower"] as const) {
      const rule = { direction, scale: "unit" as const };
      for (const a of boundaries) {
        expect(Object.is(objectiveScoreDelta(rule, a, a), 0)).toBe(true);
        for (const b of boundaries) {
          expect(objectiveScoreDelta(rule, a, b)).toBe(-objectiveScoreDelta(rule, b, a) || 0);
        }
      }
    }
    expect(objectiveScoreDelta({ direction: "higher" }, 1, 1 - 3e-13)).toBe(0);
    const edge = [0, 0.0099999995] as const;
    const perms = [edge, [edge[1], edge[0]] as const];
    const equalPairs: Paired[] = [];
    for (const direction of ["higher", "lower"] as const) {
      for (const oldScores of perms) {
        for (const freshScores of perms) {
          const pair: Paired = {
            task: "sym",
            old: [true, true],
            fresh: [true, true],
            objective: { direction, scale: "unit", old: [...oldScores], fresh: [...freshScores] },
          };
          expect(Object.is(differenceOf(pair), 0)).toBe(true);
          if (direction === "higher" && equalPairs.length < 6) equalPairs.push(pair);
        }
      }
    }
    const twenty: Paired[] = [
      ...Array.from({ length: 6 }, (_, i) => ({
        task: `t-${String(i)}`,
        old: [true, true],
        fresh: [true, true],
        objective: { direction: "higher" as const, scale: "unit" as const, old: [...edge], fresh: [...edge] },
      })),
      ...Array.from({ length: 14 }, (_, i) => ({
        task: `tie-${String(i)}`,
        old: [true, true],
        fresh: [true, true],
        objective: {
          direction: "higher" as const,
          scale: "unit" as const,
          old: [0.5, 0.5],
          fresh: [0.5, 0.5],
        },
      })),
    ];
    const tested = scored(twenty);
    expect([tested.wins, tested.losses, tested.p, isSignificant(tested.differences, 0.02)]).toEqual([
      0,
      0,
      1,
      false,
    ]);
  });

  it("vetoes a step where two more tasks were lost than won and the losses weigh more", () => {
    const byValidity = (by: number): Paired => ({
      task: "v",
      old: [0, 1, 2].map((at) => at < -by),
      fresh: [0, 1, 2].map((at) => at < by),
    });
    const byCode = (by: number, apart = 0): Paired => ({
      task: "c",
      old: [true, true],
      fresh: [true, true],
      objective: {
        direction: "higher",
        scale: "unit",
        old: [0.5, 0.5],
        fresh: [0.5 + by / 10 - apart, 0.5 + by / 10 + apart],
      },
    });
    for (const of of [byValidity, byCode]) {
      for (const [moves, vetoed] of [
        [[-1], false],
        [[1, -2], false],
        [[-1, -1], true],
        [[-1, -1, 0], true],
        [[-1, -1, 2], false],
        [[-1, -1, -1, 2], true],
        [[-1, -1, -1, 3], false],
      ] as const) {
        expect([of.name, moves, hasMaterialRegression(moves.map((by) => of(by)))]).toEqual([
          of.name,
          moves,
          vetoed,
        ]);
      }
    }
    expect(hasMaterialRegression([-1, -1].map((by) => byCode(by, 0.2)))).toBe(false);
  });

  it("keeps pre-registered sign vs wilcoxon invariant when an identical margin comes from code instead of Judge, and enforces unified step/veto semantics", () => {
    const pair = (delta: number, kind: "judge" | "code", i: number): Paired => ({
      task: String(i),
      old: [true, true],
      fresh: [true, true],
      objective: {
        direction: "higher",
        scale: "unit",
        old: [0.5, 0.5],
        fresh: kind === "judge" ? [0.5, 0.5] : [0.5 + delta / 1000, 0.5 + delta / 1000],
      },
      judged: {
        weights: { code: 1, judge: 1, tieBreak: true },
        votes:
          kind === "judge"
            ? [Math.sign(delta), Math.abs(delta) === 50 ? Math.sign(delta) : 0].map((v, k) => ({
                old: k,
                fresh: k,
                judge: v,
                holistic: v,
              }))
            : [],
      },
    });
    const scores = [
      ...Array<number>(10).fill(25),
      ...Array<number>(4).fill(-50),
      ...Array<number>(6).fill(0),
    ];
    const judgeFirst = scores.map((s, i) => pair(s, "judge", i));
    const codeFirst = scores.map((s, i) => pair(s, i === 0 ? "code" : "judge", i));
    const [firstJudge] = judgeFirst;
    const [firstCode] = codeFirst;
    expect([firstJudge && decidedBy(firstJudge), firstCode && decidedBy(firstCode)]).toEqual([
      "judge",
      "code",
    ]);
    for (const list of [judgeFirst, codeFirst]) {
      const sign = scored(list, "sign");
      const wilx = scored(list, "wilcoxon");
      expect(sign.differences).toEqual(scores);
      expect(sign.p).toBeCloseTo(0.08978271484375, 12);
      expect(wilx.p).toBeCloseTo(0.424560546875, 12);
      expect(isStepResult(sign.differences, 0.05, "sign")).toBe(false);
      expect(isStepResult(sign.differences, 0.1, "sign")).toBe(true);
      expect(isStepResult(sign.differences, 0.1, "sign", true)).toBe(false);
      expect(isStepResult(wilx.differences, DEFAULT_LEVEL, "wilcoxon")).toBe(false);
    }
    const tenThree = [
      ...Array<number>(10).fill(50),
      ...Array<number>(3).fill(-50),
      ...Array<number>(7).fill(0),
    ];
    expect(isStepResult(tenThree, DEFAULT_LEVEL, "sign")).toBe(true);
    expect(isStepResult(tenThree, DEFAULT_LEVEL, "sign", true)).toBe(false);
    const tally = (wins: number, losses: number) => [
      ...Array<number>(wins).fill(50),
      ...Array<number>(losses).fill(-50),
      ...Array<number>(20 - wins - losses).fill(0),
    ];
    expect(
      [tally(9, 4), tally(8, 4), tally(3, 0), tally(2, 0)].map((one) =>
        isStepResult(one, DEFAULT_LEVEL, "sign"),
      ),
    ).toEqual([true, false, true, false]);
    const vetoedAa = [
      ...Array<number>(10).fill(50),
      ...Array<number>(2).fill(-1000),
      ...Array<number>(8).fill(0),
    ];
    expect(isSignificant(vetoedAa, DEFAULT_LEVEL, "sign")).toBe(true);
    expect(isStepResult(vetoedAa, DEFAULT_LEVEL, "sign", true)).toBe(false);
    expect(isStepResult([0, 0, 0, 0, 0], DEFAULT_LEVEL, "wilcoxon", false, true)).toBe(true);
    expect(isStepResult([0, 0, 0, 0, 0], DEFAULT_LEVEL, "wilcoxon", true, true)).toBe(false);
  });

  it("enforces costOf antisymmetry, scale invariance, margin veto, S1 thrift guards, and multi-step ancestor drift caps", () => {
    const pricedPair = (
      at: number,
      oldBill: number | null,
      freshBill: number | null,
      oldValid = [true, true],
      freshValid = [true, true],
    ): Paired => ({
      task: `t-${String(at)}`,
      old: oldValid,
      fresh: freshValid,
      used: {
        old: [{ billed: oldBill }, { billed: oldBill }],
        fresh: [{ billed: freshBill }, { billed: freshBill }],
      },
    });
    const base = Array.from({ length: 16 }, (_, i) => pricedPair(i, 1 + (i % 4) * 0.25, 0.7 + (i % 3) * 0.2));
    const swapped = base.map((p): Paired => ({
      ...p,
      old: p.fresh,
      fresh: p.old,
      ...keyIfDefined("used", p.used === undefined ? undefined : { old: p.used.fresh, fresh: p.used.old }),
    }));
    const [cBase, cSwap] = [costOf(base), costOf(swapped)];
    expect(cBase).not.toBeNull();
    expect(cSwap).not.toBeNull();
    expect((cBase?.ratio ?? 0) * (cSwap?.ratio ?? 0)).toBeCloseTo(1, 12);
    expect(cSwap?.gaps).toEqual(cBase?.gaps.map((g) => (g === 0 ? 0 : -g)));
    for (const scale of [0.01, 3.7, 1000]) {
      const scaled = costOf(
        base.map((p) => ({
          ...p,
          used: {
            old: (p.used?.old ?? []).map(({ billed }) => ({
              billed: billed === null ? null : billed * scale,
            })),
            fresh: (p.used?.fresh ?? []).map(({ billed }) => ({
              billed: billed === null ? null : billed * scale,
            })),
          },
        })),
      );
      expect(scaled?.ratio).toBeCloseTo(cBase?.ratio ?? 0, 12);
      for (const [i, gap] of (scaled?.gaps ?? []).entries()) {
        expect(gap).toBeCloseTo(cBase?.gaps[i] ?? 0, 12);
      }
    }
    const missing = base.map((p, i) => (i === 0 ? pricedPair(i, 1, null) : p));
    const zeroed = base.map((p, i) => (i === 0 ? pricedPair(i, 0, 1) : p));
    expect([costOf(missing), costOf(zeroed)]).toEqual([null, null]);
    expect([isDearer(costOf(missing)), isCheaper(costOf(missing))]).toEqual([false, false]);

    const noisyWin = Array.from({ length: 20 }, (_, i) => pricedPair(i, 1, i < 10 ? 0.95 : 1.052));
    const noisyCost = costOf(noisyWin);
    expect(noisyCost?.ratio ?? 0).toBeGreaterThan(1);
    expect(isDearer(noisyCost, true)).toBe(false);
    expect(isDearer(noisyCost, false)).toBe(true);
    const modestCost = costOf(Array.from({ length: 20 }, (_, i) => pricedPair(i, 1, 1.15)));
    expect(isDearer(modestCost, true)).toBe(false);
    expect(isDearer(modestCost, false)).toBe(true);
    const dearCost = costOf(Array.from({ length: 20 }, (_, i) => pricedPair(i, 1, 1.25)));
    expect(isDearer(dearCost, true)).toBe(true);
    const outlierDearCost = costOf(Array.from({ length: 20 }, (_, i) => pricedPair(i, 1, i === 0 ? 7 : 1)));
    expect(outlierDearCost?.ratio ?? 0).toBeGreaterThan(1.25);
    expect(isDearer(outlierDearCost, true)).toBe(false);

    const cheap = Array.from({ length: 15 }, (_, i) => pricedPair(i, 1, 0.75));
    const flat = Array<number>(15).fill(0);
    expect(isThrifty(cheap, flat, DEFAULT_LEVEL, "wilcoxon")).toBe(true);
    expect(isThrifty(cheap.slice(0, 14), flat.slice(0, 14), DEFAULT_LEVEL, "wilcoxon")).toBe(false);
    const fewerValid = cheap.map((p, i) =>
      i === 0 ? pricedPair(i, 1, 0.75, [true, true], [true, false]) : p,
    );
    expect(isThrifty(fewerValid, flat, DEFAULT_LEVEL, "wilcoxon")).toBe(false);
    expect(isThrifty(cheap, Array<number>(15).fill(-21), DEFAULT_LEVEL, "wilcoxon")).toBe(false);
    expect(
      isThrifty(cheap, [-10, -10, -10, -10, ...Array<number>(11).fill(0)], DEFAULT_LEVEL, "wilcoxon"),
    ).toBe(false);
    const samePriceMoreValid = Array.from({ length: 20 }, (_, i) =>
      pricedPair(i, 1, 1, [i < 13], [i < 10 || i >= 13]),
    );
    const samePriceCost = costOf(samePriceMoreValid);
    expect(samePriceCost?.ratio ?? 1).toBeLessThan(0.8);
    expect(samePriceCost?.rawRatio ?? 0).toBeCloseTo(1, 12);
    expect(isCheaper(samePriceCost)).toBe(false);
    expect(
      isThrifty(samePriceMoreValid, samePriceMoreValid.map(differenceOf), DEFAULT_LEVEL, "wilcoxon"),
    ).toBe(false);
    const allFailCheap = Array.from({ length: 15 }, (_, i) => pricedPair(i, 1, 0.7, [false], [false]));
    expect(isThrifty(allFailCheap, flat, DEFAULT_LEVEL, "wilcoxon")).toBe(false);
    const tieScale = (scale: number) => [
      ...Array.from({ length: 6 }, (_, i) => pricedPair(i, 4 * scale, 2 * scale)),
      pricedPair(6, 4 * scale, 8 * scale),
      ...Array.from({ length: 8 }, (_, i) => pricedPair(7 + i, scale, scale)),
    ];
    expect(isCheaper(costOf(tieScale(1)))).toBe(false);
    expect(isCheaper(costOf(tieScale(2)))).toBe(false);
    const flippedCheap = [
      ...Array.from({ length: 10 }, (_, i) => pricedPair(i, 1, 1)),
      ...Array.from({ length: 5 }, (_, i) => pricedPair(10 + i, 0.25, 1)),
    ];
    expect(isThriftAble(flippedCheap, costOf(flippedCheap))).toBe(true);
    expect(isThrifty(flippedCheap, flat, DEFAULT_LEVEL, "wilcoxon")).toBe(false);

    const at = "2026-12-27T00:00:00.000Z";
    const stepLog: LogEvent[] = [];
    const pushPromo = (session: string, old: string, fresh: string, diffs: readonly number[]) => {
      stepLog.push(
        logged(at, "comparison.reported", {
          session,
          old,
          fresh,
          reading: "step",
          scored: { differences: [...diffs], thrifty: true },
        }),
        logged(at, "harness.promoted", { harness: fresh, from: old }),
      );
    };
    expect(thriftLossBudget(stepLog)).toBe(THRIFT.loss);
    pushPromo("g-1", "h0", "h1", Array<number>(15).fill(80));
    expect(thriftLossBudget(stepLog)).toBe(THRIFT.loss);
    for (const [stepIdx, drop] of [
      [2, -20],
      [3, -20],
      [4, -20],
      [5, -20],
    ] as const) {
      const budget = thriftLossBudget(stepLog);
      const allowed = isThrifty(cheap, Array<number>(15).fill(drop), DEFAULT_LEVEL, "wilcoxon", {
        maxLoss: budget,
      });
      if (stepIdx === 2) {
        expect(budget).toBe(20);
        expect(allowed).toBe(false);
      }
    }
    const mildLoss = [-15, ...Array<number>(14).fill(-15)];
    pushPromo("g-2", "h1", "h2", mildLoss);
    expect(thriftLossBudget(stepLog)).toBe(5);
    expect(
      isThrifty(cheap, [0, -10, ...Array<number>(13).fill(-6)], DEFAULT_LEVEL, "wilcoxon", {
        maxLoss: thriftLossBudget(stepLog),
      }),
    ).toBe(false);
    pushPromo("g-3", "h2", "h3", [-5, ...Array<number>(14).fill(-5)]);
    expect(thriftLossBudget(stepLog)).toBe(0);
    pushPromo("g-3b", "h3", "h3b", [-10, ...Array<number>(14).fill(-10)]);
    expect(thriftLossBudget(stepLog)).toBe(-10);
    expect(isThrifty(cheap, flat, DEFAULT_LEVEL, "wilcoxon", { maxLoss: thriftLossBudget(stepLog) })).toBe(
      false,
    );
    pushPromo("g-4", "h3b", "h4", Array<number>(15).fill(35));
    expect(thriftLossBudget(stepLog)).toBe(THRIFT.loss);
    stepLog.push(logged(at, "harness.reverted", { harness: "h2", from: "h4" }));
    expect(thriftLossBudget(stepLog)).toBe(5);
  });
});
