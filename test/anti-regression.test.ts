import { afterAll, describe, expect, it } from "bun:test";
import {
  bufferCanaryStatus,
  jobBenchOverview,
  matchedActiveComparison,
  provenanceFaults,
  recentSyntheses,
  resolveLocalLog,
  wilsonPct,
  zeroAaBound,
} from "#skills/anti-regression/scripts/checks.ts";
import { canonicalPath, rawLocalLogs } from "#skills/main/logs.ts";
import { loadRuns, runFromEvents } from "#skills/main/runs.ts";
import { BARE_HARNESS_DIGEST, JOBBENCH_CANONICAL_MAX, JOBBENCH_FAIR_TASKS } from "#tools/runs/bench-store.ts";
import { ablationPause } from "#src/campaign/opening.ts";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "#src/meta/filesystem.ts";
import type { JsonObject, JsonValue } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { capturedExecPath, runtimeProcess } from "#src/meta/process.ts";
import { dirname, join, relative } from "#src/meta/path.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import { receipts } from "#tools/runs/receipt.ts";
import { SEED_FILE } from "#tools/runs/registry.ts";
import { baselineBand } from "#tools/wri/regressions.ts";
import { judgedStore, taskKey } from "./helpers/judged-store.ts";
import { lay } from "./helpers/lay.ts";
import { logged } from "./helpers/logged.ts";
import {
  type Campaign,
  harnessOf,
  HEAD,
  MODELS,
  type ProofRun,
  spelled,
  STARTER,
  writeProofRun,
} from "./helpers/proof-run.ts";

