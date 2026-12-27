import { describe, expect, it } from "bun:test";
import type { JsonObject as PiJsonObject, JsonValue as PiJsonValue } from "@earendil-works/pi-ai";
import { decodedJsonText } from "../src/meta/json-runtime.ts";
import { compareCodeUnits } from "../src/meta/digest.ts";
import { asRecord, type JsonValue, memoByArray, typeName, unitScore } from "../src/meta/json-shape.ts";

interface SdkToolUseBlock {
  input: unknown;
}

describe("the JSON shape this repository names and the one pi names", () => {
  it("lets a value narrowed here cross into pi's own type", () => {
    const block: SdkToolUseBlock = { input: { path: "a/b", lines: [1, 2] } };
    const narrowed: PiJsonObject = asRecord(block.input) ?? {};
    expect(narrowed).toEqual({ path: "a/b", lines: [1, 2] });
  });

  it("lets a value pi produced be read as one of ours", () => {
    const fromPi: PiJsonValue = { list: [1, "two", null], flag: false };
    const ours: JsonValue = fromPi;
    expect(typeName(ours)).toBe("object");
    expect([undefined, null, [], "two", 3, true, asRecord, 4n].map(typeName)).toEqual([
      "undefined",
      "null",
      "array",
      "string",
      "number",
      "boolean",
      "function",
      "bigint",
    ]);
  });

  it("reads JSON text as its value and leaves other text and values alone", () => {
    expect(['{"a":1}', "{a", ["1"]].map(decodedJsonText)).toEqual([{ a: 1 }, "{a", ["1"]]);
  });

  it("forgives a unit score its rounding alone, orders by code unit, and folds a list anew once it grew", () => {
    const scores = [-1e-9, 0.5, 1 + 1e-9, -1e-6, 1.1, Number.NaN, Number.POSITIVE_INFINITY];
    expect(scores.map(unitScore)).toEqual([0, 0.5, 1, null, null, null, null]);
    expect([compareCodeUnits("a", "b"), compareCodeUnits("b", "a"), compareCodeUnits("a", "a")]).toEqual([
      -1, 1, 0,
    ]);
    const [list, fold] = [[1], memoByArray((items: readonly number[]) => ({ size: items.length }))];
    const first = fold(list);
    expect(fold(list)).toBe(first);
    list.push(2);
    expect(fold(list)).toEqual({ size: 2 });
  });
});
