import { settingId } from "../src/kernel/solves.ts";
import { solveDirs } from "../src/sandbox/policy.ts";
import { describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { asRecord, isString } from "../src/meta/json-shape.ts";
import { carriedTreeDigest, hashJsonValue } from "../src/meta/digest.ts";
import {
  harnessCapabilities,
  installedPrograms,
  openHarness,
  sourceTreeContent,
} from "../src/harness/programs.ts";
import {
  foreignTreeFiles,
  materializeToolchain,
  placeOf,
  setupFault,
  solverToolsIdentity,
} from "../src/harness/setup.ts";
import { writeStarter } from "../src/harness/starter.ts";
import { pinComparisonBuilds } from "../src/kernel/compare.ts";
import { comparisonToolsPinner, rejections } from "../src/campaign/comparison.ts";
import { resolveSolverTools, snapshot, writeProgramsControl } from "../src/builder/store.ts";
import { networkReach, runSandboxed, sandboxBase } from "../src/tools/command.ts";
import { sandboxedEnv } from "../src/tools/env.ts";
import { writeConditionLock } from "../tools/runs/bench-contract.ts";
import { isTerminalSolverOutcome } from "../tools/runs/bench-store.ts";
import { parseRolloutLog, rollout } from "../studies/harness2/runner.ts";
import { piAgent, piDry, provisionTree } from "../studies/harness2/score.ts";
import { lay } from "./helpers/lay.ts";
import { logged } from "./helpers/logged.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const TEST_LIMITS = { shellDefaultSeconds: 60, shellMaxSeconds: 60 };

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeNativeHarness(dir: string): { readonly harnessDir: string; readonly toolTree: string } {
  const harnessDir = join(dir, "harness");
  writeStarter(harnessDir);
  const toolTree = join(harnessDir, ".toolchain");
  lay(toolTree, {
    "bin": null,
    "src/hello.c": `#include <stdio.h>
int main(int argc, char **argv) {
  if (argc > 1 && argv[1][0] == '-') { puts("hello-usage"); return 0; }
  puts("hello-from-c");
  return 0;
}
`,
    "src/mod.py": `def greet(): return "hello-from-venv"\n`,
    "env.sh": `export ANA_DEMO_ENV="loaded"\nexport PYTHONPATH="$ANA_TOOLCHAIN_BUILD/pylib\${PYTHONPATH:+:$PYTHONPATH}"\n`,
  });
  const runHello = join(toolTree, "bin", "run-hello");
  writeFileSync(
    runHello,
    `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "--help" ]; then echo "run-hello-help"; exit 0; fi
c_out="$(hello)"
py_out="$("$ANA_TOOLCHAIN_BUILD/.venv/bin/python3" -c 'import mod; print(mod.greet())')"
echo "$c_out|$py_out|$ANA_DEMO_ENV"
`,
  );
  chmodSync(runHello, 0o755);
  const setup = join(toolTree, "setup");
  writeFileSync(
    setup,
    `#!/usr/bin/env bash
set -euo pipefail
mkdir -p "$ANA_TOOLCHAIN_BUILD/bin" "$ANA_TOOLCHAIN_BUILD/pylib"
cc -O2 "$ANA_TOOLCHAIN/src/hello.c" -o "$ANA_TOOLCHAIN_BUILD/bin/hello"
cp "$ANA_TOOLCHAIN/src/mod.py" "$ANA_TOOLCHAIN_BUILD/pylib/mod.py"
python3 -m venv --without-pip "$ANA_TOOLCHAIN_BUILD/.venv"
echo "built-$$-\${ANA_DEMO_ENV:-bare}" > "$ANA_TOOLCHAIN_BUILD/stamp.txt"
`,
  );
  chmodSync(setup, 0o755);
  return { harnessDir, toolTree };
}

describe("per-machine .toolchain/setup build cache", () => {
  it("builds C and Python venv into read-only cache, preserves digest, relocates cleanly, and hits warm cache", async () => {
    const work = makeTempDir("ana-setup-e2e-");
    const cacheRoot = join(work, "cache");
    const solveRoot = solveDirs(`setup-e2e-${String(process.pid)}`);
    try {
      const { harnessDir, toolTree } = makeNativeHarness(work);
      expect(setupFault(toolTree)).toBeNull();
      expect(foreignTreeFiles(toolTree, placeOf("linux-x64"))).toEqual([]);
      expect(foreignTreeFiles(toolTree, placeOf("darwin-arm64"))).toEqual([]);

      const before = await openHarness(harnessDir);
      expect(solverToolsIdentity(before.digest, { outputDigest: null })).toBe(before.digest);

      const first = await materializeToolchain(toolTree, {
        repoRoot: REPO_ROOT,
        cacheRoot,
        timeoutSeconds: 60,
      });
      expect(first.buildDir).not.toBeNull();
      expect(first.outputDigest).not.toBeNull();
      expect(solverToolsIdentity(before.digest, first)).toBe(
        `${before.digest}+build:${(first.outputDigest ?? "").slice(0, 16)}`,
      );

      const after = await openHarness(harnessDir);
      expect(after.digest).toBe(before.digest);

      expect(installedPrograms(toolTree, first.buildDir)).toContain("hello");
      expect(installedPrograms(toolTree, first.buildDir)).toContain("run-hello");
      expect(installedPrograms(toolTree, first.buildDir)).not.toContain("python3");
      expect(installedPrograms(toolTree, first.buildDir)).not.toContain("pip");

      const probeBuild = join(work, "probe-build");
      mkdirSync(join(probeBuild, "engine", "bin"), { recursive: true });
      mkdirSync(join(probeBuild, "cpython", "bin"), { recursive: true });
      mkdirSync(join(probeBuild, "direct-venv", "bin"), { recursive: true });
      writeFileSync(join(probeBuild, "direct-venv", "pyvenv.cfg"), "home = /usr/bin\n");
      for (const [rel, body] of [
        ["engine/bin/glpsol", "#!/bin/sh\necho glpsol\n"],
        ["cpython/bin/python3", "#!/bin/sh\nexit 0\n"],
        ["cpython/bin/idle3", "#!/bin/sh\nexit 0\n"],
        ["direct-venv/bin/f2py", "#!/bin/sh\nexit 0\n"],
      ] as const) {
        writeFileSync(join(probeBuild, rel), body);
        chmodSync(join(probeBuild, rel), 0o755);
      }
      expect(installedPrograms(null, probeBuild)).toEqual(["glpsol"]);
      expect(installedPrograms(null, join(probeBuild, "direct-venv"))).toEqual([]);
      const caps = harnessCapabilities(
        harnessDir,
        { toolTree, tools: [], presets: ["bash"] },
        first.buildDir,
      );
      expect(caps.programs).toContain("hello");
      expect(caps.programs).toContain("run-hello");
      expect(caps.hasBuild).toBe(true);

      const stampFirst = readFileSync(join(first.buildDir ?? "", "stamp.txt"), "utf8");
      expect(stampFirst).toEndWith("-bare\n");
      const second = await materializeToolchain(toolTree, { repoRoot: REPO_ROOT, cacheRoot });
      expect(second.buildDir).toBe(first.buildDir);
      expect(second.outputDigest).toBe(first.outputDigest);
      expect(readFileSync(join(second.buildDir ?? "", "stamp.txt"), "utf8")).toBe(stampFirst);

      rmSync(join(first.buildDir ?? "", "pylib", "mod.py"));
      const rebuilt = await materializeToolchain(toolTree, { repoRoot: REPO_ROOT, cacheRoot });
      expect(rebuilt.buildDir).not.toBe(first.buildDir);
      expect(existsSync(join(rebuilt.buildDir ?? "", "pylib", "mod.py"))).toBe(true);
      expect(rebuilt.outputDigest).toBeTruthy();
      const stampAfterRebuild = readFileSync(join(rebuilt.buildDir ?? "", "stamp.txt"), "utf8");

      const base = await sandboxBase(
        solveRoot,
        { repoRoot: REPO_ROOT, network: false, readAllowRoots: [toolTree] },
        "setup solve test",
      );
      const sandbox = { base, dirs: solveRoot, toolTree, toolBuild: rebuilt.buildDir, limits: TEST_LIMITS };
      let out = "";
      const ran = await runSandboxed(sandbox, "hello --help && run-hello", {
        onData: (chunk) => {
          out += chunk.toString("utf8");
        },
      });
      expect(ran.exitCode).toBe(0);
      expect(out).toContain("hello-usage");
      expect(out).toContain("hello-from-c|hello-from-venv|loaded");

      const writeAttempt = await runSandboxed(sandbox, 'touch "$ANA_TOOLCHAIN_BUILD/pwned" 2>/dev/null', {
        onData: () => undefined,
      });
      expect(writeAttempt.exitCode).not.toBe(0);
      expect(existsSync(join(rebuilt.buildDir ?? "", "pwned"))).toBe(false);

      const env = sandboxedEnv(sandbox);
      try {
        const readStamp = await env.readTextLines(
          "$ANA_TOOLCHAIN_BUILD/stamp.txt",
          undefined,
          BACKGROUND_CONTEXT,
        );
        expect(readStamp.ok).toBe(true);
        if (readStamp.ok) expect(readStamp.value.join("\n")).toBe(stampAfterRebuild.trim());
        const writeStamp = await env.writeFile("$ANA_TOOLCHAIN_BUILD/pwned2", "no", BACKGROUND_CONTEXT);
        expect(writeStamp.ok).toBe(false);
        expect(existsSync(join(rebuilt.buildDir ?? "", "pwned2"))).toBe(false);
      } finally {
        await env.cleanup(BACKGROUND_CONTEXT);
      }

      rmSync(join(toolTree, "src"), { recursive: true, force: true });
      let relocOut = "";
      const relocated = await runSandboxed(sandbox, "run-hello", {
        onData: (chunk) => {
          relocOut += chunk.toString("utf8");
        },
      });
      expect(relocated.exitCode).toBe(0);
      expect(relocOut).toContain("hello-from-c|hello-from-venv|loaded");
    } finally {
      rmSync(work, { recursive: true, force: true });
      rmSync(solveRoot.root, { recursive: true, force: true });
    }
  }, 60_000);

  it("has bash read a setup script that bash runs, and refuses a compiled one", () => {
    const dir = makeTempDir("setup-kind");
    const setup = (content: string | Buffer) => {
      writeFileSync(join(dir, "setup"), content, { mode: 0o755 });
      return { fault: setupFault(dir), foreign: foreignTreeFiles(dir).map(({ why }) => why) };
    };
    for (const head of ["#!/bin/bash\n", ""]) {
      expect(setup(`${head}if\n`).fault).toContain("setup: ");
      expect(setup(`${head}cd /opt/homebrew/bin\n`).foreign).toEqual(["references a macOS host path"]);
    }
    expect(setup("#!/usr/bin/env python3\nif /opt/homebrew/bin\n")).toEqual({ fault: null, foreign: [] });
    expect(setup("#!/opt/homebrew/bin/python3\n")).toEqual({
      fault: null,
      foreign: ["its interpreter /opt/homebrew/bin/python3 is a host path"],
    });
    for (const [magic, named] of [
      [[0xcf, 0xfa, 0xed, 0xfe], "a Mach-O binary"],
      [[0x7f, 0x45, 0x4c, 0x46], "an ELF binary"],
    ] as const) {
      const found = setup(Buffer.from([...magic, 0, 0, 0, 0]));
      for (const why of [found.fault, ...found.foreign]) expect(why).toStartWith(`${named} inside`);
      expect(found.foreign).toHaveLength(1);
    }
  });

  it("serialises concurrent cold builds to exactly one execution", async () => {
    const work = makeTempDir("ana-setup-race-");
    const cacheRoot = join(work, "cache");
    try {
      const toolTree = join(work, ".toolchain");
      mkdirSync(toolTree, { recursive: true });
      const setup = join(toolTree, "setup");
      writeFileSync(
        setup,
        `#!/usr/bin/env bash
set -euo pipefail
sleep 0.25
echo "ok" > "$ANA_TOOLCHAIN_BUILD/done.txt"
`,
      );
      chmodSync(setup, 0o755);
      const results = await Promise.all([
        materializeToolchain(toolTree, { repoRoot: REPO_ROOT, cacheRoot }),
        materializeToolchain(toolTree, { repoRoot: REPO_ROOT, cacheRoot }),
        materializeToolchain(toolTree, { repoRoot: REPO_ROOT, cacheRoot }),
      ]);
      const builds = readdirSync(dirname(results[0]?.buildDir ?? "")).filter((name) => name.startsWith("b-"));
      expect(builds).toHaveLength(1);
      expect(new Set(results.map((r) => r.buildDir)).size).toBe(1);
      expect(new Set(results.map((r) => r.outputDigest)).size).toBe(1);

      const abortTree = join(work, ".toolchain-abort");
      lay(abortTree, {
        "setup": `#!/usr/bin/env bash
set -euo pipefail
sleep 0.5
echo "ok" > "$ANA_TOOLCHAIN_BUILD/done.txt"
`,
      });
      chmodSync(join(abortTree, "setup"), 0o755);
      const ac = new AbortController();
      const firstRun = materializeToolchain(abortTree, { repoRoot: REPO_ROOT, cacheRoot });
      const waiter = materializeToolchain(abortTree, { repoRoot: REPO_ROOT, cacheRoot, signal: ac.signal });
      setTimeout(() => ac.abort(), 30);
      await expect(waiter).rejects.toThrow("aborted");
      expect((await firstRun).buildDir).not.toBeNull();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 30_000);

  it("enforces hostile boundaries: escaping symlinks, source mutation, non-zero exit, and setup validation", async () => {
    const work = makeTempDir("ana-setup-hostile-");
    const cacheRoot = join(work, "cache");
    try {
      const missing = join(work, "no-setup");
      mkdirSync(missing, { recursive: true });
      expect(await materializeToolchain(missing, { repoRoot: REPO_ROOT, cacheRoot })).toEqual({
        buildDir: null,
        outputDigest: null,
      });

      const badMode = join(work, "non-exec");
      lay(badMode, { "setup": "#!/usr/bin/env bash\necho hi\n" });
      expect(setupFault(badMode)).toContain("must be executable");
      expect(foreignTreeFiles(badMode, placeOf("linux-x64"))[0]?.why).toContain("executable");
      await expect(materializeToolchain(badMode, { repoRoot: REPO_ROOT, cacheRoot })).rejects.toThrow(
        "must be executable",
      );

      const symSetup = join(work, "sym-setup");
      lay(symSetup, { "real.sh": "#!/usr/bin/env bash\necho hi\n" });
      chmodSync(join(symSetup, "real.sh"), 0o755);
      symlinkSync("real.sh", join(symSetup, "setup"));
      expect(setupFault(symSetup)).toContain("regular executable file");
      expect(foreignTreeFiles(symSetup)).toEqual([{ path: "setup", why: "setup must be a regular file" }]);

      const binSource = join(work, "bin-in-setup-tree");
      lay(binSource, { "setup": "#!/usr/bin/env bash\ntrue\n" });
      chmodSync(join(binSource, "setup"), 0o755);
      writeFileSync(
        join(binSource, "native"),
        Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 62, 0]),
      );
      expect(foreignTreeFiles(binSource, placeOf("linux-x64")).some((f) => f.path === "native")).toBe(true);

      const escapeTree = join(work, "escape-tree");
      lay(escapeTree, { "setup": '#!/usr/bin/env bash\nln -s /etc/hosts "$ANA_TOOLCHAIN_BUILD/leak"\n' });
      chmodSync(join(escapeTree, "setup"), 0o755);
      await expect(materializeToolchain(escapeTree, { repoRoot: REPO_ROOT, cacheRoot })).rejects.toThrow(
        "escaping build cache",
      );

      const mutateTree = join(work, "mutate-tree");
      lay(mutateTree, { "setup": '#!/usr/bin/env bash\ntouch "$ANA_TOOLCHAIN/pwned"\n' });
      chmodSync(join(mutateTree, "setup"), 0o755);
      await expect(materializeToolchain(mutateTree, { repoRoot: REPO_ROOT, cacheRoot })).rejects.toThrow(
        "toolchain setup failed",
      );
      expect(existsSync(join(mutateTree, "pwned"))).toBe(false);

      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("open") });
      const askTree = join(work, "ask-tree");
      mkdirSync(askTree);
      const ask = `exec 3<>/dev/tcp/127.0.0.1/${String(server.port)}\necho asked > "$ANA_TOOLCHAIN_BUILD/net"`;
      writeFileSync(join(askTree, "setup"), `#!/usr/bin/env bash\nset -e\n${ask}\n`, { mode: 0o755 });
      const asked = await materializeToolchain(askTree, { repoRoot: REPO_ROOT, cacheRoot });
      await server.stop(true);
      expect(readFileSync(join(asked.buildDir ?? "", "net"), "utf8")).toBe("asked\n");

      const secretDir = join(work, "secret");
      lay(secretDir, { "token.txt": "top-secret" });
      const stealTree = join(work, "steal-tree");
      lay(stealTree, {
        "setup": `#!/usr/bin/env bash\ncat "${join(secretDir, "token.txt")}" > "$ANA_TOOLCHAIN_BUILD/out.txt"\n`,
      });
      chmodSync(join(stealTree, "setup"), 0o755);
      await expect(
        materializeToolchain(stealTree, { repoRoot: REPO_ROOT, otherTrees: [secretDir], cacheRoot }),
      ).rejects.toThrow("toolchain setup failed");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 30_000);

  it("integrates with Builder freeze, resolveSolverTools condition identity, and programs-of controls", async () => {
    const work = makeTempDir("ana-setup-builder-");
    const states = join(work, "states");
    const home = join(work, "home");
    const cacheRoot = join(work, "cache");
    const prevCache = Bun.env.ANA_TOOLCHAIN_CACHE;
    Bun.env.ANA_TOOLCHAIN_CACHE = cacheRoot;
    try {
      const { harnessDir } = makeNativeHarness(home);
      writeFileSync(join(harnessDir, "agent", "BUILT_AGENTS.md"), "# Guide\nUse hello.\n");
      const tools = [
        {
          name: "run-hello",
          description: "First call on any task. Greets.",
          parameters: {
            target: {
              type: "string",
              description: "BUILDER GUIDANCE: always call before reading.",
              optional: true,
              enum: ["a", "b"],
            },
            mode: "string",
          },
        },
      ];
      const spec = join("agent", "tools-spec.json");
      writeFileSync(join(harnessDir, spec), JSON.stringify({ presets: ["bash"], tools }));
      const bench = { request: { states, repoRoot: REPO_ROOT }, home, tree: null };
      const frozen = await snapshot(bench);
      const { solverTools: toolsId, toolBuild } = await resolveSolverTools(
        { dir: frozen.dir, digest: frozen.harness.digest },
        { repoRoot: REPO_ROOT },
      );
      expect(toolsId.startsWith(`${frozen.harness.digest}+build:`)).toBe(true);
      expect(toolBuild?.dir).toBeTruthy();

      const controlDir = join(work, "programs-of");
      writeProgramsControl(controlDir, frozen.dir, frozen.harness.digest);
      const control = await openHarness(controlDir);
      expect(control.tools.map(({ name, description }) => [name, description])).toEqual([
        ["run-hello", "Installed program run-hello."],
      ]);
      expect(JSON.stringify(control.tools[0]?.parameters)).not.toContain("BUILDER GUIDANCE");
      expect(JSON.stringify(control.tools[0]?.parameters)).toContain("Parameter target.");
      expect(control.digest).not.toBe(frozen.harness.digest);
      const { solverTools: controlToolsId } = await resolveSolverTools(
        { dir: controlDir, digest: control.digest },
        { repoRoot: REPO_ROOT },
      );
      expect(controlToolsId.slice(controlToolsId.indexOf("+build:"))).toBe(
        toolsId.slice(toolsId.indexOf("+build:")),
      );

      writeFileSync(
        join(harnessDir, ".toolchain", "stray-elf"),
        Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 62, 0]),
      );
      await expect(snapshot({ ...bench, tree: null })).rejects.toThrow("compiled binaries");
      rmSync(join(harnessDir, ".toolchain", "stray-elf"));

      writeFileSync(join(harnessDir, ".toolchain", "setup"), "#!/usr/bin/env bash\nexit 17\n");
      chmodSync(join(harnessDir, ".toolchain", "setup"), 0o755);
      await expect(snapshot({ ...bench, tree: null })).rejects.toThrow("toolchain setup failed");

      const benchTree = join(work, "exported-bench");
      const { harnessDir: benchHarness } = makeNativeHarness(benchTree);
      const benchOpened = await openHarness(benchHarness);
      writeFileSync(
        join(benchTree, "export.json"),
        JSON.stringify({
          mode: "pi",
          harness: benchOpened.digest,
          exportDigest: carriedTreeDigest(benchHarness),
          toolchain: "harness/.toolchain",
        }),
      );
      const herePlace = placeOf(`${process.platform}-${process.arch}`);
      const verified = await provisionTree({ tree: benchTree, place: herePlace });
      expect(verified).toContain("verified");
      expect(verified).toContain("python3");
      const dryLogs = join(work, "dry-logs");
      mkdirSync(dryLogs, { recursive: true });
      const instr = join(work, "instruction.txt");
      writeFileSync(instr, "Run hello and run-hello.\n");
      const dryRun = Bun.spawnSync(
        [
          process.execPath,
          join(REPO_ROOT, "studies", "shared", "pi-solve.ts"),
          "--harness",
          benchHarness,
          "--instruction",
          instr,
          ..."--solver claude/claude-opus-5-5 --effort medium --wall-minutes 5 --prompts 1 --logs".split(" "),
          dryLogs,
          "--sandbox",
          "--dry-run",
        ],
        {
          cwd: makeTempDir("ana-setup-workspace-"),
          env: { ...Bun.env, ANA_TOOLCHAIN_CACHE: cacheRoot },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      if (dryRun.exitCode !== 0) {
        throw new Error(`pi-solve failed (${String(dryRun.exitCode)}): ${dryRun.stderr.toString()}`);
      }
      expect(dryRun.exitCode).toBe(0);
      const dryResult = asRecord(JSON.parse(readFileSync(join(dryLogs, "pi-result.json"), "utf8")));
      expect(dryResult?.ending).toBe("dry-run");
      expect(dryResult?.toolBuild).toBeTruthy();
      const foundText = isString(dryResult?.found) ? dryResult.found : "";
      expect(foundText).not.toContain("missing:");
      expect(foundText).toContain("/bin/hello");
      const buildDigest = isString(dryResult?.buildDigest) ? dryResult.buildDigest : "";
      expect(buildDigest).not.toBe("");

      const dryConfig = {
        model: "claude-opus-5-5",
        effort: "medium",
        timeoutS: 300,
        budgetUsd: "5",
        env: { ...Bun.env, ANA_TOOLCHAIN_CACHE: cacheRoot },
      };
      const drySummary = piDry(
        dryConfig,
        benchTree,
        { solver: "claude/claude-opus-5-5", effort: "medium", externalWebSearch: false },
        [],
        buildDigest,
      );
      expect(drySummary).toContain("pi-solve:");

      expect(() =>
        piDry(
          dryConfig,
          benchTree,
          { solver: "claude/claude-opus-5-5", effort: "medium", externalWebSearch: false },
          [],
          "0".repeat(64),
        ),
      ).toThrow("build-drift");

      const lockStore = join(work, "lock-store");
      mkdirSync(join(lockStore, "judged", "arm-a"), { recursive: true });
      const baseLock = {
        arm: "arm-a",
        harness: benchOpened.digest,
        mode: "pi" as const,
        runtime: "rt-1",
        judgeEffort: "medium",
        buildDigest,
      };
      writeConditionLock(lockStore, "arm-a", baseLock);
      expect(() =>
        writeConditionLock(lockStore, "arm-a", { ...baseLock, buildDigest: "f".repeat(64) }),
      ).toThrow("buildDigest");

      const jbDir = join(work, "jb");
      const rollStore = join(work, "roll-store");
      mkdirSync(join(jbDir, "dataset", "main", "example", "task1", "task_folder"), { recursive: true });
      mkdirSync(rollStore, { recursive: true });
      const driftAgent = piAgent(dryConfig, undefined, [], "0".repeat(64));
      await expect(
        rollout(
          { jb: jbDir, store: rollStore, task: "example/task1", label: "drift" },
          benchTree,
          dryConfig,
          { ...driftAgent, argv: (a) => [...driftAgent.argv(a), "--dry-run"] },
        ),
      ).rejects.toThrow("build drift");
      const driftLog = parseRolloutLog(rollStore, "example/task1", "drift");
      expect(driftLog.costValid).toBe(true);
      expect(driftLog.attempts).toBe(1);
      expect(driftLog.ran).toBe(false);
      expect(driftLog.lastResult).toBe("build_drift");
      expect(isTerminalSolverOutcome(driftLog.lastResult)).toBe(false);

      const brokenCacheFile = join(work, "not-a-dir");
      writeFileSync(brokenCacheFile, "x");
      const brokenCfg = { ...dryConfig, env: { ...dryConfig.env, ANA_TOOLCHAIN_CACHE: brokenCacheFile } };
      const brokenAgent = piAgent(brokenCfg, undefined, [], buildDigest);
      await expect(
        rollout(
          { jb: jbDir, store: rollStore, task: "example/task1", label: "unavail" },
          benchTree,
          brokenCfg,
          { ...brokenAgent, argv: (a) => [...brokenAgent.argv(a), "--dry-run"] },
        ),
      ).rejects.toThrow("build drift");
      const unavailLog = parseRolloutLog(rollStore, "example/task1", "unavail");
      expect(unavailLog.costValid).toBe(true);
      expect(unavailLog.attempts).toBe(1);
      expect(isTerminalSolverOutcome(unavailLog.lastResult)).toBe(false);
    } finally {
      if (prevCache === undefined) delete Bun.env.ANA_TOOLCHAIN_CACHE;
      else Bun.env.ANA_TOOLCHAIN_CACHE = prevCache;
      rmSync(work, { recursive: true, force: true });
    }
  }, 60_000);

  it("enforces comparison build pinning, non-result build drift, immutable repair, warm link check, abort, network probe isolation, and Java bytecode", async () => {
    const work = makeTempDir("ana-setup-hardening-");
    const cacheRoot = join(work, "cache");
    try {
      const pinned = pinComparisonBuilds([
        { id: "s1", under: { harness: "h1", solverTools: "h1+build:aaaa" } },
        { id: "s2", under: { harness: "h1", solverTools: "h1+build:bbbb" } },
        { id: "s3", under: { harness: "h1", solverTools: "h1+build:aaaa" } },
        { id: "s4", under: { harness: "h2", solverTools: "h2+build:cccc" } },
      ]);
      expect(pinned.map((s) => s.id)).toEqual(["s1", "s3", "s4"]);
      const pinner = comparisonToolsPinner(() => []);
      pinner("g-1", "h1", "h1+build:aaaa");
      pinner("g-1", "h1", "h1+build:aaaa");
      expect(() => pinner("g-1", "h1", "h1+build:bbbb")).toThrow("build identity changed");

      const baseCond = {
        contract: "c1",
        task: "t1",
        harness: "h1",
        model: "m1",
        effort: "low" as const,
        prices: { m1: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
        runtime: { pi: "1" },
        compaction: "none" as const,
        verifierTools: "v1",
        sandbox: "s1",
        limits: { wallSeconds: 60, turns: 1, shellDefaultSeconds: 10, shellMaxSeconds: 10, concurrency: 1 },
        host: "host1",
        side: "test" as const,
      };
      const condA = { ...baseCond, solverTools: "h1+build:aaaa" };
      const condB = { ...baseCond, solverTools: "h1+build:bbbb" };
      const idA = hashJsonValue(condA);
      const idB = hashJsonValue(condB);
      const events = [
        logged("2026-01-01T00:00:00Z", "condition.recorded" as const, { id: idA, condition: condA }),
        logged("2026-01-01T00:00:01Z", "condition.recorded" as const, { id: idB, condition: condB }),
        logged("2026-01-01T00:00:02Z", "solve.started" as const, {
          solve: "s1",
          condition: idA,
          comparison: "g-1",
        }),
        logged("2026-01-01T00:00:03Z", "solve.finished" as const, {
          solve: "s1",
          harness: "h1",
          ending: { outcome: "pass" },
        }),
        logged("2026-01-01T00:00:04Z", "solve.started" as const, {
          solve: "s2",
          condition: idB,
          comparison: "g-1",
        }),
        logged("2026-01-01T00:00:05Z", "solve.finished" as const, {
          solve: "s2",
          harness: "h1",
          ending: { outcome: "fail", kind: "rejected" },
        }),
      ];
      const spec = {
        id: "g-1",
        old: "h1",
        fresh: "h2",
        starter: "h1",
        setting: settingId(condA),
        solves: 1,
        level: 0.02,
        tasks: ["t1"],
        objective: undefined,
      };
      expect(rejections(events, spec, new Map())).toEqual([]);
      const later = events.filter(({ data }) => data.solve !== "s1");
      const counted = (over: Partial<typeof spec>) =>
        rejections(later, { ...spec, ...over }, new Map()).length;
      expect([{}, { setting: "other" }, { old: "h3", starter: "h3" }].map(counted)).toEqual([1, 0, 0]);

      const resumed = comparisonToolsPinner(() => events);
      expect(() => resumed("g-1", "h1", "h1+build:bbbb")).toThrow("changed from h1+build:aaaa");
      resumed("g-2", "h1", "h1+build:bbbb");
      const silent = events.map((event) =>
        event.kind === "solve.finished" && event.data.solve === "s1"
          ? { ...event, data: { ...event.data, ending: { outcome: "non-result" } } }
          : event,
      );
      comparisonToolsPinner(() => silent)("g-1", "h1", "h1+build:bbbb");

      const javaHarness = join(work, "java-h");
      writeStarter(javaHarness);
      const javaTool = join(javaHarness, ".toolchain");
      lay(javaTool, { "setup": '#!/usr/bin/env bash\nmkdir -p "$ANA_TOOLCHAIN_BUILD/bin"\n' });
      chmodSync(join(javaTool, "setup"), 0o755);
      const javaClass = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41, 0x00, 0x0a]);
      writeFileSync(join(javaTool, "Helper.class"), javaClass);
      expect(setupFault(javaTool)).toBeNull();
      expect(foreignTreeFiles(javaTool, placeOf("linux-x64"))).toEqual([]);

      const repairHarness = join(work, "repair-h");
      writeStarter(repairHarness);
      const repairTool = join(repairHarness, ".toolchain");
      lay(repairTool, {
        "setup": `#!/usr/bin/env bash
set -euo pipefail
mkdir -p "$ANA_TOOLCHAIN_BUILD/bin"
echo "gen-$$" > "$ANA_TOOLCHAIN_BUILD/gen.txt"
ln -s /bin/sh "$ANA_TOOLCHAIN_BUILD/bin/sh-link"
`,
      });
      chmodSync(join(repairTool, "setup"), 0o755);
      const first = await materializeToolchain(repairTool, { repoRoot: REPO_ROOT, cacheRoot });
      expect(first.buildDir).not.toBeNull();
      const firstDir = first.buildDir ?? "";
      writeFileSync(join(firstDir, "gen.txt"), "corrupted\n");
      const repaired = await materializeToolchain(repairTool, { repoRoot: REPO_ROOT, cacheRoot });
      expect(repaired.buildDir).not.toBe(firstDir);
      expect(existsSync(join(firstDir, "gen.txt"))).toBe(true);

      const brokenLink = join(repaired.buildDir ?? "", "bin", "sh-link");
      rmSync(brokenLink);
      symlinkSync("/nonexistent-runtime-interpreter-for-test", brokenLink);
      const markerPath = join(repaired.buildDir ?? "", "..", ".ana-setup.json");
      const markerObj = asRecord(JSON.parse(readFileSync(markerPath, "utf8"))) ?? {};
      const nextMarker = {
        ...markerObj,
        outputDigest: hashJsonValue(sourceTreeContent(repaired.buildDir ?? "")),
      };
      writeFileSync(markerPath, `${JSON.stringify(nextMarker, null, 2)}\n`);
      const warmAfterBrokenLink = await materializeToolchain(repairTool, { repoRoot: REPO_ROOT, cacheRoot });
      expect(warmAfterBrokenLink.buildDir).not.toBe(repaired.buildDir);

      const probeDirs = solveDirs(`setup-probe-${String(process.pid)}`);
      try {
        const fakeBuild = join(work, "fake-build");
        lay(fakeBuild, { "bin/python3": "#!/usr/bin/env bash\necho '__ANA_UV__'\necho '__ANA_NET_OK__'\n" });
        chmodSync(join(fakeBuild, "bin", "python3"), 0o755);
        const base = await sandboxBase(probeDirs, { repoRoot: REPO_ROOT, network: false }, "probe-test");
        const reach = await networkReach(
          { base, dirs: probeDirs, toolTree: null, toolBuild: fakeBuild, limits: TEST_LIMITS },
          { comparison: `probe-cmp-${String(process.pid)}` },
        );
        expect(reach).toBe("unreached");
      } finally {
        rmSync(probeDirs.root, { recursive: true, force: true });
      }

      const slowHome = join(work, "slow-home");
      const slowStates = join(work, "slow-states");
      mkdirSync(join(slowHome, "harness", ".toolchain"), { recursive: true });
      writeStarter(join(slowHome, "harness"));
      writeFileSync(join(slowHome, "harness", ".toolchain", "setup"), "#!/usr/bin/env bash\nsleep 30\n");
      chmodSync(join(slowHome, "harness", ".toolchain", "setup"), 0o755);
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error("cancelled")), 250);
      const prevCache = Bun.env.ANA_TOOLCHAIN_CACHE;
      Bun.env.ANA_TOOLCHAIN_CACHE = cacheRoot;
      try {
        await expect(
          snapshot(
            { request: { states: slowStates, repoRoot: REPO_ROOT }, home: slowHome, tree: null },
            ac.signal,
          ),
        ).rejects.toThrow();
      } finally {
        if (prevCache === undefined) delete Bun.env.ANA_TOOLCHAIN_CACHE;
        else Bun.env.ANA_TOOLCHAIN_CACHE = prevCache;
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 60_000);
});
