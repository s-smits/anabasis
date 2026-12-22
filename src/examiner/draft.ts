import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { DRAFT_NOTES_HEADING } from "../campaign/opening.ts";
import { formatForeignFiles } from "../harness/setup.ts";
import { type Checker, checkerDigest, type Control } from "../kernel/acceptance.ts";
import { type AnswerFile, type ControlFile, textFiles } from "../kernel/answer-files.ts";
import { TIE_TOLERANCE } from "../kernel/compare.ts";
import {
  answerFormatFault,
  codeObjective,
  type Contract,
  hasJudge,
  isWorkspaceContract,
  type Objective,
  pointsFault,
  rubricFaults,
  type RubricItem,
} from "../kernel/contract.ts";
import { append, eventsOf, type LogEvent } from "../kernel/log.ts";
import { exampleId, instructionFault } from "../kernel/task.ts";
import { PER_CHECK_MS, type Task } from "../kernel/verify.ts";
import { TOOL_TREE_DIR } from "../meta/bundle-layout.ts";
import { capturedJsonStringify, decodedJsonText, parseJsonAs } from "../meta/json-runtime.ts";
import {
  asRecord,
  isString,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
  textOf,
} from "../meta/json-shape.ts";
import { isSafePathSegment, join } from "../meta/path.ts";
import { errorMessage } from "../meta/process.ts";
import { compareCodeUnits, hashJsonValue, sameJsonValue } from "../meta/digest.ts";
import { decodeOutput, runSync } from "../meta/subprocess.ts";
import { plural } from "../meta/text.ts";
import { ending, text, tool } from "../tools/answer.ts";
import {
  budgetLine,
  FAIR,
  FULL_CREDIT,
  JUDGE_POINTS,
  ORACLE_GROUNDING,
  type SolveBudget,
  TASK,
  TASK_DEPTH,
} from "./prompt.ts";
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
  readonly answerFormat?: JsonValue;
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
const EVALUATOR_TRANSPILER = new Bun.Transpiler({ loader: "ts" });
const nonEmpty = (description?: string) =>
  Type.String({ minLength: 1, ...keyIfDefined("description", description) });
const nonBlank = (description?: string) =>
  Type.String({ pattern: "\\S", ...keyIfDefined("description", description) });
const optStrs = (description: string) => Type.Optional(Type.Array(nonEmpty(), { description }));
const uniqueOrUndef = (list?: readonly string[]) =>
  list !== undefined && list.length > 0 ? [...new Set(list)] : undefined;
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
const CONTROL = {
  task: Type.Integer({ minimum: 0, description: "Index into `tasks` (from 0)." }),
  answer: Type.Optional(Type.Unknown({ description: "Required only when `answer_format` is declared." })),
  files: TEXT_FILES,
};
const TOOLS_DESCRIPTION =
  "Host or `.toolchain/` binaries invoked on `PATH`, via `runtime.tools.run`, or `Bun.spawnSync`.";
const RUBRIC_ITEM_CODE = Type.Object({
  id: Type.String({ pattern: "^[a-z][a-z0-9-]*$" }),
  weight: Type.Number({ exclusiveMinimum: 0 }),
  kind: Type.Optional(Type.Literal("code")),
});
const RUBRIC_ITEM_JUDGE = Type.Object(
  {
    id: Type.String({ pattern: "^[a-z][a-z0-9-]*$" }),
    kind: Type.Literal("judge"),
    criterion: nonEmpty(
      "Name a difference that matters to the intended user and the evidence that makes it credible across task families.",
    ),
  },
  { additionalProperties: false },
);
const CHECKER_FIELDS = {
  evaluator: Type.Union([
    nonEmpty("Evaluator source (Python or TypeScript)."),
    Type.Object({ from_file: nonEmpty() }),
  ]),
  accept_controls: Type.Array(Type.Object(CONTROL)),
  baseline_controls: Type.Optional(
    Type.Array(Type.Object(CONTROL), {
      description:
        "For quantitative objectives, supply a valid answer with a plausible mistake that changes a consequential decision and worsens the overall result.",
    }),
  ),
  reject_controls: Type.Array(
    Type.Object({ ...CONTROL, check: Type.String({ description: "Check id that must refuse it." }) }),
  ),
};
const TASK_FIELDS = {
  family: nonBlank(
    "Distinct structural problem archetype shared across sibling tasks (not one domain-wide umbrella label).",
  ),
  public_input: Type.Unknown(),
  hidden: Type.Unknown({ description: "Null when the task has none." }),
};
export const CHECKER_EXTENSION = Type.Object(
  { ...CHECKER_FIELDS, tasks: Type.Array(Type.Object(TASK_FIELDS), { minItems: 2 }) },
  { additionalProperties: false },
);
export type CheckerExtension = Static<typeof CHECKER_EXTENSION>;

