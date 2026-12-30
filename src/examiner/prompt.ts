import { hasScale } from "../campaign/room.ts";
import { gapBasis, TIE_FLOOR } from "../kernel/compare.ts";
import { codeObjective, type Contract, hasJudge, type Objective, objectiveLine } from "../kernel/contract.ts";
import { isString } from "../meta/json-shape.ts";
import { GREAT_POINT, POINTS } from "../kernel/points.ts";
import { plural } from "../meta/text.ts";
import { commissionText, HIGHER } from "./commission.ts";
import { DIFFICULTY_SCALE, RESULTS } from "./difficulty.ts";
import type { HistoryView } from "./record.ts";

export interface SolveBudget {
  readonly modelTurns: number | null;
  readonly minutes: number;
  readonly solves: number;
}

export interface CheckRow {
  readonly id: string;
  readonly assertion: string;
}

type SessionLimits = Parameters<typeof firstMessage>[3];

export const TASK =
  "Solvers see only the public input. The evaluator, and a marker where there is one, also see hidden values. Name families by the underlying problem and cover distinct problem types rather than cloning one template.";

export const FAIR =
  "Author original tasks from domain principles, and search the web for the standards, methods and published figures that ground them. Name the deliverables once in the public brief and accept equivalent work, including ordinary rounding and another spelling of the same value (`4.0` for `4`), unless exact layouts are essential. Cross-check decisive results against public inputs and verify a complete answer. Never leak generating parameters, planted faults or solving recipes in publicInput or family names, and vary constants across tasks.";

export const ASKED =
  "Set whole commissions, the kind of work a specialist clears a day for! Ask as the person who needs it would, in as many words as the job takes: the decision, who acts on it, the files, the facts no file holds, the hard limits and the deliverables by name, each in the form its reader works in, such as a workbook, a Word report or slides, with a fixed layout only where a program reads it. A long payoff table or layout stands in a file the message names. Let the work run through stages that rest on one another: what these files can bear, the analysis, what follows from it and what each reader has to do.";

const RETURNING =
  "Half of the exam is work that comes back, as it does in every profession! Return to the practised families your messages list, each time with new files in another form (names, formats, columns and units, as another sender would have them), a delivery under other names and in another layout as far as the evaluator reads it, other circumstances and results of its own, so that neither a practised answer nor a program built for one layout fits. Set the whole ordinary job there: what makes it hard is that every figure and file, and any advice, has to be right and has to agree. Ordinary work may earn there what a careless delivery loses. The other half sets kinds of work nobody has practised, as described under Commissions.";

const RETURNING_JUDGED =
  "Practised families your messages list may return on new files in another form (names, formats, columns and units, as another sender would have them), a delivery under other names and in another layout as far as the evaluator reads it, other circumstances and results of its own, so that neither a practised answer nor a program built for one layout fits. Keep most of the exam on kinds of work nobody has practised, as described under Commissions. Where a practised family returns, set the whole ordinary job.";

const FROZEN_FAIR =
  "Author original tasks from domain principles, and search the web for the standards, methods and published figures that ground them. The evaluator is frozen: where it reads an exact form, state that form once in the public brief. Cross-check decisive results against public inputs and verify a complete answer. Never leak generating parameters, planted faults or solving recipes in publicInput or family names, and vary constants across tasks.";

const POINTED_BASE = `A marker reads each answer on its own against the points in \`hidden.points\`, with the request, its files, the delivery and the rest of \`hidden\` at hand, so these points decide what this exam rewards. Make them superb! Each is \`{ point, shown, source, weight }\`: what must be true of the work, where or how anyone sees it in the delivery, what in the files or in established practice makes it so, and weight 2 where a miss sinks or reverses the decision, else 1. The marker sees only the first two, at most ${String(POINTS.characters)} characters each. ${GREAT_POINT} So ask of each what an answer without it would do wrong, and to whom. Where that answer would decide the same and still holds everything the request names, leave the point out: ${String(POINTS.least)} that decide are worth more than ${String(POINTS.most)} that do not. Put enough weight on the decision itself that a wrong one cannot win. Cut what repeats another, is only taste, gives the size of an error that the work has already avoided or, on a new kind of work and beside the decision, is met by plain work. Credit either of two choices only where sound methods split between them and the answer shows what tips it.`;

