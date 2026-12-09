import { GAP_FLOOR, gapBasis, type ObjectiveRule } from "../kernel/compare.ts";
import { type Contract, hasJudge, objectiveLine } from "../kernel/contract.ts";
import { clockText } from "../meta/clock.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { plural } from "../meta/text.ts";
import type { Limits } from "../kernel/condition.ts";
import { short } from "../campaign/move.ts";
import { validTotals } from "../campaign/comparison.ts";
import type { Campaign, Handover, PracticeFail } from "../campaign/summary.ts";
import { INSTALLER_TOLD, type NetworkReach } from "../tools/command.ts";
import { MEMORY_FILE, MEMORY_LIMIT } from "./memory.ts";
import type { Built } from "./session.ts";

interface TaskPractice {
  readonly solves: readonly string[];
  readonly passed: number;
  readonly measures?: readonly string[];
}

export interface Listed extends TaskPractice {
  readonly taskId: string;
  readonly family: string;
  readonly left: boolean;
  readonly reference?: TaskPractice & { readonly digest: string };
}

interface Past {
  readonly start: string;
  readonly fails: readonly string[];
  readonly comparisons: readonly string[];
  readonly memory: string;
}

export interface Solver {
  readonly model: string;
  readonly effort: string;
}

interface SessionLimits {
  readonly wallSeconds: number;
  readonly turns: number;
  readonly practiceSolves: number;
  readonly solver: Solver;
  readonly solve: Pick<Limits, "wallSeconds" | "modelTurns">;
}

const GOAL =
  "Your harness is measured against a reference harness on hidden held-out tasks under identical solver and limits.";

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
      "Call compare when ready to measure harness/ against the reference; the host handles task supply, promotions and practice releases automatically.",
    frozen: "frozen",
    finish:
      "End this conversation and freeze harness/ without comparing. Note what changed, what is unmeasured and next steps. Call finish again to acknowledge any notice.",
    broken: {
      unpractised: "no harness of this session is kept",
      practised: "the harness your last practice solve ran is kept in its place",
    },
  },
};

const HANDOVER = `The next session starts in a fresh home reading only ${MEMORY_FILE} (plain file, newest-first up to ${String(MEMORY_LIMIT)} characters). Update it before calling finish.`;

export interface Used {
  readonly turns: number;
  readonly seconds: number;
  readonly practiceLeft: number;
  readonly practised: string | null;
  readonly dollarsLeft?: number | undefined;
}

function tried(harness: string | Error, practice: "counted" | "uncounted"): string {
  if (harness instanceof Error) return "harness/ does not open as it stands: check_harness says why.";
  if (practice === "counted") return "harness/ has counted practice results under its exact current digest.";
  return "harness/ has no counted practice result as it stands.";
}

export const shellWalls = (network: NetworkReach): string =>
  ` Runs in your home (harness/, practice/, opening.md, resources.json, HARNESS.md, kept/; only harness/ is frozen). ${
    network === "unreached"
      ? "No network access."
      : `Network reachable for installs under harness/.toolchain.${INSTALLER_TOLD[network]}`
  } Write to home or $TMPDIR (never /tmp); no repository/private access; background jobs end on return.`;

export function systemPrompt(modePrompts: ModePrompts, objective?: ObjectiveRule): string {
  return [
    "You are the Builder. Build and refine a Built Harness (programs and operating guide) for a separate solving model in one domain. The host owns verification, acceptance and scoring.",
    `${GOAL} Measured tasks include unseen families; never name a task, copy its text or embed its answer in harness/.`,
    [
      'Aim for decisive, general capability gains over the reference—not marginal prose tweaks or checklists the solver already knows. Use practice tasks (`practice`, including `under: "reference"`) and `read_trace(solve, file=...)` to diagnose recurring structural failure modes across traces and delivered files; single solves are noisy, and narrow practice-fitted recipes fail to transfer.',
      "Install or write general domain tools under `harness/.toolchain/`—deep, reusable, self-verifying engineering leverage operating directly on plain workspace paths (workspace/schema auditors, robust domain solvers and diagnostic modules, independent cross-artifact verifiers that reopen every delivered file to check computed values, denominators, uncertainty calibration, and cross-file agreement) that transfer verbatim outside this campaign—and keep `harness/agent/BUILT_AGENTS.md` lean and situational (detailed reference notes belong under `.toolchain/docs/` for on-demand reading). See `HARNESS.md` for layout and portability. When incremental tweaks plateau, redesign `.toolchain/` boldly from first principles, `kept/`, or starter; the solver always decides what it writes and submits.",
    ].join("\n"),
    `Comparisons pair candidate vs reference: validity first, then objective gains >= ${String(GAP_FLOOR * 100)}% ${gapBasis(objective)} (with swapped pairwise judging breaking valid ties when declared). Cost and turns are unscored, and each arm's mean solve cost and turns are reported alongside each reading; every guide line enters every solve's context. Timeouts, turn-limit expiry or malformed flags count as fails; check-defect fails are excluded.`,
    "Use read, edit and write with paths relative to home (e.g. harness/agent/BUILT_AGENTS.md), and bash for everything else.",
    [modePrompts.closing, `Ending via finish or limits leaves harness/ ${modePrompts.frozen}.`]
      .filter((sentence) => sentence !== "")
      .join(" "),
  ].join("\n\n");
}

