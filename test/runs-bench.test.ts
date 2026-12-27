import DOMAINS from "../tools/runs/domains.json" with { type: "json" };
import { domainOf } from "../tools/runs/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { carriedTreeDigest } from "../src/meta/digest.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, processAnswers, runtimeProcess } from "../src/meta/process.ts";
import { dirname, join } from "../src/meta/path.ts";
import { decodeOutput, runSync } from "../src/meta/subprocess.ts";
import { benchesOf } from "../tools/runs/host-config.ts";
import { parseRolloutLog } from "../studies/harness2/runner.ts";
import {
  bench,
  defaultBenchLabel,
  heldAs,
  type Plan,
  probed,
  settingsOf,
  stepsOf,
  walk,
} from "../tools/runs/bench.ts";
import {
  CONDITION_LOCK_FILE,
  SYNCED_PROGRAMS_ONLY_MARKER,
  verifyLocalExport,
  writeConditionLock,
} from "../tools/runs/bench-contract.ts";
import {
  BARE_HARNESS_DIGEST,
  benchEligibilityOf,
  completedBenchPairs,
  conditionOf,
  JOBBENCH_CANONICAL_MAX,
  probeStore,
  readJudgedStoreSnapshot,
  selectQualifiedPair,
} from "../tools/runs/bench-store.ts";
import { append, read } from "../src/kernel/log.ts";
import { fakeHosts } from "./helpers/fake-hosts.ts";
import { containing } from "./helpers/matchers.ts";
import { lay } from "./helpers/lay.ts";
import { waitFor } from "./helpers/processes.ts";

const scratch: string[] = [];
const HOSTS = JSON.stringify([
  { name: "builder", ssh: "you@builder", tree: "~/src/anabasis", bun: "~/.bun/bin/bun" },
  { name: "bench", ssh: "you@bench", tree: "~/src/anabasis", bun: "~/.bun/bin/bun" },
]);
const RUN = "stats-fresh-opus-builder";
const DIGEST = "a".repeat(64);
function judgedWriter(store: string) {
  return (arm: string, task: string, runtime?: string, condition: JsonObject = {}, at = store) => {
    mkdirSync(join(at, "judged", arm), { recursive: true });
    const isBase = arm.startsWith("base-");
    const isStarter = arm.startsWith("starter-");
    const key = task.replace("/", "__");
    writeFileSync(
      join(at, "judged", arm, `${key}.json`),
      `${JSON.stringify({
        arm,
        task,
        label: `${arm}__${key}`,
        harness: isBase || isStarter ? BARE_HARNESS_DIGEST : DIGEST,
        points: (isBase || isStarter ? 5 : 8) + (task === "g/task2" ? 1 : 0),
        total: 10,
        solveUsd: 1,
        judgeUsd: 1,
        cut: [],
        peeked: [],
        delivered: true,
        build: { of: isBase ? "base" : isStarter ? "starter" : "jobstat-run", usd: 0 },
        runtime,
        ...condition,
      })}\n`,
    );
  };
}

const STATS = {
  name: "statbench",
  host: "bench",
  store: "bench/store",
  sitting: "bin/sitting.sh",
  packs: ["stats"],
};
const benches = (...list: readonly Partial<typeof STATS>[]) => ({
  ANA_HOSTS: HOSTS,
  EVAL_RUNNER: JSON.stringify(list),
});
const ENV = benches(STATS);

const planOf = (over: Partial<Plan> = {}): Plan => ({
  run: RUN,
  label: "ref-a1",
  harness: DIGEST,
  login: "2",
  holder: { name: "builder", ssh: "you@builder", tree: "~/src/anabasis", bun: "~/.bun/bin/bun" },
  tree: "/home/you/control",
  bun: "bun",
  ...settingsOf(RUN, ENV),
  place: "linux-x64",
  python: "3.12",
  held: null,
  wait: false,
  baseline: "base",
  judged: "",
  ...over,
});

const said = (plan: Plan) => stepsOf(plan).map(({ says }) => says);
const text = (plan: Plan) => stepsOf(plan).map(({ command }) => command.join(" "));
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

