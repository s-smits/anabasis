import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { type AnswerFile, keepAnswerFiles, textFiles } from "../src/kernel/answer-files.ts";
import { conditionId } from "../src/kernel/condition.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { append, read } from "../src/kernel/log.ts";
import type { Task, Verifier } from "../src/kernel/verify.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { asRecord, isString, type JsonObject } from "../src/meta/json-shape.ts";
import { keyIfDefined, keysIf } from "../src/meta/optional-key.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { requireJsonValue } from "../src/meta/stable-json.ts";
import { storedZip, zipMembers } from "../src/meta/zip.ts";
import { agreement } from "../src/audit/agreement.ts";
import { inAuditWorkspace, replayProbeRow, verifyDirTool } from "../src/audit/probe.ts";
import type { DraftProbeRow, ProbeRow, ProbeSnapshot } from "../src/audit/probe.ts";
import { auditRejection } from "../src/audit/auditor.ts";
import { conditionOf } from "./helpers/logged-round.ts";
import { containing, objectWith } from "./helpers/matchers.ts";

const TASK: Task = { taskId: "t-1", family: "ledger", publicInput: {}, hidden: {} };
const CONTRACT: Contract = {
  answerFormat: { type: "object" },
  conventions: "Plain text.",
  rules: [
    { id: "R1", statement: "No row of data.csv is marked bad." },
    { id: "R2", statement: "The answer holds summary.md." },
    { id: "R3", statement: "A span is at most 10 m." },
  ],
  scope: "Fixture.",
};
const DATA = "file:data.csv";
const SUMMARY = "file:summary.md";
const BAD = "row-bad";
const ROWS = [
  "id,label",
  ...Array.from(
    { length: 400 },
    (_, at) => `${String(at)},${at === 390 ? BAD : "row-good"}-${"x".repeat(20)}`,
  ),
];
const CSV = `${ROWS.join("\n")}\n`;
const SUBMITTED = [
  { path: "data.csv", text: CSV },
  { path: "ids.txt", text: "1\n".repeat(100) },
];
const scratch = mkdtempSync(join(tmpdir(), "ana-referee-files-"));
const checks = join(scratch, "checks");
const toolUse = { stopReason: "toolUse" } as const;
let readings = 0;

const verify: Verifier = async (task, answer, _signal, files = []) => {
  const text = (path: string) => files.find((file) => file.path === path)?.text;
  const has = (path: string) => files.some((file) => file.path === path);
  const blocking = [
    ...(text("data.csv")?.includes(BAD) === true ? ["rows"] : []),
    ...(asRecord(task.publicInput)?.summary !== false && !has("summary.md") ? ["summary"] : []),
    ...(JSON.stringify(answer).includes('"span":12') ? ["span"] : []),
  ];
  return blocking.length === 0 ? { kind: "pass" } : { kind: "fail", blocking };
};

afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeAll(() => {
  mkdirSync(checks);
  const check = (id: string, rule: string, reads: JsonObject) => ({
    id,
    citedDecisionIds: [rule],
    execution: {
      families: "all",
      artifactPaths: [],
      publicInputPaths: [],
      hidden: "none",
      evidence: { kind: "authored" },
      ...reads,
    },
  });
  writeFileSync(
    join(checks, "brief.json"),
    JSON.stringify({
      correctnessContract: "check-program/v1",
      truthChecks: [
        check("rows", "R1", { filePaths: ["data.csv"] }),
        check("summary", "R2", { filePaths: ["summary.md"] }),
        check("span", "R3", { artifactPaths: ["$.span"] }),
      ],
    }),
  );
});

const call = (name: string, args: JsonObject) => fauxAssistantMessage(fauxToolCall(name, args), toolUse);
const ruling = (args: JsonObject) => call("record_ruling", args);

