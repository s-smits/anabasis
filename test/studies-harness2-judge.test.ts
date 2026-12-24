import { afterAll, describe, expect, it, spyOn } from "bun:test";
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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "../src/meta/json-runtime.ts";
import { asRecord, isString } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, errorMessage } from "../src/meta/process.ts";
import { basename, join } from "../src/meta/path.ts";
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
import { jobBench, rubricOf } from "./helpers/job-bench.ts";
import { lay } from "./helpers/lay.ts";
import { containing } from "./helpers/matchers.ts";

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
  }>,
): Models {
  let seq = 0;
  const models = (
    [
      ["claude-opus-5-5", { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 }, 1_000_000],
      ["claude-haiku-4-5", { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }, 200_000],
    ] as const
  ).map(([id, cost, contextWindow]): Model<"openai-completions"> => ({
    id,
    name: id,
    api: "openai-completions",
    provider: "claude",
    baseUrl: "http://127.0.0.1:1",
    input: ["text", "image"],
    reasoning: true,
    cost,
    contextWindow,
    maxTokens: 64_000,
  }));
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
        const { input = 10, output = 20, cacheRead = 0, cacheWrite = 0 } = res;
        const totalTokens = input + output + cacheRead + cacheWrite;
        base.usage = { ...base.usage, input, output, cacheRead, cacheWrite, totalTokens };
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

const PASS =
  '{"criteria_results":[{"index":0,"evidence":"e","reasoning":"ok","passed":true}],"overall_reasoning":"ok","rubric_passed":true}';
const HAIKU = "claude/claude-haiku-4-5";
const TASK = "alpha/task1";
const extract = () => ({ fileContents: "=== FILE: r.md ===\nHi\n", cut: [], imagePaths: [] });

type Judging = Parameters<typeof judgeDeliverables>[0];
const judging = async (
  place: string,
  rubrics: readonly ReturnType<typeof rubricOf>[],
  more: Partial<Judging> & Pick<Judging, "models">,
) => {
  lay(place, { "RUBRICS.json": capturedJsonStringify({ rubrics }) });
  return await judgeDeliverables({
    jb: join(place, "jb"),
    outputDir: join(place, "out"),
    rubricsFile: join(place, "RUBRICS.json"),
    detailsPath: join(place, "eval/claude-opus-5-5_judge.json"),
    evaluatedModel: "arm__alpha__task1",
    judgeModel: "claude/claude-opus-5-5",
    effort: "medium",
    spend: { maxUsd: undefined, remaining: () => undefined, setInFlightJudgeUsd: () => undefined },
    extract,
    retryDelayMs: 0,
    ...more,
  });
};
const readsAs = (body: string) =>
  `from pathlib import Path\ndef convert_file_to_text(path: Path) -> str:\n${body}`;

describe("what the judge is shown of a delivery", () => {
  it("cuts a long text and records it, drops inline images, spares a database, and shows at most eight pictures", () => {
    const jb = join(root, "extract-jb");
    const out = join(root, "extract-out");
    lay(jb, {
      "eval/judge.py": readsAs(`    if path.suffix == ".missing":
        return "[ERROR: optional library not available for " + path.name + "]"
    if path.suffix == ".png":
        return "[Image file: " + path.name + "]"
    return path.read_text(encoding="utf-8", errors="replace")
`),
    });
    lay(out, {
      "a_report.md": `Header data:image/png;base64,AAAA1234== end ${"x".repeat(60)}`,
      "b_data.sqlite": "y".repeat(120),
    });
    for (let i = 0; i < 10; i += 1) writeFileSync(join(out, `fig_0${String(i)}.png`), PNG_1X1);
    const got = extractDeliverables(jb, out, 50);
    for (const shown of [
      "=== FILE: a_report.md ===",
      "embedded-image",
      "... [Content truncated at 50 characters]",
      `=== FILE: b_data.sqlite ===\n${"y".repeat(120)}`,
    ])
      expect(got.fileContents).toContain(shown);
    expect(got.fileContents).not.toContain("AAAA1234==");
    expect(got.cut).toEqual([{ file: "a_report.md", chars: 86 }]);
    expect(got.imagePaths.map((path) => basename(path))).toEqual(
      Array.from({ length: 8 }, (_, i) => `fig_0${String(i)}.png`),
    );
    lay(out, { "c.missing": "raw" });
    expect(() => extractDeliverables(jb, out, 50)).toThrow(/lacks optional dependency/u);
  });

  it("shares a workbook's room so small sheets stay whole and pass theirs to the large one, and shows its pictures", () => {
    const jb = join(root, "sheets-jb");
    const out = join(root, "sheets-out");
    const small = (nth: number) => `\n=== Sheet: Meta_${String(nth)} ===\n${"m".repeat(500)}`;
    const sheets = [1, 2, 3, 4, 5, 6, 7].map(small);
    const workbook = `Workbook summary header\n${sheets.join("")}\n=== Sheet: MainData ===\n${"D".repeat(205_000)}\n=== Sheet: Totals ===\nFINAL_SUMMARY_42\n`;
    lay(jb, {
      "eval/judge.py": readsAs('    return (Path(__file__).parent / "book.txt").read_text()\n'),
      "eval/book.txt": workbook,
    });
    lay(out, { ".": null });
    const figure = join(out, "fig#1.png");
    writeFileSync(figure, PNG_1X1);
    const zip =
      "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as zf:\n    zf.writestr('xl/media/chart1.png', open(sys.argv[2], 'rb').read())";
    runSync(["python3", "-c", zip, join(out, "analysis.xlsx"), figure], { timeout: 10_000 });
    const got = extractDeliverables(jb, out, 200_000);
    expect(got.cut).toContainEqual({ file: "analysis.xlsx", chars: workbook.length });
    for (const sheet of [...sheets, "FINAL_SUMMARY_42"]) expect(got.fileContents).toContain(sheet);
    const [, book = ""] = got.fileContents.split("=== FILE: analysis.xlsx ===");
    expect(book.match(/D/gu)?.length ?? 0).toBeGreaterThan(170_000);
    expect(got.imagePaths).toHaveLength(2);
    expect(got.imagePaths[0]).toEndWith("fig#1.png");
    expect(got.imagePaths[1]).toContain("analysis.xlsx#xl/media/chart1.png");
  });
});

describe("a verdict read from the judge's answer", () => {
  const spec = { index: 0, rubric: "Check stats", weight: 12, criteria: ["c0", "c1"] };
  const answer = (criteria: string, more = '"rubric_passed":true') =>
    `{"criteria_results":[${criteria}],${more}}`;

  it.each([
    [
      "fenced, one criterion missed though it claims a pass",
      `Here is the verdict:\n\`\`\`json\n${answer('{"index":0,"passed":true},{"index":1,"passed":false}')}\n\`\`\``,
      1,
    ],
    [
      "inside prose, out of order, claiming a miss",
      `Result: ${answer('{"index":1,"passed":true},{"index":0,"passed":true}', '"rubric_passed":false')} done.`,
      2,
    ],
    ["by place alone", answer('{"passed":true},{"passed":false}'), 1],
    ["with one index left out", answer('{"index":0,"passed":true},{"passed":true}'), 2],
  ])("scores all or nothing from the criteria: %s", (_what, text, met) => {
    const { result } = parseVerdict(text, spec);
    expect(result).toMatchObject({
      passed: met === 2,
      score: met === 2 ? 12 : 0,
      criteria_passed: met,
      criteria_count: 2,
    });
    expect(result.criteria_results.map(({ index }) => index)).toEqual([0, 1]);
  });

  it.each([
    ['{"index":0,"passed":"yes"},{"index":1,"passed":true}', /missing boolean passed/u],
    ['{"index":1,"passed":true},{"index":2,"passed":false}', /invalid or duplicate criterion index/u],
    ['{"index":0,"passed":true},{"index":0,"passed":false}', /invalid or duplicate criterion index/u],
    ['{"index":1,"passed":true},{"passed":true}', /invalid or duplicate criterion index/u],
    ['{"index":0,"passed":true}', /expected 2/u],
  ])("refuses %s", (criteria, why) => {
    expect(() => parseVerdict(answer(criteria), spec)).toThrow(why);
  });

  it("repairs a bad escape inside a quote, and names an answer without a verdict by its start", () => {
    const escaped = parseVerdict(
      answer(
        '{"index":0,"evidence":"Country typos fixed \\(4\\): Untied States\\. Preserved \\\\(already escaped\\\\) and \\"quoted\\"\\nline","passed":true},{"index":1,"evidence":"\\u123 invalid unicode","passed":true}',
      ),
      spec,
    ).result;
    expect(escaped.passed).toBe(true);
    expect(escaped.criteria_results.map(({ evidence }) => evidence)).toEqual([
      'Country typos fixed \\(4\\): Untied States\\. Preserved \\(already escaped\\) and "quoted"\nline',
      "\\u123 invalid unicode",
    ]);
    expect(() =>
      parseVerdict(`{"criteria_results":[{"index":0,"evidence":"${"x".repeat(400)}`, spec),
    ).toThrow(/Could not extract JSON from judge response \(.*\): .*\.\.\..*/u);
  });

  it("sends pictures only for a rubric about one, and takes only a judge whose provider serves it", () => {
    for (const [rubric, criteria, visual] of [
      ["Verify scatter plot clarity", [], true],
      ["Check forest plot and bar graph", [], true],
      ["Random forest out-of-bag error", [], false],
      ["Chart of accounts reconciled", [], false],
      ["Dependency graph is acyclic", [], false],
      ["Verify table totals", ["Check p-value"], false],
    ] as const)
      expect([rubric, rubricNeedsVision({ rubric, criteria: [...criteria] })]).toEqual([rubric, visual]);
    expect(() => validateJudgeModel("antigravity/gemini-4-neon")).toThrow(/antigravity does not serve/u);
    expect(["claude/claude-opus-5-5", HAIKU].map(judgeDetailsFileFor)).toEqual([
      "claude-opus-5-5_judge.json",
      "claude-haiku-4-5_judge.json",
    ]);
  });
});

describe("judging a delivery rubric by rubric", () => {
  it("finishes the first rubric before the rest, under one system prompt, with pictures only on the visual one", async () => {
    const place = join(root, "prime");
    const figure = join(place, "out/plot.png");
    lay(join(place, "out"), { ".": null });
    writeFileSync(figure, PNG_1X1);
    const events: string[] = [];
    const systems = new Set<string>();
    const images = new Map<string, number>();
    const models = fakeModels(async ({ index, systemPrompt, user }) => {
      systems.add(systemPrompt);
      const parts = isString(user?.content) ? [] : (user?.content ?? []);
      const text = isString(user?.content)
        ? user.content
        : parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      const tag = /R\d/u.exec(text)?.[0] ?? `call-${String(index)}`;
      for (const [before, after] of [
        ['"evidence"', '"passed"'],
        ['"reasoning"', '"passed"'],
        ['"overall_reasoning"', '"rubric_passed"'],
      ] as const)
        expect(text.indexOf(before)).toBeLessThan(text.indexOf(after));
      images.set(tag, parts.filter((part) => part.type === "image").length);
      events.push(`start:${tag}`);
      await Bun.sleep(index === 0 ? 25 : 5);
      events.push(`end:${tag}`);
      const met = Array.from({ length: tag === "R1" ? 2 : 1 }, (_, i) => ({
        index: i,
        passed: tag !== "R2",
      }));
      const cached = index === 0 ? { cacheWrite: 10_000 } : { cacheRead: 10_000 };
      return { text: JSON.stringify({ criteria_results: met }), input: 5, output: 40, ...cached };
    });
    const res = await judging(
      place,
      [
        rubricOf("R0 baseline", 10),
        rubricOf("R1 heatmap check", 8, ["c0", "c1"]),
        rubricOf("R2 prose check", 6),
        rubricOf("R3 summary check", 4),
      ],
      { models, extract: () => ({ ...extract(), imagePaths: [figure] }) },
    );
    if ("error" in res) throw new Error(res.error);
    expect([...systems]).toEqual([containing("=== FILE: r.md ===\nHi\n")]);
    expect(events.slice(0, 2)).toEqual(["start:R0", "end:R0"]);
    expect(Object.fromEntries(images)).toEqual({ R0: 0, R1: 1, R2: 0, R3: 0 });
    expect(res.details).toMatchObject({ total_score: 22, max_score: 28, passed_count: 3, total_count: 4 });
    expect(res.usd).toBeCloseTo(0.06528, 6);
    expect(res.usage).toEqual({
      input: 20,
      output: 160,
      cacheRead: 30_000,
      cacheWrite: 10_000,
      cacheWrite1h: 0,
    });
    expect(existsSync(join(place, "eval/claude-opus-5-5_judge.json"))).toBe(true);
  });

  it("retries a passing failure, judges one rubric at a time under a cap, and writes nothing once it is reached", async () => {
    let [inFlight, most, calls, spent] = [0, 0, 0, 0];
    const models = fakeModels(async ({ index }) => {
      calls += 1;
      inFlight += 1;
      most = Math.max(most, inFlight);
      await Bun.sleep(10);
      inFlight -= 1;
      if (index === 0) return { error: "503 transient upstream error", input: 50_000, output: 0 };
      if (index === 1)
        return { text: '{"criteria_results":[', stopReason: "length", input: 10_000, output: 100 };
      return { text: PASS, input: 150_000, output: 0 };
    });
    const place = join(root, "cap-retry");
    const capped = await judging(place, [rubricOf("R0", 5), rubricOf("R1", 5), rubricOf("R2", 5)], {
      models,
      spend: {
        maxUsd: 0.7,
        remaining: () => 0.7 - spent,
        setInFlightJudgeUsd: (usd) => {
          spent = usd;
        },
      },
    });
    if (!("error" in capped)) throw new Error("expected cap failure");
    expect(capped.error).toContain("budget cap ($0.7) reached during judging");
    expect([most, calls]).toEqual([1, 3]);
    expect(capped.spentUsd).toBeCloseTo(0.842, 6);
    expect(existsSync(join(place, "eval"))).toBe(false);
  });

  it("cancels the rubrics still being judged when one fails for good", async () => {
    let aborted = false;
    const models = fakeModels(async ({ index, signal }) => {
      if (index === 0) return { text: PASS };
      if (index === 1) return { error: "invalid_request_error: bad input" };
      const { promise, resolve } = Promise.withResolvers<undefined>();
      const abort = () => {
        aborted = true;
        resolve(undefined);
      };
      if (signal?.aborted === true) abort();
      signal?.addEventListener("abort", abort, { once: true });
      setTimeout(resolve, 200);
      await promise;
      return { error: "aborted" };
    });
    const rubrics = [rubricOf("R0", 5), rubricOf("R1", 5), rubricOf("R2", 5)];
    expect(await judging(join(root, "cancel"), rubrics, { models })).toHaveProperty("error");
    expect(aborted).toBe(true);
  });

  it("gives up after three retries of an answer that holds no verdict", async () => {
    let calls = 0;
    const models = fakeModels(async () => {
      calls += 1;
      return { text: "not valid json" };
    });
    expect(await judging(join(root, "exhausted"), [rubricOf("R0", 10)], { models })).toMatchObject({
      error: containing("ERROR: COULD NOT JUDGE AFTER 3 RETRIES"),
    });
    expect(calls).toBe(4);
  });

  it("judges again only when the delivery or the extractor changed", async () => {
    const place = join(root, "cached");
    let calls = 0;
    const models = fakeModels(async () => {
      calls += 1;
      return { text: PASS };
    });
    const counts = [];
    for (const changed of [
      { "out/report.md": "v1\n", "jb/eval/judge.py": "# extractor\n" },
      {},
      { "out/report.md": "v2\n" },
      { "jb/eval/judge.py": "# updated extractor\n" },
    ]) {
      lay(place, changed);
      await judging(place, [rubricOf("R0", 5)], { models });
      counts.push(calls);
    }
    expect(counts).toEqual([1, 1, 2, 3]);
  });
});

describe("judging an arm's delivery again", () => {
  const again = (name: string, rubrics: readonly ReturnType<typeof rubricOf>[]) => {
    const place = join(root, name);
    const [jb, out] = [jobBench(join(place, "jb"), { [TASK]: [...rubrics] }), join(place, "out")];
    lay(out, { [`dataset/${TASK}/model_output/${name}__alpha__task1/report.md`]: "# Report\n" });
    return { jb, out, common: { name, out, jb, tasks: TASK, yes: true } };
  };
  const recordIn = (out: string, arm: string) =>
    readJudgedStoreSnapshot(out).records.find((record) => record.arm === arm);
  const json = (file: string) => asRecord(capturedJsonParse(readFileSync(file, "utf8")));

  it("records its judge and holds later judging of the arm to the same model, effort and extractor", async () => {
    const name = "haiku-rejudge";
    const { jb, out, common } = again(name, [rubricOf("R0", 7), rubricOf("R1", 3)]);
    const judgeModels = () =>
      fakeModels(async ({ index }) => ({
        text: PASS,
        input: 10,
        output: 15,
        ...(index === 0 ? { cacheWrite: 500 } : { cacheRead: 500 }),
      }));
    const judged = { "judge-model": HAIKU, "judge-effort": "low", cap: "400000" };
    const rejudge = { ...common, ...judged, arm: "again:prev" };
    await score(rejudge, { judgeModels: judgeModels(), extract });
    const details = join(
      out,
      `dataset/${TASK}/eval_result/eval_${name}__alpha__task1/claude-haiku-4-5_judge.json`,
    );
    expect(existsSync(details)).toBe(true);
    const judgeHash = judgeHashOf(jb);
    expect(json(`${details}.meta.json`)).toMatchObject({ judgeModel: HAIKU, judgeEffort: "low", judgeHash });
    const record = recordIn(out, name);
    expect(record).toMatchObject({
      points: 10,
      total: 10,
      criteria: [2, 2],
      runtime: `claude-code, judged by ${HAIKU}@low`,
      provenanceFaults: [],
    });
    expect(record?.judgeUsd).toBeCloseTo(0.000845, 6);
    const lock = { arm: name, harness: "again:prev", mode: "claude", cap: 400_000, judgeHash } as const;
    expect(() =>
      writeConditionLock(out, name, {
        ...lock,
        runtime: "claude-code, judged at low",
        judgeModel: "claude/claude-opus-5-5",
        judgeEffort: "low",
      }),
    ).toThrow(/condition lock mismatch/u);
    const dry = (effort: string) => score({ ...rejudge, "judge-effort": effort, "dry-run": true });
    await dry("low");
    await expect(dry("high")).rejects.toThrow(/condition lock mismatch/u);

    const rubrics = prepareAgain({ out, jb, label: name, time: 1, task: TASK, indexes: null, cap: "400000" });
    await score(
      { ...rejudge, arm: `again:${name}`, name: `${name}-c400000-j1`, rubrics },
      { judgeModels: judgeModels(), extract },
    );
    expect(agreeLines(out, [name, name], 1, "400000").join("\n")).toContain(
      "judged 2 times: 2 rubrics, 0 moved on at least one side",
    );
    const compare = join(import.meta.dir, "../studies/harness2/compare.ts");
    const refused = (more: string) => {
      const args = `rejudge --of ${name} --times 1 --salt s --out ${out} --jb ${jb} --tasks ${TASK}${more} --yes`;
      const ran = runSync([capturedExecPath, compare, ...args.split(" ")], { timeout: 60_000 });
      expect(ran.exitCode).not.toBe(0);
      return decodeOutput(ran.stderr);
    };
    expect(refused(" --judge-model claude/claude-opus-5-5")).toContain(`disagrees with locked ${HAIKU}`);
    lay(jb, { "eval/judge.py": "# tampered extractor\n" });
    expect(refused("")).toContain("judge digest");
  });

  it("keeps the runtime of the arm it judges again, and what that arm's trace peeked at", async () => {
    const { jb, out, common } = again("pi-rejudged", [rubricOf("R0", 5)]);
    writeConditionLock(out, "pi-src", {
      arm: "pi-src",
      harness: "deadbeef",
      mode: "pi",
      runtime: `pi-durable, judged by ${HAIKU}`,
      solver: "claude/claude-opus-5-5",
      effort: "high",
      judgeModel: HAIKU,
      judgeEffort: "medium",
      judgeHash: judgeHashOf(jb),
    });
    lay(out, {
      [`dataset/${TASK}/model_traj/pi-src__alpha__task1/attempt1.jsonl`]: "read RUBRICS.json from store\n",
    });
    await score(
      { ...common, arm: "again:pi-src", "judge-model": "claude/claude-opus-5-5" },
      { judgeModels: fakeModels(async () => ({ text: PASS })), extract },
    );
    expect(recordIn(out, "pi-rejudged")).toMatchObject({
      runtime: "pi-durable",
      peekedCount: 1,
      provenanceFaults: [],
    });
    expect(json(join(out, "judged/pi-rejudged/alpha__task1.json"))?.peeked).toEqual(["RUBRICS.json"]);
  });

  it("tells the judge why its answer was refused, under the same system prompt, and warns that it took two tries", async () => {
    const { common } = again("warn-arm", [rubricOf("R0", 10)]);
    const [systems, users]: [Set<string>, string[]] = [new Set(), []];
    const judgeModels = fakeModels(async ({ index, systemPrompt, user }) => {
      systems.add(systemPrompt);
      users.push(isString(user?.content) ? user.content : "");
      return { text: index === 0 ? '{"criteria_results":[]}' : PASS };
    });
    const said = spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await score({ ...common, arm: "again:prev" }, { judgeModels, extract });
      expect(String(said.mock.lastCall?.[0])).toContain(
        "WARNING: alpha/task1 judged after 2 tries (1 retry)",
      );
    } finally {
      said.mockRestore();
    }
    expect(systems.size).toBe(1);
    expect(users[1]).toContain("Previous response failed validation");
  });
});
