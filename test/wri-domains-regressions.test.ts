import { afterAll, describe, expect, it } from "bun:test";
import { openHarness } from "../src/harness/open.ts";
import { writeBare } from "../src/harness/starter.ts";
import { callPrograms } from "../src/kernel/call-programs.ts";
import { conditionId } from "../src/kernel/condition.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { capturedJsonParse } from "../src/meta/json-runtime.ts";
import { asRecord, type JsonValue } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { keyIfDefined } from "../src/meta/optional-key.ts";
import { join } from "../src/meta/path.ts";
import { requireJsonValue } from "../src/meta/stable-json.ts";
import { BEFORE_SUBMIT } from "../src/tools/answer.ts";
import { placeHarness, sourceNamed } from "../studies/shared/bundle.ts";
import { JOBBENCH_TASKS } from "../tools/runs/bench.ts";
import {
  BARE_HARNESS_DIGEST,
  deliveredTrajFile,
  JOBBENCH_CANONICAL_MAX,
  shortInstrumentTag,
} from "../tools/runs/bench-store.ts";
import { benchesOf } from "../tools/runs/host-config.ts";
import { degradationLines } from "../tools/runs/alerts.ts";
import { callRows } from "../tools/wri/climb.ts";
import {
  DEFAULT_MIN_PROMO,
  domainReadinessOf,
  findPairedArm,
  formatDomainCheck,
  packMatches,
} from "../tools/wri/trajectory.ts";
import { refusalOf } from "../tools/wri/lane-guard.ts";
import { analyzeRegressions, formatRegressionReport } from "../tools/wri/regressions.ts";
import { conditionOf } from "./helpers/logged-round.ts";

const AT = "2026-11-24T00:00:00.000Z";
const STARTER = "a".repeat(64);
const PROMO_1 = "b".repeat(64);
const PROMO_2 = "c".repeat(64);
const SOC_TASK = "soc/task2";
const STAT_TASK = "stat/task1";
const scratch: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

function writeJson(file: string, value: JsonValue): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function syntheticLog(promotions: readonly string[]): LogEvent[] {
  const cond = conditionOf("t-1", PROMO_2);
  const condId = conditionId(cond);
  const events: LogEvent[] = [
    { at: AT, kind: "campaign.opened", data: { starter: STARTER } },
    {
      at: AT,
      kind: "condition.recorded",
      data: { id: condId, condition: requireJsonValue(cond) },
    },
    {
      at: AT,
      kind: "solve.started",
      data: { solve: "s-1", task: "t-1", condition: condId },
    },
    {
      at: AT,
      kind: "solve.call",
      data: {
        solve: "s-1",
        turn: 1,
        tool: "bash",
        args: { command: "inspect-workspace && pystat run" },
        isError: false,
        text: "ok",
      },
    },
    {
      at: AT,
      kind: "solve.finished",
      data: { solve: "s-1", outcome: "passed", harness: PROMO_2 },
    },
  ];
  let prev = STARTER;
  let comp = 1;
  const confirmedScored = { differences: Array.from({ length: 8 }, () => -1000) };
  for (const harness of promotions) {
    const session = `g-s${String(comp)}`;
    events.push(
      { at: AT, kind: "harness.promoted", data: { harness, from: prev, rests: [] } },
      {
        at: AT,
        kind: "comparison.started",
        data: { session, starter: STARTER, old: harness, fresh: STARTER },
      },
      {
        at: AT,
        kind: "comparison.reported",
        data: {
          session,
          old: harness,
          fresh: STARTER,
          starter: STARTER,
          reading: "no-step",
          scored: confirmedScored,
          level: 0.02,
        },
      },
    );
    prev = harness;
    comp += 1;
  }
  return events;
}

function writeBenchArm(spec: {
  readonly store: string;
  readonly arm: string;
  readonly harness: string;
  readonly runtime: string;
  readonly buildOf?: string | null;
  readonly tasks: readonly {
    readonly task: string;
    readonly points: number;
    readonly total: number;
    readonly cut?: readonly { readonly file: string; readonly chars: number }[];
    readonly rubrics?: readonly {
      readonly index: number;
      readonly weight: number;
      readonly passed: boolean;
      readonly cPassed: number;
      readonly cTotal: number;
    }[];
    readonly commands?: readonly string[];
  }[];
}): void {
  const { store, arm, harness, runtime, tasks, buildOf } = spec;
  const resolvedBuildOf =
    buildOf === null
      ? undefined
      : (buildOf ??
        (arm.startsWith("base-") ? "base" : arm.startsWith("starter-") ? "starter" : "jobstat-synth-r1"));
  const resolvedHarness = resolvedBuildOf === "base" && harness === "" ? BARE_HARNESS_DIGEST : harness;
  const exportCampaign =
    resolvedBuildOf === "base" || resolvedBuildOf === "starter" ? null : (resolvedBuildOf ?? null);
  writeJson(join(store, "trees", arm, "export.json"), {
    harness: resolvedHarness,
    mode: runtime.startsWith("pi-durable") ? "pi" : "claude",
    campaign: exportCampaign,
  });
  if (resolvedBuildOf !== undefined) {
    writeJson(join(store, "trees", `${arm}.build.json`), { of: resolvedBuildOf, usd: 0 });
  }
  for (const item of tasks) {
    const slug = item.task.replace("/", "__");
    writeJson(join(store, "judged", arm, `${slug}.json`), {
      arm,
      task: item.task,
      label: `${arm}__${slug}`,
      harness: resolvedBuildOf === "base" && harness === "" ? BARE_HARNESS_DIGEST : harness,
      runtime,
      points: item.points,
      total: item.total,
      solveUsd: 1.25,
      judgeUsd: 4.5,
      seconds: 120,
      delivered: true,
      cut: item.cut ?? [],
      peeked: [],
      ...keyIfDefined("build", resolvedBuildOf === undefined ? undefined : { of: resolvedBuildOf, usd: 0 }),
    });
    const [group = "", name = ""] = item.task.split("/");
    if (item.rubrics !== undefined) {
      writeJson(
        join(
          store,
          "dataset",
          group,
          name,
          "eval_result",
          `eval_${arm}__${group}__${name}`,
          "judge_judge.json",
        ),
        {
          rubrics: item.rubrics.map((rubric) => ({
            index: rubric.index,
            weight: rubric.weight,
            result: {
              passed: rubric.passed,
              criteria_passed: rubric.cPassed,
              criteria_count: rubric.cTotal,
            },
          })),
        },
      );
    }
    if (item.commands !== undefined) {
      const trajDir = join(store, "dataset", group, name, "model_traj", `${arm}__${group}__${name}`);
      mkdirSync(trajDir, { recursive: true });
      const lines = item.commands.map((command) =>
        JSON.stringify({ kind: "solve.call", data: { tool: "bash", args: { command } } }),
      );
      writeFileSync(join(trajDir, "attempt1.jsonl"), `${lines.join("\n")}\n`);
    }
  }
}

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

describe("bareSolver (--arm pi:base) harness placement", () => {
  it("writes a guide-free, toolchain-free bareSolver harness that opens cleanly", async () => {
    const dir = tempDir("bare-harness-");
    writeBare(dir);
    const opened = await openHarness(dir);
    expect(opened.guide).toBeNull();
    expect(opened.toolTree).toBeNull();
    expect(opened.presets).toEqual(["read", "bash", "edit", "write"]);

    const bundled = tempDir("bare-bundle-");
    expect(sourceNamed("base", undefined)).toBe("base");
    expect(() => sourceNamed("base", PROMO_1)).toThrow(/base is one harness/u);
    const origin = await placeHarness(bundled, "base");
    expect(origin).toEqual({ campaign: null, ending: null, confirmed: null });
    expect((await openHarness(bundled)).guide).toBeNull();
  });
});

