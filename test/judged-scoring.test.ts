import { describe, expect, it } from "bun:test";
import {
  informative,
  isReferenceSaturated,
  JUDGE_STEP,
  judgedGain,
  judgedPairs,
  judgeIn,
  needsTieBreak,
  pointsOf,
  TIE_BREAK_STEP,
} from "../src/kernel/compare.ts";
import type { JudgeWeights, Paired } from "../src/kernel/compare.ts";

const MIRRORED = [-1, -0.5, 0, 0.5, 1];
const CODE = [-1, -0.2, -0.05, 0, 0.05, 0.2, 1];
const WEIGHTS: JudgeWeights[] = [
  { code: 0, judge: 1 },
  { code: 1, judge: 1 },
  { code: 3, judge: 1 },
  { code: 1, judge: 4 },
];
type Vote = NonNullable<Paired["judged"]>["votes"][number];
const vote = (judge: number, holistic: number): Vote => ({ fresh: 0, old: 0, judge, holistic });

describe("the judged composite gain", () => {
  it("is bounded, odd, and non-decreasing in code, judge and holistic over every mirrored vote and weight mix", () => {
    const cases = WEIGHTS.flatMap((weights) =>
      (weights.code === 0 ? [0] : CODE).flatMap((code) =>
        MIRRORED.flatMap((judge) => MIRRORED.map((holistic) => ({ weights, code, judge, holistic }))),
      ),
    );
    const up = (value: number) => Math.min(1, value + 0.5);
    for (const { weights, code, judge, holistic } of cases) {
      const gain = judgedGain(weights, code, vote(judge, holistic));
      expect(Math.abs(gain)).toBeLessThanOrEqual(1);
      expect(judgedGain(weights, -code, vote(-judge, -holistic))).toBeCloseTo(-gain, 12);
      expect(judgedGain(weights, code, vote(up(judge), holistic))).toBeGreaterThanOrEqual(gain);
      expect(judgedGain(weights, code, vote(judge, up(holistic)))).toBeGreaterThanOrEqual(gain);
      const coded = weights.code === 0 ? gain + 1 : judgedGain(weights, code + 0.01, vote(judge, holistic));
      expect(coded).toBeGreaterThan(gain);
    }
    expect(cases).toHaveLength(25 + 3 * 7 * 25);
  });

  it("requires unanimous swapped votes on judged-only exams and keeps mixed historical weights scaled by JUDGE_STEP", () => {
    const single = 0.5 / 4;
    expect(judgedGain({ code: 1, judge: 1 }, 0, vote(single, 0))).toBeCloseTo((JUDGE_STEP * single) / 4, 12);
    expect(judgedGain({ code: 0, judge: 1 }, 0, vote(single, 0))).toBe(0);
    expect(judgedGain({ code: 0, judge: 1 }, 0, vote(0.5, 0.5))).toBe(0);
    expect(judgedGain({ code: 0, judge: 1 }, 0, vote(1, 1))).toBe(1);
    expect(judgedGain({ code: 0, judge: 1 }, 0, vote(-1, -1))).toBe(-1);
    expect(judgedGain({ code: 1, judge: 1 }, 0.25, vote(0, 0))).toBeCloseTo(0.25 / 2, 12);
  });
});

describe("valid-only judged pairing", () => {
  const ids = (side: string, count: number) =>
    Array.from({ length: count }, (_, at) => `${side}${String(at)}`);
  it("pairs min(valid) disjoint valid solves, whatever order the solves finished in", () => {
    let cases = 0;
    for (let mask = 0; mask < 1 << 6; mask += 1) {
      const fresh = [0, 1, 2].map((bit) => (mask & (1 << bit)) !== 0);
      const old = [3, 4, 5].map((bit) => (mask & (1 << bit)) !== 0);
      const solves = { fresh: ids("f", 3), old: ids("o", 3) };
      const pairs = judgedPairs("c-1:t-1", solves, { fresh, old });
      expect(pairs).toHaveLength(Math.min(fresh.filter(Boolean).length, old.filter(Boolean).length));
      expect(new Set(pairs.map(([f]) => f)).size).toBe(pairs.length);
      expect(new Set(pairs.map(([, o]) => o)).size).toBe(pairs.length);
      expect(pairs.every(([f, o]) => fresh[f] === true && old[o] === true)).toBe(true);
      const named = (list: [number, number][], given: typeof solves) =>
        list.map(([f, o]) => `${given.fresh[f] ?? ""}/${given.old[o] ?? ""}`).toSorted();
      const flipped = { fresh: solves.fresh.toReversed(), old: solves.old.toReversed() };
      const again = judgedPairs("c-1:t-1", flipped, { fresh: fresh.toReversed(), old: old.toReversed() });
      expect(named(again, flipped)).toEqual(named(pairs, solves));
      cases += 1;
    }
    expect(cases).toBe(64);
  });
});