async function reading(
  files: readonly { path: string; text: string }[],
  blocking: readonly string[],
  responses: ReturnType<typeof fauxAssistantMessage>[],
  task: Task = TASK,
  onVerify?: (asked: Task) => void,
) {
  const sent: TranscriptContext[] = [];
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
      sent.push(structuredClone(context));
      return message;
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  readings += 1;
  const log = join(scratch, `reading-${String(readings)}.jsonl`);
  const kept = files.map(({ path, text }) => ({ path, text, base64: Buffer.from(text).toString("base64") }));
  append(log, "verdict", {
    solve: "s-1",
    task: TASK.taskId,
    answer: { span: blocking.includes("span") ? 12 : 9 },
    ...keysIf(kept.length > 0, () => ({ files: keepAnswerFiles(log, kept).map((file) => ({ ...file })) })),
    kind: "fail",
    blocking: [...blocking],
  });
  const given: string[][] = [];
  const finding = await auditRejection(
    { model: faux.getModel(), effort: "medium", models: () => models },
    {
      solve: "s-1",
      task,
      contract: CONTRACT,
      checks,
      log,
      verify: async (asked, answer, signal, received) => {
        onVerify?.(asked);
        given.push((received ?? []).map(({ path }) => path));
        return verify(asked, answer, signal, received);
      },
    },
  );
  const results = (sent.at(-1)?.messages ?? []).flatMap((message) =>
    message.role === "toolResult"
      ? [message.content.map((part) => (part.type === "text" ? part.text : "")).join("")]
      : [],
  );
  const events = read(log);
  return {
    finding,
    given,
    results,
    opening: JSON.stringify(sent[0]),
    refused: events.filter(({ kind }) => kind === "referee.refused").map(({ data }) => data.why),
    rows: events.findLast(({ kind }) => kind === "referee.finding")?.data.probeRows,
  };
}

