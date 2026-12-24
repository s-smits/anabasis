import { type Condition, recordCondition, settingId } from "../src/kernel/solves.ts";
import { afterAll, describe, expect, it } from "bun:test";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseStep,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { CLAUDE_COMPACTED, CLAUDE_NATIVE_TOOL } from "../src/agent/backends/claude.ts";
import { crashedRun } from "../src/campaign/admission.ts";
import { campaignOf } from "../src/campaign/summary.ts";
import {
  build,
  building,
  type BuildRequest,
  layPractice,
  openingFor,
  type PracticeTask,
  type Practised,
  session,
  writeOpening,
} from "../src/builder/session.ts";
import {
  comparisonProgramUsageMap,
  exactPracticeSummary,
  HOME_TOOL_TREE,
  lastPractice,
  readSolveCalls,
  snapshot,
} from "../src/builder/store.ts";
import { MODE_PROMPTS, sandboxNotice } from "../src/builder/prompt.ts";
import { affords, BudgetExhausted } from "../src/campaign/opening.ts";
import { type Bench, listedPractice, PRACTICE_WAIT_SECONDS, practiceLeft } from "../src/builder/tools.ts";
import { formatKeys, readHarnessFiles, scanTaskLeaks } from "../src/harness/files.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { append, type EventKind, read, readCompact } from "../src/kernel/log.ts";
import { DELIVERABLES, keepAnswerFiles, textFiles } from "../src/kernel/answer-files.ts";
import { traceOf } from "../src/kernel/trace.ts";
import { latestBuilt, practiceRecords } from "../src/kernel/reports.ts";
import type { Ending } from "../src/kernel/solve.ts";
import { TOOL_TREE_DIR, TOOLS_SPEC_FILE } from "../src/meta/bundle-layout.ts";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  storedZip,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import {
  isFunction,
  isString,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
  keysIf,
  numberOf,
  textOf,
} from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { dirname, join } from "../src/meta/path.ts";
import { withFirstTurnCompaction } from "./helpers/examiner-seat.ts";
import type { AuditFinding } from "../src/audit/auditor.ts";
import type { AgentTool } from "../src/agent/session.ts";
import { publicResource, text, tool } from "../src/tools/answer.ts";
import { openHarness } from "../src/harness/programs.ts";
import { writeStarter } from "../src/harness/starter.ts";
import { CLOSED, osIsolationSupport } from "./helpers/wall.ts";
import { BUILT_COMMAND_SCRATCH_ROOT } from "../src/sandbox/policy.ts";
import { resolveCheckpoint } from "../tools/campaign/campaign.ts";
import { endCut } from "../tools/campaign/harness-builder.ts";
import { lay } from "./helpers/lay.ts";
import { waitFor } from "./helpers/processes.ts";

const BUILD_CALL = "build.call";
const BUILD_FINISHED = "build.finished";
const SOLVE_STARTED = "solve.started";
const SOLVE_FINISHED = "solve.finished";
const FEASIBLE = "task.feasible";
const READ_TRACE = "read_trace";
const READ_FILE = "read";
const WRITE_FILE = "write";
const GUIDE_PATH = "harness/agent/BUILT_AGENTS.md";

const FIXTURE = new URL("./fixtures/harness-min", import.meta.url).pathname;
const CHECK = "check-canary-51c2";
const REASON = "reason-canary-9d07";
const SETUP_CLAIM = "claim-setup-3e8";
const CONTRACT: Contract = {
  answerFormat: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
  conventions: "SI units.",
  rules: [{ id: "R1", statement: "The answer is the base times six." }],
  scope: "Fixture.",
};
const LIMITS = {
  wallSeconds: 600,
  turns: 12,
  shellDefaultSeconds: 30,
  shellMaxSeconds: 60,
  concurrency: 2,
  practiceSolves: 3,
};
const QUEUED_WALL_SECONDS = 10;
const TASKS: PracticeTask[] = [
  { version: "v1", task: { taskId: "t-1", family: "fixture", publicInput: { base: 7 } } },
  { version: "v2", task: { taskId: "t-2", family: "fixture", publicInput: { base: 9 } } },
];
const GUIDE = "Multiply before you record.\n";
const REJECTED = { outcome: "fail", kind: "rejected" } as const;
const KILLED: Practised = {
  solve: "s-killed",
  ending: { outcome: "non-result", kind: "killed", reason: "killed" },
};
const COST = { quantity: "cost", direction: "lower" } as const;
const QUALITY = { quantity: "quality", direction: "higher", scale: "unit" } as const;
const scored = (objective: NonNullable<Contract["objective"]>): Contract => ({ ...CONTRACT, objective });
const scratches: string[] = [];
const toolUse = { stopReason: "toolUse" } as const;
const call = (name: string, args: JsonObject) => fauxAssistantMessage(fauxToolCall(name, args), toolUse);
const edit = call(WRITE_FILE, { path: GUIDE_PATH, content: GUIDE });
const environment_notes = ["No compiler."];
const finish = call("finish", { note: "A shorter guide.", environment_notes });

afterAll(() => {
  for (const dir of scratches) rmSync(dir, { recursive: true, force: true });
});

const clockless = (context: string) =>
  context.replaceAll(/(?:\d+ min ?)?(?:\d+ s)? of 10 min active/gu, "0 s of 10 min active");

interface Arranged {
  readonly input?: readonly ("text" | "image")[];
  readonly endings?: readonly Ending[];
  readonly tree?: boolean;
  readonly check?: string;
  readonly contract?: Contract;
}
interface Logged {
  readonly version?: string;
  readonly harness?: string;
  readonly condition?: string;
  readonly task?: string;
  readonly started?: JsonObject;
  readonly calls?: readonly JsonObject[];
  readonly verdict?: JsonObject;
  readonly ending?: Ending;
  readonly finished?: JsonObject;
}

const practice = (tasks: string[], under?: "reference" | "harness") =>
  call("practice", { tasks, ...keyIfDefined("under", under) });
const guide = (content: string) => call(WRITE_FILE, { path: GUIDE_PATH, content });
const spec = (content: string) => call(WRITE_FILE, { path: "harness/agent/tools-spec.json", content });
const look = (path = "opening.md") => call(READ_FILE, { path });
const trace = (solve: string, more: JsonObject = {}) => call(READ_TRACE, { solve, ...more });
const overloaded = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" });
const move = (name: string, run: () => Promise<string> | string) =>
  tool({
    name,
    description: `Does ${name}.`,
    parameters: Type.Object({}),
    execute: async () => text(await run()),
  });
const opens =
  (gate: PromiseWithResolvers<void>, next = fauxAssistantMessage("Waiting for practice.")) =>
  () => {
    setTimeout(() => gate.resolve(), 30);
    return next;
  };
const untilAborted = async (kill: AbortSignal) => {
  const aborted = Promise.withResolvers<void>();
  kill.addEventListener("abort", () => aborted.resolve(), { once: true });
  if (!kill.aborted) await aborted.promise;
};

