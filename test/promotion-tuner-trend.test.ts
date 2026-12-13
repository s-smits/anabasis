import { afterAll, expect, it } from "bun:test";
import { loadRuns, type Promotion, type Run } from "#skills/main/runs.ts";
import { outsideLines, type Score, scoresOf } from "#skills/promotion-tuner/scripts/outside.ts";
import { changeOf, comparable, MEASURES, windowsOf } from "#skills/promotion-tuner/scripts/trend.ts";
import type { Measure } from "#skills/promotion-tuner/scripts/trend.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import { sha256OfFile, treeContent } from "../src/meta/digest.ts";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { keyIfNotNull } from "../src/meta/optional-key.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { hashJsonValue } from "../src/meta/stable-json.ts";
import { decodeOutput, runSync } from "../src/meta/subprocess.ts";
import { BARE_HARNESS_DIGEST } from "../tools/runs/bench-store.ts";

const DAY_MS = 86_400_000;

const UNTIL = Date.parse("2026-11-10T00:00:00.000Z");
const home = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-trend-")));
afterAll(() => rmSync(home, { recursive: true, force: true }));

const promotion = (nth: number, harness: string, confirmed: boolean | null): Promotion => ({
  nth,
  harness,
  confirmed,
  elapsed: nth,
  active: nth,
  epochElapsed: 1,
  epochActive: 1,
  epochUnloaded: 1,
  dollars: 10,
  comparisons: 1,
  tally: "6-0-0 p 0.0156",
});

function run(over: Partial<Run> & { readonly promoted?: number }): Run {
  const { promoted = 0, ...rest } = over;
  return {
    name: "run",
    host: "here",
    release: "after v0.10.0",
    domain: "pack",
    openingProject: null,
    originKey: null,
    eventCount: 10,
    pack: "pack",
    solverFamily: "claude",
    solverLabel: "claude-opus-5-5/medium",
    setting: "setting",
    hasSetting: true,
    seeded: false,
    cores: null,
    load: null,
    solveSeconds: null,
    launched: UNTIL - DAY_MS,
    last: UNTIL,
    elapsed: 10,
    active: 10,
    unloaded: 10,
    live: false,
    firstCompared: 1,
    firstReported: 2,
    firstAdmissible: 0.5,
    compared: promoted,
    promotions: Array.from({ length: promoted }, (_, at) => promotion(at + 1, `digest-${String(at)}`, null)),
    retainedPromotions: promoted,
    reverts: 0,
    dollars: 100,
    repriced: null,
    unpriced: null,
    scored: 10,
    room: 1,
    stepped: promoted,
    onValidity: 0,
    reads: 0,
    confirmed: 0,
    afterGains: 0,
    after: { wins: 0, losses: 0, ties: 0 },
    saturation: { saturated: 0, total: 0 },
    controls: 0,
    aaSteps: 0,
    aaValidityControls: 0,
    aaValiditySteps: 0,
    aaObjectiveControls: 0,
    aaObjectiveSteps: 0,
    aaLevels: [0.02],
    ending: "budget",
    logPath: join(home, "run", "log.jsonl"),
    starterHarness: null,
    checkpoints: 0,
    latestHarness: null,
    promotedHarness: null,
    ...rest,
  };
}
const five = (over: Parameters<typeof run>[0]) => Array.from({ length: 5 }, () => run(over));

const HOURS: Measure = {
  factor: "climb",
  name: "active hours a run",
  better: "lower",
  of: (runs) => (runs.length === 0 ? null : runs.reduce((sum, { active }) => sum + active, 0) / runs.length),
  counts: (runs) => String(runs.length),
};

