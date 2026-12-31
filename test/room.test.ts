import { afterAll, describe, expect, it } from "bun:test";
import type { AuditorConfig } from "../src/audit/auditor.ts";
import type { Plan } from "../src/campaign/admission.ts";
import { flying } from "../src/campaign/opening.ts";
import { fellShort, ROOM, type TaskTrial, tryWritten } from "../src/campaign/room.ts";
import { nextAction } from "../src/campaign/scheduler.ts";
import type { Objective } from "../src/kernel/contract.ts";
import { append, eventsOf, read } from "../src/kernel/log.ts";
import { poolOf } from "../src/kernel/reports.ts";
import { countedSolves, practiceRan } from "../src/kernel/solves.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
import { mkdtempSync, rmSync } from "../src/meta/filesystem.ts";
import { isNumber, isString, keyIfDefined } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import {
  type Campaign,
  practiceMarkOf,
  readyNewTasks,
  type Seats,
  trialOf,
  tryingBeside,
} from "../tools/campaign/round.ts";
import { conditionOf } from "./helpers/logged-round.ts";

const root = mkdtempSync(join(tmpdir(), "ana-room-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const STARTER = "starter-h";
const CODE: Objective = { quantity: "accuracy", direction: "higher", scale: "unit" };
const POINTS: Objective = {
  quantity: "use",
  direction: "higher",
  items: [{ id: "use", kind: "judge", criterion: "Usable at once." }],
};
const PLAN: Plan = {
  patience: 6,
  unprepared: false,
  practice: null,
  wanted: { target: 20, level: 0.15, solves: 2, judged: false },
  prompted: false,
  admits: [],
  left: null,
  promotions: null,
};

type Outcome =
  | number
  | "fail"
  | "non-result"
  | "offline"
  | "check"
  | "unserved"
  | { readonly share: number; readonly code?: number };

function campaign(
  options: { readonly frozen?: boolean; readonly dollars?: number; readonly objective?: Objective } = {},
) {
  const { frozen = true, dollars, objective: draftObjective = CODE } = options;
  const log = join(mkdtempSync(join(root, "log-")), "log.jsonl");
  if (dollars !== undefined) append(log, "campaign.opened", { budget: { dollars, reserve: 1 } });
  append(log, "exam.drafted", { draft: { objective: requireJsonValue(draftObjective) } });
  append(log, "checker.read", { contract: "c", checks: "k", faults: [] });
  append(log, "contract.frozen", { contract: "c", checks: "k" });
  if (frozen) append(log, "build.checkpoint", { session: "b-1", harness: "h-1", incumbent: STARTER });
  const outcomes = new Map<string, readonly Outcome[]>();
  const tried: string[] = [];
  let solves = 0;
  const trial: TaskTrial = async (version, comparison) => {
    tried.push(version);
    await flying(log, () => Bun.sleep(5));
    const [outcome = "non-result", ...later] = outcomes.get(version) ?? [];
    if (later.length > 0) outcomes.set(version, later);
    const condition = { ...conditionOf(version, STARTER), side: "calibrate" as const };
    const id = hashJsonValue(condition);
    const solve = `s-${String((solves += 1))}`;
    append(log, "condition.recorded", { id, condition: requireJsonValue(condition) });
    append(log, "solve.started", { solve, condition: id, comparison });
    const passed = !isString(outcome);
    if (passed)
      append(log, "verdict", {
        solve,
        kind: "pass",
        ...keyIfDefined("objective", isNumber(outcome) ? outcome : outcome.code),
      });
    append(log, "solve.finished", {
      solve,
      ending:
        outcome === "check"
          ? { outcome: "non-result", kind: "check" }
          : outcome === "unserved"
            ? { outcome: "non-result", kind: "provider", served: "older-model" }
            : outcome === "offline"
              ? { outcome: "non-result", kind: "provider", reason: "read ECONNRESET" }
              : { outcome: passed ? "pass" : outcome },
      billed: 1,
    });
    if (passed && !isNumber(outcome))
      append(log, "referee.marks", { solve, comparison, share: outcome.share, marks: [] });
  };
  return {
    log,
    tried,
    trial,
    repair(session: string, from: string, to: string, outcome: Outcome | readonly Outcome[]) {
      outcomes.set(to, [outcome].flat());
      append(log, "task.state", { version: from, state: "refused", session });
      append(log, "task.proposed", { version: to, taskId: `id-${from}`, session, family: from });
      append(log, "task.gate", { version: to, gate: 1, outcome: "passed" });
      append(log, "referee.repair", { task: `id-${from}`, from, to });
    },
    write(session: string, tasks: Readonly<Record<string, Outcome | readonly Outcome[]>>) {
      append(log, "exam.started", { session });
      for (const [version, outcome] of Object.entries(tasks)) {
        outcomes.set(version, [outcome].flat());
        append(log, "task.proposed", { version, taskId: `id-${version}`, session, family: version });
        append(log, "task.gate", { version, gate: 1, outcome: "passed" });
      }
      append(log, "exam.finished", { session, ended: "finished", held: Object.keys(tasks) });
    },
    ready: (objective: Objective | undefined = CODE, target = 20, kill?: AbortSignal, concurrency = 1) =>
      tryWritten({ log, objective, target, concurrency, trial }, kill),
    held: () => poolOf(read(log)).frontier,
    reasons: () =>
      eventsOf(read(log), "task.gate").flatMap(({ event: { data } }) =>
        data.gate === 3 ? [[data.version, data.reason]] : [],
      ),
  };
}
const many = (prefix: string, count: number, outcome: Outcome) =>
  Object.fromEntries(Array.from({ length: count }, (_, at) => [`${prefix}${String(at)}`, outcome]));

describe("room for a harness to win", () => {
  it("has the named reviewer mark a plain try that passed, or else the seated marker", async () => {
    const seat = { model: "claude/claude-opus-5-5", effort: "medium" };
    // SAFETY: trialOf hands a reader on and never opens it.
    const [own, seated] = [{}, {}] as [AuditorConfig, AuditorConfig];
    const trial = (objective: Objective, judge?: AuditorConfig, reviewer: typeof seat | null = null) => {
      const marked: string[] = [];
      const outcomes = ["pass", "fail"];
      const stub = {
        log: campaign().log,
        states: join(root, "states"),
        contract: { objective },
        packages: () => new Map([["v-1", {}]]),
        reader: () => own,
        reviewers: (by: AuditorConfig) => ({
          mark: async (_task: object, { solve }: { readonly solve: string }) => {
            marked.push(`${by === own ? "own" : "seated"} ${solve}`);
          },
        }),
      };
      const plain = async () => {
        const outcome = outcomes.shift();
        return { solve: `s-${String(outcome)}`, ending: { outcome } };
      };
      // SAFETY: trialOf reads these fields of a campaign and its seats, and no others.
      const [made, seats] = [stub, { plain, judge }] as unknown as [Campaign, Seats];
      return { run: trialOf(made, seats, reviewer), marked };
    };
    expect(trial(POINTS).run).toBeUndefined();
    for (const [one, want] of [
      [trial(POINTS, seated), ["seated s-pass"]],
      [trial(POINTS, seated, seat), ["own s-pass"]],
      [trial(CODE, seated, seat), []],
    ] as const) {
      for (const session of ["x-1", "x-2"]) await one.run?.("v-1", session, undefined);
      expect<readonly string[]>(one.marked).toEqual(want);
    }

    const existing = campaign({ objective: POINTS });
    const condition = { ...conditionOf("v-1", STARTER), side: "calibrate" as const };
    const cid = hashJsonValue(condition);
    append(existing.log, "condition.recorded", { id: cid, condition: requireJsonValue(condition) });
    append(existing.log, "solve.started", { solve: "s-prev-fail", condition: cid, comparison: "x-1" });
    append(existing.log, "solve.finished", { solve: "s-prev-fail", ending: { outcome: "fail" }, billed: 1 });
    append(existing.log, "solve.started", { solve: "s-unmarked", condition: cid, comparison: "x-1" });
    append(existing.log, "solve.finished", { solve: "s-unmarked", ending: { outcome: "pass" }, billed: 1 });
    let plainCalls = 0;
    const retriedMarks: string[] = [];
    const retryStub = {
      log: existing.log,
      states: join(root, "states"),
      contract: { objective: POINTS },
      packages: () => new Map([["v-1", {}]]),
      reader: () => own,
      reviewers: () => ({
        mark: async (_task: object, { solve }: { readonly solve: string }) => {
          retriedMarks.push(solve);
          append(existing.log, "referee.marks", { solve, comparison: "x-1", share: 0.5, marks: [] });
        },
      }),
    };
    const retryPlain = async () => {
      plainCalls += 1;
      return { solve: `s-fresh-${String(plainCalls)}`, ending: { outcome: "pass" } };
    };
    // SAFETY: trialOf reads these fields of a campaign and its seats, and no others.
    const retryRun = trialOf(
      retryStub as unknown as Campaign,
      { plain: retryPlain, judge: seated } as unknown as Seats,
      seat,
    );
    await retryRun?.("v-1", "x-1", undefined);
    expect([plainCalls, retriedMarks]).toEqual([0, ["s-unmarked"]]);
    await retryRun?.("v-1", "x-1", undefined);
    expect([plainCalls, retriedMarks]).toEqual([1, ["s-unmarked", "s-fresh-1"]]);

    const markLog = campaign({ objective: POINTS }).log;
    let markCalls = 0;
    const markStub = {
      log: markLog,
      contract: { objective: POINTS },
      packages: () =>
        new Map([
          [
            "v-1",
            {
              taskId: "t-1",
              family: "f-1",
              publicInput: {},
              hidden: { points: [{ point: "check totals", shown: "table", source: "csv", weight: 1 }] },
            },
          ],
        ]),
    };
    const markerStub = {
      mark: async (_task: object, { solve }: { readonly solve: string }) => {
        markCalls += 1;
        append(markLog, "referee.marks", {
          solve,
          comparison: "b-1",
          shown: true,
          share: 1,
          marks: [{ point: 0, met: true, reason: "exact match" }],
        });
      },
    };
    // SAFETY: practiceMarkOf reads only log, contract, packages, and marker.mark.
    const markPractice = practiceMarkOf(
      markStub as unknown as Campaign,
      markerStub as unknown as ReturnType<Campaign["reviewers"]>,
      "b-1",
    );
    const firstLines = await markPractice?.("v-1", "s-p1", new AbortController().signal);
    const secondLines = await markPractice?.("v-1", "s-p1", new AbortController().signal);
    expect(markCalls).toBe(1);
    expect(firstLines?.join("\n")).toContain("Marked as in a comparison: 1.00 of 1");
    expect(secondLines).toEqual(firstLines);
  });

  it("keeps every task the plain agent falls short on and a quarter of the target of those it solves, lowest score and then oldest first", async () => {
    const c = campaign();
    c.write("x-1", { ...many("easy-", 7, 1), edge: ROOM.below, below: 0.89, failed: "fail" });
    expect(await c.ready()).toBe(true);
    expect(c.held()).toEqual(["easy-0", "easy-1", "easy-2", "easy-3", "edge", "below", "failed"]);
    expect(c.reasons().map(([version]) => version)).toEqual(["easy-4", "easy-5", "easy-6"]);
    expect(c.reasons()[0]?.[1]).toContain("1.00 of 1 by code on its first try");
    expect(await c.ready()).toBe(false);
    expect(c.tried).toHaveLength(10);
    c.write("x-2", { late: 0.95, tie: 1, room: 0.2 });
    expect(await c.ready()).toBe(true);
    expect(c.held()).toEqual(["easy-0", "easy-1", "easy-2", "edge", "below", "failed", "late", "room"]);
    expect(
      c
        .reasons()
        .slice(-2)
        .map(([version]) => version),
    ).toEqual(["easy-3", "tie"]);
    expect(await c.ready(CODE, 4)).toBe(true);
    expect(c.tried).toHaveLength(13);
    expect(c.held()).toEqual(["edge", "below", "failed", "room"]);
  });

  it("reads the plan where code scores it, whatever its points, and the points where nothing else is scored", async () => {
    const c = campaign();
    c.write("x-1", { met: { share: 0.92, code: 0.5 }, missed: { share: 0.6 } });
    expect(await c.ready(POINTS, 0)).toBe(true);
    expect(c.held()).toEqual(["missed"]);
    expect(c.reasons()[0]?.[1]).toContain("0.92 of 1 on its first try");
    const both = { ...CODE, items: [{ id: "fit", weight: 1 }, ...(POINTS.items ?? [])] } satisfies Objective;
    const mixed = campaign();
    mixed.write("x-1", { half: { share: 1, code: 0.6 }, unmarked: 1 });
    await expect(mixed.ready(both)).rejects.toThrow("no result on 1 new task");
    expect([...fellShort(read(mixed.log), both).keys()]).toEqual(["half"]);
    const hidden = campaign();
    const [dear, terse] = [
      { share: 1, code: ROOM.below - 0.01 },
      { share: 0.3, code: 1 },
    ];
    hidden.write("x-1", { dear, edge: { share: 1, code: ROOM.below }, terse });
    expect(await hidden.ready(both, 0)).toBe(true);
    expect(hidden.held()).toEqual(["dear"]);
    expect(hidden.reasons().find(([version]) => version === "terse")?.[1]).toContain("1.00 of 1 by code");
    const unscaled: Objective = { quantity: "mass", direction: "lower" };
    expect(fellShort(read(hidden.log), unscaled).size).toBe(0);
  });

  it("starts no further try once its session has ended, and leaves the rest to the host", async () => {
    const c = campaign();
    // SAFETY: tryingBeside reads the log and the objective of a campaign, and no more.
    const made = { log: c.log, contract: { objective: CODE } } as unknown as Campaign;
    const beside = tryingBeside(made, { named: { limits: { concurrency: 1 } }, target: 4 }, c.trial);
    c.write("x-1", many("hard-", 3, 0.3));
    beside.look();
    await beside.settled();
    beside.look();
    await beside.settled();
    expect(c.tried).toEqual(["hard-0"]);
    expect(await c.ready()).toBe(true);
    expect(c.tried).toEqual(["hard-0", "hard-1", "hard-2"]);
  });

  it("sends an easy task back while another waits for its try", async () => {
    const c = campaign();
    c.write("x-1", { first: 1, second: 0.4 });
    const waiting = c.trial;
    const seen: (readonly unknown[])[] = [];
    const trial: TaskTrial = async (version, session, kill) => {
      if (version === "third") seen.push(c.held());
      await waiting(version, session, kill);
      if (version === "first") c.write("x-1", { third: 0.2 });
    };
    await tryWritten({ log: c.log, objective: CODE, target: 0, concurrency: 2, trial });
    expect(seen).toEqual([["second", "third"]]);
  });

  it("sets a task aside after one try that another model answered, and goes on with the rest", async () => {
    const c = campaign();
    c.write("x-1", { elsewhere: "unserved", room: 0.4 });
    expect(await c.ready()).toBe(true);
    expect(c.held()).toEqual(["room"]);
    expect(c.reasons()).toEqual([["elsewhere", "The provider answers this task with another model"]]);
    expect(c.tried).toEqual(["elsewhere", "room"]);
  });

  it("stops when another model answers every one of three tasks, and sends none of them back", async () => {
    const c = campaign();
    c.write("x-1", { a: "unserved", b: "unserved", c: "unserved" });
    await expect(c.ready()).rejects.toThrow("another model answered all 3 new tasks");
    expect(c.held()).toEqual(["a", "b", "c"]);
    const two = campaign();
    two.write("x-1", { a: "unserved", b: "unserved" });
    expect(await two.ready()).toBe(true);
    expect(two.held()).toEqual([]);
  });

  it("tries a task again whose last attempt ended otherwise than by another model", async () => {
    const c = campaign();
    c.write("x-1", { late: ["unserved", "non-result", "non-result", 0.4] });
    await c.trial("late", "x-1", undefined);
    await c.trial("late", "x-1", undefined);
    expect(await c.ready()).toBe(true);
    expect(c.held()).toEqual(["late"]);
    expect(c.tried).toHaveLength(4);
  });

  it("tries tasks beside the session that writes them, one round at a time, and leaves a failed round to the host", async () => {
    const c = campaign();
    // SAFETY: tryingBeside reads the log and the objective of a campaign, and no more.
    const made = { log: c.log, contract: { objective: CODE } } as unknown as Campaign;
    const setting = { named: { limits: { concurrency: 2 } }, target: 4 };
    const until = async (done: () => boolean) => {
      while (!done()) await Bun.sleep(2);
    };
    const beside = tryingBeside(made, setting, c.trial);
    c.write("x-1", { ...many("easy-", 2, 1), hard: 0.3 });
    for (let look = 0; look < 3; look += 1) beside.look();
    c.write("x-1", { late: 0.2 });
    await until(() => c.tried.length === 4 && c.held().length === 3);
    expect(c.tried.toSorted()).toEqual(["easy-0", "easy-1", "hard", "late"]);
    expect(c.held().toSorted()).toEqual(["easy-0", "hard", "late"]);
    c.write("x-1", { silent: "non-result" });
    beside.look();
    await until(() => c.tried.length === 6);
    await Bun.sleep(20);
    beside.look();
    await beside.settled();
    expect(c.tried.filter((version) => version === "silent")).toHaveLength(2);
    expect(c.held()).toContain("silent");
    await expect(c.ready(CODE, 4)).rejects.toThrow("no result on 1 new task");
  });

  it("leaves the trials out of practice and of every count that prices or reads a comparison", async () => {
    const c = campaign();
    c.write("x-1", { a: 0.5 });
    await c.ready();
    const events = read(c.log);
    expect(eventsOf(events, "solve.finished")).toHaveLength(1);
    expect([countedSolves(events), practiceRan(events)]).toEqual([[], []]);
  });

  it("tries a task before any pair is frozen, and nothing on a quantity without a scale, without a trial, or once stopped or out of money", async () => {
    const before = campaign({ frozen: false });
    before.write("x-1", { a: 1 });
    expect(await before.ready()).toBe(true);
    const c = campaign();
    c.write("x-1", { a: 1 });
    expect(await c.ready({ quantity: "loss", direction: "lower" })).toBe(false);
    expect(await c.ready({ quantity: "gain", direction: "higher" })).toBe(false);
    const given = { log: c.log, objective: CODE, target: 0, concurrency: 1, trial: undefined };
    expect(await tryWritten(given)).toBe(false);
    expect(await c.ready(CODE, 0, AbortSignal.abort())).toBe(false);
    const poor = campaign({ dollars: 0.5 });
    poor.write("x-1", { a: 1 });
    expect(await poor.ready(CODE, 0)).toBe(false);
    expect([before.tried, c.tried, poor.tried]).toEqual([["a"], [], []]);
  });

  it("tries a task again after no result, and stops rather than guess when there is still none", async () => {
    const c = campaign();
    c.write("x-1", { a: ["non-result", 0.4], b: 0.3 });
    expect(await c.ready()).toBe(true);
    expect([c.tried, c.held()]).toEqual([
      ["a", "b", "a"],
      ["a", "b"],
    ]);
    const silent = campaign();
    silent.write("x-1", { a: "non-result" });
    await expect(silent.ready()).rejects.toThrow("no result on 1 new task in 2 tries");
    expect(silent.held()).toEqual(["a"]);
    const offline = campaign();
    offline.write("x-1", { a: "offline" });
    await expect(offline.ready()).rejects.toThrow("no result on 1 new task in 2 tries: read ECONNRESET");
  });

  it("returns a task whose scorer breaks down on the plain agent's answer, and goes on with the others", async () => {
    const c = campaign();
    c.write("x-1", { a: "check", b: 0.3 });
    expect(await c.ready()).toBe(true);
    expect([c.tried, c.held()]).toEqual([["a", "b", "a"], ["b"]]);
    expect(c.reasons()).toEqual([["a", "The scorer broke down on the plain agent's answer"]]);
    const mixed = campaign();
    mixed.write("x-1", { a: "check", b: "non-result" });
    await expect(mixed.ready()).rejects.toThrow("no result on 1 new task in 2 tries");
  });

  it("has the Auditor read what stays, and a repaired task tried and read again, before the Examiner writes", async () => {
    const c = campaign();
    c.write("x-1", { a: 0.95, b: 0.96, c: 0.4 });
    const seen: string[][] = [];
    const reviewTasks = async (versions: readonly string[]) => {
      seen.push([...versions]);
      if (versions.includes("c")) {
        append(c.log, "task.state", { version: "c", state: "refused", session: "x-1" });
        c.write("x-1", { mended: 0.5 });
        append(c.log, "referee.repair", { task: "id-c", from: "c", to: "mended" });
      }
      const reviewed = versions.filter((version) => version !== "c");
      append(c.log, "referee.batch", { reviewed, returned: 0 });
    };
    const ready = () =>
      readyNewTasks(
        { log: c.log, contract: { rules: [], scope: "", conventions: "", objective: CODE } },
        { named: { limits: { concurrency: 1 } }, target: 4 },
        { tryTask: c.trial, reviewTasks },
      );
    expect(await ready()).toBe(true);
    expect([c.held(), seen]).toEqual([
      ["a", "mended"],
      [["a", "c"], ["mended"]],
    ]);
    expect(c.tried).toEqual(["a", "b", "c", "mended"]);
    expect(await ready()).toBe(false);

    const hybridObjective: Objective = {
      quantity: "value",
      direction: "higher",
      scale: "unit",
      items: [
        { id: "value", kind: "code", weight: 1 },
        { id: "use", kind: "judge", criterion: "clear" },
      ],
    };
    const ptsOnly = campaign();
    ptsOnly.write("x-1", {
      a: { code: 0.95, share: 1 },
      b: { code: 0.96, share: 1 },
      c: { code: 0.4, share: 0.4 },
    });
    const seenPts: string[][] = [];
    const reviewPtsOnly = async (versions: readonly string[]) => {
      seenPts.push([...versions]);
      if (versions.includes("c")) {
        append(ptsOnly.log, "task.state", { version: "c", state: "refused", session: "x-1" });
        append(ptsOnly.log, "task.proposed", {
          version: "mended",
          taskId: "id-c",
          session: "x-1",
          family: "c",
        });
        append(ptsOnly.log, "task.gate", { version: "mended", gate: 1, outcome: "passed" });
        append(ptsOnly.log, "referee.repair", { task: "id-c", from: "c", to: "mended", pointsOnly: true });
      }
      append(ptsOnly.log, "referee.batch", {
        reviewed: versions.map((v) => (v === "c" ? "mended" : v)),
        returned: 0,
      });
    };
    expect(
      await readyNewTasks(
        { log: ptsOnly.log, contract: { rules: [], scope: "", conventions: "", objective: hybridObjective } },
        { named: { limits: { concurrency: 1 } }, target: 4 },
        { tryTask: ptsOnly.trial, reviewTasks: reviewPtsOnly },
      ),
    ).toBe(true);
    expect([ptsOnly.held(), seenPts, ptsOnly.tried]).toEqual([
      ["a", "mended"],
      [["a", "c"]],
      ["a", "b", "c"],
    ]);
    const pointsOnlyObj: Objective = {
      ...hybridObjective,
      items: [{ id: "use", kind: "judge", criterion: "clear" }],
    };
    expect(fellShort(read(ptsOnly.log), hybridObjective).has("mended")).toBe(true);
    expect(fellShort(read(ptsOnly.log), pointsOnlyObj).has("c")).toBe(true);
    expect(fellShort(read(ptsOnly.log), pointsOnlyObj).has("mended")).toBe(false);
  });

  it("tries every task on a budget that affords fewer solves at once than the setting asks for", async () => {
    const c = campaign({ dollars: 4 });
    c.write("x-1", many("room-", 4, 0.5));
    await c.ready(CODE, 20, undefined, 4);
    expect(c.tried.toSorted()).toEqual(["room-0", "room-1", "room-2", "room-3"]);
  });

  it("writes on while sessions bring a task with room, and ends by what went wrong in a row of sessions that bring none", async () => {
    const c = campaign();
    const next = () => nextAction(read(c.log), PLAN);
    for (let session = 1; session <= 10; session += 1) {
      expect(next()).toMatchObject({ move: "examine" });
      c.write(`x-${String(session)}`, {
        ...many(`easy-${String(session)}-`, 7, 1),
        [`room-${String(session)}`]: 0.5,
      });
      await c.ready();
    }
    expect(c.held()).toHaveLength(15);
    expect(next()).toMatchObject({ move: "compare" });

    for (const ending of ["no-room", "exam"] as const) {
      const dry = campaign();
      dry.write("x-0", { anchor: 0.5, ...many("kept-", 6, 1) });
      await dry.ready();
      for (let session = 1; session <= PLAN.patience; session += 1) {
        expect(nextAction(read(dry.log), PLAN)).toMatchObject({ move: "examine" });
        if (ending === "no-room") {
          dry.write(`x-${String(session)}`, many(`easy-${String(session)}-`, 3, 1 - session / 100));
          await dry.ready();
          continue;
        }
        const version = `draft-${String(session)}`;
        const row = { version, taskId: version, session: `x-${String(session)}`, family: "f" };
        append(dry.log, "task.proposed", row);
        append(dry.log, "task.gate", { version, gate: 1, outcome: "refused", reason: "its answer fails" });
        append(dry.log, "exam.finished", { session: row.session, ended: "finished", held: [] });
      }
      expect(nextAction(read(dry.log), PLAN)).toMatchObject({ move: "end", ending });
    }

    const shortPlan = { ...PLAN, patience: 3 };
    const keptEasyOnly = campaign();
    for (let session = 1; session <= shortPlan.patience; session += 1) {
      expect(nextAction(read(keptEasyOnly.log), shortPlan)).toMatchObject({ move: "examine" });
      keptEasyOnly.write(`x-${String(session)}`, { [`solo-${String(session)}`]: 0.95 });
      await keptEasyOnly.ready();
    }
    expect(keptEasyOnly.held()).toHaveLength(shortPlan.patience);
    expect(nextAction(read(keptEasyOnly.log), shortPlan)).toMatchObject({ move: "end", ending: "no-room" });

    const repaired = campaign();
    repaired.write("x-1", { orig: 0.4 });
    await repaired.ready();
    repaired.repair("x-1", "orig", "easyFix", 0.95);
    await repaired.ready();
    repaired.write("x-2", { easy2: 0.96 });
    await repaired.ready();
    expect(nextAction(read(repaired.log), { ...PLAN, patience: 2 })).toMatchObject({
      move: "end",
      ending: "no-room",
    });
    repaired.write("x-3", { origHard: 0.4 });
    await repaired.ready();
    repaired.repair("x-3", "origHard", "midHard", 0.45);
    repaired.repair("x-3", "midHard", "hardFix", 0.5);
    await repaired.ready();
    expect(nextAction(read(repaired.log), { ...PLAN, patience: 2 })).toMatchObject({ move: "examine" });
  });
});
