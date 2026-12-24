import { osIsolationSupport } from "./helpers/wall.ts";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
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
import {
  type DraftAuditCase,
  formatDraftFinding,
  persistedDraftDefects,
  reviewDraft,
} from "../src/audit/draft-audit.ts";
import { withReplacedField } from "../tools/wri/drafted.ts";
import {
  type DraftProbeRow,
  inAuditWorkspace,
  type PriorDraftSnapshot,
  type ProbeRow,
  reaches,
  verifyDirTool,
} from "../src/audit/probe.ts";
import {
  type AnswerFile,
  DELIVERABLES,
  keepAnswerFiles,
  shownFiles,
  textFiles,
} from "../src/kernel/answer-files.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { append, type EventKind, type LogEvent, read } from "../src/kernel/log.ts";
import { billedBetween } from "../src/kernel/meter.ts";
import { Cancellation } from "../src/kernel/solve.ts";
import { unfinished } from "../src/kernel/trace.ts";
import type { Task, Verifier, VerifyResult } from "../src/kernel/verify.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  storedZip,
  writeFileSync,
  zipMembers,
} from "../src/meta/filesystem.ts";
import {
  asRecord,
  isFunction,
  isNumber,
  isString,
  type JsonObject,
  keyIfDefined,
  keysIf,
} from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
import { backends } from "../src/agent/backends/models.ts";
import { conditionOf } from "./helpers/logged-round.ts";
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
const WS_CONTRACT: Contract = {
  conventions: CONTRACT.conventions,
  rules: CONTRACT.rules,
  scope: CONTRACT.scope,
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
const verifyTask = (task: string, extra: JsonObject = {}) => callTool("verify_dir", { task, ...extra });
const checksFor = (key = JSON.stringify([SPAN])) => {
  const checks = programs.get(key);
  if (checks === undefined) throw new Error(`missing check program ${key}`);
  return checks;
};
const refusedIn = (log: string, kind: "referee.refused" | "referee.draft.refused" = "referee.refused") =>
  read(log).filter((event) => event.kind === kind);
const storedFiles = (log: string, files: readonly AnswerFile[]) =>
  keepAnswerFiles(log, files).map((file) => ({ ...file }));
const truthCheck = (id: string, rule: string, execution: JsonObject = {}) => ({
  id,
  citedDecisionIds: [rule],
  execution: {
    families: "all",
    artifactPaths: [],
    publicInputPaths: [],
    hidden: "none",
    evidence: { kind: "authored" },
    ...execution,
  },
});
function writeBrief(dir: string, truthChecks: readonly JsonObject[]): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "brief.json"),
    JSON.stringify({ correctnessContract: "check-program/v1", truthChecks }),
  );
  return dir;
}
function fauxReader(
  responses: readonly (
    | ReturnType<typeof fauxAssistantMessage>
    | ((ctx: TranscriptContext) => ReturnType<typeof fauxAssistantMessage>)
  )[],
  onContext: (ctx: TranscriptContext) => void = () => undefined,
): AuditorConfig {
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
    responses.map((res) => (ctx: TranscriptContext) => {
      onContext(ctx);
      return isFunction(res) ? res(ctx) : res;
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  return { model: faux.getModel(), effort: "medium", models: () => models };
}

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

beforeAll(() => {
  const specs: readonly [string, readonly string[], readonly string[]][] = [
    [JSON.stringify([SPAN]), [SPAN], []],
    [JSON.stringify([]), [], []],
    [JSON.stringify(["$.left", "$.right"]), ["$.left", "$.right"], []],
    ["files", [], ["$"]],
  ];
  for (const [key, artifactPaths, filePaths] of specs) {
    const checks = writeBrief(join(scratch, `checks-${String(programs.size)}`), [
      truthCheck("span", "R1", {
        artifactPaths: [...artifactPaths],
        ...keyIfDefined("filePaths", filePaths.length > 0 ? [...filePaths] : undefined),
      }),
    ]);
    writeFileSync(join(checks, "evaluator.ts"), "// span <= 10\n");
    programs.set(key, checks);
  }
});

function setup(
  responses: Parameters<typeof fauxReader>[0],
  key = JSON.stringify([SPAN]),
  seeded: "answer" | "empty" = "answer",
) {
  const checks = checksFor(key);
  const sent: string[] = [];
  const reader = fauxReader(responses, (ctx) => {
    sent.push(JSON.stringify(ctx));
  });
  seq += 1;
  const log = join(scratch, `reading-${String(seq)}.jsonl`);
  const record = (kind: EventKind, data: JsonObject) => append(log, kind, data);
  const recordFileVerdict = (files: readonly AnswerFile[], over: JsonObject = {}) =>
    record("verdict", {
      solve: "s-1",
      task: TASK.taskId,
      answer: ANSWER,
      files: storedFiles(log, files),
      kind: "fail",
      ...(over.kind === "pass" ? {} : { blocking: ["span"] }),
      ...over,
    });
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
  return { checks, log, reader, sent, record, recordFileVerdict, calls: () => sent.length, fail, draftCase };
}

describe("verify_dir workspace probes", () => {
  it("tells a revised draft from an unchanged one, and names each part of an answer that a probe moved", async () => {
    const given = { id: "changes", checks: checksFor(), contract: CONTRACT, singleSlot: true };
    const slot = { slot: TASK.taskId, task: TASK, answer: ANSWER, files: [] };
    const told = (previous: Partial<PriorDraftSnapshot> = {}, toolsDigest?: string) =>
      inAuditWorkspace(
        {
          ...given,
          targets: [slot],
          toolsDigest,
          previous: { checks: given.checks, contract: CONTRACT, tasks: [TASK], summary: null, ...previous },
        },
        async ({ cwd }) => readFileSync(join(cwd, "case/changes.diff"), "utf8"),
      );
    const same = await told();
    expect(await told({ toolsDigest: "a" })).toBe(same);
    expect(await told({}, "a")).toBe(same);
    expect(await told({ toolsDigest: "a" }, "a")).toBe(same);
    expect(await told({ summary: "Read before." })).toEndWith(`Read before.\n\n${same}`);
    for (const revised of [
      await told({ toolsDigest: "a" }, "b"),
      await told({ tasks: [] }),
      await told({ tasks: [TASK, { ...TASK, taskId: "t-gone" }] }),
    ])
      expect(revised).not.toContain(same);

    const seen: [ProbeRow["changes"], unknown][] = [];
    const probe = async (contract: Contract, original: JsonObject, path: string, content: string) => {
      const workspace = contract === WS_CONTRACT;
      const targets = [{ ...slot, answer: original }];
      await inAuditWorkspace({ ...given, contract, targets }, async ({ cwd }) => {
        let answered: unknown;
        const tool = verifyDirTool({
          cwd,
          workspace,
          targets,
          singleSlot: true,
          verify: async (_task, answer) => {
            answered = answer;
            return { kind: "pass" };
          },
          onRow: (_task, { changes }) => {
            seen.push([changes, answered]);
          },
          used: () => 0,
        });
        writeFileSync(join(cwd, "work", path), content);
        await invoke(tool, {});
      });
    };
    const now = { list: [1], kept: { a: [1, 3] }, "odd key": 2, added: { b: null }, kind: [] };
    const was = { list: [1, 2], kept: { a: [1, 2] }, "odd key": 1, gone: { c: 1 }, kind: {} };
    await probe(CONTRACT, was, "answer.json", JSON.stringify(now));
    expect(seen[0]?.[0]).toEqual([
      { path: "$.added", value: '{"b":null}' },
      { path: "$.gone", value: "null" },
      { path: "$.kept.a[1]", value: "3" },
      { path: "$.kind", value: "[]" },
      { path: "$.list", value: "[1]" },
      { path: '$["odd key"]', value: "2" },
    ]);
    await probe(WS_CONTRACT, { files: [], deleted: ["old.csv"] }, "new.csv", "a\n");
    expect(seen[1]?.[1]).toEqual({ files: ["new.csv"], deleted: ["old.csv"] });
  });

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
        await expect(invoke(tool, { task: "missing" })).rejects.toThrow("unknown task");
        for (const span of [9, 20] as const) {
          writeFileSync(
            join(ws.cwd, "work/t-1/answer.json"),
            JSON.stringify({ span, members: [{ area: 3 }] }),
          );
          const out = await invoke(tool, { task: "t-1" });
          if (span === 9) {
            expect(JSON.stringify(out.output)).toContain("objective 9");
            expect(JSON.stringify(out.output)).toContain("probe 1:");
          }
        }
        await invoke(tool, { task: "t-1" });
        expect(originalCalls).toBe(2);
        expect(multiRows.map((r) => [r.task, r.changed.kind])).toEqual([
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
    const bare = Buffer.byteLength(JSON.stringify({ path: "0", text: "" })) + 1;
    for (const [last, room] of [
      [4096 - bare, 64],
      [4097 - bare, 63],
    ] as const) {
      const entries = Array.from({ length: 64 }, (_none, at) => ({
        path: String(at % 10),
        text: "x".repeat(at === 63 ? last : 4096 - bare),
      }));
      expect(shownFiles("unread.jsonl", [], [{ path: "a.zip", base64: "", entries }])).toMatchObject([
        { unlisted: 64 - room },
      ]);
    }
    const one = [{ path: "a.xml", text: "<a/>" }];
    expect(
      shownFiles(
        "unread.jsonl",
        [],
        [
          { path: "a.md", base64: "", text: "words" },
          { path: "a.xlsx", base64: "", entries: one },
        ],
      ),
    ).toEqual([
      { path: "a.md", text: "words" },
      { path: "a.xlsx", entries: one, unlisted: 0 },
    ]);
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
    peer.record("verdict", { solve: "s-0", task: "t-1", answer: { span: 9, members: [] }, kind: "pass" });
    peer.record("verdict", { solve: "s-9", task: "t-2", answer: { span: 1, members: [] }, kind: "pass" });
    await auditRejection(peer.reader, peer.fail());
    expect(peer.sent[1]).toContain(", case/accepted/");
    expect(peer.sent[2]).toContain(String.raw`\"span\":9`);
    expect(peer.sent[2]).not.toContain(String.raw`\"span\":1`);

    const ws = setup([ruling(UNSETTLED)], "files");
    ws.recordFileVerdict(
      [{ path: "out.bin", base64: Buffer.from([0xff, 0xfe, 0x00, 0x01]).toString("base64") }],
      { solve: "s-ws", answer: { files: ["out.bin"] } },
    );
    ws.recordFileVerdict(
      [{ path: "out.bin", base64: Buffer.from([0xff, 0xfe, 0x00, 0x02]).toString("base64") }],
      { solve: "s-ws-ok", answer: { files: ["out.bin"] }, kind: "pass" },
    );
    await auditRejection(
      ws.reader,
      ws.fail({
        solve: "s-ws",
        contract: WS_CONTRACT,
        verify: async () => ({ kind: "fail", blocking: ["span"] }),
      }),
    );
    expect(ws.sent[0]).toContain("case/original/ (out.bin), case/original-extracted/");
    expect(ws.sent[0]).toContain("case/accepted/, case/accepted-extracted/");
    expect(ws.sent[0]).toContain("Edit work/ and call verify_dir.");
    expect(ws.sent[0]).toContain("Verify work/ against original");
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
      ruling({ ruling: "check-defect", check: "span", reason: "R1 allows 12.", probes: [2, 3, 1, 3] }),
    ]);
    expect(await auditRejection(gate.reader, gate.fail({ verify: threw }))).toMatchObject({
      ruling: "check-defect",
      check: "span",
      probes: [1, 2, 3],
    });
    expect(gate.sent[1]).toMatch(/\[Turn 1 of \d+, \d+ s of \d+ min used\]/u);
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
    const dualChecks = writeBrief(join(scratch, "checks-dual-join"), [
      truthCheck("checkA", "R1", { artifactPaths: [SPAN] }),
      truthCheck("checkB", "R2", { artifactPaths: ["$.load"] }),
      truthCheck("checkC", "R3", { artifactPaths: ["$.extra"] }),
    ]);
    const dualContract: Contract = {
      ...CONTRACT,
      rules: [
        { id: "R1", statement: "Span <= 10." },
        { id: "R2", statement: "Load <= 5." },
        { id: "R3", statement: "Extra <= 1." },
      ],
    };
    const dualVerify: Verifier = async (_t, ans) => {
      const rec = asRecord(ans);
      const blk = [
        ...(isNumber(rec?.span) && rec.span > 10 ? ["checkA"] : []),
        ...(isNumber(rec?.load) && rec.load > 5 ? ["checkB"] : []),
        ...(isNumber(rec?.extra) && rec.extra > 1 ? ["checkC"] : []),
      ];
      return blk.length === 0 ? { kind: "pass" } : { kind: "fail", blocking: blk };
    };
    const dual = setup(
      [
        writeAnswer({ span: 12, load: 4, extra: 2 }),
        verifySingle(),
        ruling({ ruling: "solver-fail", rule: "R1", field: SPAN, reason: "checkA unmoved", probes: [1] }),
        ruling({ ruling: "check-defect", check: "checkA", reason: "checkA still blocking", probes: [1] }),
        writeAnswer({ span: 11, load: 4, extra: 0 }),
        verifySingle(),
        ruling({ ruling: "solver-fail", rule: "R1", field: SPAN, reason: "only checkB moved", probes: [2] }),
        writeAnswer({ span: 9, load: 8, extra: 0 }),
        verifySingle(),
        ruling({ ruling: "solver-fail", rule: "R1", field: SPAN, reason: "checkA cleared", probes: [3] }),
      ],
      JSON.stringify([SPAN]),
      "empty",
    );
    dual.record("task.proposed", { taskId: TASK.taskId, version: "v-1" });
    dual.record("verdict", {
      solve: "s-1",
      task: TASK.taskId,
      answer: { span: 12, load: 8, extra: 0 },
      kind: "fail",
      blocking: ["checkA", "checkB"],
    });
    expect(
      await auditRejection(
        dual.reader,
        dual.fail({ checks: dualChecks, contract: dualContract, verify: dualVerify }),
      ),
    ).toMatchObject({ ruling: "solver-fail", rule: "R1", field: SPAN, probes: [3] });
    expect(refusedIn(dual.log)).toHaveLength(3);

    expect(
      withReplacedField({ span: 12, members: [{ area: 3 }, { area: 4 }] }, "$.members[1].area", 7),
    ).toEqual({ span: 12, members: [{ area: 3 }, { area: 7 }] });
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
    s.recordFileVerdict(textFile);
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
    nested.recordFileVerdict([{ path: "deliverables/report.txt", base64: "YmFk", text: "bad" }]);
    expect(
      await auditRejection(
        nested.reader,
        nested.fail({
          verify: async (_t, _a, _sig, files) =>
            files?.[0]?.text === "good" ? { kind: "pass" } : { kind: "fail", blocking: ["span"] },
        }),
      ),
    ).toMatchObject({ ruling: "solver-fail", field: "file:deliverables/report.txt", probes: [1] });

    const wsFlat = setup(
      [
        callTool("edit", { path: "work/report.txt", oldText: "bad", newText: "good" }),
        verifySingle(),
        ruling({
          ruling: "solver-fail",
          rule: "R1",
          field: "file:deliverables/report.txt",
          reason: "Must not strip deliverables/ in workspace mode.",
          probes: [1],
        }),
        ruling({
          ruling: "solver-fail",
          rule: "R1",
          field: "file:report.txt",
          reason: "Exact workspace path.",
          probes: [1],
        }),
      ],
      "files",
    );
    wsFlat.recordFileVerdict(textFile, { answer: { files: ["report.txt"] } });
    expect(
      await auditRejection(
        wsFlat.reader,
        wsFlat.fail({
          contract: WS_CONTRACT,
          verify: async (_t, _a, _sig, files) =>
            files?.some((f) => f.path === "report.txt" && f.text === "good") === true
              ? { kind: "pass" }
              : { kind: "fail", blocking: ["span"] },
        }),
      ),
    ).toMatchObject({ ruling: "solver-fail", field: "file:report.txt", probes: [1] });
    expect(refusedIn(wsFlat.log)).toHaveLength(1);

    const wsRelocate = setup(
      [
        callTool("write", { path: "probes/root/report.txt", content: "bad" }),
        callTool("verify_dir", { dir: "probes/root" }),
        ruling({
          ruling: "check-defect",
          check: "span",
          reason: "Public brief asked for deliverables/report.txt while checker demanded root report.txt.",
          probes: [1],
        }),
      ],
      "files",
    );
    wsRelocate.recordFileVerdict([{ path: "deliverables/report.txt", base64: "YmFk", text: "bad" }], {
      answer: { files: ["deliverables/report.txt"] },
    });
    expect(
      await auditRejection(
        wsRelocate.reader,
        wsRelocate.fail({
          contract: WS_CONTRACT,
          verify: async (_t, _a, _sig, files) =>
            files?.some((f) => f.path === "report.txt") === true
              ? { kind: "pass" }
              : { kind: "fail", blocking: ["span"] },
        }),
      ),
    ).toMatchObject({ ruling: "check-defect", check: "span", probes: [1] });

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
        z.recordFileVerdict([{ path: "book.xlsx", base64: book }]);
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
    const walled = wall.fail({ verify: slow });
    append(wall.log, FINDING, {
      solve: walled.solve,
      task: walled.task.taskId,
      ruling: null,
      error: "overloaded",
      walled: false,
    });
    expect((await auditRejection({ ...wall.reader, wallSeconds: 0.25 }, walled)).ruling).toBeNull();
    expect([runs, signals.at(-1)?.aborted]).toEqual([2, true]);
    expect(read(wall.log).at(-1)?.data).toMatchObject({ walled: true, ruling: null });
    runs = 0;
    const secondWall = setup([
      writeAnswer({ span: 10, members: [{ area: 3 }] }),
      verifySingle(),
      ruling({ ruling: "solver-fail", rule: "R1", field: SPAN, reason: "Late.", probes: [1] }),
    ]);
    expect(
      (await auditRejection({ ...secondWall.reader, wallSeconds: 0.25 }, wall.fail({ verify: slow }))).ruling,
    ).toBe("unclear");
    expect(read(wall.log).at(-1)?.data).toMatchObject({ ruling: "unclear" });

    const retried = setup([
      writeAnswer({ span: 11, members: [{ area: 3 }] }),
      verifySingle(),
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: `limit resets at ${new Date(Date.now() + 60_000).toISOString()}`,
      }),
      writeAnswer({ span: 10, members: [{ area: 3 }] }),
      verifySingle(),
      ruling({ ruling: "check-defect", check: "span", reason: "R1 allows 12.", probes: [1] }),
    ]);
    const waits: number[] = [];
    await auditRejection(
      {
        ...retried.reader,
        sleep: async (ms) => {
          waits.push(ms);
        },
      },
      retried.fail(),
    );
    expect(waits).toHaveLength(1);
    expect(read(retried.log).findLast((e) => e.kind === FINDING)?.data).toMatchObject({
      ruling: "check-defect",
      probeRows: [objectWith({ id: 1, moved: ["span"] })],
    });

    const refused = () => {
      throw new Error(`limit resets at ${new Date(Date.now() + 60_000).toISOString()}`);
    };
    const paid = writeAnswer({ span: 11, members: [{ area: 3 }] });
    for (const [turns, waited] of [
      [[refused, refused], 2],
      [[refused, paid, refused], 2],
      [[paid, refused, refused], 2],
      [[paid, refused, paid, refused], 1],
    ] as const) {
      const limited = setup([...turns, ruling(UNSETTLED)]);
      let slept = 0;
      const sleep = async () => {
        slept += 1;
      };
      const { ruling: found } = await auditRejection({ ...limited.reader, sleep }, limited.fail());
      expect([slept, found]).toEqual([waited, waited === 1 ? null : "unclear"]);
    }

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

  it("keeps revision defects in the verdict and the next audit after a conclusive probe", async () => {
    for (const finding of [
      { kind: "check-defect", check: "span", probe: 1, reason: "valid negative span rejected" },
      { kind: "coverage-defect", reason: "fabricated supporting values pass" },
      { kind: "objective-defect", probe: 1, reason: "wrong result earns full credit" },
      { kind: "vacuous-pass", rule: "R1", probe: 1, reason: "required work is missing" },
    ] as const) {
      const revision = setup([
        writeAnswer({ span: finding.kind === "check-defect" ? -1 : 15, members: [{ area: 3 }] }, TASK.taskId),
        verifyTask(TASK.taskId),
        badDefect(finding, finding.reason),
      ]);
      append(revision.log, "campaign.opened", { budget: { dollars: 1, reserve: 2 } });
      const result = await reviewDraft(
        revision.reader,
        revision.draftCase({
          pass: 2,
          previous: {
            checks: revision.checks,
            contract: objectiveContract,
            tasks: [TASK],
            summary: finding.reason,
          },
          contract: objectiveContract,
          verify: vacuousVerify,
        }),
      );
      const findings = [{ ...finding, task: TASK.taskId, family: TASK.family }];
      expect(result.verdict).toBe("defects");
      expect(result.findings).toEqual(findings);
      expect(persistedDraftDefects(read(revision.log), "d-2").latest).toEqual(result.findings);
      expect(read(revision.log).filter(({ kind }) => kind === "referee.turn")).toHaveLength(3);
    }
  });

  it("enforces Pass 1 probe/rule/item evidence gates, Pass 2 diff & baseline staging, and fail-open skips", async () => {
    const long = "An empty file passes. ".repeat(60).trim();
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
      verifyTask("t-1"),
      writeAnswer({ span: -1, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      callTool("write", { path: "work/t-1/deliverables/results.csv", content: "" }),
      verifyTask("t-1"),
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
      badDefect({ kind: "check-defect", probe: 1, reason: "actually passed" }, "pass"),
      badDefect({ kind: "check-defect", probe: 2, reason: "missing check" }, "no check"),
      badDefect({ kind: "check-defect", check: "other", probe: 2, reason: "wrong check" }, "bad check"),
      reviewCall({
        verdict: "defects",
        findings: [
          { kind: "vacuous-pass", task: "t-1", rule: "R1", check: "span", probe: 3, reason: long },
          { kind: "check-defect", task: "t-1", check: "span", probe: 2, reason: "span=-1 blocked" },
          { kind: "objective-defect", task: "t-1", probe: 1, reason: "span=999 scored 10" },
        ],
        summary: long,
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
    expect([res.summary, res.findings[0]?.reason]).toEqual([long, long]);
    expect(res.probes[2]?.texts).toEqual([
      { path: "file:results.csv", was: { lines: 2, bytes: 8 }, now: { lines: 0, bytes: 0 } },
    ]);
    const refused = refusedIn(s.log, "referee.draft.refused");
    expect(refused).toHaveLength(13);
    expect(refused.every(({ data }) => data.pass === 1)).toBe(true);
    for (const needle of [
      "published rule id from contract.rules",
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
          /\[Turn 1 of 150, \d+ s of 60 min used/u.test(data.text),
      ),
    ).toHaveLength(1);
    expect(JSON.stringify(read(s.log))).toContain("probe 1 of 150: 149 probes left");
    expect([unfinished(read(s.log)), billedBetween(read(s.log), 0) >= 0]).toEqual([[], true]);
    expect(s.sent[0]).toContain("note-1");
    expect(s.sent[0]).toContain("prior-finding-1");
    expect(s.sent[0]).toContain("Verify work/<task>/");
    expect(s.sent[0]).not.toContain("case/earlier.txt");
    expect(s.sent[1]).toContain(String.raw`a,b\n1,2\n`);
    expect(persistedDraftDefects(read(s.log)).attempts).toBe(1);

    const baselineControl = {
      taskId: "t-1",
      answer: { span: 5, members: [{ area: 1 }] },
      files: textFiles([
        { path: "results.csv", text: "a,b\n0,0\n" },
        { path: "baseline-only.txt", text: "baseline-content" },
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
          fauxToolCall("read", { path: "case/earlier.txt" }),
          fauxToolCall("read", { path: "case/t-1/baseline-1/deliverables/baseline-only.txt" }),
          fauxToolCall("read", { path: "case/t-1/reject-2/answer.json" }),
          fauxToolCall("read", { path: "case/t-1/input/inputs/big.csv", offset: 1200, limit: 10 }),
        ],
        TOOL_USE,
      ),
      callTool("write", { path: "case/t-1/input/inputs/big.csv", content: "local edit" }),
      writeAnswer({ span: 15, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      writeAnswer({ span: 15, members: [{ area: 3 }] }, "t-2"),
      verifyTask("t-2"),
      reviewCall({ verdict: "sound", findings: [], summary: "verified revision" }),
    ]);
    const pass2Res = await reviewDraft(
      pass2.reader,
      pass2.draftCase({
        pass: 2,
        contract: objectiveContract,
        tasks: [{ ...TASK, publicInput: { files: [{ path: "inputs/big.csv", text: bigCsv }] } }, task2],
        controls: [
          baselineControl,
          { ...CONTROL, files: csvFiles },
          { ...CONTROL, answer: { span: 99 }, refusedBy: "span" },
          control2,
        ],
        earlier: ["earlier regression"],
        priorFindings: ["independent check audit (vacuous-pass on t-1 [beam], probe #1): prior hole"],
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
    expect(refusedIn(pass2.log, "referee.draft.refused")).toHaveLength(0);
    for (const needle of [
      "case/changes.diff",
      "reject-2 (expected refusal by span)",
      "Earlier findings are in case/earlier.txt.",
    ])
      expect(pass2.sent[0]).toContain(needle);
    for (const needle of ["baseline-only.txt", "earlier regression", bigTail])
      expect(pass2.sent[0]).not.toContain(needle);
    expect(pass2.sent[0]?.length ?? 0).toBeLessThan(8000);
    for (const needle of [
      "earlier regression",
      "baseline-content",
      String.raw`\"span\":99`,
      "Prior audit summary: prior pass found hole",
      "Changed verifier tools",
      "Changed example tasks: t-1",
      "Removed example tasks: t-removed",
      "Old units.",
      "... (truncated)",
      bigTail,
    ]) {
      expect(pass2.sent[1]).toContain(needle);
    }
    expect(verifiedInputLen).toBe(bigCsv.length);
    for (const slot of ["t-1", "t-2"]) expect(pass2.sent.at(-1)).toContain(String.raw`"task ${slot}\n`);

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
    expect(persistedDraftDefects(read(toctou.log), "d-1")).toMatchObject({
      attempts: 2,
      latest: [{ reason: "prior hole" }],
    });
    expect(
      read(pass2.log).some(
        ({ kind, data }) =>
          kind === "referee.call" &&
          isString(data.text) &&
          /\[Turn 1 of 150, \d+ s of 60 min used/u.test(data.text),
      ),
    ).toBe(true);
    expect(JSON.stringify(read(pass2.log))).toContain("probe 1 of 150: 149 probes left");

    const binBook = storedZip([
      {
        path: "xl/worksheets/sheet1.xml",
        text: '<worksheet><sheetData><row><c t="inlineStr"><is><t>hello</t></is></c></row></sheetData></worksheet>',
      },
    ]).toString("base64");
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
        contract: WS_CONTRACT,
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
      "must conclusively probe every example (missing: t-1)",
    );
    expect(crossSession.sent[0]).not.toContain("case/changes.diff");

    const wsPathDefect = setup([
      callTool("write", { path: "probes/relocated/deliverables/Return.txt", content: "ok\n" }),
      callTool("verify_dir", { task: "t-1", dir: "probes/relocated" }),
      badDefect(
        {
          kind: "check-defect",
          check: "span",
          probe: 1,
          reason: "Public brief asks for deliverables/Return.txt while checker requires flat Return.txt.",
        },
        "checker rejects publicly requested deliverables/ path",
      ),
    ]);
    const wsPathRes = await reviewDraft(
      wsPathDefect.reader,
      wsPathDefect.draftCase({
        pass: 2,
        contract: WS_CONTRACT,
        controls: [
          {
            taskId: "t-1",
            answer: { files: ["Return.txt"] },
            files: [{ path: "Return.txt", base64: Buffer.from("ok\n").toString("base64"), text: "ok\n" }],
            refusedBy: null,
          },
        ],
        verify: async (_t, _a, _sig, files) =>
          files?.some((f) => f.path === "Return.txt") === true
            ? { kind: "pass" }
            : { kind: "fail", blocking: ["span"] },
      }),
    );
    expect(wsPathRes.verdict).toBe("defects");
    expect(wsPathDefect.sent[0]).not.toContain("original-extracted/");
    expect(wsPathRes.findings).toMatchObject([
      { kind: "check-defect", task: "t-1", check: "span", probe: 1 },
    ]);

    const pass2Unprobed = setup([
      badDefect(
        { kind: "coverage-defect", reason: "unprobed coverage note" },
        "zero-probe coverage note on pass 2",
      ),
    ]);
    const unprobedRes = await reviewDraft(
      pass2Unprobed.reader,
      pass2Unprobed.draftCase({ pass: 2, contract: objectiveContract }),
    );
    expect([unprobedRes.verdict, unprobedRes.findings.length]).toEqual(["defects", 1]);
    for (const needle of [
      "case/t-1/original-extracted/",
      "Trace one consequential fact from source through the accepted work",
    ]) {
      expect(crossSession.sent[0]).toContain(needle);
    }
    expect(crossSession.sent[1]).toContain("hello");

    const pngOnly = setup([
      callTool("write", { path: "work/t-1/extra.txt", content: "note\n" }),
      verifyTask("t-1"),
      reviewCall({ verdict: "sound", findings: [], summary: "checked png-only workspace" }),
    ]);
    const png1x1 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const pngRes = await reviewDraft(
      pngOnly.reader,
      pngOnly.draftCase({
        contract: WS_CONTRACT,
        controls: [
          {
            taskId: "t-1",
            answer: { files: ["chart.png"] },
            files: [{ path: "chart.png", base64: png1x1 }],
            refusedBy: null,
          },
        ],
      }),
    );
    expect(pngRes.verdict).toBe("sound");
    expect(pngOnly.sent[0]).not.toContain("original-extracted/");
    expect(
      read(crossSession.log).some(
        ({ kind, data }) =>
          kind === "referee.call" &&
          isString(data.text) &&
          /\[Turn 1 of 150, \d+ s of 60 min used/u.test(data.text),
      ),
    ).toBe(true);

    const wsAudit = setup([ruling(UNSETTLED)], "files");
    const binStored = storedFiles(wsAudit.log, [{ path: "book.xlsx", base64: binBook }]);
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
      wsAudit.fail({ contract: WS_CONTRACT, verify: async () => ({ kind: "fail", blocking: ["span"] }) }),
    );
    expect(wsAudit.sent[0]).toContain("case/original-extracted/");
    expect(wsAudit.sent[0]).toContain("case/accepted-extracted/");

    const emptyControls = setup([reviewCall({ verdict: "sound", findings: [], summary: "nothing to read" })]);
    const skippedEmpty = await reviewDraft(
      emptyControls.reader,
      emptyControls.draftCase({ controls: [{ ...CONTROL, refusedBy: "c1" }] }),
    );
    expect([skippedEmpty.verdict, emptyControls.calls()]).toEqual(["skipped", 0]);
    for (const [msgs, wantSummary, wantErr] of [
      [copies(150, verifyTask("t-1")), "draft audit recorded no verdict", undefined],
      [
        [fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider down" })],
        "draft audit skipped: provider down",
        "provider down",
      ],
    ] as const) {
      const open = setup([...msgs]);
      const { pass: _none, ...unnumbered } = open.draftCase();
      const skipped = await reviewDraft(open.reader, unnumbered);
      expect([skipped.verdict, skipped.summary, skipped.error]).toEqual(["skipped", wantSummary, wantErr]);
      expect(open.sent.findIndex((said) => said.includes("wrap up"))).toBe(wantErr === undefined ? 148 : -1);
      const logged = read(open.log).find(({ kind }) => kind === "referee.draft")?.data;
      expect([logged?.pass, logged?.error]).toEqual([1, wantErr ?? null]);
    }
  });

  it("stops at the turn that used up the budget", async () => {
    const { reader, log, draftCase } = setup([verifyTask("t-1"), verifyTask("t-1")]);
    append(log, "campaign.opened", { budget: { dollars: 0, reserve: 1 } });
    expect((await reviewDraft(reader, draftCase())).verdict).toBe("skipped");
    expect(read(log).filter(({ kind }) => kind === "referee.turn")).toHaveLength(1);
  });

  it("drops a sound review whose session then failed", async () => {
    const agy = join(scratch, "agy");
    writeFileSync(
      agy,
      `#!${process.execPath}
const { serverUrl, headers } = (await Bun.file(".agents/mcp_config.json").json()).mcpServers.anabasis;
for (const params of [
  { name: "write", arguments: { path: "work/t-1/answer.json", content: '{"span":15,"members":[{"area":3}]}' } },
  { name: "verify_dir", arguments: { task: "t-1" } },
  { name: "record_draft_review", arguments: { verdict: "sound", findings: [], summary: "read" } },
])
  await fetch(serverUrl, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
  }).then((said) => said.text());
console.log(JSON.stringify({ event: "result", result: { status: "ERROR", error: "gone" } }));`,
      { mode: 0o755 },
    );
    const models = backends({
      claude: { executable: "claude", compaction: "off", home: scratch },
      antigravity: { executable: agy },
    });
    const [model] = models.getModels("antigravity");
    if (model === undefined) throw new Error("no Antigravity model");
    const { draftCase } = setup([]);
    const target = draftCase();
    const { verdict, error } = await reviewDraft({ model, effort: "medium", models: () => models }, target);
    expect([verdict, error]).toEqual(["skipped", "gone"]);
    expect(refusedIn(target.log, "referee.draft.refused")).toEqual([]);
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

    const formThrow = setup([
      writeAnswer({ span: "x", members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      badDefect({ kind: "check-defect", check: "span", probe: 1, reason: "string throws" }, "bad"),
      reviewCall({ verdict: "sound", findings: [], summary: "no conclusive probe yet" }),
      writeAnswer({ span: 11, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      badDefect({ kind: "objective-defect", probe: 2, reason: "no objective to keep" }, "unscored"),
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
    ]).toEqual(["sound", 0, 3]);

    const itemVerify: Verifier = async (_t, a) => ({
      kind: "pass",
      objective: 0.9,
      scores: { accuracy: 0.9, ...(asRecord(a)?.span === 12 ? { report: 1 } : { report: 0.5, late: 1 }) },
    });
    const itemRun = setup([
      writeAnswer({ span: 13, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      ...["report", "missing", "late", "toString", "", undefined, "accuracy"].map((item) =>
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
    expect(refusedIn(itemRun.log, "referee.draft.refused")).toHaveLength(5);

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
    const lostCredit = {
      kind: "coverage-defect",
      probe: 1,
      reason: "another sound method falls from 0.95 to 0.7",
    };
    for (const [filed, verdict, findings] of [
      [reviewCall({ verdict: "sound", findings: [], summary: "sound" }), "sound", []],
      [badDefect(lostCredit, "sound method penalised"), "defects", [lostCredit]],
    ] as const) {
      const rubricRun = setup([
        writeAnswer({ span: 13, members: [{ area: 3 }] }, "t-1"),
        verifyTask("t-1"),
        writeAnswer({ span: 13, members: [{ area: 3 }] }, "t-2"),
        verifyTask("t-2"),
        badDefect(
          {
            kind: "objective-defect",
            item: "accuracy",
            probe: 1,
            reason: "unchanged item despite a large overall penalty",
          },
          "penalised",
        ),
        filed,
      ]);
      const result = await reviewDraft(
        rubricRun.reader,
        rubricRun.draftCase({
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
      );
      expect(result.verdict).toBe(verdict);
      expect(result.findings).toMatchObject([...findings]);
      expect(refusedIn(rubricRun.log, "referee.draft.refused")).toHaveLength(1);
    }
  });

  it("enforces float-boundary objective-defect thresholds and scalar prompt phrasing", async () => {
    const unitContract: Contract = {
      ...CONTRACT,
      objective: { quantity: "score", direction: "higher", scale: "unit", items: [{ id: "acc", weight: 1 }] },
    };
    for (const [before, objective, acc, verdict, refused] of [
      [{ objective: 0.35 }, 0.34, 0.35, "defects", 1],
      [{ objective: 0.35 }, 0.35, 0.34, "sound", 2],
      [{}, 0.35, 0.35, "sound", 2],
    ] as const) {
      const seat = setup([
        writeAnswer({ span: 13, members: [{ area: 3 }] }, "t-1"),
        verifyTask("t-1"),
        badDefect({ kind: "objective-defect", item: "acc", probe: 1, reason: "keeps its score" }, "edge"),
        badDefect({ kind: "coverage-defect", probe: 1, reason: "loses credit" }, "edge"),
        reviewCall({ verdict: "sound", findings: [], summary: "a drop of 0.01" }),
      ]);
      const result = await reviewDraft(
        seat.reader,
        seat.draftCase({
          contract: unitContract,
          verify: async (_t, a) =>
            asRecord(a)?.span === 12
              ? { kind: "pass", ...before, scores: { acc: 0.35 } }
              : { kind: "pass", objective, scores: { acc } },
        }),
      );
      expect(result.verdict).toBe(verdict);
      expect(refusedIn(seat.log, "referee.draft.refused")).toHaveLength(refused);
    }

    const scalarPromptSeat = setup([
      writeAnswer({ span: 12.5, members: [{ area: 3 }] }, "t-1"),
      verifyTask("t-1"),
      reviewCall({ verdict: "sound", findings: [], summary: "scalar ok" }),
    ]);
    await reviewDraft(
      scalarPromptSeat.reader,
      scalarPromptSeat.draftCase({
        canJudge: false,
        contract: objectiveContract,
        verify: async (_t, a) => {
          const span = asRecord(a)?.span;
          return { kind: "pass", objective: span === 12 ? 10 : isNumber(span) ? span : 10 };
        },
      }),
    );
    expect(scalarPromptSeat.sent[0]).toContain("of the larger absolute measure (higher values are worse)");
    expect(scalarPromptSeat.sent[0]).toContain("This campaign has no Judge");
    expect(scalarPromptSeat.sent[0]).toContain("Challenge any grading formula, even in the brief");

    const mixedContract: Contract = {
      ...CONTRACT,
      objective: {
        quantity: "score",
        direction: "higher",
        scale: "unit",
        items: [
          { id: "acc", weight: 1 },
          { id: "memo", weight: 1, kind: "judge", criterion: "Assess decision consequence." },
        ],
      },
    };
    const covSeat = setup([
      badDefect({ kind: "coverage-defect", probe: 1, reason: "has probe" }, "bad1"),
      badDefect({ kind: "vacuous-pass", rule: "R1", reason: "missing probe" }, "bad3"),
      writeAnswer({ span: 99, members: [{ area: 1 }] }, "t-1"),
      verifyTask("t-1"),
      reviewCall({
        verdict: "sound",
        findings: [{ kind: "coverage-defect", task: "t-1", reason: "annex obligation unchecked" }],
        summary: "sound, yet with a finding",
      }),
      reviewCall({
        verdict: "defects",
        findings: [
          { kind: "coverage-defect", task: "t-1", reason: "annex obligation unchecked" },
          { kind: "coverage-defect", task: "t-1", item: "memo", reason: "grades heading count" },
          { kind: "coverage-defect", task: "own", reason: "refuses 4.0 for 4" },
        ],
        summary: "coverage holes",
      }),
    ]);
    const covRes = await reviewDraft(
      covSeat.reader,
      covSeat.draftCase({ contract: mixedContract, tried: [{ taskId: "t-9", answer: ANSWER }] }),
    );
    expect(covSeat.sent[0]).not.toContain("original, solver");
    expect(covSeat.sent[0]).not.toContain("Host acceptance notes");
    expect(covSeat.sent[0]).toContain("The Judge decides unless code favours one harness");
    expect(covSeat.sent[0]).toContain("Judge criterion (memo): Assess decision consequence.");
    const direct = setup([
      verifyTask("t-1"),
      reviewCall({ verdict: "sound", findings: [], summary: "ready" }),
    ]);
    await reviewDraft(
      direct.reader,
      direct.draftCase({
        contract: {
          ...CONTRACT,
          objective: {
            quantity: "quality",
            direction: "higher",
            items: [
              { id: "figure", kind: "judge", criterion: "Check that the chart supports the decision." },
            ],
          },
        },
      }),
    );
    expect(direct.sent[0]).toContain("The Judge ranks valid work");
    expect(direct.sent[0]).toContain("Judge criterion (figure): Check that the chart supports the decision.");
    expect(direct.sent[0]).not.toContain("The Judge decides unless");
    expect([covRes.verdict, covRes.findings.length]).toEqual(["defects", 3]);
    expect(refusedIn(covSeat.log, "referee.draft.refused")).toHaveLength(3);
    expect(covRes.findings.map((f) => formatDraftFinding(f))).toEqual([
      "independent check audit (coverage-defect on t-1 [beam]): annex obligation unchecked",
      "independent check audit (coverage-defect on t-1 [beam], item memo): grades heading count",
      "independent check audit (coverage-defect on own): refuses 4.0 for 4",
    ]);
    const [firstCov] = covRes.findings;
    if (firstCov === undefined) throw new Error("expected first coverage finding");
    const { family: _ignored, ...withoutFamily } = firstCov;
    expect(formatDraftFinding(withoutFamily, "arch")).toBe(
      "independent check audit (coverage-defect on t-1 [arch]): annex obligation unchecked",
    );
    for (const previous of [undefined, { contract: CONTRACT, tasks: [TASK], summary: "missed t-1" }]) {
      const revSeat = setup([
        writeAnswer({ span: 99, members: [{ area: 1 }] }, "t-2"),
        verifyTask("t-2"),
        reviewCall({ verdict: "sound", findings: [], summary: "missed t-1" }),
        writeAnswer({ span: 99, members: [{ area: 1 }] }, "t-1"),
        verifyTask("t-1"),
        reviewCall({ verdict: "sound", findings: [], summary: "checked both" }),
      ]);
      const revChecked = await reviewDraft(
        revSeat.reader,
        revSeat.draftCase({
          tasks: [
            { taskId: "t-1", family: "beam", publicInput: { load: 5 }, hidden: null },
            { taskId: "t-2", family: "beam", publicInput: { load: 6 }, hidden: null },
          ],
          controls: [
            { taskId: "t-1", answer: { span: 10, members: [{ area: 1 }] }, refusedBy: null },
            { taskId: "t-2", answer: { span: 10, members: [{ area: 1 }] }, refusedBy: null },
          ],
          ...keyIfDefined("previous", previous && { ...previous, checks: revSeat.checks }),
        }),
      );
      expect([revChecked.verdict, refusedIn(revSeat.log, "referee.draft.refused")[0]?.data.why]).toEqual([
        "sound",
        "a sound verdict must conclusively probe every example (missing: t-1)",
      ]);
    }
  });

  it("folds draft audit history exhaustively across 40 sequences and preserves Pass 1 defects across retryable provider errors", () => {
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
          error: verdict === "defects" ? "provider disconnected after verdict" : null,
          probeRows: [],
        },
      }));
      const counted = audits.flatMap((v, i) => (v === "skipped" ? [] : [{ v, i }]));
      const open = counted.slice(counted.findLastIndex(({ v }) => v === "sound") + 1);
      const folded = persistedDraftDefects(events);
      expect({
        attempts: folded.attempts,
        latest: folded.latest.map(({ reason }) => reason),
        sessionAudits: folded.sessionAudits,
        earlier: folded.earlier.length,
      }).toEqual({
        attempts: audits.length,
        latest: open.slice(-1).map(({ i }) => String(i)),
        sessionAudits: audits.length - audits.lastIndexOf("sound") - 1,
        earlier: Math.max(0, open.length - 1),
      });
      checked += 1;
    }
    const draftEv = (verdict: string, reason: string | null, extra: JsonObject = {}): LogEvent => ({
      at: "",
      kind: "referee.draft",
      data: {
        session: "d-1",
        verdict,
        findings: reason === null ? [] : [{ kind: "vacuous-pass", task: "t-1", probe: 1, reason }],
        summary: reason ?? verdict,
        probeRows: [],
        ...extra,
      },
    });
    expect(checked).toBe(40);
    const interrupted: LogEvent[] = [
      {
        at: "",
        kind: "referee.draft",
        data: {
          session: "d-1",
          verdict: "defects",
          findings: [{ kind: "coverage-defect", task: "t-1", reason: "missing evidence" }],
        },
      },
      {
        at: "",
        kind: "referee.draft",
        data: { session: "d-1", verdict: "sound", error: "transcript incomplete" },
      },
      { at: "", kind: "exam.drafted", data: { session: "d-1" } },
    ];
    expect(persistedDraftDefects(interrupted, "d-2")).toMatchObject({
      attempts: 2,
      sessionAudits: 0,
      latest: [{ task: "t-1" }],
    });
    expect(
      persistedDraftDefects([
        draftEv("defects", "old"),
        { at: "", kind: "exam.drafted", data: { session: "d-1" } },
      ]),
    ).toEqual({ attempts: 1, sessionAudits: 0, latest: [], earlier: [], draftDigest: null });
    expect(
      persistedDraftDefects([
        draftEv("defects", "kept", { summary: "pass-1 defects" }),
        draftEv("skipped", null, { summary: "draft audit skipped: 429", error: "429" }),
        { at: "", kind: "exam.drafted", data: { session: "d-1" } },
      ]),
    ).toMatchObject({ attempts: 2, sessionAudits: 1, latest: [{ reason: "kept" }] });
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
    expect(agreement(events, new Map([["e", "check-defect"]] as const)).caught).toBe(0);
    const allUnclearDefects = agreement(
      [
        ...Array.from({ length: 8 }, (_, i) => ruled(`d-${String(i)}`, "unclear")),
        ...Array.from({ length: 22 }, (_, i) => ruled(`s-${String(i)}`, "solver-fail")),
      ],
      new Map([
        ...Array.from({ length: 8 }, (_, i) => [`d-${String(i)}`, "check-defect" as const] as const),
        ...Array.from({ length: 22 }, (_, i) => [`s-${String(i)}`, "solver-fail" as const] as const),
      ]),
    );
    expect([allUnclearDefects.caught, clears(allUnclearDefects, VERDICT_BAR)]).toEqual([0, false]);
    expect(agreement(events, new Map())).toMatchObject({ observed: null, kappa: null, pabak: null });
    expect(agreement(events, new Map([["c", "solver-fail"]] as const))).toMatchObject({
      voided: 0,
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

describe("audit deliverable staging, engine mounts, and exact-byte replicate reuse", () => {
  const fileContract: Contract = {
    answerFormat: { type: "object" },
    conventions: "Plain text.",
    rules: [
      { id: "R1", statement: "No row of data.csv is marked bad." },
      { id: "R2", statement: "The answer holds summary.md." },
      { id: "R3", statement: "A span is at most 10 m." },
    ],
    scope: "Fixture.",
  };
  const fileTask: Task = { taskId: "t-1", family: "ledger", publicInput: {}, hidden: {} };
  const badRow = "row-bad";
  const csvText = `${[
    "id,label",
    ...Array.from(
      { length: 400 },
      (_, at) => `${String(at)},${at === 390 ? badRow : "row-good"}-${"x".repeat(20)}`,
    ),
  ].join("\n")}\n`;
  const submitted = [
    { path: "data.csv", text: csvText },
    { path: "ids.txt", text: "1\n".repeat(100) },
  ];
  const makeFileChecks = () =>
    writeBrief(join(scratch, `file-checks-${String(++seq)}`), [
      truthCheck("rows", "R1", { filePaths: ["data.csv"] }),
      truthCheck("summary", "R2", { filePaths: ["summary.md"] }),
      truthCheck("span", "R3", { artifactPaths: [SPAN] }),
    ]);
  const fileVerify: Verifier = async (task, answer, _signal, files = []) => {
    const blocking = [
      ...(files.find((f) => f.path === "data.csv")?.text?.includes(badRow) === true ? ["rows"] : []),
      ...(asRecord(task.publicInput)?.summary !== false && !files.some((f) => f.path === "summary.md")
        ? ["summary"]
        : []),
      ...(JSON.stringify(answer).includes('"span":12') ? ["span"] : []),
    ];
    return blocking.length === 0 ? { kind: "pass" } : { kind: "fail", blocking };
  };

  it("stages deliverables, unpacked inputs, missing-file probes, collision-safe .extracted.txt, binary ZIPs, and walled engines", async () => {
    const fChecks = makeFileChecks();
    const runFiles = async (
      files: readonly { path: string; text: string }[],
      blocking: readonly string[],
      responses: ReturnType<typeof fauxAssistantMessage>[],
      task: Task = fileTask,
      onVerify?: (asked: Task) => void,
    ) => {
      const sentCtx: TranscriptContext[] = [];
      const reader = fauxReader(responses, (ctx) => {
        sentCtx.push(structuredClone(ctx));
      });
      const log = join(scratch, `file-read-${String(++seq)}.jsonl`);
      const kept = files.map(({ path, text }) => ({
        path,
        text,
        base64: Buffer.from(text).toString("base64"),
      }));
      append(log, "verdict", {
        solve: "s-1",
        task: fileTask.taskId,
        answer: { span: blocking.includes("span") ? 12 : 9 },
        ...keysIf(kept.length > 0, () => ({ files: storedFiles(log, kept) })),
        kind: "fail",
        blocking: [...blocking],
      });
      const given: string[][] = [];
      const finding = await auditRejection(reader, {
        solve: "s-1",
        task,
        contract: fileContract,
        checks: fChecks,
        log,
        verify: async (asked, answer, sig, rec) => {
          onVerify?.(asked);
          given.push((rec ?? []).map(({ path }) => path));
          return fileVerify(asked, answer, sig, rec);
        },
      });
      const results = (sentCtx.at(-1)?.messages ?? []).flatMap((m) =>
        m.role === "toolResult" ? [m.content.map((p) => (p.type === "text" ? p.text : "")).join("")] : [],
      );
      const events = read(log);
      return {
        finding,
        given,
        results,
        opening: JSON.stringify(sentCtx[0]),
        refused: events.filter(({ kind }) => kind === "referee.refused").map(({ data }) => data.why),
        rows: events.findLast(({ kind }) => kind === FINDING)?.data.probeRows,
      };
    };

    const tailMarker = "TAIL_MARKER_ROW_9999";
    const bigCsv = `id,val\n${"1,abcdef0123456789\n".repeat(1200)}9999,${tailMarker}\n`;
    const bigTask: Task = {
      taskId: "t-big",
      family: "ledger",
      publicInput: {
        summary: false,
        files: [
          { path: "memo.txt", text: "Short memo.\n" },
          { path: "big/input.csv", text: bigCsv },
          "raw",
          { path: "bad.bin", base64: "not-base64!" },
        ],
      },
      hidden: { blob: `${"h".repeat(25_000)}HIDDEN_TAIL_999` },
    };
    let verifiedBigLen = 0;
    const s = await runFiles(
      submitted,
      ["rows", "span"],
      [
        callTool("read", { path: "case/original/deliverables/data.csv", offset: 385, limit: 15 }),
        callTool("read", { path: "case/input/big/input.csv", offset: 1200, limit: 10 }),
        callTool("read", { path: "case/task.json" }),
        callTool("write", { path: "work/deliverables/data.csv", content: "id,label\n1,row-good\n" }),
        verifySingle(),
        callTool("edit", { path: "work/deliverables/data.csv", oldText: badRow, newText: "row-new" }),
        verifySingle(),
        writeAnswer({ span: 9 }),
        verifySingle(),
        ruling({
          ruling: "solver-fail",
          rule: "R1",
          field: "file:data.csv",
          reason: "A bad row.",
          probes: [1],
        }),
      ],
      bigTask,
      (asked) => {
        const list = asRecord(asked.publicInput)?.files;
        const big = (Array.isArray(list) ? list : []).map(asRecord).find((r) => r?.path === "big/input.csv");
        if (isString(big?.text)) verifiedBigLen = big.text.length;
      },
    );
    expect([
      s.opening.includes(badRow),
      s.opening.includes(tailMarker),
      s.opening.includes("HIDDEN_TAIL_999"),
      s.opening.length < 8000,
      verifiedBigLen === bigCsv.length,
      s.results[0]?.includes(badRow),
      s.results[1]?.includes(tailMarker),
      s.results[2]?.includes("HIDDEN_TAIL_999"),
    ]).toEqual([false, false, false, true, true, true, true, true]);
    const was = { lines: 401, bytes: Buffer.byteLength(csvText) };
    expect(s.results[4]).toContain(
      `file:data.csv changed (401 lines, ${String(was.bytes)} bytes -> 2 lines, 20 bytes)`,
    );
    expect(s.rows).toEqual([
      objectWith({
        id: 1,
        moved: ["rows"],
        texts: [{ path: "file:data.csv", was, now: { lines: 2, bytes: 20 } }],
      }),
      objectWith({
        id: 2,
        moved: ["rows"],
        texts: [{ path: "file:data.csv", was, now: { lines: 401, bytes: was.bytes } }],
      }),
      objectWith({ id: 3, moved: ["span"], texts: [] }),
    ]);
    expect([s.finding.ruling, s.finding.field, s.refused]).toEqual(["solver-fail", "file:data.csv", []]);

    const bare = await runFiles(
      submitted,
      ["rows", "span"],
      [
        writeAnswer({ span: 9 }),
        verifySingle(),
        ruling({ ruling: "solver-fail", rule: "R3", field: "span", reason: "Bad span.", probes: [1] }),
      ],
      bigTask,
    );
    expect([bare.finding.field, bare.refused]).toEqual([SPAN, []]);

    const addMissing = await runFiles(
      [{ path: "data.csv", text: "id,label\n1,row-good\n" }],
      ["summary"],
      [
        ruling({
          ruling: "solver-fail",
          rule: "R2",
          field: "file:summary.md",
          reason: "No summary.",
          probes: [],
        }),
        callTool("write", { path: "work/deliverables/summary.md", content: "Summary.\n" }),
        verifySingle(),
        ruling({
          ruling: "solver-fail",
          rule: "R2",
          field: "file:notes.md",
          reason: "No summary.",
          probes: [1],
        }),
        ruling({
          ruling: "solver-fail",
          rule: "R2",
          field: "file:summary.md",
          reason: "No summary.",
          probes: [1],
        }),
      ],
    );
    expect([addMissing.finding.field, addMissing.given]).toEqual([
      "file:summary.md",
      [["data.csv"], ["data.csv", "summary.md"]],
    ]);
    expect(addMissing.refused).toEqual([
      containing("once a probe has added it"),
      containing("once a probe has added it"),
    ]);
    expect(addMissing.results[2]).toContain("file:summary.md added (1 line, 9 bytes)");

    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]);
    const origZip = storedZip([
      { path: "xl/workbook.xml", text: '<workbook><sheet name="Population"/></workbook>' },
      { path: "xl/media/chart.png", text: binary },
    ]);
    const editedZip = storedZip([
      { path: "xl/workbook.xml", text: '<workbook><sheet name="Sheet1"/></workbook>' },
      { path: "xl/media/chart.png", text: binary },
    ]);
    const binFiles: AnswerFile[] = textFiles([
      { path: "analysis.xlsx", base64: origZip.toString("base64") },
      { path: "chart.png", base64: binary.toString("base64") },
      { path: "notes.txt", base64: Buffer.from("plain\n").toString("base64") },
    ]);
    let seenZip: Buffer | null = null;
    const verifyZip: Verifier = async (_t, _a, _sig, rec) => {
      const wb = rec?.find((f) => f.path === "analysis.xlsx");
      if (wb === undefined) return { kind: "fail", blocking: ["check-xlsx"] };
      seenZip = Buffer.from(wb.base64, "base64");
      const xml = zipMembers(seenZip, 1024 * 1024).members.find((m) => m.path === "xl/workbook.xml");
      return xml?.data.toString("utf8").includes('name="Population"') === true
        ? { kind: "pass" }
        : { kind: "fail", blocking: ["check-xlsx"] };
    };
    const recRows: ProbeRow[] = [];
    let firstOut = "";
    let firstSeenZip: Buffer | null = null;
    await inAuditWorkspace(
      {
        id: "zip-test",
        checks: fChecks,
        contract: fileContract,
        targets: [{ slot: fileTask.taskId, task: fileTask, answer: {}, files: binFiles }],
        singleSlot: true,
      },
      async (ws) => {
        expect([
          existsSync(join(ws.cwd, "case/original/analysis.xlsx.extracted.txt")),
          existsSync(join(ws.cwd, "case/original/chart.png.extracted.txt")),
          existsSync(join(ws.cwd, "case/original/notes.txt.extracted.txt")),
          existsSync(join(ws.cwd, "probes")),
        ]).toEqual([true, false, false, true]);
        const tool = verifyDirTool({
          cwd: ws.cwd,
          verify: verifyZip,
          targets: [{ slot: fileTask.taskId, task: fileTask, answer: {}, files: binFiles }],
          singleSlot: true,
          onRow: (_t, r) => {
            recRows.push(r);
          },
          used: () => recRows.length,
        });
        writeFileSync(join(ws.cwd, "work/deliverables/analysis.xlsx"), editedZip);
        firstOut = JSON.stringify(await invoke(tool, { keep: true }));
        firstSeenZip = seenZip;
        expect(readFileSync(join(ws.cwd, "work/deliverables/analysis.xlsx")).equals(editedZip)).toBe(true);
        rmSync(join(ws.cwd, "work/deliverables/notes.txt"));
        await invoke(tool, {});
        expect([
          readFileSync(join(ws.cwd, "work/deliverables/analysis.xlsx")).equals(origZip),
          existsSync(join(ws.cwd, "work/deliverables/notes.txt")),
        ]).toEqual([true, true]);
        writeFileSync(join(ws.cwd, "work/deliverables/added.png"), binary);
        await invoke(tool, {});
        writeFileSync(join(ws.cwd, "work/deliverables/notes.txt"), binary);
        const mixedOut = JSON.stringify(await invoke(tool, {}));
        expect([mixedOut.includes("file:notes.txt changed"), mixedOut.includes("removed")]).toEqual([
          true,
          false,
        ]);
      },
    );
    expect([
      firstOut.includes("file:analysis.xlsx changed"),
      firstOut.includes("lines,"),
      recRows[0]?.changed.kind,
      recRows[0]?.texts,
      recRows[2]?.texts,
    ]).toEqual([true, false, "fail", [], []]);
    expect(recRows[1]?.texts).toContainEqual({
      path: "file:notes.txt",
      was: { lines: 1, bytes: 6 },
      now: null,
    });
    expect(
      (firstSeenZip === null ? [] : zipMembers(firstSeenZip, 1024 * 1024).members)
        .find((m) => m.path === "xl/media/chart.png")
        ?.data.equals(binary),
    ).toBe(true);

    const wsContract: Contract = {
      conventions: fileContract.conventions,
      rules: fileContract.rules,
      scope: fileContract.scope,
    };
    await inAuditWorkspace(
      {
        id: "png-only",
        checks: fChecks,
        contract: wsContract,
        targets: [
          {
            slot: fileTask.taskId,
            task: fileTask,
            answer: { files: ["chart.png"] },
            files: [{ path: "chart.png", base64: binary.toString("base64") }],
          },
        ],
        singleSlot: true,
      },
      async (ws) => {
        expect([
          existsSync(join(ws.cwd, "case/original-extracted")),
          existsSync(join(ws.cwd, "case/original-extracted/chart.png.extracted.txt")),
        ]).toEqual([false, false]);
      },
    );

    const engineChecks = writeBrief(join(scratch, "eng-checks"), [
      truthCheck("check-eng", "R1", {
        artifactPaths: ["$"],
        evidence: { kind: "external", requiredToolIds: ["eng-demo"] },
      }),
    ]);
    const engineTools = join(scratch, "eng-tools");
    mkdirSync(join(engineTools, "bin"), { recursive: true });
    writeFileSync(join(engineTools, "bin", "eng-demo"), "#!/bin/sh\necho engine-ok\n");
    chmodSync(join(engineTools, "bin", "eng-demo"), 0o755);
    await inAuditWorkspace(
      {
        id: "walled-eng",
        checks: engineChecks,
        contract: fileContract,
        targets: [{ slot: fileTask.taskId, task: fileTask, answer: {}, files: [] }],
        singleSlot: true,
        sandbox: { repoRoot: resolve("."), engines: { checks: engineChecks, tools: engineTools } },
      },
      async (ws) => {
        const bash = ws.tools.find((t) => t.name === "bash");
        expect([
          bash?.description.includes("eng-demo"),
          bash?.description.includes("Use bash freely"),
        ]).toEqual([true, true]);
        let out = "";
        const ran = await ws.env.exec(
          "echo scratch > case/checks/brief.json && echo local > case/task.json && eng-demo",
          {
            cwd: ws.cwd,
            onOutput: (chunk) => {
              out += chunk;
            },
          },
          BACKGROUND_CONTEXT,
        );
        expect(ran.ok && out.trim()).toBe("engine-ok");
        expect(readFileSync(join(ws.cwd, "case/checks/brief.json"), "utf8")).toBe("scratch\n");
        expect(readFileSync(join(engineChecks, "brief.json"), "utf8")).toContain("check-eng");
      },
    );
  });

  it("reuses settled rulings only across exact-byte comparison replicates without cross-answer, file, condition, or human-overturn bleed", async () => {
    const fChecks = makeFileChecks();
    const log = join(scratch, `reuse-${String(++seq)}.jsonl`);
    const task: Task = { taskId: "t-reuse", family: "ledger", publicInput: { summary: false }, hidden: {} };
    const reg = (cond: ReturnType<typeof conditionOf>) => {
      const id = hashJsonValue(cond);
      append(log, "condition.recorded", { id, condition: requireJsonValue(cond) });
      return id;
    };
    const condV1 = conditionOf("v-reuse-1", "h-1");
    const [cidV1, cidV2, cidContract2, cidTools2, cidWalled, cidDual, cidExhausted] = [
      reg(condV1),
      reg(conditionOf("v-reuse-2", "h-1")),
      reg({ ...condV1, contract: "contract-2" }),
      reg({ ...condV1, verifierTools: "tools-2" }),
      reg(conditionOf("v-reuse-walled", "h-1")),
      reg(conditionOf("v-reuse-dual", "h-1")),
      reg(conditionOf("v-reuse-exhausted", "h-1")),
    ];
    const recordSolve = (
      solve: string,
      comparison: string | undefined,
      blocking: readonly string[],
      cid: string = cidV1,
      extra?: { readonly span?: number; readonly csv?: string },
    ) => {
      append(log, "solve.started", { solve, condition: cid, ...keyIfDefined("comparison", comparison) });
      const files =
        extra?.csv === undefined
          ? undefined
          : storedFiles(log, [{ path: "data.csv", base64: Buffer.from(extra.csv).toString("base64") }]);
      append(log, "verdict", {
        solve,
        task: task.taskId,
        answer: { span: extra?.span ?? (blocking.includes("span") ? 12 : 9) },
        ...keyIfDefined("files", files),
        kind: "fail",
        blocking: [...blocking],
      });
    };
    const found = (solve: string, data: JsonObject) =>
      append(log, FINDING, { solve, task: task.taskId, ...data });
    const defect = (solve: string, extra: JsonObject = {}) =>
      found(solve, { ruling: "check-defect", check: "span", probes: [1], ...extra });

    recordSolve("s-1", "g-1", ["span"]);
    defect("s-1", { rule: null, field: null, reason: "check over-strict" });
    append(log, "solve.started", { solve: "s-fault", condition: cidV1, comparison: "g-1" });
    append(log, "verdict", {
      solve: "s-fault",
      task: task.taskId,
      answer: "x",
      kind: "fail",
      fault: "not JSON",
    });
    found("s-fault", { ruling: "solver-fail", check: null, reason: "format", probes: [] });
    recordSolve("s-null-replay", "g-1", ["span"], cidV1);
    found("s-null-replay", { ruling: null, reason: "the replay reached no verdict: timeout", probes: [] });
    recordSolve("s-2", "g-1", ["span"], cidV1);
    recordSolve("s-4", "g-2", ["span"], cidV1);
    recordSolve("s-diff-answer", "g-1", ["span"], cidV1, { span: 13 });
    recordSolve("s-diff-file", "g-1", ["span"], cidV1, { csv: "id,label\n1,bad\n" });
    recordSolve("s-3", "g-1", ["rows"], cidV1);
    recordSolve("s-v2", "g-1", ["span"], cidV2);
    recordSolve("s-contract2", "g-2", ["span"], cidContract2);
    recordSolve("s-tools2", "g-2", ["span"], cidTools2);
    recordSolve("s-nocond", "g-1", ["span"], "missing-cond");
    recordSolve("s-5", undefined, ["span"], cidV1);
    recordSolve("s-ef-1", "g-1", ["span"], cidV1, { span: 14, csv: "id\n1\n" });
    found("s-ef-1", {
      ruling: "solver-fail",
      rule: "R3",
      field: SPAN,
      reason: "span=14 exceeds 10",
      probes: [1],
    });
    recordSolve("s-ef-same", "g-2", ["span"], cidV1, { span: 14, csv: "id\n1\n" });
    recordSolve("s-ef-other-file", "g-2", ["span"], cidV1, { span: 14, csv: "id\n2\n" });
    recordSolve("s-walled", "g-walled", ["span"], cidWalled);
    defect("s-walled", { walled: true, probes: [] });
    recordSolve("s-after-walled", "g-walled", ["span"], cidWalled);
    recordSolve("b-1", "g-d1", ["span"], cidDual);
    defect("b-1");
    recordSolve("b-2", "g-d2", ["span"], cidDual);
    defect("b-2");
    append(log, "comparison.reported", { session: "g-d1", settled: { labels: { "b-1": "solver-fail" } } });
    recordSolve("b-3", "g-d3", ["span"], cidDual);
    recordSolve("s-exhausted", "g-exh", ["span"], cidExhausted);
    found("s-exhausted", {
      ruling: "unclear",
      reason: "the Referee recorded no ruling",
      walled: false,
      probes: [],
    });
    recordSolve("s-after-exhausted", "g-exh", ["span"], cidExhausted);

    let llmCalls = 0;
    const reader = fauxReader(
      Array.from({ length: 16 }, () => () => {
        llmCalls += 1;
        return ruling(UNSETTLED);
      }),
    );
    const run = (solve: string, blk: readonly string[]) =>
      auditRejection(reader, {
        solve,
        task,
        contract: fileContract,
        checks: fChecks,
        log,
        verify: async () => ({ kind: "fail", blocking: [...blk] }),
      });

    expect(await run("s-2", ["span"])).toMatchObject({ ruling: "check-defect", check: "span", probes: [] });
    expect(await run("s-4", ["span"])).toMatchObject({
      ruling: "check-defect",
      check: "span",
      probes: [],
      reason: containing("from earlier solve s-1 in comparison g-1"),
    });
    expect(await run("s-ef-same", ["span"])).toMatchObject({
      ruling: "solver-fail",
      rule: "R3",
      field: SPAN,
      probes: [],
      reason: containing("from earlier solve s-ef-1 in comparison g-1"),
    });
    expect(llmCalls).toBe(0);

    for (const [solve, blk] of [
      ["s-diff-answer", ["span"]],
      ["s-diff-file", ["span"]],
      ["s-ef-other-file", ["span"]],
      ["s-3", ["rows"]],
      ["s-v2", ["span"]],
      ["s-contract2", ["span"]],
      ["s-tools2", ["span"]],
      ["s-nocond", ["span"]],
      ["s-5", ["span"]],
      ["s-after-walled", ["span"]],
      ["b-3", ["span"]],
      ["s-after-exhausted", ["span"]],
    ] as const) {
      expect((await run(solve, blk)).ruling).toBe("unclear");
    }
    expect(llmCalls).toBe(12);

    append(log, "comparison.reported", { session: "g-2", settled: { labels: { "s-4": "solver-fail" } } });
    recordSolve("s-after-reused-settled", "g-3", ["span"]);
    expect((await run("s-after-reused-settled", ["span"])).ruling).toBe("unclear");
    append(log, "checker.read", { checks: "reloaded" });
    recordSolve("s-after-reload", "g-4", ["span"], cidV2);
    expect((await run("s-after-reload", ["span"])).ruling).toBe("unclear");
    expect(llmCalls).toBe(14);

    const events = read(log);
    const reusedRow = events.find(({ kind, data }) => kind === FINDING && data.solve === "s-2");
    const crossCompRow = events.find(({ kind, data }) => kind === FINDING && data.solve === "s-4");
    expect([reusedRow?.data.reusedFrom, crossCompRow?.data.reusedFrom, reusedRow?.data.reader]).toEqual([
      "s-1",
      "s-1",
      undefined,
    ]);
    const agree = agreement(
      events,
      new Map([
        ["s-1", "check-defect"],
        ["s-2", "solver-fail"],
      ]),
    );
    expect([
      agree.table["check-defect"]["check-defect"],
      agree.table["solver-fail"]["check-defect"],
      agree.unruled,
    ]).toEqual([1, 0, ["s-2"]]);
  });

  it("enforces DELIVERABLES bounds in textFiles (H5) and serialises concurrent verify_dir probe slots", async () => {
    const small = Array.from({ length: DELIVERABLES.count - 1 }, (_, i) => ({ path: String(i), text: "x" }));
    const full = { path: "large", text: "a".repeat(DELIVERABLES.bytes - small.length) };
    expect(textFiles([...small, full])).toHaveLength(DELIVERABLES.count);
    expect(() => textFiles([...small, { path: "a", text: "" }, { path: "b", text: "" }])).toThrow(/bounds/u);
    expect(() => textFiles([...small, { ...full, text: `${full.text}x` }])).toThrow(/bounds/u);

    const tmp = mkdtempSync(join(tmpdir(), "probe-race-"));
    try {
      const workDir = join(tmp, "work");
      mkdirSync(workDir, { recursive: true });
      writeFileSync(join(workDir, "out.txt"), "mutated");
      const task: Task = { taskId: "t-race", family: "f", publicInput: { v: 1 }, hidden: { v: 1 } };
      const rows: ProbeRow[] = [];
      const [started, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<VerifyResult>()];
      const slowVerify: Verifier = (_t, _a, _sig, files) => {
        if (files?.some((f) => f.text === "mutated") === true) {
          started.resolve();
          return gate.promise;
        }
        return Promise.resolve({ kind: "pass" });
      };
      const probe = verifyDirTool({
        cwd: tmp,
        targets: [
          {
            slot: "t-race",
            task,
            answer: { files: ["out.txt"] },
            files: [{ path: "out.txt", base64: Buffer.from("orig").toString("base64"), text: "orig" }],
          },
        ],
        singleSlot: true,
        workspace: true,
        budget: 1,
        verify: slowVerify,
        onRow: (_t, row) => {
          rows.push(row);
        },
        used: () => rows.length,
      });
      const first = invoke(probe, { keep: true });
      await started.promise;
      await expect(invoke(probe, { keep: true })).rejects.toThrow(/at most 1 probes per review/u);
      gate.resolve({ kind: "pass" });
      await first;
      expect(rows.map((r) => r.id)).toEqual([1]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
