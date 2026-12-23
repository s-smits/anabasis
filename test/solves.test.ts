import {
  auditErrorOf,
  deliverablesSummary,
  effectiveRulings,
  ended,
  isExcludedRejection,
  labelsIn,
  settingId,
  solvesIn,
} from "../src/kernel/solves.ts";
import { describe, expect, it } from "bun:test";
import { type ComparisonSpec, rejections } from "../src/campaign/comparison.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import { DELIVERABLES } from "../src/kernel/answer-files.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
import { conditionOf } from "./helpers/logged-round.ts";
import { logged } from "./helpers/logged.ts";

const at = "2026-11-05T00:00:00.000Z";
const rejection = { id: "s-1", ending: { outcome: "fail", kind: "rejected" } satisfies JsonObject };
const condition = conditionOf("t-1", "old");
const fixed: ComparisonSpec = {
  id: "g-1",
  old: "old",
  fresh: "new",
  starter: "old",
  setting: settingId(condition),
  solves: 2,
  level: 0.02,
  tasks: ["t-1"],
  objective: undefined,
};
const solved: LogEvent[] = [
  logged(at, "condition.recorded", { id: hashJsonValue(condition), condition: requireJsonValue(condition) }),
  logged(at, "solve.started", { solve: "s-1", condition: hashJsonValue(condition), comparison: "g-1" }),
  logged(at, "solve.finished", { solve: "s-1", ending: rejection.ending }),
];
const finding = (ruling: string | null): LogEvent => logged(at, "referee.finding", { solve: "s-1", ruling });

describe("the solves of a log", () => {
  it("are read up to a position, and once ended in the order they ended", () => {
    const event = (kind: "solve.started" | "solve.finished", solve: string) => ({
      at,
      kind,
      data: { solve },
    });
    const events = [
      event("solve.started", "s-1"),
      event("solve.started", "s-2"),
      event("solve.finished", "s-2"),
      event("solve.finished", "s-1"),
    ];
    const endedAt = (upTo?: number) => ended(solvesIn(events, upTo)).map(({ id }) => id);
    expect([1, 2, 3, undefined].map(endedAt)).toEqual([[], ["s-2"], ["s-2", "s-1"], ["s-2", "s-1"]]);
  });
});

describe("a rejection's standing", () => {
  it("is its last finding's ruling, and a finding with no ruling leaves it unruled", () => {
    const cases: [LogEvent[], string | null][] = [
      [[finding("solver-fail")], "solver-fail"],
      [[finding("solver-fail"), finding(null)], null],
      [[finding("solver-fail"), finding("unclear")], "unclear"],
      [[finding(null), finding("solver-fail")], "solver-fail"],
      [[finding(null)], null],
      [[], null],
    ];
    for (const [findings, ruling] of cases) {
      expect(isExcludedRejection(findings, rejection)).toBe(ruling !== "solver-fail");
      expect(rejections([...solved, ...findings], fixed, new Map())).toEqual([
        { solve: "s-1", task: "t-1", ruling },
      ]);
    }
    expect(isExcludedRejection([], { id: "s-1", ending: { outcome: "fail", kind: "no-answer" } })).toBe(
      false,
    );
    expect(
      auditErrorOf(
        [
          logged(at, "referee.finding", { solve: "s-1", error: "usage limit" }),
          logged(at, "referee.finding", { solve: "s-1", ruling: "solver-fail" }),
          logged(at, "referee.finding", { solve: "other", error: "wrong solve" }),
        ],
        ["s-1"],
      ),
    ).toBe("usage limit");
    expect(
      auditErrorOf([logged(at, "referee.finding", { solve: "other", error: "wrong" })], ["s-1"]),
    ).toBeNull();
  });
});

describe("a labelled rejection's standing", () => {
  const settled = (session: string, labels: JsonObject): LogEvent =>
    logged(at, "comparison.reported", { session, settled: { labels } });
  it("is the label of its comparison's last report, over any ruling", () => {
    const cases: [LogEvent[], string | null][] = [
      [[finding("unclear"), settled("g-1", { "s-1": "solver-fail" })], "solver-fail"],
      [[finding("solver-fail"), settled("g-1", { "s-1": "check-defect" })], "check-defect"],
      [[settled("g-1", { "s-1": "unclear" }), finding("solver-fail")], "unclear"],
      [[settled("g-1", { "s-1": "solver-fail" }), settled("g-1", {})], null],
      [[finding("solver-fail"), settled("g-2", { "s-2": "unclear" })], "solver-fail"],
    ];
    for (const [events, standing] of cases) {
      expect(effectiveRulings(events).get("s-1") ?? null).toBe(standing);
      expect(isExcludedRejection(events, rejection)).toBe(standing !== "solver-fail");
    }
    expect(labelsIn([finding("solver-fail"), settled("g-1", { "s-1": "unclear", "s-3": 4 })])).toEqual(
      new Map([["s-1", "unclear"]]),
    );
  });
});

describe("deliverablesSummary", () => {
  it("tallies deliverables bounds with optional solve filter", () => {
    expect(deliverablesSummary([])).toEqual({
      verdicts: 0,
      withFiles: 0,
      totalFiles: 0,
      maxBytes: 0,
      atBound: 0,
    });
    const file = (path: string, bytes: number) => ({ path, bytes, sha256: "a".repeat(64) });
    const many = Array.from({ length: DELIVERABLES.count }, (_, i) => file(`f${String(i)}.txt`, 1));
    const events: LogEvent[] = [
      logged(at, "verdict", { solve: "s-none" }),
      logged(at, "verdict", { solve: "s-empty", files: [] }),
      logged(at, "verdict", { solve: "s-small", files: [file("a.txt", 10), file("b.txt", 20)] }),
      logged(at, "verdict", { solve: "s-count", files: many }),
      logged(at, "verdict", { solve: "s-bytes", files: [file("big.bin", DELIVERABLES.bytes)] }),
      logged(at, "verdict", { solve: 123, files: [file("x.txt", 5)] }),
    ];
    expect(deliverablesSummary(events)).toEqual({
      verdicts: 6,
      withFiles: 4,
      totalFiles: 2 + DELIVERABLES.count + 2,
      maxBytes: DELIVERABLES.bytes,
      atBound: 2,
    });
    expect(deliverablesSummary(events, new Set(["s-none", "s-small"]))).toEqual({
      verdicts: 2,
      withFiles: 1,
      totalFiles: 2,
      maxBytes: 30,
      atBound: 0,
    });
  });
});
