import { examine } from "../src/examiner/session.ts";
import { requireJsonValue } from "../src/meta/stable-json.ts";
import { openCampaign, settingAsked } from "../tools/campaign/campaign.ts";
import { runExamine } from "../tools/eval/examine.ts";
import { checkRows, programOnDisk } from "../tools/wri/rejections.ts";
import { grade } from "../tools/wri/drafted.ts";
import { checkpoint, type CheckpointRequest } from "../src/campaign/round.ts";
import { recordCondition, settingId } from "../src/kernel/condition.ts";
import { DEFAULT_LEVEL } from "../src/kernel/compare.ts";
import { EVALUATOR_FILE } from "../src/meta/bundle-layout.ts";
import { conditionOf } from "./helpers/logged-round.ts";
import { afterEach, expect, it } from "bun:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import type { AuditorConfig } from "../src/audit/auditor.ts";
import { writing } from "../src/examiner/write.ts";
import { liveChecker } from "../src/kernel/acceptance.ts";
import { proposalsOf } from "../src/kernel/history.ts";
import { append, read } from "../src/kernel/log.ts";
import { taskSets, taskVersion } from "../src/kernel/task.ts";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { basename, dirname, join } from "../src/meta/path.ts";
import { publicView } from "../src/solver/prompt.ts";
import { contractOf, readPack, stageExam, taskCheckers } from "../tools/campaign/exam.ts";
import { call, failed, finish, invoke, REPO, SOUND, toolOf } from "./helpers/examiner-seat.ts";
import { present } from "./helpers/matchers.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const draft = {
  ...SOUND,
  scope: "Compute the requested statistic.",
  rules: [
    { id: "R1", statement: "Report the specified statistic for the sample.", source: "Public commission" },
  ],
  checks: [
    { id: "check-product", rule: "R1", assertion: "The reported value matches the requested statistic." },
  ],
  evaluator: `export const checks = {"check-product": ({artifact,publicTask}) => {
  const {method, values} = publicTask.publicInput;
  if (!["sum","minimum","maximum"].includes(method)) return false;
  const total = values.reduce((a,b)=>a+b,0);
  return Number(artifact.answer) === (method === "sum"?total:method === "minimum"?Math.min(...values):Math.max(...values));
}};`,
  tasks: ["sum", "minimum", "maximum"].map((method) => ({
    family: method,
    publicInput: { method, values: [1, 3, 7] },
    hidden: null,
  })),
  accept: ["11", "1", "7"].map((answer, task) => ({ task, answer: { answer } })),
};
const sample = (n: number, family = "trend") => ({
  family,
  public_input: { method: "median", values: [n + 5, n, n - 1] },
  hidden: null,
});
const proposed = (n: number, family?: string) => ({ ...sample(n, family), answer: { answer: String(n) } });
const extension = {
  evaluator: `export const checks = {"check-product": ({artifact,publicTask}) => {
  const {method,values}=publicTask.publicInput;
  return method === "median" && Number(artifact.answer) === values.toSorted((a,b)=>a-b)[Math.floor(values.length/2)];
}};`,
  tasks: [sample(4), sample(9)],
  accept_controls: [4, 9].map((n, task) => ({ task, answer: { answer: String(n) } })),
  reject_controls: [{ task: 0, answer: { answer: "6" }, check: "check-product" }],
};

function scripted(
  responses = [
    call("write", { path: "work/ex-001/answer.json", content: '{"answer":"999"}' }),
    call("verify_dir", { task: "ex-001" }),
    call("record_draft_review", { verdict: "sound", findings: [], summary: "Wrong median rejected." }),
  ],
) {
  const faux = fauxProvider({
    models: [
      {
        id: "scripted-audit",
        contextWindow: 200000,
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      },
    ],
  });
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const reader: AuditorConfig = { model: faux.getModel(), effort: "medium", models: () => models };
  return reader;
}
function fixture({
  attended = false,
  reader = scripted(),
  admitted = ["check-product"],
  root = tmpdir(),
} = {}) {
  mkdirSync(root, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(root, "ana-methods-")));
  dirs.push(dir);
  const log = join(dir, "log.jsonl");
  const staged = stageExam(dir, draft);
  const { brief, tasks } = readPack(staged.bundle, staged.checks);
  const contract = contractOf(brief, draft.answerFormat);
  append(log, "campaign.opened", { attended, prompt: draft.scope });
  append(log, "exam.drafted", { session: "d-1", draft: requireJsonValue(draft) });
  append(log, "contract.frozen", {
    ...liveChecker(contract, { checks: staged.checks, tools: join(staged.bundle, ".toolchain") }),
    admitted,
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
    admitChecker: (source, signal) => route.admit(reader, REPO, source, signal),
  };
  const desk = writing(terms, undefined);
  const ask = async (args: JsonObject, name = "update_taskset") =>
    JSON.stringify(await invoke(toolOf(desk, name), "test", args));
  return { dir, log, route, ask, reopen, tasks, desk, terms };
}

