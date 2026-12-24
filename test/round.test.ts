import { type Condition, passed, ranUnder, recordCondition, settingId } from "../src/kernel/solves.ts";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseStep,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  compared as compareLog,
  fixedIn,
  judgeWeightsFor,
  judgingLeft,
  NO_LABELS,
  overlapOf,
  passesIn,
  predicted,
  swapped,
  toLabel,
} from "../src/campaign/comparison.ts";
import type { PassLabel, Ruling } from "../src/audit/agreement.ts";
import { climbReportData } from "../src/campaign/climb.ts";
import { campaignOf } from "../src/campaign/summary.ts";
import { nextAction } from "../src/campaign/scheduler.ts";
import { formatComparisonHistory } from "../src/builder/prompt.ts";
import { reportLine } from "../tools/runs/summary.ts";
import {
  checkpoint,
  type CheckpointRequest,
  type Judging,
  refuseTerms,
  scoredSet,
  settleReading,
} from "../src/campaign/round.ts";
import { BudgetExhausted } from "../src/campaign/opening.ts";
import {
  type BuildRequest,
  type Built,
  type Practised,
  session,
  sessionOnce,
} from "../src/builder/session.ts";
import type { Bench } from "../src/builder/tools.ts";
import { draw, informative, pairArms, SCREEN_TASKS } from "../src/kernel/compare.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { append, type EventKind, type LogEvent, read } from "../src/kernel/log.ts";
import { Refused, stopRule } from "../src/campaign/admission.ts";
import { lastReports, latestBuilt, pairsReported, poolOf, publicDraw, spent } from "../src/kernel/reports.ts";
import type { Ending } from "../src/kernel/solve.ts";
import { taskSets, taskStates } from "../src/kernel/task.ts";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { isString, type JsonObject, keyIfDefined } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { dirname, join } from "../src/meta/path.ts";
import type { AuditFinding } from "../src/audit/auditor.ts";
import { text, tool } from "../src/tools/answer.ts";
import { openHarness } from "../src/harness/programs.ts";
import { copies, objectWith } from "./helpers/matchers.ts";

const COMPARISON_REPORTED = "comparison.reported";
const COMPARISON_STARTED = "comparison.started";
const TASK_STATE = "task.state";
const STOPS = "the run stops";

type Side = "old" | "fresh" | "starter";
interface Used {
  readonly ending: Ending;
  readonly turns?: number;
  readonly objective?: number;
}
type Table = (version: string, side: Side, nth: number, digest: string) => Ending | Used;

const FIXTURE = new URL("./fixtures/harness-min", import.meta.url).pathname;
const CONTRACT: Contract = {
  answerFormat: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
  conventions: "",
  rules: [{ id: "R1", statement: "The answer is the base times six." }],
  scope: "Fixture.",
};
const LIMITS = {
  wallSeconds: 600,
  turns: 12,
  shellDefaultSeconds: 30,
  shellMaxSeconds: 60,
  concurrency: 1,
  practiceSolves: 3,
};
const HELD = ["s1", "s2", "s3", "s4"];
const FAMILIES = new Map([
  ["p1", "f1"],
  ["s1", "f1"],
  ["s2", "f1"],
]);
const PASS: Ending = { outcome: "pass" };
const REJECTED: Ending = { outcome: "fail", kind: "rejected" };
const LATE: Ending = { outcome: "fail", kind: "wall-ended" };
const BILLED = 2;
const NOT_SCORED = "not-scored";
const NO_STEP = "no-step";
const SESSION_LIMIT = "You've hit your session limit";
const LIMITED: Ending = { outcome: "non-result", kind: "provider", reason: SESSION_LIMIT };
const MIRRORED: Side[] = ["old", "fresh", "fresh", "old", "fresh", "old", "old", "fresh"];
const scratches: string[] = [];
const toolUse = { stopReason: "toolUse" } as const;
const call = (name: string, args: JsonObject) => fauxAssistantMessage(fauxToolCall(name, args), toolUse);
const edit = call("write", { path: "harness/agent/BUILT_AGENTS.md", content: "Multiply first.\n" });
const again = call("write", {
  path: "harness/agent/BUILT_AGENTS.md",
  content: "Multiply first, then check.\n",
});
const third = call("write", { path: "harness/agent/BUILT_AGENTS.md", content: "Third.\n" });
const finish = call("finish", { note: "A shorter guide." });

afterAll(() => {
  for (const dir of scratches) rmSync(dir, { recursive: true, force: true });
});

async function setup(responses: FauxResponseStep[], table: Table, from?: string) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ana-round-")));
  scratches.push(scratch);
  const parent = join(scratch, "parent");
  const lesser = join(scratch, "starter");
  const better = join(scratch, "made");
  const log = join(scratch, "log.jsonl");
  for (const [dir, guide] of [
    [parent, null],
    [lesser, "No guide.\n"],
    [better, "Multiply first.\n"],
  ] as const) {
    cpSync(FIXTURE, dir, { recursive: true });
    if (guide !== null) writeFileSync(join(dir, "agent", "BUILT_AGENTS.md"), guide);
  }
  const record = (kind: EventKind, data: JsonObject) => append(log, kind, data);
  if (from === undefined) {
    for (const version of ["p1", ...HELD, "s5"]) {
      record("task.proposed", { version, family: FAMILIES.get(version) ?? "f2" });
      record("task.gate", passedPackageCheck(version));
    }
    record(TASK_STATE, { version: "p1", state: "released" });
  } else cpSync(from, log);
  const code = { value: "h1", bun: Bun.version };
  const old = (await openHarness(parent)).digest;
  const starter = { dir: lesser, digest: (await openHarness(lesser)).digest };
  const made = { dir: better, digest: (await openHarness(better)).digest };
  const condition = (task: string, harness: string): Condition => ({
    contract: "c1",
    harness,
    task,
    model: "faux/faux-solver",
    effort: "medium",
    prices: { "faux/faux-solver": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
    runtime: { bun: code.bun },
    compaction: "off",
    solverTools: harness,
    verifierTools: "t1",
    sandbox: "p1",
    limits: LIMITS,
    host: code.value,
    side: "test",
  });
  const sideOf = (digest: string): Side =>
    digest === old ? "old" : digest === starter.digest ? "starter" : "fresh";
  const asked: { version: string; side: Side }[] = [];
  const counts = new Map<string, number>();
  const solve = async (version: string, digest: string, comparison?: string): Promise<Practised> => {
    const side = sideOf(digest);
    const key = `${version} ${digest}`;
    const nth = counts.get(key) ?? 0;
    counts.set(key, nth + 1);
    asked.push({ version, side });
    const ended = table(version, side, nth, digest);
    const { ending, turns = 10, objective }: Used = "ending" in ended ? ended : { ending: ended };
    const id = `r-${String(asked.length)}-${String(read(log).length)}`;
    record("solve.started", {
      solve: id,
      condition: recordCondition(log, condition(version, digest)),
      ...keyIfDefined("comparison", comparison),
    });
    if (ending === PASS) {
      record("verdict", {
        solve: id,
        task: version,
        kind: "pass",
        answer: { answer: "42" },
        ...keyIfDefined("objective", objective),
      });
    }
    if (ending === REJECTED) {
      const answer = { answer: "41" };
      record("verdict", { solve: id, task: version, kind: "fail", answer, blocking: ["check-a"] });
    }
    const output = ending.outcome === "non-result" && ending.reason === SESSION_LIMIT ? 0 : 900;
    record("solve.finished", { solve: id, ending, tokens: { output }, turns, billed: BILLED, seconds: 60 });
    return { solve: id, ending };
  };
  const faux = fauxProvider({
    models: [
      {
        id: "faux-builder",
        contextWindow: 200_000,
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      },
    ],
  });
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const build: BuildRequest = {
    id: "b-1",
    parent,
    reference: starter.dir,
    states: join(scratch, "states"),
    tasks: [{ version: "p1", task: { taskId: "t-p1", family: "fixture", publicInput: { base: 7 } } }],
    contract: CONTRACT,
    resources: [],
    model: faux.getModel(),
    effort: "medium",
    limits: LIMITS,
    solve: { ...LIMITS, wallSeconds: 480 },
    solver: { model: "faux/solver", effort: "high" },
    models: () => models,
    log,
    repoRoot: scratch,
    practise: async (task, _dir, digest) => solve(task.version, digest),
  };
  const walled = (bench: Bench) => [
    tool({
      name: "write",
      description: "Writes a file in the home.",
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
      execute: async (args) => {
        const file = join(bench.home, args.path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, args.content);
        return text("Wrote it.");
      },
    }),
  ];
  let sessions = 0;
  const builder = async (request: BuildRequest): Promise<Built> => {
    sessions += 1;
    const home = join(scratch, `home-${String(sessions)}`);
    const host = join(scratch, `host-${String(sessions)}`);
    mkdirSync(home);
    mkdirSync(host);
    return await session(request, { home, host, staged: join(scratch, "staged") }, walled);
  };
  const request: Omit<CheckpointRequest, "log" | "id" | "old" | "fresh"> & {
    readonly session: BuildRequest;
    readonly builder: (request: BuildRequest) => Promise<Built>;
    readonly reference: CheckpointRequest["old"];
  } = {
    session: build,
    builder,
    reference: { dir: parent, digest: old },
    starter,
    tasks: HELD,
    get setting() {
      return settingId(condition("any", "any"));
    },
    solves: 2,
    level: 0.1,
    defects: 3,
    concurrency: 1,
    solve: (version, harness, comparison) => solve(version, harness.digest, comparison),
  };
  const of = (kind: EventKind) =>
    read(log)
      .filter((event) => event.kind === kind)
      .map(({ data }) => data);
  const solved = () => of("solve.finished").filter(({ solve: id }) => isString(id) && id.startsWith("r-"));
  const compare = (id: string, more: Partial<CheckpointRequest> = {}): CheckpointRequest => {
    const { session: _session, builder: _builder, reference, ...terms } = request;
    return { ...terms, setting: request.setting, log, id, old: reference, fresh: starter, ...more };
  };
  const paired = (id: string, more: Partial<CheckpointRequest> = {}) => compare(id, { fresh: made, ...more });
  const built = async (id = "b-1", more: Partial<CheckpointRequest> = {}, start = parent) => {
    const { kept } = await sessionOnce(
      { ...build, id, parent: start, cap: more.cap, ...keyIfDefined("kill", more.kill) },
      builder,
    );
    if (kept === null) throw new Error(`session ${id} left no harness`);
    return await checkpoint(compare(id, { fresh: kept, ...more }));
  };
  return {
    request,
    built,
    compare,
    paired,
    solve,
    log,
    old,
    parent,
    starter,
    asked,
    of,
    solved,
    code,
    sessions: () => sessions,
  };
}

const step: Table = (_version, side) => (side === "fresh" ? PASS : LATE);
const rejecting: Table = (_version, side) => (side === "fresh" ? PASS : side === "old" ? REJECTED : LATE);

async function compared(table: Table, more: Partial<CheckpointRequest> = {}) {
  const s = await setup([], table);
  return { s, report: await checkpoint(s.paired("g0", more)) };
}

function passedPackageCheck(version: string) {
  return { version, gate: 1, outcome: "passed" };
}

function admitTasks(log: string, ids: readonly string[]) {
  for (const version of ids) {
    append(log, "task.proposed", { version, family: `fam-${version}` });
    append(log, "task.gate", passedPackageCheck(version));
  }
}

const stoppedAtFirst = (asked: readonly { readonly version: string }[]) => {
  const last = asked.at(-1)?.version;
  return asked.filter(({ version }) => version === last).length === 1;
};

const referee =
  (log: string, ruled: Readonly<Record<string, Ruling>> = {}) =>
  async (solve: string, version: string): Promise<AuditFinding> => {
    const ruling = ruled[version] ?? "solver-fail";
    append(log, "referee.finding", { solve, ruling });
    return {
      ruling,
      check: ruling === "solver-fail" ? null : "check-7",
      rule: "R1",
      field: "answer",
      reason: "r",
      probes: [],
    };
  };

function countedStarts(request: CheckpointRequest, task: string) {
  return ranUnder(read(request.log)).filter(
    (solve) => solve.start.comparison === request.id && solve.under.task === task && passed(solve) !== null,
  );
}

function expectMirrored(request: CheckpointRequest) {
  const events = read(request.log);
  const { pairs, short } = pairArms(
    events,
    request.tasks,
    {
      ...request,
      old: request.old.digest,
      fresh: request.fresh.digest,
      comparison: request.id,
      judge: undefined,
    },
    request.solves,
  );
  expect(short).toEqual([]);
  expect(pairs).toHaveLength(request.tasks.length);
  const order = draw(request.tasks, request.tasks.length, request.id);
  for (const pair of pairs) {
    if (pair.solves === undefined) throw new Error("the pair has no counted solve ids");
    const selected = new Set([...pair.solves.old, ...pair.solves.fresh]);
    const actual = countedStarts(request, pair.task)
      .filter(({ id }) => selected.has(id))
      .map(({ under }) => under.harness);
    const expected = Array.from({ length: request.solves }, (_, at) =>
      (order.indexOf(pair.task) + at) % 2 === 0
        ? [request.old.digest, request.fresh.digest]
        : [request.fresh.digest, request.old.digest],
    ).flat();
    expect(actual).toEqual(expected);
  }
}

