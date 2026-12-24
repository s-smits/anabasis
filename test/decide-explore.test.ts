import { hashJsonValue } from "../src/meta/digest.ts";
import { settingId } from "../src/kernel/solves.ts";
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
  wanted: { target: 8, level: 0.1, solves: 2 },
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
const heldOut = (version: string, more: JsonObject = {}) => [
  event("task.proposed", { version, taskId: version, ...more }),
  event("task.gate", { version, gate: 1, outcome: "passed" }),
];
const released = (version: string) => event("task.state", { version, state: "released" });
const checkpoint = (session: string, harness: string) => event(CHECKPOINT_EVENT, { session, harness });
const started = (session: string, old: string, fresh: string, more: JsonObject = {}) =>
  event("comparison.started", { session, old, fresh, starter: STARTER, ...more });
const report = (session: string, old: string, fresh: string, more: JsonObject = {}) =>
  event(REPORTED_EVENT, { session, old, fresh, starter: STARTER, ...more });
const promoted = (harness: string, from = STARTER) => event(PROMOTED_EVENT, { harness, from });
const reverted = (from: string) => event(REVERTED_EVENT, { harness: STARTER, from });
const frozenPair = (events: readonly LogEvent[], harness: string) =>
  event(CHECKPOINT_EVENT, { session: `b-${harness}`, harness, incumbent: referenceOf(events) ?? STARTER });

