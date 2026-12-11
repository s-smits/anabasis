// Behavioural and boundary tests for drafted exams (`src/examiner/draft.ts`), staging and offline
// acceptance (`tools/campaign/exam.ts`), and campaign drafting lifecycle (`tools/eval/draft.ts`).
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { supplyOf } from "../src/campaign/admission.ts";
import { nextAction } from "../src/campaign/scheduler.ts";
import { draftFaults, drafting, draftOf } from "../src/examiner/draft.ts";
import type { Draft } from "../src/examiner/draft.ts";
import { taskHistory } from "../src/examiner/record.ts";
import { examine } from "../src/examiner/session.ts";
import type { Session } from "../src/examiner/session.ts";
import { authoredFaults } from "../src/kernel/acceptance.ts";
import { conditionId } from "../src/kernel/condition.ts";
import { objectiveLine } from "../src/kernel/contract.ts";
import { append, read } from "../src/kernel/log.ts";
import {
  calibratedTasks,
  countedSolves,
  examinerSessions,
  practiceRan,
  solverLast,
  solvesIn,
} from "../src/kernel/solves.ts";
import { HOST_TOOLS_FILE, pinnedEngines, readBrief } from "../src/kernel/verify.ts";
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
import { asRecord, isString } from "../src/meta/json-shape.ts";
import type { JsonObject, JsonValue } from "../src/meta/json-shape.ts";
import { keyIfDefined } from "../src/meta/optional-key.ts";
import { tmpdir } from "../src/meta/os.ts";
import { dirname, join } from "../src/meta/path.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { draftCommand } from "../tools/eval/draft.ts";
import type { DraftAuditCase, DraftAuditFinding } from "../src/audit/draft-audit.ts";
import type { Reader } from "../src/audit/auditor.ts";
import { taskContentDigest } from "../src/audit/probe.ts";
import { campaignLog, openCampaign, packNamed } from "../tools/campaign/campaign.ts";
import {
  draftReading,
  packControls,
  readPack,
  stagedExamOf,
  stageExam,
  sweepResources,
} from "../tools/campaign/exam.ts";
import { ungated } from "../tools/campaign/prepare.ts";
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
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-draft-")));
const STEM = `test-draft-${String(runtimeProcess.pid)}`;
const campaigns: string[] = [];

const SOUND_AUDIT: DraftAuditFinding = { verdict: "sound", findings: [], summary: "sound", probes: [] };

const referee =
  (audit: (target: DraftAuditCase, reader: Reader) => DraftAuditFinding) =>
  async (reader: Reader, target: DraftAuditCase): Promise<DraftAuditFinding> => {
    const result = audit(target, reader);
    append(target.log, "referee.draft", {
      session: target.session,
      pass: target.pass ?? 1,
      ...keyIfDefined(
        "auditedChecks",
        target.auditedChecks === undefined ? undefined : [...target.auditedChecks],
      ),
      ...keyIfDefined(
        "auditedItems",
        target.auditedItems === undefined ? undefined : [...target.auditedItems],
      ),
      ...keyIfDefined("checksDigest", target.checksDigest),
      verdict: result.verdict,
      findings: result.findings,
      summary: result.summary,
      probeRows: result.probes,
      ...keyIfDefined("error", result.error),
    });
    return result;
  };

