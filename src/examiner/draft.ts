import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { DRAFT_NOTES_HEADING, draftOf } from "../campaign/opening.ts";
import { foreignTreeFiles } from "../harness/place.ts";
import { type Checker, checkerDigest, type Control } from "../kernel/acceptance.ts";
import { type AnswerFile, type ControlFile, textFiles } from "../kernel/answer-files.ts";
import { answerFormatFault } from "../kernel/answer-schema.ts";
import { TIE_TOLERANCE } from "../kernel/compare.ts";
import {
  codeObjective,
  type Contract,
  hasJudge,
  isWorkspaceContract,
  type Objective,
  rubricFaults,
  type RubricItem,
} from "../kernel/contract.ts";
import { append, eventsOf, type LogEvent } from "../kernel/log.ts";
import { exampleId } from "../kernel/task.ts";
import { PER_CHECK_MS, type Task } from "../kernel/verify.ts";
import { TOOL_TREE_DIR } from "../meta/bundle-layout.ts";
import { capturedJsonStringify, decodedJsonText, parseJsonAs } from "../meta/json-runtime.ts";
import { asRecord, isString, type JsonObject, type JsonValue, textOf } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { isSafePathSegment, join } from "../meta/path.ts";
import { errorMessage } from "../meta/process.ts";
import { compareCodeUnits, hashJsonValue, sameJsonValue } from "../meta/stable-json.ts";
import { decodeOutput, runSync } from "../meta/subprocess.ts";
import { plural } from "../meta/text.ts";
import { ending, text, tool } from "../tools/answer.ts";
import { DIFFICULTY_SCALE } from "./difficulty.ts";
import { budgetLine, FAIR, ORACLE_GROUNDING, type SolveBudget, TASK } from "./prompt.ts";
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
}
interface DraftingTerms {
  readonly previousFindings?: () => readonly string[];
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
const DRAFT_PARAMETERS = { judged: draftParameters("judged"), "code-only": draftParameters("code-only") };
type DraftArgs = Static<typeof DRAFT_PARAMETERS.judged>;

const FLOOR = `${String(TIE_TOLERANCE * 100)}%`;
const LANE_CHOICE = `Imagine two valid answers with the same measurable results. Could an unsupported interpretation, misleading uncertainty or unusable recommendation make one materially worse? If so, add one \`judge\` item naming the distinguishing evidence and consequence. If calculation settles quality, use computation alone.
- Use a scalar \`objective\` or weighted \`code\` items when a numerical lead should decide, plus one \`judge\` item for ties (\`scalarTieBreak: true\` with a scalar).
- If a numerical lead could favour a worse decision, use one \`judge\` item without a scoring function while keeping verifiable requirements in checks.`;
const LANE_CODE =
  'This campaign has no judging reviewer. Use smooth `[0, 1]` `code` rubric items (`direction: "higher"` in `scores`), or a single scalar `objective` when one natural measure governs.';

const systemPromptOf = (lane: RubricLane): string =>
  [
    "You are the Examiner. Draft the campaign's exam from the operator's prompt: public rules, scope, conventions, checks, objective, example tasks, and controls.",
    `## Workspace & Contract
- ${TASK}
- Prefer **plain workspace mode** (omit \`answer_format\`): put each task's brief in \`INSTRUCTION.md\` with inputs under \`public_input.files\` (\`[{ path, text | base64 | entries }]\` or \`{"from_file": "<path>"}\`). Design the checker around the full job using contrasting examples; where a working file is essential, summary numbers alone must fail.
- When one artefact and a computation settle quality, require just that artefact without extra reports or Judge.
- Check that required files exist, open and contain work. Verify the values behind a chart against the inputs. ${lane === "judged" ? "Use a Judge criterion if visual meaning matters. If a misleading figure could outweigh a numerical lead, use Judge-only ranking." : "Require only distinctions the checker can verify."} Avoid pixel heuristics and regex grading of prose. Cite standards without restating procedures. ${FAIR}`,
    `## Ranking valid work
- Choose how to rank valid answers; treat any grading formula in the brief as a proposal.
- Validity comes first; pairwise gaps below ${FLOOR} (of the larger magnitude or on [0, 1]) tie. ${lane === "judged" ? LANE_CHOICE : LANE_CODE}
- Sound unconventional answers should keep credit; polished answers with a consequential mistake must lose. ${ORACLE_GROUNDING} Scale averaged excess losses linearly (clipped affine, never \`1 / (1 + r)\`, \`exp(-c * r)\`, or flat-top deadbands).`,
    `## Difficulty Calibration\n${DIFFICULTY_SCALE}`,
    `## Check Program
- Prefer **Python** (\`evaluator_language: "python"\` -> \`evaluator.py\`: \`check(check_id, request, runtime)\` and \`score(item_id, request, runtime)\` in \`[0, 1]\` or scalar \`objective(request, runtime)\`; \`CHECKS\`/\`SCORES\` dicts take precedence; TypeScript also supported).
- Support distinct in-scope methods via per-task \`hidden\` data (and keep the contract open so later sessions can append an immutable evaluator via \`update_taskset\`). Reopen submitted files in their actual formats and score binding decisions explicitly.
- Read deliverables at \`submitted/<path>\` inside read-only \`request["dir"]\`; install OSS engines into \`.toolchain/bin/<engine>\` (\`<= ${String(PER_CHECK_MS / 60_000)} min\`, deterministic). Return \`{"pass": False, "detail": ...}\` for invalid submissions.`,
    `## Examples, Controls & Acceptance
- Supply >= ${plural(EXAMPLES, "distinct example task")} (all with \`hidden\` or none), one specialist \`accept_controls\` entry per example, >= 1 \`reject_controls\` entry per check, and for quantitative objectives a valid \`baseline_controls\` entry making a consequential mistake that scores below accept beyond ${FLOOR}.
- \`draft_exam\` checks determinism, coverage, empty-workspace rejection, file/basename/swap/hidden probes and baseline separation before Draft Auditor review.`,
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
  for (const entry of controls) {
    const { task, answer, files, named, accept } = entry;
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
  for (let i = 0; i < draft.tasks.length; i += 1) {
    const count = draft.accept.filter(({ task }) => task === i).length;
    if (count !== 1)
      faults.push(
        `example ${String(i)} has ${plural(count, "accept control")}, and each example takes exactly one`,
      );
  }
  for (const { id } of draft.checks)
    if (!draft.reject.some(({ check }) => check === id)) faults.push(`check ${id} has no reject control`);
  for (const { check } of draft.reject)
    if (!draft.checks.some(({ id }) => id === check))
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
  let has: { readonly checks: boolean; readonly scores: boolean; readonly objective: boolean };
  if (py) {
    const code =
      "import symtable, sys; print(*(s.get_name() for s in symtable.symtable(sys.stdin.read(), '<evaluator>', 'exec').get_symbols() if s.is_local()))";
    const parsed = runSync(["python3", "-B", "-c", code], { input: draft.evaluator, timeout: 5000 });
    if (parsed.exitCode !== 0)
      return [
        `the Python check program did not parse: ${decodeOutput(parsed.stderr).trim().split("\n").at(-1) ?? "syntax error"}`,
      ];
    const names = new Set(decodeOutput(parsed.stdout).trim().split(" "));
    has = {
      checks: names.has("CHECKS") || names.has("checks") || names.has("check"),
      scores: names.has("SCORES") || names.has("scores") || names.has("score"),
      objective: names.has("objective"),
    };
  } else {
    try {
      const { exports } = EVALUATOR_TRANSPILER.scan(draft.evaluator);
      EVALUATOR_TRANSPILER.transformSync(draft.evaluator);
      has = {
        checks: exports.includes("checks"),
        scores: exports.includes("scores"),
        objective: exports.includes("objective"),
      };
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
  const hasItems = (scored?.items?.length ?? 0) > 0;
  const faults: string[] = [];
  if (!has.checks) faults.push(`the check program does not ${verb} ${checksName}`);
  if (scored !== undefined && !hasItems && !has.objective)
    faults.push(`the draft declares an objective, and the check program does not ${verb} ${objName}`);
  if (has.objective && !scored && hasJudge(draft.objective))
    faults.push(
      "set objective.scalarTieBreak to true to use the scalar with a Judge, or remove or rename the objective export for direct judging",
    );
  if (has.scores && !hasItems && hasJudge(draft.objective))
    faults.push("declare code items for the exported scores or remove the unused scores before judging");
  if (hasItems && !has.scores)
    faults.push(`the draft declares objective.items, and the check program does not ${verb} ${scoresName}`);
  if (hasItems && has.objective)
    faults.push(`the draft declares objective.items, which uses ${scoresName} rather than ${objExport}`);
  return faults;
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
  const faults = [...evaluatorFaults(draft), ...rubricFaults(draft.objective, checkIds)];
  if (lane === "code-only" && hasJudge(draft.objective))
    faults.push(
      'kind: "judge" rubric items require a first-party judging reviewer; this campaign seats none, so express every objective item as a deterministic code item in scores',
    );
  const again = twice(ruleIds) ?? twice(checkIds);
  if (again !== undefined) faults.push(`${again} is named twice: an id names one rule or one check`);
  for (const check of draft.checks) {
    for (const rule of checkRuleIds(check))
      if (!ruleIds.includes(rule))
        faults.push(`check ${check.id} enforces ${rule}, and the draft holds no such rule`);
    for (const toolId of check.tools ?? [])
      if (!isSafePathSegment(toolId)) faults.push(`check ${check.id} names invalid verifier tool ${toolId}`);
  }
  for (const toolId of draft.objectiveTools ?? [])
    if (!isSafePathSegment(toolId)) faults.push(`objective names invalid verifier tool ${toolId}`);
  if (draft.tasks.length < minimum)
    faults.push(
      `the draft holds ${plural(draft.tasks.length, "example task")}, and at least ${String(minimum)} are needed`,
    );
  const hidden = draft.tasks.filter((t) => t.hidden !== null).length;
  if (hidden !== 0 && hidden !== draft.tasks.length)
    faults.push("some examples carry hidden values and some carry none");
  const seen = new Map<string, number>();
  for (const [i, { publicInput }] of draft.tasks.entries()) {
    if (publicInput === null) faults.push(`example ${String(i)} has no public input`);
    else {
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
          ...keyIfDefined("scalarTieBreak", scalarTieBreak === true ? scalarTieBreak : undefined),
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

export { DRAFT_NOTES_HEADING, draftOf };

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
      parameters: DRAFT_PARAMETERS[lane],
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
        const { faults, auditsLeft } = reading;
        if (unformed.length === 0) tries += 1;
        if (faults.length === 0) {
          append(terms.log, "exam.drafted", { session: terms.id, draft: parseJsonAs<JsonObject>(seen) });
          done = "stands";
          return ending(text("The draft stands: it is the campaign's exam. The session ends here."));
        }
        const foreign = home === undefined ? [] : foreignTreeFiles(join(home, TOOL_TREE_DIR));
        const notes = [...reading.notes];
        if (foreign.length > 0) {
          const shown = foreign
            .slice(0, 4)
            .map(({ path, why }) => `${path}: ${why}`)
            .join(", ");
          notes.push(
            `Cross-OS portability (linux-x64): ${plural(foreign.length, "file")} in .toolchain/ cannot run on Linux (${shown}${foreign.length > 4 ? `, +${String(foreign.length - 4)} more` : ""}).`,
          );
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
    return findings.length === 0
      ? brief
      : `${brief}\n\nLast reviewed draft. Check which findings still apply:\n${findings.join("\n")}`;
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
  | { readonly ok: true; readonly witness: Witness }
  | { readonly ok: false; readonly reason: string };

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

export const checkerExtensionFault = (
  events: readonly LogEvent[],
  frozen: Checker,
  frozenAt: number,
): string | null => admittedExtensions(events, frozen, frozenAt).fault;
