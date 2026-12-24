import { afterAll, describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  answerKeysOfSource,
  HERE,
  ownPython,
  placeHarness,
  sourceNamed,
  stripHostOnly,
} from "../studies/shared/bundle.ts";
import { foreignTreeFiles, placeOf } from "../src/harness/setup.ts";
import { foreignPrograms } from "../studies/shared/foreign-python.ts";
import { keyless, RESULT_FILE, TRACE_FILE } from "../studies/shared/pi-solve.ts";
import { REFUSED, rollout, type RolloutAgent, type RunnerConfig } from "../studies/harness2/runner.ts";
import { exercise, piAgent, provisionTree } from "../studies/harness2/score.ts";
import { append } from "../src/kernel/log.ts";
import {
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
import { type JsonObject, keyIfDefined } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { basename, join } from "../src/meta/path.ts";
import { BUILT_COMMAND_SCRATCH_ROOT } from "../src/sandbox/policy.ts";
import { decodeOutput, runSync } from "../src/meta/subprocess.ts";
import { openHarness } from "../src/harness/programs.ts";
import { EXAMPLE, writeBare, writeStarter } from "../src/harness/starter.ts";
import { TOOL_HOST_DIR, TOOL_TREE_DIR } from "../src/meta/bundle-layout.ts";
import { shellQuote, toolTreeSearchDirs } from "../src/sandbox/isolation.ts";
import { writeHarness } from "./helpers/write-harness.ts";
import { withEnv } from "./helpers/env.ts";
import { judgedStore } from "./helpers/judged-store.ts";
import { lay } from "./helpers/lay.ts";
import { containing } from "./helpers/matchers.ts";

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

const spentOut = (log: string, starter: string, child: string) => {
  append(log, "harness.promoted", { harness: child, from: starter, rests: ["g-1"] });
  append(log, "campaign.ended", { ending: "budget", why: "spent", reference: child });
};
const ended = await campaign("ended", spentOut);

const SCORE = join(import.meta.dir, "../studies/harness2/score.ts");
const MACHINE = `${runtimeProcess.platform}-${runtimeProcess.arch}`;
const score = (args: string, env: Record<string, string> = {}) => {
  const ran = runSync([capturedExecPath, SCORE, ...args.split(" ")], {
    env: { ...runtimeProcess.env, ...env },
    timeout: 120_000,
  });
  return { code: ran.exitCode, out: decodeOutput(ran.stdout), err: decodeOutput(ran.stderr) };
};
const parsed = (file: string) => parseJsonAs<JsonObject>(readFileSync(file, "utf8"));

describe("an arm's harness, taken from a campaign", () => {
  it("copies the reference the log names at its ending, opening as that digest, with how the campaign ended", async () => {
    const into = join(root, "arm-ended");
    const origin = await placeHarness(into, { campaign: ended.log });
    expect((await openHarness(into)).digest).toBe(ended.child);
    expect(origin).toStrictEqual({ campaign: "ended", ending: "budget", confirmed: false });
    const legacy = await campaign("legacy-format", (log) => {
      append(log, "exam.drafted", {
        draft: {
          domain: "demo",
          scope: "demo",
          conventions: "plain",
          rules: [{ id: "R1", statement: "rule" }],
          checks: [],
          answerFormat: {
            type: "object",
            properties: { totalScore: { type: "number" }, cohortSummary: { type: "string" } },
          },
        },
      });
      append(log, "contract.frozen", {
        contract: "a".repeat(64),
        checks: "b".repeat(64),
        tools: "c".repeat(64),
      });
    });
    expect((await answerKeysOfSource({ campaign: legacy.log })).toSorted()).toEqual([
      "cohortSummary",
      "totalScore",
    ]);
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
    const withPrograms = await campaign("with-programs", spentOut, {
      ...MARKED,
      spec: { presets: [], tools: [{ name: "mark", description: "Mark a draft.", parameters: {} }] },
      guide: "# Custom domain guide\n",
    });
    const kept = () => [flat, withPrograms].map(({ states }) => readdirSync(states).toSorted());
    const before = kept();
    const into = join(root, "arm-flat");
    expect((await placeHarness(into, { campaign: flat.log })).campaign).toBe("flat");
    expect((await openHarness(into)).digest).toBe(flat.starter);
    const staged = join(root, "arm-programs-of");
    const harness = `programs-of:${withPrograms.child}`;
    expect(await placeHarness(staged, { campaign: withPrograms.log, harness })).toStrictEqual({
      campaign: "with-programs",
      ending: "budget",
      confirmed: null,
      programsOf: withPrograms.child,
    });
    const opened = await openHarness(staged);
    expect(opened).toMatchObject({
      presets: ["read", "bash", "edit", "write"],
      tools: [{ name: "mark" }],
      guide: null,
    });
    expect([withPrograms.child, withPrograms.starter]).not.toContain(opened.digest);
    expect(readFileSync(join(staged, ".toolchain/bin/mark"), "utf8")).toContain("echo marked");
    expect(existsSync(join(staged, "agent/BUILT_AGENTS.md"))).toBe(false);

    const unbuilt = join(root, "unbuilt");
    lay(unbuilt, { states: null });
    append(join(unbuilt, "log.jsonl"), "campaign.ended", { ending: "exam", why: "unaccepted" });
    for (const [log, named] of [
      [flat.log, flat.starter],
      [join(unbuilt, "log.jsonl"), "latest"],
    ] as const)
      await expect(
        placeHarness(join(root, "arm-none"), { campaign: log, harness: `programs-of:${named}` }),
      ).rejects.toThrow(/installed no program/u);
    expect([...kept(), readdirSync(join(unbuilt, "states"))]).toEqual([...before, []]);
  });

  it("refuses a kept state that no longer opens as the digest it is kept under", async () => {
    const misnamed = "0".repeat(64);
    cpSync(join(ended.states, ended.child), join(ended.states, misnamed), { recursive: true });
    const tampered = await campaign("tampered-programs", spentOut, {
      ...MARKED,
      guide: "# Tampered guide\n",
    });
    lay(join(tampered.states, tampered.child), { ".toolchain/bin/mark": "#!/bin/sh\necho bad\n" });
    const before = readdirSync(tampered.states).toSorted();
    const into = join(root, "arm-refused");
    for (const [{ log }, harness] of [
      [ended, misnamed],
      [ended, `programs-of:${misnamed}`],
      [tampered, `programs-of:${tampered.child}`],
    ] as const)
      await expect(placeHarness(into, { campaign: log, harness })).rejects.toThrow(/no longer opens/u);
    expect(existsSync(into)).toBe(false);
    expect(readdirSync(tampered.states).toSorted()).toStrictEqual(before);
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
    const TREE = "harness/.toolchain";
    const SITE = `${TREE}/lib/python3.99/site-packages`;
    const tree = (name: string, launcher: string, fine = "X = 1\n") => {
      lay(join(root, name), {
        [`${TREE}/bin/python3`]: [launcher, 0o755],
        [`${SITE}/fine.py`]: fine,
        [`${SITE}/broken.py`]: "import a_module_no_machine_has\n",
        [`${SITE}/fine-1.0.dist-info/RECORD`]: "fine.py,,\nbroken.py,,\n",
      });
      return join(root, name);
    };
    const env = { PATH: runtimeProcess.env.PATH ?? "" };
    const named = tree("own-python-named", '#!/bin/sh\nexec /nowhere/bin/python3.14 "$@"\n');
    await expect(ownPython(named, env)).rejects.toThrow(
      /bin\/python3 cannot start here \(exit 12[67]: .*\/nowhere\/bin\/python3\.14/u,
    );
    const linked = tree("own-python-linked", "");
    rmSync(join(linked, `${TREE}/bin/python3`));
    symlinkSync("/nowhere/bin/python3.14", join(linked, `${TREE}/bin/python3`));
    await expect(ownPython(linked, env)).rejects.toThrow(/bin\/python3 cannot start here/u);
    const taken = tree(
      "own-python-taken",
      `#!/bin/sh\nPYTHONPATH="$(dirname "$0")/../lib/python3.99/site-packages" exec "${Bun.which("python3") ?? "/usr/bin/python3"}" "$@"\n`,
      'import os\nassert os.environ["PATH"].split(":")[0].endswith("harness/.toolchain/bin")\n',
    );
    expect(await ownPython(taken, env)).toMatch(
      /^its python3 is 3\.\d+\.\d+ and imports 1 of 2 of its modules, not broken$/u,
    );
    lay(taken, { [`${SITE}/broken.py`]: "import os\nos._exit(3)\n" });
    expect(await ownPython(taken, env)).toBe(
      "its python3 starts, and the count of its modules ended (exit 3: )",
    );
    expect(await ownPython(join(root, "no-toolchain-tree"), env)).toBeNull();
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
    writeFileSync(
      join(tree, "harness", "agent", "tools-spec.json"),
      capturedJsonStringify({
        presets: [],
        tools: ["scan", "check"].map((name) => ({ name, description: `Runs ${name}.`, parameters: {} })),
      }),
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
    const both = [{ tool: "scan" }, { tool: "check", isError: false }];
    const good = await tried("good", both, clean);
    expect(good).toMatchObject({ first: "cleared", again: "goes on", starts: 1 });
    expect(good.asked).toStartWith("Your tools and guide were moved here from another machine.");
    for (const [name, calls, report, subtype, why] of [
      ["idle", [{ tool: "scan" }], clean, "success", "never ran cleanly: check"],
      ["failed", [{ tool: "scan" }, { tool: "check", isError: true }], clean, "success", "cleanly: check"],
      ["broken", both, "Broken by the move: scan\n", "success", "never ran cleanly: none"],
      ["crashed", both, clean, "refused", "never ran cleanly: scan, check"],
    ] as const) {
      const got = await tried(name, calls, report, subtype);
      expect(got.first).toContain(why);
      expect(got).toMatchObject({ again: "goes on", starts: 1 });
    }
    const silent = await tried("silent", both, null);
    expect(silent.first).toContain("not cleared");
    expect(silent).toMatchObject({ again: "stops", starts: 2 });
  });

  it("rolls pi agents with separate refusal and solver-attempt budgets, and keeps only what a finished one delivered", async () => {
    const [jb, store, tree] = [join(root, "pi-jb"), join(root, "pi-store"), join(root, "pi-no-tree")];
    const task = "g/task1";
    lay(jb, { [`dataset/main/${task}/task_folder/TASK_INSTRUCTIONS.txt`]: "Solve." });
    lay(tree, { ".": null });
    const LIMIT = "wall-ended";
    for (const [label, endings, more, attempts, delivers, says] of [
      ["made", ["success"], {}, 1, true, "result=success turns=3 tools=2 cost_usd=0.2500"],
      ["refused-then-solved", [REFUSED, REFUSED, LIMIT, "success"], {}, 3, true, ""],
      ["two-refusals-two-solves", [REFUSED, REFUSED, LIMIT, LIMIT], {}, 4, false, ""],
      ["spent", ["error_max_budget_usd"], {}, 1, false, ""],
      ["refused-all", [REFUSED, REFUSED], { maxRefusals: 2 }, 2, false, ""],
      [
        "short-budget",
        ["success"],
        { maxTaskBudgetUsd: 0.02 },
        0,
        false,
        "stopping before truncated attempt",
      ],
    ] as const) {
      let made = 0;
      const script =
        label === "two-refusals-two-solves" || label === "spent" ? "true" : "echo ok > output/ok.md";
      const agent: RolloutAgent = {
        argv: () => ["/bin/sh", "-c", script],
        seen: () => {
          made += 1;
          return { turns: 3, subtype: endings[made - 1] ?? "None", tools: 2, costUsd: 0.25 };
        },
      };
      const env = { PATH: runtimeProcess.env.PATH ?? "" };
      const config = { ...pilot, timeoutS: 30, env };
      const billed = await rollout({ jb, store, task, label, ...more }, tree, config, agent);
      const logs = readdirSync(join(store, ".harness2-logs")).filter((file) => file.includes(`_${label}_`));
      const log = readFileSync(join(store, ".harness2-logs", logs.toSorted().at(-1) ?? ""), "utf8");
      const file = join(store, task, "model_output", label, "ok.md");
      expect([label, made, billed]).toEqual([label, attempts, attempts * 0.25]);
      expect(existsSync(file) && readFileSync(file, "utf8")).toBe(delivers ? "ok\n" : false);
      if (!delivers) expect(existsSync(join(store, task, "model_output", label))).toBe(false);
      expect(log).toContain(says);
    }
  });

  it("verifies provisionTree exportDigest and rejects tampered trees", async () => {
    const out = join(root, "prov-out");
    expect(score(`tree --arm pi:starter --name prov-ok --out ${out} --for ${MACHINE}`).code).toBe(0);
    const [tree, place] = [join(out, "trees/prov-ok"), placeOf(MACHINE)];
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
    lay(tree, { "harness/agent/BUILT_AGENTS.md": "# tampered\n" });
    await expect(provisionTree({ tree, place })).rejects.toThrow(/exportDigest mismatch/u);
  });

  it("lists a campaign harness's tools and finds its program before any rollout, and starts none without the word", async () => {
    const made = await campaign("on-pi", () => undefined, MARKED);
    const place = join(root, "pi-whole");
    const [jb, out, TMPDIR, task] = [
      join(place, "jb"),
      join(place, "out"),
      join(place, "tmp"),
      "alpha/task1",
    ];
    lay(place, {
      tmp: null,
      [`jb/dataset/main/${task}/task_folder/TASK_INSTRUCTIONS.txt`]: "Report.",
      [`jb/dataset/main/${task}/RUBRICS.json`]: "{}",
      "jb/eval/judge.py": "# a stand-in that nothing here runs\n",
      "jb/.venv/bin/python": ["#!/bin/sh\nexit 1\n", 0o755],
    });
    const rolled = (args: string) =>
      score(`score ${args} --out ${out} --jb ${jb} --tasks ${task}`, { TMPDIR });
    const dry = (args: string) => rolled(`${args} --dry-run`);
    const tree = (name: string) => join(out, "trees", name);
    const exported = (name: string) => parsed(join(tree(name), "export.json"));
    const refused = (ran: ReturnType<typeof score>, why = "") => {
      expect(ran.code).not.toBe(0);
      expect(ran.err).toContain(why);
    };

    const arm = `--arm pi:${made.log} --harness ${made.child} --name pi-tooled`;
    const told = dry(arm);
    expect(told).toMatchObject({ code: 0, err: "" });
    expect(told.out).toContain("on pi-durable, inside the harness itself");
    expect(told.out).toContain('pi-solve: tools ["bash","submit"];');
    for (const same of [
      arm,
      `--arm pi:${made.log}@${made.child} --name pi-inline`,
      `--arm pi:tree:${tree("pi-tooled")} --name pi-reused`,
    ])
      expect(dry(same).out).toMatch(/1 installed programs: \S+\/bin\/mark/u);
    expect((await openHarness(join(tree("pi-tooled"), "harness"))).digest).toBe(made.child);
    expect(existsSync(join(tree("pi-tooled"), "CLAUDE.md"))).toBe(false);
    const { toolchainDigest } = exported("pi-tooled");
    expect(exported("pi-tooled")).toMatchObject({ harness: made.child, mode: "pi" });
    expect(toolchainDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(dry(`--arm pi:${made.log} --harness programs-of:${made.child} --name pi-programs`).code).toBe(0);
    expect(exported("pi-programs").toolchainDigest).toBe(toolchainDigest ?? null);

    const elsewhere = `--arm pi:${join(place, "no-campaign")} --name pi-tooled`;
    expect(dry(elsewhere).code).toBe(0);
    const receipt = `${tree("pi-tooled")}.build.json`;
    renameSync(receipt, `${receipt}.kept`);
    refused(dry(elsewhere));
    renameSync(`${receipt}.kept`, receipt);

    for (const [args, name] of [
      ["--arm pi:starter --name pi-bare", "pi-bare"],
      ["--arm pi:starter --name pi-bare", "pi-bare"],
      ["--arm pi:base --name base-pi-tooled", "base-pi-tooled"],
    ] as const) {
      expect(dry(args).code).toBe(0);
      expect(exported(name)).toMatchObject({ mode: "pi", toolchain: null });
    }
    expect(existsSync(join(tree("base-pi-tooled"), "harness/agent/BUILT_AGENTS.md"))).toBe(false);
    const codex = "--solver openai-codex/gpt-6.2-sol";
    expect(dry(`--arm pi:base --name base-codex-dry ${codex} --effort high`)).toMatchObject({
      code: 0,
      out: containing("openai-codex/gpt-6.2-sol at high on pi-durable"),
    });
    lay(tree("stale-cc"), {
      "harness": null,
      "export.json": `${capturedJsonStringify({ harness: made.child })}\n`,
    });
    refused(
      dry(`--arm base --name bad-codex ${codex}`),
      "--solver and --effort apply only to native pi: arms",
    );
    refused(rolled(arm), "--yes");
    refused(dry("--arm starter --name legacy-cc"), "Anabasis arms run natively as --arm pi:");
    refused(dry("--arm pi:starter --name stale-cc"), "is not a native pi tree");
    refused(dry(`${arm} --for linux-x64`));

    const far = (machine: string) =>
      score(`tree --arm pi:starter --name far --out ${out} --for ${machine}`, { TMPDIR });
    refused(far("plan9-x64"));
    expect(existsSync(tree("far"))).toBe(false);
    expect(far("linux-x64").out).toContain(", for linux-x64, under ");
    for (const [name, of] of [
      ["far", "starter"],
      ["base-pi-tooled", "base"],
    ] as const)
      expect(parsed(`${tree(name)}.build.json`)).toEqual({ of, usd: 0 });
    expect(existsSync(join(out, "dataset", task, "model_output"))).toBe(false);
    const left = readdirSync(TMPDIR, { recursive: true });
    expect(left.filter((name) => name !== basename(BUILT_COMMAND_SCRATCH_ROOT))).toStrictEqual([]);
  }, 240_000);

  const NO_TASK_FILES = "This task has no input.json, public/ folder, or answer.json";
  const CODING = ["read", "bash", "edit", "write"];
  let dryRuns = 0;
  const dryRun = (
    treeDir: string,
    more: { solve?: Parameters<typeof piAgent>[1]; env?: Record<string, string>; bare?: boolean } = {},
  ) => {
    dryRuns += 1;
    const traj = join(root, `pi-dry-${String(runtimeProcess.pid)}-${String(dryRuns)}.jsonl`);
    const argv = piAgent(pilot, more.solve)
      .argv({ prompt: "Solve task.", treeDir, workspace: root, traj })
      .filter((arg) => more.bare !== true || arg !== "--sandbox");
    const env = { ...runtimeProcess.env, ...more.env };
    expect(runSync([...argv, "--dry-run"], { cwd: root, env }).exitCode).toBe(0);
    const flag = (name: string) => argv[argv.indexOf(name) + 1] ?? "";
    interface Dry {
      ending: string;
      crash?: string;
      sandboxed: boolean;
      network: boolean;
      tools: string[];
      prompt: string;
      found: string;
    }
    const result = parseJsonAs<Dry>(readFileSync(join(flag("--logs"), RESULT_FILE), "utf8"));
    return { argv, staged: flag("--harness"), ...result };
  };
  const tells = ({ prompt }: { prompt: string }, has: readonly string[], hides: readonly string[] = []) => {
    for (const piece of has) expect(prompt).toContain(piece);
    for (const piece of hides) expect(prompt).not.toContain(piece);
  };

  it("strips Host-only from pi-solve prompts, stages harness into logs, and honors ANA_SOLVER_WRAP", async () => {
    const guided = async (tag: string, guide: string) => {
      const made = await campaign(tag, () => undefined, { ...MARKED, guide });
      cpSync(join(made.states, made.child), join(root, `${tag}-tree/harness`), { recursive: true });
      return join(root, `${tag}-tree`);
    };
    const clean = await guided(
      "pi-host-only",
      `# Operating Guide\n\nKeep general method.\n\n${HOST_ONLY}\nExam-only rule never shown outside.\n`,
    );
    const leaky = await guided("pi-leaky-guide", "# Operating Guide\n\nRead public/task.json first.\n");
    const bare = join(root, "pi-bare-tree");
    writeBare(join(bare, "harness"));
    const wrapped = await withEnv({ ANA_SOLVER_WRAP: "/usr/bin/env" }, () => dryRun(clean));
    expect(wrapped.argv[0]).toBe("/usr/bin/env");
    expect(wrapped.staged).not.toBe(join(clean, "harness"));
    expect(existsSync(join(wrapped.staged, "agent/BUILT_AGENTS.md"))).toBe(true);
    expect(wrapped).toMatchObject({
      ending: "dry-run",
      sandboxed: true,
      network: true,
      tools: ["bash", "submit"],
    });
    tells(
      wrapped,
      ["<project_context>", "Keep general method.", "$ANA_SOLVE_CPUS"],
      ["Exam-only rule never shown outside.", NO_TASK_FILES],
    );
    tells(dryRun(leaky), [NO_TASK_FILES]);
    const unsandboxed = dryRun(bare, { bare: true });
    expect(unsandboxed.sandboxed).toBe(false);
    tells(wrapped, ["a path under /tmp is not"]);
    tells(unsandboxed, [], ["a path under /tmp is not", "<harness_capabilities>"]);
    tells(dryRun(bare), [], ["<project_context>", "<harness_capabilities>", NO_TASK_FILES]);

    const astra = { solver: "openai-codex/gpt-6.3-astra", effort: "high" };
    const [keyed, unkeyed] = [{ TAVILY_API_KEY: "test-tavily-token" }, { TAVILY_API_KEY: "" }];
    const opus = { solver: "claude/claude-opus-5-5", effort: "high", externalWebSearch: true };
    for (const [solve, env, tools] of [
      [undefined, keyed, [...CODING, "submit"]],
      [astra, keyed, [...CODING, "submit"]],
      [{ ...astra, externalWebSearch: true }, keyed, [...CODING, "web_search", "submit"]],
      [opus, unkeyed, [...CODING, "submit"]],
    ] as const)
      expect(dryRun(bare, { ...keyIfDefined("solve", solve), env })).toMatchObject({
        ending: "dry-run",
        tools: [...tools],
      });
    expect(dryRun(bare, { solve: { ...astra, externalWebSearch: true }, env: unkeyed })).toMatchObject({
      ending: "crash",
      crash: containing("TAVILY_API_KEY"),
    });
  });

  it("stages a tree without what reads the campaign's own task files, and names nothing it left out", () => {
    const tree = join(root, "pi-instruction-tree");
    const READS_TASK = 'TEXT = open("INSTRUCTION.md").read()\n';
    const IMPORTS = 'python3 -c "import campaign_helper"\n';
    lay(tree, {
      "harness/agent/BUILT_AGENTS.md": "Read INSTRUCTION.md before starting.\n",
      "harness/agent/tools-spec.json": JSON.stringify({
        presets: ["read"],
        tools: [{ name: "audit", description: "Inspect the draft.", parameters: {} }],
      }),
    });
    const programs = join(tree, "harness", TOOL_TREE_DIR);
    lay(programs, {
      "lib/campaign_helper.py": READS_TASK,
      "lib/audit": READS_TASK,
      "bin/wrap-campaign": [`#!/bin/sh\nexec ${IMPORTS}`, 0o755],
      "lib/portable_stats.py": "def ci(): return (0, 1)\n",
      "bin/portable-tool": ["#!/bin/sh\necho ok\n", 0o755],
      "bin/audit": ["#!/bin/sh\necho portable-audit\n", 0o755],
      "docs/methods.md": "# Domain methods\nDetails.\n",
      "hooks/before_submit": [`#!/bin/sh\n${IMPORTS}`, 0o755],
    });
    symlinkSync("../lib/campaign_helper.py", join(programs, "bin/link-campaign"));
    const ran = dryRun(tree);
    expect(ran.tools).toEqual(["read", "audit", "submit"]);
    tells(
      ran,
      [NO_TASK_FILES, "<harness_capabilities>", "portable_stats.py", "`methods.md`"],
      ["portable-tool", ran.staged, "wrap-campaign", "link-campaign", "campaign_helper", "verification hook"],
    );
    const stripped = [
      "bin/wrap-campaign",
      "bin/link-campaign",
      "lib/campaign_helper.py",
      "hooks/before_submit",
    ];
    const portable = ["lib/portable_stats.py", "bin/portable-tool", "bin/audit"];
    expect(
      [...stripped, ...portable].filter((path) => existsSync(join(ran.staged, TOOL_TREE_DIR, path))),
    ).toEqual(portable);
  });

  it("strips every program that reads the exam's files, through links, imports and wrappers, and keeps the portable ones", async () => {
    const dir = join(root, "linked-export");
    writeHarness(dir, {
      spec: {
        presets: ["bash"],
        tools: ["ws-scan", "release-shim", "check-link"].map((name) => ({
          name,
          description: name,
          parameters: {},
        })),
      },
      hostPrograms: { "run-host": "#!/bin/sh\necho host\n" },
    });
    const programs = join(dir, TOOL_TREE_DIR);
    const PAYLOAD = '["study_payload"]';
    const coupled = {
      "bin/from-shim": "#!/usr/bin/env python3\nfrom scorer import run\n",
      "bin/js-shim": '#!/usr/bin/env node\nrequire("../lib/reckon");\n',
      "bin/m-shim": '#!/bin/sh\nexec python3 -m scorer "$@"\n',
      "bin/pkg-shim": '#!/bin/sh\nexec python3 -c "import payload"\n',
      "bin/release-shim": '#!/bin/sh\nexec python3 -m python.coupled_release "$@"\n',
      "bin/wrap": '#!/bin/sh\nexec "$(dirname "$0")/../bin/release-shim" "$@"\n',
      "hooks/before_submit": '#!/bin/sh\npython3 -c "import parse"\n',
      "lib/check_lib.sh": "#!/bin/sh\ncat answer.json\n",
      "lib/reckon.js": "module.exports = (raw) => JSON.parse(raw).study_payload;\n",
      "python/payload/__init__.py": "import json\nKEY = json.loads('\"study_payload\"')\n",
      "python/scorer.py": `import json\ndef run(raw): return json.loads(raw)${PAYLOAD}\n`,
    };
    const portable = {
      "bin/analyze":
        '#!/usr/bin/env python3\nimport argparse\n# parse csv helper\nparser = argparse.ArgumentParser(description="parse csv")\nprint(parser.parse_args([]))\n',
      "lib/dispatch": "#!/bin/sh\necho linked-portable-ok\n",
    };
    lay(programs, {
      ...Object.fromEntries(
        Object.entries({ ...coupled, ...portable }).map(([path, text]) => [path, [text, 0o755]]),
      ),
      "lib/parse.py": 'x = open("answer.json").read()\n',
      "python/coupled_release.py": `import json\ndef run(): return json.loads(open("x").read())${PAYLOAD}\n`,
    });
    for (const [target, link] of [
      ["../lib/dispatch", "bin/ws-scan"],
      ["../lib/check_lib.sh", "bin/check-link"],
      ["../host/run-host", "bin/host-link"],
    ] as const)
      symlinkSync(target, join(programs, link));
    const links = ["bin/check-link", "bin/host-link"];
    const gone = [
      ...Object.keys(coupled),
      ...links,
      "host/run-host",
      "lib/parse.py",
      "python/coupled_release.py",
    ].toSorted();
    expect((await openHarness(dir)).tools).toHaveLength(3);
    expect(stripHostOnly(dir, ["study_payload"]).removed).toStrictEqual(gone);
    expect(await openHarness(dir)).toMatchObject({ presets: ["bash"], tools: [{ name: "ws-scan" }] });
    const kept = [...Object.keys(portable), "bin/ws-scan"];
    expect([...gone, ...kept].filter((path) => existsSync(join(programs, path)))).toEqual(kept);
    for (const [guide, left] of [
      ["# Guide\n\nKeep this.\n\n", "# Guide\n\nKeep this.\n\n"],
      [`${HOST_ONLY}\nRun run-host.\n`, ""],
    ] as const) {
      lay(dir, { "agent/BUILT_AGENTS.md": guide });
      expect(stripHostOnly(dir).removed).toEqual([]);
      expect(readFileSync(join(dir, "agent/BUILT_AGENTS.md"), "utf8")).toBe(left);
    }
  });

  it("exports a campaign's harness so only its portable programs are listed, resolve and run", async () => {
    const adapter = (reads: string) => `#!/bin/sh\n# reads ${reads}\necho adapter\n`;
    const hostSplit = await campaign("export-host-split", () => undefined, {
      ...EXAMPLE,
      guide: `# Operating Guide\n\nRun plan-rota.\n\n${HOST_ONLY}\nRun check-task-rota.\n`,
      hostPrograms: { "check-task-rota": adapter("public/task.json") },
    });
    const legacy = await campaign("export-legacy", () => undefined, {
      spec: { presets: ["bash"], tools: [] },
      programs: {
        "ws-scan": "#!/bin/sh\necho portable-scan-ok\n",
        "check-deliverables": adapter("publicInput and answer-format.json"),
        "check-answer": adapter("answer.json"),
      },
      guide: `# Operating Guide\n\nRun ws-scan.\n\n${HOST_ONLY}\nRun check-deliverables.\n`,
    });
    const out = join(root, "export-boundary-out");
    const shellIn = (tree: string, command: string) => {
      const dirs = toolTreeSearchDirs(join(tree, "harness", TOOL_TREE_DIR)).join(":");
      const ran = runSync(["/bin/bash", "-c", `export PATH=${shellQuote(dirs)}:"$PATH"; ${command}`], {
        cwd: root,
      });
      return { code: ran.exitCode, out: decodeOutput(ran.stdout).trim() };
    };
    for (const [made, name, stripped, portable] of [
      [hostSplit, "host-split", ["host/check-task-rota"], "plan-rota"],
      [legacy, "legacy-migrated", ["bin/check-answer", "bin/check-deliverables"], "ws-scan"],
    ] as const) {
      const args = `tree --arm pi:${made.log} --harness ${made.child} --name ${name} --out ${out} --for ${MACHINE}`;
      expect(score(args)).toMatchObject({ code: 0, err: "" });
      const tree = join(out, "trees", name);
      expect(parsed(join(tree, "export.json"))).toMatchObject({
        harness: made.child,
        stripped: [...stripped],
      });
      const guide = readFileSync(join(tree, "harness/agent/BUILT_AGENTS.md"), "utf8");
      const told = dryRun(tree);
      expect(told.ending).toBe("dry-run");
      expect([told.prompt, told.found]).toEqual([containing(portable), containing(portable)]);
      for (const path of stripped) {
        const program = basename(path);
        expect(existsSync(join(tree, "harness", TOOL_TREE_DIR, path))).toBe(false);
        expect(shellIn(tree, `command -v ${program}`).code).not.toBe(0);
        for (const text of [guide, told.prompt, told.found]) expect(text).not.toContain(program);
      }
      expect(shellIn(tree, `command -v ${portable}`).out).toContain(`/bin/${portable}`);
      expect(existsSync(join(tree, "harness", TOOL_TREE_DIR, TOOL_HOST_DIR))).toBe(false);
    }
    expect(shellIn(join(out, "trees/legacy-migrated"), "ws-scan")).toEqual({
      code: 0,
      out: "portable-scan-ok",
    });
  }, 120_000);
});

describe("the arms table over a store of judged records", () => {
  it("prints the judge's criteria beside an arm's points, and an unknown count for missing or incomplete details", () => {
    const out = join(root, "table");
    const { put, rubrics } = judgedStore(out);
    const [stat, bio] = ["stat/task2", "bio/task2"];
    const criteria = (arm: string, task: string, counts: readonly (readonly [number, number?])[] | null) =>
      rubrics(
        arm,
        task,
        counts?.map(([passed, count], index) => ({
          index,
          result: { criteria_passed: passed, ...keyIfDefined("criteria_count", count) },
        })) ?? null,
        "claude-opus-5-5_judge.json",
      );
    const pi = { runtime: "pi-durable" };
    const whole = { points: 10 };
    const unknown = ["blind", "missing", "partial", "unlabelled"];
    put("near", stat, { ...pi, points: 4, cut: [{ file: "big.csv", chars: 205_000 }] });
    put("near", bio, { ...pi, ...whole });
    for (const arm of ["far", ...unknown]) {
      put(arm, stat, arm === "unlabelled" ? { ...whole, label: "" } : whole);
      put(arm, bio, whole);
    }
    for (const arm of ["near", "far", ...unknown]) criteria(arm, bio, [[2, 2]]);
    for (const [arm, counts] of [
      [
        "near",
        [
          [3, 3],
          [3, 4],
        ],
      ],
      [
        "far",
        [
          [3, 3],
          [4, 4],
        ],
      ],
      ["missing", null],
      ["partial", [[3, 3], [4]]],
      ["unlabelled", [[7, 7]]],
    ] as const)
      criteria(arm, stat, counts);
    put("base-pi", stat, { ...pi, ...whole, criteriaPassed: 5, criteriaTotal: 6 });
    const undelivered = { delivered: false, cut: null };
    put("base-pi", bio, { ...pi, ...whole, criteriaPassed: 2, criteriaTotal: 2, ...undelivered });
    const printed = score(`table --out ${out} --tasks ${stat},${bio}`).out;
    const line = (arm: string) =>
      printed.split("\n").find((each) => each.trimStart().startsWith(`${arm} `)) ?? "";
    for (const [arm, scored, tag] of [
      ["near", "score 14/20 (70.0%) criteria 8/9 ", "[pi-durable, builtSolver, cut 1]"],
      ["far", "score 20/20 (100.0%) criteria 9/9 ", "[claude-code, builtSolver]"],
      ["base-pi", "score 20/20 (100.0%) criteria 7/8 ", "[pi-durable, bareSolver, undelivered 1]"],
      ...unknown.map((named) => [named, "score 20/20 (100.0%) criteria ?/? ", ""] as const),
    ] as const) {
      expect(line(arm)).toContain(scored);
      expect(line(arm)).toContain(tag);
    }
    expect(printed).toContain("fair uncut 1\n");
    expect(printed).toContain("base-pi 10/10 UNDELIVERED");
  });

  it("reads one arm's rollouts as a spread over the fair uncut tasks every one scored, the worst task first", () => {
    const out = join(root, "spread");
    const { put } = judgedStore(out);
    for (const [arm, task, points, cut] of [
      ["a", "stat/task2", 8, []],
      ["b", "stat/task2", 6, []],
      ["a", "bio/task2", 2, []],
      ["b", "bio/task2", 4, []],
      ["a", "chem/task2", 10, []],
      ["a", "stat/task1", 10, []],
      ["b", "stat/task1", 10, []],
      ["a", "soc/task2", 10, []],
      ["b", "soc/task2", 10, []],
      ["other", "soc/task2", 10, ["big.csv"]],
    ] as const)
      put(arm, task, { points, cut: [...cut] });
    const spread = (names: string) => score(`spread --out ${out} --name ${names}`);
    expect(
      spread("a,b")
        .out.split("\n")
        .filter((line) => line !== ""),
    ).toEqual([
      "2 rollouts over the 2 fair uncut tasks each scored",
      "  a 10/20",
      "  b 10/20",
      "  range 10 to 10 (0 points)",
      "bio/task2: 2 to 4 of 10, mean 30.0%",
      "stat/task2: 6 to 8 of 10, mean 70.0%",
    ]);
    const misspelt = spread("a,c");
    expect(misspelt.code).not.toBe(0);
    expect(misspelt.out).toBe("");
  });
});
