import { dlopen, FFIType, ptr, read } from "bun:ffi";
import {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isNumber } from "./json-shape.ts";
import { dirname, join, resolve } from "./path.ts";
import { runtimeProcess } from "./process.ts";

export {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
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

const DARWIN_EXDEV = 18;
const DARWIN_ENOTSUP = 45;
let darwinClone: ((src: string, dst: string) => number | null) | undefined;

function tryDarwinClone(source: string, destination: string): number | null {
  if (runtimeProcess.platform !== "darwin") return DARWIN_ENOTSUP;
  darwinClone ??= (() => {
    const { clonefile, __error: errPtr } = dlopen("/usr/lib/libSystem.B.dylib", {
      clonefile: { args: [FFIType.cstring, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
      __error: { args: [], returns: FFIType.ptr },
    }).symbols;
    return (src: string, dst: string) => {
      if (clonefile(ptr(Buffer.from(`${src}\0`)), ptr(Buffer.from(`${dst}\0`)), 0) === 0) return null;
      const p = errPtr();
      return isNumber(p) ? read.i32(p, 0) : -1;
    };
  })();
  return darwinClone(source, destination);
}

export function cloneDirectory(
  source: string,
  destination: string,
  tryClone: (src: string, dst: string) => number | null = tryDarwinClone,
): void {
  const errno = tryClone(source, destination);
  if (errno === null) return;
  if (errno !== DARWIN_EXDEV && errno !== DARWIN_ENOTSUP)
    throw new Error(`Cannot clone the toolchain (errno ${String(errno)}).`);
  if (lstatSync(destination, { throwIfNoEntry: false }) !== undefined)
    throw new Error(`Cannot clone the toolchain: ${destination} already exists.`);
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true });
  const staged = join(parent, `.clone-${String(runtimeProcess.pid)}-${crypto.randomUUID().slice(0, 8)}`);
  try {
    cpSync(source, staged, { recursive: true, verbatimSymlinks: true });
    renameSync(staged, destination);
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    throw error;
  }
}

function checkLockWait(signal?: AbortSignal, deadlineMs?: number): void {
  if (signal?.aborted === true) throw new Error("aborted while waiting for file lock");
  if (deadlineMs !== undefined && Date.now() >= deadlineMs)
    throw new Error("timed out waiting for file lock");
}

async function awaitWithAbort(
  promise: Promise<void>,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<void> {
  if (signal?.aborted === true) throw new Error("aborted while waiting for file lock");
  checkLockWait(signal, deadlineMs);
  if (signal === undefined && deadlineMs === undefined) return await promise;
  const gate = Promise.withResolvers<never>();
  const onAbort = () => gate.reject(new Error("aborted while waiting for file lock"));
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer =
    deadlineMs === undefined
      ? undefined
      : setTimeout(
          () => gate.reject(new Error("timed out waiting for file lock")),
          Math.max(1, deadlineMs - Date.now()),
        );
  try {
    await Promise.race([promise, gate.promise]);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function withAsyncFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options?: { readonly signal?: AbortSignal | undefined; readonly deadlineMs?: number | undefined },
): Promise<T> {
  const { signal, deadlineMs } = options ?? {};
  checkLockWait(signal, deadlineMs);
  mkdirSync(dirname(lockPath), { recursive: true });
  const key = resolve(lockPath);
  const prior = ASYNC_LOCKS.get(key) ?? Promise.resolve();
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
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
    // SAFETY: wait for `tail` before deleting `key` so an aborted waiter cannot break queue exclusion.
    const clear = () => {
      if (ASYNC_LOCKS.get(key) === tail) ASYNC_LOCKS.delete(key);
    };
    tail.then(clear, clear);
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