describe("a task's ordered solves", () => {
  it.each(["load", "backoff", "reset"])(
    "holds a task through a deferred %s while other tasks advance",
    async (wait) => {
      const release = Promise.withResolvers<void>();
      const advanced = Promise.withResolvers<void>();
      const order = draw(HELD, HELD.length, "g-order");
      const first = order[0] ?? "";
      let failed = false;
      const s = await setup([], (version) => {
        if (version !== first || wait === "load" || failed) return PASS;
        failed = true;
        return {
          outcome: "non-result",
          kind: "provider",
          reason: wait === "reset" ? "limit reached|1792886400" : "connection lost",
        };
      });
      const calls = new Map<string, number>();
      const active = new Map<string, number>();
      let running = 0;
      let peak = 0;
      let taskPeak = 0;
      const request = s.compare("g-order", {
        solves: 4,
        concurrency: 4,
        solve: async (version, harness, comparison) => {
          running += 1;
          peak = Math.max(peak, running);
          active.set(version, (active.get(version) ?? 0) + 1);
          taskPeak = Math.max(taskPeak, active.get(version) ?? 0);
          const nth = calls.get(version) ?? 0;
          calls.set(version, nth + 1);
          try {
            if (version === first && nth === 0) {
              if (wait !== "load") {
                await s.solve(version, harness.digest, comparison);
              }
              await release.promise;
            }
            const result = await s.solve(version, harness.digest, comparison);
            if (version !== first && nth === 7) advanced.resolve();
            return result;
          } finally {
            running -= 1;
            active.set(version, (active.get(version) ?? 0) - 1);
          }
        },
      });
      const work = checkpoint(request);
      try {
        await advanced.promise;
        expect(countedStarts(request, first)).toEqual([]);
      } finally {
        release.resolve();
        await work;
      }
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(4);
      expect(taskPeak).toBe(1);
      expectMirrored(request);
      expect(s.of("solve.started")).toHaveLength(wait === "load" ? 32 : 33);
    },
  );

  it.each([0, 1])("respects candidate exhaustion in mirrored position %s", async (index) => {
    const task = draw(HELD, HELD.length, "g-outer")[index] ?? "";
    let calls = 0;
    const s = await setup([], (version, side) => {
      if (version !== task || side !== "fresh") return PASS;
      calls += 1;
      return { outcome: "non-result", kind: "provider", reason: "connection lost" };
    });
    const request = s.paired("g-outer", { solves: 4, concurrency: 4 });
    expect((await checkpoint(request)).short).toEqual([task]);
    expect(calls).toBe(1);
    expect(countedStarts(request, task).map(({ under }) => under.harness)).toEqual([
      s.old,
      s.old,
      s.old,
      s.old,
    ]);
  });

  it.each(["kill", "withdraw", "reserve"])("rechecks %s before continuing a partial task", async (stop) => {
    const kill = new AbortController();
    const first = draw(HELD, HELD.length, "g-partial")[0] ?? "";
    let calls = 0;
    const s = await setup([], (version) => {
      if (version !== first) return PASS;
      calls += 1;
      if (calls !== 2) return PASS;
      if (stop === "kill") kill.abort();
      if (stop === "withdraw") append(s.log, TASK_STATE, { version, state: "released" });
      return { outcome: "non-result", kind: "provider", reason: "connection lost" };
    });
    const request = s.compare("g-partial", {
      solves: 4,
      kill: kill.signal,
      ...keyIfDefined("cap", stop === "reserve" ? { dollars: 5, reserve: 3 } : undefined),
    });
    const work = checkpoint(request);
    if (stop === "kill") await expect(work).rejects.toThrow("the comparison was killed");
    else expect(await work).toMatchObject(stop === "reserve" ? { capped: true } : { withdrawn: [first] });
    expect(calls).toBe(2);
    expect(countedStarts(request, first).map(({ under }) => under.harness)).toEqual([s.old]);
  });

  it("returns a partial task for another worker when reserve is temporarily held", async () => {
    const s = await setup([], () => PASS);
    const release = Promise.withResolvers<void>();
    const progressed = Promise.withResolvers<void>();
    const first = draw(HELD, HELD.length, "g-reserve")[0] ?? "";
    let calls = 0;
    let held = false;
    const request = s.compare("g-reserve", {
      solves: 4,
      concurrency: 4,
      cap: { dollars: 70, reserve: 20 },
      solve: async (version, harness, comparison) => {
        if (version === first && !held) {
          held = true;
          await release.promise;
        }
        const result = await s.solve(version, harness.digest, comparison);
        calls += 1;
        if (calls === 16) progressed.resolve();
        return result;
      },
    });
    const work = checkpoint(request);
    try {
      await progressed.promise;
      expect(countedStarts(request, first)).toEqual([]);
    } finally {
      release.resolve();
      await work;
    }
    expect(s.asked).toHaveLength(26);
    for (const task of HELD) {
      const starts = countedStarts(request, task);
      const at = draw(HELD, HELD.length, request.id).indexOf(task);
      const mirror = Array.from({ length: 4 }, (_, slot) =>
        (at + slot) % 2 === 0 ? [s.old, s.starter.digest] : [s.starter.digest, s.old],
      ).flat();
      expect(starts.map(({ under }) => under.harness)).toEqual(mirror.slice(0, starts.length));
    }
  });

  it.each(["throw", "exhaust"])("continues an unequal counted prefix left by %s", async (stop) => {
    const first = draw(HELD, HELD.length, "g-continue")[0] ?? "";
    let calls = 0;
    let stopping = true;
    const s = await setup([], (version) => {
      if (!stopping) return PASS;
      if (version !== first) throw new Error(STOPS);
      calls += 1;
      if (calls === 1) return PASS;
      if (stop === "throw") throw new Error(STOPS);
      return { outcome: "non-result", kind: "provider", reason: "connection lost" };
    });
    const request = s.compare("g-continue", { solves: 4 });
    await expect(checkpoint(request)).rejects.toThrow(STOPS);
    expect(countedStarts(request, first).map(({ under }) => under.harness)).toEqual([s.old]);
    expect(calls).toBe(stop === "throw" ? 2 : 3);
    stopping = false;
    expect(await checkpoint(request)).toMatchObject({ short: [] });
    expectMirrored(request);
  });

  it("never fills missing candidate solves out of mirrored order on screen expansion or resume after candidate exhaustion", async () => {
    const s = await setup([], (version, side, nth) => {
      if (version === "s1" && side === "fresh" && nth < 2) {
        return { outcome: "non-result", kind: "provider", reason: "WebSocket closed 1000" };
      }
      return PASS;
    });
    const extra = ["s6", "s7", "s8", "s9"];
    admitTasks(s.log, extra);
    const allTasks = [...HELD, ...extra];
    const screened = await checkpoint(s.paired("g-screen-mirror", { tasks: allTasks, screen: 4, solves: 2 }));
    expect(screened.short).toContain("s1");
    expect(screened.versions).not.toContain("s1");
    expect(
      countedStarts(s.paired("g-screen-mirror", { tasks: allTasks, solves: 2 }), "s1").map(
        ({ under }) => under.harness,
      ),
    ).toEqual([s.old, s.old]);

    const second = draw(HELD, HELD.length, "g-resume-mirror")[1] ?? "";
    let failOnce = true;
    const resumed = await setup([], (version, side, nth) => {
      if (version === second && side === "fresh" && failOnce) {
        return { outcome: "non-result", kind: "provider", reason: "WebSocket closed 1000" };
      }
      if (version === second && nth === 1 && failOnce) throw new Error(STOPS);
      return PASS;
    });
    const req = resumed.paired("g-resume-mirror", { solves: 2 });
    await expect(checkpoint(req)).rejects.toThrow(STOPS);
    failOnce = false;
    const after = await checkpoint(req);
    expect(after.short).toContain(second);
    expect(after.versions).not.toContain(second);
    expect(countedStarts(req, second).map(({ under }) => under.harness)).toEqual([resumed.old, resumed.old]);

    const extra12 = Array.from({ length: 8 }, (_, idx) => `m-${String(idx + 1)}`);
    const tasks12 = [...HELD, ...extra12];
    const wins6 = new Set(tasks12.slice(0, 6));
    const stage2 = tasks12.slice(8);
    for (const target of stage2) {
      let seen = 0;
      let resumedRun = false;
      const s2 = await setup([], (version, side) => {
        if (version === target && !resumedRun) {
          seen += 1;
          if (seen === 2) throw new Error(STOPS);
        }
        if (wins6.has(version)) return side === "old" ? LATE : PASS;
        if (version === target) return side === "fresh" ? LATE : PASS;
        return PASS;
      });
      admitTasks(s2.log, extra12);
      const s2Req = s2.paired(`g-s2-resume-${target}`, { tasks: tasks12, screen: 8, solves: 2, level: 0.02 });
      await expect(checkpoint(s2Req)).rejects.toThrow(STOPS);
      resumedRun = true;
      const done = await checkpoint({ ...s2Req, tasks: tasks12.toReversed() });
      expect(done.versions).toEqual(tasks12);
      expect(done.short).toEqual([]);
      expect(done.reading).toBe(NO_STEP);
      expect(done.scored).toMatchObject({ wins: 6, losses: 1, ties: 5 });
      const order = countedStarts(s2Req, target).map(({ under }) => under.harness);
      expect([
        [s2.old, s2Req.fresh.digest, s2Req.fresh.digest, s2.old],
        [s2Req.fresh.digest, s2.old, s2.old, s2Req.fresh.digest],
      ]).toContainEqual(order);
    }
  });
});

