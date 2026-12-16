import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { AuditorConfig } from "../src/audit/auditor.ts";
import {
  type DraftAuditCase,
  type DraftAuditFinding,
  draftContentDigest,
  draftInstrumentDigest,
} from "../src/audit/draft-audit.ts";
import { supplyOf } from "../src/campaign/admission.ts";
import { nextAction } from "../src/campaign/scheduler.ts";
import { DIFFICULTY_SCALE, GRADES } from "../src/examiner/difficulty.ts";
import {
  type Draft,
  draftExpectsDeliverables,
  draftFaults,
  drafting,
  draftOf,
} from "../src/examiner/draft.ts";
import { systemPrompt } from "../src/examiner/prompt.ts";
import { taskHistory } from "../src/examiner/record.ts";
import { examine, type Session } from "../src/examiner/session.ts";
import { authoredFaults, departure, frozenChecker } from "../src/kernel/acceptance.ts";
import { TIE_TOLERANCE } from "../src/kernel/compare.ts";
import { conditionId } from "../src/kernel/condition.ts";
import { objectiveLine } from "../src/kernel/contract.ts";
import { append, read } from "../src/kernel/log.ts";
import { countedSolves, practiceRan, solverLast, solvesIn } from "../src/kernel/solves.ts";
import {
  HOST_TOOLS_FILE,
  pinnedEngines,
  readBrief,
  verifierToolsDigest,
  type VerifyResult,
} from "../src/kernel/verify.ts";
import { TOOL_TREE_DIR } from "../src/meta/bundle-layout.ts";
import { sha256OfFile } from "../src/meta/digest.ts";
import {
  chmodSync,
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
import { runAccept } from "../tools/eval/accept.ts";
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
  evaluator:
    'export const checks = { "check-product": (req) => Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };\nexport const objective = (req) => req.artifact.answer.length;\n',
  baseline: [2, 3, 4].map((base, task) => ({ task, answer: { answer: `000${String(base * 6)}` } })),
};
const RUBRIC_OBJECTIVE = {
  quantity: "weighted domain score",
  direction: "higher" as const,
  scale: "unit" as const,
  items: [
    { id: "accuracy", weight: 3 },
    { id: "stage-two", weight: 2 },
    { id: "constant-item", weight: 1 },
  ],
};
const RUBRIC_DRAFT: Draft = {
  ...SOUND,
  objective: RUBRIC_OBJECTIVE,
  tasks: SOUND.tasks.map((t, i) => ({ ...t, hidden: { expected: (i + 2) * 6 } })),
  evaluator:
    'export const checks = { "check-product": (req) => Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };\nexport const scores = { accuracy: (req) => (req.artifact.answer === String(req.hidden.expected) ? 1 : 0.45), "stage-two": (req) => (req.artifact.answer === String(req.hidden.expected) ? 1 : 0), "constant-item": () => 1 };\n',
  baseline: [2, 3, 4].map((base, task) => ({ task, answer: { answer: `0${String(base * 6)}` } })),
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

const csvControls = (mult: number) =>
  [2, 3, 4].map((base, task) => ({
    task,
    answer: { files: ["result.csv"] },
    files: [{ path: "result.csv", text: `key,val\nk${String(task)},${String(base * mult)}\n` }],
  }));
const PY_HIDDEN_DRAFT: Draft = {
  domain: "Structured workspace",
  scope: "Plain-workspace per-task hidden target interpreter.",
  conventions: "Deliver result.csv in the workspace root.",
  rules: [{ id: "R1", statement: "Deliver result.csv with valid numeric rows.", source: "prompt" }],
  evaluatorLanguage: "python",
  checks: [
    { id: "check-valid", rule: "R1", assertion: "result.csv exists with a numeric value for the task key." },
  ],
  evaluator:
    'import csv, io\ndef _val(req):\n    f = next((x for x in req.get("files") or [] if x["path"] == "result.csv"), None)\n    rows = list(csv.DictReader(io.StringIO(f.get("text") or ""))) if f else []\n    hit = next((r for r in rows if r.get("key") == req["hidden"]["key"]), None)\n    return None if not hit else float(hit["val"])\nCHECKS = {"check-valid": lambda req, rt: _val(req) is not None}\nSCORES = {"accuracy": lambda req, rt: 0.0 if _val(req) is None else max(0.0, 1.0 - abs(_val(req) - req["hidden"]["target"]) / max(abs(req["hidden"]["target"]) * 0.5, 1e-6))}\n',
  objective: {
    quantity: "accuracy",
    direction: "higher",
    scale: "unit",
    items: [{ id: "accuracy", weight: 1 }],
  },
  tasks: [2, 3, 4].map((base, i) => ({
    family: `fam-${String(i)}`,
    publicInput: {
      files: [{ path: "INSTRUCTION.md", text: `Compute key k${String(i)} from base ${String(base)}.\n` }],
    },
    hidden: { key: `k${String(i)}`, target: base * 10 },
  })),
  accept: csvControls(10),
  baseline: csvControls(8),
  reject: [{ task: 0, answer: { files: [] }, files: [], check: "check-valid" }],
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
  (request, sandbox) =>
    examine(
      {
        ...request,
        ...scriptedModel([
          ...drafts.map((d) => ["draft_exam", draftArgs(d)] as const),
          ["finish", { note: NOTE }],
        ]),
      },
      sandbox,
    );

const referee =
  (audit: (target: DraftAuditCase, reader: AuditorConfig) => DraftAuditFinding) =>
  async (reader: AuditorConfig, target: DraftAuditCase): Promise<DraftAuditFinding> => {
    const result = audit(target, reader);
    const tree = target.sandbox?.engines ?? {
      checks: target.checks,
      tools: join(dirname(target.checks), "bundle", TOOL_TREE_DIR),
    };
    const instrumentDigest = draftInstrumentDigest(target.contract, tree);
    append(target.log, "referee.draft", {
      session: target.session,
      pass: target.pass ?? 1,
      instrumentDigest,
      draftDigest: draftContentDigest(instrumentDigest, target.tasks, target.controls),
      verdict: result.verdict,
      findings: result.findings,
      summary: result.summary,
      probeRows: result.probes,
      ...keyIfDefined("error", result.error),
    });
    return result;
  };

const callTexts = (log: string): string[] =>
  read(log)
    .filter(({ kind }) => kind === "draft.call")
    .map(({ data }) => (isString(data.text) ? data.text : ""));

describe("draft shape and session gate", () => {
  it("enforces schema, baseline, Python/TS export, lane, and unnamed-field invariants", () => {
    const judgeItem = {
      id: "clarity",
      weight: 1,
      kind: "judge" as const,
      criterion: "Explain each step with concrete evidence.",
    };
    const mixedDraft: Draft = {
      ...RUBRIC_DRAFT,
      objective: { ...RUBRIC_OBJECTIVE, items: [...RUBRIC_OBJECTIVE.items, judgeItem] },
    };
    const multiRule: Draft = {
      ...SOUND,
      rules: [...SOUND.rules, { id: "R3", statement: "Units stay consistent.", source: "prompt" }],
      checks: SOUND.checks.map((c, i) => (i === 0 ? { ...c, rules: ["R3"] } : c)),
    };
    for (const valid of [
      SOUND,
      MEASURED,
      RUBRIC_DRAFT,
      PY_HIDDEN_DRAFT,
      mixedDraft,
      withTools(["bash", "python3"]),
      multiRule,
    ]) {
      expect(draftFaults(valid)).toEqual([]);
    }
    expect(
      readBrief(stageExam(join(root, "multi-rule"), multiRule).checks).truthChecks[0]?.citedDecisionIds,
    ).toEqual(["R1", "R3"]);

    const [firstTask, ...restTasks] = SOUND.tasks;
    if (firstTask === undefined) throw new Error("missing first example task");
    const badCases: readonly [Draft, string, ("judged" | "code-only")?][] = [
      [{ ...SOUND, evaluator: "" }, "supply `evaluator` source"],
      [{ ...SOUND, evaluator: 'export const checks = { "check-product": => ;' }, "did not compile"],
      [{ ...PY_HIDDEN_DRAFT, evaluator: "def broken(:\n" }, "Python check program did not parse"],
      [{ ...SOUND, evaluator: "export const other = {};" }, "does not export `checks`"],
      [{ ...MEASURED, evaluator: SOUND.evaluator }, "does not export `objective`"],
      [{ ...RUBRIC_DRAFT, evaluator: SOUND.evaluator }, "export `scores`"],
      [
        { ...RUBRIC_DRAFT, evaluator: `${RUBRIC_DRAFT.evaluator}\nexport const objective = () => 1;` },
        "rather than an `objective` export",
      ],
      [{ ...MEASURED, baseline: [] }, "supplies no baseline_controls entry"],
      [
        { ...MEASURED, baseline: [0, 0, 0].map((task) => ({ task, answer: { answer: "00012" } })) },
        "missing example 1, 2",
      ],
      [
        {
          ...PY_HIDDEN_DRAFT,
          accept: PY_HIDDEN_DRAFT.accept.map((c, i) => (i === 0 ? { ...c, answer: { extra: 1 } } : c)),
        },
        "plain workspace mode does not accept",
      ],
      [withTools(["../sh"]), "invalid verifier tool"],
      [{ ...MEASURED, objectiveTools: ["a/b"] }, "invalid verifier tool"],
      [{ ...SOUND, checks: SOUND.checks.map((c) => ({ ...c, rules: ["R99"] })) }, "holds no such rule"],
      [{ ...SOUND, accept: [...SOUND.accept, { task: 0, answer: { answer: "12" } }] }, "2 accept controls"],
      [
        {
          ...SOUND,
          tasks: [
            { ...firstTask, publicInput: { a: 1, nested: { y: 2, x: 1 } }, hidden: { s: 1 } },
            { ...firstTask, publicInput: { nested: { x: 1, y: 2 }, a: 1 }, hidden: { s: 2 } },
            ...restTasks.slice(1),
          ],
        },
        "repeats example 0's public input",
      ],
      [
        { ...RUBRIC_DRAFT, objective: { ...RUBRIC_OBJECTIVE, items: [{ id: "constructor", weight: 1 }] } },
        "invalid item constructor",
      ],
      [mixedDraft, "first-party judging reviewer", "code-only"],
    ];
    for (const [bad, needle, lane] of badCases) expect(draftFaults(bad, lane).join("\n")).toContain(needle);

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
    expect([
      draftFaults(carrying(pwmAs({})))[0]?.includes("$.pwm.clk_div_q8"),
      draftFaults(
        carrying(pwmAs({ properties: { channel: { type: "integer" }, clk_div_q8: { type: "integer" } } })),
      ),
      draftFaults(carrying(pwmAs({ additionalProperties: { type: "integer" } }))),
      draftFaults({
        ...SOUND,
        answerFormat: pwmAs({}),
        reject: [{ task: 0, answer: { answer: "13", pwm: settings }, check: "check-product" }],
      }),
    ]).toEqual([true, [], [], []]);
  });

  it("charges 0 tries on unformed faults, resolves from_file, isolates walled homes, and checks the Examiner ladder", async () => {
    const reached: Draft[] = [];
    const s = seat("draft", [
      drafted({ ...SOUND, accept: SOUND.accept.slice(1), reject: [] }),
      call("draft_exam", { ...draftArgs(SOUND), objective: { quantity: OBJECTIVE.quantity } }),
      drafted(SOUND),
      finish,
    ]);
    const res = await examine({
      ...s.request,
      reading: async (draft: Draft) => {
        reached.push(draft);
        return { faults: [], notes: [] };
      },
    });
    expect([res.ended, res.puts, reached, draftOf(read(s.log)), solvesIn(read(s.log))]).toEqual([
      "stands",
      1,
      [SOUND],
      SOUND,
      [],
    ]);

    const home = realpathSync(mkdtempSync(join(tmpdir(), "ana-draft-home-")));
    const homeSeat = seat("draft", []);
    const mode = drafting(
      { ...homeSeat.request, reading: async () => ({ faults: [], notes: [] }) },
      async (act) => act(),
      home,
    );
    try {
      writeFileSync(join(home, "evaluator.json"), JSON.stringify(SOUND.evaluator));
      writeFileSync(join(home, "format.json"), JSON.stringify(SOUND.answerFormat));
      writeFileSync(join(home, "evaluator.ts"), SOUND.evaluator);
      const args = {
        ...draftArgs(SOUND),
        evaluator: { from_file: "evaluator.ts" },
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
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
    expect(
      draftExpectsDeliverables([{ at: "", kind: "exam.drafted", data: { draft: { domain: "ws" } } }]),
    ).toBe(true);

    const draftPrompt = mode.system;
    const lanes = readFileSync(".claude/skills/whole-run-investigation/references/lanes.md", "utf8");
    const examined =
      /buffer|ledger|invoice|reconcil|statist|regress|cohort|survey|codebook|truss|beam|column|esp32|gpio|pin map|microcontroller|kernel|memory.safety|overflow|double.free|C11|chemi|reaction|circuit|impedance|seating|guest|timetabl|roster/iu;
    for (const grade of GRADES) expect(lanes).toContain(`- ${grade}`);
    for (const text of [DIFFICULTY_SCALE, draftPrompt]) expect(examined.exec(text)).toBeNull();
    expect([
      systemPrompt().includes(DIFFICULTY_SCALE),
      draftPrompt.includes(DIFFICULTY_SCALE),
      draftPrompt.includes(`${String(TIE_TOLERANCE * 100)}%`),
      draftPrompt.includes("`objective`"),
      systemPrompt().includes("of the larger measure"),
      systemPrompt({ direction: "higher", scale: "unit" }).includes("on the [0, 1] scale"),
    ]).toEqual([true, true, true, true, true, true]);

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
    expect([
      seenPaths.length,
      seenPaths[0]?.home.endsWith(".host/model"),
      seenPaths[0]?.cwd?.endsWith("/home"),
    ]).toEqual([1, true, true]);
  });
});

describe.concurrent("staging and offline verifier cell reading", () => {
  it("stages packs idempotently, hides controls from checks/, and keeps judged criteria behind the Rule 3 wall", () => {
    const staged = stageExam(join(root, "staged"), SOUND);
    expect([
      stageExam(join(root, "staged"), SOUND),
      stagedExamOf(join(root, "staged", "empty.jsonl")),
    ]).toEqual([staged, null]);
    const unstaged = join(root, "unstaged");
    mkdirSync(unstaged, { recursive: true });
    const draftLog = join(unstaged, "log.jsonl");
    append(draftLog, "exam.drafted", {
      session: "d-1",
      draft: parseJsonAs<JsonObject>(capturedJsonStringify(SOUND)),
    });
    expect(() => stagedExamOf(draftLog)).toThrow("not staged");
    expect(stagedExamOf((stageExam(unstaged, SOUND), draftLog))).toBeDefined();

    const { brief, tasks } = readPack(staged.bundle);
    expect([tasks.map(({ taskId }) => taskId), packControls(staged.bundle).length]).toEqual([
      ["ex-001", "ex-002", "ex-003"],
      4,
    ]);
    expect(() => readFileSync(join(staged.checks, "controls.json"), "utf8")).toThrow();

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
    const first = sweptWith("Every figure carries its unit and source.");
    const second = sweptWith("Answer B is always the better one.");
    expect([second, capturedJsonStringify(first).includes("unit and source")]).toEqual([first, false]);
    const unjudged = { ...OBJECTIVE, items: [{ id: "a", weight: 1 }] };
    expect(
      sweepResources({ ...brief, objective: unjudged }).find(({ name }) => name === "public-objective")
        ?.content,
    ).toEqual([{ ...unjudged, statement: objectiveLine(unjudged) }]);
  });

  it("evaluates Python hidden-target interpreters, interior unit baselines, custom evaluators, and hidden/deliverable probes inside the verifier cell", async () => {
    const binaryBaseDraft: Draft = {
      ...RUBRIC_DRAFT,
      evaluator: [
        'export const checks = { "check-product": (req) => Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };',
        'export const scores = { accuracy: (req) => (req.artifact.answer === String(req.hidden.expected) ? 1 : 0), "stage-two": () => 0, "constant-item": () => 0 };',
      ].join("\n"),
    };
    const keyChecked: Draft = {
      ...MEASURED,
      tasks: SOUND.tasks.map((t, i) => ({ ...t, hidden: { [`k${String(i)}`]: i + 1 } })),
      evaluator: [
        'export const checks = { "check-product": (req) => Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };',
        'export function objective(req) { const v = req.hidden[`k${String(req.publicTask.publicInput.base - 2)}`]; if (typeof v !== "number") throw new Error("missing"); return v + req.artifact.answer.length; }',
      ].join("\n"),
    };
    const tiedBaseline = (MEASURED.baseline ?? []).map((c, i) =>
      i === 0 ? { task: 0, answer: { answer: "12" } } : c,
    );
    const cell = (tag: string, draft: Draft) => draftReading(join(root, tag), draft, 2);
    const [pyOk, rubricOk, binaryBaseRes, tiedBaseRes, laxRes, unreadRes, keyRes] = await Promise.all([
      cell("cell-py-hidden", PY_HIDDEN_DRAFT),
      cell("cell-rubric", RUBRIC_DRAFT),
      cell("cell-binary-base", binaryBaseDraft),
      cell("cell-tied-base", { ...MEASURED, baseline: tiedBaseline }),
      cell("cell-lax", { ...SOUND, evaluator: 'export const checks = { "check-product": () => true };\n' }),
      cell("cell-unread", { ...SOUND, tasks: SOUND.tasks.map((t, seed) => ({ ...t, hidden: { seed } })) }),
      cell("cell-key", keyChecked),
    ]);
    for (const clean of [pyOk, rubricOk, keyRes]) expect(clean.faults).toEqual([]);
    expect([
      rubricOk.read?.reading.notes.some((n) => n.startsWith("[flat:constant-item]")),
      keyRes.read?.reading.notes.some((n) => n.includes("[probe-faulty:hidden-swap:objective]")),
      binaryBaseRes.faults.some((f) => f.startsWith("[baseline-interior:ex-001]")),
      tiedBaseRes.faults.some((f) => f.startsWith("[baseline:ex-001]")),
      laxRes.faults.length,
      unreadRes.faults[0]?.includes("Swapping hidden values across examples"),
    ]).toEqual([true, true, true, true, 8, true]);
  });

  it("pins host and Examiner .toolchain/ engines under Rule 10 and refuses hostile tool trees", async () => {
    const hostGit: Draft = {
      ...SOUND,
      checks: [{ id: "check-product", rule: "R1", assertion: "via host git", tools: ["git"] }],
      evaluator:
        'export const checks = { "check-product": async (req, rt) => (await rt.tools.run({ toolId: "git", args: ["hash-object", "--stdin"], stdin: String(req.artifact.answer) })).stdout === (await rt.tools.run({ toolId: "git", args: ["hash-object", "--stdin"], stdin: String(req.publicTask.publicInput.base * 6) })).stdout };',
    };
    const extDir = join(root, "external-engine");
    const extOk = await draftReading(extDir, hostGit, 2);
    expect([
      extOk.faults,
      extOk.read?.reading.checks[0]?.instrument,
      authoredFaults(extOk.read?.reading.checks ?? [], new Set()).length,
    ]).toEqual([[], "host:git", 1]);
    const extStaged = stageExam(extDir, hostGit);
    const extToolsDir = join(extStaged.bundle, TOOL_TREE_DIR);
    const engines = pinnedEngines({ checks: extStaged.checks, tools: extToolsDir });
    expect([
      parseJsonAs<JsonObject>(readFileSync(join(extToolsDir, HOST_TOOLS_FILE), "utf8")),
      engines.length > 0 && engines.every((e) => e.sha256 === sha256OfFile(realpathSync(e.path))),
    ]).toEqual([{ origin: "draft", tools: ["git"] }, true]);
    const [customHome, badHome] = [
      realpathSync(mkdtempSync(join(tmpdir(), "ana-draft-toolchain-"))),
      realpathSync(mkdtempSync(join(tmpdir(), "ana-draft-bad-toolchain-"))),
    ];
    const writeBin = (path: string, body: string, mode = 0o755) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body);
      chmodSync(path, mode);
    };
    try {
      const engineBin = join(customHome, TOOL_TREE_DIR, "bin", "scale-engine");
      writeBin(
        engineBin,
        '#!/bin/sh\nread -r base ans; [ "$ans" = "$((base * 6))" ] && echo OK || echo BAD\n',
      );
      const customDraft: Draft = {
        ...SOUND,
        checks: [{ id: "check-product", rule: "R1", assertion: "via scale-engine", tools: ["scale-engine"] }],
        evaluator:
          'export const checks = { "check-product": async (req, rt) => (await rt.tools.run({ toolId: "scale-engine", stdin: `${req.publicTask.publicInput.base} ${req.artifact.answer}\\n` })).stdout.trim() === "OK" };',
      };
      const customOk = await draftReading(join(root, "custom-toolchain"), customDraft, 2, customHome);
      expect([
        customOk.faults,
        customOk.read?.reading.checks[0]?.instrument,
        authoredFaults(customOk.read?.reading.checks ?? [], new Set(["check-product"])),
      ]).toEqual([[], "draft:scale-engine", []]);

      mkdirSync(join(badHome, TOOL_TREE_DIR, "bin"), { recursive: true });
      const bin = join(badHome, TOOL_TREE_DIR, "bin", "scale-engine");
      const badStage = (tag: string, needle: string) =>
        expect(() => stageExam(join(root, tag), customDraft, badHome)).toThrow(needle);
      symlinkSync("/no/such/target", bin);
      badStage("bad-link", "broken symlink");
      rmSync(bin);
      writeBin(bin, "#!/bin/sh\necho OK\n", 0o666);
      badStage("bad-exec", "is not executable");
      writeBin(bin, `#!/bin/sh\ncat "${badHome}/x"\n`);
      badStage("bad-home", "name your home");
      rmSync(join(badHome, TOOL_TREE_DIR), { recursive: true, force: true });
      symlinkSync(root, join(badHome, TOOL_TREE_DIR));
      badStage("bad-tree-link", "must be a directory");
    } finally {
      rmSync(customHome, { recursive: true, force: true });
      rmSync(badHome, { recursive: true, force: true });
    }
    const [undeclared, missing] = await Promise.all([
      draftReading(
        join(root, "undeclared"),
        {
          ...SOUND,
          evaluator:
            'export const checks = { "check-product": async (_r, rt) => (await rt.tools.run({ toolId: "sh", args: ["-c", "true"] })).exitCode === 0 };',
        },
        2,
      ),
      draftReading(join(root, "missing"), withTools(["no-such-engine-xyz"]), 2),
    ]);
    expect([
      undeclared.faults.join("\n").includes("which it does not declare"),
      missing.faults.join("\n").includes("not on the verifier's tool path"),
    ]).toEqual([true, true]);
  });
});

describe.concurrent("campaign draft lifecycle, headroom, and audit gates", () => {
  it("freezes unattended vs --hitl drafts, isolates calibrate solves, and ends after 3 failed sessions", async () => {
    await expect(draftCommand([])).rejects.toThrow("name --name, --session and --examiner");
    await Promise.all(
      [false, true].map(async (attended) => {
        const name = `${STEM}-kept-${String(attended)}`;
        await draftCommand([...opened(name, attended), "--session", "d-1"], putting(SOUND));
        expect(read(campaignLog(name)).filter(({ kind }) => kind === "contract.frozen")).toHaveLength(
          attended ? 0 : 1,
        );
      }),
    );

    const judgedName = `${STEM}-judged-cal`;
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
    const calLog = campaignLog(judgedName);
    const calCond = { ...conditionOf("v-cal", "h-starter"), side: "calibrate" as const };
    const calCid = conditionId(calCond);
    const condJson = parseJsonAs<JsonObject>(capturedJsonStringify(calCond));
    append(calLog, "condition.recorded", { id: calCid, condition: condJson });
    for (const taskId of ["ex-001", "ex-002", "ex-003"]) {
      const solve = `cal-${taskId}`;
      append(calLog, "solve.started", { solve, condition: calCid, comparison: "d-1", task: taskId });
      append(calLog, "solve.finished", {
        solve,
        condition: calCid,
        ending: { outcome: "pass" },
        turns: 4,
        billed: 99,
      });
    }
    const calEvents = read(calLog);
    const camp = await openCampaign(packNamed({ name: judgedName }));
    const history = taskHistory(
      calEvents,
      [...camp.packages()].map(([, t]) => t),
    );
    expect([
      countedSolves(calEvents).length,
      practiceRan(calEvents).length,
      solverLast(calEvents),
      supplyOf(calEvents).billed,
      ungated(camp, calEvents).length,
      history.groups.length,
      history.metrics.tasks.length,
    ]).toEqual([0, 0, null, null, 0, 0, 0]);

    const spent = `${STEM}-spent`;
    const flags = opened(spent);
    const wrong: Draft = {
      ...SOUND,
      reject: [{ task: 0, answer: { answer: "12" }, check: "check-product" }],
    };
    for (const [id, puts] of [
      ["d-1", [wrong, wrong]],
      ["d-2", [wrong]],
      ["d-3", [wrong]],
    ] as const) {
      await draftCommand([...flags, "--session", id], putting(...puts));
    }
    expect(nextAction(read(campaignLog(spent)), PROMPTED)).toMatchObject({ move: "end", ending: "exam" });
  });

  it("passes direct family-tagged priorFindings across revisions, enforces MAX_AUDITS=3 & TOCTOU provenance, and recovers from usage limits", async () => {
    const holeOne: Draft = {
      ...SOUND,
      evaluator:
        'export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) || req.artifact.answer === "hole1" };\n',
    };
    const defectAudit = (reason = "hole1 passed"): DraftAuditFinding => ({
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "ex-001", rule: "R1", probe: 1, reason }],
      summary: reason,
      probes: [],
    });
    const skipped = (error: string): DraftAuditFinding => ({
      ...SOUND_AUDIT,
      verdict: "skipped",
      summary: error,
      error,
    });
    const runAudited = (
      name: string,
      id: string,
      tries: string,
      sess: Session<"draft">,
      fn: Parameters<typeof referee>[0],
    ) =>
      draftCommand([...opened(name, false, REVIEWER), "--session", id, "--tries", tries], sess, referee(fn));

    const hiddenEdited: Draft = {
      ...PY_HIDDEN_DRAFT,
      tasks: PY_HIDDEN_DRAFT.tasks.map((t, i) => (i === 0 ? { ...t, hidden: { key: "k0", target: 22 } } : t)),
      accept: PY_HIDDEN_DRAFT.accept.map((c, i) =>
        i === 0 ? { ...c, files: [{ path: "result.csv", text: "key,val\nk0,22\n" }] } : c,
      ),
    };
    const seenPasses: (readonly unknown[])[] = [];
    const revName = `${STEM}-audit-revision`;
    const revRes = await runAudited(
      revName,
      "d-1",
      "3",
      putting(PY_HIDDEN_DRAFT, PY_HIDDEN_DRAFT, hiddenEdited),
      (t) => {
        if (t.pass === 2) {
          expect(t.priorFindings?.[0]).toContain("vacuous-pass on ex-001 [fam-0]");
          expect(t.priorFindings?.[1]).toContain("coverage-defect on ex-002 [fam-1]");
        }
        seenPasses.push([t.pass, t.priorFindings?.length ?? 0, t.priorTargets, t.previous !== undefined]);
        return t.pass === 2
          ? SOUND_AUDIT
          : {
              ...defectAudit(),
              findings: [
                ...defectAudit().findings,
                { kind: "coverage-defect", task: "ex-002", reason: "annex unchecked" },
              ],
            };
      },
    );
    expect([
      revRes.ended,
      revRes.puts,
      seenPasses,
      callTexts(campaignLog(revName))[1]?.includes("did not change since the prior draft audit"),
    ]).toEqual([
      "stands",
      3,
      [
        [1, 0, [], false],
        [2, 2, ["ex-001"], true],
      ],
      true,
    ]);

    const capName = `${STEM}-audit-cap-and-drift`;
    const holeWith = (tag: string): Draft => ({
      ...holeOne,
      evaluator: holeOne.evaluator.replace("hole1", tag),
    });
    await runAudited(capName, "d-1", "4", putting(holeOne, holeWith("hole2"), holeWith("hole3"), SOUND), () =>
      defectAudit("still open"),
    );
    const capCalls = callTexts(campaignLog(capName));
    expect([
      capCalls[0]?.includes("2 revision audit passes left in this session"),
      capCalls[2]?.includes("Final draft audit pass used in this session"),
      capCalls[3]?.includes("exam instrument (contract, checks, or verifier tools) changed"),
      capCalls[3]?.includes("draft audit limit reached in this session"),
      draftOf(read(campaignLog(capName))),
    ]).toEqual([true, true, true, true, null]);
    let d2Audits = 0;
    await runAudited(capName, "d-2", "1", putting(SOUND), () => {
      d2Audits += 1;
      return SOUND_AUDIT;
    });
    expect([d2Audits, draftOf(read(campaignLog(capName)))]).toEqual([1, SOUND]);

    const [LIMIT, UNSUPPORTED] = [
      "Codex error: The usage limit has been reached",
      "Codex error: The model is not supported when using Codex with a ChatGPT account",
    ];
    const limited = `${STEM}-audit-limited`;
    let attempt = 0;
    const covDefect: DraftAuditFinding = {
      verdict: "defects",
      findings: [{ kind: "coverage-defect", task: "ex-001", reason: "missing stage" }],
      summary: "p1",
      probes: [],
    };
    await expect(
      runAudited(limited, "d-1", "3", putting(holeOne, holeOne, SOUND), () =>
        (attempt += 1) === 1 ? covDefect : skipped(LIMIT),
      ),
    ).rejects.toThrow("usage limit");
    expect([
      attempt,
      callTexts(campaignLog(limited))[1]?.includes("did not change since the prior draft audit"),
    ]).toEqual([2, true]);
    let examinerCalled = false;
    const recoverySeen: (readonly [readonly string[] | undefined, readonly string[] | undefined])[] = [];
    const recovered = await runAudited(
      limited,
      "d-2",
      "1",
      async () => {
        examinerCalled = true;
        return { ended: "finished", puts: 0, held: [], refused: [] };
      },
      (t) => {
        recoverySeen.push([t.priorFindings, t.priorTargets]);
        return SOUND_AUDIT;
      },
    );
    expect([
      examinerCalled,
      recovered.ended,
      recovered.puts,
      recoverySeen[0]?.[0]?.[0]?.includes("missing stage"),
      recoverySeen[0]?.[1],
      frozenChecker(read(campaignLog(limited))) !== null,
    ]).toEqual([false, "stands", 0, true, [], true]);

    const crashRecover = `${STEM}-audit-crash`;
    await expect(runAudited(crashRecover, "d-1", "1", putting(SOUND), () => skipped(LIMIT))).rejects.toThrow(
      "usage limit",
    );
    expect(
      (await runAudited(crashRecover, "d-2", "1", putting(SOUND), () => skipped(UNSUPPORTED))).ended,
    ).toBe("crashed");

    const toctouName = `${STEM}-audit-toctou`;
    const toctouLog = campaignLog(toctouName);
    const toctouBin = join(dirname(toctouLog), "examiner-home", TOOL_TREE_DIR, "bin", "eng-probe");
    mkdirSync(dirname(toctouBin), { recursive: true });
    const script = '#!/bin/sh\nread -r b a; [ "$a" = "$((b * 6))" ] && echo OK || echo BAD\n';
    writeFileSync(toctouBin, script);
    chmodSync(toctouBin, 0o755);
    const engDraft: Draft = {
      ...SOUND,
      checks: [{ id: "check-product", rule: "R1", assertion: "via eng-probe", tools: ["eng-probe"] }],
      evaluator:
        'export const checks = { "check-product": async (req, rt) => (await rt.tools.run({ toolId: "eng-probe", stdin: `${req.publicTask.publicInput.base} ${req.artifact.answer}\\n` })).stdout.trim() === "OK" };\n',
    };
    await runAudited(toctouName, "d-1", "1", putting(engDraft), (t) => {
      const bin = join(t.sandbox?.engines?.tools ?? "", "bin", "eng-probe");
      writeFileSync(bin, `${script}# mutated\n`);
      chmodSync(bin, 0o755);
      return SOUND_AUDIT;
    });
    expect([
      draftOf(read(toctouLog)),
      callTexts(toctouLog)[0]?.includes("changed during draft audit"),
    ]).toEqual([null, true]);
  });

  it("enforces runAccept --freeze provenance, TOCTOU tool-drift detection, --despite waivers, and post-freeze departure", async () => {
    const name = `${STEM}-freeze-provenance`;
    const log = campaignLog(name);
    const args = opened(name, false, REVIEWER);
    const staged = stageExam(dirname(log), SOUND);
    const toolPath = join(staged.bundle, TOOL_TREE_DIR, "bin", "staged-tool");
    mkdirSync(dirname(toolPath), { recursive: true });
    writeFileSync(toolPath, "#!/bin/sh\necho v1\n");
    chmodSync(toolPath, 0o755);
    const contract = contractOf(readPack(staged.bundle).brief, SOUND.answerFormat);
    const toolsDir = join(staged.bundle, TOOL_TREE_DIR);
    const digestV1 = draftInstrumentDigest(contract, { checks: staged.checks, tools: toolsDir });
    const asJson = (d: Draft) => parseJsonAs<JsonObject>(capturedJsonStringify(d));
    const logAudit = (target: string, instrumentDigest: string) =>
      append(target, "referee.draft", {
        session: "d-1",
        pass: 1,
        instrumentDigest,
        verdict: "sound",
        findings: [],
        summary: "ok",
        probeRows: [],
      });
    const open = (n = name) => openCampaign(packNamed({ name: n }));
    const tryFreeze = async (target = name, despite?: string) =>
      runAccept(await open(target), { freeze: true, authored: true, ...keyIfDefined("despite", despite) });

    append(log, "exam.drafted", { session: "d-1", draft: asJson(SOUND) });
    await expect(tryFreeze()).rejects.toThrow(/no independent audit/u);
    logAudit(log, digestV1);
    writeFileSync(toolPath, "#!/bin/sh\necho v2\n");
    await expect(tryFreeze()).rejects.toThrow(/audited exam instrument differs/u);
    writeFileSync(toolPath, "#!/bin/sh\necho v1\n");
    const campOpen = await open();
    writeFileSync(toolPath, "#!/bin/sh\necho v3\n");
    await expect(runAccept(campOpen, { freeze: true, authored: true })).rejects.toThrow(
      /exam instrument changed since verifier opened/u,
    );

    await draftCommand(
      [...args, "--session", "d-2", "--tries", "1"],
      putting(SOUND),
      referee(() => SOUND_AUDIT),
    );
    const frozen = frozenChecker(read(log));
    expect([frozen !== null, await runAccept(await open(), {})]).toEqual([true, 0]);
    await expect(draftCommand([...args, "--session", "d-3"], putting(SOUND))).rejects.toThrow(
      "already has a frozen exam",
    );
    if (frozen !== null) {
      writeFileSync(toolPath, "#!/bin/sh\necho post-freeze\n");
      const tools = verifierToolsDigest({ checks: staged.checks, tools: toolsDir });
      expect(departure(read(log), { ...frozen, tools })).toContain("verifier tools");
    }

    const seedDraft = (tag: string, draft: Draft, digest?: string) => {
      const target = `${STEM}-${tag}`;
      opened(target, false, REVIEWER);
      const tLog = campaignLog(target);
      const st = stageExam(dirname(tLog), draft);
      const c = contractOf(readPack(st.bundle).brief, draft.answerFormat);
      append(tLog, "exam.drafted", { session: "d-1", draft: asJson(draft) });
      logAudit(
        tLog,
        digest ?? draftInstrumentDigest(c, { checks: st.checks, tools: join(st.bundle, TOOL_TREE_DIR) }),
      );
      return { target, tLog };
    };
    const despite = seedDraft("freeze-despite", SOUND, "stale");
    await tryFreeze(despite.target, "operator waiver");
    expect(read(despite.tLog).findLast(({ kind }) => kind === "contract.frozen")?.data.despite).toBe(
      "operator waiver",
    );
    const flat = seedDraft("freeze-boundary-baseline", { ...PY_HIDDEN_DRAFT, baseline: csvControls(10) });
    expect([await tryFreeze(flat.target), frozenChecker(read(flat.tLog))]).toEqual([1, null]);
  });

  it("gates saturated code objectives via cached baseStarter headroom calibration before Draft Audit", async () => {
    const unitDraft: Draft = {
      ...SOUND,
      objective: { quantity: "score", direction: "higher", scale: "unit", items: [{ id: "acc", weight: 1 }] },
      tasks: [0, 1, 2, 3].map((i) => ({
        family: `fam-${String(i % 3)}`,
        publicInput: { base: i + 2 },
        hidden: { expected: (i + 2) * 6 },
      })),
      accept: [0, 1, 2, 3].map((i) => ({ task: i, answer: { answer: String((i + 2) * 6) } })),
      baseline: [0, 1, 2, 3].map((i) => ({ task: i, answer: { answer: `00${String((i + 2) * 6)}` } })),
      evaluator: [
        'export const checks = { "check-product": (req) => Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };',
        'export const scores = { acc: (req) => (req.artifact.answer.startsWith("00") ? 0.5 : req.artifact.answer === String(req.hidden.expected) ? 0.99 : 0.7) };',
      ].join("\n"),
    };
    const softer: Draft = { ...unitDraft, evaluator: unitDraft.evaluator.replace("0.7)", "0.72)") };
    const passRow = (taskId: string, score: number, exp?: number) => ({
      taskId,
      outcome: "pass" as const,
      verdict: { kind: "pass" as const, objective: score, scores: { acc: score } } satisfies VerifyResult,
      ...(exp === undefined ? {} : { answer: { answer: `0${String(exp)}` } }),
    });
    const badRow = (taskId: string) => ({
      taskId,
      outcome: "fail" as const,
      verdict: null,
      answer: { wrong: 1 },
    });
    const faultyRow = (taskId: string, reason: string, exp?: number) => ({
      taskId,
      outcome: "non-result" as const,
      verdict: { kind: "faulty" as const, check: "check-product", reason },
      ...(exp === undefined ? {} : { answer: { answer: `0${String(exp)}` } }),
    });

    const satName = `${STEM}-headroom-all`;
    opened(satName, false, REVIEWER);
    let [calCalls, auditCalls] = [0, 0];
    const pickedFamilies: string[][] = [];
    await runDraft({
      name: satName,
      id: "d-1",
      examiner: { model: SOLVER, effort: "high" },
      reviewer: REVIEWER,
      audit: async () => {
        auditCalls += 1;
        return SOUND_AUDIT;
      },
      session: async ({ reading }) => {
        const f = [
          (await reading(unitDraft, undefined, AbortSignal.abort())).faults[0],
          (await reading(unitDraft, undefined)).faults[0],
          (await reading(unitDraft, undefined)).faults[0],
          (await reading(unitDraft, undefined)).faults[0],
        ];
        expect([
          f[0]?.includes("aborted"),
          f[1]?.includes("check check-product threw"),
          f[2]?.includes("Fewer than 2 baseStarter"),
          f[3]?.includes("3/3 calibrated draft tasks"),
          auditCalls,
        ]).toEqual([true, true, true, true, 0]);
        expect([(await reading(softer, undefined)).faults, calCalls, auditCalls]).toEqual([[], 3, 1]);
        const withAssertion = (d: Draft, assertion: string): Draft => ({
          ...d,
          checks: d.checks.map((c) => ({ ...c, assertion })),
        });
        const inv = await reading(withAssertion(softer, "exact base*6"), undefined);
        expect([inv.faults, inv.notes.some((n) => n.includes("2/3 open")), calCalls]).toEqual([[], true, 4]);
        const accept90: Draft = {
          ...withAssertion(softer, "beats 0.90"),
          evaluator: [
            'export const checks = { "check-product": (req) => req.artifact.answer === undefined || Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };',
            'export const scores = { acc: (req) => (req.artifact.answer?.startsWith("00") ? 0.5 : req.artifact.answer === String(req.hidden.expected) ? 0.9 : 0.95) };',
          ].join("\n"),
        };
        const mono = await reading(accept90, undefined);
        const cached = await reading(
          { ...accept90, evaluator: `${accept90.evaluator}\nconst _r = 1;` },
          undefined,
        );
        expect([
          mono.faults[0]?.includes("2/3 calibrated draft tasks"),
          mono.faults[0]?.includes("failed validity (fail)"),
          cached.faults[0]?.includes("failed validity (fail)"),
          calCalls,
        ]).toEqual([true, true, true, 5]);
        const faultyDraft: Draft = {
          ...withAssertion(softer, "no-throw check"),
          evaluator: [
            'export const checks = { "check-product": (req) => { if (req.artifact.answer.startsWith("0") && !req.artifact.answer.startsWith("00")) throw new Error("leading zero"); return Number(req.artifact.answer) === req.publicTask.publicInput.base * 6; } };',
            'export const scores = { acc: (req) => (req.artifact.answer.startsWith("00") ? 0.5 : req.artifact.answer === String(req.hidden.expected) ? 0.99 : 0.72) };',
          ].join("\n"),
        };
        const threw = await reading(faultyDraft, undefined);
        const fixed = await reading({ ...faultyDraft, evaluator: softer.evaluator }, undefined);
        expect([
          threw.faults[0]?.includes("check check-product threw"),
          fixed.faults,
          fixed.notes.some((n) => n.includes("3/3 open")),
          calCalls,
        ]).toEqual([true, [], true, 6]);
        return { ended: "stands", puts: 10, held: [], refused: [] };
      },
      calibrate: async ({ tasks }) => {
        calCalls += 1;
        pickedFamilies.push(tasks.map(({ family }) => family));
        const [a = "ex-001", b = "ex-002", c = "ex-003"] = tasks.map((t) => t.taskId);
        const exp = (i: number) => asNumber(asRecord(tasks[i]?.hidden)?.expected) ?? 0;
        if (calCalls === 1) return tasks.map(({ taskId }) => faultyRow(taskId, "boom"));
        if (calCalls === 2)
          return tasks.map(({ taskId }) => ({ taskId, outcome: "non-result" as const, verdict: null }));
        if (calCalls === 3) return tasks.map((t, i) => passRow(t.taskId, 0.99, exp(i)));
        if (calCalls === 4) return [passRow(a, 0.72), badRow(b), passRow(c, 0.98)];
        if (calCalls === 5) return [passRow(a, 0.95, exp(0)), passRow(b, 0.92, exp(1)), badRow(c)];
        return tasks.map((t, i) => faultyRow(t.taskId, "leading zero", exp(i)));
      },
    });
    expect(pickedFamilies[0]).toEqual(["fam-0", "fam-1", "fam-2"]);

    const mixedName = `${STEM}-headroom-mixed`;
    opened(mixedName, false, REVIEWER);
    const mixedDraft: Draft = {
      ...unitDraft,
      objective: {
        quantity: "score and defensibility",
        direction: "higher",
        scale: "unit",
        items: [
          { id: "acc", weight: 1, kind: "code" },
          {
            id: "defensibility",
            weight: 1,
            kind: "judge",
            criterion: "Which solution better documents assumptions, diagnostics, and traceable derivations?",
          },
        ],
      },
    };
    let [mixedCal, mixedAudit] = [0, 0];
    const auditNotesSeen: string[][] = [];
    await runDraft({
      name: mixedName,
      id: "d-1",
      examiner: { model: SOLVER, effort: "high" },
      reviewer: REVIEWER,
      audit: async (_reader, input) => {
        mixedAudit += 1;
        auditNotesSeen.push([...input.notes]);
        if (mixedAudit === 2) {
          return {
            verdict: "defects",
            findings: [
              {
                kind: "coverage-defect",
                task: "ex-001",
                reason: "judged criterion misses sensitivity checks",
              },
            ],
            summary: "coverage gap",
            probes: [],
          };
        }
        return SOUND_AUDIT;
      },
      session: async ({ reading }) => {
        const faulted = await reading(mixedDraft, undefined);
        const undec = await reading(mixedDraft, undefined);
        const satPass = await reading(mixedDraft, undefined);
        const satCached = await reading(
          { ...mixedDraft, evaluator: `${mixedDraft.evaluator}\nconst _same = 1;` },
          undefined,
        );
        const twoOfThree = await reading(
          {
            ...mixedDraft,
            checks: mixedDraft.checks.map((c) => ({ ...c, assertion: "mixed-2-of-3" })),
          },
          undefined,
        );
        const oneOfTwo = await reading(
          {
            ...mixedDraft,
            checks: mixedDraft.checks.map((c) => ({ ...c, assertion: "mixed-1-of-2" })),
          },
          undefined,
        );
        const pureJudge = await reading(
          {
            ...mixedDraft,
            baseline: [],
            objective: {
              quantity: "defensibility",
              direction: "higher",
              scale: "unit",
              items: [
                {
                  id: "defensibility",
                  weight: 1,
                  kind: "judge",
                  criterion:
                    "Which solution better documents assumptions, diagnostics, and traceable derivations?",
                },
              ],
            },
            evaluator:
              'export const checks = { "check-product": (req) => Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };',
          },
          undefined,
        );
        expect([
          faulted.faults[0]?.includes("check check-product threw"),
          undec.faults[0]?.includes("Fewer than 2 baseStarter"),
          satPass.faults,
          satPass.notes.some((n) => n.includes("3/3 calibrated tasks saturated on code")),
          satCached.faults[0]?.includes("coverage-defect"),
          satCached.notes.some((n) => n.includes("3/3 calibrated tasks saturated on code")),
          auditNotesSeen[0]?.some((n) => n.includes("3/3 calibrated tasks saturated on code")),
          auditNotesSeen[1]?.some((n) => n.includes("3/3 calibrated tasks saturated on code")),
          twoOfThree.faults,
          twoOfThree.notes.some((n) => n.includes("2/3 calibrated tasks saturated on code")),
          oneOfTwo.faults,
          oneOfTwo.notes.some((n) => n.includes("1/2 open")),
          pureJudge.faults,
          mixedCal,
          mixedAudit,
        ]).toEqual([true, true, [], true, true, true, true, true, [], true, [], true, [], 5, 5]);
        return { ended: "stands", puts: 7, held: [], refused: [] };
      },
      calibrate: async ({ tasks }) => {
        mixedCal += 1;
        const exp = (i: number) => asNumber(asRecord(tasks[i]?.hidden)?.expected) ?? 0;
        const exactPass = (taskId: string, expected: number) => ({
          taskId,
          outcome: "pass" as const,
          verdict: { kind: "pass" as const, objective: 0.99, scores: { acc: 0.99 } } satisfies VerifyResult,
          answer: { answer: String(expected) },
        });
        if (mixedCal === 1) return tasks.map(({ taskId }) => faultyRow(taskId, "boom"));
        if (mixedCal === 2)
          return tasks.map(({ taskId }) => ({ taskId, outcome: "non-result" as const, verdict: null }));
        if (mixedCal === 3) return tasks.map((t, i) => exactPass(t.taskId, exp(i)));
        if (mixedCal === 4) {
          const [t0, t1, t2] = tasks;
          return [
            exactPass(t0?.taskId ?? "ex-001", exp(0)),
            exactPass(t1?.taskId ?? "ex-002", exp(1)),
            passRow(t2?.taskId ?? "ex-003", 0.72, exp(2)),
          ];
        }
        const [t0, t1, t2] = tasks;
        return [
          exactPass(t0?.taskId ?? "ex-001", exp(0)),
          passRow(t1?.taskId ?? "ex-002", 0.72, exp(1)),
          { taskId: t2?.taskId ?? "ex-003", outcome: "non-result" as const, verdict: null },
        ];
      },
    });
  });
});
