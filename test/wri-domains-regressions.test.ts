import { afterAll, describe, expect, it } from "bun:test";
import { BARE_HARNESS_DIGEST } from "../src/harness/files.ts";
import { openHarness } from "../src/harness/programs.ts";
import { writeBare } from "../src/harness/starter.ts";
import { callPrograms, summarizeSolvePrograms } from "../src/kernel/call-programs.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { type JsonObject, type JsonValue, keyIfDefined } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
import { BEFORE_SUBMIT } from "../src/tools/answer.ts";
import { placeHarness, sourceNamed } from "../studies/shared/bundle.ts";
import { JOBBENCH_CANONICAL_MAX } from "../tools/runs/bench-store.ts";
import { benchesOf } from "../tools/runs/host-config.ts";
import { degradationLines } from "../tools/runs/alerts.ts";
import { overview } from "../tools/wri/read.ts";
import { wriCampaign } from "./helpers/wri-campaign.ts";
import { callRows } from "../tools/wri/climb.ts";
import {
  DEFAULT_MIN_PROMO,
  domainReadinessOf,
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

function syntheticLog(promotions: readonly string[], opening: JsonObject = {}): LogEvent[] {
  const cond = conditionOf("t-1", PROMO_2);
  const condId = hashJsonValue(cond);
  const events: LogEvent[] = [
    { at: AT, kind: "campaign.opened", data: { starter: STARTER, ...opening } },
    { at: AT, kind: "condition.recorded", data: { id: condId, condition: requireJsonValue(cond) } },
    { at: AT, kind: "solve.started", data: { solve: "s-1", task: "t-1", condition: condId } },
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
    { at: AT, kind: "solve.finished", data: { solve: "s-1", outcome: "passed", harness: PROMO_2 } },
  ];
  let prev = STARTER;
  for (const [idx, harness] of promotions.entries()) {
    events.push(
      { at: AT, kind: "harness.promoted", data: { harness, from: prev, rests: [] } },
      {
        at: AT,
        kind: "comparison.started",
        data: {
          session: `c-sr-${String(idx + 1)}`,
          old: harness,
          fresh: STARTER,
          starter: STARTER,
          tasks: ["t-1"],
        },
      },
      {
        at: AT,
        kind: "comparison.reported",
        data: {
          session: `c-sr-${String(idx + 1)}`,
          old: harness,
          fresh: STARTER,
          starter: STARTER,
          reading: "no-step",
          scored: { differences: Array.from({ length: 8 }, () => -1000) },
          level: 0.02,
        },
      },
    );
    prev = harness;
  }
  return events;
}

function writeBenchArm(spec: {
  readonly store: string;
  readonly arm: string;
  readonly harness: string;
  readonly runtime: string;
  readonly condition?: JsonObject;
  readonly buildOf?: string;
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
  for (const item of tasks) {
    const slug = item.task.replace("/", "__");
    writeJson(join(store, "judged", arm, `${slug}.json`), {
      arm,
      label: `${arm}__${slug}`,
      task: item.task,
      harness,
      runtime,
      points: item.points,
      total: item.total,
      solveUsd: 1.25,
      judgeUsd: 4.5,
      seconds: 120,
      delivered: true,
      cut: item.cut ?? [],
      peeked: [],
      ...spec.condition,
      ...keyIfDefined("build", buildOf === undefined ? undefined : { of: buildOf, usd: 0 }),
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
            result: { passed: rubric.passed, criteria_passed: rubric.cPassed, criteria_count: rubric.cTotal },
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

const taskOf = (n: number) => ({ task: `stats/t${String(n)}`, points: 30, total: 50 });

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function scoredReport(...given: Parameters<typeof analyzeRegressions>) {
  const report = analyzeRegressions(...given);
  if (report.status !== "scored") throw new Error(`the report is ${report.status}`);
  return report;
}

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
    const base = { name: "statbench", store: "bench/store", sitting: "bin/sitting.sh", packs: ["jobstat"] };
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
    const log = join(root, "jobstat-anabasis-v9-fresh-opus", "log.jsonl");

    const options = {
      campaign: "jobstat-anabasis-v9-fresh-opus",
      log,
      repo: root,
      benches: [bench],
      extensionsRoot: join(root, ".wri", "domains"),
    };
    expect(() => domainReadinessOf({ ...options, events: syntheticLog([]), benchName: "nobench" })).toThrow(
      /no benchmark named 'nobench'/u,
    );
    const elsewhere = { ...options, events: syntheticLog([]), benchName: "nobench", storeOverride: store };
    expect(domainReadinessOf(elsewhere).bench).toBeNull();
    const zero = domainReadinessOf({ ...options, events: syntheticLog([]) });
    expect(zero.meetsMinPromo).toBe(false);
    expect(zero.evalsActive).toBe(false);
    expect(zero.ablationNeeded).toBe(false);

    const one = domainReadinessOf({ ...options, events: syntheticLog([PROMO_1]) });
    expect(one.meetsMinPromo).toBe(true);
    expect(one.ablationNeeded).toBe(true);
    expect(one.ablationCommand).toBe("bun run runs bench jobstat-anabasis-v9-fresh-opus");
    expect(one.store).not.toBeNull();
    expect(analyzeRegressions(one, syntheticLog([PROMO_1]), join(log, "..")).status).toBe("ablation-needed");

    const taskOne = "stats/t1";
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

    const readiness = (model: string, externalWebSearch: boolean, armName?: string) =>
      domainReadinessOf({
        ...options,
        benches: [{ ...bench, name: "custombench" }],
        armName,
        events: syntheticLog([PROMO_1, PROMO_2], { solver: { model, effort: "high" }, externalWebSearch }),
      });
    expect(readiness("claude/claude-opus-5-5", true).pairedArm?.arm).toBe("pi-p2");
    const solver = "openrouter/qwen/qwen3-coder";
    for (const [label, condition, harness] of [
      ["pi-web", { externalWebSearch: true }, PROMO_2],
      ["pi-light", { judgeEffort: "low" }, PROMO_2],
      ["pi-other", { judgeModel: "other" }, PROMO_2],
      ["pi-unpromoted", {}, "d".repeat(64)],
    ] as const) {
      for (const arm of [label, `base-${label}`]) {
        writeBenchArm({
          store,
          arm,
          runtime: "pi-durable",
          harness: arm === label ? harness : "",
          buildOf: arm === label ? "jobstat-run" : "base",
          condition: { solver, effort: "high", ...condition },
          tasks: [{ task: taskOne, points: 31, total: 50 }],
        });
      }
    }
    for (const arm of ["pi-light", "pi-other"]) {
      expect(readiness(solver, false, arm).pairedArm?.arm).toBe(arm);
    }
    expect(readiness(solver, false, "pi-unpromoted").pairedArm).toBeNull();
    expect(readiness(solver, false)).toMatchObject({ pairedArm: null, ablationNeeded: true });
    expect(readiness(solver, true)).toMatchObject({
      ablationNeeded: false,
      pairedArm: { arm: "pi-web", runtime: "pi-durable (openrouter/qwen/qwen3-coder@high)+web" },
    });

    const built = [
      { task: taskOne, points: 34, total: 50 },
      { task: "stats/t2", points: 42, total: 50 },
      { task: "stats/t3", points: 44, total: 50 },
    ];
    const baseline = [
      { task: taskOne, points: 31, total: 50 },
      { task: "stats/t2", points: 38, total: 50 },
      { task: "stats/t3", points: 40, total: 50 },
    ];
    for (const [arm, runtime, tasks, shared] of [
      ["pi-p2-full", "pi-durable", baseline.slice(0, 1), 2],
      ["pi-p2-cross", "claude-code", baseline, 1],
    ] as const) {
      const check = () =>
        domainReadinessOf({ ...options, events: syntheticLog([PROMO_1, PROMO_2]), armName: arm });
      writeBenchArm({
        store,
        arm,
        harness: PROMO_2,
        runtime: "pi-durable",
        tasks: built.slice(0, Math.max(tasks.length, shared)),
      });
      writeBenchArm({ store, arm: `base-${arm}`, harness: "", runtime, buildOf: "base", tasks });
      if (runtime === "claude-code") expect(check().diagnosticArm).toBeNull();
      writeBenchArm({
        store,
        arm: `starter-${arm}`,
        harness: STARTER,
        runtime: "pi-durable",
        buildOf: "starter",
        tasks: baseline.slice(0, shared),
      });
      const report = check();
      expect(report).toMatchObject({ pairedArm: null, ablationNeeded: true });
      expect(formatDomainCheck(report)).toContain(
        `diagnostic external arm (non-qualifying): ${arm} (builtSolver) vs starter-${arm} (baseStarter, pi-durable, harness cccccccc, ${String(shared)} tasks)`,
      );
    }

    for (const arm of ["pi-crashed", "base-pi-crashed"]) {
      writeBenchArm({
        store,
        arm,
        harness: arm === "pi-crashed" ? PROMO_2 : "",
        runtime: "pi-durable",
        buildOf: arm === "pi-crashed" ? "jobstat-run" : "base",
        condition: { delivered: arm === "pi-crashed" },
        tasks: built,
      });
    }
    for (const [runtime, bare, tasks, paired] of [
      ["pi-durable", BARE_HARNESS_DIGEST, 7, undefined],
      ["claude-code", "", 8, undefined],
      ["pi-durable", BARE_HARNESS_DIGEST, 8, "pi-jobbench"],
    ] as const) {
      for (const arm of ["pi-jobbench", "base-pi-jobbench"]) {
        writeBenchArm({
          store,
          arm,
          harness: arm === "pi-jobbench" ? PROMO_2 : bare,
          runtime,
          buildOf: arm === "pi-jobbench" ? options.campaign : "base",
          tasks: [...JOBBENCH_CANONICAL_MAX]
            .slice(0, tasks)
            .map(([task, total]) => ({ task, points: 1, total })),
        });
      }
      expect(
        domainReadinessOf({ ...options, events: syntheticLog([PROMO_1, PROMO_2]), armName: "pi-jobbench" })
          .pairedArm?.arm,
      ).toBe(paired);
    }
    rmSync(join(store, "judged", "pi-jobbench"), { recursive: true });
    const model = "claude/claude-opus-5-5";
    expect(readiness(model, false, "pi-crashed")).toMatchObject({
      diagnosticArm: null,
      pairedArm: { arm: "pi-p2-full", baselineArm: "starter-pi-p2-full", tasks: 2 },
    });
    expect(readiness(model, false, "pi-p2").pairedArm?.arm).toBe("pi-p2");
    writeJson(join(store, "comparisons", "partial", "terms.json"), { confirm: true });
    expect(readiness(model, false)).toMatchObject({ pairedArm: null, ablationNeeded: true });
  });

  it("ranks complete arms term by term, and takes an unpromoted one only once a person waives the promotions", () => {
    const root = tempDir("wri-rank-");
    const store = join(root, "bench");
    const check = (promotions: readonly string[], waiver: { minPromo?: number; withEvals?: boolean } = {}) =>
      formatDomainCheck(
        domainReadinessOf({
          campaign: "stats-fresh-opus",
          log: join(root, "stats-fresh-opus", "log.jsonl"),
          repo: root,
          benches: [{ name: "custombench", host: undefined, store, sitting: "~/s.sh", packs: ["stats"] }],
          extensionsRoot: join(root, ".wri", "domains"),
          events: syntheticLog(promotions),
          ...waiver,
        }),
      );
    for (const [arm, harness, runtime, tier, tasks] of [
      ["a-wide-bare", PROMO_1, "claude-code", "base", 3],
      ["d-native", PROMO_1, "pi-durable", "starter", 1],
      ["e-bare", PROMO_1, "pi-durable", "base", 1],
      ["c-named", PROMO_1, "pi-durable", "base", 1],
      ["f-wider", PROMO_1, "pi-durable", "starter", 2],
      ["g-newest", PROMO_2, "claude-code", "starter", 1],
    ] as const) {
      const shared = { store, runtime, tasks: [1, 2, 3].slice(0, tasks).map(taskOf) };
      writeBenchArm({ ...shared, arm, harness });
      writeBenchArm({
        ...shared,
        arm: `${tier}-${arm}`,
        harness: tier === "starter" ? STARTER : "",
        buildOf: tier,
      });
      expect(check([PROMO_1, PROMO_2])).toContain(
        `paired external arm: ${arm} (builtSolver) vs ${tier}-${arm} `,
      );
    }
    expect(check([])).toContain("paired external arm: none found");
    for (const waiver of [{ minPromo: 0 }, { withEvals: true }]) {
      expect(check([], waiver)).toContain("paired external arm: f-wider ");
    }
  });
});

describe("deterministic regression evals analyzer and lane-guard", () => {
  it("joins external rubric misses and inside-vs-outside toolchain counts", () => {
    const root = tempDir("wri-reg-");
    const campaignDir = join(root, "jobstat-anabasis-v9-fresh-opus");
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
            "./ci run",
            'timeout -k 5 60 "$HOME/harness/.toolchain/bin/boot" data.csv',
          ],
        },
        {
          task: STAT_TASK,
          points: 36,
          total: 116,
          cut: [{ file: "memo.docx", chars: 205_000 }],
          commands: [
            "boot --help",
            "python3 <<'EOF'\nci = 0.95\npystat = 1\nEOF",
            "cat <<EOF | estimate -\n1,2\nEOF",
          ],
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

    const starterCond = conditionOf("t-1", STARTER);
    const id = hashJsonValue(starterCond);
    const events: LogEvent[] = [
      ...syntheticLog([PROMO_1, PROMO_2]),
      { at: AT, kind: "condition.recorded", data: { id, condition: requireJsonValue(starterCond) } },
      { at: AT, kind: "solve.started", data: { solve: "s-0", task: "t-1", condition: id } },
      {
        at: AT,
        kind: "solve.call",
        data: { solve: "s-0", turn: 1, tool: "bash", args: { command: "pystat run" } },
      },
      { at: AT, kind: "solve.finished", data: { solve: "s-0", outcome: "passed", harness: STARTER } },
    ];
    const ready = domainReadinessOf({
      campaign: "jobstat-anabasis-v9-fresh-opus",
      log: join(campaignDir, "log.jsonl"),
      events,
      repo: root,
      benches: [{ name: "custombench", host: undefined, store, sitting: "~/s.sh", packs: ["jobstat"] }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    const report = scoredReport(ready, events, campaignDir);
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
    const campaignDir = join(root, "jobstat-anabasis-v9-fresh-opus");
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
      campaign: "jobstat-anabasis-v9-fresh-opus",
      log: join(campaignDir, "log.jsonl"),
      events,
      repo: root,
      armName: "cc-new",
      benches: [{ name: "custombench", host: undefined, store, sitting: "~/s.sh", packs: ["jobstat"] }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    const report = scoredReport(ready, events, campaignDir);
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
    for (const [points, verdict, tally] of [
      [90, "above baseStarter band", [2, 0, 0]],
      [60, "within baseStarter band", [1, 0, 1]],
      [20, "below baseStarter band", [1, 1, 0]],
    ] as const) {
      writeBenchArm({
        store,
        arm: "cc-new",
        harness: PROMO_2,
        runtime: "claude-code",
        tasks: [{ task: SOC_TASK, points, total: 116 }],
      });
      const [cohort] = scoredReport(ready, events, campaignDir).cohorts;
      expect(cohort?.targetVerdict).toStartWith(verdict);
      const row = cohort?.rows.find(({ arm }) => arm === "cc-new");
      expect([row?.wins, row?.losses, row?.ties]).toEqual([...tally]);
    }

    const fallbackStore = tempDir("bench-cohort-fallback-");
    writeBenchArm({
      store: fallbackStore,
      arm: "pi-fb",
      harness: PROMO_2,
      runtime: "pi-durable",
      tasks: [{ task: SOC_TASK, points: 58, total: 66 }],
    });
    writeBenchArm({
      store: fallbackStore,
      arm: "base-pi-fb",
      harness: "",
      runtime: "pi-durable",
      buildOf: "base",
      tasks: [{ task: SOC_TASK, points: 60, total: 66 }],
    });
    writeFileSync(
      join(fallbackStore, "judged", "base-pi-fb", `${SOC_TASK.replace("/", "__")}.json`),
      JSON.stringify({
        arm: "base-pi-fb",
        harness: "",
        task: SOC_TASK,
        label: `base-pi-fb__${SOC_TASK.replace("/", "__")}`,
        delivered: true,
        points: 60,
        total: 66,
        solveUsd: 1,
        judgeUsd: 0.5,
        cut: [],
        peeked: ["hidden.json"],
        runtime: "pi-durable",
        build: { of: "base", usd: 0 },
      }),
    );
    writeBenchArm({
      store: fallbackStore,
      arm: "starter-pi-fb",
      harness: STARTER,
      runtime: "pi-durable",
      buildOf: "starter",
      tasks: [{ task: SOC_TASK, points: 55, total: 66 }],
    });
    const fbReady = domainReadinessOf({
      campaign: "jobstat-anabasis-v9-fresh-opus",
      log: join(campaignDir, "log.jsonl"),
      events,
      repo: root,
      benches: [
        { name: "custombench", host: undefined, store: fallbackStore, sitting: "~/s.sh", packs: ["jobstat"] },
      ],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(fbReady.pairedArm?.baselineArm).toBe("starter-pi-fb");
    const fbReport = scoredReport(fbReady, events, campaignDir);
    expect(fbReport.delta).toBe(3);
    expect(fbReport.cohorts.map((cohort) => `${cohort.runtime}:${cohort.baselineTier}`)).toEqual([
      "pi-durable:baseStarter",
    ]);
    expect(fbReport.cohorts[0]?.bestByDelta).toMatchObject({ arm: "pi-fb", delta: 3 });
    expect(fbReport.cohorts[0]?.targetVerdict).not.toBeNull();
    expect(formatRegressionReport(fbReport)).toContain("* pi-fb");

    const belowMin = domainReadinessOf({
      campaign: "jobstat-anabasis-v9-fresh-opus",
      log: join(campaignDir, "log.jsonl"),
      events: syntheticLog([]),
      repo: root,
      benches: [{ name: "jobbench", host: undefined, store, sitting: "~/s.sh", packs: ["jobstat"] }],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(analyzeRegressions(belowMin, syntheticLog([]), campaignDir).status).toBe("below-min-promo");

    const inferredJobbench = domainReadinessOf({
      campaign: "jobstat-anabasis-v9-fresh-opus",
      log: join(campaignDir, "log.jsonl"),
      events,
      repo: root,
      benches: [],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(analyzeRegressions(inferredJobbench, events, campaignDir).status).toBe("ablation-needed");
    expect(inferredJobbench.inferredBench).toBe("jobbench");
    expect(formatDomainCheck(inferredJobbench)).toContain("jobbench");

    const noBench = domainReadinessOf({
      campaign: "buffer-anabasis-v9-fresh-opus",
      log: join(campaignDir, "log.jsonl"),
      events,
      repo: root,
      benches: [],
      extensionsRoot: join(root, ".wri", "domains"),
    });
    expect(analyzeRegressions(noBench, events, campaignDir).status).toBe("no-bench");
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

  it("separates changes of author and scored Solver, including interleaved Opus and Sonnet turns", () => {
    const session = "x-1";
    const opus = "claude-opus-5-5";
    const sonnet = "claude-sonnet-5-5";
    const turn = (n: number, responseModel: string | null): LogEvent => ({
      at: AT,
      kind: "exam.turn",
      data: { session, turn: n, responseModel },
    });
    const log: LogEvent[] = wriCampaign(() => "private").map(({ kind, data, at }) => {
      if (kind === "exam.started") return { at, kind, data: { ...data, model: `claude/${opus}` } };
      if (kind === "exam.turn") return turn(228, "claude-opus-4-8");
      if (kind === "solve.started") return { at, kind, data: { ...data, model: `claude/${sonnet}` } };
      if (kind === "solve.turn")
        return { at, kind, data: { ...data, responseModel: data.solve === "s8" ? "claude-opus-5" : sonnet } };
      return { kind, data, at };
    });
    const end = log.findIndex((e) => e.kind === "exam.finished");
    log.splice(
      end,
      0,
      { at: AT, kind: "draft.turn", data: { session: "d-1", turn: 1, responseModel: sonnet } },
      turn(229, "claude-opus-4-8"),
      turn(230, `${opus}-20261218`),
      turn(231, "claude-opus-4-8"),
      turn(232, null),
      turn(233, sonnet),
      turn(235, sonnet),
    );
    const extra = log
      .filter(({ data }) => data.solve === "s9")
      .map(({ kind, data, at }) => ({ at, kind, data: { ...data, solve: "extra", responseModel: opus } }));
    log.splice(
      log.findIndex((e) => e.kind === "comparison.reported"),
      0,
      ...extra,
    );
    const { rows, triggers } = overview(log);
    expect(rows.flatMap((r) => r.lines)).toContain(
      "10 of 10 scored solves with complete model records, 1 with a recorded change",
    );
    const changes = triggers.filter((t) => t.name === "SERVED ANOTHER MODEL").map((t) => t.detail);
    expect(changes).toContain(
      "exam x-1: claude/claude-opus-5-5 → claude-opus-4-8, 3 turns, longest stretch 2 from turn 228, 5 admitted tasks proposed during these turns",
    );
    expect(changes).toContain(
      "exam x-1: claude/claude-opus-5-5 → claude-sonnet-5-5, 2 turns, longest stretch 1 from turn 233, 0 admitted tasks proposed during these turns",
    );
    expect(changes.join("\n")).toContain("claude/claude-sonnet-5-5 → claude-opus-5");
    expect(changes.join("\n")).toContain("1 of 4 scored solves (1 reference, 0 candidate)");
    expect(changes.join("\n")).toContain("1 solve outside scored comparisons");
    expect(changes.join("\n")).not.toContain("private");
    expect(degradationLines(log).join("\n")).not.toContain("20261218");
  });

  it("uses the requested model at each start and the reviewer named by both swapped votes", () => {
    const session = "x-1";
    const model = "claude/claude-opus-5";
    const responseModel = "claude-sonnet-5-5";
    const readers = ["r:ab", "r:ba"];
    const log: LogEvent[] = [
      { at: AT, kind: "campaign.opened", data: { seats: { reviewer: { model } } } },
      { at: AT, kind: "exam.started", data: { session, model } },
      { at: AT, kind: "exam.turn", data: { session, turn: 1, responseModel } },
      { at: AT, kind: "exam.turn", data: { session, turn: 2, responseModel, stopReason: "error" } },
      { at: AT, kind: "exam.turn", data: { session, turn: 3, responseModel } },
      { at: AT, kind: "task.proposed", data: { session, version: "v" } },
      { at: AT, kind: "task.gate", data: { version: "v", gate: 1, outcome: "failed" } },
      { at: AT, kind: "exam.started", data: { session, model: responseModel } },
      { at: AT, kind: "exam.turn", data: { session, turn: 4, responseModel } },
      ...readers.map((reader): LogEvent => ({
        at: AT,
        kind: "referee.turn",
        data: { reader, responseModel },
      })),
      { at: AT, kind: "referee.pair", data: { reader: "r", readers, model: responseModel } },
    ];
    const lines = degradationLines(log);
    expect(lines[0]).toContain("2 of 5 turns");
    expect(lines.join("\n")).toContain("2 turns, longest stretch 1 from turn 1, 0 admitted tasks");
    expect(lines.join("\n")).not.toContain("referee");
    const old = overview(wriCampaign(() => "x"));
    expect(old.rows.flatMap((r) => r.lines)).toContain(
      "0 of 10 scored solves with complete model records, 0 with a recorded change",
    );
  });

  it("attributes shell calls to the same domain tool as direct calls", () => {
    const cli = (command: string) => callPrograms({ tool: "bash", args: { command } });
    expect(cli("ana-tool inspect --path data.csv")).toEqual(callPrograms({ tool: "inspect", args: {} }));
    expect(cli("ana-tool inspect --help").helpOnly).toEqual(["inspect"]);
    expect(cli("ana-tool --help").programs).toEqual([]);
  });

  it("names the programs of a shell command, and which only showed help, were interpreted or did not ship", () => {
    const start = performance.now();
    const none = { helpOnly: [], interpreted: [], unshipped: [], compound: false, unattributed: 0 };
    const compound = true;
    for (const [command, programs, more = {}] of [
      ['"/Users/someone/Library/Application Support/tool" --version', [], { unattributed: 1 }],
      [`${"results_by_configuration_name".repeat(4)}[0]=x`, [], { unattributed: 1 }],
      ["'' boot", [], { unattributed: 1 }],
      ['"" boot', [], { unattributed: 1 }],
      ['"boot" x', [], { unattributed: 1 }],
      ["7 x", [], { unattributed: 1 }],
      ["7z x", ["7z"]],
      ["boot;", ["boot"]],
      ["boot 'a b", ["boot"]],
      ["boot 'a;b' '' && check", ["boot", "check"], { compound }],
      ["b\\oot \\; x", ["boot"]],
      ["boot $HOME/x", ["boot"]],
      ["boot $(check x)", ["boot", "check"], { compound }],
      ["$(check x)", ["check"]],
      ["boot &>log", ["boot"]],
      ["boot >&2 x", ["boot"]],
      ["boot 2>&1 | check", ["boot", "check"], { compound }],
      ["> log boot --help", ["boot"], { helpOnly: ["boot"] }],
      ["2>log boot", ["boot"]],
      ["> '>' boot", ["boot"]],
      ["A=1 boot", ["boot"]],
      ["if boot; then check; fi", ["boot", "check"], { compound }],
      ["env", []],
      ["cd /missing && boot run", ["boot"], { compound }],
      ["command -v boot", []],
      ["command -p boot", ["boot"]],
      ["nice -v boot", ["boot"]],
      ["nice -k boot", ["boot"]],
      ["time 7z x", ["7z"]],
      ["timeout -v 30 boot", ["boot"]],
      ["timeout -k 5 30 boot", ["boot"]],
      ["timeout -k 5 boot", ["boot"]],
      ['timeout -s TERM 30 "${HOME}/.toolchain/bin/boot" data.csv', ["boot"]],
      ["boot --help -- x", ["boot"], { helpOnly: ["boot"] }],
      ["boot --help && boot run data.csv && boot -- --help", ["boot", "boot", "boot"], { compound }],
      ["/usr/bin/boot x", ["boot"]],
      ["./boot x", ["boot"], { interpreted: ["./boot"], unshipped: ["boot"] }],
      ["tools/boot x", ["boot"], { interpreted: ["tools/boot"], unshipped: ["boot"] }],
      [".toolchain/bin/boot x", ["boot"]],
      ["python3 -m", ["python3"], { interpreted: ["python3"] }],
      ["python3 -m foo", ["foo"], { interpreted: ["python3"], unshipped: ["foo"] }],
      ["python3 --help", ["python3"], { helpOnly: ["python3"] }],
      ["python3 -c 'print(1)'", ["python3"], { interpreted: ["python3"] }],
      ["node -e 'x()'", ["node"], { interpreted: ["node"] }],
      ["python3 -m foo a b", ["foo"], { interpreted: ["python3"], unshipped: ["foo"] }],
      ["python3 -m foo --help a b", ["foo"], { helpOnly: ["foo"], unshipped: ["foo"] }],
      ["python3 -- a.py", ["a.py"], { interpreted: ["a.py"], unshipped: ["a.py"] }],
      ["python3 -- run a.csv", ["run"], { interpreted: ["run"], unshipped: ["run"] }],
      ["bun run a.ts --help", ["a.ts"], { helpOnly: ["a.ts"], unshipped: ["a.ts"] }],
      ["bun --help a.ts", ["a.ts"], { interpreted: ["a.ts"], unshipped: ["a.ts"] }],
      ["python3 .toolchain/bin/foo.py -c x", ["foo.py"], { interpreted: [".toolchain/bin/foo.py"] }],
      ["bash .toolchain/bin/check", ["check"], { interpreted: [".toolchain/bin/check"] }],
      ["sh -e ./run.sh", ["run.sh"], { interpreted: ["./run.sh"], unshipped: ["run.sh"] }],
      ["bash run.sh 'boot x'", ["run.sh"], { interpreted: ["run.sh"], unshipped: ["run.sh"] }],
      ["bash 'my dir/run.sh'", ["bash"], { interpreted: ["my dir/run.sh"], unshipped: ["bash"] }],
      ["bash 1", ["bash"], { interpreted: ["1"], unshipped: ["bash"] }],
      ["bash -c boot", ["boot"]],
      ["bash -c 'boot && check'", ["boot", "check"], { compound }],
      ["bash -c '\"my tool\" x'", [], { compound }],
      ['sh -c "b\\oot \\"a;b\\""', ["boot"]],
      [
        "one --help && sh -c 'two -h' && command -v x",
        ["one", "two"],
        { helpOnly: ["one", "two"], compound },
      ],
    ] as const) {
      const found = callPrograms({ tool: "bash", args: { command } });
      expect([command, found]).toEqual([command, { ...none, programs, ...more }]);
    }
    expect(callPrograms({ tool: "bash", args: {} })).toEqual({ ...none, programs: [], unattributed: 1 });
    expect(
      summarizeSolvePrograms(
        [
          { tool: "bash", args: { command: "boot run" }, isError: true },
          { tool: "bash", args: { command: "cd /missing && ws-profile data/" }, isError: true },
          { tool: "bash", args: { command: '"$BAD" && boot run' }, isError: true },
          { tool: "bash", args: { command: "./boot run" }, isError: true },
          { tool: "bash", args: { command: "python3 -m boot" }, isError: true },
          { tool: "bash", args: { command: "ws-profile data/ && python3 broken.py" }, isError: true },
          { tool: "bash", args: { command: "extra-est --help" }, isError: true },
          { tool: "bash", args: { command: "boot --help" }, isError: true },
        ],
        ["boot", "ws-profile", "extra-est", "unused"],
      ),
    ).toEqual([
      { name: "boot", substantiveCalls: 2, helpCalls: 1, failedCalls: 1, ambiguousFailedCalls: 1 },
      { name: "ws-profile", substantiveCalls: 2, helpCalls: 0, failedCalls: 0, ambiguousFailedCalls: 2 },
      { name: "extra-est", substantiveCalls: 0, helpCalls: 1, failedCalls: 0, ambiguousFailedCalls: 0 },
      { name: "unused", substantiveCalls: 0, helpCalls: 0, failedCalls: 0, ambiguousFailedCalls: 0 },
    ]);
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
    const cid = hashJsonValue(cond);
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
        data: { solve: "s-1", tool: "bash", args: { command: "flaky-tool b" }, isError: false, text: "ok" },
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
          task: "t-4",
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
        data: { solve: "s-3", tool: "bash", args: { command: "dead-tool run" }, isError: false, text: "ok" },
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

    writeJson(join(hDir, "agent", "tools-spec.json"), {
      presets: ["bash", "read"],
      tools: ["active-tool", "flaky-tool", "broken-tool"].map((name) => ({
        name,
        description: "Analyse the input.",
        parameters: {},
      })),
    });
    const native: LogEvent[] = ["active-tool", "flaky-tool", "broken-tool", "dead-tool"].map((tool) => ({
      at: AT,
      kind: "solve.call",
      data: {
        solve: "p-1",
        tool,
        args: { command: "cat ignored.md" },
        isError: tool === "broken-tool",
        text: "result",
      },
    }));
    events.splice(-1, 0, ...native);
    const out = callRows(events, statesDir).join("\n");
    expect(out).toContain("toolset: per kept harness and scope (measured solves only)");
    expect(out).toContain(
      `${PROMO_1.slice(0, 8)} (held-out, 3 measured, +1 unmeasured): programs 3/6 ok (ok: active-tool 1/3, flaky-tool 1/3 [err compound 3/3], shipped.py 1/3; error-only: broken-tool 0/3 ok [err solo 1/1]; help-flag-only: probe-tool 1/3; unobserved: dead-tool); tasks: 2/3 without an ok program (t-2, t-4), 1/3 with one that served under half of them, 1.0 programs per task; before_submit: present (nudged 1/3); docs: 1/3 read, 1 bash-ref (unseen: ignored.md); ad-hoc: 2/3 solves (1 wrote+ran, 2 with 0 ok harness calls)`,
    );
    expect(out).toContain(
      `${PROMO_1.slice(0, 8)} (practice, 1 measured): programs 2/6 ok (ok: active-tool 1/1, flaky-tool 1/1; error-only: broken-tool 0/1 ok [err solo 1/1]; unobserved: dead-tool, probe-tool, shipped.py); tasks: 0/1 without an ok program, 0/1 with one that served under half of them, 2.0 programs per task; before_submit: present (nudged 0/1); docs: 0/3 read, 0 bash-ref (unseen: ignored.md, ref.md, used.md); ad-hoc: 0/1 solves (0 wrote+ran, 0 with 0 ok harness calls)`,
    );
    writeFileSync(join(hDir, "agent", "tools-spec.json"), "{");
    const damaged = callRows(events, statesDir).join("\n");
    expect(damaged).toContain("tool use unmeasured, unreadable tool specification");
    expect(damaged).not.toContain("unobserved:");
  });
});
