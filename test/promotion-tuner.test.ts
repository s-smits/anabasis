import { settingId } from "../src/kernel/solves.ts";
import { expect, it } from "bun:test";
import { campaignLogs } from "#skills/main/logs.ts";
import { loadTree, type Tree, treeMechanism } from "#skills/promotion-tuner/scripts/panel.ts";
import { paired, swapped, type Task } from "#skills/promotion-tuner/scripts/record.ts";
import { campaignLines, emptyTotals, epochLines } from "#skills/promotion-tuner/scripts/replay.ts";
import { type Paired, scored } from "../src/kernel/compare.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { conditionOf } from "./helpers/logged-round.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
import { execTextSync } from "./helpers/bun-spawn-sync.ts";
import { lay } from "./helpers/lay.ts";
import { logged } from "./helpers/logged.ts";

const ROOT = resolve(import.meta.dir, "..");
const CHEAP: Paired[] = Array.from({ length: 6 }, (_, at) => ({
  task: `v${String(at)}`,
  old: [true, true],
  fresh: [true, true],
  used: { old: [{ billed: 2 }, { billed: 2 }], fresh: [{ billed: 1 }, { billed: 1 }] },
}));

interface Record {
  readonly before?: readonly LogEvent[];
  readonly promoted?: boolean;
  readonly aa?: readonly Paired[];
}

function replay(
  tree: Tree,
  pairs: readonly Paired[],
  { before = [], promoted = true, aa = pairs }: Record = {},
) {
  const frontier: JsonObject = { ...scored(pairs), of: pairs.map(({ task }) => task) };
  const events: LogEvent[] = [
    ...before,
    logged("2026-10-26T00:00:00.000Z", "comparison.reported", {
      session: "g-1",
      old: "reference",
      fresh: "candidate",
      setting: "s",
      solves: 4,
      versions: pairs.map(({ task }) => task),
      frontier,
      retained: "unmeasured",
      scored: scored(pairs),
      level: 0.02,
      reading: "step",
      points: { validity: 0, objective: 0, bill: 600 },
    }),
    ...(promoted
      ? [
          logged("2026-10-26T00:01:00.000Z", "harness.promoted" as const, {
            from: "reference",
            harness: "candidate",
          }),
        ]
      : []),
  ];
  const totals = emptyTotals();
  campaignLines(
    {
      ...tree,
      read: () => events,
      pairsReported: () => [...pairs],
      pairsOf: () => [...aa],
      releaseControls: undefined,
    },
    { name: "recorded", path: "unused" },
    totals,
  );
  return totals;
}

it("promotes and diagnoses A/A steps by the tree's own rule", async () => {
  const tree = await loadTree(ROOT);
  for (const [pairs, steps] of [
    [CHEAP, 0],
    [CHEAP.map((pair) => ({ ...pair, old: [false, false] })), 1],
  ] as const) {
    const totals = replay(tree, pairs);
    expect([totals.rightful + totals.doubted, totals.dropped, totals.aaSteps]).toEqual([
      steps,
      1 - steps,
      steps,
    ]);
  }
});

it("counts an A/A false step one-sided, as a promotion reads, over the A/As that could read one", async () => {
  const tree = await loadTree(ROOT);
  const lean = (fresh: boolean) =>
    CHEAP.map((pair) => ({ ...pair, old: [!fresh, !fresh], fresh: [fresh, fresh] }));
  const read = (aa: readonly Paired[]) => {
    const { controls, powered, aaSteps } = replay(tree, CHEAP, { aa });
    return [controls, powered, aaSteps];
  };
  expect([read(lean(true)), read(lean(false)), read(CHEAP.slice(0, 2))]).toEqual([
    [1, 1, 1],
    [1, 1, 0],
    [1, 0, 0],
  ]);
});

it("reads a starter read's step as no promotion, though the new side won every task", async () => {
  const tree = await loadTree(ROOT);
  const won = CHEAP.map((pair) => ({ ...pair, old: [false, false] }));
  const started = (starter: string): LogEvent =>
    logged("2026-10-25T23:59:00.000Z", "comparison.started", {
      session: "g-1",
      old: "reference",
      fresh: "candidate",
      starter,
    });
  const added = (starter: string) => replay(tree, won, { before: [started(starter)], promoted: false }).added;
  expect([added("candidate"), added("elsewhere")]).toEqual([0, 1]);
});

