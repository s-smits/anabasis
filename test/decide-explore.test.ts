import { hashJsonValue } from "../src/meta/digest.ts";
import { settingId } from "../src/kernel/solves.ts";
import { describe, expect, it } from "bun:test";
import { campaignState, type Plan, type ScheduledAction, stopRule } from "../src/campaign/admission.ts";
import { epochsOf } from "../src/campaign/climb.ts";
import { scoredSet } from "../src/campaign/round.ts";
import { nextAction, practiceDue, tasksToAskFor } from "../src/campaign/scheduler.ts";
import { taskHistory } from "../src/examiner/record.ts";
import { minUnanimousTasks } from "../src/kernel/compare.ts";
import { type EventKind, isReferenceChange, type LogEvent } from "../src/kernel/log.ts";
import {
  activePromotionAt,
  comparedAs,
  effectiveEndedOf,
  endedOf,
  endingOf,
  latestBuilt,
  poolOf,
  referenceOf,
  releasedFamiliesOf,
  releaseOrder,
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
  pastStop: null,
  prompted: false,
  admits: [],
  left: null,
  promotions: null,
};
const READINGS: readonly [Reading, Reading, Reading, Reading, Reading] = [
  { reading: "step", tally: [5, 0, 3], old: [2, 4, 2], fresh: [0, 4, 4] },
  { reading: "no-step", tally: [2, 2, 4], old: [2, 4, 2], fresh: [2, 4, 2] },
  { reading: "no-step", tally: [0, 0, 8], old: [0, 0, 8], fresh: [0, 0, 8] },
  { reading: "no-step", tally: [0, 0, 8], old: [8, 0, 0], fresh: [8, 0, 0] },
  { reading: "not-scored", tally: [0, 0, 0], old: [0, 0, 0], fresh: [0, 0, 0] },
];
const CONFIRMED_STARTER: Reading = { reading: "no-step", tally: [0, 5, 3], old: [0, 4, 4], fresh: [2, 4, 2] };
const LOW_ROOM_STARTER: Reading = { reading: "no-step", tally: [0, 5, 3], old: [0, 2, 6], fresh: [2, 4, 2] };
const BUILDER_COMPARES = {
  move: "compare",
  fresh: "latest",
  reference: "promoted",
  why: "",
  code: "build",
} as const satisfies Extract<ScheduledAction, { move: "compare" }>;

const event = (kind: EventKind, data: JsonObject): LogEvent => ({ at: AT, kind, data });
const count = (events: readonly LogEvent[], kind: EventKind) =>
  events.filter((one) => one.kind === kind).length;
const heldOut = (version: string) => [
  event("task.proposed", { version, taskId: version }),
  event("task.gate", { version, gate: 1, outcome: "passed" }),
];
const heldVersions = (events: readonly LogEvent[]) =>
  events.flatMap(({ kind, data }) => (kind === "task.gate" && isString(data.version) ? [data.version] : []));

function sidesOf(events: readonly LogEvent[], move: Extract<ScheduledAction, { move: "compare" }>) {
  const reference = referenceOf(events) ?? STARTER;
  const resolve = (named: string) =>
    ({ starter: STARTER, latest: latestBuilt(events) ?? reference, promoted: reference })[named] ?? named;
  return { old: resolve(move.reference), fresh: resolve(move.fresh) };
}

