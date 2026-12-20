import type { FileManifest } from "../kernel/answer-files.ts";
import { isNumber, type JsonObject } from "../meta/json-shape.ts";
import { mean } from "../meta/tally.ts";
import { gapBasis, type ObjectiveRule, TIE_TOLERANCE } from "../kernel/compare.ts";
import { type Contract, objectiveLine } from "../kernel/contract.ts";
import { clockText } from "../meta/clock.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { compareCodeUnits } from "../meta/stable-json.ts";
import { plural } from "../meta/text.ts";
import type { Limits } from "../kernel/condition.ts";
import { short } from "../campaign/move.ts";
import { validTotals } from "../campaign/comparison.ts";
import {
  type CampaignStep,
  isTalliedComparison,
  type PracticeFail,
  type SideMean,
} from "../campaign/summary.ts";
import { INSTALLER_NOTE, type NetworkReach } from "../tools/command.ts";

interface Past {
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
      "The Examiner and Practice Auditor may send one-way suggestions. Call `compare` when ready. Edits remain in `harness/` after an inconclusive comparison, so build on an ahead near-miss or revert changes that fell behind. The host manages tasks, practice releases and promotions.",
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
  ` Runs in your home (harness/, opening.md, HARNESS.md, kept/ and read-only shared/ with contract.json, resources.json and practice/; only harness/ is frozen). ${
    network === "unreached"
      ? "No network access."
      : `Network reachable for installs under harness/.toolchain.${INSTALLER_NOTE[network]}`
  } Each command starts in home (cd does not persist). Write to home or $TMPDIR (never /tmp); no repository/private access; background jobs end on return.`;

export function systemPrompt(modePrompts: ModePrompts, objective?: ObjectiveRule): string {
  return [
    "Build the harness for Anabasis to equip a separate solver on unfamiliar tasks within its time and turn limits. You own `harness/`: native tools, libraries, reference material, pre-submit hook and guide.",
    "Which work does the Solver keep rebuilding, or doing confidently but incorrectly? Try a reusable change on released work and compare it with the incumbent. Keep it when the evidence supports it. When one calculation feeds the next, expose importable functions alongside any native tool.",
    "Define each tool once in `agent/tools-spec.json`; native calls and CLI pass the same JSON to `.toolchain/bin/<name>`. Give closed choices a string enum. Run `check_harness`, then test a real call and a plausible typo in shell or practice (`HARNESS.md`). For a submission hook, test an immediate, damaged and unrelated file. Before freezing, remove assumptions about the current exam’s grading, layout and limits from the guide.",
    'Use `read_trace` on contrasting practice cases to see what a tool saved, whether warnings helped and where recurring time or tokens go. Unused tools may be a poor fit. Compare with `under: "reference"`; single solves are noisy.',
    `${GOAL} Released practice families are permanently closed to held-out evaluation. Never name a task, copy its text or embed its answer in harness/.`,
    `Validity comes first. Code gains count from ${String(TIE_TOLERANCE * 100)}% ${gapBasis(objective)}. Where specified, unanimous judgements in both orders break code ties or decide prose comparisons. Cost, turns and elapsed time are unscored; save time and tokens by removing repeated work without sacrificing accuracy or verification.`,
    [modePrompts.closing, `Ending via finish or limits leaves harness/ ${modePrompts.frozen}.`]
      .filter((sentence) => sentence !== "")
      .join(" "),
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
  const minutes = (seconds: number) => String(Math.floor(seconds / 60));
  const active = `${minutes(used.seconds)} of ${plural(Number(minutes(limits.wallSeconds)), "minute")} active`;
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
    `Public rules of the domain:\n${contract.rules.map((rule) => `- ${rule.id}: ${rule.statement}`).join("\n") || "(none)"}`,
    ...(contract.conventions === "" ? [] : [`Conventions: ${contract.conventions}`]),
    `Scope: ${contract.scope}`,
    ...(contract.objective === undefined ? [] : [`Objective: ${objectiveLine(contract.objective)}`]),
    contract.answerFormat === undefined
      ? "The solver works directly in its working directory and submits its created or modified files (no answer.json schema)."
      : `The solver's answer follows this schema: ${capturedJsonStringify(contract.answerFormat)}`,
    contract.answerFormat === undefined
      ? "Any public domain resources in shared/resources.json are appended to INSTRUCTION.md in every solve's working directory."
      : "The public resources every solve's home holds under public/resources/ are in shared/resources.json.",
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

const READINGS = new Map(
  Object.entries({
    step: "significant",
    "no-step": "inconclusive",
    regressed: "inconclusive: regressed on tasks from earlier comparisons",
    narrow: "inconclusive: all wins and losses came from a single family",
    "below-starter": "inconclusive: failed to beat the Starter Pack",
    "starter-unread": "significant (not yet confirmed against the Starter Pack)",
  }),
);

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

function meanSolve({ billed, turns, seconds }: SideMean): string {
  const time = seconds === null ? "time unavailable" : `${seconds.toFixed(1)}s`;
  return `$${billed.toFixed(2)} / ${turns.toFixed(1)} turns / ${time}`;
}

export function formatComparisonHistory(
  steps: readonly CampaignStep[],
  programUsage?: ReadonlyMap<string, string>,
): string[] {
  return steps.flatMap((step) => {
    if (!isTalliedComparison(step)) return [];
    const baseReading = READINGS.get(step.reading);
    if (baseReading === undefined) return [];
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
    const valid =
      step.valid === null ? null : { fresh: validTotals(step.valid.fresh), old: validTotals(step.valid.old) };
    const decided =
      step.carried === null
        ? []
        : (["validity", "code", "judge"] as const).flatMap((by) => {
            const [w, l] = step.carried?.[by] ?? [0, 0];
            return w > 0 || l > 0 ? [`${by} +${String(w)}/-${String(l)}`] : [];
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
        valid !== null &&
          valid.fresh.total > 0 &&
          valid.old.total > 0 &&
          `Valid solves: candidate ${String(valid.fresh.passed)}/${String(valid.fresh.total)} vs reference ${String(valid.old.passed)}/${String(valid.old.total)}.`,
        step.repeat !== null &&
          step.repeat.tasks > 0 &&
          step.tasks > 0 &&
          `${String(step.repeat.tasks)} of ${String(step.tasks)} drawn tasks also appeared in ${step.repeat.with}.`,
        decided.length > 0 && `Decided by: ${decided.join(", ")}.`,
        fails.length > 0 && `Candidate fails: ${fails.join(", ")}.`,
        step.means !== null &&
          `Mean solve: ${meanSolve(step.means.fresh)} vs reference ${meanSolve(step.means.old)}.`,
        usage !== undefined && usage,
      ]
        .filter(Boolean)
        .join(" "),
    ];
  });
}

const cappedList = (items: readonly string[]): string =>
  items.slice(0, 4).join(", ") + (items.length > 4 ? `, +${String(items.length - 4)} more` : "");

export function replicateDivergence(
  replicates: readonly { readonly passed: boolean; readonly files: readonly FileManifest[] }[],
): string {
  const total = replicates.length;
  if (total < 2) return "";
  const passed = replicates.filter((row) => row.passed).length;
  const byPath = Map.groupBy(
    replicates.flatMap((row) => [...new Set(row.files.map((file) => file.path))]),
    (path) => path,
  );
  const partial = [...byPath.keys()].toSorted(compareCodeUnits).flatMap((path) => {
    const count = byPath.get(path)?.length ?? 0;
    return count < total ? [`${path} (${String(count)}/${String(total)})`] : [];
  });
  const parts = [
    ...(passed > 0 && passed < total ? [`outcome split (${String(passed)}/${String(total)} passed)`] : []),
    ...(partial.length > 0 ? [`files omitted in some rollouts: ${cappedList(partial)}`] : []),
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
  for (const key of ["turns", "seconds"]) {
    const values = arms.map((rows) => rows.map((r) => r[key]));
    if (!values.every((row) => row.every(isNumber))) continue;
    const means = values.map((row) => mean(row));
    parts.push(`mean ${key} ${means.map((n) => n?.toFixed(1)).join(" vs ")}`);
  }
  return ` ${parts.join("; ")}.`;
}
