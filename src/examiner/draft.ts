import { type Static, Type } from "typebox";
import {
  answerFormatFault,
  codeObjective,
  hasJudge,
  type Objective,
  type RubricItem,
  rubricFaults,
} from "../kernel/contract.ts";
import { type ControlFile, DELIVERABLES } from "../kernel/answer-files.ts";
import { GAP_FLOOR } from "../kernel/compare.ts";
import { PER_CHECK_MS } from "../kernel/verify.ts";
import { REACH } from "./difficulty.ts";
import { budgetLine, FAIR, type SolveBudget, TASK, UNHELD } from "./prompt.ts";
import { fromHome } from "./shell.ts";
import { append, eventsOf, type LogEvent } from "../kernel/log.ts";
import { capturedJsonStringify, decodedJsonText, parseJsonAs } from "../meta/json-runtime.ts";
import { asRecord, isString, type JsonObject, type JsonValue } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { isSafePathSegment } from "../meta/path-segment.ts";
import { errorMessage } from "../meta/runtime-values.ts";
import { hashJsonValue } from "../meta/stable-json.ts";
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
  readonly answerFormat: JsonValue;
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
const OUTSIDE = [
  [/(?<!\.)\brequire\s*\(|\bimport\s*\(/u, "an import"],
  [
    /(?<!\.)\b(?:Bun|process)\s*(?:\??\.|\[)|\b(?:const|let|var)\s*\{[^}]*\}\s*=\s*(?:Bun|process)\b/u,
    "the runtime's own objects",
  ],
  [/(?<!\.)\bfetch\s*\(/u, "the network"],
  [
    /\bMath\s*\.\s*random\b|\bDate\s*\.\s*now\b|\bnew\s+Date\b(?!\s*\(\s*[^)\s.])|(?<!\bnew\s+|\.)\bDate\s*\(\s*\)|\bperformance\s*\.\s*now\b|\bcrypto\s*\.\s*(?:randomUUID|getRandomValues|randomBytes)\b/u,
    "a random number or the clock",
  ],
  [/(?<!\.)\beval\s*\(|\(\s*0\s*,\s*eval\s*\)|(?<!\.)\bFunction\s*\(/u, "dynamic code evaluation"],
] as const;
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
  answer: Type.Unknown(),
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
      description: "Host or `.toolchain/` binaries invoked via `runtime.tools.run`.",
    }),
  ),
});
const EVALUATOR_SCHEMA = Type.Union([
  Type.String({ minLength: 1, description: "Evaluator TypeScript source." }),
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
      description: "Host or `.toolchain/` binaries `objective`/`scores` invokes via `runtime.tools.run`.",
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
  answer_format: Type.Unknown({
    description: "JSON Schema of type object for `answer.json`.",
  }),
  checks: Type.Array(CHECK_ITEM_SCHEMA, { minItems: 1 }),
  evaluator: EVALUATOR_SCHEMA,
  accept_controls: Type.Array(Type.Object(CONTROL)),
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

const FLOOR = `${String(GAP_FLOOR * 100)}%`;

const LANE_CHOICE =
  'Scoring lane: follow any objective the operator\'s prompt specifies; otherwise express multi-dimensional measurable quality as bounded, smooth `[0, 1]` `code` rubric items (`direction: "higher"` in `scores`), reserving a single scalar `objective` for domains with one natural measure. Add at most one `kind: "judge"` focus item (20-220 char `criterion`, never id `"holistic"`) either alone for purely qualitative domains, or alongside `code` items in mixed domains where valid code-tied answers still differ in analytical depth: code decides on gaps `>= 1%`, and the judge breaks valid code ties.';
const LANE_CODE =
  'Scoring lane: this campaign has no judging reviewer—follow any objective the operator\'s prompt specifies; otherwise express multi-dimensional measurable quality as bounded, smooth `[0, 1]` `code` rubric items (`direction: "higher"` in `scores`), reserving a single scalar `objective` for domains with one natural measure.';

const systemPromptOf = (lane: RubricLane): string =>
  [
    "You are the Examiner. Draft the campaign's fixed exam from the operator's prompt: public rules, scope, conventions, answer format, checks, objective, example tasks, and controls. Later sessions write tasks under this frozen contract and cannot alter it.",
    `## Workspace & Contract
- ${TASK}
- Solvers read task inputs in \`./\` (plus \`public/task.json\`, \`public/resources/\`), write deliverables in \`./\` or \`${DELIVERABLES.folder}/\` plus \`answer.json\` matching \`answer_format\`, and pass validity when every check returns \`true\`.
- Put workspace files and datasets under \`public_input.files\` as an array of \`{ path, text | base64 | entries }\` (using \`{"from_file": "<relative path>"}\` to load files from your home) so the host seeds them in \`./\` and strips their bodies from Turn 1.
- For real work products (\`.xlsx\`, \`.docx\`, \`.pdf\`, \`.ipynb\`, \`.sqlite\`, \`.png\`), keep \`answer.json\` a compact manifest/summary and put full products as workspace files; vary deliverable formats and messy multi-source inputs across tasks rather than locking every task to one uniform CSV shell.
- The host enforces \`answer_format\` JSON Schema before checks run. Make \`checks\` enforce real domain invariants—conservation or physical laws, raw-input cross-file agreement, and executable integrity—rather than mere file existence, while keeping surface formatting lenient. Any numeric/size bound in \`answer_format\` is a public rule and belongs in \`scope\`.
- Cite authoritative standards without restating their procedures or tables. Draft a broad \`scope\` covering every regime (never listing planted faults). Honour every computable requirement in the operator's prompt at full strength. ${UNHELD} ${FAIR}`,
    `## Validity vs. Smooth Objective
- Comparisons score held-out tasks afresh: validity first, then objective gaps \`>= ${FLOOR}\` on \`[0, 1]\` (or of the larger measure for natural scalar objectives). Ties leave the test.
- Keep binary validity \`checks\` focused on structural, domain-invariant, and cross-file correctness (avoiding tight point-estimate cutoffs that saturate smooth accuracy items at \`1.0\`). Put graded accuracy, method fidelity, and diagnostic completeness in smooth \`[0, 1]\` \`code\` rubric items—never 0/1 cliffs in \`scores\`.
- Design bounded \`[0, 1]\` \`code\` items around distinct, non-saturating quality dimensions (e.g. primary accuracy, calibration or stability, structural completeness, diagnostic coverage) rather than sub-tolerance rounding of an exact float. Honour any objective formula stated in the operator's prompt; when the prompt leaves the objective open, prefer bounded \`[0, 1]\` items over unbounded composite penalty multipliers that amplify single-draw noise. Penalise degenerate or hedged claims without taxonomy-label F1, saturating presence checks, or vacuous \`1.0\` on empty hidden lists.
- Generate \`publicInput\` forward from exact \`hidden\` ground truth or mechanical invariants; never solve a task with a stronger model.
- ${lane === "judged" ? LANE_CHOICE : LANE_CODE}`,
    `## Difficulty Calibration\n${REACH}`,
    `## Check Program (Offline Sandbox)
- Single offline TypeScript module with zero imports, network, clock, or randomness, exporting \`checks\` as \`{ [checkId]: (request, runtime) => boolean }\` (and \`objective\` as \`(request, runtime) => number\` for a single scalar objective, or \`scores\` as \`{ [itemId]: (request, runtime) => number }\` when \`code\` rubric items are declared).
- Signature: \`(request, runtime)\` where \`request\` holds \`publicTask\` (\`{ taskId, family, publicInput }\`), \`artifact\`, \`hidden\`, and \`files\` (each \`{ path, base64 }\`, with optional \`text\` for UTF-8 files and optional \`entries\` listing unpacked ZIP text members alongside \`base64\` on the same \`.xlsx\`/\`.docx\`/\`.zip\` entry — always read binary files from \`base64\`, not by treating \`entries\` as a directory).
- Where the domain has an authoritative open-source engine, compiler, simulator, or library, install it under \`.toolchain/\` (with relocatable executable entrypoints in \`.toolchain/bin/<engine>\` locating sibling files via \`$(dirname "$0")\`, never hardcoded home paths), declare each engine name in \`tools\`, and verify answers through \`await runtime.tools.run({ toolId, args, files, stdin })\` (where optional \`files\` is a \`{ [filename]: text }\` object, not an array) rather than hand-rolling simplified approximations. For binary deliverables (\`.xlsx\`, \`.docx\`, \`.pdf\`, \`.sqlite\`, \`.png\`), call \`python3\` (or a staged \`.toolchain/bin/\` wrapper) with installed packages (\`openpyxl\`, \`pandas\`, \`scipy\`, \`statsmodels\`) rather than hand-rolling binary or ZIP parsers in TypeScript.
- Finish well under ${String(PER_CHECK_MS / 60_000)} min. Throw on computation errors instead of returning \`false\`/\`0\`. Use small float epsilon (\`1e-9\`) and verify properties rather than comparing against a single fixed reference answer.`,
    `## Examples, Controls & Acceptance
- Supply at least ${plural(EXAMPLES, "distinct example task")} (either all carry \`hidden\` or none), one accept control per example (beating naive baselines by \`>= ${FLOOR}\` when an objective exists), and at least one format-valid reject control per check.
- Acceptance invariants verified by \`draft_exam\`: controls are deterministic; every check both passes and refuses controls; empty/minimal format-valid answers fail every task; and checks bind to the task, hidden ground truth, and deliverable files.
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
    ...draft.reject.map((each) => ({ ...each, named: `a reject control for ${each.check}`, accept: false })),
  ];
  const placed = controls.flatMap(({ task, answer, named, accept }) => {
    if (draft.tasks[task] === undefined) {
      return [
        `${named} names example ${String(task)}, and the examples are 0 to ${String(draft.tasks.length - 1)}`,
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

function stripCode(source: string, start: number, scope: "whole" | "template", parts: string[]): number {
  let [index, braceDepth] = [start, 0];
  const end = source.length;
  while (index < end) {
    const [ch, next] = [source[index] ?? "", source[index + 1]];
    if (ch === "/" && next === "/") {
      const eol = source.indexOf("\n", index + 2);
      index = eol === -1 ? end : eol + 1;
      parts.push("\n");
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = source.indexOf("*/", index + 2);
      index = close === -1 ? end : close + 2;
      parts.push(" ");
      continue;
    }
    if (ch === '"' || ch === "'") {
      index += 1;
      while (index < end && source[index] !== ch) index += source[index] === "\\" ? 2 : 1;
      index += 1;
      parts.push('""');
      continue;
    }
    if (ch === "`") {
      parts.push('""');
      index = scanTemplate(source, index + 1, parts);
      continue;
    }
    if (ch === "{") braceDepth += 1;
    else if (ch === "}") {
      if (scope === "template" && braceDepth === 0) return index + 1;
      braceDepth = Math.max(0, braceDepth - 1);
    }
    parts.push(ch);
    index += 1;
  }
  return index;
}