describe("EVAL_RUNNER minPromo and domain matching", () => {
  it("validates optional minPromo on EVAL_RUNNER entries", () => {
    const base = {
      name: "statbench",
      store: "bench/store",
      sitting: "bin/sitting.sh",
      packs: ["jobstat"],
    };
    expect(benchesOf({ EVAL_RUNNER: JSON.stringify([{ ...base, minPromo: 2 }]) })[0]?.minPromo).toBe(2);
    expect(benchesOf({ EVAL_RUNNER: JSON.stringify([{ ...base, minPromo: 0 }]) })[0]?.minPromo).toBe(0);
    expect(() => benchesOf({ EVAL_RUNNER: JSON.stringify([{ ...base, minPromo: -1 }]) })).toThrow(
      /minPromo takes a non-negative integer/u,
    );
    expect(() => benchesOf({ EVAL_RUNNER: JSON.stringify([{ ...base, minPromo: 1.5 }]) })).toThrow(
      /minPromo takes a non-negative integer/u,
    );
  });

  it("matches pack prefixes without matching unrelated packs", () => {
    expect(packMatches("jobstat", "jobstat")).toBe(true);
    expect(packMatches("jobstat-anabasis-v9", "jobstat")).toBe(true);
    expect(packMatches("jobstatx", "jobstat")).toBe(false);
    expect(packMatches("esp32", "jobstat")).toBe(false);
  });
});

