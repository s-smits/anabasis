import { describe, expect, it } from "bun:test";
import {
  isScreenedOut,
  knobbed,
  knobsOf,
  type Mechanism,
  STANDARD,
  TODAY,
} from "#skills/promotion-tuner/scripts/panel.ts";
import { paired, type Solve, type Task } from "#skills/promotion-tuner/scripts/record.ts";
import { differenceOf, wilcoxonP } from "../src/kernel/compare.ts";

const LEVEL = 0.02;
const solve = (billed: number, measure: number | null = null, valid = true): Solve => ({
  valid,
  measure,
  billed,
  turns: billed,
  seconds: billed,
});
const task = (old: readonly Solve[], fresh: readonly Solve[], direction: Task["direction"] = null): Task => ({
  task: "t",
  family: null,
  direction,
  retained: false,
  old,
  fresh,
});
const validOnlyNew = (billed: number) =>
  task([solve(1, null, false), solve(1, null, false)], [solve(billed), solve(billed)]);
const steps = (one: Mechanism, tasks: readonly Task[]) =>
  (one.test?.(tasks.map(one.score), LEVEL, tasks) ?? false) && (one.guard?.(tasks) ?? true);

describe("knobs at today's values", () => {
  it("score every shape of task as production does", () => {
    const today = knobbed(TODAY, "today");
    const values = [null, -10, -1, 0, 1, 9.95, 10, 10.05, 100];
    const flags = [
      [true, true],
      [true, false],
      [false, false],
    ];
    const side = (valid: readonly boolean[], measure: number | null) =>
      valid.map((is) => solve(1, measure, is));
    const measures = values.flatMap((one) => values.map((other) => [one, other] as const));
    const validities = flags.flatMap((old) => flags.map((fresh) => [old, fresh] as const));
    const votes = [
      { fresh: 0, old: 0, judge: 1, holistic: 0.5 },
      { fresh: 1, old: 1, judge: -1, holistic: 0 },
    ];
    const readings = (plain: Task): Task[] => [
      plain,
      { ...plain, scale: "unit" },
      { ...plain, judged: { weights: { code: 1, judge: 1 }, votes } },
    ];
    const grid = (["lower", "higher", null] as const).flatMap((direction) =>
      measures.flatMap(([one, other]) =>
        validities.flatMap(([old, fresh]) => readings(task(side(old, one), side(fresh, other), direction))),
      ),
    );
    for (const each of grid) expect(today.score(each)).toBe(differenceOf(paired(each)));
    expect(grid.length).toBe(3 * 9 * 9 * 3 * 3 * 3);
    expect(new Set(grid.map((each) => differenceOf(paired(each)))).size).toBeGreaterThan(9);
  });

  it("round a half point as production does", () => {
    const half = task(
      [solve(1, 99), solve(1, null, false)],
      [solve(1, 100), solve(1, null, false)],
      "higher",
    );
    expect(differenceOf(paired(half))).toBe(3);
    expect(knobbed(TODAY, "today").score(half)).toBe(3);
  });

  it("keeps the campaign's own test and veto, and lets validity outrank a changed margin", () => {
    const fail = (why: string): never => {
      throw new Error(why);
    };
    const marked = (points: number, valid = true): Task => {
      const shares = { old: [0.5, 0.5], fresh: [points, points] };
      const side = (each: readonly number[], is: boolean) => each.map((one) => solve(1, one, is));
      return {
        ...task(side(shares.old, true), side(shares.fresh, valid), "higher"),
        scale: "unit",
        marked: { code: null, shares },
      };
    };
    const reads = (spec: string | null, tasks: readonly Task[]) => {
      const rule = spec === null ? knobbed(TODAY, "today") : knobbed(knobsOf(spec, fail), spec);
      return rule.test?.(tasks.map(rule.score), 0.15, tasks, "sign");
    };
    const won = (count: number) => Array.from({ length: count }, () => marked(0.9));
    for (const spec of [null, "room=0", "test=sign", "test=rank"]) {
      expect([spec, reads(spec, [...won(6), marked(0.5, false), marked(0.5, false)])]).toEqual([spec, false]);
      expect([spec, reads(spec, won(6))]).toEqual([spec, true]);
    }
    const close = [...won(4), marked(0.45)];
    expect([reads(null, close), reads("room=0", close), reads("test=rank", close)]).toEqual([
      false,
      false,
      true,
    ]);
    const half = task([solve(1, 0.9), solve(1, null, false)], [solve(1, 0.2), solve(1, 0.2)], "higher");
    for (const spec of ["room=0", "gain=sign"])
      expect(knobbed(knobsOf(spec, fail), spec).score({ ...half, scale: "unit" })).toBe(500);
  });

  it("read a step where the sign-flip test does, and nowhere else", () => {
    const today = knobbed(TODAY, "today");
    const won = Array.from({ length: 6 }, () => validOnlyNew(1));
    expect(steps(today, won)).toBe(wilcoxonP(won.map(today.score)) <= LEVEL);
    expect(steps(today, won)).toBe(true);
    expect(steps(today, won.slice(1))).toBe(false);
  });

  it("keeps every STANDARD spec distinct from TODAY and enforces knob boundaries", () => {
    const fail = (why: string): never => {
      throw new Error(why);
    };
    for (const spec of STANDARD) {
      expect(knobsOf(spec, fail)).not.toEqual(TODAY);
    }
    expect(STANDARD).toContain("test=flip");
    expect(STANDARD).not.toContain("test=rank");
    const capped = knobbed(knobsOf("mostBill=1.5", fail), "cap");
    const atLimit = Array.from({ length: 6 }, () =>
      task([solve(1, 10), solve(1, 10)], [solve(1.5, 20), solve(1.5, 20)], "higher"),
    );
    const overLimit = Array.from({ length: 6 }, () =>
      task([solve(1, 10), solve(1, 10)], [solve(1.51, 20), solve(1.51, 20)], "higher"),
    );
    expect(steps(capped, atLimit)).toBe(true);
    expect(steps(capped, overLimit)).toBe(false);
    const rawFlip = knobbed(knobsOf("test=flip", fail), "raw-flip");
    const rank = knobbed(TODAY, "rank");
    const asymmetric = [
      ...Array.from({ length: 3 }, () => validOnlyNew(1)),
      ...Array.from({ length: 3 }, () =>
        task([solve(1, 10), solve(1, 10)], [solve(1, 15), solve(1, 15)], "higher"),
      ),
      ...Array.from({ length: 2 }, () =>
        task([solve(1, 12), solve(1, 12)], [solve(1, 10), solve(1, 10)], "higher"),
      ),
    ];
    expect(rank.test?.(asymmetric.map(rank.score), LEVEL, asymmetric)).toBe(true);
    expect(rawFlip.test?.(asymmetric.map(rawFlip.score), LEVEL, asymmetric)).toBe(false);
    const noRetained = knobbed(knobsOf("retained=out", fail), "no-retained");
    expect(noRetained.score({ ...validOnlyNew(1), retained: true })).toBe(0);
    expect(noRetained.score({ ...validOnlyNew(1), retained: false })).toBe(1000);
  });

  it("stops at the first stage only a comparison that is losing there", () => {
    const fail = (why: string): never => {
      throw new Error(why);
    };
    const screened = knobbed(knobsOf("screen=8", fail), "screen8");
    const loss = task([solve(1), solve(1)], [solve(1, null, false), solve(1, null, false)]);
    const win = validOnlyNew(1);
    const tie = task([solve(1), solve(1)], [solve(1), solve(1)]);
    const losingStage1 = [loss, loss, ...Array.from({ length: 6 }, () => tie), win, win, win, win];
    expect(isScreenedOut(screened, losingStage1)).toBe(true);
    expect(isScreenedOut(screened, losingStage1.slice(0, 11))).toBe(false);
    expect(
      isScreenedOut(screened, [win, win, ...Array.from({ length: 6 }, () => tie), loss, loss, loss, loss]),
    ).toBe(false);
    expect(
      isScreenedOut(
        screened,
        Array.from({ length: 12 }, () => tie),
        [50, 50, 50, 50, 50, 50, 50, -500, 0, 0, 0, 0],
      ),
    ).toBe(false);
    expect(
      isScreenedOut(
        screened,
        Array.from({ length: 12 }, () => tie),
        [500, -50, -50, -50, -50, -50, 0, 0, 0, 0, 0, 0],
      ),
    ).toBe(true);
  });
});
