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

const SHIFT = 0.25;
const WIDE = 1e6;
const GARBAGE = "not a file";
const BOUNDS = [
  ["lo", "hi"],
  ["low", "high"],
  ["lower", "upper"],
] as const;

const shifted =
  (sign: 1 | -1): Leaf =>
  (value) => {
    if (!isNumber(value) || value === 0) return undefined;
    const moved = Number.isInteger(value)
      ? Math.round(value * (1 + sign * SHIFT))
      : value * (1 + sign * SHIFT);
    return moved === value ? undefined : moved;
  };

function partnerOf(key: string, keys: readonly string[]): string | undefined {
  const lower = key.toLowerCase();
  const bound = BOUNDS.find(([lo]) => lower.endsWith(lo));
  const wanted = bound && `${lower.slice(0, lower.length - bound[0].length)}${bound[1]}`;
  return wanted === undefined ? undefined : keys.find((other) => other.toLowerCase() === wanted);
}

type Span = (lo: number, hi: number) => [number, number];

const COLLAPSED: readonly Span[] = [(lo, hi) => [(lo + hi) / 2, (lo + hi) / 2]];
const WIDENED: readonly Span[] = [
  (lo, hi) => [(lo + hi) / 2 - WIDE, (lo + hi) / 2 + WIDE],
  (lo, hi) => [lo - 2 * (hi - lo), hi + 2 * (hi - lo)],
  (lo, hi) => [lo - (hi - lo) / 2, hi + (hi - lo) / 2],
  (lo, hi) => [lo, hi + (hi - lo)],
  (lo, hi) => [lo - (hi - lo), hi],
  (lo, hi) => [Math.min(lo, 0), Math.max(hi, 1)],
];

function garbled({ path, text }: AnswerFile): AnswerFile {
  if (text === undefined) return { path, base64: btoa(GARBAGE) };
  const header = `${text.split("\n")[0] ?? ""}\n`;
  const kept = /\.csv$/iu.test(path) && text.trimEnd().includes("\n") ? header : GARBAGE;
  return { path, base64: Buffer.from(kept).toString("base64"), text: kept };
}

