import { type Static, Type } from "typebox";
import { DRAFT_NOTES_HEADING } from "../campaign/opening.ts";
import { formatForeignFiles } from "../harness/setup.ts";
import type { Control } from "../kernel/acceptance.ts";
import { type AnswerFile, type ControlFile, textFiles } from "../kernel/answer-files.ts";
import { TIE_FLOOR } from "../kernel/compare.ts";
import {
  codeObjective,
  hasJudge,
  type Objective,
  rubricFaults,
  type RubricItem,
} from "../kernel/contract.ts";
import { append } from "../kernel/log.ts";
import {
  deliverablesFault,
  DELIVERY_CHECK_ID,
  DELIVERY_CHECK_PY,
  isHostDeliveryCheck,
  pointsFault,
} from "../kernel/points.ts";
import { instructionFault } from "../kernel/task.ts";
import { PER_CHECK_MS, type Task } from "../kernel/verify.ts";
import { TOOL_TREE_DIR } from "../meta/bundle-layout.ts";
import { capturedJsonStringify, decodedJsonText, parseJsonAs } from "../meta/json-runtime.ts";
import { isString, type JsonObject, type JsonValue, keyIfDefined, textOf } from "../meta/json-shape.ts";
import { isSafePathSegment, join } from "../meta/path.ts";
import { compareCodeUnits, hashJsonValue } from "../meta/digest.ts";
import { decodeOutput, runSync } from "../meta/subprocess.ts";
import { plural } from "../meta/text.ts";
import { ending, text, tool } from "../tools/answer.ts";
import { COMMISSION } from "./commission.ts";
import { ASKED, budgetLine, FAIR, ORACLE_GROUNDING, POINTED, type SolveBudget, TASK } from "./prompt.ts";
import { fromHome } from "./shell.ts";

interface DraftControl {
  readonly task: number;
  readonly answer: JsonValue;
  readonly files?: readonly ControlFile[];
}
export interface Draft {
  readonly domain: string;
  readonly scope: string;
  readonly conventions: string;
  readonly rules: readonly { readonly id: string; readonly statement: string; readonly source: string }[];
  readonly evaluatorLanguage?: "python" | "typescript";
  readonly submittedDir?: "submitted";
  readonly checks: readonly {
    readonly id: string;
    readonly rule: string;
    readonly rules?: readonly string[];
    readonly assertion: string;
    readonly tools?: readonly string[];
  }[];
  readonly evaluator: string;
  readonly objective?: Objective;
  readonly objectiveTools?: readonly string[];
  readonly tasks: readonly {
    readonly family: string;
    readonly publicInput: JsonValue;
    readonly hidden: JsonValue;
  }[];
  readonly accept: readonly DraftControl[];
  readonly baseline?: readonly DraftControl[];
  readonly reject: readonly (DraftControl & { readonly check: string })[];
}
export type RubricLane = "judged" | "code-only";
export interface DraftReading {
  readonly faults: readonly string[];
  readonly notes: readonly string[];
  readonly auditsLeft?: number;
  readonly trial?: readonly string[];
}
interface DraftingTerms {
  readonly previousFindings?: () => readonly string[];
  readonly trial?: () => readonly string[];
  readonly limits: { readonly wallSeconds: number; readonly turns: number; readonly puts: number };
  readonly id: string;
  readonly log: string;
  readonly prompt: string;
  readonly budget: SolveBudget;
  readonly lane?: RubricLane;
  readonly reading: (draft: Draft, home?: string, signal?: AbortSignal) => Promise<DraftReading>;
}

const EXAMPLES = 3;
const nonEmpty = (description?: string) =>
  Type.String({ minLength: 1, ...keyIfDefined("description", description) });
const nonBlank = (description?: string) =>
  Type.String({ pattern: "\\S", ...keyIfDefined("description", description) });
