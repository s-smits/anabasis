import { type Static, Type } from "typebox";
import { foreignTreeFiles } from "../harness/place.ts";
import type { ControlFile } from "../kernel/answer-files.ts";
import { TIE_TOLERANCE } from "../kernel/compare.ts";
import type { Objective, RubricItem } from "../kernel/contract.ts";
import { answerFormatFault, codeObjective, hasJudge, rubricFaults } from "../kernel/contract.ts";
import { append, eventsOf, type LogEvent } from "../kernel/log.ts";
import { PER_CHECK_MS } from "../kernel/verify.ts";
import { TOOL_TREE_DIR } from "../meta/bundle-layout.ts";
import { capturedJsonStringify, decodedJsonText, parseJsonAs } from "../meta/json-runtime.ts";
import { asRecord, isString, type JsonObject, type JsonValue } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { join } from "../meta/path.ts";
import { isSafePathSegment } from "../meta/path-segment.ts";
import { errorMessage } from "../meta/runtime-values.ts";
import { compareCodeUnits, hashJsonValue, sameJsonValue } from "../meta/stable-json.ts";
import { decodeOutput, runSync } from "../meta/subprocess.ts";
import { plural } from "../meta/text.ts";
import { ending, text, tool } from "../tools/answer.ts";
import { DIFFICULTY_SCALE } from "./difficulty.ts";
import { budgetLine, FAIR, ORACLE_GROUNDING, type SolveBudget, TASK } from "./prompt.ts";
import { fromHome } from "./shell.ts";

interface DraftedRule {
  readonly id: string;
  readonly statement: string;
  readonly source: string;
}

interface DraftControl {
  readonly task: number;
  readonly answer: JsonValue;
  readonly files?: readonly ControlFile[];
}

