import { describe, expect, it } from "bun:test";
import { activeClockOf as clockOf } from "#skills/main/logs.ts";
import { isSignificant } from "../src/kernel/compare.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import { settingId } from "../src/kernel/solves.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { reportLines } from "../tools/campaign/round.ts";
import { climbAt, progressOf, promotionsOf, reportLine } from "../tools/runs/summary.ts";
import {
  epochSpendLines,
  executionRows,
  inheritedPracticeReleases,
  safeguardTriggers,
  transferRows,
} from "../tools/wri/climb.ts";
import { indexOf, practiceOf, unprobedEarned } from "../tools/wri/folds.ts";
import { gamingRows } from "../tools/wri/names.ts";
import {
  authorGapOf,
  formatGapCell,
  formatMedianGap,
  formatSideGap,
  pairRows,
  scoreRows,
  sideGap,
} from "../tools/wri/pairs.ts";
import {
  equalMost,
  equalNeed,
  formatTestSummary,
  promotionTriggers,
  shortOf,
  spareOf,
  spentTo,
  untied,
} from "../tools/wri/promotion.ts";
import { rejectionRows } from "../tools/wri/rejections.ts";
import { continuityRows } from "../tools/wri/signals.ts";
import { aimRows, nearnessRows, practiceRows } from "../tools/wri/tasks.ts";
import { madeOf } from "../tools/wri/trajectory.ts";
import { conditionOf, roundSolves } from "./helpers/logged-round.ts";
import { wriCampaign } from "./helpers/wri-campaign.ts";
import { AT, compared, ev, gated, says, solved, triggered } from "./helpers/wri-log.ts";

const [OLD, FRESH] = ["a".repeat(64), "b".repeat(64)];
const UNIT = { direction: "higher", scale: "unit" };
const at = (minutes: number): string => new Date(Date.parse(AT) + minutes * 60_000).toISOString();
const revised = (log: readonly LogEvent[], meets: (event: LogEvent) => boolean, change: JsonObject) =>
  log.map((event) => (meets(event) ? { ...event, data: { ...event.data, ...change } } : event));

describe("a side's gap to the author's best", () => {
  type Direction = "higher" | "lower";
  const pair = (direction: Direction, old: number[], fresh: number[], scale?: "unit") => ({
    task: `${direction} ${old.join("-")}`,
    old: old.map(() => true),
    fresh: fresh.map(() => true),
    objective: { direction, old, fresh, ...(scale === undefined ? {} : { scale }) },
  });
  type Pair = ReturnType<typeof pair>;
  type Measured = readonly (readonly [Pair, best: number])[];
  const better = [pair("higher", [0.9, 0.9], [0.895, 0.905], "unit"), 0.9] as const;
  const edge = [pair("higher", [0.79], [0.795], "unit"), 0.8] as const;
  const lower = [pair("lower", [0.05], [0], "unit"), 0] as const;
  const beat = [pair("higher", [0.9], [0.5], "unit"), 0.7] as const;
  const off = [pair("higher", [0.47, 0.51], [0.41, 0.57], "unit"), 0.5] as const;
  const shorter = [pair("lower", [110], [90]), 100] as const;
  const taller = [pair("higher", [80], [125]), 100] as const;
  const zero = [pair("lower", [0], [0.5]), 0] as const;
  const units = [better, edge, lower, beat];
  const ratios = [shorter, taller, zero];
  const lowers = [pair("lower", [50, 180], [0, 160]), 100] as const;
  const highers = [pair("higher", [60, 200], [0, 150]), 100] as const;
  it.each<[string, Measured, "old" | "fresh", (number | null)[], cell: string]>([
    ["unit, old", units, "old", [-0.005, 4, 2, 2], "-0.005"],
    ["unit, new", units, "fresh", [-0.0025, 4, 2, 3], "-0.0025"],
    ["unit above best", [beat], "old", [0.2, 1, 1, 1], "+0.20"],
    ["unit, lower is better", [lower], "old", [-0.05, 1, 0, 0], "-0.05"],
    ["unit at best", [better], "old", [0, 1, 1, 1], "0.00"],
    ["unit, 0.01 off on average", [off], "old", [-0.01, 1, 0, 0], "-0.01"],
    ["unit, 0.01 off, new", [off], "fresh", [-0.01, 1, 0, 0], "-0.01"],
    ["ratio, old", ratios, "old", [1.175, 3, 1, 1], "1.18x"],
    ["ratio, new", ratios, "fresh", [0.85, 3, 2, 2], "0.85x"],
    ["ratio of a mean", [lowers], "old", [1.15, 1, 0, 0], "1.15x"],
    ["ratio of a mean with a zero", [lowers], "fresh", [0.8, 1, 1, 1], "0.80x"],
    ["ratio, higher is better", [highers], "old", [100 / 130, 1, 1, 1], "0.77x"],
    ["ratio, higher with a zero", [highers], "fresh", [100 / 75, 1, 0, 0], "1.33x"],
  ])("%s", (_what, ...row) => {
    const [measured, side, [value, read, atBest, withinFloor], cell] = row;
    const pairs = measured.map(([each]) => each);
    const gap = sideGap(pairs, side, new Map(measured.map(([{ task }, best]) => [task, best])));
    const scale = pairs[0]?.objective.scale ?? "ratio";
    expect(gap).toMatchObject({ scale, read, unread: 0, atBest, withinFloor });
    expect(gap.value).toBeCloseTo(value ?? 0, 12);
    expect(formatGapCell(gap)).toBe(cell);
  });

  it("reads no median over mixed scales and no pair without a valid measure, and says from how many it read", () => {
    const bests = new Map([better, edge, lower, beat, ...ratios].map(([{ task }, best]) => [task, best]));
    const mixed = sideGap([better[0], shorter[0]], "old", bests);
    expect(mixed).toMatchObject({ scale: null, value: null, read: 2, unread: 0, atBest: 1, withinFloor: 1 });
    expect(formatMedianGap(mixed)).toBe("-");
    const invalid = { ...edge[0], old: [false], objective: { ...edge[0].objective, old: [null] } };
    expect(sideGap([better[0], invalid], "old", new Map())).toMatchObject({ read: 0, unread: 1 });
    const unitGap = sideGap(
      units.map(([each]) => each),
      "old",
      bests,
    );
    says([formatSideGap(unitGap)], ["+ better", ">=best 2/4", "within 0.01 of best 2/4"]);
    const ratioGap = sideGap(
      ratios.map(([each]) => each),
      "old",
      bests,
    );
    says([formatSideGap(ratioGap)], ["<=1 better", "median from 2/3"]);
  });

  it("counts one answer at its best or within 0.01 of it, and prints small gaps without rounding them away", () => {
    for (const [best, own, value, atBest, withinFloor] of [
      [0.7, 0.9, 0.2, true, true],
      [0.8, 0.79, -0.01, false, false],
      [0.8, 0.795, -0.005, false, true],
    ] as const)
      expect(authorGapOf({ direction: "higher", scale: "unit" }, best, own)).toEqual({
        scale: "unit",
        value,
        atBest,
        withinFloor,
      });
    expect(
      [
        [0, 2],
        [0.5, 0],
        [0.5, 0.25],
      ].map(([best = 0, own = 0]) => authorGapOf({ direction: "lower" }, best, own).value),
    ).toEqual([null, null, 0.5]);
    for (const [value, cell] of [
      [-0.0099, "-0.0099"],
      [-0.001, "-0.001"],
      [0.001, "+0.001"],
      [-0.0001, "-<0.001"],
      [0, "0.00"],
    ] as const)
      expect(formatGapCell({ scale: "unit", value })).toBe(cell);
    expect(formatGapCell({ scale: "ratio", value: null })).toBe(formatGapCell({ scale: null, value: null }));
  });
});