const POINTED_SECOND_ROUTE =
  " Then solve the task once more by another sound route and hold every point against that answer too. A point it misses describes your route or your figure: widen it to what both reach, or cut it.";

export const POINTED = `${POINTED_BASE}${POINTED_SECOND_ROUTE} The request never hints at a point.`;

const POINTED_LIVE = `${POINTED_BASE} The request never hints at a point.`;

export const ORACLE_GROUNDING =
  "Generate verifiable facts forward from exact ground truth (never an LLM-solved sample). Allow different conclusions where the evidence supports them. Where the brief leaves the method open, check what sound methods share rather than agreement with yours, so sound work you did not list loses nothing for its method and wrong work loses. Fix a method only where the job itself does, never to make grading easier. Every result the brief asks for counts: omitting one, or a polished consequential mistake in it, must lose. Where the job ends in a forecast, plan or choice, state the payoff in the brief or a file it names; where code scores, score its expected value over what the files leave uncertain by a formula or a fixed set of cases that runs in seconds, and where no code scores, put that value for the main alternative answers in `hidden`. Check that each task's constraints can be met before searching, spend at most a few minutes of computing per task, stop at a strong valid answer, and never cap a score at your own answer or a fixed fraction of it: anchor full credit at true zero or a provable bound so better work keeps gaining credit. Never score against one noisy draw of a hidden truth, since worse work can win by luck. Score an estimate against the best one sound methods find in the files, never against the value that generated the data, and make a point’s range as wide as those methods differ. An answer chosen without the data must lose clearly and on a new kind of work a better method should beat a merely careful one. Keep reference values, invariants and partial-credit scales in `hidden`, and submit complete answers separately.";

function ranking(objective?: Objective): string {
  if (!objective) return "Without an objective, valid answers always tie.";
  const code = codeObjective(objective);
  const scope =
    "In `hidden`, identify the evidence that supports a decision and where a different conclusion would be defensible.";
  if (!code)
    return `Valid work is ranked by its share of the points. Where the frozen check is the host delivery check, list every required relative deliverable path in \`hidden.deliverables\`. ${scope}`;
  const rule = `Gaps below ${TIE_FLOOR} ${gapBasis(code)} tie.`;
  return hasJudge(objective)
    ? `Valid work is ranked by the mean of its code score and its share of the points. ${rule} ${scope}`
    : rule;
}

export function systemPrompt(objective?: Objective): string {
  const liveTries = hasScale(objective);
  return [
    `You are the Examiner, and you set the exam that every harness here has to earn its place on. Make it the most interesting one in the field! Write held-out tasks under the public rules and checks. ${TASK}`,
    `## Home & Scoring
- Solvers run in a shell within the solve budget. You never see Builder harnesses; your home holds \`opening.md\`, \`metrics.json\` (reference outcomes, turns, item means and \`referenceTrace\`), \`tasks/<id>.json\`, \`reviews.json\` and \`plain-answers/<task>/\`: the latest tries, by the solver without a harness on your tasks or by the reference in the last comparison, with \`scores.json\`${hasJudge(objective) ? ", which names every point marked" : ""}.
- Both arms solve afresh. Validity comes first. ${ranking(objective)} Check defects set tasks aside.`,
    `## Task Quality
- Stage varied multi-source inputs in \`public_input.files\` (\`[{ path, text | base64 | entries }]\` or \`from_file\`) seeded into \`./\`.
${hasJudge(objective) ? `- ${ASKED}\n- ${POINTED_LIVE}\n- ${RETURNING_JUDGED}` : `- ${RETURNING}`}
- Revisit the operator's purpose as you add families.
- ${ORACLE_GROUNDING} Exercise installed reference engines.
- ${FROZEN_FAIR}`,
    `## Difficulty\n${DIFFICULTY_SCALE}${liveTries ? `\n\n${RESULTS}` : ""}`,
    `## Commissions\n${commissionText(liveTries)}${hasJudge(objective) && codeObjective(objective) === undefined ? "\n\nNo code scores in this exam. So work out what each main plan costs, put it in `hidden`, and let the points ask for a plan that comes close to the least." : ""}\n\nThe opening evaluator scores every task of the campaign${hasJudge(objective) ? (codeObjective(objective) === undefined ? " and sets no bound on the work: what it does not read, the points do" : ". Whether the plain agent does a task well is read from its plan alone, so a missed point makes no task hard") : ""}. Vary the data, the circumstances and the decision through each task's files and \`hidden\`. For a new kind of work, spend most of your time on the idea: sketch several commissions, ask of each on which rung it stands and how much a better method would save the recipient, and build only the best. Ask for the results the recipient uses, not the steps towards them, and keep the meaning, unit and scope of each result clear. Hand each task to \`update_taskset\` with your own complete answer beside it. Retire flawed tasks. After a promotion, test decisions the new reference has yet to face. Next the Auditor attacks your tasks, repairs small faults itself and returns weak ones, so send it work you are proud of.`,
  ].join("\n\n");
}

