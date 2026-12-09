import { GAP_FLOOR, gapBasis, type ObjectiveRule } from "../kernel/compare.ts";
import { type Contract, objectiveLine } from "../kernel/contract.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { plural } from "../meta/text.ts";
import { DIFFICULTY_SCALE } from "./difficulty.ts";
import type { HistoryView } from "./record.ts";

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

const AMBITION_CUE =
  "High-pass signal (>80% reference validity or narrow headroom): make a generational leap in structural difficulty on this batch—not a parameter tweak. You already have full feedback in `metrics.json` (per-task outcomes, turns, item means, saturation, `referenceTrace`), `opening.md` / the summary above (headroom, DOA, saturated/noisy lists, A/A noise), `reviews.json`, and `tasks/<id>.json`—inspect them to pinpoint which default shortcut carried reference solves past >80%, retire the entire ceiling-saturated cluster via `retire_tasks`, and author genuinely harder structural families that break that shortcut while remaining exact-forward solvable.";

export function systemPrompt(objective?: ObjectiveRule): string {
  const floor = `${String(GAP_FLOOR * 100)}%`;
  return [
    `You are the Examiner. Write held-out tasks under the fixed public rules, answer format, and checks. ${TASK}`,
    `## Home & Scoring
- Solvers run in a shell with the harness guide, programs, and their own code within the solve budget. You never see Builder harnesses or command text; your home holds \`opening.md\` (contract, latest comparison, supply health), \`metrics.json\` (per-task outcomes, turns, item means, saturation flags, and \`referenceTrace\`), \`tasks/<id>.json\` (existing tasks and drafts), and \`reviews.json\` (reported Auditor, draft-audit, and pairwise review observations, newest first).
- Comparisons score arms afresh: validity first, then objective gaps \`>= ${floor}\` ${gapBasis(objective)} (deterministic \`code\` items, with judged criteria breaking valid code ties or standing alone in pure-prose domains). Check defects set tasks aside. Without an objective, valid answers always tie.`,
    `## Task Quality
- Author realistic, feasible tasks across diverse families and varied multi-source files under \`public_input.files\` (\`[{ path, text | base64 | entries }]\`, using \`from_file\` for generated or binary files) seeded into \`./\`—mixing formats, conflicting source authority, and silent cross-file anomalies rather than one uniform template, stating practitioner goals without handing over recipes or textbook methods.
- Generate tasks forward from underlying hidden truth (latent parameters, held-out outcomes, or domain invariants—never your own sample estimate), exercising installed reference engines and demanding regimes. Test drafts against a naive default script in your shell (or verify structurally) before proposing so tasks that standard defaults solve near ceiling never enter the pool; confirm feasibility with \`try_answer\` or exact forward construction, zero hint leaks, and file consistency.
- ${UNHELD} ${FAIR}`,
    `## Difficulty Calibration\n${DIFFICULTY_SCALE}\n\nBefore writing, check \`metrics.json\`, \`opening.md\`, \`reviews.json\`, and \`tasks/<id>.json\`. Whenever the reference passes >80% of scored solves cleanly or leaves narrow headroom—even after long solves—make a generational leap in ambition: diagnose which default shortcut let reference solves coast, retire broken, high-noise, or ceiling-saturated tasks via \`retire_tasks\`, and introduce deeper specialist regimes, coupled constraints, latent confounding, or conflicting-source friction instead of rescaling constants at the same reach; tighten deterministic bottlenecks when reference A/A noise swings. Propose verified tasks in small batches via \`propose_tasks\` until it reports \`Target met\` (call \`finish\` earlier only if remaining turns or time would force rushed drafts).`,
  ].join("\n\n");
}

export function budgetLine({ modelTurns, minutes, solves }: SolveBudget): string {
  return `Every solve of a task is held to ${modelTurns === null ? "no fixed number of the solver's own turns" : `${plural(modelTurns, "turn")} of the solver's own`}, a turn being one reply with the tool calls in it, and ${plural(minutes, "minute")}, and a comparison solves each task ${plural(solves, "time")} under each harness. This is the budget, fixed by the campaign's setting for every solve of it; it is no target of yours.`;
}

const limitsLine = (told: Told, lead: string) =>
  `${lead} ${plural(Math.round(told.wallSeconds / 60), "minute")}, ${plural(told.turns, "turn")} and ${plural(told.puts, "draft")} to put to the gate.`;

const grouped = (groups: HistoryView["groups"]) =>
  groups
    .map(({ heading, lines }) => `${heading}:\n${lines.map((line) => `- ${line}`).join("\n")}`)
    .join("\n\n");

export function firstMessage(
  contract: Contract,
  checks: readonly CheckRow[],
  tasks: HistoryView,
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
    ...(tasks.highPass ? [AMBITION_CUE] : []),
    limitsLine(told, "This session has"),
  ].join("\n\n");
}

export function wakeMessage(tasks: HistoryView, told: Told): string {
  return [
    "The host asks for more tasks under the same exam.",
    tasks.stood ?? "This is a new ask. No comparison reported since the last ask.",
    ...(tasks.reviews === null ? [] : [tasks.reviews]),
    ...(tasks.groups.length === 0 ? [] : [`Newly compared tasks:\n${grouped(tasks.groups)}`]),
    ...(tasks.promoted === null ? [] : [tasks.promoted]),
    ...(tasks.highPass ? [AMBITION_CUE] : []),
    limitsLine(told, "From here the session has"),
  ].join("\n\n");
}