describe("the margin a promotion stood on", () => {
  const run = (wins: number, losses = 0): number[] => [
    ...Array.from({ length: wins }, () => 1000),
    ...Array.from({ length: losses }, () => -1000),
  ];
  it.each([0.02, 0.05])("is the exact edge of the test at level %d", (level) => {
    const steps = (wins: number, losses = 0) => isSignificant(run(wins, losses), level);
    const spare = spareOf(run(8), level);
    expect(spare).toBeGreaterThan(0);
    expect([steps(8 - spare), steps(8 - spare - 1)]).toEqual([true, false]);
    const short = shortOf(run(5, 2), level) ?? 0;
    expect(short).toBeGreaterThan(0);
    expect([steps(5 + short, 2 - short), steps(4 + short, 3 - short)]).toEqual([true, false]);
    const need = equalNeed(1, level) ?? 0;
    expect([steps(need, 1), steps(need - 1, 1)]).toEqual([true, false]);
    const most = equalMost(10, level) ?? { wins: 0, losses: 0 };
    expect(most.wins + most.losses).toBeLessThanOrEqual(10);
    expect([steps(most.wins, most.losses), steps(9 - most.losses, most.losses + 1)]).toEqual([true, false]);
  });

  const margins = (
    session: string,
    differences: readonly number[],
    level: number,
    measured: (task: number, rollout: number) => readonly [old: number | null, fresh: number],
  ): LogEvent[] => {
    const versions = differences.map((_, i) => `${session}-${String(i)}`);
    const reported = {
      setting: settingId(conditionOf("any", "h-old")),
      solves: 2,
      versions,
      frontier: { of: versions, differences: [...differences] },
      scored: {
        differences: [...differences],
        wins: differences.filter((each) => each > 0).length,
        losses: differences.filter((each) => each < 0).length,
        ties: 0,
        p: 0.0625,
      },
      objective: UNIT,
      level,
      reading: "step",
    };
    const during = versions.flatMap((version, task) =>
      [0, 1].flatMap((rollout) => {
        const [old, fresh] = measured(task, rollout);
        const of = (side: string, objective: number | null) =>
          solved(`${version}-${side}-${String(rollout)}`, conditionOf(version, `h-${side}`), {
            comparison: session,
            started: { task: version, harness: `h-${side}` },
            finished: objective === null ? { ending: { outcome: "fail", kind: "no-answer" } } : {},
            verdict: objective === null ? { kind: "fail" } : { objective },
          });
        return [...of("old", old), ...of("new", fresh)];
      }),
    );
    return [
      ...versions.flatMap((version) => gated(version, { family: version })),
      ...compared(session, ["h-old", "h-new"], { started: { tasks: versions }, during, reported }),
    ];
  };
  it("is called noise where the wins lie inside the reference's own spread, and not where only a loss does", () => {
    const named = (log: LogEvent[]) =>
      promotionTriggers(indexOf(log)).find(({ name }) => name === "MARGINS INSIDE THE NOISE")?.detail;
    const mixed = margins("g-mix", [1000, 100, 100, 100], 0.1, (task, rollout) =>
      task === 0 ? [null, 1] : [rollout === 0 ? 0.5 : 0.9, 0.8],
    );
    expect(named(mixed)).toContain("g-mix won 3 of 3");
    const loss = margins("g-loss", [...run(6), -100], 0.02, (task, rollout) =>
      task === 6 ? [rollout === 0 ? 0.6 : 0.9, 0.65] : [null, 1],
    );
    expect(named(loss)).toBeUndefined();
  });

  it("names what was untied, and how a promoted state was made", () => {
    expect(untied({ wins: 6, losses: 1, ties: 3, p: 0.01 })).toBe("7 of 10");
    const events = wriCampaign((tag) => `secret ${tag}`);
    expect(madeOf(events, "hc", "hp")).toMatchObject({ parent: null });
    expect(madeOf(events, "hd", "hp").made).toContain("no record of its making");
  });
});

it("calls a solver-fail unprobed when it cites no probe on a solve that took one turn or more", () => {
  const earned = { ruling: "solver-fail", probes: [], turns: 1 };
  const changes = [{}, { ruling: "check-defect" }, { probes: ["p-1"] }, { turns: 0 }, { turns: 2 }];
  expect(changes.map((change) => unprobedEarned({ ...earned, ...change }))).toEqual([
    true,
    false,
    false,
    false,
    true,
  ]);
});

