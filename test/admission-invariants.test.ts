import { afterAll, describe, expect, it } from "bun:test";
import {
  admitComparison,
  admitSession,
  billedRate,
  comparisonsOf,
  JUDGE_PAIR_PRIOR_DOLLARS,
  judgePairCost,
  refusals,
  Refused,
  sessionInterrupted,
  stopRule,
  supplyOf,
} from "../src/campaign/admission.ts";
import { assertContinuable } from "../src/campaign/opening.ts";
import type { EventKind, LogEvent } from "../src/kernel/log.ts";
import { ended, solvesIn } from "../src/kernel/solves.ts";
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
    ev("task.proposed", { version: `t-${String(i)}` }),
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

const WANTED = { target: 6, solves: 1, level: 0.1, builds: false, cap: { dollars: 20, reserve: 1 } } as const;

it("registers a scripted comparison once, also when it is resumed", () => {
  let registered = 0;
  const admit = (log: string) => {
    const own = () => {
      registered += 1;
    };
    admitComparison(log, { id: "g-1", wanted: WANTED, seats: "scripted", own });
    return registered;
  };
  expect(admit(writeLog("scripted", [frozen()]))).toBe(1);
  expect(admit(writeLog("resumed", [frozen(), ev(COMP_STARTED, { session: "g-1" })]))).toBe(1);
});

it("continues no campaign that compared harnesses on reused tasks", () => {
  const openedWith = (more: JsonObject) => () => assertContinuable([ev("campaign.opened", more)]);
  expect(openedWith({})).toThrow("reused tasks");
  expect(openedWith({ freshIncumbent: true })).not.toThrow();
});

it("reads a session that broke off as interrupted only where it left no task", () => {
  const broke = (held: string[]) => sessionInterrupted(ev("exam.finished", { ended: "crashed", held }));
  expect([broke([]), broke(["v-1"])]).toEqual([true, false]);
});

it("estimates cost per completed Judge pair including failed attempts in either order", () => {
  const bill = (billed: number, judge: number | null) => ev("referee.pair", { billed, judge });
  expect(judgePairCost([bill(3, null)])).toBe(JUDGE_PAIR_PRIOR_DOLLARS);
  for (const [done, missed] of [
    [1, 3],
    [3, 1],
  ] as const) {
    const events = [bill(done, 0), bill(missed, null), bill(2, 1), bill(0, 1)];
    expect(judgePairCost(events)).toBe(3);
    expect(judgePairCost(events.toReversed())).toBe(3);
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

    const observedPairLog = writeLog("comp-obs-pair", [
      ...baseEvents,
      ev("referee.pair", { comparison: "g-0", solve: "s-1", old: "s-2", judge: 1, billed: 1.2 }),
      ev("referee.pair", { comparison: "g-0", solve: "s-3", old: "s-4", judge: null, billed: 0 }),
    ]);
    for (const [logPath, id, judged, needle] of [
      [baseLog, "g-short", true, "0 solves guaranteed beside ~$4.50 for judging"],
      [baseLog, "g-short-tb", "tie-break", "0 solves guaranteed beside ~$4.50 for judging"],
      [observedPairLog, "g-short-obs", "tie-break", "0 solves guaranteed beside ~$7.20 for judging"],
    ] as const) {
      const notes = admitComparison(logPath, {
        id,
        wanted: { ...WANTED, judged, builds: true, cap: { dollars: 1, reserve: 1 } },
        seats: "paid",
        own: () => {},
      });
      expect(notes.some((n) => n.includes(needle))).toBe(true);
      expect(notes.some((n) => n.includes("no task is released"))).toBe(true);
    }

    const oneShortNotes = admitComparison(baseLog, {
      id: "g-11",
      wanted: { ...WANTED, cap: { dollars: 11, reserve: 1 } },
      seats: "paid",
      own: () => {},
    });
    expect(oneShortNotes.some((n) => n.includes("11 solves guaranteed"))).toBe(true);

    const releasedLog = writeLog("comp-rel", [
      ...baseEvents,
      ...heldTasks(7).slice(-2),
      ev(TASK_STATE, { version: "t-6", state: "released" }),
    ]);
    const buildsReleased = admitComparison(releasedLog, {
      id: "g-rel",
      wanted: { ...WANTED, builds: true },
      seats: "paid",
      own: () => {},
    });
    expect(buildsReleased.some((n) => n.includes("no task is released"))).toBe(false);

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

  it("counts distinct harnesses compared since the epoch's last step, over every log of up to four moves", () => {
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
      expect(stopRule(log).sinceStep).toBe(new Set(names.slice(promotedAt + 1).slice(lastStep + 1)).size);
      logs += 1;
    }
    expect(logs).toBe(1 + 4 + 16 + 64 + 256);
  });
});
