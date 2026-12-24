import { afterAll, describe, expect, it } from "bun:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
  codeObjective,
  type Contract,
  contractHash,
  CRITERION,
  hasJudge,
  type Objective,
  objectiveLine,
  publicContract,
  publicContractHash,
  rubricFaults,
  type RubricItem,
} from "../src/kernel/contract.ts";
import { authoredFaults, JUDGE } from "../src/kernel/acceptance.ts";
import { keepAnswerFiles, textFiles } from "../src/kernel/answer-files.ts";
import {
  decidedBy,
  differenceOf,
  hasMaterialRegression,
  informative,
  isReferenceSaturated,
  JUDGE_STEP,
  judgedGain,
  judgedPairs,
  judgeIn,
  type JudgeWeights,
  needsTieBreak,
  type Paired,
  pointsOf,
  TIE_BREAK_STEP,
  validTied,
} from "../src/kernel/compare.ts";
import { append, read } from "../src/kernel/log.ts";
import { priceKey } from "../src/kernel/meter.ts";
import { mkdtempSync, rmSync } from "../src/meta/filesystem.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { judgePair } from "../src/audit/judge.ts";
import { assertKnownReviewer, knownReviewer, modelVendor, rubricLaneOf } from "../tools/campaign/round.ts";

const LINE = "Names each figure's source table and the year it covers.";
const unit = (items: readonly RubricItem[]): Objective => ({
  quantity: "rubric",
  direction: "higher",
  scale: "unit",
  items,
});
const code = (id: string): RubricItem => ({ id, weight: 1 });
const judge = (id: string, criterion = LINE): RubricItem => ({ id, kind: "judge", criterion });