describe("runs bench", () => {
  test("a run's pack chooses its benchmark, and a choice the list leaves open refuses before any machine is asked", () => {
    expect(settingsOf(RUN, ENV)).toMatchObject({ bench: "statbench", runner: { name: "bench" } });
    const { host: _, ...local } = STATS;
    expect(settingsOf(RUN, benches(local)).runner).toBeUndefined();
    expect(() => settingsOf("other-fresh-opus-builder", ENV)).toThrow(/no benchmark reads pack other/u);
    expect(settingsOf("stats-v2-fresh-opus-builder", ENV).bench).toBe("statbench");
    for (const [domain, { pack }] of Object.entries(DOMAINS)) {
      const run = `${pack}-fresh-opus-builder`;
      expect(domainOf(run)).toBe(domain);
      expect(settingsOf(run, benches({ ...STATS, packs: [domain] })).bench).toBe("statbench");
    }
    expect(() => settingsOf("statsx-fresh-opus-builder", ENV)).toThrow(/no benchmark reads pack statsx/u);
    const two = benches(STATS, { ...STATS, name: "second", packs: ["stats", "other"] });
    expect(() => settingsOf(RUN, two)).toThrow(/statbench, second read it; name one with --bench/u);
    expect(settingsOf(RUN, two, "second").bench).toBe("second");
    expect(() => settingsOf(RUN, { ANA_HOSTS: HOSTS, ABLATION_HOST: "bench" })).toThrow(/no benchmark/u);
  });

  test("a benchmark entry without its store, its sitting or a host the list holds is refused", () => {
    const { store: _, ...storeless } = STATS;
    expect(() => benchesOf(benches(storeless))).toThrow(/needs a safe name, a store and a sitting command/u);
    expect(() => benchesOf(benches({ ...STATS, packs: [] }))).toThrow(/statbench: packs takes/u);
    expect(() => benchesOf(benches(STATS, STATS))).toThrow(/repeats statbench/u);
    expect(() => benchesOf(benches({ ...STATS, host: "nowhere" }))).toThrow(/no host nowhere/u);
    expect(benchesOf({})).toEqual([]);
    const { host: _host, ...local } = { ...STATS, name: "local" };
    const kept = benchesOf({ ...benches(STATS, local), ANA_HOP: "1" });
    expect(kept.map(({ name, host }) => [name, host])).toEqual([["local", undefined]]);
  });

  test("the machine is asked first, and nothing is spent before both dry runs", () => {
    const steps = text(planOf());
    expect(said(planOf())).toEqual([
      "the benchmark's machine is idle",
      "export ref-a1 for linux-x64 on builder",
      "carry ref-a1 into the store on bench",
      "clear the export's stage",
      "verify ref-a1 tree on bench",
      "dry run of ref-a1",
      "dry run of base-ref-a1",
      "roll ref-a1, then base-ref-a1, on login 2",
    ]);
    expect(steps.map((step) => step.includes("--yes"))).toEqual([
      ...Array.from({ length: 7 }, () => false),
      true,
    ]);
    expect(steps[1]).toContain("you@builder");
    expect(steps[1]).toContain(String.raw`--arm '\''pi:stats-fresh-opus-builder'\''`);
    expect(steps[1]).toContain(String.raw`--for '\''linux-x64'\'' --python '\''3.12'\''`);
    expect(steps[4]).toContain("studies/harness2/score.ts provision");
    expect(steps[5]).toContain(String.raw`--arm '\''pi:stats-fresh-opus-builder'\''`);
    expect(steps[5]).toContain("--max-usd");
    expect(steps[5]).toContain("--peer");
    expect(steps[6]).toContain(String.raw`--arm '\''pi:base'\''`);
    expect(steps[7]).toContain("you@bench");
    expect(steps[7]).toContain(`pi:${RUN}`);
    expect(steps[7]).toContain("pi:base");
    expect([
      conditionOf({}),
      conditionOf({ runtime: "pi", solver: "opus", effort: "high" }),
      conditionOf({ judgeEffort: "low" }),
      conditionOf({
        runtime: "pi-durable",
        solver: "openrouter/qwen/qwen3-coder",
        effort: "high",
        externalWebSearch: true,
      }),
      conditionOf({ runtime: "pi-durable", judgeModel: "claude/claude-haiku-4-5" }),
      conditionOf({ runtime: "pi-durable", judgeModel: "claude/claude-haiku-4-5", judgeEffort: "low" }),
    ]).toEqual([
      "claude-code",
      "pi (opus@high)",
      "claude-code, judged at low",
      "pi-durable (openrouter/qwen/qwen3-coder@high)+web",
      "pi-durable, judged by claude/claude-haiku-4-5",
      "pi-durable, judged by claude/claude-haiku-4-5@low",
    ]);
    const low = text(planOf({ judged: " --judge-effort low" }));
    expect(low.map((step) => (step.match(/--judge-effort low/gu) ?? []).length)).toEqual([
      0, 0, 0, 0, 0, 1, 1, 2,
    ]);
    const codex = text(planOf({ solveFlags: " --solver 'openai-codex/gpt-6.2-sol' --effort 'xhigh'" }));
    expect(
      codex.map(
        (step) =>
          (step.match(/--solver [^ ]*openai-codex\/gpt-6\.2-sol[^ ]* --effort [^ ]*xhigh/gu) ?? []).length,
      ),
    ).toEqual([0, 0, 0, 0, 0, 1, 1, 2]);
    expect(steps.every((step) => !step.includes("--solver"))).toBe(true);
    const withTasks = text(planOf({ tasks: ["g/task1", "g/task2"] }));
    expect(withTasks[5]).toContain("ANA_TASKS=");
    expect(withTasks[5]).toContain("g/task1,g/task2");
    expect(withTasks[5]).not.toContain("--tasks");
    expect(withTasks[6]).toContain("ANA_TASKS=");
    expect(withTasks[6]).not.toContain("--tasks");
    expect(said(planOf({ tasks: ["g/task1", "g/task2"] })).slice(6)).toEqual([
      "dry run of base-ref-a1",
      "have the Solver try every tool of ref-a1 on bench",
      "roll ref-a1, then base-ref-a1, on login 2",
    ]);
    expect(withTasks[7]).toContain("--exercise --yes");
    expect(withTasks[7]).toContain("g/task1");
    expect(withTasks[7]).not.toContain("g/task2");
    expect(withTasks[8]).not.toContain("--exercise");
  });

  test("the plain half follows on work that was marked, and on neither an empty first half nor a stop", async () => {
    const cases = [
      { code: 0, marks: 1, ran: ["ref-a1", "base-ref-a1"] },
      { code: 1, marks: 1, ran: ["ref-a1", "base-ref-a1"] },
      { code: 1, marks: 0, ran: ["ref-a1"] },
      { code: 143, marks: 1, ran: ["ref-a1"] },
    ];
    await Promise.all(
      cases.map(async ({ code, marks, ran }) => {
        const store = mkdtempSync(join(tmpdir(), "ana-bench-halves-"));
        scratch.push(store);
        const sitting = join(store, "sitting.sh");
        writeFileSync(
          sitting,
          `echo "$3" >> '${store}/ran'\n[ "$3" = ref-a1 ] || exit 0\nmkdir -p '${store}/judged/ref-a1'\n[ ${String(marks)} = 0 ] || echo {} > '${store}/judged/ref-a1/g__task1.json'\nexit ${String(code)}\n`,
        );
        const plan = planOf({ runner: undefined, store: `'${store}'`, sitting: `sh '${sitting}'` });
        const roll = stepsOf(plan).at(-1)?.command ?? [];
        const line = decodeOutput(runSync([...roll]).stdout);
        const pid = Number(/process (\d+)/u.exec(line)?.[1]);
        await waitFor(() => !processAnswers(pid));
        expect(readFileSync(join(store, "ran"), "utf8").trim().split("\n")).toEqual(ran);
      }),
    );
  });

  test("native pi supports starter fallback and refuses unknown baseline names", async () => {
    const starterSteps = text(planOf({ label: "pi-ref-a1", baseline: "starter" }));
    expect(starterSteps[6]).toContain(String.raw`--arm '\''pi:starter'\''`);
    expect(starterSteps[7]).toContain("starter-pi-ref-a1");

    await expect(bench([RUN, "--baseline", "other"])).rejects.toThrow(/--baseline takes base or starter/u);
  });

  test("a read that waits looks again while an arm holds the machine, and one that does not refuses", () => {
    const [waits] = text(planOf({ wait: true }));
    const [refuses] = text(planOf());
    expect(waits).toContain("while out=");
    expect(waits).toContain("do sleep 300; done");
    expect(refuses).toContain("exit 1");
    expect(said(planOf({ wait: true })).slice(1)).toEqual(said(planOf()).slice(1));
  });

  test("a failed dry run starts nothing", async () => {
    const ran: string[] = [];
    const failing = walk(stepsOf(planOf()), (command) => {
      const words = command.join(" ");
      ran.push(words);
      return Promise.resolve(words.includes("--dry-run") ? 1 : 0);
    });
    await expect(failing).rejects.toThrow("dry run of ref-a1: exit 1; none of the 2 steps after it ran");
    expect(ran).toHaveLength(6);
    expect(ran.some((words) => words.includes("--yes"))).toBe(false);
  });

  test("jobbench scores compatible archives and refuses substituted baselines", async () => {
    const store = mkdtempSync(join(tmpdir(), "ana-jobbench-"));
    scratch.push(store);
    const put = judgedWriter(store);
    const legacy = "26cefa2d376237cb521a8a312989495ed972ebc1fba098bc906a8a13ff14fc7f";
    const other = "b".repeat(64);
    const archives = [
      ["base", "claude-code", "archive/base", {}, true],
      ["base", "claude-code", "base", {}, true],
      ["base", "claude-code", "archive/base", { portableHarness: other }, false],
      ["base", "claude-code", "archive/candidate", {}, false],
      ["starter", "claude-code", "", {}, true],
      ["starter", "claude-code", other, {}, true],
      ["starter", "claude-code", other, { portableHarness: DIGEST }, false],
      ["starter", "claude-code", "base", {}, false],
      ["starter", "pi-durable", legacy, {}, true],
      ["starter", "pi-durable", other, {}, false],
      ["starter", "pi-durable", BARE_HARNESS_DIGEST, {}, true],
      ["starter", "pi-durable", BARE_HARNESS_DIGEST, { rubricHash: other, portableHarness: other }, false],
      ["starter", "pi-durable", legacy, { rubricHash: other }, false],
      ["starter", "pi-durable", BARE_HARNESS_DIGEST, { rubricHash: other }, true],
      ["starter", "pi-durable", BARE_HARNESS_DIGEST, { portableHarness: other }, false],
      ["starter", "pi-durable", other, { portableHarness: BARE_HARNESS_DIGEST, rubricHash: other }, false],
      ["starter", "pi-durable", BARE_HARNESS_DIGEST, { build: { of: "run", usd: 0 } }, false],
      ["starter", "pi-durable", BARE_HARNESS_DIGEST, { build: { of: "base", usd: 0 } }, false],
    ] as const;
    for (const [i, [tier, runtime, harness, fields]] of archives.entries()) {
      const arm = `archive-${String(i)}`;
      for (const [task, total] of JOBBENCH_CANONICAL_MAX) {
        put(arm, task, runtime, { total });
        put(`${tier}-${arm}`, task, runtime, {
          total,
          harness,
          ...(task === "statisticians/task3" ? fields : {}),
        });
      }
    }
    const given = runtimeProcess.env.EVAL_RUNNER;
    runtimeProcess.env.EVAL_RUNNER = JSON.stringify([{ ...STATS, name: "jobbench", host: "here", store }]);
    try {
      await bench(["--bench", "jobbench", "--store", store]);
    } finally {
      if (given === undefined) delete runtimeProcess.env.EVAL_RUNNER;
      else runtimeProcess.env.EVAL_RUNNER = given;
    }
    for (const [i, archive] of archives.entries()) {
      const [tier] = archive;
      const accepted = archive[4];
      const arm = `archive-${String(i)}`;
      const file = join(store, "scored", `${arm}.txt`);
      expect(existsSync(file), arm).toBe(accepted);
      if (accepted) {
        const table = readFileSync(file, "utf8");
        expect(table).toStartWith("all 8\n");
        expect(table).toContain(`${tier}-${arm} `);
        expect(table).toContain("score 64/518");
        expect(table).toContain("score 40/518");
      }
    }
  });

  test("completedBenchPairs pairs base- and starter- baselines by exact tasks until a store scoring covers them", async () => {
    const store = mkdtempSync(join(tmpdir(), "ana-bench-scores-"));
    scratch.push(store);
    const put = judgedWriter(store);
    put("ref-a1", "g/task1");
    put("starter-ref-a1", "g/task1");
    put("starter-ref-a1", "g/task2");
    const instrument = { rubricHash: "a".repeat(64), judgeHash: "b".repeat(64) };
    put("pi-a2", "g/task1", "pi-durable", instrument);
    const defaults = {
      solver: "claude/claude-opus-5-5",
      effort: "high",
      judgeModel: "claude/claude-opus-5-5",
      judgeEffort: "medium",
    };
    const pair = ["pi-a2", "base-pi-a2"];
    for (const arm of pair) put(arm, "g/task2", "pi-durable", { ...defaults, ...instrument });
    for (const change of [
      { solver: "other" },
      { effort: "low" },
      { judgeModel: "other" },
      { judgeEffort: "low" },
      { rubricHash: "c".repeat(64) },
      { judgeHash: "d".repeat(64) },
      { arm: "pi-a2" },
      { points: "1" },
      { points: 0, total: 0 },
      { build: { of: "another-build" } },
    ]) {
      put("base-pi-a2", "g/task1", "pi-durable", { ...defaults, ...instrument, ...change });
      await bench(["--store", store]);
      expect(existsSync(join(store, "scored", "pi-a2.txt"))).toBe(false);
      expect(selectQualifiedPair(store, [DIGEST], { arm: "pi-a2" })).toBeNull();
    }
    for (const arm of pair) rmSync(join(store, "judged", arm, "g__task2.json"));
    put("base-pi-a2", "g/task1", "pi-durable", { ...defaults, ...instrument });
    expect(selectQualifiedPair(store, [DIGEST], { arm: "pi-a2" })?.baselineArm).toBe("base-pi-a2");
    expect(selectQualifiedPair(store, ["0".repeat(64)], { arm: "pi-a2" })).toBeNull();
    mkdirSync(join(store, "trees", "pi-a2"), { recursive: true });
    expect(selectQualifiedPair(store, [DIGEST], { arm: "pi-a2" })).toBeNull();
    rmSync(join(store, "trees"), { recursive: true });
    put("pi-mixed", "g/task1", "pi-durable");
    put("starter-pi-mixed", "g/task1", "claude-code");
    put("pi-self-mixed", "g/task1", "pi-durable");
    put("pi-self-mixed", "g/task2", "claude-code");
    put("base-pi-self-mixed", "g/task1", "pi-durable");
    put("base-pi-self-mixed", "g/task2", "claude-code");
    put("pi-low", "g/task1", "pi-durable", { judgeEffort: "low" });
    put("base-pi-low", "g/task1", "pi-durable");
    expect(completedBenchPairs(store)).toEqual([{ label: "pi-a2", baseline: "base-pi-a2" }]);
    put("base-pi-low", "g/task1", "pi-durable", { judgeEffort: "low" });
    expect(completedBenchPairs(store)).toEqual([
      { label: "pi-a2", baseline: "base-pi-a2" },
      { label: "pi-low", baseline: "base-pi-low" },
    ]);
    rmSync(join(store, "judged", "pi-low"), { recursive: true, force: true });
    await bench(["--store", store]);
    const scored = join(store, "scored", "pi-a2.txt");
    const single = readFileSync(scored, "utf8");
    expect(single).toStartWith("all 1\n");
    expect(single).toMatch(/^ +pi-a2 +score 8\/10 /mu);
    expect(single).toMatch(/^ +base-pi-a2 +score 5\/10 /mu);
    writeConditionLock(store, "starter-ref-a1", {
      arm: "starter-ref-a1",
      runtime: "claude-code",
      mode: "claude",
      harness: BARE_HARNESS_DIGEST,
      judgeEffort: "medium",
    });
    const tasks = ["g/task1", "g/task2"];
    for (const task of tasks) put("ref-a1", task, "claude-code", { harness: BARE_HARNESS_DIGEST });
    await bench(["--store", store]);
    expect(existsSync(join(store, "scored", "ref-a1.txt"))).toBe(false);
    for (const task of tasks) put("ref-a1", task);
    expect(completedBenchPairs(store)).toEqual([{ label: "ref-a1", baseline: "starter-ref-a1" }]);
    put("pi-a2", "g/task2", "pi-durable");
    put("base-pi-a2", "g/task2", "pi-durable");
    lay(store, { "judged/corrupt-arm/g__task1.json": "{not-json" });
    expect(completedBenchPairs(store)).toEqual([
      { label: "pi-a2", baseline: "base-pi-a2" },
      { label: "ref-a1", baseline: "starter-ref-a1" },
    ]);
    const elsewhere = mkdtempSync(join(tmpdir(), "ana-bench-elsewhere-"));
    scratch.push(elsewhere);
    for (const arm of ["ref-b1", "starter-ref-b1"]) put(arm, "g/task1", undefined, {}, elsewhere);
    const local = (name: string, at: string) => ({ ...STATS, name, host: "here", store: at });
    const given = runtimeProcess.env.EVAL_RUNNER;
    runtimeProcess.env.EVAL_RUNNER = JSON.stringify([local("own", store), local("elsewhere", elsewhere)]);
    try {
      await bench(["--bench", "own"]);
    } finally {
      if (given === undefined) delete runtimeProcess.env.EVAL_RUNNER;
      else runtimeProcess.env.EVAL_RUNNER = given;
    }
    expect(completedBenchPairs(store)).toEqual([]);
    expect(completedBenchPairs(elsewhere)).toEqual([{ label: "ref-b1", baseline: "starter-ref-b1" }]);
    const expanded = readFileSync(scored, "utf8");
    expect(expanded).toStartWith("all 2\n");
    expect(expanded).toMatch(/^ +pi-a2 +score 17\/20 /mu);
    expect(expanded).toMatch(/^ +base-pi-a2 +score 11\/20 /mu);
    expect(readFileSync(join(store, "scored", "ref-a1.txt"), "utf8")).toStartWith("all 2\n");
    await expect(bench(["--bench", "no-such-bench"])).rejects.toThrow("no benchmark no-such-bench");
  });

  test("heldAs deduplicates native pi trees, probes via bench-store.ts, and enforces blinding, scientific spend, cut binding, and retained eligibility", () => {
    expect(probed({ sitting: "bin/sitting.sh", store: "bench/store" })).toContain(
      "tools/runs/bench-store.ts probe",
    );
    const storeDir = mkdtempSync(join(tmpdir(), "ana-bench-hardening-"));
    scratch.push(storeDir);
    lay(storeDir, {
      ".harness2-logs/hevo_g_task1_lbl_20261214_120000.log":
        "[12:00:01] attempt 1: rc=0 result=success turns=1 tools=1 cost_usd=1.25e-2\n[12:00:02] output -> /tmp/out\n",
    });
    expect(parseRolloutLog(storeDir, "g/task1", "lbl")).toMatchObject({
      usd: 0.0125,
      costValid: true,
      ran: true,
    });
    writeFileSync(
      join(storeDir, ".harness2-logs", "hevo_g_task1_bad_20261214_120000.log"),
      "[12:00:01] attempt 1: rc=0 result=success turns=1 tools=1 cost_usd=-0.5\n[12:00:02] output -> /tmp/out\n",
    );
    expect(parseRolloutLog(storeDir, "g/task1", "bad").costValid).toBe(false);
    lay(storeDir, {
      "comparisons/c1/terms.json": JSON.stringify({
        id: "c1",
        confirm: true,
        sides: ["x111111r1"],
        tasks: ["g/task1"],
      }),
    });
    for (const side of ["x111111r1", "x111111r1-c300000-j1"]) {
      mkdirSync(join(storeDir, "judged", side), { recursive: true });
      writeFileSync(
        join(storeDir, "judged", side, "g__task1.json"),
        JSON.stringify({
          arm: side,
          task: "g/task1",
          label: `${side}__g__task1`,
          points: 9,
          total: 10,
          cut: [],
          peeked: [],
          delivered: true,
        }),
      );
    }
    const snap = readJudgedStoreSnapshot(storeDir);
    expect(snap.records).toHaveLength(0);
    expect(snap.withheldArms).toEqual(["x111111r1", "x111111r1-c300000-j1"]);
    mkdirSync(join(storeDir, "judged", "open-arm"), { recursive: true });
    mkdirSync(join(storeDir, "dataset", "g", "task1", "eval_result", "eval_open-arm__g__task1"), {
      recursive: true,
    });
    lay(storeDir, {
      "dataset/g/task1/eval_result/eval_open-arm__g__task1/claude-opus-5-5_judge.json.meta.json":
        JSON.stringify({ cut: [{ file: "big.csv", chars: 250_000 }], peeked: [] }),
      "judged/open-arm/g__task1.json": JSON.stringify({
        arm: "open-arm",
        task: "g/task1",
        label: "open-arm__g__task1",
        harness: DIGEST,
        points: 8,
        total: 10,
        cut: [],
        peeked: [],
        delivered: true,
        solveUsd: 1,
        judgeUsd: 1,
      }),
    });
    const snap2 = readJudgedStoreSnapshot(storeDir);
    expect(snap2.byArm.get("open-arm")?.[0]?.provenanceFaults).toContain("judge meta cut mismatch");
    const open = {
      arm: "open-arm",
      harness: DIGEST,
      mode: "pi",
      runtime: "pi-durable",
      judgeEffort: "medium",
    } as const;
    writeConditionLock(storeDir, "open-arm", open);
    expect(() => writeConditionLock(storeDir, "open-arm", { ...open, harness: "b".repeat(64) })).toThrow(
      /condition lock mismatch/u,
    );
    expect(() => writeConditionLock(storeDir, "open-arm", { ...open, externalWebSearch: true })).toThrow(
      /condition lock mismatch on 'externalWebSearch'/u,
    );
    expect(writeConditionLock(storeDir, "open-arm", { ...open, rubrics: { t: "h" } }).rubrics).toEqual({
      t: "h",
    });
    const openLock = join(storeDir, "judged", "open-arm", CONDITION_LOCK_FILE);
    for (const broken of [{ harness: 1 }, { mode: "codex" }, { runtime: 1 }]) {
      writeFileSync(openLock, JSON.stringify({ ...open, ...broken }));
      expect(() => writeConditionLock(storeDir, "open-arm", open)).toThrow(/corrupt \.condition\.json/u);
    }
    writeFileSync(openLock, JSON.stringify(open));
    expect(probeStore(storeDir).blindSides).toEqual({ x111111r1: "c1" });
    for (const source of ["opening", "comparison", "promotion", "none"]) {
      const log = join(storeDir, `${source}.jsonl`);
      append(log, "campaign.opened", { starter: source === "opening" ? "s" : "" });
      append(log, "comparison.started", source === "comparison" ? { starter: "s" } : {});
      append(log, "harness.promoted", { harness: "h1", from: source === "promotion" ? "s" : "" });
      if (source === "comparison") {
        append(log, "comparison.reported", {
          session: "confirmation",
          old: "h1",
          fresh: "s",
          reading: "no-step",
          level: 0.02,
          scored: { differences: [-1, -1, -1, -1, -1, -1] },
        });
      }
      append(log, "harness.promoted", { harness: "h2", from: "h1" });
      append(log, "harness.reverted", { harness: "h1", from: "h2" });
      const reverted = read(log);
      expect(benchEligibilityOf(reverted, 1).eligible).toBe(source === "comparison");
      expect(benchEligibilityOf(reverted, 2)).toMatchObject({ retained: ["h1"], eligible: false });
      append(log, "harness.reverted", { harness: "s", from: "h1" });
      expect(benchEligibilityOf(read(log), 1).retained).toEqual([]);
      append(log, "harness.reverted", { harness: "h2", from: "s" });
      expect(benchEligibilityOf(read(log), 1).retained).toEqual(["h2"]);
      append(log, "harness.reverted", { harness: "unknown", from: "h2" });
      expect(benchEligibilityOf(read(log), 1)).toMatchObject({ retained: [], eligible: false });
      for (const harness of ["h4", "h5", "h6"]) append(log, "harness.promoted", { harness });
      append(log, "harness.reverted", { harness: "h5", from: "h6" });
      expect(benchEligibilityOf(read(log), 1).retained).toEqual(["h4", "h5"]);
    }
    const store = new Map([
      ["aaaaaaaa", DIGEST],
      ["pi-aaaaaaaa", DIGEST],
    ]);
    const modes = new Map<string, "claude" | "pi">([["pi-aaaaaaaa", "pi"]]);
    expect(heldAs(store, DIGEST, "pi-other", { modes })).toEqual({
      again: ["pi-aaaaaaaa"],
      held: null,
      legacy: ["aaaaaaaa"],
    });
    expect(heldAs(new Map([["aaaaaaaa", DIGEST]]), DIGEST, "pi-aaaaaaaa")).toEqual({
      again: [],
      held: null,
      legacy: ["aaaaaaaa"],
    });
    expect(heldAs(store, DIGEST, "pi-aaaaaaaa", { modes })).toEqual({
      again: [],
      held: DIGEST,
      legacy: ["aaaaaaaa"],
    });
    expect(() => heldAs(store, DIGEST, "aaaaaaaa", { modes })).toThrow("legacy claude export");
    expect(defaultBenchLabel(DIGEST)).toBe("pi-aaaaaaaa");
    expect(defaultBenchLabel(`programs-of:${DIGEST}`)).toBe("pi-programs-aaaaaaaa");
    expect(defaultBenchLabel("B")).toBe("");
    const OTHER = "b".repeat(64);
    const progStore = new Map([["pi-programs-aaaaaaaa", "c".repeat(64)]]);
    const progModes = new Map<string, "claude" | "pi">([["pi-programs-aaaaaaaa", "pi"]]);
    const progMap = new Map([["pi-programs-aaaaaaaa", DIGEST]]);
    expect(
      heldAs(progStore, `programs-of:${DIGEST}`, "pi-programs-other", {
        modes: progModes,
        programsOf: progMap,
      }),
    ).toEqual({ again: ["pi-programs-aaaaaaaa"], held: null, legacy: [] });
    expect(() =>
      heldAs(progStore, `programs-of:${OTHER}`, "pi-programs-aaaaaaaa", {
        modes: progModes,
        programsOf: progMap,
      }),
    ).toThrow(/not programs-of:bbbbbbbb/u);
    expect(() =>
      heldAs(store, "programs-of:B", "pi-aaaaaaaa", { as: "pi-aaaaaaaa", modes, programsOf: progMap }),
    ).toThrow(/not programs-of:B/u);
    expect(() => heldAs(store, "programs-of:B", "pi-aaaaaaaa", { as: "pi-aaaaaaaa", modes })).toThrow(
      /not programs-of:B/u,
    );
    expect(() =>
      heldAs(progStore, "B", "pi-programs-aaaaaaaa", {
        as: "pi-programs-aaaaaaaa",
        modes: progModes,
        programsOf: progMap,
      }),
    ).toThrow(/for programs-of:aaaaaaaa, not B/u);
    expect(
      heldAs(progStore, "programs-of:B", "pi-programs-aaaaaaaa", {
        as: "pi-programs-aaaaaaaa",
        modes: progModes,
        programsOf: progMap,
      }),
    ).toEqual({ again: [], held: "c".repeat(64), legacy: [] });
  });

  test("handles synced partial exports, tabled completion re-read guard, archived log.jsonl build.of, and refusal-after-no-answer logs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-opus-regressions-"));
    scratch.push(dir);
    const armTree = join(dir, "trees", "pi-cand");
    lay(armTree, {
      "harness/.toolchain/bin": null,
      "export.json": JSON.stringify({ harness: DIGEST, mode: "pi", exportDigest: "d".repeat(64) }),
    });
    expect(verifyLocalExport(dir, "pi-cand", DIGEST, "d".repeat(64))).not.toBeNull();
    writeFileSync(join(dir, "trees", SYNCED_PROGRAMS_ONLY_MARKER), "1\n");
    expect(verifyLocalExport(dir, "pi-cand", DIGEST, "d".repeat(64))).toBeNull();
    expect(verifyLocalExport(dir, "pi-cand", DIGEST, "e".repeat(64))).not.toBeNull();
    symlinkSync(armTree, join(dir, "trees", "pi-linked"));
    expect(verifyLocalExport(dir, "pi-linked", DIGEST)).toBe("tree dir is symlink/escaping");

    const logDir = join(dir, "dataset", ".harness2-logs");
    lay(logDir, {
      "hevo_task1_arm__stat__task1_20261214_120000.log": [
        "[12:00:01] attempt 1: rc=0 result=no-answer turns=2 tools=1 cost_usd=1.0000",
        "[12:00:02] attempt 2: rc=1 result=refused turns=0 tools=0 cost_usd=0.0000",
        "[12:00:03] NO OUTPUT for stat/task1 (arm__stat__task1)",
      ].join("\n"),
    });
    expect(parseRolloutLog(join(dir, "dataset"), "stat/task1", "arm__stat__task1").ran).toBe(false);
    writeFileSync(
      join(logDir, "hevo_stat_task1_killed__stat__task1_20261214_120500.log"),
      "[12:05:00] run stat/task1 (killed__stat__task1) attempt 1 -> /tmp/traj.jsonl\n",
    );
    expect(parseRolloutLog(join(dir, "dataset"), "stat/task1", "killed__stat__task1").costValid).toBe(false);

    const extTree = join(dir, "external-tree");
    lay(extTree, { "harness/agent/tools-spec.json": '{"presets":["bash"],"tools":[]}\n' });
    const extDigest = carriedTreeDigest(join(extTree, "harness"));
    writeFileSync(
      join(extTree, "export.json"),
      JSON.stringify({ harness: DIGEST, mode: "pi", exportDigest: extDigest }),
    );
    expect(verifyLocalExport(dir, "ext-arm", DIGEST, extDigest)).not.toBeNull();
    expect(verifyLocalExport(dir, "ext-arm", DIGEST, extDigest, extTree)).toBeNull();
    expect(verifyLocalExport(dir, "ext-arm", DIGEST, "e".repeat(64), extTree)).not.toBeNull();

    const baseTree = join(dir, "trees", "base-pi-cand");
    lay(baseTree, {
      "harness/.toolchain/bin": null,
      "export.json": JSON.stringify({
        harness: BARE_HARNESS_DIGEST,
        mode: "pi",
        exportDigest: "f".repeat(64),
      }),
    });
    const judgeHash = "e".repeat(64);
    const rubricHash = "f".repeat(64);
    const writeJudged = (arm: string, harness: string, ofValue: string) => {
      mkdirSync(join(dir, "judged", arm), { recursive: true });
      writeFileSync(
        join(dir, "judged", arm, "stat__task1.json"),
        JSON.stringify({
          arm,
          harness,
          task: "stat/task1",
          label: `${arm}__stat__task1`,
          ...(arm === "pi-cand" ? { judgeHash, rubricHash } : {}),
          delivered: true,
          points: arm === "pi-cand" ? 14 : 10,
          total: 20,
          solveUsd: 1,
          judgeUsd: 0.5,
          cut: [],
          peeked: [],
          runtime: "pi-durable",
          build: { of: ofValue, usd: 0 },
        }),
      );
      return writeConditionLock(dir, arm, {
        arm,
        harness,
        mode: "pi",
        runtime: "pi-durable",
        judgeEffort: "medium",
        ...(arm === "pi-cand" ? { judgeHash, rubrics: { "stat/task1": rubricHash } } : {}),
        exportDigest: arm === "pi-cand" ? "d".repeat(64) : "f".repeat(64),
      });
    };
    writeJudged("base-pi-cand", BARE_HARNESS_DIGEST, "base");
    for (const origin of ["sweep run", "./log.jsonl", "starter"]) {
      writeJudged("pi-cand", DIGEST, origin);
      expect(readJudgedStoreSnapshot(dir).byArm.get("pi-cand")?.[0]?.campaign).toBeNull();
      if (origin === "starter") expect(completedBenchPairs(dir)).toEqual([]);
    }
    const lock = writeJudged("pi-cand", DIGEST, "/archive/jobstat-archived-run/log.jsonl");
    const snap = readJudgedStoreSnapshot(dir);
    expect(snap.byArm.get("base-pi-cand")?.[0]?.campaign).toBeNull();
    expect(snap.byArm.get("pi-cand")?.[0]?.campaign).toBe("jobstat-archived-run");
    expect(selectQualifiedPair(dir, [DIGEST], { expectedCampaign: "jobstat-archived-run" })?.arm).toBe(
      "pi-cand",
    );
    expect(selectQualifiedPair(dir, [DIGEST], { expectedCampaign: "other" })).toBeNull();
    expect(completedBenchPairs(dir)).toEqual([{ label: "pi-cand", baseline: "base-pi-cand" }]);
    const scored = join(dir, "scored", "pi-cand.txt");
    const lockFile = join(dir, "judged", lock.arm, CONDITION_LOCK_FILE);
    for (const change of [
      { arm: "other" },
      { runtime: "claude-code" },
      { harness: BARE_HARNESS_DIGEST },
      { judgeHash: "b".repeat(64) },
      { rubrics: { "stat/task1": "c".repeat(64) } },
    ]) {
      writeFileSync(lockFile, JSON.stringify({ ...lock, ...change }));
      await bench(["--store", dir]);
      expect(existsSync(scored)).toBe(false);
    }
    const evalDir = join(dir, "dataset", "stat", "task1", "eval_result", "eval_pi-cand__stat__task1");
    lay(evalDir, {
      "claude-opus-5-5_judge.json": JSON.stringify({
        rubrics: [{ result: { criteria_passed: 3, criteria_count: 5 } }],
      }),
    });
    writeFileSync(lockFile, JSON.stringify(lock));
    await bench(["--store", dir]);
    const table = readFileSync(scored, "utf8");
    expect(table).toStartWith("all 1\n");
    expect(table).toMatch(/^ +pi-cand +score 14\/20 .* criteria 3\/5 /mu);
    expect(table).toMatch(/^ +base-pi-cand +score 10\/20 .* criteria \?\/\? /mu);
    expect(completedBenchPairs(dir)).toEqual([]);
    expect(probeStore(dir).completedPairs).toEqual([{ label: "pi-cand", baseline: "base-pi-cand" }]);
    expect(probeStore(dir, "jobbench").completedPairs).toEqual([]);
    expect(probed({ sitting: "sit", store: "/tmp/store", bench: "jobbench" })).toContain(
      "bench-store.ts probe /tmp/store 'jobbench'",
    );

    const meta = join(evalDir, "claude-opus-5-5_judge.json.meta.json");
    const matched = { judgeEffort: "medium", cut: [], peeked: [] };
    writeFileSync(meta, JSON.stringify(matched));
    expect(probeStore(dir).completedPairs).toEqual([{ label: "pi-cand", baseline: "base-pi-cand" }]);
    for (const value of [
      "{",
      JSON.stringify({ cut: ["report.md"] }),
      JSON.stringify({ peeked: ["answer"] }),
    ]) {
      writeFileSync(meta, value);
      expect(probeStore(dir).completedPairs).toEqual([]);
    }
    writeFileSync(meta, JSON.stringify({ judgeEffort: "low", rubricHash: "a".repeat(64) }));
    const tamperedSnap = readJudgedStoreSnapshot(dir);
    const tamperedFaults = tamperedSnap.records.find((r) => r.arm === "pi-cand")?.provenanceFaults ?? [];
    expect(tamperedFaults).toContain("judge meta judgeEffort mismatch");
    expect(tamperedFaults).toContain("judge meta rubricHash mismatch");
  });

  test("bench follows a historical revert, refuses unsafe exports and reuses only qualified pairs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-b1-regressions-"));
    scratch.push(dir);
    const put = judgedWriter(dir);
    for (const arm of ["pi-aaaaaaaa", "pi-q2"]) {
      put(arm, "stat/task1", "pi-durable");
      put(`base-${arm}`, "stat/task1", "pi-durable", { peeked: arm === "pi-q2" ? [] : ["hidden.json"] });
      put(`starter-${arm}`, "stat/task1", "pi-durable");
    }

    expect(selectQualifiedPair(dir, [DIGEST], { arm: "pi-aaaaaaaa" })).toMatchObject({
      arm: "pi-aaaaaaaa",
      baselineArm: "starter-pi-aaaaaaaa",
      baselineTier: "baseStarter",
    });
    expect(selectQualifiedPair(dir, [DIGEST], { arm: "pi-q2", baselineTier: "baseStarter" })).toMatchObject({
      arm: "pi-q2",
      baselineArm: "starter-pi-q2",
      baselineTier: "baseStarter",
    });
    expect(completedBenchPairs(dir)).toEqual([
      { label: "pi-aaaaaaaa", baseline: "starter-pi-aaaaaaaa" },
      { label: "pi-q2", baseline: "base-pi-q2" },
    ]);
    await checkBenchPreview(dir);

    const secondDigest = "b".repeat(64);
    put("pi-repromo-b", "stat/task1", "pi-durable", { harness: secondDigest });
    put("base-pi-repromo-b", "stat/task1", "pi-durable");
    expect(selectQualifiedPair(dir, [DIGEST, secondDigest, DIGEST])?.harness).toBe(DIGEST);
    put("pi-symlinked", "stat/task1", "pi-durable");
    const outsideArm = join(dir, "outside-arm");
    const linked = join(dir, "judged", "pi-symlinked");
    renameSync(linked, outsideArm);
    symlinkSync(outsideArm, linked);
    expect(readJudgedStoreSnapshot(dir).records.some((r) => r.arm === "pi-symlinked")).toBe(false);
  });
});

