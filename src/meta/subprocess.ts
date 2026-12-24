import { keyIfDefined } from "./optional-key.ts";
import { basename } from "./path.ts";
import { capturedSpawn, runtimeProcess } from "./process.ts";
import { errorCode, errorMessage, type RuntimeSignal } from "./runtime-values.ts";

const processKill = runtimeProcess.kill.bind(runtimeProcess);

export const CAPTURE_MAX_BYTES = 64 * 1024 * 1024;
const EMPTY = new Uint8Array();
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const REAP_STEPS = [
  ["SIGTERM", 100],
  ["SIGKILL", 500],
] as const;

interface RunSyncOptions {
  input?: string | Uint8Array;
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeout?: number;
  maxBuffer?: number;
}

interface RunSyncResult {
  cappedAt: number | null;
  exitCode: number | null;
  signal: string | null;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

export function killProcessGroupId(processGroupId: number, signal: RuntimeSignal): boolean {
  if (!Number.isSafeInteger(processGroupId) || processGroupId <= 1) return false;
  for (const target of [-processGroupId, processGroupId]) {
    try {
      processKill(target, signal);
      return true;
    } catch {
      // an exited group is reported as false below
    }
  }
  return false;
}

export function killProcessGroup(child: Bun.Subprocess, signal: RuntimeSignal): void {
  if (killProcessGroupId(child.pid, signal)) return;
  try {
    child.kill(signal);
  } catch {
    // the child may already have exited
  }
}

export function processGroupExists(processGroupId: number): boolean {
  if (!Number.isSafeInteger(processGroupId) || processGroupId <= 1) return false;
  return [-processGroupId, processGroupId].some((target) => {
    try {
      processKill(target, 0);
      return true;
    } catch (error) {
      return errorCode(error) === "EPERM";
    }
  });
}

export async function terminateAndReapProcessGroupId(processGroupId: number): Promise<boolean> {
  for (const [signal, waitMs] of REAP_STEPS) {
    if (!processGroupExists(processGroupId)) return true;
    killProcessGroupId(processGroupId, signal);
    for (let elapsed = 0; elapsed < waitMs && processGroupExists(processGroupId); elapsed += 10) {
      await Bun.sleep(10);
    }
  }
  return !processGroupExists(processGroupId);
}

export async function interruptAndReapProcessGroup(child: Bun.Subprocess, graceMs: number): Promise<boolean> {
  try {
    child.kill("SIGTERM");
  } catch {
    // the leader may already have exited
  }
  await Promise.race([child.exited, Bun.sleep(graceMs)]);
  return await terminateAndReapProcessGroupId(child.pid);
}

export function runSync(cmd: readonly string[], options: RunSyncOptions = {}): RunSyncResult {
  const { input, maxBuffer } = options;
  try {
    const result = Bun.spawnSync({
      cmd: [...cmd],
      stdin: input === undefined ? EMPTY : input instanceof Uint8Array ? input : ENCODER.encode(input),
      stdout: "pipe",
      stderr: "pipe",
      ...keyIfDefined("cwd", options.cwd),
      ...keyIfDefined("env", options.env),
      ...keyIfDefined("timeout", options.timeout),
      ...keyIfDefined("maxBuffer", maxBuffer),
    });
    return {
      cappedAt: maxBuffer !== undefined && result.stdout.length >= maxBuffer ? maxBuffer : null,
      exitCode: result.signalCode === undefined ? result.exitCode : null,
      signal: result.signalCode === undefined ? null : String(result.signalCode),
      stdout: result.stdout,
      stderr: result.stderr,
    };
  } catch (error) {
    return {
      cappedAt: null,
      exitCode: null,
      signal: null,
      stdout: EMPTY,
      stderr: ENCODER.encode(errorMessage(error)),
    };
  }
}

const endingOf = ({ exitCode, signal }: { exitCode: number | null; signal: string | null }): string =>
  exitCode !== null ? `exited ${exitCode}` : signal === null ? "could not start" : `died on ${signal}`;

export const decodeOutput = (bytes: Uint8Array): string => DECODER.decode(bytes);

export async function raceTimed<T>(
  work: Promise<T>,
  wait: {
    readonly ms: number;
    readonly signal: AbortSignal;
    readonly onAbort: string;
    readonly onTimeout: string;
  },
): Promise<T> {
  if (wait.signal.aborted) throw new Error(wait.onAbort);
  const guard = Promise.withResolvers<never>();
  const abort = () => guard.reject(new Error(wait.onAbort));
  const timer = setTimeout(() => guard.reject(new Error(wait.onTimeout)), wait.ms);
  wait.signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([work, guard.promise]);
  } finally {
    clearTimeout(timer);
    wait.signal.removeEventListener("abort", abort);
  }
}

