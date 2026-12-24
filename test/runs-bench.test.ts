import DOMAINS from "../tools/runs/domains.json" with { type: "json" };
import { domainOf } from "../tools/runs/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { hashJsonValue, treeContent } from "../src/meta/digest.ts";
import {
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
import { capturedExecPath, processAnswers } from "../src/meta/process.ts";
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
import { append, type LogEvent } from "../src/kernel/log.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeHosts } from "./helpers/fake-hosts.ts";
import { BUILT_DIGEST as DIGEST, judgedStore } from "./helpers/judged-store.ts";
import { containing } from "./helpers/matchers.ts";
import { lay } from "./helpers/lay.ts";
import { logged } from "./helpers/logged.ts";
import { waitFor } from "./helpers/processes.ts";

const root = mkdtempSync(join(tmpdir(), "ana-runs-bench-"));
const scratch: string[] = [root];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});
const folder = (name: string): string => mkdtempSync(join(root, `${name}-`));

const HOSTS = JSON.stringify([
  { name: "builder", ssh: "you@builder", tree: "~/src/anabasis", bun: "~/.bun/bin/bun" },
  { name: "bench", ssh: "you@bench", tree: "~/src/anabasis", bun: "~/.bun/bin/bun" },
]);
const RUN = "stats-fresh-opus-builder";
const [OTHER, THIRD] = ["b".repeat(64), "c".repeat(64)];
const PI = { runtime: "pi-durable" };
const STATS = {
  name: "statbench",
  host: "bench",
  store: "bench/store",
  sitting: "bin/sitting.sh",
  packs: ["stats"],
};
type Listed = readonly Partial<typeof STATS & { minPromo: number }>[];
const benches = (...list: Listed) => ({ ANA_HOSTS: HOSTS, EVAL_RUNNER: JSON.stringify(list) });
const ENV = benches(STATS);
const scores = (store: string, args: readonly string[] = [], entries: readonly JsonObject[] = []) =>
  withEnv(entries.length === 0 ? {} : { EVAL_RUNNER: JSON.stringify(entries) }, () =>
    bench([...args, "--store", store]),
  );
const scoredIn = (store: string, arm: string): string | null => {
  const file = join(store, "scored", `${arm}.txt`);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
};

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
const said = (over?: Partial<Plan>) => stepsOf(planOf(over)).map(({ says }) => says);
const text = (over?: Partial<Plan>) => stepsOf(planOf(over)).map(({ command }) => command.join(" "));

