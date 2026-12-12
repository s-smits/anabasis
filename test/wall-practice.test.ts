import { describe, expect, it } from "bun:test";
import { exactPracticeSummary } from "../src/builder/store.ts";
import { practiceDue } from "../src/campaign/scheduler.ts";
import { scored } from "../src/kernel/compare.ts";
import { conditionId, settingId } from "../src/kernel/condition.ts";
import type { EventKind, LogEvent } from "../src/kernel/log.ts";
import { lastReports, pairsReported, poolOf, releaseOrder } from "../src/kernel/reports.ts";
import { taskSets } from "../src/kernel/task.ts";
import { isString, type JsonObject } from "../src/meta/json-shape.ts";
import { keysIf } from "../src/meta/optional-key.ts";
import { requireJsonValue } from "../src/meta/stable-json.ts";
import { conditionOf } from "./helpers/logged-round.ts";

interface Campaign {
  readonly reference: readonly string[];
  readonly other: readonly string[];
  readonly measures?: { readonly reference: readonly number[][]; readonly other: readonly number[][] };
  readonly comparisons: number;
  readonly extra: number;
}

const OUTCOMES = ["PP", "PF", "FF", "FD"] as const;
type Outcome = (typeof OUTCOMES)[number];
const TASKS = ["a", "b", "c"];
const [REFERENCE, OTHER] = ["h1", "h2"];
const OBJECTIVE = { direction: "lower", margin: 0.01 };
const SETTING = settingId(conditionOf("any", "any"));
const event = (kind: EventKind, data: JsonObject): LogEvent => ({
  at: "2026-11-21T00:00:00.000Z",
  kind,
  data,
});
const heldOut = (version: string) => [
  event("task.proposed", { version, taskId: version }),
  event("task.gate", { version, gate: 1, outcome: "passed" }),
];

let solves = 0;
function solved(
  session: string,
  task: string,
  harness: string,
  outcome: string,
  measures: readonly number[],
) {
  const condition = conditionOf(task, harness);
  const id = conditionId(condition);
  return [
    event("condition.recorded", { id, condition: requireJsonValue(condition) }),
    ...outcome.split("").flatMap((letter, at) => {
      solves += 1;
      const solve = `s-${String(solves)}`;
      const passed = letter === "P";
      return [
        event("solve.started", { solve, condition: id, comparison: session }),
        event("solve.finished", {
          solve,
          ending: passed ? { outcome: "pass" } : { outcome: "fail", kind: "rejected" },
        }),
        ...(passed
          ? [event("verdict", { solve, kind: "pass", answer: {}, objective: measures[at] ?? 1 })]
          : []),
        ...(letter === "F" ? [event("referee.finding", { solve, ruling: "solver-fail" })] : []),
      ];
    }),
  ];
}

function practiceSolved(task: string, harness: string, outcome: string, measures: readonly number[]) {
  const condition = conditionOf(task, harness);
  const id = conditionId(condition);
  return [
    event("condition.recorded", { id, condition: requireJsonValue(condition) }),
    ...outcome.split("").flatMap((letter, at) => {
      solves += 1;
      const solve = `s-${String(solves)}`;
      const passed = letter === "P";
      return [
        event("solve.started", { solve, condition: id }),
        event("solve.finished", {
          solve,
          ending: passed ? { outcome: "pass" } : { outcome: "fail", kind: "rejected" },
        }),
        ...(passed
          ? [event("verdict", { solve, kind: "pass", answer: {}, objective: measures[at] ?? 1 })]
          : []),
        ...(letter === "F" ? [event("referee.finding", { solve, ruling: "solver-fail" })] : []),
      ];
    }),
  ];
}

function logOf({ reference, other, measures, comparisons, extra }: Campaign): LogEvent[] {
  const extras = Array.from({ length: extra }, (_, at) => `x${String(at)}`);
  return [
    ...heldOut("p0"),
    event("task.state", { version: "p0", state: "released" }),
    ...practiceSolved("p0", REFERENCE, "PP", [1, 1]),
    ...practiceSolved("p0", OTHER, "PP", [1, 1]),
    ...[...TASKS, ...extras].flatMap(heldOut),
    ...Array.from({ length: comparisons }, (_, at) => `b-${String(at + 1)}`).flatMap((session) => [
      ...TASKS.flatMap((task, at) => [
        ...solved(session, task, REFERENCE, reference[at] ?? "", measures?.reference[at] ?? []),
        ...solved(session, task, OTHER, other[at] ?? "", measures?.other[at] ?? []),
      ]),
      event("comparison.reported", {
        session,
        old: REFERENCE,
        fresh: OTHER,
        starter: REFERENCE,
        reading: "no-step",
        scored: { wins: 0, losses: 0, ties: 0 },
        setting: SETTING,
        solves: 2,
        versions: TASKS,
        ...keysIf(measures !== undefined, () => ({ objective: OBJECTIVE })),
      }),
    ]),
  ];
}

