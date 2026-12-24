import { settingId } from "../src/kernel/solves.ts";
import { solveDirs } from "../src/sandbox/policy.ts";
import { describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { asRecord, asString } from "../src/meta/json-shape.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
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
import { writeBare } from "../src/harness/starter.ts";
import { pinComparisonBuilds } from "../src/kernel/compare.ts";
import { comparisonToolsPinner, rejections } from "../src/campaign/comparison.ts";
import { resolveSolverTools, snapshot, writeProgramsControl } from "../src/builder/store.ts";
import { networkReach, runSandboxed, sandboxBase, UNREACHED_MS } from "../src/tools/command.ts";
import { sandboxedEnv } from "../src/tools/env.ts";
import { writeConditionLock } from "../tools/runs/bench-contract.ts";
import { isTerminalSolverOutcome } from "../tools/runs/bench-store.ts";
import { harnessExportDigest } from "../studies/shared/bundle.ts";
import { parseRolloutLog, rollout } from "../studies/harness2/runner.ts";
import { piAgent, piDry, provisionTree } from "../studies/harness2/score.ts";
import { withEnv } from "./helpers/env.ts";
import { condition } from "./helpers/examiner-seat.ts";
import { lay } from "./helpers/lay.ts";
import { logged } from "./helpers/logged.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const LIMITS = { shellDefaultSeconds: 60, shellMaxSeconds: 60 };
const LINUX = placeOf("linux-x64");
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 62, 0]);
const JAVA_CLASS = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41, 0x00, 0x0a]);

const bash = (text: string) => [`#!/usr/bin/env bash\nset -euo pipefail\n${text}\n`, 0o755] as const;

function workplace() {
  const work = mkdtempSync(join(tmpdir(), "ana-setup-"));
  const cacheRoot = join(work, "cache");
  return {
    work,
    cache: { ANA_TOOLCHAIN_CACHE: cacheRoot },
    tree: (name: string, setup: string, files: Parameters<typeof lay>[1] = {}) => {
      lay(join(work, name), { ...files, setup: bash(setup) });
      return join(work, name);
    },
    build: async (tree: string, more: { signal?: AbortSignal; otherTrees?: string[] } = {}) =>
      await materializeToolchain(tree, { repoRoot: REPO_ROOT, cacheRoot, timeoutSeconds: 60, ...more }),
    [Symbol.dispose]: () => {
      rmSync(work, { recursive: true, force: true });
    },
  };
}

function nativeHarness(dir: string) {
  const harness = join(dir, "harness");
  writeBare(harness);
  const tools = join(harness, ".toolchain");
  lay(tools, {
    "src/hello.c": `#include <stdio.h>
int main(int argc, char **argv) {
  if (argc > 1 && argv[1][0] == '-') { puts("hello-usage"); return 0; }
  puts("hello-from-c");
  return 0;
}
`,
    "src/mod.py": `def greet(): return "hello-from-venv"\n`,
    "env.sh": `export ANA_DEMO_ENV="loaded"\nexport PYTHONPATH="$ANA_TOOLCHAIN_BUILD/pylib\${PYTHONPATH:+:$PYTHONPATH}"\n`,
    "bin/run-hello": bash(`if [ "\${1:-}" = "--help" ]; then echo "run-hello-help"; exit 0; fi
c_out="$(hello)"
py_out="$("$ANA_TOOLCHAIN_BUILD/.venv/bin/python3" -c 'import mod; print(mod.greet())')"
echo "$c_out|$py_out|$ANA_DEMO_ENV"`),
    "setup": bash(`mkdir -p "$ANA_TOOLCHAIN_BUILD/bin" "$ANA_TOOLCHAIN_BUILD/pylib"
cc -O2 "$ANA_TOOLCHAIN/src/hello.c" -o "$ANA_TOOLCHAIN_BUILD/bin/hello"
cp "$ANA_TOOLCHAIN/src/mod.py" "$ANA_TOOLCHAIN_BUILD/pylib/mod.py"
python3 -m venv --without-pip "$ANA_TOOLCHAIN_BUILD/.venv"
echo "built-$$-\${ANA_DEMO_ENV:-bare}" > "$ANA_TOOLCHAIN_BUILD/stamp.txt"`),
  });
  return { harness, tools };
}