describe("the steps of a benchmark read", () => {
  test("a run's pack chooses its benchmark, and a choice the list leaves open refuses before any machine is asked", () => {
    expect(settingsOf(RUN, ENV)).toMatchObject({ bench: "statbench", runner: { name: "bench" } });
    const { host: _, ...local } = STATS;
    expect(settingsOf(RUN, benches(local)).runner).toBeUndefined();
    expect(settingsOf("stats-v2-fresh-opus-builder", ENV).bench).toBe("statbench");
    for (const [domain, { pack }] of Object.entries(DOMAINS)) {
      const run = `${pack}-fresh-opus-builder`;
      expect(domainOf(run)).toBe(domain);
      expect(settingsOf(run, benches({ ...STATS, packs: [domain] })).bench).toBe("statbench");
    }
    const two = benches(STATS, { ...STATS, name: "second", packs: ["stats", "other"] });
    expect(settingsOf(RUN, two, "second").bench).toBe("second");
    for (const [run, env, why] of [
      ["other-fresh-opus-builder", ENV, /no benchmark reads pack other/u],
      ["statsx-fresh-opus-builder", ENV, /no benchmark reads pack statsx/u],
      [RUN, two, /statbench, second read it; name one with --bench/u],
      [RUN, { ANA_HOSTS: HOSTS, ABLATION_HOST: "bench" }, /no benchmark/u],
    ] as const)
      expect(() => settingsOf(run, env)).toThrow(why);
  });

  test("a benchmark entry without its store, its sitting or a host the list holds is refused", () => {
    const { store: _, ...storeless } = STATS;
    const refused: readonly (readonly [Listed, RegExp])[] = [
      [[storeless], /needs a safe name, a store and a sitting command/u],
      [[{ ...STATS, packs: [] }], /statbench: packs takes/u],
      [[STATS, STATS], /repeats statbench/u],
      [[{ ...STATS, host: "nowhere" }], /no host nowhere/u],
      [[{ ...STATS, minPromo: -1 }], /minPromo takes a non-negative integer/u],
      [[{ ...STATS, minPromo: 1.5 }], /minPromo takes a non-negative integer/u],
    ];
    for (const [list, why] of refused) expect(() => benchesOf(benches(...list))).toThrow(why);
    expect(benchesOf({})).toEqual([]);
    const { host: _host, ...local } = { ...STATS, name: "local", minPromo: 0 };
    const kept = benchesOf({ ...benches(STATS, local), ANA_HOP: "1" });
    expect(kept.map(({ name, host, minPromo }) => [name, host, minPromo])).toEqual([["local", undefined, 0]]);
  });

  test("the machine is asked first, and nothing is spent before both dry runs", async () => {
    const roll = "roll ref-a1, then base-ref-a1, on login 2";
    expect(said()).toEqual([
      "the benchmark's machine is idle",
      "export ref-a1 for linux-x64 on builder",
      "carry ref-a1 into the store on bench",
      "clear the export's stage",
      "verify ref-a1 tree on bench",
      "dry run of ref-a1",
      "dry run of base-ref-a1",
      roll,
    ]);
    const steps = text();
    const holding = (each: readonly string[], part: string | RegExp): number[] =>
      each.map((step) => step.split(part).length - 1);
    expect(holding(steps, "--yes").map(Boolean)).toEqual([...Array.from({ length: 7 }, () => false), true]);
    expect(steps[1]).toContain("you@builder");
    expect(steps[1]).toContain(String.raw`--for '\''linux-x64'\'' --python '\''3.12'\''`);
    expect(steps[7]).toContain("you@bench");
    for (const [step, arms] of [
      [1, [RUN]],
      [5, [RUN]],
      [6, ["base"]],
      [7, [RUN, "base"]],
    ] as const)
      for (const arm of arms) expect(steps[step]).toContain(`pi:${arm}`);
    for (const flag of ["--max-usd", "--peer"]) expect(steps[5]).toContain(flag);
    const everySolve = [0, 0, 0, 0, 0, 1, 1, 2];
    expect(holding(text({ judged: " --judge-effort low" }), "--judge-effort low")).toEqual(everySolve);
    const solver = /--solver [^ ]*openai-codex\/gpt-6\.2-sol[^ ]* --effort [^ ]*xhigh/u;
    const codex = text({ solveFlags: " --solver 'openai-codex/gpt-6.2-sol' --effort 'xhigh'" });
    expect(holding(codex, solver)).toEqual(everySolve);
    expect(steps.filter((step) => step.includes("--solver"))).toEqual([]);

    const tasks = { tasks: ["g/task1", "g/task2"] };
    expect(said(tasks).slice(6)).toEqual([
      "dry run of base-ref-a1",
      "have the Solver try every tool of ref-a1 on bench",
      roll,
    ]);
    const [half, plain, tries, rolls] = text(tasks).slice(5);
    for (const step of [half, plain]) {
      expect(step).toContain("ANA_TASKS=");
      expect(step).not.toContain("--tasks");
    }
    expect(half).toContain("g/task1,g/task2");
    expect(tries).toContain("--exercise --yes");
    expect([tries?.includes("g/task1"), tries?.includes("g/task2")]).toEqual([true, false]);
    expect(rolls).not.toContain("--exercise");

    const starter = text({ label: "pi-ref-a1", baseline: "starter" });
    expect(starter[6]).toContain("pi:starter");
    expect(starter[7]).toContain("starter-pi-ref-a1");
    await expect(bench([RUN, "--baseline", "other"])).rejects.toThrow(/--baseline takes base or starter/u);

    const [waits] = text({ wait: true });
    expect(waits).toContain("do sleep 300; done");
    expect(steps[0]).toContain("exit 1");
    expect(said({ wait: true }).slice(1)).toEqual(said().slice(1));
  });

  test.each<[JsonObject, string]>([
    [{}, "claude-code"],
    [{ runtime: "pi", solver: "opus", effort: "high" }, "pi (opus@high)"],
    [{ judgeEffort: "low" }, "claude-code, judged at low"],
    [
      { ...PI, solver: "openrouter/qwen/qwen3-coder", effort: "high", externalWebSearch: true },
      "pi-durable (openrouter/qwen/qwen3-coder@high)+web",
    ],
    [{ ...PI, judgeModel: "claude/claude-haiku-4-5" }, "pi-durable, judged by claude/claude-haiku-4-5"],
    [
      { ...PI, judgeModel: "claude/claude-haiku-4-5", judgeEffort: "low" },
      "pi-durable, judged by claude/claude-haiku-4-5@low",
    ],
  ])("the condition %j is said as %s", (condition, says) => {
    expect(conditionOf(condition)).toBe(says);
  });

  test.each([
    { code: 0, marks: 1, ran: ["ref-a1", "base-ref-a1"] },
    { code: 1, marks: 1, ran: ["ref-a1", "base-ref-a1"] },
    { code: 1, marks: 0, ran: ["ref-a1"] },
    { code: 143, marks: 1, ran: ["ref-a1"] },
  ])(
    "the plain half follows on work that was marked, and on neither an empty first half nor a stop: %j",
    async ({ code, marks, ran }) => {
      const store = folder("halves");
      const sitting = join(store, "sitting.sh");
      writeFileSync(
        sitting,
        `echo "$3" >> '${store}/ran'\n[ "$3" = ref-a1 ] || exit 0\nmkdir -p '${store}/judged/ref-a1'\n[ ${String(marks)} = 0 ] || echo {} > '${store}/judged/ref-a1/g__task1.json'\nexit ${String(code)}\n`,
      );
      const plan = planOf({ runner: undefined, store: `'${store}'`, sitting: `sh '${sitting}'` });
      const roll = stepsOf(plan).at(-1)?.command ?? [];
      const pid = Number(/process (\d+)/u.exec(decodeOutput(runSync([...roll]).stdout))?.[1]);
      await waitFor(() => !processAnswers(pid));
      expect(readFileSync(join(store, "ran"), "utf8").trim().split("\n")).toEqual([...ran]);
    },
  );

  test("a failed dry run starts nothing", async () => {
    const ran: string[] = [];
    const failing = walk(stepsOf(planOf()), (command) => {
      const words = command.join(" ");
      ran.push(words);
      return Promise.resolve(words.includes("--dry-run") ? 1 : 0);
    });
    await expect(failing).rejects.toThrow("dry run of ref-a1: exit 1; none of the 2 steps after it ran");
    expect(ran).toHaveLength(6);
    expect(ran.filter((words) => words.includes("--yes"))).toEqual([]);
  });
});

