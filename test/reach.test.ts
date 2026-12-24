import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "#src/meta/filesystem.ts";
import { gitText } from "#src/meta/git.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { tmpdir } from "#src/meta/os.ts";
import { join } from "#src/meta/path.ts";
import { capturedExecPath } from "#src/meta/process.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import { pathGraph } from "../.claude/skills/test-code-alignment/scripts/scope.ts";
import { lay } from "./helpers/lay.ts";

const REACH = join(import.meta.dir, "../.claude/skills/test-code-alignment/scripts/reach.ts");
const LEDGER = ".claude/skills/test-code-alignment/answered-reach.tsv";
const CONFIG = ".claude/skills/test-code-alignment/reach-config.json";
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-reach-test-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const reach = (tree: string, ...args: readonly string[]) =>
  runCaptured([capturedExecPath, REACH, tree, ...args], { env: { ...Bun.env, ANA_CHECK_HOST: "here" } });
const answers = (...rows: readonly string[]) => ({
  [LEDGER]: ["path\tname\tkind\treason", ...rows, ""].join("\n"),
});

function repository(name: string, files: Readonly<Record<string, string>>): string {
  const tree = join(root, name);
  lay(tree, files);
  gitText(tree, "init", "-q");
  save(tree);
  return tree;
}
function save(tree: string): string {
  gitText(tree, "add", "-A");
  gitText(tree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "state");
  return gitText(tree, "rev-parse", "HEAD");
}

const PRELUDE = 'import { describe, expect, it, test } from "bun:test";\n';
const SHAPES = `export function hit() { return 1; }
export function missed() { return 2; }
export const blockArrow = (xs: readonly number[]) => {
  return xs.map((x) => x + 1).length;
};
export const plainArrow = (x: number) =>
  x + 4;
export const missedArrow = (x: number) => x + 6;
const KEY = "dyn";
export class Box {
  #v = 0;
  get val() { return this.#v; }
  set val(next: number) { this.#v = next; }
  miss() {
    function inner() { return 1; }
    return inner();
  }
  [KEY]() { return 2; }
}
export const table = { row: () => 3 };
`;

describe("which functions a test enters", () => {
  it("names every shape, follows started programs and holds the answers to what is so", async () => {
    const tree = repository("functions", {
      "package.json": "{}",
      [CONFIG]: JSON.stringify({ roots: ["src", "tools"], suites: ["test"], strict: ["src"] }),
      "src/shapes.ts": SHAPES,
      "src/starter.ts":
        'import { join } from "node:path";\nexport const start = () => Bun.spawnSync([process.execPath, join(import.meta.dir, "child.ts")]).exitCode;\n',
      "src/child.ts": "export function childMain() { return 7; }\nchildMain();\n",
      "tools/lenient.ts": "export const used = () => 1;\nexport const beside = () => 2;\n",
      "tools/cold.ts": "export const cold = () => 1;\n",
      "beside/extra.ts": "export const extra = () => 0;\n",
      "test/a.test.ts": `${PRELUDE}import { Box, blockArrow, hit, plainArrow } from "../src/shapes.ts"; import { extra } from "../beside/extra.ts";
import { start } from "../src/starter.ts"; import { used } from "../tools/lenient.ts";
it("enters", () => { const b = new Box(); b.val = 1; expect(hit() + blockArrow([1]) + plainArrow(1) + b.val + used() + extra()).toBe(9); expect(start()).toBe(0); });
`,
    });
    const link = join(root, "link");
    symlinkSync(tree, link);
    const first = await reach(link, "--json");
    expect(first.exitCode).toBe(1);
    expect(capturedJsonParse(first.stdout)).toMatchObject({
      totals: { functions: 16, entered: 8, answered: 0, open: 7, allowed: 1 },
      allowed: [{ file: "tools/lenient.ts", name: "beside", line: 2 }],
      open: [
        ...[
          "missed:2",
          "missedArrow:8",
          "Box.miss:14",
          "Box.miss.inner:15",
          "Box.[KEY]:18",
          "table.row:20",
        ].map((each) => ({
          file: "src/shapes.ts",
          name: each.split(":")[0],
          line: Number(each.split(":")[1]),
        })),
        { file: "tools/cold.ts", name: "cold", line: 1 },
      ],
      stale: [],
      redundant: [],
    });
    expect((await reach(tree, "src/child.ts", "beside/extra.ts")).exitCode).toBe(0);

    lay(
      tree,
      answers(
        "src/shapes.ts\tmissed\tlive-only\twhy",
        "src/shapes.ts\thit\tlive-only\twhy",
        "src/shapes.ts\tgone\tlive-only\twhy",
      ),
    );
    const answered = await reach(tree, "src", "--json");
    expect(capturedJsonParse(answered.stdout)).toMatchObject({
      totals: { answered: 1 },
      stale: [{ name: "gone" }],
      redundant: [{ name: "hit" }],
    });
    for (const rows of [
      ["src/shapes.ts\tmissed\tlive-only\ta", "src/shapes.ts\tmissed\tlive-only\tb"],
      ["src/shapes.ts\tmissed\tbecause\ta"],
      ["src/shapes.ts\tmissed\tlive-only"],
    ]) {
      lay(tree, answers(...rows));
      expect((await reach(tree, "src")).exitCode).toBe(1);
    }

    lay(tree, answers());
    const base = save(tree);
    lay(tree, {
      "src/fresh.ts": "export const untracked = () => 1;\n",
      "tools/lenient.ts":
        "export const used = () => 1;\nexport const beside = () => 2;\nexport const third = () => 3;\n",
    });
    const changed = await reach(tree, "--diff", base, "--json");
    expect(capturedJsonParse(changed.stdout)).toMatchObject({
      totals: { functions: 2, open: 1, allowed: 1 },
      open: [{ file: "src/fresh.ts", name: "untracked", line: 1 }],
    });
    for (const wrong of [["--diff", "nowhere"], ["src/none.ts"], ["--reverse", "src"], ["../outside"]])
      expect((await reach(tree, ...wrong)).exitCode).not.toBe(0);

    lay(tree, {
      "test/red.test.ts": `${PRELUDE}import "../src/shapes.ts"; it("fails", () => expect(1).toBe(2));\n`,
      "test/crash.test.ts": `${PRELUDE}import "../src/shapes.ts"; it("ends", () => process.exit(1));\n`,
    });
    const red = await reach(tree);
    expect(red.exitCode).toBe(1);
    expect(red.stderr).toContain("they fail: test/crash.test.ts, test/red.test.ts");

    for (const config of [
      { roots: ["../escape"] },
      { roots: ["/abs"] },
      { roots: ["."] },
      { roots: [" "] },
      { roots: [] },
      { roots: ["src"], suites: [] },
      { roots: ["src"], x: 1 },
    ]) {
      lay(tree, { [CONFIG]: JSON.stringify(config) });
      expect((await reach(tree, "--orphan-tests")).exitCode).toBe(1);
    }
  }, 120_000);
});

