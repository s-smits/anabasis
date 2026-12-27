import { afterAll, describe, expect, it } from "bun:test";
import {
  type Api,
  type AssistantMessage,
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  getCurrentSystemPrompt,
  type Model,
  type Models,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "../src/meta/json-runtime.ts";
import { asRecord, isString } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, errorMessage } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { decodeOutput, runSync } from "../src/meta/subprocess.ts";
import { agreeLines, prepareAgain } from "../studies/harness2/compare.ts";
import {
  extractDeliverables,
  judgeDeliverables,
  judgeDetailsFileFor,
  judgeHashOf,
  parseVerdict,
  rubricNeedsVision,
  validateJudgeModel,
} from "../studies/harness2/judge.ts";
import { score } from "../studies/harness2/score.ts";
import { writeConditionLock } from "../tools/runs/bench-contract.ts";
import { readJudgedStoreSnapshot } from "../tools/runs/bench-store.ts";
import { lay } from "./helpers/lay.ts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const root = mkdtempSync(join(tmpdir(), "ana-harness2-judge-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fakeModels(
  handler: (call: {
    readonly index: number;
    readonly model: Model<Api>;
    readonly systemPrompt: string;
    readonly user: TranscriptContext["messages"][number] | undefined;
    readonly signal: AbortSignal | undefined;
  }) => Promise<{
    readonly text?: string;
    readonly error?: string;
    readonly stopReason?: "stop" | "length";
    readonly input?: number;
    readonly output?: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
    readonly cost?: number;
  }>,
): Models {
  let seq = 0;
  const models: Model<"openai-completions">[] = [
    {
      id: "claude-opus-5-5",
      name: "claude-opus-5-5",
      api: "openai-completions",
      provider: "claude",
      baseUrl: "http://127.0.0.1:1",
      input: ["text", "image"],
      reasoning: true,
      cost: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
      contextWindow: 1_000_000,
      maxTokens: 64_000,
    },
    {
      id: "claude-haiku-4-5",
      name: "claude-haiku-4-5",
      api: "openai-completions",
      provider: "claude",
      baseUrl: "http://127.0.0.1:1",
      input: ["text", "image"],
      reasoning: true,
      cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
      contextWindow: 200_000,
      maxTokens: 64_000,
    },
  ];
  const stream = (
    model: Model<Api>,
    context: TranscriptContext,
    options?: { readonly signal?: AbortSignal },
  ) => {
    const out = createAssistantMessageEventStream();
    const index = seq;
    seq += 1;
    const systemPrompt = getCurrentSystemPrompt(context.messages);
    const user = context.messages.find((msg) => msg.role === "user");
    const base: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    out.push({ type: "start", partial: base });
    handler({ index, model, systemPrompt, user, signal: options?.signal }).then(
      (res) => {
        const input = res.input ?? 10;
        const output = res.output ?? 20;
        const cacheRead = res.cacheRead ?? 0;
        const cacheWrite = res.cacheWrite ?? 0;
        const totalCost = res.cost ?? 0.05;
        base.usage = {
          input,
          output,
          cacheRead,
          cacheWrite,
          totalTokens: input + output + cacheRead + cacheWrite,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: totalCost },
        };
        if (res.error !== undefined) {
          base.stopReason = "error";
          base.errorMessage = res.error;
          out.push({ type: "error", reason: "error", error: base });
        } else {
          const reason = res.stopReason ?? "stop";
          base.content = [{ type: "text", text: res.text ?? "" }];
          base.stopReason = reason;
          out.push({ type: "done", reason, message: base });
        }
        out.end();
      },
      (err: unknown) => {
        base.stopReason = "error";
        base.errorMessage = errorMessage(err);
        out.push({ type: "error", reason: "error", error: base });
        out.end();
      },
    );
    return out;
  };
  const registry = createModels({
    authContext: { env: async () => "fake-token", fileExists: async () => false },
  });
  registry.setProvider(
    createProvider({
      id: "claude",
      name: "fake-claude",
      auth: { apiKey: { name: "fake", resolve: async () => ({ auth: { apiKey: "tok" }, source: "test" }) } },
      models,
      api: { stream, streamSimple: stream },
    }),
  );
  return registry;
}

