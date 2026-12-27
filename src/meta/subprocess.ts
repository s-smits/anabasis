import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import {
  closeSync,
  lockExclusiveSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "./filesystem.ts";
import { developerTool } from "./darwin.ts";
import { capturedJsonParse, capturedJsonStringify } from "./json-runtime.ts";
import { asRecord, isString, keyIfDefined } from "./json-shape.ts";
import { basename, dirname, join } from "./path.ts";
import { hostname, tmpdir } from "./os.ts";
import { asError, capturedSpawn, errorCode, errorMessage, raceTimed, runtimeProcess } from "./process.ts";

export { raceTimed };

type RuntimeSignal = NonNullable<Bun.Subprocess["signalCode"]>;

const processKill = runtimeProcess.kill.bind(runtimeProcess);

export const CAPTURE_MAX_BYTES = 64 * 1024 * 1024;
const EMPTY = new Uint8Array();
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const GRACE_MS = 500;
const POLL_MS = 10;
const INIT_PID = 1;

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

const targetsOf = (group: number): number[] =>
  Number.isSafeInteger(group) && group > INIT_PID ? [-group, group] : [];

function answers(target: number): boolean {
  try {
    processKill(target, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

const within = (ms: number): (() => boolean) => {
  const until = performance.now() + ms;
  return () => performance.now() < until;
};

export function killProcessGroupId(processGroupId: number, signal: RuntimeSignal): void {
  for (const target of targetsOf(processGroupId)) {
    try {
      processKill(target, signal);
      return;
    } catch {
      // the group has ended, or the process leads none
    }
  }
}

export const killProcessGroup = (child: Bun.Subprocess, signal: RuntimeSignal): void =>
  killProcessGroupId(child.pid, signal);

export const processGroupExists = (processGroupId: number): boolean =>
  targetsOf(processGroupId).some(answers);

export async function terminateAndReapProcessGroupId(processGroupId: number): Promise<boolean> {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    killProcessGroupId(processGroupId, signal);
    const waiting = within(GRACE_MS);
    while (processGroupExists(processGroupId) && waiting()) await Bun.sleep(POLL_MS);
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

interface LineBound {
  readonly maxBytes: number;
  readonly overflow: string;
}

export function lineBuffer({ maxBytes, overflow }: LineBound) {
  let held = "";
  return {
    add: (text: string) => {
      held += text;
      if (held.length > maxBytes) throw new Error(overflow);
    },
    next: () => {
      const end = held.indexOf("\n");
      if (end === -1) return null;
      const line = held.slice(0, end);
      held = held.slice(end + 1);
      return line;
    },
    rest: () => {
      const tail = held;
      held = "";
      return tail === "" ? null : tail;
    },
  };
}

export function createLineReader(stream: ReadableStream<Uint8Array>, bound: LineBound) {
  const [reader, decoder, lines] = [stream.getReader(), new TextDecoder("utf-8"), lineBuffer(bound)];
  return {
    nextLine: async (wait: Parameters<typeof raceTimed>[1]) => {
      for (;;) {
        const line = lines.next();
        if (line !== null) return line;
        if (wait.signal?.aborted === true) return null;
        const chunk = await raceTimed(reader.read(), wait);
        if (chunk.done) return lines.rest();
        lines.add(decoder.decode(chunk.value, { stream: true }));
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
  let text = "";
  const cut = (): void => {
    reader.cancel().catch(() => undefined);
  };
  exited.then(
    () => {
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
    clearTimeout(timer);
    reader.releaseLock();
  }
}

const LIVE_GROUPS = new Set<number>();
const FORWARDERS = (["SIGHUP", "SIGINT", "SIGTERM"] as const).map((signal) => {
  const forward = (): void => {
    for (const id of LIVE_GROUPS) killProcessGroupId(id, signal);
    const waiting = within(GRACE_MS);
    while ([...LIVE_GROUPS].some(processGroupExists) && waiting()) Bun.sleepSync(POLL_MS);
    for (const id of LIVE_GROUPS) killProcessGroupId(id, "SIGKILL");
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
    options.signal?.addEventListener("abort", reap);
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

const resolvedTools = new Map<string, string>();

export function hostTool(name: string): string {
  let answer = resolvedTools.get(name);
  if (answer === undefined) {
    answer = developerTool(Bun.which(name, { PATH: Bun.env.PATH ?? "" }) ?? name);
    resolvedTools.set(name, answer);
  }
  return answer;
}

const PRIVATE = 0o700;
const LONGEST_SOCKET = 86;

export function sshOptions(destination: string): string[] {
  const uid = runtimeProcess.getuid?.();
  const directory = join(tmpdir(), `ana-ssh-${String(uid)}`);
  mkdirSync(directory, { recursive: true, mode: PRIVATE });
  const info = lstatSync(directory);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== uid) {
    throw new Error("the SSH control directory must be private and owned by this user");
  }
  const socket = join(directory, String(Bun.hash(destination)));
  const control =
    ENCODER.encode(socket).length <= LONGEST_SOCKET
      ? ["ControlMaster=auto", "ControlPersist=300", `ControlPath=${socket}`]
      : ["ControlPath=none"];
  return [
    "BatchMode=yes",
    "ConnectTimeout=20",
    "ServerAliveInterval=15",
    "ServerAliveCountMax=2",
    ...control,
  ].flatMap((option) => ["-o", option]);
}

let ownHolder: string | null = null;

function recordOf(pid: number): string | null {
  const { stdout } = runSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], {
    env: { PATH: runtimeProcess.env.PATH ?? "/usr/bin:/bin", TZ: "UTC", LC_ALL: "C" },
  });
  const start = decodeOutput(stdout).trim();
  return start === "" ? null : `${String(pid)} ${hostname()} ${start}`;
}

function ownRecord(): string {
  ownHolder ??= recordOf(runtimeProcess.pid);
  if (ownHolder === null) throw new Error("cannot identify current process for lock");
  return ownHolder;
}

const matchesRecord = (record: string, live: string): boolean =>
  record === live || record.startsWith(`${live} `);

export function recordIn(file: string): string {
  try {
    return readlinkSync(file);
  } catch {
    return "";
  }
}

export function holderOf(file: string): { readonly pid: number; readonly note: string } | null {
  const record = recordIn(file);
  const pid = Number.parseInt(record, 10);
  if (!(pid > 0)) return null;
  const live = recordOf(pid) ?? (answers(pid) ? record : null);
  return live !== null && matchesRecord(record, live) ? { pid, note: record.slice(live.length + 1) } : null;
}

export const held = (file: string): boolean => holderOf(file) !== null;
export const hold = (file: string, note = ""): boolean => take(file, note) !== null;

function locked<T>(file: string, act: () => T): T {
  const guard = openSync(dirname(file), "r");
  try {
    lockExclusiveSync(guard);
    return act();
  } finally {
    closeSync(guard);
  }
}

function writeLink(file: string, target: string): void {
  const written = `${file}.next`;
  rmSync(written, { force: true });
  symlinkSync(target, written);
  renameSync(written, file);
}

export function take(
  file: string,
  note = "",
  allow: (replaced: string) => boolean = () => true,
): string | null {
  const mine = ownRecord();
  return locked(file, () => {
    if (held(file)) return null;
    const replaced = recordIn(file);
    if (!allow(replaced)) return null;
    writeLink(file, note === "" ? mine : `${mine} ${note}`);
    return replaced;
  });
}

export function release(file: string, restore = ""): void {
  try {
    locked(file, () => {
      if (!matchesRecord(recordIn(file), ownRecord())) return;
      if (restore === "") rmSync(file);
      else writeLink(file, restore);
    });
  } catch {
    // A record left behind reads as free once this process ends.
  }
}

const STDERR_TAIL_CHARS = 2048;

export const SECRET_ENV_NAME = /(?:_TOKEN|_KEY|_SECRET|_PASSWORD|_CREDENTIALS?)(?:_?\d+|_JSON)?$/iu;
export const SECRET_STDIN_FLAG = "ANA_SECRET_STDIN";
const SECRET_FLUSH_MS = 5000;

export function splitSecretEnv(env: Readonly<Record<string, string | undefined>>): {
  readonly clean: Record<string, string | undefined>;
  readonly secrets: Record<string, string>;
} {
  const clean: Record<string, string | undefined> = {};
  const secrets: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (key === SECRET_STDIN_FLAG) continue;
    if (value !== undefined && SECRET_ENV_NAME.test(key)) secrets[key] = value;
    else clean[key] = value;
  }
  return { clean, secrets };
}

export function loadSecretStdin(): void {
  if (runtimeProcess.env.ANA_SECRET_STDIN !== "1") return;
  delete runtimeProcess.env.ANA_SECRET_STDIN;
  const raw = readFileSync(0, "utf8").trim();
  if (raw === "") throw new Error(`${SECRET_STDIN_FLAG} was set but stdin held no credentials`);
  const parsed = asRecord(capturedJsonParse(raw));
  if (parsed === null) throw new Error(`${SECRET_STDIN_FLAG} stdin payload must be a JSON object`);
  for (const [key, value] of Object.entries(parsed)) {
    if (isString(value)) runtimeProcess.env[key] = value;
  }
}

export async function spawnDetachedWithSecretStdin(
  command: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly stdout: number;
    readonly stderr: number;
    readonly useSecretStdin: boolean;
  },
): Promise<number> {
  const [bin, ...args] = command;
  if (bin === undefined) throw new Error("spawnDetachedWithSecretStdin requires a command");
  const { clean, secrets } = options.useSecretStdin
    ? splitSecretEnv(options.env)
    : {
        clean: Object.fromEntries(Object.entries(options.env).filter(([key]) => key !== SECRET_STDIN_FLAG)),
        secrets: {},
      };
  const hasSecrets = Object.keys(secrets).length > 0;
  const child = nodeSpawn(bin, args, {
    cwd: options.cwd,
    env: hasSecrets ? { ...clean, [SECRET_STDIN_FLAG]: "1" } : clean,
    detached: true,
    stdio: [hasSecrets ? "pipe" : "ignore", options.stdout, options.stderr],
  });
  const pid = await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => {
      if (child.pid === undefined) reject(new Error(`failed to spawn ${bin}`));
      else resolve(child.pid);
    });
  });
  child.on("error", () => undefined);
  const { stdin } = child;
  if (hasSecrets && stdin !== null) {
    const flushed = new Promise<void>((resolve, reject) => {
      stdin.once("error", reject);
      stdin.end(`${capturedJsonStringify(secrets)}\n`, () => resolve());
    });
    await raceTimed(flushed, {
      ms: SECRET_FLUSH_MS,
      signal: null,
      onAbort: "",
      onTimeout: () => new Error(`timed out delivering secrets to ${bin}`),
    });
  }
  child.unref();
  return pid;
}

export function spawnWithSecretFd(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env: Record<string, string | undefined>;
    readonly signal?: AbortSignal;
    readonly secret: string;
  },
): ChildProcess & { readonly stdin: Writable; readonly stdout: Readable; readonly stderrTail: () => string } {
  const child = nodeSpawn(command, args, {
    ...keyIfDefined("cwd", options.cwd),
    env: options.env,
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    ...keyIfDefined("signal", options.signal),
  });
  let tail = "";
  const redact = (text: string) =>
    options.secret === "" ? text : text.replaceAll(options.secret, "[redacted]");
  child.stderr?.on("data", (chunk: Buffer | string) => {
    tail = redact(`${tail}${String(chunk)}`).slice(-STDERR_TAIL_CHARS);
  });
  child.stderr?.on("error", () => undefined);
  const fd3 = child.stdio[3];
  if (fd3 !== null && fd3 !== undefined && "end" in fd3) {
    fd3.on("error", () => undefined);
    fd3.end(options.secret);
  }
  const { stdin, stdout } = child;
  if (stdin === null || stdout === null) throw new Error("spawnWithSecretFd did not open stdin/stdout pipes");
  return Object.assign(child, { stdin, stdout, stderrTail: () => tail.trim() });
}

export async function pooled<Item, Result>(
  items: readonly Item[],
  width: number,
  run: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results: Result[] = [];
  let failure: { readonly thrown: unknown } | undefined;
  const queue = items.entries();
  const worker = async (): Promise<void> => {
    for (const [index, item] of queue) {
      if (failure !== undefined) return;
      try {
        results[index] = await run(item);
      } catch (error) {
        failure ??= { thrown: error };
      }
    }
  };
  const places = Math.min(Math.max(1, Math.floor(width) || 1), items.length);
  await Promise.all(Array.from({ length: places }, worker));
  if (failure !== undefined) throw asError(failure.thrown);
  return results;
}
