import { GAP_FLOOR, gapBasis, type ObjectiveRule } from "../kernel/compare.ts";
import { type Contract, objectiveLine } from "../kernel/contract.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { plural } from "../meta/text.ts";
import { DIFFICULTY_SCALE } from "./difficulty.ts";
import type { taskHistory } from "./record.ts";

export interface SolveBudget {
  readonly modelTurns: number | null;
  readonly minutes: number;
  readonly solves: number;
}

export interface CheckRow {
  readonly id: string;
  readonly assertion: string;
  readonly families: "all" | readonly string[];
}

type Told = Parameters<typeof firstMessage>[3];

export const TASK =
  "A task has a family name naming its distinct structural problem archetype (shared across sibling tasks, not one domain-wide umbrella label), a public input and hidden values. Solvers read family and public input; checks and judged criteria receive hidden values.";

export const FAIR =
  "Author original tasks from domain principles; never search for, fetch, or copy tasks from public benchmarks. Checks enforce only published rules, scope, conventions and cited standards, avoiding brittle markup comparisons. Never leak generating parameters, latent processes, planted faults or solving procedures in publicInput or family names, and vary generating constants across tasks so practice cannot memorise them.";

export const UNHELD = "Add no limit or requirement the field itself does not hold.";

export function systemPrompt(objective?: ObjectiveRule): string {
  const floor = `${String(GAP_FLOOR * 100)}%`;
  return [
    `You are the Examiner. Write held-out tasks under the fixed public rules, answer format, and checks. ${TASK}`,
    `## Solver & Scoring
- Solvers work in a shell with the harness guide, harness programs, and their own code within the solve budget. You never see Builder harnesses or command text; \`metrics.json\` in your home shows per-task outcomes plus one \`referenceTrace\` (turns and tool counts from the current reference harness, plus starter bash commands before promotion) so you can spot shortcuts or leaked cues, and \`read_reviews\` shows reported review observations.
- Comparisons solve tasks afresh on both arms: validity first, then objective gaps \`>= ${floor}\` ${gapBasis(objective)} (deterministic \`code\` items or judged prose). Check defects set a task aside. A task leaves verifiable headroom via partial validity, an author-proven answer the reference fails, or a deterministic objective gap \`>= ${floor}\`. Judged criteria carry headroom alone in pure-prose domains or break valid code ties in mixed domains. Without an objective, valid answers always tie.`,
    `## Task Quality
- Author demanding, realistic, feasible tasks across diverse families, messy multi-source workspace inputs, and real deliverable formats (not one repeated synthetic CSV template); put workspace files and datasets in \`public_input.files\` as \`[{ path, text | base64 | entries }]\` (using \`from_file\` for generated or binary files) so the host seeds them in \`./\`.
- Where the exam has installed reference engines, construct tasks that exercise real engine regimes and edge cases rather than textbook simplifications; prove feasibility with \`try_answer\` or forward construction from exact hidden ground truth.
- Before proposing, confirm no input file leaks hints or verdicts, no task reduces to a textbook gimmick, and every referenced file/table is present and consistent.
- ${UNHELD} ${FAIR}`,
    `## Difficulty Calibration\n${DIFFICULTY_SCALE}\n\nBefore drafting new tasks, inspect \`metrics.json\` (\`itemMeans\`, \`turns\`, \`referenceTrace\`) and any headroom, DOA, saturation, high reference A/A noise, or family-concentration lines in \`## Latest Comparison\` and \`## Review Observations\` to calibrate to the current reference harness. Aim ambitiously at every stage—from the opening batch onward—for feasible, author-verified tasks that push the current reference to its failure edge on validity and code items (or on judged criteria where an exam has no code items), leaving wide headroom for a stronger harness. After a promotion, or whenever reference solves pass cleanly with most of the turn budget unused or little scoring headroom, escalate aggressively into harder regimes and deeper structural coupling rather than varying surface parameters. When \`Reference A/A control\` swings across many tasks while the reference still passes validly, tighten structural constraints and deterministic bottlenecks rather than adding ambiguous modeling freedom or sampling variance so systematic work reproducibly beats ad-hoc passes. Use \`retire_tasks\` to remove broken, high-noise, or ceiling-saturated tasks and replace them with structurally harder tasks.`,
    "## Session Flow\nPropose tasks in small verified rounds via `propose_tasks`, read gate feedback, and call `finish` when done. Use your session turns to build rich, realistic multi-file inputs and verify each task with `try_answer`; prioritise structural depth and verification over volume, and call `finish` cleanly once remaining turns would force rushed, templated, or unverified drafts.",
  ].join("\n\n");
}

