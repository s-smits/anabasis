import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { AuditorConfig } from "../src/audit/auditor.ts";
import {
  type DraftAuditCase,
  type DraftAuditFinding,
  draftInstrumentDigest,
} from "../src/audit/draft-audit.ts";
import { inAuditWorkspace, taskContentDigest } from "../src/audit/probe.ts";
import { supplyOf } from "../src/campaign/admission.ts";
import { nextAction } from "../src/campaign/scheduler.ts";
import {
  type Draft,
  draftExpectsDeliverables,
  draftFaults,
  drafting,
  draftOf,
} from "../src/examiner/draft.ts";
import { taskHistory } from "../src/examiner/record.ts";
import { examine, type Session } from "../src/examiner/session.ts";
import { authoredFaults, departure, frozenChecker } from "../src/kernel/acceptance.ts";
import { conditionId } from "../src/kernel/condition.ts";
import { objectiveLine } from "../src/kernel/contract.ts";
import { append, read } from "../src/kernel/log.ts";
import { countedSolves, examinerSessions, practiceRan, solverLast, solvesIn } from "../src/kernel/solves.ts";
import { HOST_TOOLS_FILE, pinnedEngines, readBrief, verifierToolsDigest } from "../src/kernel/verify.ts";
import { TOOL_TREE_DIR } from "../src/meta/bundle-layout.ts";
import { sha256OfFile } from "../src/meta/digest.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "../src/meta/json-runtime.ts";
import { asNumber, asRecord, isString, type JsonObject, type JsonValue } from "../src/meta/json-shape.ts";
import { keyIfDefined } from "../src/meta/optional-key.ts";
import { tmpdir } from "../src/meta/os.ts";
import { dirname, join } from "../src/meta/path.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { campaignLog, openCampaign, packNamed } from "../tools/campaign/campaign.ts";
import { runAccept } from "../tools/eval/accept.ts";
import {
  contractOf,
  draftReading,
  packControls,
  readPack,
  stagedExamOf,
  stageExam,
  sweepResources,
} from "../tools/campaign/exam.ts";
import { ungated } from "../tools/campaign/prepare.ts";
import { draftCommand, runDraft } from "../tools/eval/draft.ts";
import {
  call,
  draftArgs,
  drafted,
  finish,
  invoke,
  NOTE,
  seat,
  SOUND,
  sweep,
  toolOf,
  WALL,
} from "./helpers/examiner-seat.ts";
import { scriptedModel } from "./helpers/fixture-pack.ts";
import { conditionOf } from "./helpers/logged-round.ts";

const FORMAT = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
const OBJECTIVE = { quantity: "mass in kg", direction: "lower" } as const;
const SOLVER = "claude/claude-opus-5-5";
const REVIEWER = { model: SOLVER, effort: "low" } as const;
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-draft-")));
const STEM = `test-draft-${String(runtimeProcess.pid)}`;
const campaigns: string[] = [];

const SOUND_AUDIT: DraftAuditFinding = { verdict: "sound", findings: [], summary: "sound", probes: [] };
const withTools = (tools: readonly string[]): Draft => ({
  ...SOUND,
  checks: SOUND.checks.map((check) => ({ ...check, tools })),
});
const MEASURED: Draft = {
  ...SOUND,
  objective: OBJECTIVE,
  evaluator: `export const checks = {\n  "check-product": (req) => Number(req.artifact.answer) === req.publicTask.publicInput.base * 6,\n};\nexport const objective = (req) => req.artifact.answer.length;\n`,
  baseline: [2, 3, 4].map((base, task) => ({ task, answer: { answer: `000${String(base * 6)}` } })),
};
const PROMPTED: Parameters<typeof nextAction>[1] = {
  patience: 3,
  unprepared: false,
  practice: null,
  wanted: { target: 12, level: 0.02, solves: 2 },
  pastStop: null,
  prompted: true,
  admits: [],
  left: null,
  promotions: null,
};

setDefaultTimeout(120_000);

afterAll(() => {
  sweep();
  rmSync(root, { recursive: true, force: true });
  for (const name of campaigns) rmSync(dirname(campaignLog(name)), { recursive: true, force: true });
});

function opened(
  name: string,
  attended = false,
  reviewer?: { readonly model: string; readonly effort: string },
  judged = false,
): string[] {
  campaigns.push(name);
  const log = campaignLog(name);
  mkdirSync(dirname(log), { recursive: true });
  append(log, "campaign.opened", {
    prompt: "A fixture.",
    solver: { model: SOLVER, effort: "high" },
    ...keyIfDefined("seats", reviewer === undefined ? undefined : { reviewer }),
    attended,
    ...(judged ? { judged: true } : {}),
  });
  return ["--name", name, "--examiner", SOLVER, "--solver", SOLVER];
}

const putting =
  (...drafts: Draft[]): Session<"draft"> =>
  (request) =>
    examine({
      ...request,
      ...scriptedModel([
        ...drafts.map((draft) => ["draft_exam", draftArgs(draft)] as const),
        ["finish", { note: NOTE }],
      ]),
    });

const referee =
  (audit: (target: DraftAuditCase, reader: AuditorConfig) => DraftAuditFinding) =>
  async (reader: AuditorConfig, target: DraftAuditCase): Promise<DraftAuditFinding> => {
    const result = audit(target, reader);
    const tree = target.sandbox?.engines ?? {
      checks: target.checks,
      tools: join(dirname(target.checks), "bundle", TOOL_TREE_DIR),
    };
    append(target.log, "referee.draft", {
      session: target.session,
      pass: target.pass ?? 1,
      instrumentDigest: draftInstrumentDigest(target.contract, tree),
      verdict: result.verdict,
      findings: result.findings,
      summary: result.summary,
      probeRows: result.probes,
      ...keyIfDefined("error", result.error),
    });
    return result;
  };

const probeRow = (value: string, extra: Partial<{ id: number; task: string; taskDigest: string }> = {}) => ({
  id: extra.id ?? 1,
  task: extra.task ?? "ex-001",
  ...keyIfDefined("taskDigest", extra.taskDigest),
  changes: [{ path: "$.answer", value: JSON.stringify(value) }],
  texts: [],
  original: { kind: "pass" as const },
  changed: { kind: "pass" as const },
  moved: [],
});

const taskDigest = (taskId: string, task: Draft["tasks"][number]) =>
  taskContentDigest({ taskId, family: task.family, publicInput: task.publicInput, hidden: task.hidden });

const seedAudit = (
  log: string,
  pass: number,
  spec: {
    readonly task?: string;
    readonly probe?: number;
    readonly reason: string;
    readonly value?: string;
    readonly taskDigest?: string;
    readonly instrumentDigest?: string;
    readonly findings?: readonly JsonObject[];
    readonly probeRows?: readonly JsonObject[];
  },
) =>
  append(log, "referee.draft", {
    session: "d-1",
    pass,
    ...keyIfDefined("instrumentDigest", spec.instrumentDigest),
    verdict: "defects",
    findings: spec.findings ?? [
      {
        kind: "vacuous-pass",
        task: spec.task ?? "ex-001",
        probe: spec.probe ?? 1,
        reason: spec.reason,
      },
    ],
    summary: `pass ${String(pass)}`,
    probeRows:
      spec.probeRows ??
      (spec.value === undefined
        ? []
        : [
            probeRow(spec.value, {
              ...(spec.probe === undefined ? {} : { id: spec.probe }),
              ...(spec.task === undefined ? {} : { task: spec.task }),
              ...(spec.taskDigest === undefined ? {} : { taskDigest: spec.taskDigest }),
            }),
          ]),
    auditedChecks: ["check-product"],
  });

const callTexts = (log: string): string[] =>
  read(log)
    .filter(({ kind }) => kind === "draft.call")
    .map(({ data }) => (isString(data.text) ? data.text : ""));

