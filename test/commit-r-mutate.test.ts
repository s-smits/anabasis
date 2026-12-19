import { afterAll, describe, expect, it } from "bun:test";
import { handleStreamLine, takeFleetBatch } from "../.claude/skills/test-code-alignment/scripts/fleet.ts";
import { parseBunVerdict } from "../.claude/skills/test-code-alignment/scripts/local-runner.ts";
import { clustersOf } from "../.claude/skills/test-code-alignment/scripts/mutation-report.ts";
import { planOf } from "../.claude/skills/test-code-alignment/scripts/nightly.ts";
import {
  indexSuites,
  LEDGER,
  mutantsOf,
  spawnerGatesFor,
} from "../.claude/skills/test-code-alignment/scripts/shared.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { gitCaptured, gitText, gitTextInEnv } from "../src/meta/git.ts";
import { hold, release } from "../src/meta/holder.ts";
import { capturedJsonParse } from "../src/meta/json-runtime.ts";
import { asRecord } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { dirname, join } from "../src/meta/path.ts";
import { capturedExecPath, processAnswers, runtimeProcess } from "../src/meta/process.ts";
import { runCaptured } from "../src/meta/subprocess.ts";
import { snapshotTree } from "../tools/runs/host-config.ts";

const SCRIPT = join(
  import.meta.dir,
  "..",
  ".claude",
  "skills",
  "test-code-alignment",
  "scripts",
  "mutate.ts",
);
const NIGHTLY = join(
  import.meta.dir,
  "..",
  ".claude",
  "skills",
  "test-code-alignment",
  "scripts",
  "nightly.ts",
);
const REACH = join(import.meta.dir, "..", ".claude", "skills", "test-code-alignment", "scripts", "reach.ts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-mutate-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const localPipe = () =>
  ({
    env: { ...Bun.env, ANA_CHECK_HOST: "here", ANA_HOSTS: "[]" },
    stdout: "pipe",
    stderr: "pipe",
  }) as const;

const runScript = (...argv: string[]) => Bun.spawnSync([capturedExecPath, SCRIPT, ...argv], localPipe());
const runReach = (...argv: string[]) => Bun.spawnSync([capturedExecPath, REACH, ...argv], localPipe());
const runNightly = (target: string, stateDir: string, extra: readonly string[] = []) =>
  Bun.spawnSync(
    [capturedExecPath, NIGHTLY, target, "--state", stateDir, "--timeout", "30", ...extra],
    localPipe(),
  );

interface Row {
  readonly id: string;
  readonly line: number;
  readonly label: string;
  readonly killed: Readonly<Record<string, boolean | null>>;
}
const rowsOf = (out: string): Row[] =>
  existsSync(out)
    ? readFileSync(out, "utf8")
        .split("\n")
        .filter(Boolean)
        .map(
          // SAFETY: every line is one the script appended, a mutant and its suites' verdicts.
          (line) => JSON.parse(line) as Row,
        )
    : [];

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
    writeFileSync(stale, JSON.stringify({ ...first, line: 3, killed: { t: false } }));
    const moved = reportIn("report", stale, "--survivors");
    expect([moved.exitCode, moved.stdout.toString().trim()]).toEqual([1, first.id]);
    expect(moved.stderr.toString()).toContain("1 stale mutant ID");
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
    writeFileSync(stale, JSON.stringify({ ...first, line: 3, killed: { old: true, kept: false } }));
    for (const flags of [[], ["--clusters"], ["--survivors"]]) {
      const lost = reportIn("report", stale, "--old", "old", ...flags);
      expect(lost.exitCode).toBe(1);
      expect(lost.stderr.toString()).toContain("1 stale mutant ID");
      expect(lost.stdout.toString()).toContain(flags.length === 0 ? "a.ts  0  0  0  0  1" : first.id);
    }
    const compared = reportIn("report", out, "--old", "t");
    expect(compared.exitCode).toBe(1);
    expect(compared.stdout.toString().trim()).toBe(
      `file  ON  O-  -N  --  unread\na.ts  0  ${String(onLine(3).length)}  0  ${String(onLine(5).length)}  0`,
    );
  }, 60_000);

  it("assigns same-line mutants to their local arrows and reports the unentered one through reach", () => {
    const tree = join(root, "nested");
    mkdirSync(tree);
    const file = "nested.ts";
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
    const lcov = join(root, "nested.lcov");
    writeFileSync(lcov, "SF:nested.ts\nFNF:5\nFNH:4\nDA:2,1\nDA:4,0\nDA:6,1\nDA:9,1\nend_of_record\n");
    const coverage = runReach(tree, file, "--lcov", lcov, "--json");
    expect(capturedJsonParse(coverage.stdout.toString())).toMatchObject({
      totals: { functions: 5, entered: 2, unentered: 1, "inline-arrow": 2 },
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
    expect(byLabel["20 -> 21"]?.t2).toBe(true);
    expect(runScript("run", tree, "m.ts", "--out", out, "--suites", suites, "--local", "0").exitCode).toBe(2);
    expect(runScript("run", tree, "m.ts", "--out", out, "--suites", suites, "--timeout", "0").exitCode).toBe(
      2,
    );
    expect(runScript("run", tree, "m.ts", "--out", out, "--suites", suites, "--jobs", "0").exitCode).toBe(2);
  }, 60_000);

  it("records a mutant that hangs past --timeout as unread, never as a kill, and ends what its test started", () => {
    const tree = join(root, "hang-tree");
    const pids = join(root, "hang-pids");
    mkdirSync(tree);
    writeFileSync(join(tree, "c.ts"), "export const done = (x: number) => x > 1;\n");
    writeFileSync(
      join(tree, "c.test.ts"),
      `import { appendFileSync } from "node:fs";\nimport { expect, it } from "bun:test";\nimport { done } from "./c.ts";\nit("ends", () => {\n  const kid = Bun.spawn(["sleep", "300"], { stdio: ["ignore", "ignore", "ignore"] });\n  appendFileSync(${JSON.stringify(pids)}, \`\${kid.pid}\\n\`);\n  while (!done(2)) {}\n  expect(done(2)).toBe(true);\n});\n`,
    );
    const suites = join(root, "hang-suites.json");
    writeFileSync(suites, JSON.stringify({ old: ["c.test.ts"], new: ["c.test.ts"] }));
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
      "> -> >=": { old: false, new: false },
      "1 -> 2": { old: null, new: null },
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
    const started = readFileSync(pids, "utf8").trim().split("\n").map(Number);
    expect(started.length).toBeGreaterThan(2);
    expect(started.filter((pid) => processAnswers(pid))).toStrictEqual([]);
  }, 60_000);

  it("refuses to run mutants when a baseline suite fails or gives no verdict unmutated", () => {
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
      expect(run.stderr.toString()).toContain(
        `baseline suite "${kind}" did not pass unmutated (${expected})`,
      );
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
    writeFileSync(only, "m.ts:39:> -> >=\nm.ts:91:< -> <=\nm.ts:999:moved\n");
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
    expect(run.stderr.toString()).toContain(
      'baseline suite "fail" did not pass unmutated (failed); here skips it',
    );
    expect(run.stderr.toString()).toContain("stale --only IDs in m.ts: 1/3 matched no current mutant");
    expect(rowsOf(out).map(({ id, killed }) => [id, killed])).toStrictEqual([
      ["m.ts:39:> -> >=", { pass: true, fail: null, spawned: false }],
      ["m.ts:91:< -> <=", { pass: false, fail: null, spawned: true }],
    ]);
    const mixed = join(root, "mixed-out.jsonl");
    writeFileSync(
      mixed,
      `${JSON.stringify({ id: "m.ts:1:x", file: "m.ts", line: 1, label: "x", killed: { a: false, b: null } })}\n`,
    );
    expect(runScript("report", mixed).stdout.toString().trim()).toBe(
      "file  killed  answered  survived  unread\nm.ts  0  0  0  1",
    );
  }, 60_000);

  it("collects batch LCOV past 4 suites without skipping non-importing suites, isolates missing files in baseline, and skips baselines of completed jobs", () => {
    const tree = join(root, "lcov-batch-tree");
    const runsLog = join(root, "lcov-batch-runs.txt");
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
    const suites = join(root, "lcov-batch-suites.json");
    writeFileSync(suites, JSON.stringify(suitesMap));
    const only = join(root, "lcov-batch-only.txt");
    writeFileSync(only, "a.ts:87:< -> <=\n");
    const out = join(root, "lcov-batch-out.jsonl");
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
      'baseline suite "missing" did not pass unmutated (no verdict); here skips it',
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
      `${JSON.stringify({ id: "done.ts:37:> -> >=", file: "done.ts", line: 1, label: "> -> >=", killed: { broken: true } })}\n${JSON.stringify({ id: "done.ts:39:0 -> 1", file: "done.ts", line: 1, label: "0 -> 1", killed: { broken: true } })}\n`,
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
             { file: "a.ts", out: ${JSON.stringify(liveOut)}, suites: { lit: ["lit.test.ts"] }, ids: new Set(["a.ts:87:< -> <="]) },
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

  it("gates fnOnly constants, snapshots dirty trees cleanly, detects spawner gates, and honours AbortSignal and --until", async () => {
    const tree = join(root, "fnonly-tree");
    mkdirSync(tree);
    writeFileSync(
      join(tree, "m.ts"),
      `${[
        "const CAP = 5;",
        "export const PUBLIC_TAG = 1;",
        "export function above(x: number) { return x > CAP; }",
        "export function unused(x: number) { return x < 0; }",
      ].join("\n")}\n`,
    );
    writeFileSync(
      join(tree, "order.test.ts"),
      'import { expect, it } from "bun:test";\nimport { above } from "./m.ts";\nit("uses above", () => { expect(above(6)).toBe(true); expect(above(5)).toBe(false); });\n',
    );
    writeFileSync(
      join(tree, "tag.test.ts"),
      'import { expect, it } from "bun:test";\nimport { PUBLIC_TAG } from "./m.ts";\nit("reads public tag", () => expect(PUBLIC_TAG).toBe(1));\n',
    );
    const suites = join(root, "fnonly-suites.json");
    writeFileSync(suites, JSON.stringify({ order: ["order.test.ts"], tag: ["tag.test.ts"] }));
    const out = join(root, "fnonly.jsonl");
    expect(runScript("run", tree, "m.ts", "--out", out, "--suites", suites, "--jobs", "1").exitCode).toBe(0);
    const byLine = new Map(rowsOf(out).map((r) => [r.line, r.killed]));
    expect(byLine.get(1)).toStrictEqual({ order: true, tag: false });
    expect(byLine.get(2)).toStrictEqual({ order: false, tag: true });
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
    expect(
      spawnerGatesFor(spawnerTree, ["src/child.ts"])
        .get("src/child.ts")
        ?.map((g) => [g.host, [...g.lines]]),
    ).toStrictEqual([["src/host.ts", [1]]]);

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
      join(errTree, "missing-lcov.test.ts"),
      'import { readFileSync } from "node:fs";\nimport { expect, it } from "bun:test";\nit("static import unexecuted at baseline", async () => { if (Number("0") > 1) await import("./x.ts"); expect(readFileSync("./x.ts", "utf8")).toContain("n > 1"); });\n',
    );
    const errSuites = join(root, "err-suites.json");
    writeFileSync(
      errSuites,
      JSON.stringify({
        crash: ["crash.test.ts"],
        exitcode: ["exitcode.test.ts"],
        missingLcov: ["missing-lcov.test.ts"],
      }),
    );
    const errOut = join(root, "err-out.jsonl");
    expect(
      runScript("run", errTree, "x.ts", "--out", errOut, "--suites", errSuites, "--local", "1").exitCode,
    ).toBe(0);
    const byMutant = Object.fromEntries(rowsOf(errOut).map(({ label, killed }) => [label, killed]));
    expect(byMutant["1 -> 2"]).toStrictEqual({ crash: null, exitcode: null, missingLcov: true });
    const unreadOut = join(root, "retry-unread.jsonl");
    writeFileSync(
      unreadOut,
      `${JSON.stringify({ id: "x.ts:39:1 -> 2", file: "x.ts", line: 1, label: "1 -> 2", killed: { missingLcov: null } })}\n`,
    );
    const retrySuites = join(root, "retry-suites.json");
    writeFileSync(retrySuites, JSON.stringify({ missingLcov: ["missing-lcov.test.ts"] }));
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
        writeFileSync(p, "x.ts:39:1 -> 2\n");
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
});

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
    mkdirSync(state);
    writeFileSync(join(state, "done.json"), JSON.stringify({ commit: head, full: head }));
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
    expect(doneOf(state)).toMatchObject({ commit: head, full: head });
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
    ).toStrictEqual({
      extra: ["test/extra.test.ts"],
      "extra-indirect": ["test/extra-indirect.test.ts"],
    });
    expect(
      readFileSync(join(state, head2, `survivors.diff-${head.slice(0, 9)}.ids.txt`), "utf8")
        .trim()
        .split("\n"),
    ).toStrictEqual(solveRows.map(({ id }) => id));
    expect(readFileSync(join(state, head2, "report.md"), "utf8")).toContain("- `src/kernel/solve.ts:3  ");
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
    expect(doneOf(state)).toMatchObject({ commit: head2, full: head });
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
    expect(doneOf(state)).toMatchObject({ commit: head2, full: head });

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
    expect(retained.map((row) => row.killed)).toEqual([
      { journey: true, another: null },
      { journey: true, another: null },
    ]);
    expect(existsSync(marker)).toBe(false);
    cli("[0,1,2,4]");
    const altered = commit("change the spawned entry point");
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
    expect(doneOf(state)).toMatchObject({ commit: head3b, full: head });
    rmSync(join(state, head3b, "report.md"));
    expect(runNightly(tree, state).exitCode).toBe(0);
    expect(existsSync(join(state, head3b, "report.md"))).toBe(true);

    put("src/sandbox/extra.ts", "// comment only\nexport const zero = (x: number) => x === 0;\n");
    const head4 = commit("comment only");
    expect(runNightly(tree, state).exitCode).toBe(0);
    expect(existsSync(join(state, head4, `src_sandbox_extra.diff-${head3b.slice(0, 9)}.jsonl`))).toBe(false);
    expect(runNightly(tree, state, ["--diff", head]).exitCode).toBe(3);
    expect(existsSync(join(state, head4, `src_sandbox_extra.diff-${head.slice(0, 9)}.jsonl`))).toBe(true);
    expect(doneOf(state)).toMatchObject({ commit: head4, full: head });
    expect(runNightly(tree, state, ["--diff", "nonexistent-ref"]).exitCode).toBe(2);
    expect(runNightly(tree, state, ["--diff", head, "--full"]).exitCode).toBe(2);

    expect(runNightly(tree, state, ["--full"]).exitCode).toBe(3);
    expect(
      new Set(rowsOf(join(state, head4, "src_kernel_solve.jsonl")).map(({ line }) => line)),
    ).toStrictEqual(new Set([2, 3]));
    expect(doneOf(state)).toMatchObject({ commit: head4, full: head4 });
    put("src/kernel/size.ts", "export const untestedOwner = (x: number) => x > 0;\n");
    commit("untested full owner");
    const fullUntested = runNightly(tree, state, ["--full"]);
    expect(fullUntested.exitCode).toBe(3);
    expect(doneOf(state)).toMatchObject({ commit: head4, full: head4 });
    rmSync(join(tree, "src/kernel/size.ts"));
    commit("drop untested full owner");
    const head4Rows = join(state, head4, "src_kernel_solve.jsonl");
    const marked = rowsOf(head4Rows).map((row) =>
      row.line === 2
        ? { ...row, killed: Object.fromEntries(Object.keys(row.killed).map((name) => [name, false])) }
        : row,
    );
    writeFileSync(head4Rows, marked.map((row) => `${JSON.stringify(row)}\n`).join(""));
    put("notes.txt", "outside every suite's reach\n");
    const head4b = commit("unrelated file");
    expect(runNightly(tree, state, ["--full"]).exitCode).toBe(0);
    const byId = (found: readonly { id: string }[]) => found.toSorted((a, b) => a.id.localeCompare(b.id));
    expect(byId(rowsOf(join(state, head4b, "src_kernel_solve.jsonl")))).toStrictEqual(byId(marked));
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
    expect(runNightly(tree, state).exitCode).toBe(3);
    const subStem = join(state, head5, `tools_sub_run.diff-${head.slice(0, 9)}`);
    expect(existsSync(`${subStem}.suites.json`)).toBe(false);
    expect(readFileSync(join(state, head5, "report.md"), "utf8")).toContain(
      "No nearby test: `src/audit/check.ts`",
    );
    expect(readFileSync(join(state, head5, "report.md"), "utf8")).toContain(
      "No nearby test: `src/campaign/next.ts`",
    );
    expect(readFileSync(join(state, head5, "report.md"), "utf8")).toContain(`(since ${head.slice(0, 9)})`);
    put(
      LEDGER,
      "path\tlabel\tsource\tkind\treason\nsrc/audit/check.ts\t*\tobsolete\tequivalent\told blanket answer\n",
    );
    const refused = commit("invalid exemption");
    expect(runNightly(tree, state).stderr.toString()).toContain("invalid or duplicate exemption");
    expect(existsSync(join(state, refused))).toBe(false);
  }, 120_000);
});