describe("a harness's setup script", () => {
  it("builds C and a Python venv into a read-only cache that a solve uses, leaves the digest, and builds again once damaged", async () => {
    using place = workplace();
    const dirs = solveDirs(`setup-e2e-${String(process.pid)}`);
    using _ = { [Symbol.dispose]: () => rmSync(dirs.root, { recursive: true, force: true }) };
    const { harness, tools } = nativeHarness(place.work);
    expect(setupFault(tools)).toBeNull();
    for (const at of [LINUX, placeOf("darwin-arm64")]) expect(foreignTreeFiles(tools, at)).toEqual([]);

    const { digest } = await openHarness(harness);
    const first = await place.build(tools);
    const firstDir = first.buildDir ?? "";
    expect(solverToolsIdentity(digest, { outputDigest: null })).toBe(digest);
    expect(solverToolsIdentity(digest, first)).toMatch(new RegExp(`^${digest}\\+build:[0-9a-f]{16}$`, "u"));
    expect((await openHarness(harness)).digest).toBe(digest);

    const caps = harnessCapabilities(harness, { toolTree: tools, tools: [], presets: ["bash"] }, firstDir);
    expect(caps.hasBuild).toBe(true);
    for (const programs of [installedPrograms(tools, firstDir), caps.programs])
      expect(["hello", "run-hello"].filter((name) => !programs.includes(name))).toEqual([]);

    const stampOf = (dir: string | null) => readFileSync(join(dir ?? "", "stamp.txt"), "utf8");
    const stamp = stampOf(firstDir);
    expect(stamp).toEndWith("-bare\n");
    expect(await place.build(tools)).toEqual(first);
    expect(stampOf(firstDir)).toBe(stamp);

    rmSync(join(firstDir, "pylib", "mod.py"));
    const { buildDir } = await place.build(tools);
    expect(buildDir).not.toBe(firstDir);
    const built = buildDir ?? "";
    expect(existsSync(join(built, "pylib", "mod.py"))).toBe(true);

    const policy = { repoRoot: REPO_ROOT, network: false, readAllowRoots: [tools] };
    const base = await sandboxBase(dirs, policy, "setup solve test");
    const sandbox = { base, dirs, toolTree: tools, toolBuild: built, limits: LIMITS };
    const ran = async (command: string) => {
      let out = "";
      const { exitCode } = await runSandboxed(sandbox, command, {
        onData: (chunk) => {
          out += chunk.toString("utf8");
        },
      });
      return { exitCode, out };
    };
    const both = "hello-from-c|hello-from-venv|loaded\n";
    expect(await ran("hello --help && run-hello")).toEqual({ exitCode: 0, out: `hello-usage\n${both}` });
    expect((await ran('touch "$ANA_TOOLCHAIN_BUILD/pwned" 2>/dev/null')).exitCode).not.toBe(0);

    const env = sandboxedEnv(sandbox);
    try {
      const read = await env.readTextLines("$ANA_TOOLCHAIN_BUILD/stamp.txt", undefined, BACKGROUND_CONTEXT);
      expect(read).toMatchObject({ ok: true, value: [stampOf(built).trim()] });
      const wrote = await env.writeFile("$ANA_TOOLCHAIN_BUILD/pwned", "no", BACKGROUND_CONTEXT);
      expect(wrote.ok).toBe(false);
    } finally {
      await env.cleanup(BACKGROUND_CONTEXT);
    }
    expect(existsSync(join(built, "pwned"))).toBe(false);

    rmSync(join(tools, "src"), { recursive: true, force: true });
    expect(await ran("run-hello")).toEqual({ exitCode: 0, out: both });
  }, 60_000);

  it("has bash read a script that bash runs, and refuses a compiled one", () => {
    using place = workplace();
    const setup = (content: string | Buffer) => {
      lay(place.work, { setup: [content, 0o755] });
      return { fault: setupFault(place.work), foreign: foreignTreeFiles(place.work).map(({ why }) => why) };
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

  it("runs once for builds that start together, and lets one that is stopped leave alone", async () => {
    using place = workplace();
    const shared = place.tree("shared", 'sleep 0.25; echo ok > "$ANA_TOOLCHAIN_BUILD/done.txt"');
    const results = await Promise.all([1, 2, 3].map(async () => await place.build(shared)));
    expect(new Set(results.map((each) => JSON.stringify(each))).size).toBe(1);
    const builds = readdirSync(dirname(results[0]?.buildDir ?? ""));
    expect(builds.filter((name) => name.startsWith("b-"))).toHaveLength(1);

    const slow = place.tree("slow", 'sleep 0.5; echo ok > "$ANA_TOOLCHAIN_BUILD/done.txt"');
    const first = place.build(slow);
    const stop = new AbortController();
    const waiter = place.build(slow, { signal: stop.signal });
    setTimeout(() => stop.abort(), 30);
    await expect(waiter).rejects.toThrow("aborted");
    expect((await first).buildDir).not.toBeNull();
  }, 30_000);

  it("is a regular executable file beside portable files, and none at all builds nothing", async () => {
    using place = workplace();
    const { work } = place;
    lay(work, {
      "none": null,
      "plain/setup": "#!/usr/bin/env bash\necho hi\n",
      "linked/real.sh": bash("echo hi"),
    });
    expect(await place.build(join(work, "none"))).toEqual({ buildDir: null, outputDigest: null });
    const plain = join(work, "plain");
    expect(setupFault(plain)).toContain("must be executable");
    expect(foreignTreeFiles(plain, LINUX)[0]?.why).toContain("executable");
    await expect(place.build(plain)).rejects.toThrow("must be executable");
    const linked = join(work, "linked");
    symlinkSync("real.sh", join(linked, "setup"));
    expect(setupFault(linked)).toContain("regular executable file");
    expect(foreignTreeFiles(linked)).toEqual([{ path: "setup", why: "setup must be a regular file" }]);
    for (const [name, bytes, foreign] of [
      ["native", ELF, ["native"]],
      ["Helper.class", JAVA_CLASS, []],
    ] as const) {
      const tree = place.tree(`with-${name}`, "true", { [name]: bytes });
      expect(setupFault(tree) === null).toBe(foreign.length === 0);
      expect(foreignTreeFiles(tree, LINUX).map(({ path }) => path)).toEqual([...foreign]);
    }
  });

  it("may use the network, and may not leave its cache, change its source or read another tree", async () => {
    using place = workplace();
    lay(place.work, { "secret/token.txt": "top-secret" });
    const secret = join(place.work, "secret");
    for (const [name, setup, fault] of [
      ["escape", 'ln -s /etc/hosts "$ANA_TOOLCHAIN_BUILD/leak"', "escaping build cache"],
      ["mutate", 'touch "$ANA_TOOLCHAIN/pwned"', "toolchain setup failed"],
      ["steal", `cat "${secret}/token.txt" > "$ANA_TOOLCHAIN_BUILD/out.txt"`, "toolchain setup failed"],
    ] as const) {
      const tree = place.tree(name, setup);
      await expect(place.build(tree, { otherTrees: [secret] })).rejects.toThrow(fault);
      expect(existsSync(join(tree, "pwned"))).toBe(false);
    }
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("open") });
    const ask = `exec 3<>/dev/tcp/127.0.0.1/${String(server.port)}\necho asked > "$ANA_TOOLCHAIN_BUILD/net"`;
    const { buildDir } = await place.build(place.tree("ask", ask));
    await server.stop(true);
    expect(readFileSync(join(buildDir ?? "", "net"), "utf8")).toBe("asked\n");
  }, 30_000);

  it("builds beside a changed output or a broken link, and never over the build a solve may hold", async () => {
    using place = workplace();
    const tree = place.tree(
      "repaired",
      `mkdir -p "$ANA_TOOLCHAIN_BUILD/bin"
echo "gen-$$" > "$ANA_TOOLCHAIN_BUILD/gen.txt"
ln -s /bin/sh "$ANA_TOOLCHAIN_BUILD/bin/sh-link"`,
    );
    const first = (await place.build(tree)).buildDir ?? "";
    writeFileSync(join(first, "gen.txt"), "corrupted\n");
    const second = (await place.build(tree)).buildDir ?? "";
    expect(second).not.toBe(first);
    expect(readFileSync(join(first, "gen.txt"), "utf8")).toBe("corrupted\n");

    const link = join(second, "bin", "sh-link");
    rmSync(link);
    symlinkSync("/nonexistent-runtime-interpreter-for-test", link);
    const marker = join(second, "..", ".ana-setup.json");
    const kept = asRecord(JSON.parse(readFileSync(marker, "utf8")));
    const outputDigest = hashJsonValue(sourceTreeContent(second));
    writeFileSync(marker, `${JSON.stringify({ ...kept, outputDigest }, null, 2)}\n`);
    expect((await place.build(tree)).buildDir).not.toBe(second);
  }, 30_000);

  it("gives the network probe no program of its own", async () => {
    using place = workplace();
    const dirs = solveDirs(`setup-probe-${String(process.pid)}`);
    using _ = { [Symbol.dispose]: () => rmSync(dirs.root, { recursive: true, force: true }) };
    lay(place.work, { "bin/python3": bash("echo '__ANA_UV__'\necho '__ANA_NET_OK__'") });
    const base = await sandboxBase(dirs, { repoRoot: REPO_ROOT, network: false }, "probe-test");
    const sandbox = { base, dirs, toolTree: null, toolBuild: place.work, limits: LIMITS };
    const reach = await networkReach(sandbox, { comparison: `probe-cmp-${String(process.pid)}` });
    expect(reach).toBe("unreached");
    let asked = 0;
    const probe = async () => {
      asked += 1;
      return "unreached" as const;
    };
    const [apart, now] = [{ ...sandbox, base: { ...base, policyHash: "asked again" } }, Date.now()];
    for (const [since, probes] of [
      [0, 1],
      [UNREACHED_MS - 1, 1],
      [UNREACHED_MS, 2],
    ] as const) {
      await networkReach(apart, { now: now + since, probe });
      expect(asked).toBe(probes);
    }
  }, 60_000);
});

describe("a Builder's freeze", () => {
  it("names a build in the solver's tools, shares it with the programs alone, and refuses a tree that does not build", async () => {
    using place = workplace();
    await withEnv(place.cache, async () => {
      const home = join(place.work, "home");
      const { harness, tools } = nativeHarness(home);
      const named = [{ name: "run-hello", description: "Greets.", parameters: {} }];
      lay(join(harness, "agent"), {
        "BUILT_AGENTS.md": "# Guide\nUse hello.\n",
        "tools-spec.json": JSON.stringify({ presets: ["bash"], tools: named }),
      });
      const seat = { request: { states: join(place.work, "states"), repoRoot: REPO_ROOT }, home, tree: null };
      const frozen = await snapshot(seat);
      const toolsOf = async (dir: string, digest: string) => {
        const { solverTools, toolBuild } = await resolveSolverTools({ dir, digest }, { repoRoot: REPO_ROOT });
        const [of, build] = solverTools.split("+build:");
        expect(of).toBe(digest);
        expect(toolBuild?.dir).toBeTruthy();
        return build;
      };
      const build = await toolsOf(frozen.dir, frozen.harness.digest);
      expect(build).toBeTruthy();
      const alone = join(place.work, "programs-of");
      writeProgramsControl(alone, frozen.dir, frozen.harness.digest);
      const control = await openHarness(alone);
      expect(control.tools.map(({ name }) => name)).toEqual(["run-hello"]);
      expect(control.digest).not.toBe(frozen.harness.digest);
      expect(await toolsOf(alone, control.digest)).toBe(build);

      lay(tools, { "stray-elf": ELF });
      await expect(snapshot(seat)).rejects.toThrow("compiled binaries");
      rmSync(join(tools, "stray-elf"));
      lay(tools, { "setup": bash("exit 17") });
      await expect(snapshot(seat)).rejects.toThrow("toolchain setup failed");
      lay(tools, { "setup": bash("sleep 30") });
      await expect(snapshot(seat, AbortSignal.timeout(250))).rejects.toThrow();
    });
  }, 60_000);
});

describe("a harness exported to a benchmark", () => {
  it("is provisioned and dry-run with its build, and its rollouts and lock refuse another", async () => {
    using place = workplace();
    const { work } = place;
    const tree = join(work, "exported");
    const { harness } = nativeHarness(tree);
    const { digest } = await openHarness(harness);
    const exported = { mode: "pi", harness: digest, exportDigest: harnessExportDigest(harness) };
    lay(work, {
      "exported/export.json": JSON.stringify({ ...exported, toolchain: "harness/.toolchain" }),
      "instruction.txt": "Run hello and run-hello.\n",
      "logs": null,
      "cwd": null,
      "jb/dataset/main/example/task1/task_folder": null,
      "store/judged/arm-a": null,
      "not-a-dir": "x",
    });
    const env = { ...Bun.env, ...place.cache };
    const dryResult = await withEnv(place.cache, async () => {
      const verified = await provisionTree({ tree, place: placeOf(`${process.platform}-${process.arch}`) });
      for (const fact of ["verified", "python3"]) expect(verified).toContain(fact);
      const flags =
        "--solver claude/claude-opus-5-5 --effort medium --wall-minutes 5 --prompts 1 --sandbox --dry-run";
      const ran = Bun.spawnSync(
        [
          process.execPath,
          join(REPO_ROOT, "studies", "shared", "pi-solve.ts"),
          "--harness",
          harness,
          "--instruction",
          join(work, "instruction.txt"),
          "--logs",
          join(work, "logs"),
          ...flags.split(" "),
        ],
        { cwd: join(work, "cwd"), env, stdout: "pipe", stderr: "pipe" },
      );
      expect([ran.exitCode, ran.exitCode === 0 ? "" : ran.stderr.toString()]).toEqual([0, ""]);
      return asRecord(JSON.parse(readFileSync(join(work, "logs", "pi-result.json"), "utf8")));
    });
    expect(dryResult?.ending).toBe("dry-run");
    expect(dryResult?.toolBuild).toBeTruthy();
    expect(dryResult?.found).toContain("/bin/hello");
    expect(dryResult?.found).not.toContain("missing:");
    const buildDigest = asString(dryResult?.buildDigest) ?? "";
    expect(buildDigest).not.toBe("");

    const config = { model: "claude-opus-5-5", effort: "medium", timeoutS: 300, budgetUsd: "5", env };
    const solver = { solver: "claude/claude-opus-5-5", effort: "medium", externalWebSearch: false };
    expect(piDry(config, tree, solver, [], buildDigest)).toContain("pi-solve:");
    expect(() => piDry(config, tree, solver, [], "0".repeat(64))).toThrow("build-drift");

    const lock = {
      arm: "arm-a",
      harness: digest,
      mode: "pi" as const,
      runtime: "rt-1",
      judgeEffort: "medium",
      buildDigest,
    };
    const store = join(work, "store");
    writeConditionLock(store, "arm-a", lock);
    const other = { ...lock, buildDigest: "f".repeat(64) };
    expect(() => writeConditionLock(store, "arm-a", other)).toThrow("buildDigest");

    const broken = { ...config, env: { ...env, ANA_TOOLCHAIN_CACHE: join(work, "not-a-dir") } };
    for (const [label, under, pinned] of [
      ["drift", config, "0".repeat(64)],
      ["unavailable", broken, buildDigest],
    ] as const) {
      const agent = piAgent(under, undefined, [], pinned);
      const dry = {
        ...agent,
        argv: (a: Parameters<typeof agent.argv>[0]) => [...agent.argv(a), "--dry-run"],
      };
      const at = { jb: join(work, "jb"), store, task: "example/task1", label };
      await expect(rollout(at, tree, under, dry)).rejects.toThrow("build drift");
      const said = parseRolloutLog(store, "example/task1", label);
      expect(said).toMatchObject({ costValid: true, attempts: 1, ran: false, lastResult: "build_drift" });
      expect(isTerminalSolverOutcome(said.lastResult)).toBe(false);
    }
  }, 60_000);
});

describe("one build for each harness of a comparison", () => {
  const under = (build: string) => ({ ...condition("t1", "h1"), solverTools: `h1+build:${build}` });
  const solve = (id: string, build: string, ending: { outcome: string; kind?: string }) => {
    const at = "2026-01-01T00:00:00Z";
    const recorded = { id: hashJsonValue(under(build)), condition: requireJsonValue(under(build)) };
    return [
      logged(at, "condition.recorded", recorded),
      logged(at, "solve.started", { solve: id, condition: recorded.id, comparison: "g-1" }),
      logged(at, "solve.finished", { solve: id, harness: "h1", ending }),
    ];
  };
  const refused = solve("s2", "bbbb", { outcome: "fail", kind: "rejected" });
  const events = [...solve("s1", "aaaa", { outcome: "pass" }), ...refused];

  it("keeps the solves of the first build, and stops a later one of the same comparison", () => {
    const solves = [
      ["s1", "h1", "aaaa"],
      ["s2", "h1", "bbbb"],
      ["s3", "h1", "aaaa"],
      ["s4", "h2", "cccc"],
    ].map(([id = "", harness = "", build = ""]) => ({
      id,
      under: { harness, solverTools: `${harness}+build:${build}` },
    }));
    expect(pinComparisonBuilds(solves).map(({ id }) => id)).toEqual(["s1", "s3", "s4"]);

    const pin = comparisonToolsPinner(() => []);
    pin("g-1", "h1", "h1+build:aaaa");
    pin("g-1", "h1", "h1+build:aaaa");
    expect(() => pin("g-1", "h1", "h1+build:bbbb")).toThrow("build identity changed");

    const resumed = comparisonToolsPinner(() => events);
    expect(() => resumed("g-1", "h1", "h1+build:bbbb")).toThrow("changed from h1+build:aaaa");
    resumed("g-2", "h1", "h1+build:bbbb");
    const silent = [...solve("s1", "aaaa", { outcome: "non-result" }), ...refused];
    comparisonToolsPinner(() => silent)("g-1", "h1", "h1+build:bbbb");
  });

  it("asks for a ruling on a rejection of the kept build alone, in this setting and on these harnesses", () => {
    const spec = {
      id: "g-1",
      old: "h1",
      fresh: "h2",
      starter: "h1",
      setting: settingId(under("aaaa")),
      solves: 1,
      level: 0.02,
      tasks: ["t1"],
      objective: undefined,
    };
    expect(rejections(events, spec, new Map())).toEqual([]);
    for (const [over, count] of [
      [{}, 1],
      [{ setting: "other" }, 0],
      [{ old: "h3", starter: "h3" }, 0],
    ] as const)
      expect(rejections(refused, { ...spec, ...over }, new Map())).toHaveLength(count);
  });
});
