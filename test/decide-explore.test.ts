import { hashJsonValue } from "../src/meta/digest.ts";
import { familiesOf, settingId } from "../src/kernel/solves.ts";
import { describe, expect, it } from "bun:test";
import { type Plan, type ScheduledAction, stopRule } from "../src/campaign/admission.ts";
import { epochsOf } from "../src/campaign/climb.ts";
import { scoredSet } from "../src/campaign/round.ts";
import { nextAction, tasksToAskFor } from "../src/campaign/scheduler.ts";
import { taskHistory } from "../src/examiner/record.ts";
import { minUnanimousTasks, poweredFloor } from "../src/kernel/compare.ts";
import type { EventKind, LogEvent } from "../src/kernel/log.ts";
import {
  activePromotionAt,
  comparedAs,
  effectiveEndedOf,
  endedOf,
  endingOf,
  latestBuilt,
  pendingDecision,
  poolOf,
  publicDraw,
  referenceOf,
  releasedFamiliesOf,
} from "../src/kernel/reports.ts";
import { taskSets } from "../src/kernel/task.ts";
import { asRecord, isNumber, isString, type JsonObject, keyIfDefined } from "../src/meta/json-shape.ts";
import { tallied } from "./helpers/tally.ts";

type Counts = readonly [number, number, number];
interface Reading {
  readonly reading: string;
  readonly tally: Counts;
  readonly old: Counts;
  readonly fresh: Counts;
}
interface State {
  readonly events: readonly LogEvent[];
  readonly decided: ScheduledAction;
}

const AT = "2026-11-21T00:00:00.000Z";
const STARTER = "start";
const PROMOTED_EVENT = "harness.promoted";
const REVERTED_EVENT = "harness.reverted";
const CHECKPOINT_EVENT = "build.checkpoint";
const REPORTED_EVENT = "comparison.reported";
const PLAN: Plan = {
  patience: 2,
  unprepared: false,
  practice: null,
  wanted: { target: 8, level: 0.1, solves: 2, judged: false },
  prompted: false,
  admits: [],
  left: null,
  promotions: null,
};
const READINGS: readonly [Reading, Reading, Reading, Reading, Reading] = [
  { reading: "step", tally: [8, 0, 0], old: [8, 0, 0], fresh: [0, 4, 4] },
  { reading: "no-step", tally: [2, 2, 4], old: [2, 4, 2], fresh: [2, 4, 2] },
  { reading: "no-step", tally: [0, 0, 8], old: [0, 0, 8], fresh: [0, 0, 8] },
  { reading: "no-step", tally: [0, 0, 8], old: [8, 0, 0], fresh: [8, 0, 0] },
  { reading: "not-scored", tally: [0, 0, 0], old: [0, 0, 0], fresh: [0, 0, 0] },
];
const event = (kind: EventKind, data: JsonObject): LogEvent => ({ at: AT, kind, data });
const heldOut = (version: string) => [
  event("task.proposed", { version, taskId: version }),
  event("task.gate", { version, gate: 1, outcome: "passed" }),
];
const frozenPair = (events: readonly LogEvent[], harness: string) =>
  event(CHECKPOINT_EVENT, { session: `b-${harness}`, harness, incumbent: referenceOf(events) ?? STARTER });

function compared(
  events: readonly LogEvent[],
  { fresh, old, id }: { readonly fresh: string; readonly old: string; readonly id?: string | undefined },
  readings: readonly Reading[] = READINGS,
  level = PLAN.wanted.level,
) {
  const session = id ?? `g${String(events.length)}`;
  const started =
    id === undefined ? [event("comparison.started", { session, old, fresh, starter: STARTER })] : [];
  return readings.map(({ reading, tally, old: oldValid, fresh: freshValid }) => [
    ...started,
    event(REPORTED_EVENT, {
      session,
      old,
      fresh,
      starter: STARTER,
      level,
      reading,
      ...tallied(...tally),
      versions: poolOf(events).frontier,
      valid: {
        old: [...oldValid],
        fresh: [...freshValid],
        informative: { old: oldValid[1], fresh: freshValid[1] },
      },
      setting: null,
    }),
  ]);
}

const READ = event("checker.read", { contract: "c", checks: "k", faults: [] });
const FROZEN = event("contract.frozen", { contract: "c", checks: "k" });

function answers(events: readonly LogEvent[], move: ScheduledAction, plan: Plan): LogEvent[][] {
  const id = `s${String(events.length)}`;
  switch (move.move) {
    case "accept":
      return [
        [READ, FROZEN],
        [event("checker.read", { contract: "c", checks: "k", faults: ["check-a: authored"] })],
      ];

    case "examine": {
      const fresh = Array.from({ length: 6 }, (_, at) => `${id}t${String(at)}`);
      const finished = (more: JsonObject) => event("exam.finished", { session: id, refused: [], ...more });
      return [
        [finished({ held: fresh, proposed: 6, ended: "finished" }), ...fresh.flatMap(heldOut)],
        [finished({ held: [], proposed: 0, ended: "finished" })],
        [finished({ held: [], proposed: 0, ended: "crashed", crash: "overloaded" })],
      ];
    }
    case "build": {
      const harness = `h${String(events.length)}`;
      const built = { session: id, harness, changed: true, ended: "finished" };
      return [
        [event("build.finished", { ...built, changed: false, ended: "crashed", crash: "x" })],
        [event("build.finished", built)],
        [frozenPair(events, harness)],
      ];
    }
    case "compare":
      return compared(
        events,
        { fresh: move.fresh, old: move.reference, id: move.id },
        READINGS,
        plan.wanted.level,
      );

    case "promote":
      return [[event(PROMOTED_EVENT, { harness: move.harness })]];

    case "prepare":
      return [[event("task.state", { versions: taskSets(events).held, state: "released" })]];

    case "draft":
    case "end":
      return [];
  }
}

