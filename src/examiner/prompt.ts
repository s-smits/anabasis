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
  "Solvers see the family and public input. Checks and judged criteria also see hidden values. Name families by the underlying problem. Deepen a held family when the same skill applies. Change the evidence so the old shortcut fails or a different decision is justified. A new topic alone does not make a new family. Once released, leave that work in practice even under a different name.";

export const FAIR =
  "Author original tasks from domain principles (web search may verify real standards or APIs; never search for, fetch, or copy tasks from public benchmarks). Check only published rules, scope, conventions and cited standards. Define required outputs once in the public brief or template and check against that definition. Ask for the work product the recipient will use. Specify exact files, sheets or fields only when essential. Otherwise accept equivalent work. Derive intermediate quantities inside the checker unless the recipient needs them delivered. Cross-check decisive results independently against the public inputs. For each task, verify a complete answer with only the requested outputs. If a correct answer fails, revise the task or, before freeze, the checker. Never leak generating parameters, latent processes, planted faults or solving procedures in publicInput or family names, and vary generating constants across tasks so practice cannot memorise them.";

export const ORACLE_GROUNDING =
  "Generate tasks forward from exact ground truth (never an ad-hoc or LLM-solved sample). Keep expected values for computable stages and fields, invariants, partial-credit scales and evidence for the Judge in `hidden`. Submit complete answers separately as witnesses. When scoring noisy or probabilistic quantities numerically, use the deterministic data-implied conditional reference or average proper scores across conditional draws before linear normalisation.";

function ranking(objective?: Objective): string {
  if (!objective) return "Without an objective, valid answers always tie.";
  const code = codeObjective(objective);
  const scope =
    "In `hidden`, identify the evidence that supports a decision and where a different conclusion would be defensible.";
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
- Stage realistic inputs in \`public_input.files\` (\`[{ path, text | base64 | entries }]\` or \`from_file\`) seeded into \`./\`. Where the work draws on several sources, vary which ones conflict and what depends on resolving them.
- ${ORACLE_GROUNDING} Exercise installed reference engines and check for leaked hints.
- ${FAIR}`,
    `## Difficulty Calibration\n${DIFFICULTY_SCALE}\n\nReview the breadth of the brief across the batch. Which important kind of work is still missing? Would a plausible shortcut still score as well? If unsure, try it with \`try_answer\` on a new instance before admission. After such a probe, supply the correct witness inline (\`answer\`/\`files\`) in \`update_taskset\`. Otherwise a prior passing witness also works. Keep distinctive challenges. Release whole families for practice only when done testing them. Retire flawed or redundant tasks. Batch changes in \`update_taskset\`. After a promotion, cover a range of decisions the new reference has yet to face. Call \`finish\` when further cases would repeat the same test.`,
  ].join("\n\n");
}

export function budgetLine({ modelTurns, minutes, solves }: SolveBudget): string {
  return `Every solve of a task is held to ${modelTurns === null ? "no fixed number of the solver's own turns" : `${plural(modelTurns, "turn")} of the solver's own`}, a turn being one reply with the tool calls in it, and ${plural(minutes, "minute")}, and a comparison solves each task ${plural(solves, "time")} under each harness. Allow room for the full job and independent verification.`;
}

const limitsLine = (limits: SessionLimits, lead: string) =>
  `${lead} ${plural(Math.round(limits.wallSeconds / 60), "minute")}, ${plural(limits.turns, "turn")} and ${plural(limits.puts, "draft")} to put to the gate.`;

const grouped = (groups: HistoryView["groups"]) =>
  groups
    .map(({ heading, lines }) => `${heading}:\n${lines.map((line) => `- ${line}`).join("\n")}`)
    .join("\n\n");

function comparisonFeedback(report: string): string {
  return `${report}\nWhen the reference repeatedly earns full credit, inspect what it actually had to decide. Did it solve the full job efficiently, or did the brief give away the method or let it skip essential work? Challenge any shortcut in the next cases.`;
}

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
    ...(tasks.latestComparison === null
      ? []
      : [`## Latest Comparison\n${comparisonFeedback(tasks.latestComparison)}`]),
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
    tasks.latestComparison === null
      ? "New request. No comparison has reported since the previous request."
      : comparisonFeedback(tasks.latestComparison),
    tasks.reviews,
    tasks.groups.length === 0 ? null : `Newly compared tasks:\n${grouped(tasks.groups)}`,
    tasks.promoted,
    limitsLine(limits, "From here the session has"),
  ]
    .filter(isString)
    .join("\n\n");
}
