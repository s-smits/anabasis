import { describe, expect, it } from "bun:test";
import {
  decidedBy,
  differenceOf,
  hasMaterialRegression,
  MARKED,
  type Paired,
} from "../src/kernel/compare.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import {
  deliverablesFault,
  DELIVERY_CHECK_ID,
  DELIVERY_CHECK_PY,
  isHostDeliveryCheck,
  POINTS,
  pointsFault,
  rubricPoints,
  shareMet,
  withoutPoints,
} from "../src/kernel/points.ts";
import { marksOf } from "../src/kernel/solves.ts";
import type { JsonObject, JsonValue } from "../src/meta/json-shape.ts";

const pointAt = (at: number, more: JsonObject = {}): JsonObject => ({
  point: `Point ${String(at)}`,
  shown: "The memo says so.",
  source: "ledger.csv",
  weight: 1,
  ...more,
});
const hiddenOf = (count: number, first: JsonObject = {}): JsonValue => ({
  span: 12,
  points: Array.from({ length: count }, (_, at) => pointAt(at, at === 0 ? first : {})),
});

describe("the points of a task", () => {
  it("are refused unless every one can be marked", () => {
    const long = "x".repeat(POINTS.characters + 1);
    for (const [hidden, fault] of [
      [hiddenOf(POINTS.least), null],
      [hiddenOf(POINTS.most, { weight: 2 }), null],
      [null, "holds 0 points"],
      [hiddenOf(POINTS.least - 1), "holds 2 points"],
      [hiddenOf(POINTS.most + 1), "holds 13 points"],
      [hiddenOf(6, { weight: 3 }), "every entry"],
      [hiddenOf(6, { source: " " }), "every entry"],
      [hiddenOf(6, { shown: long }), "at most 400"],
      [hiddenOf(6, { point: " point 1" }), "names one point twice"],
    ] as const) {
      const found = pointsFault(hidden);
      if (fault === null) expect(found).toBeNull();
      else expect(found).toContain(fault);
    }
    for (const [hidden, fault] of [
      [{ deliverables: ["report.md", "tables/model.xlsx"] }, null],
      [{}, "at least one required relative file path"],
      [{ deliverables: [] }, "at least one required relative file path"],
      [{ deliverables: [1] }, "as strings"],
      [{ deliverables: ["/etc/passwd"] }, "invalid relative path"],
      [{ deliverables: ["../escape.md"] }, "invalid relative path"],
      [{ deliverables: ["./report.csv"] }, "invalid relative path"],
      [{ deliverables: ["dir\\file.csv"] }, "invalid relative path"],
      [{ deliverables: ["report.md", "report.md"] }, "lists report.md twice"],
    ] as const) {
      const found = deliverablesFault(hidden);
      if (fault === null) expect(found).toBeNull();
      else expect(found).toContain(fault);
    }
    expect(DELIVERY_CHECK_ID).toBe("check-deliverables");
    expect(isHostDeliveryCheck(DELIVERY_CHECK_PY)).toBe(true);
    expect(isHostDeliveryCheck("CHECKS = {}\n")).toBe(false);
  });

  it("weigh a decisive miss double and stay out of what the scorer reads", () => {
    const hidden = hiddenOf(6, { weight: 2 });
    const points = rubricPoints(hidden);
    expect(shareMet(points, new Set([1, 2, 3, 4, 5, 6]))).toBe(1);
    expect(shareMet(points, new Set([2, 3, 4, 5, 6]))).toBeCloseTo(5 / 7, 12);
    expect(shareMet(points, new Set([1, 2, 3, 4, 5]))).toBeCloseTo(6 / 7, 12);
    expect(shareMet(points, new Set())).toBe(0);
    expect(withoutPoints(hidden)).toEqual({ span: 12 });
    expect(withoutPoints({ span: 12 })).toEqual({ span: 12 });
    expect(withoutPoints([1])).toEqual([1]);
  });

  it("are read once per solve, the latest marks standing and an unfinished reading ignored", () => {
    const marked = (solve: string, share: number | null): LogEvent => ({
      at: "2026-12-24T00:00:00.000Z",
      kind: "referee.marks",
      data: { solve, share, marks: [] },
    });
    const read = marksOf([marked("s-1", 0.5), marked("s-2", null), marked("s-1", 0.75)]);
    expect([...read].map(([solve, { share }]) => [solve, share])).toEqual([["s-1", 0.75]]);
  });
});

