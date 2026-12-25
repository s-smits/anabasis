import { CHECK_BRIEF, EVALUATOR_FILE, EVALUATOR_PY_FILE, INSTRUCTION_FILE } from "../meta/bundle-layout.ts";
import { hashJsonValue, sha256 } from "../meta/digest.ts";
import { existsSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import {
  asArray,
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
import { DELIVERABLES, fileRowBytes, isReservedWorkspacePath, TASK_FILES } from "./answer-files.ts";
import { type Contract, hasJudge, isWorkspaceContract } from "./contract.ts";
import type { EventKind, LogEvent } from "./log.ts";
import { pointsFault } from "./points.ts";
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
export const INLINE_INPUT_BYTES = 64 * 1024;

const LADDER = "ladder";
const TASK_STATES = ["held", "refused", "released", "disputed"] as const;
type TaskState = (typeof TASK_STATES)[number];
type Folded = { state: TaskState; admitted: boolean };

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

function stateVersions(data: JsonObject): readonly string[] {
  const versions = isString(data.version) ? [data.version] : asArray(data.versions);
  if (versions.length === 0 || !versions.every(isString))
    throw new Error("A task state change needs task versions");
  return versions;
}

export const releasedVersions = (data: JsonObject): readonly string[] =>
  data.state === "released" ? stateVersions(data) : [];

export const foldsEvent = (kind: EventKind): boolean => kind.startsWith("task.");

const taskEventsOf = memoByArray((events: readonly LogEvent[]) => {
  const list: { readonly index: number; readonly event: LogEvent }[] = [];
  for (const [index, event] of events.entries()) {
    if (event.kind === "task.state" && event.data.versions !== undefined) {
      for (const version of stateVersions(event.data))
        list.push({ index, event: { ...event, data: { ...event.data, version } } });
    } else if (foldsEvent(event.kind)) list.push({ index, event });
  }
  return list;
});

export const seededPath = (path: string, filesDir = ""): string =>
  filesDir !== "" ? `${filesDir}/${path}` : isReservedWorkspacePath(path) ? `${TASK_FILES}/${path}` : path;

function scanPublicFiles(publicInput: JsonValue) {
  const [files, byIndex] = [new Map<string, Buffer>(), new Map<number, Buffer>()];
  const raw = asRecord(publicInput)?.files;
  if (raw === undefined) return { files, byIndex, fault: null };
  if (!Array.isArray(raw))
    return {
      files,
      byIndex,
      fault: "publicInput.files must be an array of { path, text | base64 | entries } file entries",
    };
  let [fault, total]: [string | null, number] = [null, 0];
  for (const [index, each] of raw.entries()) {
    const row = asRecord(each);
    const path = asString(row?.path);
    if (path === null || row === null) {
      fault ??= "publicInput.files entry (unnamed) has an invalid path or unreadable content";
      continue;
    }
    if (path.startsWith(`${TASK_FILES}/`))
      fault ??= `file ${path} lies under ${TASK_FILES}/, which the host keeps: name it as the solver should find it in its workspace`;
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
  const { files } = scanPublicFiles(input);
  return files.size === 0
    ? hashJsonValue(input)
    : hashJsonValue({
        ...asRecord(input),
        files: Object.fromEntries([...files].map(([path, bytes]) => [path, sha256(bytes)])),
      });
}

function openedFrom(publicInput: JsonValue, byIndex: ReadonlyMap<number, Buffer>, filesDir = ""): JsonValue {
  const record = asRecord(publicInput);
  if (!Array.isArray(record?.files)) return publicInput;
  return {
    ...record,
    files: record.files.map((row, index) => {
      const held = asRecord(row);
      const bytes = byIndex.get(index);
      if (held === null || bytes === undefined || !isString(held.path)) return row;
      const { text: _t, base64: _b, entries: _e, ...rest } = held;
      return { ...rest, path: held.path, file: seededPath(held.path, filesDir), bytes: bytes.length };
    }),
  };
}

export const opened = (publicInput: JsonValue, filesDir = ""): JsonValue =>
  openedFrom(publicInput, scanPublicFiles(publicInput).byIndex, filesDir);

function unresolvedFromFile(node: JsonValue): string | null {
  const rec = asRecord(node);
  if (rec !== null) {
    const keys = Object.keys(rec);
    if (keys.length === 1 && keys[0] === "from_file" && isString(rec.from_file))
      return `unresolved from_file reference "${rec.from_file}"`;
  }
  const children = Array.isArray(node) ? node : rec !== null ? Object.values(rec) : null;
  if (children === null) return null;
  for (const item of children) {
    const hit = unresolvedFromFile(item);
    if (hit !== null) return hit;
  }
  return null;
}

const INSTRUCTION_KEYS = ["instruction", "prompt", "brief", "task"] as const;

export function instructionOf(publicInput: JsonValue): { readonly text?: string; readonly key?: string } {
  const file = taskFiles(publicInput).get(INSTRUCTION_FILE)?.toString("utf8");
  if (file !== undefined) return { text: file.trimEnd() };
  if (isString(publicInput)) return { text: publicInput.trimEnd() };
  const row = asRecord(publicInput);
  const key = INSTRUCTION_KEYS.find((name) => isString(row?.[name]));
  return key === undefined ? {} : { text: textOf(row?.[key]).trimEnd(), key };
}

export const instructionFault = (
  contract: Pick<Contract, "answerFormat">,
  publicInput: JsonValue,
): string | null =>
  isWorkspaceContract(contract) && (instructionOf(publicInput).text ?? "").trim() === ""
    ? `no assignment: put the task's brief in ${INSTRUCTION_FILE} under public_input.files`
    : null;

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
  const unbriefed = instructionFault(contract, task.publicInput);
  if (unbriefed !== null) return unbriefed;
  const unmarkable = hasJudge(contract.objective) ? pointsFault(task.hidden) : null;
  if (unmarkable !== null) return unmarkable;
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
    if (!Array.isArray(cited) || cited.length === 0 || !cited.every(isString))
      return `check ${check.id} cites no rule by id`;
    const unlisted = cited.find((id) => !listed.has(id));
    if (unlisted !== undefined) return `check ${check.id} enforces ${unlisted}, which the task does not list`;
    try {
      checkEvaluationRequest(check, { publicTask: task, artifact: null, hidden: task.hidden });
    } catch (error) {
      return `the task gives check ${check.id} nothing to run on: ${errorMessage(error)}`;
    }
  }
  return null;
}

export function packageGate(
  contract: Contract,
  task: TaskPackage,
): { readonly outcome: "passed" } | { readonly outcome: "refused"; readonly reason: string } {
  const reason = packageFault(contract, task);
  return reason === null ? { outcome: "passed" } : { outcome: "refused", reason };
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

export const heldAtGate = (outcome: JsonValue | undefined): boolean =>
  outcome === "passed" || outcome === LADDER;

export const admissionsOf = (events: readonly LogEvent[]): Map<string, boolean> =>
  new Map(
    taskEventsOf(events).flatMap(({ event: { kind, data } }) =>
      kind === "task.gate" && isString(data.version)
        ? [[data.version, heldAtGate(data.outcome)] as const]
        : [],
    ),
  );

export function taskSets(events: readonly LogEvent[], upTo = events.length) {
  const tasks = new Map<string, Folded>();
  for (const {
    index,
    event: { at, kind, data },
  } of taskEventsOf(events)) {
    if (index > upTo) break;
    const { version } = data;
    if (!isString(version)) throw new Error(`${at}: ${kind} names no task version`);
    const task = tasks.get(version);
    if (kind === "task.proposed") {
      if (task !== undefined) throw new Error(`${at}: task ${version} is proposed twice`);
      tasks.set(version, { state: "held", admitted: false });
      continue;
    }
    if (task === undefined) throw new Error(`${at}: task ${version} is not proposed`);
    if (kind === "task.gate" && data.gate === 1) {
      if (task.admitted) throw new Error(`${at}: task ${version} logs its gate twice`);
      task.admitted = heldAtGate(data.outcome);
    } else if (kind === "task.state") {
      const named = textOf(data.state);
      const to = ONCE_HELD.has(named) ? "held" : TASK_STATES.find((state) => state === named);
      const from = task.state;
      if (to === undefined || (to === "held" ? from !== "held" : !NEXT[from].includes(to)))
        throw new Error(
          `${at}: task ${version} cannot go from ${from} to ${to === undefined ? "no known state" : named}`,
        );
      if (to !== "refused" && to !== "held" && !task.admitted)
        throw new Error(`${at}: task ${version} cannot go from ${from} to ${to} before its gate passed`);
      task.state = to;
    }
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

export const taskStates = (events: readonly LogEvent[], upTo = events.length): Map<string, TaskState> =>
  taskSets(events, upTo).states;