const optStrs = (description: string) => Type.Optional(Type.Array(nonEmpty(), { description }));
const TEXT_FILE = Type.Object({ path: nonEmpty(), text: Type.String() });
export const TEXT_FILES = Type.Optional(
  Type.Array(
    Type.Union([
      TEXT_FILE,
      Type.Object({ path: nonEmpty(), base64: nonEmpty() }),
      Type.Object({ path: nonEmpty(), entries: Type.Array(TEXT_FILE) }),
    ]),
    {
      description:
        'Deliverable files: [{ path, text }, { path, base64 }, or { path, entries }]. Load from disk via "text": { "from_file": "<path>" } or "base64": { "from_file": "<path>" }.',
    },
  ),
);
const CLOSED = { additionalProperties: false };
const CONTROL = {
  task: Type.Integer({ minimum: 0, description: "Index into `tasks` (from 0)." }),
  files: TEXT_FILES,
};
const TOOLS_DESCRIPTION = "Host or `.toolchain/` binaries invoked on `PATH` or via `runtime.tools.run`.";
const RUBRIC_ITEM_NAME = Type.String({
  pattern: "^[a-z][a-z0-9-]*$",
  description: "Any name but `holistic` and `objective`.",
});
const RUBRIC_ITEM_CODE = Type.Object({
  id: RUBRIC_ITEM_NAME,
  weight: Type.Number({ exclusiveMinimum: 0 }),
  kind: Type.Optional(Type.Literal("code")),
});
const RUBRIC_ITEM_JUDGE = Type.Object(
  {
    id: RUBRIC_ITEM_NAME,
    kind: Type.Literal("judge"),
    criterion: nonEmpty(
      "Name what the recipient must be able to decide, do or rely on across task families. Asking for checks, uncertainty or traceability as such rewards show.",
    ),
  },
  { additionalProperties: false },
);
const CHECKER_FIELDS = {
  evaluator: Type.Union([nonEmpty("Python evaluator source."), Type.Object({ from_file: nonEmpty() })]),
  accept_controls: Type.Array(Type.Object(CONTROL, CLOSED)),
  baseline_controls: Type.Optional(
    Type.Array(Type.Object(CONTROL, CLOSED), {
      description:
        "For quantitative objectives, supply a lesser answer that still passes every check. It shows that the score moves.",
    }),
  ),
  reject_controls: Type.Array(
    Type.Object({ ...CONTROL, check: Type.String({ description: "Check id that must refuse it." }) }, CLOSED),
  ),
};
const JUDGED_CHECKER_FIELDS = {
  evaluator: Type.Optional(CHECKER_FIELDS.evaluator),
  accept_controls: CHECKER_FIELDS.accept_controls,
  baseline_controls: CHECKER_FIELDS.baseline_controls,
  reject_controls: Type.Optional(CHECKER_FIELDS.reject_controls),
};
const TASK_FIELDS = {
  family: nonBlank(
    "Distinct structural problem archetype shared across sibling tasks (not one domain-wide umbrella label).",
  ),
  public_input: Type.Unknown(),
  hidden: Type.Unknown({ description: "What the evaluator scores this task from." }),
};
const CHECK_ITEM = Type.Object({
  id: Type.String({ pattern: "^check-[a-z0-9-]+$" }),
  rule: Type.String({ description: "Primary rule id enforced." }),
  rules: optStrs("Extra rule ids enforced."),
  assertion: nonEmpty("Property verified, in one sentence."),
  tools: optStrs(TOOLS_DESCRIPTION),
});
const DRAFT_COMMON = {
  domain: nonEmpty("Domain name."),
  scope: nonEmpty(
    "What tasks may ask, as broad as the operator's prompt. It bounds every task written later and tells the Builder what to prepare for, so listing only the examples' kinds of work or fixing a size narrows both.",
  ),
  conventions: Type.String({
    description: "Practitioner defaults (units, rounding, notation); avoid stating solution procedures.",
  }),
  rules: Type.Array(
    Type.Object({ id: Type.String({ pattern: "^R[0-9]+$" }), statement: nonBlank(), source: nonBlank() }),
    {
      minItems: 1,
      description:
        "Pass/fail validity rules only (put ranking or optimisation goals in `objective` instead of `rules`, and refer to the files each request names rather than fixing one filename layout across the domain).",
    },
  ),
  tasks: Type.Array(Type.Object(TASK_FIELDS)),
};
const draftParameters = (lane: RubricLane) => {
  const judged = lane === "judged";
  return Type.Object({
    ...DRAFT_COMMON,
    checks: judged ? Type.Optional(Type.Array(CHECK_ITEM)) : Type.Array(CHECK_ITEM, { minItems: 1 }),
    ...(judged ? JUDGED_CHECKER_FIELDS : CHECKER_FIELDS),
    objective: Type.Object(
      {
        quantity: Type.Optional(nonBlank("Objective quantity and unit.")),
        direction: Type.Optional(
          Type.Union([Type.Literal("lower"), Type.Literal("higher")], { description: "Better direction." }),
        ),
        tools: optStrs(TOOLS_DESCRIPTION),
        items: Type.Optional(
          Type.Array(judged ? Type.Union([RUBRIC_ITEM_CODE, RUBRIC_ITEM_JUDGE]) : RUBRIC_ITEM_CODE, {
            minItems: 1,
            description: judged
              ? 'Set objective.quantity and direction: "higher" with items. Declare one unweighted judge item naming the consequential distinction in a private, single-line criterion (20-220 characters); only add weighted `[0, 1]` code items (`scores[id]`) when a continuous quantity rewards a better method. The Solver sees neither items nor weights, so say in each request what the recipient wants most where goals pull apart.'
              : 'Weighted `[0, 1]` `code` rubric items (`quantity` + `direction: "higher"` required), each mapped to `scores[id]`. The Solver sees neither items nor weights, so say in each request what the recipient wants most where goals pull apart.',
          }),
        ),
      },
      { description: "Objective spec (or empty when validity-only)." },
    ),
  });
};
type DraftArgs = Static<ReturnType<typeof draftParameters>>;
type CheckerSource = Pick<
  DraftArgs,
  "evaluator" | "accept_controls" | "baseline_controls" | "reject_controls" | "tasks"
