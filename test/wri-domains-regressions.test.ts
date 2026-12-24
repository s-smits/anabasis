import { afterAll, describe, expect, it } from "bun:test";
import { BARE_HARNESS_DIGEST } from "../src/harness/files.ts";
import { openHarness } from "../src/harness/programs.ts";
import { writeBare } from "../src/harness/starter.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import { mkdtempSync, rmSync } from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { BEFORE_SUBMIT } from "../src/tools/answer.ts";
import { placeHarness, sourceNamed } from "../studies/shared/bundle.ts";
import { degradationLines } from "../tools/runs/alerts.ts";
import { JOBBENCH_CANONICAL_MAX } from "../tools/runs/bench-store.ts";
import { callRows } from "../tools/wri/climb.ts";
import { overview } from "../tools/wri/read.ts";
import { analyzeRegressions, formatRegressionReport } from "../tools/wri/regressions.ts";
import {
  DEFAULT_MIN_PROMO,
  domainReadinessOf,
  formatDomainCheck,
  packMatches,
} from "../tools/wri/trajectory.ts";
import { judgedStore } from "./helpers/judged-store.ts";
import { lay } from "./helpers/lay.ts";
import { conditionOf } from "./helpers/logged-round.ts";
import { wriCampaign } from "./helpers/wri-campaign.ts";
import { compared, ev, says, solved } from "./helpers/wri-log.ts";