describe("domain extensions, minPromo gate, and paired arm discovery", () => {
  it("loads gitignored domain config and custom 2-digit lanes while rejecting invalid lane IDs", () => {
    const root = tempDir("wri-domain-");
    const extRoot = join(root, ".wri", "domains");
    const espDir = join(extRoot, "esp32");
    mkdirSync(espDir, { recursive: true });
    writeJson(join(espDir, "config.json"), { minPromo: 2 });
    writeFileSync(
      join(espDir, "lanes.md"),
      [
        "**31. ESP32 firmware timing.**",
        "Label: `exam`.",
        "Importance: 0.7.",
        "Marks: `standing`.",
        "",
        "Starts from ESP32 hardware eval logs.",
        "",
        "Check timing regressions against hardware traces.",
      ].join("\n"),
    );

    const log = join(root, "esp32-fresh-opus", "log.jsonl");
    const ready = domainReadinessOf({
      campaign: "esp32-fresh-opus",
      log,
      events: syntheticLog([PROMO_1]),
      repo: root,
      benches: [],
      extensionsRoot: extRoot,
    });
    expect(ready.domain).toBe("esp32");
    expect(ready.minPromo).toBe(2);
    expect(ready.meetsMinPromo).toBe(false);
    expect(ready.customLanes.map((lane) => lane.number)).toEqual([31]);
    expect(formatDomainCheck(ready)).toContain("31 (ESP32 firmware timing)");

    writeFileSync(
      join(espDir, "lanes.md"),
      [
        "**12. Core collision.**",
        "Label: `exam`.",
        "Importance: 0.5.",
        "Marks: none.",
        "",
        "Starts from core number.",
      ].join("\n"),
    );
    expect(() =>
      domainReadinessOf({
        campaign: "esp32-fresh-opus",
        log,
        events: syntheticLog([PROMO_1]),
        repo: root,
        benches: [],
        extensionsRoot: extRoot,
      }),
    ).toThrow(/2-digit number in 21–99/u);
  });

  it("gates ablation on minPromo and prefers bareSolver then pi-durable newest promotion", () => {
    const root = tempDir("wri-gate-");
    const store = join(root, "bench");
    const bench = {
      name: "jobbench",
      host: undefined,
      store,
      sitting: "~/bin/bench.sh",
      packs: ["jobstat"],
      minPromo: DEFAULT_MIN_PROMO,
    };
    const log = join(root, "jobstat-synth-r1", "log.jsonl");

    const zero = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: syntheticLog([]),
      repo: root,
      benches: [bench],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(zero.meetsMinPromo).toBe(false);
    expect(zero.evalsActive).toBe(false);
    expect(zero.ablationNeeded).toBe(false);

    const one = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: syntheticLog([PROMO_1]),
      repo: root,
      benches: [bench],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(one.meetsMinPromo).toBe(true);
    expect(one.ablationNeeded).toBe(true);
    expect(one.ablationCommand).toBe("bun run runs bench jobstat-synth-r1");

    const unsettled = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: [
        { at: AT, kind: "campaign.opened", data: { starter: STARTER } },
        { at: AT, kind: "harness.promoted", data: { harness: PROMO_1, from: STARTER, rests: [] } },
      ],
      repo: root,
      benches: [bench],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(unsettled.ablationNeeded).toBe(false);

    const reverted = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: [
        ...syntheticLog([PROMO_1]),
        { at: AT, kind: "harness.reverted", data: { harness: STARTER, from: PROMO_1, reason: "reverted" } },
      ],
      repo: root,
      benches: [bench],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(reverted.promotions).toBe(0);
    expect(reverted.ablationNeeded).toBe(false);

    const canonicalTasks = (points: number) =>
      JOBBENCH_TASKS.map((task) => ({ task, points, total: JOBBENCH_CANONICAL_MAX.get(task) ?? 50 }));
    const partialStore = join(root, "bench-partial");
    writeBenchArm({
      store: partialStore,
      arm: "pi-p1-only",
      harness: PROMO_1,
      runtime: "pi-durable",
      tasks: canonicalTasks(30),
    });
    writeBenchArm({
      store: partialStore,
      arm: "base-pi-p1-only",
      harness: "",
      runtime: "pi-durable",
      buildOf: "base",
      tasks: canonicalTasks(30),
    });
    writeBenchArm({
      store: partialStore,
      arm: "pi-p2-subset",
      harness: PROMO_2,
      runtime: "pi-durable",
      tasks: canonicalTasks(30).slice(0, 2),
    });
    writeBenchArm({
      store: partialStore,
      arm: "base-pi-p2-subset",
      harness: "",
      runtime: "pi-durable",
      buildOf: "base",
      tasks: canonicalTasks(30).slice(0, 2),
    });
    const { minPromo: _, ...defaultBench } = bench;
    const stillOwed = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: syntheticLog([PROMO_1, PROMO_2]),
      repo: root,
      benches: [{ ...defaultBench, store: partialStore }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(stillOwed.minPromo).toBe(2);
    expect(stillOwed.ablationNeeded).toBe(true);
    expect(stillOwed.pairedArm).toBeNull();
    expect(analyzeRegressions(stillOwed, syntheticLog([PROMO_1, PROMO_2]), root).status).toBe(
      "ablation-needed",
    );

    const foreignOverride = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: syntheticLog([PROMO_1, PROMO_2]),
      repo: root,
      armName: "pi-p1-only",
      benches: [{ ...defaultBench, store: partialStore }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(foreignOverride.ablationNeeded).toBe(true);
    expect(foreignOverride.pairedArm).toBeNull();
    expect(foreignOverride.diagnosticArm?.arm).toBe("pi-p1-only");
    expect(analyzeRegressions(foreignOverride, syntheticLog([PROMO_1, PROMO_2]), root).status).toBe(
      "ablation-needed",
    );

    const mediumEvents: LogEvent[] = [
      {
        at: AT,
        kind: "campaign.opened",
        data: { starter: STARTER, solver: { model: "claude/claude-opus-5-5", effort: "medium" } },
      },
      ...syntheticLog([PROMO_1, PROMO_2]).slice(1),
    ];
    const highStore = join(root, "bench-high-only");
    writeBenchArm({
      store: highStore,
      arm: "pi-high-p2",
      harness: PROMO_2,
      runtime: "pi-durable",
      tasks: canonicalTasks(30),
    });
    writeBenchArm({
      store: highStore,
      arm: "base-pi-high-p2",
      harness: "",
      runtime: "pi-durable",
      buildOf: "base",
      tasks: canonicalTasks(28),
    });
    const wrongEffort = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: mediumEvents,
      repo: root,
      benches: [{ ...defaultBench, store: highStore }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(wrongEffort.ablationNeeded).toBe(true);
    expect(wrongEffort.pairedArm).toBeNull();
    expect(analyzeRegressions(wrongEffort, mediumEvents, root).status).toBe("ablation-needed");

    const unsettledEvents: LogEvent[] = [
      { at: AT, kind: "campaign.opened", data: { starter: STARTER } },
      { at: AT, kind: "harness.promoted", data: { harness: PROMO_1, from: STARTER, rests: [] } },
      { at: AT, kind: "harness.promoted", data: { harness: PROMO_2, from: PROMO_1, rests: [] } },
    ];
    const unsettledTwo = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: unsettledEvents,
      repo: root,
      benches: [{ ...defaultBench, store: highStore }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(unsettledTwo.ablationNeeded).toBe(false);
    expect(unsettledTwo.pairedArm).toBeNull();
    expect(analyzeRegressions(unsettledTwo, unsettledEvents, root).status).toBe("no-bench");

    const shadowedStore = join(root, "bench-shadowed");
    writeBenchArm({
      store: shadowedStore,
      arm: "pi-dual",
      harness: PROMO_2,
      runtime: "pi-durable",
      tasks: canonicalTasks(30),
    });
    writeBenchArm({
      store: shadowedStore,
      arm: "starter-pi-dual",
      harness: STARTER,
      runtime: "pi-durable",
      buildOf: "starter",
      tasks: [...canonicalTasks(25), { task: "extra/task9", points: 10, total: 20 }],
    });
    writeBenchArm({
      store: shadowedStore,
      arm: "base-pi-dual",
      harness: "",
      runtime: "pi-durable",
      buildOf: "base",
      tasks: canonicalTasks(25),
    });
    const dualReady = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: syntheticLog([PROMO_1, PROMO_2]),
      repo: root,
      benches: [{ ...defaultBench, store: shadowedStore }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(dualReady.pairedArm).toMatchObject({
      arm: "pi-dual",
      baselineArm: "base-pi-dual",
      baselineTier: "bareSolver",
      tasks: 8,
    });
    const dualReport = analyzeRegressions(dualReady, syntheticLog([PROMO_1, PROMO_2]), root);
    expect(dualReport.status).toBe("scored");
    expect(dualReport.tasks).toHaveLength(8);
    const cleanPairStore = join(root, "bench-cohort-clean");
    const firstTask = JOBBENCH_TASKS[0] ?? "biostatisticians/task2";
    for (const [armName, harness, deltaFirst] of [
      ["pi-clean-a", PROMO_2, 30],
      ["pi-clean-b", PROMO_1, 30],
    ] as const) {
      writeBenchArm({
        store: cleanPairStore,
        arm: armName,
        harness,
        runtime: "pi-durable",
        tasks: canonicalTasks(20).map((t) =>
          t.task === firstTask ? { ...t, points: t.points + deltaFirst } : t,
        ),
      });
      writeBenchArm({
        store: cleanPairStore,
        arm: `base-${armName}`,
        harness: "",
        runtime: "pi-durable",
        buildOf: "base",
        tasks: canonicalTasks(20),
      });
    }
    writeBenchArm({
      store: cleanPairStore,
      arm: "pi-dirty-cut",
      harness: "9".repeat(64),
      runtime: "pi-durable",
      tasks: canonicalTasks(20).map((t) =>
        t.task === firstTask ? { ...t, cut: [{ file: "big.csv", chars: 205_000 }] } : t,
      ),
    });
    writeBenchArm({
      store: cleanPairStore,
      arm: "base-pi-dirty-cut",
      harness: "",
      runtime: "pi-durable",
      buildOf: "base",
      tasks: canonicalTasks(20),
    });
    const dirtyFile = join(cleanPairStore, "judged", "pi-dirty-cut", `${firstTask.replace("/", "__")}.json`);
    const dirtyRec = asRecord(capturedJsonParse(readFileSync(dirtyFile, "utf8")));
    if (dirtyRec === null) throw new Error("expected dirty record");
    writeJson(dirtyFile, { ...dirtyRec, judgeUsd: null });
    const cohortReady = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: syntheticLog([PROMO_1, PROMO_2]),
      repo: root,
      benches: [{ ...defaultBench, store: cleanPairStore }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    const cohortReport = analyzeRegressions(cohortReady, syntheticLog([PROMO_1, PROMO_2]), root);
    const nativeCohort = cohortReport.cohorts.find(
      (c) => c.runtime === "pi-durable" && c.baselineTier === "bareSolver",
    );
    expect(nativeCohort?.uncutTaskCount).toBe(5);
    expect(nativeCohort?.rows.find((r) => r.arm === "pi-clean-a")?.uncutDelta).toBe(30);
    expect(nativeCohort?.rows.find((r) => r.arm === "pi-dirty-cut")?.flags).toContain("NON-CANONICAL");
    writeFileSync(join(cleanPairStore, "judged", "base-pi-clean-b", "bad.json"), "{corrupt\n");
    const corruptCohortReady = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: syntheticLog([PROMO_1, PROMO_2]),
      repo: root,
      benches: [{ ...defaultBench, store: cleanPairStore }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    const corruptCohort = analyzeRegressions(
      corruptCohortReady,
      syntheticLog([PROMO_1, PROMO_2]),
      root,
    ).cohorts.find((c) => c.runtime === "pi-durable" && c.baselineTier === "bareSolver");
    expect(corruptCohort?.rows.find((r) => r.arm === "pi-clean-b")?.flags).toContain("NON-CANONICAL");
    const storeOnlyExt = join(root, ".wri-store-only");
    const storeOnlyBench = join(root, "bench-store-only-legacy");
    writeBenchArm({
      store: storeOnlyBench,
      arm: "cc-one",
      harness: PROMO_2,
      runtime: "claude-code",
      tasks: [canonicalTasks(30)[0] ?? { task: firstTask, points: 30, total: 58 }],
    });
    writeBenchArm({
      store: storeOnlyBench,
      arm: "base-cc-one",
      harness: "",
      runtime: "claude-code",
      buildOf: "base",
      tasks: [canonicalTasks(20)[0] ?? { task: firstTask, points: 20, total: 58 }],
    });
    writeJson(join(storeOnlyExt, "jobstat", "config.json"), { store: storeOnlyBench });
    const storeOnlyReady = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: syntheticLog([PROMO_1, PROMO_2]),
      repo: root,
      benches: [],
      extensionsRoot: storeOnlyExt,
    });
    expect(storeOnlyReady.minPromo).toBe(2);
    expect(storeOnlyReady.ablationNeeded).toBe(true);
    expect(storeOnlyReady.qualifiedPair).toBeNull();
    expect(analyzeRegressions(storeOnlyReady, syntheticLog([PROMO_1, PROMO_2]), root).status).toBe(
      "ablation-needed",
    );
    const storeOnlyOnePromo = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: syntheticLog([PROMO_1]),
      repo: root,
      benches: [],
      extensionsRoot: storeOnlyExt,
    });
    expect(storeOnlyOnePromo.minPromo).toBe(2);
    expect(analyzeRegressions(storeOnlyOnePromo, syntheticLog([PROMO_1]), root).status).toBe(
      "below-min-promo",
    );
    const foreignBuildStore = join(root, "bench-foreign-build");
    writeBenchArm({
      store: foreignBuildStore,
      arm: "pi-foreign-camp",
      harness: PROMO_2,
      runtime: "pi-durable",
      buildOf: "jobstat-other-campaign",
      tasks: canonicalTasks(30),
    });
    writeBenchArm({
      store: foreignBuildStore,
      arm: "base-pi-foreign-camp",
      harness: "",
      runtime: "pi-durable",
      buildOf: "base",
      tasks: canonicalTasks(28),
    });
    const foreignCampReady = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: syntheticLog([PROMO_1, PROMO_2]),
      repo: root,
      benches: [{ ...defaultBench, store: foreignBuildStore }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(foreignCampReady.qualifiedPair).toBeNull();
    expect(foreignCampReady.ablationNeeded).toBe(true);
    const standaloneBareStore = join(root, "bench-standalone-bare");
    writeBenchArm({
      store: standaloneBareStore,
      arm: "pi-clean-1",
      harness: PROMO_2,
      runtime: "pi-durable",
      tasks: canonicalTasks(30),
    });
    writeBenchArm({
      store: standaloneBareStore,
      arm: "base-pi-clean-1",
      harness: "",
      runtime: "pi-durable",
      buildOf: "base",
      tasks: canonicalTasks(28),
    });
    writeBenchArm({
      store: standaloneBareStore,
      arm: "base-pi-orphan",
      harness: "",
      runtime: "pi-durable",
      buildOf: "base",
      tasks: canonicalTasks(32),
    });
    const standaloneReady = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: syntheticLog([PROMO_1, PROMO_2]),
      repo: root,
      benches: [{ ...defaultBench, store: standaloneBareStore }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    const standaloneReport = analyzeRegressions(standaloneReady, syntheticLog([PROMO_1, PROMO_2]), root);
    expect(standaloneReport.status).toBe("scored");
    expect(standaloneReport.cohorts[0]?.targetVerdict).toContain("k=2");

    const missingStoreExt = join(root, ".wri-missing-store");
    writeJson(join(missingStoreExt, "jobstat", "config.json"), { store: join(root, "does-not-exist-yet") });
    const missingStoreReady = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: syntheticLog([PROMO_1, PROMO_2]),
      repo: root,
      benches: [],
      extensionsRoot: missingStoreExt,
    });
    expect(missingStoreReady.ablationNeeded).toBe(true);
    expect(analyzeRegressions(missingStoreReady, syntheticLog([PROMO_1, PROMO_2]), root).status).toBe(
      "ablation-needed",
    );

    const cutBareStore = join(root, "bench-cut-standalone");
    writeBenchArm({
      store: cutBareStore,
      arm: "pi-clean-cut",
      harness: PROMO_2,
      runtime: "pi-durable",
      tasks: canonicalTasks(30),
    });
    writeBenchArm({
      store: cutBareStore,
      arm: "base-pi-clean-cut",
      harness: "",
      runtime: "pi-durable",
      buildOf: "base",
      tasks: canonicalTasks(28),
    });
    writeBenchArm({
      store: cutBareStore,
      arm: "base-pi-truncated",
      harness: "",
      runtime: "pi-durable",
      buildOf: "base",
      tasks: canonicalTasks(5).map((entry) =>
        entry.task === "biostatisticians/task2"
          ? { ...entry, cut: [{ file: "big.csv", chars: 250_001 }] }
          : entry,
      ),
    });
    const cutBareReady = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: syntheticLog([PROMO_1, PROMO_2]),
      repo: root,
      benches: [{ ...defaultBench, store: cutBareStore }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    const cutBareReport = analyzeRegressions(cutBareReady, syntheticLog([PROMO_1, PROMO_2]), root);
    expect(cutBareReport.cohorts[0]?.baselineUncutRange).toEqual([140, 140]);
    expect(cutBareReport.cohorts[0]?.targetVerdict).not.toContain("k=2");

    writeFileSync(join(shadowedStore, "judged", "pi-dual", "corrupt.json"), "{bad\n");
    const corruptReady = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: syntheticLog([PROMO_1, PROMO_2]),
      repo: root,
      benches: [{ ...defaultBench, store: shadowedStore }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(corruptReady.ablationNeeded).toBe(true);
    expect(corruptReady.pairedArm).toBeNull();

    expect(() =>
      domainReadinessOf({
        campaign: "jobstat-synth-r1",
        log,
        events: syntheticLog([PROMO_1, PROMO_2]),
        repo: root,
        benchName: "nonexistent-bench",
        benches: [{ ...defaultBench, store: shadowedStore }],
        extensionsRoot: join(root, ".wri", "domains"),
      }),
    ).toThrow(/no benchmark named 'nonexistent-bench'/u);

    const pendingRevertEvents: LogEvent[] = [
      ...syntheticLog([PROMO_1]),
      { at: AT, kind: "harness.promoted", data: { harness: PROMO_2, from: PROMO_1, rests: [] } },
      {
        at: AT,
        kind: "comparison.started",
        data: { session: "g-fail", starter: STARTER, old: PROMO_2, fresh: STARTER },
      },
      {
        at: AT,
        kind: "comparison.reported",
        data: {
          session: "g-fail",
          old: PROMO_2,
          fresh: STARTER,
          starter: STARTER,
          reading: "no-step",
          scored: { differences: Array.from({ length: 8 }, () => 1000) },
          level: 0.02,
        },
      },
    ];
    const pendingWithEvals = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log,
      events: pendingRevertEvents,
      repo: root,
      withEvals: true,
      benches: [{ ...defaultBench, store: highStore }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(pendingWithEvals.pairedArm).toBeNull();
    expect(analyzeRegressions(pendingWithEvals, pendingRevertEvents, root).status).toBe("no-bench");

    const builtCrashStore = join(root, "bench-built-crash");
    writeBenchArm({
      store: builtCrashStore,
      arm: "pi-built-fail",
      harness: PROMO_2,
      runtime: "pi-durable",
      tasks: canonicalTasks(30).slice(1),
    });
    writeJson(
      join(
        builtCrashStore,
        "judged",
        "pi-built-fail",
        `${(JOBBENCH_TASKS[0] ?? "").replace("/", "__")}.json`,
      ),
      {
        arm: "pi-built-fail",
        task: JOBBENCH_TASKS[0] ?? "",
        harness: PROMO_2,
        runtime: "pi-durable",
        delivered: false,
        points: 0,
        total: JOBBENCH_CANONICAL_MAX.get(JOBBENCH_TASKS[0] ?? "") ?? 58,
        cut: [],
        peeked: [],
      },
    );
    writeBenchArm({
      store: builtCrashStore,
      arm: "base-pi-built-fail",
      harness: "",
      runtime: "pi-durable",
      buildOf: "base",
      tasks: canonicalTasks(25),
    });
    expect(findPairedArm(builtCrashStore, [PROMO_2], undefined, JOBBENCH_TASKS)).toBeNull();

    const taskOne = "stats/t1";
    writeBenchArm({
      store,
      arm: "cc-p2",
      harness: PROMO_2,
      runtime: "claude-code",
      tasks: [{ task: taskOne, points: 32, total: 50 }],
    });
    writeBenchArm({
      store,
      arm: "starter-cc-p2",
      harness: STARTER,
      runtime: "claude-code",
      buildOf: "starter",
      tasks: [{ task: taskOne, points: 35, total: 50 }],
    });
    writeBenchArm({
      store,
      arm: "pi-p2",
      harness: PROMO_2,
      runtime: "pi-durable",
      tasks: [{ task: taskOne, points: 34, total: 50 }],
    });
    writeBenchArm({
      store,
      arm: "base-pi-p2",
      harness: "",
      runtime: "pi-durable",
      buildOf: "base",
      tasks: [{ task: taskOne, points: 31, total: 50 }],
    });

    expect(findPairedArm(store, [PROMO_1, PROMO_2])).toMatchObject({
      arm: "pi-p2",
      baselineArm: "base-pi-p2",
      builtTier: "builtSolver",
      baselineTier: "bareSolver",
      harness: PROMO_2,
      runtime: "pi-durable",
    });

    writeBenchArm({
      store,
      arm: "pi-p2-full",
      harness: PROMO_2,
      runtime: "pi-durable",
      tasks: [
        { task: taskOne, points: 34, total: 50 },
        { task: "stats/t2", points: 42, total: 50 },
      ],
    });
    writeBenchArm({
      store,
      arm: "starter-pi-p2-full",
      harness: STARTER,
      runtime: "pi-durable",
      buildOf: "starter",
      tasks: [
        { task: taskOne, points: 31, total: 50 },
        { task: "stats/t2", points: 38, total: 50 },
      ],
    });
    writeBenchArm({
      store,
      arm: "pi-p2-cross",
      harness: PROMO_2,
      runtime: "pi-durable",
      tasks: [
        { task: taskOne, points: 34, total: 50 },
        { task: "stats/t2", points: 42, total: 50 },
        { task: "stats/t3", points: 44, total: 50 },
      ],
    });
    writeBenchArm({
      store,
      arm: "base-pi-p2-cross",
      harness: "",
      runtime: "claude-code",
      buildOf: "base",
      tasks: [
        { task: taskOne, points: 31, total: 50 },
        { task: "stats/t2", points: 38, total: 50 },
        { task: "stats/t3", points: 40, total: 50 },
      ],
    });
    expect(findPairedArm(store, [PROMO_1, PROMO_2])).toMatchObject({
      arm: "pi-p2-full",
      baselineArm: "starter-pi-p2-full",
      tasks: 2,
    });

    const crashStore = join(root, "bench-crash");
    writeBenchArm({
      store: crashStore,
      arm: "pi-crashed",
      harness: PROMO_2,
      runtime: "pi-durable",
      tasks: [{ task: taskOne, points: 40, total: 50 }],
    });
    mkdirSync(join(crashStore, "judged", "base-pi-crashed"), { recursive: true });
    writeFileSync(
      join(crashStore, "judged", "base-pi-crashed", "stats__t1.json"),
      `${JSON.stringify({
        arm: "base-pi-crashed",
        task: taskOne,
        harness: "",
        runtime: "pi-durable",
        delivered: false,
        points: 0,
        total: 50,
        build: { of: "base", usd: 0 },
      })}\n`,
    );
    expect(findPairedArm(crashStore, [PROMO_2])).toBeNull();
  });
});

describe("deterministic regression evals analyzer and lane-guard", () => {
  it("joins external rubric misses and inside-vs-outside toolchain counts", () => {
    const root = tempDir("wri-reg-");
    const campaignDir = join(root, "jobstat-synth-r1");
    const binDir = join(campaignDir, "states", PROMO_2, ".toolchain", "bin");
    const agentDir = join(campaignDir, "states", PROMO_2, "agent");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(binDir, "inspect-workspace"), "#!/bin/sh\n");
    writeFileSync(join(binDir, "pystat"), "#!/bin/sh\n");
    writeFileSync(join(binDir, "ci"), "#!/bin/sh\n");
    writeFileSync(join(binDir, "boot"), "#!/bin/sh\n");
    writeFileSync(join(binDir, "estimate"), "#!/bin/sh\n");
    writeFileSync(join(agentDir, "BUILT_AGENTS.md"), "# Guide\n");

    const store = join(root, "bench");
    writeBenchArm({
      store,
      arm: "pi-p2",
      harness: PROMO_2,
      runtime: "pi-durable",
      tasks: [
        {
          task: SOC_TASK,
          points: 38,
          total: 66,
          rubrics: [
            { index: 0, weight: 8, passed: false, cPassed: 2, cTotal: 3 },
            { index: 1, weight: 10, passed: true, cPassed: 4, cTotal: 4 },
          ],
          commands: [
            "cd /tmp/statisticians_task2 && inspect-workspace",
            "echo \"a; ci b\" && grep -E 'foo|ci ' x",
            'python3 -c "import scipy; ci = 1"',
            'timeout -k 5 60 "$HOME/harness/.toolchain/bin/boot" data.csv',
          ],
        },
        {
          task: STAT_TASK,
          points: 36,
          total: 116,
          cut: [{ file: "memo.docx", chars: 205_000 }],
          commands: ["python3 <<'EOF'\nci = 0.95\npystat = 1\nEOF", "cat <<EOF | estimate -\n1,2\nEOF"],
        },
      ],
    });
    writeBenchArm({
      store,
      arm: "base-pi-p2",
      harness: "",
      runtime: "pi-durable",
      buildOf: "base",
      tasks: [
        { task: SOC_TASK, points: 66, total: 66 },
        {
          task: STAT_TASK,
          points: 16,
          total: 116,
          cut: [{ file: "memo.docx", chars: 300_000 }],
          rubrics: [{ index: 0, weight: 20, passed: false, cPassed: 1, cTotal: 3 }],
        },
      ],
    });

    const events = syntheticLog([PROMO_1, PROMO_2]);
    const ready = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log: join(campaignDir, "log.jsonl"),
      events,
      repo: root,
      benches: [{ name: "statbench", host: undefined, store, sitting: "~/s.sh", packs: ["jobstat"] }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    const report = analyzeRegressions(ready, events, campaignDir);
    expect(report.status).toBe("scored");
    expect(report.delta).toBe(-8);
    expect([report.wins, report.losses, report.ties]).toEqual([1, 1, 0]);
    expect(report.tasks[0]?.task).toBe(SOC_TASK);
    expect(report.tasks[0]?.builtRubricMisses).toEqual([{ index: 1, weight: 8, passed: 2, total: 3 }]);
    expect(report.tasks[1]?.baselineRubricMisses).toEqual([{ index: 1, weight: 20, passed: 1, total: 3 }]);
    expect(report.tools).toEqual([
      { tool: "boot", campaignSolves: 0, externalTasks: 1, externalWins: 0, externalLosses: 1 },
      { tool: "ci", campaignSolves: 0, externalTasks: 0, externalWins: 0, externalLosses: 0 },
      { tool: "estimate", campaignSolves: 0, externalTasks: 1, externalWins: 1, externalLosses: 0 },
      { tool: "inspect-workspace", campaignSolves: 1, externalTasks: 1, externalWins: 0, externalLosses: 1 },
      { tool: "pystat", campaignSolves: 1, externalTasks: 0, externalWins: 0, externalLosses: 0 },
    ]);

    const text = formatRegressionReport(report);
    expect(text).toContain("base-pi-p2 (bareSolver");
    expect(text).toContain("R1(w8,2/3)");
    expect(text).toContain("bareSolver misses: R1(w20,1/3) | tools: estimate");
    expect(text).toContain(
      "inspect-workspace: campaign 1/1 solves | external 1/2 tasks (wins 0/1, losses 1/1)",
    );
    expect(text).toContain("estimate: campaign 0/1 solves | external 1/2 tasks (wins 1/1, losses 0/1)");
    expect(text).toContain("pystat: campaign 1/1 solves | external 0/2 tasks (wins 0/1, losses 0/1)");
    expect(text).toContain("Cross-version cohort backtrack");
    expect(text).toContain("solve $");
    expect(text).toContain("insufficient-baseline (k=1 same-runtime bareSolver");
  });

  it("stratifies cross-version cohort stats by runtime and baseline tier", () => {
    const root = tempDir("wri-cohort-");
    const store = join(root, "bench");
    const campaignDir = join(root, "jobstat-synth-r1");
    mkdirSync(campaignDir, { recursive: true });
    writeBenchArm({
      store,
      arm: "cc-old",
      harness: PROMO_1,
      runtime: "claude-code",
      tasks: [
        { task: SOC_TASK, points: 60, total: 66 },
        { task: STAT_TASK, points: 30, total: 116, cut: [{ file: "m.docx", chars: 210_000 }] },
      ],
    });
    writeBenchArm({
      store,
      arm: "starter-cc-old",
      harness: STARTER,
      runtime: "claude-code",
      buildOf: "starter",
      tasks: [
        { task: SOC_TASK, points: 50, total: 66 },
        { task: STAT_TASK, points: 20, total: 116, cut: [{ file: "m.docx", chars: 210_000 }] },
      ],
    });
    writeBenchArm({
      store,
      arm: "cc-new",
      harness: PROMO_2,
      runtime: "claude-code",
      tasks: [
        { task: SOC_TASK, points: 30, total: 66 },
        { task: STAT_TASK, points: 36, total: 116, cut: [{ file: "m.docx", chars: 210_000 }] },
      ],
    });
    writeBenchArm({
      store,
      arm: "starter-cc-new",
      harness: STARTER,
      runtime: "claude-code",
      buildOf: "starter",
      tasks: [
        { task: SOC_TASK, points: 60, total: 66 },
        { task: STAT_TASK, points: 20, total: 116, cut: [{ file: "m.docx", chars: 210_000 }] },
      ],
    });
    writeBenchArm({
      store,
      arm: "pi-new",
      harness: PROMO_2,
      runtime: "pi-durable",
      tasks: [
        { task: SOC_TASK, points: 55, total: 66 },
        { task: STAT_TASK, points: 36, total: 116 },
      ],
    });
    writeBenchArm({
      store,
      arm: "base-pi-new",
      harness: "",
      runtime: "pi-durable",
      buildOf: "base",
      tasks: [
        { task: SOC_TASK, points: 52, total: 66 },
        { task: STAT_TASK, points: 20, total: 116 },
      ],
    });

    const events = syntheticLog([PROMO_1, PROMO_2]);
    const ready = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log: join(campaignDir, "log.jsonl"),
      events,
      repo: root,
      armName: "cc-new",
      benches: [{ name: "statbench", host: undefined, store, sitting: "~/s.sh", packs: ["jobstat"] }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    const report = analyzeRegressions(ready, events, campaignDir);
    expect(report.status).toBe("scored");
    expect(report.cohorts.map((cohort) => `${cohort.runtime}:${cohort.baselineTier}`)).toEqual([
      "claude-code:baseStarter",
      "pi-durable:bareSolver",
    ]);
    const cc = report.cohorts[0];
    expect(cc?.uncutTaskCount).toBe(1);
    expect(cc?.baselineUncutRange).toEqual([50, 60]);
    expect(cc?.bestByDelta?.arm).toBe("cc-old");
    expect(cc?.targetVerdict).toContain(
      "regressed vs best (cc-old, gap -40 > 27) within baseStarter band 28.3–81.7",
    );

    const foreignOnScored = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log: join(campaignDir, "log.jsonl"),
      events,
      repo: root,
      armName: "cc-old",
      benches: [{ name: "statbench", host: undefined, store, sitting: "~/s.sh", packs: ["jobstat"] }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    const foreignReport = analyzeRegressions(foreignOnScored, events, campaignDir);
    expect(foreignReport.status).toBe("scored");
    expect(foreignReport.readiness.pairedArm?.arm).toBe("pi-new");
    expect(foreignReport.cohorts.map((cohort) => `${cohort.runtime}:${cohort.baselineTier}`)).toEqual([
      "pi-durable:bareSolver",
      "claude-code:baseStarter",
    ]);
    expect(formatRegressionReport(foreignReport)).toContain("diagnostic arm (non-qualifying): cc-old");

    const belowMin = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log: join(campaignDir, "log.jsonl"),
      events: syntheticLog([]),
      repo: root,
      benches: [{ name: "statbench", host: undefined, store, sitting: "~/s.sh", packs: ["jobstat"] }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(analyzeRegressions(belowMin, syntheticLog([]), campaignDir).status).toBe("below-min-promo");

    const inferredNoConfig = domainReadinessOf({
      campaign: "jobstat-synth-r1",
      log: join(campaignDir, "log.jsonl"),
      events,
      repo: root,
      benches: [],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(inferredNoConfig.ablationNeeded).toBe(true);
    expect(inferredNoConfig.inferredBench).toBe("jobbench");
    const inferredReport = analyzeRegressions(inferredNoConfig, events, campaignDir);
    expect(inferredReport.status).toBe("ablation-needed");
    expect(formatRegressionReport(inferredReport)).toContain("configure EVAL_RUNNER or --store");

    const unrelatedNoBench = domainReadinessOf({
      campaign: "buffer-synth-r1",
      log: join(campaignDir, "log.jsonl"),
      events,
      repo: root,
      benches: [],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(unrelatedNoBench.ablationNeeded).toBe(false);
    expect(analyzeRegressions(unrelatedNoBench, events, campaignDir).status).toBe("no-bench");
  });

  it("blocks primary bun run wri steps in lane-guard while permitting check, regressions, and 2-digit custom reports", () => {
    expect(refusalOf("Bash", { command: "bun run wri start --log x --out y" })).toBe("the primary's step");
    expect(refusalOf("Bash", { command: "bun run wri lanes --out y" })).toBe("the primary's step");
    expect(refusalOf("Bash", { command: "bun run wri check --log x" })).toBeNull();
    expect(refusalOf("Bash", { command: "bun run wri regressions --log x" })).toBeNull();
    expect(
      refusalOf("Write", { file_path: "/Users/x/anabasis/.ana/wri/2026-11-24-run/lanes/31-report.md" }),
    ).toBeNull();
  });

  it("reports Referee model degradations and unserved error turns with null responseModel", () => {
    const log: LogEvent[] = [
      {
        at: AT,
        kind: "campaign.opened",
        data: { seats: { reviewer: { model: "openai-codex/gpt-6.1-sol", effort: "medium" } } },
      },
      { at: AT, kind: "build.started", data: { session: "b-1", model: "claude/claude-opus-5-5" } },
      {
        at: AT,
        kind: "build.turn",
        data: { session: "b-1", turn: 1, stopReason: "stop", responseModel: "claude-opus-5-5" },
      },
      {
        at: AT,
        kind: "referee.turn",
        data: { reader: "draft-d-1-1", turn: 1, stopReason: "error", responseModel: null, error: "403" },
      },
      {
        at: AT,
        kind: "referee.turn",
        data: { reader: "draft-d-1-1", turn: 2, stopReason: "error", responseModel: null, error: "403" },
      },
    ];
    expect(degradationLines(log)).toEqual([
      "2 of 3 turns went unserved (referee 2)",
      "all 1 turns naming a model were served as their seat asked",
    ]);

    const degradedRef: LogEvent[] = [
      ...log,
      {
        at: AT,
        kind: "referee.turn",
        data: { reader: "draft-d-1-1", turn: 3, stopReason: "stop", responseModel: "gpt-5-mini" },
      },
      {
        at: AT,
        kind: "campaign.opened",
        data: { seats: { reviewer: { model: "claude/claude-opus-5-5", effort: "medium" } } },
      },
      {
        at: AT,
        kind: "referee.turn",
        data: { reader: "round-override", turn: 1, stopReason: "stop", responseModel: "gpt-6.1-sol" },
      },
      {
        at: AT,
        kind: "referee.finding",
        data: { reader: "round-override", model: "openai-codex/gpt-6.1-sol", ruling: "solver-fail" },
      },
    ];
    const lines = degradationLines(degradedRef);
    expect(lines[0]).toContain("1 of 3 turns naming a model were served by another");
    expect(lines[1]).toBe("2 of 5 turns went unserved (referee 2)");
    expect(lines.join("\n")).toContain("referee: 1 of 2 turns; gpt-5-mini for openai-codex/gpt-6.1-sol");
    expect(lines.join("\n")).not.toContain("round-override");
  });

  it("handles quoted paths with spaces, help-flag-only, interpreter provenance, command -v, compound commands, and long non-matching head tokens in callPrograms without backtracking", () => {
    const start = performance.now();
    expect(
      callPrograms({
        tool: "bash",
        args: { command: '"/Users/someone/Library/Application Support/tool" --version' },
      }),
    ).toEqual({
      programs: [],
      helpOnly: [],
      interpreted: [],
      unshipped: [],
      compound: false,
      unattributed: 1,
    });
    expect(
      callPrograms({
        tool: "bash",
        args: { command: `${"results_by_configuration_name".repeat(4)}[0]=x` },
      }),
    ).toEqual({
      programs: [],
      helpOnly: [],
      interpreted: [],
      unshipped: [],
      compound: false,
      unattributed: 1,
    });
    expect(
      callPrograms({
        tool: "bash",
        args: { command: 'timeout -s TERM 30 "${HOME}/.toolchain/bin/boot" data.csv' },
      }),
    ).toEqual({
      programs: ["boot"],
      helpOnly: [],
      interpreted: [],
      unshipped: [],
      compound: false,
      unattributed: 0,
    });
    expect(
      callPrograms({
        tool: "bash",
        args: { command: "extra-est --help && sh -c 'other-est -h' && command -v ignored-bin" },
      }),
    ).toEqual({
      programs: ["extra-est", "other-est"],
      helpOnly: ["extra-est", "other-est"],
      interpreted: [],
      unshipped: [],
      compound: true,
      unattributed: 0,
    });
    expect(
      callPrograms({
        tool: "bash",
        args: { command: "boot --help && boot run data.csv && boot -- --help" },
      }),
    ).toEqual({
      programs: ["boot", "boot", "boot"],
      helpOnly: [],
      interpreted: [],
      unshipped: [],
      compound: true,
      unattributed: 0,
    });
    expect(
      callPrograms({
        tool: "bash",
        args: {
          command: "python3 .toolchain/bin/foo.py -c config.json && python3 .toolchain/bin/foo.py -m fast",
        },
      }),
    ).toEqual({
      programs: ["foo.py", "foo.py"],
      helpOnly: [],
      interpreted: [".toolchain/bin/foo.py"],
      unshipped: [],
      compound: true,
      unattributed: 0,
    });
    expect(
      callPrograms({
        tool: "bash",
        args: { command: "python3 scratch.py && python3 --help && python3 -m foo && cd /missing" },
      }),
    ).toEqual({
      programs: ["scratch.py", "python3", "foo"],
      helpOnly: ["python3"],
      interpreted: ["scratch.py", "python3"],
      unshipped: ["scratch.py", "foo"],
      compound: true,
      unattributed: 0,
    });
    expect(
      callPrograms({
        tool: "bash",
        args: { command: "cd /missing && boot run" },
      }),
    ).toEqual({
      programs: ["boot"],
      helpOnly: [],
      interpreted: [],
      unshipped: [],
      compound: true,
      unattributed: 0,
    });
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("summarises shipped toolset utilisation honestly across ok, error-only, help-flag-only, unobserved, compound errors, docs, hooks, ad-hoc scripts, unmeasured solves, and practice vs held-out scopes", () => {
    const statesDir = tempDir("wri-toolset-");
    const hDir = join(statesDir, PROMO_1);
    writeBare(hDir);
    const binDir = join(hDir, ".toolchain", "bin");
    const hooksDir = join(hDir, ".toolchain", "hooks");
    const docsDir = join(hDir, ".toolchain", "docs");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(hooksDir, { recursive: true });
    mkdirSync(docsDir, { recursive: true });
    for (const name of [
      "active-tool",
      "broken-tool",
      "flaky-tool",
      "probe-tool",
      "dead-tool",
      "shipped.py",
    ]) {
      const p = join(binDir, name);
      writeFileSync(p, "#!/bin/sh\necho ok\n");
      chmodSync(p, 0o755);
    }
    const hook = join(hooksDir, "before_submit");
    writeFileSync(hook, "#!/bin/sh\nexit 0\n");
    chmodSync(hook, 0o755);
    writeFileSync(join(docsDir, "used.md"), "# Used\n");
    writeFileSync(join(docsDir, "ref.md"), "# Ref\n");
    writeFileSync(join(docsDir, "ignored.md"), "# Ignored\n");

    const cond = conditionOf("t-1", PROMO_1);
    const cid = conditionId(cond);
    const events: LogEvent[] = [
      { at: AT, kind: "condition.recorded", data: { id: cid, condition: requireJsonValue(cond) } },
      {
        at: AT,
        kind: "comparison.started",
        data: { session: "g-1", old: STARTER, fresh: PROMO_1, tasks: ["t-1", "t-2", "t-3"] },
      },
      {
        at: AT,
        kind: "solve.started",
        data: {
          solve: "s-1",
          task: "t-1",
          harness: PROMO_1,
          condition: cid,
          side: "test",
          comparison: "g-1",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-1",
          tool: "read",
          args: { path: ".toolchain/docs/used.md" },
          isError: false,
          text: "# Used",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-1",
          tool: "read",
          args: { path: ".toolchain/docs/ignored.md" },
          isError: true,
          text: "ENOENT",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-1",
          tool: "read",
          args: { path: "other/docs/ignored.md" },
          isError: false,
          text: "decoy workspace doc",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-1",
          tool: "read",
          args: { path: "$ANA_HARNESS_DOCS/ignored.md.bak" },
          isError: false,
          text: "decoy backup",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-1",
          tool: "bash",
          args: { command: "cat $ANA_HARNESS_DOCS/ref.md && ls ignored.md.bak && command -v dead-tool" },
          isError: false,
          text: "ok",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-1",
          tool: "bash",
          args: {
            command:
              "active-tool run in.csv && probe-tool --help && python3 .toolchain/bin/shipped.py -c cfg.json",
          },
          isError: false,
          text: "ok",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-1",
          tool: "bash",
          args: { command: "flaky-tool a && false" },
          isError: false,
          text: "Command exited with code 1",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-1",
          tool: "bash",
          args: { command: "cd /missing && flaky-tool b" },
          isError: false,
          text: "Command exited with code 1",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-1",
          tool: "bash",
          args: { command: "flaky-tool --help && flaky-tool run" },
          isError: false,
          text: "Command exited with code 1",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-1",
          tool: "bash",
          args: { command: "flaky-tool b" },
          isError: false,
          text: "ok",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-1",
          tool: "bash",
          args: { command: "broken-tool run" },
          isError: true,
          text: "Command exited with code 2",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-1",
          tool: "submit",
          args: {},
          isError: false,
          text: `${BEFORE_SUBMIT.nudgePrefix} (check 1 of 2):\nmissing column`,
        },
      },
      { at: AT, kind: "solve.finished", data: { solve: "s-1", ending: { outcome: "pass" } } },
      {
        at: AT,
        kind: "solve.started",
        data: {
          solve: "s-2",
          task: "t-2",
          harness: PROMO_1,
          condition: cid,
          side: "test",
          comparison: "g-1",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-2",
          tool: "write",
          args: { path: "a/util.py", content: "print(1)\n" },
          isError: false,
          text: "ok",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-2",
          tool: "bash",
          args: { command: "python3 b/util.py && python3 -m dead-tool" },
          isError: false,
          text: "1",
        },
      },
      { at: AT, kind: "solve.finished", data: { solve: "s-2", ending: { outcome: "pass" } } },
      {
        at: AT,
        kind: "solve.started",
        data: {
          solve: "s-2b",
          task: "t-2",
          harness: PROMO_1,
          condition: cid,
          side: "test",
          comparison: "g-1",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-2b",
          tool: "write",
          args: { path: "a/util.py", content: "print(2)\n" },
          isError: false,
          text: "ok",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-2b",
          tool: "bash",
          args: { command: "python3 ./a/util.py" },
          isError: false,
          text: "2",
        },
      },
      { at: AT, kind: "solve.finished", data: { solve: "s-2b", ending: { outcome: "pass" } } },
      {
        at: AT,
        kind: "solve.started",
        data: {
          solve: "s-3",
          task: "t-3",
          harness: PROMO_1,
          condition: cid,
          side: "test",
          comparison: "g-1",
        },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "s-3",
          tool: "bash",
          args: { command: "dead-tool run" },
          isError: false,
          text: "ok",
        },
      },
      {
        at: AT,
        kind: "solve.started",
        data: { solve: "p-1", task: "t-1", harness: PROMO_1, condition: cid, side: "test" },
      },
      {
        at: AT,
        kind: "solve.call",
        data: {
          solve: "p-1",
          tool: "bash",
          args: { command: "active-tool run in.csv" },
          isError: false,
          text: "ok",
        },
      },
      { at: AT, kind: "solve.finished", data: { solve: "p-1", ending: { outcome: "pass" } } },
    ];

    const out = callRows(events, statesDir).join("\n");
    expect(out).toContain("toolset: per kept harness and scope (measured solves only)");
    expect(out).toContain(
      `${PROMO_1.slice(0, 8)} (held-out, 3 measured, +1 unmeasured): programs 3/6 ok (ok: active-tool 1/3, flaky-tool 1/3 [err compound 3/3], shipped.py 1/3; error-only: broken-tool 0/3 ok [err solo 1/1]; help-flag-only: probe-tool 1/3; unobserved: dead-tool); before_submit: present (nudged 1/3); docs: 1/3 read, 1 bash-ref (unseen: ignored.md); ad-hoc: 2/3 solves (1 wrote+ran, 2 with 0 ok harness calls)`,
    );
    expect(out).toContain(
      `${PROMO_1.slice(0, 8)} (practice, 1 measured): programs 1/6 ok (ok: active-tool 1/1; unobserved: broken-tool, dead-tool, flaky-tool, probe-tool, shipped.py); before_submit: present (nudged 0/1); docs: 0/3 read, 0 bash-ref (unseen: ignored.md, ref.md, used.md); ad-hoc: 0/1 solves (0 wrote+ran, 0 with 0 ok harness calls)`,
    );
  });

  it("withholds fair-uncut verdicts on zero common uncut tasks and distinguishes rubric cohorts by full digest", () => {
    expect(shortInstrumentTag("scorer=abc\nt1=aaaa\nt2=bbbb")).not.toBe(
      shortInstrumentTag("scorer=abc\nt1=aaaa\nt2=cccc"),
    );
    const localRoot = mkdtempSync(join(tmpdir(), "ana-zero-uncut-"));
    try {
      const store = join(localRoot, "store");
      const campaignDir = join(localRoot, "camp");
      mkdirSync(campaignDir, { recursive: true });
      const tasks = JOBBENCH_TASKS.map((task) => ({
        task,
        points: 20,
        total: JOBBENCH_CANONICAL_MAX.get(task) ?? 50,
        cut: [{ file: "out.md", chars: 250_000 }],
      }));
      for (const [arm, baseArm] of [
        ["pi-c1", "base-pi-c1"],
        ["pi-c2", "base-pi-c2"],
      ] as const) {
        writeBenchArm({ store, arm, harness: PROMO_2, runtime: "pi-durable", buildOf: "jobstat-z", tasks });
        writeBenchArm({
          store,
          arm: baseArm,
          harness: BARE_HARNESS_DIGEST,
          runtime: "pi-durable",
          buildOf: "base",
          tasks,
        });
      }
      const events = syntheticLog([PROMO_1, PROMO_2]);
      const ready = domainReadinessOf({
        campaign: "jobstat-z",
        log: join(campaignDir, "log.jsonl"),
        events,
        repo: localRoot,
        benches: [{ name: "jobbench", host: undefined, store, sitting: "~/s.sh", packs: ["jobstat"] }],
        extensionsRoot: join(localRoot, ".wri", "domains"),
      });
      const rep = analyzeRegressions(ready, events, campaignDir);
      expect(rep.cohorts[0]?.uncutTaskCount).toBe(0);
      expect(rep.cohorts[0]?.baselineUncutRange).toBeNull();
      expect(rep.cohorts[0]?.targetVerdict).toContain("0 common fair-uncut tasks");
      const trajStore = join(localRoot, "traj-resumed");
      const tDir = join(trajStore, "dataset", "p1", "task1", "model_traj", "a__p1__task1");
      mkdirSync(tDir, { recursive: true });
      writeFileSync(join(tDir, "p1_task1_a__p1__task1_attempt2_20261201_000001.jsonl"), "{}\n");
      writeFileSync(join(tDir, "p1_task1_a__p1__task1_attempt1_20261202_000001.jsonl"), "{}\n");
      expect(deliveredTrajFile(trajStore, "p1/task1", "a__p1__task1")).toBe(
        "p1_task1_a__p1__task1_attempt1_20261202_000001.jsonl",
      );
    } finally {
      rmSync(localRoot, { recursive: true, force: true });
    }
  });
});
