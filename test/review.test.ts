import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import type { AgentTool } from "../src/agent/session.ts";
import { keepAnswerFiles, shownFiles, textFiles } from "../src/kernel/answer-files.ts";
import type { AnswerFile } from "../src/kernel/answer-files.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { append, read } from "../src/kernel/log.ts";
import type { EventKind, LogEvent } from "../src/kernel/log.ts";
import { billedBetween } from "../src/kernel/meter.ts";
import { Cancellation } from "../src/kernel/solve.ts";
import { unfinished } from "../src/kernel/trace.ts";
import type { Task, Verifier, VerifyResult } from "../src/kernel/verify.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { asRecord, isNumber, isString } from "../src/meta/json-shape.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { keyIfDefined } from "../src/meta/optional-key.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { storedZip } from "../src/meta/zip.ts";
import { osIsolationSupport } from "../src/sandbox/base.ts";
import {
  agreement,
  clears,
  passAgreement,
  settledPassLabels,
  unclearReport,
  VERDICT_BAR,
} from "../src/audit/agreement.ts";
import { persistedDraftDefects, replayDraftProbes, reviewDraft } from "../src/audit/draft-audit.ts";
import { inAuditWorkspace, reaches, replayProbeRow, verifyDirTool } from "../src/audit/probe.ts";
import type { DraftProbeRow, ProbeRow } from "../src/audit/probe.ts";
import { auditRejection } from "../src/audit/auditor.ts";
import type { AuditorConfig } from "../src/audit/auditor.ts";
import { containing, copies, matching, objectWith } from "./helpers/matchers.ts";

// SAFETY: verify_dir reads only `context.abortSignal` and touches no execution API methods.
const UNUSED_API = undefined as never;
const CANARY = "hidden-canary-r7";
const TASK: Task = { taskId: "t-1", family: "beam", publicInput: { load: 5 }, hidden: { limit: CANARY } };
const CONTRACT: Contract = {
  answerFormat: { type: "object" },
  conventions: "SI units.",
  rules: [{ id: "R1", statement: "A span is at most 12 m." }],
  scope: "Fixture.",
};
const ANSWER = { span: 12, members: [{ area: 3 }] };
const SPAN = "$.span";
const CONTROL = { taskId: "t-1", answer: ANSWER, refusedBy: null };
const AREA = "$.members[0].area";
const BOOK = "file:book.xlsx";
const MEMBER = `${BOOK}/xl/sharedStrings.xml`;
const FINDING: EventKind = "referee.finding";
const UNSETTLED = { ruling: "unclear", reason: "Not settled.", probes: [] };
const TOOL_USE = { stopReason: "toolUse" } as const;

const scratch = mkdtempSync(join(tmpdir(), "ana-review-"));
const programs = new Map<string, string>();
let readings = 0;

const verify: Verifier = async (_task, answer) => {
  const span = asRecord(answer)?.span;
  return isNumber(span) && span > 10 ? { kind: "fail", blocking: ["span"] } : { kind: "pass" };
};

const callTool = (name: string, args: JsonObject) => fauxAssistantMessage(fauxToolCall(name, args), TOOL_USE);
const ruling = (args: JsonObject) => callTool("record_ruling", args);
const reviewCall = (args: JsonObject) => callTool("record_draft_review", args);
const invoke = (tool: AgentTool, args: JsonObject) => tool.execute(args, UNUSED_API, BACKGROUND_CONTEXT);
const writeAnswer = (value: JsonObject, slot?: string) =>
  callTool("write", {
    path: slot === undefined ? "work/answer.json" : `work/${slot}/answer.json`,
    content: `${JSON.stringify(value)}\n`,
  });
const verifySingle = () => callTool("verify_dir", {});
const verifyTask = (task: string) => callTool("verify_dir", { task });

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

beforeAll(() => {
  const specs: readonly [string, readonly string[], readonly string[]][] = [
    [JSON.stringify([SPAN]), [SPAN], []],
    [JSON.stringify([]), [], []],
    [JSON.stringify(["$.left", "$.right"]), ["$.left", "$.right"], []],
    ["files", [], ["$"]],
  ];
  for (const [key, artifactPaths, filePaths] of specs) {
    const checks = join(scratch, `checks-${String(programs.size)}`);
    mkdirSync(checks);
    writeFileSync(
      join(checks, "brief.json"),
      JSON.stringify({
        correctnessContract: "check-program/v1",
        truthChecks: [
          {
            id: "span",
            citedDecisionIds: ["R1"],
            execution: {
              families: "all",
              artifactPaths,
              ...keyIfDefined("filePaths", filePaths.length > 0 ? filePaths : undefined),
              publicInputPaths: [],
              hidden: "none",
              evidence: { kind: "authored" },
            },
          },
        ],
      }),
    );
    writeFileSync(join(checks, "evaluator.ts"), "// span <= 10\n");
    programs.set(key, checks);
  }
});