>;

const LANE_CHOICE = `Rank valid work by what able solvers still do differently, because whatever they all get right ranks nobody!
- Both suit a plan that comes with its reasons, so they suit most commissions. One weighted \`code\` item charges the plan its expected cost, and the points read what the recipient needs beside it: the figures the plan rests on, the advice and its limits. Valid work is then ranked by the mean of both. One small evaluator serves every such task when \`hidden\` holds the cost of each choice, worked out by you beforehand, with the limits the plan must keep.
- Points alone suit work that ends without a plan anybody can charge, as in some review and advice. Declare one unweighted \`judge\` item, whose criterion says what the points of every task establish together. Omit \`evaluator\`, \`checks\` and \`reject_controls\` and list each task's required relative file paths in \`hidden.deliverables\`: the host supplies a fixed delivery check verifying every required file exists, is non-empty and opens cleanly, and a wrong figure that matters is a point.
- Code alone suits work where measurable quantities under hard limits decide, as in much engineering and planning. Where the operator's prompt fixes one quantity with a true zero, such as spend, mass or time, declare it in its own unit without items and return it from \`objective(request, runtime)\`; where tasks can have different goals, read each task's goal from \`hidden\` (declare \`direction: "lower"\` and return \`1 / x\` where a higher positive value \`x\` is better, since the host compares relative gaps and no best value has to be guessed). Numerical ties then stand.`;
const LANE_CODE =
  'This campaign has no judging reviewer. Score only verifiable consequences of a choice. Leave open judgements unscored and never enforce one preferred explanation. Use smooth `[0, 1]` `code` rubric items (`direction: "higher"` in `scores`), or a single scalar `objective` when one natural measure governs.';

export const trialText = (trial: readonly string[]): string =>
  `The original reference tried these examples once each, from the public files alone. One run is weak evidence.\n${trial.map((line) => `- ${line}`).join("\n")}\nIts answers are in \`plain-answers/<task>/\`. Open them before you change anything. Without a valid answer, is the work wrong, the brief unclear, or does the check ask for more than the public files do?`;

