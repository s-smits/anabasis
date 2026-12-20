import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { importSpecifier, subpathAlias } from "../tools/oxlint/ana/shared.ts";
import { unreadModules } from "../tools/oxlint/tree-findings.ts";

const SKILL_SCRIPT = ".claude/skills/launch-run/scripts/fixture.ts";
const REPO = resolve(import.meta.dirname, "..");
const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the fixers that write an import", () => {
  it("writes subpath aliases at two or more parent hops across root and subpackages, keeping single hops and relativeOnly trees relative", () => {
    for (const [path, target, specifier] of [
      [SKILL_SCRIPT, "src/meta/os.ts", "#src/meta/os.ts"],
      ["tools/oxlint/not-slop.ts", "src/meta/os.ts", "#src/meta/os.ts"],
      ["packages/ui/build.ts", "src/meta/os.ts", "#src/meta/os.ts"],
      ["packages/ui/src/server/campaigns.ts", "src/meta/os.ts", "#src/meta/os.ts"],
      ["packages/ui/src/server/campaigns.ts", "tools/runs/view.ts", "#tools/runs/view.ts"],
      ["packages/ui/test/server.test.ts", "src/meta/os.ts", "#src/meta/os.ts"],
      ["test/subpath-imports.test.ts", "src/meta/os.ts", "../src/meta/os.ts"],
      ["test/nested/deep.test.ts", "src/meta/os.ts", "#src/meta/os.ts"],
      ["src/a/b/c/x.ts", "src/meta/os.ts", "../../../meta/os.ts"],
      ["vendor/pi-built/a/b/x.ts", "src/meta/os.ts", "../../../../src/meta/os.ts"],
    ] as const) {
      expect(importSpecifier(`${REPO}/${path}`, target)).toBe(specifier);
    }
  });

  it("leaves intra-subpackage climbs and unmapped targets unchanged", () => {
    for (const [path, specifier] of [
      ["packages/ui/test/server.test.ts", "../src/server/api.ts"],
      ["packages/ui/src/components/charts/small.tsx", "../../models.ts"],
      ["tools/oxlint/ana/shared.ts", "../../../.oxlintrc.json"],
    ] as const) {
      expect(subpathAlias(`${REPO}/${path}`, specifier, ["src", "vendor"])).toBeNull();
    }
  });

  it("resolves aliases relative to the checkout root regardless of outer directories or stray parent manifests", () => {
    const outer = mkdtempSync(join(tmpdir(), "ana-subpath-"));
    scratch.push(outer);
    writeFileSync(join(outer, "package.json"), JSON.stringify({ name: "stray-parent" }));
    const clone = join(outer, "src", "custom-clone");
    const uiDir = join(clone, "packages", "ui");
    mkdirSync(join(clone, ".git"), { recursive: true });
    mkdirSync(join(clone, "tools", "runtime"), { recursive: true });
    mkdirSync(join(uiDir, "src", "server"), { recursive: true });
    writeFileSync(join(clone, "package.json"), JSON.stringify({ imports: { "#src/*": "./src/*" } }));
    writeFileSync(join(uiDir, "package.json"), JSON.stringify({ name: "@ana/ui" }));
    writeFileSync(
      join(uiDir, "tsconfig.json"),
      '{\n  // JSONC comment and trailing comma\n  "compilerOptions": { "paths": { "#src/*": ["../../src/*"], }, },\n}\n',
    );
    expect(
      subpathAlias(join(uiDir, "src", "server", "campaigns.ts"), "../../../../src/meta/os.ts", [
        "src",
        "vendor",
      ]),
    ).toBe("#src/meta/os.ts");
    expect(importSpecifier(join(clone, "tools", "runtime", "lint.ts"), "src/meta/os.ts")).toBe(
      "#src/meta/os.ts",
    );
    expect(importSpecifier(join(uiDir, "src", "server", "campaigns.ts"), "src/meta/os.ts")).toBe(
      "#src/meta/os.ts",
    );
    expect(
      subpathAlias(join(clone, "src", "a", "b", "c.ts"), "../../../src/meta/os.ts", ["src", "vendor"]),
    ).toBeNull();
  });

  it("declines ambiguous or conflicting aliases and preserves relativeOnly in archives without .git", () => {
    const outer = mkdtempSync(join(tmpdir(), "ana-subpath-conflict-"));
    scratch.push(outer);
    writeFileSync(join(outer, "package.json"), JSON.stringify({ name: "stray-parent" }));

    const conflict = join(outer, "conflict");
    mkdirSync(join(conflict, "tools", "a"), { recursive: true });
    writeFileSync(join(conflict, "package.json"), JSON.stringify({ imports: { "#src/*": "./src/*" } }));
    writeFileSync(
      join(conflict, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { paths: { "#src/*": ["./other/*"] } } }),
    );
    expect(subpathAlias(join(conflict, "tools", "a", "x.ts"), "../../src/meta/os.ts")).toBeNull();

    const overlap = join(outer, "overlap");
    mkdirSync(join(overlap, "tools", "a"), { recursive: true });
    writeFileSync(join(overlap, "package.json"), JSON.stringify({ imports: { "#src/*": "./src/*" } }));
    writeFileSync(
      join(overlap, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { paths: { "#src/meta/*": ["./other/*"] } } }),
    );
    expect(subpathAlias(join(overlap, "tools", "a", "x.ts"), "../../src/meta/os.ts")).toBeNull();

    const nearer = join(outer, "nearer");
    mkdirSync(join(nearer, "sub", "deep"), { recursive: true });
    writeFileSync(join(nearer, "package.json"), JSON.stringify({ imports: { "#src/*": "./src/*" } }));
    writeFileSync(
      join(nearer, "sub", "tsconfig.json"),
      JSON.stringify({ compilerOptions: { paths: { "#src/*": ["../other/*"] } } }),
    );
    expect(subpathAlias(join(nearer, "sub", "deep", "x.ts"), "../../src/meta/os.ts")).toBeNull();

    const archive = join(outer, "archive");
    mkdirSync(join(archive, "src", "a", "b"), { recursive: true });
    writeFileSync(join(archive, "package.json"), JSON.stringify({ imports: { "#src/*": "./src/*" } }));
    expect(
      subpathAlias(join(archive, "src", "a", "b", "x.ts"), "../../../src/meta/os.ts", ["src", "vendor"]),
    ).toBeNull();
  });
});

describe("the tree scans read an alias as the module it names", () => {
  it("counts an `#src` import from a skill or subpackage as a reader, so the module is not an orphan", () => {
    for (const reader of [SKILL_SCRIPT, "packages/ui/src/server/campaigns.ts"] as const) {
      const rows = unreadModules(
        new Map([
          ["src/meta/owner.ts", "export const x = 1;\n"],
          [reader, 'import { x } from "#src/meta/owner.ts";\nconsole.log(x);\n'],
        ]),
      );
      expect(rows.filter((row) => row.path === "src/meta/owner.ts")).toStrictEqual([]);
    }
  });
});
