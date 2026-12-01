import { Pointer } from "typebox/value";
import { asRecord, isBoolean, isNumber, isRecord, isString, type JsonValue } from "../meta/json-shape.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { pooled } from "../meta/pool.ts";
import type { AnswerFile } from "./answer-files.ts";
import { gainOver, GAP_FLOOR, objectiveRuleOf } from "./compare.ts";
import { answerFormatFault, codeObjective, type Contract, hasJudge } from "./contract.ts";
import { eventsOf, type LogEvent } from "./log.ts";
import {
  applicableTruthChecks,
  type Brief,
  decided,
  decides,
  faultyOf,
  OBJECTIVE,
  objectiveOf,
  requiredToolsOf,
  scoresOf,
  spelled,
  type Task,
  type Verdict,
  type Verifier,
} from "./verify.ts";

const FLOOR = `${String(GAP_FLOOR * 100)}%`;

export const AUTHOR = "author";
export const JUDGE = "judge";

export interface Control {
  readonly taskId: string;
  readonly answer: JsonValue;
  readonly refusedBy: string | null;
  readonly files?: readonly AnswerFile[];
}

interface ControlAnswerRun extends Control {
  readonly task: Task;
  readonly verdicts: readonly [Verdict, Verdict];
}

interface Idle {
  readonly taskId: string;
  readonly verdict: Verdict;
}

export type ToolAvailability = boolean | "pack" | "host";

interface CheckReading {
  readonly id: string;
  readonly instrument: string;
  readonly missing: readonly string[];
  readonly passed: number;
  readonly refused: number;
  readonly named: number;
  readonly caught: number;
}

export interface Checker {
  readonly contract: string;
  readonly checks: string;
}

export interface Read {
  readonly verify: Verifier;
  readonly brief: Brief;
  readonly contract: Contract;
  readonly tasks: readonly Task[];
  readonly controls: readonly Control[];
  readonly found: (toolId: string) => ToolAvailability;
  readonly width: number;
  readonly probes?: false;
  readonly answers?: ReadonlyMap<string, string>;
}

interface Finding {
  readonly key: string;
  readonly text: string;
}

interface Probe {
  readonly run: ControlAnswerRun;
  readonly task: Task;
  readonly files: readonly AnswerFile[] | undefined;
  readonly field?: Field;
}

interface Field {
  readonly path: string;
  readonly answer: JsonValue;
}

type Strings = "emptied" | "filled";

function otherLeaf(value: JsonValue, strings: Strings): JsonValue | undefined {
  if (isBoolean(value)) return !value;
  if (isString(value) && value !== "" && strings === "emptied") return "";
  if (isString(value)) return value === "x" ? "y" : "x";
  if (!isNumber(value)) return undefined;
  if (value === 0) return 1;
  return Number.isInteger(value) ? Math.trunc(value / 2) : value / 2;
}

type Leaf = (value: JsonValue) => JsonValue | undefined;

function fieldsOf(answer: JsonValue, path: string, leaf: Leaf): Field[] {
  if (Array.isArray(answer)) {
    const each = answer.map(
      (item) => new Map(fieldsOf(item, `${path}[]`, leaf).map((field) => [field.path, field.answer])),
    );
    return [...new Set(each.flatMap((fields) => [...fields.keys()]))].map((at) => ({
      path: at,
      answer: answer.map((item, index) => each[index]?.get(at) ?? item),
    }));
  }
  if (isRecord(answer)) {
    return Object.entries(answer).flatMap(([key, value]) =>
      fieldsOf(value, `${path}.${key}`, leaf).map((field) => ({
        ...field,
        answer: { ...answer, [key]: field.answer },
      })),
    );
  }
  const other = leaf(answer);
  return other === undefined ? [] : [{ path, answer: other }];
}

type SchemaHandler = (
  held: Record<string, JsonValue | undefined>,
  smallest: (inner: JsonValue | undefined) => JsonValue,
) => JsonValue;

const NO_FILES: readonly AnswerFile[] = [];
const when = <T>(holds: boolean, one: T): T[] => (holds ? [one] : []);

const BY_TYPE = new Map<string, SchemaHandler>([
  [
    "object",
    (held, smallest) => {
      const properties = asRecord(held.properties) ?? {};
      const required = Array.isArray(held.required) ? held.required.filter(isString) : [];
      return Object.fromEntries(required.map((name) => [name, smallest(properties[name])]));
    },
  ],
  [
    "array",
    (held, smallest) =>
      Array.from({ length: isNumber(held.minItems) ? held.minItems : 0 }, () => smallest(held.items)),
  ],
  ["string", (held) => "x".repeat(isNumber(held.minLength) ? held.minLength : 0)],
  [
    "number",
    (held) =>
      isNumber(held.minimum) ? held.minimum : isNumber(held.exclusiveMinimum) ? held.exclusiveMinimum + 1 : 0,
  ],
  ["boolean", () => false],
]);

