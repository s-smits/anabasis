import { Pointer } from "typebox/value";
import { asRecord, isNumber, isString, type JsonValue } from "../meta/json-shape.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { pooled } from "../meta/pool.ts";
import type { AnswerFile } from "./answer-files.ts";
import { deliverableAnomalies } from "./extract.ts";
import { gainOver, GAP_FLOOR, objectiveRuleOf } from "./compare.ts";
import { answerFormatFault, codeObjective, type Contract, hasJudge } from "./contract.ts";
import { eventsOf, type LogEvent } from "./log.ts";
import {
  applicableTruthChecks,
  type Brief,
  decided,
  decides,
  faultyOf,
  formatFailureDetails,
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
export const DRAFT_TOOL = "draft:";
export const HOST_TOOL = "host:";
export const JUDGE = "judge";
export const isAuthoredInstrument = (instrument: string): boolean =>
  instrument === AUTHOR || instrument.startsWith(DRAFT_TOOL) || instrument.startsWith(HOST_TOOL);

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

export type ToolAvailability = boolean | "pack" | "draft" | "host";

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
}

interface Finding {
  readonly key: string;
  readonly text: string;
}

interface Probe {
  readonly run: ControlAnswerRun;
  readonly task: Task;
  readonly answer?: JsonValue;
  readonly files: readonly AnswerFile[] | undefined;
}

const JITTER_FACTOR = 1.05;

function jitterNumbers(value: JsonValue): JsonValue {
  if (isNumber(value)) {
    if (Number.isInteger(value)) return Math.abs(value) >= 20 ? Math.round(value * JITTER_FACTOR) : value;
    return value === 0 ? JITTER_FACTOR - 1 : value * JITTER_FACTOR;
  }
  if (Array.isArray(value)) return value.map(jitterNumbers);
  const record = asRecord(value);
  if (record === null) return value;
  return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, jitterNumbers(item)]));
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

interface Probed {
  readonly run: ControlAnswerRun;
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
  const ownOf = ({ verdicts: [own] }: ControlAnswerRun) => own;
  const gain = (run: ControlAnswerRun, verdict: Verdict) =>
    verdict.kind === "pass"
      ? gainOver(rule, objectiveOf(verdict), objectiveOf(ownOf(run)))
      : Number.NEGATIVE_INFINITY;
  const blind = (results: readonly Probed[]) =>
    results.length > 0 && results.every(({ run, verdict }) => Math.abs(gain(run, verdict)) < GAP_FLOOR);
  const probe = (run: ControlAnswerRun, over: Omit<Partial<Probe>, "run"> = {}): Probe => ({
    run,
    task: run.task,
    files: run.files,
    ...over,
  });
  const probed = async (probes: readonly Probe[]): Promise<Probed[]> =>
    (
      await pooled(probes, width, async ({ run, task, answer, files }) => ({
        run,
        verdict: await given.verify(task, answer === undefined ? run.answer : answer, undefined, files),
      }))
    ).filter(({ verdict }) => verdict.kind !== "non-result");
  const others = (run: ControlAnswerRun, as: (other: Task) => Task | null): Probe[] =>
    tasks.flatMap((other) => {
      const task = other.taskId === run.taskId ? null : as(other);
      return task === null ? [] : [probe(run, { task })];
    });
  const hiddenOf = (task: Task) => capturedJsonStringify(task.hidden ?? null);
  const filed = accepted.filter(({ files }) => files !== undefined && files.length > 0);
  const jitterProbes =
    (codeObjective(brief.objective)?.items ?? []).length === 0
      ? []
      : accepted.flatMap((run) => {
          const answer = jitterNumbers(run.answer);
          if (
            capturedJsonStringify(answer) === capturedJsonStringify(run.answer) ||
            answerFormatFault(given.contract.answerFormat, answer) !== null
          ) {
            return [];
          }
          return [probe(run, { answer })];
        });

  const [swaps, hidden, stripped, jitter] = await Promise.all([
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
    probed(jitterProbes),
  ]);

