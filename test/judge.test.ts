import { afterAll, describe, expect, it } from "bun:test";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { markAnswer } from "../src/audit/judge.ts";
import { keepAnswerFiles, textFiles } from "../src/kernel/answer-files.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { append, read } from "../src/kernel/log.ts";
import { unfinished } from "../src/kernel/trace.ts";
import type { Task } from "../src/kernel/verify.ts";
import { mkdtempSync, rmSync, storedZip } from "../src/meta/filesystem.ts";
import { errorMessage } from "../src/meta/process.ts";
import { isString, type JsonObject, keyIfDefined } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { sixPoints } from "./helpers/points.ts";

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
  hidden: { must: CANARY, points: sixPoints({ 1: 2 }) },
};
const CONTRACT: Contract = {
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
const ALL = [1, 2, 3, 4, 5, 6];
const scratch = mkdtempSync(join(tmpdir(), "ana-judge-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let logs = 0;

type Call = readonly [name: string, input: JsonObject];
type Said = (shown: string, context: TranscriptContext) => Call | string;
const marksOn = (met: readonly number[], points: readonly number[] = ALL) =>
  points.map((point) => ({ point, place: `page ${String(point)}`, met: met.includes(point) }));
const marking = (met: readonly number[], points: readonly number[] = ALL): Call => [
  "record_marks",
  { marks: marksOn(met, points) },
];
const always = () => marking(ALL);
const sees = (shown: string) => shown.includes('"type":"image"') && shown.includes(PNG_1X1);

interface Given {
  readonly answer?: JsonObject;
  readonly files?: Parameters<typeof keepAnswerFiles>[1];
  readonly task?: Partial<Task>;
  readonly contract?: Contract;
  readonly input?: readonly ("text" | "image")[];
  readonly kill?: AbortSignal | undefined;
  readonly solve?: string;
  readonly walled?: boolean;
}
async function marked(said: Said, given: Given = {}) {
  const { answer = { memo: "a memo" }, files = [], input = ["text"], solve = "s-1" } = given;
  const sent: string[] = [];
  const faux = fauxProvider({
    models: [
      {
        id: "faux-judge",
        input: [...input],
        contextWindow: 200_000,
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      },
    ],
  });
  const reply = (context: TranscriptContext) => {
    const shown = JSON.stringify(context);
    sent.push(shown);
    const turn = said(shown, context);
    return isString(turn)
      ? fauxAssistantMessage(turn)
      : fauxAssistantMessage(fauxToolCall(...turn), { stopReason: "toolUse" });
  };
  faux.setResponses(Array.from({ length: 24 }, () => reply));
  const models = createModels();
  models.setProvider(faux.provider);
  logs += 1;
  const log = join(scratch, `marked-${String(logs)}.jsonl`);
  const kept = keepAnswerFiles(log, files).map((file) => ({ ...file }));
  append(log, "verdict", { solve: "s-1", task: TASK.taskId, kind: "pass", answer, files: kept });
  const error = await markAnswer(
    {
      model: faux.getModel(),
      effort: "medium",
      models: () => models,
      sleep: async () => {},
      ...keyIfDefined("kill", given.kill),
    },
    {
      log,
      comparison: "g-1",
      solve,
      shown: true,
      task: { ...TASK, ...given.task },
      contract: given.contract ?? CONTRACT,
      ...(given.walled === true
        ? { sandbox: { repoRoot: resolve(import.meta.dir, ".."), network: false } }
        : {}),
    },
  ).then(() => null, errorMessage);
  const events = read(log);
  return { sent, error, events, data: events.find(({ kind }) => kind === "referee.marks")?.data };
}

const fencedIn = (shown: string) => shown.split("The answer:")[1]?.split("===")[2] ?? "";
const bookOf = (said: string) =>
  storedZip([
    { path: "xl/workbook.xml", text: "<workbook/>" },
    {
      path: "xl/worksheets/sheet1.xml",
      text: `<worksheet><sheetData><row r="1"><c t="inlineStr"><is><t>${said}</t></is></c></row></sheetData></worksheet>`,
    },
  ]).toString("base64");
const bytesOf = (text: string) => Buffer.byteLength(text.replaceAll(/\\(?:n|")/gu, "."));

describe("the Judge", () => {
  it("marks one answer against every point, weighs them, and takes no list that misses or repeats a point", async () => {
    for (const [met, share] of [
      [ALL, 1],
      [[], 0],
      [[1], 2 / 7],
      [[2, 6], 2 / 7],
    ] as const) {
      const { sent, error, data } = await marked(() => marking(met, ALL.toReversed()));
      expect([sent.length, error]).toEqual([1, null]);
      expect(data).toMatchObject({
        comparison: "g-1",
        task: "t-1",
        solve: "s-1",
        shown: true,
        share,
        effort: "medium",
      });
      expect(data?.marks).toEqual(marksOn(met));
    }
    const wrong = [ALL.slice(1), [...ALL, 6], [1, 1, 3, 4, 5, 6], [...ALL.slice(1), 7]];
    let turn = 0;
    const { sent, data } = await marked(() => marking(ALL, wrong[turn++] ?? ALL));
    expect(sent).toHaveLength(wrong.length + 1);
    expect(sent.at(-1)?.split("mark each point from 1 to 6 exactly once")).toHaveLength(wrong.length + 1);
    expect(data?.share).toBe(1);
  });

  it("asks no model about a task without points or a solve without an answer", async () => {
    for (const [given, said] of [
      [{ task: { hidden: { must: CANARY } } }, "t-1 cannot be marked: `hidden.points` holds 0 points"],
      [{ task: { hidden: null } }, "t-1 cannot be marked"],
      [{ solve: "s-none" }, "no answer on record"],
    ] as const) {
      const { sent, error, data } = await marked(always, given);
      expect(error).toContain(said);
      expect([sent, data]).toEqual([[], undefined]);
    }
  });

  it("bills a failed, stuck or killed session without a share, and asks again after a passing fault or one usage limit", async () => {
    const ended = "the model is not supported";
    const passing = "the connection was lost";
    const limit = "limit reached";
    for (const [turns, calls, said, waits, kill] of [
      [["Reading.", ended], 2, ended, 0, undefined],
      [["Reading.", passing], 3, null, 0, undefined],
      [["Reading.", limit, "Reading again.", limit], 4, "the judge marked nothing on s-1", 1, undefined],
      [[], 0, "the judge marked nothing on s-1", 0, AbortSignal.abort()],
      [[limit], 2, null, 1, undefined],
    ] as const) {
      let turn = 0;
      const { sent, error, events, data } = await marked(
        () => {
          const next = turns[turn++] ?? marking(ALL);
          if (next === ended || next === passing) throw new Error(next);
          if (next === limit) throw new Error(`${limit}|${String(Math.floor(Date.now() / 1000) - 57)}`);
          return next;
        },
        { kill },
      );
      expect(sent).toHaveLength(calls);
      if (said === null) expect(error).toBeNull();
      else expect(error).toContain(said);
      expect(events.filter(({ kind }) => kind === "campaign.waited")).toHaveLength(waits);
      expect(data).toMatchObject(
        said === null ? { share: 1, shown: true } : { share: null, shown: false, marks: [] },
      );
      expect(Number(data?.billed) > 0).toBe(calls > 0);
      expect(unfinished(events)).toEqual([]);
    }
  });

  it("shows brief, rules, points and private data beside a file list, and keeps long parts out of the prompt", async () => {
    const points = sixPoints();
    const listed = await marked(always, {
      files: textFiles([
        { path: "short.md", text: "INLINE_SHORT_NOTE" },
        { path: "big.csv", text: "x".repeat(10_000) },
      ]),
      task: {
        hidden: { table: `${CANARY}${"9".repeat(20_000)}`, points },
        publicInput: {
          files: [
            { path: "data.csv", text: "a,b\n1,2\n", unit: "kg" },
            { path: "bad.bin", base64: "not valid base64!" },
          ],
        },
      },
      contract: { ...CONTRACT, rules: [{ id: "r1", statement: "Include every reconciliation table." }] },
    });
    const [shown = ""] = listed.sent;
    expect(new Set(shown.match(/=== [0-9a-f-]{36} ===/gu)).size).toBe(1);
    for (const part of [
      CANARY,
      "case/reference/hidden.json",
      "Include every reconciliation table.",
      ...points.flatMap(({ point, shown: by }) => [point, by]),
      "- short.md — case/answer/short.md",
      "- big.csv — case/answer/big.csv",
      "case/task/files/data.csv",
      "kg",
    ])
      expect(shown).toContain(part);
    for (const part of [
      "INLINE_SHORT_NOTE",
      "(10000 B)",
      "[image: read ",
      "9".repeat(17_000),
      ...points.map(({ source }) => source),
    ])
      expect(shown).not.toContain(part);
    expect(listed.data?.extracts).toEqual({ files: 2, empty: 0, faults: 0, truncated: 0 });

    const five = [0, 1, 2, 3, 4].map((i) => `f${String(i)}.txt`);
    const crowded = await marked(always, {
      files: textFiles(five.map((path) => ({ path, text: `${path}-`.padEnd(3900, "z") }))),
      answer: { files: five, deleted: ["old.csv"], pad: "P".repeat(20_000) },
      task: {
        family: "family-".repeat(100),
        publicInput: {
          files: [
            { path: "INSTRUCTION.md", text: "Choose the safest crossing." },
            { path: "rows.csv", text: "raw-data-only" },
          ],
        },
      },
    });
    const [full = ""] = crowded.sent;
    for (const part of [
      "Choose the safest crossing.",
      ...five.map((path) => `- ${path} — case/answer/${path}`),
      "(truncated; full copy in case/answer.json)",
    ])
      expect(full).toContain(part);
    for (const part of ["raw-data-only", "txt-zzz", "bytes omitted", "family-".repeat(60)])
      expect(full).not.toContain(part);
    expect(crowded.data?.extracts).toEqual({ files: 5, empty: 0, faults: 0, truncated: 1 });
  });

  it("budgets .xlsx multi-sheet summaries fairly and surfaces xl/media charts without Turn-1 text stuffing", async () => {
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
    const { sent, error, data } = await marked(
      (shown) =>
        sees(shown)
          ? marking(ALL)
          : ["read", { path: "case/answer-embedded/model.xlsx/xl/media/chart1.png" }],
      {
        input: ["text", "image"],
        files: [
          ...textFiles([{ path: "00_executive_summary.md", text: "STUFFED_EXEC_SUMMARY_BIAS" }]),
          { path: "model.xlsx", base64: workbook },
          { path: "small.xlsx", base64: bookOf("SMALL_AND_WHOLE") },
        ],
      },
    );
    expect([sent.length, error]).toEqual([2, null]);
    const [shown = ""] = sent;
    for (const part of ["STUFFED_EXEC_SUMMARY_BIAS", "bytes omitted", "formulaError"])
      expect(shown).not.toContain(part);
    for (const part of [
      "- 00_executive_summary.md — case/",
      "--- model.xlsx (cell values, formulas are in the file) ---",
      "## RawData",
      "## Summary",
      "DECISION_METRIC_42",
      "SMALL_AND_WHOLE",
      "model.xlsx/xl/media/chart1.png",
    ])
      expect(shown).toContain(part);
    expect(shown.split("Staged files:")).toHaveLength(2);
    expect(bytesOf(fencedIn(shown))).toBe(16_001);
    expect(data?.extracts).toEqual({ files: 3, empty: 0, faults: 0, truncated: 1 });
  });

  it("names the files that fit, counts the rest, and gives a judge that sees images a turn for each", async () => {
    const pictures = Array.from({ length: 9 }, (_, i) => ({ path: `${String(i)}.png`, base64: PNG_1X1 }));
    const listed = Array.from({ length: 400 }, (_, i) => ({ path: `out/${String(i)}.txt`, base64: "MQ==" }));
    const letter = storedZip([
      { path: "word/document.xml", text: "<w:p/>" },
      { path: "word/media/seal.png", text: Buffer.from(PNG_1X1, "base64") },
    ]).toString("base64");
    const files = [
      { path: "letter.docx", base64: letter },
      { path: "blank.md", base64: "" },
      { path: "torn.xlsx", base64: btoa("PK\u0003\u0004torn") },
      ...pictures,
      ...listed,
      { path: "last.xlsx", base64: bookOf("L".repeat(99)) },
    ];
    for (const [input, turns] of [
      [["text", "image"], 15],
      [["text"], 14],
    ] as const) {
      const { sent, error, data } = await marked(() => "No marks.", {
        input,
        files,
        answer: { note: "Y".repeat(9000) },
        task: { publicInput: { ask: "a memo", files: [{ path: "lost.csv" }] } },
      });
      expect(error).toContain(`no marks within ${String(turns)} turns`);
      const [shown = ""] = sent;
      expect(shown).toMatch(/lost\.csv[^}]*omitted[^}]*true/u);
      expect(shown.includes("letter.docx/word/media/seal.png")).toBe(turns === 15);
      const [, rest] = /…(\d+) more staged files under case\/answer\//u.exec(shown) ?? [];
      const answer = fencedIn(shown);
      const named = answer.match(/- out\/\d+\.txt — case/gu)?.length ?? 0;
      expect(named + Number(rest)).toBe(listed.length + 1);
      expect(answer).not.toContain("cell values");
      expect(bytesOf(answer)).toBeWithin(15_900, 16_001);
      expect(answer).toContain("(truncated; full copy in case/answer.json)");
      expect(data?.extracts).toEqual({
        files: files.length,
        empty: 1,
        faults: 1,
        truncated: Number(rest) + 2,
      });
    }
  });

  it("stages standalone and unpacked embedded images for native read on vision-capable judges", async () => {
    const picture = Buffer.from(PNG_1X1, "base64");
    const docx = storedZip([
      {
        path: "word/document.xml",
        text: "<w:document><w:body><w:p><w:r><w:t>Chart</w:t></w:r></w:p></w:body></w:document>",
      },
      { path: "word/media/chart.png", text: picture },
      { path: "word/media/CHART.PNG/nested.png", text: picture },
      { path: "word/media/deep.png/er/nested.png", text: picture },
      { path: "word/media/DEEP.png", text: picture },
      { path: "word/media/chart.png.png", text: picture },
      { path: "word/media/no-image.png", text: "words" },
    ]).toString("base64");
    const album = storedZip(
      Array.from({ length: 30 }, (_, at) => ({ path: `${String(at)}.png`, text: picture })),
    ).toString("base64");
    const badNb = JSON.stringify({
      cells: [{ cell_type: "code", source: "x", outputs: [{ data: { "image/png": `!${PNG_1X1}` } }] }],
    });
    const kinds = [...IMAGES, ...NEAR_IMAGES].map((bytes, at) => ({
      path: `kind-${String(at)}.bin`,
      base64: Buffer.from(bytes, "latin1").toString("base64"),
    }));
    const files = [
      { path: "forest.png", base64: PNG_1X1 },
      { path: "report.docx", base64: docx },
      { path: "bad.docx", base64: Buffer.from("PK\u0003\u0004corrupt").toString("base64") },
      ...kinds,
      ...textFiles([{ path: "bad-img.ipynb", text: badNb }]),
      { path: "album.zip", base64: album },
    ];
    const { sent, error, data } = await marked(
      (shown) =>
        sees(shown)
          ? marking(ALL)
          : ["read", { path: "case/answer-embedded/report.docx/word/media/chart.png" }],
      { input: ["text", "image"], files },
    );
    expect([sent.length, error]).toEqual([2, null]);
    expect(data?.extracts).toEqual({ files: files.length, empty: 0, faults: 1, truncated: 0 });
    const [long, taken] = [`${"n".repeat(245)}.docx`, `file-${String(files.length + 3)}`];
    const reading = await marked(
      (seen) =>
        seen.includes("Extraction incomplete")
          ? marking(ALL)
          : ["bash", { command: "cat case/answer-extracted/*" }],
      {
        files: [
          ...files,
          ...[taken, "a/b.docx", "a__b.docx", long].map((path) => ({ path, base64: docx })),
          { path: "ascii.pdf", base64: btoa("%PDF-1.4 torn") },
        ],
      },
    );
    expect(reading.sent).toHaveLength(2);
    const texts = ["report.docx", "a/b.docx", "a__b.docx", long].map((path) => `${path} (document)\\nChart`);
    for (const part of [...texts, `${taken} (`, "bad.docx (binary)\\n", "ascii.pdf (pdf)\\n"])
      expect(reading.sent[1]).toContain(part);
    const [shown = ""] = sent;
    expect(kinds.filter(({ path }) => shown.includes(`${path}\\n  [image: read`))).toEqual(
      kinds.slice(0, IMAGES.length),
    );
    expect(shown).not.toContain("bad-img.ipynb/cell-0");
    const embedded = [...shown.matchAll(/embedded image: read case\/answer-embedded\/([^\]]+)\]/gu)];
    expect(embedded.map(([, path]) => path)).toEqual([
      ...["chart.png", "deep.png/er/nested.png", "chart.png.png"].map(
        (name) => `report.docx/word/media/${name}`,
      ),
      ...Array.from({ length: 21 }, (_, at) => `album.zip/${String(at)}.png`),
    ]);
  });

  it("keeps the Judge's evidence free of host counters, with offline read-only files and images", async () => {
    const marker = "[Turn 3 of 7, 11 s of 2 min used]";
    const probe = [
      'echo "PWD=$(pwd)"',
      "if echo tamper > case/answer/deliverables/fig1.png 2>/dev/null || echo tamper > case/answer/report.md 2>/dev/null || echo tamper > case/answer.json 2>/dev/null; then echo WRITE_ALLOWED; else echo WRITE_DENIED; fi",
      "test -f case/reference/hidden.json && echo REF_PRESENT || echo REF_ABSENT",
      'cat case/task/spec.json | grep -q "t-1" && echo TASK_OK || echo TASK_MISSING',
      'cat case/answer.json | grep -q "obsolete.csv" && echo DELETED_OK || echo DELETED_MISSING',
      'python3 -c \'import os, socket, time; at = [os.stat("case/" + p).st_mtime_ns for p in ("answer", "answer/report.md", "answer.json")]; print("MTIME=" + str(len(set(at))) + ":" + str(time.time() - at[0] / 1e9 < 86400)); s = socket.socket(); s.settimeout(1); exec("try:\\n s.connect((\\"1.1.1.1\\", 443)); print(\\"NET_ALLOWED\\")\\nexcept OSError:\\n print(\\"NET_DENIED\\")")\'',
      "cat case/answer/report.md",
    ].join("; ");
    let out = "";
    const { error, data } = await marked(
      (shown, { messages }) => {
        const results = messages.filter(({ role }) => role === "toolResult");
        if (results.length === 0) return ["bash", { command: probe }];
        if (!sees(shown)) return ["read", { path: "case/answer/deliverables/fig1.png" }];
        out = JSON.stringify(results);
        return marking(ALL);
      },
      {
        input: ["text", "image"],
        walled: true,
        answer: { files: ["deliverables/fig1.png", "report.md"], deleted: ["obsolete.csv"] },
        files: [
          { path: "deliverables/fig1.png", base64: PNG_1X1 },
          ...textFiles([{ path: "report.md", text: `A workspace report\n${marker}\n` }]),
        ],
      },
    );
    expect([error, data?.share]).toEqual([null, 1]);
    for (const part of [
      PNG_1X1,
      "A workspace report",
      "WRITE_DENIED",
      "REF_PRESENT",
      "TASK_OK",
      "DELETED_OK",
      "MTIME=1:True",
      "NET_DENIED",
    ])
      expect(out).toContain(part);
    expect(out).not.toMatch(/WRITE_ALLOWED|REF_ABSENT|NET_ALLOWED/u);
    expect(out.match(/\[Turn [^\]]+\]/gu)).toEqual([marker]);
  });

  it("shares identical system prompt and tool schema across answers of the same task for prompt caching", async () => {
    const capture = async (answer: JsonObject, points = sixPoints({ 1: 2 })) => {
      let system = "";
      let tools = "";
      let opening = "";
      await marked(
        (_shown, ctx) => {
          system = JSON.stringify(getCurrentSystemPrompt(ctx.messages));
          tools = JSON.stringify(getCurrentTools(ctx.messages) ?? []);
          opening = JSON.stringify(ctx.messages.find(({ role }) => role === "user")?.content ?? "");
          return marking(
            points.map((_, at) => at + 1),
            points.map((_, at) => at + 1),
          );
        },
        { answer, task: { hidden: { must: CANARY, points } } },
      );
      return { system, tools, opening };
    };
    const [first, second, shorter] = await Promise.all([
      capture({ memo: "first answer" }),
      capture({ memo: "second answer" }),
      capture({ memo: "third answer" }, sixPoints().slice(0, 4)),
    ]);
    expect(second.system).toBe(first.system);
    expect(second.tools).toBe(first.tools);
    expect(shorter.tools).toBe(first.tools);
    expect(first.system).toContain(CANARY);
    expect(first.opening).toContain("first answer");
    expect(first.opening).not.toContain(CANARY);
  });

  it("deprioritizes scoring and large numeric keys ahead of compact reference data, preserves full hidden.json, and summarizes notebooks and reports", async () => {
    const bigRows = Array.from(
      { length: 4000 },
      (_, i) => `<row r="${String(i + 1)}"><c t="inlineStr"><is><t>ROW_${String(i)}</t></is></c></row>`,
    ).join("");
    const bigBook = storedZip([
      { path: "xl/workbook.xml", text: "<workbook/>" },
      { path: "xl/worksheets/sheet1.xml", text: `<worksheet><sheetData>${bigRows}</sheetData></worksheet>` },
    ]).toString("base64");
    const report = storedZip([
      {
        path: "word/document.xml",
        text: `<w:document><w:body><w:p><w:r><w:t>${"A".repeat(9000)} EXECUTIVE_RECOMMENDATION_72</w:t></w:r></w:p></w:body></w:document>`,
      },
    ]).toString("base64");
    const notebook = JSON.stringify({ cells: [{ cell_type: "markdown", source: ["NOTEBOOK_SUMMARY_88"] }] });
    let hiddenFile = "";
    const { sent, error, data } = await marked(
      (_shown, { messages }) => {
        const result = messages.find(({ role }) => role === "toolResult");
        if (result === undefined) return ["read", { path: "case/reference/hidden.json" }];
        hiddenFile = JSON.stringify(result);
        return marking(ALL);
      },
      {
        files: [
          ...textFiles([
            { path: "notes.md", text: "OMITTED_PLAIN_MD" },
            { path: "analysis.ipynb", text: notebook },
          ]),
          { path: "model.xlsx", base64: bigBook },
          { path: "report.docx", base64: report },
        ],
        task: {
          hidden: {
            "2025": `${"7".repeat(16_500)}YEAR_2025_TAIL`,
            scoring: { table: `SCORING_TABLE_CANARY${"9".repeat(10_000)}` },
            z_big: "8".repeat(10_000),
            reference: { answer: "KEY_FACT_42" },
            points: sixPoints({ 1: 2 }),
          },
        },
      },
    );
    expect(error).toBeNull();
    const [first = ""] = sent;
    expect(first).toContain("KEY_FACT_42");
    expect(first).not.toContain("YEAR_2025_TAIL");
    expect(first).not.toContain("SCORING_TABLE_CANARY");
    expect(hiddenFile).toContain("KEY_FACT_42");
    expect(hiddenFile).toContain("YEAR_2025_TAIL");
    expect(hiddenFile).toContain("SCORING_TABLE_CANARY");
    expect(first).toContain("--- report.docx (document) ---");
    expect(first).toContain("EXECUTIVE_RECOMMENDATION_72");
    expect(first).toContain("--- analysis.ipynb (notebook) ---");
    expect(first).toContain("NOTEBOOK_SUMMARY_88");
    expect(first).toContain("--- model.xlsx (cell values, formulas are in the file) ---");
    expect(first.indexOf("--- analysis.ipynb (notebook) ---")).toBeLessThan(
      first.indexOf("--- model.xlsx (cell values, formulas are in the file) ---"),
    );
    expect(first.indexOf("--- model.xlsx (cell values, formulas are in the file) ---")).toBeLessThan(
      first.indexOf("--- report.docx (document) ---"),
    );
    expect(data?.extracts).toEqual({ files: 4, empty: 0, faults: 0, truncated: 1 });
    expect(first).not.toContain("OMITTED_PLAIN_MD");

    const hugeReport = storedZip([
      {
        path: "word/document.xml",
        text: `<w:document><w:body><w:p><w:r><w:t>${"B".repeat(20_000)}</w:t></w:r></w:p></w:body></w:document>`,
      },
    ]).toString("base64");
    const smallBook = storedZip([
      { path: "xl/workbook.xml", text: "<workbook/>" },
      {
        path: "xl/worksheets/sheet1.xml",
        text: '<worksheet><sheetData><row r="1"><c t="inlineStr"><is><t>COMPACT_SHEET_99</t></is></c></row></sheetData></worksheet>',
      },
    ]).toString("base64");
    const { sent: hugeSent, error: hugeError } = await marked(() => marking(ALL), {
      files: [
        { path: "huge.docx", base64: hugeReport },
        { path: "summary.xlsx", base64: smallBook },
      ],
    });
    expect(hugeError).toBeNull();
    expect(hugeSent[0]).toContain("--- summary.xlsx (cell values, formulas are in the file) ---");
    expect(hugeSent[0]).toContain("COMPACT_SHEET_99");

    const bigArchive = storedZip(
      Array.from({ length: 400 }, (_, i) => ({ path: `item_${String(i)}.txt`, text: "x".repeat(60) })),
    ).toString("base64");
    const { sent: archiveSent, error: archiveError } = await marked(() => marking(ALL), {
      files: [
        { path: "bundle.zip", base64: bigArchive },
        { path: "report.docx", base64: report },
      ],
    });
    expect(archiveError).toBeNull();
    expect(archiveSent[0]).toContain("EXECUTIVE_RECOMMENDATION_72");
  });
});