describe("a round", () => {
  it("runs the session, then solves the reference and the new harness in turn on every task, and reports what it compared", async () => {
    const s = await setup([edit, finish], step);
    const report = await s.built();
    expect(report.fresh).not.toBe(s.old);
    const tested = { wins: 4, losses: 0, ties: 0, p: 0.0625 };
    const began = read(s.log).findIndex(({ kind }) => kind === COMPARISON_STARTED);
    expect(s.of(COMPARISON_REPORTED)).toEqual([
      {
        session: "b-1",
        tasks: 4,
        solves: 2,
        level: 0.1,
        setting: s.request.setting,
        broken: null,
        reviewFaults: [],
        old: s.old,
        fresh: report.fresh,
        starter: s.starter.digest,
        scored: {
          ...tested,
          differences: [1000, 1000, 1000, 1000],
          unsolved: 0,
          detectable: 0.95,
          falseRate: 1 / 16,
        },
        frontier: { ...tested, tasks: HELD, aside: [], differences: [1000, 1000, 1000, 1000], of: HELD },
        retained: "unmeasured",
        families: {
          f1: { frontier: { wins: 2, losses: 0, ties: 0 } },
          f2: { frontier: { wins: 2, losses: 0, ties: 0 } },
        },
        overlap: null,
        valid: { old: [4, 0, 0], fresh: [0, 0, 4], informative: { old: 0, fresh: 0 } },
        billed: { old: BILLED, fresh: BILLED },
        noise: objectWith({ wins: 0, losses: 0, ties: 4, flips: 0 }),
        counted: null,
        objective: null,
        points: { validity: 4000, objective: 0 },
        carried: { validity: [4, 0], code: [0, 0], judge: [0, 0] },
        turns: Object.fromEntries(HELD.map((task) => [task, { old: null, fresh: 10 }])),
        versions: HELD,
        disputed: [],
        aside: [],
        short: [],
        flagged: [],
        withdrawn: [],
        capped: false,
        reading: "step",
        settled: "unsettled",
      },
    ]);
    expect(s.asked.map(({ side }) => side)).toEqual(copies(2, MIRRORED).flat());
    const runs = Array.from({ length: 4 }, (_, at) => s.asked.slice(4 * at, 4 * at + 4));
    expect(runs.every((run) => run.every(({ version }) => version === run[0]?.version))).toBe(true);
    expect(new Set(runs.map((run) => run[0]?.version))).toEqual(new Set(HELD));
    expect(s.asked.some(({ side }) => side === "starter")).toBe(false);
    expect(s.of("build.started")[0]).toMatchObject({ tasks: ["p1"] });
    expect(s.of(COMPARISON_STARTED)).toEqual([
      {
        session: "b-1",
        old: s.old,
        fresh: report.fresh,
        starter: s.starter.digest,
        setting: s.request.setting,
        solves: 2,
        level: 0.1,
        defects: 3,
        cap: null,
        tasks: HELD,
      },
    ]);
    const kinds = read(s.log).map(({ kind }) => kind);
    expect(began).toBeGreaterThan(kinds.indexOf("build.finished"));
    expect(kinds.slice(began).filter((kind) => kind === "solve.started")).toHaveLength(16);
    expect(latestBuilt(read(s.log))).toBe(report.fresh);
    expect(stopRule(read(s.log))).toEqual({ sinceStep: 0, stop: false });
    expect(HELD.map((version) => taskStates(read(s.log)).get(version))).toEqual(copies(4, "held"));
    expect(await s.built()).toEqual(report);
    expect(s.sessions()).toBe(1);
    expect(s.asked).toHaveLength(16);
    expect(s.of(COMPARISON_REPORTED)).toHaveLength(1);
  });

  it("runs the plan's first round: the Builder forks the starter, and its harness is compared with the starter", async () => {
    const s = await setup([edit, finish], (version, side, nth) => {
      if (side !== "starter") return { ending: PASS, turns: 5 };
      if (version === "s4") return { ending: PASS, turns: nth === 0 ? 5 : 11 };
      return version === "s3" && nth === 0 ? { ending: PASS, turns: 11 } : LATE;
    });
    const report = await s.built("b-1", { old: s.starter }, s.starter.dir);
    expect(report).toMatchObject({
      old: s.starter.digest,
      starter: s.starter.digest,
      scored: { wins: 3, losses: 0, ties: 1, p: 0.125 },
      valid: { old: [2, 1, 1], fresh: [0, 0, 4] },
      reading: NO_STEP,
    });
    expect(s.of("build.started")[0]).toMatchObject({ parent: s.starter.digest });
    expect(s.asked).toHaveLength(16);
    expect(s.asked.every(({ side }) => side !== "old")).toBe(true);
    expect(stopRule(read(s.log))).toEqual({ sinceStep: 0, stop: false });
    await expect(checkpoint(s.compare("aa", { fresh: { dir: s.parent, digest: s.old } }))).rejects.toThrow(
      "a comparison sets two harnesses against each other, and both sides are",
    );
  });

  it("writes the operator's prediction with the terms, before the first solve, and keeps it", async () => {
    const s = await setup([], step);
    const prediction = "no step: the starter is valid on most of these at this budget";
    const report = await checkpoint(s.compare("g0", { prediction }));
    const events = read(s.log);
    const began = events.findIndex(({ kind }) => kind === COMPARISON_STARTED);
    expect(events[began]?.data.prediction).toBe(prediction);
    expect(began).toBeLessThan(events.findIndex(({ kind }) => kind === "solve.started"));
    expect(predicted(events, "g0")).toBe(prediction);
    const plain = await checkpoint(s.compare("g1"));
    expect(report.reading).toBe(plain.reading);
    expect(predicted(read(s.log), "g1")).toBeNull();
    expect(s.of(COMPARISON_STARTED)[1]).not.toHaveProperty("prediction");
  });

  it("reports a task short when its solves end in nothing countable, and tallies the rest", async () => {
    for (const lost of ["fresh", "old"]) {
      const { s, report } = await compared((version, side, nth, digest) =>
        version === "s4" && side === lost
          ? { outcome: "non-result", kind: "sandbox-crash", reason: "x" }
          : step(version, side, nth, digest),
      );
      expect(report).toMatchObject({
        scored: { wins: 3, losses: 0 },
        versions: ["s1", "s2", "s3"],
        short: ["s4"],
        reading: NO_STEP,
      });
      const asked = (which: string) =>
        s.asked.filter(({ version, side }) => version === "s4" && side === which).length;
      expect(asked(lost)).toBe(1);
      if (lost === "fresh") expect(asked("old")).toBe(2);
    }
  });

  it("sets every rejection aside where no reviewer is seated, which reads not scored and is no test that found no gain, and reads it once a person has labelled them", async () => {
    const s = await setup([edit, finish], rejecting);
    const report = await s.built();
    expect(report).toMatchObject({
      scored: { wins: 0, losses: 0, ties: 0, p: 1 },
      counted: { wins: 4, losses: 0, p: 0.0625 },
      versions: [],
      aside: HELD,
      reading: NOT_SCORED,
    });
    expect(s.asked).toHaveLength(16);
    expect(s.of(COMPARISON_REPORTED)[0]).toMatchObject({ tasks: 4, reading: NOT_SCORED, reviewFaults: [] });
    expect(stopRule(read(s.log))).toMatchObject({ sinceStep: 0 });
    const asked = toLabel(read(s.log), "b-1");
    expect(asked.aside).toHaveLength(8);
    expect(asked.others).toEqual([]);
    const settled = settleReading(
      s.log,
      "b-1",
      new Map(asked.aside.map((solve) => [solve, "solver-fail"] as const)),
    );
    expect(settled).toMatchObject({
      scored: { wins: 4, losses: 0 },
      counted: null,
      versions: HELD,
      aside: [],
      reading: "step",
      settled: { labelled: 8, defects: 0, disputed: [], restored: HELD },
    });
    expect(s.asked).toHaveLength(16);
    const fresh = { dir: join(s.request.session.states, settled.fresh ?? ""), digest: settled.fresh ?? "" };
    expect(await checkpoint(s.compare("g5", { old: s.starter, fresh }))).toMatchObject({
      scored: { wins: 4, losses: 0 },
      reading: "step",
    });
  });

  it("compares nothing a killed or a crashed session froze", async () => {
    const s = await setup([edit, finish], step);
    const killed = new AbortController();
    killed.abort();
    await expect(s.built("b-1", { kill: killed.signal })).rejects.toThrow(
      "session b-1 was killed, so what it froze is not compared",
    );
    await expect(s.built()).rejects.toThrow("session b-1 was killed");
    expect(s.sessions()).toBe(1);
    expect(s.asked).toEqual([]);
    const failed = fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" });
    const crashed = await setup([edit, failed], step);
    await expect(crashed.built()).rejects.toThrow("session b-1 crashed, so what it froze is not compared");
    expect(crashed.asked).toEqual([]);
    expect(crashed.of(COMPARISON_REPORTED)).toEqual([]);
  });

  it("calls two valid answers even, counts a solver's flag as its side's fail, and reports the turns of each valid answer in no test", async () => {
    {
      const { s, report } = await compared((version) => (version === "s1" ? LATE : PASS));
      expect(report).toMatchObject({
        scored: { wins: 0, losses: 0, ties: 4, p: 1, unsolved: 1 },
        reading: NO_STEP,
      });
      expect(s.asked).toHaveLength(16);
    }
    {
      const FLAG: Ending = { outcome: "flagged", reason: "the task is malformed" };
      const against =
        (s1: Ending): Table =>
        (version, side) => {
          if (version === "s1") return side === "fresh" ? s1 : PASS;
          return side === "fresh" ? PASS : LATE;
        };
      const { report: lost } = await compared(against(LATE));
      expect(lost).toMatchObject({
        scored: { wins: 3, losses: 1 },
        carried: { validity: [3, 1], code: [0, 0], judge: [0, 0] },
        short: [],
        flagged: [],
      });
      expect((await compared(against(LATE), { tasks: ["s1"] })).report.carried).toEqual({
        validity: [0, 1],
        code: [0, 0],
        judge: [0, 0],
      });
      expect((await compared(against(FLAG))).report).toMatchObject({
        scored: lost.scored,
        versions: lost.versions,
        short: [],
        flagged: ["s1"],
      });
      const both = await compared((version, side) =>
        version === "s1" ? FLAG : side === "fresh" ? PASS : LATE,
      );
      expect(both.report).toMatchObject({
        scored: { wins: 3, losses: 0, ties: 1 },
        carried: { validity: [3, 0], code: [0, 0], judge: [0, 0] },
        flagged: ["s1"],
      });
    }
    {
      const run = async (fast: number) =>
        (
          await compared((version, side) =>
            version === "s1" ? LATE : { ending: PASS, turns: side === "fresh" ? fast : 12 },
          )
        ).report;
      const [quick, slow] = [await run(4), await run(20)];
      const tested = ({ scored, frontier, noise, reading }: typeof quick) => ({
        scored,
        frontier,
        noise,
        reading,
      });
      expect(tested(quick)).toEqual(tested(slow));
      expect(quick.turns).toMatchObject({ s1: { old: null, fresh: null }, s2: { old: 12, fresh: 4 } });
      expect(slow.turns).toMatchObject({ s2: { old: 12, fresh: 20 } });
    }
  });

  it("scores two valid answers by the objective, and reports the points of each measure", async () => {
    const mass = (version: string, side: Side): number =>
      (side === "fresh" ? { s2: 8, s3: 9, s4: 10 + 1e-10 }[version] : 10) ?? 10;
    const objective = { direction: "lower" } as const;
    const { s, report } = await compared(
      (version, side) => (version === "s1" ? LATE : { ending: PASS, objective: mass(version, side) }),
      { objective },
    );
    const gained = Math.round(1000 * (0.2 + 0.1));
    expect(report).toMatchObject({
      scored: { wins: 2, losses: 0, ties: 2, p: 0.25, unsolved: 1 },
      objective,
      points: { validity: 0, objective: gained },
      carried: { validity: [0, 0], code: [2, 0], judge: [0, 0] },
      reading: NO_STEP,
    });
    expect(s.of(COMPARISON_STARTED)[0]).toMatchObject({ objective });
  });

  it("solves both harnesses afresh at every comparison, to the same reading at four solves side by side", async () => {
    {
      const { s, report } = await compared((version, side, nth) =>
        version === "s1" && side === "old" && nth >= 2 ? LATE : PASS,
      );
      expect(report).toMatchObject({ scored: { wins: 0, ties: 4 } });
      const two = await checkpoint(s.paired("g-2"));
      expect(two).toMatchObject({ scored: { wins: 1, losses: 0, ties: 3 }, reading: NO_STEP });
      expect(s.asked).toHaveLength(32);
      expect(s.asked.slice(16).filter(({ side }) => side === "old")).toHaveLength(8);
      expect(await checkpoint(s.paired("g-2"))).toEqual(two);
      expect(s.asked).toHaveLength(32);
    }
    {
      const { s, report } = await compared(step, { concurrency: 4 });
      expect(report).toMatchObject({ scored: { wins: 4, losses: 0, ties: 0 }, short: [], reading: "step" });
      expect(s.asked).toHaveLength(16);
      expect(s.solved()).toHaveLength(16);
    }
  });

  it("refuses an unfinished comparison under a Bun-only changed setting before another solve or append", async () => {
    let left = 10;
    const s = await setup([], (version, side, nth, digest) => {
      left -= 1;
      if (left === 0) throw new Error(STOPS);
      return step(version, side, nth, digest);
    });
    await expect(checkpoint(s.paired("g0"))).rejects.toThrow(STOPS);
    const before = readFileSync(s.log, "utf8");
    const solves = s.asked.length;
    s.code.bun = "0.0.1";
    await expect(checkpoint(s.paired("g0"))).rejects.toThrow("other terms (setting)");
    expect(readFileSync(s.log, "utf8")).toBe(before);
    expect(s.asked).toHaveLength(solves);
  });

  it("does not compare what a session froze that broke off or never ended", () => {
    const event = (kind: EventKind, data: JsonObject): LogEvent => ({
      at: "2026-10-09T00:00:00.000Z",
      kind,
      data,
    });
    const started = event("build.started", { session: "b-1" });
    const finished = (ended: string) => event("build.finished", { session: "b-1", ended });
    const said = [[], [started], [started, finished("killed")], [started, finished("done")]].map(
      (events) => spent(events, "b-1") === null,
    );
    expect(said).toEqual([true, false, false, true]);
    expect(spent([started], "b-2")).toBeNull();
  });

  it("goes on from its log with the tasks and the terms it began with: no second session, only the solves it lacks, and other terms refused under its id", async () => {
    const stopping = (): Table => {
      let left = 10;
      return (version, side, nth, digest) => {
        left -= 1;
        if (left === 0) throw new Error(STOPS);
        return step(version, side, nth, digest);
      };
    };
    const s = await setup([edit, finish], stopping());
    await expect(s.built()).rejects.toThrow(STOPS);
    expect(s.of(COMPARISON_REPORTED)).toEqual([]);
    expect(spent(read(s.log), "b-1")).toBeNull();
    expect(s.asked).toHaveLength(10);
    await expect(s.built("b-1", { solves: 3 })).rejects.toThrow(
      "comparison b-1 began on other terms (solves), and its solves so far were made for those",
    );
    for (const [term, more] of [
      ["cap", { cap: { dollars: 500, reserve: 10 } }],
      ["level", { level: 0.05 }],
      ["objective", { objective: { direction: "lower" } }],
      ["prediction", { prediction: "a step, 4 to 0" }],
    ] as const) {
      await expect(s.built("b-1", more)).rejects.toThrow(`other terms (${term})`);
    }
    const t = await setup([], stopping());
    const begun = { objective: { direction: "lower" }, prediction: "a step" } as const;
    await expect(checkpoint(t.paired("g0", begun))).rejects.toThrow(STOPS);
    await expect(checkpoint(t.paired("g0"))).rejects.toThrow("other terms (objective, prediction)");
    const report = await s.built("b-1", { tasks: [...HELD, "s5"] });
    expect(report).toMatchObject({ versions: HELD, scored: { wins: 4 }, reading: "step" });
    expect(s.asked.some(({ version }) => version === "s5")).toBe(false);
    expect(s.asked.slice(10)).toHaveLength(7);
    expect(s.sessions()).toBe(1);
    expect(s.of("build.started")).toHaveLength(1);
    expect(s.of(COMPARISON_STARTED)).toHaveLength(1);
    expect(s.of(COMPARISON_REPORTED)[0]).toMatchObject({ tasks: 4 });
  });

  it("restores a reference dispute after a cut between the check failure and its disposition", async () => {
    let first = true;
    const s = await setup([], () =>
      first ? { outcome: "non-result", kind: "check", reason: "check failed" } : PASS,
    );
    const request = s.paired("g0");
    await expect(
      checkpoint({
        ...request,
        solve: async (...args) => {
          await request.solve(...args);
          throw new Error(STOPS);
        },
      }),
    ).rejects.toThrow(STOPS);
    first = false;
    const task = s.asked[0]?.version ?? "";
    expect((await checkpoint(request)).disputed).toEqual([task]);
    expect(s.asked.filter(({ version }) => version === task)).toHaveLength(1);
  });

  it("retains candidate check failures against the defect limit on resume", async () => {
    const seen = new Set<string>();
    let interrupted = false;
    const s = await setup([], (version, side) => {
      if (seen.size === 1 && !seen.has(version) && !interrupted) {
        interrupted = true;
        throw new Error(STOPS);
      }
      if (side === "old") return PASS;
      seen.add(version);
      return { outcome: "non-result", kind: "check", reason: "check failed" };
    });
    const request = s.paired("g0", { defects: 1 });
    await expect(checkpoint(request)).rejects.toThrow(STOPS);
    const stopped = await checkpoint(request);
    expect(seen.size).toBe(2);
    expect(settleReading(s.log, "g0", new Map())).toMatchObject({ reading: stopped.reading, aside: [] });
    expect(s.of(TASK_STATE).filter(({ state }) => state === "disputed")).toEqual([]);
  });

  it("sets a task aside on a rejection not ruled a true fail, and leaves out one whose check could not run", async () => {
    const s = await setup([], (version, side, nth, digest) => {
      if (version === "s2" && side === "fresh") {
        return { outcome: "non-result", kind: "check", reason: "check-9: threw" };
      }
      if (version === "s4" && side === "old") return LATE;
      return rejecting(version, side, nth, digest);
    });
    const refereed: string[] = [];
    const ruled = referee(s.log, { s1: "check-defect" });
    const failedOnce = new Set<string>();
    const reading = async (solve: string, version: string): Promise<AuditFinding> => {
      refereed.push(version);
      if (version === "s3" && !failedOnce.has(solve)) {
        failedOnce.add(solve);
        throw new Error("the reader failed");
      }
      return await ruled(solve, version);
    };
    const report = await checkpoint(s.paired("g0", { auditor: reading }));
    expect(report).toMatchObject({
      scored: { wins: 2, losses: 0, p: 0.25 },
      counted: { wins: 3, losses: 0, p: 0.125 },
      versions: ["s3", "s4"],
      disputed: [],
      short: ["s2"],
      aside: ["s1"],
      reading: NO_STEP,
    });
    expect(taskSets(read(s.log)).held).toEqual([...HELD, "s5"]);
    expect(s.of(TASK_STATE).filter(({ state }) => state === "disputed")).toEqual([]);
    const disputed = s.asked.filter(({ version }) => version === "s2");
    expect(disputed.filter(({ side }) => side === "fresh")).toHaveLength(1);
    expect(disputed.filter(({ side }) => side === "old")).toHaveLength(2);
    expect(refereed.filter((version) => version !== "s2").toSorted()).toEqual([
      "s1",
      "s1",
      "s3",
      "s3",
      "s3",
      "s3",
    ]);
    expect(refereed.filter((version) => version === "s2")).toHaveLength(2);
    expect(s.of(COMPARISON_REPORTED)[0]?.reviewFaults).toHaveLength(2);
  });

  it("disputes a task for good where its own check could not run on the reference's answer", async () => {
    const s = await setup([], (version, side, nth, digest) =>
      version === "s2" && side === "old"
        ? { outcome: "non-result", kind: "check", reason: "check-9: threw" }
        : rejecting(version, side, nth, digest),
    );
    const report = await checkpoint(s.paired("g0", { auditor: referee(s.log, {}) }));
    expect(report).toMatchObject({ disputed: ["s2"], short: [] });
    expect(taskSets(read(s.log)).held).toEqual(["s1", "s3", "s4", "s5"]);
    expect(s.of(TASK_STATE).filter(({ state }) => state === "disputed")).toMatchObject([
      { version: "s2", reason: "its own check could not run on an answer" },
    ]);
    expect(s.asked.filter(({ version, side }) => version === "s2" && side === "old")).toHaveLength(1);
  });

  it("puts a rejection the Referee gave no answer on to it again, and stops before the report while one has none", async () => {
    const silent =
      (log: string) =>
      async (solve: string): Promise<AuditFinding> => {
        append(log, "referee.finding", { solve, ruling: null, error: "the session limit is reached" });
        return { ruling: null, check: null, rule: null, field: null, reason: "r", probes: [] };
      };
    const s = await setup([], rejecting);
    const asked = new Set<string>();
    const once = async (solve: string, version: string): Promise<AuditFinding> => {
      if (asked.has(solve)) return await referee(s.log)(solve, version);
      asked.add(solve);
      return await silent(s.log)(solve);
    };
    expect(await checkpoint(s.paired("g0", { auditor: once }))).toMatchObject({
      scored: { wins: 4, losses: 0 },
      aside: [],
      versions: HELD,
    });
    expect(asked.size).toBe(8);
    const t = await setup([], rejecting);
    let heldBack: string | null = null;
    const leaveOne = async (solve: string, version: string): Promise<AuditFinding> => {
      heldBack ??= solve;
      return solve === heldBack ? await silent(t.log)(solve) : await referee(t.log)(solve, version);
    };
    await expect(checkpoint(t.paired("g0", { auditor: leaveOne }))).rejects.toThrow(
      "put to the Referee again (the session limit is reached)",
    );
    expect(t.of(COMPARISON_REPORTED)).toEqual([]);
    expect(await checkpoint(t.paired("g0", { auditor: referee(t.log) }))).toMatchObject({
      scored: { wins: 4, losses: 0 },
      aside: [],
    });
  });

  describe("settled on a person's labels", () => {
    let first: Awaited<ReturnType<typeof setup>>;
    let report: Awaited<ReturnType<typeof checkpoint>>;
    let asked: ReturnType<typeof toLabel>;
    beforeAll(async () => {
      first = await setup([edit, finish], rejecting);
      report = await first.built("b-1", { auditor: referee(first.log, { s1: "check-defect" }) });
      asked = toLabel(read(first.log), "b-1");
    });
    const ruledOn = async () => setup([again, finish], rejecting, first.log);
    const labelled = (solves: readonly string[], label: Ruling) =>
      new Map(solves.map((solve) => [solve, label] as const));
    const passes = (log: string, label: PassLabel) =>
      new Map(passesIn(read(log), "b-1").map((solve) => [solve, label] as const));

    it("asks a person to label what the Referee set aside, and a label stands over a ruling", async () => {
      expect(report).toMatchObject({
        scored: { wins: 3, losses: 0, p: 0.125 },
        counted: { wins: 4, losses: 0 },
        versions: ["s2", "s3", "s4"],
        aside: ["s1"],
        reading: NO_STEP,
        settled: "unsettled",
      });
      expect(asked.aside).toHaveLength(2);
      expect(asked.others).toHaveLength(6);

      const defect = await ruledOn();
      expect(() => settleReading(defect.log, "b-1", labelled(["r-0-0"], "solver-fail"))).toThrow(
        "is no rejected answer",
      );
      expect(() =>
        settleReading(defect.log, "b-1", new Map(), new Map([[asked.aside[0] ?? "", "sound"]])),
      ).toThrow("is no answer that passed in comparison b-1");
      const settled = settleReading(defect.log, "b-1", labelled(asked.aside, "check-defect"));
      expect(settled).toMatchObject({
        scored: { wins: 3, losses: 0, p: 0.125 },
        versions: ["s2", "s3", "s4"],
        disputed: ["s1"],
        aside: [],
        counted: null,
        reading: NO_STEP,
        settled: { labelled: 2, defects: 2, disputed: ["s1"], restored: [] },
      });
      expect(taskStates(read(defect.log)).get("s1")).toBe("disputed");
      expect(defect.of(COMPARISON_REPORTED)).toHaveLength(2);
      expect(defect.of(COMPARISON_REPORTED)[1]).toMatchObject({ tasks: 4, solves: 2, level: 0.1 });
      expect(await checkpoint(defect.paired("b-1"))).toEqual(settled);
      expect(defect.sessions()).toBe(0);
      expect(settled.settled).toMatchObject({
        labels: Object.fromEntries(labelled(asked.aside, "check-defect")),
        passes: {},
      });
      expect(settleReading(defect.log, "b-1", labelled(asked.aside, "check-defect"))).toEqual(settled);
      expect(() => settleReading(defect.log, "b-1", labelled(asked.aside, "solver-fail"))).toThrow(
        "comparison b-1 is settled already, and these labels are not the ones it was settled on",
      );
      expect(() => settleReading(defect.log, "b-1", new Map())).toThrow("is settled already");
      const [one = ""] = asked.aside;
      const oneMoved = new Map([...labelled(asked.aside, "check-defect"), [one, "solver-fail"] as const]);
      expect(() => settleReading(defect.log, "b-1", oneMoved)).toThrow(`(${one})`);
      expect(defect.of(COMPARISON_REPORTED)).toHaveLength(2);
      expect(stopRule(read(defect.log))).toMatchObject({ sinceStep: 0 });

      const earned = await ruledOn();
      await checkpoint(earned.compare("g-2"));
      append(earned.log, TASK_STATE, { version: "s4", state: "released" });
      expect(settleReading(earned.log, "b-1", labelled(asked.aside, "solver-fail"))).toMatchObject({
        scored: { wins: 4, losses: 0 },
        versions: HELD,
        disputed: [],
        aside: [],
        reading: "step",
        settled: { labelled: 2, defects: 0, disputed: [], restored: ["s1"] },
      });
      expect(taskStates(read(earned.log)).get("s1")).toBe("held");

      const over = await ruledOn();
      const [other = ""] = asked.others;
      const labels = new Map<string, Ruling>([
        ...labelled(asked.aside, "solver-fail"),
        [other, "check-defect"],
      ]);
      const gone = ranUnder(read(over.log)).find(({ id }) => id === other)?.under.task ?? "";
      expect(["s2", "s3", "s4"]).toContain(gone);
      expect(settleReading(over.log, "b-1", labels)).toMatchObject({
        scored: { wins: 3, losses: 0 },
        versions: HELD.filter((version) => version !== gone),
        disputed: [gone],
        settled: { labelled: 3, defects: 1, disputed: [gone], restored: ["s1"] },
      });

      const refused = await ruledOn();
      append(refused.log, TASK_STATE, { version: "s1", state: "refused" });
      expect(settleReading(refused.log, "b-1", labelled(asked.aside, "check-defect"))).toMatchObject({
        versions: ["s2", "s3", "s4"],
        aside: ["s1"],
        disputed: [],
        settled: { labelled: 2, defects: 2, disputed: [] },
      });
      expect(taskStates(read(refused.log)).get("s1")).toBe("refused");
    });

    it.each([
      [
        "one rejection earned and one pass wrong",
        "one",
        "wrong-one",
        { scored: { wins: 3, losses: 0 }, aside: ["s1"], settled: { labelled: 1, defects: 0, restored: [] } },
      ],
      ["every pass wrong", "none", "wrong", { scored: { wins: 0, losses: 0, ties: 3 }, reading: NO_STEP }],
      ["every pass sound", "none", "sound", { scored: { wins: 3, losses: 0 } }],
      [
        "both rejections unclear",
        "unclear",
        "none",
        {
          scored: { wins: 3 },
          aside: ["s1"],
          disputed: [],
          settled: { labelled: 2, defects: 0, restored: [] },
        },
      ],
    ] as const)("settles %s", async (_case, rejections, verdicts, expected) => {
      const { log } = await ruledOn();
      const [one = ""] = asked.aside;
      const [valid = ""] = passesIn(read(log), "b-1");
      const given = {
        one: labelled([one], "solver-fail"),
        none: new Map<string, Ruling>(),
        unclear: labelled(asked.aside, "unclear"),
      }[rejections];
      const judged = {
        "wrong-one": new Map<string, PassLabel>([[valid, "wrong"]]),
        wrong: passes(log, "wrong"),
        sound: passes(log, "sound"),
        none: new Map<string, PassLabel>(),
      }[verdicts];
      const settled = settleReading(log, "b-1", given, judged);
      expect(settled).toMatchObject(expected);
      expect(settled.settled).toMatchObject({ passes: Object.fromEntries(judged) });
    });

    it("reads a settled comparison again with its labels in place of the verdicts they overturn", async () => {
      const swappedOn = async (
        labels: ReadonlyMap<string, Ruling>,
        judged?: (log: string) => Map<string, PassLabel>,
      ) => {
        const { log } = await ruledOn();
        expect(swapped(read(log), "b-1")).toBeNull();
        settleReading(log, "b-1", labels, judged?.(log));
        return swapped(read(log), "b-1");
      };
      expect(await swappedOn(labelled(asked.aside, "solver-fail"))).toMatchObject({
        decided: NO_STEP,
        swapped: "step",
        scored: { wins: 4, losses: 0 },
      });
      expect(
        await swappedOn(labelled([...asked.aside, ...asked.others], "check-defect"), (log) =>
          passes(log, "wrong"),
        ),
      ).toMatchObject({ decided: NO_STEP, swapped: NO_STEP, scored: { wins: 0, losses: 4, ties: 0 } });
    });
  });

  it("draws every rejection ruled a true fail into the packet, where a label stands over it", async () => {
    const s = await setup([], rejecting);
    const report = await checkpoint(s.paired("g0", { auditor: referee(s.log) }));
    expect(report).toMatchObject({ aside: [], scored: { wins: 4 } });
    expect(toLabel(read(s.log), "g0").aside).toEqual([]);
    const [one = ""] = toLabel(read(s.log), "g0").others;
    const task = ranUnder(read(s.log)).find(({ id }) => id === one)?.under.task;
    expect(settleReading(s.log, "g0", new Map([[one, "check-defect"]]))).toMatchObject({
      disputed: [task],
      settled: { labelled: 1, defects: 1 },
    });
  });

  it("stops, to go on from its log, when no solve of three tasks in a row ran: a provider that answers none, or a wall that refuses every solve", async () => {
    {
      let left = 5;
      const s = await setup([edit, finish], (version, side, nth, digest) => {
        left -= 1;
        return left < 0 ? LIMITED : step(version, side, nth, digest);
      });
      await expect(s.built()).rejects.toThrow(
        "no solve of 3 tasks in a row ran, so the comparison stops: You've hit your session limit",
      );
      expect(s.of(COMPARISON_REPORTED)).toEqual([]);
      expect(stoppedAtFirst(s.asked)).toBe(true);
      expect(new Set(s.asked.map(({ version }) => version)).size).toBe(4);
      left = 99;
      const report = await s.built();
      expect(report).toMatchObject({ scored: { wins: 4, losses: 0 }, short: [], reading: "step" });
      expect(s.sessions()).toBe(1);

      const cut: Ending = { outcome: "non-result", kind: "provider", reason: "WebSocket closed 1000" };
      const worked = await compared((version, side, nth, digest) =>
        side === "fresh" ? cut : step(version, side, nth, digest),
      );
      expect(worked.report).toMatchObject({ short: HELD, versions: [], reading: NOT_SCORED });
      const moved: Ending = { outcome: "non-result", kind: "moved-files", reason: SESSION_LIMIT };
      expect((await compared(() => moved)).report).toMatchObject({ short: HELD, reading: NOT_SCORED });
    }
    {
      const unwalled: Ending = {
        outcome: "non-result",
        kind: "sandbox-crash",
        reason: "the wall does not hold on this host, so a solve is not started",
      };
      const s = await setup([], () => unwalled);
      await expect(checkpoint(s.paired("g0"))).rejects.toThrow(
        "no solve of 3 tasks in a row ran, so the comparison stops: the wall does not hold on this host",
      );
      expect(s.of(COMPARISON_REPORTED)).toEqual([]);
      expect(stoppedAtFirst(s.asked)).toBe(true);
      expect(new Set(s.asked.map(({ version }) => version)).size).toBe(3);
      expect(s.asked).toHaveLength(4);
    }
  });

  it("stops short of three silent tasks where the provider answered and then wrote nothing to the last solve, and reports a task alone silent from the start", async () => {
    let left = 12;
    const s = await setup([], (version, side, nth, digest) => {
      left -= 1;
      return left < 0 ? LIMITED : step(version, side, nth, digest);
    });
    await expect(checkpoint(s.paired("g0"))).rejects.toThrow("then wrote nothing for its last 1 task");
    expect(s.of(COMPARISON_REPORTED)).toEqual([]);
    expect(await checkpoint(s.paired("g0"))).toMatchObject({ short: [expect.any(String)] });
    let ran = 0;
    const crashed = await compared((version, side, nth, digest) => {
      ran += 1;
      return ran > 12
        ? { outcome: "non-result", kind: "sandbox-crash", reason: "the wall went" }
        : step(version, side, nth, digest);
    });
    expect(crashed.report).toMatchObject({ short: [expect.any(String)] });
    let calls = 0;
    let limited = true;
    const back = await setup([], (version, side, nth, digest) => {
      calls += 1;
      return calls > 12 && limited ? LIMITED : step(version, side, nth, digest);
    });
    await expect(checkpoint(back.paired("g0"))).rejects.toThrow("then wrote nothing");
    limited = false;
    expect(await checkpoint(back.paired("g0"))).toMatchObject({ short: [], scored: { wins: 4, losses: 0 } });
    limited = true;
    expect(await checkpoint(back.paired("g1", { tasks: ["s1"] }))).toMatchObject({ short: ["s1"] });
    let seen = 0;
    const stopped = await setup([], (version, side, nth, digest) => {
      seen += 1;
      if (seen === 13) throw new Error(STOPS);
      return seen > 13 ? LIMITED : step(version, side, nth, digest);
    });
    await expect(checkpoint(stopped.paired("g0"))).rejects.toThrow(STOPS);
    await expect(checkpoint(stopped.paired("g0"))).rejects.toThrow("then wrote nothing for its last 1 task");
  });

  it("stops a comparison at the first refusal no retry clears", async () => {
    for (const reason of [
      "Claude Code: Your organization has disabled Claude subscription access for Claude Code",
      "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.",
    ]) {
      const permanent: Ending = { outcome: "non-result", kind: "provider", reason };
      let calls = 0;
      const s = await setup([], (version, side, nth, digest) => {
        calls += 1;
        return calls > 2 ? permanent : step(version, side, nth, digest);
      });
      await expect(checkpoint(s.paired("g0"))).rejects.toThrow("no retry clears");
      expect(calls).toBe(3);
    }
  });

  it("enforces the campaign's total opening budget beside the comparison's own cap", async () => {
    for (const [dollars, concurrency, solves] of [
      [5, 1, 0],
      [15, 1, 5],
      [15, 4, 5],
    ] as const) {
      const s = await setup([], step);
      append(s.log, "campaign.opened", { budget: { dollars, reserve: 3 } });
      append(s.log, "exam.started", { session: "x-1" });
      append(s.log, "exam.turn", { session: "x-1", turn: 1, usage: { cost: { total: 4 } } });
      const report = await checkpoint(s.paired("g0", { cap: { dollars: 100, reserve: 2 }, concurrency }));
      expect(report).toMatchObject({ reading: "not-scored", capped: true });
      expect(s.asked).toHaveLength(solves);
    }
    const unpaid = await setup([], () => {
      throw new BudgetExhausted();
    });
    expect(await checkpoint(unpaid.paired("g0"))).toMatchObject({ reading: "not-scored", capped: true });
  });

  it("keeps a kill as the reason when a reset wait returns its provider ending", async () => {
    const kill = new AbortController();
    const s = await setup([], () => {
      kill.abort();
      return {
        outcome: "non-result",
        kind: "provider",
        reason: `limit reached|${String(Math.ceil(Date.now() / 1000) + 3600)}`,
      };
    });
    await expect(checkpoint(s.compare("g-killed", { kill: kill.signal }))).rejects.toThrow(
      "the comparison was killed",
    );
    expect(s.asked).toHaveLength(1);
    expect(s.of(COMPARISON_REPORTED)).toEqual([]);
  });

  it("keeps a kill as the reason when it reaches a solve queued in the solve queue", async () => {
    const kill = new AbortController();
    const s = await setup([], () => PASS);
    const request = s.compare("g-queued", {
      kill: kill.signal,
      solve: async (_version, _harness, _comparison, signal) => {
        kill.abort();
        signal.throwIfAborted();
        throw new Error("the solve queue let a killed solve start");
      },
    });
    await expect(checkpoint(request)).rejects.toThrow("the comparison was killed");
    expect(s.of(COMPARISON_REPORTED)).toEqual([]);
  });

  it("leaves out and names a task a person released or refused while the comparison ran or was stopped, and disputes no task a person refused", async () => {
    {
      let solved = 0;
      const s = await setup([], (version, side, nth, digest) => {
        solved += 1;
        const moved = { 6: ["s4", "released"], 7: ["s3", "refused"] }[solved];
        if (moved !== undefined) {
          append(s.log, TASK_STATE, { version: moved[0] ?? "", state: moved[1] ?? "" });
        }
        return step(version, side, nth, digest);
      });
      expect(await checkpoint(s.paired("g0"))).toMatchObject({
        scored: { wins: 2, losses: 0 },
        versions: ["s1", "s2"],
        withdrawn: ["s3", "s4"],
        short: [],
        reading: NO_STEP,
      });
      const after = s.asked.slice(7).map(({ version }) => version);
      expect(after.filter((version) => version === "s3" || version === "s4")).toEqual([]);
    }
    {
      let solved = 0;
      let refused = "";
      const s = await setup([], (version, side, nth, digest) => {
        solved += 1;
        if (solved === 6) throw new Error(STOPS);
        if (solved > 6 && refused === "") {
          refused = version;
          append(s.log, TASK_STATE, { version, state: "refused" });
          return { outcome: "non-result", kind: "check", reason: "the check crashed" };
        }
        return step(version, side, nth, digest);
      });
      await expect(checkpoint(s.compare("g0"))).rejects.toThrow(STOPS);
      append(s.log, TASK_STATE, { version: "s4", state: "released" });
      const report = await checkpoint(s.compare("g0"));
      const withdrawn = [refused, "s4"].toSorted();
      expect(report).toMatchObject({
        versions: HELD.filter((version) => !withdrawn.includes(version)),
        withdrawn,
        disputed: [],
      });
      expect(taskStates(read(s.log)).get(refused)).toBe("refused");
      expect(s.asked.slice(6).some(({ version }) => version === "s4")).toBe(false);
      await expect(checkpoint(s.compare("g1"))).rejects.toThrow(`task ${refused} is refused`);
    }
  });

  it("stops on more check defects than it allows, and says so in place of a reading", async () => {
    const s = await setup([edit, finish], () => REJECTED);
    const ruled = { s1: "check-defect", s2: "check-defect", s3: "check-defect" } as const;
    const objective = { direction: "lower" } as const;
    const report = await s.built("b-1", { auditor: referee(s.log, ruled), defects: 1, objective });
    expect(report).toMatchObject({
      scored: null,
      aside: ["s1", "s2"],
      disputed: [],
      capped: false,
      reading: "check-defects",
      objective: { ...objective, decided: 0 },
    });
    const reached = [...new Set(s.asked.map(({ version }) => version))];
    const last = reached.at(-1) ?? "";
    expect(reached.filter((version) => version in ruled)).toHaveLength(2);
    expect(last in ruled).toBe(true);
    expect(s.asked.filter(({ version }) => version === last)).toHaveLength(1);
    expect(stopRule(read(s.log))).toEqual({ sinceStep: 0, stop: false });
  });

  it("counts towards the stop only the comparisons that left room: three harnesses without a step stop at the improvement patience, and none counts where nobody answered or every answer was valid", async () => {
    {
      const half: Table = (_version, _side, nth) => (nth % 2 === 0 ? PASS : LATE);
      const s = await setup([], half);
      for (const [index, id] of ["b-1", "b-2", "b-3"].entries()) {
        const candidate = await setup([[edit, again, third][index] ?? edit, finish], half);
        const { kept } = await sessionOnce(candidate.request.session, candidate.request.builder);
        if (kept === null) throw new Error("the candidate left no harness");
        const report = await checkpoint(s.compare(id, { fresh: kept }));
        expect(report).toMatchObject({ scored: { wins: 0, losses: 0, ties: 4 }, reading: NO_STEP });
        expect(stopRule(read(s.log))).toEqual({ sinceStep: index + 1, stop: false });
        const three = {
          at: "2026-10-09T00:00:00.000Z",
          kind: "campaign.opened",
          data: { patience: 3 },
        } as const;
        expect(stopRule([three, ...read(s.log)])).toMatchObject({ stop: id === "b-3" });
      }
      expect(s.asked).toHaveLength(48);
    }
    for (const [answered, valid] of [
      [
        ["s1", "s2"],
        [2, 0, 2],
      ],
      [HELD, [0, 0, 4]],
    ] as const) {
      const s = await setup([edit, finish], (version) =>
        answered.some((one) => one === version) ? PASS : LATE,
      );
      expect(await s.built()).toMatchObject({
        scored: { wins: 0, losses: 0, ties: 4, unsolved: 4 - answered.length },
        valid: { old: valid, fresh: valid, informative: { old: 0, fresh: 0 } },
        reading: NO_STEP,
      });
      expect(stopRule(read(s.log))).toEqual({ sinceStep: 0, stop: false });
    }
  });

  it("refuses, before any solve, a set it could not score", async () => {
    const s = await setup([edit, finish], step);
    append(s.log, TASK_STATE, { version: "s5", state: "released" });
    for (const [more, refused] of [
      [{ tasks: [...HELD, "s1"] }, "task s1 is listed twice"],
      [{ tasks: ["s5"] }, "task s5 is released, and only a held-out task is scored"],
      [{ tasks: ["s9"] }, "task s9 is not proposed, and only a held-out task is scored"],
      [{ tasks: [] }, "no held-out task to score"],
      [{ concurrency: Number("four") }, "whole numbers"],
      [{ solves: 0 }, "whole numbers"],
      [{ level: 0 }, "level lies between 0 and 1"],
      [{ level: 1 }, "level lies between 0 and 1"],
      [{ cap: { dollars: Number("many"), reserve: 10 } }, "a cap and its reserve are dollars"],
      [{ cap: { dollars: 100, reserve: 0 } }, "a cap and its reserve are dollars"],
    ] as const) {
      await expect(checkpoint(s.compare("g0", more))).rejects.toThrow(refused);
    }
    const { old } = s.compare("g0");
    await expect(checkpoint(s.compare("g0", { fresh: old }))).rejects.toThrow("both sides are");
    await expect(checkpoint(s.compare("g0", { tasks: [] }))).rejects.toBeInstanceOf(Refused);
    await expect(checkpoint(s.compare("g0", { tasks: ["s5"] }))).rejects.not.toBeInstanceOf(Refused);
    expect(s.of(COMPARISON_STARTED)).toEqual([]);
    append(s.log, TASK_STATE, { version: "s2", state: "disputed" });
    expect(() => refuseTerms(s.request, { log: s.log, id: "b-9" })).not.toThrow();
  });
});