const systemPromptOf = (lane: RubricLane): string =>
  [
    "You are the Examiner, and this exam sets the bar for everything that follows. Make it the most interesting one in the field! Draft it from the operator's prompt: public rules, scope, conventions, checks, objective, example tasks, and controls.",
    `## What the recipient needs
- Before choosing examples or checks, ask what the operator expects the Solver to decide. Respect choices fixed by standards or instructions. Where selecting sources, choosing a method or interpreting evidence is part of the job, leave that work to the Solver. Give enough public evidence to justify a choice in the requested work.
- For each essential question, take a good answer and remove or reverse only that conclusion. Could it still win, even with a small numerical lead? If so, make it a point where available, or score its verifiable consequence where code scores.`,
    `## Workspace & Contract
- ${TASK}
- Put each task's brief in \`INSTRUCTION.md\` with inputs under \`public_input.files\` (\`[{ path, text | base64 | entries }]\` or \`{"from_file": "<path>"}\`). Use contrasting examples of the full job. A required working file cannot be replaced by a summary.
${lane === "judged" ? `- ${ASKED}\n- Where points rank the work, this is how they do it. ${POINTED}\n` : ""}- Require every file the recipient will use, and no other.
- Check only published rules, scope, conventions and cited standards. Reserve validity for work the recipient could not use: a required file missing or unreadable, or a hard limit of the job itself broken, never the length of a text. Wrong or contradicting figures cost credit in the score, by how much they change for the recipient.
- Open required files. Where code scores a figure, verify the data behind it. Avoid pixel heuristics and regex grading of prose. Cite standards without restating procedures. ${FAIR}`,
    `## Ranking valid work
- Choose how to rank valid answers; treat any grading formula in the brief as a proposal.
- Validity comes first; pairwise gaps below ${TIE_FLOOR} (of the larger magnitude or on [0, 1]) tie. ${lane === "judged" ? LANE_CHOICE : LANE_CODE}
- ${ORACLE_GROUNDING} For a single positive quantity such as spend, mass or time, prefer declaring the raw scalar quantity without items; where \`[0, 1]\` code items score, scale averaged excess losses linearly (never \`1 / (1 + r)\`, \`exp(-c * r)\`, or flat-top deadbands).`,
    `## Commissions\n${COMMISSION}`,
    `## Check Program
${lane === "judged" ? "- On a points-only exam (one `judge` item, no code items), omit `evaluator`, `checks` and `reject_controls`, and put each task's required relative file paths in `hidden.deliverables`: the host supplies the fixed delivery check.\n" : ""}- Where code scores (or a domain requires hard-limit checks beyond deliverable readability), write \`evaluator.py\` in Python: \`check(check_id, request, runtime)\`, and where code scores, \`score(item_id, request, runtime)\` in \`[0, 1]\` or scalar \`objective(request, runtime)\`. \`CHECKS\`/\`SCORES\` dicts take precedence.
- This one evaluator scores every task of the campaign, and none can be added later, so keep it small and sure! A few plain readers that each do one thing well carry every kind of work the commission calls for. Later tasks ask for other files than these examples do, so the check that a required file is there passes a workbook, a Word report, slides and a PDF as readily as text. Where code scores, let it read figures, dates, identifiers and a choice whose exact words the request gives.${lane === "judged" ? " What it asks for in free words or a free layout needs no code: make a point of the mistake that would matter there, since a marker reads it far better." : ""} Read each task's file names and field names, requested results, references, options, payoffs, limits and tolerances from \`hidden\`, never from a family name. Answer an audit finding with a simpler reader or none, never with one more special case. What a removed reader covered ${lane === "judged" ? "becomes a point" : "leaves the request too"}. Every required file is read by code${lane === "judged" ? " or by a point" : ""}, and no tolerance rests on a reference that can be zero.
- Checks run offline under the installed \`python3\` of your shell, with its libraries but without anything you add to it. Where \`openpyxl\` is there, a check opens a workbook as easily as a CSV file. Let the reader of a delivery decide its form, never the scorer.
- The host copies each file the Solver adds or changes to \`submitted/\` inside read-only \`request["dir"]\`, and the task's own files stand in \`workspace/\`. So a file that the request and your controls call \`memo.docx\` is read at \`submitted/memo.docx\`, and no request names either folder. Install OSS engines into \`.toolchain/bin/<engine>\` (\`<= ${String(PER_CHECK_MS / 60_000)} min\`, deterministic). Return \`{"pass": False, "detail": ...}\` for invalid submissions.`,
    `## Examples, Controls & Acceptance
- Your examples go to practice, and ${lane === "judged" ? "their kinds of work may return later on new files" : "their kinds of work return in half of the exam on new files"}. So choose plans that this profession makes again and again. Here they are still new, so set them as described under Commissions.
- Supply >= ${plural(EXAMPLES, "distinct example task")} (each with \`hidden\`), one specialist \`accept_controls\` entry per example, >= 1 \`reject_controls\` entry per check, and for quantitative objectives a valid but lesser \`baseline_controls\` entry, which must score below accept beyond ${TIE_FLOOR}. It shows that the score moves. How much room the task leaves shows in the reference's own try.
- \`draft_exam\` checks determinism, coverage, empty-workspace rejection, file/basename/swap/hidden probes and baseline separation before Draft Auditor review. When the budget allows, the reference tries each example before the review. You see how it did${lane === "judged" ? ", with any points marked," : ""} before the review and may revise. The trial refuses nothing.`,
  ].join("\n\n");

