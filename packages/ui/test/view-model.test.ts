import { describe, expect, test } from "bun:test";
import { keyIfDefined } from "../../../src/meta/optional-key.ts";
import {
  type ComparisonBar,
  type Outcomes,
  type Promotion,
  shortHash,
  type SpendPoint,
} from "../src/models.ts";
import { changedRoute, PANES, type Route, type RouteChange, routeOf, searchOf } from "../src/route.ts";
import {
  bytes,
  carriedText,
  comparisonSlots,
  countTicks,
  digestText,
  duration,
  efficiencyRows,
  headroomRows,
  leftOutText,
  money,
  moveTitle,
  outcomeLabel,
  OUTCOMES,
  outcomeTotals,
  percent,
  promotionSpendMarks,
  pText,
  seconds,
  signalRows,
  signedPercentText,
  spendRoles,
  standing,
  STARTER_NAME,
  symmetricTicks,
  tallyText,
  time,
} from "../src/views/campaign-data.ts";
import { PART_NAMES, partOf } from "../src/views/inspector.tsx";

const NONE: Outcomes = { won: 0, lost: 0, tiedEvery: 0, tiedSome: 0, tiedNone: 0, aside: 0 };

const BARE: Route = {
  project: null,
  campaign: null,
  pane: "campaign",
  move: null,
  solve: null,
  task: null,
  harness: null,
  file: null,
  diff: null,
  event: null,
  token: null,
};

function* routes(): Generator<Route> {
  const texts = [null, "a b&c=d/é"] as const;
  const places = [null, 0, 7] as const;
  for (const pane of PANES) {
    for (let bits = 0; bits < 1 << 8; bits += 1) {
      const text = (bit: number) => texts[(bits >> bit) & 1] ?? null;
      for (const [move, event] of places.flatMap((place) =>
        [null, 5].map((other) => [place, other] as const),
      )) {
        yield {
          project: text(0) === null ? null : "vowels",
          campaign: text(1),
          pane,
          move,
          solve: text(2),
          task: text(3),
          harness: text(4),
          file: text(5),
          diff: text(6),
          event,
          token: text(7),
        };
      }
    }
  }
}

describe("the address of a route", () => {
  test("reads back every route it writes, the project dropped where a campaign names it, in one spelling", () => {
    let count = 0;
    for (const route of routes()) {
      const written = searchOf(route);
      const read = routeOf(written);
      expect(read).toEqual({ ...route, project: route.campaign === null ? route.project : null });
      expect(searchOf(read)).toBe(written);
      expect(written.includes("pane=campaign")).toBe(false);
      count += 1;
    }
    expect(count).toBe(PANES.length * 256 * 3 * 2);
    expect(searchOf(BARE)).toBe("");
  });

  test("reads an unknown pane as the Campaign pane, and a move or event that is no place in a log as none", () => {
    for (const pane of ["", "Moves", "harness", "campaign"]) {
      expect(routeOf(`?pane=${pane}`).pane).toBe("campaign");
    }
    for (const place of ["", "-1", "1.5", "x", "1e400", String(2 ** 53)]) {
      expect(routeOf(`?move=${place}&event=${place}`)).toMatchObject({ move: null, event: null });
    }
    expect(routeOf("?move=0&event=12")).toMatchObject({ move: 0, event: 12 });
  });

  test("clears on a change what the project, campaign or pane it moves held, and keeps what the change names", () => {
    const inCampaign = new Set<keyof Route>(["move", "solve", "task", "harness", "file", "diff", "event"]);
    const inPane = new Set<keyof Route>(["move", "solve", "task", "file", "diff", "event"]);
    const full: Route = {
      project: "vowels",
      campaign: "c1",
      pane: "moves",
      move: 3,
      solve: "s",
      task: "t",
      harness: "h",
      file: "f",
      diff: "d",
      event: 4,
      token: "k",
    };
    const keys: readonly (keyof Route)[] = [...inCampaign, "project", "campaign", "pane", "token"];
    const changes: RouteChange[] = [undefined, "vowels", "units", null].flatMap((project) =>
      [undefined, "c1", "c2", null].flatMap((campaign) =>
        ([undefined, "moves", "tasks"] as const).flatMap((pane) =>
          [undefined, 9].map((move) => ({
            ...keyIfDefined("project", project),
            ...keyIfDefined("campaign", campaign),
            ...keyIfDefined("pane", pane),
            ...keyIfDefined("move", move),
          })),
        ),
      ),
    );
    expect(changes).toHaveLength(96);
    for (const change of changes) {
      const after = changedRoute(full, change);
      const projectMoved = "project" in change && change.project !== full.project;
      const campaignMoved = "campaign" in change ? change.campaign !== full.campaign : projectMoved;
      const paneMoved = "pane" in change && change.pane !== full.pane;
      for (const key of keys) {
        const cleared =
          (key === "campaign" && projectMoved) ||
          (campaignMoved && inCampaign.has(key)) ||
          (paneMoved && inPane.has(key));
        const expected = (key in change ? change[key] : cleared ? null : full[key]) ?? null;
        expect<unknown[]>([JSON.stringify(change), key, after[key]]).toEqual([
          JSON.stringify(change),
          key,
          expected,
        ]);
      }
    }
    expect(changedRoute({ ...full, project: null }, { project: "vowels", campaign: "c1" })).toEqual(full);
  });
});

