import { gapBasis, TIE_TOLERANCE } from "../kernel/compare.ts";
import { codeObjective, type Contract, hasJudge, type Objective, objectiveLine } from "../kernel/contract.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { isString } from "../meta/json-shape.ts";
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

type SessionLimits = Parameters<typeof firstMessage>[3];

export const TASK =
  "A task has a family name naming its distinct structural problem archetype (shared across sibling tasks, not one domain-wide umbrella label), a public input and hidden values. Solvers read family and public input; checks and judged criteria receive hidden values.";

export const FAIR =
  "Author original tasks from domain principles (web search may verify real standards or APIs; never search for, fetch, or copy tasks from public benchmarks). Require only what the work calls for. Accept equivalent deliverables unless the brief or intended use requires a specific format. Check only published rules, scope, conventions and cited standards. Never leak generating parameters, latent processes, planted faults or solving procedures in publicInput or family names, and vary generating constants across tasks so practice cannot memorise them.";

export const ORACLE_GROUNDING =
  "Generate tasks forward from exact hidden ground truth (never an ad-hoc or LLM-solved sample) and encode each task's full per-task verification targets in `hidden` (required deliverable paths, intermediate and final tables/sheets/fields, domain invariants, smooth partial-credit error spans, and judge reference anchors) so one frozen check program grades heterogeneous tasks without shrinking to one lowest-common-denominator metric. When scoring noisy or probabilistic quantities numerically, use the deterministic data-implied conditional reference or average proper scores across conditional draws before linear normalisation.";

function ranking(objective?: Objective): string {
  if (!objective) return "Without an objective, valid answers always tie.";
  const code = codeObjective(objective);
  const scope =
    "Give the Judge task-specific evidence in `hidden` to distinguish a sound alternative from a plausible but unsupported conclusion.";
  if (!code) return `The Judge compares valid work directly. ${scope}`;
  const rule = `The numerical comparison ignores gaps below ${String(TIE_TOLERANCE * 100)}% ${gapBasis(code)}.`;
  return hasJudge(objective) ? `${rule} The Judge resolves aggregate ties. ${scope}` : `${rule} Ties stand.`;
}

export function systemPrompt(objective?: Objective, workspace = false): string {
  return [
    `You are the Examiner. Write held-out tasks under the fixed public rules${workspace ? "" : ", answer format,"} and checks. ${TASK}`,
    `## Home & Scoring
- Solvers run in a shell with the harness guide, programs, and their own code within the solve budget. You never see Builder harnesses or command text; your home holds \`opening.md\`, \`metrics.json\` (reference outcomes, repeat counts, turns, item means, and \`referenceTrace\`), \`tasks/<id>.json\`, and \`reviews.json\`.
- Both arms solve afresh. Validity comes first. ${ranking(objective)} Check defects set tasks aside.`,
    `## Task Quality
- Author realistic, feasible tasks across diverse families and multi-source \`public_input.files\` (\`[{ path, text | base64 | entries }]\` or \`from_file\`) seeded into \`./\`, varying input formats, filenames, source conflicts and cross-file anomalies without giving away the solution.
- ${ORACLE_GROUNDING} Exercise installed reference engines, populate \`hidden\` verification targets covering every computable deliverable stage and numeric field, and check for leaked hints.
- ${FAIR}`,
    `## Difficulty Calibration\n${DIFFICULTY_SCALE}\n\nWhat plausible shortcut would change a decision the recipient cares about? When a family has little left to teach, change the circumstance driving that decision or move on. An equally sound alternative should still succeed. If unsure whether the checks notice the shortcut, try it with \`try_answer\` on a new instance before admission. After such a probe, supply the correct witness inline (\`answer\`/\`files\`) in \`propose_tasks\`. Otherwise a prior passing witness also works. Earlier tasks remain eligible to catch regressions. When several distinct cases are ready, propose them together. After a promotion, cover a range of decisions the new reference has yet to face. Call \`finish\` when further cases would repeat the same test.`,
  ].join("\n\n");
}

export function budgetLine({ modelTurns, minutes, solves }: SolveBudget): string {
  return `Every solve of a task is held to ${modelTurns === null ? "no fixed number of the solver's own turns" : `${plural(modelTurns, "turn")} of the solver's own`}, a turn being one reply with the tool calls in it, and ${plural(minutes, "minute")}, and a comparison solves each task ${plural(solves, "time")} under each harness. This is the budget, fixed by the campaign's setting for every solve of it; it is no target of yours.`;
}

const limitsLine = (limits: SessionLimits, lead: string) =>
  `${lead} ${plural(Math.round(limits.wallSeconds / 60), "minute")}, ${plural(limits.turns, "turn")} and ${plural(limits.puts, "draft")} to put to the gate.`;

const grouped = (groups: HistoryView["groups"]) =>
  groups
    .map(({ heading, lines }) => `${heading}:\n${lines.map((line) => `- ${line}`).join("\n")}`)
    .join("\n\n");

export function firstMessage(
  contract: Contract,
  checks: readonly CheckRow[],
  tasks: HistoryView,
  limits: { readonly wallSeconds: number; readonly turns: number; readonly puts: number },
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
                : " Put task-specific reference facts in `hidden` and make every required outcome clear in the public task."
            }`,
          ]),
      `**Rules:**\n${contract.rules.map((rule) => `- ${rule.id}: ${rule.statement}`).join("\n") || "(none)"}`,
      `**Checks:**\n${checks.map((row) => `- ${row.id} (${families(row)}): ${row.assertion}`).join("\n") || "(none)"}`,
      contract.answerFormat === undefined
        ? "**Submission mode:** plain workspace (solvers see `INSTRUCTION.md` and task files directly in `./` with no `public/task.json` or `answer.json`, edit files in `./`, and call `submit`)."
        : `**Answer schema:** ${capturedJsonStringify(contract.answerFormat)}`,
      ...(budget === null ? [] : [budgetLine(budget)]),
    ].join("\n"),
    ...(tasks.latestComparison === null ? [] : [`## Latest Comparison\n${tasks.latestComparison}`]),
    ...(tasks.reviews === null ? [] : [`## Review Observations\n${tasks.reviews}`]),
    tasks.groups.length === 0
      ? "## Current Exam\nNo tasks yet."
      : `## Current Exam (Reference Measurements — Context Only)\n${grouped(tasks.groups)}`,
    ...(tasks.promoted === null ? [] : [`## Reference Change\n${tasks.promoted}`]),
    ...(tasks.refused.length === 0
      ? []
      : [`## Refused Drafts (Not in Exam)\n${tasks.refused.map((line) => `- ${line}`).join("\n")}`]),
    limitsLine(limits, "This session has"),
  ].join("\n\n");
}

export function wakeMessage(tasks: HistoryView, limits: SessionLimits): string {
  return [
    "The host asks for more tasks under the same exam.",
    tasks.latestComparison ?? "New request. No comparison has reported since the previous request.",
    tasks.reviews,
    tasks.groups.length === 0 ? null : `Newly compared tasks:\n${grouped(tasks.groups)}`,
    tasks.promoted,
    limitsLine(limits, "From here the session has"),
  ]
    .filter(isString)
    .join("\n\n");
}