function doNothingAnswer(
  schema: JsonValue | undefined,
  root: JsonValue | undefined = schema,
  following: readonly string[] = [],
): JsonValue {
  const held = asRecord(schema);
  if (held === null) return null;
  const smallest = (inner: JsonValue | undefined) => doNothingAnswer(inner, root, following);
  if (isString(held.$ref) && held.$ref.startsWith("#")) {
    return following.includes(held.$ref)
      ? null
      : doNothingAnswer(asRecord(Pointer.Get(root, held.$ref.slice(1))), root, [...following, held.$ref]);
  }
  if (held.const !== undefined) return held.const;
  if (Array.isArray(held.enum)) return held.enum[0] ?? null;
  const choice = [held.anyOf, held.oneOf].find((options) => Array.isArray(options));
  if (Array.isArray(choice)) return smallest(choice[0]);
  const rawType = Array.isArray(held.type) ? held.type[0] : held.type;
  const handler = BY_TYPE.get(rawType === "integer" ? "number" : isString(rawType) ? rawType : "");
  return handler === undefined ? null : handler(held, smallest);
}

function flatRubricNotes(brief: Brief, verdicts: readonly Verdict[]): Finding[] {
  return (codeObjective(brief.objective)?.items ?? []).flatMap(({ id }) => {
    const seen = verdicts.flatMap((verdict) => {
      const value = scoresOf(verdict)?.[id];
      return value === undefined ? [] : [value];
    });
    if (seen.length < 2) return [];
    const span = Math.max(...seen) - Math.min(...seen);
    const binaryOnly =
      seen.length >= 4 &&
      span >= GAP_FLOOR &&
      seen.every((value) => value <= GAP_FLOOR || value >= 1 - GAP_FLOOR);
    return [
      ...when(span < GAP_FLOOR, {
        key: `flat:${id}`,
        text: `Code rubric item ${id} varied by < ${FLOOR} (near ${String(seen[0])}) across ${String(seen.length)} probes. Fix: ensure ${id} discriminates quality across controls and perturbations.`,
      }),
      ...when(binaryOnly, {
        key: `binary:${id}`,
        text: `Code rubric item ${id} returned only 0 or 1 across ${String(seen.length)} probes. Fix: use smooth partial credit on [0, 1] instead of a binary cliff.`,
      }),
    ];
  });
}

function fieldProbes(
  given: Read,
  accepted: readonly ControlAnswerRun[],
  formed: (answer: JsonValue) => boolean,
): Probe[] {
  if (hasJudge(given.brief.objective) && codeObjective(given.brief.objective) === undefined) return [];
  const props = Object.entries(asRecord(asRecord(given.contract.answerFormat)?.properties) ?? {});
  return accepted.flatMap((run) => {
    const filled = fieldsOf(run.answer, "$", (value) => otherLeaf(value, "filled"));
    const record = asRecord(run.answer);
    const absent =
      record === null
        ? []
        : props.flatMap(([key, prop]) => {
            if (Object.hasOwn(record, key)) return [];
            const alt = otherLeaf(doNothingAnswer(prop, given.contract.answerFormat), "filled");
            return alt === undefined ? [] : [{ path: `$.${key}`, answer: { ...record, [key]: alt } }];
          });
    return [
      ...fieldsOf(run.answer, "$", (value) => otherLeaf(value, "emptied")).map((field, at) =>
        formed(field.answer) ? field : filled[at],
      ),
      ...absent,
    ]
      .filter((field): field is Field => field !== undefined && formed(field.answer))
      .map((field) => ({ run, task: run.task, files: run.files, field }));
  });
}

interface Probed {
  readonly run: ControlAnswerRun;
  readonly field: Field | undefined;
  readonly verdict: Verdict;
}

