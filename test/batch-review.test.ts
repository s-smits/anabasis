import { afterAll, describe, expect, it } from "bun:test";
import { getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { reviewBatch, reviewWritten, toReview } from "../src/audit/batch.ts";
import { practiceAdvice } from "../src/audit/practice-audit.ts";
import { keepAnswerFiles, textFiles } from "../src/kernel/answer-files.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { append, read } from "../src/kernel/log.ts";
import { proposalsOf } from "../src/kernel/solves.ts";
import { taskSets, taskVersion } from "../src/kernel/task.ts";
import type { Task, Verifier } from "../src/kernel/verify.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { asRecord, type JsonObject, textOf } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { scriptedModel } from "./helpers/fixture-pack.ts";

const root = mkdtempSync(join(tmpdir(), "ana-batch-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const checks = join(root, "checks");
mkdirSync(checks);
writeFileSync(
  join(checks, "brief.json"),
  JSON.stringify({
    correctnessContract: "check-program/v1",
    truthChecks: [{ id: "span", citedDecisionIds: ["R1"], execution: {} }],
  }),
);
writeFileSync(join(checks, "evaluator.py"), "CHECKS = {}\n");

const CONTRACT: Contract = {
  conventions: "",
  rules: [{ id: "R1", statement: "Name the span." }],
  scope: "Spans.",
  objective: {
    quantity: "quality",
    direction: "higher",
    scale: "unit",
    items: [{ id: "use", kind: "judge", criterion: "The recipient can act on the span at once." }],
  },
};
const pointsOf = (count: number) =>
  Array.from({ length: count }, (_, at) => ({
    point: `Point ${String(at + 1)}`,
    shown: "The memo says so.",
    source: "input",
    weight: 1,
  }));
const HIDDEN = { span: 12, points: pointsOf(6) };
const taskOf = (taskId: string, hidden: JsonObject = HIDDEN): Task => ({
  taskId,
  family: `family-${taskId}`,
  publicInput: { brief: "Name the span.", load: taskId },
  hidden,
});
const pack = (task: Task) => ({ ...task, ruleIds: ["R1"], checks });
const verify: Verifier = async (task, _answer, _signal, files) => {
  const span = asRecord(task.hidden)?.span;
  if (span === -1) return { kind: "faulty", check: "span", reason: "bad hidden key" };
  if (span === -2) return { kind: "non-result", reason: "sandbox busy" };
  if (span === -3) return { kind: "pass" };
  return files?.[0]?.text === JSON.stringify(span) ? { kind: "pass" } : { kind: "fail", blocking: ["span"] };
};

type Step = readonly [string, JsonObject] | { readonly error: string };
const HEARD = [
  ["referee.practice", { from: "practice-g-1-after-exam", to: "examiner", message: "An old fault." }],
  ["comparison.reported", { session: "g-1" }],
  ["referee.practice", { from: "practice-g-1-after-work", to: "both", message: "A slow tool." }],
  ["referee.practice", { from: "practice-g-1-after-exam", to: "examiner", message: "Keys give it away." }],
  ["comparison.reported", { session: "g-1" }],
] as const;
async function review(
  ids: readonly string[],
  steps: readonly Step[],
  mayReturn = true,
  options: {
    readonly idle?: number;
    readonly walled?: boolean;
    readonly budget?: { readonly dollars: number; readonly reserve: number };
  } = {},
) {
  const { idle = 8, walled = false, budget } = options;
  const log = join(mkdtempSync(join(root, "log-")), "log.jsonl");
  if (budget !== undefined) append(log, "campaign.opened", { budget });
  for (const [kind, data] of HEARD) append(log, kind, data);
  const versions = ids.map((id) => {
    const version = taskVersion(pack(taskOf(id)));
    append(log, "task.proposed", { version, taskId: id, session: "x-1", task: { ...taskOf(id) } });
    if (id !== "bare")
      append(log, "task.feasible", {
        version,
        session: "x-1",
        answer: { files: ["span.txt"] },
        files: keepAnswerFiles(log, textFiles([{ path: "span.txt", text: "12" }])).map((file) => ({
          ...file,
        })),
        objective: 1,
      });
    else
      append(log, "verdict", {
        solve: "s-bare",
        task: id,
        kind: "pass",
        answer: { files: ["span.txt"] },
        files: keepAnswerFiles(log, textFiles([{ path: "span.txt", text: "12" }])).map((file) => ({
          ...file,
        })),
      });
    append(log, "task.gate", { version, gate: 1, outcome: "passed" });
    return version;
  });
  const before = read(log).length;
  const said: string[] = [];
  const tools = new Set<string>();
  const reader = scriptedModel(
    steps.map((step) => ({
      wait: async (context: TranscriptContext) => {
        for (const { name } of getCurrentTools(context.messages) ?? []) tools.add(name);
        said.push(JSON.stringify(context.messages.at(-1)?.content));
        return step;
      },
    })),
    idle,
  );
  await reviewBatch(
    { ...reader, effort: "medium", sleep: async () => {} },
    {
      log,
      contract: CONTRACT,
      checks,
      verify,
      pack,
      prompt: "Build a harness.",
      ...(walled ? { sandbox: { repoRoot: resolve(import.meta.dir, ".."), network: false } } : {}),
    },
    versions,
    mayReturn,
  );
  const events = read(log);
  return { log, versions, before, said, tools, events, batch: events.at(-1)?.data ?? {} };
}
const edited = (id: string, hidden: JsonObject): Step => [
  "write",
  { path: `case/${id}/task.json`, content: JSON.stringify({ ...taskOf(id, hidden) }) },
];
const FINISH: Step = ["finish_review", { report: "Two of three tasks hold." }];

describe("the Auditor's review of new tasks", () => {
  it("keeps a repair that passes the gate and the author's answer, and returns what no repair saves", async () => {
    const better = { span: 12, points: pointsOf(7) };
    const repair: Step = ["repair_task", { task: "t-1", why: "Added the missing consequence." }];
    const { log, versions, said, events, batch } = await review(
      ["t-1", "t-2", "t-3", "bare"],
      [
        repair,
        edited("t-1", { span: 12, points: pointsOf(2) }),
        repair,
        edited("t-1", { span: 13, points: pointsOf(6) }),
        repair,
        edited("t-1", { span: -1, points: pointsOf(6) }),
        repair,
        edited("t-1", { span: -2, points: pointsOf(6) }),
        repair,
        edited("t-1", { span: -3, points: pointsOf(6) }),
        repair,
        edited("t-1", better),
        repair,
        ["set_aside", { task: "t-2", why: "The files give the decision away." }],
        ["repair_task", { task: "t-9", why: "Unknown." }],
        FINISH,
      ],
    );
    expect(said[0]).toContain("Keys give it away.");
    expect(said[0]).not.toMatch(/An old fault|A slow tool/u);
    expect(said[1]).toContain("has not changed");
    expect(said[3]).toContain("holds 2 points");
    expect(said[5]).toContain("no longer passes");
    expect(said[7]).toContain("could not check the author's answer (faulty span: bad hidden key)");
    expect(said[7]).not.toContain("no longer passes");
    expect(said[9]).toContain("could not check the author's answer (non-result sandbox busy)");
    expect(said[11]).toContain("A submission without any file passes the checks.");
    expect(said[13]).toContain("The checks pass. Nobody has marked the points.");
    expect(said[13]).toContain("verify_dir now scores t-1 your way");
    expect(said[15]).toContain("unknown task t-9; choose one of t-1, t-2, t-3");
    const repaired = taskVersion(pack(taskOf("t-1", better)));
    const [old = "", returned = "", stands = "", bare = ""] = versions;
    const sets = taskSets(events);
    expect(new Set(sets.held)).toEqual(new Set([repaired, stands, bare]));
    expect(proposalsOf(events).at(-1)).toMatchObject({ version: repaired, taskId: "t-1", session: "x-1" });
    expect(
      events.flatMap(({ kind, data }) =>
        kind === "task.state" && data.state === "refused" ? [textOf(data.version)] : [],
      ),
    ).toEqual([old, returned]);
    expect(batch).toMatchObject({ repaired: 1, returned: 1, probes: 0, to: "examiner" });
    expect(batch.reviewed).toEqual([repaired, stands, bare]);
    expect(toReview(log)).toEqual([]);
    expect(practiceAdvice(events, "examiner")).toContain("Returned t-2 (family-t-2): The files give");
    expect(practiceAdvice(events, "examiner")).not.toContain("A slow tool.");
    expect(practiceAdvice(events, "builder")).toBe("A slow tool.");
  });

  it("offers no return once the Examiner has replaced tasks", async () => {
    const { tools, events, batch, versions } = await review(["t-1"], [FINISH], false);
    expect([tools.has("repair_task"), tools.has("set_aside")]).toEqual([true, false]);
    expect(batch).toMatchObject({ reviewed: versions, repaired: 0, returned: 0 });
    expect(taskSets(events).held).toEqual(versions);
  });

  it("refuses repair_task when case/<task>/task.json is replaced with a symlink outside the workspace", async () => {
    const { said, batch, versions } = await review(
      ["t-1"],
      [
        ["bash", { command: "rm -f case/t-1/task.json && ln -s /etc/hosts case/t-1/task.json" }],
        ["repair_task", { task: "t-1", why: "Symlink escape attempt." }],
        FINISH,
      ],
      false,
      { walled: true },
    );
    expect(said[2]).toContain("links outside the audit workspace");
    expect(batch).toMatchObject({ reviewed: versions, repaired: 0, returned: 0 });
  });

  it("leaves unread what a lost provider kept from the Auditor, asks again, and stops after three tries", async () => {
    const lost = Array.from({ length: 3 }, (): Step => ({ error: "529 overloaded_error" }));
    const { log, batch, versions } = await review(["t-1", "t-2"], lost);
    expect(batch).toMatchObject({ reviewed: [], repaired: 0, returned: 0 });
    expect(batch.error).toContain("529");
    expect(toReview(log)).toEqual(versions);

    const better = { span: 12, points: pointsOf(7) };
    const repair: Step = ["repair_task", { task: "t-1", why: "Added the missing consequence." }];
    const cut = await review(["t-1", "t-2"], [edited("t-1", better), repair], true, { idle: 200 });
    expect(cut.batch.reviewed).toEqual([taskVersion(pack(taskOf("t-1", better)))]);
    expect(toReview(cut.log)).toEqual(cut.versions.slice(1));
    const alone = await review(["t-1"], [], true, { idle: 200 });
    expect(alone.batch.reviewed).toEqual(alone.versions);
    const lowBudget = await review(["t-1"], [], true, { budget: { dollars: 2, reserve: 3 } });
    expect(lowBudget.events.slice(lowBudget.before)).toEqual([]);
    expect(toReview(lowBudget.log)).toEqual(lowBudget.versions);

    const again = await review(
      ["t-1", "t-2"],
      [
        edited("t-1", better),
        ["set_aside", { task: "t-2", why: "The files give the decision away." }],
        { error: "529" },
        repair,
        FINISH,
      ],
    );
    expect(again.said.at(-1)).toContain("has not changed");
    expect(again.batch).toMatchObject({ reviewed: again.versions, repaired: 0, returned: 0 });

    const repairedThenLost = await review(
      ["t-1", "t-2"],
      [edited("t-1", better), repair, { error: "529" }, repair, FINISH],
    );
    expect(repairedThenLost.said.at(-1)).toContain("has not changed");
    expect(repairedThenLost.batch).toMatchObject({
      reviewed: repairedThenLost.versions,
      repaired: 0,
      returned: 0,
    });
    expect(taskSets(repairedThenLost.events).held).toEqual(repairedThenLost.versions);

    const asked: boolean[] = [];
    const third = async (open: readonly string[], mayReturn: boolean) => {
      asked.push(mayReturn);
      append(log, "referee.batch", { reviewed: asked.length >= 3 ? [...open] : [], returned: 0 });
    };
    expect(await reviewWritten(log, third)).toBe(true);
    expect(asked).toEqual([true, true, true, true]);
    expect([await reviewWritten(log, third), await reviewWritten(log, undefined)]).toEqual([false, false]);
    append(log, "task.proposed", {
      version: "v-new",
      taskId: "t-3",
      session: "x-1",
      task: { ...taskOf("t-3") },
    });
    append(log, "task.gate", { version: "v-new", gate: 1, outcome: "passed" });
    const never = async (_: readonly string[], mayReturn: boolean) => {
      asked.push(mayReturn);
    };
    const unread = async (mayReturn: boolean) => {
      await expect(reviewWritten(log, never)).rejects.toThrow("could not read 1 new task in 3 tries");
      expect(asked.splice(0)).toEqual([mayReturn, mayReturn, mayReturn]);
    };
    asked.splice(0);
    await unread(true);
    append(log, "referee.batch", { reviewed: [], returned: 1 });
    await unread(true);
    append(log, "exam.finished", { session: "x-2" });
    await unread(true);
    append(log, "referee.batch", { reviewed: ["v-new"], returned: 0 });
    append(log, "task.proposed", {
      version: "v-later",
      taskId: "t-4",
      session: "x-2",
      task: { ...taskOf("t-4") },
    });
    append(log, "task.gate", { version: "v-later", gate: 1, outcome: "passed" });
    await unread(false);
    append(log, "build.checkpoint", { session: "b-2", harness: "h-2" });
    await unread(true);
    append(log, "referee.batch", { reviewed: ["v-later"], returned: 0 });
    for (const [version, taskId, session] of [
      ["v-old", "t-5", "x-1"],
      ["v-late", "t-6", "x-2"],
    ] as const) {
      append(log, "task.proposed", { version, taskId, session, task: { ...taskOf(taskId) } });
      append(log, "task.gate", { version, gate: 1, outcome: "passed" });
      if (version === "v-old") append(log, "referee.batch", { reviewed: [], returned: 1 });
    }
    const groups: (readonly [readonly string[], boolean])[] = [];
    await reviewWritten(log, async (open, mayReturn) => {
      groups.push([open, mayReturn]);
      append(log, "referee.batch", { reviewed: [...open], returned: 0 });
    });
    expect(groups).toEqual([
      [["v-old"], true],
      [["v-late"], false],
    ]);

    const tightLog = join(mkdtempSync(join(root, "tight-")), "log.jsonl");
    append(tightLog, "campaign.opened", { budget: { dollars: 10, reserve: 4 } });
    for (let i = 0; i < 15; i += 1) {
      const version = `v-tight-${String(i)}`;
      append(tightLog, "task.proposed", { version, taskId: `t-${String(i)}`, session: "x-1" });
      append(tightLog, "task.gate", { version, gate: 1, outcome: "passed" });
    }
    let concurrent = 0;
    let peak = 0;
    let twoStarted = () => {};
    const ready = new Promise<void>((done) => {
      twoStarted = done;
    });
    const gates: (() => void)[] = [];
    const running = reviewWritten(tightLog, async (open) => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await new Promise<void>((done) => {
        gates.push(done);
        if (gates.length === 2) twoStarted();
      });
      concurrent -= 1;
      append(tightLog, "referee.batch", { reviewed: [...open], returned: 0 });
      append(tightLog, "solve.finished", { billed: 4 });
    });
    await ready;
    await Promise.resolve();
    expect(peak).toBe(2);
    while (gates.length > 0) gates.shift()?.();
    await running;
    expect(toReview(tightLog).length).toBe(5);

    const cheapTightLog = join(mkdtempSync(join(root, "cheap-tight-")), "log.jsonl");
    append(cheapTightLog, "campaign.opened", { budget: { dollars: 10, reserve: 4 } });
    for (let i = 0; i < 16; i += 1) {
      const version = `v-cheap-${String(i)}`;
      append(cheapTightLog, "task.proposed", { version, taskId: `tc-${String(i)}`, session: "x-1" });
      append(cheapTightLog, "task.gate", { version, gate: 1, outcome: "passed" });
    }
    let cheapConcurrent = 0;
    let cheapPeak = 0;
    await reviewWritten(cheapTightLog, async (open) => {
      cheapConcurrent += 1;
      cheapPeak = Math.max(cheapPeak, cheapConcurrent);
      await Promise.resolve();
      cheapConcurrent -= 1;
      append(cheapTightLog, "referee.batch", { reviewed: [...open], returned: 0 });
      append(cheapTightLog, "solve.finished", { billed: 0.2 });
    });
    expect(cheapPeak).toBeLessThanOrEqual(2);
    expect(toReview(cheapTightLog)).toEqual([]);
  });
});
