import { CHECK_BRIEF, EVALUATOR_FILE, EVALUATOR_PY_FILE } from "../meta/bundle-layout.ts";
import { sha256 } from "../meta/digest.ts";
import { existsSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import {
  asRecord,
  asString,
  isString,
  type JsonObject,
  type JsonValue,
  memoByArray,
  textOf,
} from "../meta/json-shape.ts";
import { join } from "../meta/path.ts";
import { errorMessage } from "../meta/process.ts";
import { hashJsonValue } from "../meta/stable-json.ts";
import { DELIVERABLES, fileRowBytes, isReservedWorkspacePath, TASK_FILES } from "./answer-files.ts";
import type { Contract } from "./contract.ts";
import type { EventKind, LogEvent } from "./log.ts";
import {
  applicableTruthChecks,
  checkEvaluationRequest,
  checkProgramFiles,
  checkProgramVersion,
  readBrief,
  type Task,
} from "./verify.ts";

export interface TaskPackage extends Task {
  readonly ruleIds: readonly string[];
  readonly checks: string;
}

export const exampleId = (index: number): string => `ex-${String(index + 1).padStart(3, "0")}`;

interface Passed {
  readonly outcome: "passed";
}
interface Refused {
  readonly outcome: "refused";
  readonly reason: string;
}

interface Folded {
  state: TaskState;
  admitted: boolean;
}

interface TaskSets {
  readonly states: Map<string, TaskState>;
  readonly held: readonly string[];
  readonly released: readonly string[];
}

export const INLINE_INPUT_BYTES = 64 * 1024;

const LADDER = "ladder";
const TASK_STATES = ["held", "refused", "released", "disputed"] as const;

type TaskState = (typeof TASK_STATES)[number];

const NEXT: Readonly<Record<TaskState, readonly TaskState[]>> = {
  held: ["refused", "released", "disputed"],
  released: ["disputed"],
  refused: [],
  disputed: [],
};

const ONCE_HELD: ReadonlySet<string> = new Set([
  "held",
  "too-hard",
  "admitted",
  "too-easy",
  "wall-bound",
  LADDER,
]);

const ADMISSION_RECORD = 1;
interface TaskEvent {
  readonly index: number;
  readonly event: LogEvent;
}

export function releasedVersions(data: JsonObject): readonly string[] {
  if (data.state !== "released") return [];
  return stateVersions(data);
}

function stateVersions(data: JsonObject): readonly string[] {
  if (isString(data.version)) return [data.version];
  if (!Array.isArray(data.versions) || data.versions.length === 0 || !data.versions.every(isString))
    throw new Error("A task state change needs task versions");
  return data.versions;
}

const taskEventsOf = memoByArray((events: readonly LogEvent[]): readonly TaskEvent[] => {
  const list: TaskEvent[] = [];
  for (const [index, event] of events.entries()) {
    if (event.kind === "task.state" && event.data.versions !== undefined) {
      for (const version of stateVersions(event.data)) {
        list.push({ index, event: { ...event, data: { ...event.data, version } } });
      }
    } else if (foldsEvent(event.kind)) list.push({ index, event });
  }
  return list;
});

export function seededPath(path: string, filesDir = ""): string {
  if (filesDir !== "") return `${filesDir}/${path}`;
  return isReservedWorkspacePath(path) ? `${TASK_FILES}/${path}` : path;
}

function scanPublicFiles(publicInput: JsonValue): {
  readonly files: Map<string, Buffer>;
  readonly byIndex: Map<number, Buffer>;
  readonly fault: string | null;
} {
  const files = new Map<string, Buffer>();
  const byIndex = new Map<number, Buffer>();
  const raw = asRecord(publicInput)?.files;
  if (raw === undefined) return { files, byIndex, fault: null };
  if (!Array.isArray(raw)) {
    return {
      files,
      byIndex,
      fault: "publicInput.files must be an array of { path, text | base64 | entries } file entries",
    };
  }
  let fault: string | null = null;
  let total = 0;
  for (const [index, each] of raw.entries()) {
    const row = asRecord(each);
    const path = asString(row?.path);
    if (path === null || row === null) {
      fault ??= "publicInput.files entry (unnamed) has an invalid path or unreadable content";
      continue;
    }
    if (path.startsWith(`${TASK_FILES}/`))
      fault ??= `file ${path} repeats ${TASK_FILES}/, the folder every task file is already written under`;
    if (isReservedWorkspacePath(path)) fault ??= `file ${path} collides with a reserved workspace host path`;
    if (!("text" in row || "base64" in row || "entries" in row)) {
      fault ??= `publicInput.files entry "${path}" must carry text, base64, or entries`;
      continue;
    }
    const bytes = fileRowBytes(row);
    if (bytes === null) {
      fault ??= `publicInput.files entry "${path}" has an invalid path or unreadable content`;
      continue;
    }
    if ([...files.keys()].some((o) => o === path || o.startsWith(`${path}/`) || path.startsWith(`${o}/`))) {
      fault ??= `publicInput.files path "${path}" duplicates or overlaps another file path`;
      continue;
    }
    if (total + bytes.length > DELIVERABLES.bytes) {
      fault ??= `publicInput.files exceeds the ${String(DELIVERABLES.bytes)}-byte total limit`;
      continue;
    }
    files.set(path, bytes);
    byIndex.set(index, bytes);
    total += bytes.length;
  }
  return { files, byIndex, fault };
}

export const taskFiles = (publicInput: JsonValue): Map<string, Buffer> => scanPublicFiles(publicInput).files;

export function publicInputIdentity(input: JsonValue): string {
  const rec = asRecord(input);
  const { files } = scanPublicFiles(input);
  return rec === null || files.size === 0
    ? hashJsonValue(input)
    : hashJsonValue({
        ...rec,
        files: Object.fromEntries([...files].map(([path, bytes]) => [path, sha256(bytes)])),
      });
}

function openedFrom(publicInput: JsonValue, byIndex: ReadonlyMap<number, Buffer>, filesDir = ""): JsonValue {
  const record = asRecord(publicInput);
  if (record === null || !Array.isArray(record.files) || byIndex.size === 0) return publicInput;
  const files = record.files.map((row, index) => {
    const held = asRecord(row);
    const bytes = byIndex.get(index);
    if (held === null || bytes === undefined || !isString(held.path)) return row;
    const { text: _t, base64: _b, entries: _e, ...rest } = held;
    return { ...rest, path: held.path, file: seededPath(held.path, filesDir), bytes: bytes.length };
  });
  return { ...record, files };
}

export const opened = (publicInput: JsonValue, filesDir = ""): JsonValue =>
  openedFrom(publicInput, scanPublicFiles(publicInput).byIndex, filesDir);

export function packageGate(contract: Contract, task: TaskPackage): Passed | Refused {
  const reason = packageFault(contract, task);
  return reason === null ? { outcome: "passed" } : { outcome: "refused", reason };
}

function unresolvedFromFile(root: JsonValue): string | null {
  const stack: JsonValue[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (const item of node) stack.push(item);
      continue;
    }
    const rec = asRecord(node);
    if (rec === null) continue;
    const keys = Object.keys(rec);
    if (keys.length === 1 && keys[0] === "from_file" && isString(rec.from_file)) {
      return `unresolved from_file reference "${rec.from_file}"`;
    }
    for (const value of Object.values(rec)) stack.push(value);
  }
  return null;
}

