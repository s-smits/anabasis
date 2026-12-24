import { osIsolationSupport } from "./helpers/wall.ts";
import { claimRoot, solveDirs } from "../src/sandbox/policy.ts";
import { describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ExecutionEnv, FileError, Result } from "@earendil-works/pi-durable/env";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { dirname, join } from "../src/meta/path.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { runTextSyncOrThrow } from "../src/meta/subprocess.ts";
import { type CommandSandbox, sandboxBase, solverSandbox } from "../src/tools/command.ts";
import { sandboxedEnv } from "../src/tools/env.ts";
import { lay } from "./helpers/lay.ts";

const context = BACKGROUND_CONTEXT;
const SECRET = "repository-canary-must-stay-hidden";

async function withSeat(run: (env: ExecutionEnv, wall: CommandSandbox, canary: string) => Promise<void>) {
  const repoRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-env-repo-")));
  const canary = join(repoRoot, "canary.txt");
  writeFileSync(canary, SECRET);
  mkdirSync(join(repoRoot, "secret-dir"));
  const dirs = solveDirs(`env-test-${crypto.randomUUID()}`);
  const release = await claimRoot(dirs.root);
  let env: ExecutionEnv | undefined;
  try {
    const base = await sandboxBase(dirs, { repoRoot }, "the environment test");
    expect(readdirSync(repoRoot).toSorted()).toEqual(["canary.txt", "secret-dir"]);
    const wall: CommandSandbox = {
      base,
      dirs,
      toolTree: null,
      limits: { shellDefaultSeconds: 1, shellMaxSeconds: 2 },
    };
    env = sandboxedEnv(wall);
    await run(env, wall, canary);
  } finally {
    await env?.cleanup(context);
    await release();
    rmSync(dirs.host, { recursive: true, force: true });
    rmSync(repoRoot, { recursive: true, force: true });
  }
}

