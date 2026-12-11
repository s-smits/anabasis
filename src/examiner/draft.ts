import { type Static, Type } from "typebox";
import { answerFormatFault, codeObjective, hasJudge, rubricFaults } from "../kernel/contract.ts";
import type { Objective, RubricItem } from "../kernel/contract.ts";
import { type ControlFile, DELIVERABLES } from "../kernel/answer-files.ts";
import { TIE_TOLERANCE } from "../kernel/compare.ts";
import { PER_CHECK_MS } from "../kernel/verify.ts";
import { REACH } from "./difficulty.ts";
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
      description: `Files under ${DELIVERABLES.folder}/: { path, text }, { path, base64 } (or { from_file }), or { path, entries }.`,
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
      description: "Host or `.toolchain/` binaries invoked via `runtime.tools.run` or `Bun.spawnSync`.",
    }),
  ),
});
const EVALUATOR_SCHEMA = Type.Union([
  Type.String({ minLength: 1, description: "Evaluator source (Python or TypeScript)." }),
  Type.Object({ from_file: Type.String({ minLength: 1 }) }),
]);
const RUBRIC_ITEM_JUDGED = Type.Object({
  id: Type.String({ pattern: "^[a-z][a-z0-9-]*$" }),
  weight: Type.Number({ exclusiveMinimum: 0 }),
  kind: Type.Optional(Type.Union([Type.Literal("code"), Type.Literal("judge")])),
  criterion: Type.Optional(Type.String({ minLength: 1 })),
});
const RUBRIC_ITEM_CODE = Type.Object({
  id: Type.String({ pattern: "^[a-z][a-z0-9-]*$" }),
  weight: Type.Number({ exclusiveMinimum: 0 }),
  kind: Type.Optional(Type.Literal("code")),
});
const rubricItemSchema = (lane: RubricLane) => (lane === "judged" ? RUBRIC_ITEM_JUDGED : RUBRIC_ITEM_CODE);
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
        "Host or `.toolchain/` binaries `objective`/`scores` invokes via `runtime.tools.run` or `Bun.spawnSync`.",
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
    { minItems: 1 },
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
        "Valid naive/baseline answers (same task index as an example) that pass checks while scoring clearly below the specialist accept control.",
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
        items: Type.Optional(
          Type.Array(rubricItemSchema(lane), {
            minItems: 1,
            description:
              lane === "judged"
                ? 'Weighted `[0, 1]` rubric items (`quantity` + `direction: "higher"` required): `code` items mapped to `scores[id]`, plus at most one `kind: "judge"` focus item (20-220 char `criterion`, never id `"holistic"`). Code items decide whenever arms differ by `>= 1%`; the judge runs only on valid code ties (or alone when no code items exist).'
                : 'Weighted `[0, 1]` `code` rubric items (`quantity` + `direction: "higher"` required), each mapped to `scores[id]`.',
          }),
        ),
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
  'Scoring lane: follow any objective the operator\'s prompt specifies; otherwise express multi-dimensional measurable quality as bounded, smooth `[0, 1]` `code` rubric items (`direction: "higher"` in `scores`), reserving a single scalar `objective` for domains with one natural measure. Stay `code`-only whenever measurable numerical or physical outcomes fully determine quality; add at most one `kind: "judge"` focus item (20-220 char `criterion`, never id `"holistic"`) only for purely qualitative domains or mixed analytical domains where substantive narrative justification or source traceability genuinely matters beyond computed numbers (code decides on gaps `>= 1%`, and the judge breaks valid code ties).';
const LANE_CODE =
  'Scoring lane: this campaign has no judging reviewer—follow any objective the operator\'s prompt specifies; otherwise express multi-dimensional measurable quality as bounded, smooth `[0, 1]` `code` rubric items (`direction: "higher"` in `scores`), reserving a single scalar `objective` for domains with one natural measure.';