const root = mkdtempSync(join(tmpdir(), "wri-domains-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const folder = (name: string): string => mkdtempSync(join(root, `${name}-`));

const [STARTER, PROMO_1, PROMO_2] = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
const BOTH = [PROMO_1, PROMO_2];
const [SOC, STAT] = ["soc/task2", "stat/task1"];
const [PI, CLAUDE] = ["pi-durable", "claude-code"];
const CAMPAIGN = "jobstat-anabasis-v9-fresh-opus";

const shell = (solve: string, command: string) =>
  ev("solve.call", { solve, turn: 1, tool: "bash", args: { command }, isError: false, text: "ok" });
const ran = (solve: string, harness: string, command: string): LogEvent[] =>
  solved(solve, conditionOf("t-1", harness)).toSpliced(2, 0, shell(solve, command));
const promotedLog = (promotions: readonly string[], opening: JsonObject = {}): LogEvent[] => [
  ev("campaign.opened", { starter: STARTER, ...opening }),
  ...ran("s-1", PROMO_2, "inspect-workspace && pystat run"),
  ...promotions.flatMap((harness, nth) => [
    ev("harness.promoted", { harness, from: promotions[nth - 1] ?? STARTER, rests: [] }),
    ...compared(`c-sr-${String(nth + 1)}`, [harness, STARTER, STARTER], {
      started: { tasks: ["t-1"] },
      reported: {
        reading: "no-step",
        scored: { differences: Array.from({ length: 8 }, () => -1000) },
        level: 0.02,
      },
    }),
  ]),
];

type Points = Readonly<Record<string, readonly [points: number, total: number]>>;
type Paired = Readonly<Record<string, readonly [built: number, baseline: number, total: number]>>;
type Options = Partial<Parameters<typeof domainReadinessOf>[0]>;
function campaignAt(name: string) {
  const at = folder(name);
  const [store, dir] = [join(at, "bench"), join(at, CAMPAIGN)];
  const judged = judgedStore(store);
  const bench = (named: string) => ({
    name: named,
    host: undefined,
    store,
    sitting: "~/s.sh",
    packs: ["jobstat"],
    minPromo: DEFAULT_MIN_PROMO,
  });
  const arm = (label: string, runtime: string, tasks: Points, more: JsonObject = {}): void => {
    const harness = label.startsWith("base-")
      ? BARE_HARNESS_DIGEST
      : label.startsWith("starter-")
        ? STARTER
        : PROMO_2;
    for (const [task, [points, total]] of Object.entries(tasks))
      judged.put(label, task, { harness, runtime, points, total, ...more });
  };
  return {
    ...judged,
    at,
    dir,
    bench,
    arm,
    pair: (label: string, runtime: string, tasks: Paired, more: JsonObject = {}, tier = "base"): void => {
      const side = (nth: 0 | 1): Points =>
        Object.fromEntries(Object.entries(tasks).map(([task, each]) => [task, [each[nth], each[2]]]));
      arm(label, runtime, side(0), more);
      const { harness: _, ...shared } = more;
      arm(`${tier}-${label}`, runtime, side(1), shared);
    },
    ready: (promotions: readonly string[], more: Options = {}) =>
      domainReadinessOf({
        campaign: CAMPAIGN,
        log: join(dir, "log.jsonl"),
        repo: at,
        benches: [bench("custombench")],
        extensionsRoot: join(at, ".wri/domains"),
        events: promotedLog(promotions),
        ...more,
      }),
  };
}
function scoredReport(...given: Parameters<typeof analyzeRegressions>) {
  const report = analyzeRegressions(...given);
  if (report.status !== "scored") throw new Error(`the report is ${report.status}`);
  return report;
}

it("places the bareSolver as one harness without guide or toolchain", async () => {
  const [bare, placed] = [folder("bare"), folder("bundle")];
  writeBare(bare);
  expect(await openHarness(bare)).toMatchObject({
    guide: null,
    toolTree: null,
    presets: ["read", "bash", "edit", "write"],
  });
  expect(sourceNamed("base", undefined)).toBe("base");
  expect(() => sourceNamed("base", PROMO_1)).toThrow(/base is one harness/u);
  expect(await placeHarness(placed, "base")).toEqual({ campaign: null, ending: null, confirmed: null });
  expect((await openHarness(placed)).guide).toBeNull();
});

describe("whether a campaign has the external pair its domain asks for", () => {
  it("reads a domain's own settings and lanes, and refuses a lane that takes a core number", () => {
    const { at, ready } = campaignAt("esp");
    const written = (number: number, title: string) => ({
      ".wri/domains/esp32/config.json": '{"minPromo":2}',
      ".wri/domains/esp32/lanes.md": `**${String(number)}. ${title}.**\nLabel: \`exam\`.\nImportance: 0.7.\nMarks: \`standing\`.\n\nStarts from ESP32 logs.\n`,
    });
    const check = () => ready([PROMO_1], { campaign: "esp32-fresh-opus", benches: [] });
    lay(at, written(31, "ESP32 firmware timing"));
    const found = check();
    expect(found).toMatchObject({ domain: "esp32", minPromo: 2, meetsMinPromo: false });
    expect(found.customLanes.map((lane) => lane.number)).toEqual([31]);
    says([formatDomainCheck(found)], ["31 (ESP32 firmware timing)"]);
    lay(at, written(12, "Core collision"));
    expect(check).toThrow(/2-digit number in 21–99/u);
    expect(
      ["jobstat", "jobstat-anabasis-v9", "jobstatx", "esp32"].map((pack) => packMatches(pack, "jobstat")),
    ).toEqual([true, true, false, false]);
  });

  it("asks for an ablation once the promotions suffice, until a complete pair under the same condition stands", () => {
    const { store, dir, bench, arm, pair, ready } = campaignAt("gate");
    const jobbench = { benches: [bench("jobbench")] };
    expect(() => ready([], { benchName: "nobench" })).toThrow(/no benchmark named 'nobench'/u);
    expect(ready([], jobbench)).toMatchObject({
      meetsMinPromo: false,
      evalsActive: false,
      ablationNeeded: false,
    });
    const one = ready([PROMO_1], jobbench);
    expect(one).toMatchObject({
      meetsMinPromo: true,
      ablationNeeded: true,
      ablationCommand: `bun run runs bench ${CAMPAIGN}`,
      store,
    });
    expect(analyzeRegressions(one, promotedLog([PROMO_1]), dir).status).toBe("ablation-needed");

    const under = (model: string, externalWebSearch: boolean, armName?: string) =>
      ready(BOTH, {
        armName,
        events: promotedLog(BOTH, { solver: { model, effort: "high" }, externalWebSearch }),
      });
    const single = { "stats/t1": [34, 31, 50] } as const;
    const model = "claude/claude-opus-5-5";
    pair("pi-p2", PI, single);
    expect(under(model, true).pairedArm?.arm).toBe("pi-p2");
    const solver = "openrouter/qwen/qwen3-coder";
    for (const [label, more] of [
      ["pi-web", { externalWebSearch: true }],
      ["pi-light", { judgeEffort: "low" }],
      ["pi-other", { judgeModel: "other" }],
      ["pi-unpromoted", { harness: "d".repeat(64) }],
    ] as const)
      pair(label, PI, single, { solver, effort: "high", ...more });
    for (const [web, armName, paired] of [
      [false, "pi-light", "pi-light"],
      [false, "pi-other", "pi-other"],
      [false, "pi-unpromoted", undefined],
      [false, undefined, undefined],
      [true, undefined, "pi-web"],
    ] as const)
      expect(under(solver, web, armName).pairedArm?.arm).toBe(paired);
    expect(under(solver, false).ablationNeeded).toBe(true);
    expect(under(solver, true)).toMatchObject({
      ablationNeeded: false,
      pairedArm: { runtime: `pi-durable (${solver}@high)+web` },
    });

    const three = { "stats/t1": [34, 50], "stats/t2": [42, 50], "stats/t3": [44, 50] } as const;
    const { "stats/t1": first, "stats/t2": second } = three;
    for (const [label, runtime, built, bare, shared] of [
      ["pi-p2-full", PI, { "stats/t1": first, "stats/t2": second }, { "stats/t1": first }, 2],
      ["pi-p2-cross", CLAUDE, three, three, 1],
    ] as const) {
      const check = () => ready(BOTH, { ...jobbench, armName: label });
      arm(label, PI, built);
      arm(`base-${label}`, runtime, bare);
      if (runtime === CLAUDE) expect(check().diagnosticArm).toBeNull();
      arm(`starter-${label}`, PI, Object.fromEntries(Object.entries(three).slice(0, shared)));
      expect(check()).toMatchObject({ pairedArm: null, ablationNeeded: true });
      says(
        [formatDomainCheck(check())],
        [
          `diagnostic external arm (non-qualifying): ${label} (builtSolver) vs starter-${label} (baseStarter, pi-durable, harness cccccccc, ${String(shared)} tasks)`,
        ],
      );
    }
    arm("pi-crashed", PI, three);
    arm("base-pi-crashed", PI, three, { delivered: false });
    for (const [runtime, harness, tasks, paired] of [
      [PI, BARE_HARNESS_DIGEST, 7, undefined],
      [CLAUDE, "", 8, undefined],
      [PI, BARE_HARNESS_DIGEST, 8, "pi-jobbench"],
    ] as const) {
      const whole: Points = Object.fromEntries(
        [...JOBBENCH_CANONICAL_MAX].slice(0, tasks).map(([task, total]) => [task, [1, total]]),
      );
      arm("pi-jobbench", runtime, whole, { build: { of: CAMPAIGN, usd: 0 } });
      arm("base-pi-jobbench", runtime, whole, { harness });
      expect(ready(BOTH, { ...jobbench, armName: "pi-jobbench" }).pairedArm?.arm).toBe(paired);
    }
    rmSync(join(store, "judged/pi-jobbench"), { recursive: true });
    expect(under(model, false, "pi-crashed")).toMatchObject({
      diagnosticArm: null,
      pairedArm: { arm: "pi-p2-full", baselineArm: "starter-pi-p2-full", tasks: 2 },
    });
    expect(under(model, false, "pi-p2").pairedArm?.arm).toBe("pi-p2");
    lay(store, { "comparisons/partial/terms.json": '{"confirm":true}' });
    expect(under(model, false)).toMatchObject({ pairedArm: null, ablationNeeded: true });
  });

  it("ranks complete arms term by term, and takes an unpromoted one only once a person waives the promotions", () => {
    const { pair, ready } = campaignAt("rank");
    const check = (promotions: readonly string[], waiver: Options = {}) =>
      formatDomainCheck(ready(promotions, waiver));
    for (const [label, harness, runtime, tier, tasks] of [
      ["a-wide-bare", PROMO_1, CLAUDE, "base", 3],
      ["d-native", PROMO_1, PI, "starter", 1],
      ["e-bare", PROMO_1, PI, "base", 1],
      ["c-named", PROMO_1, PI, "base", 1],
      ["f-wider", PROMO_1, PI, "starter", 2],
      ["g-newest", PROMO_2, CLAUDE, "starter", 1],
    ] as const) {
      const shared = ["stats/t1", "stats/t2", "stats/t3"].slice(0, tasks);
      pair(label, runtime, Object.fromEntries(shared.map((task) => [task, [30, 30, 50]])), { harness }, tier);
      expect(check(BOTH)).toContain(`paired external arm: ${label} (builtSolver) vs ${tier}-${label} `);
    }
    expect(check([])).toContain("paired external arm: none found");
    for (const waiver of [{ minPromo: 0 }, { withEvals: true }])
      expect(check([], waiver)).toContain("paired external arm: f-wider ");
  });
});

describe("a scored pair, read beside its campaign", () => {
  it("joins external rubric misses and inside-vs-outside toolchain counts", () => {
    const { dir, pair, put, rubrics, commands, ready } = campaignAt("joined");
    const tools = ["inspect-workspace", "pystat", "ci", "boot", "estimate"];
    lay(join(dir, "states", PROMO_2), {
      "agent/BUILT_AGENTS.md": "# Guide\n",
      ...Object.fromEntries(tools.map((tool) => [`.toolchain/bin/${tool}`, "#!/bin/sh\n"])),
    });
    pair("pi-p2", PI, { [SOC]: [38, 66, 66], [STAT]: [36, 16, 116] });
    for (const [label, points, chars] of [
      ["pi-p2", 36, 205_000],
      ["base-pi-p2", 16, 300_000],
    ] as const)
      put(label, STAT, {
        harness: label === "pi-p2" ? PROMO_2 : BARE_HARNESS_DIGEST,
        runtime: PI,
        points,
        total: 116,
        cut: [{ file: "memo.docx", chars }],
      });
    const rubric = (index: number, weight: number, passed: boolean, met: number, of: number) => ({
      index,
      weight,
      result: { passed, criteria_passed: met, criteria_count: of },
    });
    const main = "claude-opus-5-5_judge.json";
    rubrics("pi-p2", SOC, [rubric(0, 8, false, 2, 3), rubric(1, 10, true, 4, 4)], main);
    rubrics("pi-p2", SOC, [rubric(0, 99, false, 0, 9)], "a_judge.json");
    rubrics("base-pi-p2", STAT, [rubric(0, 20, false, 1, 3)]);
    commands("pi-p2", SOC, [
      "cd /tmp/statisticians_task2 && inspect-workspace",
      "echo \"a; ci b\" && grep -E 'foo|ci ' x",
      'python3 -c "import scipy; ci = 1"',
      "./ci run",
      'timeout -k 5 60 "$HOME/harness/.toolchain/bin/boot" data.csv',
    ]);
    commands("pi-p2", STAT, [
      "boot --help",
      "python3 <<'EOF'\nci = 0.95\npystat = 1\nEOF",
      "cat <<EOF | estimate -\n1,2\nEOF",
    ]);
    const events = [...promotedLog(BOTH), ...ran("s-0", STARTER, "pystat run")];
    const report = scoredReport(ready(BOTH, { events }), events, dir);
    expect(report).toMatchObject({ delta: -8, wins: 1, losses: 1, ties: 0 });
    expect(report.tasks[0]).toMatchObject({
      task: SOC,
      builtRubricMisses: [{ index: 1, weight: 8, passed: 2, total: 3 }],
    });
    expect(report.tasks[1]?.baselineRubricMisses).toEqual([{ index: 1, weight: 20, passed: 1, total: 3 }]);
    expect(
      report.tools.map((row) => [
        row.tool,
        row.campaignSolves,
        row.externalTasks,
        row.externalWins,
        row.externalLosses,
      ]),
    ).toEqual([
      ["boot", 0, 1, 0, 1],
      ["ci", 0, 0, 0, 0],
      ["estimate", 0, 1, 1, 0],
      ["inspect-workspace", 1, 1, 0, 1],
      ["pystat", 1, 0, 0, 0],
    ]);
    says(
      [formatRegressionReport(report)],
      [
        "R1(w8,2/3)",
        "bareSolver misses: R1(w20,1/3) | tools: estimate",
        "inspect-workspace: campaign 1/1 solves | external 1/2 tasks (wins 0/1, losses 1/1)",
        "insufficient-baseline (k=1 same-runtime bareSolver",
      ],
    );
  });

  it("reads each arm against its own runtime and baseline tier, and falls back to a clean baseline", () => {
    const { dir, bench, arm, pair, ready } = campaignAt("cohort");
    const cut = { cut: [{ file: "m.docx", chars: 210_000 }] };
    for (const [label, runtime, tier, soc, stat] of [
      ["cc-old", CLAUDE, "starter", [60, 50, 66], [30, 20, 116]],
      ["cc-new", CLAUDE, "starter", [30, 60, 66], [36, 20, 116]],
      ["pi-new", PI, "base", [55, 52, 66], [36, 20, 116]],
    ] as const) {
      pair(label, runtime, { [SOC]: soc }, {}, tier);
      pair(label, runtime, { [STAT]: stat }, tier === "starter" ? cut : {}, tier);
    }
    const events = promotedLog(BOTH);
    const kindsOf = ({ cohorts }: ReturnType<typeof scoredReport>) =>
      cohorts.map(({ runtime, baselineTier }) => `${runtime}:${baselineTier}`);
    const claude = ready(BOTH, { armName: "cc-new" });
    const report = scoredReport(claude, events, dir);
    expect(kindsOf(report)).toEqual(["claude-code:baseStarter", "pi-durable:bareSolver"]);
    expect(report.cohorts[0]).toMatchObject({
      uncutTaskCount: 1,
      baselineUncutRange: [50, 60],
      bestByDelta: { arm: "cc-old" },
    });
    expect(report.cohorts[0]?.targetVerdict).toContain(
      "regressed vs best (cc-old, gap -40 > 27) within baseStarter band 28.3–81.7",
    );
    for (const [points, verdict, tally] of [
      [90, "above baseStarter band", { wins: 2, losses: 0, ties: 0 }],
      [60, "within baseStarter band", { wins: 1, losses: 0, ties: 1 }],
      [20, "below baseStarter band", { wins: 1, losses: 1, ties: 0 }],
    ] as const) {
      arm("cc-new", CLAUDE, { [SOC]: [points, 116] });
      const [cohort] = scoredReport(claude, events, dir).cohorts;
      expect(cohort?.targetVerdict).toStartWith(verdict);
      expect(cohort?.rows.find((row) => row.arm === "cc-new")).toMatchObject(tally);
    }
    const buffer = "buffer-anabasis-v9-fresh-opus";
    for (const [promotions, more, status] of [
      [[], { benches: [bench("jobbench")] }, "below-min-promo"],
      [BOTH, { benches: [] }, "ablation-needed"],
      [BOTH, { benches: [], campaign: buffer }, "no-bench"],
    ] as const)
      expect(analyzeRegressions(ready(promotions, more), events, dir).status).toBe(status);
    const inferred = ready(BOTH, { benches: [] });
    expect(inferred.inferredBench).toBe("jobbench");
    says([formatDomainCheck(inferred)], ["jobbench"]);

    const peeked = campaignAt("peeked");
    peeked.pair("pi-fb", PI, { [SOC]: [58, 60, 66] });
    peeked.arm("base-pi-fb", PI, { [SOC]: [60, 66] }, { peeked: ["hidden.json"] });
    peeked.arm("starter-pi-fb", PI, { [SOC]: [55, 66] });
    const fallback = peeked.ready(BOTH);
    expect(fallback.pairedArm?.baselineArm).toBe("starter-pi-fb");
    const read = scoredReport(fallback, events, peeked.dir);
    expect(read.delta).toBe(3);
    expect(kindsOf(read)).toEqual(["pi-durable:baseStarter"]);
    expect(read.cohorts[0]?.bestByDelta).toMatchObject({ arm: "pi-fb", delta: 3 });
    expect(read.cohorts[0]?.targetVerdict).not.toBeNull();
    says([formatRegressionReport(read)], ["* pi-fb"]);
  });
});

describe("which model served a seat", () => {
  const [OPUS, SONNET] = ["claude-opus-5-5", "claude-sonnet-5-5"];
  const OLDER = "claude-opus-4-8";
  type Turn = readonly [turn: number, responseModel: string | null, stopReason?: string];
  const turns = (seat: "build" | "draft" | "exam" | "referee", owner: string, ...each: readonly Turn[]) =>
    each.map(([turn, responseModel, stopReason = "stop"]) =>
      ev(`${seat}.turn`, {
        [seat === "referee" ? "reader" : "session"]: owner,
        turn,
        responseModel,
        stopReason,
      }),
    );
  const reviewed = (model: string) =>
    ev("campaign.opened", { seats: { reviewer: { model, effort: "medium" } } });

  it("counts turns nobody served apart from those another model served", () => {
    const log = [
      reviewed("openai-codex/gpt-6.1-sol"),
      ev("build.started", { session: "b-1", model: `claude/${OPUS}` }),
      ...turns("build", "b-1", [1, OPUS]),
      ...turns("referee", "draft-d-1-1", [1, null, "error"], [2, null, "error"]),
    ];
    expect(degradationLines(log)).toEqual([
      "2 of 3 turns went unserved (referee 2)",
      "all 1 turns naming a model were served as their seat asked",
    ]);
    const lines = degradationLines([
      ...log,
      ...turns("referee", "draft-d-1-1", [3, "gpt-5-mini"]),
      reviewed(`claude/${OPUS}`),
      ...turns("referee", "round-override", [1, "gpt-6.1-sol"]),
      ev("referee.finding", {
        reader: "round-override",
        model: "openai-codex/gpt-6.1-sol",
        ruling: "solver-fail",
      }),
    ]);
    expect(lines[0]).toContain("1 of 3 turns naming a model were served by another");
    expect(lines[1]).toBe("2 of 5 turns went unserved (referee 2)");
    says(lines, ["referee: 1 of 2 turns; gpt-5-mini for openai-codex/gpt-6.1-sol"], ["round-override"]);
  });

  it("separates changes of author and scored Solver, including interleaved Opus and Sonnet turns", () => {
    const served = wriCampaign(() => "private").flatMap((event): LogEvent[] => {
      const { kind, data } = event;
      const said = (more: JsonObject) => [{ ...event, data: { ...data, ...more } }];
      if (kind === "exam.started") return said({ model: `claude/${OPUS}` });
      if (kind === "exam.turn") return turns("exam", "x-1", [228, OLDER]);
      if (kind === "solve.started") return said({ model: `claude/${SONNET}` });
      if (kind === "solve.turn")
        return said({ responseModel: data.solve === "s8" ? "claude-opus-5" : SONNET });
      if (kind !== "exam.finished") return [event];
      return [
        ...turns("draft", "d-1", [1, SONNET]),
        ...turns(
          "exam",
          "x-1",
          [229, OLDER],
          [230, `${OPUS}-20261218`],
          [231, OLDER],
          [232, null],
          [233, SONNET],
          [235, SONNET],
        ),
        event,
      ];
    });
    const extra = served
      .filter(({ data }) => data.solve === "s9")
      .map((event) => ({ ...event, data: { ...event.data, solve: "extra", responseModel: OPUS } }));
    const log = served.toSpliced(
      served.findIndex(({ kind }) => kind === "comparison.reported"),
      0,
      ...extra,
    );
    const { rows, triggers } = overview(log);
    const complete = "scored solves with complete model records";
    says(
      rows.flatMap(({ lines }) => lines),
      [`10 of 10 ${complete}, 1 with a recorded change`],
    );
    says(
      overview(wriCampaign(() => "x")).rows.flatMap(({ lines }) => lines),
      [`0 of 10 ${complete}, 0 with a recorded change`],
    );
    says(
      triggers.filter(({ name }) => name === "SERVED ANOTHER MODEL").map(({ detail }) => detail),
      [
        `exam x-1: claude/${OPUS} → ${OLDER}, 3 turns, longest stretch 2 from turn 228, 5 admitted tasks`,
        `exam x-1: claude/${OPUS} → ${SONNET}, 2 turns, longest stretch 1 from turn 233, 0 admitted tasks`,
        `claude/${SONNET} → claude-opus-5`,
        "1 of 4 scored solves (1 reference, 0 candidate)",
        "1 solve outside scored comparisons",
      ],
      ["private"],
    );
    says(degradationLines(log), [], ["20261218"]);
  });

  it("uses the requested model at each start and the reviewer named by both swapped votes", () => {
    const [session, model, readers] = ["x-1", "claude/claude-opus-5", ["r:ab", "r:ba"]];
    const lines = degradationLines([
      ev("campaign.opened", { seats: { reviewer: { model } } }),
      ev("exam.started", { session, model }),
      ...turns("exam", session, [1, SONNET], [2, SONNET, "error"], [3, SONNET]),
      ev("task.proposed", { session, version: "v" }),
      ev("task.gate", { version: "v", gate: 1, outcome: "failed" }),
      ev("exam.started", { session, model: SONNET }),
      ...turns("exam", session, [4, SONNET]),
      ...readers.flatMap((reader) => turns("referee", reader, [1, SONNET])),
      ev("referee.pair", { reader: "r", readers, model: SONNET }),
    ]);
    expect(lines[0]).toContain("2 of 5 turns");
    says(lines, ["2 turns, longest stretch 1 from turn 1, 0 admitted tasks"], ["referee"]);
  });
});

it("tells the shipped programs that worked from those that only failed, showed help or were never seen, on held-out work and on practice", () => {
  const states = folder("toolset");
  const harness = join(states, PROMO_1);
  writeBare(harness);
  const PROGRAM = ["#!/bin/sh\necho ok\n", 0o755] as const;
  const shipped = ["active-tool", "broken-tool", "flaky-tool", "probe-tool", "dead-tool", "shipped.py"];
  const spec = (text: string) => lay(harness, { "agent/tools-spec.json": text });
  lay(harness, {
    ...Object.fromEntries(shipped.map((name) => [`.toolchain/bin/${name}`, PROGRAM])),
    ".toolchain/hooks/before_submit": PROGRAM,
    ".toolchain/docs/used.md": "# Used\n",
    ".toolchain/docs/ref.md": "# Ref\n",
    ".toolchain/docs/ignored.md": "# Ignored\n",
  });
  spec(
    JSON.stringify({
      presets: ["bash", "read"],
      tools: ["active-tool", "flaky-tool", "broken-tool"].map((name) => ({
        name,
        description: "Analyse the input.",
        parameters: {},
      })),
    }),
  );
  type Call = readonly [tool: string, args: JsonObject, text?: string, isError?: boolean];
  const FAILED = "Command exited with code 1";
  const bash = (command: string, text = "ok", isError = false): Call => ["bash", { command }, text, isError];
  const read = (path: string, isError = false): Call => ["read", { path }, "text", isError];
  const run = (solve: string, task: string, calls: readonly Call[], comparison?: string) =>
    solved(solve, conditionOf("t-1", PROMO_1), {
      ...(comparison === undefined ? {} : { comparison }),
      started: { task, harness: PROMO_1, side: "test" },
    }).toSpliced(
      2,
      0,
      ...calls.map(([tool, args, text = "ok", isError = false]) =>
        ev("solve.call", { solve, tool, args, text, isError }),
      ),
    );
  const events = [
    ev("comparison.started", { session: "g-1", old: STARTER, fresh: PROMO_1, tasks: ["t-1", "t-2", "t-3"] }),
    ...run(
      "s-1",
      "t-1",
      [
        read(".toolchain/docs/used.md"),
        read(".toolchain/docs/ignored.md", true),
        read("other/docs/ignored.md"),
        read("$ANA_HARNESS_DOCS/ignored.md.bak"),
        bash("cat $ANA_HARNESS_DOCS/ref.md && ls ignored.md.bak && command -v dead-tool"),
        bash("active-tool run in.csv && probe-tool --help && python3 .toolchain/bin/shipped.py -c cfg.json"),
        bash("flaky-tool a && false", FAILED),
        bash("cd /missing && flaky-tool b", FAILED),
        bash("flaky-tool --help && flaky-tool run", FAILED),
        bash("flaky-tool b"),
        bash("broken-tool run", "Command exited with code 2", true),
        ["submit", {}, `${BEFORE_SUBMIT.nudgePrefix} (check 1 of 2):\nmissing column`],
      ],
      "g-1",
    ),
    ...run(
      "s-2",
      "t-2",
      [
        ["write", { path: "a/util.py", content: "print(1)\n" }],
        bash("python3 b/util.py && python3 -m dead-tool"),
      ],
      "g-1",
    ),
    ...run(
      "s-2b",
      "t-4",
      [["write", { path: "a/util.py", content: "print(2)\n" }], bash("python3 ./a/util.py")],
      "g-1",
    ),
    ...run("s-3", "t-3", [bash("dead-tool run")], "g-1").slice(0, -1),
    ...run("p-1", "t-1", [
      bash("active-tool run in.csv"),
      ...["active-tool", "flaky-tool", "broken-tool", "dead-tool"].map((tool): Call => [
        tool,
        { command: "cat ignored.md" },
        "result",
        tool === "broken-tool",
      ]),
    ]),
  ];
  says(callRows(events, states), [
    `${PROMO_1.slice(0, 8)} (held-out, 3 measured, +1 unmeasured): programs 3/6 ok (ok: active-tool 1/3, flaky-tool 1/3 [err compound 3/3], shipped.py 1/3; error-only: broken-tool 0/3 ok [err solo 1/1]; help-flag-only: probe-tool 1/3; unobserved: dead-tool); tasks: 2/3 without an ok program (t-2, t-4), 1/3 with one that served under half of them, 1.0 programs per task; before_submit: present (nudged 1/3); docs: 1/3 read, 1 bash-ref (unseen: ignored.md); ad-hoc: 2/3 solves (1 wrote+ran, 2 with 0 ok harness calls)`,
    `${PROMO_1.slice(0, 8)} (practice, 1 measured): programs 2/6 ok (ok: active-tool 1/1, flaky-tool 1/1; error-only: broken-tool 0/1 ok [err solo 1/1]; unobserved: dead-tool, probe-tool, shipped.py); tasks: 0/1 without an ok program, 0/1 with one that served under half of them, 2.0 programs per task; before_submit: present (nudged 0/1); docs: 0/3 read, 0 bash-ref (unseen: ignored.md, ref.md, used.md); ad-hoc: 0/1 solves (0 wrote+ran, 0 with 0 ok harness calls)`,
  ]);
  spec("{");
  says(callRows(events, states), ["tool use unmeasured, unreadable tool specification"], ["unobserved:"]);
});
