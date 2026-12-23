import {
  calibrationsOf,
  countedSolves,
  proposalsOf,
  recordCondition,
  settingId,
} from "../src/kernel/solves.ts";
import { afterEach, expect, it } from "bun:test";
import { createModels, fauxProvider, type FauxResponseStep } from "@earendil-works/pi-ai";
import type { AuditorConfig } from "../src/audit/auditor.ts";
import { admittedExtensions } from "../src/examiner/draft.ts";
import { checkpoint, type CheckpointRequest } from "../src/campaign/round.ts";
import { examine } from "../src/examiner/session.ts";
import { writing } from "../src/examiner/write.ts";
import { liveChecker } from "../src/kernel/acceptance.ts";
import { DEFAULT_LEVEL } from "../src/kernel/compare.ts";
import { append, read } from "../src/kernel/log.ts";
import { taskSets, taskVersion } from "../src/kernel/task.ts";
import type { Task, Verifier } from "../src/kernel/verify.ts";
import { EVALUATOR_PY_FILE } from "../src/meta/bundle-layout.ts";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { basename, dirname, join } from "../src/meta/path.ts";
import { requireJsonValue } from "../src/meta/digest.ts";
import { publicView } from "../src/solver/prompt.ts";
import { openCampaign, settingAsked } from "../tools/campaign/campaign.ts";
import { contractOf, readPack, stageExam, taskCheckers } from "../tools/campaign/exam.ts";
import { runExamine } from "../tools/eval/examine.ts";
import { grade } from "../tools/wri/drafted.ts";
import { checkRows, programOnDisk } from "../tools/wri/rejections.ts";
import {
  answered,
  call,
  control,
  failed,
  finish,
  HANDED,
  handed,
  invoke,
  pythonCheck,
  REPO,
  SOUND,
  toolOf,
} from "./helpers/examiner-seat.ts";
import { conditionOf } from "./helpers/logged-round.ts";
import { scriptedModel } from "./helpers/fixture-pack.ts";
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
const proposed = (n: number, family?: string) => ({ ...sample(n, family), ...handed(String(n)) });
const extension = {
  evaluator: pythonCheck(
    `${MEDIAN} and ${NUMBER} and float(given) == sorted(public["values"])[len(public["values"]) // 2]`,
  ),
  tasks: [sample(4), sample(9)],
  accept_controls: [4, 9].map((n, task) => ({ task, ...handed(String(n)) })),
  reject_controls: [{ task: 0, ...handed("6"), check: "check-product" }],
};

const probesOf = (task: string) => [
  call("write", { path: `work/${task}/${HANDED}`, content: "999" }),
  call("verify_dir", { task }),
];
const probed = ["ex-001", "ex-002"].flatMap(probesOf);

function scripted(
  responses: FauxResponseStep[] = [
    ...probed,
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
  enableExtensions = true,
  customDraft = draft,
}: {
  attended?: boolean;
  reader?: AuditorConfig;
  admitted?: readonly string[];
  root?: string;
  enableExtensions?: boolean;
  customDraft?: typeof draft;
} = {}) {
  mkdirSync(root, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(root, "ana-methods-")));
  dirs.push(dir);
  const log = join(dir, "log.jsonl");
  const staged = stageExam(dir, customDraft);
  const { brief, tasks } = readPack(staged.bundle, staged.checks);
  const contract = contractOf(brief, customDraft.answerFormat);
  append(log, "campaign.opened", { attended, prompt: customDraft.scope });
  append(log, "exam.drafted", { session: "d-1", draft: requireJsonValue(customDraft) });
  append(log, "contract.frozen", {
    ...liveChecker(contract, { checks: staged.checks, tools: join(staged.bundle, ".toolchain") }),
    admitted: [...admitted],
  });
  const reopen = (events = read(log)) => taskCheckers({ ...staged, draft: customDraft, log, events });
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
    ...(enableExtensions
      ? { admitChecker: (source, signal) => route.admit(source, signal, { reader, repoRoot: REPO }) }
      : {}),
  };
  const desk = writing(terms, undefined);
  const ask = async (args: JsonObject, name = "update_taskset") =>
    JSON.stringify(await invoke(toolOf(desk, name), "test", args));
  return { dir, log, route, ask, reopen, tasks, desk, terms, staged };
}

