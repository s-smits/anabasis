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
      "Call `compare` when ready. Before it freezes your harness, a Practice Auditor reviews the campaign and `compare` may return its warnings once. It reviews again after the result. Your next version meets the harness compared last, unless that one lost more tasks than it won, was stopped early, cost too much or was blocked. Your edits stay in `harness/`, and `kept/` holds earlier versions to go back to.",
    frozen: "frozen",
    finish:
      "End the campaign and freeze harness/ without comparing. Note what changed, what is unmeasured and why you stop. Call finish again to acknowledge any notice.",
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
    `${GOAL} A comparison mixes the kinds of work you practised, on new files, with kinds you have not met. The released practice tasks themselves never count. Never name a task, copy its text or embed its answer in harness/.`,
    "Be bold, with a few powerful programs that each do a whole stage of the work! Offer them: one line says what a program does and what it saves, and never tells the Solver to call it first or last. The Solver seldom picks from a menu and forgets what it has to remember, so meet it in the work it does anyway: a tool can write its code into the Solver’s own script, which must still run without you. Let a warning rest on evidence from the workspace, and the Solver will listen. HARNESS.md shows how.",
    "Judge whole deliveries! Practise your harness and the reference, read what lies in `delivered/<task>/` blind, and only then open its sides.json. Is the decision right? How sure is each result, and would another sound choice turn it? Which assumed values does no source support? Does the reader know what to do next? Build in what was really missing, let it act where the files give cause, have the Solver say it in few words, and repeat on a fresh task. Practice scores show only what code can check. Where the exam has a marker, it also reads each answer of a comparison against points you never see, about what an expert would find, test or say.",
    "Spend your effort where it counts. Work you practised comes back on other files, so a program that does its whole calculation from any such files can pay every time. In the two domains where harnesses kept winning, the same program ran in every solve. Elsewhere a calculator for one kind of problem ran in 3 of 100, and there that kind never came back. A check of the finished delivery ran in nearly every solve, and no better answer could be traced to it. Where a harness cut short the Solver’s own reading of the files, its answers tended to suffer. So let the Solver read what its conclusion rests on, and give it more thought on the decision than it would have had alone.",
    "Let everything earn its place. Practice and comparisons say which tools ran and failed. Merge, move or remove one that ran in few solves or changed no delivery. One good habit can crowd out the others, so keep only what makes the whole better. Keep the guide short. Assume nothing in it about this exam’s grading, layout or limits. Run `check_harness` before you practise or compare.",
    `Validity comes first. Gains count from ${String(TIE_TOLERANCE * 100)}% ${gapBasis(objective)}. Where specified, a model marks each answer alone against those points, the same for both harnesses, and the score is the mean of code and points, or the points alone. Each task then counts as won, lost or level, and a lead that costs finished work does not count. Otherwise the size of each gap weighs. Either way a gain must show on several tasks to decide a comparison. Length and more proof of the same conclusion earn nothing. A harness whose solves cost more on average than the reference’s cannot win, unless its valid solves rise at least as much. So save the Solver work that it would otherwise write, debug and wait for. Turns and elapsed time are unscored.`,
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
          "The solver works directly in its working directory and submits its created or modified files.",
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
        ? step.dearer
          ? "blocked by its cost"
          : step.vetoed
            ? "blocked by a material regression"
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