export function usedLine(used: Used, limits: Pick<SessionLimits, "wallSeconds" | "turns">): string {
  const budget =
    used.dollarsLeft === undefined
      ? `${clockText(used.seconds)} of ${clockText(limits.wallSeconds)} used, ${plural(used.practiceLeft, "practice solve")} left`
      : `${clockText(used.seconds)} elapsed, $${used.dollarsLeft.toFixed(2)} campaign budget left`;
  return `[Session: turn ${String(used.turns + 1)} of ${String(limits.turns)}, ${budget}${used.practised === null ? ", no practice solve has run harness/" : ""}]`;
}

export function continuation(
  used: Used,
  limits: Pick<SessionLimits, "wallSeconds" | "turns">,
  harness: string | Error,
  modePrompts: ModePrompts,
  practice: "counted" | "uncounted",
): string {
  const minutes = (seconds: number) => String(Math.floor(seconds / 60));
  const budget =
    used.dollarsLeft === undefined
      ? `${minutes(used.seconds)} of ${plural(Number(minutes(limits.wallSeconds)), "minute")} used, ${plural(used.practiceLeft, "practice solve")} left`
      : `${minutes(used.seconds)} min elapsed, $${used.dollarsLeft.toFixed(2)} campaign budget left`;
  return [
    `You have not called finish, and the session goes on: ending a turn does not end it. It ends when you call finish or at its limits, and what harness/ holds then is ${modePrompts.frozen}.`,
    `The goal, unchanged: ${GOAL}`,
    `This session so far: ${String(used.turns)} of ${plural(limits.turns, "turn")} and ${budget}. ${tried(harness, practice)}`,
    "opening.md in your home holds the current opening record.",
  ].join("\n\n");
}

export function measuredClause(name: () => string, measures: readonly string[] = []): string {
  return measures.length === 0 ? "" : `, ${name()} against the author's answer: ${measures.join(", ")}`;
}

export function firstMessage(
  contract: Contract,
  tasks: readonly Listed[],
  told: SessionLimits,
  past: Past,
): string {
  const judged = hasJudge(contract.objective);
  const label = judged ? "the code objective" : "the objective";
  const names = judged ? [] : [contract.objective?.quantity ?? ""];
  const name = () => names.shift() ?? label;
  const listed = tasks.map(({ taskId, family, solves, passed, measures, left, reference }) => {
    if (left) {
      return `- ${taskId} (family ${family}): no longer a practice task, since the Referee ruled a check defect on a practice answer to it; read_trace still opens its solves.`;
    }
    const start =
      solves.length === 0
        ? "not yet solved under the harness you start from."
        : `passed ${String(passed)} of ${String(solves.length)} under the harness you start from${measuredClause(name, measures)}. Solves: ${solves.join(", ")}.`;
    const ref =
      reference === undefined || reference.solves.length === 0
        ? ""
        : ` Under the reference harness (${short(reference.digest)}): passed ${String(reference.passed)} of ${String(reference.solves.length)}${measuredClause(name, reference.measures)}. Solves: ${reference.solves.join(", ")}.`;
    return `- ${taskId} (family ${family}): ${start}${ref}`;
  });
  return [
    ...(past.memory === "" ? [] : [past.memory]),
    `Public rules of the domain:\n${contract.rules.map((rule) => `- ${rule.id}: ${rule.statement}`).join("\n") || "(none)"}`,
    ...(contract.conventions === "" ? [] : [`Conventions: ${contract.conventions}`]),
    `Scope: ${contract.scope}`,
    ...(contract.objective === undefined ? [] : [`Objective: ${objectiveLine(contract.objective)}`]),
    `The solver's answer follows this schema: ${capturedJsonStringify(contract.answerFormat)}`,
    "The public resources every solve's home holds under public/resources/ are in resources.json.",
    `Practice tasks, each one's public part in practice/<task>.json:\n${listed.join("\n") || "(none)"}`,
    `${past.start}${
      past.fails.length === 0
        ? " No practice solve of these tasks has failed in this campaign so far."
        : ` Every failed practice solve of these tasks in this campaign so far, oldest first, with where it stands now; read_trace opens each:\n${past.fails.join("\n")}`
    }`,
    ...(past.comparisons.length === 0
      ? []
      : [`Comparisons so far, on tasks you are not shown:\n${past.comparisons.join("\n")}`]),
    `The solver your harness is measured with is ${told.solver.model} at ${told.solver.effort} effort. Each of its solves, in practice and in a comparison, has ${plural(Math.round(told.solve.wallSeconds / 60), "minute")} and ${told.solve.modelTurns === undefined ? "its model turns unlimited" : plural(told.solve.modelTurns, "model turn")}.`,
    HANDOVER,
    `This session has ${plural(told.practiceSolves, "practice solve")}, ${plural(Math.round(told.wallSeconds / 60), "minute")} and ${plural(told.turns, "turn")}.`,
  ].join("\n\n");
}

