import { afterAll, describe, expect, it } from "bun:test";
import {
  handleStreamLine,
  isCompleteResult,
  takeFleetBatch,
} from "../.claude/skills/test-code-alignment/scripts/fleet.ts";
import { suiteSelector } from "../.claude/skills/test-code-alignment/scripts/reach.ts";
import { withoutPassersBy } from "../.claude/skills/test-code-alignment/scripts/entered.ts";
import { mutantsOf } from "../.claude/skills/test-code-alignment/scripts/faults.ts";
import { clustersOf } from "../.claude/skills/test-code-alignment/scripts/report.ts";
import { parseBunVerdict } from "../.claude/skills/test-code-alignment/scripts/local-runner.ts";
import {
  indexSuites,
  LEDGER,
  productionSpawners,
  resultsOf,
} from "../.claude/skills/test-code-alignment/scripts/shared.ts";
import { TYPES } from "../.claude/skills/test-code-alignment/scripts/types.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { gitMaybe, gitText, gitTextInEnv } from "../src/meta/git.ts";
import { hold, release, runCaptured } from "../src/meta/subprocess.ts";
import { capturedJsonParse } from "../src/meta/json-runtime.ts";
import { asRecord } from "../src/meta/json-shape.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { dirname, join } from "../src/meta/path.ts";
import { snapshotTree } from "../tools/runs/host-config.ts";
import { localPipe, rowsOf, runReach, runScript, scratchRoot, SCRIPT } from "./helpers/mutation.ts";

const idOf = (tree: string, file: string, label: string): string =>
  mutantsOf(tree, file).find((mutant) => mutant.label === label)?.id ?? `no ${label} in ${file}`;