describe("audit workspace staging and verify_dir file probes", () => {
  it("stages deliverables, unpacked inputs, and oversized JSONs on disk without bloating the opening prompt", async () => {
    const tailMarker = "TAIL_MARKER_ROW_9999";
    const bigCsv = `id,val\n${"1,abcdef0123456789\n".repeat(1200)}9999,${tailMarker}\n`;
    const bigHidden = { blob: `${"h".repeat(25_000)}HIDDEN_TAIL_999` };
    const taskWithFiles: Task = {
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
      hidden: bigHidden,
    };
    let verifiedBigLen = 0;
    const s = await reading(
      SUBMITTED,
      ["rows", "span"],
      [
        call("read", { path: "case/original/deliverables/data.csv", offset: 385, limit: 15 }),
        call("read", { path: "case/input/big/input.csv", offset: 1200, limit: 10 }),
        call("read", { path: "case/task.json" }),
        call("write", { path: "work/deliverables/data.csv", content: "id,label\n1,row-good\n" }),
        call("verify_dir", {}),
        call("edit", { path: "work/deliverables/data.csv", oldText: BAD, newText: "row-new" }),
        call("verify_dir", {}),
        call("write", { path: "work/answer.json", content: JSON.stringify({ span: 9 }) }),
        call("verify_dir", {}),
        ruling({ ruling: "solver-fail", rule: "R1", field: DATA, reason: "A bad row.", probes: [1] }),
      ],
      taskWithFiles,
      (asked) => {
        const list = asRecord(asked.publicInput)?.files;
        const big = (Array.isArray(list) ? list : [])
          .map((row) => asRecord(row))
          .find((row) => row?.path === "big/input.csv");
        if (isString(big?.text)) verifiedBigLen = big.text.length;
      },
    );
    expect(s.opening).not.toContain(BAD);
    expect(s.opening).not.toContain(tailMarker);
    expect(s.opening).not.toContain("HIDDEN_TAIL_999");
    expect(s.opening.length).toBeLessThan(8000);
    expect(verifiedBigLen).toBe(bigCsv.length);
    expect(s.results[0]).toContain(BAD);
    expect(s.results[1]).toContain(tailMarker);
    expect(s.results[2]).toContain("HIDDEN_TAIL_999");
    const was = { lines: 401, bytes: Buffer.byteLength(CSV) };
    expect(s.results[4]).toContain(
      `${DATA} changed (401 lines, ${String(was.bytes)} bytes -> 2 lines, 20 bytes)`,
    );
    expect(s.results[4]).toContain("work/ reset to original");
    expect(s.rows).toEqual([
      objectWith({ id: 1, moved: ["rows"], texts: [{ path: DATA, was, now: { lines: 2, bytes: 20 } }] }),
      objectWith({
        id: 2,
        moved: ["rows"],
        texts: [{ path: DATA, was, now: { lines: 401, bytes: was.bytes } }],
      }),
      objectWith({ id: 3, moved: ["span"], texts: [] }),
    ]);
    expect(s.finding).toMatchObject({ ruling: "solver-fail", field: DATA, probes: [1] });
    expect(s.refused).toEqual([]);

    const bare = await reading(
      SUBMITTED,
      ["rows", "span"],
      [
        call("write", { path: "work/answer.json", content: JSON.stringify({ span: 9 }) }),
        call("verify_dir", {}),
        ruling({ ruling: "solver-fail", rule: "R3", field: "span", reason: "Bad span.", probes: [1] }),
      ],
      taskWithFiles,
    );
    expect(bare.finding).toMatchObject({ ruling: "solver-fail", field: "$.span", probes: [1] });
    expect(bare.refused).toEqual([]);
  });

  it("grounds a solver-fail ruling on a missing file once a probe adds it to work/deliverables/", async () => {
    const earned = (field: string, probes: number[]) =>
      ruling({ ruling: "solver-fail", rule: "R2", field, reason: "No summary.", probes });
    const s = await reading(
      [{ path: "data.csv", text: "id,label\n1,row-good\n" }],
      ["summary"],
      [
        earned(SUMMARY, []),
        call("write", { path: "work/deliverables/summary.md", content: "Summary.\n" }),
        call("verify_dir", {}),
        earned("file:notes.md", [1]),
        earned(SUMMARY, [1]),
      ],
    );
    expect(s.finding).toMatchObject({ ruling: "solver-fail", rule: "R2", field: SUMMARY, probes: [1] });
    expect(s.refused).toEqual([
      containing("once a probe has added it"),
      containing("once a probe has added it"),
    ]);
    expect(s.results[2]).toContain(`${SUMMARY} added (1 line, 9 bytes)`);
    expect(s.rows).toEqual([
      objectWith({
        id: 1,
        moved: ["summary"],
        texts: [{ path: SUMMARY, was: null, now: { lines: 1, bytes: 9 } }],
      }),
    ]);
    expect(s.given).toEqual([["data.csv"], ["data.csv", "summary.md"]]);
  });

  it("stages .extracted.txt only for binary deliverables, preserves binary ZIP members, resets or keeps work/, and replays binary snapshots at $0", async () => {
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]);
    const origZip = storedZip([
      { path: "xl/workbook.xml", text: '<workbook><sheet name="Population"/></workbook>' },
      { path: "xl/media/chart.png", text: binary },
    ]);
    const editedZip = storedZip([
      { path: "xl/workbook.xml", text: '<workbook><sheet name="Sheet1"/></workbook>' },
      { path: "xl/media/chart.png", text: binary },
    ]);
    const files: AnswerFile[] = textFiles([
      { path: "analysis.xlsx", base64: origZip.toString("base64") },
      { path: "chart.png", base64: binary.toString("base64") },
      { path: "notes.txt", base64: Buffer.from("plain\n").toString("base64") },
    ]);
    let seenZip: Buffer | null = null;
    const verifyZip: Verifier = async (_task, _answer, _signal, received) => {
      const workbook = received?.find((f) => f.path === "analysis.xlsx");
      if (workbook === undefined) return { kind: "fail", blocking: ["check-xlsx"] };
      seenZip = Buffer.from(workbook.base64, "base64");
      const xml = zipMembers(seenZip, 1024 * 1024).members.find((m) => m.path === "xl/workbook.xml");
      return (xml?.data.toString("utf8").includes('name="Population"') ?? false)
        ? { kind: "pass" }
        : { kind: "fail", blocking: ["check-xlsx"] };
    };
    readings += 1;
    const log = join(scratch, `binary-replay-${String(readings)}.jsonl`);
    const recorded: { row: ProbeRow; snapshot?: ProbeSnapshot }[] = [];
    let firstOut = "";
    await inAuditWorkspace(
      {
        id: "zip-test",
        checks,
        contract: CONTRACT,
        targets: [{ slot: TASK.taskId, task: TASK, answer: {}, files }],
        singleSlot: true,
      },
      async (ws) => {
        expect(existsSync(join(ws.cwd, "case/original/analysis.xlsx.extracted.txt"))).toBe(true);
        expect(existsSync(join(ws.cwd, "case/original/chart.png.extracted.txt"))).toBe(false);
        expect(existsSync(join(ws.cwd, "case/original/notes.txt.extracted.txt"))).toBe(false);
        const tool = verifyDirTool({
          cwd: ws.cwd,
          verify: verifyZip,
          targets: [{ slot: TASK.taskId, task: TASK, answer: {}, files }],
          singleSlot: true,
          log,
          onRow: (_task, row, snapshot) => {
            recorded.push({ row, ...keyIfDefined("snapshot", snapshot) });
          },
          used: () => recorded.length,
        });
        writeFileSync(join(ws.cwd, "work/deliverables/analysis.xlsx"), editedZip);
        // SAFETY: verify_dir uses only `context.abortSignal`, no execution API method.
        const unusedApi = undefined as never;
        const ranFirst = await tool.execute({ keep: true }, unusedApi, BACKGROUND_CONTEXT);
        firstOut = JSON.stringify(ranFirst);
        expect(readFileSync(join(ws.cwd, "work/deliverables/analysis.xlsx")).equals(editedZip)).toBe(true);

        rmSync(join(ws.cwd, "work/deliverables/notes.txt"));
        await tool.execute({}, unusedApi, BACKGROUND_CONTEXT);
        expect(readFileSync(join(ws.cwd, "work/deliverables/analysis.xlsx")).equals(origZip)).toBe(true);
        expect(existsSync(join(ws.cwd, "work/deliverables/notes.txt"))).toBe(true);

        writeFileSync(join(ws.cwd, "work/deliverables/added.png"), binary);
        await tool.execute({}, unusedApi, BACKGROUND_CONTEXT);

        writeFileSync(join(ws.cwd, "work/deliverables/notes.txt"), binary);
        const mixedOut = JSON.stringify(await tool.execute({}, unusedApi, BACKGROUND_CONTEXT));
        expect(mixedOut).toContain("file:notes.txt changed");
        expect(mixedOut).not.toContain("removed");
      },
    );
    const wsContract: Contract = {
      conventions: CONTRACT.conventions,
      rules: CONTRACT.rules,
      scope: CONTRACT.scope,
    };
    await inAuditWorkspace(
      {
        id: "png-only-test",
        checks,
        contract: wsContract,
        targets: [
          {
            slot: TASK.taskId,
            task: TASK,
            answer: { files: ["chart.png"] },
            files: [{ path: "chart.png", base64: binary.toString("base64") }],
          },
        ],
        singleSlot: true,
      },
      async (ws) => {
        expect(existsSync(join(ws.cwd, "case/original-extracted"))).toBe(true);
        expect(existsSync(join(ws.cwd, "case/original-extracted/chart.png.extracted.txt"))).toBe(false);
      },
    );
    const first = recorded[0];
    if (first === undefined) throw new Error("expected first probe row");
    expect(first.row.changed).toEqual({ kind: "fail", blocking: ["check-xlsx"] });
    expect(first.row.texts).toEqual([]);
    expect(firstOut).toContain("file:analysis.xlsx changed");
    expect(firstOut).not.toContain("lines,");
    expect(recorded[2]?.row).toMatchObject({
      changes: [{ path: "file:added.png", value: "<file>" }],
      texts: [],
    });
    expect(recorded[1]?.row.texts).toContainEqual({
      path: "file:notes.txt",
      was: { lines: 1, bytes: 6 },
      now: null,
    });
    const members = seenZip === null ? [] : zipMembers(seenZip, 1024 * 1024).members;
    expect(members.find((m) => m.path === "xl/media/chart.png")?.data.equals(binary)).toBe(true);

    const draftRow: DraftProbeRow = {
      task: TASK.taskId,
      ...first.row,
      ...keyIfDefined("snapshot", first.snapshot),
    };
    const replayed = await replayProbeRow({
      row: draftRow,
      verify: verifyZip,
      task: TASK,
      answer: {},
      files,
      log,
      original: async () => ({ kind: "pass" }),
    });
    expect(replayed.changed).toEqual({ kind: "fail", blocking: ["check-xlsx"] });
  });

  it("mounts declared exam engines and reports bash install/engine capabilities in a walled audit workspace", async () => {
    const engineChecks = join(scratch, "engine-checks");
    const engineTools = join(scratch, "engine-tools");
    mkdirSync(engineChecks, { recursive: true });
    mkdirSync(join(engineTools, "bin"), { recursive: true });
    writeFileSync(
      join(engineChecks, "brief.json"),
      JSON.stringify({
        correctnessContract: "check-program/v1",
        truthChecks: [
          {
            id: "check-eng",
            citedDecisionIds: ["R1"],
            execution: {
              families: "all",
              artifactPaths: ["$"],
              publicInputPaths: [],
              hidden: "none",
              evidence: { kind: "external", requiredToolIds: ["eng-demo"] },
            },
          },
        ],
      }),
    );
    const bin = join(engineTools, "bin", "eng-demo");
    writeFileSync(bin, "#!/bin/sh\necho engine-ok\n");
    chmodSync(bin, 0o755);
    await inAuditWorkspace(
      {
        id: "walled-eng",
        checks: engineChecks,
        contract: CONTRACT,
        targets: [{ slot: TASK.taskId, task: TASK, answer: {}, files: [] }],
        singleSlot: true,
        sandbox: { repoRoot: resolve("."), engines: { checks: engineChecks, tools: engineTools } },
      },
      async (ws) => {
        const bash = ws.tools.find((t) => t.name === "bash");
        expect(bash?.description).toContain("eng-demo");
        expect(bash?.description).toContain("Use bash freely");
        let out = "";
        const ran = await ws.env.exec(
          "eng-demo",
          {
            cwd: ws.cwd,
            onOutput: (chunk) => {
              out += chunk;
            },
          },
          BACKGROUND_CONTEXT,
        );
        expect(ran.ok && out.trim()).toBe("engine-ok");
      },
    );
  });
});

