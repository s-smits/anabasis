import { afterAll, describe, expect, it } from "bun:test";
import { planOf } from "../.claude/skills/test-code-alignment/scripts/nightly.ts";
import { LEDGER } from "../.claude/skills/test-code-alignment/scripts/shared.ts";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { gitText } from "../src/meta/git.ts";
import { capturedJsonParse } from "../src/meta/json-runtime.ts";
import { dirname, join } from "../src/meta/path.ts";
import { rowsOf, runNightly, runScript, scratchRoot } from "./helpers/mutation.ts";
import { lay } from "./helpers/lay.ts";

const root = scratchRoot();
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the nightly pass", () => {
  const tree = join(root, "nightly-tree");
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(tree, path)), { recursive: true });
    writeFileSync(join(tree, path), text);
  };
  const commit = (message: string) => {
    gitText(tree, "add", ".");
    gitText(tree, "commit", "-q", "-m", message);
    return gitText(tree, "rev-parse", "HEAD");
  };
  const testOf = (name: string, imports: string, body: string) =>
    put(
      `test/${name}.test.ts`,
      `import { expect, it } from "bun:test";\n${imports}\nit("${name}", () => ${body});\n`,
    );
  const doneOf = (state: string) => capturedJsonParse(readFileSync(join(state, "done.json"), "utf8"));

  it("sweeps owners against every test reaching them, then mutates changed lines against the same reach", () => {
    put(
      ".claude/skills/test-code-alignment/reach-config.json",
      JSON.stringify({ roots: ["src", "tools", "packages/ui/src"], exclude: ["src/cycle-*.ts"] }),
    );
    put(
      "src/kernel/solve.ts",
      "export type Flag = boolean;\nexport const above = (x: number): Flag => x > 1;\n",
    );
    put(
      "src/cycle-a.ts",
      'import { ping } from "./cycle-b.ts";\nimport { above } from "./kernel/solve.ts";\nexport const check = (x: number) => (ping() ? above(x) : false);\n',
    );
    put(
      "src/cycle-b.ts",
      'import { check } from "./cycle-a.ts";\nexport const ping = () => typeof check === "function";\n',
    );
    testOf("a-slow-indirect", 'import { check } from "../src/cycle-a.ts";', "expect(check(2)).toBe(true)");
    testOf(
      "z-fast-indirect",
      'import { check } from "../src/cycle-a.ts";',
      "expect([check(1), check(2)]).toEqual([false, true])",
    );
    testOf("literal-mention", "", 'expect("src/kernel/solve.ts").toContain("solve")');
    testOf(
      "type-only",
      'import type { Flag } from "../src/kernel/solve.ts";\nconst ok: Flag = true;',
      "expect(ok).toBe(true)",
    );
    testOf("unrelated", "", "expect(1).toBe(1)");
    put("test/unparseable.test.ts", "export const = ;;;\n");
    put(".gitignore", ".env\ntest/.test-timings.json\n");
    gitText(tree, "init", "-q");
    gitText(tree, "config", "user.email", "test@example.com");
    gitText(tree, "config", "user.name", "Test");
    put("studies/practice.ts", "export const valid = (x: number) => x > 0;\n");
    const head = commit("seed");
    put(".env", "SECRET=1\n");
    const timings = { "test/a-slow-indirect.test.ts": 50_000, "test/z-fast-indirect.test.ts": 100 };
    put("test/.test-timings.json", JSON.stringify({ version: 1, files: timings }));
    const chosen = ["z-fast-indirect", "a-slow-indirect", "literal-mention"];

    const linked = join(root, "nightly-linked");
    gitText(tree, "worktree", "add", "-q", "--detach", linked, "HEAD");
    symlinkSync(linked, join(root, "nightly-link"));
    const linkedHere = join(root, "nightly-linked-plan");
    mkdirSync(linkedHere);
    const linkedPlan = planOf(realpathSync(join(root, "nightly-link")), linkedHere, head, null);
    expect(linkedPlan.jobs.map(({ file, suites }) => [file, Object.keys(suites)])).toStrictEqual([
      ["src/kernel/solve.ts", chosen],
    ]);

    const state = join(root, "nightly-state");
    lay(state, { "done.json": JSON.stringify({ commit: head }) });
    expect(runNightly(tree, state).exitCode).toBe(0);
    const rows = rowsOf(join(state, head, "src_kernel_solve.jsonl"));
    expect(rows.length).toBeGreaterThan(0);
    const killers = (killed: Record<string, boolean | null>) => [
      Object.keys(killed),
      Object.keys(killed).filter((name) => killed[name] === true),
    ];
    expect(new Set(rows.map(({ killed }) => JSON.stringify(killers(killed))))).toStrictEqual(
      new Set([JSON.stringify([chosen, ["z-fast-indirect"]])]),
    );
    expect(doneOf(state)).toMatchObject({ commit: head });
    put("src/dirty-uncommitted.ts", "export const dirty = 1;\n");
    const dirtyNightly = runNightly(tree, state);
    expect(dirtyNightly.exitCode).toBe(2);
    expect(dirtyNightly.stderr.toString()).toContain("dirty working tree");
    rmSync(join(tree, "src/dirty-uncommitted.ts"));
    expect(existsSync(join(state, "clone.clone-0", "test", "z-fast-indirect.test.ts"))).toBe(true);
    expect(existsSync(join(state, "clone.clone-0", ".env"))).toBe(false);
    const noop = runNightly(tree, state);
    expect([noop.exitCode, noop.stdout.toString().includes("0 diff mutants")]).toStrictEqual([0, true]);

    put(
      "src/kernel/solve.ts",
      "export type Flag = boolean;\nexport const above = (x: number): Flag => x > 1;\nexport const below = (x: number): Flag => x < 0;\n",
    );
    put("src/sandbox/extra.ts", "export const zero = (x: number) => x === 0;\n");
    put(
      "src/extra-wrap.ts",
      'import { zero } from "./sandbox/extra.ts";\nexport const wrap = (x: number) => zero(x);\n',
    );
    testOf(
      "extra",
      'import { zero } from "../src/sandbox/extra.ts";',
      "expect([zero(0), zero(1)]).toEqual([true, false])",
    );
    testOf("extra-indirect", 'import { wrap } from "../src/extra-wrap.ts";', "expect(wrap(0)).toBe(true)");
    mkdirSync(join(tree, "src/builder"));
    gitText(tree, "mv", "studies/practice.ts", "src/builder/practice.ts");
    put(
      "tools/campaign/start.ts",
      'import { valid } from "../../src/builder/practice.ts";\nexport const start = (x: number) => valid(x) && x < 3;\n',
    );
    put(
      "tools/campaign/cli.ts",
      'import { start } from "./start.ts";\nconsole.log(JSON.stringify(JSON.parse("[0,1,2,3]").map(start)));\n',
    );
    testOf(
      "journey",
      "",
      'expect(Bun.spawnSync([process.execPath, "tools/campaign/cli.ts"]).stdout.toString().trim()).toBe("[false,true,true,false]")',
    );
    const head2 = commit("diff hunk");
    const diffStem = (owner: string) => join(state, head2, `${owner}.diff-${head.slice(0, 9)}`);
    expect(runNightly(tree, state).exitCode).toBe(3);
    const solveRows = rowsOf(`${diffStem("src_kernel_solve")}.jsonl`);
    const listed = runScript("list", tree, "src/kernel/solve.ts", "--diff", head, "--ids");
    expect(listed.exitCode).toBe(0);
    expect(new Set(listed.stdout.toString().trim().split("\n"))).toEqual(
      new Set(solveRows.map((row) => row.id)),
    );
    expect(
      new Set(solveRows.map(({ line, killed }) => `${String(line)} ${String(killed["literal-mention"])}`)),
    ).toStrictEqual(new Set(["3 false"]));
    expect(
      rowsOf(`${diffStem("src_sandbox_extra")}.jsonl`).every(({ killed }) =>
        Object.values(killed).includes(true),
      ),
    ).toBe(true);
    expect(
      capturedJsonParse(readFileSync(`${diffStem("src_sandbox_extra")}.suites.json`, "utf8")),
    ).toStrictEqual({ extra: ["test/extra.test.ts"], "extra-indirect": ["test/extra-indirect.test.ts"] });
    expect(
      readFileSync(join(state, head2, `survivors.diff-${head.slice(0, 9)}.ids.txt`), "utf8")
        .trim()
        .split("\n"),
    ).toStrictEqual(solveRows.map(({ id }) => id));
    expect(readFileSync(join(state, head2, "report.md"), "utf8")).toMatch(
      /## No test checks these decisions\n\n(?:- .*\n)*- `src\/kernel\/solve\.ts:3 {2}/u,
    );
    expect(readFileSync(join(state, head2, "report.md"), "utf8")).toContain("## Survivor clusters");
    expect(readFileSync(join(state, head2, "report.md"), "utf8")).toContain("`below:3`");
    const orderDir = join(root, "nightly-order");
    mkdirSync(orderDir, { recursive: true });
    for (const base of [head, null]) {
      const plan = planOf(tree, orderDir, head2, base);
      expect(plan.untested).toEqual([]);
      expect(plan.jobs.map(({ file }) => file).toSorted()).toEqual([
        "src/builder/practice.ts",
        "src/kernel/solve.ts",
        "src/sandbox/extra.ts",
        "tools/campaign/start.ts",
      ]);
    }
    for (const owner of ["src_builder_practice", "tools_campaign_start"]) {
      const evidence = rowsOf(`${diffStem(owner)}.jsonl`);
      expect(evidence.length).toBeGreaterThan(0);
      expect(evidence.every(({ killed }) => killed.journey === true)).toBe(true);
    }
    expect(doneOf(state)).toMatchObject({ commit: head2 });
    const again = runNightly(tree, state);
    expect([again.exitCode, again.stdout.toString().includes("0 diff mutants")]).toStrictEqual([3, true]);
    const alias = join(root, "auto-tree");
    symlinkSync(tree, alias);
    const combined = join(root, "auto.jsonl");
    const auto = (files: string[]) =>
      runScript(
        "run",
        alias,
        ...files,
        "--diff",
        head,
        "--suites",
        "auto",
        "--out",
        combined,
        "--local",
        "1",
        "--stop-at-kill",
      );
    const owners = ["src/kernel/solve.ts", "src/sandbox/extra.ts"];
    expect(auto(owners).exitCode).toBe(0);
    const expected = [...solveRows, ...rowsOf(`${diffStem("src_sandbox_extra")}.jsonl`)];
    expect(new Set(rowsOf(combined).map((row) => row.id))).toEqual(new Set(expected.map((row) => row.id)));
    expect(auto(owners.slice(0, 1)).stdout.toString()).toContain(
      `0 mutants run, ${String(solveRows.length)} held`,
    );

    put("src/kernel/untested.ts", "export const orphan = (x: number) => x > 0;\n");
    const head3 = commit("untested only");
    expect(runNightly(tree, state).exitCode).toBe(3);
    expect(readFileSync(join(state, head3, "report.md"), "utf8")).toContain(
      "No nearby test: `src/kernel/untested.ts`",
    );
    expect(doneOf(state)).toMatchObject({ commit: head2 });

    const partial = join(root, "first-attempt");
    const marker = join(root, "cli-executed");
    const cli = (samples: string) =>
      put(
        "tools/campaign/cli.ts",
        `import { start } from "./start.ts";\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\nconsole.log(JSON.stringify(JSON.parse("${samples}").map(start)));\n`,
      );
    cli("[0,1,2,3]");
    commit("record the CLI invocation");
    expect(runNightly(tree, partial).exitCode).toBe(3);
    expect(existsSync(join(partial, "done.json"))).toBe(false);
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    put("notes.md", "unrelated");
    const resumed = commit("unrelated change");
    expect(runNightly(tree, partial).exitCode).toBe(3);
    expect(rowsOf(join(partial, resumed, "src_builder_practice.jsonl")).length).toBeGreaterThan(0);
    expect(existsSync(marker)).toBe(false);
    testOf("another", 'import { valid } from "../src/builder/practice.ts";', "expect(valid(9)).toBe(true)");
    const extended = commit("another reader cannot undo a proven kill");
    expect(runNightly(tree, partial).exitCode).toBe(3);
    const retained = rowsOf(join(partial, extended, "src_builder_practice.jsonl"));
    expect(retained.map((row) => row.killed)).toEqual([{ journey: true }, { journey: true }]);
    expect(existsSync(marker)).toBe(false);
    cli("[0,1,2,4]");
    const entered = commit("change the spawned entry point");
    expect(runNightly(tree, partial).exitCode).toBe(3);
    expect(rowsOf(join(partial, entered, "tools_campaign_start.jsonl")).map(({ id }) => id)).toEqual(
      rowsOf(join(partial, extended, "tools_campaign_start.jsonl")).map(({ id }) => id),
    );
    expect(existsSync(marker)).toBe(false);
    appendFileSync(join(tree, "test/journey.test.ts"), "\n");
    const altered = commit("change the test that caught it");
    expect(runNightly(tree, partial).exitCode).toBe(3);
    const changedRows = rowsOf(join(partial, altered, "tools_campaign_start.jsonl"));
    expect(changedRows.some((row) => row.killed.journey === false)).toBe(true);
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(join(partial, "done.json"))).toBe(false);
    gitText(tree, "checkout", "-q", "--detach", head3);

    put(
      "test/untested.test.ts",
      'import { expect, it } from "bun:test";\nimport { orphan } from "../src/kernel/untested.ts";\nit("orphan", () => { expect(orphan(1)).toBe(true); expect(orphan(0)).toBe(false); });\n',
    );
    const head3b = commit("cover untested");
    expect(runNightly(tree, state).exitCode).toBe(0);
    expect(doneOf(state)).toMatchObject({ commit: head3b });
    writeFileSync(join(state, head3b, "survivors.diff-pinned.ids.txt"), "left by a pass with another base");
    expect(runNightly(tree, state).exitCode).toBe(0);

    put("src/sandbox/extra.ts", "// comment only\nexport const zero = (x: number) => x === 0;\n");
    const head4 = commit("comment only");
    expect(runNightly(tree, state).exitCode).toBe(0);
    expect(existsSync(join(state, head4, `src_sandbox_extra.diff-${head3b.slice(0, 9)}.jsonl`))).toBe(false);
    expect(runNightly(tree, state, ["--diff", head]).exitCode).toBe(3);
    expect(existsSync(join(state, head4, `src_sandbox_extra.diff-${head.slice(0, 9)}.jsonl`))).toBe(true);
    expect(doneOf(state)).toMatchObject({ commit: head4 });
    expect(runNightly(tree, state, ["--diff", "nonexistent-ref"]).exitCode).toBe(2);
    const whole = join(root, "nightly-whole");
    expect(runNightly(tree, whole).exitCode).toBe(3);
    const wholeRows = join(whole, head4, "src_kernel_solve.jsonl");
    expect(new Set(rowsOf(wholeRows).map(({ line }) => line))).toStrictEqual(new Set([2, 3]));
    expect(doneOf(whole)).toMatchObject({ commit: head4 });
    const marked = rowsOf(wholeRows).map((row) =>
      row.line === 2
        ? { ...row, killed: Object.fromEntries(Object.keys(row.killed).map((name) => [name, false])) }
        : row,
    );
    writeFileSync(wholeRows, marked.map((row) => `${JSON.stringify(row)}\n`).join(""));
    rmSync(join(whole, "done.json"));
    put("notes.txt", "outside every suite's reach\n");
    const head4b = commit("unrelated file");
    expect(runNightly(tree, whole).exitCode).toBe(3);
    const byId = (found: readonly { id: string }[]) => found.toSorted((a, b) => a.id.localeCompare(b.id));
    expect(byId(rowsOf(join(whole, head4b, "src_kernel_solve.jsonl")))).toStrictEqual(byId(marked));
    put("test/.test-timings.json", "{broken");
    expect(runNightly(tree, join(root, "nightly-bad")).exitCode).toBe(3);

    gitText(tree, "update-ref", "refs/remotes/origin/main", head);
    gitText(tree, "checkout", "-q", "-f", "-B", "rebased", head);
    put("tools/sub/run.ts", "export const flag = (n: number) => n > 0;\n");
    testOf(
      "sub",
      'import { join } from "node:path";\nconst dir = join("tools", "sub");',
      'expect(dir).toContain("sub")',
    );
    put("src/audit/check.ts", "export const valid = (n: number) => n > 0;\n");
    put("src/campaign/next.ts", "export const next = (n: number) => n > 0;\n");
    const head5 = commit("rebased stack");
    const first = join(root, "nightly-first");
    for (const from of [first, state]) {
      expect(runNightly(tree, from).exitCode).toBe(3);
      expect(readFileSync(join(from, head5, "report.md"), "utf8")).toContain(`(since ${head.slice(0, 9)})`);
    }
    const subStem = join(state, head5, `tools_sub_run.diff-${head.slice(0, 9)}`);
    expect(existsSync(`${subStem}.suites.json`)).toBe(false);
    expect(readFileSync(join(state, head5, "report.md"), "utf8")).toContain(
      "No nearby test: `src/audit/check.ts`",
    );
    expect(readFileSync(join(state, head5, "report.md"), "utf8")).toContain(
      "No nearby test: `src/campaign/next.ts`",
    );
    put(
      LEDGER,
      "path\tlabel\tsource\tkind\treason\nsrc/audit/check.ts\t*\tobsolete\tequivalent\told blanket answer\n",
    );
    const refused = commit("invalid exemption");
    expect(runNightly(tree, state).stderr.toString()).toContain("invalid or duplicate exemption");
    expect(existsSync(join(state, refused))).toBe(false);
  }, 120_000);
});