const READINGS = new Map(
  Object.entries({
    step: "a step",
    "no-step": "no step",
    regressed: "no step: it lost more than it won on tasks earlier comparisons had used up",
    narrow: "no step yet: every task it won or lost was of one kind",
    "below-starter": "no step: it did not hold against the starting harness of the campaign",
    "starter-unread": "a step, not yet read against the starting harness of the campaign",
  }),
);

const ENDINGS = new Map<string, string>(
  Object.entries({
    finished: "ended at its finish",
    wall: "ended at its time limit",
    turns: "ended at its turn limit",
    crashed: "crashed: its conversation was lost to a provider or host error",
    killed: "was cut when the run stopped, so only its notes and the harness above remain",
    stopped: "was stopped as the campaign's run ended",
  } satisfies Record<Built["ended"], string>),
);

const STANDINGS = {
  "passed-once": "open: passed once",
  repaired: "repaired",
  "failing-again": "failing again",
} as const;

export function formatPracticeFailures(
  fails: readonly PracticeFail[],
  tasks: ReadonlyMap<string, string>,
): string[] {
  return fails.flatMap((fail) => {
    const task = tasks.get(fail.task);
    if (task === undefined) return [];
    const standing =
      fail.standing === "open" ? "open" : `${STANDINGS[fail.standing]} under harness ${short(fail.under)}`;
    return [
      `- ${fail.solve}, ${task}, harness ${short(fail.harness)}: fail${fail.kind === null ? "" : ` (${fail.kind})`}; ${standing}.`,
    ];
  });
}

export function formatComparisonHistory(steps: readonly Handover[]): string[] {
  return steps.flatMap((step) => {
    const reading =
      step.step === "comparison" && step.tally !== null ? READINGS.get(step.reading ?? "") : undefined;
    if (step.step !== "comparison" || step.tally === null || reading === undefined) return [];
    const { wins, losses, ties } = step.tally;
    const tasks = plural(wins + losses + ties, "task");
    const held =
      step.modelTurns === null
        ? ""
        : `, each solve held to ${plural(step.modelTurns, "turn")} of the solver's`;
    const valid =
      step.valid === null ? null : { fresh: validTotals(step.valid.fresh), old: validTotals(step.valid.old) };
    const carried =
      step.carried === null
        ? []
        : (["validity", "code", "judge"] as const).flatMap((by) => {
            const [w, l] = step.carried?.[by] ?? [0, 0];
            return w > 0 || l > 0 ? [`${by} +${String(w)}/-${String(l)}`] : [];
          });
    const fails = Object.entries(step.candidateFails)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([kind, count]) => `${String(count)} ${kind}`);
    return [
      [
        `- Harness ${short(step.fresh)} against harness ${short(step.old)}, one comparison over ${tasks}${held}: ${String(wins)} won, ${String(losses)} lost, ${String(ties)} tied, which reads ${reading}.`,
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
        carried.length > 0 && `Carried by: ${carried.join(", ")}.`,
        fails.length > 0 && `Candidate fails: ${fails.join(", ")}.`,
        step.means !== null &&
          `Mean solve: $${step.means.fresh.billed.toFixed(2)} / ${step.means.fresh.turns.toFixed(1)} turns vs reference $${step.means.old.billed.toFixed(2)} / ${step.means.old.turns.toFixed(1)} turns.`,
      ]
        .filter(Boolean)
        .join(" "),
    ];
  });
}

export function formatSessionStart({ steps, reference }: Campaign, digest: string, id: string): string {
  const builders = steps.flatMap((step) => (step.step === "builder" && step.id !== id ? [step] : []));
  const left = builders.findLast(({ harness, changed }) => changed && harness === digest);
  const named = digest === reference ? ", now the reference harness" : "";
  const origin =
    left === undefined
      ? named ||
        ", which no Builder session of this campaign left: the Starter Built Harness unless the operator named another"
      : `, which session ${left.id} left${named}`;
  const last = builders.at(-1);
  const ended = last?.ended == null ? "has no ending on record" : (ENDINGS.get(last.ended) ?? last.ended);
  return [
    `You start from harness ${short(digest)}${origin}.`,
    reference !== null && reference !== digest && `The reference harness is harness ${short(reference)}.`,
    last !== undefined && `The last Builder session, ${last.id}, ${ended}.`,
    last !== undefined &&
      last.unfinished !== null &&
      last.unfinished !== digest &&
      `Its unfinished tree is in kept/${short(last.unfinished)}/.`,
  ]
    .filter(Boolean)
    .join(" ");
}