const root = scratchRoot();
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the mutation oracle", () => {
  it("finds every row of the repository's answered-survivors ledger on a current mutant", () => {
    const empty = join(root, "empty.jsonl");
    writeFileSync(empty, "");
    const read = Bun.spawnSync([capturedExecPath, SCRIPT, "report", empty], {
      ...localPipe(),
      cwd: join(import.meta.dir, ".."),
    });
    expect([read.exitCode, read.stderr.toString()]).toEqual([0, ""]);
  });

  it("counts a fault the type checker refuses as caught, without running a test on it", () => {
    const tree = join(root, "typed");
    mkdirSync(tree);
    const compilerOptions = {
      strict: true,
      noUnusedLocals: true,
      noEmit: true,
      types: [],
      module: "preserve",
    };
    writeFileSync(
      join(tree, "tsconfig.json"),
      JSON.stringify({ compilerOptions, include: ["a.ts", "b.ts"] }),
    );
    writeFileSync(
      join(tree, "a.ts"),
      "export function size(text: string | null) {\n  if (text === null) return 0;\n  return text.length;\n}\n",
    );
    writeFileSync(
      join(tree, "b.ts"),
      'import { size } from "./a.ts";\nexport const both = (): number => size("a") + size("b");\n',
    );
    writeFileSync(
      join(tree, "a.test.ts"),
      'import { expect, it } from "bun:test";\nit("tries nothing", () => expect(1).toBe(1));\n',
    );
    const out = join(root, "typed.jsonl");
    const run = runScript("run", tree, "a.ts", "b.ts", "--out", out, "--suites", "a.test.ts", "--jobs", "1");
    expect([run.exitCode, run.stderr.toString()]).toEqual([0, ""]);
    expect(Object.fromEntries(rowsOf(out).map(({ label, killed }) => [label, killed]))).toEqual({
      "delete if": { [TYPES]: true },
      "=== -> !==": { [TYPES]: true },
      "0 -> 1": { a: false },
      "+ -> -": { a: false },
    });
    expect(resultsOf(out).every((row) => isCompleteResult(row, ["a"]))).toBe(true);
  });

  it("records bailed kills, solo and comparative reports, survivor IDs, and answers above a tenth of the earlier pass's survivors", () => {
    const tree = join(root, "tree");
    mkdirSync(tree);
    writeFileSync(
      join(tree, "a.ts"),
      'export const above = (x: number) => {\n  console.log(x > 9);\n  return x > 1;\n};\nexport const label = (x: number) => (x > 5 ? "big" : "small");\n',
    );
    writeFileSync(
      join(tree, "a.test.ts"),
      [
        'import { expect, it } from "bun:test";',
        'import { above } from "./a.ts";',
        'it("is not above at its bound", () => expect(above(1)).toBe(false));',
        'it("is above past it", () => expect(above(2)).toBe(true));',
        'it("is not above below it", () => expect(above(0)).toBe(false));',
      ].join("\n"),
    );
    const suites = join(root, "suites.json");
    writeFileSync(suites, JSON.stringify({ t: ["a.test.ts"] }));
    const out = join(root, "out.jsonl");
    const run = runScript("run", tree, "a.ts", "--out", out, "--suites", suites, "--jobs", "1");
    expect(run.exitCode).toBe(0);
    const rows = rowsOf(out);
    const onLine = (line: number) => rows.filter((row) => row.line === line);
    expect(onLine(2)).toEqual([]);
    expect(onLine(3).length).toBeGreaterThan(0);
    expect(onLine(5).length).toBeGreaterThan(0);
    expect(new Set(onLine(3).map(({ killed }) => killed.t))).toStrictEqual(new Set([true]));
    expect(new Set(onLine(5).map(({ killed }) => killed.t))).toStrictEqual(new Set([false]));

    const reportIn = (...argv: string[]) =>
      Bun.spawnSync([capturedExecPath, SCRIPT, ...argv], { ...localPipe(), cwd: tree });
    const solo = reportIn("report", out, out);
    expect(solo.exitCode).toBe(1);
    expect(solo.stdout.toString().trim()).toBe(
      `file  killed  answered  survived  unread\na.ts  ${String(onLine(3).length)}  0  ${String(onLine(5).length)}  0`,
    );
    const soloSurvivors = reportIn("report", out, "--survivors");
    expect(soloSurvivors.exitCode).toBe(1);
    expect(soloSurvivors.stdout.toString().trim().split("\n")).toStrictEqual(onLine(5).map((row) => row.id));
    const clustered = reportIn("report", out, "--clusters");
    expect(clustered.exitCode).toBe(1);
    expect(clustered.stdout.toString().trim()).toContain(
      `a.ts  label:5  ${String(onLine(5).length)}  commit-r`,
    );
    mkdirSync(join(tree, dirname(LEDGER)), { recursive: true });
    writeFileSync(
      join(tree, LEDGER),
      [
        "path\tlabel\tsource\tkind\treason",
        ...onLine(5).map(
          ({ label }) =>
            `a.ts\t${label}\texport const label = (x: number) => (x > 5 ? "big" : "small");\tpresentation\tfixture label`,
        ),
      ].join("\n"),
    );
    const answered = reportIn("report", out);
    expect([answered.exitCode, answered.stdout.toString().trim()]).toEqual([
      0,
      `file  killed  answered  survived  unread\na.ts  ${String(onLine(3).length)}  ${String(onLine(5).length)}  0  0`,
    ]);
    expect(reportIn("report", out, "--survivors").stdout.toString().trim()).toBe("");
    const answeredCount = onLine(5).length;
    const passOf = (survivors: number) => {
      const path = join(root, `pass-${String(survivors)}.jsonl`);
      const row = (at: number) => JSON.stringify({ ...onLine(5)[0], id: `a.ts:${String(at)}:x` });
      writeFileSync(path, `${Array.from({ length: survivors }, (_, at) => row(at)).join("\n")}\n`);
      return path;
    };
    const capped = [10 * answeredCount - 1, 10 * answeredCount].map(
      (survivors) => reportIn("report", out, "--before", passOf(survivors)).exitCode,
    );
    expect(capped).toEqual([1, 0]);
    const retry = join(root, "retry.jsonl");
    const first = onLine(5)[0];
    if (first === undefined) throw new Error("expected a survivor");
    const unread = { ...first, killed: { t: null } };
    writeFileSync(retry, JSON.stringify(unread));
    const skipped = reportIn("report", out, retry, "--survivors");
    expect(skipped.exitCode).toBe(1);
    expect(skipped.stdout.toString().trim()).toBe(first.id);
    expect(reportIn("report", retry, out).exitCode).toBe(0);
    const short = passOf(10 * answeredCount - 1);
    writeFileSync(short, readFileSync(short, "utf8") + JSON.stringify(unread));
    expect(reportIn("report", out, "--before", short).exitCode).toBe(1);
    const stale = join(root, "stale.jsonl");
    const gone = { id: "a.ts:9999:> -> >=", file: "a.ts", line: 5, label: "> -> >=", killed: { t: false } };
    const goneKilled = { ...gone, id: "a.ts:9998:> -> >=", killed: { t: true } };
    writeFileSync(
      stale,
      `${readFileSync(out, "utf8")}${JSON.stringify(gone)}\n${JSON.stringify(goneKilled)}\n`,
    );
    const staleRead = reportIn("report", stale, "--survivors");
    expect([staleRead.exitCode, staleRead.stdout.toString().trim()]).toEqual([1, gone.id]);
    expect(staleRead.stderr.toString()).toContain("1 stale mutant ID");
    const code = readFileSync(join(tree, "a.ts"), "utf8");
    writeFileSync(join(tree, "a.ts"), `const above = 1;\n${code}`);
    const moved = reportIn("report", out);
    expect([moved.exitCode, moved.stdout.toString()]).toEqual([0, answered.stdout.toString()]);
    writeFileSync(join(tree, "a.ts"), code);
    const ledger = join(tree, LEDGER);
    const [header = "", ...answers] = readFileSync(ledger, "utf8").split("\n");
    writeFileSync(
      ledger,
      [
        header,
        "a.ts\t1 -> 2\texport const gone = 1;\tequivalent\trewritten",
        answers[0]?.replace(first.label, "wrong operator"),
        ...answers,
      ].join("\n"),
    );
    const lapsed = reportIn("report", out);
    expect([lapsed.exitCode, lapsed.stderr.toString().trim()]).toEqual([
      1,
      [
        "mutate: ledger row must match exactly one current mutant: a.ts  1 -> 2  export const gone = 1;",
        'ledger row must match exactly one current mutant: a.ts  wrong operator  export const label = (x: number) => (x > 5 ? "big" : "small");',
      ].join("\n"),
    ]);
    const answer = answers[0] ?? "";
    for (const bad of [
      answer,
      answer.replace(first.label, "*"),
      answer.replace("fixture label", ""),
      answer.replace("presentation", "unknown"),
    ]) {
      writeFileSync(ledger, [header, bad, ...(bad === answer ? [answer] : [])].join("\n"));
      expect(reportIn("report", out).stderr.toString()).toContain("invalid or duplicate exemption");
    }
    rmSync(join(tree, ".claude"), { recursive: true });

    writeFileSync(retry, JSON.stringify({ ...first, killed: { old: null, kept: true } }));
    expect(reportIn("report", retry, "--old", "old").exitCode).toBe(0);
    writeFileSync(stale, JSON.stringify({ ...gone, killed: { old: true, kept: false } }));
    for (const flags of [[], ["--clusters"], ["--survivors"]]) {
      const lost = reportIn("report", stale, "--old", "old", ...flags);
      expect(lost.exitCode).toBe(1);
      expect(lost.stderr.toString()).toContain("1 stale mutant ID");
      expect(lost.stdout.toString()).toContain(flags.length === 0 ? "a.ts  0  0  0  0  1" : gone.id);
    }
    const compared = reportIn("report", out, "--old", "t");
    expect(compared.exitCode).toBe(1);
    expect(compared.stdout.toString().trim()).toBe(
      `file  ON  O-  -N  --  unread\na.ts  0  ${String(onLine(3).length)}  0  ${String(onLine(5).length)}  0`,
    );
  }, 60_000);

  it("tries one named test before all of them, and lists the code no test would miss", () => {
    const tree = join(root, "one-first");
    const testOf = (name: string, body: string) =>
      writeFileSync(
        join(tree, "test", `${name}.test.ts`),
        `import { expect, it } from "bun:test";\nimport { cap } from "../src/a.ts";\nit("caps", () => ${body});\n`,
      );
    for (const folder of ["src", "test"]) mkdirSync(join(tree, folder), { recursive: true });
    writeFileSync(
      join(tree, "src/a.ts"),
      "export const cap = (x: number) => {\n  if (x === 7) return 7;\n  return x > 9 ? 0 : x;\n};\n",
    );
    testOf("weak", "expect(cap(12)).toBe(0)");
    testOf("strong", "expect([7, 8, 9, 10].map(cap)).toEqual([7, 8, 9, 0])");
    const out = join(root, "one-first.jsonl");
    const readWith = (suites: string) => {
      const run = runScript("run", tree, "src/a.ts", "--out", out, "--suites", suites, "--stop-at-kill");
      expect(run.exitCode).toBe(0);
      return Bun.spawnSync([capturedExecPath, SCRIPT, "report", out, "--clusters"], {
        ...localPipe(),
        cwd: tree,
      });
    };
    expect(readWith("./test/weak.test.ts").stderr.toString()).toContain(
      "missed without 1 of the 2 tests that reach it (strong)",
    );
    const all = readWith("auto");
    expect(all.stderr.toString()).not.toContain("missed without");
    expect(all.stdout.toString()).toContain(
      "name what they protect:\n  src/a.ts:2 if (x === 7) return 7;\n1/",
    );
    const caught = () => rowsOf(out).filter(({ killed }) => Object.values(killed).includes(true)).length;
    const [before, rows] = [caught(), rowsOf(out).length];
    readWith("test/weak.test.ts");
    expect([caught(), rowsOf(out).length - rows]).toEqual([before, 1]);
    const quickly = (ms: Readonly<Record<string, number>>, seen = "") => {
      const files = Object.fromEntries(Object.entries(ms).map(([name, at]) => [`test/${name}.test.ts`, at]));
      writeFileSync(join(tree, "test/.test-timings.json"), JSON.stringify({ version: 1, files }));
      writeFileSync(out, seen);
      readWith("quick");
      return rowsOf(out).map(({ killed }) =>
        Object.entries(killed).flatMap(([name, said]) => (said === null ? [] : [name])),
      );
    };
    const slow = { weak: 6000, strong: 7000 };
    expect(new Set(quickly(slow).flat())).toEqual(new Set(["weak"]));
    const earlier = { id: "src/a.ts:0:gone", file: "src/a.ts", line: 1, label: "gone", fn: "cap" };
    const once = `${JSON.stringify({ ...earlier, killed: { strong: true } })}\n`;
    expect(new Set(quickly(slow, once).slice(1).flat())).toEqual(new Set(["strong"]));
    for (const name of ["a", ...Array.from({ length: 9 }, (_, nth) => `more-${String(nth)}`)])
      testOf(name, "cap(1)");
    const tried = quickly({ weak: 5001, strong: 5000, a: 5001 });
    expect(new Set(tried.flat())).toContain("a");
    expect(new Set(tried.flat())).not.toContain("weak");
    expect(Math.max(...tried.map(({ length }) => length))).toBe(8);
    readWith("quick");
    expect(rowsOf(out)).toHaveLength(tried.length);
  }, 60_000);

  it("runs of a slow file only the tests that enter the function, and all of it where those fail alone", () => {
    const tree = join(root, "by-test");
    const at = (name: string) => join(root, `by-test-${name}`);
    const [ran, map, out] = [at("ran"), at("map.json"), at("out.jsonl")];
    for (const folder of ["src", "test"]) mkdirSync(join(tree, folder), { recursive: true });
    writeFileSync(
      join(tree, "src/a.ts"),
      "export const up = (x: number) => x + 5;\nexport const down = (x: number) => x - 5;\nexport const ready = () => 5 + 5;\n",
    );
    writeFileSync(
      join(tree, "test/a.test.ts"),
      `import { appendFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "bun:test";
import { down, ready, up } from "../src/a.ts";
let last = 0;
const note = (name: string) => appendFileSync(${JSON.stringify(ran)}, name + "\\n");
describe("goes (a|b) & 'up'", () => {
  beforeAll(() => { last = ready() - 10; });
  it.each([1])("from %d", (x) => { note("up"); last += up(x); expect(up(x)).toBe(6); });
});
it.skip("is left out", () => {});
it("goes down", () => { note("down"); expect(down(last)).toBe(1); });
it("adds nothing", () => { note("nothing"); expect(last).toBe(6); });
`,
    );
    writeFileSync(
      join(tree, "test/.test-timings.json"),
      JSON.stringify({ version: 1, files: { "test/a.test.ts": 10_001 } }),
    );
    writeFileSync(join(tree, ".gitignore"), "test/.test-timings.json\n");
    const git = (...args: readonly string[]) =>
      gitText(tree, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args);
    for (const args of [
      ["init", "-q"],
      ["add", "-A"],
      ["commit", "-q", "--no-verify", "-m", "a"],
    ])
      git(...args);
    runReach(tree, "src/a.ts", "--suites", "test/a.test.ts", "--save-entered", map);
    const { entered, names } = asRecord(capturedJsonParse(readFileSync(map, "utf8"))) ?? {};
    const file = "test/a.test.ts";
    expect([entered, names]).toEqual([
      { "src/a.ts": { up: [`${file}#0`], down: [`${file}#1`], ready: [file] } },
      { [file]: ["goes (a|b) & 'up' > from 1", "goes down", "adds nothing"] },
    ]);
    writeFileSync(ran, "");
    const args = ["run", tree, "src/a.ts", "--out", out, "--suites", file, "--entered", map, "--local", "1"];
    expect(runScript(...args).exitCode).toBe(0);
    expect(rowsOf(out).map(({ killed }) => killed)).toEqual(Array.from({ length: 7 }, () => ({ a: true })));
    const order = [
      "up up up",
      "down down up down up down nothing",
      "down up down",
      "up down up down up down",
    ];
    expect(readFileSync(ran, "utf8").trim().replaceAll("\n", " ")).toBe(order.join(" "));
  }, 60_000);

  it("leaves out a test that costs over an hour per catch, save where it caught or nothing nearer enters", () => {
    const [near, far] = ["test/near.test.ts", "test/far.test.ts"];
    const suites = { near: [near], far: [far] };
    const [whole, cut] = [
      { f: [near, `${far}#1`], g: [far] },
      { f: [near], g: [far] },
    ];
    const jobs = ["a.ts", "b.ts"].map((file) => ({ file, suites, entered: whole }));
    const row = (caught: boolean) => ({ file: "a.ts", fn: "f", killed: { near: false, far: caught } });
    const keptBy = (hours: number, ...caught: boolean[]) =>
      withoutPassersBy(jobs, caught.map(row), { [far]: hours * 3_600_000 }).map(({ entered }) => entered);
    expect(keptBy(1, false)).toEqual([whole, whole]);
    expect(keptBy(1, false, false)).toEqual([cut, cut]);
    expect(keptBy(1, true, false)).toEqual([whole, cut]);
    expect(keptBy(1, true, true)).toEqual([whole, whole]);
  });

  it("keeps a fault's name through edits elsewhere, and never gives it to another fault", () => {
    const tree = join(root, "names");
    mkdirSync(tree);
    const namesOf = (...lines: string[]) => {
      writeFileSync(join(tree, "a.ts"), lines.join("\n"));
      return mutantsOf(tree, "a.ts").map(({ id }) => id);
    };
    const labelOf = (id: string) => id.split(":").slice(2).join(":");
    const run = (name: string, ...body: string[]) => [
      `class ${name} {`,
      "  run(x: number) {",
      ...body,
      "  }",
      "}",
    ];
    expect(namesOf("const f = (n?: number) => [n ?? -1, n ? -1 : 0, n === -1];").map(labelOf)).toEqual([
      "?? -> &&",
      "swap ?:",
      "0 -> 1",
      "=== -> !==",
      "1 -> 2",
    ]);
    expect(
      namesOf(
        "const f = Buffer.alloc(1 << 20);",
        "const g = [String(3), () => 2];",
        'const h = (n: number) => [n > 4 ? "Four left." : "", n > 5 ? "a" : "b"];',
      ).map(labelOf),
    ).toEqual(["2 -> 3", "swap ?:", "> -> >=", "5 -> 6"]);
    const [above, other, two] = ["    return x > 1;", "    return x > 2;", "    if (x > 1) x += 1;"];
    const [a, b] = namesOf(...run("A", above), ...run("B", above)).filter((id) => id.includes("> -> >="));
    expect(namesOf("", "const n = 4;", ...run("A", above))).toContain(a ?? "");
    const edited = namesOf(...run("A", other), ...run("B", above));
    expect([edited.includes(a ?? ""), edited.includes(b ?? "")]).toEqual([false, true]);
    const once = namesOf(...run("A", two));
    const twice = namesOf(...run("A", two, two));
    expect(new Set(twice).size).toBe(2 * once.length);
    expect(twice.filter((id) => once.includes(id))).toEqual([]);
    const wait = (ms: number) => namesOf(...run("A", `    return x + ${String(ms)};`)).length;
    expect([wait(999), wait(1000)]).toEqual([2, 1]);
    expect(namesOf("const f = (x: number) => x > 1 || Date.now() - x >= 9;").map(labelOf)).toEqual([
      "|| -> &&",
      "> -> >=",
      "1 -> 2",
      "- -> +",
      "9 -> 10",
    ]);
    const held = (name: string) => [`const ${name} = once((x: number) => {`, above, "});"];
    const [, second] = namesOf(...held("f"), ...held("g")).filter((id) => id.includes("> -> >="));
    expect(namesOf(...held("g"))).toContain(second ?? "");
  });

  it("assigns same-line mutants to their local arrows and reports the unentered one through reach", () => {
    const tree = join(root, "nested");
    mkdirSync(join(tree, "src"), { recursive: true });
    const file = "src/nested.ts";
    writeFileSync(
      join(tree, file),
      [
        "export function parent(n: number) {",
        "  const left = () => n > 0, right = () => n < 0;",
        "  const missed = () => {",
        "    return n === 0;",
        "  };",
        "  return left() || right();",
        "}",
        "function independent() {",
        "  return [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15];",
        "}",
      ].join("\n"),
    );
    const entered = join(root, "nested.json");
    const by = ["test/nested.test.ts"];
    writeFileSync(
      entered,
      JSON.stringify({
        entered: { [file]: { parent: by, "parent.left": by, "parent.right": by, independent: by } },
      }),
    );
    const reached = runReach(tree, file, "--entered", entered, "--json");
    expect(capturedJsonParse(reached.stdout.toString())).toMatchObject({
      totals: { functions: 5, entered: 4, unentered: 1 },
      unentered: [{ file, line: 3, name: "parent.missed" }],
    });
    const sites = mutantsOf(tree, file).filter(({ line }) => line === 2);
    const grouped = clustersOf(tree, sites);
    expect(grouped.map(({ fn, count, route }) => [fn, count, route])).toEqual([
      ["parent.left", 2, "review E2E path"],
      ["parent.right", 2, "review E2E path"],
    ]);
    expect(clustersOf(tree, sites.toReversed())).toEqual(grouped);
  });

  it("tries first, under --stop-at-kill, the suite that has killed on the file, leaving one that never has unread", () => {
    const tree = join(root, "order-tree");
    mkdirSync(tree);
    writeFileSync(join(tree, "a.ts"), "export const above = (x: number) => x > 1 && x < 9;\n");
    writeFileSync(
      join(tree, "blind.test.ts"),
      'import { expect, it } from "bun:test";\nit("passes", () => expect(1).toBe(1));\n',
    );
    writeFileSync(
      join(tree, "pins.test.ts"),
      'import { expect, it } from "bun:test";\nimport { above } from "./a.ts";\nit("pins", () => expect([1, 2, 8, 9].map(above)).toEqual([false, true, true, false]));\n',
    );
    const suites = join(root, "order-suites.json");
    writeFileSync(suites, JSON.stringify({ blind: ["blind.test.ts"], pins: ["pins.test.ts"] }));
    const out = join(root, "order.jsonl");
    const run = runScript(
      "run",
      tree,
      "a.ts",
      "--out",
      out,
      "--suites",
      suites,
      "--jobs",
      "1",
      "--stop-at-kill",
    );
    expect(run.exitCode).toBe(0);
    const rows = rowsOf(out);
    expect(rows.length).toBeGreaterThan(2);
    expect(rows.map(({ killed }) => killed.pins)).toStrictEqual(rows.map(() => true));
    expect(rows.slice(1).map(({ killed }) => killed.blind)).toStrictEqual(rows.slice(1).map(() => null));
  }, 60_000);

  it("batches tail suites under --stop-at-kill, attributes the batched killer, and strips ambient fleet env locally", () => {
    const tree = join(root, "batch-tree");
    mkdirSync(tree);
    writeFileSync(join(tree, "m.ts"), "export const pick = (x: number) => (x > 1 ? 10 : 20);\n");
    const suiteFile = (name: string, body: string) => {
      writeFileSync(
        join(tree, `${name}.test.ts`),
        `import { expect, it } from "bun:test";\nimport { pick } from "./m.ts";\nit("${name}", () => { ${body} });\n`,
      );
      return [`${name}.test.ts`];
    };
    const suites = join(root, "batch-suites.json");
    writeFileSync(
      suites,
      JSON.stringify({
        p1: suiteFile(
          "p1",
          'console.log("(fail) stdout decoy"); const { EVAL_RUNNER, CLAUDE_CODE_OAUTH_TOKEN3, CODEX_AUTH_TOKEN_JSON, DEEPINFRA_KEY, CODEX_HOME, TMPDIR } = Bun.env; expect(EVAL_RUNNER ?? CLAUDE_CODE_OAUTH_TOKEN3 ?? CODEX_AUTH_TOKEN_JSON ?? DEEPINFRA_KEY).toBeUndefined(); expect(CODEX_HOME).toBe(TMPDIR); expect(Bun.spawnSync(["agy"]).exitCode).toBe(1); expect(pick(3)).toBe(10);',
        ),
        p2: suiteFile("p2", "expect(pick(4)).toBe(10);"),
        t1: suiteFile("t1", 'console.log("error: stdout decoy"); expect(pick(5)).toBe(10);'),
        t2: suiteFile("t2", "expect(pick(1)).toBe(20);"),
        t3: suiteFile("t3", "expect(pick(6)).toBe(10);"),
      }),
    );
    const out = join(root, "batch-out.jsonl");
    const scratch = mkdtempSync(join(root, "test-scratch-"));
    const run = Bun.spawnSync(
      [
        capturedExecPath,
        SCRIPT,
        "run",
        tree,
        "./m.ts",
        "--out",
        out,
        "--suites",
        suites,
        "--local",
        "2",
        "--stop-at-kill",
      ],
      {
        env: {
          ...Bun.env,
          ANA_CHECK_HOST: "here",
          ANA_TEST_TMPDIR: scratch,
          EVAL_RUNNER: "invalid-ambient",
          CLAUDE_CODE_OAUTH_TOKEN3: "ambient",
          CODEX_AUTH_TOKEN_JSON: "ambient",
          DEEPINFRA_KEY: "ambient",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(run.exitCode).toBe(0);
    expect(existsSync(`${out}.clone-1`)).toBe(runtimeProcess.platform !== "linux");
    if (runtimeProcess.platform === "linux") expect(readdirSync(join(scratch, "ana-test-suite"))).toEqual([]);
    const byLabel = Object.fromEntries(rowsOf(out).map(({ label, killed }) => [label, killed]));
    expect(byLabel["> -> >="]?.t2).toBe(true);
    expect(byLabel["1 -> 2"]).toStrictEqual({ p1: false, p2: false, t1: false, t2: false, t3: false });
    expect(byLabel["20 -> 40"]?.t2).toBe(true);
    expect(runScript("run", tree, "m.ts", "--out", out, "--suites", suites, "--local", "0").exitCode).toBe(2);
    expect(runScript("run", tree, "m.ts", "--out", out, "--suites", suites, "--timeout", "0").exitCode).toBe(
      2,
    );
    expect(runScript("run", tree, "m.ts", "--out", out, "--suites", suites, "--jobs", "0").exitCode).toBe(2);
    writeFileSync(suites, "{}");
    writeFileSync(join(tree, "types.ts"), "export type Name = string;\n");
    const untested = ["m.ts", "types.ts"].map((file) =>
      runScript("run", tree, file, "--out", out, "--suites", suites).stderr.toString(),
    );
    expect(untested.map((said) => said.includes("no suites for"))).toEqual([true, false]);
  }, 60_000);

  it("records a mutant that hangs past --timeout as unread, never as a kill, stops it at the second hang, and ends what its test started", () => {
    const tree = join(root, "hang-tree");
    const [starts, marker] = [join(root, "hang-starts"), join(root, "hang-kid")];
    mkdirSync(tree);
    writeFileSync(join(tree, "c.ts"), "export const done = (x: number) => x > 1;\n");
    writeFileSync(
      join(tree, "c.test.ts"),
      `import { appendFileSync } from "node:fs";\nimport { expect, it } from "bun:test";\nimport { done } from "./c.ts";\nit("ends", () => {\n  Bun.spawn([process.execPath, "-e", "await Bun.sleep(300000)", ${JSON.stringify(marker)}], { stdio: ["ignore", "ignore", "ignore"] });\n  appendFileSync(${JSON.stringify(starts)}, "started\\n");\n  while (!done(2)) {}\n  expect(done(2)).toBe(true);\n});\n`,
    );
    const suites = join(root, "hang-suites.json");
    writeFileSync(suites, JSON.stringify({ old: ["c.test.ts"], new: ["c.test.ts"], more: ["c.test.ts"] }));
    const out = join(root, "hang-out.jsonl");
    const run = runScript(
      "run",
      tree,
      "c.ts",
      "--out",
      out,
      "--suites",
      suites,
      "--jobs",
      "2",
      "--timeout",
      "2",
    );
    expect(run.exitCode).toBe(0);
    const rows = rowsOf(out);
    const verdicts = Object.fromEntries(rows.map(({ label, killed }) => [label, killed]));
    expect(verdicts).toStrictEqual({
      "> -> >=": { old: false, new: false, more: false },
      "1 -> 2": { old: null, new: null, more: null },
    });
    expect(runScript("report", out, "--old", "old").stdout.toString().trim()).toBe(
      "file  ON  O-  -N  --  unread\nc.ts  0  0  0  1  1",
    );
    expect(runScript("report", out, "--old", "old", "--survivors").stdout.toString().trim()).toBe(
      rows
        .filter(({ label }) => label === "1 -> 2")
        .map(({ id }) => id)
        .join("\n"),
    );
    const [survived, hung] = [3, 2];
    expect(readFileSync(starts, "utf8").trim().split("\n")).toHaveLength(survived + hung);
    const control = Bun.spawn([capturedExecPath, "-e", "await Bun.sleep(300000)", marker], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    const listed = Bun.spawnSync(["ps", "-axww", "-o", "pid=,args="]).stdout.toString();
    control.kill("SIGKILL");
    const alive = listed.split("\n").filter((line) => line.includes(marker));
    expect(alive.map((line) => Number.parseInt(line, 10))).toStrictEqual([control.pid]);
  }, 60_000);

  it("refuses to run mutants when a suite fails or gives no verdict unmutated", () => {
    const tree = join(root, "bad-tree");
    mkdirSync(tree);
    writeFileSync(join(tree, "b.ts"), "export const ok = (x: number) => x > 0;\n");
    writeFileSync(
      join(tree, "failing.test.ts"),
      'import { expect, it } from "bun:test";\nit("fails unmutated", () => expect(1).toBe(2));\n',
    );
    writeFileSync(join(tree, "broken.test.ts"), 'import { missing } from "./nope.ts";\nvoid missing;\n');
    for (const [kind, testFile, expected] of [
      ["failing", "failing.test.ts", "failed"],
      ["broken", "broken.test.ts", "failed"],
      ["missing", "does-not-exist.test.ts", "no verdict"],
    ] as const) {
      const suites = join(root, `${kind}-suites.json`);
      const out = join(root, `${kind}-out.jsonl`);
      writeFileSync(suites, JSON.stringify({ [kind]: [testFile] }));
      const run = runScript("run", tree, "b.ts", "--out", out, "--suites", suites, "--jobs", "1");
      expect(run.exitCode).not.toBe(0);
      expect(run.stderr.toString()).toContain(`suite "${kind}" did not pass unmutated (${expected})`);
      expect(existsSync(out)).toBe(false);
    }
  }, 60_000);

  it("reads a suite failing unmutated as null beside one that passes, runs a suite starting processes on lines it never runs in-process, reports false/null rows unread, and warns of stale --only IDs", () => {
    const tree = join(root, "skip-tree");
    mkdirSync(tree);
    writeFileSync(
      join(tree, "m.ts"),
      "export const direct = (x: number) => x > 1;\nexport function unused(x: number) {\n  return x < 0;\n}\n",
    );
    writeFileSync(
      join(tree, "spawned.test.ts"),
      'import { expect, it } from "bun:test";\nimport "./m.ts";\nconst child = \'const { unused } = await import("./m.ts"); process.exit(unused(0) ? 1 : 0);\';\nit("child", () => expect(Bun.spawnSync([process.execPath, "-e", child]).exitCode).toBe(0));\n',
    );
    writeFileSync(
      join(tree, "pass.test.ts"),
      'import { expect, it } from "bun:test";\nimport { direct } from "./m.ts";\nit("bounds", () => expect([direct(1), direct(2)]).toEqual([false, true]));\n',
    );
    writeFileSync(
      join(tree, "fail.test.ts"),
      'import { expect, it } from "bun:test";\nit("fails unmutated", () => expect(1).toBe(2));\n',
    );
    const suites = join(root, "skip-suites.json");
    writeFileSync(
      suites,
      JSON.stringify({ pass: ["pass.test.ts"], fail: ["fail.test.ts"], spawned: ["spawned.test.ts"] }),
    );
    const only = join(root, "skip-only.txt");
    const [over, under] = [idOf(tree, "m.ts", "> -> >="), idOf(tree, "m.ts", "< -> <=")];
    writeFileSync(only, `${over}\n${under}\nm.ts:999:moved\n`);
    const out = join(root, "skip-out.jsonl");
    const run = runScript(
      "run",
      tree,
      "m.ts",
      "--out",
      out,
      "--suites",
      suites,
      "--only",
      only,
      "--jobs",
      "1",
    );
    expect(run.exitCode).toBe(0);
    expect(run.stderr.toString()).toContain('suite "fail" did not pass unmutated (failed); here skips it');
    expect(run.stderr.toString()).toContain("stale --only IDs in m.ts: 1/3 matched no current mutant");
    expect(rowsOf(out).map(({ id, killed }) => [id, killed])).toStrictEqual([
      [over, { pass: true, fail: null, spawned: false }],
      [under, { pass: false, fail: null, spawned: true }],
    ]);
    const entered = join(root, "entered.json");
    const by = ["pass.test.ts"];
    const known = join(root, "entered-out.jsonl");
    const runKnown = (commit: string | null) => {
      writeFileSync(entered, JSON.stringify({ commit, entered: { "m.ts": { direct: by, unused: by } } }));
      return runScript(
        "run",
        tree,
        "m.ts",
        `--out=${known}`,
        `--suites=${suites}`,
        `--only=${only}`,
        "--jobs=1",
        `--entered=${entered}`,
      );
    };
    expect(runKnown("0".repeat(40)).exitCode).toBe(2);
    expect(existsSync(known)).toBe(false);
    runKnown(gitMaybe(tree, "rev-parse", "HEAD"));
    expect(rowsOf(known).map(({ killed }) => killed)).toStrictEqual([
      { pass: true, fail: false, spawned: false },
      { pass: false, fail: false, spawned: false },
    ]);
    writeFileSync(only, "m.ts:999:moved\n");
    const none = runScript("run", tree, "m.ts", "--out", out, "--suites", suites, "--only", only);
    expect(none.exitCode).toBe(2);
    expect(none.stderr.toString()).toContain("none of the IDs asked for is a mutant of these files");
    const mixed = join(root, "mixed-out.jsonl");
    writeFileSync(
      mixed,
      `${JSON.stringify({ id: "m.ts:1:x", file: "m.ts", line: 1, label: "x", killed: { a: false, b: null } })}\n`,
    );
    expect(runScript("report", mixed).stdout.toString().trim()).toBe(
      "file  killed  answered  survived  unread\nm.ts  0  0  0  1",
    );
  }, 60_000);

  it("tries every suite once, also one that only reads the file, names a missing one, and leaves completed jobs alone", () => {
    const tree = join(root, "once-tree");
    const runsLog = join(root, "once-runs.txt");
    mkdirSync(tree);
    writeFileSync(
      join(tree, "a.ts"),
      "export const used = (x: number) => x > 1;\nexport function dead(x: number) {\n  return x < 0;\n}\n",
    );
    writeFileSync(join(tree, "done.ts"), "export const kept = (x: number) => x > 0;\n");
    const suitesMap: Record<string, string[]> = {};
    for (const name of ["i1", "i2", "i3", "i4"]) {
      writeFileSync(
        join(tree, `${name}.test.ts`),
        `import { appendFileSync } from "node:fs";\nimport { expect, it } from "bun:test";\nimport { used } from "./a.ts";\nit("${name}", () => { appendFileSync(${JSON.stringify(runsLog)}, "${name}\\n"); expect(used(2)).toBe(true); });\n`,
      );
      suitesMap[name] = [`${name}.test.ts`];
    }
    writeFileSync(
      join(tree, "lit.test.ts"),
      'import { readFileSync } from "node:fs";\nimport { expect, it } from "bun:test";\nit("lit", () => expect(readFileSync("./a.ts", "utf8")).toContain("x < 0"));\n',
    );
    suitesMap.lit = ["lit.test.ts"];
    suitesMap.missing = ["missing.test.ts"];
    const suites = join(root, "once-suites.json");
    writeFileSync(suites, JSON.stringify(suitesMap));
    const only = join(root, "once-only.txt");
    const below = idOf(tree, "a.ts", "< -> <=");
    writeFileSync(only, `${below}\n`);
    const out = join(root, "once-out.jsonl");
    const run = runScript(
      "run",
      tree,
      "a.ts",
      "--out",
      out,
      "--suites",
      suites,
      "--only",
      only,
      "--jobs",
      "1",
    );
    expect(run.exitCode).toBe(0);
    expect(run.stderr.toString()).toContain(
      'suite "missing" did not pass unmutated (no verdict); here skips it',
    );
    expect(rowsOf(out).map(({ killed }) => killed)).toStrictEqual([
      { i1: false, i2: false, i3: false, i4: false, lit: true, missing: null },
    ]);
    expect(readFileSync(runsLog, "utf8").trim().split("\n").toSorted()).toStrictEqual([
      "i1",
      "i2",
      "i3",
      "i4",
    ]);

    writeFileSync(
      join(tree, "broken.test.ts"),
      'import { expect, it } from "bun:test";\nit("broken", () => expect(1).toBe(2));\n',
    );
    const doneOut = join(root, "active-done.jsonl");
    writeFileSync(
      doneOut,
      `${JSON.stringify({ id: idOf(tree, "done.ts", "> -> >="), file: "done.ts", line: 1, label: "> -> >=", killed: { broken: true } })}\n${JSON.stringify({ id: idOf(tree, "done.ts", "0 -> 1"), file: "done.ts", line: 1, label: "0 -> 1", killed: { broken: true } })}\n`,
    );
    const liveOut = join(root, "active-live.jsonl");
    const activeRun = Bun.spawnSync(
      [
        capturedExecPath,
        "-e",
        `import { runMutants } from ${JSON.stringify(SCRIPT)};
         const res = await runMutants(
           ${JSON.stringify(tree)},
           [
             { file: "done.ts", out: ${JSON.stringify(doneOut)}, suites: { broken: ["broken.test.ts"] } },
             { file: "a.ts", out: ${JSON.stringify(liveOut)}, suites: { lit: ["lit.test.ts"] }, ids: new Set([${JSON.stringify(below)}]) },
           ],
           { fleet: false, jobs: 1, local: 1, stopAtKill: true, seconds: 30, deadline: Number.POSITIVE_INFINITY, clones: ${JSON.stringify(join(root, "active-clones"))} },
         );
         console.log(JSON.stringify(res));`,
      ],
      localPipe(),
    );
    expect(activeRun.exitCode).toBe(0);
    expect(capturedJsonParse(activeRun.stdout.toString().trim())).toStrictEqual({
      read: 1,
      held: 2,
      unrun: 0,
    });
    expect(rowsOf(liveOut)[0]?.killed).toStrictEqual({ lit: true });
  }, 60_000);

  it("runs a spawning suite unmutated only once a mutant fails in it, and trusts no suite that fails by itself", () => {
    const tree = join(root, "lazy-tree");
    const ran = join(root, "lazy-ran.txt");
    mkdirSync(tree);
    writeFileSync(join(tree, "a.ts"), "export const over = (x: number) => x > 1;\n");
    writeFileSync(
      join(tree, "child.ts"),
      'import { over } from "./a.ts";\nconsole.log([over(0), over(1), over(2)].join());\n',
    );
    const spawning = (name: string, wants: string) =>
      writeFileSync(
        join(tree, `${name}.test.ts`),
        `import { appendFileSync, readFileSync } from "node:fs";\nimport { expect, it } from "bun:test";\nit("${name}", () => { const clean = readFileSync("./a.ts", "utf8").includes("x > 1"); appendFileSync(${JSON.stringify(ran)}, "${name} " + (clean ? "clean" : "mutated") + "\\n"); const said = Bun.spawnSync([process.execPath, "./child.ts"]).stdout.toString().trim(); expect(said).toMatch(${wants}); });\n`,
      );
    for (const name of ["first", "second"]) {
      writeFileSync(
        join(tree, `${name}.test.ts`),
        'import { expect, it } from "bun:test";\nimport { over } from "./a.ts";\nit("loads", () => expect(over(9)).toBe(true));\n',
      );
    }
    spawning("blind", "/true$/u");
    spawning("broken", "/never/u");
    spawning("sharp", "/^false,false,true$/u");
    writeFileSync(join(tree, ".gitignore"), "left\n");
    writeFileSync(
      join(tree, "sharp.test.ts"),
      `import { mkdirSync } from "node:fs";\nmkdirSync("left");\n${readFileSync(join(tree, "sharp.test.ts"), "utf8")}`,
    );
    gitText(tree, "init", "-q");
    gitText(tree, "add", ".");
    gitText(tree, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-q", "-m", "init");
    const suites = Object.fromEntries(
      ["first", "second", "blind", "broken", "sharp"].map((n) => [n, [`${n}.test.ts`]]),
    );
    const ids = mutantsOf(tree, "a.ts").flatMap(({ id, label }) => (label === "> -> >=" ? [id] : []));
    const payload = { commit: gitText(tree, "rev-parse", "HEAD"), jobs: [{ file: "a.ts", suites, ids }] };
    const cache = join(root, "lazy-health.json");
    const flags = ["--batch-stdin", "--stream", "--stop-at-kill", "--local", "1", "--health-cache", cache];
    const batch = () => {
      const run = Bun.spawnSync(
        [capturedExecPath, SCRIPT, "run", tree, ...flags, "--clones", join(root, "lazy-clones")],
        { ...localPipe(), stdin: new TextEncoder().encode(JSON.stringify(payload)) },
      );
      expect(run.exitCode).toBe(0);
      const line = run.stdout
        .toString()
        .split("\n")
        .find((each) => each.startsWith("@RESULT "));
      return capturedJsonParse(String(line).slice("@RESULT ".length));
    };
    const verdict = { killed: { first: false, second: false, blind: false, broken: null, sharp: true } };
    expect(batch()).toMatchObject(verdict);
    const runs = readFileSync(ran, "utf8").trim().split("\n");
    const count = (line: string) => runs.filter((one) => one === line).length;
    expect(["blind clean", "broken clean", "sharp clean"].map(count)).toEqual([0, 1, 1]);
    const kept = readFileSync(cache, "utf8");
    expect(["blind", "broken", "sharp"].map((name) => kept.includes(`${name}.test.ts`))).toEqual([
      false,
      true,
      true,
    ]);
    expect(batch()).toMatchObject({ killed: { broken: null, sharp: true } });
  }, 60_000);

  it("leaves a constant's own value and the limits of an input form alone, snapshots dirty trees cleanly, detects spawner gates, and honours AbortSignal and --until", async () => {
    const tree = join(root, "fnonly-tree");
    mkdirSync(tree);
    writeFileSync(
      join(tree, "m.ts"),
      `${[
        "const CAP = 5;",
        "export const PUBLIC_TAG = [1, { most: 2 * 3 }] as const;",
        "export function above(x: number) { return x > CAP; }",
        "export function unused(x: number) { return x < 0; }",
        "export const form = (Type: { Integer(limits: object): object }) => Type.Integer({ minimum: 1 });",
      ].join("\n")}\n`,
    );
    writeFileSync(
      join(tree, "order.test.ts"),
      'import { expect, it } from "bun:test";\nimport { above } from "./m.ts";\nit("uses above", () => { expect(above(6)).toBe(true); expect(above(5)).toBe(false); });\n',
    );
    writeFileSync(
      join(tree, "tag.test.ts"),
      'import { expect, it } from "bun:test";\nimport { PUBLIC_TAG } from "./m.ts";\nit("reads public tag", () => expect(PUBLIC_TAG[0]).toBe(1));\n',
    );
    const suites = join(root, "fnonly-suites.json");
    writeFileSync(suites, JSON.stringify({ order: ["order.test.ts"], tag: ["tag.test.ts"] }));
    const out = join(root, "fnonly.jsonl");
    expect(runScript("run", tree, "m.ts", "--out", out, "--suites", suites, "--jobs", "1").exitCode).toBe(0);
    const byLine = new Map(rowsOf(out).map((r) => [r.line, r.killed]));
    expect(new Set(byLine.keys())).toEqual(new Set([3, 4]));
    expect(byLine.get(3)).toStrictEqual({ order: true, tag: false });
    expect(byLine.get(4)).toStrictEqual({ order: false, tag: false });

    const cloneSrc = join(root, "clone-src");
    mkdirSync(join(cloneSrc, "packages/ui/node_modules/pkg"), { recursive: true });
    mkdirSync(join(cloneSrc, "docs/progress"), { recursive: true });
    mkdirSync(join(cloneSrc, "sub"), { recursive: true });
    writeFileSync(
      join(cloneSrc, ".gitignore"),
      "packages/ui/node_modules/\n/docs/progress/\n!.env\n!.env.local\n",
    );
    writeFileSync(join(cloneSrc, "packages/ui/keep.ts"), "export const kept = (x: number) => x > 1;\n");
    writeFileSync(
      join(cloneSrc, "packages/ui/keep.test.ts"),
      'import { expect, it } from "bun:test";\nimport { kept } from "./keep.ts";\nit("checks", () => expect([kept(1), kept(2)]).toEqual([false, true]));\n',
    );
    writeFileSync(join(cloneSrc, "packages/ui/node_modules/pkg/index.js"), "module.exports = 1;\n");
    writeFileSync(join(cloneSrc, "docs/progress/draft.md"), "ignored\n");
    writeFileSync(join(cloneSrc, ".env"), "SECRET=1\n");
    writeFileSync(join(cloneSrc, ".env.local"), "SECRET=2\n");
    writeFileSync(join(cloneSrc, "sub/.env"), "SECRET=3\n");
    gitText(cloneSrc, "init", "-q");
    const initSnap = snapshotTree(cloneSrc, "init snapshot");
    const initFiles = gitText(cloneSrc, "ls-tree", "-r", "--name-only", initSnap).split("\n");
    expect(initFiles).toContain("packages/ui/keep.ts");
    expect(initFiles).not.toContain(".env");
    expect(initFiles).not.toContain(".env.local");
    expect(initFiles).not.toContain("sub/.env");
    gitText(cloneSrc, "add", ".gitignore", "packages/ui/keep.ts", "packages/ui/keep.test.ts");
    const commitGit = (msg: string) =>
      gitText(
        cloneSrc,
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--no-verify",
        "-q",
        "-m",
        msg,
      );
    commitGit("base");
    const baseSha = gitText(cloneSrc, "rev-parse", "HEAD");
    writeFileSync(join(cloneSrc, "packages/ui/second.ts"), "export const second = 1;\n");
    gitText(cloneSrc, "add", "packages/ui/second.ts");
    commitGit("second");
    const headSha = gitText(cloneSrc, "rev-parse", "HEAD");
    expect(snapshotTree(cloneSrc, "clean snapshot")).toBe(headSha);
    writeFileSync(join(cloneSrc, "packages/ui/extra.ts"), "export const extra = 2;\n");
    gitText(cloneSrc, "add", ".env", "sub/.env");
    const dirtySnap = snapshotTree(cloneSrc, "dirty snapshot");
    expect(dirtySnap).not.toBe(headSha);
    expect(gitText(cloneSrc, "rev-parse", `${dirtySnap}^`)).toBe(baseSha);
    const dirtyFiles = gitText(cloneSrc, "ls-tree", "-r", "--name-only", dirtySnap).split("\n");
    expect(dirtyFiles).toContain("packages/ui/extra.ts");
    expect(dirtyFiles).not.toContain(".env");
    expect(dirtyFiles).not.toContain("sub/.env");
    expect(gitText(cloneSrc, "ls-files", "sub/.env")).toBe("sub/.env");

    const untilSuites = join(root, "until-suites.json");
    writeFileSync(untilSuites, JSON.stringify({ t: ["packages/ui/keep.test.ts"] }));
    const shared = join(root, "local-shared");
    const untilOut = join(root, "until-out.jsonl");
    const past = new Date(Date.now() - 1000).toISOString();
    const localArgs = [
      "run",
      cloneSrc,
      "packages/ui/keep.ts",
      "--out",
      untilOut,
      "--suites",
      untilSuites,
      "--local",
      "2",
      "--clones",
      shared,
    ];
    const stoppedUntil = runScript(...localArgs, "--until", past);
    expect(stoppedUntil.exitCode).not.toBe(0);
    expect(rowsOf(untilOut)).toEqual([]);
    expect(stoppedUntil.stderr.toString()).toContain(`mutants left unrun at ${past}; run again`);
    for (const clone of [`${shared}.clone-0`, `${shared}.clone-1`]) {
      expect(existsSync(join(clone, "packages/ui/keep.ts"))).toBe(true);
      expect(lstatSync(join(clone, "packages/ui/node_modules")).isSymbolicLink()).toBe(true);
      for (const file of ["docs/progress", ".env", ".env.local", "sub/.env"]) {
        expect(existsSync(join(clone, file))).toBe(false);
      }
    }
    writeFileSync(join(`${shared}.clone-0`, "packages/ui/keep.test.ts"), 'throw new Error("stale");\n');
    const again = runScript(...localArgs);
    expect(again.exitCode).toBe(0);
    expect(rowsOf(untilOut).map(({ killed }) => killed.t)).toEqual([true, true]);

    const spawnerTree = join(root, "spawner-route-tree");
    mkdirSync(join(spawnerTree, "src"), { recursive: true });
    mkdirSync(join(spawnerTree, "test"), { recursive: true });
    writeFileSync(join(spawnerTree, "src", "child.ts"), "export const ok = (x: number) => x > 0;\n");
    writeFileSync(
      join(spawnerTree, "src", "host.ts"),
      'export const run = () => Bun.spawn(["bun", "child.ts"]);\n',
    );
    writeFileSync(
      join(spawnerTree, "test", "host.test.ts"),
      'import { expect, it } from "bun:test";\nimport { run } from "../src/host.ts";\nit("runs", () => expect(typeof run).toBe("function"));\n',
    );
    expect(indexSuites(spawnerTree).orderedFor("src/child.ts")).toStrictEqual(["test/host.test.ts"]);
    mkdirSync(join(spawnerTree, ".githooks"));
    writeFileSync(join(spawnerTree, ".githooks", "pre-push"), 'exec bun "$(dirname "$0")/../src/child.ts"\n');
    writeFileSync(
      join(spawnerTree, "test", "hook.test.ts"),
      'import { join } from "node:path";\nconst hook = join(import.meta.dir, "..", ".githooks", "pre-push");\nBun.spawnSync(["sh", hook]);\n',
    );
    expect(indexSuites(spawnerTree).byFile("src/child.ts").spawned).toStrictEqual(["test/hook.test.ts"]);
    expect(indexSuites(spawnerTree).orderedFor("src/child.ts").toSorted()).toStrictEqual([
      "test/hook.test.ts",
      "test/host.test.ts",
    ]);
    expect([...productionSpawners(spawnerTree, ["src/child.ts", "src/host.ts"])]).toStrictEqual([
      ["src/child.ts", ["src/host.ts"]],
    ]);
    writeFileSync(join(spawnerTree, "src", "tool.ts"), 'import { ok } from "./child.ts";\nok(1);\n');
    writeFileSync(
      join(spawnerTree, "test", "tool.test.ts"),
      'import { join } from "node:path";\nconst copied = { "src/tool.ts": "" };\nBun.spawnSync(["bun", ...Object.keys(copied).map((path) => join("copy", path))]);\n',
    );
    expect(
      suiteSelector(spawnerTree, ["src/child.ts", "src/tool.ts"]).suitesFor("src/child.ts"),
    ).toHaveProperty("tool");

    const aborted = new AbortController();
    aborted.abort();
    const early = await runCaptured([capturedExecPath, "-e", "process.exit(0)"], { signal: aborted.signal });
    expect(early.exitCode).toBeNull();
    const mid = new AbortController();
    setTimeout(() => mid.abort(), 100);
    const stoppedProc = await runCaptured([capturedExecPath, "-e", "await Bun.sleep(10_000)"], {
      signal: mid.signal,
    });
    expect(stoppedProc.exitCode).toBeNull();
    expect(gitTextInEnv(cloneSrc, { ...Bun.env }, "rev-parse", "--is-inside-work-tree")).toBe("true");

    const errTree = join(root, "false-kill-tree");
    mkdirSync(errTree);
    writeFileSync(join(errTree, "x.ts"), "export const flag = (n: number) => n > 1;\n");
    writeFileSync(
      join(errTree, "crash.test.ts"),
      'import { expect, it } from "bun:test";\nimport { flag } from "./x.ts";\nit("passes then crashes on mutant", () => { expect(true).toBe(true); if (!flag(2)) process.exit(2); });\n',
    );
    writeFileSync(
      join(errTree, "exitcode.test.ts"),
      'import { expect, it } from "bun:test";\nimport { flag } from "./x.ts";\nit("prints pass then exits non-zero", () => { expect(true).toBe(true); if (!flag(2)) process.exitCode = 1; });\n',
    );
    writeFileSync(
      join(errTree, "reads.test.ts"),
      'import { readFileSync } from "node:fs";\nimport { expect, it } from "bun:test";\nit("static import unexecuted at baseline", async () => { if (Number("0") > 1) await import("./x.ts"); expect(readFileSync("./x.ts", "utf8")).toContain("n > 1"); });\n',
    );
    const errSuites = join(root, "err-suites.json");
    writeFileSync(
      errSuites,
      JSON.stringify({ crash: ["crash.test.ts"], exitcode: ["exitcode.test.ts"], reads: ["reads.test.ts"] }),
    );
    const errOut = join(root, "err-out.jsonl");
    expect(
      runScript("run", errTree, "x.ts", "--out", errOut, "--suites", errSuites, "--local", "1").exitCode,
    ).toBe(0);
    const byMutant = Object.fromEntries(rowsOf(errOut).map(({ label, killed }) => [label, killed]));
    expect(byMutant["1 -> 2"]).toStrictEqual({ crash: null, exitcode: null, reads: true });
    const unreadOut = join(root, "retry-unread.jsonl");
    writeFileSync(
      unreadOut,
      `${JSON.stringify({ id: idOf(errTree, "x.ts", "1 -> 2"), file: "x.ts", line: 1, label: "1 -> 2", killed: { reads: null } })}\n`,
    );
    const retrySuites = join(root, "retry-suites.json");
    writeFileSync(retrySuites, JSON.stringify({ reads: ["reads.test.ts"] }));
    const retryRun = runScript(
      "run",
      errTree,
      "x.ts",
      "--out",
      unreadOut,
      "--suites",
      retrySuites,
      "--only",
      (() => {
        const p = join(root, "retry-only.txt");
        writeFileSync(p, `${idOf(errTree, "x.ts", "1 -> 2")}\n`);
        return p;
      })(),
      "--local",
      "1",
    );
    expect(retryRun.exitCode).toBe(0);
    expect(runScript("report", unreadOut).stdout.toString().trim()).toBe(
      "file  killed  answered  survived  unread\nx.ts  1  0  0  0",
    );
  }, 60_000);

  it("refuses unowned clones, symlink escapes, missing report files, and contradictory Bun summaries", () => {
    const missing = runScript("report", join(root, "does-not-exist.jsonl"));
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr.toString()).toContain("does not exist");

    const safeTree = join(root, "safety-tree");
    mkdirSync(safeTree);
    writeFileSync(join(safeTree, "m.ts"), "export function above(x: number) { return x > 1; }\n");
    writeFileSync(
      join(safeTree, "m.test.ts"),
      'import { expect, it } from "bun:test";\nimport { above } from "./m.ts";\nit("above", () => expect([above(1), above(2)]).toEqual([false, true]));\n',
    );
    const safeSuites = join(root, "safety-suites.json");
    writeFileSync(safeSuites, JSON.stringify({ m: ["m.test.ts"] }));
    const unownedPrefix = join(root, "unowned");
    const unownedDir = `${unownedPrefix}.clone-0`;
    mkdirSync(unownedDir, { recursive: true });
    writeFileSync(join(unownedDir, "keep.txt"), "precious");
    const unownedRun = runScript(
      "run",
      safeTree,
      "m.ts",
      "--out",
      join(root, "unowned.jsonl"),
      "--suites",
      safeSuites,
      "--clones",
      unownedPrefix,
      "--local",
      "1",
    );
    expect(unownedRun.exitCode).not.toBe(0);
    expect(unownedRun.stderr.toString()).toContain("non-clone");
    expect(readFileSync(join(unownedDir, "keep.txt"), "utf8")).toBe("precious");

    const outsideTarget = join(root, "outside-secret.ts");
    writeFileSync(outsideTarget, "export const secret = (x: number) => x > 1;\n");
    const linkTree = join(root, "symlink-tree");
    mkdirSync(linkTree);
    symlinkSync(outsideTarget, join(linkTree, "linked.ts"));
    writeFileSync(
      join(linkTree, "linked.test.ts"),
      'import { expect, it } from "bun:test";\nimport { secret } from "./linked.ts";\nit("secret", () => expect(secret(2)).toBe(true));\n',
    );
    const linkSuites = join(root, "link-suites.json");
    writeFileSync(linkSuites, JSON.stringify({ s: ["linked.test.ts"] }));
    const linkRun = runScript(
      "run",
      linkTree,
      "linked.ts",
      "--out",
      join(root, "link.jsonl"),
      "--suites",
      linkSuites,
      "--local",
      "1",
    );
    expect(linkRun.exitCode).not.toBe(0);
    expect(linkRun.stderr.toString()).toMatch(/escapes (?:worktree|clone)/u);
    expect(readFileSync(outsideTarget, "utf8")).toBe("export const secret = (x: number) => x > 1;\n");

    const verdictTree = join(root, "verdict-tree");
    mkdirSync(verdictTree);
    writeFileSync(join(verdictTree, "v.ts"), "export const flag = (x: number) => x > 1;\n");
    writeFileSync(
      join(verdictTree, "noisy-pass.test.ts"),
      'import { expect, it } from "bun:test";\nimport { flag } from "./v.ts";\nit("logs fake fail then passes", () => { console.error("\\n 1 fail\\n"); expect(flag(2)).toBe(true); });\n',
    );
    writeFileSync(
      join(verdictTree, "contradict.test.ts"),
      'import { expect, it } from "bun:test";\nimport { flag } from "./v.ts";\nit("exits non-zero despite 0 fail", () => { if (!flag(2)) { console.error("\\n 1 fail\\n 1 pass\\n 0 fail\\nRan 1 test across 1 file. [1.00ms]"); process.exit(1); } expect(true).toBe(true); });\n',
    );
    writeFileSync(
      join(verdictTree, "error-only.test.ts"),
      'import { expect, it } from "bun:test";\nimport { flag } from "./v.ts";\nit("errors only with 0 tests ran", () => { if (!flag(2)) { console.error("\\n 0 pass\\n 0 fail\\n 1 error\\nRan 0 tests across 1 file. [1.00ms]"); process.exit(1); } expect(true).toBe(true); });\n',
    );
    const verdictSuites = join(root, "verdict-suites.json");
    writeFileSync(
      verdictSuites,
      JSON.stringify({
        noisy: ["noisy-pass.test.ts"],
        contra: ["contradict.test.ts"],
        errOnly: ["error-only.test.ts"],
      }),
    );
    const verdictOut = join(root, "verdict.jsonl");
    const verdictRun = runScript(
      "run",
      verdictTree,
      "v.ts",
      "--out",
      verdictOut,
      "--suites",
      verdictSuites,
      "--local",
      "1",
    );
    expect(verdictRun.exitCode).toBe(0);
    const verdictRows = rowsOf(verdictOut);
    expect(verdictRows.some((r) => r.killed.noisy === false)).toBe(true);
    expect(verdictRows.some((r) => r.killed.contra === null)).toBe(true);
    expect(verdictRows.some((r) => r.killed.errOnly === null)).toBe(true);

    expect([
      parseBunVerdict(0, " 1 pass\n 0 fail\nRan 1 test across 1 file. [1ms]"),
      parseBunVerdict(0, " 2 pass\n 0 fail\nRan 1 test across 1 file. [1ms]"),
      parseBunVerdict(0, " 1 pass\n 0 fail\nRan 1 test across 0 files. [1ms]"),
      parseBunVerdict(1, " 0 pass\n 0 fail\n 1 error\nRan 0 tests across 1 file. [1ms]"),
      parseBunVerdict(1, " 0 pass\n 1 fail\nRan 0 tests across 1 file. [1ms]"),
      parseBunVerdict(1, " 1 pass\n 0 fail\n 1 error\nRan 1 test across 1 file. [1ms]"),
      parseBunVerdict(1, "Ran 0 tests across 1 file. [1ms]\nBailed out after 1 failure"),
      parseBunVerdict(1, " 0 pass\n 1 fail\nRan 1 test across 1 file. [1ms]"),
      parseBunVerdict(1, "Ran 1 test across 1 file. [1ms]\nBailed out after 1 failure"),
      parseBunVerdict(
        1,
        " 1 pass\n 0 fail\n 1 error\nRan 1 test across 1 file. [1ms]\nBailed out after 1 failure",
      ),
      parseBunVerdict(0, " 1 pass\n 1 skip\n 0 fail\nRan 2 tests across 2 files. [1ms]", 2),
      parseBunVerdict(0, " 2 pass\n 0 fail\nRan 2 tests across 2 files. [1ms]", 2),
      parseBunVerdict(0, " 2 pass\n 0 fail\nRan 3 tests across 2 files. [1ms]", 2),
      parseBunVerdict(0, " 1 pass\n 1 skip\n 1 todo\n 0 fail\nRan 3 tests across 2 files. [1ms]", 2, false),
    ]).toStrictEqual([false, null, null, null, null, null, null, true, true, null, null, false, null, false]);

    const realTarget = join(root, "sym-target");
    mkdirSync(realTarget, { recursive: true });
    writeFileSync(join(realTarget, ".ana-mutate-clone"), "ana-mutate-clone:fresh\n");
    writeFileSync(join(realTarget, "keep.txt"), "intact");
    const symPrefix = join(root, "sym-clone");
    symlinkSync(realTarget, `${symPrefix}.clone-0`);
    const symRun = runScript(
      "run",
      safeTree,
      "m.ts",
      "--out",
      join(root, "sym.jsonl"),
      "--suites",
      safeSuites,
      "--clones",
      symPrefix,
      "--local",
      "1",
    );
    expect(symRun.exitCode).not.toBe(0);
    expect(symRun.stderr.toString()).toContain("symlink clone");
    expect(readFileSync(join(realTarget, "keep.txt"), "utf8")).toBe("intact");

    const parentRepo = join(root, "parent-repo");
    mkdirSync(join(parentRepo, "sub.clone-0"), { recursive: true });
    gitText(parentRepo, "init", "-q");
    writeFileSync(join(parentRepo, "sub.clone-0", ".ana-mutate-clone"), "ana-mutate-clone:fresh\n");
    writeFileSync(join(parentRepo, "sub.clone-0", "keep.txt"), "owned-by-parent");
    const subRun = runScript(
      "run",
      safeTree,
      "m.ts",
      "--out",
      join(root, "sub.jsonl"),
      "--suites",
      safeSuites,
      "--clones",
      join(parentRepo, "sub"),
      "--local",
      "1",
    );
    expect(subRun.exitCode).not.toBe(0);
    expect(subRun.stderr.toString()).toContain("foreign git worktree");
    expect(readFileSync(join(parentRepo, "sub.clone-0", "keep.txt"), "utf8")).toBe("owned-by-parent");

    const linkedForeign = join(root, "linked-foreign");
    mkdirSync(`${linkedForeign}.clone-0`, { recursive: true });
    writeFileSync(join(`${linkedForeign}.clone-0`, ".git"), "gitdir: /nonexistent\n");
    writeFileSync(join(`${linkedForeign}.clone-0`, ".ana-mutate-clone"), "ana-mutate-clone:fresh\n");
    writeFileSync(join(`${linkedForeign}.clone-0`, "keep.txt"), "linked-worktree");
    const linkedRun = runScript(
      "run",
      safeTree,
      "m.ts",
      "--out",
      join(root, "linked-foreign.jsonl"),
      "--suites",
      safeSuites,
      "--clones",
      linkedForeign,
      "--local",
      "1",
    );
    expect(linkedRun.exitCode).not.toBe(0);
    expect(linkedRun.stderr.toString()).toContain("linked or non-directory .git");
    expect(readFileSync(join(`${linkedForeign}.clone-0`, "keep.txt"), "utf8")).toBe("linked-worktree");

    const heldPrefix = join(root, "held-clones");
    const lockPath = `${heldPrefix}.ana-mutate.lock`;
    expect(hold(lockPath, "other-sweep")).toBe(true);
    try {
      const heldRun = runScript(
        "run",
        safeTree,
        "m.ts",
        "--out",
        join(root, "held.jsonl"),
        "--suites",
        safeSuites,
        "--clones",
        heldPrefix,
        "--local",
        "1",
      );
      expect(heldRun.exitCode).not.toBe(0);
      expect(heldRun.stderr.toString()).toContain("held by another mutation run");
    } finally {
      release(lockPath);
    }
  });

  it("streams batch-stdin results, isolates per-job baseline failures, reuses commit clones and what it knows of healthy suites, schedules OS-affine fleet batches, and fails over unreachable hosts", async () => {
    const batchTree = join(root, "fleet-batch-tree");
    mkdirSync(batchTree, { recursive: true });
    const baseRuns = join(root, "fleet-baseline-runs.txt");
    writeFileSync(join(batchTree, "good.ts"), "export const ok = (x: number) => x > 1;\n");
    writeFileSync(join(batchTree, "bad.ts"), "export const nope = (x: number) => x > 0;\n");
    writeFileSync(
      join(batchTree, "good.test.ts"),
      `import { appendFileSync } from "node:fs";\nimport { expect, it } from "bun:test";\nimport { ok } from "./good.ts";\nit("ok", () => { appendFileSync(${JSON.stringify(baseRuns)}, "hit\\n"); expect([ok(1), ok(2)]).toEqual([false, true]); });\n`,
    );
    writeFileSync(
      join(batchTree, "bad.test.ts"),
      'import { expect, it } from "bun:test";\nit("fails", () => expect(1).toBe(2));\n',
    );
    for (const name of ["a", "b", "c"])
      writeFileSync(
        join(batchTree, `${name}.test.ts`),
        'import { expect, it } from "bun:test";\nimport { ok } from "./good.ts";\nit("reads", () => expect(ok(9)).toBe(true));\n',
      );
    gitText(batchTree, "init", "-q");
    gitText(batchTree, "config", "user.email", "test@example.com");
    gitText(batchTree, "config", "user.name", "Test");
    gitText(batchTree, "add", ".");
    gitText(batchTree, "commit", "-q", "-m", "init");
    const commit = gitText(batchTree, "rev-parse", "HEAD");
    expect(commit).toMatch(/^[0-9a-f]{40}$/u);

    const cacheFile = join(root, "fleet-health.json");
    const clonesPrefix = join(root, "fleet-clones");
    const runBatch = (
      jobs: readonly { file: string; suites: Record<string, string[]>; ids?: string[] }[],
      yields: readonly (readonly [string, { runs: number; kills: number }])[] = [],
    ) =>
      Bun.spawnSync(
        [
          capturedExecPath,
          SCRIPT,
          "run",
          batchTree,
          "--batch-stdin",
          "--stream",
          "--stop-at-kill",
          "--local",
          "1",
          "--clones",
          clonesPrefix,
          "--health-cache",
          cacheFile,
        ],
        { ...localPipe(), stdin: new TextEncoder().encode(JSON.stringify({ commit, jobs, yields })) },
      );
    const [over, one] = [idOf(batchTree, "good.ts", "> -> >="), idOf(batchTree, "good.ts", "1 -> 2")];
    const first = runBatch([
      { file: "bad.ts", suites: { bad: ["bad.test.ts"] } },
      { file: "good.ts", suites: { good: ["good.test.ts"] }, ids: [over] },
    ]);
    expect(first.exitCode).toBe(0);
    const firstLines = first.stdout.toString().trim().split("\n");
    expect(firstLines.some((l) => l.startsWith("@BASELINE_FAIL bad.ts\t"))).toBe(true);
    expect(firstLines.some((l) => l.startsWith("@RESULT ") && l.includes(JSON.stringify(over)))).toBe(true);
    expect(firstLines.at(-1)).toMatch(/^@DONE 1 /u);
    expect(readFileSync(join(`${clonesPrefix}.clone-0`, ".ana-mutate-clone"), "utf8").trim()).toBe(
      `ana-mutate-clone:${commit}`,
    );
    const hitsAfterFirst = readFileSync(baseRuns, "utf8").trim().split("\n").length;

    writeFileSync(join(`${clonesPrefix}.clone-0`, "good.test.ts"), 'throw new Error("dirty");\n');
    gitText(`${clonesPrefix}.clone-0`, "add", "good.test.ts");
    const second = runBatch([{ file: "good.ts", suites: { good: ["good.test.ts"] }, ids: [one] }]);
    expect(second.exitCode).toBe(0);
    expect(second.stdout.toString()).toContain(JSON.stringify(one));
    const hitsAfterSecond = readFileSync(baseRuns, "utf8").trim().split("\n").length;
    expect(hitsAfterSecond - hitsAfterFirst).toBe(1);
    const cold = { a: ["a.test.ts"], b: ["b.test.ts"], c: ["c.test.ts"], proven: ["good.test.ts"] };
    const taught = runBatch(
      [{ file: "good.ts", suites: cold, ids: [one] }],
      [["good.ts\0proven", { runs: 1, kills: 1 }]],
    );
    expect(taught.stdout.toString()).toContain('"killed":{"a":null,"b":null,"c":null,"proven":true}');

    const jobOf = (file: string, suites: Record<string, string[]> = {}) => ({ file, out: "", suites });
    const q = [
      {
        mutant: { id: "lin-1", file: "src/sandbox/linux-bwrap.ts", line: 1, label: "a" },
        job: jobOf("src/sandbox/linux-bwrap.ts"),
      },
      {
        mutant: { id: "mac-1", file: "src/sandbox/isolation.ts", line: 1, label: "a" },
        job: jobOf("src/sandbox/isolation.ts"),
      },
      {
        mutant: { id: "gen-1", file: "src/kernel/size.ts", line: 1, label: "a" },
        job: jobOf("src/kernel/size.ts"),
      },
    ];
    const hostBatch = takeFleetBatch(
      q,
      { name: "here", workers: 2 },
      4,
      new Set(["here\0src/sandbox/linux-bwrap.ts", "here\0src/sandbox/isolation.ts"]),
    );
    expect(hostBatch.map((x) => x.mutant.id)).toEqual(["gen-1"]);
    const boxBatch = takeFleetBatch(q, { name: "box", workers: 2 }, 4, new Set());
    expect(boxBatch.map((x) => x.mutant.id)).toEqual(["lin-1", "mac-1"]);
    const taken = [8, 80, 8000].map((waiting) => {
      const same = Array.from({ length: waiting }, () => ({
        mutant: { id: "gen-1", file: "src/kernel/size.ts", line: 1, label: "a" },
        job: jobOf("src/kernel/size.ts"),
      }));
      return takeFleetBatch(same, { name: "host", workers: 2 }, 8, new Set()).length;
    });
    expect(taken).toEqual([2, 10, 48]);

    const byFile = new Map([
      [
        "a.ts",
        {
          job: jobOf("a.ts", { one: ["one.test.ts"], two: ["two.test.ts"] }),
          mutants: new Map([["a.ts:1:x", { line: 1, label: "x" }]]),
        },
      ],
    ]);
    const completed = new Set<string>();
    const baselineFailed = new Set<string>();
    const resultFiles = new Set<string>();
    const recorded: string[] = [];
    const streamState: {
      readonly completed: Set<string>;
      readonly baselineFailed: Set<string>;
      readonly resultFiles: Set<string>;
      readonly stopAtKill: boolean;
      readonly recordResult: (job: ReturnType<typeof jobOf>, r: { readonly id: string }) => void;
      doneCounts?: { readonly tested: number; readonly unrun: number } | undefined;
      protocolError?: boolean | undefined;
    } = {
      completed,
      baselineFailed,
      resultFiles,
      stopAtKill: true,
      recordResult: (_j, r) => {
        recorded.push(r.id);
      },
    };
    const resetProto = () => {
      streamState.protocolError = undefined;
    };
    const protoErr = () => streamState.protocolError;
    expect(handleStreamLine("@DONE bogus", byFile, streamState)).toBe(false);
    expect(protoErr()).toBe(true);
    for (const bad of [
      { id: "a.ts:999:unrequested", file: "a.ts", line: 1, label: "x", killed: { one: true } },
      { id: "a.ts:1:x", file: "a.ts", line: 1, label: "x", killed: { one: "bad" } },
      { id: "a.ts:1:x", file: "a.ts", line: 1, label: "x", killed: { one: false } },
      { id: "a.ts:1:x", file: "a.ts", line: 1, label: "x", killed: { unrequested: true } },
      { id: "a.ts:1:x", file: "a.ts", line: 2, label: "x", killed: { one: true } },
    ]) {
      resetProto();
      handleStreamLine(`@RESULT ${JSON.stringify(bad)}`, byFile, streamState);
      expect(protoErr()).toBe(true);
    }
    resetProto();
    handleStreamLine("@BASELINE_FAIL unknown.ts\tbad", byFile, streamState);
    expect([protoErr(), [...baselineFailed]]).toStrictEqual([true, []]);
    expect([recorded, [...completed]]).toStrictEqual([[], []]);
    expect(() =>
      handleStreamLine(
        `@RESULT ${JSON.stringify({ id: "a.ts:1:x", file: "a.ts", line: 1, label: "x", killed: { one: true } })}`,
        byFile,
        {
          completed,
          baselineFailed,
          resultFiles,
          stopAtKill: true,
          recordResult: () => {
            throw new Error("disk full");
          },
        },
      ),
    ).toThrow("disk full");
    expect([...completed]).toStrictEqual([]);
    resetProto();
    handleStreamLine(
      `@RESULT ${JSON.stringify({ id: "a.ts:1:x", file: "a.ts", line: 1, label: "x", killed: { one: true } })}`,
      byFile,
      streamState,
    );
    expect([protoErr(), recorded, [...completed]]).toStrictEqual([undefined, ["a.ts:1:x"], ["a.ts:1:x"]]);
    handleStreamLine("@BASELINE_FAIL a.ts\tcontradiction", byFile, streamState);
    expect([protoErr(), [...baselineFailed]]).toStrictEqual([true, []]);
    resetProto();
    const failFirst: {
      readonly completed: Set<string>;
      readonly baselineFailed: Set<string>;
      readonly resultFiles: Set<string>;
      readonly stopAtKill: boolean;
      readonly recordResult: () => void;
      protocolError?: boolean | undefined;
    } = {
      completed: new Set<string>(),
      baselineFailed: new Set<string>(),
      resultFiles: new Set<string>(),
      stopAtKill: true,
      recordResult: () => undefined,
    };
    handleStreamLine("@BASELINE_FAIL a.ts\tfailed", byFile, failFirst);
    handleStreamLine(
      `@RESULT ${JSON.stringify({ id: "a.ts:1:x", file: "a.ts", line: 1, label: "x", killed: { one: true } })}`,
      byFile,
      failFirst,
    );
    expect([failFirst.protocolError, [...failFirst.completed]]).toStrictEqual([true, []]);
    expect(handleStreamLine("@DONE 1 0", byFile, streamState)).toBe(true);
    expect([streamState.doneCounts, protoErr()]).toStrictEqual([{ tested: 1, unrun: 0 }, undefined]);
    expect(handleStreamLine("@DONE 99 0", byFile, streamState)).toBe(false);
    expect([streamState.doneCounts, protoErr()]).toStrictEqual([{ tested: 1, unrun: 0 }, true]);
    resetProto();
    expect(handleStreamLine("@DONE malformed", byFile, streamState)).toBe(false);
    expect(protoErr()).toBe(true);
    resetProto();
    handleStreamLine(
      `@RESULT ${JSON.stringify({ id: "a.ts:1:x", file: "a.ts", line: 1, label: "x", killed: { one: true } })}`,
      byFile,
      streamState,
    );
    expect(protoErr()).toBe(true);

    const partialOut = join(root, "partial-survivor.jsonl");
    const partialSuites = join(root, "partial-suites.json");
    writeFileSync(partialSuites, JSON.stringify({ good: ["good.test.ts"], extra: ["good.test.ts"] }));
    writeFileSync(
      partialOut,
      `${JSON.stringify({ id: over, file: "good.ts", line: 1, label: "> -> >=", killed: { good: false } })}\n`,
    );
    const partialOnly = join(root, "partial-only.txt");
    writeFileSync(partialOnly, `${over}\n`);
    const partialRun = runScript(
      "run",
      batchTree,
      "good.ts",
      "--out",
      partialOut,
      "--suites",
      partialSuites,
      "--only",
      partialOnly,
      "--local",
      "1",
    );
    expect(partialRun.exitCode).toBe(0);
    expect(rowsOf(partialOut).at(-1)?.killed).toStrictEqual({ good: true, extra: true });

    const mismatch = Bun.spawnSync(
      [capturedExecPath, SCRIPT, "run", batchTree, "--batch-stdin", "--stream", "--local", "1"],
      {
        ...localPipe(),
        stdin: new TextEncoder().encode(
          JSON.stringify({
            commit: "0000000000000000000000000000000000000000",
            jobs: [{ file: "good.ts", suites: { good: ["good.test.ts"] } }],
          }),
        ),
      },
    );
    expect(mismatch.exitCode).not.toBe(0);
    expect(mismatch.stderr.toString()).toContain("batch commit mismatch");

    const cachedRaw = asRecord(capturedJsonParse(readFileSync(cacheFile, "utf8")));
    expect(cachedRaw?.suites).toMatchObject({ "bad.test.ts": "failed", "good.test.ts": "passes" });
    const aliasRun = runBatch([{ file: "good.ts", suites: { good: ["bad.test.ts"] }, ids: [over] }]);
    expect(aliasRun.exitCode).toBe(0);
    expect(aliasRun.stdout.toString()).toContain("@BASELINE_FAIL good.ts\t");

    const fleetSuites = join(root, "fleet-failover-suites.json");
    writeFileSync(fleetSuites, JSON.stringify({ good: ["good.test.ts"] }));
    const fleetOut = join(root, "fleet-failover.jsonl");
    const failover = Bun.spawnSync(
      [
        capturedExecPath,
        SCRIPT,
        "run",
        batchTree,
        "good.ts",
        "--out",
        fleetOut,
        "--suites",
        fleetSuites,
        "--fleet",
        "--local",
        "1",
        "--exclude",
        "excluded-box",
      ],
      {
        env: {
          ...Bun.env,
          ANA_CHECK_HOST: "auto",
          ANA_HOSTS: JSON.stringify([
            { name: "excluded-box", ssh: "invalid.invalid", tree: "~/x", bun: "bun" },
            { name: "dead-box", ssh: "invalid.invalid", tree: "~/x", bun: "bun" },
          ]),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(failover.exitCode).toBe(0);
    expect(failover.stderr.toString()).toContain("dead-box sits out: no answer");
    expect(failover.stderr.toString()).not.toContain("excluded-box");
    expect(failover.stderr.toString()).toMatch(/mutants run on here \(1(?:, boxed)?\) at once/u);
    expect(rowsOf(fleetOut).every((r) => r.killed.good === true)).toBe(true);

    const [fakeBin, fakeHome] = [join(root, "drop-bin"), join(root, "drop-home")];
    const ownHome = join(root, "drop-own-home");
    const slotsHeld = join(ownHome, ".cache/ana-runner/held/drop.invalid");
    mkdirSync(join(slotsHeld, "slot-4", String(process.pid)), { recursive: true });
    const dropOut = join(root, "drop.jsonl");
    writeFileSync(
      join(batchTree, "sour.test.ts"),
      'import { expect, it } from "bun:test";\nimport { ok } from "./good.ts";\nit("sour", () => expect(ok(1)).toBe("sour"));\n',
    );
    const dropSuites = join(root, "drop-suites.json");
    writeFileSync(dropSuites, JSON.stringify({ good: ["good.test.ts"], sour: ["sour.test.ts"] }));
    mkdirSync(fakeBin);
    const hostBun = join(fakeHome, ".bun/releases", Bun.version, "bin");
    mkdirSync(hostBun, { recursive: true });
    symlinkSync(capturedExecPath, join(hostBun, "bun"));
    const manifest = { name: "toy", packageManager: `bun@${Bun.version}` };
    writeFileSync(join(batchTree, "package.json"), JSON.stringify(manifest));
    writeFileSync(
      join(fakeBin, "ssh"),
      `#!/bin/sh
for last; do :; done
HOME='${fakeHome}'; export HOME; cd "$HOME"
printf '%s\\n' "$last" >> asked.txt
said=$(printf '%s' "$last" | sed 's#[.]claude/skills/test-code-alignment/scripts/mutate.ts#${SCRIPT}#')
case "$MUTE$last" in
mute*--batch-stdin*) exit 255 ;;
*--batch-stdin*) sh -c "$said" | { IFS= read -r line; printf '%s\\n@RESULT {"id' "$line"; }; exit 255 ;;
*) exec sh -c "$said" ;;
esac
`,
      { mode: 0o755 },
    );
    writeFileSync(join(fakeBin, "getconf"), "#!/bin/sh\necho 8\n", { mode: 0o755 });
    const [dropped, mute] = [
      [dropOut, ""],
      [join(root, "mute.jsonl"), "mute"],
    ].map(([to = "", MUTE]) =>
      Bun.spawnSync(
        [capturedExecPath, SCRIPT, "run", batchTree, "good.ts", "--out", to, "--suites", dropSuites].concat([
          "--fleet",
          "--local",
          "0",
        ]),
        {
          env: {
            ...Bun.env,
            MUTE,
            HOME: ownHome,
            PATH: `${fakeBin}:${Bun.env.PATH ?? ""}`,
            ANA_CHECK_HOST: "auto",
            ANA_RUNNER_MIN_FREE_GB: "1",
            ANA_HOSTS: JSON.stringify([
              { name: "drop-box", ssh: "drop.invalid", tree: "~/x", bun: capturedExecPath, checks: 4 },
            ]),
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      ),
    );
    const batchesAsked = readFileSync(join(fakeHome, "asked.txt"), "utf8").match(/'--local' '\d+'/gu);
    expect(batchesAsked?.join(",")).toBe("'--local' '4','--local' '4','--local' '4'");
    expect(mute?.exitCode).toBe(2);
    expect(String(mute?.stderr)).toContain("drop-box gave no verdict");
    const holders = readdirSync(slotsHeld).flatMap((slot) => readdirSync(join(slotsHeld, slot)));
    expect(holders).toEqual([String(process.pid)]);
    expect(String(dropped?.stderr)).not.toContain("drop-box gave no verdict");
    expect(String(dropped?.stderr).match(/drop-box: suite "sour" did not pass/gu)).toHaveLength(1);
    expect(rowsOf(dropOut).map((row) => row.killed)).toEqual([
      { good: true, sour: null },
      { good: true, sour: null },
    ]);

    const started = join(root, "stop-started.txt");
    writeFileSync(
      join(batchTree, "slow.test.ts"),
      `import { appendFileSync } from "node:fs";\nimport { expect, it } from "bun:test";\nimport { ok } from "./good.ts";\nit("slow", async () => { const said = [ok(1), ok(2)]; if (said[0] || !said[1]) { appendFileSync(${JSON.stringify(started)}, "run\\n"); await Bun.sleep(4000); } expect(said).toEqual([false, true]); });\n`,
    );
    const slowSuites = join(root, "stop-suites.json");
    writeFileSync(slowSuites, JSON.stringify({ slow: ["slow.test.ts"] }));
    const stopOut = join(root, "stop.jsonl");
    const stopped = Bun.spawn(
      [
        capturedExecPath,
        SCRIPT,
        "run",
        batchTree,
        "good.ts",
        "--out",
        stopOut,
        "--suites",
        slowSuites,
        "--fleet",
        "--local",
        "1",
      ],
      localPipe(),
    );
    while (!existsSync(started) && stopped.exitCode === null) await Bun.sleep(20);
    stopped.kill("SIGTERM");
    expect(await stopped.exited).not.toBe(0);
    expect(readFileSync(started, "utf8")).toBe("run\n");
    expect(rowsOf(stopOut)).toEqual([]);

    const noWorkers = Bun.spawnSync(
      [
        capturedExecPath,
        SCRIPT,
        "run",
        batchTree,
        "good.ts",
        "--out",
        join(root, "fleet-none.jsonl"),
        "--suites",
        fleetSuites,
        "--fleet",
        "--local",
        "0",
      ],
      localPipe(),
    );
    expect(noWorkers.exitCode).not.toBe(0);
    expect(noWorkers.stderr.toString()).toContain("no mutation workers available");
  }, 60_000);
});