it("prints each one-sided A/A false-step count beside its 95% exact bound and the honesty bar, pooled over the runs", () => {
  const pooled = [run({ controls: 107, aaSteps: 1 }), run({ controls: 100, aaSteps: 1 })];
  expect(MEASURES.aa.counts(pooled)).toBe("2/207 one-sided, 95% bound 3.0%, bar 4.0% at level 0.02: met");
  expect(MEASURES.aa.counts([run({ controls: 10 })])).toBe(
    "0/10 one-sided, 95% bound 25.9%, bar 4.0% at level 0.02: open",
  );
  const mixed = [...pooled, run({ controls: 30, aaLevels: [0.1] })];
  expect(MEASURES.aa.counts(mixed)).toBe(
    "2/237 one-sided, 95% bound 2.6%, bar 4.0% at level 0.02 (the least): met",
  );
  expect(MEASURES.aa.counts([run({ aaLevels: [] })])).toBe("0/0 one-sided, 95% bound 100.0%, no level");
});

it("reads a difference past the spread by the measure's own direction", () => {
  const [slow, fast] = [five({ active: 20 }), five({ active: 10 })];
  expect(changeOf(HOURS, slow, fast).verdict).toBe("moved, better");
  expect(changeOf(HOURS, fast, slow).verdict).toBe("moved, worse");
  expect(changeOf({ ...HOURS, better: "higher" }, slow, fast).verdict).toBe("moved, worse");
  expect(changeOf(HOURS, slow, fast).relative).toBeCloseTo(-0.5, 12);
});

it("reads no difference where the runs of one window differ as much among themselves", () => {
  const mixed = () => [10, 20, 10, 20, 15].map((active) => run({ active }));
  expect(changeOf(HOURS, mixed(), mixed()).verdict).toBe("within inter-run variance");
});

it("refuses a verdict where the windows are too small, however far apart they are", () => {
  const few = (active: number) => Array.from({ length: 3 }, () => run({ active }));
  expect(changeOf(HOURS, few(100), few(1)).verdict).toBe("too few runs");
  expect(changeOf(HOURS, [], few(1)).verdict).toBe("no value");
  expect(changeOf(HOURS, few(100), [...few(1), run({ active: 1 })]).verdict).toBe("moved, better");
});

it("reads too few runs where only the runs holding a denominator can be dealt apart", () => {
  const read = (confirmed: number) => run({ reads: 1, confirmed });
  const then = [read(1), run({}), run({}), run({})];
  const now = [read(0), read(0), run({}), run({})];
  expect(changeOf(MEASURES.confirmed, then, now).verdict).toBe("too few runs");
});

const score = (
  arm: string,
  task: string,
  points: number,
  of: string | null,
  over: Partial<Score> = {},
): Score => ({
  arm,
  harness: of === "starter" ? "s" : "d",
  task,
  runtime: "claude-code",
  tier: of === "starter" ? "baseStarter" : of === "base" ? "bareSolver" : "builtSolver",
  points,
  total: 50,
  criteriaPassed: null,
  criteriaTotal: null,
  solveUsd: 1,
  delivered: true,
  terminalOutcome: null,
  cap: 200_000,
  rubricHash: null,
  inputHash: null,
  scorerCommit: null,
  judgeHash: null,
  locked: false,
  of: of === "starter" || of === "base" ? null : of,
  cut: false,
  ...over,
});

const outsideRows = (scores: readonly Score[], runs: readonly Run[]) =>
  new Map(
    outsideLines(scores, runs, "tsv")
      .join("\n")
      .split("\n")
      .slice(1)
      .map((row) => row.split("\t"))
      .map((cells) => [cells[0], cells] as const),
  );