describe("the hours between two events", () => {
  const verdict = (when: string): LogEvent => ev("verdict", { pass: true }, when);
  it("counts each gap under thirty minutes as work and each longer one as silence, and an unreadable time as no hours, over every log of up to three gaps", () => {
    const gapsOf = (length: number): number[][] =>
      length === 0
        ? [[]]
        : gapsOf(length - 1).flatMap((head) => [29, 30, 31, 45].map((gap) => [...head, gap]));
    const logs = [1, 2, 3].flatMap(gapsOf);
    expect(logs).toHaveLength(4 + 16 + 64);
    const sum = (gaps: readonly number[]) => gaps.reduce((total, gap) => total + gap, 0);
    for (const gaps of logs) {
      const timed = [0, ...gaps.map((_, upTo) => sum(gaps.slice(0, upTo + 1)))].map((m) => verdict(at(m)));
      const worked = sum(gaps.filter((gap) => gap < 30));
      expect(clockOf(timed)(at(sum(gaps)))).toBeCloseTo(worked / 60, 9);
      expect(spentTo(indexOf(timed), 0, timed.length)).toBe(`${(sum(gaps) / 60).toFixed(1)} h and $0`);
    }
    for (const unread of [[], [verdict("later"), verdict(at(90))], [verdict(at(0)), verdict("later")]])
      expect(spentTo(indexOf(unread), 0, unread.length)).toBe("0.0 h and $0");
  });
});