describe("which judged pairs are scored", () => {
  test("jobbench scores compatible archives and refuses substituted baselines", async () => {
    const { store, put } = judgedStore(folder("jobbench"));
    const legacy = "26cefa2d376237cb521a8a312989495ed972ebc1fba098bc906a8a13ff14fc7f";
    const claude = "claude-code";
    const archives = [
      ["base", claude, "archive/base", {}, true],
      ["base", claude, "base", {}, true],
      ["base", claude, "archive/base", { portableHarness: OTHER }, false],
      ["base", claude, "archive/candidate", {}, false],
      ["starter", claude, "", {}, true],
      ["starter", claude, OTHER, {}, true],
      ["starter", claude, OTHER, { portableHarness: DIGEST }, false],
      ["starter", claude, "base", {}, false],
      ["starter", PI.runtime, legacy, {}, true],
      ["starter", PI.runtime, OTHER, {}, false],
      ["starter", PI.runtime, BARE_HARNESS_DIGEST, {}, true],
      ["starter", PI.runtime, BARE_HARNESS_DIGEST, { rubricHash: OTHER, portableHarness: OTHER }, false],
      ["starter", PI.runtime, legacy, { rubricHash: OTHER }, false],
      ["starter", PI.runtime, BARE_HARNESS_DIGEST, { rubricHash: OTHER }, true],
      ["starter", PI.runtime, BARE_HARNESS_DIGEST, { portableHarness: OTHER }, false],
      ["starter", PI.runtime, OTHER, { portableHarness: BARE_HARNESS_DIGEST, rubricHash: OTHER }, false],
      ["starter", PI.runtime, BARE_HARNESS_DIGEST, { build: { of: "run", usd: 0 } }, false],
      ["starter", PI.runtime, BARE_HARNESS_DIGEST, { build: { of: "base", usd: 0 } }, false],
    ] as const;
    for (const [i, [tier, runtime, harness, fields]] of archives.entries())
      for (const [task, total] of JOBBENCH_CANONICAL_MAX) {
        const more = task === "statisticians/task3" ? fields : {};
        put(`archive-${String(i)}`, task, { runtime, total });
        put(`${tier}-archive-${String(i)}`, task, { runtime, total, harness, ...more });
      }
    await scores(store, ["--bench", "jobbench"], [{ ...STATS, name: "jobbench", host: "here", store }]);
    for (const [i, { 0: tier, 4: accepted }] of archives.entries()) {
      const arm = `archive-${String(i)}`;
      const table = scoredIn(store, arm);
      expect(table !== null, arm).toBe(accepted);
      if (table === null) continue;
      expect(table).toStartWith("all 8\n");
      for (const part of [`${tier}-${arm} `, "score 64/518", "score 40/518"]) expect(table).toContain(part);
    }
  });

  const instrument = { ...PI, rubricHash: "a".repeat(64), judgeHash: OTHER };
  test("a pair is scored only while both arms ran under one solver, one judge and one rubric", async () => {
    const { store, put } = judgedStore(folder("changed"));
    const defaults = {
      ...instrument,
      solver: "claude/claude-opus-5-5",
      effort: "high",
      judgeModel: "claude/claude-opus-5-5",
      judgeEffort: "medium",
    };
    const pair = ["pi-a2", "base-pi-a2"];
    put("pi-a2", "g/task1", instrument);
    for (const arm of pair) put(arm, "g/task2", defaults);
    for (const change of [
      { solver: "other" },
      { effort: "low" },
      { judgeModel: "other" },
      { judgeEffort: "low" },
      { rubricHash: THIRD },
      { judgeHash: THIRD },
      { arm: "pi-a2" },
      { points: "1" },
      { points: 0, total: 0 },
      { build: { of: "another-build" } },
    ]) {
      put("base-pi-a2", "g/task1", { ...defaults, ...change });
      await scores(store);
      expect([change, scoredIn(store, "pi-a2")]).toEqual([change, null]);
      expect(selectQualifiedPair(store, [DIGEST], { arm: "pi-a2" })).toBeNull();
    }
    for (const arm of pair) rmSync(join(store, "judged", arm, "g__task2.json"));
    put("base-pi-a2", "g/task1", defaults);
    const chosen = (digest = DIGEST) => selectQualifiedPair(store, [digest], { arm: "pi-a2" })?.baselineArm;
    expect([chosen(), chosen("0".repeat(64))]).toEqual(["base-pi-a2", undefined]);
    lay(store, { "trees/pi-a2": null });
    expect(chosen()).toBeUndefined();
  });

  test("pairs stand by exact tasks and one condition until a store's scoring covers them", async () => {
    const { store, put } = judgedStore(folder("pairs"));
    const tasks = ["g/task1", "g/task2"];
    const pairs = () => completedBenchPairs(store).map(({ label, baseline }) => `${label} ${baseline}`);
    const A2 = "pi-a2 base-pi-a2";
    put("ref-a1", "g/task1");
    for (const task of tasks) put("starter-ref-a1", task);
    for (const arm of ["pi-a2", "base-pi-a2"]) put(arm, "g/task1", instrument);
    put("pi-mixed", "g/task1", PI);
    put("starter-pi-mixed", "g/task1", { runtime: "claude-code" });
    for (const arm of ["pi-self-mixed", "base-pi-self-mixed"]) {
      put(arm, "g/task1", PI);
      put(arm, "g/task2", { runtime: "claude-code" });
    }
    put("pi-low", "g/task1", { ...PI, judgeEffort: "low" });
    put("base-pi-low", "g/task1", PI);
    expect(pairs()).toEqual([A2]);
    put("base-pi-low", "g/task1", { ...PI, judgeEffort: "low" });
    expect(pairs()).toEqual([A2, "pi-low base-pi-low"]);
    rmSync(join(store, "judged", "pi-low"), { recursive: true });
    await scores(store);
    expect(scoredIn(store, "pi-a2")).toStartWith("all 1\n");
    expect(scoredIn(store, "pi-a2")).toMatch(/^ +pi-a2 +score 8\/10 /mu);
    expect(scoredIn(store, "pi-a2")).toMatch(/^ +base-pi-a2 +score 5\/10 /mu);

    writeConditionLock(store, "starter-ref-a1", {
      arm: "starter-ref-a1",
      runtime: "claude-code",
      mode: "claude",
      harness: BARE_HARNESS_DIGEST,
      judgeEffort: "medium",
    });
    for (const task of tasks) put("ref-a1", task, { runtime: "claude-code", harness: BARE_HARNESS_DIGEST });
    await scores(store);
    expect(scoredIn(store, "ref-a1")).toBeNull();
    for (const task of tasks) put("ref-a1", task);
    expect(pairs()).toEqual(["ref-a1 starter-ref-a1"]);
    for (const arm of ["pi-a2", "base-pi-a2"]) put(arm, "g/task2", PI);
    lay(store, { "judged/corrupt-arm/g__task1.json": "{not-json" });
    expect(pairs()).toEqual([A2, "ref-a1 starter-ref-a1"]);
    const elsewhere = judgedStore(folder("elsewhere"));
    for (const arm of ["ref-b1", "starter-ref-b1"]) elsewhere.put(arm, "g/task1");
    const EVAL_RUNNER = JSON.stringify(
      [
        ["own", store],
        ["elsewhere", elsewhere.store],
      ].map(([name, at]) => ({ ...STATS, name, host: "here", store: at })),
    );
    await withEnv({ EVAL_RUNNER }, () => bench(["--bench", "own"]));
    expect(pairs()).toEqual([]);
    expect(completedBenchPairs(elsewhere.store)).toHaveLength(1);
    expect(scoredIn(store, "pi-a2")).toStartWith("all 2\n");
    expect(scoredIn(store, "pi-a2")).toMatch(/^ +pi-a2 +score 16\/20 /mu);
    expect(scoredIn(store, "pi-a2")).toMatch(/^ +base-pi-a2 +score 10\/20 /mu);
    expect(scoredIn(store, "ref-a1")).toStartWith("all 2\n");
    await expect(bench(["--bench", "no-such-bench"])).rejects.toThrow("no benchmark no-such-bench");
  });

  test("a blinded side is withheld, and a record the judge's own metadata contradicts carries a fault", () => {
    const { store, put, withholds } = judgedStore(folder("blind"));
    withholds("x111111r1", ["g/task1"]);
    const sides = ["x111111r1", "x111111r1-c300000-j1"];
    for (const side of sides) put(side, "g/task1");
    const snap = readJudgedStoreSnapshot(store);
    expect([snap.records, snap.withheldArms]).toEqual([[], sides]);
    put("open-arm", "g/task1");
    lay(store, {
      "dataset/g/task1/eval_result/eval_open-arm__g__task1/claude-opus-5-5_judge.json.meta.json":
        JSON.stringify({ cut: [{ file: "big.csv", chars: 250_000 }], peeked: [] }),
    });
    const [open] = readJudgedStoreSnapshot(store).byArm.get("open-arm") ?? [];
    expect(open?.provenanceFaults).toContain("judge meta cut mismatch");
    expect(probeStore(store).blindSides).toEqual({ x111111r1: "x111111r1" });
  });

  test("an arm's condition is locked once, and a changed or broken lock is refused", () => {
    const store = folder("locks");
    const open = { arm: "open-arm", harness: DIGEST, mode: "pi", ...PI, judgeEffort: "medium" } as const;
    lay(store, { "judged/open-arm": null });
    const lock = (change = {}) => writeConditionLock(store, "open-arm", { ...open, ...change });
    lock();
    expect(() => lock({ harness: OTHER })).toThrow(/condition lock mismatch/u);
    expect(() => lock({ externalWebSearch: true })).toThrow(
      /condition lock mismatch on 'externalWebSearch'/u,
    );
    expect(lock({ rubrics: { t: "h" } }).rubrics).toEqual({ t: "h" });
    for (const broken of [{ harness: 1 }, { mode: "codex" }, { runtime: 1 }]) {
      lay(store, { [`judged/open-arm/${CONDITION_LOCK_FILE}`]: JSON.stringify({ ...open, ...broken }) });
      expect(() => lock()).toThrow(/corrupt \.condition\.json/u);
    }
  });

  test("an archived run's pair is read through its lock, its judge's metadata and its export", async () => {
    const { store, put } = judgedStore(folder("archived"));
    const [judgeHash, rubricHash] = ["e".repeat(64), "f".repeat(64)];
    const exported = (arm: string, harness: string, exportDigest: string): void =>
      lay(join(store, "trees", arm), {
        "harness/.toolchain/bin": null,
        "export.json": JSON.stringify({ harness, mode: "pi", exportDigest }),
      });
    lay(store, { [`trees/${SYNCED_PROGRAMS_ONLY_MARKER}`]: "1\n" });
    exported("pi-cand", DIGEST, "d".repeat(64));
    exported("base-pi-cand", BARE_HARNESS_DIGEST, "f".repeat(64));
    const TASK = "stat/task1";
    const LOCK = { mode: "pi", ...PI, judgeEffort: "medium" } as const;
    put("base-pi-cand", TASK, { ...PI, points: 10, total: 20 });
    writeConditionLock(store, "base-pi-cand", {
      ...LOCK,
      arm: "base-pi-cand",
      harness: BARE_HARNESS_DIGEST,
      exportDigest: "f".repeat(64),
    });
    const lock = writeConditionLock(store, "pi-cand", {
      ...LOCK,
      arm: "pi-cand",
      harness: DIGEST,
      judgeHash,
      rubrics: { [TASK]: rubricHash },
      exportDigest: "d".repeat(64),
    });
    const from = (origin: string) => {
      put("pi-cand", TASK, {
        ...PI,
        judgeHash,
        rubricHash,
        points: 14,
        total: 20,
        build: { of: origin, usd: 0 },
      });
      return readJudgedStoreSnapshot(store).byArm.get("pi-cand")?.[0]?.campaign;
    };
    const PAIR = [{ label: "pi-cand", baseline: "base-pi-cand" }];
    expect(["sweep run", "./log.jsonl", "starter"].map(from)).toEqual([null, null, null]);
    expect(completedBenchPairs(store)).toEqual([]);
    expect(from("/archive/jobstat-archived-run/log.jsonl")).toBe("jobstat-archived-run");
    const ofRun = (expectedCampaign: string) =>
      selectQualifiedPair(store, [DIGEST], { expectedCampaign })?.arm;
    expect([ofRun("jobstat-archived-run"), ofRun("other")]).toEqual(["pi-cand", undefined]);
    expect(completedBenchPairs(store)).toEqual(PAIR);
    const locked = (change: JsonObject): void =>
      lay(store, { [`judged/pi-cand/${CONDITION_LOCK_FILE}`]: JSON.stringify({ ...lock, ...change }) });
    for (const change of [
      { arm: "other" },
      { runtime: "claude-code" },
      { harness: BARE_HARNESS_DIGEST },
      { judgeHash: OTHER },
      { rubrics: { [TASK]: THIRD } },
    ]) {
      locked(change);
      await scores(store);
      expect([change, scoredIn(store, "pi-cand")]).toEqual([change, null]);
    }
    const judged = `dataset/${TASK}/eval_result/eval_pi-cand__stat__task1/claude-opus-5-5_judge.json`;
    lay(store, {
      [judged]: JSON.stringify({ rubrics: [{ result: { criteria_passed: 3, criteria_count: 5 } }] }),
    });
    locked({});
    await scores(store);
    const table = scoredIn(store, "pi-cand");
    expect(table).toStartWith("all 1\n");
    expect(table).toMatch(/^ +pi-cand +score 14\/20 .* criteria 3\/5 /mu);
    expect(table).toMatch(/^ +base-pi-cand +score 10\/20 .* criteria \?\/\? /mu);
    expect(completedBenchPairs(store)).toEqual([]);
    expect(probeStore(store, "jobbench").completedPairs).toEqual([]);
    for (const [meta, stands] of [
      [JSON.stringify({ judgeEffort: "medium", cut: [], peeked: [] }), true],
      ["{", false],
      [JSON.stringify({ cut: ["report.md"] }), false],
      [JSON.stringify({ peeked: ["answer"] }), false],
      [JSON.stringify({ judgeEffort: "low", rubricHash: "a".repeat(64) }), false],
    ] as const) {
      lay(store, { [`${judged}.meta.json`]: meta });
      expect([meta, probeStore(store).completedPairs]).toEqual([meta, stands ? PAIR : []]);
    }
    const faults = readJudgedStoreSnapshot(store).byArm.get("pi-cand")?.[0]?.provenanceFaults;
    expect(faults).toContain("judge meta judgeEffort mismatch");
    expect(faults).toContain("judge meta rubricHash mismatch");
    expect(probed({ sitting: "sit", store: "/tmp/store", bench: "jobbench" })).toContain(
      "bench-store.ts probe /tmp/store 'jobbench'",
    );
  });

  test("a baseline that peeked gives way to the starter, and an arm behind a link is not read", () => {
    const { store, put } = judgedStore(folder("qualified"));
    qualifiedPairs(store);
    const chosen = (arm: string, more = {}) => selectQualifiedPair(store, [DIGEST], { arm, ...more });
    const starter = (arm: string) => ({ arm, baselineArm: `starter-${arm}`, baselineTier: "baseStarter" });
    expect(chosen("pi-aaaaaaaa")).toMatchObject(starter("pi-aaaaaaaa"));
    expect(chosen("pi-q2", { baselineTier: "baseStarter" })).toMatchObject(starter("pi-q2"));
    expect(completedBenchPairs(store)).toEqual([
      { label: "pi-aaaaaaaa", baseline: "starter-pi-aaaaaaaa" },
      { label: "pi-q2", baseline: "base-pi-q2" },
    ]);
    put("pi-repromo-b", "stat/task1", { ...PI, harness: OTHER });
    put("base-pi-repromo-b", "stat/task1", PI);
    expect(selectQualifiedPair(store, [DIGEST, OTHER, DIGEST])?.harness).toBe(DIGEST);
    put("pi-symlinked", "stat/task1", PI);
    const linked = join(store, "judged", "pi-symlinked");
    renameSync(linked, join(store, "outside-arm"));
    symlinkSync(join(store, "outside-arm"), linked);
    expect(readJudgedStoreSnapshot(store).byArm.has("pi-symlinked")).toBe(false);
  });
});