async function checkBenchPreview(dir: string) {
  const made = fakeHosts();
  scratch.push(made.root);
  const run = join(made.main, ".ana", "d2", RUN);
  mkdirSync(run, { recursive: true });
  const log = join(run, "log.jsonl");
  const sittingCalls = () =>
    made
      .recorded()
      .filter(({ tool, args }) => tool === "ssh" && args.at(-1)?.includes("sitting.sh") === true);
  const sitting = join(made.root, "sitting.sh");
  writeFileSync(sitting, "#!/bin/sh\necho Python 3.12\n");
  chmodSync(sitting, 0o755);
  const repo = join(import.meta.dir, "..");
  const runsWith = (
    entry: Partial<typeof STATS> & { minPromo?: number },
    extra: Record<string, string>,
    ...args: string[]
  ) =>
    made.runScriptAsync("tools/runs/cli.ts", args, {
      ANA_HOSTS: JSON.stringify([{ name: "bench", ssh: "you@bench", tree: repo, bun: capturedExecPath }]),
      EVAL_RUNNER: JSON.stringify([{ ...STATS, store: dir, sitting, ...entry }]),
      FAKE_EXECUTE: "1",
      ...extra,
    });
  const runs = (entry: Partial<typeof STATS> & { minPromo?: number }, ...args: string[]) =>
    runsWith(entry, {}, ...args);
  const preview = (entry: Parameters<typeof runs>[0], ...flags: string[]) =>
    runs(entry, "bench", RUN, ...flags);
  append(log, "campaign.opened", { starter: "s" });
  append(log, "comparison.started", { starter: "s" });
  append(log, "harness.promoted", { harness: DIGEST, from: "s" });
  expect(await preview({})).toMatchObject({ code: 1, err: containing("unsettled promotion work (") });
  append(log, "comparison.reported", { session: "g-2", old: DIGEST, fresh: "new", reading: "step" });
  expect(sittingCalls()).toHaveLength(0);
  const blind = join(dir, "comparisons", "c1");
  lay(blind, {
    "terms.json": JSON.stringify({ confirm: true, sides: ["base-candidate"], tasks: ["stat/task1"] }),
  });
  expect(await preview({}, "--harness", DIGEST, "--as", "candidate")).toMatchObject({
    code: 1,
    err: containing("base-candidate collides with blinded confirmation c1"),
  });

  const progTree = join(dir, "trees", "pi-prog-nodigest");
  lay(progTree, {
    "export.json": JSON.stringify({ harness: "a".repeat(64), mode: "pi", programsOf: DIGEST }),
    "harness/agent/BUILT_AGENTS.md": "# forbidden\n",
  });
  expect(await preview({}, "--harness", DIGEST, "--as", "pi-prog-nodigest")).toMatchObject({
    code: 1,
    err: containing(
      "corrupt export (pi-prog-nodigest: programs-of control tree cannot carry BUILT_AGENTS.md)",
    ),
  });
  rmSync(join(progTree, "harness", "agent", "BUILT_AGENTS.md"));
  const refused = join(dir, "trees", "pi-refused");
  lay(refused, { "real.json": JSON.stringify({ harness: DIGEST, mode: "pi" }) });
  symlinkSync("real.json", join(refused, "export.json"));
  expect(probeStore(dir).badExports).toEqual(["pi-refused: missing or invalid export.json"]);
  rmSync(join(refused, "export.json"));
  for (const [exported, reason] of [
    ["{", "missing or invalid export.json"],
    ['{"mode":"pi"}', "missing or invalid export.json"],
    [JSON.stringify({ harness: DIGEST, mode: "pi", exportDigest: "0" }), "missing harness/ for exportDigest"],
    [JSON.stringify({ harness: DIGEST, mode: "pi" }), "escaping symlink inside exported tree"],
  ] as const) {
    writeFileSync(join(refused, "export.json"), exported);
    if (reason.startsWith("escaping")) symlinkSync(made.root, join(refused, "outside"));
    expect(probeStore(dir).badExports).toEqual([`pi-refused: ${reason}`]);
  }
  const link = join(refused, "outside");
  symlinkSync(".", join(refused, "here"));
  for (const [target, escapes] of [
    ["not-made-yet", false],
    ["here/real.json", false],
    [join(refused, "real.json"), true],
    ["../not-made-yet", true],
    ["here/../pi-prog-nodigest", true],
  ] as const) {
    rmSync(link);
    symlinkSync(target, link);
    const { badExports } = probeStore(dir);
    expect([target, badExports.some((each) => each.includes("escaping symlink"))]).toEqual([target, escapes]);
  }
  rmSync(refused, { recursive: true });
  mkdirSync(join(dir, "trees", ".part-being-exported"));
  expect(made.runScript("tools/runs/bench-store.ts", ["probe", dir])).toMatchObject({
    code: 0,
    out: containing(`"programsOf":{"pi-prog-nodigest":"${DIGEST}"},"badExports":[]`),
  });
  expect(made.runScript("tools/runs/bench-store.ts", ["probe"])).toMatchObject({
    code: 1,
    err: containing("usage: bench-store.ts probe"),
  });
  append(log, "comparison.reported", {
    session: "confirmation",
    old: DIGEST,
    fresh: "s",
    reading: "no-step",
    level: 0.02,
    scored: { differences: [-1, -1, -1, -1, -1, -1] },
  });
  append(log, "harness.promoted", { harness: "h2", from: DIGEST });
  append(log, "harness.reverted", { harness: "s", from: "h2" });
  append(log, "harness.promoted", { harness: "h3", from: "s" });
  append(log, "harness.reverted", { harness: DIGEST, from: "h3" });
  const contacted = sittingCalls().length;
  expect(settingsOf(RUN, benches({ ...STATS, name: "jobbench" })).minPromo).toBe(1);
  expect(await preview({ minPromo: 2 })).toMatchObject({
    code: 1,
    err: containing("1 retained promotion(s), below statbench's threshold of 2"),
  });
  expect(sittingCalls()).toHaveLength(contacted);
  for (const arm of ["pi-aaaaaaaa", "pi-q2"]) {
    const tree = join(dir, "trees", arm);
    lay(tree, { "export.json": JSON.stringify({ harness: DIGEST, mode: "pi" }) });
  }
  expect((await runs({}, "active")).out).toContain("bench statbench (bench): Python 3.12");
  expect(await runs({}, "pause", RUN, "--after", "reported", "--eval")).toMatchObject({
    code: 0,
    out: containing(
      "nothing is done without --yes\nstats-fresh-opus-builder: aaaaaaaa is read already as pi-aaaaaaaa, pi-q2",
    ),
  });
  const base = await preview({});
  expect(base.code).toBe(0);
  expect(base.out).toContain("aaaaaaaa is read already as pi-aaaaaaaa, pi-q2");
  expect(sittingCalls().at(-1)?.args.at(-1)).toContain(STATS.name);
  expect(await preview({}, "--baseline", "starter")).toMatchObject({
    code: 0,
    out: containing("aaaaaaaa is read already as pi-aaaaaaaa, pi-q2; --as reads it again"),
  });
  await expect(bench([RUN, "--max-usd", "0"])).rejects.toThrow("--max-usd takes a positive number");
  expect(await preview({}, "--harness", DIGEST, "--as", "base-x")).toMatchObject({
    code: 1,
    err: containing("reserved baseline prefix"),
  });
  expect(
    await runsWith(
      {},
      { ANA_PYTHON: "9.9.9" },
      "bench",
      RUN,
      "--harness",
      DIGEST,
      "--as",
      "pi-oos",
      "--login",
      "3",
    ),
  ).toMatchObject({ code: 1, err: containing("bench is out of step where a seat would find it") });
  const capped = await preview(
    {},
    "--harness",
    DIGEST,
    ..."--as pi-fresh --login 3 --max-usd 0.5".split(" "),
  );
  expect(capped.out).toContain("cap $0.5");
  const [c2, sealed] = [join(dir, "comparisons", "c2"), join(dir, "sealed-professions.json")];
  const terms = (written: JsonObject) => {
    lay(c2, { "terms.json": JSON.stringify(written) });
  };
  for (const [fault, reason] of [
    [() => mkdirSync(c2), "comparisons/c2/terms.json: missing or symlink"],
    [() => writeFileSync(c2, ""), "comparisons/c2: not a regular directory"],
    [() => terms({ sides: [] }), "comparisons/c2/terms.json: invalid terms"],
    [() => symlinkSync(made.root, sealed), "sealed-professions.json: symlink or escaping path"],
  ] as const) {
    fault();
    expect(probeStore(dir).blindCorrupt).toEqual([reason]);
    rmSync(c2, { recursive: true, force: true });
    rmSync(sealed, { force: true });
  }
  terms({ confirm: true, sides: ["base-pi-fresh"], tasks: [] });
  writeFileSync(join(c2, "unblinded.json"), "{}");
  expect(probeStore(dir).blindSides["base-pi-fresh"]).toBe("c2");
  rmSync(c2, { recursive: true });
  const comparisons = join(dir, "comparisons");
  renameSync(comparisons, `${comparisons}.kept`);
  symlinkSync(made.root, comparisons);
  expect((await preview({}, "--harness", DIGEST, "--as", "pi-fresh", "--login", "3")).err).toContain(
    "corrupt blind metadata: comparisons: symlink or escaping path",
  );
  rmSync(comparisons);
  renameSync(`${comparisons}.kept`, comparisons);
  append(log, "campaign.opened", {
    starter: "s",
    solver: { model: "openai-codex/gpt-6.2-sol", effort: "high" },
    externalWebSearch: true,
  });
  append(log, "build.checkpoint", { session: "b-9", harness: "b".repeat(64) });
  const solved = await preview({}, "--harness", "latest", "--as", "pi-fresh", "--judge-effort", "low");
  expect(await preview({}, "--harness", "promoted", "--as", "pi-q2")).toMatchObject({
    code: 0,
    out: containing("the store holds pi-q2 already"),
  });
  expect(solved.out).toContain(`${RUN} bbbbbbbb read outside`);
  expect(solved.out).toContain("on login codex, for ");
  expect(solved.out).toContain(
    "cap $250 --solver 'openai-codex/gpt-6.2-sol' --effort 'high' --external-web-search --judge-effort 'low'\n",
  );
  const archive = join(made.main, "data", "runs", "here", RUN);
  mkdirSync(dirname(archive), { recursive: true });
  renameSync(run, archive);
  const latest = () => preview({}, "--harness", "latest", "--as", "pi-fresh", "--judge-effort", "low");
  expect((await latest()).err).toContain("bench: cannot locate a campaign without its answer");
  mkdirSync(join(archive, "states", "b".repeat(64)), { recursive: true });
  expect((await latest()).out).toBe(solved.out);

  const ambigDir = join(dir, "ambig-judge");
  lay(ambigDir, { "a_judge.json": "{}", "b_judge.json": "{}" });
  const { findJudgeDetailsIn } = await import("../tools/runs/bench-contract.ts");
  expect(() => findJudgeDetailsIn(ambigDir)).toThrow(/ambiguous judge details files/u);

  expect(
    await preview({}, "--harness", DIGEST, "--as", "pi-unpinned", "--login", "3", "--yes"),
  ).toMatchObject({ code: 1, err: containing("ANA_PYTHON is unset") });

  const pairStore = join(dir, "pair-matrix");
  const pairSteps = stepsOf({
    run: RUN,
    label: "pi-arm",
    harness: DIGEST,
    login: "2",
    holder: undefined,
    tree: repo,
    bun: capturedExecPath,
    bench: "jobbench",
    runner: undefined,
    store: pairStore,
    sitting: join(pairStore, "fake-sitting"),
    place: "darwin-arm64",
    python: "3.12",
    held: DIGEST,
    wait: false,
    baseline: "base",
    judged: "",
  });
  const rollCmd = pairSteps.at(-1)?.command.at(-1) ?? "";
  expect(rollCmd).toContain("before=$(");
  for (const rc of [0, 1, 2, 124]) {
    for (const newMark of [false, true]) {
      const cell = join(pairStore, `cell-${String(rc)}-${String(newMark)}`);
      const jDir = join(cell, "judged", "pi-arm");
      mkdirSync(jDir, { recursive: true });
      writeFileSync(join(jDir, ".condition.json"), "{}");
      const marker = join(cell, "bare-started");
      const refScript = newMark
        ? `printf '{}' > '${jDir}/t1.json'; exit ${String(rc)}`
        : `exit ${String(rc)}`;
      const script = `before=$(find '${jDir}' -maxdepth 1 -name '*.json' ! -name '.condition.json' 2>/dev/null | wc -l); (${refScript}); rc=$?; after=$(find '${jDir}' -maxdepth 1 -name '*.json' ! -name '.condition.json' 2>/dev/null | wc -l); if [ "$rc" -eq 0 ] || { [ "$rc" -eq 1 ] && [ "$after" -gt "$before" ]; }; then touch '${marker}'; fi`;
      Bun.spawnSync(["/bin/sh", "-c", script]);
      expect([rc, newMark, existsSync(marker)]).toEqual([rc, newMark, rc === 0 || (rc === 1 && newMark)]);
    }
  }
}