it("admits a fourth method through update_taskset, reopens both programmes, and reuses prior sound audit on crash-resume", async () => {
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
  expect((await verified(route.verify, { ...publicView(task), hidden: task.hidden }, "16")).kind).toBe(
    "fail",
  );
  expect(await ask({ add: [proposed(18, "prices")], checker: present(task.checker) })).toContain("held out");
  expect(taskSets(read(log)).held).toHaveLength(2);
  const cache = dirname(route.pack(task).checks);
  append(log, "task.proposed", { version: original, taskId: first.taskId, family: first.family });
  const mismatched = read(log);
  const compact = present(mismatched.at(-1));
  expect(() =>
    reopen([...mismatched.slice(0, -1), { ...compact, data: { ...compact.data, version: "wrong" } }]),
  ).toThrow("version");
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
      expect((await verified(replay.verify, instance, String(correct) + suffix)).kind).toBe(expected);
    }
  }
  const fullLog = read(log);
  expect(fullLog.filter((e) => e.kind === "referee.draft")).toHaveLength(1);
  const withoutAdmit = fullLog.filter((e) => e.kind !== "checker.admitted" && e.kind !== "task.proposed");
  writeFileSync(log, `${withoutAdmit.map((e) => JSON.stringify(e)).join("\n")}\n`);
  const recovered = reopen();
  const digest = await recovered.admit(extension, new AbortController().signal, {
    reader: scripted([]),
    repoRoot: REPO,
  });
  expect(digest).toBe(present(task.checker));
  expect(read(log).filter((e) => e.kind === "referee.draft")).toHaveLength(1);
  expect(read(log).filter((e) => e.kind === "checker.admitted")).toHaveLength(1);
  const reused = await reopen().admit(extension, new AbortController().signal, {
    reader: scripted([]),
    repoRoot: REPO,
  });
  expect(reused).toBe(digest);
  expect(read(log).filter((e) => e.kind === "checker.admitted")).toHaveLength(1);
});

