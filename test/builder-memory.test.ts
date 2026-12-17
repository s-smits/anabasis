import { describe, expect, it } from "bun:test";
import { keepMemory, MEMORY_FILE, MEMORY_LIMIT } from "../src/builder/session.ts";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";

const scratch = (name: string) => mkdtempSync(join(tmpdir(), `ana-builder-memory-${name}-`));

function campaign() {
  const root = join(scratch("campaign"), "memory");
  const end = (session: string, notes: string) => {
    const home = scratch("home");
    writeFileSync(join(home, MEMORY_FILE), notes);
    keepMemory(home, root, session);
  };
  return { root, end };
}

describe("the notes a campaign keeps", () => {
  it("keeps each campaign's notes to itself, two campaigns side by side under the same session ids", () => {
    const one = campaign();
    const other = campaign();
    one.end("b-1", "one: units are kN\n");
    other.end("b-1", "other: units are lbf\n");
    expect(readFileSync(join(one.root, "b-1", MEMORY_FILE), "utf8")).toBe("one: units are kN\n");
    expect(readFileSync(join(other.root, "b-1", MEMORY_FILE), "utf8")).toBe("other: units are lbf\n");
  });

  it("cuts a long note once, where it is kept, and its line counts all that went", () => {
    const { root, end } = campaign();
    const note = `the first line\n${"x".repeat(3 * MEMORY_LIMIT)}\nthe newest line`;
    end("b-1", note);
    const block = readFileSync(join(root, "b-1", MEMORY_FILE), "utf8").trim();
    expect(block.length).toBeLessThanOrEqual(MEMORY_LIMIT);
    expect(block).toStartWith("the first line");
    expect(block).toEndWith("the newest line");
    const counts = [...block.matchAll(/\n\[(\d+) characters cut here\]\n/gu)].map(([, count]) =>
      Number(count),
    );
    expect(counts).toEqual([note.length - block.replace(/\n\[\d+ characters cut here\]\n/u, "").length]);
  });

  it("ignores scratch files in the home", () => {
    const { root } = campaign();
    const home = scratch("home");
    writeFileSync(join(home, "SCRATCHPAD.md"), "a scratchpad, not a note\n");
    keepMemory(home, root, "b-2");
    expect(existsSync(join(root, "b-2"))).toBe(false);
  });

  it("reads no notes through a link, which would carry a file the Builder's wall denies", () => {
    const outside = scratch("outside");
    writeFileSync(join(outside, "hidden.json"), "hidden-values-7f3a\n");
    const { root } = campaign();
    const home = scratch("home");
    symlinkSync(join(outside, "hidden.json"), join(home, MEMORY_FILE));
    keepMemory(home, root, "b-1");
    expect(existsSync(join(root, "b-1"))).toBe(false);
  });

  it("keeps a session once, nothing of empty notes, and never fails on a home that is gone", () => {
    const { root, end } = campaign();
    end("b-1", "kept first\n");
    end("b-1", "a second keep of the same session\n");
    expect(readFileSync(join(root, "b-1", MEMORY_FILE), "utf8")).toBe("kept first\n");
    end("b-2", "  \n");
    expect(() => keepMemory(join(scratch("gone"), "no-home"), root, "b-3")).not.toThrow();
    expect(readdirSync(root)).toEqual(["b-1"]);
  });
});