describe("a formatted value", () => {
  test("says a value the log does not hold is not recorded, and a measured zero as zero", () => {
    const rows: [string, string][] = [
      [money(null), "not recorded"],
      [money(0), "$0.00"],
      [money(12.345), "$12.35"],
      [seconds(null), "not recorded"],
      [seconds(0), "0 s"],
      [seconds(59.4), "59 s"],
      [seconds(60), "1 min"],
      [seconds(3599), "1 h"],
      [seconds(5400), "1 h 30 min"],
      [seconds(7200), "2 h"],
      [bytes(999), "999 B"],
      [bytes(1000), "1.0 kB"],
      [bytes(2_500_000), "2.5 MB"],
      [percent(null), "not recorded"],
      [percent(0), "0.0%"],
      [percent(0.004), "0.4%"],
      [percent(0.1), "10%"],
      [percent(0.456), "46%"],
      [duration("2026-11-01T00:00:00Z", null), "no end"],
      [duration("2026-11-01T00:00:00Z", "2026-11-01T00:01:30Z"), "2 min"],
      [standing({ status: "open", ending: null, lastEventAt: null }, 0), "open, wrote not recorded"],
      [standing({ status: "open", ending: null, lastEventAt: "not a date" }, 0), "open, wrote not a date"],
      [
        standing(
          { status: "open", ending: null, lastEventAt: "2026-11-01T00:01:00Z" },
          Date.parse("2026-11-01T00:00:00Z"),
        ),
        "open, wrote 0 s ago",
      ],
      [
        standing(
          { status: "open", ending: null, lastEventAt: "2026-11-01T00:00:00Z" },
          Date.parse("2026-11-01T02:00:00Z"),
        ),
        "open, wrote 2 h ago",
      ],
      [time(null), "not recorded"],
      [time("not a date"), "not a date"],
      [shortHash(null), "not recorded"],
      [shortHash(""), "not recorded"],
      [shortHash("abcd1234", 8), "abcd1234"],
      [shortHash("abcdef0123456789", 8), "abcdef01…"],
      [shortHash("0123456789abcdef"), "0123456789ab…"],
    ];
    for (const [said, expected] of rows) expect(said).toBe(expected);
    expect(time("2026-11-01T00:00:00Z")).not.toContain("2026-11-01T");
  });

  test("states a campaign as ended with its ending, running, or open with when it last wrote", () => {
    const now = Date.parse("2026-11-01T01:00:00Z");
    const ending = { ending: "budget" } as const;
    expect(standing({ status: "running", ending, lastEventAt: null }, now)).toBe("ended: budget");
    expect(standing({ status: "running", ending: null, lastEventAt: null }, now)).toBe("running");
    expect(standing({ status: "open", ending: null, lastEventAt: "2026-11-01T00:30:00Z" }, now)).toBe(
      "open, wrote 30 min ago",
    );
  });
});

