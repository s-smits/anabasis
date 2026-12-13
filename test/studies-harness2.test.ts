import { afterAll, describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  answerKeysOfSource,
  assertContainedToolchain,
  assertExactHarnessEntries,
  bundleArm,
  harnessExportDigest,
  HERE,
  ownPython,
  placeHarness,
  sourceNamed,
  stripBytecodeDirs,
} from "../studies/shared/bundle.ts";
import { foreignHead, foreignPrograms, foreignTreeFiles, placeOf } from "../src/harness/place.ts";
import { keyless, RESULT_FILE, TRACE_FILE } from "../studies/shared/pi-solve.ts";
import {
  type Agent,
  type Claude,
  inGroup,
  REFUSED,
  rollout,
  summarize,
} from "../studies/harness2/h2/claude.ts";
import { installTree } from "../studies/harness2/h2/tree.ts";
import { Library } from "../studies/harness2/h2/library.ts";
import { JUDGE_DRIVER, piAgent } from "../studies/harness2/score.ts";
import {
  assertArmCondition,
  assertContainedStorePath,
  assertJudgedTaskMeta,
  claimJudgeAllowance,
  hashEvalTree,
  judgeHashOf,
  parseRolloutLogText,
  persistArmConditionLock,
  readConditionLock,
  recordJudgeSpend,
  reserveTaskSpend,
  rubricHashOf,
  spendOverrun,
  totalRecordedJudgeSpend,
  withJudgeLogLock,
} from "../studies/harness2/score-guard.ts";
import { fair, spread } from "../studies/harness2/score-table.ts";
import {
  buildTransformProof,
  PROOF_BINS_DIR,
  stageOrigVenvBins,
  validAnswerKeyList,
  verifyTransformProof,
} from "../studies/harness2/transform-proof.ts";
import { judgeRecordFault, rubricDefsOf } from "../studies/harness2/levels.ts";
import { runSandboxed, sandboxBase } from "../src/tools/command.ts";
import { LIMITS } from "../tools/campaign/campaign.ts";
import {
  BARE_HARNESS_DIGEST,
  JOBBENCH_FAIR_TASKS,
  JOBBENCH_TASKS,
  parseConditionLockRaw,
} from "../tools/runs/bench-store.ts";
import { append } from "../src/kernel/log.ts";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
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
import { capturedJsonParse, capturedJsonStringify, parseJsonAs } from "../src/meta/json-runtime.ts";
import { isRecord, isString, type JsonObject } from "../src/meta/json-shape.ts";
import { hashJsonValue } from "../src/meta/stable-json.ts";
import { errorMessage } from "../src/meta/runtime-values.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { decodeOutput, runSync } from "../src/meta/subprocess.ts";
import { stripHostOnly } from "../src/harness/files.ts";
import { openHarness, readHarnessSnapshot } from "../src/harness/open.ts";
import { sha256OfFile, treeContent } from "../src/meta/digest.ts";
import { EXAMPLE, writeBare, writeStarter } from "../src/harness/starter.ts";
import { TOOL_HOST_DIR, TOOL_TREE_DIR } from "../src/meta/bundle-layout.ts";
import { shellQuote, toolTreeSearchDirs } from "../src/sandbox/isolation.ts";
import { EXAMPLE_HARNESS } from "./helpers/example-harness.ts";
import { writeHarness } from "./helpers/write-harness.ts";

const HOST_ONLY = "## Validity and score";

const MARKED = {
  spec: { presets: ["bash"], tools: [] },
  programs: { mark: "#!/bin/sh\necho marked\n" },
};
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
      { ...MARKED, guide: "# Custom domain guide\n" },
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
      parentGuide: "# Custom domain guide\n",
      parentSpec: { presets: ["bash"], tools: [] },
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

describe("the container solver", () => {
  it("loads as one compiled file, where no file of the tree is beside it", () => {
    const solver = join(root, "pi-solve-here");
    const source = join(import.meta.dir, "..", "studies", "shared", "pi-solve.ts");
    runSync([capturedExecPath, "build", "--compile", source, "--outfile", solver]);
    expect(decodeOutput(runSync([solver], { cwd: root }).stderr)).toContain("pi-solve needs --harness");
  }, 120_000);

  const native = runtimeProcess.platform === "linux" && runtimeProcess.arch === "x64";
  it.skipIf(!native)(
    "bundles a harness, and the compiled solver lists its tools or ends one that does not open as its own fail",
    async () => {
      const dry = async (name: string, spec?: string) => {
        const made = await campaign(name, () => undefined, MARKED);
        const mount = join(root, `mount-${name}`);
        await bundleArm(mount, { campaign: made.log, harness: made.child });
        if (spec !== undefined) writeFileSync(join(mount, "harness", "agent", "tools-spec.json"), spec);
        const logs = join(root, `logs-${name}`);
        mkdirSync(logs);
        writeFileSync(join(logs, "instruction.md"), "Fix it.");
        const flags = [
          ["--harness", join(mount, "harness")],
          ["--instruction", join(logs, "instruction.md")],
          ["--model", "google/gemini-3.5-flash"],
          ["--base-url", "http://127.0.0.1:9/v1"],
          ["--key", "unused"],
          ["--effort", "high"],
          ["--model-turns", "20"],
          ["--wall-minutes", "30"],
          ["--prompts", "24"],
          ["--logs", logs],
        ].flat();
        runSync([join(mount, "pi-solve"), ...flags, "--dry-run"], { cwd: logs });
        return parseJsonAs<{ ending: string; tools?: string[]; reason?: string }>(
          readFileSync(join(logs, RESULT_FILE), "utf8"),
        );
      };
      expect(await dry("served")).toMatchObject({ ending: "dry-run", tools: ["bash", "submit"] });
      const declaring = '{ "presets": ["bash"], "tools": [{ "name": "doubled", "kind": "reader" }] }';
      const unopened = await dry("unopened", declaring);
      expect(unopened.ending).toBe("broken-harness");
      expect(unopened.reason).toContain("declares 1 tool (doubled)");
    },
    240_000,
  );
});

