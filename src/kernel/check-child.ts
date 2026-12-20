import { mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from "../meta/filesystem.ts";
import {
  capturedJsonParse,
  capturedJsonStringify,
  lockJsonGlobals,
  parseJsonAs,
} from "../meta/json-runtime.ts";
import {
  asRecord,
  deepFreeze,
  isBoolean,
  isFunction,
  isNumber,
  isString,
  type JsonValue,
  keyIfDefined,
  textOf,
  typeName,
  unitScore,
} from "../meta/json-shape.ts";
import { isSafePathSegment, join } from "../meta/path.ts";
import { killProcessGroupId, pooled, terminateAndReapProcessGroupId } from "../meta/subprocess.ts";
import { capturedSpawn, errorMessage, runtimeProcess } from "../meta/process.ts";
import type { AnswerFile } from "./answer-files.ts";
import type { RubricItem } from "./contract.ts";
import type { EvaluationRequest } from "./verify.ts";

export interface CheckInput {
  readonly checkId: string;
  readonly dir: string;
  readonly tools: readonly string[];
  readonly fileIndices: readonly number[] | null;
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
  readonly files: readonly AnswerFile[] | null;
  readonly checks: readonly CheckInput[];
  readonly objective: CheckInput | null;
  readonly objectiveScale?: "unit";
  readonly rubricItems: readonly RubricItem[] | null;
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
interface CheckRuntime {
  readonly tools: {
    run: (
      call: ToolCall,
    ) => Promise<{
      readonly nonResult: { readonly kind: string; readonly message: string } | null;
      readonly exitCode: number | null;
      readonly stdout: string;
      readonly stderr: string;
    }>;
  };
}
type CheckFn = (
  request: EvaluationRequest & { runtime?: CheckRuntime },
  runtime?: CheckRuntime,
) => JsonValue | undefined | Promise<JsonValue | undefined>;
interface Port {
  readonly check: CheckInput;
  readonly marker: string;
  readonly lapses: string[];
  readonly live: Set<number>;
  aborted: boolean;
}

const SHELL_LAUNCH_FAILURE =
  /^(?:.*?: (?:line )?\d+: |.*?:\d+: |env: ).*(?:cannot execute|command not found|not found|[Pp]ermission denied|Operation not permitted|No such file or directory|bad interpreter)/u;
const PYTHON_START_FAILURE = /^Fatal Python error: init/mu;
const DETAIL_WIRE_MAX_CHARS = 2000;
const exitProcess = runtimeProcess.exit.bind(runtimeProcess);
const utf8Encoder = new TextEncoder();
const encodeUtf8 = utf8Encoder.encode.bind(utf8Encoder);
let [seq, slots] = [0, 0];

const markRunning = (port: Port): void => {
  if (!port.aborted) writeFileSync(port.marker, `${String((seq += 1))}\n${port.check.checkId}`);
};

function parseOutcome(
  cell: CellInput,
  named: string,
  kind: RunKind,
  returned: unknown,
): CheckResult | Measure {
  if (kind === "check") {
    if (isBoolean(returned)) return { passed: returned };
    const rec = asRecord(returned);
    if (rec !== null && isBoolean(rec.pass)) {
      const raw = textOf(rec.detail).trim();
      return {
        passed: rec.pass,
        ...keyIfDefined("detail", raw === "" ? undefined : raw.slice(0, DETAIL_WIRE_MAX_CHARS)),
      };
    }
    return { faulty: `the check returned ${typeName(returned)}` };
  }
  const unit = kind === "score" || cell.objectiveScale === "unit";
  const value =
    isNumber(returned) && Number.isFinite(returned)
      ? unit
        ? unitScore(returned)
        : returned === 0
          ? 0
          : returned
      : null;
  return value !== null
    ? { value }
    : {
        faulty: `${named} returned ${isNumber(returned) ? String(returned) : typeName(returned)}${unit ? " (expected finite number in [0, 1])" : ""}`,
      };
}

async function runTool(cell: CellInput, port: Port, call: ToolCall) {
  const cid = port.check.checkId;
  const lapse = (kind: string, message: string) => {
    port.lapses.push(message);
    return { nonResult: { kind, message }, exitCode: null, stdout: "", stderr: "" };
  };
  if (port.aborted) return lapse("timeout", `${call.toolId} could not start after check timeout`);
  if (!port.check.tools.includes(call.toolId))
    throw new Error(`check ${cid} ran ${call.toolId}, which it does not declare`);
  const command = isSafePathSegment(call.toolId) ? (cell.tools[call.toolId] ?? null) : null;
  if (command === null)
    return lapse("verifierUnavailable", `${call.toolId} is not on the verifier's tool path`);
  if (call.timeoutMs !== undefined && !Number.isFinite(call.timeoutMs))
    throw new Error(`check ${cid} passed a non-finite tool timeoutMs`);
  const files =
    call.files === undefined || (Array.isArray(call.files) && call.files.length === 0)
      ? {}
      : asRecord(call.files);
  if (files === null)
    throw new Error(
      `check ${cid} passed tool files as ${typeName(call.files)}; pass an object { [filename]: text }`,
    );
  const folder = mkdtempSync(join(runtimeProcess.cwd(), "tool-"));
  for (const [name, text] of Object.entries(files)) {
    if (!isSafePathSegment(name)) throw new Error(`check ${cid} names a tool file ${name}`);
    if (!isString(text)) throw new Error(`check ${cid} passed non-string content for tool file ${name}`);
    writeFileSync(join(folder, name), text);
  }
  const child = capturedSpawn({
    cmd: [command, ...(call.args ?? [])],
    cwd: folder,
    detached: true,
    stdin: call.stdin === undefined ? "ignore" : encodeUtf8(call.stdin),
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
  const tail = stderr.trimEnd();
  if (
    exitCode !== 0 &&
    stdout === "" &&
    (PYTHON_START_FAILURE.test(tail) ||
      ((exitCode === 126 || exitCode === 127) && SHELL_LAUNCH_FAILURE.test(tail.split("\n").at(-1) ?? "")))
  ) {
    return lapse(
      "protocol",
      `${call.toolId} exited ${exitCode} before its program ran: ${stderr.slice(-500)}`,
    );
  }
  return { nonResult: null, exitCode, stdout, stderr };
}

const targetName = (kind: RunKind, checkId: string): string =>
  kind === "objective" ? "the objective" : kind === "score" ? `score ${checkId}` : "the check";

function requestOf(cell: CellInput, check: CheckInput, cache: Map<string, JsonValue>): EvaluationRequest {
  const load = (shared: boolean, file: string) => {
    const path = join(shared ? cell.sharedDir : check.dir, file);
    let hit = cache.get(path);
    if (hit === undefined) {
      hit = capturedJsonParse(readFileSync(path, "utf8"));
      deepFreeze(hit);
      cache.set(path, hit);
    }
    return hit;
  };
  const rawTask = asRecord(load(check.shared[0], "input.json"));
  const allFiles = cell.files ?? [];
  const files =
    check.fileIndices === null
      ? undefined
      : Object.freeze(
          check.fileIndices.flatMap((idx) => (allFiles[idx] === undefined ? [] : [allFiles[idx]])),
        );
  return {
    publicTask: Object.freeze({
      taskId: textOf(rawTask?.taskId),
      family: textOf(rawTask?.family),
      publicInput: rawTask?.publicInput ?? null,
    }),
    artifact: load(check.shared[1], "answer.json"),
    hidden: load(check.shared[2], "hidden.json"),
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
  const marker = join(cell.running, `${String((slots += 1))}.run`);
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
    return threw !== null
      ? { faulty: `${named} threw: ${threw}` }
      : parseOutcome(cell, named, kind, returned);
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
if (cell.files !== null) deepFreeze(cell.files);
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
const results = (await pooled(checkPairs, cell.width, ([check, request]) =>
  invoke(check, "check", request),
)) as CheckResult[];
let measured: Measure | null = null;
if (results.every((r) => "passed" in r && r.passed) && cell.objective !== null && objectiveRequest !== null) {
  const items = cell.rubricItems;
  if (items !== null && items.length > 0) {
    const { objective } = cell;
    // SAFETY: `invoke` returns `Measure` when `kind` is `"score"`.
    const ran = (await pooled(items, cell.width, (item) =>
      invoke({ ...objective, checkId: item.id }, "score", objectiveRequest),
    )) as Measure[];
    const scores: Record<string, number> = {};
    measured = { value: 0, scores };
    for (const [i, item] of items.entries()) {
      const outcome = ran[i];
      if (outcome !== undefined && "value" in outcome) scores[item.id] = outcome.value;
      else {
        measured = outcome ?? { faulty: `score ${item.id} returned no result` };
        break;
      }
    }
  } else {
    // SAFETY: `invoke` returns `Measure` when `kind` is `"objective"`.
    measured = (await invoke(cell.objective, "objective", objectiveRequest)) as Measure;
  }
}

const written: CellResult = { results, measured };
const payload = encodeUtf8(`\n${cell.sentinel}\n${capturedJsonStringify(written)}\n`);
for (let offset = 0; offset < payload.length;) {
  offset += writeSync(1, payload, offset, payload.length - offset);
}
exitProcess(0);