describe("which tests reach something", () => {
  it("follows a program named in two steps from a folder", () => {
    const { leadsTo } = pathGraph(join(import.meta.dir, ".."));
    expect(leadsTo("test/mutate.test.ts")).toContain(".claude/skills/test-code-alignment/scripts/mutate.ts");
  });

  it("separates disconnected blocks and helpers from tooling, started programs and shared functions", async () => {
    const shared = `${PRELUDE}import { value as sharedValue } from "./helpers/shared.ts";\nconst run=()=>sharedValue;\nit("live",()=>expect(run()).toBe(42));\n`;
    const tree = repository("tests", {
      "package.json": "{}",
      "src/main.ts":
        'import "./live.ts"; import "./solo.ts"; import "../tools/task.ts"; import "../tools/cli.ts";',
      "src/dead.ts": "export const lost = 42;",
      "src/solo.ts": "const once = () => 1;\nonce();\n",
      "src/live.ts": "const toString = () => 42;\nexport const value = toString();\n",
      "tools/task.ts": "const read = () => 42;\nexport const answer = read();\n",
      "tools/cli.ts": 'import { value } from "../src/live.ts"; console.log(value);\n',
      "test/helpers/shared.ts": 'export { value } from "../../src/live.ts";',
      "test/helpers/runner.ts": 'import "../../src/live.ts";',
      "test/helpers/unused.ts": 'import "./unused.ts";',
      "test/a.test.ts": `${shared}import * as ns from "../src/live.ts"; import "../src/solo.ts";\nconst { value: destructured } = ns;\nlet assigned = 0; ({ value: assigned } = ns);\nlet value = 0; ({ value } = ns);\nit("destructured",()=>expect(destructured + assigned + value).toBe(126));\nit("dynamic",async()=>{const { value: dyn } = await import("../src/live.ts"); expect(dyn).toBe(42);});\nit("src/live.ts",()=>expect(1).toBe(1));\ndescribe.concurrent("empty",()=>\ntest.each([true])("local",v=>expect(v).toBe(true)));`,
      "test/b.test.ts": shared,
      "test/c.test.ts": `${PRELUDE}test("child",()=>expect(Bun.spawnSync([process.execPath,"helpers/runner.ts"],{cwd:import.meta.dir}).exitCode).toBe(0));`,
      "test/d.test.ts": `${PRELUDE}import {answer} from "../tools/task.ts"; test("tool",()=>expect(answer).toBe(42));`,
      "test/e.test.ts": `${PRELUDE}const cmd = [process.execPath, "../tools/cli.ts"]; test("cross-dir",()=>expect(Bun.spawnSync({cmd,cwd:import.meta.dir}).exitCode).toBe(0));`,
      "test/f.test.ts": `${PRELUDE}const makeRepo = () => { const _unused = { "src/live.ts": 1 }; return "."; }; const git = (dir: string) => Bun.spawnSync(["true", dir], { stdin: new TextEncoder().encode("src/live.ts test/helpers/unused.ts") }); test("unrelated-spawn",()=>{ expect(git(makeRepo()).exitCode).toBe(0); });`,
      "packages/ui/test/lost.test.ts": `${PRELUDE}import type {value} from "../../../src/live.ts"; import {lost} from "../../../src/dead.ts"; it("alone",()=>expect(lost).toBe(42));`,
    });
    const audit = await reach(tree, "--reverse", "--json");
    expect(audit.exitCode).toBe(1);
    expect(capturedJsonParse(audit.stdout)).toEqual({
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
      coverage: [2, 1, 1, 0, 1, 0].map((functions, at) => ({
        suite: `test/${"abcdef".charAt(at)}.test.ts`,
        functions,
        alone: at === 0 ? [{ file: "src/solo.ts", name: "once" }] : [],
      })),
    });

    const outside = join(root, "outside");
    lay(outside, { "evil.test.ts": 'throw new Error("should not run");\n' });
    const escape = repository("escape", { "src/live.ts": "export const x = 1;\n" });
    expect((await reach(escape, "--orphan-tests")).exitCode).toBe(1);
    symlinkSync(outside, join(escape, "test"));
    expect((await reach(escape, "--orphan-tests")).exitCode).toBe(1);
    rmSync(join(escape, "test"));
    mkdirSync(join(escape, "test"));
    expect((await reach(escape, "--orphan-tests")).stderr).toContain("no test found");
  }, 120_000);
});