const roomFor = (data: JsonObject) => {
  const informative = asRecord(asRecord(data.valid)?.informative)?.old;
  const floor = isNumber(data.level) && data.level > 0 && data.level < 1 ? minUnanimousTasks(data.level) : 1;
  return !isNumber(informative) || informative >= floor;
};

const reportsOf = (events: readonly LogEvent[]) =>
  events.flatMap(({ kind, data }, at) =>
    kind === REPORTED_EVENT && isString(data.old) && isString(data.fresh)
      ? [{ at, old: data.old, fresh: data.fresh, reading: data.reading, room: roomFor(data) }]
      : [],
  );

function broken(events: readonly LogEvent[], plan: Plan, decided: ScheduledAction): string | null {
  const reference = referenceOf(events) ?? STARTER;
  const reports = reportsOf(events);
  const promotedAt = events.findLastIndex(
    ({ kind }) => kind === PROMOTED_EVENT || kind === "harness.reverted",
  );
  const stopped = events.some(({ kind, data }) => kind === "campaign.word" && data.word === "stop");
  if (stopped && decided.move !== "end") return "a stop the operator left did not end the campaign";
  const spent = plan.left !== null && plan.left.dollars < plan.left.reserve;
  if (spent && !["end", "promote", "accept"].includes(decided.move)) {
    return `a ${decided.move} was chosen with less left than one solve's reserve`;
  }
  const owed = reports.some(
    ({ at, old, fresh, reading }) =>
      at > promotedAt && old === reference && fresh !== STARTER && reading === "step",
  );
  if (spent && owed && decided.move === "end" && decided.ending === "budget") {
    return "the budget ended the campaign before a step read was promoted";
  }
  const activeAt = activePromotionAt(events) ?? -1;
  const revertsInEpoch = events.filter(({ kind }, at) => at > activeAt && kind === "harness.reverted").length;
  const lastRevertAt = events.findLastIndex(({ kind }) => kind === "harness.reverted");
  const epochAt = Math.max(activeAt, lastRevertAt);
  const epoch = reports.filter(({ at, fresh }) => at > epochAt && fresh !== STARTER);
  const fruitless =
    epoch.filter(({ reading, room }) => reading === "no-step" && room).length + revertsInEpoch;
  if (fruitless > plan.patience) {
    return `${String(fruitless)} no-steps/reverts in one epoch, past a patience of ${String(plan.patience)}`;
  }
  const roomless =
    reports.length - 1 - reports.findLastIndex(({ reading, room }) => reading === "step" || room);
  if (roomless > plan.patience + 1) {
    return `${String(roomless)} readings in a row left nothing to gain, past a patience of ${String(plan.patience)}`;
  }
  if (decided.move === "promote") {
    const { harness } = decided;
    if (harness === reference || harness === STARTER) {
      return `promoted ${harness}, the reference or the starter`;
    }
    if (
      !reports.some(
        ({ at, old, fresh, reading }) =>
          at > promotedAt && fresh === harness && old === reference && reading === "step",
      )
    ) {
      return `promoted ${harness} without a step against the reference ${reference}`;
    }
  }
  if (decided.move === "compare" && decided.id === undefined) {
    const { fresh, reference: old } = decided;
    const pair = pendingDecision(events);
    if (pair === null || pair.fresh !== fresh || pair.old !== old)
      return `compared ${fresh} without freezing it`;
    if (poolOf(events).frontier.length < poweredFloor(plan.wanted.level, plan.wanted.target))
      return `compared ${fresh} on too few new tasks`;
    if (old === fresh) return `compared ${old} with itself`;
    if (old !== reference) return `compared against ${old}, which is not the reference ${reference}`;
    const last = reports.findLast((one) => one.old === old && one.fresh === fresh);
    if (last?.reading === "step") {
      return `compared ${fresh} again after it read a step, instead of promoting it`;
    }
    if (last?.reading === "no-step" && last.room) {
      return `drew ${fresh} against ${old} again after a no-step with room`;
    }
  }
  return null;
}

function explore(start: readonly LogEvent[], plan: Plan, depth: number, chained: boolean): State[] {
  const seen: State[] = [];
  let frontier: (readonly LogEvent[])[] = [
    [
      event("campaign.opened", { patience: plan.patience, starter: STARTER, freshIncumbent: true, chained }),
      ...start,
    ],
  ];
  for (let step = 0; step <= depth; step += 1) {
    const layer = frontier.map((events) => ({ events, decided: nextAction(events, plan) }));
    seen.push(...layer);
    frontier = layer.flatMap(({ events, decided }) =>
      answers(events, decided, plan).map((written) => [...events, ...written]),
    );
  }
  return seen;
}

