import { countedSolves, practiceRan, solvesIn } from "../src/kernel/solves.ts";
import { cutSessions } from "../src/kernel/trace.ts";
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type { AuditorConfig } from "../src/audit/auditor.ts";
import {
  type DraftAuditCase,
  type DraftAuditFinding,
  draftInstrumentDigest,
} from "../src/audit/draft-audit.ts";
import { supplyOf } from "../src/campaign/admission.ts";
import { judgeWeightsFor } from "../src/campaign/comparison.ts";
import { DRAFT_NOTES_HEADING, draftOf } from "../src/campaign/opening.ts";
import { draftExpectsDeliverables } from "../tools/wri/rejections.ts";
import { nextAction } from "../src/campaign/scheduler.ts";
import { type Draft, draftContentDigest, draftFaults, drafting } from "../src/examiner/draft.ts";
import { COMMISSION, HIGHER } from "../src/examiner/commission.ts";
import { DIFFICULTY_SCALE, RESULTS } from "../src/examiner/difficulty.ts";
import { ASKED, POINTED, systemPrompt } from "../src/examiner/prompt.ts";
import { referenceTrial, taskHistory } from "../src/examiner/record.ts";
import { examine, type Session } from "../src/examiner/session.ts";
import { authoredFaults, departure, frozenChecker } from "../src/kernel/acceptance.ts";
import { TIE_TOLERANCE } from "../src/kernel/compare.ts";
import {
  codeObjective,
  contractHash,
  type Objective,
  objectiveLine,
  publicObjective,
} from "../src/kernel/contract.ts";
import { append, read } from "../src/kernel/log.ts";
import { GREAT_POINT } from "../src/kernel/points.ts";
import { taskVersion } from "../src/kernel/task.ts";
import { billedAll } from "../src/kernel/meter.ts";
import { HOST_TOOLS_FILE, pinnedEngines, readBrief, verifierToolsDigest } from "../src/kernel/verify.ts";
import { TOOL_TREE_DIR } from "../src/meta/bundle-layout.ts";
import { hashJsonValue, sha256OfFile } from "../src/meta/digest.ts";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "../src/meta/json-runtime.ts";
import {
  asNumber,
  asRecord,
  isString,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
  textOf,
} from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { basename, dirname, join } from "../src/meta/path.ts";
import { campaignLog, openCampaign, packNamed } from "../tools/campaign/campaign.ts";
import {
  contractOf,
  draftReading,
  packageOf,
  packControls,
  plainAnswers,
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
  control,
  draftArgs,
  drafted,
  finish,
  HANDED,
  invoke,
  NOTE,
  pythonCheck,
  seat,
  SOUND,
  sweep,
  toolOf,
  WALL,
} from "./helpers/examiner-seat.ts";
import { present } from "./helpers/matchers.ts";
import { scriptedModel } from "./helpers/fixture-pack.ts";
import { conditionOf } from "./helpers/logged-round.ts";
import { withPoints } from "./helpers/points.ts";

const OBJECTIVE = { quantity: "mass in kg", direction: "lower" } as const;
const SOLVER = "claude/claude-opus-5-5";
const REVIEWER = { model: SOLVER, effort: "low" } as const;
const POINTS_ONLY = {
  quantity: "clarity",
  direction: "higher",
  items: [{ id: "clarity", kind: "judge", criterion: "Explain each step plainly." }],
} as const;
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-draft-")));
const STEM = `test-draft-${String(runtimeProcess.pid)}`;
const campaigns: string[] = [];