describe("ruling reuse", () => {
  it("reuses same-check check-defect rulings across comparisons for the same task, checks, and contract while failing closed on overturns and excluding reused rows from agreement", async () => {
    readings += 1;
    const log = join(scratch, `reading-reuse-${String(readings)}.jsonl`);
    const task: Task = { taskId: "t-reuse", family: "ledger", publicInput: { summary: false }, hidden: {} };
    const reg = (cond: ReturnType<typeof conditionOf>) => {
      const id = conditionId(cond);
      append(log, "condition.recorded", { id, condition: requireJsonValue(cond) });
      return id;
    };
    const condV1 = conditionOf("v-reuse-1", "h-1");
    const cidV1 = reg(condV1);
    const cidV2 = reg(conditionOf("v-reuse-2", "h-1"));
    const cidContract2 = reg({ ...condV1, contract: "contract-2" });
    const cidTools2 = reg({ ...condV1, verifierTools: "tools-2" });
    const cidWalled = reg(conditionOf("v-reuse-walled", "h-1"));
    const cidSup = reg(conditionOf("v-reuse-sup", "h-1"));
    const cidReaudit = reg(conditionOf("v-reuse-reaudit", "h-1"));
    const cidDual = reg(conditionOf("v-reuse-dual", "h-1"));
    const cidExhausted = reg(conditionOf("v-reuse-exhausted", "h-1"));
    const recordSolve = (
      solve: string,
      comparison: string | undefined,
      blocking: readonly string[],
      cid: string = cidV1,
    ) => {
      append(log, "solve.started", {
        solve,
        condition: cid,
        ...keyIfDefined("comparison", comparison),
      });
      append(log, "verdict", {
        solve,
        task: task.taskId,
        answer: { span: blocking.includes("span") ? 12 : 9 },
        kind: "fail",
        blocking: [...blocking],
      });
    };
    const found = (solve: string, data: JsonObject) =>
      append(log, "referee.finding", { solve, task: task.taskId, ...data });
    const defect = (solve: string, extra: JsonObject = {}) =>
      found(solve, { ruling: "check-defect", check: "span", probes: [1], ...extra });
    const earned = (solve: string) =>
      found(solve, { ruling: "solver-fail", rule: "R3", field: "$.span", probes: [1] });

    recordSolve("s-1", "g-1", ["span"]);
    defect("s-1", { rule: null, field: null, reason: "check over-strict" });
    for (const [solve, comp, blk, cid] of [
      ["s-2", "g-1", ["span"], cidV1],
      ["s-3", "g-1", ["rows"], cidV1],
      ["s-v2", "g-1", ["span"], cidV2],
      ["s-contract2", "g-2", ["span"], cidContract2],
      ["s-tools2", "g-2", ["span"], cidTools2],
      ["s-nocond", "g-1", ["span"], "missing-cond"],
      ["s-4", "g-2", ["span"], cidV1],
      ["s-5", undefined, ["span"], cidV1],
    ] as const) {
      recordSolve(solve, comp, blk, cid);
    }

    recordSolve("s-walled", "g-walled", ["span"], cidWalled);
    defect("s-walled", { walled: true, probes: [] });
    recordSolve("s-after-walled", "g-walled", ["span"], cidWalled);

    recordSolve("s-old-def", "g-sup", ["span"], cidSup);
    defect("s-old-def");
    recordSolve("s-superseded", "g-sup", ["span"], cidSup);
    earned("s-superseded");
    recordSolve("s-after-sup", "g-sup", ["span"], cidSup);

    recordSolve("c-1", "g-re1", ["span"], cidReaudit);
    found("c-1", { ruling: "unclear", probes: [] });
    recordSolve("c-2", "g-re1", ["span"], cidReaudit);
    earned("c-2");
    defect("c-1");
    recordSolve("c-3", "g-re2", ["span"], cidReaudit);

    recordSolve("b-1", "g-d1", ["span"], cidDual);
    defect("b-1");
    recordSolve("b-2", "g-d2", ["span"], cidDual);
    defect("b-2");
    append(log, "comparison.reported", {
      session: "g-d1",
      settled: { labels: { "b-1": "solver-fail" } },
    });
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
    const faux = fauxProvider({
      models: [
        {
          id: "faux-reuse",
          contextWindow: 200_000,
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        },
      ],
    });
    faux.setResponses(
      Array.from({ length: 13 }, () => () => {
        llmCalls += 1;
        return ruling({ ruling: "unclear", reason: "Fresh session.", probes: [] });
      }),
    );
    const models = createModels();
    models.setProvider(faux.provider);
    const reader = { model: faux.getModel(), effort: "medium" as const, models: () => models };
    const run = (solve: string, blocking: readonly string[]) =>
      auditRejection(reader, {
        solve,
        task,
        contract: CONTRACT,
        checks,
        log,
        verify: async () => ({ kind: "fail", blocking: [...blocking] }),
      });

    expect(await run("s-2", ["span"])).toMatchObject({ ruling: "check-defect", check: "span", probes: [] });
    expect(await run("s-4", ["span"])).toMatchObject({
      ruling: "check-defect",
      check: "span",
      probes: [],
      reason: containing("from earlier solve s-1 in comparison g-1"),
    });
    expect(await run("c-3", ["span"])).toMatchObject({
      ruling: "check-defect",
      check: "span",
      probes: [],
      reason: containing("from earlier solve c-1 in comparison g-re1"),
    });
    expect(llmCalls).toBe(0);

    for (const [solve, blk] of [
      ["s-3", ["rows"]],
      ["s-v2", ["span"]],
      ["s-contract2", ["span"]],
      ["s-tools2", ["span"]],
      ["s-nocond", ["span"]],
      ["s-5", ["span"]],
      ["s-after-walled", ["span"]],
      ["s-after-sup", ["span"]],
      ["b-3", ["span"]],
      ["s-after-exhausted", ["span"]],
    ] as const) {
      expect((await run(solve, blk)).ruling).toBe("unclear");
    }
    expect(llmCalls).toBe(10);
    recordSolve("s-3b", "g-2", ["rows"]);
    expect(await run("s-3b", ["rows"])).toMatchObject({ ruling: "unclear", check: null });
    expect(llmCalls).toBe(10);
    recordSolve("s-3c", "g-1", ["rows", "span"]);
    expect(await run("s-3c", ["rows", "span"])).toMatchObject({ ruling: "unclear", check: null });
    expect(llmCalls).toBe(11);
    recordSolve("s-rows-def", "g-1", ["rows"]);
    append(log, "referee.finding", {
      solve: "s-rows-def",
      task: task.taskId,
      ruling: "check-defect",
      check: "rows",
      reason: "Rows check bug.",
      probes: [{ id: 1, files: ["a.json"] }],
    });
    recordSolve("s-3d", "g-1", ["rows", "span"]);
    expect(await run("s-3d", ["rows", "span"])).toMatchObject({ ruling: "check-defect", probes: [] });
    expect(llmCalls).toBe(11);

    append(log, "comparison.reported", {
      session: "g-2",
      settled: { labels: { "s-4": "solver-fail" } },
    });
    recordSolve("s-after-reused-settled", "g-3", ["span"]);
    expect((await run("s-after-reused-settled", ["span"])).ruling).toBe("unclear");
    expect(llmCalls).toBe(12);

    append(log, "checker.read", { checks: "reloaded" });
    recordSolve("c-after-reload", "g-re3", ["span"], cidReaudit);
    expect((await run("c-after-reload", ["span"])).ruling).toBe("unclear");
    expect(llmCalls).toBe(13);

    const events = read(log);
    const reusedRow = events.find(({ kind, data }) => kind === "referee.finding" && data.solve === "s-2");
    const crossCompRow = events.find(({ kind, data }) => kind === "referee.finding" && data.solve === "s-4");
    expect(reusedRow?.data.reusedFrom).toBe("s-1");
    expect(crossCompRow?.data.reusedFrom).toBe("s-1");
    expect(reusedRow?.data.reader).toBeUndefined();
    const agree = agreement(
      events,
      new Map([
        ["s-1", "check-defect"],
        ["s-2", "solver-fail"],
      ]),
    );
    expect(agree.table["check-defect"]["check-defect"]).toBe(1);
    expect(agree.table["solver-fail"]["check-defect"]).toBe(0);
    expect(agree.unruled).toEqual(["s-2"]);
  });
});