function qualifiedPairs(store: string): void {
  const { put } = judgedStore(store);
  for (const arm of ["pi-aaaaaaaa", "pi-q2"]) {
    put(arm, "stat/task1", PI);
    put(`base-${arm}`, "stat/task1", { ...PI, peeked: arm === "pi-q2" ? [] : ["hidden.json"] });
    put(`starter-${arm}`, "stat/task1", PI);
  }
}

test.each<[string, name: string, task: string, label: string, lines: string[], object]>([
  [
    "one that delivered",
    "g_task1_lbl",
    "g/task1",
    "lbl",
    ["attempt 1: rc=0 result=success turns=1 tools=1 cost_usd=1.25e-2", "output -> /tmp/out"],
    { usd: 0.0125, costValid: true, ran: true },
  ],
  [
    "a negative cost",
    "g_task1_bad",
    "g/task1",
    "bad",
    ["attempt 1: rc=0 result=success turns=1 tools=1 cost_usd=-0.5", "output -> /tmp/out"],
    { costValid: false },
  ],
  [
    "a refusal after no answer",
    "task1_arm__stat__task1",
    "stat/task1",
    "arm__stat__task1",
    [
      "attempt 1: rc=0 result=no-answer turns=2 tools=1 cost_usd=1.0000",
      "attempt 2: rc=1 result=refused turns=0 tools=0 cost_usd=0.0000",
      "NO OUTPUT for stat/task1 (arm__stat__task1)",
    ],
    { ran: false },
  ],
  [
    "one that was killed",
    "stat_task1_killed__stat__task1",
    "stat/task1",
    "killed__stat__task1",
    ["run stat/task1 (killed__stat__task1) attempt 1 -> /tmp/traj.jsonl"],
    { costValid: false },
  ],
])("a rollout's log says what it cost and whether it ran: %s", (_what, ...row) => {
  const [name, task, label, lines, read] = row;
  const store = folder("rollout");
  lay(store, {
    [`.harness2-logs/hevo_${name}_20261214_120000.log`]: `${lines
      .map((line, i) => `[12:00:0${String(i + 1)}] ${line}`)
      .join("\n")}\n`,
  });
  expect(parseRolloutLog(store, task, label)).toMatchObject(read);
});