  const byRun = Map.groupBy(swaps, ({ run }) => run);
  const verdicts = [swaps, hidden, stripped, jitter].flat().map(({ verdict }) => verdict);
  const faultyFindings = (groups: readonly (readonly [string, readonly Probed[]])[]): Finding[] =>
    groups.flatMap(([kind, group]) => {
      const seen = new Set<string>();
      return group.flatMap(({ verdict }) => {
        if (verdict.kind !== "faulty") return [];
        const key = `probe-faulty:${kind}:${verdict.check}`;
        if (seen.has(key)) return [];
        seen.add(key);
        return [
          {
            key,
            text: `Check ${verdict.check} faulted during ${kind} probe (${verdict.reason}). Fix: guard missing fields/files instead of throwing.`,
          },
        ];
      });
    });
  const probeFaults = faultyFindings([
    ["task-swap", swaps],
    ["stripped-files", stripped],
  ]);
  const hiddenFaultNotes = faultyFindings([["hidden-swap", hidden]]);
  const hiddenBlind = blind(hidden);
  return {
    faults: [
      ...probeFaults,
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
      ...hiddenFaultNotes,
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
      : `${named} failed (${spelled(first)}${formatFailureDetails(first)}). Fix: repair the accept control or over-strict check.`;
  }
  return first.kind === "fail" && first.blocking.includes(refusedBy)
    ? null
    : `${named} was not refused by ${refusedBy} (${spelled(first)}${formatFailureDetails(first)}). Fix: make ${refusedBy} catch this violation or fix the reject control.`;
}

function acceptance(
  brief: Brief,
  byId: ReadonlyMap<string, Task>,
  runs: readonly ControlAnswerRun[],
  found: (toolId: string) => ToolAvailability,
): { readonly checks: readonly CheckReading[]; readonly faults: readonly string[] } {
  const graded = runs.map(({ task, verdicts: [verdict] }) => ({ task, verdict }));
  const toolInfo = (tools: readonly string[]) => {
    const pack = tools.filter((tool) => found(tool) === true || found(tool) === "pack");
    const staged = tools.filter((tool) => found(tool) === "draft");
    const host = tools.filter((tool) => found(tool) === "host");
    return {
      instrument:
        pack.join(", ") ||
        staged.map((tool) => `${DRAFT_TOOL}${tool}`).join(", ") ||
        host.map((tool) => `${HOST_TOOL}${tool}`).join(", ") ||
        AUTHOR,
      missing: tools.filter((tool) => found(tool) === false),
    };
  };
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

function deliverableControlNotes(runs: readonly ControlAnswerRun[]): Finding[] {
  return runs.flatMap(({ taskId, refusedBy, files = [] }) => {
    if (refusedBy !== null) return [];
    return files.flatMap((file) => {
      const issues = deliverableAnomalies(file);
      return issues.length === 0
        ? []
        : [
            {
              key: `deliverable:${taskId}:${file.path}`,
              text: `Accept control deliverable ${file.path} for ${taskId} has ${issues.join(", ")}. Verify deliverable integrity and checks before freezing.`,
            },
          ];
    });
  });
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
      ...probed.notes.map(tagged),
      ...deliverableControlNotes(runs).map(tagged),
    ],
    idle,
    unformed,
    rejected,
  };
}

export function authoredFaults(checks: readonly CheckReading[], admitted: ReadonlySet<string>): string[] {
  return checks.flatMap(({ id, instrument }) => [
    ...when(
      isAuthoredInstrument(instrument) && !admitted.has(id),
      instrument === AUTHOR
        ? `${id} is decided by its author's own computation and no installed instrument: it stands on the operator's word alone (--admit ${id})`
        : instrument.startsWith(HOST_TOOL)
          ? `${id} runs host tool ${instrument.slice(HOST_TOOL.length)} rather than a pack-pinned instrument: it stands on the operator's word alone (--admit ${id})`
          : `${id} runs Examiner-staged ${instrument.slice(DRAFT_TOOL.length)} rather than a pack-pinned instrument: it stands on the operator's word alone (--admit ${id})`,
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
  const matches = scope === "judge" ? (value: string) => value === JUDGE : isAuthoredInstrument;
  return (Array.isArray(reading?.rows) ? reading.rows : []).flatMap((row) => {
    const { id, instrument } = asRecord(row) ?? {};
    return isString(id) && isString(instrument) && matches(instrument) && !kept.has(id) ? [id] : [];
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
