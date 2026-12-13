import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import type { AgentTool } from "../src/agent/session.ts";
import {
  agreement,
  clears,
  passAgreement,
  settledPassLabels,
  unclearReport,
  VERDICT_BAR,
} from "../src/audit/agreement.ts";
import { type AuditorConfig, auditRejection } from "../src/audit/auditor.ts";
import { persistedDraftDefects, replayDraftProbes, reviewDraft } from "../src/audit/draft-audit.ts";
import type { DraftAuditCase } from "../src/audit/draft-audit.ts";
import {
  inAuditWorkspace,
  probeCandidateDigest,
  reaches,
  replayProbeRow,
  verifyDirTool,
} from "../src/audit/probe.ts";
import type { DraftProbeRow, ProbeRow } from "../src/audit/probe.ts";
import { type AnswerFile, keepAnswerFiles, shownFiles, textFiles } from "../src/kernel/answer-files.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { append, type EventKind, type LogEvent, read } from "../src/kernel/log.ts";
import { billedBetween } from "../src/kernel/meter.ts";
import { Cancellation } from "../src/kernel/solve.ts";
import { unfinished } from "../src/kernel/trace.ts";
import type { Task, Verifier, VerifyResult } from "../src/kernel/verify.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { asRecord, isNumber, isString, type JsonObject } from "../src/meta/json-shape.ts";
import { keyIfDefined } from "../src/meta/optional-key.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { storedZip } from "../src/meta/zip.ts";
import { osIsolationSupport } from "../src/sandbox/base.ts";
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
const CONTROL = { taskId: "t-1", answer: ANSWER, refusedBy: null };
const SPAN = "$.span";
const AREA = "$.members[0].area";
const BOOK = "file:book.xlsx";
const MEMBER = `${BOOK}/xl/sharedStrings.xml`;
const FINDING: EventKind = "referee.finding";
const UNSETTLED = { ruling: "unclear", reason: "Not settled.", probes: [] };
const TOOL_USE = { stopReason: "toolUse" } as const;

const scratch = mkdtempSync(join(tmpdir(), "ana-review-"));
const programs = new Map<string, string>();
let seq = 0;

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
const verifyTask = (task: string, extra: JsonObject = {}) =>
  callTool("verify_dir", { task, expect: "compliant", ...extra });
const checksFor = (key = JSON.stringify([SPAN])) => {
  const checks = programs.get(key);
  if (checks === undefined) throw new Error(`missing check program ${key}`);
  return checks;
};
const refusedIn = (log: string, kind: "referee.refused" | "referee.draft.refused" = "referee.refused") =>
  read(log).filter((event) => event.kind === kind);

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
  key = JSON.stringify([SPAN]),
  seeded: "answer" | "empty" = "answer",
) {
  const checks = checksFor(key);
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
  seq += 1;
  const log = join(scratch, `reading-${String(seq)}.jsonl`);
  const record = (kind: EventKind, data: JsonObject) => append(log, kind, data);
  if (seeded === "answer") {
    record("task.proposed", { taskId: TASK.taskId, version: "v-1" });
    record("verdict", { solve: "s-1", task: TASK.taskId, answer: ANSWER, kind: "fail", blocking: ["span"] });
  }
  const fail = (over: Partial<Parameters<typeof auditRejection>[1]> = {}) => ({
    solve: "s-1",
    task: TASK,
    contract: CONTRACT,
    checks,
    verify,
    log,
    ...over,
  });
  const draftCase = (over: Partial<DraftAuditCase> = {}): DraftAuditCase => ({
    session: "d-1",
    pass: 1,
    prompt: "Keep spans <= 12 m.",
    contract: CONTRACT,
    checks,
    verify,
    tasks: [TASK],
    controls: [CONTROL],
    notes: [],
    log,
    ...over,
  });
  return { checks, log, reader, sent, record, calls: () => sent.length, fail, draftCase };
}