const confirmation = (old: string): JsonObject => ({
  session: "confirmation",
  old,
  fresh: "s",
  reading: "no-step",
  level: 0.02,
  scored: { differences: [-1, -1, -1, -1, -1, -1] },
});

test("a promotion is read outside only while it is kept and its starter read stands", () => {
  const AT = "2026-12-14T00:00:00.000Z";
  const promoted = (harness: string, from?: string): LogEvent =>
    logged(AT, "harness.promoted", { harness, ...(from === undefined ? {} : { from }) });
  const reverted = (harness: string, from: string): LogEvent =>
    logged(AT, "harness.reverted", { harness, from });
  for (const source of ["opening", "comparison", "promotion", "none"]) {
    const [compares, starter] = [source === "comparison", { starter: "s" }];
    const events = [
      logged(AT, "campaign.opened", source === "opening" ? starter : { starter: "" }),
      logged(AT, "comparison.started", compares ? starter : {}),
      promoted("h1", source === "promotion" ? "s" : ""),
      ...(compares ? [logged(AT, "comparison.reported", confirmation("h1"))] : []),
      promoted("h2", "h1"),
      reverted("h1", "h2"),
    ];
    const read = (threshold = 1) => benchEligibilityOf([...events], threshold);
    expect(read()).toMatchObject({ retained: ["h1"], eligible: compares });
    expect(read(2).eligible).toBe(false);
    for (const [next, retained] of [
      [[reverted("s", "h1")], []],
      [[reverted("h2", "s")], ["h2"]],
      [[reverted("unknown", "h2")], []],
      [["h4", "h5", "h6"].map((harness) => promoted(harness)), ["h4", "h5", "h6"]],
      [[reverted("h5", "h6")], ["h4", "h5"]],
    ] as const) {
      events.push(...next);
      expect(read().retained).toEqual([...retained]);
    }
  }
});