const DRAFT_COMMON = {
  domain: nonEmpty("Domain name."),
  scope: nonEmpty(
    "What tasks may ask; bounds every task written later, so any fixed size bound caps task difficulty.",
  ),
  conventions: Type.String({
    description: "Practitioner defaults (units, rounding, notation); avoid stating solution procedures.",
  }),
  rules: Type.Array(
    Type.Object({ id: Type.String({ pattern: "^R[0-9]+$" }), statement: nonBlank(), source: nonBlank() }),
    {
      minItems: 1,
      description:
        "Pass/fail validity rules only (put ranking or optimisation goals in `objective` instead of `rules`).",
    },
  ),
  answer_format: Type.Optional(
    Type.Unknown({
      description:
        "Optional `answer.json` object schema; omit for plain workspace mode (solvers write files in `./` without `answer.json`).",
    }),
  ),
  evaluator_language: Type.Optional(
    Type.Union([Type.Literal("python"), Type.Literal("typescript")], {
      description: 'Evaluator language ("python" for native evaluator.py, or "typescript" for evaluator.ts).',
    }),
  ),
  checks: Type.Array(
    Type.Object({
      id: Type.String({ pattern: "^check-[a-z0-9-]+$" }),
      rule: Type.String({ description: "Primary rule id enforced." }),
      rules: optStrs("Extra rule ids enforced."),
      assertion: nonEmpty("Property verified, in a sentence a solver may read."),
      tools: optStrs(TOOLS_DESCRIPTION),
    }),
    { minItems: 1 },
  ),
  ...CHECKER_FIELDS,
  tasks: Type.Array(Type.Object(TASK_FIELDS)),
};
const draftParameters = (lane: RubricLane) => {
  const judged = lane === "judged";
  return Type.Object({
    ...DRAFT_COMMON,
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
              ? 'Set objective.quantity and objective.direction with items. Use "higher" for weighted code or a Judge alone. For a scalar with a Judge, keep its direction and set scalarTieBreak. One unweighted judge item names the consequential distinction in a private, single-line criterion (20-220 characters). Reserve holistic and objective for the host.'
              : 'Weighted `[0, 1]` `code` rubric items (`quantity` + `direction: "higher"` required), each mapped to `scores[id]`.',
          }),
        ),
        ...(judged
          ? {
              scalarTieBreak: Type.Optional(
                Type.Literal(true, {
                  description:
                    "Only for a scalar objective with one judge item. Export objective and keep the original units and direction, including lower for losses.",
                }),
              ),
            }
          : {}),
      },
      { description: "Objective spec (or empty when validity-only)." },
    ),
  });
};
type DraftArgs = Static<ReturnType<typeof draftParameters>>;

const FLOOR = `${String(TIE_TOLERANCE * 100)}%`;
const LANE_CHOICE = `By default, score the computed work and let a Judge settle ties. Pair weighted \`code\` items or a scalar \`objective\` with one unweighted \`judge\` item naming the evidence and its consequence. Set \`scalarTieBreak: true\` only for the scalar with a Judge.
- Use the Judge without a scoring function only where a misleading conclusion or figure should outweigh a numerical lead. Keep verifiable essentials in validity.
- Score by code alone only when the computed result is all the recipient needs. Numerical ties then stand.
- ${JUDGE_POINTS}`;
const LANE_CODE =
  'This campaign has no judging reviewer. Score only verifiable consequences of a choice. Leave open judgements unscored and never enforce one preferred explanation. Use smooth `[0, 1]` `code` rubric items (`direction: "higher"` in `scores`), or a single scalar `objective` when one natural measure governs.';

const trialText = (trial: readonly string[]): string =>
  `The reference tried these examples from the first draft to pass the host's checks, once each. One run is weak evidence.\n${trial.map((line) => `- ${line}`).join("\n")}\n${FULL_CREDIT} When it has no valid answer, check whether the work is hard or the brief unclear.`;