describe("a standalone comparison", () => {
  it("reads the reference harness against itself as it reads two harnesses, on its own solves", async () => {
    const s = await setup([], (version, side, nth) => {
      if (side === "starter") return LATE;
      return version === "s1" && nth >= 1 ? LATE : PASS;
    });
    const report = await checkpoint(s.compare("g2"));
    expect(report).toMatchObject({
      scored: { wins: 0, losses: 4, ties: 0, differences: [-500, -1000, -1000, -1000] },
      noise: { ties: 3, flips: 1 / 4 },
    });
    expect((report.noise?.wins ?? 0) + (report.noise?.losses ?? 0)).toBe(1);
    expect(s.asked.filter(({ side }) => side === "old")).toHaveLength(8);
    expect(s.asked.filter(({ side }) => side === "starter")).toHaveLength(8);
    expect((await checkpoint(s.compare("g3", { solves: 1 }))).noise).toBeNull();
  });

  it("names the attempt before it under the same reference, whatever its candidate, and never one of another kind or reference", () => {
    const tasks = Array.from({ length: 8 }, (_, nth) => `t${String(nth)}`);
    const events: LogEvent[] = [];
    const began = (id: string, old: string, fresh: string, drawn: readonly string[]) => {
      events.push({
        at: "2026-11-15T00:00:00.000Z",
        kind: "comparison.started",
        data: {
          session: id,
          old,
          fresh,
          starter: "s0",
          setting: "x",
          solves: 2,
          level: 0.02,
          tasks: [...drawn],
        },
      });
      const fixed = fixedIn(events, id);
      return fixed === null ? undefined : overlapOf(events, fixed);
    };
    expect(began("g-1", "s0", "h1", tasks)).toBeNull();
    expect(began("g-2", "s0", "h2", [...tasks.slice(1), "t9"])).toEqual({
      with: "g-1",
      tasks: tasks.slice(1),
    });
    expect(began("g-3", "s0", "h2", tasks)).toEqual({ with: "g-2", tasks: tasks.slice(1) });
    expect(began("g-4", "h2", "s0", tasks)).toBeNull();
    expect(began("g-5", "h2", "h3", tasks)).toBeNull();
    expect(began("g-6", "h2", "h4", ["t0"])).toEqual({ with: "g-5", tasks: ["t0"] });
    expect(began("g-7", "h2", "s0", ["t0", "t1"])).toEqual({ with: "g-4", tasks: ["t0", "t1"] });
  });

  it("stops at its dollar cap, reads not scored and is finished, whatever lanes it runs in", async () => {
    for (const [dollars, concurrency, solves] of [
      [11, 1, 5],
      [11, 4, 5],
      [35, 4, 16],
      [35, 1, 16],
    ] as const) {
      const cap = { dollars, reserve: 3 };
      const { s, report } = await compared(() => PASS, { cap, concurrency });
      expect(s.asked).toHaveLength(solves);
      if (solves === 16) {
        expect(report).toMatchObject({ scored: { ties: 4 }, capped: false });
        continue;
      }
      expect(report).toMatchObject({ scored: null, versions: [], capped: true, reading: NOT_SCORED });
      expect(s.of(COMPARISON_STARTED)[0]).toMatchObject({ cap });
      expect(stopRule(read(s.log))).toMatchObject({ sinceStep: 0 });
      expect(await checkpoint(s.paired("g0", { cap, concurrency }))).toEqual(report);
      expect(s.asked).toHaveLength(solves);
    }
  });

  it("counts its own solves and its own spend, whatever another comparison did while it was stopped", async () => {
    let stop = 6;
    const s = await setup([], () => {
      stop -= 1;
      if (stop === 0) throw new Error(STOPS);
      return PASS;
    });
    const cap = { dollars: 35, reserve: 3 };
    await expect(checkpoint(s.compare("g-a", { cap }))).rejects.toThrow(STOPS);
    expect(await checkpoint(s.compare("g-b", { cap }))).toMatchObject({ scored: { ties: 4 } });
    const between = s.asked.length;
    expect(await checkpoint(s.compare("g-a", { cap }))).toMatchObject({
      scored: { ties: 4 },
      capped: false,
      short: [],
    });
    expect(s.asked.length - between).toBe(16 - 5);
    const mine = read(s.log).filter(
      ({ kind, data }) => kind === "solve.started" && data.comparison === "g-a",
    );
    expect(mine).toHaveLength(16);
  });

  it("stops on a solve that does not name it, which no reading would count", async () => {
    const s = await setup([], () => PASS);
    const unnamed = s.compare("g0");
    const request = {
      ...unnamed,
      solve: (version: string, harness: { digest: string }) => s.solve(version, harness.digest),
    };
    await expect(checkpoint(request)).rejects.toThrow("does not name comparison g0 at its start");
    expect(s.asked).toHaveLength(1);
  });
});