describe("verify_dir workspace probes", () => {
  it("enforces JSON/file diffs, unchanged baselines, probes/ subdirs, work resets, 16-probe cap, and archive previews", async () => {
    const checks = checksFor();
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
        expect(JSON.stringify((await invoke(tool, {})).output)).toContain(
          "baseline (work/ unchanged, 0 probes used):",
        );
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
        expect([
          reaches("$", [SPAN]),
          reaches(SPAN, ["$"]),
          reaches(MEMBER, [BOOK]),
          reaches("file:a.csv", ["file:a.csv"]),
          reaches("file:a.csv/x", ["file:a.csv"]),
          reaches("file:ab.csv", ["file:a.csv"]),
        ]).toEqual([false, true, true, true, true, false]);

        mkdirSync(join(ws.cwd, "probes/p1"), { recursive: true });
        writeFileSync(
          join(ws.cwd, "probes/p1/answer.json"),
          JSON.stringify({ span: 9, members: [{ area: 3 }] }),
        );
        expect(JSON.stringify((await invoke(tool, { dir: "p1" })).output)).not.toContain(
          "work/ reset to original",
        );
        for (const badDir of ["../case", ".", "probes/"]) {
          await expect(invoke(tool, { dir: badDir })).rejects.toThrow("must lie inside probes/");
        }
        await expect(invoke(tool, { dir: "missing" })).rejects.toThrow("does not exist under probes/");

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

    let originalCalls = 0;
    const measured: Verifier = async (_task, answer) => {
      const span = asRecord(answer)?.span;
      if (span === 12) {
        originalCalls += 1;
        if (originalCalls === 1) return { kind: "non-result", reason: "transient" };
      }
      return isNumber(span) && span <= 12
        ? { kind: "pass", objective: span }
        : { kind: "fail", blocking: ["span"] };
    };
    const multiRows: DraftProbeRow[] = [];
    const emptyChecks = join(scratch, "empty-checks");
    mkdirSync(emptyChecks, { recursive: true });
    await inAuditWorkspace(
      {
        id: "verify-multi",
        checks,
        contract: CONTRACT,
        targets: [{ slot: TASK.taskId, task: TASK, answer: ANSWER, files: [] }],
        singleSlot: false,
        previous: { checks: emptyChecks, contract: CONTRACT, tasks: [TASK], summary: null },
      },
      async (ws) => {
        expect(readFileSync(join(ws.cwd, "case/changes.diff"), "utf8")).toContain(
          "+++ curr/checks/evaluator.ts",
        );
        const tool = verifyDirTool({
          cwd: ws.cwd,
          verify: measured,
          targets: [{ slot: TASK.taskId, task: TASK, answer: ANSWER, files: [] }],
          singleSlot: false,
          onRow: (task, row) => {
            multiRows.push({ task: task.taskId, ...row });
          },
          used: () => multiRows.length,
        });
        const checkArgs = (args: JsonObject) => {
          validateToolArguments(tool, { type: "toolCall", id: "", name: tool.name, arguments: args });
        };
        expect(() => checkArgs({ task: "t-1" })).toThrow("expect");
        expect(() => checkArgs({ task: "t-1", expect: "bogus" })).toThrow("expect");
        for (const expectKind of ["compliant", "violation", "degraded"] as const) {
          expect(() => checkArgs({ task: "t-1", expect: expectKind })).not.toThrow();
        }
        await expect(invoke(tool, { task: "missing", expect: "compliant" })).rejects.toThrow("unknown task");
        await expect(invoke(tool, { task: "t-1" })).rejects.toThrow(
          'verify_dir requires expect: "compliant", "violation", or "degraded"',
        );
        await expect(invoke(tool, { task: "t-1", expect: "bogus" })).rejects.toThrow(
          'verify_dir requires expect: "compliant", "violation", or "degraded"',
        );
        for (const [span, expectKind] of [
          [9, "degraded"],
          [20, "violation"],
        ] as const) {
          writeFileSync(
            join(ws.cwd, "work/t-1/answer.json"),
            JSON.stringify({ span, members: [{ area: 3 }] }),
          );
          const out = await invoke(tool, { task: "t-1", expect: expectKind });
          if (span === 9) {
            expect(JSON.stringify(out.output)).toContain("objective 9");
            expect(JSON.stringify(out.output)).toContain("probe 1 (degraded):");
          }
        }
        await invoke(tool, { task: "t-1", expect: "compliant" });
        expect(originalCalls).toBe(2);
        expect(multiRows.map((r) => [r.task, r.expect, r.changed.kind])).toEqual([
          ["t-1", "degraded", "pass"],
          ["t-1", "violation", "fail"],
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

describe("rejection adjudication and host shortcuts", () => {
  it("settles missing answers, format faults, and non-reproducing replays without calling the model", async () => {
    const empty = setup([], JSON.stringify([SPAN]), "empty");
    await expect(auditRejection(empty.reader, empty.fail())).rejects.toThrow("has no answer on record");
    expect([empty.calls(), read(empty.log).length]).toEqual([0, 0]);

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

  it("stages check program, hidden task JSON, and same-task accepted answers and settles grounded rulings", async () => {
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
    expect(await auditRejection(s.reader, s.fail())).toEqual({
      ruling: "check-defect",
      check: "span",
      rule: null,
      field: null,
      reason: "R1 allows 12; the check stops at 10.",
      probes: [1],
    });
    expect(refusedIn(s.log)).toHaveLength(0);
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
      [ruling({ ruling: "check-defect", check: "span", reason: "Independent.", probes: [] })],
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
    for (const row of [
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
    ] satisfies JsonObject[]) {
      peer.record("referee.finding", { task: "t-0", ...row });
    }
    peer.record("comparison.reported", {
      session: "g-0",
      settled: { labels: { "s-label-only": "check-defect", "s-overturned": "solver-fail" } },
    });
    await auditRejection(peer.reader, peer.fail());
    expect(peer.sent[1]).toContain(", case/accepted/");
    expect(peer.sent[1]).toContain("Prior check-defect rulings");
    expect(peer.sent[1]).toContain("span (1).");
    expect(peer.sent[2]).toContain(String.raw`\"span\":9`);
    expect(peer.sent[2]).not.toContain(String.raw`\"span\":1`);

    const ws = setup([ruling(UNSETTLED)], "files");
    const wsOrig = keepAnswerFiles(ws.log, [
      { path: "out.bin", base64: Buffer.from([0xff, 0xfe, 0x00, 0x01]).toString("base64") },
    ]);
    const wsAcc = keepAnswerFiles(ws.log, [
      { path: "out.bin", base64: Buffer.from([0xff, 0xfe, 0x00, 0x02]).toString("base64") },
    ]);
    ws.record("verdict", {
      solve: "s-ws",
      task: "t-1",
      answer: { files: ["out.bin"] },
      files: wsOrig.map((file) => ({ ...file })),
      kind: "fail",
      blocking: ["span"],
    });
    ws.record("verdict", {
      solve: "s-ws-ok",
      task: "t-1",
      answer: { files: ["out.bin"] },
      files: wsAcc.map((file) => ({ ...file })),
      kind: "pass",
    });
    const wsContract: Contract = {
      conventions: CONTRACT.conventions,
      rules: CONTRACT.rules,
      scope: CONTRACT.scope,
    };
    await auditRejection(
      ws.reader,
      ws.fail({
        solve: "s-ws",
        contract: wsContract,
        verify: async () => ({ kind: "fail", blocking: ["span"] }),
      }),
    );
    expect(ws.sent[0]).toContain("case/original/ (out.bin), case/original-extracted/");
    expect(ws.sent[0]).toContain("case/accepted/, case/accepted-extracted/");
    expect(ws.sent[0]).toContain("Edit work/ and call verify_dir.");
  });

  it("enforces evidence gates on solver-fail, check-defect, coupled edits, and answerFormat walls", async () => {
    const earned = (rest: JsonObject) =>
      ruling({ ruling: "solver-fail", reason: "Over the limit.", probes: [], ...rest });
    const badEarned: [JsonObject, RegExp][] = [
      [{}, /rule.*R1/u],
      [{ rule: "R9", field: SPAN }, /rule.*R1/u],
      [{ rule: "R1", field: "$.depth" }, /exists.*answer/u],
      [{ rule: "R1", field: AREA }, /R1.*\$\.members\[0\]\.area/u],
    ];
    const s = setup([
      ...badEarned.map(([row]) => earned(row)),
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
    const refused = refusedIn(s.log);
    expect(refused.map(({ data }) => [data.solve, data.task])).toEqual(copies(4, ["s-1", "t-1"]));
    for (const [i, { data }] of refused.entries()) {
      expect(data.why).toMatch(badEarned[i]?.[1] ?? /missing/u);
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
    expect(refusedIn(gate.log).map(({ data }) => data.why)).toEqual([
      matching(/solver-fail.*\$\.span.*R1.*refusal/u),
      matching(/refusing checks.*span/u),
      matching(/probe that moved span off its refusal/u),
    ]);

    const coupledAnswer = { left: `${"x".repeat(4001)}bad`, right: `${"x".repeat(4001)}bad` };
    const coupled = setup(
      [
        callTool("edit", { path: "work/answer.json", oldText: 'bad","right"', newText: 'good","right"' }),
        verifySingle(),
        ruling({ ruling: "solver-fail", rule: "R1", field: "$", reason: "Both.", probes: [1] }),
        writeAnswer({ left: `${"x".repeat(4001)}good`, right: `${"x".repeat(4001)}good` }),
        verifySingle(),
        ruling({ ruling: "solver-fail", rule: "R1", field: "$", reason: "Both.", probes: [2] }),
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
    expect(
      await auditRejection(
        coupled.reader,
        coupled.fail({
          verify: async (_t, given) => {
            const rec = asRecord(given);
            return [rec?.left, rec?.right].every((v) => isString(v) && v.endsWith("good"))
              ? { kind: "pass" }
              : { kind: "fail", blocking: ["span"] };
          },
        }),
      ),
    ).toMatchObject({ ruling: "solver-fail", field: "$", probes: [2] });
    expect(refusedIn(coupled.log)).toHaveLength(1);
    expect(coupledAnswer.left).toEndWith("bad");

    const typed = { ...CONTRACT, answerFormat: { type: "object", properties: { span: { type: "number" } } } };
    const badForm = setup([
      writeAnswer({ span: "12", members: [{ area: 3 }] }),
      verifySingle(),
      ruling({ ruling: "check-defect", check: "span", reason: "Text passes.", probes: [1] }),
      ruling(UNSETTLED),
    ]);
    expect(await auditRejection(badForm.reader, badForm.fail({ contract: typed }))).toMatchObject({
      ruling: "unclear",
    });
    expect(refusedIn(badForm.log)).toHaveLength(1);
  });

  it("handles deliverable text normalization, nested paths, archive members, and timeout/error/kill exits", async () => {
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
    expect(
      await auditRejection(
        s.reader,
        s.fail({
          verify: async (_t, _a, _sig, files) => {
            seen.push(files);
            return files?.[0]?.text === "good" ? { kind: "pass" } : { kind: "fail", blocking: ["span"] };
          },
        }),
      ),
    ).toMatchObject({ ruling: "solver-fail", field: "file:report.txt", probes: [2] });
    expect(refusedIn(s.log)).toHaveLength(1);
    expect(seen.slice(0, 2)).toEqual([textFile, textFile]);
    expect(s.sent[0]).toContain("reads file:$");
    expect(s.sent[0]).not.toContain("YmFk");

    const nested = setup(
      [
        callTool("write", { path: "work/deliverables/deliverables/report.txt", content: "good" }),
        verifySingle(),
        ruling({
          ruling: "solver-fail",
          rule: "R1",
          field: "file:deliverables/report.txt",
          reason: "Nested.",
          probes: [1],
        }),
      ],
      "files",
    );
    nested.record("verdict", {
      solve: "s-1",
      task: TASK.taskId,
      answer: ANSWER,
      files: keepAnswerFiles(nested.log, [
        { path: "deliverables/report.txt", base64: "YmFk", text: "bad" },
      ]).map((f) => ({ ...f })),
      kind: "fail",
      blocking: ["span"],
    });
    expect(
      await auditRejection(
        nested.reader,
        nested.fail({
          verify: async (_t, _a, _sig, files) =>
            files?.[0]?.text === "good" ? { kind: "pass" } : { kind: "fail", blocking: ["span"] },
        }),
      ),
    ).toMatchObject({ ruling: "solver-fail", field: "file:deliverables/report.txt", probes: [1] });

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
            ruling({ ruling: "solver-fail", rule: "R1", field, reason: "Label.", probes: [1] }),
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
        expect(
          await auditRejection(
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
          ),
        ).toMatchObject({ ruling: "solver-fail", field, probes: [1] });
        expect(refusedIn(z.log)).toHaveLength(1);
        expect(given.at(-1)?.[0]?.entries?.[1]).toEqual({
          path: "xl/worksheets/sheet1.xml",
          text: "<v>bad</v>",
        });
        expect(z.sent[0]).not.toContain(book);
      }
    }

    const wall = setup([
      writeAnswer({ span: 10, members: [{ area: 3 }] }),
      verifySingle(),
      ruling({ ruling: "solver-fail", rule: "R1", field: SPAN, reason: "Late.", probes: [1] }),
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
    expect([runs, signals.at(-1)?.aborted]).toEqual([2, true]);
    expect(read(wall.log).at(-1)?.data).toMatchObject({ walled: true, ruling: "unclear" });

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
  const vacuousVerify: Verifier = async (_task, answer) =>
    asRecord(answer)?.span === -1 ? { kind: "fail", blocking: ["span"] } : { kind: "pass", objective: 10 };
  const objectiveContract = { ...CONTRACT, objective: { quantity: "score", direction: "lower" as const } };
  const csvFiles = textFiles([{ path: "results.csv", text: "a,b\n1,2\n" }]);
  const badDefect = (finding: JsonObject, summary: string) =>
    reviewCall({ verdict: "defects", findings: [{ task: "t-1", ...finding }], summary });

  it("enforces Pass 1 probe/rule/item evidence gates, Pass 2 diff & baseline staging, and fail-open skips", async () => {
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
        findings: [{ kind: "vacuous-pass", task: "t-1", rule: "R1", probe: 1, reason: "contradiction" }],
        summary: "bad sound",
      }),
      reviewCall({ verdict: "defects", findings: [], summary: "empty" }),
      badDefect({ kind: "vacuous-pass", rule: "R1", probe: 1, reason: "no probe yet" }, "missing probe"),
      writeAnswer({ span: 999, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1", { expect: "degraded" }),
      writeAnswer({ span: -1, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1", { expect: "compliant" }),
      callTool("write", { path: "work/t-1/deliverables/results.csv", content: "" }),
      verifyTask("t-1", { expect: "violation" }),
      badDefect({ kind: "vacuous-pass", task: "t-2", rule: "R1", probe: 1, reason: "wrong task" }, "task"),
      badDefect({ kind: "vacuous-pass", rule: "R1", probe: 2, reason: "actually failed" }, "fail"),
      badDefect({ kind: "vacuous-pass", probe: 3, reason: "missing rule" }, "no rule"),
      badDefect({ kind: "vacuous-pass", rule: "R99", probe: 3, reason: "unknown rule" }, "bad rule"),
      badDefect({ kind: "objective-defect", probe: 2, reason: "failed probe" }, "obj fail"),
      badDefect(
        { kind: "objective-defect", item: "report", probe: 2, reason: "failed item" },
        "obj item fail",
      ),
      badDefect({ kind: "objective-defect", item: "report", probe: 1, reason: "scalar item" }, "scalar"),
      badDefect({ kind: "vacuous-pass", rule: "R1", item: "report", probe: 3, reason: "item off" }, "off"),
      badDefect(
        { kind: "vacuous-pass", rule: "R1", check: "span", probe: 3, reason: "check off" },
        "check off",
      ),
      badDefect({ kind: "check-defect", probe: 1, reason: "actually passed" }, "pass"),
      badDefect({ kind: "check-defect", probe: 2, reason: "missing check" }, "no check"),
      badDefect({ kind: "check-defect", check: "other", probe: 2, reason: "wrong check" }, "bad check"),
      badDefect(
        { kind: "check-defect", check: "span", rule: "R1", probe: 2, reason: "rule off" },
        "rule off",
      ),
      reviewCall({
        verdict: "defects",
        findings: [
          { kind: "vacuous-pass", task: "t-1", rule: "R1", probe: 3, reason: "empty csv passes" },
          { kind: "check-defect", task: "t-1", check: "span", probe: 2, reason: "span=-1 blocked" },
          { kind: "objective-defect", task: "t-1", probe: 1, reason: "span=999 scored 10" },
        ],
        summary: "three findings",
      }),
    ]);
    const target = s.draftCase({
      contract: { ...CONTRACT, objective: { quantity: "score", direction: "higher" } },
      verify: vacuousVerify,
      controls: [{ ...CONTROL, files: csvFiles }],
      notes: ["note-1"],
      priorFindings: ["prior-finding-1"],
    });
    const res = await reviewDraft(s.reader, target);
    expect([res.verdict, res.findings.length, res.probes.length]).toEqual(["defects", 3, 3]);
    expect(res.probes[2]?.texts).toEqual([
      { path: "file:results.csv", was: { lines: 2, bytes: 8 }, now: { lines: 0, bytes: 0 } },
    ]);
    const refused = refusedIn(s.log, "referee.draft.refused");
    expect(refused).toHaveLength(16);
    expect(refused.every(({ data }) => data.pass === 1)).toBe(true);
    for (const needle of [
      "published rule id from contract.rules",
      "only a vacuous-pass names a rule id",
      "only a check-defect names a check id",
      "has a single scalar objective with no named score items: omit item",
      "probe 2's changed answer to pass and keep its report score",
    ]) {
      expect(refused.some(({ data }) => isString(data.why) && data.why.includes(needle))).toBe(true);
    }
    expect(
      read(s.log).filter(
        ({ kind, data }) =>
          kind === "referee.call" &&
          isString(data.text) &&
          /\[Turn 1 of 36, \d+:\d{2} of 12:00 used/u.test(data.text),
      ),
    ).toHaveLength(1);
    expect([unfinished(read(s.log)), billedBetween(read(s.log), 0) >= 0]).toEqual([[], true]);
    expect(s.sent[0]).toContain("note-1");
    expect(s.sent[0]).toContain("prior-finding-1");
    expect(s.sent[1]).toContain(String.raw`a,b\n1,2\n`);

    const [persisted] = persistedDraftDefects(read(s.log)).prior;
    if (persisted === undefined) throw new Error("expected persisted defect audit");
    const fixedVerify: Verifier = async (_task, answer, _sig, files) =>
      (files ?? []).find((f) => f.path === "results.csv")?.text === ""
        ? { kind: "fail", blocking: ["files"] }
        : { kind: "pass", objective: asRecord(answer)?.span === 999 ? 50 : 10 };
    const replayWith = (v: Verifier) =>
      replayDraftProbes(persisted, {
        contract: objectiveContract,
        verify: v,
        tasks: [TASK],
        controls: target.controls,
        log: s.log,
      });
    expect(await replayWith(vacuousVerify)).toMatchObject({
      stillBroken: copies(3, expect.any(String)),
      verifiedFixed: [],
      unverified: [],
    });
    expect(await replayWith(fixedVerify)).toMatchObject({
      stillBroken: [],
      verifiedFixed: copies(3, expect.any(String)),
      unverified: [],
    });
    expect(await replayWith(async () => ({ kind: "non-result", reason: "down" }))).toMatchObject({
      stillBroken: [],
      verifiedFixed: [],
      unverified: copies(3, expect.any(String)),
    });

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
    const bigTail = "DRAFT_AUDIT_TAIL_999";
    const bigCsv = `id,x\n${"1,abcdefghij0123456789\n".repeat(1200)}999,${bigTail}\n`;
    let verifiedInputLen = 0;
    const task2: Task = {
      taskId: "t-2",
      family: "arch",
      publicInput: { load: 8 },
      hidden: { limit: CANARY },
    };
    const control2 = { taskId: "t-2", answer: ANSWER, files: csvFiles, refusedBy: null };
    const pass2 = setup([
      fauxAssistantMessage(
        [
          fauxToolCall("read", { path: "case/changes.diff" }),
          fauxToolCall("read", { path: "case/t-1/baseline/deliverables/baseline-only.txt" }),
          fauxToolCall("read", { path: "case/t-1/input/inputs/big.csv", offset: 1200, limit: 10 }),
        ],
        TOOL_USE,
      ),
      writeAnswer({ span: -1, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1", { expect: "violation" }),
      reviewCall({ verdict: "sound", findings: [], summary: "no degraded probes yet" }),
      writeAnswer({ span: 15, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1", { expect: "degraded" }),
      writeAnswer({ span: 15, members: [{ area: 3 }] }, "t-2"),
      verifyTask("t-2", { expect: "degraded" }),
      reviewCall({ verdict: "sound", findings: [], summary: "verified revision" }),
    ]);
    const pass2Res = await reviewDraft(
      pass2.reader,
      pass2.draftCase({
        pass: 2,
        contract: objectiveContract,
        tasks: [{ ...TASK, publicInput: { files: [{ path: "inputs/big.csv", text: bigCsv }] } }, task2],
        controls: [baselineControl, { ...CONTROL, files: csvFiles }, control2],
        verifiedFixed: ["vacuous-pass on t-1, probe #1: fixed"],
        previous: {
          checks: pass2.checks,
          contract: { ...CONTRACT, conventions: `Old units.\n${"x".repeat(25_000)}` },
          tasks: [TASK, { ...TASK, taskId: "t-removed" }],
          summary: "prior pass found hole",
          toolsDigest: "old-tools-digest",
        },
        verify: async (task, answer, signal, files) => {
          const rawFiles = asRecord(task.publicInput)?.files;
          const first = asRecord(Array.isArray(rawFiles) ? rawFiles[0] : null);
          if (isString(first?.text)) verifiedInputLen = first.text.length;
          const span = asRecord(answer)?.span;
          if (isNumber(span) && span > 12) return { kind: "pass", objective: span };
          return vacuousVerify(task, answer, signal, files);
        },
      }),
    );
    expect(pass2Res.verdict).toBe("sound");
    expect(refusedIn(pass2.log, "referee.draft.refused")).toHaveLength(1);
    expect(refusedIn(pass2.log, "referee.draft.refused")[0]?.data.why).toContain('expect: "degraded"');
    expect(pass2.sent[0]).toContain("case/changes.diff");
    expect(pass2.sent[0]).toContain("baseline in case/t-1/baseline/");
    expect(pass2.sent[0]).not.toContain("baseline-only.txt");
    expect(pass2.sent[0]).not.toContain(bigTail);
    expect(pass2.sent[0]?.length ?? 0).toBeLessThan(8000);
    expect(pass2.sent[1]).toContain("Prior audit summary: prior pass found hole");
    expect(pass2.sent[1]).toContain("Changed verifier tools");
    expect(pass2.sent[1]).toContain("Changed example tasks: t-1");
    expect(pass2.sent[1]).toContain("Removed example tasks: t-removed");
    expect(pass2.sent[1]).toContain("Old units.");
    expect(pass2.sent[1]).toContain("... (truncated)");
    expect(pass2.sent[1]).toContain("extra");
    expect(pass2.sent[1]).toContain(bigTail);
    expect(verifiedInputLen).toBe(bigCsv.length);

    const toctou = setup([
      writeAnswer({ span: -1, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      reviewCall({ verdict: "sound", findings: [], summary: "looked fine" }),
    ]);
    append(toctou.log, "referee.draft", {
      session: "d-1",
      pass: 1,
      verdict: "defects",
      findings: [{ kind: "vacuous-pass", task: "t-1", rule: "R1", probe: 1, reason: "prior hole" }],
      summary: "prior hole",
      probeRows: [],
    });
    const toctouRes = await reviewDraft(
      toctou.reader,
      toctou.draftCase({
        verify: async (task, answer, signal, files) => {
          writeFileSync(join(toctou.checks, "mutated.txt"), "changed mid-audit\n");
          return vacuousVerify(task, answer, signal, files);
        },
      }),
    );
    expect(toctouRes.verdict).toBe("skipped");
    expect(toctouRes.summary).toContain("changed during draft audit");
    expect(persistedDraftDefects(read(toctou.log), "d-1").prior).toHaveLength(1);
    expect(
      read(pass2.log).some(
        ({ kind, data }) =>
          kind === "referee.call" &&
          isString(data.text) &&
          /\[Turn 1 of 18, \d+:\d{2} of 8:00 used/u.test(data.text),
      ),
    ).toBe(true);

    const binBook = storedZip([
      {
        path: "xl/worksheets/sheet1.xml",
        text: '<worksheet><sheetData><row><c t="inlineStr"><is><t>hello</t></is></c></row></sheetData></worksheet>',
      },
    ]).toString("base64");
    const wsContract: Contract = {
      conventions: CONTRACT.conventions,
      rules: CONTRACT.rules,
      scope: CONTRACT.scope,
    };
    const crossSession = setup([
      callTool("read", { path: "case/t-1/original-extracted/book.xlsx.extracted.txt" }),
      reviewCall({ verdict: "sound", findings: [], summary: "zero-probe sound must refuse" }),
      callTool("write", { path: "work/t-1/extra.txt", content: "note\n" }),
      verifyTask("t-1"),
      reviewCall({ verdict: "sound", findings: [], summary: "checked binary extract" }),
    ]);
    const crossRes = await reviewDraft(
      crossSession.reader,
      crossSession.draftCase({
        pass: 2,
        contract: wsContract,
        controls: [
          {
            taskId: "t-1",
            answer: { files: ["book.xlsx"] },
            files: [{ path: "book.xlsx", base64: binBook }],
            refusedBy: null,
          },
          {
            taskId: "t-1",
            answer: { files: ["book.xlsx"] },
            files: [{ path: "book.xlsx", base64: binBook }],
            refusedBy: null,
            baseline: true,
          },
        ],
      }),
    );
    expect(crossRes.verdict).toBe("sound");
    expect(refusedIn(crossSession.log, "referee.draft.refused")).toHaveLength(1);
    expect(refusedIn(crossSession.log, "referee.draft.refused")[0]?.data.why).toContain(
      "at least one conclusive verify_dir probe",
    );
    expect(crossSession.sent[0]).not.toContain("case/changes.diff");
    expect(crossSession.sent[0]).toContain("case/t-1/original-extracted/");
    expect(crossSession.sent[0]).toContain("case/t-1/baseline-extracted/");
    expect(crossSession.sent[1]).toContain("hello");
    expect(
      read(crossSession.log).some(
        ({ kind, data }) =>
          kind === "referee.call" &&
          isString(data.text) &&
          /\[Turn 1 of 36, \d+:\d{2} of 12:00 used/u.test(data.text),
      ),
    ).toBe(true);

    const wsAudit = setup([ruling(UNSETTLED)], "files");
    const binStored = keepAnswerFiles(wsAudit.log, [{ path: "book.xlsx", base64: binBook }]).map((f) => ({
      ...f,
    }));
    wsAudit.record("verdict", {
      solve: "s-0",
      task: TASK.taskId,
      answer: { files: ["book.xlsx"] },
      files: binStored,
      kind: "pass",
    });
    wsAudit.record("verdict", {
      solve: "s-1",
      task: TASK.taskId,
      answer: { files: ["book.xlsx"] },
      files: binStored,
      kind: "fail",
      blocking: ["span"],
    });
    await auditRejection(
      wsAudit.reader,
      wsAudit.fail({ contract: wsContract, verify: async () => ({ kind: "fail", blocking: ["span"] }) }),
    );
    expect(wsAudit.sent[0]).toContain("case/original-extracted/");
    expect(wsAudit.sent[0]).toContain("case/accepted-extracted/");

    const emptyControls = setup([]);
    const skippedEmpty = await reviewDraft(
      emptyControls.reader,
      emptyControls.draftCase({ controls: [{ ...CONTROL, refusedBy: "c1" }] }),
    );
    expect([skippedEmpty.verdict, emptyControls.calls()]).toEqual(["skipped", 0]);
    for (const [msgs, wantSummary, wantErr] of [
      [copies(36, fauxAssistantMessage("No tool call.")), "draft audit recorded no verdict", undefined],
      [
        [fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider down" })],
        "draft audit skipped: provider down",
        "provider down",
      ],
    ] as const) {
      const open = setup([...msgs]);
      const skipped = await reviewDraft(open.reader, open.draftCase());
      expect([skipped.verdict, skipped.summary, skipped.error]).toEqual(["skipped", wantSummary, wantErr]);
    }
  });

  it("handles throwing checks, multi-item objective-defect gates, and sound verdicts on rubrics", async () => {
    const throwing: Verifier = async (_task, answer) =>
      asRecord(answer)?.span === -2
        ? { kind: "faulty", check: "span", reason: "the check threw" }
        : { kind: "pass", objective: 10 };
    const throwRun = setup([
      writeAnswer({ span: -2, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      badDefect({ kind: "check-defect", check: "other", probe: 1, reason: "wrong check" }, "wrong"),
      badDefect({ kind: "vacuous-pass", rule: "R1", probe: 1, reason: "throw is not pass" }, "wrong kind"),
      badDefect({ kind: "check-defect", check: "span", probe: 1, reason: "span=-2 throws" }, "throwing"),
    ]);
    const throwRes = await reviewDraft(throwRun.reader, throwRun.draftCase({ verify: throwing }));
    expect(throwRes.findings).toMatchObject([{ kind: "check-defect", check: "span", probe: 1 }]);
    expect(refusedIn(throwRun.log, "referee.draft.refused")).toHaveLength(2);
    expect(throwRun.sent.join("\n")).toContain("made check span throw");

    const baseTarget = { contract: CONTRACT, tasks: [TASK], controls: [CONTROL] };
    expect(await replayDraftProbes(throwRes, { ...baseTarget, verify: throwing })).toMatchObject({
      stillBroken: [containing("still reproduces")],
      unverified: [],
    });
    expect(
      await replayDraftProbes(throwRes, {
        ...baseTarget,
        verify: async (_t, a) =>
          asRecord(a)?.span === -2 ? { kind: "faulty", check: "other", reason: "other" } : { kind: "pass" },
      }),
    ).toMatchObject({ stillBroken: [], verifiedFixed: [], unverified: [containing("check-defect on t-1")] });
    expect(
      await replayDraftProbes(
        { ...throwRes, findings: [{ kind: "vacuous-pass", task: "t-1", rule: "R1", probe: 1, reason: "v" }] },
        { ...baseTarget, verify: throwing },
      ),
    ).toMatchObject({ stillBroken: [], verifiedFixed: [], unverified: [containing("vacuous-pass on t-1")] });
    expect(
      (await replayDraftProbes(throwRes, { ...baseTarget, verify: async () => ({ kind: "pass" }) }))
        .verifiedFixed,
    ).toHaveLength(1);

    const formThrow = setup([
      writeAnswer({ span: "x", members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      badDefect({ kind: "check-defect", check: "span", probe: 1, reason: "string throws" }, "bad"),
      reviewCall({ verdict: "sound", findings: [], summary: "no conclusive probe yet" }),
      writeAnswer({ span: 11, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      reviewCall({ verdict: "sound", findings: [], summary: "unreachable" }),
    ]);
    const formRes = await reviewDraft(
      formThrow.reader,
      formThrow.draftCase({
        contract: { ...CONTRACT, answerFormat: { type: "object", properties: { span: { type: "number" } } } },
        verify: async (_t, a) =>
          isNumber(asRecord(a)?.span)
            ? { kind: "pass", objective: 10 }
            : { kind: "faulty", check: "span", reason: "threw" },
      }),
    );
    expect([
      formRes.verdict,
      formRes.findings.length,
      refusedIn(formThrow.log, "referee.draft.refused").length,
    ]).toEqual(["sound", 0, 2]);

    const itemVerify: Verifier = async (_t, a) => ({
      kind: "pass",
      objective: 0.9,
      scores: { accuracy: 0.9, report: asRecord(a)?.span === 12 ? 1 : 0.5 },
    });
    const itemRun = setup([
      writeAnswer({ span: 13, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1", { expect: "degraded" }),
      ...["report", "missing", "toString", "", undefined, "accuracy"].map((item) =>
        badDefect(
          { kind: "objective-defect", ...keyIfDefined("item", item), probe: 1, reason: "span=13" },
          item ?? "unnamed",
        ),
      ),
    ]);
    const itemRes = await reviewDraft(
      itemRun.reader,
      itemRun.draftCase({
        contract: { ...CONTRACT, objective: { quantity: "score", direction: "higher" } },
        verify: itemVerify,
      }),
    );
    expect(itemRes.findings).toMatchObject([{ item: "accuracy" }]);
    expect(refusedIn(itemRun.log, "referee.draft.refused")).toHaveLength(4);

    const rubricTask2: Task = {
      taskId: "t-2",
      family: "arch",
      publicInput: { load: 9 },
      hidden: { limit: CANARY },
    };
    const rubricVerify: Verifier = async (_t, a) => {
      const report = asRecord(a)?.span === 12 ? 1 : 0.5;
      return { kind: "pass", objective: (0.9 + report) / 2, scores: { accuracy: 0.9, report } };
    };
    const rubricSound = setup([
      writeAnswer({ span: 13, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1", { expect: "degraded" }),
      writeAnswer({ span: 13, members: [{ area: 3 }] }, "t-2"),
      verifyTask("t-2", { expect: "degraded" }),
      reviewCall({ verdict: "sound", findings: [], summary: "sound" }),
    ]);
    expect(
      (
        await reviewDraft(
          rubricSound.reader,
          rubricSound.draftCase({
            tasks: [TASK, rubricTask2],
            controls: [CONTROL, { taskId: "t-2", answer: ANSWER, refusedBy: null }],
            contract: {
              ...CONTRACT,
              objective: {
                quantity: "score",
                direction: "higher",
                scale: "unit",
                items: [
                  { id: "accuracy", weight: 1 },
                  { id: "report", weight: 1 },
                ],
              },
            },
            verify: rubricVerify,
          }),
        )
      ).verdict,
    ).toBe("sound");

    const priorItem = {
      findings: [
        { kind: "objective-defect" as const, task: "t-1", item: "report", probe: 1, reason: "flat" },
      ],
      probes: [
        {
          id: 1,
          task: "t-1",
          changes: [{ path: SPAN, value: "13" }],
          texts: [],
          original: { kind: "pass" as const, objective: 0.9, scores: { accuracy: 0.9, report: 1 } },
          changed: { kind: "pass" as const, objective: 0.9, scores: { accuracy: 0.9, report: 1 } },
          moved: [],
        },
      ],
    };
    const itemTarget = {
      contract: { ...CONTRACT, objective: { quantity: "score", direction: "higher" as const } },
      tasks: [TASK],
      controls: [CONTROL],
    };
    for (const [scores, want] of [
      [{ accuracy: 0.9, report: 1 }, [1, 0, 0]],
      [{ report: 1 }, [1, 0, 0]],
      [{ accuracy: 0.9 }, [0, 0, 1]],
      [undefined, [0, 0, 1]],
    ] as const) {
      const r = await replayDraftProbes(priorItem, {
        ...itemTarget,
        verify: async () => ({ kind: "pass", objective: 0.9, ...keyIfDefined("scores", scores) }),
      });
      expect([r.stillBroken.length, r.verifiedFixed.length, r.unverified.length]).toEqual([...want]);
    }
    for (const [changed, fixed] of [
      [0.995, false],
      [0.98, true],
      [0.5, true],
    ] as const) {
      const r = await replayDraftProbes(priorItem, {
        ...itemTarget,
        verify: async (_t, a) => ({
          kind: "pass",
          objective: 0.9,
          scores: { accuracy: 0.9, report: asRecord(a)?.span === 12 ? 1 : changed },
        }),
      });
      expect([r.stillBroken.length, r.verifiedFixed.length]).toEqual(fixed ? [0, 1] : [1, 0]);
    }
    expect(
      (
        await replayDraftProbes(priorItem, {
          ...itemTarget,
          verify: async (_t, a) =>
            asRecord(a)?.span === 12
              ? { kind: "pass", objective: 0.9, scores: { accuracy: 0.9, report: 1 } }
              : { kind: "fail", blocking: ["span"] },
        })
      ).verifiedFixed,
    ).toHaveLength(1);
  });

  it("enforces positive discrimination evidence across directions, boundaries, revisions, relabelling, inversions, and judge-only contracts", async () => {
    const unitObjective = {
      quantity: "score",
      direction: "higher" as const,
      scale: "unit" as const,
      items: [{ id: "acc", weight: 1 }],
    };
    const unitContract: Contract = {
      ...CONTRACT,
      objective: unitObjective,
    };
    const mkTask = (n: number, load = n): Task => ({
      taskId: `t-${String(n)}`,
      family: "beam",
      publicInput: { load },
      hidden: { limit: `${CANARY}-${String(load)}` },
    });
    const mkCtrl = (taskId: string) => ({ taskId, answer: ANSWER, refusedBy: null });
    const runProbeSeq = async (opts: {
      readonly contract: Contract;
      readonly tasks: readonly Task[];
      readonly verify: Verifier;
      readonly steps: readonly (readonly [string, number, "compliant" | "violation" | "degraded"])[];
      readonly previous?: DraftAuditCase["previous"];
    }) => {
      const msgs = [
        ...opts.steps.flatMap(([task, span, expectKind]) => [
          writeAnswer({ span, members: [{ area: 3 }] }, task),
          verifyTask(task, { expect: expectKind }),
        ]),
        reviewCall({ verdict: "sound", findings: [], summary: "attempt sound" }),
      ];
      const s = setup(msgs);
      const res = await reviewDraft(
        s.reader,
        s.draftCase({
          contract: opts.contract,
          tasks: opts.tasks,
          controls: opts.tasks.map(({ taskId }) => mkCtrl(taskId)),
          verify: opts.verify,
          ...keyIfDefined("previous", opts.previous),
        }),
      );
      return { res, refused: refusedIn(s.log, "referee.draft.refused") };
    };

    const unitBySpan: Verifier = async (_t, a) => {
      const span = asRecord(a)?.span;
      if (span === 12) return { kind: "pass", objective: 0.9, scores: { acc: 0.9 } };
      if (span === -1) return { kind: "fail", blocking: ["span"] };
      if (span === -2) return { kind: "non-result", reason: "timeout" };
      if (span === -3) return { kind: "faulty", check: "span", reason: "boom" };
      if (span === -4) return { kind: "pass" };
      const val = isNumber(span) ? span : 0.9;
      return { kind: "pass", objective: val, scores: { acc: val } };
    };

    const twoTasks = [mkTask(1), mkTask(2)];
    expect(
      (
        await runProbeSeq({
          contract: unitContract,
          tasks: twoTasks,
          verify: unitBySpan,
          steps: [
            ["t-1", 0.5, "degraded"],
            ["t-1", 0.4, "degraded"],
          ],
        })
      ).res.verdict,
    ).toBe("skipped");

    expect(
      (
        await runProbeSeq({
          contract: unitContract,
          tasks: [mkTask(1, 5), mkTask(2, 5)],
          verify: unitBySpan,
          steps: [
            ["t-1", 0.5, "degraded"],
            ["t-2", 0.5, "degraded"],
          ],
        })
      ).res.verdict,
    ).toBe("skipped");

    for (const badSteps of [
      [
        ["t-1", 0.5, "degraded"],
        ["t-2", -1, "degraded"],
      ],
      [
        ["t-1", 0.5, "degraded"],
        ["t-2", -2, "degraded"],
      ],
      [
        ["t-1", 0.5, "degraded"],
        ["t-2", -3, "degraded"],
      ],
      [
        ["t-1", 0.5, "degraded"],
        ["t-2", -4, "degraded"],
      ],
      [
        ["t-1", 0.5, "compliant"],
        ["t-2", 0.5, "violation"],
      ],
      [
        ["t-1", 0.8901, "degraded"],
        ["t-2", 0.5, "degraded"],
      ],
    ] as const) {
      const out = await runProbeSeq({
        contract: unitContract,
        tasks: twoTasks,
        verify: unitBySpan,
        steps: badSteps,
      });
      expect(out.res.verdict).toBe("skipped");
      expect(out.refused).toHaveLength(1);
    }

    for (const okSteps of [
      [
        ["t-1", 0.89, "degraded"],
        ["t-2", 0.89, "degraded"],
      ],
      [
        ["t-1", 0.5, "degraded"],
        ["t-1", 0.9, "compliant"],
        ["t-2", 0.5, "degraded"],
      ],
      [
        ["t-2", 0.5, "degraded"],
        ["t-1", -1, "violation"],
        ["t-1", 0.89, "degraded"],
      ],
    ] as const) {
      const out = await runProbeSeq({
        contract: unitContract,
        tasks: twoTasks,
        verify: unitBySpan,
        steps: okSteps,
      });
      expect(out.res.verdict).toBe("sound");
      expect(out.refused).toHaveLength(0);
    }

    const jobstatReplay = await runProbeSeq({
      contract: unitContract,
      tasks: [mkTask(1), mkTask(2), mkTask(3)],
      verify: unitBySpan,
      steps: [
        ["t-1", 0.9, "degraded"],
        ["t-2", 0.962, "degraded"],
        ["t-3", 0.8426, "degraded"],
      ],
    });
    expect(jobstatReplay.res.verdict).toBe("skipped");
    expect(jobstatReplay.refused[0]?.data.why).toContain("(have 1)");

    const sixTasks = [1, 2, 3, 4, 5, 6].map((n) => mkTask(n));
    const fiveDownOneUp = await runProbeSeq({
      contract: unitContract,
      tasks: sixTasks,
      verify: unitBySpan,
      steps: [
        ["t-1", 0.7, "degraded"],
        ["t-2", 0.7, "degraded"],
        ["t-3", 0.7, "degraded"],
        ["t-4", 0.7, "degraded"],
        ["t-5", 0.7, "degraded"],
        ["t-6", 0.95, "degraded"],
      ],
    });
    expect(fiveDownOneUp.res.verdict).toBe("sound");
    expect(fiveDownOneUp.res.probes.map((r) => r.expect)).toEqual([
      "degraded",
      "degraded",
      "degraded",
      "degraded",
      "degraded",
      "degraded",
    ]);

    const prevChecks = checksFor();
    const constantRevision = await runProbeSeq({
      contract: unitContract,
      tasks: twoTasks,
      verify: async () => ({ kind: "pass", objective: 0.9, scores: { acc: 0.9 } }),
      steps: [
        ["t-1", 0.5, "degraded"],
        ["t-2", 0.5, "degraded"],
      ],
      previous: { checks: prevChecks, contract: unitContract, tasks: twoTasks, summary: "prior" },
    });
    expect(constantRevision.res.verdict).toBe("skipped");
    expect(constantRevision.refused[0]?.data.why).toContain("(have 0)");

    const lowerVerify: Verifier = async (_t, a) => {
      const span = asRecord(a)?.span;
      return { kind: "pass", objective: span === 12 ? 10 : isNumber(span) ? span : 10 };
    };
    expect(
      (
        await runProbeSeq({
          contract: objectiveContract,
          tasks: twoTasks,
          verify: lowerVerify,
          steps: [
            ["t-1", 10.1, "degraded"],
            ["t-2", 10.2, "degraded"],
          ],
        })
      ).res.verdict,
    ).toBe("skipped");
    expect(
      (
        await runProbeSeq({
          contract: objectiveContract,
          tasks: twoTasks,
          verify: lowerVerify,
          steps: [
            ["t-1", 10.102, "degraded"],
            ["t-2", 12.5, "degraded"],
          ],
        })
      ).res.verdict,
    ).toBe("sound");

    const judgeOnlyContract: Contract = {
      ...CONTRACT,
      objective: {
        quantity: "clarity",
        direction: "higher",
        scale: "unit",
        items: [
          {
            id: "clarity",
            weight: 1,
            kind: "judge",
            criterion: "The reasoning explains every assumption clearly.",
          },
        ],
      },
    };
    const judgeOnlyOut = await runProbeSeq({
      contract: judgeOnlyContract,
      tasks: [mkTask(1)],
      verify: async () => ({ kind: "pass" }),
      steps: [["t-1", 11, "compliant"]],
    });
    expect(judgeOnlyOut.res.verdict).toBe("sound");

    const relabelJson = await runProbeSeq({
      contract: unitContract,
      tasks: twoTasks,
      verify: unitBySpan,
      steps: [
        ["t-1", 0.5, "compliant"],
        ["t-2", 0.5, "violation"],
        ["t-1", 0.5, "degraded"],
        ["t-2", 0.5, "degraded"],
      ],
    });
    expect(relabelJson.res.verdict).toBe("skipped");
    expect(relabelJson.refused[0]?.data.why).toContain("(have 0)");

    const wsUnitContract: Contract = {
      conventions: CONTRACT.conventions,
      rules: CONTRACT.rules,
      scope: CONTRACT.scope,
      objective: unitObjective,
    };
    const origFile = textFiles([{ path: "out.txt", text: "good\n" }]);
    const baseFile1 = textFiles([{ path: "out.txt", text: "baseline-1\n" }]);
    const baseFile2 = textFiles([{ path: "out.txt", text: "baseline-2\n" }]);
    const wsVerify: Verifier = async (_t, _a, _sig, files) => {
      const content = files?.find(({ path }) => path === "out.txt")?.text ?? "";
      const val = content === "good\n" ? 0.9 : 0.4;
      return { kind: "pass", objective: val, scores: { acc: val } };
    };
    const relabelFileSeat = setup([
      callTool("write", { path: "work/t-1/out.txt", content: "worse\n" }),
      verifyTask("t-1", { expect: "compliant" }),
      callTool("write", { path: "work/t-2/out.txt", content: "worse\n" }),
      verifyTask("t-2", { expect: "violation" }),
      callTool("write", { path: "work/t-1/out.txt", content: "worse\n" }),
      verifyTask("t-1", { expect: "degraded" }),
      callTool("write", { path: "work/t-2/out.txt", content: "worse\n" }),
      verifyTask("t-2", { expect: "degraded" }),
      reviewCall({ verdict: "sound", findings: [], summary: "relabelled files" }),
    ]);
    const relabelFileRes = await reviewDraft(
      relabelFileSeat.reader,
      relabelFileSeat.draftCase({
        contract: wsUnitContract,
        tasks: twoTasks,
        controls: twoTasks.map(({ taskId }) => ({
          taskId,
          answer: { files: ["out.txt"] },
          files: origFile,
          refusedBy: null,
        })),
        verify: wsVerify,
      }),
    );
    expect(relabelFileRes.verdict).toBe("skipped");
    expect(refusedIn(relabelFileSeat.log, "referee.draft.refused")[0]?.data.why).toContain("(have 0)");

    const copiedBaseSeat = setup([
      callTool("write", { path: "work/t-1/out.txt", content: "baseline-1\n" }),
      verifyTask("t-1", { expect: "degraded" }),
      callTool("write", { path: "work/t-2/out.txt", content: "baseline-2\n" }),
      verifyTask("t-2", { expect: "degraded" }),
      reviewCall({ verdict: "sound", findings: [], summary: "copied own baselines" }),
      callTool("write", { path: "work/t-1/out.txt", content: "baseline-2\n" }),
      verifyTask("t-1", { expect: "degraded" }),
      callTool("write", { path: "work/t-2/out.txt", content: "baseline-1\n" }),
      verifyTask("t-2", { expect: "degraded" }),
      reviewCall({ verdict: "sound", findings: [], summary: "swapped cross-task baselines" }),
      callTool("write", { path: "work/t-1/out.txt", content: "independent\n" }),
      verifyTask("t-1", { expect: "degraded" }),
      callTool("write", { path: "work/t-2/out.txt", content: "independent\n" }),
      verifyTask("t-2", { expect: "degraded" }),
      reviewCall({ verdict: "sound", findings: [], summary: "independent probes" }),
    ]);
    const copiedBaseRes = await reviewDraft(
      copiedBaseSeat.reader,
      copiedBaseSeat.draftCase({
        contract: wsUnitContract,
        tasks: twoTasks,
        controls: [
          ...twoTasks.map(({ taskId }) => ({
            taskId,
            answer: { files: ["out.txt"] },
            files: origFile,
            refusedBy: null,
          })),
          {
            taskId: "t-1",
            answer: { files: ["out.txt"] },
            files: baseFile1,
            refusedBy: null,
            baseline: true as const,
          },
          {
            taskId: "t-2",
            answer: { files: ["out.txt"] },
            files: baseFile2,
            refusedBy: null,
            baseline: true as const,
          },
        ],
        verify: wsVerify,
      }),
    );
    expect(copiedBaseRes.verdict).toBe("sound");
    expect(refusedIn(copiedBaseSeat.log, "referee.draft.refused")).toHaveLength(2);
    expect(refusedIn(copiedBaseSeat.log, "referee.draft.refused")[0]?.data.why).toContain(
      "not verbatim baseline copies",
    );
    expect(refusedIn(copiedBaseSeat.log, "referee.draft.refused")[1]?.data.why).toContain("(have 0)");

    let origTimeouts = 0;
    const origTimeoutRelabel = await runProbeSeq({
      contract: unitContract,
      tasks: twoTasks,
      verify: async (_t, a) => {
        const span = asRecord(a)?.span;
        if (span === 12) {
          origTimeouts += 1;
          if (origTimeouts === 1) return { kind: "non-result", reason: "original timeout" };
          return { kind: "pass", objective: 0.9, scores: { acc: 0.9 } };
        }
        return { kind: "pass", objective: 0.3, scores: { acc: 0.3 } };
      },
      steps: [
        ["t-1", 0.3, "compliant"],
        ["t-1", 0.3, "degraded"],
        ["t-2", 0.3, "degraded"],
      ],
    });
    expect(origTimeoutRelabel.res.verdict).toBe("skipped");
    expect(origTimeoutRelabel.refused[0]?.data.why).toContain("(have 1)");

    const defectIntentSeat = setup([
      writeAnswer({ span: -1, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1", { expect: "violation" }),
      badDefect({ kind: "check-defect", check: "span", probe: 1, reason: "expected refusal" }, "bad check"),
      writeAnswer({ span: 0.9, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1", { expect: "compliant" }),
      badDefect({ kind: "vacuous-pass", rule: "R1", probe: 2, reason: "compliant passed" }, "bad vacuous"),
      badDefect(
        { kind: "objective-defect", item: "acc", probe: 2, reason: "compliant kept score" },
        "bad obj",
      ),
      writeAnswer({ span: 0.9, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1", { expect: "degraded" }),
      badDefect({ kind: "objective-defect", item: "acc", probe: 3, reason: "relabelled obj" }, "relabelled"),
      writeAnswer({ span: -3, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1", { expect: "violation" }),
      badDefect({ kind: "check-defect", check: "span", probe: 4, reason: "violation threw" }, "throw ok"),
    ]);
    const defectIntentRes = await reviewDraft(
      defectIntentSeat.reader,
      defectIntentSeat.draftCase({
        contract: unitContract,
        tasks: twoTasks,
        controls: twoTasks.map(({ taskId }) => mkCtrl(taskId)),
        verify: unitBySpan,
      }),
    );
    expect(defectIntentRes.verdict).toBe("defects");
    expect(defectIntentRes.findings).toMatchObject([{ kind: "check-defect", check: "span", probe: 4 }]);
    expect(refusedIn(defectIntentSeat.log, "referee.draft.refused")).toHaveLength(4);
    for (const [replayedVerdict, want] of [
      [{ kind: "faulty" as const, check: "span", reason: "still throws" }, [1, 0, 0]],
      [{ kind: "fail" as const, blocking: ["span"] }, [0, 1, 0]],
      [{ kind: "pass" as const, objective: 0.9, scores: { acc: 0.9 } }, [0, 0, 1]],
      [{ kind: "faulty" as const, check: "other", reason: "different throw" }, [0, 0, 1]],
    ] as const) {
      const rep = await replayDraftProbes(defectIntentRes, {
        contract: unitContract,
        tasks: twoTasks,
        controls: twoTasks.map(({ taskId }) => mkCtrl(taskId)),
        verify: async (_t, a) =>
          asRecord(a)?.span === 12 ? { kind: "pass", objective: 0.9, scores: { acc: 0.9 } } : replayedVerdict,
      });
      expect([rep.stillBroken.length, rep.verifiedFixed.length, rep.unverified.length]).toEqual([...want]);
    }

    const exactScalarVerify =
      (orig: number): Verifier =>
      async (_t, a) => {
        const span = asRecord(a)?.span;
        return { kind: "pass", objective: span === 12 ? orig : isNumber(span) ? span : orig };
      };
    for (const [orig, exactWorse, justShort] of [
      [1.485, 1.5, 1.499],
      [9.9, 10, 9.99],
      [-10, -9.9, -9.91],
    ] as const) {
      expect(
        (
          await runProbeSeq({
            contract: objectiveContract,
            tasks: twoTasks,
            verify: exactScalarVerify(orig),
            steps: [
              ["t-1", exactWorse, "degraded"],
              ["t-2", exactWorse, "degraded"],
            ],
          })
        ).res.verdict,
      ).toBe("sound");
      expect(
        (
          await runProbeSeq({
            contract: objectiveContract,
            tasks: twoTasks,
            verify: exactScalarVerify(orig),
            steps: [
              ["t-1", justShort, "degraded"],
              ["t-2", exactWorse, "degraded"],
            ],
          })
        ).res.verdict,
      ).toBe("skipped");
    }

    let transientCount = 0;
    const retryAfterNonResult = await runProbeSeq({
      contract: unitContract,
      tasks: twoTasks,
      verify: async (_t, a) => {
        const span = asRecord(a)?.span;
        if (span === 12) return { kind: "pass", objective: 0.9, scores: { acc: 0.9 } };
        if (span === 0.5 && transientCount === 0) {
          transientCount += 1;
          return { kind: "non-result", reason: "transient wall error" };
        }
        return { kind: "pass", objective: 0.5, scores: { acc: 0.5 } };
      },
      steps: [
        ["t-1", 0.5, "compliant"],
        ["t-1", 0.5, "degraded"],
        ["t-2", 0.5, "degraded"],
      ],
    });
    expect(retryAfterNonResult.res.verdict).toBe("sound");

    const boundary035Verify: Verifier = async (_t, a) => {
      const val = asRecord(a)?.span === 12 ? 0.35 : 0.34;
      return { kind: "pass", objective: val, scores: { acc: val } };
    };
    const boundarySeat = setup([
      writeAnswer({ span: 13, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1", { expect: "degraded" }),
      badDefect({ kind: "objective-defect", item: "acc", probe: 1, reason: "0.35 to 0.34" }, "exact edge"),
      writeAnswer({ span: 13, members: [{ area: 3 }] }, "t-2"),
      verifyTask("t-2", { expect: "degraded" }),
      reviewCall({ verdict: "sound", findings: [], summary: "exact 0.35->0.34 drop" }),
    ]);
    const boundaryRes = await reviewDraft(
      boundarySeat.reader,
      boundarySeat.draftCase({
        contract: unitContract,
        tasks: twoTasks,
        controls: twoTasks.map(({ taskId }) => mkCtrl(taskId)),
        verify: boundary035Verify,
      }),
    );
    expect(boundaryRes.verdict).toBe("sound");
    expect(refusedIn(boundarySeat.log, "referee.draft.refused")).toHaveLength(1);
    const replay035 = await replayDraftProbes(
      {
        findings: [{ kind: "objective-defect", task: "t-1", item: "acc", probe: 1, reason: "flat" }],
        probes: [
          {
            id: 1,
            task: "t-1",
            changes: [{ path: SPAN, value: "13" }],
            texts: [],
            original: { kind: "pass", objective: 0.35, scores: { acc: 0.35 } },
            changed: { kind: "pass", objective: 0.35, scores: { acc: 0.35 } },
            moved: [],
          },
        ],
      },
      { contract: unitContract, tasks: [TASK], controls: [CONTROL], verify: boundary035Verify },
    );
    expect([replay035.stillBroken.length, replay035.verifiedFixed.length]).toEqual([0, 1]);

    for (const badOriginal of [
      { kind: "fail" as const, blocking: ["span"] },
      { kind: "faulty" as const, check: "span", reason: "boom" },
      { kind: "pass" as const },
    ]) {
      const badOrigOut = await runProbeSeq({
        contract: unitContract,
        tasks: twoTasks,
        verify: async (_t, a) =>
          asRecord(a)?.span === 12 ? badOriginal : { kind: "pass", objective: 0.4, scores: { acc: 0.4 } },
        steps: [
          ["t-1", 0.4, "degraded"],
          ["t-2", 0.4, "degraded"],
        ],
      });
      expect(badOrigOut.res.verdict).toBe("skipped");
    }

    const mixedContract: Contract = {
      ...CONTRACT,
      objective: {
        quantity: "mixed",
        direction: "higher",
        scale: "unit",
        items: [
          { id: "acc", weight: 1, kind: "code" },
          {
            id: "clarity",
            weight: 1,
            kind: "judge",
            criterion: "The rationale explains every assumption clearly.",
          },
        ],
      },
    };
    expect(
      (
        await runProbeSeq({
          contract: mixedContract,
          tasks: twoTasks,
          verify: unitBySpan,
          steps: [["t-1", 0.9, "compliant"]],
        })
      ).res.verdict,
    ).toBe("skipped");
    expect(
      (
        await runProbeSeq({
          contract: mixedContract,
          tasks: twoTasks,
          verify: unitBySpan,
          steps: [
            ["t-1", 0.5, "degraded"],
            ["t-2", 0.5, "degraded"],
          ],
        })
      ).res.verdict,
    ).toBe("sound");

    const scalarPromptSeat = setup([
      writeAnswer({ span: 12.5, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1", { expect: "degraded" }),
      writeAnswer({ span: 12.5, members: [{ area: 3 }] }, "t-2"),
      verifyTask("t-2", { expect: "degraded" }),
      reviewCall({ verdict: "sound", findings: [], summary: "scalar ok" }),
    ]);
    await reviewDraft(
      scalarPromptSeat.reader,
      scalarPromptSeat.draftCase({
        contract: objectiveContract,
        tasks: twoTasks,
        controls: twoTasks.map(({ taskId }) => mkCtrl(taskId)),
        verify: lowerVerify,
      }),
    );
    expect(scalarPromptSeat.sent[0]).toContain("of the larger absolute measure (higher values are worse)");
  });

  it("rebases snapshot probes (JSON, files, and plain workspaces), rejects invalid replay shapes, and folds audit history exhaustively", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ana-rebase-"));
    try {
      const log = join(dir, "log.jsonl");
      const staleReport = textFiles([{ path: "report.md", text: "short" }]);
      const freshReport = textFiles([{ path: "report.md", text: "expanded detailed report content" }]);
      const goodCsv = textFiles([{ path: "estimates.csv", text: "rr\n1.34\n" }]);
      const logScaleCsv = textFiles([{ path: "estimates.csv", text: "rr\n0.29\n" }]);
      const probeOne: DraftProbeRow = {
        id: 1,
        task: "t-1",
        changes: [
          { path: SPAN, value: "999" },
          { path: "file:estimates.csv", value: "<file>" },
        ],
        texts: [],
        original: { kind: "pass", objective: 10 },
        changed: { kind: "pass", objective: 10 },
        moved: [],
        snapshot: {
          answer: { span: 999, members: [{ area: 1 }] },
          files: keepAnswerFiles(log, [...staleReport, ...logScaleCsv]),
        },
      };
      const prior = {
        findings: [
          { kind: "vacuous-pass" as const, task: "t-1", rule: "R1", probe: 1, reason: "log-scale passes" },
          { kind: "vacuous-pass" as const, task: "t-1", rule: "R1", probe: 2, reason: "delete passes" },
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
      const tightened: Verifier = async (_t, ans, _sig, files) => {
        if (((files ?? []).find((f) => f.path === "report.md")?.text ?? "").length < 20) {
          return { kind: "fail", blocking: ["check-report"] };
        }
        const members = asRecord(ans)?.members;
        if (!Array.isArray(members) || asRecord(members[0])?.area !== 2) {
          return { kind: "fail", blocking: ["check-members"] };
        }
        return (files ?? []).some((f) => f.path === "estimates.csv")
          ? { kind: "pass", objective: 10 }
          : { kind: "fail", blocking: ["check-csv"] };
      };
      const replayed = await replayDraftProbes(prior, {
        contract: CONTRACT,
        verify: tightened,
        tasks: [TASK],
        controls: [revisedControl, { ...CONTROL, refusedBy: "bad" }, { ...CONTROL, baseline: true }],
        log,
      });
      const replayedWithDigest = await replayProbeRow({
        row: {
          ...probeOne,
          candidateDigest: probeCandidateDigest(probeOne.snapshot?.answer ?? {}, [
            ...staleReport,
            ...logScaleCsv,
          ]),
        },
        verify: tightened,
        task: TASK,
        answer: revisedControl.answer,
        files: revisedControl.files,
        log,
        original: async () => ({ kind: "pass", objective: 10 }),
      });
      expect(replayedWithDigest.candidateDigest).toBe(
        probeCandidateDigest({ span: 999, members: [{ area: 2 }] }, [...freshReport, ...logScaleCsv]),
      );
      expect(replayedWithDigest.candidateDigest).not.toBe(
        probeCandidateDigest(probeOne.snapshot?.answer ?? {}, [...staleReport, ...logScaleCsv]),
      );

      expect([
        replayed.stillBroken.length,
        replayed.verifiedFixed.length,
        replayed.unverified.length,
      ]).toEqual([1, 1, 0]);

      expect(
        (
          await replayDraftProbes(
            {
              findings: prior.findings.slice(0, 1),
              probes: [{ ...probeOne, changes: [{ path: "$.missing.leaf", value: "1" }] }],
            },
            { contract: CONTRACT, verify: tightened, tasks: [TASK], controls: [revisedControl], log },
          )
        ).unverified,
      ).toHaveLength(1);
      expect(
        (
          await replayDraftProbes(
            { findings: prior.findings.slice(1), probes: prior.probes },
            {
              contract: CONTRACT,
              verify: async () => ({ kind: "pass", objective: 10 }),
              tasks: [TASK],
              controls: [{ ...revisedControl, files: freshReport }],
            },
          )
        ).unverified[0],
      ).toContain("unchanged");

      const addedFile = keepAnswerFiles(log, textFiles([{ path: "extra.csv", text: "x\n1\n" }]));
      const baseRow: DraftProbeRow = {
        ...probeOne,
        snapshot: { answer: { span: 12, members: [{ area: 7 }] }, files: addedFile },
      };
      const { snapshot: _dropSnap, ...legacyRow } = baseRow;
      let seen: { answer: unknown; files: readonly string[] } | undefined;
      const runReplay = (row: DraftProbeRow, answer: JsonObject, useLog = true, workspace?: boolean) =>
        replayProbeRow({
          row,
          verify: async (_t, ans, _sig, files) => {
            seen = { answer: ans, files: (files ?? []).map(({ path }) => path) };
            return { kind: "pass", objective: 10 };
          },
          task: TASK,
          answer,
          files: freshReport,
          ...keyIfDefined("workspace", workspace),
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
      await runReplay(
        { ...baseRow, changes: [{ path: "file:extra.csv", value: "<file>" }] },
        { files: ["report.md"], deleted: ["old.tmp"] },
        true,
        true,
      );
      expect(seen).toStrictEqual({
        answer: { files: ["extra.csv", "report.md"], deleted: ["old.tmp"] },
        files: ["report.md", "extra.csv"],
      });
      await runReplay(
        { ...baseRow, changes: [{ path: "file:extra.csv", value: "<file>" }] },
        { files: [{ id: 1 }] },
        true,
        false,
      );
      expect(seen).toStrictEqual({
        answer: { files: [{ id: 1 }] },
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

    const verdicts = ["sound", "defects", "skipped"] as const;
    const seqs = (n: number): (readonly (typeof verdicts)[number][])[] =>
      n === 0 ? [[]] : [[], ...verdicts.flatMap((v) => seqs(n - 1).map((rest) => [v, ...rest]))];
    let checked = 0;
    for (const audits of seqs(3)) {
      const events: LogEvent[] = audits.map((verdict, i) => ({
        at: "",
        kind: "referee.draft",
        data: {
          session: "d-1",
          verdict,
          findings:
            verdict === "defects" ? [{ kind: "vacuous-pass", task: "t-1", probe: 1, reason: String(i) }] : [],
          summary: `s-${String(i)}`,
          probeRows: [],
        },
      }));
      const counted = audits.flatMap((v, i) => (v === "skipped" ? [] : [{ v, i }]));
      const open = counted.slice(counted.findLastIndex(({ v }) => v === "sound") + 1);
      const folded = persistedDraftDefects(events);
      expect({
        audits: folded.audits,
        prior: folded.prior.map(({ findings }) => findings.map(({ reason }) => reason)),
        lastSummary: folded.lastSummary,
      }).toEqual({
        audits: open.length,
        prior: open.map(({ i }) => [String(i)]),
        lastSummary: open.length === 0 ? null : `s-${String(open.at(-1)?.i)}`,
      });
      checked += 1;
    }
    expect(checked).toBe(40);
    expect(
      persistedDraftDefects([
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
      ]),
    ).toEqual({
      audits: 0,
      sessionAudits: 0,
      prior: [],
      lastSummary: null,
      instrumentDigest: null,
    });
  });
});

describe("hand-label agreement", () => {
  const ruled = (solve: string, decision: string) => ({
    at: "2026-10-08T00:00:00.000Z",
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

  it("enforces rejection (30-label / 8-defect) and pass (20-decided / 10%-wrong) clearing bars", () => {
    const measured = agreement(events, labels);
    expect(measured.table).toMatchObject({
      "check-defect": { "solver-fail": 1, "check-defect": 1, unclear: 0 },
      "solver-fail": { "solver-fail": 1, "check-defect": 1, unclear: 1 },
    });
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
    expect(
      agreement(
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
      ).kappa,
    ).toBeCloseTo(0.5);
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

    const scale = (copiesCount: number) => {
      const idx = Array.from({ length: copiesCount }, (_, n) => n);
      return {
        evs: idx.flatMap((n) =>
          events.map((e) => ({ ...e, data: { ...e.data, solve: `${e.data.solve}${String(n)}` } })),
        ),
        lbls: new Map(idx.flatMap((n) => [...labels].map(([k, v]) => [`${k}${String(n)}`, v] as const))),
      };
    };
    const thirty = scale(6);
    const full = agreement(thirty.evs, thirty.lbls);
    for (const [caught, voided, want] of [
      [0.5, 0.7, true],
      [0.5, 2 / 3, true],
      [0.5, 0.4, false],
      [0.8, 0.7, false],
      [0.5, 0.1, false],
    ] as const) {
      expect(clears(full, { caught, voided })).toBe(want);
    }
    expect(
      clears(agreement(thirty.evs, new Map([...thirty.lbls].filter(([k]) => k !== "c0"))), {
        caught: 0,
        voided: 1,
      }),
    ).toBe(false);
    expect(
      clears(agreement(thirty.evs, new Map([...thirty.lbls, ["z", "solver-fail"]])), {
        caught: 0,
        voided: 1,
      }),
    ).toBe(false);
    const fifty = scale(10);
    const defects = [...fifty.lbls].flatMap(([k, v]) => (v === "check-defect" ? [k] : []));
    const keepDefects = (n: number) =>
      new Map([...fifty.lbls].filter(([k]) => !defects.slice(n).includes(k)));
    expect(clears(agreement(fifty.evs, keepDefects(8)), { caught: 0, voided: 1 })).toBe(true);
    expect(clears(agreement(fifty.evs, keepDefects(7)), { caught: 0, voided: 1 })).toBe(false);
    const noDefects = agreement(thirty.evs, new Map([...thirty.lbls].filter(([, v]) => v === "solver-fail")));
    expect([noDefects.caught, clears(noDefects, { caught: 0, voided: 1 })]).toEqual([null, false]);

    const unclearOf = (earned: number, defect: number) =>
      unclearReport(
        agreement(
          Array.from({ length: earned + defect }, (_, i) => ruled(`u-${String(i)}`, "unclear")),
          new Map(
            Array.from(
              { length: earned + defect },
              (_, i) => [`u-${String(i)}`, i < earned ? "solver-fail" : "check-defect"] as const,
            ),
          ),
        ),
      );
    expect(unclearReport(agreement(events, new Map([["c", "solver-fail"]] as const)))).toBeNull();
    expect(unclearOf(1, 3)).toBeNull();
    expect(unclearOf(2, 5)).toContain("2 of the Auditor's 7 unclear");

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
    for (const [s, w, u, clearsBar] of [
      [19, 0, 0, false],
      [8, 2, 10, false],
      [18, 2, 0, true],
      [17, 3, 0, false],
    ] as const) {
      expect(passAgreement(mk(s, w, u)).clears).toBe(clearsBar);
    }
  });
});
