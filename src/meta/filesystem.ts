import { dlopen, FFIType } from "bun:ffi";
import {
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "./path.ts";
import { runtimeProcess } from "./process.ts";

export {
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
};
export {
  accessSync,
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  mkdtempSync,
  opendirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  statfsSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from "node:fs";
// oxlint-disable-next-line import/no-default-export -- `node:fs`'s default export, re-exported so a default import has its one route through src/meta (`ana/require-meta-runtime-import`)
export { default } from "node:fs";
export type { Dirent, Stats } from "node:fs";

export { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";

type Flock = (fd: number, operation: number) => number;
let flock: Flock | undefined;

const LOCK_EX = 2;
const LOCK_NB = 4;
const ASYNC_LOCKS = new Map<string, Promise<void>>();

function flockFn(): Flock {
  flock ??= dlopen(runtimeProcess.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  }).symbols.flock;
  return flock;
}

export function lockExclusiveSync(fd: number): void {
  if (flockFn()(fd, LOCK_EX) !== 0) throw new Error(`cannot lock file descriptor ${String(fd)}`);
}

export function withFileLock<T>(lockPath: string, fn: () => T): T {
  mkdirSync(dirname(lockPath), { recursive: true });
  const fd = openSync(lockPath, "a");
  try {
    lockExclusiveSync(fd);
    return fn();
  } finally {
    closeSync(fd);
  }
}

export function cloneDirectory(source: string, destination: string): void {
  const { clonefile } = dlopen("/usr/lib/libSystem.B.dylib", {
    clonefile: { args: [FFIType.cstring, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
  }).symbols;
  if (clonefile(Buffer.from(`${source}\0`), Buffer.from(`${destination}\0`), 0) !== 0)
    throw new Error("Cannot clone the toolchain. The harness and solve must share an APFS volume.");
}

async function awaitWithAbort(
  promise: Promise<void>,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<void> {
  if (signal?.aborted === true) throw new Error("aborted while waiting for file lock");
  if (deadlineMs !== undefined && Date.now() >= deadlineMs)
    throw new Error("timed out waiting for file lock");
  const waiters: Promise<void>[] = [promise];
  let onAbort: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (signal !== undefined) {
    waiters.push(
      new Promise<void>((_resolve, reject) => {
        onAbort = () => reject(new Error("aborted while waiting for file lock"));
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    );
  }
  if (deadlineMs !== undefined) {
    waiters.push(
      new Promise<void>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("timed out waiting for file lock")),
          Math.max(1, deadlineMs - Date.now()),
        );
      }),
    );
  }
  try {
    await Promise.race(waiters);
  } finally {
    if (onAbort !== undefined && signal !== undefined) signal.removeEventListener("abort", onAbort);
    if (timer !== undefined) clearTimeout(timer);
  }
}

function checkLockWait(signal?: AbortSignal, deadlineMs?: number): void {
  if (signal?.aborted === true) throw new Error("aborted while waiting for file lock");
  if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
    throw new Error("timed out waiting for file lock");
  }
}

export async function withAsyncFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options?: { readonly signal?: AbortSignal | undefined; readonly deadlineMs?: number | undefined },
): Promise<T> {
  const signal = options?.signal;
  const deadlineMs = options?.deadlineMs;
  checkLockWait(signal, deadlineMs);
  mkdirSync(dirname(lockPath), { recursive: true });
  const key = resolve(lockPath);
  const prior = ASYNC_LOCKS.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const tail = prior.then(() => gate);
  ASYNC_LOCKS.set(key, tail);
  try {
    await awaitWithAbort(prior, signal, deadlineMs);
    checkLockWait(signal, deadlineMs);
    const fd = openSync(lockPath, "a");
    try {
      while (flockFn()(fd, LOCK_EX | LOCK_NB) !== 0) {
        await Bun.sleep(40);
        checkLockWait(signal, deadlineMs);
      }
      return await fn();
    } finally {
      closeSync(fd);
    }
  } finally {
    release();
    if (ASYNC_LOCKS.get(key) === tail) ASYNC_LOCKS.delete(key);
  }
}

export function cloneFile(source: string, destination: string): void {
  copyFileSync(source, destination, constants.COPYFILE_FICLONE);
}

export function readHeadSync(path: string, bytes: number): Buffer {
  const fd = openSync(path, "r");
  const head = Buffer.allocUnsafe(bytes);
  try {
    return head.subarray(0, readSync(fd, head, 0, bytes, 0));
  } finally {
    closeSync(fd);
  }
}

export function detachHardlink(path: string): void {
  const temp = `${path}.private`;
  try {
    cloneFile(path, temp);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export function replaceFile(path: string, content: string): void {
  const temp = `${path}.tmp-${crypto.randomUUID()}`;
  let created = false;
  let backup: string | null = null;
  try {
    writeFileSync(temp, content, { flag: "wx" });
    created = true;
    if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true) {
      backup = `${path}.old-${crypto.randomUUID()}`;
      renameSync(path, backup);
    }
    renameSync(temp, path);
    created = false;
    if (backup !== null) rmSync(backup, { recursive: true, force: true });
  } catch (error) {
    if (backup !== null && lstatSync(path, { throwIfNoEntry: false }) === undefined) {
      try {
        renameSync(backup, path);
      } catch {
        // Best-effort restore of displaced directory when rename fails.
      }
    }
    if (created) rmSync(temp, { force: true });
    throw error;
  }
}