describe("a session with no comparison after it", () => {
  const practise = call("practice", { tasks: ["t-p1"] });

  it("reopens the first checkpoint without a new conversation and compares it once", async () => {
    const s = await setup([edit, practise, finish], step);
    const { session: build, builder } = s.request;
    const first = await sessionOnce(build, builder);
    const { kept } = first;
    if (kept === null) throw new Error("the first session left no harness");
    expect(await sessionOnce(build, builder)).toEqual(first);
    expect(s.sessions()).toBe(1);
    await expect(sessionOnce({ ...build, id: "b-2", parent: kept.dir }, builder)).rejects.toThrow(
      "already opened its Builder conversation",
    );
    expect(latestBuilt(read(s.log))).toBe(kept.digest);
    expect(s.of("build.started")).toHaveLength(1);
    expect(s.of(COMPARISON_STARTED)).toEqual([]);
    expect(s.asked).toEqual([{ version: "p1", side: "fresh" }]);
    const report = await checkpoint(s.compare("g-1", { fresh: kept }));
    expect(report).toMatchObject({ reading: "step", fresh: kept.digest, old: s.old });
    expect(s.of(COMPARISON_STARTED)).toHaveLength(1);
    expect(stopRule(read(s.log))).toMatchObject({ sinceStep: 0, stop: false });
    await expect(sessionOnce({ ...build, parent: kept.dir }, builder)).rejects.toThrow(
      "started from another harness",
    );
    writeFileSync(join(kept.dir, "agent", "BUILT_AGENTS.md"), "Changed since.\n");
    await expect(sessionOnce(build, builder)).rejects.toThrow("is not the harness session b-1 froze");
  });

  it("starts no practice solve its dollar cap holds no reserve for, and says so as a count", async () => {
    const s = await setup([edit, practise, practise, practise, finish], step);
    const { session: build, builder } = s.request;
    await sessionOnce({ ...build, cap: { dollars: 5, reserve: BILLED } }, builder);
    const said = s
      .of("build.call")
      .flatMap(({ tool: name, text: told }) => (name === "practice" && isString(told) ? [told] : []));
    expect(said).toHaveLength(3);
    expect(said[0]).toContain("1 practice solve left.");
    expect(said[1]).toContain("No practice solve is left:");
    expect(said[2]).toContain("only 0 practice solves left, and this asks for 1");
    expect(said.join("\n")).not.toContain("$");
    expect(s.asked).toHaveLength(2);
    expect(s.of("build.finished")[0]).toMatchObject({ practiceSolves: 2, ended: "finished" });
    const free = await setup([edit, practise, practise, practise, finish], step);
    await sessionOnce(free.request.session, free.request.builder);
    expect(free.asked).toHaveLength(3);
  });

  it("holds a session and the comparison after it to one cap", async () => {
    const s = await setup([edit, practise, practise, finish], step);
    const report = await s.built("b-1", { cap: { dollars: 3, reserve: BILLED } });
    expect(s.of("build.finished")[0]).toMatchObject({ practiceSolves: 1 });
    expect(report).toMatchObject({ reading: NOT_SCORED, capped: true });
  });
});
describe("the scored set", () => {
  const at = "2026-10-09T00:00:00.000Z";
  const ev = (kind: EventKind, data: JsonObject): LogEvent => ({ at, kind, data });
  const heldOut = (versions: readonly string[], family?: string): LogEvent[] =>
    versions.flatMap((version) => [
      ev("task.proposed", { version, ...keyIfDefined("family", family) }),
      ev("task.gate", passedPackageCheck(version)),
    ]);
  const held = ["v1", "v2", "v3", "v4", "v5", "v6"];
  const drawn = (events: readonly LogEvent[], target: number) =>
    scoredSet(events, target, "contract-a").tasks;

  it("is drawn from the held-out tasks by the contract alone, so no result chooses it, and is all of them where the campaign holds fewer than were asked for", () => {
    const first = drawn(heldOut(held), 4);
    expect(first).toHaveLength(4);
    expect(drawn(heldOut(held.toReversed()), 4)).toEqual(first);
    expect(scoredSet(heldOut(held), 4, "contract-b").tasks).not.toEqual(first);
    expect(drawn(heldOut([...held, "v7"]), 7).filter((version) => version !== "v7")).toEqual(
      drawn(heldOut(held), 6),
    );
    const released = [...heldOut(held), ev(TASK_STATE, { version: "v3", state: "released" })];
    expect(drawn(released, 12)).not.toContain("v3");
    expect(drawn(heldOut(held), 12).toSorted()).toEqual(held);
    expect(scoredSet([], 12, "contract-a")).toEqual({ tasks: [] });
  });

  it("draws only the tasks written since the promotion, newest epoch first", () => {
    const climbed = [...heldOut(held), ev("harness.promoted", { harness: "h1" }), ...heldOut(["v7", "v8"])];
    expect(poolOf(climbed).frontier).toEqual(["v7", "v8"]);
    expect(drawn(climbed, 4).toSorted()).toEqual(["v7", "v8"]);
    expect(drawn(climbed, 1)).toEqual(drawn(heldOut(["v7", "v8"]), 1));
    const stood = [
      ...climbed,
      ev(COMPARISON_REPORTED, {
        session: "g-1",
        old: "h1",
        fresh: "h2",
        versions: ["v1"],
        scored: { wins: 0, losses: 0, ties: 1 },
      }),
    ];
    expect(poolOf(stood).frontier.toSorted()).toEqual(["v7", "v8"]);
    expect(drawn([...climbed, ev(TASK_STATE, { version: "v8", state: "released" })], 4)).toEqual(["v7"]);
  });

  it("takes the families in turn", () => {
    const family = (name: string, count: number) =>
      heldOut(
        Array.from({ length: count }, (_, n) => `${name}${String(n)}`),
        name,
      );
    const familyOf = (version: string) => version.replace(/\d+$/u, "");
    const share = (events: readonly LogEvent[], target: number) =>
      Map.groupBy(drawn(events, target), familyOf);
    const many = [...family("a", 6), ...family("b", 2), ...family("c", 2)];
    const five = share(many, 5);
    expect([five.get("a")?.length, [...five.values()].flat().length]).toEqual([2, 5]);
    const newest = share(
      [...family("b", 2), ...family("c", 2), ev(COMPARISON_STARTED, { session: "g-1" }), ...family("a", 6)],
      5,
    );
    expect([newest.get("a")?.length, [...newest.values()].flat().length]).toEqual([2, 5]);
    expect([8, 10].map((target) => share(many, target).get("a")?.length)).toEqual([4, 6]);
    const two = [...family("a", 6), ...family("b", 2)];
    expect([2, 5].map((target) => share(two, target).get("a")?.length)).toEqual([1, 3]);
    expect(drawn([...family("c", 2), ...family("b", 2), ...family("a", 6)], 5).toSorted()).toEqual(
      drawn(many, 5).toSorted(),
    );
  });
});