const systemPromptOf = (lane: RubricLane): string =>
  [
    "You are the Examiner. Draft the campaign's exam from the operator's prompt: public rules, scope, conventions, checks, objective, example tasks, and controls.",
    `## Workspace & Contract
- ${TASK}
- Prefer **plain workspace mode** (omit \`answer_format\`): put each task's full human brief in \`INSTRUCTION.md\` alongside real input files under \`public_input.files\` (\`[{ path, text | base64 | entries }]\`, using \`{"from_file": "<relative path>"}\` to load files from your home). Solvers work directly in \`./\` and call \`submit\` to seal created/modified files—avoid inventing campaign-only JSON wrapper schemas (\`answer.json\`, \`publicInput.release\`, manifest registries) unless the domain itself genuinely requires a single JSON payload.
- Reserve binary \`checks\` and \`code\` rubric items strictly for **computable truth**: real OSS engines (compilers, simulators, solvers), unit tests, executable code invariants, physical/conservation laws, and exact tabular/numerical checks on machine-readable outputs (CSV/TSV/SQLite/JSON/reopened evaluated spreadsheet values). NEVER regex-parse prose reports (\`report.md\`, HTML/DOCX headings, layout, styling, word counts, or narrative formatting) inside mechanical checks—leave prose, layout, and narrative traceability to \`conventions\` and a \`judge\` criterion (when judging is enabled).
- Cite authoritative standards without restating their procedures or tables. Draft a broad \`scope\` covering every regime (never listing planted faults or recipes). Honour every computable requirement in the operator's prompt at full strength. ${ISOLATION_RULE} ${FAIR}`,
    `## Validity vs. Smooth Objective
- Comparisons score held-out tasks afresh: validity first, then objective gaps \`>= ${FLOOR}\` on \`[0, 1]\` (or of the larger measure for natural scalar objectives). Ties leave the test.
- Keep binary validity \`checks\` focused on structural, domain-invariant, and cross-file correctness (avoiding tight point-estimate cutoffs that saturate smooth accuracy items at \`1.0\`). Put graded accuracy, method fidelity, and diagnostic completeness in smooth \`[0, 1]\` \`code\` rubric items—never 0/1 cliffs in \`scores\`.
- Design bounded \`[0, 1]\` \`code\` items around distinct, non-saturating quality dimensions: use steep monotone transforms (\`1 / (1 + err / scale)\` or \`exp(-err / scale)\`) calibrated to the task's natural scale for point errors so a default pipeline lands well below ceiling, and strictly proper linearly bounded scores (\`clamp(1 - mean_loss / scale, 0, 1)\`) for intervals/uncertainty so trivially wide or under-covering intervals drop sharply. Honour any operator-stated objective formula; penalise degenerate or hedged answers without vacuous \`1.0\` on empty hidden lists.
- Generate \`publicInput\` forward from exact \`hidden\` ground truth (underlying generating parameters, held-out outcomes, or mechanical invariants)—never from your own sample estimate on the generated data—and never solve a task with a stronger model. ${ORACLE_GROUNDING}
- ${lane === "judged" ? LANE_CHOICE : LANE_CODE}`,
    `## Difficulty Calibration\n${REACH}`,
    `## Check Program (Offline Sandbox)
- Prefer native **Python** (\`evaluator_language: "python"\`, run directly as \`evaluator.py\` inside the OS sandbox—never stuff Python strings inside TypeScript!). Define \`CHECKS = {check_id: fn}\` (or \`def check(check_id, request, runtime)\`) returning \`bool\` or \`{"pass": bool, "detail": str}\`, plus \`SCORES = {item_id: fn}\` (or \`def score(item_id, request, runtime)\`) or \`def objective(request, runtime)\`. TypeScript (\`evaluator_language: "typescript"\`, exporting \`checks\` plus \`scores\`/\`objective\`) remains supported.
- \`request\` holds \`publicTask\` (\`{ taskId, family, publicInput }\`), \`artifact\`, \`hidden\`, \`files\` (\`{ path, base64, text?, entries? }\`), and \`dir\`: a read-only directory holding \`input.json\`, \`answer.json\`, \`hidden.json\`, plus \`workspace/\` and \`deliverables/\` when present.
- Standard Python libraries (\`openpyxl\`, \`pandas\`, \`scipy\`, \`statsmodels\`), Node/Bun modules, and relocatable \`.toolchain/bin/<engine>\` executables (locating sibling files via \`$(dirname "$0")\`, never hardcoded home paths) run directly on \`PATH\` or via \`runtime.tools.run({ toolId, args, files, stdin })\`. Declare every host or \`.toolchain/bin/\` executable your evaluator invokes in \`check.tools\` / \`objective.tools\` so it is recorded and hash-pinned. Prefer prebuilt wheels, \`uv\`, and installed open-source engines over compiling from source or hand-rolling parsers.
- Finish well under ${String(PER_CHECK_MS / 60_000)} min. Throw on computation errors instead of returning \`false\`/\`0\`. Use small float epsilon (\`1e-9\`) and verify properties rather than comparing against a single fixed reference answer.`,
    `## Examples, Controls & Acceptance
- Supply at least ${plural(EXAMPLES, "distinct example task")} (either all carry \`hidden\` or none) demonstrating specialist-grade multi-source complexity, one specialist \`accept_controls\` entry per example, at least one \`reject_controls\` entry per check catching subtle domain-method flaws, and—whenever \`objective\` is declared—at least one valid \`baseline_controls\` entry on an example (a realistic naive/baseline solution degraded across every \`code\` rubric dimension that passes all binary checks while scoring clearly below the specialist accept control by \`>= ${FLOOR}\`).
- Seven acceptance rules verified by \`draft_exam\`: (1) control determinism and expected verdicts; (2) check, objective, and declared-tool coverage; (3) empty/untouched workspace (or minimal schema-valid answer) rejection; (4) task-swap binding; (5) hidden-value sensitivity; (6) deliverable binding and file integrity; (7) \`baseline_controls\` passing validity while scoring below specialist accept controls by \`>= ${FLOOR}\` and moving \`code\` rubric items.
- \`draft_exam\` returns actionable faults (which block freezing) and notes (forwarded to the independent Draft Auditor). Fix real flaws and resubmit until fault-free.`,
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
    ...draft.tasks.flatMap((_, index) =>
      draft.accept.some(({ task }) => task === index)
        ? []
        : [`example ${String(index)} has no accept control`],
    ),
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

function pythonEvaluatorFaults(draft: Draft): string[] {
  const src = draft.evaluator;
  const parsed = runSync(["python3", "-B", "-c", "import ast, sys; ast.parse(sys.stdin.read())"], {
    input: src,
    timeout: 5000,
  });
  if (parsed.exitCode !== null && parsed.exitCode !== 0) {
    const why = decodeOutput(parsed.stderr).trim().split("\n").at(-1) ?? "syntax error";
    return [`the Python check program did not parse: ${why}`];
  }
  const scored = codeObjective(draft.objective);
  const hasItems = scored?.items !== undefined && scored.items.length > 0;
  const hasChecks = /\b(?:CHECKS|checks)\s*=|\bdef\s+check\s*\(/u.test(src);
  const hasScores = /\b(?:SCORES|scores)\s*=|\bdef\s+score\s*\(/u.test(src);
  const hasObjective = /\bdef\s+objective\s*\(/u.test(src);
  return [
    ...(hasChecks ? [] : ["the Python check program defines neither `CHECKS` nor `def check(...)`"]),
    ...(scored !== undefined && !hasItems && !hasObjective
      ? ["the draft declares an objective, and the Python check program does not define `def objective(...)`"]
      : []),
    ...(hasItems && !hasScores
      ? [
          "the draft declares objective.items, and the Python check program defines neither `SCORES` nor `def score(...)`",
        ]
      : []),
    ...(hasItems && hasObjective
      ? ["the draft declares objective.items, which uses `SCORES`/`def score` rather than `def objective`"]
      : []),
  ];
}

function evaluatorFaults(draft: Draft): string[] {
  if (isPythonEvaluator(draft)) return pythonEvaluatorFaults(draft);
  let scanned: ReturnType<typeof EVALUATOR_TRANSPILER.scan>;
  try {
    scanned = EVALUATOR_TRANSPILER.scan(draft.evaluator);
    EVALUATOR_TRANSPILER.transformSync(draft.evaluator);
  } catch (error) {
    return [`the check program did not compile: ${errorMessage(error)}`];
  }
  const scored = codeObjective(draft.objective);
  const hasItems = scored?.items !== undefined && scored.items.length > 0;
  return [
    ...(scanned.exports.includes("checks") ? [] : ["the check program does not export `checks`"]),
    ...(scored !== undefined && !hasItems && !scanned.exports.includes("objective")
      ? ["the draft declares an objective, and the check program does not export `objective`"]
      : []),
    ...(hasItems && !scanned.exports.includes("scores")
      ? ["the draft declares objective.items, and the check program does not export `scores`"]
      : []),
    ...(hasItems && scanned.exports.includes("objective")
      ? ["the draft declares objective.items, which uses `scores` rather than an `objective` export"]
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
    ...draft.rules.flatMap(({ id }) => {
      const checked = draft.checks.filter((check) => checkRuleIds(check).includes(id)).length;
      return checked >= 1
        ? []
        : [`rule ${id} has ${String(checked)} checks, and each rule needs at least one`];
    }),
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
  const rubric: readonly RubricItem[] | undefined = items?.map((item) =>
    item.kind === "judge"
      ? { id: item.id, weight: item.weight, kind: item.kind, criterion: item.criterion ?? "" }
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
  const controlAnswer = (answer: unknown, files: readonly ControlFile[] | undefined): JsonValue =>
    answer === undefined
      ? { files: (files ?? []).map(({ path }) => path).toSorted(compareCodeUnits) }
      : // SAFETY: a tool's arguments are JSON the provider parsed.
        (answer as JsonValue);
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
        ...keyIfDefined("tools", checkTools !== undefined && checkTools.length > 0 ? checkTools : undefined),
      };
    }),
    // SAFETY: `fromHome` has read a `from_file` object into the text its file holds before this runs.
    evaluator: args.evaluator as string,
    ...keyIfDefined("objective", objective),
    ...keyIfDefined("objectiveTools", tools !== undefined && tools.length > 0 ? tools : undefined),
    tasks: args.tasks.map(({ family, public_input, hidden }) => ({
      family,
      // SAFETY: draft_exam task public_input is a JSON value resolved by fromHome above.
      publicInput: public_input as JsonValue,
      // SAFETY: draft_exam task hidden field is a JSON value resolved by fromHome above.
      hidden: decodedJsonText((hidden ?? null) as JsonValue),
    })),
    accept: args.accept_controls.map(({ task, answer, files }) => ({
      task,
      answer: controlAnswer(answer, files),
      ...keyIfDefined("files", files),
    })),
    ...keyIfDefined(
      "baseline",
      args.baseline_controls?.map(({ task, answer, files }) => ({
        task,
        answer: controlAnswer(answer, files),
        ...keyIfDefined("files", files),
      })),
    ),
    reject: args.reject_controls.map(({ task, answer, files, check }) => ({
      task,
      answer: controlAnswer(answer, files),
      ...keyIfDefined("files", files),
      check,
    })),
  };
}

const DELIVERABLE_CODE_RE = /\bfiles\s*[.[]|deliverables\b/u;

export function draftDeliverableInfo(events: readonly LogEvent[]): {
  readonly evaluatorUsesFiles: boolean;
  readonly acceptWithFiles: number;
  readonly rejectWithFiles: number;
} {
  const draft = asRecord(events.findLast(({ kind }) => kind === "exam.drafted")?.data.draft);
  const itemsOf = (value: unknown) => (Array.isArray(value) ? value : []);
  const countFiles = (list: readonly ReturnType<typeof asRecord>[]) =>
    list.filter((entry) => itemsOf(entry?.files).length > 0).length;
  return {
    evaluatorUsesFiles: DELIVERABLE_CODE_RE.test(isString(draft?.evaluator) ? draft.evaluator : ""),
    acceptWithFiles: countFiles(itemsOf(draft?.accept).map(asRecord)),
    rejectWithFiles: countFiles(itemsOf(draft?.reject).map(asRecord)),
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
  const kind = "draft";
  const desk = { tries: 0, stands: false };
  const none = `This session can put no further ${kind}. Call finish.`;
  const put = tool(
    fromHome(home, {
      name: "draft_exam",
      description: `Put a whole draft of the exam to the host's reading, as the system prompt says.`,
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
        const notes = [
          ...readNotes,
          ...(foreign.length === 0
            ? []
            : [
                `Cross-OS portability (linux-x64): ${plural(foreign.length, "file")} in .toolchain/ cannot run on Linux (${foreign
                  .slice(0, 4)
                  .map(({ path, why }) => `${path}: ${why}`)
                  .join(", ")}${foreign.length > 4 ? `, +${String(foreign.length - 4)} more` : ""}).`,
              ]),
        ];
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
            `The ${kind} does not stand. ${plural(faults.length, "fault")}:`,
            ...faults.map((fault) => `- ${fault}`),
            ...(notes.length > 0 ? [DRAFT_NOTES_HEADING, ...notes.map((note) => `- ${note}`)] : []),
            left > 0
              ? `Mend them and put the whole ${kind} again. This session can put ${plural(left, `more ${kind}`)}.`
              : none,
          ].join("\n"),
        );
      },
    }),
  );
  return {
    kind,
    system: systemPromptOf(lane),
    opening: `The operator's prompt:\n\n${terms.prompt}\n\n${budgetLine(terms.budget)}\n\nThis session has ${plural(Math.round(limits.wallSeconds / 60), "minute")}, ${plural(limits.turns, "turn")} and ${plural(limits.puts, kind)}.`,
    started: {
      limits: { wallSeconds: limits.wallSeconds, turns: limits.turns, tries: limits.puts },
      prompt: terms.prompt,
    },
    tools: [put],
    enters: `A ${kind} enters the exam through ${put.name}, and .toolchain/ in your home is frozen beside it for declared verifier tools; nothing else in your home enters the exam`,
    nudge: `Put a ${kind} with ${put.name}`,
    finish:
      "End the session without an exam, only where none can be drafted for the prompt. Say in one or two sentences why.",
    done: (): "stands" | null => (desk.stands ? "stands" : null),
    counted: () => ({ ...desk }),
    result: () => ({ puts: desk.tries, held: [], refused: [] }),
  } as const;
}