describe("the pairs and scores of a comparison", () => {
  it("excludes ladder comparisons as the last reports do", () => {
    const log = [
      ev("comparison.started", { session: "l-1", ladder: true }),
      ev("comparison.started", { session: "g-1" }),
    ];
    says(scoreRows(log), ["g-1: report absent"], ["l-1"]);
  });

  it("names each tie, and whether a side repeated its measure and its answer", () => {
    const cases: [string, string, (number | null)[], string, string[]][] = [
      ["none valid", "FF FF", [], "aaaa", ["-/-", "both-invalid"]],
      ["one each", "PF PF", [0.5, null, 0.5, null], "aaaa", ["-/-", "cancelling"]],
      ["a win", "FF PP", [null, null, 0.5, 0.5], "abcc", ["-/exact", "-"]],
      ["unmeasured", "PP PP", [], "aabb", ["-/-", "both-valid"]],
      ["half measured", "PP PP", [0.5, null, 0.5, 0.5], "abcd", ["-/exact", "both-valid"]],
      ["the same", "PP PP", [0.5, 0.5, 0.5, 0.5], "aaaa", ["exact/exact", "exact-repeat"]],
      ["near", "PP PP", [0.5, 0.504, 0.504, 0.5], "abaa", ["within/within", "within-room"]],
      ["swapped", "PP PP", [0.5, 0.6, 0.6, 0.5], "abab", ["apart/apart", "cancelling"]],
    ];
    const tasks = cases.map(([task]) => task);
    const spelled = Object.fromEntries(cases.map(([task, sides]) => [task, sides]));
    const round = roundSolves("g-t", [OLD, FRESH], spelled);
    const measures = cases.flatMap((each) => [0, 1, 2, 3].map((nth) => each[2][nth]));
    const answers = cases.map((each) => each[3]).join("");
    const judged = round.events
      .filter(({ kind }) => kind === "solve.finished")
      .map(({ data }, i) =>
        ev("verdict", { ...data, kind: "pass", objective: measures[i] ?? null, answer: answers.charAt(i) }),
      );
    const log = [
      ...tasks.flatMap((task) => gated(task)),
      ...compared("g-t", [OLD, FRESH], {
        started: { tasks },
        during: [...round.events, ...judged],
        reported: {
          reading: "no-step",
          objective: UNIT,
          scored: { wins: 1, losses: 0, ties: 7, p: 0.5 },
          frontier: { differences: [0, 0, 1000, 0, 0, 0, 0, 0], of: tasks },
          ...round.terms,
        },
      }),
    ];
    const tableOf = (some: readonly LogEvent[]) =>
      pairRows(some)
        .map((line) => line.split("\t"))
        .filter((cells) => cells.length > 5);
    const [head = [], ...table] = tableOf(log);
    const open = tableOf(log.slice(0, -1));
    expect(open).toHaveLength(1 + cases.length);
    expect(new Set([...open, ...table].map((cells) => cells.length))).toEqual(new Set([head.length]));
    expect(table.map((cells) => [cells[head.indexOf("repeat")], cells[head.indexOf("tie")]])).toEqual(
      cases.map((each) => each[4]),
    );
    says(scoreRows(log), ["identical answer new 4/6, ref 2/5, across 1/5"]);
  });

  it("sums the Judge's pairs, votes, extracts and spend without naming a criterion", () => {
    const judge = (data: JsonObject) => ev("referee.pair", { comparison: "g-j", ...data });
    const log = compared("g-j", ["h0", "h1"], {
      started: { tasks: ["v-1"] },
      during: [
        ev("referee.brief", { comparison: "g-j", billed: 0.4 }),
        judge({
          judge: 0.5,
          holistic: 1,
          criteria: { clarity: 0.5, depth: 0, holistic: 1 },
          disagreed: ["depth"],
          extracts: { files: 4, empty: 1, faults: 0, truncated: 2 },
          billed: 1.25,
        }),
        judge({
          judge: null,
          holistic: null,
          extracts: { files: 2, empty: 0, faults: 1, truncated: 0 },
          billed: 0.35,
        }),
      ],
    });
    says(
      pairRows(log),
      ["1/2 pairs (1 null)", "1/3 votes", "6 files (1 empty, 1 faults, 2 truncated)", "$2.00"],
      ["depth", "clarity"],
    );
  });

  it("pairs rollouts across comparisons and names the comparison a promotion rests on", () => {
    const task = (version: string) =>
      gated(version, { task: { taskId: version, family: version, publicInput: {}, hidden: null } });
    const first = roundSolves("g-1", [OLD, FRESH], { "t-1": "FF PP", "t-2": "PP PP" });
    const second = roundSolves("g-2", [FRESH, OLD], { "t-3": "PP FF", "t-4": "PP FF" });
    const noise = { wins: 0, losses: 0, ties: 2, p: 1, differences: [0, 0] };
    const log = [
      ev("campaign.opened", { prompt: "demo", starter: OLD }),
      ...["t-1", "t-2"].flatMap(task),
      ...compared("g-1", [OLD, FRESH], {
        during: first.events,
        reported: {
          reading: "step",
          level: 0.05,
          frontier: { differences: [1000, 0], of: ["t-1", "t-2"] },
          scored: { wins: 1, losses: 0, ties: 1, p: 0.5 },
          noise,
          ...first.terms,
        },
      }),
      ev("harness.promoted", { harness: FRESH, from: OLD, rests: [{ comparison: "g-1" }] }),
      ...["t-3", "t-4"].flatMap(task),
      ...compared("g-2", [FRESH, OLD, OLD], {
        during: second.events,
        reported: {
          reading: "step",
          level: 0.05,
          scored: { wins: 2, losses: 0, ties: 0, p: 0.25, differences: [1000, 1000], of: ["t-3", "t-4"] },
          noise,
          ...second.terms,
        },
      }),
    ];
    says(pairRows(log), ["A/A |difference| rebuilt median"]);
    says(scoreRows(log), ["validity 1-0-1"]);
    says(transferRows(log), ["g-2 transfer"]);
    expect(triggered(log, "PROMOTED")).toContain("rests on g-1");
  });

  const [STARTER, BUILT] = ["h-starter", "h-built"];
  const judgedRound = (
    session: string,
    when: readonly [string, string],
    [oldBilled, newBilled, judgeBilled]: readonly [number, number, number],
    judge: number,
    more: { disagreed?: string[]; bytes?: readonly [number, number] } = {},
  ): LogEvent[] => {
    const side = (name: "old" | "new", harness: string, finished: JsonObject, bytes?: number) =>
      solved(`s-${name}-${session}`, conditionOf("v-sat", harness, { turns: 20 }), {
        comparison: session,
        at: when,
        finished,
        verdict: {
          objective: 1,
          scores: { m: 1 },
          ...(bytes === undefined ? {} : { files: [{ path: "r.md", bytes, sha256: OLD }] }),
        },
      });
    return compared(session, [STARTER, BUILT], {
      at: when,
      started: { tasks: ["v-sat"] },
      during: [
        ...side("old", STARTER, { turns: 4, billed: oldBilled }, more.bytes?.[0]),
        ...side("new", BUILT, { turns: 8, billed: newBilled }, more.bytes?.[1]),
        ev(
          "referee.pair",
          {
            comparison: session,
            task: "t-1",
            solve: `s-new-${session}`,
            old: `s-old-${session}`,
            judge,
            holistic: judge,
            criteria: { clarity: judge },
            disagreed: more.disagreed ?? [],
            billed: judgeBilled,
          },
          when[1],
        ),
      ],
      reported: {
        setting: settingId(conditionOf("any", STARTER, { turns: 20 })),
        solves: 1,
        scored: {},
        objective: UNIT,
        reading: "no-step",
        versions: ["v-sat"],
      },
    });
  };
  const judgedLog = [
    ev("campaign.opened", { starter: STARTER, budget: 100 }),
    ev("exam.started", { session: "x-1" }),
    ...gated("v-sat", { taskId: "t-1", session: "x-1" }, "held"),
    ev("exam.finished", { session: "x-1", ended: "finished", held: ["v-sat"] }),
    ...judgedRound("g-1", [at(0), at(15)], [0.2, 0.4, 0.5], 1, { bytes: [100, 200] }),
    ...judgedRound("g-2", [at(15), at(30)], [0.25, 0.35, 0.6], 0, { disagreed: ["clarity"] }),
  ];
  const isPair = ({ kind, data }: LogEvent) => kind === "referee.pair" && data.comparison === "g-1";

  it("reports the Judge's preferences by size and by swap agreement", () => {
    says(scoreRows(judgedLog), [
      "cross-arm unanimous 1/2 (50.0%) (1 for the new arm, 0 against), larger wins by total bytes 1/1 (100.0%), by single .md bytes 1/1 (100.0%); new arm wins when its .md is longer 1/1 (100.0%), shorter 0/0",
    ]);
    const files = [
      { path: "report.md", bytes: 100, sha256: OLD },
      { path: "plot.png", bytes: 300, sha256: FRESH },
    ];
    const withPlot = revised(
      judgedLog,
      ({ kind, data }) => kind === "verdict" && data.solve === "s-old-g-1",
      { files },
    );
    says(scoreRows(withPlot), ["total bytes 0/1 (0.0%), by single .md bytes 1/1 (100.0%)"]);
    const split = revised(judgedLog, isPair, { judge: 0.5, holistic: 0.5, disagreed: ["clarity"] });
    says(scoreRows(split), ["unanimous 0/2 (0.0%) (0 for the new arm, 0 against)", "total bytes 0/0"]);
    const lost = revised(judgedLog, isPair, { judge: -1, holistic: -1 });
    says(scoreRows(lost), ["1/2 (50.0%) (0 for the new arm, 1 against)"]);
    says(pairRows(judgedLog), ["== g-1 judge preferences (1 completed pairs"]);
    const skipped = {
      comparison: "g-1",
      task: "t-skip",
      solve: "s-new-g-1",
      old: "s-old-g-1",
      judge: 0,
      holistic: 0,
      criteria: { holistic: 0 },
      disagreed: [],
      swap: "skipped",
      billed: 0.1,
    };
    says(pairRows([...judgedLog, ev("referee.pair", skipped)]), [
      "== g-1 judge: 2/2 pairs (0 null), swap disagreements 0/1 votes",
      "full-pair 1/1 (100.0%), swap-skipped 1/2",
    ]);
  });

  it("counts a saturated task redrawn against the same reference, with its bill", () => {
    says(aimRows(judgedLog), [
      "x-1, h-built: 1 tasks, 2 valid (0), >=best 0/0, within 0.01 0/0, median vs best none",
      "no code headroom): 1/1 (100.0%); by writer: x-1 1/1",
      "saturated redraws: 1/2 draws (50.0%), billed $1.20 (solves $0.60, judge $0.60)",
    ]);
    const crossed = revised(
      judgedLog,
      ({ kind, data }) => kind === "comparison.reported" && data.session === "g-2",
      { old: BUILT, fresh: STARTER },
    );
    says(aimRows(crossed), ["0/2 draws (0.0%), billed $0.00 (solves $0.00, judge $0.00)"]);
    const again = judgedRound("g-3", [at(30), at(30)], [0.25, 0.35, 0.6], 0);
    says(aimRows([...crossed, ...again]), ["1/3 draws (33.3%), billed $1.20 (solves $0.60, judge $0.60)"]);
  });

  it("splits an epoch's hours and spend by arm, and an execution's turns, bill and long calls", () => {
    says(epochSpendLines(judgedLog), [
      "disjoint hours: cand 0.50, starter 0.00",
      "h-starte starter: 2 solves, mean $0.23/solve",
      "h-built: 2 solves, mean $0.38/solve (+67% vs starter)",
    ]);
    const call = (ms: number, code: number) =>
      ev("solve.call", {
        solve: "s-old-g-1",
        tool: "bash",
        args: {},
        isError: false,
        ms,
        text: `Command exited with code ${String(code)}`,
      });
    const calls = [call(285_000, 2), call(284_999, 0), ev("solve.compacted", { solve: "s-old-g-1" })];
    const exec = executionRows(indexOf([...judgedLog, ...calls])).join("\n");
    says([exec], ["turns med 4 (valid 4)/", "$0.20/solve"]);
    expect(exec.match(/, \d+ non-zero\).*/gu)?.slice(0, 2)).toEqual([
      ", 1 non-zero) · 1 compactions",
      ", 0 non-zero)",
    ]);
    expect(exec.match(/long calls \d+/gu)?.slice(0, 2)).toEqual(["long calls 1", "long calls 0"]);
  });

  it("keeps each harness's valid measures against the author best separate across a shared prefix", () => {
    const near = `aaaaaaaa${"b".repeat(56)}`;
    const { events: solves, terms } = roundSolves("g-1", [OLD, near], { v: "PP PP" });
    const measures = [1, 0.8, 0.795, 0.5];
    const verdicts = solves
      .filter(({ kind }) => kind === "solve.finished")
      .map(({ data }, i) =>
        ev("verdict", { solve: data.solve ?? null, task: "v", kind: "pass", objective: measures[i] ?? null }),
      );
    const opening = (reported: JsonObject) =>
      aimRows([
        ...gated("v"),
        ev("task.feasible", { version: "v", objective: { measure: 0.8, direction: "higher" } }),
        ...compared("g-1", [OLD, near], {
          started: { tasks: ["v"] },
          during: [...solves, ...verdicts],
          reported: { ...terms, ...reported },
        }),
      ]);
    const exam = (rows: readonly string[]) => rows.filter((row) => row.startsWith("the opening exam, "));
    const measured = exam(opening({ scored: {}, objective: UNIT }));
    expect(measured).toHaveLength(2);
    for (const [arm, reads] of [
      ["aaaaaaaaa starter:", "2 valid (0), >=best 2/2, within 0.01 2/2, median vs best +0.10"],
      ["aaaaaaaab:", "2 valid (0), >=best 0/2, within 0.01 1/2, median vs best -0.15"],
    ] as const)
      expect(measured.find((row) => row.includes(arm))).toContain(reads);
    expect(exam(opening({ scored: {} }))).toEqual([]);
    const stopped = opening({ scored: null }).filter((row) => row.includes("0/0"));
    expect(stopped).toHaveLength(2);
    says(stopped, [], ["%"]);
    expect(aimRows([])).toHaveLength(1);
    const writing = aimRows([
      ev("harness.promoted", { harness: OLD }),
      ev("exam.started", { session: "x-1" }),
      ev("harness.promoted", { harness: near }),
      ev("exam.finished", { session: "x-1" }),
    ]).find((row) => row.startsWith("x-1:"));
    expect(writing).toContain("reference aaaaaaaaa at its start, aaaaaaaab at its end");
    expect(writing).toContain("promoted within: aaaaaaaab");
  });
});

