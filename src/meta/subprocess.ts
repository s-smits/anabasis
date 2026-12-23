import {
  closeSync,
  existsSync,
  lockExclusiveSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "./filesystem.ts";
import { keyIfDefined } from "./json-shape.ts";
import { basename, dirname, join } from "./path.ts";
import { hostname, tmpdir } from "./os.ts";
import { asError, capturedSpawn, errorCode, errorMessage, raceTimed, runtimeProcess } from "./process.ts";
import { dlopen, FFIType } from "bun:ffi";

export { raceTimed };

type RuntimeSignal = NonNullable<Bun.Subprocess["signalCode"]>;

const processKill = runtimeProcess.kill.bind(runtimeProcess);

export const CAPTURE_MAX_BYTES = 64 * 1024 * 1024;
const EMPTY = new Uint8Array();
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const TERM_GRACE_MS = 100;
const REAP_STEPS = [
  ["SIGTERM", TERM_GRACE_MS],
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
        if (wait.signal?.aborted === true) return null;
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
    for (const id of LIVE_GROUPS) killProcessGroupId(id, signal);
    const until = performance.now() + TERM_GRACE_MS;
    while (performance.now() < until && [...LIVE_GROUPS].some(processGroupExists)) Bun.sleepSync(10);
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

const resolvedTools = new Map<string, string>();
let developerBinDirs: string[] | undefined;

export function activeDeveloperBinDirs(): string[] {
  if (developerBinDirs !== undefined) return developerBinDirs;
  developerBinDirs = [];
  if (runtimeProcess.platform !== "darwin") return developerBinDirs;
  try {
    const found = Bun.spawnSync({ cmd: ["xcode-select", "-p"], stdout: "pipe", stderr: "pipe" });
    const directory = found.success ? found.stdout.toString().trim() : "";
    if (directory !== "") {
      developerBinDirs = [
        join(directory, "usr", "bin"),
        join(directory, "Toolchains", "XcodeDefault.xctoolchain", "usr", "bin"),
      ];
    }
  } catch {
    // No xcode-select on this host: the bare name is the answer and PATH resolves it.
  }
  return developerBinDirs;
}

export function hostTool(name: string): string {
  const remembered = resolvedTools.get(name);
  if (remembered !== undefined) return remembered;
  const fromPath = (Bun.env.PATH ?? "")
    .split(":")
    .filter(Boolean)
    .map((dir) => join(dir, name))
    .find(existsSync);
  const direct =
    fromPath === join("/usr/bin", name)
      ? activeDeveloperBinDirs()
          .map((dir) => join(dir, name))
          .find(existsSync)
      : undefined;
  const answer = direct ?? fromPath ?? name;
  resolvedTools.set(name, answer);
  return answer;
}

export function sshOptions(destination: string): string[] {
  const uid = runtimeProcess.getuid?.();
  const directory = join(tmpdir(), `ana-ssh-${String(uid ?? runtimeProcess.pid)}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || (uid !== undefined && info.uid !== uid)) {
    throw new Error("the SSH control directory must be private and owned by this user");
  }
  const socket = join(
    directory,
    new Bun.CryptoHasher("sha256").update(destination).digest("hex").slice(0, 16),
  );
  const control =
    ENCODER.encode(socket).length + 17 < 104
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

let ownHolder = "";
const MAX_PID = runtimeProcess.platform === "darwin" ? 99_998 : 4_194_304;

function recordOf(pid: number): string | null {
  const { exitCode, stdout, stderr } = runSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], {
    env: { ...runtimeProcess.env, TZ: "UTC", LC_ALL: "C" },
  });
  if (exitCode !== 0 && (exitCode !== 1 || stderr.length > 0)) return null;
  const start = decodeOutput(stdout).trim();
  return start === "" ? "" : `${String(pid)} ${hostname()} ${start}`;
}

function ownRecord(): string {
  if (ownHolder === "") ownHolder = recordOf(runtimeProcess.pid) ?? "";
  return ownHolder;
}

const matchesRecord = (record: string, live: string): boolean =>
  live !== "" && (record === live || record.startsWith(`${live} `));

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
  if (!(pid > 0 && pid <= MAX_PID) || !record.startsWith(`${String(pid)} ${hostname()} `)) return null;
  const live = recordOf(pid);
  if (live === null) return { pid, note: "" };
  return matchesRecord(record, live) ? { pid, note: record.slice(live.length + 1) } : null;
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
  if (mine === "") throw new Error("cannot identify current process for lock");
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

const PROC_ALL_PIDS = 1;
const PROC_RUID_ONLY = 5;
const VNODE_PATH_INFO = 9;
const VNODE_INFO_BYTES = 152;
const PATH_BYTES = 1024;
const VNODE_PATH_INFO_BYTES = 2 * (VNODE_INFO_BYTES + PATH_BYTES);
const SHORT_BSD_INFO = 13;
const SHORT_BSD_INFO_BYTES = 64;
const PROGRAM_BYTES = 4096;
const FIRST_PIDS = 4096;
const SYMBOLS = {
  proc_listpids: { args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  proc_pidinfo: {
    args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
    returns: FFIType.i32,
  },
  proc_pidpath: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  proc_regionfilename: { args: [FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
} as const;
let libproc: ReturnType<typeof dlopen<typeof SYMBOLS>>["symbols"] | null = null;

function cString(buffer: Uint8Array): string | null {
  const end = buffer.indexOf(0);
  const text = DECODER.decode(end === -1 ? buffer : buffer.subarray(0, end));
  return text === "" ? null : text;
}

function listedPids(lib: NonNullable<typeof libproc>): Int32Array {
  const uid = runtimeProcess.getuid?.();
  const type = uid === undefined ? PROC_ALL_PIDS : PROC_RUID_ONLY;
  for (let room = FIRST_PIDS; ; room *= 2) {
    const pids = new Int32Array(room);
    const bytes = lib.proc_listpids(type, uid ?? 0, pids, pids.byteLength);
    if (bytes < 0) throw new Error("libproc could not list the host's processes");
    const count = Math.trunc(bytes / 4);
    if (count < room) return pids.subarray(0, count);
  }
}

export function processTable() {
  libproc ??= dlopen("/usr/lib/libproc.dylib", SYMBOLS).symbols;
  const lib = libproc;
  const info = new Uint8Array(VNODE_PATH_INFO_BYTES);
  const bsd = new DataView(new ArrayBuffer(SHORT_BSD_INFO_BYTES));
  const bsdBytes = new Uint8Array(bsd.buffer);
  const path = new Uint8Array(PROGRAM_BYTES);
  return [...listedPids(lib)].map((pid) => {
    const filled = lib.proc_pidinfo(pid, VNODE_PATH_INFO, 0, info, info.byteLength);
    const cwd =
      filled === info.byteLength
        ? cString(info.subarray(VNODE_INFO_BYTES, VNODE_INFO_BYTES + PATH_BYTES))
        : null;
    const pathLen = lib.proc_pidpath(pid, path, path.byteLength);
    const regionLen = pathLen > 0 ? pathLen : lib.proc_regionfilename(pid, 0, path, path.byteLength);
    const kin =
      lib.proc_pidinfo(pid, SHORT_BSD_INFO, 0, bsdBytes, SHORT_BSD_INFO_BYTES) === SHORT_BSD_INFO_BYTES;
    return {
      pid,
      ppid: kin ? bsd.getUint32(4, true) : 0,
      pgid: kin ? bsd.getUint32(8, true) : 0,
      cwd,
      program: regionLen > 0 ? cString(path.subarray(0, regionLen)) : null,
    };
  });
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
  const places = Math.max(1, Math.min(Math.floor(width) || 1, items.length));
  await Promise.all(Array.from({ length: places }, worker));
  if (failure !== undefined) throw asError(failure.thrown);
  return results;
}