it("uses the current verifier and admission after the Examiner wakes", async () => {
  const { desk, terms, ask, reopen, log } = fixture();
  const next = reopen();
  desk.ask({
    ...terms,
    id: "x-2",
    pack: next.pack,
    verify: next.verify,
    admitChecker: (source, signal) => next.admit(source, signal, { reader: scripted(), repoRoot: REPO }),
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
    public_input: asked("sum", [n, 1]),
    hidden: null,
    ...handed(String(n + 1)),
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
        const answer = harness.digest === good.digest ? correct : "0";
        const result = await verified(route.verify, task, answer);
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
    ask({ add, checker: { ...extension, evaluator: extension.evaluator.replace(MEDIAN, "False") } }),
  ).rejects.toThrow();
  expect(read(log).map((e) => e.kind)).toEqual(["campaign.opened", "exam.drafted", "contract.frozen"]);
});

it("applies canonical family release and decoded text/base64 input identity regardless of extension mode", async () => {
  const { log, ask } = fixture({ enableExtensions: false });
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
  expect(taskSets(read(log)).held).toHaveLength(0);
});

it("unifies admission authority across admittedExtensions and reopen, rejecting tampered bytes, altered controls, and tasks preceding admission", async () => {
  const { log, route, ask, reopen } = fixture();
  await ask({ checker: extension, add: [proposed(15)] });
  const task = present(proposalsOf(read(log))[0]?.task);
  const history = read(log);
  const frozenAt = history.findLastIndex((e) => e.kind === "contract.frozen");
  const frozen = route.checker;
  expect(admittedExtensions(history, frozen, frozenAt).fault).toBeNull();
  for (const [patch, approved] of [
    [{ probeRows: [null] }, true],
    [{ probeRows: [] }, false],
    [{ probeRows: null }, false],
    [{ error: "The audit broke off." }, false],
    [{ verdict: "defects" }, false],
  ] as const) {
    const audited = history.map((e) =>
      e.kind === "referee.draft" ? { ...e, data: { ...e.data, ...patch } } : e,
    );
    expect([patch, admittedExtensions(audited, frozen, frozenAt).fault === null]).toEqual([patch, approved]);
  }
  expect(
    admittedExtensions(
      history.filter((e) => e.kind !== "referee.draft"),
      frozen,
      frozenAt,
    ).fault,
  ).toContain("Unapproved");
  expect(
    admittedExtensions(
      history.filter((e) => e.kind !== "checker.admitted"),
      frozen,
      frozenAt,
    ).fault,
  ).toContain("unadmitted task checker");
  const alteredDigest = history.map((e) =>
    e.kind === "referee.draft" ? { ...e, data: { ...e.data, draftDigest: "0".repeat(64) } } : e,
  );
  expect(admittedExtensions(alteredDigest, frozen, frozenAt).fault).toContain("Unapproved");
  expect(() => reopen(alteredDigest)).toThrow("Unapproved");
  const validAudit = present(history.find((e) => e.kind === "referee.draft"));
  const rescuedLate = [...alteredDigest, validAudit];
  expect(admittedExtensions(rescuedLate, frozen, frozenAt).fault).toContain("Unapproved");
  expect(() => reopen(rescuedLate)).toThrow("Unapproved");
  const admitIdx = history.findIndex((e) => e.kind === "checker.admitted");
  const propIdx = history.findIndex((e) => e.kind === "task.proposed");
  const reordered = [...history];
  const [propEv] = reordered.splice(propIdx, 1);
  reordered.splice(admitIdx, 0, present(propEv));
  expect(admittedExtensions(reordered, frozen, frozenAt).fault).toContain("unadmitted task checker");
  expect(() => reopen(reordered)).toThrow("unadmitted task checker");
  expect(() =>
    reopen(
      history.map((e) => (e.kind === "task.proposed" ? { ...e, data: { ...e.data, checker: null } } : e)),
    ),
  ).toThrow("version");
  const controlsFile = join(dirname(route.pack(task).checks), "bundle", "correctness-model", "controls.json");
  const origControls = readFileSync(controlsFile, "utf8");
  writeFileSync(controlsFile, origControls.replace('"4"', '"4.0"'));
  expect(() => reopen()).toThrow("Unapproved");
  writeFileSync(controlsFile, origControls);
  const file = join(route.pack(task).checks, EVALUATOR_PY_FILE);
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

it("tries changed files again only while plain solves earn full credit, and says once after the review that they do", async () => {
  const scored = (target: string) =>
    pythonCheck(
      NUMBER,
      `def score(item_id, request, runtime):
    public = request["publicTask"]["publicInput"]
    values = public["values"]
    return max(0, 1 - abs(float(_given(request)) - ${target}) / 10)
`,
    );
  const refused = { task: 0, ...handed("none"), check: "check-product" };
  const graded = {
    ...draft,
    objective: {
      quantity: "closeness",
      direction: "higher" as const,
      scale: "unit" as const,
      items: [{ id: "closeness", weight: 1, kind: "code" as const }],
    },
    evaluator: scored('{"sum": sum, "minimum": min, "maximum": max}[public["method"]](values)'),
    baseline: ["16", "6", "12"].map((answer, task) => ({ task, ...control(answer) })),
    reject: [{ task: 0, ...control("none"), check: "check-product" }],
  };
  const admitted = ["check-product", "objective"];
  const { dir, log } = fixture({ root: join(REPO, ".ana", "d2"), customDraft: graded, admitted });
  const solver = { model: "claude/claude-opus-5-5", effort: "medium" } as const;
  const send = (a: number, b: number, pad = "") =>
    call("update_taskset", {
      checker: {
        evaluator: `${scored("sorted(values)[len(values) // 2]")}${pad}`,
        tasks: [sample(a), sample(b)],
        accept_controls: [a, b].map((n, task) => ({ task, ...handed(String(n)) })),
        baseline_controls: [a, b].map((n, task) => ({ task, ...handed(String(n + 5)) })),
        reject_controls: [refused],
      },
      add: [proposed(a + 1)],
    });
  const told: string[] = [];
  const steps = [
    send(4, 9),
    send(14, 19),
    send(14, 19),
    send(44, 19),
    send(44, 19),
    send(44, 19),
    send(24, 29, " "),
    send(34, 39, " "),
    finish,
  ];
  const examiner = scripted(
    steps.map((next) => (context) => {
      told.push(JSON.stringify(context.messages.at(-1)));
      return next;
    }),
  );
  const sound = call("record_draft_review", { verdict: "sound", findings: [], summary: "Far answers lose." });
  const solves = ["none", "9", "14", "19", "44", "24", "24"].map((answer) =>
    scriptedModel([
      ["write", { path: HANDED, content: answer }],
      ["submit", {}],
    ]),
  );
  await runExamine({
    campaign: await openCampaign({ name: basename(dir), solver }),
    examiner: solver,
    id: "x-2",
    setting: settingAsked({ solver: solver.model, "solver-effort": solver.effort }, null),
    checkerReviewer: scripted([...probed, sound, ...probed, sound, ...probed, sound]),
    requireWitness: true,
    solver: { model: scriptedModel([]).model, models: () => present(solves.shift()).models() },
    session: (request, sandbox) =>
      examine({ ...request, model: examiner.model, models: examiner.models }, sandbox),
  });
  const heard = told.slice(1).map((text) => {
    if (text.includes("The original reference tried")) return "tried";
    if (text.includes("The review found no fault, but")) return "still solved";
    return text.includes("held out") ? "admitted" : text;
  });
  expect(heard).toEqual([
    "tried",
    "tried",
    "still solved",
    "tried",
    "still solved",
    "admitted",
    "tried",
    "admitted",
  ]);
  expect(calibrationsOf(read(log))).toHaveLength(7);
  expect(read(log).filter(({ kind }) => kind === "referee.draft")).toHaveLength(3);
});

it("tries each family of a checker on plain solves, keeps a refused answer in view until approval, and regrades the held task after reopening", async () => {
  const { dir, log } = fixture({ root: join(REPO, ".ana", "d2") });
  const solver = { model: "claude/claude-opus-5-5", effort: "medium" } as const;
  const load = () => openCampaign({ name: basename(dir), solver });
  const send = (checker: typeof extension, n = 25) => call("update_taskset", { checker, add: [proposed(n)] });
  const checkerOf = (...examples: readonly (readonly [number, string?])[]) => ({
    evaluator: extension.evaluator.padEnd(extension.evaluator.length + examples.length),
    reject_controls: extension.reject_controls,
    tasks: examples.map(([n, family]) => sample(n, family)),
    accept_controls: examples.map(([n], task) => ({ task, ...handed(String(n)) })),
  });
  const revised = checkerOf([5], [9], [30, "spread"]);
  const look = call("bash", { command: `grep -H . plain-answers/*/${HANDED}` });
  const told: string[] = [];
  const hear =
    (next: ReturnType<typeof call>): FauxResponseStep =>
    (context) => {
      told.push(JSON.stringify(context.messages.at(-1)));
      return next;
    };
  const examiner = scripted([
    send(extension),
    hear(send(revised)),
    hear(look),
    hear(send(revised)),
    send(checkerOf([40], [50]), 26),
    hear(finish),
  ]);
  const packets: string[] = [];
  const [probe, ...rest] = probed;
  const reviewer = scripted([
    (context) => {
      packets.push(JSON.stringify(context.messages));
      return present(probe);
    },
    ...rest,
    ...probesOf("ex-003"),
    call("record_draft_review", { verdict: "sound", findings: [], summary: "Wrong median rejected." }),
  ]);
  const solved = ["3", "9", "31", "40", "50"].map((answer) =>
    scriptedModel([
      ["write", { path: HANDED, content: answer }],
      ["submit", {}],
    ]),
  );
  const campaign = await load();
  await runExamine({
    campaign,
    examiner: solver,
    id: "x-2",
    setting: settingAsked({ solver: solver.model, "solver-effort": solver.effort }, null),
    checkerReviewer: reviewer,
    requireWitness: true,
    solver: { model: scriptedModel([]).model, models: () => present(solved.shift()).models() },
    session: (request, sandbox) =>
      examine({ ...request, model: examiner.model, models: examiner.models }, sandbox),
  });
  expect(calibrationsOf(read(log))).toHaveLength(5);
  expect(countedSolves(read(log))).toHaveLength(0);
  expect(read(log).filter(({ kind }) => kind === "referee.draft")).toHaveLength(1);
  const [both = "", added = "", shown = "", fresh = ""] = told;
  const answers = [...shown.matchAll(/txt:(\d+)/gu)].map(([, n]) => n);
  expect(answers).toEqual(["3", "9", "31"]);
  expect(readdirSync(join(dir, "examiner-home", "plain-answers")).toSorted()).toEqual(["ex-001", "ex-002"]);
  expect(both).toContain("Nothing is admitted yet");
  expect(both).toContain("ex-001: no valid answer; failed check-product");
  expect(added).toContain("ex-003: no valid answer");
  expect(added).not.toContain("ex-001");
  expect(fresh).toContain("ex-001: valid");
  expect(packets.join("")).toContain(
    "ex-003/ (spread) — original, solver (when tried, ex-003: no valid answer",
  );
  expect(packets.join("")).toContain(
    "ex-001/ (trend) — original, reject-1 (expected refusal by check-product), solver (when tried on an earlier version of these files, ex-001: no valid answer; failed check-product",
  );
  const replay = await load();
  const version = present(taskSets(read(log)).held[0]);
  const task = present(replay.packages().get(version));
  expect(task.checks).not.toBe(replay.checks);
  const folder = join(dir, "test-answers");
  mkdirSync(join(folder, task.taskId), { recursive: true });
  writeFileSync(join(folder, `${task.taskId}.json`), JSON.stringify(control("25").answer));
  writeFileSync(join(folder, task.taskId, HANDED), "25");
  const lines: string[] = [];
  await grade({
    log,
    answer: undefined,
    task: undefined,
    set: [],
    answers: folder,
    solve: undefined,
    emit: (line) => {
      lines.push(line);
    },
  });
  expect(lines[0]).toEndWith(`${task.taskId}  pass`);
}, 30000);

it("does not duplicate checker.admitted across stale taskCheckers handles", async () => {
  const { log, reopen } = fixture();
  const [first, stale] = [reopen(), reopen()];
  const signal = new AbortController().signal;
  const audit = { reader: scripted(), repoRoot: REPO };
  const d1 = await first.admit(extension, signal, audit);
  const d2 = await stale.admit(extension, signal, audit);
  expect(d2).toBe(d1);
  expect(read(log).filter((e) => e.kind === "checker.admitted")).toHaveLength(1);
  expect(() => reopen()).not.toThrow();
});

it("allows retrying update_taskset after an open comparison interrupts batch commit", async () => {
  const { log, route, terms } = fixture();
  const digest = await route.admit(extension, new AbortController().signal, {
    reader: scripted(),
    repoRoot: REPO,
  });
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
  await expect(ask({ add: [proposed(44)], checker: digest })).rejects.toThrow("comparison");
  append(log, "comparison.reported", { session: "c-mid", old: "h0", fresh: "h1", reading: "no-step" });
  expect(await ask({ add: [proposed(45)], checker: digest })).toContain("held out.");
});

it("validates add payloads before paying for admitChecker and rejects opening-checker witnesses for new extensions", async () => {
  const { log, route, reopen, terms } = fixture();
  let audited = 0;
  const desk = writing(
    {
      ...terms,
      admitChecker: async (src, signal) => {
        audited += 1;
        return route.admit(src, signal, { reader: scripted(), repoRoot: REPO });
      },
    },
    undefined,
  );
  const ask = async (args: JsonObject, name = "update_taskset") =>
    JSON.stringify(await invoke(toolOf(desk, name), "test", args));
  await expect(ask({ add: [{ reference: "missing-ref" }], checker: extension })).rejects.toThrow(
    "inline tasks with inline witnesses",
  );
  await expect(
    ask({
      add: [{ family: "mul", public_input: { instruction: "Double it.", x: 2 }, hidden: null }],
      checker: extension,
    }),
  ).rejects.toThrow("inline witness");
  const openTask = { family: "totals", public_input: asked("sum", [4, 5]), hidden: null };
  expect(await ask({ ...openTask, ...handed("9") }, "try_answer")).toContain("passed");
  await expect(ask({ add: [openTask], checker: extension })).rejects.toThrow("inline witness");
  await ask({ add: [{ ...openTask, ...handed("9") }] });
  await ask({ practice: [present(proposalsOf(read(log))[0]?.taskId)] });
  for (const [task, why] of [
    [{ ...openTask, family: "other", ...handed("9") }, "released for practice"],
    [proposed(20, "Totals"), "family"],
  ] as const)
    await expect(ask({ add: [task], checker: extension })).rejects.toThrow(why);
  const dup = proposed(18);
  await expect(ask({ add: [dup, dup], checker: extension })).rejects.toThrow("not taken again");
  expect(audited).toBe(0);
  expect(read(log).filter((e) => e.kind === "checker.admitted")).toHaveLength(0);

  const packets: string[] = [];
  const retryingReader = scripted([
    ...probed,
    call("record_draft_review", {
      verdict: "defects",
      summary: "Needs stricter bound",
      findings: [{ kind: "coverage-defect", task: "ex-001", reason: "Check scaling across inputs." }],
    }),
    (context) => {
      packets.push(JSON.stringify(context.messages));
      return present(probed[0]);
    },
    ...probed.slice(1, 2),
    call("record_draft_review", { verdict: "sound", summary: "ok", findings: [] }),
    ...probed.slice(2),
    call("record_draft_review", { verdict: "sound", summary: "ok", findings: [] }),
  ]);
  const signal = new AbortController().signal;
  await expect(route.admit(extension, signal, { reader: retryingReader, repoRoot: REPO })).rejects.toThrow(
    "Needs stricter bound",
  );
  const revised = { ...extension, evaluator: `${extension.evaluator}\n` };
  const digest = await reopen().admit(revised, signal, { reader: retryingReader, repoRoot: REPO });
  expect(digest).toMatch(/^[0-9a-f]{64}$/u);
  const drafts = read(log).filter((e) => e.kind === "referee.draft");
  expect(drafts.map((e) => [e.data.pass, e.data.verdict])).toEqual([
    [1, "defects"],
    [1, "sound"],
  ]);
  expect(packets.join("")).toContain("Last review. Verify before reporting again");
  expect(packets.join("")).toContain("Check scaling across inputs.");
  const unprobed = read(log).filter((e) => e.kind === "referee.draft.refused");
  expect(unprobed).toHaveLength(1);
  expect(unprobed[0]?.data.why).toContain("missing: ex-002");
  const unseen = {
    ...revised,
    evaluator: `${extension.evaluator}\n\n\n`,
    tasks: [sample(4, "spread"), sample(9, "spread")],
  };
  const fresh: string[] = [];
  const again = { ...revised, evaluator: `${revised.evaluator}\n` };
  const reader = scripted([
    ...probed,
    call("record_draft_review", {
      verdict: "defects",
      summary: "Refused again",
      findings: [{ kind: "coverage-defect", task: "ex-001", reason: "Check scaling across inputs." }],
    }),
    (context) => {
      fresh.push(JSON.stringify(context.messages));
      return present(probed[0]);
    },
    ...probed.slice(1),
    call("record_draft_review", { verdict: "sound", summary: "ok", findings: [] }),
  ]);
  await expect(route.admit(again, signal, { reader, repoRoot: REPO })).rejects.toThrow("Refused again");
  await expect(route.admit(again, signal, { reader, repoRoot: REPO })).rejects.toThrow("did not change");
  await route.admit(unseen, signal, { reader, repoRoot: REPO });
  expect(fresh.join("")).toContain("spread");
  expect(fresh.join("")).not.toContain("Last review");
});
