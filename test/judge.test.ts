import { afterAll, describe, expect, it } from "bun:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { keepAnswerFiles, textFiles } from "../src/kernel/answer-files.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { EXTRACT, extract } from "../src/kernel/extract.ts";
import { append, read } from "../src/kernel/log.ts";
import { unfinished } from "../src/kernel/trace.ts";
import type { Task } from "../src/kernel/verify.ts";
import { mkdtempSync, rmSync } from "../src/meta/filesystem.ts";
import { isString, type JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { storedZip } from "../src/meta/zip.ts";
import { judgePair } from "../src/audit/judge.ts";
import type { AuditorConfig } from "../src/audit/auditor.ts";

const CANARY = "hidden-canary-j4";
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
const VIEW_IMAGE = "view_image";
const scratch = mkdtempSync(join(tmpdir(), "ana-judge-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let logs = 0;

type Said = (context: string) => JsonObject | string;
function seated(said: Said) {
  const sent: string[] = [];
  const faux = fauxProvider({
    models: [
      {
        id: "faux-judge",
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
const allSame = (better: "A" | "B" | "neither", reason = "r") => ({
  holistic: better,
  holistic_reason: reason,
});
const onSubstance: Said = (shown) => allSame(answerA(shown).includes(STRONG) ? "A" : "B");

describe("the pairwise judge", () => {
  it("scores a substantive preference in both orders alike, and a positional one as no preference", async () => {
    for (const [first, second, sign] of [
      ["s-strong", "s-weak", 1],
      ["s-weak", "s-strong", -1],
    ] as const) {
      const { pair } = await judged(onSubstance, first, second);
      expect(pair).toMatchObject({ solve: first, old: second, judge: sign, holistic: sign, disagreed: [] });
    }
    const { pair } = await judged(() => allSame("A", "r".repeat(2000)));
    expect(pair).toMatchObject({ judge: 0, holistic: 0, disagreed: ["holistic"] });
  });

  it("short-circuits call 2 when call 1 votes neither (swap: skipped) and runs call 2 on decisive votes", async () => {
    const { pair, sent } = await judged(() => allSame("neither"));
    expect(sent).toHaveLength(1);
    expect(pair).toMatchObject({
      judge: 0,
      holistic: 0,
      criteria: { holistic: 0 },
      disagreed: [],
      swap: "skipped",
    });
    expect(Array.isArray(pair?.readers) ? pair.readers : []).toHaveLength(1);
    let voteTurn = 0;
    const half: Said = (shown) => {
      voteTurn += 1;
      if (voteTurn === 1) return allSame(answerA(shown).includes(STRONG) ? "A" : "B");
      return allSame("neither");
    };
    const halfRes = await judged(half);
    expect(halfRes.sent).toHaveLength(2);
    expect(halfRes.pair).toMatchObject({
      judge: 0.5,
      holistic: 0.5,
      disagreed: ["holistic"],
    });
    expect(halfRes.pair?.swap).toBeUndefined();
  });

  it("shows an answer of up to 96,000 bytes whole and cuts one byte more", async () => {
    const overhead = Buffer.byteLength('answer: {"memo":""}');
    for (const [bytes, cut] of [
      [96_000, false],
      [96_001, true],
    ] as const) {
      const at = seated(onSubstance);
      append(at.log, "verdict", {
        solve: "s-long",
        task: TASK.taskId,
        kind: "pass",
        answer: { memo: "m".repeat(bytes - overhead) },
      });
      await judgePair(at.reader, {
        log: at.log,
        comparison: "g-long",
        task: TASK,
        contract: CONTRACT,
        first: "s-long",
        second: "s-weak",
      });
      expect(at.sent.some((shown) => shown.includes("[…truncated…]"))).toBe(cut);
    }
  });

  it("shows the task, scope and conventions whole up to their caps and cuts one byte more", async () => {
    const json = 48_000 - Buffer.byteLength('{"ask":""}');
    const sections: readonly [number, (text: string) => { task: Task; contract: Contract }][] = [
      [json, (text) => ({ task: { ...TASK, publicInput: { ask: text } }, contract: CONTRACT })],
      [4000, (text) => ({ task: TASK, contract: { ...CONTRACT, scope: text } })],
      [2000, (text) => ({ task: TASK, contract: { ...CONTRACT, conventions: text } })],
    ];
    for (const [bytes, shown] of sections) {
      for (const cut of [false, true]) {
        const at = seated(onSubstance);
        await judgePair(at.reader, {
          log: at.log,
          comparison: "g-task",
          ...shown("q".repeat(bytes + Number(cut))),
          first: "s-strong",
          second: "s-weak",
        });
        expect(at.sent.some((sent) => sent.includes("omitted]"))).toBe(cut);
      }
    }
  });

  it("bills a pair the judge left unfinished and records no vote for it", async () => {
    let calls = 0;
    const at = seated((shown) => {
      const current = calls;
      calls += 1;
      if (current === 1) throw new Error("the judge's login is at its limit");
      return onSubstance(shown);
    });
    const given = { log: at.log, comparison: "g-1", task: TASK, contract: CONTRACT };
    await expect(judgePair(at.reader, { ...given, first: "s-strong", second: "s-weak" })).rejects.toThrow(
      "recorded no vote",
    );
    const pair = read(at.log).find(({ kind }) => kind === "referee.pair")?.data;
    expect(pair).toMatchObject({ judge: null, holistic: null });
    expect(pair?.billed).toBeGreaterThan(0);
  });

  it("waits out a judge's usage limit and asks the vote again", async () => {
    const reset = Math.floor(Date.now() / 1000) - 57;
    let limited = 0;
    const at = seated((shown) => {
      if (limited === 0) {
        limited += 1;
        throw new Error(`limit reached|${String(reset)}`);
      }
      return onSubstance(shown);
    });
    const given = { log: at.log, comparison: "g-1", task: TASK, contract: CONTRACT };
    await judgePair(at.reader, { ...given, first: "s-strong", second: "s-weak" });
    const events = read(at.log);
    expect(events.filter(({ kind }) => kind === "campaign.waited")).toHaveLength(1);
    expect(events.find(({ kind }) => kind === "referee.pair")?.data).toMatchObject({ judge: 1, holistic: 1 });
  });

  it("waits out one mid-session usage limit after billing, then stops if the limit persists", async () => {
    const reset = Math.floor(Date.now() / 1000) - 58;
    const weighing = "Let me weigh both answers first.";
    let recovered = false;
    const ok = seated((shown) => {
      if (!shown.includes(weighing)) return weighing;
      if (!recovered) {
        recovered = true;
        throw new Error(`limit reached|${String(reset)}`);
      }
      return onSubstance(shown);
    });
    await judgePair(ok.reader, {
      log: ok.log,
      comparison: "g-recover",
      task: TASK,
      contract: CONTRACT,
      first: "s-strong",
      second: "s-weak",
    });
    expect(read(ok.log).filter(({ kind }) => kind === "campaign.waited")).toHaveLength(1);
    expect(read(ok.log).find(({ kind }) => kind === "referee.pair")?.data).toMatchObject({
      judge: 1,
      holistic: 1,
    });

    let stuckCalls = 0;
    const stuck = seated((shown) => {
      stuckCalls += 1;
      if (!shown.includes(weighing)) return weighing;
      throw new Error(`limit reached|${String(Math.floor(Date.now() / 1000) - 58)}`);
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
    ).rejects.toThrow("limit reached");
    expect(read(stuck.log).filter(({ kind }) => kind === "campaign.waited")).toHaveLength(1);
    const stuckPair = read(stuck.log).findLast(({ kind }) => kind === "referee.pair")?.data;
    expect(Array.isArray(stuckPair?.readers) ? stuckPair.readers : []).toHaveLength(1);
    expect(stuckCalls).toBe(4);
  });

  it("runs two swapped sessions covering all criteria and holistic with hidden values, fences once, and lists criteria last", async () => {
    const { sent, pair, log } = await judged(onSubstance);
    expect(sent).toHaveLength(2);
    expect(sent.filter((shown) => shown.includes(CANARY))).toHaveLength(2);
    expect(sent.filter((shown) => shown.includes("Overall, which answer"))).toHaveLength(2);
    expect(sent.filter((shown) => shown.includes("Domain focus:"))).toHaveLength(2);
    expect(new Set(sent.flatMap((shown) => shown.match(/=== [0-9a-f-]{36} ===/gu) ?? []))).toHaveLength(1);
    for (const shown of sent) {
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
    expect(codeOnly.sent.some((shown) => shown.includes("Automated checks cover part of this task."))).toBe(
      false,
    );

    const mixed = seated(onSubstance);
    await judgePair(mixed.reader, {
      log: mixed.log,
      comparison: "g-mixed-focus",
      task: TASK,
      contract: {
        ...CONTRACT,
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
      first: "s-strong",
      second: "s-weak",
    });
    expect(
      mixed.sent.every(
        (shown) =>
          shown.includes("Automated checks cover part of this task.") &&
          shown.includes("Domain focus: Supports the decision with reconciled sources.") &&
          shown.includes("Private reference data. Use it to check claims.") &&
          !shown.includes("bytes extracted") &&
          !shown.includes("prose to numeric"),
      ),
    ).toBe(true);

    const eightSheets = Array.from({ length: 8 }, (_sheet, idx) => {
      const sheetNo = String(idx + 1);
      const rows = Array.from(
        { length: idx === 0 ? 2500 : 120 },
        (_row, r) => `row_${String(r)}\t${sheetNo}00`,
      ).join("\n");
      return `## Sheet_${sheetNo}\ncol_a\tcol_b\n${rows}\nSHEET_${sheetNo}_MARKER\tend`;
    }).join("\n\n");
    const sheetAt = seated(onSubstance);
    const wbFiles = keepAnswerFiles(sheetAt.log, textFiles([{ path: "workbook.xlsx", text: eightSheets }]));
    append(sheetAt.log, "verdict", {
      solve: "s-wb-a",
      task: TASK.taskId,
      kind: "pass",
      answer: {},
      files: wbFiles.map((file) => ({ ...file })),
    });
    append(sheetAt.log, "verdict", {
      solve: "s-wb-b",
      task: TASK.taskId,
      kind: "pass",
      answer: {},
    });
    await judgePair(sheetAt.reader, {
      log: sheetAt.log,
      comparison: "g-eight-sheets",
      task: TASK,
      contract: CONTRACT,
      first: "s-wb-a",
      second: "s-wb-b",
      extractFile: (file) => ({
        path: file.path,
        kind: "sheet",
        text: eightSheets,
        formulas: null,
        fault: null,
      }),
    });
    const wbPrompt = sheetAt.sent[0] ?? "";
    for (let idx = 1; idx <= 8; idx += 1) {
      expect(wbPrompt).toContain(`## Sheet_${String(idx)}`);
      expect(wbPrompt).toContain(`SHEET_${String(idx)}_MARKER`);
    }
  });

  it("uses distinct session ids per vote, anchors to operator prompt/rules, and preserves middle deliverable files", async () => {
    const at = seated(onSubstance);
    const pad = "Z".repeat(55_000);
    const mid = "CRITICAL_MIDDLE_FILE_MARKER";
    const files = keepAnswerFiles(
      at.log,
      textFiles([
        { path: "a-first.txt", text: pad },
        { path: "b-middle.txt", text: mid },
        { path: "c-last.txt", text: pad },
      ]),
    );
    append(at.log, "verdict", {
      solve: "s-multi-a",
      task: TASK.taskId,
      kind: "pass",
      answer: { note: "ok" },
      files: files.map((file) => ({ ...file })),
    });
    append(at.log, "verdict", {
      solve: "s-multi-b",
      task: TASK.taskId,
      kind: "pass",
      answer: { note: "ok" },
    });
    const contract: Contract = {
      ...CONTRACT,
      conventions: "Report all totals in EUR.",
      rules: [{ id: "r1", statement: "Include every reconciliation table." }],
    };
    const given = {
      log: at.log,
      comparison: "g-2",
      task: TASK,
      contract,
      prompt: "Deliver an executive reconciliation memo.",
    };
    await judgePair(at.reader, { ...given, first: "s-multi-a", second: "s-multi-b" });
    const events = read(at.log);
    const pair = events.find(({ kind }) => kind === "referee.pair")?.data;
    expect(Array.isArray(pair?.readers) ? pair.readers.length : 0).toBe(2);
    expect(new Set(Array.isArray(pair?.readers) ? pair.readers : []).size).toBe(2);
    expect(unfinished(events)).toEqual([]);
    const pairPrompts = at.sent;
    expect(pairPrompts.every((shown) => shown.includes("Deliver an executive reconciliation memo."))).toBe(
      true,
    );
    expect(pairPrompts.every((shown) => shown.includes("Include every reconciliation table."))).toBe(true);
    expect(pairPrompts.every((shown) => shown.includes(mid))).toBe(true);
    expect(pairPrompts.some((shown) => shown.includes(VIEW_IMAGE))).toBe(false);
    expect(Math.max(...pairPrompts.map((shown) => Buffer.byteLength(answerA(shown))))).toBeLessThan(96_500);
  });

  it("prepares valid delivered images via pi-durable pi-images and exposes view_image to vision-capable judges", async () => {
    const png1x1 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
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
    let askedMissing = false;
    let askedOverflow = false;
    const reply = (context: TranscriptContext) => {
      const shown = JSON.stringify(context);
      const hasImageBlock = shown.includes('"type":"image"');
      const answer = answerA(shown).includes("report.docx#word/media/chart.png") ? "A" : "B";
      if (!askedMissing && shown.includes(VIEW_IMAGE)) {
        askedMissing = true;
        return fauxAssistantMessage(fauxToolCall(VIEW_IMAGE, { answer, path: "no-such.png" }), {
          stopReason: "toolUse",
        });
      }
      if (!askedOverflow && shown.includes(VIEW_IMAGE)) {
        askedOverflow = true;
        return fauxAssistantMessage(fauxToolCall(VIEW_IMAGE, { answer, path: "extra-fifth.png" }), {
          stopReason: "toolUse",
        });
      }
      if (!hasImageBlock && shown.includes(VIEW_IMAGE)) {
        return fauxAssistantMessage(
          fauxToolCall(VIEW_IMAGE, {
            answer,
            path: `${answer === "A" ? "deliverables/" : ""}report.docx#word/media/chart.png`,
          }),
          { stopReason: "toolUse" },
        );
      }
      sawImage.push(hasImageBlock);
      return fauxAssistantMessage(
        fauxToolCall("record_vote", {
          vis: answer,
          vis_reason: "visual check",
          holistic: answer,
          holistic_reason: "visual check",
        }),
        { stopReason: "toolUse" },
      );
    };
    faux.setResponses(Array.from({ length: 18 }, () => reply));
    const models = createModels();
    models.setProvider(faux.provider);
    logs += 1;
    const log = join(scratch, `judged-vision-${String(logs)}.jsonl`);
    const docx = storedZip([
      {
        path: "word/document.xml",
        text: "<w:document><w:body><w:p><w:r><w:t>Chart</w:t></w:r></w:p></w:body></w:document>",
      },
      { path: "word/media/chart.png", text: Buffer.from(png1x1, "base64") },
    ]).toString("base64");
    const files = keepAnswerFiles(log, [
      { path: "forest.png", base64: png1x1 },
      { path: "report.docx", base64: docx },
      { path: "third.png", base64: png1x1 },
      { path: "fourth.png", base64: png1x1 },
      { path: "extra-fifth.png", base64: png1x1 },
      { path: "stub.png", base64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") },
    ]);
    append(log, "verdict", {
      solve: "s-img",
      task: TASK.taskId,
      kind: "pass",
      answer: { note: "ok" },
      files: files.map((file) => ({ ...file })),
    });
    append(log, "verdict", { solve: "s-plain", task: TASK.taskId, kind: "pass", answer: { note: "ok" } });
    const oneItem: Contract = {
      ...CONTRACT,
      objective: {
        quantity: "quality",
        direction: "higher",
        scale: "unit",
        items: [{ id: "vis", weight: 1, kind: "judge", criterion: "Figure is clear and well labelled." }],
      },
    };
    await judgePair(
      { model: faux.getModel(), effort: "medium", models: () => models },
      { log, comparison: "g-img", task: TASK, contract: oneItem, first: "s-img", second: "s-plain" },
    );
    const events = read(log);
    const pair = events.find(({ kind }) => kind === "referee.pair")?.data;
    expect(pair?.extracts).toEqual({ files: 6, empty: 2, faults: 0, truncated: 0 });
    expect(pair).toMatchObject({ judge: 1, holistic: 1 });
    const viewErrors = events
      .filter(
        ({ kind, data }) => kind === "referee.call" && data.tool === VIEW_IMAGE && data.isError === true,
      )
      .map(({ data }) => (isString(data.text) ? data.text : ""));
    expect(viewErrors.some((msg) => msg.includes("has no viewable image no-such.png"))).toBe(true);
    expect(viewErrors.some((msg) => msg.includes("has no viewable image extra-fifth.png"))).toBe(true);
    expect(sawImage).toEqual([true, true]);

    logs += 1;
    const singleLog = join(scratch, `judged-vision-one-${String(logs)}.jsonl`);
    const singleFile = keepAnswerFiles(singleLog, [{ path: "solo.png", base64: png1x1 }]);
    append(singleLog, "verdict", {
      solve: "s-one",
      task: TASK.taskId,
      kind: "pass",
      answer: { note: "ok" },
      files: singleFile.map((file) => ({ ...file })),
    });
    append(singleLog, "verdict", {
      solve: "s-none",
      task: TASK.taskId,
      kind: "pass",
      answer: { note: "ok" },
    });
    const singleSaw: boolean[] = [];
    faux.setResponses(
      Array.from({ length: 8 }, () => (context: TranscriptContext) => {
        const shown = JSON.stringify(context);
        if (!shown.includes('"type":"image"') && shown.includes(VIEW_IMAGE)) {
          const answer = answerA(shown).includes("solo.png") ? "A" : "B";
          return fauxAssistantMessage(fauxToolCall(VIEW_IMAGE, { answer, path: "solo.png" }), {
            stopReason: "toolUse",
          });
        }
        singleSaw.push(shown.includes('"type":"image"'));
        return fauxAssistantMessage(
          fauxToolCall("record_vote", {
            vis: "A",
            vis_reason: "one img",
            holistic: "A",
            holistic_reason: "one img",
          }),
          { stopReason: "toolUse" },
        );
      }),
    );
    await judgePair(
      { model: faux.getModel(), effort: "medium", models: () => models },
      {
        log: singleLog,
        comparison: "g-one",
        task: TASK,
        contract: oneItem,
        first: "s-one",
        second: "s-none",
      },
    );
    expect(singleSaw).toEqual([true, true]);
  });

  it("bounds base64, invalid base64, archive entries, and non-text rows in public task input", async () => {
    const at = seated(onSubstance);
    const raw = Buffer.from("hello").toString("base64");
    await judgePair(at.reader, {
      log: at.log,
      comparison: "g-bound",
      task: {
        ...TASK,
        publicInput: {
          files: [
            { path: "ok.bin", base64: raw },
            { path: "bad.bin", base64: "not-valid-base64!" },
            {
              path: "pack.zip",
              entries: [
                { path: "a.txt", text: "1" },
                { path: "b.txt", text: "2" },
              ],
            },
            { path: "empty.txt" },
            { text: "missing-path" },
            "raw-entry",
          ],
        },
      },
      contract: CONTRACT,
      first: "s-strong",
      second: "s-weak",
    });
    const opening = at.sent[0] ?? "";
    expect(opening).toContain(String.raw`\"path\":\"ok.bin\",\"bytes\":5,\"omittedBytes\":5`);
    expect(opening).toContain(String.raw`\"path\":\"bad.bin\",\"omittedBytes\":17,\"invalidBase64\":true`);
    expect(opening).toContain(String.raw`\"path\":\"pack.zip\",\"members\":2`);
    expect(opening).toContain(String.raw`\"path\":\"empty.txt\"`);
    expect(opening).toContain(String.raw`\"text\":\"missing-path\"`);
    expect(opening).toContain(String.raw`\"raw-entry\"`);
  });

  it("extracts readable binary office inputs and distributes preview budget fairly across publicInput.files", async () => {
    const at = seated(onSubstance);
    const docx = storedZip([
      {
        path: "word/document.xml",
        text: '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Primary endpoint is 90-day mortality.</w:t></w:r></w:p></w:body></w:document>',
      },
    ]).toString("base64");
    const longBrief = `${"A".repeat(4500)}END_MARKER`;
    await judgePair(at.reader, {
      log: at.log,
      comparison: "g-extract-input",
      task: {
        ...TASK,
        publicInput: {
          files: [
            { path: "brief.docx", base64: docx },
            { path: "plan.md", text: longBrief },
          ],
        },
      },
      contract: CONTRACT,
      first: "s-strong",
      second: "s-weak",
    });
    const opening = at.sent[0] ?? "";
    expect(opening).toContain("Primary endpoint is 90-day mortality.");
    expect(opening).toContain("END_MARKER");
    const bigDocx = storedZip([
      {
        path: "word/document.xml",
        text: `<w:document><w:p><w:r><w:t>${"é".repeat(3_000_000)}</w:t></w:r></w:p></w:document>`,
      },
    ]).toString("base64");
    await judgePair(at.reader, {
      log: at.log,
      comparison: "g-bounded-docx",
      task: { ...TASK, publicInput: { files: [{ path: "big.docx", base64: bigDocx }] } },
      contract: CONTRACT,
      first: "s-strong",
      second: "s-weak",
    });
    await expect(
      judgePair(at.reader, {
        log: at.log,
        comparison: "g-host-fault",
        task: { ...TASK, publicInput: { files: [{ path: "big.docx", base64: bigDocx }] } },
        contract: CONTRACT,
        extractFile: (file) => extract(file, { ...EXTRACT, maxChars: 4_000_000 }),
        first: "s-strong",
        second: "s-weak",
      }),
    ).rejects.toThrow(/host extractor fault/u);
    const faulted = read(at.log).findLast(
      ({ kind, data }) => kind === "referee.pair" && data.comparison === "g-host-fault",
    )?.data;
    expect(faulted?.reportedCost).toBeNull();
  });

  it("caps oversized tabular deliverables with head+tail previews and describes record_vote fields", async () => {
    const at = seated(onSubstance);
    const bigCsv = [
      "id,metric,value",
      ...Array.from({ length: 3000 }, (_, i) => `row-${String(i)},m,${String(i * 1.5)}`),
      "FINAL_TOTAL_ROW,sum,999999",
    ].join("\n");
    const bigTsv = bigCsv.replaceAll(",", "\t");
    const files = keepAnswerFiles(
      at.log,
      textFiles([
        { path: "analysis/joint.csv", text: bigCsv },
        { path: "analysis/joint.tsv", text: bigTsv },
      ]),
    );
    append(at.log, "verdict", {
      solve: "s-csv",
      task: TASK.taskId,
      kind: "pass",
      answer: { note: "ok" },
      files: files.map((file) => ({ ...file })),
    });
    await judgePair(at.reader, {
      log: at.log,
      comparison: "g-csv",
      task: TASK,
      contract: CONTRACT,
      first: "s-csv",
      second: "s-weak",
    });
    const opening = at.sent[0] ?? "";
    expect(opening).toContain("id,metric,value");
    expect(opening).toContain("FINAL_TOTAL_ROW,sum,999999");
    expect(opening).toContain("id\\tmetric\\tvalue");
    expect(opening).toContain("Concise substantive justification");
    expect(opening).toContain('Winner: exactly \\"A\\", \\"B\\", or \\"neither\\".');
    expect(Buffer.byteLength(answerA(opening))).toBeLessThan(55_000);
    const pair = read(at.log).find(({ kind }) => kind === "referee.pair")?.data;
    expect(pair?.extracts).toMatchObject({ files: 2, truncated: 2 });

    const exact = "a".repeat(24_000);
    const over = "a".repeat(24_001);
    const prose = `${"a".repeat(12_000)}PROSE-MID${"a".repeat(12_000)}`;
    const boundAt = seated(onSubstance);
    const firstFiles = keepAnswerFiles(
      boundAt.log,
      textFiles([
        { path: "exact.csv", text: exact },
        { path: "over.csv", text: over },
        { path: "prose.md", text: prose },
      ]),
    );
    const secondFiles = keepAnswerFiles(
      boundAt.log,
      textFiles([
        { path: "sheet.bin", text: over },
        { path: "store.bin", text: over },
        { path: "big-prose.md", text: "p".repeat(100_000) },
      ]),
    );
    append(boundAt.log, "verdict", {
      solve: "s-bound",
      task: TASK.taskId,
      kind: "pass",
      answer: {},
      files: firstFiles.map((file) => ({ ...file })),
    });
    append(boundAt.log, "verdict", {
      solve: "s-bound-2",
      task: TASK.taskId,
      kind: "pass",
      answer: {},
      files: secondFiles.map((file) => ({ ...file })),
    });
    await judgePair(boundAt.reader, {
      log: boundAt.log,
      comparison: "g-bound",
      task: TASK,
      contract: CONTRACT,
      first: "s-bound",
      second: "s-bound-2",
      extractFile: (file) =>
        file.path === "sheet.bin"
          ? { path: file.path, kind: "sheet", text: over, formulas: null, fault: null }
          : file.path === "store.bin"
            ? { path: file.path, kind: "database", text: over, formulas: null, fault: null }
            : extract(file),
    });
    expect(boundAt.sent[0]).toContain("[…truncated…]");
    expect(boundAt.sent[0]).not.toContain("bytes omitted");
    expect(boundAt.sent[0]).toContain("PROSE-MID");
    expect(read(boundAt.log).findLast(({ kind }) => kind === "referee.pair")?.data.extracts).toMatchObject({
      files: 6,
      truncated: 4,
    });

    const manyTables = Array.from(
      { length: 750 },
      (_, i) => `## tbl_${String(i)}\ncol\nval_${String(i).padStart(16, "0")}`,
    ).join("\n\n");
    const csvRows = ["item,val", ...Array.from({ length: 3500 }, () => "regular,1"), "TOTAL,3500"].join("\n");
    const multiAt = seated(onSubstance);
    const multiFirst = keepAnswerFiles(
      multiAt.log,
      textFiles([
        { path: "a.csv", text: csvRows },
        { path: "b.csv", text: csvRows },
        { path: "c.csv", text: csvRows },
        { path: "d.csv", text: csvRows },
      ]),
    );
    const multiSecond = keepAnswerFiles(multiAt.log, textFiles([{ path: "many.db", text: "placeholder" }]));
    append(multiAt.log, "verdict", {
      solve: "s-multi-csv",
      task: TASK.taskId,
      kind: "pass",
      answer: {},
      files: multiFirst.map((file) => ({ ...file })),
    });
    append(multiAt.log, "verdict", {
      solve: "s-many-db",
      task: TASK.taskId,
      kind: "pass",
      answer: {},
      files: multiSecond.map((file) => ({ ...file })),
    });
    await judgePair(multiAt.reader, {
      log: multiAt.log,
      comparison: "g-multi",
      task: TASK,
      contract: CONTRACT,
      first: "s-multi-csv",
      second: "s-many-db",
      extractFile: (file) =>
        file.path === "many.db"
          ? { path: file.path, kind: "database", text: manyTables, formulas: null, fault: null }
          : extract(file),
    });
    expect(multiAt.sent[0]?.match(/TOTAL,3500/gu)?.length).toBe(4);
    expect((multiAt.sent[0]?.match(/## tbl_\d+/gu) ?? []).length).toBeGreaterThan(200);
    expect(multiAt.sent[0]).toContain("## tbl_0");
    expect(multiAt.sent[0]).toContain("## tbl_749");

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
});
