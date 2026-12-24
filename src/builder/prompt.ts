import type { Limits } from "../kernel/solves.ts";
import type { FileManifest } from "../kernel/answer-files.ts";
import { isNumber, type JsonObject } from "../meta/json-shape.ts";
import { clockText, mean, plural, shortList } from "../meta/text.ts";
import { gapBasis, type ObjectiveRule, TIE_TOLERANCE } from "../kernel/compare.ts";
import { type Contract, objectiveLine } from "../kernel/contract.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { compareCodeUnits } from "../meta/digest.ts";
import { short } from "../campaign/admission.ts";
import { validTotals } from "../campaign/comparison.ts";
import {
  type CampaignStep,
  isTalliedComparison,
  type PracticeFail,
  type SideMean,
  type TalliedReading,
  tokensWritten,
} from "../campaign/summary.ts";
import { INSTALLER_NOTE, type NetworkReach } from "../tools/command.ts";

interface Past {
  readonly brief: string | null;
  readonly start: string;
  readonly fails: readonly string[];
  readonly comparisons: readonly string[];
}

export interface Solver {
  readonly model: string;
  readonly effort: string;
}

interface SessionLimits {
  readonly wallSeconds: number;
  readonly turns: number;
  readonly practiceSolves: number;
  readonly sharedBudget?: boolean;
  readonly solver: Solver;
  readonly solve: Pick<Limits, "wallSeconds" | "modelTurns">;
}

const GOAL =
  "Anabasis compares your harness with the reference on held-out tasks using the same solver and limits.";

export interface ModePrompts {
  readonly closing: string;
  readonly frozen: string;
  readonly finish: string;
  readonly broken: { readonly unpractised: string; readonly practised: string };
}

export const MODE_PROMPTS: Readonly<Record<"host" | "builder", ModePrompts>> = {
  host: {
    closing: "",
    frozen: "frozen and measured",
    finish:
      "End the session and freeze harness/ for measurement. State what changed and why. Call finish again to acknowledge any notice.",
    broken: {
      unpractised: "no harness of this session is measured",
      practised: "the harness your last practice solve ran is measured in its place",
    },
  },
  builder: {
    closing:
      "Call `compare` when ready. Before it freezes your harness, a Practice Auditor reviews the campaign and `compare` may return its warnings once. It reviews again after the result. After an inconclusive comparison, your edits remain in `harness/` to build on or revert.",
    frozen: "frozen",
    finish:
      "End this conversation and freeze harness/ without comparing. Note what changed, what is unmeasured and next steps. Call finish again to acknowledge any notice.",
    broken: {
      unpractised: "no harness of this session is kept",
      practised: "the harness your last practice solve ran is kept in its place",
    },
  },
};

export interface Used {
  readonly turns: number;
  readonly seconds: number;
  readonly practiceLeft: number;
  readonly dollarsLeft?: number | undefined;
  readonly reserve?: number | undefined;
}

export function workingLine(harness: string | Error | null, coverage: string): string {
  if (harness === null) return "Working revision unknown without a live workspace.";
  if (harness instanceof Error) return "harness/ does not open as it stands. Run check_harness for details.";
  return `Working harness ${short(harness)}: ${coverage}.`;
}

export const sandboxNotice = (network: NetworkReach): string =>
  ` Runs in your home (harness/, opening.md, HARNESS.md, kept/, read-only delivered/ with the work of practice solves, and read-only shared/ with contract.json, resources.json and practice/; only harness/ is frozen). ${
    network === "unreached"
      ? "No network access."
      : `Network reachable for installs under harness/.toolchain.${INSTALLER_NOTE[network]}`
  } Each command starts in home (cd does not persist). Write to home or $TMPDIR (never /tmp); no repository/private access; background jobs end on return.`;

