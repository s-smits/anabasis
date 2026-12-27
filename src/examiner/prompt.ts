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
  "Solvers see the family and public input; checks and judged criteria also see hidden values. Name families by the underlying problem, cover distinct problem types rather than cloning one template, and deepen a held family by changing what breaks the old shortcut or decision.";

export const FAIR =
  "Author original tasks from domain principles (web search may verify standards or APIs; never fetch or copy public benchmarks). Check only published rules, scope, conventions and cited standards. Reserve validity for work the recipient could not use: a required file missing or unreadable, or a stated limit broken. Wrong or contradicting figures cost credit in the score, by how much they change for the recipient. Name the deliverables once in the public brief and accept equivalent work, including ordinary rounding and another spelling of the same value (`4.0` for `4`), unless exact layouts are essential. Cross-check decisive results against public inputs and verify a minimal complete answer. Never leak generating parameters, planted faults or solving recipes in publicInput or family names, and vary constants across tasks.";

export const UNASKED =
  "Where a Judge ranks the work, ask as the person who needs it would, in a message of 150 to 200 words: the decision, who acts on it, the files, the facts no file holds, the hard limits and the deliverables by name, with a fixed layout only where a program reads it. A long payoff table or layout stands in a file the message names. Leave unsaid what a careful expert does unasked. Put three to eight such points in `hidden.unasked` for the Judge, each with its source (a place in the files or what such work always carries), what the recipient loses without it and how work shows it in any sound form. Keep only points a second expert would name too, never your own taste, one sound method among several or what the files cannot settle. Checks and scores never receive them.";

export const ORACLE_GROUNDING =
  "Generate verifiable facts forward from exact ground truth (never an LLM-solved sample). Allow different conclusions where the evidence supports them. Where the brief leaves the method open, check what sound methods share rather than agreement with yours, so sound work you did not list loses nothing for its method and wrong work loses. Fix a method only where the job itself does, never to make grading easier. Every result the brief asks for counts: omitting one, or a polished consequential mistake in it, must lose. Where the job ends in a forecast, plan or choice, state the payoff in the brief or a file it names and score its expected value over what the files leave uncertain, such as many simulated futures. Where no code scores, give the Judge that value for the main alternative answers in `hidden`. Never score against one noisy draw of a hidden truth, since worse work can win by luck. Score an estimate from one sample against the best estimate its files support. Where every careful answer matches it, let the decision that rests on it carry the difference. An answer chosen without the data must lose clearly and a better method should beat a merely careful one. Scale averaged excess losses linearly (clipped affine, never `1 / (1 + r)`, `exp(-c * r)`, or flat-top deadbands). Keep reference values, invariants, partial-credit scales and Judge evidence in `hidden`, and submit complete answers separately as witnesses.";

function ranking(objective?: Objective): string {
  if (!objective) return "Without an objective, valid answers always tie.";
  const code = codeObjective(objective);
  const scope =
    "In `hidden`, identify the evidence that supports a decision and where a different conclusion would be defensible.";
  if (!code) return `The Judge compares valid work directly. ${scope}`;
  const rule = `The numerical comparison ignores gaps below ${String(TIE_TOLERANCE * 100)}% ${gapBasis(code)}.`;
  return hasJudge(objective)
    ? `${rule} The Judge decides unless code favours one harness in every pair of solves. ${scope}`
    : `${rule} Ties stand.`;
}

export function systemPrompt(objective?: Objective, workspace?: boolean): string {
  return [
    `You are the Examiner. Write held-out tasks under the public rules${workspace === true ? "" : ", answer format,"} and checks. ${TASK}`,
    `## Home & Scoring
- Solvers run in a shell within the solve budget. You never see Builder harnesses; your home holds \`opening.md\`, \`metrics.json\` (reference outcomes, turns, item means and \`referenceTrace\`), \`tasks/<id>.json\`, \`reviews.json\` and \`plain-answers/<task>/\`: what the solver delivered without a harness, on the opening examples or in its last comparison, there with \`scores.json\`.
- Both arms solve afresh. Validity comes first. ${ranking(objective)} Check defects set tasks aside.`,
    `## Task Quality
- Stage varied multi-source inputs in \`public_input.files\` (\`[{ path, text | base64 | entries }]\` or \`from_file\`) seeded into \`./\`. State goals and constraints without step-by-step recipes.
${hasJudge(objective) ? `- ${UNASKED}\n` : ""}- Revisit the operator's purpose as you add families. Test consequences the frozen rules can distinguish.
- ${ORACLE_GROUNDING} Exercise installed reference engines.
- ${FAIR}`,
    `## Difficulty Calibration\n${DIFFICULTY_SCALE}\n\nThe opening evaluator scores every task of the campaign. Vary the data, the circumstances and the decision through each task's files and \`hidden\`, and ask for work it can score in full. Strike each line, heading and requested field that shows the solver where to look: a \`corrected total\` or “anything unusual in the data” gives the fault away. Ask for the results the recipient uses, not the steps towards them, and keep the meaning, unit and scope of each result clear. Give \`try_answer\` a second sound analysis, which should keep its credit on the decision, then pass the reference or inline witness to \`update_taskset\`. Retire flawed tasks. After a promotion, test decisions the new reference has yet to face.`,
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
  "Full or nearly full credit puts a task below the difficulty scale, however it reads: leave the solver a choice the files now make, instead of hiding more errors. Lost credit is room only when the key, recomputed from the public files, holds and another sound method keeps its credit.";
const comparisonFeedback = (report: string): string =>
  `${report}\n${FULL_CREDIT}\n\`plain-answers/\` holds the last comparison the solver worked without a harness. Open it before you write and compare the decision in each try with yours. Where both tries reach it, it was not hard, whatever the report: rest the next one on a condition that neither try tested. Where a try loses credit, read the value it delivered and recompute your key in a new script before you trust the loss. Build on work that fairly lost credit: let what the tries took for granted decide a new situation.`;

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
                : " Put task-specific reference facts in `hidden` and make clear in the public task what a check or score reads."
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
    `## Review Observations\n${tasks.reviews}`,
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