it("credits a won task to the measure that carried it, the bill where a tree before 2 November scored one", async () => {
  const own = await loadTree(ROOT);
  const tree: Tree = {
    ...own,
    weights: { ...own.weights, bill: 0.1 },
    points: (pair) => ({ ...own.points(pair), bill: pair.task === "rescued" ? 350 : 0 }),
  };
  const rescued: Paired = {
    task: "rescued",
    old: [true, true, true, true],
    fresh: [true, true, true, true],
    objective: { direction: "lower", old: [1000, 1000, 1000, 1000], fresh: [1200, 1200, 1200, 1200] },
    used: {
      old: Array.from({ length: 4 }, () => ({ billed: 2 })),
      fresh: Array.from({ length: 4 }, () => ({ billed: 1 })),
    },
  };
  const { validity, objective, bill } = tree.points(rescued);
  expect([validity + objective + bill, validity + objective, validity].map(Math.sign)).toEqual([1, -1, 0]);
  expect(own.points(rescued).bill).toBe(0);
  const won: Paired[] = CHEAP.map(({ task }) => ({
    task,
    old: [false, false, false, false],
    fresh: [true, true, true, true],
  }));
  const totals = replay(tree, [...won, rescued]);
  expect(totals.rightful + totals.doubted).toBe(1);
  expect(totals.wonBy).toEqual({ validity: 6, objective: 0, bill: 1 });
});