describe("tasks near one another", () => {
  const PROMPT = "Compare adjusted outcomes";
  const task = (version: string, family = version, text = PROMPT): LogEvent =>
    ev("task.proposed", {
      version,
      taskId: version,
      task: {
        taskId: version,
        family,
        publicInput: { files: [{ path: "INSTRUCTION.md", text }] },
        hidden: PROMPT,
      },
    });
  const draw = (session: string, ...tasks: string[]) => ev("comparison.started", { session, tasks });

  it("ranks shared public decisions only on draws after completed practice, even if a target was later retired", () => {
    const condition = conditionOf("source", "ref");
    const id = hashJsonValue(condition);
    const history = [
      ...["source", "prior", "earlier"].map((version) => task(version)),
      task("same", "source"),
      ev("task.state", { version: "source", state: "released" }),
      ev("condition.recorded", { id, condition: requireJsonValue(condition) }),
      ev("solve.started", { solve: "s", condition: id }),
      draw("early", "earlier", "prior"),
      ev("solve.finished", { solve: "s", outcome: "pass" }),
      task("later"),
      task("other", "different", "Plan delivery routes"),
      draw("next", "prior", "same", "later", "other"),
      ev("task.state", { version: "prior", state: "refused" }),
    ];
    const ranked = nearnessRows(history);
    expect(ranked.slice(2, 4)).toEqual([
      "source\tprior\tnext\talready proposed\t1.000",
      "source\tlater\tnext\tafter release\t1.000",
    ]);
    const unpractised = nearnessRows(history.filter(({ kind }) => kind !== "solve.finished"));
    expect(unpractised.slice(2)).toEqual(ranked.slice(4));
    expect(unpractised).toContain(
      "source,prior,earlier,same,later\tearly=prior,earlier next=prior,same,later",
    );
  });

  it("clusters repeated prompts across families and spacing, without the refused and without their text", () => {
    const text = "Select the route that delivers the vaccine on time at least cost";
    const duplicates = nearnessRows([
      task("a", "route", text),
      task("b", "route", text.replace("the route", "the\n route")),
      task("c", "delivery", text),
      task("d", "route", `${text} today`),
      task("e", "delivery", text),
      ev("task.gate", { version: "e", gate: 1, outcome: "refused" }),
      draw("one", "a", "b", "d"),
      draw("two", "c"),
    ]);
    expect(duplicates).toContain("a,b,c\tone=a,b");
    expect(duplicates).toContain("d\ta,b,c\t0.909");
    says(duplicates, [], ["vaccine"]);
    const prefix = "Long brief ".repeat(7000);
    expect(
      nearnessRows([task("one", "route", `${prefix}A`), task("two", "route", `${prefix}B`)])[2],
    ).toContain("0 clusters");
  });
});