export function systemPrompt(modePrompts: ModePrompts, objective?: ObjectiveRule): string {
  return [
    "You build the harness that turns a capable Solver into an outstanding one, and it is a wonderful commission: whatever you put in `harness/` stands beside the Solver on every task, for work neither of you has seen. Aim for deliveries an expert in the field would be proud to sign!",
    `${GOAL} A comparison mixes new tasks of the kinds you practised with kinds you have not seen. Released practice tasks never count. Never name a task, copy its text or embed its answer in harness/.`,
    "Be bold, with a few powerful tools that each take a whole stage off the Solver’s hands. It seldom picks from a menu and forgets what it has to remember, so bring the harness to a moment it reaches anyway. `start` points to files and open questions before the first turn and leaves the conclusions to the Solver, `after_command` looks at each change, `before_submit` looks once at the end, and a tool can write its code into the Solver’s own script, which must still run without you. Speak only on evidence from the workspace and stay silent on sound work, and the Solver will listen. HARNESS.md shows how.",
    "Judge whole deliveries, and give the finishing of them a place where it always runs! Set what the reference delivered beside what an expert would sign. Is the decision right? How sure is each result, and would another sound choice turn it? Which assumed values does no source support? Does the reader know what to do next? Build in what was really missing, let it act where the files give cause, and have the Solver say it in few words. One good habit can crowd out the others, so keep only what makes the whole better.",
    "Know what better looks like before you build. First write tests of the work, from a request and its files alone: what would an expert tick off, and what would lead the reader to a wrong decision? Keep them in `tests/` in your home. Practise your harness and the reference, score the deliveries in `delivered/<task>/` blind, and only then open its sides.json. Improve what fails and repeat on a fresh task. Price the decision itself, on past or held-back cases: marks for wording reward a confident wrong report. If your tests cannot tell good work from poor, sharpen them first. Practice scores show only what code can check, while in a comparison a marker also reads each answer against points you never see, about what an expert would find, test or say. Your tests are how you get there first.",
    "Let everything earn its place. Practice and comparisons say which tools and hooks ran, spoke and failed. Merge, move or remove one that ran in few solves or changed no delivery. A hook runs in nearly every solve, so its count proves nothing: keep it where blind-scored deliveries are better with it. Keep the guide short, with a trigger in every rule: when you see this, do that. Assume nothing in it about this exam’s grading, layout or limits. Run `check_harness` after each change.",
    `Validity comes first. Code gains count from ${String(TIE_TOLERANCE * 100)}% ${gapBasis(objective)}. Where specified, a model marks each answer alone against those points, the same for both harnesses, and the score is the mean of code and points. Every task counts by the size of its gap, so a gain must show on several tasks to decide a comparison. Length and more proof of the same conclusion earn nothing. Cost, turns and elapsed time are unscored; save time and tokens by removing repeated work without sacrificing accuracy or verification.`,
    `${modePrompts.closing} Ending via finish or limits leaves harness/ ${modePrompts.frozen}.`.trim(),
  ].join("\n\n");
}

const budgetClause = (used: Used): string =>
  used.dollarsLeft === undefined
    ? `${plural(used.practiceLeft, "practice solve")} left`
    : `$${used.dollarsLeft.toFixed(2)} campaign budget left${used.reserve === undefined ? "" : ` ($${String(used.reserve)} reserve/solve)`}`;

export function usedLine(used: Used, limits: Pick<SessionLimits, "wallSeconds" | "turns">): string {
  const active = `${clockText(used.seconds)} of ${clockText(limits.wallSeconds)} active`;
  return `[Session: turn ${String(used.turns + 1)} of ${String(limits.turns)}, ${active}, ${budgetClause(used)}]`;
}

export function continuation(
  used: Used,
  limits: Pick<SessionLimits, "wallSeconds" | "turns">,
  working: string,
  modePrompts: ModePrompts,
): string {
  const minutes = (seconds: number) => Math.floor(seconds / 60);
  const active = `${String(minutes(used.seconds))} of ${plural(minutes(limits.wallSeconds), "minute")} active`;
  return [
    `You have not called finish, and the session goes on: ending a turn does not end it. It ends when you call finish or at its limits, and what harness/ holds then is ${modePrompts.frozen}.`,
    GOAL,
    `This session so far: ${String(used.turns)} of ${plural(limits.turns, "turn")}, ${active}, ${budgetClause(used)}. ${working}`,
    "opening.md in your home holds the current opening record.",
  ].join("\n\n");
}