function tallyOf(log: readonly LogEvent[]) {
  const { wins, losses, ties } = scored(lastReports(log).flatMap((report) => pairsReported(log, report)));
  return { wins, losses, ties };
}

function builderView(log: readonly LogEvent[]) {
  const { held } = taskSets(log);
  const pool = poolOf(log);
  const exactPractice = exactPracticeSummary(log, OTHER, REFERENCE);
  expect(exactPractice).toContain("2 practice solves across 1 task, 1 replicated pair vs reference");
  return {
    frontier: pool.frontier.length,
    owed: practiceDue(log, 1000, 0.1)?.to ?? null,
    released: releaseOrder(log, held, held.length, "seed").map(([version]) => version),
    exactPractice,
  };
}

const tuples = <T>(alphabet: readonly T[], length: number): T[][] =>
  length === 0 ? [[]] : tuples(alphabet, length - 1).flatMap((head) => alphabet.map((one) => [...head, one]));

function groups(campaigns: readonly Campaign[]) {
  const found = new Map<string, { views: Set<string>; size: number }>();
  for (const campaign of campaigns) {
    const log = logOf(campaign);
    const key = JSON.stringify([
      campaign.reference,
      campaign.measures?.reference,
      campaign.comparisons,
      campaign.extra,
      tallyOf(log),
    ]);
    const group = found.get(key) ?? { views: new Set<string>(), size: 0 };
    group.views.add(JSON.stringify(builderView(log)));
    group.size += 1;
    found.set(key, group);
  }
  expect(new Set([...found.keys()].map((key) => key.slice(key.lastIndexOf("{")))).size).toBeGreaterThan(4);
  return [...found.values()];
}

describe("what practice tells the Builder", () => {
  for (const extra of [0, 4]) {
    it(`is one value whichever tasks the other harness answered, every outcome of two solves a side, ${String(extra)} more held`, () => {
      const others: readonly Outcome[][] = tuples(OUTCOMES, TASKS.length);
      const references = others.filter((record) =>
        record.every((one, at) => at === 0 || (record[at - 1] ?? one) <= one),
      );
      const found = groups(
        references.flatMap((reference) =>
          others.map((other) => ({ reference, other, comparisons: 2, extra })),
        ),
      );
      expect(found.filter(({ views }) => views.size > 1).length).toBe(0);
      expect(found.filter(({ size }) => size > 1).length).toBeGreaterThan(100);
    });
  }

  it("is one value whichever task the other harness bettered by the objective, every answer valid", () => {
    const valid = TASKS.map(() => "PP");
    const pairs = [
      [10, 10],
      [5, 5],
      [20, 20],
    ];
    const ordered = (record: readonly number[][]) =>
      record.every((one, at) => at === 0 || (record[at - 1]?.[0] ?? 0) <= (one[0] ?? 0));
    const campaigns = [1, 2].flatMap((comparisons) =>
      tuples(pairs, TASKS.length)
        .filter(ordered)
        .flatMap((reference) =>
          tuples(pairs, TASKS.length).map((other) => ({
            reference: valid,
            other: valid,
            measures: { reference, other },
            comparisons,
            extra: 0,
          })),
        ),
    );
    const found = groups(campaigns);
    expect(found.filter(({ views }) => views.size > 1).length).toBe(0);
    expect(found.filter(({ size }) => size > 1).length).toBeGreaterThan(20);
  });

  it("is byte-identical under unit-scale rubric objectives regardless of per-item held-out score breakdowns", () => {
    const unitView = (scoresA: Record<string, number>, scoresB: Record<string, number>) => {
      const log = logOf({
        reference: ["PP", "PP", "PP"],
        other: ["PP", "PP", "PP"],
        measures: {
          reference: [
            [0.6, 0.6],
            [0.7, 0.7],
            [0.8, 0.8],
          ],
          other: [
            [0.8, 0.8],
            [0.7, 0.7],
            [0.6, 0.6],
          ],
        },
        comparisons: 1,
        extra: 2,
      }).map((ev) => {
        if (ev.kind === "comparison.reported") {
          return { ...ev, data: { ...ev.data, objective: { direction: "higher", scale: "unit" } } };
        }
        if (ev.kind === "verdict") {
          const isFirst = isString(ev.data.solve) && ev.data.solve.endsWith("1");
          return { ...ev, data: { ...ev.data, scores: isFirst ? scoresA : scoresB } };
        }
        return ev;
      });
      return JSON.stringify(builderView(log));
    };
    const one = unitView({ accuracy: 1, calibration: 0 }, { accuracy: 0.9, calibration: 0.3 });
    const two = unitView({ accuracy: 0, calibration: 1 }, { accuracy: 0.2, calibration: 0.8 });
    expect(two).toBe(one);
  });
});
