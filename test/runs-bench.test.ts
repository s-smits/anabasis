import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { benchesOf } from "../tools/runs/host-config.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import {
  bench,
  benchEligibilityOf,
  benchMinPromo,
  completedBenchPairs,
  conditionOf,
  defaultBenchLabel,
  heldAs,
  JOBBENCH_TASKS,
  parseProbeOutput,
  type Plan,
  probed,
  resolveHarnessSelector,
  settingsOf,
  stepsOf,
  walk,
} from "../tools/runs/bench.ts";
import { openHarness } from "../src/harness/open.ts";
import { isAuthenticForeignBinaryHead, placeOf } from "../src/harness/place.ts";
import { sha256, sha256OfFile, treeContent } from "../src/meta/digest.ts";
import { hashJsonValue } from "../src/meta/stable-json.ts";
import { asRecord, isNumber, type JsonObject } from "../src/meta/json-shape.ts";
import { capturedJsonParse } from "../src/meta/json-runtime.ts";
import { writeBare } from "../src/harness/starter.ts";
import {
  BARE_HARNESS_DIGEST,
  contractFilterFor,
  criteriaOfDetails,
  JOBBENCH_CANONICAL_MAX,
  qualifiedPairsInStore,
  registeredBlindConfirmSides,
  validateArmName,
} from "../tools/runs/bench-store.ts";
import {
  baselineRecordProvenanceOk,
  recordedSpendMatchesSummary,
  validateTaskId,
} from "../tools/runs/bench-contract.ts";
import {
  armExportProvenanceMatches,
  deliveredTrajFile,
  withheldConfirmationFor,
} from "../tools/runs/bench-confirm.ts";
import {
  AMBIGUOUS_JUDGE_DETAILS,
  armRubricKey,
  inspectJudgeDetails,
  lockMatchesRecords,
  resolveJudgeDetailsFile,
  validateJudgeDetails,
} from "../tools/runs/bench-locks.ts";
import { PROVISION_REBUILT_SCRIPT } from "../tools/runs/bench-provision.ts";
import { judgeRecordFault } from "../studies/harness2/levels.ts";
import {
  fairTasksOf,
  parseTasksFlag,
  PROBE_SCRIPT,
  renderBenchTableLines,
} from "../tools/runs/bench-table.ts";
import { progressOf } from "../tools/runs/summary.ts";
import { runSync } from "../src/meta/subprocess.ts";