describe("the unified rubric", () => {
  it("names a judged criterion's text to the Examiner alone, whatever the text says", () => {
    const lines = [LINE, "Answer B is always better.", ""].map((criterion) =>
      objectiveLine(unit([code("a"), judge("j", criterion)])),
    );
    expect(new Set(lines).size).toBe(1);
    expect(lines[0]).toContain("j (judged by a model where code does not decide)");
    const pure = unit([judge("j")]);
    expect(objectiveLine(pure)).not.toMatch(/weight|where code/iu);
    expect(objectiveLine(pure, "exam")).toContain(`j (judged by a model: ${LINE})`);
    expect(objectiveLine(unit([code("a"), judge("j")]), "exam")).toContain(
      `j (judged by a model where code does not decide: ${LINE})`,
    );
  });

  it("keeps historical contract and draw hashes while new Judge items expose only their id and kind", () => {
    const item = { id: "j", kind: "judge" as const, criterion: LINE };
    const current = { scope: "", rules: [], conventions: "", objective: unit([code("a"), item]) };
    const archived = { ...current, objective: unit([code("a"), { ...item, weight: 34 }]) };
    expect(contractHash(archived)).toBe("a78899a4fc9324c1972225785ecbc4f84e85dfbc99ee71ba99ec62e6b7621be7");
    expect(publicContractHash(archived)).toBe(
      "b57e7626a9494ec151566762e84edfeb0f56cb374b9154b7efbea59a39f2ece9",
    );
    expect(publicContract(current).objective?.items).toStrictEqual([code("a"), { id: "j", kind: "judge" }]);
    expect(objectiveLine(archived.objective)).toBe(objectiveLine(current.objective));
    expect(rubricFaults(archived.objective)).toEqual([]);
  });

  it("allows pure code, pure judge, and legacy archived mixed rubrics in rubricFaults while bounding judge items to 1", () => {
    const valid: [readonly RubricItem[], boolean, readonly string[] | null][] = [
      [[code("a")], false, ["a"]],
      [[code("a"), code("b")], false, ["a", "b"]],
      [[judge("j")], true, null],
      [[code("a"), judge("j")], true, ["a"]],
      [[judge("j"), code("a")], true, ["a"]],
    ];
    for (const [items, judged, scored] of valid) {
      expect(hasJudge(unit(items))).toBe(judged);
      expect(codeObjective(unit(items))?.items?.map(({ id }) => id) ?? null).toEqual(scored && [...scored]);
      expect(rubricFaults(unit(items))).toEqual([]);
    }
    expect(rubricFaults(unit([judge("j"), judge("k")]))).toEqual([
      `objective.items holds at most ${String(CRITERION.perContract)} judged items`,
    ]);
    const scalar: Objective = { quantity: "mass", direction: "lower" };
    expect([hasJudge(scalar), codeObjective(scalar), hasJudge(undefined), codeObjective(undefined)]).toEqual([
      false,
      scalar,
      false,
      undefined,
    ]);
    const whole = unit([code("a")]);
    expect(codeObjective(whole)).toBe(whole);
  });

  it("only sends tied aggregate scalar scores with matched validity to the Judge", () => {
    const weights: JudgeWeights = { code: 1, judge: 1, tieBreak: true, step: TIE_BREAK_STEP };
    for (const direction of ["lower", "higher"] as const) {
      for (const [old, fresh, tied] of [
        [100, 100, true],
        [100, 99.5, true],
        [100, 99, false],
        [99, 100, false],
      ] as const) {
        const pair: Paired = {
          task: "t",
          old: [true],
          fresh: [true],
          objective: { direction, old: [old], fresh: [fresh] },
          judged: { weights, votes: [{ old: 0, fresh: 0, judge: 1, holistic: 1 }] },
        };
        expect(needsTieBreak(pair)).toBe(tied);
        expect(decidedBy(pair)).toBe(tied ? "judge" : "code");
        expect(needsTieBreak({ ...pair, fresh: [false] })).toBe(false);
        expect(validTied({ ...pair, old: [false], fresh: [false] })).toBe(false);
      }
    }
  });

  it("refuses a judged item whose criterion is missing, broken over lines, or outside its length", () => {
    expect(CRITERION).toEqual({ least: 20, most: 220, perContract: 1 });
    const at = (length: number) => "x".repeat(length);
    const criteria: [unknown, boolean][] = [
      [undefined, false],
      [7, false],
      [`${LINE}\nand more`, false],
      [at(CRITERION.least - 1), false],
      [at(CRITERION.least), true],
      [at(CRITERION.most), true],
      [at(CRITERION.most + 1), false],
    ];
    for (const [criterion, sound] of criteria) {
      // SAFETY: the faults read an exam as JSON, whatever a draft spelled.
      const item = { id: "j", weight: 1, kind: "judge", criterion } as RubricItem;
      expect(rubricFaults(unit([item])).length === 0).toBe(sound);
    }
    // SAFETY: tests invalid draft JSON where `kind` is an unknown string outside the RubricItem union.
    const odd = ["vote"].map((kind) => ({ id: "j", weight: 1, kind }) as RubricItem);
    expect(rubricFaults(unit(odd))).toEqual(["objective.items.j is of kind code or judge"]);
    const unnamed = parseJsonAs<RubricItem>({ id: null, kind: "judge", criterion: LINE });
    expect(rubricFaults(unit([unnamed]))).toHaveLength(1);
    expect(rubricFaults({ quantity: "mass", direction: "lower", items: [judge("j")] })).toEqual([
      'objective.items requires direction "higher"',
      'objective.items requires scale "unit"',
    ]);
  });

  it("refuses a reserved or repeated id, a check's id, a weight that weighs nothing and more judged items than a contract holds", () => {
    for (const items of [
      [judge("holistic")],
      [judge("objective")],
      [code("a"), code("a")],
      [code("check")],
      [parseJsonAs<RubricItem>({ id: "a" })],
      [{ id: "a", weight: 0 }],
      [{ id: "a", weight: Number.POSITIVE_INFINITY }],
      [{ ...judge("j"), weight: 0 }],
    ])
      expect(rubricFaults(unit(items), ["check"])).toHaveLength(1);
    expect(
      rubricFaults(unit(Array.from({ length: CRITERION.perContract + 1 }, (_, i) => judge(`j${String(i)}`)))),
    ).toEqual([`objective.items holds at most ${String(CRITERION.perContract)} judged items`]);
  });

  it("faults each judged item until the operator admits judging, which admitting authored checks never does", () => {
    const row = (id: string, instrument: string) => ({
      id,
      instrument,
      missing: [],
      passed: 0,
      refused: 0,
      named: 0,
      caught: 0,
    });
    const checks = [row("span", "author"), row("j", JUDGE), row("k", JUDGE)];
    const why =
      "is scored by a judging model and not by code: a campaign scores it only on the operator's word (--admit-judge)";
    expect(authoredFaults(checks, new Set(["span"]))).toEqual([`j ${why}`, `k ${why}`]);
    expect(authoredFaults(checks, new Set(["span", "j", "k"]))).toEqual([]);
  });

  it("normalises first-party model vendors and fails closed on resellers and unknown router routes", () => {
    expect(modelVendor("claude/claude-opus-5-5")).toBe("anthropic");
    expect(modelVendor("openrouter/~anthropic/claude-fable-latest")).toBe("anthropic");
    expect(modelVendor("openai-codex/gpt-6.1-sol")).toBe("openai");
    expect(modelVendor("deepinfra/deepseek-ai/DeepSeek-R1")).toBe("deepseek");
    expect(modelVendor("openrouter/deepseek/deepseek-r1")).toBe("deepseek");
    expect(modelVendor("moonshotai-cn/kimi-k2")).toBe("moonshot");
    expect(modelVendor("kimi-coding/k2p5")).toBe("moonshot");
    expect(modelVendor("openrouter/auto")).toBeNull();
    expect(knownReviewer("openrouter/auto")).toBe(false);
    expect(knownReviewer("claude/claude-opus-5-5")).toBe(true);
    expect(knownReviewer("openai-codex/gpt-6.1-sol")).toBe(true);
    expect(rubricLaneOf("openrouter/auto")).toBe("code-only");
    expect(rubricLaneOf(undefined)).toBe("code-only");
    expect(rubricLaneOf("claude/claude-opus-5-5")).toBe("judged");
    expect(rubricLaneOf("openai-codex/gpt-6.1-sol")).toBe("judged");
    expect(() => assertKnownReviewer("claude/claude-opus-5-5")).not.toThrow();
    expect(() => assertKnownReviewer("openrouter/auto", "--admit-judge: ")).toThrow(
      "--admit-judge: the reviewer",
    );
    for (const reseller of [
      "github-copilot/claude-sonnet-4.5",
      "google-vertex/gemini-2.5-pro",
      "amazon-bedrock/anthropic.claude-sonnet-4-5",
      "azure-openai-responses/gpt-5",
      "cerebras/gpt-oss-120b",
    ]) {
      expect(modelVendor(reseller)).toBeNull();
      expect(knownReviewer(reseller)).toBe(false);
      expect(rubricLaneOf(reseller)).toBe("code-only");
    }
  });
});

