import { afterAll, describe, expect, it } from "bun:test";
import { LEDGER } from "../.claude/skills/test-code-alignment/scripts/mutate.ts";
import { planOf } from "../.claude/skills/test-code-alignment/scripts/nightly.ts";
import {
  createTargetStore,
  slotsForLoad,
  type WorkerSlot,
} from "../.claude/skills/test-code-alignment/scripts/runner.ts";
import { indexSuites, spawnerGatesFor } from "../.claude/skills/test-code-alignment/scripts/shared.ts";
import { verdict, workersFor } from "../.claude/skills/test-code-alignment/scripts/remote.ts";
import {
  createStealHub,
  drainOwnerPool,
  helpSteal,
  type StealPool,
} from "../.claude/skills/test-code-alignment/scripts/verify.ts";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { gitCaptured, gitText, gitTextInEnv } from "../src/meta/git.ts";
import { capturedJsonParse } from "../src/meta/json-runtime.ts";
import { asRecord } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { dirname, join } from "../src/meta/path.ts";
import { capturedExecPath, processAnswers } from "../src/meta/process.ts";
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
  it("finds every row of the repository's answered-survivors ledger on a line of its file", () => {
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
    const solo = reportIn("report", out);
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
      `path\tlabel\tsource\tkind\treason\na.ts\t*\texport const label = (x: number) => (x > 5 ? "big" : "small");\tpresentation\tread by no test\n`,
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
    const stale = join(root, "stale.jsonl");
    const gone = { id: "a.ts:9999:> -> >=", file: "a.ts", line: 5, label: "> -> >=", killed: { t: false } };
    const goneKilled = { ...gone, id: "a.ts:9998:> -> >=", killed: { t: true } };
    writeFileSync(
      stale,
      `${readFileSync(out, "utf8")}${JSON.stringify(gone)}\n${JSON.stringify(goneKilled)}\n`,
    );
    const staleRead = reportIn("report", stale, "--survivors");
    expect([staleRead.exitCode, staleRead.stdout.toString().trim()]).toEqual([1, gone.id]);
    const ledger = join(tree, LEDGER);
    const [header = "", ...answers] = readFileSync(ledger, "utf8").split("\n");
    writeFileSync(
      ledger,
      [header, "a.ts\t*\texport const gone = 1;\tequivalent\trewritten", ...answers].join("\n"),
    );
    const lapsed = reportIn("report", out);
    expect([lapsed.exitCode, lapsed.stderr.toString().trim()]).toEqual([
      1,
      "ledger row matches no line of its file: a.ts  *  export const gone = 1;",
    ]);
    rmSync(join(tree, ".claude"), { recursive: true });

    const compared = runScript("report", out, "--old", "t");
    expect(compared.exitCode).toBe(1);
    expect(compared.stdout.toString().trim()).toBe(
      `file  ON  O-  -N  --  unread\na.ts  0  ${String(onLine(3).length)}  0  ${String(onLine(5).length)}  0`,
    );
  }, 60_000);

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
          'console.log("(fail) stdout decoy"); expect(Bun.env.EVAL_RUNNER).toBeUndefined(); expect(pick(3)).toBe(10);',
        ),
        p2: suiteFile("p2", "expect(pick(4)).toBe(10);"),
        t1: suiteFile("t1", 'console.log("error: stdout decoy"); expect(pick(5)).toBe(10);'),
        t2: suiteFile("t2", "expect(pick(1)).toBe(20);"),
        t3: suiteFile("t3", "expect(pick(6)).toBe(10);"),
      }),
    );
    const out = join(root, "batch-out.jsonl");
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
        env: { ...Bun.env, ANA_CHECK_HOST: "here", EVAL_RUNNER: "invalid-ambient" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(run.exitCode).toBe(0);
    expect(existsSync(`${out}.clone-1`)).toBe(true);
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

  it("narrows per-test probes, gates fnOnly constants, falls back on order-dependent tests, scales slots by load, and honours AbortSignal", async () => {
    const tree = join(root, "probe-narrow-tree");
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
    const hitLog = join(root, "probe-order.log");
    writeFileSync(
      join(tree, "order.test.ts"),
      `${[
        'import { appendFileSync } from "node:fs";',
        'import { expect, it } from "bun:test";',
        'import { above } from "./m.ts";',
        "let ready = false;",
        `it("setup", () => { appendFileSync(${JSON.stringify(hitLog)}, "setup\\n"); ready = true; expect(ready).toBe(true); });`,
        'it("uses above after setup", () => { expect(ready).toBe(true); expect(above(6)).toBe(true); expect(above(5)).toBe(false); });',
      ].join("\n")}\n`,
    );
    writeFileSync(
      join(tree, "tag.test.ts"),
      'import { expect, it } from "bun:test";\nimport { PUBLIC_TAG } from "./m.ts";\nit("reads public tag", () => expect(PUBLIC_TAG).toBe(1));\n',
    );
    const suites = join(root, "probe-narrow-suites.json");
    writeFileSync(suites, JSON.stringify({ order: ["order.test.ts"], tag: ["tag.test.ts"] }));
    const out = join(root, "probe-narrow.jsonl");
    const run = runScript("run", tree, "m.ts", "--out", out, "--suites", suites, "--jobs", "1");
    expect(run.exitCode).toBe(0);
    const byLine = new Map(rowsOf(out).map((r) => [r.line, r.killed]));
    expect(byLine.get(1)).toStrictEqual({ order: true, tag: false });
    expect(byLine.get(2)).toStrictEqual({ order: false, tag: true });
    expect(byLine.get(3)).toStrictEqual({ order: true, tag: false });
    expect(byLine.get(4)).toStrictEqual({ order: false, tag: false });

    expect([0, 0.25, 0.4, 0.7, 0.85, 0.95].map((b) => slotsForLoad(2, b))).toStrictEqual([6, 6, 4, 2, 1, 0]);
    const cloneSrc = join(root, "clone-src");
    mkdirSync(join(cloneSrc, "packages/ui/node_modules/pkg"), { recursive: true });
    mkdirSync(join(cloneSrc, "docs/progress"), { recursive: true });
    mkdirSync(join(cloneSrc, "sub"), { recursive: true });
    writeFileSync(join(cloneSrc, ".gitignore"), "packages/ui/node_modules/\n/docs/progress/\n");
    writeFileSync(join(cloneSrc, "packages/ui/keep.ts"), "export const kept = 1;\n");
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
    gitText(cloneSrc, "add", ".gitignore", "packages/ui/keep.ts");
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
      "base",
    );
    const baseSha = gitText(cloneSrc, "rev-parse", "HEAD");
    writeFileSync(join(cloneSrc, "packages/ui/second.ts"), "export const second = 1;\n");
    gitText(cloneSrc, "add", "packages/ui/second.ts");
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
      "second",
    );
    const headSha = gitText(cloneSrc, "rev-parse", "HEAD");
    expect(snapshotTree(cloneSrc, "clean snapshot")).toBe(headSha);
    writeFileSync(join(cloneSrc, "packages/ui/extra.ts"), "export const extra = 2;\n");
    const dirtySnap = snapshotTree(cloneSrc, "dirty snapshot");
    expect(dirtySnap).not.toBe(headSha);
    expect(gitText(cloneSrc, "rev-parse", `${dirtySnap}^`)).toBe(baseSha);
    const dirtyFiles = gitText(cloneSrc, "ls-tree", "-r", "--name-only", dirtySnap).split("\n");
    expect(dirtyFiles).toContain("packages/ui/extra.ts");
    expect(dirtyFiles).not.toContain(".env");
    const built = await workersFor(cloneSrc, {
      fleet: false,
      jobs: 1,
      local: 1,
      clones: join(root, "worker-clones"),
    });
    for (const dir of [
      ...built.workers.map((w) => w.clone),
      ...(built.baseClone === null ? [] : [built.baseClone]),
    ]) {
      expect(existsSync(join(dir, "packages/ui/keep.ts"))).toBe(true);
      expect(existsSync(join(dir, "docs/progress"))).toBe(false);
      expect(lstatSync(join(dir, "packages/ui/node_modules")).isSymbolicLink()).toBe(true);
    }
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
    const stopped = await runCaptured([capturedExecPath, "-e", "await Bun.sleep(10_000)"], {
      signal: mid.signal,
    });
    expect(stopped.exitCode).toBeNull();

    gitText(tree, "init", "-q");
    expect(gitTextInEnv(tree, { ...Bun.env }, "rev-parse", "--is-inside-work-tree")).toBe("true");
    const cap = await gitCaptured(tree, ["rev-parse", "--is-inside-work-tree"]);
    expect([cap.exitCode, cap.stdout.trim()]).toStrictEqual([0, "true"]);

    const stealPlace = { remote: "r", slots: 2 };
    const [ownerSeat, helperSeat]: [WorkerSlot, WorkerSlot] = [
      { place: stealPlace, clone: tree, away: true, sameOs: true, remoteSlot: 0 },
      { place: stealPlace, clone: tree, away: true, sameOs: true, remoteSlot: 1 },
    ];
    let ranSlow = 0;
    const remoteStub = {
      host: { name: "r", ssh: "r", tree, bun: capturedExecPath },
      write: async () => true,
      restore: async () => true,
      run: async () => {
        ranSlow += 1;
        return { said: true as const, output: "\n 0 pass\n 1 fail\n" };
      },
      close: async () => {},
    };
    ownerSeat.remoteHost = remoteStub;
    helperSeat.remoteHost = remoteStub;
    const hub = createStealHub();
    const controller = new AbortController();
    const state = {
      times: new Map<string, number | null>([["slow", 20_000]]),
      coverage: new Map(),
      pending: new Map(),
      baseWorker: null,
      unavailable: null,
    };
    const pool: StealPool = {
      place: stealPlace,
      state,
      ctx: {
        worker: ownerSeat,
        base: null,
        file: "m.ts",
        fn: "above",
        killed: { slow: null },
        yields: new Map(),
        settings: { stopAtKill: true, seconds: 10 },
        runTarget: createTargetStore(tree, verdict),
        spare: () => 1,
        burst: () => 1,
        remaining: () => 1,
        unstarted: () => 0,
        hasLiveLocal: () => true,
        mutantSource: { text: "", original: "" },
      },
      meta: {
        timings: new Map([["tag.test.ts", 20_000]]),
        staticReach: new Map(),
        spawners: new Set(),
        totalSuites: 1,
        sharedCov: new Map(),
        sharedTimes: new Map(),
        lazyDemand: new Map(),
        probeCtx: null,
      },
      slowChunks: [[["slow", ["tag.test.ts"]]]],
      fastChunks: [],
      controller,
      outcome: "survived",
      activeHelpers: 0,
      onFinish: () => {},
    };
    hub.pools.push(pool);
    let done = false;
    const livePlaces = new Set([stealPlace]);
    await Promise.all([
      helpSteal({ worker: helperSeat, place: stealPlace, hub, livePlaces, shouldContinue: () => !done }),
      drainOwnerPool(
        pool,
        hub,
        (res) => {
          if (res !== "survived") {
            pool.outcome = res;
            controller.abort();
          }
        },
        async () => {},
      ).finally(() => {
        done = true;
        hub.notify();
      }),
    ]);
    expect([pool.outcome, ranSlow, pool.slowChunks.length]).toStrictEqual(["killed", 1, 0]);
  }, 60_000);
});

