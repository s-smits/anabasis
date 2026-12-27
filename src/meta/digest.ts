import { closeSync, lstatSync, openSync, readlinkSync, readSync, statSync } from "./filesystem.ts";
import { join } from "./path.ts";
import { capturedJsonStringify as stringify } from "./json-runtime.ts";
import { isBoolean, isNumber, isObject, isString, type JsonValue } from "./json-shape.ts";

export const sha256 = (value: string | Uint8Array): string =>
  new Bun.CryptoHasher("sha256").update(value).digest("hex");

const FILE_CHUNK = Buffer.alloc(1 << 20);
const [FILE_HASH_CAP, RACY_MS] = [50_000, 2000];
const FILE_HASHES = new Map<string, string>();

function hashFileRaw(path: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  const fd = openSync(path, "r");
  try {
    for (let read = readSync(fd, FILE_CHUNK); read > 0; read = readSync(fd, FILE_CHUNK)) {
      hasher.update(FILE_CHUNK.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hasher.digest("hex");
}

function fileHash(full: string, stat: NonNullable<ReturnType<typeof lstatSync>>): string {
  if (Math.abs(Date.now() - Number(stat.ctimeMs)) < RACY_MS) return hashFileRaw(full);
  const key = `${String(stat.dev)}:${String(stat.ino)}:${String(stat.size)}:${String(stat.mtimeMs)}:${String(stat.ctimeMs)}`;
  const digest = FILE_HASHES.get(key) ?? hashFileRaw(full);
  FILE_HASHES.set(key, digest);
  if (FILE_HASHES.size > FILE_HASH_CAP) FILE_HASHES.clear();
  return digest;
}

export const sha256OfFile = (path: string): string => fileHash(path, statSync(path));

export const pathsUnder = (dir: string): string[] =>
  [...new Bun.Glob("**").scanSync({ cwd: dir, dot: true, onlyFiles: false })].toSorted();

export const statEntries = (dir: string) =>
  pathsUnder(dir).map((path) => {
    const full = join(dir, path);
    return { path, full, stat: lstatSync(full) };
  });

const stampOf = (entries: ReturnType<typeof statEntries>): string =>
  sha256(
    entries
      .map(
        ({ path, stat }) =>
          `${path}\0${String(stat.size)}\0${String(stat.mtimeMs)}\0${String(stat.ctimeMs)}\0${String(stat.mode)}\0${String(stat.ino)}`,
      )
      .join("\0\0"),
  );

export const entryContent = ({ path, full, stat }: ReturnType<typeof statEntries>[number]) => ({
  path,
  mode: stat.mode,
  content: stat.isSymbolicLink() ? readlinkSync(full) : stat.isFile() ? fileHash(full, stat) : null,
});

export const treeContent = (dir: string): { path: string; mode: number; content: string | null }[] =>
  statEntries(dir).map(entryContent);

export const carriedTreeDigest = (dir: string): string =>
  hashJsonValue(
    treeContent(dir).map((entry) =>
      (entry.mode & 0o17_0000) === 0o12_0000 ? { ...entry, mode: 0o12_0777 } : entry,
    ),
  );

export const treeStamp = (real: string): string => stampOf(statEntries(real));

const { isArray } = Array;
const objectKeys = Object.keys;

export const compareCodeUnits = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function writeSorted(value: JsonValue, emit: (chunk: string) => void): void {
  if (isArray(value)) {
    emit("[");
    for (const [i, child] of value.entries()) {
      if (i > 0) emit(",");
      writeSorted(child, emit);
    }
    return emit("]");
  }
  if (isObject(value)) {
    emit("{");
    let gap = "";
    for (const key of objectKeys(value).toSorted(compareCodeUnits)) {
      const child = value[key];
      if (child === undefined) continue;
      emit(`${gap}${stringify(key)}:`);
      gap = ",";
      writeSorted(child, emit);
    }
    return emit("}");
  }
  emit(stringify(value));
}

function isPlainJson(root: unknown, omitUndefined: boolean): root is JsonValue {
  const seen = new Set<object>();
  const walk = (value: unknown): boolean => {
    if (value === null || isString(value) || isBoolean(value)) return true;
    if (isNumber(value)) return Number.isFinite(value);
    if (!isObject(value) || seen.has(value)) return false;
    const proto: unknown = Object.getPrototypeOf(value);
    seen.add(value);
    try {
      if (isArray(value)) {
        if (proto !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) return false;
        for (let i = 0; i < value.length; i += 1) {
          const desc = Object.getOwnPropertyDescriptor(value, i);
          if (desc?.enumerable !== true || !("value" in desc) || !walk(desc.value)) return false;
        }
        return true;
      }
      if (proto !== Object.prototype && proto !== null) return false;
      for (const key of Reflect.ownKeys(value)) {
        if (!isString(key)) return false;
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (desc?.enumerable !== true || !("value" in desc)) return false;
        if (desc.value === undefined && omitUndefined) continue;
        if (!walk(desc.value)) return false;
      }
      return true;
    } finally {
      seen.delete(value);
    }
  };
  return walk(root);
}

export function hashJsonValue(value: unknown = null): string {
  if (!isPlainJson(value, true)) throw new Error("value is not stable finite JSON");
  const hasher = new Bun.CryptoHasher("sha256");
  writeSorted(value, (chunk) => {
    hasher.update(chunk);
  });
  return hasher.digest("hex");
}
export const sameJsonValue = (left: unknown, right: unknown): boolean =>
  hashJsonValue(left) === hashJsonValue(right);

export function requireJsonValue(value: unknown): JsonValue {
  if (!isPlainJson(value, false)) throw new Error("value is not plain finite JSON");
  return value;
}