test("a store's tree is reused for the same harness, and a label that holds another is refused", () => {
  const [plain, native, programs] = ["aaaaaaaa", "pi-aaaaaaaa", "pi-programs-aaaaaaaa"];
  const store = new Map([
    [plain, DIGEST],
    [native, DIGEST],
  ]);
  const only = new Map([[plain, DIGEST]]);
  const progs = new Map([[programs, THIRD]]);
  const modes = new Map([native, programs].map((label) => [label, "pi"] as const));
  const programsOf = new Map([[programs, DIGEST]]);
  const nothing = { again: [], held: null, legacy: [] };
  type Asked = Parameters<typeof heldAs>;
  const cases: readonly (readonly [Asked, ReturnType<typeof heldAs> | RegExp])[] = [
    [[store, DIGEST, "pi-other", { modes }], { again: [native], held: null, legacy: [plain] }],
    [[only, DIGEST, native], { ...nothing, legacy: [plain] }],
    [[store, DIGEST, native, { modes }], { ...nothing, held: DIGEST, legacy: [plain] }],
    [[store, DIGEST, plain, { modes }], /legacy claude export/u],
    [
      [progs, `programs-of:${DIGEST}`, "pi-programs-other", { modes, programsOf }],
      { ...nothing, again: [programs] },
    ],
    [[progs, `programs-of:${OTHER}`, programs, { modes, programsOf }], /not programs-of:bbbbbbbb/u],
    [[store, "programs-of:B", native, { as: native, modes, programsOf }], /not programs-of:B/u],
    [[store, "programs-of:B", native, { as: native, modes }], /not programs-of:B/u],
    [[progs, "B", programs, { as: programs, modes, programsOf }], /for programs-of:aaaaaaaa, not B/u],
    [[progs, "programs-of:B", programs, { as: programs, modes, programsOf }], { ...nothing, held: THIRD }],
  ];
  for (const [asked, holds] of cases)
    if (holds instanceof RegExp) expect(() => heldAs(...asked)).toThrow(holds);
    else expect(heldAs(...asked)).toEqual(holds);
  expect([DIGEST, `programs-of:${DIGEST}`, "B"].map(defaultBenchLabel)).toEqual([native, programs, ""]);
});

