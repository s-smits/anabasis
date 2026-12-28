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
  passesIn,
  predicted,
  swapped,
  toLabel,
} from "../src/campaign/comparison.ts";
import type { PassLabel, Ruling } from "../src/audit/agreement.ts";
import { climbReportData } from "../src/campaign/climb.ts";
import { campaignOf } from "../src/campaign/summary.ts";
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
import { draw, pairArms } from "../src/kernel/compare.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { append, type EventKind, type LogEvent, read } from "../src/kernel/log.ts";
import { Refused, stopRule } from "../src/campaign/admission.ts";
import { lastReports, latestBuilt, pairsReported, poolOf, spent } from "../src/kernel/reports.ts";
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
  readonly billed?: number | null;
}
type Table = (version: string, side: Side, nth: number, digest: string) => Ending | Used;

const FIXTURE = new URL("./fixtures/harness-min", import.meta.url).pathname;
const CONTRACT: Contract = {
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
    const {
      ending,
      turns = 10,
      objective,
      billed = BILLED,
    }: Used = "ending" in ended ? ended : { ending: ended };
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
    record("solve.finished", { solve: id, ending, tokens: { output }, turns, billed, seconds: 60 });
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
        retained: null,
        families: {
          f1: { frontier: { wins: 2, losses: 0, ties: 0 } },
          f2: { frontier: { wins: 2, losses: 0, ties: 0 } },
        },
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
        thrift: true,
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
    expect(stopRule(read(s.log))).toEqual({ sinceStep: 1, stop: false });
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

  it("sets every rejection aside where no reviewer is seated, which reads not scored, and reads it once a person has labelled them", async () => {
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
    expect(stopRule(read(s.log))).toMatchObject({ sinceStep: 1 });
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
      expect(stopRule(read(defect.log))).toMatchObject({ sinceStep: 1 });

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
    await expect(checkpoint(s.paired("g0"))).rejects.toThrow(
      `then wrote nothing for its last 1 task (${LIMITED.reason})`,
    );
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
    const tries = (version: string) => s.asked.filter((one) => one.version === version).length;
    const before: number[] = [];
    const reader = referee(s.log, ruled);
    const auditor = async (solve: string, version: string) => {
      before.push(tries(version));
      return await reader(solve, version);
    };
    const report = await s.built("b-1", { auditor, defects: 1, objective });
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
    expect([...new Set([...before, tries(last)])]).toEqual([4]);
    expect(stopRule(read(s.log))).toEqual({ sinceStep: 1, stop: false });
  });

  it("counts every harness without a step towards the stop, also where nobody answered or every answer was valid", async () => {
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
      expect(stopRule(read(s.log))).toEqual({ sinceStep: 1, stop: false });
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
  const PROSE = { code: 0, judge: 1, marks: true } as const;
  const judging = (
    log: string,
    better: string,
    broken = new Set<string>(),
    shares: readonly [old: number, fresh: number] = [0.5, 1],
  ): Judging => ({
    weights: PROSE,
    reviewer: "faux/faux-judge",
    mark: async (version, { comparison, solve }) => {
      if (broken.delete(solve)) throw new Error("the judge's login is at its limit");
      const harness = ranUnder(read(log)).find(({ id }) => id === solve)?.under.harness;
      const share = shares[harness === better ? 1 : 0];
      append(log, "referee.marks", { comparison, task: version, solve, reader: "j", share, marks: [] });
    },
  });
  const marksIn = (log: string) => read(log).filter(({ kind }) => kind === "referee.marks").length;
  const twenty = Array.from({ length: 20 }, (_, i) => `t-${String(i + 1).padStart(2, "0")}`);

  it("reads a step that the marks alone carry, asks nothing more for its A/A, and locks its terms", async () => {
    const all: Table = () => PASS;
    const plain = await compared(all);
    expect(plain.report.reading).toBe(NO_STEP);
    for (const [shares, reading, informativePairs] of [
      [[0.5, 1], "step", { old: HELD.length, fresh: 0 }],
      [[0.5, 0.5], NO_STEP, { old: HELD.length, fresh: HELD.length }],
      [[1, 1], NO_STEP, { old: 0, fresh: 0 }],
    ] as const) {
      const s = await setup([], all);
      const judge = judging(s.log, s.paired("g-judged").fresh.digest, new Set(), shares);
      const report = await checkpoint(s.paired("g-judged", { judge }));
      expect([report.reading, report.valid?.informative]).toEqual([reading, informativePairs]);
      expect(report.noise).toMatchObject({ judging: "measured", wins: 0, losses: 0 });
      const fixed = fixedIn(read(s.log), "g-judged");
      expect(fixed?.judge).toEqual(PROSE);
      expect(fixed === null ? null : judgingLeft(read(s.log), fixed).size).toBe(0);
      expect(marksIn(s.log)).toBe(HELD.length * 4);
      const later = lastReports(read(s.log)).flatMap((one) => pairsReported(read(s.log), one));
      expect(later.map(({ marked }) => marked)).toEqual(
        HELD.map(() => ({
          code: null,
          shares: { old: [shares[0], shares[0]], fresh: [shares[1], shares[1]] },
        })),
      );
    }
  });

  it("weighs a code score and a share alike and says which of the two carried the pair", async () => {
    const item = { id: "clarity", kind: "judge", criterion: "Explain each choice clearly." } as const;
    const rubric = { quantity: "mixed", direction: "higher", scale: "unit" } as const;
    const mixed = { ...PROSE, code: 1 };
    expect([
      judgeWeightsFor(undefined),
      judgeWeightsFor({ ...rubric, items: [{ id: "acc", weight: 1 }] }),
      judgeWeightsFor({ ...rubric, items: [item] }),
      judgeWeightsFor({ ...rubric, items: [{ id: "acc", weight: 0.5 }, item] }),
    ]).toEqual([undefined, undefined, PROSE, mixed]);
    for (const [code, shares, reading, carried] of [
      [[0.5, 0.5], [0.5, 1], "step", { code: [0, 0], judge: [4, 0] }],
      [[0.5, 0.75], [0.5, 0.5], "step", { code: [4, 0], judge: [0, 0] }],
      [[0.5, 0.625], [1, 0.5], NO_STEP, { code: [0, 0], judge: [0, 4] }],
      [[0.25, 1], [0.75, 0.5], "step", { code: [4, 0], judge: [0, 0] }],
    ] as const) {
      const s = await setup([], (_version, side) => ({
        ending: PASS,
        objective: code[side === "fresh" ? 1 : 0],
      }));
      const judge = judging(s.log, s.paired("g-mixed").fresh.digest, new Set(), shares);
      const report = await checkpoint(
        s.paired("g-mixed", {
          judge: { ...judge, weights: mixed },
          objective: { direction: "higher", scale: "unit" },
        }),
      );
      expect(report).toMatchObject({ reading, carried: { validity: [0, 0], ...carried } });
    }
  });

  it("refuses to go on with a comparison that began under votes between two answers", async () => {
    const s = await setup([], () => PASS);
    const judge = { ...judging(s.log, ""), weights: { code: 0, judge: 1, step: 0.15 } };
    await expect(checkpoint(s.paired("g-votes", { judge }))).rejects.toThrow("continue it at its own commit");
    const started = s.paired("g-votes-resume", { judge: judging(s.log, "") });
    append(s.log, COMPARISON_STARTED, {
      session: started.id,
      old: started.old.digest,
      fresh: started.fresh.digest,
      starter: started.starter.digest,
      setting: started.setting,
      tasks: [...started.tasks],
      solves: started.solves,
      level: started.level,
      defects: started.defects,
      cap: null,
      judge: { weights: { code: 0, judge: 1, step: 0.15 }, reviewer: judge.reviewer },
    });
    await expect(checkpoint(started)).rejects.toThrow("continue it at its own commit");
    expect(s.asked).toHaveLength(0);
    expect(marksIn(s.log)).toBe(0);
  });

  it("asks once more for missing marks, then stops, and goes on from its log without solving again", async () => {
    const s = await setup([], () => PASS);
    const fresh = s.paired("g-resume").fresh.digest;
    const refusing = (times: number): Judging => {
      const silent = new Set<string>();
      const broken = judging(s.log, fresh, silent);
      let [left, mute] = [times, ""];
      return {
        ...broken,
        mark: async (version, asked, kill) => {
          mute ||= asked.solve;
          if (mute === asked.solve && left > 0) {
            left -= 1;
            silent.add(mute);
          }
          await broken.mark(version, asked, kill);
        },
      };
    };
    const asking = (id: string, times: number) => checkpoint(s.paired(id, { judge: refusing(times) }));
    expect((await asking("g-once", 1)).reading).toBe("step");
    await expect(asking("g-resume", 2)).rejects.toThrow("the judge marked no point of 1 answer,");
    const [solvesBefore, markedBefore] = [s.asked.length, marksIn(s.log)];
    const report = await checkpoint(s.paired("g-resume", { judge: judging(s.log, fresh) }));
    expect(s.asked).toHaveLength(solvesBefore);
    expect(marksIn(s.log)).toBe(markedBefore + 1);
    expect(report.reading).toBe("step");
  });

  it("stops each of its two rounds after three silent answers, and at the first refusal no retry clears", async () => {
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
        mark: async (...one) => {
          calls += 1;
          if (calls % answers !== 0) throw new Error(said);
          await judge.mark(...one);
        },
      };
      await expect(
        checkpoint(s.paired(`g-silent-${String(at)}`, { judge: silent, concurrency: 1 })),
      ).rejects.toThrow("the judge marked no point of");
      asked.push(calls);
    }
    expect(asked).toEqual([6, 1, 16 + 11]);
  });

  it("marks answers of the same task sequentially while running as many task lanes as the remaining budget fits", async () => {
    for (const [room, marks, atOnce] of [
      [2.5, 1, 1],
      [6, 3, 3],
      [10, 5, 4],
    ] as const) {
      const s = await setup([], () => PASS);
      for (const [share, billed] of [
        [1, 0.5],
        [null, 1.5],
      ] as const) {
        append(s.log, "referee.marks", { comparison: "prior", share, billed });
      }
      const id = "g-lanes";
      const judge = judging(s.log, s.paired(id).fresh.digest);
      const activeTasks = new Set<string>();
      let [open, most, sameTaskOverlap] = [0, 0, false];
      const mark: Judging["mark"] = async (version, asked, kill) => {
        if (activeTasks.has(version)) sameTaskOverlap = true;
        activeTasks.add(version);
        open += 1;
        most = Math.max(most, open);
        await Bun.sleep(1);
        await judge.mark(version, asked, kill);
        append(s.log, "referee.brief", { comparison: id, task: version, reader: "j", billed: 2 });
        open -= 1;
        activeTasks.delete(version);
      };
      const cap = { dollars: HELD.length * 4 * BILLED + room, reserve: 1 };
      const report = await checkpoint(s.paired(id, { judge: { ...judge, mark }, concurrency: 4, cap }));
      expect(report.capped).toBe(true);
      expect([marksIn(s.log) - 2, most, sameTaskOverlap]).toEqual([marks, atOnce, false]);
    }
  });

  it("marks each answer as soon as its solve passes and strictly sequentially per task", async () => {
    const s = await setup([], () => PASS);
    const base = s.paired("g-ahead", { concurrency: 2 });
    const judge = judging(s.log, base.fresh.digest);
    const open = new Set<string>();
    const markStarted = Promise.withResolvers<void>();
    let [solving, beside, overlap] = [0, 0, false];
    let heldSecondSolve = false;
    await checkpoint({
      ...base,
      solve: async (version, harness, comparison, kill) => {
        solving += 1;
        try {
          if (!heldSecondSolve && s.asked.length === 1) {
            heldSecondSolve = true;
            await markStarted.promise;
          }
          return await base.solve(version, harness, comparison, kill);
        } finally {
          solving -= 1;
        }
      },
      judge: {
        ...judge,
        mark: async (version, asked, kill) => {
          overlap ||= open.has(version);
          open.add(version);
          if (solving > 0) beside += 1;
          markStarted.resolve();
          await judge.mark(version, asked, kill);
          open.delete(version);
        },
      },
    });
    expect(overlap).toBe(false);
    expect(marksIn(s.log)).toBe(16);
    expect(beside).toBeGreaterThan(0);
  });

  it("awaits in-flight marks before rejecting on kill or solve throw, and resumes without duplicate marks", async () => {
    for (const stop of ["kill", "throw"] as const) {
      const stopped = await setup([], () => PASS);
      const stopBase = stopped.paired(`g-stop-${stop}`, { concurrency: 2 });
      const stopJudge = judging(stopped.log, stopBase.fresh.digest);
      const kill = new AbortController();
      const markEntered = Promise.withResolvers<void>();
      const releaseMark = Promise.withResolvers<void>();
      let [flying, began] = [0, 0];
      let triggered = false;
      const run = checkpoint({
        ...stopBase,
        kill: kill.signal,
        solve: async (version, harness, comparison, sig) => {
          if (!triggered && stopped.asked.length === 1) {
            triggered = true;
            await markEntered.promise;
            queueMicrotask(() => releaseMark.resolve());
            if (stop === "throw") throw new Error(STOPS);
            kill.abort();
          }
          return await stopBase.solve(version, harness, comparison, sig);
        },
        judge: {
          ...stopJudge,
          mark: async (version, asked, sig) => {
            began += 1;
            flying += 1;
            markEntered.resolve();
            try {
              await releaseMark.promise;
              if (!sig.aborted) await stopJudge.mark(version, asked, sig);
            } finally {
              flying -= 1;
            }
          },
        },
      });
      await expect(run).rejects.toThrow(stop === "throw" ? STOPS : "was killed");
      expect(flying).toBe(0);
      expect(began).toBeGreaterThan(0);
      const size = read(stopped.log).length;
      await Promise.resolve();
      expect(read(stopped.log)).toHaveLength(size);
      await checkpoint({ ...stopBase, kill: undefined, judge: stopJudge });
      const marked = read(stopped.log)
        .filter(({ kind }) => kind === "referee.marks")
        .map(({ data }) => data.solve);
      expect(marked).toHaveLength(16);
      expect(new Set(marked).size).toBe(16);
    }
  });

  it("still marks check-defect tasks while skipping marks on lost-solve tasks", async () => {
    const order = draw(HELD, HELD.length, "g-def-lost");
    const firstTask = order[0] ?? "s1";
    const secondTask = order[1] ?? "s2";
    const defLost = await setup([], (version, side, nth) => {
      if (version === firstTask && side === "old" && nth === 1) return REJECTED;
      if (version === secondTask && side === "fresh" && nth === 0) {
        return { outcome: "non-result", kind: "check", reason: "x" };
      }
      return PASS;
    });
    const defBase = defLost.paired("g-def-lost");
    const defJudge = judging(defLost.log, defBase.fresh.digest);
    const defReport = await checkpoint({
      ...defBase,
      judge: defJudge,
      auditor: referee(defLost.log, { [firstTask]: "check-defect" }),
    });
    const marksByTask = Map.groupBy(
      read(defLost.log).filter(({ kind }) => kind === "referee.marks"),
      ({ data }) => (isString(data.task) ? data.task : ""),
    );
    expect(marksByTask.get(firstTask)).toHaveLength(3);
    expect(marksByTask.get(secondTask) ?? []).toHaveLength(0);
    expect(defReport.short).toContain(secondTask);

    const queuedOrder = draw(HELD.slice(0, 2), 2, "g-short-queued");
    const evenTask = queuedOrder[0] ?? "s1";
    const q = await setup([], (version, side, nth) =>
      version === evenTask && side === "fresh" && nth === 1
        ? { outcome: "non-result", kind: "check", reason: "x" }
        : PASS,
    );
    const qBase = q.paired("g-short-queued", { tasks: HELD.slice(0, 2), concurrency: 1 });
    const qJudge = judging(q.log, qBase.fresh.digest);
    const holdFirst = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let [qCalls, evenSeen] = [0, 0];
    await checkpoint({
      ...qBase,
      solve: async (version, harness, comparison, sig) => {
        if (version === evenTask) {
          evenSeen += 1;
          if (evenSeen === 2) await holdFirst.promise;
          if (evenSeen === 3) queueMicrotask(() => releaseFirst.resolve());
        }
        return await qBase.solve(version, harness, comparison, sig);
      },
      judge: {
        ...qJudge,
        mark: async (version, asked, sig) => {
          qCalls += 1;
          if (version === evenTask && qCalls === 1) {
            holdFirst.resolve();
            await releaseFirst.promise;
          }
          await qJudge.mark(version, asked, sig);
        },
      },
    });
    const evenMarks = read(q.log).filter(
      ({ kind, data }) => kind === "referee.marks" && data.task === evenTask,
    );
    expect(evenMarks).toHaveLength(1);

    const resOrder = draw(HELD.slice(0, 2), 2, "g-short-resume");
    const oddTask = resOrder[1] ?? "s2";
    const r = await setup([], (version, side, nth) =>
      version === oddTask && side === "fresh" && nth === 0
        ? { outcome: "non-result", kind: "check", reason: "x" }
        : PASS,
    );
    const rBase = r.paired("g-short-resume", { tasks: HELD.slice(0, 2), concurrency: 1 });
    const rJudge = judging(r.log, rBase.fresh.digest);
    const killRes = new AbortController();
    let oddOld = 0;
    await expect(
      checkpoint({
        ...rBase,
        kill: killRes.signal,
        judge: rJudge,
        solve: async (version, harness, comparison, sig) => {
          const out = await rBase.solve(version, harness, comparison, sig);
          if (version === oddTask && harness.digest === rBase.old.digest) {
            oddOld += 1;
            if (oddOld === 1) killRes.abort();
          }
          return out;
        },
      }),
    ).rejects.toThrow("was killed");
    await checkpoint({ ...rBase, kill: undefined, judge: rJudge });
    expect(
      read(r.log).filter(({ kind, data }) => kind === "referee.marks" && data.task === oddTask),
    ).toHaveLength(0);
  });

  it("awaits own marks before refusing or stopping on tight cap, and never falsely caps while another lane marks", async () => {
    for (const [markBill, expectedSolves, expectedKill] of [
      [0.5, 4, false],
      [5, 2, false],
      [0.5, 2, true],
    ] as const) {
      let nth = 0;
      const s = await setup([], () => {
        nth += 1;
        return { ending: PASS, billed: nth === 2 ? 120 : BILLED };
      });
      append(s.log, "referee.marks", { comparison: "prior", share: 1, billed: 5 });
      const base = s.paired("g-tight-own", { concurrency: 1, cap: { dollars: 136, reserve: 10 } });
      const judge = judging(s.log, base.fresh.digest);
      const kill = new AbortController();
      const live = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let calls = 0;
      const run = checkpoint({
        ...base,
        kill: expectedKill ? kill.signal : undefined,
        solve: async (version, harness, comparison, sig) => {
          if (s.asked.length === 1) {
            await live.promise;
            queueMicrotask(() => {
              if (expectedKill) kill.abort();
              release.resolve();
            });
          }
          return await base.solve(version, harness, comparison, sig);
        },
        judge: {
          ...judge,
          mark: async (version, asked, sig) => {
            calls += 1;
            if (calls === 1) {
              live.resolve();
              await release.promise;
            }
            await judge.mark(version, asked, sig);
            append(s.log, "referee.brief", {
              comparison: "g-tight-own",
              task: version,
              reader: "j",
              billed: markBill,
            });
          },
        },
      });
      if (expectedKill) {
        await expect(run).rejects.toThrow("was killed");
      } else {
        const report = await run;
        expect(report.capped).toBe(true);
      }
      expect(s.asked).toHaveLength(expectedSolves);
    }

    const crossOrder = draw(HELD.slice(0, 2), 2, "g-cross-lane");
    const taskA = crossOrder[0] ?? "s1";
    const taskB = crossOrder[1] ?? "s2";
    const taskCounts = new Map<string, number>();
    const cross = await setup([], (version) => {
      const seen = (taskCounts.get(version) ?? 0) + 1;
      taskCounts.set(version, seen);
      if (version === taskA && seen === 3) return { ending: LATE, billed: 53 };
      return { ending: version === taskA && seen === 4 ? LATE : PASS, billed: 1 };
    });
    append(cross.log, "referee.marks", { comparison: "prior", share: 1, billed: 5 });
    const crossBase = cross.paired("g-cross-lane", {
      tasks: HELD.slice(0, 2),
      concurrency: 2,
      cap: { dollars: 64, reserve: 3 },
    });
    const crossJudge = judging(cross.log, crossBase.fresh.digest);
    const bDone = Promise.withResolvers<void>();
    const releaseBMark = Promise.withResolvers<void>();
    let [bMarks, aCount] = [0, 0];
    const crossReport = await checkpoint({
      ...crossBase,
      solve: async (version, harness, comparison, sig) => {
        if (version === taskA) {
          aCount += 1;
          if (aCount === 3) {
            await bDone.promise;
            setTimeout(() => releaseBMark.resolve(), 0);
          }
        }
        return await crossBase.solve(version, harness, comparison, sig);
      },
      judge: {
        ...crossJudge,
        mark: async (version, asked, sig) => {
          if (version === taskB) {
            bMarks += 1;
            if (bMarks === 4) {
              bDone.resolve();
              await releaseBMark.promise;
            }
          }
          await crossJudge.mark(version, asked, sig);
          append(cross.log, "referee.brief", {
            comparison: "g-cross-lane",
            task: version,
            reader: "j",
            billed: 0.1,
          });
        },
      },
    });
    expect(crossReport.capped).toBe(false);
    expect(cross.asked).toHaveLength(8);
    expect(marksIn(cross.log)).toBe(7);
  });

  it("preserves a fatal judge error over a later Referee fault, and recovers in finish after tripping ahead", async () => {
    const s = await setup([], (version, side, nth) =>
      version === HELD[0] && side === "old" && nth === 1 ? REJECTED : PASS,
    );
    const base = s.paired("g-fatal-vs-ref", { concurrency: 1 });
    const judge = judging(s.log, base.fresh.digest);
    const fatalMsg = "the model is not supported";
    let auditCalls = 0;
    const ruleFail = referee(s.log, {});
    await expect(
      checkpoint({
        ...base,
        auditor: async (solve, task) => {
          auditCalls += 1;
          if (auditCalls === 1) throw new Error("audit hiccup");
          return await ruleFail(solve, task);
        },
        judge: {
          ...judge,
          mark: async () => {
            throw new Error(fatalMsg);
          },
        },
      }),
    ).rejects.toThrow(fatalMsg);

    const rec = await setup([], () => PASS);
    const recBase = rec.paired("g-trip-recover", { concurrency: 1 });
    const recJudge = judging(rec.log, recBase.fresh.digest);
    let attempts = 0;
    const recReport = await checkpoint({
      ...recBase,
      judge: {
        ...recJudge,
        mark: async (version, asked, sig) => {
          attempts += 1;
          if (attempts <= 3) throw new Error("the judge's session ended");
          await recJudge.mark(version, asked, sig);
        },
      },
    });
    expect(recReport.reading).toBe("step");
    expect(marksIn(rec.log)).toBe(16);
    expect(attempts).toBe(19);
  });

  it("reads a comparison whose last marks spend the budget down, and stops on a kill while marking", async () => {
    const s = await setup([], () => PASS);
    append(s.log, "campaign.opened", { budget: { dollars: 1000, reserve: 2 } });
    const judge = judging(s.log, s.paired("g-spent").fresh.digest);
    let left = HELD.length * 4;
    const spending: Judging = {
      ...judge,
      mark: async (version, asked, kill) => {
        await judge.mark(version, asked, kill);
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
    const steady = judging(k.log, k.paired("g-kill").fresh.digest);
    let asked = 0;
    const killing: Judging = {
      ...steady,
      mark: async () => {
        asked += 1;
        kill.abort();
        throw new Error("aborted");
      },
    };
    const request = k.paired("g-kill", { judge: killing, kill: kill.signal, concurrency: 1 });
    await expect(checkpoint(request)).rejects.toThrow("the comparison was killed");
    expect(asked).toBe(1);
    expect((await checkpoint(k.paired("g-kill", { judge: steady }))).reading).toBe("step");
  });

  it("marks every valid answer at each stage, also where only one side finished the task", async () => {
    const runTwenty = async (id: string, winner: "old" | "fresh") => {
      const s = await setup([], (version, side) =>
        version === twenty[0] && side === "fresh" ? { outcome: "fail", kind: "no-answer" } : PASS,
      );
      admitTasks(s.log, twenty);
      const req = s.paired(id, { tasks: twenty, screen: 10 });
      const report = await checkpoint({ ...req, judge: judging(s.log, req[winner].digest) });
      return { log: s.log, report };
    };
    const stopped = await runTwenty("g-s1-stop", "old");
    const advanced = await runTwenty("g-s2-full", "fresh");
    const said = ({ log, report }: typeof stopped) => [
      report.reading,
      report.versions.length,
      report.noise?.judging,
      marksIn(log),
    ];
    expect(said(stopped)).toEqual([NO_STEP, 10, "measured", 9 * 4 + 2]);
    expect(said(advanced)).toEqual(["step", 20, "measured", 19 * 4 + 2]);
    expect(climbReportData(read(stopped.log)).controls).toHaveLength(1);
    const settled = settleReading(stopped.log, "g-s1-stop", new Map());
    expect([settled.reading, settled.noise?.judging]).toEqual([NO_STEP, "measured"]);
    expect(settled.settled).not.toBe("unsettled");
  });

  it("promotes nine small leads over four large losses at any price, unless they cost finished work, and keeps the price limit of older logs", async () => {
    type Price = (at: number, nth: number) => number | null;
    interface Case {
      readonly late?: (at: number, side: string, nth: number) => boolean;
      readonly price?: Price;
      readonly reference?: Price;
      readonly leads?: number;
    }
    const usual: Price = () => BILLED;
    const times =
      (factor: number): Price =>
      () =>
        BILLED * factor;
    const run = async (id: string, { late, price = usual, reference = usual, leads = 9 }: Case) => {
      const s = await setup([], (version, side, nth) => {
        const at = twenty.indexOf(version);
        return {
          ending: late?.(at, side, nth) === true ? LATE : PASS,
          billed: (side === "fresh" ? price : reference)(at, nth),
        };
      });
      admitTasks(s.log, twenty);
      const fresh = s.paired(id).fresh.digest;
      const report = await checkpoint(
        s.paired(id, {
          tasks: twenty,
          level: 0.15,
          judge: {
            ...judging(s.log, fresh),
            mark: async (version, { comparison, solve }) => {
              const at = twenty.indexOf(version);
              const mine = ranUnder(read(s.log)).find((one) => one.id === solve)?.under.harness === fresh;
              const share = mine && at < 13 ? (at < leads ? 0.6 : 0.1) : 0.5;
              append(s.log, "referee.marks", {
                comparison,
                task: version,
                solve,
                reader: "j",
                share,
                marks: [],
              });
            },
          },
        }),
      );
      return { log: s.log, report };
    };
    const lead = { wins: 9, losses: 4, ties: 7, test: "sign" };
    const half = (at: number, side: string, nth: number) => side === "old" && at < 9 && nth === 0;
    const none = (_at: number, side: string) => side === "old";
    const once =
      (nth: number): Price =>
      (at, one) =>
        at === 0 && one === nth ? BILLED * 50 : BILLED;
    const steps: readonly (readonly [string, Case, JsonObject])[] = [
      ["g-cheaper", { price: times(0.5) }, lead],
      ["g-modest", { price: times(1.15) }, lead],
      ["g-unknown-new", { price: (at) => (at === 0 ? null : BILLED * 2) }, lead],
      ["g-unknown-old", { price: times(2), reference: (at) => (at === 0 ? null : BILLED) }, lead],
      ["g-in-proportion", { late: half, price: times(1.61) }, lead],
      ["g-alone", { late: none, price: times(2) }, { wins: 20, losses: 0 }],
      ["g-one-fewer", { late: (at, side) => side === "fresh" && at === 9 }, lead],
      ["g-control-first", { reference: once(0) }, lead],
      ["g-control-second", { reference: once(1) }, lead],
    ];
    const priced = (id: string, log: string) => {
      const events = read(log).map((one) =>
        one.kind === "comparison.started"
          ? { ...one, data: { ...one.data, priced: true, margin: true } }
          : one,
      );
      const fixed = fixedIn(events, id);
      if (fixed === null) throw new Error(`${id} did not start`);
      const replayed = compareLog(events, fixed, NO_LABELS);
      const shown = campaignOf(
        events.map((one) =>
          one.kind === "comparison.reported"
            ? { ...one, data: { ...one.data, reading: replayed.reading, scored: { ...replayed.scored } } }
            : one,
        ),
      ).steps.flatMap((one) => (one.step === "comparison" ? [[one.vetoed, one.dearer]] : []));
      return { replayed, shown };
    };
    for (const [id, one, scored] of steps) {
      const { report, log } = await run(id, one);
      for (const { reading, scored: got, noise } of [report, priced(id, log).replayed]) {
        expect([id, reading, got]).toMatchObject([id, "step", scored]);
        expect([id, got?.vetoed, noise?.vetoed]).toEqual([id, undefined, undefined]);
      }
    }
    const costly = await run("g-costly", {
      late: (at, side) => side === "fresh" && at >= 9 && at < 13,
      price: times(2),
    });
    expect(costly.report).toMatchObject({ reading: NO_STEP, scored: { ...lead, vetoed: true } });
    expect(costly.report.scored?.dearer).toBeUndefined();
    const refused: readonly (readonly [string, Case, JsonObject, string, boolean])[] = [
      ["g-dearer", { price: times(1.26) }, lead, "step", true],
      ["g-overpaid", { late: half, price: times(1.62) }, lead, "step", true],
      ["g-behind", { price: times(1.26), leads: 4 }, { wins: 4, losses: 9 }, NO_STEP, false],
      [
        "g-nothing",
        { late: () => true, price: times(1.26) },
        { wins: 0, losses: 0, ties: 20 },
        NO_STEP,
        false,
      ],
    ];
    for (const [id, one, scored, reading, stopped] of refused) {
      const { report, log } = await run(id, one);
      expect([id, report]).toMatchObject([id, { reading, scored }]);
      expect([id, report.scored?.vetoed, report.scored?.dearer]).toEqual([id, undefined, undefined]);
      const { replayed, shown } = priced(id, log);
      expect([id, replayed]).toMatchObject([
        id,
        { reading: NO_STEP, scored: { ...scored, vetoed: true, dearer: true } },
      ]);
      expect([id, shown]).toEqual([id, [[false, stopped]]]);
    }
    const led = await run("g-led", {});
    expect(led.report.scored?.p).toBeCloseTo(0.1334, 4);
    const older = read(led.log).map((one) => {
      const { test: _sign, ...terms } = one.data;
      return one.kind === "comparison.started" ? { ...one, data: terms } : one;
    });
    const began = fixedIn(older, "g-led");
    expect(began === null ? null : compareLog(older, began, NO_LABELS).scored.test).toBeUndefined();
  });

  it("counts the tasks with room apart from the ones that kept a pair", async () => {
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
    const report = await checkpoint(
      uncoupled.paired("g-uncouple", { tasks: ten, objective: { direction: "higher" } }),
    );
    expect([report.versions.length, report.valid?.informative.old]).toEqual([4, 10]);
  });

  it("still reads the votes, sign tests and vetoes of older logs", async () => {
    const run = await setup([], (version, side) => ({
      ending: PASS,
      objective: twenty.indexOf(version) < 4 ? (side === "old" ? 0.8 : 0.6) : 0.5,
    }));
    admitTasks(run.log, twenty);
    await checkpoint(
      run.paired("g-veto", { tasks: twenty, objective: { direction: "higher", scale: "unit" } }),
    );
    const weights = { code: 1, judge: 1, step: 0.05, tieBreak: true };
    for (const [test, vetoed] of [
      ["sign", true],
      [undefined, undefined],
    ] as const) {
      const events = read(run.log).flatMap((one): LogEvent[] =>
        one.kind === COMPARISON_REPORTED
          ? []
          : one.kind === COMPARISON_STARTED
            ? [{ ...one, data: { ...one.data, judge: { weights }, ...keyIfDefined("test", test) } }]
            : [one],
      );
      const fixed = fixedIn(events, "g-veto");
      if (fixed === null) throw new Error("the comparison has no terms");
      const votes = [...judgingLeft(events, fixed).values()].map(
        ({ task, solve, against = "" }): LogEvent => ({
          at: "2026-12-20T00:00:00.000Z",
          kind: "referee.pair",
          data: { comparison: "g-veto", task, solve, old: against, judge: 1, holistic: 1 },
        }),
      );
      const { scored } = compareLog([...events, ...votes], fixed, NO_LABELS);
      expect([scored.wins, scored.losses, scored.test, scored.vetoed]).toEqual([16, 4, test, vetoed]);
    }

    const event = (at: string, kind: EventKind, data: JsonObject): LogEvent => ({ at, kind, data });
    const terms = { starter: "h0", level: 0.1, test: "sign" };
    const tally = (sign: number) => [
      ...Array<number>(10).fill(50 * sign),
      ...Array<number>(2).fill(-1000),
      ...Array<number>(8).fill(0),
    ];
    const control = { session: "g-aa", old: "h0", fresh: "h1", ...terms };
    const reported = {
      ...control,
      reading: "step",
      scored: { wins: 14, losses: 0, ties: 6, differences: Array<number>(14).fill(50), test: "sign" },
      noise: { wins: 10, losses: 2, ties: 8, differences: tally(1), test: "sign", vetoed: true },
    };
    const controls = climbReportData([
      event("2026-12-20T00:00:00.000Z", COMPARISON_STARTED, control),
      event("2026-12-20T00:01:00.000Z", COMPARISON_REPORTED, reported),
    ]).controls;
    expect(controls[0]).toMatchObject({ rawStep: true, vetoed: true, step: false });
    expect(reportLine(reported, "sign")).not.toContain("false positive");

    const check = { session: "g-st", old: "h1", fresh: "h0", ...terms };
    const { epochs } = climbReportData([
      event("2026-12-20T00:00:00.000Z", "harness.promoted", { harness: "h1", from: "h0" }),
      event("2026-12-20T00:01:00.000Z", COMPARISON_STARTED, check),
      event("2026-12-20T00:02:00.000Z", COMPARISON_REPORTED, {
        ...check,
        reading: NO_STEP,
        scored: { wins: 0, losses: 12, ties: 8, differences: tally(-1), test: "sign", vetoed: true },
      }),
    ]);
    expect(epochs.at(-1)?.confirmed).toBe(true);
  });

  it("promotes code-scored thrifty harnesses without loss, skips stage-1 screen when thrifty, keeps S1 off on marked exams, and counts thrifty A/A steps", async () => {
    const s = await setup([], (version, side) => {
      const idx = twenty.indexOf(version);
      return {
        ending: PASS,
        objective: side === "old" ? 0.8 : idx < 2 ? 0.78 : 0.8,
        billed: side === "old" ? 1 : 0.7,
      };
    });
    admitTasks(s.log, twenty);
    const report = await checkpoint(
      s.paired("g-thrift", {
        tasks: twenty,
        screen: 10,
        level: 0.15,
        objective: { direction: "higher", scale: "unit" },
      }),
    );
    expect(report.versions).toHaveLength(20);
    expect(report.reading).toBe("step");
    expect(report.scored?.thrifty).toBe(true);
    expect(report.scored?.vetoed).toBeUndefined();
    const events = read(s.log);
    expect(campaignOf(events).steps.find((one) => one.step === "comparison")?.thrifty).toBe(true);

    const marked = await setup([], (_version, side) => ({ ending: PASS, billed: side === "old" ? 1 : 0.5 }));
    admitTasks(marked.log, twenty);
    const markedReport = await checkpoint(
      marked.paired("g-marked-thrift", {
        tasks: twenty,
        level: 0.15,
        judge: {
          weights: { code: 0, judge: 1, marks: true },
          reviewer: "r",
          mark: async (version, asked) => {
            append(marked.log, "referee.marks", {
              comparison: asked.comparison,
              task: version,
              solve: asked.solve,
              share: 0.8,
              marks: [],
            });
          },
        },
      }),
    );
    expect(markedReport.reading).toBe(NO_STEP);
    expect(markedReport.scored?.thrifty).toBeUndefined();

    const aaEvent = (kind: EventKind, data: JsonObject): LogEvent => ({
      at: "2026-12-27T00:00:00.000Z",
      kind,
      data,
    });
    const aaReported: JsonObject = {
      session: "g-aa-thrift",
      old: "h0",
      fresh: "h1",
      starter: "h0",
      level: 0.15,
      reading: "step",
      scored: { wins: 0, losses: 0, ties: 16, p: 1, differences: Array<number>(16).fill(0), thrifty: true },
      noise: {
        wins: 0,
        losses: 0,
        ties: 16,
        p: 1,
        differences: Array<number>(16).fill(0),
        flips: 0,
        thrifty: true,
        thriftAble: true,
        thriftEither: true,
      },
    };
    const aaMirror: JsonObject = {
      ...aaReported,
      session: "g-aa-thrift-rev",
      noise: {
        wins: 0,
        losses: 0,
        ties: 16,
        p: 1,
        differences: Array<number>(16).fill(0),
        flips: 0,
        thriftAble: true,
        thriftEither: true,
      },
    };
    const controls = climbReportData([
      aaEvent(COMPARISON_STARTED, {
        session: "g-aa-thrift",
        old: "h0",
        fresh: "h1",
        starter: "h0",
        level: 0.15,
        thrift: true,
      }),
      aaEvent(COMPARISON_REPORTED, aaReported),
      aaEvent(COMPARISON_STARTED, {
        session: "g-aa-thrift-rev",
        old: "h0",
        fresh: "h1",
        starter: "h0",
        level: 0.15,
        thrift: true,
      }),
      aaEvent(COMPARISON_REPORTED, aaMirror),
    ]).controls;
    expect(controls[0]).toMatchObject({ able: true, step: true, either: true });
    expect(controls[1]).toMatchObject({ able: true, step: false, either: true });
    expect(reportLine(aaReported, "wilcoxon")).toContain("false positive");
  });
});
