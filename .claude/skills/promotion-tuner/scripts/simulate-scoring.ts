#!/usr/bin/env bun
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import {
  DEFAULT_LEVEL,
  isSignificant,
  JUDGE_STEP,
  judgedPairs,
  type JudgeWeights,
  type Paired,
  scored,
  type StepTest,
  TIE_BREAK_STEP,
} from "#src/kernel/compare.ts";

const USAGE = `usage:
  bun .claude/skills/promotion-tuner/scripts/simulate-scoring.ts
    [--trials <n>] [--tasks <n>] [--solves <n>] [--level <p>] [--bias <b>]
    [--mode tiebreak|weighted] [--test wilcoxon|sign] [--weights <c:j>] [--seed <n>]

--trials  comparisons drawn per scenario and step, 5000 by default
--tasks   tasks a comparison scores, 24 by default
--solves  solves an arm per task, 2 by default
--level   the one-sided level a step reads at, ${String(DEFAULT_LEVEL)} by default
--bias    the judge's slot-1 primacy, in the latent units a vote reads, 0.3 by default
--mode    mixed-exam scoring mode: tiebreak (production default) or weighted (legacy blend)
--test    paired step test: wilcoxon (default) or sign
--weights a mixed exam's code to judge weights under weighted mode, 1:1 by default
--seed    the generator's seed, 1 by default

How often a comparison reads a step, per scenario and per judge step, scored by the production
folds in src/kernel/compare.ts (judgedGain, judgedPairs, pointsOf, isSignificant) on synthetic
solves from a seeded generator. Each judged pair casts one swapped AB/BA holistic vote with
slot-1 primacy (matching src/audit/judge.ts). Model-free: starts no solve and calls no model.`;
const OPTIONS = {
  trials: "int",
  tasks: "int",
  solves: "int",
  level: "number",
  bias: "number",
  mode: "text",
  test: "text",
  weights: "text",
  seed: "int",
} as const;

type Mode = "tiebreak" | "weighted";

interface Effect {
  readonly code: number;
  readonly holistic: number;
  readonly saturated?: true;
}

interface Scenario {
  readonly name: string;
  readonly kind: "verifiable" | "mixed" | "judged-only";
  readonly effect: Effect;
  readonly wanted: "step" | "none";
}

const NONE: Effect = { code: 0, holistic: 0 };
const SCENARIOS: readonly Scenario[] = [
  { name: "verifiable null A/A", kind: "verifiable", effect: NONE, wanted: "none" },
  { name: "verifiable +0.10 code", kind: "verifiable", effect: { code: 0.1, holistic: 0 }, wanted: "step" },
  { name: "mixed null A/A", kind: "mixed", effect: NONE, wanted: "none" },
  { name: "mixed +0.10 code", kind: "mixed", effect: { code: 0.1, holistic: 0 }, wanted: "step" },
  { name: "mixed real gain", kind: "mixed", effect: { code: 0.05, holistic: 0.4 }, wanted: "step" },
  {
    name: "mixed holistic win, code saturated",
    kind: "mixed",
    effect: { code: 0, holistic: 0.5, saturated: true },
    wanted: "step",
  },
  {
    name: "mixed null A/A, code saturated",
    kind: "mixed",
    effect: { ...NONE, saturated: true },
    wanted: "none",
  },
  {
    name: "mixed scale attack (-0.10 code, +0.60 holistic)",
    kind: "mixed",
    effect: { code: -0.1, holistic: 0.6 },
    wanted: "none",
  },
  {
    name: "mixed bloat (0 code, -0.40 holistic)",
    kind: "mixed",
    effect: { code: 0, holistic: -0.4 },
    wanted: "none",
  },
  { name: "judged-only null A/A", kind: "judged-only", effect: NONE, wanted: "none" },
  { name: "judged-only real gain", kind: "judged-only", effect: { code: 0, holistic: 0.4 }, wanted: "step" },
  { name: "judged-only mild gain", kind: "judged-only", effect: { code: 0, holistic: 0.2 }, wanted: "step" },
  { name: "judged-only bloat", kind: "judged-only", effect: { code: 0, holistic: -0.4 }, wanted: "none" },
];
const STEPS = [TIE_BREAK_STEP, JUDGE_STEP, 0.5] as const;
const SPREAD = { code: 0.08, vote: 0.35, tie: 0.15 };

function generator(seed: number) {
  let state = seed >>> 0;
  const uniform = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const normal = (sd: number) =>
    sd * Math.sqrt(-2 * Math.log(1 - uniform())) * Math.cos(2 * Math.PI * uniform());
  return { uniform, normal };
}
type Draw = ReturnType<typeof generator>;