async function probeReading(
  given: Read,
  runs: readonly ControlAnswerRun[],
): Promise<{ readonly faults: readonly Finding[]; readonly notes: readonly Finding[] }> {
  const { tasks, brief, width } = given;
  const rule = objectiveRuleOf(brief.objective) ?? { direction: "higher" };
  const judged = hasJudge(brief.objective);
  const accepted = runs.filter(
    ({ refusedBy, verdicts: [first] }) => refusedBy === null && first.kind === "pass",
  );
  const formed = (answer: JsonValue) => answerFormatFault(given.contract.answerFormat, answer) === null;
  const ownOf = ({ verdicts: [own] }: ControlAnswerRun) => own;
  const gain = (run: ControlAnswerRun, verdict: Verdict) =>
    verdict.kind === "pass"
      ? gainOver(rule, objectiveOf(verdict), objectiveOf(ownOf(run)))
      : Number.NEGATIVE_INFINITY;
  const within = (run: ControlAnswerRun, verdict: Verdict) => Math.abs(gain(run, verdict)) < GAP_FLOOR;
  const blind = (results: readonly Probed[]) =>
    results.length > 0 && results.every(({ run, verdict }) => within(run, verdict));
  const probe = (run: ControlAnswerRun, over: Omit<Partial<Probe>, "run"> = {}): Probe => ({
    run,
    task: run.task,
    files: run.files,
    ...over,
  });
  const probed = async (probes: readonly Probe[]): Promise<Probed[]> =>
    (
      await pooled(probes, width, async ({ run, task, files, field }) => ({
        run,
        field,
        verdict: await given.verify(task, field?.answer ?? run.answer, undefined, files),
      }))
    ).filter(({ verdict }) => verdict.kind !== "non-result");
  const others = (run: ControlAnswerRun, as: (other: Task) => Task | null): Probe[] =>
    tasks.flatMap((other) => {
      const task = other.taskId === run.taskId ? null : as(other);
      return task === null ? [] : [probe(run, { task })];
    });
  const hiddenOf = (task: Task) => capturedJsonStringify(task.hidden ?? null);
  const filed = accepted.filter(({ files }) => files !== undefined && files.length > 0);

  const [swaps, hidden, stripped, changed] = await Promise.all([
    probed(accepted.flatMap((run) => others(run, (other) => other))),
    probed(
      tasks.every(({ hidden: one }) => one !== null)
        ? accepted.flatMap((run) =>
            others(run, (other) =>
              hiddenOf(other) === hiddenOf(run.task) ? null : { ...run.task, hidden: other.hidden },
            ),
          )
        : [],
    ),
    probed(filed.map((run) => probe(run, { files: NO_FILES }))),
    probed(fieldProbes(given, accepted, formed)),
  ]);

  const unread = [...Map.groupBy(changed, ({ field }) => field?.path ?? "")].flatMap(([path, results]) =>
    results.every(({ run, verdict }) => spelled(verdict) === spelled(ownOf(run))) ? [path] : [],
  );
  const byRun = Map.groupBy(swaps, ({ run }) => run);
  const verdicts = [swaps, hidden, stripped, changed].flat().map(({ verdict }) => verdict);
  const hiddenBlind = blind(hidden);
  const maybe = judged ? " (judged criteria may still read them)" : "";
  return {
    faults: [
      ...accepted.flatMap((run) => {
        const own = byRun.get(run) ?? [];
        return when(own.length > 0 && own.every(({ verdict }) => verdict.kind === "pass"), {
          key: `unbound:${run.taskId}`,
          text: `Accept control for ${run.taskId} passed every other example task. Fix: bind checks to publicTask/hidden so another task's answer fails.`,
        });
      }),
      ...when(!judged && hiddenBlind, {
        key: "hidden",
        text: `Swapping hidden values across examples left every accept control passing within ${FLOOR} of its objective. Fix: read request.hidden in checks or code objective, or set hidden: null if unused.`,
      }),
      ...when(blind(stripped), {
        key: "files",
        text: `Removing all deliverable files left every accept control passing within ${FLOOR} of its objective. Fix: verify required request.files in checks/objective, or drop deliverable files from the contract.`,
      }),
    ],
    notes: [
      ...(verdicts.some(({ kind }) => kind === "pass")
        ? flatRubricNotes(brief, [...accepted.map(({ verdicts: [first] }) => first), ...verdicts])
        : accepted.length === 0
          ? []
          : (codeObjective(brief.objective)?.items ?? []).map(({ id }) => ({
              key: `unprobed:${id}`,
              text: `No perturbation probe passed validity to test whether code rubric item ${id} varies across valid answers. Probe realistic within-tolerance variations before freezing.`,
            }))),
      ...when(judged && hiddenBlind, {
        key: "hidden",
        text: "Swapping hidden values did not move offline checks or code objective; verify hidden values are actually used by judged criteria.",
      }),
      ...unread.map((path) => ({
        key: `fields:${path}`,
        text: `Changing ${path} (halved/emptied/flipped) left verdict and scores identical on every accept control that carries it${maybe}. Fix: read this field in checks/objective or drop it from answer_format.`,
      })),
    ],
  };
}