function bar(id: string, setting: string | null, tasks: number, outcomes: Outcomes | null): ComparisonBar {
  return {
    id,
    move: 0,
    old: "o",
    fresh: "f",
    kind: "candidate",
    repeats: null,
    setting,
    level: 0.05,
    tasks,
    tally: null,
    reading: null,
    p: null,
    outcomes,
    leftOut: null,
    valid: null,
    informative: null,
    billedPerSolve: null,
    medianTurns: null,
    detectable: null,
    noise: null,
    carried: null,
    rulings: { withheld: true, ruled: 0 },
    load: null,
    sets: null,
    named: null,
    cut: false,
    begun: 0,
    solved: 0,
    between: { examiner: [], builder: [] },
  };
}

describe("what the Campaign pane reads off its comparisons", () => {
  test("draws a column a comparison at its outcomes, an open one at its tasks, and a break where the setting moves", () => {
    const counted = { ...NONE, won: 3, tiedNone: 2, aside: 1 };
    const bars = [bar("b-1", "s1", 9, counted), bar("b-2", "s1", 4, null), bar("b-3", "s2", 5, NONE)];
    const slots = comparisonSlots(bars);
    expect(
      slots.map((slot) => (slot.kind === "bar" ? [slot.key, slot.height, slot.values] : slot.key)),
    ).toEqual([
      ["b-1", 6, { won: 3, tiedNone: 2, aside: 1 }],
      ["b-2", 4, { open: 4 }],
      "setting-b-3",
      ["b-3", 0, {}],
    ]);
    expect(outcomeTotals(bars)).toEqual(counted);
    expect(Object.keys(NONE).toSorted()).toEqual(OUTCOMES.map(({ outcome }): string => outcome).toSorted());
  });

  test("ticks a count axis from nought at one even step to at or above its top, in two to six ticks", () => {
    for (let top = 0; top <= 1000; top += 1) {
      const ticks = countTicks(top);
      const step = ticks[1] ?? 0;
      expect(ticks[0]).toBe(0);
      expect(ticks.every((tick, at) => tick === at * step)).toBe(true);
      expect(ticks.at(-1) ?? 0).toBeGreaterThanOrEqual(Math.max(top, 1));
      expect(ticks.length).toBeGreaterThanOrEqual(2);
      expect(ticks.length).toBeLessThanOrEqual(6);
    }
  });

  test("names tallies, tests, carried measures, left-out tasks and harnesses in their one spelling", () => {
    const rows: [string, string][] = [
      [tallyText(null), "no tally"],
      [tallyText({ wins: 4, losses: 0, ties: 3 }), "4–0–3"],
      [pText(null), "no test"],
      [pText(0.0156), "p 0.016"],
      [carriedText({ validity: 0, code: 0, judge: 0 }), "none"],
      [carriedText({ validity: 4, code: 1, judge: 22 }), "validity 4, code 1, judge 22"],
      [carriedText({ validity: 0, code: 0, judge: 2 }), "judge 2"],
      [leftOutText({ leftOut: null }), ""],
      [leftOutText({ leftOut: { disputed: 0, short: 0, withdrawn: 0 } }), ""],
      [
        leftOutText({ leftOut: { disputed: 1, short: 2, withdrawn: 3 } }),
        "1 disputed, 2 short of its solves, 3 withdrawn while it ran",
      ],
      [digestText(null, {}), STARTER_NAME],
      [digestText("0123456789abcdef", { "0123456789abcdef": "A" }), STARTER_NAME],
      [digestText("0123456789abcdef", { "0123456789abcdef": "B" }), "B (01234567)"],
      [digestText("0123456789abcdef", {}), "01234567"],
    ];
    for (const [said, expected] of rows) expect(said).toBe(expected);
  });

  test("derives diverging signal, headroom saturation, efficiency deltas, and role spend shares", () => {
    const stepBar: ComparisonBar = {
      ...bar("g-1", "s1", 15, { ...NONE, won: 12, tiedEvery: 3 }),
      move: 10,
      tally: { wins: 12, losses: 0, ties: 3 },
      reading: "step",
      p: 0.00024,
      valid: { old: { valid: 24, solves: 30 }, fresh: { valid: 30, solves: 30 } },
      informative: { old: 12, fresh: 0 },
      billedPerSolve: { old: 0.5, fresh: 0.15 },
      medianTurns: { old: 12, fresh: 5 },
      detectable: 0.85,
      noise: { tally: { wins: 2, losses: 5, ties: 8 }, p: 0.89, scores: [], flips: 0 },
      carried: { won: { validity: 2, code: 10, judge: 0 }, lost: { validity: 0, code: 0, judge: 0 } },
    };
    const saturatedBar: ComparisonBar = {
      ...bar("g-2", "s1", 15, { ...NONE, tiedEvery: 15 }),
      move: 40,
      kind: "control",
      tally: { wins: 0, losses: 0, ties: 15 },
      reading: "no-step",
      valid: { old: { valid: 30, solves: 30 }, fresh: { valid: 30, solves: 30 } },
      informative: { old: 0, fresh: 15 },
      billedPerSolve: { old: 0.15, fresh: 0.45 },
      medianTurns: { old: 5, fresh: 11 },
      noise: { tally: { wins: 0, losses: 0, ties: 15 }, p: 1, scores: [], flips: 0 },
      carried: { won: { validity: 0, code: 0, judge: 0 }, lost: { validity: 0, code: 0, judge: 0 } },
    };

    const balancedNoiseBar: ComparisonBar = {
      ...bar("g-3", "s1", 15, { ...NONE, won: 4, lost: 1, tiedEvery: 10 }),
      move: 55,
      tally: { wins: 4, losses: 1, ties: 10 },
      reading: "no-step",
      noise: { tally: { wins: 5, losses: 5, ties: 5 }, p: 0.62, scores: [], flips: 0 },
    };
    const noNoiseBar: ComparisonBar = {
      ...bar("g-4", "s1", 10, { ...NONE, won: 3, tiedEvery: 7 }),
      move: 60,
      tally: { wins: 3, losses: 0, ties: 7 },
      reading: "no-step",
      noise: null,
    };

    const signals = signalRows([
      bar("open", "s1", 10, null),
      stepBar,
      saturatedBar,
      balancedNoiseBar,
      noNoiseBar,
    ]);
    expect(signals).toHaveLength(4);
    expect(signals[0]).toMatchObject({
      key: "g-1",
      net: 12,
      noiseUntied: 7,
      noiseBand: [-7, 7],
      step: true,
      quiet: false,
      wonValidity: 2,
      wonCode: 10,
      lostCode: 0,
    });
    expect(signals[1]).toMatchObject({ key: "g-2", net: 0, noiseUntied: 0, noiseBand: [0, 0], quiet: true });
    expect(signals[2]).toMatchObject({ key: "g-3", net: 3, noiseUntied: 10, noiseBand: [-10, 10] });
    expect(signals[3]).toMatchObject({ key: "g-4", net: 3, noiseUntied: null, noiseBand: null });
    const omittedNoise = signalRows([
      {
        ...balancedNoiseBar,
        id: "g-omitted",
        noise: balancedNoiseBar.noise === null ? null : { ...balancedNoiseBar.noise, judging: "omitted" },
      },
    ]);
    expect(omittedNoise[0]).toMatchObject({ key: "g-omitted", noiseUntied: null, noiseBand: null });

    for (let max = 0; max <= 50; max += 1) {
      const ticks = symmetricTicks(max);
      expect(ticks).toHaveLength(5);
      expect(ticks[2]).toBe(0);
      expect(ticks[0]).toBe(-(ticks[4] ?? 0));
      expect(ticks[4] ?? 0).toBeGreaterThanOrEqual(Math.max(1, max));
    }

    const headrooms = headroomRows([stepBar, saturatedBar]);
    expect(headrooms).toMatchObject([
      { key: "g-1", oldPct: 80, freshPct: 100, headroomPct: 80, saturated: false },
      { key: "g-2", oldPct: 100, freshPct: 100, headroomPct: 0, saturated: true },
    ]);

    const efficiencies = efficiencyRows([bar("empty", "s1", 5, null), stepBar, saturatedBar]);
    expect(efficiencies).toMatchObject([
      { key: "g-1", oldCost: 0.5, freshCost: 0.15, costDeltaPct: -70, turnsDeltaPct: -58 },
      { key: "g-2", oldCost: 0.15, freshCost: 0.45, costDeltaPct: 200, turnsDeltaPct: 120 },
    ]);
    expect([
      signedPercentText(-70),
      signedPercentText(31),
      signedPercentText(0),
      signedPercentText(null),
    ]).toEqual(["−70%", "+31%", "0%", ""]);

    expect(
      spendRoles([
        { role: "solver", dollars: 55 },
        { role: "examiner", dollars: 30 },
        { role: "builder", dollars: 10 },
        { role: "diagnoser", dollars: 5 },
        { role: "referee", dollars: 0 },
      ]),
    ).toEqual([
      { role: "solver", label: "Solves", dollars: 55, pct: 55 },
      { role: "examiner", label: "Examiner", dollars: 30, pct: 30 },
      { role: "builder", label: "Builder", dollars: 10, pct: 10 },
      { role: "diagnoser", label: "Diagnoser", dollars: 5, pct: 5 },
    ]);
    expect(spendRoles([])).toEqual([]);

    const spend: SpendPoint[] = [
      { at: "2026-12-07T00:00:00Z", move: "x-1", moveIndex: 2, step: "examiner", billed: 5, cumulative: 5 },
      {
        at: "2026-12-07T01:00:00Z",
        move: "g-1",
        moveIndex: 10,
        step: "comparison",
        billed: 20,
        cumulative: 25,
      },
    ];
    const promos: Promotion[] = [
      {
        harness: "h-b",
        rests: [],
        despite: null,
        toStarter: false,
        againstStarter: null,
        confirmed: false,
        at: "2026-12-07T01:01:00Z",
        index: 15,
        afterComparison: "g-1",
      },
      {
        harness: "h-c",
        rests: [],
        despite: "manual",
        toStarter: true,
        againstStarter: null,
        confirmed: false,
        at: "2026-12-07T01:02:00Z",
        index: 16,
        afterComparison: "g-1",
      },
    ];
    expect(promotionSpendMarks(spend, promos, { "h-b": "B", "h-c": "C" })).toEqual([
      { move: "g-1", label: "B, C", toStarter: true },
    ]);
  });
  test("groups tool definitions separately from their executable programs", () => {
    expect(PART_NAMES).toEqual([
      "Guide",
      "Tool definitions",
      "Programs",
      "Library",
      "Docs",
      "Toolchain",
      "Other",
    ]);
    const cases: readonly (readonly [string, string])[] = [
      ["agent/BUILT_AGENTS.md", "Guide"],
      ["agent/tools-spec.json", "Tool definitions"],
      ["agent/tools.ts", "Tool definitions"],
      [".toolchain/bin/stat-scan", "Programs"],
      [".toolchain/lib/pkg/core.py", "Library"],
      [".toolchain/docs/methods.md", "Docs"],
      [".toolchain/env.sh", "Toolchain"],
      ["notes/readme.txt", "Other"],
    ];
    for (const [path, expected] of cases) expect(partOf(path)).toBe(expected);
  });

  test("formats comparison outcomes and session titles cleanly", () => {
    expect([
      outcomeLabel("step"),
      outcomeLabel("no-step"),
      outcomeLabel("not-scored"),
      outcomeLabel("check-defects"),
      outcomeLabel("no-change"),
      outcomeLabel(null),
      outcomeLabel("custom"),
    ]).toEqual([
      "significant",
      "inconclusive",
      "unscorable",
      "check defects",
      "no change",
      "no outcome",
      "custom",
    ]);
    expect([
      moveTitle("g-1", "comparison"),
      moveTitle("r-1", "comparison"),
      moveTitle("c-1", "comparison"),
      moveTitle("b-1", "comparison"),
      moveTitle("x-4", "examiner"),
      moveTitle("d-2", "examiner"),
      moveTitle("b-3", "builder"),
      moveTitle("custom", "comparison"),
    ]).toEqual(["Compare 1", "Repeat 1", "Control 1", "b-1", "Exam 4", "Draft 2", "Build 3", "custom"]);
  });
});