export function measuredClause(name: () => string, measures: readonly string[] = []): string {
  return measures.length === 0 ? "" : `, ${name()} against the author's answer: ${measures.join(", ")}`;
}

export function firstMessage(
  contract: Contract,
  listed: readonly string[],
  limits: SessionLimits,
  past: Past,
): string {
  return [
    ...(past.brief === null
      ? []
      : [
          `The operator's brief, from which the Examiner also wrote the exam (the public rules below govern scoring):\n${past.brief}`,
        ]),
    `Public rules of the domain:\n${contract.rules.map((rule) => `- ${rule.id}: ${rule.statement}`).join("\n") || "(none)"}`,
    ...(contract.conventions === "" ? [] : [`Conventions: ${contract.conventions}`]),
    `Scope: ${contract.scope}`,
    ...(contract.objective === undefined ? [] : [`Objective: ${objectiveLine(contract.objective)}`]),
    ...(contract.answerFormat === undefined
      ? [
          "The solver works directly in its working directory and submits its created or modified files (no answer.json schema).",
          "Any public domain resources in shared/resources.json are appended to INSTRUCTION.md in every solve's working directory.",
        ]
      : [
          `The solver's answer follows this schema: ${capturedJsonStringify(contract.answerFormat)}`,
          "The public resources every solve's home holds under public/resources/ are in shared/resources.json.",
        ]),
    past.start,
    `Practice tasks, each one's public part in shared/practice/<task>.json:\n${listed.join("\n") || "(none)"}`,
    ...(past.fails.length === 0
      ? []
      : [`Failed practice solves, oldest first. Use read_trace to inspect them:\n${past.fails.join("\n")}`]),
    ...(past.comparisons.length === 0
      ? []
      : [`Comparisons so far, on tasks you are not shown:\n${past.comparisons.join("\n")}`]),
    `The solver your harness is measured with is ${limits.solver.model} at ${limits.solver.effort} effort. Each of its solves, in practice and in a comparison, has ${plural(Math.round(limits.solve.wallSeconds / 60), "minute")} and ${limits.solve.modelTurns === undefined ? "its model turns unlimited" : plural(limits.solve.modelTurns, "model turn")}.`,
    limits.sharedBudget === true
      ? `This session has up to ${plural(limits.practiceSolves, "practice solve")} at the current shared campaign budget, ${plural(Math.round(limits.wallSeconds / 60), "minute")} active and ${plural(limits.turns, "turn")}.`
      : `This session has ${plural(limits.practiceSolves, "practice solve")}, ${plural(Math.round(limits.wallSeconds / 60), "minute")} and ${plural(limits.turns, "turn")}.`,
  ].join("\n\n");
}

const READINGS: Readonly<Record<TalliedReading, string>> = {
  step: "significant",
  "no-step": "inconclusive",
  regressed: "inconclusive: regressed on tasks from earlier comparisons",
  narrow: "inconclusive: all wins and losses came from a single family",
  "below-starter": "inconclusive: failed to beat the Starter Pack",
  "starter-unread": "significant (not yet confirmed against the Starter Pack)",
};

export function formatPracticeFailures(
  fails: readonly PracticeFail[],
  tasks: ReadonlyMap<string, string>,
): string[] {
  return fails.flatMap((fail) => {
    const task = tasks.get(fail.task);
    if (task === undefined) return [];
    return [
      `- ${fail.solve}, ${task}, harness ${short(fail.harness)}: fail${fail.kind === null ? "" : ` (${fail.kind})`}.`,
    ];
  });
}

function meanSolve({ billed, turns, seconds, written }: SideMean): string {
  const time = seconds === null ? "time unavailable" : `${seconds.toFixed(1)}s`;
  const wrote = written === null ? "" : ` / ${written.toFixed(0)} tokens written`;
  return `$${billed.toFixed(2)} / ${turns.toFixed(1)} turns / ${time}${wrote}`;
}