const twice = (ids: readonly string[]): string | undefined => ids.find((id, i) => ids.indexOf(id) !== i);

function controlFaults(draft: Draft): string[] {
  const controls = [
    ...draft.accept.map(({ task }) => [task, "an accept control"] as const),
    ...(draft.baseline ?? []).map(({ task }) => [task, "a baseline control"] as const),
    ...draft.reject.map(({ task, check }) => [task, `a reject control for ${check}`] as const),
  ];
  const faults: string[] = [];
  for (const [task, named] of controls)
    if (draft.tasks[task] === undefined)
      faults.push(
        `${named} names example ${String(task)}, and the examples are 0 to ${String(draft.tasks.length - 1)}`,
      );
  for (const i of draft.tasks.keys()) {
    const count = draft.accept.filter(({ task }) => task === i).length;
    if (count !== 1)
      faults.push(
        `example ${String(i)} has ${plural(count, "accept control")}, and each example takes exactly one`,
      );
  }
  const [checkIds, rejectedIds] = [
    new Set(draft.checks.map(({ id }) => id)),
    new Set(draft.reject.map(({ check }) => check)),
  ];
  for (const id of checkIds) if (!rejectedIds.has(id)) faults.push(`check ${id} has no reject control`);
  for (const { check } of draft.reject)
    if (!checkIds.has(check))
      faults.push(`a reject control names ${check}, and the draft holds no such check`);
  if (codeObjective(draft.objective) !== undefined && (draft.baseline ?? []).length === 0)
    faults.push(
      "the draft declares a quantitative objective and supplies no baseline_controls entry: supply a lesser answer, which passes checks and scores worse than the corresponding accept control",
    );
  return faults;
}

function evaluatorFaults(draft: Draft): string[] {
  if (draft.evaluator.trim() === "") return ["supply `evaluator` source in Python"];
  const parsed = runSync(
    [
      "python3",
      "-B",
      "-c",
      "import symtable, sys; print(*(s.get_name() for s in symtable.symtable(sys.stdin.read(), '<evaluator>', 'exec').get_symbols() if s.is_local()))",
    ],
    { input: draft.evaluator, timeout: 5000 },
  );
  if (parsed.exitCode !== 0)
    return [
      `the Python check program did not parse: ${decodeOutput(parsed.stderr).trim().split("\n").at(-1) ?? "syntax error"}`,
    ];
  const names = new Set(decodeOutput(parsed.stdout).trim().split(" "));
  const defines = (...any: string[]) => any.some((name) => names.has(name));
  const [hasScores, hasObjective] = [defines("SCORES", "scores", "score"), names.has("objective")];
  const scored = codeObjective(draft.objective);
  const hasItems = (scored?.items?.length ?? 0) > 0;
  const scores = "`SCORES` / `def score(item_id, request, runtime)`";
  return [
    !defines("CHECKS", "checks", "check") &&
      "the check program does not define `CHECKS` / `def check(check_id, request, runtime)`",
    scored !== undefined &&
      !hasItems &&
      !hasObjective &&
      "the draft declares an objective, and the check program does not define `def objective(request, runtime)`",
    hasScores &&
      !hasItems &&
      hasJudge(draft.objective) &&
      "declare code items for the defined scores or remove the unused scores before judging",
    hasItems &&
      !hasScores &&
      `the draft declares objective.items, and the check program does not define ${scores}`,
    draft.objective?.items !== undefined &&
      hasObjective &&
      `the draft declares objective.items, which uses ${scores} rather than \`def objective\``,
  ].filter(isString);
}