function hedgedAll(
  answer: JsonValue,
  spanOf: (at: number) => Span | undefined,
): { readonly hedged: JsonValue; readonly intervals: number } {
  let seen = 0;
  const span: Span = (lo, hi) => {
    seen += 1;
    return spanOf(seen - 1)?.(lo, hi) ?? [lo, hi];
  };
  const walk = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(walk);
    if (!isRecord(value)) return value;
    const out: Record<string, JsonValue> = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, walk(item)]),
    );
    for (const [key, item] of Object.entries(value)) {
      const partner = partnerOf(key, Object.keys(value));
      const hi = partner === undefined ? undefined : value[partner];
      if (partner !== undefined && isNumber(item) && isNumber(hi) && item <= hi) {
        [out[key], out[partner]] = span(item, hi);
      } else if (/(^|[_-])ci$|interval/iu.test(key) && Array.isArray(item) && item.length === 2) {
        const [lo, high] = item;
        if (isNumber(lo) && isNumber(high) && lo <= high) out[key] = span(lo, high);
      }
    }
    return out;
  };
  const hedged = walk(answer);
  return { hedged, intervals: seen };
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
        text: `rubric item ${id} stayed within ${String(GAP_FLOOR * 100)}% (near ${String(seen[0])}) across all ${String(seen.length)} passing control and sensitivity probes`,
      }),
      ...when(binaryOnly, {
        key: `binary:${id}`,
        text: `rubric item ${id} produced only 0 or 1 across ${String(seen.length)} passing controls and field perturbations; consider partial credit if intermediate quality matters`,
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
  const coded = codeObjective(brief.objective) !== undefined;
  const accepted = runs.filter(
    ({ refusedBy, verdicts: [first] }) => refusedBy === null && first.kind === "pass",
  );
  const formed = (answer: JsonValue) => answerFormatFault(given.contract.answerFormat, answer) === null;
  const gain = (run: ControlAnswerRun, verdict: Verdict) =>
    verdict.kind === "pass" ? gainOver(rule, objectiveOf(verdict), objectiveOf(run.verdicts[0])) : null;
  const within = (run: ControlAnswerRun, verdict: Verdict) =>
    Math.abs(gain(run, verdict) ?? GAP_FLOOR) < GAP_FLOOR;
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
  const hedged = (spans: readonly Span[]) =>
    (coded ? accepted : []).flatMap((run) => {
      const own = capturedJsonStringify(run.answer);
      const moves = (answer: JsonValue) => capturedJsonStringify(answer) !== own && formed(answer);
      const chosen = Array.from({ length: hedgedAll(run.answer, () => undefined).intervals }, (_, k) =>
        spans.find((span) => moves(hedgedAll(run.answer, (at) => (at === k ? span : undefined)).hedged)),
      );
      const answer = hedgedAll(run.answer, (at) => chosen[at]).hedged;
      return moves(answer) ? [probe(run, { field: { path: "$", answer } })] : [];
    });

  const [swaps, hidden, stripped, corrupted, collapsed, widened, changed] = await Promise.all([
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
    probed(filed.map((run) => probe(run, { files: run.files?.map(garbled) }))),
    probed(hedged(COLLAPSED)),
    probed(hedged(WIDENED)),
    probed(fieldProbes(given, accepted, formed)),
  ]);

  const shiftedBy = async (run: ControlAnswerRun, path: string, sign: 1 | -1) => {
    const field = fieldsOf(run.answer, "$", shifted(sign)).find((one) => one.path === path);
    return field !== undefined && formed(field.answer)
      ? (await probed([probe(run, { field })]))[0]?.verdict
      : undefined;
  };
  const moved = changed.flatMap(({ run, field, verdict }) =>
    coded && field !== undefined && !within(run, verdict) ? [{ run, path: field.path }] : [],
  );
  const shifts = await pooled(moved, width, async ({ run, path }) => {
    const raised = await shiftedBy(run, path, 1);
    const worse = raised !== undefined && (gain(run, raised) ?? -1) <= -GAP_FLOOR;
    const lowered = worse ? undefined : await shiftedBy(run, path, -1);
    return { run, path, seen: [raised, lowered].filter((one) => one !== undefined) };
  });
  const tolerated = new Map<string, boolean>();
  const rewarded = new Set<string>();
  for (const { run, path, seen } of shifts) {
    if (seen.length === 0) continue;
    tolerated.set(path, (tolerated.get(path) ?? true) && seen.every((one) => within(run, one)));
    if (seen.length === 2 && seen.every((one) => (gain(run, one) ?? -1) >= GAP_FLOOR)) rewarded.add(path);
  }

  const plateau = [...tolerated].flatMap(([path, all]) => (all ? [path] : []));
  const unread = [...Map.groupBy(changed, ({ field }) => field?.path ?? "")].flatMap(([path, results]) =>
    results.every(({ run, verdict }) => spelled(verdict) === spelled(run.verdicts[0])) ? [path] : [],
  );
  const byRun = Map.groupBy(swaps, ({ run }) => run);
  const verdicts = [
    ...[swaps, hidden, stripped, corrupted, collapsed, widened, changed].flat().map(({ verdict }) => verdict),
    ...shifts.flatMap(({ seen }) => seen),
  ];
  const hiddenBlind = blind(hidden);
  const maybe = judged ? " (judged criteria may still read them)" : "";
  const hedgeNote = (results: readonly Probed[], key: string, how: string) => {
    const kept = results.filter(({ run, verdict }) => (gain(run, verdict) ?? -1) > -GAP_FLOOR).length;
    return when(kept > 0, {
      key,
      text: `with every interval ${how}, ${String(kept)} of ${String(results.length)} accept controls carrying intervals kept their pass and an objective no further than the comparison's floor below their own, so no check or objective reads how wide an interval is`,
    });
  };
  return {
    faults: [
      ...accepted.flatMap((run) => {
        const own = byRun.get(run) ?? [];
        return when(own.length > 0 && own.every(({ verdict }) => verdict.kind === "pass"), {
          key: `unbound:${run.taskId}`,
          text: `the accept control of ${run.taskId} passed every other example: its checks do not bind to the task`,
        });
      }),
      ...when(!judged && hiddenBlind, {
        key: "hidden",
        text: "hidden values had no effect on any accept control: with another example's hidden values in place of its own, every accept control passed and measured within the comparison's floor of its own measure, so no check or objective is decided by them",
      }),
      ...when(blind(stripped), {
        key: "files",
        text: "deliverable files had no effect on any accept control: with all deliverables removed, every accept control passed and measured within the comparison's floor of its own measure, so no check or objective reads them",
      }),
    ],
    notes: [
      ...(verdicts.some(({ kind }) => kind === "pass")
        ? flatRubricNotes(brief, [...accepted.map(({ verdicts: [first] }) => first), ...verdicts])
        : []),
      ...when(judged && hiddenBlind, {
        key: "hidden",
        text: "hidden values had no effect on any accept control's offline checks or code objective: with another example's hidden values in place of its own, every accept control passed and measured within the comparison's floor of its own measure; confirm whether hidden values feed only judged criteria",
      }),
      ...unread.map((path) => ({
        key: `fields:${path}`,
        text: `answer field ${path} had no effect on any accept control that carries it: with each changed on its own once (a number halved or set to 1 from 0, a string emptied, or set to one letter where empty or where the format needs text, a boolean flipped), in every element of a list, every such control kept its verdict, objective and scores; a check reading only a bound the change stays within looks the same${maybe}`,
      })),
      ...plateau.map((path) => ({
        key: `plateau:${path}`,
        text: `the objective forgives a 25% error in ${path}: on every accept control where halving the field moved its verdict or objective, raising or lowering it by a quarter, each where the format allows, kept its pass and its objective within the comparison's floor`,
      })),
      ...[...rewarded].map((path) => ({
        key: `rewarded:${path}`,
        text: `the objective rewards moving ${path} away from an accept control: raising it by a quarter and lowering it by a quarter both scored better than the control by at least the comparison's floor`,
      })),
      ...hedgeNote(collapsed, "collapsed", "collapsed to its midpoint"),
      ...hedgeNote(
        widened,
        "widened",
        "widened as far as the answer format admits (by a million, or twice or half its width, either side, else by its width on one side, else to cover 0 to 1)",
      ),
      ...when(!blind(stripped) && blind(corrupted), {
        key: "contents",
        text: `deliverable contents had no effect on any accept control: with every table cut to its header row and every other deliverable replaced by ten bytes of text, every accept control passed and measured within the comparison's floor of its own measure, so its checks read only that the files exist${maybe}`,
      }),
    ],
  };
}

export function doNothingFaults(idle: readonly Idle[]): string[] {
  return idle.flatMap(({ taskId, verdict }) =>
    when(verdict.kind !== "fail", `the do-nothing answer was not rejected on ${taskId}: ${spelled(verdict)}`),
  );
}

function controlFault({ taskId, refusedBy, verdicts: [first, second] }: ControlAnswerRun): string | null {
  const named = refusedBy === null ? `the accept control of ${taskId}` : `a reject control of ${taskId}`;
  if (spelled(first) !== spelled(second)) {
    return `${named} got two verdicts from one answer: ${spelled(first)}, then ${spelled(second)}`;
  }
  if (refusedBy === null) return first.kind === "pass" ? null : `${named} did not pass: ${spelled(first)}`;
  return first.kind === "fail" && first.blocking.includes(refusedBy)
    ? null
    : `${named} names ${refusedBy}, which did not refuse it: ${spelled(first)}`;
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
  const unmatched = [...(given.answers?.keys() ?? [])].filter(
    (key) => !probed.notes.some((note) => note.key === key),
  );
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
        unmatched.length > 0,
        `[answers] these answers name no note this draft raises, and a fault is mended rather than answered: ${unmatched.join(", ")}`,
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