test("an exported tree is held to its digest, unless only its programs were synced here", () => {
  const dir = folder("exports");
  const [stated, wrong] = ["d".repeat(64), "e".repeat(64)];
  lay(dir, {
    "trees/pi-cand/harness/.toolchain/bin": null,
    "trees/pi-cand/export.json": JSON.stringify({ harness: DIGEST, mode: "pi", exportDigest: stated }),
    "external/harness/agent/tools-spec.json": '{"presets":["bash"],"tools":[]}\n',
  });
  const verified = (...args: [arm: string, digest?: string, tree?: string]) => {
    const [arm, digest, tree] = args;
    return verifyLocalExport(dir, arm, DIGEST, digest, tree);
  };
  expect(verified("pi-cand", stated)).not.toBeNull();
  lay(dir, { [`trees/${SYNCED_PROGRAMS_ONLY_MARKER}`]: "1\n" });
  expect(verified("pi-cand", stated)).toBeNull();
  expect(verified("pi-cand", wrong)).not.toBeNull();
  symlinkSync(join(dir, "trees/pi-cand"), join(dir, "trees/pi-linked"));
  expect(verified("pi-linked")).toBe("tree dir is symlink/escaping");
  const tree = join(dir, "external");
  const exportDigest = hashJsonValue(treeContent(join(tree, "harness")));
  lay(tree, { "export.json": JSON.stringify({ harness: DIGEST, mode: "pi", exportDigest }) });
  expect(verified("ext-arm", exportDigest)).not.toBeNull();
  expect(verified("ext-arm", exportDigest, tree)).toBeNull();
  expect(verified("ext-arm", wrong, tree)).not.toBeNull();
});

test("a probe names every broken export and blind record of a store", () => {
  const dir = folder("probe");
  const made = fakeHosts();
  scratch.push(made.root);
  const EXPORT = JSON.stringify({ harness: DIGEST, mode: "pi" });
  lay(dir, {
    "trees/pi-prog/export.json": JSON.stringify({ harness: DIGEST, mode: "pi", programsOf: DIGEST }),
    "trees/pi-prog/harness/agent": null,
    "trees/pi-refused/real.json": EXPORT,
    "trees/.part-being-exported": null,
  });
  const refused = join(dir, "trees/pi-refused");
  symlinkSync("real.json", join(refused, "export.json"));
  const unread = "missing or invalid export.json";
  expect(probeStore(dir).badExports).toEqual([`pi-refused: ${unread}`]);
  rmSync(join(refused, "export.json"));
  for (const [exported, reason] of [
    ["{", unread],
    ['{"mode":"pi"}', unread],
    [JSON.stringify({ harness: DIGEST, mode: "pi", exportDigest: "0" }), "missing harness/ for exportDigest"],
  ] as const) {
    lay(refused, { "export.json": exported });
    expect(probeStore(dir).badExports).toEqual([`pi-refused: ${reason}`]);
  }
  lay(refused, { "export.json": EXPORT });
  symlinkSync(".", join(refused, "here"));
  for (const [target, escapes] of [
    [made.root, true],
    ["not-made-yet", false],
    ["here/real.json", false],
    [join(refused, "real.json"), true],
    ["../not-made-yet", true],
    ["here/../pi-prog", true],
  ] as const) {
    symlinkSync(target, join(refused, "outside"));
    const says = escapes ? ["pi-refused: escaping symlink inside exported tree"] : [];
    expect([target, probeStore(dir).badExports]).toEqual([target, says]);
    rmSync(join(refused, "outside"));
  }
  rmSync(refused, { recursive: true });
  expect(made.runScript("tools/runs/bench-store.ts", ["probe", dir])).toMatchObject({
    code: 0,
    out: containing(`"programsOf":{"pi-prog":"${DIGEST}"},"badExports":[]`),
  });
  expect(made.runScript("tools/runs/bench-store.ts", ["probe"])).toMatchObject({ code: 1 });

  const [c2, sealed] = [join(dir, "comparisons/c2"), join(dir, "sealed-professions.json")];
  const terms = (written: JsonObject): void => lay(c2, { "terms.json": JSON.stringify(written) });
  lay(dir, { comparisons: null });
  for (const [fault, reason] of [
    [() => lay(c2, { ".": null }), "comparisons/c2/terms.json: missing or symlink"],
    [() => lay(dir, { "comparisons/c2": "" }), "comparisons/c2: not a regular directory"],
    [() => terms({ sides: [] }), "comparisons/c2/terms.json: invalid terms"],
    [() => symlinkSync(made.root, sealed), "sealed-professions.json: symlink or escaping path"],
  ] as const) {
    fault();
    expect(probeStore(dir).blindCorrupt).toEqual([reason]);
    rmSync(c2, { recursive: true, force: true });
    rmSync(sealed, { force: true });
  }
  terms({ confirm: true, sides: ["base-pi-fresh"], tasks: [] });
  lay(c2, { "unblinded.json": "{}" });
  expect(probeStore(dir).blindSides["base-pi-fresh"]).toBe("c2");
});