const systemPromptOf = (lane: RubricLane): string =>
  [
    "You are the Examiner. Draft the campaign's exam from the operator's prompt: public rules, scope, conventions, checks, objective, example tasks, and controls.",
    `## What the recipient needs
- Before choosing examples or checks, ask what the operator expects the Solver to decide. Respect choices fixed by standards or instructions. Where selecting sources, choosing a method or interpreting evidence is part of the job, leave that work to the Solver. Give enough public evidence to justify a choice in the requested work.
- Imagine two answers with identical correct figures. One calls the conclusion robust even though a plausible alternative reverses it. Would the recipient act differently? If the brief calls for that judgement, make it part of the assignment even when the calculation is prescribed. Rank the verifiable consequences or, where available, use the Judge to assess the reasoning.`,
    `## Workspace & Contract
- ${TASK}
- Prefer **plain workspace mode** (omit \`answer_format\`): put each task's brief in \`INSTRUCTION.md\` with inputs under \`public_input.files\` (\`[{ path, text | base64 | entries }]\` or \`{"from_file": "<path>"}\`). Use contrasting examples of the full job. A required working file cannot be replaced by a summary.
- When one artefact settles quality, require only that artefact.
- Reserve validity for essential, verifiable requirements. Open required files, check their contents and verify the data behind figures. Avoid pixel heuristics and regex grading of prose. Cite standards without restating procedures. ${FAIR}`,
    `## Ranking valid work
- Choose how to rank valid answers; treat any grading formula in the brief as a proposal.
- Validity comes first; pairwise gaps below ${FLOOR} (of the larger magnitude or on [0, 1]) tie. ${lane === "judged" ? LANE_CHOICE : LANE_CODE}
- Polished answers with a consequential mistake must lose. ${ORACLE_GROUNDING} Scale averaged excess losses linearly (clipped affine, never \`1 / (1 + r)\`, \`exp(-c * r)\`, or flat-top deadbands).`,
    `## Difficulty Calibration\n${TASK_DEPTH}`,
    `## Check Program
- Prefer **Python** (\`evaluator_language: "python"\` -> \`evaluator.py\`: \`check(check_id, request, runtime)\` and \`score(item_id, request, runtime)\` in \`[0, 1]\` or scalar \`objective(request, runtime)\`; \`CHECKS\`/\`SCORES\` dicts take precedence; TypeScript also supported).
- Use per-task \`hidden\` data for variations. Keep the contract open to new evaluators via \`update_taskset\`. Fix the cause of an audit finding without prescribing one valid implementation.
- Read deliverables at \`submitted/<path>\` inside read-only \`request["dir"]\`; install OSS engines into \`.toolchain/bin/<engine>\` (\`<= ${String(PER_CHECK_MS / 60_000)} min\`, deterministic). Return \`{"pass": False, "detail": ...}\` for invalid submissions.`,
    `## Examples, Controls & Acceptance
- Supply >= ${plural(EXAMPLES, "distinct example task")} (all with \`hidden\` or none), one specialist \`accept_controls\` entry per example, >= 1 \`reject_controls\` entry per check, and for quantitative objectives a valid \`baseline_controls\` entry making a consequential mistake that scores below accept beyond ${FLOOR}.
- \`draft_exam\` checks determinism, coverage, empty-workspace rejection, file/basename/swap/hidden probes and baseline separation before Draft Auditor review. When the budget allows, the reference first tries each example once. You see how it did before the review and may revise. The trial refuses nothing.`,
  ].join("\n\n");

const NAMING = [
  "$ref",
  "allOf",
  "anyOf",
  "oneOf",
  "if",
  "dependentSchemas",
  "unevaluatedProperties",
  "patternProperties",
];
const twice = (ids: readonly string[]): string | undefined => ids.find((id, i) => ids.indexOf(id) !== i);

function unnamed(schema: JsonValue | undefined, answer: JsonValue, path: string): string[] {
  const held = asRecord(schema);
  if (held === null || NAMING.some((k) => k in held)) return [];
  if (Array.isArray(answer)) return answer.flatMap((item) => unnamed(held.items, item, `${path}[]`));
  const [properties, rest] = [asRecord(held.properties) ?? {}, asRecord(held.additionalProperties)];
  return Object.entries(asRecord(answer) ?? {}).flatMap(([name, value]) => {
    const inner = name in properties ? properties[name] : rest;
    return inner === null ? [`${path}.${name}`] : unnamed(inner, value, `${path}.${name}`);
  });
}