export function formatComparisonHistory(
  steps: readonly CampaignStep[],
  programUsage?: ReadonlyMap<string, string>,
): string[] {
  return steps.flatMap((step) => {
    if (!isTalliedComparison(step)) return [];
    const baseReading = READINGS[step.reading];
    const { wins, losses, ties } = step.tally;
    const reading =
      step.reading === "no-step"
        ? step.vetoed
          ? "blocked by material validity or code regression"
          : wins > losses
            ? "inconclusive: ahead, short of the step bar"
            : wins < losses
              ? "inconclusive: behind"
              : baseReading
        : baseReading;
    const tasks = plural(wins + losses + ties, "task");
    const held =
      step.modelTurns === null
        ? ""
        : `, each solve held to ${plural(step.modelTurns, "turn")} of the solver's`;
    const valid = step.valid && { fresh: validTotals(step.valid.fresh), old: validTotals(step.valid.old) };
    const decided = (["validity", "code", "judge"] as const).flatMap((by) => {
      const [w, l] = step.carried?.[by] ?? [0, 0];
      return w + l > 0 ? [`${by} +${String(w)}/-${String(l)}`] : [];
    });
    const fails = Object.entries(step.candidateFails)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([kind, count]) => `${String(count)} ${kind}`);
    const usage = programUsage?.get(step.id);
    return [
      [
        `- Candidate ${short(step.fresh)} against reference ${short(step.old)} over ${tasks}${held}: ${String(wins)} won, ${String(losses)} lost, ${String(ties)} tied (${reading}${step.screened ? ", screened early after stage 1" : ""}).`,
        step.validity !== null &&
          `Validity differed on ${step.validity === 0 ? "none" : String(step.validity)} of the ${tasks}.`,
        valid &&
          `Valid solves: candidate ${String(valid.fresh.passed)}/${String(valid.fresh.total)} vs reference ${String(valid.old.passed)}/${String(valid.old.total)}.`,
        decided.length > 0 && `Decided by: ${decided.join(", ")}.`,
        fails.length > 0 && `Candidate fails: ${fails.join(", ")}.`,
        step.means !== null &&
          `Mean solve: ${meanSolve(step.means.fresh)} vs reference ${meanSolve(step.means.old)}.`,
        usage,
      ]
        .filter(Boolean)
        .join(" "),
    ];
  });
}

export function replicateDivergence(
  replicates: readonly { readonly passed: boolean; readonly files: readonly FileManifest[] }[],
): string {
  const total = replicates.length;
  const passed = replicates.filter((row) => row.passed).length;
  const byPath = Map.groupBy(
    replicates.flatMap((row) => [...new Set(row.files.map((file) => file.path))]),
    (path) => path,
  );
  const partial = [...byPath]
    .filter(([, { length }]) => length < total)
    .toSorted(([a], [b]) => compareCodeUnits(a, b))
    .map(([path, { length }]) => `${path} (${String(length)}/${String(total)})`);
  const parts = [
    ...(passed > 0 && passed < total ? [`outcome split (${String(passed)}/${String(total)} passed)`] : []),
    ...(partial.length > 0 ? [`files omitted in some rollouts: ${shortList(partial, 4)}`] : []),
  ];
  return parts.length === 0
    ? ""
    : `Replicate divergence (${plural(total, "solve")}): ${parts.join("; ")}. Compare rollouts with read_trace to catch omitted requirements or inconsistent steps.`;
}

export function passingComparison(
  candidate: readonly JsonObject[],
  reference: readonly JsonObject[],
): string {
  if (candidate.length === 0 || reference.length === 0) return "";
  const arms = [candidate, reference];
  const parts = [
    `Passing solves (candidate vs reference): ${String(candidate.length)} vs ${String(reference.length)}`,
  ];
  const measures = {
    turns: (end: JsonObject) => end.turns,
    seconds: (end: JsonObject) => end.seconds,
    "tokens written": tokensWritten,
  };
  for (const [name, read] of Object.entries(measures)) {
    const values = arms.map((rows) => rows.map(read));
    if (!values.every((row) => row.every(isNumber))) continue;
    const means = values.map((row) => mean(row));
    parts.push(`mean ${name} ${means.map((n) => n?.toFixed(1)).join(" vs ")}`);
  }
  return ` ${parts.join("; ")}.`;
}