function compared(
  events: readonly LogEvent[],
  { fresh, old, id }: { readonly fresh: string; readonly old: string; readonly id?: string | undefined },
  readings: readonly Reading[] = READINGS,
  level = PLAN.wanted.level,
) {
  const session = id ?? `g${String(events.length)}`;
  const opened = id === undefined ? [started(session, old, fresh)] : [];
  return readings.map(({ reading, tally, old: oldValid, fresh: freshValid }) => [
    ...opened,
    report(session, old, fresh, {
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
        [
          finished({ held: fresh, proposed: 6, ended: "finished" }),
          ...fresh.flatMap((version) => heldOut(version)),
        ],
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
  const promotedAt = events.findLastIndex(({ kind }) => kind === PROMOTED_EVENT || kind === REVERTED_EVENT);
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
  const revertsInEpoch = events.filter(({ kind }, at) => at > activeAt && kind === REVERTED_EVENT).length;
  const lastRevertAt = events.findLastIndex(({ kind }) => kind === REVERTED_EVENT);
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

function explore(start: readonly LogEvent[], plan: Plan, depth: number): State[] {
  const seen: State[] = [];
  let frontier: (readonly LogEvent[])[] = [
    [event("campaign.opened", { patience: plan.patience, starter: STARTER, freshIncumbent: true }), ...start],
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

const OPENED = [
  READ,
  FROZEN,
  ...Array.from({ length: 8 }, (_, at) => `v${String(at)}`).flatMap((version) => heldOut(version)),
];
const PAIRED = [...OPENED, frozenPair([], "h1")];
const WRITTEN = [
  ...PAIRED,
  ...Array.from({ length: 8 }, (_, at) => `w${String(at)}`).flatMap((version) => heldOut(version)),
];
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
  states: explore(start, plan, depth),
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
    const log = [
      report("b-0", "base", "h2", { reading: "step" }),
      event(REPORTED_EVENT, { session: "b-1", fresh: "h2", reading: "step" }),
      report("b-2", "base", "h2"),
      report("b-3", "h2", "h3", { reading: "no-step" }),
      report("b-4", "h9", "h2", { reading: "no-step" }),
    ];
    const last = { comparison: "b-4", against: "h9", reading: "no-step" };
    expect(comparedAs(log, "h2")).toEqual([{ comparison: "b-0", against: "base", reading: "step" }, last]);
    expect(comparedAs(log, "h3")).toEqual([{ comparison: "b-3", against: "h2", reading: "no-step" }]);
    expect(comparedAs(log, "base")).toEqual([]);
    const reread = report("b-0", "base", "h2", { reading: "no-step" });
    expect(comparedAs([...log, reread], "h2")).toEqual([
      { comparison: "b-0", against: "base", reading: "no-step" },
      last,
    ]);
  });

  it("open the next Builder session on a harness promoted while the session ran, though it restored its parent", () => {
    const finished = (session: string, harness: string, changed: boolean) =>
      event("build.finished", { session, harness, changed, ended: "finished" });
    const restored = [finished("b-0", "P", true), checkpoint("b-1", "B"), finished("b-1", "P", false)];
    expect(latestBuilt(restored)).toBe("P");
    expect(latestBuilt(restored.toSpliced(2, 0, promoted("B")))).toBe("B");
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
    const lists = (labels: JsonObject) => {
      const { frontier, awaitingReview } = poolOf([
        ...heldOut("d-1"),
        recorded,
        started("g-d", STARTER, "h1"),
        event("solve.started", { solve: "o-d-1", condition: id, comparison: "g-d" }),
        event("solve.finished", { solve: "o-d-1", ending: { outcome: "fail", kind: "rejected" } }),
        report("g-d", STARTER, "h1", {
          scored: null,
          versions: [],
          reading: "not-scored",
          aside: ["d-1"],
          settled: { labels },
        }),
      ]);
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
    const read = (old: string, fresh: string) => report("g-1", old, fresh, { scored: null, versions: [] });
    const until = [opened, ...heldOut("early"), frozen];
    const pair = { after: 3, old: STARTER, fresh: "h1" };
    for (const [later, waits] of [
      [[], pair],
      [[event(CHECKPOINT_EVENT, { harness: "h2" })], pair],
      [[read(STARTER, "h2")], pair],
      [[read("h0", "h1")], pair],
      [[read(STARTER, "h1")], null],
      [[promoted("h2")], null],
      [[reverted("h2")], null],
      [[event(CHECKPOINT_EVENT, { harness: null, incumbent: STARTER })], null],
    ] as const) {
      const events = [...until, ...later, ...heldOut("late")];
      expect(pendingDecision(events)).toEqual(waits);
      expect(poolOf(events).frontier).toEqual(waits === null ? ["early", "late"] : ["late"]);
      expect(poolOf(events, pair.after).frontier).toEqual([]);
    }
    expect(pendingDecision([opened, read(STARTER, "h1")])).toBeNull();
    expect(pendingDecision([read(STARTER, "h1"), frozen])).not.toBeNull();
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

  it("asks for no exam where only inherited tasks are held, and counts readings with room since the last step", () => {
    const inherited = [READ, FROZEN, ...heldOut("t-old"), promoted("h1")];
    expect(nextAction(inherited, { ...PLAN, practice: 0 }).why).not.toContain("the campaign holds no task");
    const read = (session: string, valid: JsonObject) =>
      report(session, STARTER, "h1", { versions: ["t-1", "t-2"], reading: "no-step", valid });
    const roomless = { old: [0, 0, 2], fresh: [0, 0, 2], informative: { old: 0, fresh: 0 } };
    expect(
      stopRule([
        checkpoint("b-1", "h1"),
        read("g-1", { old: [1, 1, 0], fresh: [1, 1, 0] }),
        read("g-2", roomless),
      ]),
    ).toMatchObject({ sinceStep: 1 });
  });

  it("keeps tasks from before the last promotion out of the frontier of an older log", () => {
    const [earlier, present] = [
      ["old-1", "old-2"],
      ["cur-1", "cur-2"],
    ];
    const log = [
      ...earlier.flatMap((task) => heldOut(task)),
      report("g-1", STARTER, "h1", { versions: earlier, reading: "step" }),
      released("old-1"),
      promoted("h1"),
      ...present.flatMap((task) => heldOut(task)),
      started("g-2", "h1", STARTER),
      report("g-2", "h1", STARTER, { versions: present, reading: "no-step" }),
    ];
    expect(poolOf(log).frontier).toEqual(present);
  });

  it("counts patience anew from a promotion, and each promotion taken back as one reading without a step", () => {
    const read = (nth: number, reading: "step" | "no-step") => [
      checkpoint(`b-${String(nth)}`, `h${String(nth)}`),
      report(`g-${String(nth)}`, STARTER, `h${String(nth)}`, {
        versions: ["t1"],
        reading,
        valid: { old: [0, 6, 0], fresh: [0, 6, 0], informative: { old: 6, fresh: 6 } },
      }),
    ];
    const takenBack = (harness: string) => [promoted(harness), reverted(harness)];
    const until = [
      event("campaign.opened", { patience: 3 }),
      ...read(1, "no-step"),
      ...read(2, "no-step"),
      ...read(3, "step"),
    ];
    const once = [...until, ...takenBack("h3")];
    const thrice = [...once, ...read(4, "step"), ...takenBack("h4"), ...read(5, "step"), ...takenBack("h5")];
    for (const [log, sinceStep, stop] of [
      [[...until, promoted("h3")], 0, false],
      [once, 1, false],
      [[...once, ...read(4, "no-step")], 2, false],
      [thrice, 3, true],
    ] as const)
      expect(stopRule(log)).toEqual({ sinceStep, stop });
  });

  it("closes a released family for good, through new tasks, retirement, promotion and reversion", () => {
    const task = (version: string) => heldOut(version, { family: `fam-${version.slice(0, 1)}` });
    const reauthored = [
      event("campaign.opened", { starter: STARTER }),
      ...["a1", "a2", "b1", "b2"].flatMap(task),
      released("a1"),
      released("a2"),
      ...["a3", "c1"].flatMap(task),
    ];
    const retired = [
      ...reauthored,
      ...["a1", "a2"].map((version) => event("task.state", { version, state: "disputed" })),
      promoted("h1"),
      ...["a4", "d1"].flatMap(task),
    ];
    const back = [...retired, reverted("h1"), ...["a5", "e1"].flatMap(task)];
    for (const [log, frontier] of [
      [reauthored, ["b1", "b2", "c1"]],
      [retired, ["d1"]],
      [back, ["b1", "b2", "c1", "d1", "e1"]],
    ] as const) {
      expect([...releasedFamiliesOf(log)]).toEqual(["fam-a"]);
      expect(poolOf(log).frontier).toEqual([...frontier]);
    }
    expect(scoredSet(reauthored, 10, "c-hash").tasks).not.toContain("a3");
    const history = taskHistory(reauthored, [
      { taskId: "a1", family: "fam-a" },
      { taskId: "b1", family: "fam-b" },
    ]);
    expect(history.metrics.releasedFamilies).toEqual(["fam-a"]);
    expect(history.reviews).toContain("fam-a");
  });

  const FRESH_PLAN = { ...PLAN, wanted: { target: 20, solves: 2, level: 0.1 } };
  const BASE = [
    event("campaign.opened", { freshIncumbent: true, starter: STARTER }),
    event("exam.drafted", { session: "d-1" }),
    FROZEN,
  ];
  const DRAWN = Array.from({ length: 16 }, (_, at) => `p1-${String(at)}`);
  const written = (version: string) => heldOut(version, { family: `fam-${version}` });

  it("prepares practice while it is owed, and builds once it is released or none is owed", () => {
    const opening = { ...FRESH_PLAN, practice: 1, patience: 1 };
    expect(nextAction(BASE, opening)).toMatchObject({ move: "examine", code: "tasks" });
    const ready = [...BASE, ...written("p-0")];
    const given = [...ready, released("p-0")];
    for (const [events, practice, move] of [
      [ready, 1, "prepare"],
      [[...given, ...written("p-1")], 1, "prepare"],
      [given, 1, "build"],
      [ready, 0, "build"],
    ] as const)
      expect(nextAction(events, { ...opening, practice }).move).toBe(move);
    expect(tasksToAskFor(BASE, { ...FRESH_PLAN, practice: 4 })).toBe(0);
  });

  it("compares a frozen pair on fewer tasks than wanted once writing stalls above the floor", () => {
    const wrote = (session: string, held: string[]) =>
      event("exam.finished", { session, ended: "finished", held });
    const partial = [
      ...BASE,
      event(CHECKPOINT_EVENT, { session: "b-1", harness: "h1", incumbent: STARTER }),
      ...DRAWN.flatMap(written),
      wrote("x-2", DRAWN),
    ];
    const stalled = [...partial, wrote("x-3", [])];
    for (const [events, move] of [
      [partial, { move: "examine", code: "decision" }],
      [stalled, { move: "compare", code: "decision", fresh: "h1", reference: STARTER }],
      [
        [...stalled, event("campaign.word", { word: "tasks", why: "more" })],
        { move: "examine", code: "decision", answers: [stalled.length] },
      ],
      [[...stalled, started("g-open", STARTER, "h1")], { move: "compare", id: "g-open" }],
    ] as const)
      expect(nextAction(events, FRESH_PLAN)).toMatchObject(move);
  });

  it("builds on after a second promotion, and ends without room only after three full comparisons", () => {
    const climbed = [
      ...BASE,
      ...written("p-0"),
      released("p-0"),
      ...[
        ["g-1", STARTER, "h1"],
        ["g-2", "h1", "h2"],
      ].flatMap(([session = "", old = "", fresh = ""]) => [
        started(session, old, fresh, { level: 0.1 }),
        report(session, old, fresh, { level: 0.1, reading: "step", versions: [`t-${session}`] }),
        promoted(fresh, old),
      ]),
    ];
    expect(epochsOf(climbed).at(-1)).toMatchObject({
      reference: "h2",
      incumbentOnly: true,
      confirmed: false,
    });
    const roomless = (session: string, more: JsonObject = {}) => [
      started(session, "h2", `c-${session}`, { level: 0.05 }),
      report(session, "h2", `c-${session}`, {
        level: 0.05,
        reading: "no-step",
        versions: ["v-1", "v-2"],
        valid: { old: [0, 0, 2], fresh: [0, 0, 2], informative: { old: 0, fresh: 0 } },
        ...more,
      }),
    ];
    const screened = [...climbed, ...roomless("g-3", { screened: true }), ...roomless("g-4")];
    const built = { session: "b-2", harness: "c-g-4", changed: true, ended: "finished" };
    for (const [events, patience, move] of [
      [climbed, 2, { move: "build" }],
      [screened, 2, { move: "build" }],
      [[...screened, event("build.finished", built), ...DRAWN.flatMap(written)], 2, { move: "build" }],
      [
        [...climbed, ...["g-3", "g-4", "g-5"].flatMap((session) => roomless(session))],
        3,
        { move: "end", code: "no-room" },
      ],
    ] as const)
      expect(nextAction(events, { ...FRESH_PLAN, patience })).toMatchObject(move);
  });
});