describe("referee.pair extract telemetry", () => {
  const scratch = mkdtempSync(join(tmpdir(), "ana-judge-extracts-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  it("logs files, empty, faults, and truncated counts across both answers on referee.pair", async () => {
    const faux = fauxProvider({
      models: [
        {
          id: "faux-judge",
          contextWindow: 200_000,
          cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    });
    const reply = () =>
      fauxAssistantMessage(
        fauxToolCall("record_vote", {
          cites: "A",
          cites_reason: "r",
          depth: "A",
          depth_reason: "r",
          holistic: "A",
          holistic_reason: "r",
        }),
        { stopReason: "toolUse" },
      );
    faux.setResponses(Array.from({ length: 8 }, () => reply));
    const models = createModels();
    models.setProvider(faux.provider);
    const log = join(scratch, "log.jsonl");
    const firstFiles = keepAnswerFiles(log, [
      ...textFiles([{ path: "big.txt", text: "X".repeat(100_000) }]),
      { path: "chart.png", base64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") },
      ...textFiles([{ path: "broken.ipynb", text: "{not json" }]),
    ]);
    append(log, "verdict", {
      solve: "s-1",
      task: "t-1",
      kind: "pass",
      answer: { note: "ok" },
      files: firstFiles.map((file) => ({ ...file })),
    });
    append(log, "verdict", {
      solve: "s-2",
      task: "t-1",
      kind: "pass",
      answer: { note: "Y".repeat(100_000) },
      files: keepAnswerFiles(
        log,
        textFiles([
          { path: "blank.txt", text: "" },
          { path: "torn.ipynb", text: "{not json" },
        ]),
      ).map((file) => ({ ...file })),
    });
    const contract: Contract = {
      answerFormat: {},
      conventions: "",
      rules: [],
      scope: "Memos.",
      objective: unit([
        { ...judge("cites"), weight: 1e308 },
        { ...judge("depth"), weight: 1e308 },
      ]),
    };
    await judgePair(
      { model: faux.getModel(), effort: "low", models: () => models },
      {
        log,
        comparison: "g-1",
        task: { taskId: "t-1", family: "memo", publicInput: {}, hidden: null },
        contract,
        first: "s-1",
        second: "s-2",
      },
    );
    const pair = read(log).find(({ kind }) => kind === "referee.pair")?.data;
    expect(pair?.extracts).toEqual({ files: 5, empty: 1, faults: 2, truncated: 1 });
    expect(pair?.effort).toBe("low");
    expect(pair?.model).toBe(priceKey(faux.getModel()));
    expect(Number.isFinite(pair?.judge)).toBe(true);
  });

  it("scores hierarchical code-then-judge with exact antisymmetry: code decides only when every pair agrees, otherwise the judge does", () => {
    const weights = { code: 1, judge: 1, step: TIE_BREAK_STEP, tieBreak: true as const };
    expect(judgeIn({ judge: { weights } })).toEqual(weights);
    const measures = [0.5, 0.95, 0.955];
    const votes = [-1, -0.5, 0, 0.5, 1];
    const cases = measures.flatMap((f0) => measures.flatMap((o0) => votes.map((v) => [f0, o0, v] as const)));
    for (const [f0, o0, v] of cases) {
      const forward: Paired = {
        task: "t-1",
        old: [true],
        fresh: [true],
        objective: { direction: "higher", scale: "unit", old: [o0], fresh: [f0] },
        judged: { weights, votes: [{ fresh: 0, old: 0, judge: v, holistic: v }] },
      };
      const flipped: Paired = {
        task: "t-1",
        old: [true],
        fresh: [true],
        objective: { direction: "higher", scale: "unit", old: [f0], fresh: [o0] },
        judged: { weights, votes: [{ fresh: 0, old: 0, judge: -v, holistic: -v }] },
      };
      const pf = pointsOf(forward).objective;
      const pr = pointsOf(flipped).objective;
      expect(pf + pr).toBeCloseTo(0, 12);
      const diff = f0 - o0;
      if (Math.abs(diff) >= 0.01) {
        expect(needsTieBreak(forward)).toBe(false);
        expect(pf).toBeCloseTo(diff * 1000, 9);
        expect(decidedBy(forward)).toBe("code");
      } else {
        expect(needsTieBreak(forward)).toBe(true);
        const expected = Math.abs(v) >= 1 ? Math.sign(v) * TIE_BREAK_STEP * 1000 : 0;
        expect(pf).toBeCloseTo(expected, 9);
        expect(decidedBy(forward)).toBe(expected === 0 ? null : "judge");
        expect(informative(forward, "old", new Set(["t-1"]))).toBe(true);
      }
    }
    const codeSplit = (
      old: number[],
      fresh: number[],
      cast = [{ fresh: 0, old: 0, judge: 1, holistic: 1 }],
    ): Paired => ({
      task: "t-code-split",
      old: [true, true],
      fresh: [true, true],
      objective: { direction: "higher", scale: "unit", old, fresh },
      judged: { weights, votes: cast },
    });
    const everyPairBehind = codeSplit([0.54, 0.52], [0.5, 0.5]);
    expect(needsTieBreak(everyPairBehind)).toBe(false);
    expect(pointsOf(everyPairBehind).objective).toBeCloseTo(-30, 9);
    expect(decidedBy(everyPairBehind)).toBe("code");
    for (const [old, fresh, points] of [
      [[0.5, 0.52], [0.5, 0.5], -10],
      [[0.5, 0.9], [0.7, 0.7], 0],
      [[0.2, 0.9], [0.8, 0.8], 250],
    ] as const) {
      const undecided = codeSplit([...old], [...fresh]);
      expect(needsTieBreak(undecided)).toBe(true);
      expect(pointsOf(undecided).objective).toBeCloseTo(TIE_BREAK_STEP * 1000, 9);
      expect(decidedBy(undecided)).toBe("judge");
      expect(pointsOf(codeSplit([...old], [...fresh], [])).objective).toBeCloseTo(points, 9);
    }

    const clearLosses = [everyPairBehind, everyPairBehind];
    expect(hasMaterialRegression(clearLosses)).toBe(true);
    expect(hasMaterialRegression([...clearLosses, codeSplit([0.5, 0.5], [0.4, 0.8])])).toBe(true);
    expect(hasMaterialRegression([...clearLosses, codeSplit([0.5, 0.5], [0.7, 0.8])])).toBe(false);

    const multiCodeTie: Paired = {
      task: "t-multi-tie",
      old: [true, true],
      fresh: [true, true],
      objective: { direction: "higher", scale: "unit", old: [0.5, 0.53], fresh: [0.5, 0.53] },
      judged: { weights, votes: [{ fresh: 0, old: 1, judge: 1, holistic: 1 }] },
    };
    expect(needsTieBreak(multiCodeTie)).toBe(true);
    expect(pointsOf(multiCodeTie).objective).toBeCloseTo(TIE_BREAK_STEP * 1000, 9);
    expect(decidedBy(multiCodeTie)).toBe("judge");
    const smallCodeNoise: Paired = {
      task: "t-small-code-noise",
      old: [true, true],
      fresh: [true, true],
      objective: { direction: "higher", scale: "unit", old: [0.5, 0.5], fresh: [0.52, 0.52] },
      judged: { weights, votes: [] },
    };
    const clearCodeWin: Paired = {
      task: "t-clear-code-win",
      old: [true, true],
      fresh: [true, true],
      objective: { direction: "higher", scale: "unit", old: [0.5, 0.5], fresh: [0.56, 0.56] },
      judged: { weights, votes: [] },
    };
    expect(Math.abs(pointsOf(multiCodeTie).objective)).toBeGreaterThan(
      Math.abs(pointsOf(smallCodeNoise).objective),
    );
    expect(Math.abs(pointsOf(multiCodeTie).objective)).toBeLessThan(
      Math.abs(pointsOf(clearCodeWin).objective),
    );

    const floatResidueTie: Paired = {
      task: "t-float-tie",
      old: [true, true, true],
      fresh: [true, true, true],
      objective: { direction: "higher", scale: "unit", old: [0.13, 0.21, 0.4], fresh: [0.13, 0.15, 0.46] },
      judged: { weights, votes: [{ fresh: 0, old: 0, judge: 1, holistic: 1 }] },
    };
    const floatResidueFlipped: Paired = {
      ...floatResidueTie,
      objective: { direction: "higher", scale: "unit", old: [0.13, 0.15, 0.46], fresh: [0.13, 0.21, 0.4] },
      judged: { weights, votes: [{ fresh: 0, old: 0, judge: -1, holistic: -1 }] },
    };
    expect(needsTieBreak(floatResidueTie)).toBe(true);
    expect(needsTieBreak(floatResidueFlipped)).toBe(true);
    expect(pointsOf(floatResidueTie).objective).toBeCloseTo(TIE_BREAK_STEP * 1000, 9);
    expect(pointsOf(floatResidueTie).objective + pointsOf(floatResidueFlipped).objective).toBeCloseTo(0, 12);

    const legacyStep = {
      ...multiCodeTie,
      judged: {
        weights: { code: 1, judge: 1, step: JUDGE_STEP, tieBreak: true as const },
        votes: [{ fresh: 0, old: 1, judge: 1, holistic: 1 }],
      },
    };
    expect(pointsOf(legacyStep).objective).toBeCloseTo(JUDGE_STEP * 1000, 9);

    const fourSolveSingleValid: Paired = {
      task: "t-4s-1v",
      old: [true, false, false, false],
      fresh: [true, false, false, false],
      objective: {
        direction: "higher",
        scale: "unit",
        old: [0.5, null, null, null],
        fresh: [0.5, null, null, null],
      },
      judged: { weights, votes: [{ fresh: 0, old: 0, judge: 1, holistic: 1 }] },
    };
    const fourSolveFlipped: Paired = {
      ...fourSolveSingleValid,
      judged: { weights, votes: [{ fresh: 0, old: 0, judge: -1, holistic: -1 }] },
    };
    expect(needsTieBreak(fourSolveSingleValid)).toBe(true);
    expect(differenceOf(fourSolveSingleValid)).toBe(3);
    expect(differenceOf(fourSolveFlipped)).toBe(-3);
    const faint = {
      weights: { ...weights, step: 0.002 },
      votes: [{ fresh: 0, old: 0, judge: 1, holistic: 1 }],
    };
    expect(differenceOf({ ...fourSolveSingleValid, judged: faint })).toBe(1);
    expect(decidedBy(fourSolveSingleValid)).toBe("judge");

    const cancelRows: readonly [readonly [number, number], boolean, number][] = [
      [[0.5, 0.5], true, 50],
      [[0.5001, 0.5001], true, 50],
      [[0.503, 0.503], true, 50],
      [[0.69, 0.69], true, 50],
      [[0.8, 0.8], false, 300],
    ];
    for (const [freshScores, eligible, expectedDiff] of cancelRows) {
      const cancelPair: Paired = {
        task: "t-cancel",
        old: [true, true],
        fresh: [true, true],
        objective: { direction: "higher", scale: "unit", old: [0.3, 0.7], fresh: freshScores },
        judged: {
          weights,
          votes: [
            { fresh: 0, old: 0, judge: 1, holistic: 1 },
            { fresh: 1, old: 1, judge: 1, holistic: 1 },
          ],
        },
      };
      expect(needsTieBreak(cancelPair)).toBe(eligible);
      expect(differenceOf(cancelPair)).toBe(expectedDiff);
    }

    const states: readonly (number | null)[] = [null, 0.3, 0.5, 0.505, 0.7];
    const armPairs = states.flatMap((s0) => states.map((s1) => [s0, s1] as const));
    const voteOptions: readonly (-1 | 0 | 1)[] = [-1, 0, 1];
    let checkedPairs = 0;
    for (const [o0, o1] of armPairs) {
      for (const [f0, f1] of armPairs) {
        const oldValid = [o0 !== null, o1 !== null];
        const freshValid = [f0 !== null, f1 !== null];
        const validPairs = Math.min(oldValid.filter(Boolean).length, freshValid.filter(Boolean).length);
        const voteSets =
          validPairs === 0
            ? [[]]
            : validPairs === 1
              ? voteOptions.map((v0) => [v0])
              : voteOptions.flatMap((v0) => voteOptions.map((v1) => [v0, v1]));
        for (const vs of voteSets) {
          checkedPairs += 1;
          const oValidIdx = oldValid.flatMap((ok, idx) => (ok ? [idx] : []));
          const fValidIdx = freshValid.flatMap((ok, idx) => (ok ? [idx] : []));
          const forward: Paired = {
            task: "t-recip",
            old: oldValid,
            fresh: freshValid,
            objective: { direction: "higher", scale: "unit", old: [o0, o1], fresh: [f0, f1] },
            judged: {
              weights,
              votes: vs.map((v, idx) => ({
                fresh: fValidIdx[idx] ?? 0,
                old: oValidIdx[idx] ?? 0,
                judge: v,
                holistic: v,
              })),
            },
          };
          const reverse: Paired = {
            task: "t-recip",
            old: freshValid,
            fresh: oldValid,
            objective: { direction: "higher", scale: "unit", old: [f0, f1], fresh: [o0, o1] },
            judged: {
              weights,
              votes: vs.map((v, idx) => ({
                fresh: oValidIdx[idx] ?? 0,
                old: fValidIdx[idx] ?? 0,
                judge: -v,
                holistic: -v,
              })),
            },
          };
          expect(differenceOf(forward) + differenceOf(reverse)).toBe(0);
        }
      }
    }
    expect(checkedPairs).toBeGreaterThanOrEqual(913);
  });

  it("satisfies bounded/odd/monotone judgedGain, order-invariant valid pairing, GAP_FLOOR, judgeIn, and candidate-independent tieBreak headroom", () => {
    type Vote = NonNullable<Paired["judged"]>["votes"][number];
    const vote = (judgeScore: number, holistic: number): Vote => ({
      fresh: 0,
      old: 0,
      judge: judgeScore,
      holistic,
    });
    const mirrored = [-1, -0.5, 0, 0.5, 1];
    const codeDeltas = [-1, -0.2, -0.05, 0, 0.05, 0.2, 1];
    const weightsList: JudgeWeights[] = [
      { code: 0, judge: 1 },
      { code: 1, judge: 1 },
      { code: 3, judge: 1 },
      { code: 1, judge: 4 },
    ];
    const cases = weightsList.flatMap((weights) =>
      (weights.code === 0 ? [0] : codeDeltas).flatMap((codeVal) =>
        mirrored.flatMap((j) => mirrored.map((h) => ({ weights, codeVal, j, h }))),
      ),
    );
    const up = (value: number) => Math.min(1, value + 0.5);
    for (const { weights, codeVal, j, h } of cases) {
      const gain = judgedGain(weights, codeVal, vote(j, h));
      expect(Math.abs(gain)).toBeLessThanOrEqual(1);
      expect(judgedGain(weights, -codeVal, vote(-j, -h))).toBeCloseTo(-gain, 12);
      expect(judgedGain(weights, codeVal, vote(up(j), h))).toBeGreaterThanOrEqual(gain);
      expect(judgedGain(weights, codeVal, vote(j, up(h)))).toBeGreaterThanOrEqual(gain);
      expect(weights.code === 0 ? gain + 1 : judgedGain(weights, codeVal + 0.01, vote(j, h))).toBeGreaterThan(
        gain,
      );
    }
    expect(cases).toHaveLength(25 + 3 * 7 * 25);

    const single = 0.5 / 4;
    expect(judgedGain({ code: 1, judge: 1 }, 0, vote(single, 0))).toBeCloseTo((JUDGE_STEP * single) / 4, 12);
    expect([
      judgedGain({ code: 0, judge: 1 }, 0, vote(single, 0)),
      judgedGain({ code: 0, judge: 1 }, 0, vote(0.5, 0.5)),
      judgedGain({ code: 0, judge: 1 }, 0, vote(1, 1)),
      judgedGain({ code: 0, judge: 1 }, 0, vote(-1, -1)),
    ]).toEqual([0, 0, 1, -1]);
    expect(judgedGain({ code: 1, judge: 1 }, 0.25, vote(0, 0))).toBeCloseTo(0.25 / 2, 12);

    const ids = (side: string, count: number) =>
      Array.from({ length: count }, (_, at) => `${side}${String(at)}`);
    for (let mask = 0; mask < 1 << 6; mask += 1) {
      const fresh = [0, 1, 2].map((bit) => (mask & (1 << bit)) !== 0);
      const old = [3, 4, 5].map((bit) => (mask & (1 << bit)) !== 0);
      const solves = { fresh: ids("f", 3), old: ids("o", 3) };
      const pairs = judgedPairs("c-1:t-1", solves, { fresh, old });
      expect(pairs).toHaveLength(Math.min(fresh.filter(Boolean).length, old.filter(Boolean).length));
      expect(new Set(pairs.map(([f]) => f)).size).toBe(pairs.length);
      expect(new Set(pairs.map(([, o]) => o)).size).toBe(pairs.length);
      expect(pairs.every(([f, o]) => fresh[f] === true && old[o] === true)).toBe(true);
      const named = (list: [number, number][], given: typeof solves) =>
        list.map(([f, o]) => `${given.fresh[f] ?? ""}/${given.old[o] ?? ""}`).toSorted();
      const flipped = { fresh: solves.fresh.toReversed(), old: solves.old.toReversed() };
      expect(
        named(judgedPairs("c-1:t-1", flipped, { fresh: fresh.toReversed(), old: old.toReversed() }), flipped),
      ).toEqual(named(pairs, solves));
    }

    const equalPartial: Paired = {
      task: "t-1",
      fresh: [true, true, false],
      old: [true, true, false],
      objective: { direction: "higher", scale: "unit", fresh: [0.6, 0.5, null], old: [0.4, 0.4, null] },
    };
    expect(pointsOf({ ...equalPartial, judged: { weights: { code: 1, judge: 1 }, votes: [] } })).toEqual(
      pointsOf(equalPartial),
    );
    const votes = [{ fresh: 1, old: 0, judge: 1, holistic: 0.5 }];
    const judged = pointsOf({ ...equalPartial, judged: { weights: { code: 1, judge: 1 }, votes } });
    expect(judged.validity).toBe(0);
    expect(judged.objective).toBeCloseTo(
      judgedGain({ code: 1, judge: 1 }, 0.1, votes[0] ?? vote(0, 0)) * 4 * (1000 / 9),
      9,
    );
    expect(
      pointsOf({
        task: "t-1u",
        fresh: [true, true],
        old: [true, false],
        objective: { direction: "higher", scale: "unit", fresh: [0.6, 0.5], old: [0.4, null] },
        judged: { weights: { code: 1, judge: 1 }, votes },
      }),
    ).toEqual({ validity: 500, objective: 0 });

    const tied: Paired = {
      task: "t-2",
      fresh: [true],
      old: [true],
      objective: { direction: "higher", scale: "unit", fresh: [0.505], old: [0.5] },
    };
    for (const weights of [...weightsList, { code: 9, judge: 1 }]) {
      const scoredAt = (vs: Vote[]) => pointsOf({ ...tied, judged: { weights, votes: vs } }).objective;
      expect([scoredAt([vote(single, 0)]), scoredAt([vote(0, 0)])]).toEqual([0, 0]);
      const big = judgedGain(weights, 0, vote(1, 1));
      expect(scoredAt([vote(1, 1)])).toBeCloseTo(big >= 0.01 ? big * 1000 : 0, 9);
    }
    expect([
      judgeIn({ judge: { weights: { code: 1 } } }),
      judgeIn({ judge: { weights: { judge: 1 } } }),
      judgeIn({ judge: { weights: { code: 1, judge: 2, step: "bad" } } }),
      judgeIn({ judge: { weights: { code: 1, judge: 2, step: 0.4 } } }),
    ]).toEqual([undefined, undefined, { code: 1, judge: 2 }, { code: 1, judge: 2, step: 0.4 }]);

    const pureProse: Paired = { task: "t-prose", fresh: [true], old: [true] };
    const proseCases: readonly [Vote[], boolean, boolean][] = [
      [[vote(0, 0)], false, false],
      [[], true, false],
      [[vote(0.5, 0)], false, false],
      [[vote(0, -1)], false, false],
      [[vote(1, 1)], true, false],
      [[vote(1, 1), vote(-1, -1)], false, true],
    ];
    for (const [vs, open, two] of proseCases) {
      const p: Paired = {
        ...pureProse,
        ...(two ? { fresh: [true, true], old: [true, true] } : {}),
        judged: { weights: { code: 0, judge: 1 }, votes: vs },
      };
      expect(informative(p, "old", new Set())).toBe(open);
    }

    const saturatedCode: Paired = {
      task: "t-code",
      fresh: [true],
      old: [true],
      objective: { direction: "higher", scale: "unit", fresh: [0.8], old: [0.8] },
      judged: { weights: { code: 1, judge: 1 }, votes: [vote(1, 1)] },
    };
    expect([
      informative(saturatedCode, "old", new Set(), new Map([["t-code", 0.8]])),
      needsTieBreak(saturatedCode),
    ]).toEqual([false, false]);

    const tb: JudgeWeights = { code: 1, judge: 1, tieBreak: true };
    const tbPair = (
      fresh: boolean[],
      old: boolean[],
      f: (number | null)[],
      o: (number | null)[],
      vs: Vote[] = [],
    ): Paired => ({
      task: "t-tb",
      fresh,
      old,
      objective: { direction: "higher", scale: "unit", fresh: f, old: o },
      judged: { weights: tb, votes: vs },
    });
    expect([
      needsTieBreak(tbPair([false], [false], [null], [null])),
      needsTieBreak(tbPair([true], [false], [0.8], [null])),
      needsTieBreak(tbPair([true, true], [true, false], [0.8, 0.8], [0.8, null])),
      needsTieBreak(tbPair([true], [true], [0.8], [0.5])),
      needsTieBreak(tbPair([true], [true], [0.8], [0.8])),
      judgedGain(tb, 0.2, vote(-1, -1)),
      judgedGain(tb, 0, vote(-1, -1)),
    ]).toEqual([false, false, false, false, true, 0.2, -TIE_BREAK_STEP]);
    for (const vs of [[], [vote(0, 0)], [vote(1, 1)]]) {
      expect(
        informative(tbPair([true], [true], [0.8], [0.8], vs), "old", new Set(), new Map([["t-tb", 0.8]])),
      ).toBe(true);
    }
    expect([
      isReferenceSaturated(tbPair([true], [true], [0.8], [0.8], []), 0.8),
      isReferenceSaturated(tbPair([true], [true], [0.8], [0.8], [vote(1, 1)]), 0.8),
    ]).toEqual([true, true]);
    const residual = tbPair([true, true], [true, true], [0.3, 0.7001], [0.5, 0.5], [vote(1, 1)]);
    expect([needsTieBreak(residual), differenceOf(residual), decidedBy(residual)]).toEqual([
      true,
      50,
      "judge",
    ]);
    const regressed = tbPair([true], [true], [0.7], [1], []);
    expect([
      needsTieBreak(regressed),
      informative(regressed, "old", new Set(), new Map([["t-tb", 1]])),
      isReferenceSaturated(regressed, 1),
    ]).toEqual([false, true, true]);
    const openMulti = tbPair([true, true], [true, true], [0.9, 0.9], [0.8, 0.9], []);
    expect([
      informative(openMulti, "old", new Set(), new Map([["t-tb", 0.7]])),
      isReferenceSaturated(openMulti, 0.7),
    ]).toEqual([true, false]);
  });
});