const OPENED = [READ, FROZEN, ...Array.from({ length: 8 }, (_, at) => `v${String(at)}`).flatMap(heldOut)];
const PAIRED = [...OPENED, frozenPair([], "h1")];
const WRITTEN = [...PAIRED, ...Array.from({ length: 8 }, (_, at) => `w${String(at)}`).flatMap(heldOut)];
const firstReading = (reading: Reading) =>
  compared(WRITTEN, { fresh: "h1", old: STARTER }, [reading])[0] ?? [];
const PROMOTED = [...WRITTEN, ...firstReading(READINGS[0]), event(PROMOTED_EVENT, { harness: "h1" })];
const ROOM_LEFT = [...WRITTEN, ...firstReading(READINGS[1])];
const NO_ROOM = [...WRITTEN, ...firstReading(READINGS[2])];

const STARTS: readonly { name: string; start: readonly LogEvent[]; plan: Plan; depth: number }[] = [
  { name: "an empty log", start: [], plan: PLAN, depth: 7 },
  { name: "a drafted exam from a prompt", start: [], plan: { ...PLAN, prompted: true }, depth: 3 },
  { name: "an opened exam", start: OPENED, plan: PLAN, depth: 7 },
  { name: "a frozen pair", start: PAIRED, plan: PLAN, depth: 6 },
  { name: "an opened exam with practice owed", start: OPENED, plan: { ...PLAN, practice: 1 }, depth: 4 },
  {
    name: "an opened exam and a cap of one promotion",
    start: OPENED,
    plan: { ...PLAN, promotions: 1 },
    depth: 4,
  },
  { name: "a promotion", start: PROMOTED, plan: PLAN, depth: 7 },
  {
    name: "a task gated right after a promotion",
    start: [
      ...PROMOTED.slice(0, -1),
      event("task.proposed", { version: "late", taskId: "late" }),
      ...PROMOTED.slice(-1),
      event("task.gate", { version: "late", gate: 1, outcome: "passed" }),
    ],
    plan: PLAN,
    depth: 4,
  },
  { name: "a no-step that left room", start: ROOM_LEFT, plan: PLAN, depth: 7 },
  { name: "a no-step that left no room", start: NO_ROOM, plan: PLAN, depth: 7 },
  { name: "a patience of three", start: ROOM_LEFT, plan: { ...PLAN, patience: 3 }, depth: 7 },
  {
    name: "a comparison cut before it reported",
    start: [...WRITTEN, ...firstReading(READINGS[1]).slice(0, 1)],
    plan: PLAN,
    depth: 3,
  },
  { name: "a spent budget", start: OPENED, plan: { ...PLAN, left: { dollars: 1, reserve: 5 } }, depth: 2 },
  {
    name: "a step read and a spent budget",
    start: [...WRITTEN, ...firstReading(READINGS[0])],
    plan: { ...PLAN, left: { dollars: 1, reserve: 5 } },
    depth: 2,
  },
  {
    name: "a stop left",
    start: [...PROMOTED, event("campaign.word", { word: "stop" })],
    plan: PLAN,
    depth: 2,
  },
];

const SEARCHED = STARTS.map(({ name, start, plan, depth }) => ({
  name,
  plan,
  depth,
  states: [false, true].flatMap((chained) => explore(start, plan, depth, chained)),
}));
const ALL = SEARCHED.flatMap(({ states }) => states);
const SAMPLED = SEARCHED.flatMap(({ name, plan, states }) =>
  [...Map.groupBy(states, ({ decided }) => `${name} ${decided.code} ${decided.move}`).values()].flatMap(
    (group) => group.slice(0, 25).map((state) => ({ plan, ...state })),
  ),
);