function packageFault(contract: Contract, task: TaskPackage): string | null {
  const absent = (
    [
      ["family", task.family.trim() === ""],
      ["inputs", task.publicInput === null],
      ["rule ids", task.ruleIds.length === 0],
      [CHECK_BRIEF, !existsSync(join(task.checks, CHECK_BRIEF))],
      [
        `${EVALUATOR_FILE} or ${EVALUATOR_PY_FILE}`,
        !existsSync(join(task.checks, EVALUATOR_FILE)) && !existsSync(join(task.checks, EVALUATOR_PY_FILE)),
      ],
    ] as const
  ).find(([, missing]) => missing);
  if (absent !== undefined) return `no ${absent[0]}`;
  const scanned = scanPublicFiles(task.publicInput);
  const fileFault = unresolvedFromFile(task.publicInput) ?? unresolvedFromFile(task.hidden) ?? scanned.fault;
  if (fileFault !== null) return fileFault;
  const inlineBytes = Buffer.byteLength(
    capturedJsonStringify(openedFrom(task.publicInput, scanned.byIndex), null, 2),
    "utf8",
  );
  if (inlineBytes > INLINE_INPUT_BYTES) {
    return `publicInput serializes to ${String(inlineBytes)} bytes after stripping publicInput.files (limit ${String(INLINE_INPUT_BYTES)}): put workspace files and datasets in publicInput.files ([{ path, text | base64 | entries }]) so the host seeds them in ./ instead of inlining them in Turn 1`;
  }
  try {
    checkProgramFiles(task.checks);
  } catch (error) {
    return errorMessage(error);
  }
  const rules = new Set(contract.rules.map((rule) => rule.id));
  const unknown = task.ruleIds.find((id) => !rules.has(id));
  if (unknown !== undefined) return `rule ${unknown} is not in the contract`;
  let checks: ReturnType<typeof applicableTruthChecks>;
  try {
    checks = applicableTruthChecks(readBrief(task.checks), task);
  } catch (error) {
    return `the check's brief does not read: ${errorMessage(error)}`;
  }
  if (checks.length === 0) return `no check applies to family ${task.family}`;
  const listed = new Set(task.ruleIds);
  for (const check of checks) {
    const cited: unknown = check.citedDecisionIds;
    if (!Array.isArray(cited) || cited.length === 0 || !cited.every(isString)) {
      return `check ${check.id} cites no rule by id`;
    }
    const unlisted = cited.find((id) => !listed.has(id));
    if (unlisted !== undefined) {
      return `check ${check.id} enforces ${unlisted}, which the task does not list`;
    }
    try {
      checkEvaluationRequest(check, { publicTask: task, artifact: null, hidden: task.hidden });
    } catch (error) {
      return `the task gives check ${check.id} nothing to run on: ${errorMessage(error)}`;
    }
  }
  return null;
}