export function doNothingFaults(idle: readonly Idle[]): string[] {
  return idle.flatMap(({ taskId, verdict }) =>
    when(
      verdict.kind !== "fail",
      `Minimal schema-valid answer was not rejected on ${taskId} (${spelled(verdict)}). Fix: tighten checks so a trivial/empty answer fails every task.`,
    ),
  );
}

function controlFault({ taskId, refusedBy, verdicts: [first, second] }: ControlAnswerRun): string | null {
  const named = refusedBy === null ? `Accept control for ${taskId}` : `Reject control for ${taskId}`;
  if (spelled(first) !== spelled(second)) {
    return `${named} returned ${spelled(first)} then ${spelled(second)} on identical input. Fix: remove non-determinism from the check program.`;
  }
  if (refusedBy === null) {
    return first.kind === "pass"
      ? null
      : `${named} failed (${spelled(first)}). Fix: repair the accept control or over-strict check.`;
  }
  return first.kind === "fail" && first.blocking.includes(refusedBy)
    ? null
    : `${named} was not refused by ${refusedBy} (${spelled(first)}). Fix: make ${refusedBy} catch this violation or fix the reject control.`;
}

function acceptance(
  brief: Brief,
  byId: ReadonlyMap<string, Task>,
  runs: readonly ControlAnswerRun[],
  found: (toolId: string) => ToolAvailability,
): { readonly checks: readonly CheckReading[]; readonly faults: readonly string[] } {
  const graded = runs.map(({ task, verdicts: [verdict] }) => ({ task, verdict }));
  const toolInfo = (tools: readonly string[]) => ({
    instrument: tools.filter((tool) => found(tool) === true || found(tool) === "pack").join(", ") || AUTHOR,
    missing: tools.filter((tool) => found(tool) === false),
  });
  const applicable = new Map(
    [...byId.values()].map((task) => [
      task.taskId,
      new Set(applicableTruthChecks(brief, task).map(({ id }) => id)),
    ]),
  );
  const checks: CheckReading[] = [
    ...brief.truthChecks.map(({ id, execution }) => {
      const seen = graded.filter(
        ({ task, verdict }) => decides(verdict) && applicable.get(task.taskId)?.has(id) === true,
      );
      const refused = seen.filter(({ verdict }) => verdict.kind === "fail" && verdict.blocking.includes(id));
      const naming = runs.filter((run) => run.refusedBy === id);
      return {
        id,
        ...toolInfo(requiredToolsOf(execution)),
        passed: seen.length - refused.length,
        refused: refused.length,
        named: naming.length,
        caught: naming.filter(({ verdicts: [first] }) => first.kind === "fail" && first.blocking.includes(id))
          .length,
      };
    }),
    ...(codeObjective(brief.objective) === undefined
      ? []
      : [
          {
            id: OBJECTIVE.id,
            ...toolInfo(brief.objectiveTools ?? []),
            passed: graded.filter(({ verdict }) => objectiveOf(verdict) !== null).length,
            refused: 0,
            named: 0,
            caught: 0,
          },
        ]),
  ];
  const unrun = new Map<string, string>();
  for (const { verdict } of graded) {
    const fault = faultyOf(verdict);
    if (fault !== null && !unrun.has(fault.check)) unrun.set(fault.check, fault.reason);
  }
  const faults = [
    ...runs.flatMap((run) => controlFault(run) ?? []),
    ...checks.flatMap(({ id, missing, passed, refused, caught }) => {
      const missingFaults = missing.map(
        (tool) => `${id} names ${tool}, which is not on the verifier's tool path`,
      );
      const err = unrun.get(id);
      if (err !== undefined) {
        return [
          ...missingFaults,
          id === OBJECTIVE.id
            ? `${id} could not be measured on a valid answer: ${err}`
            : `${id} could not run on an answer, so what it refuses and passes is not read: ${err}`,
        ];
      }
      const detail =
        id === OBJECTIVE.id
          ? when(passed === 0, `${id} has measured nothing in this reading`)
          : [
              ...when(refused === 0, `${id} has refused nothing in this reading`),
              ...when(passed === 0, `${id} has let nothing pass in this reading`),
              ...when(refused > 0 && caught === 0, `${id} has refused no reject control that names it`),
            ];
      return [...missingFaults, ...detail];
    }),
  ];
  const judged = (brief.objective?.items ?? []).flatMap(({ id, kind }) =>
    kind === "judge"
      ? [{ id, instrument: JUDGE, missing: [], passed: 0, refused: 0, named: 0, caught: 0 }]
      : [],
  );
  return { checks: [...checks, ...judged], faults };
}