it("admits a fourth method through update_taskset and reopens both programmes", async () => {
  const { log, route, ask, reopen, tasks } = fixture();
  const first = present(tasks[0]);
  const original = taskVersion(route.pack(first));
  expect(await ask({ add: [proposed(16)], checker: extension })).toContain("held out");
  const task = present(proposalsOf(read(log))[0]?.task);
  expect(task.checker).toBeString();
  expect(publicView(task)).toEqual({
    taskId: task.taskId,
    family: task.family,
    publicInput: task.publicInput,
  });
  expect((await route.verify({ ...publicView(task), hidden: task.hidden }, { answer: "16" })).kind).toBe(
    "fail",
  );
  expect(await ask({ add: [proposed(18, "prices")], checker: present(task.checker) })).toContain("held out");
  expect(taskSets(read(log)).held).toHaveLength(2);
  const cache = dirname(route.pack(task).checks);
  renameSync(cache, `${cache}-before-replay`);
  const replay = reopen();
  expect(taskVersion(replay.pack(first))).toBe(original);
  for (const [instance, correct] of [
    [first, 11],
    [task, 16],
  ] as const) {
    for (const [suffix, expected] of [
      ["", "pass"],
      [".0", "pass"],
      ["1", "fail"],
    ] as const) {
      expect((await replay.verify(instance, { answer: String(correct) + suffix })).kind).toBe(expected);
    }
  }
  expect(read(log).filter((e) => e.kind === "referee.draft")).toHaveLength(1);
});

it("uses the current verifier and admission after the Examiner wakes", async () => {
  const { desk, terms, ask, reopen, log } = fixture();
  const next = reopen();
  desk.ask({
    ...terms,
    id: "x-2",
    pack: next.pack,
    verify: next.verify,
    admitChecker: next.admit.bind(null, scripted(), REPO),
  });
  expect(await ask({ add: [proposed(16)], checker: extension })).toContain("held out");
  const checker = present(proposalsOf(read(log))[0]?.task?.checker);
  expect(await ask({ ...proposed(17), checker }, "try_answer")).toContain("passed");
  expect(await ask({ add: [sample(17)], checker: extension })).toContain("held out");
  expect(read(log).filter((e) => e.kind === "referee.draft")).toHaveLength(1);
});

it("keeps checker changes out of a registered draw and resumes both arms with the same task versions", async () => {
  const { log, ask, reopen } = fixture();
  const add = [10, 20, 30, 40].map((n) => ({
    family: "totals",
    public_input: { method: "sum", values: [n, 1] },
    hidden: null,
    answer: { answer: String(n + 1) },
  }));
  await ask({ add });
  await ask({ checker: extension, add: [50, 60, 70, 80].map((n) => proposed(n)) });
  const tasks = taskSets(read(log)).held;
  expect(tasks).toHaveLength(8);
  const answers = new Map(
    proposalsOf(read(log)).map(({ version, task }, i) => [
      version,
      { task: present(task), correct: String((i + 1) * 10 + (i < 4 ? 1 : 0)) },
    ]),
  );
  const good = { dir: REPO, digest: "correct" };
  const bad = { dir: REPO, digest: "wrong" };
  let calls = 0;
  let interrupted = false;
  function draw(id: string, swap = false): CheckpointRequest {
    const route = reopen();
    return {
      log,
      id,
      old: swap ? good : bad,
      fresh: swap ? bad : good,
      starter: bad,
      tasks,
      solves: 2,
      level: DEFAULT_LEVEL,
      defects: 2,
      concurrency: 1,
      setting: settingId(conditionOf("any", "any")),
      solve: async (version, harness, comparison) => {
        if (calls === 5 && !interrupted) {
          interrupted = true;
          throw new Error("interrupted");
        }
        const { task, correct } = present(answers.get(version));
        expect(taskVersion(route.pack(task))).toBe(version);
        const answer = { answer: harness.digest === good.digest ? correct : "0" };
        const result = await route.verify(task, answer);
        const ending =
          result.kind === "pass"
            ? { outcome: "pass" as const }
            : { outcome: "fail" as const, kind: "rejected" as const };
        const solve = `solve-${String(++calls)}`;
        append(log, "solve.started", {
          solve,
          condition: recordCondition(log, conditionOf(version, harness.digest)),
          comparison,
        });
        append(log, "verdict", { solve, task: task.taskId, answer, kind: result.kind });
        append(log, "solve.finished", { solve, ending });
        return { solve, ending };
      },
      auditor: async (solve) => {
        const ruling = "solver-fail" as const;
        append(log, "referee.finding", { solve, ruling });
        return {
          ruling,
          rule: "R1",
          field: "answer",
          check: null,
          reason: "Incorrect statistic",
          probes: [],
        };
      },
    };
  }
  await expect(checkpoint(draw("first"))).rejects.toThrow("interrupted");
  await expect(ask({ add: [proposed(99)], checker: extension })).rejects.toThrow("registered comparison");
  const resumed = await checkpoint(draw("first"));
  expect(resumed.reading).toBe("step");
  expect(resumed.scored).toMatchObject({ wins: 8, losses: 0, ties: 0 });
  expect(resumed.noise).toMatchObject({ wins: 0, losses: 0, ties: 8 });
  expect(calls).toBe(32);
  expect(await checkpoint(draw("reverse", true))).toMatchObject({
    reading: "no-step",
    scored: { wins: 0, losses: 8, ties: 0 },
  });
  expect((await checkpoint(draw("first"))).scored).toEqual(resumed.scored);
  expect(calls).toBe(64);
  const history = read(log);
  const digest = present(proposalsOf(history).find((p) => p.task?.checker !== undefined)?.task?.checker);
  const rows = checkRows(history, programOnDisk(log));
  expect(rows.join("\n")).toContain(`${digest.slice(0, 8)} 32`);
}, 30000);