describe("a marked pair", () => {
  const total = (code: number | null, share: number) => (code === null ? share : (code + share) / 2);
  const pairOf = (
    code: readonly [number, number] | null,
    shares: readonly [number, number],
    valid: readonly [boolean, boolean] = [true, true],
  ): Paired => ({
    task: "t",
    old: [valid[0]],
    fresh: [valid[1]],
    objective: {
      ...MARKED,
      old: [total(code?.[0] ?? null, shares[0])],
      fresh: [total(code?.[1] ?? null, shares[1])],
    },
    marked: {
      code: code === null ? null : { old: [code[0]], fresh: [code[1]] },
      shares: { old: [shares[0]], fresh: [shares[1]] },
    },
  });

  it("is antisymmetric, puts validity first and names what decided it", () => {
    const scores = [0.5, 0.9, 1] as const;
    const pairs = scores.flatMap((a) => scores.map((b) => [a, b] as const));
    for (const code of [null, ...pairs])
      for (const shares of pairs) {
        const flipped = [shares[1], shares[0]] as const;
        const gain = differenceOf(pairOf(code, shares));
        const back = differenceOf(pairOf(code === null ? null : [code[1], code[0]], flipped));
        expect(gain + back).toBeCloseTo(0, 9);
        const expected = total(code?.[1] ?? null, shares[1]) - total(code?.[0] ?? null, shares[0]);
        expect(Math.sign(gain)).toBe(Math.sign(Number(expected.toFixed(9))));
        const by = decidedBy(pairOf(code, shares));
        const byCode =
          code !== null &&
          Math.sign(code[1] - code[0]) === Math.sign(expected) &&
          Math.abs(code[1] - code[0]) >= Math.abs(shares[1] - shares[0]);
        expect(by).toBe(gain === 0 ? null : byCode ? "code" : "judge");
      }
    expect(decidedBy(pairOf([0.989, 1], [0.5, 0.9]))).toBe("judge");
    expect(decidedBy(pairOf([0.5, 0.9], [0.989, 1]))).toBe("code");
    const opposedJudge: Paired = {
      task: "t1",
      old: [true, true],
      fresh: [true, true],
      marked: {
        code: { old: [0.5, 0.5], fresh: [0.52, 0.509] },
        shares: { old: [0.5, 0.5], fresh: [0.5, 0.472] },
      },
      objective: { ...MARKED, old: [0.5, 0.5], fresh: [0.51, 0.4905] },
    };
    expect(differenceOf(opposedJudge)).toBeGreaterThan(0);
    expect(decidedBy(opposedJudge)).toBe("code");
    const uneven = { ...pairOf(null, [0, 0]), old: [true, true], fresh: [true, true] };
    const of = (old: number[], fresh: number[]) => ({ ...uneven, objective: { ...MARKED, old, fresh } });
    const clear = [...Array<Paired>(18).fill(of([0.4, 0.6], [0.55, 0.85])), of([0.52, 0.52], [0.5, 0.5])];
    expect(hasMaterialRegression([...clear, of([0.52, 0.52], [0.5, 0.5])])).toBe(false);
    const refused = pairOf([0.5, 1], [0.5, 1], [true, false]);
    expect(hasMaterialRegression([refused, refused])).toBe(true);
    expect(differenceOf(refused)).toBeLessThan(0);
    expect(decidedBy(refused)).toBe("validity");
  });
});
