import { copyJson, isJsonValue } from "@earendil-works/chord/json";
import { capturedJsonStringify as stringify } from "./json-runtime.ts";
import { isObject, type JsonValue } from "./json-shape.ts";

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

function cleanJson(value: unknown): JsonValue {
  if (value === undefined) return null;
  try {
    return copyJson(value, { omitUndefinedProperties: true });
  } catch {
    throw new Error("value is not stable finite JSON");
  }
}

function renderSorted(value: unknown, keepUndefined: boolean): string {
  const parts: string[] = [];
  writeSorted(value, keepUndefined, (chunk) => {
    parts.push(chunk);
  });
  return parts.join("");
}

export const canonicalJson = (value: unknown): string => renderSorted(value, true);
export const stableJson = (value: unknown): string => renderSorted(cleanJson(value), false);
export const sameJsonValue = (left: unknown, right: unknown): boolean =>
  stableJson(left) === stableJson(right);

export function hashJsonValue(value: unknown): string {
  const hasher = new Bun.CryptoHasher("sha256");
  writeSorted(cleanJson(value), false, (chunk) => {
    hasher.update(chunk);
  });
  return hasher.digest("hex");
}

export function requireJsonValue(value: unknown): JsonValue {
  if (!isJsonValue(value)) throw new Error("value is not plain finite JSON");
  return value;
}