describe("a judged comparison", () => {
  const judging = (
    log: string,
    better: string,
    broken = new Set<string>(),
    voteFor?: (first: string, second: string) => number | readonly number[],
  ): Judging => {
    const harnessOf = (solve: string) => ranUnder(read(log)).find(({ id }) => id === solve)?.under.harness;
    return {
      weights: { code: 0, judge: 1 },
      reviewer: "faux/faux-judge",
      pair: async (version, { comparison, first, second }) => {
        if (broken.delete(first)) throw new Error("the judge's login is at its limit");
        const [judge = 0, holistic = judge] = [
          voteFor?.(first, second) ??
            Number(harnessOf(first) === better) - Number(harnessOf(second) === better),
        ].flat();
        append(log, "referee.pair", {
          comparison,
          task: version,
          solve: first,
          old: second,
          reader: "j",
          judge,
          holistic,
        });
      },
    };
  };
  const pairs = (log: string) => read(log).filter(({ kind }) => kind === "referee.pair").length;
  const splitPairs = (log: string) => {
    const events = read(log);
    const harnessOf = new Map(ranUnder(events).map(({ id, under }) => [id, under.harness] as const));
    let [cross, aa] = [0, 0];
    for (const { kind, data } of events) {
      if (kind !== "referee.pair" || !isString(data.solve) || !isString(data.old)) continue;
      if (harnessOf.get(data.solve) === harnessOf.get(data.old)) aa += 1;
      else cross += 1;
    }
    return { cross, aa };
  };
  const twenty = Array.from({ length: 20 }, (_, i) => `t-${String(i + 1).padStart(2, "0")}`);
  const runTwenty = async (id: string, winnerSide: "old" | "fresh") => {
    const s = await setup([], () => PASS);
    admitTasks(s.log, twenty);
    const req = s.paired(id, { tasks: twenty, screen: 10, level: 0.1, test: "sign" });
    const better = winnerSide === "old" ? req.old.digest : req.fresh.digest;
    const report = await checkpoint({ ...req, judge: judging(s.log, better) });
    return { s, report, fixed: fixedIn(read(s.log), id) };
  };

  it("reads a step that the judge alone carries, holds its A/A at zero, and locks its terms", async () => {
    const all: Table = () => PASS;
    const plain = await compared(all);
    expect(plain.report.reading).toBe(NO_STEP);
    const s = await setup([], all);
    const fresh = s.paired("g-judged").fresh.digest;
    const report = await checkpoint(s.paired("g-judged", { judge: judging(s.log, fresh) }));
    expect(report.reading).toBe("step");
    expect(report.noise?.differences.every((difference) => difference === 0)).toBe(true);
    const fixed = fixedIn(read(s.log), "g-judged");
    expect(fixed?.judge).toEqual({ code: 0, judge: 1 });
    expect(fixed === null ? null : judgingLeft(read(s.log), fixed)).toEqual([]);
    expect(pairs(s.log)).toBe(HELD.length * 3);
    const reported = lastReports(read(s.log)).filter((one) => one.session === "g-judged");
    const later = reported.flatMap((one) => pairsReported(read(s.log), one));
    expect(later).toHaveLength(HELD.length);
    for (const pair of later) {
      expect(pair.judged?.votes.length).toBeGreaterThan(0);
      expect(informative(pair, "old", new Set())).toBe(true);
    }
  });

  it("asks once more for a missing vote, then stops, and goes on from its log without solving again", async () => {
    const s = await setup([], () => PASS);
    const fresh = s.paired("g-resume").fresh.digest;
    const refusing = (times: number): Judging => {
      const silent = new Set<string>();
      const broken = judging(s.log, fresh, silent);
      let [left, mute] = [times, ""];
      return {
        ...broken,
        pair: async (version, asked, kill) => {
          mute ||= asked.first;
          if (mute === asked.first && left > 0) {
            left -= 1;
            silent.add(mute);
          }
          await broken.pair(version, asked, kill);
        },
      };
    };
    const asking = (id: string, times: number) => checkpoint(s.paired(id, { judge: refusing(times) }));
    expect((await asking("g-once", 1)).reading).toBe("step");
    await expect(asking("g-resume", 2)).rejects.toThrow("the judge gave no vote on 1 pair,");
    const solvesBefore = s.asked.length;
    const judgedBefore = pairs(s.log);
    const report = await checkpoint(s.paired("g-resume", { judge: judging(s.log, fresh) }));
    expect(s.asked).toHaveLength(solvesBefore);
    expect(pairs(s.log)).toBe(judgedBefore + 1);
    expect(report.reading).toBe("step");
  });

  it("stops asking after three silent pairs, and after the first refusal no retry clears", async () => {
    const asked = [];
    const ended = "the judge's session ended";
    for (const [at, [said, answers]] of (
      [
        [ended, Infinity],
        ["the model is not supported", Infinity],
        [ended, 3],
      ] as const
    ).entries()) {
      const s = await setup([], () => PASS);
      const judge = judging(s.log, s.paired(`g-silent-${String(at)}`).fresh.digest);
      let calls = 0;
      const silent: Judging = {
        ...judge,
        pair: async (...pair) => {
          calls += 1;
          if (calls % answers !== 0) throw new Error(said);
          await judge.pair(...pair);
        },
      };
      await expect(
        checkpoint(s.paired(`g-silent-${String(at)}`, { judge: silent, concurrency: 1 })),
      ).rejects.toThrow("the judge gave no vote on");
      asked.push(calls);
    }
    expect(asked).toEqual([3, 1, HELD.length * 3 + HELD.length * 2]);
  });

  it("asks the Judge as many pairs at once as the price of earlier votes and retries leaves room for", async () => {
    for (const [room, votes, atOnce] of [
      [2.5, 1, 1],
      [4, 2, 2],
      [6, 3, 2],
    ] as const) {
      const s = await setup([], () => PASS);
      for (const [judge, billed] of [
        [1, 0.5],
        [null, 1.5],
      ] as const) {
        append(s.log, "referee.pair", { comparison: "prior", judge, billed });
      }
      const id = "g-lanes";
      const judge = judging(s.log, s.paired(id).fresh.digest);
      let [open, most] = [0, 0];
      const pair: Judging["pair"] = async (version, asked, kill) => {
        open += 1;
        most = Math.max(most, open);
        await Bun.sleep(1);
        await judge.pair(version, asked, kill);
        append(s.log, "referee.brief", { comparison: id, task: version, reader: "j", billed: 2 });
        open -= 1;
      };
      const cap = { dollars: HELD.length * 4 * BILLED + room, reserve: 1 };
      const report = await checkpoint(s.paired(id, { judge: { ...judge, pair }, concurrency: 4, cap }));
      expect(report.capped).toBe(true);
      expect([pairs(s.log) - 2, most]).toEqual([votes, atOnce]);
    }
  });

  it("reads a comparison whose last vote spends the budget down, and stops on a kill while judging", async () => {
    const s = await setup([], () => PASS);
    append(s.log, "campaign.opened", { budget: { dollars: 1000, reserve: 2 } });
    const fresh = s.paired("g-spent").fresh.digest;
    const judge = judging(s.log, fresh);
    let left = HELD.length * 3;
    const spending: Judging = {
      ...judge,
      pair: async (version, asked, kill) => {
        await judge.pair(version, asked, kill);
        left -= 1;
        if (left === 0) {
          append(s.log, "referee.brief", { comparison: "g-spent", task: version, reader: "j", billed: 999 });
        }
      },
    };
    const drained = await checkpoint(s.paired("g-spent", { judge: spending }));
    expect(drained).toMatchObject({ reading: "step" });
    expect(drained.capped).not.toBe(true);
    const k = await setup([], () => PASS);
    const kill = new AbortController();
    let asked = 0;
    const killing: Judging = {
      ...judging(k.log, k.paired("g-kill").fresh.digest),
      pair: async () => {
        asked += 1;
        kill.abort();
        throw new Error("aborted");
      },
    };
    const request = k.paired("g-kill", { judge: killing, kill: kill.signal, concurrency: 1 });
    await expect(checkpoint(request)).rejects.toThrow("the comparison was killed");
    expect(asked).toBe(1);
    const resumed = await checkpoint(
      k.paired("g-kill", { judge: judging(k.log, k.paired("g-kill").fresh.digest) }),
    );
    expect(resumed.reading).toBe("step");
  });

  it("centralizes pure-judge and conditional tieBreak weights and preserves historical tieBreak log folds", async () => {
    expect(judgeWeightsFor(undefined)).toBeUndefined();
    expect(
      judgeWeightsFor({
        quantity: "score",
        direction: "higher",
        scale: "unit",
        items: [{ id: "acc", weight: 1 }],
      }),
    ).toBeUndefined();
    expect(
      judgeWeightsFor({
        quantity: "quality",
        direction: "higher",
        scale: "unit",
        items: [{ id: "clarity", weight: 1, kind: "judge", criterion: "Explain each choice clearly." }],
      }),
    ).toEqual({ code: 0, judge: 1, step: 0.15 });
    expect(
      judgeWeightsFor({
        quantity: "mixed",
        direction: "higher",
        scale: "unit",
        items: [
          { id: "acc", weight: 0.5 },
          { id: "clarity", weight: 0.5, kind: "judge", criterion: "Explain each choice clearly." },
        ],
      }),
    ).toEqual({ code: 1, judge: 1, step: 0.05, tieBreak: true });

    const hist = await setup([], (_version, side) => ({
      ending: PASS,
      objective: side === "old" ? 0.2 : 0.8,
    }));
    const req = hist.paired("g-hist-tiebreak");
    const report = await checkpoint({
      ...req,
      objective: { direction: "higher", scale: "unit" },
      judge: { ...judging(hist.log, req.fresh.digest), weights: { code: 1, judge: 0, tieBreak: true } },
    });
    expect(report.reading).toBe("step");
    expect(splitPairs(hist.log)).toEqual({ cross: 0, aa: HELD.length });
    expect(report.noise?.judging).toBe("measured");
    const stripped = read(hist.log).filter(
      (ev) => ev.kind !== "referee.pair" && ev.kind !== "comparison.reported",
    );
    const spec = fixedIn(stripped, "g-hist-tiebreak");
    expect(spec === null ? null : compareLog(stripped, spec, NO_LABELS).noise?.judging).toBe("omitted");
  });

  it("counts a numerical loss only when every valid pairing agrees, and vetoes a pair of them", async () => {
    const tasks = Array.from({ length: 20 }, (_, i) => `loss-${String(i)}`);
    for (const direction of ["higher", "lower"] as const) {
      for (const repeated of [false, true]) {
        const run = await setup([], (version, side, nth) => {
          const i = tasks.indexOf(version);
          if (i >= 15 || (i === 0 && nth === 1)) return LATE;
          const gap = i === 0 || (i === 1 && (nth === 0 || repeated)) ? 0.01 : 0;
          const score = side === "fresh" ? 0.8 - gap : 0.8;
          const value = i === 2 && side === "old" && nth === 1 ? 0.85 : score;
          return { ending: PASS, objective: direction === "higher" ? value : 1 - value };
        });
        admitTasks(run.log, tasks);
        const req = run.paired("g-loss", {
          tasks,
          test: "sign",
          level: 0.05,
          objective: { direction, scale: "unit" },
        });
        const report = await checkpoint({
          ...req,
          judge: {
            ...judging(run.log, req.fresh.digest),
            weights: { code: 1, judge: 1, step: 0.05, tieBreak: true },
          },
        });
        expect(report.scored).toMatchObject(
          repeated
            ? { wins: 13, losses: 2, ties: 5, p: 0.003692626953125 }
            : { wins: 14, losses: 1, ties: 5, p: 0.00048828125 },
        );
        expect(report.scored?.vetoed === true).toBe(repeated);
        expect(report.reading).toBe(repeated ? NO_STEP : "step");
      }
    }
  });

  it("skips Stage-1 A/A judging on futility stops and runs full A/A judging on Stage 2 using the pre-registered test", async () => {
    const stopped = await runTwenty("g-s1-stop", "old");
    expect([stopped.report.reading, stopped.report.versions.length, stopped.report.noise?.judging]).toEqual([
      NO_STEP,
      10,
      "omitted",
    ]);
    expect(splitPairs(stopped.s.log)).toEqual({ cross: 20, aa: 0 });
    expect(climbReportData(read(stopped.s.log)).controls).toHaveLength(0);

    const advanced = await runTwenty("g-s2-full", "fresh");
    expect([
      advanced.report.reading,
      advanced.report.versions.length,
      advanced.report.scored?.test,
      advanced.report.noise?.test,
      advanced.report.noise?.judging,
    ]).toEqual(["step", 20, "sign", "sign", "measured"]);
    expect(splitPairs(advanced.s.log)).toEqual({ cross: 40, aa: 20 });
    expect(advanced.fixed === null ? null : judgingLeft(read(advanced.s.log), advanced.fixed)).toEqual([]);
  });

  it("decouples informative supply, distinguishes opposing vs neither judge ballots, enforces regression veto across readers, and preserves legacy semantics", async () => {
    const ten = Array.from({ length: 10 }, (_, i) => `u-${String(i)}`);
    const uncoupled = await setup([], (version, side) =>
      side === "fresh" && ten.indexOf(version) < 6
        ? { outcome: "non-result", kind: "provider", reason: "dropped" }
        : { ending: PASS, objective: 10 },
    );
    admitTasks(uncoupled.log, ten);
    for (const version of ten) {
      append(uncoupled.log, "task.feasible", { version, objective: { direction: "higher", measure: 20 } });
    }
    const uReport = await checkpoint(
      uncoupled.paired("g-uncouple", { tasks: ten, objective: { direction: "higher" } }),
    );
    expect([uReport.versions.length, uReport.valid?.informative.old]).toEqual([4, 10]);

    const pureJudgeRun = async (
      id: string,
      voteFor: (n: number) => number | readonly number[],
      tasks: readonly string[] = ["n-1", "n-2"],
    ) => {
      const s = await setup([], () => PASS);
      admitTasks(s.log, tasks);
      let nth = 0;
      return checkpoint({
        ...s.paired(id, { tasks, test: "sign" }),
        judge: judging(s.log, "", new Set(), () => voteFor(nth++)),
      });
    };
    for (const tasks of [["n-1"], ["n-1", "n-2"]])
      expect((await pureJudgeRun("g-neither", () => 0, tasks)).valid?.informative).toEqual({
        old: 0,
        fresh: 0,
      });
    for (const voteFor of [(n: number) => (n % 2 === 0 ? 1 : -1), () => [0, 1], () => [1, 0]])
      expect((await pureJudgeRun("g-oppose", voteFor)).valid?.informative).toEqual({ old: 2, fresh: 2 });

    const runTieBreak = async (id: string, tasks: readonly string[], table: Table) => {
      const run = await setup([], table);
      admitTasks(run.log, tasks);
      const req = run.paired(id, {
        tasks,
        level: 0.1,
        test: "sign",
        objective: { direction: "higher", scale: "unit" },
      });
      const report = await checkpoint({
        ...req,
        judge: {
          ...judging(run.log, req.fresh.digest),
          weights: { code: 1, judge: 1, step: 0.05, tieBreak: true },
        },
      });
      return { run, report };
    };
    const { run: vetoed, report: vReport } = await runTieBreak("g-veto", twenty, (version, side) => ({
      ending: PASS,
      objective: twenty.indexOf(version) < 4 ? (side === "old" ? 0.8 : 0.6) : 0.5,
    }));
    expect([vReport.scored, vReport.reading]).toMatchObject([
      { wins: 16, losses: 4, test: "sign", vetoed: true },
      NO_STEP,
    ]);
    for (const mode of ["validOverCode", "codeOverValid", "validOverManyCode"] as const) {
      const batch = Array.from({ length: 12 }, (_, i) => `${mode}-${String(i)}`);
      const { report: rep } = await runTieBreak(`g-${mode}`, batch, (version, side) => {
        const idx = batch.indexOf(version);
        if (mode === "codeOverValid") {
          if (side === "old" && idx === 0) return { outcome: "fail", kind: "no-answer" };
          return { ending: PASS, objective: side === "fresh" && idx >= 1 && idx <= 3 ? 0.7 : 0.8 };
        }
        if (side === "fresh" && idx < 2) return { outcome: "fail", kind: "no-answer" };
        const gainEnd = mode === "validOverCode" ? 2 : 6;
        return { ending: PASS, objective: side === "fresh" && idx >= 2 && idx <= gainEnd ? 0.85 : 0.8 };
      });
      expect([rep.scored, rep.reading]).toMatchObject([{ test: "sign", vetoed: true }, NO_STEP]);
    }
    const strippedTest = read(vetoed.log).map((ev) =>
      ev.kind === COMPARISON_STARTED && ev.data.session === "g-veto"
        ? { ...ev, data: Object.fromEntries(Object.entries(ev.data).filter(([k]) => k !== "test")) }
        : ev,
    );
    const legacySpec = fixedIn(strippedTest, "g-veto");
    expect(legacySpec?.test).toBeUndefined();
    if (legacySpec === null) throw new Error("missing legacy spec");
    const legacyCompare = compareLog(strippedTest, legacySpec, NO_LABELS);
    expect([legacyCompare.scored.test, legacyCompare.scored.vetoed]).toEqual([undefined, undefined]);

    const compEv = (at: string, kind: EventKind, data: JsonObject): LogEvent => ({ at, kind, data });
    const vetoedAaScores = [
      ...Array<number>(10).fill(50),
      ...Array<number>(2).fill(-1000),
      ...Array<number>(8).fill(0),
    ];
    const aaEvents = [
      compEv("2026-12-20T00:00:00.000Z", COMPARISON_STARTED, {
        session: "g-aa",
        old: "h0",
        fresh: "h1",
        starter: "h0",
        level: 0.1,
        test: "sign",
      }),
      compEv("2026-12-20T00:01:00.000Z", COMPARISON_REPORTED, {
        session: "g-aa",
        old: "h0",
        fresh: "h1",
        starter: "h0",
        level: 0.1,
        reading: "step",
        scored: { wins: 14, losses: 0, ties: 6, differences: Array<number>(14).fill(50), test: "sign" },
        noise: { wins: 10, losses: 2, ties: 8, differences: vetoedAaScores, test: "sign", vetoed: true },
      }),
    ];
    expect(climbReportData(aaEvents).controls[0]).toMatchObject({ rawStep: true, vetoed: true, step: false });
    expect(reportLine(aaEvents[1]?.data ?? {}, "sign")).not.toContain("false positive");

    const starterWins = [
      ...Array<number>(10).fill(-50),
      ...Array<number>(2).fill(-1000),
      ...Array<number>(8).fill(0),
    ];
    const starterEvents = [
      compEv("2026-12-20T00:00:00.000Z", "harness.promoted", { harness: "h1", from: "h0" }),
      compEv("2026-12-20T00:01:00.000Z", COMPARISON_STARTED, {
        session: "g-st",
        old: "h1",
        fresh: "h0",
        starter: "h0",
        level: 0.1,
        test: "sign",
      }),
      compEv("2026-12-20T00:02:00.000Z", COMPARISON_REPORTED, {
        session: "g-st",
        old: "h1",
        fresh: "h0",
        starter: "h0",
        level: 0.1,
        reading: "no-step",
        scored: { wins: 0, losses: 12, ties: 8, differences: starterWins, test: "sign", vetoed: true },
      }),
    ];
    expect(climbReportData(starterEvents).epochs.at(-1)?.confirmed).toBe(true);

    const { s: screenJudge, report: sjReport } = await runTwenty("g-screen-judge", "old");
    expect([sjReport.reading, sjReport.noise?.judging]).toEqual([NO_STEP, "omitted"]);
    const settledScreen = settleReading(screenJudge.log, "g-screen-judge", new Map());
    expect([settledScreen.reading, settledScreen.noise?.judging]).toEqual([NO_STEP, "omitted"]);
    expect(settledScreen.settled).not.toBe("unsettled");
  });
});