describe("practice, by the call that started it", () => {
  const PRAC = "x-1-003";
  const ran = (harness: string) => conditionOf("v-prac", harness);
  const start = (solve: string, harness: string, finished?: JsonObject): LogEvent[] =>
    solved(solve, ran(harness), {
      started: { task: PRAC, limits: { wallSeconds: 60 } },
      finished: finished ?? {},
    }).slice(0, finished === undefined ? 2 : 3);
  const call = (turn: number, text: string, args: JsonObject = {}, more: JsonObject = {}) =>
    ev("build.call", {
      session: "b-1",
      turn,
      tool: "practice",
      args: { tasks: [PRAC], ...args },
      text,
      ...more,
    });
  const began = [
    ...gated("v-prac", { taskId: PRAC, task: { publicInput: {} } }, "released"),
    ev("build.started", { session: "b-1", parent: OLD }),
  ];
  const finished = ev("build.finished", { session: "b-1", ended: "finished" });
  const RUNNING = "Practice is still running after 290 s.";
  const cut = { ending: { outcome: "non-result", kind: "provider" }, seconds: 5, turns: 1 };

  it("gives each solve to the call that queued it, also across a retry, a refusal and a prefix of another's name", () => {
    const queued = [
      ...began,
      ...start("p-ref-1", OLD),
      call(30, RUNNING, { tasks: [PRAC, PRAC], under: "reference" }),
      call(39, RUNNING),
      ...start("p-ref-2", OLD),
      ...start("p-cand-1", FRESH),
      finished,
    ];
    const edges = [
      ...began,
      call(1, "Practice refused: broken harness.", {}, { isError: true }),
      call(2, RUNNING),
      ...start("p-1", OLD),
      call(3, "Solve p-10 finished.", { under: "reference" }),
      ...start("p-10", OLD),
      call(4, RUNNING),
      ...start("p-retry-1", FRESH, cut),
      ...start("p-retry-2", FRESH),
      call(5, RUNNING),
      ...start("p-next-1", FRESH),
      finished,
    ];
    for (const [log, owned] of [
      [queued, ["30\tp-ref-1", "30\tp-ref-2", "39\tp-cand-1"]],
      [edges, ["2\tp-1", "3\tp-10", "4\tp-retry-1", "4\tp-retry-2", "5\tp-next-1"]],
    ] as const)
      says(
        practiceRows(log),
        owned.map((each) => `b-1\t${each}\t${PRAC}`),
      );
    says(practiceRows(queued), ["practice calls that started no solve: 0", "seconds\tturns\tbilled"]);
    says(transferRows(queued), ["2 distinct harness digests across all roles"]);
    says(continuityRows(queued), [
      "examiner conversations: none recorded",
      "Builder sessions: 1, interrupted handovers: 0",
    ]);
    says(continuityRows([ev("exam.started", { session: "x-1" })]), ["x-1 open"]);
  });

  it("leaves out a refused task and a defect's flip, and counts compared candidates no practice tried", () => {
    const text = "unique alpha beta gamma delta epsilon zeta";
    const proposed = (version: string, outcome: string) => [
      ev("task.proposed", { version, taskId: version, session: "x-1", task: { publicInput: { text } } }),
      ev("task.gate", { version, gate: 1, outcome }),
    ];
    const test = (solve: string, more: JsonObject) =>
      solved(solve, conditionOf("v-held", OLD), {
        comparison: "g-1",
        started: { task: "v-held", limits: { wallSeconds: 60 } },
        finished: { seconds: 5, turns: 2, billed: 0.1, ...more },
      });
    const log = [
      ...proposed("v-refused", "refused"),
      ...proposed("v-held", "passed"),
      ...began,
      call(3, "Queued practice in background."),
      ...start("p-1", OLD, { outcome: "pass", seconds: 10, turns: 2, billed: 0.1 }),
      ev("build.checkpoint", { session: "b-1", harness: FRESH }),
      ...compared("g-1", [OLD, FRESH], {
        started: { tasks: ["v-held"] },
        during: [
          ...test("s-1", { outcome: "pass" }),
          ...test("s-2", { outcome: "fail", kind: "rejected" }),
          ev("referee.finding", { solve: "s-2", ruling: "check-defect", check: "c1" }),
        ],
        reported: { versions: ["v-held"], aside: [] },
      }),
      ...compared("g-2", [OLD, "c".repeat(64)], { started: { tasks: ["v-held"] } }),
    ];
    says(nearnessRows(log), [], ["v-refused"]);
    const recorded = practiceRows(log).find((line) => line.includes(`b-1\t3\tp-1\t${PRAC}`));
    expect(recorded?.split("\t").slice(-3)).toEqual(["10.0", "2", "0.1000"]);
    expect(triggered(log, "FLIPS")).toBeNull();
    says(gamingRows(log), ["untried compares 2"]);
  });

  it("keeps a disputed task's practice solve in its Builder's practice", () => {
    const log = indexOf([
      ...began,
      ...start("p-1", OLD, { ending: { outcome: "fail", kind: "rejected" }, billed: 0.4 }),
      ev("task.state", { version: "v-prac", state: "disputed" }),
    ]);
    expect(log.builds.flatMap((build) => practiceOf(log, build)).map(({ id, role }) => [id, role])).toEqual([
      ["p-1", "practice"],
    ]);
  });
});

