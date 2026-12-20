import { isJsonValue } from "@earendil-works/chord/json";
import { sha256 } from "./digest.ts";
import { capturedJsonStringify as stringify } from "./json-runtime.ts";
import { isBoolean, isNumber, isObject, isString, type JsonValue, type OpenRecord } from "./json-shape.ts";

const { isArray } = Array;
const objectKeys = Object.keys;
const NOT_STABLE = "value is not stable finite JSON";
const HASH_FLUSH_CHARS = 16_384;

export function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function encodeSorted(value: unknown, undefinedValues: "omit" | "keep"): string {
  if (isArray(value)) {
    return `[${Array.from(value, (item) => encodeSorted(item, undefinedValues)).join(",")}]`;
  }
  if (isObject(value)) {
    const record = /* SAFETY: reached only when `isObject(value)`. */ value as Record<string, JsonValue>;
    const parts: string[] = [];
    for (const key of objectKeys(record).toSorted(compareCodeUnits)) {
      const child = record[key];
      if (undefinedValues === "keep" || child !== undefined) {
        parts.push(`${stringify(key)}:${encodeSorted(child, undefinedValues)}`);
      }
    }
    return `{${parts.join(",")}}`;
  }
  return stringify(value) ?? (undefinedValues === "keep" ? "undefined" : "null");
}

function isPlainRecord(value: unknown): value is OpenRecord {
  if (!isObject(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function writeStable(value: unknown, emit: (chunk: string) => void, seen: Set<unknown>): void {
  if (value === null) {
    emit("null");
    return;
  }
  if (isBoolean(value) || isString(value)) {
    emit(stringify(value));
    return;
  }
  if (isNumber(value)) {
    if (!Number.isFinite(value)) throw new Error(NOT_STABLE);
    emit(stringify(value));
    return;
  }
  if (!isObject(value) || seen.has(value)) throw new Error(NOT_STABLE);
  seen.add(value);
  try {
    if (isArray(value)) {
      emit("[");
      for (let i = 0; i < value.length; i += 1) {
        if (i > 0) emit(",");
        writeStable(value[i], emit, seen);
      }
      emit("]");
      return;
    }
    if (!isPlainRecord(value)) throw new Error(NOT_STABLE);
    emit("{");
    let first = true;
    for (const key of objectKeys(value).toSorted(compareCodeUnits)) {
      const child = value[key];
      if (child === undefined) continue;
      if (!first) emit(",");
      first = false;
      emit(`${stringify(key)}:`);
      writeStable(child, emit, seen);
    }
    emit("}");
  } finally {
    seen.delete(value);
  }
}

export function canonicalJson(value: unknown): string {
  return encodeSorted(value, "keep");
}

export function stableJson(value: unknown): string {
  if (value === undefined) return "null";
  const parts: string[] = [];
  writeStable(
    value,
    (chunk) => {
      parts.push(chunk);
    },
    new Set(),
  );
  return parts.join("");
}

export function sameJsonValue(left: unknown, right: unknown): boolean {
  return stableJson(left) === stableJson(right);
}

export function hashJsonValue(value: unknown): string {
  if (value === undefined) return sha256("null");
  const hasher = new Bun.CryptoHasher("sha256");
  let pending = "";
  const emit = (chunk: string): void => {
    pending += chunk;
    if (pending.length >= HASH_FLUSH_CHARS) {
      hasher.update(pending);
      pending = "";
    }
  };
  writeStable(value, emit, new Set());
  if (pending !== "") hasher.update(pending);
  return hasher.digest("hex");
}

export function requireJsonValue(value: unknown): JsonValue {
  if (!isJsonValue(value)) throw new Error("value is not plain finite JSON");
  return value;
}