function controlFaults(draft: Draft): string[] {
  const controls = [
    ...draft.accept.map((each) => ({ ...each, named: "an accept control", accept: true })),
    ...(draft.baseline ?? []).map((each) => ({ ...each, named: "a baseline control", accept: true })),
    ...draft.reject.map((each) => ({ ...each, named: `a reject control for ${each.check}`, accept: false })),
  ];
  const faults: string[] = [];
  for (const { task, answer, files, named, accept } of controls) {
    if (draft.tasks[task] === undefined) {
      faults.push(
        `${named} names example ${String(task)}, and the examples are 0 to ${String(draft.tasks.length - 1)}`,
      );
      continue;
    }
    if (draft.answerFormat === undefined) {
      const expected = { files: (files ?? []).map(({ path }) => path).toSorted(compareCodeUnits) };
      if (!sameJsonValue(answer, expected))
        faults.push(
          `${named} of example ${String(task)} carries an answer JSON payload, which plain workspace mode does not accept (solvers submit files only)`,
        );
      continue;
    }
    const unformed = answerFormatFault(draft.answerFormat, answer);
    if (unformed !== null) {
      faults.push(
        `${named} of example ${String(task)} does not follow the answer format (${unformed}): a solver's answer that does not is refused before any check reads it`,
      );
      continue;
    }
    const loose = accept ? [...new Set(unnamed(draft.answerFormat, answer, "$"))] : [];
    if (loose.length > 0)
      faults.push(
        `${named} of example ${String(task)} carries ${loose.join(", ")}, which the answer format does not name: a solver learns an answer's fields from the format alone, so a check that reads one refuses a right answer spelled another way`,
      );
  }
  const acceptCounts = Map.groupBy(draft.accept, ({ task }) => task);
  for (let i = 0; i < draft.tasks.length; i += 1) {
    const count = acceptCounts.get(i)?.length ?? 0;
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
      "the draft declares a quantitative objective and supplies no baseline_controls entry: supply a plausible mistake that passes checks and scores worse than the corresponding accept control",
    );
  return faults;
}

export const isPythonEvaluator = (draft: Pick<Draft, "evaluatorLanguage">): boolean =>
  draft.evaluatorLanguage === "python";

function evaluatorFaults(draft: Draft): string[] {
  const py = isPythonEvaluator(draft);
  if (draft.evaluator.trim() === "") return ["supply `evaluator` source (Python or TypeScript)"];
  let names: Set<string>;
  if (py) {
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
    names = new Set(decodeOutput(parsed.stdout).trim().split(" "));
  } else {
    try {
      names = new Set(EVALUATOR_TRANSPILER.scan(draft.evaluator).exports);
      EVALUATOR_TRANSPILER.transformSync(draft.evaluator);
    } catch (error) {
      return [`the check program did not compile: ${errorMessage(error)}`];
    }
  }
  const [hasChecks, hasScores, hasObj] = [
    names.has("checks") || (py && (names.has("CHECKS") || names.has("check"))),
    names.has("scores") || (py && (names.has("SCORES") || names.has("score"))),
    names.has("objective"),
  ];
  const [verb, checksName, objName, scoresName, objExport] = py
    ? [
        "define",
        "`CHECKS` / `def check(check_id, request, runtime)`",
        "`def objective(request, runtime)`",
        "`SCORES` / `def score(item_id, request, runtime)`",
        "`def objective`",
      ]
    : ["export", "`checks`", "`objective`", "`scores`", "an `objective` export"];
  const scored = codeObjective(draft.objective);
  const [hasItems, judged] = [(scored?.items?.length ?? 0) > 0, hasJudge(draft.objective)];
  return [
    !hasChecks && `the check program does not ${verb} ${checksName}`,
    scored !== undefined &&
      !hasItems &&
      !hasObj &&
      `the draft declares an objective, and the check program does not ${verb} ${objName}`,
    hasObj &&
      !scored &&
      judged &&
      "set objective.scalarTieBreak to true to use the scalar with a Judge, or remove or rename the objective export for direct judging",
    hasScores &&
      !hasItems &&
      judged &&
      "declare code items for the exported scores or remove the unused scores before judging",
    hasItems &&
      !hasScores &&
      `the draft declares objective.items, and the check program does not ${verb} ${scoresName}`,
    hasItems &&
      hasObj &&
      `the draft declares objective.items, which uses ${scoresName} rather than ${objExport}`,
  ].filter(isString);
}

const checkRuleIds = (check: {
  readonly rule: string;
  readonly rules?: readonly string[] | undefined;
}): string[] => [...new Set([check.rule, ...(check.rules ?? [])])];