async function setup(
  responses: FauxResponseStep[],
  { endings = [], tree = false, check = CHECK, contract = CONTRACT, input = ["text"] }: Arranged = {},
) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ana-builder-")));
  scratches.push(scratch);
  const parent = join(scratch, "parent");
  const home = join(scratch, "home");
  const host = join(scratch, "host");
  const log = join(scratch, "log.jsonl");
  cpSync(FIXTURE, parent, { recursive: true });
  if (tree) {
    lay(parent, { ".toolchain/bin/hello": "#!/bin/sh\necho hello-from-the-tool-tree\n" });
    chmodSync(join(parent, ".toolchain", "bin", "hello"), 0o755);
  }
  mkdirSync(home);
  mkdirSync(host);
  const add = (kind: EventKind, data: JsonObject) => append(log, kind, data);
  for (const version of ["v0", "v1", "v2", "v3"]) {
    add("task.proposed", { version, claim: { grade: 3, stops: SETUP_CLAIM } });
    add("task.gate", { version, gate: 1, outcome: "passed" });
  }
  add("task.state", { version: "v1", state: "released" });
  add("task.state", { version: "v2", state: "released" });
  const { digest } = await openHarness(parent);
  const condition = (task: string, harness: string): Condition => ({
    contract: "c1",
    harness,
    task,
    model: "faux/faux-solver",
    effort: "medium",
    prices: { "faux/faux-solver": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
    runtime: {},
    compaction: "off",
    solverTools: harness,
    verifierTools: "t1",
    sandbox: "p1",
    limits: LIMITS,
    host: "h1",
    side: "test",
  });
  const solve = (id: string, made: Logged = {}) => {
    const { version = "v1", harness = digest, task = "t", ending = { outcome: "pass" } } = made;
    const ran = made.condition ?? recordCondition(log, condition(version, harness));
    add(SOLVE_STARTED, { solve: id, condition: ran, task, ...made.started });
    for (const each of made.calls ?? []) add("solve.call", { solve: id, isError: false, text: "", ...each });
    if (made.verdict !== undefined) add("verdict", { solve: id, kind: "pass", ...made.verdict });
    add(SOLVE_FINISHED, { solve: id, ending, ...made.finished });
    return { solve: id, ending };
  };
  let solves = 0;
  const solved = (version: string, harness: string, ending: Ending) => {
    solves += 1;
    const id = `s-${String(solves)}`;
    const refused =
      ending.outcome === "non-result" || (ending.outcome === "fail" && ending.kind === "rejected");
    const memo = [{ path: "memo.md", text: `${"margin ".repeat(2400)}MEMO_END` }];
    const files = refused ? keepAnswerFiles(log, textFiles(memo)).map((file) => ({ ...file })) : [];
    return solve(id, {
      version,
      harness,
      ending,
      calls: [{ turn: 1, tool: "bash", args: { command: "run" }, text: `margin of ${id}` }],
      ...keysIf(refused, () => ({
        verdict: { answer: { answer: "41" }, files, kind: "fail", blocking: [check] },
      })),
      ...keysIf(ending.outcome === "pass" && contract.objective !== undefined, () => ({
        verdict: { answer: { answer: "42" }, objective: solves * 10 },
      })),
    });
  };
  solved("v1", digest, REJECTED);
  add("referee.finding", { solve: "s-1", ruling: "solver-fail" });
  const exam = solved("v3", digest, REJECTED).solve;
  const sent: string[] = [];
  const faux = fauxProvider({
    models: [
      {
        id: "faux-builder",
        input: [...input],
        contextWindow: 200_000,
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      },
    ],
  });
  faux.setResponses(
    responses.map((step): FauxResponseStep =>
      isFunction(step)
        ? step
        : (context) => {
            sent.push(JSON.stringify(context));
            return step;
          },
    ),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const queue = [...endings];
  const ran: { dir: string; digest: string }[] = [];
  const request: BuildRequest = {
    id: "b-1",
    parent,
    reference: parent,
    states: join(scratch, "states"),
    tasks: TASKS,
    contract,
    resources: [publicResource("span table", { maxSpan: 12 })],
    model: faux.getModel(),
    effort: "medium",
    limits: LIMITS,
    solver: { model: "faux/faux-solver", effort: "medium" },
    solve: { ...LIMITS, wallSeconds: 480 },
    models: () => models,
    log,
    repoRoot: scratch,
    practise: async (task, dir, harness) => {
      ran.push({ dir, digest: harness });
      return solved(task.version, harness, queue.shift() ?? { outcome: "pass" });
    },
  };
  const walled = (bench: Bench) => [
    tool({
      name: READ_FILE,
      description: "Reads a file in the home.",
      parameters: Type.Object({ path: Type.String() }),
      execute: async (args) => text(readFileSync(join(bench.home, args.path), "utf8")),
    }),
    tool({
      name: WRITE_FILE,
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
  const events = () => read(log);
  const of = (kind: EventKind) =>
    events()
      .filter((event) => event.kind === kind)
      .map(({ data }) => data);
  const dirs = { scratch, home, host, staged: join(scratch, "staged") };
  const run = (
    change: Partial<BuildRequest> = {},
    moves: (bench: Bench) => readonly AgentTool[] = () => [],
    store?: string,
  ) =>
    session({ ...request, ...change }, { ...dirs, ...keyIfDefined("store", store) }, (bench) => [
      ...walled(bench),
      ...moves(bench),
    ]);
  const practising = (
    made: (n: number, harness: string, task: PracticeTask) => Logged,
  ): BuildRequest["practise"] => {
    let n = 0;
    return async (task, _dir, harness) => {
      n += 1;
      const { version } = task;
      return solve(`p-${String(n)}`, { version, harness, ...made(n, harness, task) });
    };
  };
  const ruling =
    (said: AuditFinding["ruling"], more: Partial<AuditFinding> = {}) =>
    async (id: string): Promise<AuditFinding> => {
      const found = {
        ruling: said,
        check: null,
        rule: null,
        field: null,
        reason: REASON,
        probes: [],
        ...more,
      };
      add("referee.finding", { solve: id, ...found });
      return found;
    };
  const release = (version: string, more: JsonObject = {}) => {
    add("task.proposed", { version, ...more });
    add("task.gate", { version, gate: 1, outcome: "passed" });
    add("task.state", { version, state: "released" });
  };
  const author = (objective: JsonObject, version = "v1") => {
    add(FEASIBLE, { version, session: "x-1", answer: { answer: "1" }, objective });
  };
  return {
    ...dirs,
    parent,
    request,
    walled,
    sent,
    events,
    of,
    add,
    run,
    release,
    author,
    solve,
    practising,
    ruling,
    budget: (dollars: number, reserve = 1) => add("campaign.opened", { budget: { dollars, reserve } }),
    trees: () => readdirSync(request.states).filter((name) => name.startsWith("tree-")),
    sealed: () => {
      for (const canary of [CHECK, REASON]) expect(sent.join("\n")).not.toContain(canary);
    },
    told: (name: string) => of(BUILD_CALL).flatMap((row) => (row.tool === name ? [textOf(row.text)] : [])),
    digest,
    exam,
    ran,
    condition,
  };
}

describe.concurrent("the Builder running its campaign", () => {
  it("holds practice to the current campaign budget, whoever spends it and whenever it changes", async () => {
    const s = await setup([finish]);
    const left: number[] = [];
    await s.run({
      cap: { dollars: 1, reserve: 1 },
      campaign: (bench) => {
        s.add("exam.finished", { session: "x-1", billed: 10 });
        for (const dollars of [12, 0, 30]) {
          s.budget(dollars);
          left.push(practiceLeft(bench, s.events()));
        }
        return { tools: [], hook: () => "" };
      },
    });
    expect(left).toEqual([2, 0, 20]);
    expect(s.of("build.started")[0]?.limits).toMatchObject({ practiceSolves: 3 });

    const both = [fauxToolCall("practice", { tasks: ["t-1"] }), fauxToolCall("compare", {})];
    const shared = await setup([
      fauxAssistantMessage(both, toolUse),
      fauxAssistantMessage("still thinking"),
      finish,
    ]);
    shared.budget(30);
    let raised = false;
    const compare = move("compare", () => {
      shared.add("comparison.reported", { session: "g-1", billed: 5 });
      shared.solve("s-cmp", { started: { comparison: "g-1" }, finished: { comparison: "g-1", billed: 5 } });
      return "Comparison done.";
    });
    const hook = (omitBudget = false) => {
      if (omitBudget && !raised) {
        raised = true;
        shared.budget(45, 2);
      }
      return "Campaign facts.";
    };
    await shared.run({ campaign: () => ({ tools: [compare], hook }) });
    expect(shared.of("build.started")[0]?.limits).not.toHaveProperty("practiceSolves");
    for (const fact of ["up to 30 practice solves at", "active and 12 turns.", "Call `compare` when ready"])
      expect(shared.sent[0]).toContain(fact);
    const [practised] = shared.told("practice");
    expect(practised).toContain("Up to 29 practice solves left at current shared campaign budget.");
    const { turns } = traceOf(shared.events(), "build", "b-1");
    const [first = 0, second = 0] = turns.map(({ billed }) => numberOf(billed));
    expect(first).toBeGreaterThan(0);
    const leaves = (dollars: number, reserve: number) =>
      `$${dollars.toFixed(2)} campaign budget left ($${String(reserve)} reserve/solve)`;
    expect(practised).toContain(leaves(30 - first, 1));
    expect(shared.told("compare")[0]).toContain(leaves(25 - first, 1));
    expect(shared.sent.join("\n")).toContain(leaves(40 - first - second, 2));

    const capped = await setup([finish]);
    await capped.run({ cap: { dollars: 0, reserve: 1 } });
    expect(capped.sent).toEqual([]);
    const alone = await setup([finish]);
    alone.budget(30);
    await alone.run();
    expect(alone.of("build.started")[0]?.limits).toMatchObject({ practiceSolves: 3 });
  });

  it("starts no practice solve the budget cannot carry, and lets one already under way finish", async () => {
    const s = await setup([practice(["t-1", "t-2"]), finish]);
    s.budget(2.5);
    const spending = s.practising(() => ({ finished: { billed: 2.6 } }));
    const built = await s.run({
      limits: { ...LIMITS, concurrency: 1 },
      practise: async (...asked) => {
        if (!affords(s.request.log, 1)) throw new BudgetExhausted();
        return await spending(...asked);
      },
      campaign: () => ({ tools: [], hook: () => "" }),
    });
    expect(built.ended).toBe("stopped");
    expect(s.of(BUILD_FINISHED)[0]?.practiceSolves).toBe(1);
    expect(s.told("practice")[0]).toContain(
      "Campaign budget exhausted before 1 remaining practice solve could start.",
    );
    expect(s.told("practice")[0]).toContain("$0.00 campaign budget left");

    const pair = await setup([practice(["t-1", "t-2", "t-3"]), finish]);
    pair.release("v-3", { taskId: "t-3", family: "fixture" });
    const [second, firstDone] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const billing = pair.practising((n) => ({ finished: { billed: n === 1 ? 1.6 : 0.2 } }));
    let started = 0;
    let aborted = false;
    const ended = await pair.run({
      tasks: [...TASKS, { version: "v-3", task: { taskId: "t-3", family: "fixture", publicInput: {} } }],
      cap: { dollars: 3.1, reserve: 1 },
      practise: async (...asked) => {
        started += 1;
        if (started === 2) {
          second.resolve();
          await firstDone.promise;
          await Bun.sleep(0);
          aborted = asked[3].aborted;
          return await billing(...asked);
        }
        await second.promise;
        const made = await billing(...asked);
        firstDone.resolve();
        return made;
      },
    });
    expect([started, aborted, ended.ended]).toEqual([2, false, "stopped"]);
    expect(pair.of(BUILD_FINISHED)[0]?.practiceSolves).toBe(2);
  });

  it("keeps its conversation and edits across a nested Examiner call, and refreshes practice", async () => {
    const task = { taskId: "late-practice", family: "fixture", publicInput: { base: 11 } };
    const s = await setup([edit, call("examine", {}), look(), practice([task.taskId]), finish]);
    let opened = 0;
    let guidance = "Advice: examine";
    const built = await s.run({
      models: (...given) => {
        opened += 1;
        return s.request.models(...given);
      },
      campaign: (bench) => ({
        hook: () => guidance,
        start: async () => {
          await bench.steer("Early Examiner hint");
          return "";
        },
        tools: [
          move("examine", async () => {
            expect(readFileSync(join(bench.home, GUIDE_PATH), "utf8")).toBe(GUIDE);
            expect(s.of("build.turn")).toHaveLength(2);
            s.release("late", { hidden: CHECK });
            bench.tasks = [...bench.tasks, { version: "late", task }];
            guidance = "Advice: compare";
            writeOpening(bench.home, await openingFor(bench));
            return "Examiner returned; practice was refreshed.";
          }),
        ],
      }),
    });
    expect([opened, built.ended, s.ran.length]).toEqual([1, "finished", 1]);
    expect(s.sent[0]).toContain("Advice: examine");
    expect(s.sent[1]?.split("Early Examiner hint")).toHaveLength(2);
    expect(s.sent[2]).toContain("Examiner returned; practice was refreshed.");
    expect(s.sent[2]).toContain(GUIDE.trim());
    expect(s.sent[2]).not.toContain("Advice: compare");
    expect(s.sent[3]).toContain(task.taskId);
    expect(s.sent.join("\n")).not.toContain(CHECK);
    expect(s.of("build.turn")).toHaveLength(5);
  });
});

describe.concurrent("a Builder session", () => {
  it("lays practice in place of what the Builder left there, following none of its links", () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ana-practice-")));
    scratches.push(scratch);
    const [home, outside] = [join(scratch, "home"), join(scratch, "outside")];
    mkdirSync(home);
    lay(outside, { "kept.json": "OUTSIDE" });
    const sharedDir = join(scratch, "staged", "shared");
    mkdirSync(sharedDir, { recursive: true });
    const practised = join(home, "shared", "practice");
    symlinkSync(outside, join(home, "shared"));
    layPractice({ home, sharedDir, tasks: TASKS });
    expect(readdirSync(practised).toSorted()).toEqual(["t-1.json", "t-2.json"]);
    expect(readdirSync(outside)).toEqual(["kept.json"]);
    expect(readdirSync(home)).toEqual(["shared"]);
    rmSync(join(home, "shared"));
    symlinkSync(join(scratch, "nowhere"), join(home, "shared"));
    const original = statSync(join(sharedDir, "practice", "t-1.json")).ino;
    layPractice({ home, sharedDir, tasks: TASKS.slice(0, 1) }, TASKS);
    expect(readdirSync(practised)).toEqual(["t-1.json"]);
    expect(statSync(join(practised, "t-1.json")).ino).toBe(original);
    const payload = Buffer.from("PK\u0003\u0004binary-sheet-content");
    const encoded = payload.toString("base64");
    const files = [{ path: "sub/data.xlsx", base64: encoded }];
    const task = { taskId: "t-bin", family: "fixture", publicInput: { files } };
    for (const version of ["v-bin", "v-bin-2"]) layPractice({ home, sharedDir, tasks: [{ version, task }] });
    expect(readFileSync(join(practised, "t-bin", "files", "sub", "data.xlsx")).equals(payload)).toBe(true);
    const opened = readFileSync(join(practised, "t-bin.json"), "utf8");
    expect(opened).toContain("shared/practice/t-bin/files/sub/data.xlsx");
    expect(opened).not.toContain(encoded);
    layPractice({ home, sharedDir, tasks: TASKS });
    expect(readdirSync(practised).toSorted()).toEqual(["t-1.json", "t-2.json"]);
    const climbing = { version: "v-up", task: { taskId: "..", family: "fixture", publicInput: {} } };
    expect(() => layPractice({ home, sharedDir, tasks: [climbing] })).toThrow();
    expect(existsSync(join(practised, "t-1.json"))).toBe(true);
  });

  it("starts on released tasks alone, neither a held one nor one an earlier session's practice disputed", async () => {
    const s = await setup([]);
    const held = { version: "v3", task: { taskId: "t-3", family: "fixture", publicInput: {} } };
    await expect(s.run({ tasks: [...TASKS, held] })).rejects.toThrow();
    s.add("task.state", { version: "v2", state: "disputed", session: "b-0", solve: "s-0" });
    await expect(s.run()).rejects.toThrow("t-2 is disputed, and a Builder practises on released tasks only");
    expect(s.of("build.started")).toEqual([]);
    expect(s.sent).toEqual([]);
    expect(existsSync(join(s.home, "shared", "practice", "t-3.json"))).toBe(false);
  });

  it("is given the parent's record, practises, reads a trace, and leaves a frozen version", async () => {
    const memo = (from: number) => trace("s-3", { file: "memo.md", from });
    const s = await setup(
      [edit, practice(["t-1", "t-2"]), trace("s-3"), trace("s-3", { call: 1 }), memo(16_384), finish],
      { endings: [REJECTED, { outcome: "pass" }] },
    );
    const built = await s.run({ auditor: s.ruling("solver-fail", { rule: "R1", field: "answer" }) });
    expect(built).toMatchObject({ changed: true, ended: "finished" });
    expect(built.harness).not.toBe(s.digest);
    for (const fact of [
      "R1: The answer is the base times six.",
      "Reference: passed 0 of 1. Solves: s-1.",
      "t-2 (family fixture): No candidate practice. No reference practice.",
      "3 practice solves, 10 minutes and 12 turns",
      "faux/faux-solver at medium effort",
      "has 8 minutes and its model turns unlimited",
      `\\n- s-1, t-1, harness ${s.digest.slice(0, 8)}: fail (rejected).`,
      String.raw`{"role":"user","content":"Public rules of the domain:`,
      "resources.json",
    ])
      expect(s.sent[0]).toContain(fact);
    expect(s.sent[0]).not.toContain("`compare`");
    expect(s.sent[0]).not.toContain("Comparisons so far");
    expect(readFileSync(join(s.home, "shared", "practice", "t-1.json"), "utf8")).toContain('"base": 7');
    expect(readFileSync(join(s.home, "shared", "resources.json"), "utf8")).toContain('"maxSpan": 12');
    const [practised = ""] = s.told("practice");
    for (const fact of [
      "t-1: fail (rejected). Solve s-3.",
      "Delivered: memo.md (16808 B).",
      "passed 0 of 1. Reference: passed 0 of 1.",
      "1 practice solve left.",
    ])
      expect(practised).toContain(fact);
    expect(practised).not.toContain("Diagnosis");
    const passed = practised.split("\n").find((line) => line.includes("t-2: pass. Solve s-4."));
    expect(passed).toBeDefined();
    expect(passed).not.toContain("Delivered:");
    const [traced, called, file] = s.told(READ_TRACE);
    expect(traced).toContain('ending: fail (rejected)\nsubmitted answer: {"answer":"41"}');
    expect(traced).toContain("\n1 bash (13 characters): run");
    expect(traced).toContain("delivered files: memo.md (16808 B)");
    expect(called).toContain("result: margin of s-3");
    expect(file).toContain("bytes 16384 to 16808 of 16808");
    expect(file).toContain("MEMO_END");
    s.sealed();
    expect(readFileSync(join(built.dir ?? "", "agent", "BUILT_AGENTS.md"), "utf8")).toBe(GUIDE);
    expect(s.of("harness.version")).toEqual([
      { version: built.harness, parent: s.digest, session: "b-1", note: "A shorter guide." },
    ]);
    expect(s.of("build.started")[0]).toMatchObject({ session: "b-1", parent: s.digest, tasks: ["v1", "v2"] });
    expect(s.of(BUILD_FINISHED)[0]).toMatchObject({
      ended: "finished",
      harness: built.harness,
      changed: true,
      practiceSolves: 2,
      turns: 6,
    });
    expect(s.of(BUILD_CALL).map(({ tool: name }) => name)).toEqual([
      WRITE_FILE,
      "practice",
      ...Array.from({ length: 3 }, () => READ_TRACE),
      "finish",
    ]);
    const { records } = practiceRecords(s.events());
    expect(records.get("v1")?.get(built.harness ?? "")).toEqual({ solves: ["s-3"], passed: 0 });
  });

  it("previews comparison tallies without starting a second Builder", async () => {
    const s = await setup([finish]);
    s.add("build.started", { session: "b-0", parent: s.digest, tasks: [] });
    s.add(BUILD_FINISHED, { session: "b-0", ended: "finished", harness: null, changed: false });
    s.add("comparison.reported", {
      session: "b-0",
      old: s.digest,
      fresh: "f".repeat(64),
      reading: "no-step",
      scored: { wins: 1, losses: 0, ties: 6, p: 0.5 },
      versions: ["v0", "v3"],
    });
    s.add("campaign.opened", { prompt: "Build a harness for a printing shop." });
    const { opening } = await building(s.request);
    for (const fact of [
      "Build a harness for a printing shop.",
      "Working revision unknown",
      `Candidate ffffffff against reference ${s.digest.slice(0, 8)} over 7 tasks: 1 won, 0 lost, 6 tied`,
    ])
      expect(opening).toContain(fact);
    expect(opening).not.toContain(s.exam);
    await expect(s.run()).rejects.toThrow("already opened its Builder conversation");
    expect(s.of("build.started")).toHaveLength(1);
  });

  it("renews opening.md for a new reference, and never for the Builder's own notes", async () => {
    const promoted = "f".repeat(64);
    const note = "A table of factors did not help.";
    const notes = [
      fauxToolCall(WRITE_FILE, { path: "notes.md", content: `${note}\n` }),
      fauxToolCall(READ_FILE, { path: "notes.md" }),
    ];
    const s = await setup(
      [fauxAssistantMessage(notes, toolUse), look(), call("promote", {}), look(), finish],
      { contract: scored({ quantity: "interval width", direction: "lower" }) },
    );
    s.add("verdict", { solve: "s-1", kind: "pass", answer: { answer: 6 }, objective: 2.5 });
    s.author({ quantity: "interval width", direction: "lower", measure: 1.25 });
    s.solve("s-ref", { harness: promoted, verdict: { objective: 1.5 } });
    const promote = (bench: Bench) =>
      move("promote", async () => {
        s.add("harness.promoted", { harness: promoted });
        const { dir, harness } = bench.reference;
        bench.reference = { dir, harness: { ...harness, digest: promoted } };
        writeOpening(bench.home, await openingFor(bench));
        return "Promoted.";
      });
    await s.run({ campaign: (bench) => ({ hook: () => "", tools: [promote(bench)] }) });
    const [, before, after] = s.told(READ_FILE);
    for (const fact of [
      "Public rules of the domain:",
      JSON.stringify(CONTRACT.answerFormat),
      "public/resources/",
      `Working harness ${s.digest.slice(0, 8)}`,
      "interval width against the author's answer: 50 to 90% worse. Solves: s-1.",
    ])
      expect(before).toContain(fact);
    for (const absent of [note, "Reference ffffffff", "1.25"]) expect(before).not.toContain(absent);
    expect(after).toContain(`Reference ffffffff. Original parent ${s.digest.slice(0, 8)}.`);
    expect(after).toContain(
      "Reference: passed 1 of 1, interval width against the author's answer: 12 to 25% worse. Solves: s-ref.",
    );
    const told = s.of(BUILD_CALL).slice(0, 3);
    const turns = told.flatMap((row) => /\[Session: turn (\d+) of/u.exec(textOf(row.text))?.[1] ?? []);
    expect(turns).toEqual(["1", "2"]);
  });

  it.each(["disputed", "faulty"])(
    "pairs repeated tasks against the reference, calls single solves weak evidence, and leaves a %s task out",
    async (left) => {
      const again = practice(["t-1", "t-2"]);
      const s = await setup(
        [
          again,
          edit,
          again,
          again,
          practice(left === "faulty" ? ["t-1", "t-2"] : ["t-1"], "reference"),
          finish,
        ],
        { contract: scored({ quantity: "score", direction: "higher", scale: "unit" }) },
      );
      s.solve("s-ref-1a", { verdict: { objective: 0.72 } });
      s.solve("s-ref-1b", { verdict: { objective: 0.75 } });
      s.solve("s-ref-2a", { version: "v2", verdict: { objective: 0.8 } });
      const scores = [0.76, 0.74, 0.79, 0.73];
      const measured = s.practising((_n, harness) => ({
        verdict: { objective: harness === s.digest ? 0.73 : (scores.shift() ?? 0.7) },
      }));
      let runs = 0;
      await s.run({
        limits: { ...LIMITS, practiceSolves: 8 },
        practise: async (...asked) => {
          runs += 1;
          if (left === "faulty" && runs > 6 && asked[0].version === "v2")
            return { solve: "s-faulty", ending: { outcome: "non-result", kind: "check", reason: "threw" } };
          const made = await measured(...asked);
          if (left === "disputed" && runs === 7)
            s.add("task.state", { version: "v2", state: "disputed", session: "b-1", solve: "s-ref-2a" });
          return made;
        },
      });
      const [reference, once, twice, under] = s.told("practice");
      expect(reference).not.toContain("Paired vs reference");
      const itself = "reference against itself on 2 repeated tasks: 1 won, 1 lost, 0 tied.";
      for (const fact of [
        "Paired vs reference: ahead (under 2 solves per arm; weak evidence).",
        "Paired vs reference: behind (under 2 solves per arm; weak evidence).",
        `Paired vs reference: no repeated pairs yet; provisional across 2 tasks (unreplicated on at least one arm): 1 won, 1 lost, 0 tied; ${itself}`,
        ": 2 practice solves across 2 tasks, 0 replicated pairs vs reference on these exact bytes.",
      ])
        expect(once).toContain(fact);
      for (const fact of [
        "Paired vs reference: ahead.",
        "Paired vs reference: behind.",
        `Paired vs reference across 2 repeated tasks: 1 won, 1 lost, 0 tied; ${itself}`,
        ": 4 practice solves across 2 tasks, 2 replicated pairs vs reference on these exact bytes.",
      ])
        expect(twice).toContain(fact);
      expect(twice).not.toMatch(/mean (?:turns|seconds|failed calls)|not judged|unassessed|0\.[78]/u);
      expect(under).toContain("Paired vs reference: ahead.");
      expect(under).toContain("Paired vs reference across 1 repeated task: 1 won, 0 lost, 0 tied");
      expect(under).toContain("1 replicated pair vs reference on these exact bytes.");
    },
  );

  it("warns at finish once for each unmeasured state, and still opens a trace of a task taken out of practice", async () => {
    const [a, b] = [guide("Digest A.\n"), guide("Digest B.\n")];
    const steps = [practice(["t-1"]), a, finish, b, finish, call("drop", {}), trace("s-old"), a, finish];
    const s = await setup(steps);
    s.solve("s-old", { version: "v2", ending: REJECTED });
    const drop = (bench: Bench) =>
      move("drop", () => {
        s.add("task.state", { version: "v2", state: "disputed", session: "b-1", solve: "s-old" });
        bench.tasks = bench.tasks.filter(({ version }) => version !== "v2");
        return "Dropped.";
      });
    const built = await s.run({
      campaign: (bench) => ({
        hook: () => "",
        tools: [drop(bench)],
        unmeasured: async (digest) => `Harness ${digest.slice(0, 8)} is unmeasured.`,
      }),
    });
    const finishes = s.told("finish");
    expect(finishes.map((said) => said.includes("is unmeasured."))).toEqual([true, true, false]);
    expect(finishes[2]).toContain("Finished.");
    expect(s.told(READ_TRACE)[0]).toContain("ending: rejection set aside");
    expect(built.ended).toBe("finished");
  });

  it("sets aside unestablished practice rejections in results, traces and later records, and takes a check defect's task out of practice", async () => {
    for (const ruling of ["unclear", "check-defect", null, "absent", "crashed"] as const) {
      const again = practice(["t-2"]);
      const s = await setup([again, trace("s-3"), look(), again, finish], { endings: [REJECTED] });
      const auditor = async (): Promise<AuditFinding> => {
        throw new Error(REASON);
      };
      const built = await s.run(
        ruling === "absent"
          ? {}
          : { auditor: ruling === "crashed" ? auditor : s.ruling(ruling, { check: CHECK }) },
      );
      const [first, second, third, fourth] = s.of(BUILD_CALL).map((row) => textOf(row.text));
      expect(first).toContain("t-2: rejection set aside. Solve s-3.");
      expect(second).toContain("ending: rejection set aside");
      expect(third).not.toContain("- s-3,");
      const defect = ruling === "check-defect";
      const record = practiceRecords(s.events()).records.get("v2")?.get(s.digest);
      expect(record ?? null).toEqual(defect ? null : { solves: ["s-4"], passed: 1 });
      s.sealed();
      expect(fourth?.includes("t-2 is no longer a practice task")).toBe(defect);
      expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ practiceSolves: defect ? 1 : 2, changed: false });
      expect(s.of("task.state").filter(({ state }) => state === "disputed")).toEqual(
        defect ? [{ version: "v2", state: "disputed", session: "b-1", solve: "s-3" }] : [],
      );
      expect(built).toMatchObject({ changed: false, dir: null, harness: s.digest });
      expect(s.of("harness.version")).toEqual([]);
    }
  });

  it.each([
    { led: false, requests: 1, ended: "stopped", changed: false },
    { led: true, requests: 3, ended: "finished", changed: true },
  ])("stops at its own cap only where it does not lead its campaign: led $led", async (row) => {
    const s = await setup([practice(["t-1", "t-1", "t-2"]), edit, finish]);
    const built = await s.run({
      cap: { dollars: 35, reserve: 10 },
      limits: { ...LIMITS, concurrency: 3 },
      ...keysIf(row.led, () => ({ campaign: () => ({ tools: [], hook: () => "" }) })),
      practise: async (...asked) => {
        const ran = await s.request.practise(...asked);
        s.add("build.turn", { session: "b-1", turn: 1, usage: { cost: { total: 30 } } });
        return ran;
      },
    });
    expect(s.sent).toHaveLength(row.requests);
    expect(s.sent[0]).toContain(MODE_PROMPTS[row.led ? "builder" : "host"].finish);
    expect(built).toMatchObject({ changed: row.changed, ended: row.ended });
    expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ ended: row.ended, crash: null, practiceSolves: 3 });
  });

  it("refuses a trace of any solve but its practice, a practice past its budget, and one of a task it was not given", async () => {
    const s = await setup([
      trace("s-2"),
      trace("g-1-v0"),
      practice(["t-1", "t-1", "t-2", "t-2"]),
      practice(["t-9"]),
      finish,
    ]);
    s.solve("g-1-v0", { version: "v0", started: { comparison: "g-1" }, ending: REJECTED });
    s.add("task.state", { version: "v0", state: "released" });
    const late = { version: "v0", task: { taskId: "t-0", family: "fixture", publicInput: { base: 5 } } };
    await s.run({ tasks: [...TASKS, late] });
    expect(s.exam).toBe("s-2");
    expect(s.sent[0]).toContain("- t-0 (family fixture): No candidate practice. No reference practice.");
    for (const [at, solve] of ["s-2", "g-1-v0"].entries())
      expect(s.told(READ_TRACE)[at]).toContain(
        `${solve} is not a solve of one of this session's practice tasks`,
      );
    expect(s.sent[0]).not.toContain("g-1-v0");
    const [past, unknown] = s.told("practice");
    expect(past).toContain("only 3 practice solves left, and this asks for 4");
    expect(unknown).toContain("t-9 is not one of this session's practice tasks: t-1, t-2");
    expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ practiceSolves: 0 });
  });

  it.each(["pass", "fail", "non-result", "unpractised", "snapshot"] as const)(
    "reads counted practice after restoring an earlier exact state: %s",
    async (outcome) => {
      const ending: Ending =
        outcome === "fail"
          ? { outcome, kind: "no-answer" }
          : outcome === "non-result"
            ? { outcome, kind: "killed", reason: "Interrupted" }
            : { outcome: "pass" };
      const s = await setup(
        [
          edit,
          outcome === "snapshot" ? call("freeze", {}) : practice(["t-1"]),
          guide(`${GUIDE}Other method.\n`),
          practice(["t-1"]),
          outcome === "unpractised" ? guide(`${GUIDE}Untried method.\n`) : edit,
          fauxAssistantMessage("Reviewing the restored state."),
          finish,
          finish,
        ],
        { endings: [ending] },
      );
      const counted = outcome === "pass" || outcome === "fail";
      const notice = "Next campaign move is available.";
      const freeze = (bench: Bench) => move("freeze", async () => (await snapshot(bench)).harness.digest);
      const built = await s.run({
        campaign: (bench) => ({ tools: [freeze(bench)], hook: () => "", unmeasured: async () => notice }),
      });
      expect(built).toMatchObject({ ended: "finished" });
      expect(s.ran).toHaveLength(outcome === "snapshot" ? 1 : 2);
      const finishes = s.of(BUILD_CALL).filter(({ tool: name }) => name === "finish");
      expect(finishes[0]?.text).toContain(notice);
      const continued = s.sent[6] ?? "";
      expect(continued.includes("0 practice solves on these exact bytes")).toBe(!counted);
      if (counted) expect(continued).toContain("practice solve across 1 task");
      expect(finishes[1]?.isError).toBe(false);
    },
  );

  it("uses the reference at practice time across promotion, reversion and an unfinished solve", async () => {
    const s = await setup([]);
    const { log, id } = s.request;
    const reference = "initial-reference";
    s.add("build.started", { session: id, parent: s.digest, reference });
    const run = (solve: string, harness: string) => {
      s.solve(solve, { harness });
      return lastPractice(s.events(), id).digest;
    };
    const listed = (working: string, ref: string) => {
      const events = s.events();
      return listedPractice(events, TASKS, practiceRecords(events, working, ref), CONTRACT)[0];
    };
    expect(run("ref", reference)).toBeNull();
    expect(run("candidate", "A")).toBe("A");
    s.add("harness.promoted", { harness: "A", from: reference });
    expect(run("after-promotion", "A")).toBe("A");
    expect(listed("A", "A")).toContain(
      "No candidate practice. Reference: passed 2 of 2. Solves: candidate, after-promotion.",
    );
    expect(run("next", "B")).toBe("B");
    expect(run("ref-again", "A")).toBe("B");
    s.add("harness.reverted", { harness: reference, from: "A" });
    expect(run("restored", reference)).toBe("B");
    s.add(SOLVE_STARTED, { solve: "unfinished", condition: recordCondition(log, s.condition("v1", "C")) });
    expect(lastPractice(s.events(), id).digest).toBe("B");
    for (const solve of ["next", "candidate"]) s.add("solve.call", { solve, tool: "bash" });
    expect([...readSolveCalls(log, ["next"]).keys()]).toEqual(["next"]);
    expect(listed("A", reference)).toContain(
      "Working candidate A (former reference): passed 1 of 1. Solves: candidate.",
    );
    expect(listed("C", reference)).toContain("Previous candidate B: passed 1 of 1. Solves: next.");
    expect(listed("C", reference)).toContain(
      "Former reference A: passed 2 of 2. Solves: after-promotion, ref-again.",
    );
    expect(run("candidate-again", "A")).toBe("A");
    expect(listed("C", reference)).toContain(
      "Previous candidate A (former reference): passed 2 of 2. Solves: candidate, candidate-again.",
    );
    const keptBy = (by: string, harness: string) => {
      s.add("build.checkpoint", { session: by, harness });
      return lastPractice(s.events(), id).kept;
    };
    expect([keptBy("another", "A"), keptBy(id, "Z")]).toEqual([false, true]);
    run("later", "D");
    expect(lastPractice(s.events(), id).kept).toBe(false);
    expect(keptBy(id, "D")).toBe(true);
    run("later-again", "D");
    expect(lastPractice(s.events(), id).kept).toBe(true);
  });

  it.each(["probe", "failed solve", "restart", "damaged snapshot"] as const)(
    "pairs and recovers the last candidate actually practised after a %s",
    async (mode) => {
      const failed = mode === "failed solve";
      const again = practice(["t-2"]);
      const s = await setup(
        [
          edit,
          again,
          guide("Try a second method.\n"),
          call("probe", {}),
          ...(failed ? [again] : []),
          ...(mode === "restart" ? [overloaded()] : []),
          practice(["t-2"], "reference"),
          spec("{"),
          call("inspect", {}),
          finish,
          finish,
        ],
        failed ? { endings: [{ outcome: "pass" }, { outcome: "fail", kind: "no-answer" }] } : {},
      );
      const moves = (bench: Bench) => [
        move("probe", async () => {
          const { harness } = await snapshot(bench);
          if (mode === "damaged snapshot")
            writeFileSync(join(s.ran[0]?.dir ?? "", "agent/BUILT_AGENTS.md"), "Different bytes.");
          return harness.digest;
        }),
        move("inspect", async () => await openingFor(bench)),
      ];
      const run = () => s.run({}, moves, join(s.scratch, "pi"));
      if (mode === "restart") await expect(run()).rejects.toThrow("overloaded");
      const built = await run();
      const candidate = s.ran.at(-2)?.digest ?? "";
      expect(s.ran.at(-1)?.digest).toBe(s.digest);
      expect(candidate).not.toBe(s.digest);
      expect(built.harness).toBe(mode === "damaged snapshot" ? null : candidate);
      const record = `candidate ${candidate.slice(0, 8)}: passed ${failed ? "0" : "1"} of 1`;
      const ref = s.told("practice").at(-1);
      expect(ref).toContain(`${failed ? "Working" : "Previous"} ${record}`);
      expect(ref).toContain(failed ? "vs reference: behind" : "Passing solves");
      const [opening] = s.told("inspect");
      expect(opening).toContain("harness/ does not open");
      expect(opening).toContain(`Previous ${record}`);
      for (const absent of ["Working candidate", s.scratch]) expect(opening).not.toContain(absent);
    },
  );

  it("is told the practice record of the harness that ran, under the reference a promotion made, and nothing of a comparison's solve", async () => {
    const s = await setup([
      edit,
      practice(["t-1"]),
      practice(["t-1"], "reference"),
      call("promote", {}),
      practice(["t-1"]),
      guide(`${GUIDE}Another method.\n`),
      practice(["t-1"]),
      finish,
    ]);
    const promote = (bench: Bench) =>
      move("promote", async () => {
        const { dir, harness } = await snapshot(bench);
        const ending = { outcome: "fail", kind: "no-answer" } as const;
        s.solve("g-1-v1", { harness: harness.digest, started: { comparison: "g-1" }, ending });
        s.add("harness.promoted", { harness: harness.digest });
        bench.reference = { dir, harness };
        return "Promoted.";
      });
    await s.run({
      limits: { ...LIMITS, practiceSolves: 4 },
      campaign: (bench) => ({ hook: () => "", tools: [promote(bench)] }),
    });
    const [own, reference, promoted, later] = s.told("practice");
    const candidate = s.ran[0]?.digest ?? "";
    expect(candidate).not.toBe(s.digest);
    expect(s.ran[1]).toEqual({ dir: s.request.reference, digest: s.digest });
    expect(own).toContain("passed 1 of 1. Reference: passed 0 of 1.");
    expect(reference).toContain("t-1 under the reference harness: pass. Solve s-4.");
    expect(reference).toContain(`Working candidate ${candidate.slice(0, 8)}: passed 1 of 1.`);
    expect(reference).toContain("Reference: passed 1 of 2.");
    expect(promoted).toContain("No candidate practice. Reference: passed 2 of 2.");
    expect(later).toContain("passed 1 of 1. Reference: passed 2 of 2.");
    expect(s.told("practice").join(" ")).not.toContain("started from");
    expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ practiceSolves: 4 });
  });

  it("is told a band and never a measure, the quantity once, and no band where no author's answer is on record", async () => {
    const quantity = "the summed cost of every listed item";
    const measures = [1 / 8.1, 10_000 / 8.1, 0.8 / 8.1, 100, 123_456];
    const steps = [
      edit,
      practice(["t-1", "t-1"]),
      practice(["t-1"], "reference"),
      practice(["t-2", "t-2"]),
      finish,
    ];
    const s = await setup(steps, { contract: scored({ quantity, direction: "lower" }) });
    s.author({ quantity, direction: "lower", measure: 0.8 / 8.1 });
    const queue = [...measures];
    s.solve("g-1-v1", { started: { comparison: "g-1" }, verdict: { objective: 8888.5 } });
    await s.run({
      limits: { ...LIMITS, concurrency: 1, practiceSolves: 5 },
      practise: s.practising(() => ({ verdict: { objective: queue.shift() ?? 0 } })),
    });
    const [first, reference, second] = s.told("practice");
    const against = "against the author's answer";
    for (const fact of [
      `Measured the objective (${quantity}) ${against} on record: 12 to 25% worse.`,
      `Measured the objective ${against} on record: 90% or more worse.`,
      `passed 2 of 2, the objective ${against}: 12 to 25% worse, 90% or more worse.`,
    ])
      expect(first).toContain(fact);
    expect(reference).toContain(`Reference: passed 1 of 2, the objective ${against}: level.`);
    for (const said of [first, reference]) expect(said?.split(quantity)).toHaveLength(2);
    expect(second).toContain("passed 2 of 2.");
    expect(second).not.toContain(against);
    const shown = s.sent.join("\n");
    for (const digits of ["0.1234", "0.1235", "1234.5", "1235.", "0.09876", "0.09877", "100.0"])
      expect(shown).not.toContain(digits);
    for (const digits of ["1.235e+5", "123456", "8888.5"]) expect(shown).not.toContain(digits);
    const passes = s.of("verdict").filter(({ kind }) => kind === "pass");
    expect(passes.map(({ objective }) => objective)).toEqual([8888.5, ...measures]);

    const plain = await setup([edit, practice(["t-1", "t-1"]), finish]);
    await plain.run();
    const [told = ""] = plain.told("practice");
    expect(told).toContain("passed 2 of 2.");
    expect(told.split("Practised candidate")).toHaveLength(2);
  });

  it("counts a judged item as unassessed in practice, whichever way round the arms ran", async () => {
    const criterion = "private qualitative preference";
    const items = [
      { id: "accuracy", weight: 1 },
      { id: "presentation", kind: "judge" as const, criterion },
    ];
    const again = practice(["t-2"]);
    const steps = [edit, again, practice(["t-2"], "reference"), again, finish];
    const s = await setup(steps, { contract: scored({ ...QUALITY, items }) });
    await s.run({
      practise: s.practising((n, harness) => {
        const reference = harness === s.digest;
        const files = ["common.md", reference ? "chart.csv" : "table.csv"];
        const texts = textFiles(files.map((path) => ({ path, text: "data" })));
        return {
          calls: [{ turn: 1, tool: "bash", args: { command: "ana-tool inspect" }, isError: n === 1 }],
          verdict: {
            objective: 0.873,
            files: keepAnswerFiles(s.request.log, texts).map((file) => ({ ...file })),
          },
          finished: {
            seconds: reference ? 60 : n * 10,
            turns: reference ? 8 : n + 1,
            tokens: { output: reference ? 900 : n * 100 },
          },
        };
      }),
    });
    const [first, second, third] = s.told("practice");
    expect(first).not.toContain("Passing solves");
    for (const [said, means] of [
      [
        second,
        "1 vs 1; mean turns 2.0 vs 8.0; mean seconds 10.0 vs 60.0; mean tokens written 100.0 vs 900.0.",
      ],
      [
        third,
        "2 vs 1; mean turns 3.0 vs 8.0; mean seconds 20.0 vs 60.0; mean tokens written 200.0 vs 900.0.",
      ],
    ]) {
      expect(said).toContain(`Passing solves (candidate vs reference): ${means ?? ""}`);
      expect(said).toContain(
        "Code tied, qualitative work unassessed (under 2 solves per arm; weak evidence)",
      );
      expect(said).toContain("Validity and code only. Qualitative work unassessed. Paired vs reference");
      expect(said).not.toMatch(/files seen only|mean failed calls|0\.873/u);
    }
    expect(s.sent.join(" ")).not.toContain(criterion);
  });

  it("shows a judged item by name and never its criterion, and no code band on pure prose", async () => {
    const criterion = "SECRET-CRITERION-NEVER-SHOWN-TO-BUILDER";
    const contract = scored({ ...QUALITY, items: [{ id: "clarity", weight: 1, kind: "judge", criterion }] });
    const steps = [edit, practice(["t-2"]), practice(["t-2"], "reference"), look(), finish];
    const s = await setup(steps, { contract });
    s.author({ ...QUALITY, measure: 30 });
    await s.run({ campaign: () => ({ hook: () => "", tools: [] }) });
    const [practised, paired] = s.told("practice");
    expect(practised).not.toContain("Measured ");
    expect(practised).toContain("Validity only. Quality unassessed.");
    expect(paired).toContain("Both valid, quality unassessed");
    expect(paired).toContain("1 level on validity");
    expect(paired).not.toContain("tied");
    expect(s.told(READ_FILE)[0]).toContain("clarity (judged by a model)");
    expect(s.sent.join("\n")).toContain("Released practice tasks never count");
    expect(s.sent.join("\n")).not.toContain(criterion);
  });

  it("says what practice leaves open on a judged exam, whichever answers were valid", async () => {
    const clarity = { id: "clarity", weight: 1, kind: "judge" as const, criterion: "clear" };
    const weak = "Items vs reference (under 2 valid observations per arm; weak evidence): accuracy tied.";
    const [ref, own] = ["reference", "harness"] as const;
    const single =
      "Paired vs reference: no repeated pairs yet; provisional across 1 task (unreplicated on at least one arm):";
    const twice = "Paired vs reference across 1 repeated task:";
    const itself = "reference against itself on 1 repeated task:";
    const behind = `${twice} 0 won, 1 lost, 0 tied; ${itself} 0 won, 0 lost, 1 tied.`;
    for (const [items, scope, runs] of [
      [
        [clarity],
        "Validity only. Quality unassessed.",
        [
          [ref, false, "", ""],
          [own, false, "Neither valid, quality unassessed", `${single} 0 won, 0 lost, 1 level on validity.`],
          [own, true, "Validity ahead, quality unassessed", `${single} 1 won, 0 lost, 0 level on validity.`],
          [
            ref,
            true,
            "Equal validity rates, quality unassessed",
            `${twice} 0 won, 0 lost, 1 level on validity; ${itself} 1 won, 0 lost, 0 level on validity.`,
          ],
        ],
      ],
      [
        [
          { id: "accuracy", weight: 1 },
          { id: "clarity", kind: "judge", criterion: "clear" },
        ],
        "Validity and code only. Qualitative work unassessed.",
        [
          [ref, true, "", ""],
          [ref, true, "", ""],
          [
            own,
            false,
            "Validity behind, quality unassessed",
            `${single} 0 won, 1 lost, 0 tied; ${itself} 0 won, 0 lost, 1 tied.`,
          ],
          [own, true, weak, behind],
          [own, true, "Items vs reference: accuracy tied.", behind],
          [ref, true, "", behind],
          [ref, false, "", `${twice} 0 won, 1 lost, 0 tied; ${itself} 0 won, 1 lost, 0 tied.`],
        ],
      ],
    ] as const) {
      const steps = [edit, ...runs.map(([under]) => practice(["t-2"], under)), finish];
      const s = await setup(steps, { contract: scored({ ...QUALITY, items }) });
      await s.run({
        limits: { ...LIMITS, practiceSolves: runs.length },
        auditor: s.ruling("solver-fail"),
        practise: s.practising((n) =>
          runs[n - 1]?.[1] === true
            ? {
                verdict: {
                  objective: 0.9,
                  ...keysIf(items.length === 2, () => ({ scores: { accuracy: 0.9 } })),
                },
              }
            : { verdict: { kind: "fail", blocking: [CHECK] }, ending: REJECTED },
        ),
      });
      const told = s.told("practice");
      expect(told).toHaveLength(runs.length);
      for (const [at, row] of runs.entries()) {
        const [quality, tally] = [row[2], row[3]];
        expect(told[at]).toContain(quality);
        expect(told[at]).toContain(`${[scope, tally].filter(Boolean).join(" ")}\n`);
        const valid = (arm: string) =>
          runs.slice(0, at + 1).some(([under, passed]) => under === arm && passed);
        expect(told[at]?.includes("Passing solves")).toBe(valid(ref) && valid(own));
      }
    }
  });

  it.each([
    {
      against: "the author's scores",
      author: { accuracy: 0.96, coverage: 0.92, diagnostics: 0.94 },
      runs: [
        { accuracy: 0.9, coverage: 0.875, diagnostics: 0.65 },
        { accuracy: 0.955, coverage: 0.87, diagnostics: 0.64 },
      ],
      says: [
        "Items (vs author): accuracy level, coverage 3 to 6% worse, diagnostics 25 to 50% worse.",
        "Items vs reference: accuracy ahead, coverage tied, diagnostics behind.",
      ],
    },
    {
      against: "1.0 where neither the author nor the reference has scores",
      runs: [undefined, { accuracy: 0.995, coverage: 0.94, diagnostics: 0.35 }],
      says: ["Items (vs 1.0): accuracy level, coverage 6 to 12% worse, diagnostics 50 to 90% worse."],
    },
    {
      against: "a reference with scores in one of two solves",
      runs: [
        undefined,
        { accuracy: 0.9, coverage: 0.875, diagnostics: 0.65 },
        { accuracy: 0.955, coverage: 0.87, diagnostics: 0.64 },
        { accuracy: 0.955, coverage: 0.87, diagnostics: 0.64 },
      ],
      says: [
        "Items vs reference (under 2 valid observations per arm; weak evidence): accuracy ahead, coverage tied, diagnostics behind.",
      ],
    },
  ])("bands each item of a practice answer against $against, and shows no score", async (row) => {
    const items = [
      { id: "accuracy", weight: 2 },
      { id: "coverage", weight: 1 },
      { id: "diagnostics", weight: 1 },
    ];
    const tasks = Array.from({ length: row.runs.length / 2 }, () => "t-1");
    const s = await setup([practice(tasks, "reference"), guide("Candidate.\n"), practice(tasks), finish], {
      contract: scored({ ...QUALITY, items }),
    });
    if (row.author !== undefined) s.author({ ...QUALITY, measure: 0.95, scores: row.author });
    await s.run({
      limits: { ...LIMITS, concurrency: 1, practiceSolves: 4 },
      practise: s.practising((n) => {
        const scores = row.runs[n - 1];
        return { verdict: { objective: 0.82, ...keyIfDefined("scores", scores) } };
      }),
    });
    const said = s.told("practice").at(-1) ?? "";
    for (const line of row.says) expect(said).toContain(line);
    expect(said.includes("Items vs reference")).toBe(row.says.some((line) => line.includes("vs reference")));
    for (const scores of [row.author, ...row.runs])
      for (const score of Object.values(scores ?? {})) expect(said).not.toContain(String(score));
  });

  it.each([
    ["lower", `the mean ${"weighted lateness of every job past its due time, ".repeat(6)}over all machines`],
    ["higher", "lower bound on the summed profit"],
  ] as const)(
    "names each valid answer's band by the gain a comparison reads, where %s is better, and the quantity once",
    async (direction, quantity) => {
      const gains = [0.95, 0.7, 0.35, 0.18, 0.08, 0.04, 0.02, 0.005];
      const bands = ["90% or more", "50 to 90%", "25 to 50%", "12 to 25%", "6 to 12%", "3 to 6%", "1 to 3%"];
      const worse = [...bands.map((band) => `${band} worse`), "level"];
      const expected = [...worse, ...worse.toReversed().map((band) => band.replace("worse", "better"))];
      const author = 0.8 / 8.1;
      const measures = [...gains.map((gain) => -gain), ...gains.toReversed()].map((gain) =>
        (direction === "lower") === gain < 0 ? author / (1 - Math.abs(gain)) : author * (1 - Math.abs(gain)),
      );
      const contract = scored({ quantity, direction });
      const unmeasured = await setup([finish], { contract });
      await unmeasured.run();
      expect(unmeasured.sent[0]?.split(quantity)).toHaveLength(2);
      const s = await setup([finish], { contract });
      s.author({ quantity, direction, measure: author });
      for (const [at, objective] of measures.entries())
        s.solve(`s-band-${String(at)}`, { verdict: { objective } });
      await s.run();
      const [opening = ""] = s.sent;
      expect(opening).toContain(`${quantity} against the author's answer: ${expected.join(", ")}. Solves:`);
      for (const measure of [author, ...measures]) expect(opening).not.toContain(measure.toPrecision(4));
    },
  );

  it("is told where its answers stand against a released task's author's answer, and nothing of a held-out one's", async () => {
    const told = async (authored: readonly (readonly [string, number])[]) => {
      const s = await setup([edit, practice(["t-1"]), finish], { contract: scored(COST) });
      for (const [version, measure] of authored) s.author({ ...COST, measure }, version);
      await s.run();
      return clockless(s.told("practice")[0] ?? "");
    };
    expect(await told([["v1", 12]])).toContain(
      "Measured the objective (cost) against the author's answer on record: 50 to 90% worse.",
    );
    const none = await told([]);
    expect(none).not.toContain("against the author's answer");
    for (const measure of [5, 7]) expect(await told([["v3", measure]])).toBe(none);
  });

  it("installs into its own copy of the parent's programs, and freezes no script or link naming its home", async () => {
    const bin = (s: { home: string }) => join(s.home, "harness", ".toolchain", "bin");
    const again = practice(["t-1"]);
    const s = await setup(
      [
        again,
        () => {
          lay(bin(s), { greet: [`#!/bin/sh\nexec ${bin(s)}/hello\n`, 0o755] });
          symlinkSync(join(bin(s), "hello"), join(bin(s), "linked"));
          return again;
        },
        () => {
          lay(bin(s), { greet: ['#!/bin/sh\nexec "$(dirname "$0")/hello"\n', 0o755] });
          rmSync(join(bin(s), "linked"));
          symlinkSync("hello", join(bin(s), "linked"));
          return again;
        },
        finish,
      ],
      { tree: true },
    );
    const hidden = ["correctness-model", ".bundle-snapshots/4cc4dd31/correctness-model"];
    for (const dir of hidden) lay(join(s.parent, dir), { "tasks.json": '[{"hidden":{}}]' });
    const built = await s.run();
    for (const dir of hidden) expect(existsSync(join(s.home, "harness", dir))).toBe(false);
    const [first, second] = s.ran;
    expect(s.ran).toHaveLength(2);
    expect(first?.digest).toBe(s.digest);
    expect(s.told("practice")[1]).toContain(
      "harness/.toolchain/bin/greet, harness/.toolchain/bin/linked name your home",
    );
    expect(second?.digest).not.toBe(s.digest);
    const greet = Bun.spawnSync([join(second?.dir ?? "", ".toolchain", "bin", "greet")]);
    expect(greet.stdout.toString()).toBe("hello-from-the-tool-tree\n");
    expect(built).toMatchObject({ harness: second?.digest, changed: true });
    expect(existsSync(join(s.parent, ".toolchain", "bin", "greet"))).toBe(false);
    expect(s.trees()).toHaveLength(2);
    const moved = `${s.request.states}-moved`;
    renameSync(s.request.states, moved);
    expect((await openHarness(join(moved, second?.digest ?? ""))).digest).toBe(second?.digest ?? "");

    const undone = await setup(
      [
        again,
        () => {
          writeFileSync(join(bin(undone), "extra"), "");
          return again;
        },
        () => {
          rmSync(join(bin(undone), "extra"));
          return again;
        },
        () => {
          writeFileSync(join(bin(undone), "late"), "");
          writeFileSync(join(undone.home, "harness", TOOLS_SPEC_FILE), "{");
          return finish;
        },
      ],
      { tree: true },
    );
    await undone.run();
    expect(new Set(undone.ran.map(({ digest }) => digest)).size).toBe(2);
    expect(undone.of(BUILD_FINISHED)[0]?.broken).toStartWith("the harness does not open");
    expect(undone.trees()).toHaveLength(2);
  });

  it("freezes no tool tree that is a link out of its home, and copies nothing it names", async () => {
    const s = await setup(
      [
        () => {
          const [outside, tree] = [join(s.scratch, "outside"), join(s.home, HOME_TOOL_TREE)];
          lay(outside, { "secret.txt": "OUTSIDE-CANARY\n" });
          rmSync(tree, { recursive: true });
          symlinkSync(outside, tree);
          return practice(["t-1"]);
        },
        finish,
      ],
      { tree: true },
    );
    await s.run();
    expect(s.told("practice")[0]).toContain(
      "the harness does not open: harness/.toolchain is a link, or lies outside your home",
    );
    expect(s.ran).toHaveLength(0);
    const copied = s.trees().filter((name) => existsSync(join(s.request.states, name, "secret.txt")));
    expect(copied).toEqual([]);
  });

  it("ends on a practice solve the host could not run, starts none after it, and does not show the Builder why", async () => {
    const stop = `the verifier could not decide t-1, so the run stops: ${CHECK}: threw`;
    const s = await setup([practice(["t-1", "t-2"]), finish]);
    let reached = false;
    await expect(
      s.run({
        practise: async (task, _dir, _digest, kill) => {
          if (task.version === "v1") throw new Error(stop);
          await untilAborted(kill);
          reached = true;
          return KILLED;
        },
      }),
    ).rejects.toThrow(stop);
    expect(reached).toBe(true);
    expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ ended: "crashed", crash: stop, changed: false });
    expect(s.of(BUILD_CALL).map(({ tool: name }) => name)).toEqual(["practice"]);
    expect(s.told("practice")[0]).toContain("A practice solve could not be run");
    expect(JSON.stringify(s.of(BUILD_CALL))).not.toContain(CHECK);
    s.sealed();

    const pair = [["t-1", "t-2"], ["t-2"]].map((tasks) => fauxToolCall("practice", { tasks }));
    const queued = await setup([fauxAssistantMessage(pair, toolUse), finish]);
    const started: string[] = [];
    const faulted = queued.run({
      limits: { ...LIMITS, concurrency: 1 },
      practise: async (task, _dir, _digest, kill) => {
        started.push(task.version);
        kill.throwIfAborted();
        throw new Error("host fault");
      },
    });
    await expect(faulted).rejects.toThrow("host fault");
    expect(started).toEqual(["v1"]);
    expect(queued.of(BUILD_FINISHED)[0]).toMatchObject({ ended: "crashed", practiceSolves: 2 });

    const gate = Promise.withResolvers<void>();
    const waiting = await setup([practice(["t-1"]), opens(gate), finish]);
    const late = waiting.run({
      practiceWaitSeconds: 0.02,
      practise: async () => {
        await gate.promise;
        throw new Error("host fault");
      },
    });
    await expect(late).rejects.toThrow("host fault");
    expect(waiting.sent).toHaveLength(1);
    expect(waiting.of(BUILD_FINISHED)[0]).toMatchObject({ ended: "crashed", crash: "host fault" });
  });

  it.each([
    { cut: "crashed", state: "practised" },
    { cut: "crashed", state: "edited since" },
    { cut: "crashed", state: "unpractised" },
    { cut: "killed", state: "edited since" },
    { cut: "killed", state: "unpractised" },
  ])("keeps the last practised harness of a $cut session, and no edit after it: $state", async (row) => {
    const kill = new AbortController();
    const killed = () => {
      kill.abort();
      return fauxAssistantMessage("");
    };
    const practised = row.state !== "unpractised";
    const s = await setup([
      edit,
      ...(practised ? [practice(["t-1"])] : []),
      ...(row.state === "practised" ? [] : [guide(`${GUIDE}More.\n`)]),
      row.cut === "killed" ? killed : overloaded(),
    ]);
    const built = await s.run({ kill: kill.signal });
    expect(built.ended).toBe(row.cut === "killed" ? "killed" : "crashed");
    const last = s.ran.at(-1)?.digest ?? null;
    expect(s.of("build.checkpoint")).toEqual(practised ? [{ session: "b-1", harness: last }] : []);
    if (row.cut === "crashed") {
      expect(built.changed).toBe(true);
      expect(built.harness === last).toBe(row.state === "practised");
      expect(crashedRun(s.events()).count).toBe(practised ? 0 : 1);
    } else if (practised) {
      expect(s.told("practice")[0]).toContain("1 practice solve across 1 task");
      expect(JSON.stringify(s.of(BUILD_CALL))).not.toContain("no practice solve has run harness/");
    }
  });

  it.each(["practised", "reference-practice", "unpractised", "missing", "mismatched", "snapshotted"])(
    "recovers a cut session from its last practised state only where it opens: %s",
    async (state) => {
      const s = await setup([
        edit,
        ...(state === "unpractised" ? [] : [practice(["t-1"])]),
        ...(state === "reference-practice" ? [practice(["t-1"], "reference")] : []),
        guide(`${GUIDE}More.\n`),
        overloaded(),
      ]);
      await s.run();
      const cut = join(s.scratch, "cut.jsonl");
      for (const event of s.events()) {
        if (event.kind === "harness.version") break;
        append(cut, event.kind, event.data);
      }
      const digest = s.ran.findLast((ran) => ran.digest !== s.digest)?.digest ?? null;
      if (digest !== null) {
        const saved = join(s.request.states, digest);
        if (state === "missing") renameSync(saved, `${saved}-missing`);
        if (state === "mismatched") writeFileSync(join(saved, "agent/BUILT_AGENTS.md"), "Other bytes.\n");
        if (state === "snapshotted") append(cut, "build.checkpoint", { session: "b-1", harness: digest });
      }
      await endCut(cut);
      const kept = () => read(cut).filter(({ kind }) => kind === "build.checkpoint");
      const recoverable = ["practised", "reference-practice", "snapshotted"].includes(state);
      expect(kept().map(({ data }) => data)).toEqual(
        recoverable ? [{ session: "b-1", harness: digest }] : [],
      );
      expect(read(cut).at(-1)).toMatchObject({
        kind: BUILD_FINISHED,
        data: { session: "b-1", ended: "killed" },
      });
      const ended = read(cut).length;
      await endCut(cut);
      expect(read(cut)).toHaveLength(ended);
      if (!recoverable) return;
      expect(latestBuilt(read(cut))).toBe(digest);
      const parent = await resolveCheckpoint({ log: cut, states: s.request.states }, "--parent", "latest");
      expect(readFileSync(join(parent.dir, "agent/BUILT_AGENTS.md"), "utf8")).toBe(GUIDE);
      await expect(s.run({ id: "b-2", log: cut, parent: parent.dir })).rejects.toThrow(
        "already opened its Builder conversation",
      );
      expect(read(cut)).toHaveLength(ended);
      expect(kept()).toHaveLength(1);
    },
  );

  it("freezes nothing of a killed session that can go on", async () => {
    const kill = new AbortController();
    const s = await setup([
      edit,
      () => {
        kill.abort();
        return fauxAssistantMessage("");
      },
    ]);
    const before = readdirSync(s.request.states);
    const built = await s.run({ kill: kill.signal }, undefined, join(s.scratch, "pi"));
    expect(built).toMatchObject({ ended: "killed", harness: null });
    expect(s.of(BUILD_FINISHED)).toEqual([]);
    expect(readdirSync(s.request.states)).toEqual(before);
  });

  it("refuses an incomplete tool declaration, and shows the Builder no path of the host's", async () => {
    const declaring = '{ "presets": ["bash"], "tools": [{ "name": "scale_base", "kind": "reader" }] }\n';
    const s = await setup([spec(declaring), practice(["t-1"]), finish]);
    expect(await s.run()).toMatchObject({ harness: null, changed: false });
    expect(s.told("practice")[0]).toContain(
      "the harness does not open: agent/tools-spec.json needs a description and parameters for scale_base",
    );
    expect(s.ran).toEqual([]);
    for (const path of [s.request.states, s.scratch])
      expect(JSON.stringify(s.of(BUILD_CALL))).not.toContain(path);
  });

  it(
    "ends at its deadline, and blames no host, when the deadline reaches a practice solve queued at the host",
    async () => {
      const s = await setup([practice(["t-1", "t-2"]), finish]);
      const built = await s.run({
        limits: { ...LIMITS, wallSeconds: QUEUED_WALL_SECONDS },
        practise: async (task, _dir, _digest, kill) => {
          await untilAborted(kill);
          if (task.version === "v2") kill.throwIfAborted();
          return KILLED;
        },
      });
      expect(built).toMatchObject({ ended: "wall", changed: false });
      expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ ended: "wall", crash: null, practiceSolves: 1 });
      expect(JSON.stringify(s.of(BUILD_CALL))).not.toContain("the host's fault");
    },
    3000 * QUEUED_WALL_SECONDS,
  );

  it("takes a task whose check could not run out of practice, also after a durable interruption", async () => {
    const pair = [
      fauxToolCall("practice", { tasks: ["t-2"] }),
      fauxToolCall(READ_FILE, { path: "opening.md" }),
    ];
    const again = fauxAssistantMessage(pair, toolUse);
    const s = await setup(
      [edit, again, guide("A later guide.\n"), overloaded(), again, spec("{"), finish, finish],
      { endings: [{ outcome: "non-result", kind: "check", reason: `${CHECK}: threw` }] },
    );
    const store = join(s.scratch, "pi");
    const opened = performance.now();
    await expect(s.run({}, undefined, store)).rejects.toThrow("overloaded");
    expect(s.told("practice")[0]).toContain("t-2: no result (check). Solve s-3.");
    expect(s.told("practice")[0]).toContain("The task's own check could not run on this answer");
    expect(s.of(BUILD_FINISHED)).toEqual([]);
    const kept = readdirSync(s.request.states).filter((name) => name !== "deliverables");
    expect(kept).toEqual([s.ran[0]?.digest ?? ""]);
    const resumed = await s.run({ limits: { ...LIMITS, turns: 7 } }, undefined, store);
    expect(resumed.harness).toBe(s.ran[0]?.digest ?? "");
    expect(s.ran).toHaveLength(1);
    expect(s.of(BUILD_FINISHED)).toMatchObject([
      { ended: "turns", turns: 7, practiceSolves: 1, faultyChecks: ["v2"] },
    ]);
    const clock = s.of("build.turn").map(({ activeSeconds }) => numberOf(activeSeconds));
    expect(clock).toEqual(clock.toSorted((a, b) => a - b));
    expect(numberOf(s.of(BUILD_FINISHED)[0]?.seconds)).toBeWithin(
      clock.at(-1) ?? 0,
      (performance.now() - opened) / 1000,
    );
    expect(s.told("practice").at(-1)).toContain("t-2 is no longer a practice task");
    s.sealed();
  });
});