export function taskVersion(task: TaskPackage, captured?: Readonly<Record<string, string>>): string {
  const { checks, ...parts } = task;
  let program: JsonValue;
  try {
    program = captured ?? checkProgramVersion(checks);
  } catch (error) {
    program = { unreadable: errorMessage(error) };
  }
  return hashJsonValue({ ...parts, checks: program });
}

export function foldsEvent(kind: EventKind): boolean {
  return kind.startsWith("task.");
}

export function taskStates(events: readonly LogEvent[], upTo = events.length - 1): Map<string, TaskState> {
  return taskSets(events, upTo).states;
}

function computeTaskSets(events: readonly LogEvent[], upTo: number): TaskSets {
  const tasks = new Map<string, Folded>();
  for (const { index, event } of taskEventsOf(events)) {
    if (index > upTo) break;
    step(tasks, event);
  }
  const states = new Map<string, TaskState>();
  const held: string[] = [];
  const released: string[] = [];
  for (const [version, { state, admitted }] of tasks) {
    states.set(version, state);
    if (admitted && state === "held") held.push(version);
    else if (admitted && state === "released") released.push(version);
  }
  return { states, held, released };
}

const fullTaskSets = memoByArray((events: readonly LogEvent[]) => computeTaskSets(events, events.length - 1));

export function taskSets(events: readonly LogEvent[], upTo = events.length - 1): TaskSets {
  if (upTo < events.length - 1) return computeTaskSets(events, upTo);
  const cached = fullTaskSets(events);
  return { states: new Map(cached.states), held: cached.held.slice(), released: cached.released.slice() };
}

function step(tasks: Map<string, Folded>, { at, kind, data }: LogEvent): void {
  const { version } = data;
  if (!isString(version)) throw new Error(`${at}: ${kind} names no task version`);
  const task = tasks.get(version);
  if (kind === "task.proposed") {
    if (task !== undefined) throw new Error(`${at}: task ${version} is proposed twice`);
    tasks.set(version, { state: "held", admitted: false });
    return;
  }
  if (task === undefined) throw new Error(`${at}: task ${version} is not proposed`);
  const fault = kind === "task.gate" ? admit(task, data) : kind === "task.state" ? move(task, data) : null;
  if (fault !== null) throw new Error(`${at}: task ${version} ${fault}`);
}

export function heldAtGate(outcome: JsonValue | undefined): boolean {
  return outcome === "passed" || outcome === LADDER;
}

export function admissionsOf(events: readonly LogEvent[]): Map<string, boolean> {
  return new Map(
    taskEventsOf(events).flatMap(({ event: { kind, data } }) =>
      kind === "task.gate" && isString(data.version)
        ? [[data.version, heldAtGate(data.outcome)] as const]
        : [],
    ),
  );
}

function admit(task: Folded, data: JsonObject): string | null {
  if (data.gate !== ADMISSION_RECORD) return null;
  if (task.admitted) return "logs its gate twice";
  task.admitted = heldAtGate(data.outcome);
  return null;
}

function move(task: Folded, data: JsonObject): string | null {
  const named = textOf(data.state);
  const to = ONCE_HELD.has(named) ? "held" : TASK_STATES.find((state) => state === named);
  const from = task.state;
  if (to === undefined || (to === "held" ? from !== "held" : !NEXT[from].includes(to))) {
    return `cannot go from ${from} to ${to === undefined ? "no known state" : named}`;
  }
  if (to !== "refused" && to !== "held" && !task.admitted) {
    return `cannot go from ${from} to ${to} before its gate passed`;
  }
  task.state = to;
  return null;
}