export interface Draft {
  readonly domain: string;
  readonly scope: string;
  readonly conventions: string;
  readonly rules: readonly DraftedRule[];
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

interface DraftingTerms {
  readonly limits: { readonly wallSeconds: number; readonly turns: number; readonly puts: number };
  readonly id: string;
  readonly log: string;
  readonly prompt: string;
  readonly budget: SolveBudget;
  readonly lane?: RubricLane;
  readonly reading: (
    draft: Draft,
    home?: string,
    signal?: AbortSignal,
  ) => Promise<{ readonly faults: readonly string[]; readonly notes: readonly string[] }>;
}

const EXAMPLES = 3;
const EVALUATOR_TRANSPILER = new Bun.Transpiler({ loader: "ts" });
const TEXT_FILE = Type.Object({ path: Type.String({ minLength: 1 }), text: Type.String() });
export const TEXT_FILES = Type.Optional(
  Type.Array(
    Type.Union([
      TEXT_FILE,
      Type.Object({ path: Type.String({ minLength: 1 }), base64: Type.String({ minLength: 1 }) }),
      Type.Object({ path: Type.String({ minLength: 1 }), entries: Type.Array(TEXT_FILE) }),
    ]),
    {
      description:
        'Deliverable files: [{ path, text }, { path, base64 }, or { path, entries }]. Load from disk via "text": { "from_file": "<path>" } or "base64": { "from_file": "<path>" }.',
    },
  ),
);
const CONTROL = {
  task: Type.Integer({
    minimum: 0,
    description: "Index into `tasks` (from 0).",
  }),
  answer: Type.Optional(Type.Unknown({ description: "Required only when `answer_format` is declared." })),
  files: TEXT_FILES,
};
const TASK_FIELDS = {
  family: Type.String({
    pattern: "\\S",
    description:
      "Distinct structural problem archetype shared across sibling tasks (not one domain-wide umbrella label).",
  }),
  public_input: Type.Unknown(),
  hidden: Type.Unknown({ description: "Null when the task has none." }),
};
const TOOLS_DESCRIPTION =
  "Host or `.toolchain/` binaries invoked on `PATH`, via `runtime.tools.run`, or `Bun.spawnSync`.";
const CHECK_ITEM_SCHEMA = Type.Object({
  id: Type.String({ pattern: "^check-[a-z0-9-]+$" }),
  rule: Type.String({ description: "Primary rule id enforced." }),
  rules: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), { description: "Extra rule ids enforced." }),
  ),
  assertion: Type.String({
    minLength: 1,
    description: "Property verified, in a sentence a solver may read.",
  }),
  tools: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: TOOLS_DESCRIPTION })),
});
const EVALUATOR_SCHEMA = Type.Union([
  Type.String({
    minLength: 1,
    description: "Evaluator source (Python or TypeScript).",
  }),
  Type.Object({ from_file: Type.String({ minLength: 1 }) }),
]);
const RUBRIC_ITEM_CODE = Type.Object({
  id: Type.String({ pattern: "^[a-z][a-z0-9-]*$" }),
  weight: Type.Number({ exclusiveMinimum: 0 }),
  kind: Type.Optional(Type.Literal("code")),
});
const RUBRIC_ITEM_JUDGE = Type.Object(
  {
    id: Type.String({ pattern: "^[a-z][a-z0-9-]*$" }),
    kind: Type.Literal("judge"),
    criterion: Type.String({
      minLength: 1,
      description:
        "Name a difference that matters to the intended user and the evidence that makes it credible across task families.",
    }),
  },
  { additionalProperties: false },
);
const rubricItemsSchema = (lane: RubricLane) =>
  lane === "judged"
    ? Type.Array(Type.Union([RUBRIC_ITEM_CODE, RUBRIC_ITEM_JUDGE]), {
        minItems: 1,
        description:
          'Set objective.quantity and objective.direction with items. Use "higher" for weighted code or a Judge alone. For a scalar with a Judge, keep its direction and set scalarTieBreak. One unweighted judge item names the consequential distinction in a private, single-line criterion (20-220 characters). Reserve holistic and objective for the host.',
      })
    : Type.Array(RUBRIC_ITEM_CODE, {
        minItems: 1,
        description:
          'Weighted `[0, 1]` `code` rubric items (`quantity` + `direction: "higher"` required), each mapped to `scores[id]`.',
      });