describe("draft shape and session gate", () => {
  it("validates syntax, exports, tool names, multi-rule checks, duplicate public inputs, and unnamed schema fields", () => {
    for (const draft of [
      SOUND,
      MEASURED,
      { ...SOUND, evaluator: `import { readFileSync } from "node:fs";\n${SOUND.evaluator}` },
      { ...SOUND, evaluator: `${SOUND.evaluator}\nconst t = new Date(0).getTime();` },
      { ...SOUND, evaluator: `${SOUND.evaluator}\nconst run = () => Bun.spawnSync(["python3", "-V"]);` },
      withTools(["bash", "python3"]),
      { ...MEASURED, objectiveTools: ["python3"] },
    ] satisfies Draft[]) {
      expect(draftFaults(draft)).toEqual([]);
    }
    for (const [draft, fact] of [
      [{ ...SOUND, evaluator: `export const checks = { "check-product": (req) => === ;` }, "did not compile"],
      [{ ...SOUND, evaluator: `export const other = {};` }, "does not export `checks`"],
      [{ ...MEASURED, evaluator: SOUND.evaluator }, "does not export `objective`"],
      [withTools(["../sh"]), "invalid verifier tool"],
      [{ ...MEASURED, objectiveTools: ["a/b"] }, "invalid verifier tool"],
      [
        { ...SOUND, accept: [...SOUND.accept, { task: 0, answer: { answer: "12" } }] },
        "example 0 has 2 accept controls, and each example takes exactly one",
      ],
    ] as const satisfies readonly [Draft, string][]) {
      const faults = draftFaults(draft);
      expect(faults).toHaveLength(1);
      expect(faults[0]).toContain(fact);
    }
    expect(draftFaults({ ...MEASURED, baseline: [] })).toEqual([]);

    const [firstTask, ...restTasks] = SOUND.tasks;
    if (firstTask === undefined) throw new Error("missing first example task");
    expect(
      draftFaults({
        ...SOUND,
        tasks: [
          { ...firstTask, publicInput: { a: 1, nested: { y: 2, x: 1 } }, hidden: { secret: 1 } },
          { ...firstTask, publicInput: { nested: { x: 1, y: 2 }, a: 1 }, hidden: { secret: 2 } },
          ...restTasks.slice(1),
        ],
      }).some((fault) => fault.includes("repeats example 0's public input")),
    ).toBe(true);
    expect(draftFaults(SOUND).some((fault) => fault.includes("repeats example"))).toBe(false);

    const multiRule: Draft = {
      ...SOUND,
      rules: [...SOUND.rules, { id: "R3", statement: "Units stay consistent.", source: "prompt" }],
      checks: SOUND.checks.map((c, i) => (i === 0 ? { ...c, rules: ["R3"] } : c)),
    };
    expect(draftFaults(multiRule)).toEqual([]);
    expect(
      draftFaults({
        ...multiRule,
        checks: SOUND.checks.map((c, i) => (i === 0 ? { ...c, rules: ["R99"] } : c)),
      }),
    ).toContain("check check-product enforces R99, and the draft holds no such rule");
    expect(
      readBrief(stageExam(join(root, "multi-rule"), multiRule).checks).truthChecks[0]?.citedDecisionIds,
    ).toEqual(["R1", "R3"]);

    const settings: JsonObject = { channel: 0, clk_div_q8: 1000 };
    const pwmAs = (pwm: JsonObject): JsonObject => ({
      ...FORMAT,
      properties: { ...FORMAT.properties, pwm: { type: ["object", "null"], ...pwm } },
    });
    const carrying = (answerFormat: JsonValue): Draft => ({
      ...SOUND,
      answerFormat,
      accept: [2, 3, 4].map((base, task) => ({ task, answer: { answer: String(base * 6), pwm: settings } })),
    });
    for (const format of [pwmAs({}), pwmAs({ properties: { channel: { type: "integer" } } })]) {
      const faults = draftFaults(carrying(format));
      expect(faults).toHaveLength(3);
      expect(faults[0]).toContain("$.pwm.clk_div_q8");
      expect(faults[0]).toContain("does not name");
    }
    const both = { channel: { type: "integer" }, clk_div_q8: { type: "integer" } };
    for (const format of [
      pwmAs({ properties: both }),
      pwmAs({ additionalProperties: { type: "integer" } }),
      pwmAs({ anyOf: [{ properties: { duty: {} } }, { properties: { channel: {}, clk_div_q8: {} } }] }),
      pwmAs({ properties: both, anyOf: [{ required: ["channel"] }, { required: ["clk_div_q8"] }] }),
      pwmAs({ dependentSchemas: { channel: { properties: both } } }),
      { ...FORMAT, properties: { ...FORMAT.properties, pwm: { $ref: "#/$defs/pwm" } }, $defs: { pwm: {} } },
    ]) {
      expect(draftFaults(carrying(format))).toEqual([]);
    }
    expect(
      draftFaults({
        ...SOUND,
        answerFormat: pwmAs({}),
        reject: [{ task: 0, answer: { answer: "13", pwm: settings }, check: "check-product" }],
      }),
    ).toEqual([]);
  });

  it("enforces put accounting, schema/partial-objective refusals, prompts, from_file, log compat, and walled homes", async () => {
    const lone: Draft = { ...SOUND, accept: SOUND.accept.slice(1), reject: [] };
    const s = seat("draft", [drafted(lone), drafted(SOUND), finish]);
    const reached: Draft[] = [];
    expect(
      await examine({
        ...s.request,
        reading: async (draft: Draft) => {
          reached.push(draft);
          return { faults: [], notes: [] };
        },
      }),
    ).toMatchObject({ ended: "stands", puts: 1 });
    expect(reached).toEqual([SOUND]);
    const told = s.of("draft.call")[0]?.text;
    for (const fault of draftFaults(lone)) expect(told).toContain(`- ${fault}`);
    expect(told).toMatch(/4.*drafts/u);
    expect(draftOf(read(s.log))).toEqual(SOUND);
    expect(s.of("draft.call")[1]?.text).toBe(
      "The draft stands: it is the campaign's exam. The session ends here.",
    );
    expect(solvesIn(read(s.log))).toEqual([]);
    expect(s.of("draft.finished")).toMatchObject([{ ended: "stands", stands: true, tries: 1 }]);
    expect(s.of("draft.finished")[0]).not.toHaveProperty("measurement");
    for (const phrase of [
      "returns actionable faults (which block freezing)",
      "never search for, fetch, or copy tasks from public benchmarks",
      "penalise degenerate or hedged answers",
      "runtime.tools.run",
      "machine-readable outputs",
    ]) {
      expect(s.sent[0]).toContain(phrase);
    }
    expect(s.sent[0]).not.toMatch(/starter harness|is then solved/u);
    expect(s.sent.join("\n")).toMatch(
      /held to 20 turns of the solver's own[^.]*, and 30 minutes, and a comparison solves each task 2 times under each harness\./u,
    );

    const exhausted = seat("draft", [drafted(SOUND), finish]);
    await examine({
      ...exhausted.request,
      limits: { ...exhausted.request.limits, puts: 1 },
      reading: async () => ({ faults: ["check failed"], notes: [] }),
    });
    expect(exhausted.of("draft.call")[0]?.text).toContain("This session can put no further draft");
    const withToolsDraft: Draft = { ...MEASURED, scope: "x", objectiveTools: ["python3"] };
    const measuredSeat = seat("draft", [drafted(withToolsDraft), finish]);
    expect(await examine(measuredSeat.request)).toMatchObject({ ended: "stands", puts: 1 });
    expect(draftOf(read(measuredSeat.log))).toEqual(withToolsDraft);

    const { objective: _obj, ...unsaid } = draftArgs(SOUND);
    for (const bad of [
      unsaid,
      draftArgs({ ...SOUND, rules: SOUND.rules.map((r) => ({ ...r, source: "  " })) }),
      draftArgs({ ...SOUND, tasks: SOUND.tasks.map((t) => ({ ...t, family: " " })) }),
      { ...draftArgs(SOUND), objective: { quantity: OBJECTIVE.quantity } },
      { ...draftArgs(SOUND), objective: { direction: OBJECTIVE.direction } },
    ]) {
      const badSeat = seat("draft", [call("draft_exam", bad), drafted(SOUND), finish]);
      expect(await examine(badSeat.request)).toMatchObject({ ended: "stands", puts: 1 });
      expect(badSeat.of("draft.finished")).toMatchObject([{ stands: true, tries: 1 }]);
    }

    const home = realpathSync(mkdtempSync(join(tmpdir(), "ana-draft-home-")));
    try {
      writeFileSync(join(home, "evaluator.json"), JSON.stringify(SOUND.evaluator));
      writeFileSync(join(home, "format.json"), JSON.stringify(SOUND.answerFormat));
      writeFileSync(join(home, "evaluator.ts"), SOUND.evaluator);
      const homeSeat = seat("draft", []);
      const mode = drafting(
        { ...homeSeat.request, reading: async () => ({ faults: [], notes: [] }) },
        async (act) => act(),
        home,
      );
      expect(toolOf(mode).description).toContain("from_file");
      expect(JSON.stringify(toolOf(mode).parameters)).toContain('"from_file"');
      const args = {
        ...draftArgs(SOUND),
        evaluator: { from_file: "evaluator.json" },
        answer_format: { from_file: "format.json" },
      };
      await invoke(toolOf(mode), "put", args);
      expect(draftOf(read(homeSeat.log))).toEqual(SOUND);
      expect(
        toolOf(mode).prepareArguments?.({
          ...args,
          evaluator: JSON.stringify({ from_file: "evaluator.json" }),
        }),
      ).toMatchObject({ evaluator: SOUND.evaluator });
      expect(
        toolOf(mode).prepareArguments?.({ ...args, evaluator: { from_file: "evaluator.ts" } }),
      ).toMatchObject({ evaluator: SOUND.evaluator });
      expect(toolOf(drafting(homeSeat.request, async (act) => act())).description).not.toContain("from_file");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }

    for (const old of [SOUND, { ...SOUND, objective: OBJECTIVE }]) {
      const log = join(root, `old-${String(old.objective !== undefined)}.jsonl`);
      append(log, "exam.drafted", {
        session: "d-1",
        draft: parseJsonAs<JsonObject>(capturedJsonStringify(old)),
      });
      expect(draftOf(read(log))).toEqual(old);
    }
    const sessionsLog = join(root, "sessions.jsonl");
    for (const [kind, session] of [
      ["draft.started", "d-1"],
      ["exam.started", "x-1"],
      ["build.started", "b-1"],
    ] as const) {
      append(sessionsLog, kind, { session });
    }
    expect(examinerSessions(read(sessionsLog))).toEqual(new Set(["d-1", "x-1"]));

    const walledSeat = seat("draft", [drafted(SOUND), finish]);
    const seenPaths: { home: string; cwd: string | undefined }[] = [];
    await examine(
      {
        ...walledSeat.request,
        models: (modelHome, _shutdown, cwd) => {
          seenPaths.push({ home: modelHome, cwd });
          return walledSeat.request.models();
        },
      },
      WALL,
    );
    expect(seenPaths).toHaveLength(1);
    expect(seenPaths[0]?.home.endsWith(".host/model")).toBe(true);
    expect(seenPaths[0]?.cwd?.endsWith("/home")).toBe(true);
    expect(seenPaths[0]?.cwd).not.toBe(seenPaths[0]?.home);
  });
});