describe("the folds the table and the operator read", () => {
  it("read a campaign's ending from its last event alone, with an empty reason where it names none", () => {
    const ended = (ending?: string, why?: string) =>
      event("campaign.ended", { ...keyIfDefined("ending", ending), ...keyIfDefined("why", why) });
    for (const [before, prior] of [
      [[], null],
      [[ended("stop", "asked")], { ending: "stop", why: "asked" }],
    ] as const) {
      for (const [last, expectedStrict, expectedEffective = expectedStrict] of [
        [[], prior],
        [[event("campaign.word", { word: "go" })], null, prior],
        [[event("campaign.word", { word: "pause" }), event("campaign.word", { word: "go" })], null, prior],
        [[event("campaign.ended", { ending: 1 })], null],
        [[event("campaign.ended", { ending: "stop", why: false })], { ending: "stop", why: "" }],
        [[event("build.started", {})], null],
        [[ended()], null],
        [[ended(undefined, "spent")], null],
        [[ended("budget")], { ending: "budget", why: "" }],
        [[ended("budget", "spent")], { ending: "budget", why: "spent" }],
      ] as const) {
        const log = [...before, ...last];
        expect(endedOf(log)).toEqual(expectedStrict);
        expect(effectiveEndedOf(log)).toEqual(expectedEffective);
        expect(endingOf(log)).toBe(expectedEffective?.ending ?? null);
      }
    }
  });

  it("list every comparison that measured a harness as the new side, at its first place and its last reading", () => {
    const readings = ["h2", "h3"].flatMap((fresh) =>
      [undefined, "base"].flatMap((old) => [undefined, "step"].map((reading) => ({ fresh, old, reading }))),
    );
    const log = readings.map(({ fresh, old, reading }, at) =>
      event(REPORTED_EVENT, {
        session: `b-${String(at)}`,
        fresh,
        ...keyIfDefined("old", old),
        ...keyIfDefined("reading", reading),
      }),
    );
    const reread = event(REPORTED_EVENT, { session: "b-0", fresh: "h2", old: "base", reading: "no-step" });
    for (const harness of ["h2", "h3", "h9"]) {
      const expected = readings.flatMap(({ fresh, old, reading }, at) =>
        fresh === harness && old !== undefined && reading !== undefined
          ? [{ comparison: `b-${String(at)}`, against: old, reading }]
          : [],
      );
      expect(comparedAs(log, harness)).toEqual(expected);
      expect(comparedAs([...log, reread], harness)).toEqual(
        harness === "h2"
          ? [{ comparison: "b-0", against: "base", reading: "no-step" }, ...expected]
          : expected,
      );
    }
  });

  it("open the next Builder session on a harness promoted while the session ran, though it restored its parent", () => {
    const finished = (session: string, harness: string, changed: boolean) =>
      event("build.finished", { session, harness, changed, ended: "finished" });
    const frozen = event("build.checkpoint", { session: "b-1", harness: "B" });
    const restored = [finished("b-0", "P", true), frozen, finished("b-1", "P", false)];
    expect(latestBuilt(restored)).toBe("P");
    expect(
      latestBuilt(restored.toSpliced(2, 0, event(PROMOTED_EVENT, { harness: "B", from: STARTER }))),
    ).toBe("B");
  });
});