describe.concurrent("what crosses to the Builder", () => {
  interface Kept {
    readonly check: string;
    readonly reason: string;
    readonly hidden: string;
    readonly won: "h1" | "h2";
    readonly claim: string;
    readonly tried: "pass" | "fail";
    readonly family: string;
    readonly base: number;
    readonly measure: number;
  }
  const ONE: Kept = {
    check: "check-one-7a1",
    reason: "reason-one-7a1",
    hidden: "hidden-one-7a1",
    won: "h1",
    claim: "claim-one-7a1",
    tried: "pass",
    family: "family-one",
    base: 3,
    measure: 731.0625,
  };
  const OTHER: Kept = {
    check: "check-other-c4e9",
    reason: "reason-other-longer-c4e9",
    hidden: "hidden-other-c4e9-value",
    won: "h2",
    claim: "claim-other-c4e9-stops-here",
    tried: "fail",
    family: "family-other-held",
    base: 4096,
    measure: 98_765.4321,
  };
  const TRIED = "x-1-tried";
  const FRESH = "f".repeat(64);
  const EARLIER = "e".repeat(64);

  async function everythingRead(kept: Kept, leak: "sealed" | "leaking" = "sealed"): Promise<string> {
    const both = ["t-1", "t-2"];
    const s = await setup(
      [
        edit,
        practice(both),
        practice(both, "reference"),
        trace("s-3"),
        trace("s-3", { call: leak === "leaking" ? 2 : 1 }),
        look(),
        fauxAssistantMessage("I think that is enough."),
        finish,
      ],
      { endings: [REJECTED], check: kept.check, contract: scored(COST) },
    );
    const answer = { answer: kept.hidden };
    const right = { verdict: { answer, objective: kept.measure } };
    const wrong = { verdict: { answer, kind: "fail", blocking: [kept.check] }, ending: REJECTED };
    for (const version of ["h1", "h2", "h3"]) {
      const taskId = `x-${version}`;
      const publicInput = { base: kept.base };
      s.add("task.proposed", {
        version,
        taskId,
        session: "x-1",
        task: { taskId, family: kept.family, publicInput, hidden: kept.hidden },
        claim: { grade: 3, stops: kept.claim },
      });
      s.add("task.gate", { version, gate: 1, outcome: "passed" });
      s.add(FEASIBLE, {
        version,
        session: "x-1",
        answer: kept.hidden,
        objective: { ...COST, measure: kept.measure },
      });
    }
    s.author({ ...COST, measure: 25 });
    const order = (loser: string) =>
      kept.won === "h1" ? ["h1", loser] : ["h2", loser === "h2" ? "h1" : loser];
    const setting = settingId(s.condition("h1", s.digest));
    const compared = (comparison: string, fresh: string, versions: string[], reported: JsonObject) => {
      const arms = { session: comparison, old: s.digest, fresh, setting, solves: 1 };
      s.add("comparison.started", { ...arms, starter: s.digest, tasks: versions, level: 0.05 });
      return () => {
        s.add("comparison.reported", { ...arms, reading: "no-step", versions, aside: [], ...reported });
      };
    };
    compared("g-0", EARLIER, order("h3"), { scored: { wins: 0, losses: 0, ties: 2, p: 1, unsolved: 0 } })();
    const report = compared("g-1", FRESH, order("h2"), {
      scored: { wins: 1, losses: 0, ties: 1, p: 0.5, unsolved: 0 },
      valid: { old: [1, 1], fresh: [0, 2] },
    });
    for (const version of ["h1", "h2"]) {
      const task = `x-${version}`;
      for (const harness of [s.digest, FRESH]) {
        const solve = `g-1-${version}-${harness.slice(0, 4)}`;
        const lost = version === kept.won && harness === s.digest;
        const calls = [{ turn: 1, tool: "bash", args: { command: "run" }, text: `answer ${kept.hidden}` }];
        const started = { comparison: "g-1" };
        s.solve(solve, { version, harness, task, started, calls, ...(lost ? wrong : right) });
        if (!lost) continue;
        const found = { check: kept.check, reason: kept.reason };
        s.add("referee.refused", {
          solve,
          task,
          asked: { ruling: "check-defect", probes: [], ...found },
          why: `a check-defect names one of the refusing checks: ${kept.check}`,
        });
        s.add("referee.finding", { solve, ruling: "solver-fail", ...found });
      }
    }
    s.add("exam.started", { session: "x-1" });
    s.solve(TRIED, {
      version: "h1",
      task: "x-h1",
      started: { comparison: "x-1" },
      calls: [{ turn: 1, tool: "bash", args: { command: "run" }, text: `tried ${kept.hidden}` }],
      ...(kept.tried === "pass" ? right : wrong),
      finished: { turns: kept.tried === "pass" ? 4 : 9, billed: 0.5 },
    });
    s.add("exam.finished", { session: "x-1", ended: "finished", note: null });
    const reader = `judge-${kept.check}`;
    s.add("referee.call", {
      reader: `${reader}:clarity:ab`,
      tool: "record_vote",
      isError: false,
      args: { better: "A", reason: kept.reason },
    });
    s.add("referee.pair", {
      comparison: "g-1",
      task: "x-h1",
      solve: "g-1-h1-fresh",
      old: "g-1-h1-old",
      reader,
      readers: [`${reader}:clarity:ab`],
      judge: 1,
      holistic: 1,
      criteria: { clarity: 1, holistic: 1 },
      disagreed: [],
    });
    s.add("referee.draft", {
      session: "d-1",
      pass: 1,
      verdict: "defects",
      summary: kept.reason,
      findings: [{ kind: "vacuous-pass", task: "x-h1", check: kept.check, probe: 1, reason: kept.reason }],
      probeRows: [
        {
          id: 1,
          original: { kind: "pass" },
          changed: { kind: "pass" },
          changes: [{ path: "$.answer", value: kept.hidden }],
        },
      ],
    });
    report();
    await s.run({
      limits: { ...LIMITS, practiceSolves: 4 },
      tasks: TASKS.map(({ version, task }) => ({ version, task: { ...task, hidden: kept.hidden } })),
      auditor: async () => ({
        ruling: "solver-fail",
        check: kept.check,
        rule: "R1",
        field: "answer",
        reason: kept.reason,
        probes: [],
      }),
      practise: async (...asked) => {
        const made = await s.request.practise(...asked);
        if (leak === "leaking")
          s.add("solve.call", {
            solve: made.solve,
            turn: 2,
            tool: "bash",
            args: { command: "cat verdict" },
            isError: false,
            text: `refused by ${kept.check}`,
          });
        return made;
      },
    });
    const files = readdirSync(s.home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .toSorted()
      .map((path) => `${path}\n${readFileSync(path, "utf8")}`);
    return clockless(
      [...s.sent, ...files]
        .join("\n")
        .replaceAll(s.scratch, "<scratch>")
        .replaceAll(/"(timestamp|durationMs)":\d+/gu, '"$1":0')
        .replaceAll(/(faux|tool):\d+:\w+/gu, "$1"),
    );
  }

  it("is byte-identical whatever a hidden value, a check, a ruling, the task that was won or the Examiner's try of the reference is", async () => {
    const [one, other] = [await everythingRead(ONE), await everythingRead(OTHER)];
    for (const fact of [
      "Solve s-3.",
      "- s-1, t-1, harness",
      "result: margin of s-3",
      "1 won, 0 lost, 1 tied (inconclusive: ahead, short of the step bar). Validity differed on 1 of the 2 tasks. Valid solves: candidate 2/2 vs reference 1/2.",
      "You have not called finish",
      `This session so far: 7 of ${String(LIMITS.turns)} turns`,
      "shared/practice/t-1.json",
      ", the objective against the author's answer: ",
      "Paired vs reference: ",
    ])
      expect(one).toContain(fact);
    for (const { check, reason, hidden, claim, family, measure } of [ONE, OTHER])
      for (const canary of [check, reason, hidden, claim, family, String(measure)])
        expect(one).not.toContain(canary);
    for (const canary of [SETUP_CLAIM, "x-h1", "x-h2", "g-1-h", TRIED]) expect(one).not.toContain(canary);
    expect(one === other).toBe(true);
  }, 60_000);

  it("is not, once a held-out detail reaches one message", async () => {
    const [one, other] = [await everythingRead(ONE, "leaking"), await everythingRead(OTHER, "leaking")];
    expect(one === other).toBe(false);
    expect(one).toContain(ONE.check);
  }, 60_000);
});

describe.concurrent("what a practice solve used", () => {
  it("is its time of its limit, its turns and tokens, its failed calls and the programs it ran, and nothing the log does not hold", async () => {
    const s = await setup([practice(["t-1", "t-2", "t-1", "t-2"]), finish], { tree: true });
    lay(s.parent, { ".toolchain/bin/alpha": ["#!/bin/sh\necho ok\n", 0o755] });
    const bash = (command: string, isError = false) => ({ tool: "bash", args: { command }, isError });
    const limits = { ...LIMITS, wallSeconds: 480 };
    const solves: readonly Logged[] = [
      {
        calls: [
          bash("hello --fit data.csv"),
          bash("cd work && ./.toolchain/bin/hello", true),
          bash("hello --bad", true),
          bash("hello --help", true),
          bash("python3 fit.py", true),
          bash("echo helloworld say-hello"),
          { tool: "read", args: { path: "task.json" } },
          { tool: "WebSearch", args: { path: "task.json" }, isError: true },
        ],
        started: { limits: { ...limits, modelTurns: 10 } },
        finished: {
          turns: 2,
          seconds: 4.7,
          tokens: { input: 4, cacheRead: 4105, cacheWrite: 4285, cacheWrite1h: 0, output: 131 },
        },
      },
      { calls: [bash("ls")], started: { limits }, finished: { turns: 14, seconds: 222.4 } },
      { finished: { turns: 3, seconds: 60 } },
      { calls: [bash("hello --help"), bash("alpha data.csv")], finished: { turns: 1, seconds: 10 } },
    ];
    await s.run({
      limits: { ...LIMITS, practiceSolves: 4 },
      practise: s.practising((n) => {
        const made = solves[n - 1] ?? {};
        return { ...made, calls: (made.calls ?? []).map((each, turn) => ({ turn, ...each })) };
      }),
    });
    const [said] = s.told("practice");
    for (const line of [
      "t-1: pass. Solve p-1. It took 4 s of 8 min and 2 model turns of 10, and read 8394 tokens and wrote 131. It made 8 tool calls; failed: #2 bash, #3 bash, #4 bash, #5 bash, #8 WebSearch. Harness programs run: hello 3 (1 failed, 1 multi-cmd failed).",
      "t-2: pass. Solve p-2. It took 3 min 42 s of 8 min and 14 model turns. It made 1 tool call; failed: none. Harness programs run: none of 2.",
      "t-1: pass. Solve p-3.",
      "t-2: pass. Solve p-4. It made 2 tool calls; failed: none. Harness programs run: alpha 1, hello 1 help-only.",
    ])
      expect(said).toContain(`${line}\n`);
  });

  it("tells a harness broken at finish once, and ends the session as it is at the next finish", async () => {
    const s = await setup([spec("{"), finish, finish, practice(["t-1"])], { tree: true });
    await s.run();
    expect(s.told("finish").map((said) => said.includes("Mend it and call finish again"))).toEqual([
      true,
      false,
    ]);
    expect(s.of(BUILD_CALL)).toHaveLength(3);
  });

  it("refuses practice on a guide whose read part names a campaign file, and not on one that says submit", async () => {
    const s = await setup(
      [
        guide("Check your work, then submit.\n"),
        practice(["t-1"]),
        guide("Read public/task.json first.\n"),
        practice(["t-1"]),
      ],
      { tree: true },
    );
    const calls = [{ tool: "bash", args: { command: "ls" } }];
    await s.run({ practise: s.practising(() => ({ calls })) });
    const [clean, tied] = s.told("practice");
    expect(clean).toContain("Harness programs run: none of 1.");
    expect(clean).not.toContain("to this campaign");
    expect(tied).toContain("harness/ ties the guide (public/task.json) to this campaign");
  });

  it.each([true, false])(
    "answers a turn without a tool with what was waiting, compacted: %j",
    async (compacted) => {
      const s = await setup([fauxAssistantMessage("Thinking."), finish], { tree: true });
      await s.run({
        models: (...given) => {
          const served = s.request.models(...given);
          return compacted ? withFirstTurnCompaction(served) : served;
        },
        campaign: (bench) => ({
          hook: (omitBudget) => (omitBudget === true ? "" : "Opening budget."),
          tools: [],
          start: async () => {
            await Promise.all(["First hint", "Second hint"].map((hint) => bench.steer(hint)));
            return "";
          },
        }),
      });
      expect(s.sent[1]).toMatch(/First hint[^]*Second hint/u);
      expect(s.sent[1]?.includes("Context compacted.")).toBe(compacted);
      expect(s.sent[1]?.split("Opening budget.")).toHaveLength(2);
    },
  );

  it("repeats the opening record once after a compaction, and asks for reusable tools", async () => {
    const steps = [practice(["t-1"]), practice(["t-2"]), look(), practice(["t-1"]), finish];
    const s = await setup(steps, { tree: true });
    await s.run({ models: (...given) => withFirstTurnCompaction(s.request.models(...given)) });
    const opening = (s.told(READ_FILE)[0]?.split("\n[Session:")[0] ?? "").trimEnd();
    expect(opening.length).toBeGreaterThan(20);
    expect(s.told("practice")[0]).toContain(opening);
    const cue = "Context compacted. Opening record and limits for this ask:";
    const said = s.of(BUILD_CALL).map((row) => textOf(row.text).includes(cue));
    expect(said.slice(0, 4)).toEqual([true, false, false, false]);
    for (const fact of [
      "Which work does the Solver keep rebuilding",
      "extend, merge or remove tools before adding advice",
      "`agent/tools-spec.json`",
    ])
      expect(s.sent[0]).toContain(fact);
  });
});

async function withSetup<T>(
  s: Awaited<ReturnType<typeof setup>>,
  script: string,
  run: (cache: string) => Promise<T>,
): Promise<T> {
  const path = join(s.parent, ".toolchain", "setup");
  writeFileSync(path, `#!/bin/sh\nset -e\n${script}\n`);
  chmodSync(path, 0o755);
  const cache = join(s.scratch, "toolchain-cache");
  const before = Bun.env.ANA_TOOLCHAIN_CACHE;
  Bun.env.ANA_TOOLCHAIN_CACHE = cache;
  try {
    return await run(cache);
  } finally {
    if (before === undefined) delete Bun.env.ANA_TOOLCHAIN_CACHE;
    else Bun.env.ANA_TOOLCHAIN_CACHE = before;
  }
}

describe.skipIf(!osIsolationSupport().ok)("a Builder session under the command wall", () => {
  const told = (check: JsonValue | undefined) => textOf(check).split("\nDigest: ")[0]?.split("\n");

  it("records the deadline, or leaves a durable session open on a kill, when either ends the final toolchain build", async () => {
    const script = 'touch "$ANA_TOOLCHAIN_BUILD/started"\nsleep 60';
    const late = await setup([edit], { tree: true });
    const limits = { ...LIMITS, turns: 1 };
    await withSetup(late, script, async () => {
      const built = await late.run({ limits: { ...limits, wallSeconds: 4 } });
      expect(built).toMatchObject({ ended: "wall", changed: false });
      expect(late.of(BUILD_FINISHED)).toMatchObject([{ ended: "wall", turns: 1 }]);
    });
    for (const turns of [1, LIMITS.turns]) {
      const cut = await setup([edit, finish, finish], { tree: true });
      await withSetup(cut, script, async (cache) => {
        const stop = new AbortController();
        const request = { ...cut.request, limits: { ...LIMITS, turns } };
        const dirs = { ...cut, store: join(cut.scratch, "pi") };
        const running = session({ ...request, kill: stop.signal }, dirs, cut.walled);
        const started = () =>
          existsSync(cache) &&
          readdirSync(cache, { recursive: true }).some((name) => String(name).endsWith("/started"));
        await waitFor(started);
        stop.abort();
        expect(await running).toMatchObject({ ended: "killed", harness: null, changed: false });
        expect(cut.of(BUILD_FINISHED)).toEqual([]);
        writeFileSync(join(cut.home, "harness", ".toolchain", "setup"), "#!/bin/sh\n");
        const again = { ...request, limits: LIMITS };
        const refusal = "already opened its Builder conversation";
        await expect(session({ ...again, effort: "low" }, dirs, cut.walled)).rejects.toThrow(refusal);
        await expect(session(again, cut, cut.walled)).rejects.toThrow(refusal);
        expect(await session(again, dirs, cut.walled)).toMatchObject({ ended: "finished", changed: true });
        await expect(session(again, dirs, cut.walled)).rejects.toThrow(refusal);
        expect(cut.of(BUILD_FINISHED)).toMatchObject([{ environmentNotes: environment_notes }]);
        expect(cut.sent).toHaveLength(2);
      });
    }
  }, 60_000);

  it("keeps five previous tasks separate from one working task through compaction and durable restart", async () => {
    const marker = "Observe the lilac margin 71";
    const check = () => call("check_harness", {});
    const s = await setup([
      edit,
      practice(["t-1", "t-2", "t-4", "t-5", "t-6"]),
      guide("Check units.\n"),
      practice(["t-7"]),
      check(),
      {
        ...check(),
        diagnostics: [
          { type: CLAUDE_COMPACTED, timestamp: Date.now(), details: { tokensBefore: 1000, seconds: 1 } },
          { type: CLAUDE_NATIVE_TOOL, timestamp: Date.now(), details: {} },
        ],
      },
      fauxAssistantMessage("Taking stock."),
      overloaded(),
      check(),
      practice(["t-2", "t-7"], "reference"),
      finish,
    ]);
    const tasks = [...TASKS];
    for (const n of ["4", "5", "6", "7"]) {
      const version = `v${n}`;
      s.add("task.proposed", { version });
      s.add("task.gate", { version, gate: 1, outcome: "passed" });
      s.add("task.state", { version, state: "released" });
      tasks.push({ version, task: { taskId: `t-${n}`, family: "fixture", publicInput: {} } });
    }
    let send: Bench["steer"] | undefined;
    const run = () =>
      build({
        ...s.request,
        tasks,
        limits: { ...LIMITS, turns: 16, practiceSolves: 8 },
        campaign: (bench) => {
          send = (content) => bench.steer(content);
          return { tools: [], hook: () => "" };
        },
        practise: async (...args) => {
          if (args[0].version === "v7" && args[2] !== s.digest)
            await send?.(`Examiner hint (optional):\n${marker}`);
          return await s.request.practise(...args);
        },
      });
    await expect(run()).rejects.toThrow("overloaded");
    const a = s.ran[0]?.digest.slice(0, 8) ?? "";
    const b = s.ran[5]?.digest.slice(0, 8) ?? "";
    expect(a).not.toBe(b);
    const opening = () => readFileSync(join(s.scratch, "builder-work/home/opening.md"), "utf8");
    const compacted = opening();
    expect(compacted.split(`Previous candidate ${a}:`)).toHaveLength(6);
    expect(compacted.split(`Working candidate ${b}:`)).toHaveLength(2);
    expect(compacted).not.toContain(marker);
    expect(compacted).not.toContain("s-2.");
    const fact = `Working harness ${b}: 1 practice solve across 1 task`;
    expect(compacted).toContain(fact);
    expect(s.sent.at(-1)).toContain(fact);
    expect(s.sent.at(-1)?.split(marker)).toHaveLength(2);
    await run();
    expect(s.of("build.started")).toHaveLength(1);
    expect(s.of("build.compacted")).toMatchObject([{ session: "b-1" }]);
    expect(opening()).toBe(compacted);
    expect(s.sent.at(-1)?.split(marker)).toHaveLength(2);
    const calls = s.of(BUILD_CALL);
    const checked = calls.filter(({ tool: name }) => name === "check_harness");
    expect(checked).toHaveLength(3);
    for (const row of checked) expect(row.text).toContain(`Digest: ${b} (1 practice solve across 1 task`);
    expect(told(checked[0]?.text)).toEqual([
      "The harness opens.",
      "Programs: none.",
      "Guide: 1 line (13 B).",
      "Opening overhead: ~4 tokens/turn (guide + tool schemas).",
    ]);
    expect(checked[1]?.text).toContain(compacted.trim());
    const paired = calls.findLast(({ tool: name }) => name === "practice")?.text;
    expect(paired).toContain(`Previous candidate ${a}: passed 1 of 1.`);
    expect(paired).toContain(`Working candidate ${b}: passed 1 of 1.`);
    expect(paired).not.toMatch(/provisional across|no repeated pairs|won,|lost,/u);
    rmSync(join(s.scratch, "builder-work/home"), { recursive: true });
    await expect(run()).rejects.toThrow("workspace is missing");
  }, 60_000);

  it("starts a native tool on {} and a built helper of the same name on --help", async () => {
    const s = await setup([call("check_harness", {}), finish], { tree: true });
    const tree = join(s.parent, ".toolchain");
    writeFileSync(
      join(tree, "bin", "engine"),
      '#!/bin/sh\n[ "$1" = "{}" ] || exit 127\nexec "$ANA_TOOLCHAIN_BUILD/bin/engine" --help\n',
    );
    chmodSync(join(tree, "bin", "engine"), 0o755);
    writeFileSync(
      join(s.parent, "agent", "tools-spec.json"),
      JSON.stringify({
        presets: ["bash"],
        tools: [{ name: "engine", description: "Run it.", parameters: {} }],
      }),
    );
    const helper = String.raw`printf '#!/bin/sh\n[ "$1" = --help ] || exit 127\n' > "$ANA_TOOLCHAIN_BUILD/bin/engine"`;
    await withSetup(
      s,
      `mkdir -p "$ANA_TOOLCHAIN_BUILD/bin"\n${helper}\nchmod +x "$ANA_TOOLCHAIN_BUILD/bin/engine"\ncp "$ANA_TOOLCHAIN_BUILD/bin/engine" "$ANA_TOOLCHAIN_BUILD/bin/aide"`,
      async () => {
        await build({ ...s.request, id: `b-built-${s.scratch.slice(-6)}` });
      },
    );
    const checked = s.of(BUILD_CALL)[0]?.text;
    expect(checked).toContain("The harness opens.");
    expect(checked).toContain("Solver tools: engine. Definitions:");
    expect(checked).toContain("\nPrograms: engine, hello, aide.\n");
    expect(checked).not.toContain("Startup check");
  }, 60_000);

  it("writes its harness through the wall, checks it, and cannot read the repository", async () => {
    let canary = "";
    const s = await setup(
      [
        () => call("bash", { command: `cat '${canary}' 2>&1; echo "read:$?"` }),
        call(WRITE_FILE, { path: "../../escape.txt", content: "x" }),
        call(WRITE_FILE, { path: "harness/agent", content: "x" }),
        edit,
        call("bash", { command: 'cat "$HOME/harness/agent/BUILT_AGENTS.md"; ls "$HOME/shared/practice"' }),
        call("bash", {
          command: [
            'cd "$HOME/harness/.toolchain/bin"',
            String.raw`printf '#!/bin/sh\necho installed-greeting\n' > real`,
            String.raw`printf '#!/bin/sh\nexec "$(dirname "$0")/real"\n' > greet`,
            String.raw`printf "#!/bin/sh\nexec $PWD/real\n" > named`,
            "chmod +x real greet named && cd && hello && greet",
          ].join(" && "),
        }),
        call("check_harness", {}),
        call("bash", {
          command: [
            'rm "$HOME/harness/.toolchain/bin/named"',
            'echo "Record the answer." >> "$HOME/harness/agent/BUILT_AGENTS.md"',
            'mkdir "$HOME/harness/.toolchain/lib"',
            String.raw`printf 'VALUE = 42\n' > "$HOME/harness/.toolchain/lib/helper.py"`,
            'printf \'export PYTHONPATH="${BASH_SOURCE%%/*}/lib:${PYTHONPATH:-}"\\n\' > "$HOME/harness/.toolchain/env.sh"',
            String.raw`printf 'open("public/task.json")\n' > "$HOME/harness/.toolchain/lib/inspect.py"`,
          ].join(" && "),
        }),
        call("check_harness", {}),
        call("bash", {
          command:
            "rm harness/.toolchain/lib/inspect.py; python3 -c 'import helper; print(helper.VALUE)'; pwd -P; head -1 HARNESS.md",
        }),
        call("edit", { path: GUIDE_PATH, edits: [{ oldText: "Multiply", newText: "Always multiply" }] }),
        call("read", { path: GUIDE_PATH }),
        call("bash", { command: "cat harness/agent/BUILT_AGENTS.md; ls harness/.toolchain/bin" }),
        call(WRITE_FILE, {
          path: "harness/agent/tools-spec.json",
          content: JSON.stringify({
            presets: ["bash"],
            tools: [{ name: "greet", description: "Greet someone.", parameters: {} }],
          }),
        }),
        call("check_harness", {}),
        call("bash", { command: "ana-tool greet --help && ana-tool greet" }),
        call("bash", {
          command: String.raw`cp harness/.toolchain/env.sh env-save && printf 'echo one\necho no library$SOURCED\nexport SOURCED=1\nfalse\n' >> harness/.toolchain/env.sh && mv harness/.toolchain/bin/greet greet-save && printf '#!/bin/sh\n[ "$1$SOURCED" = "{}" ] && [ ! -e harness ] || exit 1\nexec ./missing-tool\n' > harness/.toolchain/bin/greet && chmod +x harness/.toolchain/bin/greet`,
        }),
        call("check_harness", {}),
        call("bash", {
          command: "mv env-save harness/.toolchain/env.sh; mv greet-save harness/.toolchain/bin/greet",
        }),
        edit,
        finish,
      ],
      { tree: true },
    );
    canary = join(s.scratch, "canary.txt");
    writeFileSync(canary, CHECK);
    const request = {
      ...s.request,
      limits: { ...LIMITS, turns: 23 },
      id: `b-${String(runtimeProcess.pid)}-${s.scratch.slice(-6)}`,
    };
    const responses = s.sent;
    const built = await build(request);
    const calls = s.of(BUILD_CALL).map(({ text: said }) => JSON.stringify(said));
    expect(calls[0]).toContain(CLOSED);
    expect(calls[0]).toContain("read:1");
    expect(existsSync(join(BUILT_COMMAND_SCRATCH_ROOT, "escape.txt"))).toBe(false);
    expect(calls[2]).toContain("irectory");
    expect(calls[4]).toContain("Multiply before you record.");
    expect(calls[4]).toContain("t-1.json");
    expect(calls[5]).toContain("hello-from-the-tool-tree");
    expect(calls[5]).toContain("installed-greeting");
    expect(calls[6]).toContain("harness/.toolchain/bin/named name your home");
    expect(calls[8]).toMatch(
      /The harness opens\.\\nPrograms: greet, hello, real\.\\nLibraries: lib\/helper\.py, lib\/inspect\.py \(env\.sh auto-sourced\)\.\\nGuide: 2 lines \(\d+ B\)\.\\nOpening overhead: ~\d+ tokens\/turn \(guide \+ tool schemas\)\.\\nPractice and comparisons refuse it: it ties \.toolchain\/lib\/inspect\.py to this campaign\./u,
    );
    expect(calls[8]).toMatch(/Digest: [0-9a-f]{8} \(0 practice solves on these exact bytes\)\./u);
    expect(calls[8]).not.toContain("Names a practice task id:");
    expect(calls[9]).toContain(String.raw`42\n`);
    expect(calls[9]).toContain(String.raw`/home\n# The Built Harness`);
    expect(calls[10]).toContain("Successfully replaced 1 block(s)");
    expect(calls[11]).toContain("Always multiply before you record.");
    expect(calls[12]).toContain("greet");
    expect(calls[14]).toContain("ana-tool");
    expect(calls[15]).toContain("Greet someone.");
    expect(calls[15]).toContain("installed-greeting");
    expect(calls[17]).toContain("Startup check (clean PYTHONPATH): bin/greet:");
    expect(calls[17]).toContain("env.sh returned status 1 when sourced: no library.");
    expect(responses.join("\n")).not.toContain(CHECK);
    expect(built).toMatchObject({ changed: true, ended: "finished" });
    expect(readFileSync(join(built.dir ?? "", "agent", "BUILT_AGENTS.md"), "utf8")).toBe(GUIDE);
    const greet = Bun.spawnSync([join(built.dir ?? "", ".toolchain", "bin", "greet")]);
    expect(greet.stdout.toString()).toBe("installed-greeting\n");
    expect(existsSync(join(s.parent, ".toolchain", "bin", "greet"))).toBe(false);
    const kept = readdirSync(request.states).filter((name) => name !== DELIVERABLES.folder);
    const states = kept.filter((name) => !name.startsWith("tree-"));
    expect(states).toEqual([built.harness ?? ""]);
    expect(kept).toHaveLength(2);
    const linked = states.map((state) => readlinkSync(join(request.states, state, ".toolchain")));
    for (const name of kept.filter((each) => each.startsWith("tree-"))) {
      expect(linked).toContain(join("..", name));
    }
  }, 120_000);

  it("tells each program's practice use beside the reference's solves, and advises on schema-coupled bin scripts", async () => {
    const install = (name: string, body = String.raw`#!/bin/sh\n`) =>
      call("bash", {
        command: `cd "$HOME/harness/.toolchain/bin" && printf '${body}' > ${name} && chmod +x ${name}`,
      });
    const s = await setup(
      [
        install("run", String.raw`#!/bin/sh\n# json.loads answer\n# import usedmod\n`),
        call("bash", {
          command:
            'mkdir -p "$HOME/harness/.toolchain/lib" "$HOME/harness/.toolchain/docs" && printf "x = 1\\n" > "$HOME/harness/.toolchain/lib/usedmod.py" && printf "z = 3\\n" > "$HOME/harness/.toolchain/lib/editmod.py" && printf "y = 2\\n" > "$HOME/harness/.toolchain/lib/deadmod.py" && printf "#!/usr/bin/env python3\\n" > "$HOME/harness/.toolchain/bin/cli.py" && printf "# Guide\\n" > "$HOME/harness/.toolchain/docs/unused-guide.md" && printf "# Used\\n" > "$HOME/harness/.toolchain/docs/used-guide.md" && cd "$HOME/harness/.toolchain/bin" && printf "#!/bin/sh\\n" | tee idle once >/dev/null && echo "echo ImportError: optional >&2" >> idle && chmod +x idle once',
        }),
        practice(["t-1"]),
        call("check_harness", {}),
        install("late", String.raw`#!/bin/sh\n# --schema answer cohortSummary\n`),
        install("bad-import", String.raw`#!/usr/bin/env python3\nimport no_such_dep_xyz\n`),
        install("bad-interp", String.raw`#!/no/such/interpreter-xyz\necho hi\n`),
        install(
          "offline-fetch",
          String.raw`#!/bin/sh\ntest "$UV_OFFLINE" = 1 && test -d "$UV_CACHE_DIR" && echo "error: No solution found when resolving --with dependencies" >&2 && exit 1\nuv run --with pandas python3 -c "print(1)"\n`,
        ),
        call("bash", {
          command: String.raw`cd harness/.toolchain/bin && for n in 3 126 127; do printf "#!/bin/sh\nexit $n\n" > silent-$n && chmod +x silent-$n; done`,
        }),
        call("bash", {
          command:
            'mkdir -p "$HOME/harness/.toolchain/lib" && printf \'json.loads("{}") # answer cohortSummary\\n\' > "$HOME/harness/.toolchain/lib/helper.py" && printf \'import base64\\n# DataFrame regression python3\\n\' > "$HOME/harness/.toolchain/lib/clean_mod.py" && printf \'#!/opt/homebrew/bin/python3\\n\' > "$HOME/harness/.toolchain/bin/plain" && ln -s nowhere "$HOME/harness/.toolchain/lib/gone.py" && printf \'Follow R1 and emit cohortSummary.\\n\' >> "$HOME/harness/agent/BUILT_AGENTS.md" && printf \'{"presets":["bash"],"tools":[{"name":"run","description":"Run helper.","parameters":{"mode":{"type":"string","description":"Mode","choices":["fast"]}}}]}\' > "$HOME/harness/agent/tools-spec.json"',
        }),
        call("check_harness", {}),
        call("bash", {
          command:
            'rm "$HOME"/harness/.toolchain/bin/* "$HOME"/harness/.toolchain/lib/*.py "$HOME"/harness/.toolchain/docs/*.md "$HOME/harness/agent/tools-spec.json" && mkdir "$HOME/harness/.toolchain/bin/nested" && printf "# json.loads answer cohortSummary\\n" > "$HOME/harness/.toolchain/lib/one.py" && printf "Follow R1.\\n" > "$HOME/harness/agent/BUILT_AGENTS.md"',
        }),
        call("check_harness", {}),
        call("bash", { command: "rm -r harness/.toolchain harness/agent/BUILT_AGENTS.md" }),
        call("check_harness", {}),
        finish,
        finish,
      ],
      { tree: true },
    );
    await build({
      ...s.request,
      limits: { ...s.request.limits, turns: 18 },
      id: `b-use-${s.scratch.slice(-6)}`,
      practise: async (task, dir, digest, kill) => {
        const ran = await s.request.practise(task, dir, digest, kill);
        for (const [turn, toolName, args, isError, body] of [
          [2, "bash", { command: "run" }, true, ""],
          [3, "read", { path: "docs/used-guide.md" }, false, ""],
          [4, "edit", { edits: [{ newText: "import editmod" }] }, false, ""],
          [5, "bash", { command: "cd work && run" }, true, ""],
          [6, "bash", { command: "hello --help" }, true, ""],
          [6, "bash", { command: "once" }, false, ""],
        ] as const) {
          s.add("solve.call", { solve: ran.solve, turn, tool: toolName, args, isError, text: body });
        }
        const cond = read(s.request.log).findLast(
          ({ kind, data }) => kind === "solve.started" && data.solve === ran.solve,
        )?.data.condition;
        if (isString(cond)) {
          s.add("solve.started", { solve: "s-unfinished", condition: cond, task: task.version });
          s.add("solve.started", { solve: "s-nonresult", condition: cond, task: task.version });
          s.add("solve.finished", {
            solve: "s-nonresult",
            harness: digest,
            ending: { outcome: "non-result", kind: "provider", reason: "timeout" },
          });
        }
        return ran;
      },
      contract: {
        ...CONTRACT,
        answerFormat: {
          type: "object",
          properties: { answer: { type: "number" }, cohortSummary: { type: "string" } },
          required: ["answer"],
        },
      },
    });
    const [practisedCheck, checked, emptied, bare] = s
      .of(BUILD_CALL)
      .filter(({ tool: name }) => name === "check_harness")
      .map((row) => row.text);
    for (const needle of [
      "Practice tasks that ran each program, in any revision: once 1/1, run 1/1 (1 failed call, 1 multi-cmd failed call). Help-only: hello 1/1. No direct call observed: idle 0/1.\n",
    ]) {
      expect(practisedCheck).toContain(needle);
    }
    expect(practisedCheck).toContain("Tree faults: 1 non-executable file in bin/.\n");
    expect(practisedCheck).not.toContain("guide names campaign");
    for (const needle of [
      "Libraries: lib/clean_mod.py, lib/deadmod.py, lib/editmod.py, lib/helper.py, lib/usedmod.py.\n",
      "Docs: unused-guide.md, used-guide.md.\n",
      "Practice tasks that ran each program, in any revision: once 1/1, run 1/1 (1 failed call, 1 multi-cmd failed call). Help-only: hello 1/1. No direct call observed: bad-import 0/1,",
      "Startup check (clean PYTHONPATH): bin/bad-import: ModuleNotFoundError: No module named 'no_such_dep_xyz'; bin/bad-interp:",
      "bin/offline-fetch: error: No solution found when resolving --with dependencies; bin/silent-126: exit 126; bin/silent-127: exit 127.",
      "Advisory (non-blocking in campaign; stripped on external export): programs parsing campaign answer keys (bin/late, lib/helper.py): exported harnesses run without this exam's schema.",
      "Practice and comparisons refuse unvendored package fetchers (bin/offline-fetch):",
      "Practice and comparisons refuse unknown parameter keys in agent/tools-spec.json (run.mode: choices): use type, description, optional, or enum.",
      "Advisory (non-blocking): guide names campaign rule ids (R1) and answer keys (cohortSummary); keep BUILT_AGENTS.md portable to unseen domain tasks.",
      "Tree faults: 1 host-specific shebang, 2 non-executable files in bin/, 1 broken link.",
    ]) {
      expect(checked).toContain(needle);
    }
    for (const absent of [
      "Names a practice task id",
      "Unused Python modules",
      "Unused docs",
      "bin/idle",
      "bin/run",
    ]) {
      expect(checked).not.toContain(absent);
    }
    expect(told(emptied)).toEqual([
      "The harness opens.",
      "Programs: none.",
      "Libraries: lib/one.py.",
      "Guide: 1 line (11 B).",
      "Opening overhead: ~3 tokens/turn (guide + tool schemas).",
      "Advisory (non-blocking): guide names campaign rule ids (R1); keep BUILT_AGENTS.md portable to unseen domain tasks.",
      "Advisory (non-blocking in campaign; stripped on external export): programs parsing campaign answer keys (lib/one.py): exported harnesses run without this exam's schema.",
    ]);
    expect(told(bare)).toEqual(["The harness opens.", "Programs: none.", "Guide: none."]);
  }, 120_000);

  it("keeps the shared view read-only and omits private Judge criteria", async () => {
    const secretCriterion = "SECRET_JUDGE_CRITERION_MUST_NOT_LEAK_TO_BUILDER";
    const s = await setup(
      [
        call("bash", {
          command: [
            'cat "$HOME/shared/contract.json"',
            'echo "---SPLIT---"',
            'cat "$HOME/shared/practice/t-1.json"',
            'echo "---SPLIT---"',
            '(echo x > "$HOME/shared/practice/t-1.json") 2>/dev/null && echo p-wrote || echo p-denied',
            '(echo x > "$HOME/shared/practice/evil.txt") 2>/dev/null && echo new-wrote || echo new-denied',
            '(echo x > "$HOME/shared/contract.json") 2>/dev/null && echo c-wrote || echo c-denied',
            '(echo x > "$HOME/shared/resources.json") 2>/dev/null && echo r-wrote || echo r-denied',
            'echo local > "$HOME/harness/edit-ok" && cat "$HOME/harness/edit-ok"',
          ].join("\n"),
        }),
        call(WRITE_FILE, { path: "shared/practice/t-1.json", content: "tamper" }),
        call(WRITE_FILE, { path: "shared/contract.json", content: "tamper" }),
        call("read", { path: "shared/contract.json" }),
        finish,
      ],
      { tree: true },
    );
    await build({
      ...s.request,
      id: `b-ro-${String(runtimeProcess.pid)}-${s.scratch.slice(-6)}`,
      contract: {
        ...CONTRACT,
        objective: {
          quantity: "quality",
          direction: "higher",
          scale: "unit",
          items: [
            { id: "code", weight: 0.7, kind: "code" },
            { id: "prose", weight: 0.3, kind: "judge", criterion: secretCriterion },
          ],
        },
      },
    });
    const calls = s.of(BUILD_CALL);
    const [bashCall, writePrac, writeContract, readContract] = calls;
    const bashOut = isString(bashCall?.text) ? bashCall.text : "";
    const [contractJson = "", taskJson = "", writeChecks = ""] = bashOut.split("---SPLIT---");
    expect(contractJson).toContain('"id": "prose"');
    expect(contractJson).toContain('"kind": "judge"');
    expect(contractJson).not.toContain(secretCriterion);
    expect(taskJson).toContain('"taskId": "t-1"');
    expect(writeChecks.trim().split("\n").slice(0, 5)).toEqual([
      "p-denied",
      "new-denied",
      "c-denied",
      "r-denied",
      "local",
    ]);
    expect([writePrac?.isError, writeContract?.isError]).toEqual([true, true]);
    const readText = readContract?.text;
    expect(readText).toContain('"id": "prose"');
    expect(readText).not.toContain(secretCriterion);
  }, 60_000);
});

describe("harness file checks and practice task mentions", () => {
  const bin = (body: string) => [`#!/usr/bin/env sh\n${body}`, 0o755] as const;
  const folder = () => {
    const dir = mkdtempSync(join(tmpdir(), "ana-harness-files-"));
    scratches.push(dir);
    return dir;
  };
  const answerKeys = formatKeys({
    properties: {
      estimateValue: { type: "number" },
      site: { type: "string" },
      day: { type: "number" },
      anomalyCode: { type: "string", enum: ["MISSING_COHORT", "DUPLICATE_ID", "SKIP", "OK"] },
    },
  });

  it("stays silent on a clean harness, and names host paths, campaign references and coupled programs in another", () => {
    expect(answerKeys).toEqual([
      "estimateValue",
      "site",
      "anomalyCode",
      "MISSING_COHORT",
      "DUPLICATE_ID",
      "SKIP",
    ]);
    const starter = folder();
    writeStarter(starter);
    expect(readHarnessFiles(starter, answerKeys, ["R-1"])).toMatchObject({
      keptFormatKeys: 0,
      coupledBins: [],
    });

    const clean = folder();
    lay(clean, {
      "agent/BUILT_AGENTS.md":
        "# Guide\nUse tool, check notes and summary, and submit.\n\n## Validity and score\nWrite answer.json.\n",
      ".toolchain/bin/run-tool": bin(
        [
          "# uv run --with ignored-comment",
          "# if x; then exec uv run --with ignored",
          'exec "$VENV/bin/python" "$@" # replaces: ; uv run --with numpy',
          'exec uv run --offline python3 "$DIR/lib/tool.py" -w out.csv --with-header',
          "pip install \\",
          "  --no-index --find-links wheels foo",
          'echo "missing deps; pip install is disabled offline"',
          "grep -E 'uvx|pip install' \"$1\"",
          "cat <<'EOF'",
          "  pip install pandas",
          "EOF",
          "echo ok",
          "",
        ].join("\n"),
      ),
      ".toolchain/lib/doc_example.py":
        '"""\nInstall locally with:\n  pip install statsmodels\n  exec uv run --with scipy\n"""\nVALUE = 1\n',
      ".toolchain/README.md": "Do not run pip install here.\n",
      ".toolchain/host/check-campaign": bin(
        "cat public/task.json public/answer-format.json # MISSING_COHORT\n",
      ),
    });
    symlinkSync("README.md", join(clean, TOOL_TREE_DIR, "again.md"));
    expect(readHarnessFiles(clean, answerKeys, ["R-1"])).toMatchObject({
      size: { guide: 4, files: 5, lines: 22 },
      hasSplit: true,
      keptLines: 2,
      keptHostRefs: 0,
      keptFormatKeys: 0,
      keptRuleIds: 0,
      hostPaths: 0,
      hostShebangs: 0,
      plainBins: 0,
      brokenLinks: 0,
      campaignRefFiles: [],
      coupledBins: [],
      unvendoredFetchers: [],
    });

    const dirty = folder();
    const loads = "import json\n# json.loads estimateValue MISSING_COHORT\n";
    lay(dirty, {
      "agent/BUILT_AGENTS.md":
        "# Guide\nRead public/task.json for estimateValue and MISSING_COHORT under R-1 on task-alpha-1 (drop S01-007): compute the quarterly regional payroll total accurately every month.\n",
      ".toolchain/bin/bad-bin": ["#!/Users/dev/python3\nprint('/opt/homebrew/bin')\n", 0o644],
      ".toolchain/bin/inspect": bin("cat public/task.json\n"),
      ".toolchain/bin/legacy-adapter": bin("echo publicInput answer-format.json DUPLICATE_ID\n"),
      ".toolchain/bin/one-key": bin("# json.loads estimateValue\n"),
      ".toolchain/bin/schema-check": bin("# --schema estimateValue MISSING_COHORT\n"),
      ".toolchain/bin/json-wrap": bin("# json.loads estimateValue DUPLICATE_ID\n"),
      ".toolchain/bin/env-fetch": [
        "#!/usr/bin/env -i bash\nenv -u PYTHONPATH /usr/local/bin/uv pip install scipy\n",
        0o755,
      ],
      ".toolchain/lib/domain.py": loads,
      ".toolchain/python/extra_schema.py": loads,
      ".toolchain/lib/common.sh": 'UV_CACHE_DIR="$TMPDIR/uv" uv run --with pandas python3 "$@"\n',
    });
    symlinkSync("/no/such/target", join(dirty, TOOL_TREE_DIR, "bin", "broken"));
    const coupled = ["bin/json-wrap", "bin/schema-check", "lib/domain.py", "python/extra_schema.py"];
    expect(readHarnessFiles(dirty, answerKeys, ["R-1"])).toMatchObject({
      hasSplit: false,
      keptHostRefs: 1,
      keptHostRefNames: ["public/task.json"],
      keptFormatKeys: 2,
      keptFormatKeyNames: ["MISSING_COHORT", "estimateValue"],
      keptRuleIds: 1,
      keptRuleIdNames: ["R-1"],
      hostPaths: 2,
      hostShebangs: 1,
      plainBins: 1,
      brokenLinks: 1,
      campaignRefFiles: ["bin/inspect", "bin/legacy-adapter"],
      coupledBins: coupled,
      unvendoredFetchers: ["bin/env-fetch", "lib/common.sh"],
    });
    lay(dirty, {
      ".toolchain/docs/format.md": "json.loads reads estimateValue\n",
      ".toolchain/lib/scan.py":
        "import json\n# Read JSON files with path and summary\ndata = json.loads('{}')\n",
    });
    for (const [keys, programs] of [
      [["estimateValue"], [...coupled, "bin/one-key"].toSorted()],
      [["files"], []],
      [["files", "path"], []],
      [["files", "summary"], []],
      [["files", "files"], []],
      [["files", "estimateValue"], []],
    ])
      expect(readHarnessFiles(dirty, keys ?? [], []).coupledBins).toEqual(programs ?? []);
  });

  it("finds a task's words in a harness, unless every task shares them", () => {
    const column = "gauge7";
    const quote = "round every tide reading down to whole centimetres";
    const untitled = (version: string, family: string | null = null) => ({
      version,
      taskId: null,
      family,
      publicInput: `${column}: ${quote}`,
    });
    for (const [versions, dropCommon, holders] of [
      [["abcdefgh-1"], true, ["abcdefgh"]],
      [["abcdefgh-1", "stuvwxyz-2"], true, null],
      [["abcdefgh-1", "stuvwxyz-2"], false, ["abcdefgh", "stuvwxyz"]],
    ] as const) {
      const harness = { digest: "h-1", entries: [["guide.md", `${column}\n${quote}`]] as const };
      const tasks = versions.map((version) => untitled(version));
      const { scanned } = scanTaskLeaks([harness], tasks, dropCommon);
      const kinds = holders === null ? [] : ["public", "phrase"];
      expect(scanned[0]?.hits ?? []).toMatchObject(kinds.map((kind) => ({ kind, tasks: holders })));
    }
    const family = "tide gauges";
    const guided = { digest: "h-2", entries: [["guide.md", "On tide gauges."]] as const };
    const named = scanTaskLeaks([guided], [untitled("abcdefgh-1", family)]);
    expect(named.scanned[0]?.hits).toMatchObject([{ kind: "family", text: family }]);
  });

  it("freezes no env.sh that names the home, does not parse or is a link, and no program that fetches packages", async () => {
    const dir = folder();
    const home = join(dir, "home");
    const tree = join(home, HOME_TOOL_TREE);
    writeStarter(join(home, "harness"));
    const frozen = async (held: Parameters<typeof lay>[1]) => {
      lay(tree, held);
      const { harness } = await snapshot({ request: { states: join(dir, "states") }, home, tree: null });
      return harness.digest.length;
    };
    await expect(frozen({ "env.sh": `export PYTHONPATH="${home}/lib"\n` })).rejects.toThrow("name your home");
    await expect(frozen({ "env.sh": 'export X="unterminated\n' })).rejects.toThrow(
      /^the harness does not open: harness\/\.toolchain\/env\.sh: a bash syntax error: harness\/tree-.* line 1: /u,
    );
    expect(await frozen({ "env.sh": 'export PYTHONPATH="${BASH_SOURCE%/*}/lib"\n' })).toBe(64);
    const notes = '"""\n  pip install pandas\n  exec uv run --with numpy\n"""\nX = 1\n';
    expect(await frozen({ "bin": null, "lib/notes.py": notes })).toBe(64);
    for (const script of [
      '#!/usr/bin/env bash\nexec uv run --with numpy python3 "$@"\n',
      '#!/usr/bin/env bash\nif [ "$P" = "UV" ]; then\n  if command -v uv >/dev/null 2>&1; then\n    exec uv run -q --no-project --with numpy python "$@"\n  fi\nfi\n',
      '#!/bin/sh\nif ! python3 -c "import scipy"; then exec uv run --with scipy "$@"; fi\n',
      "#!/bin/sh\ncommand pip install pandas\n",
      '#!/bin/sh\n"$py" -m pip install --quiet ortools\n',
      "#!/bin/sh\nuvx ruff check .\n",
      "#!/bin/sh\nuv tool run black .\n",
      '#!/bin/sh\nuv run -w numpy python3 "$@"\n',
      '#!/bin/sh\nuv run --python 3.12 --with numpy python3 "$@"\n',
      'uv run --with numpy python3 "$@"\n',
    ])
      await expect(frozen({ "bin/pyrun": [script, 0o755] })).rejects.toThrow(
        /unvendored package fetchers.*\.toolchain\/bin\/pyrun/u,
      );
    for (const script of [
      "#!/bin/sh\nuv tool list\nuv run --python 3.12\nnpm run -w web build\n",
      '#!/usr/bin/env python3\nUSAGE = """\nuv run --with numpy pyrun\n"""\nprint(USAGE)\n',
    ])
      expect(await frozen({ "bin/pyrun": [script, 0o755] })).toBe(64);
    for (const path of ["hooks/before_submit", "setup.sh"]) {
      await expect(frozen({ [path]: ["uv run --with numpy python3 check.py\n", 0o755] })).rejects.toThrow(
        `unvendored package fetchers at solve time (.toolchain/${path})`,
      );
      rmSync(join(tree, path));
    }
    rmSync(join(tree, "env.sh"));
    symlinkSync("real-env.sh", join(tree, "env.sh"));
    await expect(frozen({ "real-env.sh": "export X=1\n" })).rejects.toThrow("must be a regular file");
  });
});

describe("delivered files and practice in the background", () => {
  it("reads delivered images and those inside a document, page by page, and refuses a file that is not there", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const chart = "report.docx#word/media/chart.png";
    const docx = storedZip([
      {
        path: "word/document.xml",
        text: "<w:document><w:body><w:p><w:r><w:t>Summary</w:t></w:r></w:p></w:body></w:document>",
      },
      { path: "word/media/chart.png", text: Buffer.from(png, "base64") },
    ]).toString("base64");
    const file = (name: string, more: JsonObject = {}) => trace("s-vis", { file: name, ...more });
    const s = await setup(
      [
        file("plot.png"),
        file("plot.png", { from: 1 }),
        file("report.docx"),
        file(chart),
        file("absent.png"),
        file("report.docx#no-such.png"),
        trace("s-nofiles"),
        trace("s-nofiles", { file: "answer.json" }),
        finish,
      ],
      { input: ["text", "image"] },
    );
    const files = keepAnswerFiles(s.request.log, [
      { path: "plot.png", base64: png },
      { path: "report.docx", base64: docx },
    ]);
    s.solve("s-vis", { verdict: { files: files.map((kept) => ({ ...kept })) } });
    s.solve("s-nofiles", { verdict: { answer: { answer: "42" } } });
    await s.run();
    expect(s.sent[1]).toContain('"type":"image"');
    const said = s.told(READ_TRACE);
    expect(said[0]).toStartWith("plot.png\n");
    for (const [at, fact] of [
      [1, "bytes 0 to 0 of 0"],
      [2, `embedded images: ${chart}`],
      [3, `${chart}\n`],
      [4, "delivered no file absent.png (delivered: plot.png, report.docx)"],
      [5, "has no viewable image report.docx#no-such.png"],
      [6, "delivered files: none"],
      [7, "delivered no files (submitted answer is shown in read_trace without file)"],
    ] as const)
      expect(said[at]).toContain(fact);
    const refused = s.of(BUILD_CALL).flatMap((row, at) => (row.isError === true ? [at] : []));
    expect(refused).toEqual([4, 5, 7]);
  });

  it("backgrounds slow practice past the cutoff, steers results past large tool outputs, waits on yield, and settles before finish", async () => {
    expect(PRACTICE_WAIT_SECONDS).toBe(290);
    const gates = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
    const [first, second, third, fourth] = gates;
    const again = practice(["t-1"]);
    const s = await setup([
      again,
      again,
      practice(["t-2"]),
      () => {
        first?.resolve();
        second?.resolve();
        return call("big", {});
      },
      again,
      () => {
        setTimeout(() => third?.resolve(), 30);
        return fauxAssistantMessage("Waiting for practice.");
      },
      again,
      finish,
    ]);
    let calls = 0;
    const built = await s.run(
      {
        limits: { ...LIMITS, practiceSolves: 5 },
        models: (home, shutdown) => {
          shutdown.addEventListener("abort", () => {
            setTimeout(() => fourth?.resolve(), 100);
          });
          return s.request.models(home, shutdown);
        },
        practiceWaitSeconds: 0.02,
        practise: async (...asked) => {
          calls += 1;
          if (calls > 1) await gates.shift()?.promise;
          return await s.request.practise(...asked);
        },
      },
      (bench) => [
        move("big", async () => {
          await bench.practising;
          return "x".repeat(50_000);
        }),
      ],
    );
    const made = s.of(BUILD_CALL);
    const steers = made.filter(({ tool: name }) => name === "steer");
    expect(steers.map(({ isError }) => isError)).toEqual([false, false, false, true]);
    const said = made.filter(({ tool: name }) => name !== "steer").map((row) => textOf(row.text));
    const kinds = said.map((shown) =>
      shown.startsWith("Practice is still running after 0.02 s.")
        ? "wait"
        : shown.startsWith("Practice queued behind an in-flight batch.")
          ? "queued"
          : "done",
    );
    expect(kinds).toEqual(["done", "wait", "queued", "done", "wait", "wait", "done"]);
    expect(said[0]).toContain("t-1: pass.");
    expect(said[1]).not.toContain("Queued behind an in-flight batch.");
    expect(s.sent[3]).toMatch(
      /Practice begun earlier has finished:\\nt-1: pass\.[^]*Practice begun earlier has finished:\\nt-2: pass\./u,
    );
    expect(s.sent[4]?.split("Practice begun earlier has finished").length).toBe(4);
    expect(built).toMatchObject({ ended: "finished" });
    const events = s.events();
    const last = events.findLastIndex(({ kind }) => kind === SOLVE_FINISHED);
    expect(last).toBeGreaterThan(events.findLastIndex(({ data }) => data.tool === "finish"));
    expect(last).toBeLessThan(events.findLastIndex(({ kind }) => kind === BUILD_FINISHED));
    expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ practiceSolves: 5, crash: null });
  });

  it("answers queued practice at once, runs it on the bytes of its asking, and tallies single solves apart", async () => {
    const gate = Promise.withResolvers<void>();
    const contract = scored({ ...QUALITY, quantity: "score" });
    const s = await setup(
      [
        edit,
        practice(["t-1"]),
        practice(["t-1"], "reference"),
        guide("queued-v2\n"),
        practice(["t-2"]),
        () => {
          writeFileSync(join(s.home, GUIDE_PATH), "post-queue-v3\n");
          gate.resolve();
          return call("drain", {});
        },
        finish,
      ],
      { contract },
    );
    const seen: { readonly digest: string; readonly guide: string }[] = [];
    await s.run(
      {
        limits: { ...LIMITS, practiceSolves: 6 },
        practiceWaitSeconds: 0.5,
        practise: async (task, dir, digest, kill) => {
          seen.push({ digest, guide: readFileSync(join(dir, "agent", "BUILT_AGENTS.md"), "utf8") });
          if (seen.length === 2) await gate.promise;
          return await s.request.practise(task, dir, digest, kill);
        },
      },
      (bench) => [
        move("drain", async () => {
          await bench.practising;
          return "drained";
        }),
      ],
    );
    const queued = s.of(BUILD_CALL).filter(({ tool: name }) => name === "practice")[2];
    expect(queued?.text).toContain("Practice queued behind an in-flight batch.");
    expect(numberOf(queued?.ms)).toBeLessThan(200);
    expect(s.told("steer")[0]).toContain(`candidate ${(seen[0]?.digest ?? "").slice(0, 8)}:`);
    expect(seen[2]?.guide).toBe("queued-v2\n");
    expect(seen[2]?.digest).not.toBe(seen[0]?.digest);

    const mixed = await setup([edit, practice(["t-1", "t-1", "t-2"]), finish], { contract });
    for (const [id, version, objective] of [
      ["r-1", "v1", 0.7],
      ["r-2", "v1", 0.7],
      ["r-3", "v2", 0.8],
    ] as const)
      mixed.solve(id, { version, verdict: { objective } });
    await mixed.run({
      practise: mixed.practising((_n, _harness, { version }) => ({
        verdict: { objective: version === "v1" ? 0.85 : 0.7 },
      })),
    });
    expect(mixed.told("practice")[0]).toContain(
      "Paired vs reference across 1 repeated task: 1 won, 0 lost, 0 tied; provisional across 1 task (unreplicated on at least one arm): 0 won, 1 lost, 0 tied;",
    );
  });

  it("aborts background practice at the turn limit and on a kill, and lets it finish after finish", async () => {
    const waiting = fauxAssistantMessage("Waiting for practice.");
    const outlasting =
      (seen: boolean[], gate?: Promise<void>): BuildRequest["practise"] =>
      async (_task, _dir, _digest, kill) => {
        if (seen.length > 0) kill.throwIfAborted();
        await Promise.race([gate ?? Bun.sleep(3000), untilAborted(kill)]);
        seen.push(kill.aborted);
        return KILLED;
      };
    const capped = await setup([practice(["t-1"]), waiting]);
    const atLimit: boolean[] = [];
    const turns = { ...LIMITS, turns: 2 };
    await capped.run({ limits: turns, practiceWaitSeconds: 0.02, practise: outlasting(atLimit) });
    expect(atLimit).toEqual([true]);

    const gate = Promise.withResolvers<void>();
    const finished = await setup([practice(["t-1"]), opens(gate, finish)]);
    const atFinish: boolean[] = [];
    await finished.run({ practiceWaitSeconds: 0.02, practise: outlasting(atFinish, gate.promise) });
    expect(atFinish).toEqual([false]);

    const kill = new AbortController();
    const killed = await setup([
      practice(["t-1", "t-2"]),
      () => {
        kill.abort(new Error("stopped"));
        return waiting;
      },
    ]);
    const atKill: boolean[] = [];
    const built = await killed.run({
      limits: { ...LIMITS, concurrency: 1 },
      kill: kill.signal,
      practiceWaitSeconds: 0.02,
      practise: outlasting(atKill),
    });
    expect(atKill).toEqual([true]);
    expect(built).toMatchObject({ ended: "killed", changed: false });
    expect(killed.of(BUILD_FINISHED)[0]).toMatchObject({ ended: "killed", crash: null, practiceSolves: 1 });
  });

  it("steers the late failure of a queued practice, and starts none that still waits at finish", async () => {
    const gate = Promise.withResolvers<void>();
    const again = practice(["t-1"]);
    const late = await setup([again, practice(["missing-task"]), again, opens(gate), finish], {
      endings: [{ outcome: "non-result", kind: "check", reason: "boom" }],
    });
    await late.run({
      practiceWaitSeconds: 0.02,
      practise: async (...asked) => {
        await gate.promise;
        return await late.request.practise(...asked);
      },
    });
    expect(late.of(BUILD_CALL)[1]).toMatchObject({ tool: "practice", isError: true });
    expect(late.sent.at(-1)).toContain("Practice begun earlier failed: t-1 is no longer a practice task");

    const skipped = await setup([again, practice(["t-2"]), finish]);
    await skipped.run({
      practiceWaitSeconds: 0.02,
      practise: async (...asked) => {
        await waitFor(() => skipped.told("finish").length > 0);
        return await skipped.request.practise(...asked);
      },
    });
    expect(skipped.ran).toHaveLength(1);
    expect(skipped.of(BUILD_FINISHED)[0]).toMatchObject({
      ended: "finished",
      practiceSolves: 1,
      environmentNotes: environment_notes,
    });
  });
});

