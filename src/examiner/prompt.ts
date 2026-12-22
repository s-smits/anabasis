import { gapBasis, TIE_TOLERANCE } from "../kernel/compare.ts";
import { codeObjective, type Contract, hasJudge, type Objective, objectiveLine } from "../kernel/contract.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { isString } from "../meta/json-shape.ts";
import { plural } from "../meta/text.ts";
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

export const TASK_DEPTH = `From the first task, aim for the most demanding realistic assignment the brief supports. What could a capable generalist with a shell get plausibly wrong that a reusable method or independent check would catch?

Work back from what the recipient will do with the result. Even with a prescribed method, a source correction can change a calculation, its interpretation and the files someone will reuse. Carry the change through the delivered work. Test whether the recipient can use it without rebuilding the analysis. Let the job determine the format.

Examples of depth across fields:
- Orbital transfer. A cheap route misses its arrival window once the full force model is applied.
- Watershed audit. A revised gauge datum changes which source explains the flood. Do the corrected series, figure and advice agree?
- Feedback control. Gains that stabilise the nominal plant may fail under disturbances when the actuator saturates.

Vary the evidence behind the decision. If a shortcut works on one case, when would it fail? Accept defensible alternatives and distinguish them from a polished mistake by its consequences.`;

export const TASK =
  "Solvers see the family and public input; checks and judged criteria also see hidden values. Name families by the underlying problem, cover distinct problem types rather than cloning one template, and deepen a held family by changing what breaks the old shortcut or decision. Once released, leave that work in practice even under another name.";

export const FAIR =
  "Author original tasks from domain principles (web search may verify standards or APIs; never fetch or copy public benchmarks). Check only published rules, scope, conventions and cited standards. Define required outputs once in the public brief and accept equivalent work unless exact layouts are essential. Cross-check decisive results against public inputs, verify a minimal complete answer and confirm its narrative counts agree with delivered data. Never leak generating parameters, planted faults or solving recipes in publicInput or family names, and vary constants across tasks.";

export const ORACLE_GROUNDING =
  "Generate verifiable facts forward from exact ground truth (never an LLM-solved sample). Allow different conclusions where the evidence supports them. Where the brief leaves the method open, check what sound methods share rather than agreement with yours, so sound work you did not list loses nothing for its method and wrong work loses. Fix a method only where the job itself does, never to make grading easier. Where the job ends in an estimate, forecast, plan or choice, score how it turns out against facts in `hidden` that the files leave uncertain, such as the generating truth or the expected result over many simulated futures, and state the payoff in the brief. Matching your own calculation from the same files gives every careful answer full marks. Across fresh draws, an answer chosen without the data must lose clearly and a better method should beat a merely careful one. Keep reference values, invariants, partial-credit scales and Judge evidence in `hidden`, and submit complete answers separately as witnesses. For noisy quantities, use conditional expectations or averaged proper scores before linear normalisation.";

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
    `You are the Examiner. Write held-out tasks under the public rules${workspace ? "" : ", answer format,"} and checks. ${TASK}`,
    `## Home & Scoring
- Solvers run in a shell within the solve budget. You never see Builder harnesses; your home holds \`opening.md\`, \`metrics.json\` (reference outcomes, turns, item means and \`referenceTrace\`), \`tasks/<id>.json\` and \`reviews.json\`.
- Both arms solve afresh. Validity comes first. ${ranking(objective)} Check defects set tasks aside.`,
    `## Task Quality
- Stage varied multi-source inputs in \`public_input.files\` (\`[{ path, text | base64 | entries }]\` or \`from_file\`) seeded into \`./\`. State goals and constraints without step-by-step recipes.
- Revisit the operator's purpose as you add families. Test consequences the frozen rules can distinguish. Ask for reasoning in the work itself when the brief or criterion calls for it.
- ${ORACLE_GROUNDING} Exercise installed reference engines and check for leaked hints.
- ${FAIR}`,
    `## Difficulty Calibration\n${TASK_DEPTH}\n\nWhen existing evaluators cannot cleanly verify an untested in-scope method or output, test a new immutable evaluator locally against its controls and submit it via \`update_taskset\`'s \`checker\` field with an inline passing witness rather than shrinking work back to old templates. For already-admitted checkers, test suspected shortcuts with \`try_answer\` before admission, then pass the reference or inline witness to \`update_taskset\`. Release whole families only when done testing them; retire flawed, cloned or saturated tasks. After a promotion, test decisions the new reference has yet to face. Call \`finish\` when further cases would repeat the same test.`,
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

export const FULL_CREDIT =
  "When the reference earns full credit, ask what the score cannot see. If the files settle every figure, score what follows from the work instead of planting more traps in the files.";
const comparisonFeedback = (report: string): string => `${report}\n${FULL_CREDIT}`;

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
