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
  const cached = FILE_HASHES.get(key);
  if (cached !== undefined) return cached;
  const digest = hashFileRaw(full);
  if (FILE_HASHES.size >= FILE_HASH_CAP) FILE_HASHES.clear();
  FILE_HASHES.set(key, digest);
  return digest;
}

export const sha256OfFile = (path: string): string => fileHash(path, statSync(path));

export const pathsUnder = (dir: string): string[] =>
  [
    ...new Bun.Glob("**").scanSync({ cwd: dir, dot: true, onlyFiles: false, followSymlinks: false }),
  ].toSorted();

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

export const treeStamp = (real: string): string => stampOf(statEntries(real));

const { isArray } = Array;
const objectKeys = Object.keys;

export const compareCodeUnits = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function writeSorted(value: unknown, keepUndefined: boolean, emit: (chunk: string) => void): void {
  if (isArray(value)) {
    emit("[");
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) emit(",");
      writeSorted(value[i], keepUndefined, emit);
    }
    return emit("]");
  }
  if (isObject(value)) {
    const record = /* SAFETY: reached only when `isObject(value)`. */ value as Record<string, JsonValue>;
    emit("{");
    let first = true;
    for (const key of objectKeys(record).toSorted(compareCodeUnits)) {
      const child = record[key];
      if (keepUndefined || child !== undefined) {
        emit(`${first ? "" : ","}${stringify(key)}:`);
        first = false;
        writeSorted(child, keepUndefined, emit);
      }
    }
    return emit("}");
  }
  emit(stringify(value) ?? (keepUndefined ? "undefined" : "null"));
}

function isPlainJson(root: unknown, omitUndefined: boolean): boolean {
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

function assertCleanJson(value: unknown): void {
  if (value !== undefined && !isPlainJson(value, true)) throw new Error("value is not stable finite JSON");
}

function renderSorted(value: unknown, keepUndefined: boolean): string {
  const parts: string[] = [];
  writeSorted(value, keepUndefined, (chunk) => {
    parts.push(chunk);
  });
  return parts.join("");
}

export const canonicalJson = (value: unknown): string => renderSorted(value, true);
const stableJson = (value: unknown): string => {
  assertCleanJson(value);
  return renderSorted(value === undefined ? null : value, false);
};
export const sameJsonValue = (left: unknown, right: unknown): boolean =>
  stableJson(left) === stableJson(right);

export function hashJsonValue(value: unknown): string {
  assertCleanJson(value);
  const hasher = new Bun.CryptoHasher("sha256");
  writeSorted(value === undefined ? null : value, false, (chunk) => {
    hasher.update(chunk);
  });
  return hasher.digest("hex");
}

export function requireJsonValue(value: unknown): JsonValue {
  if (!isPlainJson(value, false)) throw new Error("value is not plain finite JSON");
  // SAFETY: `isPlainJson(value, false)` verified finite acyclic plain JSON with no undefined properties.
  return value as JsonValue;
}
