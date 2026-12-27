import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, relative } from "../src/meta/path.ts";
import {
  firstSummaryLine,
  formatBytes,
  formatHarnessInventory,
  harnessCapabilities,
  harnessInventory,
  installedDocs,
  installedPrograms,
  latestHarnessInventory,
  modulesOf,
  openHarness,
  programsOf,
} from "../src/harness/programs.ts";
import { WITHDRAWN_HOOKS } from "../src/meta/bundle-layout.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-programs-")));
  made.push(dir);
  return dir;
}

function program(path: string, body: string | Buffer, mode = 0o755): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, mode);
}

function described(tree: string) {
  const state = folder();
  symlinkSync(tree, join(state, ".toolchain"));
  return programsOf(state).map(({ name, at, account }) => ({ name, at: relative(state, at), account }));
}
const accounts = (tree: string) => described(tree).map(({ name, account }) => [name, account]);

describe("the programs a harness installed", () => {
  it("are the names a command's PATH runs, in its order, each once, and none without a tree", () => {
    const tree = folder();
    for (const name of ["pynite-python", "python3"]) {
      program(join(tree, "bin", name), "#!/bin/sh\n");
    }
    for (const name of ["f2py", "numpy-config", "python3"]) {
      program(join(tree, "venv", "bin", name), "#!/bin/sh\n");
    }
    program(join(tree, "venv", "bin", "activate"), "#!/bin/sh\n", 0o644);
    const names = ["pynite-python", "python3", "f2py", "numpy-config"];
    const programs = described(tree);
    expect([installedPrograms(tree), programs.map(({ name }) => name)]).toEqual([names, names]);
    expect(programs.find(({ name }) => name === "python3")?.at).toBe(".toolchain/bin/python3");
    expect([installedPrograms(null), programsOf(folder())]).toEqual([[], []]);
  });

  it("leave the top-level host folder, and every folder under it, off the search path", () => {
    const tree = folder();
    for (const [path, name] of [
      ["bin", "a"],
      ["host", "x"],
      ["host/bin", "y"],
      ["lib/host/bin", "z"],
      ["node_modules/bin", "w"],
    ] as const) {
      program(join(tree, path, name), "#!/bin/sh\n");
    }
    expect(installedPrograms(tree)).toEqual(["a", "z"]);
  });

  it("carry the comment at a program's head past its shebang, and none for a binary or a bare one", () => {
    const tree = folder();
    program(
      join(tree, "bin", "check-plan"),
      "#!/usr/bin/env bun\n// check-plan <answer.json>\n// Tests a plan.\nimport x from './x';\n// later\n",
    );
    program(join(tree, "bin", "count"), "#!/bin/sh\n# count [n]\n#\n# Prints n.\necho $1\n");
    program(join(tree, "bin", "bare"), "#!/bin/sh\necho bare\n");
    program(join(tree, "bin", "engine"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1, 0x23, 0x20]));
    program(
      join(tree, "bin", "fit"),
      '#!/usr/bin/env python3\n"""fit [task.json]\n\nFits amounts.\n"""\nimport sys\n',
    );
    program(
      join(tree, "bin", "plan"),
      "#!/usr/bin/env node\n/**\n * plan <task.json>\n * Plans pins.\n */\n",
    );
    program(
      join(tree, "bin", "check-recipe"),
      '#!/bin/sh\nd="$(cd "$(dirname "$0")/../lib" && pwd)"\nexec python3 "$d/x"\n',
    );
    program(join(tree, "lib", "check_recipe.py"), '"""check-recipe <answer.json>"""\n', 0o644);
    program(join(tree, "docs", "bare.md"), "# not the program's own words\n", 0o644);
    expect(accounts(tree)).toEqual([
      ["bare", null],
      ["check-plan", "check-plan <answer.json>\nTests a plan."],
      ["check-recipe", "check-recipe <answer.json>"],
      ["count", "count [n]\n\nPrints n."],
      ["engine", null],
      ["fit", "fit [task.json]\n\nFits amounts."],
      ["plan", "plan <task.json>\nPlans pins."],
    ]);
  });

  it("read an account only from a file inside the tree and outside the exam side's copy", () => {
    const tree = folder();
    const host = folder();
    program(join(host, "script"), "#!/bin/sh\n# the host's own words\n");
    program(join(tree, "lib", "plan.sh"), "#!/bin/sh\n# plan [task.json]\n");
    program(join(tree, "config", "plan.yaml"), "# config shadow\n", 0o644);
    program(join(tree, "python", "fit_model.py"), "#!/usr/bin/env python3\n# fit-model [csv]\n", 0o644);
    mkdirSync(join(tree, "bin"), { recursive: true });
    symlinkSync(join(host, "script"), join(tree, "bin", "outside"));
    symlinkSync("../lib/plan.sh", join(tree, "bin", "plan"));
    program(join(tree, "bin", "fit-model"), "#!/bin/sh\nexec python3 ../python/fit_model.py\n");
    program(join(tree, "bin", "sneak"), "#!/bin/sh\nexec sh ../lib/sneak.sh\n");
    symlinkSync(join(host, "script"), join(tree, "lib", "sneak.sh"));
    program(join(tree, "correctness-model", "check.sh"), "#!/bin/sh\n# the hidden values\n");
    symlinkSync("../correctness-model/check.sh", join(tree, "bin", "peek"));
    expect(accounts(tree)).toEqual([
      ["fit-model", "fit-model [csv]"],
      ["outside", null],
      ["peek", null],
      ["plan", "plan [task.json]"],
      ["sneak", null],
    ]);
  });

  it("walks .toolchain/docs/ up to depth 2 while skipping dotfiles, non-directories, and escaping symlinks", () => {
    const [tree, host, fileTree] = [folder(), folder(), folder()];
    const linkTree = join(host, "tree");
    program(join(host, "secret.md"), "# secret\n", 0o644);
    program(join(linkTree, "a.md"), "# a\n", 0o644);
    program(join(tree, "docs", ".hidden.md"), "# hidden\n", 0o644);
    program(join(tree, "docs", "a.md"), "# a\n", 0o644);
    program(join(tree, "docs", "d1", "b.md"), "# b\n", 0o644);
    program(join(tree, "docs", "d1", "d2", "c.md"), "# c\n", 0o644);
    program(join(tree, "docs", "d1", "d2", "d3", "deep.md"), "# deep\n", 0o644);
    symlinkSync(join(host, "secret.md"), join(tree, "docs", "escape.md"));
    program(join(fileTree, "docs"), "not-a-dir", 0o644);
    symlinkSync(host, join(linkTree, "docs"));
    expect(installedDocs(tree).map(({ name }) => name)).toEqual(["a.md", "d1/b.md", "d1/d2/c.md"]);
    expect([
      installedDocs(null),
      installedDocs(host),
      installedDocs(fileTree),
      installedDocs(linkTree),
    ]).toEqual([[], [], [], []]);
  });

  it("inventories bin, authored lib, docs, and guide while skipping installed packages, bytecode, binaries, and escaping links", () => {
    const [state, linkedState, tree, host, badTree] = [folder(), folder(), folder(), folder(), folder()];
    program(join(tree, "bin", "stat-scan"), "#!/bin/sh\necho scan\n");
    program(join(tree, "bin", "native-bin"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 2, 2]));
    program(join(tree, "lib", "core.py"), "def fit():\n    return 1\n\n# done\n", 0o644);
    program(join(tree, "python", "extra.py"), "def helper():\n    return 2\n", 0o644);
    program(join(tree, "README.md"), "# Top-level readme is not a library file\n", 0o644);
    program(join(tree, "lib", "__pycache__", "core.cpython-314.pyc"), "pyc", 0o644);
    program(join(tree, "lib", "python3.14", "site-packages", "pkg", "mod.py"), "x = 1\n", 0o644);
    program(join(tree, "docs", "methods.md"), "# Methods\nUse stat-scan.\n", 0o644);
    program(join(state, "agent", "BUILT_AGENTS.md"), "# Guide\n\nCall stat-scan.\n", 0o644);
    symlinkSync(tree, join(state, ".toolchain"));
    const inv = harnessInventory(state);
    expect(inv).toMatchObject({
      programs: ["native-bin", "stat-scan"],
      binLines: 2,
      libFiles: 2,
      libLines: 5,
      docs: ["methods.md"],
      docBytes: 25,
      guideLines: 2,
      guideBytes: 25,
      treeFiles: 7,
      treeBytes: 158,
      linked: true,
    });
    expect(inv === null ? "" : formatHarnessInventory(inv)).toBe(
      "2 programs (2L: native-bin, stat-scan) · 2 lib (5L) · 1 doc (25 B) · guide 2L (25 B)",
    );
    expect(
      inv === null ? "" : formatHarnessInventory({ ...inv, programs: ["one"], libFiles: 1, docs: [] }),
    ).toBe("1 program (2L: one) · 1 lib (5L) · guide 2L (25 B)");
    expect([512, 1023, 1024, 2048, 1024 ** 2, 2 * 1024 ** 2].map(formatBytes)).toEqual([
      "512 B",
      "1023 B",
      "1.0 KB",
      "2.0 KB",
      "1.0 MB",
      "2.0 MB",
    ]);

    program(join(host, "outside.md"), "secret\n", 0o644);
    mkdirSync(join(linkedState, "agent"), { recursive: true });
    symlinkSync(join(host, "outside.md"), join(linkedState, "agent", "BUILT_AGENTS.md"));
    const bare = harnessInventory(linkedState);
    expect(bare).toEqual({
      programs: [],
      binLines: 0,
      libFiles: 0,
      libLines: 0,
      docs: [],
      docBytes: 0,
      guideLines: null,
      guideBytes: 0,
      treeFiles: 0,
      treeBytes: 0,
      linked: false,
    });
    expect(bare === null ? "" : formatHarnessInventory(bare)).toBe("0 programs · guide none");

    writeFileSync(join(badTree, ".toolchain"), "not-a-dir");
    expect(harnessInventory(badTree)).toMatchObject({ programs: [], treeFiles: 0 });
    expect(["missing", "outside.md"].map((name) => harnessInventory(join(host, name)))).toEqual([null, null]);

    const statesDir = folder();
    const [older, newer, tied] = ["a".repeat(64), "b".repeat(64), "0".repeat(64)];
    cpSync(state, join(statesDir, older), { recursive: true });
    cpSync(state, join(statesDir, newer), { recursive: true });
    cpSync(state, join(statesDir, tied), { recursive: true });
    symlinkSync(state, join(statesDir, "c".repeat(64)));
    mkdirSync(join(statesDir, "not-a-digest"), { recursive: true });
    utimesSync(join(statesDir, older), 1_700_000_000, 1_700_000_000);
    utimesSync(join(statesDir, newer), 1_700_000_100, 1_700_000_100);
    utimesSync(join(statesDir, tied), 1_700_000_100, 1_700_000_100);
    expect(latestHarnessInventory(statesDir, ["missing", older], "starter")).toMatchObject({
      digest: older,
      inventory: { programs: ["native-bin", "stat-scan"] },
    });
    expect(latestHarnessInventory(statesDir, [older], older)?.digest).toBe(tied);
    expect(latestHarnessInventory(statesDir, [], tied)?.digest).toBe(newer);
    expect(latestHarnessInventory(statesDir, [], null)?.digest).toBe(tied);
    expect(latestHarnessInventory(join(host, "no-states"))).toBeNull();
  });

  it("refuses a harness that rests on a withdrawn hook or command, which would otherwise be measured without it", async () => {
    for (const path of WITHDRAWN_HOOKS) {
      const dir = folder();
      program(join(dir, "agent", "tools-spec.json"), '{"presets":["bash"],"tools":[]}', 0o644);
      program(join(dir, ".toolchain", path), "#!/bin/sh\n", 0o644);
      expect((await openHarness(dir)).digest).toHaveLength(64);
      chmodSync(join(dir, ".toolchain", path), 0o755);
      await expect(openHarness(dir)).rejects.toThrow(`${path}: no solve runs this any more`);
    }
    const guided = folder();
    program(join(guided, "agent", "BUILT_AGENTS.md"), "Call `ana-tool tidy --help`.\n", 0o644);
    await expect(openHarness(guided)).rejects.toThrow("ana-tool in BUILT_AGENTS.md: no solve runs this");
    program(join(guided, "agent", "BUILT_AGENTS.md"), "Read the export of `grafana-tool` first.\n", 0o644);
    expect((await openHarness(guided)).digest).toHaveLength(64);
  });

  it("composes grouped capabilities purely from existing harness primitives with symlink containment", () => {
    const [state, host] = [folder(), folder()];
    const tree = join(state, ".toolchain");
    program(join(host, "escape.py"), '"""secret outside tree"""\n', 0o644);
    program(join(tree, "env.sh"), "# env setup\nexport FOO=1\n", 0o644);
    program(join(tree, "bin", "svy-est"), '#!/usr/bin/env bash\nexec python3 -m anastat.survey "$@"\n');
    program(join(tree, "lib", "anastat", "__init__.py"), "x = 1\n", 0o644);
    program(join(tree, "lib", "anastat", "survey.py"), "y = 2\n", 0o644);
    program(join(tree, "R", "fit.R"), "fit <- function(x) x\n", 0o644);
    program(join(tree, "docs", "survey.md"), "# Survey notes\nBody.\n", 0o644);
    symlinkSync(join(host, "escape.py"), join(tree, "lib", "escape.py"));

    const harness = { presets: ["bash"], tools: [] };
    expect(harnessCapabilities(state, { ...harness, toolTree: tree })).toEqual({
      editable: true,
      registered: false,
      programs: ["svy-est"],
      envScript: true,
      docs: ["survey.md"],
      hasBuild: false,
      programIndex: [{ name: "svy-est", summary: null }],
      thirdPartyBins: [],
      moduleIndex: [{ name: "anastat.survey", path: "lib/anastat/survey.py", summary: null, defs: [] }],
      otherLibraryDirs: [{ dir: "R/", count: 1 }],
    });
    const withTool = {
      name: "svy_est",
      description: "Estimate.",
      parameters: { type: "object", properties: {} },
    };
    expect(
      harnessCapabilities(state, { presets: ["bash"], tools: [withTool], toolTree: tree }).moduleIndex.map(
        ({ path }) => path,
      ),
    ).toEqual(["lib/anastat/survey.py"]);
    expect(
      harnessCapabilities(state, { presets: ["read"], tools: [withTool], toolTree: tree }).moduleIndex.map(
        ({ path }) => path,
      ),
    ).toEqual(["lib/anastat/survey.py"]);
    expect(
      harnessCapabilities(state, { presets: [], tools: [withTool], toolTree: tree }).moduleIndex,
    ).toEqual([]);
    const plain = join(folder(), ".toolchain");
    mkdirSync(plain);
    for (const [presets, tools, toolTree, editable, registered] of [
      [["edit"], [], tree, false, false],
      [["edit"], [withTool], plain, true, false],
      [["write"], [withTool], plain, true, false],
      [["read"], [withTool], plain, false, false],
      [["bash"], [], plain, false, false],
      [["bash"], [withTool], plain, true, true],
    ] as const)
      expect(harnessCapabilities(state, { presets, tools, toolTree })).toMatchObject({
        editable,
        registered,
      });
    for (const absent of [null, join(state, "missing")]) {
      expect(harnessCapabilities(state, { ...harness, toolTree: absent })).toEqual({
        programs: [],
        envScript: false,
        docs: [],
        hasBuild: false,
        programIndex: [],
        thirdPartyBins: [],
        moduleIndex: [],
        otherLibraryDirs: [],
      });
    }
  });

  it("extracts 1-line summaries, skips boilerplate headers and binaries, and lists up to 6 public Python defs per module", () => {
    const state = folder();
    const tree = join(state, ".toolchain");
    program(
      join(tree, "lib", "stats.py"),
      [
        "# SPDX-License-Identifier: MIT",
        "# Copyright 2026 Example",
        "# Compute weighted survey estimates — résumé support.",
        "def _private(x): return x",
        "def load(path, sep=','): return path",
        "def fit(rows, weights=None): return rows",
        "def f3(a): return a",
        "def f4(a): return a",
        "def f5(a): return a",
        "def f6(a): return a",
        "def f7(a): return a",
      ].join("\n"),
      0o644,
    );
    program(join(tree, "lib", "empty.py"), "", 0o644);
    program(join(tree, "lib", "binmod.py"), Buffer.from([0x00, 0x64, 0x65, 0x66]), 0o644);
    program(join(tree, "lib", "longhead.py"), `"""${"a".repeat(200)}"""\n${"x = 1\n".repeat(1000)}`, 0o644);
    program(join(tree, "lib", "pkg", "__init__.py"), '"""Package summary."""\ndef top(): pass\n', 0o644);
    program(join(tree, "lib", "pkg", "sub.py"), "def helper(x):\n    return x\n", 0o644);
    program(join(tree, "bin", "run-stats"), '#!/usr/bin/env python3\n"""Run stats cleanly."""\n');
    program(join(tree, "bin", "native-tool"), "#!/bin/sh\n# Hidden when registered.\n");
    program(join(tree, "venv", "bin", "pytest"), "#!/bin/sh\n");

    const mods = modulesOf(state);
    expect(mods.find((m) => m.name === "stats")).toEqual({
      name: "stats",
      path: "lib/stats.py",
      summary: "Compute weighted survey estimates — résumé support.",
      defs: ["load(path, sep=',')", "fit(rows, weights=None)", "f3(a)", "f4(a)", "f5(a)", "f6(a)"],
    });
    expect(mods.find((m) => m.name === "empty")).toEqual({
      name: "empty",
      path: "lib/empty.py",
      summary: null,
      defs: [],
    });
    expect(mods.find((m) => m.name === "binmod")).toEqual({
      name: "binmod",
      path: "lib/binmod.py",
      summary: null,
      defs: [],
    });
    const longMod = mods.find((m) => m.name === "longhead");
    expect(longMod?.summary?.length).toBeLessThanOrEqual(110);
    expect(longMod?.summary?.endsWith("...")).toBe(true);
    expect(mods.find((m) => m.name === "pkg")?.summary).toBe("Package summary.");
    expect(mods.find((m) => m.name === "pkg.sub")?.defs).toEqual(["helper(x)"]);
    expect(firstSummaryLine("SPDX-License-Identifier: MIT\n\nReal summary.\nMore.")).toBe("Real summary.");

    const caps = harnessCapabilities(state, {
      presets: ["bash"],
      tools: [
        { name: "native-tool", description: "Native.", parameters: { type: "object", properties: {} } },
      ],
      toolTree: tree,
    });
    expect(caps.programIndex).toEqual([{ name: "run-stats", summary: "Run stats cleanly." }]);
    expect(caps.thirdPartyBins).toEqual([{ dir: "venv/bin/", count: 1 }]);

    const regOnly = folder();
    const regTree = join(regOnly, ".toolchain");
    program(join(regTree, "bin", "native-tool"), "#!/bin/sh\n# Registered.\n");
    program(join(regTree, "venv", "bin", "pytest"), "#!/bin/sh\n");
    const regCaps = harnessCapabilities(regOnly, {
      presets: ["bash"],
      tools: [
        { name: "native-tool", description: "Native.", parameters: { type: "object", properties: {} } },
      ],
      toolTree: regTree,
    });
    expect(regCaps.programIndex).toEqual([]);
    expect(regCaps.thirdPartyBins).toEqual([{ dir: "venv/bin/", count: 1 }]);
  });
});