export function draftFaults(draft: Draft, lane: RubricLane = "judged", minimum = EXAMPLES): string[] {
  if (draft.answerFormat !== undefined && asRecord(draft.answerFormat)?.type !== "object")
    return [
      "the answer format is not a JSON Schema of type object: a solver's answer is one JSON object, which the schema describes",
    ];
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
  if (draft.tasks.length < minimum)
    faults.push(
      `the draft holds ${plural(draft.tasks.length, "example task")}, and at least ${String(minimum)} are needed`,
    );
  const hidden = draft.tasks.filter((t) => t.hidden !== null).length;
  if (hidden !== 0 && hidden !== draft.tasks.length)
    faults.push("some examples carry hidden values and some carry none");
  for (const [i, task] of draft.tasks.entries()) {
    const fault = pointsFault(draft.objective, task.hidden);
    if (fault !== null) faults.push(`example ${String(i)}: ${fault}`);
  }
  const seen = new Map<string, number>();
  for (const [i, { publicInput }] of draft.tasks.entries()) {
    if (publicInput === null) faults.push(`example ${String(i)} has no public input`);
    else {
      const unbriefed = instructionFault(draft, publicInput);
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
  const { quantity, direction, items, tools, scalarTieBreak } = args.objective;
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
          ...keyIfDefined("scale", rubric === undefined || scalarTieBreak ? undefined : ("unit" as const)),
          ...keyIfDefined("scalarTieBreak", scalarTieBreak === true ? true : undefined),
          ...keyIfDefined("items", rubric),
        }
      : undefined;
  const { domain, scope, conventions, rules } = args;
  return {
    domain,
    scope,
    conventions,
    rules,
    // SAFETY: a tool's arguments are JSON the provider parsed.
    ...keyIfDefined("answerFormat", args.answer_format as JsonValue | undefined),
    ...keyIfDefined("evaluatorLanguage", args.evaluator_language),
    submittedDir: "submitted",
    checks: args.checks.map(({ id, rule, rules: extra, assertion, tools: checkTools }) => ({
      id,
      rule,
      ...keyIfDefined("rules", uniqueOrUndef((extra ?? []).filter((each) => each !== rule))),
      assertion,
      ...keyIfDefined("tools", uniqueOrUndef(checkTools)),
    })),
    ...checkerFields(args),
    ...keyIfDefined("objective", objective),
    ...keyIfDefined("objectiveTools", uniqueOrUndef(tools)),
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
        if (done !== null || tries >= limits.puts) throw new Error("No further draft can be submitted.");
        const draft = draftedFrom(args);
        const seen = capturedJsonStringify(draft);
        const { quantity, direction, items, scalarTieBreak } = args.objective;
        const unformed = [
          ...(draft.objective !== undefined ||
          (quantity ?? direction ?? items ?? scalarTieBreak) === undefined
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
        if (trial !== undefined)
          return text(
            `${trialText(trial)}\nRevise the exam where this shows a problem, or put the same draft again. Either goes on to the review, and this one is not counted.`,
          );
        if (unformed.length === 0) tries += 1;
        if (faults.length === 0) {
          append(terms.log, "exam.drafted", { session: terms.id, draft: parseJsonAs<JsonObject>(seen) });
          done = "stands";
          return ending(text("The draft stands: it is the campaign's exam. The session ends here."));
        }
        const foreignNote = formatForeignFiles(
          home === undefined ? null : join(home, TOOL_TREE_DIR),
          " in .toolchain/ cannot run on Linux",
        );
        const notes = [...reading.notes, ...(foreignNote === null ? [] : [foreignNote])];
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

type PreparedWitness =
  { readonly ok: true; readonly witness: Witness } | { readonly ok: false; readonly reason: string };

export function normalizeWitness(
  contract: Contract,
  rawAnswer: unknown,
  rawFiles: Parameters<typeof textFiles>[0] | undefined,
): PreparedWitness {
  let files: AnswerFile[] | undefined;
  if (rawFiles !== undefined) {
    try {
      files = textFiles(rawFiles);
    } catch (error) {
      return { ok: false, reason: errorMessage(error) };
    }
  }
  if (isWorkspaceContract(contract) && rawAnswer !== undefined) {
    return {
      ok: false,
      reason:
        "Plain workspace exams submit files only (no answer JSON payload). Omit `answer` and pass your deliverable files under `files`.",
    };
  }
  const answer: JsonValue = isWorkspaceContract(contract)
    ? { files: (files ?? []).map(({ path }) => path).toSorted(compareCodeUnits) }
    : // SAFETY: a tool's arguments are JSON the provider parsed.
      ((rawAnswer ?? null) as JsonValue);
  const unformed = answerFormatFault(contract.answerFormat, answer);
  return unformed === null
    ? { ok: true, witness: { answer, ...keyIfDefined("files", files) } }
    : {
        ok: false,
        reason: `This answer does not follow the answer format, so a solver's answer like it is refused before any check reads it, and no check was run: ${unformed}`,
      };
}

export function witnessFingerprints(contract: Contract, witness: Witness): string[] {
  if (!isWorkspaceContract(contract)) return [hashJsonValue(witness.answer)];
  return (witness.files ?? []).flatMap((file) => {
    const bytes =
      file.text !== undefined ? Buffer.byteLength(file.text) : Buffer.from(file.base64, "base64").length;
    return bytes >= PLANTED_TEXT_MIN_BYTES ? [hashJsonValue(file.text ?? file.base64)] : [];
  });
}

export function checkerFields(args: CheckerExtension) {
  const controlOf = ({ task, answer, files }: CheckerExtension["accept_controls"][number]) => ({
    task,
    // SAFETY: a tool's arguments are JSON the provider parsed.
    answer:
      answer === undefined
        ? { files: (files ?? []).map(({ path }) => path).toSorted(compareCodeUnits) }
        : (answer as JsonValue),
    ...keyIfDefined("files", files),
  });
  return {
    evaluator: textOf(args.evaluator),
    tasks: args.tasks.map(({ family, public_input, hidden }) => ({
      family,
      // SAFETY: draft_exam task public_input and hidden are JSON values resolved by fromHome.
      publicInput: public_input as JsonValue,
      // SAFETY: draft_exam task hidden field is a JSON value resolved by fromHome above.
      hidden: decodedJsonText((hidden ?? null) as JsonValue),
    })),
    accept: args.accept_controls.map(controlOf),
    ...keyIfDefined("baseline", args.baseline_controls?.map(controlOf)),
    reject: args.reject_controls.map((row) => ({ ...controlOf(row), check: row.check })),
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

export function auditRecordFault(
  prior: readonly LogEvent[],
  want: { readonly session: string; readonly instrument: string; readonly draftDigest: string },
  before = prior.length,
): string | null {
  const audit = eventsOf(prior, "referee.draft").findLast(
    ({ index, event }) => index < before && event.data.session === want.session,
  )?.event.data;
  return audit?.verdict !== "sound" ||
    isString(audit.error) ||
    !Array.isArray(audit.probeRows) ||
    audit.probeRows.length === 0 ||
    audit.instrumentDigest !== want.instrument ||
    audit.draftDigest !== want.draftDigest
    ? "Unapproved or changed checker"
    : null;
}

export function admittedExtensions(events: readonly LogEvent[], frozen: Checker, frozenAt: number) {
  const admitted = new Map<
    string,
    {
      readonly index: number;
      readonly session: string;
      readonly digest: string;
      readonly source: CheckerExtension;
    }
  >();
  for (const {
    index,
    event: { kind, data },
  } of eventsOf(events, ["checker.admitted", "task.proposed"])) {
    if (kind === "checker.admitted") {
      const { source, digest, session } = data;
      if (index <= frozenAt || !isString(digest) || !Check(CHECKER_EXTENSION, source))
        return { fault: "invalid checker admission", admitted };
      if (session !== `checker-${hashJsonValue(source)}` || admitted.has(digest))
        return { fault: "duplicate or mismatched checker admission", admitted };
      const instrument = checkerDigest({
        contract: frozen.contract,
        checks: digest,
        ...keyIfDefined("tools", frozen.tools),
      });
      const fields = checkerFields(source);
      const tasks: Task[] = fields.tasks.map((task, idx) => ({ taskId: exampleId(idx), ...task }));
      const controls: Control[] = fields.accept.map(({ task, answer, files }) => ({
        taskId: exampleId(task),
        answer,
        refusedBy: null,
        ...keyIfDefined("files", files && textFiles(files)),
      }));
      const fault = auditRecordFault(
        events,
        { session, instrument, draftDigest: draftContentDigest(instrument, tasks, controls) },
        index,
      );
      if (fault !== null) return { fault: `${fault} (${digest.slice(0, 8)})`, admitted };
      admitted.set(digest, { index, session, digest, source });
    } else if (isString(data.checker) && data.checker !== frozen.checks && !admitted.has(data.checker)) {
      return { fault: `unadmitted task checker (${data.checker.slice(0, 8)})`, admitted };
    }
  }
  return { fault: null, admitted };
}
