import { existsSync, readFileSync } from "../src/meta/filesystem.ts";
import { join } from "../src/meta/path.ts";

import { describe, expect, it } from "bun:test";

const repoRoot = join(import.meta.dir, "..");

const DISCOVERED_ROOTS = ["test/", "packages/ui/test/"];

const SUITE = /(?:\.(?:test|spec)|\.bun-tests)\.(?:m|c)?[jt]sx?$/u;

function candidateFiles(): string[] {
  const listed = Bun.spawnSync({
    cmd: ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!listed.success) throw new Error(`git ls-files failed: ${listed.stderr.toString().slice(0, 200)}`);
  return listed.stdout
    .toString()
    .split("\0")
    .filter((path) => path !== "" && existsSync(join(repoRoot, path)));
}

function undiscovered(paths: readonly string[]): string[] {
  return paths.filter((path) => SUITE.test(path) && !DISCOVERED_ROOTS.some((root) => path.startsWith(root)));
}

describe("repository test discovery", () => {
  it("names a suite outside every root a gate step runs", () => {
    const written = [
      ".claude/skills/system-path-simulation/scripts/hidden.test.mjs",
      ".claude/skills/whole-run-investigation/scripts/quieter.bun-tests.mjs",
      "src/three/beside-its-source.test.ts",
      "tools/four/beside-its-source.spec.tsx",
      "vendor/five/worker.test.cts",
    ];
    expect(undiscovered(written)).toEqual(written);
  });

  it("says nothing about the root the gate runs, or about ordinary source", () => {
    expect(
      undiscovered([
        "test/attribute.test.ts",
        "test/campaign-status.test.mjs",
        "test/helpers/scratch.ts",
        "src/run/full-run.ts",
        "notes/a-test-of-patience.md",
      ]),
    ).toEqual([]);
  });

  it("finds none in this repository", () => {
    expect(undiscovered(candidateFiles())).toEqual([]);
  });

  it("keeps every in-repo scratch directory inside the one ignored family", () => {
    const outsideRepo = /tmpdir\(|homedir\(|env\.HOME/u;
    const offenders: string[] = [];
    for (const path of candidateFiles().filter((p) => p.startsWith("test/") && p.endsWith(".ts"))) {
      const source = readFileSync(join(repoRoot, path), "utf8");
      const calls = source.matchAll(
        /mkdtempSync\((?<part>[^;]*?)["'`](?<part2>\.[a-z][A-Za-z0-9._-]*)(?:["'`]|\$\{)/gu,
      );
      for (const [, args = "", prefix = ""] of calls) {
        if (outsideRepo.test(args) || prefix === ".scratch") continue;
        if (!prefix.startsWith(".ana-scratch-")) offenders.push(`${path} makes ${prefix}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
