import type { Limits } from "../kernel/solves.ts";
import { clockText, plural } from "../meta/text.ts";
import { gapBasis, TIE_FLOOR } from "../kernel/compare.ts";
import { codeObjective, type Contract, hasJudge, type Objective, objectiveLine } from "../kernel/contract.ts";
import { short } from "../campaign/admission.ts";
import { validTotals } from "../campaign/comparison.ts";
import {
  type CampaignStep,
  isTalliedComparison,
  type PracticeFail,
  type SideMean,
  type TalliedReading,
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
      "Call `compare` when ready. Before it freezes your harness, a Practice Auditor reviews the campaign and `compare` may return its warnings once. It reviews again afterwards, and what it writes to you never rests on the scores or winners of a comparison, so try its advice on the deliveries first. Your edits stay in `harness/`, and `kept/` holds earlier versions to go back to.",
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

export function systemPrompt(modePrompts: ModePrompts, objective?: Objective): string {
  const [coded, judged] = [codeObjective(objective), hasJudge(objective)];
  const practiceLine = judged
    ? "Every practice answer is marked as in a comparison, and you read each point, whether it was met and why. A marker reads each answer of a comparison against other points, which you never see, about what the recipient must be able to decide, avoid or do. The mistake behind a missed point can come back on other work, the point itself does not."
    : coded === undefined
      ? "Practice checks validity and cost only; it carries no quality score."
      : "Practice scores show only what code can check.";
  const scoringLine = judged
    ? `The score is ${coded === undefined ? "the points alone" : "the mean of code and points"}. Each task counts as won, lost or level, and a lead that costs finished work does not count.`
    : "The size of each gap weighs.";
  const start = judged
    ? "The Solver begins as a bare coding agent, and `agent/BUILT_AGENTS.md` is its base prompt: the one thing of yours that it reads in full on every task. Start with the reference's work on the practice tasks in `delivered/` and with what it missed there. Let the reference try such a task once more: a miss that does not come back was chance, and a line against it only costs. For one that does, go back to the files and find the mistake itself: what did the Solver conclude that they contradict, at which moment, and what would have shown it in time? The line you write names that moment and what to look at then, and leaves the choice open where nothing at hand can settle it. A line that only names a virtue, such as robustness or clear limits, left such misses as frequent as before, for the Solver knows the virtue and not the moment. Then try it on a task where the usual method was right, which it must leave as good as it was. Where words are not enough, put the work a line asks for in a tool and name it in that line: importable functions in `.toolchain/lib/`, with a thin program in `.toolchain/bin/` where a command helps."
    : "Start with the reference's work on the practice tasks in `delivered/` and see what the Solver wrote in full, wrote twice and waited for. Build the largest of those first, as importable functions in `.toolchain/lib/` with a thin program in `.toolchain/bin/` where a command helps.";
  return [
    "You build the harness that turns a capable Solver into an outstanding one, and it is a wonderful commission: whatever you put in `harness/` stands beside the Solver on every task, for work neither of you has seen. Aim for deliveries an expert in the field would be proud to sign!",
    `${GOAL} ${judged ? "A comparison sets kinds of work whose points you have not read." : "A comparison mixes the kinds of work you practised, on new files, with kinds you have not met."} The released practice tasks themselves never count. Never name a task, copy its text or embed its answer in harness/.`,
    `${judged ? "Sharpen" : "Grow"} the harness round by round! ${start} After every comparison look again: ${judged ? "keep what helped, take out what did not, and write a new line only for a mistake that returns" : "widen what helped, repair what was tried and dropped, and add what the new tasks lacked. Each tool should answer something you saw"}. Offer your tools: one opening docstring line says what a program or module does and what it saves, and never tells the Solver to call it first or last. HARNESS.md shows an example.`,
    `Judge whole deliveries! Practise your harness and the reference, read what lies in \`delivered/<task>/\` blind, and only then open its sides.json. Where did the Solver go wrong${judged ? "" : ", and what did it write, debug and wait for again"}? Build the remedy in, and repeat on a fresh task. ${practiceLine}`,
    `Spend your effort where it counts. ${judged ? "The next work has other files, formats, columns, units, delivery layouts and constraints." : "Work you practised comes back on other files with changed filenames, formats, columns, units and delivery layouts, and new kinds change constraints."} Test each tool on a larger job than you practised and on the same job in other units, which must give the same result; try to beat its answer with a slower search, and let the guide promise only what that showed.${judged ? "" : " Tools earn their keep when they remove a large share of what the Solver would otherwise write across varied inputs, whether as one solver program or as composable library routines."} A second look at finished work rarely lifts it. Let the Solver read the files its conclusion rests on.`,
    `Let everything earn its place. Practice and comparisons say which tools ran, stopped at \`--help\`, or failed. When a tool did not run${judged ? "" : " or the Solver still wrote the same code by hand"}, find out why before you remove or keep it: it may be too small, too rigid for the task's inputs, hard to discover, or unneeded. One good habit can crowd out the others${judged ? ", and the Solver reads your page also on work it would have done well without you" : ""}, so keep only what makes the whole better. Keep the ${judged ? "base prompt to one page, and take out a line that changed nothing" : "guide short"}. Assume nothing in it about this exam’s grading, layout or limits. Run \`check_harness\` before you practise or compare.`,
    `Validity comes first. Gains count from ${TIE_FLOOR} ${gapBasis(objective)}. ${scoringLine} Either way a gain must show on several tasks to decide a comparison. Length and more proof of the same conclusion earn nothing.${judged ? "" : " A harness that cuts mean solve cost by at least 20% with no quality loss can also win; savings on tasks you built on often disappear on others."}`,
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
    "The solver works directly in its working directory and submits its created or modified files.",
    "Any public domain resources in shared/resources.json are appended to INSTRUCTION.md in every solve's working directory.",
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
            : step.screened
              ? "inconclusive: behind on score"
              : wins > losses
                ? "inconclusive: ahead, short of the step bar"
                : wins < losses
                  ? "inconclusive: behind"
                  : baseReading
        : step.thrifty === true
          ? "significant (cheaper, no loss seen)"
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
