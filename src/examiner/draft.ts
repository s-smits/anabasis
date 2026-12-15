import { type Static, Type } from "typebox";
import { answerFormatFault, codeObjective, hasJudge, rubricFaults } from "../kernel/contract.ts";
import type { Objective, RubricItem } from "../kernel/contract.ts";
import type { ControlFile } from "../kernel/answer-files.ts";
import { TIE_TOLERANCE } from "../kernel/compare.ts";
import { PER_CHECK_MS } from "../kernel/verify.ts";
import { DIFFICULTY_SCALE } from "./difficulty.ts";
import { budgetLine, FAIR, ISOLATION_RULE, ORACLE_GROUNDING, type SolveBudget, TASK } from "./prompt.ts";
import { fromHome } from "./shell.ts";
import { append, eventsOf, type LogEvent } from "../kernel/log.ts";
import { capturedJsonStringify, decodedJsonText, parseJsonAs } from "../meta/json-runtime.ts";
import { asRecord, isString, type JsonObject, type JsonValue } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { isSafePathSegment } from "../meta/path-segment.ts";
import { errorMessage } from "../meta/runtime-values.ts";
import { compareCodeUnits, hashJsonValue, sameJsonValue } from "../meta/stable-json.ts";
import { decodeOutput, runSync } from "../meta/subprocess.ts";
import { plural } from "../meta/text.ts";
import { TOOL_TREE_DIR } from "../meta/bundle-layout.ts";
import { join } from "../meta/path.ts";
import { foreignTreeFiles } from "../harness/place.ts";
import { ending, text, tool } from "../tools/answer.ts";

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
const CHECK_ITEM_SCHEMA = Type.Object({
  id: Type.String({ pattern: "^check-[a-z0-9-]+$" }),
  rule: Type.String({ description: "Primary rule id enforced." }),
  rules: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "Additional rule ids enforced by this check.",
    }),
  ),
  assertion: Type.String({
    minLength: 1,
    description: "Property verified, in a sentence a solver may read.",
  }),
  tools: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description:
        "Host or `.toolchain/` binaries invoked on `PATH` (e.g. Python `subprocess`), via `runtime.tools.run`, or `Bun.spawnSync`.",
    }),
  ),
});
const EVALUATOR_SCHEMA = Type.Union([
  Type.String({ minLength: 1, description: "Evaluator source (Python or TypeScript)." }),
  Type.Object({ from_file: Type.String({ minLength: 1 }) }),
]);
const RUBRIC_ITEM_CODE = Type.Object({
  id: Type.String({ pattern: "^[a-z][a-z0-9-]*$" }),
  weight: Type.Number({ exclusiveMinimum: 0 }),
  kind: Type.Optional(Type.Literal("code")),
});
const RUBRIC_ITEM_JUDGE = Type.Object({
  id: Type.String({ pattern: "^[a-z][a-z0-9-]*$" }),
  weight: Type.Number({ exclusiveMinimum: 0 }),
  kind: Type.Literal("judge"),
  criterion: Type.String({
    minLength: 1,
    description:
      "Name a difference that matters to the intended user and the evidence that makes it credible across task families.",
  }),
});
const rubricItemsSchema = (lane: RubricLane) =>
  lane === "judged"
    ? Type.Array(Type.Union([RUBRIC_ITEM_CODE, RUBRIC_ITEM_JUDGE]), {
        minItems: 1,
        description:
          'Use deterministic `code` items mapped to `scores[id]`, one `kind: "judge"` item, or both when the requested work needs each. The private, single-line `criterion` describes a consequential distinction in the delivered work (20-220 characters; reserve `holistic` and `objective` for the host).',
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
  tools: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description:
        "Host or `.toolchain/` binaries `objective`/`scores` invokes on `PATH` (e.g. Python `subprocess`), via `runtime.tools.run`, or `Bun.spawnSync`.",
    }),
  ),
};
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
        "Pass/fail validity rules only (each rule needs >= 1 check; put ranking or optimisation goals in `objective` instead of `rules`).",
    },
  ),
  answer_format: Type.Optional(
    Type.Unknown({
      description:
        "Optional JSON Schema of type object for `answer.json`. Omit for plain workspace mode (recommended: solvers write real files directly in `$HOME` without `answer.json`).",
    }),
  ),
  evaluator_language: Type.Optional(
    Type.Union([Type.Literal("python"), Type.Literal("typescript")], {
      description: 'Evaluator language ("python" for native evaluator.py, or "typescript" for evaluator.ts).',
    }),
  ),
  checks: Type.Array(CHECK_ITEM_SCHEMA, { minItems: 1 }),
  evaluator: EVALUATOR_SCHEMA,
  accept_controls: Type.Array(Type.Object(CONTROL)),
  baseline_controls: Type.Optional(
    Type.Array(Type.Object(CONTROL), {
      description:
        "Optional valid naive/baseline answers (same task index as an example) that pass checks while scoring below the accept control.",
    }),
  ),
  reject_controls: Type.Array(
    Type.Object({ ...CONTROL, check: Type.String({ description: "Check id that must refuse it." }) }),
  ),
};
const OBJECTIVE_DESCRIPTION = "Objective spec (or empty when validity-only).";
const draftParameters = (lane: RubricLane) =>
  Type.Object({
    ...DRAFT_COMMON,
    objective: Type.Object(
      {
        ...OBJECTIVE_FIELDS,
        items: Type.Optional(rubricItemsSchema(lane)),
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

const LANE_CHOICE =
  'Scoring lane: honour the requested objective. Use smooth `[0, 1]` `code` items for computable quality, or a scalar `objective` for one natural measure. Where the commission requires consequential professional judgement, write one private `kind: "judge"` criterion—governing qualitative work alone or resolving ties alongside `code` items—describing what makes the result more useful and what evidence establishes that difference while allowing sound alternatives.';
const LANE_CODE =
  'Scoring lane: this campaign has no judging reviewer—honour any operator-specified objective; otherwise use smooth `[0, 1]` `code` rubric items (`direction: "higher"` in `scores`), or a single scalar `objective` when one natural measure governs.';

const systemPromptOf = (lane: RubricLane): string =>
  [
    "You are the Examiner. Draft the campaign's exam from the operator's prompt: public rules, scope, conventions, checks, objective, example tasks, and controls.",
    `## Workspace & Contract
- ${TASK}
- Prefer **plain workspace mode** (omit \`answer_format\`): put each task's brief in \`INSTRUCTION.md\` alongside real input files under \`public_input.files\` (\`[{ path, text | base64 | entries }]\`, using \`{"from_file": "<relative path>"}\`). Solvers work in \`./\` and call \`submit\`—avoid campaign-only JSON wrapper schemas unless the domain genuinely requires a single JSON payload. Let each task family declare domain-natural deliverable filenames, subdirectories, and formats in \`INSTRUCTION.md\` (with expected paths/targets in \`hidden\`) rather than locking every task into one artificial campaign-wide output filename template.
- Reserve binary \`checks\` and \`code\` rubric items for **computable truth**: real OSS engines (compilers, simulators, solvers), unit tests, physical/conservation laws, and numerical checks on machine-readable outputs (CSV/TSV/SQLite/JSON/reopened evaluated spreadsheets). Parse deliverables via standard libraries (\`openpyxl\`, \`csv\`, \`sqlite3\`, \`pandas\`, domain engines), locating tables by header/name and tolerating valid formatting, styled blank cells, rounding, SQLite WAL, and extra helper files unless forbidden. Never regex-parse or Markdown-AST-grade prose reports (\`report.md\`, headings, styling, word counts) as a surrogate judge; state required outcomes in the public task, shared professional defaults in \`conventions\`, and task-specific reference facts in \`hidden\`.
- Cite standards without restating their procedures. Draft a broad \`scope\` covering every regime without listing planted faults or recipes. ${ISOLATION_RULE} ${FAIR}`,
    `## Validity vs. Smooth Objective
- Comparisons score held-out tasks afresh: validity first, then deterministic objective gaps \`>= ${FLOOR}\` on \`[0, 1]\` (or of the larger measure for scalar objectives); where a judged criterion accompanies \`code\` items it resolves remaining ties, and qualitative-only objectives use the Judge directly. Final ties leave the test.
- Keep public \`rules\` and binary \`checks\` on pass/fail structural and domain-invariant validity (put ranking, optimisation, graded accuracy, method fidelity, and diagnostics in \`objective\` / smooth \`[0, 1]\` \`code\` rubric items, never in \`rules\` or tight binary cutoffs that saturate smooth items at \`1.0\`).
- Calibrate smooth \`code\` items so naive/default pipelines land well below ceiling while specialist methods climb cleanly. For probabilistic objectives, preserve the scoring rule's incentives through normalisation and aggregation; verify that plausible miscalibration loses across independently generated samples. Honour any operator-stated formula and penalise degenerate or hedged answers without vacuous \`1.0\` on empty hidden lists.
- ${ORACLE_GROUNDING} Map averaged or expected excess proper losses linearly (clipped affine, never clipping per-draw before averaging, wrapping a single-draw proper loss in \`1 / (1 + r)\` or \`exp(-c * r)\`, or adding wide flat-top tolerance deadbands that clamp distinct approximations to \`1.0\`), and verify in \`bash\` that distinct valid specialist methods stay near \`1.0\` while naive or miscalibrated answers drop cleanly. Never solve a task with a stronger model.
- ${lane === "judged" ? LANE_CHOICE : LANE_CODE}`,
    `## Difficulty Calibration\n${DIFFICULTY_SCALE}`,
    `## Check Program (Offline Sandbox)
- Prefer native **Python** (\`evaluator_language: "python"\` -> \`evaluator.py\`). Define \`CHECKS = {id: fn(request, runtime)}\` or \`def check(check_id, request, runtime)\` returning \`bool\` or \`{"pass": bool, "detail": str}\`, plus \`SCORES = {id: fn(request, runtime)}\` or \`def score(item_id, request, runtime)\` returning a float in \`[0, 1]\` (or \`def objective(request, runtime)\` for a scalar objective). TypeScript (\`evaluator_language: "typescript"\`) remains supported.
- Canonical \`request\` layout: \`request["dir"]\` is always a read-only directory containing \`input.json\`, \`answer.json\`, \`hidden.json\`, raw input bytes under \`workspace/<path>\` (from \`public_input.files\`), and raw submitted deliverable bytes under \`deliverables/<path>\` (in both plain-workspace and \`answer_format\` modes). Resolve each expected deliverable at its exact path under \`deliverables/<path>\` first (falling back to nested copies only when the contract permits arbitrary subdirectories, never letting scratch or backup copies shadow root deliverables). \`request["files"]\` (when present) is always a list of \`{"path": str, "base64": str, "bytes": int, ...}\` (with \`"text": str\` for UTF-8 files).
- Install real OSS domain engines into relocatable \`.toolchain/bin/<engine>\` (via prebuilt wheels/\`uv\`/binaries using \`$(dirname "$0")\`, never hardcoded home paths) instead of hand-rolling approximate solvers or parsers; invoke them on \`PATH\` (e.g. via Python \`subprocess\`) or via \`runtime.tools.run\` and declare every executable in \`check.tools\` / \`objective.tools\`.
- Keep the evaluator lean, deterministic, and well under ${String(PER_CHECK_MS / 60_000)} min. Throw on computation errors; use small float epsilon (\`1e-9\`) and verify properties rather than matching one fixed answer. Test against realistic alternative valid outputs and naive baselines in \`bash\` before calling \`draft_exam\`.`,
    `## Examples, Controls & Acceptance
- Supply >= ${plural(EXAMPLES, "distinct example task")} (all with \`hidden\` or none), one specialist \`accept_controls\` entry per example, and >= 1 \`reject_controls\` entry per check catching subtle domain flaws (optional \`baseline_controls\` are also verified if supplied).
- Acceptance rules verified by \`draft_exam\`: determinism and expected verdicts; check/objective/tool coverage; empty-workspace rejection; task-swap binding; hidden-value sensitivity; deliverable integrity; smooth rubric response; and—on code objectives—unaided \`baseStarter\` headroom calibration on up to 3 example tasks (returning score-only feedback if \`baseStarter\` already matches or saturates most examples) before Draft Auditor review. \`draft_exam\` returns actionable faults (which block freezing) and notes (forwarded to the Draft Auditor).`,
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
      if (!sameJsonValue(answer, expected)) {
        return [
          `${named} of example ${String(task)} carries an answer JSON payload, which plain workspace mode does not accept (solvers submit files only)`,
        ];
      }
      return [];
    }
    const unformed = answerFormatFault(draft.answerFormat, answer);
    if (unformed !== null) {
      return [
        `${named} of example ${String(task)} does not follow the answer format (${unformed}): a solver's answer that does not is refused before any check reads it`,
      ];
    }
    const loose = accept ? [...new Set(unnamed(draft.answerFormat, answer, "$"))] : [];
    if (loose.length > 0) {
      return [
        `${named} of example ${String(task)} carries ${loose.join(", ")}, which the answer format does not name: a solver learns an answer's fields from the format alone, so a check that reads one refuses a right answer spelled another way`,
      ];
    }
    return [];
  });
  return [
    ...placed,
    ...draft.tasks.flatMap((_, index) => {
      const count = draft.accept.filter(({ task }) => task === index).length;
      return count === 1
        ? []
        : count === 0
          ? [`example ${String(index)} has no accept control`]
          : [
              `example ${String(index)} has ${String(count)} accept controls, and each example takes exactly one`,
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
  ];
}

export const isPythonEvaluator = (draft: Pick<Draft, "evaluatorLanguage">): boolean =>
  draft.evaluatorLanguage === "python";

function evaluatorFaults(draft: Draft): string[] {
  const py = isPythonEvaluator(draft);
  let hasChecks: boolean;
  let hasScores: boolean;
  let hasObjective: boolean;
  if (py) {
    const parsed = runSync(["python3", "-B", "-c", "import ast, sys; ast.parse(sys.stdin.read())"], {
      input: draft.evaluator,
      timeout: 5000,
    });
    if (parsed.exitCode !== null && parsed.exitCode !== 0) {
      const why = decodeOutput(parsed.stderr).trim().split("\n").at(-1) ?? "syntax error";
      return [`the Python check program did not parse: ${why}`];
    }
    hasChecks = /\b(?:CHECKS|checks)\s*=|\bdef\s+check\s*\(/u.test(draft.evaluator);
    hasScores = /\b(?:SCORES|scores)\s*=|\bdef\s+score\s*\(/u.test(draft.evaluator);
    hasObjective = /\bdef\s+objective\s*\(/u.test(draft.evaluator);
  } else {
    try {
      const scanned = EVALUATOR_TRANSPILER.scan(draft.evaluator);
      EVALUATOR_TRANSPILER.transformSync(draft.evaluator);
      hasChecks = scanned.exports.includes("checks");
      hasScores = scanned.exports.includes("scores");
      hasObjective = scanned.exports.includes("objective");
    } catch (error) {
      return [`the check program did not compile: ${errorMessage(error)}`];
    }
  }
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

export function draftFaults(draft: Draft, lane: RubricLane = "judged"): string[] {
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
    ...draft.rules.flatMap(({ id }) =>
      draft.checks.some((check) => checkRuleIds(check).includes(id))
        ? []
        : [`rule ${id} has 0 checks, and each rule needs at least one`],
    ),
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
    ...(draft.tasks.length < EXAMPLES
      ? [
          `the draft holds ${plural(draft.tasks.length, "example task")}, and at least ${String(EXAMPLES)} are needed`,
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
    if (first !== undefined) {
      return [`example ${String(index)} repeats example ${String(first)}'s public input`];
    }
    seen.set(key, index);
    return [];
  });
}

function draftedFrom(args: DraftArgs): Draft {
  const { quantity, direction, items, tools } = args.objective;
  const rubric: readonly RubricItem[] | undefined =
    items === undefined
      ? undefined
      : [...items].map((item) =>
          item.kind === "judge"
            ? { id: item.id, weight: item.weight, kind: item.kind, criterion: item.criterion }
            : { id: item.id, weight: item.weight, ...keyIfDefined("kind", item.kind) },
        );
  const objective: Objective | undefined =
    quantity !== undefined && direction !== undefined
      ? {
          quantity,
          direction,
          ...keyIfDefined("scale", rubric === undefined ? undefined : ("unit" as const)),
          ...keyIfDefined("items", rubric),
        }
      : undefined;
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
    // SAFETY: `fromHome` has read a `from_file` object into the text its file holds before this runs.
    evaluator: args.evaluator as string,
    ...keyIfDefined("objective", objective),
    ...keyIfDefined(
      "objectiveTools",
      tools !== undefined && tools.length > 0 ? [...new Set(tools)] : undefined,
    ),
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

const DELIVERABLE_CODE_RE = /\bfiles\s*[.[]|deliverables\b|workspace\b/u;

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
        (isString(draft.evaluator) && DELIVERABLE_CODE_RE.test(draft.evaluator))),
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
        const { quantity, direction, items } = args.objective;
        const unformed = [
          ...(draft.objective !== undefined || (quantity ?? direction ?? items) === undefined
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