function setup(
  responses: ReturnType<typeof fauxAssistantMessage>[],
  key: string = JSON.stringify([SPAN]),
  seeded: "answer" | "empty" = "answer",
) {
  const checks = programs.get(key);
  if (checks === undefined) throw new Error(`missing check program ${key}`);
  const sent: string[] = [];
  const faux = fauxProvider({
    models: [
      {
        id: "faux-reader",
        contextWindow: 200_000,
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      },
    ],
  });
  faux.setResponses(
    responses.map((message) => (context: TranscriptContext) => {
      sent.push(JSON.stringify(context));
      return message;
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const reader: AuditorConfig = { model: faux.getModel(), effort: "medium", models: () => models };
  readings += 1;
  const log = join(scratch, `reading-${String(readings)}.jsonl`);
  const record = (kind: EventKind, data: JsonObject) => append(log, kind, data);
  if (seeded === "answer") {
    record("task.proposed", { taskId: TASK.taskId, version: "v-1" });
    record("verdict", { solve: "s-1", task: TASK.taskId, answer: ANSWER, kind: "fail", blocking: ["span"] });
  }
  return {
    checks,
    log,
    reader,
    sent,
    record,
    calls: () => sent.length,
    fail: (over: Partial<Parameters<typeof auditRejection>[1]> = {}) => ({
      solve: "s-1",
      task: TASK,
      contract: CONTRACT,
      checks,
      verify,
      log,
      ...over,
    }),
  };
}

describe("verify_dir workspace probes", () => {
  it("diffs edited JSON and files, enforces invalid/unchanged refusals, resets work/, and caps at 16 probes", async () => {
    const checks = programs.get(JSON.stringify([SPAN]));
    if (checks === undefined) throw new Error("missing check program");
    const rows: ProbeRow[] = [];
    await inAuditWorkspace(
      {
        id: "verify-single",
        checks,
        contract: CONTRACT,
        targets: [{ slot: TASK.taskId, task: TASK, answer: ANSWER, files: [] }],
        singleSlot: true,
      },
      async (ws) => {
        const tool = verifyDirTool({
          cwd: ws.cwd,
          verify,
          targets: [{ slot: TASK.taskId, task: TASK, answer: ANSWER, files: [] }],
          singleSlot: true,
          onRow: (_task, row) => {
            rows.push(row);
          },
          used: () => rows.length,
        });
        const baseline = await invoke(tool, {});
        expect(JSON.stringify(baseline.output)).toContain("baseline (work/ unchanged, 0 probes used):");
        expect(rows).toHaveLength(0);
        writeFileSync(join(ws.cwd, "work/answer.json"), "not-json");
        await expect(invoke(tool, {})).rejects.toThrow("not valid JSON");
        rmSync(join(ws.cwd, "work/answer.json"));
        await expect(invoke(tool, {})).rejects.toThrow("missing");

        writeFileSync(join(ws.cwd, "work/answer.json"), JSON.stringify({ span: 10, members: [{ area: 3 }] }));
        const moved = await invoke(tool, {});
        expect(moved.output).toEqual([objectWith({ text: containing("1 check moved: span") })]);
        expect(JSON.stringify(moved.output)).toContain("$.span -> 10");
        expect(JSON.stringify(moved.output)).toContain("probe 1 of 16: 15 probes left");

        writeFileSync(
          join(ws.cwd, "work/answer.json"),
          JSON.stringify({ span: 12, members: [{ area: 5 }], extra: true }),
        );
        await invoke(tool, {});
        expect(rows.map((r) => r.moved)).toEqual([["span"], []]);
        expect(rows[1]?.changes).toEqual([
          { path: "$.extra", value: "true" },
          { path: "$.members[0].area", value: "5" },
        ]);
        expect(reaches("$", [SPAN])).toBe(false);
        expect(reaches(SPAN, ["$"])).toBe(true);

        while (rows.length < 15) {
          writeFileSync(
            join(ws.cwd, "work/answer.json"),
            JSON.stringify({ span: rows.length + 20, members: [{ area: 3 }] }),
          );
          await invoke(tool, {});
        }
        writeFileSync(join(ws.cwd, "work/answer.json"), JSON.stringify({ span: 99, members: [{ area: 3 }] }));
        expect(JSON.stringify((await invoke(tool, {})).output)).toMatch(/probe 16 of 16.*none left/u);
        writeFileSync(join(ws.cwd, "work/answer.json"), JSON.stringify({ span: 1, members: [{ area: 3 }] }));
        await expect(invoke(tool, {})).rejects.toThrow("at most 16 probes");
      },
    );
  });

  it("supports multi-example draft probes with cached originals, objective output, and bounded archive previews", async () => {
    const checks = programs.get(JSON.stringify([SPAN]));
    if (checks === undefined) throw new Error("missing check program");
    let originalCalls = 0;
    const measured: Verifier = async (_task, answer) => {
      const span = asRecord(answer)?.span;
      if (span === 12) originalCalls += 1;
      return isNumber(span) && span <= 12
        ? { kind: "pass", objective: span }
        : { kind: "fail", blocking: ["span"] };
    };
    const rows: DraftProbeRow[] = [];
    await inAuditWorkspace(
      {
        id: "verify-multi",
        checks,
        contract: CONTRACT,
        targets: [{ slot: TASK.taskId, task: TASK, answer: ANSWER, files: [] }],
        singleSlot: false,
      },
      async (ws) => {
        const tool = verifyDirTool({
          cwd: ws.cwd,
          verify: measured,
          targets: [{ slot: TASK.taskId, task: TASK, answer: ANSWER, files: [] }],
          singleSlot: false,
          onRow: (task, row) => {
            rows.push({ task: task.taskId, ...row });
          },
          used: () => rows.length,
        });
        await expect(invoke(tool, { task: "missing" })).rejects.toThrow("unknown task");
        writeFileSync(
          join(ws.cwd, "work/t-1/answer.json"),
          JSON.stringify({ span: 9, members: [{ area: 3 }] }),
        );
        const first = await invoke(tool, { task: "t-1" });
        expect(JSON.stringify(first.output)).toContain("objective 9");
        writeFileSync(
          join(ws.cwd, "work/t-1/answer.json"),
          JSON.stringify({ span: 20, members: [{ area: 3 }] }),
        );
        await invoke(tool, { task: "t-1" });
        expect(originalCalls).toBe(1);
        expect(rows.map((r) => [r.task, r.changed.kind])).toEqual([
          ["t-1", "pass"],
          ["t-1", "fail"],
        ]);
      },
    );

    for (const [count, text, expectedShown] of [
      [70, "x".repeat(8192), 63],
      [20_000, '"', null],
      [400, "語".repeat(3000), null],
    ] as const) {
      const entries = Array.from({ length: count }, (_none, at) => ({ path: String(at), text }));
      const manifest = [{ path: "deck.pptx", bytes: 0, sha256: "0".repeat(64) }];
      const [deck] = shownFiles("unread.jsonl", manifest, [{ path: "deck.pptx", base64: "", entries }]);
      const listed = asRecord(deck)?.entries;
      const length = Array.isArray(listed) ? listed.length : 0;
      expect(Buffer.byteLength(JSON.stringify(listed))).toBeLessThanOrEqual(64 * 4096);
      expect(asRecord(deck)?.unlisted).toBe(count - length);
      if (expectedShown !== null) expect(length).toBe(expectedShown);
    }
  });
});

describe("host replay shortcuts", () => {
  it("refuses missing answers, rules format faults earned unread, and settles non-reproducing replays without calling the model", async () => {
    const empty = setup([], JSON.stringify([SPAN]), "empty");
    await expect(auditRejection(empty.reader, empty.fail())).rejects.toThrow(
      "solve s-1 has no answer on record: the Referee rules a rejected answer alone",
    );
    expect(empty.calls()).toBe(0);
    expect(read(empty.log)).toEqual([]);

    empty.record("verdict", {
      solve: "s-1",
      task: "t-1",
      answer: ANSWER,
      kind: "fail",
      fault: "span is not a number",
    });
    expect(await auditRejection(empty.reader, empty.fail())).toMatchObject({
      ruling: "solver-fail",
      reason: containing("span is not a number"),
    });
    expect(empty.calls()).toBe(0);

    for (const [replay, expected] of [
      [{ kind: "pass" }, { ruling: "check-defect", check: "span", probes: [] }],
      [
        { kind: "non-result", reason: "the cell timed out" },
        { ruling: null, reason: containing("the cell timed out") },
      ],
      [
        { kind: "faulty", check: "span", reason: "the check threw" },
        { ruling: null, reason: containing("the check threw") },
      ],
    ] satisfies [VerifyResult, JsonObject][]) {
      const s = setup([]);
      expect(await auditRejection(s.reader, s.fail({ verify: async () => replay }))).toMatchObject(expected);
      expect(s.calls()).toBe(0);
      expect(read(s.log).at(-1)?.data).toMatchObject({ ...expected, replay });
    }
  });
});

describe("rejection adjudication and evidence gates", () => {
  it("stages check program, hidden task JSON, and same-task accepted answers on disk, and settles check-defect rulings", async () => {
    const s = setup([
      callTool("read", { path: "case/checks/evaluator.ts" }),
      callTool("read", { path: "case/task.json" }),
      writeAnswer({ span: 10, members: [{ area: 3 }] }),
      verifySingle(),
      ruling({
        ruling: "check-defect",
        check: "span",
        reason: "R1 allows 12; the check stops at 10.",
        probes: [1],
      }),
    ]);
    const finding = await auditRejection(s.reader, s.fail());
    expect(finding).toEqual({
      ruling: "check-defect",
      check: "span",
      rule: null,
      field: null,
      reason: "R1 allows 12; the check stops at 10.",
      probes: [1],
    });
    expect(read(s.log).filter(({ kind }) => kind === "referee.refused")).toHaveLength(0);
    expect(s.sent[1]).toContain("// span <= 10");
    expect(s.sent[2]).toContain(CANARY);
    for (const fact of ["span", "R1", "A span is at most 12 m.", SPAN, "30 minutes"]) {
      expect(s.sent[0]).toContain(fact);
    }
    expect(read(s.log).findLast((e) => e.kind === FINDING)?.data).toMatchObject({
      solve: "s-1",
      task: "t-1",
      ruling: "check-defect",
      turns: 5,
      probeRows: [objectWith({ id: 1, moved: ["span"] })],
      replay: { kind: "fail", blocking: ["span"] },
    });

    const noFields = setup(
      [
        ruling({
          ruling: "check-defect",
          check: "span",
          reason: "Refuses independently of answer.",
          probes: [],
        }),
      ],
      JSON.stringify([]),
    );
    expect(await auditRejection(noFields.reader, noFields.fail())).toMatchObject({
      ruling: "check-defect",
      check: "span",
      probes: [],
    });

    const peer = setup([
      ruling(UNSETTLED),
      callTool("read", { path: "case/accepted/answer.json" }),
      ruling(UNSETTLED),
    ]);
    await auditRejection(peer.reader, peer.fail());
    expect(peer.sent[0]).not.toContain(", case/accepted/");
    expect(peer.sent[0]).not.toContain("Prior check-defect rulings");
    peer.record("verdict", { solve: "s-0", task: "t-1", answer: { span: 9, members: [] }, kind: "pass" });
    peer.record("verdict", { solve: "s-9", task: "t-2", answer: { span: 1, members: [] }, kind: "pass" });
    const priorFindings: readonly JsonObject[] = [
      { solve: "s-prior-1", ruling: "check-defect", check: "span" },
      { solve: "s-reused", ruling: "check-defect", check: "span", reusedFrom: "s-prior-1" },
      { solve: "s-changed", ruling: "check-defect", check: "span" },
      { solve: "s-changed", ruling: "solver-fail", check: "span" },
      { solve: "s-label-only", ruling: "solver-fail", check: "span" },
      { solve: "s-overturned", ruling: "check-defect", check: "span" },
      { solve: "s-walled", ruling: "check-defect", check: "span", walled: true },
      { solve: "s-err", ruling: "check-defect", check: "span", error: "boom" },
      { solve: "s-other-check", ruling: "check-defect", check: "other" },
      { solve: "s-1", ruling: "check-defect", check: "span" },
      { solve: "s-nocheck", ruling: "check-defect" },
    ];
    for (const row of priorFindings) peer.record("referee.finding", { task: "t-0", ...row });
    peer.record("comparison.reported", {
      session: "g-0",
      settled: { labels: { "s-label-only": "check-defect", "s-overturned": "solver-fail" } },
    });
    await auditRejection(peer.reader, peer.fail());
    expect(peer.sent[1]).toContain(", case/accepted/");
    expect(peer.sent[1]).toContain(
      "Prior check-defect rulings in this campaign on refusing checks (advisory leads; verify independently): span (1).",
    );
    expect(peer.sent[2]).toContain(String.raw`\"span\":9`);
    expect(peer.sent[2]).not.toContain(String.raw`\"span\":1`);
  });

  it("refuses ungrounded earned and check-defect rulings with logged reasons and accepts grounded coupled edits", async () => {
    const earned = (rest: JsonObject) =>
      ruling({ ruling: "solver-fail", reason: "Over the limit.", probes: [], ...rest });
    const invalid: JsonObject[] = [
      {},
      { rule: "R9", field: SPAN },
      { rule: "R1", field: "$.depth" },
      { rule: "R1", field: AREA },
    ];
    const s = setup([
      ...invalid.map(earned),
      writeAnswer({ span: 9, members: [{ area: 3 }] }),
      verifySingle(),
      earned({ rule: "R1", field: SPAN, probes: [1] }),
    ]);
    expect(await auditRejection(s.reader, s.fail())).toMatchObject({
      ruling: "solver-fail",
      rule: "R1",
      field: SPAN,
      probes: [1],
    });
    const refused = read(s.log).filter(({ kind }) => kind === "referee.refused");
    expect(refused.map(({ data }) => [data.solve, data.task])).toEqual(copies(4, ["s-1", "t-1"]));
    const patterns = [/rule.*R1/u, /rule.*R1/u, /exists.*answer/u, /R1.*\$\.members\[0\]\.area/u];
    for (const [i, { data }] of refused.entries()) {
      expect(data.why).toMatch(patterns[i] ?? /missing/u);
      expect(s.sent[i + 1]).toContain(JSON.stringify(data.why).slice(1, -1));
    }

    const threw: Verifier = async (task, answer) =>
      asRecord(answer)?.span === 11 ? { kind: "non-result", reason: "span: threw" } : verify(task, answer);
    const gate = setup([
      writeAnswer({ span: 11, members: [{ area: 3 }] }),
      verifySingle(),
      writeAnswer({ span: 13, members: [{ area: 3 }] }),
      verifySingle(),
      writeAnswer({ span: 10, members: [{ area: 3 }] }),
      verifySingle(),
      ruling({ ruling: "solver-fail", rule: "R1", field: SPAN, reason: "Inconclusive.", probes: [1] }),
      ruling({ ruling: "check-defect", check: "depth", reason: "Wrong check.", probes: [3] }),
      ruling({ ruling: "check-defect", check: "span", reason: "Did not move.", probes: [1, 2] }),
      fauxAssistantMessage("Thinking aloud."),
      ruling({ ruling: "check-defect", check: "span", reason: "R1 allows 12.", probes: [3] }),
    ]);
    expect(await auditRejection(gate.reader, gate.fail({ verify: threw }))).toMatchObject({
      ruling: "check-defect",
      check: "span",
      probes: [3],
    });
    expect(
      read(gate.log)
        .filter(({ kind }) => kind === "referee.refused")
        .map(({ data }) => data.why),
    ).toEqual([
      matching(/solver-fail.*\$\.span.*R1.*refusal/u),
      matching(/refusing checks.*span/u),
      matching(/probe that moved span off its refusal/u),
    ]);

    const coupledAnswer = { left: `${"x".repeat(4001)}bad`, right: `${"x".repeat(4001)}bad` };
    const coupled = setup(
      [
        callTool("edit", { path: "work/answer.json", oldText: 'bad","right"', newText: 'good","right"' }),
        verifySingle(),
        ruling({ ruling: "solver-fail", rule: "R1", field: "$", reason: "Both must match.", probes: [1] }),
        writeAnswer({ left: `${"x".repeat(4001)}good`, right: `${"x".repeat(4001)}good` }),
        verifySingle(),
        ruling({ ruling: "solver-fail", rule: "R1", field: "$", reason: "Both must match.", probes: [2] }),
      ],
      JSON.stringify(["$.left", "$.right"]),
    );
    coupled.record("verdict", {
      solve: "s-1",
      task: TASK.taskId,
      answer: coupledAnswer,
      kind: "fail",
      blocking: ["span"],
    });
    const coupledFinding = await auditRejection(
      coupled.reader,
      coupled.fail({
        verify: async (_task, given) => {
          const rec = asRecord(given);
          return [rec?.left, rec?.right].every((v) => isString(v) && v.endsWith("good"))
            ? { kind: "pass" }
            : { kind: "fail", blocking: ["span"] };
        },
      }),
    );
    expect(coupledFinding).toMatchObject({ ruling: "solver-fail", field: "$", probes: [2] });
    expect(read(coupled.log).filter(({ kind }) => kind === "referee.refused")).toHaveLength(1);
    expect(coupledAnswer.left).toEndWith("bad");
  });

  it("grounds no check-defect ruling on a probe whose change breaks the answer format", async () => {
    const typed = { ...CONTRACT, answerFormat: { type: "object", properties: { span: { type: "number" } } } };
    const s = setup([
      writeAnswer({ span: "12", members: [{ area: 3 }] }),
      verifySingle(),
      ruling({ ruling: "check-defect", check: "span", reason: "A span of 12 passes as text.", probes: [1] }),
      ruling(UNSETTLED),
    ]);
    expect(await auditRejection(s.reader, s.fail({ contract: typed }))).toMatchObject({ ruling: "unclear" });
    expect(read(s.log).filter(({ kind }) => kind === "referee.refused")).toHaveLength(1);
  });

  it("handles submitted text files and archive members across replay, probes, and rulings", async () => {
    const textFile = [{ path: "report.txt", base64: "YmFk", text: "bad" }];
    const s = setup(
      [
        writeAnswer({ span: 10, members: [{ area: 3 }] }),
        verifySingle(),
        ruling({ ruling: "solver-fail", rule: "R1", field: SPAN, reason: "Wrong field.", probes: [1] }),
        callTool("edit", { path: "work/deliverables/report.txt", oldText: "bad", newText: "good" }),
        verifySingle(),
        ruling({
          ruling: "solver-fail",
          rule: "R1",
          field: "file:deliverables/report.txt",
          reason: "The report.",
          probes: [2],
        }),
      ],
      "files",
    );
    s.record("verdict", {
      solve: "s-1",
      task: TASK.taskId,
      answer: ANSWER,
      files: keepAnswerFiles(s.log, textFile).map((f) => ({ ...f })),
      kind: "fail",
      blocking: ["span"],
    });
    const seen: (readonly AnswerFile[] | undefined)[] = [];
    const fileFinding = await auditRejection(
      s.reader,
      s.fail({
        verify: async (_t, _a, _sig, files) => {
          seen.push(files);
          return files?.[0]?.text === "good" ? { kind: "pass" } : { kind: "fail", blocking: ["span"] };
        },
      }),
    );
    expect(fileFinding).toMatchObject({ ruling: "solver-fail", field: "file:report.txt", probes: [2] });
    expect(read(s.log).filter(({ kind }) => kind === "referee.refused")).toHaveLength(1);
    expect(seen.slice(0, 2)).toEqual([textFile, textFile]);
    expect(s.sent[0]).toContain("reads file:$");
    expect(s.sent[0]).not.toContain("YmFk");

    const nestedFile: AnswerFile[] = [{ path: "deliverables/report.txt", base64: "YmFk", text: "bad" }];
    const nested = setup(
      [
        callTool("write", { path: "work/deliverables/deliverables/report.txt", content: "good" }),
        verifySingle(),
        ruling({
          ruling: "solver-fail",
          rule: "R1",
          field: "file:deliverables/report.txt",
          reason: "The nested report.",
          probes: [1],
        }),
      ],
      "files",
    );
    nested.record("verdict", {
      solve: "s-1",
      task: TASK.taskId,
      answer: ANSWER,
      files: keepAnswerFiles(nested.log, nestedFile).map((f) => ({ ...f })),
      kind: "fail",
      blocking: ["span"],
    });
    const nestedFinding = await auditRejection(
      nested.reader,
      nested.fail({
        verify: async (_t, _a, _sig, files) =>
          files?.[0]?.text === "good" ? { kind: "pass" } : { kind: "fail", blocking: ["span"] },
      }),
    );
    expect(nestedFinding).toMatchObject({
      ruling: "solver-fail",
      field: "file:deliverables/report.txt",
      probes: [1],
    });

    if (osIsolationSupport().ok) {
      const book = storedZip([
        { path: "xl/sharedStrings.xml", text: "<t>bad</t>" },
        { path: "xl/worksheets/sheet1.xml", text: "<v>bad</v>" },
      ]).toString("base64");
      const patchCmd =
        "python3 -c \"import zipfile; src=zipfile.ZipFile('case/original/deliverables/book.xlsx'); " +
        "dst=zipfile.ZipFile('work/deliverables/book.xlsx','w'); " +
        "[dst.writestr(i.filename, src.read(i).replace(b'<t>bad</t>', b'<t>good</t>') if i.filename=='xl/sharedStrings.xml' else src.read(i)) for i in src.infolist()]; " +
        'dst.close()"';
      for (const field of [BOOK, MEMBER]) {
        const z = setup(
          [
            callTool("bash", { command: patchCmd }),
            verifySingle(),
            ruling({
              ruling: "solver-fail",
              rule: "R1",
              field: `${BOOK}/xl/none.xml`,
              reason: "Missing.",
              probes: [1],
            }),
            ruling({ ruling: "solver-fail", rule: "R1", field, reason: "The label.", probes: [1] }),
          ],
          "files",
        );
        z.record("verdict", {
          solve: "s-1",
          task: TASK.taskId,
          answer: ANSWER,
          files: keepAnswerFiles(z.log, [{ path: "book.xlsx", base64: book }]).map((f) => ({ ...f })),
          kind: "fail",
          blocking: ["span"],
        });
        const given: (readonly AnswerFile[] | undefined)[] = [];
        const res = await auditRejection(
          z.reader,
          z.fail({
            sandbox: { repoRoot: resolve(import.meta.dir, "..") },
            verify: async (_t, _a, _sig, files) => {
              given.push(files);
              return files?.[0]?.entries?.[0]?.text === "<t>good</t>"
                ? { kind: "pass" }
                : { kind: "fail", blocking: ["span"] };
            },
          }),
        );
        expect(z.sent.at(-1)).toContain("1 check moved: span");
        expect(res).toMatchObject({ ruling: "solver-fail", field, probes: [1] });
        expect(read(z.log).filter(({ kind }) => kind === "referee.refused")).toHaveLength(1);
        expect(given).toHaveLength(2);
        expect(given.at(-1)?.[0]?.entries?.[1]).toEqual({
          path: "xl/worksheets/sheet1.xml",
          text: "<v>bad</v>",
        });
        expect(z.sent[0]).not.toContain(book);
      }
    }
  });

  it("handles wall timeouts, provider errors, and kill cancellations cleanly", async () => {
    const wall = setup([
      writeAnswer({ span: 10, members: [{ area: 3 }] }),
      verifySingle(),
      ruling({ ruling: "solver-fail", rule: "R1", field: SPAN, reason: "Too late.", probes: [1] }),
    ]);
    let runs = 0;
    const signals: (AbortSignal | undefined)[] = [];
    const slow: Verifier = async (task, answer, signal) => {
      runs += 1;
      signals.push(signal);
      if (runs === 1) return verify(task, answer);
      const stopped = Promise.withResolvers<VerifyResult>();
      const stop = () => stopped.resolve({ kind: "non-result", reason: "cancelled" });
      signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted === true) stop();
      return stopped.promise;
    };
    expect(
      (await auditRejection({ ...wall.reader, wallSeconds: 0.25 }, wall.fail({ verify: slow }))).ruling,
    ).toBe("unclear");
    expect(runs).toBe(2);
    expect(read(wall.log).at(-1)?.data).toMatchObject({ walled: true, ruling: "unclear" });
    expect(signals.at(-1)?.aborted).toBe(true);

    const limit = "the account's session limit is reached";
    const errored = setup([fauxAssistantMessage("", { stopReason: "error", errorMessage: limit })]);
    expect((await auditRejection(errored.reader, errored.fail())).ruling).toBeNull();
    expect(read(errored.log).findLast((e) => e.kind === FINDING)?.data).toMatchObject({
      ruling: null,
      error: limit,
      walled: false,
    });

    const kill = new AbortController();
    const killed = setup([writeAnswer({ span: 10, members: [{ area: 3 }] }), verifySingle()]);
    let killRuns = 0;
    expect(
      (
        await auditRejection(
          { ...killed.reader, kill: kill.signal },
          killed.fail({
            verify: async (task, answer) => {
              killRuns += 1;
              if (killRuns > 1) kill.abort(new Cancellation("campaign-budget"));
              return verify(task, answer);
            },
          }),
        )
      ).ruling,
    ).toBeNull();
    expect(read(killed.log).findLast((e) => e.kind === FINDING)?.data).toMatchObject({
      ruling: null,
      error: null,
      walled: false,
    });
  });
});

describe("adversarial draft audit", () => {
  it("enforces probe evidence for vacuous-pass and check-defect findings and fails open on silence or empty controls", async () => {
    const checks = programs.get(JSON.stringify([SPAN]));
    if (checks === undefined) throw new Error("missing check program");
    const vacuousVerify: Verifier = async (_task, answer) =>
      asRecord(answer)?.span === -1 ? { kind: "fail", blocking: ["span"] } : { kind: "pass", objective: 10 };

    const badDefect = (finding: JsonObject, summary: string) =>
      reviewCall({ verdict: "defects", findings: [{ task: "t-1", ...finding }], summary });
    const s = setup([
      fauxAssistantMessage(
        [
          fauxToolCall("read", { path: "case/t-1/original/deliverables/results.csv" }),
          fauxToolCall("read", { path: "case/contract.json" }),
        ],
        TOOL_USE,
      ),
      reviewCall({
        verdict: "sound",
        findings: [{ kind: "vacuous-pass", task: "t-1", probe: 1, reason: "contradiction" }],
        summary: "bad sound",
      }),
      reviewCall({ verdict: "defects", findings: [], summary: "empty" }),
      badDefect({ kind: "vacuous-pass", probe: 1, reason: "no probe yet" }, "missing probe"),
      writeAnswer({ span: 999, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      writeAnswer({ span: -1, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      callTool("write", { path: "work/t-1/deliverables/results.csv", content: "" }),
      verifyTask("t-1"),
      badDefect({ kind: "vacuous-pass", task: "t-2", probe: 1, reason: "wrong task" }, "task mismatch"),
      badDefect({ kind: "vacuous-pass", probe: 2, reason: "actually failed" }, "wrong kind for fail"),
      badDefect(
        { kind: "objective-defect", probe: 2, reason: "failed probe has no objective" },
        "wrong kind for objective-defect",
      ),
      badDefect(
        { kind: "objective-defect", item: "report", probe: 2, reason: "failed probe with item" },
        "wrong kind for objective-defect with item",
      ),
      badDefect(
        { kind: "objective-defect", item: "report", probe: 1, reason: "no item scored" },
        "item on a probe that scored no items",
      ),
      badDefect(
        { kind: "vacuous-pass", item: "report", probe: 3, reason: "item off kind" },
        "item on a vacuous-pass",
      ),
      badDefect({ kind: "check-defect", probe: 1, reason: "actually passed" }, "wrong kind for pass"),
      badDefect({ kind: "check-defect", probe: 2, reason: "missing check id" }, "missing check id"),
      badDefect({ kind: "check-defect", check: "other", probe: 2, reason: "wrong check" }, "wrong check id"),
      reviewCall({
        verdict: "defects",
        findings: [
          { kind: "vacuous-pass", task: "t-1", probe: 3, reason: "emptying results.csv still passed" },
          { kind: "check-defect", task: "t-1", check: "span", probe: 2, reason: "span=-1 blocked by span" },
          {
            kind: "objective-defect",
            task: "t-1",
            probe: 1,
            reason: "corrupted span=999 scored identical 10",
          },
        ],
        summary: "three probe-verified findings",
      }),
    ]);
    const target = {
      session: "d-1",
      pass: 2,
      prompt: "Keep spans <= 12 m.",
      contract: { ...CONTRACT, objective: { quantity: "score", direction: "higher" as const } },
      checks,
      verify: vacuousVerify,
      tasks: [TASK],
      controls: [
        {
          taskId: "t-1",
          answer: ANSWER,
          files: [{ path: "results.csv", base64: "YSxiCjEsMgo=", text: "a,b\n1,2\n" }],
          refusedBy: null,
        },
      ],
      notes: ["note-1"],
      priorFindings: ["prior-finding-1"],
      log: s.log,
    };
    const res = await reviewDraft(s.reader, target);
    expect(res.verdict).toBe("defects");
    expect(res.findings).toHaveLength(3);
    expect(res.probes).toHaveLength(3);
    expect(res.probes[2]?.texts).toEqual([
      { path: "file:results.csv", was: { lines: 2, bytes: 8 }, now: { lines: 0, bytes: 0 } },
    ]);
    expect(read(s.log).filter(({ kind }) => kind === "referee.refused")).toHaveLength(0);
    const draftRefused = read(s.log).filter(({ kind }) => kind === "referee.draft.refused");
    expect(draftRefused).toHaveLength(12);
    expect(draftRefused.every(({ data }) => data.pass === 2)).toBe(true);
    expect(
      draftRefused.some(
        ({ data }) =>
          isString(data.why) &&
          data.why.includes("has a single scalar objective with no named score items: omit item"),
      ),
    ).toBe(true);
    expect(
      draftRefused.some(
        ({ data }) =>
          isString(data.why) &&
          data.why.includes("probe 2's changed answer to pass and keep its report score"),
      ),
    ).toBe(true);
    expect(
      read(s.log).filter(
        ({ kind, data }) =>
          kind === "referee.call" &&
          isString(data.text) &&
          /\[Turn 1 of 48, \d+:\d{2} of 15:00 used/u.test(data.text),
      ),
    ).toHaveLength(1);
    expect(read(s.log).filter(({ kind }) => kind === "referee.draft")).toMatchObject([{ data: { pass: 2 } }]);
    expect(unfinished(read(s.log))).toEqual([]);
    expect(billedBetween(read(s.log), 0)).toBeGreaterThanOrEqual(0);
    expect(s.sent[0]).toContain("note-1");
    expect(s.sent[0]).toContain("prior-finding-1");
    expect(s.sent[0]).toContain("results.csv");
    expect(s.sent[1]).toContain(String.raw`a,b\n1,2\n`);

    const bigTail = "DRAFT_AUDIT_TAIL_999";
    const bigInputCsv = `id,x\n${"1,abcdefghij0123456789\n".repeat(1200)}999,${bigTail}\n`;
    let draftVerifiedLen = 0;
    const taskWithBigFile: Task = {
      ...TASK,
      publicInput: { files: [{ path: "inputs/big.csv", text: bigInputCsv }] },
    };
    const bigSetup = setup([
      callTool("read", { path: "case/t-1/input/inputs/big.csv", offset: 1200, limit: 10 }),
      writeAnswer({ span: 999, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      reviewCall({ verdict: "sound", findings: [], summary: "checked input and probe" }),
    ]);
    const bigRes = await reviewDraft(bigSetup.reader, {
      ...target,
      contract: CONTRACT,
      tasks: [taskWithBigFile],
      verify: async (task, answer, signal, files) => {
        const list = asRecord(task.publicInput)?.files;
        const first = Array.isArray(list) ? asRecord(list[0]) : null;
        if (isString(first?.text)) draftVerifiedLen = first.text.length;
        return vacuousVerify(task, answer, signal, files);
      },
      log: bigSetup.log,
    });
    expect(bigRes.verdict).toBe("sound");
    expect(bigSetup.sent[0]).not.toContain(bigTail);
    expect(bigSetup.sent[0]?.length ?? 0).toBeLessThan(8000);
    expect(bigSetup.sent[1]).toContain(bigTail);
    expect(draftVerifiedLen).toBe(bigInputCsv.length);

    const noControls = setup([]);
    expect(
      (await reviewDraft(noControls.reader, { ...target, controls: [], log: noControls.log })).verdict,
    ).toBe("skipped");
    expect(noControls.calls()).toBe(0);

    for (const response of [
      fauxAssistantMessage("No tool call."),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider down" }),
    ]) {
      const open = setup([response]);
      expect((await reviewDraft(open.reader, { ...target, log: open.log })).verdict).toBe("skipped");
    }

    const objectiveContract = { ...CONTRACT, objective: { quantity: "score", direction: "lower" as const } };
    const sensitiveVerify: Verifier = async (_task, answer, _signal, files) => {
      if (asRecord(answer)?.span === -1) return { kind: "fail", blocking: ["span"] };
      if ((files ?? []).length === 0) return { kind: "pass", objective: 10 };
      return { kind: "pass", objective: asRecord(answer)?.span === 999 ? 50 : 10 };
    };
    const gated = setup([
      writeAnswer({ span: -1, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      reviewCall({ verdict: "sound", findings: [], summary: "sound after inspecting checker" }),
    ]);
    const gatedRes = await reviewDraft(gated.reader, {
      ...target,
      contract: objectiveContract,
      verify: sensitiveVerify,
      verifiedFixed: ["vacuous-pass on t-1, probe #1: fixed"],
      priorFindings: [],
      log: gated.log,
    });
    expect(gatedRes.verdict).toBe("sound");
    expect(read(gated.log).filter(({ kind }) => kind === "referee.draft.refused")).toHaveLength(0);
    expect(gated.sent[0]).toContain("one replayed probe, not a fresh test");

    expect(persistedDraftDefects(read(s.log)).prior).toEqual([
      { findings: res.findings, probes: res.probes },
    ]);
    const [persisted] = persistedDraftDefects(read(s.log)).prior;
    if (persisted === undefined) throw new Error("defects audit was not persisted");
    const sameStill = await replayDraftProbes(persisted, {
      contract: objectiveContract,
      verify: vacuousVerify,
      tasks: [TASK],
      controls: target.controls,
      log: s.log,
    });
    expect(sameStill.stillBroken).toHaveLength(3);
    expect(sameStill.verifiedFixed).toEqual([]);
    expect(sameStill.unverified).toEqual([]);

    const fixedVerify: Verifier = async (_task, answer, _signal, files) => {
      if ((files ?? []).find((f) => f.path === "results.csv")?.text === "") {
        return { kind: "fail", blocking: ["files"] };
      }
      return { kind: "pass", objective: asRecord(answer)?.span === 999 ? 50 : 10 };
    };
    const fixedReplay = await replayDraftProbes(persisted, {
      contract: objectiveContract,
      verify: fixedVerify,
      tasks: [TASK],
      controls: target.controls,
      log: s.log,
    });
    expect(fixedReplay.stillBroken).toEqual([]);
    expect(fixedReplay.verifiedFixed).toHaveLength(3);
    expect(fixedReplay.unverified).toEqual([]);

    const crashedVerify: Verifier = async () => ({ kind: "non-result", reason: "sandbox down" });
    const crashedReplay = await replayDraftProbes(persisted, {
      contract: objectiveContract,
      verify: crashedVerify,
      tasks: [TASK],
      controls: target.controls,
      log: s.log,
    });
    expect(crashedReplay.stillBroken).toEqual([]);
    expect(crashedReplay.verifiedFixed).toEqual([]);
    expect(crashedReplay.unverified).toHaveLength(3);

    const baselineControl = {
      taskId: "t-1",
      answer: { span: 5, members: [{ area: 1 }] },
      files: textFiles([
        { path: "results.csv", text: "a,b\n0,0\n" },
        { path: "baseline-only.txt", text: "extra" },
      ]),
      refusedBy: null,
      baseline: true as const,
    };
    const specialistControl = {
      taskId: "t-1",
      answer: ANSWER,
      files: textFiles([{ path: "results.csv", text: "a,b\n1,2\n" }]),
      refusedBy: null,
    };
    const multiVerify: Verifier = async (_task, answer, _signal, files) => {
      const span = asRecord(answer)?.span;
      if (span === -1) return { kind: "fail", blocking: ["span"] };
      if ((files ?? []).find((f) => f.path === "results.csv")?.text === "") {
        return { kind: "pass", objective: 10 };
      }
      return { kind: "pass", objective: span === 5 ? 40 : 10 };
    };
    const multi = setup([
      callTool("bash", { command: "ls -1 case/t-1/original/deliverables" }),
      callTool("write", { path: "work/t-1/deliverables/results.csv", content: "" }),
      verifyTask("t-1"),
      reviewCall({
        verdict: "defects",
        findings: [{ kind: "vacuous-pass", task: "t-1", probe: 1, reason: "empty csv still passes" }],
        summary: "empty csv passes",
      }),
    ]);
    const multiRes = await reviewDraft(multi.reader, {
      ...target,
      contract: objectiveContract,
      verify: multiVerify,
      controls: [baselineControl, specialistControl],
      log: multi.log,
    });
    expect(multiRes.verdict).toBe("defects");
    expect(multi.sent[0]?.match(/- t-1 \(family /gu)).toHaveLength(1);
    expect(multi.sent[0]).not.toContain("baseline-only.txt");
    expect(multi.sent[1]).toContain("results.csv");
    expect(multi.sent[1]).not.toContain("baseline-only.txt");
    const replayWorstFirst = await replayDraftProbes(multiRes, {
      contract: objectiveContract,
      verify: fixedVerify,
      tasks: [TASK],
      controls: [baselineControl, specialistControl],
      log: multi.log,
    });
    const replayBestFirst = await replayDraftProbes(multiRes, {
      contract: objectiveContract,
      verify: fixedVerify,
      tasks: [TASK],
      controls: [specialistControl, baselineControl],
      log: multi.log,
    });
    expect(replayWorstFirst.verifiedFixed).toHaveLength(1);
    expect(replayBestFirst.verifiedFixed).toHaveLength(1);
  });

  it("rebases snapshot probes onto current accept controls so untouched control updates stay fresh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ana-rebase-"));
    try {
      const log = join(dir, "log.jsonl");
      const staleReport = textFiles([{ path: "report.md", text: "short" }]);
      const freshReport = textFiles([{ path: "report.md", text: "expanded detailed report content" }]);
      const goodCsv = textFiles([{ path: "estimates.csv", text: "rr\n1.34\n" }]);
      const logScaleCsv = textFiles([{ path: "estimates.csv", text: "rr\n0.29\n" }]);
      const snapManifest = keepAnswerFiles(log, [...staleReport, ...logScaleCsv]);
      const probeOne = {
        id: 1,
        task: "t-1",
        changes: [
          { path: SPAN, value: "999" },
          { path: "file:estimates.csv", value: "<file>" },
        ],
        texts: [],
        original: { kind: "pass" as const, objective: 10 },
        changed: { kind: "pass" as const, objective: 10 },
        moved: [],
        snapshot: {
          answer: { span: 999, members: [{ area: 1 }] },
          files: snapManifest,
        },
      };
      const findingOne = {
        kind: "vacuous-pass" as const,
        task: "t-1",
        probe: 1,
        reason: "log-scale ratio in answer.json and estimates.csv passes every check",
      };
      const prior = {
        verdict: "defects" as const,
        summary: "ratio scale unchecked",
        findings: [
          findingOne,
          {
            kind: "vacuous-pass" as const,
            task: "t-1",
            probe: 2,
            reason: "deleting estimates.csv passes every check",
          },
        ],
        probes: [
          probeOne,
          {
            id: 2,
            task: "t-1",
            changes: [{ path: "file:estimates.csv", value: "null" }],
            texts: [],
            original: { kind: "pass" as const, objective: 10 },
            changed: { kind: "pass" as const, objective: 10 },
            moved: [],
            snapshot: {
              answer: { span: 12, members: [{ area: 1 }] },
              files: keepAnswerFiles(log, staleReport),
            },
          },
        ],
      };
      const revisedControl = {
        ...CONTROL,
        answer: { span: 12, members: [{ area: 2 }] },
        files: [...freshReport, ...goodCsv],
      };
      const tightenedReportOnly: Verifier = async (_task, answer, _signal, files) => {
        const report = (files ?? []).find((f) => f.path === "report.md")?.text ?? "";
        if (report.length < 20) return { kind: "fail", blocking: ["check-outputs-present"] };
        const members = asRecord(answer)?.members;
        if (!Array.isArray(members) || asRecord(members[0])?.area !== 2) {
          return { kind: "fail", blocking: ["check-members-current"] };
        }
        if ((files ?? []).every((f) => f.path !== "estimates.csv")) {
          return { kind: "fail", blocking: ["check-csv-present"] };
        }
        return { kind: "pass", objective: 10 };
      };
      const replay = await replayDraftProbes(prior, {
        contract: CONTRACT,
        verify: tightenedReportOnly,
        tasks: [TASK],
        controls: [revisedControl],
        log,
      });
      expect(replay.stillBroken).toHaveLength(1);
      expect(replay.stillBroken[0]).toContain("probe #1");
      expect(replay.verifiedFixed).toHaveLength(1);
      expect(replay.verifiedFixed[0]).toContain("probe #2");
      expect(replay.unverified).toEqual([]);

      const missingParent = await replayDraftProbes(
        {
          ...prior,
          findings: [findingOne],
          probes: [{ ...probeOne, changes: [{ path: "$.missing.leaf", value: "1" }] }],
        },
        {
          contract: CONTRACT,
          verify: tightenedReportOnly,
          tasks: [TASK],
          controls: [revisedControl],
          log,
        },
      );
      expect(missingParent.stillBroken).toEqual([]);
      expect(missingParent.verifiedFixed).toEqual([]);
      expect(missingParent.unverified).toHaveLength(1);

      const droppedCsvControl = { ...revisedControl, files: freshReport };
      const noopDelete = await replayDraftProbes(
        { ...prior, findings: [prior.findings[1] ?? findingOne] },
        {
          contract: CONTRACT,
          verify: async () => ({ kind: "pass", objective: 10 }),
          tasks: [TASK],
          controls: [droppedCsvControl],
        },
      );
      expect(noopDelete.stillBroken).toEqual([]);
      expect(noopDelete.verifiedFixed).toEqual([]);
      expect(noopDelete.unverified).toHaveLength(1);
      expect(noopDelete.unverified[0]).toContain("unchanged");

      const addedFile = keepAnswerFiles(log, textFiles([{ path: "extra.csv", text: "x\n1\n" }]));
      const baseRow: DraftProbeRow = {
        ...probeOne,
        snapshot: { answer: { span: 12, members: [{ area: 7 }] }, files: addedFile },
      };
      const { snapshot: _omitted, ...legacyRow } = baseRow;
      let seen: { answer: unknown; files: readonly string[] } | undefined;
      const runReplay = (row: DraftProbeRow, answer: JsonObject, useLog = true) =>
        replayProbeRow({
          row,
          verify: async (_task, ans, _signal, files) => {
            seen = { answer: ans, files: (files ?? []).map(({ path }) => path) };
            return { kind: "pass", objective: 10 };
          },
          task: TASK,
          answer,
          files: freshReport,
          original: async () => ({ kind: "pass", objective: 10 }),
          ...(useLog ? { log } : {}),
        });
      await runReplay(
        {
          ...baseRow,
          changes: [
            { path: "$.members[0].area", value: "7" },
            { path: "$.drop", value: "null" },
            { path: "file:extra.csv", value: "<file>" },
          ],
        },
        { span: 12, drop: 1, members: [{ area: 2 }] },
      );
      expect(seen).toStrictEqual({
        answer: { span: 12, members: [{ area: 7 }] },
        files: ["report.md", "extra.csv"],
      });
      for (const [row, ans, useLog, want] of [
        [{ ...baseRow, changes: [] }, { span: 12 }, true, /no recorded changes/u],
        [
          { ...legacyRow, changes: [{ path: "file:a.csv", value: "<file>" }] },
          { span: 12 },
          true,
          /legacy file/u,
        ],
        [
          { ...legacyRow, changes: [{ path: "$.span", value: null }] },
          { span: 12 },
          true,
          /legacy text-edit/u,
        ],
        [
          { ...legacyRow, changes: [{ path: "$.missing", value: "1" }] },
          { span: 12 },
          true,
          /not an existing field/u,
        ],
        [
          { ...baseRow, changes: [{ path: "not-a-path", value: "1" }] },
          { span: 12 },
          true,
          /valid JSON path/u,
        ],
        [
          { ...baseRow, changes: [{ path: "$.members[1]", value: "null" }] },
          { span: 12, members: [{ area: 2 }, { area: 3 }] },
          true,
          /missing in snapshot/u,
        ],
        [
          { ...baseRow, changes: [{ path: "$.members[1].area", value: "7" }] },
          { span: 12, members: [{ area: 2 }] },
          true,
          /array slot/u,
        ],
        [
          { ...baseRow, changes: [{ path: "$.members[0].area", value: "7" }] },
          { span: 12, members: "bad" },
          true,
          /array slot/u,
        ],
        [
          { ...baseRow, changes: [{ path: "$.span.nested", value: "7" }] },
          { span: 12 },
          true,
          /not an object/u,
        ],
        [
          { ...baseRow, changes: [{ path: "file:extra.csv", value: "<file>" }] },
          { span: 12 },
          false,
          /log path/u,
        ],
        [
          { ...baseRow, changes: [{ path: "file:missing.csv", value: "<file>" }] },
          { span: 12 },
          true,
          /missing in probe snapshot/u,
        ],
      ] as const) {
        await expect(runReplay(row, ans, useLog)).rejects.toThrow(want);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("folds the audits since the last sound verdict, over every log of up to three audits", () => {
    const drafts = ["sound", "defects", "skipped"].map((verdict) => ({ verdict }));
    const logsUpTo = (length: number): (typeof drafts)[] =>
      length === 0
        ? [[]]
        : [[], ...drafts.flatMap((first) => logsUpTo(length - 1).map((rest) => [first, ...rest]))];
    const wrong: string[] = [];
    let checked = 0;
    for (const audits of logsUpTo(3)) {
      const events: LogEvent[] = audits.map(({ verdict }, index) => ({
        at: "",
        kind: "referee.draft",
        data: {
          session: "d-1",
          verdict,
          findings:
            verdict === "defects"
              ? [{ kind: "vacuous-pass", task: "t-1", probe: 1, reason: String(index) }]
              : [],
          summary: verdict,
          probeRows: [],
        },
      }));
      const counted = audits.flatMap((audit, index) =>
        audit.verdict === "skipped" ? [] : [{ ...audit, index }],
      );
      const open = counted.slice(counted.findLastIndex(({ verdict }) => verdict === "sound") + 1);
      const want = { audits: open.length, prior: open.map(({ index }) => [String(index)]) };
      const folded = persistedDraftDefects(events);
      const got = {
        audits: folded.audits,
        prior: folded.prior.map(({ findings }) => findings.map(({ reason }) => reason)),
      };
      checked += 1;
      if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(JSON.stringify({ audits, got, want }));
    }
    expect(checked).toBe(1 + 3 + 9 + 27);
    expect(wrong).toEqual([]);

    const afterAccepted: LogEvent[] = [
      {
        at: "",
        kind: "referee.draft",
        data: {
          session: "d-1",
          verdict: "defects",
          findings: [{ kind: "vacuous-pass", task: "t-1", probe: 1, reason: "old" }],
          summary: "defects",
          probeRows: [],
        },
      },
      { at: "", kind: "exam.drafted", data: { session: "d-1" } },
    ];
    expect(persistedDraftDefects(afterAccepted)).toEqual({
      audits: 0,
      sessionAudits: 0,
      prior: [],
      auditedChecks: new Set(),
      auditedItems: new Set(),
      checksDigest: null,
    });
  });
});

describe("draft audit on a check that throws", () => {
  it("accepts check-defect on the check a valid alternative makes throw, and only on that check", async () => {
    const checks = programs.get(JSON.stringify([SPAN]));
    if (checks === undefined) throw new Error("missing check program");
    const throwing: Verifier = async (_task, answer) =>
      asRecord(answer)?.span === -2
        ? { kind: "faulty", check: "span", reason: "the check threw" }
        : { kind: "pass", objective: 10 };
    const s = setup([
      writeAnswer({ span: -2, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      reviewCall({
        verdict: "defects",
        findings: [{ kind: "check-defect", task: "t-1", check: "other", probe: 1, reason: "wrong check" }],
        summary: "wrong check id",
      }),
      reviewCall({
        verdict: "defects",
        findings: [{ kind: "vacuous-pass", task: "t-1", probe: 1, reason: "a throw is no pass" }],
        summary: "wrong kind for a throw",
      }),
      reviewCall({
        verdict: "defects",
        findings: [{ kind: "check-defect", task: "t-1", check: "span", probe: 1, reason: "span=-2 throws" }],
        summary: "throwing check",
      }),
    ]);
    const res = await reviewDraft(s.reader, {
      session: "d-1",
      pass: 1,
      prompt: "Keep spans <= 12 m.",
      contract: CONTRACT,
      checks,
      verify: throwing,
      tasks: [TASK],
      controls: [CONTROL],
      notes: [],
      log: s.log,
    });
    expect(res.findings).toMatchObject([{ kind: "check-defect", check: "span", probe: 1 }]);
    expect(read(s.log).filter(({ kind }) => kind === "referee.draft.refused")).toHaveLength(2);
    expect(s.sent.join("\n")).toContain("made check span throw");

    const target = {
      contract: CONTRACT,
      tasks: [TASK],
      controls: [CONTROL],
    };
    expect(await replayDraftProbes(res, { ...target, verify: throwing })).toMatchObject({
      stillBroken: [expect.stringContaining("still reproduces")],
      unverified: [],
    });
    const otherThrow: Verifier = async (_task, answer) =>
      asRecord(answer)?.span === -2
        ? { kind: "faulty", check: "other", reason: "another check threw" }
        : { kind: "pass", objective: 10 };
    expect(await replayDraftProbes(res, { ...target, verify: otherThrow })).toMatchObject({
      stillBroken: [],
      verifiedFixed: [],
      unverified: [expect.stringContaining("check-defect on t-1")],
    });
    const vacuousOnThrow = await replayDraftProbes(
      {
        ...res,
        findings: [{ kind: "vacuous-pass", task: "t-1", probe: 1, reason: "vacuous" }],
      },
      { ...target, verify: throwing },
    );
    expect(vacuousOnThrow).toMatchObject({
      stillBroken: [],
      verifiedFixed: [],
      unverified: [expect.stringContaining("vacuous-pass on t-1")],
    });
    const mended: Verifier = async () => ({ kind: "pass", objective: 10 });
    expect((await replayDraftProbes(res, { ...target, verify: mended })).verifiedFixed).toHaveLength(1);
  });

  it("refuses check-defect on a throw from an answer the answer format already refuses", async () => {
    const checks = programs.get(JSON.stringify([SPAN]));
    if (checks === undefined) throw new Error("missing check program");
    const s = setup([
      writeAnswer({ span: "x", members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      reviewCall({
        verdict: "defects",
        findings: [
          { kind: "check-defect", task: "t-1", check: "span", probe: 1, reason: "a string span throws" },
        ],
        summary: "throwing check",
      }),
      reviewCall({ verdict: "sound", findings: [], summary: "nothing a campaign reaches" }),
    ]);
    const res = await reviewDraft(s.reader, {
      session: "d-1",
      pass: 1,
      prompt: "Keep spans <= 12 m.",
      contract: { ...CONTRACT, answerFormat: { type: "object", properties: { span: { type: "number" } } } },
      checks,
      verify: async (_task, answer) =>
        isNumber(asRecord(answer)?.span)
          ? { kind: "pass", objective: 10 }
          : { kind: "faulty", check: "span", reason: "the check threw" },
      tasks: [TASK],
      controls: [CONTROL],
      notes: [],
      log: s.log,
    });
    expect(res.findings).toEqual([]);
    expect(read(s.log).filter(({ kind }) => kind === "referee.draft.refused")).toHaveLength(1);
  });
});

describe("draft audit replay of an objective defect", () => {
  it("reproduces while the scored item stands, and leaves it to a fresh audit once the revision drops the item", async () => {
    const scored =
      (scores: Record<string, number>): Verifier =>
      async () => ({ kind: "pass", objective: 0.9, scores });
    const both = { accuracy: 0.9, report: 1 };
    const prior = {
      verdict: "defects" as const,
      summary: "report item reads keywords only",
      findings: [
        {
          kind: "objective-defect" as const,
          task: "t-1",
          item: "report",
          probe: 1,
          reason: "wrong report keeps report=1",
        },
      ],
      probes: [
        {
          id: 1,
          task: "t-1",
          changes: [{ path: SPAN, value: "13" }],
          texts: [],
          original: { kind: "pass" as const, objective: 0.9, scores: both },
          changed: { kind: "pass" as const, objective: 0.9, scores: both },
          moved: [],
        },
      ],
    };
    const target = {
      contract: { ...CONTRACT, objective: { quantity: "score", direction: "higher" as const } },
      tasks: [TASK],
      controls: [CONTROL],
    };
    expect(await replayDraftProbes(prior, { ...target, verify: scored(both) })).toMatchObject({
      stillBroken: [expect.stringContaining("still reproduces")],
      unverified: [],
    });
    expect(await replayDraftProbes(prior, { ...target, verify: scored({ report: 1 }) })).toMatchObject({
      stillBroken: [expect.stringContaining("still reproduces")],
    });
    expect(await replayDraftProbes(prior, { ...target, verify: scored({ accuracy: 0.9 }) })).toMatchObject({
      stillBroken: [],
      verifiedFixed: [],
      unverified: [expect.stringContaining("objective-defect on t-1")],
    });
    const scalar: Verifier = async () => ({ kind: "pass", objective: 0.9 });
    expect(await replayDraftProbes(prior, { ...target, verify: scalar })).toMatchObject({
      unverified: [expect.stringContaining("objective-defect on t-1")],
    });
    for (const [changed, fixed] of [
      [0.995, false],
      [0.98, true],
      [0.5, true],
    ] as const) {
      const fix: Verifier = async (_task, answer) => ({
        kind: "pass",
        objective: 0.9,
        scores: { accuracy: 0.9, report: asRecord(answer)?.span === 12 ? 1 : changed },
      });
      const replay = await replayDraftProbes(prior, { ...target, verify: fix });
      expect([replay.stillBroken.length, replay.verifiedFixed.length]).toEqual(fixed ? [0, 1] : [1, 0]);
    }
  });

  it("admits an objective-defect only on a scored item its own probe left standing", async () => {
    const checks = programs.get(JSON.stringify([SPAN]));
    if (checks === undefined) throw new Error("missing check program");
    const finding = (item?: string) => ({
      verdict: "defects",
      findings: [
        {
          kind: "objective-defect",
          task: "t-1",
          ...keyIfDefined("item", item),
          probe: 1,
          reason: "span=13 scores",
        },
      ],
      summary: item === undefined || item === "" ? "unnamed" : item,
    });
    const s = setup([
      writeAnswer({ span: 13, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      reviewCall(finding("report")),
      reviewCall(finding("missing")),
      reviewCall(finding("toString")),
      reviewCall(finding("")),
      reviewCall(finding()),
      reviewCall(finding("accuracy")),
    ]);
    const itemScores: Verifier = async (_task, answer) => ({
      kind: "pass",
      objective: 0.9,
      scores: { accuracy: 0.9, report: asRecord(answer)?.span === 12 ? 1 : 0.5 },
    });
    const res = await reviewDraft(s.reader, {
      session: "d-1",
      prompt: "Keep spans <= 12 m.",
      contract: { ...CONTRACT, objective: { quantity: "score", direction: "higher" as const } },
      checks,
      verify: itemScores,
      tasks: [TASK],
      controls: [CONTROL],
      notes: [],
      priorFindings: [],
      log: s.log,
    });
    expect(res.findings).toMatchObject([{ item: "accuracy" }]);
    expect(read(s.log).filter(({ kind }) => kind === "referee.draft.refused")).toHaveLength(4);
  });

  it("allows sound on a multi-item code rubric without forcing a probe per code item", async () => {
    const checks = programs.get(JSON.stringify([SPAN]));
    if (checks === undefined) throw new Error("missing check program");
    const multiVerify: Verifier = async (_task, answer) => {
      const span = asRecord(answer)?.span;
      const report = span === 13 ? 0.5 : 1;
      const accuracy = span === 14 ? 0.4 : 0.9;
      return { kind: "pass", objective: 0.5 * (accuracy + report), scores: { accuracy, report } };
    };
    const multiContract = {
      ...CONTRACT,
      objective: {
        quantity: "score",
        direction: "higher" as const,
        scale: "unit" as const,
        items: [
          { id: "accuracy", weight: 1 },
          { id: "report", weight: 1 },
        ],
      },
    };
    const s = setup([
      writeAnswer({ span: 13, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      reviewCall({ verdict: "sound", findings: [], summary: "checked code and probed" }),
    ]);
    const res = await reviewDraft(s.reader, {
      session: "d-1",
      pass: 1,
      prompt: "Keep spans <= 12 m.",
      contract: multiContract,
      checks,
      verify: multiVerify,
      tasks: [TASK],
      controls: [CONTROL],
      notes: [],
      log: s.log,
    });
    expect(res.verdict).toBe("sound");
    expect(read(s.log).filter(({ kind }) => kind === "referee.draft.refused")).toHaveLength(0);
  });
});

describe("hand-label agreement", () => {
  const at = "2026-10-08T00:00:00.000Z";
  const ruled = (solve: string, decision: string) => ({
    at,
    kind: FINDING,
    data: { solve, ruling: decision },
  });
  const events = [
    ruled("a", "unclear"),
    ruled("a", "check-defect"),
    ruled("b", "solver-fail"),
    ruled("c", "solver-fail"),
    ruled("d", "check-defect"),
    ruled("e", "unclear"),
  ];
  const labels = new Map([
    ["a", "check-defect"],
    ["b", "check-defect"],
    ["c", "solver-fail"],
    ["d", "solver-fail"],
    ["e", "solver-fail"],
  ] as const);

  it("scores last rulings against hand labels and enforces the 30-label clearing bar", () => {
    const measured = agreement(events, labels);
    expect(measured.table["check-defect"]).toEqual({ "solver-fail": 1, "check-defect": 1, unclear: 0 });
    expect(measured.table["solver-fail"]).toEqual({ "solver-fail": 1, "check-defect": 1, unclear: 1 });
    expect(measured).toMatchObject({
      caught: 0.5,
      unclearEarned: 1,
      unruled: [],
      specific: { "solver-fail": 2 / 5, "check-defect": 2 / 4, unclear: 0 },
    });
    expect(measured.voided).toBeCloseTo(2 / 3);
    expect(measured.observed).toBeCloseTo(2 / 5);
    expect(measured.kappa).toBeCloseTo(0);
    expect(measured.pabak).toBeCloseTo(0.1);
    const nonZeroKappa = agreement(
      [
        ruled("k1", "solver-fail"),
        ruled("k2", "solver-fail"),
        ruled("k3", "check-defect"),
        ruled("k4", "check-defect"),
      ],
      new Map([
        ["k1", "solver-fail"],
        ["k2", "solver-fail"],
        ["k3", "check-defect"],
        ["k4", "solver-fail"],
      ] as const),
    );
    expect(nonZeroKappa.kappa).toBeCloseTo(0.5);
    expect(VERDICT_BAR).toEqual({ caught: 0.75, voided: 0.1 });
    expect(agreement(events, new Map([["e", "check-defect"]] as const)).caught).toBe(1);
    expect(agreement(events, new Map())).toMatchObject({ observed: null, kappa: null, pabak: null });
    expect(agreement(events, new Map([["c", "solver-fail"]] as const))).toMatchObject({
      specific: { "solver-fail": 1, "check-defect": null, unclear: null },
      unclearEarned: null,
      observed: 1,
      kappa: null,
      pabak: 1,
    });

    const times = [0, 1, 2, 3, 4, 5];
    const many = times.flatMap((n) =>
      events.map((e) => ({ ...e, data: { ...e.data, solve: `${e.data.solve}${String(n)}` } })),
    );
    const thirty = new Map(
      times.flatMap((n) => [...labels].map(([k, v]) => [`${k}${String(n)}`, v] as const)),
    );
    const full = agreement(many, thirty);
    for (const [caught, voided, expected] of [
      [0.5, 0.7, true],
      [0.5, 2 / 3, true],
      [0.5, 0.4, false],
      [0.8, 0.7, false],
      [0.5, 0.1, false],
    ] as const) {
      expect(clears(full, { caught, voided })).toBe(expected);
    }
    expect(
      clears(agreement(many, new Map([...thirty].filter(([k]) => k !== "c0"))), { caught: 0, voided: 1 }),
    ).toBe(false);
    expect(
      clears(agreement(many, new Map([...thirty, ["z", "solver-fail"]])), { caught: 0, voided: 1 }),
    ).toBe(false);
    const ten = Array.from({ length: 10 }, (_, n) => n);
    const tenfold = ten.flatMap((n) =>
      events.map((e) => ({ ...e, data: { ...e.data, solve: `${e.data.solve}${String(n)}` } })),
    );
    const fifty = new Map(ten.flatMap((n) => [...labels].map(([k, v]) => [`${k}${String(n)}`, v] as const)));
    const defects = [...fifty].flatMap(([k, v]) => (v === "check-defect" ? [k] : []));
    const keepDefects = (kept: number) =>
      new Map([...fifty].filter(([k]) => !defects.slice(kept).includes(k)));
    expect(clears(agreement(tenfold, keepDefects(8)), { caught: 0, voided: 1 })).toBe(true);
    expect(clears(agreement(tenfold, keepDefects(7)), { caught: 0, voided: 1 })).toBe(false);
    const noDefects = agreement(many, new Map([...thirty].filter(([, v]) => v === "solver-fail")));
    expect(noDefects.caught).toBeNull();
    expect(clears(noDefects, { caught: 0, voided: 1 })).toBe(false);

    expect(unclearReport(agreement(events, new Map([["c", "solver-fail"]] as const)))).toBeNull();
    const unclearOf = (earnedCount: number, defectCount: number) => {
      const total = earnedCount + defectCount;
      const evs = Array.from({ length: total }, (_, i) => ruled(`u-${String(i)}`, "unclear"));
      const lbls = new Map(
        Array.from(
          { length: total },
          (_, i) => [`u-${String(i)}`, i < earnedCount ? "solver-fail" : "check-defect"] as const,
        ),
      );
      return unclearReport(agreement(evs, lbls));
    };
    expect(unclearOf(1, 3)).toBeNull();
    expect(unclearOf(2, 5)).toContain("2 of the Auditor's 7 unclear");
  });

  it("parses settled pass labels and clears at 20 decided labels with at most 10% wrong", () => {
    const parsed = settledPassLabels([
      {
        at: "2026-11-22T00:00:00Z",
        kind: "comparison.reported",
        data: {
          session: "g-1",
          settled: { passes: { p1: "sound", p2: "wrong", p3: "unclear", p4: "ignored" } },
        },
      },
    ]);
    expect([...parsed.entries()]).toEqual([
      ["p1", "sound"],
      ["p2", "wrong"],
      ["p3", "unclear"],
    ]);
    expect(passAgreement(parsed)).toEqual({
      counts: { sound: 1, wrong: 1, unclear: 1 },
      total: 3,
      decided: 2,
      wrongRate: 0.5,
      clears: false,
    });
    expect(passAgreement(new Map())).toEqual({
      counts: { sound: 0, wrong: 0, unclear: 0 },
      total: 0,
      decided: 0,
      wrongRate: null,
      clears: false,
    });
    const mk = (s: number, w: number, u: number) =>
      new Map([
        ...Array.from({ length: s }, (_, i) => [`s-${String(i)}`, "sound" as const] as const),
        ...Array.from({ length: w }, (_, i) => [`w-${String(i)}`, "wrong" as const] as const),
        ...Array.from({ length: u }, (_, i) => [`u-${String(i)}`, "unclear" as const] as const),
      ]);
    expect(passAgreement(mk(19, 0, 0)).clears).toBe(false);
    expect(passAgreement(mk(8, 2, 10))).toMatchObject({
      total: 20,
      decided: 10,
      wrongRate: 0.2,
      clears: false,
    });
    expect(passAgreement(mk(18, 2, 0))).toMatchObject({
      total: 20,
      decided: 20,
      wrongRate: 0.1,
      clears: true,
    });
    expect(passAgreement(mk(17, 3, 0))).toMatchObject({
      total: 20,
      decided: 20,
      wrongRate: 0.15,
      clears: false,
    });
  });
});
