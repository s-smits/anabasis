import { describe, expect, it } from "bun:test";
import { boundText, clockText } from "../src/meta/text.ts";

it("tells a time in whole minutes and seconds, and names neither where it is nought", () => {
  expect([0, 59.9, 60, 61, 120].map(clockText)).toEqual(["0 s", "59 s", "1 min", "1 min 1 s", "2 min"]);
});

describe("boundText", () => {
  it("returns a text within the bound trimmed and unmarked", () => {
    expect(boundText("  short\n", 100)).toEqual({
      text: "short",
      truncated: false,
      totalBytes: 5,
      shown: "short",
    });
  });

  it("keeps whole lines and never ends on the whitespace at the cut", () => {
    const cut = boundText(`${"a".repeat(9)}\n\n${"b".repeat(20)}`, 10);
    expect([cut.text, cut.truncated, cut.shown]).toEqual([
      "a".repeat(9),
      true,
      `${"a".repeat(9)} […22 bytes omitted]`,
    ]);
  });

  it("keeps the end of a tail and marks the omission in front", () => {
    const cut = boundText("first line\nsecond\nerror: last", 12, "tail");
    expect([cut.text, cut.shown]).toEqual(["error: last", "[…18 bytes omitted] error: last"]);
  });

  it("applies a line bound as well as a byte bound", () => {
    expect(boundText("one\ntwo\nthree", 1000, "head", 2).text).toBe("one\ntwo");
    expect(boundText("one\ntwo\nthree", 1000, "tail", 2).text).toBe("two\nthree");
  });

  it("never exceeds the byte bound or breaks Unicode at either edge", () => {
    const source = "a🙂é\n終\n🙂last";
    const chars = Array.from(source);
    for (const keep of ["head", "tail"] as const) {
      for (let bytes = 0; bytes <= 24; bytes++) {
        const cut = boundText(source, bytes, keep);
        const fits = (from: number, to: number) =>
          Buffer.byteLength(chars.slice(from, to).join("")) <= bytes ? [chars.slice(from, to).join("")] : [];
        const [whole = ""] =
          keep === "head"
            ? chars.flatMap((_, at) => fits(0, chars.length - at))
            : chars.flatMap((_, at) => fits(at, chars.length));
        const lines = whole.split("\n");
        const partial =
          whole !== source && (keep === "head" || chars.at(-Array.from(whole).length - 1) !== "\n");
        if (partial && lines.length > 1) lines.splice(keep === "head" ? -1 : 0, 1);
        expect(cut.text).toBe(lines.join("\n").trim());
      }
    }
  });
});