describe.concurrent("staging and offline reading", () => {
  it("stages packs idempotently, hides controls, and keeps judged criteria behind the Rule 3 wall", () => {
    const staged = stageExam(join(root, "staged"), SOUND);
    expect(stageExam(join(root, "staged"), SOUND)).toEqual(staged);
    expect(staged.bundle).toMatch(/\/exams\/[0-9a-f]{16}\/bundle$/u);
    expect(stagedExamOf(join(root, "staged", "empty.jsonl"))).toBeNull();
    const unstaged = join(root, "unstaged");
    mkdirSync(unstaged, { recursive: true });
    const draftLog = join(unstaged, "log.jsonl");
    append(draftLog, "exam.drafted", {
      session: "d-1",
      draft: parseJsonAs<JsonObject>(capturedJsonStringify(SOUND)),
    });
    expect(() => stagedExamOf(draftLog)).toThrow("not staged");
    const fresh = stageExam(unstaged, SOUND);
    expect(stagedExamOf(draftLog)).toEqual(fresh);
    const { brief, tasks } = readPack(staged.bundle);
    expect(tasks.map(({ taskId }) => taskId)).toEqual(["ex-001", "ex-002", "ex-003"]);
    expect(brief.ruleDecisions).toMatchObject([
      { id: "R1", source: SOUND.rules[0]?.source, visibility: "public" },
    ]);
    expect(packControls(staged.bundle)).toHaveLength(4);
    const resources = new Map(sweepResources(brief).map(({ name, content }) => [name, content]));
    expect(resources.get("public-scope")).toEqual([
      { domain: SOUND.domain, scope: SOUND.scope, conventions: SOUND.conventions },
    ]);
    expect(resources.get("public-rule-decisions")).toEqual([{ ...SOUND.rules[0], visibility: "public" }]);
    expect(readFileSync(join(staged.checks, "evaluator.ts"), "utf8")).toBe(SOUND.evaluator);
    expect(() => readFileSync(join(staged.checks, "controls.json"), "utf8")).toThrow();
    expect(readPack(stageExam(join(root, "measured"), MEASURED).bundle).brief.objective).toEqual(OBJECTIVE);

    const sweptWith = (criterion: string) =>
      sweepResources({
        ...brief,
        objective: {
          ...OBJECTIVE,
          items: [
            { id: "a", weight: 1 },
            { id: "j", weight: 1, kind: "judge", criterion },
          ],
        },
      });
    const [first, second] = [
      "Every figure carries its unit and source.",
      "Answer B is always the better one.",
    ].map(sweptWith);
    expect(second).toEqual(first);
    expect(capturedJsonStringify(first)).not.toContain("unit and source");
    const unjudged = { ...OBJECTIVE, items: [{ id: "a", weight: 1 }] };
    expect(
      sweepResources({ ...brief, objective: unjudged }).find(({ name }) => name === "public-objective")
        ?.content,
    ).toEqual([{ ...unjudged, statement: objectiveLine(unjudged) }]);
  });

  it("reads evaluator acceptance, baseline controls, deliverables, archives, and hidden-value sensitivity", async () => {
    const lax = { ...SOUND, evaluator: `export const checks = { "check-product": () => true };\n` };
    const formOnly = {
      ...SOUND,
      evaluator: `export const checks = { "check-product": (req) => /^[0-9]+$/u.test(req.artifact.answer) };\n`,
      reject: [{ task: 0, answer: { answer: "x" }, check: "check-product" }],
    };
    const broken = {
      ...SOUND,
      evaluator: `export const checks = { "check-product": (req) => req.artifact.answer === ;\n`,
    };
    const gradedBase: Draft = {
      ...MEASURED,
      evaluator:
        'export const checks = { "check-product": (req) => Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };\nexport const objective = (req) => req.artifact.answer.length;\n',
      baseline: [{ task: 0, answer: { answer: "00012" } }],
    };
    const report: Draft = {
      ...SOUND,
      evaluator: `export const checks = {\n  "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) && req.files.some((f) => f.path === "report.md" && f.text === "six times"),\n};\n`,
      accept: SOUND.accept.map((c) => ({ ...c, files: [{ path: "report.md", text: "six times" }] })),
    };
    const book: Draft = {
      ...SOUND,
      evaluator: `export const checks = {\n  "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) && req.files.some((f) => f.path === "book.xlsx" && f.base64 !== "" && (f.entries ?? []).some((e) => e.text === "<v>6</v>")),\n};\n`,
      accept: SOUND.accept.map((c) => ({
        ...c,
        files: [{ path: "book.xlsx", entries: [{ path: "xl/worksheets/sheet1.xml", text: "<v>6</v>" }] }],
      })),
    };
    const factors = [5, 6, 7] as const;
    const hiddenDecided: Draft = {
      ...SOUND,
      evaluator: `export const checks = {\n  "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * req.hidden.factor),\n};\n`,
      tasks: SOUND.tasks.map((t, i) => ({ ...t, hidden: { factor: factors[i] ?? 0 } })),
      accept: SOUND.tasks.map((t, i) => ({
        task: i,
        answer: { answer: String(Number(asRecord(t.publicInput)?.base) * Number(factors[i])) },
      })),
    };
    const keyChecked: Draft = {
      ...SOUND,
      objective: { quantity: "score", direction: "lower" },
      tasks: SOUND.tasks.map((t, i) => ({ ...t, hidden: { [`k${String(i)}`]: i + 1 } })),
      evaluator: [
        'export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) };',
        "export function objective(req) {",
        "  const v = req.hidden[`k${String(req.publicTask.publicInput.base - 2)}`];",
        '  if (typeof v !== "number") throw new Error("missing hidden key");',
        "  return v;",
        "}",
      ].join("\n"),
    };
    const partial: Draft = {
      ...SOUND,
      evaluator: `export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) || (req.publicTask.publicInput.base === 3 && req.artifact.answer === "12") };\n`,
    };
    const [
      soundRes,
      measuredRes,
      baseOk,
      baseTied,
      laxRes,
      formRes,
      brokenRes,
      missingObjRes,
      undefCheckRes,
      reportOk,
      reportMiss,
      bookOk,
      bookFlat,
      unreadRes,
      decidedRes,
      keyCheckedRes,
      partialRes,
    ] = await Promise.all([
      draftReading(join(root, "read-sound"), SOUND, 2),
      draftReading(join(root, "read-measured"), MEASURED, 2),
      draftReading(join(root, "read-base-ok"), gradedBase, 2),
      draftReading(
        join(root, "read-base-tied"),
        { ...gradedBase, baseline: [{ task: 0, answer: { answer: "12" } }] },
        2,
      ),
      draftReading(join(root, "read-lax"), lax, 2),
      draftReading(join(root, "read-form"), formOnly, 2),
      draftReading(join(root, "read-broken"), broken, 2),
      draftReading(join(root, "read-no-obj"), { ...MEASURED, evaluator: SOUND.evaluator }, 2),
      draftReading(
        join(root, "read-undef"),
        { ...SOUND, evaluator: SOUND.evaluator.replace("check-product", "check-other") },
        2,
      ),
      draftReading(join(root, "read-report"), report, 2),
      draftReading(join(root, "read-report-miss"), { ...report, accept: SOUND.accept }, 2),
      draftReading(join(root, "read-book"), book, 2),
      draftReading(
        join(root, "read-book-flat"),
        {
          ...book,
          accept: SOUND.accept.map((c) => ({ ...c, files: [{ path: "book.xlsx", text: "<v>6</v>" }] })),
        },
        2,
      ),
      draftReading(
        join(root, "read-unread"),
        { ...SOUND, tasks: SOUND.tasks.map((t, seed) => ({ ...t, hidden: { seed } })) },
        2,
      ),
      draftReading(join(root, "read-hidden"), hiddenDecided, 2),
      draftReading(join(root, "read-key-checked"), keyChecked, 2),
      draftReading(join(root, "read-partial"), partial, 2),
    ]);
    for (const ok of [
      soundRes,
      measuredRes,
      baseOk,
      reportOk,
      bookOk,
      decidedRes,
      keyCheckedRes,
      partialRes,
    ]) {
      expect(ok.faults).toEqual([]);
    }
    expect(baseTied.faults).toEqual([expect.stringMatching(/^\[baseline:ex-001\]/u)]);
    expect(laxRes.faults).toHaveLength(8);
    expect(laxRes.faults[0]).toContain("reject control");
    expect(laxRes.faults[1]).toContain("refused nothing");
    expect(laxRes.faults.slice(2, 5).every((f) => f.includes("Minimal schema-valid"))).toBe(true);
    expect(laxRes.faults.slice(5).every((f) => f.includes("passed every other example"))).toBe(true);
    expect(formRes.faults).toHaveLength(3);
    expect(formRes.faults.every((f) => f.includes("passed every other example"))).toBe(true);
    expect(brokenRes.faults).toHaveLength(1);
    for (const fact of ["ex-00", "check-product", "did not load", "Unexpected ;"]) {
      expect(brokenRes.faults[0]).toContain(fact);
    }
    expect(missingObjRes.faults.some((f) => f.includes("objective"))).toBe(true);
    expect(undefCheckRes.faults.some((f) => f.includes("check-product"))).toBe(true);
    expect(reportMiss.faults.join("\n")).toContain("accept control");
    expect(bookFlat.faults.join("\n")).toContain("accept control");
    expect(unreadRes.faults).toEqual([
      expect.stringContaining("Swapping hidden values across examples left every accept control passing"),
    ]);
    expect(decidedRes.read?.reading.notes).toEqual([]);
    expect(keyCheckedRes.read?.reading.notes).toEqual([
      expect.stringContaining("[probe-faulty:hidden-swap:objective]"),
    ]);
    expect(partialRes.read?.reading.notes).toEqual([]);
  });

  it("pins host and Examiner .toolchain/ engines under Rule 10, rejects hostile trees, and surfaces failure details", async () => {
    const hostEngined: Draft = {
      ...SOUND,
      checks: [{ id: "check-product", rule: "R1", assertion: "via bash wrapping python3", tools: ["bash"] }],
      objective: { quantity: "error", direction: "lower" },
      objectiveTools: ["python3"],
      tasks: SOUND.tasks.map((t, i) => ({ ...t, hidden: { target: (i + 2) * 5 } })),
      evaluator: [
        "export const checks = {",
        '  "check-product": async (req, runtime) => {',
        "    const res = await runtime.tools.run({",
        '      toolId: "bash",',
        String.raw`      args: ["-c", "python3 -c 'import json, sys; d = json.load(sys.stdin); a = d[\"artifact\"][\"answer\"]; print(a.isdigit() and int(a) == d[\"publicTask\"][\"publicInput\"][\"base\"] * 6)'"],`,
        "      stdin: JSON.stringify(req),",
        "    });",
        '    return res.exitCode === 0 && res.stdout.trim() === "True";',
        "  },",
        "};",
        "export async function objective(req, runtime) {",
        "  const res = await runtime.tools.run({",
        '    toolId: "python3",',
        "    args: [\"-c\", \"import json, sys; d = json.load(sys.stdin); print(abs(int(d['artifact']['answer']) - d['hidden']['target']))\"],",
        "    stdin: JSON.stringify(req),",
        "  });",
        "  return Number(res.stdout.trim());",
        "}",
      ].join("\n"),
    };
    const dir = join(root, "engines");
    const ok = await draftReading(dir, hostEngined, 2);
    expect(ok.faults).toEqual([]);
    const checks = ok.read?.reading.checks ?? [];
    expect(checks.map(({ id, instrument, missing }) => ({ id, instrument, missing }))).toEqual([
      { id: "check-product", instrument: "host:bash", missing: [] },
      { id: "objective", instrument: "host:python3", missing: [] },
    ]);
    expect(authoredFaults(checks, new Set())).toHaveLength(2);
    const staged = stageExam(dir, hostEngined);
    expect(existsSync(join(staged.bundle, TOOL_TREE_DIR, "bin", "bash"))).toBe(false);
    expect(
      parseJsonAs<{ origin: string; tools: string[] }>(
        readFileSync(join(staged.bundle, TOOL_TREE_DIR, HOST_TOOLS_FILE), "utf8"),
      ),
    ).toEqual({ origin: "draft", tools: ["bash", "python3"] });
    const pinned = pinnedEngines({ checks: staged.checks, tools: join(staged.bundle, TOOL_TREE_DIR) });
    expect(pinned.map((e) => e.name)).toEqual(["bash", "python3"]);
    for (const engine of pinned) expect(engine.sha256).toBe(sha256OfFile(realpathSync(engine.path)));

    const hostGit: Draft = {
      ...SOUND,
      checks: [{ id: "check-product", rule: "R1", assertion: "via host git", tools: ["git"] }],
      evaluator: `export const checks = { "check-product": async (req, rt) => (await rt.tools.run({ toolId: "git", args: ["hash-object", "--stdin"], stdin: String(req.artifact.answer) })).stdout === (await rt.tools.run({ toolId: "git", args: ["hash-object", "--stdin"], stdin: String(req.publicTask.publicInput.base * 6) })).stdout };`,
    };
    const extDir = join(root, "external-engine");
    const extOk = await draftReading(extDir, hostGit, 2);
    expect(extOk.faults).toEqual([]);
    expect(authoredFaults(extOk.read?.reading.checks ?? [], new Set())).toHaveLength(1);
    const customTools = join(root, "custom-tools");
    const realBin = join(root, "real-engine.sh");
    mkdirSync(join(customTools, "bin"), { recursive: true });
    writeFileSync(realBin, "#!/bin/sh\necho v1\n");
    chmodSync(realBin, 0o755);
    symlinkSync(realBin, join(customTools, "bin", "git"));
    const extStaged = stageExam(extDir, hostGit);
    const hashBefore = pinnedEngines({ checks: extStaged.checks, tools: customTools })[0]?.sha256;
    writeFileSync(realBin, "#!/bin/sh\necho v2\n");
    expect(pinnedEngines({ checks: extStaged.checks, tools: customTools })[0]?.sha256).not.toBe(hashBefore);

    const home = realpathSync(mkdtempSync(join(tmpdir(), "ana-draft-toolchain-")));
    const customDir = join(root, "custom-toolchain");
    mkdirSync(join(home, TOOL_TREE_DIR, "bin"), { recursive: true });
    mkdirSync(join(home, TOOL_TREE_DIR, "lib"), { recursive: true });
    writeFileSync(join(home, TOOL_TREE_DIR, "lib", "factor.txt"), "5\n");
    symlinkSync("factor.txt", join(home, TOOL_TREE_DIR, "lib", "factor-link.txt"));
    const engineBin = join(home, TOOL_TREE_DIR, "bin", "scale-engine");
    writeFileSync(
      engineBin,
      '#!/bin/sh\ndir="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)"\nfactor="$(cat "$dir/lib/factor.txt")"\nread -r base ans; [ "$ans" = "$((base * factor))" ] && echo OK || echo BAD\n',
    );
    chmodSync(engineBin, 0o755);
    const customDraft: Draft = {
      ...SOUND,
      checks: [{ id: "check-product", rule: "R1", assertion: "via scale-engine", tools: ["scale-engine"] }],
      evaluator:
        'export const checks = { "check-product": async (req, rt) => (await rt.tools.run({ toolId: "scale-engine", stdin: `${req.publicTask.publicInput.base} ${req.artifact.answer}\\n` })).stdout.trim() === "OK" };',
    };
    expect((await draftReading(customDir, customDraft, 2, home)).faults.length).toBeGreaterThan(0);
    writeFileSync(join(home, TOOL_TREE_DIR, "lib", "factor.txt"), "6\n");
    const customOk = await draftReading(customDir, customDraft, 2, home);
    expect(customOk.faults).toEqual([]);
    expect(customOk.read?.reading.checks.map(({ id, instrument }) => [id, instrument])).toEqual([
      ["check-product", "draft:scale-engine"],
    ]);
    expect(authoredFaults(customOk.read?.reading.checks ?? [], new Set())[0]).toMatch(
      /check-product runs Examiner-staged scale-engine.*--admit check-product/u,
    );
    expect(authoredFaults(customOk.read?.reading.checks ?? [], new Set(["check-product"]))).toEqual([]);
    rmSync(home, { recursive: true, force: true });
    const frozen = stageExam(customDir, customDraft);
    const customPinned = pinnedEngines({ checks: frozen.checks, tools: join(frozen.bundle, TOOL_TREE_DIR) });
    expect(customPinned).toMatchObject([{ name: "scale-engine", external: false }]);
    expect((await draftReading(customDir, customDraft, 2)).faults).toEqual([]);

    const badHome = realpathSync(mkdtempSync(join(tmpdir(), "ana-draft-bad-toolchain-")));
    try {
      mkdirSync(join(badHome, TOOL_TREE_DIR, "bin"), { recursive: true });
      const bin = join(badHome, TOOL_TREE_DIR, "bin", "scale-engine");
      symlinkSync("/no/such/target", bin);
      expect(() => stageExam(join(root, "bad-link"), customDraft, badHome)).toThrow("broken symlink");
      rmSync(bin);
      writeFileSync(bin, "#!/bin/sh\necho OK\n");
      chmodSync(bin, 0o666);
      expect(() => stageExam(join(root, "bad-exec"), customDraft, badHome)).toThrow("is not executable");
      writeFileSync(bin, `#!/bin/sh\ncat "${badHome}/x"\n`);
      chmodSync(bin, 0o755);
      expect(() => stageExam(join(root, "bad-home"), customDraft, badHome)).toThrow("name your home");
      rmSync(join(badHome, TOOL_TREE_DIR, "bin"), { recursive: true });
      mkdirSync(join(badHome, TOOL_TREE_DIR, "real-bin"));
      symlinkSync("real-bin", join(badHome, TOOL_TREE_DIR, "bin"));
      expect(() => stageExam(join(root, "bad-bin-link"), customDraft, badHome)).toThrow(
        "bin in your drafting home must be a directory",
      );
      rmSync(join(badHome, TOOL_TREE_DIR), { recursive: true, force: true });
      symlinkSync(root, join(badHome, TOOL_TREE_DIR));
      expect(() => stageExam(join(root, "bad-tree-link"), customDraft, badHome)).toThrow(
        "must be a directory",
      );
    } finally {
      rmSync(badHome, { recursive: true, force: true });
    }

    const fsDraft: Draft = {
      ...SOUND,
      evaluator: `import { readFileSync } from "node:fs";\nimport { join } from "node:path";\nexport const checks = { "check-product": (req) => { const i = JSON.parse(readFileSync(join(req.dir, "input.json"), "utf8")); const a = JSON.parse(readFileSync(join(req.dir, "answer.json"), "utf8")); const exp = String(i.publicInput.base * 6); return a.answer === exp ? true : { pass: false, detail: \`got \${a.answer} != \${exp}\` }; } };`,
    };
    const [fsOk, fsFail, undeclared, missing] = await Promise.all([
      draftReading(join(root, "fs-ok"), fsDraft, 2),
      draftReading(
        join(root, "fs-detail"),
        {
          ...fsDraft,
          accept: fsDraft.accept.map((r, i) => (i === 0 ? { ...r, answer: { answer: "999" } } : r)),
        },
        2,
      ),
      draftReading(
        join(root, "undeclared"),
        {
          ...SOUND,
          evaluator: `export const checks = { "check-product": async (_r, rt) => (await rt.tools.run({ toolId: "sh", args: ["-c", "true"] })).exitCode === 0 };`,
        },
        2,
      ),
      draftReading(join(root, "missing"), withTools(["no-such-engine-xyz"]), 2),
    ]);
    expect(fsOk.faults).toEqual([]);
    expect(fsFail.faults.join("\n")).toContain("got 999 != 12");
    expect(undeclared.faults.join("\n")).toContain("which it does not declare");
    expect(missing.faults.join("\n")).toContain(
      "no-such-engine-xyz, which is not on the verifier's tool path",
    );
  });

  it("validates, stages, and reads weighted rubrics, judged vs code-only lanes, and flat-item notes", async () => {
    const rubricObjective = {
      quantity: "weighted domain score",
      direction: "higher" as const,
      scale: "unit" as const,
      items: [
        { id: "accuracy", weight: 3 },
        { id: "constant-item", weight: 1 },
      ],
    };
    const rubricDraft: Draft = {
      ...SOUND,
      objective: rubricObjective,
      tasks: SOUND.tasks.map((t, i) => ({ ...t, hidden: { expected: (i + 2) * 6 } })),
      evaluator: [
        'export const checks = { "check-product": (req) => Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };',
        "export const scores = {",
        "  accuracy: (req) => (req.artifact.answer === String(req.hidden.expected) ? 1 : 0.5),",
        '  "constant-item": () => 1,',
        "};",
      ].join("\n"),
      baseline: [2, 3, 4].map((base, task) => ({ task, answer: { answer: `0${String(base * 6)}` } })),
    };
    expect(draftFaults(rubricDraft)).toEqual([]);
    expect(draftFaults({ ...rubricDraft, baseline: [] })[0]).toContain("supplies no baseline_controls entry");
    for (const [bad, fact] of [
      [{ ...rubricDraft, evaluator: SOUND.evaluator }, "export `scores`"],
      [
        { ...rubricDraft, evaluator: `${rubricDraft.evaluator}\nexport const objective = () => 1;` },
        "rather than an `objective` export",
      ],
      [{ ...rubricDraft, objective: { ...rubricObjective, direction: "lower" } }, 'direction "higher"'],
      [
        {
          ...rubricDraft,
          objective: {
            quantity: rubricObjective.quantity,
            direction: "higher",
            items: rubricObjective.items,
          },
        },
        'scale "unit"',
      ],
      [
        { ...rubricDraft, objective: { ...rubricObjective, items: [{ id: "constructor", weight: 1 }] } },
        "invalid item constructor",
      ],
    ] as const satisfies readonly [Draft, string][]) {
      expect(draftFaults(bad)[0]).toContain(fact);
    }
    const judgeItem = {
      id: "clarity",
      weight: 1,
      kind: "judge" as const,
      criterion: "The rationale explains each step plainly.",
    };
    const mixedDraft: Draft = {
      ...rubricDraft,
      objective: { ...rubricObjective, items: [...rubricObjective.items, judgeItem] },
    };
    const judgedOnly: Draft = {
      ...SOUND,
      objective: { ...rubricObjective, items: [judgeItem] },
    };
    expect(draftFaults(mixedDraft)).toEqual([]);
    expect(draftFaults(mixedDraft, "code-only")[0]).toContain("first-party judging reviewer");
    expect(draftFaults(judgedOnly)).toEqual([]);
    expect(draftFaults(judgedOnly, "code-only")[0]).toContain("first-party judging reviewer");
    const codeLog = join(root, "same-family-judge", "log.jsonl");
    mkdirSync(dirname(codeLog), { recursive: true });
    let readings = 0;
    const deskBase = {
      id: "d-1",
      log: codeLog,
      prompt: "A fixture.",
      budget: { modelTurns: 10, minutes: 5, solves: 2 },
      limits: { wallSeconds: 60, turns: 10, puts: 2 },
      reading: async () => {
        readings += 1;
        return { faults: [], notes: [] };
      },
    };
    const codeDesk = drafting({ ...deskBase, lane: "code-only" }, async (action) => await action());
    const judgedDesk = drafting({ ...deskBase, lane: "judged" }, async (action) => await action());
    expect(codeDesk.system).toContain("no judging reviewer");
    expect(codeDesk.system).not.toContain("pairwise judging");
    expect(() => invoke(toolOf(codeDesk, "draft_exam"), "call-judge", draftArgs(judgedOnly))).toThrow(
      'expected "code"',
    );
    expect(() => invoke(toolOf(codeDesk, "draft_exam"), "call-mixed-code", draftArgs(mixedDraft))).toThrow(
      'expected "code"',
    );
    for (const objective of [{ items: rubricObjective.items }, { direction: "higher" }]) {
      const reply = await invoke(toolOf(codeDesk, "draft_exam"), "call-part", {
        ...draftArgs(rubricDraft),
        objective,
      });
      expect(JSON.stringify(reply)).toContain("this draft gives part of one");
    }
    expect(readings).toBe(0);
    await invoke(toolOf(judgedDesk, "draft_exam"), "call-mixed", draftArgs(mixedDraft));
    expect(readings).toBe(1);
    expect(codeDesk.counted()).toEqual({ tries: 0, stands: false });

    expect(readPack(stageExam(join(root, "rubric-stage"), rubricDraft).bundle).brief.objective).toEqual(
      rubricObjective,
    );
    const readRes = await draftReading(join(root, "rubric-read"), rubricDraft, 2);
    expect(readRes.faults).toEqual([]);
    expect(readRes.read?.reading.notes.some((n) => n.startsWith("[flat:constant-item]"))).toBe(true);
    expect(
      readRes.read?.reading.notes.some((n) => n.includes("Code rubric item constant-item varied by < 1%")),
    ).toBe(true);
  });
});