test("bench follows a historical revert, refuses unsafe exports and reuses only qualified pairs", async () => {
  const dir = folder("preview");
  qualifiedPairs(dir);
  const made = fakeHosts();
  scratch.push(made.root);
  const run = join(made.main, ".ana", "d2", RUN);
  const log = join(run, "log.jsonl");
  const sitting = join(made.root, "sitting.sh");
  lay(made.root, { "sitting.sh": ["#!/bin/sh\necho Python 3.12\n", 0o755] });
  lay(run, { ".": null });
  const sittingCalls = () =>
    made
      .recorded()
      .filter(({ tool, args }) => tool === "ssh" && args.at(-1)?.includes("sitting.sh") === true);
  const runs = async (minPromo: number | undefined, ...args: string[]) =>
    made.runScriptAsync("tools/runs/cli.ts", args, {
      ANA_HOSTS: JSON.stringify([
        { name: "bench", ssh: "you@bench", tree: join(import.meta.dir, ".."), bun: capturedExecPath },
      ]),
      EVAL_RUNNER: JSON.stringify([{ ...STATS, store: dir, sitting, minPromo }]),
      FAKE_EXECUTE: "1",
    });
  const previews = async (code: number, flags: string, says: string): Promise<string> => {
    const ran = await runs(undefined, "bench", RUN, ...flags.split(" ").filter(Boolean));
    expect([ran.code, ran.out + ran.err]).toEqual([code, containing(says)]);
    return ran.out;
  };
  append(log, "campaign.opened", { starter: "s" });
  append(log, "comparison.started", { starter: "s" });
  append(log, "harness.promoted", { harness: DIGEST, from: "s" });
  await previews(1, "", "unsettled promotion work (");
  append(log, "comparison.reported", { session: "g-2", old: DIGEST, fresh: "new", reading: "step" });
  expect(sittingCalls()).toHaveLength(0);

  const named = `--harness ${DIGEST} --as`;
  lay(dir, {
    "comparisons/c1/terms.json": JSON.stringify({
      confirm: true,
      sides: ["base-candidate"],
      tasks: ["stat/task1"],
    }),
    "trees/pi-prog/export.json": JSON.stringify({ harness: DIGEST, mode: "pi", programsOf: DIGEST }),
    "trees/pi-prog/harness/agent/BUILT_AGENTS.md": "# forbidden\n",
  });
  await previews(1, `${named} candidate`, "base-candidate collides with blinded confirmation c1");
  await previews(1, `${named} pi-prog`, "programs-of control tree cannot carry BUILT_AGENTS.md");
  await previews(1, `${named} base-x`, "reserved baseline prefix");
  rmSync(join(dir, "trees/pi-prog"), { recursive: true });

  append(log, "comparison.reported", confirmation(DIGEST));
  append(log, "harness.promoted", { harness: "h2", from: DIGEST });
  append(log, "harness.reverted", { harness: "s", from: "h2" });
  append(log, "harness.promoted", { harness: "h3", from: "s" });
  append(log, "harness.reverted", { harness: DIGEST, from: "h3" });
  const contacted = sittingCalls().length;
  expect(settingsOf(RUN, benches({ ...STATS, name: "jobbench" })).minPromo).toBe(2);
  expect(await runs(2, "bench", RUN)).toMatchObject({
    code: 1,
    err: containing("1 retained promotion(s), below statbench's threshold of 2"),
  });
  expect(sittingCalls()).toHaveLength(contacted);

  for (const arm of ["pi-aaaaaaaa", "pi-q2"])
    lay(dir, { [`trees/${arm}/export.json`]: JSON.stringify({ harness: DIGEST, mode: "pi" }) });
  const read = "aaaaaaaa is read already as pi-q2";
  expect((await runs(undefined, "active")).out).toContain("bench statbench (bench): Python 3.12");
  expect(await runs(undefined, "pause", RUN, "--after", "reported", "--eval")).toMatchObject({
    code: 0,
    out: containing(`nothing is done without --yes\n${RUN}: ${read}`),
  });
  expect(await previews(0, "", read)).not.toContain("pi-aaaaaaaa");
  expect(sittingCalls().at(-1)?.args.at(-1)).toContain(STATS.name);
  await previews(0, "--baseline starter", "pi-aaaaaaaa");
  await expect(bench([RUN, "--max-usd", "0"])).rejects.toThrow("--max-usd takes a positive number");
  const fresh = `${named} pi-fresh --login 3`;
  await previews(0, `${fresh} --max-usd 0.5`, "cap $0.5");
  const comparisons = join(dir, "comparisons");
  renameSync(comparisons, `${comparisons}.kept`);
  symlinkSync(made.root, comparisons);
  await previews(1, fresh, "corrupt blind metadata: comparisons: symlink or escaping path");
  rmSync(comparisons);
  renameSync(`${comparisons}.kept`, comparisons);

  append(log, "campaign.opened", {
    starter: "s",
    solver: { model: "openai-codex/gpt-6.2-sol", effort: "high" },
    externalWebSearch: true,
  });
  append(log, "build.checkpoint", { session: "b-9", harness: OTHER });
  await previews(0, "--harness promoted --as pi-q2", "the store holds pi-q2 already");
  const latest = "--harness latest --as pi-fresh --judge-effort low";
  const solved = await previews(0, latest, `${RUN} bbbbbbbb read outside`);
  expect(solved).toContain("on login codex, for ");
  expect(solved).toContain(
    "cap $250 --solver 'openai-codex/gpt-6.2-sol' --effort 'high' --external-web-search --judge-effort 'low'\n",
  );
  const archive = join(made.main, "data", "runs", "here", RUN);
  mkdirSync(dirname(archive), { recursive: true });
  renameSync(run, archive);
  await previews(1, latest, "bench: cannot locate a campaign without its answer");
  lay(archive, { [`states/${OTHER}`]: null });
  expect(await previews(0, latest, "")).toBe(solved);
});