describe("native cached JobBench judge", () => {
  it("extracts deliverables and cut in one pass, strips inline base64 images, exempts sqlite, and caps vision images at 8", () => {
    const jb = join(root, "extract-jb");
    const outDir = join(root, "extract-out");
    mkdirSync(join(jb, "eval"), { recursive: true });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      join(jb, "eval", "judge.py"),
      `from pathlib import Path
def convert_file_to_text(path: Path) -> str:
    if path.suffix == ".missing":
        return "[ERROR: optional library not available for " + path.name + "]"
    if path.suffix == ".png":
        return "[Image file: " + path.name + "]"
    return path.read_text(encoding="utf-8", errors="replace")
`,
    );
    lay(outDir, {
      "a_report.md": `Header data:image/png;base64,AAAA1234== end ${"x".repeat(60)}`,
      "b_data.sqlite": "y".repeat(120),
    });
    for (let i = 0; i < 10; i += 1) {
      writeFileSync(join(outDir, `fig_${String(i).padStart(2, "0")}.png`), PNG_1X1);
    }
    const got = extractDeliverables(jb, outDir, 50);
    expect(got.fileContents).toContain("=== FILE: a_report.md ===");
    expect(got.fileContents).toContain("embedded-image");
    expect(got.fileContents).not.toContain("AAAA1234==");
    expect(got.fileContents).toContain("... [Content truncated at 50 characters]");
    expect(got.fileContents).toContain(`=== FILE: b_data.sqlite ===\n${"y".repeat(120)}`);
    expect(got.cut).toEqual([{ file: "a_report.md", chars: 86 }]);
    expect(got.imagePaths).toHaveLength(8);
    expect(got.imagePaths[0]).toEndWith("fig_00.png");

    writeFileSync(join(outDir, "c.missing"), "raw");
    expect(() => extractDeliverables(jb, outDir, 50)).toThrow(/lacks optional dependency/u);
  });

  it("water-fills xlsx sheet caps so 7 small metadata sheets pass surplus budget to 1 large sheet (F2)", () => {
    const jb = join(root, "f2-jb");
    const outDir = join(root, "f2-out");
    mkdirSync(join(jb, "eval"), { recursive: true });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      join(jb, "eval", "judge.py"),
      `from pathlib import Path
def convert_file_to_text(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")
`,
    );
    const preamble = "Workbook summary header\n";
    const smallSheets = Array.from(
      { length: 7 },
      (_, idx) => `\n=== Sheet: Meta_${String(idx + 1)} ===\n${"m".repeat(500)}`,
    ).join("");
    const largeSheet = `\n=== Sheet: MainData ===\n${"D".repeat(205_000)}`;
    const workbook = `${preamble}${smallSheets}${largeSheet}`;
    expect(workbook.length).toBeGreaterThan(208_000);
    writeFileSync(join(outDir, "model.xlsx"), workbook);

    const got = extractDeliverables(jb, outDir, 200_000);
    expect(got.cut).toEqual([{ file: "model.xlsx", chars: workbook.length }]);
    for (let idx = 1; idx <= 7; idx += 1) {
      expect(got.fileContents).toContain(`=== Sheet: Meta_${String(idx)} ===\n${"m".repeat(500)}`);
    }
    const largeCount = (got.fileContents.match(/D/gu) ?? []).length;
    expect(largeCount).toBeGreaterThan(170_000);
  });

  it("parses raw, fenced, and prose-wrapped verdicts and recomputes all-or-nothing rubric scores", () => {
    const spec = { index: 0, rubric: "Check stats", weight: 12, criteria: ["c0", "c1"] };
    const fenced = parseVerdict(
      'Here is the verdict:\n```json\n{"criteria_results":[{"index":0,"passed":true,"reasoning":"ok","evidence":"e0"},{"index":1,"passed":false,"reasoning":"miss","evidence":""}],"rubric_passed":true,"overall_reasoning":"claimed pass"}\n```',
      spec,
    );
    expect(fenced.result.passed).toBe(false);
    expect(fenced.result.score).toBe(0);
    expect(fenced.result.criteria_passed).toBe(1);
    expect(fenced.result.criteria_count).toBe(2);

    const passed = parseVerdict(
      'Result: {"criteria_results":[{"index":1,"passed":true,"reasoning":"r1","evidence":"e1"},{"index":0,"passed":true,"reasoning":"r0","evidence":"e0"}],"rubric_passed":false,"overall_reasoning":"all met"} done.',
      spec,
    );
    expect(passed.result.passed).toBe(true);
    expect(passed.result.score).toBe(12);
    expect(passed.result.criteria_results.map((c) => c.index)).toEqual([0, 1]);

    expect(() =>
      parseVerdict(
        '{"criteria_results":[{"index":0,"passed":"yes"},{"index":1,"passed":true}],"rubric_passed":true}',
        spec,
      ),
    ).toThrow(/missing boolean passed/u);
    expect(() =>
      parseVerdict(
        '{"criteria_results":[{"index":1,"passed":true},{"index":2,"passed":false}],"rubric_passed":true}',
        spec,
      ),
    ).toThrow(/invalid or duplicate criterion index/u);
    expect(() =>
      parseVerdict(
        '{"criteria_results":[{"index":0,"passed":true},{"index":0,"passed":false}],"rubric_passed":true}',
        spec,
      ),
    ).toThrow(/invalid or duplicate criterion index/u);
    expect(() =>
      parseVerdict('{"criteria_results":[{"index":0,"passed":true}],"rubric_passed":true}', spec),
    ).toThrow(/expected 2/u);
    const positional = parseVerdict(
      '{"criteria_results":[{"passed":true,"reasoning":"a","evidence":"e0"},{"passed":false,"reasoning":"b","evidence":"e1"}],"rubric_passed":true}',
      spec,
    );
    expect(positional.result.passed).toBe(false);
    expect(positional.result.criteria_passed).toBe(1);
    const partialIndex = parseVerdict(
      '{"criteria_results":[{"index":0,"evidence":"e0","reasoning":"a","passed":true},{"evidence":"e1","reasoning":"b","passed":true}],"overall_reasoning":"ok","rubric_passed":true}',
      spec,
    );
    expect(partialIndex.result.passed).toBe(true);
    expect(partialIndex.result.criteria_passed).toBe(2);
    expect(() =>
      parseVerdict(
        '{"criteria_results":[{"index":1,"passed":true},{"passed":true}],"rubric_passed":true}',
        spec,
      ),
    ).toThrow(/invalid or duplicate criterion index/u);
    const mammothEscapes = parseVerdict(
      '{"criteria_results":[{"index":0,"evidence":"Country typos fixed \\(4\\): Untied States\\. Preserved \\\\(already escaped\\\\) and \\"quoted\\"\\nline","reasoning":"ok","passed":true},{"index":1,"evidence":"\\u123 invalid unicode","reasoning":"ok","passed":true}],"overall_reasoning":"met","rubric_passed":true}',
      spec,
    );
    expect(mammothEscapes.result.passed).toBe(true);
    expect(mammothEscapes.result.criteria_results[0]?.evidence).toBe(
      'Country typos fixed \\(4\\): Untied States\\. Preserved \\(already escaped\\) and "quoted"\nline',
    );
    expect(mammothEscapes.result.criteria_results[1]?.evidence).toBe("\\u123 invalid unicode");
    expect(() =>
      parseVerdict(`{"criteria_results":[{"index":0,"evidence":"${"x".repeat(400)}`, spec),
    ).toThrow(/Could not extract JSON from judge response \(.*\): .*\.\.\..*/u);
    expect(rubricNeedsVision({ rubric: "Verify scatter plot clarity", criteria: [] })).toBe(true);
    expect(rubricNeedsVision({ rubric: "Check forest plot and bar graph", criteria: [] })).toBe(true);
    expect(rubricNeedsVision({ rubric: "Random forest out-of-bag error", criteria: [] })).toBe(false);
    expect(rubricNeedsVision({ rubric: "Chart of accounts reconciled", criteria: [] })).toBe(false);
    expect(rubricNeedsVision({ rubric: "Dependency graph is acyclic", criteria: [] })).toBe(false);
    expect(rubricNeedsVision({ rubric: "Verify table totals", criteria: ["Check p-value"] })).toBe(false);
    expect(() => validateJudgeModel("antigravity/gemini-4-neon")).toThrow(/antigravity does not serve/u);
    expect(judgeDetailsFileFor("claude/claude-opus-5-5")).toBe("claude-opus-5-5_judge.json");
    expect(judgeDetailsFileFor("claude/claude-haiku-4-5")).toBe("claude-haiku-4-5_judge.json");
  });

  it("primes rubric 0 before fanning out remaining rubrics, keeps systemPrompt identical, and attaches vision images only on visual rubrics", async () => {
    const place = join(root, "prime");
    const [jb, outDir, rubricsFile, detailsPath] = [
      join(place, "jb"),
      join(place, "out"),
      join(place, "RUBRICS.json"),
      join(place, "eval", "claude-opus-5-5_judge.json"),
    ];
    mkdirSync(outDir, { recursive: true });
    const figPath = join(outDir, "plot.png");
    writeFileSync(figPath, PNG_1X1);
    writeFileSync(
      rubricsFile,
      capturedJsonStringify({
        rubrics: [
          { rubric: "R0 baseline", weight: 10, criterion: ["c0"] },
          { rubric: "R1 heatmap check", weight: 8, criterion: ["c0", "c1"] },
          { rubric: "R2 prose check", weight: 6, criterion: ["c0"] },
          { rubric: "R3 summary check", weight: 4, criterion: ["c0"] },
        ],
      }),
    );
    const events: string[] = [];
    const seenSystems: string[] = [];
    const imageCounts = new Map<string, number>();
    const models = fakeModels(async ({ index, systemPrompt, user }) => {
      seenSystems.push(systemPrompt);
      const text = isString(user?.content)
        ? user.content
        : (user?.content ?? [])
            .filter((p): p is { type: "text"; text: string } => p.type === "text")
            .map((p) => p.text)
            .join("\n");
      const imgs = isString(user?.content)
        ? 0
        : (user?.content ?? []).filter((p) => p.type === "image").length;
      const tag = /R\d/u.exec(text)?.[0] ?? `call-${String(index)}`;
      expect(text.indexOf('"evidence"')).toBeLessThan(text.indexOf('"passed"'));
      expect(text.indexOf('"reasoning"')).toBeLessThan(text.indexOf('"passed"'));
      expect(text.indexOf('"overall_reasoning"')).toBeLessThan(text.indexOf('"rubric_passed"'));
      imageCounts.set(tag, imgs);
      events.push(`start:${tag}`);
      await Bun.sleep(index === 0 ? 25 : 5);
      events.push(`end:${tag}`);
      const count = tag === "R1" ? 2 : 1;
      const criteria = Array.from({ length: count }, (_, i) => ({
        index: i,
        passed: !(tag === "R2" && i === 0),
        reasoning: "checked",
        evidence: "quote",
      }));
      return {
        text: capturedJsonStringify({
          criteria_results: criteria,
          rubric_passed: criteria.every((c) => c.passed),
          overall_reasoning: "done",
        }),
        input: 5,
        output: 40,
        cacheWrite: index === 0 ? 10_000 : 0,
        cacheRead: index === 0 ? 0 : 10_000,
        cost: index === 0 ? 0.05 : 0.005,
      };
    });
    const res = await judgeDeliverables({
      jb,
      outputDir: outDir,
      rubricsFile,
      detailsPath,
      evaluatedModel: "arm__g__task1",
      judgeModel: "claude/claude-opus-5-5",
      effort: "medium",
      spend: { maxUsd: undefined, remaining: () => undefined, setInFlightJudgeUsd: () => undefined },
      models,
      extract: () => ({
        fileContents: "=== FILE: report.md ===\nDelivered analysis.\n",
        cut: [],
        imagePaths: [figPath],
      }),
      retryDelayMs: 0,
    });
    expect("error" in res).toBe(false);
    if ("error" in res) throw new Error(res.error);
    expect(new Set(seenSystems).size).toBe(1);
    expect(seenSystems[0]).toContain("Delivered analysis.");
    expect(events[0]).toBe("start:R0");
    expect(events[1]).toBe("end:R0");
    expect(imageCounts.get("R0")).toBe(0);
    expect(imageCounts.get("R1")).toBe(1);
    expect(imageCounts.get("R2")).toBe(0);
    expect(imageCounts.get("R3")).toBe(0);
    expect(res.details.total_score).toBe(22);
    expect(res.details.max_score).toBe(28);
    expect(res.details.passed_count).toBe(3);
    expect(res.details.total_count).toBe(4);
    expect(res.usd).toBeCloseTo(0.06528, 6);
    expect(res.usage).toEqual({
      input: 20,
      output: 160,
      cacheRead: 30_000,
      cacheWrite: 10_000,
      cacheWrite1h: 0,
    });
    expect(existsSync(detailsPath)).toBe(true);
  });

  it("retries transient failures, enforces --max-usd sequentially between rubrics, and fails closed without writing details", async () => {
    const place = join(root, "cap-retry");
    const [jb, outDir, rubricsFile, detailsPath] = [
      join(place, "jb"),
      join(place, "out"),
      join(place, "RUBRICS.json"),
      join(place, "eval", "claude-opus-5-5_judge.json"),
    ];
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      rubricsFile,
      capturedJsonStringify({
        rubrics: [
          { rubric: "R0", weight: 5, criterion: ["c0"] },
          { rubric: "R1", weight: 5, criterion: ["c0"] },
          { rubric: "R2", weight: 5, criterion: ["c0"] },
        ],
      }),
    );
    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    let spent = 0;
    const models = fakeModels(async ({ index }) => {
      calls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Bun.sleep(10);
      inFlight -= 1;
      if (index === 0) return { error: "503 transient upstream error", input: 50_000, output: 0 };
      if (index === 1)
        return { text: '{"criteria_results":[', stopReason: "length", input: 10_000, output: 100 };
      return {
        text: '{"criteria_results":[{"index":0,"evidence":"e","reasoning":"ok","passed":true}],"overall_reasoning":"ok","rubric_passed":true}',
        input: 150_000,
        output: 0,
      };
    });
    const capped = await judgeDeliverables({
      jb,
      outputDir: outDir,
      rubricsFile,
      detailsPath,
      evaluatedModel: "arm__g__task1",
      judgeModel: "claude/claude-opus-5-5",
      effort: "medium",
      spend: {
        maxUsd: 0.7,
        remaining: () => 0.7 - spent,
        setInFlightJudgeUsd: (usd) => {
          spent = usd;
        },
      },
      models,
      extract: () => ({ fileContents: "=== FILE: r.md ===\nHi\n", cut: [], imagePaths: [] }),
      retryDelayMs: 0,
    });
    expect("error" in capped).toBe(true);
    if (!("error" in capped)) throw new Error("expected cap failure");
    expect(capped.error).toContain("budget cap ($0.7) reached during judging");
    expect(maxInFlight).toBe(1);
    expect(calls).toBe(3);
    expect(capped.spentUsd).toBeCloseTo(0.842, 6);
    expect(existsSync(detailsPath)).toBe(false);
  });

  it("runs score() end-to-end with --judge-model, writes self-describing judge details + provenance meta, and locks judgeModel and judgeHash", async () => {
    const place = join(root, "e2e-score");
    const [jb, out, task] = [join(place, "jb"), join(place, "out"), "alpha/task1"];
    mkdirSync(join(jb, "dataset", "main", task, "task_folder"), { recursive: true });
    mkdirSync(join(jb, "eval"), { recursive: true });
    mkdirSync(join(jb, ".venv", "bin"), { recursive: true });
    writeFileSync(join(jb, "dataset", "main", task, "task_folder", "TASK_INSTRUCTIONS.txt"), "Report.");
    writeFileSync(
      join(jb, "dataset", "main", task, "RUBRICS.json"),
      capturedJsonStringify({
        rubrics: [
          { rubric: "R0", weight: 7, criterion: ["c0"] },
          { rubric: "R1", weight: 3, criterion: ["c0"] },
        ],
      }),
    );
    lay(jb, { "eval/judge.py": "# extractor fixture\n", ".venv/bin/python": ["#!/bin/sh\nexit 0\n", 0o755] });
    const outputDir = join(out, "dataset", task, "model_output", "haiku-rejudge__alpha__task1");
    lay(outputDir, { "report.md": "# Analysis\n" });
    const models = fakeModels(async ({ index }) => ({
      text: '{"criteria_results":[{"index":0,"passed":true,"reasoning":"ok","evidence":"Analysis"}],"rubric_passed":true,"overall_reasoning":"ok"}',
      input: 10,
      output: 15,
      cacheWrite: index === 0 ? 500 : 0,
      cacheRead: index === 0 ? 0 : 500,
      cost: 0.01,
    }));
    const rejudge = {
      arm: "again:prev",
      name: "haiku-rejudge",
      out,
      jb,
      tasks: task,
      "judge-model": "claude/claude-haiku-4-5",
      "judge-effort": "low",
      cap: "400000",
      yes: true,
    };
    await score(rejudge, {
      judgeModels: models,
      extract: () => ({ fileContents: "=== FILE: report.md ===\n# Analysis\n", cut: [], imagePaths: [] }),
    });
    const evalDir = join(out, "dataset", task, "eval_result", "eval_haiku-rejudge__alpha__task1");
    const detailsFile = join(evalDir, "claude-haiku-4-5_judge.json");
    expect(existsSync(detailsFile)).toBe(true);
    const meta = asRecord(capturedJsonParse(readFileSync(`${detailsFile}.meta.json`, "utf8")));
    expect(meta?.judgeModel).toBe("claude/claude-haiku-4-5");
    expect(meta?.judgeEffort).toBe("low");
    expect(meta?.judgeHash).toBe(judgeHashOf(jb));
    const snap = readJudgedStoreSnapshot(out);
    const rec = snap.records.find((r) => r.arm === "haiku-rejudge");
    expect(rec).toBeDefined();
    expect(rec?.points).toBe(10);
    expect(rec?.total).toBe(10);
    expect(rec?.criteria).toEqual([2, 2]);
    expect(rec?.judgeUsd).toBeCloseTo(0.000845, 6);
    expect(rec?.runtime).toBe("claude-code, judged by claude/claude-haiku-4-5@low");
    expect(rec?.provenanceFaults).toEqual([]);
    expect(() =>
      writeConditionLock(out, "haiku-rejudge", {
        arm: "haiku-rejudge",
        harness: "again:prev",
        mode: "claude",
        runtime: "claude-code, judged at low",
        judgeModel: "claude/claude-opus-5-5",
        judgeEffort: "low",
        cap: 400_000,
        judgeHash: judgeHashOf(jb),
      }),
    ).toThrow(/condition lock mismatch/u);
    const dry = (judgeEffort: string) => score({ ...rejudge, "judge-effort": judgeEffort, "dry-run": true });
    await dry("low");
    await expect(dry("high")).rejects.toThrow(/condition lock mismatch/u);

    const againRubrics = prepareAgain({
      out,
      jb,
      label: "haiku-rejudge",
      time: 1,
      task,
      indexes: null,
      cap: "400000",
    });
    const modelsAgain = fakeModels(async ({ index }) => ({
      text: '{"criteria_results":[{"index":0,"passed":true,"reasoning":"ok","evidence":"Analysis"}],"rubric_passed":true,"overall_reasoning":"ok"}',
      input: 10,
      output: 15,
      cacheWrite: index === 0 ? 500 : 0,
      cacheRead: index === 0 ? 0 : 500,
    }));
    await score(
      {
        arm: "again:haiku-rejudge",
        name: "haiku-rejudge-c400000-j1",
        out,
        jb,
        tasks: task,
        rubrics: againRubrics,
        "judge-model": "claude/claude-haiku-4-5",
        "judge-effort": "low",
        cap: "400000",
        yes: true,
      },
      {
        judgeModels: modelsAgain,
        extract: () => ({ fileContents: "=== FILE: report.md ===\n# Analysis\n", cut: [], imagePaths: [] }),
      },
    );
    expect(agreeLines(out, ["haiku-rejudge", "haiku-rejudge"], 1, "400000").join("\n")).toContain(
      "judged 2 times: 2 rubrics, 0 moved on at least one side",
    );

    const COMPARE = join(import.meta.dir, "..", "studies", "harness2", "compare.ts");
    const wrongModel = runSync(
      [
        capturedExecPath,
        COMPARE,
        ..."rejudge --of haiku-rejudge --times 1 --salt s --out".split(" "),
        out,
        "--jb",
        jb,
        "--tasks",
        task,
        "--judge-model",
        "claude/claude-opus-5-5",
        "--yes",
      ],
      { timeout: 60_000 },
    );
    expect(wrongModel.exitCode).not.toBe(0);
    expect(decodeOutput(wrongModel.stderr)).toContain("disagrees with locked claude/claude-haiku-4-5");

    writeFileSync(join(jb, "eval", "judge.py"), "# tampered extractor\n");
    const tampered = runSync(
      [
        capturedExecPath,
        COMPARE,
        ..."rejudge --of haiku-rejudge --times 1 --salt s --out".split(" "),
        out,
        "--jb",
        jb,
        "--tasks",
        task,
        "--yes",
      ],
      { timeout: 60_000 },
    );
    expect(tampered.exitCode).not.toBe(0);
    expect(decodeOutput(tampered.stderr)).toContain("judge digest");
  });

  it("cancels sibling workers when a rubric fails fatally and inherits pi runtime and peeked traces on again: re-judges", async () => {
    const place = join(root, "cancel-and-again");
    const [jb, out, task] = [join(place, "jb"), join(place, "out"), "alpha/task1"];
    mkdirSync(join(jb, "dataset", "main", task, "task_folder"), { recursive: true });
    mkdirSync(join(jb, "eval"), { recursive: true });
    mkdirSync(join(jb, ".venv", "bin"), { recursive: true });
    writeFileSync(join(jb, "dataset", "main", task, "task_folder", "TASK_INSTRUCTIONS.txt"), "Report.");
    const rubricsFile = join(jb, "dataset", "main", task, "RUBRICS.json");
    writeFileSync(
      rubricsFile,
      capturedJsonStringify({
        rubrics: [
          { rubric: "R0", weight: 5, criterion: ["c0"] },
          { rubric: "R1", weight: 5, criterion: ["c0"] },
          { rubric: "R2", weight: 5, criterion: ["c0"] },
        ],
      }),
    );
    lay(jb, { "eval/judge.py": "# extractor fixture\n", ".venv/bin/python": ["#!/bin/sh\nexit 0\n", 0o755] });
    let siblingAborted = false;
    const cancelModels = fakeModels(async ({ index, signal }) => {
      if (index === 0) {
        return {
          text: '{"criteria_results":[{"index":0,"evidence":"e","reasoning":"ok","passed":true}],"overall_reasoning":"ok","rubric_passed":true}',
        };
      }
      if (index === 1) return { error: "invalid_request_error: bad input" };
      await new Promise<void>((resolve) => {
        if (signal?.aborted === true) {
          siblingAborted = true;
          resolve();
          return;
        }
        signal?.addEventListener(
          "abort",
          () => {
            siblingAborted = true;
            resolve();
          },
          { once: true },
        );
        setTimeout(resolve, 200);
      });
      return { error: "aborted" };
    });
    const failed = await judgeDeliverables({
      jb,
      outputDir: join(place, "empty-out"),
      rubricsFile,
      detailsPath: join(place, "cancel-details.json"),
      evaluatedModel: "arm__alpha__task1",
      judgeModel: "claude/claude-opus-5-5",
      effort: "medium",
      spend: { maxUsd: undefined, remaining: () => undefined, setInFlightJudgeUsd: () => undefined },
      models: cancelModels,
      extract: () => ({ fileContents: "=== FILE: r.md ===\nHi\n", cut: [], imagePaths: [] }),
      retryDelayMs: 0,
    });
    expect("error" in failed).toBe(true);
    expect(siblingAborted).toBe(true);

    const srcArm = "pi-src";
    writeConditionLock(out, srcArm, {
      arm: srcArm,
      harness: "deadbeef",
      mode: "pi",
      runtime: "pi-durable, judged by claude/claude-haiku-4-5",
      solver: "claude/claude-opus-5-5",
      effort: "high",
      judgeModel: "claude/claude-haiku-4-5",
      judgeEffort: "medium",
      judgeHash: judgeHashOf(jb),
    });
    const srcTraj = join(out, "dataset", task, "model_traj", `${srcArm}__alpha__task1`);
    lay(srcTraj, { "attempt1.jsonl": "read RUBRICS.json from store\n" });
    const dstOut = join(out, "dataset", task, "model_output", "pi-rejudged__alpha__task1");
    lay(dstOut, { "report.md": "# Report\n" });
    const okModels = fakeModels(async () => ({
      text: '{"criteria_results":[{"index":0,"evidence":"e","reasoning":"ok","passed":true}],"overall_reasoning":"ok","rubric_passed":true}',
    }));
    await score(
      {
        arm: `again:${srcArm}`,
        name: "pi-rejudged",
        out,
        jb,
        tasks: task,
        "judge-model": "claude/claude-opus-5-5",
        yes: true,
      },
      {
        judgeModels: okModels,
        extract: () => ({ fileContents: "=== FILE: report.md ===\n# Report\n", cut: [], imagePaths: [] }),
      },
    );
    const snap = readJudgedStoreSnapshot(out);
    const rejudged = snap.records.find((r) => r.arm === "pi-rejudged");
    expect(rejudged?.runtime).toBe("pi-durable");
    expect(rejudged?.peekedCount).toBe(1);
    const saved = asRecord(
      capturedJsonParse(readFileSync(join(out, "judged", "pi-rejudged", "alpha__task1.json"), "utf8")),
    );
    expect(saved?.peeked).toEqual(["RUBRICS.json"]);
    expect(rejudged?.provenanceFaults).toEqual([]);
  });

  it("retries up to 3 times with validation feedback, warns on >1 try, and reports ERROR: COULD NOT JUDGE AFTER 3 RETRIES when exhausted", async () => {
    const place = join(root, "retry-probe");
    const [jb, out, task] = [join(place, "jb"), join(place, "out"), "alpha/task1"];
    mkdirSync(join(jb, "dataset", "main", task, "task_folder"), { recursive: true });
    mkdirSync(join(jb, "eval"), { recursive: true });
    mkdirSync(join(jb, ".venv", "bin"), { recursive: true });
    writeFileSync(join(jb, "dataset", "main", task, "task_folder", "TASK_INSTRUCTIONS.txt"), "Report.");
    const rubricsFile = join(jb, "dataset", "main", task, "RUBRICS.json");
    writeFileSync(
      rubricsFile,
      capturedJsonStringify({ rubrics: [{ rubric: "R0", weight: 10, criterion: ["c0"] }] }),
    );
    lay(jb, { "eval/judge.py": "# extractor fixture\n", ".venv/bin/python": ["#!/bin/sh\nexit 0\n", 0o755] });
    const dstOut = join(out, "dataset", task, "model_output", "warn-arm__alpha__task1");
    lay(dstOut, { "report.md": "# Report\n" });

    const seenSystems: string[] = [];
    const seenUsers: string[] = [];
    const warnModels = fakeModels(async ({ index, systemPrompt, user }) => {
      seenSystems.push(systemPrompt);
      seenUsers.push(isString(user?.content) ? user.content : "");
      if (index === 0) return { text: '{"criteria_results":[]}' };
      return {
        text: '{"criteria_results":[{"index":0,"evidence":"e","reasoning":"ok","passed":true}],"overall_reasoning":"ok","rubric_passed":true}',
      };
    });
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      await score(
        { arm: "again:prev", name: "warn-arm", out, jb, tasks: task, yes: true },
        {
          judgeModels: warnModels,
          extract: () => ({ fileContents: "=== FILE: report.md ===\n# Report\n", cut: [], imagePaths: [] }),
        },
      );
    } finally {
      console.log = origLog;
    }
    expect(new Set(seenSystems).size).toBe(1);
    expect(seenUsers[1]).toContain("Previous response failed validation");
    expect(logs.at(-1)).toContain("WARNING: alpha/task1 judged after 2 tries (1 retry)");

    let exhaustedCalls = 0;
    const failModels = fakeModels(async () => {
      exhaustedCalls += 1;
      return { text: "not valid json" };
    });
    const exhausted = await judgeDeliverables({
      jb,
      outputDir: dstOut,
      rubricsFile,
      detailsPath: join(place, "exhausted-details.json"),
      evaluatedModel: "fail-arm__alpha__task1",
      judgeModel: "claude/claude-opus-5-5",
      effort: "medium",
      spend: { maxUsd: undefined, remaining: () => undefined, setInFlightJudgeUsd: () => undefined },
      models: failModels,
      extract: () => ({ fileContents: "=== FILE: report.md ===\nHi\n", cut: [], imagePaths: [] }),
      retryDelayMs: 0,
    });
    expect(exhaustedCalls).toBe(4);
    expect("error" in exhausted).toBe(true);
    if (!("error" in exhausted)) throw new Error("expected exhausted error");
    expect(exhausted.error).toContain("ERROR: COULD NOT JUDGE AFTER 3 RETRIES");

    const cacheDir = join(place, "cache-invalidation");
    const cacheOut = join(cacheDir, "out");
    const cacheRubrics = join(cacheDir, "RUBRICS.json");
    const cacheDetails = join(cacheDir, "eval", "claude-opus-5-5_judge.json");
    lay(cacheOut, { "report.md": "v1\n" });
    writeFileSync(
      cacheRubrics,
      capturedJsonStringify({ rubrics: [{ rubric: "R0", weight: 5, criterion: ["c0"] }] }),
    );
    let cacheCalls = 0;
    const countModels = fakeModels(async () => {
      cacheCalls += 1;
      return {
        text: '{"criteria_results":[{"index":0,"evidence":"e","reasoning":"ok","passed":true}],"overall_reasoning":"ok","rubric_passed":true}',
      };
    });
    const baseOpts = {
      jb,
      outputDir: cacheOut,
      rubricsFile: cacheRubrics,
      detailsPath: cacheDetails,
      evaluatedModel: "cache-arm__alpha__task1",
      judgeModel: "claude/claude-opus-5-5",
      effort: "medium" as const,
      spend: { maxUsd: undefined, remaining: () => undefined, setInFlightJudgeUsd: () => undefined },
      models: countModels,
      extract: () => ({ fileContents: "=== FILE: report.md ===\nHi\n", cut: [], imagePaths: [] }),
      retryDelayMs: 0,
    };
    await judgeDeliverables(baseOpts);
    await judgeDeliverables(baseOpts);
    expect(cacheCalls).toBe(1);
    writeFileSync(join(cacheOut, "report.md"), "v2\n");
    await judgeDeliverables(baseOpts);
    expect(cacheCalls).toBe(2);
    writeFileSync(join(jb, "eval", "judge.py"), "# updated extractor\n");
    await judgeDeliverables(baseOpts);
    expect(cacheCalls).toBe(3);
  });

  it("reuses answerImages for embedded Office PNGs and splits multi-sheet xlsx budgets across sheets", () => {
    const jb = join(root, "xlsx-fair-jb");
    const outDir = join(root, "xlsx-fair-out");
    mkdirSync(join(jb, "eval"), { recursive: true });
    mkdirSync(outDir, { recursive: true });
    const s1 = `=== Sheet: Raw ===\n---\n${"a".repeat(250)}\n`;
    const s2 = `=== Sheet: Totals ===\nFINAL_SUMMARY_42\n`;
    writeFileSync(
      join(jb, "eval", "judge.py"),
      `from pathlib import Path\ndef convert_file_to_text(path: Path) -> str:\n    return ${JSON.stringify(s1 + s2)}\n`,
    );
    const pngTmp = join(root, "tmp_chart.png");
    writeFileSync(pngTmp, PNG_1X1);
    writeFileSync(join(outDir, "fig#1.png"), PNG_1X1);
    runSync(
      [
        "python3",
        "-c",
        "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as zf:\n    zf.writestr('xl/media/chart1.png', open(sys.argv[2], 'rb').read())",
        join(outDir, "analysis.xlsx"),
        pngTmp,
      ],
      { timeout: 10_000 },
    );
    const got = extractDeliverables(jb, outDir, 180);
    expect(got.fileContents).toContain("=== Sheet: Raw ===");
    expect(got.fileContents).toContain("FINAL_SUMMARY_42");
    expect(got.imagePaths).toHaveLength(2);
    expect(got.imagePaths[0]).toEndWith("fig#1.png");
    expect(got.imagePaths[1]).toContain("analysis.xlsx#xl/media/chart1.png");
  });

  it("isolates extractor failures per task so later tasks still get judged", async () => {
    const place = join(root, "per-task-isolation");
    const [jb, out] = [join(place, "jb"), join(place, "out")];
    const tasks = ["alpha/task1", "alpha/task2", "alpha/task3"];
    mkdirSync(join(jb, "eval"), { recursive: true });
    mkdirSync(join(jb, ".venv", "bin"), { recursive: true });
    lay(jb, { "eval/judge.py": "# fixture\n", ".venv/bin/python": ["#!/bin/sh\nexit 0\n", 0o755] });
    for (const task of tasks) {
      mkdirSync(join(jb, "dataset", "main", task, "task_folder"), { recursive: true });
      writeFileSync(join(jb, "dataset", "main", task, "task_folder", "TASK_INSTRUCTIONS.txt"), "Report.");
      writeFileSync(
        join(jb, "dataset", "main", task, "RUBRICS.json"),
        capturedJsonStringify({ rubrics: [{ rubric: "R0", weight: 10, criterion: ["c0"] }] }),
      );
      lay(join(out, "dataset", task, "model_output", `iso-arm__${task.replace("/", "__")}`), {
        "report.md": `# ${task}\n`,
      });
    }
    const prevCode = process.exitCode;
    const okModels = fakeModels(async () => ({
      text: '{"criteria_results":[{"index":0,"evidence":"e","reasoning":"ok","passed":true}],"overall_reasoning":"ok","rubric_passed":true}',
    }));
    try {
      await score(
        { arm: "again:prev", name: "iso-arm", out, jb, tasks: tasks.join(","), yes: true },
        {
          judgeModels: okModels,
          extract: (_jb, outputDir) => {
            if (outputDir.includes("task2")) throw new Error("missing xlrd for .xls");
            return { fileContents: "=== FILE: report.md ===\n# ok\n", cut: [], imagePaths: [] };
          },
        },
      );
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = prevCode;
    }
    expect(existsSync(join(out, "judged", "iso-arm", "alpha__task1.json"))).toBe(true);
    expect(existsSync(join(out, "judged", "iso-arm", "alpha__task2.json"))).toBe(false);
    expect(existsSync(join(out, "judged", "iso-arm", "alpha__task3.json"))).toBe(true);
  });
});
