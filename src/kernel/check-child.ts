import { mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from "../meta/filesystem.ts";
import {
  capturedJsonParse,
  capturedJsonStringify,
  lockJsonGlobals,
  parseJsonAs,
} from "../meta/json-runtime.ts";
import {
  asRecord,
  isBoolean,
  isFunction,
  isNumber,
  isString,
  type JsonValue,
  typeName,
  unitScore,
} from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { join } from "../meta/path.ts";
import { isSafePathSegment } from "../meta/path-segment.ts";
import { pooled } from "../meta/pool.ts";
import { capturedSpawn, runtimeProcess } from "../meta/process.ts";
import { errorMessage } from "../meta/runtime-values.ts";
import { killProcessGroupId, terminateAndReapProcessGroupId } from "../meta/subprocess.ts";
import type { AnswerFile } from "./answer-files.ts";
import type { RubricItem } from "./contract.ts";
import type { EvaluationRequest } from "./verify.ts";

export interface CheckInput {
  readonly checkId: string;
  readonly dir: string;
  readonly tools: readonly string[];
  readonly fileIndices?: readonly number[];
  readonly shared: readonly [boolean, boolean, boolean];
}

export interface CellInput {
  readonly program: string;
  readonly sentinel: string;
  readonly tools: Readonly<Record<string, string>>;
  readonly toolCeilingMs: number;
  readonly checkMs: number;
  readonly width: number;
  readonly sharedDir: string;
  readonly files?: readonly AnswerFile[];
  readonly checks: readonly CheckInput[];
  readonly objective: CheckInput | null;
  readonly objectiveScale?: "unit";
  readonly rubricItems?: readonly RubricItem[];
  readonly running: string;
}

type Undecided = { readonly nonResult: string } | { readonly faulty: string };
type RunKind = "check" | "objective" | "score";
export type CheckResult = { readonly passed: boolean; readonly detail?: string } | Undecided;
type Measure = { readonly value: number; readonly scores?: Readonly<Record<string, number>> } | Undecided;

export interface CellResult {
  readonly results: readonly CheckResult[];
  readonly measured: Measure | null;
}

interface ToolCall {
  readonly toolId: string;
  readonly args?: readonly string[];
  readonly files?: Readonly<Record<string, string>>;
  readonly stdin?: string;
  readonly timeoutMs?: number;
}

interface ToolRun {
  readonly nonResult: { readonly kind: string; readonly message: string } | null;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface CheckRuntime {
  readonly tools: { run: (call: ToolCall) => Promise<ToolRun> };
}

type CheckReturn = boolean | { readonly pass: boolean; readonly detail?: string } | number;
type CheckFn = (
  request: EvaluationRequest & { runtime?: CheckRuntime },
  runtime?: CheckRuntime,
) => CheckReturn | Promise<CheckReturn>;

interface Port {
  readonly check: CheckInput;
  readonly marker: string;
  readonly lapses: string[];
  readonly live: Set<number>;
  aborted: boolean;
}

const SHELL_COULD_NOT_RUN = new Set<number>([126, 127]);
const SHELL_LAUNCH_FAILURE =
  /^(?:.*?: (?:line )?\d+: |.*?:\d+: |env: ).*(?:cannot execute|command not found|not found|[Pp]ermission denied|Operation not permitted|No such file or directory|bad interpreter)/u;
const PYTHON_START_FAILURE = /^Fatal Python error: init/mu;
const DETAIL_WIRE_MAX_CHARS = 2000;
const emitStdout = writeSync;
const exitProcess = runtimeProcess.exit.bind(runtimeProcess);
const utf8Encoder = new TextEncoder();
const encodeUtf8 = utf8Encoder.encode.bind(utf8Encoder);

let seq = 0;
let slots = 0;

const writeMarker = (marker: string, checkId: string): void => {
  seq += 1;
  writeFileSync(marker, `${String(seq)}\n${checkId}`);
};

const markRunning = (port: Port): void => {
  if (port.aborted) return;
  writeMarker(port.marker, port.check.checkId);
};

function deepFreeze(root: unknown): void {
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    const node = Array.isArray(value) ? value : asRecord(value);
    if (node === null || Object.isFrozen(node)) continue;
    Object.freeze(node);
    for (const child of Object.values(node)) pending.push(child);
  }
}

function programNeverRan(exitCode: number, stdout: string, stderr: string): boolean {
  if (exitCode === 0 || stdout !== "") return false;
  const tail = stderr.trimEnd();
  if (PYTHON_START_FAILURE.test(tail)) return true;
  return SHELL_COULD_NOT_RUN.has(exitCode) && SHELL_LAUNCH_FAILURE.test(tail.split("\n").at(-1) ?? "");
}

function parseCheckOutcome(returned: unknown): CheckResult {
  if (isBoolean(returned)) return { passed: returned };
  const rec = asRecord(returned);
  if (rec !== null && isBoolean(rec.pass)) {
    const rawDetail = isString(rec.detail) ? rec.detail.trim() : "";
    const detail = rawDetail === "" ? undefined : rawDetail.slice(0, DETAIL_WIRE_MAX_CHARS);
    return { passed: rec.pass, ...keyIfDefined("detail", detail) };
  }
  return { faulty: `the check returned ${typeName(returned)}` };
}

async function runTool(cell: CellInput, port: Port, call: ToolCall): Promise<ToolRun> {
  const lapse = (kind: string, message: string): ToolRun => {
    port.lapses.push(message);
    return { nonResult: { kind, message }, exitCode: null, stdout: "", stderr: "" };
  };
  if (port.aborted) {
    return lapse("timeout", `${call.toolId} could not start after check timeout`);
  }
  if (!port.check.tools.includes(call.toolId)) {
    throw new Error(`check ${port.check.checkId} ran ${call.toolId}, which it does not declare`);
  }
  const command = isSafePathSegment(call.toolId) ? (cell.tools[call.toolId] ?? null) : null;
  if (command === null) {
    return lapse("verifierUnavailable", `${call.toolId} is not on the verifier's tool path`);
  }
  if (call.timeoutMs !== undefined && !Number.isFinite(call.timeoutMs)) {
    throw new Error(`check ${port.check.checkId} passed a non-finite tool timeoutMs`);
  }
  const emptyArray = Array.isArray(call.files) && call.files.length === 0;
  const files = call.files === undefined || emptyArray ? {} : asRecord(call.files);
  if (files === null) {
    throw new Error(
      `check ${port.check.checkId} passed tool files as ${typeName(call.files)}; pass an object { [filename]: text }`,
    );
  }
  const folder = mkdtempSync(join(runtimeProcess.cwd(), "tool-"));
  for (const [name, text] of Object.entries(files)) {
    if (!isSafePathSegment(name)) throw new Error(`check ${port.check.checkId} names a tool file ${name}`);
    if (!isString(text)) {
      throw new Error(`check ${port.check.checkId} passed non-string content for tool file ${name}`);
    }
    writeFileSync(join(folder, name), text);
  }
  const child = capturedSpawn({
    cmd: [command, ...(call.args ?? [])],
    cwd: folder,
    detached: true,
    stdin: call.stdin === undefined ? "ignore" : new TextEncoder().encode(call.stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  port.live.add(child.pid);
  const timeoutMs =
    call.timeoutMs === undefined ? null : Math.min(Math.max(1, call.timeoutMs), cell.toolCeilingMs);
  let timedOut = false;
  const timer =
    timeoutMs === null
      ? null
      : setTimeout(() => {
          timedOut = true;
          killProcessGroupId(child.pid, "SIGKILL");
        }, timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (timer !== null) clearTimeout(timer);
  await terminateAndReapProcessGroupId(child.pid);
  port.live.delete(child.pid);
  markRunning(port);
  if (timedOut) return lapse("timeout", `${call.toolId} ran past ${String(timeoutMs)} ms`);
  if (child.signalCode !== null) return lapse("crash", `${call.toolId} was ended by ${child.signalCode}`);
  if (programNeverRan(exitCode, stdout, stderr)) {
    return lapse(
      "protocol",
      `${call.toolId} exited ${exitCode} before its program ran: ${stderr.slice(-500)}`,
    );
  }
  return { nonResult: null, exitCode, stdout, stderr };
}

function parseMeasuredOutcome(cell: CellInput, named: string, kind: RunKind, returned: unknown): Measure {
  const unit = kind === "score" || cell.objectiveScale === "unit";
  if (isNumber(returned) && Number.isFinite(returned)) {
    const value = unit ? unitScore(returned) : returned === 0 ? 0 : returned;
    if (value !== null) return { value };
  }
  return {
    faulty: `${named} returned ${isNumber(returned) ? String(returned) : typeName(returned)}${unit ? " (expected finite number in [0, 1])" : ""}`,
  };
}

const targetName = (kind: RunKind, checkId: string): string =>
  kind === "objective" ? "the objective" : kind === "score" ? `score ${checkId}` : "the check";

function readFrozenJson(path: string, cache: Map<string, JsonValue>): JsonValue {
  const existing = cache.get(path);
  if (existing !== undefined) return existing;
  const parsed = capturedJsonParse(readFileSync(path, "utf8"));
  deepFreeze(parsed);
  cache.set(path, parsed);
  return parsed;
}

function requestOf(cell: CellInput, check: CheckInput, cache: Map<string, JsonValue>): EvaluationRequest {
  const [sharedInput, sharedAnswer, sharedHidden] = check.shared;
  const inputPath = join(sharedInput ? cell.sharedDir : check.dir, "input.json");
  const answerPath = join(sharedAnswer ? cell.sharedDir : check.dir, "answer.json");
  const hiddenPath = join(sharedHidden ? cell.sharedDir : check.dir, "hidden.json");
  const rawTask = asRecord(readFrozenJson(inputPath, cache));
  const publicTask: EvaluationRequest["publicTask"] = Object.freeze({
    taskId: isString(rawTask?.taskId) ? rawTask.taskId : "",
    family: isString(rawTask?.family) ? rawTask.family : "",
    publicInput: rawTask?.publicInput ?? null,
  });
  const allFiles = cell.files ?? [];
  const files =
    check.fileIndices === undefined
      ? undefined
      : Object.freeze(
          check.fileIndices.flatMap((idx) => {
            const entry = allFiles[idx];
            return entry === undefined ? [] : [entry];
          }),
        );
  return {
    publicTask,
    artifact: readFrozenJson(answerPath, cache),
    hidden: readFrozenJson(hiddenPath, cache),
    ...keyIfDefined("files", files),
    dir: check.dir,
  };
}

async function runTarget(
  cell: CellInput,
  program: ReturnType<typeof asRecord>,
  check: CheckInput,
  kind: RunKind,
  request: EvaluationRequest,
): Promise<CheckResult | Measure> {
  const named = targetName(kind, check.checkId);
  const container =
    kind === "objective" ? program : asRecord(kind === "score" ? program?.scores : program?.checks);
  const key = kind === "objective" ? "objective" : check.checkId;
  const found: unknown = container !== null && Object.hasOwn(container, key) ? container[key] : undefined;
  if (!isFunction(found)) {
    return {
      faulty:
        kind === "score"
          ? `score ${check.checkId} is missing from the check program`
          : `the check program has no ${kind === "objective" ? "objective" : `check ${check.checkId}`}`,
    };
  }
  slots += 1;
  const marker = join(cell.running, `${String(slots)}.run`);
  const port: Port = { check, marker, lapses: [], live: new Set(), aborted: false };
  const late = Promise.withResolvers<Undecided>();
  const timer = setTimeout(
    () => late.resolve({ faulty: `${named} timed out after ${cell.checkMs} ms` }),
    cell.checkMs,
  );
  const execute = async (): Promise<CheckResult | Measure> => {
    const runtime: CheckRuntime = { tools: { run: (call) => runTool(cell, port, call) } };
    let returned: unknown;
    let threw: string | null = null;
    try {
      markRunning(port);
      // SAFETY: a check program exports each target as a CheckFn; its return value is narrowed below.
      returned = await (found as CheckFn)({ ...request, runtime }, runtime);
    } catch (error) {
      threw = errorMessage(error);
    } finally {
      rmSync(port.marker, { force: true });
    }
    if (port.lapses.length > 0) return { nonResult: port.lapses.join("; ") };
    if (threw !== null) return { faulty: `${named} threw: ${threw}` };
    if (kind === "check") return parseCheckOutcome(returned);
    return parseMeasuredOutcome(cell, named, kind, returned);
  };
  try {
    return await Promise.race([execute(), late.promise]);
  } finally {
    port.aborted = true;
    clearTimeout(timer);
    rmSync(marker, { force: true });
    for (const pid of port.live) killProcessGroupId(pid, "SIGKILL");
  }
}

const cell = parseJsonAs<CellInput>(await Bun.stdin.text());
lockJsonGlobals();
if (cell.files !== undefined) deepFreeze(cell.files);
const jsonCache = new Map<string, JsonValue>();
const checkPairs = cell.checks.map((check) => [check, requestOf(cell, check, jsonCache)] as const);
const objectiveRequest = cell.objective === null ? null : requestOf(cell, cell.objective, jsonCache);

const loaded = await import(cell.program).then(
  (module) => ({ program: asRecord(module), unloaded: null }),
  (error: unknown) => ({ program: null, unloaded: `the check program did not load: ${errorMessage(error)}` }),
);
const invoke = (check: CheckInput, kind: RunKind, request: EvaluationRequest) =>
  loaded.unloaded === null
    ? runTarget(cell, loaded.program, check, kind, request)
    : Promise.resolve({ nonResult: loaded.unloaded });

// SAFETY: `invoke` returns `CheckResult` when `kind` is `"check"`.
const results = (await pooled(checkPairs, cell.width, ([check, req]) =>
  invoke(check, "check", req),
)) as CheckResult[];
const valid = results.every((result) => "passed" in result && result.passed);

let measured: Measure | null = null;
if (valid && cell.objective !== null && objectiveRequest !== null) {
  const items = cell.rubricItems;
  if (items !== undefined && items.length > 0) {
    const { objective } = cell;
    // SAFETY: `invoke` returns `Measure` when `kind` is `"score"`.
    const ran = (await pooled(items, cell.width, (item) =>
      invoke({ ...objective, checkId: item.id }, "score", objectiveRequest),
    )) as Measure[];
    const scores: Record<string, number> = {};
    let failed: Measure | null = null;
    for (const [index, item] of items.entries()) {
      const outcome = ran[index];
      if (outcome === undefined || !("value" in outcome)) {
        failed = outcome ?? { faulty: `score ${item.id} produced no result` };
        break;
      }
      scores[item.id] = outcome.value;
    }
    measured = failed ?? { value: 0, scores };
  } else {
    // SAFETY: `invoke` returns `Measure` when `kind` is `"objective"`.
    measured = (await invoke(cell.objective, "objective", objectiveRequest)) as Measure;
  }
}

const written: CellResult = { results, measured };
const payload = encodeUtf8(`\n${cell.sentinel}\n${capturedJsonStringify(written)}\n`);
for (let offset = 0; offset < payload.length; ) {
  offset += emitStdout(1, payload, offset, payload.length - offset);
}
exitProcess(0);
