import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { gitText } from "../src/meta/git.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { nonblankLines } from "../src/meta/text.ts";
import {
  AGENTS_MD_BYTE_CEILING,
  breaches,
  corpus,
  directionChecked,
  NEW_FILE_CEILING,
  NEW_FUNCTION_CEILING,
  sourceTextFindings,
} from "../tools/loc/source-policy.ts";

const checks = (text: string): string[] =>
  sourceTextFindings("src/example.ts", text).map((finding) => finding.check);

describe("source policy", () => {
  it("refuses an authored file and function above the configured limits", () => {
    expect(checks(Array.from({ length: NEW_FILE_CEILING + 1 }, () => "const x = 1;").join("\n"))).toContain(
      "file-size",
    );
    const longFunction = [
      "function tooLong() {",
      ...Array.from({ length: NEW_FUNCTION_CEILING }, () => "  void 0;"),
      "}",
    ].join("\n");
    expect(checks(longFunction)).toContain("function-size");
    expect(sourceTextFindings("AGENTS.md", "a".repeat(AGENTS_MD_BYTE_CEILING))).toEqual([]);
    expect(
      sourceTextFindings("AGENTS.md", "a".repeat(AGENTS_MD_BYTE_CEILING + 1)).map((f) => f.check),
    ).toEqual(["file-size"]);
  });

  it("reads a root's own files and skips a nested checkout under it", () => {
    const root = mkdtempSync(join(tmpdir(), "ana-corpus-"));
    try {
      mkdirSync(join(root, "skills"), { recursive: true });
      mkdirSync(join(root, "worktrees", "agent-a", "src"), { recursive: true });
      writeFileSync(join(root, "skills", "own.ts"), "export const own = 1;\n");
      writeFileSync(join(root, "worktrees", "agent-a", ".git"), "gitdir: elsewhere\n");
      writeFileSync(join(root, "worktrees", "agent-a", "src", "copy.ts"), "export const own = 1;\n");
      expect([...corpus([root], [".ts"]).keys()]).toEqual([join(root, "skills", "own.ts")]);

      gitText(root, "init", "-q");
      mkdirSync(join(root, "docs", "progress", "sub"), { recursive: true });
      mkdirSync(join(root, "docs", "notes"), { recursive: true });
      writeFileSync(join(root, ".gitignore"), "/docs/progress/\n*.ignored.md\n");
      writeFileSync(join(root, "docs", "live.md"), "# live\n");
      writeFileSync(join(root, "docs", "notes", "new.md"), "# untracked\n");
      writeFileSync(join(root, "docs", "skip.ignored.md"), "# ignored file\n");
      writeFileSync(join(root, "docs", "progress", "draft.md"), "# ignored dir\n");
      writeFileSync(join(root, "docs", "progress", "sub", "nested.md"), "# ignored ancestor\n");
      expect([...corpus(["docs"], [".md"], root).keys()]).toEqual(["docs/live.md", "docs/notes/new.md"]);
      expect([...corpus(["docs/progress"], [".md"], root).keys()]).toEqual([]);
      expect([...corpus(["./docs/progress", "docs/progress//"], [".md"], root).keys()]).toEqual([]);
      expect([...corpus(["docs/progress/sub"], [".md"], root).keys()]).toEqual([]);
      expect([...corpus(["sub"], [".md"], join(root, "docs", "progress")).keys()]).toEqual([]);
      expect([...corpus([join(root, "docs")], [".md"]).keys()]).toEqual([
        join(root, "docs", "live.md"),
        join(root, "docs", "notes", "new.md"),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads string literals and calls past comments and a regex holding `#`, and counts nonblank lines", () => {
    const found = sourceTextFindings(
      "src/example.ts",
      '// "held" in a comment\ntype T = "artifact" | "clarification";\nfunction go() { accept(bytes); }\nconst s = `tpl-word`;\n',
      { literals: new Set(["held", "clarification", "tpl-word"]), calls: new Set(["accept", "go"]) },
    ).map((f) => `${f.check}:${f.detail}`);
    expect(found).toEqual([
      'literal-cut:reintroduces "clarification"',
      'literal-cut:reintroduces "tpl-word"',
      "call-cut:reintroduces accept()",
    ]);
    const hashed = sourceTextFindings(
      "src/example.ts",
      'const c = /##/;\nfunction after() { seen("late"); }\n',
      { literals: new Set(["late"]), calls: new Set(["seen"]) },
    ).map((f) => `${f.check}:${f.detail}`);
    expect(hashed).toEqual(['literal-cut:reintroduces "late"', "call-cut:reintroduces seen()"]);
    expect(nonblankLines("a\n\n  \nb\n")).toBe(2);
  });

  it("enforces helper-tree and security-layer boundaries", () => {
    expect(directionChecked("packages/ui/test/smoke.test.ts")).toBe(false);
    expect(directionChecked("vendor/foo/test/x.ts")).toBe(true);
    expect(directionChecked("packages/ui/src/main.ts")).toBe(true);
    expect(directionChecked(".claude/skills/main/cli.ts")).toBe(true);
    expect(directionChecked(".claude/skills/main/README.md")).toBe(false);
    expect(
      breaches(["packages/ui/test/smoke.test.ts", "packages/ui/src/main.ts"], () => ["test/helpers/a.ts"]),
    ).toEqual([{ file: "packages/ui/src/main.ts", imported: "test/helpers/a.ts", root: "test/" }]);
    const graph = new Map<string, readonly string[]>([
      ["src/kernel/check-child.ts", ["src/meta/path.ts", "src/kernel/contract.ts", "src/builder/tools.ts"]],
      ["src/meta/path.ts", ["src/meta/os.ts", "src/kernel/log.ts"]],
      ["src/kernel/log.ts", ["src/sandbox/policy.ts", "src/builder/tools.ts"]],
      ["src/sandbox/policy.ts", ["src/meta/os.ts", "src/campaign/scheduler.ts"]],
      ["src/solver/run.ts", ["src/harness/files.ts", "src/examiner/prompt.ts", "src/builder/store.ts"]],
      ["src/tools/coding.ts", ["src/meta/path.ts", "src/solver/run.ts"]],
      ["src/builder/session.ts", ["src/solver/run.ts", "src/examiner/draft.ts", "src/audit/auditor.ts"]],
      ["src/harness/files.ts", ["src/meta/path.ts", "src/kernel/log.ts"]],
      ["src/agent/session.ts", ["src/kernel/log.ts", "src/harness/files.ts"]],
      ["src/campaign/round.ts", ["src/builder/tools.ts"]],
    ]);
    expect(breaches([...graph.keys()], (file) => graph.get(file) ?? [])).toEqual([
      { file: "src/kernel/check-child.ts", imported: "src/kernel/contract.ts", root: "offline-cell" },
      { file: "src/kernel/check-child.ts", imported: "src/builder/tools.ts", root: "offline-cell" },
      { file: "src/meta/path.ts", imported: "src/kernel/log.ts", root: "src/meta/" },
      { file: "src/kernel/log.ts", imported: "src/builder/tools.ts", root: "src/builder/" },
      { file: "src/sandbox/policy.ts", imported: "src/campaign/scheduler.ts", root: "src/campaign/" },
      { file: "src/solver/run.ts", imported: "src/examiner/prompt.ts", root: "src/examiner/" },
      { file: "src/solver/run.ts", imported: "src/builder/store.ts", root: "src/builder/" },
      { file: "src/tools/coding.ts", imported: "src/solver/run.ts", root: "src/solver/" },
      { file: "src/builder/session.ts", imported: "src/examiner/draft.ts", root: "src/examiner/" },
      { file: "src/builder/session.ts", imported: "src/audit/auditor.ts", root: "src/audit/" },
      { file: "src/harness/files.ts", imported: "src/kernel/log.ts", root: "src/kernel/" },
      { file: "src/agent/session.ts", imported: "src/harness/files.ts", root: "src/harness/" },
    ]);
  });
});