function cond(task: string, harness: string) {
  const condition = {
    contract: "c",
    harness,
    task,
    model: "m",
    effort: "high",
    prices: { m: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
    runtime: {},
    compaction: "off" as const,
    solverTools: "s",
    verifierTools: "v",
    sandbox: "p",
    limits: { wallSeconds: 60, turns: 10, shellDefaultSeconds: 10, shellMaxSeconds: 20, concurrency: 1 },
    host: "h",
    side: "test" as const,
  };
  const id = hashJsonValue(condition);
  return { id, setting: settingId(condition), recorded: event("condition.recorded", { id, condition }) };
}

describe("the decision table, searched", () => {
  for (const { name, plan, depth, states } of SEARCHED) {
    it(`holds every invariant on the ${String(states.length)} logs reachable from ${name} within ${String(depth)} moves`, () => {
      const faults = states.flatMap(({ events, decided }) => {
        const fault = broken(events, plan, decided);
        return fault === null
          ? []
          : [{ fault, last: events.slice(-3).map(({ kind }) => kind), decided: decided.code }];
      });
      expect(faults.slice(0, 3)).toEqual([]);
    });
  }

  it("ends on the operator's stop, and on a spent budget all but a move that bills nothing, wherever each row answered", () => {
    const stop = event("campaign.word", { word: "stop" });
    for (const { plan, events, decided } of SAMPLED) {
      const spent = { ...plan, left: { dollars: 1, reserve: 5 } };
      const stopped = [...events, stop];
      expect(broken(stopped, plan, nextAction(stopped, plan))).toBeNull();
      const tight = nextAction(events, spent);
      expect(broken(events, spent, tight)).toBeNull();
      if (decided.move === "accept") expect(tight.move).toBe("accept");
    }
  });

  it("partitions the held tasks into the pool's lists", () => {
    let frontier = 0;
    for (const { events } of SAMPLED) {
      const { held } = taskSets(events);
      const pool = poolOf(events);
      frontier += pool.frontier.length;
      const pair = pendingDecision(events)?.after ?? -1;
      const written = new Set(
        events.flatMap(({ kind, data }, at) => (kind === "task.proposed" && at > pair ? [data.version] : [])),
      );
      expect(pool.frontier).toEqual(
        held.filter((task) => written.has(task) && !pool.awaitingReview.includes(task)),
      );
    }
    expect(frontier).toBeGreaterThan(0);
  });

  it("doubts a task set aside on the reference's rejection until that rejection is ruled the solver's", () => {
    const { recorded, id } = cond("d-1", STARTER);
    const aside = (labels: JsonObject) => [
      ...heldOut("d-1"),
      recorded,
      event("comparison.started", { session: "g-d", old: STARTER, fresh: "h1", starter: STARTER }),
      event("solve.started", { solve: "o-d-1", condition: id, comparison: "g-d" }),
      event("solve.finished", { solve: "o-d-1", ending: { outcome: "fail", kind: "rejected" } }),
      event(REPORTED_EVENT, {
        session: "g-d",
        old: STARTER,
        fresh: "h1",
        starter: STARTER,
        scored: null,
        versions: [],
        reading: "not-scored",
        aside: ["d-1"],
        settled: { labels },
      }),
    ];
    const lists = (labels: JsonObject) => {
      const { frontier, awaitingReview } = poolOf(aside(labels));
      return { frontier, awaitingReview };
    };
    expect([lists({}), lists({ "o-d-1": "check-defect" }), lists({ "o-d-1": "solver-fail" })]).toEqual([
      { frontier: [], awaitingReview: ["d-1"] },
      { frontier: [], awaitingReview: ["d-1"] },
      { frontier: ["d-1"], awaitingReview: [] },
    ]);
  });

  it("keeps a frozen pair waiting until its own comparison or a change of reference", () => {
    const opened = event("campaign.opened", { starter: STARTER, freshIncumbent: true });
    const frozen = event(CHECKPOINT_EVENT, { harness: "h1", incumbent: STARTER });
    const report = (old: string, fresh: string) =>
      event(REPORTED_EVENT, { session: "g-1", old, fresh, scored: null, versions: [] });
    const until = [opened, ...heldOut("early"), frozen];
    const pair = { after: 3, old: STARTER, fresh: "h1" };
    for (const [later, waits] of [
      [[], pair],
      [[event(CHECKPOINT_EVENT, { harness: "h2" })], pair],
      [[report(STARTER, "h2")], pair],
      [[report("h0", "h1")], pair],
      [[report(STARTER, "h1")], null],
      [[event(PROMOTED_EVENT, { harness: "h2", from: STARTER })], null],
      [[event(REVERTED_EVENT, { harness: STARTER, from: "h2" })], null],
      [[event(CHECKPOINT_EVENT, { harness: null, incumbent: STARTER })], null],
    ] as const) {
      const events = [...until, ...later, ...heldOut("late")];
      expect(pendingDecision(events)).toEqual(waits);
      expect(poolOf(events).frontier).toEqual(waits === null ? ["early", "late"] : ["late"]);
      expect(poolOf(events, pair.after).frontier).toEqual([]);
    }
    expect(pendingDecision([opened, report(STARTER, "h1")])).toBeNull();
    expect(pendingDecision([report(STARTER, "h1"), frozen])).not.toBeNull();
    expect(publicDraw(until, ["early", "early", "unknown"], "seed").toSorted()).toEqual(["early", "unknown"]);
  });

  it("reaches every row, every kind of move and every ending the table names", () => {
    const rows = new Set(ALL.map(({ decided }) => decided.code));
    expect([...rows].toSorted()).toEqual(
      ["bound", "build", "decision", "exam", "no-room", "step", "stop", "tasks", "unfinished"].toSorted(),
    );
    expect([...new Set(ALL.map(({ decided }) => decided.move))].toSorted()).toEqual([
      "accept",
      "build",
      "compare",
      "draft",
      "end",
      "examine",
      "prepare",
      "promote",
    ]);
    const endings = ALL.flatMap(({ decided }) => (decided.move === "end" ? [decided.ending] : []));
    expect([...new Set(endings)].toSorted()).toEqual([
      "budget",
      "environment",
      "exam",
      "no-room",
      "operator",
      "stop",
    ]);
  });

  it("promotes a step at once, though the comparison left the reference no room", () => {
    const won = ALL.filter(({ events }) => events.at(-1)?.data.reading === "step");
    expect(new Set(won.map(({ decided }) => decided.move))).toEqual(new Set(["promote"]));
  });

  it("keeps inherited tasks from triggering empty-campaign examine, and preserves sticky roomful counts in stopRule", () => {
    const held = (version: string): LogEvent[] => [
      event("task.proposed", { version }),
      event("task.gate", { version, gate: 1, outcome: "passed" }),
    ];
    const inheritedOnly: LogEvent[] = [
      READ,
      event("contract.frozen", { contract: "c", checks: "k" }),
      ...held("t-old"),
      event(PROMOTED_EVENT, { harness: "h1", from: STARTER, rests: [] }),
    ];
    const move = nextAction(inheritedOnly, { ...PLAN, practice: 0 });
    expect(move.why).not.toContain("the campaign holds no task");

    const sticky: LogEvent[] = [
      event("build.checkpoint", { session: "b-1", harness: "h1" }),
      event(REPORTED_EVENT, {
        session: "g-1",
        old: STARTER,
        fresh: "h1",
        starter: STARTER,
        versions: ["t-1", "t-2"],
        reading: "no-step",
        scored: { wins: 1, losses: 1, ties: 0, p: 0.75, unsolved: 0 },
        valid: { old: [1, 1, 0], fresh: [1, 1, 0] },
        aside: [],
      }),
      event(REPORTED_EVENT, {
        session: "g-2",
        old: STARTER,
        fresh: "h1",
        starter: STARTER,
        versions: ["t-1", "t-2"],
        reading: "no-step",
        scored: { wins: 0, losses: 0, ties: 2, p: 1, unsolved: 0 },
        valid: { old: [0, 0, 2], fresh: [0, 0, 2], informative: { old: 0, fresh: 0 } },
        aside: [],
      }),
    ];
    expect(stopRule(sticky)).toMatchObject({ sinceStep: 1 });
  });

  it("keeps prior-epoch tasks out of the frontier", () => {
    const solve = (
      id: string,
      condition: string,
      comparison: string,
      outcome: "pass" | "fail" | "rejected",
    ) => [
      event("solve.started", { solve: id, condition, comparison }),
      event("solve.finished", {
        solve: id,
        ending:
          outcome === "pass"
            ? { outcome: "pass" }
            : { outcome: "fail", kind: outcome === "fail" ? "no-answer" : "rejected" },
      }),
    ];

    const priorTasks = ["old-1", "old-2", "old-3", "old-4"];
    const epochTasks = ["cur-1", "cur-2", "cur-3", "cur-4"];
    const g1Solves = priorTasks.flatMap((task, index) => {
      const cOld = cond(task, STARTER);
      const cFresh = cond(task, "h1");
      return [
        cOld.recorded,
        cFresh.recorded,
        ...solve(`g1-o-${String(index)}`, cOld.id, "g-1", "fail"),
        ...solve(`g1-f-${String(index)}`, cFresh.id, "g-1", "fail"),
      ];
    });
    const g2Solves = epochTasks.flatMap((task, index) => {
      const cOld = cond(task, "h1");
      const cFresh = cond(task, STARTER);
      return [
        cOld.recorded,
        cFresh.recorded,
        ...solve(`g2-o-${String(index)}`, cOld.id, "g-2", index < 2 ? "pass" : "fail"),
        ...(index === 3
          ? []
          : solve(
              `g2-n-${String(index)}`,
              cOld.id,
              "g-2",
              index === 1 ? "pass" : index === 2 ? "rejected" : "fail",
            )),
        ...solve(`g2-f-${String(index)}`, cFresh.id, "g-2", "fail"),
      ];
    });
    const { setting } = cond("old-1", "h1");
    const crossEpoch: LogEvent[] = [
      ...priorTasks.flatMap(heldOut),
      ...g1Solves,
      event(REPORTED_EVENT, {
        session: "g-1",
        old: STARTER,
        fresh: "h1",
        starter: STARTER,
        setting,
        solves: 1,
        versions: priorTasks,
        reading: "step",
        scored: { wins: 4, losses: 0, ties: 0, p: 0.06, unsolved: 0 },
        valid: { old: [4, 0], fresh: [4, 0] },
        aside: [],
      }),
      event("task.state", { version: "old-1", state: "released" }),
      event(PROMOTED_EVENT, { harness: "h1", from: STARTER, rests: [] }),
      ...epochTasks.flatMap(heldOut),
      event("comparison.started", { session: "g-2", old: "h1", fresh: STARTER, starter: STARTER }),
      ...g2Solves,
      event(REPORTED_EVENT, {
        session: "g-2",
        old: "h1",
        fresh: STARTER,
        starter: STARTER,
        setting,
        solves: 2,
        versions: epochTasks,
        reading: "no-step",
        scored: { wins: 0, losses: 0, ties: 4, p: 1, unsolved: 4 },
        valid: { old: [4, 0], fresh: [4, 0] },
        aside: [],
      }),
    ];
    const pool = poolOf(crossEpoch);
    expect(pool.frontier).toEqual(epochTasks);
  });

  it("resets pre-revert no-step patience at harness.reverted while bounding revert cycles and preserving checkpoints", () => {
    const reportRow = (session: string, fresh: string, reading: "step" | "no-step") =>
      event(REPORTED_EVENT, {
        session,
        old: STARTER,
        fresh,
        starter: STARTER,
        versions: ["t1"],
        reading,
        scored: { wins: reading === "step" ? 6 : 0, losses: 0, ties: reading === "step" ? 0 : 6 },
        valid: { old: [0, 6, 0], fresh: [0, 6, 0], informative: { old: 6, fresh: 6 } },
      });
    const beforeRevert: LogEvent[] = [
      event("campaign.opened", { patience: 3 }),
      event(CHECKPOINT_EVENT, { session: "b-1", harness: "h1" }),
      reportRow("g-1", "h1", "no-step"),
      event(CHECKPOINT_EVENT, { session: "b-2", harness: "h2" }),
      reportRow("g-2", "h2", "no-step"),
      event(CHECKPOINT_EVENT, { session: "b-3", harness: "h3" }),
      reportRow("g-3", "h3", "step"),
      event(PROMOTED_EVENT, { harness: "h3", from: STARTER, rests: [] }),
    ];
    expect(stopRule(beforeRevert)).toEqual({ sinceStep: 0, stop: false });
    const afterRevert: LogEvent[] = [
      ...beforeRevert,
      event(REVERTED_EVENT, { harness: STARTER, from: "h3", reason: "unconfirmed" }),
    ];
    expect(stopRule(afterRevert)).toEqual({ sinceStep: 1, stop: false });
    const afterOneMore: LogEvent[] = [
      ...afterRevert,
      event(CHECKPOINT_EVENT, { session: "b-4", harness: "h4" }),
      reportRow("g-4", "h4", "no-step"),
    ];
    expect(stopRule(afterOneMore)).toEqual({ sinceStep: 2, stop: false });
    const threeReverts: LogEvent[] = [
      ...afterRevert,
      event(CHECKPOINT_EVENT, { session: "b-4", harness: "h4" }),
      reportRow("g-4", "h4", "step"),
      event(PROMOTED_EVENT, { harness: "h4", from: STARTER, rests: [] }),
      event(REVERTED_EVENT, { harness: STARTER, from: "h4", reason: "unconfirmed" }),
      event(CHECKPOINT_EVENT, { session: "b-5", harness: "h5" }),
      reportRow("g-5", "h5", "step"),
      event(PROMOTED_EVENT, { harness: "h5", from: STARTER, rests: [] }),
      event(REVERTED_EVENT, { harness: STARTER, from: "h5", reason: "unconfirmed" }),
    ];
    expect(stopRule(threeReverts)).toEqual({ sinceStep: 3, stop: true });
  });

  it("closes what a family held at its release and counts what is written for it later, across retirement, promotion, and reversion", () => {
    const taskEv = (version: string, family: string): LogEvent[] => [
      event("task.proposed", { version, taskId: version, family }),
      event("task.gate", { version, gate: 1, outcome: "passed" }),
    ];
    const base: LogEvent[] = [
      event("campaign.opened", { starter: STARTER }),
      ...taskEv("a1", "fam-a"),
      ...taskEv("a2", "fam-a"),
      ...taskEv("a0", "Fam-A"),
      ...taskEv("b1", "fam-b"),
      ...taskEv("b2", "fam-b"),
    ];
    expect(poolOf(base).frontier).toContain("a0");
    const released: LogEvent[] = [
      ...base,
      event("task.state", { version: "a1", state: "released" }),
      event("task.state", { version: "a2", state: "released" }),
    ];
    expect([...releasedFamiliesOf(released).keys()]).toEqual(["fam-a"]);
    const respelled = new Map([...familiesOf(released)].map(([task]) => [task, " Fam-A"] as const));
    expect([...releasedFamiliesOf(released, respelled).keys()]).toEqual(["fam-a"]);
    expect(poolOf(released).frontier).toEqual(["b1", "b2"]);

    const reauthored: LogEvent[] = [...released, ...taskEv("a3", "fam-a"), ...taskEv("c1", "fam-c")];
    expect(poolOf(reauthored).frontier).toEqual(["b1", "b2", "a3", "c1"]);
    expect(scoredSet(reauthored, 10, "c-hash").tasks).toContain("a3");

    const practised = ["p1", "p2", "p3"].flatMap((kind) => [
      ...taskEv(`${kind}-0`, kind),
      event("task.state", { version: `${kind}-0`, state: "released" }),
    ]);
    const returning = Array.from({ length: 10 }, (_, i) =>
      taskEv(`back-${String(i)}`, `p${String((i % 3) + 1)}`),
    );
    const unseen = Array.from({ length: 10 }, (_, i) => taskEv(`new-${String(i)}`, `kind-${String(i)}`));
    const mixed: LogEvent[] = [...base.slice(0, 1), ...practised, ...returning.flat(), ...unseen.flat()];
    const newFirst = Array.from({ length: 200 }, (_, seed) => {
      const { tasks } = scoredSet(mixed, 20, `c-${String(seed)}`);
      expect(new Set(tasks).size).toBe(20);
      return tasks.slice(0, 10).filter((version) => version.startsWith("new-")).length;
    });
    const share = newFirst.reduce((sum, one) => sum + one, 0) / 2000;
    expect(share).toBeGreaterThan(0.45);
    expect(share).toBeLessThan(0.55);
    expect(
      poolOf([...reauthored, event("task.state", { version: "a3", state: "released" })]).frontier,
    ).toEqual(["b1", "b2", "c1"]);
    const hist = taskHistory(reauthored, [
      { taskId: "a1", family: "fam-a" },
      { taskId: "b1", family: "fam-b" },
    ]);
    expect(hist.metrics.releasedFamilies).toEqual(["fam-a"]);
    expect(hist.reviews).toContain("fam-a");

    const retiredAndPromoted: LogEvent[] = [
      ...reauthored,
      event("task.state", { version: "a1", state: "disputed" }),
      event("task.state", { version: "a2", state: "disputed" }),
      event(PROMOTED_EVENT, { harness: "h1", from: STARTER }),
      ...taskEv("a4", "fam-a"),
      ...taskEv("d1", "fam-d"),
    ];
    expect([...releasedFamiliesOf(retiredAndPromoted).keys()]).toEqual(["fam-a"]);
    expect(poolOf(retiredAndPromoted).frontier).toEqual(["a4", "d1"]);

    const reverted: LogEvent[] = [
      ...retiredAndPromoted,
      event(REVERTED_EVENT, { harness: STARTER, from: "h1" }),
      ...taskEv("a5", "fam-a"),
      ...taskEv("e1", "fam-e"),
    ];
    expect([...releasedFamiliesOf(reverted).keys()]).toEqual(["fam-a"]);
    expect(poolOf(reverted).frontier).toEqual(["b1", "b2", "a3", "c1", "a4", "d1", "a5", "e1"]);
  });

  it("compares a frozen pair once >= floor tasks exist and keeps incumbentOnly promotions free of automatic starter reversion", () => {
    const freshPlan = { ...PLAN, wanted: { ...PLAN.wanted, target: 20 } };
    const admitTask = (v: string): LogEvent[] => [
      event("task.proposed", { version: v, taskId: v, family: `fam-${v}` }),
      event("task.gate", { version: v, gate: 1, outcome: "passed" }),
    ];
    const base: LogEvent[] = [
      event("campaign.opened", { freshIncumbent: true, starter: STARTER }),
      event("exam.drafted", { session: "d-1" }),
      event("contract.frozen", { contract: "c", checks: "k" }),
    ];
    const p1Tasks = Array.from({ length: 16 }, (_, i) => `p1-${String(i)}`);
    const opening = { ...freshPlan, practice: 1, patience: 1 };
    expect(nextAction(base, opening)).toMatchObject({ move: "examine", code: "tasks" });
    const ready = [...base, ...admitTask("p-0")];
    const released = [...ready, event("task.state", { version: "p-0", state: "released" })];
    expect(
      [ready, [...released, ...admitTask("p-1")], released].map((events) => nextAction(events, opening).move),
    ).toEqual(["prepare", "prepare", "build"]);
    expect(nextAction(ready, { ...opening, practice: 0 }).move).toBe("build");
    const frozen: LogEvent[] = [
      ...base,
      event(CHECKPOINT_EVENT, { session: "b-1", harness: "h1", incumbent: STARTER }),
      ...p1Tasks.flatMap(admitTask),
      event("exam.finished", { session: "x-2", ended: "finished", held: p1Tasks }),
    ];
    expect(nextAction(frozen, freshPlan)).toMatchObject({
      move: "compare",
      code: "decision",
      fresh: "h1",
      reference: STARTER,
    });
    expect(
      nextAction([...frozen, event("campaign.word", { word: "tasks", why: "more" })], freshPlan),
    ).toMatchObject({ move: "examine", code: "decision", answers: [frozen.length] });
    const underway = event("comparison.started", {
      session: "g-open",
      old: STARTER,
      fresh: "h1",
      starter: STARTER,
    });
    expect(nextAction([...frozen, underway], freshPlan)).toMatchObject({ move: "compare", id: "g-open" });

    const twoPromos: LogEvent[] = [
      ...base,
      ...admitTask("p-0"),
      event("task.state", { version: "p-0", state: "released" }),
      event("comparison.started", {
        session: "g-1",
        old: STARTER,
        fresh: "h1",
        starter: STARTER,
        level: 0.1,
      }),
      event(REPORTED_EVENT, {
        session: "g-1",
        old: STARTER,
        fresh: "h1",
        starter: STARTER,
        level: 0.1,
        reading: "step",
        versions: ["t-1"],
        scored: { wins: 12, losses: 1, ties: 7, differences: Array.from({ length: 12 }, () => 50) },
      }),
      event(PROMOTED_EVENT, { harness: "h1", from: STARTER }),
      event("comparison.started", { session: "g-2", old: "h1", fresh: "h2", starter: STARTER, level: 0.1 }),
      event(REPORTED_EVENT, {
        session: "g-2",
        old: "h1",
        fresh: "h2",
        starter: STARTER,
        level: 0.1,
        reading: "step",
        versions: ["t-2"],
        scored: { wins: 12, losses: 1, ties: 7, differences: Array.from({ length: 12 }, () => 50) },
      }),
      event(PROMOTED_EVENT, { harness: "h2", from: "h1" }),
    ];
    expect(epochsOf(twoPromos).at(-1)).toMatchObject({
      reference: "h2",
      incumbentOnly: true,
      confirmed: false,
    });
    expect(nextAction(twoPromos, freshPlan)).toMatchObject({ move: "build" });
    expect(tasksToAskFor(base, { ...freshPlan, practice: 4 })).toBe(0);
    const closedComp = (id: string, over: JsonObject = {}) => [
      event("comparison.started", {
        session: id,
        old: "h2",
        fresh: `c-${id}`,
        starter: STARTER,
        level: 0.05,
      }),
      event(REPORTED_EVENT, {
        session: id,
        old: "h2",
        fresh: `c-${id}`,
        starter: STARTER,
        level: 0.05,
        reading: "no-step",
        versions: ["v-1", "v-2"],
        valid: { old: [0, 0, 2], fresh: [0, 0, 2], informative: { old: 0, fresh: 0 } },
        ...over,
      }),
    ];
    const screened = [...twoPromos, ...closedComp("g-3", { screened: true }), ...closedComp("g-4")];
    expect(nextAction(screened, { ...freshPlan, patience: 2 }).move).toBe("build");
    const rebuilt = event("build.finished", {
      session: "b-2",
      harness: "c-g-4",
      changed: true,
      ended: "finished",
    });
    const writtenSince = [...screened, rebuilt, ...p1Tasks.flatMap(admitTask)];
    expect(nextAction(writtenSince, { ...freshPlan, patience: 2 }).move).toBe("build");
    const saturated = [...twoPromos, ...closedComp("g-3"), ...closedComp("g-4"), ...closedComp("g-5")];
    expect(nextAction(saturated, { ...freshPlan, patience: 3 })).toMatchObject({
      move: "end",
      code: "no-room",
    });
  });
});
