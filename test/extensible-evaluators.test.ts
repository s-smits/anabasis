import { afterEach, expect, it } from "bun:test";
import { checkerFields } from "../src/examiner/draft.ts";
import { writing } from "../src/examiner/write.ts";
import { liveChecker } from "../src/kernel/acceptance.ts";
import { append, read } from "../src/kernel/log.ts";
import { poolOf } from "../src/kernel/reports.ts";
import { proposalsOf } from "../src/kernel/solves.ts";
import { taskSets, taskVersion } from "../src/kernel/task.ts";
import type { Task, Verifier } from "../src/kernel/verify.ts";
import { EVALUATOR_PY_FILE } from "../src/meta/bundle-layout.ts";
import { requireJsonValue } from "../src/meta/digest.ts";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { dirname, join } from "../src/meta/path.ts";
import { publicView } from "../src/solver/prompt.ts";
import { contractOf, packageOf, readPack, stageExam, taskCheckers } from "../tools/campaign/exam.ts";
import {
  answered,
  control,
  HANDED,
  handed,
  invoke,
  pythonCheck,
  SOUND,
  toolOf,
} from "./helpers/examiner-seat.ts";
import { present } from "./helpers/matchers.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const asked = (method: string, values: readonly number[]) => ({
  instruction: `Write the statistic to ${HANDED}.`,
  method,
  values: [...values],
});
const NUMBER = 'given.replace(".", "", 1).isdigit()';
const MEDIAN = 'public["method"] == "median"';
const verified = (verify: Verifier, task: Task, text: string) => {
  const { answer, files } = answered(text);
  return verify(task, answer, undefined, files);
};
const draft = {
  ...SOUND,
  scope: "Compute the requested statistic.",
  rules: [
    { id: "R1", statement: "Report the specified statistic for the sample.", source: "Public commission" },
  ],
  checks: [
    { id: "check-product", rule: "R1", assertion: "The reported value matches the requested statistic." },
  ],
  evaluator: pythonCheck(
    `${NUMBER} and public["method"] in PICK and float(given) == PICK[public["method"]](public["values"])`,
    'PICK = {"sum": sum, "minimum": min, "maximum": max}\n',
  ),
  tasks: ["sum", "minimum", "maximum"].map((method) => ({
    family: method,
    publicInput: asked(method, [1, 3, 7]),
    hidden: null,
  })),
  accept: ["11", "1", "7"].map((answer, task) => ({ task, ...control(answer) })),
};
const sample = (n: number, family = "trend") => ({
  family,
  public_input: asked("median", [n + 5, n, n - 1]),
  hidden: null,
});
const extension = {
  evaluator: pythonCheck(
    `${MEDIAN} and ${NUMBER} and float(given) == sorted(public["values"])[len(public["values"]) // 2]`,
  ),
  tasks: [sample(4), sample(9)],
  accept_controls: [4, 9].map((n, task) => ({ task, ...handed(String(n)) })),
  reject_controls: [{ task: 0, ...handed("6"), check: "check-product" }],
};

const totals = (n: number) => ({
  family: "totals",
  public_input: asked("sum", [n, 1]),
  hidden: null,
  ...handed(String(n + 1)),
});

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ana-methods-")));
  dirs.push(dir);
  const log = join(dir, "log.jsonl");
  const staged = stageExam(dir, draft);
  const { brief, tasks } = readPack(staged.bundle, staged.checks);
  const contract = contractOf(brief, draft.answerFormat);
  append(log, "campaign.opened", { attended: false, prompt: draft.scope });
  append(log, "exam.drafted", { session: "d-1", draft: requireJsonValue(draft) });
  append(log, "contract.frozen", {
    ...liveChecker(contract, { checks: staged.checks, tools: join(staged.bundle, ".toolchain") }),
    admitted: ["check-product"],
  });
  const reopen = (events = read(log)) => taskCheckers({ ...staged, draft, log, events });
  const route = reopen();
  const terms: Parameters<typeof writing>[0] = {
    id: "x-1",
    log,
    limits: { wallSeconds: 300, turns: 10, puts: 30 },
    contract,
    checks: [],
    tasks,
    wanted: 8,
    budget: null,
    verify: route.verify,
    pack: route.pack,
    requireWitness: true,
  };
  const desk = writing(terms, undefined);
  const ask = async (args: JsonObject, name = "update_taskset") =>
    JSON.stringify(await invoke(toolOf(desk, name), "test", args));
  return { log, route, ask, reopen, tasks, terms };
}