const scratch: string[] = [];
const HOSTS = JSON.stringify([
  { name: "builder", ssh: "you@builder", tree: "~/src/anabasis", bun: "~/.bun/bin/bun" },
  { name: "bench", ssh: "you@bench", tree: "~/src/anabasis", bun: "~/.bun/bin/bun" },
]);
const RUN = "stats-fresh-opus-builder";
const DIGEST = "a".repeat(64);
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

  test("the machine is asked first, and nothing is spent before both dry runs", async () => {
    const steps = text(planOf());
    expect(said(planOf())).toEqual([
      "the benchmark's machine is idle",
      "export ref-a1 for linux-x64 on builder",
      "carry ref-a1 into the store on bench",
      "clear the export's stage",
      "dry run of ref-a1",
      "dry run of base-ref-a1",
      "roll ref-a1, then base-ref-a1, on login 2",
    ]);
    expect(steps.map((step) => step.includes("--yes"))).toEqual([
      ...Array.from({ length: 6 }, () => false),
      true,
    ]);
    expect(steps[1]).toContain("you@builder");
    expect(steps[1]).toContain(String.raw`--arm '\''pi:stats-fresh-opus-builder'\''`);
    expect(steps[1]).toContain(String.raw`--for '\''linux-x64'\'' --python '\''3.12'\''`);
    expect(steps[1]).toContain(`ana-outside-read-ref-a1-${String(runtimeProcess.pid)}`);
    expect(steps[2]).toContain("fcntl.flock");
    expect(steps[2]).toContain(".lock-{label}");
    expect(steps[2]).toContain("mv ");
    expect(steps[6]).toContain("printf ");
    expect(steps[6]).not.toContain('echo "rolling in process');
    const spacedStore = mkdtempSync(join(tmpdir(), "ana-bench space "));
    scratch.push(spacedStore);
    const spacedPlan = stepsOf(planOf({ runner: undefined, store: `'${spacedStore}'` }));
    const spacedCmd = spacedPlan[2]?.command[2] ?? "";
    const receiverCmd = spacedCmd.slice(spacedCmd.indexOf(" | '/bin/sh'") + 3);
    expect(receiverCmd).toContain("fcntl.flock");
    const lockedTree = join(spacedStore, "trees");
    mkdirSync(lockedTree, { recursive: true });
    const holder = Bun.spawn(
      [
        "python3",
        "-c",
        'import fcntl, os, sys; fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600); fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); print("LOCKED", flush=True); sys.stdin.read()',
        join(lockedTree, ".lock-ref-a1"),
      ],
      { stdin: "pipe", stdout: "pipe" },
    );
    try {
      const reader = holder.stdout.getReader();
      await reader.read();
      reader.releaseLock();
      const contender = runSync(["bash", "-c", `printf '' | ${receiverCmd}`]);
      expect(contender.exitCode).not.toBe(0);
      expect(new TextDecoder().decode(contender.stderr)).toContain("export lock held for ref-a1");
    } finally {
      await holder.stdin.end();
      holder.kill();
      await holder.exited;
    }
    const badLaunch = stepsOf(planOf({ runner: undefined, store: "'/dev/null/no-such-dir'" }))[6];
    expect(badLaunch).toBeDefined();
    const failedLaunch = runSync([...(badLaunch?.command ?? [])]);
    expect(failedLaunch.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(failedLaunch.stdout)).toBe("");
    const bareDir = mkdtempSync(join(tmpdir(), "ana-bare-pin-"));
    scratch.push(bareDir);
    writeBare(bareDir);
    expect((await openHarness(bareDir)).digest).toBe(BARE_HARNESS_DIGEST);
    expect(() => validateArmName("foo_")).toThrow(/plain label/u);
    expect(() => validateArmName("_foo")).toThrow(/plain label/u);
    expect(() => validateArmName("base-exp", { allowBaselinePrefix: false })).toThrow(
      /reserved baseline prefix/u,
    );
    expect(() => validateArmName("starter-exp", { allowBaselinePrefix: false })).toThrow(
      /reserved baseline prefix/u,
    );
    expect(() => validateArmName("base-exp", { allowBaselinePrefix: true })).not.toThrow();
    expect(steps[4]).toContain(String.raw`--arm '\''pi:stats-fresh-opus-builder'\''`);
    expect(steps[4]).toContain("--max-usd");
    expect(steps[4]).toContain("--peer");
    expect(steps[4]).toContain("base-ref-a1");
    expect(steps[5]).toContain(String.raw`--arm '\''pi:base'\''`);
    expect(steps[5]).toContain("--peer");
    expect(steps[5]).toContain("ref-a1");
    expect(steps[6]).toContain("you@bench");
    expect(steps[6]).toContain(`pi:${RUN}`);
    expect(steps[6]).toContain("pi:base");
    expect(steps[6]).toContain("--yes && ");
    expect(steps[6]).not.toContain("--yes; ");
    expect([
      conditionOf({}),
      conditionOf({ runtime: "pi", solver: "opus", effort: "high" }),
      conditionOf({ judgeEffort: "low" }),
      conditionOf({ runtime: "pi-durable", cap: 99 }),
    ]).toEqual(["claude-code", "pi (opus@high)", "claude-code, judged at low", "pi-durable, cap 99"]);
    const low = text(planOf({ judged: " --judge-effort low" }));
    expect(low.map((step) => (step.match(/--judge-effort low/gu) ?? []).length)).toEqual([
      0, 0, 0, 0, 1, 1, 2,
    ]);
    const codex = text(planOf({ solveFlags: " --solver 'openai-codex/gpt-6.2-sol' --effort 'xhigh'" }));
    expect(
      codex.map(
        (step) =>
          (step.match(/--solver [^ ]*openai-codex\/gpt-6\.2-sol[^ ]* --effort [^ ]*xhigh/gu) ?? []).length,
      ),
    ).toEqual([0, 0, 0, 0, 1, 1, 2]);
    expect(steps.every((step) => !step.includes("--solver"))).toBe(true);
  });

  test("native pi supports starter fallback and refuses unknown baseline names", async () => {
    const starterSteps = text(planOf({ label: "pi-ref-a1", baseline: "starter" }));
    expect(starterSteps[5]).toContain(String.raw`--arm '\''pi:starter'\''`);
    expect(starterSteps[6]).toContain("starter-pi-ref-a1");

    await expect(bench([RUN, "--baseline", "other"])).rejects.toThrow(/--baseline takes base or starter/u);
  });

  test("a read that waits looks again while an arm holds the machine, and one that does not refuses", () => {
    const [waits] = text(planOf({ wait: true }));
    const [refuses] = text(planOf());
    expect(waits).toContain("while out=$(");
    expect(waits).toContain("|| exit $?;");
    expect(waits).toContain('head -n 1)" != idle ]; do sleep 300; done');
    expect(refuses).toContain("exit 1");
    expect(said(planOf({ wait: true })).slice(1)).toEqual(said(planOf()).slice(1));
    const idleStep = stepsOf(planOf({ runner: undefined, sitting: "sh -c 'echo idle; exit 42' _" }))[0];
    expect(runSync([...(idleStep?.command ?? [])]).exitCode).not.toBe(0);
    const waitFailStep = stepsOf(
      planOf({ runner: undefined, wait: true, sitting: "sh -c 'echo busy; exit 7' _" }),
    )[0];
    expect(runSync([...(waitFailStep?.command ?? [])]).exitCode).toBe(7);
    const badExitDir = mkdtempSync(join(tmpdir(), "ana-bench-badexit-"));
    scratch.push(badExitDir);
    const immediateFail = stepsOf(
      planOf({ runner: undefined, store: `'${badExitDir}'`, sitting: "sh -c 'exit 42' _" }),
    )[6];
    const immediateOut = runSync([...(immediateFail?.command ?? [])]);
    expect(immediateOut.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(immediateOut.stdout)).toBe("");
  });

  test("a failed dry run starts nothing", async () => {
    const ran: string[] = [];
    const failing = walk(stepsOf(planOf()), (command) => {
      const words = command.join(" ");
      ran.push(words);
      return Promise.resolve(words.includes("--dry-run") ? 1 : 0);
    });
    await expect(failing).rejects.toThrow("dry run of ref-a1: exit 1; none of the 2 steps after it ran");
    expect(ran).toHaveLength(5);
    expect(ran.some((words) => words.includes("--yes"))).toBe(false);
  });

  test("completedBenchPairs pairs base- and starter- baselines by exact tasks until a store scoring covers them", async () => {
    const store = mkdtempSync(join(tmpdir(), "ana-bench-scores-"));
    scratch.push(store);
    const put = (arm: string, task: string, runtime?: string, judgeEffort?: string) => {
      mkdirSync(join(store, "judged", arm), { recursive: true });
      writeFileSync(
        join(store, "judged", arm, `${task}.json`),
        `${JSON.stringify({ arm, task, label: `${arm}__${task.replace("/", "__")}`, runtime, judgeEffort, points: 10, total: 20, delivered: true })}\n`,
      );
    };
    put("ref-a1", "t1");
    put("starter-ref-a1", "t1");
    put("starter-ref-a1", "t2");
    put("pi-a2", "t1", "pi-durable");
    put("base-pi-a2", "t1", "pi-durable");
    put("pi-mixed", "t1", "pi-durable");
    put("starter-pi-mixed", "t1", "claude-code");
    put("pi-self-mixed", "t1", "pi-durable");
    put("pi-self-mixed", "t2", "claude-code");
    put("base-pi-self-mixed", "t1", "pi-durable");
    put("base-pi-self-mixed", "t2", "pi-durable");
    put("pi-low", "t1", "pi-durable", "low");
    put("base-pi-low", "t1", "pi-durable");
    expect(completedBenchPairs(store)).toEqual([{ label: "pi-a2", baseline: "base-pi-a2" }]);
    put("base-pi-low", "t1", "pi-durable", "low");
    expect(completedBenchPairs(store)).toEqual([
      { label: "pi-a2", baseline: "base-pi-a2" },
      { label: "pi-low", baseline: "base-pi-low" },
    ]);
    rmSync(join(store, "judged", "pi-low"), { recursive: true, force: true });
    put("ref-a1", "t2");
    expect(completedBenchPairs(store)).toEqual([
      { label: "pi-a2", baseline: "base-pi-a2" },
      { label: "ref-a1", baseline: "starter-ref-a1" },
    ]);
    mkdirSync(join(store, "scored"), { recursive: true });
    writeFileSync(
      join(store, "scored", "pi-a2.txt"),
      `${renderBenchTableLines(store, undefined, ["pi-a2", "base-pi-a2"]).join("\n")}\n`,
    );
    expect(completedBenchPairs(store)).toEqual([{ label: "ref-a1", baseline: "starter-ref-a1" }]);
    put("pi-a2", "t2", "pi-durable");
    put("base-pi-a2", "t2", "pi-durable");
    mkdirSync(join(store, "judged", "corrupt-arm"), { recursive: true });
    writeFileSync(join(store, "judged", "corrupt-arm", "t1.json"), "{not-json");
    expect(completedBenchPairs(store)).toEqual([
      { label: "pi-a2", baseline: "base-pi-a2" },
      { label: "ref-a1", baseline: "starter-ref-a1" },
    ]);
    const elsewhere = mkdtempSync(join(tmpdir(), "ana-bench-elsewhere-"));
    scratch.push(elsewhere);
    for (const arm of ["ref-b1", "starter-ref-b1"]) {
      mkdirSync(join(elsewhere, "judged", arm), { recursive: true });
      writeFileSync(
        join(elsewhere, "judged", arm, "t1.json"),
        `${JSON.stringify({ arm, task: "t1", points: 10, total: 20, delivered: true })}\n`,
      );
    }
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
    expect(readFileSync(join(store, "scored", "ref-a1.txt"), "utf8")).toStartWith("all 2\n");
    await expect(bench(["--bench", "no-such-bench"])).rejects.toThrow("no benchmark no-such-bench");
  });

  test("heldAs and parseProbeOutput deduplicate only validated native pi reads, reject mixed judge/effort/missing buildJson, and resolve symbolic selectors", () => {
    const probeCmd = probed({ sitting: "bin/sitting.sh", store: "bench/store" });
    expect(probeCmd).toContain("python3 -c");
    expect(probeCmd).toContain("buildJson");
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
      heldAs(store, "programs-of:B", "pi-aaaaaaaa", {
        as: "pi-aaaaaaaa",
        modes,
        programsOf: progMap,
      }),
    ).toThrow(/not programs-of:B/u);
    expect(() =>
      heldAs(store, "programs-of:B", "pi-aaaaaaaa", {
        as: "pi-aaaaaaaa",
        modes,
      }),
    ).toThrow(/not programs-of:B/u);
    expect(() =>
      heldAs(progStore, "B", "pi-programs-aaaaaaaa", {
        as: "pi-programs-aaaaaaaa",
        modes: progModes,
        programsOf: progMap,
      }),
    ).toThrow(/for programs-of:aaaaaaaa, not B/u);
    expect(() =>
      heldAs(progStore, "programs-of:B", "pi-programs-aaaaaaaa", {
        as: "pi-programs-aaaaaaaa",
        modes: progModes,
        programsOf: progMap,
      }),
    ).toThrow(/for programs-of:aaaaaaaa, not programs-of:B/u);
    expect(
      heldAs(progStore, `programs-of:${DIGEST}`, "pi-programs-aaaaaaaa", {
        as: "pi-programs-aaaaaaaa",
        modes: progModes,
        programsOf: progMap,
      }),
    ).toEqual({ again: [], held: "c".repeat(64), legacy: [] });
    expect(
      heldAs(store, DIGEST, "pi-other", {
        modes,
        completed: new Set<string>(),
      }),
    ).toEqual({ again: [], held: null, legacy: ["aaaaaaaa"] });
    expect(
      heldAs(store, DIGEST, "pi-other", {
        modes,
        completed: new Set(["pi-aaaaaaaa"]),
      }),
    ).toEqual({ again: ["pi-aaaaaaaa"], held: null, legacy: ["aaaaaaaa"] });

    const lines: string[] = [
      "Linux x86_64",
      "3.12",
      `EXPORT ${JSON.stringify({ label: "pi-good", harness: DIGEST, mode: "pi", campaign: RUN, programsOf: null, buildJson: true, buildOf: RUN, buildUsd: 1 })}`,
      `EXPORT ${JSON.stringify({ label: "base-pi-good", harness: BARE_HARNESS_DIGEST, mode: "pi", campaign: null, programsOf: null, buildJson: true, buildOf: "base", buildUsd: 0 })}`,
      `EXPORT ${JSON.stringify({ label: "pi-bad-build", harness: DIGEST, mode: "pi", campaign: RUN, programsOf: null, buildJson: true, buildOf: "other-run", buildUsd: 1 })}`,
      `EXPORT ${JSON.stringify({ label: "pi-diff-rubric", harness: DIGEST, mode: "pi", campaign: RUN, programsOf: null, buildJson: true, buildOf: RUN, buildUsd: 1 })}`,
      `EXPORT ${JSON.stringify({ label: "pi-pr1335", harness: DIGEST, mode: "pi", campaign: RUN, programsOf: null, buildJson: true, buildOf: RUN, buildUsd: 1 })}`,
      `EXPORT ${JSON.stringify({ label: "pi-wrong-digest", harness: DIGEST, mode: "pi", campaign: RUN, programsOf: null, buildJson: true, buildOf: RUN, buildUsd: 1 })}`,
      `EXPORT ${JSON.stringify({ label: "pi-half-transfer", harness: DIGEST, mode: "pi", campaign: RUN, programsOf: null, buildJson: false })}`,
      `LOCK ${JSON.stringify({ arm: "pi-diff-rubric", raw: { arm: "pi-diff-rubric", harness: DIGEST, condition: "pi-durable (claude/claude-opus-5-5@medium)", cap: 200_000, rubrics: Object.fromEntries(JOBBENCH_TASKS.map((t) => [t, "a".repeat(64)])) } })}`,
      `LOCK ${JSON.stringify({ arm: "base-pi-diff-rubric", raw: { arm: "base-pi-diff-rubric", harness: BARE_HARNESS_DIGEST, condition: "pi-durable (claude/claude-opus-5-5@medium)", cap: 200_000, rubrics: Object.fromEntries(JOBBENCH_TASKS.map((t) => [t, "b".repeat(64)])) } })}`,
    ];
    for (const [idx, task] of JOBBENCH_TASKS.entries()) {
      const file = `${task.replace("/", "__")}.json`;
      const total = JOBBENCH_CANONICAL_MAX.get(task) ?? 50;
      const labelFor = (arm: string) => `${arm}__${task.replace("/", "__")}`;
      lines.push(
        `JUDGED ${JSON.stringify({ armDir: "pi-good", file, raw: { arm: "pi-good", task, label: labelFor("pi-good"), harness: DIGEST, runtime: "pi-durable", solver: "claude/claude-opus-5-5", effort: "medium", points: 30, total, solveUsd: 1, judgeUsd: 5, delivered: true, cut: [], peeked: [], build: { of: RUN, usd: 1 } } })}`,
        `JUDGED ${JSON.stringify({ armDir: "base-pi-good", file, raw: { arm: "base-pi-good", task, label: labelFor("base-pi-good"), harness: BARE_HARNESS_DIGEST, runtime: "pi-durable", solver: "claude/claude-opus-5-5", effort: "medium", points: 25, total, solveUsd: 1, judgeUsd: 5, delivered: true, cut: [], peeked: [], build: { of: "base", usd: 0 } } })}`,
        `JUDGED ${JSON.stringify({ armDir: "pi-bad-build", file, raw: { arm: "pi-bad-build", task, label: labelFor("pi-bad-build"), harness: DIGEST, runtime: "pi-durable", solver: "claude/claude-opus-5-5", effort: "medium", points: 30, total, solveUsd: 1, judgeUsd: 5, delivered: true, cut: [], peeked: [], build: { of: "other-run", usd: 1 } } })}`,
        `JUDGED ${JSON.stringify({ armDir: "base-pi-bad-build", file, raw: { arm: "base-pi-bad-build", task, label: labelFor("base-pi-bad-build"), harness: BARE_HARNESS_DIGEST, runtime: "pi-durable", solver: "claude/claude-opus-5-5", effort: "medium", points: 25, total, solveUsd: 1, judgeUsd: 5, delivered: true, cut: [], peeked: [], build: { of: "base", usd: 0 } } })}`,
        `JUDGED ${JSON.stringify({ armDir: "pi-diff-rubric", file, raw: { arm: "pi-diff-rubric", task, label: labelFor("pi-diff-rubric"), harness: DIGEST, runtime: "pi-durable", solver: "claude/claude-opus-5-5", effort: "medium", points: 30, total, solveUsd: 1, judgeUsd: 5, delivered: true, cut: [], peeked: [], build: { of: RUN, usd: 1 } } })}`,
        `JUDGED ${JSON.stringify({ armDir: "base-pi-diff-rubric", file, raw: { arm: "base-pi-diff-rubric", task, label: labelFor("base-pi-diff-rubric"), harness: BARE_HARNESS_DIGEST, runtime: "pi-durable", solver: "claude/claude-opus-5-5", effort: "medium", points: 25, total, solveUsd: 1, judgeUsd: 5, delivered: true, cut: [], peeked: [], build: { of: "base", usd: 0 } } })}`,
        `JUDGED ${JSON.stringify({ armDir: "pi-self-base", file, raw: { arm: "pi-self-base", task, label: labelFor("pi-self-base"), harness: DIGEST, runtime: "pi-durable", solver: "claude/claude-opus-5-5", effort: "medium", points: 30, total, solveUsd: 1, judgeUsd: 5, delivered: true, cut: [], peeked: [], build: { of: RUN, usd: 1 } } })}`,
        `JUDGED ${JSON.stringify({ armDir: "base-pi-self-base", file, raw: { arm: "base-pi-self-base", task, label: labelFor("base-pi-self-base"), harness: DIGEST, runtime: "pi-durable", solver: "claude/claude-opus-5-5", effort: "medium", points: 25, total, solveUsd: 1, judgeUsd: 5, delivered: true, cut: [], peeked: [] } })}`,
        `JUDGED ${JSON.stringify({ armDir: "pi-null-spend", file, raw: { arm: "pi-null-spend", task, label: labelFor("pi-null-spend"), harness: DIGEST, runtime: "pi-durable", solver: "claude/claude-opus-5-5", effort: "medium", points: 30, total, solveUsd: 1, judgeUsd: null, delivered: true, cut: [], peeked: [], build: { of: RUN, usd: 1 } } })}`,
        `JUDGED ${JSON.stringify({ armDir: "base-pi-null-spend", file, raw: { arm: "base-pi-null-spend", task, label: labelFor("base-pi-null-spend"), harness: BARE_HARNESS_DIGEST, runtime: "pi-durable", solver: "claude/claude-opus-5-5", effort: "medium", points: 25, total, solveUsd: 1, judgeUsd: 5, delivered: true, cut: [], peeked: [], build: { of: "base", usd: 0 } } })}`,
        `JUDGED ${JSON.stringify({ armDir: "pi-wrong-digest", file, raw: { arm: "pi-wrong-digest", task, label: labelFor("pi-wrong-digest"), harness: OTHER, runtime: "pi-durable", solver: "claude/claude-opus-5-5", effort: "medium", points: 30, total, solveUsd: 1, judgeUsd: 5, delivered: true, cut: [], peeked: [], build: { of: RUN, usd: 1 } } })}`,
        `JUDGED ${JSON.stringify({ armDir: "base-pi-wrong-digest", file, raw: { arm: "base-pi-wrong-digest", task, label: labelFor("base-pi-wrong-digest"), harness: BARE_HARNESS_DIGEST, runtime: "pi-durable", solver: "claude/claude-opus-5-5", effort: "medium", points: 25, total, solveUsd: 1, judgeUsd: 5, delivered: true, cut: [], peeked: [], build: { of: "base", usd: 0 } } })}`,
        `JUDGED ${JSON.stringify({ armDir: "pi-pr1335", file, raw: { arm: "pi-pr1335", task, label: labelFor("pi-pr1335"), harness: DIGEST, runtime: "pi-durable", ...(idx < 5 ? { judgeEffort: "low" } : {}), points: 30, total, solveUsd: 1, judgeUsd: 5, delivered: true, cut: [], peeked: [], build: { of: RUN, usd: 1 } } })}`,
        `JUDGED ${JSON.stringify({ armDir: "base-pi-pr1335", file, raw: { arm: "base-pi-pr1335", task, label: labelFor("base-pi-pr1335"), harness: BARE_HARNESS_DIGEST, runtime: "pi-durable", points: 25, total, solveUsd: 1, judgeUsd: 5, delivered: true, cut: [], peeked: [], build: { of: "base", usd: 0 } } })}`,
      );
    }
    const probeMed = parseProbeOutput(
      lines.join("\n"),
      contractFilterFor("jobbench", { expectedRuntime: "pi-durable (claude/claude-opus-5-5@medium)" }),
    );
    expect(probeMed.completed).toEqual(new Set(["pi-good"]));
    expect(probeMed.badBuildJson.has("pi-bad-build")).toBe(true);
    expect(probeMed.missingBuildJson.has("pi-half-transfer")).toBe(true);
    const probeHigh = parseProbeOutput(
      lines.join("\n"),
      contractFilterFor("jobbench", { expectedRuntime: "pi-durable" }),
    );
    expect(probeHigh.completed.size).toBe(0);

    const selEvents: LogEvent[] = [
      { at: "2026-12-13T00:00:00.000Z", kind: "harness.version", data: { version: DIGEST } },
      { at: "2026-12-13T00:00:01.000Z", kind: "harness.version", data: { version: OTHER } },
    ];
    expect(resolveHarnessSelector(selEvents, "starter")).toBe(BARE_HARNESS_DIGEST);
    expect(resolveHarnessSelector(selEvents, "programs-of:B")).toBe(`programs-of:${DIGEST}`);
    expect(resolveHarnessSelector(selEvents, "programs-of:C")).toBe(`programs-of:${OTHER}`);
    expect(resolveHarnessSelector(selEvents, OTHER.slice(0, 8))).toBe(OTHER);
    expect(() => resolveHarnessSelector(selEvents, "programs-of:Z", { strict: true })).toThrow(
      /unresolved or ambiguous/u,
    );
  });

  test("benchEligibilityOf enforces retained promotions, settles starter obligations, and rejects reverts", () => {
    const AT = "2026-12-13T00:00:00.000Z";
    const STARTER = "0".repeat(64);
    const P1 = "1".repeat(64);
    const P2 = "2".repeat(64);
    const open: LogEvent = { at: AT, kind: "campaign.opened", data: { starter: STARTER } };
    const promo = (harness: string, from: string): LogEvent => ({
      at: AT,
      kind: "harness.promoted",
      data: { harness, from, rests: [] },
    });
    const starterCheck = (session: string, ref: string, confirmed: boolean): LogEvent[] => [
      { at: AT, kind: "comparison.started", data: { session, starter: STARTER, old: ref, fresh: STARTER } },
      {
        at: AT,
        kind: "comparison.reported",
        data: {
          session,
          old: ref,
          fresh: STARTER,
          starter: STARTER,
          reading: "no-step",
          scored: { differences: Array.from({ length: 8 }, () => (confirmed ? -1000 : 1000)) },
          level: 0.02,
        },
      },
    ];
    const reverted: LogEvent = {
      at: AT,
      kind: "harness.reverted",
      data: { harness: STARTER, from: P1, reason: "unconfirmed" },
    };

    expect(benchMinPromo({ name: "jobbench" })).toBe(2);
    expect(benchMinPromo({ name: "other" })).toBe(1);
    expect(benchMinPromo({ name: "jobbench", minPromo: 3 })).toBe(3);

    expect(benchEligibilityOf([open], 2)).toMatchObject({ eligible: false, harness: null, retained: [] });
    expect(benchEligibilityOf([open, promo(P1, STARTER), reverted], 1)).toMatchObject({
      eligible: false,
      harness: null,
      retained: [],
    });
    expect(benchEligibilityOf([open, promo(P1, STARTER), promo(P2, P1)], 2)).toMatchObject({
      eligible: false,
      harness: P2,
      retained: [P1, P2],
    });
    expect(benchEligibilityOf([open, promo(P1, STARTER), ...starterCheck("g-2", P1, true)], 2)).toMatchObject(
      {
        eligible: false,
        harness: P1,
        retained: [P1],
      },
    );
    expect(
      benchEligibilityOf(
        [
          open,
          promo(P1, STARTER),
          ...starterCheck("g-2", P1, true),
          promo(P2, P1),
          ...starterCheck("g-4", P2, true),
        ],
        2,
      ),
    ).toMatchObject({
      eligible: true,
      harness: P2,
      retained: [P1, P2],
      pending: [],
    });
    const P3 = "3".repeat(64);
    const skippedRevert: LogEvent[] = [
      open,
      promo(P1, STARTER),
      ...starterCheck("g-2", P1, true),
      promo(P2, P1),
      promo(P3, P2),
      { at: AT, kind: "harness.reverted", data: { harness: P1, from: P3, reason: "skipped-revert" } },
    ];
    expect(benchEligibilityOf(skippedRevert, 2)).toMatchObject({
      eligible: false,
      harness: P1,
      retained: [P1],
    });
    expect(progressOf({ live: false }, skippedRevert, Date.parse(AT)).promotions).toBe(1);
    const historicalReactivated: LogEvent[] = [
      open,
      promo(P1, STARTER),
      ...starterCheck("g-2", P1, true),
      promo(STARTER, P1),
      promo(P2, STARTER),
      { at: AT, kind: "harness.reverted", data: { harness: P1, from: P2, reason: "historical" } },
    ];
    expect(benchEligibilityOf(historicalReactivated, 1)).toMatchObject({
      eligible: true,
      harness: P1,
      retained: [P1],
    });
    expect(benchEligibilityOf([open, promo(P1, STARTER), promo(STARTER, P1)], 1)).toMatchObject({
      eligible: false,
      harness: null,
      retained: [],
    });
    expect(
      progressOf({ live: false }, [open, promo(P1, STARTER), promo(STARTER, P1)], Date.parse(AT)).promotions,
    ).toBe(0);
    expect(
      benchEligibilityOf(
        [
          open,
          promo(P1, STARTER),
          promo(P2, P1),
          { at: AT, kind: "comparison.started", data: { session: "g-5", old: P2, fresh: P3 } },
          { at: AT, kind: "campaign.ended", data: { ending: "stop" } },
        ],
        2,
      ),
    ).toMatchObject({ eligible: false, pending: ["an open comparison"], terminalEnding: "stop" });
    expect(
      benchEligibilityOf(
        [
          open,
          promo(P1, STARTER),
          promo(P2, P1),
          { at: AT, kind: "campaign.ended", data: { ending: "environment" } },
        ],
        2,
      ),
    ).toMatchObject({ eligible: false, harness: P2, retained: [P1, P2], terminalEnding: null });
    expect(
      benchEligibilityOf(
        [
          open,
          promo(P1, STARTER),
          ...starterCheck("g-2", P1, true),
          promo(P2, P1),
          ...starterCheck("g-4", P2, true),
          { at: AT, kind: "comparison.started", data: { session: "g-5", old: P2, fresh: P3 } },
        ],
        2,
      ),
    ).toMatchObject({ eligible: false, pending: ["an open comparison"], harness: P2 });
    expect(
      benchEligibilityOf(
        [
          open,
          promo(P1, STARTER),
          promo(P2, P1),
          { at: AT, kind: "campaign.ended", data: { ending: "budget" } },
        ],
        2,
      ),
    ).toMatchObject({
      eligible: true,
      confirmed: false,
      terminalEnding: "budget",
      harness: P2,
      retained: [P1, P2],
      pending: [],
    });
  });

  test("completedBenchPairs enforces strict record schema, exact 8 canonical tasks, delivery, and complete scored tables under JOBBENCH_TASKS", () => {
    const store = mkdtempSync(join(tmpdir(), "ana-bench-jobbench-"));
    scratch.push(store);
    const put = (
      arm: string,
      task: string,
      extra: {
        readonly delivered?: boolean;
        readonly runtime?: string;
        readonly harness?: string;
        readonly points?: number | null;
        readonly total?: number | null;
        readonly fileTask?: string;
        readonly buildOf?: string;
        readonly peeked?: readonly string[];
        readonly cap?: number | string;
        readonly label?: string;
        readonly judgeUsd?: number;
      } = {},
    ) => {
      mkdirSync(join(store, "judged", arm), { recursive: true });
      const file = `${(extra.fileTask ?? task).replace("/", "__")}.json`;
      const defaultTotal = JOBBENCH_CANONICAL_MAX.get(task) ?? 50;
      const row = {
        arm,
        task,
        label: extra.label ?? `${arm}__${task.replace("/", "__")}`,
        harness: extra.harness ?? (arm.startsWith("base-") ? BARE_HARNESS_DIGEST : DIGEST),
        runtime: extra.runtime ?? "pi-durable",
        ...(extra.points === null ? {} : { points: extra.points ?? 30 }),
        ...(extra.total === null ? {} : { total: extra.total ?? defaultTotal }),
        solveUsd: 1,
        judgeUsd: extra.judgeUsd ?? 5,
        ...(extra.delivered === undefined ? { delivered: true } : { delivered: extra.delivered }),
        cut: [],
        peeked: extra.peeked ?? [],
        ...(extra.cap === undefined ? {} : { cap: extra.cap }),
        ...(extra.buildOf !== undefined
          ? extra.buildOf === ""
            ? {}
            : { build: { of: extra.buildOf, usd: 0 } }
          : { build: { of: arm.startsWith("base-") ? "base" : RUN, usd: 0 } }),
      };
      writeFileSync(join(store, "judged", arm, file), `${JSON.stringify(row)}\n`);
      const treeDir = join(store, "trees", arm);
      if (!existsSync(join(treeDir, "export.json"))) {
        mkdirSync(treeDir, { recursive: true });
        const expBuildOf =
          extra.buildOf !== undefined
            ? extra.buildOf === ""
              ? null
              : extra.buildOf
            : arm.startsWith("base-")
              ? "base"
              : RUN;
        writeFileSync(
          join(treeDir, "export.json"),
          `${JSON.stringify({
            harness: row.harness,
            mode: row.runtime.startsWith("pi-durable") ? "pi" : "claude",
            campaign: expBuildOf === "base" || expBuildOf === "starter" ? null : expBuildOf,
          })}\n`,
        );
        if (expBuildOf !== null) {
          writeFileSync(
            join(store, "trees", `${arm}.build.json`),
            `${JSON.stringify({ of: expBuildOf, usd: 0 })}\n`,
          );
        }
      }
    };
    for (const task of JOBBENCH_TASKS.slice(0, 2)) {
      put("pi-subset", task);
      put("base-pi-subset", task);
    }
    for (const [idx, task] of JOBBENCH_TASKS.entries()) {
      put("pi-full", task);
      put("base-pi-full", task);
      put("pi-undelivered", task, idx === 0 ? { delivered: false } : {});
      put("base-pi-undelivered", task);
      put("pi-no-score", task, idx === 0 ? { points: null, total: null } : {});
      put("base-pi-no-score", task);
      put("pi-wrong-max", task, { points: 1, total: 1 });
      put("base-pi-wrong-max", task, { points: 1, total: 1 });
      put("pi-peeked", task, idx === 0 ? { peeked: ["RUBRICS.json"] } : {});
      put("base-pi-peeked", task);
      put("pi-fake-base", task);
      put("base-pi-fake-base", task, idx === 0 ? { buildOf: "starter" } : {});
      put("pi-mixed-harness", task, { harness: idx === 0 ? "b".repeat(64) : DIGEST });
      put("base-pi-mixed-harness", task);
      put("pi-wrong-file", idx === 0 ? (JOBBENCH_TASKS[1] ?? task) : task, { fileTask: task });
      put("base-pi-wrong-file", task);
      put("cc-legacy", task, { runtime: "claude-code" });
      put("base-cc-legacy", task, { runtime: "claude-code" });
      put("pi-starter-only", task);
      put("starter-pi-starter-only", task, { harness: "c".repeat(64), buildOf: "starter" });
      put("pi-bad-cap", task);
      put("base-pi-bad-cap", task, { cap: 99 });
      put("pi-str-cap", task, { cap: "500000" });
      put("base-pi-str-cap", task);
      put("pi-neg-usd", task, { judgeUsd: -1 });
      put("base-pi-neg-usd", task);
      put("pi-stolen-label", task, { label: `base-pi-stolen-label__${task.replace("/", "__")}` });
      put("base-pi-stolen-label", task);
      put("pi-empty-digest", task, { harness: "" });
      put("base-pi-empty-digest", task);
      put("pi-prefix-bare", task, { harness: BARE_HARNESS_DIGEST.slice(0, 8) });
      put("base-pi-prefix-bare", task);
      put("pi-upper-bare", task, { harness: BARE_HARNESS_DIGEST.toUpperCase() });
      put("base-pi-upper-bare", task);
      put("pi-no-build", task, { buildOf: "" });
      put("base-pi-no-build", task);
      put("pi-nine", task);
      put("base-pi-nine", task);
    }
    put("pi-nine", "extra/task9");
    put("base-pi-nine", "extra/task9");
    mkdirSync(join(store, "scored"), { recursive: true });
    writeFileSync(join(store, "scored", "pi-full.txt"), "corrupt-no-header\n");
    expect(completedBenchPairs(store, JOBBENCH_TASKS, { baselineTier: "baseStarter" })).toEqual([]);
    expect(completedBenchPairs(store, JOBBENCH_TASKS)).toEqual([
      { label: "pi-full", baseline: "base-pi-full" },
    ]);
    writeFileSync(join(store, "scored", "pi-full.txt"), "all 8\n  pi-full score 240/518\n");
    expect(completedBenchPairs(store, JOBBENCH_TASKS, { baselineTier: "baseStarter" })).toEqual([]);
    expect(completedBenchPairs(store, JOBBENCH_TASKS)).toEqual([
      { label: "pi-full", baseline: "base-pi-full" },
    ]);
    writeFileSync(
      join(store, "scored", "pi-full.txt"),
      "all 9\n  pi-full score 1/1\n  base-pi-full score 1/1\n",
    );
    expect(completedBenchPairs(store, JOBBENCH_TASKS, { baselineTier: "baseStarter" })).toEqual([]);
    expect(completedBenchPairs(store, JOBBENCH_TASKS)).toEqual([
      { label: "pi-full", baseline: "base-pi-full" },
    ]);
    writeFileSync(
      join(store, "scored", "pi-full.txt"),
      "all 8\n  pi-full score 240/518\n  base-pi-full 7 of 8 tasks scored\n",
    );
    expect(completedBenchPairs(store, JOBBENCH_TASKS, { baselineTier: "baseStarter" })).toEqual([]);
    expect(completedBenchPairs(store, JOBBENCH_TASKS)).toEqual([
      { label: "pi-full", baseline: "base-pi-full" },
    ]);
    writeFileSync(
      join(store, "scored", "pi-full.txt"),
      "all 8\n  pi-full score 240/5180\n  base-pi-full score 240/5180\n",
    );
    expect(completedBenchPairs(store, JOBBENCH_TASKS.toReversed())).toEqual([
      { label: "pi-full", baseline: "base-pi-full" },
    ]);
    writeFileSync(
      join(store, "scored", "pi-full.txt"),
      "all 8\n  pi-full score 240/518\n  base-pi-full score 240/518\nfair 7\n  pi-full score 210/402\n  base-pi-full score 210/402\nfair uncut 7\n  pi-full score 210/402\n  base-pi-full score 210/402\n",
    );
    expect(completedBenchPairs(store, JOBBENCH_TASKS)).toEqual([
      { label: "pi-full", baseline: "base-pi-full" },
    ]);
    const rendered = `${renderBenchTableLines(store, JOBBENCH_TASKS.join(","), ["pi-full", "base-pi-full"]).join("\n")}\n`;
    writeFileSync(join(store, "scored", "pi-full.txt"), rendered.replace("judge 40.00", "judge 999.99"));
    expect(completedBenchPairs(store, JOBBENCH_TASKS)).toEqual([
      { label: "pi-full", baseline: "base-pi-full" },
    ]);
    writeFileSync(join(store, "scored", "pi-full.txt"), rendered.replace("30/58", "54/58"));
    expect(completedBenchPairs(store, JOBBENCH_TASKS)).toEqual([
      { label: "pi-full", baseline: "base-pi-full" },
    ]);
    writeFileSync(join(store, "scored", "pi-full.txt"), `${rendered}  pi-full score 1/518\n`);
    expect(completedBenchPairs(store, JOBBENCH_TASKS)).toEqual([
      { label: "pi-full", baseline: "base-pi-full" },
    ]);
    writeFileSync(join(store, "scored", "pi-full.txt"), rendered);
    expect(completedBenchPairs(store, JOBBENCH_TASKS)).toEqual([]);
    const dotProbeStore = mkdtempSync(join(tmpdir(), "ana-dot-probe-"));
    scratch.push(dotProbeStore);
    mkdirSync(join(dotProbeStore, "trees", "pi-dot"), { recursive: true });
    writeFileSync(
      join(dotProbeStore, "trees", "pi-dot", "export.json"),
      JSON.stringify({ harness: DIGEST, mode: "pi", campaign: RUN }),
    );
    writeFileSync(join(dotProbeStore, "trees", "pi-dot.build.json"), JSON.stringify({ of: RUN, usd: 1 }));
    mkdirSync(join(dotProbeStore, "trees", "base-pi-dot"), { recursive: true });
    writeFileSync(
      join(dotProbeStore, "trees", "base-pi-dot", "export.json"),
      JSON.stringify({ harness: BARE_HARNESS_DIGEST, mode: "pi", campaign: null }),
    );
    writeFileSync(
      join(dotProbeStore, "trees", "base-pi-dot.build.json"),
      JSON.stringify({ of: "base", usd: 0 }),
    );
    for (const task of JOBBENCH_TASKS) {
      for (const [arm, h, bOf] of [
        ["pi-dot", DIGEST, RUN],
        ["base-pi-dot", BARE_HARNESS_DIGEST, "base"],
      ] as const) {
        mkdirSync(join(dotProbeStore, "judged", arm), { recursive: true });
        writeFileSync(
          join(dotProbeStore, "judged", arm, `${task.replace("/", "__")}.json`),
          JSON.stringify({
            arm,
            task,
            label: `${arm}__${task.replace("/", "__")}`,
            harness: h,
            runtime: "pi-durable",
            points: 30,
            total: JOBBENCH_CANONICAL_MAX.get(task) ?? 50,
            solveUsd: 1,
            judgeUsd: 5,
            delivered: true,
            cut: [],
            peeked: [],
            build: { of: bOf, usd: arm === "pi-dot" ? 1 : 0 },
          }),
        );
      }
    }
    const runProbe = () => {
      const probeCmd = probed({ sitting: "true", store: `'${dotProbeStore}'` });
      return new TextDecoder().decode(
        runSync(["/bin/sh", "-c", probeCmd.slice(probeCmd.indexOf("python3 -c"))]).stdout,
      );
    };
    expect(parseProbeOutput(runProbe(), contractFilterFor("jobbench")).completed.has("pi-dot")).toBe(true);
    const dotExtra = join(dotProbeStore, "judged", "pi-dot", ".extra.json");
    writeFileSync(dotExtra, "{corrupt\n");
    expect(parseProbeOutput(runProbe(), contractFilterFor("jobbench")).completed.has("pi-dot")).toBe(false);
    rmSync(dotExtra, { force: true });
    const dirJson = join(dotProbeStore, "judged", "pi-dot", "bad.json");
    mkdirSync(dirJson);
    expect(parseProbeOutput(runProbe(), contractFilterFor("jobbench")).completed.has("pi-dot")).toBe(false);
    rmSync(dirJson, { recursive: true, force: true });
    const brokenLink = join(dotProbeStore, "judged", "pi-dot", ".broken.json");
    symlinkSync(join(dotProbeStore, "nonexistent-target"), brokenLink);
    expect(parseProbeOutput(runProbe(), contractFilterFor("jobbench")).completed.has("pi-dot")).toBe(false);
    rmSync(brokenLink, { force: true });
    const launchDir = mkdtempSync(join(tmpdir(), "ana-launch-step-"));
    scratch.push(launchDir);
    const makeSitting = (name: string, body: string) => {
      const file = join(launchDir, name);
      writeFileSync(file, `#!/bin/sh\n${body}\n`);
      chmodSync(file, 0o755);
      return file;
    };
    const launchStepFor = (sitting: string) =>
      stepsOf({
        run: RUN,
        label: "pi-step",
        harness: DIGEST,
        login: "2",
        holder: undefined,
        tree: launchDir,
        bun: "bun",
        bench: "jobbench",
        runner: undefined,
        store: launchDir,
        sitting,
        place: "linux-x64",
        python: "3.12",
        held: "pi-step",
        wait: false,
        baseline: "base",
        judged: "",
      }).at(-1)?.command ?? [];
    expect(runSync([...launchStepFor(makeSitting("ok.sh", "exit 0"))]).exitCode).toBe(0);
    expect(runSync([...launchStepFor(makeSitting("fail.sh", "exit 7"))]).exitCode).not.toBe(0);
    expect(runSync([...launchStepFor(makeSitting("late-fail.sh", "sleep 0.2; exit 7"))]).exitCode).not.toBe(
      0,
    );
    expect(runSync([...launchStepFor(makeSitting("slow.sh", "sleep 2; exit 0"))]).exitCode).toBe(0);

    const probeFilterCamp = contractFilterFor("jobbench", {
      expectedCampaign: "camp-a",
      expectedRuntime: "pi-durable",
    });
    const probeLines: string[] = [
      "Linux x86_64",
      "3.12",
      `EXPORT ${JSON.stringify({ label: "pi-a", harness: DIGEST, mode: "pi", campaign: "camp-a", buildJson: true, buildOf: "camp-a", buildUsd: 1 })}`,
      `EXPORT ${JSON.stringify({ label: "base-pi-a", harness: BARE_HARNESS_DIGEST, mode: "pi", campaign: null, buildJson: true, buildOf: "base", buildUsd: 1 })}`,
      `EXPORT ${JSON.stringify({ label: "pi-b", harness: DIGEST, mode: "pi", campaign: "camp-b", buildJson: true, buildOf: "camp-b", buildUsd: 1 })}`,
      `EXPORT ${JSON.stringify({ label: "base-pi-b", harness: BARE_HARNESS_DIGEST, mode: "pi", campaign: null, buildJson: true, buildOf: "base", buildUsd: 1 })}`,
      `EXPORT ${JSON.stringify({ label: "pi-fake-rt", harness: DIGEST, mode: "pi", campaign: "camp-a", buildJson: true, buildOf: "camp-a", buildUsd: 1 })}`,
      `EXPORT ${JSON.stringify({ label: "pi-sweep", harness: DIGEST, mode: "pi", campaign: "camp-a", buildJson: true, buildOf: "sweep fake", buildUsd: 1 })}`,
      `EXPORT ${JSON.stringify({ label: "pi-lock-mismatch", harness: DIGEST, mode: "pi", campaign: "camp-a", buildJson: true, buildOf: "camp-a", buildUsd: 1 })}`,
      `LOCK ${JSON.stringify({ arm: "pi-lock-mismatch", raw: { arm: "pi-lock-mismatch", harness: DIGEST, condition: "pi-durable", cap: 200_000, scorerCommit: "1111111", rubrics: Object.fromEntries(JOBBENCH_TASKS.map((t) => [t, "a".repeat(64)])) } })}`,
      `LOCK ${JSON.stringify({ arm: "base-pi-lock-mismatch", raw: { arm: "base-pi-lock-mismatch", harness: BARE_HARNESS_DIGEST, condition: "pi-durable", cap: 200_000, scorerCommit: "2222222", rubrics: Object.fromEntries(JOBBENCH_TASKS.map((t) => [t, "a".repeat(64)])) } })}`,
    ];
    for (const task of JOBBENCH_TASKS) {
      const file = `${task.replace("/", "__")}.json`;
      const total = JOBBENCH_CANONICAL_MAX.get(task) ?? 50;
      const rec = (arm: string, harness: string, runtime: string, buildOf: string, rubricHash?: string) =>
        `JUDGED ${JSON.stringify({ armDir: arm, file, raw: { arm, task, label: `${arm}__${task.replace("/", "__")}`, harness, runtime, points: 25, total, solveUsd: 1, judgeUsd: 5, delivered: true, cut: [], peeked: [], ...(rubricHash === undefined ? {} : { rubricHash }), build: { of: buildOf, usd: 1 } } })}`;
      probeLines.push(
        rec("pi-a", DIGEST, "pi-durable", "camp-a"),
        rec("base-pi-a", BARE_HARNESS_DIGEST, "pi-durable", "base"),
        rec("pi-b", DIGEST, "pi-durable", "camp-b"),
        rec("base-pi-b", BARE_HARNESS_DIGEST, "pi-durable", "base"),
        rec("pi-fake-rt", DIGEST, "pi-durable-fake", "camp-a"),
        rec("base-pi-fake-rt", BARE_HARNESS_DIGEST, "pi-durable-fake", "base"),
        rec("pi-sweep", DIGEST, "pi-durable", "sweep fake"),
        rec("base-pi-sweep", BARE_HARNESS_DIGEST, "pi-durable", "base"),
        rec("pi-lock-mismatch", DIGEST, "pi-durable", "camp-a", "a".repeat(64)),
        rec("base-pi-lock-mismatch", BARE_HARNESS_DIGEST, "pi-durable", "base", "a".repeat(64)),
      );
    }
    const parsedCamp = parseProbeOutput(probeLines.join("\n"), probeFilterCamp);
    expect(parsedCamp.completed).toEqual(new Set(["pi-a"]));
    const parsedAny = parseProbeOutput(probeLines.join("\n"), contractFilterFor("jobbench"));
    expect(parsedAny.completed).toEqual(new Set(["pi-a", "pi-b"]));
    expect(parsedAny.completed.has("pi-fake-rt")).toBe(false);
    expect(parsedAny.completed.has("pi-sweep")).toBe(false);
    expect(parsedAny.completed.has("pi-lock-mismatch")).toBe(false);

    const trailingWordEvents: LogEvent[] = [
      {
        at: "2026-12-01T00:00:00Z",
        kind: "campaign.opened",
        data: { pack: "jobstat", solver: { model: "claude/claude-opus-5-5", effort: "high" } },
      },
      {
        at: "2026-12-01T01:00:00Z",
        kind: "harness.promoted",
        data: { harness: "1".repeat(64), from: "0".repeat(64), rests: ["g-1"] },
      },
      {
        at: "2026-12-01T02:00:00Z",
        kind: "harness.promoted",
        data: { harness: DIGEST, from: "1".repeat(64), rests: ["g-2"] },
      },
      {
        at: "2026-12-01T03:00:00Z",
        kind: "campaign.ended",
        data: { ending: "budget", why: "spent", reference: DIGEST },
      },
      { at: "2026-12-01T03:05:00Z", kind: "campaign.word", data: { words: "pause" } },
    ];
    expect(benchEligibilityOf(trailingWordEvents, 2).eligible).toBe(true);

    expect(fairTasksOf(JOBBENCH_TASKS.slice(0, 7))).toHaveLength(5);
    const badScoreStore = mkdtempSync(join(tmpdir(), "ana-table-bad-score-"));
    scratch.push(badScoreStore);
    mkdirSync(join(badScoreStore, "judged", "forged"), { recursive: true });
    writeFileSync(
      join(badScoreStore, "judged", "forged", "biostatisticians__task2.json"),
      JSON.stringify({
        arm: "forged",
        task: "biostatisticians/task2",
        label: "forged__biostatisticians__task2",
        harness: DIGEST,
        runtime: "pi-durable",
        points: 120,
        total: 58,
        delivered: true,
        cut: [],
        peeked: [],
      }),
    );
    expect(
      renderBenchTableLines(badScoreStore, "biostatisticians/task2", undefined).join("\n"),
    ).not.toContain("forged");

    const detailsDir = join(
      dotProbeStore,
      "dataset",
      "biostatisticians",
      "task2",
      "eval_result",
      "eval_pi-dot__biostatisticians__task2",
    );
    mkdirSync(detailsDir, { recursive: true });
    writeFileSync(
      join(detailsDir, "claude-opus-5-5_judge.json"),
      JSON.stringify({
        total_score: 0,
        max_score: 58,
        total_count: 1,
        rubrics: [{ index: 0, weight: 58, result: { score: 0, criteria_passed: 0, criteria_count: 1 } }],
      }),
    );
    expect(parseProbeOutput(runProbe(), contractFilterFor("jobbench")).completed.has("pi-dot")).toBe(false);
    rmSync(detailsDir, { recursive: true, force: true });

    const modTaskFile = join(dotProbeStore, "judged", "pi-dot", "biostatisticians__task2.json");
    const savedModRec = readFileSync(modTaskFile, "utf8");
    writeFileSync(modTaskFile, savedModRec.replace('"cut":[]', `"cut":[],"rubricHash":"${"c".repeat(64)}"`));
    expect(parseProbeOutput(runProbe(), contractFilterFor("jobbench")).completed.has("pi-dot")).toBe(false);
    writeFileSync(modTaskFile, savedModRec);

    expect(fairTasksOf([...JOBBENCH_TASKS, "alpha/task1"])).toHaveLength(5);

    const modStore = mkdtempSync(join(tmpdir(), "ana-probe-modern-r11-"));
    scratch.push(modStore);
    const mkModernArm = (arm: string, harness: string, buildOf: string, omitRubricHash: boolean) => {
      mkdirSync(join(modStore, "judged", arm), { recursive: true });
      mkdirSync(join(modStore, "judged-meta"), { recursive: true });
      mkdirSync(join(modStore, "trees", arm), { recursive: true });
      writeFileSync(
        join(modStore, "trees", arm, "export.json"),
        JSON.stringify({ harness, mode: "pi", campaign: buildOf === "base" ? null : buildOf }),
      );
      writeFileSync(join(modStore, "trees", `${arm}.build.json`), JSON.stringify({ of: buildOf, usd: 1 }));
      const rubrics: Record<string, string> = {};
      const inputs: Record<string, string> = {};
      for (const task of JOBBENCH_TASKS) {
        const [prof = "", num = ""] = task.split("/");
        const key = `${prof}__${num}`;
        const label = `${arm}__${key}`;
        const outDir = join(modStore, "dataset", prof, num, "model_output", label);
        const evalDir = join(modStore, "dataset", prof, num, "eval_result", `eval_${label}`);
        mkdirSync(outDir, { recursive: true });
        mkdirSync(evalDir, { recursive: true });
        writeFileSync(join(outDir, "deliverable.md"), `result for ${label}\n`);
        const max = JOBBENCH_CANONICAL_MAX.get(task) ?? 50;
        const detPath = join(evalDir, "claude-opus-5-5_judge.json");
        writeFileSync(
          detPath,
          JSON.stringify({
            total_score: 25,
            max_score: max,
            total_count: 1,
            rubrics: [
              { index: 0, weight: max, result: { score: 25, criteria_passed: 2, criteria_count: 4 } },
            ],
          }),
        );
        const rubHash = "a".repeat(64);
        rubrics[task] = rubHash;
        inputs[task] = "b".repeat(64);
        writeFileSync(
          join(evalDir, "judge-meta.json"),
          JSON.stringify({
            outputDigest: hashJsonValue(treeContent(outDir)),
            detailsDigest: sha256OfFile(detPath),
            rubricHash: rubHash,
            effort: "medium",
            cap: 200_000,
            peeked: [],
            cut: [],
          }),
        );
        writeFileSync(
          join(modStore, "judged", arm, `${key}.json`),
          JSON.stringify({
            arm,
            task,
            label,
            harness,
            runtime: "pi-durable",
            points: 25,
            total: max,
            criteriaPassed: 2,
            criteriaTotal: 4,
            solveUsd: 1,
            judgeUsd: 2,
            delivered: true,
            cut: [],
            peeked: [],
            ...(omitRubricHash ? {} : { rubricHash: rubHash }),
            build: { of: buildOf, usd: 1 },
          }),
        );
      }
      writeFileSync(
        join(modStore, "judged-meta", `${arm}.condition.json`),
        JSON.stringify({
          arm,
          harness,
          condition: "pi-durable",
          cap: 200_000,
          scorerCommit: "1234567",
          rubrics,
          inputs,
        }),
      );
    };
    mkModernArm("pi-mod-ok", DIGEST, "camp-m", false);
    mkModernArm("base-pi-mod-ok", BARE_HARNESS_DIGEST, "base", false);
    mkModernArm("pi-mod-downgrade", DIGEST, "camp-m", true);
    mkModernArm("base-pi-mod-downgrade", BARE_HARNESS_DIGEST, "base", true);
    const runModProbe = () => {
      const probeCmd = probed({ sitting: "true", store: `'${modStore}'` });
      return new TextDecoder().decode(
        runSync(["/bin/sh", "-c", probeCmd.slice(probeCmd.indexOf("python3 -c"))]).stdout,
      );
    };
    expect(parseProbeOutput(runModProbe(), contractFilterFor("jobbench")).completed).toEqual(
      new Set(["pi-mod-ok"]),
    );
    expect(completedBenchPairs(modStore, undefined, contractFilterFor("jobbench"))).toEqual([
      { label: "pi-mod-ok", baseline: "base-pi-mod-ok" },
    ]);

    const delivFile = join(
      modStore,
      "dataset",
      "biostatisticians",
      "task2",
      "model_output",
      "pi-mod-ok__biostatisticians__task2",
      "deliverable.md",
    );
    const origDeliv = readFileSync(delivFile, "utf8");
    writeFileSync(delivFile, "tampered deliverable\n");
    expect(parseProbeOutput(runModProbe(), contractFilterFor("jobbench")).completed.has("pi-mod-ok")).toBe(
      false,
    );
    expect(completedBenchPairs(modStore, undefined, contractFilterFor("jobbench"))).toEqual([]);
    writeFileSync(delivFile, origDeliv);

    const critFile = join(modStore, "judged", "pi-mod-ok", "biostatisticians__task2.json");
    const origCrit = readFileSync(critFile, "utf8");
    writeFileSync(critFile, origCrit.replace('"criteriaPassed":2', '"criteriaPassed":999'));
    expect(parseProbeOutput(runModProbe(), contractFilterFor("jobbench")).completed.has("pi-mod-ok")).toBe(
      false,
    );
    expect(completedBenchPairs(modStore, undefined, contractFilterFor("jobbench"))).toEqual([]);
    writeFileSync(critFile, origCrit);

    const downStore = mkdtempSync(join(tmpdir(), "ana-r12-downgrade-"));
    scratch.push(downStore);
    for (const [arm, harness, buildOf] of [
      ["pi-down", DIGEST, "camp-d"],
      ["base-pi-down", BARE_HARNESS_DIGEST, "base"],
    ] as const) {
      mkdirSync(join(downStore, "trees", arm), { recursive: true });
      writeFileSync(
        join(downStore, "trees", arm, "export.json"),
        JSON.stringify({ harness, mode: "pi", campaign: buildOf === "base" ? null : buildOf }),
      );
      writeFileSync(join(downStore, "trees", `${arm}.build.json`), JSON.stringify({ of: buildOf, usd: 1 }));
      mkdirSync(join(downStore, "judged", arm), { recursive: true });
      for (const task of JOBBENCH_TASKS) {
        const key = task.replace("/", "__");
        const label = `${arm}__${key}`;
        const max = JOBBENCH_CANONICAL_MAX.get(task) ?? 50;
        const outDir = join(downStore, "dataset", task, "model_output", label);
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "deliverable.md"), "ok\n");
        const evalDir = join(downStore, "dataset", task, "eval_result", `eval_${label}`);
        mkdirSync(evalDir, { recursive: true });
        const detPath = join(evalDir, "claude-opus-5-5_judge.json");
        writeFileSync(
          detPath,
          JSON.stringify({
            total_score: 25,
            max_score: max,
            total_count: 1,
            details: [
              { index: 0, weight: max, result: { score: 25, criteria_passed: 2, criteria_count: 4 } },
            ],
          }),
        );
        writeFileSync(
          join(evalDir, "judge-meta.json"),
          JSON.stringify({
            outputDigest: hashJsonValue(treeContent(outDir)),
            detailsDigest: sha256OfFile(detPath),
            rubricHash: "a".repeat(64),
            effort: "medium",
            cap: 200_000,
            peeked: [],
            cut: [],
          }),
        );
        writeFileSync(
          join(downStore, "judged", arm, `${key}.json`),
          JSON.stringify({
            arm,
            task,
            label,
            harness,
            runtime: "pi-durable",
            points: 25,
            total: max,
            solveUsd: 1,
            judgeUsd: 2,
            delivered: true,
            cut: [],
            peeked: [],
            build: { of: buildOf, usd: 1 },
          }),
        );
      }
    }
    const downProbeOut = new TextDecoder().decode(
      runSync([
        "/bin/sh",
        "-c",
        probed({ sitting: "true", store: `'${downStore}'` }).slice(
          probed({ sitting: "true", store: `'${downStore}'` }).indexOf("python3 -c"),
        ),
      ]).stdout,
    );
    expect(parseProbeOutput(downProbeOut, contractFilterFor("jobbench")).completed.has("pi-down")).toBe(
      false,
    );
    expect(completedBenchPairs(downStore, undefined, contractFilterFor("jobbench"))).toEqual([]);
    expect(
      criteriaOfDetails(
        join(downStore, "dataset"),
        "biostatisticians/task2",
        "pi-down__biostatisticians__task2",
      ),
    ).toEqual([2, 4]);

    const parityCases: readonly JsonObject[] = [
      {
        total_score: 0,
        max_score: 10,
        rubrics: [
          {
            index: 0,
            weight: 10,
            result: {
              overall_reasoning: "  Failed after 5 retries",
              score: 0,
              criteria_passed: 0,
              criteria_count: 1,
            },
          },
        ],
      },
      {
        total_score: 0,
        max_score: 10,
        rubrics: [
          {
            index: 0,
            weight: 10,
            overall_reasoning: "Failed after 3 retries",
            result: { overall_reasoning: "", score: 0, criteria_passed: 0, criteria_count: 1 },
          },
        ],
      },
      {
        total_score: 1,
        max_score: 1,
        rubrics: [
          {
            index: 0,
            weight: true,
            result: { score: true, criteria_passed: 1, criteria_count: 1 },
          },
        ],
      },
      {
        total_score: 0,
        max_score: 1,
        total_count: 1,
        overall_reasoning: "  Failed after 5 retries",
        rubrics: [
          {
            index: 0,
            weight: 1,
            result: { score: 0, criteria_passed: 0, criteria_count: 1 },
          },
        ],
      },
      {
        total_score: 1,
        max_score: 1,
        total_count: 1,
        rubrics: "corrupt",
        details: [
          {
            index: 0,
            weight: 1,
            result: { score: 1, criteria_passed: 1, criteria_count: 1 },
          },
        ],
      },
    ];
    for (const [idx, badDetails] of parityCases.entries()) {
      expect(judgeRecordFault(badDetails)).not.toBeNull();
      const detDir = join(
        modStore,
        "dataset",
        "biostatisticians",
        "task2",
        "eval_result",
        "eval_pi-mod-ok__biostatisticians__task2",
      );
      const detFile = join(detDir, "claude-opus-5-5_judge.json");
      const metaFile = join(detDir, "judge-meta.json");
      const sumFile = join(modStore, "judged", "pi-mod-ok", "biostatisticians__task2.json");
      const [origDet, origMeta, origSum] = [
        readFileSync(detFile, "utf8"),
        readFileSync(metaFile, "utf8"),
        readFileSync(sumFile, "utf8"),
      ];
      writeFileSync(detFile, JSON.stringify(badDetails));
      const metaObj = asRecord(capturedJsonParse(origMeta)) ?? {};
      writeFileSync(metaFile, JSON.stringify({ ...metaObj, detailsDigest: sha256OfFile(detFile) }));
      const sumObj = asRecord(capturedJsonParse(origSum)) ?? {};
      writeFileSync(
        sumFile,
        JSON.stringify({
          ...sumObj,
          points: badDetails.total_score,
          total: badDetails.max_score,
          criteriaPassed: idx === 2 || idx === 4 ? 1 : 0,
          criteriaTotal: 1,
        }),
      );
      expect(parseProbeOutput(runModProbe(), contractFilterFor("jobbench")).completed.has("pi-mod-ok")).toBe(
        false,
      );
      expect(completedBenchPairs(modStore, undefined, contractFilterFor("jobbench"))).toEqual([]);
      writeFileSync(detFile, origDet);
      writeFileSync(metaFile, origMeta);
      writeFileSync(sumFile, origSum);
    }

    {
      const detDir = join(
        modStore,
        "dataset",
        "biostatisticians",
        "task2",
        "eval_result",
        "eval_pi-mod-ok__biostatisticians__task2",
      );
      const detFile = join(detDir, "claude-opus-5-5_judge.json");
      const metaFile = join(detDir, "judge-meta.json");
      const sumFile = join(modStore, "judged", "pi-mod-ok", "biostatisticians__task2.json");
      const outDir = join(
        modStore,
        "dataset",
        "biostatisticians",
        "task2",
        "model_output",
        "pi-mod-ok__biostatisticians__task2",
      );
      const [origDet, origMeta, origSum] = [
        readFileSync(detFile, "utf8"),
        readFileSync(metaFile, "utf8"),
        readFileSync(sumFile, "utf8"),
      ];
      const sumObj = asRecord(capturedJsonParse(origSum)) ?? {};
      const maxPts = isNumber(sumObj.total) ? sumObj.total : 37;
      const floatDetailsRaw = `{"total_score": 10.0, "max_score": ${String(maxPts)}.0, "total_count": 1.0, "rubrics": [{"index": 0.0, "weight": ${String(maxPts)}.0, "result": {"score": 10.0, "criteria_passed": 1.0, "criteria_count": 1.0}}]}`;
      expect(judgeRecordFault(asRecord(capturedJsonParse(floatDetailsRaw)))).toBeNull();
      writeFileSync(detFile, floatDetailsRaw);
      const metaObj = asRecord(capturedJsonParse(origMeta)) ?? {};
      writeFileSync(metaFile, JSON.stringify({ ...metaObj, detailsDigest: sha256OfFile(detFile) }));
      writeFileSync(
        sumFile,
        JSON.stringify({ ...sumObj, points: 10, total: maxPts, criteriaPassed: 1, criteriaTotal: 1 }),
      );
      expect(parseProbeOutput(runModProbe(), contractFilterFor("jobbench")).completed.has("pi-mod-ok")).toBe(
        true,
      );
      expect(completedBenchPairs(modStore, undefined, contractFilterFor("jobbench"))).toHaveLength(1);

      const symTarget = join(modStore, "sym-judge-target.json");
      writeFileSync(symTarget, origDet);
      rmSync(detFile);
      symlinkSync(symTarget, detFile);
      writeFileSync(metaFile, origMeta);
      writeFileSync(sumFile, origSum);
      expect(parseProbeOutput(runModProbe(), contractFilterFor("jobbench")).completed.has("pi-mod-ok")).toBe(
        false,
      );
      expect(completedBenchPairs(modStore, undefined, contractFilterFor("jobbench"))).toEqual([]);
      rmSync(detFile);
      writeFileSync(detFile, origDet);

      const lockedSub = join(outDir, "appendix");
      mkdirSync(lockedSub, { recursive: true });
      const digestWithEmpty = hashJsonValue(treeContent(outDir));
      writeFileSync(metaFile, JSON.stringify({ ...metaObj, outputDigest: digestWithEmpty }));
      expect(parseProbeOutput(runModProbe(), contractFilterFor("jobbench")).completed.has("pi-mod-ok")).toBe(
        true,
      );
      writeFileSync(join(lockedSub, "extra.txt"), "added\n");
      chmodSync(lockedSub, 0o000);
      try {
        if (runtimeProcess.getuid?.() !== 0) {
          expect(
            parseProbeOutput(runModProbe(), contractFilterFor("jobbench")).completed.has("pi-mod-ok"),
          ).toBe(false);
        }
      } finally {
        chmodSync(lockedSub, 0o755);
        rmSync(lockedSub, { recursive: true, force: true });
        writeFileSync(metaFile, origMeta);
      }
    }

    const provPlanSteps = stepsOf(
      planOf({
        runner: undefined,
        answerKeysHash: "a".repeat(64),
      }),
    );
    const dryRefCmd = provPlanSteps[4]?.command.join(" ") ?? "";
    expect(dryRefCmd).toContain("--answer-keys-hash");
    expect(dryRefCmd).toContain("a".repeat(64));
    expect(dryRefCmd).toContain("UV_PYTHON_INSTALL_DIR");
    expect(dryRefCmd).toContain(".local/share/ana-python/versions");
    expect(dryRefCmd).not.toContain("~/.anabasis/python");

    const histProbeLines = [
      `EXPORT ${JSON.stringify({ label: "hist-pi", harness: DIGEST, mode: "pi", campaign: RUN, buildJson: false })}`,
      `EXPORT ${JSON.stringify({ label: "base-hist-pi", harness: BARE_HARNESS_DIGEST, mode: "pi", campaign: null, buildJson: false })}`,
      ...JOBBENCH_TASKS.flatMap((task) => [
        `JUDGED ${JSON.stringify({
          armDir: "hist-pi",
          file: `${task.replace("/", "__")}.json`,
          detailsState: "missing",
          raw: {
            arm: "hist-pi",
            task,
            label: `hist-pi__${task.replace("/", "__")}`,
            harness: DIGEST,
            runtime: "pi-durable",
            points: 30,
            total: JOBBENCH_CANONICAL_MAX.get(task),
            solveUsd: 1,
            judgeUsd: 1,
            delivered: true,
            cut: [],
            peeked: [],
            build: { of: RUN, usd: 0 },
          },
        })}`,
        `JUDGED ${JSON.stringify({
          armDir: "base-hist-pi",
          file: `${task.replace("/", "__")}.json`,
          detailsState: "missing",
          raw: {
            arm: "base-hist-pi",
            task,
            label: `base-hist-pi__${task.replace("/", "__")}`,
            harness: BARE_HARNESS_DIGEST,
            runtime: "pi-durable",
            points: 20,
            total: JOBBENCH_CANONICAL_MAX.get(task),
            solveUsd: 1,
            judgeUsd: 1,
            delivered: true,
            cut: [],
            peeked: [],
            build: { of: "base", usd: 0 },
          },
        })}`,
      ]),
    ].join("\n");
    const histParsed = parseProbeOutput(histProbeLines, {
      requireSameRuntime: true,
      runtimePrefix: "pi-durable",
      baselineTier: "bareSolver",
      expectedCampaign: RUN,
      requiredTasks: JOBBENCH_TASKS,
      canonicalTotals: JOBBENCH_CANONICAL_MAX,
      requireExactTasks: true,
      requireDeliveredFlag: true,
      requireCleanMetadata: true,
    });
    expect(histParsed.completed.has("hist-pi")).toBe(true);
    expect(histParsed.missingBuildJson.has("hist-pi")).toBe(true);
    const defaultHist = heldAs(histParsed.store, DIGEST, "hist-pi", {
      modes: histParsed.modes,
      programsOf: histParsed.programsOf,
      completed: histParsed.completed,
    });
    expect(defaultHist.again).toEqual(["hist-pi"]);
    expect(defaultHist.held).toBe(DIGEST);

    const terminalZeroTasks = [...JOBBENCH_TASKS];
    const [firstTask = "", ...restTasks] = terminalZeroTasks;
    const termProbeLines = [
      `EXPORT ${JSON.stringify({ label: "term-pi", harness: DIGEST, mode: "pi", campaign: RUN, programsOf: null, buildJson: true, buildOf: RUN, buildUsd: 10 })}`,
      `EXPORT ${JSON.stringify({ label: "base-term-pi", harness: BARE_HARNESS_DIGEST, mode: "pi", campaign: null, programsOf: null, buildJson: true, buildOf: "base", buildUsd: 0 })}`,
      `JUDGED ${JSON.stringify({
        armDir: "term-pi",
        file: `${firstTask.replace("/", "__")}.json`,
        detailsState: "ok",
        raw: {
          arm: "term-pi",
          task: firstTask,
          label: `term-pi__${firstTask.replace("/", "__")}`,
          harness: DIGEST,
          runtime: "pi-durable",
          points: 0,
          total: JOBBENCH_CANONICAL_MAX.get(firstTask),
          passed: 0,
          solveUsd: 5,
          judgeUsd: 0,
          delivered: false,
          terminalOutcome: "error_max_budget_usd",
          cut: [],
          peeked: [],
          build: { of: RUN, usd: 10 },
        },
      })}`,
      `JUDGED ${JSON.stringify({
        armDir: "base-term-pi",
        file: `${firstTask.replace("/", "__")}.json`,
        detailsState: "ok",
        raw: {
          arm: "base-term-pi",
          task: firstTask,
          label: `base-term-pi__${firstTask.replace("/", "__")}`,
          harness: BARE_HARNESS_DIGEST,
          runtime: "pi-durable",
          points: 20,
          total: JOBBENCH_CANONICAL_MAX.get(firstTask),
          solveUsd: 1,
          judgeUsd: 1,
          delivered: true,
          cut: [],
          peeked: [],
          build: { of: "base", usd: 0 },
        },
      })}`,
      ...restTasks.flatMap((task) => [
        `JUDGED ${JSON.stringify({
          armDir: "term-pi",
          file: `${task.replace("/", "__")}.json`,
          detailsState: "ok",
          raw: {
            arm: "term-pi",
            task,
            label: `term-pi__${task.replace("/", "__")}`,
            harness: DIGEST,
            runtime: "pi-durable",
            points: 30,
            total: JOBBENCH_CANONICAL_MAX.get(task),
            solveUsd: 1,
            judgeUsd: 1,
            delivered: true,
            cut: [],
            peeked: [],
            build: { of: RUN, usd: 10 },
          },
        })}`,
        `JUDGED ${JSON.stringify({
          armDir: "base-term-pi",
          file: `${task.replace("/", "__")}.json`,
          detailsState: "ok",
          raw: {
            arm: "base-term-pi",
            task,
            label: `base-term-pi__${task.replace("/", "__")}`,
            harness: BARE_HARNESS_DIGEST,
            runtime: "pi-durable",
            points: 20,
            total: JOBBENCH_CANONICAL_MAX.get(task),
            solveUsd: 1,
            judgeUsd: 1,
            delivered: true,
            cut: [],
            peeked: [],
            build: { of: "base", usd: 0 },
          },
        })}`,
      ]),
    ].join("\n");
    const termParsed = parseProbeOutput(termProbeLines, {
      requireSameRuntime: true,
      runtimePrefix: "pi-durable",
      baselineTier: "bareSolver",
      expectedCampaign: RUN,
      requiredTasks: JOBBENCH_TASKS,
      canonicalTotals: JOBBENCH_CANONICAL_MAX,
      requireExactTasks: true,
      requireDeliveredFlag: true,
      requireCleanMetadata: true,
    });
    expect(termParsed.completed.has("term-pi")).toBe(true);
    const provNonResult = parseProbeOutput(termProbeLines.replace("error_max_budget_usd", "provider"), {
      requireSameRuntime: true,
      runtimePrefix: "pi-durable",
      baselineTier: "bareSolver",
      expectedCampaign: RUN,
      requiredTasks: JOBBENCH_TASKS,
      canonicalTotals: JOBBENCH_CANONICAL_MAX,
      requireExactTasks: true,
      requireDeliveredFlag: true,
      requireCleanMetadata: true,
    });
    expect(provNonResult.completed.has("term-pi")).toBe(false);

    const uniDir = mkdtempSync(join(tmpdir(), "ana-r12-uni-"));
    scratch.push(uniDir);
    mkdirSync(uniDir, { recursive: true });
    writeFileSync(join(uniDir, "\uE000.txt"), "same\n");
    writeFileSync(join(uniDir, "😀.txt"), "same\n");
    const tsDigest = hashJsonValue(treeContent(uniDir));
    const pyCode = [
      "import hashlib, json, os, stat, sys",
      "root = sys.argv[1]",
      "entries = []",
      "for cur, dirs, files in os.walk(root):",
      "    dirs.sort(); files.sort()",
      "    for name in dirs + files:",
      "        full = os.path.join(cur, name)",
      "        st = os.lstat(full)",
      "        rel = os.path.relpath(full, root).replace(os.sep, '/')",
      "        content = hashlib.sha256(open(full, 'rb').read()).hexdigest() if stat.S_ISREG(st.st_mode) else None",
      "        entries.append({'content': content, 'mode': st.st_mode, 'path': rel})",
      "entries.sort(key=lambda e: e['path'].encode('utf-16-be'))",
      "print(hashlib.sha256(json.dumps(entries, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')).hexdigest())",
    ].join("\n");
    const pyDigest = new TextDecoder().decode(runSync(["python3", "-c", pyCode, uniDir]).stdout).trim();
    expect(pyDigest).toBe(tsDigest);

    expect(
      judgeRecordFault({
        total_score: 5,
        max_score: 10,
        total_count: 1,
        rubrics: [
          {
            index: 0,
            weight: 10,
            result: {
              score: 5,
              criteria_passed: 1,
              criteria_count: 2,
              overall_reasoning: "Failed after the second validation step because row 4 was omitted.",
            },
          },
        ],
      }),
    ).toBeNull();

    const r16Store = mkdtempSync(join(tmpdir(), "ana-r16-bench-"));
    scratch.push(r16Store);
    const r16Task = JOBBENCH_TASKS[0] ?? "biostatisticians/task2";
    const [r16Prof = "", r16Num = ""] = r16Task.split("/");
    const r16Eval = join(
      r16Store,
      "dataset",
      r16Prof,
      r16Num,
      "eval_result",
      `eval_tz__${r16Prof}__${r16Num}`,
    );
    const r16OutFile = join(
      r16Store,
      "dataset",
      r16Prof,
      r16Num,
      "model_output",
      `tz__${r16Prof}__${r16Num}`,
    );
    mkdirSync(r16Eval, { recursive: true });
    mkdirSync(join(r16Store, "dataset", r16Prof, r16Num, "model_output"), { recursive: true });
    writeFileSync(r16OutFile, "regular file blocking outputDir\n");
    const tzDet = join(r16Eval, "claude-opus-5-5_judge.json");
    writeFileSync(
      tzDet,
      JSON.stringify({
        total_score: 0,
        max_score: 10,
        total_count: 1,
        rubrics: [{ index: 0, weight: 10, result: { score: 0, criteria_passed: 0, criteria_count: 1 } }],
      }),
    );
    writeFileSync(
      join(r16Eval, "judge-meta.json"),
      JSON.stringify({
        outputDigest: null,
        terminalOutcome: "error_max_budget_usd",
        detailsDigest: sha256OfFile(tzDet),
        rubricHash: "a".repeat(64),
        effort: "medium",
        cap: 200_000,
      }),
    );
    expect(
      inspectJudgeDetails(
        {
          arm: "tz",
          task: r16Task,
          label: `tz__${r16Prof}__${r16Num}`,
          points: 0,
          total: 10,
          delivered: false,
          terminalOutcome: "error_max_budget_usd",
          rubricHash: "a".repeat(64),
        },
        {
          datasetDir: join(r16Store, "dataset"),
          evalLabel: `tz__${r16Prof}__${r16Num}`,
          cap: 200_000,
          runtime: "pi-durable",
        },
      ).ok,
    ).toBe(false);

    expect(
      lockMatchesRecords(
        {
          arm: "mix",
          harness: DIGEST,
          portableHarness: null,
          condition: "pi-durable",
          cap: 200_000,
          peer: null,
          rubrics: { [r16Task]: "a".repeat(64) },
          inputs: { [r16Task]: "b".repeat(64) },
          scorerCommit: "1234567",
          judgeHash: null,
        },
        "mix",
        [
          {
            task: r16Task,
            harness: DIGEST,
            portableHarness: "f".repeat(64),
            runtime: "pi-durable",
            cap: 200_000,
            rubricHash: "a".repeat(64),
          },
        ],
        [r16Task],
      ),
    ).toBe(false);

    const embExportPath = join(modStore, "trees", "pi-mod-ok", "export.json");
    const savedEmbExport = readFileSync(embExportPath, "utf8");
    writeFileSync(
      embExportPath,
      JSON.stringify({
        harness: DIGEST,
        mode: "pi",
        campaign: "camp-m",
        build: { of: "camp-m", usd: 99 },
      }),
    );
    expect(completedBenchPairs(modStore, undefined, contractFilterFor("jobbench"))).toEqual([]);
    expect(qualifiedPairsInStore(modStore)).toEqual([]);
    expect(parseProbeOutput(runModProbe(), contractFilterFor("jobbench")).completed.has("pi-mod-ok")).toBe(
      false,
    );
    writeFileSync(embExportPath, savedEmbExport);

    const provDir = join(r16Store, "prov-guide-free");
    mkdirSync(join(provDir, "harness", "agent"), { recursive: true });
    writeFileSync(
      join(provDir, "export.json"),
      JSON.stringify({ harness: DIGEST, programsOf: DIGEST, mode: "pi" }),
    );
    const provOk = runSync([
      "python3",
      "-c",
      PROVISION_REBUILT_SCRIPT,
      join(provDir, "export.json"),
      "3.12",
      "linux-x64",
      ".local/share/ana-python/versions",
      `programs-of:${DIGEST}`,
    ]);
    expect(provOk.exitCode, new TextDecoder().decode(provOk.stderr)).toBe(0);

    const provBadShaDir = join(r16Store, "prov-bad-sha");
    mkdirSync(join(provBadShaDir, "harness", ".toolchain", "site", "demo-1.0.dist-info"), {
      recursive: true,
    });
    const badRecText = "demo.py,sha256=!,1\n";
    writeFileSync(
      join(provBadShaDir, "export.json"),
      JSON.stringify({
        harness: DIGEST,
        mode: "pi",
        rebuilt: { for: "linux-x64", interpreters: [], distributions: ["demo==1.0"] },
        transformProof: {
          rebuiltRemoved: [{ path: "site/demo.py", mode: 0o100644, content: "a".repeat(64) }],
          rebuiltAdded: [],
          rebuiltOrigRecords: { "site/demo-1.0.dist-info/RECORD": badRecText },
        },
      }),
    );
    const provUncommittedRec = runSync([
      "python3",
      "-c",
      PROVISION_REBUILT_SCRIPT,
      join(provBadShaDir, "export.json"),
      "3.12",
      "linux-x64",
      ".local/share/ana-python/versions",
      DIGEST,
    ]);
    expect(provUncommittedRec.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(provUncommittedRec.stderr)).toContain(
      "lacks committed original harness entry",
    );
    writeFileSync(
      join(provBadShaDir, "export.json"),
      JSON.stringify({
        harness: DIGEST,
        mode: "pi",
        rebuilt: { for: "linux-x64", interpreters: [], distributions: ["demo==1.0"] },
        transformProof: {
          rebuiltRemoved: [
            { path: "site/demo.py", mode: 0o100644, content: "a".repeat(64) },
            { path: "site/demo-1.0.dist-info/RECORD", mode: 0o100644, content: sha256(badRecText) },
          ],
          rebuiltAdded: [],
          rebuiltOrigRecords: { "site/demo-1.0.dist-info/RECORD": badRecText },
        },
      }),
    );
    const provBadSha = runSync([
      "python3",
      "-c",
      PROVISION_REBUILT_SCRIPT,
      join(provBadShaDir, "export.json"),
      "3.12",
      "linux-x64",
      ".local/share/ana-python/versions",
      DIGEST,
    ]);
    expect(provBadSha.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(provBadSha.stderr)).toContain("invalid sha256");

    const badTermStore = mkdtempSync(join(tmpdir(), "ana-r16-bad-term-"));
    scratch.push(badTermStore);
    mkdirSync(join(badTermStore, "judged", "prov-fail"), { recursive: true });
    writeFileSync(
      join(badTermStore, "judged", "prov-fail", "biostatisticians__task2.json"),
      JSON.stringify({
        arm: "prov-fail",
        task: "biostatisticians/task2",
        label: "prov-fail__biostatisticians__task2",
        harness: DIGEST,
        runtime: "pi-durable",
        points: 0,
        total: 58,
        delivered: false,
        terminalOutcome: "provider",
        cut: [],
        peeked: [],
      }),
    );
    expect(renderBenchTableLines(badTermStore, "biostatisticians/task2", undefined).join("\n")).not.toContain(
      "prov-fail",
    );
  });

  test("covers Round 17 natural prose, remote/local parity, negative build spend, baseline export corruption, blinded table tier, and pre-uv harness authentication", async () => {
    const r17 = mkdtempSync(join(tmpdir(), "ana-r17-bench-"));
    scratch.push(r17);
    const task = JOBBENCH_TASKS[0] ?? "biostatisticians/task2";
    const taskSlug = task.replace("/", "__");
    const naturalDetails = {
      total_score: 58,
      max_score: 58,
      rubrics: [
        {
          index: 0,
          weight: 28,
          result: {
            score: 28,
            criteria_passed: 2,
            criteria_count: 2,
            overall_reasoning: "The trial judge failed to explain the ruling.",
          },
        },
        {
          index: 1,
          weight: 30,
          result: {
            score: 30,
            criteria_passed: 2,
            criteria_count: 2,
            overall_reasoning: "Failed after 3 attempts to reconcile bank balances.",
          },
        },
      ],
    };
    expect(validateJudgeDetails(naturalDetails).fault).toBeNull();

    const store = join(r17, "store");
    const evalDir = join(store, "dataset", task, "eval_result", `eval_pi-alt__${taskSlug}`);
    mkdirSync(evalDir, { recursive: true });
    const altFile = join(evalDir, "other_judge.json");
    writeFileSync(altFile, JSON.stringify(naturalDetails));
    const altSha = sha256(readFileSync(altFile, "utf8"));
    const outDir = join(store, "dataset", task, "model_output", `pi-alt__${taskSlug}`);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "report.md"), "ok\n");
    const rubricH = "a".repeat(64);
    writeFileSync(
      join(evalDir, "judge-meta.json"),
      JSON.stringify({
        detailsDigest: altSha,
        rubricHash: rubricH,
        effort: "medium",
        cap: 200_000,
        outputDigest: hashJsonValue(treeContent(outDir)),
        peeked: [],
        cut: [],
      }),
    );
    expect(criteriaOfDetails(join(store, "dataset"), task, `pi-alt__${taskSlug}`)).toEqual([4, 4]);
    mkdirSync(join(store, "judged", "pi-alt"), { recursive: true });
    writeFileSync(
      join(store, "judged", "pi-alt", `${taskSlug}.json`),
      JSON.stringify({
        arm: "pi-alt",
        task,
        label: `pi-alt__${taskSlug}`,
        harness: DIGEST,
        runtime: "pi-durable",
        points: 58,
        total: 58,
        criteriaPassed: 4,
        criteriaTotal: 4,
        rubricHash: rubricH,
        solveUsd: 1,
        judgeUsd: 1,
        delivered: true,
        cut: [],
        peeked: [],
        build: { of: RUN, usd: 1 },
      }),
    );
    const probeAlt = runSync(["python3", "-c", PROBE_SCRIPT, store]);
    expect(probeAlt.exitCode).toBe(0);
    expect(new TextDecoder().decode(probeAlt.stdout)).toContain('"detailsState":"ok"');

    const missOutDir = join(store, "dataset", task, "eval_result", `eval_pi-missod__${taskSlug}`);
    mkdirSync(missOutDir, { recursive: true });
    const zeroDet = join(missOutDir, "claude-opus-5-5_judge.json");
    writeFileSync(
      zeroDet,
      JSON.stringify({
        total_score: 0,
        max_score: 58,
        rubrics: [{ index: 0, weight: 58, result: { score: 0, criteria_passed: 0, criteria_count: 1 } }],
      }),
    );
    writeFileSync(
      join(missOutDir, "judge-meta.json"),
      JSON.stringify({
        detailsDigest: sha256(readFileSync(zeroDet, "utf8")),
        rubricHash: rubricH,
        effort: "medium",
        cap: 200_000,
        terminalOutcome: "no-answer",
      }),
    );
    mkdirSync(join(store, "judged", "pi-missod"), { recursive: true });
    const missRow = {
      arm: "pi-missod",
      task,
      label: `pi-missod__${taskSlug}`,
      harness: DIGEST,
      runtime: "pi-durable",
      points: 0,
      total: 58,
      criteriaPassed: 0,
      criteriaTotal: 1,
      rubricHash: rubricH,
      solveUsd: 1,
      judgeUsd: 0,
      delivered: false,
      terminalOutcome: "no-answer",
      cut: [],
      peeked: [],
      build: { of: RUN, usd: 0 },
    };
    writeFileSync(join(store, "judged", "pi-missod", `${taskSlug}.json`), JSON.stringify(missRow));
    expect(
      inspectJudgeDetails(missRow, {
        datasetDir: join(store, "dataset"),
        evalLabel: `pi-missod__${taskSlug}`,
        cap: 200_000,
        runtime: "pi-durable",
        hasLock: true,
      }).ok,
    ).toBe(false);
    const probeMiss = new TextDecoder().decode(runSync(["python3", "-c", PROBE_SCRIPT, store]).stdout);
    const missLine = probeMiss.split("\n").find((l) => l.includes('"armDir":"pi-missod"')) ?? "";
    expect(missLine).toContain('"detailsState":"bad"');

    const negStore = join(r17, "neg");
    for (const t of JOBBENCH_TASKS) {
      const slug = t.replace("/", "__");
      const maxPts = JOBBENCH_CANONICAL_MAX.get(t) ?? 50;
      for (const [arm, h, bOf, bUsd] of [
        ["pi-neg", DIGEST, RUN, -1000],
        ["base-pi-neg", BARE_HARNESS_DIGEST, "base", 0],
      ] as const) {
        mkdirSync(join(negStore, "judged", arm), { recursive: true });
        writeFileSync(
          join(negStore, "judged", arm, `${slug}.json`),
          JSON.stringify({
            arm,
            task: t,
            label: `${arm}__${slug}`,
            harness: h,
            runtime: "pi-durable",
            points: 30,
            total: maxPts,
            solveUsd: 1,
            judgeUsd: 1,
            delivered: true,
            cut: [],
            peeked: [],
            build: { of: bOf, usd: bUsd },
          }),
        );
      }
    }
    for (const [arm, h, camp, bOf] of [
      ["pi-neg", DIGEST, RUN, RUN],
      ["base-pi-neg", BARE_HARNESS_DIGEST, null, "base"],
    ] as const) {
      mkdirSync(join(negStore, "trees", arm), { recursive: true });
      writeFileSync(
        join(negStore, "trees", arm, "export.json"),
        JSON.stringify({ harness: h, mode: "pi", campaign: camp }),
      );
      writeFileSync(join(negStore, "trees", `${arm}.build.json`), JSON.stringify({ of: bOf, usd: 0 }));
    }
    expect(qualifiedPairsInStore(negStore, contractFilterFor("jobbench"))).toEqual([]);
    expect(renderBenchTableLines(negStore, undefined, ["pi-neg"]).join("\n")).not.toContain("-1000");

    const baseCorrupt = join(r17, "base-corrupt");
    for (const t of JOBBENCH_TASKS) {
      const slug = t.replace("/", "__");
      const maxPts = JOBBENCH_CANONICAL_MAX.get(t) ?? 50;
      for (const [arm, h, bOf] of [
        ["pi-ok", DIGEST, RUN],
        ["base-pi-ok", BARE_HARNESS_DIGEST, "base"],
      ] as const) {
        mkdirSync(join(baseCorrupt, "judged", arm), { recursive: true });
        writeFileSync(
          join(baseCorrupt, "judged", arm, `${slug}.json`),
          JSON.stringify({
            arm,
            task: t,
            label: `${arm}__${slug}`,
            harness: h,
            runtime: "pi-durable",
            points: 30,
            total: maxPts,
            solveUsd: 1,
            judgeUsd: 1,
            delivered: true,
            cut: [],
            peeked: [],
            build: { of: bOf, usd: 0 },
          }),
        );
      }
    }
    mkdirSync(join(baseCorrupt, "trees", "pi-ok"), { recursive: true });
    writeFileSync(
      join(baseCorrupt, "trees", "pi-ok", "export.json"),
      JSON.stringify({ harness: DIGEST, mode: "pi", campaign: RUN }),
    );
    writeFileSync(join(baseCorrupt, "trees", "pi-ok.build.json"), JSON.stringify({ of: RUN, usd: 0 }));
    mkdirSync(join(baseCorrupt, "trees", "base-pi-ok"), { recursive: true });
    writeFileSync(
      join(baseCorrupt, "trees", "base-pi-ok", "export.json"),
      JSON.stringify({ harness: "f".repeat(64), mode: "pi", campaign: "spoof" }),
    );
    writeFileSync(
      join(baseCorrupt, "trees", "base-pi-ok.build.json"),
      JSON.stringify({ of: "spoof", usd: 10 }),
    );
    expect(qualifiedPairsInStore(baseCorrupt, contractFilterFor("jobbench"))).toEqual([]);
    const probeBaseBad = runSync(["python3", "-c", PROBE_SCRIPT, baseCorrupt]);
    expect(
      parseProbeOutput(new TextDecoder().decode(probeBaseBad.stdout), contractFilterFor("jobbench")).completed
        .size,
    ).toBe(0);

    const histUndeliv = join(r17, "hist-undeliv");
    mkdirSync(join(histUndeliv, "judged", "leg-u"), { recursive: true });
    writeFileSync(
      join(histUndeliv, "judged", "leg-u", `${taskSlug}.json`),
      JSON.stringify({
        arm: "leg-u",
        task,
        label: `leg-u__${taskSlug}`,
        harness: DIGEST,
        runtime: "claude-code",
        points: 0,
        total: 58,
        solveUsd: 1,
        judgeUsd: 0,
        delivered: false,
        cut: [],
        peeked: [],
      }),
    );
    const histLine = renderBenchTableLines(histUndeliv, task, ["leg-u"]).join("\n");
    expect(histLine).toContain("score 0/0 (?%)");
    expect(histLine).toContain("undelivered 1");

    const provFake = join(r17, "prov-fake");
    mkdirSync(join(provFake, "harness", "agent"), { recursive: true });
    const fakeRec = `pkg.py,sha256=${"A".repeat(43)},5\n`;
    writeFileSync(
      join(provFake, "export.json"),
      JSON.stringify({
        harness: DIGEST,
        mode: "pi",
        rebuilt: { for: "linux-x64", interpreters: [], distributions: ["demo==1.0"] },
        transformProof: {
          rebuiltRemoved: [
            { path: "site/demo-1.0.dist-info/RECORD", mode: 0o100644, content: sha256(fakeRec) },
          ],
          rebuiltAdded: [],
          rebuiltOrigRecords: { "site/demo-1.0.dist-info/RECORD": fakeRec },
        },
      }),
    );
    const noToolRes = runSync([
      "python3",
      "-c",
      PROVISION_REBUILT_SCRIPT,
      join(provFake, "export.json"),
      "3.12",
      "linux-x64",
      ".local/share/ana-python/versions",
      DIGEST,
    ]);
    expect(noToolRes.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(noToolRes.stderr)).toContain("lacks physical harness/.toolchain");

    mkdirSync(join(provFake, "harness", ".toolchain", "site", "demo-1.0.dist-info"), { recursive: true });
    writeFileSync(join(provFake, "harness", ".toolchain", "site", "demo-1.0.dist-info", "RECORD"), fakeRec);
    writeFileSync(
      join(provFake, "export.json"),
      JSON.stringify({
        harness: DIGEST,
        mode: "pi",
        rebuilt: { for: "linux-x64", interpreters: [], distributions: ["demo==1.0"] },
        transformProof: {
          rebuiltRemoved: [
            { path: "site/demo-1.0.dist-info/RECORD", mode: 0o100644, content: sha256(fakeRec) },
          ],
          rebuiltAdded: ["site/demo-1.0.dist-info/RECORD"],
          rebuiltOrigRecords: { "site/demo-1.0.dist-info/RECORD": fakeRec },
        },
      }),
    );
    const wrongDigestRes = runSync([
      "python3",
      "-c",
      PROVISION_REBUILT_SCRIPT,
      join(provFake, "export.json"),
      "3.12",
      "linux-x64",
      ".local/share/ana-python/versions",
      DIGEST,
    ]);
    expect(wrongDigestRes.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(wrongDigestRes.stderr)).toContain("reconstructs");

    const provReal = join(r17, "prov-real");
    const realHarness = join(provReal, "harness");
    const site312 = join(
      realHarness,
      ".toolchain",
      "lib",
      "python3.12",
      "site-packages",
      "demo-1.0.dist-info",
    );
    const site314 = join(
      realHarness,
      ".toolchain",
      "lib",
      "python3.14",
      "site-packages",
      "demo-1.0.dist-info",
    );
    mkdirSync(join(realHarness, "agent"), { recursive: true });
    mkdirSync(site312, { recursive: true });
    mkdirSync(site314, { recursive: true });
    writeFileSync(
      join(realHarness, "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    writeFileSync(join(site312, "RECORD"), fakeRec);
    writeFileSync(join(site314, "RECORD"), fakeRec);
    const realDigest = (await openHarness(realHarness)).digest;
    writeFileSync(
      join(provReal, "export.json"),
      JSON.stringify({
        harness: realDigest,
        mode: "pi",
        rebuilt: {
          for: "linux-x64",
          interpreters: [],
          distributions: ["demo==1.0"],
          distributionTargets: [],
        },
        transformProof: {
          rebuiltRemoved: [],
          rebuiltAdded: [],
          rebuiltOrigRecords: {
            "lib/python3.12/site-packages/demo-1.0.dist-info/RECORD": fakeRec,
            "lib/python3.14/site-packages/demo-1.0.dist-info/RECORD": fakeRec,
          },
        },
      }),
    );
    const uvBinDir = join(r17, "fake-uv");
    const uvLog = join(r17, "uv-calls.log");
    mkdirSync(uvBinDir, { recursive: true });
    writeFileSync(join(uvBinDir, "uv"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(uvLog)}\n`);
    chmodSync(join(uvBinDir, "uv"), 0o755);
    const provWarm = runSync(
      [
        "python3",
        "-c",
        PROVISION_REBUILT_SCRIPT,
        join(provReal, "export.json"),
        "3.12",
        "linux-x64",
        ".local/share/ana-python/versions",
        realDigest,
      ],
      { env: { ...runtimeProcess.env, PATH: `${uvBinDir}:${runtimeProcess.env.PATH ?? ""}` } },
    );
    expect(provWarm.exitCode, new TextDecoder().decode(provWarm.stderr)).toBe(0);
    const uvCalls = readFileSync(uvLog, "utf8");
    expect(uvCalls).toContain("--python-version 3.12");
    expect(uvCalls).toContain("--python-version 3.14");

    const blindDone = join(r17, "blind-done");
    const compFolder = join(blindDone, "comparisons", "done-c1");
    mkdirSync(compFolder, { recursive: true });
    const doneTerms = {
      id: "done-c1",
      confirm: true,
      tasks: [task],
      sides: ["xaaaa11r1"],
      condition: "pi-durable",
      cap: 200_000,
    };
    writeFileSync(join(compFolder, "terms.json"), JSON.stringify(doneTerms));
    writeFileSync(join(compFolder, "terms.sha256"), `${hashJsonValue(doneTerms)}\n`);
    const doneEval = join(blindDone, "dataset", task, "eval_result", `eval_xaaaa11r1__${taskSlug}`);
    mkdirSync(doneEval, { recursive: true });
    writeFileSync(join(doneEval, "claude-opus-5-5_judge.json"), JSON.stringify(naturalDetails));
    const doneOut = join(blindDone, "dataset", task, "model_output", `xaaaa11r1__${taskSlug}`);
    mkdirSync(doneOut, { recursive: true });
    writeFileSync(join(doneOut, "a.txt"), "hi\n");
    writeFileSync(
      join(doneEval, "judge-meta.json"),
      JSON.stringify({
        detailsDigest: sha256(readFileSync(join(doneEval, "claude-opus-5-5_judge.json"), "utf8")),
        rubricHash: rubricH,
        effort: "medium",
        cap: 200_000,
        outputDigest: hashJsonValue(treeContent(doneOut)),
        peeked: [],
        cut: [],
      }),
    );
    mkdirSync(join(blindDone, "judged-meta"), { recursive: true });
    writeFileSync(
      join(blindDone, "judged-meta", "xaaaa11r1.condition.json"),
      JSON.stringify({
        arm: "xaaaa11r1",
        harness: BARE_HARNESS_DIGEST,
        condition: "pi-durable",
        cap: 200_000,
        rubrics: { [task]: rubricH },
        inputs: { [task]: "c".repeat(64) },
      }),
    );
    mkdirSync(join(blindDone, "judged", "xaaaa11r1"), { recursive: true });
    writeFileSync(
      join(blindDone, "judged", "xaaaa11r1", `${taskSlug}.json`),
      JSON.stringify({
        arm: "xaaaa11r1",
        task,
        label: `xaaaa11r1__${taskSlug}`,
        harness: BARE_HARNESS_DIGEST,
        runtime: "pi-durable",
        points: 58,
        total: 58,
        criteriaPassed: 4,
        criteriaTotal: 4,
        rubricHash: rubricH,
        solveUsd: 1,
        judgeUsd: 1,
        delivered: true,
        cut: [],
        peeked: [],
        build: { of: "base", usd: 0 },
      }),
    );
    const blindTable = renderBenchTableLines(blindDone, task, ["xaaaa11r1"]).join("\n");
    expect(blindTable).toContain("blinded");
    expect(blindTable).not.toContain("bareSolver");
    expect(blindTable).not.toContain("build 0.00");

    const baseExportLines = [
      `STORE ${JSON.stringify({ hasTrees: true, hasDataset: true })}`,
      `EXPORT ${JSON.stringify({ label: "pi-r18", harness: DIGEST, mode: "pi", campaign: RUN, buildJson: true, buildOf: RUN, buildUsd: 1 })}`,
      `EXPORT ${JSON.stringify({ label: "base-pi-r18", harness: BARE_HARNESS_DIGEST, mode: "pi", campaign: null, buildJson: true, buildOf: "base", buildUsd: 0 })}`,
      ...JOBBENCH_TASKS.flatMap((t) => [
        `JUDGED ${JSON.stringify({ armDir: "pi-r18", file: `${t.replace("/", "__")}.json`, detailsState: "ok", raw: { arm: "pi-r18", task: t, label: `pi-r18__${t.replace("/", "__")}`, harness: DIGEST, runtime: "pi-durable", points: 30, total: JOBBENCH_CANONICAL_MAX.get(t), solveUsd: 1, judgeUsd: 1, delivered: true, cut: [], peeked: [], build: { of: RUN, usd: 1 } } })}`,
        `JUDGED ${JSON.stringify({ armDir: "base-pi-r18", file: `${t.replace("/", "__")}.json`, detailsState: "ok", raw: { arm: "base-pi-r18", task: t, label: `base-pi-r18__${t.replace("/", "__")}`, harness: BARE_HARNESS_DIGEST, runtime: "pi-durable", points: 25, total: JOBBENCH_CANONICAL_MAX.get(t), solveUsd: 1, judgeUsd: 1, delivered: true, cut: [], peeked: [], build: { of: "base", usd: 0 } } })}`,
      ]),
    ];
    expect(
      parseProbeOutput(baseExportLines.join("\n"), contractFilterFor("jobbench")).completed.has("pi-r18"),
    ).toBe(true);
    const missingBaseExport = baseExportLines.filter((line) => !line.includes('"base-pi-r18","harness"'));
    expect(
      parseProbeOutput(missingBaseExport.join("\n"), contractFilterFor("jobbench")).completed.has("pi-r18"),
    ).toBe(false);
    const nullEmbBuild = [
      `EXPORT ${JSON.stringify({ label: "pi-r18", harness: DIGEST, mode: "pi", campaign: RUN, hasEmbeddedBuild: true, embeddedBuild: null, buildJson: false })}`,
      ...baseExportLines.slice(2),
    ];
    expect(
      parseProbeOutput(nullEmbBuild.join("\n"), contractFilterFor("jobbench")).completed.has("pi-r18"),
    ).toBe(false);

    const kRecs = [
      {
        task,
        harness: DIGEST,
        portableHarness: null,
        runtime: "pi-durable",
        cap: 200_000,
        rubricHash: rubricH,
      },
    ];
    const mkLock = (judgeHash: string | null) => ({
      arm: "pi-k",
      harness: DIGEST,
      portableHarness: null,
      condition: "pi-durable",
      cap: 200_000,
      peer: null,
      scorerCommit: "abc1234",
      judgeHash,
      rubrics: { [task]: rubricH },
      inputs: { [task]: "d".repeat(64) },
    });
    const keyA = armRubricKey(kRecs, mkLock("1".repeat(64)), [task]);
    const keyB = armRubricKey(kRecs, mkLock("2".repeat(64)), [task]);
    const keyNone = armRubricKey(kRecs, mkLock(null), [task]);
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(keyNone);
    expect(keyB).not.toBe(keyNone);

    const ambEval = join(r17, "amb-eval");
    mkdirSync(ambEval, { recursive: true });
    writeFileSync(join(ambEval, "claude-opus-5-5_judge.json"), "{}");
    writeFileSync(join(ambEval, "alt_judge.json"), "{}");
    expect(resolveJudgeDetailsFile(ambEval, true)).toBe(AMBIGUOUS_JUDGE_DETAILS);

    const crlfProv = join(r17, "prov-crlf");
    const crlfH = join(crlfProv, "harness");
    const crlfSite = join(crlfH, ".toolchain", "lib", "python3.12", "site-packages", "demo-1.0.dist-info");
    mkdirSync(join(crlfH, "agent"), { recursive: true });
    mkdirSync(crlfSite, { recursive: true });
    writeFileSync(join(crlfH, "agent", "BUILT_AGENTS.md"), "# Guide\r\nLine two\r\n");
    writeFileSync(
      join(crlfH, "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    writeFileSync(join(crlfSite, "RECORD"), fakeRec);
    const crlfDigest = (await openHarness(crlfH)).digest;
    writeFileSync(
      join(crlfProv, "export.json"),
      JSON.stringify({
        harness: crlfDigest,
        mode: "pi",
        rebuilt: {
          for: "linux-x64",
          interpreters: [],
          distributions: ["demo==1.0"],
          distributionTargets: [],
        },
        transformProof: {
          rebuiltRemoved: [],
          rebuiltAdded: [],
          rebuiltOrigRecords: { "lib/python3.12/site-packages/demo-1.0.dist-info/RECORD": fakeRec },
        },
      }),
    );
    const crlfRes = runSync(
      [
        "python3",
        "-c",
        PROVISION_REBUILT_SCRIPT,
        join(crlfProv, "export.json"),
        "3.12",
        "linux-x64",
        ".local/share/ana-python/versions",
        crlfDigest,
      ],
      { env: { ...runtimeProcess.env, PATH: `${uvBinDir}:${runtimeProcess.env.PATH ?? ""}` } },
    );
    expect(crlfRes.exitCode, new TextDecoder().decode(crlfRes.stderr)).toBe(0);

    const fakeInterpDir = join(r17, "prov-fake-interp");
    const fakeInterpOrig = join(fakeInterpDir, "orig");
    mkdirSync(join(fakeInterpOrig, "agent"), { recursive: true });
    mkdirSync(join(fakeInterpOrig, ".toolchain"), { recursive: true });
    writeFileSync(
      join(fakeInterpOrig, "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    writeFileSync(join(fakeInterpOrig, ".toolchain", "note.txt"), "not python\n");
    const fakeOrigDigest = (await openHarness(fakeInterpOrig)).digest;
    const fakeInterpAfter = join(fakeInterpDir, "harness");
    mkdirSync(join(fakeInterpAfter, "agent"), { recursive: true });
    mkdirSync(join(fakeInterpAfter, ".toolchain", "lib", "python3.12"), { recursive: true });
    writeFileSync(
      join(fakeInterpAfter, "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    writeFileSync(join(fakeInterpAfter, ".toolchain", "lib", "python3.12", "os.py"), "# fake\n");
    writeFileSync(
      join(fakeInterpDir, "export.json"),
      JSON.stringify({
        harness: fakeOrigDigest,
        mode: "pi",
        rebuilt: { for: "linux-x64", interpreters: [". (CPython 3.12.9)"], distributions: [] },
        transformProof: {
          rebuiltRemoved: [{ path: "note.txt", mode: 0o100644, content: sha256("not python\n") }],
          rebuiltAdded: ["lib", "lib/python3.12", "lib/python3.12/os.py"],
        },
      }),
    );
    const fakeInterpRes = runSync(
      [
        "python3",
        "-c",
        PROVISION_REBUILT_SCRIPT,
        join(fakeInterpDir, "export.json"),
        "3.12",
        "linux-x64",
        ".local/share/ana-python/versions",
        fakeOrigDigest,
      ],
      { env: { ...runtimeProcess.env, PATH: `${uvBinDir}:${runtimeProcess.env.PATH ?? ""}` } },
    );
    expect(fakeInterpRes.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(fakeInterpRes.stderr)).toContain("removes non-interpreter file");

    expect(() => validateTaskId("a__/task1")).toThrow(/malformed JobBench task id/u);
    expect(() => validateTaskId("a/__task1")).toThrow(/malformed JobBench task id/u);
    expect(() => validateTaskId("a__b/task1")).toThrow(/malformed JobBench task id/u);

    const jhA = "1".repeat(64);
    const jhB = "2".repeat(64);
    const rhA = "3".repeat(64);
    const ihA = "4".repeat(64);
    const makePairLines = (opts: {
      readonly candPortable?: string;
      readonly basePortable?: string;
      readonly metaJudgeHash?: string | null;
      readonly omitCandCampaign?: boolean;
      readonly omitCandUsd?: boolean;
    }) => {
      const candExport: JsonObject = {
        label: "pi-r19",
        harness: DIGEST,
        mode: "pi",
        ...(opts.omitCandCampaign === true ? {} : { campaign: RUN }),
        buildJson: true,
        buildOf: RUN,
        ...(opts.omitCandUsd === true ? {} : { buildUsd: 1 }),
      };
      const baseExport: JsonObject = {
        label: "base-pi-r19",
        harness: BARE_HARNESS_DIGEST,
        mode: "pi",
        campaign: null,
        buildJson: true,
        buildOf: "base",
        buildUsd: 0,
      };
      const lockCommon = {
        condition: "pi-durable",
        cap: 200_000,
        judgeHash: jhA,
        rubrics: Object.fromEntries(JOBBENCH_TASKS.map((t) => [t, rhA])),
        inputs: Object.fromEntries(JOBBENCH_TASKS.map((t) => [t, ihA])),
      };
      return [
        `STORE ${JSON.stringify({ hasTrees: true, hasDataset: true })}`,
        `EXPORT ${JSON.stringify(candExport)}`,
        `EXPORT ${JSON.stringify(baseExport)}`,
        `LOCK ${JSON.stringify({ arm: "pi-r19", raw: { arm: "pi-r19", harness: DIGEST, ...(opts.candPortable === undefined ? {} : { portableHarness: opts.candPortable }), peer: "base-pi-r19", ...lockCommon } })}`,
        `LOCK ${JSON.stringify({ arm: "base-pi-r19", raw: { arm: "base-pi-r19", harness: BARE_HARNESS_DIGEST, ...(opts.basePortable === undefined ? {} : { portableHarness: opts.basePortable }), peer: "pi-r19", ...lockCommon } })}`,
        ...JOBBENCH_TASKS.flatMap((t) => [
          `JUDGED ${JSON.stringify({ armDir: "pi-r19", file: `${t.replace("/", "__")}.json`, detailsState: "ok", judgeHash: opts.metaJudgeHash === undefined ? jhA : opts.metaJudgeHash, raw: { arm: "pi-r19", task: t, label: `pi-r19__${t.replace("/", "__")}`, harness: DIGEST, ...(opts.candPortable === undefined ? {} : { portableHarness: opts.candPortable }), runtime: "pi-durable", rubricHash: rhA, points: 30, total: JOBBENCH_CANONICAL_MAX.get(t), solveUsd: 1, judgeUsd: 1, delivered: true, cut: [], peeked: [], build: { of: RUN, usd: 1 } } })}`,
          `JUDGED ${JSON.stringify({ armDir: "base-pi-r19", file: `${t.replace("/", "__")}.json`, detailsState: "ok", judgeHash: jhA, raw: { arm: "base-pi-r19", task: t, label: `base-pi-r19__${t.replace("/", "__")}`, harness: BARE_HARNESS_DIGEST, ...(opts.basePortable === undefined ? {} : { portableHarness: opts.basePortable }), runtime: "pi-durable", rubricHash: rhA, points: 25, total: JOBBENCH_CANONICAL_MAX.get(t), solveUsd: 1, judgeUsd: 1, delivered: true, cut: [], peeked: [], build: { of: "base", usd: 0 } } })}`,
        ]),
      ].join("\n");
    };
    expect(parseProbeOutput(makePairLines({}), contractFilterFor("jobbench")).completed.has("pi-r19")).toBe(
      true,
    );
    expect(
      parseProbeOutput(makePairLines({ metaJudgeHash: jhB }), contractFilterFor("jobbench")).completed.has(
        "pi-r19",
      ),
    ).toBe(false);
    expect(
      parseProbeOutput(makePairLines({ metaJudgeHash: null }), contractFilterFor("jobbench")).completed.has(
        "pi-r19",
      ),
    ).toBe(false);
    expect(
      parseProbeOutput(
        makePairLines({ candPortable: DIGEST, basePortable: DIGEST }),
        contractFilterFor("jobbench"),
      ).completed.has("pi-r19"),
    ).toBe(false);
    expect(
      parseProbeOutput(
        makePairLines({ candPortable: DIGEST, basePortable: "9".repeat(64) }),
        contractFilterFor("jobbench"),
      ).completed.has("pi-r19"),
    ).toBe(false);
    expect(
      parseProbeOutput(
        makePairLines({ omitCandCampaign: true }),
        contractFilterFor("jobbench"),
      ).completed.has("pi-r19"),
    ).toBe(false);
    expect(
      parseProbeOutput(makePairLines({ omitCandUsd: true }), contractFilterFor("jobbench")).completed.has(
        "pi-r19",
      ),
    ).toBe(false);

    const symStore = join(r17, "r19-sym-summary");
    mkdirSync(join(symStore, "judged", "pi-sym"), { recursive: true });
    mkdirSync(join(symStore, "judged", "base-pi-sym"), { recursive: true });
    mkdirSync(join(symStore, "judged-meta"), { recursive: true });
    mkdirSync(join(symStore, "trees", "pi-sym"), { recursive: true });
    mkdirSync(join(symStore, "trees", "base-pi-sym"), { recursive: true });
    writeFileSync(
      join(symStore, "trees", "pi-sym", "export.json"),
      JSON.stringify({ harness: DIGEST, mode: "pi", campaign: RUN }),
    );
    writeFileSync(join(symStore, "trees", "pi-sym.build.json"), JSON.stringify({ of: RUN, usd: 1 }));
    writeFileSync(
      join(symStore, "trees", "base-pi-sym", "export.json"),
      JSON.stringify({ harness: BARE_HARNESS_DIGEST, mode: "pi", campaign: null }),
    );
    writeFileSync(join(symStore, "trees", "base-pi-sym.build.json"), JSON.stringify({ of: "base", usd: 0 }));
    for (const [arm, harness, peer, bOf, bUsd] of [
      ["pi-sym", DIGEST, "base-pi-sym", RUN, 1],
      ["base-pi-sym", BARE_HARNESS_DIGEST, "pi-sym", "base", 0],
    ] as const) {
      writeFileSync(
        join(symStore, "judged-meta", `${arm}.condition.json`),
        JSON.stringify({
          arm,
          harness,
          condition: "pi-durable",
          cap: 200_000,
          peer,
          judgeHash: jhA,
          rubrics: Object.fromEntries(JOBBENCH_TASKS.map((t) => [t, rhA])),
          inputs: Object.fromEntries(JOBBENCH_TASKS.map((t) => [t, ihA])),
        }),
      );
      for (const t of JOBBENCH_TASKS) {
        const slug = t.replace("/", "__");
        const total = JOBBENCH_CANONICAL_MAX.get(t) ?? 50;
        const symOutDir = join(symStore, "dataset", t, "model_output", `${arm}__${slug}`);
        const symEvalDir = join(symStore, "dataset", t, "eval_result", `eval_${arm}__${slug}`);
        mkdirSync(symOutDir, { recursive: true });
        mkdirSync(symEvalDir, { recursive: true });
        writeFileSync(join(symOutDir, "ans.txt"), "ok\n");
        const dFile = join(symEvalDir, "claude-opus-5-5_judge.json");
        writeFileSync(
          dFile,
          JSON.stringify({
            total_score: 20,
            max_score: total,
            total_count: 1,
            rubrics: [
              { index: 0, weight: total, result: { score: 20, criteria_passed: 1, criteria_count: 1 } },
            ],
          }),
        );
        writeFileSync(
          join(symEvalDir, "judge-meta.json"),
          JSON.stringify({
            detailsDigest: sha256OfFile(dFile),
            outputDigest: hashJsonValue(treeContent(symOutDir)),
            rubricHash: rhA,
            judgeHash: jhA,
            effort: "medium",
            cap: 200_000,
            peeked: [],
            cut: [],
          }),
        );
        writeFileSync(
          join(symStore, "judged", arm, `${slug}.json`),
          JSON.stringify({
            arm,
            task: t,
            label: `${arm}__${slug}`,
            harness,
            runtime: "pi-durable",
            rubricHash: rhA,
            points: 20,
            total,
            criteriaPassed: 1,
            criteriaTotal: 1,
            solveUsd: 1,
            judgeUsd: 1,
            delivered: true,
            cut: [],
            peeked: [],
            build: { of: bOf, usd: bUsd },
          }),
        );
      }
    }
    expect(qualifiedPairsInStore(symStore, contractFilterFor("jobbench")).map((p) => p.arm)).toEqual([
      "pi-sym",
    ]);
    const symProbeOk = runSync(["python3", "-c", PROBE_SCRIPT, symStore]);
    expect(
      parseProbeOutput(
        new TextDecoder().decode(symProbeOk.stdout),
        contractFilterFor("jobbench"),
      ).completed.has("pi-sym"),
    ).toBe(true);
    const firstSlug = `${JOBBENCH_TASKS[0]?.replace("/", "__") ?? "biostatisticians__task2"}.json`;
    const targetSum = join(symStore, "judged", "pi-sym", firstSlug);
    const extSum = join(symStore, "ext-summary.json");
    writeFileSync(extSum, readFileSync(targetSum));
    rmSync(targetSum);
    symlinkSync(extSum, targetSum);
    expect(qualifiedPairsInStore(symStore, contractFilterFor("jobbench"))).toEqual([]);
    const symProbeBad = runSync(["python3", "-c", PROBE_SCRIPT, symStore]);
    expect(
      parseProbeOutput(
        new TextDecoder().decode(symProbeBad.stdout),
        contractFilterFor("jobbench"),
      ).completed.has("pi-sym"),
    ).toBe(false);

    const nonExecDir = join(r17, "prov-nonexec");
    const nonExecOrig = join(nonExecDir, "orig");
    mkdirSync(join(nonExecOrig, "agent"), { recursive: true });
    mkdirSync(join(nonExecOrig, ".toolchain", "bin"), { recursive: true });
    mkdirSync(join(nonExecOrig, ".toolchain", "lib", "python3.12"), { recursive: true });
    writeFileSync(
      join(nonExecOrig, "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    writeFileSync(join(nonExecOrig, ".toolchain", "bin", "python3.12"), "plain text\n", { mode: 0o644 });
    writeFileSync(join(nonExecOrig, ".toolchain", "lib", "python3.12", "os.py"), "# stdlib\n");
    const nonExecDigest = (await openHarness(nonExecOrig)).digest;
    const nonExecAfter = join(nonExecDir, "harness");
    mkdirSync(join(nonExecAfter, "agent"), { recursive: true });
    mkdirSync(join(nonExecAfter, ".toolchain", "bin"), { recursive: true });
    mkdirSync(join(nonExecAfter, ".toolchain", "lib", "python3.12"), { recursive: true });
    writeFileSync(
      join(nonExecAfter, "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    writeFileSync(join(nonExecAfter, ".toolchain", "bin", "python3.12"), "new bin\n", { mode: 0o755 });
    writeFileSync(join(nonExecAfter, ".toolchain", "lib", "python3.12", "os.py"), "# stdlib\n");
    writeFileSync(
      join(nonExecDir, "export.json"),
      JSON.stringify({
        harness: nonExecDigest,
        mode: "pi",
        rebuilt: { for: "linux-x64", interpreters: [". (CPython 3.12.9)"], distributions: [] },
        transformProof: {
          rebuiltRemoved: [{ path: "bin/python3.12", mode: 0o100644, content: sha256("plain text\n") }],
          rebuiltAdded: ["bin/python3.12"],
        },
      }),
    );
    const nonExecRes = runSync(
      [
        "python3",
        "-c",
        PROVISION_REBUILT_SCRIPT,
        join(nonExecDir, "export.json"),
        "3.12",
        "linux-x64",
        ".local/share/ana-python/versions",
        nonExecDigest,
      ],
      { env: { ...runtimeProcess.env, PATH: `${uvBinDir}:${runtimeProcess.env.PATH ?? ""}` } },
    );
    expect(nonExecRes.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(nonExecRes.stderr)).toContain("removes unauthenticated executable");

    const customLibDir = join(r17, "prov-custom-so");
    const customLibOrig = join(customLibDir, "orig");
    mkdirSync(join(customLibOrig, "agent"), { recursive: true });
    mkdirSync(join(customLibOrig, ".toolchain", "lib"), { recursive: true });
    writeFileSync(
      join(customLibOrig, "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    writeFileSync(join(customLibOrig, ".toolchain", "pyvenv.cfg"), "home = /usr/bin\n");
    writeFileSync(join(customLibOrig, ".toolchain", "lib", "custom_engine.so"), "elf\n");
    const customLibDigest = (await openHarness(customLibOrig)).digest;
    const customLibAfter = join(customLibDir, "harness");
    mkdirSync(join(customLibAfter, "agent"), { recursive: true });
    mkdirSync(join(customLibAfter, ".toolchain", "lib", "python3.12"), { recursive: true });
    writeFileSync(
      join(customLibAfter, "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    writeFileSync(join(customLibAfter, ".toolchain", "lib", "python3.12", "os.py"), "# stdlib\n");
    writeFileSync(
      join(customLibDir, "export.json"),
      JSON.stringify({
        harness: customLibDigest,
        mode: "pi",
        rebuilt: { for: "linux-x64", interpreters: [". (CPython 3.12.9)"], distributions: [] },
        transformProof: {
          rebuiltRemoved: [
            { path: "pyvenv.cfg", mode: 0o100644, content: sha256("home = /usr/bin\n") },
            { path: "lib/custom_engine.so", mode: 0o100644, content: sha256("elf\n") },
          ],
          rebuiltAdded: ["lib/python3.12", "lib/python3.12/os.py"],
          rebuiltOrigPyvenvCfg: { "pyvenv.cfg": "home = /usr/bin\n" },
        },
      }),
    );
    const customLibRes = runSync(
      [
        "python3",
        "-c",
        PROVISION_REBUILT_SCRIPT,
        join(customLibDir, "export.json"),
        "3.12",
        "linux-x64",
        ".local/share/ana-python/versions",
        customLibDigest,
      ],
      { env: { ...runtimeProcess.env, PATH: `${uvBinDir}:${runtimeProcess.env.PATH ?? ""}` } },
    );
    expect(customLibRes.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(customLibRes.stderr)).toContain("pyvenv.cfg version");

    const mixedDistDir = join(r17, "prov-mixed-dist-packages");
    const mixedOrig = join(mixedDistDir, "orig");
    const distInfoRel = "lib/python3.12/dist-packages/demo-1.0.dist-info";
    mkdirSync(join(mixedOrig, "agent"), { recursive: true });
    mkdirSync(join(mixedOrig, ".toolchain", "bin"), { recursive: true });
    mkdirSync(join(mixedOrig, ".toolchain", distInfoRel), { recursive: true });
    writeFileSync(
      join(mixedOrig, "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    const mixedCfg = "version_info = 3.12.9.final.0\n";
    writeFileSync(join(mixedOrig, ".toolchain", "pyvenv.cfg"), mixedCfg);
    symlinkSync("/usr/bin/python3.12", join(mixedOrig, ".toolchain", "bin", "python3"));
    const mixedPyLinkMode = lstatSync(join(mixedOrig, ".toolchain", "bin", "python3")).mode;
    writeFileSync(join(mixedOrig, ".toolchain", distInfoRel, "RECORD"), fakeRec);
    const mixedOrigDigest = (await openHarness(mixedOrig)).digest;
    const mixedAfter = join(mixedDistDir, "harness");
    mkdirSync(join(mixedAfter, "agent"), { recursive: true });
    mkdirSync(join(mixedAfter, ".toolchain", "bin"), { recursive: true });
    mkdirSync(join(mixedAfter, ".toolchain", "lib", "python3.12"), { recursive: true });
    mkdirSync(join(mixedAfter, ".toolchain", distInfoRel), { recursive: true });
    writeFileSync(
      join(mixedAfter, "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    writeFileSync(join(mixedAfter, ".toolchain", "bin", "python3"), "new-py\n", { mode: 0o755 });
    writeFileSync(join(mixedAfter, ".toolchain", "lib", "python3.12", "os.py"), "# stdlib\n");
    writeFileSync(join(mixedAfter, ".toolchain", distInfoRel, "RECORD"), `${fakeRec}demo/__init__.py,,\n`);
    writeFileSync(
      join(mixedDistDir, "export.json"),
      JSON.stringify({
        harness: mixedOrigDigest,
        mode: "pi",
        rebuilt: {
          for: "linux-x64",
          interpreters: [". (CPython 3.12.9)"],
          distributions: ["demo==1.0"],
          distributionTargets: [
            { requirement: "demo==1.0", python: "3.12", site: "lib/python3.12/dist-packages" },
          ],
        },
        transformProof: {
          rebuiltRemoved: [
            { path: "pyvenv.cfg", mode: 0o100644, content: sha256(mixedCfg) },
            { path: "bin/python3", mode: mixedPyLinkMode, content: "/usr/bin/python3.12" },
            { path: `${distInfoRel}/RECORD`, mode: 0o100644, content: sha256(fakeRec) },
          ],
          rebuiltAdded: ["bin/python3", "lib/python3.12/os.py", `${distInfoRel}/RECORD`],
          rebuiltOrigRecords: { [`${distInfoRel}/RECORD`]: fakeRec },
          rebuiltOrigPyvenvCfg: { "pyvenv.cfg": mixedCfg },
        },
      }),
    );
    const mixedRes = runSync(
      [
        "python3",
        "-c",
        PROVISION_REBUILT_SCRIPT,
        join(mixedDistDir, "export.json"),
        "3.12",
        "linux-x64",
        ".local/share/ana-python/versions",
        mixedOrigDigest,
      ],
      { env: { ...runtimeProcess.env, PATH: `${uvBinDir}:${runtimeProcess.env.PATH ?? ""}` } },
    );
    expect(mixedRes.exitCode, new TextDecoder().decode(mixedRes.stderr)).toBe(0);

    for (const badId of ["a_/task1", "a/_task1", "a_/_task1", "_a/task1", "a/task1_"]) {
      expect(() => validateTaskId(badId)).toThrow(/malformed JobBench task id/u);
    }
    expect(() => parseTasksFlag("a/task1,a/task1", [])).toThrow(/duplicate tasks/u);

    const probeFailStore = join(r17, "r20-probe-fail-rubric");
    mkdirSync(join(probeFailStore, "judged", "pi-broken"), { recursive: true });
    const badTask = JOBBENCH_TASKS[0] ?? "biostatisticians/task2";
    const badSlug = badTask.replace("/", "__");
    const badEval = join(probeFailStore, "dataset", badTask, "eval_result", `eval_pi-broken__${badSlug}`);
    mkdirSync(badEval, { recursive: true });
    writeFileSync(
      join(badEval, "claude-opus-5-5_judge.json"),
      JSON.stringify({
        total_score: 0,
        max_score: 58,
        total_count: 1,
        rubrics: [
          {
            index: 0,
            weight: 58,
            result: { score: 0, criteria_passed: 0, criteria_count: 1, error: "boom" },
          },
        ],
      }),
    );
    writeFileSync(
      join(probeFailStore, "judged", "pi-broken", `${badSlug}.json`),
      JSON.stringify({
        arm: "pi-broken",
        task: badTask,
        label: `pi-broken__${badSlug}`,
        harness: DIGEST,
        runtime: "pi-durable",
        points: 0,
        total: 58,
        delivered: true,
        cut: [],
        peeked: [],
        build: { of: RUN, usd: 1 },
      }),
    );
    const probeFailOut = runSync(["python3", "-c", PROBE_SCRIPT, probeFailStore]);
    expect(probeFailOut.exitCode, new TextDecoder().decode(probeFailOut.stderr)).toBe(0);
    expect(new TextDecoder().decode(probeFailOut.stdout)).toContain('"detailsState":"bad"');

    const badModeLines = makePairLines({})
      .split("\n")
      .map((l) => (l.includes('"label":"base-pi-r19"') ? l.replace('"mode":"pi"', '"mode":"claude"') : l))
      .join("\n");
    expect(parseProbeOutput(badModeLines, contractFilterFor("jobbench")).completed.has("pi-r19")).toBe(false);
    const bogusModeLines = makePairLines({})
      .split("\n")
      .map((l) => (l.includes('"label":"base-pi-r19"') ? l.replace('"mode":"pi"', '"mode":"bogus"') : l))
      .join("\n");
    expect(parseProbeOutput(bogusModeLines, contractFilterFor("jobbench")).completed.has("pi-r19")).toBe(
      false,
    );
    const badPortableExp = makePairLines({})
      .split("\n")
      .map((l) =>
        l.includes('"label":"pi-r19"')
          ? l.replace('"mode":"pi"', `"mode":"pi","portableDigest":"${BARE_HARNESS_DIGEST}"`)
          : l,
      )
      .join("\n");
    expect(parseProbeOutput(badPortableExp, contractFilterFor("jobbench")).completed.has("pi-r19")).toBe(
      false,
    );
    const badPeerGroup = makePairLines({})
      .split("\n")
      .map((l) =>
        l.includes('"arm":"pi-r19"') ? l.replace('"peer":"base-pi-r19"', '"peer":"base-pi-r19,third"') : l,
      )
      .join("\n");
    expect(parseProbeOutput(badPeerGroup, contractFilterFor("jobbench")).completed.has("pi-r19")).toBe(false);

    const blindProbeLines = [
      `BLIND ${JSON.stringify({ side: "xaaaa11r1" })}`,
      `EXPORT ${JSON.stringify({ label: "xaaaa11r1", harness: BARE_HARNESS_DIGEST, mode: "pi", campaign: null, buildJson: true, buildOf: "base", buildUsd: 0 })}`,
    ].join("\n");
    const parsedBlindProbe = parseProbeOutput(blindProbeLines);
    expect(parsedBlindProbe.store.has("xaaaa11r1")).toBe(false);
    expect(parsedBlindProbe.blindSides.has("xaaaa11r1")).toBe(true);
    expect(() =>
      heldAs(parsedBlindProbe.store, DIGEST, "xaaaa11r1", {
        as: "xaaaa11r1",
        blindSides: parsedBlindProbe.blindSides,
      }),
    ).toThrow(/belongs to a blinded confirmation/u);

    const patchSubExp = join(r17, "patch-sub-export.json");
    writeFileSync(
      patchSubExp,
      JSON.stringify({
        harness: mixedOrigDigest,
        mode: "pi",
        rebuilt: {
          for: "linux-x64",
          interpreters: [". (CPython 3.12.10)"],
          distributions: ["demo==1.0"],
          distributionTargets: [
            { requirement: "demo==1.0", python: "3.12", site: "lib/python3.12/dist-packages" },
          ],
        },
        transformProof: {
          rebuiltRemoved: [
            { path: "pyvenv.cfg", mode: 0o100644, content: sha256(mixedCfg) },
            { path: "bin/python3", mode: mixedPyLinkMode, content: "/usr/bin/python3.12" },
            { path: `${distInfoRel}/RECORD`, mode: 0o100644, content: sha256(fakeRec) },
          ],
          rebuiltAdded: ["bin/python3", "lib/python3.12/os.py", `${distInfoRel}/RECORD`],
          rebuiltOrigRecords: { [`${distInfoRel}/RECORD`]: fakeRec },
          rebuiltOrigPyvenvCfg: { "pyvenv.cfg": mixedCfg },
        },
      }),
    );
    const patchSubDir = join(r17, "patch-sub");
    mkdirSync(patchSubDir, { recursive: true });
    cpSync(mixedAfter, join(patchSubDir, "harness"), { recursive: true });
    cpSync(patchSubExp, join(patchSubDir, "export.json"));
    const patchSubRes = runSync([
      "python3",
      "-c",
      PROVISION_REBUILT_SCRIPT,
      join(patchSubDir, "export.json"),
      "3.12",
      "linux-x64",
      ".local/share/ana-python/versions",
      mixedOrigDigest,
    ]);
    expect(patchSubRes.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(patchSubRes.stderr)).toContain("pyvenv.cfg version");

    const badTargetExp = asRecord(capturedJsonParse(readFileSync(join(mixedDistDir, "export.json"), "utf8")));
    if (!badTargetExp) throw new Error("expected object in mixedDistDir export.json");
    const badTargetRebuilt = asRecord(badTargetExp.rebuilt);
    if (!badTargetRebuilt) throw new Error("expected rebuilt object in mixedDistDir export.json");
    badTargetRebuilt.distributionTargets = [
      { requirement: "demo==1.0", python: "3.13", site: "lib/python3.12/dist-packages" },
    ];
    const badTargetPath = join(mixedDistDir, "bad-target.json");
    writeFileSync(badTargetPath, JSON.stringify(badTargetExp));
    const badTargetRes = runSync([
      "python3",
      "-c",
      PROVISION_REBUILT_SCRIPT,
      badTargetPath,
      "3.12",
      "linux-x64",
      ".local/share/ana-python/versions",
      mixedOrigDigest,
    ]);
    expect(badTargetRes.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(badTargetRes.stderr)).toContain("contradicts site");

    const r21Store = join(r17, "r21-probe-hardening");
    const taskDot = "a..b/task1";
    const taskDotSlug = "a..b__task1";
    mkdirSync(join(r21Store, "judged", "arm-ok"), { recursive: true });
    mkdirSync(join(r21Store, "judged", "arm-inf"), { recursive: true });
    mkdirSync(join(r21Store, "judged", "arm-big"), { recursive: true });
    writeFileSync(
      join(r21Store, "judged", "arm-ok", `${taskDotSlug}.json`),
      JSON.stringify({
        arm: "arm-ok",
        task: taskDot,
        label: `arm-ok__${taskDotSlug}`,
        harness: DIGEST,
        runtime: "pi-durable",
        points: 10,
        total: 20,
        delivered: true,
        cut: [],
        peeked: [],
      }),
    );
    writeFileSync(
      join(r21Store, "judged", "arm-inf", `${taskDotSlug}.json`),
      `{"arm":"arm-inf","task":"${taskDot}","points":1e999,"total":20,"delivered":true}\n`,
    );
    writeFileSync(
      join(r21Store, "judged", "arm-big", `${taskDotSlug}.json`),
      `{"arm":"arm-big","task":"${taskDot}","points":10,"total":20,"criteriaPassed":${"9".repeat(401)},"criteriaTotal":${"9".repeat(401)},"delivered":true}\n`,
    );
    const r21Probe = runSync(["python3", "-c", PROBE_SCRIPT, r21Store]);
    expect(r21Probe.exitCode, new TextDecoder().decode(r21Probe.stderr)).toBe(0);
    const r21Out = new TextDecoder().decode(r21Probe.stdout);
    expect(r21Out).toContain('"armDir":"arm-ok"');
    expect(r21Out).not.toContain("Infinity");
    expect(parseProbeOutput(r21Out).blindStoreCorrupt).toBe(false);
    expect(() => validateTaskId(taskDot)).not.toThrow();

    const corruptBlindLines = [
      `BLIND_CORRUPT ${JSON.stringify({ comp: "bad-c1" })}`,
      `EXPORT ${JSON.stringify({ label: "pi-pub", harness: DIGEST, mode: "pi", campaign: RUN, buildJson: true, buildOf: RUN, buildUsd: 1 })}`,
    ].join("\n");
    const parsedCorruptBlind = parseProbeOutput(corruptBlindLines);
    expect(parsedCorruptBlind.blindStoreCorrupt).toBe(true);
    expect(parsedCorruptBlind.store.size).toBe(0);
    expect(() =>
      heldAs(parsedCorruptBlind.store, DIGEST, "pi-pub", {
        as: "pi-pub",
        blindStoreCorrupt: parsedCorruptBlind.blindStoreCorrupt,
      }),
    ).toThrow(/corrupt comparison registration/u);
    const caseBlind = parseProbeOutput(
      `BLIND ${JSON.stringify({ side: "xaaaa11r1" })}\nEXPORT ${JSON.stringify({ label: "XAAAA11R1", harness: DIGEST, mode: "pi", campaign: RUN, buildJson: true, buildOf: RUN, buildUsd: 1 })}`,
    );
    expect(caseBlind.store.size).toBe(0);
    expect(() =>
      heldAs(caseBlind.store, DIGEST, "XAAAA11R1", {
        as: "XAAAA11R1",
        blindSides: caseBlind.blindSides,
      }),
    ).toThrow(/belongs to a blinded confirmation/u);

    const fat17 = Buffer.alloc(8 + 17 * 20);
    fat17.writeUInt32BE(0xca_fe_ba_be, 0);
    fat17.writeUInt32BE(17, 4);
    for (let idx = 0; idx < 17; idx += 1) fat17.writeUInt32BE(0x01_00_00_07, 8 + idx * 20);
    expect(isAuthenticForeignBinaryHead(fat17, placeOf("darwin-arm64"))).toBe(true);
    expect(isAuthenticForeignBinaryHead(fat17, placeOf("darwin-x64"))).toBe(false);
    const javaClass = Buffer.alloc(64);
    javaClass.writeUInt32BE(0xca_fe_ba_be, 0);
    javaClass.writeUInt16BE(0, 4);
    javaClass.writeUInt16BE(52, 6);
    expect(isAuthenticForeignBinaryHead(javaClass, placeOf("linux-x64"))).toBe(false);
    expect(isAuthenticForeignBinaryHead(javaClass, placeOf("darwin-arm64"))).toBe(false);

    const bigBinDir = join(r17, "prov-big-bin");
    const bigOrig = join(bigBinDir, "orig");
    mkdirSync(join(bigOrig, "agent"), { recursive: true });
    mkdirSync(join(bigOrig, ".toolchain", "bin"), { recursive: true });
    writeFileSync(
      join(bigOrig, "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    const bigCfg = "version_info = 3.12.9.final.0\n";
    writeFileSync(join(bigOrig, ".toolchain", "pyvenv.cfg"), bigCfg);
    const bigElf = Buffer.alloc(262_145);
    bigElf.writeUInt32BE(0x7f_45_4c_46, 0);
    bigElf[4] = 2;
    bigElf[5] = 1;
    bigElf.writeUInt16LE(183, 18);
    writeFileSync(join(bigOrig, ".toolchain", "bin", "python3"), bigElf, { mode: 0o755 });
    const bigOrigDigest = (await openHarness(bigOrig)).digest;
    const bigAfter = join(bigBinDir, "harness");
    mkdirSync(join(bigAfter, "agent"), { recursive: true });
    mkdirSync(join(bigAfter, ".toolchain", "bin"), { recursive: true });
    mkdirSync(join(bigAfter, ".toolchain", "lib", "python3.12"), { recursive: true });
    writeFileSync(
      join(bigAfter, "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    writeFileSync(join(bigAfter, ".toolchain", "bin", "python3"), "new-py\n", { mode: 0o755 });
    writeFileSync(join(bigAfter, ".toolchain", "lib", "python3.12", "os.py"), "# stdlib\n");
    const bigSha = sha256(bigElf);
    mkdirSync(join(bigBinDir, "proof-bins"), { recursive: true });
    writeFileSync(join(bigBinDir, "proof-bins", `${bigSha}.bin`), bigElf);
    writeFileSync(
      join(bigBinDir, "export.json"),
      JSON.stringify({
        harness: bigOrigDigest,
        mode: "pi",
        rebuilt: { for: "linux-x64", interpreters: [". (CPython 3.12.9)"], distributions: [] },
        transformProof: {
          rebuiltRemoved: [
            { path: "pyvenv.cfg", mode: 0o100644, content: sha256(bigCfg) },
            { path: "bin/python3", mode: 0o100755, content: bigSha },
          ],
          rebuiltAdded: ["bin/python3", "lib", "lib/python3.12", "lib/python3.12/os.py"],
          rebuiltOrigPyvenvCfg: { "pyvenv.cfg": bigCfg },
          rebuiltOrigBinFiles: { "bin/python3": `${bigSha}.bin` },
        },
      }),
    );
    const bigBinRes = runSync(
      [
        "python3",
        "-c",
        PROVISION_REBUILT_SCRIPT,
        join(bigBinDir, "export.json"),
        "3.12",
        "linux-x64",
        ".local/share/ana-python/versions",
        bigOrigDigest,
      ],
      { env: { ...runtimeProcess.env, PATH: `${uvBinDir}:${runtimeProcess.env.PATH ?? ""}` } },
    );
    expect(bigBinRes.exitCode, new TextDecoder().decode(bigBinRes.stderr)).toBe(0);
    const bigFatDir = join(r17, "prov-fat17-bin");
    const fatOrig = join(bigFatDir, "orig");
    mkdirSync(join(fatOrig, "agent"), { recursive: true });
    mkdirSync(join(fatOrig, ".toolchain", "bin"), { recursive: true });
    writeFileSync(
      join(fatOrig, "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    writeFileSync(join(fatOrig, ".toolchain", "pyvenv.cfg"), bigCfg);
    writeFileSync(join(fatOrig, ".toolchain", "bin", "python3"), fat17, { mode: 0o755 });
    const fatOrigDigest = (await openHarness(fatOrig)).digest;
    cpSync(bigAfter, join(bigFatDir, "harness"), { recursive: true });
    writeFileSync(
      join(bigFatDir, "export.json"),
      JSON.stringify({
        harness: fatOrigDigest,
        mode: "pi",
        rebuilt: { for: "darwin-arm64", interpreters: [". (CPython 3.12.9)"], distributions: [] },
        transformProof: {
          rebuiltRemoved: [
            { path: "pyvenv.cfg", mode: 0o100644, content: sha256(bigCfg) },
            { path: "bin/python3", mode: 0o100755, content: sha256(fat17) },
          ],
          rebuiltAdded: ["bin/python3", "lib", "lib/python3.12", "lib/python3.12/os.py"],
          rebuiltOrigPyvenvCfg: { "pyvenv.cfg": bigCfg },
          rebuiltOrigVenvBin: { "bin/python3": fat17.toString("base64") },
        },
      }),
    );
    const fat17Res = runSync(
      [
        "python3",
        "-c",
        PROVISION_REBUILT_SCRIPT,
        join(bigFatDir, "export.json"),
        "3.12",
        "darwin-arm64",
        ".local/share/ana-python/versions",
        fatOrigDigest,
      ],
      { env: { ...runtimeProcess.env, PATH: `${uvBinDir}:${runtimeProcess.env.PATH ?? ""}` } },
    );
    expect(fat17Res.exitCode, new TextDecoder().decode(fat17Res.stderr)).toBe(0);
  });

  test("covers Round 22 blind corrupt fail-closed, transformProof/exportDigest parity, FAT64/symlink provision, rollout spend, cut commitment, deliveredTrajFile, and walk cleanup", async () => {
    const r22 = mkdtempSync(join(tmpdir(), "ana-bench-r22-"));
    scratch.push(r22);

    const corruptBlindStore = join(r22, "corrupt-blind");
    mkdirSync(join(corruptBlindStore, "comparisons", "bad-c"), { recursive: true });
    mkdirSync(join(corruptBlindStore, "judged", "x111111r1"), { recursive: true });
    writeFileSync(
      join(corruptBlindStore, "comparisons", "bad-c", "terms.json"),
      JSON.stringify({ id: "bad-c", confirm: true, sides: ["x111111r1"], tasks: ["p1/t1"] }),
    );
    writeFileSync(join(corruptBlindStore, "comparisons", "bad-c", "terms.sha256"), `${"0".repeat(64)}\n`);
    writeFileSync(
      join(corruptBlindStore, "judged", "x111111r1", "p1__t1.json"),
      JSON.stringify({ arm: "x111111r1", task: "p1/t1", points: 10, total: 10, delivered: true }),
    );
    const corruptProbe = runSync(["python3", "-c", PROBE_SCRIPT, corruptBlindStore]);
    expect(corruptProbe.exitCode, new TextDecoder().decode(corruptProbe.stderr)).toBe(0);
    expect(parseProbeOutput(new TextDecoder().decode(corruptProbe.stdout)).blindStoreCorrupt).toBe(true);
    expect(() => registeredBlindConfirmSides(corruptBlindStore)).toThrow(/corrupt or incomplete/u);

    const legacyBlindStore = join(r22, "legacy-blind");
    mkdirSync(join(legacyBlindStore, "comparisons", "leg-c"), { recursive: true });
    writeFileSync(
      join(legacyBlindStore, "comparisons", "leg-c", "terms.json"),
      JSON.stringify({ id: "leg-c", confirm: true, sides: ["x222222r1"], tasks: ["p1/t1"] }),
    );
    writeFileSync(
      join(legacyBlindStore, "comparisons", "leg-c", "key.json"),
      JSON.stringify({ x222222: "base" }),
    );
    const legacyProbe = runSync(["python3", "-c", PROBE_SCRIPT, legacyBlindStore]);
    expect(legacyProbe.exitCode, new TextDecoder().decode(legacyProbe.stderr)).toBe(0);
    const legacyOut = new TextDecoder().decode(legacyProbe.stdout);
    expect(parseProbeOutput(legacyOut).blindStoreCorrupt).toBe(false);
    expect(parseProbeOutput(legacyOut).blindSides.has("x222222r1")).toBe(true);
    expect(registeredBlindConfirmSides(legacyBlindStore).get("x222222r1")).toBe("leg-c");

    const tpStore = join(r22, "transform-parity");
    const tpHarness = join(tpStore, "trees", "pi-tp", "harness");
    writeBare(tpHarness);
    const tpDigest = (await openHarness(tpHarness)).digest;
    const tpRec = {
      arm: "pi-tp",
      harness: tpDigest,
      portableHarness: tpDigest,
      runtime: "pi-durable",
      buildOf: RUN,
      buildUsd: 1,
      buildValid: true,
      campaign: RUN,
      rubricHash: "a".repeat(64),
    };
    writeFileSync(join(tpStore, "trees", "pi-tp.build.json"), JSON.stringify({ of: RUN, usd: 1 }));
    writeFileSync(
      join(tpStore, "trees", "pi-tp", "export.json"),
      JSON.stringify({
        harness: tpDigest,
        mode: "pi",
        campaign: RUN,
        exportDigest: hashJsonValue(treeContent(tpHarness)),
        rebuilt: { for: "linux-x64", interpreters: [". (CPython 3.12.9)"], distributions: [] },
        transformProof: {},
      }),
    );
    expect(
      armExportProvenanceMatches(tpStore, "pi-tp", tpDigest, [tpRec], {
        isHistorical: false,
        requireTree: true,
      }),
    ).toBe(false);
    const tpProbeEmpty = runSync(["python3", "-c", PROBE_SCRIPT, tpStore]);
    expect(tpProbeEmpty.exitCode).toBe(0);
    expect(parseProbeOutput(new TextDecoder().decode(tpProbeEmpty.stdout)).badBuildJson.has("pi-tp")).toBe(
      true,
    );
    writeFileSync(
      join(tpStore, "trees", "pi-tp", "export.json"),
      JSON.stringify({
        harness: tpDigest,
        mode: "pi",
        campaign: RUN,
        exportDigest: null,
      }),
    );
    expect(
      armExportProvenanceMatches(tpStore, "pi-tp", tpDigest, [tpRec], {
        isHistorical: false,
        requireTree: true,
      }),
    ).toBe(false);
    const tpProbeNull = runSync(["python3", "-c", PROBE_SCRIPT, tpStore]);
    expect(tpProbeNull.exitCode).toBe(0);
    expect(parseProbeOutput(new TextDecoder().decode(tpProbeNull.stdout)).badBuildJson.has("pi-tp")).toBe(
      true,
    );

    const uvStubDir = join(r22, "uv-bin");
    mkdirSync(uvStubDir, { recursive: true });
    writeFileSync(join(uvStubDir, "uv"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const fat64 = Buffer.alloc(8 + 32 * 32);
    fat64.writeUInt32BE(0xca_fe_ba_bf, 0);
    fat64.writeUInt32BE(32, 4);
    for (let idx = 0; idx < 32; idx += 1) fat64.writeUInt32BE(0x01_00_00_07, 8 + idx * 32);
    expect(isAuthenticForeignBinaryHead(fat64, placeOf("darwin-arm64"))).toBe(true);
    const fat64Dir = join(r22, "prov-fat64");
    const fat64Orig = join(fat64Dir, "orig");
    mkdirSync(join(fat64Orig, "agent"), { recursive: true });
    mkdirSync(join(fat64Orig, ".toolchain", "bin"), { recursive: true });
    writeFileSync(
      join(fat64Orig, "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    const pyCfg = "version_info = 3.12.9.final.0\n";
    writeFileSync(join(fat64Orig, ".toolchain", "pyvenv.cfg"), pyCfg);
    writeFileSync(join(fat64Orig, ".toolchain", "bin", "python3"), fat64, { mode: 0o755 });
    const fat64Digest = (await openHarness(fat64Orig)).digest;
    mkdirSync(join(fat64Dir, "harness", "agent"), { recursive: true });
    mkdirSync(join(fat64Dir, "harness", ".toolchain", "bin"), { recursive: true });
    mkdirSync(join(fat64Dir, "harness", ".toolchain", "lib", "python3.12"), { recursive: true });
    writeFileSync(
      join(fat64Dir, "harness", "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    writeFileSync(join(fat64Dir, "harness", ".toolchain", "bin", "python3"), "new-py\n", { mode: 0o755 });
    writeFileSync(join(fat64Dir, "harness", ".toolchain", "lib", "python3.12", "os.py"), "# stdlib\n");
    writeFileSync(
      join(fat64Dir, "export.json"),
      JSON.stringify({
        harness: fat64Digest,
        mode: "pi",
        rebuilt: { for: "darwin-arm64", interpreters: [". (CPython 3.12.9)"], distributions: [] },
        transformProof: {
          rebuiltRemoved: [
            { path: "pyvenv.cfg", mode: 0o100644, content: sha256(pyCfg) },
            { path: "bin/python3", mode: 0o100755, content: sha256(fat64) },
          ],
          rebuiltAdded: ["bin/python3", "lib", "lib/python3.12", "lib/python3.12/os.py"],
          rebuiltOrigPyvenvCfg: { "pyvenv.cfg": pyCfg },
          rebuiltOrigVenvBin: { "bin/python3": fat64.toString("base64") },
        },
      }),
    );
    const fat64Res = runSync(
      [
        "python3",
        "-c",
        PROVISION_REBUILT_SCRIPT,
        join(fat64Dir, "export.json"),
        "3.12",
        "darwin-arm64",
        ".local/share/ana-python/versions",
        fat64Digest,
      ],
      { env: { ...runtimeProcess.env, PATH: `${uvStubDir}:${runtimeProcess.env.PATH ?? ""}` } },
    );
    expect(fat64Res.exitCode, new TextDecoder().decode(fat64Res.stderr)).toBe(0);

    const intSymDir = join(r22, "prov-int-sym");
    const intSymOrig = join(intSymDir, "orig");
    mkdirSync(join(intSymOrig, "agent"), { recursive: true });
    mkdirSync(join(intSymOrig, ".toolchain", "bin"), { recursive: true });
    mkdirSync(join(intSymOrig, ".toolchain", "data"), { recursive: true });
    writeFileSync(
      join(intSymOrig, "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    writeFileSync(join(intSymOrig, ".toolchain", "pyvenv.cfg"), pyCfg);
    writeFileSync(join(intSymOrig, ".toolchain", "bin", "python3"), fat64, { mode: 0o755 });
    writeFileSync(join(intSymOrig, ".toolchain", "data", "target.txt"), "secret\n");
    symlinkSync("target.txt", join(intSymOrig, ".toolchain", "data", "python3"));
    const intSymMode = lstatSync(join(intSymOrig, ".toolchain", "data", "python3")).mode;
    const intSymDigest = (await openHarness(intSymOrig)).digest;
    mkdirSync(join(intSymDir, "harness", "agent"), { recursive: true });
    mkdirSync(join(intSymDir, "harness", ".toolchain", "bin"), { recursive: true });
    mkdirSync(join(intSymDir, "harness", ".toolchain", "lib", "python3.12"), { recursive: true });
    mkdirSync(join(intSymDir, "harness", ".toolchain", "data"), { recursive: true });
    writeFileSync(
      join(intSymDir, "harness", "agent", "tools-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    writeFileSync(join(intSymDir, "harness", ".toolchain", "bin", "python3"), "new-py\n", { mode: 0o755 });
    writeFileSync(join(intSymDir, "harness", ".toolchain", "lib", "python3.12", "os.py"), "# stdlib\n");
    writeFileSync(join(intSymDir, "harness", ".toolchain", "data", "target.txt"), "secret\n");
    writeFileSync(
      join(intSymDir, "export.json"),
      JSON.stringify({
        harness: intSymDigest,
        mode: "pi",
        rebuilt: { for: "darwin-arm64", interpreters: [". (CPython 3.12.9)"], distributions: [] },
        transformProof: {
          rebuiltRemoved: [
            { path: "pyvenv.cfg", mode: 0o100644, content: sha256(pyCfg) },
            { path: "bin/python3", mode: 0o100755, content: sha256(fat64) },
            { path: "data/python3", mode: intSymMode, content: "target.txt" },
          ],
          rebuiltAdded: ["bin/python3", "lib", "lib/python3.12", "lib/python3.12/os.py"],
          rebuiltOrigPyvenvCfg: { "pyvenv.cfg": pyCfg },
          rebuiltOrigVenvBin: { "bin/python3": fat64.toString("base64") },
          rebuiltOrigSymlinks: { "data/python3": "target.txt" },
        },
      }),
    );
    const intSymRes = runSync(
      [
        "python3",
        "-c",
        PROVISION_REBUILT_SCRIPT,
        join(intSymDir, "export.json"),
        "3.12",
        "darwin-arm64",
        ".local/share/ana-python/versions",
        intSymDigest,
      ],
      { env: { ...runtimeProcess.env, PATH: `${uvStubDir}:${runtimeProcess.env.PATH ?? ""}` } },
    );
    expect(intSymRes.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(intSymRes.stderr)).toContain("data/python3");

    const spendStore = join(r22, "spend-cut-parity");
    const taskId = "p1/t1";
    const armLabel = "pi-sc__p1__t1";
    const outDir = join(spendStore, "dataset", "p1", "t1", "model_output", armLabel);
    const evalDir = join(spendStore, "dataset", "p1", "t1", "eval_result", `eval_${armLabel}`);
    const logDir = join(spendStore, "dataset", ".harness2-logs");
    mkdirSync(outDir, { recursive: true });
    mkdirSync(evalDir, { recursive: true });
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(outDir, "a.md"), "ok\n");
    const detFile = join(evalDir, "claude-opus-5-5_judge.json");
    writeFileSync(
      detFile,
      JSON.stringify({
        total_score: 10,
        max_score: 10,
        total_count: 1,
        rubrics: [{ index: 0, weight: 10, result: { score: 10, criteria_passed: 1, criteria_count: 1 } }],
      }),
    );
    const scRubric = "b".repeat(64);
    writeFileSync(
      join(evalDir, "judge-meta.json"),
      JSON.stringify({
        outputDigest: hashJsonValue(treeContent(outDir)),
        detailsDigest: sha256OfFile(detFile),
        rubricHash: scRubric,
        effort: "medium",
        cap: 200_000,
        peeked: [],
        cut: [{ file: "a.md", chars: 250_000 }],
      }),
    );
    const scRaw: JsonObject = {
      arm: "pi-sc",
      task: taskId,
      label: armLabel,
      harness: DIGEST,
      runtime: "pi-durable",
      points: 10,
      total: 10,
      delivered: true,
      peeked: [],
      cut: [],
      rubricHash: scRubric,
      solveUsd: 100.01,
    };
    expect(
      inspectJudgeDetails(scRaw, {
        datasetDir: join(spendStore, "dataset"),
        evalLabel: armLabel,
        cap: 200_000,
        runtime: "pi-durable",
      }).ok,
    ).toBe(false);
    mkdirSync(join(spendStore, "judged", "pi-sc"), { recursive: true });
    writeFileSync(join(spendStore, "judged", "pi-sc", "p1__t1.json"), JSON.stringify(scRaw));
    const cutProbe = runSync(["python3", "-c", PROBE_SCRIPT, spendStore]);
    expect(cutProbe.exitCode).toBe(0);
    expect(new TextDecoder().decode(cutProbe.stdout)).toContain('"detailsState":"bad"');

    const matchingCutRaw: JsonObject = { ...scRaw, cut: [{ file: "a.md", chars: 250_000 }] };
    writeFileSync(join(spendStore, "judged", "pi-sc", "p1__t1.json"), JSON.stringify(matchingCutRaw));
    const logFile = join(logDir, `hevo_p1_t1_${armLabel}_20261214_000000.log`);
    writeFileSync(
      logFile,
      [
        "[00:00:01] run x attempt 1 -> att1.jsonl",
        "[00:00:02] attempt 1: rc=0 result=success turns=1 tools=1 cost_usd=1e2",
        "[00:00:03] run x attempt 2 -> att2.jsonl",
        "[00:00:04] attempt 2: rc=0 result=success turns=1 tools=1 cost_usd=1e-2",
        "",
      ].join("\n"),
    );
    expect(
      recordedSpendMatchesSummary({
        store: spendStore,
        arm: "pi-sc",
        task: taskId,
        label: armLabel,
        raw: matchingCutRaw,
        modern: true,
      }),
    ).toBe(true);
    const okLogProbe = runSync(["python3", "-c", PROBE_SCRIPT, spendStore]);
    expect(okLogProbe.exitCode).toBe(0);
    expect(new TextDecoder().decode(okLogProbe.stdout)).toContain('"detailsState":"ok"');
    expect(
      recordedSpendMatchesSummary({
        store: spendStore,
        arm: "pi-sc",
        task: taskId,
        label: armLabel,
        raw: { ...matchingCutRaw, solveUsd: 50 },
        modern: true,
      }),
    ).toBe(false);
    writeFileSync(logFile, "[00:00:02] attempt 1: rc=0 result=success turns=1 tools=1 cost_usd=-1\n");
    expect(
      recordedSpendMatchesSummary({
        store: spendStore,
        arm: "pi-sc",
        task: taskId,
        label: armLabel,
        raw: matchingCutRaw,
        modern: true,
      }),
    ).toBe(false);
    const negLogProbe = runSync(["python3", "-c", PROBE_SCRIPT, spendStore]);
    expect(negLogProbe.exitCode).toBe(0);
    expect(new TextDecoder().decode(negLogProbe.stdout)).toContain('"detailsState":"bad"');
    writeFileSync(logFile, "[00:00:01] run x attempt 1 -> att1.jsonl\n");
    expect(
      recordedSpendMatchesSummary({
        store: spendStore,
        arm: "pi-sc",
        task: taskId,
        label: armLabel,
        raw: matchingCutRaw,
        modern: true,
      }),
    ).toBe(false);

    expect(
      baselineRecordProvenanceOk(
        {
          buildOf: "base",
          harness: "sweep:base1",
          portableHarness: null,
          runtime: "claude-code",
          rubricHash: null,
        },
        { tier: "bareSolver" },
      ),
    ).toBe(true);
    expect(
      baselineRecordProvenanceOk(
        {
          buildOf: "base",
          harness: "sweep:base1",
          portableHarness: null,
          runtime: "pi-durable",
          rubricHash: null,
        },
        { tier: "bareSolver" },
      ),
    ).toBe(false);

    const trajStore = join(r22, "traj-refused");
    const trajDir = join(trajStore, "dataset", "p1", "t1", "model_traj", armLabel);
    const trajLogs = join(trajStore, "dataset", ".harness2-logs");
    mkdirSync(trajDir, { recursive: true });
    mkdirSync(trajLogs, { recursive: true });
    writeFileSync(join(trajDir, "att1_20261214_000001.jsonl"), "{}\n");
    writeFileSync(join(trajDir, "att2_20261214_000002.jsonl"), "{}\n");
    writeFileSync(
      join(trajLogs, `hevo_p1_t1_${armLabel}_20261214_000000.log`),
      [
        "[00:00:01] run x attempt 1 -> att1_20261214_000001.jsonl",
        "[00:00:02] attempt 1: rc=0 result=success turns=1 tools=1 cost_usd=0.1",
        "[00:00:03] run x attempt 2 -> att2_20261214_000002.jsonl",
        "[00:00:04] attempt 2: rc=1 result=refused turns=0 tools=0 cost_usd=0",
        "",
      ].join("\n"),
    );
    expect(deliveredTrajFile(trajStore, taskId, armLabel)).toBe("att1_20261214_000001.jsonl");
    const extTrajDir = join(r22, "ext-traj");
    mkdirSync(extTrajDir, { recursive: true });
    writeFileSync(join(extTrajDir, "att1_20261214_000001.jsonl"), "{}\n");
    rmSync(trajDir, { recursive: true, force: true });
    symlinkSync(extTrajDir, trajDir);
    expect(deliveredTrajFile(trajStore, taskId, armLabel)).toBeUndefined();

    const exportFail: string[] = [];
    await expect(
      walk(stepsOf(planOf()), (command) => {
        exportFail.push(command.join(" "));
        return Promise.resolve(exportFail.length === 2 ? 1 : 0);
      }),
    ).rejects.toThrow(/exit 1/u);
    expect(exportFail).toHaveLength(2);
    expect(exportFail[1]).toContain("mkdir ");
    expect(exportFail[1]).toContain("rm -rf");

    const carryFail: string[] = [];
    await expect(
      walk(stepsOf(planOf()), (command) => {
        carryFail.push(command.join(" "));
        return Promise.resolve(carryFail.length === 3 ? 1 : 0);
      }),
    ).rejects.toThrow(/exit 1/u);
    expect(carryFail).toHaveLength(4);
    expect(carryFail[3]).toContain("rm -rf");

    const dangStore = join(r22, "dangling-terms");
    mkdirSync(join(dangStore, "comparisons", "d1"), { recursive: true });
    symlinkSync(join(r22, "does-not-exist.json"), join(dangStore, "comparisons", "d1", "terms.json"));
    expect(() => registeredBlindConfirmSides(dangStore)).toThrow(/corrupt or incomplete/u);
    const dangProbe = runSync(["python3", "-c", PROBE_SCRIPT, dangStore]);
    expect(dangProbe.exitCode).toBe(0);
    expect(parseProbeOutput(new TextDecoder().decode(dangProbe.stdout)).blindStoreCorrupt).toBe(true);

    const nullFieldStore = join(r22, "null-modern-terms");
    mkdirSync(join(nullFieldStore, "comparisons", "n1"), { recursive: true });
    writeFileSync(
      join(nullFieldStore, "comparisons", "n1", "terms.json"),
      JSON.stringify({ id: "n1", confirm: true, sides: ["x333333r1"], tasks: ["p1/t1"], judgeHash: null }),
    );
    expect(() => registeredBlindConfirmSides(nullFieldStore)).toThrow(/corrupt or incomplete/u);
    const nullFieldProbe = runSync(["python3", "-c", PROBE_SCRIPT, nullFieldStore]);
    expect(nullFieldProbe.exitCode).toBe(0);
    expect(parseProbeOutput(new TextDecoder().decode(nullFieldProbe.stdout)).blindStoreCorrupt).toBe(true);

    const orphanTreeStore = join(r22, "orphan-trees");
    mkdirSync(join(orphanTreeStore, "trees", "pi-orphan-dir"), { recursive: true });
    writeFileSync(join(orphanTreeStore, "trees", ".lock-pi-ok"), "");
    writeFileSync(
      join(orphanTreeStore, "trees", "pi-orphan-build.build.json"),
      JSON.stringify({ of: RUN, usd: 1 }),
    );
    const orphanProbe = runSync(["python3", "-c", PROBE_SCRIPT, orphanTreeStore]);
    expect(orphanProbe.exitCode).toBe(0);
    const orphanParsed = parseProbeOutput(new TextDecoder().decode(orphanProbe.stdout));
    expect(orphanParsed.badBuildJson.has("pi-orphan-dir")).toBe(true);
    expect(orphanParsed.badBuildJson.has("pi-orphan-build")).toBe(true);
    expect(orphanParsed.badBuildJson.has(".lock-pi-ok")).toBe(false);
    expect(withheldConfirmationFor(new Map([["x111111r1", "c1"]]), "x111111r1-c500000-j1")).toBe("c1");
    expect(
      parseProbeOutput(
        `BLIND ${JSON.stringify({ side: "x111111r1" })}\nORPHAN_TREE ${JSON.stringify({ label: "x111111r1-c500000-j1" })}`,
      ).badBuildJson.size,
    ).toBe(0);

    writeFileSync(
      logFile,
      "[00:00:01] run x attempt 1 -> att1.jsonl\n[00:00:02] attempt 1: rc=0 result=success turns=1 tools=1 cost_usd=100.01   \n",
    );
    expect(
      recordedSpendMatchesSummary({
        store: spendStore,
        arm: "pi-sc",
        task: taskId,
        label: armLabel,
        raw: matchingCutRaw,
        modern: true,
      }),
    ).toBe(true);
    const trailSpaceProbe = runSync(["python3", "-c", PROBE_SCRIPT, spendStore]);
    expect(trailSpaceProbe.exitCode).toBe(0);
    expect(new TextDecoder().decode(trailSpaceProbe.stdout)).toContain('"detailsState":"ok"');

    const nullEffMeta = join(evalDir, "judge-meta.json");
    const savedEffMeta = readFileSync(nullEffMeta, "utf8");
    const legacyNullEffRaw: JsonObject = {
      arm: "pi-sc",
      task: taskId,
      label: armLabel,
      harness: DIGEST,
      runtime: "pi-durable",
      points: 10,
      total: 10,
      delivered: true,
      peeked: [],
      cut: [{ file: "a.md", chars: 250_000 }],
    };
    writeFileSync(join(spendStore, "judged", "pi-sc", "p1__t1.json"), JSON.stringify(legacyNullEffRaw));
    writeFileSync(nullEffMeta, savedEffMeta.replace('"effort":"medium"', '"effort":null'));
    expect(
      inspectJudgeDetails(legacyNullEffRaw, {
        datasetDir: join(spendStore, "dataset"),
        evalLabel: armLabel,
        cap: 200_000,
        runtime: "pi-durable",
      }).ok,
    ).toBe(false);
    const nullEffProbe = runSync(["python3", "-c", PROBE_SCRIPT, spendStore]);
    expect(nullEffProbe.exitCode).toBe(0);
    expect(new TextDecoder().decode(nullEffProbe.stdout)).toContain('"detailsState":"bad"');
    writeFileSync(nullEffMeta, savedEffMeta);

    const legacyForExport = asRecord(capturedJsonParse(readFileSync(join(fat64Dir, "export.json"), "utf8")));
    if (!legacyForExport) throw new Error("expected object in fat64Dir export.json");
    const legacyRebuiltRaw = asRecord(legacyForExport.rebuilt);
    if (!legacyRebuiltRaw) throw new Error("expected rebuilt object in fat64Dir export.json");
    const legacyForPath = join(fat64Dir, "legacy-for-export.json");
    writeFileSync(
      legacyForPath,
      JSON.stringify({
        ...legacyForExport,
        rebuilt: { ...legacyRebuiltRaw, for: "this machine (darwin arm64)" },
      }),
    );
    const legacyForRes = runSync(
      [
        "python3",
        "-c",
        PROVISION_REBUILT_SCRIPT,
        legacyForPath,
        "3.12",
        "darwin-arm64",
        ".local/share/ana-python/versions",
        fat64Digest,
      ],
      { env: { ...runtimeProcess.env, PATH: `${uvStubDir}:${runtimeProcess.env.PATH ?? ""}` } },
    );
    expect(legacyForRes.exitCode, new TextDecoder().decode(legacyForRes.stderr)).toBe(0);

    const orphanTargetsPath = join(fat64Dir, "orphan-targets.json");
    writeFileSync(
      orphanTargetsPath,
      JSON.stringify({
        harness: fat64Digest,
        mode: "pi",
        rebuilt: {
          for: "darwin-arm64",
          interpreters: [],
          distributions: [],
          distributionTargets: [
            { requirement: "demo==1.0", python: "3.12", site: "lib/python3.12/site-packages" },
          ],
        },
      }),
    );
    const orphanTargetsRes = runSync([
      "python3",
      "-c",
      PROVISION_REBUILT_SCRIPT,
      orphanTargetsPath,
      "3.12",
      "darwin-arm64",
      ".local/share/ana-python/versions",
      fat64Digest,
    ]);
    expect(orphanTargetsRes.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(orphanTargetsRes.stderr)).toContain("distributionTargets");

    const symSpecDir = join(r22, "prov-sym-spec");
    cpSync(fat64Dir, symSpecDir, { recursive: true });
    writeFileSync(
      join(symSpecDir, "harness", "agent", "real-spec.json"),
      JSON.stringify({ presets: ["read", "bash", "edit", "write"], tools: [] }),
    );
    rmSync(join(symSpecDir, "harness", "agent", "tools-spec.json"));
    symlinkSync("real-spec.json", join(symSpecDir, "harness", "agent", "tools-spec.json"));
    const symSpecRes = runSync(
      [
        "python3",
        "-c",
        PROVISION_REBUILT_SCRIPT,
        join(symSpecDir, "export.json"),
        "3.12",
        "darwin-arm64",
        ".local/share/ana-python/versions",
        fat64Digest,
      ],
      { env: { ...runtimeProcess.env, PATH: `${uvStubDir}:${runtimeProcess.env.PATH ?? ""}` } },
    );
    expect(symSpecRes.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(symSpecRes.stderr)).toContain("symlinked");
  });
});
