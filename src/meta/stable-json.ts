import { copyJson, isJsonValue } from "@earendil-works/chord/json";
import { sha256 } from "./digest.ts";
import { capturedJsonStringify as stringify } from "./json-runtime.ts";
import { isObject } from "./json-shape.ts";
import type { JsonValue } from "./json-shape.ts";

const { isArray } = Array;
const objectKeys = Object.keys;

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

export function canonicalJson(value: unknown): string {
  return encodeSorted(value, "keep");
}

export function stableJson(value: unknown): string {
  if (value === undefined) return "null";
  let clean: JsonValue;
  try {
    clean = copyJson(value, { omitUndefinedProperties: true });
  } catch {
    throw new Error("value is not stable finite JSON");
  }
  return encodeSorted(clean, "omit");
}

export function sameJsonValue(left: unknown, right: unknown): boolean {
  return stableJson(left) === stableJson(right);
}

export function hashJsonValue(value: unknown): string {
  return sha256(stableJson(value));
}

export function requireJsonValue(value: unknown): JsonValue {
  if (!isJsonValue(value)) throw new Error("value is not plain finite JSON");
  return value;
}