describe("deterministic function reachability (reach.ts)", () => {
  it("finds every row of the repository's answered-reach ledger on a live named function", () => {
    const repoRoot = join(import.meta.dir, "..");
    const emptyLcov = join(root, "repo-ledger-check.lcov");
    writeFileSync(emptyLcov, "");
    const scoped = runReach(repoRoot, "--lcov", emptyLcov, "--json");
    expect([0, 1]).toContain(scoped.exitCode);
    expect(scoped.stderr.toString()).toBe("");
    expect(capturedJsonParse(scoped.stdout.toString())).toMatchObject({
      stale: [],
    });
  });

  it("separates disconnected blocks and helpers from tooling, spawned children and shared lines", () => {
    const tree = join(root, "reverse");
    const put = (path: string, source: string) => {
      mkdirSync(join(tree, dirname(path)), { recursive: true });
      writeFileSync(join(tree, path), source);
    };
    const prelude = 'import {test,it,describe,expect} from "bun:test";\n';
    put("src/main.ts", 'import "./live.ts"; import "../tools/task.ts"; import "../tools/cli.ts";');
    put("src/dead.ts", "export const lost = 42;");
    put("src/live.ts", "export const value = 42;\n");
    put("tools/task.ts", "export const answer = 42;\n");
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
        lines: Number(name === "a" || name === "b" || name === "d"),
        unique: Number(name === "d"),
      })),
    });
    expect(runReach(tree, "--reverse", "--lcov", "merged").exitCode).toBe(2);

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

  it("classifies function shapes, merges LCOV unions, scopes spawn-only, enforces answered-reach.tsv, and handles symlinks and CLI errors", () => {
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
    put("src/child-worker.ts", "export function childMain() {\n  return 7;\n}\nchildMain();\n");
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

    const lcovA = join(root, "a.lcov");
    const lcovB = join(root, "b.lcov");
    const runA = runReach(treeLink, "--suites", "test/a.test.ts", "--save-lcov", lcovA, "--json");
    expect(runA.exitCode).toBe(1);
    expect(capturedJsonParse(runA.stdout.toString())).toMatchObject({
      totals: {
        functions: 21,
        entered: 8,
        answered: 0,
        unentered: 8,
        "spawn-only": 3,
        "inline-arrow": 2,
      },
      stale: [],
      redundant: [],
      inlineArrows: [
        { file: "src/shapes.ts", line: 13, name: "singleArrow" },
        { file: "src/shapes.ts", line: 14, name: "braceLineArrow" },
      ],
      unentered: [
        { file: "src/shapes.ts", line: 2, name: "oneLineMiss" },
        { file: "src/shapes.ts", line: 6, name: "blockArrowMiss" },
        { file: "src/shapes.ts", line: 11, name: "multiExprMiss" },
        { file: "src/shapes.ts", line: 25, name: "Box.miss" },
        { file: "src/untested-dep.ts", line: 1, name: "hiddenDep" },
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
      "--save-lcov",
      lcovB,
      "--unentered",
    );
    expect(runB.exitCode).toBe(1);
    expect(runB.stdout.toString().trim().split("\n")).toStrictEqual([
      "src/shapes.ts:1\toneLineHit",
      "src/shapes.ts:3\tblockArrowHit",
      "src/shapes.ts:9\tmultiExprHit",
      "src/shapes.ts:18\tBox.get val",
      "src/shapes.ts:21\tBox.set val",
      "src/shapes.ts:24\tBox.hit",
    ]);

    const summaryA = runReach(treeLink, "--lcov", lcovA);
    expect(summaryA.exitCode).toBe(1);
    const summaryText = summaryA.stdout.toString();
    expect(summaryText).toContain("  src: 8/13 (61.5%)");
    expect(summaryText).toContain("  tools: 0/2 (0.0%)");
    expect(summaryText).toContain("spawn-only=4");
    expect(summaryText).toContain(
      "unentered clusters (7 across 4 files):\n  src/shapes.ts (4): oneLineMiss:2, blockArrowMiss:6, multiExprMiss:11, Box.miss:25",
    );

    const scopedSubtree = runReach(treeLink, "tools/plug/rules", "--lcov", lcovA, "--json");
    expect(scopedSubtree.exitCode).toBe(0);
    expect(capturedJsonParse(scopedSubtree.stdout.toString())).toMatchObject({
      totals: { functions: 1, unentered: 0, "spawn-only": 1 },
    });

    const scopedChild = runReach(treeLink, "src/child-worker.ts", "--lcov", lcovA);
    expect(scopedChild.exitCode).toBe(0);
    expect(scopedChild.stdout.toString()).toContain("spawn-only=1");
    expect(scopedChild.stdout.toString()).toContain("0/0 (unmeasured)");

    const merged = runReach(
      treeLink,
      "src/shapes.ts",
      "src/allhit.ts",
      "--lcov",
      lcovA,
      "--lcov",
      lcovB,
      "--suites-map",
    );
    expect(merged.exitCode).toBe(0);
    expect(merged.stdout.toString()).toContain("11/11 (100.0%) checkable functions entered");
    expect(merged.stdout.toString()).toContain("src/shapes.ts: test/a.test.ts, test/b.test.ts");

    put(
      ".claude/skills/test-code-alignment/answered-reach.tsv",
      [
        "path\tname\tkind\treason",
        "src/untested-dep.ts\thiddenDep\tlive-only\texempted fixture boundary",
        "tools/cli.ts\tcliMain\tlive-only\texempted fixture boundary",
        "tools/orphan.ts\tdeadHelper\tlive-only\texempted fixture boundary",
        "src/allhit.ts\tfastDouble\tlive-only\talready hit to test redundancy failure",
        "tools/plug/rules/rule-a.ts\truleA\tspawn-boundary\talready spawn-only to test redundancy failure",
      ].join("\n"),
    );
    const withRedundant = runReach(treeLink, "--lcov", lcovA, "--lcov", lcovB, "--json");
    expect(withRedundant.exitCode).toBe(1);
    expect(capturedJsonParse(withRedundant.stdout.toString())).toMatchObject({
      totals: { entered: 12, answered: 3, unentered: 0, "spawn-only": 4, "inline-arrow": 2 },
      stale: [],
      redundant: [
        { file: "src/allhit.ts", name: "fastDouble" },
        { file: "tools/plug/rules/rule-a.ts", name: "ruleA" },
      ],
    });
    const redundantUnentered = runReach(treeLink, "--lcov", lcovA, "--lcov", lcovB, "--unentered");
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
        "src/untested-dep.ts\thiddenDep\tlive-only\texempted fixture boundary",
        "tools/cli.ts\tcliMain\tlive-only\texempted fixture boundary",
        "tools/orphan.ts\tdeadHelper\tlive-only\texempted fixture boundary",
      ].join("\n"),
    );
    const cleanLedger = runReach(treeLink, "--lcov", lcovA, "--lcov", lcovB, "--json");
    expect(cleanLedger.exitCode).toBe(0);
    expect(capturedJsonParse(cleanLedger.stdout.toString())).toMatchObject({
      totals: { entered: 12, answered: 3, unentered: 0, "spawn-only": 4, "inline-arrow": 2 },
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
    expect(runReach(treeLink, "--lcov", lcovA, "--lcov", lcovB).exitCode).toBe(2);

    put(
      ".claude/skills/test-code-alignment/answered-reach.tsv",
      [
        "path\tname\tkind\treason",
        "tools/orphan.ts\tmissingFn\tlive-only\tstale row",
        "other/typo.ts\tnope\tlive-only\tout-of-root stale row",
      ].join("\n"),
    );
    const staleFull = runReach(treeLink, "--lcov", lcovA, "--lcov", lcovB, "--json");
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
    const deletion = runReach(treeLink, "--diff", "HEAD", "--lcov", lcovA, "--unentered");
    expect(deletion.stderr.toString()).toContain("stale answered-reach: src/shapes.ts\tvanishedFn");
    expect(runReach(join(treeLink, "src/shapes.ts")).exitCode).toBe(2);
    expect(runReach(treeLink, "src/nonexistent.ts").exitCode).toBe(2);
    expect(runReach(treeLink, "--suites", "test").exitCode).toBe(2);
    expect(runReach(treeLink, "--diff", "not-a-real-ref").exitCode).toBe(2);
    expect(runReach(treeLink, "--lcov", lcovA, "--suites", "test/a.test.ts").exitCode).toBe(2);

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
      ].join("\n"),
    );
    const edgeLcov = join(root, "edge.lcov");
    writeFileSync(
      edgeLcov,
      [
        `SF:${join(tree, "src/edge-shapes.ts")}`,
        "DA:1,1",
        "DA:2,1",
        "DA:4,0",
        "DA:8,1",
        "DA:9,0",
        "DA:10,1",
        "DA:14,1",
        "DA:15,0",
        "end_of_record",
      ].join("\n"),
    );
    const edgeRun = runReach(treeLink, "src/edge-shapes.ts", "--lcov", edgeLcov, "--json");
    expect(edgeRun.exitCode).toBe(1);
    expect(capturedJsonParse(edgeRun.stdout.toString())).toMatchObject({
      inlineArrows: [
        { file: "src/edge-shapes.ts", name: "wrap" },
        { file: "src/edge-shapes.ts", name: "shortCircuitArrow" },
        { file: "src/edge-shapes.ts", name: "emptyMultiArrow" },
      ],
      unentered: [
        { file: "src/edge-shapes.ts", name: "innerHelper" },
        { file: "src/edge-shapes.ts", name: "Computed.[KEY]" },
      ],
    });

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
    const uiScoped = runReach(treeLink, "--config", uiConfig, "--lcov", lcovA, "--lcov", lcovB, "--json");
    expect(uiScoped.exitCode).toBe(1);
    const uiJson = asRecord(capturedJsonParse(uiScoped.stdout.toString()));
    expect(Object.keys(asRecord(uiJson?.compartments) ?? {})).toContain("packages/ui/src/server");
    expect(Object.keys(asRecord(uiJson?.compartments) ?? {}).some((k) => k.startsWith("tools"))).toBe(false);
    expect(uiJson).toMatchObject({
      stale: [{ file: "packages/ui/src/live.ts", name: "browserOnly" }],
    });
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

    const uiText = runReach(treeLink, "--config", uiConfig, "--lcov", lcovA, "--lcov", lcovB);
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
    const fallbackRun = runReach(treeLink, "--lcov", lcovA, "--lcov", lcovB, "--json");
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
      expect(runReach(treeLink, "--config", badConfig, "--lcov", lcovA).exitCode).toBe(2);
    }
    writeFileSync(badConfig, "{not-json");
    expect(runReach(treeLink, "--config", badConfig, "--lcov", lcovA).exitCode).toBe(2);
    expect(runReach(treeLink, "--config", "", "--lcov", lcovA).exitCode).toBe(2);
    expect(runReach(treeLink, "--config", join(root, "missing-config.json"), "--lcov", lcovA).exitCode).toBe(
      2,
    );
  }, 60_000);

  it("refuses unowned clones, symlink escapes, missing report files, incomplete LCOV pruning, and contradictory Bun summaries", () => {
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

  it("streams batch-stdin results, isolates per-job baseline failures, reuses commit clones and LCOV baseline cache, schedules OS-affine fleet batches, and fails over unreachable hosts", async () => {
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
    gitText(batchTree, "init", "-q");
    gitText(batchTree, "config", "user.email", "test@example.com");
    gitText(batchTree, "config", "user.name", "Test");
    gitText(batchTree, "add", ".");
    gitText(batchTree, "commit", "-q", "-m", "init");
    const commit = (await gitCaptured(batchTree, ["rev-parse", "HEAD"])).stdout.trim();
    expect(commit).toMatch(/^[0-9a-f]{40}$/u);

    const cacheFile = join(root, "fleet-baselines.json");
    const clonesPrefix = join(root, "fleet-clones");
    const runBatch = (jobs: readonly { file: string; suites: Record<string, string[]>; ids?: string[] }[]) =>
      Bun.spawnSync(
        [
          capturedExecPath,
          SCRIPT,
          "run",
          batchTree,
          "--batch-stdin",
          "--stream",
          "--local",
          "1",
          "--clones",
          clonesPrefix,
          "--baseline-cache",
          cacheFile,
        ],
        {
          ...localPipe(),
          stdin: new TextEncoder().encode(JSON.stringify({ commit, jobs })),
        },
      );
    const first = runBatch([
      { file: "bad.ts", suites: { bad: ["bad.test.ts"] } },
      { file: "good.ts", suites: { good: ["good.test.ts"] }, ids: ["good.ts:35:> -> >="] },
    ]);
    expect(first.exitCode).toBe(0);
    const firstLines = first.stdout.toString().trim().split("\n");
    expect(firstLines.some((l) => l.startsWith("@BASELINE_FAIL bad.ts\t"))).toBe(true);
    expect(firstLines.some((l) => l.startsWith("@RESULT ") && l.includes('"good.ts:35:> -> >="'))).toBe(true);
    expect(firstLines.at(-1)).toMatch(/^@DONE 1 /u);
    expect(readFileSync(join(`${clonesPrefix}.clone-0`, ".ana-mutate-clone"), "utf8").trim()).toBe(
      `ana-mutate-clone:${commit}`,
    );
    const hitsAfterFirst = readFileSync(baseRuns, "utf8").trim().split("\n").length;

    writeFileSync(join(`${clonesPrefix}.clone-0`, "good.test.ts"), 'throw new Error("dirty");\n');
    gitText(`${clonesPrefix}.clone-0`, "add", "good.test.ts");
    const second = runBatch([
      { file: "good.ts", suites: { good: ["good.test.ts"] }, ids: ["good.ts:37:1 -> 2"] },
    ]);
    expect(second.exitCode).toBe(0);
    expect(second.stdout.toString()).toContain('"good.ts:37:1 -> 2"');
    const hitsAfterSecond = readFileSync(baseRuns, "utf8").trim().split("\n").length;
    expect(hitsAfterSecond - hitsAfterFirst).toBe(1);

    const jobOf = (file: string, suites: Record<string, string[]> = {}) => ({ file, out: "", suites });
    const q = [
      {
        mutant: { id: "lin-1", file: "src/sandbox/linux-bwrap.ts", line: 1, label: "a" },
        job: jobOf("src/sandbox/linux-bwrap.ts"),
      },
      {
        mutant: { id: "mac-1", file: "src/sandbox/darwin-seatbelt.ts", line: 1, label: "a" },
        job: jobOf("src/sandbox/darwin-seatbelt.ts"),
      },
      {
        mutant: { id: "gen-1", file: "src/kernel/size.ts", line: 1, label: "a" },
        job: jobOf("src/kernel/size.ts"),
      },
    ];
    const macBatch = takeFleetBatch(
      q,
      { name: "here", system: "Darwin", workers: 2 },
      4,
      new Set(["here\0src/kernel/size.ts"]),
      new Set(["Darwin", "Linux"]),
    );
    expect(macBatch.map((x) => x.mutant.id)).toEqual(["mac-1"]);
    const linuxOnlyQ = [
      {
        mutant: { id: "lin-only", file: "src/sandbox/linux-bwrap.ts", line: 1, label: "a" },
        job: jobOf("src/sandbox/linux-bwrap.ts"),
      },
    ];
    expect(
      takeFleetBatch(
        linuxOnlyQ,
        { name: "here", system: "Darwin", workers: 2 },
        4,
        new Set(),
        new Set(["Darwin", "Linux"]),
      ),
    ).toEqual([]);
    expect(
      takeFleetBatch(
        linuxOnlyQ,
        { name: "here", system: "Darwin", workers: 2 },
        4,
        new Set(),
        new Set(["Darwin"]),
      ).map((x) => x.mutant.id),
    ).toEqual(["lin-only"]);
    const linuxBatch = takeFleetBatch(
      q,
      { name: "box", system: "Linux", workers: 2 },
      4,
      new Set(),
      new Set(["Darwin", "Linux"]),
    );
    expect(linuxBatch.map((x) => x.mutant.id)).toEqual(["lin-1", "gen-1"]);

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
      `${JSON.stringify({ id: "good.ts:35:> -> >=", file: "good.ts", line: 1, label: "> -> >=", killed: { good: false } })}\n`,
    );
    const partialOnly = join(root, "partial-only.txt");
    writeFileSync(partialOnly, "good.ts:35:> -> >=\n");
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
    const cachedSuites = asRecord(cachedRaw?.suites);
    expect(Object.keys(cachedSuites ?? {}).some((k) => k.startsWith("bad\0"))).toBe(false);
    expect(Object.keys(cachedSuites ?? {})).toContain("good\0good.test.ts");
    const aliasRun = runBatch([
      { file: "good.ts", suites: { good: ["bad.test.ts"] }, ids: ["good.ts:35:> -> >="] },
    ]);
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
          ]),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(failover.exitCode).toBe(0);
    expect(failover.stderr.toString()).toContain("mutants run on here (1) at once");
    expect(rowsOf(fleetOut).every((r) => r.killed.good === true)).toBe(true);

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
