/**
 * The `#src/*` and `#tools/*` aliases, read the same way by the fixers that write an import and by
 * the unread-module tree scan that resolves a specifier to the module it names.
 */
import { describe, expect, it } from "bun:test";
import { resolve } from "../src/meta/path.ts";
import { importSpecifier } from "../tools/oxlint/ana/shared/import-fix.ts";
import { unreadModules } from "../tools/oxlint/tree-findings.ts";

const SKILL_SCRIPT = ".claude/skills/launch-run/scripts/fixture.ts";
const REPO = resolve(import.meta.dirname, "..");

describe("the fixers that write an import", () => {
  it("has the fixers that write an import write the alias under this repository's own options", () => {
    for (const [path, specifier] of [
      [SKILL_SCRIPT, "#src/meta/os.ts"],
      ["tools/oxlint/not-slop.ts", "../../src/meta/os.ts"],
      ["src/a/b/c/x.ts", "../../../meta/os.ts"],
      ["vendor/pi-built/a/b/x.ts", "../../../../src/meta/os.ts"],
    ] as const) {
      expect(importSpecifier(`${REPO}/${path}`, "src/meta/os.ts")).toBe(specifier);
    }
  });
});

describe("the tree scans read an alias as the module it names", () => {
  it("counts an `#src` import as a reader, so the module is not an orphan", () => {
    const rows = unreadModules(
      new Map([
        ["src/meta/owner.ts", "export const x = 1;\n"],
        [SKILL_SCRIPT, 'import { x } from "#src/meta/owner.ts";\nconsole.log(x);\n'],
      ]),
    );
    expect(rows.filter((row) => row.path === "src/meta/owner.ts")).toStrictEqual([]);
  });
});