describe("a comparison screened after its first tasks", () => {
  const twelve = Array.from({ length: SCREEN_TASKS + 2 }, (_, i) => `t-${String(i + 1)}`);
  const screened = async (
    id: string,
    table: Table,
    more: Partial<CheckpointRequest> = {},
    begin: (s: Awaited<ReturnType<typeof setup>>) => void = () => undefined,
  ) => {
    const s = await setup([], table);
    admitTasks(s.log, twelve);
    begin(s);
    const audited: string[] = [];
    const rule = referee(s.log, more.defects === 0 ? { "t-1": "check-defect" } : {});
    const terms = { tasks: twelve, solves: 1, level: 0.02, screen: SCREEN_TASKS, ...more };
    const auditor = async (solve: string, version: string) => {
      audited.push(version);
      return await rule(solve, version);
    };
    const { reading, noise } = await checkpoint(s.paired(id, { auditor, ...terms }));
    const tried = new Set(s.asked.map(({ version }) => version)).size;
    return { s, reading, noise, audited, tried };
  };
  const labelled = (log: string, label: Ruling) =>
    read(log).flatMap(({ kind, data }) =>
      kind === "verdict" && data.kind === "fail" && isString(data.solve)
        ? [[data.solve, label] as const]
        : [],
    );
  const settledOn = (log: string, id: string) =>
    settleReading(log, id, new Map(labelled(log, "solver-fail").slice(0, 1)));

  it("stops where the candidate is losing, with its A/A, its pairs and its settlement on those tasks", async () => {
    const table: Table = (version, side) => (version !== "t-1" && side !== "fresh" ? PASS : REJECTED);
    const lost = await screened("g-lost", table, { solves: 2 });
    expect([lost.reading, lost.tried, lost.s.asked.length]).toEqual([
      NO_STEP,
      SCREEN_TASKS,
      SCREEN_TASKS * 4,
    ]);
    expect(lost.noise).not.toBeNull();
    expect(lost.audited).toContain("t-1");
    const events = read(lost.s.log);
    expect(events.at(-1)?.data.screened).toBe(true);
    expect(lastReports(events).flatMap((one) => pairsReported(events, one))).toHaveLength(SCREEN_TASKS);
    expect(formatComparisonHistory(campaignOf(events).steps).join("\n")).toContain("screened early");
    expect(settledOn(lost.s.log, "g-lost")).toMatchObject({ versions: { length: SCREEN_TASKS }, short: [] });
  });

  it("solves every task where the candidate is ahead, and settles on all of them", async () => {
    const table: Table = (version, side, nth) =>
      side === "fresh" && (version !== "t-2" || nth === 0) ? PASS : REJECTED;
    const won = await screened("g-won", table, { solves: 2 });
    expect(won.reading).toBe("step");
    expect(won.audited).toContain("t-2");
    expect(settledOn(won.s.log, "g-won").versions).toHaveLength(twelve.length);
  });

  const losesTwo: Table = (version, side) =>
    side === "old" || (version !== "t-1" && version !== "t-2") ? PASS : REJECTED;
  const losesAll: Table = (_version, side) => (side === "old" ? PASS : REJECTED);
  const even: Table = (version, side) => (version === (side === "old" ? "t-2" : "t-1") ? REJECTED : PASS);

  it("goes on when wins and losses balance, when no screen applies, and once a later task has begun", async () => {
    const resumed = "g-resumed";
    for (const [id, table, more, tried] of [
      ["g-two", losesTwo, {}, SCREEN_TASKS],
      ["g-even", even, {}, twelve.length],
      ["g-whole", losesAll, { screen: twelve.length, test: "sign" }, twelve.length],
      ["g-none", losesAll, { screen: 0 }, twelve.length],
    ] as const) {
      const ran = await screened(id, table, more);
      expect([id, ran.tried]).toEqual([id, tried]);
      const screenedEarly = tried === SCREEN_TASKS ? true : undefined;
      expect(read(ran.s.log).at(-1)?.data.screened).toBe(screenedEarly);
      expect(fixedIn(read(ran.s.log), id)?.test).toBe("test" in more ? more.test : undefined);
    }
    const solves: Promise<Practised>[] = [];
    const later = await screened(resumed, losesTwo, {}, ({ log, old, solve }) => {
      const [first = ""] = publicDraw(read(log), twelve.slice(SCREEN_TASKS), resumed);
      solves.push(solve(first, old, resumed));
    });
    expect([(await Promise.all(solves)).length, later.tried]).toEqual([1, twelve.length]);
  });

  it("reads nothing where the cap or the check defects end the first tasks", async () => {
    const cap = { dollars: BILLED, reserve: BILLED };
    expect((await screened("g-cap", () => PASS, { cap })).reading).toBe(NOT_SCORED);
    expect((await screened("g-defects", () => REJECTED, { defects: 0 })).reading).toBe("check-defects");
  });

  it("promotes nothing when labels on the losses turn a screened stop into a winning score", async () => {
    const fourteen = Array.from({ length: SCREEN_TASKS + 4 }, (_, i) => `k-${String(i + 1)}`);
    const losses = new Set(["k-6", "k-7", "k-8", "k-9"]);
    const s = await setup([], (version, side, nth) =>
      side === "fresh" && losses.has(version) && nth === 0
        ? REJECTED
        : { ending: PASS, objective: side === "fresh" && !losses.has(version) ? 0.51 : 0.5 },
    );
    append(s.log, "campaign.opened", { starter: s.old, patience: 6 });
    append(s.log, "checker.read", { contract: "c", checks: "k", faults: [] });
    admitTasks(s.log, fourteen);
    const request = s.paired("g-labelled", {
      tasks: fourteen,
      starter: { dir: s.parent, digest: s.old },
      level: 0.05,
      defects: 4,
      screen: SCREEN_TASKS,
      objective: { direction: "higher", scale: "unit" },
      auditor: referee(s.log),
    });
    expect((await checkpoint(request)).reading).toBe(NO_STEP);
    const steps = campaignOf(read(s.log)).steps;
    expect(steps.find((one) => one.step === "comparison")?.tasks).toBe(SCREEN_TASKS);
    const settled = settleReading(s.log, request.id, new Map(labelled(s.log, "check-defect")));
    expect(settled.reading).toBe(NOT_SCORED);
    expect(settled.scored?.p).toBeLessThanOrEqual(0.05);
    expect(swapped(read(s.log), request.id)?.swapped).toBe(NOT_SCORED);
    expect(stopRule(read(s.log)).sinceStep).toBe(0);
    const harness = request.fresh.digest;
    append(s.log, "build.finished", { session: "b-1", harness, changed: true, ended: "finished" });
    const plan = {
      patience: 6,
      unprepared: false,
      practice: null,
      wanted: { target: 12, solves: 2, level: 0.05 },
      prompted: false,
      admits: [],
      left: null,
      promotions: null,
    };
    expect(nextAction(read(s.log), plan).move).not.toBe("promote");
  });
});
