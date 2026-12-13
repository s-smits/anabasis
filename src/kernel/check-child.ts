import { mkdtempSync, rmSync, writeFileSync, writeSync } from "../meta/filesystem.ts";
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
import type { RubricItem } from "./contract.ts";
import type { EvaluationRequest } from "./verify.ts";

export interface CheckInput {
  readonly checkId: string;
  readonly request: EvaluationRequest;
  readonly tools: readonly string[];
}

export interface CellInput {
  readonly program: string;
  readonly sentinel: string;
  readonly tools: Readonly<Record<string, string>>;
  readonly toolCeilingMs: number;
  readonly checkMs: number;
  readonly width: number;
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
const PY_BRIDGE = [
  "import importlib.util, inspect, json, math, os, re, shutil, subprocess, sys, tempfile, types",
  "def _main():",
  "    _dumps, _write, _close, _exit = json.dumps, os.write, os.close, os._exit",
  "    _shell_launch = re.compile(r'^(?:.*?: (?:line )?\\d+: |.*?:\\d+: |env: ).*(?:cannot execute|command not found|not found|[Pp]ermission denied|Operation not permitted|No such file or directory|bad interpreter)')",
  "    _py_start = re.compile(r'^Fatal Python error: init', re.M)",
  "    def _never_ran(code, out, err):",
  "        if code == 0 or out != '': return False",
  "        tail = err.rstrip()",
  "        if _py_start.search(tail): return True",
  "        return code in (126, 127) and bool(_shell_launch.search(tail.split('\\n')[-1] if tail else ''))",
  "    job = json.loads(sys.stdin.read())",
  "    marker, out_fd, lapses = job['marker'], os.dup(1), []",
  "    os.dup2(2, 1)",
  "    def _norm(v):",
  "        if hasattr(v, 'item') and callable(v.item):",
  "            try: v = v.item()",
  "            except Exception: pass",
  "        if isinstance(v, dict): return {k: _norm(val) for k, val in v.items()}",
  "        if isinstance(v, list): return [_norm(val) for val in v]",
  "        return v",
  "    def emit(obj):",
  String.raw`        data = ('\n' + marker + '\n' + _dumps(_norm(obj), allow_nan=False) + '\n').encode('utf-8')`,
  "        off = 0",
  "        while off < len(data): off += _write(out_fd, data[off:])",
  "        _close(out_fd); _exit(0)",
  "    def _lapse(kind, msg):",
  "        lapses.append(msg)",
  "        return {'nonResult': {'kind': kind, 'message': msg}, 'exitCode': None, 'stdout': '', 'stderr': ''}",
  "    def run_tool(call):",
  "        tid = call.get('toolId', '')",
  "        if tid not in job['allowedTools']:",
  "            raise RuntimeError(f'check {job[\"checkId\"]} ran {tid}, which it does not declare')",
  "        cmd = job['tools'].get(tid)",
  "        if not cmd: return _lapse('verifierUnavailable', f'{tid} is not on the verifier tool path')",
  "        if 'timeoutMs' in call and (isinstance(call['timeoutMs'], bool) or not isinstance(call['timeoutMs'], (int, float)) or not math.isfinite(call['timeoutMs'])):",
  "            raise RuntimeError(f'check {job[\"checkId\"]} passed a non-finite tool timeoutMs')",
  "        t_ms = call.get('timeoutMs')",
  "        if 'files' not in call or call['files'] == []: files = {}",
  "        elif isinstance(call['files'], dict): files = call['files']",
  '        else: raise RuntimeError(f\'check {job["checkId"]} passed tool files as {type(call["files"]).__name__}; pass an object {{ [filename]: text }}\')',
  "        tmp = tempfile.mkdtemp(prefix='tool-')",
  "        try:",
  "            for k, v in files.items():",
  String.raw`                if not isinstance(k, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}', k) or '..' in k: raise RuntimeError(f'unsafe tool file {k}')`,
  "                if not isinstance(v, str): raise RuntimeError(f'check {job[\"checkId\"]} passed non-string content for tool file {k}')",
  "                with open(os.path.join(tmp, k), 'w', encoding='utf-8') as f: f.write(v)",
  "            timeout = None if t_ms is None else max(0.001, min(float(t_ms), float(job['toolCeilingMs'])) / 1000.0)",
  "            stdin_raw = call.get('stdin')",
  "            stdin_bytes = None if stdin_raw is None else str(stdin_raw).encode('utf-8')",
  "            p = subprocess.run([cmd, *(call.get('args') or [])], cwd=tmp, input=stdin_bytes, capture_output=True, timeout=timeout, close_fds=True)",
  "            out_s, err_s = p.stdout.decode('utf-8', 'replace').removeprefix('\\ufeff'), p.stderr.decode('utf-8', 'replace').removeprefix('\\ufeff')",
  "            if p.returncode < 0: return _lapse('crash', f'{tid} was ended by signal {-p.returncode}')",
  "            if _never_ran(p.returncode, out_s, err_s): return _lapse('protocol', f'{tid} exited {p.returncode} before its program ran: {err_s[-500:]}')",
  "            return {'nonResult': None, 'exitCode': p.returncode, 'stdout': out_s, 'stderr': err_s}",
  "        except subprocess.TimeoutExpired: return _lapse('timeout', f'{tid} timed out')",
  "        except OSError as exc: return _lapse('protocol', f'{tid} failed to start: {exc}')",
  "        finally: shutil.rmtree(tmp, ignore_errors=True)",
  "    runtime = types.SimpleNamespace(tools=types.SimpleNamespace(run=run_tool))",
  "    def call_fn(fn, *args):",
  "        params = list(inspect.signature(fn).parameters.values())",
  "        pos = [p for p in params if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)]",
  "        n = len(args) if any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in params) else min(len(args), len(pos))",
  "        return fn(*args[:n])",
  "    def dispatch(mod, table_names, fn_name, cid, req, missing):",
  "        for name in table_names:",
  "            table = getattr(mod, name, None)",
  "            if isinstance(table, dict) and cid in table: return call_fn(table[cid], req, runtime)",
  "        fn = getattr(mod, fn_name, None)",
  "        if callable(fn): return call_fn(fn, cid, req, runtime)",
  "        emit({'faulty': missing})",
  "    try:",
  "        spec = importlib.util.spec_from_file_location('ana_evaluator', job['program'])",
  "        mod = importlib.util.module_from_spec(spec)",
  "        spec.loader.exec_module(mod)",
  "        kind, cid, req = job['kind'], job['checkId'], job['request']",
  "        if kind == 'check': res = dispatch(mod, ('CHECKS', 'checks'), 'check', cid, req, f'the check program has no check {cid}')",
  "        elif kind == 'score': res = dispatch(mod, ('SCORES', 'scores'), 'score', cid, req, f'score {cid} is missing from the check program')",
  "        else:",
  "            fn = getattr(mod, 'objective', None)",
  "            res = call_fn(fn, req, runtime) if callable(fn) else emit({'faulty': 'the check program has no objective'})",
  "        emit({'nonResult': '; '.join(lapses)} if lapses else {'value': res})",
  "    except Exception as exc:",
  "        emit({'nonResult': '; '.join(lapses)} if lapses else {'threw': f'{type(exc).__name__}: {exc}'})",
  "_main()",
].join("\n");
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

async function runPythonTarget(
  cell: CellInput,
  check: CheckInput,
  kind: RunKind,
): Promise<CheckResult | Measure> {
  const named = targetName(kind, check.checkId);
  slots += 1;
  const marker = join(cell.running, `${String(slots)}.run`);
  const bridgeMarker = `ANA_PY_${crypto.randomUUID()}`;
  const payload = capturedJsonStringify({
    program: cell.program,
    kind,
    checkId: check.checkId,
    request: check.request,
    tools: cell.tools,
    allowedTools: check.tools,
    toolCeilingMs: cell.toolCeilingMs,
    marker: bridgeMarker,
  });
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pid: number | null = null;
  try {
    writeMarker(marker, check.checkId);
    const child = capturedSpawn({
      cmd: ["python3", "-B", "-c", PY_BRIDGE],
      cwd: runtimeProcess.cwd(),
      detached: true,
      stdin: encodeUtf8(payload),
      stdout: "pipe",
      stderr: "pipe",
    });
    pid = child.pid;
    timer = setTimeout(() => {
      timedOut = true;
      killProcessGroupId(child.pid, "SIGKILL");
    }, cell.checkMs);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (timedOut) return { faulty: `${named} timed out after ${cell.checkMs} ms` };
    if (programNeverRan(exitCode, stdout, stderr)) {
      return { nonResult: `python3 exited ${String(exitCode)} before running: ${stderr.slice(-500)}` };
    }
    const tag = `\n${bridgeMarker}\n`;
    const at = stdout.lastIndexOf(tag);
    if (at === -1) {
      return { faulty: `${named} exited ${String(exitCode)} without a result: ${stderr.slice(-500).trim()}` };
    }
    const [line = ""] = stdout.slice(at + tag.length).split("\n");
    const parsed = asRecord(capturedJsonParse(line));
    if (parsed === null) return { faulty: `${named} returned malformed bridge output` };
    if (isString(parsed.nonResult)) return { nonResult: parsed.nonResult };
    if (isString(parsed.faulty)) return { faulty: parsed.faulty };
    if (isString(parsed.threw)) return { faulty: `${named} threw: ${parsed.threw}` };
    if (kind === "check") return parseCheckOutcome(parsed.value);
    return parseMeasuredOutcome(cell, named, kind, parsed.value);
  } catch (error) {
    return { faulty: `${named} threw: ${errorMessage(error)}` };
  } finally {
    clearTimeout(timer ?? undefined);
    if (pid !== null) await terminateAndReapProcessGroupId(pid);
    rmSync(marker, { force: true });
  }
}

async function runTarget(
  cell: CellInput,
  program: ReturnType<typeof asRecord>,
  check: CheckInput,
  kind: RunKind,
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
      returned = await (found as CheckFn)({ ...check.request, runtime }, runtime);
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
for (const check of cell.checks) deepFreeze(check.request);
if (cell.objective !== null) deepFreeze(cell.objective.request);

const isPython = cell.program.endsWith(".py");
const loaded = isPython
  ? { program: null, unloaded: null }
  : await import(cell.program).then(
      (module) => ({ program: asRecord(module), unloaded: null }),
      (error: unknown) => ({
        program: null,
        unloaded: `the check program did not load: ${errorMessage(error)}`,
      }),
    );
const invoke = (check: CheckInput, kind: RunKind) =>
  isPython
    ? runPythonTarget(cell, check, kind)
    : loaded.unloaded === null
      ? runTarget(cell, loaded.program, check, kind)
      : Promise.resolve({ nonResult: loaded.unloaded });

// SAFETY: `invoke` returns `CheckResult` when `kind` is `"check"`.
const results = (await pooled(cell.checks, cell.width, (check) => invoke(check, "check"))) as CheckResult[];
const valid = results.every((result) => "passed" in result && result.passed);

let measured: Measure | null = null;
if (valid && cell.objective !== null) {
  const items = cell.rubricItems;
  if (items !== undefined && items.length > 0) {
    const { objective } = cell;
    // SAFETY: `invoke` returns `Measure` when `kind` is `"score"`.
    const ran = (await pooled(items, cell.width, (item) =>
      invoke({ ...objective, checkId: item.id }, "score"),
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
    measured = (await invoke(cell.objective, "objective")) as Measure;
  }
}

const written: CellResult = { results, measured };
const payload = encodeUtf8(`\n${cell.sentinel}\n${capturedJsonStringify(written)}\n`);
for (let offset = 0; offset < payload.length; ) {
  offset += emitStdout(1, payload, offset, payload.length - offset);
}
exitProcess(0);