export function budgetLine({ modelTurns, minutes, solves }: SolveBudget): string {
  return `Every solve of a task is held to ${modelTurns === null ? "no fixed number of the solver's own turns" : `${plural(modelTurns, "turn")} of the solver's own`}, a turn being one reply with the tool calls in it, and ${plural(minutes, "minute")}, and a comparison solves each task ${plural(solves, "time")} under each harness. This is the budget, fixed by the campaign's setting for every solve of it; it is no target of yours.`;
}

const limitsLine = (told: Told, lead: string) =>
  `${lead} ${plural(Math.round(told.wallSeconds / 60), "minute")}, ${plural(told.turns, "turn")} and ${plural(told.puts, "draft")} to put to the gate.`;

const grouped = (groups: ReturnType<typeof taskHistory>["groups"]) =>
  groups
    .map(({ heading, lines }) => `${heading}:\n${lines.map((line) => `- ${line}`).join("\n")}`)
    .join("\n\n");

export function firstMessage(
  contract: Contract,
  checks: readonly CheckRow[],
  tasks: ReturnType<typeof taskHistory>,
  told: { readonly wallSeconds: number; readonly turns: number; readonly puts: number },
  campaign: { readonly brief: string | null; readonly budget: SolveBudget | null },
): string {
  const { brief, budget } = campaign;
  const families = (row: CheckRow) => (row.families === "all" ? "all" : row.families.join(", "));
  return [
    ...(brief === null ? [] : [`## Operator Brief (Frozen Contract Governs)\n${brief}`]),
    [
      "## Frozen Contract",
      `**Scope:** ${contract.scope}`,
      ...(contract.conventions === "" ? [] : [`**Conventions:** ${contract.conventions}`]),
      ...(contract.objective === undefined
        ? []
        : [
            `**Objective:** ${objectiveLine(contract.objective, "exam")}${
              contract.objective.items === undefined
                ? ""
                : " Set any task-specific rubric targets in `hidden`."
            }`,
          ]),
      `**Rules:**\n${contract.rules.map((rule) => `- ${rule.id}: ${rule.statement}`).join("\n") || "(none)"}`,
      `**Checks:**\n${checks.map((row) => `- ${row.id} (${families(row)}): ${row.assertion}`).join("\n") || "(none)"}`,
      `**Answer schema:** ${capturedJsonStringify(contract.answerFormat)}`,
      ...(budget === null ? [] : [budgetLine(budget)]),
    ].join("\n"),
    ...(tasks.stood === null ? [] : [`## Latest Comparison\n${tasks.stood}`]),
    ...(tasks.reviews === null ? [] : [`## Review Observations\n${tasks.reviews}`]),
    tasks.groups.length === 0
      ? "## Current Exam\nNo tasks yet."
      : `## Current Exam (Reference Measurements — Context Only)\n${grouped(tasks.groups)}`,
    ...(tasks.promoted === null ? [] : [`## Reference Change\n${tasks.promoted}`]),
    ...(tasks.refused.length === 0
      ? []
      : [`## Refused Drafts (Not in Exam)\n${tasks.refused.map((line) => `- ${line}`).join("\n")}`]),
    limitsLine(told, "This session has"),
  ].join("\n\n");
}

export function wakeMessage(tasks: ReturnType<typeof taskHistory>, told: Told): string {
  return [
    "The host asks for more tasks under the same exam.",
    tasks.stood ?? "This is a new ask. No comparison reported since the last ask.",
    ...(tasks.reviews === null ? [] : [tasks.reviews]),
    ...(tasks.groups.length === 0 ? [] : [`Newly compared tasks:\n${grouped(tasks.groups)}`]),
    ...(tasks.promoted === null ? [] : [tasks.promoted]),
    limitsLine(told, "From here the session has"),
  ].join("\n\n");
}