it("uses a candidate tree's own stepOf without requiring a isSignificant export", async () => {
  const home = mkdtempSync(join(tmpdir(), "ana-tuner-tree-"));
  try {
    const won = CHEAP.map((pair) => ({ ...pair, old: [false, false] }));
    for (const [rule, steps] of [
      ['() => "no-step"', 0],
      ['(report, level) => real.wilcoxonP(report.frontier.differences) <= level ? "step" : "no-step"', 1],
    ] as const) {
      const tree = mkdtempSync(join(home, "tree-"));
      mkdirSync(join(tree, "src", "kernel"), { recursive: true });
      for (const file of ["log.ts", "reports.ts", "meter.ts", "trace.ts"]) {
        writeFileSync(
          join(tree, "src", "kernel", file),
          `export * from "${join(ROOT, "src", "kernel", file)}";\n`,
        );
      }
      writeFileSync(
        join(tree, "src", "kernel", "compare.ts"),
        `import * as real from "${join(ROOT, "src", "kernel", "compare.ts")}";\n` +
          "export const { wilcoxonP, splitMirroredAA, pointsOf } = real;\n" +
          `export const stepOf = ${rule};\n`,
      );
      execTextSync("git", ["-C", tree, "init", "-q"]);
      execTextSync("git", [
        "-C",
        tree,
        "-c",
        "user.email=t@t",
        "-c",
        "user.name=t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "t",
      ]);
      const totals = replay(await loadTree(tree), won);
      expect(totals.rightful + totals.doubted).toBe(steps);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("loads a pre-rename worktree exporting readsStep without isSignificant", async () => {
  const home = mkdtempSync(join(tmpdir(), "ana-tuner-legacy-"));
  try {
    const won = CHEAP.map((pair) => ({ ...pair, old: [false, false] }));
    const tree = mkdtempSync(join(home, "tree-"));
    mkdirSync(join(tree, "src", "kernel"), { recursive: true });
    for (const file of ["log.ts", "reports.ts", "meter.ts", "trace.ts"]) {
      writeFileSync(
        join(tree, "src", "kernel", file),
        `export * from "${join(ROOT, "src", "kernel", file)}";\n`,
      );
    }
    writeFileSync(
      join(tree, "src", "kernel", "compare.ts"),
      `import * as real from "${join(ROOT, "src", "kernel", "compare.ts")}";\n` +
        "export const { wilcoxonP, pointsOf } = real;\n" +
        "export const pairsOf = (events, versions, sides, solves) => real.splitMirroredAA(events, versions, { ...sides, harness: sides.old }, solves);\n" +
        "export const readsStep = real.isSignificant;\n",
    );
    execTextSync("git", ["-C", tree, "init", "-q"]);
    execTextSync("git", [
      "-C",
      tree,
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "t",
    ]);
    const loaded = await loadTree(tree);
    expect(loaded.releaseControls).toBeUndefined();
    const totals = replay(loaded, won);
    expect(totals.rightful + totals.doubted).toBe(1);
    expect(replay(loaded, CHEAP).dropped).toBe(1);
    const unavailable = execTextSync(process.execPath, [
      join(ROOT, ".claude", "skills", "promotion-tuner", "scripts", "replay.ts"),
      "--tree",
      tree,
      "--logs",
      home,
      "--since",
      "2020-01-01",
      "--totals",
    ]);
    expect(unavailable).toContain("A/A controls (release fold) unavailable on this tree");

    lay(tree, {
      "src/campaign/climb.ts":
        "export const climbReportData = () => ({ controls: [{ able: true, step: true, level: 2 }] });\n",
    });
    const badTree = await loadTree(tree);
    expect(() => badTree.releaseControls?.([])).toThrow("malformed A/A control");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("attributes judged pair, draft-audit, and unfinished referee turns without charging builder", async () => {
  const tree = await loadTree(ROOT);
  const turn = (at: string, reader: string, total: number): LogEvent =>
    logged(at, "referee.turn", { reader, turn: 1, usage: { input: 0, output: 0, cost: { total } } });
  const events: LogEvent[] = [
    logged("2026-11-26T00:00:00.000Z", "draft.started", { session: "d-1" }),
    turn("2026-11-26T00:02:00.000Z", "r-d", 3),
    logged("2026-11-26T00:05:00.000Z", "referee.draft", { session: "d-1", reader: "r-d", billed: 3 }),
    turn("2026-11-26T00:05:30.000Z", "draft-d-1-2", 4),
    logged("2026-11-26T00:06:00.000Z", "draft.finished", { session: "d-1", billed: 2 }),
    logged("2026-11-26T00:10:00.000Z", "comparison.started", { session: "g-1" }),
    turn("2026-11-26T00:15:00.000Z", "j-1:report:ab", 12),
    logged("2026-11-26T00:20:00.000Z", "referee.pair", {
      comparison: "g-1",
      reader: "j-1",
      readers: ["j-1:report:ab"],
      billed: 12,
    }),
    turn("2026-11-26T00:22:00.000Z", "judge-open:holistic:ab", 6),
    turn("2026-11-26T00:23:00.000Z", "reader-open", 1.5),
    logged("2026-11-26T00:25:00.000Z", "comparison.reported", { session: "g-1" }),
    logged("2026-11-26T00:26:00.000Z", "harness.promoted", { from: "a", harness: "b" }),
  ];
  const { lines } = epochLines(tree, events, [events.length - 1]);
  expect(lines.find((line) => line.includes("Examiner"))).toContain("$9.00");
  expect(lines.find((line) => line.includes("comparisons"))).toContain("$18.00");
  expect(lines.find((line) => line.includes("Builder alone"))).toContain("$0.00");
  expect(lines.find((line) => line.includes("Builder alone"))).toContain("unattributed referee $1.50");
});

it("scores judged unit-scale tasks through treeMechanism and reconciles via replay --try", async () => {
  const tree = await loadTree(ROOT);
  const mechanism = treeMechanism(tree, "tree");
  const judgedTask: Task = {
    task: "t-j",
    family: "fam",
    direction: "higher",
    scale: "unit",
    judged: {
      weights: { code: 1, judge: 1 },
      votes: [
        { fresh: 0, old: 0, judge: 1, holistic: 1 },
        { fresh: 1, old: 1, judge: 1, holistic: 0.5 },
      ],
    },
    retained: false,
    old: [
      { valid: true, measure: 0.5, billed: 1, turns: 5, seconds: 10 },
      { valid: true, measure: 0.5, billed: 1, turns: 5, seconds: 10 },
    ],
    fresh: [
      { valid: true, measure: 0.5, billed: 1, turns: 5, seconds: 10 },
      { valid: true, measure: 0.5, billed: 1, turns: 5, seconds: 10 },
    ],
  };
  const points = tree.points(paired(judgedTask));
  expect(mechanism.score(judgedTask)).toBe(Math.round(points.validity + points.objective + points.bill));
  expect(mechanism.score(judgedTask)).toBeGreaterThan(0);
  const logsDir = mkdtempSync(join(tmpdir(), "ana-tuner-panel-"));
  try {
    lay(logsDir, {
      "empty-run/log.jsonl": `${JSON.stringify(logged("2026-11-25T00:00:00.000Z", "campaign.opened", { judged: true }))}\n`,
    });
    const out = execTextSync(process.execPath, [
      join(ROOT, ".claude/skills/promotion-tuner/scripts/replay.ts"),
      "--logs",
      logsDir,
      "--from",
      "2026-11-01",
      "--try",
      "test=flip",
    ]);
    expect(out).toContain("0 tasks, 0 differ");
    expect(out).toContain("test=flip");
    lay(logsDir, { "sim-one/log.jsonl": "{}\n" });
    const named = async (names: readonly string[]) =>
      (await campaignLogs(logsDir, names, "")).map(({ name }) => name);
    expect([await named([]), await named(["sim-one"])]).toEqual([["empty-run"], ["sim-one"]]);
    await expect(named(["empty-run", "empty"])).rejects.toThrow(
      "no campaign is named empty: give the whole name",
    );
  } finally {
    rmSync(logsDir, { recursive: true, force: true });
  }
});

it("honours recorded test=sign and screened flags when replaying comparisons and A/A controls", async () => {
  const tree = await loadTree(ROOT);
  const splitPairs: Paired[] = [
    ...Array.from({ length: 6 }, (_, at) => ({
      task: `win-${String(at)}`,
      old: [false, false],
      fresh: [true, true],
    })),
    ...Array.from({ length: 2 }, (_, at) => ({
      task: `loss-${String(at)}`,
      old: [true, true],
      fresh: [true, true],
      objective: { direction: "higher" as const, scale: "unit" as const, old: [0.5, 0.5], fresh: [0.4, 0.4] },
    })),
  ];
  const signStart: LogEvent = logged("2026-10-25T23:59:00.000Z", "comparison.started", {
    session: "g-1",
    old: "reference",
    fresh: "candidate",
    test: "sign",
  });
  const baseEvents: LogEvent[] = [
    signStart,
    logged("2026-10-26T00:00:00.000Z", "comparison.reported", {
      session: "g-1",
      old: "reference",
      fresh: "candidate",
      setting: "s",
      solves: 4,
      versions: splitPairs.map(({ task }) => task),
      frontier: { ...scored(splitPairs, "sign"), of: splitPairs.map(({ task }) => task) },
      retained: "unmeasured",
      scored: scored(splitPairs, "sign"),
      level: 0.02,
      reading: "no-step",
      screened: true,
      points: { validity: 6000, objective: -200 },
    }),
  ];
  const signTotals = emptyTotals();
  const signLines = campaignLines(
    { ...tree, read: () => baseEvents, pairsReported: () => [...splitPairs], pairsOf: () => [...splitPairs] },
    { name: "sign-run", path: "unused" },
    signTotals,
  );
  expect([signTotals.added, signTotals.toStep, signTotals.fromStep, signTotals.aaSteps]).toEqual([
    0, 0, 0, 0,
  ]);
  expect(signLines.join("\n")).toContain("[sign, screened]");
  const wilcoxonTotals = replay(tree, splitPairs, { promoted: false });
  expect([wilcoxonTotals.added, wilcoxonTotals.aaSteps]).toEqual([1, 1]);
});

it("counts both reference-only replay A/A and release-fold starter splits", async () => {
  const tree = await loadTree(ROOT);
  const at = "2026-10-26T00:00:00.000Z";
  const versions = Array.from({ length: 6 }, (_, i) => `v${String(i)}`);
  const events: LogEvent[] = [
    ...versions.flatMap((version): LogEvent[] => [
      logged(at, "task.proposed", { version, family: `f-${version}` }),
      logged(at, "task.gate", { version, outcome: "passed", gate: 1 }),
    ]),
    logged(at, "comparison.started", {
      session: "g-1",
      old: "promoted",
      fresh: "starter",
      starter: "starter",
      tasks: versions,
    }),
    ...versions.flatMap((version, idx): LogEvent[] =>
      ["promoted", "starter"].flatMap((harness): LogEvent[] => {
        const condObj = conditionOf(version, harness);
        const cond = hashJsonValue(condObj);
        return [
          logged(at, "condition.recorded", { id: cond, condition: requireJsonValue(condObj) }),
          ...[0, 1].flatMap((rollout): LogEvent[] => {
            const solve = `s-${harness}-${String(idx)}-${String(rollout)}`;
            const valid = harness === "promoted" ? true : rollout === idx % 2;
            return [
              logged(at, "solve.started", {
                solve,
                task: version,
                harness,
                condition: cond,
                comparison: "g-1",
              }),
              logged(at, "solve.finished", {
                solve,
                ending: valid ? { outcome: "pass" } : { outcome: "fail", kind: "no-answer" },
              }),
              logged(at, "verdict", { solve, task: version, harness, valid }),
            ];
          }),
        ];
      }),
    ),
    logged(at, "comparison.reported", {
      session: "g-1",
      old: "promoted",
      fresh: "starter",
      starter: "starter",
      setting: settingId(conditionOf("v0", "promoted")),
      solves: 2,
      versions,
      frontier: { of: versions, differences: [0, 0, 0, 0, 0, 0] },
      retained: "unmeasured",
      scored: { differences: [0, 0, 0, 0, 0, 0], wins: 0, losses: 0, ties: 6, p: 1 },
      noise: { differences: [0, 0, 0, 0, 0, 0], flips: 0 },
      level: 0.02,
      reading: "no-step",
      points: { validity: 0, objective: 0 },
    }),
  ];
  const totals = emptyTotals();
  campaignLines({ ...tree, read: () => events }, { name: "starter-aa", path: "unused" }, totals);
  expect([
    totals.controls,
    totals.powered,
    totals.aaSteps,
    totals.releaseControls,
    totals.releasePowered,
    totals.releaseSteps,
  ]).toEqual([1, 0, 0, 1, 1, 0]);
});

it("enforces the sign-test material regression veto on judged comparisons and A/A controls in replay", async () => {
  const tree = await loadTree(ROOT);
  const judgedPairs: Paired[] = [
    ...Array.from({ length: 16 }, (_, at) => ({
      task: `jw-${String(at)}`,
      old: [true, true],
      fresh: [true, true],
      objective: { direction: "higher" as const, scale: "unit" as const, old: [0.8, 0.8], fresh: [0.8, 0.8] },
      judged: {
        weights: { code: 1, judge: 1 },
        votes: [
          { fresh: 0, old: 0, judge: 1, holistic: 1 },
          { fresh: 1, old: 1, judge: 1, holistic: 1 },
        ],
      },
    })),
    ...Array.from({ length: 4 }, (_, at) => ({
      task: `jl-${String(at)}`,
      old: [true, true],
      fresh: [true, true],
      objective: { direction: "higher" as const, scale: "unit" as const, old: [0.8, 0.8], fresh: [0.7, 0.7] },
      judged: {
        weights: { code: 1, judge: 1 },
        votes: [
          { fresh: 0, old: 0, judge: 0, holistic: 0 },
          { fresh: 1, old: 1, judge: 0, holistic: 0 },
        ],
      },
    })),
  ];
  const judge = { weights: { code: 1, judge: 1 } };
  const vetoEvents: LogEvent[] = [
    logged("2026-12-20T00:00:00.000Z", "comparison.started", {
      session: "g-v",
      old: "ref",
      fresh: "cand",
      test: "sign",
      judge,
    }),
    logged("2026-12-20T00:01:00.000Z", "comparison.reported", {
      session: "g-v",
      old: "ref",
      fresh: "cand",
      setting: "s",
      solves: 4,
      versions: judgedPairs.map(({ task }) => task),
      frontier: { ...scored(judgedPairs, "sign"), of: judgedPairs.map(({ task }) => task), vetoed: true },
      retained: "unmeasured",
      scored: { ...scored(judgedPairs, "sign"), vetoed: true },
      level: 0.05,
      reading: "no-step",
      points: { validity: 0, objective: 400 },
    }),
  ];
  const vetoTotals = emptyTotals();
  campaignLines(
    {
      ...tree,
      read: () => vetoEvents,
      pairsReported: () => [...judgedPairs],
      pairsOf: () => [...judgedPairs],
    },
    { name: "veto-run", path: "unused" },
    vetoTotals,
  );
  expect([vetoTotals.added, vetoTotals.toStep, vetoTotals.fromStep, vetoTotals.aaSteps]).toEqual([
    0, 0, 0, 0,
  ]);
  const lead = judgedPairs.slice(0, 16);
  for (const dearer of [true, false]) {
    const totals = emptyTotals();
    const events = vetoEvents.map((event) =>
      event.kind === "comparison.reported"
        ? {
            ...event,
            data: { ...event.data, scored: { ...scored(lead, "sign"), ...(dearer && { dearer }) } },
          }
        : event,
    );
    campaignLines(
      { ...tree, read: () => events, pairsReported: () => [...lead], pairsOf: () => [...lead] },
      { name: "priced-run", path: "unused" },
      totals,
    );
    expect(totals.toStep).toBe(dearer ? 0 : 1);
  }
  const panelTasks: Task[] = judgedPairs.map((pair) => ({
    task: pair.task,
    family: "fam",
    direction: "higher",
    scale: "unit",
    judged: pair.judged,
    retained: false,
    old: [
      { valid: true, measure: pair.objective?.old[0] ?? 0.8, billed: 0, turns: 1, seconds: 1 },
      { valid: true, measure: pair.objective?.old[1] ?? 0.8, billed: 0, turns: 1, seconds: 1 },
    ],
    fresh: [
      { valid: true, measure: pair.objective?.fresh[0] ?? 0.8, billed: 0, turns: 1, seconds: 1 },
      { valid: true, measure: pair.objective?.fresh[1] ?? 0.8, billed: 0, turns: 1, seconds: 1 },
    ],
  }));
  const mechanism = treeMechanism(tree, "tree");
  const panelScores = panelTasks.map(mechanism.score);
  expect(mechanism.test?.(panelScores, 0.05, panelTasks, "sign")).toBe(false);
  expect(mechanism.test?.(panelScores, 0.05, panelTasks, "sign", false)).toBe(true);
});

it("reads a lead on marks that costs finished work as production does, with its veto", async () => {
  const mechanism = treeMechanism(await loadTree(ROOT), "tree");
  const solved = (share: number, valid = true) =>
    [0, 1].map(() => ({ valid, measure: valid ? share : null, billed: 1, turns: 1, seconds: 1 }));
  const marked = (at: number, fresh: number, valid = true): Task => ({
    task: `m-${String(at)}`,
    family: "fam",
    direction: "higher",
    scale: "unit",
    marked: { code: null, shares: { old: [0.6, 0.6], fresh: valid ? [fresh, fresh] : [null, null] } },
    retained: false,
    old: solved(0.6),
    fresh: solved(fresh, valid),
  });
  const reads = (tasks: readonly Task[], veto = true) =>
    mechanism.test?.(tasks.map(mechanism.score), 0.15, tasks, "sign", veto);
  const won = Array.from({ length: 9 }, (_, at) => marked(at, 0.9));
  const unfinished = [marked(9, 0, false), marked(10, 0, false), marked(11, 0, false)];
  const weaker = [marked(9, 0.3), marked(10, 0.3), marked(11, 0.3)];
  expect([reads([...won, ...unfinished]), reads([...won, ...unfinished], false)]).toEqual([false, true]);
  expect(reads([...won, ...weaker])).toBe(true);
  const turned = [...won, ...unfinished].map(swapped);
  expect(turned[0]?.marked).toEqual({ code: null, shares: { old: [0.9, 0.9], fresh: [0.6, 0.6] } });
  expect([reads(turned), turned.map(swapped)]).toEqual([false, [...won, ...unfinished]]);
});
