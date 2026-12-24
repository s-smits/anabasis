import { describe, expect, it } from "bun:test";
import { nextAction, practiceDue, supplyRun, tasksToAskFor, unaudited } from "../src/campaign/scheduler.ts";
import type { Plan } from "../src/campaign/admission.ts";
import type { EventKind, LogEvent } from "../src/kernel/log.ts";
import { poweredFloor } from "../src/kernel/compare.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";

const AT = "2026-11-26T00:00:00.000Z";
const ev = (kind: EventKind, data: JsonObject): LogEvent => ({ at: AT, kind, data });
const STARTER = "starter-h";
const CHECKED: LogEvent = ev("checker.read", { contract: "c", checks: "k", faults: [] });
const FROZEN: LogEvent = ev("contract.frozen", { contract: "c", checks: "k" });
const PLAN: Plan = {
  patience: 2,
  unprepared: false,
  practice: 2,
  wanted: { target: 8, level: 0.1, solves: 2 },
  prompted: false,
  admits: [],
  left: null,
  promotions: null,
};

const examFin = (session: string, heldIds: readonly string[] = [], ended = "finished") =>
  ev("exam.finished", { session, ended, held: [...heldIds] });
const promotedH1 = () => ev("harness.promoted", { harness: "h-1", from: STARTER, rests: [] });
const released = (version: string) => ev("task.state", { version, state: "released" });
const checkpoint = (session: string, harness: string) => ev("build.checkpoint", { session, harness });
const roomBoth = (): JsonObject => ({ old: [1, 1, 0], fresh: [1, 1, 0], informative: { old: 1, fresh: 1 } });
const roomStep = (): JsonObject => ({ old: [1, 1, 0], fresh: [0, 1, 1], informative: { old: 1, fresh: 1 } });
const held = (version: string): LogEvent[] => [
  ev("task.proposed", { version }),
  ev("task.gate", { version, gate: 1, outcome: "passed" }),
];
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
    const unprepared = [CHECKED, FROZEN, ...manyHeld("t", 14), ...step];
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
    expect(nextAction([...defectLog, ...unscored, ...again], PLAN)).toMatchObject({ ending: "exam" });

    const cappedNotScored = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "not-scored", { capped: true }),
    ];
    expect(nextAction(cappedNotScored, PLAN)).toMatchObject({ move: "end", ending: "budget" });
    const uncappedNotScored = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "not-scored", { capped: false, valid: roomBoth() }),
    ];
    expect(nextAction(uncappedNotScored, PLAN)).toMatchObject({ move: "build" });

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
    expect(nextAction([CHECKED, FROZEN, ...manyHeld("t", 1)], PLAN)).toMatchObject({ move: "examine" });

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
    const noRoomOverUnread = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "step", { valid: roomStep() }),
      promotedH1(),
      ...manyHeld("e", 8),
      checkpoint("b-2", "h-2"),
      ...compared("g-2", "h-1", "h-2", "no-step", { valid: full }),
      ...manyHeld("f", 8),
    ];
    expect(nextAction(noRoomOverUnread, PLAN)).toMatchObject({ move: "compare", code: "unread" });
    expect(
      nextAction([...noRoomOverUnread, ...compared("g-3", "h-1", STARTER, "no-step", { valid: full })], PLAN),
    ).toMatchObject({ move: "examine", code: "no-room" });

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
    expect([poweredFloor(0.02, 20), poweredFloor(0.02, 12), poweredFloor(0.02, 6)]).toEqual([15, 12, 8]);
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
    const tooWideFamilies = [
      CHECKED,
      FROZEN,
      ...["a1", "a2", "b1", "b2"].flatMap((version) => [
        ev("task.proposed", { version, family: version[0] ?? "f" }),
        ev("task.gate", { version, gate: 1, outcome: "passed" }),
      ]),
    ];
    expect(nextAction(tooWideFamilies, { ...PLAN, practice: 1 }).move).not.toBe("prepare");
  });

  it("tracks stalledRounds across reference switches, pre-comparison gates, order, and wantsTasks patience", () => {
    const base = [CHECKED, FROZEN, ...manyHeld("t", 8), released("t-0")];
    const earlierRef = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "step"),
      examFin("x-1"),
      promotedH1(),
      ...compared("g-2", STARTER, "h-1", "no-step"),
    ];
    expect(supplyRun(earlierRef, PLAN)).toBe(0);

    const gatedBeforeCompare = [
      ...base,
      ...held("pre-1"),
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "no-step"),
      examFin("x-1"),
      examFin("x-2", ["pre-1"]),
    ];
    expect(supplyRun(gatedBeforeCompare, PLAN)).toBe(1);
    expect(supplyRun([...gatedBeforeCompare, released("pre-1")], PLAN)).toBe(1);

    const proposedBeforeGatedAfter = [
      ...base,
      ev("task.proposed", { version: "split-1" }),
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "no-step"),
      examFin("x-1"),
      ev("task.gate", { version: "split-1", gate: 1, outcome: "passed" }),
      examFin("x-2", ["split-1"]),
    ];
    expect(supplyRun(proposedBeforeGatedAfter, PLAN)).toBe(0);

    const gatedAfterCompare = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "no-step"),
      examFin("x-1"),
      ...held("post-1"),
      examFin("x-2", ["post-1"]),
    ];
    expect(supplyRun(gatedAfterCompare, PLAN)).toBe(0);

    const powered = poweredFloor(PLAN.wanted.level, 40);
    const undecided = [
      ev("campaign.opened", { freshIncumbent: true }),
      CHECKED,
      FROZEN,
      ev("build.checkpoint", { session: "b-1", harness: "h-1", incumbent: STARTER }),
      ...manyHeld("t", powered),
    ];
    const large = { ...PLAN, practice: null, wanted: { ...PLAN.wanted, target: 40 } };
    expect(nextAction(undecided, large)).toMatchObject({ move: "examine", code: "decision" });
    const compares = { move: "compare", fresh: "h-1" };
    expect(nextAction([...undecided, examFin("x-1")], large)).toMatchObject(compares);
    const oneShort = [...undecided, ...manyHeld("u", 39 - powered)];
    expect(nextAction(oneShort, large)).toMatchObject({ move: "examine", code: "decision" });
    expect(nextAction([...oneShort, ...held("last")], large)).toMatchObject(compares);

    const emptyFirst = [...base, examFin("x-1"), examFin("x-2")];
    expect(supplyRun(emptyFirst, PLAN)).toBe(2);
    const review = ev("campaign.move", { move: "examine", code: "practice", session: "x-1" });
    expect(supplyRun([review, ...emptyFirst], PLAN)).toBe(1);

    const shortWithPatienceSpent = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 3),
      released("t-0"),
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "no-step", { valid: roomBoth() }),
      examFin("x-1"),
      examFin("x-2"),
    ];
    const spent = nextAction(shortWithPatienceSpent, PLAN);
    expect(spent).toMatchObject({ move: "end", ending: "exam" });
    expect(spent.why).toStartWith("2 Examiner sessions in a row added no evaluation tasks");
  });

  it("counts partial progress but no credit for siblings of closed practice families", () => {
    const plan = { ...PLAN, practice: null };
    const events = [CHECKED, FROZEN, ...manyHeld("start", 2)];
    for (let i = 0; i < 6; i += 1) {
      expect(tasksToAskFor(events, plan)).toBe(6 - i);
      const id = `next-${String(i)}`;
      events.push(...held(id), examFin(id, [id]));
      expect(supplyRun(events, plan)).toBe(0);
    }
    expect(tasksToAskFor(events, plan)).toBe(0);
    expect(supplyRun([...events, released("next-4"), released("next-5")], plan)).toBe(0);
    const sibling = (version: string) => [
      ev("task.proposed", { version, family: "closed" }),
      ev("task.gate", { version, gate: 1, outcome: "passed" }),
    ];
    events.push(...sibling("practice"), released("practice"));
    for (const id of ["repeat-1", "repeat-2"]) events.push(...sibling(id), examFin(id, [id]));
    expect(supplyRun(events, plan)).toBe(2);
  });

  it("requests only the unmet shortage and checks practice release bounds", () => {
    const noTasks = [CHECKED, FROZEN];
    expect(
      tasksToAskFor(noTasks, { ...PLAN, wanted: { target: 20, level: 0.02, solves: 2 }, practice: 4 }),
    ).toBe(19);
    expect(
      tasksToAskFor([CHECKED, FROZEN, ...manyHeld("t", 2), released("t-0")], {
        ...PLAN,
        wanted: { target: 20, level: 0.02, solves: 2 },
        practice: 6,
      }),
    ).toBe(19);
    expect(
      tasksToAskFor([CHECKED, FROZEN, ...manyHeld("t", 5)], {
        ...PLAN,
        wanted: { target: 8, level: 0.1, solves: 2 },
        practice: null,
      }),
    ).toBe(3);
    expect(tasksToAskFor([CHECKED, FROZEN, ...manyHeld("t", 1)], { ...PLAN, practice: null })).toBe(7);
    expect(
      tasksToAskFor([CHECKED, FROZEN, ...manyHeld("t", 6)], {
        ...PLAN,
        wanted: { target: 6, level: 0.02, solves: 2 },
        practice: null,
      }),
    ).toBe(2);
    expect(
      nextAction([CHECKED, FROZEN, ...manyHeld("t", 6)], {
        ...PLAN,
        wanted: { target: 6, level: 0.02, solves: 2 },
        practice: null,
      }),
    ).toMatchObject({ code: "tasks", move: "examine" });
    const fresh = [ev("campaign.opened", { freshIncumbent: true }), CHECKED, FROZEN, ...manyHeld("t", 1)];
    expect([PLAN, { ...PLAN, practice: null }].map((plan) => nextAction(fresh, plan).move)).toEqual([
      "prepare",
      "build",
    ]);
    expect(tasksToAskFor([CHECKED, FROZEN, ...manyHeld("t", 5)], PLAN)).toBe(5);
    expect(
      tasksToAskFor(
        [CHECKED, FROZEN, ...manyHeld("t", 12), released("t-0"), released("t-1"), released("t-2")],
        { ...PLAN, wanted: { target: 20, level: 0.02, solves: 2 }, practice: 6 },
      ),
    ).toBe(9);
    expect(tasksToAskFor([CHECKED, FROZEN, ...manyHeld("t", 10)], PLAN)).toBe(0);
    const comparedUnpromoted = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 8),
      released("t-0"),
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "no-step"),
    ];
    expect(
      tasksToAskFor(comparedUnpromoted, { ...PLAN, wanted: { target: 40, level: 0.1, solves: 2 } }),
    ).toBe(34);
    const afterPromo = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 8),
      released("t-0"),
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "step"),
      promotedH1(),
      released("t-1"),
    ];
    expect(
      tasksToAskFor(afterPromo, { ...PLAN, wanted: { target: 40, level: 0.02, solves: 2 }, practice: 4 }),
    ).toBe(43);
    expect(
      tasksToAskFor(afterPromo, { ...PLAN, wanted: { target: 20, level: 0.02, solves: 2 }, practice: 6 }),
    ).toBe(25);
    expect(
      tasksToAskFor(afterPromo, { ...PLAN, wanted: { target: 8, level: 0.1, solves: 2 }, practice: 2 }),
    ).toBe(9);
    for (const [post, asked] of [
      [12, 13],
      [20, 5],
    ] as const) {
      expect(
        tasksToAskFor([...afterPromo, ...manyHeld("post", post)], {
          ...PLAN,
          wanted: { target: 20, level: 0.02, solves: 2 },
          practice: 6,
        }),
      ).toBe(asked);
    }
    const exactSweepLog = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 8),
      released("t-0"),
      ev("task.proposed", { version: "a-edge" }),
      checkpoint("b-1", "h-1"),
      ev("comparison.started", { session: "g-1", old: STARTER, fresh: "h-1", starter: STARTER }),
      ev("task.gate", { version: "a-edge", gate: 1, outcome: "passed" }),
      ev("comparison.reported", {
        session: "g-1",
        old: STARTER,
        fresh: "h-1",
        starter: STARTER,
        reading: "no-step",
        versions: ["t-1"],
        scored: { wins: 0, losses: 0, ties: 1 },
        valid: { old: [0, 0, 1], fresh: [0, 0, 1], informative: { old: 0, fresh: 0 } },
      }),
      ...manyHeld("b", 3),
    ];
    expect(
      nextAction(exactSweepLog, { ...PLAN, wanted: { target: 8, level: 0.1, solves: 2 } }),
    ).toMatchObject({ move: "compare", fresh: "latest" });
    const oneShortAfterCompare = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 7),
      released("t-0"),
      checkpoint("b-1", "h-1"),
      ...held("pre-edge"),
      ...compared("g-1", STARTER, "h-1", "no-step"),
      ...manyHeld("b", 3),
    ];
    expect(
      nextAction(oneShortAfterCompare, { ...PLAN, wanted: { target: 8, level: 0.1, solves: 2 } }),
    ).toMatchObject({ move: "examine" });

    expect(practiceDue([CHECKED, FROZEN, ...manyHeld("t", 8)], null, 0.1)).toBeNull();
    expect(practiceDue([CHECKED, FROZEN, ...manyHeld("t", 4)], 3, 0.1)?.to).toBe(1);
    expect(practiceDue([CHECKED, FROZEN, ...manyHeld("t", 2)], 3, 0.1)?.picked).toHaveLength(1);
    expect(practiceDue([CHECKED, FROZEN, ...manyHeld("t", 1)], 3, 0.1)).toBeNull();
    const disputedOpening = [
      CHECKED,
      FROZEN,
      ...manyHeld("ex", 1),
      released("ex-0"),
      ev("task.state", { version: "ex-0", state: "disputed" }),
      ...manyHeld("t", 20),
    ];
    expect(practiceDue(disputedOpening, 6, 0.02, 20)?.to).toBe(5);
    expect(
      practiceDue(
        [
          CHECKED,
          FROZEN,
          ...manyHeld("ex", 1),
          released("ex-0"),
          ev("task.state", { version: "ex-0", state: "disputed" }),
          ...manyHeld("t", 15),
        ],
        6,
        0.02,
        20,
      ),
    ).toBeNull();
    const afterPromoTasks = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 12),
      checkpoint("b-1", "h-1"),
      ...compared("g-0", STARTER, "h-1", "step", { level: 0.1 }),
      promotedH1(),
      ...manyHeld("n", 10),
    ];
    expect(practiceDue(afterPromoTasks, 3, 0.1)?.to).toBe(3);
    const alreadyOneReleased = [...afterPromoTasks, released("n-0")];
    expect(practiceDue(alreadyOneReleased, 3, 0.1)?.to).toBe(3);
    const poweredFifteen = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 16),
      released("t-0"),
      ...compared("g-1", STARTER, "h-1", "no-step", { level: 0.02, versions: ["t-1"] }),
    ];
    expect(practiceDue(poweredFifteen, 6, 0.02, 20)).toBeNull();
    expect(practiceDue([...poweredFifteen, ...manyHeld("x", 6)], 6, 0.02, 20)?.to).toBe(4);
  });

  it("covers earlier pending promotions, fresh-side noRoom, post-revert build and baseline, not-scored recompare, and practiceDue nonFrontier", () => {
    const base = [CHECKED, FROZEN, ...manyHeld("t", 8), released("t-0")];
    const earlierStep = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "step", { valid: roomStep() }),
      checkpoint("b-2", "h-2"),
    ];
    expect(nextAction(earlierStep, PLAN)).toMatchObject({ move: "promote", harness: "h-1" });
    for (const [freshIncumbent, promotes] of [
      [true, false],
      [false, true],
    ] as const) {
      const cut = compared("g-1", STARTER, "h-1", "step", { valid: roomStep(), capped: true });
      const { move } = nextAction([ev("campaign.opened", { freshIncumbent }), ...base, ...cut], PLAN);
      expect(move === "promote").toBe(promotes);
    }

    const freshSideNoRoom = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "step", {
        valid: { old: [1, 1, 0], fresh: [0, 0, 1], informative: { old: 1, fresh: 0 } },
      }),
      promotedH1(),
      examFin("x-1"),
    ];
    const freshNext = nextAction(freshSideNoRoom, PLAN);
    expect(freshNext.move).toBe("examine");
    expect(freshNext.why).toContain("left too little scoring headroom for it");
    const starterSideNoRoom = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "step", { valid: roomStep() }),
      promotedH1(),
      ...manyHeld("e", 6),
      ...compared("g-2", "h-1", STARTER, "no-step", {
        versions: ["e-0"],
        scored: { wins: 0, losses: 1, ties: 0 },
        valid: { old: [1, 1, 0], fresh: [0, 0, 1], informative: { old: 1, fresh: 0 } },
      }),
      ev("harness.reverted", { harness: STARTER, from: "h-1" }),
      examFin("x-1"),
    ];
    expect(nextAction(starterSideNoRoom, PLAN)).toMatchObject({
      move: "examine",
      code: "no-room",
      why: "harness starter- is the current reference and comparison g-2 left too little scoring headroom for it: waking Examiner to write harder tasks",
    });

    const full = { old: [0, 0, 2], fresh: [0, 0, 2], informative: { old: 0, fresh: 0 } };
    const writtenBeforeLastRead = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "no-step", { valid: full }),
      ...manyHeld("e", 6),
      ...compared("g-2", STARTER, "h-0", "no-step", { valid: full }),
    ];
    expect(nextAction(writtenBeforeLastRead, PLAN)).toMatchObject({ move: "examine", code: "no-room" });

    const revertedWithRoom = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "step", { valid: roomStep() }),
      promotedH1(),
      ev("harness.reverted", { harness: STARTER, from: "h-1" }),
    ];
    expect(nextAction(revertedWithRoom, PLAN)).toMatchObject({ move: "build" });

    const notScoredEnoughNew = [
      ...base,
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "not-scored", { valid: roomBoth() }),
      ...manyHeld("n", 4),
    ];
    expect(nextAction(notScoredEnoughNew, PLAN)).toMatchObject({ move: "compare", fresh: "latest" });

    const dupReport = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 12),
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "no-step"),
      released("t-0"),
      released("t-1"),
      ev("comparison.reported", {
        session: "g-1",
        old: STARTER,
        fresh: "h-1",
        starter: STARTER,
        reading: "no-step",
        versions: ["t-2"],
        scored: { wins: 0, losses: 0, ties: 1 },
      }),
    ];
    expect(practiceDue(dupReport, 2, 0.1)).toBeNull();

    const confirmedH1 = [
      ...compared("g-0", STARTER, "h-1", "step", { level: 0.1 }),
      promotedH1(),
      ...manyHeld("n", 7),
      ...compared("g-s", "h-1", STARTER, "no-step", {
        level: 0.1,
        versions: ["n-0", "n-1", "n-2", "n-3"],
        scored: { differences: [-1, -1, -1, -1] },
      }),
    ];
    const nonFrontierRelease = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 2),
      checkpoint("b-1", "h-1"),
      ...confirmedH1,
      ...compared("g-1", "h-1", "h-2", "no-step", { versions: ["n-0"] }),
      released("t-0"),
    ];
    expect(practiceDue(nonFrontierRelease, 3, 0.1)).toBeNull();
    const postSinceNewRelease = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 2),
      checkpoint("b-1", "h-1"),
      ...confirmedH1,
      ...compared("g-1", "h-1", "h-2", "no-step", { versions: ["n-0"] }),
      ...manyHeld("m", 2),
      released("m-0"),
    ];
    expect(practiceDue(postSinceNewRelease, 3, 0.1)?.to).toBe(3);

    const postPromoSevenNew = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 8),
      checkpoint("b-1", "h-1"),
      ...confirmedH1,
    ];
    expect(practiceDue(postPromoSevenNew, 3, 0.1)?.to).toBe(1);
    const afterReleaseBaseline = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 8),
      ...manyHeld("b", 8),
      released("t-0"),
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "no-step"),
      ...manyHeld("c", 1),
    ];
    expect(practiceDue(afterReleaseBaseline, 3, 0.1)?.to).toBe(2);
    const gatedRightAfterRelease = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 8),
      ...manyHeld("b", 8),
      ev("task.proposed", { version: "c-0" }),
      released("t-0"),
      ev("task.gate", { version: "c-0", gate: 1, outcome: "passed" }),
      ...manyHeld("c-x", 3),
      ev("task.state", { version: "t-7", state: "refused" }),
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "no-step"),
    ];
    expect(practiceDue(gatedRightAfterRelease, 3, 0.1)?.to).toBe(3);
    const releasedAfterReading = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 8),
      ...manyHeld("b", 8),
      released("t-0"),
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "no-step"),
      ...manyHeld("c", 4),
      released("c-0"),
    ];
    expect(practiceDue(releasedAfterReading, 3, 0.1)?.to).toBe(3);
    const nothingWritten = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 8),
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "step", { valid: roomStep() }),
      promotedH1(),
      checkpoint("b-2", "h-2"),
      ...compared("g-2", "h-1", "h-2", "no-step"),
    ];
    expect(practiceDue(nothingWritten, 3, 0.1)).toBeNull();
    const revertedAfterWrittenEpoch = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 8),
      checkpoint("b-1", "h-1"),
      ...compared("g-1", STARTER, "h-1", "step", { valid: roomStep() }),
      promotedH1(),
      ...manyHeld("n", 6),
      ...compared("g-s", "h-1", STARTER, "no-step", {
        level: 0.1,
        versions: ["n-0", "n-1", "n-2", "n-3"],
        scored: { differences: [1, -1, 1, -1] },
      }),
      ev("harness.reverted", { harness: STARTER, from: "h-1" }),
    ];
    expect(practiceDue(revertedAfterWrittenEpoch, 3, 0.1)?.to).toBe(3);
    expect(
      practiceDue([...revertedAfterWrittenEpoch, released("n-0"), released("n-1"), released("n-2")], 3, 0.1),
    ).toBeNull();
    const revertedToConfirmedH1 = [
      CHECKED,
      FROZEN,
      ...manyHeld("t", 8),
      checkpoint("b-1", "h-1"),
      ...confirmedH1,
      checkpoint("b-2", "h-2"),
      ...compared("g-2", "h-1", "h-2", "step", { valid: roomStep() }),
      ev("harness.promoted", { harness: "h-2", from: "h-1", rests: [] }),
      ...manyHeld("m", 6),
      ...compared("g-s2", "h-2", STARTER, "no-step", {
        level: 0.1,
        versions: ["m-0", "m-1", "m-2", "m-3"],
        scored: { differences: [1, -1, 1, -1] },
      }),
      ev("harness.reverted", { harness: "h-1", from: "h-2" }),
    ];
    expect(practiceDue(revertedToConfirmedH1, 3, 0.1)?.to).toBe(3);
  });

  it("ends on the exam after two check-defects readings in a row, over every tail of up to four Examiner sessions", () => {
    const defectLog = [CHECKED, FROZEN, ...manyHeld("t", 8), released("t-0"), checkpoint("b-1", "h-1")];
    const reading = ["g-1", "g-2"].flatMap((id) => compared(id, STARTER, "h-1", "check-defects"));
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
        expect(nextAction(log, { ...PLAN, patience: 9 })).toMatchObject({
          code: "bound",
          move: "end",
          ending: "exam",
        });
        checked += 1;
      }
    }
    expect(checked).toBe(2 * (1 + 2 + 4 + 8 + 16));
    const roomValid = { old: [2, 2, 4], fresh: [2, 2, 4], informative: { old: 2, fresh: 2 } };
    const noRoomValid = { old: [0, 0, 8], fresh: [0, 0, 8], informative: { old: 0, fresh: 0 } };
    expect(
      nextAction(
        [...defectLog, ...compared("g-1", STARTER, "h-1", "no-step", { valid: noRoomValid }), examFin("x-1")],
        { ...PLAN, patience: 1 },
      ).why,
    ).toContain("1 Examiner session");
    const spoiled = [
      ...defectLog,
      ...compared("g-1", STARTER, "h-1", "no-step", { valid: noRoomValid }),
      ...compared("g-2", STARTER, "h-1", "check-defects"),
    ];
    expect(supplyRun(spoiled, PLAN)).toBe(0);
    const suppliedBetween = [
      ...defectLog,
      ...["g-1", "g-2"].flatMap((id) => compared(id, STARTER, "h-1", "no-step", { valid: noRoomValid })),
      ...held("n-1"),
      examFin("x-1", ["n-1"]),
      ...compared("g-3", STARTER, "h-1", "check-defects"),
      examFin("x-2"),
    ];
    expect(supplyRun(suppliedBetween, PLAN)).toBe(1);
    expect(
      nextAction([...defectLog, ...compared("g-1", STARTER, "h-1", "no-step", { valid: roomValid })], PLAN)
        .why,
    ).toContain("comparison g-1 read no-step");
    const lowRoomAt002 = [
      ...defectLog,
      ...compared("g-1", STARTER, "h-1", "no-step", {
        level: 0.02,
        valid: { old: [0, 5, 10], fresh: [0, 5, 10], informative: { old: 5, fresh: 5 } },
      }),
    ];
    const lowAction = nextAction(lowRoomAt002, { ...PLAN, wanted: { target: 20, level: 0.02, solves: 2 } });
    expect(lowAction).toMatchObject({ code: "no-room", move: "examine" });
    expect(lowAction.why).toContain("left too little scoring headroom for the reference harness");
    const enoughRoomAt002 = [
      ...defectLog,
      ...compared("g-1", STARTER, "h-1", "no-step", {
        level: 0.02,
        valid: { old: [0, 6, 9], fresh: [0, 6, 9], informative: { old: 6, fresh: 6 } },
      }),
    ];
    expect(
      nextAction(enoughRoomAt002, { ...PLAN, wanted: { target: 20, level: 0.02, solves: 2 } }),
    ).toMatchObject({ code: "build", move: "build" });
    expect(
      tasksToAskFor([CHECKED, FROZEN, ...manyHeld("t", 4)], {
        ...PLAN,
        wanted: { ...PLAN.wanted, target: 20, level: 0.1 },
      }),
    ).toBe(13);
    expect(practiceDue(defectLog, null, 0.1)).toBeNull();
    expect(
      practiceDue(
        [
          CHECKED,
          FROZEN,
          ...manyHeld("t", 12),
          ...compared("g-1", STARTER, "h-1", "no-step"),
          released("t-0"),
          ...manyHeld("n", 4),
        ],
        3,
        0.1,
      )?.to,
    ).toBe(3);
    expect(
      practiceDue(
        [
          CHECKED,
          FROZEN,
          ...manyHeld("t", 6),
          checkpoint("b-1", "h-1"),
          ...compared("g-1", STARTER, "h-1", "step", { valid: roomStep() }),
          promotedH1(),
          ...manyHeld("n", 8),
          ...compared("g-s", "h-1", STARTER, "no-step", {
            level: 0.1,
            versions: ["n-0", "n-1", "n-2", "n-3", "n-4"],
            scored: { differences: [-1, -1, -1, -1, -1] },
          }),
          released("t-0"),
        ],
        3,
        0.1,
      )?.to,
    ).toBe(2);
  });
});
