import { describe, expect, it } from "bun:test";
import { besideBuild, nextAction, tasksToAskFor, unaudited } from "../src/campaign/scheduler.ts";
import type { Plan } from "../src/campaign/admission.ts";
import type { EventKind, LogEvent } from "../src/kernel/log.ts";
import { poweredFloor, screenOf } from "../src/kernel/compare.ts";
import { promoted, referenceOf, standingOf } from "../src/kernel/reports.ts";
import { notComparable } from "../tools/campaign/campaign-terms.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";

const AT = "2026-11-26T00:00:00.000Z";
const ev = (kind: EventKind, data: JsonObject): LogEvent => ({ at: AT, kind, data });
const STARTER = "starter-h";
const CHECKED: LogEvent = ev("checker.read", { contract: "c", checks: "k", faults: [] });
const FROZEN: LogEvent = ev("contract.frozen", { contract: "c", checks: "k" });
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

const examFin = (session: string, heldIds: readonly string[] = [], ended = "finished") =>
  ev("exam.finished", { session, ended, held: [...heldIds] });
const repaired = (from: string, to: string) => ev("referee.repair", { from, to });
const promotedH1 = () => ev("harness.promoted", { harness: "h-1", from: STARTER, rests: [] });
const released = (version: string) => ev("task.state", { version, state: "released" });
const checkpoint = (session: string, harness: string) => ev("build.checkpoint", { session, harness });
const FROZEN_PAIR = ev("build.checkpoint", { session: "b-1", harness: "h-1", incumbent: STARTER });
const roomBoth = (): JsonObject => ({ old: [1, 1, 0], fresh: [1, 1, 0], informative: { old: 1, fresh: 1 } });
const roomStep = (): JsonObject => ({ old: [1, 1, 0], fresh: [0, 1, 1], informative: { old: 1, fresh: 1 } });
const held = (version: string): LogEvent[] => [
  ev("task.proposed", { version, session: "x-w" }),
  ev("task.gate", { version, gate: 1, outcome: "passed" }),
];
const examples = (count: number): LogEvent[] =>
  Array.from({ length: count }, (_, i) => [
    ev("task.proposed", { version: `t-${String(i)}` }),
    ev("task.gate", { version: `t-${String(i)}`, gate: 1, outcome: "passed" }),
  ]).flat();
const manyHeld = (prefix: string, count: number): LogEvent[] =>
  Array.from({ length: count }, (_, i) => held(`${prefix}-${String(i)}`)).flat();
const compared = (
  session: string,
  old: string,
  fresh: string,
  reading: string,
  extra: JsonObject = {},
): LogEvent[] => [
  ev("comparison.started", { session, old, fresh, starter: STARTER }),
  ev("comparison.reported", {
    session,
    old,
    fresh,
    starter: STARTER,
    reading,
    ...(reading === "not-scored" || reading === "check-defects"
      ? { versions: [], scored: null, valid: null }
      : {
          versions: ["t-1"],
          scored: { wins: 0, losses: 0, ties: 1 },
          valid: { old: [0, 0, 1], fresh: [0, 0, 1], informative: { old: 0, fresh: 0 } },
        }),
    ...extra,
  }),
];

const opened = (patience = 2) => ev("campaign.opened", { freshIncumbent: true, patience });

