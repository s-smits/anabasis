import { expect, it } from "bun:test";
import { compared, fixedIn, solvesUnder, validTotals, wrongAsFailed } from "../src/campaign/comparison.ts";
import { differenceOf, type Paired } from "../src/kernel/compare.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import { asRecord, type JsonObject } from "../src/meta/json-shape.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { runSync } from "../src/meta/subprocess.ts";
import { roundSolves } from "./helpers/logged-round.ts";
import { present } from "./helpers/matchers.ts";

it("reads two comparisons from one stream, each with its whole draw, and scores each without the bill and as stored with it", () => {
  const pair: Paired = {
    task: "v1",
    old: [true, true],
    fresh: [true, true],
    used: { old: [{ billed: 2 }, { billed: 2 }], fresh: [{ billed: 1 }, { billed: 1 }] },
  };
  const events: LogEvent[] = [
    { at: "2026-10-26T00:00:00Z", kind: "task.proposed", data: { taskId: pair.task, version: pair.task } },
    {
      at: "2026-10-26T00:00:00Z",
      kind: "task.gate",
      data: { version: pair.task, gate: 1, outcome: "passed" },
    },
  ];
  for (const session of ["r-1", "f-1"]) {
    const { events: solves, terms } = roundSolves(session, ["old", "fresh"], { [pair.task]: "PP PP" });
    events.push(
      {
        at: "2026-10-26T00:00:00Z",
        kind: "comparison.started",
        data: {
          session,
          old: "old",
          fresh: "fresh",
          starter: "old",
          setting: "s",
          solves: 2,
          level: 0.02,
          tasks: [pair.task, "v2"],
          retained: ["v2"],
        },
      },
      ...solves.map((event, at) =>
        event.kind === "solve.finished"
          ? { ...event, data: { ...event.data, billed: at < solves.length / 2 ? 2 : 1 } }
          : event,
      ),
      {
        at: "2026-10-26T00:00:00Z",
        kind: "comparison.reported",
        data: {
          session,
          old: "old",
          fresh: "fresh",
          ...terms,
          level: 0.02,
          reading: "no-step",
          scored: {},
          frontier: { tasks: [pair.task], of: [pair.task], differences: [10] },
          retained: "unmeasured",
        },
      },
    );
  }
  const result = runSync(
    [
      capturedExecPath,
      "--no-env-file",
      "studies/transitivity/read.ts",
      "--log",
      "/dev/stdin",
      "--id",
      "r-1",
      "--id",
      "f-1",
    ],
    {
      cwd: new URL("..", import.meta.url).pathname,
      input: `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
    },
  );
  const output = new TextDecoder().decode(result.stdout);
  expect(output.match(/reading as recorded/gu)).toHaveLength(2);
  expect(output.match(/of 2 tasks/gu)).toHaveLength(2);
  expect(new TextDecoder().decode(result.stderr)).toBe("");
  expect(result.exitCode).toBe(0);
  expect(differenceOf(pair)).toBe(0);
  expect(output.match(/frontier without the bill {2}0-0-1/gu)).toHaveLength(2);
  expect(output.match(/frontier with the bill {5}1-0-0/gu)).toHaveLength(2);
});

it("totals a histogram of valid answers, and shares none where none was asked", () => {
  expect(validTotals([1, 0, 2])).toEqual({ none: 1, tasks: 3, passed: 4, total: 6, share: 4 / 6 });
  expect(validTotals([3])).toEqual({ none: 3, tasks: 3, passed: 0, total: 0, share: null });
  expect(validTotals([0, 1])).toMatchObject({ total: 1, share: 1 });
  expect(validTotals([])).toEqual({ none: 0, tasks: 0, passed: 0, total: 0, share: null });
});

it("counts valid answers, room, points and overlap from one draw, and steps at exactly its level", () => {
  const at = "2026-10-26T00:00:00Z";
  const proposed = (...tasks: string[]): LogEvent[] =>
    tasks.flatMap((version): LogEvent[] => [
      { at, kind: "task.proposed", data: { taskId: version, version, family: version.slice(0, 1) } },
      { at, kind: "task.gate", data: { version, gate: 1, outcome: "passed" } },
    ]);
  const draw = (
    session: string,
    outcomes: Readonly<Record<string, string>>,
    more: JsonObject = {},
    objectives: readonly number[] = [],
    ruling = "solver-fail",
  ): LogEvent[] => {
    const { events, terms } = roundSolves(session, ["old", "fresh"], outcomes);
    const left = [...objectives];
    const own = { session, old: "old", fresh: "fresh", starter: "old", level: 1 / 64, ...terms, ...more };
    return [
      { at, kind: "comparison.started", data: { ...own, tasks: Object.keys(outcomes) } },
      ...events.flatMap((event): LogEvent[] => {
        const solve = event.data.solve ?? "";
        if (event.kind !== "solve.finished") return [event];
        if (asRecord(event.data.ending)?.kind === "rejected")
          return [event, { at, kind: "referee.finding", data: { solve, ruling } }];
        const objective = left.shift();
        return objective === undefined
          ? [event]
          : [event, { at, kind: "verdict", data: { solve, kind: "pass", objective } }];
      }),
    ];
  };
  const read = (events: readonly LogEvent[], session: string) =>
    compared(events, present(fixedIn(events, session)), new Map());
  const wins = Object.fromEntries(["a1", "a2", "a3", "b1", "b2", "b3"].map((task) => [task, "FF PP"]));
  const first = [...proposed(...Object.keys(wins)), ...draw("g-1", wins)];
  expect(read(first, "g-1")).toMatchObject({
    reading: "step",
    valid: { old: [6, 0, 0], fresh: [0, 0, 6], informative: { old: 0, fresh: 0 } },
    points: { validity: 6000, objective: 0 },
    carried: { validity: [6, 0] },
    families: { a: { frontier: { wins: 3 } }, b: { frontier: { wins: 3 } } },
    overlap: null,
  });
  const second = [...first, ...proposed("c1"), ...draw("g-2", { a1: "PF FF", b1: "PP PF", c1: "PP PP" })];
  const screened = {
    at,
    kind: "comparison.reported",
    data: { session: "g-1", screened: true, tasks: 1 },
  } as const;
  expect(read([...second, screened], "g-2").overlap).toEqual({ with: "g-1", tasks: ["a1"] });
  expect(read(second, "g-2")).toMatchObject({
    reading: "no-step",
    valid: { old: [0, 1, 2], fresh: [1, 1, 1], informative: { old: 1, fresh: 1 } },
    carried: { validity: [0, 2] },
    overlap: { with: "g-1", tasks: ["a1", "b1"] },
  });
  expect(read([...second, ...draw("g-3", { c1: "FF PP", b2: "FF PP" })], "g-3")).toMatchObject({
    valid: { informative: { old: 1, fresh: 0 } },
    overlap: { with: "g-2", tasks: ["c1"] },
  });
  const unclear = [...second, ...draw("g-3", { c1: "F PP", b1: "PF PP" }, {}, [], "unclear")];
  expect(read(unclear, "g-3")).toMatchObject({ valid: { informative: { old: 0, fresh: 0 } } });
  const judged = { judge: { weights: { code: 0, judge: 1, step: 1000 } } };
  const oneSided = [...proposed("a1"), ...draw("g-1", { a1: "PP " }, judged)];
  expect(read(oneSided, "g-1")).toMatchObject({
    short: ["a1"],
    valid: { informative: { old: 1, fresh: 0 } },
  });
  for (const missing of ["old", "fresh", "starter", "setting", "solves", "level"])
    expect(fixedIn(draw("g-1", {}, { [missing]: null }), "g-1")).toBeNull();
  const rule = { objective: { direction: "lower" } };
  const scoredDraw = [...proposed("a1"), ...draw("g-1", { a1: "PP PP" }, rule, [10, 5, 5, 5])];
  expect(read(scoredDraw, "g-1")).toMatchObject({
    valid: { informative: { old: 1, fresh: 0 } },
    points: { validity: 0 },
    carried: { validity: [0, 0], code: [1, 0] },
  });
});

it("reads settled wrong passes as failures and matches the settled report's tally", () => {
  const tasks = Array.from({ length: 6 }, (_, at) => `v${String(at)}`);
  const { events: solves, terms } = roundSolves(
    "r-1",
    ["old", "fresh"],
    Object.fromEntries(tasks.map((task) => [task, "PP PP"])),
  );
  const events: LogEvent[] = tasks.flatMap((task) => [
    { at: "2026-10-26T00:00:00Z", kind: "task.proposed", data: { taskId: task, version: task } },
    { at: "2026-10-26T00:00:00Z", kind: "task.gate", data: { version: task, gate: 1, outcome: "passed" } },
  ]);
  const data = { session: "r-1", old: "old", fresh: "fresh", starter: "old", ...terms, level: 0.02 };
  events.push(
    { at: "2026-10-26T00:00:00Z", kind: "comparison.started", data: { ...data, tasks, retained: [] } },
    ...solves,
  );
  const fixed = present(fixedIn(events, "r-1"));
  const original = compared(events, fixed, new Map());
  expect(original.scored).toMatchObject({ wins: 0, losses: 0, ties: 6, p: 1 });
  events.push({
    at: "2026-10-26T00:00:00Z",
    kind: "comparison.reported",
    data: { ...data, ...asRecord(original) },
  });
  const passes = Object.fromEntries(
    solvesUnder(events, fixed).flatMap(({ id, under }) => (under.harness === "old" ? [[id, "wrong"]] : [])),
  );
  const failed = wrongAsFailed(events, new Map(), passes);
  const settled = compared(failed.events, fixed, failed.labels);
  expect(settled.scored).toMatchObject({ wins: 6, losses: 0, ties: 0, p: 0.015625 });
  events.push({
    at: "2026-10-26T00:00:00Z",
    kind: "comparison.reported",
    data: { ...data, ...asRecord(settled), settled: { passes } },
  });
  const result = runSync(
    [capturedExecPath, "--no-env-file", "studies/transitivity/read.ts", "--log", "/dev/stdin", "--id", "r-1"],
    {
      cwd: new URL("..", import.meta.url).pathname,
      input: `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
    },
  );
  expect(new TextDecoder().decode(result.stderr)).toBe("");
  expect(result.exitCode).toBe(0);
  const output = new TextDecoder().decode(result.stdout);
  expect(output).toContain("frontier without the bill  6-0-0, untied 6, p 0.0156");
  expect(output).toContain("frontier with the bill     6-0-0, untied 6, p 0.0156");
});
