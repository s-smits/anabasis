import { describe, expect, it } from "bun:test";
import type { Plan } from "../src/campaign/admission.ts";
import { append, type EventKind, type LogEvent } from "../src/kernel/log.ts";
import { comparisonToolErrors } from "../src/kernel/trace.ts";
import { mkdtempSync, rmSync } from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
import { solved } from "../tools/campaign/round.ts";
import { formatCampaignStatus } from "../tools/campaign/campaign-actions.ts";
import {
  comparisonOf,
  examinerRun,
  MOVED,
  notComparable,
  opened,
  readAgainst,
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
  wanted: { target: 5, level: 0.1, solves: 2, judged: false },
  prompted: false,
  admits: [],
  left: null,
  promotions: null,
};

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

describe("notComparable, readAgainst, and formatCampaignStatus", () => {
  it("refuses the reference, the starter and a harness already read, and lets a stopped comparison run again", () => {
    const base = manyHeld("t", 6);
    const read = [...base, ...priorComp(["t-0", "t-1", "t-2", "t-3", "t-4"], H1)];
    const stopped = read.map((event) =>
      event.kind === "comparison.reported"
        ? { ...event, data: { ...event.data, reading: "check-defects", scored: null } }
        : event,
    );
    expect(notComparable(base, STARTER, STARTER)).toContain("is the reference harness");
    expect(notComparable(read, STARTER, H1)).toContain("still the harness you started with");
    expect([H1, H2].map((harness) => readAgainst(read, harness, STARTER))).toEqual([true, false]);
    expect(notComparable(read, H1, STARTER)).toContain("read against the reference");
    const unfinished = read.filter(({ kind }) => kind !== "comparison.reported");
    expect(readAgainst(unfinished, H1, STARTER)).toBe(false);
    for (const [events, harness] of [
      [base, H1],
      [read, H2],
      [stopped, H1],
    ] as const)
      expect(notComparable(events, harness, STARTER)).toBeNull();
  });

  it("formats open comparison duration from start or latest solve, and budget", () => {
    const turnWith = (events: readonly LogEvent[], plan: Plan = PLAN) => ({ events, plan });
    const openNoSolves = [
      ...manyHeld("t", 6),
      ev(MOVED, { move: "examine", session: "x-1" }),
      ev("exam.started", { session: "x-1" }),
      ...held("x-t0"),
      ev("comparison.started", { session: "g-1", old: STARTER, fresh: H1, starter: STARTER }),
    ];
    const budgeted = turnWith(openNoSolves, { ...PLAN, left: { dollars: 12.5, reserve: 3 } });
    const withoutSolves = formatCampaignStatus(budgeted);
    expect(withoutSolves).toContain("Campaign budget: 12.50 dollars left; 3 reserved for a solve.");
    expect(formatCampaignStatus(budgeted, true)).not.toContain("Campaign budget:");
    expect(withoutSolves).toContain("Comparison g-1 has run 0 minutes and billed 0.00 dollars.");

    const openWithSolve = [
      ...openNoSolves,
      ev("solve.started", { solve: "s-1", comparison: "g-1", condition: "c" }, AT),
      ev("solve.finished", { solve: "s-1", ending: { outcome: "pass" } }, AT_LATER),
    ];
    const withSolve = formatCampaignStatus(turnWith(openWithSolve));
    expect(withSolve).toContain("Comparison g-1 has run 7 minutes and billed 0.00 dollars.");
  });

  it("tells the Builder nothing of the tasks written for a comparison", () => {
    const before = manyHeld("t", 6);
    const told = formatCampaignStatus({ events: before, plan: PLAN });
    const written = [
      ...before,
      ev(MOVED, { move: "examine", session: "x-1" }),
      ev("exam.started", { session: "x-1" }),
      ...held("x-t0"),
      ...held("x-t1"),
      ev("task.state", { version: "x-t1", state: "refused" }),
    ];
    const finished = [
      ...written,
      ev("exam.finished", { session: "x-1", ended: "finished", held: ["x-t0", "x-t1"] }),
      ev(MOVED, { move: "examine", session: "x-2" }),
    ];
    for (const events of [written, finished]) expect(formatCampaignStatus({ events, plan: PLAN })).toBe(told);
  });

  it("formats reported comparisons, crash runs, practice facts, and tallied history", () => {
    const turnWith = (events: readonly LogEvent[], plan: Plan = PLAN) => ({ events, plan });
    const noPractice = formatCampaignStatus(turnWith(manyHeld("t", 6), { ...PLAN, practice: null }));
    expect(noPractice).toContain("No comparison has a tally yet.");
    expect(noPractice).not.toContain("Released for practice:");
    expect(
      formatCampaignStatus(
        turnWith([
          ...manyHeld("t", 5),
          ev("build.finished", { session: "b-1", ended: "crashed", changed: false, crash: "rate limit" }),
        ]),
      ),
    ).toContain("Sessions the provider failed in a row: 1 of the 3");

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
    const reportedStatus = formatCampaignStatus(turnWith(reportedAndCrashed));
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
    const twoStatus = formatCampaignStatus(turnWith(twoReported));
    expect(twoStatus).toContain(
      "2 comparisons with a tally; the last:\n- Candidate 22222222 against reference 00000000",
    );
  });

  it("warns in campaign_status on practice verdicts without a deliverable", () => {
    const cond = condition("t-1", STARTER);
    const cid = hashJsonValue(cond);
    const events: LogEvent[] = [
      ev("exam.drafted", { session: "d-1", draft: { domain: "fixture" } }),
      ...manyHeld("t", 2),
      ev("task.state", { version: "t-1", state: "released" }),
      ev("condition.recorded", { id: cid, condition: requireJsonValue(cond) }),
      ev("solve.started", { solve: "s-prac", condition: cid }),
      ev("verdict", { solve: "s-prac", task: "t-1", kind: "fail" }),
      ev("solve.finished", { solve: "s-prac", ending: { outcome: "fail", kind: "rejected" } }),
    ];
    const status = formatCampaignStatus({ events, plan: PLAN });
    expect(status).toContain("Deliverables: drafted exam expects files, but 0 of 1 practice verdict");
    const drafts = [
      { evaluator: "CHECKS = {}", accept: [{ task: 0 }], reject: [{ task: 0, check: "c1" }] },
      {
        evaluator: "def check(check_id, request, runtime): return len(request['files']) > 0",
        accept: [{ task: 0, files: [{ path: "out.csv", text: "a\n" }] }],
        reject: [{ task: 0, files: [{ path: "bad.csv", text: "b\n" }], check: "c1" }],
      },
    ].map((hidden) => ev("exam.drafted", { session: "d-1", draft: { domain: "fixture", ...hidden } }));
    for (const drafted of drafts)
      expect(formatCampaignStatus({ events: [drafted, ...events.slice(1)], plan: PLAN })).toBe(status);
    expect(formatCampaignStatus({ events: events.slice(0, 5), plan: PLAN })).not.toContain("Deliverables:");
    const withFiles = events.map((entry) =>
      entry.kind === "verdict"
        ? ev("verdict", { ...entry.data, files: [{ path: "out.txt", bytes: 4, sha256: "a".repeat(64) }] })
        : entry,
    );
    expect(formatCampaignStatus({ events: withFiles, plan: PLAN })).not.toContain("Deliverables:");
  });

  it("reads per-arm comparison tool-error rates", () => {
    const oldCond = condition("t-0", STARTER);
    const freshCond = condition("t-0", H1);
    const oldId = hashJsonValue(oldCond);
    const freshId = hashJsonValue(freshCond);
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
      const reviewed = { project: "r", prompt: "p1", solver: "claude-opus-4-6", reviewer: "claude-opus-4-6" };
      const judged = (extra: Record<string, boolean>) =>
        opened(join(dir, "reviewed.jsonl"), vals({ ...reviewed, ...extra }), "scripted").judged;
      expect([first.judged, judged({}), judged({ hitl: true })]).toEqual([false, true, false]);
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
      ).toBe(0);
      expect(
        turnOf({
          log,
          values: vals({ name: "c", admit: "a, , b", solves: "3" }),
          opening: first,
          seats: { seated: solved },
          held: solved,
          campaign: null,
        }).plan,
      ).toMatchObject({ admits: ["a", "b"], unprepared: false, wanted: { solves: 3 } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