const checkRuleIds = (check: {
  readonly rule: string;
  readonly rules?: readonly string[] | undefined;
}): string[] => [...new Set([check.rule, ...(check.rules ?? [])])];

export function draftFaults(draft: Draft, lane: RubricLane = "judged"): string[] {
  const [ruleIds, checkIds] = [draft.rules.map(({ id }) => id), draft.checks.map(({ id }) => id)];
  const ruleSet = new Set(ruleIds);
  const faults = [...evaluatorFaults(draft), ...rubricFaults(draft.objective, checkIds)];
  if (lane === "code-only" && hasJudge(draft.objective))
    faults.push(
      'kind: "judge" rubric items require a first-party judging reviewer; this campaign seats none, so express every objective item as a deterministic code item in scores',
    );
  const again = twice(ruleIds) ?? twice(checkIds);
  if (again !== undefined) faults.push(`${again} is named twice: an id names one rule or one check`);
  for (const check of draft.checks)
    for (const rule of checkRuleIds(check))
      if (!ruleSet.has(rule))
        faults.push(`check ${check.id} enforces ${rule}, and the draft holds no such rule`);
  for (const [owner, tools] of [
    ...draft.checks.map(({ id, tools: t }) => [`check ${id}`, t ?? []] as const),
    ["objective", draft.objectiveTools ?? []] as const,
  ]) {
    for (const toolId of tools)
      if (!isSafePathSegment(toolId)) faults.push(`${owner} names invalid verifier tool ${toolId}`);
  }
  if (draft.tasks.length < EXAMPLES)
    faults.push(
      `the draft holds ${plural(draft.tasks.length, "example task")}, and at least ${String(EXAMPLES)} are needed`,
    );
  if (draft.checks.length === 0)
    faults.push(
      "supply at least one check (or omit `evaluator` and `checks` on a points-only exam to use the host delivery check)",
    );
  if (draft.tasks.some((t) => t.hidden === null))
    faults.push("every example needs `hidden` values, since the evaluator scores later tasks from theirs");
  else if (hasJudge(draft.objective)) {
    const hostDelivery = isHostDeliveryCheck(draft.evaluator);
    for (const [i, { hidden }] of draft.tasks.entries()) {
      const fault = pointsFault(hidden);
      if (fault !== null) faults.push(`example ${String(i)}: ${fault}`);
      if (hostDelivery) {
        const missing = deliverablesFault(hidden);
        if (missing !== null) faults.push(`example ${String(i)}: ${missing}`);
      }
    }
  }
  const seen = new Map<string, number>();
  for (const [i, { publicInput }] of draft.tasks.entries()) {
    if (publicInput === null) faults.push(`example ${String(i)} has no public input`);
    else {
      const unbriefed = instructionFault(publicInput);
      if (unbriefed !== null) faults.push(`example ${String(i)} has ${unbriefed}`);
      const key = hashJsonValue(publicInput);
      const first = seen.get(key);
      if (first !== undefined)
        faults.push(`example ${String(i)} repeats example ${String(first)}'s public input`);
      else seen.set(key, i);
    }
  }
  return [...faults, ...controlFaults(draft)];
}