function scanTemplate(source: string, start: number, parts: string[]): number {
  let index = start;
  while (index < source.length && source[index] !== "`") {
    if (source[index] === "\\") {
      index += 2;
      continue;
    }
    if (source[index] !== "$" || source[index + 1] !== "{") {
      index += 1;
      continue;
    }
    parts.push(" ");
    index = stripCode(source, index + 2, "template", parts);
    parts.push(" ");
  }
  return index + 1;
}

function evaluatorFaults(draft: Draft): string[] {
  let scanned: ReturnType<typeof EVALUATOR_TRANSPILER.scan>;
  let transformed: string;
  try {
    scanned = EVALUATOR_TRANSPILER.scan(draft.evaluator);
    transformed = EVALUATOR_TRANSPILER.transformSync(draft.evaluator);
  } catch (error) {
    return [`the check program did not compile: ${errorMessage(error)}`];
  }
  const parts: string[] = [];
  stripCode(transformed, 0, "whole", parts);
  const code = parts.join("");
  const reached = [
    ...(scanned.imports.length > 0 ? ["an import"] : []),
    ...OUTSIDE.flatMap(([spelled, what]) => (spelled.test(code) ? [what] : [])),
  ];
  const scored = codeObjective(draft.objective);
  const hasItems = scored?.items !== undefined && scored.items.length > 0;
  return [
    ...[...new Set(reached)].map(
      (what) =>
        `the check program reaches for ${what}: a check computes from its request alone, so that one answer gets one verdict on every host`,
    ),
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
  if (asRecord(draft.answerFormat)?.type !== "object") {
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
  return {
    domain: args.domain,
    scope: args.scope,
    conventions: args.conventions,
    rules: args.rules,
    // SAFETY: a tool's arguments are JSON the provider parsed, here and for each value below.
    answerFormat: args.answer_format as JsonValue,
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
      // SAFETY: as above.
      publicInput: public_input as JsonValue,
      // SAFETY: as above.
      hidden: decodedJsonText((hidden ?? null) as JsonValue),
    })),
    // SAFETY: as above.
    accept: args.accept_controls.map(({ task, answer, files }) => ({
      task,
      answer: answer as JsonValue,
      ...keyIfDefined("files", files),
    })),
    // SAFETY: as above.
    reject: args.reject_controls.map(({ task, answer, files, check }) => ({
      task,
      answer: answer as JsonValue,
      ...keyIfDefined("files", files),
      check,
    })),
  };
}

const DELIVERABLE_CODE_RE = /\bfiles\s*[.[]|deliverables\//u;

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
        if (unformed.length === 0) desk.tries += 1;
        const { faults, notes: readNotes } =
          unformed.length > 0
            ? { faults: unformed, notes: [] }
            : await within(async () => await terms.reading(draft, home, context.abortSignal));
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
            ...(notes.length > 0
              ? ["Notes, which refuse nothing alone:", ...notes.map((note) => `- ${note}`)]
              : []),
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