const SILENT = SOUND;
const withTools = (tools: readonly string[]): Draft => ({
  ...SOUND,
  checks: SOUND.checks.map((check) => ({ ...check, tools })),
});
const MEASURED: Draft = {
  ...SILENT,
  objective: OBJECTIVE,
  evaluator: `${SOUND.evaluator}\nexport const objective = () => 1;`,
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
): string[] {
  campaigns.push(name);
  const log = campaignLog(name);
  mkdirSync(dirname(log), { recursive: true });
  append(log, "campaign.opened", {
    prompt: "A fixture.",
    solver: { model: SOLVER, effort: "high" },
    ...keyIfDefined("seats", reviewer === undefined ? undefined : { reviewer }),
    attended,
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

describe("draft shape and session gate", () => {
  it("enforces evaluator syntax, exports, safe verifier tool names, and allows offline Node/Bun modules", () => {
    const allowed: readonly Draft[] = [
      SOUND,
      MEASURED,
      { ...SOUND, evaluator: `import { readFileSync } from "node:fs";\n${SOUND.evaluator}` },
      { ...SOUND, evaluator: `${SOUND.evaluator}\nconst t = new Date(0).getTime();` },
      { ...SOUND, evaluator: `${SOUND.evaluator}\nconst run = () => Bun.spawnSync(["python3", "-V"]);` },
      withTools(["bash", "python3"]),
      { ...MEASURED, objectiveTools: ["python3"] },
    ];
    for (const draft of allowed) expect(draftFaults(draft)).toEqual([]);

    const rejected: readonly [Draft, string][] = [
      [{ ...SOUND, evaluator: `export const checks = { "check-product": (req) => === ;` }, "did not compile"],
      [{ ...SOUND, evaluator: `export const other = {};` }, "does not export `checks`"],
      [{ ...MEASURED, evaluator: SOUND.evaluator }, "does not export `objective`"],
      [withTools(["../sh"]), "invalid verifier tool"],
      [{ ...MEASURED, objectiveTools: ["a/b"] }, "invalid verifier tool"],
    ];
    for (const [draft, fact] of rejected) {
      const faults = draftFaults(draft);
      expect(faults).toHaveLength(1);
      expect(faults[0]).toContain(fact);
    }
  });

  it("refuses unnamed fields in accept controls across JSON Schema constructs while leaving reject controls free", () => {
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
    const reject = [{ task: 0, answer: { answer: "13", pwm: settings }, check: "check-product" }];
    expect(draftFaults({ ...SOUND, answerFormat: pwmAs({}), reject })).toEqual([]);
  });

  it("blocks unshaped drafts before reading without spending a put, and spends puts on reading faults", async () => {
    const lone: Draft = { ...SOUND, accept: SOUND.accept.slice(1), reject: [] };
    const s = seat("draft", [drafted(lone), drafted(SOUND), finish]);
    const reached: Draft[] = [];
    const examined = await examine({
      ...s.request,
      reading: async (draft: Draft) => {
        reached.push(draft);
        return { faults: [], notes: [] };
      },
    });
    expect(examined).toMatchObject({ ended: "stands", puts: 1 });
    expect(reached).toEqual([SOUND]);
    const loneFaults = draftFaults(lone);
    expect(loneFaults).toHaveLength(2);
    const told = s.of("draft.call")[0]?.text;
    for (const fault of loneFaults) expect(told).toContain(`- ${fault}`);
    expect(told).toMatch(/4.*drafts/u);
    expect(draftOf(read(s.log))).toEqual(SOUND);

    // Exhausting puts on reading faults returns the terminal refusal line; a 1-char scope and measured+objectiveTools round-trip cleanly.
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

    // Schema-refused drafts spend no put.
    const { objective: _obj, ...unsaid } = draftArgs(SOUND);
    for (const refused of [
      unsaid,
      draftArgs({ ...SOUND, rules: SOUND.rules.map((r) => ({ ...r, source: "  " })) }),
      draftArgs({ ...SOUND, tasks: SOUND.tasks.map((t) => ({ ...t, family: " " })) }),
    ]) {
      const schemaSeat = seat("draft", [call("draft_exam", refused), drafted(SOUND), finish]);
      expect(await examine(schemaSeat.request)).toMatchObject({ ended: "stands", puts: 1 });
      expect(schemaSeat.of("draft.finished")).toMatchObject([{ stands: true, tries: 1 }]);
    }

    // A half-specified objective is refused before reading without spending a put.
    for (const objective of [{ quantity: OBJECTIVE.quantity }, { direction: OBJECTIVE.direction }]) {
      const halfSeat = seat("draft", [
        call("draft_exam", { ...draftArgs(SILENT), objective }),
        drafted(SOUND),
        finish,
      ]);
      expect(await examine(halfSeat.request)).toMatchObject({ ended: "stands", puts: 1 });
      expect(halfSeat.of("draft.call")[0]?.text).toContain("objective");
      expect(draftOf(read(halfSeat.log))).toEqual(SOUND);
    }
  });

  it("stands on the first clean put with prompt guidance, from_file support, and log backwards-compatibility", async () => {
    const s = seat("draft", [drafted(SOUND), finish]);
    expect(await examine(s.request)).toMatchObject({ ended: "stands", puts: 1 });
    expect(s.of("draft.call").map(({ text }) => text)).toEqual([
      "The draft stands: it is the campaign's exam. The session ends here.",
    ]);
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

    // Home `from_file` resolution (inline JSON, JSON-stringified object, raw `.ts` source) vs homeless.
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

    // `exam.drafted` logs read back whole, and `examinerSessions` accounting.
    for (const old of [SILENT, { ...SILENT, objective: OBJECTIVE }]) {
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
    expect(seenPaths[0]?.cwd).toBeDefined();
    expect(seenPaths[0]?.cwd).not.toBe(seenPaths[0]?.home);
    expect(seenPaths[0]?.home.endsWith(".host/model")).toBe(true);
    expect(seenPaths[0]?.cwd?.endsWith("/home")).toBe(true);
  });
});

describe.concurrent("staging and offline reading", () => {
  it("stages packs idempotently without leaking hidden controls", () => {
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
  });

  it("publishes the same resources to Builder and solver whatever a judged item's criterion says", () => {
    const { brief } = readPack(stageExam(join(root, "staged"), SOUND).bundle);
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

  it("reads sound, lax, form-only, unloadable, and missing-export evaluators accurately", async () => {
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
    const [soundRes, measuredRes, laxRes, formRes, brokenRes, missingObjRes, undefinedCheckRes] =
      await Promise.all([
        draftReading(join(root, "read-sound"), SOUND, 2),
        draftReading(join(root, "read-measured"), MEASURED, 2),
        draftReading(join(root, "read-lax"), lax, 2),
        draftReading(join(root, "read-form"), formOnly, 2),
        draftReading(join(root, "read-broken"), broken, 2),
        draftReading(join(root, "read-no-obj"), { ...MEASURED, evaluator: SOUND.evaluator }, 2),
        draftReading(
          join(root, "read-undef"),
          { ...SOUND, evaluator: SOUND.evaluator.replace("check-product", "check-other") },
          2,
        ),
      ]);
    expect(soundRes.faults).toEqual([]);
    expect(measuredRes.faults).toEqual([]);
    const gradedBase: Draft = {
      ...MEASURED,
      evaluator:
        'export const checks = { "check-product": (req) => Number(req.artifact.answer) === req.publicTask.publicInput.base * 6 };\nexport const objective = (req) => req.artifact.answer.length;\n',
      baseline: [{ task: 0, answer: { answer: "00012" } }],
    };
    expect((await draftReading(join(root, "read-baseline-ok"), gradedBase, 2)).faults).toEqual([]);
    const tiedBase = await draftReading(
      join(root, "read-baseline-tied"),
      { ...gradedBase, baseline: [{ task: 0, answer: { answer: "12" } }] },
      2,
    );
    expect(tiedBase.faults).toHaveLength(1);
    expect(tiedBase.faults[0]).toMatch(/^\[baseline:ex-001\]/u);
    const laxFaults = laxRes.faults;
    expect(laxFaults).toHaveLength(8);
    for (const [index, facts] of [
      ["ex-001", "check-product", "reject control", "pass"],
      ["check-product", "refused nothing"],
      ...["ex-001", "ex-002", "ex-003"].map((id) => [id, "Minimal schema-valid", "pass"]),
      ...["ex-001", "ex-002", "ex-003"].map((id) => [id, "passed every other example"]),
    ].entries()) {
      for (const fact of facts) expect(laxFaults[index]).toContain(fact);
    }
    expect(formRes.faults).toHaveLength(3);
    for (const fault of formRes.faults) expect(fault).toContain("passed every other example");
    const [syntaxFault, ...rest] = brokenRes.faults;
    expect(rest).toEqual([]);
    for (const fact of ["ex-00", "check-product", "did not load", "Unexpected ;"]) {
      expect(syntaxFault).toContain(fact);
    }
    expect(missingObjRes.faults.some((f) => f.includes("objective"))).toBe(true);
    expect(undefinedCheckRes.faults.some((f) => f.includes("check-product"))).toBe(true);
  });

  it("verifies deliverable files, archive entries and hidden-value sensitivity", async () => {
    // Plain deliverable file and archive member checks pass with files and fail without.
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
    const flatBook: Draft = {
      ...book,
      accept: SOUND.accept.map((c) => ({ ...c, files: [{ path: "book.xlsx", text: "<v>6</v>" }] })),
    };
    // Hidden values: unread fails, check-deciding passes silently, objective-only (a key throw
    // included) is noted.
    const unread = { ...SOUND, tasks: SOUND.tasks.map((t, seed) => ({ ...t, hidden: { seed } })) };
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
      ...MEASURED,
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
    // Partial cross-example pass emits a factual note without faulting.
    const partial: Draft = {
      ...SOUND,
      evaluator: `export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) || (req.publicTask.publicInput.base === 3 && req.artifact.answer === "12") };\n`,
    };
    const [reportOk, reportMiss, bookOk, bookFlat, unreadRes, decidedRead, noteRead, partialRead] =
      await Promise.all([
        draftReading(join(root, "read-report"), report, 2),
        draftReading(join(root, "read-report-miss"), { ...report, accept: SOUND.accept }, 2),
        draftReading(join(root, "read-book"), book, 2),
        draftReading(join(root, "read-book-flat"), flatBook, 2),
        draftReading(join(root, "read-unread"), unread, 2),
        draftReading(join(root, "read-hidden"), hiddenDecided, 2),
        draftReading(join(root, "hidden-note"), keyChecked, 2),
        draftReading(join(root, "partial-note"), partial, 2),
      ]);
    expect(reportOk.faults).toEqual([]);
    expect(reportMiss.faults.join("\n")).toContain("accept control");
    expect(bookOk.faults).toEqual([]);
    expect(bookFlat.faults.join("\n")).toContain("accept control");
    expect(unreadRes.faults).toEqual([
      expect.stringContaining("Swapping hidden values across examples left every accept control passing"),
    ]);
    expect(decidedRead.faults).toEqual([]);
    expect(decidedRead.read?.reading.notes).toEqual([]);
    expect(noteRead.faults).toEqual([]);
    expect(noteRead.read?.reading.notes).toEqual([
      expect.stringContaining("[probe-faulty:hidden-swap:objective]"),
    ]);
    expect(partialRead.faults).toEqual([]);
    expect(partialRead.read?.reading.notes).toEqual([]);
  });

  it("surfaces flat rubric notes cleanly without an answers.tsv excuse channel", async () => {
    const noted: Draft = {
      ...SOUND,
      objective: {
        quantity: "score",
        direction: "higher",
        scale: "unit",
        items: [
          { id: "accuracy", weight: 3 },
          { id: "constant-item", weight: 1 },
        ],
      },
      tasks: SOUND.tasks.map((task, index) => ({ ...task, hidden: { expected: (index + 2) * 6 } })),
      evaluator: [
        'export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) };',
        "export const scores = {",
        "  accuracy: (req) => (Number(req.artifact.answer) === req.hidden.expected ? 1 : 0.5),",
        '  "constant-item": () => 1,',
        "};",
      ].join("\n"),
    };
    const { faults, read: notedRead } = await draftReading(join(root, "noted-flat"), noted, 2);
    expect(faults).toEqual([]);
    expect(notedRead?.reading.notes.some((note) => note.startsWith("[flat:constant-item]"))).toBe(true);
  });

  it("dispatches declared host tools via host-tools.json manifest, keeps drafted checks author-decided, pins real binaries, and refuses missing/undeclared tools", async () => {
    const hostEngined: Draft = {
      ...MEASURED,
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
    // Host-forwarded tools in a drafted exam never bypass Rule 10 / `--hitl` admission.
    expect(authoredFaults(checks, new Set())).toHaveLength(2);
    expect(ok.read?.reading.notes).toEqual([]);
    const staged = stageExam(dir, hostEngined);
    // No shell wrappers are generated in `.toolchain/bin/`; provenance lives in `host-tools.json`.
    expect(existsSync(join(staged.bundle, TOOL_TREE_DIR, "bin", "bash"))).toBe(false);
    expect(existsSync(join(staged.bundle, TOOL_TREE_DIR, "bin", "python3"))).toBe(false);
    expect(
      parseJsonAs<{ origin: string; tools: string[] }>(
        readFileSync(join(staged.bundle, TOOL_TREE_DIR, HOST_TOOLS_FILE), "utf8"),
      ),
    ).toEqual({
      origin: "draft",
      tools: ["bash", "python3"],
    });
    const pinned = pinnedEngines({ checks: staged.checks, tools: join(staged.bundle, TOOL_TREE_DIR) });
    expect(pinned.map((e) => e.name)).toEqual(["bash", "python3"]);
    for (const engine of pinned) {
      expect(engine.path).not.toContain(TOOL_TREE_DIR);
      expect(engine.sha256).toBe(sha256OfFile(realpathSync(engine.path)));
    }

    // Even a non-shell host executable (`git`) stays `author` when forwarded via `host-tools.json`; a
    // binary installed in `.toolchain/bin/` pins its target's hash.
    const hostGit: Draft = {
      ...SOUND,
      checks: [{ id: "check-product", rule: "R1", assertion: "via host git", tools: ["git"] }],
      evaluator: [
        "export const checks = {",
        '  "check-product": async (req, runtime) => {',
        '    const got = await runtime.tools.run({ toolId: "git", args: ["hash-object", "--stdin"], stdin: String(req.artifact.answer) });',
        '    const want = await runtime.tools.run({ toolId: "git", args: ["hash-object", "--stdin"], stdin: String(req.publicTask.publicInput.base * 6) });',
        "    return got.exitCode === 0 && want.exitCode === 0 && got.stdout === want.stdout;",
        "  },",
        "};",
      ].join("\n"),
    };
    const extDir = join(root, "external-engine");
    const extOk = await draftReading(extDir, hostGit, 2);
    expect(extOk.faults).toEqual([]);
    expect(extOk.read?.reading.checks).toMatchObject([
      { id: "check-product", instrument: "host:git", missing: [] },
    ]);
    expect(authoredFaults(extOk.read?.reading.checks ?? [], new Set())).toHaveLength(1);

    // Updating the binary behind a pack-installed tool symlink changes its pinned sha256.
    const customTools = join(root, "custom-tools");
    const realBin = join(root, "real-engine.sh");
    mkdirSync(join(customTools, "bin"), { recursive: true });
    writeFileSync(realBin, "#!/bin/sh\necho v1\n");
    chmodSync(realBin, 0o755);
    symlinkSync(realBin, join(customTools, "bin", "git"));
    const extStaged = stageExam(extDir, hostGit);
    const before = pinnedEngines({ checks: extStaged.checks, tools: customTools }).find(
      (e) => e.name === "git",
    );
    writeFileSync(realBin, "#!/bin/sh\necho v2\n");
    const after = pinnedEngines({ checks: extStaged.checks, tools: customTools }).find(
      (e) => e.name === "git",
    );
    expect(before?.sha256).toBeDefined();
    expect(after?.sha256).not.toBe(before?.sha256);

    // Examiner-installed `.toolchain/` executables freeze into the offline verifier cell ahead of host
    // PATH, stay `author` under Rule 10 (`origin: "draft"`), refresh on retries, and run after `home`
    // is deleted.
    const home = realpathSync(mkdtempSync(join(tmpdir(), "ana-draft-toolchain-")));
    const customDir = join(root, "custom-toolchain");
    const binDir = join(home, TOOL_TREE_DIR, "bin");
    const libDir = join(home, TOOL_TREE_DIR, "lib");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(libDir, { recursive: true });
    writeFileSync(join(libDir, "factor.txt"), "5\n");
    symlinkSync("factor.txt", join(libDir, "factor-link.txt"));
    const engineBin = join(binDir, "scale-engine");
    writeFileSync(
      engineBin,
      [
        "#!/bin/sh",
        'dir="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)"',
        'factor="$(cat "$dir/lib/factor.txt")"',
        'read -r base ans; [ "$ans" = "$((base * factor))" ] && echo OK || echo BAD',
        "",
      ].join("\n"),
    );
    chmodSync(engineBin, 0o755);
    const customDraft: Draft = {
      ...SOUND,
      checks: [{ id: "check-product", rule: "R1", assertion: "via scale-engine", tools: ["scale-engine"] }],
      evaluator: [
        "export const checks = {",
        '  "check-product": async (req, rt) => {',
        '    const res = await rt.tools.run({ toolId: "scale-engine", stdin: `${req.publicTask.publicInput.base} ${req.artifact.answer}\\n` });',
        '    return res.exitCode === 0 && res.stdout.trim() === "OK";',
        "  },",
        "};",
      ].join("\n"),
    };
    expect((await draftReading(customDir, customDraft, 2, home)).faults.length).toBeGreaterThan(0);
    // Fixing `.toolchain/lib/factor.txt` in `home` refreshes the staged toolchain even on identical draft JSON.
    writeFileSync(join(libDir, "factor.txt"), "6\n");
    const customOk = await draftReading(customDir, customDraft, 2, home);
    expect(customOk.faults).toEqual([]);
    expect(customOk.read?.reading.checks.map(({ id, instrument }) => [id, instrument])).toEqual([
      ["check-product", "draft:scale-engine"],
    ]);
    const customFaults = authoredFaults(customOk.read?.reading.checks ?? [], new Set());
    expect(customFaults).toHaveLength(1);
    expect(customFaults[0]).toMatch(
      /check-product runs Examiner-staged scale-engine.*--admit check-product/u,
    );
    expect(authoredFaults(customOk.read?.reading.checks ?? [], new Set(["check-product"]))).toEqual([]);
    rmSync(home, { recursive: true, force: true });
    // After `home` is gone, the frozen staged bundle still runs offline and pins the installed executable directly.
    const frozen = stageExam(customDir, customDraft);
    expect(
      parseJsonAs<{ origin: string; tools: string[] }>(
        readFileSync(join(frozen.bundle, ".toolchain", HOST_TOOLS_FILE), "utf8"),
      ),
    ).toEqual({ origin: "draft", tools: [] });
    const customPinned = pinnedEngines({ checks: frozen.checks, tools: join(frozen.bundle, ".toolchain") });
    expect(customPinned).toHaveLength(1);
    expect(customPinned[0]?.name).toBe("scale-engine");
    expect(customPinned[0]?.external).toBe(false);
    expect(customPinned[0]?.sha256).toBe(sha256OfFile(customPinned[0]?.path ?? ""));
    expect((await draftReading(customDir, customDraft, 2)).faults).toEqual([]);

    // Hostile `.toolchain/` shapes: broken symlink, non-executable file, symlinked `.toolchain`, and script naming `home` all fail cleanly.
    const badHome = realpathSync(mkdtempSync(join(tmpdir(), "ana-draft-bad-toolchain-")));
    mkdirSync(join(badHome, TOOL_TREE_DIR, "bin"), { recursive: true });
    symlinkSync("/no/such/target", join(badHome, TOOL_TREE_DIR, "bin", "scale-engine"));
    expect(() => stageExam(join(root, "broken-link"), customDraft, badHome)).toThrow("broken symlink");
    rmSync(join(badHome, TOOL_TREE_DIR, "bin", "scale-engine"));
    const nonExec = join(badHome, TOOL_TREE_DIR, "bin", "scale-engine");
    writeFileSync(nonExec, "#!/bin/sh\necho OK\n");
    chmodSync(nonExec, 0o666);
    expect(() => stageExam(join(root, "non-exec"), customDraft, badHome)).toThrow("is not executable");
    rmSync(nonExec);
    const namedScript = join(badHome, TOOL_TREE_DIR, "bin", "scale-engine");
    writeFileSync(namedScript, `#!/bin/sh\ncat "${badHome}/x"\n`);
    chmodSync(namedScript, 0o755);
    expect(() => stageExam(join(root, "named-home"), customDraft, badHome)).toThrow("name your home");
    rmSync(namedScript);
    rmSync(join(badHome, TOOL_TREE_DIR, "bin"), { recursive: true });
    mkdirSync(join(badHome, TOOL_TREE_DIR, "real-bin"));
    symlinkSync("real-bin", join(badHome, TOOL_TREE_DIR, "bin"));
    expect(() => stageExam(join(root, "linked-bin"), customDraft, badHome)).toThrow(
      "bin in your drafting home must be a directory",
    );
    rmSync(join(badHome, TOOL_TREE_DIR), { recursive: true, force: true });
    symlinkSync(root, join(badHome, TOOL_TREE_DIR));
    expect(() => stageExam(join(root, "symlink-tree"), customDraft, badHome)).toThrow("must be a directory");
    rmSync(badHome, { recursive: true, force: true });

    // Drafted evaluators may import Node/Bun stdlib and read staged request.dir; failure details surface on accept faults.
    const fsDraft: Draft = {
      ...SOUND,
      evaluator: `import { readFileSync } from "node:fs";
import { join } from "node:path";
export const checks = {
  "check-product": (req) => {
    const input = JSON.parse(readFileSync(join(req.dir, "input.json"), "utf8"));
    const answer = JSON.parse(readFileSync(join(req.dir, "answer.json"), "utf8"));
    const expected = String(input.publicInput.base * 6);
    return answer.answer === expected ? true : { pass: false, detail: \`got \${answer.answer} != \${expected}\` };
  },
};
`,
    };
    expect((await draftReading(join(root, "fs-ok"), fsDraft, 2)).faults).toEqual([]);
    const badAccept: Draft = {
      ...fsDraft,
      accept: fsDraft.accept.map((row, idx) => (idx === 0 ? { ...row, answer: { answer: "999" } } : row)),
    };
    expect((await draftReading(join(root, "fs-detail"), badAccept, 2)).faults.join("\n")).toContain(
      "got 999 != 12",
    );

    // Undeclared tool invocation and missing host binary both fail cleanly.
    const undeclared = await draftReading(
      join(root, "undeclared"),
      {
        ...SOUND,
        evaluator: `export const checks = { "check-product": async (_req, rt) => (await rt.tools.run({ toolId: "sh", args: ["-c", "true"] })).exitCode === 0 };\n`,
      },
      2,
    );
    expect(undeclared.faults.join("\n")).toContain("which it does not declare");
    const missing = await draftReading(join(root, "missing"), withTools(["no-such-engine-xyz"]), 2);
    expect(missing.faults.join("\n")).toContain(
      "no-such-engine-xyz, which is not on the verifier's tool path",
    );
  });
});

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

describe.concurrent("campaign draft lifecycle", () => {
  it("ends the campaign after three failed drafts across two sessions", async () => {
    for (const missingArgs of [
      [],
      ["--name", `${STEM}-m`],
      ["--name", `${STEM}-m`, "--session", "d-1"],
      ["--session", "d-1", "--examiner", SOLVER],
    ]) {
      await expect(draftCommand(missingArgs)).rejects.toThrow("name --name, --session and --examiner");
    }
    const unprompted = `${STEM}-no-prompt`;
    campaigns.push(unprompted);
    mkdirSync(dirname(campaignLog(unprompted)), { recursive: true });
    append(campaignLog(unprompted), "campaign.opened", { solver: { model: SOLVER, effort: "high" } });
    await expect(
      draftCommand(["--name", unprompted, "--session", "d-1", "--examiner", SOLVER], putting(SOUND)),
    ).rejects.toThrow("did not open from a prompt");

    const scriptedWithRev = `${STEM}-scripted-rev`;
    const seenLimits: number[] = [];
    await draftCommand(
      [
        ...opened(scriptedWithRev, false, { model: SOLVER, effort: "medium" }),
        "--session",
        "d-1",
        "--minutes",
        "2",
      ],
      (request) => {
        seenLimits.push(request.limits.wallSeconds);
        return putting(SOUND)(request);
      },
    );
    expect(seenLimits).toEqual([120]);
    const scriptedEvents = read(campaignLog(scriptedWithRev));
    expect(draftOf(scriptedEvents)).toEqual(SOUND);
    expect(scriptedEvents.filter(({ kind }) => kind === "referee.draft")).toHaveLength(0);
    expect(scriptedEvents.filter(({ kind }) => kind === "contract.frozen")).toHaveLength(1);

    const name = `${STEM}-spent`;
    const flags = opened(name);
    const wrong: Draft = {
      ...SOUND,
      reject: [{ task: 0, answer: { answer: "12" }, check: "check-product" }],
    };
    await draftCommand([...flags, "--session", "d-1"], putting(wrong, wrong, wrong, wrong));
    expect(nextAction(read(campaignLog(name)), PROMPTED)).toMatchObject({ move: "draft" });
    await draftCommand([...flags, "--session", "d-2"], putting(wrong, wrong));
    expect(nextAction(read(campaignLog(name)), PROMPTED)).toMatchObject({ move: "draft" });
    await draftCommand([...flags, "--session", "d-3"], putting(wrong));
    const events = read(campaignLog(name));
    expect(draftOf(events)).toBeNull();
    const decided = nextAction(events, PROMPTED);
    expect(decided).toMatchObject({ move: "end", ending: "exam" });
    expect(decided.why).toContain("7 drafts across 3 sessions failed validation");
  });

  it("freezes unattended drafts matching openCampaign and holds --hitl drafts for operator admission", async () => {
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
  });

  it("lets no draft with one checker fault stand", async () => {
    const name = `${STEM}-one-fault`;
    await draftCommand(
      [...opened(name), "--session", "d-1", "--tries", "1"],
      putting(withTools(["no-such-engine-xyz"])),
      referee(() => ({ verdict: "sound", findings: [], summary: "should not run", probes: [] })),
    );
    const said = read(campaignLog(name)).flatMap(({ kind, data }) =>
      kind === "draft.call" ? [data.text] : [],
    );
    expect(said[0]).toContain("1 fault:\n- ");
    expect(said[0]).toContain("no-such-engine-xyz, which is not on the verifier's tool path");
    expect(draftOf(read(campaignLog(name)))).toBeNull();
  });

  it("freezes no exam whose audit ended on an error: ends on a refusal no retry clears, redrafts after a usage limit", async () => {
    const audited = (name: string, error: string) =>
      draftCommand(
        [...opened(name, false, { model: SOLVER, effort: "medium" }), "--session", "d-1"],
        putting(SOUND),
        referee(() => ({ verdict: "skipped", findings: [], summary: error, probes: [], error })),
      );
    const [refused, limited] = [`${STEM}-audit-refused`, `${STEM}-audit-limited`];
    await Promise.all([
      audited(refused, "Codex error: The model is not supported when using Codex with a ChatGPT account"),
      expect(audited(limited, "Codex error: The usage limit has been reached")).rejects.toThrow(
        "usage limit",
      ),
    ]);
    for (const [name, next] of [
      [refused, { move: "end", ending: "exam" }],
      [limited, { move: "draft" }],
    ] as const) {
      const events = read(campaignLog(name));
      expect(events.filter(({ kind }) => kind === "contract.frozen")).toHaveLength(0);
      expect(nextAction(events, PROMPTED)).toMatchObject(next);
    }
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
    expect(examinerCalled).toBe(false);
    expect(recovered).toMatchObject({ ended: "stands", puts: 0 });
    expect(read(campaignLog(limited)).some(({ kind }) => kind === "contract.frozen")).toBe(true);

    const defective = `${STEM}-audit-recover-defects`;
    await expect(audited(defective, "Codex error: The usage limit has been reached")).rejects.toThrow(
      "usage limit",
    );
    const defectiveLog = campaignLog(defective);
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
          : {
              verdict: "skipped",
              findings: [],
              summary: "model is not supported",
              probes: [],
              error: "Codex error: The model is not supported when using Codex with a ChatGPT account",
            };
      }),
    );
    expect(seenSessions).toEqual(["d-1", "d-2"]);
    expect(nextAction(read(defectiveLog), PROMPTED)).toMatchObject({ move: "end", ending: "exam" });
    const silentDrop = `${STEM}-audit-recover-defects-silent`;
    await expect(audited(silentDrop, "Codex error: The usage limit has been reached")).rejects.toThrow(
      "usage limit",
    );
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
    await expect(audited(capped, "Codex error: The usage limit has been reached")).rejects.toThrow(
      "usage limit",
    );
    for (let retry = 2; retry <= 4; retry += 1) {
      await expect(
        draftCommand(
          [...opened(capped, false, { model: SOLVER, effort: "medium" }), "--session", `d-${String(retry)}`],
          putting(SOUND),
          referee(() => ({
            verdict: "skipped",
            findings: [],
            summary: "Codex error: The usage limit has been reached",
            probes: [],
            error: "Codex error: The usage limit has been reached",
          })),
        ),
      ).rejects.toThrow("usage limit");
    }
    expect(nextAction(read(campaignLog(capped)), PROMPTED)).toMatchObject({ move: "end", ending: "exam" });
  });

  it("audits every replay-clean draft using reviewer.effort, stops on sound/skipped, and skips when no reviewer is configured", async () => {
    const defectName = `${STEM}-audit-defect`;
    const seenPasses: {
      effort: string;
      pass: number | undefined;
      prior: readonly string[] | undefined;
    }[] = [];
    const noReviewer = `${STEM}-audit-none`;
    let skippedCalls = 0;
    const replayName = `${STEM}-audit-replay`;
    const holeOne: Draft = {
      ...SOUND,
      evaluator: `export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) || req.artifact.answer === "hole1" || req.artifact.answer === "hole2" };\n`,
    };
    const holeTwo: Draft = {
      ...SOUND,
      evaluator: `export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) || req.artifact.answer === "hole2" };\n`,
    };
    const probeRow = (value: string) => ({
      id: 1,
      task: "ex-001",
      changes: [{ path: "$.answer", value: JSON.stringify(value) }],
      texts: [],
      original: { kind: "pass" as const },
      changed: { kind: "pass" as const },
      moved: [],
    });
    const replayCalls: {
      pass: number | undefined;
      verifiedFixed: readonly string[] | undefined;
      prior: readonly string[] | undefined;
    }[] = [];
    const [replayed] = await Promise.all([
      draftCommand(
        [...opened(replayName, false, { model: SOLVER, effort: "low" }), "--session", "d-1", "--tries", "3"],
        // Three puts: audit 1 flags hole1, its repeat is blocked by free probe replay, and SOUND
        // modifies check-product to fix hole1, triggering targeted Pass 2 verification before freeze.
        putting(holeOne, holeOne, SOUND),
        referee((target) => {
          replayCalls.push({
            pass: target.pass,
            verifiedFixed: target.verifiedFixed,
            prior: target.priorFindings,
          });
          if (target.pass === 2) return SOUND_AUDIT;
          return {
            verdict: "defects",
            findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "hole1 passed" }],
            summary: "hole1 vacuous",
            probes: [probeRow("hole1")],
          };
        }),
      ),
      draftCommand(
        [
          ...opened(defectName, false, { model: SOLVER, effort: "low" }),
          "--session",
          "d-1",
          "--examiner-effort",
          "high",
        ],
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
        const name = `${STEM}-audit-sound`;
        let calls = 0;
        await draftCommand(
          [...opened(name, false, { model: SOLVER, effort: "medium" }), "--session", "d-1"],
          putting(SOUND),
          referee(() => {
            calls += 1;
            return SOUND_AUDIT;
          }),
        );
        expect(calls).toBe(1);
        expect(draftOf(read(campaignLog(name)))).toEqual(SOUND);
        const codex = "openai-codex/gpt-6.1-sol";
        const recorded = { model: SOLVER, effort: "medium" };
        const readers: string[] = [];
        const rows: [typeof recorded | undefined, string, string][] = [
          [recorded, "--reviewer", codex],
          [recorded, "--reviewer-effort", "low"],
          [undefined, "--reviewer", codex],
        ];
        for (const [index, [opening, ...flags]] of rows.entries()) {
          await draftCommand(
            [
              ...opened(`${STEM}-audit-flagged-${String(index)}`, false, opening),
              "--session",
              "d-1",
              ...flags,
            ],
            putting(SOUND),
            referee((_, reader) => {
              readers.push(`${reader.model.provider}/${reader.model.id}@${reader.effort}`);
              return SOUND_AUDIT;
            }),
          );
        }
        expect(readers).toEqual([`${codex}@medium`, `${SOLVER}@low`, `${codex}@high`]);
      })(),
      (async () => {
        const name = `${STEM}-audit-skipped-no-error`;
        let calls = 0;
        await draftCommand(
          [...opened(name, false, { model: SOLVER, effort: "medium" }), "--session", "d-1", "--tries", "2"],
          putting(SOUND, SOUND),
          async () => {
            calls += 1;
            return calls === 1
              ? { verdict: "skipped", findings: [], summary: "draft audit recorded no verdict", probes: [] }
              : SOUND_AUDIT;
          },
        );
        expect(calls).toBe(2);
        expect(draftOf(read(campaignLog(name)))).toEqual(SOUND);
        const onlySkipped = `${STEM}-audit-skipped-only`;
        await draftCommand(
          [
            ...opened(onlySkipped, false, { model: SOLVER, effort: "medium" }),
            "--session",
            "d-1",
            "--tries",
            "1",
          ],
          putting(SOUND),
          async () => ({
            verdict: "skipped",
            findings: [],
            summary: "draft audit recorded no verdict",
            probes: [],
          }),
        );
        expect(draftOf(read(campaignLog(onlySkipped)))).toBeNull();
      })(),
      draftCommand([...opened(noReviewer), "--session", "d-1"], putting(SOUND), async () => {
        skippedCalls += 1;
        return { verdict: "sound", findings: [], summary: "unused", probes: [] };
      }),
    ]);
    expect(seenPasses).toHaveLength(3);
    expect(seenPasses[0]).toEqual({ effort: "low", pass: 1, prior: [] });
    expect(seenPasses[1]?.effort).toBe("low");
    expect(seenPasses[1]?.pass).toBe(2);
    expect(seenPasses[1]?.prior?.[0]).toContain("vacuous-pass on ex-001");
    expect(seenPasses[1]?.prior?.[0]).toContain("replay skipped:");
    expect(seenPasses.map(({ pass }) => pass)).toEqual([1, 2, 3]);
    const defectCalls = read(campaignLog(defectName))
      .filter(({ kind }) => kind === "draft.call")
      .map(({ data }) => (isString(data.text) ? data.text : ""));
    expect(defectCalls[0]).toContain("2 targeted audit passes left in this session");
    expect(defectCalls[1]).toContain("1 targeted audit pass left in this session");
    expect(defectCalls[2]).toContain("Final draft audit pass used in this session");
    expect(defectCalls[3]).toContain("draft audit limit reached in this session");
    expect(draftOf(read(campaignLog(defectName)))).toBeNull();
    expect(skippedCalls).toBe(0);
    expect(replayed).toMatchObject({ ended: "stands", puts: 3 });
    expect(replayCalls).toHaveLength(2);
    expect(replayCalls[0]).toEqual({ pass: 1, verifiedFixed: [], prior: [] });
    expect(replayCalls[1]?.pass).toBe(2);
    expect(replayCalls[1]?.verifiedFixed?.length).toBe(1);
    expect(replayCalls[1]?.prior).toEqual([]);
    expect(draftOf(read(campaignLog(replayName)))).toEqual(SOUND);

    const addedCheckName = `${STEM}-audit-new-check`;
    const addedCheckPasses: number[] = [];
    const withExtraCheck: Draft = {
      ...SOUND,
      checks: [...SOUND.checks, { id: "check-nonempty", rule: "R1", assertion: "answer is non-empty" }],
      evaluator:
        'export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6), "check-nonempty": (req) => String(req.artifact.answer ?? "").length > 0 };',
      reject: [...SOUND.reject, { task: 0, answer: { answer: "" }, check: "check-nonempty" }],
    };
    await draftCommand(
      [
        ...opened(addedCheckName, false, { model: SOLVER, effort: "low" }),
        "--session",
        "d-1",
        "--tries",
        "3",
      ],
      putting(holeOne, withExtraCheck),
      referee((target) => {
        addedCheckPasses.push(target.pass ?? 0);
        if (target.pass === 2) return SOUND_AUDIT;
        return {
          verdict: "defects",
          findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "hole1 passed" }],
          summary: "hole1 vacuous",
          probes: [probeRow("hole1")],
        };
      }),
    );
    expect(addedCheckPasses).toEqual([1, 2]);
    expect(draftOf(read(campaignLog(addedCheckName)))).toEqual(withExtraCheck);

    const restartName = `${STEM}-audit-restart`;
    let restartAudits = 0;
    const restartLog = campaignLog(restartName);
    const restartArgs = opened(restartName, false, { model: SOLVER, effort: "low" });
    append(restartLog, "referee.draft", {
      session: "d-1",
      pass: 1,
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "hole1 passed" }],
      summary: "hole1",
      probeRows: [probeRow("hole1")],
    });
    append(restartLog, "referee.draft", {
      session: "d-1",
      pass: 2,
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "hole2 passed" }],
      summary: "hole2",
      probeRows: [probeRow("hole2")],
    });
    await draftCommand(
      [...restartArgs, "--session", "d-2", "--tries", "2"],
      putting(holeTwo, SOUND),
      referee(() => {
        restartAudits += 1;
        return SOUND_AUDIT;
      }),
    );
    expect(restartAudits).toBe(0);
    expect(draftOf(read(restartLog))).toEqual(SOUND);
    const restartCalls = read(restartLog).filter(({ kind }) => kind === "draft.call");
    expect(
      restartCalls.some(
        ({ data }) => isString(data.text) && data.text.includes("prior probe still reproduces"),
      ),
    ).toBe(true);

    const unverifiedRestart = `${STEM}-audit-restart-unverified`;
    const unverifiedLog = campaignLog(unverifiedRestart);
    const unverifiedArgs = opened(unverifiedRestart, false, { model: SOLVER, effort: "low" });
    for (const pass of [1, 2, 3]) {
      append(unverifiedLog, "referee.draft", {
        session: "d-1",
        pass,
        verdict: "defects",
        findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 99, reason: "missing probe row" }],
        summary: "unreplayable",
        probeRows: [],
      });
    }
    const unverifiedSeen: (readonly string[] | undefined)[] = [];
    await draftCommand(
      [...unverifiedArgs, "--session", "d-2", "--tries", "1"],
      putting(SOUND),
      referee((target) => {
        unverifiedSeen.push(target.priorFindings);
        return SOUND_AUDIT;
      }),
    );
    expect(
      unverifiedSeen.map((prior) => prior?.filter((f) => f.includes("missing probe row")).length),
    ).toEqual([3]);
    expect(draftOf(read(unverifiedLog))).toEqual(SOUND);

    const rewriteName = `${STEM}-audit-unverified-pass`;
    const rewriteLog = campaignLog(rewriteName);
    const rewriteArgs = opened(rewriteName, false, { model: SOLVER, effort: "low" });
    const rewrittenDraft: Draft = {
      ...SOUND,
      evaluator: `export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) && (req.files ?? []).some((f) => f.path === "report.md" && f.text?.includes("value 1.96")) };\n`,
      accept: SOUND.accept.map((entry) => ({
        ...entry,
        files: [{ path: "report.md", text: "Diagnostics: z=1.96 (value 1.96).\n" }],
      })),
    };
    for (const pass of [1, 2]) {
      append(rewriteLog, "referee.draft", {
        session: "d-1",
        pass,
        verdict: "defects",
        findings:
          pass === 1
            ? [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "old keyword search" }]
            : [],
        summary: "keyword check",
        probeRows: [
          {
            id: 1,
            task: "ex-001",
            changes: [
              {
                path: "file:report.md",
                value: null,
                edit: { find: "old stub phrase", replace: "not performed" },
              },
            ],
            texts: [],
            original: { kind: "pass" },
            changed: { kind: "pass" },
            moved: [],
          },
        ],
      });
    }
    const verifySeen: { pass: number | undefined; prior: readonly string[] | undefined }[] = [];
    await draftCommand(
      [...rewriteArgs, "--session", "d-2", "--tries", "1"],
      putting(rewrittenDraft),
      async (_reader, target) => {
        verifySeen.push({ pass: target.pass, prior: target.priorFindings });
        return { verdict: "sound", findings: [], summary: "verified rewrite", probes: [] };
      },
    );
    expect(verifySeen).toHaveLength(1);
    expect(verifySeen[0]?.pass).toBe(3);
    expect(verifySeen[0]?.prior?.[0]).toContain("replay failed:");
    expect(draftOf(read(rewriteLog))).toEqual(rewrittenDraft);

    const deletedName = `${STEM}-audit-deleted-example`;
    const fourExamples: Draft = {
      ...holeOne,
      tasks: [...holeOne.tasks, { family: "product", publicInput: { base: 5 }, hidden: null }],
      accept: [...holeOne.accept, { task: 3, answer: { answer: "30" } }],
    };
    const probeFour = {
      ...probeRow("hole1"),
      task: "ex-004",
      taskDigest: taskContentDigest({
        taskId: "ex-004",
        family: "product",
        publicInput: { base: 5 },
        hidden: null,
      }),
    };
    const reorderedFour: Draft = {
      ...holeOne,
      tasks: [{ family: "product", publicInput: { base: 5 }, hidden: null }, ...holeOne.tasks.slice(0, 2)],
      accept: [
        { task: 0, answer: { answer: "30" } },
        ...holeOne.accept.slice(0, 2).map((c, idx) => ({ ...c, task: idx + 1 })),
      ],
    };
    let deletedAuditCalls = 0;
    const deletedRun = await draftCommand(
      [...opened(deletedName, false, { model: SOLVER, effort: "low" }), "--session", "d-1", "--tries", "4"],
      putting(fourExamples, reorderedFour, holeOne, SOUND),
      referee(() => {
        deletedAuditCalls += 1;
        return {
          verdict: "defects",
          findings: [{ kind: "vacuous-pass", task: "ex-004", probe: 1, reason: "hole1 passed on ex-004" }],
          summary: "vacuous on ex-004",
          probes: [probeFour],
        };
      }),
    );
    expect(deletedRun).toMatchObject({ ended: "finished", puts: 4 });
    expect(deletedAuditCalls).toBe(1);
    expect(draftOf(read(campaignLog(deletedName)))).toBeNull();
    const deletedLog = read(campaignLog(deletedName));
    expect(
      deletedLog.some(
        ({ kind, data }) =>
          kind === "draft.call" && isString(data.text) && data.text.includes("prior probe still reproduces"),
      ),
    ).toBe(true);
    expect(
      deletedLog.some(
        ({ kind, data }) =>
          kind === "draft.call" &&
          isString(data.text) &&
          data.text.includes("example task ex-004 is missing"),
      ),
    ).toBe(true);

    const [firstTask, ...restTasks] = SOUND.tasks;
    if (firstTask === undefined) throw new Error("missing first example task");
    const canonicalClone = {
      ...firstTask,
      publicInput: { a: 1, nested: { y: 2, x: 1 } },
      hidden: { secret: 1 },
    };
    const reorderedClone = {
      ...firstTask,
      publicInput: { nested: { x: 1, y: 2 }, a: 1 },
      hidden: { secret: 2 },
    };
    expect(
      draftFaults({
        ...SOUND,
        tasks: [canonicalClone, reorderedClone, ...restTasks.slice(1)],
      }).some((fault) => fault.includes("repeats example 0's public input")),
    ).toBe(true);
    expect(draftFaults(SOUND).some((fault) => fault.includes("repeats example"))).toBe(false);

    const supersededName = `${STEM}-audit-superseded-digest`;
    const supersededLog = campaignLog(supersededName);
    const supersededArgs = opened(supersededName, false, { model: SOLVER, effort: "low" });
    const revisedFirst = { ...firstTask, publicInput: { base: 9 } };
    const revisedTasks = [revisedFirst, ...restTasks];
    const revisedAccept = SOUND.accept.map((entry) =>
      entry.task === 0 ? { ...entry, answer: { answer: "54" } } : entry,
    );
    const revisedSound: Draft = { ...SOUND, tasks: revisedTasks, accept: revisedAccept };
    const revisedHoleTwo: Draft = { ...holeTwo, tasks: revisedTasks, accept: revisedAccept };
    const oldEx1Digest = taskContentDigest({
      taskId: "ex-001",
      family: firstTask.family,
      publicInput: firstTask.publicInput,
      hidden: firstTask.hidden,
    });
    const newEx1Digest = taskContentDigest({
      taskId: "ex-001",
      family: revisedFirst.family,
      publicInput: revisedFirst.publicInput,
      hidden: revisedFirst.hidden,
    });
    append(supersededLog, "referee.draft", {
      session: "d-1",
      pass: 1,
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "stale pass 1" }],
      summary: "pass 1",
      probeRows: [{ ...probeRow("hole1"), taskDigest: oldEx1Digest }],
      auditedChecks: ["check-product"],
    });
    append(supersededLog, "referee.draft", {
      session: "d-1",
      pass: 2,
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "pass 2" }],
      summary: "pass 2",
      probeRows: [{ ...probeRow("hole1"), taskDigest: newEx1Digest }],
      auditedChecks: ["check-product"],
    });
    append(supersededLog, "referee.draft", {
      session: "d-1",
      pass: 3,
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "pass 3" }],
      summary: "pass 3",
      probeRows: [{ ...probeRow("hole2"), taskDigest: newEx1Digest }],
      auditedChecks: ["check-product"],
    });
    append(supersededLog, "referee.draft", {
      session: "d-1",
      pass: 4,
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "pass 4" }],
      summary: "pass 4",
      probeRows: [{ ...probeRow("hole2"), taskDigest: newEx1Digest }],
      auditedChecks: ["check-product"],
    });
    let supersededCalls = 0;
    await draftCommand(
      [...supersededArgs, "--session", "d-1", "--tries", "3"],
      putting(SOUND, revisedHoleTwo, revisedSound),
      referee(() => {
        supersededCalls += 1;
        return SOUND_AUDIT;
      }),
    );
    expect(supersededCalls).toBe(0);
    expect(draftOf(read(supersededLog))).toEqual(revisedSound);
    const supersededTexts = read(supersededLog)
      .filter(({ kind }) => kind === "draft.call")
      .map(({ data }) => (isString(data.text) ? data.text : ""));
    expect(supersededTexts[0]).toContain("example task ex-001 changed in this revision");
    expect(supersededTexts[0]).toContain("draft audit limit reached in this session");
    expect(supersededTexts[1]).toContain("prior probe still reproduces");
  });

  it("blocks draft-audit bypasses when a later pass did not probe the changed task or slots were swapped", async () => {
    const probeRow = (value: string) => ({
      id: 1,
      task: "ex-001",
      changes: [{ path: "$.answer", value: JSON.stringify(value) }],
      texts: [],
      original: { kind: "pass" as const },
      changed: { kind: "pass" as const },
      moved: [],
    });
    const [firstTask, ex2Task, ...tailTasks] = SOUND.tasks;
    if (firstTask === undefined || ex2Task === undefined) throw new Error("missing example tasks");
    const revisedFirst = { ...firstTask, publicInput: { base: 9 } };
    const revisedAccept = SOUND.accept.map((entry) =>
      entry.task === 0 ? { ...entry, answer: { answer: "54" } } : entry,
    );
    const revisedSound: Draft = {
      ...SOUND,
      tasks: [revisedFirst, ex2Task, ...tailTasks],
      accept: revisedAccept,
    };
    const oldEx1Digest = taskContentDigest({
      taskId: "ex-001",
      family: firstTask.family,
      publicInput: firstTask.publicInput,
      hidden: firstTask.hidden,
    });
    const ex2Digest = taskContentDigest({
      taskId: "ex-002",
      family: ex2Task.family,
      publicInput: ex2Task.publicInput,
      hidden: ex2Task.hidden,
    });

    const unprobedName = `${STEM}-audit-unprobed-bypass`;
    const unprobedLog = campaignLog(unprobedName);
    const unprobedArgs = opened(unprobedName, false, { model: SOLVER, effort: "low" });
    append(unprobedLog, "referee.draft", {
      session: "d-1",
      pass: 1,
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "pass 1 defect" }],
      summary: "pass 1",
      probeRows: [{ ...probeRow("hole1"), taskDigest: oldEx1Digest }],
      auditedChecks: ["check-product"],
    });
    append(unprobedLog, "referee.draft", {
      session: "d-1",
      pass: 2,
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "ex-002", probe: 1, reason: "pass 2 defect" }],
      summary: "pass 2",
      probeRows: [{ ...probeRow("hole2"), task: "ex-002", taskDigest: ex2Digest }],
      auditedChecks: ["check-product"],
    });
    const unprobedPrior: (readonly string[] | undefined)[] = [];
    await draftCommand(
      [...unprobedArgs, "--session", "d-2", "--tries", "1"],
      putting(revisedSound),
      referee((target) => {
        unprobedPrior.push(target.priorFindings);
        return SOUND_AUDIT;
      }),
    );
    expect(unprobedPrior).toHaveLength(1);
    expect(unprobedPrior[0]?.[0]).toContain("example task ex-001 changed in this revision");

    const swapName = `${STEM}-audit-slot-swap-bypass`;
    const swapLog = campaignLog(swapName);
    const swapArgs = opened(swapName, false, { model: SOLVER, effort: "low" });
    append(swapLog, "referee.draft", {
      session: "d-1",
      pass: 1,
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "pass 1 defect" }],
      summary: "pass 1",
      probeRows: [{ ...probeRow("hole1"), taskDigest: oldEx1Digest }],
      auditedChecks: ["check-product"],
    });
    append(swapLog, "referee.draft", {
      session: "d-1",
      pass: 2,
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "ex-002", probe: 1, reason: "pass 2 defect" }],
      summary: "pass 2",
      probeRows: [{ ...probeRow("hole2"), task: "ex-002", taskDigest: ex2Digest }],
      auditedChecks: ["check-product"],
    });
    const swappedAccept = SOUND.accept.map((entry) =>
      entry.task === 0 ? { ...entry, task: 1 } : entry.task === 1 ? { ...entry, task: 0 } : entry,
    );
    const swappedSound: Draft = {
      ...SOUND,
      tasks: [ex2Task, revisedFirst, ...tailTasks],
      accept: swappedAccept.map((entry) =>
        entry.task === 1 ? { ...entry, answer: { answer: "54" } } : entry,
      ),
    };
    const swapPrior: (readonly string[] | undefined)[] = [];
    await draftCommand(
      [...swapArgs, "--session", "d-2", "--tries", "1"],
      putting(swappedSound),
      referee((target) => {
        swapPrior.push(target.priorFindings);
        return SOUND_AUDIT;
      }),
    );
    expect(swapPrior).toHaveLength(1);
    expect(swapPrior[0]?.[0]).toContain("example task ex-001 changed in this revision");

    const thirdFirst = { ...firstTask, publicInput: { base: 11 } };
    const thirdSound: Draft = {
      ...SOUND,
      tasks: [thirdFirst, ex2Task, ...tailTasks],
      accept: SOUND.accept.map((entry) =>
        entry.task === 0 ? { ...entry, answer: { answer: "66" } } : entry,
      ),
    };
    const rev2Digest = taskContentDigest({
      taskId: "ex-001",
      family: revisedFirst.family,
      publicInput: revisedFirst.publicInput,
      hidden: revisedFirst.hidden,
    });
    const chainName = `${STEM}-audit-three-revisions`;
    const chainLog = campaignLog(chainName);
    const chainArgs = opened(chainName, false, { model: SOLVER, effort: "low" });
    append(chainLog, "referee.draft", {
      session: "d-1",
      pass: 1,
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "stale pass 1 hole" }],
      summary: "pass 1",
      probeRows: [{ ...probeRow("hole1"), taskDigest: oldEx1Digest }],
      auditedChecks: ["check-product"],
    });
    append(chainLog, "referee.draft", {
      session: "d-1",
      pass: 2,
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "active pass 2 hole" }],
      summary: "pass 2",
      probeRows: [{ ...probeRow("hole2"), taskDigest: rev2Digest }],
      auditedChecks: ["check-product"],
    });
    const chainPrior: (readonly string[] | undefined)[] = [];
    await draftCommand(
      [...chainArgs, "--session", "d-1", "--tries", "2"],
      putting(thirdSound),
      referee((target) => {
        chainPrior.push(target.priorFindings);
        return SOUND_AUDIT;
      }),
    );
    expect(chainPrior).toHaveLength(1);
    expect(chainPrior[0]).toEqual([expect.stringContaining("active pass 2 hole")]);
    expect(draftOf(read(chainLog))).toEqual(thirdSound);

    const sneakName = `${STEM}-audit-clean-then-sneak`;
    const sneakLog = campaignLog(sneakName);
    const sneakArgs = opened(sneakName, false, { model: SOLVER, effort: "low" });
    append(sneakLog, "referee.draft", {
      session: "d-1",
      pass: 1,
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "pass 1 ex1 hole" }],
      summary: "pass 1",
      probeRows: [{ ...probeRow("hole1"), taskDigest: oldEx1Digest }],
      auditedChecks: ["check-product"],
    });
    append(sneakLog, "referee.draft", {
      session: "d-1",
      pass: 2,
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "ex-002", probe: 2, reason: "pass 2 ex2 only" }],
      summary: "pass 2",
      probeRows: [
        { ...probeRow("hole1"), id: 1, task: "ex-001", taskDigest: rev2Digest },
        { ...probeRow("hole2"), id: 2, task: "ex-002", taskDigest: ex2Digest },
      ],
      auditedChecks: ["check-product"],
    });
    const sneakPrior: (readonly string[] | undefined)[] = [];
    await draftCommand(
      [...sneakArgs, "--session", "d-1", "--tries", "2"],
      putting(thirdSound),
      referee((target) => {
        sneakPrior.push(target.priorFindings);
        return SOUND_AUDIT;
      }),
    );
    expect(sneakPrior).toHaveLength(1);
    expect(sneakPrior[0]?.some((line) => line.includes("pass 1 ex1 hole"))).toBe(true);
  });

  it("validates, stages, and reads weighted rubric objectives with scores export and single-owner rubric faults", async () => {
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
      ...SILENT,
      objective: rubricObjective,
      tasks: SOUND.tasks.map((t, i) => ({ ...t, hidden: { expected: (i + 2) * 6 } })),
      evaluator: [
        'export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) };',
        "export const scores = {",
        "  accuracy: (req) => (Number(req.artifact.answer) === req.hidden.expected ? 1 : 0.5),",
        '  "constant-item": () => 1,',
        "};",
      ].join("\n"),
    };
    expect(draftFaults(rubricDraft)).toEqual([]);
    expect(draftFaults({ ...rubricDraft, evaluator: SOUND.evaluator })[0]).toContain("export `scores`");
    expect(
      draftFaults({
        ...rubricDraft,
        evaluator: `${rubricDraft.evaluator}\nexport const objective = () => 1;`,
      })[0],
    ).toContain("rather than an `objective` export");
    expect(
      draftFaults({
        ...rubricDraft,
        objective: { ...rubricObjective, direction: "lower" },
      })[0],
    ).toContain('direction "higher"');
    expect(
      draftFaults({
        ...rubricDraft,
        objective: {
          quantity: rubricObjective.quantity,
          direction: "higher",
          items: rubricObjective.items,
        },
      })[0],
    ).toContain('scale "unit"');
    expect(
      draftFaults({
        ...rubricDraft,
        objective: { ...rubricObjective, items: [{ id: "constructor", weight: 1 }] },
      })[0],
    ).toContain("invalid item constructor");
    const mixedDraft: Draft = {
      ...rubricDraft,
      objective: {
        ...rubricObjective,
        items: [
          ...rubricObjective.items,
          { id: "clarity", weight: 1, kind: "judge", criterion: "The rationale explains each step plainly." },
        ],
      },
    };
    expect(draftFaults(mixedDraft)).toEqual([]);
    expect(draftFaults(mixedDraft, "code-only")[0]).toContain("first-party judging reviewer");
    const judgedDraft: Draft = {
      ...SILENT,
      objective: {
        ...rubricObjective,
        items: [
          { id: "clarity", weight: 1, kind: "judge", criterion: "The rationale explains each step plainly." },
        ],
      },
      evaluator:
        'export const checks = { "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6) };',
    };
    expect(draftFaults(judgedDraft)).toEqual([]);
    expect(draftFaults(judgedDraft, "code-only")[0]).toContain("first-party judging reviewer");
    const sameFamilyLog = join(root, "same-family-judge", "log.jsonl");
    mkdirSync(dirname(sameFamilyLog), { recursive: true });
    let readings = 0;
    const codeDesk = drafting(
      {
        id: "d-1",
        log: sameFamilyLog,
        prompt: "A fixture.",
        budget: { modelTurns: 10, minutes: 5, solves: 2 },
        lane: "code-only",
        limits: { wallSeconds: 60, turns: 10, puts: 2 },
        reading: async () => {
          readings += 1;
          return { faults: [], notes: [] };
        },
      },
      async (action) => await action(),
    );
    expect(codeDesk.system).toContain("no judging reviewer");
    expect(codeDesk.system).not.toContain("pairwise judging");
    expect(() => invoke(toolOf(codeDesk, "draft_exam"), "call-judge", draftArgs(judgedDraft))).toThrow(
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
    expect(codeDesk.counted()).toEqual({ tries: 0, stands: false });

    const staged = stageExam(join(root, "rubric-stage"), rubricDraft);
    const { brief } = readPack(staged.bundle);
    expect(brief.objective).toEqual(rubricObjective);
    const readRes = await draftReading(join(root, "rubric-read"), rubricDraft, 2);
    expect(readRes.faults).toEqual([]);
    expect(
      readRes.read?.reading.notes.some((n) => n.includes("Code rubric item constant-item varied by < 1%")),
    ).toBe(true);
  });

  it("isolates historical calibrate solves from practice, billing, ungated pools, and Examiner history", async () => {
    const name = `${STEM}-cal-history`;
    const log = campaignLog(name);
    await draftCommand(
      [...opened(name, false, { model: SOLVER, effort: "low" }), "--session", "d-1"],
      putting(SOUND),
    );
    const calCond = { ...conditionOf("v-cal", "h-starter"), side: "calibrate" as const };
    const calCid = conditionId(calCond);
    append(log, "condition.recorded", {
      id: calCid,
      condition: parseJsonAs<JsonObject>(capturedJsonStringify(calCond)),
    });
    for (const taskId of ["ex-001", "ex-002", "ex-003"]) {
      const solveId = `cal-${taskId}`;
      append(log, "solve.started", { solve: solveId, condition: calCid, comparison: "d-1", task: taskId });
      append(log, "solve.finished", {
        solve: solveId,
        condition: calCid,
        ending: { outcome: "pass" },
        turns: 4,
        billed: 99,
      });
    }
    const events = read(log);
    expect(calibratedTasks(events)).toEqual(new Set(["ex-001", "ex-002", "ex-003"]));
    expect(countedSolves(events)).toEqual([]);
    expect(practiceRan(events)).toEqual([]);
    expect(solverLast(events)).toBeNull();
    expect(supplyOf(events).billed).toBeNull();
    const campaign = await openCampaign(packNamed({ name }));
    expect(ungated(campaign, events)).toEqual([]);
    const history = taskHistory(
      events,
      [...campaign.packages()].map(([, task]) => task),
    );
    expect(history.groups).toEqual([]);
    expect(history.metrics.tasks).toEqual([]);
    expect(history.reviews).toBeNull();
  });

  it("allows one check to cite multiple rules in draftFaults and stageExam", () => {
    const multiRule: Draft = {
      ...SOUND,
      rules: [
        ...SOUND.rules,
        { id: "R3", statement: "Units stay consistent across outputs.", source: "prompt" },
      ],
      checks: SOUND.checks.map((check, i) => (i === 0 ? { ...check, rules: ["R3"] } : check)),
    };
    expect(draftFaults(multiRule)).toEqual([]);
    expect(
      draftFaults({
        ...multiRule,
        checks: SOUND.checks.map((check, i) => (i === 0 ? { ...check, rules: ["R99"] } : check)),
      }),
    ).toContain("check check-product enforces R99, and the draft holds no such rule");
    const staged = stageExam(join(root, "multi-rule"), multiRule);
    expect(readBrief(staged.checks).truthChecks[0]?.citedDecisionIds).toEqual(["R1", "R3"]);
  });
});