it("bounds an arm by the sums of whole Starter rollouts, never by the Starter's worst and best of each task", () => {
  const starter = [
    score("starter-a", "t1", 10, "starter"),
    score("starter-a", "t2", 40, "starter"),
    score("starter-b", "t1", 40, "starter"),
    score("starter-b", "t2", 10, "starter"),
    score("starter-void", "t1", 0, "starter"),
    score("starter-other", "t3", 30, "starter"),
    score("starter-crash", "t3", 0, "starter", { delivered: false }),
  ];
  const arm = (name: string, tasks: readonly string[], points: number) =>
    tasks.map((task) => score(name, task, points, null));
  const read = outsideRows(
    [
      ...starter,
      ...arm("under", ["t1", "t2"], 15),
      ...arm("over", ["t1", "t2"], 35),
      ...arm("level", ["t1", "t2"], 25),
      ...arm("single", ["t1"], 5),
      ...arm("lone", ["t3"], 30),
      ...arm("apart", ["t1", "t3"], 15),
    ],
    [],
  );
  expect(read.get("under")?.slice(7, 13)).toEqual([
    "30/100",
    "-",
    "2.00",
    "baseStarter",
    "50 to 50",
    "below",
  ]);
  expect(read.get("over")?.slice(11, 13)).toEqual(["50 to 50", "above"]);
  expect(read.get("level")?.[12]).toBe("inside");
  expect(read.get("single")?.slice(7, 13)).toEqual(["5/50", "-", "1.00", "baseStarter", "0 to 40", "inside"]);
  expect(read.get("lone")?.slice(10, 13)).toEqual([
    "baseStarter",
    "30 to 30",
    "inside, one baseStarter rollout",
  ]);
  expect(read.get("apart")?.slice(6, 13)).toEqual(["2", "30/100", "-", "2.00", "-", "-", "-"]);
});

it("stratifies baselines by runtime and solver tier, persists criteria and solve spend, and excludes undelivered crashes", () => {
  const store = join(home, "outside-base");
  const put = (arm: string, buildOf: string, points: number, extra: JsonObject = {}) => {
    mkdirSync(join(store, "judged", arm), { recursive: true });
    writeFileSync(
      join(store, "judged", arm, "t1.json"),
      `${JSON.stringify({
        arm,
        task: "t1",
        label: `${arm}__t1`,
        harness: buildOf === "base" || buildOf === "starter" ? BARE_HARNESS_DIGEST : "1".repeat(64),
        runtime: "pi-durable",
        points,
        total: 50,
        criteriaPassed: 8,
        criteriaTotal: 10,
        solveUsd: 1.25,
        delivered: true,
        build: { of: buildOf, usd: 0 },
        ...extra,
      })}\n`,
    );
  };
  put("pi-a1", "jobstat-run", 40);
  put("base-pi-a1", "base", 30);
  put("starter-pi-a1", "starter", 45);
  put("starter-cc-only", "starter", 10, { runtime: "claude-code" });
  put("starter-pi-crash", "starter", 0, { delivered: false });
  put("pi-lone", "jobstat-run", 20, { runtime: "other-rt" });
  put("pi-invalid-score", "jobstat-run", 99, { total: 50 });
  mkdirSync(join(store, "comparisons", "blind-c1"), { recursive: true });
  writeFileSync(
    join(store, "comparisons", "blind-c1", "terms.json"),
    JSON.stringify({
      id: "blind-c1",
      confirm: true,
      tasks: ["t1", "t2"],
      sides: ["s111111r1", "s222222r1"],
    }),
  );
  put("s111111r1", "jobstat-run", 45);
  const loaded = scoresOf(store);
  const rows = outsideRows(loaded, []);
  expect(rows.has("base-pi-a1")).toBe(false);
  expect(rows.has("starter-pi-a1")).toBe(false);
  expect(rows.has("starter-cc-only")).toBe(false);
  expect(rows.has("pi-invalid-score")).toBe(false);
  expect(rows.has("s111111r1")).toBe(false);
  expect(rows.get("pi-a1")?.slice(1, 2)).toEqual(["pi-durable"]);
  expect(rows.get("pi-a1")?.slice(7, 13)).toEqual([
    "40/50",
    "8/10",
    "1.25",
    "bareSolver",
    "30 to 30",
    "above, one bareSolver rollout",
  ]);
  expect(rows.get("pi-lone")?.slice(10, 13)).toEqual(["-", "-", "-"]);
});

const REPO = resolve(import.meta.dir, "..");
const WIN_DIFFS = [-600, -600, -600, -600, -600, -600];
const LOSS_DIFFS = [600, 600, 600, 600, 600, 600];