function admitLater(log: string, values: readonly number[]): Task {
  const later = { ...draft, ...checkerFields(extension) };
  const staged = stageExam(dirname(log), later);
  const { brief } = readPack(staged.bundle, staged.checks);
  const contract = contractOf(brief, later.answerFormat);
  const checker = liveChecker(contract, { checks: staged.checks, tools: join(staged.bundle, ".toolchain") });
  append(log, "checker.admitted", { digest: checker.checks, source: requireJsonValue(extension) });
  const written = values.map((n, i): Task => {
    const { family, public_input, hidden } = sample(n);
    return { taskId: `x-1-00${String(i + 1)}`, family, publicInput: public_input, hidden };
  });
  for (const task of written)
    append(log, "task.proposed", {
      version: taskVersion(packageOf(staged.checks, { ...task, checker: checker.checks }, brief)),
      taskId: task.taskId,
      session: "x-1",
      checker: checker.checks,
      task: requireJsonValue(task),
    });
  return present(proposalsOf(read(log)).at(-1)?.task);
}

it("grades tasks of an earlier log under the scoring program each was written for", async () => {
  const { log, reopen, tasks } = fixture();
  const task = admitLater(log, [16]);
  const replay = reopen();
  expect(publicView(task)).toEqual({
    taskId: task.taskId,
    family: task.family,
    publicInput: task.publicInput,
  });
  for (const [instance, correct] of [
    [present(tasks[0]), "11"],
    [task, "16"],
  ] as const)
    for (const [suffix, expected] of [
      ["", "pass"],
      [".0", "pass"],
      ["1", "fail"],
    ] as const)
      expect((await verified(replay.verify, instance, correct + suffix)).kind).toBe(expected);
  expect(replay.packages().get(present(proposalsOf(read(log))[0]).version)?.checks).not.toBe(
    replay.pack(present(tasks[0])).checks,
  );
});

it("applies canonical family release and decoded text/base64 input identity", async () => {
  const { log, ask } = fixture();
  const textPayload = {
    ...asked("sum", [2, 4, 6]),
    files: [
      { path: "notes.txt", text: "alpha\nbeta\n" },
      { path: "extra.txt", text: "gamma\n" },
    ],
  };
  await ask({
    add: [
      { family: "Survey", public_input: textPayload, hidden: null, ...handed("12") },
      { family: " survey ", public_input: asked("sum", [3, 4, 5]), hidden: null, ...handed("12") },
    ],
  });
  const firstId = present(proposalsOf(read(log))[0]?.taskId);
  await ask({ practice: [firstId] });
  expect(taskSets(read(log)).held).toHaveLength(0);
  expect(taskSets(read(log)).released).toHaveLength(2);
  const b64Dup = await ask({
    add: [
      {
        family: "OtherFamily",
        public_input: {
          ...asked("sum", [2, 4, 6]),
          files: [
            { path: "extra.txt", text: "gamma\n" },
            { path: "notes.txt", base64: Buffer.from("alpha\nbeta\n", "utf8").toString("base64") },
          ],
        },
        hidden: null,
        ...handed("12"),
      },
      { family: "SURVEY", public_input: asked("sum", [9, 1]), hidden: null, ...handed("10") },
    ],
  });
  expect(b64Dup).toContain("released for practice");
  const returned = proposalsOf(read(log)).at(-1);
  expect(returned?.family).toBe("SURVEY");
  expect(taskSets(read(log)).held).toEqual([present(returned?.version)]);
  expect(poolOf(read(log)).frontier).toEqual(taskSets(read(log)).held);
});

it("refuses a task of an earlier log whose scoring program is unknown or changed", () => {
  const { log, reopen } = fixture();
  const task = admitLater(log, [15]);
  const route = reopen();
  const history = read(log);
  const admitted = (patch: JsonObject) =>
    history.map((e) => (e.kind === "checker.admitted" ? { ...e, data: { ...e.data, ...patch } } : e));
  const unknown = reopen(history.filter((e) => e.kind !== "checker.admitted"));
  expect(() => unknown.pack(task)).toThrow("Unknown");
  expect(() => unknown.packages()).toThrow("Unknown");
  expect(() => reopen(admitted({ digest: "0".repeat(64) }))).toThrow("changed");
  const file = join(route.pack(task).checks, EVALUATOR_PY_FILE);
  writeFileSync(file, `${extension.evaluator} `);
  expect(() => route.pack(task)).toThrow("changed");
  expect(() => route.packages()).toThrow("changed");
  expect(() => reopen()).toThrow("changed");
});

it("allows retrying update_taskset after an open comparison interrupts batch commit", async () => {
  const { log, route, terms } = fixture();
  let interrupt = true;
  const verify: typeof route.verify = Object.assign(async (...args: Parameters<typeof route.verify>) => {
    if (interrupt) {
      interrupt = false;
      append(log, "comparison.started", { session: "c-mid", old: "h0", fresh: "h1", tasks: [] });
    }
    return route.verify(...args);
  }, route.verify);
  const desk = writing({ ...terms, limits: { ...terms.limits, puts: 1 }, verify }, undefined);
  const ask = async (args: JsonObject) =>
    JSON.stringify(await invoke(toolOf(desk, "update_taskset"), "test", args));
  await expect(ask({ add: [totals(44)] })).rejects.toThrow("comparison");
  append(log, "comparison.reported", { session: "c-mid", old: "h0", fresh: "h1", reading: "no-step" });
  expect(await ask({ add: [totals(45)] })).toContain("held out.");
});