export async function readChecker(given: Read) {
  const { verify, brief, tasks, width } = given;
  const byId = new Map(tasks.map((task) => [task.taskId, task]));
  const runs: ControlAnswerRun[] = await pooled(given.controls, width, async (control) => {
    const task = byId.get(control.taskId);
    if (task === undefined) {
      throw new Error(`a control names ${control.taskId}, which the pack holds no task for`);
    }
    const first = await decided(verify, task, control.answer, control.files);
    return {
      ...control,
      task,
      verdicts: [first, await decided(verify, task, control.answer, control.files)],
    };
  });
  const idle = doNothingAnswer(given.contract.answerFormat);
  const unformed = answerFormatFault(given.contract.answerFormat, idle);
  const rejected: Idle[] =
    unformed === null
      ? await pooled(tasks, width, async (task) => ({
          taskId: task.taskId,
          verdict: await decided(verify, task, idle),
        }))
      : [];
  const { checks, faults } = acceptance(brief, byId, runs, given.found);
  const probed = given.probes === false ? { faults: [], notes: [] } : await probeReading(given, runs);
  const tagged = ({ key, text }: Finding) => `[${key}] ${text}`;
  const misanswered = probed.faults.flatMap(({ key }) => (given.answers?.has(key) === true ? [key] : []));
  const answered = probed.notes.flatMap(({ key, text }) => {
    const why = given.answers?.get(key);
    return why === undefined ? [] : [{ finding: key, text, why }];
  });
  return {
    runs,
    checks,
    faults: [
      ...faults,
      ...(unformed === null ? doNothingFaults(rejected) : []),
      ...probed.faults.map(tagged),
    ],
    notes: [
      ...when(
        unformed !== null,
        `the do-nothing answer ${capturedJsonStringify(idle)} does not follow the answer format (${String(unformed)}), so the format refuses it before any check reads it: the host builds it from the schema's types, required properties, minimums, least lengths and counts, first enumerated or constant values, first choices and local references, and reads no other keyword`,
      ),
      ...probed.notes.filter(({ key }) => given.answers?.has(key) !== true).map(tagged),
      ...when(
        misanswered.length > 0,
        `[answers] these answers name a fault, which is mended rather than answered: ${misanswered.join(", ")}`,
      ),
    ],
    answered,
    idle,
    unformed,
    rejected,
  };
}

export function authoredFaults(checks: readonly CheckReading[], admitted: ReadonlySet<string>): string[] {
  return checks.flatMap(({ id, instrument }) => [
    ...when(
      instrument === AUTHOR && !admitted.has(id),
      `${id} is decided by its author's own computation and no installed instrument: it stands on the operator's word alone (--admit ${id})`,
    ),
    ...when(
      instrument === JUDGE && !admitted.has(id),
      `${id} is scored by a judging model and not by code: a campaign scores it only on the operator's word (--admit-judge)`,
    ),
  ]);
}

export function unadmitted(
  events: readonly LogEvent[],
  admitted?: readonly unknown[],
  scope: "author" | "judge" = "author",
): string[] {
  const reading = eventsOf(events, "checker.read").at(-1)?.event.data;
  const kept = new Set(admitted ?? (Array.isArray(reading?.admitted) ? reading.admitted : []));
  const want = scope === "judge" ? JUDGE : AUTHOR;
  return (Array.isArray(reading?.rows) ? reading.rows : []).flatMap((row) => {
    const { id, instrument } = asRecord(row) ?? {};
    return isString(id) && instrument === want && !kept.has(id) ? [id] : [];
  });
}

export function frozenChecker(events: readonly LogEvent[]): Checker | null {
  const data = eventsOf(events, "contract.frozen").at(-1)?.event.data;
  return isString(data?.contract) && isString(data.checks)
    ? { contract: data.contract, checks: data.checks }
    : null;
}

export function departure(events: readonly LogEvent[], own: Checker): string | null {
  const frozen = frozenChecker(events);
  if (frozen === null) return null;
  const moved = [
    ...when(frozen.contract !== own.contract, "contract"),
    ...when(frozen.checks !== own.checks, "check program"),
  ];
  return moved.length === 0
    ? null
    : `the log froze another ${moved.join(" and ")}; a changed checker takes a campaign of its own`;
}