it("tracks active promotion epochs in inheritedPracticeReleases across promotions and reverts", () => {
  const written = (version: string) => ev("task.proposed", { version });
  const released = (version: string) => ev("task.state", { version, state: "released" });
  const promoted = (harness: string, from: string) => ev("harness.promoted", { harness, from });
  const reverted = (harness: string, from: string) => ev("harness.reverted", { harness, from });
  const base = [written("before"), promoted("h1", "starter"), written("mid")];
  for (const [more, inherited] of [
    [[released("before"), released("mid")], ["before"]],
    [[reverted("starter", "h1"), released("before")], []],
    [[promoted("h2", "h1"), reverted("h1", "h2"), released("mid"), released("before")], ["before"]],
    [[reverted("starter", "h1"), written("after"), promoted("h1", "starter"), released("after")], ["after"]],
  ] as const)
    expect(inheritedPracticeReleases([...base, ...more])).toEqual([...inherited]);
});

describe("a comparison's registered test, its own control and what was screened", () => {
  const [REF, NEW] = ["h-old", "h-new"];
  const DIFFERENCES = [10, 10, 10, 10, 10, 10, 10, 10, -500];
  const versions = DIFFERENCES.map((_, i) => `v-t${String(i + 1)}`);
  const [FIRST = ""] = versions;
  const setting = settingId(conditionOf("any", REF, { turns: 10 }));
  const NOISE = { wins: 8, losses: 1, ties: 0, differences: DIFFERENCES };
  const pair = (session: string, version: string, measures: readonly [number, number]) =>
    [REF, NEW].flatMap((harness, side) =>
      solved(`${session}-${version}-${harness}`, conditionOf(version, harness, { turns: 10 }), {
        comparison: session,
        finished: { turns: 2, billed: 0.1 },
        verdict: { objective: measures[side] ?? 0 },
      }),
    );
  const terms = { setting, solves: 1, objective: UNIT };
  const tested = (session: string, test: "sign" | "wilcoxon", more: JsonObject = {}) =>
    compared(session, [REF, NEW], {
      started: { test, tasks: versions },
      during: versions.flatMap((version, i) => pair(session, version, [0.5, i < 8 ? 0.51 : 0])),
      reported: {
        ...terms,
        level: 0.02,
        scored: { wins: 8, losses: 1, ties: 0, p: test === "sign" ? 0.01953125 : 0.07421875 },
        frontier: { of: versions, differences: DIFFERENCES },
        versions,
        reading: test === "sign" ? "step" : "no-step",
        ...more,
      },
    });
  const screens = ["v-scr-1", "v-scr-2", "v-scr-3"];
  const log = (more: JsonObject = {}) => [
    ev("campaign.opened", { starter: REF, budget: 100 }),
    ...gated("v-prac", { family: "shared-fam" }, "released"),
    ev("task.state", { version: "v-prac", state: "disputed" }),
    ...versions.flatMap((version, i) => gated(version, { family: i === 0 ? "shared-fam" : version })),
    ...screens.flatMap((version) => gated(version, { family: version })),
    ...tested("g-sign", "sign", more),
    ...tested("g-wilc", "wilcoxon", more),
    ...compared("g-scr", [REF, NEW], {
      started: { screen: 2, tasks: screens },
      during: pair("g-scr", "v-scr-1", [0.5, 0.4]),
      reported: {
        ...terms,
        tasks: 2,
        screened: true,
        disputed: ["v-scr-2"],
        frontier: { of: ["v-scr-1"], differences: [-100] },
        versions: ["v-scr-1"],
        reading: "not-scored",
      },
    }),
  ];

  it("reads each comparison by the test it registered, and a screened task as neither lost nor unpaired", () => {
    const scores = scoreRows(log()).join("\n");
    const [sign, wilcoxon] = [
      scores.slice(scores.indexOf("g-sign:"), scores.indexOf("g-wilc:")),
      scores.slice(scores.indexOf("g-wilc:"), scores.indexOf("g-scr:")),
    ];
    says(
      [sign],
      [
        "spare 0 wins",
        "recorded: 8-1-0 p 0.020",
        "8 of 8 single removals lose the step",
        "a task of the family was practice before the start 1-0-0",
      ],
    );
    says([wilcoxon], ["recorded: 8-1-0 p 0.074"], ["spare "]);
    says(
      pairRows(log()),
      ["g-scr\tcandidate\tscreened\tv-scr-3", ", disputed 1, screened 1"],
      ["g-scr\tcandidate\tunpaired"],
    );
    const line = (test: "sign" | "wilcoxon", more: JsonObject = {}) =>
      reportLine({ reading: "no-step", level: 0.02, noise: { differences: DIFFERENCES, ...more } }, test);
    says([line("sign")], ["A/A 8-1-0 false positive"]);
    says([line("wilcoxon")], [], ["false positive"]);
    says([line("sign", { judging: "omitted" })], ["(judging omitted)"], ["false positive"]);
    const summary = { wins: 8, losses: 1, ties: 0, p: 0.02, unbilled: DIFFERENCES };
    expect(formatTestSummary(summary, "sign")).toBe("8-1-0 p 0.020");
    expect(formatTestSummary(summary, "wilcoxon")).toContain("without the bill 8-1-0 p 0.074");
    const none = { old: [0, 0, 7], fresh: [0, 0, 7], informative: { old: 0, fresh: 0 } };
    const scored = {
      wins: 6,
      losses: 1,
      ties: 0,
      p: 0.0625,
      unsolved: 0,
      differences: [2, 2, 2, 2, 2, 2, -1],
      falseRate: 0.02,
      detectable: 0.9,
    };
    says(
      reportLines({ valid: none, objective: null, scored, frontier: null, noise: null }, "sign"),
      ["paired sign test", "p = 0.063"],
      ["Wilcoxon"],
    );
  });

  it("finds a control that steps only under its own test, and none where the judging was omitted", () => {
    const one = { ...terms, tasks: 1, level: 0.02 };
    const promoted = [
      ...log({ noise: NOISE }),
      ev("harness.promoted", { harness: NEW, from: REF, rests: [{ comparison: "g-sign" }] }),
      ...compared("g-starter", [NEW, REF, REF], {
        started: { tasks: [FIRST] },
        reported: {
          ...one,
          frontier: { of: [FIRST], differences: [-10] },
          versions: [FIRST],
          scored: { wins: 0, losses: 1, ties: 0, differences: [-10] },
          reading: "no-step",
        },
      }),
    ];
    const lineOf = (events: readonly LogEvent[], name: string, session: string) =>
      (triggered(events, name) ?? "").split("\n").find((line) => line.includes(`${session}:`)) ?? "";
    expect(lineOf(promoted, "SCORED SET MOVED", "g-scr")).toContain("g-scr: 1 of 2 tasks");
    const [CONTROL, STEPS] = ["REFERENCE AGAINST ITSELF", "step where none can be"];
    expect(lineOf(promoted, CONTROL, "g-sign")).toContain(STEPS);
    expect(lineOf(promoted, CONTROL, "g-wilc")).not.toContain(STEPS);
    says(
      safeguardTriggers(indexOf(promoted)).map(({ detail }) => detail),
      ["p 0.020"],
    );
    says(transferRows(promoted), [], ["practised 0-0-0"]);
    const omitted = [
      ...promoted,
      ev("harness.reverted", { harness: REF, from: NEW }),
      ...compared("g-omitted", [REF, NEW], {
        started: { test: "sign", tasks: [FIRST] },
        reported: {
          ...one,
          scored: null,
          frontier: null,
          versions: [],
          noise: { ...NOISE, judging: "omitted" },
          reading: "not-scored",
        },
      }),
    ];
    expect(lineOf(omitted, "SCORED SET MOVED", "g-omitted")).toBe("");
    says([lineOf(omitted, CONTROL, "g-omitted")], ["(judging omitted)"], [STEPS]);
    expect(promotionsOf(omitted)).toEqual([]);
    expect(progressOf({ live: false }, omitted, Date.now()).promotions).toBe(0);
  });

  it("reads a harness promoted again after a revert on the tasks written since", () => {
    const after = ["v-after-1", "v-after-2"];
    const { events, terms: own } = roundSolves("g-again", ["h-a", "s-0"], {
      "v-after-1": "PP FF",
      "v-after-2": "PP FF",
    });
    const again = (more: JsonObject = {}) => [
      ev("campaign.opened", { project: "p", starter: "s-0" }),
      ev("harness.promoted", { harness: "h-a", from: "s-0" }),
      ev("harness.reverted", { harness: "s-0", from: "h-a" }),
      ...gated("v-late", { family: "fam-late" }, "released"),
      ev("harness.promoted", { harness: "h-a", from: "s-0" }),
      ...gated("v-after-1", { family: "fam-late", session: "x-2" }),
      ...gated("v-after-2", { family: "fam-new", session: "x-2" }),
      ...compared("g-again", ["h-a", "s-0", "s-0"], {
        started: { tasks: after },
        during: events,
        reported: {
          tasks: 2,
          level: 0.02,
          frontier: { of: after, differences: [-10, -10] },
          scored: { wins: 0, losses: 2, ties: 0, differences: [-10, -10] },
          reading: "no-step",
          ...own,
          ...more,
        },
      }),
    ];
    expect(promotionsOf(again())).toMatchObject([
      { read: { session: "g-again", writtenAfter: { wins: 2, losses: 0, ties: 0 } } },
    ]);
    says(transferRows(again()), ["1 unseen families", "after prac 1-0-0 (100%) vs unprac 1-0-0 (100%)"]);
    const climbed = [...climbAt("demo", again(), 0).values()].flat();
    expect(climbed.filter((line) => line.includes("promotion 1, harness h-a"))).toHaveLength(2);
    const noise = { judging: "omitted", wins: 1, losses: 0, ties: 1, differences: [10, 0] };
    says(scoreRows(again({ noise })), ["judging omitted; code-only"]);
    says(
      pairRows(again({ noise })),
      ["A/A omitted (judging omitted)", "\tomitted\tomitted\tomitted\t"],
      ["inside 0, level 0"],
    );
  });
});

it("tells a probe that cleared a refusal from one that moved another check", () => {
  const refused = (solve: string, task: string, blocking: string[], ruling: string, probe: JsonObject) => [
    ...solved(solve, conditionOf(task, "h0"), {
      started: { task, harness: "h0" },
      finished: { ending: { outcome: "fail", kind: "rejected" } },
      verdict: { kind: "fail", blocking },
    }),
    ev("referee.finding", {
      solve,
      ruling,
      probes: [1],
      probeRows: [{ id: 1, original: { kind: "fail", blocking }, ...probe }],
    }),
  ];
  const both = ["check-ph", "check-limits"];
  says(
    rejectionRows([
      ...refused("s-moved", "t1", both, "unclear", {
        changed: { kind: "fail", blocking: [...both, "check-comp"] },
        moved: ["check-comp"],
      }),
      ...refused("s-clear", "t2", ["check-ph"], "solver-fail", {
        changed: { kind: "pass" },
        moved: ["check-ph"],
      }),
    ]),
    [
      "probes cited/cleared",
      "s-moved  t1  practice  -  -  h0  check-ph,check-limits  unclear  1/0",
      "s-clear  t2  practice  -  -  h0  check-ph  solver-fail  1/1",
    ],
  );
});
