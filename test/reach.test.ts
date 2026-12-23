import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "../src/meta/filesystem.ts";
import { gitText } from "../src/meta/git.ts";
import { capturedJsonParse } from "../src/meta/json-runtime.ts";
import { asRecord } from "../src/meta/json-shape.ts";
import { dirname, join } from "../src/meta/path.ts";
import { runReach, scratchRoot } from "./helpers/mutation.ts";

const root = scratchRoot();
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("deterministic function reachability (reach.ts)", () => {
  it("finds every row of the repository's answered-reach ledger on a live named function", () => {
    const repoRoot = join(import.meta.dir, "..");
    const none = join(root, "none.json");
    writeFileSync(none, JSON.stringify({ entered: {} }));
    const scoped = runReach(repoRoot, "--entered", none, "--json");
    expect([0, 1]).toContain(scoped.exitCode ?? -1);
    expect(scoped.stderr.toString()).toBe("");
    expect(capturedJsonParse(scoped.stdout.toString())).toMatchObject({ stale: [] });
  });

  it("separates disconnected blocks and helpers from tooling, spawned children and shared lines", () => {
    const tree = join(root, "reverse");
    mkdirSync(tree, { recursive: true });
    gitText(tree, "init", "-q");
    const put = (path: string, source: string) => {
      mkdirSync(join(tree, dirname(path)), { recursive: true });
      writeFileSync(join(tree, path), source);
    };
    const prelude = 'import {test,it,describe,expect} from "bun:test";\n';
    put("src/main.ts", 'import "./live.ts"; import "../tools/task.ts"; import "../tools/cli.ts";');
    put("src/dead.ts", "export const lost = 42;");
    put("src/live.ts", "const toString = () => 42;\nexport const value = toString();\n");
    put("tools/task.ts", "const read = () => 42;\nexport const answer = read();\n");
    put("tools/cli.ts", 'import { value } from "../src/live.ts"; console.log(value);\n');
    put("test/helpers/shared.ts", 'export { value } from "../../src/live.ts";');
    put("test/helpers/runner.ts", 'import "../../src/live.ts";');
    put("test/helpers/unused.ts", 'import "./unused.ts";');
    const shared = `${prelude}import {value as sharedValue} from "./helpers/shared.ts";\nconst run=()=>sharedValue;\nit("live",()=>expect(run()).toBe(42));\n`;
    put(
      "test/a.test.ts",
      `${shared}import * as ns from "../src/live.ts";\nconst { value: destructured } = ns;\nlet assigned = 0; ({ value: assigned } = ns);\nlet value = 0; ({ value } = ns);\nit("destructured",()=>expect(destructured + assigned + value).toBe(126));\nit("dynamic",async()=>{const { value: dyn } = await import("../src/live.ts"); expect(dyn).toBe(42);});\nit("src/live.ts",()=>expect(1).toBe(1));\ndescribe.concurrent("empty",()=>\ntest.each([true])("local",v=>expect(v).toBe(true)));`,
    );
    put("test/b.test.ts", shared);
    put(
      "test/c.test.ts",
      `${prelude}test("child",()=>expect(Bun.spawnSync([process.execPath,"helpers/runner.ts"],{cwd:import.meta.dir}).exitCode).toBe(0));`,
    );
    put(
      "test/d.test.ts",
      `${prelude}import {answer} from "../tools/task.ts"; test("tool",()=>expect(answer).toBe(42));`,
    );
    put(
      "test/e.test.ts",
      `${prelude}const cmd = [process.execPath, "../tools/cli.ts"]; test("cross-dir",()=>expect(Bun.spawnSync({cmd,cwd:import.meta.dir}).exitCode).toBe(0));`,
    );
    put(
      "test/f.test.ts",
      `${prelude}const makeRepo = () => { const _unused = { "src/live.ts": 1 }; return "."; }; const git = (dir: string) => Bun.spawnSync(["true", dir], { stdin: new TextEncoder().encode("src/live.ts test/helpers/unused.ts") }); test("unrelated-spawn",()=>{ expect(git(makeRepo()).exitCode).toBe(0); expect(Bun.spawnSync({cmd:["true"],env:{FILE:"src/live.ts"}}).exitCode).toBe(0); });`,
    );
    put(
      "packages/ui/test/lost.test.ts",
      `${prelude}import type {value} from "../../../src/live.ts"; import {lost} from "../../../src/dead.ts"; it("alone",()=>expect(lost).toBe(42));`,
    );
    const audit = runReach(tree, "--reverse", "--json");
    expect(audit.exitCode).toBe(1);
    expect(capturedJsonParse(audit.stdout.toString())).toEqual({
      suites: 7,
      disconnected: ["packages/ui/test/lost.test.ts", "test/f.test.ts"],
      tooling: ["test/d.test.ts"],
      outside: [],
      helpers: ["test/helpers/unused.ts"],
      blocks: [
        "packages/ui/test/lost.test.ts:2",
        "test/a.test.ts:11",
        "test/a.test.ts:12",
        "test/a.test.ts:13",
      ],
      coverage: ["a", "b", "c", "d", "e", "f"].map((name) => ({
        suite: `test/${name}.test.ts`,
        functions: Number(name !== "f"),
        unique: Number(name === "d"),
      })),
    });
    expect(runReach(tree, "--reverse", "--entered", "merged").exitCode).toBe(2);

    const escapeTree = join(root, "reverse-escape");
    const outsideDir = join(root, "reverse-outside");
    mkdirSync(join(escapeTree, "src"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(escapeTree, "src/live.ts"), "export const x = 1;\n");
    writeFileSync(join(outsideDir, "evil.test.ts"), 'throw new Error("should not execute");\n');
    symlinkSync(outsideDir, join(escapeTree, "test"));
    expect(runReach(escapeTree, "--orphan-tests").exitCode).toBe(2);
    expect(runReach(escapeTree, "--reverse").exitCode).toBe(2);

    const emptyTree = join(root, "reverse-empty");
    mkdirSync(join(emptyTree, "src"), { recursive: true });
    writeFileSync(join(emptyTree, "src/live.ts"), "export const x = 1;\n");
    expect(runReach(emptyTree, "--reverse", "--json").exitCode).toBe(2);
    expect(runReach(emptyTree, "--orphan-tests", "--json").exitCode).toBe(2);
  });

  it("classifies function shapes, merges saved runs, follows started programs, enforces answered-reach.tsv, and handles symlinks and CLI errors", () => {
    const tree = join(root, "reach-tree");
    const treeLink = join(root, "reach-tree-link");
    const put = (rel: string, content: string) => {
      mkdirSync(join(tree, dirname(rel)), { recursive: true });
      writeFileSync(join(tree, rel), content);
    };
    const commit = (message: string) => {
      gitText(tree, "add", "-A");
      gitText(tree, "commit", "-q", "-m", message);
      return gitText(tree, "rev-parse", "HEAD");
    };
    mkdirSync(tree, { recursive: true });
    symlinkSync(tree, treeLink);
    gitText(tree, "init", "-q");
    gitText(tree, "config", "user.name", "Test");
    gitText(tree, "config", "user.email", "test@example.com");

    put(
      "src/shapes.ts",
      `${[
        "export function oneLineHit() { return 1; }",
        "export function oneLineMiss() { return 2; }",
        "export const blockArrowHit = (xs: readonly number[]) => {",
        "  return xs.map((x) => x + 1).length;",
        "};",
        "export const blockArrowMiss = () => {",
        "  return 3;",
        "};",
        "export const multiExprHit = (x: number) =>",
        "  x + 4;",
        "export const multiExprMiss = (x: number) =>",
        "  x + 5;",
        "export const singleArrow = (x: number) => x + 6;",
        "export const braceLineArrow = (x: number) => { return x + 9;",
        "};",
        "export class Box {",
        "  #v = 0;",
        "  get val() {",
        "    return this.#v;",
        "  }",
        "  set val(next: number) {",
        "    this.#v = next;",
        "  }",
        "  hit() { return 7; }",
        "  miss() {",
        "    return 8;",
        "  }",
        "}",
      ].join("\n")}\n`,
    );
    put("src/allhit.ts", "export const fastDouble = (x: number) => x * 2;\n");
    put(
      "src/worker.ts",
      "export const WORKER_TAG = 1;\nexport function workerEntry() {\n  return 42;\n}\nif (import.meta.main) workerEntry();\n",
    );
    put(
      "src/host-spawner.ts",
      'import { join } from "node:path";\nexport function runChild() {\n  const script = join(import.meta.dir, "child-worker.ts");\n  return Bun.spawnSync([process.execPath, script]).exitCode;\n}\n',
    );
    put(
      "src/child-worker.ts",
      "Object.assign(process, { getBuiltinModule: null });\nexport function childMain() {\n  return 7;\n}\nchildMain();\n",
    );
    put(
      "tools/cli.ts",
      'import { deadHelper } from "./orphan.ts";\nexport function cliMain() {\n  return deadHelper();\n}\nif (import.meta.main) cliMain();\n',
    );
    put("tools/orphan.ts", "export function deadHelper() {\n  return 0;\n}\n");
    put("src/untested-dep.ts", "export function hiddenDep() {\n  return 9;\n}\n");
    put(
      "tools/cross-cli.ts",
      'import { hiddenDep } from "../src/untested-dep.ts";\nexport function crossMain() {\n  return hiddenDep();\n}\nif (import.meta.main) crossMain();\n',
    );
    put("tools/plug/rules/rule-a.ts", "export function ruleA() {\n  return 1;\n}\n");
    put(
      "tools/plug/index.ts",
      'import { ruleA } from "./rules/rule-a.ts";\nexport const plugin = { ruleA };\nif (import.meta.main) ruleA();\n',
    );
    put(
      "test/a.test.ts",
      `${[
        'import { expect, it } from "bun:test";',
        'import { Box, blockArrowHit, braceLineArrow, multiExprHit, oneLineHit } from "../src/shapes.ts";',
        'import { fastDouble } from "../src/allhit.ts";',
        'import { runChild } from "../src/host-spawner.ts";',
        'import { WORKER_TAG } from "../src/worker.ts";',
        'it("hits part A", () => {',
        "  const b = new Box();",
        "  b.val = 1;",
        "  expect(oneLineHit() + blockArrowHit([1]) + multiExprHit(1) + braceLineArrow(1) + b.hit() + b.val + WORKER_TAG + fastDouble(2)).toBe(30);",
        "  expect(runChild()).toBe(0);",
        '  const cross = Bun.spawnSync([process.execPath, "tools/cross-cli.ts"]);',
        '  const plug = Bun.spawnSync([process.execPath, "tools/plug/index.ts"]);',
        "  expect([cross.exitCode, plug.exitCode]).toEqual([0, 0]);",
        "});",
      ].join("\n")}\n`,
    );
    put(
      "test/b.test.ts",
      `${[
        'import { expect, it } from "bun:test";',
        'import { Box, blockArrowMiss, multiExprMiss, oneLineMiss, singleArrow } from "../src/shapes.ts";',
        'it("hits part B and spawns worker", () => {',
        "  expect(oneLineMiss() + blockArrowMiss() + multiExprMiss(1) + singleArrow(1) + new Box().miss()).toBe(26);",
        '  const out = Bun.spawnSync([process.execPath, "src/worker.ts"]);',
        "  expect(out.exitCode).toBe(0);",
        "});",
      ].join("\n")}\n`,
    );
    put(
      ".claude/skills/test-code-alignment/reach-config.json",
      JSON.stringify({ roots: ["src", "tools"], suites: ["test"] }),
    );
    const base = commit("initial");

    const fromA = join(root, "a.json");
    const fromB = join(root, "b.json");
    const runA = runReach(treeLink, "--suites", "test/a.test.ts", "--save-entered", fromA, "--json");
    expect(runA.exitCode).toBe(1);
    expect(capturedJsonParse(runA.stdout.toString())).toMatchObject({
      totals: { functions: 21, entered: 13, answered: 0, unentered: 8 },
      stale: [],
      redundant: [],
      unentered: [
        { file: "src/shapes.ts", line: 2, name: "oneLineMiss" },
        { file: "src/shapes.ts", line: 6, name: "blockArrowMiss" },
        { file: "src/shapes.ts", line: 11, name: "multiExprMiss" },
        { file: "src/shapes.ts", line: 13, name: "singleArrow" },
        { file: "src/shapes.ts", line: 25, name: "Box.miss" },
        { file: "src/worker.ts", line: 2, name: "workerEntry" },
        { file: "tools/cli.ts", line: 2, name: "cliMain" },
        { file: "tools/orphan.ts", line: 1, name: "deadHelper" },
      ],
    });

    const runB = runReach(
      treeLink,
      "src/shapes.ts",
      "--suites",
      "test/b.test.ts",
      "--save-entered",
      fromB,
      "--unentered",
    );
    expect(runB.exitCode).toBe(1);
    expect(runB.stdout.toString().trim().split("\n")).toStrictEqual([
      "src/shapes.ts:1\toneLineHit",
      "src/shapes.ts:3\tblockArrowHit",
      "src/shapes.ts:9\tmultiExprHit",
      "src/shapes.ts:14\tbraceLineArrow",
      "src/shapes.ts:18\tBox.get val",
      "src/shapes.ts:21\tBox.set val",
      "src/shapes.ts:24\tBox.hit",
    ]);

    const times = asRecord(capturedJsonParse(readFileSync(join(tree, "test/.test-timings.json"), "utf8")));
    expect(Object.keys(asRecord(times?.files) ?? {}).toSorted()).toEqual([
      "test/a.test.ts",
      "test/b.test.ts",
    ]);

    const summaryA = runReach(treeLink, "--entered", fromA);
    expect(summaryA.exitCode).toBe(1);
    const summaryText = summaryA.stdout.toString();
    expect(summaryText).toContain("  src: 11/17 (64.7%)");
    expect(summaryText).toContain("  tools: 2/4 (50.0%)");
    expect(summaryText).toContain(
      "unentered clusters (8 across 4 files):\n  src/shapes.ts (5): oneLineMiss:2, blockArrowMiss:6, multiExprMiss:11, singleArrow:13, Box.miss:25",
    );

    const loose = join(root, "loose.json");
    writeFileSync(loose, JSON.stringify({ roots: ["src", "tools"], strict: ["tools"] }));
    const partly = runReach(treeLink, "src/shapes.ts", "--entered", fromA, "--config", loose);
    expect([partly.exitCode, partly.stdout.toString().includes("listed=5")]).toEqual([0, true]);
    for (const untouched of ["src/worker.ts", "tools/cli.ts"])
      expect(runReach(treeLink, untouched, "--entered", fromA, "--config", loose).exitCode).toBe(1);

    const scopedSubtree = runReach(treeLink, "tools/plug/rules", "--entered", fromA, "--json");
    expect(scopedSubtree.exitCode).toBe(0);
    expect(capturedJsonParse(scopedSubtree.stdout.toString())).toMatchObject({
      totals: { functions: 1, entered: 1 },
    });

    const scopedChild = runReach(treeLink, "src/child-worker.ts", "--entered", fromA);
    expect(scopedChild.exitCode).toBe(0);
    expect(scopedChild.stdout.toString()).toContain("1/1 (100.0%)");

    const merged = runReach(
      treeLink,
      "src/shapes.ts",
      "src/allhit.ts",
      "--entered",
      fromA,
      "--entered",
      fromB,
      "--suites-map",
    );
    expect(merged.exitCode).toBe(0);
    expect(merged.stdout.toString()).toContain("13/13 (100.0%) checkable functions entered");
    expect(merged.stdout.toString()).toContain("src/shapes.ts: test/a.test.ts, test/b.test.ts");

    put(
      ".claude/skills/test-code-alignment/answered-reach.tsv",
      [
        "path\tname\tkind\treason",
        "src/worker.ts\tworkerEntry\tlive-only\texempted fixture boundary",
        "tools/cli.ts\tcliMain\tlive-only\texempted fixture boundary",
        "tools/orphan.ts\tdeadHelper\tlive-only\texempted fixture boundary",
        "src/allhit.ts\tfastDouble\tlive-only\talready hit to test redundancy failure",
        "tools/plug/rules/rule-a.ts\truleA\tspawn-boundary\talready entered to test redundancy failure",
      ].join("\n"),
    );
    const withRedundant = runReach(treeLink, "--entered", fromA, "--entered", fromB, "--json");
    expect(withRedundant.exitCode).toBe(1);
    expect(capturedJsonParse(withRedundant.stdout.toString())).toMatchObject({
      totals: { entered: 18, answered: 3, unentered: 0 },
      stale: [],
      redundant: [
        { file: "src/allhit.ts", name: "fastDouble" },
        { file: "tools/plug/rules/rule-a.ts", name: "ruleA" },
      ],
    });
    const redundantUnentered = runReach(treeLink, "--entered", fromA, "--entered", fromB, "--unentered");
    expect(redundantUnentered.exitCode).toBe(1);
    expect(redundantUnentered.stderr.toString()).toContain(
      "redundant answered-reach: src/allhit.ts\tfastDouble",
    );
    expect(redundantUnentered.stderr.toString()).toContain(
      "redundant answered-reach: tools/plug/rules/rule-a.ts\truleA",
    );

    put(
      ".claude/skills/test-code-alignment/answered-reach.tsv",
      [
        "path\tname\tkind\treason",
        "src/worker.ts\tworkerEntry\tlive-only\texempted fixture boundary",
        "tools/cli.ts\tcliMain\tlive-only\texempted fixture boundary",
        "tools/orphan.ts\tdeadHelper\tlive-only\texempted fixture boundary",
      ].join("\n"),
    );
    const cleanLedger = runReach(treeLink, "--entered", fromA, "--entered", fromB, "--json");
    expect(cleanLedger.exitCode).toBe(0);
    expect(capturedJsonParse(cleanLedger.stdout.toString())).toMatchObject({
      totals: { entered: 18, answered: 3, unentered: 0 },
      stale: [],
      redundant: [],
    });

    put(
      ".claude/skills/test-code-alignment/answered-reach.tsv",
      [
        "path\tname\tkind\treason",
        "tools/orphan.ts\tdeadHelper\tlive-only\ta",
        "tools/orphan.ts\tdeadHelper\tlive-only\tb",
      ].join("\n"),
    );
    expect(runReach(treeLink, "--entered", fromA, "--entered", fromB).exitCode).toBe(2);

    put(
      ".claude/skills/test-code-alignment/answered-reach.tsv",
      [
        "path\tname\tkind\treason",
        "tools/orphan.ts\tmissingFn\tlive-only\tstale row",
        "other/typo.ts\tnope\tlive-only\tout-of-root stale row",
      ].join("\n"),
    );
    const staleFull = runReach(treeLink, "--entered", fromA, "--entered", fromB, "--json");
    expect(staleFull.exitCode).toBe(1);
    expect(capturedJsonParse(staleFull.stdout.toString())).toMatchObject({
      stale: [
        { file: "tools/orphan.ts", name: "missingFn" },
        { file: "other/typo.ts", name: "nope" },
      ],
    });

    put(
      ".claude/skills/test-code-alignment/answered-reach.tsv",
      ["path\tname\tkind\treason", "src/shapes.ts\tvanishedFn\tlive-only\tstale diff row"].join("\n"),
    );
    put(
      "src/shapes.ts",
      `${readFileSync(join(tree, "src/shapes.ts"), "utf8")}export function freshUncalled() {\n  return 99;\n}\n`,
    );
    commit("add uncalled function");
    put("src/untracked.ts", "export function untrackedMiss() {\n  return 1;\n}\n");
    const diffRun = runReach(treeLink, "--diff", base, "--unentered");
    expect(diffRun.exitCode).toBe(1);
    expect(diffRun.stdout.toString().trim().split("\n")).toStrictEqual([
      "src/shapes.ts:29\tfreshUncalled",
      "src/untracked.ts:1\tuntrackedMiss",
    ]);
    expect(diffRun.stderr.toString()).toContain("stale answered-reach: src/shapes.ts\tvanishedFn");

    put(
      "src/shapes.ts",
      readFileSync(join(tree, "src/shapes.ts"), "utf8").split("export function freshUncalled")[0] ?? "",
    );
    const deletion = runReach(treeLink, "--diff", "HEAD", "--entered", fromA, "--unentered");
    expect(deletion.stderr.toString()).toContain("stale answered-reach: src/shapes.ts\tvanishedFn");
    expect(runReach(join(treeLink, "src/shapes.ts")).exitCode).toBe(2);
    expect(runReach(treeLink, "src/nonexistent.ts").exitCode).toBe(2);
    expect(runReach(treeLink, "--suites", "test").exitCode).toBe(2);
    expect(runReach(treeLink, "--diff", "not-a-real-ref").exitCode).toBe(2);
    expect(runReach(treeLink, "--entered", fromA, "--suites", "test/a.test.ts").exitCode).toBe(2);

    put(
      "src/edge-shapes.ts",
      [
        "const wrap = <T>(fn: () => T) => fn();",
        "export const wrapped = wrap(() => {",
        "  function innerHelper() {",
        "    return 1;",
        "  }",
        "  return innerHelper;",
        "});",
        "export const shortCircuitArrow = (x: number) => x > 0 ||",
        "  x === -1;",
        "export const emptyMultiArrow = () => {",
        "};",
        'const KEY = "dyn";',
        "export class Computed {",
        "  [KEY]() {",
        "    return 2;",
        "  }",
        "}",
        "export const table = { row: () => 3 };",
      ].join("\n"),
    );
    const traced = join(root, "edge.json");
    writeFileSync(
      traced,
      JSON.stringify({ entered: { "src/edge-shapes.ts": { wrap: [], shortCircuitArrow: ["a"] } } }),
    );
    const edgeRun = runReach(treeLink, "src/edge-shapes.ts", "--entered", traced, "--unentered");
    expect(edgeRun.stdout.toString().trim().split("\n")).toEqual([
      "src/edge-shapes.ts:3\twrapped.innerHelper",
      "src/edge-shapes.ts:10\temptyMultiArrow",
      "src/edge-shapes.ts:14\tComputed.[KEY]",
      "src/edge-shapes.ts:18\ttable.row",
    ]);

    put("packages/ui/src/server/ui-core.ts", "export function uiCore() {\n  return 1;\n}\n");
    put("packages/ui/src/live.ts", "export function browserOnly() {\n  return 2;\n}\n");
    put("packages/ui/src/App.tsx", "export function App() {\n  return null;\n}\n");
    put(
      "packages/ui/test/ui-core.test.ts",
      'import { expect, it } from "bun:test";\nimport { uiCore } from "../src/server/ui-core.ts";\nit("hits uiCore", () => expect(uiCore()).toBe(1));\n',
    );
    mkdirSync(join(tree, "empty-suites"), { recursive: true });
    put(
      ".claude/skills/test-code-alignment/answered-reach.tsv",
      ["path\tname\tkind\treason", "packages/ui/src/live.ts\tbrowserOnly\tlive-only\texcluded file"].join(
        "\n",
      ),
    );
    const uiConfig = join(root, "reach-ui.json");
    writeFileSync(
      uiConfig,
      JSON.stringify({
        roots: ["src", "packages/ui/src"],
        exclude: ["packages/ui/src/**/*.tsx", "./packages/ui/src/live.ts"],
        suites: ["test", "test", "empty-suites", "packages/ui/test/ui-core.test.ts"],
      }),
    );
    const uiScoped = runReach(
      treeLink,
      "--config",
      uiConfig,
      "--entered",
      fromA,
      "--entered",
      fromB,
      "--json",
    );
    expect(uiScoped.exitCode).toBe(1);
    const uiJson = asRecord(capturedJsonParse(uiScoped.stdout.toString()));
    expect(Object.keys(asRecord(uiJson?.compartments) ?? {})).toContain("packages/ui/src/server");
    expect(Object.keys(asRecord(uiJson?.compartments) ?? {}).some((k) => k.startsWith("tools"))).toBe(false);
    expect(uiJson).toMatchObject({ stale: [{ file: "packages/ui/src/live.ts", name: "browserOnly" }] });
    expect(uiJson?.unentered).toContainEqual({
      file: "packages/ui/src/server/ui-core.ts",
      line: 1,
      name: "uiCore",
    });
    expect(
      (Array.isArray(uiJson?.unentered) ? uiJson.unentered : []).some((u) => {
        const f = asRecord(u)?.file;
        return f === "packages/ui/src/live.ts" || f === "packages/ui/src/App.tsx";
      }),
    ).toBe(false);

    const uiText = runReach(treeLink, "--config", uiConfig, "--entered", fromA, "--entered", fromB);
    expect(uiText.stdout.toString()).toContain("  packages/ui: 0/1 (0.0%)");

    const uiDirLive = runReach(treeLink, "packages/ui/src", "--config", uiConfig, "--json");
    expect(uiDirLive.exitCode).toBe(1);
    expect(capturedJsonParse(uiDirLive.stdout.toString())).toMatchObject({
      totals: { functions: 1, entered: 1, unentered: 0 },
      stale: [{ file: "packages/ui/src/live.ts", name: "browserOnly" }],
    });

    const emptySuiteConfig = join(root, "reach-empty.json");
    writeFileSync(emptySuiteConfig, JSON.stringify({ roots: ["packages/ui/src"], suites: ["empty-suites"] }));
    expect(runReach(treeLink, "--config", emptySuiteConfig, "--json").exitCode).toBe(1);

    rmSync(join(tree, ".claude/skills/test-code-alignment/reach-config.json"));
    const fallbackRun = runReach(treeLink, "--entered", fromA, "--entered", fromB, "--json");
    expect(
      Object.keys(asRecord(capturedJsonParse(fallbackRun.stdout.toString()))?.compartments ?? {}),
    ).toEqual(["src"]);

    const outsideDir = join(root, "outside-root");
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(tree, "escape-link"));
    const badConfig = join(root, "reach-bad.json");
    for (const bad of [
      { roots: ["../escape"] },
      { roots: ["/abs"] },
      { roots: ["."] },
      { roots: ["   "] },
      { roots: [] },
      { roots: ["escape-link"] },
      { roots: ["src"], suites: [] },
      { roots: ["src"], suites: ["../escape"] },
      { roots: ["src"], suites: ["/abs"] },
      { roots: ["src"], x: 1 },
    ]) {
      writeFileSync(badConfig, JSON.stringify(bad));
      expect(runReach(treeLink, "--config", badConfig, "--entered", fromA).exitCode).toBe(2);
    }
    writeFileSync(badConfig, "{not-json");
    expect(runReach(treeLink, "--config", badConfig, "--entered", fromA).exitCode).toBe(2);
    expect(runReach(treeLink, "--config", "", "--entered", fromA).exitCode).toBe(2);
    expect(
      runReach(treeLink, "--config", join(root, "missing-config.json"), "--entered", fromA).exitCode,
    ).toBe(2);
  }, 60_000);
});