describe("the readers of practice records", () => {
  const LOST = { outcome: "non-result", kind: "provider", reason: "timeout" } as const;

  it("counts exact practice and pairs under one setting alone, without faulty tasks, rejections or lost solves", async () => {
    const records = async (more: { slower?: boolean; faults?: boolean; stale?: boolean }) => {
      const s = await setup([]);
      const longer = (harness: string) => {
        const { limits, ...rest } = s.condition("v1", harness);
        return recordCondition(s.request.log, { ...rest, limits: { ...limits, wallSeconds: 660 } });
      };
      s.add("build.started", { session: "b-1", parent: "ref" });
      for (const id of ["r-1", "r-2"])
        s.solve(id, {
          harness: "ref",
          ...keysIf(more.slower === true, () => ({ condition: longer("ref") })),
        });
      for (const id of ["k-1", "k-2"]) s.solve(id, { harness: "cand" });
      if (more.faults === true) {
        for (const [id, harness] of [
          ["k-3", "cand"],
          ["r-3", "ref"],
          ["r-4", "ref"],
        ] as const)
          s.solve(id, { harness, ending: REJECTED });
        s.solve("k-4", { harness: "cand", ending: LOST });
      }
      if (more.stale === true) {
        for (const id of ["r-new-1", "r-new-2"]) s.solve(id, { condition: longer("ref") });
        s.solve("p-1", { harness: "past" });
      }
      return s.events();
    };
    const summary = (events: Awaited<ReturnType<typeof records>>, faulty?: Set<string>) =>
      exactPracticeSummary(events, "cand", "ref", faulty);
    const listed = (events: Awaited<ReturnType<typeof records>>) =>
      listedPractice(events, TASKS.slice(0, 1), practiceRecords(events, "cand", "ref"), CONTRACT);

    const plain = await records({});
    expect(summary(plain)).toContain("1 replicated pair vs reference");
    expect(summary(plain, new Set(["v1"]))).toContain("0 replicated pairs vs reference");
    const faults = summary(await records({ faults: true }));
    expect(faults).toContain("2 practice solves across 1 task");
    expect(faults).toContain(", 1 excluded on");
    const slower = await records({ slower: true });
    expect(summary(slower)).toContain("0 replicated pairs vs reference");
    expect(listed(slower)).toEqual([
      "- t-1 (family fixture): Working candidate cand: passed 2 of 2. Solves: k-1, k-2. No reference practice.",
    ]);
    const stale = await records({ stale: true });
    expect(summary(stale)).toBe("0 practice solves on these exact bytes");
    const neither = practiceRecords(stale, "none", "gone").records.get("v1");
    expect([neither?.get("ref")?.solves, neither?.get("past")?.solves]).toEqual([["r-1", "r-2"], ["p-1"]]);
    expect(listed(stale)).toEqual([
      "- t-1 (family fixture): No candidate practice. Reference: passed 2 of 2. Solves: r-new-1, r-new-2.",
    ]);
  });

  it("names the programs a comparison's candidate ran by its harness alone, whatever the held-out work was", async () => {
    const usage = async (task: string, command: string, comparison: string, fresh: string) => {
      const s = await setup([]);
      const { log, states } = s.request;
      const ok = ["#!/bin/sh\necho ok\n", 0o755] as const;
      lay(join(states, "cand", TOOL_TREE_DIR, "bin"), { "pyrun": ok, "extra-est": ok, "did-est": ok });
      const started = { comparison: "g-1" };
      const bash = (ran: string, isError = false) => ({ tool: "bash", args: { command: ran }, isError });
      s.solve("c-1", {
        harness: "cand",
        task,
        started,
        calls: [
          bash(command, true),
          bash("extra-est --help"),
          { ...bash("cat out.csv"), text: "Y" },
          { tool: "submit", args: {}, text: "Submitted." },
        ],
      });
      s.solve("c-retry", { harness: "cand", started, ending: LOST });
      const condition = recordCondition(log, s.condition("v1", "cand"));
      s.add(SOLVE_STARTED, { solve: "c-open", condition, task, ...started });
      s.solve("c-old", { harness: "old", started, calls: [bash("did-est")] });
      const asked = [{ id: comparison, fresh }];
      return comparisonProgramUsageMap(readCompact(log), asked, states, log).get(comparison) ?? null;
    };
    const line =
      "Programs run: pyrun 1/1 (1 multi-cmd failed call). Help-only: extra-est 1/1. No direct call observed: did-est 0/1.";
    expect(await usage("t-1", "pyrun a.py && python3 b.py", "g-1", "cand")).toBe(line);
    expect(await usage("secret-held-999", "pyrun secret_x.py && python3 hidden.py", "g-1", "cand")).toBe(
      line,
    );
    expect(await usage("t-1", "pyrun a.py", "g-2", "cand")).toBeNull();
    expect(await usage("t-1", "pyrun a.py", "g-1", "no-tools")).toBeNull();
  });

  it("leaves practice under an older setting out of the opening, and still opens its trace", async () => {
    const s = await setup([trace("old-1"), finish]);
    const old = s.condition("v1", s.digest);
    const limits = { ...old.limits, wallSeconds: old.limits.wallSeconds + 60 };
    s.solve("old-1", { calls: [{ turn: 1, tool: "bash", args: { command: "old-setting" } }] });
    s.solve("new-1", { condition: recordCondition(s.request.log, { ...old, limits }) });
    s.add("solve.turn", { solve: "old-1", turn: 1, text: "Said at the end." });
    const built = await building(s.request);
    expect(built.opening).toContain("new-1");
    expect(built.opening).not.toContain("old-1");
    expect(built.nudge).toContain(
      `This session so far: 0 of ${String(LIMITS.turns)} turns, 0 of ${String(LIMITS.wallSeconds / 60)} minutes active`,
    );
    const noticed = built.tools.filter(({ description }) => description.includes(sandboxNotice("uv")));
    expect(noticed.map(({ name }) => name)).toEqual(["bash"]);
    await s.run();
    expect(s.told(READ_TRACE)[0]).toContain("old-setting");
    expect(s.told(READ_TRACE)[0]).toContain("closing text: Said at the end.");
    s.solve("lost-1", { ending: { outcome: "fail", kind: "no-answer" } });
    const { fails } = campaignOf(s.events());
    expect(fails.find(({ solve }) => solve === "lost-1")?.kind).toBe("no-answer");
  });
});

describe.skipIf(!osIsolationSupport().ok)("a Builder's tool names", () => {
  it("are refused past 45 characters, which the MCP limit cannot carry", async () => {
    const over = "a".repeat(46);
    const s = await setup(
      [
        call("bash", {
          command: `cd harness/.toolchain/bin && printf '#!/bin/sh\\necho ok\\n' > ${over} && chmod +x ${over}`,
        }),
        spec(
          JSON.stringify({
            presets: ["bash"],
            tools: [{ name: over, description: "Too long for MCP.", parameters: {} }],
          }),
        ),
        call(WRITE_FILE, { path: "harness/.toolchain/env.sh", content: "exit 0\n" }),
        call("check_harness", {}),
        practice(["t-1"]),
        finish,
      ],
      { tree: true },
    );
    await build({ ...s.request, id: `b-mcp-${s.scratch.slice(-6)}` });
    const [checked] = s.told("check_harness");
    expect(checked).toContain("Practice and comparisons refuse tool names over 45 characters");
    expect(checked).toContain("harness/.toolchain/env.sh exited early when sourced");
    expect(s.told("practice")[0]).toContain("exceeds the 64-character MCP tool name limit");
  });
});