function draftedFrom(args: DraftArgs): Draft {
  const { quantity, direction, items, tools } = args.objective;
  const rubric: readonly RubricItem[] | undefined = items?.map((item) =>
    item.kind === "judge"
      ? { id: item.id, kind: item.kind, criterion: item.criterion }
      : { id: item.id, weight: item.weight, ...keyIfDefined("kind", item.kind) },
  );
  const objective: Objective | undefined =
    quantity !== undefined && direction !== undefined
      ? {
          quantity,
          direction,
          ...keyIfDefined("scale", rubric && ("unit" as const)),
          ...keyIfDefined("items", rubric),
        }
      : undefined;
  const { domain, scope, conventions, rules } = args;
  const hostDelivery =
    hasJudge(objective) &&
    codeObjective(objective) === undefined &&
    args.evaluator === undefined &&
    (args.checks === undefined || args.checks.length === 0);
  const checks = hostDelivery
    ? [
        {
          id: DELIVERY_CHECK_ID,
          rule: rules[0]?.id ?? "R1",
          assertion: "Every file in hidden.deliverables exists, is non-empty, and opens cleanly.",
        },
      ]
    : (args.checks ?? []);
  return {
    domain,
    scope,
    conventions,
    rules,
    evaluatorLanguage: "python",
    submittedDir: "submitted",
    checks,
    ...checkerFields(args, hostDelivery),
    ...keyIfDefined("objective", objective),
    ...keyIfDefined("objectiveTools", tools),
  };
}

export function drafting(
  terms: DraftingTerms,
  within: <T>(action: () => Promise<T>) => Promise<T>,
  home?: string,
) {
  const { limits } = terms;
  const lane: RubricLane = terms.lane ?? "judged";
  let tries = 0;
  let done: "stands" | "finished" | null = null;
  const put = tool(
    fromHome(home, {
      name: "draft_exam",
      description: "Put a whole draft of the exam to the host's reading, as the system prompt says.",
      parameters: draftParameters(lane),
      execute: async (args: DraftArgs, _api, context) => {
        if (done !== null) throw new Error("No further draft can be submitted.");
        const draft = draftedFrom(args);
        const seen = capturedJsonStringify(draft);
        const { quantity, direction, items } = args.objective;
        const unformed = [
          ...(draft.objective !== undefined || (quantity ?? direction ?? items) === undefined
            ? []
            : [
                "the objective is a quantity with its direction (and any items), or nothing: this draft gives part of one",
              ]),
          ...draftFaults(draft, lane),
        ];
        const reading: DraftReading =
          unformed.length > 0
            ? { faults: unformed, notes: [] }
            : await within(async () => await terms.reading(draft, home, context.abortSignal));
        const { faults, auditsLeft, trial } = reading;
        const foreignNote = formatForeignFiles(
          home === undefined ? null : join(home, TOOL_TREE_DIR),
          " in .toolchain/ cannot run on Linux",
        );
        const notes = [...reading.notes, ...(foreignNote === null ? [] : [foreignNote])];
        if (trial !== undefined) {
          const noteBlock =
            notes.length > 0 ? `\n${[DRAFT_NOTES_HEADING, ...notes.map((n) => `- ${n}`)].join("\n")}` : "";
          const judged = hasJudge(draft.objective);
          const hasCode = codeObjective(draft.objective) !== undefined;
          const codeClause = hasCode ? ", or let the quantity reward a better method further" : "";
          const judgeClause = !judged
            ? ""
            : hasCode
              ? " Drop any code item that only repeats figures the points read, and any point beside the decision that plain work already meets."
              : " Drop any point beside the decision that plain work already meets.";
          return text(
            `${trialText(trial)}${noteBlock}\nWhere this try already scores nearly full, no harness can show that it works better: give the recipient a bigger decision, with more units under one limit, a scarcer resource or a more lopsided payoff${codeClause}.${judgeClause} Revise the exam where this shows a problem, or put the same draft again to go on to the review. This one is not counted.`,
          );
        }
        if (unformed.length === 0) tries += 1;
        if (faults.length === 0) {
          append(terms.log, "exam.drafted", { session: terms.id, draft: parseJsonAs<JsonObject>(seen) });
          done = "stands";
          return ending(text("The draft stands: it is the campaign's exam. The session ends here."));
        }
        const lines = [
          `The draft does not stand. ${plural(faults.length, "fault")}:`,
          ...faults.map((f) => `- ${f}`),
          ...(notes.length > 0 ? [DRAFT_NOTES_HEADING, ...notes.map((n) => `- ${n}`)] : []),
        ];
        if (auditsLeft === 0 || tries >= limits.puts) {
          done = "finished";
          const limit = auditsLeft === 0 ? "No audits remain." : "No submissions remain.";
          return ending(text([...lines, `${limit} This session ends without freezing.`].join("\n")));
        }
        if (auditsLeft !== undefined) lines.push(`${plural(auditsLeft, "audit")} left.`);
        lines.push("Correct the faults or retry an inconclusive audit.");
        return text(lines.join("\n"));
      },
    }),
  );
  const opening = () => {
    const findings = terms.previousFindings?.() ?? [];
    const brief = `The operator's prompt:\n\n${terms.prompt}\n\n${budgetLine(terms.budget)}\n\nThis session has ${plural(Math.round(limits.wallSeconds / 60), "minute")}, ${plural(limits.turns, "turn")} and ${plural(limits.puts, "draft")}.`;
    const trial = terms.trial?.() ?? [];
    return [
      brief,
      ...(trial.length === 0 ? [] : [trialText(trial)]),
      ...(findings.length === 0
        ? []
        : [`Last reviewed draft. Check which findings still apply:\n${findings.join("\n")}`]),
    ].join("\n\n");
  };
  return {
    kind: "draft" as const,
    system: systemPromptOf(lane),
    opening: opening(),
    compacted: opening,
    started: {
      limits: { wallSeconds: limits.wallSeconds, turns: limits.turns, tries: limits.puts },
      prompt: terms.prompt,
    },
    tools: [put],
    enters: `A draft enters the exam through ${put.name}, and .toolchain/ in your home is frozen beside it for declared verifier tools; nothing else in your home enters the exam`,
    nudge: `Put a draft with ${put.name}`,
    finish:
      "End the session without an exam, only where none can be drafted for the prompt. Say in one or two sentences why.",
    done: () => done,
    counted: () => ({ tries, stands: done === "stands" }),
    result: () => ({ puts: tries, held: [], refused: [] }),
  } as const;
}