export function createLineReader(
  stream: ReadableStream<Uint8Array>,
  options: { readonly maxBytes: number; readonly overflow: string; readonly flushTail: boolean },
) {
  const [reader, decoder] = [stream.getReader(), new TextDecoder("utf-8")];
  let buffered = "";
  return {
    nextLine: async (wait: Parameters<typeof raceTimed>[1]) => {
      for (;;) {
        const nl = buffered.indexOf("\n");
        if (nl !== -1) {
          const line = buffered.slice(0, nl);
          buffered = buffered.slice(nl + 1);
          return line;
        }
        if (wait.signal.aborted) return null;
        const chunk = await raceTimed(reader.read(), wait);
        if (chunk.done) {
          const tail = options.flushTail ? buffered : "";
          buffered = "";
          return tail === "" ? null : tail;
        }
        buffered += decoder.decode(chunk.value, { stream: true });
        if (buffered.length > options.maxBytes) throw new Error(options.overflow);
      }
    },
    close: () => reader.cancel().catch(() => undefined),
  };
}

export const zeroExitText = (result: RunSyncResult): string | null =>
  result.exitCode === 0 ? decodeOutput(result.stdout).trim() : null;

export function runTextSyncOrThrow(cmd: readonly string[], options: RunSyncOptions = {}): string {
  const result = runSync(cmd, options);
  if (result.cappedAt !== null || result.exitCode !== 0) {
    const ending = result.cappedAt === null ? endingOf(result) : `filled its ${result.cappedAt}-byte capture`;
    throw new Error(`${basename(cmd[0] ?? "")} ${ending}: ${decodeOutput(result.stderr).trim()}`);
  }
  return decodeOutput(result.stdout);
}

const PIPES_AFTER_EXIT_MS = 1000;

async function drainBounded(stream: ReadableStream<Uint8Array>, exited: Promise<number>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  let text = "";
  const cut = (): void => {
    reader.cancel().catch(() => undefined);
  };
  exited.then(
    () => {
      if (done) return;
      timer = setTimeout(cut, PIPES_AFTER_EXIT_MS);
      timer.unref();
    },
    () => undefined,
  );
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read())
      text += decoder.decode(next.value, { stream: true });
    return text + decoder.decode();
  } finally {
    done = true;
    clearTimeout(timer);
    reader.releaseLock();
  }
}

const LIVE_GROUPS = new Set<number>();
const FORWARDERS = (["SIGHUP", "SIGINT", "SIGTERM"] as const).map((signal) => {
  const forward = (): void => {
    for (const [step, waitMs] of [
      [signal, REAP_STEPS[0][1]],
      ["SIGKILL", 0],
    ] as const) {
      for (const id of LIVE_GROUPS) killProcessGroupId(id, step);
      for (let waited = 0; waited < waitMs && [...LIVE_GROUPS].some(processGroupExists); waited += 10)
        Bun.sleepSync(10);
    }
    for (const [name, handler] of FORWARDERS) runtimeProcess.off(name, handler);
    if (runtimeProcess.listenerCount(signal) === 0) processKill(runtimeProcess.pid, signal);
  };
  return [signal, forward] as const;
});

function listenForInterrupts(): void {
  for (const [signal, forward] of FORWARDERS)
    if (!runtimeProcess.listeners(signal).includes(forward)) runtimeProcess.on(signal, forward);
}

function releaseIdleListeners(): void {
  if (LIVE_GROUPS.size === 0) for (const [signal, forward] of FORWARDERS) runtimeProcess.off(signal, forward);
}

export async function runCaptured(
  cmd: readonly string[],
  options: Pick<RunSyncOptions, "cwd" | "env" | "timeout"> & { readonly signal?: AbortSignal } = {},
): Promise<{ exitCode: number | null; signal: string | null; stdout: string; stderr: string }> {
  if (options.signal?.aborted === true) return { exitCode: null, signal: "ABORT", stdout: "", stderr: "" };
  try {
    listenForInterrupts();
    const child = capturedSpawn([...cmd], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
      ...keyIfDefined("cwd", options.cwd),
      ...keyIfDefined("env", options.env),
      ...keyIfDefined("timeout", options.timeout),
    });
    LIVE_GROUPS.add(child.pid);
    let stopping: Promise<boolean> | undefined;
    const reap = (): void => {
      stopping ??= terminateAndReapProcessGroupId(child.pid);
    };
    options.signal?.addEventListener("abort", reap, { once: true });
    const exited = child.exited
      .then(async (code) => {
        reap();
        await stopping;
        return code;
      })
      .finally(() => {
        options.signal?.removeEventListener("abort", reap);
        LIVE_GROUPS.delete(child.pid);
        releaseIdleListeners();
      });
    const [stdout, stderr, code] = await Promise.all([
      drainBounded(child.stdout, exited),
      drainBounded(child.stderr, exited),
      exited,
    ]);
    const signal = child.signalCode === null ? null : String(child.signalCode);
    return { exitCode: signal === null ? code : null, signal, stdout, stderr };
  } catch (error) {
    releaseIdleListeners();
    return { exitCode: null, signal: null, stdout: "", stderr: errorMessage(error) };
  }
}

export async function runTextOrThrow(
  cmd: readonly string[],
  options: Parameters<typeof runCaptured>[1] = {},
): Promise<string> {
  const result = await runCaptured(cmd, options);
  if (result.exitCode !== 0)
    throw new Error(`${basename(cmd[0] ?? "")} ${endingOf(result)}: ${result.stderr.trim()}`);
  return result.stdout;
}