const OBJECTIVE_FIELDS = {
  quantity: Type.Optional(
    Type.String({
      pattern: "\\S",
      description: "Objective quantity and unit.",
    }),
  ),
  direction: Type.Optional(
    Type.Union([Type.Literal("lower"), Type.Literal("higher")], { description: "Better direction." }),
  ),
  tools: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: TOOLS_DESCRIPTION })),
};
const CHECKER_FIELDS = {
  evaluator: EVALUATOR_SCHEMA,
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
export const CHECKER_EXTENSION = Type.Object(
  {
    ...CHECKER_FIELDS,
    tasks: Type.Array(Type.Object(TASK_FIELDS), { minItems: 2 }),
  },
  { additionalProperties: false },
);
export type CheckerExtension = Static<typeof CHECKER_EXTENSION>;

const DRAFT_COMMON = {
  domain: Type.String({ minLength: 1, description: "Domain name." }),
  scope: Type.String({
    minLength: 1,
    description:
      "What tasks may ask; bounds every task written later, so any fixed size bound caps task difficulty.",
  }),
  conventions: Type.String({
    description: "Practitioner defaults (units, rounding, notation); avoid stating solution procedures.",
  }),
  rules: Type.Array(
    Type.Object({
      id: Type.String({ pattern: "^R[0-9]+$" }),
      statement: Type.String({ pattern: "\\S" }),
      source: Type.String({ pattern: "\\S" }),
    }),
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
  checks: Type.Array(CHECK_ITEM_SCHEMA, { minItems: 1 }),
  ...CHECKER_FIELDS,
};
const OBJECTIVE_DESCRIPTION = "Objective spec (or empty when validity-only).";
const draftParameters = (lane: RubricLane) =>
  Type.Object({
    ...DRAFT_COMMON,
    objective: Type.Object(
      {
        ...OBJECTIVE_FIELDS,
        items: Type.Optional(rubricItemsSchema(lane)),
        ...(lane === "judged"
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
      { description: OBJECTIVE_DESCRIPTION },
    ),
    tasks: Type.Array(Type.Object(TASK_FIELDS)),
  });
const DRAFT_PARAMETERS = {
  judged: draftParameters("judged"),
  "code-only": draftParameters("code-only"),
};
type DraftArgs = Static<typeof DRAFT_PARAMETERS.judged>;

const FLOOR = `${String(TIE_TOLERANCE * 100)}%`;

const LANE_CHOICE = `Imagine two valid answers with the same measurable results. Could an unsupported interpretation, misleading uncertainty or unusable recommendation make one materially worse? If so, include one \`judge\` item. Name the evidence that distinguishes them and why it matters to the recipient. If calculation settles every consequential difference, use computation alone.
- When a material numerical lead should decide, use a scalar \`objective\` in its original units or define weighted \`code\` items. For a Judge on aggregate ties, add one \`judge\` item. Set \`scalarTieBreak: true\` only with a scalar. For example, equally accurate estimates may support very different advice.
- If a numerical lead can favour a worse decision, let the Judge rank valid work directly. This can preserve work that would otherwise be reduced to the fields a script can score. Supply one \`judge\` item without a scoring function. Keep verifiable requirements in checks.`;
const LANE_CODE =
  'This campaign has no judging reviewer. Use smooth `[0, 1]` `code` rubric items (`direction: "higher"` in `scores`), or a single scalar `objective` when one natural measure governs.';

const systemPromptOf = (lane: RubricLane): string =>
  [
    "You are the Examiner. Draft the campaign's exam from the operator's prompt: public rules, scope, conventions, checks, objective, example tasks, and controls.",
    `## Workspace & Contract
- ${TASK}
- Prefer **plain workspace mode** (omit \`answer_format\`): put each task's brief in \`INSTRUCTION.md\` with input files under \`public_input.files\` (\`[{ path, text | base64 | entries }]\` or \`{"from_file": "<relative path>"}\`). Solvers work in \`./\` and call \`submit\`. Design the checker around the full job. Never shrink it to the fields easiest to grade. Use contrasting examples and controls to show that the contract can assess the distinct jobs in the brief. Where a working file is essential, a summary of its numbers alone should fail. Keep paths and formats task-specific unless the brief fixes them.
- When one artefact and a computation or simulation settle quality, require just that artefact. Omit extra reports and the Judge.
- Reserve binary \`checks\` and \`code\` rubric items for **computable truth** and keep qualitative distinctions grounded in the delivered work. Verify that required files exist and are non-empty, including reports. Never regex-grade prose. Keep required outcomes in the public task, shared defaults in \`conventions\`, and task-specific verification facts in \`hidden\`.
- Cite standards without restating procedures. Draft a broad \`scope\` without listing planted faults or recipes. ${FAIR}`,
    `## Ranking valid work
- You choose how to rank valid answers. Preserve the work the recipient needs, including any quantity they must optimise. Treat a grading formula in the brief as a proposal. A required calculation need not decide which answer is better.
- Validity comes first. Use binary checks for indispensable, verifiable requirements. Rank degrees of correctness separately. Ignore pairwise gaps below ${FLOOR} of the larger magnitude for a scalar or ${FLOOR} on [0, 1] for weighted \`code\` items. The host combines these pairwise differences before deciding the task.
- ${lane === "judged" ? LANE_CHOICE : LANE_CODE}
- Test the ranking mentally. Thorough, sound work and an equally sound unconventional answer should earn comparable credit. Which plausible mistake would change the recipient’s decision? Make sure a polished answer with that mistake loses on its consequences. Require a particular method only when the work calls for it.
- ${ORACLE_GROUNDING} Map averaged excess losses linearly (clipped affine, never \`1 / (1 + r)\`, \`exp(-c * r)\`, or wide flat-top deadbands that clamp distinct approximations to \`1.0\`). Never solve a task with a stronger model.`,
    `## Difficulty Calibration\n${DIFFICULTY_SCALE}`,
    `## Check Program
- Prefer **Python** (\`evaluator_language: "python"\` -> \`evaluator.py\`) defining \`def check(check_id, request, runtime)\` (\`bool\` or \`{"pass": bool, "detail": str}\`) and \`def score(item_id, request, runtime)\` in \`[0, 1]\` or scalar \`def objective(request, runtime)\`. Named \`CHECKS\` and \`SCORES\` entries take precedence over \`check\` and \`score\` respectively. TypeScript (\`checks\`, \`scores\` / \`objective\`) remains supported.
- Use one interpreter for per-task \`hidden\` targets. Reopen submitted files in their actual formats and verify the relationships that make them useful.
- For numerical ranking, score binding decisions explicitly and scale continuous errors smoothly by consequence. Count an error once across dependent outputs.
- Resolve deliverables at \`submitted/<path>\` inside read-only \`request["dir"]\` and install OSS engines or simulators into relocatable \`.toolchain/bin/<engine>\` (\`<= ${String(PER_CHECK_MS / 60_000)} min\`, deterministic). Each check runs independently. Handle missing files and undefined calculations in the active entry. Return \`{"pass": False, "detail": ...}\` for invalid submissions.`,
    `## Examples, Controls & Acceptance
- Supply >= ${plural(EXAMPLES, "distinct example task")} (all with \`hidden\` or none), one specialist \`accept_controls\` entry per example and >= 1 \`reject_controls\` entry per check.
- For quantitative objectives, make a plausible wrong decision the first \`baseline_controls\` entry. Carry the mistake through the dependent work. Check that the answer stays valid and loses on the total beyond the tie band against the same example's accepted answer. On higher-is-better unit scales include a baseline strictly inside \`(0.05, 0.95)\` for each example with baselines.
- \`draft_exam\` verifies determinism, check/objective/tool coverage, empty-workspace rejection, whole-file omission, duplicate-basename, task-swap, and hidden-swap probes, and smooth baseline separation before Draft Auditor review.`,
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

const twice = (ids: readonly string[]): string | undefined =>
  ids.find((id, index) => ids.indexOf(id) !== index);

function unnamed(schema: JsonValue | undefined, answer: JsonValue, path: string): string[] {
  const held = asRecord(schema);
  if (held === null || NAMING.some((key) => key in held)) return [];
  if (Array.isArray(answer)) return answer.flatMap((item) => unnamed(held.items, item, `${path}[]`));
  const properties = asRecord(held.properties) ?? {};
  const rest = asRecord(held.additionalProperties);
  return Object.entries(asRecord(answer) ?? {}).flatMap(([name, value]) => {
    const inner = name in properties ? properties[name] : rest;
    return inner === null ? [`${path}.${name}`] : unnamed(inner, value, `${path}.${name}`);
  });
}

function baselineControlFaults(draft: Draft): string[] {
  if (codeObjective(draft.objective) === undefined) return [];
  return (draft.baseline ?? []).length > 0
    ? []
    : [
        "the draft declares a quantitative objective and supplies no baseline_controls entry: supply a plausible mistake that passes checks and scores worse than the corresponding accept control",
      ];
}

function controlFaults(draft: Draft): string[] {
  const controls = [
    ...draft.accept.map((each) => ({ ...each, named: "an accept control", accept: true })),
    ...(draft.baseline ?? []).map((each) => ({ ...each, named: "a baseline control", accept: true })),
    ...draft.reject.map((each) => ({ ...each, named: `a reject control for ${each.check}`, accept: false })),
  ];
  const placed = controls.flatMap(({ task, answer, files, named, accept }) => {
    if (draft.tasks[task] === undefined) {
      return [
        `${named} names example ${String(task)}, and the examples are 0 to ${String(draft.tasks.length - 1)}`,
      ];
    }
    if (draft.answerFormat === undefined) {
      const expected = { files: (files ?? []).map(({ path }) => path).toSorted(compareCodeUnits) };
      return sameJsonValue(answer, expected)
        ? []
        : [
            `${named} of example ${String(task)} carries an answer JSON payload, which plain workspace mode does not accept (solvers submit files only)`,
          ];
    }
    const unformed = answerFormatFault(draft.answerFormat, answer);
    if (unformed !== null) {
      return [
        `${named} of example ${String(task)} does not follow the answer format (${unformed}): a solver's answer that does not is refused before any check reads it`,
      ];
    }
    const loose = accept ? [...new Set(unnamed(draft.answerFormat, answer, "$"))] : [];
    return loose.length === 0
      ? []
      : [
          `${named} of example ${String(task)} carries ${loose.join(", ")}, which the answer format does not name: a solver learns an answer's fields from the format alone, so a check that reads one refuses a right answer spelled another way`,
        ];
  });
  return [
    ...placed,
    ...draft.tasks.flatMap((_, index) => {
      const count = draft.accept.filter(({ task }) => task === index).length;
      return count === 1
        ? []
        : [
            `example ${String(index)} has ${plural(count, "accept control")}, and each example takes exactly one`,
          ];
    }),
    ...draft.checks.flatMap(({ id }) =>
      draft.reject.some(({ check }) => check === id) ? [] : [`check ${id} has no reject control`],
    ),
    ...draft.reject.flatMap(({ check }) =>
      draft.checks.some(({ id }) => id === check)
        ? []
        : [`a reject control names ${check}, and the draft holds no such check`],
    ),
    ...baselineControlFaults(draft),
  ];
}

export const isPythonEvaluator = (draft: Pick<Draft, "evaluatorLanguage">): boolean =>
  draft.evaluatorLanguage === "python";

function evaluatorExports(source: string, py: boolean) {
  if (source.trim() === "") return "supply `evaluator` source (Python or TypeScript)";
  if (py) {
    const parsed = runSync(
      [
        "python3",
        "-B",
        "-c",
        "import symtable, sys; print(*(s.get_name() for s in symtable.symtable(sys.stdin.read(), '<evaluator>', 'exec').get_symbols() if s.is_local()))",
      ],
      { input: source, timeout: 5000 },
    );
    if (parsed.exitCode !== 0) {
      const why = decodeOutput(parsed.stderr).trim().split("\n").at(-1) ?? "syntax error";
      return `the Python check program did not parse: ${why}`;
    }
    const names = new Set(decodeOutput(parsed.stdout).trim().split(" "));
    return {
      hasChecks: names.has("CHECKS") || names.has("checks") || names.has("check"),
      hasScores: names.has("SCORES") || names.has("scores") || names.has("score"),
      hasObjective: names.has("objective"),
    };
  }
  try {
    const { exports } = EVALUATOR_TRANSPILER.scan(source);
    EVALUATOR_TRANSPILER.transformSync(source);
    return {
      hasChecks: exports.includes("checks"),
      hasScores: exports.includes("scores"),
      hasObjective: exports.includes("objective"),
    };
  } catch (error) {
    return `the check program did not compile: ${errorMessage(error)}`;
  }
}

function evaluatorFaults(draft: Draft): string[] {
  const found = evaluatorExports(draft.evaluator, isPythonEvaluator(draft));
  if (isString(found)) return [found];
  const { hasChecks, hasScores, hasObjective } = found;
  const py = isPythonEvaluator(draft);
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
  const hasItems = scored?.items !== undefined && scored.items.length > 0;
  return [
    ...(hasChecks ? [] : [`the check program does not ${verb} ${checksName}`]),
    ...(scored !== undefined && !hasItems && !hasObjective
      ? [`the draft declares an objective, and the check program does not ${verb} ${objName}`]
      : []),
    ...(hasObjective && !scored && hasJudge(draft.objective)
      ? [
          "set objective.scalarTieBreak to true to use the scalar with a Judge, or remove or rename the objective export for direct judging",
        ]
      : []),
    ...(hasScores && !hasItems && hasJudge(draft.objective)
      ? ["declare code items for the exported scores or remove the unused scores before judging"]
      : []),
    ...(hasItems && !hasScores
      ? [`the draft declares objective.items, and the check program does not ${verb} ${scoresName}`]
      : []),
    ...(hasItems && hasObjective
      ? [`the draft declares objective.items, which uses ${scoresName} rather than ${objExport}`]
      : []),
  ];
}

export const checkRuleIds = (check: {
  readonly rule: string;
  readonly rules?: readonly string[] | undefined;
}): string[] => [...new Set([check.rule, ...(check.rules ?? [])])];

export function draftFaults(draft: Draft, lane: RubricLane = "judged", minimum = EXAMPLES): string[] {
  if (draft.answerFormat !== undefined && asRecord(draft.answerFormat)?.type !== "object") {
    return [
      "the answer format is not a JSON Schema of type object: a solver's answer is one JSON object, which the schema describes",
    ];
  }
  const ruleIds = draft.rules.map(({ id }) => id);
  const checkIds = draft.checks.map(({ id }) => id);
  const again = twice(ruleIds) ?? twice(checkIds);
  const hidden = draft.tasks.filter((task) => task.hidden !== null).length;
  return [
    ...evaluatorFaults(draft),
    ...rubricFaults(draft.objective, checkIds),
    ...(lane === "code-only" && hasJudge(draft.objective)
      ? [
          'kind: "judge" rubric items require a first-party judging reviewer; this campaign seats none, so express every objective item as a deterministic code item in scores',
        ]
      : []),
    ...(again === undefined ? [] : [`${again} is named twice: an id names one rule or one check`]),
    ...draft.checks.flatMap((check) =>
      checkRuleIds(check).flatMap((rule) =>
        ruleIds.includes(rule)
          ? []
          : [`check ${check.id} enforces ${rule}, and the draft holds no such rule`],
      ),
    ),
    ...draft.checks.flatMap(({ id, tools }) =>
      (tools ?? []).flatMap((toolId) =>
        isSafePathSegment(toolId) ? [] : [`check ${id} names invalid verifier tool ${toolId}`],
      ),
    ),
    ...(draft.objectiveTools ?? []).flatMap((toolId) =>
      isSafePathSegment(toolId) ? [] : [`objective names invalid verifier tool ${toolId}`],
    ),
    ...(draft.tasks.length < minimum
      ? [
          `the draft holds ${plural(draft.tasks.length, "example task")}, and at least ${String(minimum)} are needed`,
        ]
      : []),
    ...(hidden === 0 || hidden === draft.tasks.length
      ? []
      : ["some examples carry hidden values and some carry none"]),
    ...draft.tasks.flatMap(({ publicInput }, index) =>
      publicInput === null ? [`example ${String(index)} has no public input`] : [],
    ),
    ...duplicatePublicInputs(draft.tasks),
    ...controlFaults(draft),
  ];
}

function duplicatePublicInputs(tasks: readonly Draft["tasks"][number][]): string[] {
  const seen = new Map<string, number>();
  return tasks.flatMap(({ publicInput }, index) => {
    if (publicInput === null) return [];
    const key = hashJsonValue(publicInput);
    const first = seen.get(key);
    if (first !== undefined)
      return [`example ${String(index)} repeats example ${String(first)}'s public input`];
    seen.set(key, index);
    return [];
  });
}

export function checkerFields(args: CheckerExtension) {
  const controlOf = ({ task, answer, files }: DraftArgs["accept_controls"][number]): DraftControl => ({
    task,
    answer:
      answer === undefined
        ? { files: (files ?? []).map(({ path }) => path).toSorted(compareCodeUnits) }
        : // SAFETY: a tool's arguments are JSON the provider parsed.
          (answer as JsonValue),
    ...keyIfDefined("files", files),
  });
  return {
    evaluator: isString(args.evaluator) ? args.evaluator : "",
    tasks: args.tasks.map(({ family, public_input, hidden }) => ({
      family,
      // SAFETY: draft_exam task public_input is a JSON value resolved by fromHome above.
      publicInput: public_input as JsonValue,
      // SAFETY: draft_exam task hidden field is a JSON value resolved by fromHome above.
      hidden: decodedJsonText((hidden ?? null) as JsonValue),
    })),
    accept: args.accept_controls.map(controlOf),
    ...keyIfDefined("baseline", args.baseline_controls?.map(controlOf)),
    reject: args.reject_controls.map((row) => ({ ...controlOf(row), check: row.check })),
  };
}

function draftedFrom(args: DraftArgs): Draft {
  const { quantity, direction, items, tools, scalarTieBreak } = args.objective;
  const rubric: readonly RubricItem[] | undefined =
    items === undefined
      ? undefined
      : [...items].map((item) =>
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
          ...keyIfDefined("scalarTieBreak", scalarTieBreak === true ? scalarTieBreak : undefined),
          ...keyIfDefined("items", rubric),
        }
      : undefined;
  return {
    domain: args.domain,
    scope: args.scope,
    conventions: args.conventions,
    rules: args.rules,
    ...keyIfDefined(
      "answerFormat",
      args.answer_format === undefined
        ? undefined
        : // SAFETY: a tool's arguments are JSON the provider parsed.
          (args.answer_format as JsonValue),
    ),
    ...keyIfDefined("evaluatorLanguage", args.evaluator_language),
    submittedDir: "submitted",
    checks: args.checks.map(({ id, rule, rules, assertion, tools: checkTools }) => {
      const extra = (rules ?? []).filter((each) => each !== rule);
      return {
        id,
        rule,
        ...keyIfDefined("rules", extra.length > 0 ? [...new Set(extra)] : undefined),
        assertion,
        ...keyIfDefined(
          "tools",
          checkTools !== undefined && checkTools.length > 0 ? [...new Set(checkTools)] : undefined,
        ),
      };
    }),
    ...checkerFields(args),
    ...keyIfDefined("objective", objective),
    ...keyIfDefined(
      "objectiveTools",
      tools !== undefined && tools.length > 0 ? [...new Set(tools)] : undefined,
    ),
  };
}

const DELIVERABLE_CODE_RE = /\bfiles\s*[.[]|deliverables\b|workspace\b/u;
const SUBMITTED_CODE_RE =
  /(?:["'}`]\s*\/\s*["']?submitted\b|(?:\bdir["']?\]|\.dir\b)\)?\s*(?:,|\/)\s*["']submitted["'/])/u;

export function draftDeliverableInfo(events: readonly LogEvent[]): {
  readonly evaluatorUsesFiles: boolean;
  readonly acceptWithFiles: number;
  readonly rejectWithFiles: number;
} {
  const draft = asRecord(events.findLast(({ kind }) => kind === "exam.drafted")?.data.draft);
  const countFiles = (list: unknown) =>
    Array.isArray(list)
      ? list.filter((entry) => {
          const files = asRecord(entry)?.files;
          return Array.isArray(files) && files.length > 0;
        }).length
      : 0;
  return {
    evaluatorUsesFiles:
      draft !== null &&
      ((isString(draft.domain) && draft.answerFormat === undefined) ||
        (isString(draft.evaluator) &&
          (DELIVERABLE_CODE_RE.test(draft.evaluator) ||
            (draft.submittedDir === "submitted" && SUBMITTED_CODE_RE.test(draft.evaluator))))),
    acceptWithFiles: countFiles(draft?.accept),
    rejectWithFiles: countFiles(draft?.reject),
  };
}

export function draftExpectsDeliverables(events: readonly LogEvent[]): boolean {
  const info = draftDeliverableInfo(events);
  return info.evaluatorUsesFiles || info.acceptWithFiles > 0 || info.rejectWithFiles > 0;
}

export function draftOf(events: readonly LogEvent[]): Draft | null {
  const draft = asRecord(eventsOf(events, "exam.drafted").at(-1)?.event.data.draft);
  return draft === null ? null : parseJsonAs<Draft>(draft);
}

export const DRAFT_NOTES_HEADING = "Notes, which refuse nothing alone:";

export function drafting(
  terms: DraftingTerms,
  within: <T>(action: () => Promise<T>) => Promise<T>,
  home?: string,
) {
  const { limits } = terms;
  const lane: RubricLane = terms.lane ?? "judged";
  const desk = { tries: 0, stands: false };
  const none = "This session can put no further draft. Call finish.";
  const put = tool(
    fromHome(home, {
      name: "draft_exam",
      description: "Put a whole draft of the exam to the host's reading, as the system prompt says.",
      parameters: DRAFT_PARAMETERS[lane],
      execute: async (args: DraftArgs, _api, context) => {
        if (desk.tries >= limits.puts) throw new Error(none);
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
        const { faults, notes: readNotes } =
          unformed.length > 0
            ? { faults: unformed, notes: [] }
            : await within(async () => await terms.reading(draft, home, context.abortSignal));
        if (unformed.length === 0) desk.tries += 1;
        const foreign = home === undefined ? [] : foreignTreeFiles(join(home, TOOL_TREE_DIR));
        const notes = [...readNotes];
        if (foreign.length > 0) {
          const shown = foreign
            .slice(0, 4)
            .map(({ path, why }) => `${path}: ${why}`)
            .join(", ");
          const extra = foreign.length > 4 ? `, +${String(foreign.length - 4)} more` : "";
          notes.push(
            `Cross-OS portability (linux-x64): ${plural(foreign.length, "file")} in .toolchain/ cannot run on Linux (${shown}${extra}).`,
          );
        }
        if (faults.length === 0) {
          append(terms.log, "exam.drafted", {
            session: terms.id,
            draft: parseJsonAs<JsonObject>(seen),
          });
          desk.stands = true;
          return ending(text("The draft stands: it is the campaign's exam. The session ends here."));
        }
        const left = limits.puts - desk.tries;
        return text(
          [
            `The draft does not stand. ${plural(faults.length, "fault")}:`,
            ...faults.map((fault) => `- ${fault}`),
            ...(notes.length > 0 ? [DRAFT_NOTES_HEADING, ...notes.map((note) => `- ${note}`)] : []),
            left > 0
              ? `Mend them and put the whole draft again. This session can put ${plural(left, "more draft")}.`
              : none,
          ].join("\n"),
        );
      },
    }),
  );
  return {
    kind: "draft" as const,
    system: systemPromptOf(lane),
    opening: `The operator's prompt:\n\n${terms.prompt}\n\n${budgetLine(terms.budget)}\n\nThis session has ${plural(Math.round(limits.wallSeconds / 60), "minute")}, ${plural(limits.turns, "turn")} and ${plural(limits.puts, "draft")}.`,
    started: {
      limits: { wallSeconds: limits.wallSeconds, turns: limits.turns, tries: limits.puts },
      prompt: terms.prompt,
    },
    tools: [put],
    enters: `A draft enters the exam through ${put.name}, and .toolchain/ in your home is frozen beside it for declared verifier tools; nothing else in your home enters the exam`,
    nudge: `Put a draft with ${put.name}`,
    finish:
      "End the session without an exam, only where none can be drafted for the prompt. Say in one or two sentences why.",
    done: (): "stands" | null => (desk.stands ? "stands" : null),
    counted: () => ({ ...desk }),
    result: () => ({ puts: desk.tries, held: [], refused: [] }),
  } as const;
}