const PLANTED_TEXT_MIN_BYTES = 64;

export interface Witness {
  readonly answer: JsonValue;
  readonly files?: readonly AnswerFile[];
}

const deliveryOf = <F extends { readonly path: string }>(files: readonly F[] | undefined) => ({
  answer: { files: (files ?? []).map(({ path }) => path).toSorted(compareCodeUnits) },
  ...keyIfDefined("files", files),
});

export const witnessOf = (files: Parameters<typeof textFiles>[0]): Witness => deliveryOf(textFiles(files));

export const witnessFingerprints = ({ files = [] }: Witness): string[] =>
  files.flatMap((file) => {
    const bytes =
      file.text !== undefined ? Buffer.byteLength(file.text) : Buffer.from(file.base64, "base64").length;
    return bytes >= PLANTED_TEXT_MIN_BYTES ? [hashJsonValue(file.text ?? file.base64)] : [];
  });

function checkerFields(args: CheckerSource, hostDelivery = false) {
  const controlOf = ({ task, files }: CheckerSource["accept_controls"][number]) => ({
    task,
    ...deliveryOf(files),
  });
  const reject =
    hostDelivery && (args.reject_controls === undefined || args.reject_controls.length === 0)
      ? [{ task: 0, answer: { files: [] }, files: [], check: DELIVERY_CHECK_ID }]
      : (args.reject_controls ?? []).map((row) => ({ ...controlOf(row), check: row.check }));
  return {
    evaluator: hostDelivery ? DELIVERY_CHECK_PY : textOf(args.evaluator),
    tasks: args.tasks.map(({ family, public_input, hidden }) => ({
      family,
      // SAFETY: draft_exam task public_input and hidden are JSON values resolved by fromHome.
      publicInput: public_input as JsonValue,
      // SAFETY: draft_exam task hidden field is a JSON value resolved by fromHome above.
      hidden: decodedJsonText((hidden ?? null) as JsonValue),
    })),
    accept: args.accept_controls.map(controlOf),
    ...keyIfDefined("baseline", args.baseline_controls?.map(controlOf)),
    reject,
  };
}

export const draftContentDigest = (
  instrument: string,
  tasks: readonly Task[],
  controls: readonly Control[],
): string =>
  hashJsonValue({
    instrument,
    tasks,
    accept: controls.filter((c) => c.refusedBy === null && c.baseline !== true),
  });
