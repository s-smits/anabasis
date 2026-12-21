import { dlopen, FFIType, ptr, read } from "bun:ffi";
import {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isNumber } from "./json-shape.ts";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "./path.ts";
import { raceTimed, runtimeProcess } from "./process.ts";
import { crc32, inflateRawSync } from "node:zlib";

export {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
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
    await raceTimed(prior, {
      ms: deadlineMs === undefined ? null : Math.max(1, deadlineMs - Date.now()),
      signal: signal ?? null,
      onAbort: "aborted while waiting for file lock",
      onTimeout: "timed out waiting for file lock",
    });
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

export function containsPath(path: string, root: string, slash = sep): boolean {
  return path === root || path.startsWith(root.endsWith(slash) ? root : `${root}${slash}`);
}

export const posixContainsPath = (path: string, root: string): boolean => containsPath(path, root, "/");

export function assertContainedNoSymlink(root: string, target: string): string {
  const [absRoot, absTarget] = [resolve(root), resolve(target)];
  if (!containsPath(absTarget, absRoot)) throw new Error(`${target} lies outside ${root}`);
  let cur = absRoot;
  for (const part of relative(absRoot, absTarget).split(sep)) {
    if (part === "") continue;
    cur = join(cur, part);
    const stat = lstatSync(cur, { throwIfNoEntry: false });
    if (stat === undefined) break;
    if (stat.isSymbolicLink()) throw new Error(`${cur} must not be a symbolic link`);
  }
  if (
    lstatSync(absRoot, { throwIfNoEntry: false }) !== undefined &&
    lstatSync(absTarget, { throwIfNoEntry: false }) !== undefined &&
    !containsPath(realpathSync(absTarget), realpathSync(absRoot))
  ) {
    throw new Error(`${target} resolves outside ${root}`);
  }
  return absTarget;
}

const isContained = (root: string, target: string, dir: boolean): boolean => {
  try {
    const stat = lstatSync(assertContainedNoSymlink(root, target));
    return dir ? stat.isDirectory() : stat.isFile();
  } catch {
    return false;
  }
};
export const isContainedRegularFile = (root: string, file: string): boolean => isContained(root, file, false);
export const isContainedRealDir = (root: string, dir: string): boolean => isContained(root, dir, true);

function symlinkEscapesRoot(absRoot: string, cur: string, full: string): boolean {
  const target = readlinkSync(full);
  const rel = normalize(join(relative(absRoot, cur), target));
  if (isAbsolute(target) || rel === ".." || rel.startsWith(`..${sep}`)) return true;
  if (lstatSync(resolve(dirname(full), target), { throwIfNoEntry: false }) === undefined) return false;
  try {
    return !containsPath(realpathSync(full), absRoot);
  } catch {
    return true;
  }
}

function hasBadSymlink(dir: string, allowContained: boolean): boolean {
  const root = lstatSync(dir, { throwIfNoEntry: false });
  if (root === undefined) return false;
  if (root.isSymbolicLink() || !root.isDirectory()) return allowContained || root.isSymbolicLink();
  const absRoot = allowContained ? realpathSync(dir) : dir;
  const walk = (cur: string): boolean =>
    readdirSync(cur, { withFileTypes: true }).some((entry) => {
      const full = join(cur, entry.name);
      if (entry.isSymbolicLink()) return !allowContained || symlinkEscapesRoot(absRoot, cur, full);
      return entry.isDirectory() && walk(full);
    });
  return walk(absRoot);
}

export const hasSymlinkInTree = (dir: string): boolean => hasBadSymlink(dir, false);
export const hasEscapingSymlinkInTree = (dir: string): boolean => hasBadSymlink(dir, true);

const LOCAL = 0x04_03_4b_50;
const CENTRAL = 0x02_01_4b_50;
const END = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const NONE = { members: [], used: 0 };

export function zipMembers(
  bytes: Buffer,
  most: number,
): { members: { readonly path: string; readonly data: Buffer }[]; used: number } {
  try {
    if (bytes.readUInt32LE(0) !== LOCAL) return NONE;
    const end = bytes.lastIndexOf(END, bytes.length - 22);
    if (end === -1 || end < bytes.length - 22 - 0xff_ff) return NONE;
    const members: { readonly path: string; readonly data: Buffer }[] = [];
    const seen = new Set<string>();
    let used = 0;
    let at = bytes.readUInt32LE(end + 16);
    for (let left = bytes.readUInt16LE(end + 10); left > 0; left -= 1) {
      if (bytes.readUInt32LE(at) !== CENTRAL) return NONE;
      const method = bytes.readUInt16LE(at + 10);
      const packed = bytes.readUInt32LE(at + 20);
      const size = bytes.readUInt32LE(at + 24);
      const named = bytes.readUInt16LE(at + 28);
      const path = bytes.toString("utf8", at + 46, at + 46 + named);
      const local = bytes.readUInt32LE(at + 42);
      at += 46 + named + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
      if ((method !== 0 && method !== 8) || path.endsWith("/")) continue;
      if (seen.has(path)) return NONE;
      seen.add(path);
      used += size;
      if (used > most || bytes.readUInt32LE(local) !== LOCAL) return NONE;
      const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
      const raw = bytes.subarray(start, start + packed);
      const data = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) });
      if (data.length !== size) return NONE;
      members.push({ path, data });
    }
    return { members, used };
  } catch {
    return NONE;
  }
}

const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function decodeUtf8Strict(bytes: Uint8Array): string | undefined {
  try {
    return UTF8_STRICT.decode(bytes);
  } catch {
    return undefined;
  }
}

export function zipTexts(
  bytes: Buffer,
  most: number,
): { members: { readonly path: string; readonly text: string }[]; used: number } {
  const { members: raw, used } = zipMembers(bytes, most);
  const members = raw.flatMap(({ path, data }) => {
    const text = decodeUtf8Strict(data);
    return text === undefined ? [] : [{ path, text }];
  });
  return { members, used };
}

export function storedZip(
  members: readonly { readonly path: string; readonly text: string | Buffer }[],
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { path, text } of members) {
    const name = Buffer.from(path);
    const data = Buffer.from(text);
    const fields = Buffer.alloc(24);
    fields.writeUInt16LE(0x08_00, 0);
    fields.writeUInt32LE(crc32(data), 8);
    fields.writeUInt32LE(data.length, 12);
    fields.writeUInt32LE(data.length, 16);
    fields.writeUInt16LE(name.length, 20);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(LOCAL, 0);
    fields.copy(head, 6);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL, 0);
    fields.copy(central, 8);
    central.writeUInt32LE(offset, 42);
    locals.push(head, name, data);
    centrals.push(central, name);
    offset += head.length + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  END.copy(end);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