function value<T>(result: Result<T, FileError>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

const workersOf = ({ dirs }: CommandSandbox): number[] =>
  runTextSyncOrThrow(["ps", "-axww", "-o", "pid=,args="])
    .split("\n")
    .filter((line) => line.includes(join(dirs.staged, "env-worker")))
    .map((line) => Number.parseInt(line, 10));

async function stopped(path: string): Promise<void> {
  const before = readFileSync(path, "utf8");
  const deadline = performance.now() + 200;
  while (performance.now() < deadline) {
    expect(readFileSync(path, "utf8")).toBe(before);
    await Bun.sleep(10);
  }
}

describe.skipIf(!osIsolationSupport().ok)("the durable environment's OS wall", () => {
  it("runs literal commands and file operations in its home while refusing protected paths", async () => {
    await withSeat(async (env, wall, canary) => {
      let deniedOutput = "";
      const deniedShell = await env.exec(
        ["cat", canary],
        {
          onOutput: (text) => {
            deniedOutput += text;
          },
        },
        context,
      );
      expect(deniedShell.ok && deniedShell.value.exitCode === 0).toBe(false);
      expect(deniedOutput).not.toContain(SECRET);
      const missingCanary = join(dirname(canary), "no-such-canary.txt");
      const existingCanonical = await env.canonicalPath(canary, context);
      const missingCanonical = await env.canonicalPath(missingCanary, context);
      const reads = await Promise.all([
        env.readTextFile(canary, context),
        env.readBinaryFile(canary, context),
        env.readTextLines(canary, undefined, context),
        env.openTextLineReader(canary, context),
        env.openBinaryReader(canary, undefined, context),
        env.fileInfo(canary, context),
        env.listDir(canary, context),
        env.openDirReader(canary, context),
      ]);
      for (const read of [...reads, existingCanonical, missingCanonical]) expect(read.ok).toBe(false);
      if (!existingCanonical.ok && !missingCanonical.ok) {
        expect(existingCanonical.error.code).toBe(missingCanonical.error.code);
        expect(existingCanonical.error.message.replaceAll(canary, "<path>")).toBe(
          missingCanonical.error.message.replaceAll(missingCanary, "<path>"),
        );
      }
      const exists = await env.exists(canary, context);
      expect(exists.ok && exists.value).toBe(false);

      const outside = `${canary}.written`;
      expect((await env.writeFile(outside, "escape", context)).ok).toBe(false);
      expect((await env.appendFile(canary, "escape", context)).ok).toBe(false);
      expect((await env.truncateFile(canary, 0, context)).ok).toBe(false);
      expect((await env.flushFile(canary, context)).ok).toBe(false);
      expect((await env.flushDir(join(dirname(canary), "secret-dir"), context)).ok).toBe(false);
      expect((await env.flushDir(canary, context)).ok).toBe(false);
      expect((await env.remove(canary, undefined, context)).ok).toBe(false);
      expect((await env.createDir(outside, undefined, context)).ok).toBe(false);
      expect((await env.writeFile(join(wall.dirs.staged, "escape"), "escape", context)).ok).toBe(false);
      value(await env.writeFile("own", "safe", context));
      expect((await env.renameFile("own", outside, context)).ok).toBe(false);
      symlinkSync(canary, join(wall.dirs.home, "link"));
      expect((await env.readTextFile("link", context)).ok).toBe(false);
      expect((await env.writeFile("link", "escape", context)).ok).toBe(false);
      expect(readFileSync(canary, "utf8")).toBe(SECRET);
      expect(existsSync(outside)).toBe(false);

      value(await env.createDir("work", undefined, context));
      value(await env.flushDir("work", context));
      const notDir = await env.flushDir("own", context);
      expect(notDir.ok).toBe(false);
      if (!notDir.ok) expect(notDir.error.code).toBe("not_directory");
      const output = { stdout: "", stderr: "" };
      const shell = await env.exec(
        ["/bin/sh", "-c", String.raw`printf "%s\n" "$PWD" "$NOTE"; printf error >&2`],
        {
          cwd: "work",
          env: { NOTE: "literal $(touch escaped)" },
          spill: { afterBytes: 1, afterLines: 1 },
          onOutput: (text, _ctx, info) => {
            output[info.stream] += text;
          },
        },
        context,
      );
      if (!shell.ok) throw shell.error;
      expect(shell.value.exitCode).toBe(0);
      expect(output.stdout).toContain(join(wall.dirs.home, "work"));
      expect(output.stdout).toContain("literal $(touch escaped)");
      expect(output.stderr).toBe("error");
      const { spillPath } = shell.value;
      expect(spillPath).toBeDefined();
      if (spillPath === undefined) throw new Error("Missing spill file");
      expect(value(await env.readTextFile(spillPath, context))).toContain("literal $(touch escaped)");
      expect(value(await env.exists("work/escaped", context))).toBe(false);
    });
  });

  it("keeps the spilled output of a command held to the wall's maximum", async () => {
    await withSeat(async (env) => {
      const shell = await env.exec(
        ["/bin/sh", "-c", String.raw`printf 'before the end\n'; sleep 10`],
        { timeout: 5, spill: { afterBytes: 1, afterLines: 1 } },
        context,
      );
      expect(shell.ok).toBe(false);
      if (shell.ok) return;
      expect(shell.error.code).toBe("timeout");
      const { spillPath } = shell.error;
      if (spillPath === undefined) throw new Error("The timeout lost its spill file");
      expect(value(await env.readTextFile(spillPath, context))).toContain("before the end");
    });
  }, 20_000);

  it("ends a command that stops the program watching its time", async () => {
    await withSeat(async (env) => {
      const shell = await env.exec("kill -STOP $PPID; sleep 30", { timeout: 1 }, context);
      expect(shell.ok ? "" : shell.error.code).toBe("timeout");
    });
  }, 20_000);

  it("ends a command on abort and cancels a queued file operation before it starts", async () => {
    await withSeat(async (env, wall) => {
      value(await env.writeFile("warm", "", context));
      const abort = new AbortController();
      const started = Promise.withResolvers<void>();
      const running = env.exec(
        'i=0; while :; do i=$((i+1)); echo $i > "$HOME/beat"; echo ready; sleep 0.01; done',
        { onOutput: () => started.resolve() },
        withAbortSignal(abort.signal, context),
      );
      await started.promise;
      const queuedAbort = new AbortController();
      const queued = env.writeFile("never-written", "no", withAbortSignal(queuedAbort.signal, context));
      queuedAbort.abort();
      abort.abort();
      const result = await running;
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("Command escaped the abort");
      expect(result.error.code).toBe("aborted");
      expect((await queued).ok).toBe(false);
      expect(existsSync(join(wall.dirs.home, "never-written"))).toBe(false);
      await stopped(join(wall.dirs.home, "beat"));
    });
  });

  it("reuses one walled worker across many file operations and recovers after an aborted operation or a killed worker", async () => {
    await withSeat(async (env, wall) => {
      for (let i = 0; i < 20; i++) {
        const name = `batch-${String(i)}.txt`;
        value(await env.writeFile(name, `payload-${String(i)}`, context));
        expect(value(await env.readTextFile(name, context))).toBe(`payload-${String(i)}`);
        expect(value(await env.fileInfo(name, context)).kind).toBe("file");
      }
      expect(value(await env.listDir(".", context)).length).toBeGreaterThanOrEqual(20);
      expect((await env.readTextFile("does-not-exist", context)).ok).toBe(false);
      const abort = new AbortController();
      abort.abort();
      const working = workersOf(wall);
      expect(() => runtimeProcess.kill(-Math.min(...working), 0)).not.toThrow();
      const refused = await env.readTextFile("batch-0.txt", withAbortSignal(abort.signal, context));
      expect(workersOf(wall)).toEqual(working);
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.error.code).toBe("aborted");
      expect((await env.createTempDir("no", withAbortSignal(abort.signal, context))).ok).toBe(false);
      value(await env.writeFile("after-abort.txt", "\uFEFFrecovered", context));
      for (const pid of workersOf(wall)) runtimeProcess.kill(pid, "SIGKILL");
      await Bun.sleep(100);
      expect(value(await env.readTextFile("after-abort.txt", context))).toBe("\uFEFFrecovered");
      let heard = 0;
      const thrown = await env.exec(
        "seq 1 300000",
        {
          onOutput: () => {
            heard += 1;
            throw new Error("not wanted");
          },
        },
        context,
      );
      expect([heard, thrown.ok ? "" : thrown.error.code]).toEqual([1, "callback_error"]);
      const madeFifo = await env.exec(["mkfifo", "pipe"], undefined, context);
      expect(madeFifo.ok && madeFifo.value.exitCode === 0).toBe(true);
      expect((await env.openTextLineReader("pipe", context)).ok).toBe(false);
      expect((await env.readTextLines("pipe", undefined, context)).ok).toBe(false);
      expect((await env.readTextFile("pipe", context)).ok).toBe(false);
      const tempDir = value(await env.createTempDir(undefined, context));
      expect(value(await env.fileInfo(tempDir, context)).kind).toBe("directory");
      for (const name of ["one", "two"]) value(await env.writeFile(`pair/${name}`, name, context));
      const reader = value(await env.openDirReader("pair", context));
      expect(value(await reader.next(1, context))).toMatchObject({
        entries: [{ kind: "file" }],
        done: false,
      });
      expect((await env.remove("pair", { recursive: false }, context)).ok).toBe(false);
      value(await env.remove("pair", { recursive: true }, context));
      expect((await reader.next(1, context)).ok).toBe(false);
      expect(value(await env.readTextFile("after-abort.txt", context))).toBe("\uFEFFrecovered");
      await env.cleanup(context);
      expect(workersOf(wall)).toEqual([]);
    });
  });

  it("sources .toolchain/env.sh once per exec and ignores noisy stderr in the protocol stream", async () => {
    await withSeat(async (_env, wall) => {
      const toolTree = join(wall.dirs.home, "harness", ".toolchain");
      const countFile = join(wall.dirs.home, "env-count.log");
      await _env.writeFile(
        "harness/.toolchain/env.sh",
        `echo x >> "${countFile}"\necho "noisy env stderr" >&2\nexport ANA_ONCE_MARKER=ok\n`,
        context,
      );
      await _env.writeFile("harness/.toolchain/docs/guide.md", "DOC-SEAM-OK\n", context);
      const env = sandboxedEnv({ ...wall, toolTree });
      try {
        let output = "";
        const result = await env.exec(
          `echo "noisy cmd stderr" >&2; printf '%s:%s' "$ANA_ONCE_MARKER" "$(cat "$ANA_HARNESS_DOCS/guide.md")"`,
          {
            onOutput: (text) => {
              output += text;
            },
          },
          context,
        );
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.value.exitCode).toBe(0);
        expect(output).toContain("ok:DOC-SEAM-OK");
        expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(1);
      } finally {
        await env.cleanup(context);
      }
    });
  });

  it("expands leading $ANA_TOOLCHAIN, $ANA_HARNESS_DOCS, $TMPDIR and $HOME in walled file ops while keeping tool trees read-only and traversal closed", async () => {
    await withSeat(async (bareEnv, wall, canary) => {
      const toolTree = join(dirname(canary), ".ana", "d2", "c", "states", "tree-abc");
      lay(toolTree, { "lib/mod.py": "LIB_OK\n", "docs/guide.md": "DOC_OK\n" });
      expect((await bareEnv.readTextFile("$ANA_TOOLCHAIN/lib/mod.py", context)).ok).toBe(false);

      const env = sandboxedEnv({ ...wall, toolTree });
      try {
        for (const [alias, root] of [
          ["~", wall.dirs.home],
          ["$HOME", wall.dirs.home],
          ["${HOME}", wall.dirs.home],
          ["$TMPDIR", wall.dirs.temp],
          ["${TMPDIR}", wall.dirs.temp],
          ["$ANA_TOOLCHAIN", toolTree],
          ["${ANA_TOOLCHAIN}", toolTree],
          ["$ANA_HARNESS_DOCS", join(toolTree, "docs")],
          ["${ANA_HARNESS_DOCS}", join(toolTree, "docs")],
        ] as const) {
          expect(value(await env.absolutePath(alias, context))).toBe(root);
        }
        expect(value(await env.readTextFile("$ANA_TOOLCHAIN/lib/mod.py", context))).toBe("LIB_OK\n");
        expect(value(await env.readTextFile("${ANA_TOOLCHAIN}/lib/mod.py", context))).toBe("LIB_OK\n");
        expect(value(await env.readTextFile("$ANA_HARNESS_DOCS/guide.md", context))).toBe("DOC_OK\n");
        expect(value(await env.readTextFile("${ANA_HARNESS_DOCS}/guide.md", context))).toBe("DOC_OK\n");
        value(await env.writeFile("$TMPDIR/note.txt", "TMP_OK\n", context));
        expect(value(await env.readTextFile("${TMPDIR}/note.txt", context))).toBe("TMP_OK\n");
        value(await env.writeFile("$HOME/home.txt", "HOME_OK\n", context));
        expect(value(await env.readTextFile("${HOME}/home.txt", context))).toBe("HOME_OK\n");

        expect((await env.writeFile("$ANA_TOOLCHAIN/escape.py", "bad", context)).ok).toBe(false);
        expect((await env.writeFile("$ANA_HARNESS_DOCS/escape.md", "bad", context)).ok).toBe(false);
        expect(existsSync(join(toolTree, "escape.py"))).toBe(false);
        expect(existsSync(join(toolTree, "docs", "escape.md"))).toBe(false);
        expect((await env.readTextFile("$ANA_TOOLCHAIN_FAKE/lib/mod.py", context)).ok).toBe(false);
        expect((await env.readTextFile("$ANA_TOOLCHAIN/../../../../../canary.txt", context)).ok).toBe(false);
      } finally {
        await env.cleanup(context);
      }
    });
  });

  it("reuses one persistent overlay file worker across 30 file ops and drops it cleanly before exec", async () => {
    await withSeat(async (_bareEnv, wall, canary) => {
      const lowerTree = join(dirname(canary), ".ana", "d2", "c", "states", "tree-overlay");
      lay(lowerTree, { "lib/base.py": "BASE=1\n" });
      const solved = solverSandbox({
        base: wall.base,
        dirs: wall.dirs,
        toolTree: lowerTree,
        toolBuild: null,
        limits: { shellDefaultSeconds: 5, shellMaxSeconds: 10 },
      });
      const env = sandboxedEnv(solved);
      try {
        for (let i = 0; i < 30; i += 1) {
          const path = `walk-${String(i)}.txt`;
          value(await env.writeFile(path, `line-${String(i)}\n`, context));
          expect(value(await env.fileInfo(path, context)).kind).toBe("file");
          expect(value(await env.readTextFile(path, context))).toBe(`line-${String(i)}\n`);
        }
        expect(value(await env.readTextFile("$ANA_TOOLCHAIN/lib/base.py", context))).toBe("BASE=1\n");

        const firstExec = await env.exec(
          'printf "EXEC_WROTE_TOOL=1\\n" > "$ANA_TOOLCHAIN/lib/from_exec.py" && printf "exec-home\\n" > "$HOME/from_exec.txt"',
          undefined,
          context,
        );
        expect(firstExec.ok && firstExec.value.exitCode === 0).toBe(true);
        expect(value(await env.readTextFile("$ANA_TOOLCHAIN/lib/from_exec.py", context))).toBe(
          "EXEC_WROTE_TOOL=1\n",
        );
        expect(value(await env.readTextFile("from_exec.txt", context))).toBe("exec-home\n");

        value(await env.writeFile("$ANA_TOOLCHAIN/lib/from_file.py", "FILE_WROTE_TOOL=2\n", context));
        let seen = "";
        const secondExec = await env.exec(
          'cat "$ANA_TOOLCHAIN/lib/from_file.py" && cat "$ANA_TOOLCHAIN/lib/base.py"',
          {
            onOutput: (chunk) => {
              seen += chunk;
            },
          },
          context,
        );
        expect(secondExec.ok && secondExec.value.exitCode === 0).toBe(true);
        expect(seen).toContain("FILE_WROTE_TOOL=2");
        expect(seen).toContain("BASE=1");
        expect(existsSync(join(lowerTree, "lib", "from_exec.py"))).toBe(false);
        expect(existsSync(join(lowerTree, "lib", "from_file.py"))).toBe(false);
        expect(value(await env.readTextFile("from_exec.txt", context))).toBe("exec-home\n");
        await Promise.all([env.cleanup(context), env.cleanup(context)]);
      } finally {
        await env.cleanup(context);
      }
    });
  }, 30_000);
});
