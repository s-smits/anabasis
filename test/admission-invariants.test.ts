import { afterAll, describe, expect, it } from "bun:test";
import {
  admitComparison,
  admitSession,
  billedRate,
  comparisonsOf,
  JUDGING_PRIOR_DOLLARS,
  judgingCost,
  type Plan,
  refusals,
  Refused,
  stopRule,
  supplyOf,
  tasksAfforded,
} from "../src/campaign/admission.ts";
import { nextAction } from "../src/campaign/scheduler.ts";
import { append, type EventKind, type LogEvent, read } from "../src/kernel/log.ts";
import { type Condition, ended, recordCondition, settingId, solvesIn } from "../src/kernel/solves.ts";
import { mkdtempSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";

const AT = "2026-11-26T00:00:00.000Z";
const STARTER = "starter-h";
const COMP_STARTED = "comparison.started";
const COMP_REPORTED = "comparison.reported";
const SOLVE_STARTED = "solve.started";
const SOLVE_FINISHED = "solve.finished";
const CHECKER_READ = "checker.read";
const TASK_STATE = "task.state";
const root = mkdtempSync(join(tmpdir(), "ana-admit-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ev = (kind: EventKind, data: JsonObject): LogEvent => ({ at: AT, kind, data });
const writeLog = (name: string, events: readonly LogEvent[]): string => {
  const path = join(root, `${name}.jsonl`);
  writeFileSync(path, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  return path;
};
const heldTasks = (count: number): LogEvent[] =>
  Array.from({ length: count }, (_, i) => [
    ev("task.proposed", { version: `t-${String(i)}`, session: "x-w" }),
    ev("task.gate", { version: `t-${String(i)}`, gate: 1, outcome: "passed" }),
  ]).flat();

const checked = (faults: readonly string[] = []) =>
  ev(CHECKER_READ, { contract: "c", checks: "k", faults: [...faults] });
const frozen = () => ev("contract.frozen", { contract: "c", checks: "k" });

const stoppedLog = (extra: readonly LogEvent[] = []): LogEvent[] => [
  checked(),
  frozen(),
  ...heldTasks(6),
  ev("build.checkpoint", { session: "b-1", harness: "h-1" }),
  ev("campaign.opened", { patience: 1 }),
  ev(COMP_STARTED, { session: "g-0", old: STARTER, fresh: "h-1", starter: STARTER }),
  ev(COMP_REPORTED, {
    session: "g-0",
    old: STARTER,
    fresh: "h-1",
    starter: STARTER,
    reading: "no-step",
    versions: ["t-0"],
    scored: { wins: 0, losses: 0, ties: 1 },
    valid: { old: [1, 1, 0], fresh: [1, 1, 0], informative: { old: 1, fresh: 1 } },
  }),
  ...extra,
];

const WANTED = { target: 6, solves: 1, level: 0.1, judged: false, cap: { dollars: 20, reserve: 1 } } as const;

it("prices a marked answer or an older vote with its failed attempts, in either order", () => {
  for (const [kind, result] of [
    ["referee.marks", "share"],
    ["referee.pair", "judge"],
  ] as const) {
    const bill = (billed: number, given: number | null) => ev(kind, { billed, [result]: given });
    expect(judgingCost([bill(3, null)])).toBe(JUDGING_PRIOR_DOLLARS);
    for (const [done, missed] of [
      [1, 3],
      [3, 1],
    ] as const) {
      const events = [bill(done, 0), bill(missed, null), bill(2, 1), bill(0, 1)];
      expect(judgingCost(events)).toBe(3);
      expect(judgingCost(events.toReversed())).toBe(3);
    }
  }
});

it("lists each comparison that names both harnesses, and no ladder", () => {
  const started = (session: string, more: JsonObject) => ev(COMP_STARTED, { session, ...more });
  const sides = { old: STARTER, fresh: "h-1" };
  const events = [
    started("no-old", { fresh: "h-1" }),
    started("no-fresh", { old: STARTER }),
    started("ladder", { ...sides, ladder: true }),
    started("g-1", sides),
  ];
  expect(comparisonsOf(events)).toEqual([{ id: "g-1", at: 3, ...sides, report: null, reported: null }]);
});

describe("admission invariants", () => {
  it("pins billedRate, frozen supply, and held vs held-short refusals", () => {
    expect(billedRate([])).toBeNull();
    const billed = (solve: string, dollars: number): LogEvent[] => [
      ev(SOLVE_STARTED, { solve, condition: "c" }),
      ev(SOLVE_FINISHED, { solve, billed: dollars, ending: { outcome: "pass" } }),
    ];
    expect(billedRate(ended(solvesIn(billed("s1", 2))))).toBe(2);
    expect(billedRate(ended(solvesIn([...billed("s1", 2), ...billed("s2", 4)])))).toBe(3);

    expect(supplyOf([checked()]).frozen).toBe(false);
    expect(supplyOf([checked(), ev("contract.frozen", { contract: "c", checks: "k" })]).frozen).toBe(true);

    const zeroSupply = supplyOf([checked(), frozen()]);
    expect(refusals(zeroSupply, WANTED).map(({ code }) => code)).toEqual(["no-held"]);
    const unfrozenSupply = supplyOf([checked(), ...heldTasks(6)]);
    expect(refusals(unfrozenSupply, WANTED).map(({ code }) => code)).toEqual(["unfrozen"]);
    const oneSupply = supplyOf([checked(), frozen(), ...heldTasks(1)]);
    expect(refusals(oneSupply, WANTED).map(({ code }) => code)).toEqual(["held-short"]);
    const fullSupply = supplyOf([checked(), frozen(), ...heldTasks(6)]);
    expect(refusals(fullSupply, WANTED)).toEqual([]);
  });

  it("enforces admitComparison refusals, alreadyStarted idempotence, the stop rule, and advisory notes", () => {
    const baseEvents = [checked(), frozen(), ...heldTasks(6)];
    const baseLog = writeLog("comp-base", baseEvents);
    expect(() =>
      admitComparison(writeLog("comp-unfrozen", [checked(), ...heldTasks(6)]), {
        id: "g-unfrozen",
        wanted: WANTED,
        seats: "paid",
        own: () => {},
      }),
    ).toThrow("exam checker is not frozen");
    let owned = 0;
    expect(() =>
      admitComparison(baseLog, {
        id: "g-1",
        wanted: { ...WANTED, cap: null },
        seats: "paid",
        own: () => {
          owned += 1;
        },
      }),
    ).toThrow(Refused);
    expect(owned).toBe(0);

    const startedLog = writeLog("comp-started", [
      ...baseEvents,
      ev(COMP_STARTED, { session: "g-other", old: STARTER, fresh: "h-1", starter: STARTER }),
      ev(COMP_STARTED, { session: "g-1", old: STARTER, fresh: "h-1", starter: STARTER }),
    ]);
    expect(
      admitComparison(startedLog, {
        id: "g-1",
        wanted: { ...WANTED, cap: null },
        seats: "paid",
        own: () => {
          owned += 1;
        },
      }),
    ).toEqual([]);
    expect(owned).toBe(0);

    const exactNotes = admitComparison(baseLog, {
      id: "g-exact",
      wanted: { ...WANTED, cap: { dollars: 12, reserve: 1 } },
      seats: "paid",
      own: () => {
        owned += 1;
      },
    });
    expect(owned).toBe(1);
    expect(exactNotes.some((n) => n.includes("reserves $"))).toBe(false);
    expect(exactNotes.some((n) => n.includes("no task is released"))).toBe(false);
    expect(exactNotes.some((n) => n.includes("wait for a person's label"))).toBe(false);
    expect(exactNotes.some((n) => n.includes("only as retained tasks"))).toBe(false);

    const observedLog = writeLog("comp-observed", [
      ...baseEvents,
      ev("referee.marks", { comparison: "g-0", solve: "s-1", share: 1, billed: 1.2 }),
      ev("referee.marks", { comparison: "g-0", solve: "s-3", share: null, billed: 0 }),
    ]);
    for (const [logPath, id, judged, needle] of [
      [baseLog, "g-short", true, "0 solves guaranteed beside ~$2.40 for judging"],
      [observedLog, "g-short-obs", true, "0 solves guaranteed beside ~$14.40 for judging"],
    ] as const) {
      const notes = admitComparison(logPath, {
        id,
        wanted: { ...WANTED, judged, cap: { dollars: 1, reserve: 1 } },
        seats: "paid",
        own: () => {},
      });
      expect(notes.some((n) => n.includes(needle))).toBe(true);
    }

    const oneShortNotes = admitComparison(baseLog, {
      id: "g-11",
      wanted: { ...WANTED, cap: { dollars: 11, reserve: 1 } },
      seats: "paid",
      own: () => {},
    });
    expect(oneShortNotes.some((n) => n.includes("11 solves guaranteed"))).toBe(true);

    expect(() =>
      admitComparison(writeLog("comp-fault", [checked(["f1"]), ...heldTasks(6)]), {
        id: "g-f",
        wanted: WANTED,
        seats: "paid",
        own: () => {},
      }),
    ).toThrow("exam checker is not frozen");
    const faultFrozen = admitComparison(
      writeLog("comp-frozen", [
        checked(["f1"]),
        ev("contract.frozen", { contract: "c", checks: "k" }),
        ...heldTasks(6),
      ]),
      { id: "g-fz", wanted: WANTED, seats: "paid", own: () => {} },
    );
    expect(faultFrozen[0]).toContain("6 held-out");

    expect(() =>
      admitComparison(writeLog("comp-stop", stoppedLog([])), {
        id: "g-stopped",
        wanted: WANTED,
        seats: "paid",
        own: () => {},
      }),
    ).toThrow("Relaunch with a higher --patience");
    let raised = 0;
    admitComparison(writeLog("comp-raised", stoppedLog([ev("campaign.opened", { patience: 2 })])), {
      id: "g-raised",
      wanted: WANTED,
      seats: "paid",
      own: () => {
        raised += 1;
      },
    });
    expect(raised).toBe(1);
  });

  it("enforces admitSession refusals and practice bounds", () => {
    const unfrozenSess = writeLog("sess-unfrozen", [checked(), ...heldTasks(2)]);
    expect(() =>
      admitSession(unfrozenSess, {
        id: "s-unfrozen",
        wanted: { cap: { dollars: 10, reserve: 2 } },
        seats: "paid",
      }),
    ).toThrow("exam checker is not frozen");

    const unreadNoRel = writeLog("sess-unread-0", [frozen(), ...heldTasks(2)]);
    expect(() => admitSession(unreadNoRel, { id: "s-0", wanted: { cap: null }, seats: "paid" })).toThrow(
      Refused,
    );
    const noRelNotes = admitSession(unreadNoRel, {
      id: "s-1",
      wanted: { cap: { dollars: 5, reserve: 2 }, practiceSolves: 3 },
      seats: "paid",
    });
    expect(noRelNotes.some((n) => n.includes("no task is released"))).toBe(true);
    expect(noRelNotes.some((n) => n.includes("for 2 practice solves"))).toBe(true);
    const exactPractice = admitSession(unreadNoRel, {
      id: "s-2",
      wanted: { cap: { dollars: 5, reserve: 2 }, practiceSolves: 2 },
      seats: "paid",
    });
    expect(exactPractice.some((n) => n.includes("practice solves"))).toBe(false);

    const unreadWithRel = writeLog("sess-unread-1", [
      frozen(),
      ...heldTasks(2),
      ev(TASK_STATE, { version: "t-0", state: "released" }),
    ]);
    expect(() =>
      admitSession(unreadWithRel, { id: "s-3", wanted: { cap: { dollars: 10, reserve: 2 } }, seats: "paid" }),
    ).toThrow(Refused);

    const readWithRel = writeLog("sess-read-1", [
      checked(),
      frozen(),
      ...heldTasks(2),
      ev(TASK_STATE, { version: "t-0", state: "released" }),
    ]);
    const cleanNotes = admitSession(readWithRel, {
      id: "s-4",
      wanted: { cap: { dollars: 10, reserve: 2 } },
      seats: "paid",
    });
    expect(cleanNotes.some((n) => n.includes("no task is released"))).toBe(false);
    const faulty = writeLog("sess-faulty", [checked(["one"]), ...heldTasks(2)]);
    const wanted = { cap: { dollars: 10, reserve: 2 } };
    expect(() => admitSession(faulty, { id: "s-5", wanted, seats: "paid" })).toThrow("not frozen");
    expect(admitSession(faulty, { id: "s-5", wanted, seats: "scripted" })).toEqual([]);
  });

  it("counts every comparison since the epoch's last step, a repeated harness too, over every log of up to four moves", () => {
    const moves = ["step", "flat", "again", "promote"] as const;
    const logsOf = (length: number): (typeof moves)[number][][] =>
      length === 0 ? [[]] : logsOf(length - 1).flatMap((head) => moves.map((one) => [...head, one]));
    const room = { old: [1, 1, 0], fresh: [1, 1, 0], informative: { old: 1, fresh: 1 } };
    let logs = 0;
    for (const order of [0, 1, 2, 3, 4].flatMap(logsOf)) {
      let previous = "h-none";
      const names = order.map((move, at) =>
        move === "again" || move === "promote" ? previous : (previous = `h-${String(at)}`),
      );
      const log = order.flatMap((move, at) => {
        const harness = names[at] ?? "";
        return move === "promote"
          ? [ev("harness.promoted", { harness: `p-${String(at)}`, from: STARTER })]
          : [
              ev("build.checkpoint", { session: `b-${String(at)}`, harness }),
              ev(COMP_REPORTED, {
                session: `g-${String(at)}`,
                old: STARTER,
                fresh: harness,
                reading: move === "step" ? "step" : "no-step",
                versions: ["t-0"],
                scored: { wins: 0, losses: 0, ties: 1 },
                valid: room,
              }),
            ];
      });
      const promotedAt = order.lastIndexOf("promote");
      const lastStep = order.slice(promotedAt + 1).lastIndexOf("step");
      expect(stopRule(log).sinceStep).toBe(order.length - promotedAt - 2 - lastStep);
      logs += 1;
    }
    expect(logs).toBe(1 + 4 + 16 + 64 + 256);
  });

  it("prices a fresh round from prior pre-comparison spend and poweredFloor, pads code-only reserves, and resumes marks-only comparisons under reserve", () => {
    const plan: Plan = {
      patience: 6,
      unprepared: false,
      practice: null,
      wanted: { target: 20, level: 0.15, solves: 2, judged: true },
      prompted: false,
      admits: [],
      left: { dollars: 46, reserve: 3 },
      promotions: null,
    };
    const round1: LogEvent[] = [
      ev("campaign.opened", { starter: STARTER, freshIncumbent: true }),
      checked(),
      frozen(),
      ...heldTasks(16),
      ev("build.finished", { session: "b-1", ended: "finished", billed: 20, changed: true, harness: "h-1" }),
      ev("exam.finished", { session: "x-1", ended: "finished", billed: 20, held: ["t-0"] }),
      ev(COMP_STARTED, {
        session: "g-1",
        old: STARTER,
        fresh: "h-1",
        starter: STARTER,
        solves: 2,
        level: 0.15,
      }),
      ev(SOLVE_STARTED, { solve: "s-1", condition: "c" }),
      ev(SOLVE_FINISHED, { solve: "s-1", billed: 0.5, ending: { outcome: "pass" } }),
      ev(COMP_REPORTED, {
        session: "g-1",
        old: STARTER,
        fresh: "h-1",
        reading: "no-step",
        versions: Array.from({ length: 16 }, (_, i) => `t-${String(i)}`),
        scored: { wins: 6, losses: 5, ties: 5 },
        valid: { old: [0, 0, 16], fresh: [0, 0, 16], informative: { old: 1, fresh: 1 } },
      }),
    ];
    expect(supplyOf(round1).roundSetup).toBe(40);
    expect(
      refusals(supplyOf(round1), { ...plan.wanted, cap: { dollars: 83, reserve: 3 }, freshRound: true }),
    ).toEqual([]);
    expect(nextAction(round1, plan)).toMatchObject({ move: "end", ending: "budget" });
    expect(nextAction(round1, { ...plan, left: { dollars: 83, reserve: 3 } })).toMatchObject({
      move: "build",
    });
    const midRound: LogEvent[] = [
      ...round1,
      ev("build.started", { session: "b-2", durable: true }),
      ev("build.turn", { session: "b-2", turn: 1, usage: { cost: { total: 2 } } }),
    ];
    expect(supplyOf(midRound).roundSetup).toBe(38);
    expect(nextAction(midRound, { ...plan, left: { dollars: 81, reserve: 3 } })).toMatchObject({
      move: "build",
    });
    const codeSupply = { ...supplyOf([checked(), frozen(), ...heldTasks(6)]), billed: 1 };
    const codeWanted = {
      target: 6,
      level: 0.125,
      solves: 2,
      judged: false,
      cap: { dollars: 24, reserve: 3 },
    };
    expect(refusals(codeSupply, codeWanted).map(({ code }) => code)).toEqual(["cap-short"]);
    expect(refusals(codeSupply, { ...codeWanted, cap: { dollars: 26, reserve: 3 } })).toEqual([]);

    for (const [held, billed, judged] of [
      [20, 1, false],
      [20, 1, true],
      [17, 0.5, true],
      [30, 2, false],
    ] as const) {
      const supply = { ...supplyOf([checked(), frozen(), ...heldTasks(held)]), billed, markCost: 0.25 };
      const each = 4 * (billed + (judged ? 0.25 : 0));
      const wanted = { target: 20, level: 0.15, solves: 2, judged };
      for (let dollars = 10 * each; dollars <= 21 * each; dollars += each / 2) {
        const cap = { dollars, reserve: billed };
        const paid = Math.floor(dollars / each);
        expect(tasksAfforded(supply, { ...wanted, cap })).toBe(Math.min(held, 20, Math.max(15, paid)));
        expect(refusals(supply, { ...wanted, cap }).map(({ code }) => code)).toEqual(
          paid < 15 ? ["cap-short"] : [],
        );
      }
      expect(tasksAfforded(supply, { ...wanted, cap: null })).toBe(Math.min(held, 20));
      expect(tasksAfforded({ ...supply, billed: null }, { ...wanted, cap: { dollars: 1, reserve: 1 } })).toBe(
        Math.min(held, 20),
      );
    }

    const baseCondition: Omit<Condition, "harness"> = {
      contract: "c",
      task: "t-0",
      model: "m",
      effort: "medium",
      prices: { m: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1.25 } },
      runtime: { bun: "1" },
      compaction: "c",
      solverTools: "s",
      verifierTools: "v",
      sandbox: "none",
      limits: { wallSeconds: 60, turns: 10, shellDefaultSeconds: 10, shellMaxSeconds: 30, concurrency: 1 },
      host: "h",
      side: "test",
    };
    const marksLog = writeLog("marks-only", [
      ev("campaign.opened", { starter: STARTER, freshIncumbent: true }),
      checked(),
      frozen(),
      ...heldTasks(1),
    ]);
    const condOld = recordCondition(marksLog, { ...baseCondition, harness: STARTER });
    const condFresh = recordCondition(marksLog, { ...baseCondition, harness: "h-1" });
    const setting = settingId(baseCondition);
    append(marksLog, COMP_STARTED, {
      session: "g-open",
      old: STARTER,
      fresh: "h-1",
      starter: STARTER,
      setting,
      solves: 1,
      level: 0.15,
      tasks: ["t-0"],
      judge: { weights: { code: 0, judge: 1, marks: true } },
    });
    append(marksLog, SOLVE_STARTED, { solve: "so-1", comparison: "g-open", task: "t-0", condition: condOld });
    append(marksLog, SOLVE_FINISHED, { solve: "so-1", billed: 0.5, ending: { outcome: "pass" } });
    append(marksLog, "verdict", {
      solve: "so-1",
      task: "t-0",
      kind: "pass",
      answer: { ok: true },
      files: [],
    });
    append(marksLog, SOLVE_STARTED, {
      solve: "sf-1",
      comparison: "g-open",
      task: "t-0",
      condition: condFresh,
    });
    append(marksLog, SOLVE_FINISHED, { solve: "sf-1", billed: 0.5, ending: { outcome: "pass" } });
    append(marksLog, "verdict", {
      solve: "sf-1",
      task: "t-0",
      kind: "pass",
      answer: { ok: true },
      files: [],
    });
    const marksOnly = read(marksLog);
    expect(nextAction(marksOnly, { ...plan, left: { dollars: 0.5, reserve: 3 } })).toMatchObject({
      move: "compare",
      id: "g-open",
      code: "unfinished",
    });
    expect(nextAction(marksOnly, { ...plan, left: { dollars: 0.3, reserve: 3 } })).toMatchObject({
      move: "end",
      ending: "budget",
    });
    const unruledEvents = [
      ...marksOnly,
      ev(SOLVE_STARTED, { solve: "sr-1", comparison: "g-open", task: "t-0", condition: condOld }),
      ev(SOLVE_FINISHED, {
        solve: "sr-1",
        billed: 0.5,
        ending: { outcome: "fail", kind: "rejected", reason: "bad" },
      }),
    ];
    expect(nextAction(unruledEvents, { ...plan, left: { dollars: 1.5, reserve: 3 } })).toMatchObject({
      move: "end",
      ending: "budget",
    });
    const zeroCostFinalize = [
      ...marksOnly,
      ev("referee.marks", { comparison: "g-open", solve: "so-1", share: 1, billed: 0.2 }),
      ev("referee.marks", { comparison: "g-open", solve: "sf-1", share: 1, billed: 0.2 }),
    ];
    expect(nextAction(zeroCostFinalize, { ...plan, left: { dollars: 0, reserve: 3 } })).toMatchObject({
      move: "compare",
      id: "g-open",
      code: "unfinished",
    });
  });
});
