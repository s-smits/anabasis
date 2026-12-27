import { dlopen, FFIType } from "bun:ffi";
import {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";
import { keyIfDefined } from "./json-shape.ts";
import { dirname, isAbsolute, join, relative, resolve, sep } from "./path.ts";
import { errorCode, runtimeProcess } from "./process.ts";
import { crc32, inflateRawSync } from "node:zlib";

export {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
};
export {
  accessSync,
  appendFileSync,
  chmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  mkdtempSync,
  opendirSync,
  readFileSync,
  rmdirSync,
  statfsSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from "node:fs";
// oxlint-disable-next-line import/no-default-export -- `node:fs`'s default export, re-exported so a default import has its one route through src/meta (`ana/require-meta-runtime-import`)
export { default } from "node:fs";
export type { Dirent } from "node:fs";
export type { Stats };

export function writeNested(path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

export { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";

type Flock = (fd: number, operation: number) => number;
let flock: Flock | undefined;

const LOCK_EX = 2;
const LOCK_NB = 4;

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

export const copyTree = (from: string, to: string, wanted?: (path: string) => boolean): void =>
  cpSync(from, to, { recursive: true, verbatimSymlinks: true, ...keyIfDefined("filter", wanted) });

const LOCK_POLL_MS = 40;

export async function withAsyncFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  { signal, deadlineMs = Infinity }: { signal?: AbortSignal | undefined; deadlineMs?: number } = {},
): Promise<T> {
  mkdirSync(dirname(lockPath), { recursive: true });
  const fd = openSync(lockPath, "a");
  try {
    for (;;) {
      if (signal?.aborted === true) throw new Error("aborted while waiting for file lock");
      if (Date.now() >= deadlineMs) throw new Error("timed out waiting for file lock");
      if (flockFn()(fd, LOCK_EX | LOCK_NB) === 0) return await fn();
      await Bun.sleep(LOCK_POLL_MS);
    }
  } finally {
    closeSync(fd);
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
  cloneFile(path, temp);
  renameSync(temp, path);
}

export function replaceFile(path: string, content: string): void {
  const temp = `${path}.tmp-${crypto.randomUUID()}`;
  try {
    writeFileSync(temp, content, { flag: "wx" });
    if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true) rmSync(path, { recursive: true });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function containsPath(path: string, root: string, slash = sep): boolean {
  return path === root || path.startsWith(root.endsWith(slash) ? root : `${root}${slash}`);
}

export const posixContainsPath = (path: string, root: string): boolean => containsPath(path, root, "/");

type ContainedFault = "outside" | "missing" | "escapes" | "kind";

export function realInside(
  root: string,
  rel: string,
  options: { readonly strict?: boolean; readonly kind?: "file" | "dir" } = {},
):
  | { readonly ok: true; readonly path: string; readonly stat: Stats }
  | { readonly ok: false; readonly fault: ContainedFault } {
  const base = realpathSync(root);
  const resolved = resolve(base, rel);
  const inside = (path: string) => containsPath(path, base) && (options.strict !== true || path !== base);
  if (!inside(resolved)) return { ok: false, fault: "outside" };
  if (!existsSync(resolved)) return { ok: false, fault: "missing" };
  const real = realpathSync(resolved);
  if (!inside(real)) return { ok: false, fault: "escapes" };
  const stat = statSync(real);
  if ((options.kind === "file" && !stat.isFile()) || (options.kind === "dir" && !stat.isDirectory())) {
    return { ok: false, fault: "kind" };
  }
  return { ok: true, path: real, stat };
}

export function assertContainedNoSymlink(root: string, target: string): string {
  const [absRoot, absTarget] = [resolve(root), resolve(target)];
  if (!containsPath(absTarget, absRoot)) throw new Error(`${target} lies outside ${root}`);
  let cur = absRoot;
  for (const part of relative(absRoot, absTarget).split(sep).filter(Boolean)) {
    cur = join(cur, part);
    const stat = lstatSync(cur, { throwIfNoEntry: false });
    if (stat === undefined) break;
    if (stat.isSymbolicLink()) throw new Error(`${cur} must not be a symbolic link`);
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

function symlinkEscapesRoot(absRoot: string, full: string): boolean {
  const target = readlinkSync(full);
  if (isAbsolute(target) || !containsPath(resolve(dirname(full), target), absRoot)) return true;
  try {
    return !containsPath(realpathSync(full), absRoot);
  } catch (error) {
    return errorCode(error) !== "ENOENT";
  }
}

function hasBadSymlink(dir: string, allowContained: boolean): boolean {
  const root = lstatSync(dir, { throwIfNoEntry: false });
  if (root === undefined) return false;
  if (!root.isDirectory()) return allowContained || root.isSymbolicLink();
  const absRoot = realpathSync(dir);
  const walk = (cur: string): boolean =>
    readdirSync(cur, { withFileTypes: true }).some((entry) => {
      const full = join(cur, entry.name);
      if (entry.isSymbolicLink()) return !allowContained || symlinkEscapesRoot(absRoot, full);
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
    const end = bytes.lastIndexOf(END, bytes.length - 22);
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
      const data = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: most });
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
    const head = Buffer.alloc(30);
    head.writeUInt32LE(LOCAL, 0);
    head.writeUInt16LE(0x08_00, 6);
    head.writeUInt32LE(crc32(data), 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL, 0);
    head.copy(central, 8, 6);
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
