import { afterAll, describe, expect, it } from "bun:test";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { AuditorConfig } from "../src/audit/auditor.ts";
import { judgePair } from "../src/audit/judge.ts";
import { keepAnswerFiles, textFiles } from "../src/kernel/answer-files.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { append, read } from "../src/kernel/log.ts";
import { unfinished } from "../src/kernel/trace.ts";
import type { Task } from "../src/kernel/verify.ts";
import { mkdtempSync, rmSync, storedZip } from "../src/meta/filesystem.ts";
import { isString, type JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";

const CANARY = "hidden-canary-j4";
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const chunk = (tag: string, size = 0) => `\0\0\0${String.fromCharCode(size)}${tag}${"0".repeat(size + 4)}`;
const png = (...chunks: readonly string[]) => `\u0089PNG\r\n\u001A\n${chunks.join("")}`;
const [HEAD, DATA, END] = [chunk("IHDR", 13), chunk("IDAT", 2), chunk("IEND")];
const IMAGES = [
  png(HEAD, DATA, END),
  "\u00FF\u00D8\u00FF\u00E0\u00FF\u00D9",
  "GIF87a",
  "GIF89a",
  "RIFF0000WEBPVP8 0000",
];
const NEAR_IMAGES = [
  png(),
  png(HEAD, END),
  png(HEAD, DATA),
  png(HEAD, chunk("acTL"), DATA, END),
  png(HEAD, DATA, chunk("IEND", 1)),
  png(HEAD, DATA, chunk("tEXt", 9).slice(0, -1)),
  png(chunk("IHDR", 12), DATA, END),
  png(chunk("JHDR", 13), DATA, END),
  `X${png(HEAD, DATA, END).slice(1)}`,
  "\u00FF\u00D8\u00FF\u00E0",
  "\u00FF\u00D8\u00FF\u00E0\u00FF\u00D8",
  "\u00FF\u00D8\u00FF\u00F7\u00FF\u00D9",
  "\u00FF\u00D8\u00FF\u00FF\u00D9\0",
  "\0\u00D8\u00FF\u00E0\u00FF\u00D9",
  "\u00FF\0\u00FF\u00E0\u00FF\u00D9",
  "\u00FF\u00D8\0\u00E0\u00FF\u00D9",
  "GIF88a",
  "RIFX0000WEBP",
  "RIFF0000WAVE",
  "<svg/>",
];
const TASK: Task = {
  taskId: "t-1",
  family: "memo",
  publicInput: { ask: "a memo" },
  hidden: { must: CANARY },
};
const CONTRACT: Contract = {
  answerFormat: {},
  conventions: "",
  rules: [],
  scope: "Memos.",
  objective: {
    quantity: "quality",
    direction: "higher",
    scale: "unit",
    items: [
      { id: "cites", weight: 1, kind: "judge", criterion: "The memo cites the figures the request gives." },
    ],
  },
};
const STRONG = "the strong memo";
const WEAK = "the weak memo";
const scratch = mkdtempSync(join(tmpdir(), "ana-judge-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let logs = 0;

type Said = (context: string) => JsonObject | string;
function seated(said: Said, input: ("text" | "image")[] = ["text"]) {
  const sent: string[] = [];
  const faux = fauxProvider({
    models: [
      {
        id: "faux-judge",
        input,
        contextWindow: 200_000,
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      },
    ],
  });
  const reply = (context: TranscriptContext) => {
    const shown = JSON.stringify(context);
    sent.push(shown);
    const vote = said(shown);
    return isString(vote)
      ? fauxAssistantMessage(vote)
      : fauxAssistantMessage(fauxToolCall("record_vote", vote), { stopReason: "toolUse" });
  };
  faux.setResponses(Array.from({ length: 16 }, () => reply));
  const models = createModels();
  models.setProvider(faux.provider);
  const reader: AuditorConfig = { model: faux.getModel(), effort: "medium", models: () => models };
  logs += 1;
  const log = join(scratch, `judged-${String(logs)}.jsonl`);
  append(log, "verdict", { solve: "s-strong", task: TASK.taskId, kind: "pass", answer: { memo: STRONG } });
  append(log, "verdict", { solve: "s-weak", task: TASK.taskId, kind: "pass", answer: { memo: WEAK } });
  return { reader, log, sent };
}
async function judged(said: Said, first = "s-strong", second = "s-weak") {
  const at = seated(said);
  const given = { log: at.log, comparison: "g-1", task: TASK, contract: CONTRACT };
  await judgePair(at.reader, { ...given, first, second });
  const pair = read(at.log).find(({ kind }) => kind === "referee.pair")?.data;
  return { ...at, pair };
}

const answerA = (shown: string) => shown.slice(shown.indexOf("Answer A:"), shown.indexOf("Answer B:"));
const fencedIn = (shown: string, slot: string) => shown.split(`Answer ${slot}:`)[1]?.split("===")[2] ?? "";
const bookOf = (said: string) =>
  storedZip([
    { path: "xl/workbook.xml", text: "<workbook/>" },
    {
      path: "xl/worksheets/sheet1.xml",
      text: `<worksheet><sheetData><row r="1"><c t="inlineStr"><is><t>${said}</t></is></c></row></sheetData></worksheet>`,
    },
  ]).toString("base64");
const bytesOf = (text: string) => Buffer.byteLength(text.replaceAll(/\\(?:n|")/gu, "."));
const allSame = (better: "A" | "B" | "neither", reason = "r") => ({ winner: better, comparison: reason });
const onSubstance: Said = (shown) => allSame(answerA(shown).includes(STRONG) ? "A" : "B");

describe("the pairwise judge", () => {
  it("scores a substantive preference in both orders alike, cancels positional bias, and short-circuits Call-1 neither", async () => {
    for (const [first, second, sign] of [
      ["s-strong", "s-weak", 1],
      ["s-weak", "s-strong", -1],
    ] as const) {
      const { pair } = await judged(onSubstance, first, second);
      expect(pair).toMatchObject({ solve: first, old: second, judge: sign, holistic: sign, disagreed: [] });
    }
    const pos = await judged(() => allSame("A", "r".repeat(2000)));
    expect(pos.pair).toMatchObject({ judge: 0, holistic: 0, disagreed: ["holistic"] });

    const tie = await judged(() => allSame("neither"));
    expect(tie.sent).toHaveLength(1);
    expect(tie.pair).toMatchObject({ judge: 0, holistic: 0, disagreed: [], swap: "skipped" });

    let voteTurn = 0;
    const half = await judged((shown) => {
      voteTurn += 1;
      return voteTurn === 1 ? allSame(answerA(shown).includes(STRONG) ? "A" : "B") : allSame("neither");
    });
    expect(half.sent).toHaveLength(2);
    expect(half.pair).toMatchObject({ judge: 0.5, holistic: 0.5, disagreed: ["holistic"] });
    expect(half.pair?.swap).toBeUndefined();
  });

  it("bills unfinished, aborted, and usage-limit-retried pairs accurately", async () => {
    let calls = 0;
    const failedAt = seated((shown) => {
      const current = calls;
      calls += 1;
      if (current === 1) throw new Error("the judge's login is at its limit");
      return onSubstance(shown);
    });
    await expect(
      judgePair(failedAt.reader, {
        log: failedAt.log,
        comparison: "g-1",
        task: TASK,
        contract: CONTRACT,
        first: "s-strong",
        second: "s-weak",
      }),
    ).rejects.toThrow("the judge's login is at its limit");
    const failedPair = read(failedAt.log).find(({ kind }) => kind === "referee.pair")?.data;
    expect(failedPair).toMatchObject({ judge: null, holistic: null });
    expect(Number(failedPair?.billed)).toBeGreaterThan(0);

    const reset = Math.floor(Date.now() / 1000) - 57;
    let limited = 0;
    const waited = seated((shown) => {
      if (limited === 0) {
        limited += 1;
        throw new Error(`limit reached|${String(reset)}`);
      }
      return onSubstance(shown);
    });
    await judgePair(waited.reader, {
      log: waited.log,
      comparison: "g-1",
      task: TASK,
      contract: CONTRACT,
      first: "s-strong",
      second: "s-weak",
    });
    const events = read(waited.log);
    expect(events.filter(({ kind }) => kind === "campaign.waited")).toHaveLength(1);
    expect(events.find(({ kind }) => kind === "referee.pair")?.data).toMatchObject({ judge: 1, holistic: 1 });

    let stuckCalls = 0;
    const stuck = seated((shown) => {
      stuckCalls += 1;
      const freshReset = Math.floor(Date.now() / 1000) - 57;
      if (stuckCalls === 1) return "Thinking before voting.";
      if (stuckCalls === 2) throw new Error(`limit reached|${String(freshReset)}`);
      if (stuckCalls === 3) return "Thinking again after limit.";
      if (stuckCalls === 4) throw new Error(`limit reached|${String(freshReset)}`);
      return onSubstance(shown);
    });
    await expect(
      judgePair(stuck.reader, {
        log: stuck.log,
        comparison: "g-stuck",
        task: TASK,
        contract: CONTRACT,
        first: "s-strong",
        second: "s-weak",
      }),
    ).rejects.toThrow("recorded no vote");
    expect(stuckCalls).toBe(4);

    const aborted = new AbortController();
    aborted.abort();
    const killAt = seated(onSubstance);
    await expect(
      judgePair(
        { ...killAt.reader, kill: aborted.signal },
        {
          log: killAt.log,
          comparison: "g-kill",
          task: TASK,
          contract: CONTRACT,
          first: "s-strong",
          second: "s-weak",
        },
      ),
    ).rejects.toThrow("recorded no vote");
    expect(read(killAt.log).at(-1)?.data.readers).toEqual([]);
  });

  it("anchors prompt, rules, focus modes, bounds, and length-stripped manifests beside the private reference data", async () => {
    const { sent, pair, log } = await judged(onSubstance);
    expect(sent).toHaveLength(2);
    expect(new Set(sent.flatMap((shown) => shown.match(/=== [0-9a-f-]{36} ===/gu) ?? []))).toHaveLength(1);
    for (const shown of sent) {
      expect(shown).toContain(CANARY);
      expect(shown).toContain("case/reference/");
      expect(shown).toContain("Domain focus:");
      expect(shown).toContain("explicitly and accurately covered");
      expect(shown).toContain("each point of `unasked`");
      expect(shown).not.toContain("even if the decision stands");
      expect(shown).toContain("most consequential difference");
      expect(shown.indexOf("Criteria to judge:")).toBeGreaterThan(shown.indexOf("Answer B:"));
    }
    expect(pair?.billed).toBeGreaterThan(0);
    expect(unfinished(read(log))).toEqual([]);

    const codeOnly = seated(onSubstance);
    await judgePair(codeOnly.reader, {
      log: codeOnly.log,
      comparison: "g-code",
      task: TASK,
      contract: {
        ...CONTRACT,
        objective: { quantity: "score", direction: "higher", items: [{ id: "acc", weight: 1 }] },
      },
      first: "s-strong",
      second: "s-weak",
    });
    expect(codeOnly.sent.some((shown) => shown.includes("Domain focus:"))).toBe(false);

    const mixed = seated(onSubstance);
    const files = keepAnswerFiles(
      mixed.log,
      textFiles([
        { path: "short.md", text: "INLINE_SHORT_NOTE" },
        { path: "big.csv", text: "x".repeat(10_000) },
      ]),
    );
    append(mixed.log, "verdict", {
      solve: "s-files",
      task: TASK.taskId,
      kind: "pass",
      answer: { note: "ok" },
      files: files.map((file) => ({ ...file })),
    });
    await judgePair(mixed.reader, {
      log: mixed.log,
      comparison: "g-mixed-focus",
      task: {
        ...TASK,
        hidden: { table: "9".repeat(20_000), unasked: ["UNASKED_POINT"] },
        publicInput: {
          files: [
            { path: "data.csv", text: "a,b\n1,2\n", unit: "kg" },
            { path: "bad.bin", base64: "not valid base64!" },
          ],
        },
      },
      contract: {
        ...CONTRACT,
        rules: [{ id: "r1", statement: "Include every reconciliation table." }],
        objective: {
          quantity: "score",
          direction: "higher",
          scale: "unit",
          items: [
            { id: "acc", weight: 1, kind: "code" },
            {
              id: "memo",
              weight: 1,
              kind: "judge",
              criterion: "Supports the decision with reconciled sources.",
            },
          ],
        },
      },
      first: "s-files",
      second: "s-weak",
    });
    expect(
      mixed.sent.every(
        (shown) =>
          shown.includes("Weigh the focus in the context of the whole task.") &&
          shown.includes("UNASKED_POINT") &&
          shown.includes("Domain focus: Supports the decision with reconciled sources.") &&
          shown.includes("Include every reconciliation table.") &&
          !shown.includes("INLINE_SHORT_NOTE") &&
          shown.includes("- short.md — case/") &&
          shown.includes("- big.csv — case/") &&
          !shown.includes("(10000 B)") &&
          shown.includes("case/task/files/data.csv") &&
          shown.includes("kg") &&
          !shown.includes("[image: read "),
      ),
    ).toBe(true);
    expect(read(mixed.log).findLast(({ kind }) => kind === "referee.pair")?.data.extracts).toEqual({
      files: 2,
      empty: 0,
      faults: 0,
      truncated: 0,
    });

    const crowded = seated(onSubstance);
    const { answerFormat: _unusedFmt, ...wsContract } = CONTRACT;
    const fiveFiles = keepAnswerFiles(
      crowded.log,
      textFiles(
        [0, 1, 2, 3, 4].map((i) => ({ path: `f${String(i)}.txt`, text: `F${String(i)}-`.padEnd(3900, "z") })),
      ),
    );
    append(crowded.log, "verdict", {
      solve: "s-crowded",
      task: TASK.taskId,
      kind: "pass",
      answer: { files: fiveFiles.map((f) => f.path), deleted: ["old.csv"], pad: "P".repeat(20_000) },
      files: fiveFiles.map((file) => ({ ...file })),
    });
    await judgePair(crowded.reader, {
      log: crowded.log,
      comparison: "g-crowded",
      task: {
        ...TASK,
        family: "family-".repeat(100),
        publicInput: {
          files: [
            { path: "INSTRUCTION.md", text: "Choose the safest crossing." },
            { path: "rows.csv", text: "raw-data-only" },
          ],
        },
      },
      contract: wsContract,
      first: "s-crowded",
      second: "s-weak",
    });
    expect(crowded.sent).toHaveLength(2);
    for (const shown of crowded.sent) {
      expect(shown).toContain("Choose the safest crossing.");
      expect(shown).toContain(CANARY);
      expect(shown).not.toContain("raw-data-only");
      expect(shown).not.toContain("F0-zzz");
      for (let i = 0; i < 5; i += 1) expect(shown).toContain(`- f${String(i)}.txt — case/`);
      expect(shown).toContain("-answer.json)");
      for (const slot of ["A", "B"]) expect(shown).toContain(`case/${slot}-embedded/`);
      expect(shown).not.toContain("bytes omitted");
      expect(shown.includes("family-".repeat(60))).toBe(false);
    }
    const crowdedPair = read(crowded.log).findLast(({ kind }) => kind === "referee.pair")?.data;
    expect(crowdedPair?.extracts).toEqual({ files: 5, empty: 0, faults: 0, truncated: 1 });
  });

  it("budgets .xlsx multi-sheet summaries fairly and surfaces xl/media charts without Turn-1 text stuffing", async () => {
    const faux = fauxProvider({
      models: [
        {
          id: "faux-xlsx-judge",
          input: ["text", "image"],
          contextWindow: 200_000,
          cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    });
    const openings: string[] = [];
    const sawChart: boolean[] = [];
    const reply = (context: TranscriptContext) => {
      const shown = JSON.stringify(context);
      const hasImage = shown.includes('"type":"image"') && shown.includes(PNG_1X1);
      const side = answerA(shown).includes("model.xlsx/xl/media/chart1.png") ? "A" : "B";
      if (!hasImage) {
        openings.push(shown);
        return fauxAssistantMessage(
          fauxToolCall("read", { path: `case/${side}-embedded/model.xlsx/xl/media/chart1.png` }),
          { stopReason: "toolUse" },
        );
      }
      sawChart.push(true);
      return fauxAssistantMessage(
        fauxToolCall("record_vote", { winner: side, comparison: "checked sheet summary and chart" }),
        { stopReason: "toolUse" },
      );
    };
    faux.setResponses(Array.from({ length: 12 }, () => reply));
    const models = createModels();
    models.setProvider(faux.provider);
    logs += 1;
    const log = join(scratch, `judged-xlsx-${String(logs)}.jsonl`);
    const bigRows = Array.from(
      { length: 9000 },
      (_, i) => `<row r="${String(i + 1)}"><c t="inlineStr"><is><t>R</t></is></c></row>`,
    ).join("");
    const workbook = storedZip([
      {
        path: "xl/workbook.xml",
        text: '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="RawData" sheetId="1" r:id="rId1"/><sheet name="Summary" sheetId="2" r:id="rId2"/></sheets></workbook>',
      },
      {
        path: "xl/_rels/workbook.xml.rels",
        text: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
      },
      { path: "xl/worksheets/sheet1.xml", text: `<worksheet><sheetData>${bigRows}</sheetData></worksheet>` },
      {
        path: "xl/worksheets/sheet2.xml",
        text: '<worksheet><sheetData><row r="1"><c t="inlineStr"><is><t>DECISION_METRIC_42</t></is></c><c><f>SUM(A1:A1)</f><v>42</v></c></row></sheetData></worksheet>',
      },
      { path: "xl/media/chart1.png", text: Buffer.from(PNG_1X1, "base64") },
      { path: "xl/charts/chart1.xml", text: "<c:chartSpace/>" },
    ]).toString("base64");
    const files = keepAnswerFiles(log, [
      ...textFiles([{ path: "00_executive_summary.md", text: "STUFFED_EXEC_SUMMARY_BIAS" }]),
      { path: "model.xlsx", base64: workbook },
      { path: "small.xlsx", base64: bookOf("SMALL_AND_WHOLE") },
    ]);
    const { answerFormat: _unused, ...wsContract } = CONTRACT;
    append(log, "verdict", {
      solve: "s-xlsx",
      task: TASK.taskId,
      kind: "pass",
      answer: { files: ["00_executive_summary.md", "model.xlsx", "small.xlsx"] },
      files: files.map((file) => ({ ...file })),
    });
    append(log, "verdict", { solve: "s-bare", task: TASK.taskId, kind: "pass", answer: { files: [] } });
    await judgePair(
      { model: faux.getModel(), effort: "medium", models: () => models },
      { log, comparison: "g-xlsx", task: TASK, contract: wsContract, first: "s-xlsx", second: "s-bare" },
    );
    expect(sawChart).toEqual([true, true]);
    expect(openings).toHaveLength(2);
    for (const shown of openings) {
      expect(shown).not.toContain("STUFFED_EXEC_SUMMARY_BIAS");
      expect(shown).toContain(CANARY);
      expect(shown).not.toContain("bytes omitted");
      expect(shown).not.toContain("formulaError");
      expect(shown).toContain("- 00_executive_summary.md — case/");
      expect(shown).toContain("--- model.xlsx (sheet summary) ---");
      expect(shown).toContain("## RawData");
      expect(shown.split("Staged files:")).toHaveLength(2);
      expect(Math.max(...["A", "B"].map((slot) => bytesOf(fencedIn(shown, slot))))).toBe(16_001);
      expect(shown).toContain("## Summary");
      expect(shown).toContain("DECISION_METRIC_42");
      expect(shown).toContain("SMALL_AND_WHOLE");
      expect(shown).toContain("model.xlsx/xl/media/chart1.png");
    }
    const pair = read(log).find(({ kind }) => kind === "referee.pair")?.data;
    expect(pair?.extracts).toEqual({ files: 3, empty: 0, faults: 0, truncated: 1 });
    expect(pair).toMatchObject({ judge: 1, holistic: 1 });
  });

  it("names the files that fit, counts the rest, and gives a judge that sees images a turn for each", async () => {
    for (const [input, turns] of [
      [["text", "image"], 13],
      [["text"], 8],
    ] as const) {
      const at = seated(() => "No vote.", [...input]);
      const pictures = Array.from({ length: 5 }, (_, i) => ({ path: `${String(i)}.png`, base64: PNG_1X1 }));
      const listed = Array.from({ length: 400 }, (_, i) => ({
        path: `out/${String(i)}.txt`,
        base64: "MQ==",
      }));
      const torn = { path: "torn.xlsx", base64: btoa("PK\u0003\u0004torn") };
      const letter = {
        path: "letter.docx",
        base64: storedZip([
          { path: "word/document.xml", text: "<w:p/>" },
          { path: "word/media/seal.png", text: Buffer.from(PNG_1X1, "base64") },
        ]).toString("base64"),
      };
      const blank = { path: "blank.md", base64: "" };
      for (const [solve, files] of [
        ["s-many", [...pictures, ...listed, blank, { path: "last.xlsx", base64: bookOf("L".repeat(99)) }]],
        ["s-few", [...pictures.slice(1), torn, letter, blank]],
      ] as const)
        append(at.log, "verdict", {
          solve,
          task: TASK.taskId,
          kind: "pass",
          answer: { note: "Y".repeat(9000) },
          files: keepAnswerFiles(at.log, files).map((file) => ({ ...file })),
        });
      const given = {
        log: at.log,
        comparison: "g-many",
        task: { ...TASK, publicInput: { ask: "a memo", files: [{ path: "lost.csv" }] } },
        contract: CONTRACT,
        first: "s-many",
        second: "s-few",
      };
      await expect(judgePair(at.reader, { ...given, second: "s-none" })).rejects.toThrow(
        "no answer on record",
      );
      await expect(judgePair(at.reader, given)).rejects.toThrow(`within ${String(turns)} turns`);
      const shown = at.sent[0] ?? "";
      expect(shown).toMatch(/lost\.csv[^}]*omitted[^}]*true/u);
      expect(shown.includes("letter.docx/word/media/seal.png")).toBe(turns === 13);
      const [, rest, slot] = /…(\d+) more staged files under case\/([AB])\/deliverables\//u.exec(shown) ?? [];
      expect(slot).toBeDefined();
      const answer = fencedIn(shown, slot ?? "");
      const named = answer.match(/- out\/\d+\.txt — case/gu)?.length ?? 0;
      expect(named + Number(rest)).toBe(listed.length + 2);
      expect(answer).not.toContain("sheet summary");
      expect(bytesOf(answer)).toBeWithin(15_900, 16_001);
      expect(answer).toContain(`(truncated; full copy in case/${slot ?? ""}/answer.json)`);
      const pair = read(at.log).find(({ kind }) => kind === "referee.pair")?.data;
      expect(pair?.extracts).toEqual({ files: 414, empty: 2, faults: 1, truncated: Number(rest) + 3 });
    }
  });

  it("stages standalone and unpacked embedded images for native read on vision-capable judges", async () => {
    const faux = fauxProvider({
      models: [
        {
          id: "faux-vision-judge",
          input: ["text", "image"],
          contextWindow: 200_000,
          cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    });
    const sawImage: boolean[] = [];
    const openings: string[] = [];
    const reply = (context: TranscriptContext) => {
      const shown = JSON.stringify(context);
      const hasImageBlock = shown.includes('"type":"image"') && shown.includes(PNG_1X1);
      const answer = answerA(shown).includes("report.docx/word/media/chart.png") ? "A" : "B";
      if (!hasImageBlock) {
        openings.push(shown);
        return fauxAssistantMessage(
          fauxToolCall("read", { path: `case/${answer}-embedded/report.docx/word/media/chart.png` }),
          { stopReason: "toolUse" },
        );
      }
      sawImage.push(hasImageBlock);
      return fauxAssistantMessage(
        fauxToolCall("record_vote", { winner: answer, comparison: "visual check" }),
        { stopReason: "toolUse" },
      );
    };
    faux.setResponses(Array.from({ length: 12 }, () => reply));
    const models = createModels();
    models.setProvider(faux.provider);
    logs += 1;
    const log = join(scratch, `judged-vision-${String(logs)}.jsonl`);
    const docx = storedZip([
      {
        path: "word/document.xml",
        text: "<w:document><w:body><w:p><w:r><w:t>Chart</w:t></w:r></w:p></w:body></w:document>",
      },
      { path: "word/media/chart.png", text: Buffer.from(PNG_1X1, "base64") },
      { path: "word/media/CHART.PNG/nested.png", text: Buffer.from(PNG_1X1, "base64") },
      { path: "word/media/deep.png/er/nested.png", text: Buffer.from(PNG_1X1, "base64") },
      { path: "word/media/DEEP.png", text: Buffer.from(PNG_1X1, "base64") },
      { path: "word/media/chart.png.png", text: Buffer.from(PNG_1X1, "base64") },
      { path: "word/media/no-image.png", text: "words" },
    ]).toString("base64");
    const album = storedZip(
      Array.from({ length: 30 }, (_, at) => ({
        path: `${String(at)}.png`,
        text: Buffer.from(PNG_1X1, "base64"),
      })),
    ).toString("base64");
    const badNb = JSON.stringify({
      cells: [{ cell_type: "code", source: "x", outputs: [{ data: { "image/png": `!${PNG_1X1}` } }] }],
    });
    const kinds = [...IMAGES, ...NEAR_IMAGES].map((bytes, at) => ({
      path: `kind-${String(at)}.bin`,
      base64: Buffer.from(bytes, "latin1").toString("base64"),
    }));
    const files = keepAnswerFiles(log, [
      { path: "forest.png", base64: PNG_1X1 },
      { path: "report.docx", base64: docx },
      { path: "bad.docx", base64: Buffer.from("PK\u0003\u0004corrupt").toString("base64") },
      ...kinds,
      ...textFiles([{ path: "bad-img.ipynb", text: badNb }]),
      { path: "album.zip", base64: album },
    ]);
    append(log, "verdict", {
      solve: "s-img",
      task: TASK.taskId,
      kind: "pass",
      answer: { note: "ok" },
      files: files.map((file) => ({ ...file })),
    });
    append(log, "verdict", { solve: "s-plain", task: TASK.taskId, kind: "pass", answer: { note: "ok" } });
    await judgePair(
      { model: faux.getModel(), effort: "medium", models: () => models },
      { log, comparison: "g-img", task: TASK, contract: CONTRACT, first: "s-img", second: "s-plain" },
    );
    const pair = read(log).find(({ kind }) => kind === "referee.pair")?.data;
    expect(pair?.extracts).toEqual({ files: files.length, empty: 0, faults: 0, truncated: 0 });
    expect(pair).toMatchObject({ judge: 1, holistic: 1 });
    expect(sawImage).toEqual([true, true]);
    expect(openings.length).toBeGreaterThan(0);
    for (const shown of openings) {
      expect(kinds.filter(({ path }) => shown.includes(`${path}\\n  [image: read`))).toEqual(
        kinds.slice(0, IMAGES.length),
      );
      expect(shown).not.toContain("bad-img.ipynb/cell-0");
      const embedded = [...shown.matchAll(/embedded image: read case\/[AB]-embedded\/([^\]]+)\]/gu)];
      expect(embedded.map(([, path]) => path)).toEqual([
        ...["chart.png", "deep.png/er/nested.png", "chart.png.png"].map(
          (name) => `report.docx/word/media/${name}`,
        ),
        ...Array.from({ length: 21 }, (_, at) => `album.zip/${String(at)}.png`),
      ]);
    }
  });

  it("keeps Judge evidence free of host counters in both orders with offline read-only files and images", async () => {
    using near = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const faux = fauxProvider({
      models: [
        {
          id: "faux-sandbox-judge",
          input: ["text", "image"],
          contextWindow: 200_000,
          cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    });
    const probeOutputs: string[] = [];
    const marker = "[Turn 3 of 7, 11 s of 2 min used]";
    const reply = (context: TranscriptContext) => {
      const shown = JSON.stringify(context);
      const bashResult = context.messages.find((m) => m.role === "toolResult" && m.toolName === "bash");
      const hasImageBlock = shown.includes('"type":"image"') && shown.includes(PNG_1X1);
      if (bashResult === undefined) {
        return fauxAssistantMessage(
          fauxToolCall("bash", {
            command: [
              'echo "PWD=$(pwd)"',
              "if echo tamper > case/A/deliverables/fig1.png 2>/dev/null || echo tamper > case/A/report.md 2>/dev/null || echo tamper > case/A-answer.json 2>/dev/null; then echo WRITE_ALLOWED; else echo WRITE_DENIED; fi",
              "test -f case/reference/hidden.json && echo REF_PRESENT || echo REF_ABSENT",
              'cat case/task/spec.json | grep -q "t-1" && echo TASK_OK || echo TASK_MISSING',
              'cat case/A-answer.json case/B-answer.json | grep -q "obsolete.csv" && echo DELETED_OK || echo DELETED_MISSING',
              'python3 -c \'import os, socket, time; at = [os.stat("case/" + p).st_mtime_ns for p in ("A", "B", "A/report.md", "B/report.md", "A-answer.json", "B-answer.json")]; print("MTIME=" + str(len(set(at))) + ":" + str(time.time() - at[0] / 1e9 < 86400)); s = socket.socket(); s.settimeout(1); exec("try:\\n s.connect((\\"127.0.0.1\\", PORT)); print(\\"NET_ALLOWED\\")\\nexcept OSError:\\n print(\\"NET_DENIED\\")")\''.replace(
                "PORT",
                String(near.port),
              ),
              "cat case/A/report.md case/B/report.md",
            ].join("; "),
          }),
          { stopReason: "toolUse" },
        );
      }
      const answer = answerA(shown).includes("deliverables/fig1.png") ? "A" : "B";
      if (!hasImageBlock) {
        return fauxAssistantMessage(fauxToolCall("read", { path: `case/${answer}/deliverables/fig1.png` }), {
          stopReason: "toolUse",
        });
      }
      probeOutputs.push(JSON.stringify(context.messages.filter((m) => m.role === "toolResult")));
      return fauxAssistantMessage(
        fauxToolCall("record_vote", { winner: answer, comparison: "verified in sandbox" }),
        { stopReason: "toolUse" },
      );
    };
    faux.setResponses(Array.from({ length: 12 }, () => reply));
    const models = createModels();
    models.setProvider(faux.provider);
    logs += 1;
    const log = join(scratch, `judged-sandbox-${String(logs)}.jsonl`);
    const { answerFormat: _unused, ...wsContract } = CONTRACT;
    const figFiles = keepAnswerFiles(log, [
      { path: "deliverables/fig1.png", base64: PNG_1X1 },
      { path: "report.md", base64: Buffer.from(`Strong workspace report\n${marker}\n`).toString("base64") },
    ]);
    const weakFiles = keepAnswerFiles(log, [
      { path: "report.md", base64: Buffer.from("Weak workspace report").toString("base64") },
    ]);
    append(log, "verdict", {
      solve: "s-sb-a",
      task: TASK.taskId,
      kind: "pass",
      answer: { files: ["deliverables/fig1.png", "report.md"], deleted: ["obsolete.csv"] },
      files: figFiles.map((file) => ({ ...file })),
    });
    append(log, "verdict", {
      solve: "s-sb-b",
      task: TASK.taskId,
      kind: "pass",
      answer: { files: ["report.md"] },
      files: weakFiles.map((file) => ({ ...file })),
    });
    await judgePair(
      { model: faux.getModel(), effort: "medium", models: () => models },
      {
        log,
        comparison: "g-sb",
        task: TASK,
        contract: wsContract,
        first: "s-sb-a",
        second: "s-sb-b",
        sandbox: { repoRoot: resolve(import.meta.dir, ".."), network: false },
      },
    );
    expect(probeOutputs).toHaveLength(2);
    for (const out of probeOutputs) {
      expect(out).toContain(PNG_1X1);
      expect(out).toContain("Strong workspace report");
      expect(out).toContain("Weak workspace report");
      expect(out.match(/\[Turn [^\]]+\]/gu)).toEqual([marker]);
      expect(out).toContain("WRITE_DENIED");
      expect(out).not.toContain("WRITE_ALLOWED");
      expect(out).toContain("REF_PRESENT");
      expect(out).not.toContain("REF_ABSENT");
      expect(out).toContain("TASK_OK");
      expect(out).toContain("DELETED_OK");
      expect(out).toContain("MTIME=1:True");
      expect(out).toContain("NET_DENIED");
      expect(out).not.toContain("NET_ALLOWED");
      expect(out).not.toMatch(/PWD=[^\n]*:(?:ab|ba)\b/u);
    }
    const pair = read(log).find(({ kind }) => kind === "referee.pair")?.data;
    expect(pair).toMatchObject({ judge: 1, holistic: 1 });
  });
});
