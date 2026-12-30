import { afterEach, expect, it } from "bun:test";
import { assertContinuable } from "../src/campaign/opening.ts";
import { writing } from "../src/examiner/write.ts";
import { liveChecker } from "../src/kernel/acceptance.ts";
import { append, read } from "../src/kernel/log.ts";
import { poolOf } from "../src/kernel/reports.ts";
import { proposalsOf } from "../src/kernel/solves.ts";
import { taskSets } from "../src/kernel/task.ts";
import { EVALUATOR_FILE } from "../src/meta/bundle-layout.ts";
import { requireJsonValue } from "../src/meta/digest.ts";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { contractOf, readPack, stageExam, taskCheckers } from "../tools/campaign/exam.ts";
import { AIM, control, HANDED, handed, invoke, pythonCheck, SOUND, toolOf } from "./helpers/examiner-seat.ts";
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

const totals = (n: number) => ({
  family: "totals",
  public_input: asked("sum", [n, 1]),
  hidden: null,
  aim: AIM,
  ...handed(String(n + 1)),
});

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ana-methods-")));
  dirs.push(dir);
  const log = join(dir, "log.jsonl");
  const staged = stageExam(dir, draft);
  const { brief, tasks } = readPack(staged.bundle, staged.checks);
  const contract = contractOf(brief);
  append(log, "campaign.opened", { attended: false, prompt: draft.scope, freshIncumbent: true });
  append(log, "exam.drafted", { session: "d-1", draft: requireJsonValue(draft) });
  append(log, "contract.frozen", {
    ...liveChecker(contract, { checks: staged.checks, tools: join(staged.bundle, ".toolchain") }),
    admitted: ["check-product"],
  });
  const reopen = () => taskCheckers({ ...staged, log });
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

it("refuses continuation for historical later-admitted checkers while keeping base-checker reads and rejecting tampered evaluators", () => {
  const { log, route, reopen, tasks } = fixture();
  const task = present(tasks[0]);
  append(log, "checker.admitted", { digest: "0".repeat(64), source: {} });
  const withAdmitted = read(log);
  expect(() => assertContinuable(withAdmitted)).toThrow("later-admitted checkers");
  expect(reopen().pack(task).taskId).toBe(task.taskId);
  expect(() => route.pack({ ...task, checker: "0".repeat(64) })).toThrow("Unknown or changed");
  writeFileSync(join(route.pack(task).checks, EVALUATOR_FILE), `${draft.evaluator} `);
  expect(() => route.pack(task)).toThrow("Unknown or changed");
  expect(() => route.packages()).toThrow("Unknown or changed");
});

it("blocks re-adding released public inputs across text and base64 encodings", async () => {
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
      { family: "Survey", public_input: textPayload, hidden: null, aim: AIM, ...handed("12") },
      { family: " survey ", public_input: asked("sum", [3, 4, 5]), hidden: null, aim: AIM, ...handed("12") },
    ],
  });
  const versions = proposalsOf(read(log)).map(({ version }) => version);
  append(log, "task.state", { versions, state: "released" });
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
        aim: AIM,
        ...handed("12"),
      },
      { family: "SURVEY", public_input: asked("sum", [9, 1]), hidden: null, aim: AIM, ...handed("10") },
    ],
  });
  expect(b64Dup).toContain("released for practice");
  const returned = proposalsOf(read(log)).at(-1);
  expect(returned?.family).toBe("SURVEY");
  expect(taskSets(read(log)).held).toEqual([present(returned?.version)]);
  expect(poolOf(read(log)).frontier).toEqual(taskSets(read(log)).held);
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
