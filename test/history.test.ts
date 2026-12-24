import { afterAll, expect, it } from "bun:test";
import {
  acceptedAnswers,
  contentOf,
  failWrongPasses,
  familySizes,
  writtenTasks,
} from "../src/kernel/solves.ts";
import { type TaskPackage, taskVersion } from "../src/kernel/task.ts";
import type { Task } from "../src/kernel/verify.ts";
import { type EventKind, type LogEvent, readCompact } from "../src/kernel/log.ts";
import { mkdtempSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";

const dir = mkdtempSync(join(tmpdir(), "ana-history-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const event = (kind: EventKind, data: JsonObject): LogEvent => ({
  at: "2026-10-29T00:00:00.000Z",
  kind,
  data,
});

it("removes a pass labelled wrong from accepted answers and keeps a sound pass", () => {
  const log = [
    event("task.proposed", { version: "v1", taskId: "t1" }),
    event("task.feasible", { version: "v1", answer: { author: true } }),
    event("task.feasible", { version: "v2", answer: { rival: true } }),
    event("verdict", { solve: "s1", task: "t1", kind: "pass", answer: { solver: true } }),
    event("verdict", { solve: "s2", task: "t2", kind: "pass", answer: { other: true } }),
    event("comparison.reported", { session: "g1", settled: "unsettled" }),
  ];
  const accepted = [
    { answer: { author: true }, files: [] },
    { answer: { solver: true }, files: [] },
  ];
  expect(acceptedAnswers(log, "v1")).toEqual(accepted);
  for (const label of ["wrong", "sound"]) {
    const settled = [
      ...log,
      event("comparison.reported", { session: "g1", settled: { passes: { s1: label } } }),
    ];
    expect(acceptedAnswers(settled, "v1")).toEqual(label === "wrong" ? accepted.slice(0, 1) : accepted);
  }
  expect(acceptedAnswers(log, undefined)).toEqual([]);
  const path = join(dir, "log.jsonl");
  writeFileSync(path, log.map((one) => `${JSON.stringify(one)}\n`).join(""));
  const compact = readCompact(path);
  expect(acceptedAnswers(compact, "v1")).toEqual([]);
  expect(acceptedAnswers(compact, "v1", path)).toEqual(accepted);
});

it("fails a pass a person labelled wrong in its ending and its verdict, and leaves every other row alone", () => {
  const log = [
    event("solve.finished", { solve: "s1", ending: { outcome: "pass" } }),
    event("verdict", { solve: "s1", kind: "pass" }),
    event("solve.call", { solve: "s1", kind: "pass" }),
    event("verdict", { solve: "s2", kind: "pass" }),
  ];
  expect(failWrongPasses(log, new Set())).toBe(log);
  const [ended, verdict, ...rest] = failWrongPasses(log, new Set(["s1"]));
  expect(ended?.data.ending).toMatchObject({ outcome: "fail", kind: "rejected" });
  expect(verdict?.data.kind).toBe("fail");
  expect(rest).toEqual(log.slice(2));
});

it("carries the files an author's valid answer delivered, so the Referee reads it whole", () => {
  const files = [{ path: "report.md", bytes: 3, sha256: "a".repeat(64) }];
  const log = [
    event("task.proposed", { version: "v1", taskId: "t1" }),
    event("task.feasible", { version: "v1", answer: { author: true }, files }),
  ];
  expect(acceptedAnswers(log, "v1")).toEqual([{ answer: { author: true }, files }]);
});

it("tells tasks apart by their hidden values, and counts tasks by family with those that name none", () => {
  const task = { family: "f", publicInput: { q: 1 }, hidden: null };
  const contents = [task, { ...task, hidden: { a: 1 } }, { ...task, hidden: { a: 2 } }].map(contentOf);
  expect(new Set(contents).size).toBe(3);
  const log = ["f", "f", "g", null].map((family, i) =>
    event("task.proposed", { version: `v${String(i)}`, family }),
  );
  expect(familySizes(log, ["v2", "v0", "v1", "v3", "v9"])).toEqual({ sizes: [2, 1], unnamed: 2 });
  expect(familySizes(log, ["v0"])).toEqual({ sizes: [1], unnamed: 0 });
});

it("packages a task written with a per-task rubric under the version its proposal logged", () => {
  const pack = (task: Task): TaskPackage => ({ ...task, ruleIds: [], checks: "/no-checks" });
  const written = { taskId: "t1", family: "f", publicInput: { q: 1 }, hidden: { a: 2 } };
  for (const task of [written, { ...written, rubric: [{ id: "cites", criterion: "cites the figures" }] }]) {
    const version = taskVersion(pack(task));
    const log = [event("task.proposed", { version, taskId: "t1", task })];
    expect(writtenTasks(log).map((one) => taskVersion(pack(one)))).toEqual([version]);
  }
});