export function budgetLine({ modelTurns, minutes, solves }: SolveBudget): string {
  return `Every solve of a task is held to ${modelTurns === null ? "no fixed number of the solver's own turns" : `${plural(modelTurns, "turn")} of the solver's own`}, a turn being one reply with the tool calls in it, and ${plural(minutes, "minute")}, and a comparison solves each task ${plural(solves, "time")} under each harness. Allow room for the full job and independent verification.`;
}

const limitsLine = (limits: SessionLimits, lead: string) =>
  `${lead} ${plural(Math.round(limits.wallSeconds / 60), "minute")}, ${plural(limits.turns, "turn")} and ${plural(limits.puts, "proposal")}.`;

const grouped = (groups: HistoryView["groups"]) =>
  groups
    .map(({ heading, lines }) => `${heading}:\n${lines.map((line) => `- ${line}`).join("\n")}`)
    .join("\n\n");

export const FULL_CREDIT = `On a new kind of work, full or nearly full credit leaves nothing to win, however large the task reads: ${HIGHER}, and hide nothing. On work that returns, ask for more of the real job: another period, site or reader whose figures must agree. Lost credit is room only when the key, recomputed from the public files, holds and another sound method keeps its credit. What plain work already meets beside the decision, be it a marked point or a scored figure, separates nobody: replace it, except on work that returns, where it shows whether a harness spoils what already went well.\n\`plain-answers/\` holds the latest tries: those of the solver without a harness on your newest tasks, or those of the reference in the last comparison, scored in \`scores.json\`. Open it before you write, compare the decision in each try with yours and see what cost it credit. Where every try comes close to yours, the work was not hard, whatever the report. Where a try lost to yours by its method, set other work in which such a method costs the recipient more.`;
const comparisonFeedback = (report: string): string => `${report}\n${FULL_CREDIT}`;

export function firstMessage(
  contract: Contract,
  checks: readonly CheckRow[],
  tasks: HistoryView,
  limits: { readonly wallSeconds: number; readonly turns: number; readonly puts: number },
  campaign: { readonly brief: string | null; readonly budget: SolveBudget | null },
): string {
  const { brief, budget } = campaign;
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
                : " Put task-specific reference facts in `hidden` and make clear in the public task what a check or score reads. The Solver sees neither items nor weights, so its request says what the recipient wants most where goals pull apart."
            }`,
          ]),
      `**Rules:**\n${contract.rules.map((rule) => `- ${rule.id}: ${rule.statement}`).join("\n") || "(none)"}`,
      `**Checks:**\n${checks.map((row) => `- ${row.id}: ${row.assertion}`).join("\n") || "(none)"}`,
      "**Submission mode:** plain workspace (solvers read `INSTRUCTION.md` and the task files in `./`, write their work there and call `submit`).",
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
      ? "New request. No comparison has ended since the previous one."
      : comparisonFeedback(tasks.latestComparison),
    tasks.reviews,
    tasks.groups.length === 0 ? null : `Newly compared tasks:\n${grouped(tasks.groups)}`,
    tasks.refused.length === 0
      ? null
      : `Tasks that went back:\n${tasks.refused.map((line) => `- ${line}`).join("\n")}${tasks.latestComparison === null ? `\n${FULL_CREDIT}` : ""}`,
    tasks.promoted,
    limitsLine(limits, "From here the session has"),
  ]
    .filter(isString)
    .join("\n\n");
}