describe("judged points", () => {
  const equalPartial: Paired = {
    task: "t-1",
    fresh: [true, true, false],
    old: [true, true, false],
    objective: { direction: "higher", scale: "unit", fresh: [0.6, 0.5, null], old: [0.4, 0.4, null] },
  };
  const unequalValid: Paired = {
    task: "t-1u",
    fresh: [true, true],
    old: [true, false],
    objective: { direction: "higher", scale: "unit", fresh: [0.6, 0.5], old: [0.4, null] },
  };
  it("reads equal-validity pairs as before without votes, scales judged gains to valid pairs, and zeroes objective on unequal validity", () => {
    const legacy = pointsOf(equalPartial);
    expect(pointsOf({ ...equalPartial, judged: { weights: { code: 1, judge: 1 }, votes: [] } })).toEqual(
      legacy,
    );
    const votes = [{ fresh: 1, old: 0, judge: 1, holistic: 0.5 }];
    const judged = pointsOf({ ...equalPartial, judged: { weights: { code: 1, judge: 1 }, votes } });
    expect(judged.validity).toBe(0);
    const gain = judgedGain({ code: 1, judge: 1 }, 0.1, votes[0] ?? vote(0, 0));
    expect(judged.objective).toBeCloseTo(gain * 4 * (1000 / 9), 9);
    const unequal = pointsOf({ ...unequalValid, judged: { weights: { code: 1, judge: 1 }, votes } });
    expect(unequal).toEqual({ validity: 500, objective: 0 });
  });

  it("floors both code and judged gains at GAP_FLOOR so micro-noise scores zero while real gains count", () => {
    const tied: Paired = {
      task: "t-2",
      fresh: [true],
      old: [true],
      objective: { direction: "higher", scale: "unit", fresh: [0.505], old: [0.5] },
    };
    const micro = { fresh: 0, old: 0, judge: 0.5 / 4, holistic: 0 };
    const unanimous = { fresh: 0, old: 0, judge: 1, holistic: 1 };
    for (const weights of [...WEIGHTS, { code: 9, judge: 1 }]) {
      const scoredAt = (votes: Vote[]) => pointsOf({ ...tied, judged: { weights, votes } }).objective;
      expect(scoredAt([micro])).toBe(0);
      expect(scoredAt([vote(0, 0)])).toBe(0);
      const big = judgedGain(weights, 0, unanimous);
      expect(scoredAt([unanimous])).toBeCloseTo(big >= 0.01 ? big * 1000 : 0, 9);
    }
  });

  it("parses judge weights only when both code and judge are numbers, keeping numeric step", () => {
    expect(judgeIn({ judge: { weights: { code: 1 } } })).toBeUndefined();
    expect(judgeIn({ judge: { weights: { judge: 1 } } })).toBeUndefined();
    expect(judgeIn({ judge: { weights: { code: 1, judge: 2, step: "bad" } } })).toEqual({
      code: 1,
      judge: 2,
    });
    expect(judgeIn({ judge: { weights: { code: 1, judge: 2, step: 0.4 } } })).toEqual({
      code: 1,
      judge: 2,
      step: 0.4,
    });
  });

  it("scopes judgedOpen strictly to pure-prose pairs while closing saturated code-objective pairs", () => {
    const pureProse: Paired = {
      task: "t-prose",
      fresh: [true],
      old: [true],
    };
    const tied = { ...pureProse, judged: { weights: { code: 0, judge: 1 }, votes: [vote(0, 0)] } };
    const missingVote = { ...pureProse, judged: { weights: { code: 0, judge: 1 }, votes: [] } };
    const split = { ...pureProse, judged: { weights: { code: 0, judge: 1 }, votes: [vote(0.5, 0)] } };
    const holisticSplit = { ...pureProse, judged: { weights: { code: 0, judge: 1 }, votes: [vote(0, -1)] } };
    const unanimous = { ...pureProse, judged: { weights: { code: 0, judge: 1 }, votes: [vote(1, 1)] } };
    const cancelling = {
      ...pureProse,
      fresh: [true, true],
      old: [true, true],
      judged: { weights: { code: 0, judge: 1 }, votes: [vote(1, 1), vote(-1, -1)] },
    };
    expect(informative(tied, "old", new Set())).toBe(false);
    expect(informative(missingVote, "old", new Set())).toBe(true);
    expect(informative(split, "old", new Set())).toBe(false);
    expect(informative(holisticSplit, "old", new Set())).toBe(false);
    expect(informative(unanimous, "old", new Set())).toBe(true);
    expect(informative(cancelling, "old", new Set())).toBe(false);

    const saturatedCode: Paired = {
      task: "t-code",
      fresh: [true],
      old: [true],
      objective: { direction: "higher", scale: "unit", fresh: [0.8], old: [0.8] },
      judged: { weights: { code: 1, judge: 1 }, votes: [vote(1, 1)] },
    };
    expect(informative(saturatedCode, "old", new Set(), new Map([["t-code", 0.8]]))).toBe(false);

    const tb: JudgeWeights = { code: 1, judge: 1, tieBreak: true };
    const tbPair = (
      fresh: boolean[],
      old: boolean[],
      f: (number | null)[],
      o: (number | null)[],
      votes: Vote[] = [],
    ): Paired => ({
      task: "t-tb",
      fresh,
      old,
      objective: { direction: "higher", scale: "unit", fresh: f, old: o },
      judged: { weights: tb, votes },
    });
    expect(needsTieBreak(saturatedCode)).toBe(false);
    expect(needsTieBreak(tbPair([false], [false], [null], [null]))).toBe(false);
    expect(needsTieBreak(tbPair([true], [false], [0.8], [null]))).toBe(false);
    expect(needsTieBreak(tbPair([true, true], [true, false], [0.8, 0.8], [0.8, null]))).toBe(false);
    expect(needsTieBreak(tbPair([true], [true], [0.8], [0.5]))).toBe(false);
    expect(needsTieBreak(tbPair([true], [true], [0.8], [0.8]))).toBe(true);
    expect(judgedGain(tb, 0.2, vote(-1, -1))).toBe(0.2);
    expect(judgedGain(tb, 0, vote(-1, -1))).toBe(-TIE_BREAK_STEP);
    expect(
      informative(tbPair([true], [true], [0.8], [0.8], []), "old", new Set(), new Map([["t-tb", 0.8]])),
    ).toBe(false);
    expect(
      informative(
        tbPair([true], [true], [0.8], [0.8], [vote(0, 0)]),
        "old",
        new Set(),
        new Map([["t-tb", 0.8]]),
      ),
    ).toBe(false);
    expect(
      informative(
        tbPair([true], [true], [0.8], [0.8], [vote(1, 1)]),
        "old",
        new Set(),
        new Map([["t-tb", 0.8]]),
      ),
    ).toBe(true);
    expect(isReferenceSaturated(tbPair([true], [true], [0.8], [0.8], []), 0.8)).toBe(true);
    expect(isReferenceSaturated(tbPair([true], [true], [0.8], [0.8], [vote(1, 1)]), 0.8)).toBe(true);
    expect(
      informative(
        tbPair([true, true], [true, true], [0.9, 0.9], [0.8, 0.9], []),
        "old",
        new Set(),
        new Map([["t-tb", 0.7]]),
      ),
    ).toBe(true);
    expect(isReferenceSaturated(tbPair([true, true], [true, true], [0.9, 0.9], [0.8, 0.9], []), 0.7)).toBe(
      false,
    );
  });
});