describe("scheduler decision boundaries", () => {
  it("answers stop at its own index, enforces reserve strictly below, and pins row precedence", () => {
    const base = [CHECKED, FROZEN, ...manyHeld("t", 8), released("t-0")];
    const stopIdx = base.length;
    const stopped = nextAction([...base, ev("campaign.word", { word: "stop", why: "halt" })], PLAN);
    expect(stopped).toMatchObject({ move: "end", ending: "operator", answers: [stopIdx] });
    const wants = ev("campaign.word", { word: "tasks", why: "more" });
    expect(nextAction([...base, wants], PLAN)).toMatchObject({ move: "examine", answers: [stopIdx] });
    const step = [
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "step", { valid: roomStep() }),
    ];
    expect(nextAction([...base, ...step, wants], PLAN)).toMatchObject({ move: "promote", harness: "h-1" });
    const registered = step.map((one) =>
      one.kind === "comparison.started" ? { ...one, data: { ...one.data, tasks: ["t-1", "t-2"] } } : one,
    );
    const unprepared = [CHECKED, FROZEN, ...manyHeld("t", 14), ...registered];
    expect(nextAction(unprepared, { ...PLAN, practice: 3 }).move).toBe("prepare");

    expect(nextAction(base, { ...PLAN, left: { dollars: 3, reserve: 3 } }).move).not.toBe("end");
    expect(nextAction(base, { ...PLAN, left: { dollars: 2.99, reserve: 3 } })).toMatchObject({
      move: "end",
      ending: "budget",
    });

    const defectLog = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "check-defects"),
    ];
    expect(nextAction(defectLog, PLAN)).toMatchObject({ move: "build", code: "build" });
    const scored = compared("g-2", STARTER, "h-1", "no-step", { valid: roomBoth() });
    const again = compared("g-3", STARTER, "h-1", "check-defects");
    expect(nextAction([...defectLog, ...scored, ...again], PLAN).move).not.toBe("end");
    const unscored = compared("g-2", STARTER, "h-1", "not-scored");
    expect(nextAction([opened(), ...defectLog, ...unscored], PLAN)).toMatchObject({ ending: "stop" });

    const cappedNotScored = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "not-scored", { capped: true }),
    ];
    expect(nextAction(cappedNotScored, PLAN)).toMatchObject({ move: "end", ending: "budget" });
    const openedCap = (dollars: number) => ev("campaign.opened", { budget: { dollars, reserve: 3 } });
    expect(nextAction([openedCap(50), ...cappedNotScored], PLAN)).toMatchObject({
      move: "end",
      ending: "budget",
    });
    expect(nextAction([openedCap(50), ...cappedNotScored, openedCap(50)], PLAN)).toMatchObject({
      move: "end",
      ending: "budget",
    });
    expect(nextAction([openedCap(50), ...cappedNotScored, openedCap(200)], PLAN)).toMatchObject({
      move: "build",
    });
    expect(
      nextAction([openedCap(50), ...cappedNotScored, ev("campaign.opened", { budget: null })], PLAN),
    ).toMatchObject({ move: "build" });
    const cappedPair = compared("g-1", STARTER, "h-1", "not-scored", { capped: true });
    const midTopUp = [
      openedCap(50),
      ...base,
      checkpoint("b-1", "h-1"),
      ...cappedPair.slice(0, 1),
      openedCap(200),
      ...cappedPair.slice(1),
    ];
    expect(nextAction(midTopUp, PLAN)).toMatchObject({ move: "build" });
    expect(nextAction([openedCap(50), ...cappedNotScored], { ...PLAN, budget: 200 })).toMatchObject({
      move: "build",
    });
    expect(nextAction([openedCap(50), ...cappedNotScored], { ...PLAN, budget: null })).toMatchObject({
      move: "build",
    });
    expect(nextAction([openedCap(50), ...cappedNotScored], { ...PLAN, budget: 50 })).toMatchObject({
      move: "end",
      ending: "budget",
    });
    const uncappedNotScored = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "not-scored", { capped: false, valid: roomBoth() }),
    ];
    expect(nextAction(uncappedNotScored, PLAN)).toMatchObject({ move: "build" });
    expect(
      nextAction(
        [
          opened(),
          ...uncappedNotScored,
          ...compared("g-2", STARTER, "h-1", "not-scored", { capped: false, valid: roomBoth() }),
        ],
        PLAN,
      ),
    ).toMatchObject({ move: "end", ending: "stop" });

    const unfinishedOverPractice = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 2),
      checkpoint("b-1", "h-1"),
      ev("comparison.started", { session: "g-open", old: STARTER, fresh: "h-1", starter: STARTER }),
    ];
    expect(nextAction(unfinishedOverPractice, { ...PLAN, practice: 1 })).toMatchObject({
      move: "compare",
      id: "g-open",
    });
    expect(nextAction([CHECKED, FROZEN, FROZEN_PAIR, ...manyHeld("t", 1)], PLAN)).toMatchObject({
      move: "examine",
    });

    const unfinishedOverStep = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "step", { valid: roomStep() }),
      checkpoint("b-2", "h-2"),
      ev("comparison.started", { session: "g-open", old: STARTER, fresh: "h-2", starter: STARTER }),
    ];
    expect(nextAction(unfinishedOverStep, PLAN)).toMatchObject({ move: "compare", id: "g-open" });

    expect(nextAction(unfinishedOverStep, { ...PLAN, unprepared: true })).toMatchObject({
      move: "compare",
      id: "g-open",
    });

    const decidesOpen = [
      ...base,
      ev("build.checkpoint", { session: "b-1", harness: "h-1", incumbent: STARTER }),
      ev("comparison.started", { session: "g-open", old: STARTER, fresh: "h-1", starter: STARTER }),
    ];
    expect(nextAction(decidesOpen, PLAN)).toMatchObject({
      move: "compare",
      id: "g-open",
      code: "unfinished",
    });

    const full = { old: [0, 0, 2], fresh: [0, 0, 2], informative: { old: 0, fresh: 0 } };
    const noRoomSincePromotion = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "step", { valid: roomStep() }),
      promotedH1(),
      ...manyHeld("e", 8),
      checkpoint("b-2", "h-2"),
      ...compared("g-2", "h-1", "h-2", "no-step", { valid: full }),
    ];
    expect(nextAction(noRoomSincePromotion, PLAN)).toMatchObject({ move: "build" });
    const second = compared("g-3", "h-1", "h-3", "no-step", { valid: full });
    expect(nextAction([opened(), ...noRoomSincePromotion, ...second], PLAN)).toMatchObject({
      move: "end",
      ending: "stop",
    });

    const stepOverRevert = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "step", { valid: roomStep() }),
      promotedH1(),
      ...manyHeld("e", 6),
      ...compared("g-2", "h-1", STARTER, "no-step", {
        versions: ["e-0"],
        scored: { wins: 0, losses: 1, ties: 0 },
        valid: roomBoth(),
      }),
      checkpoint("b-2", "h-2"),
      ...compared("g-3", "h-1", "h-2", "step", { versions: ["e-0"], valid: roomStep() }),
    ];
    expect(nextAction(stepOverRevert, PLAN)).toMatchObject({ move: "promote", harness: "h-2" });

    const zeroTasksAfterCompare = [
      CHECKED,
      FROZEN,
      ...held("t-1"),
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "no-step", { valid: roomBoth() }),
      ev("task.state", { version: "t-1", state: "disputed" }),
    ];
    expect(nextAction(zeroTasksAfterCompare, PLAN)).toMatchObject({ move: "examine" });
    const equalHeldAndReleased = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 2),
      released("t-0"),
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "no-step", { valid: roomBoth() }),
    ];
    expect(nextAction(equalHeldAndReleased, PLAN)).toMatchObject({ move: "build" });
  });

  it("tracks newly admitted checker faults, latest unaudited draft, and interrupted draft tries", () => {
    const readWithFault = ev("checker.read", {
      contract: "c",
      checks: "k",
      faults: ["c1"],
      admitted: ["c1"],
    });
    expect(nextAction([readWithFault], { ...PLAN, admits: ["c1"] })).toMatchObject({
      move: "end",
      ending: "exam",
    });
    expect(nextAction([readWithFault], { ...PLAN, admits: ["c1", "c2"] })).toMatchObject({ move: "accept" });

    const draftedLog = [
      ev("exam.drafted", { session: "d-1" }),
      ev("referee.draft", { session: "d-1", error: "old error" }),
      ev("exam.drafted", { session: "d-2" }),
    ];
    expect(unaudited(draftedLog)).toBeNull();
    expect(unaudited([...draftedLog, ev("referee.draft", { session: "d-2", verdict: "sound" })])).toBeNull();
    expect(
      unaudited(
        [
          ...draftedLog,
          ev("referee.draft", { session: "d-2", verdict: "sound", instrumentDigest: "inst-a" }),
        ],
        "inst-a",
      ),
    ).toBeNull();
    expect(
      unaudited(
        [
          ...draftedLog,
          ev("referee.draft", { session: "d-2", verdict: "sound", instrumentDigest: "inst-a" }),
        ],
        "inst-b",
      ),
    ).toBe("audited exam instrument differs from current staged instrument");
    expect(unaudited([...draftedLog, ev("referee.draft", { session: "d-1", error: "other" })])).toBeNull();
    expect(unaudited([...draftedLog, ev("referee.draft", { session: "d-2", error: "new error" })])).toBe(
      "new error",
    );
    expect(
      unaudited([
        ...draftedLog,
        ev("referee.draft", {
          session: "d-2",
          verdict: "skipped",
          summary: "draft audit recorded no verdict",
          error: null,
        }),
      ]),
    ).toBe("draft audit recorded no verdict");
    expect(
      unaudited([
        ev("referee.draft", {
          session: "d-2",
          verdict: "skipped",
          summary: "draft audit recorded no verdict",
        }),
        ev("exam.drafted", { session: "d-2" }),
      ]),
    ).toBe("draft audit recorded no verdict");
    expect(
      unaudited([
        ev("referee.draft", {
          session: "d-2",
          verdict: "skipped",
          summary: "draft audit recorded no verdict",
        }),
        ev("referee.draft", { session: "d-2", verdict: "sound", instrumentDigest: "inst-a" }),
        ev("exam.drafted", { session: "d-2" }),
      ]),
    ).toBeNull();
    expect(unaudited([], "inst-a", true)).toBe("missing drafted exam session");
    const crossSession = [
      ev("referee.draft", { session: "d-1", verdict: "sound", instrumentDigest: "inst-a" }),
      ev("exam.drafted", { session: "d-2" }),
    ];
    expect(unaudited(crossSession, "inst-a", true)).toBe("the drafted exam has no independent audit");
    const soundSession = [
      ev("referee.draft", { session: "d-2", verdict: "sound", instrumentDigest: "inst-a" }),
      ev("exam.drafted", { session: "d-2" }),
    ];
    expect(unaudited(soundSession, "inst-a", true)).toBeNull();
    expect(unaudited(soundSession, "inst-b", true)).toBe(
      "audited exam instrument differs from current staged instrument",
    );
    const defectSession = [
      ev("referee.draft", { session: "d-2", verdict: "defects", instrumentDigest: "inst-a" }),
      ev("exam.drafted", { session: "d-2" }),
    ];
    expect(unaudited(defectSession, "inst-a", false)).toContain("did not return sound");
    expect(unaudited(defectSession, "inst-a", true)).toContain("did not return sound");
    expect(nextAction([CHECKED, ...manyHeld("t", 8)], PLAN)).toMatchObject({ move: "accept" });
    expect(nextAction([CHECKED, ...manyHeld("t", 8)], { ...PLAN, attended: true })).toMatchObject({
      move: "end",
      ending: "exam",
    });
    expect(
      nextAction(
        [
          ev("referee.draft", { session: "d-1", verdict: "sound", instrumentDigest: "inst-a" }),
          ev("exam.drafted", { session: "d-1" }),
          CHECKED,
          ...manyHeld("t", 8),
        ],
        { ...PLAN, currentInstrument: "inst-b" },
      ),
    ).toMatchObject({ move: "draft" });
    expect(
      nextAction(
        [
          ev("campaign.opened", {
            seats: { reviewer: { model: "claude/claude-opus-5-5", effort: "medium" } },
          }),
          ev("exam.drafted", { session: "d-1" }),
          CHECKED,
          ...manyHeld("t", 8),
        ],
        PLAN,
      ),
    ).toMatchObject({ move: "draft" });
    expect([40, 28, 20, 12, 6].map((target) => poweredFloor(0.02, target))).toEqual([30, 21, 15, 12, 8]);
    expect([40, 28, 20, 12, 11].map((tasks) => screenOf(tasks, 2))).toEqual([20, 14, 10, 10, undefined]);
    expect(
      nextAction(
        [...draftedLog, ev("referee.draft", { session: "d-2", error: "Provider is not configured" })],
        PLAN,
      ),
    ).toMatchObject({ move: "end", ending: "exam" });
    expect(
      nextAction([...draftedLog, ev("referee.draft", { session: "d-2", error: "rate limit" })], PLAN),
    ).toMatchObject({ move: "draft" });
    const refused = ev("referee.draft", { session: "d-2", error: "rate limit" });
    const otherDraft = ev("draft.finished", { session: "d-3", ended: "finished", tries: 1 });
    const settled = ev("draft.finished", { session: "d-2", ended: "finished", tries: 1 });
    expect(nextAction([...draftedLog, refused, settled, refused], PLAN)).toMatchObject({ move: "draft" });
    expect(nextAction([refused, ...draftedLog, refused, refused], PLAN)).toMatchObject({ move: "draft" });
    expect(nextAction([...draftedLog, refused, otherDraft, refused], PLAN)).toMatchObject({
      move: "end",
      ending: "exam",
    });

    const draftPlan: Plan = { ...PLAN, prompted: true };
    expect(nextAction([], draftPlan).why).toContain("no exam yet");
    const retryDraft = nextAction(
      [ev("draft.finished", { session: "d-0", ended: "finished", tries: 8 })],
      draftPlan,
    );
    expect(retryDraft.move).toBe("draft");
    expect(retryDraft.why).toMatch(/(?<!-)\b8 drafts across 1 session failed validation \(2 left\)/u);
    expect(
      nextAction(
        [
          ev("draft.finished", { session: "d-0", ended: "finished", tries: 3 }),
          ev("draft.finished", { session: "d-1", ended: "finished", tries: 2 }),
          ev("draft.finished", { session: "d-2", ended: "finished", tries: 1 }),
        ],
        draftPlan,
      ),
    ).toMatchObject({ move: "end", ending: "exam" });
    const killedEmpty = Array.from({ length: 4 }, (_, i) =>
      ev("draft.finished", { session: `d-${String(i)}`, ended: "killed" }),
    );
    expect(nextAction(killedEmpty, draftPlan)).toMatchObject({ move: "draft" });
    const killedZero = Array.from({ length: 4 }, (_, i) =>
      ev("draft.finished", { session: `d-${String(i)}`, ended: "killed", tries: 0 }),
    );
    expect(nextAction(killedZero, draftPlan)).toMatchObject({ move: "draft" });
    const killedWithTry = Array.from({ length: 3 }, (_, i) =>
      ev("draft.finished", { session: `d-${String(i)}`, ended: "killed", tries: 1 }),
    );
    expect(nextAction(killedWithTry, draftPlan)).toMatchObject({ move: "end", ending: "exam" });
    const finishedZero = Array.from({ length: 3 }, (_, i) =>
      ev("draft.finished", { session: `d-${String(i)}`, ended: "finished", tries: 0 }),
    );
    expect(nextAction(finishedZero, draftPlan)).toMatchObject({ move: "end", ending: "exam" });

    const stood = ev("exam.drafted", { session: "d-1" });
    expect(
      nextAction([stood, ev("referee.draft", { session: "d-1", verdict: "defects" })], {
        ...PLAN,
        left: { dollars: 0, reserve: 1 },
      }),
    ).toMatchObject({ move: "end", ending: "budget" });
    expect(
      nextAction(
        [
          ev("draft.finished", { session: "d-0", ended: "finished", tries: 1 }),
          ev("draft.finished", { session: "d-1", ended: "finished", tries: 1 }),
          ev("draft.finished", { session: "d-2", ended: "finished", tries: 1 }),
          stood,
          ev("referee.draft", { session: "d-1", verdict: "defects" }),
        ],
        PLAN,
      ),
    ).toMatchObject({ move: "end", ending: "exam" });
    const recovery = (error: string | null) =>
      nextAction([stood, ev("referee.draft", { session: "d-1", verdict: "defects", error })], PLAN);
    expect(recovery("transcript incomplete")).toEqual(recovery(null));
    expect(recovery("Provider is not configured")).toMatchObject({ move: "end", ending: "exam" });
    const twoRetries = [
      stood,
      ev("referee.draft", { session: "d-1", verdict: "defects" }),
      ev("draft.finished", { session: "d-1", ended: "stands", tries: 1 }),
      ev("referee.draft", { session: "d-1", error: "transient" }),
      ev("referee.draft", { session: "d-other", error: "transient" }),
      ev("referee.draft", { session: "d-1", verdict: "skipped" }),
    ];
    expect(nextAction(twoRetries, PLAN)).toMatchObject({ move: "draft" });
    for (const third of [
      ev("draft.finished", { session: "d-2", ended: "killed", tries: 0 }),
      ev("referee.draft", { session: "d-1", verdict: "skipped" }),
    ])
      expect(nextAction([...twoRetries, third], PLAN)).toMatchObject({ move: "end", ending: "exam" });
  });

  it("ends a frozen pair once the patience's Examiner sessions in a row add no task it can use", () => {
    const start = [opened(), CHECKED, FROZEN, ...examples(8), released("t-0")];
    const pair = [...start, FROZEN_PAIR];
    const sibling = (version: string) => [
      ev("task.proposed", { version, family: "closed", session: "x-w" }),
      ev("task.gate", { version, gate: 1, outcome: "passed" }),
    ];
    const [early, returning] = [sibling("early"), sibling("late")];
    const closing = [...sibling("practised"), released("practised")];
    const stopsOn = { move: "end", ending: "exam", code: "decision" };
    const goesOn = { move: "examine", code: "decision" };
    for (const [log, expected] of [
      [[...pair, examFin("x-1")], goesOn],
      [[...pair, examFin("x-1"), examFin("x-2")], stopsOn],
      [[...start, examFin("x-1"), examFin("x-2"), FROZEN_PAIR], stopsOn],
      [[...pair, examFin("x-1"), ...held("n-1"), examFin("x-2", ["n-1"]), examFin("x-3")], goesOn],
      [[...pair, examFin("x-1"), ...held("n-2"), repaired("n-1", "n-2"), examFin("x-2", ["n-1"])], goesOn],
      [[...pair, examFin("x-1", [], "killed"), examFin("x-2", [], "killed")], goesOn],
      [[...pair, ...early, ...closing, examFin("x-1", ["early"]), examFin("x-2")], stopsOn],
      [[...pair, ...closing, ...returning, examFin("x-1", ["late"]), examFin("x-2")], goesOn],
      [[CHECKED, FROZEN, examFin("x-1")], { move: "examine", code: "tasks" }],
      [[CHECKED, FROZEN, examFin("x-1"), examFin("x-2")], { move: "end", ending: "exam", code: "tasks" }],
    ] as const)
      expect(nextAction(log, PLAN)).toMatchObject(expected);
    expect(nextAction([...pair, examFin("x-1"), examFin("x-2")], PLAN).why).toStartWith(
      "2 Examiner sessions in a row added no evaluation tasks",
    );

    const powered = poweredFloor(PLAN.wanted.level, 40);
    const undecided = [
      ev("campaign.opened", { freshIncumbent: true }),
      CHECKED,
      FROZEN,
      ev("build.checkpoint", { session: "b-1", harness: "h-1", incumbent: STARTER }),
      ...manyHeld("t", powered - 1),
    ];
    const large = { ...PLAN, practice: null, wanted: { ...PLAN.wanted, target: 40 } };
    expect(nextAction(undecided, large)).toMatchObject({ move: "examine", code: "decision" });
    expect(nextAction([...undecided, ...held("last")], large)).toMatchObject({
      move: "compare",
      fresh: "h-1",
    });
  });

  it("asks for what the next draw still lacks, before a pair is frozen as after it, and never counts an example", () => {
    const start = [opened(), CHECKED, FROZEN, ...examples(3)];
    expect([null, 2].map((practice) => nextAction(start, { ...PLAN, practice }).move)).toEqual([
      "build",
      "prepare",
    ]);
    const beside = (events: readonly LogEvent[]) => besideBuild(events, PLAN)?.move ?? null;
    for (const [written, asked] of [
      [0, 8],
      [5, 3],
      [8, 0],
      [9, 0],
    ] as const) {
      const tasks = manyHeld("n", written);
      for (const events of [
        [...start, ...tasks],
        [...start, FROZEN_PAIR, ...tasks],
        [...start, ...tasks, FROZEN_PAIR],
      ])
        expect([tasksToAskFor(events, PLAN), beside(events)]).toEqual([asked, asked > 0 ? "examine" : null]);
      const registered = ev("comparison.started", {
        session: "g-1",
        old: STARTER,
        fresh: "h-1",
        starter: STARTER,
        tasks: Array.from({ length: written }, (_, at) => `n-${String(at)}`),
      });
      const [, report] = compared("g-1", STARTER, "h-1", "no-step", { valid: roomBoth() });
      if (report === undefined) throw new Error("no report");
      expect(tasksToAskFor([...start, FROZEN_PAIR, ...tasks, registered, report], PLAN)).toBe(8);
    }
    const idle = [...start, examFin("x-1"), examFin("x-2")];
    expect([beside(idle), beside(idle.slice(0, -1))]).toEqual([null, "examine"]);
    const small = { ...PLAN, practice: null, wanted: { ...PLAN.wanted, level: 0.02, target: 6 } };
    for (const [written, asked, move] of [
      [6, 2, "examine"],
      [7, 1, "examine"],
      [8, 0, "compare"],
    ] as const) {
      const pending = [...start, FROZEN_PAIR, ...manyHeld("n", written)];
      expect([tasksToAskFor(pending, small), nextAction(pending, small).move]).toEqual([asked, move]);
    }
  });

  it("keeps the promoted harness as opponent across ties, losses, vetoes and screens, and counts screened reports toward patience", () => {
    const tally = (wins: number, losses: number) => ({
      scored: { wins, losses, ties: 20 - wins - losses },
      valid: roomBoth(),
    });
    const first = (reading: string, extra: JsonObject) => compared("g-1", STARTER, "h-1", reading, extra);
    for (const [log, opponent] of [
      [first("no-step", tally(9, 8)), STARTER],
      [first("no-step", tally(6, 6)), STARTER],
      [first("no-step", tally(0, 0)), STARTER],
      [first("no-step", tally(4, 5)), STARTER],
      [first("no-step", { scored: { wins: 9, losses: 8, ties: 3, vetoed: true } }), STARTER],
      [first("no-step", { ...tally(5, 2), screened: true }), STARTER],
      [first("not-scored", {}), STARTER],
      [first("check-defects", {}), STARTER],
      [first("step", tally(9, 2)), STARTER],
      [[...first("step", tally(9, 2)), promotedH1()], "h-1"],
    ] as const) {
      expect(referenceOf([opened(), ...log])).toBe(opponent);
      expect(promoted([opened(), ...log])).toBe(opponent === "h-1" ? "h-1" : null);
      expect(standingOf([opened(), ...log])).toBe(opponent);
    }

    const lost = [opened(), ...first("no-step", tally(4, 5))];
    expect(notComparable(lost, "h-1", STARTER)).toContain("there is nothing new to compare");

    const base = [CHECKED, FROZEN, ...manyHeld("t", 8), released("t-0")];
    const noRoom = { old: [0, 0, 8], fresh: [0, 0, 8], informative: { old: 0, fresh: 0 } };
    const screenedTwice = (patience: number) => [
      opened(patience),
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "no-step", { screened: true, valid: noRoom }),
      checkpoint("b-2", "h-2"),
      ...compared("g-2", STARTER, "h-2", "no-step", { screened: true, valid: noRoom }),
    ];
    expect(nextAction(screenedTwice(2), PLAN)).toMatchObject({ move: "end", ending: "stop" });
    expect(nextAction(screenedTwice(3), { ...PLAN, patience: 3 }).move).toBe("build");
  });

  it("covers earlier pending promotions, fresh-side noRoom, post-revert build and baseline, and not-scored readings", () => {
    const base = [CHECKED, FROZEN, ...manyHeld("t", 8), released("t-0")];
    const earlierStep = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "step", { valid: roomStep() }),
      checkpoint("b-2", "h-2"),
    ];
    expect(nextAction(earlierStep, PLAN)).toMatchObject({ move: "promote", harness: "h-1" });

    const revertedWithRoom = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "step", { valid: roomStep() }),
      promotedH1(),
      ev("harness.reverted", { harness: STARTER, from: "h-1" }),
    ];
    expect(nextAction(revertedWithRoom, PLAN)).toMatchObject({ move: "build" });
  });

  it("counts every comparison without a step towards one patience, whatever it read and whoever wrote after it", () => {
    const defectLog = [CHECKED, FROZEN, ...manyHeld("t", 8), released("t-0"), checkpoint("b-1", "h-1")];
    const reading = [
      ...compared("g-1", STARTER, "h-1", "check-defects"),
      ...compared("g-2", STARTER, "h-2", "not-scored"),
    ];
    const endings = ["finished", "killed"] as const;
    const tailsOf = (length: number): (typeof endings)[number][][] =>
      length === 0 ? [[]] : tailsOf(length - 1).flatMap((head) => endings.map((one) => [...head, one]));
    let checked = 0;
    for (const before of [[], ["finished"]]) {
      for (const tail of [0, 1, 2, 3, 4].flatMap(tailsOf)) {
        const log = [
          ...defectLog,
          ...before.map((ended, at) => examFin(`x-before-${String(at)}`, [], ended)),
          ...reading,
          ...tail.map((ended, at) => examFin(`x-${String(at)}`, [], ended)),
        ];
        expect(nextAction([opened(2), ...log], PLAN)).toMatchObject({
          code: "bound",
          move: "end",
          ending: "stop",
        });
        const idle = tail.filter((ended) => ended === "finished").length;
        expect(nextAction([opened(3), ...log], PLAN)).toMatchObject(
          idle < PLAN.patience ? { move: "build" } : { move: "end", ending: "exam" },
        );
        checked += 1;
      }
    }
    expect(checked).toBe(2 * (1 + 2 + 4 + 8 + 16));
    const room = { old: [2, 2, 4], fresh: [2, 2, 4], informative: { old: 2, fresh: 2 } };
    const full = { old: [0, 0, 8], fresh: [0, 0, 8], informative: { old: 0, fresh: 0 } };
    for (const valid of [room, full]) {
      const log = [...defectLog, ...compared("g-1", STARTER, "h-1", "no-step", { valid })];
      expect(nextAction(log, PLAN)).toMatchObject({ code: "build", move: "build" });
      expect(nextAction(log, PLAN).why).toContain("comparison g-1 read no-step");
      expect(nextAction([opened(1), ...log], PLAN)).toMatchObject({ code: "bound", ending: "stop" });
    }
  });

  it("starts the count of idle Examiner sessions again when an ended campaign is continued", () => {
    const pair = [
      CHECKED,
      FROZEN,
      ev("build.checkpoint", { session: "b-1", harness: "h-1", incumbent: STARTER }),
    ];
    const idle = [examFin("x-1"), examFin("x-2")];
    const ended = ev("campaign.ended", { ending: "exam" });
    const wants = { ...PLAN, patience: 2, wanted: { ...PLAN.wanted, target: 6 } };
    expect(nextAction([...pair, ...idle], wants)).toMatchObject({ move: "end", ending: "exam" });
    expect(nextAction([...pair, ...idle, ended], wants)).toMatchObject({ move: "examine" });
    expect(nextAction([...pair, ...idle, ended, examFin("x-3")], wants)).toMatchObject({ move: "examine" });
    expect(nextAction([...pair, ...idle, ended, examFin("x-3"), examFin("x-4")], wants)).toMatchObject({
      move: "end",
    });
  });
});