const SOUND_AUDIT: DraftAuditFinding = { verdict: "sound", findings: [], summary: "sound", probes: [] };
const withTools = (tools: readonly string[]): Draft => ({
  ...SOUND,
  checks: SOUND.checks.map((check) => ({ ...check, tools })),
});
const NUMERIC = 'given.isdigit() and int(given) == public["base"] * 6';
const MEASURED: Draft = {
  ...SOUND,
  objective: OBJECTIVE,
  evaluator: pythonCheck(NUMERIC, "def objective(request, runtime):\n    return len(_given(request))\n"),
  baseline: [2, 3, 4].map((base, task) => ({ task, ...control(`000${String(base * 6)}`) })),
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
const scoring = (wrong: number, stageTwo: number, constant: number) =>
  pythonCheck(
    NUMERIC,
    `def score(item_id, request, runtime):
    right = _given(request) == str(request["hidden"]["expected"])
    return {"accuracy": 1 if right else ${String(wrong)}, "stage-two": ${String(stageTwo)} if right else 0, "constant-item": ${String(constant)}}[item_id]
`,
  );
const RUBRIC_DRAFT: Draft = {
  ...SOUND,
  objective: RUBRIC_OBJECTIVE,
  tasks: SOUND.tasks.map((t, i) => ({ ...t, hidden: { expected: (i + 2) * 6 } })),
  evaluator: scoring(0.45, 1, 1),
  baseline: [2, 3, 4].map((base, task) => ({ task, ...control(`0${String(base * 6)}`) })),
};
const PROMPTED: Parameters<typeof nextAction>[1] = {
  patience: 3,
  unprepared: false,
  practice: null,
  wanted: { target: 12, level: 0.02, solves: 2, judged: false },
  prompted: true,
  admits: [],
  left: null,
  promotions: null,
};

const PAIR = `f'{public["base"]} {given}\\n'`;
const engineRun = (tool: string, stdin: string, args = "[]") =>
  `runtime.tools.run({"toolId": "${tool}", "args": ${args}, "stdin": ${stdin}})["stdout"]`;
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
      exam: basename(dirname(target.checks)),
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
  const judgeItem = {
    id: "clarity",
    kind: "judge" as const,
    criterion: "Explain each step with concrete evidence.",
  };

  it("enforces schema, baseline, check program, lane and rubric invariants", () => {
    const mixedDraft: Draft = {
      ...RUBRIC_DRAFT,
      objective: { ...RUBRIC_OBJECTIVE, items: [...RUBRIC_OBJECTIVE.items, judgeItem] },
      tasks: withPoints(RUBRIC_DRAFT.tasks),
    };
    const judgedBy = (rest: string): Draft => ({
      ...SOUND,
      evaluator: `${SOUND.evaluator}${rest}`,
      objective: { ...RUBRIC_OBJECTIVE, items: [judgeItem] },
      tasks: withPoints(SOUND.tasks),
    });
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
      judgedBy("# def objective(request, runtime): ...\n"),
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
    const unbriefed = (task: Draft["tasks"][number]) => ({ ...task, publicInput: { base: 7 } });
    const badCases: readonly [Draft, string][] = [
      [
        { ...PY_HIDDEN_DRAFT, tasks: PY_HIDDEN_DRAFT.tasks.map((t, i) => (i === 0 ? unbriefed(t) : t)) },
        "example 0 has no assignment",
      ],
      [{ ...SOUND, evaluator: "" }, "supply `evaluator` source"],
      [{ ...SOUND, rules: [...SOUND.rules, ...SOUND.rules] }, "R1 is named twice"],
      [{ ...SOUND, checks: [...SOUND.checks, ...SOUND.checks] }, "check-product is named twice"],
      [{ ...SOUND, tasks: SOUND.tasks.slice(1) }, "example tasks, and at least"],
      [{ ...SOUND, tasks: SOUND.tasks.map((task) => ({ ...task, hidden: null })) }, "needs `hidden`"],
      [{ ...PY_HIDDEN_DRAFT, evaluator: "def broken(:\n" }, "Python check program did not parse"],
      [{ ...SOUND, evaluator: "other = {}\n" }, "does not define `CHECKS`"],
      [{ ...MEASURED, evaluator: SOUND.evaluator }, "does not define `def objective"],
      [{ ...RUBRIC_DRAFT, evaluator: SOUND.evaluator }, "does not define `SCORES`"],
      [
        { ...RUBRIC_DRAFT, evaluator: `${RUBRIC_DRAFT.evaluator}\nobjective = lambda request, runtime: 1\n` },
        "rather than `def objective`",
      ],
      [{ ...MEASURED, baseline: [] }, "supplies no baseline_controls entry"],
      [withTools(["../sh"]), "invalid verifier tool"],
      [{ ...MEASURED, objectiveTools: ["a/b"] }, "invalid verifier tool"],
      [{ ...SOUND, checks: SOUND.checks.map((c) => ({ ...c, rules: ["R99"] })) }, "holds no such rule"],
      [{ ...SOUND, accept: [...SOUND.accept, { task: 0, ...control("12") }] }, "2 accept controls"],
      [{ ...SOUND, accept: SOUND.accept.slice(1) }, "example 0 has 0 accept controls"],
      [{ ...SOUND, accept: SOUND.accept.slice(0, -1) }, "has 0 accept controls"],
      [{ ...SOUND, accept: [...SOUND.accept, { task: 9, ...control("12") }] }, "names example 9"],
      [{ ...SOUND, reject: SOUND.reject.slice(1) }, "has no reject control"],
      [{ ...SOUND, checks: SOUND.checks.slice(1) }, "holds no such check"],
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
      [{ ...RUBRIC_DRAFT, objective: { ...RUBRIC_OBJECTIVE, items: [judgeItem] } }, "declare code items"],
      [judgedBy("objective = lambda request, runtime: 1\n"), "rather than `def objective`"],
      [{ ...SOUND, objective: { ...OBJECTIVE, items: [judgeItem] } }, 'requires direction "higher"'],
      [{ ...mixedDraft, tasks: RUBRIC_DRAFT.tasks }, "example 0: `hidden.points` holds 0 points"],
    ];
    const broken = draftFaults({
      ...MEASURED,
      tasks: withPoints(MEASURED.tasks),
      evaluator: "def objective(:",
      objective: { ...RUBRIC_OBJECTIVE, items: [judgeItem] },
    });
    expect(broken).toHaveLength(1);
    expect(broken[0]).toContain("did not parse");
    for (const [bad, needle] of badCases) expect(draftFaults(bad).join("\n")).toContain(needle);
    expect(draftFaults({ ...MEASURED, baseline: [{ task: 0, ...control("00012") }] })).toEqual([]);
  });

  it("shows the Examiner earlier findings and trials where there are any, and rejects an empty rubric", async () => {
    for (const extra of [[], ["one line"]]) {
      const prompt = "Rank every answer by the number of pages.";
      const mode = drafting(
        {
          ...seat("draft", []).request,
          prompt,
          trial: () => extra,
          previousFindings: () => extra,
          reading: async () => ({ faults: ["unclear"], notes: extra }),
        },
        async (act) => act(),
      );
      expect(mode.opening.split("\n\n")).toHaveLength(4 + 2 * extra.length);
      expect(mode.opening).toContain(prompt);
      expect(mode.system).toContain("treat any grading formula in the brief as a proposal");
      for (const text of [
        "Both suit a field whose every job ends in a plan that comes with its reasons",
        ASKED,
        POINTED,
      ])
        expect(mode.system).toContain(text);
      const put = toolOf(mode);
      const check = (args: JsonObject): void => {
        validateToolArguments(put, { type: "toolCall", id: "draft", name: put.name, arguments: args });
      };
      const args = draftArgs(PY_HIDDEN_DRAFT);
      expect(() => check(args)).not.toThrow();
      const reply = JSON.stringify(await invoke(put, "put", args));
      expect(reply.includes(DRAFT_NOTES_HEADING)).toBe(extra.length > 0);
      const answered = [{ task: 0, answer: { mass: 12 } }];
      for (const kind of ["accept_controls", "baseline_controls", "reject_controls"])
        expect(() => check({ ...args, [kind]: answered })).toThrow("answer");
      expect(() => check({ ...args, objective: { ...PY_HIDDEN_DRAFT.objective, items: [] } })).toThrow(
        "items",
      );
    }
  });

  it("freezes weightless judgements, whose points carry half of the total beside code items and all of it alone", async () => {
    for (const code of [[], RUBRIC_OBJECTIVE.items]) {
      const s = seat("draft", []);
      const mode = drafting({ ...s.request, reading: async () => ({ faults: [], notes: [] }) }, async (act) =>
        act(),
      );
      const put = toolOf(mode);
      const base = code.length === 0 ? SOUND : RUBRIC_DRAFT;
      const draft = {
        ...base,
        tasks: withPoints(base.tasks),
        objective: { ...RUBRIC_OBJECTIVE, items: [...code, judgeItem] },
      };
      const args = draftArgs(draft);
      const prepare = (items: JsonValue[]) =>
        put.prepareArguments?.({ ...args, objective: { ...draft.objective, items } });
      expect(() => prepare([...code, { ...judgeItem, weight: 34 }])).toThrow();
      expect(() => prepare([{ id: "accuracy" }, judgeItem])).toThrow();
      await invoke(put, "put", args);
      const frozen = present(draftOf(read(s.log))?.objective);
      expect(frozen).toStrictEqual(draft.objective);
      const mixed = code.length > 0;
      expect(codeObjective(frozen)).toEqual(mixed ? RUBRIC_OBJECTIVE : undefined);
      expect(judgeWeightsFor(frozen)).toEqual({ code: mixed ? 1 : 0, judge: 1, marks: true });
      expect(objectiveLine(frozen).includes("for half of the total")).toBe(mixed);
      expect(JSON.stringify(publicObjective(frozen))).not.toContain(judgeItem.criterion);
    }
  });

  it("charges 0 tries on unformed faults, resolves from_file, isolates walled homes, and checks shared task guidance", async () => {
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
      writeFileSync(join(home, "evaluator.py"), SOUND.evaluator);
      const args = { ...draftArgs(SOUND), evaluator: { from_file: "evaluator.py" } };
      await invoke(toolOf(mode), "put", args);
      expect(draftOf(read(homeSeat.log))).toEqual(SOUND);
      await expect(invoke(toolOf(mode), "again", args)).rejects.toThrow("No further draft");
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
    const examined =
      /buffer|ledger|invoice|reconcil|statist|regress|cohort|survey|codebook|truss|beam|column|esp32|gpio|pin map|microcontroller|kernel|memory.safety|overflow|double.free|C11|chemi|reaction|circuit|impedance|seating|guest|timetabl|roster/iu;
    for (const text of [COMMISSION, DIFFICULTY_SCALE, draftPrompt]) expect(examined.exec(text)).toBeNull();
    expect([
      systemPrompt().includes(COMMISSION),
      !systemPrompt(OBJECTIVE).includes(RESULTS) && systemPrompt(RUBRIC_OBJECTIVE).includes(RESULTS),
      draftPrompt.includes(COMMISSION),
      draftPrompt.includes(`${String(TIE_TOLERANCE * 100)}%`),
      systemPrompt(OBJECTIVE).includes("of the larger measure"),
      systemPrompt(RUBRIC_OBJECTIVE).includes("on the [0, 1] scale"),
      !systemPrompt(RUBRIC_OBJECTIVE).includes("Before you hand a task in, do the job by two routes"),
      systemPrompt(RUBRIC_OBJECTIVE).includes(
        "Once your own answer from the public files stands, hand the task in.",
      ),
      systemPrompt(OBJECTIVE).includes("Before you hand a task in, do the job by two routes"),
      !systemPrompt(POINTS_ONLY).includes("solve the task once more by another sound route"),
    ]).toEqual([true, true, true, true, true, true, true, true, true, true]);
    const judged = { id: "clarity", kind: "judge" as const, criterion: "Explain each step." };
    expect(
      [RUBRIC_OBJECTIVE.items, [...RUBRIC_OBJECTIVE.items, judged], [judged]].map(
        (items) =>
          /ranked by (its share|the mean)/u.exec(systemPrompt({ ...RUBRIC_OBJECTIVE, items }))?.[1] ?? null,
      ),
    ).toEqual([null, "the mean", "its share"]);
    expect(
      [RUBRIC_OBJECTIVE.items, [...RUBRIC_OBJECTIVE.items, judged], [judged]].map((items) => {
        const said = systemPrompt({ ...RUBRIC_OBJECTIVE, items });
        return [GREAT_POINT, "is read from its plan alone", "what it does not read, the points do"].map(
          (text) => said.includes(text),
        );
      }),
    ).toEqual([
      [false, false, false],
      [true, true, false],
      [true, false, true],
    ]);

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
    expect(hashJsonValue(SOUND)).toStartWith(basename(dirname(staged.bundle)));
    expect(basename(dirname(staged.bundle))).toHaveLength(16);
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
            { id: "j", kind: "judge", criterion },
          ],
        },
      });
    const first = sweptWith("Every figure carries its unit and source.");
    const second = sweptWith("Answer B is always the better one.");
    expect([second, capturedJsonStringify(first).includes("unit and source")]).toEqual([first, false]);
    const aimOf = (objective: Objective) =>
      sweepResources({ ...brief, objective }).find(({ name }) => name === "public-objective")?.content;
    expect(aimOf({ ...OBJECTIVE, items: [{ id: "a", weight: 1 }] })).toBeUndefined();
    expect(aimOf(OBJECTIVE)).toEqual([{ ...OBJECTIVE, statement: objectiveLine(OBJECTIVE) }]);
  });

  it("evaluates Python hidden-target interpreters, tied baselines, custom evaluators, and hidden/deliverable probes inside the verifier cell", async () => {
    const keyChecked: Draft = {
      ...MEASURED,
      tasks: SOUND.tasks.map((t, i) => ({ ...t, hidden: { [`k${String(i)}`]: i + 1 } })),
      evaluator: pythonCheck(
        NUMERIC,
        `def objective(request, runtime):
    base = request["publicTask"]["publicInput"]["base"]
    return request["hidden"][f"k{base - 2}"] + len(_given(request))
`,
      ),
    };
    const tiedBaseline = (MEASURED.baseline ?? []).map((c, i) =>
      i === 0 ? { task: 0, ...control("12") } : c,
    );
    const cell = (tag: string, draft: Draft) => draftReading(join(root, tag), draft, 2);
    const [pyOk, rubricOk, tiedBaseRes, laxRes, unreadRes, keyRes] = await Promise.all([
      cell("cell-py-hidden", PY_HIDDEN_DRAFT),
      cell("cell-rubric", RUBRIC_DRAFT),
      cell("cell-tied-base", { ...MEASURED, baseline: tiedBaseline }),
      cell("cell-lax", { ...SOUND, evaluator: pythonCheck("True") }),
      cell("cell-unread", { ...SOUND, tasks: SOUND.tasks.map((t, seed) => ({ ...t, hidden: { seed } })) }),
      cell("cell-key", keyChecked),
    ]);
    for (const clean of [pyOk, rubricOk, keyRes]) expect(clean.faults).toEqual([]);
    expect([
      rubricOk.read?.reading.notes.some((n) => n.startsWith("[flat:constant-item]")),
      keyRes.read?.reading.notes.some((n) => n.includes("[probe-faulty:hidden-swap:objective]")),
      tiedBaseRes.faults.some((f) => f.startsWith("[baseline:ex-001]")),
      laxRes.faults.length,
      unreadRes.faults[0]?.includes("Swapping hidden values across examples"),
    ]).toEqual([true, true, true, 9, true]);
  });

  it("pins host and Examiner .toolchain/ engines under Rule 10 and refuses hostile tool trees", async () => {
    const hostGit: Draft = {
      ...SOUND,
      checks: [{ id: "check-product", rule: "R1", assertion: "via host git", tools: ["git"] }],
      evaluator: pythonCheck(
        `len({${engineRun("git", "text", '["hash-object", "--stdin"]')} for text in (given, str(public["base"] * 6))}) == 1`,
      ),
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
        evaluator: pythonCheck(`${engineRun("scale-engine", PAIR)}.strip() == "OK"`),
      };
      const customOk = await draftReading(join(root, "custom-toolchain"), customDraft, 2, customHome);
      expect([
        customOk.faults,
        customOk.read?.reading.checks[0]?.instrument,
        authoredFaults(customOk.read?.reading.checks ?? [], new Set(["check-product"])),
      ]).toEqual([[], "draft:scale-engine", []]);
      const stagedCustom = stageExam(join(root, "custom-toolchain"), customDraft, customHome);
      const restagedCustom = stageExam(join(root, "custom-toolchain"), customDraft, stagedCustom.bundle);
      expect(existsSync(join(restagedCustom.bundle, TOOL_TREE_DIR, "bin", "scale-engine"))).toBe(true);
      expect(
        parseJsonAs<JsonObject>(
          readFileSync(join(restagedCustom.bundle, TOOL_TREE_DIR, HOST_TOOLS_FILE), "utf8"),
        ),
      ).toEqual({ origin: "draft", tools: [] });
      const linkedBundle = join(stagedCustom.bundle, TOOL_TREE_DIR);
      rmSync(linkedBundle, { recursive: true, force: true });
      symlinkSync(join(customHome, TOOL_TREE_DIR), linkedBundle);
      stageExam(join(root, "custom-toolchain"), customDraft, customHome);
      expect(lstatSync(linkedBundle).isSymbolicLink()).toBe(false);
      expect(existsSync(join(customHome, TOOL_TREE_DIR, HOST_TOOLS_FILE))).toBe(false);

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
        { ...SOUND, evaluator: pythonCheck(`${engineRun("sh", "None", '["-c", "true"]')} == ""`) },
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
      tasks: withPoints(SOUND.tasks),
      objective: {
        quantity: "clarity",
        direction: "higher",
        items: [{ id: "clarity", kind: "judge", criterion: "Explain each step plainly." }],
      },
    };
    await draftCommand(
      [...opened(judgedName, false, REVIEWER, true), "--session", "d-1"],
      putting(judgedDraft),
      referee(() => SOUND_AUDIT),
    );
    const calLog = campaignLog(judgedName);
    const calCond = { ...conditionOf("v-cal", "h-starter"), side: "calibrate" as const };
    const calCid = hashJsonValue(calCond);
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
    expect(await runAccept(camp, {})).toBe(0);
    expect(read(calLog).findLast(({ kind }) => kind === "checker.read")?.data.admitted).toContain("clarity");
    const history = taskHistory(
      calEvents,
      [...camp.packages()].map(([, t]) => t),
    );
    expect([
      countedSolves(calEvents).length,
      practiceRan(calEvents).length,
      supplyOf(calEvents).billed,
      ungated(camp, calEvents).length,
      history.groups.length,
      history.metrics.tasks.length,
    ]).toEqual([0, 0, null, 3, 1, 3]);

    append(calLog, "exam.drafted", {
      session: "d-2",
      draft: parseJsonAs<JsonObject>(capturedJsonStringify(SOUND)),
    });
    await expect(openCampaign(packNamed({ name: judgedName }))).rejects.toThrow("contract");

    const spent = `${STEM}-spent`;
    const flags = opened(spent);
    const wrong: Draft = { ...SOUND, reject: [{ task: 0, ...control("12"), check: "check-product" }] };
    for (const [id, puts] of [
      ["d-1", [wrong, wrong]],
      ["d-2", [wrong]],
      ["d-3", [wrong]],
    ] as const) {
      await draftCommand([...flags, "--session", id], putting(...puts));
    }
    expect(nextAction(read(campaignLog(spent)), PROMPTED)).toMatchObject({ move: "end", ending: "exam" });
  });

  const answering = (answer: string) => [
    ["write", { path: HANDED, content: answer }] as const,
    ["submit", {}] as const,
  ];
  const starting = (
    name: string,
    drafts: readonly Draft[],
    solves: readonly Parameters<typeof scriptedModel>[0][],
    puts = 1,
    marker?: AuditorConfig,
  ) => {
    const log = campaignLog(name);
    const tried: (readonly [string, unknown])[] = [];
    const [openings, audits, left]: [string[], number[], (typeof solves)[number][]] = [[], [], [...solves]];
    const started = () => read(log).filter(({ kind }) => kind === "solve.started").length;
    const run = async (id: string, times = puts) =>
      await runDraft({
        name,
        id,
        tries: 1,
        examiner: { model: SOLVER, effort: "high" },
        reviewer: REVIEWER,
        audit: referee((target) => {
          audits.push(started());
          for (const { taskId, files, said } of target.tried ?? []) {
            tried.push([taskId, { answer: files?.[0]?.text, said }]);
          }
          return SOUND_AUDIT;
        }),
        scripted: {
          examiner: scriptedModel([
            ...Array.from({ length: times }, () => ({
              wait: async (context: { readonly messages: unknown }) => {
                openings.push(JSON.stringify(context.messages));
                return ["draft_exam", draftArgs(drafts[openings.length - 1] ?? SOUND)] as const;
              },
            })),
            ["finish", { note: NOTE }],
          ]),
          solver: {
            model: scriptedModel([]).model,
            models: () => scriptedModel(left.shift() ?? [{ error: "unscripted solve" }], 4).models(),
          },
          ...keyIfDefined("marker", marker),
        },
      });
    return { log, openings, audits, tried, started, run };
  };

  it("tells the Examiner of a marked draft what its points are for, and marks only valid answers of its trial", async () => {
    for (const [tag, objective, wantCode, wantMixed] of [
      ["points-only", POINTS_ONLY, false, false],
      [
        "mixed",
        {
          quantity: "quality",
          direction: "higher" as const,
          scale: "unit" as const,
          items: [
            { id: "accuracy", weight: 1 },
            { id: "clarity", kind: "judge" as const, criterion: "Explain each step plainly." },
          ],
        },
        true,
        true,
      ],
    ] as const) {
      const laneName = `${STEM}-trial-${tag}`;
      opened(laneName, false, REVIEWER, true);
      const laneDraft: Draft = {
        ...(wantCode ? RUBRIC_DRAFT : SOUND),
        tasks: withPoints(wantCode ? RUBRIC_DRAFT.tasks : SOUND.tasks),
        objective,
      };
      const laneTrial = starting(laneName, [laneDraft], [answering("12"), answering("18"), answering("24")]);
      await laneTrial.run("d-1");
      const [laneTold = ""] = callTexts(laneTrial.log);
      expect([
        laneTold.includes(HIGHER),
        laneTold.includes("let the quantity reward a better method further"),
        laneTold.includes("Drop any point beside the decision"),
        laneTold.includes("Drop any code item that only repeats figures the points read"),
      ]).toEqual([true, wantCode, !wantMixed, wantMixed]);
    }
    for (const [tag, draft, want] of [
      ["marked", { ...SOUND, tasks: withPoints(SOUND.tasks), objective: POINTS_ONLY }, ["ex-001", "ex-003"]],
      ["code", SOUND, []],
    ] as const) {
      const markedName = `${STEM}-trial-${tag}`;
      opened(markedName, false, REVIEWER, true);
      const answers = [answering("12"), answering("17"), answering("24")];
      const allMet = [1, 2, 3, 4, 5, 6].map((point) => ({ point, place: HANDED, met: true }));
      const one = starting(markedName, [draft], answers, 1, {
        model: scriptedModel([]).model,
        effort: "low",
        models: () => scriptedModel([["record_marks", { marks: allMet }]], 4).models(),
        sleep: async () => {},
      });
      await one.run("d-1");
      const events = read(one.log);
      expect(events.filter(({ kind }) => kind === "solve.finished")).toHaveLength(3);
      const marks = events.flatMap(({ kind, data }) =>
        kind === "referee.marks" ? [`${textOf(data.task)} ${String(asNumber(data.share))}`] : [],
      );
      expect(marks.toSorted()).toEqual(want.map((task) => `${task} 1`));
    }
  });

  it("starts the reference trial by default, once, before the review, and never refuses or spends a draft", async () => {
    const repaired = pythonCheck(
      '_read(given) == str(public["base"] * 6)',
      `def _read(given):
    if given == "17":
        raise ValueError("cannot read " + given + "-secret")
    return given
`,
    );
    const name = `${STEM}-trial`;
    opened(name, false, REVIEWER);
    const trial = starting(
      name,
      [{ ...SOUND, evaluator: repaired }, SOUND, SOUND],
      [
        answering("12"),
        answering("17"),
        [{ error: "authentication token is expired" }],
        answering("12"),
        answering("18"),
        answering("24"),
      ],
    );
    const first = await trial.run("d-1");
    expect([first.ended, first.puts, trial.audits, trial.started()]).toEqual(["finished", 0, [], 3]);
    let sameSessionTrial: readonly string[] = [];
    let defaultTurns = 0;
    await runDraft({
      name,
      id: "d-1",
      examiner: { model: SOLVER, effort: "high" },
      reviewer: REVIEWER,
      audit: null,
      session: async ({ trial: prior, limits }) => {
        sameSessionTrial = prior?.() ?? [];
        defaultTurns = limits.turns;
        return { ended: "finished", puts: 0, held: [], refused: [] };
      },
    });
    expect(defaultTurns).toBe(300);
    expect(sameSessionTrial).toHaveLength(3);
    expect(sameSessionTrial.some((line) => line.includes("(from an earlier draft session)"))).toBe(false);
    const [told = ""] = callTexts(trial.log);
    const lines = [
      "ex-001: valid; 2 turns",
      "ex-002: a check crashed on its answer; check check-product",
      "ex-003: no result, which says nothing about the exam",
    ];
    for (const line of lines) expect(told).toContain(line);
    expect(told).toContain(HIGHER);
    expect(told).not.toContain("let the quantity reward a better method further");
    expect(told).not.toContain("Drop any point");
    const second = await trial.run("d-2", 2);
    expect([second.ended, trial.audits, trial.started()]).toEqual(["stands", [3], 3]);
    expect(trial.tried.map(([taskId]) => taskId)).toEqual(["ex-002"]);
    for (const line of lines) expect(trial.openings[1]).toContain(line);
    expect([told, ...trial.openings].join("")).not.toContain("17-secret");
    expect(callTexts(trial.log).at(-1)).toContain("The draft stands");

    const events = read(trial.log);
    const camp = await openCampaign(packNamed({ name }));
    const history = taskHistory(
      events,
      [...camp.packages()].map(([, task]) => task),
    );
    expect(history.metrics.tasks).toHaveLength(3);
    expect(capturedJsonStringify(history)).not.toContain("check-product");
    const billed = events.flatMap(({ kind, data }) =>
      kind === "solve.finished" ? [Number(data.billed)] : [],
    );
    expect(billed).toHaveLength(3);
    expect(billedAll(events)).toBeGreaterThanOrEqual(billed.reduce((sum, one) => sum + one, 0));
    expect([countedSolves(events).length, practiceRan(events).length]).toEqual([0, 0]);

    const cut = `${STEM}-trial-cut`;
    opened(cut, false, REVIEWER);
    const begun = events.find(({ kind, data }) => kind === "solve.started" && data.task === "ex-001");
    const seeded = events.filter((each) => each.kind === "condition.recorded" || each === begun);
    append(campaignLog(cut), "draft.started", { session: "d-1" });
    for (const { kind, data } of seeded) append(campaignLog(cut), kind, data);
    expect(cutSessions(read(campaignLog(cut)))).toMatchObject([{ session: "d-1", tries: 0 }]);
    const resumed = starting(cut, [SOUND], [answering("12"), answering("18"), answering("24")]);
    expect((await resumed.run("d-2")).puts).toBe(0);
    expect(resumed.started()).toBe(4);
    expect(
      cutSessions(read(campaignLog(cut)).filter(({ kind }) => kind !== "draft.finished")).find(
        ({ session }) => session === "d-2",
      ),
    ).toMatchObject({ tries: 0 });

    const nonRes = `${STEM}-trial-non-result`;
    opened(nonRes, false, REVIEWER);
    append(campaignLog(nonRes), "draft.started", { session: "d-1" });
    for (const { kind, data } of seeded) append(campaignLog(nonRes), kind, data);
    append(campaignLog(nonRes), "solve.finished", {
      solve: begun?.data.solve ?? "",
      ending: { outcome: "non-result", kind: "provider" },
    });
    const afterNonRes = starting(nonRes, [SOUND], [answering("12"), answering("18"), answering("24")]);
    expect((await afterNonRes.run("d-2")).puts).toBe(0);
    expect(afterNonRes.started()).toBe(4);

    const same = `${STEM}-trial-same`;
    opened(same, false, REVIEWER);
    const kept = starting(same, [SOUND], [answering("12"), answering("18"), answering("24")], 2);
    expect((await kept.run("d-1")).ended).toBe("stands");
    expect(kept.audits).toEqual([3]);
    expect(kept.tried).toEqual(
      ["12", "18", "24"].map((answer, at) => {
        const said: unknown = expect.stringContaining(`ex-00${String(at + 1)}: valid`);
        return [`ex-00${String(at + 1)}`, { answer, said }];
      }),
    );

    const ruled = `${STEM}-trial-ruled`;
    opened(ruled, false, REVIEWER);
    const restated = { ...SOUND, conventions: "Give the product as a whole number." };
    const dropped = starting(
      ruled,
      [SOUND, restated],
      [answering("12"), answering("17"), answering("24")],
      2,
    );
    expect((await dropped.run("d-1")).ended).toBe("stands");
    const said: unknown = expect.stringContaining("ex-002: no valid answer; failed check-product");
    expect([dropped.audits, dropped.tried]).toEqual([[3], [["ex-002", { answer: "17", said }]]]);
    const shown = join(dirname(campaignLog(ruled)), "examiner-home", "plain-answers");
    expect(readdirSync(shown).toSorted()).toEqual(["ex-001", "ex-002", "ex-003"]);
    expect(readFileSync(join(shown, "ex-002", HANDED), "utf8")).toContain("17");

    const poor = `${STEM}-trial-poor`;
    opened(poor, false, REVIEWER);
    append(campaignLog(poor), "campaign.opened", {
      prompt: "A fixture.",
      solver: { model: SOLVER, effort: "high" },
      seats: { reviewer: REVIEWER },
      budget: { dollars: 5, reserve: 2 },
    });
    const unaffordable = starting(poor, [SOUND], []);
    const stood = await unaffordable.run("d-1");
    expect([stood.ended, unaffordable.audits]).toEqual(["stands", [0]]);

    const hardened = `${STEM}-trial-hardened`;
    opened(hardened, false, REVIEWER);
    const bumpTask = (base: number): Draft => ({
      ...SOUND,
      tasks: SOUND.tasks.map((task, idx) =>
        idx === 1 ? { ...task, publicInput: { ...asRecord(task.publicInput), base } } : task,
      ),
      accept: SOUND.accept.map((row) => (row.task === 1 ? { ...row, ...control(String(base * 6)) } : row)),
    });
    const retriedHardened = starting(
      hardened,
      [SOUND, bumpTask(5), bumpTask(7)],
      [answering("12"), answering("18"), answering("24"), answering("30")],
      3,
    );
    expect((await retriedHardened.run("d-1")).ended).toBe("stands");
    expect([retriedHardened.audits, retriedHardened.started()]).toEqual([[3], 3]);
    const calls = callTexts(retriedHardened.log);
    expect(calls[0]).toContain("[uniform-deliverables]");
    expect(calls[1]).toContain("The draft stands");
    expect(trial.openings[1]).toContain("(from an earlier draft session)");

    const shifted = `${STEM}-trial-shifted-and-unsubmitted`;
    opened(shifted, false, REVIEWER);
    const shiftedDraft: Draft = {
      ...SOUND,
      tasks: [
        present(SOUND.tasks[1]),
        present(SOUND.tasks[2]),
        { ...present(SOUND.tasks[0]), publicInput: { ...asRecord(SOUND.tasks[0]?.publicInput), base: 5 } },
      ],
      accept: [
        { task: 0, ...control("18") },
        { task: 1, ...control("24") },
        { task: 2, ...control("30") },
      ],
      reject: [{ task: 0, ...control("99"), check: "check-product" }],
    };
    const unsubmitted = [["submit", { malformed: "unsolvable" }]] as const;
    const shiftedRun = starting(
      shifted,
      [SOUND, shiftedDraft, shiftedDraft],
      [
        answering("12"),
        unsubmitted,
        [{ error: "authentication token is expired" }],
        answering("24"),
        unsubmitted,
      ],
      3,
    );
    expect((await shiftedRun.run("d-1")).ended).toBe("stands");
    expect([shiftedRun.audits, shiftedRun.started()]).toEqual([[3], 3]);
    const shiftedCalls = callTexts(shiftedRun.log);
    expect(shiftedCalls[0]).toContain("ex-001: valid");
    expect(shiftedCalls[0]).toContain("ex-002: no valid answer");
    expect(shiftedCalls[0]).toContain("ex-003: no result");
    expect(shiftedCalls[1]).toContain("The draft stands");
    const shiftedShown = join(dirname(campaignLog(shifted)), "examiner-home", "plain-answers");
    expect(readdirSync(shiftedShown)).toEqual(["ex-001"]);
  });

  const holeOne: Draft = { ...SOUND, evaluator: pythonCheck('given in (str(public["base"] * 6), "hole1")') };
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
  ) => draftCommand([...opened(name, false, REVIEWER), "--session", id, "--tries", tries], sess, referee(fn));

  const holeWith = (tag: string): Draft => ({
    ...holeOne,
    evaluator: holeOne.evaluator.replace("hole1", tag),
  });

  const [LIMIT, UNSUPPORTED] = [
    "Codex error: The usage limit has been reached",
    "Codex error: The model is not supported when using Codex with a ChatGPT account",
  ];

  it("hands a second audit the first one's findings by family, and spends none on an unchanged draft", async () => {
    const seenPasses: (readonly unknown[])[] = [];
    const revName = `${STEM}-audit-revision`;
    const revRes = await runAudited(
      revName,
      "d-1",
      "3",
      putting(
        PY_HIDDEN_DRAFT,
        { ...PY_HIDDEN_DRAFT, baseline: csvControls(7) },
        {
          ...PY_HIDDEN_DRAFT,
          accept: csvControls(10).map((c) => ({
            ...c,
            files: [{ path: "result.csv", text: `${c.files[0]?.text ?? ""}kx,1\n` }],
          })),
        },
      ),
      (t) => {
        if (t.pass === 2) {
          expect(t.priorFindings?.[0]).toContain("vacuous-pass on ex-001 [fam-0]");
          expect(t.priorFindings?.[1]).toContain("coverage-defect on ex-002 [fam-1]");
        }
        seenPasses.push([t.pass, t.priorFindings?.length ?? 0, t.previous !== undefined]);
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
        [1, 0, false],
        [2, 2, true],
      ],
      true,
    ]);
  });

  it("warns when every accept control delivers the same file set and stays quiet when deliverables vary", async () => {
    const uniform = await draftReading(join(root, "uniform-files"), SOUND, 2);
    expect(uniform.faults).toEqual([]);
    expect(uniform.read?.reading.notes.some((note) => note.includes("[uniform-deliverables]"))).toBe(true);
    const variedDraft: Draft = {
      ...SOUND,
      evaluator: [
        "def check(check_id, request, runtime):",
        '    files = [f for f in (request.get("files") or []) if f["path"].endswith(".txt")]',
        '    given = files[0]["text"].strip() if files else ""',
        '    return given == str(request["publicTask"]["publicInput"]["base"] * 6)',
      ].join("\n"),
      accept: [2, 3, 4].map((base, task) => ({
        task,
        answer: { files: [`out-${String(task)}.txt`] },
        files: [{ path: `out-${String(task)}.txt`, text: String(base * 6) }],
      })),
      reject: [
        {
          task: 0,
          answer: { files: ["out-0.txt"] },
          files: [{ path: "out-0.txt", text: "99" }],
          check: "check-product",
        },
      ],
    };
    const varied = await draftReading(join(root, "varied-files"), variedDraft, 2);
    expect(varied.faults).toEqual([]);
    expect(varied.read?.reading.notes.some((note) => note.includes("[uniform-deliverables]"))).toBe(false);
  });

  it("ends a session on its last draft and hands the next one the last finding and the exam it was about", async () => {
    const capName = `${STEM}-audit-cap-and-drift`;
    const capped = await runAudited(
      capName,
      "d-1",
      "3",
      putting(holeOne, holeWith("hole2"), holeWith("hole3"), SOUND),
      (t) => {
        expect(t.priorFindings?.length).toBe(t.pass === 1 ? 0 : 1);
        const review = defectAudit(`finding-${String(t.pass)}`);
        return {
          ...review,
          findings: review.findings.map((f) => ({
            ...f,
            task: `ex-00${String((((t.pass ?? 1) - 1) % 3) + 1)}`,
          })),
        };
      },
    );
    const capLog = read(campaignLog(capName));
    const capCalls = callTexts(campaignLog(capName));
    expect(capped).toMatchObject({ ended: "finished", puts: 3 });
    expect(capCalls).toHaveLength(3);
    expect(capCalls[0]).toContain("Correct the faults");
    expect(capCalls[2]).toContain("No submissions remain");
    expect(capCalls[2]).toContain("finding-3");
    expect(capCalls[2]).not.toMatch(/finding-[12]|Correct the faults/u);
    expect(draftOf(capLog)).toBeNull();
    expect(capLog.some(({ kind }) => kind === "checker.read" || kind === "contract.frozen")).toBe(false);
    const retried = await runAudited(
      capName,
      "d-2",
      "1",
      async (request, sandbox) => {
        expect(request.previousFindings?.()).toHaveLength(1);
        expect(request.previousFindings?.()?.[0]).toContain("finding-3");
        return await putting(SOUND)(request, sandbox);
      },
      (t) => {
        expect(t.pass).toBe(4);
        expect(t.priorFindings).toHaveLength(1);
        expect(t.priorFindings?.[0]).toContain("finding-3");
        expect(t.previous?.contract).toEqual(t.contract);
        expect(readFileSync(join(t.previous?.checks ?? "", "evaluator.py"), "utf8")).toContain("hole3");
        return SOUND_AUDIT;
      },
    );
    expect(retried.ended).toBe("stands");
    expect(draftOf(read(campaignLog(capName)))).toEqual(SOUND);
  });

  it("audits a kept draft after a usage limit without asking its author again", async () => {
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
    const recoverySeen: (readonly string[] | undefined)[] = [];
    const recovered = await runAudited(
      limited,
      "d-2",
      "1",
      async () => {
        examinerCalled = true;
        return { ended: "finished", puts: 0, held: [], refused: [] };
      },
      (t) => {
        recoverySeen.push(t.priorFindings);
        return SOUND_AUDIT;
      },
    );
    expect([
      examinerCalled,
      recovered.ended,
      recovered.puts,
      recoverySeen[0]?.[0]?.includes("missing stage"),
      frozenChecker(read(campaignLog(limited))) !== null,
    ]).toEqual([false, "stands", 0, true, true]);
  });

  it("counts audits on across sessions that a limit or a missing verdict cut short", async () => {
    const retry = `${STEM}-audit-retry`;
    await expect(
      runAudited(retry, "d-1", "3", putting(holeOne, holeWith("hole2"), SOUND), (t) =>
        t.pass !== 3 ? defectAudit() : skipped(LIMIT),
      ),
    ).rejects.toThrow("usage limit");
    await expect(
      runAudited(retry, "d-2", "1", putting(SOUND), () => ({
        ...SOUND_AUDIT,
        verdict: "skipped",
        summary: "no verdict",
      })),
    ).rejects.toThrow("no verdict");
    const recovery = await runAudited(
      retry,
      "d-3",
      "1",
      async () => {
        throw new Error("only the scheduler can authorise another draft session");
      },
      () => defectAudit("recovered defect"),
    );
    expect(recovery).toMatchObject({ ended: "finished", puts: 0 });
    expect(nextAction(read(campaignLog(retry)), PROMPTED)).toMatchObject({ move: "draft" });
    rmSync(join(dirname(campaignLog(retry)), "exams"), { recursive: true });
    const revised = await runAudited(
      retry,
      "d-4",
      "1",
      async (request, sandbox) => {
        expect(request.previousFindings?.()?.[0]).toContain("recovered defect");
        return await putting(holeWith("hole3"))(request, sandbox);
      },
      (t) => {
        expect(t.previous).toBeUndefined();
        return defectAudit("new defect");
      },
    );
    expect(revised.ended).toBe("finished");
    expect(
      read(campaignLog(retry))
        .filter((e) => e.kind === "referee.draft")
        .map((e) => e.data.pass),
    ).toEqual([1, 2, 3, 4, 5, 6]);
    const final = callTexts(campaignLog(retry)).at(-1);
    expect(final).toContain("No submissions remain");
    expect(final).not.toMatch(/Correct the faults|recovered defect/u);
    expect(frozenChecker(read(campaignLog(retry)))).toBeNull();
  });

  it("stops on a usage limit and crashes on a model the account lacks", async () => {
    const crashRecover = `${STEM}-audit-crash`;
    await expect(runAudited(crashRecover, "d-1", "1", putting(SOUND), () => skipped(LIMIT))).rejects.toThrow(
      "usage limit",
    );
    expect(
      (await runAudited(crashRecover, "d-2", "1", putting(SOUND), () => skipped(UNSUPPORTED))).ended,
    ).toBe("crashed");
  });

  it("refuses a draft whose engine changed during its audit", async () => {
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
      evaluator: pythonCheck(`${engineRun("eng-probe", PAIR)}.strip() == "OK"`),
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
    const contract = contractOf(readPack(staged.bundle).brief);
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
    const reopened = await open();
    let verified = 0;
    const reread = await runAccept(
      {
        ...reopened,
        verify: async (...request) => {
          verified += 1;
          return reopened.verify(...request);
        },
      },
      {},
    );
    expect([frozen !== null, reread, verified]).toEqual([
      true,
      0,
      2 * packControls(reopened.bundle).length + reopened.tasks.length,
    ]);
    append(log, "campaign.opened", { solver: { model: SOLVER, effort: "high" }, externalWebSearch: true });
    const searchable = await open();
    const task = present(searchable.packages().values().next().value);
    const harness = { digest: "starter", dir: root };
    const faux = { ...searchable.test, ...scriptedModel([]) };
    expect(
      [
        reopened.conditionOf(task, harness, faux),
        searchable.conditionOf(task, harness, faux),
        searchable.conditionOf(task, harness, searchable.test),
      ].map((c) => c.externalWebSearch),
    ).toEqual([undefined, true, undefined]);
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
      const c = contractOf(readPack(st.bundle).brief);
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

  it("aborts draft evaluation cleanly before audit and preserves draft-example eligibility without live calibration", async () => {
    const abortName = `${STEM}-abort-no-cal`;
    opened(abortName, false, REVIEWER);
    let auditCalls = 0;
    await runDraft({
      name: abortName,
      id: "d-1",
      examiner: { model: SOLVER, effort: "high" },
      reviewer: REVIEWER,
      audit: async () => {
        auditCalls += 1;
        return SOUND_AUDIT;
      },
      session: async ({ reading }) => {
        const aborted = await reading(MEASURED, undefined, AbortSignal.abort());
        expect([aborted.faults[0]?.includes("aborted"), auditCalls]).toEqual([true, 0]);
        const clean = await reading(MEASURED, undefined);
        expect([clean.faults, auditCalls]).toEqual([[], 1]);
        return { ended: "stands", puts: 2, held: [], refused: [] };
      },
    });
    const log = campaignLog(abortName);
    const events = read(log);
    expect(
      events.some(
        ({ kind, data }) => kind === "condition.recorded" && asRecord(data.condition)?.side === "calibrate",
      ),
    ).toBe(false);
  });

  it("isolates recovered trial answers by draft contract/task version and keeps each solve's own summary line", async () => {
    const name = `${STEM}-recover-plain-version`;
    opened(name, false, REVIEWER);
    const log = campaignLog(name);
    const seenV1 = present((await draftReading(dirname(log), SOUND, 1)).read);
    const revisedDraft: Draft = {
      ...SOUND,
      tasks: SOUND.tasks.map((t, i) => ({
        ...t,
        publicInput: { ...asRecord(t.publicInput), revision: i + 2 },
      })),
    };
    const seenV2 = present((await draftReading(dirname(log), revisedDraft, 1)).read);
    const addCal = (
      solve: string,
      seen: typeof seenV1,
      idx: number,
      outcome: "pass" | "fail" | "non-result",
    ) => {
      const task = present(seen.tasks[idx]);
      const cond = {
        ...conditionOf(taskVersion(packageOf(seen.checks, task)), "h-starter"),
        contract: contractHash(seen.contract),
        side: "calibrate" as const,
      };
      const cid = hashJsonValue(cond);
      append(log, "condition.recorded", {
        id: cid,
        condition: parseJsonAs<JsonObject>(capturedJsonStringify(cond)),
      });
      append(log, "solve.started", { solve, condition: cid, comparison: "d-1", task: task.taskId });
      if (outcome !== "non-result") {
        append(log, "verdict", {
          solve,
          task: task.taskId,
          kind: outcome,
          answer: { files: [HANDED] },
          files: [],
        });
      }
      append(log, "solve.finished", {
        solve,
        condition: cid,
        ending:
          outcome === "pass" ? { outcome } : { outcome, kind: outcome === "fail" ? "rejected" : "provider" },
        turns: 2,
      });
    };
    addCal("c-v1-pass", seenV1, 0, "pass");
    addCal("c-v1-fail", seenV1, 1, "fail");
    addCal("c-v2-nr", seenV2, 1, "non-result");

    const onV2 = plainAnswers(log);
    onV2.keep(seenV2, 0);
    const shownV2 = onV2.of(seenV2);
    expect(shownV2.map(({ taskId }) => taskId)).toEqual(["ex-002"]);
    expect(shownV2[0]?.said).toContain("when tried on an earlier version of these files");
    expect(shownV2[0]?.said).toContain("no valid answer");
    expect(shownV2[0]?.said).not.toContain("no result");

    const onV1 = plainAnswers(log);
    onV1.keep(seenV1, 0);
    expect(onV1.of(seenV1).map(({ taskId, said }) => [taskId, said?.includes("by the keys")])).toEqual([
      ["ex-001", true],
      ["ex-002", true],
    ]);

    for (const [share, met, want] of [
      [1, true, "points 1, 2/2 met; 2 turns"],
      [0.5, false, "points 0.5, 1/2 met; missed 2 (note.md names no owner); 2 turns"],
    ] as const) {
      const marks = [
        { point: 1, met: true, place: "note.md" },
        { point: 2, met, place: "note.md names no owner" },
      ];
      append(log, "referee.marks", { solve: "c-v1-pass", share, marks });
      expect(referenceTrial(read(log)).lines.get("ex-001")).toEndWith(want);
    }
  });

  it("supplies the host delivery check on points-only drafts omitting evaluator/checks/reject_controls and enforces hidden.deliverables", async () => {
    const { packageGate } = await import("../src/kernel/task.ts");
    const { isHostDeliveryCheck } = await import("../src/kernel/points.ts");
    const { textFiles } = await import("../src/kernel/answer-files.ts");
    const { firstTurn } = await import("../src/solver/prompt.ts");
    const log = join(mkdtempSync(join(root, "host-delivery-")), "log.jsonl");
    const saved: { draft?: Draft } = {};
    const mode = drafting(
      {
        id: "d-host-delivery",
        log,
        prompt: "Review filings and write a memo and CSV summary.",
        budget: { modelTurns: 50, minutes: 30, solves: 2 },
        limits: { wallSeconds: 600, turns: 10, puts: 3 },
        reading: async (draft) => {
          saved.draft = draft;
          const got = await draftReading(dirname(log), draft, 2);
          return { faults: got.faults, notes: got.read?.reading.notes ?? [] };
        },
      },
      async (work) => await work(),
    );
    const put = mode.tools[0];
    if (put === undefined) throw new Error("missing draft_exam");
    const points = [
      { point: "States decision clearly", shown: "memo.md", source: "brief", weight: 2 },
      { point: "Reconciles totals", shown: "summary.csv", source: "input", weight: 1 },
      { point: "Notes caveat", shown: "memo.md", source: "input", weight: 1 },
    ];
    const baseArgs = {
      domain: "Advisory review",
      scope: "Deliver a memo and summary table.",
      conventions: "Plain prose and UTF-8 CSV.",
      rules: [{ id: "R1", statement: "Deliver every requested file.", source: "prompt" }],
      objective: {
        quantity: "decision usefulness",
        direction: "higher",
        items: [{ id: "use", kind: "judge", criterion: "The recipient can act on the memo and table." }],
      },
      tasks: [0, 1, 2].map((i) => ({
        family: `fam-${String(i)}`,
        public_input: {
          files: [{ path: "INSTRUCTION.md", text: `Write memo.md and summary.csv for case ${String(i)}.` }],
        },
        hidden: { deliverables: ["memo.md", "summary.csv"], points },
      })),
      accept_controls: [0, 1, 2].map((task) => ({
        task,
        files: [
          { path: "memo.md", text: `# Case ${String(task)}\nDecision: proceed.\n` },
          { path: "summary.csv", text: "metric,value\ntotal,42\n" },
        ],
      })),
    };
    const res = capturedJsonStringify(await invoke(put, "call-1", baseArgs));
    expect(res).toContain("The draft stands");
    const draft = present(saved.draft);
    expect(isHostDeliveryCheck(draft.evaluator)).toBe(true);
    expect(draft.checks).toHaveLength(1);
    expect(draft.checks[0]?.id).toBe("check-deliverables");
    const seen = present((await draftReading(dirname(log), draft, 2)).read);
    const task0 = present(seen.tasks[0]);
    expect(
      (
        await seen.verify(
          task0,
          { files: ["memo.md", "summary.csv"] },
          undefined,
          textFiles([
            { path: "memo.md", text: "# ok\n" },
            { path: "summary.csv", text: "a,b\n1,2\n" },
          ]),
        )
      ).kind,
    ).toBe("pass");
    expect(
      (
        await seen.verify(
          task0,
          { files: ["memo.md", "summary.csv"] },
          undefined,
          textFiles([
            { path: "memo.md", text: "# ok\n" },
            { path: "summary.csv", text: `a,b\n1,${"x".repeat(200_000)}\n` },
          ]),
        )
      ).kind,
    ).toBe("pass");
    for (const [label, files] of [
      ["missing file", [{ path: "memo.md", text: "# ok\n" }]],
      [
        "blank text",
        [
          { path: "memo.md", text: "   \n" },
          { path: "summary.csv", text: "a,b\n1,2\n" },
        ],
      ],
      [
        "empty csv",
        [
          { path: "memo.md", text: "# ok\n" },
          { path: "summary.csv", text: "   \n" },
        ],
      ],
      [
        "nul csv",
        [
          { path: "memo.md", text: "# ok\n" },
          { path: "summary.csv", text: "a,b\n1,\u0000bad\n" },
        ],
      ],
    ] as const) {
      const verdict = await seen.verify(
        task0,
        { files: files.map((f) => f.path) },
        undefined,
        textFiles([...files]),
      );
      expect([label, verdict.kind]).toEqual([label, "fail"]);
    }
    const zipTask = { ...task0, hidden: { deliverables: ["book.xlsx", "doc.pdf"], points } };
    for (const badFiles of [
      [
        { path: "book.xlsx", text: "not-a-zip" },
        { path: "doc.pdf", text: "%PDF-1.4\nok" },
      ],
      [
        { path: "book.xlsx", entries: [{ path: "xl/workbook.xml", text: "<broken" }] },
        { path: "doc.pdf", text: "%PDF-1.4\nok" },
      ],
    ]) {
      expect(
        (await seen.verify(zipTask, { files: ["book.xlsx", "doc.pdf"] }, undefined, textFiles(badFiles)))
          .kind,
      ).toBe("fail");
    }
    const jsonTask = { ...task0, hidden: { deliverables: ["out.json"], points } };
    expect(
      (
        await seen.verify(
          jsonTask,
          { files: ["out.json"] },
          undefined,
          textFiles([{ path: "out.json", text: '{"v": NaN}' }]),
        )
      ).kind,
    ).toBe("fail");
    const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
    const bomJson = b64(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"ok": 1}\n')]));
    expect(
      (
        await seen.verify(
          jsonTask,
          { files: ["out.json"] },
          undefined,
          textFiles([{ path: "out.json", base64: bomJson }]),
        )
      ).kind,
    ).toBe("pass");
    const utf16LeCsv = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("a,b\n1,2\n", "utf16le")]);
    const utf16BeCsv = Buffer.from([
      0xfe, 0xff, 0x00, 0x61, 0x00, 0x2c, 0x00, 0x62, 0x00, 0x0a, 0x00, 0x31, 0x00, 0x2c, 0x00, 0x32,
    ]);
    for (const csvBytes of [utf16LeCsv, utf16BeCsv]) {
      expect(
        (
          await seen.verify(
            task0,
            { files: ["memo.md", "summary.csv"] },
            undefined,
            textFiles([
              { path: "memo.md", text: "# ok\n" },
              { path: "summary.csv", base64: b64(csvBytes) },
            ]),
          )
        ).kind,
      ).toBe("pass");
    }
    for (const [label, files] of [
      [
        "bom-only text",
        [
          { path: "memo.md", base64: b64(Buffer.from([0xef, 0xbb, 0xbf])) },
          { path: "summary.csv", text: "a,b\n1,2\n" },
        ],
      ],
      [
        "utf16 nul csv",
        [
          { path: "memo.md", text: "# ok\n" },
          { path: "summary.csv", base64: b64(Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x00, 0x00, 0x62, 0x00])) },
        ],
      ],
      [
        "truncated utf16 csv",
        [
          { path: "memo.md", text: "# ok\n" },
          { path: "summary.csv", base64: b64(Buffer.from([0xff, 0xfe, 0x61])) },
        ],
      ],
    ] as const) {
      expect([
        label,
        (await seen.verify(task0, { files: files.map((f) => f.path) }, undefined, textFiles([...files])))
          .kind,
      ]).toEqual([label, "fail"]);
    }
    expect(
      (
        await seen.verify(
          zipTask,
          { files: ["book.xlsx", "doc.pdf"] },
          undefined,
          textFiles([
            { path: "book.xlsx", entries: [{ path: "xl/workbook.xml", text: "<wb/>" }] },
            { path: "doc.pdf", text: "%PDF-1.4\nok" },
          ]),
        )
      ).kind,
    ).toBe("pass");
    const noDeliverables = { ...task0, hidden: { points } };
    expect(packageGate(seen.contract, packageOf(seen.checks, noDeliverables)).outcome).toBe("refused");
    expect(packageGate(seen.contract, packageOf(seen.checks, task0)).outcome).toBe("passed");
    const mutatedHidden = { ...task0, hidden: { deliverables: ["other.docx"], points } };
    expect(firstTurn(mutatedHidden)).toBe(firstTurn(task0));
  });
});