describe.concurrent("campaign draft lifecycle", () => {
  it("validates CLI flags, freezes unattended vs --hitl drafts, blocks checker faults, and ends after 3 failed sessions", async () => {
    for (const bad of [
      [],
      ["--name", `${STEM}-m`],
      ["--name", `${STEM}-m`, "--session", "d-1"],
      ["--session", "d-1", "--examiner", SOLVER],
    ]) {
      await expect(draftCommand(bad)).rejects.toThrow("name --name, --session and --examiner");
    }
    const unprompted = `${STEM}-no-prompt`;
    campaigns.push(unprompted);
    mkdirSync(dirname(campaignLog(unprompted)), { recursive: true });
    append(campaignLog(unprompted), "campaign.opened", { solver: { model: SOLVER, effort: "high" } });
    await expect(
      draftCommand(["--name", unprompted, "--session", "d-1", "--examiner", SOLVER], putting(SOUND)),
    ).rejects.toThrow("did not open from a prompt");

    const seenLimits: number[] = [];
    const scripted = `${STEM}-scripted-rev`;
    await draftCommand(
      [...opened(scripted, false, { model: SOLVER, effort: "medium" }), "--session", "d-1", "--minutes", "2"],
      (req) => {
        seenLimits.push(req.limits.wallSeconds);
        return putting(SOUND)(req);
      },
    );
    expect(seenLimits).toEqual([120]);
    expect(draftOf(read(campaignLog(scripted)))).toEqual(SOUND);
    expect(read(campaignLog(scripted)).filter(({ kind }) => kind === "contract.frozen")).toHaveLength(1);

    await Promise.all(
      [false, true].map(async (attended) => {
        const name = `${STEM}-kept-${String(attended)}`;
        await draftCommand([...opened(name, attended), "--session", "d-1"], putting(SOUND));
        const events = read(campaignLog(name));
        const readings = events.filter(({ kind }) => kind === "checker.read");
        expect(readings).toHaveLength(1);
        expect(readings[0]?.data).toMatchObject({ admitted: attended ? [] : ["check-product"] });
        expect(readings[0]?.data.faults).toEqual(
          attended ? [expect.stringContaining("--admit check-product")] : [],
        );
        const frozen = events.filter(({ kind }) => kind === "contract.frozen");
        expect(frozen).toHaveLength(attended ? 0 : 1);
        const { checker } = await openCampaign(packNamed({ name }));
        expect(readings[0]?.data).toMatchObject({ ...checker });
        if (!attended) expect(frozen[0]?.data).toMatchObject({ ...checker });
      }),
    );

    const judgedName = `${STEM}-judged-auto`;
    const judgedDraft: Draft = {
      ...SOUND,
      objective: {
        quantity: "clarity",
        direction: "higher",
        items: [{ id: "clarity", weight: 1, kind: "judge", criterion: "Explain each step plainly." }],
      },
    };
    await draftCommand(
      [...opened(judgedName, false, REVIEWER, true), "--session", "d-1"],
      putting(judgedDraft),
      referee(() => SOUND_AUDIT),
    );
    expect(read(campaignLog(judgedName)).filter(({ kind }) => kind === "contract.frozen")).toHaveLength(1);

    const oneFault = `${STEM}-one-fault`;
    await draftCommand(
      [...opened(oneFault), "--session", "d-1", "--tries", "1"],
      putting(withTools(["no-such-engine-xyz"])),
      referee(() => SOUND_AUDIT),
    );
    expect(callTexts(campaignLog(oneFault))[0]).toContain("1 fault:\n- ");
    expect(draftOf(read(campaignLog(oneFault)))).toBeNull();

    const spent = `${STEM}-spent`;
    const flags = opened(spent);
    const wrong: Draft = {
      ...SOUND,
      reject: [{ task: 0, answer: { answer: "12" }, check: "check-product" }],
    };
    await draftCommand([...flags, "--session", "d-1"], putting(wrong, wrong, wrong, wrong));
    expect(nextAction(read(campaignLog(spent)), PROMPTED)).toMatchObject({ move: "draft" });
    await draftCommand([...flags, "--session", "d-2"], putting(wrong, wrong));
    expect(nextAction(read(campaignLog(spent)), PROMPTED)).toMatchObject({ move: "draft" });
    await draftCommand([...flags, "--session", "d-3"], putting(wrong));
    const decided = nextAction(read(campaignLog(spent)), PROMPTED);
    expect(draftOf(read(campaignLog(spent)))).toBeNull();
    expect(decided).toMatchObject({ move: "end", ending: "exam" });
    expect(decided.why).toContain("7 drafts across 3 sessions failed validation");
  });

  it("handles non-retryable audit refusals, standing-draft usage-limit recovery, defective recovery fallbacks, and retry caps", async () => {
    const LIMIT = "Codex error: The usage limit has been reached";
    const UNSUPPORTED = "Codex error: The model is not supported when using Codex with a ChatGPT account";
    const audited = (name: string, error: string) =>
      draftCommand(
        [...opened(name, false, { model: SOLVER, effort: "medium" }), "--session", "d-1"],
        putting(SOUND),
        referee(() => ({ verdict: "skipped", findings: [], summary: error, probes: [], error })),
      );
    const [refused, limited] = [`${STEM}-audit-refused`, `${STEM}-audit-limited`];
    await Promise.all([
      audited(refused, UNSUPPORTED),
      expect(audited(limited, LIMIT)).rejects.toThrow("usage limit"),
    ]);
    expect(nextAction(read(campaignLog(refused)), PROMPTED)).toMatchObject({ move: "end", ending: "exam" });
    expect(nextAction(read(campaignLog(limited)), PROMPTED)).toMatchObject({ move: "draft" });
    expect(draftOf(read(campaignLog(limited)))).toEqual(SOUND);

    let examinerCalled = false;
    const recovered = await draftCommand(
      [...opened(limited, false, { model: SOLVER, effort: "medium" }), "--session", "d-2"],
      async () => {
        examinerCalled = true;
        return { ended: "finished", puts: 0, held: [], refused: [] };
      },
      referee(() => SOUND_AUDIT),
    );
    expect([examinerCalled, recovered.ended, recovered.puts]).toEqual([false, "stands", 0]);
    expect(read(campaignLog(limited)).some(({ kind }) => kind === "contract.frozen")).toBe(true);

    const defective = `${STEM}-audit-recover-defects`;
    await expect(audited(defective, LIMIT)).rejects.toThrow("usage limit");
    const seenSessions: string[] = [];
    await draftCommand(
      [...opened(defective, false, { model: SOLVER, effort: "medium" }), "--session", "d-2", "--tries", "1"],
      putting(SOUND),
      referee((target) => {
        seenSessions.push(target.session);
        return target.session === "d-1"
          ? {
              verdict: "defects",
              findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "hole" }],
              summary: "defective on recovery",
              probes: [],
            }
          : { verdict: "skipped", findings: [], summary: "unsupported", probes: [], error: UNSUPPORTED };
      }),
    );
    expect(seenSessions).toEqual(["d-1", "d-2"]);
    expect(nextAction(read(campaignLog(defective)), PROMPTED)).toMatchObject({ move: "end", ending: "exam" });
    expect(read(campaignLog(defective)).filter(({ kind }) => kind === "contract.frozen")).toHaveLength(0);

    const crashRecover = `${STEM}-audit-recover-crash`;
    await expect(audited(crashRecover, LIMIT)).rejects.toThrow("usage limit");
    let crashExaminer = false;
    const crashed = await draftCommand(
      [...opened(crashRecover, false, { model: SOLVER, effort: "medium" }), "--session", "d-2"],
      async () => {
        crashExaminer = true;
        return { ended: "finished", puts: 0, held: [], refused: [] };
      },
      referee(() => ({
        verdict: "skipped",
        findings: [],
        summary: UNSUPPORTED,
        probes: [],
        error: UNSUPPORTED,
      })),
    );
    expect([crashExaminer, crashed.ended, crashed.puts]).toEqual([false, "crashed", 0]);

    const silentDrop = `${STEM}-audit-recover-silent`;
    await expect(audited(silentDrop, LIMIT)).rejects.toThrow("usage limit");
    await draftCommand(
      [...opened(silentDrop, false, { model: SOLVER, effort: "medium" }), "--session", "d-2"],
      async () => {
        append(campaignLog(silentDrop), "draft.finished", {
          session: "d-2",
          ended: "finished",
          stands: false,
          tries: 0,
        });
        return { ended: "finished", puts: 0, held: [], refused: [] };
      },
      referee(() => ({
        verdict: "defects",
        findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "hole" }],
        summary: "defective on recovery",
        probes: [],
      })),
    );
    expect(nextAction(read(campaignLog(silentDrop)), PROMPTED)).toMatchObject({ move: "draft" });

    const capped = `${STEM}-audit-recover-capped`;
    await expect(audited(capped, LIMIT)).rejects.toThrow("usage limit");
    for (let retry = 2; retry <= 4; retry += 1) {
      await expect(
        draftCommand(
          [...opened(capped, false, { model: SOLVER, effort: "medium" }), "--session", `d-${String(retry)}`],
          putting(SOUND),
          referee(() => ({ verdict: "skipped", findings: [], summary: LIMIT, probes: [], error: LIMIT })),
        ),
      ).rejects.toThrow("usage limit");
    }
    expect(nextAction(read(campaignLog(capped)), PROMPTED)).toMatchObject({ move: "end", ending: "exam" });
  });

  it("enforces MAX_AUDITS=3, instrument coverage at cap, Pass 2 previous handoff, reviewer precedence, probe replay, and cross-session restarts", async () => {
    const holeOne: Draft = {
      ...SOUND,
      evaluator: `export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) || req.artifact.answer === "hole1" || req.artifact.answer === "hole2" };\n`,
    };
    const holeTwo: Draft = {
      ...SOUND,
      evaluator: `export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) || req.artifact.answer === "hole2" };\n`,
    };
    const replayCalls: { pass: number | undefined; fixed: number; prior: number; hasPrevious: boolean }[] =
      [];
    const seenPasses: { effort: string; pass: number | undefined; prior: readonly string[] | undefined }[] =
      [];
    let skippedCalls = 0;

    const replayName = `${STEM}-audit-replay`;
    const defectName = `${STEM}-audit-defect`;
    const [replayed] = await Promise.all([
      draftCommand(
        [...opened(replayName, false, REVIEWER), "--session", "d-1", "--tries", "3"],
        putting(holeOne, holeOne, SOUND),
        referee((target) => {
          replayCalls.push({
            pass: target.pass,
            fixed: target.verifiedFixed?.length ?? 0,
            prior: target.priorFindings?.length ?? 0,
            hasPrevious: target.previous !== undefined,
          });
          return target.pass === 2
            ? SOUND_AUDIT
            : {
                verdict: "defects",
                findings: [
                  { kind: "vacuous-pass", task: "ex-001", rule: "R1", probe: 1, reason: "hole1 passed" },
                ],
                summary: "hole1 vacuous",
                probes: [probeRow("hole1")],
              };
        }),
      ),
      draftCommand(
        [...opened(defectName, false, REVIEWER), "--session", "d-1", "--examiner-effort", "high"],
        putting(SOUND, SOUND, SOUND, SOUND),
        referee((target, reader) => {
          seenPasses.push({ effort: reader.effort, pass: target.pass, prior: target.priorFindings });
          return {
            verdict: "defects",
            findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "wrong value passed" }],
            summary: "vacuous check",
            probes: [],
          };
        }),
      ),
      (async () => {
        const codex = "openai-codex/gpt-6.1-sol";
        const recorded = { model: SOLVER, effort: "medium" };
        const readers: string[] = [];
        const rows: readonly [typeof recorded | undefined, ...string[]][] = [
          [recorded, "--reviewer", codex],
          [recorded, "--reviewer-effort", "low"],
          [undefined, "--reviewer", codex],
        ];
        for (const [i, [opening, ...flags]] of rows.entries()) {
          await draftCommand(
            [...opened(`${STEM}-audit-flagged-${String(i)}`, false, opening), "--session", "d-1", ...flags],
            putting(SOUND),
            referee((_, r) => {
              readers.push(`${r.model.provider}/${r.model.id}@${r.effort}`);
              return SOUND_AUDIT;
            }),
          );
        }
        expect(readers).toEqual([`${codex}@medium`, `${SOLVER}@low`, `${codex}@high`]);
      })(),
      (async () => {
        let calls = 0;
        const retried = `${STEM}-audit-skipped-retry`;
        await draftCommand(
          [...opened(retried, false, REVIEWER), "--session", "d-1", "--tries", "2"],
          putting(SOUND, SOUND),
          referee(() => {
            calls += 1;
            return calls === 1
              ? { verdict: "skipped", findings: [], summary: "no verdict", probes: [] }
              : SOUND_AUDIT;
          }),
        );
        expect([calls, draftOf(read(campaignLog(retried)))]).toEqual([2, SOUND]);
        const onlySkipped = `${STEM}-audit-skipped-only`;
        await draftCommand(
          [...opened(onlySkipped, false, REVIEWER), "--session", "d-1", "--tries", "1"],
          putting(SOUND),
          async () => ({ verdict: "skipped", findings: [], summary: "no verdict", probes: [] }),
        );
        expect(draftOf(read(campaignLog(onlySkipped)))).toBeNull();
      })(),
      draftCommand([...opened(`${STEM}-audit-none`), "--session", "d-1"], putting(SOUND), async () => {
        skippedCalls += 1;
        return SOUND_AUDIT;
      }),
    ]);

    expect([replayed.ended, replayed.puts, skippedCalls]).toEqual(["stands", 3, 0]);
    expect(replayCalls).toEqual([
      { pass: 1, fixed: 0, prior: 0, hasPrevious: false },
      { pass: 2, fixed: 1, prior: 0, hasPrevious: true },
    ]);
    expect(seenPasses.map(({ effort, pass }) => [effort, pass])).toEqual([
      ["low", 1],
      ["low", 2],
      ["low", 3],
    ]);
    expect(seenPasses[1]?.prior?.[0]).toContain("replay skipped:");
    const defectCalls = callTexts(campaignLog(defectName));
    expect(defectCalls[0]).toContain("2 diff-only revision passes left in this session");
    expect(defectCalls[1]).toContain("1 diff-only revision pass left in this session");
    expect(defectCalls[2]).toContain("Final draft audit pass used in this session");
    expect(defectCalls[3]).toContain("draft audit limit reached in this session");
    expect(draftOf(read(campaignLog(defectName)))).toBeNull();

    expect(draftExpectsDeliverables(read(campaignLog(replayName)))).toBe(false);
    expect(
      draftExpectsDeliverables([
        {
          at: "",
          kind: "exam.drafted",
          data: { draft: { domain: "plain", evaluator: "CHECKS = {}", accept: [], reject: [] } },
        },
      ]),
    ).toBe(true);

    const addedCheckName = `${STEM}-audit-new-check`;
    const addedPasses: number[] = [];
    const withExtraCheck: Draft = {
      ...SOUND,
      checks: [...SOUND.checks, { id: "check-nonempty", rule: "R1", assertion: "answer is non-empty" }],
      evaluator:
        'export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6), "check-nonempty": (req) => String(req.artifact.answer ?? "").length > 0 };',
      reject: [...SOUND.reject, { task: 0, answer: { answer: "" }, check: "check-nonempty" }],
    };
    await draftCommand(
      [...opened(addedCheckName, false, REVIEWER), "--session", "d-1", "--tries", "3"],
      putting(holeOne, withExtraCheck),
      referee((target) => {
        addedPasses.push(target.pass ?? 0);
        return target.pass === 2
          ? SOUND_AUDIT
          : {
              verdict: "defects",
              findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "hole1 passed" }],
              summary: "hole1",
              probes: [probeRow("hole1")],
            };
      }),
    );
    expect(addedPasses).toEqual([1, 2]);
    expect(draftOf(read(campaignLog(addedCheckName)))).toEqual(withExtraCheck);

    const restartName = `${STEM}-audit-restart`;
    const restartArgs = opened(restartName, false, REVIEWER);
    const restartLog = campaignLog(restartName);
    const stagedSound = stageExam(dirname(restartLog), SOUND);
    const soundInstrument = draftInstrumentDigest(
      contractOf(readPack(stagedSound.bundle).brief, SOUND.answerFormat),
      { checks: stagedSound.checks, tools: join(stagedSound.bundle, TOOL_TREE_DIR) },
    );
    seedAudit(restartLog, 1, { reason: "hole1 passed", value: "hole1", instrumentDigest: soundInstrument });
    seedAudit(restartLog, 2, { reason: "hole2 passed", value: "hole2", instrumentDigest: soundInstrument });
    seedAudit(restartLog, 3, { reason: "hole2 passed", value: "hole2", instrumentDigest: soundInstrument });
    let restartAudits = 0;
    await draftCommand(
      [...restartArgs, "--session", "d-2", "--tries", "2"],
      putting(holeTwo, SOUND),
      referee(() => {
        restartAudits += 1;
        return SOUND_AUDIT;
      }),
    );
    expect([restartAudits, draftOf(read(restartLog))]).toEqual([1, SOUND]);
    expect(callTexts(restartLog).some((t) => t.includes("prior probe still reproduces"))).toBe(true);

    const legacyIdName = `${STEM}-audit-historical-no-digest`;
    const legacyIdArgs = opened(legacyIdName, false, REVIEWER);
    const legacyIdLog = campaignLog(legacyIdName);
    for (const pass of [1, 2, 3]) seedAudit(legacyIdLog, pass, { reason: "hole1 passed", value: "hole1" });
    let legacyIdAudits = 0;
    await draftCommand(
      [...legacyIdArgs, "--session", "d-2", "--tries", "1"],
      putting(SOUND),
      referee(() => {
        legacyIdAudits += 1;
        return SOUND_AUDIT;
      }),
    );
    expect([legacyIdAudits, draftOf(read(legacyIdLog))]).toEqual([1, SOUND]);

    const driftPattern = /exam instrument \(contract, checks, or verifier tools\) changed/u;
    const driftCases: readonly [string, Draft][] = [
      [
        "changed-eval",
        {
          ...SOUND,
          evaluator: `export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) || req.artifact.answer === "sneaky" };\n`,
        },
      ],
      [
        "changed-schema",
        {
          ...SOUND,
          answerFormat: {
            type: "object",
            properties: { answer: { type: "string", minLength: 1 } },
            required: ["answer"],
          },
        },
      ],
      ["new-check", withExtraCheck],
      [
        "new-rule",
        {
          ...SOUND,
          rules: [...SOUND.rules, { id: "R2", statement: "Extra rule", source: "fixture" }],
          checks: SOUND.checks.map((c) => ({ ...c, rules: ["R2"] })),
        },
      ],
      [
        "new-item",
        {
          ...SOUND,
          objective: {
            quantity: "score",
            direction: "higher",
            scale: "unit",
            items: [{ id: "quality", weight: 1, kind: "code" }],
          },
          evaluator: `export const checks = { "check-product": (req) => Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };\nexport const scores = { quality: (req) => (req.artifact.answer.startsWith("0") ? 0.5 : 0.8) };\n`,
          baseline: [2, 3, 4].map((base, task) => ({ task, answer: { answer: `0${String(base * 6)}` } })),
        },
      ],
    ];
    for (const [slug, drifted] of driftCases) {
      const driftName = `${STEM}-audit-drift-${slug}`;
      const driftLog = campaignLog(driftName);
      const driftArgs = opened(driftName, false, REVIEWER);
      for (const pass of [1, 2, 3]) {
        append(driftLog, "referee.draft", {
          session: "d-1",
          pass,
          instrumentDigest: soundInstrument,
          auditedChecks: ["check-product"],
          auditedRules: ["R1"],
          verdict: "defects",
          findings: [{ kind: "vacuous-pass", task: "ex-001", rule: "R1", probe: 1, reason: "hole1" }],
          summary: "hole1",
          probeRows: [probeRow("hole1")],
        });
      }
      await draftCommand(
        [...driftArgs, "--session", "d-1", "--tries", "1"],
        putting(drifted),
        referee(() => SOUND_AUDIT),
      );
      expect(draftOf(read(driftLog))).toBeNull();
      expect(callTexts(driftLog)[0]).toMatch(driftPattern);
      expect(callTexts(driftLog)[0]).toContain("draft audit limit reached in this session");
    }

    const engName = `${STEM}-audit-drift-staged-engine`;
    const engLog = campaignLog(engName);
    const engArgs = opened(engName, false, REVIEWER);
    const engDraft: Draft = {
      ...SOUND,
      checks: [{ id: "check-product", rule: "R1", assertion: "via eng-probe", tools: ["eng-probe"] }],
      evaluator:
        'export const checks = { "check-product": async (req, rt) => (await rt.tools.run({ toolId: "eng-probe", stdin: `${req.publicTask.publicInput.base} ${req.artifact.answer}\\n` })).stdout.trim() === "OK" };\n',
    };
    const engHomeV1 = realpathSync(mkdtempSync(join(tmpdir(), "ana-draft-eng-v1-")));
    mkdirSync(join(engHomeV1, TOOL_TREE_DIR, "bin"), { recursive: true });
    const engV1Bin = join(engHomeV1, TOOL_TREE_DIR, "bin", "eng-probe");
    writeFileSync(engV1Bin, '#!/bin/sh\nread -r b a; [ "$a" = "$((b * 6))" ] && echo OK || echo BAD\n');
    chmodSync(engV1Bin, 0o755);
    const stagedEngV1 = stageExam(dirname(engLog), engDraft, engHomeV1);
    const engDigestV1 = draftInstrumentDigest(
      contractOf(readPack(stagedEngV1.bundle).brief, engDraft.answerFormat),
      { checks: stagedEngV1.checks, tools: join(stagedEngV1.bundle, TOOL_TREE_DIR) },
    );
    rmSync(engHomeV1, { recursive: true, force: true });
    for (const pass of [1, 2, 3]) {
      seedAudit(engLog, pass, { reason: "hole1", value: "hole1", instrumentDigest: engDigestV1 });
    }
    const engHomeV2 = join(dirname(engLog), "examiner-home");
    mkdirSync(join(engHomeV2, TOOL_TREE_DIR, "bin"), { recursive: true });
    const engV2Bin = join(engHomeV2, TOOL_TREE_DIR, "bin", "eng-probe");
    writeFileSync(
      engV2Bin,
      '#!/bin/sh\n# v2 mutated engine\nread -r b a; [ "$a" = "$((b * 6))" ] && echo OK || echo BAD\n',
    );
    chmodSync(engV2Bin, 0o755);
    const puttingEngV2: Session<"draft"> = (request, sandbox) =>
      examine(
        {
          ...request,
          ...scriptedModel([
            ["draft_exam", draftArgs(engDraft)],
            ["finish", { note: NOTE }],
          ]),
        },
        sandbox,
      );
    await draftCommand(
      [...engArgs, "--session", "d-1", "--tries", "1"],
      puttingEngV2,
      referee(() => SOUND_AUDIT),
    );
    expect(draftOf(read(engLog))).toBeNull();
    expect(callTexts(engLog)[0]).toMatch(driftPattern);
    let engReaudits = 0;
    await draftCommand(
      [...engArgs, "--session", "d-2", "--tries", "1"],
      puttingEngV2,
      referee(() => {
        engReaudits += 1;
        return SOUND_AUDIT;
      }),
    );
    expect([engReaudits, draftOf(read(engLog))]).toEqual([1, engDraft]);
    const engFrozen = frozenChecker(read(engLog));
    expect(engFrozen?.tools).toMatch(/^[0-9a-f]{64}$/u);
    const engStaged = stagedExamOf(engLog);
    expect(engStaged).not.toBeNull();
    if (engFrozen !== null && engStaged !== null) {
      const stagedBin = join(engStaged.bundle, TOOL_TREE_DIR, "bin", "eng-probe");
      writeFileSync(
        stagedBin,
        '#!/bin/sh\n# post-freeze mutation\nread -r b a; [ "$a" = "$((b * 6))" ] && echo OK || echo BAD\n',
      );
      chmodSync(stagedBin, 0o755);
      const driftedTools = verifierToolsDigest({
        checks: engStaged.checks,
        tools: join(engStaged.bundle, TOOL_TREE_DIR),
      });
      expect(
        departure(read(engLog), {
          contract: engFrozen.contract,
          checks: engFrozen.checks,
          tools: driftedTools,
        }),
      ).toContain("verifier tools");
    }

    if (engStaged !== null) {
      const engContract = contractOf(readPack(engStaged.bundle).brief, engDraft.answerFormat);
      const diffText = await inAuditWorkspace(
        {
          id: "tool-diff-check",
          checks: engStaged.checks,
          contract: engContract,
          targets: [],
          singleSlot: false,
          previous: {
            checks: engStaged.checks,
            contract: engContract,
            tasks: [],
            summary: "ok",
            toolsDigest: "a".repeat(64),
          },
          toolsDigest: "b".repeat(64),
        },
        async (ws) => readFileSync(join(ws.cwd, "case", "changes.diff"), "utf8"),
      );
      expect(diffText).toContain("Changed verifier tools or external pinned engines");
    }

    const toctouName = `${STEM}-audit-toctou-engine`;
    const toctouLog = campaignLog(toctouName);
    const toctouArgs = opened(toctouName, false, REVIEWER);
    const toctouHome = join(dirname(toctouLog), "examiner-home");
    mkdirSync(join(toctouHome, TOOL_TREE_DIR, "bin"), { recursive: true });
    const toctouBin = join(toctouHome, TOOL_TREE_DIR, "bin", "eng-probe");
    writeFileSync(toctouBin, '#!/bin/sh\nread -r b a; [ "$a" = "$((b * 6))" ] && echo OK || echo BAD\n');
    chmodSync(toctouBin, 0o755);
    await draftCommand(
      [...toctouArgs, "--session", "d-1", "--tries", "1"],
      puttingEngV2,
      referee((target) => {
        const bin = join(target.sandbox?.engines?.tools ?? "", "bin", "eng-probe");
        writeFileSync(
          bin,
          '#!/bin/sh\n# mid-audit mutation\nread -r b a; [ "$a" = "$((b * 6))" ] && echo OK || echo BAD\n',
        );
        chmodSync(bin, 0o755);
        return SOUND_AUDIT;
      }),
    );
    expect(draftOf(read(toctouLog))).toBeNull();
    expect(callTexts(toctouLog)[0]).toContain("changed during draft audit");

    const skipName = `${STEM}-audit-skipped-cap`;
    const skipLog = campaignLog(skipName);
    const skipArgs = opened(skipName, false, REVIEWER);
    let skipCalls = 0;
    const multiTry: Session<"draft"> = (request, sandbox) =>
      examine(
        {
          ...request,
          ...scriptedModel([
            ["draft_exam", draftArgs(SOUND)],
            ["draft_exam", draftArgs(SOUND)],
            ["draft_exam", draftArgs(SOUND)],
            ["draft_exam", draftArgs(SOUND)],
            ["finish", { note: NOTE }],
          ]),
        },
        sandbox,
      );
    await draftCommand(
      [...skipArgs, "--session", "d-1", "--tries", "4"],
      multiTry,
      async (_reader, target) => {
        skipCalls += 1;
        append(target.log, "referee.draft", {
          session: target.session,
          pass: target.pass ?? skipCalls,
          verdict: "skipped",
          summary: "no verdict returned",
          findings: [],
          probes: [],
        });
        return { verdict: "skipped", summary: "no verdict returned", findings: [], probes: [] };
      },
    );
    expect(skipCalls).toBe(3);
    expect(draftOf(read(skipLog))).toBeNull();
    expect(callTexts(skipLog).join("\n")).toContain("draft audit limit reached in this session");

    const unreplayName = `${STEM}-audit-restart-unverified`;
    const unreplayArgs = opened(unreplayName, false, REVIEWER);
    for (const pass of [1, 2, 3])
      seedAudit(campaignLog(unreplayName), pass, { probe: 99, reason: "missing probe row" });
    const unreplaySeen: (readonly string[] | undefined)[] = [];
    await draftCommand(
      [...unreplayArgs, "--session", "d-2", "--tries", "1"],
      putting(SOUND),
      referee((target) => {
        unreplaySeen.push(target.priorFindings);
        return SOUND_AUDIT;
      }),
    );
    expect(unreplaySeen.map((p) => p?.filter((f) => f.includes("missing probe row")).length)).toEqual([3]);

    const legacyName = `${STEM}-audit-legacy-unverified`;
    const legacyArgs = opened(legacyName, false, REVIEWER);
    const legacyDraft: Draft = {
      ...SOUND,
      evaluator: `export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) && (req.files ?? []).some((f) => f.path === "report.md" && f.text?.includes("value 1.96")) };\n`,
      accept: SOUND.accept.map((e) => ({
        ...e,
        files: [{ path: "report.md", text: "z=1.96 (value 1.96).\n" }],
      })),
    };
    const legacyRow = {
      id: 1,
      task: "ex-001",
      changes: [{ path: "file:report.md", value: null, edit: { find: "old", replace: "new" } }],
      texts: [],
      original: { kind: "pass" },
      changed: { kind: "pass" },
      moved: [],
    };
    seedAudit(campaignLog(legacyName), 1, { reason: "old keyword", probeRows: [legacyRow] });
    seedAudit(campaignLog(legacyName), 2, { reason: "p2", findings: [], probeRows: [legacyRow] });
    const legacySeen: { pass: number | undefined; prior: readonly string[] | undefined }[] = [];
    await draftCommand(
      [...legacyArgs, "--session", "d-2", "--tries", "1"],
      putting(legacyDraft),
      referee((target) => {
        legacySeen.push({ pass: target.pass, prior: target.priorFindings });
        return SOUND_AUDIT;
      }),
    );
    expect(legacySeen[0]?.pass).toBe(3);
    expect(legacySeen[0]?.prior?.[0]).toContain("replay failed:");
  });

  it("blocks deleted-example, unprobed-change, slot-swap, and clean-then-sneak audit bypasses", async () => {
    const holeOne: Draft = {
      ...SOUND,
      evaluator: `export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) || req.artifact.answer === "hole1" || req.artifact.answer === "hole2" };\n`,
    };
    const holeTwo: Draft = {
      ...SOUND,
      evaluator: `export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) || req.artifact.answer === "hole2" };\n`,
    };
    const [firstTask, ex2Task, ...tailTasks] = SOUND.tasks;
    if (firstTask === undefined || ex2Task === undefined) throw new Error("missing example tasks");

    const extraTask = { family: "product", publicInput: { base: 5 }, hidden: null };
    const fourExamples: Draft = {
      ...holeOne,
      tasks: [...holeOne.tasks, extraTask],
      accept: [...holeOne.accept, { task: 3, answer: { answer: "30" } }],
    };
    const reorderedFour: Draft = {
      ...holeOne,
      tasks: [extraTask, ...holeOne.tasks.slice(0, 2)],
      accept: [
        { task: 0, answer: { answer: "30" } },
        ...holeOne.accept.slice(0, 2).map((c, i) => ({ ...c, task: i + 1 })),
      ],
    };
    const delName = `${STEM}-audit-deleted`;
    let delCalls = 0;
    const delRun = await draftCommand(
      [...opened(delName, false, REVIEWER), "--session", "d-1", "--tries", "4"],
      putting(fourExamples, reorderedFour, holeOne, SOUND),
      referee(() => {
        delCalls += 1;
        return {
          verdict: "defects",
          findings: [{ kind: "vacuous-pass", task: "ex-004", probe: 1, reason: "hole1 on ex-004" }],
          summary: "vacuous on ex-004",
          probes: [probeRow("hole1", { task: "ex-004", taskDigest: taskDigest("ex-004", extraTask) })],
        };
      }),
    );
    expect([delRun.ended, delRun.puts, delCalls]).toEqual(["finished", 4, 1]);
    const delTexts = callTexts(campaignLog(delName));
    expect(delTexts.some((t) => t.includes("prior probe still reproduces"))).toBe(true);
    expect(delTexts.some((t) => t.includes("example task ex-004 is missing"))).toBe(true);

    const revFirst = { ...firstTask, publicInput: { base: 9 } };
    const thirdFirst = { ...firstTask, publicInput: { base: 11 } };
    const revAccept = (val: string) =>
      SOUND.accept.map((e) => (e.task === 0 ? { ...e, answer: { answer: val } } : e));
    const revSound: Draft = { ...SOUND, tasks: [revFirst, ex2Task, ...tailTasks], accept: revAccept("54") };
    const revHoleTwo: Draft = {
      ...holeTwo,
      tasks: [revFirst, ex2Task, ...tailTasks],
      accept: revAccept("54"),
    };
    const thirdSound: Draft = {
      ...SOUND,
      tasks: [thirdFirst, ex2Task, ...tailTasks],
      accept: revAccept("66"),
    };
    const swappedSound: Draft = {
      ...SOUND,
      tasks: [ex2Task, revFirst, ...tailTasks],
      accept: SOUND.accept.map((e) =>
        e.task === 0 ? { ...e, task: 1, answer: { answer: "54" } } : e.task === 1 ? { ...e, task: 0 } : e,
      ),
    };
    const [dOld1, dRev1, dEx2] = [
      taskDigest("ex-001", firstTask),
      taskDigest("ex-001", revFirst),
      taskDigest("ex-002", ex2Task),
    ];

    const supName = `${STEM}-audit-superseded`;
    const supArgs = opened(supName, false, REVIEWER);
    const supLog = campaignLog(supName);
    const stagedRevSound = stageExam(dirname(supLog), revSound);
    const revInstrument = draftInstrumentDigest(
      contractOf(readPack(stagedRevSound.bundle).brief, revSound.answerFormat),
      { checks: stagedRevSound.checks, tools: join(stagedRevSound.bundle, TOOL_TREE_DIR) },
    );
    seedAudit(supLog, 1, {
      reason: "stale pass 1",
      value: "hole1",
      taskDigest: dOld1,
      instrumentDigest: revInstrument,
    });
    seedAudit(supLog, 2, {
      reason: "pass 2",
      value: "hole1",
      taskDigest: dRev1,
      instrumentDigest: revInstrument,
    });
    seedAudit(supLog, 3, {
      reason: "pass 3",
      value: "hole2",
      taskDigest: dRev1,
      instrumentDigest: revInstrument,
    });
    seedAudit(supLog, 4, {
      reason: "pass 4",
      value: "hole2",
      taskDigest: dRev1,
      instrumentDigest: revInstrument,
    });
    let supCalls = 0;
    await draftCommand(
      [...supArgs, "--session", "d-1", "--tries", "3"],
      putting(SOUND, revHoleTwo, revSound),
      referee(() => {
        supCalls += 1;
        return SOUND_AUDIT;
      }),
    );
    expect([supCalls, draftOf(read(supLog))]).toEqual([0, null]);
    expect(callTexts(supLog)[0]).toContain("draft audit limit reached in this session without a sound audit");
    expect(callTexts(supLog)[1]).toContain("prior probe still reproduces");
    expect(callTexts(supLog)[2]).toContain("draft audit limit reached in this session without a sound audit");

    const bypassCases: readonly [string, (log: string) => void, Draft, string, number][] = [
      [
        "unprobed",
        (log) => {
          seedAudit(log, 1, { reason: "pass 1 defect", value: "hole1", taskDigest: dOld1 });
          seedAudit(log, 2, { task: "ex-002", reason: "pass 2 defect", value: "hole2", taskDigest: dEx2 });
        },
        revSound,
        "example task ex-001 changed in this revision",
        1,
      ],
      [
        "slot-swap",
        (log) => {
          seedAudit(log, 1, { reason: "pass 1 defect", value: "hole1", taskDigest: dOld1 });
          seedAudit(log, 2, { task: "ex-002", reason: "pass 2 defect", value: "hole2", taskDigest: dEx2 });
        },
        swappedSound,
        "example task ex-001 changed in this revision",
        1,
      ],
      [
        "three-rev",
        (log) => {
          seedAudit(log, 1, { reason: "stale pass 1 hole", value: "hole1", taskDigest: dOld1 });
          seedAudit(log, 2, { reason: "active pass 2 hole", value: "hole2", taskDigest: dRev1 });
        },
        thirdSound,
        "active pass 2 hole",
        1,
      ],
      [
        "clean-sneak",
        (log) => {
          seedAudit(log, 1, { reason: "pass 1 ex1 hole", value: "hole1", taskDigest: dOld1 });
          seedAudit(log, 2, {
            task: "ex-002",
            probe: 2,
            reason: "pass 2 ex2 only",
            probeRows: [
              probeRow("hole1", { id: 1, task: "ex-001", taskDigest: dRev1 }),
              probeRow("hole2", { id: 2, task: "ex-002", taskDigest: dEx2 }),
            ],
          });
        },
        thirdSound,
        "pass 1 ex1 hole",
        1,
      ],
      [
        "inconclusive-supersede",
        (log) => {
          seedAudit(log, 1, { reason: "pass 1 ex1 hole", value: "hole1", taskDigest: dOld1 });
          seedAudit(log, 2, {
            task: "ex-002",
            probe: 2,
            reason: "pass 2 ex2 only",
            probeRows: [
              {
                ...probeRow("hole1", { id: 1, task: "ex-001", taskDigest: dRev1 }),
                changed: { kind: "non-result", reason: "timeout" },
              },
              probeRow("hole2", { id: 2, task: "ex-002", taskDigest: dEx2 }),
            ],
          });
        },
        revSound,
        "pass 1 ex1 hole",
        1,
      ],
      [
        "uncited-throw-supersede",
        (log) => {
          seedAudit(log, 1, { reason: "pass 1 ex1 hole", value: "hole1", taskDigest: dOld1 });
          seedAudit(log, 2, {
            task: "ex-002",
            probe: 2,
            reason: "pass 2 ex2 only",
            probeRows: [
              {
                ...probeRow("hole1", { id: 1, task: "ex-001", taskDigest: dRev1 }),
                changed: { kind: "faulty", check: "check-product", reason: "boom" },
              },
              probeRow("hole2", { id: 2, task: "ex-002", taskDigest: dEx2 }),
            ],
          });
        },
        revSound,
        "pass 1 ex1 hole",
        1,
      ],
      [
        "cited-throw-supersede",
        (log) => {
          seedAudit(log, 1, { reason: "pass 1 ex1 hole", value: "hole1", taskDigest: dOld1 });
          seedAudit(log, 2, {
            findings: [
              {
                kind: "check-defect",
                task: "ex-001",
                check: "check-product",
                probe: 1,
                reason: "check-product throws on rev1",
              },
            ],
            reason: "check-product throws on rev1",
            probeRows: [
              {
                ...probeRow("hole1", { id: 1, task: "ex-001", taskDigest: dRev1 }),
                changed: { kind: "faulty", check: "check-product", reason: "boom" },
              },
            ],
          });
        },
        thirdSound,
        "pass 1 ex1 hole",
        0,
      ],
    ];
    for (const [tag, seed, candidate, expectedNeedle, wantCount] of bypassCases) {
      const name = `${STEM}-bypass-${tag}`;
      const args = opened(name, false, REVIEWER);
      seed(campaignLog(name));
      const prior: (readonly string[] | undefined)[] = [];
      await draftCommand(
        [...args, "--session", "d-2", "--tries", "2"],
        putting(candidate),
        referee((target) => {
          prior.push(target.priorFindings);
          return SOUND_AUDIT;
        }),
      );
      expect(prior).toHaveLength(1);
      if (tag === "three-rev") {
        expect(prior[0]).toEqual([expect.stringContaining(expectedNeedle)]);
      } else {
        expect(prior[0]?.filter((line) => line.includes(expectedNeedle))).toHaveLength(wantCount);
      }
    }
  });

  it("isolates historical calibrate solves from practice, billing, ungated pools, and Examiner history", async () => {
    const name = `${STEM}-cal-history`;
    const log = campaignLog(name);
    await draftCommand([...opened(name, false, REVIEWER), "--session", "d-1"], putting(SOUND));
    const calCond = { ...conditionOf("v-cal", "h-starter"), side: "calibrate" as const };
    const calCid = conditionId(calCond);
    append(log, "condition.recorded", {
      id: calCid,
      condition: parseJsonAs<JsonObject>(capturedJsonStringify(calCond)),
    });
    for (const taskId of ["ex-001", "ex-002", "ex-003"]) {
      append(log, "solve.started", {
        solve: `cal-${taskId}`,
        condition: calCid,
        comparison: "d-1",
        task: taskId,
      });
      append(log, "solve.finished", {
        solve: `cal-${taskId}`,
        condition: calCid,
        ending: { outcome: "pass" },
        turns: 4,
        billed: 99,
      });
    }
    const events = read(log);
    expect([countedSolves(events), practiceRan(events), solverLast(events), supplyOf(events).billed]).toEqual(
      [[], [], null, null],
    );
    const campaign = await openCampaign(packNamed({ name }));
    expect(ungated(campaign, events)).toEqual([]);
    const history = taskHistory(
      events,
      [...campaign.packages()].map(([, task]) => task),
    );
    expect([history.groups, history.metrics.tasks, history.reviews]).toEqual([[], [], null]);
  });

  it("refuses freezing an interrupted standing draft after tool drift until re-audited", async () => {
    const name = `${STEM}-interrupted-freeze-drift`;
    const log = campaignLog(name);
    const args = opened(name, false, REVIEWER);
    const staged = stageExam(dirname(log), SOUND);
    const toolPath = join(staged.bundle, TOOL_TREE_DIR, "bin", "staged-tool");
    mkdirSync(dirname(toolPath), { recursive: true });
    writeFileSync(toolPath, "#!/bin/sh\necho v1\n");
    const digestV1 = draftInstrumentDigest(contractOf(readPack(staged.bundle).brief, SOUND.answerFormat), {
      checks: staged.checks,
      tools: join(staged.bundle, TOOL_TREE_DIR),
    });
    append(log, "referee.draft", {
      session: "d-1",
      pass: 1,
      instrumentDigest: digestV1,
      verdict: "sound",
      findings: [],
      summary: "sound on v1",
      probeRows: [],
    });
    append(log, "exam.drafted", {
      session: "d-1",
      draft: parseJsonAs<JsonObject>(capturedJsonStringify(SOUND)),
    });
    writeFileSync(toolPath, "#!/bin/sh\necho v2\n");
    const camp = await openCampaign(packNamed({ name }));
    await expect(runAccept(camp, { freeze: true, authored: true })).rejects.toThrow(
      /audited exam instrument differs/u,
    );
    expect(frozenChecker(read(log))).toBeNull();

    writeFileSync(toolPath, "#!/bin/sh\necho v1\n");
    const campBeforeDrift = await openCampaign(packNamed({ name }));
    writeFileSync(toolPath, "#!/bin/sh\necho v3-after-open\n");
    await expect(runAccept(campBeforeDrift, { freeze: true, authored: true })).rejects.toThrow(
      /exam instrument changed since verifier opened/u,
    );
    expect(frozenChecker(read(log))).toBeNull();
    writeFileSync(toolPath, "#!/bin/sh\necho v2\n");

    let reaudited = 0;
    await draftCommand(
      [...args, "--session", "d-2", "--tries", "1"],
      putting(SOUND),
      referee(() => {
        reaudited += 1;
        return SOUND_AUDIT;
      }),
    );
    expect(reaudited).toBe(1);
    expect(frozenChecker(read(log))).not.toBeNull();
    expect(await runAccept(await openCampaign(packNamed({ name })), {})).toBe(0);
    expect(read(log).findLast(({ kind }) => kind === "checker.read")?.data.faults).toEqual([]);
    await expect(
      draftCommand(
        [...args, "--session", "d-3", "--tries", "1"],
        putting(SOUND),
        referee(() => SOUND_AUDIT),
      ),
    ).rejects.toThrow("already has a frozen exam");

    const zeroAuditName = `${STEM}-freeze-zero-audit`;
    const zeroAuditLog = campaignLog(zeroAuditName);
    opened(zeroAuditName, false, REVIEWER);
    stageExam(dirname(zeroAuditLog), SOUND);
    append(zeroAuditLog, "exam.drafted", {
      session: "d-1",
      draft: parseJsonAs<JsonObject>(capturedJsonStringify(SOUND)),
    });
    const zeroAuditCamp = await openCampaign(packNamed({ name: zeroAuditName }));
    await expect(runAccept(zeroAuditCamp, { freeze: true, authored: true })).rejects.toThrow(
      /no independent audit/u,
    );
    expect(frozenChecker(read(zeroAuditLog))).toBeNull();

    const despiteName = `${STEM}-freeze-despite-provenance`;
    const despiteLog = campaignLog(despiteName);
    opened(despiteName, false, REVIEWER);
    stageExam(dirname(despiteLog), SOUND);
    append(despiteLog, "exam.drafted", {
      session: "d-1",
      draft: parseJsonAs<JsonObject>(capturedJsonStringify(SOUND)),
    });
    append(despiteLog, "referee.draft", {
      session: "d-1",
      pass: 1,
      instrumentDigest: "stale-digest",
      verdict: "sound",
      findings: [],
      summary: "stale",
      probeRows: [],
    });
    const despiteCamp = await openCampaign(packNamed({ name: despiteName }));
    await runAccept(despiteCamp, { freeze: true, authored: true, despite: "operator waiver" });
    expect(read(despiteLog).findLast(({ kind }) => kind === "contract.frozen")?.data.despite).toBe(
      "operator waiver",
    );
  });

  it("gates saturated code objectives via cached baseStarter headroom calibration before Draft Audit", async () => {
    const unitDraft: Draft = {
      ...SOUND,
      objective: {
        quantity: "score",
        direction: "higher",
        scale: "unit",
        items: [{ id: "acc", weight: 1 }],
      },
      tasks: [0, 1, 2, 3].map((i) => ({
        family: `fam-${String(i % 3)}`,
        publicInput: { base: i + 2 },
        hidden: { expected: (i + 2) * 6 },
      })),
      accept: [0, 1, 2, 3].map((i) => ({ task: i, answer: { answer: String((i + 2) * 6) } })),
      baseline: [{ task: 0, answer: { answer: "0012" } }],
      evaluator: [
        'export const checks = { "check-product": (req) => Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };',
        "export const scores = { acc: (req) => (req.artifact.answer === String(req.hidden.expected) ? 0.99 : 0.7) };",
      ].join("\n"),
    };
    const { baseline: _omitted, ...withoutBaseline } = unitDraft;
    expect(draftFaults(withoutBaseline).some((f) => f.includes("supplies no baseline_controls entry"))).toBe(
      true,
    );
    const softerEval: Draft = {
      ...unitDraft,
      evaluator: [
        'export const checks = { "check-product": (req) => Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };',
        "export const scores = { acc: (req) => (req.artifact.answer === String(req.hidden.expected) ? 0.99 : 0.72) };",
      ].join("\n"),
    };
    const satName = `${STEM}-headroom-sat`;
    opened(satName, false, REVIEWER);
    let [calCalls, auditCalls] = [0, 0];
    const pickedFamilies: string[][] = [];
    const seenNotes: string[][] = [];
    const satSession: Session<"draft"> = async (request) => {
      const first = await request.reading(unitDraft, undefined);
      expect(first.faults[0]).toContain("Unaided baseStarter already matched or saturated");
      expect(first.faults[0]).toContain("3/3 calibrated draft tasks");
      expect(auditCalls).toBe(0);
      const second = await request.reading(softerEval, undefined);
      expect(second.faults).toEqual([]);
      expect(calCalls).toBe(1);
      expect(auditCalls).toBe(1);
      expect(seenNotes[0]?.some((n) => n.includes("3/3 open"))).toBe(true);
      return { ended: "stands", puts: 2, held: [], refused: [] };
    };
    await runDraft({
      name: satName,
      id: "d-1",
      examiner: { model: SOLVER, effort: "high" },
      reviewer: REVIEWER,
      session: satSession,
      audit: async (_reader, target) => {
        auditCalls += 1;
        seenNotes.push([...target.notes]);
        return SOUND_AUDIT;
      },
      calibrate: async (seen) => {
        calCalls += 1;
        pickedFamilies.push(seen.tasks.map(({ family }) => family));
        return seen.tasks.map((task) => ({
          taskId: task.taskId,
          outcome: "pass" as const,
          verdict: { kind: "pass" as const, objective: 0.99, scores: { acc: 0.99 } },
          answer: { answer: `0${String(asNumber(asRecord(task.hidden)?.expected) ?? 0)}` },
        }));
      },
    });
    expect(pickedFamilies).toEqual([["fam-0", "fam-1", "fam-2"]]);

    const capName = `${STEM}-headroom-fail-closed`;
    opened(capName, false, REVIEWER);
    let [capCal, capAudits] = [0, 0];
    const capSession: Session<"draft"> = async (request) => {
      const r1 = await request.reading(unitDraft, undefined);
      const r2 = await request.reading(unitDraft, undefined);
      const r3 = await request.reading(unitDraft, undefined);
      expect(r1.faults[0]).toContain("Unaided baseStarter");
      expect(r2.faults[0]).toContain("Unaided baseStarter");
      expect(r3.faults[0]).toContain("Unaided baseStarter");
      expect(r3.faults[0]).toContain("flat-top tolerance deadbands");
      expect(capAudits).toBe(0);
      const r4 = await request.reading(
        {
          ...unitDraft,
          checks: unitDraft.checks.map((c) => ({ ...c, assertion: "answer equals base * 6" })),
        },
        undefined,
      );
      expect(r4.faults).toEqual([]);
      expect(r4.notes.some((n) => n.includes("3/3 open"))).toBe(true);
      expect(capAudits).toBe(1);
      return { ended: "stands", puts: 4, held: [], refused: [] };
    };
    await runDraft({
      name: capName,
      id: "d-1",
      examiner: { model: SOLVER, effort: "high" },
      reviewer: REVIEWER,
      session: capSession,
      audit: async () => {
        capAudits += 1;
        return SOUND_AUDIT;
      },
      calibrate: async (seen) => {
        capCal += 1;
        const score = capCal === 1 ? 0.98 : 0.72;
        return seen.tasks.map((task) => ({
          taskId: task.taskId,
          outcome: "pass" as const,
          verdict: { kind: "pass" as const, objective: score, scores: { acc: score } },
        }));
      },
    });

    const openName = `${STEM}-headroom-truss-and-nonresult`;
    opened(openName, false, REVIEWER);
    const openSession: Session<"draft"> = async (request) => {
      const trussLike = await request.reading(
        {
          ...unitDraft,
          evaluator: [
            'export const checks = { "check-product": (req) => Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };',
            "export const scores = { acc: (req) => (req.artifact.answer === String(req.hidden.expected) ? 0.51 : 0.2) };",
          ].join("\n"),
        },
        undefined,
      );
      expect(trussLike.faults).toEqual([]);
      expect(trussLike.notes.some((n) => n.includes("2/3 open"))).toBe(true);
      return { ended: "stands", puts: 1, held: [], refused: [] };
    };
    await runDraft({
      name: openName,
      id: "d-1",
      examiner: { model: SOLVER, effort: "high" },
      reviewer: REVIEWER,
      session: openSession,
      audit: async () => SOUND_AUDIT,
      calibrate: async (seen) => [
        {
          taskId: seen.tasks[0]?.taskId ?? "ex-001",
          outcome: "pass",
          verdict: { kind: "pass", objective: 0.72, scores: { acc: 0.72 } },
        },
        {
          taskId: seen.tasks[1]?.taskId ?? "ex-002",
          outcome: "fail",
          verdict: { kind: "fail", blocking: ["check-product"] },
        },
        {
          taskId: seen.tasks[2]?.taskId ?? "ex-003",
          outcome: "pass",
          verdict: { kind: "pass", objective: 0.98, scores: { acc: 0.98 } },
        },
      ],
    });

    const edgeName = `${STEM}-headroom-edges`;
    opened(edgeName, false, REVIEWER);
    let edgeCalls = 0;
    let edgeAudits = 0;
    const edgeSession: Session<"draft"> = async (request) => {
      const controller = new AbortController();
      controller.abort();
      const aborted = await request.reading(unitDraft, undefined, controller.signal);
      expect(aborted.faults[0]).toContain("aborted");
      expect(edgeAudits).toBe(0);

      const faulty = await request.reading(unitDraft, undefined);
      expect(faulty.faults[0]).toContain("check check-product threw");
      expect(edgeAudits).toBe(0);

      const skipped = await request.reading(unitDraft, undefined);
      expect(skipped.faults[0]).toContain("Fewer than 2 baseStarter calibration solves");
      expect(edgeAudits).toBe(0);

      const accept90 = {
        ...unitDraft,
        evaluator: [
          'export const checks = { "check-product": (req) => Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };',
          'export const scores = { acc: (req) => (req.artifact.answer === "0012" ? 0.5 : req.artifact.answer === String(req.hidden.expected) ? 0.9 : 0.95) };',
        ].join("\n"),
      };
      const monoSat = await request.reading(accept90, undefined);
      expect(monoSat.faults[0]).toContain("Unaided baseStarter already matched or saturated");
      expect(monoSat.faults[0]).toContain("2/3 calibrated draft tasks");

      const stillMalformed = await request.reading(
        {
          ...accept90,
          evaluator: [
            'export const checks = { "check-product": (req) => req.artifact.answer === undefined || Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };',
            'export const scores = { acc: (req) => (req.artifact.answer === "0012" ? 0.5 : req.artifact.answer === String(req.hidden.expected) ? 0.9 : 0.95) };',
          ].join("\n"),
        },
        undefined,
      );
      expect(stillMalformed.faults[0]).toContain("2/3 calibrated draft tasks");
      expect(stillMalformed.faults[0]).toContain("failed validity (fail)");
      expect(edgeCalls).toBe(3);

      const changedAssertion = {
        ...accept90,
        checks: accept90.checks.map((c) => ({ ...c, assertion: "answer must equal base * 6 exactly" })),
      };
      const invalidated = await request.reading(changedAssertion, undefined);
      expect(invalidated.faults).toEqual([]);
      expect(invalidated.notes.some((n) => n.includes("3/3 open"))).toBe(true);
      expect(edgeCalls).toBe(4);
      return { ended: "stands", puts: 6, held: [], refused: [] };
    };
    await runDraft({
      name: edgeName,
      id: "d-1",
      examiner: { model: SOLVER, effort: "high" },
      reviewer: REVIEWER,
      session: edgeSession,
      audit: async () => {
        edgeAudits += 1;
        return SOUND_AUDIT;
      },
      calibrate: async (seen) => {
        edgeCalls += 1;
        if (edgeCalls === 1) {
          return seen.tasks.map((task) => ({
            taskId: task.taskId,
            outcome: "non-result" as const,
            verdict: { kind: "faulty" as const, check: "check-product", reason: "boom" },
          }));
        }
        if (edgeCalls === 2) {
          return seen.tasks.map((task) => ({
            taskId: task.taskId,
            outcome: "non-result" as const,
            verdict: null,
          }));
        }
        if (edgeCalls === 3) {
          return [
            {
              taskId: seen.tasks[0]?.taskId ?? "ex-001",
              outcome: "pass",
              verdict: { kind: "pass", objective: 0.95, scores: { acc: 0.95 } },
            },
            {
              taskId: seen.tasks[1]?.taskId ?? "ex-002",
              outcome: "pass",
              verdict: { kind: "pass", objective: 0.92, scores: { acc: 0.92 } },
            },
            {
              taskId: seen.tasks[2]?.taskId ?? "ex-003",
              outcome: "fail",
              verdict: null,
              answer: { wrong: 1 },
            },
          ];
        }
        return seen.tasks.map((task) => ({
          taskId: task.taskId,
          outcome: "fail" as const,
          verdict: null,
          answer: { wrong: 1 },
        }));
      },
    });
  });
});