function compared(
  events: readonly LogEvent[],
  move: Extract<ScheduledAction, { move: "compare" }>,
  readings: readonly Reading[] = READINGS,
  level = PLAN.wanted.level,
) {
  const { old, fresh } = sidesOf(events, move);
  const session = move.id ?? `g${String(events.length)}`;
  const started =
    move.id === undefined ? [event("comparison.started", { session, old, fresh, starter: STARTER })] : [];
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
      versions: heldVersions(events),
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
      const harness = `h${String(count(events, "build.finished") + 1)}`;
      const built = event("build.finished", { session: id, harness, changed: true, ended: "finished" });
      const crashed = event("build.finished", {
        session: id,
        harness,
        changed: false,
        ended: "crashed",
        crash: "x",
      });
      const examined = Array.from({ length: 6 }, (_, at) => `${id}t${String(at)}`).flatMap(heldOut);
      const asks = (written: readonly LogEvent[], readings: readonly Reading[]) => {
        const left = [...events, ...written];
        if (campaignState(left, plan).refused.size > 0) {
          return [];
        }
        return compared(left, BUILDER_COMPARES, readings).map((more) => [...written, ...more]);
      };
      return [
        [crashed],
        [built],
        ...asks([built], READINGS.slice(0, 3)),
        ...asks([built, ...examined], READINGS.slice(0, 1)),
      ];
    }
    case "compare": {
      const readings =
        move.fresh === "starter" ? [CONFIRMED_STARTER, LOW_ROOM_STARTER, ...READINGS] : READINGS;
      return compared(events, move, readings, plan.wanted.level);
    }
    case "promote":
      return [[event(PROMOTED_EVENT, { harness: move.harness })]];

    case "revert":
      return [[event("harness.reverted", { harness: move.harness, from: referenceOf(events) ?? STARTER })]];

    case "prepare":
      return [[event("task.state", { version: heldVersions(events)[0] ?? "none", state: "released" })]];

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
  if (spent && !["end", "promote", "revert", "accept"].includes(decided.move)) {
    return `a ${decided.move} was chosen with less left than one solve's reserve`;
  }
  const owed = reports.some(
    ({ at, old, fresh, reading }) =>
      at > promotedAt && old === reference && fresh !== STARTER && reading === "step",
  );
  if (spent && owed && decided.move === "end" && decided.ending === "budget") {
    return "the budget ended the campaign before a step read was promoted";
  }
  const epochs = epochsOf(events);
  const currentEpoch = epochs.at(-1);
  const revertOwed =
    reference !== STARTER && currentEpoch?.starter_tally !== null && currentEpoch?.confirmed === false;
  if (spent && revertOwed && decided.move === "end" && decided.ending === "budget") {
    return "the budget ended the campaign before an unconfirmed reference reverted";
  }
  if (revertOwed && (decided.move === "build" || (decided.move === "compare" && decided.id === undefined))) {
    return `chose ${decided.move} on unconfirmed reference ${reference} instead of reverting`;
  }
  const activeAt = activePromotionAt(events) ?? -1;
  const revertsInEpoch = events.filter(({ kind }, at) => at > activeAt && kind === "harness.reverted").length;
  const lastRevertAt = events.findLastIndex(({ kind }) => kind === "harness.reverted");
  const epochAt = Math.max(activeAt, lastRevertAt);
  const epoch = reports.filter(({ at, fresh }) => at > epochAt && fresh !== STARTER);
  const fruitless =
    epoch.filter(({ reading, room }) => reading === "no-step" && room).length + revertsInEpoch;
  if (plan.pastStop === null && fruitless > plan.patience) {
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
  if (decided.move === "revert") {
    if (!revertOwed || decided.harness === reference) {
      return `reverted ${reference} to ${decided.harness} without a failed starter confirmation`;
    }
    const expected =
      epochs.findLast((one) => one.confirmed === true && one.reference !== reference)?.reference ?? STARTER;
    if (decided.harness !== expected) {
      return `reverted ${reference} to ${decided.harness} instead of ${expected}`;
    }
  }
  if (decided.move === "compare" && decided.id === undefined) {
    const { old, fresh } = sidesOf(events, decided);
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
  let frontier: (readonly LogEvent[])[] = [[event("campaign.opened", { patience: plan.patience }), ...start]];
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
const built = (harness: string) =>
  event("build.finished", { session: `b-${harness}`, harness, changed: true, ended: "finished" });
const firstReading = (reading: Reading) =>
  compared([...OPENED, built("h1")], BUILDER_COMPARES, [reading])[0] ?? [];
const PROMOTED = [
  ...OPENED,
  built("h1"),
  ...firstReading(READINGS[0]),
  event(PROMOTED_EVENT, { harness: "h1" }),
];
const ROOM_LEFT = [...OPENED, built("h1"), ...firstReading(READINGS[1])];
const NO_ROOM = [...OPENED, built("h1"), ...firstReading(READINGS[2])];

const STARTS: readonly { name: string; start: readonly LogEvent[]; plan: Plan; depth: number }[] = [
  { name: "an empty log", start: [], plan: PLAN, depth: 7 },
  { name: "a drafted exam from a prompt", start: [], plan: { ...PLAN, prompted: true }, depth: 3 },
  { name: "an opened exam", start: OPENED, plan: PLAN, depth: 7 },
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
    start: [...OPENED, built("h1"), ...firstReading(READINGS[1]).slice(0, 1)],
    plan: PLAN,
    depth: 3,
  },
  { name: "a spent budget", start: OPENED, plan: { ...PLAN, left: { dollars: 1, reserve: 5 } }, depth: 2 },
  {
    name: "a step read and a spent budget",
    start: [...OPENED, built("h1"), ...firstReading(READINGS[0])],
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

  it("partitions the held tasks into the pool's lists, and releases the front of one order from its pool", () => {
    const seen = { frontier: 0, longOrder: 0 };
    for (const { events } of SAMPLED) {
      const { held } = taskSets(events);
      const pool = poolOf(events);
      seen.frontier += Math.sign(pool.frontier.length);
      const promotedAt = activePromotionAt(events) ?? 0;
      const inherited = new Set(taskSets(events.slice(0, promotedAt)).held);
      expect(pool.frontier).toEqual(
        held.filter((task) => !inherited.has(task) && !pool.awaitingReview.includes(task)),
      );
      const order = releaseOrder(events, pool.frontier, held.length, "seed").map(([task]) => task);
      seen.longOrder += order.length >= 2 ? 1 : 0;
      expect(new Set(order).size).toBe(order.length);
      expect(order.filter((task) => !pool.frontier.includes(task))).toEqual([]);
      for (const taken of [1, 2]) {
        const fewer = releaseOrder(events, pool.frontier, taken, "seed").map(([task]) => task);
        expect(fewer).toEqual(order.slice(0, taken));
      }
    }
    expect(Object.values(seen).every((times) => times > 0)).toBe(true);
  });

  it("wakes Examiner after a promotion until an exam since it ran, and while too few tasks were written for the owed re-test", () => {
    const tasks = Array.from({ length: 12 }, (_, index) => `w-${String(index + 1)}`);
    const { setting } = cond("w-1", STARTER);
    const promoted: LogEvent[] = [
      READ,
      FROZEN,
      ...tasks.flatMap(heldOut),
      event("build.finished", { session: "b-1", harness: "h1", changed: true, ended: "finished" }),
      event("comparison.started", { session: "g-1", old: STARTER, fresh: "h1", starter: STARTER, setting }),
      event(REPORTED_EVENT, {
        session: "g-1",
        old: STARTER,
        fresh: "h1",
        starter: STARTER,
        level: 0.1,
        setting,
        solves: 1,
        versions: tasks,
        reading: "step",
        scored: { differences: tasks.map(() => 1) },
        valid: { old: [12, 0], fresh: [0, 12], informative: { old: 12, fresh: 12 } },
        aside: [],
      }),
      event(PROMOTED_EVENT, { harness: "h1", from: STARTER, rests: [] }),
    ];
    const exam = (session: string, ended: string) => [
      event("exam.started", { session }),
      event("exam.finished", { session, ended }),
    ];
    const plan = { ...PLAN, practice: 0, wanted: { target: 12, level: 0.1, solves: 1 } };
    const woke = (events: readonly LogEvent[]) => {
      const decided = nextAction(events, plan);
      return decided.move === "examine" ? decided.why.split(":")[0] : decided.move;
    };
    const written = Array.from({ length: 12 }, (_, i) => `n-${String(i + 1)}`).flatMap(heldOut);
    const incremental = [...promoted];
    for (const [i, version] of heldVersions(written).entries()) {
      const session = `x-${String(i)}`;
      expect(nextAction(incremental, plan).move).toBe("examine");
      incremental.push(
        event("exam.started", { session }),
        ...heldOut(version),
        event("exam.finished", { session, ended: "finished", held: [version] }),
      );
    }
    expect(nextAction(incremental, plan)).toMatchObject({ move: "compare", fresh: "starter" });
    expect([
      woke(promoted),
      woke([
        ...promoted,
        event("build.finished", { session: "b-2", harness: "h1", changed: false, ended: "finished" }),
      ]),
      woke([...promoted, ...exam("x-1", "killed")]),
      woke([...promoted, ...exam("x-1", "finished")]),
      woke([...promoted, ...exam("x-1", "finished").slice(0, 1)]),
      woke([...promoted, ...exam("x-1", "finished").slice(1)]),
      woke([...promoted, ...exam("x-1", "finished"), ...exam("x-2", "finished")]),
      woke([...promoted, ...exam("x-1", "finished"), ...written]),
    ]).toEqual([
      "harness h1 was promoted",
      "harness h1 was promoted",
      "harness h1 was promoted",
      "harness h1 was promoted with 0 new tasks (need at least 12 new tasks before re-testing against the Starter Pack)",
      "harness h1 was promoted with 0 new tasks (need at least 12 new tasks before re-testing against the Starter Pack)",
      "harness h1 was promoted with 0 new tasks (need at least 12 new tasks before re-testing against the Starter Pack)",
      "end",
      "compare",
    ]);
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

  it("reaches every row, every kind of move and every ending the table names", () => {
    const rows = new Set(ALL.map(({ decided }) => decided.code));
    expect([...rows].toSorted()).toEqual(
      [
        "bound",
        "build",
        "exam",
        "no-room",
        "revert",
        "step",
        "stop",
        "tasks",
        "unfinished",
        "unread",
      ].toSorted(),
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
      "revert",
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

  it("never owes more practice in total after releasing the oldest or newest held task it owed", () => {
    let inheritedAfterPromotion = 0;
    for (const { events } of ALL) {
      const due = practiceDue(events, 1000, PLAN.wanted.level);
      const { held } = taskSets(events);
      if (due === null) continue;
      const read = events.some(({ kind }) => kind === REPORTED_EVENT || isReferenceChange(kind));
      expect(due.said.endsWith(" since the last comparison")).toBe(read);
      const promotedAt = events.findLastIndex(
        ({ kind }) => kind === PROMOTED_EVENT || kind === "harness.reverted",
      );
      for (const version of new Set([held[0], held.at(-1)])) {
        if (version === undefined) continue;
        const released = [...events, event("task.state", { version, state: "released" })];
        const after = practiceDue(released, 1000, PLAN.wanted.level);
        expect(after?.to ?? taskSets(released).released.length).toBeLessThanOrEqual(due.to);
        const inherited = events.findIndex(
          ({ kind, data }) => kind === "task.gate" && data.version === version,
        );
        if (inherited < promotedAt) inheritedAfterPromotion += 1;
      }
    }
    expect(inheritedAfterPromotion).toBeGreaterThan(0);
  });

  it("owes a promotion its starter comparison, which the table asks for once tasks are held out for the new reference", () => {
    const confirmed = ALL.some(({ events, decided }) => {
      const promotedAt = events.findLastIndex(
        ({ kind }) => kind === PROMOTED_EVENT || kind === "harness.reverted",
      );
      return promotedAt !== -1 && decided.move === "compare" && decided.fresh === "starter";
    });
    expect(confirmed).toBe(true);
  });

  it("lets a Builder's own comparison read first and promote, leaving the last promotion unconfirmed for good", () => {
    const unconfirmed = ALL.some(({ events, decided }) => {
      const promotedAt = events.findLastIndex(
        ({ kind }) => kind === PROMOTED_EVENT || kind === "harness.reverted",
      );
      const epoch = reportsOf(events).filter(({ at }) => at > promotedAt);
      return promotedAt !== -1 && decided.move === "promote" && !epoch.some(({ fresh }) => fresh === STARTER);
    });
    expect(unconfirmed).toBe(true);
  });

  it("subtracts current-epoch non-frontier releases from practice allowance, keeps inherited tasks from triggering empty-campaign examine, and preserves sticky roomful counts in stopRule", () => {
    const held = (version: string): LogEvent[] => [
      event("task.proposed", { version }),
      event("task.gate", { version, gate: 1, outcome: "passed" }),
    ];
    const base: LogEvent[] = [
      ...["t-0", "t-1", "t-2", "t-3", "t-4", "t-5", "t-6", "t-7"].flatMap(held),
      event("task.state", { version: "t-0", state: "released" }),
    ];
    expect(practiceDue(base, 3, 0.1)?.to).toBe(2);
    const afterRelease = [...base, event("task.state", { version: "t-1", state: "released" })];
    expect(practiceDue(afterRelease, 3, 0.1)).toBeNull();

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

  it("keeps prior-epoch tasks out of the frontier and releaseOrder's failed half, and caps small batches at half", () => {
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
      event("comparison.started", {
        session: "g-2",
        old: "h1",
        fresh: STARTER,
        starter: STARTER,
        noise: true,
      }),
      ...g2Solves,
      event(REPORTED_EVENT, {
        session: "g-2",
        old: "h1",
        fresh: STARTER,
        starter: STARTER,
        setting,
        solves: 1,
        versions: epochTasks,
        reading: "no-step",
        scored: { wins: 0, losses: 0, ties: 4, p: 1, unsolved: 4 },
        valid: { old: [4, 0], fresh: [4, 0] },
        aside: [],
      }),
    ];
    const pool = poolOf(crossEpoch);
    expect(pool.frontier).toEqual(epochTasks);
    const chosen = releaseOrder(crossEpoch, pool.frontier, 2, "seed").map(([version]) => version);
    expect(chosen).toHaveLength(2);
    expect(new Set(chosen).size).toBe(2);
    for (const version of chosen) expect(epochTasks).toContain(version);
    const firsts = Array.from(
      { length: 16 },
      (_, n) => releaseOrder(crossEpoch, pool.frontier, 2, `seed-${String(n)}`)[0]?.[0],
    );
    expect(new Set(firsts)).toEqual(new Set(["cur-2", "cur-3", "cur-4"]));

    const report = (session: string, versions: string[]) =>
      event(REPORTED_EVENT, {
        session,
        old: STARTER,
        fresh: "h1",
        starter: STARTER,
        setting,
        solves: 1,
        versions,
        reading: "no-step",
        scored: { wins: 0, losses: 0, ties: versions.length, p: 1, unsolved: 0 },
        valid: { old: [0, versions.length], fresh: [0, versions.length] },
        aside: [],
      });
    const baseTasks = Array.from({ length: 12 }, (_, index) => `b-${String(index + 1)}`);
    const afterReport: LogEvent[] = [
      ...baseTasks.flatMap(heldOut),
      event("task.state", { version: "b-1", state: "released" }),
      report("g-1", ["b-2"]),
      event("task.state", { version: "b-2", state: "released" }),
    ];
    const plusFive = [...afterReport, ...["n-1", "n-2", "n-3", "n-4", "n-5"].flatMap(heldOut)];
    expect(practiceDue(plusFive, 6, 0.02)?.to).toBe(3);
    const plusSeven = [...plusFive, ...["n-6", "n-7"].flatMap(heldOut)];
    expect(practiceDue(plusSeven, 6, 0.02)?.to).toBe(4);
    const afterPromo: LogEvent[] = [
      ...afterReport,
      event(PROMOTED_EVENT, { harness: "h1", from: STARTER, rests: [] }),
      ...Array.from({ length: 16 }, (_, index) => `p-${String(index + 1)}`).flatMap(heldOut),
    ];
    expect(practiceDue(afterPromo, 6, 0.02)).toBeNull();
    const afterPromoConfirmed: LogEvent[] = [
      ...afterPromo,
      event("comparison.started", { session: "g-2", old: "h1", fresh: STARTER, starter: STARTER }),
      event(REPORTED_EVENT, {
        session: "g-2",
        old: "h1",
        fresh: STARTER,
        starter: STARTER,
        level: 0.02,
        setting,
        solves: 2,
        versions: ["p-1", "p-2", "p-3", "p-4", "p-5", "p-6"],
        reading: "no-step",
        scored: { differences: [-1, -1, -1, -1, -1, -1] },
        valid: { old: [0, 0, 6], fresh: [6, 0, 0] },
        aside: [],
      }),
    ];
    expect(practiceDue(afterPromoConfirmed, 6, 0.02)?.to).toBe(8);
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

  it("releases whole families atomically while preserving both held-out floor and failed-half holdback", () => {
    const proposed = (version: string, family: string | undefined) => [
      event("task.proposed", { version, taskId: version, ...keyIfDefined("family", family) }),
      event("task.gate", { version, gate: 1, outcome: "passed" }),
    ];
    const { setting } = cond("f-1", STARTER);
    const failing = (tasks: readonly string[]): LogEvent[] => [
      ...tasks.flatMap((task) => {
        const cOld = cond(task, STARTER);
        const cFresh = cond(task, "h1");
        return [
          cOld.recorded,
          cFresh.recorded,
          event("solve.started", { solve: `o-${task}`, condition: cOld.id, comparison: "g-f" }),
          event("solve.finished", { solve: `o-${task}`, ending: { outcome: "fail", kind: "no-answer" } }),
          event("solve.started", { solve: `n-${task}`, condition: cFresh.id, comparison: "g-f" }),
          event("solve.finished", { solve: `n-${task}`, ending: { outcome: "fail", kind: "no-answer" } }),
        ];
      }),
      event(REPORTED_EVENT, {
        session: "g-f",
        old: STARTER,
        fresh: "h1",
        starter: STARTER,
        setting,
        solves: 1,
        versions: [...tasks],
        reading: "no-step",
        scored: { wins: 0, losses: 0, ties: tasks.length },
        valid: { old: [tasks.length, 0], fresh: [tasks.length, 0] },
        aside: [],
      }),
    ];
    type Member = readonly [version: string, family: string | undefined];
    const fixtures: readonly (readonly [string, readonly Member[], readonly string[]])[] = [
      [
        "three families",
        [
          ["big-1", "fam-big"],
          ["big-2", "fam-big"],
          ["big-3", "fam-big"],
          ["small-1", "fam-small"],
          ["small-2", "fam-small"],
          ["solo-1", "fam-solo"],
        ],
        [],
      ],
      [
        "failed families",
        [
          ["f-1", "fam-two"],
          ["f-2", "fam-two"],
          ["f-3", "fam-one"],
        ],
        ["f-1", "f-2", "f-3"],
      ],
      [
        "unnamed families",
        [
          ["lone-1", ""],
          ["lone-2", undefined],
          ["pair-1", "fam-pair"],
          ["pair-2", "fam-pair"],
        ],
        [],
      ],
      [
        "one family, half failed",
        [
          ["one-1", "fam"],
          ["one-2", "fam"],
          ["one-3", "fam"],
          ["one-4", "fam"],
        ],
        ["one-1", "one-2"],
      ],
    ];
    const seen = { whole: 0, held: 0 };
    for (const [name, members, failed] of fixtures) {
      const events = [
        ...members.flatMap(([version, family]) => proposed(version, family)),
        ...(failed.length > 0 ? failing(failed) : []),
      ];
      const pool = members.map(([version]) => version);
      const familyOf = new Map(
        members.map(([version, family]) => [
          version,
          family === undefined || family === "" ? version : family,
        ]),
      );
      const several = new Set(familyOf.values()).size > 1;
      const byFamily = Map.groupBy(pool, (version) => familyOf.get(version) ?? version);
      const failedLimit = Math.floor(failed.length / 2);
      for (let room = 1; room <= pool.length; room += 1) {
        const wholeFits = [...byFamily.values()].some(
          (group) =>
            group.length <= room && group.filter((version) => failed.includes(version)).length <= failedLimit,
        );
        for (const seed of ["seed", "other"]) {
          const order = releaseOrder(events, pool, room, seed).map(([version]) => version);
          const label = `${name}, ${String(room)}, ${seed}`;
          const torn = order.filter((version) =>
            pool.some((other) => familyOf.get(other) === familyOf.get(version) && !order.includes(other)),
          );
          const failedTaken = order.filter((version) => failed.includes(version)).length;
          expect({
            label,
            distinct: new Set(order).size === order.length,
            fits: order.length <= room,
            pooled: order.every((version) => pool.includes(version)),
            torn,
            holdsHalf: failedTaken <= failedLimit,
          }).toEqual({ label, distinct: true, fits: true, pooled: true, torn: [], holdsHalf: true });
          seen.whole += several && wholeFits && order.length > 1 ? 1 : 0;
          seen.held += failed.length > 0 && failedTaken < failed.length ? 1 : 0;
        }
      }
    }
    expect(seen.whole > 0 && seen.held > 0).toBe(true);
    const failedFix = fixtures[1];
    if (failedFix !== undefined) {
      const evs = [
        ...failedFix[1].flatMap(([version, family]) => proposed(version, family)),
        ...failing(failedFix[2]),
      ];
      expect(
        releaseOrder(
          evs,
          failedFix[1].map(([version]) => version),
          1,
          "seed",
        ).map(([version]) => version),
      ).toEqual(["f-3"]);
      const retiredOverCap = [
        ...evs,
        ...proposed("c-1", "fam-clean"),
        { at: "t", kind: "task.state" as const, data: { version: "f-1", state: "released" } },
        { at: "t", kind: "task.state" as const, data: { version: "f-2", state: "refused" } },
        { at: "t", kind: "task.state" as const, data: { version: "f-3", state: "refused" } },
      ];
      expect(releaseOrder(retiredOverCap, ["c-1"], 1, "seed").map(([version]) => version)).toEqual(["c-1"]);
    }
    const unnamed = fixtures[2]?.[1] ?? [];
    const lone = unnamed.flatMap(([version, family]) => proposed(version, family));
    expect(
      releaseOrder(
        lone,
        unnamed.map(([version]) => version),
        1,
        "seed",
      ),
    ).toHaveLength(1);
  });

  it("enforces permanent whole-family practice separation across release, re-authoring, retirement, promotion, and reversion", () => {
    const taskEv = (version: string, family: string): LogEvent[] => [
      { at: AT, kind: "task.proposed", data: { version, taskId: version, family } },
      { at: AT, kind: "task.gate", data: { version, gate: 1, outcome: "passed" } },
    ];
    const base: LogEvent[] = [
      { at: AT, kind: "campaign.opened", data: { starter: STARTER } },
      ...taskEv("a1", "fam-a"),
      ...taskEv("a2", "fam-a"),
      ...taskEv("b1", "fam-b"),
      ...taskEv("b2", "fam-b"),
    ];
    expect(releaseOrder(base, ["a1", "a2"], 1, "seed")).toEqual([]);
    const released: LogEvent[] = [
      ...base,
      { at: AT, kind: "task.state", data: { version: "a1", state: "released" } },
      { at: AT, kind: "task.state", data: { version: "a2", state: "released" } },
    ];
    expect([...releasedFamiliesOf(released)]).toEqual(["fam-a"]);

    const reauthored: LogEvent[] = [...released, ...taskEv("a3", "fam-a"), ...taskEv("c1", "fam-c")];
    expect(poolOf(reauthored).frontier).toEqual(["b1", "b2", "c1"]);
    expect(scoredSet(reauthored, 10, "c-hash").tasks).not.toContain("a3");
    const hist = taskHistory(reauthored, [
      { taskId: "a1", family: "fam-a" },
      { taskId: "b1", family: "fam-b" },
    ]);
    expect(hist.metrics.releasedFamilies).toEqual(["fam-a"]);
    expect(hist.reviews).toContain("fam-a");

    const retiredAndPromoted: LogEvent[] = [
      ...reauthored,
      { at: AT, kind: "task.state", data: { version: "a1", state: "disputed" } },
      { at: AT, kind: "task.state", data: { version: "a2", state: "disputed" } },
      { at: AT, kind: PROMOTED_EVENT, data: { harness: "h1", from: STARTER } },
      ...taskEv("a4", "fam-a"),
      ...taskEv("d1", "fam-d"),
    ];
    expect([...releasedFamiliesOf(retiredAndPromoted)]).toEqual(["fam-a"]);
    expect(poolOf(retiredAndPromoted).frontier).toEqual(["d1"]);

    const reverted: LogEvent[] = [
      ...retiredAndPromoted,
      { at: AT, kind: REVERTED_EVENT, data: { harness: STARTER, from: "h1" } },
      ...taskEv("a5", "fam-a"),
      ...taskEv("e1", "fam-e"),
    ];
    expect([...releasedFamiliesOf(reverted)]).toEqual(["fam-a"]);
    expect(poolOf(reverted).frontier).not.toContain("a3");
    expect(poolOf(reverted).frontier).not.toContain("a4");
    expect(poolOf(reverted).frontier).not.toContain("a5");
    expect(poolOf(reverted).frontier).toContain("e1");
  });

  it("advances a stalled partial freshIncumbent draw once >= floor tasks exist and keeps incumbentOnly promotions free of automatic starter reversion", () => {
    const freshPlan = { ...PLAN, wanted: { target: 20, solves: 2, level: 0.1 } };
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
    const request = nextAction(ready, opening);
    expect(request).toMatchObject({ move: "examine", code: "practice" });
    const review = [
      ...ready,
      event("campaign.move", { session: "x-1", move: request.move, code: request.code }),
      event("task.state", { version: "p-0", state: "released" }),
      event("exam.finished", { session: "x-1", ended: "finished", held: [] }),
    ];
    expect(nextAction(review, opening).move).toBe("build");
    const partialFrozen: LogEvent[] = [
      ...base,
      event(CHECKPOINT_EVENT, { session: "b-1", harness: "h1", incumbent: STARTER }),
      ...p1Tasks.flatMap(admitTask),
      event("exam.finished", { session: "x-2", ended: "finished", held: p1Tasks }),
    ];
    expect(nextAction(partialFrozen, freshPlan)).toMatchObject({ move: "examine", code: "decision" });
    expect(
      nextAction(
        [...partialFrozen, event("exam.finished", { session: "x-3", ended: "finished", held: [] })],
        freshPlan,
      ),
    ).toMatchObject({ move: "compare", code: "decision", fresh: "h1", reference: STARTER });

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
    const closedComp = (id: string) => [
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
      }),
    ];
    const saturated = [...twoPromos, ...closedComp("g-3"), ...closedComp("g-4"), ...closedComp("g-5")];
    expect(nextAction(saturated, { ...freshPlan, patience: 3 })).toMatchObject({
      move: "end",
      code: "no-room",
    });
  });
});
