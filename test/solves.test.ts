// A rejection's standing has one reader, `rulingsOf`, so a comparison's `rejections` and practice's
// `rejectionAside` cannot disagree over a finding with no ruling behind an earned one.
import { describe, expect, it } from "bun:test";
import { rejections, type Fixed } from "../src/campaign/comparison.ts";
import { conditionId, settingId } from "../src/kernel/condition.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import { DELIVERABLES } from "../src/kernel/answer-files.ts";
import {
  calibratedTasks,
  deliverablesSummary,
  labelsIn,
  rejectionAside,
  standsOf,
} from "../src/kernel/solves.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { requireJsonValue } from "../src/meta/stable-json.ts";
import { conditionOf } from "./helpers/logged-round.ts";

const at = "2026-11-05T00:00:00.000Z";
const rejection = { id: "s-1", ending: { outcome: "fail", kind: "rejected" } satisfies JsonObject };
const condition = conditionOf("t-1", "old");
const fixed: Fixed = {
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
  {
    at,
    kind: "condition.recorded",
    data: { id: conditionId(condition), condition: requireJsonValue(condition) },
  },
  { at, kind: "solve.started", data: { solve: "s-1", condition: conditionId(condition), comparison: "g-1" } },
  { at, kind: "solve.finished", data: { solve: "s-1", ending: rejection.ending } },
];
const finding = (ruling: string | null): LogEvent => ({
  at,
  kind: "referee.finding",
  data: { solve: "s-1", ruling },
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
      expect(rejectionAside(findings, rejection)).toBe(ruling !== "solver-fail");
      expect(rejections([...solved, ...findings], fixed, new Map())).toEqual([
        { solve: "s-1", task: "t-1", ruling },
      ]);
    }
    expect(rejectionAside([], { id: "s-1", ending: { outcome: "fail", kind: "no-answer" } })).toBe(false);
  });
});

// Rule 8: a person's label stands over the Referee's ruling, in practice's `rejectionAside` as in
// the task table and the Examiner's view.
describe("a labelled rejection's standing", () => {
  const settled = (session: string, labels: JsonObject): LogEvent => ({
    at,
    kind: "comparison.reported",
    data: { session, settled: { labels } },
  });
  it("is the label of its comparison's last report, over any ruling", () => {
    const cases: [LogEvent[], string | null][] = [
      [[finding("unclear"), settled("g-1", { "s-1": "solver-fail" })], "solver-fail"],
      [[finding("solver-fail"), settled("g-1", { "s-1": "check-defect" })], "check-defect"],
      [[settled("g-1", { "s-1": "unclear" }), finding("solver-fail")], "unclear"],
      [[settled("g-1", { "s-1": "solver-fail" }), settled("g-1", {})], null],
      [[finding("solver-fail"), settled("g-2", { "s-2": "unclear" })], "solver-fail"],
    ];
    for (const [events, standing] of cases) {
      expect(standsOf(events).get("s-1") ?? null).toBe(standing);
      expect(rejectionAside(events, rejection)).toBe(standing !== "solver-fail");
    }
    expect(labelsIn([finding("solver-fail"), settled("g-1", { "s-1": "unclear", "s-3": 4 })])).toEqual(
      new Map([["s-1", "unclear"]]),
    );
  });
});

describe("calibratedTasks and deliverablesSummary", () => {
  it("collects only tasks started under a recorded calibrate condition", () => {
    expect(calibratedTasks([])).toEqual(new Set());
    const events: LogEvent[] = [
      { at, kind: "condition.recorded", data: { id: "c-cal", condition: { side: "calibrate" } } },
      { at, kind: "condition.recorded", data: { id: "c-ref", condition: { side: "reference" } } },
      { at, kind: "condition.recorded", data: { id: 7, condition: { side: "calibrate" } } },
      { at, kind: "solve.started", data: { solve: "s-1", condition: "c-cal", task: "t-1" } },
      { at, kind: "solve.started", data: { solve: "s-2", condition: "c-ref", task: "t-2" } },
      { at, kind: "solve.started", data: { solve: "s-3", condition: "c-cal", task: 9 } },
      { at, kind: "solve.started", data: { solve: "s-4", condition: 7, task: "t-4" } },
    ];
    expect(calibratedTasks(events)).toEqual(new Set(["t-1"]));
  });

  it("tallies verdicts, file counts, max bytes, and deliverables bounds, with optional solve filter", () => {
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
      { at, kind: "verdict", data: { solve: "s-none" } },
      { at, kind: "verdict", data: { solve: "s-empty", files: [] } },
      { at, kind: "verdict", data: { solve: "s-small", files: [file("a.txt", 10), file("b.txt", 20)] } },
      { at, kind: "verdict", data: { solve: "s-count", files: many } },
      { at, kind: "verdict", data: { solve: "s-bytes", files: [file("big.bin", DELIVERABLES.bytes)] } },
      { at, kind: "verdict", data: { solve: 123, files: [file("x.txt", 5)] } },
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
