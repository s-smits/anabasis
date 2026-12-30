import { afterAll, describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { HERE, ownPython, placeHarness, sourceNamed, stripHostOnly } from "../studies/shared/bundle.ts";
import { foreignTreeFiles, placeOf } from "../src/harness/setup.ts";
import { foreignPrograms } from "../studies/shared/foreign-python.ts";
import { keyless, RESULT_FILE, TRACE_FILE } from "../studies/shared/pi-solve.ts";
import {
  envOf,
  inGroup,
  parseRolloutLog,
  REFUSED,
  rollout,
  type RolloutAgent,
  type RunnerConfig,
  SCRUB,
  SignalAbortError,
} from "../studies/harness2/runner.ts";
import { exercise, piAgent, provisionTree } from "../studies/harness2/score.ts";
import { append } from "../src/kernel/log.ts";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "../src/meta/json-runtime.ts";
import { asString, type JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { basename, join } from "../src/meta/path.ts";
import { BUILT_COMMAND_SCRATCH_ROOT } from "../src/sandbox/policy.ts";
import { decodeOutput, runSync } from "../src/meta/subprocess.ts";
import { openHarness } from "../src/harness/programs.ts";
import { EXAMPLE, writeStarter } from "../src/harness/starter.ts";
import { TOOL_TREE_DIR } from "../src/meta/bundle-layout.ts";
import { carriedTreeDigest } from "../src/meta/digest.ts";
import { shellQuote, toolTreeSearchDirs } from "../src/sandbox/isolation.ts";
import { writeHarness } from "./helpers/write-harness.ts";
import { lay } from "./helpers/lay.ts";

const HOST_ONLY = "## Validity and score";

const MARKED = { spec: { presets: ["bash"], tools: [] }, programs: { mark: "#!/bin/sh\necho marked\n" } };
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-study-harness2-test-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function campaign(
  name: string,
  events: (log: string, starter: string, child: string) => void,
  child: Parameters<typeof writeHarness>[1] = EXAMPLE,
) {
  const dir = join(root, name);
  const states = join(dir, "states");
  mkdirSync(states, { recursive: true });
  const keep = async (write: (into: string) => void) => {
    const scratch = join(root, "scratch");
    write(scratch);
    const { digest } = await openHarness(scratch);
    renameSync(scratch, join(states, digest));
    return digest;
  };
  const starter = await keep(writeStarter);
  const kept = await keep((into) => writeHarness(into, child));
  const log = join(dir, "log.jsonl");
  append(log, "build.started", { session: "b-1", parent: starter });
  append(log, "build.finished", { session: "b-1", ended: "finished", harness: kept, changed: true });
  events(log, starter, kept);
  return { log, states, starter, child: kept };
}

const ended = await campaign("ended", (log, starter, child) => {
  append(log, "harness.promoted", { harness: child, from: starter, rests: ["g-1"] });
  append(log, "campaign.ended", { ending: "budget", why: "spent", reference: child });
});

describe("an arm's harness, taken from a campaign", () => {
  it("copies the reference the log names at its ending, opening as that digest, with how the campaign ended", async () => {
    const into = join(root, "arm-ended");
    const origin = await placeHarness(into, { campaign: ended.log });
    expect((await openHarness(into)).digest).toBe(ended.child);
    expect(origin).toStrictEqual({ campaign: "ended", ending: "budget", confirmed: false });
  });

  it("refuses the reference of a campaign that has not ended, and takes a harness named by digest", async () => {
    const live = await campaign("live", () => undefined);
    await expect(placeHarness(join(root, "arm-live"), { campaign: live.log })).rejects.toThrow(
      /has not ended/u,
    );
    const into = join(root, "arm-live-named");
    const origin = await placeHarness(into, { campaign: live.log, harness: live.child });
    expect((await openHarness(into)).digest).toBe(live.child);
    expect(origin.ending).toBeNull();
  });

  it("writes the starter where no promotion moved the reference, supports read-only programs-of staging, and writes nothing under the campaign", async () => {
    const flat = await campaign("flat", (log) => {
      append(log, "campaign.ended", { ending: "stop", why: "patience" });
    });
    const before = readdirSync(flat.states).toSorted();
    const into = join(root, "arm-flat");
    const origin = await placeHarness(into, { campaign: flat.log });
    expect((await openHarness(into)).digest).toBe(flat.starter);
    expect(origin.campaign).toBe("flat");
    await expect(
      placeHarness(join(root, "arm-flat-programs"), {
        campaign: flat.log,
        harness: `programs-of:${flat.starter}`,
      }),
    ).rejects.toThrow(/installed no program/u);
    expect(readdirSync(flat.states).toSorted()).toStrictEqual(before);

    const withPrograms = await campaign(
      "with-programs",
      (log, starter, child) => {
        append(log, "harness.promoted", { harness: child, from: starter, rests: ["g-1"] });
        append(log, "campaign.ended", { ending: "budget", why: "spent", reference: child });
      },
      { ...MARKED, spec: { presets: ["bash"], tools: [] }, guide: "# Custom domain guide\n" },
    );
    const statesBefore = readdirSync(withPrograms.states).toSorted();
    const staged = join(root, "arm-programs-of");
    const ablated = await placeHarness(staged, {
      campaign: withPrograms.log,
      harness: `programs-of:${withPrograms.child}`,
    });
    expect(ablated).toStrictEqual({
      campaign: "with-programs",
      ending: "budget",
      confirmed: null,
      programsOf: withPrograms.child,
    });
    expect(await openHarness(staged)).toMatchObject({
      presets: ["read", "bash", "edit", "write"],
      guide: null,
    });
    expect((await openHarness(staged)).digest).not.toBe(withPrograms.child);
    expect((await openHarness(staged)).digest).not.toBe(withPrograms.starter);
    expect(readFileSync(join(staged, ".toolchain", "bin", "mark"), "utf8")).toContain("echo marked");
    expect(existsSync(join(staged, "agent", "BUILT_AGENTS.md"))).toBe(false);
    expect(readdirSync(withPrograms.states).toSorted()).toStrictEqual(statesBefore);

    const unbuiltDir = join(root, "unbuilt");
    const unbuiltStates = join(unbuiltDir, "states");
    mkdirSync(unbuiltStates, { recursive: true });
    const unbuiltLog = join(unbuiltDir, "log.jsonl");
    append(unbuiltLog, "campaign.ended", { ending: "exam", why: "unaccepted" });
    await expect(
      placeHarness(join(root, "arm-unbuilt-latest"), { campaign: unbuiltLog, harness: "programs-of:latest" }),
    ).rejects.toThrow(/installed no program/u);
    expect(readdirSync(unbuiltStates)).toStrictEqual([]);
  });

  it("refuses a kept state that no longer opens as the digest it is kept under", async () => {
    const misnamed = "0".repeat(64);
    cpSync(join(ended.states, ended.child), join(ended.states, misnamed), { recursive: true });
    await expect(
      placeHarness(join(root, "arm-misnamed"), { campaign: ended.log, harness: misnamed }),
    ).rejects.toThrow(/no longer opens/u);
    await expect(
      placeHarness(join(root, "arm-misnamed-programs"), {
        campaign: ended.log,
        harness: `programs-of:${misnamed}`,
      }),
    ).rejects.toThrow(/no longer opens/u);

    const tampered = await campaign(
      "tampered-programs",
      (log, starter, child) => {
        append(log, "harness.promoted", { harness: child, from: starter, rests: ["g-1"] });
        append(log, "campaign.ended", { ending: "budget", why: "spent", reference: child });
      },
      { ...MARKED, guide: "# Tampered guide\n" },
    );
    writeFileSync(
      join(tampered.states, tampered.child, ".toolchain", "bin", "mark"),
      "#!/bin/sh\necho bad\n",
    );
    const statesBefore = readdirSync(tampered.states).toSorted();
    const dest = join(root, "arm-tampered-programs");
    await expect(
      placeHarness(dest, { campaign: tampered.log, harness: `programs-of:${tampered.child}` }),
    ).rejects.toThrow(/no longer opens/u);
    expect(existsSync(dest)).toBe(false);
    expect(readdirSync(tampered.states).toSorted()).toStrictEqual(statesBefore);
  });

  it("reads an arm's source from its two options, and refuses a kept harness of the starter", () => {
    expect(sourceNamed("starter", undefined)).toBe("starter");
    expect(sourceNamed("a-run", undefined)).toEqual({ campaign: "a-run" });
    expect(sourceNamed("a-run", "B")).toEqual({ campaign: "a-run", harness: "B" });
    expect(() => sourceNamed("starter", "B")).toThrow();
  });
});

describe("the standalone solver", () => {
  it("loads as one compiled file, where no file of the tree is beside it", () => {
    const solver = join(root, "pi-solve-here");
    const source = join(import.meta.dir, "..", "studies", "shared", "pi-solve.ts");
    runSync([capturedExecPath, "build", "--compile", source, "--outfile", solver]);
    expect(decodeOutput(runSync([solver], { cwd: root }).stderr)).toContain("pi-solve needs --harness");
  }, 120_000);
});

describe("a harness's programs, checked against the container", () => {
  const head = (...bytes: number[]) => Buffer.from(bytes);
  const elf = (machine: number) => {
    const bytes = Buffer.alloc(20);
    bytes.writeUInt32BE(0x7f_45_4c_46, 0);
    bytes.writeUInt16LE(machine, 18);
    return bytes;
  };
  const foreignHead = (bytes: Buffer, place?: Parameters<typeof foreignTreeFiles>[1]): string | null => {
    const dir = mkdtempSync(join(root, "head-"));
    try {
      writeFileSync(join(dir, "probe"), bytes);
      return foreignTreeFiles(dir, place)[0]?.why ?? null;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("names a Mach-O binary, an ELF for another processor and a host interpreter, and passes what the container runs", () => {
    expect(foreignHead(head(0xcf, 0xfa, 0xed, 0xfe))).toBe("a Mach-O binary");
    expect(foreignHead(elf(183))).toBe("an ELF binary for machine 183");
    expect(foreignHead(Buffer.from("#!/Users/me/venv/bin/python3\n"))).toContain("host path");
    expect(foreignHead(elf(62))).toBeNull();
    expect(foreignHead(Buffer.from("#!/usr/bin/env python3\n"))).toBeNull();
    expect(foreignHead(Buffer.from("#!/bin/sh\n"))).toBeNull();
    expect(foreignHead(Buffer.from("plain text"))).toBeNull();
  });

  it("reads a program against the machine a rollout runs on, whose own paths are no fault", () => {
    const linux = { name: "a Linux machine", mac: false, machine: 62, roots: null };
    const mac = { name: "a Mac", mac: true, machine: 183, roots: null };
    expect(foreignHead(head(0xcf, 0xfa, 0xed, 0xfe), linux)).toBe("a Mach-O binary");
    expect(foreignHead(elf(183), linux)).toBe("an ELF binary for machine 183");
    expect(foreignHead(elf(62), linux)).toBeNull();
    expect(foreignHead(Buffer.from("#!/Users/me/venv/bin/python3\n"), linux)).toBeNull();
    expect(foreignHead(head(0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01), mac)).toBeNull();
    expect(foreignHead(head(0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01), mac)).toBe(
      "a Mach-O binary for another architecture",
    );
    const universal = (magic: number, stride: number, cpus: readonly number[]) => {
      const bytes = Buffer.alloc(8 + cpus.length * stride);
      bytes.writeUInt32BE(magic, 0);
      bytes.writeUInt32BE(cpus.length, 4);
      for (const [at, cpu] of cpus.entries()) bytes.writeUInt32BE(cpu, 8 + at * stride);
      return bytes;
    };
    const [intel, arm, old] = [0x01_00_00_07, 0x01_00_00_0c, 7];
    for (const [magic, stride] of [
      [0xca_fe_ba_be, 20],
      [0xca_fe_ba_bf, 32],
    ] as const) {
      const most = Array.from({ length: 31 }, () => old);
      for (const [cpus, why] of [
        [[intel, arm], null],
        [[old, intel], "a Mach-O binary for another architecture"],
        [[...most, arm], null],
        [[...most, old, arm], null],
        [[], null],
      ] as const)
        expect([cpus, foreignHead(universal(magic, stride, cpus), mac)]).toEqual([cpus, why]);
      expect(foreignHead(universal(magic, stride, [...most, old]), linux)).toBe("a Mach-O binary");
      expect(foreignHead(universal(magic, stride, [...most, old, old]), linux)).toBeNull();
    }
    for (const magic of [0xfe_ed_fa_ce, 0xfe_ed_fa_cf, 0xce_fa_ed_fe])
      expect(foreignHead(universal(magic, 4, []), mac)).toBe("a Mach-O binary for another architecture");
    expect(foreignHead(elf(183), mac)).toBe("an ELF binary for machine 183");
    expect(foreignHead(readFileSync(capturedExecPath).subarray(0, 128), HERE)).toBeNull();
  });

  it("refuses a tool tree holding foreign programs by path, and passes one the container runs", async () => {
    const tree = join(root, "programs");
    lay(tree, { "venv/bin": null, "fine": "#!/bin/sh\necho ok\n" });
    writeFileSync(join(tree, "linux"), elf(62));
    symlinkSync("fine", join(tree, "venv", "bin", "sh"));
    symlinkSync("bin", join(tree, "venv", "lib64"));
    await foreignPrograms(tree);
    const macTree = join(root, "universal-tree");
    mkdirSync(macTree, { recursive: true });
    const fat = Buffer.alloc(8 + 8 * 20);
    fat.writeUInt32BE(0xca_fe_ba_be, 0);
    fat.writeUInt32BE(8, 4);
    fat.writeUInt32BE(0x01_00_00_0c, 8 + 7 * 20);
    writeFileSync(join(macTree, "universal"), fat);
    await foreignPrograms(macTree, placeOf("darwin-arm64"));
    await expect(foreignPrograms(macTree)).rejects.toThrow(/universal \(a Mach-O binary\)/u);
    writeFileSync(join(tree, "venv", "bin", "tool"), "#!/private/tmp/venv/bin/python\n");
    writeFileSync(join(tree, "mac"), head(0xcf, 0xfa, 0xed, 0xfe));
    await expect(foreignPrograms(tree)).rejects.toThrow(/mac \(a Mach-O binary\), venv\/bin\/tool/u);
    const links = join(root, "links");
    mkdirSync(join(links, "bin"), { recursive: true });
    symlinkSync("/opt/somewhere/python3.14", join(links, "bin", "python3.14"));
    symlinkSync("../../outside", join(links, "bin", "up"));
    symlinkSync("..", join(links, "parent"));
    await expect(foreignPrograms(links, HERE)).rejects.toThrow(
      /bin\/python3\.14 \(a link to \/opt\/somewhere\/python3\.14, outside the tree\), bin\/up \(a link to \.\.\/\.\.\/outside, outside the tree\), parent \(a link to \.\., outside the tree\)/u,
    );
  });
});

describe("a harness tree staged for a benchmark rollout", () => {
  it("refuses a pi tree whose own python3 cannot start here, and counts what one that starts imports with prepended PATH", async () => {
    const tree = (name: string, launcher: string, fine = "X = 1\n") => {
      const dir = join(root, name);
      const site = join(dir, "harness", ".toolchain", "lib", "python3.99", "site-packages");
      mkdirSync(join(dir, "harness", ".toolchain", "bin"), { recursive: true });
      mkdirSync(join(site, "fine-1.0.dist-info"), { recursive: true });
      writeFileSync(join(dir, "harness", ".toolchain", "bin", "python3"), launcher, { mode: 0o755 });
      lay(site, {
        "fine.py": fine,
        "broken.py": "import a_module_no_machine_has\n",
        "fine-1.0.dist-info/RECORD": "fine.py,,\nbroken.py,,\n",
      });
      return dir;
    };
    const env = { PATH: runtimeProcess.env.PATH ?? "" };
    const hostPython = Bun.which("python3") ?? "/usr/bin/python3";
    const named = tree("own-python-named", '#!/bin/sh\nexec /nowhere/bin/python3.14 "$@"\n');
    await expect(ownPython(named, env)).rejects.toThrow(
      /bin\/python3 cannot start here \(exit 12[67]: .*\/nowhere\/bin\/python3\.14/u,
    );
    const site = '$(dirname "$0")/../lib/python3.99/site-packages';
    const taken = tree(
      "own-python-taken",
      `#!/bin/sh\nPYTHONPATH="${site}" exec "${hostPython}" "$@"\n`,
      'import os\nassert os.environ["PATH"].split(":")[0].endswith("harness/.toolchain/bin")\n',
    );
    expect(await ownPython(taken, env)).toMatch(
      /^its python3 is 3\.\d+\.\d+ and imports 1 of 2 of its modules, not broken$/u,
    );
    writeFileSync(
      join(taken, "harness", ".toolchain", "lib", "python3.99", "site-packages", "broken.py"),
      "import os\nos._exit(3)\n",
    );
    expect(await ownPython(taken, env)).toBe(
      "its python3 starts, and the count of its modules ended (exit 3: )",
    );
    expect(await ownPython(join(root, "no-toolchain-tree"), env)).toBeNull();
    const linked = tree("own-python-linked", "");
    rmSync(join(linked, "harness", ".toolchain", "bin", "python3"));
    symlinkSync("/nowhere/bin/python3.14", join(linked, "harness", ".toolchain", "bin", "python3"));
    await expect(ownPython(linked, env)).rejects.toThrow(/bin\/python3 cannot start here/u);
  });
});

describe("a harness solved on pi-durable in the benchmark's rollout", () => {
  const pilot: RunnerConfig = {
    model: "claude-opus-5-5",
    effort: "high",
    budgetUsd: "5",
    timeoutS: 3600,
    env: {},
  };
  const started = (name: string) => {
    const agent = piAgent(pilot);
    const traj = join(root, `pi-arm-${String(runtimeProcess.pid)}-${name}.jsonl`);
    const argv = agent.argv({ prompt: "The task.", treeDir: join(root, "tree"), workspace: root, traj });
    const flag = (flagged: string): string => argv[argv.indexOf(flagged) + 1] ?? "";
    return { agent, traj, argv, flag, logs: flag("--logs") };
  };
  const read = (name: string, result: JsonObject, calls = 0) => {
    const attempt = started(name);
    writeFileSync(join(attempt.logs, RESULT_FILE), capturedJsonStringify(result));
    for (let call = 0; call < calls; call += 1) {
      append(join(attempt.logs, TRACE_FILE), "solve.call", { tool: "bash" });
    }
    return { ...attempt, seen: attempt.agent.seen(attempt.traj) };
  };

  it("gives the solver's commands the environment without its credentials", async () => {
    const names = [
      "PATH",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN3",
      "CODEX_AUTH_TOKEN_JSON",
      "ANTHROPIC_API_KEY",
      "HOME",
    ];
    expect(Object.keys(keyless(names))).toStrictEqual(names.slice(1, 5));
    const said = async (shellEnv: Record<string, undefined>) => {
      let out = "";
      await new NodeExecutionEnv({ cwd: root, shellEnv }).exec(
        'printf "%s" "${HOME-withheld}"',
        {
          onOutput: (chunk) => {
            out += Buffer.from(chunk).toString("utf8");
          },
        },
        BACKGROUND_CONTEXT,
      );
      return out;
    };
    expect(await said({ HOME: undefined })).toBe("withheld");
    expect(await said({})).toBe(runtimeProcess.env.HOME ?? "");
  });

  it("starts the solver inside the harness on the pilot's model, dollars and hour, with no turn limit", () => {
    const { agent, traj, argv, flag, logs } = started("asked");
    expect(flag("--harness")).toBe(join(root, "tree", "harness"));
    expect(["--solver", "--effort", "--budget-usd", "--wall-minutes"].map(flag)).toStrictEqual([
      "claude/claude-opus-5-5",
      "high",
      "5",
      "58",
    ]);
    expect(argv).not.toContain("--model-turns");
    expect(argv).toContain("--sandbox");
    expect(argv).toContain("--deny-domain");
    expect(argv).toContain("huggingface.co");
    expect(argv).toContain("hf.co");
    expect(readFileSync(flag("--instruction"), "utf8")).toBe("The task.");
    expect(agent.seen(traj)).toStrictEqual({ turns: 0, subtype: "None", tools: 0, costUsd: null });
    expect(existsSync(logs)).toBe(false);
  });

  it("reads each ending as a rollout's log names it, and a session that failed as a non-result", () => {
    const done = read("done", { ending: "submitted", turns: 7, billed: 1.2, reportedCost: 1.5 }, 2);
    expect(done.seen).toStrictEqual({ turns: 7, subtype: "success", tools: 2, costUsd: 1.5 });
    expect(readFileSync(done.traj, "utf8").trim().split("\n")).toHaveLength(2);
    expect(existsSync(done.logs)).toBe(false);
    const spent = read("spent", { ending: "budget", turns: 30, billed: 5.02, reportedCost: null });
    expect(spent.seen).toMatchObject({ subtype: "error_max_budget_usd", costUsd: 5.02 });
    expect(read("threw", { ending: "crash", crash: "the session threw" }).seen.subtype).toBe(REFUSED);
    expect(read("silent", { ending: "provider" }).seen.subtype).toBe(REFUSED);
    expect(read("late", { ending: "wall-ended", turns: 40 }).seen.subtype).toBe("wall-ended");
  });

  it("clears moved tools only when each one ran cleanly and the report names none broken, and tries a tree once", async () => {
    const tree = join(root, "moved-tree");
    const bin = join(tree, "harness", ".toolchain", "bin");
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(tree, "harness", "agent"), { recursive: true });
    for (const name of ["scan", "check"]) {
      writeFileSync(join(bin, name), "#!/bin/sh\necho '{}'\n", { mode: 0o755 });
    }
    mkdirSync(join(tree, "harness", ".toolchain", "venv", "bin"), { recursive: true });
    writeFileSync(join(tree, "harness", ".toolchain", "venv", "bin", "pytest"), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
    writeFileSync(
      join(tree, "harness", "agent", "tools-spec.json"),
      capturedJsonStringify({ presets: ["bash"], tools: [] }),
    );
    const clean = "Broken by the move: none\n";
    const tried = async (
      name: string,
      calls: readonly JsonObject[],
      report: string | null,
      subtype = "success",
    ) => {
      const out = join(root, `moved-${name}`);
      mkdirSync(out, { recursive: true });
      let [starts, asked] = [0, ""];
      const agent = {
        argv: ({ prompt, workspace }: { prompt: string; workspace: string }) => {
          [starts, asked] = [starts + 1, prompt];
          if (report !== null) writeFileSync(join(workspace, "report.md"), report);
          return ["true"];
        },
        seen: (traj: string) => {
          rmSync(traj, { force: true });
          for (const data of calls) append(traj, "solve.call", data);
          return { turns: 3, subtype, tools: calls.length, costUsd: 0.4 };
        },
      };
      const run = async () => await exercise(agent, { tree, harness: name.padEnd(64, "0") }, pilot, out);
      const first = await run().then(() => "cleared", String);
      const again = await run().then(
        () => "goes on",
        () => "stops",
      );
      return { first, again, starts, asked };
    };
    const both = [
      { tool: "bash", args: { command: '"$ANA_TOOLCHAIN/bin/scan" --in data.csv' } },
      { tool: "bash", args: { command: "check --in data.csv" }, isError: false },
    ];
    const good = await tried("good", both, clean);
    expect(good).toMatchObject({ first: "cleared", again: "goes on", starts: 1 });
    expect(good.asked).toStartWith("Your tools, libraries and guide were moved here from another machine.");
    expect(good.asked).not.toContain("one JSON argument");
    for (const [name, calls, report, subtype, why] of [
      ["idle", [{ tool: "bash", args: { command: "scan" } }], clean, "success", "never ran cleanly: check"],
      [
        "help-and-ls-only",
        [
          { tool: "bash", args: { command: "scan --in a.csv" } },
          { tool: "bash", args: { command: "ls .toolchain/bin/check && check --help" } },
        ],
        clean,
        "success",
        "never ran cleanly: check",
      ],
      [
        "failed",
        [
          { tool: "bash", args: { command: "scan" } },
          { tool: "bash", args: { command: "check" }, isError: true },
        ],
        clean,
        "success",
        "cleanly: check",
      ],
      ["broken", both, "Broken by the move: scan\n", "success", "never ran cleanly: none"],
      ["crashed", both, clean, "refused", "never ran cleanly: check, scan"],
    ] as const) {
      const got = await tried(name, calls, report, subtype);
      expect(got.first).toContain(why);
      expect(got).toMatchObject({ again: "stops", starts: 2 });
    }
    const silent = await tried("silent", both, null);
    expect(silent.first).toContain("not cleared");
    expect(silent).toMatchObject({ again: "stops", starts: 2 });
    const overrideOut = join(root, "moved-override");
    mkdirSync(overrideOut, { recursive: true });
    const failAgent = {
      argv: ({ workspace }: { prompt: string; workspace: string }) => {
        writeFileSync(join(workspace, "report.md"), "Broken by the move: scan\n");
        return ["true"];
      },
      seen: (traj: string) => {
        rmSync(traj, { force: true });
        for (const data of both) append(traj, "solve.call", data);
        return { turns: 2, subtype: "success", tools: 2, costUsd: 0.2 };
      },
    };
    const hOverride = "override".padEnd(64, "0");
    await expect(exercise(failAgent, { tree, harness: hOverride }, pilot, overrideOut)).rejects.toThrow(
      /not cleared/u,
    );
    await expect(
      exercise(failAgent, { tree, harness: hOverride }, pilot, overrideOut, {
        acceptTransfer: "scan verified manually on target",
      }),
    ).resolves.toBeUndefined();
    const libTree = join(root, "moved-lib-tree");
    cpSync(tree, libTree, { recursive: true });
    mkdirSync(join(libTree, "harness", ".toolchain", "lib"), { recursive: true });
    mkdirSync(join(libTree, "harness", ".toolchain", "scripts"), { recursive: true });
    writeFileSync(join(libTree, "harness", ".toolchain", "lib", "stats_mod.py"), "def run(): return 1\n");
    writeFileSync(join(libTree, "harness", ".toolchain", "scripts", "v1+2.py"), "print('helper')\n");
    const libOut = join(root, "moved-lib-out");
    mkdirSync(libOut, { recursive: true });
    const libAgent = (tested: boolean, subtype = "success") => ({
      argv: ({ workspace }: { prompt: string; workspace: string }) => {
        writeFileSync(join(workspace, "report.md"), clean);
        return ["true"];
      },
      seen: (traj: string) => {
        rmSync(traj, { force: true });
        for (const data of [
          ...both,
          ...(tested ? [{ tool: "bash", args: { command: "python3 -c 'import stats_mod'" } }] : []),
        ])
          append(traj, "solve.call", data);
        return { turns: 2, subtype, tools: 3, costUsd: 0.2 };
      },
    });
    const hLib = "libcheck".padEnd(64, "0");
    await expect(exercise(libAgent(false), { tree: libTree, harness: hLib }, pilot, libOut)).rejects.toThrow(
      /untested libraries: stats_mod/u,
    );
    await expect(
      exercise(libAgent(true), { tree: libTree, harness: hLib }, pilot, libOut),
    ).resolves.toBeUndefined();
    const guideTree = join(root, "moved-guide-tree");
    mkdirSync(join(guideTree, "harness", "agent"), { recursive: true });
    writeFileSync(join(guideTree, "harness", "agent", "BUILT_AGENTS.md"), "# Guide\n");
    writeFileSync(
      join(guideTree, "harness", "agent", "tools-spec.json"),
      capturedJsonStringify({ presets: ["read", "bash"], tools: [] }),
    );
    await expect(
      exercise(
        libAgent(true, "wall-ended"),
        { tree: guideTree, harness: "guide".padEnd(64, "0") },
        pilot,
        libOut,
      ),
    ).rejects.toThrow(/not cleared/u);
    const staleHarness = "stale".padEnd(64, "0");
    await expect(
      exercise(libAgent(false), { tree: libTree, harness: staleHarness }, pilot, libOut),
    ).rejects.toThrow(/untested libraries/u);
    const noReportAgent = {
      argv: () => ["true"],
      seen: (traj: string) => {
        rmSync(traj, { force: true });
        for (const data of [...both, { tool: "bash", args: { command: "python3 -c 'import stats_mod'" } }])
          append(traj, "solve.call", data);
        return { turns: 2, subtype: "success", tools: 3, costUsd: 0.2 };
      },
    };
    await expect(
      exercise(noReportAgent, { tree: libTree, harness: staleHarness }, pilot, libOut),
    ).rejects.toThrow(/not cleared/u);
    const legacyTree = join(root, "legacy-stripped-tree");
    cpSync(guideTree, legacyTree, { recursive: true });
    writeFileSync(
      join(legacyTree, "export.json"),
      capturedJsonStringify({
        mode: "pi",
        harness: "legacy".padEnd(64, "0"),
        stripped: ["bin/host-only"],
        toolchain: null,
      }),
    );
    await expect(provisionTree({ tree: legacyTree, place: HERE })).rejects.toThrow(/legacy stripped export/u);

    const sigDir = mkdtempSync(join(tmpdir(), "ana-sig-"));
    let sigError: unknown = null;
    try {
      await inGroup(["sh", "-c", "sleep 30"], {
        cwd: sigDir,
        env: envOf([]),
        stdout: join(sigDir, "out.log"),
        stderr: join(sigDir, "err.log"),
        timeoutS: 30,
        onSpawned: () => {
          runtimeProcess.emit("SIGTERM", "SIGTERM");
        },
      });
    } catch (error) {
      sigError = error;
    } finally {
      rmSync(sigDir, { recursive: true, force: true });
    }
    expect(sigError instanceof SignalAbortError && sigError.exitCode).toBe(143);
  });

  it("scrubs every secret env pattern and accounts for capped vs legacy unclosed rollout attempts exhaustively", () => {
    const legacyNames = [
      "HARNESS2_JUDGE_API_KEY",
      "HARNESS2_BRIDGE_KEY",
      "HARNESS2_CODEX_API_KEY",
      "CODEX_AUTH_TOKEN_JSON",
      "HARNESS2_WB_CLAUDE_KEY",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_BEDROCK_BASE_URL",
      "CLAUDE_CODE_USE_BEDROCK",
      "OPENAI_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_GENERATIVE_AI_API_KEY",
      "OPENROUTER_API_KEY",
      "TAVILY_API_KEY",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "SLACK_BOT_TOKEN",
      "SLACK_WEBHOOK_URL",
      "JIRA_API_TOKEN",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "AWS_BEARER_TOKEN_BEDROCK",
      "CLAUDE_CODE_OAUTH_TOKEN3",
    ];
    for (const key of legacyNames) expect(SCRUB.includes(key)).toBe(true);
    for (const safe of ["PATH", "HOME", "LC_CTYPE", "LANG", "TMPDIR"])
      expect(SCRUB.includes(safe)).toBe(false);
    const cleaned = envOf(SCRUB);
    expect(cleaned.PATH).toBeDefined();

    type Step = "known" | "unknown" | "cappedKill" | "legacyKill";
    const steps: readonly Step[] = ["known", "unknown", "cappedKill", "legacyKill"];
    const store = join(root, "attempt-seq-store");
    const logDir = join(store, ".harness2-logs");
    mkdirSync(logDir, { recursive: true });
    let seqId = 0;
    const checkSeq = (seq: readonly Step[]) => {
      seqId += 1;
      const label = `seq${String(seqId)}`;
      const lines: string[] = [];
      let expUsd = 0;
      let expReserved = 0;
      let expValid = true;
      for (const [idx, step] of seq.entries()) {
        const n = String(idx + 1);
        if (step === "legacyKill") {
          lines.push(`[12:00:0${n}] run g/task1 (${label}) attempt ${n} -> /tmp/t${n}.jsonl`);
          expValid = false;
        } else {
          lines.push(`[12:00:0${n}] run g/task1 (${label}) attempt ${n} cap_usd=5 -> /tmp/t${n}.jsonl`);
          if (step === "cappedKill") {
            expReserved += 5;
          } else if (step === "known") {
            lines.push(`[12:00:1${n}] attempt ${n}: rc=0 result=success turns=2 tools=1 cost_usd=1.2500`);
            expUsd += 1.25;
          } else {
            lines.push(`[12:00:1${n}] attempt ${n}: rc=1 result=refused turns=0 tools=0 cost_usd=unknown`);
            expValid = false;
          }
        }
      }
      writeFileSync(join(logDir, `hevo_g_task1_${label}_20261227_120000.log`), `${lines.join("\n")}\n`);
      const got = parseRolloutLog(store, "g/task1", label);
      expect(got.usd).toBeCloseTo(expUsd, 6);
      expect(got.reservedUsd).toBeCloseTo(expReserved, 6);
      expect(got.costValid).toBe(expValid);
    };
    const walk = (prefix: Step[], maxLen: number) => {
      if (prefix.length > 0) checkSeq(prefix);
      if (prefix.length === maxLen) return;
      for (const s of steps) walk([...prefix, s], maxLen);
    };
    walk([], 3);
  });

  it("rolls pi agents with separate refusal vs solver-attempt budgets and refuses symlinked outputs", async () => {
    const [jb, store, task, tree] = [
      join(root, "pi-jb"),
      join(root, "pi-store"),
      "g/task1",
      join(root, "pi-no-tree"),
    ];
    mkdirSync(join(jb, "dataset", "main", task, "task_folder"), { recursive: true });
    writeFileSync(join(jb, "dataset", "main", task, "task_folder", "TASK_INSTRUCTIONS.txt"), "Solve.");
    mkdirSync(tree, { recursive: true });
    const rolled = async (
      label: string,
      script: string,
      endings: readonly string[],
      extra?: { maxRefusals?: number; maxTaskBudgetUsd?: number },
    ) => {
      let attempts = 0;
      const agent: RolloutAgent = {
        argv: () => ["/bin/sh", "-c", script],
        seen: () => {
          attempts += 1;
          return { turns: 3, subtype: endings[attempts - 1] ?? "None", tools: 2, costUsd: 0.25 };
        },
      };
      const env = { PATH: runtimeProcess.env.PATH ?? "" };
      const billed = await rollout(
        {
          jb,
          store,
          task,
          label,
          maxRefusals: extra?.maxRefusals,
          maxTaskBudgetUsd: extra?.maxTaskBudgetUsd,
        },
        tree,
        { ...pilot, timeoutS: 30, env },
        agent,
      );
      const log = readdirSync(join(store, ".harness2-logs"))
        .filter((file) => file.includes(`_${label}_`))
        .toSorted()
        .at(-1);
      return {
        attempts,
        billed,
        log: readFileSync(join(store, ".harness2-logs", log ?? ""), "utf8"),
        delivered: join(store, task, "model_output", label),
      };
    };
    const made = await rolled("made", "echo delivered > output/report.md", ["success"]);
    expect(made).toMatchObject({ attempts: 1, billed: 0.25 });
    expect(readFileSync(join(made.delivered, "report.md"), "utf8")).toBe("delivered\n");
    expect(made.log).toContain("attempt 1: rc=0 result=success turns=3 tools=2 cost_usd=0.2500");
    const recovered = await rolled("refused-then-solved", "echo ok > output/ok.md", [
      REFUSED,
      REFUSED,
      "wall-ended",
      "success",
    ]);
    expect(recovered.attempts).toBe(3);
    expect(readFileSync(join(recovered.delivered, "ok.md"), "utf8")).toBe("ok\n");
    const twoRefusalsThenTwoSolves = await rolled("two-refusals-two-solves", "true", [
      REFUSED,
      REFUSED,
      "wall-ended",
      "wall-ended",
    ]);
    expect(twoRefusalsThenTwoSolves.attempts).toBe(4);
    expect(existsSync(twoRefusalsThenTwoSolves.delivered)).toBe(false);
    expect((await rolled("spent", "true", ["error_max_budget_usd"])).attempts).toBe(1);
    const refusedAll = await rolled("refused-all", "echo bad > output/bad.md", [REFUSED, REFUSED], {
      maxRefusals: 2,
    });
    expect(refusedAll.attempts).toBe(2);
    expect(existsSync(refusedAll.delivered)).toBe(false);
    const shortBudget = await rolled("short-budget", "echo ok > output/ok.md", ["success"], {
      maxTaskBudgetUsd: 0.02,
    });
    expect(shortBudget.attempts).toBe(0);
    expect(existsSync(shortBudget.delivered)).toBe(false);
    expect(shortBudget.log).toContain("stopping before truncated attempt");
    const cutOff = await rolled("cut-off", "true", ["wall-ended"], { maxTaskBudgetUsd: 5.1 });
    expect([cutOff.attempts, parseRolloutLog(store, task, "cut-off").ran]).toEqual([1, false]);
  });

  it("counts a carried tree alike whatever mode a system gives its links", () => {
    const digests = ["000", "022"].map((umask) => {
      const dir = join(root, `links-${umask}`);
      lay(dir, { "bin/tool": "run" });
      expect(runSync(["/bin/sh", "-c", `umask ${umask}; ln -s tool '${dir}/bin/alias'`]).exitCode).toBe(0);
      return carriedTreeDigest(dir);
    });
    expect(new Set(digests).size).toBe(1);
    chmodSync(join(root, "links-000", "bin", "tool"), 0o700);
    expect(carriedTreeDigest(join(root, "links-000"))).not.toBe(digests[0]);
  });

  it("verifies provisionTree exportDigest and rejects tampered trees", async () => {
    const provOut = join(root, "prov-out");
    const scoreScript = join(import.meta.dir, "..", "studies", "harness2", "score.ts");
    const built = runSync([
      capturedExecPath,
      scoreScript,
      ..."tree --arm pi:starter --name prov-ok --out".split(" "),
      provOut,
      "--for",
      `${runtimeProcess.platform}-${runtimeProcess.arch}`,
    ]);
    expect(built.exitCode).toBe(0);
    const tree = join(provOut, "trees", "prov-ok");
    const place = placeOf(`${runtimeProcess.platform}-${runtimeProcess.arch}`);
    const links = join(tree, "links");
    mkdirSync(links);
    symlinkSync("../export.json", join(links, "manifest"));
    symlinkSync("missing", join(links, "optional"));
    expect(await provisionTree({ tree, place })).toContain("prov-ok: verified ");
    const link = join(links, "link");
    for (const target of ["../../outside", tree, "link"]) {
      symlinkSync(target, link);
      await expect(provisionTree({ tree, place })).rejects.toThrow(/escaping symlink/u);
      rmSync(link);
    }
    writeFileSync(join(tree, "harness", "agent", "BUILT_AGENTS.md"), "# tampered\n");
    await expect(provisionTree({ tree, place })).rejects.toThrow(/exportDigest mismatch/u);
  });

  it("lists a campaign harness's tools and finds its program before any rollout, and starts none without the word", async () => {
    const SCORE = new URL("../studies/harness2/score.ts", import.meta.url).pathname;
    const made = await campaign("on-pi", () => undefined, MARKED);
    const place = join(root, "pi-whole");
    const [jb, out, task] = [join(place, "jb"), join(place, "out"), "alpha/task1"];
    mkdirSync(join(jb, "dataset", "main", task, "task_folder"), { recursive: true });
    writeFileSync(join(jb, "dataset", "main", task, "task_folder", "TASK_INSTRUCTIONS.txt"), "Report.");
    writeFileSync(join(jb, "dataset", "main", task, "RUBRICS.json"), "{}");
    for (const dir of [join(jb, "eval"), join(jb, ".venv", "bin"), join(place, "tmp")]) {
      mkdirSync(dir, { recursive: true });
    }
    lay(jb, {
      "eval/judge.py": "# a stand-in that nothing here runs\n",
      ".venv/bin/python": ["#!/bin/sh\nexit 1\n", 0o755],
    });
    const score = (...args: string[]) =>
      runSync([capturedExecPath, SCORE, "score", ...args, "--out", out, "--jb", jb, "--tasks", task], {
        env: { ...runtimeProcess.env, TMPDIR: join(place, "tmp") },
        timeout: 120_000,
      });
    const solverFlags = ["--solver", "claude/claude-opus-5-5", "--effort", "high"];
    const arm = ["--arm", `pi:${made.log}`, "--harness", made.child, "--name", "pi-tooled", ...solverFlags];
    const missingSolver = score(
      "--arm",
      `pi:${made.log}`,
      "--harness",
      made.child,
      "--name",
      "pi-no-solver",
      "--dry-run",
    );
    expect(missingSolver.exitCode).not.toBe(0);
    expect(decodeOutput(missingSolver.stderr)).toContain("require explicit --solver");
    const dry = score(...arm, "--dry-run");
    const told = decodeOutput(dry.stdout);
    expect(decodeOutput(dry.stderr)).toBe("");
    expect(dry.exitCode).toBe(0);
    expect(told).toContain("on pi-durable, inside the harness itself");
    expect(told).toMatch(/pi-solve: tools \["bash","submit"\]; 1 installed programs: \S+\/bin\/mark/u);
    const tree = join(out, "trees", "pi-tooled");
    const inlineDry = score(
      "--arm",
      `pi:${made.log}@${made.child}`,
      "--name",
      "pi-inline",
      ...solverFlags,
      "--dry-run",
    );
    expect(inlineDry.exitCode).toBe(0);
    expect(decodeOutput(inlineDry.stdout)).toMatch(/1 installed programs: \S+\/bin\/mark/u);
    const treeDry = score("--arm", `pi:tree:${tree}`, "--name", "pi-reused", ...solverFlags, "--dry-run");
    expect(treeDry.exitCode).toBe(0);
    expect(decodeOutput(treeDry.stdout)).toMatch(/1 installed programs: \S+\/bin\/mark/u);
    expect((await openHarness(join(tree, "harness"))).digest).toBe(made.child);
    expect(existsSync(join(tree, "CLAUDE.md"))).toBe(false);
    const exported = parseJsonAs<{ harness: string; mode: string; toolchainDigest: string }>(
      readFileSync(join(tree, "export.json"), "utf8"),
    );
    expect(exported).toMatchObject({ harness: made.child, mode: "pi" });
    expect(exported.toolchainDigest).toMatch(/^[0-9a-f]{64}$/u);
    const progDry = score(
      "--arm",
      `pi:${made.log}`,
      "--harness",
      `programs-of:${made.child}`,
      "--name",
      "pi-programs",
      ...solverFlags,
      "--dry-run",
    );
    expect(progDry.exitCode).toBe(0);
    const progExport = parseJsonAs<{ toolchainDigest: string }>(
      readFileSync(join(out, "trees", "pi-programs", "export.json"), "utf8"),
    );
    expect(progExport.toolchainDigest).toBe(exported.toolchainDigest);
    const elsewhere = ["--arm", `pi:${join(place, "no-campaign")}`, "--name", "pi-tooled", ...solverFlags];
    expect(score(...elsewhere, "--dry-run").exitCode).toBe(0);
    renameSync(`${tree}.build.json`, `${tree}.build.kept`);
    expect(score(...elsewhere, "--dry-run").exitCode).not.toBe(0);
    renameSync(`${tree}.build.kept`, `${tree}.build.json`);
    const readExport = (name: string) =>
      parseJsonAs<{ mode: string; toolchain: string | null }>(
        readFileSync(join(out, "trees", name, "export.json"), "utf8"),
      );
    const piStarter = ["--arm", "pi:starter", "--name", "pi-bare", ...solverFlags];
    expect(score(...piStarter, "--dry-run").exitCode).toBe(0);
    expect(readExport("pi-bare")).toMatchObject({ mode: "pi", toolchain: null });
    expect(score(...piStarter, "--dry-run").exitCode).toBe(0);
    expect(score("--arm", "pi:base", "--name", "base-pi-tooled", ...solverFlags, "--dry-run").exitCode).toBe(
      0,
    );
    const codexDry = score(
      ..."--arm pi:base --name base-codex-dry --solver openai-codex/gpt-6.2-sol --effort high".split(" "),
      ..."--dry-run".split(" "),
    );
    expect(codexDry.exitCode).toBe(0);
    expect(decodeOutput(codexDry.stdout)).toContain("openai-codex/gpt-6.2-sol at high on pi-durable");
    const badSolverArm = score(
      ..."--arm base --name bad-codex --solver openai-codex/gpt-6.2-sol --dry-run".split(" "),
    );
    expect(badSolverArm.exitCode).not.toBe(0);
    expect(decodeOutput(badSolverArm.stderr)).toContain(
      "--solver and --effort apply only to native pi: arms",
    );
    expect(readExport("base-pi-tooled")).toMatchObject({ mode: "pi", toolchain: null });
    expect(readFileSync(join(out, "trees", "base-pi-tooled.build.json"), "utf8")).toBe(
      '{"of":"base","usd":0}\n',
    );
    expect(existsSync(join(out, "trees", "base-pi-tooled", "harness", "agent", "BUILT_AGENTS.md"))).toBe(
      false,
    );
    const unsaid = score(...arm);
    expect(unsaid.exitCode).not.toBe(0);
    expect(decodeOutput(unsaid.stderr)).toContain("--yes");
    const legacy = score("--arm", "starter", "--name", "legacy-cc", "--dry-run");
    expect(legacy.exitCode).not.toBe(0);
    expect(decodeOutput(legacy.stderr)).toContain("Anabasis arms run natively as --arm pi:");
    const staleTree = join(out, "trees", "stale-cc");
    lay(staleTree, { "harness": null, "export.json": `${capturedJsonStringify({ harness: made.child })}\n` });
    const staleReuse = score("--arm", "pi:starter", "--name", "stale-cc", "--dry-run");
    expect(staleReuse.exitCode).not.toBe(0);
    expect(decodeOutput(staleReuse.stderr)).toContain("is not a native pi tree");
    const far = (machine: string) =>
      runSync(
        [capturedExecPath, SCORE, "tree", "--arm", "pi:starter", "--name", "far", "--out", out].concat(
          "--for",
          machine,
        ),
        { env: { ...runtimeProcess.env, TMPDIR: join(place, "tmp") }, timeout: 120_000 },
      );
    expect(far("plan9-x64").exitCode).not.toBe(0);
    expect(existsSync(join(out, "trees", "far"))).toBe(false);
    expect(decodeOutput(far("linux-x64").stdout)).toContain(", for linux-x64, under ");
    expect(readFileSync(join(out, "trees", "far.build.json"), "utf8")).toBe('{"of":"starter","usd":0}\n');
    expect(score(...arm, "--for", "linux-x64", "--dry-run").exitCode).not.toBe(0);
    expect(existsSync(join(out, "dataset", task, "model_output"))).toBe(false);
    const left = readdirSync(join(place, "tmp"), { recursive: true });
    expect(left.filter((name) => name !== basename(BUILT_COMMAND_SCRATCH_ROOT))).toStrictEqual([]);
  }, 240_000);

  it("strips Host-only from pi-solve prompts, stages harness into logs, and honors ANA_SOLVER_WRAP", async () => {
    const stageCampaign = async (tag: string, guide: string) => {
      const made = await campaign(tag, () => undefined, { ...MARKED, guide });
      const dir = join(root, `${tag}-tree`);
      mkdirSync(join(dir, "harness"), { recursive: true });
      cpSync(join(made.states, made.child), join(dir, "harness"), { recursive: true });
      return dir;
    };
    const dryRun = (
      tag: string,
      treeDir: string,
      solve?: { readonly solver: string; readonly effort: string; readonly externalWebSearch?: boolean },
      extraEnv?: Record<string, string | undefined>,
    ) => {
      const traj = join(root, `pi-${tag}-${String(runtimeProcess.pid)}.jsonl`);
      const argv = piAgent(pilot, solve).argv({ prompt: "Solve task.", treeDir, workspace: root, traj });
      expect(
        runSync([...argv, "--dry-run"], { cwd: root, env: { ...runtimeProcess.env, ...extraEnv } }).exitCode,
      ).toBe(0);
      const logs = argv[argv.indexOf("--logs") + 1] ?? "";
      return {
        argv,
        result: parseJsonAs<{
          ending: string;
          crash?: string;
          sandboxed: boolean;
          network: boolean;
          tools: string[];
          prompt: string;
        }>(readFileSync(join(logs, RESULT_FILE), "utf8")),
      };
    };
    const cleanTree = await stageCampaign(
      "pi-host-only",
      `# Operating Guide\n\nKeep general method.\n\n${HOST_ONLY}\nExam-only rule never shown outside.\n`,
    );
    const leakyTree = await stageCampaign(
      "pi-leaky-guide",
      "# Operating Guide\n\nRead public/task.json first.\n",
    );
    const bareTree = join(root, "pi-bare-tree");
    writeStarter(join(bareTree, "harness"));
    const prevWrap = runtimeProcess.env.ANA_SOLVER_WRAP;
    runtimeProcess.env.ANA_SOLVER_WRAP = "/usr/bin/env";
    try {
      const { argv, result } = dryRun("wrap", cleanTree);
      expect(argv[0]).toBe("/usr/bin/env");
      const staged = argv[argv.indexOf("--harness") + 1] ?? "";
      expect(staged).not.toBe(join(cleanTree, "harness"));
      expect(existsSync(join(staged, "agent", "BUILT_AGENTS.md"))).toBe(true);
      expect(result.ending).toBe("dry-run");
      expect(result.sandboxed).toBe(true);
      expect(result.network).toBe(true);
      expect(result.prompt).toMatch(/Commands have (?:no )?network access/u);
      expect(result.tools).toStrictEqual(["bash", "submit"]);
      for (const piece of [
        "<addendum>",
        "<project_context>",
        "Keep general method.",
        "built on other tasks of related kinds",
        "<environment>",
        "cd does not persist between commands",
        "a path under /tmp is not",
        "background job included",
        "$ANA_SOLVE_CPUS",
      ]) {
        expect(result.prompt).toContain(piece);
      }
      expect(result.prompt).not.toContain("<tools>");
      expect(result.prompt).toMatch(/<rules>\n- Use WebSearch when [^\n]+\n<\/rules>/u);
      expect(result.prompt).not.toContain("Exam-only rule never shown outside.");
      expect(result.prompt).not.toContain("This task has no input.json, public/ folder, or answer.json");
      expect(dryRun("leaky", leakyTree).result.prompt).toContain(
        "This task has no input.json, public/ folder, or answer.json",
      );
      const coupledTree = join(root, "pi-coupled-tree");
      lay(coupledTree, {
        "harness/agent/BUILT_AGENTS.md": "Read INSTRUCTION.md before starting.\n",
        "harness/.toolchain/lib/campaign_helper.py": 'TEXT = open("INSTRUCTION.md").read()\n',
      });
      expect(() => dryRun("coupled", coupledTree)).toThrow(/refusing to export harness/u);
      const instructionTree = join(root, "pi-instruction-tree");
      lay(instructionTree, {
        "harness/.toolchain/hooks": null,
        "harness/agent/BUILT_AGENTS.md": "Read INSTRUCTION.md before starting.\n",
        "harness/.toolchain/lib/portable_stats.py": "def ci(): return (0, 1)\n",
        "harness/.toolchain/bin/portable-tool": ["#!/bin/sh\necho ok\n", 0o755],
        "harness/.toolchain/bin/audit": ["#!/bin/sh\necho portable-audit\n", 0o755],
        "harness/.toolchain/docs/methods.md": "# Domain methods\nDetails.\n",
        "harness/agent/tools-spec.json": JSON.stringify({ presets: ["read"], tools: [] }),
      });
      const { argv: instructionArgv, result: instructionDry } = dryRun("instruction", instructionTree);
      const stagedInstruction = instructionArgv[instructionArgv.indexOf("--harness") + 1] ?? "";
      expect(instructionDry.prompt).toContain("This task has no input.json, public/ folder, or answer.json");
      expect(instructionDry.prompt).toContain("<harness_toolkit>");
      expect(instructionDry.tools).toEqual(["read", "submit"]);
      expect(instructionDry.prompt).not.toContain("portable-tool");
      expect(instructionDry.prompt).not.toContain("## CLI programs");
      expect(instructionDry.prompt).not.toContain("one JSON argument");
      expect(instructionDry.prompt).toContain("`portable_stats`");
      expect(existsSync(join(stagedInstruction, TOOL_TREE_DIR, "lib", "portable_stats.py"))).toBe(true);
      expect(instructionDry.prompt).toContain("Reference docs (`$ANA_HARNESS_DOCS`): `methods.md`.");
      expect(instructionDry.prompt).not.toContain(stagedInstruction);
      expect(instructionDry.prompt).not.toContain("## What runs by itself");
      for (const stripped of ["bin/wrap-campaign", "bin/link-campaign", "lib/campaign_helper.py"]) {
        expect(existsSync(join(stagedInstruction, TOOL_TREE_DIR, stripped))).toBe(false);
      }
      expect(existsSync(join(stagedInstruction, TOOL_TREE_DIR, "bin", "portable-tool"))).toBe(true);
      expect(existsSync(join(stagedInstruction, TOOL_TREE_DIR, "bin", "audit"))).toBe(true);
      const unsandboxedTraj = join(root, `pi-unsandboxed-${String(runtimeProcess.pid)}.jsonl`);
      const unsandboxedArgv = piAgent(pilot)
        .argv({ prompt: "Solve task.", treeDir: bareTree, workspace: root, traj: unsandboxedTraj })
        .filter((arg) => arg !== "--sandbox");
      expect(runSync([...unsandboxedArgv, "--dry-run"], { cwd: root }).exitCode).toBe(0);
      const unsandboxedLogs = unsandboxedArgv[unsandboxedArgv.indexOf("--logs") + 1] ?? "";
      const unsandboxedDry = parseJsonAs<{ sandboxed: boolean; prompt: string }>(
        readFileSync(join(unsandboxedLogs, RESULT_FILE), "utf8"),
      );
      expect(unsandboxedDry.sandboxed).toBe(false);
      expect(unsandboxedDry.prompt).toContain("cd does not persist between commands");
      expect(unsandboxedDry.prompt).not.toContain("a path under /tmp is not");
      expect(unsandboxedDry.prompt).not.toContain("<harness_capabilities>");
      const bare = dryRun("bare", bareTree).result;
      expect(bare.tools).toStrictEqual(["read", "bash", "edit", "write", "submit"]);
      expect(bare.prompt).toContain("<addendum>");
      expect(bare.prompt).not.toContain("<tools>");
      expect(bare.prompt).not.toContain("<project_context>");
      expect(bare.prompt).not.toContain("<harness_capabilities>");
      expect(bare.prompt).not.toContain("built on other tasks of related kinds");
      expect(bare.prompt).not.toContain("This task has no input.json, public/ folder, or answer.json");
      const searching = (label: string, solver: string, key: string, externalWebSearch = true) =>
        dryRun(label, bareTree, { solver, effort: "high", externalWebSearch }, { TAVILY_API_KEY: key })
          .result;
      const codex = searching("codex-own-search", "openai-codex/gpt-6.3-astra", "");
      expect(codex.ending).toBe("dry-run");
      expect(codex.tools).toStrictEqual(["read", "bash", "edit", "write", "submit"]);
      expect(codex.prompt).toContain("- Use web_search when");
      expect(bare.prompt).toContain("- Use WebSearch when");
      const [other, token] = ["google/gemini-4-neon", "test-tavily-token"];
      const unasked = searching("tavily-default-off", other, token, false);
      expect(unasked.tools).toStrictEqual(["read", "bash", "edit", "write", "submit"]);
      expect(unasked.prompt).not.toContain("<rules>");
      const tavily = searching("tavily-on", other, token);
      expect(tavily.tools).toStrictEqual(["read", "bash", "edit", "write", "web_search", "submit"]);
      expect(tavily.prompt).toContain("- Use web_search when");
      const missingKey = searching("tavily-no-key", other, "");
      expect(missingKey.ending).toBe("crash");
      expect(missingKey.crash).toContain("TAVILY_API_KEY");
      const claudeWithFlag = dryRun(
        "claude-ext-flag",
        bareTree,
        { solver: "claude/claude-opus-5-5", effort: "high", externalWebSearch: true },
        { TAVILY_API_KEY: "" },
      ).result;
      expect(claudeWithFlag.ending).toBe("dry-run");
      expect(claudeWithFlag.tools).toStrictEqual(["read", "bash", "edit", "write", "submit"]);
    } finally {
      if (prevWrap === undefined) delete runtimeProcess.env.ANA_SOLVER_WRAP;
      else runtimeProcess.env.ANA_SOLVER_WRAP = prevWrap;
    }
  });

  it("refuses host-only or campaign-coupled tools on export instead of rewriting the tool set, and records guideStripped", async () => {
    const scoreScript = join(import.meta.dir, "..", "studies", "harness2", "score.ts");
    const out = join(root, "export-boundary-out");
    const hostSplit = await campaign("export-host-split", () => undefined, {
      ...EXAMPLE,
      guide: `# Operating Guide\n\nRun plan-rota.\n\n${HOST_ONLY}\nRun check-task-rota.\n`,
      hostPrograms: { "check-task-rota": "#!/bin/sh\n# reads public/task.json\necho adapter\n" },
    });
    const coupled30 = await campaign("export-coupled-30", () => undefined, {
      spec: { presets: ["bash"], tools: [] },
      libraries: { "core.py": '"""Mention answer.json in docstring."""\ndef helper(): return 1\n' },
      programs: Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [
          `tool-${String(i)}`,
          "#!/usr/bin/env python3\nimport core\nprint(core.helper())\n",
        ]),
      ),
      guide: "# Operating Guide\n\nRun tool-0.\n",
    });
    const portable = await campaign("export-portable", () => undefined, {
      ...EXAMPLE,
      guide: `# Operating Guide\n\nRun plan-rota.\n\n${HOST_ONLY}\nInternal note.\n`,
    });

    const linkedDir = join(root, "linked-export");
    writeHarness(linkedDir, {
      spec: { presets: ["bash"], tools: [] },
      programs: { "ws-scan": "#!/bin/sh\necho portable-scan-ok\n" },
      guide: `# Guide\n\nKeep this.\n\n${HOST_ONLY}\nRun run-host.\n`,
    });
    expect(stripHostOnly(linkedDir)).toStrictEqual({ guideStripped: true });
    expect(readFileSync(join(linkedDir, "agent", "BUILT_AGENTS.md"), "utf8")).toBe("# Guide\n\nKeep this.\n");
    expect(stripHostOnly(linkedDir)).toStrictEqual({ guideStripped: false });

    const dirtyDir = join(root, "dirty-export");
    writeHarness(dirtyDir, {
      spec: { presets: ["bash"], tools: [] },
      hostPrograms: { "run-host": "#!/bin/sh\necho host\n" },
    });
    expect(() => stripHostOnly(dirtyDir)).toThrow(/refusing to export harness/u);

    const exportTree = (log: string, digest: string, name: string) =>
      runSync(
        [
          capturedExecPath,
          scoreScript,
          "tree",
          "--arm",
          `pi:${log}`,
          "--harness",
          digest,
          "--name",
          name,
          "--out",
          out,
          "--for",
          `${runtimeProcess.platform}-${runtimeProcess.arch}`,
        ],
        { timeout: 120_000 },
      );

    const hostRan = exportTree(hostSplit.log, hostSplit.child, "host-split");
    expect(hostRan.exitCode).not.toBe(0);
    expect(decodeOutput(hostRan.stderr)).toContain("refusing to export harness");
    expect(decodeOutput(hostRan.stderr)).toContain(".toolchain/host/");

    const coupledRan = exportTree(coupled30.log, coupled30.child, "coupled-30");
    expect(coupledRan.exitCode).not.toBe(0);
    expect(decodeOutput(coupledRan.stderr)).toContain("refusing to export harness");
    expect(decodeOutput(coupledRan.stderr)).toContain(".toolchain/lib/core.py");

    const okRan = exportTree(portable.log, portable.child, "portable-ok");
    expect(decodeOutput(okRan.stderr)).toBe("");
    expect(okRan.exitCode).toBe(0);
    const okTree = join(out, "trees", "portable-ok");
    expect(
      parseJsonAs<{ harness: string; guideStripped?: boolean }>(
        readFileSync(join(okTree, "export.json"), "utf8"),
      ),
    ).toMatchObject({ harness: portable.child, guideStripped: true });
    expect(existsSync(join(okTree, "harness", TOOL_TREE_DIR, "bin", "plan-rota"))).toBe(true);
    expect(readFileSync(join(okTree, "harness", "agent", "BUILT_AGENTS.md"), "utf8")).not.toContain(
      "Internal note.",
    );
    const dirs = toolTreeSearchDirs(join(okTree, "harness", TOOL_TREE_DIR));
    const prefix = `export PATH=${shellQuote(dirs.join(":"))}:"$PATH"`;
    expect(
      decodeOutput(runSync(["/bin/bash", "-c", `${prefix}; command -v plan-rota`], { cwd: root }).stdout),
    ).toContain("/bin/plan-rota");

    const traj = join(root, `pi-portable-${String(runtimeProcess.pid)}.jsonl`);
    const argv = piAgent(pilot).argv({ prompt: "Solve task.", treeDir: okTree, workspace: root, traj });
    expect(runSync([...argv, "--dry-run"], { cwd: root }).exitCode).toBe(0);
    const logs = argv[argv.indexOf("--logs") + 1] ?? "";
    const dry = parseJsonAs<{ ending: string; prompt: string; found: string }>(
      readFileSync(join(logs, RESULT_FILE), "utf8"),
    );
    expect(dry.ending).toBe("dry-run");
    expect(dry.prompt).toContain("plan-rota");
    expect(dry.found).toContain("plan-rota");
  }, 120_000);
});

describe("the arms table over a store of judged records", () => {
  it("prints the judge's criteria beside an arm's points, and an unknown count for missing or incomplete details", () => {
    const out = join(root, "table");
    const judged = (
      arm: string,
      task: string,
      points: number,
      rubrics: (readonly [number, number?])[] | null | undefined,
      extra: JsonObject = {},
    ) => {
      const key = task.replace("/", "__");
      const label = asString(extra.label) ?? `${arm}__${key}`;
      mkdirSync(join(out, "judged", arm), { recursive: true });
      writeFileSync(
        join(out, "judged", arm, `${key}.json`),
        capturedJsonStringify({
          arm,
          task,
          label,
          points,
          total: 10,
          solveUsd: 1,
          judgeUsd: 1,
          seconds: 60,
          cut: [],
          ...extra,
        }),
      );
      if (rubrics === null) return;
      const place = join(out, "dataset", task, "eval_result", `eval_${label}`);
      lay(place, {
        "claude-opus-5-5_judge.json": capturedJsonStringify({
          rubrics: rubrics?.map(([passed, count], index) => ({
            index,
            result: { criteria_passed: passed, criteria_count: count },
          })),
        }),
      });
    };
    judged(
      "near",
      "stat/task2",
      4,
      [
        [3, 3],
        [3, 4],
      ],
      { runtime: "pi-durable", cut: [{ file: "big.csv", chars: 205_000 }] },
    );
    judged("far", "stat/task2", 10, [
      [3, 3],
      [4, 4],
    ]);
    judged("blind", "stat/task2", 10, null);
    judged("missing", "stat/task2", 10, undefined);
    judged("partial", "stat/task2", 10, [[3, 3], [4]]);
    judged("base-pi", "stat/task2", 10, null, {
      runtime: "pi-durable",
      criteriaPassed: 5,
      criteriaTotal: 6,
      build: { of: "base", usd: 0 },
    });
    judged("unlabelled", "stat/task2", 10, [[7, 7]], { label: "" });
    const unknown = ["blind", "missing", "partial", "unlabelled"];
    for (const arm of ["near", "far", ...unknown]) {
      judged(arm, "bio/task2", 10, [[2, 2]], arm === "near" ? { runtime: "pi-durable" } : {});
    }
    judged("base-pi", "bio/task2", 10, null, {
      runtime: "pi-durable",
      criteriaPassed: 2,
      criteriaTotal: 2,
      build: { of: "base", usd: 0 },
      delivered: false,
      cut: null,
    });
    const score = new URL("../studies/harness2/score.ts", import.meta.url).pathname;
    const printed = decodeOutput(
      runSync([capturedExecPath, score, "table", "--out", out, "--tasks", "stat/task2,bio/task2"]).stdout,
    );
    const line = (arm: string) =>
      printed.split("\n").find((each) => each.trimStart().startsWith(`${arm} `)) ?? "";
    expect(line("near")).toContain("score 14/20 (70.0%) criteria 8/9 ");
    expect(line("near")).toContain("[pi-durable, builtSolver, cut 1]");
    expect(line("far")).toContain("score 20/20 (100.0%) criteria 9/9 ");
    expect(line("far")).toContain("[claude-code, builtSolver]");
    for (const arm of unknown) {
      expect(line(arm)).toContain("score 20/20 (100.0%) criteria ?/? ");
    }
    expect(line("base-pi")).toContain("score 20/20 (100.0%) criteria 7/8 ");
    expect(line("base-pi")).toContain("[pi-durable, bareSolver, undelivered 1]");
    expect(printed).toContain("fair uncut 1\n");
    expect(printed).toContain("base-pi 10/10 UNDELIVERED");
  });

  it("reads one arm's rollouts as a spread over the fair uncut tasks every one scored, the worst task first", () => {
    const out = join(root, "spread");
    const judged = (arm: string, task: string, points: number, cut: readonly string[] = []) => {
      mkdirSync(join(out, "judged", arm), { recursive: true });
      writeFileSync(
        join(out, "judged", arm, `${task.replace("/", "__")}.json`),
        capturedJsonStringify({ arm, task, label: arm, points, total: 10, cut }),
      );
    };
    judged("a", "stat/task2", 8);
    judged("b", "stat/task2", 6);
    judged("a", "bio/task2", 2);
    judged("b", "bio/task2", 4);
    judged("a", "chem/task2", 10);
    judged("a", "stat/task1", 10);
    judged("b", "stat/task1", 10);
    judged("a", "soc/task2", 10);
    judged("b", "soc/task2", 10);
    judged("other", "soc/task2", 10, ["big.csv"]);
    const score = new URL("../studies/harness2/score.ts", import.meta.url).pathname;
    const printed = decodeOutput(
      runSync([capturedExecPath, score, "spread", "--out", out, "--name", "a,b"]).stdout,
    );
    expect(printed.split("\n").filter((line) => line !== "")).toEqual([
      "2 rollouts over the 2 fair uncut tasks each scored",
      "  a 10/20",
      "  b 10/20",
      "  range 10 to 10 (0 points)",
      "bio/task2: 2 to 4 of 10, mean 30.0%",
      "stat/task2: 6 to 8 of 10, mean 70.0%",
    ]);
    const misspelt = runSync([capturedExecPath, score, "spread", "--out", out, "--name", "a,c"]);
    expect(misspelt.exitCode).not.toBe(0);
    expect(decodeOutput(misspelt.stdout)).toBe("");
  });
});