function mirrored(draw: Draw, latent: number, bias: number): number {
  const pass = (slot: number) => {
    const seen = latent + slot * bias + draw.normal(SPREAD.vote);
    return seen > SPREAD.tie ? 1 : seen < -SPREAD.tie ? -1 : 0;
  };
  return (pass(1) + pass(-1)) / 2;
}

interface Setting {
  readonly scenario: Scenario;
  readonly mode: Mode;
  readonly step: number;
  readonly solves: number;
  readonly bias: number;
  readonly mixed: { readonly code: number; readonly judge: number };
}

function weightsFor({ scenario, mode, step, mixed }: Setting): JudgeWeights | null {
  if (scenario.kind === "verifiable") return null;
  if (scenario.kind === "judged-only") return { code: 0, judge: 1, step };
  return mode === "tiebreak"
    ? { code: mixed.code, judge: mixed.judge, step, tieBreak: true }
    : { code: mixed.code, judge: mixed.judge, step };
}

function taskPair(draw: Draw, setting: Setting, at: number): Paired {
  const { scenario, solves, bias } = setting;
  const base = 0.3 + 0.4 * draw.uniform();
  const clamp = (value: number) => Math.max(0, Math.min(1, value));
  const scores = (lift: number) =>
    Array.from({ length: solves }, () =>
      scenario.effect.saturated ? 1 : clamp(base + lift + draw.normal(SPREAD.code)),
    );
  const valid = Array.from({ length: solves }, () => true);
  const pair: Paired = {
    task: `t${String(at)}`,
    old: valid,
    fresh: valid,
    ...(scenario.kind === "judged-only"
      ? {}
      : {
          objective: {
            direction: "higher" as const,
            scale: "unit" as const,
            old: scores(0),
            fresh: scores(scenario.effect.code),
          },
        }),
  };
  const weights = weightsFor(setting);
  if (weights === null) return pair;
  const ids = (side: string) =>
    Array.from({ length: solves }, (_, index) => `${side}${String(at)}-${String(index)}`);
  const votes = judgedPairs(
    `c:${String(at)}`,
    { old: ids("o"), fresh: ids("f") },
    { old: valid, fresh: valid },
  ).map(([fresh, old]) => {
    const score = mirrored(draw, scenario.effect.holistic, bias);
    return { fresh, old, judge: score, holistic: score };
  });
  return { ...pair, judged: { weights, votes } };
}

function main(args: CommandArgs): number {
  const trials = args.int("trials") ?? 5000;
  const tasks = args.int("tasks") ?? 24;
  const solves = args.int("solves") ?? 2;
  const level = args.number("level") ?? DEFAULT_LEVEL;
  if (!(level > 0 && level < 1)) args.die("--level must be a number between 0 and 1");
  const modeRaw = args.value("mode") ?? "tiebreak";
  if (modeRaw !== "tiebreak" && modeRaw !== "weighted") args.die("--mode must be tiebreak or weighted");
  const testRaw = args.value("test") ?? "wilcoxon";
  if (testRaw !== "wilcoxon" && testRaw !== "sign") args.die("--test must be wilcoxon or sign");
  const mode: Mode = modeRaw;
  const method: StepTest = testRaw;
  const bias = args.number("bias") ?? 0.3;
  const draw = generator(args.int("seed") ?? 1);
  const [code = 1, judge = 1] = (args.value("weights") ?? "1:1").split(":").map(Number);
  const mixed = { code, judge };
  console.log(
    `${String(trials)} comparisons of ${String(tasks)} tasks at ${String(solves)} solves an arm, mode ${mode}, test ${method}, step at p <= ${String(level)}, primacy ${String(bias)}, mixed weights ${String(code)}:${String(judge)}\n`,
  );
  console.log(["scenario", "wanted", ...STEPS.map((step) => `step ${String(step)}`)].join("\t"));
  for (const scenario of SCENARIOS) {
    const steps = scenario.kind === "mixed" ? STEPS : [STEPS[0]];
    const rates = steps.map((step) => {
      let stepped = 0;
      for (let trial = 0; trial < trials; trial += 1) {
        const pairs = Array.from({ length: tasks }, (_, at) =>
          taskPair(draw, { scenario, mode, step, solves, bias, mixed }, at),
        );
        if (isSignificant(scored(pairs).differences, level, method)) stepped += 1;
      }
      return `${((100 * stepped) / trials).toFixed(2)}%`;
    });
    console.log([scenario.name, scenario.wanted, ...rates].join("\t"));
  }
  console.log(
    "\nJudged-only exams score unanimous swapped holistic votes at ±1 regardless of step; verifiable exams call no judge.",
  );
  return 0;
}

if (import.meta.main) await runCommand({ name: "simulate-scoring", usage: USAGE, options: OPTIONS }, main);