const RUNNER = String.raw`#!/bin/sh
[ "$1" = test ] && [ -z "$ANA_RUNNER_ACTIVE" ] || exec "$ANA_REAL_BUN" "$@"
host=$ANA_CHECK_HOST
ran=$(grep -c "^$host " "$ANA_FAKE_LOG")
printf '%s %s %s %s\n' "$host" "$ANA_RUNNER_SPARE_HELD" "$ANA_RUNNER_WALL" "$PWD" >> "$ANA_FAKE_LOG"
case " $ANA_FAKE_DOWN " in *" $host "*) exit 255 ;; esac
case " $ANA_FAKE_BROKEN " in *" $host "*) printf '\n 0 pass\n 1 fail\n'; exit 1 ;; esac
[ "$host" != "$ANA_FAKE_FADES" ] || [ "$ran" -lt "$ANA_FAKE_FADE_AFTER" ] || exit 75
ANA_RUNNER_ACTIVE=1 exec "$ANA_REAL_BUN" "$@"
`;

describe.concurrent("the mutation oracle over check hosts", () => {
  const tree = join(root, "fleet-tree");
  mkdirSync(join(tree, "node_modules"), { recursive: true });
  writeFileSync(join(tree, "node_modules", "marker"), "");
  writeFileSync(
    join(tree, "a.ts"),
    'export const above = (x: number) => x > 1;\nexport const label = (x: number) => (x > 5 ? "big" : "small");\n',
  );
  writeFileSync(
    join(tree, "a.test.ts"),
    'import { expect, it } from "bun:test";\nimport { above } from "./a.ts";\nit("is above past its bound", () => expect([above(1), above(2)]).toEqual([false, true]));\n',
  );
  const suites = join(root, "fleet-suites.json");
  writeFileSync(suites, JSON.stringify({ t: ["a.test.ts"] }));
  const bin = join(root, "fleet-bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "bun"), RUNNER);
  chmodSync(join(bin, "bun"), 0o755);
  const host = (name: string, checks?: number) => ({
    name,
    ssh: name,
    tree: "/srv/tree",
    bun: "bun",
    checks,
  });
  const hosts = (...list: ReturnType<typeof host>[]) => JSON.stringify(list);

  const fleet = (
    name: string,
    env: Readonly<Record<string, string | undefined>>,
    extra: readonly string[] = [],
  ) => {
    const out = join(root, `${name}.jsonl`);
    const log = join(root, `${name}.log`);
    if (!existsSync(log)) writeFileSync(log, "");
    const given = { ...Bun.env, PATH: `${bin}:${Bun.env.PATH ?? ""}`, ANA_REAL_BUN: capturedExecPath };
    const strip = new Set(["ANA_CHECK_HOST", "ANA_RUNNER_ACTIVE", "ANA_RUNNER_SPARE_HELD", "ANA_HOP"]);
    const merged: Record<string, string | undefined> = Object.fromEntries(
      Object.entries({ ...given, ANA_FAKE_LOG: log, ...env }).filter(
        ([key]) => !strip.has(key) || key in env,
      ),
    );
    const run = Bun.spawnSync(
      [
        capturedExecPath,
        SCRIPT,
        "run",
        tree,
        "a.ts",
        "--out",
        out,
        "--suites",
        suites,
        "--timeout",
        "30",
        ...extra,
      ],
      {
        env: Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined)),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const rows = rowsOf(out);
    const sent = readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [place = "", spare = "", wall = "", cwd = ""] = line.split(" ");
        return { place, spare, wall, cwd };
      });
    return {
      status: run.exitCode,
      stdout: run.stdout.toString(),
      stderr: run.stderr.toString(),
      out,
      rows,
      sent,
    };
  };
  const verdicts = (rows: readonly Row[]) => Object.fromEntries(rows.map(({ id, killed }) => [id, killed]));
  const here = (() => {
    const run = fleet("fleet-here", { ANA_CHECK_HOST: "here", ANA_HOSTS: hosts(host("a")) });
    expect(run.status).toBe(0);
    expect(run.sent).toEqual([]);
    expect(existsSync(join(`${run.out}.clone-0`, "node_modules", "marker"))).toBe(true);
    return verdicts(run.rows);
  })();

  it("reads every mutant over the hosts as this machine does, sparing a host that fails the suites unmutated and one that gives no verdict", () => {
    expect(Object.values(here).map(({ t }) => t)).toContain(true);
    expect(Object.values(here).map(({ t }) => t)).toContain(false);
    const run = fleet("fleet-spread", {
      ANA_HOSTS: hosts(host("a", 2), host("b", 1), host("d", 1)),
      ANA_FAKE_BROKEN: "b",
      ANA_FAKE_DOWN: "d",
    });
    expect(run.status).toBe(0);
    expect(run.stderr).toContain("mutants run on a (2), b (1), d (1) at once");
    expect(run.stderr).toContain(
      'baseline suite "t" did not pass unmutated (failed) on b; it takes no mutants',
    );
    expect(run.stderr).toContain(
      'baseline suite "t" did not pass unmutated (no verdict) on d; it takes no mutants',
    );
    expect(verdicts(run.rows)).toStrictEqual(here);
    expect(run.rows.length).toBe(Object.keys(here).length);
    const on = (place: string) => run.sent.filter((one) => one.place === place);
    expect([on("b").length, on("d").length]).toEqual([1, 1]);
    expect(on("a").length).toBe(1 + Object.keys(here).length);
    expect(new Set(on("a").map(({ cwd }) => cwd)).size).toBe(2);
    expect(new Set(run.sent.map(({ spare, wall }) => `${spare} ${wall}`))).toStrictEqual(new Set(["1 30"]));
    for (const { cwd } of run.sent) expect(existsSync(join(cwd, "node_modules"))).toBe(false);
  }, 60_000);

  it("spreads over the listed hosts under --fleet, honours --exclude, and keeps ANA_CHECK_HOST to one place", () => {
    const env = { ANA_CHECK_HOST: "all", ANA_HOSTS: hosts(host("a", 2), host("b", 1)) };
    const pinned = fleet("fleet-pinned", env);
    const spread = fleet("fleet-flag", env, ["--fleet"]);
    const excluded = fleet("fleet-exclude", env, ["--fleet", "--exclude", "b"]);
    expect([pinned.status, spread.status, excluded.status]).toEqual([0, 0, 0]);
    expect(new Set(pinned.sent.map(({ place }) => place))).toStrictEqual(new Set(["all"]));
    expect(spread.stderr).toContain("mutants run on a (2), b (1) at once");
    expect(new Set(spread.sent.map(({ place }) => place))).toStrictEqual(new Set(["a", "b"]));
    expect(new Set(excluded.sent.map(({ place }) => place))).toStrictEqual(new Set(["a"]));
    expect([verdicts(pinned.rows), verdicts(spread.rows), verdicts(excluded.rows)]).toStrictEqual([
      here,
      here,
      here,
    ]);
  }, 60_000);

  it("puts a mutant back where its host stops answering, and the host left reads it beside one down from the start", () => {
    const run = fleet("fleet-fades", {
      ANA_HOSTS: hosts(host("a", 1), host("e", 1), host("d", 1)),
      ANA_FAKE_FADES: "e",
      ANA_FAKE_FADE_AFTER: "1",
      ANA_FAKE_DOWN: "d",
    });
    expect(run.status).toBe(0);
    expect(run.stderr).toContain('baseline suite "t" did not pass unmutated (no verdict) on d');
    expect(run.stderr).toContain("e gave no verdict, so takes no more mutants");
    expect(verdicts(run.rows)).toStrictEqual(here);
    expect(run.rows.length).toBe(Object.keys(here).length);
  }, 60_000);

  it("leaves the mutants no host read for a rerun, which reads them and no other", () => {
    const first = fleet("fleet-rerun", {
      ANA_HOSTS: hosts(host("e", 1)),
      ANA_FAKE_FADES: "e",
      ANA_FAKE_FADE_AFTER: "3",
    });
    expect(first.status).not.toBe(0);
    expect(first.rows.length).toBe(2);
    const left = Object.keys(here).length - 2;
    expect(first.stderr).toContain(
      `${String(left)} mutants left unrun, since no place gave a verdict; run again`,
    );
    const again = fleet("fleet-rerun", { ANA_HOSTS: hosts(host("e", 1)) });
    expect(again.status).toBe(0);
    expect(again.stdout).toContain(`${String(left)} mutants run, 2 held before`);
    expect(verdicts(again.rows)).toStrictEqual(here);
    expect(again.rows.length).toBe(Object.keys(here).length);
  }, 60_000);

  it("takes no mutant past --until, and a rerun reads them over shared copies it refreshes from the tree", () => {
    const shared = join(root, "fleet-shared");
    const past = new Date(Date.now() - 1000).toISOString();
    const stopped = fleet("fleet-until", { ANA_HOSTS: hosts(host("a", 1)) }, [
      "--until",
      past,
      "--clones",
      shared,
    ]);
    expect(stopped.status).not.toBe(0);
    expect(stopped.rows).toEqual([]);
    expect(stopped.stderr).toContain(
      `${String(Object.keys(here).length)} mutants left unrun at ${past}; run again`,
    );
    writeFileSync(join(`${shared}.clone-0`, "a.test.ts"), 'throw new Error("stale");\n');
    const again = fleet("fleet-until", { ANA_HOSTS: hosts(host("a", 1)) }, ["--clones", shared]);
    expect(again.status).toBe(0);
    expect(verdicts(again.rows)).toStrictEqual(here);
    expect(new Set(again.sent.map(({ cwd }) => cwd))).toStrictEqual(new Set([`${shared}.clone-0`]));
  }, 60_000);

  it("runs nothing where no host passes the suites unmutated", () => {
    const run = fleet("fleet-broken", { ANA_HOSTS: hosts(host("b", 2)), ANA_FAKE_BROKEN: "b" });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('baseline suite "t" did not pass unmutated (failed) on b');
    expect(existsSync(run.out)).toBe(false);
    expect(run.sent.length).toBe(1);
  }, 60_000);

  it("runs at the one place an explicit ANA_CHECK_HOST names, without sparing held hosts, whatever the list holds", () => {
    const run = fleet("fleet-named", {
      ANA_CHECK_HOST: "a",
      ANA_HOSTS: hosts(host("a", 1), host("b", 1)),
      ANA_FAKE_BROKEN: "b",
    });
    expect(run.status).toBe(0);
    expect(run.stderr).not.toContain("mutants run on");
    expect(verdicts(run.rows)).toStrictEqual(here);
    expect(new Set(run.sent.map(({ place, spare }) => `${place}:${spare}`))).toStrictEqual(new Set(["a:"]));
  }, 60_000);

  it("refuses a host list it cannot read, before it runs anything", () => {
    const run = fleet("fleet-unread", { ANA_HOSTS: "[{" });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("ANA_HOSTS is not JSON");
    expect(run.stderr).toContain("ANA_CHECK_HOST=here without --fleet runs every suite on this machine");
    expect(run.sent).toEqual([]);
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
    put(".gitignore", ".env\n");
    gitText(tree, "init", "-q");
    gitText(tree, "config", "user.email", "test@example.com");
    gitText(tree, "config", "user.name", "Test");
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
    expect(doneOf(state)).toStrictEqual({ commit: head, full: head });
    expect(existsSync(join(state, "clone.clone-0", "test", "z-fast-indirect.test.ts"))).toBe(true);
    expect(existsSync(join(state, "clone.clone-0", ".env"))).toBe(false);
    const noop = runNightly(tree, state);
    expect([noop.exitCode, noop.stdout.toString().includes("0 diff mutants")]).toStrictEqual([0, true]);

    put(
      "src/kernel/solve.ts",
      "export type Flag = boolean;\nexport const above = (x: number): Flag => x > 1;\nexport const below = (x: number): Flag => x < 0;\n",
    );
    put("src/extra.ts", "export const zero = (x: number) => x === 0;\n");
    put(
      "src/extra-wrap.ts",
      'import { zero } from "./extra.ts";\nexport const wrap = (x: number) => zero(x);\n',
    );
    testOf(
      "extra",
      'import { zero } from "../src/extra.ts";',
      "expect([zero(0), zero(1)]).toEqual([true, false])",
    );
    testOf("extra-indirect", 'import { wrap } from "../src/extra-wrap.ts";', "expect(wrap(0)).toBe(true)");
    const head2 = commit("diff hunk");
    const diffStem = (owner: string) => join(state, head2, `${owner}.diff-${head.slice(0, 9)}`);
    expect(runNightly(tree, state).exitCode).toBe(3);
    const solveRows = rowsOf(`${diffStem("src_kernel_solve")}.jsonl`);
    expect(
      new Set(solveRows.map(({ line, killed }) => `${String(line)} ${String(killed["literal-mention"])}`)),
    ).toStrictEqual(new Set(["3 false"]));
    expect(
      rowsOf(`${diffStem("src_extra")}.jsonl`).every(({ killed }) => Object.values(killed).includes(true)),
    ).toBe(true);
    expect(capturedJsonParse(readFileSync(`${diffStem("src_extra")}.suites.json`, "utf8"))).toStrictEqual({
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
    expect(planOf(tree, orderDir, head2, head).jobs.map(({ file }) => file)).toStrictEqual([
      "src/kernel/solve.ts",
      "src/extra.ts",
    ]);
    expect(doneOf(state)).toStrictEqual({ commit: head2, full: head });

    put("src/kernel/untested.ts", "export const orphan = (x: number) => x > 0;\n");
    const head3 = commit("untested only");
    expect(runNightly(tree, state).exitCode).toBe(3);
    expect(readFileSync(join(state, head3, "report.md"), "utf8")).toContain(
      "No nearby test: `src/kernel/untested.ts`",
    );

    put("src/extra.ts", "// comment only\nexport const zero = (x: number) => x === 0;\n");
    const head4 = commit("comment only");
    expect(runNightly(tree, state).exitCode).toBe(0);
    expect(existsSync(join(state, head4, `src_extra.diff-${head3.slice(0, 9)}.jsonl`))).toBe(false);
    expect(runNightly(tree, state, ["--diff", head]).exitCode).toBe(3);
    expect(existsSync(join(state, head4, `src_extra.diff-${head.slice(0, 9)}.jsonl`))).toBe(true);
    expect(doneOf(state)).toStrictEqual({ commit: head4, full: head });
    expect(runNightly(tree, state, ["--diff", "nonexistent-ref"]).exitCode).toBe(2);
    expect(runNightly(tree, state, ["--diff", head, "--full"]).exitCode).toBe(2);

    expect(runNightly(tree, state, ["--full"]).exitCode).toBe(3);
    expect(
      new Set(rowsOf(join(state, head4, "src_kernel_solve.jsonl")).map(({ line }) => line)),
    ).toStrictEqual(new Set([2, 3]));
    expect(doneOf(state)).toStrictEqual({ commit: head4, full: head4 });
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
    expect(runNightly(tree, join(root, "nightly-bad")).exitCode).toBe(0);

    gitText(tree, "update-ref", "refs/remotes/origin/main", head);
    gitText(tree, "checkout", "-q", "-f", "-B", "rebased", head);
    put("tools/sub/run.ts", "export const flag = (n: number) => n > 0;\n");
    testOf(
      "sub",
      'import { join } from "node:path";\nconst dir = join("tools", "sub");',
      'expect(dir).toContain("sub")',
    );
    const head5 = commit("rebased stack");
    expect(runNightly(tree, state).exitCode).toBe(3);
    const subStem = join(state, head5, `tools_sub_run.diff-${head.slice(0, 9)}`);
    expect(capturedJsonParse(readFileSync(`${subStem}.suites.json`, "utf8"))).toStrictEqual({
      sub: ["test/sub.test.ts"],
    });
    expect(readFileSync(join(state, head5, "report.md"), "utf8")).toContain(`(since ${head.slice(0, 9)})`);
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
        '  const cli = Bun.spawnSync([process.execPath, "-e", "console.log(0)"]);',
        '  expect(["tools/cross-cli.ts", "tools/plug/index.ts", cli.exitCode]).toEqual(["tools/cross-cli.ts", "tools/plug/index.ts", 0]);',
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
});
