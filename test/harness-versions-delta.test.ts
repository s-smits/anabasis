import { afterAll, describe, expect, it } from "bun:test";
import { append } from "../src/kernel/log.ts";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { decodeOutput, runSync } from "../src/meta/subprocess.ts";
import { ownFiles, readHarnessFiles } from "../src/harness/files.ts";
import { openHarness } from "../src/harness/programs.ts";
import { EXAMPLE, writeStarter } from "../src/harness/starter.ts";
import { diffOf } from "../tools/wri/trajectory.ts";
import { writeHarness } from "./helpers/write-harness.ts";
import { lay } from "./helpers/lay.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-harness-delta-test-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const camp = join(root, "camp");
const log = join(camp, "log.jsonl");
const states = join(camp, "states");
mkdirSync(states, { recursive: true });
const script = join(import.meta.dir, "../.claude/skills/design-and-seats/scripts/harness-versions.ts");

async function keep(write: (dir: string) => void): Promise<string> {
  const dir = join(root, "scratch");
  write(dir);
  const { digest } = await openHarness(dir);
  renameSync(dir, join(states, digest));
  return digest;
}

const starter = await keep(writeStarter);
const child = await keep((dir) =>
  writeHarness(dir, { ...EXAMPLE, guide: "Use the checker.\nRead the task.\n" }),
);
const grand = await keep((dir) => {
  writeHarness(dir, {
    ...EXAMPLE,
    guide: "Use the checker.\nRead the task twice.\n",
    programs: { ...EXAMPLE.programs, "plan-shifts": "#!/bin/sh\necho planned\n" },
  });
  lay(dir, {
    ".toolchain/bin/__pycache__/cache.pyc": "bytes",
    ".toolchain/lib/python/site-packages/pkg/mod.py": "x = 1\n",
  });
});

append(log, "build.started", { session: "b-1", parent: starter });
for (const turn of [1, 2, 3]) append(log, "build.turn", { session: "b-1", turn, text: "" });
append(log, "build.checkpoint", { session: "b-1", harness: child });
for (const turn of [4, 5]) append(log, "build.turn", { session: "b-1", turn, text: "" });
append(log, "build.checkpoint", { session: "b-1", harness: grand });
append(log, "comparison.started", { session: "g-1", old: starter, fresh: grand, starter, solves: 2 });
append(log, "comparison.reported", {
  session: "g-1",
  old: starter,
  fresh: grand,
  reading: "step",
  scored: { wins: 6, losses: 0, ties: 1 },
});
append(log, "harness.promoted", { harness: grand, from: starter, rests: ["g-1"] });

const run = (...args: string[]) => {
  const result = runSync([capturedExecPath, script, log, ...args]);
  return { code: result.exitCode, stdout: decodeOutput(result.stdout), stderr: decodeOutput(result.stderr) };
};
const short = (digest: string) => digest.slice(0, 8);

describe("what moved between kept harnesses", () => {
  it("walks the chain blind: no reading, tally, comparison or promotion", () => {
    for (const depth of [[], ["--lines"]]) {
      const { code, stdout } = run("--chain", ...depth);
      expect(code).toBe(0);
      expect(stdout).toContain(`${short(grand)}  made: checkpoint of session b-1 from ${short(child)}`);
      expect(stdout).toContain(`${short(child)}  made: checkpoint of session b-1 from ${short(starter)}`);
      for (const result of ["step", "g-1", "won", "wins", "tally", "6 to 0", "promoted", "reference"]) {
        expect(stdout.replaceAll(/[0-9a-f]{8}/gu, "")).not.toContain(result);
      }
    }
  });

  it("still reads a kept harness by its letter when no solve would run it any more", () => {
    lay(join(states, child), { ".toolchain/hooks/start": ["#!/bin/sh\n", 0o755] });
    const { code, stdout } = run("--diff", "C", "--against", "B");
    expect(code).toBe(0);
    expect(stdout).toContain(`${short(child)} opens refused: hooks/start`);
  });
});

describe("what an installer wrote, beside what the harness wrote", () => {
  const state = join(root, "installed");
  const tree = join(state, ".toolchain");
  const put = (path: string, text: string) => {
    mkdirSync(join(tree, path, ".."), { recursive: true });
    writeFileSync(join(tree, path), text);
  };
  put(
    "pylib/numpy-2.0.dist-info/RECORD",
    'numpy/__init__.py,sha256=a,1\nnumpy/core.py,,\n"numpy/a,b.py",,\nsix.py,,\n../bin/f2py,,\n',
  );
  for (const path of [
    "pylib/numpy/__init__.py",
    "pylib/numpy/core.py",
    "pylib/numpy/a,b.py",
    "pylib/six.py",
    "bin/f2py",
  ]) {
    put(path, "installed\n");
  }
  put("pylib/scipy-1.0.dist-info/top_level.txt", "scipy\n");
  put("pylib/scipy/fit.py", "installed\n");
  put("pylib/scipy.libs/libz.so", "installed\n");
  put("pylib/scikit_learn-1.0.dist-info/top_level.txt", "sklearn\n\n");
  put("pylib/sklearn/tree.py", "installed\n");
  put("pylib/lone-1.0.egg-info/PKG-INFO", "Name: lone\n");
  put("pylib/lone.py", "installed\n");
  put("pylib/statkit.py", "def own(): pass\n");
  put("py/cp312/lib/python3.12/os.py", "installed\n");
  put("py/cp312/bin/python3.12", "installed\n");
  put("py/cp313/lib/python3.13/json/tool.py", "installed\n");
  put("kit/lib/parts/own.py", "def part(): pass\n");
  put("more/lib/python3_helpers/own.py", "def part(): pass\n");
  mkdirSync(join(tree, "kit", "lib", "python3.12"));
  put("kit/full.txt", "x".repeat(256 * 1024));
  put("kit/over.txt", "x".repeat(256 * 1024 + 1));
  put("bin/check-answer", "#!/bin/sh\necho checked\n");
  put("bin/open-task", "#!/bin/sh\necho opened\n");
  symlinkSync("check-answer", join(tree, "bin", "pack-answer"));
  symlinkSync("/etc/hosts", join(tree, "bin", "outside"));
  symlinkSync("gone.py", join(tree, "py", "cp312", "lib", "python3.12", "broken.py"));

  it("counts what the harness wrote, never an installed package or a bundled Python", () => {
    const own = [
      "bin/check-answer",
      "bin/open-task",
      "bin/pack-answer",
      "kit/full.txt",
      "kit/lib/parts/own.py",
      "more/lib/python3_helpers/own.py",
      "pylib/statkit.py",
    ];
    expect(ownFiles(state).paths).toEqual(own);
    expect(readHarnessFiles(state, [], [])).toMatchObject({ size: { files: own.length }, brokenLinks: 1 });
  });

  it("diffs a link as the name it points to, never its target's text", () => {
    const moved = join(root, "relinked");
    cpSync(state, moved, { recursive: true, verbatimSymlinks: true });
    rmSync(join(moved, ".toolchain", "bin", "pack-answer"));
    symlinkSync("open-task", join(moved, ".toolchain", "bin", "pack-answer"));
    const lines = diffOf(state, moved);
    expect(lines).toEqual([
      "--- parent/bin/pack-answer",
      "+++ version/bin/pack-answer",
      "--> check-answer",
      "+-> open-task",
    ]);
  });
});