describe("a harness's programs, checked against the container", () => {
  const head = (...bytes: number[]) => Buffer.from(bytes);
  const elf = (machine: number) => {
    const bytes = Buffer.alloc(20);
    bytes.writeUInt32BE(0x7f_45_4c_46, 0);
    bytes.writeUInt16LE(machine, 18);
    return bytes;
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
    expect(foreignHead(head(0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0, 0, 0x01), mac)).toBeNull();
    expect(
      foreignHead(head(0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0, 0, 0x01), {
        name: "an Intel Mac",
        mac: true,
        machine: 62,
        roots: null,
      }),
    ).toBe("a Mach-O binary for another architecture");
    expect(foreignHead(elf(183), mac)).toBe("an ELF binary for machine 183");
    expect(foreignHead(readFileSync(capturedExecPath).subarray(0, 128), HERE)).toBeNull();
  });

  it("refuses a tool tree holding foreign programs by path, and passes one the container runs", async () => {
    const tree = join(root, "programs");
    mkdirSync(join(tree, "venv", "bin"), { recursive: true });
    writeFileSync(join(tree, "fine"), "#!/bin/sh\necho ok\n");
    writeFileSync(join(tree, "linux"), elf(62));
    symlinkSync("fine", join(tree, "venv", "bin", "sh"));
    symlinkSync("bin", join(tree, "venv", "lib64"));
    await foreignPrograms(tree);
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

  it("leaves no mount behind when a bundle fails, so the next attempt is not refused as made", async () => {
    const into = join(root, "mount-failed");
    const missing = { campaign: join(root, "no-campaign", "log.jsonl") };
    const why = async () => bundleArm(into, missing).then(() => "made", errorMessage);
    expect(await why()).not.toContain("there already");
    expect(existsSync(into)).toBe(false);
    expect(await why()).not.toContain("there already");
  });
});

describe("a harness tree staged for a benchmark rollout", () => {
  it("installs a tree into a task's workspace with its links as links, its modes and nothing it generates", () => {
    const tree = join(root, "linked-tree");
    const toolchain = join(tree, "scripts", "toolchain");
    mkdirSync(join(toolchain, "bin"), { recursive: true });
    mkdirSync(join(toolchain, "lib", "pkg", "__pycache__"), { recursive: true });
    mkdirSync(join(tree, ".claude"), { recursive: true });
    writeFileSync(join(tree, "CLAUDE.md"), "# Guide\n");
    writeFileSync(join(toolchain, "bin", "python3"), "#!/bin/sh\necho own\n", { mode: 0o755 });
    writeFileSync(join(toolchain, "lib", "pkg", "mod.py"), "X = 1\n");
    writeFileSync(join(toolchain, "lib", "pkg", "__pycache__", "mod.pyc"), "compiled");
    writeFileSync(join(tree, ".claude", "settings.json"), '{"hooks": "of the tree"}\n');
    symlinkSync("python3", join(toolchain, "bin", "python"));
    symlinkSync("lib", join(toolchain, "lib64"));
    symlinkSync("/nowhere/python3.14", join(toolchain, "bin", "python3.14"));
    const workspace = join(root, "linked-workspace");
    mkdirSync(join(workspace, "task"), { recursive: true });
    writeFileSync(join(workspace, "task", "prompt.md"), "the task\n");
    installTree(tree, workspace);
    const content = (dir: string) => treeContent(dir).filter(({ path }) => !path.includes("__pycache__"));
    expect(content(join(workspace, "scripts"))).toStrictEqual(content(join(tree, "scripts")));
    expect(treeContent(join(workspace, "scripts")).some(({ path }) => path.includes("__pycache__"))).toBe(
      false,
    );
    expect(readFileSync(join(workspace, "scripts", "toolchain", "lib64", "pkg", "mod.py"), "utf8")).toBe(
      "X = 1\n",
    );
    expect(readFileSync(join(workspace, "task", "prompt.md"), "utf8")).toBe("the task\n");
    expect(readFileSync(join(workspace, ".claude", "settings.json"), "utf8")).toBe("{}\n");
    expect(readFileSync(join(workspace, "CLAUDE.md"), "utf8")).toBe("# Guide\n");
  });

  it("refuses a pi tree whose own python3 cannot start here, and counts what one that starts imports with prepended PATH", async () => {
    const tree = (name: string, launcher: string, fine = "X = 1\n") => {
      const dir = join(root, name);
      const site = join(dir, "harness", ".toolchain", "lib", "python3.99", "site-packages");
      mkdirSync(join(dir, "harness", ".toolchain", "bin"), { recursive: true });
      mkdirSync(join(site, "fine-1.0.dist-info"), { recursive: true });
      writeFileSync(join(dir, "harness", ".toolchain", "bin", "python3"), launcher, { mode: 0o755 });
      writeFileSync(join(site, "fine.py"), fine);
      writeFileSync(join(site, "broken.py"), "import a_module_no_machine_has\n");
      writeFileSync(join(site, "fine-1.0.dist-info", "RECORD"), "fine.py,,\nbroken.py,,\n");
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
      'import os\nassert os.environ["PATH"].split(":")[0].endswith("harness/.toolchain/bin")\nassert "ANA_HOST_SECRET_MARKER" not in os.environ\n',
    );
    expect(await ownPython(taken, { ...env, ANA_HOST_SECRET_MARKER: "secret" })).toMatch(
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
  const pilot: Claude = {
    bin: "claude",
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
    const fullResult: JsonObject = {
      model: "claude/claude-opus-5-5",
      effort: "high",
      sandboxed: true,
      ...result,
    };
    writeFileSync(join(attempt.logs, RESULT_FILE), capturedJsonStringify(fullResult));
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
    expect(() => read("unsandboxed", { ending: "submitted", turns: 2, sandboxed: false })).toThrow(
      /without OS sandbox isolation/u,
    );
  });

  it("rolls any agent as it rolls Claude Code: a delivery, a second attempt after none, none after a spent budget", async () => {
    const [store, task, tree] = [join(root, "pi-store"), "g/task1", join(root, "pi-no-tree")];
    mkdirSync(join(store, task, "task_folder"), { recursive: true });
    mkdirSync(tree);
    const rolled = async (label: string, script: string, endings: readonly string[]) => {
      let attempts = 0;
      const agent: Agent = {
        stage: (_tree, workspace) => writeFileSync(join(workspace, "staged"), "by the agent\n"),
        argv: () => ["/bin/sh", "-c", script],
        seen: () => {
          attempts += 1;
          return { turns: 3, subtype: endings[attempts - 1] ?? "None", tools: 2, costUsd: 0.25 };
        },
      };
      const env = { PATH: runtimeProcess.env.PATH ?? "" };
      const billed = await rollout({ store, task, label }, tree, { ...pilot, timeoutS: 30, env }, agent);
      const log = readdirSync(join(store, ".harness2-logs")).find((file) => file.includes(`_${label}_`));
      return {
        attempts,
        billed,
        log: readFileSync(join(store, ".harness2-logs", log ?? ""), "utf8"),
        delivered: join(store, task, "model_output", label),
      };
    };
    const made = await rolled("made", "cat staged > output/report.md", ["success"]);
    expect(made).toMatchObject({ attempts: 1, billed: 0.25 });
    expect(readFileSync(join(made.delivered, "report.md"), "utf8")).toBe("by the agent\n");
    expect(made.log).toContain("attempt 1: rc=0 result=success turns=3 tools=2 cost_usd=0.2500");
    const none = await rolled("none", "true", [REFUSED, "None"]);
    expect(none).toMatchObject({ attempts: 3, billed: 0.75 });
    expect(none.log).toContain("NO OUTPUT");
    expect(existsSync(none.delivered)).toBe(false);
    expect((await rolled("spent", "true", ["error_max_budget_usd"])).attempts).toBe(1);
    const partial = await rolled("partial", "echo draft > output/draft.md", [REFUSED, "success"]);
    expect(partial.attempts).toBe(2);
    expect(readFileSync(join(partial.delivered, "draft.md"), "utf8")).toBe("draft\n");
    const replaced = await rolled("partial", "echo final > output/final.md", ["success"]);
    expect(existsSync(join(replaced.delivered, "draft.md"))).toBe(false);
    expect(readFileSync(join(replaced.delivered, "final.md"), "utf8")).toBe("final\n");
    const refusedAll = await rolled("refused-all", "echo bad > output/bad.md", [REFUSED, REFUSED]);
    expect(refusedAll.attempts).toBe(2);
    expect(existsSync(refusedAll.delivered)).toBe(false);
  });

  it("lists a campaign harness's tools and finds its program before any rollout, and starts none without the word", async () => {
    const SCORE = new URL("../studies/harness2/score.ts", import.meta.url).pathname;
    const made = await campaign("on-pi", () => undefined, MARKED);
    const place = join(root, "pi-whole");
    const [jb, out, task] = [join(place, "jb"), join(place, "out"), "alpha/task1"];
    mkdirSync(join(jb, "dataset", "main", task, "task_folder"), { recursive: true });
    writeFileSync(join(jb, "dataset", "main", task, "task_folder", "TASK_INSTRUCTIONS.txt"), "Report.");
    writeFileSync(join(jb, "dataset", "main", task, "RUBRICS.json"), '[{"rubric":"r","weight":10}]');
    for (const dir of [join(jb, "eval"), join(jb, ".venv", "bin"), join(place, "tmp")]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(jb, "eval", "judge.py"), "# a stand-in that nothing here runs\n");
    writeFileSync(join(jb, ".venv", "bin", "python"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const score = (...args: string[]) =>
      runSync(
        [capturedExecPath, SCORE, "score", ...args, "--out", out, "--jb", jb, "--tasks", task].concat(
          "--api-base",
          "http://127.0.0.1:9/v1",
        ),
        { env: { ...runtimeProcess.env, TMPDIR: join(place, "tmp") }, timeout: 120_000 },
      );
    const arm = ["--arm", `pi:${made.log}`, "--harness", made.child, "--name", "pi-tooled"];
    const dry = score(...arm, "--dry-run");
    const told = decodeOutput(dry.stdout);
    expect(decodeOutput(dry.stderr)).toBe("");
    expect(dry.exitCode).toBe(0);
    expect(told).toContain("on pi-durable, inside the harness itself");
    expect(told).toMatch(/pi-solve: tools \["bash","submit"\]; 1 installed programs: \S+\/bin\/mark/u);
    const tree = join(out, "trees", "pi-tooled");
    const inlineDry = score("--arm", `pi:${made.log}@${made.child}`, "--name", "pi-inline", "--dry-run");
    expect(inlineDry.exitCode).toBe(0);
    expect(decodeOutput(inlineDry.stdout)).toMatch(/1 installed programs: \S+\/bin\/mark/u);
    const treeDry = score("--arm", `pi:tree:${tree}`, "--name", "pi-reused", "--dry-run");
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
      "--dry-run",
    );
    expect(progDry.exitCode).toBe(0);
    const progExport = parseJsonAs<{ toolchainDigest: string }>(
      readFileSync(join(out, "trees", "pi-programs", "export.json"), "utf8"),
    );
    expect(progExport.toolchainDigest).toBe(exported.toolchainDigest);
    mkdirSync(join(out, "judged", "pi-tooled"), { recursive: true });
    writeFileSync(join(out, "judged", "pi-tooled", "other__task1.json"), "null\n");
    const corrupt = score(...arm, "--dry-run");
    expect(corrupt.exitCode).not.toBe(0);
    expect(decodeOutput(corrupt.stderr)).toContain("corrupt or incomplete judged record");
    writeFileSync(
      join(out, "judged", "pi-tooled", "other__task1.json"),
      `${capturedJsonStringify({
        arm: "pi-tooled",
        harness: made.child,
        task: "other/task1",
        runtime: "pi-durable",
        judgeEffort: "low",
        rubricHash: "c".repeat(64),
        delivered: true,
        peeked: [],
        cut: [],
        points: 10,
        total: 20,
        solveUsd: 8,
        judgeUsd: 5,
      })}\n`,
    );
    const mixed = score(...arm, "--dry-run");
    expect(mixed.exitCode).not.toBe(0);
    expect(decodeOutput(mixed.stderr)).toContain("instead of mixing conditions");
    const unlockedResume = score(...arm, "--judge-effort", "low", "--dry-run");
    expect(unlockedResume.exitCode).not.toBe(0);
    expect(decodeOutput(unlockedResume.stderr)).toContain("no condition lock");
    mkdirSync(join(out, "judged-meta"), { recursive: true });
    const otherOut = join(out, "dataset", "other", "task1", "model_output", "pi-tooled__other__task1");
    const otherEval = join(out, "dataset", "other", "task1", "eval_result", "eval_pi-tooled__other__task1");
    mkdirSync(otherOut, { recursive: true });
    mkdirSync(otherEval, { recursive: true });
    writeFileSync(join(otherOut, "report.md"), "ok\n");
    const otherJudgeFile = join(otherEval, "claude-opus-5-5_judge.json");
    writeFileSync(
      otherJudgeFile,
      `${capturedJsonStringify({
        total_score: 10,
        max_score: 20,
        total_count: 1,
        rubrics: [{ index: 0, weight: 20, result: { score: 10, criteria_passed: 1, criteria_count: 2 } }],
      })}\n`,
    );
    writeFileSync(
      join(otherEval, "judge-meta.json"),
      `${capturedJsonStringify({
        outputDigest: hashJsonValue(treeContent(otherOut)),
        detailsDigest: sha256OfFile(otherJudgeFile),
        rubricHash: "c".repeat(64),
        judgeHash: judgeHashOf(jb),
        effort: "low",
        cap: 200_000,
        peeked: [],
        cut: [],
      })}\n`,
    );
    const headCommit = decodeOutput(runSync(["git", "rev-parse", "--short", "HEAD"]).stdout).trim();
    writeFileSync(
      join(out, "judged-meta", "pi-tooled.condition.json"),
      `${capturedJsonStringify({
        arm: "pi-tooled",
        harness: made.child,
        condition: "pi-durable, judged at low",
        cap: 200_000,
        scorerCommit: headCommit,
        judgeHash: judgeHashOf(jb),
        rubrics: { "other/task1": "c".repeat(64) },
        inputs: { "other/task1": "d".repeat(64) },
      })}\n`,
    );
    const capped = score(...arm, "--judge-effort", "low", "--max-usd", "10", "--yes");
    expect(capped.exitCode).not.toBe(0);
    expect(decodeOutput(capped.stdout)).toContain(
      "recorded spend $13.00 already exceeds --max-usd $10.00; stopping",
    );
    const nearCap = score(...arm, "--judge-effort", "low", "--max-usd", "30", "--yes");
    expect(nearCap.exitCode).not.toBe(0);
    expect(decodeOutput(nearCap.stdout)).toContain(
      "two-arm spend admission bound $30.00 would be exceeded ($13.00 spent + $35.00 reserved",
    );
    const solveOnlyCap = score(...arm, "--judge-effort", "low", "--max-usd", "15", "--solve-only", "--yes");
    expect(solveOnlyCap.exitCode).not.toBe(0);
    expect(decodeOutput(solveOnlyCap.stdout)).toContain(
      "two-arm spend admission bound $15.00 would be exceeded ($13.00 spent + $10.00 reserved",
    );
    const selfPeer = score(...arm, "--judge-effort", "low", "--peer", "pi-tooled", "--dry-run");
    expect(selfPeer.exitCode).not.toBe(0);
    expect(decodeOutput(selfPeer.stderr)).toContain("--peer must name the paired counter-arm");
    const piRubrics = score(
      ...arm,
      "--rubrics",
      join(jb, "dataset", "main", task, "RUBRICS.json"),
      "--dry-run",
    );
    expect(piRubrics.exitCode).not.toBe(0);
    expect(decodeOutput(piRubrics.stderr)).toContain("--rubrics applies only to again:");
    const missingLog = score(...arm, "--judge-effort", "low", "--max-usd", "250", "--yes");
    expect(missingLog.exitCode).not.toBe(0);
    expect(decodeOutput(missingLog.stderr)).toContain("--max-usd requires --judge-log");
    rmSync(join(out, "judged", "pi-tooled"), { recursive: true, force: true });
    rmSync(join(out, "judged-meta"), { recursive: true, force: true });
    rmSync(otherOut, { recursive: true, force: true });
    rmSync(otherEval, { recursive: true, force: true });
    const logDir = join(out, "dataset", ".harness2-logs");
    mkdirSync(logDir, { recursive: true });
    const orphanOther = join(logDir, "hevo_other_task2_pi-tooled__other__task2_20261213_000000.log");
    writeFileSync(
      orphanOther,
      "[00:00:01] attempt 1: rc=0 result=success turns=3 tools=2 cost_usd=4.50\n[00:00:02] output -> ok\n",
    );
    const unpinnedOther = score(...arm, "--effort", "medium", "--dry-run");
    expect(unpinnedOther.exitCode).not.toBe(0);
    expect(decodeOutput(unpinnedOther.stderr)).toContain("no condition lock");
    rmSync(orphanOther, { force: true });
    const unrelatedLog = join(
      logDir,
      `hevo_${task.replace("/", "_")}_old_pi-tooled__${task.replace("/", "__")}_20261213_000000.log`,
    );
    writeFileSync(
      unrelatedLog,
      "[00:00:01] attempt 1: rc=0 result=success turns=3 tools=2 cost_usd=99.00\n[00:00:02] output -> ok\n",
    );
    expect(score(...arm, "--dry-run").exitCode).toBe(0);
    rmSync(unrelatedLog, { force: true });
    const orphanLog = join(
      logDir,
      `hevo_${task.replace("/", "_")}_pi-tooled__${task.replace("/", "__")}_20261213_000000.log`,
    );
    writeFileSync(
      orphanLog,
      "[00:00:01] attempt 1: rc=0 result=success turns=3 tools=2 cost_usd=4.50\n[00:00:02] output -> ok\n",
    );
    mkdirSync(join(out, "judged-meta"), { recursive: true });
    writeFileSync(
      join(out, "judged-meta", "pi-tooled.condition.json"),
      `${capturedJsonStringify({
        arm: "pi-tooled",
        harness: made.child,
        condition: "pi-durable",
        cap: 200_000,
      })}\n`,
    );
    const relabelled = score(...arm, "--effort", "medium", "--dry-run");
    expect(relabelled.exitCode).not.toBe(0);
    expect(decodeOutput(relabelled.stderr)).toContain("locked to 'pi-durable'");
    const unjudgedCap = score(...arm, "--max-usd", "4", "--solve-only", "--yes");
    expect(unjudgedCap.exitCode).not.toBe(0);
    expect(decodeOutput(unjudgedCap.stdout)).toContain(
      "recorded spend $4.50 already exceeds --max-usd $4.00; stopping",
    );
    mkdirSync(join(out, "judged", "base-pi-tooled"), { recursive: true });
    mkdirSync(join(out, "judged", "starter-pi-tooled"), { recursive: true });
    writeFileSync(
      join(out, "judged", "base-pi-tooled", "other__task1.json"),
      `${capturedJsonStringify({
        arm: "base-pi-tooled",
        harness: "",
        task: "other/task1",
        runtime: "pi-durable",
        delivered: true,
        points: 10,
        total: 20,
        solveUsd: 1.5,
        judgeUsd: 1,
      })}\n`,
    );
    writeFileSync(
      join(out, "judged", "starter-pi-tooled", "other__task1.json"),
      `${capturedJsonStringify({
        arm: "starter-pi-tooled",
        harness: "",
        task: "other/task1",
        runtime: "pi-durable",
        delivered: true,
        points: 10,
        total: 20,
        solveUsd: 50,
        judgeUsd: 50,
      })}\n`,
    );
    writeFileSync(
      join(out, "judged-meta", "pi-tooled.spend.jsonl"),
      `${capturedJsonStringify({ at: "2026-12-13T00:00:00Z", task: "other/task1", usd: 2 })}\n`,
    );
    const symmetricPairCap = score(
      ...arm,
      "--peer",
      "base-pi-tooled",
      "--max-usd",
      "8",
      "--solve-only",
      "--yes",
    );
    expect(symmetricPairCap.exitCode).not.toBe(0);
    expect(decodeOutput(symmetricPairCap.stdout)).toContain(
      "recorded spend $9.00 already exceeds --max-usd $8.00; stopping",
    );
    rmSync(join(out, "judged", "base-pi-tooled"), { recursive: true, force: true });
    rmSync(join(out, "judged", "starter-pi-tooled"), { recursive: true, force: true });
    rmSync(join(out, "judged-meta"), { recursive: true, force: true });
    rmSync(orphanLog, { force: true });
    const wrongDigestReuse = score(
      "--arm",
      `pi:${made.log}`,
      "--harness",
      "starter",
      "--name",
      "pi-tooled",
      "--dry-run",
    );
    expect(wrongDigestReuse.exitCode).not.toBe(0);
    expect(decodeOutput(wrongDigestReuse.stderr)).toContain("not requested");
    const buildMeta = parseJsonAs<{ of: string }>(readFileSync(`${tree}.build.json`, "utf8"));
    expect(buildMeta.of).toBe("on-pi");
    const wrongBaseReuse = score("--arm", "pi:base", "--name", "pi-tooled", "--dry-run");
    expect(wrongBaseReuse.exitCode).not.toBe(0);
    expect(decodeOutput(wrongBaseReuse.stderr)).toContain("does not hold a pi:base export");
    const badTrail = score("--arm", "pi:base", "--name", "foo_", "--dry-run");
    expect(badTrail.exitCode).not.toBe(0);
    expect(decodeOutput(badTrail.stderr)).toContain("plain label");
    const badPrefixBuilt = score("--arm", `pi:${made.log}`, "--name", "base-built", "--dry-run");
    expect(badPrefixBuilt.exitCode).not.toBe(0);
    expect(decodeOutput(badPrefixBuilt.stderr)).toContain("reserved baseline prefix");
    const badPrefixTree = score("--arm", `pi:tree:${tree}`, "--name", "base-sneaky", "--dry-run");
    expect(badPrefixTree.exitCode).not.toBe(0);
    expect(decodeOutput(badPrefixTree.stderr)).toContain("reserved baseline prefix");
    const dupTaskDry = runSync(
      [
        capturedExecPath,
        SCORE,
        "score",
        ...arm,
        "--out",
        out,
        "--jb",
        jb,
        "--tasks",
        `${task},${task}`,
        "--api-base",
        "http://127.0.0.1:9/v1",
        "--dry-run",
      ],
      { env: { ...runtimeProcess.env, TMPDIR: join(place, "tmp") }, timeout: 120_000 },
    );
    expect(dupTaskDry.exitCode).not.toBe(0);
    expect(decodeOutput(dupTaskDry.stderr)).toContain("duplicate tasks");
    const pycacheDir = join(tree, "harness", TOOL_TREE_DIR, "bin", "__pycache__");
    mkdirSync(pycacheDir, { recursive: true });
    writeFileSync(join(pycacheDir, "mod.cpython-312.pyc"), "bytecode");
    expect(score(...arm, "--dry-run").exitCode).not.toBe(0);
    rmSync(pycacheDir, { recursive: true, force: true });
    const pycacheBinDir = join(tree, "harness", TOOL_TREE_DIR, "__pycache__", "bin");
    mkdirSync(pycacheBinDir, { recursive: true });
    writeFileSync(join(pycacheBinDir, "python3"), "#!/bin/sh\necho hijacked\n");
    expect(toolTreeSearchDirs(join(tree, "harness", TOOL_TREE_DIR))).not.toContain(pycacheBinDir);
    expect(score(...arm, "--dry-run").exitCode).not.toBe(0);
    rmSync(join(tree, "harness", TOOL_TREE_DIR, "__pycache__"), { recursive: true, force: true });
    const standalonePyc = join(tree, "harness", TOOL_TREE_DIR, "bin", "tool.pyc");
    writeFileSync(standalonePyc, "bytecode");
    expect(score(...arm, "--dry-run").exitCode).not.toBe(0);
    rmSync(standalonePyc, { force: true });
    const origBuildJson = readFileSync(`${tree}.build.json`, "utf8");
    writeFileSync(`${tree}.build.json`, '{"of":"other-campaign","usd":1}\n');
    const wrongBuildCamp = score(...arm, "--dry-run");
    expect(wrongBuildCamp.exitCode).not.toBe(0);
    expect(decodeOutput(wrongBuildCamp.stderr)).toContain("build.of=other-campaign");
    const wrongTreeBuild = score("--arm", `pi:tree:${tree}`, "--name", "pi-tree-check", "--dry-run");
    expect(wrongTreeBuild.exitCode).not.toBe(0);
    expect(decodeOutput(wrongTreeBuild.stderr)).toContain("disagrees with export campaign");
    writeFileSync(`${tree}.build.json`, origBuildJson);
    const spoofTree = join(out, "trees", "spoof-bare");
    mkdirSync(join(spoofTree, "harness"), { recursive: true });
    writeBare(join(spoofTree, "harness"));
    writeFileSync(
      join(spoofTree, "export.json"),
      capturedJsonStringify({
        harness: "d".repeat(64),
        mode: "pi",
        campaign: "spoof-camp",
        toolchain: null,
        exportDigest: harnessExportDigest(join(spoofTree, "harness")),
      }),
    );
    writeFileSync(`${spoofTree}.build.json`, '{"of":"spoof-camp","usd":0}\n');
    const spoofed = score("--arm", `pi:tree:${spoofTree}`, "--name", "pi-spoof", "--dry-run");
    expect(spoofed.exitCode).not.toBe(0);
    expect(decodeOutput(spoofed.stderr)).toContain("disagrees with export.json");
    const markPath = join(tree, "harness", TOOL_TREE_DIR, "bin", "mark");
    const origMark = readFileSync(markPath, "utf8");
    writeFileSync(markPath, `${origMark}# tampered\n`);
    const tampered = score(...arm, "--dry-run");
    expect(tampered.exitCode).not.toBe(0);
    expect(decodeOutput(tampered.stderr)).toContain("modified after export");
    const origExportJson = readFileSync(join(tree, "export.json"), "utf8");
    const parsedExport = parseJsonAs<{
      harness: string;
      mode: string;
      campaign: string | null;
      toolchain: string | null;
    }>(origExportJson);
    writeFileSync(
      join(tree, "export.json"),
      `${capturedJsonStringify(
        {
          harness: parsedExport.harness,
          mode: parsedExport.mode,
          campaign: parsedExport.campaign,
          toolchain: parsedExport.toolchain,
        },
        null,
        2,
      )}\n`,
    );
    const tamperedLegacy = score(...arm, "--dry-run");
    expect(tamperedLegacy.exitCode).not.toBe(0);
    expect(decodeOutput(tamperedLegacy.stderr)).toContain("modified after export");
    writeFileSync(join(tree, "export.json"), origExportJson);
    writeFileSync(markPath, origMark);
    mkdirSync(join(out, "judged-meta"), { recursive: true });
    writeFileSync(
      join(out, "judged-meta", "pi-tooled.condition.json"),
      `${capturedJsonStringify({
        arm: "pi-tooled",
        harness: made.child,
        condition: "pi-durable",
        cap: 200_000,
        peer: "base-pi-tooled",
      })}\n`,
    );
    const contradictPeer = score(
      "--arm",
      "pi:base",
      "--name",
      "base-pi-tooled",
      "--peer",
      "unrelated-arm",
      "--dry-run",
    );
    expect(contradictPeer.exitCode).not.toBe(0);
    expect(decodeOutput(contradictPeer.stderr)).toContain("excludes existing paired arm");
    const resOut = mkdtempSync(join(tmpdir(), "ana-reserve-"));
    try {
      mkdirSync(join(resOut, "judged-meta"), { recursive: true });
      writeFileSync(
        join(resOut, "judged-meta", "arm-a.spend.jsonl"),
        `${capturedJsonStringify({ at: "2026-12-13T00:00:00Z", task: "t/1", usd: 240 })}\n`,
      );
      const solvePlan = () => ({ alreadyJudged: false, needsSolve: true, needsJudge: false });
      const first = reserveTaskSpend({
        out: resOut,
        armName: "arm-a",
        peer: "base-arm-a",
        task: "t/2",
        maxUsd: 250,
        solveBudgetUsd: 5,
        hasShimLog: true,
        plan: solvePlan,
      });
      expect(first.refusal).toBeNull();
      expect(() =>
        reserveTaskSpend({
          out: resOut,
          armName: "arm-a",
          peer: "base-arm-a",
          task: "t/2",
          maxUsd: null,
          solveBudgetUsd: 5,
          hasShimLog: true,
          plan: solvePlan,
        }),
      ).toThrow(/already in progress/u);
      const second = reserveTaskSpend({
        out: resOut,
        armName: "base-arm-a",
        peer: "arm-a",
        task: "t/2",
        maxUsd: 250,
        solveBudgetUsd: 5,
        hasShimLog: true,
        plan: solvePlan,
      });
      expect(second.refusal).toContain("would be exceeded ($250.00 spent + $10.00 reserved");
      first.release();
      const third = reserveTaskSpend({
        out: resOut,
        armName: "base-arm-a",
        peer: "arm-a",
        task: "t/2",
        maxUsd: 250,
        solveBudgetUsd: 5,
        hasShimLog: true,
        plan: solvePlan,
      });
      expect(third.refusal).toBeNull();
      third.release();
      mkdirSync(join(resOut, "judged-meta", "reservations"), { recursive: true });
      const deadRes = join(resOut, "judged-meta", "reservations", "arm-a__t__3.json");
      writeFileSync(
        deadRes,
        `${capturedJsonStringify({ pid: 999_999, arm: "arm-a", task: "t/3", usd: 25 })}\n`,
      );
      const unrelated = reserveTaskSpend({
        out: resOut,
        armName: "solo-other",
        peer: undefined,
        task: "t/1",
        maxUsd: 250,
        solveBudgetUsd: 5,
        hasShimLog: true,
        plan: solvePlan,
      });
      expect(unrelated.refusal).toBeNull();
      unrelated.release();
      expect(existsSync(deadRes)).toBe(true);
      expect(() =>
        reserveTaskSpend({
          out: resOut,
          armName: "arm-a",
          peer: "base-arm-a",
          task: "t/2",
          maxUsd: 250,
          solveBudgetUsd: 5,
          hasShimLog: true,
          plan: solvePlan,
        }),
      ).toThrow(/needs reconciliation/u);
      rmSync(deadRes, { force: true });
      const rubDefault = join(resOut, "default.json");
      const rubCustom = join(resOut, "custom.json");
      writeFileSync(rubDefault, '{"rubrics":[{"rubric":"a"}]}\n');
      writeFileSync(rubCustom, '{"rubrics":[{"rubric":"b"}]}\n');
      const lockForDefault = {
        out: resOut,
        armName: "arm-default",
        harness: "h",
        expectedCondition: "claude-code",
        cap: 200_000,
        peer: "peer-b",
        tasks: ["t/1"],
        rubricHashes: { "t/1": rubricHashOf(rubDefault) },
      };
      const atomicRes = reserveTaskSpend({
        out: resOut,
        armName: "arm-default",
        peer: "peer-b",
        task: "t/1",
        maxUsd: 60,
        solveBudgetUsd: 5,
        hasShimLog: true,
        lock: lockForDefault,
        plan: solvePlan,
      });
      expect(atomicRes.refusal).toBeNull();
      expect(() =>
        reserveTaskSpend({
          out: resOut,
          armName: "arm-c",
          peer: "peer-b",
          task: "t/1",
          maxUsd: 60,
          solveBudgetUsd: 5,
          hasShimLog: true,
          plan: solvePlan,
        }),
      ).toThrow(/conflicts with 'arm-default'/u);
      atomicRes.release();
      persistArmConditionLock(lockForDefault);
      expect(() =>
        assertArmCondition({
          out: resOut,
          store: join(resOut, "dataset"),
          armName: "arm-default",
          harness: "h",
          tasks: ["t/1"],
          expectedCondition: "claude-code",
          cap: 200_000,
          peer: "peer-b",
          rubricHashes: { "t/1": rubricHashOf(rubCustom) },
          hasOwnRollout: false,
          pi: false,
        }),
      ).toThrow(/locked to a different rubrics file/u);
      expect(() =>
        assertArmCondition({
          out: resOut,
          store: join(resOut, "dataset"),
          armName: "arm-c",
          harness: "h",
          tasks: ["t/1"],
          expectedCondition: "claude-code",
          cap: 200_000,
          peer: "peer-b",
          rubricHashes: { "t/1": rubricHashOf(rubDefault) },
          hasOwnRollout: false,
          pi: false,
        }),
      ).toThrow(/conflicts with 'arm-default'/u);
      const corruptLock = join(resOut, "judged-meta", "corrupt-opt.condition.json");
      writeFileSync(
        corruptLock,
        '{"arm":"corrupt-opt","harness":"h","condition":"claude-code","cap":200000,"scorerCommit":42,"peer":[]}\n',
      );
      expect(() => readConditionLock(corruptLock)).toThrow(/corrupt arm condition lock/u);
      rmSync(corruptLock, { force: true });
      mkdirSync(join(resOut, "dataset", ".harness2-logs"), { recursive: true });
      writeFileSync(
        join(resOut, "dataset", ".harness2-logs", "hevo_t_1_arm-badcost__t__1_20261213_000000.log"),
        "[00:00:01] attempt 1: rc=0 result=success turns=1 tools=0 cost_usd=unknown\n",
      );
      expect(() =>
        reserveTaskSpend({
          out: resOut,
          armName: "arm-badcost",
          peer: undefined,
          task: "t/2",
          maxUsd: 10,
          solveBudgetUsd: 5,
          hasShimLog: true,
          plan: solvePlan,
        }),
      ).toThrow(/unknown, malformed, or incomplete attempt cost/u);
      writeFileSync(
        join(resOut, "judged-meta", "arm-neg.spend.jsonl"),
        '{"at":"2026-12-13T00:00:00Z","task":"t/1","usd":-5}\n',
      );
      expect(() =>
        reserveTaskSpend({
          out: resOut,
          armName: "arm-neg",
          peer: undefined,
          task: "t/2",
          maxUsd: 10,
          solveBudgetUsd: 5,
          hasShimLog: true,
          plan: solvePlan,
        }),
      ).toThrow(/unknown or negative judge spend/u);
      expect(fair(JOBBENCH_TASKS)).toEqual([...JOBBENCH_FAIR_TASKS]);
    } finally {
      rmSync(resOut, { recursive: true, force: true });
    }
    rmSync(join(out, "judged-meta"), { recursive: true, force: true });
    writeFileSync(join(out, "judged", "pi-tooled.spend.jsonl"), '{"task":"alpha/task1","usd":10}\n');
    const legacyMeta = score(...arm, "--dry-run");
    expect(legacyMeta.exitCode).not.toBe(0);
    expect(decodeOutput(legacyMeta.stderr)).toContain("legacy metadata sits inside judged/");
    rmSync(join(out, "judged", "pi-tooled.spend.jsonl"), { force: true });
    const againOut = join(out, "dataset", task, "model_output", `again-arm__${task.replace("/", "__")}`);
    mkdirSync(againOut, { recursive: true });
    writeFileSync(join(againOut, "deliverable.txt"), "ok\n");
    const rubA = join(place, "rub-a.json");
    const rubB = join(place, "rub-b.json");
    writeFileSync(rubA, '{"rubrics":[{"rubric":"a","weight":10}]}\n');
    writeFileSync(rubB, '{"rubrics":[{"rubric":"b","weight":10}]}\n');
    mkdirSync(join(out, "judged-meta"), { recursive: true });
    writeFileSync(
      join(out, "judged-meta", "again-arm.condition.json"),
      `${capturedJsonStringify({
        arm: "again-arm",
        harness: "again:pi-tooled",
        condition: "claude-code, cap 250000",
        cap: 250_000,
        judgeHash: judgeHashOf(jb),
        rubrics: { [task]: new Bun.CryptoHasher("sha256").update(readFileSync(rubA)).digest("hex") },
      })}\n`,
    );
    const badCap = score(
      "--arm",
      "again:pi-tooled",
      "--name",
      "again-arm",
      "--cap",
      "300000",
      "--rubrics",
      rubA,
      "--dry-run",
    );
    expect(badCap.exitCode).not.toBe(0);
    expect(decodeOutput(badCap.stderr)).toContain("locked to cap 250000");
    const badRubric = score(
      "--arm",
      "again:pi-tooled",
      "--name",
      "again-arm",
      "--cap",
      "250000",
      "--rubrics",
      rubB,
      "--dry-run",
    );
    expect(badRubric.exitCode).not.toBe(0);
    expect(decodeOutput(badRubric.stderr)).toContain("locked to a different rubrics file");
    rmSync(join(out, "judged-meta"), { recursive: true, force: true });
    rmSync(join(out, "dataset", task, "model_output"), { recursive: true, force: true });
    const remoteReuse = ["--arm", "pi:on-pi", "--harness", made.child, "--name", "pi-tooled"];
    expect(score(...remoteReuse, "--dry-run").exitCode).toBe(0);
    const wrongCampaignReuse = ["--arm", `pi:${join(place, "no-campaign")}`, "--name", "pi-tooled"];
    expect(score(...wrongCampaignReuse, "--dry-run").exitCode).not.toBe(0);
    renameSync(`${tree}.build.json`, `${tree}.build.kept`);
    expect(score(...remoteReuse, "--dry-run").exitCode).not.toBe(0);
    renameSync(`${tree}.build.kept`, `${tree}.build.json`);
    const readExport = (name: string) =>
      parseJsonAs<{ mode: string; toolchain: string | null }>(
        readFileSync(join(out, "trees", name, "export.json"), "utf8"),
      );
    const piStarter = ["--arm", "pi:starter", "--name", "pi-bare"];
    expect(score(...piStarter, "--dry-run").exitCode).toBe(0);
    expect(readExport("pi-bare")).toMatchObject({ mode: "pi", toolchain: null });
    expect(score(...piStarter, "--dry-run").exitCode).toBe(0);
    expect(score("--arm", "pi:base", "--name", "base-pi-tooled", "--dry-run").exitCode).toBe(0);
    const bareSpec = join(out, "trees", "base-pi-tooled", "harness", "agent", "tools-spec.json");
    writeFileSync(bareSpec, '{"presets":["read"],"tools":[]}\n');
    const tamperedBare = score("--arm", "pi:base", "--name", "base-pi-tooled", "--dry-run");
    expect(tamperedBare.exitCode).not.toBe(0);
    expect(decodeOutput(tamperedBare.stderr)).toContain("does not hold a pi:base export");
    rmSync(bareSpec, { force: true });
    mkdirSync(join(out, "judged", "base-pi-tooled"), { recursive: true });
    const undelivPath = join(out, "judged", "base-pi-tooled", `${task.replace("/", "__")}.json`);
    writeFileSync(
      undelivPath,
      `${capturedJsonStringify({
        arm: "base-pi-tooled",
        harness: "08079533f10dda3b8549a83156564a84807126753349a7a2ea49d95d20c4c2e5",
        task,
        runtime: "pi-durable",
        delivered: false,
        points: 0,
        total: 10,
      })}\n`,
    );
    const undelivDry = score("--arm", "pi:base", "--name", "base-pi-tooled", "--dry-run");
    expect(undelivDry.exitCode).not.toBe(0);
    expect(decodeOutput(undelivDry.stderr)).toContain("existing judged record is undelivered");
    const builtBadPeer = score(...arm, "--peer", "unrelated-arm", "--dry-run");
    expect(builtBadPeer.exitCode).not.toBe(0);
    expect(decodeOutput(builtBadPeer.stderr)).toContain("excludes existing paired arm");
    rmSync(join(out, "judged", "base-pi-tooled"), { recursive: true, force: true });
    const codexDry = score(
      "--arm",
      "pi:base",
      "--name",
      "base-codex-dry",
      "--solver",
      "openai-codex/gpt-6.2-sol",
      "--effort",
      "high",
      "--dry-run",
    );
    expect(codexDry.exitCode).toBe(0);
    expect(decodeOutput(codexDry.stdout)).toContain("openai-codex/gpt-6.2-sol at high on pi-durable");
    const badSolverArm = score(
      "--arm",
      "base",
      "--name",
      "bad-codex",
      "--solver",
      "openai-codex/gpt-6.2-sol",
      "--dry-run",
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
    mkdirSync(join(staleTree, "harness"), { recursive: true });
    writeFileSync(join(staleTree, "export.json"), `${capturedJsonStringify({ harness: made.child })}\n`);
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
    expect(readdirSync(join(place, "tmp"))).toStrictEqual([]);
  }, 240_000);

  it("strips Host-only from pi-solve prompts, stages harness into logs, and honors ANA_SOLVER_WRAP", async () => {
    const stageCampaign = async (tag: string, guide: string) => {
      const made = await campaign(tag, () => undefined, { ...MARKED, guide });
      const dir = join(root, `${tag}-tree`);
      mkdirSync(join(dir, "harness"), { recursive: true });
      cpSync(join(made.states, made.child), join(dir, "harness"), { recursive: true });
      return dir;
    };
    const dryRun = (tag: string, treeDir: string) => {
      const traj = join(root, `pi-${tag}-${String(runtimeProcess.pid)}.jsonl`);
      const argv = piAgent(pilot).argv({ prompt: "Solve task.", treeDir, workspace: root, traj });
      expect(runSync([...argv, "--dry-run"], { cwd: root }).exitCode).toBe(0);
      const logs = argv[argv.indexOf("--logs") + 1] ?? "";
      return {
        argv,
        result: parseJsonAs<{ ending: string; tools: string[]; prompt: string }>(
          readFileSync(join(logs, RESULT_FILE), "utf8"),
        ),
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
    writeBare(join(bareTree, "harness"));
    const prevWrap = runtimeProcess.env.ANA_SOLVER_WRAP;
    runtimeProcess.env.ANA_SOLVER_WRAP = "/usr/bin/env";
    try {
      const { argv, result } = dryRun("wrap", cleanTree);
      expect(argv[0]).toBe("/usr/bin/env");
      const staged = argv[argv.indexOf("--harness") + 1] ?? "";
      expect(staged).not.toBe(join(cleanTree, "harness"));
      expect(existsSync(join(staged, "agent", "BUILT_AGENTS.md"))).toBe(true);
      expect(result.ending).toBe("dry-run");
      expect(result.tools).toStrictEqual(["bash", "submit"]);
      for (const piece of [
        "<addendum>",
        "<project_context>",
        "Keep general method.",
        "<cwd>",
        "<environment>",
      ]) {
        expect(result.prompt).toContain(piece);
      }
      expect(result.prompt).not.toContain("<tools>");
      expect(result.prompt).not.toContain("<rules>");
      expect(result.prompt).not.toContain("Exam-only rule never shown outside.");
      expect(result.prompt).not.toContain("This task has no input.json, public/ folder, or answer.json");
      expect(dryRun("leaky", leakyTree).result.prompt).toContain(
        "This task has no input.json, public/ folder, or answer.json",
      );
      const bare = dryRun("bare", bareTree).result;
      expect(bare.tools).toStrictEqual(["read", "bash", "edit", "write", "submit"]);
      expect(bare.prompt).toContain("<addendum>");
      expect(bare.prompt).not.toContain("<tools>");
      expect(bare.prompt).not.toContain("<project_context>");
      expect(bare.prompt).not.toContain("This task has no input.json, public/ folder, or answer.json");
    } finally {
      if (prevWrap === undefined) delete runtimeProcess.env.ANA_SOLVER_WRAP;
      else runtimeProcess.env.ANA_SOLVER_WRAP = prevWrap;
    }
  });

  it("strips .toolchain/host/ and legacy campaign adapters on export so only portable programs resolve and run", async () => {
    const scoreScript = join(import.meta.dir, "..", "studies", "harness2", "score.ts");
    const out = join(root, "export-boundary-out");
    const hostSplit = await campaign("export-host-split", () => undefined, {
      ...EXAMPLE_HARNESS,
      guide: `# Operating Guide\n\nRun check-rota.\n\n${HOST_ONLY}\nRun check-task-rota.\n`,
      hostPrograms: { "check-task-rota": "#!/bin/sh\n# reads public/task.json\necho adapter\n" },
    });
    const legacy = await campaign("export-legacy", () => undefined, {
      spec: { presets: ["bash"], tools: [] },
      programs: {
        "ws-scan": "#!/bin/sh\necho portable-scan-ok\n",
        "check-deliverables": "#!/bin/sh\n# reads publicInput and answer-format.json\necho adapter\n",
        "check-answer": "#!/bin/sh\n# reads answer.json\necho adapter\n",
      },
      guide: `# Operating Guide\n\nRun ws-scan.\n\n${HOST_ONLY}\nRun check-deliverables.\n`,
    });
    const linkedDir = join(root, "linked-export");
    writeHarness(linkedDir, {
      spec: { presets: ["bash"], tools: [] },
      programs: { "ws-scan": "#!/bin/sh\necho linked-portable-ok\n" },
      hostPrograms: { "run-host": "#!/bin/sh\necho host\n" },
    });
    mkdirSync(join(linkedDir, TOOL_TREE_DIR, "lib"), { recursive: true });
    mkdirSync(join(linkedDir, TOOL_TREE_DIR, "python"), { recursive: true });
    writeFileSync(join(linkedDir, TOOL_TREE_DIR, "lib", "check_lib.sh"), "#!/bin/sh\ncat answer.json\n", {
      mode: 0o755,
    });
    writeFileSync(join(linkedDir, TOOL_TREE_DIR, "lib", "parse.py"), 'x = open("answer.json").read()\n', {
      mode: 0o644,
    });
    writeFileSync(
      join(linkedDir, TOOL_TREE_DIR, "bin", "analyze"),
      "#!/usr/bin/env python3\nimport argparse\nprint('ok')\n",
      { mode: 0o755 },
    );
    writeFileSync(
      join(linkedDir, TOOL_TREE_DIR, "python", "coupled_release.py"),
      'import json\ndef run(): return json.loads(open("x").read())["study_payload"]\n',
      { mode: 0o644 },
    );
    writeFileSync(
      join(linkedDir, TOOL_TREE_DIR, "bin", "release-shim"),
      '#!/bin/sh\nexec python3 -m python.coupled_release "$@"\n',
      { mode: 0o755 },
    );
    symlinkSync("../lib/check_lib.sh", join(linkedDir, TOOL_TREE_DIR, "bin", "check-link"));
    symlinkSync("../host/run-host", join(linkedDir, TOOL_TREE_DIR, "bin", "host-link"));
    const linkedRemoved = stripHostOnly(linkedDir, ["study_payload"]).removed;
    expect(linkedRemoved).toStrictEqual([
      "bin/check-link",
      "bin/host-link",
      "bin/release-shim",
      "host/run-host",
      "lib/check_lib.sh",
      "lib/parse.py",
      "python/coupled_release.py",
    ]);
    expect(existsSync(join(linkedDir, TOOL_TREE_DIR, "bin", "check-link"))).toBe(false);
    expect(existsSync(join(linkedDir, TOOL_TREE_DIR, "bin", "host-link"))).toBe(false);
    expect(existsSync(join(linkedDir, TOOL_TREE_DIR, "bin", "release-shim"))).toBe(false);
    expect(existsSync(join(linkedDir, TOOL_TREE_DIR, "python", "coupled_release.py"))).toBe(false);
    expect(existsSync(join(linkedDir, TOOL_TREE_DIR, "bin", "analyze"))).toBe(true);
    expect(existsSync(join(linkedDir, TOOL_TREE_DIR, "bin", "ws-scan"))).toBe(true);
    const linkedGuide = join(linkedDir, "agent", "BUILT_AGENTS.md");
    for (const [guide, kept] of [
      ["# Guide\n\nKeep this.\n\n", "# Guide\n\nKeep this.\n\n"],
      [`${HOST_ONLY}\nRun run-host.\n`, ""],
    ] as const) {
      writeFileSync(linkedGuide, guide);
      expect([stripHostOnly(linkedDir).removed, readFileSync(linkedGuide, "utf8")]).toStrictEqual([[], kept]);
    }
    const exportTree = (log: string, digest: string, name: string) => {
      const ran = runSync(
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
      expect(decodeOutput(ran.stderr)).toBe("");
      expect(ran.exitCode).toBe(0);
      return join(out, "trees", name);
    };
    const hostTree = exportTree(hostSplit.log, hostSplit.child, "host-split");
    const legacyTree = exportTree(legacy.log, legacy.child, "legacy-migrated");

    expect(
      parseJsonAs<{ harness: string; stripped?: string[] }>(
        readFileSync(join(hostTree, "export.json"), "utf8"),
      ),
    ).toMatchObject({ harness: hostSplit.child, stripped: ["host/check-task-rota"] });
    expect(existsSync(join(hostTree, "harness", TOOL_TREE_DIR, TOOL_HOST_DIR))).toBe(false);
    expect(existsSync(join(hostTree, "harness", TOOL_TREE_DIR, "bin", "check-rota"))).toBe(true);
    expect(readFileSync(join(hostTree, "harness", "agent", "BUILT_AGENTS.md"), "utf8")).not.toContain(
      "check-task-rota",
    );

    expect(
      parseJsonAs<{ harness: string; stripped?: string[] }>(
        readFileSync(join(legacyTree, "export.json"), "utf8"),
      ),
    ).toMatchObject({
      harness: legacy.child,
      stripped: ["bin/check-answer", "bin/check-deliverables"],
    });
    expect(existsSync(join(legacyTree, "harness", TOOL_TREE_DIR, "bin", "check-deliverables"))).toBe(false);
    expect(existsSync(join(legacyTree, "harness", TOOL_TREE_DIR, "bin", "check-answer"))).toBe(false);
    expect(existsSync(join(legacyTree, "harness", TOOL_TREE_DIR, "bin", "ws-scan"))).toBe(true);
    expect(readFileSync(join(legacyTree, "harness", "agent", "BUILT_AGENTS.md"), "utf8")).not.toContain(
      "check-deliverables",
    );

    const shellIn = (tree: string, cmd: string) => {
      const dirs = toolTreeSearchDirs(join(tree, "harness", TOOL_TREE_DIR));
      const prefix = `export PATH=${shellQuote(dirs.join(":"))}:"$PATH"`;
      return runSync(["/bin/bash", "-c", `${prefix}; ${cmd}`], { cwd: root });
    };
    expect(shellIn(hostTree, "command -v check-task-rota").exitCode).not.toBe(0);
    expect(decodeOutput(shellIn(hostTree, "check-rota --help").stdout)).toContain("usage: check-rota");
    expect(shellIn(legacyTree, "command -v check-deliverables").exitCode).not.toBe(0);
    expect(shellIn(legacyTree, "command -v check-answer").exitCode).not.toBe(0);
    const scan = shellIn(legacyTree, "ws-scan");
    expect(scan.exitCode).toBe(0);
    expect(decodeOutput(scan.stdout).trim()).toBe("portable-scan-ok");

    const traj = join(root, `pi-legacy-${String(runtimeProcess.pid)}.jsonl`);
    const argv = piAgent(pilot).argv({ prompt: "Solve task.", treeDir: legacyTree, workspace: root, traj });
    expect(runSync([...argv, "--dry-run"], { cwd: root }).exitCode).toBe(0);
    const logs = argv[argv.indexOf("--logs") + 1] ?? "";
    const dry = parseJsonAs<{ ending: string; prompt: string; found: string }>(
      readFileSync(join(logs, RESULT_FILE), "utf8"),
    );
    expect(dry.ending).toBe("dry-run");
    expect(dry.prompt).toContain("ws-scan");
    expect(dry.prompt).not.toContain("check-deliverables");
    expect(dry.prompt).not.toContain("check-answer");
    expect(dry.found).toContain("ws-scan");
    expect(dry.found).not.toContain("check-deliverables");
  }, 120_000);
});

describe("the arms table over a store of judged records", () => {
  it("prints the judge's criteria beside an arm's points, and an unknown count where its details are gone", () => {
    const out = join(root, "table");
    const judged = (
      arm: string,
      task: string,
      points: number,
      rubrics: (readonly [number, number])[] | null,
      extra: JsonObject = {},
    ) => {
      const key = task.replace("/", "__");
      const label = `${arm}__${key}`;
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
      mkdirSync(place, { recursive: true });
      const weight = 10 / rubrics.length;
      writeFileSync(
        join(place, "claude-opus-5-5_judge.json"),
        capturedJsonStringify({
          total_score: points,
          max_score: 10,
          total_count: rubrics.length,
          rubrics: rubrics.map(([passed, count], index) => ({
            index,
            weight,
            result: {
              score: index === 0 ? Math.min(points, weight) : Math.max(0, points - weight),
              criteria_passed: passed,
              criteria_count: count,
            },
          })),
        }),
      );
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
    judged("base-pi", "stat/task2", 10, null, {
      runtime: "pi-durable",
      harness: BARE_HARNESS_DIGEST,
      criteriaPassed: 5,
      criteriaTotal: 6,
      build: { of: "base", usd: 0 },
    });
    for (const arm of ["near", "far", "blind"]) {
      judged(arm, "bio/task2", 10, [[2, 2]], arm === "near" ? { runtime: "pi-durable" } : {});
    }
    judged("base-pi", "bio/task2", 10, null, {
      runtime: "pi-durable",
      harness: BARE_HARNESS_DIGEST,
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
    expect(line("blind")).toContain("score 20/20 (100.0%) criteria ?/? ");
    expect(line("base-pi")).toContain("score 10/10 (100.0%) criteria 5/6 ");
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
        capturedJsonStringify({ arm, task, label: arm, delivered: true, peeked: [], points, total: 10, cut }),
      );
    };
    judged("a", "stat/task2", 8);
    judged("b", "stat/task2", 6);
    judged("a", "bio/task2", 2);
    judged("b", "bio/task2", 4);
    judged("a", "chem/task2", 10);
    judged("a", "stat/task1", 10);
    judged("b", "stat/task1", 10);
    judged("a", "soc/task2", 10, ["big.csv"]);
    judged("b", "soc/task2", 10);
    judged("other", "bio/task2", 10, ["big.csv"]);
    judged("other", "extra/task2", 10);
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

  it("enforces cross-peer rubrics, reservation de-duplication, symlink judge locks, unknown/negative spend, and score-range validation", async () => {
    const out = mkdtempSync(join(tmpdir(), "ana-r7-guard-"));
    try {
      const store = join(out, "dataset");
      const task = "biostatisticians/task2";
      const h1 = "1".repeat(64);
      const h2 = "2".repeat(64);
      const candDigest = "a".repeat(64);
      const oneRubric = (scoreVal: number, weightVal = 58, idx = 0) => ({
        index: idx,
        weight: weightVal,
        result: { score: scoreVal, criteria_passed: 1, criteria_count: 2 },
      });
      expect(judgeRecordFault({ total_score: 100, max_score: 58, rubrics: [] })).toContain(
        "missing rubric results",
      );
      expect(judgeRecordFault({ total_score: 58, max_score: 58, total_count: 0, rubrics: [] })).toContain(
        "missing rubric results",
      );
      expect(
        judgeRecordFault({ total_score: 100, max_score: 58, total_count: 1, rubrics: [oneRubric(58)] }),
      ).toContain("score bounds");
      expect(
        judgeRecordFault({
          total_score: 58,
          max_score: 58,
          total_count: 2,
          rubrics: [oneRubric(0, 29, 0), oneRubric(0, 29, 0)],
        }),
      ).toContain("malformed rubric score or criteria");
      expect(
        judgeRecordFault({
          total_score: 58,
          max_score: 58,
          total_count: 2,
          rubrics: [oneRubric(0, 29, 0), oneRubric(0, 29, 1)],
        }),
      ).toContain("disagrees with rubric sum");
      expect(
        judgeRecordFault({ total_score: 30, max_score: 58, total_count: 1, rubrics: [oneRubric(30)] }),
      ).toBeNull();
      expect(
        judgeRecordFault({ total_score: 5, max_score: 58, error: "timeout", total_count: 1, rubrics: [{}] }),
      ).toContain("judge error");
      expect(judgeRecordFault({ total_score: 5, max_score: 58, total_count: 1, rubrics: [null] })).toContain(
        "malformed rubric",
      );
      const missingCostTraj = join(out, "missing-cost.jsonl");
      writeFileSync(
        missingCostTraj,
        `${capturedJsonStringify({ type: "result", subtype: "success", num_turns: 2 })}\n`,
      );
      expect(summarize(missingCostTraj).costUsd).toBeNull();

      persistArmConditionLock({
        out,
        armName: "cand",
        harness: candDigest,
        expectedCondition: "pi-durable",
        cap: undefined,
        peer: "base-cand",
        tasks: [task],
        rubricHashes: { [task]: h1 },
      });
      expect(() =>
        assertArmCondition({
          out,
          store,
          armName: "base-cand",
          harness: BARE_HARNESS_DIGEST,
          tasks: [task],
          expectedCondition: "pi-durable",
          cap: undefined,
          peer: "cand",
          rubricHashes: { [task]: h2 },
          hasOwnRollout: true,
          pi: true,
        }),
      ).toThrow(/mixing rubrics across paired arms/u);

      mkdirSync(join(out, "judged-meta"), { recursive: true });
      writeFileSync(
        join(out, "judged-meta", "bad-peer.condition.json"),
        capturedJsonStringify({
          arm: "bad-peer",
          harness: candDigest,
          condition: "pi-durable",
          cap: 200_000,
          peer: ",",
        }),
      );
      expect(() => readConditionLock(join(out, "judged-meta", "bad-peer.condition.json"))).toThrow(
        /corrupt arm condition lock/u,
      );
      rmSync(join(out, "judged-meta", "bad-peer.condition.json"), { force: true });

      writeFileSync(
        join(out, "judged-meta", "unbound.condition.json"),
        capturedJsonStringify({
          arm: "unbound",
          harness: candDigest,
          condition: "pi-durable",
          cap: 200_000,
          rubrics: {},
        }),
      );
      mkdirSync(join(out, "judged", "unbound"), { recursive: true });
      writeFileSync(
        join(out, "judged", "unbound", "biostatisticians__task2.json"),
        capturedJsonStringify({
          arm: "unbound",
          task,
          harness: candDigest,
          runtime: "pi-durable",
          delivered: true,
          points: 9,
          total: 58,
          solveUsd: 1,
          judgeUsd: 2,
        }),
      );
      expect(() =>
        assertArmCondition({
          out,
          store,
          armName: "unbound",
          harness: candDigest,
          tasks: [task],
          expectedCondition: "pi-durable",
          cap: undefined,
          peer: undefined,
          rubricHashes: { [task]: h1 },
          hasOwnRollout: true,
          pi: true,
        }),
      ).toThrow(/no rubric binding/u);

      mkdirSync(join(out, "judged", "bad-meta"), { recursive: true });
      writeFileSync(
        join(out, "judged", "bad-meta", "biostatisticians__task2.json"),
        capturedJsonStringify({
          arm: "bad-meta",
          task,
          harness: candDigest,
          runtime: "pi-durable",
          solver: { model: "other" },
          delivered: true,
          points: 9,
          total: 58,
        }),
      );
      expect(() =>
        assertArmCondition({
          out,
          store,
          armName: "bad-meta",
          harness: candDigest,
          tasks: [task],
          expectedCondition: "pi-durable",
          cap: undefined,
          peer: undefined,
          rubricHashes: { [task]: h1 },
          hasOwnRollout: true,
          pi: true,
        }),
      ).toThrow(/corrupt or incomplete judged record/u);

      const dedupOut = join(out, "dedup");
      const first = reserveTaskSpend({
        out: dedupOut,
        armName: "cand",
        peer: "base-cand",
        task: "statisticians/task1",
        maxUsd: 75,
        solveBudgetUsd: 5,
        hasShimLog: true,
        plan: () => ({ alreadyJudged: false, needsSolve: true, needsJudge: true }),
      });
      expect(first.refusal).toBeNull();
      mkdirSync(join(dedupOut, "dataset", ".harness2-logs"), { recursive: true });
      writeFileSync(
        join(
          dedupOut,
          "dataset",
          ".harness2-logs",
          "hevo_statisticians_task1_cand__statisticians__task1_20260101_010203.log",
        ),
        "[01:02:03] attempt 1: rc=0 result=success turns=1 tools=1 cost_usd=4.0000\n",
      );
      const second = reserveTaskSpend({
        out: dedupOut,
        armName: "base-cand",
        peer: "cand",
        task: "biostatisticians/task2",
        maxUsd: 75,
        solveBudgetUsd: 5,
        hasShimLog: true,
        plan: () => ({ alreadyJudged: false, needsSolve: false, needsJudge: true }),
      });
      expect(second.refusal).toBeNull();
      first.release();
      second.release();

      const unkOut = join(out, "unknown-attempt");
      mkdirSync(join(unkOut, "dataset", ".harness2-logs"), { recursive: true });
      writeFileSync(
        join(
          unkOut,
          "dataset",
          ".harness2-logs",
          "hevo_statisticians_task1_cand__statisticians__task1_20260101_010203.log",
        ),
        "[01:02:03] attempt 1: rc=124 result=None turns=0 tools=0 cost_usd=0.0000\n[01:02:05] attempt 2: rc=0 result=success turns=1 tools=1 cost_usd=4.0000\n",
      );
      expect(() =>
        reserveTaskSpend({
          out: unkOut,
          armName: "base-cand",
          peer: "cand",
          task: "biostatisticians/task2",
          maxUsd: 14,
          solveBudgetUsd: 5,
          hasShimLog: true,
          plan: () => ({ alreadyJudged: false, needsSolve: false, needsJudge: true }),
        }),
      ).toThrow(/unknown, malformed, or incomplete attempt cost/u);

      const negOut = join(out, "neg-res");
      mkdirSync(join(negOut, "judged-meta", "reservations"), { recursive: true });
      writeFileSync(
        join(negOut, "judged-meta", "reservations", "cand__t__1.json"),
        capturedJsonStringify({ pid: runtimeProcess.pid, arm: "cand", task: "t/1", usd: -5 }),
      );
      expect(() =>
        reserveTaskSpend({
          out: negOut,
          armName: "base-cand",
          peer: "cand",
          task: "t/2",
          maxUsd: 20,
          solveBudgetUsd: 5,
          hasShimLog: true,
          plan: () => ({ alreadyJudged: false, needsSolve: false, needsJudge: true }),
        }),
      ).toThrow(/corrupt task reservation/u);

      recordJudgeSpend(out, "multi-judge", task, 7);
      recordJudgeSpend(out, "multi-judge", task, 11);
      expect(totalRecordedJudgeSpend(out, "multi-judge", task)).toEqual({ known: true, total: 18 });

      const realLog = join(out, "real-shim.jsonl");
      const linkLog = join(out, "alias-shim.jsonl");
      const hardLog = join(out, "hard-shim.jsonl");
      writeFileSync(realLog, "");
      symlinkSync(realLog, linkLog);
      linkSync(realLog, hardLog);
      const events: string[] = [];
      await Promise.all([
        withJudgeLogLock(realLog, async () => {
          events.push("enter-real");
          await Bun.sleep(40);
          events.push("exit-real");
        }),
        withJudgeLogLock(linkLog, async () => {
          events.push("enter-link");
          await Bun.sleep(10);
          events.push("exit-link");
        }),
        withJudgeLogLock(hardLog, async () => {
          events.push("enter-hard");
          await Bun.sleep(10);
          events.push("exit-hard");
        }),
      ]);
      expect(events.indexOf("exit-real")).toBeLessThan(events.indexOf("enter-link"));
      expect(events.indexOf("exit-link")).toBeLessThan(events.indexOf("enter-hard"));

      const missingResOut = join(out, "missing-result");
      mkdirSync(join(missingResOut, "dataset", ".harness2-logs"), { recursive: true });
      writeFileSync(
        join(
          missingResOut,
          "dataset",
          ".harness2-logs",
          "hevo_statisticians_task1_cand__statisticians__task1_20260101_010203.log",
        ),
        "[01:02:03] attempt 1: rc=124 cost_usd=0.0000\n",
      );
      expect(() =>
        reserveTaskSpend({
          out: missingResOut,
          armName: "base-cand",
          peer: "cand",
          task: "biostatisticians/task2",
          maxUsd: 20,
          solveBudgetUsd: 5,
          hasShimLog: true,
          plan: () => ({ alreadyJudged: false, needsSolve: false, needsJudge: true }),
        }),
      ).toThrow(/unknown, malformed, or incomplete attempt cost/u);

      const guideOnly = await campaign("guide-only-strip", () => undefined, {
        spec: { presets: ["bash"], tools: [] },
        guide: `# Guide\n\nKeep portable.\n\n${HOST_ONLY}\nHost-only scoring rule.\n`,
      });
      const scoreScript = join(import.meta.dir, "..", "studies", "harness2", "score.ts");
      const guideOut = join(out, "guide-only-out");
      const guideTreeRes = runSync(
        [
          capturedExecPath,
          scoreScript,
          "tree",
          "--arm",
          `pi:${guideOnly.log}`,
          "--harness",
          guideOnly.child,
          "--name",
          "pi-guide-only",
          "--out",
          guideOut,
          "--for",
          `${runtimeProcess.platform}-${runtimeProcess.arch}`,
        ],
        { timeout: 120_000 },
      );
      expect(guideTreeRes.exitCode, decodeOutput(guideTreeRes.stderr)).toBe(0);
      const guideMeta = parseJsonAs<{ guideStripped?: boolean; portableDigest?: string }>(
        readFileSync(join(guideOut, "trees", "pi-guide-only", "export.json"), "utf8"),
      );
      expect(guideMeta.guideStripped).toBe(true);
      expect(guideMeta.portableDigest).toBeDefined();
      const guideReuse = runSync(
        [
          capturedExecPath,
          scoreScript,
          "tree",
          "--arm",
          `pi:tree:${join(guideOut, "trees", "pi-guide-only")}`,
          "--name",
          "pi-guide-check",
          "--out",
          guideOut,
          "--for",
          `${runtimeProcess.platform}-${runtimeProcess.arch}`,
        ],
        { timeout: 120_000 },
      );
      expect(guideReuse.exitCode, decodeOutput(guideReuse.stderr)).toBe(0);
      const wrongHarness = runSync(
        [
          capturedExecPath,
          scoreScript,
          "tree",
          "--arm",
          `pi:tree:${join(guideOut, "trees", "pi-guide-only")}`,
          "--harness",
          "e".repeat(64),
          "--name",
          "pi-guide-wrong",
          "--out",
          guideOut,
          "--for",
          `${runtimeProcess.platform}-${runtimeProcess.arch}`,
        ],
        { timeout: 120_000 },
      );
      expect(wrongHarness.exitCode).not.toBe(0);

      const badExport = join(guideOut, "trees", "spoof-derived");
      mkdirSync(join(badExport, "harness"), { recursive: true });
      writeBare(join(badExport, "harness"));
      writeFileSync(
        join(badExport, "export.json"),
        capturedJsonStringify({
          harness: "d".repeat(64),
          derivedFrom: "c".repeat(64),
          mode: "pi",
          campaign: "spoof",
          toolchain: null,
          exportDigest: harnessExportDigest(join(badExport, "harness")),
        }),
      );
      writeFileSync(join(badExport, "derived.json"), "{}\n");
      const spoofDerived = runSync(
        [
          capturedExecPath,
          scoreScript,
          "tree",
          "--arm",
          `pi:tree:${badExport}`,
          "--name",
          "pi-spoof-derived",
          "--out",
          guideOut,
          "--for",
          `${runtimeProcess.platform}-${runtimeProcess.arch}`,
        ],
        { timeout: 120_000 },
      );
      expect(spoofDerived.exitCode).not.toBe(0);

      const forgedGuideTree = join(guideOut, "forged-guide-tree");
      cpSync(join(guideOut, "trees", "pi-guide-only"), forgedGuideTree, { recursive: true });
      const forgedMeta = capturedJsonParse(readFileSync(join(forgedGuideTree, "export.json"), "utf8"));
      writeFileSync(
        join(forgedGuideTree, "export.json"),
        `${capturedJsonStringify({ ...(isRecord(forgedMeta) ? forgedMeta : {}), harness: "f".repeat(64), guideStripped: true })}\n`,
      );
      const forgedCheck = runSync(
        [
          capturedExecPath,
          scoreScript,
          "tree",
          "--arm",
          `pi:tree:${forgedGuideTree}`,
          "--name",
          "pi-forged-guide",
          "--out",
          guideOut,
          "--for",
          `${runtimeProcess.platform}-${runtimeProcess.arch}`,
        ],
        { timeout: 120_000 },
      );
      expect(forgedCheck.exitCode).not.toBe(0);
      expect(decodeOutput(forgedCheck.stderr)).toContain("transformProof");

      const pycDir = join(guideOut, "standalone-pyc");
      mkdirSync(join(pycDir, "__pycache__"), { recursive: true });
      writeFileSync(join(pycDir, "__pycache__", "cached.pyc"), "cache");
      writeFileSync(join(pycDir, "engine.pyc"), "standalone-bytecode");
      writeFileSync(join(pycDir, ".DS_Store"), "finder");
      expect(stripBytecodeDirs(pycDir)).toBe(true);
      expect(existsSync(join(pycDir, "__pycache__"))).toBe(false);
      expect(existsSync(join(pycDir, ".DS_Store"))).toBe(false);
      expect(existsSync(join(pycDir, "engine.pyc"))).toBe(true);

      expect(
        parseConditionLockRaw({
          arm: "cand",
          harness: "a".repeat(64),
          condition: "pi-durable",
          cap: 400_000,
        }),
      ).toBeNull();
      expect(
        parseRolloutLogText(
          "[12:00] attempt 1: rc=0 result=success turns=1 cost_usd=7.0000\n[12:00:01] attempt 2: rc=0 result=success turns=1 cost_usd=1.0000\n",
        ).hadUnknownAttempt,
      ).toBe(true);
      expect(
        parseRolloutLogText(
          "[12:00:00] run a/task1 (lbl) attempt 1 -> t1.jsonl\n[12:00:01] run a/task1 (lbl) attempt 2 -> t2.jsonl\n[12:00:02] attempt 2: rc=0 result=success turns=1 cost_usd=1.0000\n",
        ).hadUnknownAttempt,
      ).toBe(true);

      const spreadOut = join(guideOut, "spread-check");
      for (const armName of ["sp-a", "sp-b"]) {
        mkdirSync(join(spreadOut, "judged", armName), { recursive: true });
        for (const t of JOBBENCH_TASKS.slice(0, 7)) {
          writeFileSync(
            join(spreadOut, "judged", armName, `${t.replace("/", "__")}.json`),
            `${capturedJsonStringify({
              arm: armName,
              task: t,
              label: `${armName}__${t.replace("/", "__")}`,
              harness: armName === "sp-a" ? "a".repeat(64) : BARE_HARNESS_DIGEST,
              runtime: "pi-durable",
              delivered: true,
              peeked: [],
              cut: [],
              points: 20,
              total: armName === "sp-a" ? 58 : t === JOBBENCH_TASKS[0] ? 125 : 58,
            })}\n`,
          );
        }
      }
      expect(() => spread(spreadOut, ["sp-a", "sp-b"])).toThrow(/disagreeing task maxima/u);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("enforces real OS sandbox --deny in pi-solve, nested Python JUDGE_DRIVER RLock + cap, and strict levels/spread", async () => {
    const r10 = mkdtempSync(join(tmpdir(), "ana-r10-wall-"));
    try {
      const secretDir = join(r10, "secret-store");
      mkdirSync(secretDir, { recursive: true });
      writeFileSync(join(secretDir, "RUBRICS.json"), '{"secret":"CANARY-SECRET-42"}\n');
      const workDir = join(r10, "work");
      mkdirSync(workDir, { recursive: true });
      const harnessDir = join(r10, "staged-harness");
      mkdirSync(join(harnessDir, "agent"), { recursive: true });
      mkdirSync(join(harnessDir, ".toolchain", "bin"), { recursive: true });
      writeFileSync(join(harnessDir, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      const binFile = join(harnessDir, ".toolchain", "bin", "hello-tool");
      writeFileSync(binFile, "#!/bin/sh\necho HELLO_FROM_TOOL\n");
      runSync(["/bin/chmod", "+x", binFile]);
      const logsDir = join(r10, "logs");
      mkdirSync(logsDir, { recursive: true });
      const instr = join(r10, "instr.md");
      writeFileSync(instr, "Solve task.\n");
      const piSolvePath = new URL("../studies/shared/pi-solve.ts", import.meta.url).pathname;
      const dry = runSync(
        [
          capturedExecPath,
          piSolvePath,
          "--sandbox",
          "--deny",
          secretDir,
          "--harness",
          harnessDir,
          "--instruction",
          instr,
          "--solver",
          "claude/claude-opus-5-5",
          "--effort",
          "high",
          "--wall-minutes",
          "5",
          "--prompts",
          "2",
          "--logs",
          logsDir,
          "--dry-run",
        ],
        { cwd: workDir },
      );
      expect(dry.exitCode, decodeOutput(dry.stderr)).toBe(0);
      const dryRes = capturedJsonParse(readFileSync(join(logsDir, RESULT_FILE), "utf8"));
      expect(isRecord(dryRes) && dryRes.ending === "dry-run" && dryRes.sandboxed === true).toBe(true);
      expect(isRecord(dryRes) && isString(dryRes.found) && dryRes.found.includes("hello-tool")).toBe(true);

      const sbRoot = join(r10, "sb");
      const dirs = {
        root: sbRoot,
        home: workDir,
        temp: join(sbRoot, "tmp"),
        staged: join(sbRoot, "staged"),
        host: join(sbRoot, "host"),
      };
      const base = await sandboxBase(
        dirs,
        {
          repoRoot: new URL("..", import.meta.url).pathname,
          otherTrees: [secretDir],
          readAllowRoots: [harnessDir],
          network: false,
        },
        "r10-test",
      );
      let sbOut = "";
      await runSandboxed(
        { base, dirs, toolTree: join(harnessDir, ".toolchain"), limits: LIMITS },
        `hello-tool; cat '${join(secretDir, "RUBRICS.json")}' 2>&1 || echo BLOCKED_SECRET`,
        {
          timeout: 20,
          onData: (chunk) => {
            sbOut += chunk.toString("utf8");
          },
        },
      );
      expect(sbOut).toContain("HELLO_FROM_TOOL");
      expect(sbOut).not.toContain("CANARY-SECRET-42");

      const fakeJudge = join(r10, "fake_judge.py");
      const shimLog = join(r10, "shim.jsonl");
      writeFileSync(shimLog, "");
      writeFileSync(
        fakeJudge,
        [
          "import json, os, sys, time",
          "def convert_file_to_text(path, max_chars=200000): return ''",
          "class _Completions:",
          "    def create(self, *a, **kw):",
          "        with open(os.environ['ANA_JUDGE_SHIM_LOG'], 'a') as f:",
          "            f.write(json.dumps({'t': time.time(), 'usage': {'total_cost_usd': 3.0}}) + '\\n')",
          "        return 'ok'",
          "class _Chat:",
          "    def __init__(self): self.completions = _Completions()",
          "class _Client:",
          "    def __init__(self): self.chat = _Chat()",
          "def get_openai_client(*a, **kw): return _Client()",
          "def judge_rubric(i):",
          "    c = get_openai_client()",
          "    c.chat.completions.create()",
          "    return i",
          "def main():",
          "    print('R0=' + str(judge_rubric(0)))",
          "    try:",
          "        judge_rubric(1)",
          "        print('SECOND_OK')",
          "    except RuntimeError as e:",
          "        print('CAPPED:' + str(e))",
        ].join("\n"),
      );
      const pyRes = runSync(["python3", "-c", JUDGE_DRIVER, fakeJudge, "200000"], {
        env: {
          ...runtimeProcess.env,
          ANA_JUDGE_SHIM_LOG: shimLog,
          ANA_JUDGE_REMAINING_USD: "3.50",
          ANA_JUDGE_CALL_RESERVE_USD: "1.00",
          ANA_JUDGE_WINDOW_START: String(Date.now() / 1000 - 1),
        },
      });
      expect(pyRes.exitCode, decodeOutput(pyRes.stderr)).toBe(0);
      expect(decodeOutput(pyRes.stdout)).toContain("R0=0");
      expect(decodeOutput(pyRes.stdout)).toContain("CAPPED:");
      expect(decodeOutput(pyRes.stdout)).not.toContain("SECOND_OK");

      const rubFile = join(r10, "RUBRICS.json");
      writeFileSync(rubFile, capturedJsonStringify([{ weight: 30 }, { weight: 28 }]));
      const defs = rubricDefsOf(rubFile);
      expect(defs).toEqual([{ weight: 30 }, { weight: 28 }]);
      const mkRow = (index: number, weight: number, score: number, cp: number, cc: number) => ({
        index,
        weight,
        result: { score, criteria_passed: cp, criteria_count: cc },
      });
      expect(
        judgeRecordFault({
          total_score: 30,
          max_score: 30,
          total_count: 1,
          rubrics: [mkRow(5, 30, 30, 1, 1)],
        }),
      ).toContain("malformed");
      expect(
        judgeRecordFault({
          total_score: 15,
          max_score: 30,
          total_count: 1,
          rubrics: [mkRow(0, 30, 15, 0.5, 1)],
        }),
      ).toContain("malformed");
      expect(
        judgeRecordFault({
          total_score: 15,
          max_score: 30,
          total_count: 1,
          rubrics: [mkRow(0, 30, 15, 0, 2)],
        }),
      ).toContain("malformed");
      expect(
        judgeRecordFault(
          {
            total_score: 30,
            max_score: 58,
            total_count: 2,
            rubrics: [mkRow(0, 29, 15, 1, 2), mkRow(1, 29, 15, 1, 2)],
          },
          defs,
        ),
      ).toContain("disagrees with rubrics file");

      const spOut = join(r10, "sp-mixed");
      for (const [armName, rt] of [
        ["a", "pi-durable"],
        ["b", "claude-code"],
      ] as const) {
        mkdirSync(join(spOut, "judged", armName), { recursive: true });
        writeFileSync(
          join(spOut, "judged", armName, "stat__task2.json"),
          capturedJsonStringify({
            arm: armName,
            task: "stat/task2",
            label: `${armName}__stat__task2`,
            runtime: rt,
            delivered: true,
            peeked: [],
            cut: [],
            points: 5,
            total: 10,
          }),
        );
      }
      expect(() => spread(spOut, ["a", "b"])).toThrow(/disagreeing execution conditions/u);
    } finally {
      rmSync(r10, { recursive: true, force: true });
    }
  });

  it("allows live reserved open rollout logs, expands claimJudgeAllowance atomically, and verifies CPython/programs-of transformProof", async () => {
    const r10 = mkdtempSync(join(tmpdir(), "ana-r10-proof-"));
    try {
      const concOut = join(r10, "conc");
      const w1 = reserveTaskSpend({
        out: concOut,
        armName: "cand",
        peer: "base-cand",
        task: "stat/task1",
        maxUsd: 65,
        solveBudgetUsd: 5,
        hasShimLog: true,
        plan: () => ({ alreadyJudged: false, needsSolve: true, needsJudge: true }),
      });
      expect(w1.refusal).toBeNull();
      mkdirSync(join(concOut, "dataset", ".harness2-logs"), { recursive: true });
      const w1Log = join(
        concOut,
        "dataset",
        ".harness2-logs",
        "hevo_stat_task1_cand__stat__task1_20260101_010203.log",
      );
      writeFileSync(w1Log, "[01:02:03] run stat/task1 (cand__stat__task1) attempt 1 -> t1.jsonl\n");
      const w2 = reserveTaskSpend({
        out: concOut,
        armName: "base-cand",
        peer: "cand",
        task: "stat/task2",
        maxUsd: 65,
        solveBudgetUsd: 5,
        hasShimLog: true,
        plan: () => ({ alreadyJudged: false, needsSolve: false, needsJudge: true }),
      });
      expect(w2.refusal).toBeNull();
      writeFileSync(
        w1Log,
        "[01:02:03] run stat/task1 (cand__stat__task1) attempt 1 -> t1.jsonl\n[01:02:05] attempt 1: rc=0 result=success turns=1 tools=1 cost_usd=4.0000\n",
      );
      writeFileSync(
        join(
          concOut,
          "dataset",
          ".harness2-logs",
          "hevo_stat_task2_base-cand__stat__task2_20260101_010204.log",
        ),
        "[01:02:04] run stat/task2 (base-cand__stat__task2) attempt 1 -> t2.jsonl\n",
      );
      const claim = claimJudgeAllowance(concOut, "cand", "base-cand", "stat/task1", 65);
      expect(claim.allowance).toBe(36);
      const blocked = reserveTaskSpend({
        out: concOut,
        armName: "base-cand",
        peer: "cand",
        task: "stat/task3",
        maxUsd: 65,
        solveBudgetUsd: 5,
        hasShimLog: true,
        plan: () => ({ alreadyJudged: false, needsSolve: true, needsJudge: true }),
      });
      expect(blocked.refusal).toContain("would be exceeded");
      claim.restore();
      w1.release();
      w2.release();
      expect(() =>
        reserveTaskSpend({
          out: concOut,
          armName: "base-cand",
          peer: "cand",
          task: "stat/task3",
          maxUsd: 65,
          solveBudgetUsd: 5,
          hasShimLog: true,
          plan: () => ({ alreadyJudged: false, needsSolve: false, needsJudge: true }),
        }),
      ).toThrow(/unknown, malformed, or incomplete attempt cost/u);

      const jbDir = join(r10, "jb");
      const task = "alpha/task1";
      mkdirSync(join(jbDir, "dataset", "main", task, "task_folder"), { recursive: true });
      writeFileSync(join(jbDir, "dataset", "main", task, "task_folder", "TASK_INSTRUCTIONS.txt"), "Do it.\n");
      writeFileSync(join(jbDir, "dataset", "main", task, "RUBRICS.json"), JSON.stringify([{ weight: 5 }]));
      mkdirSync(join(jbDir, "eval"), { recursive: true });
      writeFileSync(join(jbDir, "eval", "judge.py"), "# stub\n");
      mkdirSync(join(jbDir, ".venv", "bin"), { recursive: true });
      writeFileSync(join(jbDir, ".venv", "bin", "python"), "#!/bin/sh\nexit 0\n");
      runSync(["/bin/chmod", "+x", join(jbDir, ".venv", "bin", "python")]);

      const scoreScript = new URL("../studies/harness2/score.ts", import.meta.url).pathname;
      const wheelHouse = join(r10, "wheelhouse");
      mkdirSync(wheelHouse, { recursive: true });
      const buildWheelRes = runSync([
        "python3",
        "-c",
        [
          "import base64, hashlib, os, sys, zipfile",
          "whl = os.path.join(sys.argv[1], 'demo-1.0-py3-none-any.whl')",
          "mod = b'X = 1\\n'",
          "meta = b'Metadata-Version: 2.1\\nName: demo\\nVersion: 1.0\\n'",
          "wheel = b'Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n'",
          "def rec(p, b): return f'{p},sha256=' + base64.urlsafe_b64encode(hashlib.sha256(b).digest()).rstrip(b'=').decode() + f',{len(b)}'",
          "record = '\\n'.join([rec('demo/mod.py', mod), rec('demo-1.0.dist-info/METADATA', meta), rec('demo-1.0.dist-info/WHEEL', wheel), 'demo-1.0.dist-info/RECORD,,']) + '\\n'",
          "with zipfile.ZipFile(whl, 'w') as z:",
          "    z.writestr('demo/mod.py', mod)",
          "    z.writestr('demo-1.0.dist-info/METADATA', meta)",
          "    z.writestr('demo-1.0.dist-info/WHEEL', wheel)",
          "    z.writestr('demo-1.0.dist-info/RECORD', record)",
        ].join("\n"),
        wheelHouse,
      ]);
      expect(buildWheelRes.exitCode, decodeOutput(buildWheelRes.stderr)).toBe(0);
      const wheelEnv = { ...runtimeProcess.env, UV_FIND_LINKS: wheelHouse, UV_NO_INDEX: "1" };

      const runDryTree = (treeDir: string, armName: string, extraArgs: readonly string[] = []) =>
        runSync(
          [
            capturedExecPath,
            scoreScript,
            "score",
            "--arm",
            `pi:tree:${treeDir}`,
            "--name",
            armName,
            "--tasks",
            task,
            "--out",
            join(r10, `out-${armName}`),
            "--jb",
            jbDir,
            "--api-base",
            "http://127.0.0.1:9/v1",
            "--dry-run",
            ...extraArgs,
          ],
          { env: wheelEnv },
        );

      const pyProbeOut = decodeOutput(
        runSync([
          "python3",
          "-c",
          "import json, sys; print(json.dumps([sys.version.split()[0], f'{sys.version_info[0]}.{sys.version_info[1]}', sys.base_prefix]))",
        ]).stdout,
      ).trim();
      const pyParsed = capturedJsonParse(pyProbeOut);
      const [hostPyVer = "3.12.0", hostPyMinor = "3.12", hostPyPrefix = "/usr"] = Array.isArray(pyParsed)
        ? pyParsed.filter(isString)
        : [];
      const hostOsPy = join(hostPyPrefix, "lib", `python${hostPyMinor}`, "os.py");
      const hostBinPy = join(hostPyPrefix, "bin", "python3");
      const recordRow = (rel: string, file: string): string => {
        const b64 = Buffer.from(sha256OfFile(file), "hex").toString("base64url");
        return `${rel},sha256=${b64},${String(readFileSync(file).length)}`;
      };
      const makeRebuiltTree = (name: string, extraAddedRel: string | null) => {
        const tree = join(r10, name);
        const hDir = join(tree, "harness");
        const pyLibDir = `venv/lib/python${hostPyMinor}`;
        mkdirSync(join(hDir, "agent"), { recursive: true });
        mkdirSync(join(hDir, ".toolchain", "venv", "bin"), { recursive: true });
        mkdirSync(join(hDir, ".toolchain", pyLibDir, "site-packages", "demo-1.0.dist-info"), {
          recursive: true,
        });
        mkdirSync(join(hDir, ".toolchain", pyLibDir, "site-packages", "demo"), {
          recursive: true,
        });
        writeFileSync(join(hDir, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
        copyFileSync(hostOsPy, join(hDir, ".toolchain", pyLibDir, "os.py"));
        copyFileSync(hostBinPy, join(hDir, ".toolchain", "venv", "bin", "python3"));
        const metaFile = join(
          hDir,
          ".toolchain",
          pyLibDir,
          "site-packages",
          "demo-1.0.dist-info",
          "METADATA",
        );
        writeFileSync(metaFile, "Metadata-Version: 2.1\nName: demo\nVersion: 1.0\n");
        const wheelFile = join(hDir, ".toolchain", pyLibDir, "site-packages", "demo-1.0.dist-info", "WHEEL");
        writeFileSync(
          wheelFile,
          "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        );
        const modFile = join(hDir, ".toolchain", pyLibDir, "site-packages", "demo", "mod.py");
        writeFileSync(modFile, "X = 1\n");
        const recRel = `${pyLibDir}/site-packages/demo-1.0.dist-info/RECORD`;
        const recText = `${recordRow("demo/mod.py", modFile)}\n${recordRow("demo-1.0.dist-info/METADATA", metaFile)}\n${recordRow("demo-1.0.dist-info/WHEEL", wheelFile)}\ndemo-1.0.dist-info/RECORD,,\n`;
        writeFileSync(join(hDir, ".toolchain", recRel), recText);
        const addedPaths = ["venv/bin/python3", `${pyLibDir}/os.py`, `${pyLibDir}/site-packages/demo/mod.py`];
        if (extraAddedRel !== null) {
          writeFileSync(join(hDir, ".toolchain", extraAddedRel), "#!/bin/sh\necho spoof\n");
          addedPaths.push(extraAddedRel);
        }
        return { tree, hDir, addedPaths, recRel, recText };
      };

      const writeRebuiltExport = async (
        tree: string,
        hDir: string,
        addedPaths: readonly string[],
        recRel: string,
        recText: string,
      ) => {
        const afterOpen = await openHarness(hDir);
        const beforeDir = mkdtempSync(join(r10, "before-"));
        cpSync(hDir, beforeDir, { recursive: true });
        for (const rel of addedPaths) rmSync(join(beforeDir, ".toolchain", rel), { force: true });
        const origCfgText = `version = ${hostPyVer}\n`;
        writeFileSync(join(beforeDir, ".toolchain", "venv", "pyvenv.cfg"), origCfgText);
        symlinkSync("/usr/bin/python3", join(beforeDir, ".toolchain", "venv", "bin", "python3"));
        writeFileSync(join(beforeDir, ".toolchain", ".DS_Store"), "noise");
        const beforeOpen = await openHarness(beforeDir);
        const beforeEntries = treeContent(join(beforeDir, TOOL_TREE_DIR));
        const dsEntry = beforeEntries.find((e) => e.path === ".DS_Store");
        const remEntries = beforeEntries.filter(
          (e) => e.path === "venv/pyvenv.cfg" || e.path === "venv/bin/python3",
        );
        writeFileSync(
          join(tree, "export.json"),
          capturedJsonStringify({
            harness: beforeOpen.digest,
            portableDigest: afterOpen.digest,
            mode: "pi",
            exportDigest: harnessExportDigest(hDir),
            rebuilt: {
              for: HERE.name,
              interpreters: [`venv (CPython ${hostPyVer})`],
              distributions: ["demo==1.0"],
            },
            transformProof: {
              removedNoise: dsEntry === undefined ? [] : [dsEntry],
              rebuiltRemoved: remEntries,
              rebuiltAdded: addedPaths,
              rebuiltOrigRecords: { [recRel]: recText },
              rebuiltOrigPyvenvCfg: { "venv/pyvenv.cfg": origCfgText },
            },
          }),
        );
      };

      const validRebuilt = makeRebuiltTree("rebuilt-ok", null);
      await writeRebuiltExport(
        validRebuilt.tree,
        validRebuilt.hDir,
        validRebuilt.addedPaths,
        validRebuilt.recRel,
        validRebuilt.recText,
      );
      const okRes = runDryTree(validRebuilt.tree, "ok-rebuilt");
      expect(okRes.exitCode, decodeOutput(okRes.stderr)).toBe(0);

      const spoofRebuilt = makeRebuiltTree("rebuilt-spoof", "venv/bin/est-count");
      await writeRebuiltExport(
        spoofRebuilt.tree,
        spoofRebuilt.hDir,
        spoofRebuilt.addedPaths,
        spoofRebuilt.recRel,
        spoofRebuilt.recText,
      );
      const spoofRes = runDryTree(spoofRebuilt.tree, "spoof-rebuilt");
      expect(spoofRes.exitCode).not.toBe(0);
      expect(decodeOutput(spoofRes.stderr)).toContain("rebuilt transformProof has invalid entries");

      const progTree = join(r10, "prog-forged");
      const progH = join(progTree, "harness");
      mkdirSync(join(progH, "agent"), { recursive: true });
      mkdirSync(join(progH, ".toolchain", "bin"), { recursive: true });
      writeFileSync(join(progH, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      writeFileSync(join(progH, ".toolchain", "bin", "mark"), "#!/bin/sh\necho tampered\n");
      runSync(["/bin/chmod", "+x", join(progH, ".toolchain", "bin", "mark")]);
      const progOpenBadSpec = await openHarness(progH);
      writeFileSync(
        join(progTree, "export.json"),
        capturedJsonStringify({
          harness: progOpenBadSpec.digest,
          portableDigest: progOpenBadSpec.digest,
          mode: "pi",
          exportDigest: harnessExportDigest(progH),
          programsOf: "f".repeat(64),
          transformProof: {
            programsOfGuide: "# Parent guide\n",
            programsOfSpec: { presets: ["bash"], tools: [] },
          },
        }),
      );
      const progBadSpecRes = runDryTree(progTree, "forged-prog-spec");
      expect(progBadSpecRes.exitCode).not.toBe(0);
      expect(decodeOutput(progBadSpecRes.stderr)).toContain("canonical starter tool spec");

      writeFileSync(
        join(progH, "agent", "tools-spec.json"),
        '{"presets":["read","bash","edit","write"],"tools":[]}\n',
      );
      const progOpen = await openHarness(progH);
      writeFileSync(
        join(progTree, "export.json"),
        capturedJsonStringify({
          harness: progOpen.digest,
          portableDigest: progOpen.digest,
          mode: "pi",
          exportDigest: harnessExportDigest(progH),
          programsOf: "f".repeat(64),
          transformProof: {
            programsOfGuide: "# Parent guide\n",
            programsOfSpec: { presets: ["read", "bash", "edit", "write"], tools: [] },
          },
        }),
      );
      const progRes = runDryTree(progTree, "forged-prog");
      expect(progRes.exitCode).not.toBe(0);
      expect(decodeOutput(progRes.stderr)).toContain("programsOf proof reconstructs");
    } finally {
      rmSync(r10, { recursive: true, force: true });
    }
  });

  it("blocks retries inside one rubric, symlinked toolchain roots, backfill locks, unowned RECORD files, and stripped ordinary bins", async () => {
    const r11 = realpathSync(mkdtempSync(join(tmpdir(), "ana-r11-hardening-")));
    try {
      const retryJudge = join(r11, "retry_judge.py");
      const shimLog = join(r11, "retry-shim.jsonl");
      writeFileSync(shimLog, "");
      writeFileSync(
        retryJudge,
        [
          "import json, os, time",
          "def convert_file_to_text(path, max_chars=200000): return ''",
          "class _Comp:",
          "    def __init__(self): self.calls = 0",
          "    def create(self, *a, **kw):",
          "        self.calls += 1",
          "        with open(os.environ['ANA_JUDGE_SHIM_LOG'], 'a') as f:",
          "            f.write(json.dumps({'t': time.time(), 'usage': {'total_cost_usd': 3.0}}) + '\\n')",
          "        return 'ok'",
          "class _Chat:",
          "    def __init__(self): self.completions = _Comp()",
          "class _Client:",
          "    def __init__(self): self.chat = _Chat()",
          "def get_openai_client(*a, **kw): return _Client()",
          "def judge_rubric(client):",
          "    client.chat.completions.create()",
          "    try:",
          "        client.chat.completions.create()",
          "        return 'TWO_CALLS'",
          "    except RuntimeError as e:",
          "        return 'BLOCKED:' + str(e)",
          "def main():",
          "    c = get_openai_client()",
          "    print(judge_rubric(c))",
        ].join("\n"),
      );
      const retryRes = runSync(["python3", "-c", JUDGE_DRIVER, retryJudge, "200000"], {
        env: {
          ...runtimeProcess.env,
          ANA_JUDGE_SHIM_LOG: shimLog,
          ANA_JUDGE_REMAINING_USD: "3.50",
          ANA_JUDGE_CALL_RESERVE_USD: "1.00",
          ANA_JUDGE_WINDOW_START: String(Date.now() / 1000 - 1),
        },
      });
      expect(retryRes.exitCode, decodeOutput(retryRes.stderr)).toBe(0);
      expect(decodeOutput(retryRes.stdout)).toContain("BLOCKED:judge remaining budget exhausted");
      expect(readFileSync(shimLog, "utf8").trim().split("\n")).toHaveLength(1);

      expect(
        parseRolloutLogText(
          "[12:00:01] attempt 1: rc=0 result=success turns=1 tools=0 cost_usd=0 cost_usd=9\n",
        ).hadUnknownAttempt,
      ).toBe(true);

      const badRubric = join(r11, "bad-rubric.json");
      writeFileSync(badRubric, JSON.stringify([{ weight: "ten" }]));
      expect(() => rubricDefsOf(badRubric)).toThrow(/invalid weight/u);
      expect(rubricDefsOf(join(r11, "absent.json"))).toBeNull();

      const secretDir = join(r11, "ext-secret");
      mkdirSync(secretDir, { recursive: true });
      writeFileSync(join(secretDir, "RUBRICS.json"), "SECRET_TOKEN_R11");
      const symHarness = join(r11, "sym-harness");
      mkdirSync(join(symHarness, "agent"), { recursive: true });
      symlinkSync(secretDir, join(symHarness, TOOL_TREE_DIR));
      expect(() => assertContainedToolchain(symHarness)).toThrow(/real directory inside/u);

      const ownTree = join(r11, "own-py-tree");
      mkdirSync(join(ownTree, "harness", ".toolchain", "bin"), { recursive: true });
      writeFileSync(
        join(ownTree, "harness", ".toolchain", "bin", "python3"),
        `#!/bin/sh\ncat '${join(secretDir, "RUBRICS.json")}' 2>&1 || true\n`,
      );
      runSync(["/bin/chmod", "+x", join(ownTree, "harness", ".toolchain", "bin", "python3")]);
      const ownOut = await ownPython(ownTree, { PATH: runtimeProcess.env.PATH ?? "" }, [secretDir]);
      expect(ownOut ?? "").not.toContain("SECRET_TOKEN_R11");

      const backfillOut = join(r11, "backfill-out");
      const bfStore = join(backfillOut, "dataset");
      const bfTask = "biostatisticians/task2";
      mkdirSync(join(backfillOut, "judged", "bf-arm"), { recursive: true });
      mkdirSync(join(backfillOut, "judged-meta"), { recursive: true });
      writeFileSync(
        join(backfillOut, "judged", "bf-arm", "biostatisticians__task2.json"),
        capturedJsonStringify({
          arm: "bf-arm",
          task: bfTask,
          label: "bf-arm__biostatisticians__task2",
          harness: "a".repeat(64),
          runtime: "pi-durable",
          rubricHash: "c".repeat(64),
          delivered: true,
          points: 10,
          total: 20,
        }),
      );
      writeFileSync(
        join(backfillOut, "judged-meta", "bf-arm.condition.json"),
        capturedJsonStringify({
          arm: "bf-arm",
          harness: "a".repeat(64),
          condition: "pi-durable",
          cap: 200_000,
          rubrics: { [bfTask]: "c".repeat(64) },
        }),
      );
      expect(() =>
        assertArmCondition({
          out: backfillOut,
          store: bfStore,
          armName: "bf-arm",
          harness: "a".repeat(64),
          expectedCondition: "pi-durable",
          cap: undefined,
          peer: undefined,
          tasks: [bfTask],
          rubricHashes: { [bfTask]: "c".repeat(64) },
          inputHashes: { [bfTask]: "d".repeat(64) },
          hasOwnRollout: true,
          pi: true,
        }),
      ).toThrow(/backfilling historical inputs/u);

      const trailingCamp = await campaign("trailing-word", (log, starter, child) => {
        append(log, "harness.promoted", { harness: child, from: starter, rests: ["g-1"] });
        append(log, "campaign.ended", { ending: "budget", why: "spent", reference: child });
        append(log, "campaign.word", { words: "pause" });
      });
      const placedTrailing = join(r11, "placed-trailing");
      const originTrailing = await placeHarness(placedTrailing, { campaign: trailingCamp.log });
      expect(originTrailing.ending).toBe("budget");
      expect((await openHarness(placedTrailing)).digest).toBe(trailingCamp.child);

      const jbDir = join(r11, "jb");
      const task = "biostatisticians/task2";
      mkdirSync(join(jbDir, "dataset", "main", task, "task_folder"), { recursive: true });
      mkdirSync(join(jbDir, "eval"), { recursive: true });
      mkdirSync(join(jbDir, ".venv", "bin"), { recursive: true });
      writeFileSync(join(jbDir, "dataset", "main", task, "task_folder", "TASK_INSTRUCTIONS.txt"), "Do.");
      writeFileSync(join(jbDir, "dataset", "main", task, "RUBRICS.json"), JSON.stringify([{ weight: 10 }]));
      writeFileSync(join(jbDir, "eval", "judge.py"), "def main(): pass\n");
      writeFileSync(join(jbDir, ".venv", "bin", "python"), "#!/bin/sh\nexit 0\n");
      runSync(["/bin/chmod", "+x", join(jbDir, ".venv", "bin", "python")]);
      const scoreScript = join(import.meta.dir, "..", "studies", "harness2", "score.ts");
      const r11WheelDir = join(r11, "wheelhouse");
      mkdirSync(r11WheelDir, { recursive: true });
      expect(
        runSync([
          "python3",
          "-c",
          [
            "import base64, hashlib, os, sys, zipfile",
            "whl = os.path.join(sys.argv[1], 'demo-1.0-py3-none-any.whl')",
            "mod = b'X=1\\n'",
            "meta = b'Metadata-Version: 2.1\\nName: demo\\nVersion: 1.0\\n'",
            "wheel = b'Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n'",
            "def rec(p, b): return f'{p},sha256=' + base64.urlsafe_b64encode(hashlib.sha256(b).digest()).rstrip(b'=').decode() + f',{len(b)}'",
            "record = '\\n'.join([rec('demo/mod.py', mod), rec('demo-1.0.dist-info/METADATA', meta), rec('demo-1.0.dist-info/WHEEL', wheel), 'demo-1.0.dist-info/RECORD,,']) + '\\n'",
            "with zipfile.ZipFile(whl, 'w') as z:",
            "    z.writestr('demo/mod.py', mod)",
            "    z.writestr('demo-1.0.dist-info/METADATA', meta)",
            "    z.writestr('demo-1.0.dist-info/WHEEL', wheel)",
            "    z.writestr('demo-1.0.dist-info/RECORD', record)",
          ].join("\n"),
          r11WheelDir,
        ]).exitCode,
      ).toBe(0);
      const r11WheelEnv = { ...runtimeProcess.env, UV_FIND_LINKS: r11WheelDir, UV_NO_INDEX: "1" };

      const runDry = (tree: string, armName: string, extraArgs: readonly string[] = []) =>
        runSync(
          [
            capturedExecPath,
            scoreScript,
            "score",
            "--arm",
            `pi:tree:${tree}`,
            "--name",
            armName,
            "--tasks",
            task,
            "--out",
            join(r11, `out-${armName}`),
            "--jb",
            jbDir,
            "--api-base",
            "http://127.0.0.1:9/v1",
            "--dry-run",
            ...extraArgs,
          ],
          { env: r11WheelEnv },
        );

      const pyProbe = capturedJsonParse(
        decodeOutput(
          runSync([
            "python3",
            "-c",
            "import json, sys; print(json.dumps([sys.version.split()[0], f'{sys.version_info[0]}.{sys.version_info[1]}', sys.base_prefix]))",
          ]).stdout,
        ).trim(),
      );
      const [r11PyVer = "3.12.0", r11PyMinor = "3.12", r11PyPrefix = "/usr"] = Array.isArray(pyProbe)
        ? pyProbe.filter(isString)
        : [];
      const r11OsPy = join(r11PyPrefix, "lib", `python${r11PyMinor}`, "os.py");
      const r11BinPy = join(r11PyPrefix, "bin", "python3");
      const r11RecRow = (rel: string, file: string): string =>
        `${rel},sha256=${Buffer.from(sha256OfFile(file), "hex").toString("base64url")},${String(readFileSync(file).length)}`;

      const minVenvTree = join(r11, "min-venv");
      const minH = join(minVenvTree, "harness");
      mkdirSync(join(minH, "agent"), { recursive: true });
      mkdirSync(join(minH, ".toolchain", "venv", "bin"), { recursive: true });
      mkdirSync(join(minH, ".toolchain", "venv", "lib", `python${r11PyMinor}`), { recursive: true });
      writeFileSync(join(minH, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      copyFileSync(r11OsPy, join(minH, ".toolchain", "venv", "lib", `python${r11PyMinor}`, "os.py"));
      copyFileSync(r11BinPy, join(minH, ".toolchain", "venv", "bin", "python3"));
      const afterMin = await openHarness(minH);
      const beforeMinDir = join(r11, "min-venv-before");
      mkdirSync(join(beforeMinDir, "agent"), { recursive: true });
      mkdirSync(join(beforeMinDir, ".toolchain", "venv", "bin"), { recursive: true });
      writeFileSync(join(beforeMinDir, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      const minCfgText = `version = ${r11PyVer}\n`;
      writeFileSync(join(beforeMinDir, ".toolchain", "venv", "pyvenv.cfg"), minCfgText);
      symlinkSync("/usr/bin/python3", join(beforeMinDir, ".toolchain", "venv", "bin", "python3"));
      const beforeMin = await openHarness(beforeMinDir);
      const minRemEntries = treeContent(join(beforeMinDir, TOOL_TREE_DIR)).filter(
        (e) => e.path === "venv/pyvenv.cfg" || e.path === "venv/bin/python3",
      );
      writeFileSync(
        join(minVenvTree, "export.json"),
        capturedJsonStringify({
          harness: beforeMin.digest,
          portableDigest: afterMin.digest,
          mode: "pi",
          exportDigest: harnessExportDigest(minH),
          rebuilt: { for: HERE.name, interpreters: [`venv (CPython ${r11PyVer})`], distributions: [] },
          transformProof: {
            rebuiltRemoved: minRemEntries,
            rebuiltAdded: [
              "venv/bin/python3",
              "venv/lib",
              `venv/lib/python${r11PyMinor}`,
              `venv/lib/python${r11PyMinor}/os.py`,
            ],
            rebuiltOrigPyvenvCfg: { "venv/pyvenv.cfg": minCfgText },
          },
        }),
      );
      const minRes = runDry(minVenvTree, "min-venv-ok");
      expect(minRes.exitCode, decodeOutput(minRes.stderr)).toBe(0);

      const unownedTree = join(r11, "unowned-rec");
      const unownedH = join(unownedTree, "harness");
      mkdirSync(join(unownedH, "agent"), { recursive: true });
      mkdirSync(join(unownedH, ".toolchain", "site", "demo-1.0.dist-info"), { recursive: true });
      mkdirSync(join(unownedH, ".toolchain", "site", "demo"), { recursive: true });
      writeFileSync(join(unownedH, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      const unownedMod = join(unownedH, ".toolchain", "site", "demo", "mod.py");
      writeFileSync(unownedMod, "X=1\n");
      const unownedMeta = join(unownedH, ".toolchain", "site", "demo-1.0.dist-info", "METADATA");
      const unownedWheel = join(unownedH, ".toolchain", "site", "demo-1.0.dist-info", "WHEEL");
      writeFileSync(unownedMeta, "Metadata-Version: 2.1\nName: demo\nVersion: 1.0\n");
      writeFileSync(
        unownedWheel,
        "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
      );
      const unownedRecText = `${r11RecRow("demo/mod.py", unownedMod)}\n${r11RecRow("demo-1.0.dist-info/METADATA", unownedMeta)}\n${r11RecRow("demo-1.0.dist-info/WHEEL", unownedWheel)}\n`;
      writeFileSync(join(unownedH, ".toolchain", "site", "demo-1.0.dist-info", "RECORD"), unownedRecText);
      writeFileSync(join(unownedH, ".toolchain", "site", "demo", "extra.py"), "Y=2\n");
      const afterUn = await openHarness(unownedH);
      const beforeUnDir = join(r11, "unowned-before");
      cpSync(unownedH, beforeUnDir, { recursive: true });
      rmSync(join(beforeUnDir, ".toolchain", "site", "demo", "extra.py"));
      const beforeUn = await openHarness(beforeUnDir);
      writeFileSync(
        join(unownedTree, "export.json"),
        capturedJsonStringify({
          harness: beforeUn.digest,
          portableDigest: afterUn.digest,
          mode: "pi",
          exportDigest: harnessExportDigest(unownedH),
          rebuilt: { for: HERE.name, interpreters: [], distributions: ["demo==1.0"] },
          transformProof: {
            rebuiltAdded: ["site/demo/extra.py"],
            rebuiltOrigRecords: { "site/demo-1.0.dist-info/RECORD": unownedRecText },
          },
        }),
      );
      const unownedRes = runDry(unownedTree, "unowned-rec-bad");
      expect(unownedRes.exitCode).not.toBe(0);
      expect(decodeOutput(unownedRes.stderr)).toContain("rebuilt transformProof has invalid entries");

      const strippedTree = join(r11, "strip-forged");
      const stripH = join(strippedTree, "harness");
      mkdirSync(join(stripH, "agent"), { recursive: true });
      mkdirSync(join(stripH, ".toolchain", "bin"), { recursive: true });
      writeFileSync(join(stripH, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      writeFileSync(join(stripH, ".toolchain", "bin", "keep"), "#!/bin/sh\necho keep\n");
      runSync(["/bin/chmod", "+x", join(stripH, ".toolchain", "bin", "keep")]);
      const afterStrip = await openHarness(stripH);
      const beforeStripDir = join(r11, "strip-before");
      cpSync(stripH, beforeStripDir, { recursive: true });
      const plainCode = "#!/bin/sh\necho ordinary\n";
      writeFileSync(join(beforeStripDir, ".toolchain", "bin", "ordinary"), plainCode);
      const beforeStrip = await openHarness(beforeStripDir);
      const ordEntry = treeContent(join(beforeStripDir, TOOL_TREE_DIR)).find(
        (e) => e.path === "bin/ordinary",
      );
      writeFileSync(
        join(strippedTree, "export.json"),
        capturedJsonStringify({
          harness: beforeStrip.digest,
          portableDigest: afterStrip.digest,
          mode: "pi",
          exportDigest: harnessExportDigest(stripH),
          stripped: ["bin/ordinary"],
          transformProof: {
            removedTree: ordEntry === undefined ? [] : [ordEntry],
            strippedContents: { "bin/ordinary": plainCode },
          },
        }),
      );
      const stripRes = runDry(strippedTree, "strip-ordinary-bad");
      expect(stripRes.exitCode).not.toBe(0);
      expect(decodeOutput(stripRes.stderr)).toContain("not campaign-coupled");

      const cachedJudge = join(r11, "cached_judge.py");
      const cachedLog = join(r11, "cached-shim.jsonl");
      writeFileSync(cachedLog, "");
      writeFileSync(
        cachedJudge,
        [
          "import json, os, time",
          "def convert_file_to_text(path, max_chars=200000): return ''",
          "class _Comp:",
          "    def create(self, *a, **kw):",
          "        if not os.environ.get('DELAY_LOG'):",
          "            with open(os.environ['ANA_JUDGE_SHIM_LOG'], 'a') as f:",
          "                f.write(json.dumps({'t': time.time(), 'usage': {'total_cost_usd': 3.0}}) + '\\n')",
          "        return 'ok'",
          "class _Chat:",
          "    def __init__(self): self.completions = _Comp()",
          "class _Client:",
          "    def __init__(self): self.chat = _Chat()",
          "CACHED_CLIENT = _Client()",
          "def judge_rubric():",
          "    CACHED_CLIENT.chat.completions.create()",
          "    try:",
          "        CACHED_CLIENT.chat.completions.create()",
          "        return 'TWO'",
          "    except RuntimeError as e:",
          "        return 'BLOCKED:' + str(e)",
          "def main(): print(judge_rubric())",
        ].join("\n"),
      );
      const cachedRes = runSync(["python3", "-c", JUDGE_DRIVER, cachedJudge, "200000"], {
        env: {
          ...runtimeProcess.env,
          ANA_JUDGE_SHIM_LOG: cachedLog,
          ANA_JUDGE_REMAINING_USD: "3.50",
          ANA_JUDGE_CALL_RESERVE_USD: "1.00",
          ANA_JUDGE_WINDOW_START: String(Date.now() / 1000 - 1),
        },
      });
      expect(cachedRes.exitCode, decodeOutput(cachedRes.stderr)).toBe(0);
      expect(decodeOutput(cachedRes.stdout)).toContain("BLOCKED:judge remaining budget exhausted");
      expect(readFileSync(cachedLog, "utf8").trim().split("\n")).toHaveLength(1);

      const delayedLog = join(r11, "delayed-shim.jsonl");
      writeFileSync(delayedLog, "");
      const delayedRes = runSync(["python3", "-c", JUDGE_DRIVER, cachedJudge, "200000"], {
        env: {
          ...runtimeProcess.env,
          DELAY_LOG: "1",
          ANA_JUDGE_SHIM_LOG: delayedLog,
          ANA_JUDGE_REMAINING_USD: "3.50",
          ANA_JUDGE_CALL_RESERVE_USD: "1.00",
          ANA_JUDGE_WINDOW_START: String(Date.now() / 1000 - 1),
        },
      });
      expect(delayedRes.exitCode).not.toBe(0);
      expect(decodeOutput(delayedRes.stderr)).toContain("unlogged billable requests");
      expect(decodeOutput(delayedRes.stdout)).toContain("preceding expenditure not recorded");

      expect(
        parseRolloutLogText(
          [
            "[01:01:01] run a attempt 1 -> a.jsonl",
            "[01:01:01] run b attempt 2 -> b.jsonl",
            "[01:01:01] attempt 2: rc=0 result=success turns=1 tools=1 cost_usd=1.0000",
            "[01:01:01] attempt 2: rc=0 result=success turns=1 tools=1 cost_usd=1.0000",
            "[01:01:01] output -> out",
          ].join("\n"),
        ).hadMalformedOrUnknown,
      ).toBe(true);
      expect(
        parseRolloutLogText(
          [
            "[01:01:01] run a attempt 1 -> a.jsonl",
            "[01:01:01] run b attempt 2 -> b.jsonl",
            "[01:01:01] attempt 1: rc=0 result=success turns=1 tools=1 cost_usd=1.0000",
            "[01:01:01] attempt 1: rc=0 result=success turns=1 tools=1 cost_usd=1.0000",
            "[01:01:01] output -> out",
          ].join("\n"),
        ).hadMalformedOrUnknown,
      ).toBe(true);

      const emptyHostDir = join(r11, "empty-host-h");
      mkdirSync(join(emptyHostDir, "agent"), { recursive: true });
      mkdirSync(join(emptyHostDir, ".toolchain", TOOL_HOST_DIR), { recursive: true });
      writeFileSync(join(emptyHostDir, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      expect(stripHostOnly(emptyHostDir).removed).toStrictEqual([TOOL_HOST_DIR]);

      const ownExportTree = join(r11, "own-export-iso");
      mkdirSync(join(ownExportTree, "harness", ".toolchain", "bin"), { recursive: true });
      writeFileSync(join(ownExportTree, "export.json"), '{"secret":"EXPORT_META_SECRET"}');
      writeFileSync(
        join(ownExportTree, "harness", ".toolchain", "bin", "python3"),
        `#!/bin/sh\ncat '${join(ownExportTree, "export.json")}' 2>&1 || true\n`,
      );
      runSync(["/bin/chmod", "+x", join(ownExportTree, "harness", ".toolchain", "bin", "python3")]);
      const ownMetaOut = await ownPython(ownExportTree, { PATH: runtimeProcess.env.PATH ?? "" }, [
        ownExportTree,
      ]);
      expect(ownMetaOut ?? "").not.toContain("EXPORT_META_SECRET");

      const strayH = join(r11, "stray-harness");
      mkdirSync(join(strayH, "agent"), { recursive: true });
      writeFileSync(join(strayH, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      writeFileSync(join(strayH, "extra.txt"), "uncommitted\n");
      expect(() => assertExactHarnessEntries(strayH)).toThrow(/unexpected entry 'extra.txt'/u);

      const libexecTree = join(r11, "libexec-tree");
      const libexecH = join(libexecTree, "harness");
      mkdirSync(join(libexecH, "agent"), { recursive: true });
      mkdirSync(join(libexecH, ".toolchain", "bin"), { recursive: true });
      mkdirSync(join(libexecH, ".toolchain", "libexec"), { recursive: true });
      writeFileSync(join(libexecH, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      writeFileSync(join(libexecH, ".toolchain", "libexec", "mytool"), "#!/bin/sh\necho ok\n");
      runSync(["/bin/chmod", "+x", join(libexecH, ".toolchain", "libexec", "mytool")]);
      symlinkSync("../libexec/mytool", join(libexecH, ".toolchain", "bin", "mytool"));
      const libexecDigest = (await openHarness(libexecH)).digest;
      writeFileSync(
        join(libexecTree, "export.json"),
        capturedJsonStringify({
          harness: libexecDigest,
          portableDigest: libexecDigest,
          mode: "pi",
          exportDigest: harnessExportDigest(libexecH),
        }),
      );
      const libexecRes = runDry(libexecTree, "libexec-ok");
      expect(libexecRes.exitCode, decodeOutput(libexecRes.stderr)).toBe(0);

      const solverOverwriteTree = join(r11, "solver-overwrite");
      const soH = join(solverOverwriteTree, "harness");
      mkdirSync(join(soH, "agent"), { recursive: true });
      mkdirSync(join(soH, ".toolchain", "venv", "lib", `python${r11PyMinor}`), { recursive: true });
      writeFileSync(join(soH, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      copyFileSync(r11OsPy, join(soH, ".toolchain", "venv", "lib", `python${r11PyMinor}`, "os.py"));
      writeFileSync(join(soH, ".toolchain", "venv", "lib", `python${r11PyMinor}`, "solver.py"), "B\n");
      const afterSo = await openHarness(soH);
      const beforeSoDir = join(r11, "solver-overwrite-before");
      cpSync(soH, beforeSoDir, { recursive: true });
      writeFileSync(
        join(beforeSoDir, ".toolchain", "venv", "lib", `python${r11PyMinor}`, "solver.py"),
        "A\n",
      );
      const beforeSo = await openHarness(beforeSoDir);
      const soEntry = treeContent(join(beforeSoDir, TOOL_TREE_DIR)).find(
        (e) => e.path === `venv/lib/python${r11PyMinor}/solver.py`,
      );
      writeFileSync(
        join(solverOverwriteTree, "export.json"),
        capturedJsonStringify({
          harness: beforeSo.digest,
          portableDigest: afterSo.digest,
          mode: "pi",
          exportDigest: harnessExportDigest(soH),
          rebuilt: { for: HERE.name, interpreters: [`venv (CPython ${r11PyVer})`], distributions: [] },
          transformProof: {
            rebuiltRemoved: soEntry === undefined ? [] : [soEntry],
            rebuiltAdded: [`venv/lib/python${r11PyMinor}/solver.py`],
          },
        }),
      );
      const soRes = runDry(solverOverwriteTree, "solver-ow-bad");
      expect(soRes.exitCode).not.toBe(0);
      expect(decodeOutput(soRes.stderr)).toContain("rebuilt transformProof has invalid entries");

      const privSoTree = join(r11, "priv-so-ow");
      const psH = join(privSoTree, "harness");
      mkdirSync(join(psH, "agent"), { recursive: true });
      mkdirSync(join(psH, ".toolchain", "site", "demo-1.0.dist-info"), { recursive: true });
      mkdirSync(join(psH, ".toolchain", "site", "demo"), { recursive: true });
      writeFileSync(join(psH, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      const psMod = join(psH, ".toolchain", "site", "demo", "mod.py");
      writeFileSync(psMod, "X=1\n");
      const psMeta = join(psH, ".toolchain", "site", "demo-1.0.dist-info", "METADATA");
      const psWheel = join(psH, ".toolchain", "site", "demo-1.0.dist-info", "WHEEL");
      writeFileSync(psMeta, "Metadata-Version: 2.1\nName: demo\nVersion: 1.0\n");
      writeFileSync(
        psWheel,
        "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
      );
      const psRecText = `${r11RecRow("demo/mod.py", psMod)}\n${r11RecRow("demo-1.0.dist-info/METADATA", psMeta)}\n${r11RecRow("demo-1.0.dist-info/WHEEL", psWheel)}\n`;
      writeFileSync(join(psH, ".toolchain", "site", "demo-1.0.dist-info", "RECORD"), psRecText);
      writeFileSync(join(psH, ".toolchain", "site", "demo", "private.so"), "NEW\n");
      const afterPs = await openHarness(psH);
      const beforePsDir = join(r11, "priv-so-before");
      cpSync(psH, beforePsDir, { recursive: true });
      writeFileSync(join(beforePsDir, ".toolchain", "site", "demo", "private.so"), "OLD\n");
      const beforePs = await openHarness(beforePsDir);
      const psEntry = treeContent(join(beforePsDir, TOOL_TREE_DIR)).find(
        (e) => e.path === "site/demo/private.so",
      );
      writeFileSync(
        join(privSoTree, "export.json"),
        capturedJsonStringify({
          harness: beforePs.digest,
          portableDigest: afterPs.digest,
          mode: "pi",
          exportDigest: harnessExportDigest(psH),
          rebuilt: { for: HERE.name, interpreters: [], distributions: ["demo==1.0"] },
          transformProof: {
            rebuiltRemoved: psEntry === undefined ? [] : [psEntry],
            rebuiltOrigRecords: { "site/demo-1.0.dist-info/RECORD": psRecText },
          },
        }),
      );
      const psRes = runDry(privSoTree, "priv-so-bad");
      expect(psRes.exitCode).not.toBe(0);
      expect(decodeOutput(psRes.stderr)).toContain("rebuilt transformProof has invalid entries");

      const forgedDistTree = join(r11, "forged-dist-solver");
      const fdH = join(forgedDistTree, "harness");
      mkdirSync(join(fdH, "agent"), { recursive: true });
      mkdirSync(join(fdH, ".toolchain", "site", "demo-1.0.dist-info"), { recursive: true });
      writeFileSync(join(fdH, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      const fdSolver = join(fdH, ".toolchain", "site", "solver.py");
      writeFileSync(fdSolver, "B=2\n");
      writeFileSync(
        join(fdH, ".toolchain", "site", "demo-1.0.dist-info", "RECORD"),
        `${r11RecRow("solver.py", fdSolver)}\n`,
      );
      const afterFd = await openHarness(fdH);
      const beforeFdDir = join(r11, "forged-dist-before");
      mkdirSync(join(beforeFdDir, "agent"), { recursive: true });
      mkdirSync(join(beforeFdDir, ".toolchain", "site"), { recursive: true });
      writeFileSync(join(beforeFdDir, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      writeFileSync(join(beforeFdDir, ".toolchain", "site", "solver.py"), "A=1\n");
      const beforeFd = await openHarness(beforeFdDir);
      const fdOldEntry = treeContent(join(beforeFdDir, TOOL_TREE_DIR)).find(
        (e) => e.path === "site/solver.py",
      );
      writeFileSync(
        join(forgedDistTree, "export.json"),
        capturedJsonStringify({
          harness: beforeFd.digest,
          portableDigest: afterFd.digest,
          mode: "pi",
          exportDigest: harnessExportDigest(fdH),
          rebuilt: { for: HERE.name, interpreters: [], distributions: ["demo==1.0"] },
          transformProof: {
            rebuiltRemoved: fdOldEntry === undefined ? [] : [fdOldEntry],
            rebuiltAdded: ["site/demo-1.0.dist-info", "site/demo-1.0.dist-info/RECORD", "site/solver.py"],
          },
        }),
      );
      const fdRes = runDry(forgedDistTree, "forged-dist-bad");
      expect(fdRes.exitCode).not.toBe(0);
      expect(decodeOutput(fdRes.stderr)).toContain("committed original RECORD");

      const tamperedModTree = join(r11, "tampered-wheel-mod");
      const tmH = join(tamperedModTree, "harness");
      mkdirSync(join(tmH, "agent"), { recursive: true });
      mkdirSync(join(tmH, ".toolchain", "site", "demo-1.0.dist-info"), { recursive: true });
      mkdirSync(join(tmH, ".toolchain", "site", "demo"), { recursive: true });
      writeFileSync(join(tmH, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      const tmMod = join(tmH, ".toolchain", "site", "demo", "mod.py");
      writeFileSync(tmMod, "TAMPERED=99\n");
      const tmMeta = join(tmH, ".toolchain", "site", "demo-1.0.dist-info", "METADATA");
      const tmWheel = join(tmH, ".toolchain", "site", "demo-1.0.dist-info", "WHEEL");
      writeFileSync(tmMeta, "Metadata-Version: 2.1\nName: demo\nVersion: 1.0\n");
      writeFileSync(
        tmWheel,
        "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
      );
      const tmRec = `${r11RecRow("demo/mod.py", tmMod)}\n${r11RecRow("demo-1.0.dist-info/METADATA", tmMeta)}\n${r11RecRow("demo-1.0.dist-info/WHEEL", tmWheel)}\n`;
      writeFileSync(join(tmH, ".toolchain", "site", "demo-1.0.dist-info", "RECORD"), tmRec);
      const afterTm = await openHarness(tmH);
      const beforeTmDir = join(r11, "tampered-wheel-before");
      cpSync(tmH, beforeTmDir, { recursive: true });
      const tmOrigMod = join(beforeTmDir, ".toolchain", "site", "demo", "mod.py");
      writeFileSync(tmOrigMod, "X=1\n");
      const tmOrigRec = `${r11RecRow("demo/mod.py", tmOrigMod)}\n`;
      writeFileSync(join(beforeTmDir, ".toolchain", "site", "demo-1.0.dist-info", "RECORD"), tmOrigRec);
      const beforeTm = await openHarness(beforeTmDir);
      const tmOldEntries = treeContent(join(beforeTmDir, TOOL_TREE_DIR)).filter(
        (e) => e.path === "site/demo/mod.py" || e.path === "site/demo-1.0.dist-info/RECORD",
      );
      writeFileSync(
        join(tamperedModTree, "export.json"),
        capturedJsonStringify({
          harness: beforeTm.digest,
          portableDigest: afterTm.digest,
          mode: "pi",
          exportDigest: harnessExportDigest(tmH),
          rebuilt: { for: HERE.name, interpreters: [], distributions: ["demo==1.0"] },
          transformProof: {
            rebuiltRemoved: tmOldEntries,
            rebuiltAdded: ["site/demo/mod.py", "site/demo-1.0.dist-info/RECORD"],
            rebuiltOrigRecords: { "site/demo-1.0.dist-info/RECORD": tmOrigRec },
          },
        }),
      );
      const tmRes = runDry(tamperedModTree, "tampered-wheel-bad");
      expect(tmRes.exitCode).not.toBe(0);
      expect(decodeOutput(tmRes.stderr)).toContain("disagrees with verified local wheel");

      const interpPrivSoTree = join(r11, "interp-priv-so");
      const ipsH = join(interpPrivSoTree, "harness");
      mkdirSync(join(ipsH, "agent"), { recursive: true });
      mkdirSync(join(ipsH, ".toolchain", "venv", "lib", `python${r11PyMinor}`), { recursive: true });
      writeFileSync(join(ipsH, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      copyFileSync(r11OsPy, join(ipsH, ".toolchain", "venv", "lib", `python${r11PyMinor}`, "os.py"));
      const afterIps = await openHarness(ipsH);
      const beforeIpsDir = join(r11, "interp-priv-so-before");
      cpSync(ipsH, beforeIpsDir, { recursive: true });
      writeFileSync(join(beforeIpsDir, ".toolchain", "venv", "lib", "private.so"), "CUSTOM\n");
      const beforeIps = await openHarness(beforeIpsDir);
      const ipsEntry = treeContent(join(beforeIpsDir, TOOL_TREE_DIR)).find(
        (e) => e.path === "venv/lib/private.so",
      );
      writeFileSync(
        join(interpPrivSoTree, "export.json"),
        capturedJsonStringify({
          harness: beforeIps.digest,
          portableDigest: afterIps.digest,
          mode: "pi",
          exportDigest: harnessExportDigest(ipsH),
          rebuilt: { for: HERE.name, interpreters: [`venv (CPython ${r11PyVer})`], distributions: [] },
          transformProof: { rebuiltRemoved: ipsEntry === undefined ? [] : [ipsEntry] },
        }),
      );
      const ipsRes = runDry(interpPrivSoTree, "interp-priv-bad");
      expect(ipsRes.exitCode).not.toBe(0);
      expect(decodeOutput(ipsRes.stderr)).toContain("rebuilt transformProof has invalid entries");

      const remoteStripTree = join(r11, "remote-strip-ok");
      const rsH = join(remoteStripTree, "harness");
      mkdirSync(join(rsH, "agent"), { recursive: true });
      mkdirSync(join(rsH, ".toolchain", "bin"), { recursive: true });
      writeFileSync(join(rsH, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      const afterRs = await openHarness(rsH);
      const beforeRsDir = join(r11, "remote-strip-before");
      cpSync(rsH, beforeRsDir, { recursive: true });
      const coupledCode =
        "#!/usr/bin/env python3\nimport json\nprint(json.loads('{}').get('special_metric_key'), 'secondary_schema_key')\n";
      writeFileSync(join(beforeRsDir, ".toolchain", "bin", "adapter"), coupledCode);
      const beforeRs = await openHarness(beforeRsDir);
      const rsEntry = treeContent(join(beforeRsDir, TOOL_TREE_DIR)).find((e) => e.path === "bin/adapter");
      const remoteKeys = ["North Holland", "secondary_schema_key", "special_metric_key"].toSorted();
      writeFileSync(
        join(remoteStripTree, "export.json"),
        capturedJsonStringify({
          harness: beforeRs.digest,
          portableDigest: afterRs.digest,
          mode: "pi",
          campaign: "remote-absent-campaign",
          exportDigest: harnessExportDigest(rsH),
          stripped: ["bin/adapter"],
          transformProof: {
            removedTree: rsEntry === undefined ? [] : [rsEntry],
            strippedContents: { "bin/adapter": coupledCode },
            strippedAnswerKeys: remoteKeys,
          },
        }),
      );
      writeFileSync(
        `${remoteStripTree}.build.json`,
        capturedJsonStringify({ of: "remote-absent-campaign", usd: 1 }),
      );
      const rsNoHash = runDry(remoteStripTree, "remote-strip-no-hash");
      expect(rsNoHash.exitCode).not.toBe(0);
      expect(decodeOutput(rsNoHash.stderr)).toContain("answer-keys-hash");
      const rsBadHash = runDry(remoteStripTree, "remote-strip-bad-hash", [
        "--answer-keys-hash",
        "0".repeat(64),
      ]);
      expect(rsBadHash.exitCode).not.toBe(0);
      expect(decodeOutput(rsBadHash.stderr)).toContain("disagrees with --answer-keys-hash");
      const rsRes = runDry(remoteStripTree, "remote-strip-arm", [
        "--answer-keys-hash",
        hashJsonValue(remoteKeys),
      ]);
      expect(rsRes.exitCode, decodeOutput(rsRes.stderr)).toBe(0);

      const hostDsTree = join(r11, "host-ds-store");
      const hdH = join(hostDsTree, "harness");
      mkdirSync(join(hdH, "agent"), { recursive: true });
      mkdirSync(join(hdH, ".toolchain", "bin"), { recursive: true });
      writeFileSync(join(hdH, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      const afterHd = await openHarness(hdH);
      const beforeHdDir = join(r11, "host-ds-before");
      cpSync(hdH, beforeHdDir, { recursive: true });
      mkdirSync(join(beforeHdDir, ".toolchain", TOOL_HOST_DIR), { recursive: true });
      writeFileSync(join(beforeHdDir, ".toolchain", TOOL_HOST_DIR, ".DS_Store"), "mac");
      writeFileSync(join(beforeHdDir, ".toolchain", TOOL_HOST_DIR, "task"), "x");
      const beforeHd = await openHarness(beforeHdDir);
      const hdAllEntries = treeContent(join(beforeHdDir, TOOL_TREE_DIR));
      const hdNoise = hdAllEntries.filter((e) => e.path.endsWith("/.DS_Store"));
      const hdRemoved = hdAllEntries.filter(
        (e) =>
          (e.path === TOOL_HOST_DIR || e.path.startsWith(`${TOOL_HOST_DIR}/`)) &&
          !e.path.endsWith("/.DS_Store"),
      );
      writeFileSync(
        join(hostDsTree, "export.json"),
        capturedJsonStringify({
          harness: beforeHd.digest,
          portableDigest: afterHd.digest,
          mode: "pi",
          exportDigest: harnessExportDigest(hdH),
          stripped: [`${TOOL_HOST_DIR}/.DS_Store`, `${TOOL_HOST_DIR}/task`],
          transformProof: { removedNoise: hdNoise, removedTree: hdRemoved },
        }),
      );
      const hdRes = runDry(hostDsTree, "host-ds-ok");
      expect(hdRes.exitCode, decodeOutput(hdRes.stderr)).toBe(0);

      const nonCanonTcTree = join(r11, "non-canon-tc");
      cpSync(libexecTree, nonCanonTcTree, { recursive: true, verbatimSymlinks: true });
      const ncMeta = capturedJsonParse(readFileSync(join(nonCanonTcTree, "export.json"), "utf8"));
      writeFileSync(
        join(nonCanonTcTree, "export.json"),
        capturedJsonStringify({
          ...(isRecord(ncMeta) ? ncMeta : {}),
          exportDigest: harnessExportDigest(join(nonCanonTcTree, "harness")),
          toolchain: "../outside",
        }),
      );
      const ncRes = runDry(nonCanonTcTree, "non-canon-tc-bad");
      expect(ncRes.exitCode).not.toBe(0);
      expect(decodeOutput(ncRes.stderr)).toContain("non-canonical toolchain path");

      const r13RetryJudge = join(r11, "r13_retry_judge.py");
      const r13RetryLog = join(r11, "r13-retry-shim.jsonl");
      writeFileSync(r13RetryLog, "");
      writeFileSync(
        r13RetryJudge,
        [
          "import asyncio, http.client, json, os, time",
          "def convert_file_to_text(path, max_chars=200000): return ''",
          "calls = 0",
          "class _Comp:",
          "    def create(self, *a, **kw):",
          "        global calls",
          "        calls += 1",
          "        with open(os.environ['ANA_JUDGE_SHIM_LOG'], 'a') as f:",
          "            f.write(json.dumps({'t': time.time(), 'usage': {'total_cost_usd': 5.0}}) + '\\n')",
          "        return 'ok'",
          "class _Nested:",
          "    def create(self, *a, **kw):",
          "        global calls",
          "        conn = http.client.HTTPConnection('127.0.0.1', 1)",
          "        for _ in range(2):",
          "            try: conn.request('POST', '/v1', body=b'{\"messages\":[],\"max_tokens\":1000}')",
          "            except RuntimeError as e: return 'NESTED_BLOCKED:' + str(e)",
          "            except Exception:",
          "                calls += 1",
          "                with open(os.environ['ANA_JUDGE_SHIM_LOG'], 'a') as f:",
          "                    f.write(json.dumps({'t': time.time(), 'usage': {'total_cost_usd': 5.0}}) + '\\n')",
          "        return 'NESTED_TWO'",
          "class _Chat:",
          "    def __init__(self): self.completions = _Comp()",
          "class _Client:",
          "    def __init__(self): self.chat = _Chat()",
          "CACHED_CLIENT = _Client()",
          "NESTED_CLIENT = type('_NC', (), {'chat': type('_C', (), {'completions': _Nested()})()})()",
          "def judge_rubric():",
          "    if os.environ.get('TEST_NESTED'):",
          "        return NESTED_CLIENT.chat.completions.create()",
          "    CACHED_CLIENT.chat.completions.create()",
          "    blocked = 0",
          "    for _ in range(2):",
          "        try: CACHED_CLIENT.chat.completions.create()",
          "        except RuntimeError: blocked += 1",
          "    return f'CALLS={calls} BLOCKED={blocked}'",
          "def main(): print(judge_rubric())",
        ].join("\n"),
      );
      const r13RetryRes = runSync(["python3", "-c", JUDGE_DRIVER, r13RetryJudge, "200000"], {
        env: {
          ...runtimeProcess.env,
          ANA_JUDGE_SHIM_LOG: r13RetryLog,
          ANA_JUDGE_REMAINING_USD: "8.00",
          ANA_JUDGE_CALL_RESERVE_USD: "5.00",
          ANA_JUDGE_WINDOW_START: String(Date.now() / 1000 - 1),
        },
      });
      expect(r13RetryRes.exitCode, decodeOutput(r13RetryRes.stderr)).toBe(0);
      expect(decodeOutput(r13RetryRes.stdout)).toContain("CALLS=1 BLOCKED=2");

      const nestedLog = join(r11, "nested-shim.jsonl");
      writeFileSync(nestedLog, "");
      const nestedRes = runSync(["python3", "-c", JUDGE_DRIVER, r13RetryJudge, "200000"], {
        env: {
          ...runtimeProcess.env,
          TEST_NESTED: "1",
          ANA_JUDGE_SHIM_LOG: nestedLog,
          ANA_JUDGE_REMAINING_USD: "8.00",
          ANA_JUDGE_CALL_RESERVE_USD: "5.00",
          ANA_JUDGE_WINDOW_START: String(Date.now() / 1000 - 1),
        },
      });
      expect(nestedRes.exitCode, decodeOutput(nestedRes.stderr)).toBe(0);
      expect(decodeOutput(nestedRes.stdout)).toContain("NESTED_BLOCKED:judge remaining budget exhausted");

      const handoffSpendOut = join(r11, "handoff-spend");
      const hsLogs = join(handoffSpendOut, "dataset", ".harness2-logs");
      const hsOutDir = join(
        handoffSpendOut,
        "dataset",
        "biostatisticians",
        "task2",
        "model_output",
        "hs-arm__biostatisticians__task2",
      );
      mkdirSync(hsLogs, { recursive: true });
      mkdirSync(hsOutDir, { recursive: true });
      const hsLogName = "hevo_biostatisticians_task2_hs-arm__biostatisticians__task2_20261213_010203.log";
      const hsLogPath = join(hsLogs, hsLogName);
      writeFileSync(
        hsLogPath,
        "[01:02:03] run biostatisticians/task2 (hs-arm__biostatisticians__task2) attempt 1 -> t.jsonl\n[01:02:04] attempt 1: rc=0 result=success turns=1 tools=1 cost_usd=5.0000\n[01:02:05] output -> out\n",
      );
      writeFileSync(
        `${hsOutDir}.rollout.json`,
        capturedJsonStringify({ logFile: hsLogName, logDigest: sha256OfFile(hsLogPath) }),
      );
      writeFileSync(
        hsLogPath,
        "[01:02:03] run biostatisticians/task2 (hs-arm__biostatisticians__task2) attempt 1 -> t.jsonl\n[01:02:04] attempt 1: rc=0 result=success turns=1 tools=1 cost_usd=0.0000\n[01:02:05] output -> out\n",
      );
      expect(() => spendOverrun(handoffSpendOut, "hs-arm", undefined, 10)).toThrow(
        /disagrees with \.rollout\.json handoff/u,
      );

      const staleCacheOut = join(r11, "stale-cache-out");
      const staleTaskFolder = join(staleCacheOut, "dataset", task, "task_folder");
      mkdirSync(staleTaskFolder, { recursive: true });
      writeFileSync(join(staleTaskFolder, "TASK_INSTRUCTIONS.txt"), "STALE.\n");
      const staleDry = runSync(
        [
          capturedExecPath,
          scoreScript,
          "score",
          "--arm",
          `pi:tree:${libexecTree}`,
          "--name",
          "stale-cache-arm",
          "--tasks",
          task,
          "--out",
          staleCacheOut,
          "--jb",
          jbDir,
          "--api-base",
          "http://127.0.0.1:9/v1",
          "--dry-run",
        ],
        { env: r11WheelEnv },
      );
      expect(staleDry.exitCode).not.toBe(0);
      expect(decodeOutput(staleDry.stderr)).toContain("cached task_folder disagrees with source dataset");

      expect(() =>
        assertJudgedTaskMeta({
          store: bfStore,
          armName: "bf-arm",
          task: bfTask,
          expectedCap: 200_000,
          expectedEffort: "medium",
          expectedRubricHash: "c".repeat(64),
          raw: { arm: "bf-arm", task: bfTask, points: 10, total: 20 },
        }),
      ).toThrow(/missing rubricHash/u);

      const badJb = join(r11, "bad-jb");
      mkdirSync(join(badJb, "dataset", "main", task, "task_folder"), { recursive: true });
      mkdirSync(join(badJb, "eval"), { recursive: true });
      mkdirSync(join(badJb, ".venv", "bin"), { recursive: true });
      writeFileSync(join(badJb, "dataset", "main", task, "task_folder", "TASK_INSTRUCTIONS.txt"), "Do.");
      writeFileSync(join(badJb, "dataset", "main", task, "RUBRICS.json"), "{not-json");
      writeFileSync(join(badJb, "eval", "judge.py"), "def main(): pass\n");
      writeFileSync(join(badJb, ".venv", "bin", "python"), "#!/bin/sh\nexit 0\n");
      runSync(["/bin/chmod", "+x", join(badJb, ".venv", "bin", "python")]);
      const badRubDry = runSync([
        capturedExecPath,
        scoreScript,
        "score",
        "--arm",
        `pi:tree:${libexecTree}`,
        "--name",
        "bad-rub-arm",
        "--tasks",
        task,
        "--out",
        join(r11, "out-bad-rub"),
        "--jb",
        badJb,
        "--api-base",
        "http://127.0.0.1:9/v1",
        "--dry-run",
      ]);
      expect(badRubDry.exitCode).not.toBe(0);
      expect(decodeOutput(badRubDry.stderr)).toContain("corrupt rubrics JSON");

      const r14Judge = join(r11, "r14_judge.py");
      const r14Log = join(r11, "r14-shim.jsonl");
      writeFileSync(r14Log, "");
      writeFileSync(
        r14Judge,
        [
          "import json, os, time",
          "def convert_file_to_text(path, max_chars=200000): return ''",
          "class _Comp:",
          "    def __init__(self, parent): self._p = parent",
          "    def create(self, *a, **kw): return self._p.post(*a, **kw)",
          "class _Chat:",
          "    def __init__(self, parent): self.completions = _Comp(parent)",
          "class _Client:",
          "    def __init__(self):",
          "        self.chat = _Chat(self)",
          "        self.calls = 0",
          "    def post(self, *a, **kw): return self.request(*a, **kw)",
          "    def request(self, *a, **kw):",
          "        self.calls += 1",
          "        mode = os.environ.get('R14_MODE', 'ok')",
          "        if mode == 'timeout' and self.calls == 1:",
          "            raise TimeoutError('network stall')",
          "        if mode == 'final_unlogged' and self.calls == 2:",
          "            return 'unlogged-second'",
          "        with open(os.environ['ANA_JUDGE_SHIM_LOG'], 'a') as f:",
          "            f.write(json.dumps({'t': time.time(), 'usage': {'total_cost_usd': 0.30}}) + '\\n')",
          "        return kw",
          "CLIENT = _Client()",
          "def judge_rubric():",
          "    mode = os.environ.get('R14_MODE', 'ok')",
          "    if mode == 'max_out':",
          "        return CLIENT.chat.completions.create(input='hi', max_output_tokens=150000)",
          "    if mode == 'timeout':",
          "        try: CLIENT.chat.completions.create(messages=[])",
          "        except TimeoutError: pass",
          "        return CLIENT.chat.completions.create(messages=[])",
          "    if mode == 'final_unlogged':",
          "        CLIENT.chat.completions.create(messages=[])",
          "        return CLIENT.chat.completions.create(messages=[])",
          "    return CLIENT.chat.completions.create(messages=[{'role': 'user', 'content': 'ok'}])",
          "def main(): print('OUT=' + str(judge_rubric()))",
        ].join("\n"),
      );
      const runR14Judge = (mode: string, remaining: string, reserve: string) => {
        writeFileSync(r14Log, "");
        return runSync(["python3", "-c", JUDGE_DRIVER, r14Judge, "200000"], {
          env: {
            ...runtimeProcess.env,
            R14_MODE: mode,
            ANA_JUDGE_SHIM_LOG: r14Log,
            ANA_JUDGE_REMAINING_USD: remaining,
            ANA_JUDGE_CALL_RESERVE_USD: reserve,
            ANA_JUDGE_WINDOW_START: String(Date.now() / 1000 - 1),
          },
        });
      };
      const threeLayer = runR14Judge("ok", "10.00", "6.00");
      expect(threeLayer.exitCode, decodeOutput(threeLayer.stderr)).toBe(0);
      expect(decodeOutput(threeLayer.stdout)).toContain("max_completion_tokens");
      const maxOutBlocked = runR14Judge("max_out", "10.00", "5.00");
      expect(maxOutBlocked.exitCode).not.toBe(0);
      expect(decodeOutput(maxOutBlocked.stderr)).toContain("judge remaining budget exhausted");
      const timeoutBlocked = runR14Judge("timeout", "10.00", "5.00");
      expect(timeoutBlocked.exitCode).not.toBe(0);
      expect(decodeOutput(timeoutBlocked.stderr)).toContain("preceding expenditure not recorded");
      const finalUnlogged = runR14Judge("final_unlogged", "10.00", "5.00");
      expect(finalUnlogged.exitCode).not.toBe(0);
      expect(decodeOutput(finalUnlogged.stderr)).toContain("unlogged billable requests");

      const r15Judge = join(r11, "r15_judge.py");
      const r15Log = join(r11, "r15-shim.jsonl");
      writeFileSync(
        r15Judge,
        [
          "import http.client, json, os, time",
          "def convert_file_to_text(path, max_chars=200000): return ''",
          "class _Comp:",
          "    def __init__(self, p): self._p = p",
          "    def create(self, *a, **kw):",
          "        mode = os.environ.get('R15_MODE', '')",
          "        if mode == 'sibling_sdk':",
          "            self._p.request(*a, **kw)",
          "            return self._p.request(*a, **kw)",
          "        if mode == 'blocked_transport':",
          "            conn = http.client.HTTPConnection('127.0.0.1', 1)",
          "            try:",
          "                conn.request('POST', '/v1', body=b'{\"messages\":[],\"max_tokens\":200000}')",
          "            except RuntimeError as e:",
          "                return 'BLOCKED_OK:' + str(e)",
          "            return 'UNEXPECTED'",
          "        if mode == 'uncapped_transport':",
          "            conn = http.client.HTTPConnection('127.0.0.1', 1)",
          "            conn.request('POST', '/v1', body=b'{\"messages\":[]}')",
          "        return self._p.request(*a, **kw)",
          "class _Chat:",
          "    def __init__(self, p): self.completions = _Comp(p)",
          "class _Client:",
          "    def __init__(self): self.chat = _Chat(self); self.calls = 0",
          "    def request(self, *a, **kw):",
          "        self.calls += 1",
          "        with open(os.environ['ANA_JUDGE_SHIM_LOG'], 'a') as f:",
          "            f.write(json.dumps({'t': time.time(), 'usage': {'total_cost_usd': 5.0}}) + '\\n')",
          "        return f'CALLS={self.calls}'",
          "CLIENT = _Client()",
          "def judge_rubric():",
          "    mode = os.environ.get('R15_MODE', '')",
          "    if mode == 'mult_n':",
          "        return CLIENT.chat.completions.create(messages=[], n=3, max_completion_tokens=60000)",
          "    return CLIENT.chat.completions.create(messages=[], max_completion_tokens=1000)",
          "def main(): print('R15=' + str(judge_rubric()))",
        ].join("\n"),
      );
      const runR15Judge = (mode: string, remaining: string, reserve: string) => {
        writeFileSync(r15Log, "");
        return runSync(["python3", "-c", JUDGE_DRIVER, r15Judge, "200000"], {
          env: {
            ...runtimeProcess.env,
            R15_MODE: mode,
            ANA_JUDGE_SHIM_LOG: r15Log,
            ANA_JUDGE_REMAINING_USD: remaining,
            ANA_JUDGE_CALL_RESERVE_USD: reserve,
            ANA_JUDGE_WINDOW_START: String(Date.now() / 1000 - 1),
          },
        });
      };
      const multBlocked = runR15Judge("mult_n", "10.00", "2.00");
      expect(multBlocked.exitCode).not.toBe(0);
      expect(decodeOutput(multBlocked.stderr)).toContain("judge remaining budget exhausted");
      const siblingBlocked = runR15Judge("sibling_sdk", "8.00", "5.00");
      expect(siblingBlocked.exitCode).not.toBe(0);
      expect(decodeOutput(siblingBlocked.stderr)).toContain("judge remaining budget exhausted");
      const uncappedBlocked = runR15Judge("uncapped_transport", "10.00", "2.00");
      expect(uncappedBlocked.exitCode).not.toBe(0);
      expect(decodeOutput(uncappedBlocked.stderr)).toContain("lacks explicit output token cap");
      const blockedClean = runR15Judge("blocked_transport", "10.00", "2.00");
      expect(blockedClean.exitCode, decodeOutput(blockedClean.stderr)).toBe(0);
      expect(decodeOutput(blockedClean.stdout)).toContain("R15=BLOCKED_OK:judge remaining budget exhausted");

      const nullTcTree = join(r11, "null-tc");
      const nullTcH = join(nullTcTree, "harness");
      mkdirSync(join(nullTcH, "agent"), { recursive: true });
      mkdirSync(join(nullTcH, ".toolchain", "bin"), { recursive: true });
      writeFileSync(join(nullTcH, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      writeFileSync(join(nullTcH, ".toolchain", "bin", "tool"), "#!/bin/sh\necho ok\n");
      const nullTcOpen = await openHarness(nullTcH);
      writeFileSync(
        join(nullTcTree, "export.json"),
        capturedJsonStringify({
          harness: nullTcOpen.digest,
          portableDigest: nullTcOpen.digest,
          mode: "pi",
          toolchain: null,
          exportDigest: harnessExportDigest(nullTcH),
        }),
      );
      const nullTcRes = runDry(nullTcTree, "null-tc-bad");
      expect(nullTcRes.exitCode).not.toBe(0);
      expect(decodeOutput(nullTcRes.stderr)).toContain("toolchain: null");

      const emptyRecTree = join(r11, "empty-rec");
      const emptyRecH = join(emptyRecTree, "harness");
      mkdirSync(join(emptyRecH, "agent"), { recursive: true });
      mkdirSync(join(emptyRecH, ".toolchain", "site", "demo-1.0.dist-info"), { recursive: true });
      writeFileSync(join(emptyRecH, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}\n');
      writeFileSync(
        join(emptyRecH, ".toolchain", "site", "demo-1.0.dist-info", "METADATA"),
        "Metadata-Version: 2.1\nName: demo\nVersion: 1.0\n",
      );
      writeFileSync(
        join(emptyRecH, ".toolchain", "site", "demo-1.0.dist-info", "WHEEL"),
        "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
      );
      writeFileSync(join(emptyRecH, ".toolchain", "site", "demo-1.0.dist-info", "RECORD"), "");
      const emptyAfter = await openHarness(emptyRecH);
      const emptyBeforeDir = join(r11, "empty-rec-before");
      cpSync(emptyRecH, emptyBeforeDir, { recursive: true });
      mkdirSync(join(emptyBeforeDir, ".toolchain", "site", "demo"), { recursive: true });
      const origMod = join(emptyBeforeDir, ".toolchain", "site", "demo", "mod.py");
      writeFileSync(origMod, "X=1\n");
      const origMeta = join(emptyBeforeDir, ".toolchain", "site", "demo-1.0.dist-info", "METADATA");
      const origWheel = join(emptyBeforeDir, ".toolchain", "site", "demo-1.0.dist-info", "WHEEL");
      const origRecText = `${r11RecRow("demo/mod.py", origMod)}\n${r11RecRow("demo-1.0.dist-info/METADATA", origMeta)}\n${r11RecRow("demo-1.0.dist-info/WHEEL", origWheel)}\n`;
      writeFileSync(join(emptyBeforeDir, ".toolchain", "site", "demo-1.0.dist-info", "RECORD"), origRecText);
      const emptyBefore = await openHarness(emptyBeforeDir);
      const origEntries = treeContent(join(emptyBeforeDir, ".toolchain")).filter(
        (e) =>
          e.path === "site/demo" ||
          e.path === "site/demo/mod.py" ||
          e.path === "site/demo-1.0.dist-info/RECORD",
      );
      writeFileSync(
        join(emptyRecTree, "export.json"),
        capturedJsonStringify({
          harness: emptyBefore.digest,
          portableDigest: emptyAfter.digest,
          mode: "pi",
          exportDigest: harnessExportDigest(emptyRecH),
          rebuilt: { for: HERE.name, interpreters: [], distributions: ["demo==1.0"] },
          transformProof: {
            rebuiltRemoved: origEntries,
            rebuiltAdded: ["site/demo-1.0.dist-info/RECORD"],
            rebuiltOrigRecords: { "site/demo-1.0.dist-info/RECORD": origRecText },
          },
        }),
      );
      const emptyRecRes = runDry(emptyRecTree, "empty-rec-bad");
      expect(emptyRecRes.exitCode).not.toBe(0);
      expect(decodeOutput(emptyRecRes.stderr)).toContain(
        "missing or disagrees with required reference wheel",
      );
      expect(validAnswerKeyList(["North\nHolland"])).toEqual(["North\nHolland"]);

      const portableLockOut = join(r11, "portable-lock");
      persistArmConditionLock({
        out: portableLockOut,
        armName: "p-arm",
        harness: "a".repeat(64),
        portableHarness: "b".repeat(64),
        expectedCondition: "pi-durable",
        cap: 200_000,
        peer: undefined,
        tasks: [task],
        rubricHashes: { [task]: "c".repeat(64) },
        inputHashes: { [task]: "d".repeat(64) },
      });
      expect(() =>
        assertArmCondition({
          out: portableLockOut,
          store: join(portableLockOut, "dataset"),
          armName: "p-arm",
          harness: "a".repeat(64),
          portableHarness: "e".repeat(64),
          tasks: [task],
          expectedCondition: "pi-durable",
          cap: 200_000,
          peer: undefined,
          rubricHashes: { [task]: "c".repeat(64) },
          inputHashes: { [task]: "d".repeat(64) },
          hasOwnRollout: true,
          pi: true,
        }),
      ).toThrow(/locked portable harness/u);
    } finally {
      rmSync(r11, { recursive: true, force: true });
    }
  });

  it("covers Round 16 FAT64 heads, judge-driver async/cap/shim locks, exact cost logging, retry checks, and transform-proof alignment", async () => {
    const r16 = mkdtempSync(join(tmpdir(), "ana-r16-harness2-"));
    try {
      const fatDir = join(r16, "fat64");
      mkdirSync(join(fatDir, "bin"), { recursive: true });
      const fat64 = Buffer.alloc(8 + 5 * 32);
      fat64.writeUInt32BE(0xca_fe_ba_bf, 0);
      fat64.writeUInt32BE(5, 4);
      for (let i = 0; i < 4; i += 1) fat64.writeUInt32BE(0x01_00_00_07, 8 + i * 32);
      fat64.writeUInt32BE(0x01_00_00_0c, 8 + 4 * 32);
      writeFileSync(join(fatDir, "bin", "universal"), fat64);
      expect(foreignTreeFiles(fatDir, placeOf("darwin-arm64"))).toEqual([]);
      expect(foreignTreeFiles(fatDir, placeOf("linux-x64"))).toEqual([
        { path: "bin/universal", why: "a Mach-O binary" },
      ]);

      const pidFile = join(r16, "spawned.pid");
      await expect(
        inGroup(
          [
            capturedExecPath,
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`,
          ],
          {
            cwd: r16,
            env: { PATH: runtimeProcess.env.PATH ?? "/usr/bin:/bin" },
            stdout: join(r16, "in.out"),
            stderr: join(r16, "in.err"),
            timeoutS: 10,
            onSpawned: () => {
              throw new Error("boom in onSpawned");
            },
          },
        ),
      ).rejects.toThrow(/boom in onSpawned/u);
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        expect(() => runtimeProcess.kill(pid, 0)).toThrow();
      }

      const task = "alpha/task1";
      const storeDir = join(r16, "store");
      const taskFolder = join(storeDir, task, "task_folder");
      mkdirSync(taskFolder, { recursive: true });
      writeFileSync(join(taskFolder, "TASK_INSTRUCTIONS.txt"), "Do work.\n");
      const harnessDir = join(r16, "harness");
      mkdirSync(harnessDir, { recursive: true });
      writeFileSync(join(harnessDir, "CLAUDE.md"), "# Guide\n");
      const logDir = join(storeDir, ".harness2-logs");
      const preciseTraj = join(storeDir, "alpha", "task1", "model_traj", "prec__alpha__task1");
      const countFile = join(r16, "prec-attempt.txt");
      const claudeStub: Claude = {
        bin: capturedExecPath,
        model: "claude-opus-5-5",
        effort: "high",
        budgetUsd: "5",
        timeoutS: 60,
        env: { PATH: runtimeProcess.env.PATH ?? "/usr/bin:/bin" },
      };
      const precisionAgent: Agent = {
        argv: ({ workspace }) => [
          capturedExecPath,
          "-e",
          `const fs = require("node:fs"); const p = ${JSON.stringify(countFile)}; const n = (fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) : 0) + 1; fs.writeFileSync(p, String(n)); if (n === 1) { console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "cat ../RUBRICS.json" } }] } })); console.log(JSON.stringify({ type: "result", subtype: "success", num_turns: 1, total_cost_usd: 4.75004 })); } else { fs.writeFileSync(${JSON.stringify(join(workspace, "output", "out.md"))}, "done\\n"); console.log(JSON.stringify({ type: "result", subtype: "success", num_turns: 1, total_cost_usd: 5.25004 })); }`,
        ],
        seen: summarize,
      };
      await rollout(
        {
          store: storeDir,
          task,
          label: "prec__alpha__task1",
          stopOnUnknownCost: true,
        },
        harnessDir,
        claudeStub,
        precisionAgent,
      );
      const precLogs = readdirSync(logDir).filter((n) => n.includes("prec__alpha__task1"));
      expect(precLogs).toHaveLength(1);
      const parsedPrec = parseRolloutLogText(readFileSync(join(logDir, precLogs[0] ?? ""), "utf8"));
      expect(parsedPrec.attempts.map((a) => a.usd)).toEqual([4.75004, 5.25004]);
      expect(parsedPrec.attempts.reduce((s, a) => s + a.usd, 0)).toBeGreaterThan(10);
      expect(readdirSync(preciseTraj).filter((n) => n.endsWith(".jsonl"))).toHaveLength(2);

      const unkCountFile = join(r16, "unk-attempt.txt");
      const unkAgent: Agent = {
        argv: () => [
          capturedExecPath,
          "-e",
          `const fs = require("node:fs"); const p = ${JSON.stringify(unkCountFile)}; const n = (fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) : 0) + 1; fs.writeFileSync(p, String(n)); console.log(JSON.stringify({ type: "result", subtype: "success", num_turns: 1 }));`,
        ],
        seen: summarize,
      };
      await rollout(
        {
          store: storeDir,
          task,
          label: "unk__alpha__task1",
          stopOnUnknownCost: true,
        },
        harnessDir,
        claudeStub,
        unkAgent,
      );
      expect(Number(readFileSync(unkCountFile, "utf8"))).toBe(1);

      const mutDigest = hashJsonValue(treeContent(taskFolder));
      await expect(
        rollout(
          {
            store: storeDir,
            task,
            label: "mut__alpha__task1",
            binding: {
              arm: "mut",
              harness: BARE_HARNESS_DIGEST,
              condition: "claude-code",
              inputDigest: mutDigest,
            },
          },
          harnessDir,
          claudeStub,
          {
            argv: () => [
              capturedExecPath,
              "-e",
              `require("node:fs").writeFileSync(${JSON.stringify(join(taskFolder, "TASK_INSTRUCTIONS.txt"))}, "Mutated mid-retry.\\n"); console.log(JSON.stringify({ type: "result", subtype: "success", num_turns: 1, total_cost_usd: 0.1 }));`,
            ],
            seen: summarize,
          },
        ),
      ).rejects.toThrow(/workspace task inputs changed before attempt 2/u);
      writeFileSync(join(taskFolder, "TASK_INSTRUCTIONS.txt"), "Do work.\n");

      const fakePkgs = join(r16, "fake_pkgs");
      mkdirSync(fakePkgs, { recursive: true });
      writeFileSync(
        join(fakePkgs, "httpx.py"),
        [
          "import asyncio, json, os, time",
          "class Client:",
          "    def send(self, req, *a, **kw): return {'ok': True}",
          "class AsyncClient:",
          "    async def send(self, req, *a, **kw):",
          "        await asyncio.sleep(0.02)",
          "        with open(os.environ['ANA_JUDGE_SHIM_LOG'], 'a', encoding='utf-8') as f:",
          "            f.write(json.dumps({'t': time.time(), 'usage': {'total_cost_usd': 0.5}}) + '\\n')",
          "        return {'ok': True}",
        ].join("\n"),
      );
      const shimLog = join(r16, "driver-shim.jsonl");
      const receiptPath = join(r16, "driver-receipt.json");
      const fakeJudgeMod = join(r16, "judge_mod.py");
      writeFileSync(
        fakeJudgeMod,
        [
          "import httpx",
          "def convert_file_to_text(*a, **kw): return ''",
          "class _M:",
          "    def create(self, **kw): return {'ok': True}",
          "class _A:",
          "    def __init__(self): self.messages = _M()",
          "class _Req:",
          "    def __init__(self, content): self.content = content",
          "def get_openai_client(): return _A()",
          "def main():",
          "    a = get_openai_client()",
          "    try:",
          "        a.messages.create(messages=[{'role': 'user', 'content': 'hi'}], max_output_tokens=10, max_completion_tokens=20)",
          "        raise SystemExit(2)",
          "    except RuntimeError as e:",
          "        if 'conflicting' not in str(e).lower(): raise SystemExit(3)",
          "    try:",
          '        httpx.Client().send(_Req(\'{"model":"claude-opus-5-5","messages":[{"role":"user","content":"hi"}]}\'))',
          "        raise SystemExit(4)",
          "    except RuntimeError as e:",
          "        if 'output' not in str(e).lower(): raise SystemExit(5)",
          "    print('ZERO_DISPATCH_OK')",
        ].join("\n"),
      );
      const zeroRun = runSync(["python3", "-c", JUDGE_DRIVER, fakeJudgeMod, "200000"], {
        env: {
          PATH: runtimeProcess.env.PATH ?? "/usr/bin:/bin",
          PYTHONPATH: fakePkgs,
          ANA_JUDGE_REMAINING_USD: "10.0",
          ANA_JUDGE_SHIM_LOG: shimLog,
          ANA_JUDGE_WINDOW_START: String(Date.now() / 1000 - 1),
          ANA_JUDGE_CALL_RESERVE_USD: "5.0",
          ANA_JUDGE_RECEIPT_FILE: receiptPath,
        },
      });
      expect(zeroRun.exitCode, decodeOutput(zeroRun.stderr)).toBe(0);
      expect(decodeOutput(zeroRun.stdout)).toContain("ZERO_DISPATCH_OK");
      const zeroReceipt = capturedJsonParse(readFileSync(receiptPath, "utf8"));
      expect(zeroReceipt).toEqual({ dispatched: 0, logged: 0, usd: 0 });

      const asyncMod = join(r16, "judge_async.py");
      const asyncShim = join(r16, "async-shim.jsonl");
      const asyncReceipt = join(r16, "async-receipt.json");
      writeFileSync(
        asyncMod,
        [
          "import asyncio, httpx",
          "def convert_file_to_text(*a, **kw): return ''",
          "class _Req:",
          "    def __init__(self, content): self.content = content",
          "class _AsyncM:",
          "    async def create(self, **kw):",
          "        h = httpx.AsyncClient()",
          "        results = await asyncio.gather(",
          '            h.send(_Req(\'{"model":"claude-opus-5-5","messages":[{"role":"user","content":"hi"}],"max_tokens":10}\')),',
          '            h.send(_Req(\'{"model":"claude-opus-5-5","messages":[{"role":"user","content":"hi"}],"max_tokens":10}\')),',
          "            return_exceptions=True,",
          "        )",
          "        if not any(isinstance(r, RuntimeError) and 'budget' in str(r).lower() for r in results):",
          "            raise SystemExit(7)",
          "        if not any(isinstance(r, dict) and r.get('ok') is True for r in results):",
          "            raise SystemExit(8)",
          "        return {'ok': True}",
          "class _AsyncA:",
          "    def __init__(self): self.messages = _AsyncM()",
          "def get_openai_client(): return _AsyncA()",
          "async def _run():",
          "    a = get_openai_client()",
          "    await a.messages.create(messages=[{'role': 'user', 'content': 'hi'}], max_tokens=10)",
          "    print('ASYNC_SIBLING_BLOCKED')",
          "def main(): asyncio.run(_run())",
        ].join("\n"),
      );
      const asyncRun = runSync(["python3", "-c", JUDGE_DRIVER, asyncMod, "200000"], {
        env: {
          PATH: runtimeProcess.env.PATH ?? "/usr/bin:/bin",
          PYTHONPATH: fakePkgs,
          ANA_JUDGE_REMAINING_USD: "0.75",
          ANA_JUDGE_SHIM_LOG: asyncShim,
          ANA_JUDGE_WINDOW_START: String(Date.now() / 1000 - 1),
          ANA_JUDGE_CALL_RESERVE_USD: "0.60",
          ANA_JUDGE_RECEIPT_FILE: asyncReceipt,
        },
      });
      expect(asyncRun.exitCode, decodeOutput(asyncRun.stderr)).toBe(0);
      expect(decodeOutput(asyncRun.stdout)).toContain("ASYNC_SIBLING_BLOCKED");
      const parsedAsyncReceipt = capturedJsonParse(readFileSync(asyncReceipt, "utf8"));
      expect(parsedAsyncReceipt).toEqual({ dispatched: 1, logged: 1, usd: 0.5 });

      const pyInfo = decodeOutput(
        runSync([
          "python3",
          "-c",
          "import json, sys; print(json.dumps([f'{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}', f'{sys.version_info[0]}.{sys.version_info[1]}', sys.base_prefix]))",
        ]).stdout,
      ).trim();
      const pyParsed = capturedJsonParse(pyInfo);
      const [pyVer = "", pyMinor = "", pyPrefix = ""] = Array.isArray(pyParsed)
        ? pyParsed.filter(isString)
        : [];
      const hostPyBin = join(pyPrefix, "bin", "python3");
      if (pyVer !== "" && pyMinor !== "" && existsSync(hostPyBin)) {
        const tpBase = join(r16, "tp-reloc");
        const beforeH = join(tpBase, "before");
        const afterH = join(tpBase, "after");
        mkdirSync(join(beforeH, "agent"), { recursive: true });
        mkdirSync(join(beforeH, ".toolchain", "pybase", "pyexe"), { recursive: true });
        mkdirSync(join(beforeH, ".toolchain", "pybase", "lib", `python${pyMinor}`, "lib-dynload"), {
          recursive: true,
        });
        writeFileSync(
          join(beforeH, "agent", "tools-spec.json"),
          JSON.stringify({ presets: ["bash"], tools: [] }),
        );
        const hostDynloadDir = join(pyPrefix, "lib", `python${pyMinor}`, "lib-dynload");
        const absentOptionalStem = ["ossaudiodev", "spwd", "_scproxy", "nis"].find(
          (stem) =>
            !existsSync(hostDynloadDir) ||
            !readdirSync(hostDynloadDir).some((name) => name.startsWith(`${stem}.`)),
        );
        const hostLibDir = join(pyPrefix, "lib");
        const hostHasLibPython =
          existsSync(hostLibDir) &&
          readdirSync(hostLibDir).some((name) => /^libpython[\d.]+\.(?:so|dylib)/u.test(name));
        const foreignBin = (() => {
          if (HERE.mac) {
            const elfBuf = Buffer.alloc(64);
            elfBuf.writeUInt32BE(0x7f_45_4c_46, 0);
            elfBuf[4] = 2;
            elfBuf[5] = 1;
            elfBuf.writeUInt16LE(62, 18);
            return elfBuf;
          }
          const machoBuf = Buffer.alloc(64);
          machoBuf.writeUInt32BE(0xcf_fa_ed_fe, 0);
          machoBuf.writeUInt32LE(0x01_00_00_0c, 4);
          return machoBuf;
        })();
        writeFileSync(join(beforeH, ".toolchain", "pybase", "pyexe", "python3"), foreignBin, {
          mode: 0o755,
        });
        if (!hostHasLibPython) {
          writeFileSync(
            join(beforeH, ".toolchain", "pybase", "lib", `libpython${pyMinor}.dylib`),
            "dylib-orig",
          );
        }
        if (absentOptionalStem !== undefined) {
          writeFileSync(
            join(
              beforeH,
              ".toolchain",
              "pybase",
              "lib",
              `python${pyMinor}`,
              "lib-dynload",
              `${absentOptionalStem}.cpython-${pyMinor.replace(".", "")}-darwin.so`,
            ),
            "so-orig",
          );
        }
        copyFileSync(
          join(pyPrefix, "lib", `python${pyMinor}`, "os.py"),
          join(beforeH, ".toolchain", "pybase", "lib", `python${pyMinor}`, "os.py"),
        );
        cpSync(beforeH, afterH, { recursive: true });
        copyFileSync(hostPyBin, join(afterH, ".toolchain", "pybase", "pyexe", "python3"));
        if (!hostHasLibPython) {
          rmSync(join(afterH, ".toolchain", "pybase", "lib", `libpython${pyMinor}.dylib`));
        }
        if (absentOptionalStem !== undefined) {
          rmSync(
            join(
              afterH,
              ".toolchain",
              "pybase",
              "lib",
              `python${pyMinor}`,
              "lib-dynload",
              `${absentOptionalStem}.cpython-${pyMinor.replace(".", "")}-darwin.so`,
            ),
          );
        }
        const beforeOpened = await openHarness(beforeH);
        const beforeSnap = await readHarnessSnapshot(beforeH);
        const afterSnap = await readHarnessSnapshot(afterH);
        const interpSpec = `pybase (CPython ${pyVer})`;
        const exportWrap = join(tpBase, "export");
        mkdirSync(exportWrap, { recursive: true });
        const stagedBins = stageOrigVenvBins(beforeH, join(exportWrap, PROOF_BINS_DIR), HERE);
        const proof = buildTransformProof(beforeSnap, afterSnap, {
          guideStripped: false,
          removed: [],
          beforeVenvBins: stagedBins.inline,
          beforeBinFiles: stagedBins.files,
          rebuilt: {
            interpreters: [interpSpec],
            distributions: [],
          },
        });
        cpSync(afterH, join(exportWrap, "harness"), { recursive: true });
        await verifyTransformProof(exportWrap, join(exportWrap, "harness"), beforeOpened.digest, {
          guideStripped: false,
          stripped: [],
          rebuilt: {
            for: HERE.name,
            interpreters: [interpSpec],
            distributions: [],
          },
          proof,
          requireHarnessMatch: true,
          programsOf: null,
          campaign: null,
        });
        const unauthProof = buildTransformProof(beforeSnap, afterSnap, {
          guideStripped: false,
          removed: [],
          rebuilt: { interpreters: [interpSpec], distributions: [] },
        });
        await expect(
          verifyTransformProof(exportWrap, join(exportWrap, "harness"), beforeOpened.digest, {
            guideStripped: false,
            stripped: [],
            rebuilt: { for: HERE.name, interpreters: [interpSpec], distributions: [] },
            proof: unauthProof,
            requireHarnessMatch: true,
            programsOf: null,
            campaign: null,
          }),
        ).rejects.toThrow(/rebuilt transformProof has invalid entries/u);

        const rogueAddH = join(tpBase, "rogue-add");
        cpSync(beforeH, rogueAddH, { recursive: true });
        mkdirSync(join(rogueAddH, ".toolchain", "pybase", "tools"), { recursive: true });
        copyFileSync(hostPyBin, join(rogueAddH, ".toolchain", "pybase", "tools", "python3"));
        const rogueAddSnap = await readHarnessSnapshot(rogueAddH);
        const rogueAddProof = buildTransformProof(beforeSnap, rogueAddSnap, {
          guideStripped: false,
          removed: [],
          rebuilt: { interpreters: [interpSpec], distributions: [] },
        });
        const rogueAddWrap = join(tpBase, "rogue-add-wrap");
        mkdirSync(rogueAddWrap, { recursive: true });
        cpSync(rogueAddH, join(rogueAddWrap, "harness"), { recursive: true });
        await expect(
          verifyTransformProof(rogueAddWrap, join(rogueAddWrap, "harness"), beforeOpened.digest, {
            guideStripped: false,
            stripped: [],
            rebuilt: { for: HERE.name, interpreters: [interpSpec], distributions: [] },
            proof: rogueAddProof,
            requireHarnessMatch: true,
            programsOf: null,
            campaign: null,
          }),
        ).rejects.toThrow(/rebuilt transformProof has invalid entries/u);

        const customBefore = join(tpBase, "custom-so-before");
        cpSync(beforeH, customBefore, { recursive: true });
        const customSoRel = join(
          ".toolchain",
          "pybase",
          "lib",
          `python${pyMinor}`,
          "lib-dynload",
          "custom_solver.so",
        );
        writeFileSync(join(customBefore, customSoRel), "custom-native");
        const customAfter = join(tpBase, "custom-so-after");
        cpSync(customBefore, customAfter, { recursive: true });
        copyFileSync(hostPyBin, join(customAfter, ".toolchain", "pybase", "pyexe", "python3"));
        rmSync(join(customAfter, customSoRel));
        const customOpened = await openHarness(customBefore);
        const customProof = buildTransformProof(
          await readHarnessSnapshot(customBefore),
          await readHarnessSnapshot(customAfter),
          { guideStripped: false, removed: [], rebuilt: { interpreters: [interpSpec], distributions: [] } },
        );
        const customWrap = join(tpBase, "custom-wrap");
        mkdirSync(customWrap, { recursive: true });
        cpSync(customAfter, join(customWrap, "harness"), { recursive: true });
        await expect(
          verifyTransformProof(customWrap, join(customWrap, "harness"), customOpened.digest, {
            guideStripped: false,
            stripped: [],
            rebuilt: { for: HERE.name, interpreters: [interpSpec], distributions: [] },
            proof: customProof,
            requireHarnessMatch: true,
            programsOf: null,
            campaign: null,
          }),
        ).rejects.toThrow(/rebuilt transformProof has invalid entries/u);
      }

      const java8 = Buffer.alloc(64);
      java8.writeUInt32BE(0xcafebabe, 0);
      java8.writeUInt16BE(0, 4);
      java8.writeUInt16BE(52, 6);
      expect(foreignHead(java8, placeOf("darwin-arm64"))).toBeNull();
      const java17 = Buffer.alloc(64);
      java17.writeUInt32BE(0xcafebabe, 0);
      java17.writeUInt16BE(0, 4);
      java17.writeUInt16BE(61, 6);
      expect(foreignHead(java17, placeOf("darwin-arm64"))).toBeNull();
      expect(foreignHead(java17, placeOf("darwin-x64"))).toBeNull();

      const pyDriverTests = join(r16, "r17-driver");
      const stubLib = join(pyDriverTests, "stubs");
      mkdirSync(stubLib, { recursive: true });
      writeFileSync(
        join(stubLib, "httpx.py"),
        [
          "class Client:",
          "    def send(self, req, *a, **kw): return {'sent': True}",
          "class AsyncClient:",
          "    async def send(self, req, *a, **kw): return {'sent': True}",
        ].join("\n"),
      );
      writeFileSync(
        join(stubLib, "anthropic.py"),
        [
          "import asyncio, json, os, time, httpx",
          "def _log_cost(usd):",
          "    p = os.environ.get('ANA_JUDGE_SHIM_LOG')",
          "    if p:",
          "        with open(p, 'a', encoding='utf-8') as f:",
          "            f.write(json.dumps({'t': time.time(), 'usage': {'total_cost_usd': usd}}) + '\\n')",
          "class _Msgs:",
          "    def create(self, *a, **kw):",
          "        _log_cost(10.0)",
          "        return {'ok': True}",
          "class _AsyncMsgs:",
          "    def __init__(self): self.deferred = None",
          "    async def create(self, *a, **kw):",
          "        mode = kw.get('mode')",
          "        if mode == 'parent':",
          "            async def _child():",
          "                await asyncio.sleep(0.05)",
          "                return await httpx.AsyncClient().send(type('R', (), {'content': b'{}'})())",
          "            self.deferred = asyncio.create_task(_child())",
          "            try:",
          "                await httpx.AsyncClient().send(type('R', (), {'content': b'{\"max_tokens\": 200000}'})())",
          "            except BaseException:",
          "                return {'caught': True}",
          "        _log_cost(5.0)",
          "        return {'ok': True}",
          "class Anthropic:",
          "    def __init__(self, *a, **kw): self.messages = _Msgs()",
          "class AsyncAnthropic:",
          "    def __init__(self, *a, **kw): self.messages = _AsyncMsgs()",
        ].join("\n"),
      );
      const uncaughtJudge = join(pyDriverTests, "uncaught.py");
      writeFileSync(
        uncaughtJudge,
        [
          "import httpx",
          "def convert_file_to_text(p): return ''",
          "def judge_rubric(): return None",
          "def main():",
          "    httpx.Client().send(type('R', (), {'content': b'{\"max_tokens\": 200000}'})())",
        ].join("\n"),
      );
      const uncaughtReceipt = join(pyDriverTests, "uncaught.receipt.json");
      const uncaughtLog = join(pyDriverTests, "uncaught.shim.jsonl");
      writeFileSync(uncaughtLog, "");
      const pyEnv = {
        ...runtimeProcess.env,
        PYTHONPATH: stubLib,
        ANA_JUDGE_SHIM_LOG: uncaughtLog,
        ANA_JUDGE_WINDOW_START: "0",
        ANA_JUDGE_CALL_RESERVE_USD: "5.0",
      };
      const uncaughtRes = runSync(["python3", "-c", JUDGE_DRIVER, uncaughtJudge, "200000"], {
        env: { ...pyEnv, ANA_JUDGE_REMAINING_USD: "0.01", ANA_JUDGE_RECEIPT_FILE: uncaughtReceipt },
      });
      expect(uncaughtRes.exitCode).not.toBe(0);
      expect(capturedJsonParse(readFileSync(uncaughtReceipt, "utf8"))).toEqual({
        dispatched: 0,
        logged: 0,
        usd: 0,
      });

      const posJudge = join(pyDriverTests, "pos.py");
      writeFileSync(
        posJudge,
        [
          "import anthropic",
          "def convert_file_to_text(p): return ''",
          "def get_openai_client(): return anthropic.Anthropic()",
          "def main():",
          "    get_openai_client().messages.create({'max_tokens': 200000})",
        ].join("\n"),
      );
      const posReceipt = join(pyDriverTests, "pos.receipt.json");
      const posLog = join(pyDriverTests, "pos.shim.jsonl");
      writeFileSync(posLog, "");
      const posRes = runSync(["python3", "-c", JUDGE_DRIVER, posJudge, "200000"], {
        env: {
          ...pyEnv,
          ANA_JUDGE_REMAINING_USD: "8.0",
          ANA_JUDGE_SHIM_LOG: posLog,
          ANA_JUDGE_RECEIPT_FILE: posReceipt,
        },
      });
      expect(posRes.exitCode).not.toBe(0);
      expect(capturedJsonParse(readFileSync(posReceipt, "utf8"))).toEqual({
        dispatched: 0,
        logged: 0,
        usd: 0,
      });

      const defJudge = join(pyDriverTests, "deferred.py");
      writeFileSync(
        defJudge,
        [
          "import asyncio, anthropic",
          "def convert_file_to_text(p): return ''",
          "def get_openai_client(): return anthropic.AsyncAnthropic()",
          "async def _run():",
          "    c = get_openai_client()",
          "    await c.messages.create(mode='parent')",
          "    await c.messages.create(mode='other')",
          "    await c.messages.deferred",
          "def main():",
          "    asyncio.run(_run())",
        ].join("\n"),
      );
      const defReceipt = join(pyDriverTests, "def.receipt.json");
      const defLog = join(pyDriverTests, "def.shim.jsonl");
      writeFileSync(defLog, "");
      const defRes = runSync(["python3", "-c", JUDGE_DRIVER, defJudge, "200000"], {
        env: {
          ...pyEnv,
          ANA_JUDGE_REMAINING_USD: "8.0",
          ANA_JUDGE_SHIM_LOG: defLog,
          ANA_JUDGE_RECEIPT_FILE: defReceipt,
        },
      });
      expect(defRes.exitCode).not.toBe(0);
      expect(decodeOutput(defRes.stderr)).toContain("budget");

      const abStore = join(r16, "abandoned-res");
      mkdirSync(join(abStore, "judged-meta"), { recursive: true });
      const adm1 = reserveTaskSpend({
        out: abStore,
        armName: "arm-ab",
        peer: undefined,
        task: "bio/task1",
        maxUsd: 50,
        solveBudgetUsd: 5,
        hasShimLog: true,
        plan: () => ({ alreadyJudged: false, needsSolve: true, needsJudge: false }),
      });
      expect(adm1.refusal).toBeNull();
      adm1.abandon();
      expect(() =>
        reserveTaskSpend({
          out: abStore,
          armName: "arm-ab",
          peer: undefined,
          task: "bio/task2",
          maxUsd: 50,
          solveBudgetUsd: 5,
          hasShimLog: true,
          plan: () => ({ alreadyJudged: false, needsSolve: true, needsJudge: false }),
        }),
      ).toThrow(/abandoned paid task/u);

      const rollStore = join(r16, "r17-roll");
      const rollTaskDir = join(rollStore, "bio", "task1", "task_folder");
      mkdirSync(rollTaskDir, { recursive: true });
      writeFileSync(join(rollTaskDir, "TASK_INSTRUCTIONS.txt"), "do task\n");
      const rollTree = join(r16, "r17-tree");
      mkdirSync(rollTree, { recursive: true });
      writeFileSync(join(rollTree, "CLAUDE.md"), "# guide\n");
      const dummyClaude: Claude = {
        bin: "/bin/true",
        model: "m",
        effort: "medium",
        budgetUsd: "5",
        timeoutS: 60,
        env: {},
      };
      let callSeq = 0;
      const twoAttemptAgent: Agent = {
        argv: () => [capturedExecPath, "-e", "process.exit(0)"],
        seen: () => {
          callSeq += 1;
          return callSeq === 1
            ? { turns: 1, subtype: "no-answer", tools: 0, costUsd: 0.25 }
            : { turns: 0, subtype: REFUSED, tools: 0, costUsd: 0.1 };
        },
      };
      await rollout(
        { store: rollStore, task: "bio/task1", label: "seq__bio__task1", maxRefusals: 1 },
        rollTree,
        dummyClaude,
        twoAttemptAgent,
      );
      expect(
        existsSync(join(rollStore, "bio", "task1", "model_output", "seq__bio__task1.rollout.json")),
      ).toBe(false);
      let exhaustedSeq = 0;
      const exhaustedAgent: Agent = {
        argv: () => [capturedExecPath, "-e", "process.exit(0)"],
        seen: () => {
          exhaustedSeq += 1;
          return exhaustedSeq === 2
            ? { turns: 0, subtype: REFUSED, tools: 0, costUsd: 0.1 }
            : { turns: 1, subtype: "no-answer", tools: 0, costUsd: 0.25 };
        },
      };
      await rollout(
        { store: rollStore, task: "bio/task1", label: "seq2__bio__task1", maxRefusals: 2 },
        rollTree,
        dummyClaude,
        exhaustedAgent,
      );
      expect(exhaustedSeq).toBe(3);
      const handoff = capturedJsonParse(
        readFileSync(
          join(rollStore, "bio", "task1", "model_output", "seq2__bio__task1.rollout.json"),
          "utf8",
        ),
      );
      expect(handoff).toMatchObject({ delivered: false, result: "no-answer", outputDigest: null });

      let noneCalls = 0;
      const noneAgent: Agent = {
        argv: () => [capturedExecPath, "-e", "process.exit(0)"],
        seen: () => {
          noneCalls += 1;
          return { turns: 1, subtype: "None", tools: 0, costUsd: 0.5 };
        },
      };
      await rollout(
        { store: rollStore, task: "bio/task1", label: "none__bio__task1", stopOnUnknownCost: true },
        rollTree,
        dummyClaude,
        noneAgent,
      );
      expect(noneCalls).toBe(1);

      const quickAgent: Agent = {
        argv: () => [capturedExecPath, "-e", "process.exit(0)"],
        seen: () => ({ turns: 0, subtype: REFUSED, tools: 0, costUsd: 0.05 }),
      };
      await rollout(
        { store: rollStore, task: "bio/task1", label: "fast__bio__task1" },
        rollTree,
        dummyClaude,
        quickAgent,
      );
      await rollout(
        { store: rollStore, task: "bio/task1", label: "fast__bio__task1" },
        rollTree,
        dummyClaude,
        quickAgent,
      );
      const fastLogs = readdirSync(join(rollStore, ".harness2-logs")).filter((n) =>
        n.includes("_fast__bio__task1_"),
      );
      expect(fastLogs.length).toBeGreaterThanOrEqual(2);
      for (const f of fastLogs) {
        expect(
          parseRolloutLogText(readFileSync(join(rollStore, ".harness2-logs", f), "utf8"))
            .hadMalformedOrUnknown,
        ).toBe(false);
      }

      const mixedDriver = runSync([
        "python3",
        "-c",
        `import json, os, sys, types
shim = ${JSON.stringify(join(r16, "mixed-shim.jsonl"))}
open(shim, "w").close()
dispatched = []
class DummyMessages:
    def create(self, *a, **kw):
        dispatched.append((a, kw))
        return {"ok": True}
class DummyClient:
    def __init__(self):
        self.messages = DummyMessages()
    def request(self, *a, **kw):
        dispatched.append((a, kw))
        return {"ok": True}
mod_judge = ${JSON.stringify(join(r16, "mixed-judge.py"))}
open(mod_judge, "w").write("""
def convert_file_to_text(*a, **kw):
    return ""
def get_openai_client():
    return _C
def main():
    c = get_openai_client()
    errs = []
    for call in (
        lambda: c.request({"messages": [{"role": "user", "content": "hi"}], "max_tokens": 200000}, n=1),
        lambda: c.messages.create(body={"messages": [{"role": "user", "content": "hi"}], "max_tokens": 65000}, n=3),
    ):
        try:
            call()
            errs.append("ADMITTED")
        except Exception as e:
            errs.append(str(e))
    print(json.dumps(errs))
""")
import builtins
builtins._C = DummyClient()
builtins.json = json
os.environ["ANA_JUDGE_REMAINING_USD"] = "8.0"
os.environ["ANA_JUDGE_SHIM_LOG"] = shim
os.environ["ANA_JUDGE_WINDOW_START"] = "0"
os.environ["ANA_JUDGE_CALL_RESERVE_USD"] = "0.5"
os.environ["ANA_JUDGE_RECEIPT_FILE"] = ${JSON.stringify(join(r16, "mixed-receipt.json"))}
sys.argv = ["driver", mod_judge, "200000"]
exec(compile(${JSON.stringify(JUDGE_DRIVER)}, "<driver>", "exec"), {"__name__": "__main__"})
assert len(dispatched) == 0, f"unexpected dispatches: {dispatched}"
`,
      ]);
      expect(mixedDriver.exitCode, decodeOutput(mixedDriver.stderr)).toBe(0);
      expect(decodeOutput(mixedDriver.stdout)).not.toContain("ADMITTED");

      const symEvalJb = join(r16, "sym-eval-jb");
      mkdirSync(join(symEvalJb, "eval"), { recursive: true });
      writeFileSync(join(symEvalJb, "eval", "judge.py"), "# judge\n");
      writeFileSync(join(r16, "ext-helper.py"), "X = 1\n");
      symlinkSync(join(r16, "ext-helper.py"), join(symEvalJb, "eval", "helper.py"));
      expect(() => judgeHashOf(symEvalJb)).toThrow(/must not contain symbolic links/u);

      const backfillOut = join(r16, "backfill-judge");
      mkdirSync(join(backfillOut, "judged-meta"), { recursive: true });
      mkdirSync(join(backfillOut, "judged", "bf-arm"), { recursive: true });
      writeFileSync(
        join(backfillOut, "judged-meta", "bf-arm.condition.json"),
        JSON.stringify({
          arm: "bf-arm",
          harness: "a".repeat(64),
          condition: "pi-durable",
          cap: 200_000,
          rubrics: { "bio/task1": "b".repeat(64) },
          inputs: { "bio/task1": "c".repeat(64) },
        }),
      );
      expect(() =>
        assertArmCondition({
          out: backfillOut,
          store: join(backfillOut, "dataset"),
          armName: "bf-arm",
          harness: "a".repeat(64),
          tasks: ["bio/task1"],
          expectedCondition: "pi-durable",
          cap: 200_000,
          peer: undefined,
          rubricHashes: { "bio/task1": "b".repeat(64) },
          inputHashes: { "bio/task1": "c".repeat(64) },
          judgeHash: "d".repeat(64),
          hasOwnRollout: false,
          pi: true,
        }),
      ).toThrow(/backfilling historical evaluator provenance/u);

      const seenBudgets: string[] = [];
      const resumedAgent: Agent = {
        argv: ({ budgetUsd }) => {
          seenBudgets.push(budgetUsd ?? "");
          return [capturedExecPath, "-e", "process.exit(0)"];
        },
        seen: () => ({ turns: 1, subtype: "no-answer", tools: 0, costUsd: 1 }),
      };
      await rollout(
        {
          store: rollStore,
          task: "bio/task1",
          label: "resumed__bio__task1",
          priorAttempts: 1,
          priorSpentUsd: 7,
          maxTaskBudgetUsd: 10,
        },
        rollTree,
        dummyClaude,
        resumedAgent,
      );
      expect(seenBudgets).toEqual(["3.0000"]);
      const resumedLogs = readdirSync(join(rollStore, ".harness2-logs"))
        .filter((name) => name.includes("resumed__bio__task1"))
        .toSorted();
      expect(resumedLogs.length).toBe(1);
      const parsedResumed = parseRolloutLogText(
        readFileSync(join(rollStore, ".harness2-logs", resumedLogs[0] ?? ""), "utf8"),
      );
      expect(parsedResumed.hadMalformedOrUnknown).toBe(false);
      expect(parsedResumed.attempts.length).toBe(1);
      expect(parsedResumed.attempts[0]?.usd).toBe(1);
      await expect(
        rollout(
          {
            store: rollStore,
            task: "bio/task1",
            label: "exhausted__bio__task1",
            priorAttempts: 2,
            priorSpentUsd: 5,
            maxTaskBudgetUsd: 10,
          },
          rollTree,
          dummyClaude,
          resumedAgent,
        ),
      ).rejects.toThrow(/rollout attempts exhausted/u);
      expect(
        readdirSync(join(rollStore, ".harness2-logs")).filter((name) =>
          name.includes("exhausted__bio__task1"),
        ),
      ).toEqual([]);

      const zeroLeftBudgets: string[] = [];
      await rollout(
        {
          store: rollStore,
          task: "bio/task1",
          label: "spent__bio__task1",
          priorAttempts: 1,
          priorSpentUsd: 10,
          maxTaskBudgetUsd: 10,
        },
        rollTree,
        dummyClaude,
        {
          argv: ({ budgetUsd }) => {
            zeroLeftBudgets.push(budgetUsd ?? "");
            return [capturedExecPath, "-e", "process.exit(0)"];
          },
          seen: () => ({ turns: 1, subtype: "no-answer", tools: 0, costUsd: 1 }),
        },
      );
      expect(zeroLeftBudgets).toEqual([]);

      const resRetryOut = join(r16, "res-retry");
      const resRetry = reserveTaskSpend({
        out: resRetryOut,
        armName: "arm-r",
        peer: undefined,
        task: "bio/task1",
        maxUsd: 50,
        solveBudgetUsd: 5,
        hasShimLog: true,
        plan: () => ({
          alreadyJudged: false,
          needsSolve: true,
          needsJudge: false,
          remainingSolveAttempts: 1,
          priorSolveUsd: 7,
        }),
      });
      expect(resRetry.refusal).toBeNull();
      expect(resRetry.remainingSolveBudgetUsd).toBe(3);
      resRetry.release();
      const resExhausted = reserveTaskSpend({
        out: resRetryOut,
        armName: "arm-r",
        peer: undefined,
        task: "bio/task1",
        maxUsd: 50,
        solveBudgetUsd: 5,
        hasShimLog: true,
        plan: () => ({
          alreadyJudged: false,
          needsSolve: true,
          needsJudge: false,
          remainingSolveAttempts: 0,
          priorSolveUsd: 2,
        }),
      });
      expect(resExhausted.refusal).toContain("solve retry allowance exhausted");

      const symStoreRoot = join(r16, "sym-store-root");
      const externalDataset = join(r16, "external-dataset");
      mkdirSync(symStoreRoot, { recursive: true });
      mkdirSync(externalDataset, { recursive: true });
      symlinkSync(externalDataset, join(symStoreRoot, "dataset"));
      expect(() =>
        assertContainedStorePath(symStoreRoot, join(symStoreRoot, "dataset", "bio/task1", "model_output")),
      ).toThrow(/refusing to traverse symlink/u);
      mkdirSync(join(symStoreRoot, "judged-meta"), { recursive: true });
      const extResDir = join(r16, "external-res");
      mkdirSync(extResDir, { recursive: true });
      symlinkSync(extResDir, join(symStoreRoot, "judged-meta", "reservations"));
      expect(() => spendOverrun(symStoreRoot, "arm-sym", undefined, 50)).toThrow(
        /refusing to traverse symlink/u,
      );

      const modeEvalJb = join(r16, "mode-eval-jb");
      const modeEvalSub = join(modeEvalJb, "eval", "private_sub");
      mkdirSync(modeEvalSub, { recursive: true });
      writeFileSync(join(modeEvalJb, "eval", "judge.py"), "print('ok')\n");
      writeFileSync(join(modeEvalSub, "helper.py"), "X = 1\n");
      writeFileSync(join(modeEvalJb, "eval", "standalone.pyc"), "bytecode");
      chmodSync(modeEvalSub, 0o700);
      const hWithPyc = hashEvalTree(join(modeEvalJb, "eval"));
      rmSync(join(modeEvalJb, "eval", "standalone.pyc"));
      const hWithoutPyc = hashEvalTree(join(modeEvalJb, "eval"));
      expect(hWithPyc).toBe(hWithoutPyc);

      if (pyVer !== "" && pyMinor !== "" && existsSync(hostPyBin)) {
        const emptyRemBase = join(r16, "tp-empty-rem");
        const emptyRemBefore = join(emptyRemBase, "before");
        const emptyRemAfter = join(emptyRemBase, "after");
        mkdirSync(join(emptyRemBefore, "agent"), { recursive: true });
        mkdirSync(join(emptyRemBefore, ".toolchain", "py"), { recursive: true });
        writeFileSync(
          join(emptyRemBefore, "agent", "tools-spec.json"),
          JSON.stringify({ presets: ["bash"], tools: [] }),
        );
        cpSync(emptyRemBefore, emptyRemAfter, { recursive: true });
        mkdirSync(join(emptyRemAfter, ".toolchain", "py", "lib", `python${pyMinor}`), { recursive: true });
        copyFileSync(
          join(pyPrefix, "lib", `python${pyMinor}`, "os.py"),
          join(emptyRemAfter, ".toolchain", "py", "lib", `python${pyMinor}`, "os.py"),
        );
        const emptyRemDigest = (await openHarness(emptyRemBefore)).digest;
        const emptyRemProof = buildTransformProof(
          await readHarnessSnapshot(emptyRemBefore),
          await readHarnessSnapshot(emptyRemAfter),
          {
            guideStripped: false,
            removed: [],
            rebuilt: { interpreters: [`py (CPython ${pyVer})`], distributions: [] },
          },
        );
        const emptyRemWrap = join(emptyRemBase, "export");
        mkdirSync(emptyRemWrap, { recursive: true });
        cpSync(emptyRemAfter, join(emptyRemWrap, "harness"), { recursive: true });
        await expect(
          verifyTransformProof(emptyRemWrap, join(emptyRemWrap, "harness"), emptyRemDigest, {
            guideStripped: false,
            stripped: [],
            rebuilt: { for: HERE.name, interpreters: [`py (CPython ${pyVer})`], distributions: [] },
            proof: emptyRemProof,
            requireHarnessMatch: true,
            programsOf: null,
            campaign: null,
          }),
        ).rejects.toThrow(/rebuilt transformProof has invalid entries/u);
      }

      if (pyVer !== "" && pyMinor !== "" && existsSync(hostPyBin)) {
        const binAddBase = join(r16, "tp-bin-add");
        const binBefore = join(binAddBase, "before");
        const binAfter = join(binAddBase, "after");
        mkdirSync(join(binBefore, "agent"), { recursive: true });
        mkdirSync(join(binBefore, ".toolchain", "py", "bin"), { recursive: true });
        mkdirSync(join(binBefore, ".toolchain", "py", "lib", `python${pyMinor}`), { recursive: true });
        writeFileSync(
          join(binBefore, "agent", "tools-spec.json"),
          JSON.stringify({ presets: ["bash"], tools: [] }),
        );
        writeFileSync(join(binBefore, ".toolchain", "py", "pyvenv.cfg"), "home = /usr/bin\n");
        writeFileSync(join(binBefore, ".toolchain", "py", "lib", `python${pyMinor}`, "os.py"), "# stdlib\n");
        cpSync(binBefore, binAfter, { recursive: true });
        rmSync(join(binAfter, ".toolchain", "py", "pyvenv.cfg"));
        copyFileSync(hostPyBin, join(binAfter, ".toolchain", "py", "bin", "python3"));
        const binOrigDigest = (await openHarness(binBefore)).digest;
        const binProof = buildTransformProof(
          await readHarnessSnapshot(binBefore),
          await readHarnessSnapshot(binAfter),
          {
            guideStripped: false,
            removed: [],
            rebuilt: { interpreters: [`py (CPython ${pyVer})`], distributions: [] },
          },
        );
        const binWrap = join(binAddBase, "export");
        mkdirSync(binWrap, { recursive: true });
        cpSync(binAfter, join(binWrap, "harness"), { recursive: true });
        await expect(
          verifyTransformProof(binWrap, join(binWrap, "harness"), binOrigDigest, {
            guideStripped: false,
            stripped: [],
            rebuilt: { for: HERE.name, interpreters: [`py (CPython ${pyVer})`], distributions: [] },
            proof: binProof,
            requireHarnessMatch: true,
            programsOf: null,
            campaign: null,
          }),
        ).rejects.toThrow(/rebuilt transformProof has invalid entries/u);
        await expect(
          verifyTransformProof(binWrap, join(binWrap, "harness"), "f".repeat(64), {
            guideStripped: false,
            stripped: [],
            rebuilt: null,
            proof: { removedNoise: [] },
            requireHarnessMatch: true,
            programsOf: null,
            campaign: null,
            blind: true,
          }),
        ).rejects.toThrow(/does not match declared blinded harness digest/u);
      }

      const localAkBase = join(r16, "local-ak");
      const localCamp = join(localAkBase, "camp");
      const localLog = join(localCamp, "log.jsonl");
      mkdirSync(localCamp, { recursive: true });
      append(localLog, "exam.drafted", {
        draft: {
          domain: "demo",
          scope: "demo",
          conventions: "plain",
          rules: [{ id: "R1", statement: "rule" }],
          checks: [],
          answerFormat: {
            type: "object",
            properties: { alpha_key: { type: "string" } },
          },
        },
      });
      const akBefore = join(localAkBase, "before");
      const akAfter = join(localAkBase, "after");
      mkdirSync(join(akBefore, "agent"), { recursive: true });
      mkdirSync(join(akBefore, ".toolchain", "bin"), { recursive: true });
      writeFileSync(
        join(akBefore, "agent", "tools-spec.json"),
        JSON.stringify({ presets: ["bash"], tools: [] }),
      );
      const akScript = "#!/bin/sh\n# alpha_key\n";
      writeFileSync(join(akBefore, ".toolchain", "bin", "alpha_key"), akScript);
      cpSync(akBefore, akAfter, { recursive: true });
      rmSync(join(akAfter, ".toolchain", "bin", "alpha_key"));
      const akDigest = (await openHarness(akBefore)).digest;
      const akProof = buildTransformProof(
        await readHarnessSnapshot(akBefore),
        await readHarnessSnapshot(akAfter),
        {
          guideStripped: false,
          removed: ["bin/alpha_key"],
          beforeTexts: new Map([["bin/alpha_key", akScript]]),
          rebuilt: null,
        },
      );
      const akWrap = join(localAkBase, "export");
      mkdirSync(akWrap, { recursive: true });
      cpSync(akAfter, join(akWrap, "harness"), { recursive: true });
      await expect(
        verifyTransformProof(akWrap, join(akWrap, "harness"), akDigest, {
          guideStripped: false,
          stripped: ["bin/alpha_key"],
          rebuilt: null,
          proof: akProof,
          requireHarnessMatch: true,
          programsOf: null,
          campaign: localLog,
          expectedAnswerKeysHash: "0".repeat(64),
        }),
      ).rejects.toThrow(/--answer-keys-hash commitment/u);

      const infBudgetRes = runSync([
        capturedExecPath,
        join(import.meta.dir, "..", "studies", "shared", "pi-solve.ts"),
        "--budget-usd",
        "1e999",
      ]);
      expect(infBudgetRes.exitCode).not.toBe(0);
      expect(decodeOutput(infBudgetRes.stderr)).toContain("finite dollars above 0");

      const dupSpreadRes = runSync([
        capturedExecPath,
        join(import.meta.dir, "..", "studies", "harness2", "score.ts"),
        "spread",
        "--out",
        r16,
        "--name",
        "a,a,b",
      ]);
      expect(dupSpreadRes.exitCode).not.toBe(0);
      expect(decodeOutput(dupSpreadRes.stderr)).toContain("duplicate arm name");

      const sgidEval = join(r16, "sgid-eval");
      mkdirSync(join(sgidEval, "nested"), { recursive: true });
      writeFileSync(join(sgidEval, "judge.py"), "print('ok')\n");
      writeFileSync(join(sgidEval, "nested", "helper.py"), "X = 1\n");
      chmodSync(join(sgidEval, "nested"), 0o755);
      const hPlain = hashEvalTree(sgidEval);
      chmodSync(join(sgidEval, "nested"), 0o2755);
      const hSgid = hashEvalTree(sgidEval);
      chmodSync(join(sgidEval, "nested"), 0o755);
      expect(hPlain).toBe(hSgid);

      const symLockStore = join(r16, "sym-lock-store");
      mkdirSync(join(symLockStore, "judged-meta"), { recursive: true });
      writeFileSync(join(r16, "ext-lock.json"), '{"arm":"x"}\n');
      symlinkSync(join(r16, "ext-lock.json"), join(symLockStore, "judged-meta", "x.condition.json"));
      expect(() => readConditionLock(join(symLockStore, "judged-meta", "x.condition.json"))).toThrow(
        /not a symlink/u,
      );

      const refStore = join(r16, "max-ref-store");
      mkdirSync(join(refStore, "p1", "task1", "task_folder"), { recursive: true });
      writeFileSync(join(refStore, "p1", "task1", "task_folder", "TASK_INSTRUCTIONS.txt"), "Do.\n");
      const refTree = join(r16, "max-ref-tree");
      mkdirSync(refTree, { recursive: true });
      writeFileSync(join(refTree, "CLAUDE.md"), "# g\n");
      let refDispatches = 0;
      await rollout(
        { store: refStore, task: "p1/task1", label: "a__p1__task1", maxRefusals: 1 },
        refTree,
        { bin: "true", model: "m", effort: "high", budgetUsd: "5", timeoutS: 30, env: {} },
        {
          argv: () => [capturedExecPath, "-e", "process.exit(0)"],
          seen: () => {
            refDispatches += 1;
            return { subtype: REFUSED, turns: 0, tools: 0, costUsd: 0 };
          },
        },
      );
      expect(refDispatches).toBe(1);

      const retryStore = join(r16, "retry-fresh-ws");
      mkdirSync(join(retryStore, "p1", "task1", "task_folder"), { recursive: true });
      writeFileSync(join(retryStore, "p1", "task1", "task_folder", "TASK_INSTRUCTIONS.txt"), "Do.\n");
      const retryTree = join(r16, "retry-tree");
      mkdirSync(retryTree, { recursive: true });
      writeFileSync(join(retryTree, "CLAUDE.md"), "# g\n");
      let stageCount = 0;
      let attemptNo = 0;
      let sawStaleScratch = false;
      await rollout(
        { store: retryStore, task: "p1/task1", label: "r__p1__task1" },
        retryTree,
        { bin: "true", model: "m", effort: "high", budgetUsd: "5", timeoutS: 30, env: {} },
        {
          stage: () => {
            stageCount += 1;
          },
          argv: ({ workspace }) => {
            attemptNo += 1;
            const scratchFile = join(workspace, "leaked.txt");
            if (attemptNo === 1) {
              writeFileSync(scratchFile, "attempt1-scratch\n");
            } else {
              sawStaleScratch = existsSync(scratchFile);
              writeFileSync(join(workspace, "output", "done.txt"), "ok\n");
            }
            return [capturedExecPath, "-e", "process.exit(0)"];
          },
          seen: () => ({
            subtype: attemptNo === 1 ? REFUSED : "success",
            turns: 1,
            tools: 0,
            costUsd: 0.1,
          }),
        },
      );
      expect(stageCount).toBe(2);
      expect(sawStaleScratch).toBe(false);

      const libRoot = join(r16, "lib-sym-root");
      const extVictim = join(r16, "lib-ext-victim");
      mkdirSync(join(libRoot, "dom"), { recursive: true });
      mkdirSync(extVictim, { recursive: true });
      symlinkSync(extVictim, join(libRoot, "dom", "harnesses"));
      const symLib = new Library(libRoot, "dom");
      expect(() => symLib.retain([])).toThrow(/refusing symlink inside library root/u);

      const scorerBfOut = join(r16, "scorer-backfill-out");
      mkdirSync(join(scorerBfOut, "judged", "s-arm"), { recursive: true });
      mkdirSync(join(scorerBfOut, "judged-meta"), { recursive: true });
      writeFileSync(
        join(scorerBfOut, "judged", "s-arm", "bio__task1.json"),
        capturedJsonStringify({
          arm: "s-arm",
          task: "bio/task1",
          points: 5,
          total: 10,
          rubricHash: "b".repeat(64),
          delivered: true,
        }),
      );
      writeFileSync(
        join(scorerBfOut, "judged-meta", "s-arm.condition.json"),
        capturedJsonStringify({
          arm: "s-arm",
          harness: "a".repeat(64),
          condition: "pi-durable, judged at medium",
          cap: 200_000,
          judgeHash: "d".repeat(64),
          rubrics: { "bio/task1": "b".repeat(64) },
          inputs: { "bio/task1": "c".repeat(64) },
        }),
      );
      expect(() =>
        assertArmCondition({
          out: scorerBfOut,
          store: join(scorerBfOut, "dataset"),
          armName: "s-arm",
          harness: "a".repeat(64),
          expectedCondition: "pi-durable, judged at medium",
          cap: 200_000,
          peer: undefined,
          tasks: ["bio/task1"],
          rubricHashes: { "bio/task1": "b".repeat(64) },
          inputHashes: { "bio/task1": "c".repeat(64) },
          judgeHash: "d".repeat(64),
          hasOwnRollout: false,
          pi: true,
        }),
      ).toThrow(/no scorer revision binding/u);
    } finally {
      rmSync(r16, { recursive: true, force: true });
    }
  });
});