it("fails closed on absent approval, failed controls, an unknown selector or changed rules", async () => {
  const add = [proposed(20)];
  await expect(fixture({ attended: true }).ask({ add, checker: extension })).rejects.toThrow("unattended");
  const { ask, log } = fixture();
  await expect(ask({ add, checker: "absent" })).rejects.toThrow("Unknown");
  await expect(ask({ add, checker: { ...extension, objective: { direction: "lower" } } })).rejects.toThrow();
  await expect(
    ask({
      add,
      checker: { ...extension, evaluator: extension.evaluator.replace('method === "median"', "false") },
    }),
  ).rejects.toThrow();
  expect(read(log).map((e) => e.kind)).toEqual(["campaign.opened", "exam.drafted", "contract.frozen"]);
});

it("binds witnesses to their checker and quarantines released work across selectors", async () => {
  const { log, ask } = fixture();
  await ask({ checker: extension, add: [proposed(15)] });
  const task = present(proposalsOf(read(log))[0]?.task);
  const checker = present(task.checker);
  await ask({ ...proposed(23), checker }, "try_answer");
  expect(await ask({ add: [sample(23)] })).toContain("passing try_answer");
  expect(await ask({ add: [sample(23)], checker })).toContain("held out");
  await ask({ practice: [task.taskId] });
  expect(taskSets(read(log)).released).toHaveLength(2);
  expect(await ask({ add: [proposed(24)], checker })).toContain("already released");
  expect(await ask({ add: [proposed(15, "renamed")], checker })).toContain("released for practice");
  expect(taskSets(read(log)).held).toHaveLength(0);
});

it("rejects a one-byte change on disk and requires the original audit on replay", async () => {
  const { log, route, ask, reopen } = fixture();
  await ask({ checker: extension, add: [proposed(15)] });
  const task = present(proposalsOf(read(log))[0]?.task);
  const history = read(log);
  expect(() => reopen(history.filter((e) => e.kind !== "referee.draft"))).toThrow("Unapproved");
  expect(() => reopen(history.filter((e) => e.kind !== "checker.admitted"))).toThrow("Unknown");
  expect(() =>
    reopen(
      history.map((e) => (e.kind === "task.proposed" ? { ...e, data: { ...e.data, checker: null } } : e)),
    ),
  ).toThrow("version");
  const file = join(route.pack(task).checks, EVALUATOR_FILE);
  writeFileSync(file, `${extension.evaluator} `);
  expect(() => route.pack(task)).toThrow("changed");
  expect(() => route.packages()).toThrow("changed");
  expect(() => reopen()).toThrow("changed");
});

it("requires both authorisation and an independent conclusive audit", async () => {
  const args = { checker: extension, add: [proposed(80)] };
  await expect(fixture({ admitted: [] }).ask(args)).rejects.toThrow("operator");
  const { ask, log } = fixture({ reader: scripted([failed("inconclusive")]) });
  await expect(ask(args)).rejects.toThrow();
  expect(read(log).some((e) => e.kind === "checker.admitted" || e.kind === "task.proposed")).toBe(false);
});

it("routes a scripted Examiner through the campaign API and regrades the held task after reopening", async () => {
  const { dir, log } = fixture({ root: join(REPO, ".ana", "d2") });
  const solver = { model: "claude/claude-opus-5-5", effort: "medium" } as const;
  const load = () => openCampaign({ name: basename(dir), solver });
  const examiner = scripted([call("update_taskset", { checker: extension, add: [proposed(25)] }), finish]);
  const campaign = await load();
  await runExamine({
    campaign,
    examiner: solver,
    id: "x-2",
    setting: settingAsked({}, null),
    checkerReviewer: scripted(),
    requireWitness: true,
    session: (request, sandbox) =>
      examine({ ...request, model: examiner.model, models: examiner.models }, sandbox),
  });
  const replay = await load();
  const version = present(taskSets(read(log)).held[0]);
  const task = present(replay.packages().get(version));
  expect(task.checks).not.toBe(replay.checks);
  const answer = join(dir, "test-answer.json");
  writeFileSync(answer, '{"answer":"25"}');
  const lines: string[] = [];
  await grade({
    log,
    answer,
    task: task.taskId,
    set: [],
    answers: undefined,
    solve: undefined,
    emit: (line) => {
      lines.push(line);
    },
  });
  expect(lines[0]).toBe("pass");
}, 30000);
