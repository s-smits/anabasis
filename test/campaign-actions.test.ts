import { describe, expect, it } from "bun:test";
import { cohortSplitSummary } from "../src/campaign/climb.ts";
import type { ScheduledAction } from "../src/campaign/move.ts";
import type { Plan } from "../src/campaign/state.ts";
import { conditionId } from "../src/kernel/condition.ts";
import { append, type EventKind, type LogEvent } from "../src/kernel/log.ts";
import { comparisonToolErrors } from "../src/kernel/trace.ts";
import { mkdtempSync, rmSync } from "../src/meta/filesystem.ts";
import type { JsonObject, JsonValue } from "../src/meta/json-shape.ts";
import { keyIfDefined } from "../src/meta/optional-key.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { requireJsonValue } from "../src/meta/stable-json.ts";
import { solved } from "../tools/campaign/round.ts";
import { formatCampaignStatus } from "../tools/campaign/campaign-actions.ts";
import {
  CHOSE,
  comparisonOf,
  examinerRun,
  LED,
  MOVED,
  opened,
  readAgainst,
  selectComparison,
  sharedOf,
  turnOf,
} from "../tools/campaign/campaign-terms.ts";

import { condition } from "./helpers/examiner-seat.ts";

const AT = "2026-11-26T00:00:00.000Z";
const AT_ONE = "2026-11-26T00:01:00.000Z";
const AT_LATER = "2026-11-26T00:07:00.000Z";
const STARTER = "00000000starter";
const H1 = "11111111candidate";
const H2 = "22222222candidate";
const HASH = "contract-hash-1";

const ev = (kind: EventKind, data: JsonObject, at = AT): LogEvent => ({ at, kind, data });
const held = (version: string): LogEvent[] => [
  ev("task.proposed", { version }),
  ev("task.gate", { version, gate: 1, outcome: "passed" }),
];
const manyHeld = (prefix: string, count: number): LogEvent[] =>
  Array.from({ length: count }, (_, i) => held(`${prefix}-${String(i)}`)).flat();

const PLAN: Plan = {
  patience: 2,
  unprepared: false,
  practice: 2,
  wanted: { target: 5, level: 0.1, solves: 2 },
  pastStop: null,
  prompted: false,
  admits: [],
  left: null,
  promotions: null,
};

const BUILD_ACTION: ScheduledAction = { move: "build", code: "build", why: "continue" };
const COMPARE_STARTER: ScheduledAction = {
  move: "compare",
  code: "unread",
  fresh: "starter",
  reference: "promoted",
  why: "confirm",
};
const COMPARE_LATEST: ScheduledAction = {
  move: "compare",
  code: "unread",
  fresh: "latest",
  reference: "promoted",
  why: "recompare",
};

const pick = (events: readonly LogEvent[], overrides: Partial<Parameters<typeof selectComparison>[0]> = {}) =>
  selectComparison({
    events,
    plan: PLAN,
    decided: BUILD_ACTION,
    working: H1,
    reference: STARTER,
    contractHash: () => HASH,
    hasExaminer: true,
    examiningSession: null,
    ...overrides,
  });

const priorComp = (versions: readonly string[], fresh = H1): LogEvent[] => [
  ev("comparison.started", {
    session: "g-1",
    old: STARTER,
    fresh,
    starter: STARTER,
    tasks: [...versions],
    retained: [],
  }),
  ev("comparison.reported", {
    session: "g-1",
    old: STARTER,
    fresh,
    starter: STARTER,
    reading: "no-step",
    versions: [...versions],
    scored: { wins: 0, losses: 0, ties: versions.length },
    valid: { old: [1, 1, 0], fresh: [1, 1, 0], informative: { old: 1, fresh: 1 } },
  }),
];

const refusedOf = (result: ReturnType<typeof selectComparison>): string => {
  expect("refused" in result).toBe(true);
  return "refused" in result ? result.refused : "";
};