function writeLog(dir: string, name: string, events: readonly LogEvent[]): void {
  const folder = join(dir, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "log.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
}

function openingEvents(judged: boolean, reviewer: string | null = "openai/gpt-5.4"): LogEvent[] {
  return [
    {
      at: "2026-11-25T00:00:00.000Z",
      kind: "campaign.opened",
      data: {
        judged,
        solver: { model: "claude/claude-opus-5-5", effort: "medium" },
        seats: {
          builder: { model: "claude/claude-opus-5-5", effort: "medium" },
          examiner: { model: "claude/claude-opus-5-5", effort: "medium" },
          ...keyIfNotNull("reviewer", reviewer === null ? null : { model: reviewer, effort: "medium" }),
        },
      },
    },
    {
      at: "2026-11-25T00:01:00.000Z",
      kind: "campaign.setting",
      data: {
        solver: { model: "claude/claude-opus-5-5", effort: "medium" },
        minutes: 30,
        modelTurns: 20,
        target: 24,
        solves: 2,
      },
    },
  ];
}

function starterReport(at: string, session: string, reference: string, diffs: readonly number[]): LogEvent[] {
  return [
    {
      at,
      kind: "comparison.started",
      data: { session, old: reference, fresh: "starter", starter: "starter" },
    },
    {
      at,
      kind: "comparison.reported",
      data: {
        session,
        old: reference,
        fresh: "starter",
        starter: "starter",
        level: 0.02,
        reading: "no-step",
        scored: { differences: [...diffs], wins: 0, losses: diffs.length, ties: 0, p: 1 },
      },
    },
  ];
}

it("matches reverted epochs accurately and separates judged runs in setting comparability", async () => {
  const runsDir = join(home, "reverted-and-judged");
  writeLog(runsDir, "buf-reverted", [
    ...openingEvents(false),
    { at: "2026-11-25T00:10:00.000Z", kind: "harness.promoted", data: { from: "starter", harness: "h1" } },
    ...starterReport("2026-11-25T00:20:00.000Z", "g-s1", "h1", WIN_DIFFS),
    { at: "2026-11-25T00:30:00.000Z", kind: "harness.promoted", data: { from: "h1", harness: "h2" } },
    { at: "2026-11-25T00:35:00.000Z", kind: "build.finished", data: { session: "b-old", billed: 50 } },
    ...starterReport("2026-11-25T00:40:00.000Z", "g-s2", "h2", LOSS_DIFFS),
    { at: "2026-11-25T00:45:00.000Z", kind: "harness.reverted", data: { from: "h2", harness: "h1" } },
    { at: "2026-11-25T00:48:00.000Z", kind: "build.finished", data: { session: "b-new", billed: 7 } },
    {
      at: "2026-11-25T00:50:00.000Z",
      kind: "comparison.reported",
      data: { session: "g-2", reading: "no-step" },
    },
    {
      at: "2026-11-25T00:55:00.000Z",
      kind: "comparison.reported",
      data: { session: "g-3", reading: "step" },
    },
    { at: "2026-11-25T01:00:00.000Z", kind: "harness.promoted", data: { from: "h1", harness: "h3" } },
    ...starterReport("2026-11-25T01:10:00.000Z", "g-s3", "h3", WIN_DIFFS),
  ]);
  const [bareOpened] = openingEvents(true, null);
  if (bareOpened === undefined) throw new Error("expected opening event");
  writeLog(runsDir, "job-judged-a", openingEvents(true, "openai/gpt-5.4"));
  writeLog(runsDir, "job-judged-b", openingEvents(true, "claude/claude-sonnet-5"));
  writeLog(runsDir, "job-judged-bare", [bareOpened]);
  const { runs } = await loadRuns({ home: runsDir, since: "2026-11-01", repo: REPO }, "unpriced");
  const byName = (wanted: string) => runs.find(({ name }) => name === wanted);
  const reverted = byName("buf-reverted");
  const judgedA = byName("job-judged-a");
  const judgedB = byName("job-judged-b");
  const judgedBare = byName("job-judged-bare");
  expect([reverted?.reads, reverted?.confirmed]).toEqual([3, 2]);
  expect(reverted?.promotions.map(({ confirmed }) => confirmed)).toEqual([true, false, true]);
  expect(reverted?.promotions[2]?.comparisons).toBe(2);
  expect(reverted?.promotions[2]?.epochElapsed).toBeCloseTo(0.25, 6);
  expect(reverted?.promotions[2]?.dollars).toBe(7);
  expect(judgedA?.setting).toContain("judged(openai/gpt-5.4)");
  expect(judgedB?.setting).toContain("judged(claude-sonnet-5)");
  expect(judgedBare?.setting).toBe("no setting judged");
  expect(reverted?.setting).not.toContain("judged");
  const [first, second] = windowsOf(runs, Date.parse("2026-11-26T00:00:00.000Z"), 7, 1);
  if (first === undefined || second === undefined) throw new Error("expected two windows");
  expect(
    comparable([
      { ...first, runs: judgedA === undefined ? [] : [judgedA] },
      { ...second, runs: reverted === undefined ? [] : [reverted] },
    ]).left,
  ).toBe(1);
  expect(
    comparable([
      { ...first, runs: judgedA === undefined ? [] : [judgedA] },
      { ...second, runs: judgedB === undefined ? [] : [judgedB] },
    ]).left,
  ).toBe(1);
});

it("tabulates kept harness inventories and log-only check_harness fallbacks via table.ts --rows harnesses", () => {
  const runsDir = join(home, "harness-table");
  const digest = "a".repeat(64);
  const keptDir = join(runsDir, "kept-run", "states", digest);
  mkdirSync(join(keptDir, "agent"), { recursive: true });
  mkdirSync(join(keptDir, ".toolchain", "bin"), { recursive: true });
  mkdirSync(join(keptDir, ".toolchain", "lib"), { recursive: true });
  mkdirSync(join(keptDir, ".toolchain", "docs"), { recursive: true });
  writeFileSync(join(keptDir, "agent", "BUILT_AGENTS.md"), "# Guide\nUse stat-scan.\n");
  const binPath = join(keptDir, ".toolchain", "bin", "stat-scan");
  writeFileSync(binPath, "#!/bin/sh\necho ok\n");
  chmodSync(binPath, 0o755);
  writeFileSync(join(keptDir, ".toolchain", "lib", "core.py"), "def run():\n    return 1\n");
  writeFileSync(join(keptDir, ".toolchain", "docs", "methods.md"), "# Methods\n");
  writeLog(runsDir, "kept-run", [
    { at: "2026-11-26T00:00:00.000Z", kind: "campaign.opened", data: { mode: "fresh" } },
    { at: "2026-11-26T00:05:00.000Z", kind: "build.checkpoint", data: { session: "b-1", harness: digest } },
    {
      at: "2026-11-26T00:08:00.000Z",
      kind: "comparison.started",
      data: { session: "g-1", old: "0".repeat(64), fresh: digest, starter: "0".repeat(64) },
    },
    {
      at: "2026-11-26T00:10:00.000Z",
      kind: "harness.promoted",
      data: { harness: digest, from: "0".repeat(64) },
    },
    {
      at: "2026-11-26T00:12:00.000Z",
      kind: "comparison.started",
      data: { session: "g-2", old: digest, fresh: "0".repeat(64), starter: "0".repeat(64) },
    },
  ]);
  writeLog(runsDir, "remote-log-only", [
    { at: "2026-11-26T00:00:00.000Z", kind: "campaign.opened", data: { mode: "fresh" } },
    {
      at: "2026-11-26T00:06:00.000Z",
      kind: "build.call",
      data: {
        session: "b-1",
        turn: 5,
        tool: "check_harness",
        text: "The harness opens.\nPrograms: aq-check, aq-solve.\nDocs: notes.md.\nGuide: 4 lines.",
      },
    },
  ]);
  const script = join(REPO, ".claude/skills/promotion-tuner/scripts/table.ts");
  const out = runSync([
    capturedExecPath,
    script,
    "--rows",
    "harnesses",
    "--runs",
    runsDir,
    "--since",
    "2026-11-01",
    "--format",
    "tsv",
  ]);
  expect(out.exitCode).toBe(0);
  const text = decodeOutput(out.stdout);
  expect(text).toContain("kept-run\t");
  expect(text).toContain("1 (2L)\t1f / 2L\t1 (10 B)\t2L (23 B)\tstat-scan");
  expect(text).toContain("remote-log-only\t");
  expect(text).toContain("2 (log)\tlog-only\t1 (log)\t4L\taq-check, aq-solve");
});

it("includes verified terminal-zero baselines symmetrically, rejects incompatible instruments, and withholds modern terms lacking terms.sha256", () => {
  const rows = outsideRows(
    [
      score("cand-a", "t1", 4, "jobstat-run", { total: 5 }),
      score("base-1", "t1", 0, "base", { total: 5, delivered: false, terminalOutcome: "no-answer" }),
      score("base-2", "t1", 5, "base", { total: 5 }),
      score("cand-mismatch", "t2", 5, "jobstat-run", { total: 100, rubricHash: "a".repeat(64) }),
      score("base-mismatch", "t2", 4, "base", { total: 4, rubricHash: "b".repeat(64) }),
      score("cand-diff-judge", "t3", 8, "jobstat-run", { total: 10, judgeHash: "1".repeat(64) }),
      score("base-diff-judge", "t3", 5, "base", { total: 10, judgeHash: "2".repeat(64) }),
    ],
    [],
  );
  expect(rows.get("cand-a")?.slice(10, 13)).toEqual(["bareSolver", "0 to 5", "inside"]);
  expect(rows.get("cand-mismatch")?.slice(10, 13)).toEqual(["-", "-", "-"]);
  expect(rows.get("cand-diff-judge")?.slice(10, 13)).toEqual(["-", "-", "-"]);

  const store = join(home, "outside-missing-sha");
  const compDir = join(store, "comparisons", "mod-c1");
  mkdirSync(compDir, { recursive: true });
  mkdirSync(join(store, "judged", "xabcdef1r1"), { recursive: true });
  writeFileSync(
    join(compDir, "terms.json"),
    JSON.stringify({
      id: "mod-c1",
      confirm: false,
      keyHash: "a".repeat(64),
      tasks: ["t1"],
      sides: ["xabcdef1r1"],
    }),
  );
  writeFileSync(join(compDir, "blind.json"), JSON.stringify({ salt: "s", nonce: "n" }));
  writeFileSync(join(compDir, "key.json"), JSON.stringify({ xabcdef1: "pi:base" }));
  writeFileSync(
    join(store, "judged", "xabcdef1r1", "t1.json"),
    JSON.stringify({
      arm: "xabcdef1r1",
      task: "t1",
      harness: "a".repeat(64),
      runtime: "pi-durable",
      points: 40,
      total: 50,
      solveUsd: 1,
      delivered: true,
      build: { of: "jobstat-run", usd: 0 },
    }),
  );
  expect(() => scoresOf(store)).toThrow(/corrupt or incomplete comparison terms/u);

  const r18Store = join(home, "outside-r18");
  const compDone = join(r18Store, "comparisons", "done-c1");
  mkdirSync(compDone, { recursive: true });
  const rHashA = "a".repeat(64);
  const rHashB = "b".repeat(64);
  const inHash = "c".repeat(64);
  const bTerms = {
    id: "done-c1",
    confirm: true,
    tasks: ["p1/t1"],
    sides: ["xaaaa11r1", "xbbbb22r1"],
    condition: "pi-durable",
    cap: 200_000,
    rubricHashes: { "p1/t1": rHashA },
    inputHashes: { "p1/t1": inHash },
  };
  writeFileSync(join(compDone, "terms.json"), `${JSON.stringify(bTerms)}\n`);
  writeFileSync(join(compDone, "terms.sha256"), `${hashJsonValue(bTerms)}\n`);
  for (const [side, harness, pts, bOf] of [
    ["xaaaa11r1", "1".repeat(64), 9, "jobstat-run"],
    ["xbbbb22r1", BARE_HARNESS_DIGEST, 4, "base"],
  ] as const) {
    mkdirSync(join(r18Store, "judged", side), { recursive: true });
    mkdirSync(join(r18Store, "judged-meta"), { recursive: true });
    const evalDir = join(r18Store, "dataset", "p1/t1", "eval_result", `eval_${side}__p1__t1`);
    const outDir = join(r18Store, "dataset", "p1/t1", "model_output", `${side}__p1__t1`);
    mkdirSync(evalDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "out.md"), "ok\n");
    const dFile = join(evalDir, "claude-opus-5-5_judge.json");
    writeFileSync(
      dFile,
      JSON.stringify({
        total_score: pts,
        max_score: 10,
        rubrics: [{ index: 0, weight: 10, result: { score: pts, criteria_passed: 1, criteria_count: 1 } }],
      }),
    );
    writeFileSync(
      join(evalDir, "judge-meta.json"),
      JSON.stringify({
        detailsDigest: sha256OfFile(dFile),
        outputDigest: hashJsonValue(treeContent(outDir)),
        rubricHash: rHashA,
        effort: "medium",
        cap: 200_000,
        peeked: [],
        cut: [],
      }),
    );
    writeFileSync(
      join(r18Store, "judged-meta", `${side}.condition.json`),
      JSON.stringify({
        arm: side,
        harness,
        condition: "pi-durable",
        cap: 200_000,
        peer: side === "xaaaa11r1" ? "xbbbb22r1" : "xaaaa11r1",
        rubrics: { "p1/t1": rHashA },
        inputs: { "p1/t1": inHash },
      }),
    );
    writeFileSync(
      join(r18Store, "judged", side, "p1__t1.json"),
      JSON.stringify({
        arm: side,
        task: "p1/t1",
        label: `${side}__p1__t1`,
        harness,
        runtime: "pi-durable",
        points: pts,
        total: 10,
        rubricHash: rHashA,
        solveUsd: 1,
        delivered: true,
        peeked: [],
        cut: [],
        build: { of: bOf, usd: 0 },
      }),
    );
  }
  const addLockedArm = (arm: string, recRubric: string, lockRubric: string, peeked: readonly string[]) => {
    mkdirSync(join(r18Store, "judged", arm), { recursive: true });
    mkdirSync(join(r18Store, "judged-meta"), { recursive: true });
    const evalDir = join(r18Store, "dataset", "p1/t1", "eval_result", `eval_${arm}__p1__t1`);
    const outDir = join(r18Store, "dataset", "p1/t1", "model_output", `${arm}__p1__t1`);
    mkdirSync(evalDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "out.md"), "ok\n");
    const dFile = join(evalDir, "claude-opus-5-5_judge.json");
    writeFileSync(
      dFile,
      JSON.stringify({
        total_score: 6,
        max_score: 10,
        rubrics: [{ index: 0, weight: 10, result: { score: 6, criteria_passed: 1, criteria_count: 1 } }],
      }),
    );
    writeFileSync(
      join(evalDir, "judge-meta.json"),
      JSON.stringify({
        detailsDigest: sha256OfFile(dFile),
        outputDigest: hashJsonValue(treeContent(outDir)),
        rubricHash: recRubric,
        effort: "medium",
        cap: 200_000,
        peeked,
        cut: [],
      }),
    );
    writeFileSync(
      join(r18Store, "judged-meta", `${arm}.condition.json`),
      JSON.stringify({
        arm,
        harness: "3".repeat(64),
        condition: "pi-durable",
        cap: 200_000,
        rubrics: { "p1/t1": lockRubric },
        inputs: { "p1/t1": inHash },
      }),
    );
    writeFileSync(
      join(r18Store, "judged", arm, "p1__t1.json"),
      JSON.stringify({
        arm,
        task: "p1/t1",
        label: `${arm}__p1__t1`,
        harness: "3".repeat(64),
        runtime: "pi-durable",
        points: 6,
        total: 10,
        rubricHash: recRubric,
        solveUsd: 1,
        delivered: true,
        peeked,
        cut: [],
        build: { of: "jobstat-run", usd: 0 },
      }),
    );
  };
  addLockedArm("pi-contradict", rHashA, rHashB, []);
  addLockedArm("pi-peeked", rHashA, rHashA, ["RUBRICS.json"]);
  addLockedArm("pi-clean", rHashA, rHashA, []);
  const loadedR18 = scoresOf(r18Store).map((s) => s.arm);
  expect(loadedR18).toEqual(["pi-clean"]);
  mkdirSync(join(r18Store, "judged", "base-bad-digest"), { recursive: true });
  writeFileSync(
    join(r18Store, "judged", "base-bad-digest", "p1__t1.json"),
    JSON.stringify({
      arm: "base-bad-digest",
      task: "p1/t1",
      label: "base-bad-digest__p1__t1",
      harness: "2".repeat(64),
      runtime: "pi-durable",
      points: 4,
      total: 10,
      solveUsd: 1,
      delivered: true,
      peeked: [],
      build: { of: "base", usd: 0 },
    }),
  );
  expect(scoresOf(r18Store).map((s) => s.arm)).toEqual(["pi-clean"]);
  mkdirSync(join(r18Store, "judged", "starter-bad-native"), { recursive: true });
  writeFileSync(
    join(r18Store, "judged", "starter-bad-native", "p1__t1.json"),
    JSON.stringify({
      arm: "starter-bad-native",
      task: "p1/t1",
      label: "starter-bad-native__p1__t1",
      harness: "9".repeat(64),
      runtime: "pi-durable",
      points: 4,
      total: 10,
      solveUsd: 1,
      delivered: true,
      peeked: [],
      build: { of: "starter", usd: 0 },
    }),
  );
  mkdirSync(join(r18Store, "judged", "base-empty-digest"), { recursive: true });
  writeFileSync(
    join(r18Store, "judged", "base-empty-digest", "p1__t1.json"),
    JSON.stringify({
      arm: "base-empty-digest",
      task: "p1/t1",
      label: "base-empty-digest__p1__t1",
      harness: "",
      runtime: "pi-durable",
      points: 4,
      total: 10,
      solveUsd: 1,
      delivered: true,
      peeked: [],
      build: { of: "base", usd: 0 },
    }),
  );
  expect(scoresOf(r18Store).map((s) => s.arm)).toEqual(["pi-clean"]);
  const baseLineText = outsideLines([], [], "md").join("\n");
  expect(baseLineText).toContain("scored baseline rollouts (including verified terminal zeros)");

  const sharedH = "7".repeat(64);
  const runA = run({
    name: "jobstat-run-a",
    pack: "jobstat",
    promotions: [{ ...promotion(1, sharedH, false), tally: "10-2-0" }],
  });
  const runB = run({
    name: "jobstat-run-b",
    pack: "jobstat",
    promotions: [{ ...promotion(1, sharedH, true), tally: "12-1-0" }],
  });
  const r21Out = outsideLines(
    [
      score("pi-shared", "p1/task1", 35, "jobstat-run-b", {
        harness: sharedH,
        runtime: "pi-durable",
        criteriaPassed: 7,
        criteriaTotal: 10,
        solveUsd: null,
      }),
      score("base-pi-shared", "p1/task1", 35, "base", {
        harness: BARE_HARNESS_DIGEST,
        runtime: "pi-durable",
        criteriaPassed: 7,
        criteriaTotal: 10,
        solveUsd: 1,
      }),
    ],
    [runA, runB],
    "md",
  ).join("\n");
  expect(r21Out).toContain("| 12-1-0 | confirmed |");
  expect(r21Out).toContain("| - | bareSolver |");
  expect(r21Out).toContain("0 of 0 directional confirmed/unconfirmed readings");

  const missingCampOut = outsideLines(
    [
      score("pi-missing-camp", "p1/task1", 35, "missing-campaign", {
        harness: sharedH,
        runtime: "pi-durable",
        criteriaPassed: 7,
        criteriaTotal: 10,
        solveUsd: 1,
      }),
      score("base-pi-missing", "p1/task1", 30, "base", {
        harness: BARE_HARNESS_DIGEST,
        runtime: "pi-durable",
        criteriaPassed: 6,
        criteriaTotal: 10,
        solveUsd: 1,
      }),
    ],
    [runA, runB],
    "md",
  ).join("\n");
  expect(missingCampOut).toContain("| pi-missing-camp | pi-durable | - | no recorded promotion | - | - |");
  expect(missingCampOut).not.toContain("12-1-0");
});
