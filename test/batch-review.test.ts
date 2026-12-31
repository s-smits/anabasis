import { afterAll, describe, expect, it } from "bun:test";
import { getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { reviewBatch, reviewWritten, toReview } from "../src/audit/batch.ts";
import { practiceAdvice } from "../src/audit/practice-audit.ts";
import { fellShort } from "../src/campaign/room.ts";
import { keepAnswerFiles, textFiles } from "../src/kernel/answer-files.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { append, eventsOf, read } from "../src/kernel/log.ts";
import { proposalsOf } from "../src/kernel/solves.ts";
import { taskSets, taskVersion } from "../src/kernel/task.ts";
import type { Task, Verifier } from "../src/kernel/verify.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { asRecord, type JsonObject, textOf } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
import { scriptedModel } from "./helpers/fixture-pack.ts";
import { conditionOf } from "./helpers/logged-round.ts";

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
  ["referee.practice", { from: "practice-g-1-after-work", to: "builder", message: "A slow tool." }],
  ["comparison.reported", { session: "g-1" }],
] as const;
function plainTry(log: string, version: string, id: string, share: number | null, solve = `plain-${id}`) {
  const condition = { ...conditionOf(version, "starter-h"), side: "calibrate" as const };
  const under = hashJsonValue(condition);
  append(log, "condition.recorded", { id: under, condition: requireJsonValue(condition) });
  append(log, "solve.started", { solve, condition: under, comparison: "x-1", task: id });
  const files = textFiles([{ path: "span.txt", text: "eleven" }]);
  if (share !== null)
    append(log, "verdict", {
      solve,
      task: id,
      kind: "pass",
      answer: { files: ["span.txt"] },
      files: keepAnswerFiles(log, files).map((file) => ({ ...file })),
    });
  const ending = share === null ? { outcome: "fail", kind: "no-answer" } : { outcome: "pass" };
  append(log, "solve.finished", { solve, ending, turns: 4 });
  if (share !== null) append(log, "referee.marks", { solve, comparison: "x-1", share, marks: [] });
}
async function review(
  ids: readonly string[],
  steps: readonly Step[],
  options: {
    readonly idle?: number;
    readonly walled?: boolean;
    readonly budget?: { readonly dollars: number; readonly reserve: number };
    readonly shares?: Readonly<Record<string, number | null>>;
    readonly repaired?: boolean;
  } = {},
) {
  const { idle = 8, walled = false, budget, shares = {} } = options;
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
    const share = shares[id];
    if (options.repaired === true) append(log, "referee.repair", { task: id, from: "v-old", to: version });
    if (share !== undefined) plainTry(log, version, id, share);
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
    expect(said[0]).not.toContain("A slow tool");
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
    expect(batch.reviewed).toEqual([stands, bare]);
    expect(toReview(log, CONTRACT.objective)).toEqual([]);
    expect(practiceAdvice(events, "examiner")).toContain("Returned t-2 (family-t-2): The files give");
    expect(practiceAdvice(events, "examiner")).not.toContain("A slow tool.");
    expect(practiceAdvice(events, "builder")).toBe("A slow tool.");
  });

  it("shows the plain agent's work where it fell short, and keeps such a task only with the error in that work named", async () => {
    const shares = { "t-1": 0.4, "t-2": 0.5, "t-3": 0.95, "t-4": null };
    const [report, error] = ["Three hold.", "It left out the last bay: 12 metres, as my script shows."];
    const ruled = (...tasks: readonly string[]): Step => [
      "finish_review",
      { report, plainErrors: tasks.map((task) => ({ task, error })) },
    ];
    const { said, tools, events, batch, versions } = await review(
      Object.keys(shares),
      [
        ["bash", { command: "ls case/*/plain; cat case/t-1/plain/span.txt" }],
        ["finish_review", { report }],
        ["set_aside", { task: "t-2", why: "Its key contradicts the drawing." }],
        ruled("t-1"),
        ruled("t-1", "t-3", "t-4"),
      ],
      { shares, walled: true },
    );
    expect(said[0]).toContain("t-1: valid");
    expect(said[0]).toContain("t-4: no valid answer");
    expect(said[0]).not.toContain("t-3: valid");
    expect(said[1]).toContain("eleven");
    expect(said[1]).toContain("case/t-4/plain");
    expect(said[1]).not.toContain("case/t-3/plain");
    expect(said[2]).toContain("what the plain agent got wrong in t-1, t-2, t-4");
    expect(said[4]).toContain("what the plain agent got wrong in t-4");
    expect(tools.has("set_aside")).toBe(true);
    expect(batch).toMatchObject({ returned: 1, plainErrors: { "t-1": error, "t-4": error }, to: "examiner" });
    expect(batch?.message).toMatch(
      /^The plain agent went wrong in t-1 .*last bay.*\nReturned t-2 .*\nThe plain agent went wrong in t-4 .*last bay.*\nThree hold\.$/u,
    );
    expect(taskSets(events).held).toEqual(versions.filter((_, at) => at !== 1));
  });

  it("takes a repair as the answer to a gap, and looks again once the plain agent falls short on the repaired task", async () => {
    const [shares, better] = [{ "t-1": 0.4 }, { span: 12, points: pointsOf(7) }];
    const repaired = taskVersion(pack(taskOf("t-1", better)));
    const mend: readonly Step[] = [
      edited("t-1", better),
      ["repair_task", { task: "t-1", why: "The key left out the last bay." }],
    ];
    const plainErrors = [{ task: "t-1", error: "It also took the wrong rate." }];
    const named: Step = ["finish_review", { report: "Holds now.", plainErrors }];
    for (const [end, share, again] of [
      [FINISH, 0.5, [repaired]],
      [named, 0.5, [repaired]],
      [named, 0.95, []],
    ] as const) {
      const { log, events, batch } = await review(["t-1"], [...mend, end], { shares });
      expect(batch).toMatchObject({ reviewed: [], repaired: 1, returned: 0 });
      expect(taskSets(events).held).toEqual([repaired]);
      expect(toReview(log, CONTRACT.objective)).toEqual([]);
      plainTry(log, repaired, "t-1", share, "plain-again");
      expect(toReview(log, CONTRACT.objective)).toEqual([...again]);
    }
    const second = { shares, repaired: true };
    const back = await review(
      ["t-1"],
      [...mend, ["set_aside", { task: "t-1", why: "Two sound specialists differ." }], FINISH],
      second,
    );
    expect(back.said[0]).toContain("repaired before: keep it or set it aside");
    expect(back.said[2]).toContain("t-1 was repaired before, and the plain agent still fell short");
    expect(back.batch).toMatchObject({ reviewed: [], repaired: 0, returned: 1 });
    const kept = await review(["t-1"], [named], second);
    expect(kept.batch).toMatchObject({ reviewed: kept.versions, returned: 0 });
    const blank = [{ task: "t-1", error: "  " }];
    const empty = await review(
      ["t-1"],
      [["finish_review", { report: "Holds.", plainErrors: blank }], FINISH],
      { shares },
    );
    expect(empty.said[1]).toContain("what the plain agent got wrong in t-1");
  });

  it("returns a task whose gap nobody explained before the review ran out", async () => {
    const { events, batch, versions } = await review(["t-1"], [], { idle: 200, shares: { "t-1": 0.4 } });
    expect(batch).toMatchObject({ reviewed: [], returned: 1 });
    expect(textOf(batch.message)).toContain("Nobody could show what the plain agent got wrong");
    expect(taskSets(events).held).toEqual([]);
    const solved = await review(["t-1"], [], { idle: 200, shares: { "t-1": 0.95 } });
    expect(solved.batch).toMatchObject({ reviewed: [], returned: 1 });
    expect(versions).toEqual(solved.versions);
  });

  it("refuses repair_task when case/<task>/task.json is replaced with a symlink outside the workspace", async () => {
    const { said, batch, versions } = await review(
      ["t-1"],
      [
        ["bash", { command: "rm -f case/t-1/task.json && ln -s /etc/hosts case/t-1/task.json" }],
        ["repair_task", { task: "t-1", why: "Symlink escape attempt." }],
        FINISH,
      ],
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
    expect(toReview(log, CONTRACT.objective)).toEqual(versions);

    const better = { span: 12, points: pointsOf(7) };
    const repair: Step = ["repair_task", { task: "t-1", why: "Added the missing consequence." }];
    const cut = await review(["t-1", "t-2"], [edited("t-1", better), repair], { idle: 200 });
    expect(cut.batch).toMatchObject({ reviewed: [], repaired: 1 });
    expect(toReview(cut.log, CONTRACT.objective)).toEqual(cut.versions.slice(1));
    const mended = await review(["t-1"], [edited("t-1", better), repair], { idle: 200 });
    expect(mended.batch).toMatchObject({ reviewed: [], repaired: 1, returned: 0 });
    expect(taskSets(mended.events).held).toEqual([taskVersion(pack(taskOf("t-1", better)))]);
    const alone = await review(["t-1"], [], { idle: 200 });
    expect(alone.batch).toMatchObject({ reviewed: [], returned: 1 });
    expect(textOf(alone.batch.message)).toContain("before anybody had finished attacking this task");
    const lowBudget = await review(["t-1"], [], { budget: { dollars: 2, reserve: 3 } });
    expect(lowBudget.events.slice(lowBudget.before)).toEqual([]);
    expect(toReview(lowBudget.log, CONTRACT.objective)).toEqual(lowBudget.versions);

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

    let asked = 0;
    const third = async (open: readonly string[]) => {
      asked += 1;
      append(log, "referee.batch", { reviewed: asked >= 3 ? [...open] : [], returned: 0 });
    };
    expect(await reviewWritten({ log, objective: CONTRACT.objective }, third)).toBe(true);
    expect(asked).toBe(4);
    expect([
      await reviewWritten({ log, objective: CONTRACT.objective }, third),
      await reviewWritten({ log, objective: CONTRACT.objective }, undefined),
    ]).toEqual([false, false]);
    append(log, "task.proposed", {
      version: "v-new",
      taskId: "t-3",
      session: "x-1",
      task: { ...taskOf("t-3") },
    });
    append(log, "task.gate", { version: "v-new", gate: 1, outcome: "passed" });
    const never = async () => {
      asked += 1;
    };
    asked = 0;
    await expect(reviewWritten({ log, objective: CONTRACT.objective }, never)).rejects.toThrow(
      "could not read 1 new task in 3 tries",
    );
    expect(asked).toBe(3);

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
    const running = reviewWritten({ log: tightLog, objective: CONTRACT.objective }, async (open) => {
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
    expect(toReview(tightLog, CONTRACT.objective).length).toBe(5);

    const cheapTightLog = join(mkdtempSync(join(root, "cheap-tight-")), "log.jsonl");
    append(cheapTightLog, "campaign.opened", { budget: { dollars: 10, reserve: 4 } });
    for (let i = 0; i < 16; i += 1) {
      const version = `v-cheap-${String(i)}`;
      append(cheapTightLog, "task.proposed", { version, taskId: `tc-${String(i)}`, session: "x-1" });
      append(cheapTightLog, "task.gate", { version, gate: 1, outcome: "passed" });
    }
    let cheapConcurrent = 0;
    let cheapPeak = 0;
    await reviewWritten({ log: cheapTightLog, objective: CONTRACT.objective }, async (open) => {
      cheapConcurrent += 1;
      cheapPeak = Math.max(cheapPeak, cheapConcurrent);
      await Promise.resolve();
      cheapConcurrent -= 1;
      append(cheapTightLog, "referee.batch", { reviewed: [...open], returned: 0 });
      append(cheapTightLog, "solve.finished", { billed: 0.2 });
    });
    expect(cheapPeak).toBeLessThanOrEqual(2);
    expect(toReview(cheapTightLog, CONTRACT.objective)).toEqual([]);
  });

  it("keeps code-gated room and review state across a points-only repair, but re-screens a key edit", async () => {
    const hybrid: Contract = {
      ...CONTRACT,
      objective: {
        quantity: "quality",
        direction: "higher",
        scale: "unit",
        items: [
          { id: "value", kind: "code", weight: 1 },
          { id: "use", kind: "judge", criterion: "The recipient can act on the span at once." },
        ],
      },
    };
    const log = join(mkdtempSync(join(root, "hybrid-")), "log.jsonl");
    const versions = ["t-1", "t-2"].map((id) => {
      const task = taskOf(id);
      const version = taskVersion(pack(task));
      append(log, "task.proposed", { version, taskId: id, session: "x-1", task: { ...task } });
      append(log, "task.feasible", {
        version,
        session: "x-1",
        answer: { files: ["span.txt"] },
        files: keepAnswerFiles(log, textFiles([{ path: "span.txt", text: "12" }])).map((file) => ({
          ...file,
        })),
        objective: 1,
      });
      append(log, "task.gate", { version, gate: 1, outcome: "passed" });
      const condition = { ...conditionOf(version, "starter-h"), side: "calibrate" as const };
      const under = hashJsonValue(condition);
      const solve = `plain-${id}`;
      append(log, "condition.recorded", { id: under, condition: requireJsonValue(condition) });
      append(log, "solve.started", { solve, condition: under, comparison: "x-1", task: id });
      append(log, "verdict", {
        solve,
        task: id,
        kind: "pass",
        objective: 0.5,
        scores: { value: 0.5 },
        answer: { files: ["span.txt"] },
        files: keepAnswerFiles(log, textFiles([{ path: "span.txt", text: "eleven" }])).map((file) => ({
          ...file,
        })),
      });
      append(log, "solve.finished", { solve, ending: { outcome: "pass" }, turns: 4 });
      append(log, "referee.marks", { solve, comparison: "x-1", share: 1, marks: [] });
      return version;
    });
    const pointsOnlyHidden = { span: 12, points: pointsOf(8) };
    const keyEditedHidden = { span: 12, keyNote: "adjusted", points: pointsOf(7) };
    const said: string[] = [];
    const reader = scriptedModel(
      (
        [
          edited("t-1", pointsOnlyHidden),
          ["repair_task", { task: "t-1", why: "Split bundled points." }],
          edited("t-2", keyEditedHidden),
          ["repair_task", { task: "t-2", why: "Adjusted hidden key." }],
          FINISH,
          [
            "finish_review",
            {
              report: "t-1 keeps its plain shortfall after points split; t-2 needs a fresh try.",
              plainErrors: [{ task: "t-1", error: "Plain missed the second term; recomputed loss is 0.5." }],
            },
          ],
        ] as const
      ).map((step) => ({
        wait: async (context: TranscriptContext) => {
          said.push(JSON.stringify(context.messages.at(-1)?.content));
          return step;
        },
      })),
    );
    await reviewBatch(
      { ...reader, effort: "medium", sleep: async () => {} },
      { log, contract: hybrid, checks, verify, pack, prompt: "Build a harness." },
      versions,
    );
    expect(said[5]).toContain("plainErrors");
    expect(said[5]).toContain("t-1");
    expect(said[5]).not.toContain("t-2");
    const events = read(log);
    const repairs = eventsOf(events, "referee.repair").map(({ event: { data } }) => data);
    const repairedT1 = taskVersion(pack(taskOf("t-1", pointsOnlyHidden)));
    const repairedT2 = taskVersion(pack(taskOf("t-2", keyEditedHidden)));
    expect(repairs).toMatchObject([
      { task: "t-1", to: repairedT1, pointsOnly: true },
      { task: "t-2", to: repairedT2 },
    ]);
    expect(repairs[1]?.pointsOnly).toBeUndefined();
    expect(events.at(-1)?.data.reviewed).toEqual([repairedT1]);
    expect(toReview(log, hybrid.objective)).toEqual([]);
    const short = fellShort(events, hybrid.objective);
    expect(short.get(repairedT1)).toBe("plain-t-1");
    expect(short.has(repairedT2)).toBe(false);
  });
});