describe("selectComparison, readAgainst, and formatCampaignStatus", () => {
  it("handles reference match, scheduled starter/latest priority, duplicate refusal, lazy contractHash, and checkpoint freezing", () => {
    const base = [...manyHeld("t", 6), ev("build.checkpoint", { session: "b-1", harness: H1 })];
    let hashed = 0;
    const countHash = () => {
      hashed += 1;
      return HASH;
    };
    expect(refusedOf(pick(base, { working: STARTER, contractHash: countHash }))).toContain(
      "harness/ is the reference harness: there is nothing to compare",
    );
    expect(hashed).toBe(0);

    expect(pick(base, { working: STARTER, decided: COMPARE_STARTER, contractHash: countHash })).toEqual({
      move: COMPARE_STARTER,
      note: "harness/ is the reference harness, so the starter harness was read against it.",
    });
    expect(pick(base, { working: STARTER, decided: COMPARE_LATEST, contractHash: countHash })).toEqual({
      move: COMPARE_LATEST,
      note: "harness/ is the reference harness, so the latest harness was read against it.",
    });
    expect(pick(base, { working: H1, decided: COMPARE_STARTER, contractHash: countHash })).toEqual({
      move: COMPARE_STARTER,
      note: "The table's comparison of the starter ran first: compare reads harness/ next.",
    });
    expect(hashed).toBe(0);

    const alreadyCompared = [...base, ...priorComp(["t-0", "t-1", "t-2", "t-3", "t-4"], H1)];
    expect(readAgainst(alreadyCompared, H1, STARTER)).toBe(true);
    expect(readAgainst(alreadyCompared, H2, STARTER)).toBe(false);
    expect(
      refusedOf(pick([...alreadyCompared, ...manyHeld("fresh", 5)], { working: H1, decided: BUILD_ACTION })),
    ).toContain("read against the reference");
    expect(pick(alreadyCompared, { working: H1, decided: COMPARE_LATEST })).toEqual({
      move: COMPARE_LATEST,
      note: "",
    });
    expect(refusedOf(pick(alreadyCompared, { working: H2, decided: COMPARE_LATEST }))).toContain(
      "4 of 5 frontier tasks (80%) already scored in comparison g-1",
    );

    expect(pick(base, { working: H1, contractHash: countHash })).toEqual({
      move: { move: "compare", code: LED, fresh: H1, reference: "promoted", why: CHOSE },
      note: "",
    });
    expect(hashed).toBe(1);
    expect(pick(base, { working: H2 })).toEqual({
      move: { move: "compare", code: LED, fresh: H2, reference: "promoted", why: CHOSE },
      note: "",
      froze: H2,
    });

    const owedEvents = [
      ...manyHeld("t", 6),
      ev("comparison.started", { session: "g-1", old: STARTER, fresh: H1, starter: STARTER }),
      ev("comparison.reported", { session: "g-1", old: STARTER, fresh: H1, reading: "step" }),
      ev("harness.promoted", { harness: H1 }),
    ];
    expect(
      refusedOf(
        pick(owedEvents, {
          working: H2,
          decided: { move: "examine", code: "examine", why: "need new tasks" },
        }),
      ),
    ).toContain("starter comparison");
  });

  it("enforces exact frontier OVERLAP_LIMIT refusal, active Examiner guidance, and supply patience bypass", () => {
    const fiveTasks = ["t-0", "t-1", "t-2", "t-3", "t-4"];
    const base = [
      ...manyHeld("t", 5),
      ev("build.checkpoint", { session: "b-1", harness: H1 }),
      ...priorComp(fiveTasks, H1),
    ];

    const atExactLimit = [...base, ...held("n-0")];
    const refusedIdle = refusedOf(pick(atExactLimit, { working: H2 }));
    expect(refusedIdle).toContain("4 of 5 frontier tasks (80%) already scored in comparison g-1");
    expect(refusedIdle).toContain("Fresh tasks are needed before comparing another candidate.");
    const refusedWriting = refusedOf(pick(atExactLimit, { working: H2, examiningSession: "x-4" }));
    expect(refusedWriting).toContain("4 of 5 frontier tasks (80%) already scored in comparison g-1");
    expect(refusedWriting).toContain("Examiner session x-4 is still writing tasks.");

    const belowLimit = [...base, ...manyHeld("n", 2)];
    expect(pick(belowLimit, { working: H2 })).toMatchObject({
      move: { move: "compare", fresh: H2 },
      froze: H2,
    });

    expect(pick(atExactLimit, { working: H2, hasExaminer: false })).toMatchObject({
      move: { move: "compare", fresh: H2 },
    });

    const oneEmpty = [...atExactLimit, ev("exam.finished", { session: "x-1", ended: "finished", held: [] })];
    expect(refusedOf(pick(oneEmpty, { working: H2 }))).toContain("4 of 5 frontier tasks (80%)");
    const patienceSpent = [...oneEmpty, ev("exam.finished", { session: "x-2", ended: "finished", held: [] })];
    expect(pick(patienceSpent, { working: H2 })).toMatchObject({
      move: { move: "compare", fresh: H2 },
    });
  });

  it("asks for tasks below the powered floor only while a fresh comparison can use them", () => {
    for (const count of [0, 5, 6, 7]) {
      for (const hasExaminer of [false, true]) {
        for (const failures of [0, 1, 2]) {
          const events = [
            ...manyHeld("p", count),
            ev("build.checkpoint", { session: "b-1", harness: H1 }),
            ...Array.from({ length: failures }, (_, i) =>
              ev("exam.finished", { session: `x-${String(i + 1)}`, ended: "finished", held: [] }),
            ),
          ];
          const needed = count < 6 && hasExaminer && failures < PLAN.patience;
          for (const decided of [BUILD_ACTION, COMPARE_LATEST, COMPARE_STARTER]) {
            const selected = pick(events, { hasExaminer, decided });
            expect("move" in selected).toBe(true);
            expect("needsTasks" in selected).toBe(needed);
            expect("froze" in selected).toBe(false);
          }
          const unchanged = pick(events, { working: STARTER, hasExaminer });
          expect("refused" in unchanged).toBe(true);
          expect("needsTasks" in unchanged).toBe(false);
        }
      }
    }
  });

  it("formats open comparison duration from start or latest solve, Examiner progress and budget", () => {
    const turnWith = (events: readonly LogEvent[], plan: Plan = PLAN) => ({ events, plan });
    const openNoSolves = [
      ...manyHeld("t", 6),
      ev(MOVED, { move: "examine", session: "x-1" }),
      ev("exam.started", { session: "x-1" }),
      ...held("x-t0"),
      ev("comparison.started", { session: "g-1", old: STARTER, fresh: H1, starter: STARTER }),
    ];
    const withoutSolves = formatCampaignStatus(
      turnWith(openNoSolves, { ...PLAN, left: { dollars: 12.5, reserve: 3 } }),
      undefined,
    );
    expect(withoutSolves).toContain("Campaign budget: 12.50 dollars left; 3 reserved for a solve.");
    expect(
      formatCampaignStatus(
        turnWith(openNoSolves, { ...PLAN, left: { dollars: 12.5, reserve: 3 } }),
        undefined,
        undefined,
        true,
      ),
    ).not.toContain("Campaign budget:");
    expect(withoutSolves).toContain("Comparison g-1 has run 0 minutes and billed 0.00 dollars.");
    expect(withoutSolves).toContain("Examiner session x-1 stopped with the run of the campaign");

    const openWithSolve = [
      ...openNoSolves,
      ev("solve.started", { solve: "s-1", comparison: "g-1", condition: "c" }, AT),
      ev("solve.finished", { solve: "s-1", ending: { outcome: "pass" } }, AT_LATER),
    ];
    const withSolve = formatCampaignStatus(turnWith(openWithSolve), "x-1", AT_LATER);
    expect(withSolve).toContain("Comparison g-1 has run 7 minutes and billed 0.00 dollars.");
    expect(withSolve).toContain(
      "Examiner session x-1 is writing beside this conversation, 7 minutes, and has had 1 task admitted so far.",
    );

    const oneMinute = formatCampaignStatus(turnWith(openWithSolve), "x-1", AT_ONE);
    expect(oneMinute).toContain(
      "Examiner session x-1 is writing beside this conversation, 1 minute, and has had 1 task admitted so far.",
    );

    const noStart = [...manyHeld("t", 4), ev(MOVED, { move: "examine", session: "x-9" })];
    expect(formatCampaignStatus(turnWith(noStart), "x-9", AT_LATER)).toContain(
      "Examiner session x-9 is writing beside this conversation, 0 minutes, and has had 0 tasks admitted so far.",
    );
    expect(formatCampaignStatus(turnWith(noStart), undefined, AT_LATER)).toContain(
      "Examiner session x-9 stopped with the run of the campaign that began it, and had 0 tasks admitted.",
    );
  });

  it("formats finished Examiner states, reported comparisons, crash runs, practice facts, and tallied history", () => {
    const turnWith = (events: readonly LogEvent[], plan: Plan = PLAN) => ({ events, plan });
    const examCases: readonly (readonly [string | undefined, JsonValue, string, string])[] = [
      ["stands", ["v1", "v2"], "ended whole", "2 tasks"],
      ["finished", ["v1"], "ended whole", "1 task"],
      ["supplied", [], "ended whole", "0 tasks"],
      ["crashed", [], "crashed", "0 tasks"],
      ["killed", ["v1"], "was stopped", "1 task"],
      ["stopped", [], "was stopped", "0 tasks"],
      ["wall", ["v1"], "ended at its limits", "1 task"],
      ["turns", [], "ended at its limits", "0 tasks"],
      ["unexpected", "not-an-array", "ended at its limits", "0 tasks"],
      [undefined, null, "ended at its limits", "0 tasks"],
    ];
    for (const [ended, heldList, expectedPhrase, expectedCount] of examCases) {
      const events = [
        ev(MOVED, { move: "examine", session: "x-2" }),
        ev("exam.finished", {
          session: "x-2",
          ...keyIfDefined("ended", ended),
          held: heldList,
        }),
      ];
      expect(formatCampaignStatus(turnWith(events), undefined, AT_LATER)).toContain(
        `Examiner session x-2 ${expectedPhrase}, and had ${expectedCount} admitted.`,
      );
    }

    const noPractice = formatCampaignStatus(
      turnWith(manyHeld("t", 6), { ...PLAN, practice: null }),
      undefined,
    );
    expect(noPractice).toContain("No comparison has a tally yet.");
    expect(noPractice).not.toMatch(/Released for practice:|Examiner session/u);
    const zeroReleased = formatCampaignStatus(
      turnWith(manyHeld("t", 6), { ...PLAN, practice: 3 }),
      undefined,
    );
    expect(zeroReleased).toContain("Released for practice: 0 of the 3 tasks");
    expect(zeroReleased).not.toContain("and another only while");
    expect(
      formatCampaignStatus(
        turnWith([
          ...manyHeld("t", 5),
          ev("build.finished", { session: "b-1", ended: "crashed", changed: false, crash: "rate limit" }),
        ]),
        undefined,
      ),
    ).toContain("Sessions the provider failed in a row: 1 of the 3");

    const partialPractice = [...manyHeld("t", 6), ev("task.state", { version: "t-0", state: "released" })];
    const partialStatus = formatCampaignStatus(
      turnWith(partialPractice, { ...PLAN, practice: 3 }),
      undefined,
    );
    expect(partialStatus).toContain(
      "Released for practice: 1 of the 3 tasks the campaign names, and another only while more than",
    );

    const fullPractice = [...partialPractice, ev("task.state", { version: "t-1", state: "released" })];
    const fullStatus = formatCampaignStatus(turnWith(fullPractice, { ...PLAN, practice: 2 }), undefined);
    expect(fullStatus).toContain("Released for practice: 2 of the 2 tasks the campaign names.");
    expect(fullStatus).not.toContain("and another only while");

    const reportedAndCrashed = [
      ...manyHeld("t", 5),
      ev("comparison.started", { session: "g-1", old: STARTER, fresh: H1, starter: STARTER }, AT),
      ev("solve.started", { solve: "s-1", comparison: "g-1", condition: "c" }, AT),
      ev("solve.finished", { solve: "s-1", ending: { outcome: "pass" }, billed: 1.25 }, AT_ONE),
      ev(
        "comparison.reported",
        {
          session: "g-1",
          old: STARTER,
          fresh: H1,
          starter: STARTER,
          reading: "no-step",
          versions: ["t-0", "t-1"],
          scored: { wins: 1, losses: 1, ties: 0 },
        },
        AT_LATER,
      ),
      ev("build.finished", { session: "b-1", ended: "crashed", changed: false, crash: "rate limit" }),
      ev("build.finished", { session: "b-2", ended: "crashed", changed: false, crash: "rate limit" }),
    ];
    const reportedStatus = formatCampaignStatus(turnWith(reportedAndCrashed), undefined, AT_LATER);
    expect(reportedStatus).toContain(
      "1 comparison with a tally; the last:\n- Candidate 11111111 against reference 00000000",
    );
    expect(reportedStatus).toContain("Comparison g-1 took 7 minutes and billed 1.25 dollars.");
    expect(reportedStatus).toContain(
      "Sessions the provider failed in a row: 2 of the 3 that end the campaign.",
    );

    const twoReported = [
      ...reportedAndCrashed,
      ev("comparison.started", { session: "g-2", old: STARTER, fresh: H2, starter: STARTER }, AT),
      ev(
        "comparison.reported",
        {
          session: "g-2",
          old: STARTER,
          fresh: H2,
          starter: STARTER,
          reading: "step",
          versions: ["t-0", "t-1"],
          scored: { wins: 2, losses: 0, ties: 0 },
        },
        AT_LATER,
      ),
    ];
    const twoStatus = formatCampaignStatus(turnWith(twoReported), undefined, AT_LATER);
    expect(twoStatus).toContain(
      "2 comparisons with a tally; the last:\n- Candidate 22222222 against reference 00000000",
    );
  });

  it("warns in campaign_status on thin frontier pools and zero-deliverable practice verdicts", () => {
    const cond = condition("t-1", STARTER);
    const cid = conditionId(cond);
    const events: LogEvent[] = [
      ev("exam.drafted", { session: "d-1", draft: { domain: "fixture" } }),
      ...manyHeld("t", 2),
      ev("task.state", { version: "t-1", state: "released" }),
      ev("condition.recorded", { id: cid, condition: requireJsonValue(cond) }),
      ev("solve.started", { solve: "s-prac", condition: cid }),
      ev("verdict", { solve: "s-prac", task: "t-1", kind: "fail" }),
      ev("solve.finished", { solve: "s-prac", ending: { outcome: "fail", kind: "rejected" } }),
    ];
    const status = formatCampaignStatus({ events, plan: PLAN }, undefined, AT);
    expect(status).toContain("Scorable frontier pool is thin (1 task)");
    expect(status).toContain("Deliverables: drafted exam expects files, but 0 of 1 practice verdict");
    const jsonSchemaBase = events.map((entry) =>
      entry.kind === "exam.drafted"
        ? ev("exam.drafted", {
            session: "d-1",
            draft: {
              domain: "fixture",
              answerFormat: { type: "object" },
              evaluator: "return true;",
              accept: [{ task: 0, answer: {} }],
              reject: [{ task: 0, answer: {}, check: "c1" }],
            },
          })
        : entry,
    );
    const jsonSchemaPerturbed = events.map((entry) =>
      entry.kind === "exam.drafted"
        ? ev("exam.drafted", {
            session: "d-1",
            draft: {
              domain: "fixture",
              answerFormat: { type: "object" },
              evaluator: "// workspace\nreturn req.files.length > 0;",
              accept: [{ task: 0, answer: {}, files: [{ path: "out.csv", text: "a\n" }] }],
              reject: [{ task: 0, answer: {}, files: [{ path: "bad.csv", text: "b\n" }], check: "c1" }],
            },
          })
        : entry,
    );
    expect(formatCampaignStatus({ events: jsonSchemaPerturbed, plan: PLAN }, undefined, AT)).toBe(
      formatCampaignStatus({ events: jsonSchemaBase, plan: PLAN }, undefined, AT),
    );
    expect(formatCampaignStatus({ events: jsonSchemaPerturbed, plan: PLAN }, undefined, AT)).not.toContain(
      "Deliverables:",
    );
    expect(formatCampaignStatus({ events: events.slice(0, 5), plan: PLAN }, undefined, AT)).not.toContain(
      "Deliverables:",
    );
    const withFiles = events.map((entry) =>
      entry.kind === "verdict"
        ? ev("verdict", {
            ...entry.data,
            files: [{ path: "out.txt", bytes: 4, sha256: "a".repeat(64) }],
          })
        : entry,
    );
    expect(formatCampaignStatus({ events: withFiles, plan: PLAN }, undefined, AT)).not.toContain(
      "Deliverables:",
    );
    const target20 = { ...PLAN, wanted: { ...PLAN.wanted, target: 20 } };
    expect(formatCampaignStatus({ events: manyHeld("t", 14), plan: target20 }, undefined, AT)).toContain(
      "Scorable frontier pool is thin (14 tasks)",
    );
    expect(formatCampaignStatus({ events: manyHeld("t", 14), plan: target20 }, "x-2", AT)).not.toContain(
      "Scorable frontier pool is thin",
    );
    expect(formatCampaignStatus({ events: manyHeld("t", 5), plan: PLAN }, undefined, AT)).not.toContain(
      "Scorable frontier pool is thin",
    );
    expect(formatCampaignStatus({ events: manyHeld("t", 15), plan: target20 }, undefined, AT)).not.toContain(
      "Scorable frontier pool is thin",
    );
    const promotedBase = [
      ev("checker.read", { contract: "c", checks: "k", faults: [] }),
      ...manyHeld("t", 10),
      ev("task.state", { version: "t-0", state: "released" }),
      ...priorComp(
        Array.from({ length: 10 }, (_, i) => `t-${String(i)}`),
        H1,
      ).map((entry) =>
        entry.kind === "comparison.reported" ? ev(entry.kind, { ...entry.data, reading: "step" }) : entry,
      ),
      ev("harness.promoted", { harness: H1, from: STARTER }),
    ];
    const starterShort = formatCampaignStatus(
      { events: [...promotedBase, ...manyHeld("p", 3)], plan: target20 },
      undefined,
      AT,
    );
    expect(starterShort).toContain("Promoted reference awaits its starter comparison");
    expect(starterShort).not.toContain("Scorable frontier pool is thin");
    expect(
      formatCampaignStatus({ events: [...promotedBase, ...manyHeld("p", 3)], plan: target20 }, "x-4", AT),
    ).toContain("New practice releases wait for this check.");
    const starterReady = formatCampaignStatus(
      { events: [...promotedBase, ...manyHeld("p", 15)], plan: target20 },
      undefined,
      AT,
    );
    expect(starterReady).toContain(
      "Promoted reference awaits its starter comparison on post-promotion tasks (run first by the next compare).",
    );
    expect(starterReady).not.toContain("Scorable frontier pool is thin");

    const noRoomPlan = { ...PLAN, wanted: { target: 20, level: 0.02, solves: 2 } };
    const lowRoomReport = (valid: JsonObject): LogEvent[] => [
      ev("checker.read", { contract: "c", checks: "k", faults: [] }),
      ...manyHeld("r", 16),
      ev("task.state", { version: "r-0", state: "released" }),
      ev("comparison.started", { session: "g-1", old: STARTER, fresh: H1, starter: STARTER }),
      ev("comparison.reported", {
        session: "g-1",
        old: STARTER,
        fresh: H1,
        starter: STARTER,
        level: 0.02,
        reading: "no-step",
        versions: Array.from({ length: 15 }, (_, i) => `r-${String(i + 1)}`),
        scored: { wins: 0, losses: 0, ties: 15 },
        valid,
      }),
    ];
    const lowHeadroomEvents = lowRoomReport({
      old: [0, 2, 13],
      fresh: [0, 2, 13],
      informative: { old: 2, fresh: 13 },
    });
    const noRoomMove: ScheduledAction = { move: "examine", code: "no-room", why: "low headroom" };
    const lowRefusal = pick(lowHeadroomEvents, { plan: noRoomPlan, decided: noRoomMove, working: H2 });
    expect(lowRefusal).toMatchObject({ needsTasks: true });
    expect(refusedOf(lowRefusal)).toContain("left too little scoring headroom for the reference harness");
    expect(formatCampaignStatus({ events: lowHeadroomEvents, plan: noRoomPlan }, undefined, AT)).toContain(
      "Last comparison left too little scoring headroom for the reference; Examiner writes fresh tasks automatically.",
    );
    expect(formatCampaignStatus({ events: lowHeadroomEvents, plan: noRoomPlan }, "x-2", AT)).not.toContain(
      "too little scoring headroom",
    );

    const tooHardEvents = lowRoomReport({
      old: [15, 0, 0],
      fresh: [15, 0, 0],
      informative: { old: 0, fresh: 0 },
    });
    const tooHardRefusal = pick(tooHardEvents, { plan: noRoomPlan, decided: noRoomMove, working: H2 });
    expect(tooHardRefusal).toMatchObject({ needsTasks: true });
    expect(refusedOf(tooHardRefusal)).toContain("produced no valid answer on either harness");
    expect(formatCampaignStatus({ events: tooHardEvents, plan: noRoomPlan }, undefined, AT)).toContain(
      "Last comparison produced no valid answer on either harness; Examiner writes replacement tasks automatically.",
    );

    const ampleRoomEvents = lowRoomReport({
      old: [0, 8, 7],
      fresh: [0, 8, 7],
      informative: { old: 8, fresh: 8 },
    });
    expect(pick(ampleRoomEvents, { plan: noRoomPlan, decided: noRoomMove, working: H2 })).toMatchObject({
      move: { move: "compare", fresh: H2 },
    });
    expect(formatCampaignStatus({ events: ampleRoomEvents, plan: noRoomPlan }, undefined, AT)).not.toContain(
      "too little scoring headroom",
    );
  });

  it("summarises aggregate starter origin splits and per-arm comparison tool-error rates", () => {
    const zero = { wins: 0, losses: 0, ties: 0 };
    const split = (wins: number, losses: number, ties: number) => ({
      whole: { wins, losses, ties },
      validity: zero,
      rest: zero,
    });
    expect(
      cohortSplitSummary({
        cohorts: {
          selection: split(6, 1, 0),
          "prior-unseen": split(0, 0, 0),
          "post-promotion": split(1, 5, 2),
        },
      }),
    ).toBe("selection 6-1-0, post-promotion 1-5-2");

    const oldCond = condition("t-0", STARTER);
    const freshCond = condition("t-0", H1);
    const oldId = conditionId(oldCond);
    const freshId = conditionId(freshCond);
    const events: LogEvent[] = [
      ev("condition.recorded", { id: oldId, condition: requireJsonValue(oldCond) }),
      ev("condition.recorded", { id: freshId, condition: requireJsonValue(freshCond) }),
      ev("comparison.started", { session: "g-1", old: STARTER, fresh: H1, starter: STARTER }),
      ev("solve.started", { solve: "s-old", comparison: "g-1", condition: oldId }),
      ev("solve.started", { solve: "s-fresh", comparison: "g-1", condition: freshId }),
      ev("solve.call", { solve: "s-old", tool: "bash", isError: false }),
      ...Array.from({ length: 10 }, (_, i) =>
        ev("solve.call", { solve: "s-fresh", tool: "bash", isError: i < 3 }),
      ),
    ];
    const rates = comparisonToolErrors(events, "g-1");
    expect(rates.reference).toEqual({ calls: 1, errors: 0 });
    expect(rates.candidate).toEqual({ calls: 10, errors: 3 });
  });

  it("pins campaign-terms opened, sharedOf, examinerRun, comparisonOf, and turnOf boundaries", () => {
    const dir = mkdtempSync(join(tmpdir(), "ana-terms-test-"));
    const vals = (extra: Record<string, string | boolean>) => ({
      loaded: false,
      ablation: false,
      "dry-run": false,
      ...extra,
    });
    try {
      const log = join(dir, "log.jsonl");
      expect(() =>
        opened(log, vals({ prompt: "p", solver: "claude-opus-4-6", reviewer: "claude-opus-4-6" }), "paid"),
      ).toThrow("name --budget");
      expect(() => opened(log, vals({ prompt: "p" }), "scripted")).toThrow("name --solver");
      const first = opened(
        log,
        vals({ project: "proj", prompt: "p1", solver: "claude-opus-4-6", "solver-effort": "low" }),
        "scripted",
      );
      expect(first.budget).toBeNull();
      expect(first.externalWebSearch).toBeUndefined();
      expect(opened(log, vals({ "external-web-search": true }), "scripted").externalWebSearch).toBe(true);
      expect(opened(log, vals({}), "scripted").externalWebSearch).toBe(true);
      expect(opened(log, vals({ budget: "20" }), "scripted").budget).toEqual({ dollars: 20, reserve: 3 });
      expect(opened(log, vals({ "solver-effort": "high" }), "scripted").solver?.effort).toBe("low");
      append(log, "exam.drafted", { session: "d-1", draft: { scope: "s" } });
      expect(() => opened(log, vals({ prompt: "p2" }), "scripted")).toThrow("drafted from another prompt");
      append(log, "comparison.reported", { session: "g-0", level: 0.99 });
      expect(opened(log, vals({ level: "0.1" }), "scripted").terms.level).toBe("0.1");
      append(log, "comparison.started", {
        session: "g-1",
        old: STARTER,
        fresh: H1,
        starter: STARTER,
        level: 0.05,
      });
      expect(() => opened(log, vals({ level: "0.1" }), "scripted")).toThrow("began at level 0.05");
      expect(() => opened(log, vals({ "external-web-search": false }), "scripted")).toThrow(
        "changing it mid-campaign breaks comparability",
      );
      const turn: Parameters<typeof sharedOf>[0] = {
        events: [
          ...manyHeld("t", 12),
          ev("comparison.started", {
            session: "g-9",
            old: STARTER,
            fresh: H1,
            starter: STARTER,
            prediction: "wins",
          }),
        ],
        opening: {
          ...first,
          seats: { builder: null, examiner: null, reviewer: { model: "claude-opus-4-6", effort: "low" } },
        },
        values: vals({ name: "c", admit: "a, , b" }),
        seats: { seated: solved, unreviewed: true },
        held: solved,
        campaign: null,
        plan: { ...PLAN, left: { dollars: 12.504, reserve: 3 } },
      };
      expect(sharedOf(turn)).toMatchObject({ reviewer: null, cap: { dollars: 12.5, reserve: 3 } });
      expect(
        comparisonOf(
          { move: "compare", code: "open", id: "g-9", fresh: H1, reference: STARTER, why: "resume" },
          turn,
        ).predict,
      ).toBe("wins");
      expect(() => examinerRun(turn, "x-1", "write")).toThrow("name --examiner");
      expect(
        examinerRun(
          {
            ...turn,
            seats: {
              seated: () => {
                throw new Error("unused");
              },
            },
          },
          "x-1",
          "write",
        ).tasks,
      ).toBe(20);
      expect(
        turnOf({
          log,
          values: vals({ name: "c", admit: "a, , b" }),
          opening: first,
          seats: { seated: solved },
          held: solved,
          campaign: null,
        }).plan,
      ).toMatchObject({
        admits: ["a", "b"],
        unprepared: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
