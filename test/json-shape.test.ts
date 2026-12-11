import { describe, expect, it } from "bun:test";
import type { JsonObject as PiJsonObject, JsonValue as PiJsonValue } from "@earendil-works/pi-ai";
import { asRecord, typeName } from "../src/meta/json-shape.ts";
import type { JsonValue } from "../src/meta/json-shape.ts";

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
  });
});