const root = mkdtempSync(join(tmpdir(), "ana-anti-regression-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const [OLD, THIRD] = ["b".repeat(40), "c".repeat(40)];
const START = Date.parse("2026-12-10T00:00:00.000Z");
const RECEIPT = { at: new Date(START).toISOString(), commit: HEAD, dirty: false };
const SNAPSHOT = join(import.meta.dir, "../.claude/skills/anti-regression/scripts/snapshot.ts");
const snapshot = async (...args: readonly string[]) => runCaptured([capturedExecPath, SNAPSHOT, ...args]);
async function snapped(...args: readonly string[]): Promise<string> {
  const { exitCode, stdout, stderr } = await snapshot(...args);
  expect(exitCode, stderr).toBe(0);
  return stdout;
}

let openings = 0;
function campaign(dir: string, run: ProofRun = {}): string {
  openings += 1;
  const at = new Date(START + openings * 1000).toISOString();
  return canonicalPath(join(writeProofRun(dir, { at, project: "buffer-fresh", ...run }), "log.jsonl"));
}
const ended = ({ emit }: Campaign): void => emit("campaign.ended", { ending: "stop", why: "test" });
const receiptOf = (log: string, text: string, name = "launch-run-1.json"): void =>
  lay(dirname(log), { [name]: text });

interface Story {
  readonly outcome?: string;
  readonly saturated?: number;
  readonly model?: string;
  readonly recorded?: boolean;
  readonly after?: (campaign: Campaign) => void;
}
const story = (told: Story = {}): Pick<ProofRun, "confirmed" | "model" | "tail"> => ({
  confirmed: 0,
  ...(told.model === undefined ? {} : { model: told.model }),
  tail: (each) => {
    const { outcome = "PF PP", saturated = 0, model = MODELS.claude, recorded = true } = told;
    const { clock, emit, compare, promote } = each;
    clock(1);
    const solver = recorded ? { model, effort: "medium" } : null;
    emit("campaign.setting", { solver, minutes: 30, modelTurns: 50, target: 20, solves: 2 });
    const checkpoint = (minute: number): void => {
      clock(minute);
      emit("build.checkpoint", { session: "b-1", harness: harnessOf(1) });
    };
    checkpoint(25);
    checkpoint(50);
    clock(75);
    const tasks = Object.keys(spelled("v", ""));
    const outcomes = tasks.map((task, i) => [task, i < saturated ? "PP PP" : outcome] as const);
    compare("g-1", [STARTER, harnessOf(1)], Object.fromEntries(outcomes));
    checkpoint(100);
    if (outcome === "PF PP") promote(harnessOf(1), STARTER);
    if (told.after === undefined) {
      clock(120);
      ended(each);
    } else told.after(each);
  },
});
const tied = story({ outcome: "PF PF" });

describe("last-5 WRI syntheses wrapper", () => {
  it("validates real reports.md lane coverage, catches uncovered lanes, empty reports and partly bad receipts, and isolates offline", () => {
    const [wri, runs] = [join(root, "wri"), join(root, "wri-runs")];
    const moved = campaign(join(runs, "buffer-moved-run"));
    const peer = campaign(join(runs, "jobstat-peer-run"), { receipt: { commit: OLD } });
    const partlyBad = campaign(join(runs, "buffer-partial-bad"));
    receiptOf(partlyBad, JSON.stringify({ ...RECEIPT, commit: "not-a-sha" }), "launch-run-2.json");
    expect(recentSyntheses(join(root, "empty-wri"), [], 5)).toEqual([]);

    const table = (head: string, ...rows: string[]): string =>
      [head, head.replaceAll(/[^|]+/gu, " --- "), ...rows].map((row) => `| ${row} |`).join("\n");
    const vetting = table(
      "id | finding | lanes | standing | owner | importance | verdict | fate",
      "vet-1 | Critical supply drop | 1.1 | new | src/campaign | I1 | confirmed | carry",
      "vet-2 | Operator cap review | 2.1 | new | operator | I0 | confirmed | operator",
      "vet-3 | Minor docs nit | 3.1 | new | docs | I3 | confirmed | carry",
      "vet-4 | Fixed in PR | 4.1 | new | src/kernel | I1 | confirmed | repair",
    );
    const reportsOf = (lanes: readonly string[], ids: readonly string[]): string =>
      `${lanes.map((lane) => `- lane ${lane}`).join("\n")}\n\n${table(
        "id | owner | observation | cause | title | seen | decision",
        ...ids.map((id) => `${id} | src/campaign | confirmed | confirmed | Title | r | d`),
      )}`;
    const found = (lane: number, says = "finding, 1 finding"): string =>
      `${String(lane)}: ok, ${says}, at \`l${String(lane)}\``;
    const ids = ["1.1", "2.1", "3.1", "4.1"];
    const days: readonly (readonly [JsonObject, reports: string | null, faults: string[]])[] = [
      [{ log: "/missing/gone-1/log.jsonl" }, null, []],
      [{ log: "/missing/gone-2/log.jsonl" }, null, []],
      [{ log: "/missing/gone-3/log.jsonl" }, "# no lane rows\n", ["no recognisable lane summary rows"]],
      [
        { log: "/missing/gone-4/log.jsonl" },
        reportsOf(
          [found(1, "finding, garbage"), found(2), found(3), "5: missing, no report file, at `l5`"],
          ids,
        ),
        [
          "incomplete lanes: lane 5 (missing)",
          "malformed finding count on lane(s) 1",
          "without an ok lane summary: 1.1, 4.1",
        ],
      ],
      [
        {},
        reportsOf(
          [found(1, "no finding, 0 findings"), found(2), found(3), found(4)],
          ["1.1", "2.1", "3.1", "2.1"],
        ),
        ["lane 4 declares 1 findings", "lane 1 declares 0 findings", "duplicate finding ids: 2.1"],
      ],
      [
        { logs: ["/missing/old/buffer-moved-run/log.jsonl", partlyBad], peers: [peer] },
        reportsOf(
          [1, 2, 3, 4].map((lane) => found(lane)),
          ids,
        ),
        [],
      ],
    ];
    for (const [i, [investigation, reports]] of days.entries()) {
      const day = String(i + 1);
      lay(join(wri, `2026-11-0${day}-run-${day}`), {
        "investigation.json": JSON.stringify(investigation),
        "synthesis.md": i === 1 ? "# Unbound\n" : `# Syn\n\n## Binding constraint\n\nConstraint ${day}.\n`,
        ...(reports === null ? {} : { "vetting.md": vetting, "reports.md": reports }),
      });
    }
    lay(wri, { "2026-11-07-review-only/review-notes.md": "# Review\n" });
    const held = [moved, peer, partlyBad].map((path) => ({ name: path.split("/").at(-2) ?? "", path }));
    const top = recentSyntheses(wri, held, 5);
    expect(top.map(({ vettingState }) => vettingState)).toEqual([
      "valid",
      "invalid",
      "invalid",
      "invalid",
      "unvetted",
    ]);
    for (const [at, one] of top.entries())
      for (const fault of days[5 - at]?.[2] ?? []) expect(one.vetFaults.join(";")).toContain(fault);
    expect(top[0]).toMatchObject({ unresolved: 1, commits: [HEAD.slice(0, 9), OLD.slice(0, 9)] });
    expect(top[0]?.urgent.map(({ id }) => id)).toEqual(["vet-1", "vet-2"]);
    expect(top.map(({ noLogs }) => noLogs)).toEqual([false, true, false, false, false]);
    expect(top[4]?.constraint).toBe("no binding constraint section");
    expect(recentSyntheses(wri, [], 5, true)[0]).toMatchObject({ commits: [], unresolved: 3 });
  });
});

describe("a run read beside another", () => {
  const runs = join(root, "active-runs");
  const log = (name: string, run: ProofRun): string => campaign(join(runs, name), run);
  const commit = (sha: string) => ({ receipt: { commit: sha } });
  const target = log("buffer-v1", story({ outcome: "PF PF", saturated: 3 }));
  const baseline = log("buffer-baseline", {
    ...commit(OLD),
    ...story({
      after: (each) => {
        const { clock, emit, compare, promote } = each;
        clock(115);
        emit("campaign.waited", { for: "provider", ms: 15 * 60_000 });
        clock(130);
        emit("build.started", { session: "b-2", parent: harnessOf(1), model: MODELS.claude, effort: "high" });
        clock(145);
        compare("g-2", [harnessOf(1), harnessOf(2)], spelled("w", "PF PP"));
        clock(170);
        promote(harnessOf(2), harnessOf(1));
        clock(175);
        ended(each);
      },
    }),
  });
  const copy = canonicalPath(join(runs, "buffer-v1-copy/log.jsonl"));
  lay(runs, { "buffer-v1-copy/log.jsonl": readFileSync(target) });
  receiptOf(copy, JSON.stringify(RECEIPT));

  it("compares both at the active hours the shorter one reached", () => {
    const matched = matchedActiveComparison(target, baseline, root);
    expect(matched.comparable).toBe(true);
    expect(matched.horizonHours).toBeCloseTo(2, 2);
    expect(matched.target.active).toBeCloseTo(matched.horizonHours, 5);
    expect(matched.baseline.active).toBeCloseTo(matched.horizonHours, 5);
    expect(matched.saturationDeltaPp).toBeCloseTo(50, 5);
    const short = log("buffer-callgap", {
      confirmed: 0,
      tail: (each) => {
        each.clock(26);
        each.emit("solve.call", { session: "s-gap", tool: "bash" });
        each.clock(50);
        ended(each);
      },
    });
    const gap = matchedActiveComparison(short, baseline, root);
    expect(gap.target.active).toBeCloseTo(50 / 60, 2);
    expect(gap.baseline.active).toBeCloseTo(50 / 60, 2);
    const at = (minute: number): string => new Date(START + minute * 60_000).toISOString();
    const cut = runFromEvents(
      { name: "buffer-cut", path: target },
      [
        logged(at(0), "campaign.opened", { project: "buffer-fresh" }),
        logged(at(20), "solve.call", {}),
        logged(at(40), "campaign.waited", { for: "provider", ms: 15 * 60_000 }),
        logged(at(55), "build.started", {}),
        logged(at(75), "harness.promoted", { harness: harnessOf(1) }),
        logged(at(100), "comparison.started", {}),
        logged(at(70), "harness.promoted", { harness: harnessOf(2) }),
      ],
      root,
      { activeAge: 1.1 },
    );
    expect(cut?.promotions).toHaveLength(1);
    expect(cut?.active).toBeCloseTo(1.1, 4);
  });

  it("names why two runs are not comparable", () => {
    const twoCommits = log("buffer-multicommit", story());
    receiptOf(twoCommits, JSON.stringify({ ...RECEIPT, commit: THIRD }), "launch-run-2.json");
    const unsaid = (name: string, model: string): string =>
      log(name, story({ outcome: "PF PF", model, recorded: false }));
    const truss = { project: "truss-fresh", ...story() };
    for (const [a, b, why] of [
      [twoCommits, baseline, "spans 2 commits"],
      [log("buffer-dirty", { receipt: { dirty: true }, ...story() }), baseline, "dirty or unverified"],
      [log("buffer-noreceipt", { receipt: null, ...story() }), baseline, "no launch receipts"],
      [
        log("buffer-conflict-a", truss),
        log("buffer-conflict-b", { ...truss, ...commit(OLD) }),
        'name domain "buffer" differs from opening project "truss-fresh"',
      ],
      [
        unsaid("buffer-null-opus", MODELS.claude),
        unsaid("buffer-null-sonnet", "claude/claude-sonnet-5"),
        "setting differs",
      ],
      [
        log("buffer-codex", story({ outcome: "PF PF", model: MODELS["openai-codex"] })),
        baseline,
        "solver family differs",
      ],
    ] as const)
      expect(matchedActiveComparison(a, b, root).ineligibleReasons.join(";")).toContain(why);
    expect(() => matchedActiveComparison(target, copy, root)).toThrow("two independent campaigns");
  });

  it("refuses a receipt or a log that lies elsewhere, two logs of one name, and a receipt without a time", async () => {
    const escaped = campaign(join(root, "escaped-receipt"), { receipt: null });
    lay(root, { "outside-receipt.json": JSON.stringify(RECEIPT) });
    symlinkSync(join(root, "outside-receipt.json"), join(dirname(escaped), "launch-run-1.json"));
    expect(() => receipts(escaped)).toThrow("escapes");

    const twice = join(root, "dup-offline");
    for (const host of ["host-a", "host-b"]) campaign(join(twice, host, "dup-run"), tied);
    lay(twice, { "sym-file-run": null, "sym-ana/.ana": null });
    symlinkSync(dirname(target), join(twice, "sym-escape"));
    symlinkSync(target, join(twice, "sym-file-run/log.jsonl"));
    symlinkSync(runs, join(twice, "sym-ana/.ana/d2"));
    const held = rawLocalLogs(twice, root);
    expect(held.map(({ name }) => name)).toEqual(["dup-run", "dup-run"]);
    const loaded = await loadRuns({ home: twice, since: "", repo: root, localOnly: true }, "unpriced");
    expect(loaded.runs).toHaveLength(2);
    expect(() => resolveLocalLog("dup-run", held, twice)).toThrow("matched 2 exact logs");
    expect(() => resolveLocalLog(target, held, twice)).toThrow("lies outside --runs root");

    const timeless = campaign(join(root, "no-at-receipt"), { receipt: null });
    for (const at of [undefined, "2026-02-30T01:00:00.000Z", "0"]) {
      receiptOf(timeless, JSON.stringify({ ...RECEIPT, at }));
      expect(provenanceFaults("run", timeless)).toEqual(["run has invalid receipt timestamp"]);
    }
    const opening = logged(RECEIPT.at, "campaign.opened", { project: "buffer-fresh" });
    const read = runFromEvents({ name: "no-at", path: timeless }, [opening], root);
    expect(Number.isFinite(read?.launched)).toBe(true);
  });

  it("counts one campaign once in the transfer section, whatever copies or seeded runs are named beside it", async () => {
    const since = ["--runs", runs, "--since", "2026-12-01"];
    lay(runs, {
      "README.txt": "an ordinary file\n",
      "buffer-discovered-empty/log.jsonl": "",
      "buffer-corrupt/log.jsonl": "{broken json\n",
      "buffer-baseline-stale/log.jsonl": `${readFileSync(baseline, "utf8").split("\n").slice(0, 15).join("\n")}\n`,
    });
    log("buffer-v1-older", { at: "2026-11-01T00:00:00.000Z", ...story() });
    const seeded = log("buffer-seeded", { ...story(), settle: (at) => receiptOf(at, "{}", SEED_FILE) });
    const twoCommits = log("buffer-two-commits", story());
    receiptOf(twoCommits, JSON.stringify({ ...RECEIPT, commit: THIRD }), "launch-run-2.json");
    const stale = join(runs, "buffer-baseline-stale/log.jsonl");
    receiptOf(stale, JSON.stringify({ ...RECEIPT, commit: OLD }));
    const { runs: all, skipped } = await loadRuns(
      { home: runs, since: "", repo: root, localOnly: true },
      "unpriced",
    );
    for (const name of ["buffer-corrupt", "buffer-discovered-empty"])
      expect(skipped.some((one) => one.includes(name))).toBe(true);
    const beside = relative(runtimeProcess.cwd(), target);
    const [plain, ...others] = await Promise.all([
      snapped(...since, "--baseline", baseline, "--log", "buffer-v1", "--log", beside, "--log", copy),
      snapped(...since, "--baseline", baseline, "--log", beside, "--log", seeded),
      snapped(...since, "--log", stale),
    ]);
    expect(plain.split("### Matched active-hour comparison")).toHaveLength(2);
    const transfer = (said: string) => said.split("## C. Transfer")[1]?.split("## D. Decisions")[0] ?? "";
    expect(others.map(transfer)).toEqual([transfer(plain), transfer(plain)]);
    for (const wanted of [
      "Deduplicated 2 physical copy(ies)",
      "Excluded from measured transfer aggregates",
      "buffer-two-commits",
      "incomplete — 2 skipped",
      `| ${String(all.length - 2)} | 0/`,
    ])
      expect(transfer(plain)).toContain(wanted);
  });

  it("states a share with its interval, and no false step in n controls with its bound", () => {
    expect([wilsonPct(8, 10), zeroAaBound(700), zeroAaBound(4000)]).toEqual([
      "80.0% [49–94%]",
      "0/700 (<= 0.5%)",
      "0/4000 (< 0.1%)",
    ]);
  });
});

describe("JobBench canonical 8-task completeness, bounds, and Student-t band", () => {
  const TASKS = [...JOBBENCH_CANONICAL_MAX];
  const [BIO, STATS, FIRST, SUPPLY] = [
    "biostatisticians/task2",
    "statisticians/task2",
    "statisticians/task1",
    "supply_chain_managers/task2",
  ];
  type Patch = Readonly<Record<string, JsonValue | undefined>>;

  it("leaves every faulty arm out of the pairs and the band, and sums the pairs that stand", () => {
    const { store, put, withholds } = judgedStore(join(root, "bench-store"));
    const NATIVE = { runtime: "pi-durable", solveUsd: 1.5, judgeUsd: 10, seconds: 100 };
    const arm = (
      name: string,
      sum: number,
      points: Readonly<Record<string, number>> = {},
      patch: (task: string) => Patch = () => ({}),
      tasks: readonly (readonly [string, number])[] = TASKS,
    ): void => {
      const rest = TASKS.filter(([task]) => task !== FIRST).reduce(
        (s, [task]) => s + (points[task] ?? 35),
        0,
      );
      for (const [task, total] of tasks) {
        const own = points[task] ?? (task === FIRST ? sum - rest : 35);
        put(name, task, { ...NATIVE, points: own, total, ...patch(task) });
      }
    };
    const bare = [282, 286, 290, 294, 296, 298, 300, 302, 304, 306, 308, 290];
    arm("pi-arm1", 312, {}, (task) => (task === BIO ? { cut: ["report.md"] } : {}));
    arm("base-pi-arm1", 282);
    for (const [i, sum] of bare.slice(1).entries())
      arm(`base-extra-${String(i)}`, sum, { [BIO]: 0, [SUPPLY]: 40 });
    withholds(
      "x999999r1",
      TASKS.map(([task]) => task),
    );
    arm("x999999r1", 310, {}, () => ({ harness: BARE_HARNESS_DIGEST, build: { of: "base", usd: 0 } }));

    arm("base-oob-score", 290, { [BIO]: 900 });
    arm("base-short", 290, {}, undefined, TASKS.slice(0, 7));
    put("base-short", BIO, { ...NATIVE, total: 58 }, `${taskKey(BIO)}_7`);
    arm("base-bad-max", 290, {}, (task) => (task === BIO ? { total: 99 } : {}));
    arm("base-extra-task", 290, {}, undefined, [...TASKS, ["extra/task9", 40]]);
    const other = "b".repeat(64);
    const invalid: Readonly<Record<string, Patch>> = {
      "base-negative-solve": { solveUsd: -1 },
      "base-text-judge": { judgeUsd: "1" },
      "base-negative-build": { build: { of: "base", usd: -1 } },
      "base-missing-origin": { build: { usd: 0 } },
      "base-bad-label": { label: "other" },
      "base-wrong-origin": { build: { of: "starter", usd: 0 } },
      "control-substituted": { build: { of: "base", usd: 0 } },
      "bare-wrong-origin": { build: { of: "starter", usd: 0 } },
      base: { build: { of: "starter", usd: 0 } },
      "base-ported": { portableHarness: other },
      "base-substituted": { harness: other, portableHarness: BARE_HARNESS_DIGEST },
    };
    for (const [name, patch] of Object.entries(invalid)) arm(name, 290, {}, () => patch);
    const paired: Readonly<Record<string, readonly [only: string | null, Patch]>> = {
      "pi-undeliv": [STATS, { delivered: false }],
      "pi-peek": [STATS, { peeked: ["leak"] }],
      "pi-nocut": [STATS, { cut: undefined }],
      "pi-baddigest": [null, { harness: "not-a-hex" }],
      "pi-mixeddigest": [STATS, { harness: other }],
      "pi-omit-deliv": [STATS, { delivered: undefined }],
      "pi-omit-peek": [STATS, { peeked: undefined }],
      "pi-mixed-rt": [FIRST, { judgeEffort: "low" }],
      "pi-fakert": [null, { runtime: "pi-durable-fake" }],
    };
    for (const [name, [only, patch]] of Object.entries(paired)) {
      const patched = (task: string): Patch => (only === null || task === only ? patch : {});
      arm(name, 300, {}, patched);
      arm(`base-${name}`, 290, {}, name === "pi-fakert" ? patched : undefined);
    }

    const { strata, excluded } = jobBenchOverview(store);
    const [stratum] = strata;
    expect(stratum?.rows).toMatchObject([
      {
        arm: "pi-arm1",
        pairUsd: 8 * 2 * (1.5 + 10),
        all: { built: 312, base: 282, max: 518 },
        fair: { built: 175, base: 175, max: 296 },
        uncut: { built: 140, base: 140, max: 238 },
        first: { built: 67, base: 37, max: 116 },
        outside: { built: 70, base: 70, max: 106 },
      },
    ]);
    expect(JOBBENCH_FAIR_TASKS).toHaveLength(5);
    const pool = [...bare, ...Array.from({ length: 8 }, () => 290)];
    expect(stratum?.bareCount).toBe(pool.length);
    expect(stratum?.bareLowerBound).toBeCloseTo(baselineBand(pool).lower ?? 0, 4);
    const left = stratum?.excluded.map((one) => one.split(" (")[0]) ?? [];
    const faulty = [
      "base-oob-score",
      "base-short",
      "base-bad-max",
      "base-extra-task",
      ...Object.keys(invalid),
      ...Object.keys(paired).slice(0, 7),
    ];
    expect(faulty.filter((name) => !left.includes(name))).toEqual([]);
    for (const said of [
      "x999999r1 (blind confirmation withheld)",
      "pi-mixed-rt (mixed runtime/judge)",
      "pi-fakert (non-native pi-durable-fake)",
    ])
      expect(excluded).toContain(said);
  });

  it("widens a band of k rollouts by Student's t for one more", () => {
    for (const [k, t] of [
      [2, 3.0777],
      [3, 1.8856],
      [12, 1.3634],
      [31, 1.3104],
      [35, 1.307],
    ] as const) {
      const { sd, halfWidth } = baselineBand(Array.from({ length: k }, (_, i) => 280 + i));
      expect((halfWidth ?? 0) / ((sd ?? 0) * Math.sqrt(1 + 1 / k))).toBeCloseTo(t, 4);
    }
    expect(baselineBand([280, 300])).toMatchObject({ mean: 290, sd: Math.sqrt(200), range: [280, 300] });
  });
});

describe("the Buffer canary of a release", () => {
  const dir = join(root, "canary-runs");
  const canary = (name: string, run: ProofRun = {}, text?: Readonly<Record<string, string>>) => {
    const path = campaign(join(dir, name), { tail: ended, ...run });
    lay(dirname(path), text ?? {});
    return { name, path };
  };
  const paused: ProofRun = story({
    outcome: "PF PF",
    after: ({ recorded, compare, emit }) => {
      compare("g-2", [STARTER, harnessOf(4)], spelled("w", "PF PF"));
      const why = ablationPause(recorded);
      if (why === null) throw new Error("two candidate comparisons reach no ablation pause");
      emit("campaign.word", { word: "pause", after: "ablation", why });
    },
  });
  const clean = canary("buffer-claude-clean", paused);
  const codex = canary("buffer-codex-clean", { family: "openai-codex" });
  const stale = canary("buffer-stale", { receipt: { commit: OLD } });
  const broken = {
    "buffer-bad-receipt": canary("buffer-bad-receipt", {}, { "launch-run-1.json": "{not json\n" }),
    "buffer-missing-commit": canary("buffer-missing-commit", {}, { "launch-run-1.json": '{"dirty":false}' }),
    "buffer-corrupt-proof": canary("buffer-corrupt-proof", {}, { "log.jsonl": "{corrupt jsonl\n" }),
  };
  const okOf = (list: readonly { name: string; path: string }[]) =>
    Object.fromEntries(bufferCanaryStatus(HEAD, list).lines.map(({ family, ok }) => [family, ok]));

  it("is a settled, unbroken Buffer run at the release's commit, one for each family", () => {
    const refused = [
      stale,
      ...Object.values(broken),
      canary("buffer-spoof", { project: "truss-fresh" }),
      canary("truss-run", { project: "truss-fresh" }),
      canary("buffer-unsettled", { tail: () => undefined }),
      canary("buffer-unscored", { confirmed: 0 }),
    ];
    for (const one of refused) expect(okOf([one]).claude, one.name).toBe(false);
    const seedDir = (data: JsonObject) => ({ ...data, seedDir: "/public/examiner" });
    expect(okOf([canary("buffer-public-seed", { edits: { "campaign.opened": seedDir } })]).claude).toBe(true);
    expect(okOf([canary("renamed-run", paused)]).claude).toBe(true);
    expect(okOf([...refused, clean])).toEqual({ claude: true, "openai-codex": false });
    const { selectedLines } = bufferCanaryStatus(
      HEAD,
      [],
      [stale, refused[1] ?? stale].map(({ path }) => path),
    );
    expect(selectedLines.map((line) => line.split(":")[0])).toEqual([
      "selected-canary-rejected · buffer-stale",
      "selected-canary-rejected · buffer-bad-receipt",
    ]);
    const agy = canary("buffer-agy-clean", { family: "antigravity" });
    expect(Object.entries(okOf([clean, codex, agy]))).toEqual([
      ["claude", true],
      ["openai-codex", true],
      ["antigravity", true],
    ]);
  });

  it("is reported by the snapshot beside each proof's fault, and nothing is written", async () => {
    lay(dir, { "a-symlink-clean/launch-run-1.json": JSON.stringify(RECEIPT) });
    const linked = join(dir, "a-symlink-clean/log.jsonl");
    symlinkSync(clean.path, linked);
    const held = (): string[] =>
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .map((one) => join(one.parentPath, one.name))
        .toSorted()
        .map((path) => (path.includes("json") ? `${path}:${readFileSync(path, "utf8")}` : path));
    const before = held();
    const proofs = [...Object.keys(broken), linked, codex.name].flatMap((one) => ["--proof", one]);
    const said = await snapped(
      ...`--since 2026-12-01 --tag v0.16.1 --head ${HEAD.toUpperCase()}`.split(" "),
      ...`--log ${clean.name} --baseline ${stale.name}`.split(" "),
      "--runs",
      dir,
      "--log",
      linked,
      ...proofs,
    );
    for (const wanted of [
      "ok · release-proof · openai-codex (openai-codex/gpt-6.3-astra",
      "selected-canary-rejected · a-symlink-clean: log.jsonl resolves outside its run directory",
      "buffer-bad-receipt/log.jsonl: malformed proof data",
      "buffer-missing-commit/log.jsonl: launch commits are not stack top",
      "buffer-corrupt-proof/log.jsonl: malformed proof data",
      "ok · selected Buffer canary (claude)",
    ])
      expect(said).toContain(wanted);
    expect(held()).toEqual(before);
  });

  it("refuses a remote host and every incomplete or malformed command line", async () => {
    lay(dir, { "buffer-empty-disc/log.jsonl": "" });
    const refused: readonly (readonly string[])[] = [
      ["--head", "", "--tag", ""],
      ["--log", ""],
      ["--domain", ""],
      ["--waive-proof", "reason", "--head", HEAD, "--tag", "v0.16.1"],
      ["--since", ""],
      ["--tag", "v0.16.1"],
      ["--head", "nonexistent-ref-xyz"],
      ["--since", "2026-02-30"],
      ["--baseline", stale.path],
      ["--head", HEAD, "--proof", clean.path],
      ["--runs", dir, "--log", "buffer-empty-disc", "--baseline", stale.name],
      ["--last", "0"],
    ];
    const [help, remote, ...ran] = await Promise.all(
      [["--help"], ["--host", "remote-box"], ...refused].map((args) => snapshot(...args)),
    );
    expect([help?.exitCode, help?.stdout.includes("--host")]).toEqual([0, false]);
    expect(remote?.exitCode).toBe(2);
    expect(remote?.stderr).toContain("--host is refused on local-only commands");
    expect(refused.filter((_, i) => ran[i]?.exitCode === 0)).toEqual([]);
  });
});
