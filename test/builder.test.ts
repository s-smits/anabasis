import { type Condition, practiceRan, recordCondition, settingId } from "../src/kernel/solves.ts";
import { afterAll, describe, expect, it } from "bun:test";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseStep,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { CLAUDE_COMPACTED } from "../src/agent/backends/claude.ts";
import { NATIVE_TOOL } from "../src/agent/backends/common.ts";
import { crashedRun } from "../src/campaign/admission.ts";
import { campaignOf } from "../src/campaign/summary.ts";
import {
  build,
  building,
  type BuildRequest,
  layPractice,
  openingFor,
  type PracticeTask,
  session,
  writeOpening,
} from "../src/builder/session.ts";
import {
  comparisonProgramUsageMap,
  exactPracticeSummary,
  HOME_TOOL_TREE,
  lastPractice,
  programUsageLine,
  readSolveCalls,
  snapshot,
} from "../src/builder/store.ts";
import { freshReadingSummary, handworkDigest } from "../src/builder/reading.ts";
import { MODE_PROMPTS, sandboxNotice } from "../src/builder/prompt.ts";
import { affords, BudgetExhausted } from "../src/campaign/opening.ts";
import { type Bench, listedPractice, PRACTICE_WAIT_SECONDS, practiceLeft } from "../src/builder/tools.ts";
import { formatKeys, readHarnessFiles, scanTaskLeaks } from "../src/harness/files.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { append, type EventKind, eventsOf, read, readCompact } from "../src/kernel/log.ts";
import { type ControlFile, DELIVERABLES, keepAnswerFiles, textFiles } from "../src/kernel/answer-files.ts";
import { type Call, traceOf } from "../src/kernel/trace.ts";
import { latestBuilt, practiceRecords } from "../src/kernel/reports.ts";
import type { Ending } from "../src/kernel/solve.ts";
import { TOOL_TREE_DIR, TOOLS_SPEC_FILE } from "../src/meta/bundle-layout.ts";
import { pathsUnder } from "../src/meta/digest.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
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
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import {
  asRecord,
  asString,
  isFunction,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  keysIf,
  numberOf,
  textOf,
} from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { dirname, join } from "../src/meta/path.ts";
import { withFirstTurnCompaction } from "./helpers/examiner-seat.ts";
import type { AuditFinding } from "../src/audit/auditor.ts";
import { publicResource, text, tool } from "../src/tools/answer.ts";
import { openHarness } from "../src/harness/programs.ts";
import { writeStarter } from "../src/harness/starter.ts";
import { CLOSED, osIsolationSupport } from "./helpers/wall.ts";
import { BUILT_COMMAND_SCRATCH_ROOT } from "../src/sandbox/policy.ts";
import { resolveCheckpoint } from "../tools/campaign/campaign.ts";
import { endCut } from "../tools/campaign/harness-builder.ts";
import { lay } from "./helpers/lay.ts";
import { logged } from "./helpers/logged.ts";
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

async function setup(
  responses: FauxResponseStep[],
  endings: Ending[] = [],
  tree = false,
  check = CHECK,
  contract = CONTRACT,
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
  let solves = 0;
  const solved = (version: string, harness: string, ending: Ending) => {
    solves += 1;
    const solve = `s-${String(solves)}`;
    add(SOLVE_STARTED, { solve, condition: recordCondition(log, condition(version, harness)), task: "t" });
    add("solve.call", {
      solve,
      turn: 1,
      tool: "bash",
      args: { command: "run" },
      isError: false,
      text: `margin of ${solve}`,
    });
    add("solve.turn", { solve, turn: 1, stopReason: "stop", text: "Submitted." });
    if (ending.outcome === "non-result" || (ending.outcome === "fail" && ending.kind === "rejected")) {
      const memo = textFiles([{ path: "memo.md", text: `${"margin ".repeat(2400)}MEMO_END` }]);
      add("verdict", {
        solve,
        answer: { answer: "41" },
        files: keepAnswerFiles(log, memo).map((file) => ({ ...file })),
        kind: "fail",
        blocking: [check],
      });
    }
    if (ending.outcome === "pass" && contract.objective !== undefined) {
      add("verdict", { solve, answer: { answer: "42" }, kind: "pass", objective: solves * 10 });
    }
    add(SOLVE_FINISHED, { solve, ending });
    return solve;
  };
  solved("v1", digest, { outcome: "fail", kind: "rejected" });
  add("referee.finding", { solve: "s-1", ruling: "solver-fail" });
  const exam = solved("v3", digest, { outcome: "fail", kind: "rejected" });
  const sent: string[] = [];
  const faux = fauxProvider({
    models: [
      {
        id: "faux-builder",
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
      const ending = queue.shift() ?? { outcome: "pass" };
      return { solve: solved(task.version, harness, ending), ending };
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
  return {
    scratch,
    parent,
    home,
    host,
    staged: join(scratch, "staged"),
    request,
    walled,
    sent,
    events,
    of,
    digest,
    exam,
    ran,
    condition,
  };
}

describe.concurrent("the Builder running its campaign", () => {
  it("holds practice to the current campaign total alone, including other seats and budget changes", async () => {
    const s = await setup([finish]);
    const left: number[] = [];
    await session(
      {
        ...s.request,
        cap: { dollars: 1, reserve: 1 },
        campaign: (bench) => {
          append(s.request.log, "exam.finished", { session: "x-1", billed: 10 });
          append(s.request.log, "campaign.opened", { budget: { dollars: 12, reserve: 1 } });
          left.push(practiceLeft(bench, read(s.request.log)));
          append(s.request.log, "campaign.opened", { budget: { dollars: 0, reserve: 1 } });
          left.push(practiceLeft(bench, read(s.request.log)));
          append(s.request.log, "campaign.opened", { budget: { dollars: 30, reserve: 1 } });
          left.push(practiceLeft(bench, read(s.request.log)));
          return { tools: [], hook: () => "Campaign spending is refreshed." };
        },
      },
      s,
      s.walled,
    );
    expect(left).toEqual([2, 0, 20]);
    expect(s.of("build.started")[0]?.limits).toMatchObject({ practiceSolves: 3 });

    const budgeted = await setup([
      fauxAssistantMessage([fauxToolCall("practice", { tasks: ["t-1"] }), fauxToolCall("compare", {})], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([{ type: "text", text: "still thinking" }]),
      finish,
    ]);
    append(budgeted.request.log, "campaign.opened", { budget: { dollars: 30, reserve: 1 } });
    let raisedBudget = false;
    await session(
      {
        ...budgeted.request,
        id: "b-budget",
        campaign: () => ({
          tools: [
            tool({
              name: "compare",
              description: "stub compare",
              parameters: Type.Object({}),
              execute: async () => {
                append(budgeted.request.log, "comparison.reported", { session: "g-1", billed: 5 });
                append(budgeted.request.log, "solve.finished", {
                  solve: "s-cmp",
                  comparison: "g-1",
                  billed: 5,
                  ending: { outcome: "pass" },
                });
                return text("Comparison done.");
              },
            }),
          ],
          hook: (omitBudget = false) => {
            if (omitBudget && !raisedBudget) {
              raisedBudget = true;
              append(budgeted.request.log, "campaign.opened", { budget: { dollars: 45, reserve: 2 } });
            }
            return omitBudget
              ? "Campaign facts."
              : "Campaign budget: 30.00 dollars left; 1 reserved for a solve.";
          },
        }),
      },
      budgeted,
      budgeted.walled,
    );
    expect(budgeted.of("build.started")[0]?.limits).not.toHaveProperty("practiceSolves");
    expect(budgeted.sent[0]).toContain("up to 30 practice solves at the current shared campaign budget");
    expect(budgeted.sent[0]).toContain("active and 12 turns.");
    expect(budgeted.sent[0]).toContain("Call `compare` when ready");
    const capPractice = budgeted.of("build.call").find(({ tool: name }) => name === "practice")?.text;
    expect(capPractice).toContain("Up to 29 practice solves left at current shared campaign budget.");
    const { turns } = traceOf(budgeted.events(), "build", "b-budget");
    const first = turns[0]?.billed ?? 0;
    const second = turns[1]?.billed ?? 0;
    expect(first).toBeGreaterThan(0);
    expect(capPractice).toContain(
      `active, $${(30 - first).toFixed(2)} campaign budget left ($1 reserve/solve)`,
    );
    const capCompare = budgeted.of("build.call").find(({ tool: name }) => name === "compare")?.text;
    expect(capCompare).toContain(
      `active, $${(25 - first).toFixed(2)} campaign budget left ($1 reserve/solve)`,
    );
    expect(budgeted.sent.join("\n")).toContain(
      `$${(40 - first - second).toFixed(2)} campaign budget left ($2 reserve/solve)`,
    );

    const capped = await setup([finish]);
    await session({ ...capped.request, cap: { dollars: 0, reserve: 1 } }, capped, capped.walled);
    expect(capped.sent).toEqual([]);

    const standalone = await setup([finish]);
    append(standalone.request.log, "campaign.opened", { budget: { dollars: 30, reserve: 1 } });
    await session({ ...standalone.request, id: "b-standalone" }, standalone, standalone.walled);
    expect(standalone.of("build.started")[0]?.limits).toMatchObject({ practiceSolves: 3 });

    const depleted = await setup([
      fauxAssistantMessage([fauxToolCall("practice", { tasks: ["t-1", "t-2"] })], { stopReason: "toolUse" }),
      finish,
    ]);
    append(depleted.request.log, "campaign.opened", { budget: { dollars: 2.5, reserve: 1 } });
    let ranSolves = 0;
    const depletedResult = await session(
      {
        ...depleted.request,
        id: "b-depleted",
        limits: { ...depleted.request.limits, concurrency: 1 },
        practise: async (task, dir, digest, kill) => {
          if (!affords(depleted.request.log, 1)) throw new BudgetExhausted();
          ranSolves += 1;
          const out = await depleted.request.practise(task, dir, digest, kill);
          append(depleted.request.log, "solve.finished", {
            solve: `s-dep-${String(ranSolves)}`,
            billed: 1.6,
            ending: { outcome: "pass" },
          });
          return out;
        },
        campaign: () => ({ tools: [], hook: () => "" }),
      },
      depleted,
      depleted.walled,
    );
    expect(ranSolves).toBe(1);
    expect(depletedResult.ended).toBe("stopped");
    expect(depleted.of("build.finished")[0]?.practiceSolves).toBe(1);
    const depPractice = depleted.of("build.call").find(({ tool: name }) => name === "practice")?.text;
    expect(depPractice).toContain("Campaign budget exhausted before 1 remaining practice solve could start.");

    const conc = await setup([
      fauxAssistantMessage([fauxToolCall("practice", { tasks: ["t-1", "t-2", "t-3"] })], {
        stopReason: "toolUse",
      }),
      finish,
    ]);
    append(conc.request.log, "task.proposed", { version: "v-3", taskId: "t-3", family: "fixture" });
    append(conc.request.log, "task.gate", { version: "v-3", gate: 1, outcome: "passed" });
    append(conc.request.log, "task.state", { version: "v-3", state: "released" });
    const thirdTask: PracticeTask = {
      version: "v-3",
      task: { taskId: "t-3", family: "fixture", publicInput: { base: 9 } },
    };
    let concStarted = 0;
    let secondSawAbort = false;
    const secondStarted = Promise.withResolvers<void>();
    const firstDone = Promise.withResolvers<void>();
    const concResult = await session(
      {
        ...conc.request,
        id: "b-conc-reserve",
        tasks: [...conc.request.tasks, thirdTask],
        cap: { dollars: 3.1, reserve: 1 },
        limits: { ...conc.request.limits, concurrency: 2, practiceSolves: 3 },
        practise: async (task, dir, digest, kill) => {
          concStarted += 1;
          const idx = concStarted;
          if (idx === 1) await secondStarted.promise;
          if (idx === 2) {
            secondStarted.resolve();
            await firstDone.promise;
            await Promise.resolve();
            await Promise.resolve();
            secondSawAbort = kill.aborted;
          }
          const out = await conc.request.practise(task, dir, digest, kill);
          append(conc.request.log, "solve.finished", {
            solve: `s-conc-${String(idx)}`,
            billed: idx === 1 ? 1.6 : 0.2,
            ending: { outcome: "pass" },
          });
          if (idx === 1) firstDone.resolve();
          return out;
        },
      },
      conc,
      conc.walled,
    );
    expect(concStarted).toBe(2);
    expect(secondSawAbort).toBe(false);
    expect(concResult.ended).toBe("stopped");
    expect(conc.of("build.finished")[0]?.practiceSolves).toBe(2);
  });

  it("keeps its conversation and edits across a nested Examiner call, and refreshes practice", async () => {
    const late: PracticeTask = {
      version: "late",
      task: { taskId: "late-practice", family: "fixture", publicInput: { base: 11 } },
    };
    const s = await setup([
      edit,
      call("examine", {}),
      call(READ_FILE, { path: "opening.md" }),
      call("practice", { tasks: [late.task.taskId] }),
      finish,
    ]);
    let opened = 0;
    let guidance = "Advice: examine";
    const built = await session(
      {
        ...s.request,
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
            tool({
              name: "examine",
              description: "Run another seat and return its counts.",
              parameters: Type.Object({}),
              execute: async () => {
                expect(readFileSync(join(bench.home, GUIDE_PATH), "utf8")).toBe(GUIDE);
                expect(s.of("build.turn")).toHaveLength(2);
                append(s.request.log, "task.proposed", { version: late.version, hidden: CHECK });
                append(s.request.log, "task.gate", { version: late.version, gate: 1, outcome: "passed" });
                append(s.request.log, "task.state", { version: late.version, state: "released" });
                bench.tasks = [...bench.tasks, late];
                guidance = "Advice: compare";
                writeOpening(bench.home, await openingFor(bench));
                return text("Examiner returned; practice was refreshed.");
              },
            }),
          ],
        }),
      },
      s,
      s.walled,
    );
    expect(opened).toBe(1);
    expect(built.ended).toBe("finished");
    expect(s.ran).toHaveLength(1);
    expect(s.sent[0]).toContain("Advice: examine");
    expect(s.sent[1]?.split("Early Examiner hint")).toHaveLength(2);
    expect(s.sent[2]).toContain("Examiner returned; practice was refreshed.");
    expect(s.sent[2]).toContain(GUIDE.trim());
    expect(s.sent[2]).not.toContain("Advice: compare");
    expect(s.sent[3]).toContain(late.task.taskId);
    expect(s.sent.join("\n")).not.toContain(CHECK);
    expect(s.sent.join("\n")).not.toContain(REASON);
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
    const practice = join(home, "shared", "practice");
    symlinkSync(outside, join(home, "shared"));
    layPractice({ home, sharedDir, tasks: TASKS });
    expect(readdirSync(practice).toSorted()).toEqual(["t-1.json", "t-2.json"]);
    expect(readdirSync(outside)).toEqual(["kept.json"]);
    expect(readdirSync(home)).toEqual(["shared"]);
    rmSync(join(home, "shared"));
    symlinkSync(join(scratch, "nowhere"), join(home, "shared"));
    const original = statSync(join(sharedDir, "practice", "t-1.json")).ino;
    layPractice({ home, sharedDir, tasks: TASKS.slice(0, 1) }, TASKS);
    expect(readdirSync(practice)).toEqual(["t-1.json"]);
    expect(statSync(join(practice, "t-1.json")).ino).toBe(original);
    const payload = Buffer.from("PK\u0003\u0004binary-sheet-content");
    const encoded = payload.toString("base64");
    const withBin: PracticeTask = {
      version: "v-bin",
      task: {
        taskId: "t-bin",
        family: "fixture",
        publicInput: { files: [{ path: "sub/data.xlsx", base64: encoded }] },
      },
    };
    for (const version of ["v-bin", "v-bin-2"])
      layPractice({ home, sharedDir, tasks: [{ ...withBin, version }] });
    expect(readFileSync(join(practice, "t-bin", "files", "sub", "data.xlsx")).equals(payload)).toBe(true);
    const openedJson = readFileSync(join(practice, "t-bin.json"), "utf8");
    expect(openedJson).toContain("shared/practice/t-bin/files/sub/data.xlsx");
    expect(openedJson).not.toContain(encoded);
    layPractice({ home, sharedDir, tasks: TASKS });
    expect(readdirSync(practice).toSorted()).toEqual(["t-1.json", "t-2.json"]);
    const climbing = { version: "v-up", task: { taskId: "..", family: "fixture", publicInput: {} } };
    expect(() => layPractice({ home, sharedDir, tasks: [climbing] })).toThrow();
    expect(existsSync(join(practice, "t-1.json"))).toBe(true);
  });

  it("refuses a held task handed to a session before showing it to the Builder", async () => {
    const s = await setup([]);
    const held = { version: "v3", task: { taskId: "t-3", family: "fixture", publicInput: {} } };
    await expect(session({ ...s.request, tasks: [...TASKS, held] }, s, s.walled)).rejects.toThrow();
    expect(s.of("build.started")).toEqual([]);
    expect(s.sent).toEqual([]);
    expect(existsSync(join(s.home, "shared", "practice", "t-3.json"))).toBe(false);
  });

  it("is given the parent's record, practises, reads a trace, and leaves a frozen version", async () => {
    const earned: AuditFinding = {
      ruling: "solver-fail",
      check: null,
      rule: "R1",
      field: "answer",
      reason: REASON,
      probes: [],
    };
    const s = await setup(
      [
        edit,
        call("practice", { tasks: ["t-1", "t-2"] }),
        call(READ_TRACE, { solve: "s-3", from: 0 }),
        call(READ_TRACE, { solve: "s-3", call: 1 }),
        call(READ_FILE, { path: "delivered/t-1/sides.json" }),
        finish,
      ],
      [{ outcome: "fail", kind: "rejected" }, { outcome: "pass" }],
    );
    const built = await session(
      {
        ...s.request,
        auditor: async (solve) => {
          append(s.request.log, "referee.finding", { solve, ...earned });
          return earned;
        },
      },
      s,
      s.walled,
    );
    expect(built).toMatchObject({ changed: true, ended: "finished" });
    expect(built.harness).not.toBe(s.digest);
    expect(s.sent[0]).toContain("R1: The answer is the base times six.");
    expect(s.sent[0]).not.toContain("`compare`");
    expect(s.sent[0]).toContain("Reference: passed 0 of 1. Solves: s-1.");
    expect(s.sent[0]).toContain("t-2 (family fixture): No candidate practice. No reference practice.");
    expect(s.sent[0]).toContain("3 practice solves, 10 minutes and 12 turns");
    for (const fact of ["faux/faux-solver at medium effort", "has 8 minutes and its model turns unlimited"]) {
      expect(s.sent[0]).toContain(fact);
    }
    expect(s.sent[0]).toContain(`\\n- s-1, t-1, harness ${s.digest.slice(0, 8)}: fail (rejected).`);
    expect(s.sent[0]).toContain(String.raw`{"role":"user","content":"Public rules of the domain:`);
    expect(s.sent[0]).not.toContain("Comparisons so far");
    expect(readFileSync(join(s.home, "shared", "practice", "t-1.json"), "utf8")).toContain('"base": 7');
    expect(readFileSync(join(s.home, "shared", "resources.json"), "utf8")).toContain('"maxSpan": 12');
    expect(s.sent[0]).toContain("resources.json");
    const practised = s.sent[2] ?? "";
    expect(practised).toContain("t-1: fail (rejected). Solve s-3.");
    expect(practised).toContain("Delivered: memo.md (16808 B).");
    expect(practised).toContain("passed 0 of 1. Reference: passed 0 of 1.");
    expect(practised).not.toContain("Diagnosis");
    expect(practised).toContain("t-2: pass. Solve s-4.");
    const t2Line =
      practised.split(String.raw`\n`).find((line) => line.includes("t-2: pass. Solve s-4.")) ?? "";
    expect(t2Line).not.toContain("Delivered:");
    expect(practised).toContain("1 practice solve left.");
    expect(s.sent[3]).toContain(String.raw`ending: fail (rejected)\nsubmitted answer: {\"answer\":\"41\"}`);
    expect(s.sent[3]).toContain(String.raw`\n1 bash (13 characters): run`);
    expect(s.sent[4]).toContain("result: margin of s-3");
    expect(s.sent[3]).toContain("delivered files: memo.md (16808 B)");
    const made = parseJsonAs<Record<string, JsonObject>>(
      readFileSync(join(s.home, "delivered", "t-1", "sides.json"), "utf8"),
    );
    expect(Object.values(made).toSorted((a, b) => textOf(a.solve).localeCompare(textOf(b.solve)))).toEqual([
      { solve: "s-1", harness: s.digest.slice(0, 8) },
      { solve: "s-3", harness: built.harness?.slice(0, 8) ?? "" },
    ]);
    for (const name of Object.keys(made)) {
      expect(name).toMatch(/^[0-9a-f]{8}$/u);
      expect(readFileSync(join(s.home, "delivered", "t-1", name, "memo.md"), "utf8")).toEndWith("MEMO_END");
    }
    expect(readdirSync(join(s.home, "delivered"))).toEqual(["t-1"]);
    expect(s.sent[5]).toContain("s-3");
    expect(s.sent.join("\n")).not.toContain(CHECK);
    expect(s.sent.join("\n")).not.toContain(REASON);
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
      READ_TRACE,
      READ_TRACE,
      READ_FILE,
      "finish",
    ]);
    expect(
      practiceRecords(s.events())
        .records.get("v1")
        ?.get(built.harness ?? ""),
    ).toEqual({ solves: ["s-3"], passed: 0 });
  });

  it("previews comparison tallies without starting a second Builder", async () => {
    const s = await setup([finish]);
    append(s.request.log, "build.started", { session: "b-0", parent: s.digest, tasks: [] });
    append(s.request.log, "build.finished", {
      session: "b-0",
      ended: "finished",
      harness: null,
      changed: false,
    });
    append(s.request.log, "comparison.reported", {
      session: "b-0",
      old: s.digest,
      fresh: "f".repeat(64),
      reading: "no-step",
      scored: { wins: 1, losses: 0, ties: 6, p: 0.5 },
      versions: ["v0", "v3"],
    });
    append(s.request.log, "campaign.opened", { prompt: "Build a harness for a printing shop." });
    const { opening } = await building(s.request);
    expect(opening).toContain("Build a harness for a printing shop.");
    expect(opening).toContain("Working revision unknown");
    expect(opening).toContain(
      `Candidate ffffffff against reference ${s.digest.slice(0, 8)} over 7 tasks: 1 won, 0 lost, 6 tied`,
    );
    expect(opening).not.toContain(s.exam);
    await expect(session(s.request, s, s.walled)).rejects.toThrow("already opened its Builder conversation");
    expect(s.of("build.started")).toHaveLength(1);
  });

  it("writes opening.md without notes written later in the session", async () => {
    const note = "A table of factors did not help.";
    const s = await setup([
      fauxAssistantMessage(
        [
          fauxToolCall(WRITE_FILE, { path: "notes.md", content: `${note}\n` }),
          fauxToolCall(READ_FILE, { path: "notes.md" }),
        ],
        toolUse,
      ),
      call(READ_FILE, { path: "opening.md" }),
      finish,
    ]);
    await session({ ...s.request, campaign: () => ({ hook: () => "", tools: [] }) }, s, s.walled);
    const opening = s.of(BUILD_CALL)[2]?.text;
    expect(opening).toContain("Public rules of the domain:");
    expect(opening).toContain("submits its created or modified files");
    expect(opening).toContain("shared/resources.json are appended to INSTRUCTION.md");
    expect(opening).not.toContain(note);
    const turns = s
      .of(BUILD_CALL)
      .slice(0, 3)
      .flatMap(({ text: told }) => /\[Session: turn (\d+) of/u.exec(textOf(told))?.[1] ?? []);
    expect(turns).toEqual(["1", "2"]);
  });

  it("shows objective measures, author best and current reference practice records in openings and after a promotion", async () => {
    const promoted = "f".repeat(64);
    const s = await setup([
      call(READ_FILE, { path: "opening.md" }),
      call("promote", {}),
      call(READ_FILE, { path: "opening.md" }),
      finish,
    ]);
    const contract = {
      ...s.request.contract,
      objective: { quantity: "interval width", direction: "lower" as const },
    };
    const { log } = s.request;
    append(log, "verdict", { solve: "s-1", kind: "pass", answer: { answer: 6 }, objective: 2.5 });
    append(log, FEASIBLE, {
      version: "v1",
      session: "x-1",
      answer: { answer: 6 },
      objective: { quantity: "interval width", direction: "lower", measure: 1.25 },
    });
    const refCond = recordCondition(log, s.condition("v1", promoted));
    append(log, SOLVE_STARTED, { solve: "s-ref", condition: refCond, task: "t-1" });
    append(log, "verdict", { solve: "s-ref", kind: "pass", answer: { answer: 6 }, objective: 1.5 });
    append(log, SOLVE_FINISHED, { solve: "s-ref", ending: { outcome: "pass" } });
    const promote = (bench: Bench) =>
      tool({
        name: "promote",
        description: "Promote another harness.",
        parameters: Type.Object({}),
        execute: async () => {
          append(log, "harness.promoted", { harness: promoted });
          const { dir, harness } = bench.reference;
          bench.reference = { dir, harness: { ...harness, digest: promoted } };
          writeOpening(bench.home, await openingFor(bench));
          return text("Promoted.");
        },
      });
    await session(
      { ...s.request, contract, campaign: (bench) => ({ hook: () => "", tools: [promote(bench)] }) },
      s,
      s.walled,
    );
    const [before, after] = s
      .of(BUILD_CALL)
      .flatMap(({ tool: name, text: told }) => (name === READ_FILE && isString(told) ? [told] : []));
    expect(before).toContain(`Working harness ${s.digest.slice(0, 8)}`);
    expect(before).not.toContain("Reference ffffffff");
    expect(before).toContain("interval width against the author's answer: 50 to 90% worse. Solves: s-1.");
    expect(before).not.toContain("1.25");
    expect(after).toContain(`Reference ffffffff. Original parent ${s.digest.slice(0, 8)}.`);
    expect(after).toContain(
      "Reference: passed 1 of 1, interval width against the author's answer: 12 to 25% worse. Solves: s-ref.",
    );
  });

  it.each(["disputed", "faulty"])(
    "reports paired won/lost/tied only on repeated tasks (>=2 solves per arm), labels single-solve pairs as weak evidence, leaves a %s task out, and hides raw objective values",
    async (left) => {
      const s = await setup([
        call("practice", { tasks: ["t-1", "t-2"] }),
        edit,
        call("practice", { tasks: ["t-1", "t-2"] }),
        call("practice", { tasks: ["t-1", "t-2"] }),
        call("practice", { tasks: left === "faulty" ? ["t-1", "t-2"] : ["t-1"], under: "reference" }),
        finish,
      ]);
      const contract = {
        ...s.request.contract,
        objective: { quantity: "score", direction: "higher" as const, scale: "unit" as const },
      };
      const { log } = s.request;
      const addSolve = (solve: string, version: string, taskId: string, harness: string, score: number) => {
        const cond = recordCondition(log, s.condition(version, harness));
        append(log, SOLVE_STARTED, { solve, condition: cond, task: taskId });
        append(log, "verdict", { solve, kind: "pass", answer: { answer: 6 }, objective: score });
        append(log, SOLVE_FINISHED, { solve, ending: { outcome: "pass" } });
      };
      addSolve("s-ref-1a", "v1", "t-1", s.digest, 0.72);
      addSolve("s-ref-1b", "v1", "t-1", s.digest, 0.75);
      addSolve("s-ref-2a", "v2", "t-2", s.digest, 0.8);
      let runId = 0;
      let candIndex = 0;
      const candScores = [0.76, 0.74, 0.79, 0.73];
      await session(
        {
          ...s.request,
          contract,
          limits: { ...s.request.limits, practiceSolves: 8 },
          practise: async (task, _dir, harness) => {
            runId += 1;
            const id = `s-run-${String(runId)}`;
            let score = 0.73;
            if (harness !== s.digest) {
              score = candScores[candIndex] ?? 0.7;
              candIndex += 1;
            }
            if (left === "faulty" && runId > 6 && task.version === "v2")
              return { solve: id, ending: { outcome: "non-result", kind: "check", reason: "threw" } };
            addSolve(id, task.version, task.task.taskId, harness, score);
            if (left === "disputed" && runId === 7) {
              append(log, "task.state", {
                version: "v2",
                state: "disputed",
                session: "b-1",
                solve: "s-ref-2a",
              });
            }
            return { solve: id, ending: { outcome: "pass" as const } };
          },
        },
        s,
        s.walled,
      );
      const [refPractice, firstCandPractice, secondCandPractice, underRefPractice] = s
        .of(BUILD_CALL)
        .flatMap(({ tool: name, text: told }) => (name === "practice" && isString(told) ? [told] : []));
      expect(refPractice).not.toContain("Paired vs reference");
      expect(secondCandPractice).not.toMatch(
        /mean turns|mean seconds|mean failed calls|not judged|unassessed/u,
      );
      expect(firstCandPractice).toContain(
        "Paired vs reference: ahead (under 2 solves per arm; weak evidence).",
      );
      expect(firstCandPractice).toContain(
        "Paired vs reference: behind (under 2 solves per arm; weak evidence).",
      );
      expect(firstCandPractice).toContain(
        "Paired vs reference: no repeated pairs yet; provisional across 2 tasks (unreplicated on at least one arm): 1 won, 1 lost, 0 tied; reference against itself on 2 repeated tasks: 1 won, 1 lost, 0 tied.",
      );
      expect(firstCandPractice).toMatch(
        /Harness [0-9a-f]{8}: 2 practice solves across 2 tasks, 0 replicated pairs vs reference on these exact bytes\./u,
      );
      expect(secondCandPractice).toContain("Paired vs reference: ahead.");
      expect(secondCandPractice).toContain("Paired vs reference: behind.");
      expect(secondCandPractice).toContain(
        "Paired vs reference across 2 repeated tasks: 1 won, 1 lost, 0 tied; reference against itself on 2 repeated tasks: 1 won, 1 lost, 0 tied.",
      );
      expect(secondCandPractice).toMatch(
        /Harness [0-9a-f]{8}: 4 practice solves across 2 tasks, 2 replicated pairs vs reference on these exact bytes\./u,
      );
      expect(underRefPractice).toContain("Paired vs reference: ahead.");
      expect(underRefPractice).toContain("Paired vs reference across 1 repeated task: 1 won, 0 lost, 0 tied");
      expect(underRefPractice).toMatch(
        /Working harness [0-9a-f]{8}: \d practice solves across \d tasks?, 1 replicated pair vs reference on these exact bytes\./u,
      );
      expect(secondCandPractice).not.toMatch(/0\.72|0\.73|0\.75|0\.76|0\.74|0\.79|0\.8/u);
    },
  );

  it("re-arms finish notices when harness/ changes to a new digest and opens read_trace on a disputed practice task removed from bench.tasks", async () => {
    const editTwo = call(WRITE_FILE, { path: GUIDE_PATH, content: `${GUIDE}Second variant.\n` });
    const s = await setup([
      call("practice", { tasks: ["t-1"] }),
      edit,
      finish,
      editTwo,
      finish,
      call("drop_v2", {}),
      call(READ_TRACE, { solve: "s-disputed" }),
      finish,
    ]);
    const { log } = s.request;
    const cond = recordCondition(log, s.condition("v2", s.digest));
    append(log, SOLVE_STARTED, { solve: "s-disputed", condition: cond, task: "t-2" });
    append(log, SOLVE_FINISHED, { solve: "s-disputed", ending: { outcome: "fail", kind: "rejected" } });
    const built = await session(
      {
        ...s.request,
        campaign: (bench) => ({
          hook: () => "",
          unmeasured: async (digest) => `Harness ${digest.slice(0, 8)} is unmeasured.`,
          tools: [
            tool({
              name: "drop_v2",
              description: "Simulate refreshPractice dropping a disputed task from bench.tasks.",
              parameters: Type.Object({}),
              execute: async () => {
                append(log, "task.state", {
                  version: "v2",
                  state: "disputed",
                  session: "b-1",
                  solve: "s-disputed",
                });
                bench.tasks = bench.tasks.filter(({ version }) => version !== "v2");
                return text("Dropped.");
              },
            }),
          ],
        }),
      },
      s,
      s.walled,
    );
    const finishes = s
      .of(BUILD_CALL)
      .filter(({ tool: name }) => name === "finish")
      .map((entry) => entry.text);
    expect(finishes).toHaveLength(3);
    const [f0, f1, f2] = finishes;
    expect(f0).toContain("is unmeasured.");
    expect(f1).toContain("is unmeasured.");
    expect(f2).toContain("Finished.");
    const traced = s.of(BUILD_CALL).filter(({ tool: name }) => name === READ_TRACE);
    expect(traced.map((entry) => entry.isError)).toEqual([false]);
    expect(traced.map((entry) => entry.text)[0]).toContain("ending: rejection set aside");
    expect(built.ended).toBe("finished");
  });

  it("remembers every unmeasured digest across A -> B -> A so returning to an already-warned digest does not re-warn", async () => {
    const s = await setup([
      call("practice", { tasks: ["t-1"] }),
      call("write", { path: "harness/agent/BUILT_AGENTS.md", content: "Digest A.\n" }),
      finish,
      call("write", { path: "harness/agent/BUILT_AGENTS.md", content: "Digest B.\n" }),
      finish,
      call("write", { path: "harness/agent/BUILT_AGENTS.md", content: "Digest A.\n" }),
      finish,
    ]);
    const built = await session(
      {
        ...s.request,
        campaign: () => ({
          hook: () => "",
          tools: [],
          unmeasured: async (digest) => `Harness ${digest.slice(0, 8)} is unmeasured.`,
        }),
      },
      s,
      s.walled,
    );
    const finishes = s
      .of(BUILD_CALL)
      .filter(({ tool: name }) => name === "finish")
      .map((entry) => entry.text);
    expect(finishes).toHaveLength(3);
    const [f0, f1, f2] = finishes;
    expect(f0).toContain("is unmeasured.");
    expect(f1).toContain("is unmeasured.");
    expect(f2).toContain("Finished.");
    expect(built.ended).toBe("finished");
  });

  it("sets aside unestablished practice rejections in results, traces and later records, and takes a check defect's task out of practice", async () => {
    for (const ruling of ["unclear", "check-defect", null, "absent", "crashed"] as const) {
      const s = await setup(
        [
          call("practice", { tasks: ["t-2"] }),
          call(READ_TRACE, { solve: "s-3" }),
          call(READ_FILE, { path: "opening.md" }),
          call("practice", { tasks: ["t-2"] }),
          finish,
        ],
        [{ outcome: "fail", kind: "rejected" }],
      );
      const auditor = async (solve: string): Promise<AuditFinding> => {
        if (ruling === "crashed") throw new Error(REASON);
        const finding: AuditFinding = {
          ruling: ruling === "absent" ? null : ruling,
          check: CHECK,
          rule: null,
          field: null,
          reason: REASON,
          probes: [],
        };
        append(s.request.log, "referee.finding", { solve, ...finding });
        return finding;
      };
      const built = await session(ruling === "absent" ? s.request : { ...s.request, auditor }, s, s.walled);
      const [first, second, third, fourth] = s.of(BUILD_CALL).map((entry) => entry.text);
      expect(first).toContain("t-2: rejection set aside. Solve s-3.");
      expect(second).toContain("ending: rejection set aside");
      expect(third).not.toContain("- s-3,");
      const defect = ruling === "check-defect";
      expect(
        practiceRecords(s.events()).records.get("v2")?.get(s.digest) ?? { solves: [], passed: 0 },
      ).toEqual(defect ? { solves: [], passed: 0 } : { solves: ["s-4"], passed: 1 });
      expect(s.sent.join("\n")).not.toContain(CHECK);
      expect(s.sent.join("\n")).not.toContain(REASON);
      expect(JSON.stringify([fourth]).includes("t-2 is no longer a practice task")).toBe(defect);
      expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ practiceSolves: defect ? 1 : 2, changed: false });
      expect(s.of("task.state").filter(({ state }) => state === "disputed")).toEqual(
        defect ? [{ version: "v2", state: "disputed", session: "b-1", solve: "s-3" }] : [],
      );
      expect(built).toMatchObject({ changed: false, dir: null, harness: s.digest });
      expect(s.of("harness.version")).toEqual([]);
    }
  });

  it("starts no session on a task an earlier session's practice ruled a check defect", async () => {
    for (const left of [true, false]) {
      const s = await setup([call("practice", { tasks: ["t-2"] }), finish], [{ outcome: "pass" }]);
      const disputed = { version: "v2", state: "disputed", session: "b-0", solve: "s-0" };
      if (left) append(s.request.log, "task.state", disputed);
      const started = session(s.request, s, s.walled);
      if (left) {
        await expect(started).rejects.toThrow(
          "t-2 is disputed, and a Builder practises on released tasks only",
        );
        expect(s.of("build.started")).toEqual([]);
      } else {
        await started;
        expect(s.of(BUILD_FINISHED).at(-1)).toMatchObject({ practiceSolves: 1 });
      }
    }
  });

  it.each([
    { led: false, requests: 1, ended: "stopped", changed: false },
    { led: true, requests: 3, ended: "finished", changed: true },
  ])("stops at its own cap only where it does not lead its campaign: led $led", async (row) => {
    const s = await setup([call("practice", { tasks: ["t-1", "t-1", "t-2"] }), edit, finish]);
    const built = await session(
      {
        ...s.request,
        cap: { dollars: 35, reserve: 10 },
        limits: { ...LIMITS, concurrency: 3 },
        ...keysIf(row.led, () => ({ campaign: () => ({ tools: [], hook: () => "" }) })),
        practise: async (task, dir, harness, kill) => {
          const ran = await s.request.practise(task, dir, harness, kill);
          append(s.request.log, "build.turn", { session: "b-1", turn: 1, usage: { cost: { total: 30 } } });
          return ran;
        },
      },
      s,
      s.walled,
    );
    expect(s.sent).toHaveLength(row.requests);
    expect(s.sent[0]).toContain(MODE_PROMPTS[row.led ? "builder" : "host"].finish);
    expect(built).toMatchObject({ changed: row.changed, ended: row.ended });
    expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ ended: row.ended, crash: null, practiceSolves: 3 });
  });

  it("refuses a trace of any solve but its practice tasks', and a practice past its budget", async () => {
    const s = await setup([
      call(READ_TRACE, { solve: "s-2" }),
      call("practice", { tasks: ["t-1", "t-1", "t-2", "t-2"] }),
      call("practice", { tasks: ["t-9"] }),
      finish,
    ]);
    await session(s.request, s, s.walled);
    expect(s.exam).toBe("s-2");
    expect(s.sent[1]).toContain("s-2 is not a solve of one of this session's practice tasks");
    expect(s.sent[2]).toContain("only 3 practice solves left, and this asks for 4");
    expect(s.sent[3]).toContain("t-9 is not one of this session's practice tasks: t-1, t-2");
    expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ practiceSolves: 0 });
  });

  it("is shown no solve that a comparison made of a task released afterwards", async () => {
    const s = await setup([call(READ_TRACE, { solve: "g-1-v0" }), finish]);
    const { log } = s.request;
    append(log, SOLVE_STARTED, {
      solve: "g-1-v0",
      comparison: "g-1",
      condition: recordCondition(log, s.condition("v0", s.digest)),
      task: "t",
    });
    append(log, SOLVE_FINISHED, { solve: "g-1-v0", ending: { outcome: "fail", kind: "rejected" } });
    append(log, "task.state", { version: "v0", state: "released" });
    const late = { version: "v0", task: { taskId: "t-0", family: "fixture", publicInput: { base: 5 } } };
    await session({ ...s.request, tasks: [...TASKS, late] }, s, s.walled);
    expect(s.sent[0]).toContain("- t-0 (family fixture): No candidate practice. No reference practice.");
    expect(s.sent[1]).toContain("g-1-v0 is not a solve of one of this session's practice tasks");
    expect(s.sent.join("\n").split("g-1-v0")).toHaveLength(3);
  });

  it.each(["pass", "fail", "non-result", "unpractised"] as const)(
    "reads counted practice after restoring an earlier exact state: %s",
    async (outcome) => {
      const other = call(WRITE_FILE, { path: GUIDE_PATH, content: `${GUIDE}Other method.\n` });
      const restored =
        outcome === "unpractised"
          ? call(WRITE_FILE, { path: GUIDE_PATH, content: `${GUIDE}Untried method.\n` })
          : edit;
      const ending: Ending =
        outcome === "fail"
          ? { outcome, kind: "no-answer" }
          : outcome === "non-result"
            ? { outcome, kind: "killed", reason: "Interrupted" }
            : { outcome: "pass" };
      const s = await setup(
        [
          edit,
          call("practice", { tasks: ["t-1"] }),
          other,
          call("practice", { tasks: ["t-1"] }),
          restored,
          fauxAssistantMessage("Reviewing the restored state."),
          finish,
          finish,
        ],
        [ending],
      );
      const counted = outcome === "pass" || outcome === "fail";
      const notice = "Next campaign move is available.";
      const built = await session(
        { ...s.request, campaign: () => ({ tools: [], hook: () => "", unmeasured: async () => notice }) },
        s,
        s.walled,
      );
      expect(built).toMatchObject({ ended: "finished" });
      expect(s.ran).toHaveLength(2);
      const finishes = s.of(BUILD_CALL).filter(({ tool: name }) => name === "finish");
      expect(finishes[0]?.text).toContain(notice);
      const continued = s.sent[6] ?? "";
      expect(continued.includes("0 practice solves on these exact bytes")).toBe(!counted);
      if (counted) expect(continued).toContain("practice solve across 1 task");
      expect(finishes[1]?.isError).toBe(false);
    },
  );

  it("does not take a comparison snapshot as practice", async () => {
    const s = await setup([edit, call("freeze_for_comparison", {}), fauxAssistantMessage("Ready."), finish]);
    await session(s.request, s, (bench) => [
      ...s.walled(bench),
      tool({
        name: "freeze_for_comparison",
        description: "Freezes the working harness.",
        parameters: Type.Object({}),
        execute: async () => {
          await snapshot(bench);
          return text("Frozen.");
        },
      }),
    ]);
    expect(s.sent.some((msg) => msg.includes("0 practice solves on these exact bytes"))).toBe(true);
    expect(s.ran).toHaveLength(0);
  });

  it("keeps the previous trace available when the working harness no longer opens", async () => {
    const s = await setup([
      edit,
      call("practice", { tasks: ["t-2"] }),
      call(WRITE_FILE, { path: "harness/agent/tools-spec.json", content: "{" }),
      call("inspect", {}),
      finish,
      finish,
    ]);
    await session(s.request, s, (bench) => [
      ...s.walled(bench),
      tool({
        name: "inspect",
        description: "Inspect the current opening.",
        parameters: Type.Object({}),
        execute: async () => text(await openingFor(bench)),
      }),
    ]);
    const opening = s.of(BUILD_CALL).find(({ tool: name }) => name === "inspect")?.text;
    expect(opening).toContain("harness/ does not open");
    expect(opening).toContain(
      `Previous candidate ${s.ran[0]?.digest.slice(0, 8) ?? ""}: passed 1 of 1. Solves: s-3.`,
    );
    expect(opening).not.toContain("Working candidate");
    expect(opening).not.toContain(s.scratch);
  });

  it("uses the reference at practice time across promotion, reversion and an unfinished solve", async () => {
    const s = await setup([]);
    const { log, id } = s.request;
    const reference = "initial-reference";
    append(log, "build.started", { session: id, parent: s.digest, reference });
    const run = (solve: string, harness: string, finished = true) => {
      const condition = recordCondition(log, s.condition("v1", harness));
      append(log, SOLVE_STARTED, { solve, condition });
      if (finished) append(log, SOLVE_FINISHED, { solve, ending: { outcome: "pass" } });
      return lastPractice(s.events(), id).digest;
    };
    expect(run("ref", reference)).toBeNull();
    expect(run("candidate", "A")).toBe("A");
    append(log, "harness.promoted", { harness: "A", from: reference });
    expect(run("after-promotion", "A")).toBe("A");
    const listed = (working: string, ref: string) => {
      const events = s.events();
      return listedPractice(events, TASKS, practiceRecords(events, working, ref), CONTRACT)[0];
    };
    expect(listed("A", "A")).toContain(
      "No candidate practice. Reference: passed 2 of 2. Solves: candidate, after-promotion.",
    );

    expect(run("next", "B")).toBe("B");
    expect(run("ref-again", "A")).toBe("B");
    append(log, "harness.reverted", { harness: reference, from: "A" });
    expect(run("restored", reference)).toBe("B");
    expect(run("unfinished", "C", false)).toBe("B");
    for (const solve of ["next", "candidate"]) append(log, "solve.call", { solve, tool: "bash" });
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
      append(log, "build.checkpoint", { session: by, harness });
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
      const practice = call("practice", { tasks: ["t-2"] });
      const changed = call(WRITE_FILE, { path: GUIDE_PATH, content: "Try a second method.\n" });
      const s = await setup(
        [
          edit,
          practice,
          changed,
          call("probe", {}),
          ...(mode === "failed solve" ? [practice] : []),
          ...(mode === "restart"
            ? [fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" })]
            : []),
          call("practice", { under: "reference", tasks: ["t-2"] }),
          call(WRITE_FILE, { path: "harness/agent/tools-spec.json", content: "{" }),
          finish,
          finish,
        ],
        mode === "failed solve" ? [{ outcome: "pass" }, { outcome: "fail", kind: "no-answer" }] : [],
      );
      const dirs = { ...s, store: join(s.scratch, "pi") };
      const run = () =>
        session(s.request, dirs, (bench) => [
          ...s.walled(bench),
          tool({
            name: "probe",
            description: "Freeze the candidate for a possible comparison.",
            parameters: Type.Object({}),
            execute: async () => {
              const { harness } = await snapshot(bench);
              if (mode === "damaged snapshot") {
                const first = s.ran[0];
                if (first === undefined) throw new Error("Missing practice solve");
                writeFileSync(join(first.dir, "agent/BUILT_AGENTS.md"), "Different bytes.");
              }
              return text(harness.digest);
            },
          }),
        ]);
      if (mode === "restart") await expect(run()).rejects.toThrow("overloaded");
      const built = await run();
      const candidate = s.ran.at(-2)?.digest ?? "";
      expect(s.ran.at(-1)?.digest).toBe(s.digest);
      expect(candidate).not.toBe(s.digest);
      expect(built.harness).toBe(mode === "damaged snapshot" ? null : candidate);
      const ref = s.of(BUILD_CALL).findLast(({ tool: name }) => name === "practice")?.text;
      expect(ref).toContain(
        `${mode === "failed solve" ? "Working" : "Previous"} candidate ${candidate.slice(0, 8)}: passed ${mode === "failed solve" ? "0" : "1"} of 1`,
      );
      expect(textOf(ref).includes("vs reference: behind")).toBe(mode === "failed solve");
    },
  );

  it("practises under the reference harness where asked, and is told the record of the harness that ran", async () => {
    const s = await setup([
      edit,
      call("practice", { tasks: ["t-1"] }),
      call("practice", { tasks: ["t-1"], under: "reference" }),
      finish,
    ]);
    await session(s.request, s, s.walled);
    expect(s.ran[1]).toEqual({ dir: s.request.reference, digest: s.digest });
    expect(s.ran[0]?.digest).not.toBe(s.digest);
    expect(s.sent[3]).toContain("t-1 under the reference harness: pass. Solve s-4.");
    expect(s.sent[3]).toContain("Reference: passed 1 of 2.");
    expect(s.sent[3]).toContain(`Working candidate ${s.ran[0]?.digest.slice(0, 8) ?? ""}: passed 1 of 1.`);
    expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ practiceSolves: 2 });
  });

  it("is told the practice record under the reference a promotion made, and nothing of a comparison's solve under it", async () => {
    const s = await setup([
      edit,
      call("practice", { tasks: ["t-1"] }),
      call("promote", {}),
      call("practice", { tasks: ["t-1"] }),
      call(WRITE_FILE, { path: GUIDE_PATH, content: `${GUIDE}Another method.\n` }),
      call("practice", { tasks: ["t-1"] }),
      finish,
    ]);
    const { log } = s.request;
    const campaign = (bench: Bench) => ({
      hook: () => "",
      tools: [
        tool({
          name: "promote",
          description: "Promote harness/ as a comparison that read a step does.",
          parameters: Type.Object({}),
          execute: async () => {
            const { dir, harness } = await snapshot(bench);
            append(log, SOLVE_STARTED, {
              solve: "g-1-v1",
              comparison: "g-1",
              condition: recordCondition(log, s.condition("v1", harness.digest)),
              task: "t",
            });
            append(log, SOLVE_FINISHED, { solve: "g-1-v1", ending: { outcome: "fail", kind: "no-answer" } });
            append(log, "harness.promoted", { harness: harness.digest });
            bench.reference = { dir, harness };
            return text("Promoted.");
          },
        }),
      ],
    });
    await session({ ...s.request, campaign }, s, s.walled);
    const results = s
      .of(BUILD_CALL)
      .flatMap(({ tool: name, text: told }) => (name === "practice" && isString(told) ? [told] : []));
    expect(results[0]).toContain("passed 1 of 1. Reference: passed 0 of 1.");
    expect(results[1]).toContain("No candidate practice. Reference: passed 2 of 2.");
    expect(results[2]).toContain("passed 1 of 1. Reference: passed 2 of 2.");
    expect(results.join(" ")).not.toContain("started from");
    expect(s.ran).toHaveLength(3);
  });

  it("is told each valid practice answer's band in the task's record under an objective, and none without one", async () => {
    const steps = [edit, call("practice", { tasks: ["t-1", "t-1"] }), finish];
    const measured = await setup(steps, [], false, CHECK, {
      ...CONTRACT,
      objective: { quantity: "cost", direction: "lower" },
    });
    append(measured.request.log, FEASIBLE, {
      version: "v1",
      session: "x-1",
      answer: { answer: "1" },
      objective: { quantity: "cost", direction: "lower", measure: 30 },
    });
    await session(measured.request, measured, measured.walled);
    expect(measured.sent[2]).toContain(
      "passed 2 of 2, the objective against the author's answer: level, 25 to 50% worse.",
    );
    const plain = await setup(steps);
    await session(plain.request, plain, plain.walled);
    expect(plain.sent[2]).toContain("passed 2 of 2.");
    const told = plain
      .of(BUILD_CALL)
      .flatMap(({ tool: name, text: result }) => (name === "practice" && isString(result) ? [result] : []));
    expect(told.map((result) => result.split("Practised candidate").length - 1)).toEqual([1]);
  });

  it("is told a band and never a measure, in a result and a record, and none where no author's answer is on record", async () => {
    const measures = [1 / 8.1, 10_000 / 8.1, 100, 123_456];
    const s = await setup(
      [
        edit,
        call("practice", { tasks: ["t-1", "t-1"] }),
        call("practice", { tasks: ["t-2", "t-2"] }),
        finish,
      ],
      [],
      false,
      CHECK,
      { ...CONTRACT, objective: { quantity: "cost", direction: "lower" } },
    );
    const { log } = s.request;
    append(log, FEASIBLE, {
      version: "v1",
      session: "x-1",
      answer: { answer: "1" },
      objective: { quantity: "cost", direction: "lower", measure: 0.8 / 8.1 },
    });
    const queue = [...measures];
    await session(
      {
        ...s.request,
        limits: { ...LIMITS, concurrency: 1, practiceSolves: 4 },
        practise: async (task, _dir, harness) => {
          const solve = `s-measured-${String(queue.length)}`;
          const condition = recordCondition(log, s.condition(task.version, harness));
          if (queue.length === measures.length) {
            append(log, SOLVE_STARTED, { solve: "g-1-v1", comparison: "g-1", condition, task: "t" });
            append(log, "verdict", {
              solve: "g-1-v1",
              answer: { answer: "42" },
              kind: "pass",
              objective: 8888.5,
            });
            append(log, SOLVE_FINISHED, { solve: "g-1-v1", ending: { outcome: "pass" } });
          }
          append(log, SOLVE_STARTED, { solve, condition, task: "t" });
          const objective = queue.shift() ?? 0;
          append(log, "verdict", { solve, answer: { answer: "42" }, kind: "pass", objective });
          append(log, SOLVE_FINISHED, { solve, ending: { outcome: "pass" } });
          return { solve, ending: { outcome: "pass" } };
        },
      },
      s,
      s.walled,
    );
    const [first, second] = s
      .of(BUILD_CALL)
      .flatMap(({ tool: name, text: told }) => (name === "practice" && isString(told) ? [told] : []));
    expect(first).toContain(
      "Measured the objective (cost) against the author's answer on record: 12 to 25% worse.",
    );
    expect(first).toContain(
      "Measured the objective against the author's answer on record: 90% or more worse.",
    );
    expect(first).toContain(
      "passed 2 of 2, the objective against the author's answer: 12 to 25% worse, 90% or more worse.",
    );
    expect(second).toContain("passed 2 of 2.");
    expect(second).not.toContain("against the author's answer");
    for (const digits of [
      "0.1234",
      "0.1235",
      "1234.5",
      "1235.",
      "0.09876",
      "0.09877",
      "100.0",
      "1.235e+5",
      "123456",
      "8888.5",
    ]) {
      expect(s.sent.join("\n")).not.toContain(digits);
    }
    const passes = s.of("verdict").filter(({ kind }) => kind === "pass");
    expect(passes.map(({ objective }) => objective)).toEqual([8888.5, ...measures]);
  });

  it("states the objective's quantity once a practice result, however many solves and harnesses it names", async () => {
    const quantity = "the summed cost of every listed item";
    const steps = [
      edit,
      call("practice", { tasks: ["t-1"], under: "reference" }),
      call("practice", { tasks: ["t-1", "t-1"] }),
      finish,
    ];
    const s = await setup(steps, [], false, CHECK, {
      ...CONTRACT,
      objective: { quantity, direction: "lower" },
    });
    append(s.request.log, FEASIBLE, {
      version: "v1",
      session: "x-1",
      answer: { answer: "1" },
      objective: { quantity, direction: "lower", measure: 30 },
    });
    await session(s.request, s, s.walled);
    const results = [...(s.sent[3] ?? "").matchAll(/"toolName":"practice","content":(.*?),"details"/gu)];
    const last = results.at(-1)?.[1] ?? "";
    expect(last).toContain("Reference: passed 1 of 2, the objective against the author's answer: level.");
    expect(last).toContain("Measured the objective against the author's answer on record:");
    expect(last.split(quantity)).toHaveLength(2);
  });

  it("compares passing practice in candidate order across both call orders without grading prose", async () => {
    const criterion = "private qualitative preference";
    const contract: Contract = {
      ...CONTRACT,
      objective: {
        quantity: "quality",
        direction: "higher",
        scale: "unit",
        items: [
          { id: "accuracy", weight: 1 },
          { id: "presentation", kind: "judge", criterion },
        ],
      },
    };
    const s = await setup(
      [
        edit,
        call("practice", { tasks: ["t-2"] }),
        call("practice", { tasks: ["t-2"], under: "reference" }),
        call("practice", { tasks: ["t-2"] }),
        call("practice", { tasks: ["t-1"] }),
        call("practice", { tasks: ["t-1"], under: "reference" }),
        finish,
      ],
      [],
      false,
      CHECK,
      contract,
    );
    const { log } = s.request;
    const unpriced = '"ending":{"outcome":"fail","kind":"rejected"}';
    writeFileSync(log, readFileSync(log, "utf8").replace(unpriced, `"billed":0.2,${unpriced}`));
    let count = 0;
    await session(
      {
        ...s.request,
        limits: { ...s.request.limits, practiceSolves: 5 },
        practise: async (task, _dir, harness) => {
          const reference = harness === s.digest;
          const solve = `p-${String(++count)}`;
          const condition = recordCondition(log, s.condition(task.version, harness));
          append(log, SOLVE_STARTED, { solve, condition, task: task.task.taskId });
          const files = keepAnswerFiles(
            log,
            textFiles(
              ["common.md", reference ? "chart.csv" : "table.csv"].map((path) => ({ path, text: "data" })),
            ),
          );
          append(log, "solve.call", {
            solve,
            turn: 1,
            tool: "bash",
            args: { command: "$ANA_TOOLCHAIN/bin/inspect" },
            isError: count === 1,
            text: "",
          });
          append(log, "verdict", {
            solve,
            kind: "pass",
            objective: 0.873,
            files: files.map((file) => ({ ...file })),
          });
          append(log, "referee.marks", {
            solve,
            comparison: "b-1",
            share: reference ? 0.5 : 0.75,
            marks: [],
          });
          append(log, SOLVE_FINISHED, {
            solve,
            ending: { outcome: "pass" },
            seconds: reference ? 60 : count * 10,
            turns: reference ? 8 : count + 1,
            billed: reference ? 0.4 : count / 10,
            tokens: { output: reference ? 900 : count * 100 },
          });
          return { solve, ending: { outcome: "pass" } };
        },
      },
      s,
      s.walled,
    );
    const [first, second, third, , fifth] = s
      .of(BUILD_CALL)
      .flatMap((row) => (row.tool === "practice" && isString(row.text) ? [row.text] : []));
    expect(first).not.toContain("mean cost");
    expect(fifth).toContain("mean cost of a solve on these tasks $0.30 vs $0.35 (dearer on 1 of 2: t-1).");
    expect(second).toContain("mean cost of a solve on these tasks $0.10 vs $0.40.");
    expect(third).toContain("mean cost of a solve on these tasks $0.20 vs $0.40.");
    for (const result of [second, third]) {
      expect(result).toContain("Paired vs reference: ahead (under 2 solves per arm; weak evidence)");
      expect(result).not.toMatch(/files seen only|mean failed calls/u);
      expect(result).not.toContain("0.873");
    }
    expect(s.sent.join(" ")).not.toContain(criterion);
  });

  it("hides judged criteria from Builder and omits code-scored bands on a pure-prose contract", async () => {
    const criterion = "SECRET-CRITERION-NEVER-SHOWN-TO-BUILDER";
    const contract: Contract = {
      ...CONTRACT,
      objective: {
        quantity: "quality",
        direction: "higher",
        scale: "unit",
        items: [{ id: "clarity", weight: 1, kind: "judge", criterion }],
      },
    };
    const steps = [
      edit,
      call("practice", { tasks: ["t-2"] }),
      call("practice", { tasks: ["t-2"], under: "reference" }),
      call(READ_FILE, { path: "opening.md" }),
      finish,
    ];
    const s = await setup(steps, [], false, CHECK, contract);
    append(s.request.log, FEASIBLE, {
      version: "v1",
      session: "x-1",
      answer: { answer: "1" },
      objective: { quantity: "quality", direction: "higher", scale: "unit", measure: 30 },
    });
    await session({ ...s.request, campaign: () => ({ hook: () => "", tools: [] }) }, s, s.walled);
    const [practised] = s
      .of(BUILD_CALL)
      .flatMap(({ tool: toolName, text: told }) => (toolName === "practice" && isString(told) ? [told] : []));
    expect(practised).not.toContain("Measured ");
    const paired = s.of(BUILD_CALL).findLast(({ tool: name }) => name === "practice")?.text;
    expect(paired).toContain("Reference: passed 1 of 1.");
    expect(paired).not.toContain("Paired vs reference");
    expect(s.sent.join("\n")).not.toContain(criterion);
    const [opening] = s
      .of(BUILD_CALL)
      .flatMap(({ tool: toolName, text: told }) => (toolName === READ_FILE && isString(told) ? [told] : []));
    expect(opening).not.toContain(criterion);
  });

  it("reads a practice pair on a judged exam as a comparison would, whichever answers were valid", async () => {
    const weak = "Paired vs reference: ahead (under 2 solves per arm; weak evidence).";
    const [ref, own] = ["reference", "harness"];
    const none = "Paired vs reference: no repeated pairs yet; ";
    const single = `${none}provisional across 1 task (unreplicated on at least one arm):`;
    const twice = "Paired vs reference across 1 repeated task:";
    const itself = "reference against itself on 1 repeated task:";
    const clarity = { id: "clarity", weight: 1, kind: "judge" as const, criterion: "clear" };
    for (const [items, runs] of [
      [
        [clarity],
        [
          [ref, null, "", ""],
          [own, null, "", `${single} 0 won, 0 lost, 1 tied.`],
          [own, 0.5, weak, `${single} 1 won, 0 lost, 0 tied.`],
          [ref, 0.5, "", `${twice} 0 won, 0 lost, 1 tied; ${itself} 1 won, 0 lost, 0 tied.`],
        ],
      ],
      [
        [{ id: "accuracy", weight: 1 }, clarity],
        [
          [ref, 0.5, "", ""],
          [ref, 0.5, "", ""],
          [own, null, "behind", `${single} 0 won, 1 lost, 0 tied; ${itself} 0 won, 0 lost, 1 tied.`],
          [own, 1, "accuracy tied.", `${twice} 0 won, 1 lost, 0 tied; ${itself} 0 won, 0 lost, 1 tied.`],
        ],
      ],
      [
        [{ id: "accuracy", weight: 1 }, clarity],
        [
          [ref, 0.5, "", ""],
          [own, 0.9, "Paired vs reference: ahead", `${single} 1 won, 0 lost, 0 tied.`],
          [ref, 1, "", `${single} 1 won, 0 lost, 0 tied; ${itself} 1 won, 0 lost, 0 tied.`],
        ],
      ],
      [
        [clarity],
        [
          [ref, "unread", "", ""],
          [own, 0.9, "Reference: passed 1 of 1.", ""],
          [ref, 0.5, "", `${single} 1 won, 0 lost, 0 tied.`],
        ],
      ],
    ] as const) {
      const contract: Contract = {
        ...CONTRACT,
        objective: { quantity: "quality", direction: "higher", scale: "unit", items },
      };
      const s = await setup(
        [edit, ...runs.map(([under]) => call("practice", { tasks: ["t-2"], under })), finish],
        runs.map(([, share]) =>
          share === null ? { outcome: "fail", kind: "rejected" } : { outcome: "pass" },
        ),
        false,
        CHECK,
        contract,
      );
      const shares = runs.map(([, share]) => share);
      const practise: BuildRequest["practise"] = async (task, ...rest) => {
        const [ran, share] = [await s.request.practise(task, ...rest), shares.shift() ?? null];
        const { solve } = ran;
        if (share === null) append(s.request.log, "referee.finding", { solve, ruling: "solver-fail" });
        else {
          append(s.request.log, "verdict", {
            solve,
            kind: "pass",
            objective: 0.9,
            scores: { accuracy: 0.9 },
          });
          if (share !== "unread")
            append(s.request.log, "referee.marks", { solve, comparison: "b-1", share, marks: [] });
        }
        return ran;
      };
      await session(
        { ...s.request, limits: { ...LIMITS, practiceSolves: runs.length }, practise },
        s,
        s.walled,
      );
      const told = s.of(BUILD_CALL).flatMap((row) => (row.tool === "practice" ? [textOf(row.text)] : []));
      expect(told).toHaveLength(runs.length);
      for (const [i, run] of runs.entries()) {
        expect(told[i]).toContain(run[2]);
        expect(told[i]).toContain(run[3]);
      }
    }
  });

  it("reports per-item coarse practice bands against author scores and falls back to 1.0 on unit scale without leaking raw numbers", async () => {
    const rubric: Contract = {
      ...CONTRACT,
      objective: {
        quantity: "quality",
        direction: "higher",
        scale: "unit",
        items: [
          { id: "accuracy", weight: 2 },
          { id: "coverage", weight: 1 },
          { id: "diagnostics", weight: 1 },
        ],
      },
    };
    const pairedCalls = [
      call("practice", { tasks: ["t-1"], under: "reference" }),
      call("write", { path: GUIDE_PATH, content: "Candidate.\n" }),
      call("practice", { tasks: ["t-1"] }),
      finish,
    ];
    const withAuthor = await setup(pairedCalls, [], false, CHECK, rubric);
    append(withAuthor.request.log, FEASIBLE, {
      version: "v1",
      session: "x-1",
      answer: { answer: "1" },
      objective: {
        quantity: "quality",
        direction: "higher",
        scale: "unit",
        measure: 0.95,
        scores: { accuracy: 0.96, coverage: 0.92, diagnostics: 0.94 },
      },
    });
    const preview = await building(withAuthor.request);
    expect(preview.tools.map(({ name }) => name)).toContain("practice");
    expect(preview.opening).toContain("t-1");
    expect(preview.nudge).toContain(
      `: 0 of ${String(LIMITS.turns)} turns, 0 of ${String(LIMITS.wallSeconds / 60)} minutes active`,
    );
    expect(preview.finish).not.toContain("compare");

    const refScores = { accuracy: 0.9, coverage: 0.875, diagnostics: 0.65 };
    const scoresByTask = { accuracy: 0.955, coverage: 0.87, diagnostics: 0.64 };
    let authorCalls = 0;
    await session(
      {
        ...withAuthor.request,
        practise: async (task, dir, digest, kill) => {
          const ran = await withAuthor.request.practise(task, dir, digest, kill);
          const callIndex = authorCalls;
          authorCalls += 1;
          append(withAuthor.request.log, "verdict", {
            solve: ran.solve,
            task: task.task.taskId,
            kind: "pass",
            objective: callIndex === 0 ? 0.82 : 0.856,
            scores: callIndex === 0 ? refScores : scoresByTask,
          });
          return ran;
        },
      },
      withAuthor,
      withAuthor.walled,
    );
    const authorReply = withAuthor
      .of(BUILD_CALL)
      .flatMap(({ tool: toolName, text: told }) => (toolName === "practice" && isString(told) ? [told] : []))
      .at(-1);
    expect(authorReply).toContain(
      "Items (vs author): accuracy level, coverage 3 to 6% worse, diagnostics 25 to 50% worse.",
    );
    expect(authorReply).toContain("Items vs reference: accuracy ahead, coverage tied, diagnostics behind.");
    for (const raw of ["0.955", "0.87", "0.64", "0.96", "0.92", "0.94"]) {
      expect(authorReply).not.toContain(raw);
    }

    const noAuthor = await setup(pairedCalls, [], false, CHECK, rubric);
    let noAuthorCalls = 0;
    await session(
      {
        ...noAuthor.request,
        practise: async (task, dir, digest, kill) => {
          const ran = await noAuthor.request.practise(task, dir, digest, kill);
          const callIndex = noAuthorCalls;
          noAuthorCalls += 1;
          append(noAuthor.request.log, "verdict", {
            solve: ran.solve,
            task: task.task.taskId,
            kind: "pass",
            objective: 0.65,
            ...(callIndex === 0 ? {} : { scores: { accuracy: 0.995, coverage: 0.94, diagnostics: 0.35 } }),
          });
          return ran;
        },
      },
      noAuthor,
      noAuthor.walled,
    );
    const ceilingReply = noAuthor
      .of(BUILD_CALL)
      .flatMap(({ tool: toolName, text: told }) => (toolName === "practice" && isString(told) ? [told] : []))
      .at(-1);
    expect(ceilingReply).toContain(
      "Items (vs 1.0): accuracy level, coverage 6 to 12% worse, diagnostics 50 to 90% worse.",
    );
    expect(ceilingReply).not.toContain("Items vs reference:");
    for (const raw of ["0.995", "0.94", "0.35"]) {
      expect(ceilingReply).not.toContain(raw);
    }

    const partialRepeated = await setup(
      [
        call("practice", { tasks: ["t-1", "t-1"], under: "reference" }),
        call("write", { path: GUIDE_PATH, content: "Candidate.\n" }),
        call("practice", { tasks: ["t-1", "t-1"] }),
        finish,
      ],
      [],
      false,
      CHECK,
      rubric,
    );
    let partialCalls = 0;
    await session(
      {
        ...partialRepeated.request,
        limits: { ...partialRepeated.request.limits, practiceSolves: 4 },
        practise: async (task, dir, digest, kill) => {
          const ran = await partialRepeated.request.practise(task, dir, digest, kill);
          const at = partialCalls;
          partialCalls += 1;
          if (at !== 0) {
            append(partialRepeated.request.log, "verdict", {
              solve: ran.solve,
              task: task.task.taskId,
              kind: "pass",
              objective: at === 1 ? 0.82 : 0.856,
              scores: at === 1 ? refScores : scoresByTask,
            });
          }
          return ran;
        },
      },
      partialRepeated,
      partialRepeated.walled,
    );
    const partialReply = partialRepeated
      .of(BUILD_CALL)
      .flatMap(({ tool: toolName, text: told }) => (toolName === "practice" && isString(told) ? [told] : []))
      .at(-1);
    expect(partialReply).toContain(
      "Items vs reference (under 2 valid observations per arm; weak evidence): accuracy ahead, coverage tied, diagnostics behind.",
    );
  });

  it("names each valid answer's band by the gain a comparison reads, at every band and either way", async () => {
    const gains = [
      -0.95, -0.7, -0.35, -0.18, -0.08, -0.04, -0.02, -0.005, 0.005, 0.02, 0.04, 0.08, 0.18, 0.35, 0.7, 0.95,
    ];
    const bands = [
      "90% or more worse",
      "50 to 90% worse",
      "25 to 50% worse",
      "12 to 25% worse",
      "6 to 12% worse",
      "3 to 6% worse",
      "1 to 3% worse",
      "level",
    ];
    const expected = [...bands, ...bands.toReversed().map((band) => band.replace("worse", "better"))];
    const author = 0.8 / 8.1;
    const measureAt = (direction: "lower" | "higher", gain: number) =>
      (direction === "lower") === gain < 0 ? author / (1 - Math.abs(gain)) : author * (1 - Math.abs(gain));
    for (const direction of ["lower", "higher"] as const) {
      const s = await setup([finish], [], false, CHECK, {
        ...CONTRACT,
        objective: { quantity: "cost", direction },
      });
      const { log } = s.request;
      append(log, FEASIBLE, {
        version: "v1",
        session: "x-1",
        answer: { answer: "1" },
        objective: { quantity: "cost", direction, measure: author },
      });
      const measures = gains.map((gain) => measureAt(direction, gain));
      for (const [at, objective] of measures.entries()) {
        const solve = `s-band-${String(at)}`;
        append(log, SOLVE_STARTED, {
          solve,
          condition: recordCondition(log, s.condition("v1", s.digest)),
          task: "t",
        });
        append(log, "verdict", { solve, answer: { answer: "42" }, kind: "pass", objective });
        append(log, SOLVE_FINISHED, { solve, ending: { outcome: "pass" } });
      }
      await session(s.request, s, s.walled);
      const opening = s.sent[0] ?? "";
      expect(opening).toContain(`cost against the author's answer: ${expected.join(", ")}. Solves:`);
      for (const measure of [author, ...measures]) expect(opening).not.toContain(measure.toPrecision(4));
    }
  });

  it("states the objective's quantity once in the opening, however long and whatever word it begins with", async () => {
    const long = `the mean ${"weighted lateness of every job past its due time, ".repeat(6)}over all machines`;
    expect(long.length).toBeGreaterThan(300);
    for (const quantity of [long, "lower bound on the summed cost"]) {
      const s = await setup([finish], [], false, CHECK, {
        ...CONTRACT,
        objective: { quantity, direction: "lower" },
      });
      await session(s.request, s, s.walled);
      expect(s.sent[0]?.split(quantity)).toHaveLength(2);
    }
  });

  it("is told where its answers stand against a released task's author's answer, and nothing of a held-out one's", async () => {
    const objective = { ...CONTRACT, objective: { quantity: "cost", direction: "lower" as const } };
    const steps = [edit, call("practice", { tasks: ["t-1"] }), finish];
    const told = async (authored: readonly (readonly [string, number])[]) => {
      const s = await setup(steps, [], false, CHECK, objective);
      for (const [version, measure] of authored) {
        append(s.request.log, FEASIBLE, {
          version,
          session: "x-1",
          answer: { answer: "1" },
          objective: { quantity: "cost", direction: "lower", measure },
        });
      }
      await session(s.request, s, s.walled);
      return clockless(/"toolName":"practice","content":(.*?),"details"/u.exec(s.sent[2] ?? "")?.[1] ?? "");
    };
    expect(await told([["v1", 12]])).toContain(
      "Measured the objective (cost) against the author's answer on record: 50 to 90% worse.",
    );
    const none = await told([]);
    expect(none).not.toContain("against the author's answer");
    expect(await told([["v3", 5]])).toBe(none);
    expect(await told([["v3", 7]])).toBe(none);
  });

  it("hides judge criteria on pure-judge contracts and discloses permanent practice-family closure", async () => {
    const criterion = "Check executive narrative clarity and methodological soundness thoroughly.";
    const judgedContract = {
      ...CONTRACT,
      objective: {
        quantity: "holistic quality",
        direction: "higher" as const,
        scale: "unit" as const,
        items: [{ id: "narrative", weight: 1, kind: "judge" as const, criterion }],
      },
    };
    const s = await setup(
      [call(READ_FILE, { path: "opening.md" }), call("practice", { tasks: ["t-1"] }), finish],
      [],
      false,
      CHECK,
      judgedContract,
    );
    const { log } = s.request;
    append(log, "verdict", { solve: "s-1", answer: { answer: "1" }, kind: "pass" });
    append(log, FEASIBLE, { version: "v1", session: "x-1", answer: { answer: "1" } });
    await session(
      {
        ...s.request,
        practise: async (task, _dir, harness) => {
          const solve = "s-judged-1";
          const condition = recordCondition(log, s.condition(task.version, harness));
          append(log, SOLVE_STARTED, { solve, condition, task: "t-1" });
          append(log, "verdict", { solve, answer: { answer: "1" }, kind: "pass" });
          append(log, SOLVE_FINISHED, { solve, ending: { outcome: "pass" } });
          return { solve, ending: { outcome: "pass" } };
        },
      },
      s,
      s.walled,
    );
    const calls = s.of(BUILD_CALL);
    const opening = calls.find(({ tool: name }) => name === READ_FILE)?.text;
    expect(opening).toContain("narrative (a model marks each answer against private points)");
    expect(s.sent.join("\n")).not.toContain(criterion);
    expect(s.sent.join("\n")).toContain("released practice tasks themselves never count");
  });

  it("is not given the correctness model a v1 state carries, whose exam holds hidden values", async () => {
    const s = await setup([finish]);
    const kept = ["correctness-model", ".bundle-snapshots/4cc4dd31/correctness-model"];
    for (const dir of kept) {
      mkdirSync(join(s.parent, dir), { recursive: true });
      writeFileSync(join(s.parent, dir, "tasks.json"), '[{"hidden":{}}]');
    }
    let given: boolean[] = [];
    await session(s.request, s, (bench) => {
      given = ["agent", ...kept].map((name) => existsSync(join(bench.home, "harness", name)));
      return s.walled(bench);
    });
    expect(given).toEqual([true, false, false]);
  });

  it("installs into its own copy of the parent's programs, and freezes no script or link naming its home", async () => {
    const bin = (s: { home: string }) => join(s.home, "harness", ".toolchain", "bin");
    const s = await setup(
      [
        call("practice", { tasks: ["t-1"] }),
        () => {
          writeFileSync(join(bin(s), "greet"), `#!/bin/sh\nexec ${bin(s)}/hello\n`);
          chmodSync(join(bin(s), "greet"), 0o755);
          symlinkSync(join(bin(s), "hello"), join(bin(s), "linked"));
          return call("practice", { tasks: ["t-1"] });
        },
        () => {
          writeFileSync(join(bin(s), "greet"), '#!/bin/sh\nexec "$(dirname "$0")/hello"\n');
          rmSync(join(bin(s), "linked"));
          symlinkSync("../../../log.jsonl", join(bin(s), "linked"));
          return call("practice", { tasks: ["t-1"] });
        },
        () => {
          rmSync(join(bin(s), "linked"));
          symlinkSync("hello", join(bin(s), "linked"));
          return call("practice", { tasks: ["t-1"] });
        },
        finish,
      ],
      [],
      true,
    );
    const built = await session(s.request, s, s.walled);
    expect(s.ran[0]?.digest).toBe(s.digest);
    expect(JSON.stringify(s.of(BUILD_CALL)[1])).toContain(
      "harness/.toolchain/bin/greet, harness/.toolchain/bin/linked name your home",
    );
    expect(JSON.stringify(s.of(BUILD_CALL)[2])).toContain("a link that points outside it");
    expect(s.ran).toHaveLength(2);
    expect(s.ran[1]?.digest).not.toBe(s.digest);
    const greet = Bun.spawnSync([join(s.ran[1]?.dir ?? "", ".toolchain", "bin", "greet")]);
    expect(greet.stdout.toString()).toBe("hello-from-the-tool-tree\n");
    expect(built).toMatchObject({ harness: s.ran[1]?.digest, changed: true });
    expect(existsSync(join(s.parent, ".toolchain", "bin", "greet"))).toBe(false);
    const trees = readdirSync(s.request.states).filter((name) => name.startsWith("tree-"));
    expect(trees).toHaveLength(2);
    const moved = `${s.request.states}-moved`;
    renameSync(s.request.states, moved);
    const reopened = await openHarness(join(moved, s.ran[1]?.digest ?? ""));
    expect(reopened.digest).toBe(s.ran[1]?.digest ?? "");

    const practise = call("practice", { tasks: ["t-1"] });
    const undone = await setup(
      [
        practise,
        () => {
          writeFileSync(join(bin(undone), "extra"), "");
          return practise;
        },
        () => {
          rmSync(join(bin(undone), "extra"));
          return practise;
        },
        () => {
          writeFileSync(join(bin(undone), "late"), "");
          writeFileSync(join(undone.home, "harness", TOOLS_SPEC_FILE), "{");
          return finish;
        },
      ],
      [],
      true,
    );
    await session(undone.request, undone, undone.walled);
    expect(new Set(undone.ran.map(({ digest }) => digest)).size).toBe(2);
    expect(undone.of(BUILD_FINISHED)[0]?.broken).toStartWith("the harness does not open");
    expect(readdirSync(undone.request.states).filter((name) => name.startsWith("tree-"))).toHaveLength(2);
  });

  it("freezes no tool tree that is a link out of its home, and copies nothing it names", async () => {
    const tree = (s: { home: string }) => join(s.home, HOME_TOOL_TREE);
    const s = await setup(
      [
        () => {
          const outside = join(dirname(s.home), "outside");
          lay(outside, { "secret.txt": "OUTSIDE-CANARY\n" });
          rmSync(tree(s), { recursive: true });
          symlinkSync(outside, tree(s));
          return call("practice", { tasks: ["t-1"] });
        },
        finish,
      ],
      [],
      true,
    );
    await session(s.request, s, s.walled);
    expect(JSON.stringify(s.of(BUILD_CALL)[0])).toContain(
      "the harness does not open: harness/.toolchain is a link, or lies outside your home",
    );
    expect(s.ran).toHaveLength(0);
    const copies = readdirSync(s.request.states).filter((name) => name.startsWith("tree-"));
    expect(copies.filter((name) => existsSync(join(s.request.states, name, "secret.txt")))).toEqual([]);
  });

  it("ends when a practice solve could not be run, and does not show the Builder why", async () => {
    const s = await setup([call("practice", { tasks: ["t-1", "t-2"] }), finish]);
    const stop = `the verifier could not decide t-1, so the run stops: ${CHECK}: threw`;
    let reached = false;
    await expect(
      session(
        {
          ...s.request,
          practise: async (task, _dir, _digest, kill) => {
            if (task.version === "v1") throw new Error(stop);
            await new Promise((resolve) => {
              kill.addEventListener("abort", resolve, { once: true });
            });
            reached = true;
            return { solve: "s-killed", ending: { outcome: "non-result", kind: "killed", reason: "killed" } };
          },
        },
        s,
        s.walled,
      ),
    ).rejects.toThrow(stop);
    expect(reached).toBe(true);
    expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ ended: "crashed", crash: stop, changed: false });
    expect(JSON.stringify(s.of(BUILD_CALL)[0])).toContain("A practice solve could not be run");
    expect(JSON.stringify(s.of(BUILD_CALL))).not.toContain(CHECK);
    expect(s.sent.join("\n")).not.toContain(CHECK);
    expect(s.of(BUILD_CALL).map(({ tool: name }) => name)).toEqual(["practice"]);
  });

  it("starts no practice solve after a host fault, in the faulted call or in one queued behind it", async () => {
    const both = fauxAssistantMessage(
      [fauxToolCall("practice", { tasks: ["t-1", "t-2"] }), fauxToolCall("practice", { tasks: ["t-2"] })],
      toolUse,
    );
    const s = await setup([both, finish]);
    const started: string[] = [];
    await expect(
      session(
        {
          ...s.request,
          limits: { ...LIMITS, concurrency: 1 },
          practise: async (task, _dir, _digest, kill) => {
            started.push(task.version);
            if (kill.aborted) throw kill.reason;
            throw new Error("host fault");
          },
        },
        s,
        s.walled,
      ),
    ).rejects.toThrow("host fault");
    expect(started).toEqual(["v1"]);
    expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ ended: "crashed", practiceSolves: 2 });
  });

  it("keeps the harness a crashed session last practised as a harness snapshot, and no edit after it", async () => {
    const failed = fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" });
    const tried = await setup([edit, call("practice", { tasks: ["t-1"] }), failed]);
    const kept = await session(tried.request, tried, tried.walled);
    expect(kept).toMatchObject({ changed: true, ended: "crashed" });
    expect(tried.of("build.checkpoint")).toEqual([{ session: "b-1", harness: kept.harness }]);
    expect(crashedRun(read(tried.request.log)).count).toBe(0);
    const later = call(WRITE_FILE, { path: GUIDE_PATH, content: `${GUIDE}More.\n` });
    const edited = await setup([edit, call("practice", { tasks: ["t-1"] }), later, failed]);
    const ran = await session(edited.request, edited, edited.walled);
    expect(ran).toMatchObject({ changed: true, ended: "crashed" });
    expect(ran.harness).not.toBe(kept.harness);
    expect(edited.of("build.checkpoint")).toEqual([{ session: "b-1", harness: kept.harness }]);
    expect(crashedRun(read(edited.request.log)).count).toBe(0);
    const unpractised = await setup([edit, failed]);
    expect(await session(unpractised.request, unpractised, unpractised.walled)).toMatchObject({
      changed: true,
      ended: "crashed",
    });
    expect(unpractised.of("build.checkpoint")).toEqual([]);
    expect(crashedRun(read(unpractised.request.log)).count).toBe(1);
  });

  it.each(["practised", "reference-practice", "unpractised", "missing", "mismatched", "snapshotted"])(
    "recovers a cut session from its last practised state only where it opens: %s",
    async (state) => {
      const failed = fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" });
      const later = call(WRITE_FILE, { path: GUIDE_PATH, content: `${GUIDE}More.\n` });
      const referencePractice =
        state === "reference-practice" ? [call("practice", { tasks: ["t-1"], under: "reference" })] : [];
      const practice =
        state === "unpractised" ? [] : [call("practice", { tasks: ["t-1"] }), ...referencePractice];
      const s = await setup([edit, ...practice, later, failed]);
      await session(s.request, s, s.walled);
      const cut = join(s.scratch, "cut.jsonl");
      for (const event of read(s.request.log)) {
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
      const harnessSnapshots = () => read(cut).filter(({ kind }) => kind === "build.checkpoint");
      const recoverable = ["practised", "reference-practice", "snapshotted"].includes(state);
      expect(harnessSnapshots().map(({ data }) => data)).toEqual(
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
      await expect(
        session({ ...s.request, id: "b-2", log: cut, parent: parent.dir }, s, s.walled),
      ).rejects.toThrow("already opened its Builder conversation");
      expect(read(cut)).toHaveLength(ended);
      expect(harnessSnapshots()).toHaveLength(1);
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
    const dirs = { ...s, store: join(s.scratch, "pi") };
    expect(await session({ ...s.request, kill: kill.signal }, dirs, s.walled)).toMatchObject({
      ended: "killed",
      harness: null,
    });
    expect(s.of(BUILD_FINISHED)).toEqual([]);
    expect(readdirSync(s.request.states)).toEqual(before);
  });

  it.each(["practised", "unpractised"])(
    "keeps only practised bytes when a live session is killed: %s",
    async (state) => {
      const practice = state === "practised";
      const kill = new AbortController();
      const later = call(WRITE_FILE, { path: GUIDE_PATH, content: `${GUIDE}More.\n` });
      const s = await setup([
        edit,
        ...(practice ? [call("practice", { tasks: ["t-1"] })] : []),
        later,
        () => {
          kill.abort();
          return fauxAssistantMessage("");
        },
      ]);
      expect(await session({ ...s.request, kill: kill.signal }, s, s.walled)).toMatchObject({
        ended: "killed",
      });
      expect(s.of("build.checkpoint")).toEqual(
        practice ? [{ session: "b-1", harness: s.ran.at(-1)?.digest ?? null }] : [],
      );
      if (practice) {
        const calls = s.of(BUILD_CALL).map(({ text: body }) => (isString(body) ? body : ""));
        expect(calls[1]).toContain("1 practice solve across 1 task");
        expect(calls.join(" ")).not.toContain("no practice solve has run harness/");
      }
    },
  );

  it("refuses an incomplete tool declaration, and shows the Builder no path of the host's", async () => {
    const declaring = '{ "presets": ["bash"], "tools": [{ "name": "scale_base", "kind": "reader" }] }\n';
    const s = await setup([
      call(WRITE_FILE, { path: "harness/agent/tools-spec.json", content: declaring }),
      call("practice", { tasks: ["t-1"] }),
      finish,
    ]);
    const built = await session(s.request, s, s.walled);
    expect(JSON.stringify(s.of(BUILD_CALL)[1])).toContain(
      "the harness does not open: agent/tools-spec.json needs a description and parameters for scale_base",
    );
    expect(built).toMatchObject({ harness: null, changed: false });
    expect(s.ran).toEqual([]);
    expect(JSON.stringify(s.of(BUILD_CALL))).not.toContain(s.request.states);
    expect(JSON.stringify(s.of(BUILD_CALL))).not.toContain(s.scratch);
  });

  it(
    "ends at its deadline, and blames no host, when the deadline reaches a practice solve queued at the host",
    async () => {
      const s = await setup([call("practice", { tasks: ["t-1", "t-2"] }), finish]);
      const built = await session(
        {
          ...s.request,
          limits: { ...LIMITS, wallSeconds: QUEUED_WALL_SECONDS },
          practise: async (task, _dir, _digest, kill) => {
            if (!kill.aborted) {
              await new Promise((resolve) => {
                kill.addEventListener("abort", resolve, { once: true });
              });
            }
            if (task.version === "v2") kill.throwIfAborted();
            return { solve: "s-killed", ending: { outcome: "non-result", kind: "killed", reason: "killed" } };
          },
        },
        s,
        s.walled,
      );
      expect(built).toMatchObject({ ended: "wall", changed: false });
      expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ ended: "wall", crash: null, practiceSolves: 1 });
      expect(JSON.stringify(s.of(BUILD_CALL))).not.toContain("the host's fault");
    },
    3000 * QUEUED_WALL_SECONDS,
  );

  it("remembers a failed practice check and the last practised harness after a durable interruption", async () => {
    const practice = fauxAssistantMessage(
      [fauxToolCall("practice", { tasks: ["t-2"] }), fauxToolCall(READ_FILE, { path: "opening.md" })],
      toolUse,
    );
    const s = await setup(
      [
        edit,
        practice,
        call(WRITE_FILE, { path: GUIDE_PATH, content: "A later guide.\n" }),
        fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" }),
        practice,
        call(WRITE_FILE, { path: "harness/agent/tools-spec.json", content: "{" }),
        finish,
        finish,
      ],
      [{ outcome: "non-result", kind: "check", reason: "check failed" }],
    );
    const dirs = { ...s, store: join(s.scratch, "pi") };
    const opened = performance.now();
    await expect(session(s.request, dirs, s.walled)).rejects.toThrow("overloaded");
    expect(s.ran).toHaveLength(1);
    expect(s.of(BUILD_FINISHED)).toEqual([]);
    const kept = readdirSync(s.request.states).filter((name) => name !== "deliverables");
    expect(kept).toEqual([s.ran[0]?.digest ?? ""]);
    const limits = { ...LIMITS, turns: 7 };
    const resumed = await session({ ...s.request, limits }, dirs, s.walled);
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
    expect(s.of(BUILD_CALL).findLast(({ tool: name }) => name === "practice")?.text).toContain(
      "t-2 is no longer a practice task",
    );

    const t1 = await setup([fauxAssistantMessage("", { stopReason: "error", errorMessage: "boom" }), finish]);
    const t1Dirs = { ...t1, store: join(t1.scratch, "pi") };
    await expect(session(t1.request, t1Dirs, t1.walled)).rejects.toThrow("boom");
    append(t1.request.log, BUILD_CALL, {
      session: t1.request.id,
      turn: 0,
      tool: "steer",
      text: "examiner done",
    });
    append(t1.request.log, "build.turn", {
      session: t1.request.id,
      turn: 1,
      activeSeconds: 1,
      stopReason: "aborted",
    });
    const t1Resumed = await session(t1.request, t1Dirs, t1.walled);
    expect(t1Resumed.ended).toBe("finished");
    expect(t1.sent.at(-1)).not.toContain("Continue in the same workspace.");
  });

  it("takes a task out of practice when its own check could not run", async () => {
    const s = await setup(
      [call("practice", { tasks: ["t-2"] }), call("practice", { tasks: ["t-2"] }), finish],
      [{ outcome: "non-result", kind: "check", reason: `${CHECK}: threw` }],
    );
    await session(s.request, s, s.walled);
    expect(s.sent[1]).toContain("t-2: no result (check). Solve s-3.");
    expect(s.sent[1]).toContain("The task's own check could not run on this answer");
    expect(s.sent[2]).toContain("t-2 is no longer a practice task");
    expect(s.sent.join("\n")).not.toContain(CHECK);
    expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ practiceSolves: 1, faultyChecks: ["v2"] });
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
  const OBJECTIVE = { quantity: "cost", direction: "lower" } as const;

  async function everythingRead(kept: Kept, leak: "sealed" | "leaking" = "sealed"): Promise<string> {
    const stop = fauxAssistantMessage("I think that is enough.");
    const s = await setup(
      [
        edit,
        call("practice", { tasks: ["t-1", "t-2"] }),
        call("practice", { tasks: ["t-1", "t-2"], under: "reference" }),
        call(READ_TRACE, { solve: "s-3" }),
        call(READ_TRACE, { solve: "s-3", call: leak === "leaking" ? 2 : 1 }),
        call(READ_FILE, { path: "opening.md" }),
        stop,
        finish,
      ],
      [{ outcome: "fail", kind: "rejected" }, { outcome: "pass" }, { outcome: "pass" }, { outcome: "pass" }],
      false,
      kept.check,
      { ...CONTRACT, objective: OBJECTIVE },
    );
    const { log } = s.request;
    for (const version of ["h1", "h2", "h3"]) {
      const task = {
        taskId: `x-${version}`,
        family: kept.family,
        publicInput: { base: kept.base },
        hidden: kept.hidden,
      };
      append(log, "task.proposed", {
        version,
        taskId: task.taskId,
        session: "x-1",
        task,
        claim: { grade: 3, stops: kept.claim },
      });
      append(log, "task.gate", { version, gate: 1, outcome: "passed" });
      append(log, FEASIBLE, {
        version,
        session: "x-1",
        answer: kept.hidden,
        objective: { ...OBJECTIVE, measure: kept.measure },
      });
    }
    append(log, FEASIBLE, {
      version: "v1",
      session: "x-1",
      answer: { answer: "1" },
      objective: { ...OBJECTIVE, measure: 25 },
    });
    append(log, "comparison.started", {
      session: "g-0",
      old: s.digest,
      fresh: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      starter: s.digest,
      setting: settingId(s.condition("h1", s.digest)),
      tasks: kept.won === "h1" ? ["h1", "h3"] : ["h2", "h3"],
      solves: 1,
      level: 0.05,
    });
    append(log, "comparison.reported", {
      session: "g-0",
      old: s.digest,
      fresh: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      reading: "no-step",
      scored: { wins: 0, losses: 0, ties: 2, p: 1, unsolved: 0 },
      versions: kept.won === "h1" ? ["h1", "h3"] : ["h2", "h3"],
      aside: [],
      setting: settingId(s.condition("h1", s.digest)),
      solves: 1,
    });
    append(log, "comparison.started", {
      session: "g-1",
      old: s.digest,
      fresh: FRESH,
      starter: s.digest,
      setting: settingId(s.condition("h1", s.digest)),
      tasks: kept.won === "h1" ? ["h1", "h2"] : ["h2", "h1"],
      solves: 1,
      level: 0.05,
    });
    for (const version of ["h1", "h2"]) {
      for (const side of [s.digest, FRESH]) {
        const solve = `g-1-${version}-${side.slice(0, 4)}`;
        const lost = version === kept.won && side === s.digest;
        append(log, SOLVE_STARTED, {
          solve,
          comparison: "g-1",
          condition: recordCondition(log, s.condition(version, side)),
          task: `x-${version}`,
        });
        append(log, "solve.call", {
          solve,
          turn: 1,
          tool: "bash",
          args: { command: "run" },
          isError: false,
          text: `answer ${kept.hidden}`,
        });
        if (lost) {
          append(log, "verdict", {
            solve,
            answer: { answer: kept.hidden },
            kind: "fail",
            blocking: [kept.check],
          });
          append(log, "referee.refused", {
            solve,
            task: `x-${version}`,
            asked: { ruling: "check-defect", check: kept.check, reason: kept.reason, probes: [] },
            why: `a check-defect names one of the refusing checks: ${kept.check}`,
          });
          append(log, "referee.finding", {
            solve,
            ruling: "solver-fail",
            check: kept.check,
            reason: kept.reason,
          });
        } else {
          append(log, "verdict", {
            solve,
            answer: { answer: kept.hidden },
            kind: "pass",
            objective: kept.measure,
          });
        }
        append(log, SOLVE_FINISHED, {
          solve,
          ending: lost ? { outcome: "fail", kind: "rejected" } : { outcome: "pass" },
        });
      }
    }
    append(log, "exam.started", { session: "x-1" });
    append(log, SOLVE_STARTED, {
      solve: TRIED,
      comparison: "x-1",
      condition: recordCondition(log, s.condition("h1", s.digest)),
      task: "x-h1",
    });
    append(log, "solve.call", {
      solve: TRIED,
      turn: 1,
      tool: "bash",
      args: { command: "run" },
      isError: false,
      text: `tried ${kept.hidden}`,
    });
    append(
      log,
      "verdict",
      kept.tried === "pass"
        ? { solve: TRIED, answer: { answer: kept.hidden }, kind: "pass", objective: kept.measure }
        : { solve: TRIED, answer: { answer: kept.hidden }, kind: "fail", blocking: [kept.check] },
    );
    append(log, SOLVE_FINISHED, {
      solve: TRIED,
      ending: kept.tried === "pass" ? { outcome: "pass" } : { outcome: "fail", kind: "rejected" },
      turns: kept.tried === "pass" ? 4 : 9,
      billed: 0.5,
    });
    append(log, "exam.finished", { session: "x-1", ended: "finished", note: null });
    const marks = [{ point: 1, place: kept.reason, met: kept.won === "h1" }];
    append(log, "referee.call", {
      reader: `judge-${kept.check}`,
      tool: "record_marks",
      isError: false,
      args: { marks },
    });
    append(log, "referee.marks", {
      comparison: "g-1",
      task: "x-h1",
      solve: `g-1-h1-${FRESH.slice(0, 4)}`,
      reader: `judge-${kept.check}`,
      marks,
      share: kept.won === "h1" ? 1 : 0,
    });
    append(log, "referee.draft", {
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
    append(log, "comparison.reported", {
      session: "g-1",
      old: s.digest,
      fresh: FRESH,
      reading: "no-step",
      scored: { wins: 1, losses: 0, ties: 1, p: 0.5, unsolved: 0 },
      valid: { old: [1, 1], fresh: [0, 2] },
      versions: kept.won === "h1" ? ["h1", "h2"] : ["h2", "h1"],
      aside: [],
      setting: settingId(s.condition("h1", s.digest)),
      solves: 1,
    });
    const tasks = TASKS.map(({ version, task }) => ({ version, task: { ...task, hidden: kept.hidden } }));
    await session(
      {
        ...s.request,
        limits: { ...s.request.limits, practiceSolves: 4 },
        tasks,
        auditor: async () => ({
          ruling: "solver-fail",
          check: kept.check,
          rule: "R1",
          field: "answer",
          reason: kept.reason,
          probes: [],
        }),
        practise: async (task, dir, harness, kill) => {
          const made = await s.request.practise(task, dir, harness, kill);
          if (leak === "leaking") {
            append(log, "solve.call", {
              solve: made.solve,
              turn: 2,
              tool: "bash",
              args: { command: "cat verdict" },
              isError: false,
              text: `refused by ${kept.check}`,
            });
          }
          return made;
        },
      },
      s,
      s.walled,
    );
    const files = readdirSync(s.home, { recursive: true, withFileTypes: true }).flatMap((entry) =>
      entry.isFile()
        ? [
            `${join(entry.parentPath, entry.name)}\n${readFileSync(join(entry.parentPath, entry.name), "utf8")}`,
          ]
        : [],
    );
    return clockless(
      [...s.sent, ...files.toSorted()]
        .join("\n")
        .replaceAll(s.scratch, "<scratch>")
        .replaceAll(/"(timestamp|durationMs)":\d+/gu, '"$1":0')
        .replaceAll(/(faux|tool):\d+:\w+/gu, "$1"),
    );
  }

  it("is byte-identical whatever a hidden value, a check, a ruling, the task that was won or the Examiner's try of the reference is", async () => {
    const [one, other] = [await everythingRead(ONE), await everythingRead(OTHER)];
    expect(one).toContain("Solve s-3.");
    expect(one).toContain("- s-1, t-1, harness");
    expect(one).toContain("result: margin of s-3");
    expect(one).toContain(
      "1 won, 0 lost, 1 tied (inconclusive: ahead, short of the step bar). Validity differed on 1 of the 2 tasks. Valid solves: candidate 2/2 vs reference 1/2.",
    );
    expect(one).toContain("You have not called finish");
    expect(one).toContain(`This session so far: 7 of ${String(LIMITS.turns)} turns`);
    expect(one).toContain("shared/practice/t-1.json");
    expect(one).toContain(", the objective against the author's answer: ");
    expect(one).toContain("Paired vs reference: ");
    for (const kept of [ONE, OTHER]) {
      for (const canary of [
        kept.check,
        kept.reason,
        kept.hidden,
        kept.claim,
        kept.family,
        String(kept.measure),
        SETUP_CLAIM,
        "x-h1",
        "x-h2",
        "g-1-h",
        TRIED,
      ]) {
        expect(one).not.toContain(canary);
      }
    }
    expect(one === other).toBe(true);
  }, 60_000);

  it("is not, once a held-out detail reaches one message", async () => {
    const [one, other] = [await everythingRead(ONE, "leaking"), await everythingRead(OTHER, "leaking")];
    expect(one === other).toBe(false);
    expect(one).toContain(ONE.check);
  }, 60_000);
});

describe.concurrent("what a practice solve used", () => {
  it("is its time of its limit, the model's turns, the tokens it wrote, its cost, its failed calls and the calls that ran each program, and nothing the log does not hold", async () => {
    const s = await setup([call("practice", { tasks: ["t-1", "t-2", "t-1", "t-2"] }), finish], [], true);
    const limits = { ...LIMITS, wallSeconds: 480 };
    const traced: readonly (readonly (readonly [string, string, boolean])[])[] = [
      [
        ["bash", "hello --fit data.csv", false],
        ["bash", "cd work && ./.toolchain/bin/hello", true],
        ["bash", "hello --bad", true],
        ["bash", "hello --help", true],
        ["bash", "python3 fit.py", true],
        ["bash", "echo helloworld say-hello", false],
        ["read", "", false],
        ["WebSearch", "", true],
      ],
      [["bash", "ls", false]],
      [],
      [["bash", "hello --help", false]],
    ];
    const used = [
      {
        started: { limits: { ...limits, modelTurns: 10 } },
        finished: {
          turns: 2,
          seconds: 4.7,
          billed: 0.284,
          tokens: { input: 4, cacheRead: 4105, cacheWrite: 4285, cacheWrite1h: 0, output: 131 },
        },
      },
      { started: { limits }, finished: { turns: 14, seconds: 222.4 } },
      { started: {}, finished: { turns: 3, seconds: 60 } },
      { started: {}, finished: { turns: 1, seconds: 10 } },
    ];
    let n = 0;
    await session(
      {
        ...s.request,
        limits: { ...s.request.limits, practiceSolves: 4 },
        practise: async (task, _dir, harness) => {
          const { started, finished } = used[n] ?? { started: {}, finished: {} };
          const calls = traced[n] ?? [];
          n += 1;
          const solve = `s-used-${String(n)}`;
          const condition = recordCondition(s.request.log, s.condition(task.version, harness));
          append(s.request.log, SOLVE_STARTED, { solve, condition, task: "t", ...started });
          for (const [turn, [name, command, isError]] of calls.entries()) {
            const args = name === "bash" ? { command } : { path: "task.json" };
            append(s.request.log, "solve.call", { solve, turn, tool: name, args, isError, text: "" });
          }
          append(s.request.log, SOLVE_FINISHED, { solve, ending: { outcome: "pass" }, ...finished });
          return { solve, ending: { outcome: "pass" } };
        },
      },
      s,
      s.walled,
    );
    const line = (said: string) => JSON.stringify(`${said}\n`).slice(1, -1);
    expect(s.sent[1]).toContain(
      line(
        "t-1: pass. Solve s-used-1. It took 4 s of 8 min and 2 model turns of 10, and wrote 131 tokens. It cost $0.28. It made 8 tool calls; failed: #2 bash, #3 bash, #4 bash, #5 bash, #8 WebSearch. Harness programs run: hello 3 (1 failed, 1 multi-cmd failed).",
      ),
    );
    expect(s.sent[1]).toContain(
      line(
        "t-2: pass. Solve s-used-2. It took 3 min 42 s of 8 min and 14 model turns. It made 1 tool call; failed: none. Harness programs run: none of 1.",
      ),
    );
    expect(s.sent[1]).toContain(line("t-1: pass. Solve s-used-3."));
    expect(s.sent[1]).toContain(
      line(
        "t-2: pass. Solve s-used-4. It made 1 tool call; failed: none. Harness programs run: hello 1 help-only.",
      ),
    );
    expect(s.sent[1]).not.toContain("unused)");
  });

  it("omits per-solve unused noise on multi-bin harnesses", async () => {
    const s = await setup([call("practice", { tasks: ["t-1", "t-2"] }), finish], [], true);
    const binDir = join(s.home, HOME_TOOL_TREE, "bin");
    mkdirSync(binDir, { recursive: true });
    for (const bin of ["alpha", "beta", "gamma"]) {
      const path = join(binDir, bin);
      writeFileSync(path, "#!/bin/sh\necho ok\n");
      chmodSync(path, 0o755);
    }
    const calls = [[["bash", "alpha data.csv", false] as const], [["bash", "beta data.csv", false] as const]];
    let n = 0;
    await session(
      {
        ...s.request,
        practise: async (task, _dir, harness) => {
          const solve = `s-multi-${String(n + 1)}`;
          const runCalls = calls[n] ?? [];
          n += 1;
          const condition = recordCondition(s.request.log, s.condition(task.version, harness));
          append(s.request.log, SOLVE_STARTED, {
            solve,
            condition,
            task: task.task.taskId,
            side: "practice",
          });
          for (const [turn, [toolName, command, isError]] of runCalls.entries()) {
            append(s.request.log, "solve.call", {
              solve,
              turn,
              tool: toolName,
              args: { command },
              isError,
              text: "",
            });
          }
          append(s.request.log, SOLVE_FINISHED, { solve, ending: { outcome: "pass" }, turns: 2, seconds: 5 });
          return { solve, ending: { outcome: "pass" } };
        },
      },
      s,
      s.walled,
    );
    const result = s.of(BUILD_CALL).find(({ tool: name }) => name === "practice")?.text ?? "";
    expect(result).toContain("Harness programs run: alpha 1.");
    expect(result).toContain("Harness programs run: beta 1.");
    expect(result).not.toContain("unused)");
  });

  it("tells a harness broken at finish once, and ends the session as it is at the next finish", async () => {
    const s = await setup(
      [
        call(WRITE_FILE, { path: "harness/agent/tools-spec.json", content: "{" }),
        finish,
        finish,
        call("practice", { tasks: ["t-1"] }),
      ],
      [],
      true,
    );
    await session(s.request, s, s.walled);
    const calls = s.of(BUILD_CALL).map(({ text: said }) => JSON.stringify(said));
    expect(calls).toHaveLength(3);
    expect(calls[1]).toContain("Mend it and call finish again");
    expect(calls[2]).not.toContain("Mend it");
  });

  it("refuses practice on a guide whose read part names a campaign file, and not on one that says submit", async () => {
    const s = await setup(
      [
        call(WRITE_FILE, { path: GUIDE_PATH, content: "Check your work, then submit.\n" }),
        call("practice", { tasks: ["t-1"] }),
        call(WRITE_FILE, { path: GUIDE_PATH, content: "Read public/task.json first.\n" }),
        call("practice", { tasks: ["t-1"] }),
      ],
      [],
      true,
    );
    await session(s.request, s, s.walled);
    const practised = s.of(BUILD_CALL).filter(({ tool: name }) => name === "practice");
    expect(practised[0]?.text).not.toContain("to this campaign");
    expect(practised[1]?.text).toContain("harness/ ties the guide (public/task.json) to this campaign");
  });

  it.each([true, false])(
    "answers a turn without a tool with what was waiting, compacted: %j",
    async (compacted) => {
      const s = await setup([fauxAssistantMessage("Thinking."), finish], [], true);
      const models: typeof s.request.models = (...given) => {
        const served = s.request.models(...given);
        return compacted ? withFirstTurnCompaction(served) : served;
      };
      const campaign: typeof s.request.campaign = (bench) => ({
        hook: (omitBudget) => (omitBudget === true ? "" : "Opening budget."),
        tools: [],
        start: async () => {
          await Promise.all(["First hint", "Second hint"].map((hint) => bench.steer(hint)));
          return "";
        },
      });
      await session({ ...s.request, models, campaign }, s, s.walled);
      expect(s.sent[1]).toMatch(/First hint[^]*Second hint/u);
      expect(s.sent[1]?.includes("Context compacted.")).toBe(compacted);
      expect(s.sent[1]?.split("Opening budget.")).toHaveLength(2);
    },
  );

  it("delivers the Builder opening record once inline after compaction and preserves reusability facts in systemPrompt", async () => {
    const s = await setup(
      [
        call("practice", { tasks: ["t-1"] }),
        call("practice", { tasks: ["t-2"] }),
        call(READ_FILE, { path: "opening.md" }),
        call("practice", { tasks: ["t-1"] }),
        finish,
      ],
      [],
      true,
    );
    await session(
      { ...s.request, models: (...given) => withFirstTurnCompaction(s.request.models(...given)) },
      s,
      s.walled,
    );
    const texts = s.of(BUILD_CALL).map(({ text: body }) => (isString(body) ? body : ""));
    const cue = "Context compacted. Opening record and limits for this ask:";
    const opening = (texts[2]?.split("\n[Session:")[0] ?? "").trimEnd();
    expect(opening.length).toBeGreaterThan(20);
    expect(texts[0]).toContain(cue);
    expect(texts[0]).toContain(opening);
    expect(texts[1]).not.toContain(cue);
    expect(texts[2]).not.toContain(cue);
    expect(texts[3]).not.toContain(cue);
    expect(s.sent[0]).toContain("delivered/");
    expect(readFileSync(join(s.home, "HARNESS.md"), "utf8")).toContain("`agent/tools-spec.json`");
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
    const late = await setup([edit], [], true);
    const limits = { ...LIMITS, turns: 1 };
    await withSetup(late, script, async () => {
      const built = await session(
        { ...late.request, limits: { ...limits, wallSeconds: 4 } },
        late,
        late.walled,
      );
      expect(built).toMatchObject({ ended: "wall", changed: false });
      expect(late.of(BUILD_FINISHED)).toMatchObject([{ ended: "wall", turns: 1 }]);
    });
    for (const turns of [1, LIMITS.turns]) {
      const cut = await setup([edit, finish, finish], [], true);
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
      call("practice", { tasks: ["t-1", "t-2", "t-4", "t-5", "t-6"] }),
      call(WRITE_FILE, { path: GUIDE_PATH, content: "Check units.\n" }),
      call("practice", { tasks: ["t-7"] }),
      check(),
      {
        ...check(),
        diagnostics: [
          { type: CLAUDE_COMPACTED, timestamp: Date.now(), details: { tokensBefore: 1000, seconds: 1 } },
          { type: NATIVE_TOOL, timestamp: Date.now(), details: {} },
        ],
      },
      fauxAssistantMessage("Taking stock."),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" }),
      check(),
      call("practice", { under: "reference", tasks: ["t-2", "t-7"] }),
      finish,
    ]);
    const tasks = [...TASKS];
    for (const n of ["4", "5", "6", "7"]) {
      const version = `v${n}`;
      append(s.request.log, "task.proposed", { version });
      append(s.request.log, "task.gate", { version, gate: 1, outcome: "passed" });
      append(s.request.log, "task.state", { version, state: "released" });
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
    const s = await setup([call("check_harness", {}), finish], [], true);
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
        call("bash", { command: `"$ANA_TOOLCHAIN/bin/greet" '{}'` }),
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
      [],
      true,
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
      /The harness opens\.\\nPrograms: greet, hello, real\.\\nLibraries: lib\/helper\.py, lib\/inspect\.py \(env\.sh auto-sourced\)\.\\nNo summary: greet, hello, real, module helper, module inspect\.\\nGuide: 2 lines \(\d+ B\)\.\\nOpening overhead: ~\d+ tokens\/turn \(guide \+ tool schemas\)\.\\nLibrary import faults: inspect: FileNotFoundError: \[Errno 2\] No such file or directory: 'public\/task\.json'\.\\nPractice and comparisons refuse it: it ties \.toolchain\/lib\/inspect\.py to this campaign\./u,
    );
    expect(calls[8]).toMatch(/Digest: [0-9a-f]{8} \(0 practice solves on these exact bytes\)\./u);
    expect(calls[8]).not.toContain("Names a practice task id:");
    expect(calls[9]).toContain(String.raw`42\n`);
    expect(calls[9]).toContain(String.raw`/home\n# The Built Harness`);
    expect(calls[10]).toContain("Successfully replaced 1 block(s)");
    expect(calls[11]).toContain("Always multiply before you record.");
    expect(calls[12]).toContain("greet");
    expect(calls[14]).toContain("loaded on every turn");
    expect(calls[15]).toContain("installed-greeting");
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
        call("practice", { tasks: ["t-1"] }),
        call("check_harness", {}),
        install("late", String.raw`#!/bin/sh\n# --schema answer cohortSummary\n`),
        install("bad-import", String.raw`#!/usr/bin/env python3\nimport no_such_dep_xyz\n`),
        install("offline-fetch", String.raw`#!/bin/sh\nuv run --with pandas python3 -c "print(1)"\n`),
        call("bash", {
          command:
            'mkdir -p "$HOME/harness/.toolchain/lib" && printf \'json.loads("{}") # answer cohortSummary\\n\' > "$HOME/harness/.toolchain/lib/helper.py" && printf \'import base64\\n# DataFrame regression python3\\n\' > "$HOME/harness/.toolchain/lib/clean_mod.py" && printf \'#!/opt/homebrew/bin/python3\\n\' > "$HOME/harness/.toolchain/bin/plain" && ln -s nowhere "$HOME/harness/.toolchain/lib/gone.py" && printf \'Follow R1 and emit cohortSummary.\\n\' >> "$HOME/harness/agent/BUILT_AGENTS.md" && printf \'{"presets":["bash"],"tools":[{"name":"run","description":"Run helper.","parameters":{"mode":{"type":"string","description":"Mode"}}}]}\' > "$HOME/harness/agent/tools-spec.json"',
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
      [],
      true,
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
          append(s.request.log, "solve.call", {
            solve: ran.solve,
            turn,
            tool: toolName,
            args,
            isError,
            text: body,
          });
        }
        const cond = read(s.request.log).findLast(
          ({ kind, data }) => kind === "solve.started" && data.solve === ran.solve,
        )?.data.condition;
        if (isString(cond)) {
          append(s.request.log, "solve.started", {
            solve: "s-unfinished",
            condition: cond,
            task: task.version,
          });
          append(s.request.log, "solve.started", {
            solve: "s-nonresult",
            condition: cond,
            task: task.version,
          });
          append(s.request.log, "solve.finished", {
            solve: "s-nonresult",
            harness: digest,
            ending: { outcome: "non-result", kind: "provider", reason: "timeout" },
          });
        }
        return ran;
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
      "Practice and comparisons refuse unvendored package fetchers (bin/offline-fetch):",
      "Advisory (non-blocking): guide names campaign rule ids (R1); keep BUILT_AGENTS.md portable to unseen domain tasks.",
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
      [],
      true,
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
    expect(contractJson).not.toContain("weight");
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
  it("reports host paths, heading leaks, and named or quoted practice tasks while staying silent on clean harnesses", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ana-harness-files-"));
    try {
      const clean = join(dir, "clean");
      mkdirSync(join(clean, "agent"), { recursive: true });
      mkdirSync(join(clean, TOOL_TREE_DIR, "bin"), { recursive: true });
      writeFileSync(
        join(clean, "agent", "BUILT_AGENTS.md"),
        "# Guide\nUse tool, check notes and summary, and submit.\n\n## Validity and score\nWrite answer.json.\n",
      );
      writeFileSync(
        join(clean, TOOL_TREE_DIR, "bin", "run-tool"),
        [
          "#!/usr/bin/env sh",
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
      );
      chmodSync(join(clean, TOOL_TREE_DIR, "bin", "run-tool"), 0o755);
      mkdirSync(join(clean, TOOL_TREE_DIR, "lib"), { recursive: true });
      writeFileSync(
        join(clean, TOOL_TREE_DIR, "lib", "doc_example.py"),
        '"""\nInstall locally with:\n  pip install statsmodels\n  exec uv run --with scipy\n"""\nVALUE = 1\n',
      );
      writeFileSync(join(clean, TOOL_TREE_DIR, "README.md"), "Do not run pip install here.\n");
      mkdirSync(join(clean, TOOL_TREE_DIR, "host"), { recursive: true });
      writeFileSync(
        join(clean, TOOL_TREE_DIR, "host", "check-campaign"),
        "#!/usr/bin/env sh\ncat public/task.json public/answer-format.json # MISSING_COHORT\n",
      );
      chmodSync(join(clean, TOOL_TREE_DIR, "host", "check-campaign"), 0o755);

      const answerKeys = formatKeys({
        properties: {
          estimateValue: { type: "number" },
          site: { type: "string" },
          day: { type: "number" },
          anomalyCode: { type: "string", enum: ["MISSING_COHORT", "DUPLICATE_ID", "SKIP", "OK"] },
        },
      });
      expect(answerKeys).toEqual([
        "estimateValue",
        "site",
        "anomalyCode",
        "MISSING_COHORT",
        "DUPLICATE_ID",
        "SKIP",
      ]);
      symlinkSync("README.md", join(clean, TOOL_TREE_DIR, "again.md"));
      const starterDir = join(dir, "starter-check");
      writeStarter(starterDir);
      expect(readHarnessFiles(starterDir, answerKeys, ["R-1"])).toMatchObject({
        keptFormatKeys: 0,
        coupledBins: [],
      });
      const cleanInfo = readHarnessFiles(clean, answerKeys, ["R-1"]);
      expect(cleanInfo).toMatchObject({
        size: { guide: 4, files: 5, lines: 22 },
        hasSplit: true,
        keptLines: 2,
        keptHostRefs: 0,
        keptFormatKeys: 0,
        keptRuleIdNames: [],
        hostPaths: 0,
        hostShebangs: 0,
        plainBins: 0,
        brokenLinks: 0,
        campaignRefFiles: [],
        coupledBins: [],
        unvendoredFetchers: [],
      });

      const dirty = join(dir, "dirty");
      mkdirSync(join(dirty, "agent"), { recursive: true });
      mkdirSync(join(dirty, TOOL_TREE_DIR, "bin"), { recursive: true });
      writeFileSync(
        join(dirty, "agent", "BUILT_AGENTS.md"),
        "# Guide\nRead public/task.json for estimateValue and MISSING_COHORT under R-1 on task-alpha-1 (drop S01-007): compute the quarterly regional payroll total accurately every month.\n",
      );
      writeFileSync(
        join(dirty, TOOL_TREE_DIR, "bin", "bad-bin"),
        "#!/Users/dev/python3\nprint('/opt/homebrew/bin')\n",
      );
      chmodSync(join(dirty, TOOL_TREE_DIR, "bin", "bad-bin"), 0o644);
      symlinkSync("/no/such/target", join(dirty, TOOL_TREE_DIR, "bin", "broken"));
      writeFileSync(
        join(dirty, TOOL_TREE_DIR, "bin", "inspect"),
        "#!/usr/bin/env sh\ncat public/task.json\n",
      );
      chmodSync(join(dirty, TOOL_TREE_DIR, "bin", "inspect"), 0o755);
      writeFileSync(
        join(dirty, TOOL_TREE_DIR, "bin", "legacy-adapter"),
        "#!/usr/bin/env sh\necho publicInput answer-format.json DUPLICATE_ID\n",
      );
      chmodSync(join(dirty, TOOL_TREE_DIR, "bin", "legacy-adapter"), 0o755);
      mkdirSync(join(dirty, TOOL_TREE_DIR, "lib"), { recursive: true });
      mkdirSync(join(dirty, TOOL_TREE_DIR, "python"), { recursive: true });
      writeFileSync(
        join(dirty, TOOL_TREE_DIR, "lib", "domain.py"),
        "import json\n# json.loads estimateValue MISSING_COHORT\n",
      );
      writeFileSync(
        join(dirty, TOOL_TREE_DIR, "python", "extra_schema.py"),
        "import json\n# json.loads estimateValue MISSING_COHORT\n",
      );
      writeFileSync(
        join(dirty, TOOL_TREE_DIR, "bin", "one-key"),
        "#!/usr/bin/env sh\n# json.loads estimateValue\n",
      );
      chmodSync(join(dirty, TOOL_TREE_DIR, "bin", "one-key"), 0o755);
      writeFileSync(
        join(dirty, TOOL_TREE_DIR, "bin", "schema-check"),
        "#!/usr/bin/env sh\n# --schema estimateValue MISSING_COHORT\n",
      );
      chmodSync(join(dirty, TOOL_TREE_DIR, "bin", "schema-check"), 0o755);
      writeFileSync(
        join(dirty, TOOL_TREE_DIR, "bin", "json-wrap"),
        "#!/usr/bin/env sh\n# json.loads estimateValue DUPLICATE_ID\n",
      );
      chmodSync(join(dirty, TOOL_TREE_DIR, "bin", "json-wrap"), 0o755);
      writeFileSync(
        join(dirty, TOOL_TREE_DIR, "lib", "common.sh"),
        'UV_CACHE_DIR="$TMPDIR/uv" uv run --with pandas python3 "$@"\n',
      );
      writeFileSync(
        join(dirty, TOOL_TREE_DIR, "bin", "env-fetch"),
        "#!/usr/bin/env -i bash\nenv -u PYTHONPATH /usr/local/bin/uv pip install scipy\n",
      );
      chmodSync(join(dirty, TOOL_TREE_DIR, "bin", "env-fetch"), 0o755);

      const dirtyInfo = readHarnessFiles(dirty, answerKeys, ["R-1"]);
      expect(dirtyInfo).toMatchObject({
        hasSplit: false,
        keptHostRefs: 1,
        keptHostRefNames: ["public/task.json"],
        keptFormatKeys: 2,
        keptRuleIdNames: ["R-1"],
        hostPaths: 2,
        hostShebangs: 1,
        plainBins: 1,
        brokenLinks: 1,
        campaignRefFiles: ["bin/inspect", "bin/legacy-adapter"],
        coupledBins: ["bin/json-wrap", "bin/schema-check", "lib/domain.py", "python/extra_schema.py"],
        unvendoredFetchers: ["bin/env-fetch", "lib/common.sh"],
      });
      mkdirSync(join(dirty, TOOL_TREE_DIR, "docs"), { recursive: true });
      writeFileSync(join(dirty, TOOL_TREE_DIR, "docs", "format.md"), "json.loads reads estimateValue\n");
      expect(readHarnessFiles(dirty, ["estimateValue"], []).coupledBins).toEqual([
        "bin/json-wrap",
        "bin/one-key",
        "bin/schema-check",
        "lib/domain.py",
        "python/extra_schema.py",
      ]);
      writeFileSync(
        join(dirty, TOOL_TREE_DIR, "lib", "scan.py"),
        "import json\n# Read JSON files with path and summary\ndata = json.loads('{}')\n",
      );
      expect(readHarnessFiles(dirty, ["files"], []).coupledBins).toEqual([]);
      expect(readHarnessFiles(dirty, ["files", "path"], []).coupledBins).toEqual([]);
      expect(readHarnessFiles(dirty, ["files", "summary"], []).coupledBins).toEqual([]);
      expect(readHarnessFiles(dirty, ["files", "files"], []).coupledBins).toEqual([]);
      expect(readHarnessFiles(dirty, ["files", "estimateValue"], []).coupledBins).toEqual([]);

      const column = "gauge7";
      const quote = "round every tide reading down to whole centimetres";
      const untitled = (version: string) => ({
        version,
        taskId: null,
        family: null,
        publicInput: `${column}: ${quote}`,
      });
      for (const [versions, dropCommon, holders] of [
        [["abcdefgh-1"], true, ["abcdefgh"]],
        [["abcdefgh-1", "stuvwxyz-2"], true, null],
        [["abcdefgh-1", "stuvwxyz-2"], false, ["abcdefgh", "stuvwxyz"]],
      ] as const) {
        const harness = { digest: "h-1", entries: [["guide.md", `${column}\n${quote}`]] as const };
        const { scanned } = scanTaskLeaks([harness], versions.map(untitled), dropCommon);
        expect(scanned[0]?.hits.map(({ kind, tasks }) => [kind, tasks])).toEqual(
          holders === null
            ? []
            : [
                ["public", holders],
                ["phrase", holders],
              ],
        );
      }

      const kin = { ...untitled("abcdefgh-1"), family: "tide gauges" };
      const named = scanTaskLeaks([{ digest: "h-2", entries: [["guide.md", "On tide gauges."]] }], [kin]);
      expect(named.scanned[0]?.hits).toMatchObject([{ kind: "family", text: kin.family }]);

      const envHome = join(dir, "env-home");
      const envStates = join(dir, "env-states");
      const envDir = join(envHome, HOME_TOOL_TREE);
      writeStarter(join(envHome, "harness"));
      mkdirSync(envDir, { recursive: true });
      const snapEnv = () => snapshot({ request: { states: envStates }, home: envHome, tree: null });
      writeFileSync(join(envDir, "env.sh"), `export PYTHONPATH="${envHome}/lib"\n`);
      await expect(snapEnv()).rejects.toThrow(/name your home/u);
      writeFileSync(join(envDir, "env.sh"), 'export X="unterminated\n');
      await expect(snapEnv()).rejects.toThrow(
        /^the harness does not open: harness\/\.toolchain\/env\.sh: a bash syntax error: harness\/tree-/u,
      );
      writeFileSync(join(envDir, "env.sh"), 'export PYTHONPATH="${BASH_SOURCE%/*}/lib"\n');
      expect((await snapEnv()).harness.digest).toHaveLength(64);
      lay(envDir, {
        "bin": null,
        "lib/notes.py": '"""\n  pip install pandas\n  exec uv run --with numpy\n"""\nX = 1\n',
      });
      expect((await snapEnv()).harness.digest).toHaveLength(64);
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
      ]) {
        writeFileSync(join(envDir, "bin", "pyrun"), script, { mode: 0o755 });
        await expect(snapEnv()).rejects.toThrow(/unvendored package fetchers.*\.toolchain\/bin\/pyrun/u);
      }
      for (const script of [
        "#!/bin/sh\nuv tool list\nuv run --python 3.12\nnpm run -w web build\n",
        '#!/usr/bin/env python3\nUSAGE = """\nuv run --with numpy pyrun\n"""\nprint(USAGE)\n',
      ]) {
        writeFileSync(join(envDir, "bin", "pyrun"), script, { mode: 0o755 });
        expect((await snapEnv()).harness.digest).toHaveLength(64);
      }
      rmSync(join(envDir, "bin", "pyrun"));
      writeFileSync(join(envDir, "setup.sh"), "uv run --with numpy python3 check.py\n", { mode: 0o755 });
      await expect(snapEnv()).rejects.toThrow(
        "unvendored package fetchers at solve time (.toolchain/setup.sh)",
      );
      rmSync(join(envDir, "setup.sh"));
      rmSync(join(envDir, "env.sh"));
      writeFileSync(join(envDir, "real-env.sh"), "export X=1\n");
      symlinkSync("real-env.sh", join(envDir, "env.sh"));
      await expect(snapEnv()).rejects.toThrow(/must be a regular file/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lays practice deliveries as files and never a compared delivery, a held task, a score or a harness name beside them", async () => {
    const pictures = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 128]);
    const laid = async (secret: string) => {
      const s = await setup([finish]);
      const solvedAs = (solve: string, version: string, comparison: string | null, files: ControlFile[]) => {
        const condition = recordCondition(s.request.log, s.condition(version, s.digest));
        append(s.request.log, SOLVE_STARTED, {
          solve,
          condition,
          task: version,
          ...keysIf(comparison !== null, () => ({ comparison })),
        });
        append(s.request.log, "verdict", {
          solve,
          answer: { answer: "42" },
          kind: "pass",
          objective: Number(secret),
          scores: { [`item-${secret}`]: 1 },
          files: keepAnswerFiles(s.request.log, textFiles(files)).map((file) => ({ ...file })),
        });
        append(s.request.log, SOLVE_FINISHED, { solve, ending: { outcome: "pass" } });
      };
      const memo = (path: string, body: string) => ({ path, text: body });
      solvedAs("s-work", "v2", null, [
        { path: "out/plot.png", base64: pictures.toString("base64") },
        memo("report.md", "sound"),
      ]);
      solvedAs("s-compared", "v2", "g-1", [memo("report.md", `compared ${secret}`)]);
      solvedAs("s-held", "v3", null, [memo("report.md", `held ${secret}`)]);
      await session(s.request, s, s.walled);
      const root = join(s.home, "delivered");
      const files = pathsUnder(root).filter((path) => statSync(join(root, path)).isFile());
      return {
        s,
        tree: new Map(files.map((path) => [path, readFileSync(join(root, path)).toString("latin1")])),
      };
    };
    const [{ s, tree }, { tree: same, s: other }] = [await laid("0.25"), await laid("0.75")];
    expect([...tree]).toEqual([...same]);
    const [opened = "", again = ""] = [s, other].map(({ sent, scratch }) =>
      clockless(sent[0] ?? "")
        .replaceAll(scratch, "")
        .replaceAll(/"timestamp":\d+/gu, ""),
    );
    expect(opened).toContain("Public rules of the domain");
    expect(again).toBe(opened);
    const own = [...tree].filter(([path]) => path.startsWith("t-2/") && !path.endsWith("sides.json"));
    expect(
      own
        .map(([path, body]) => [path.replace(/^t-2\/[0-9a-f]{8}\//u, ""), body])
        .toSorted(([a = ""], [b = ""]) => a.localeCompare(b)),
    ).toEqual([
      ["out/plot.png", pictures.toString("latin1")],
      ["report.md", "sound"],
    ]);
    for (const [path, body] of tree)
      expect(`${path}\n${body}`).not.toMatch(/compared|held|0\.25|item-|objective|pass/u);
    expect([...tree].filter(([, body]) => body.includes(s.digest.slice(0, 8))).map(([path]) => path)).toEqual(
      ["t-1/sides.json", "t-2/sides.json"],
    );
  });

  it("backgrounds slow practice past the cutoff, steers results past large tool outputs, waits on yield, and settles before finish", async () => {
    expect(PRACTICE_WAIT_SECONDS).toBe(290);
    const gates = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
    const [first, second, third, fourth] = gates;
    const s = await setup([
      call("practice", { tasks: ["t-1"] }),
      call("practice", { tasks: ["t-1"] }),
      call("practice", { tasks: ["t-2"] }),
      () => {
        first?.resolve();
        second?.resolve();
        return call("big", {});
      },
      call("practice", { tasks: ["t-1"] }),
      () => {
        setTimeout(() => third?.resolve(), 30);
        return fauxAssistantMessage("Waiting for practice.");
      },
      call("practice", { tasks: ["t-1"] }),
      finish,
    ]);
    let calls = 0;
    const built = await session(
      {
        ...s.request,
        limits: { ...LIMITS, practiceSolves: 5 },
        models: (home, shutdown) => {
          shutdown.addEventListener("abort", () => {
            setTimeout(() => fourth?.resolve(), 100);
          });
          return s.request.models(home, shutdown);
        },
        practiceWaitSeconds: 0.02,
        practise: async (task, dir, digest, kill) => {
          calls += 1;
          if (calls > 1) await gates.shift()?.promise;
          return await s.request.practise(task, dir, digest, kill);
        },
      },
      s,
      (bench) => [
        ...s.walled(bench),
        tool({
          name: "big",
          description: "Returns a full-size result after background practice settles.",
          parameters: Type.Object({}),
          execute: async () => {
            await bench.practising;
            return text("x".repeat(50_000));
          },
        }),
      ],
    );
    const allCalls = s.of(BUILD_CALL);
    expect(allCalls.filter(({ tool: name }) => name === "steer").map(({ isError }) => isError)).toEqual([
      false,
      false,
      false,
      true,
    ]);
    const said = allCalls
      .filter(({ tool: name }) => name !== "steer")
      .map(({ tool: name, text: shown }) => [name, isString(shown) ? shown : ""] as const);
    expect(
      said.map(([name, shown]) => [
        name,
        shown.startsWith("Practice is still running after 0.02 s.")
          ? "wait"
          : shown.startsWith("Practice queued behind an in-flight batch.")
            ? "queued"
            : "done",
      ]),
    ).toEqual([
      ["practice", "done"],
      ["practice", "wait"],
      ["practice", "queued"],
      ["big", "done"],
      ["practice", "wait"],
      ["practice", "wait"],
      ["finish", "done"],
    ]);
    expect(said[0]?.[1]).toContain("t-1: pass.");
    expect(said[1]?.[1]).not.toContain("Queued behind an in-flight batch.");
    expect(said[2]?.[1]).toContain("Practice queued behind an in-flight batch.");
    expect(s.sent[3]).toMatch(
      /Practice begun earlier has finished:\\nt-1: pass\.[^]*Practice begun earlier has finished:\\nt-2: pass\./u,
    );
    expect(s.sent[4]?.split("Practice begun earlier has finished").length).toBe(4);
    expect(built).toMatchObject({ ended: "finished" });
    const events = read(s.request.log);
    const lastSolve = events.findLastIndex(({ kind }) => kind === SOLVE_FINISHED);
    expect(lastSolve).toBeGreaterThan(
      events.findLastIndex(({ kind, data }) => kind === BUILD_CALL && data.tool === "finish"),
    );
    expect(lastSolve).toBeLessThan(events.findLastIndex(({ kind }) => kind === BUILD_FINISHED));
    expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ practiceSolves: 5, crash: null });
  });

  it("returns queued practice in 0 ms, freezes bytes at submission without changing the last practised revision early, and separates provisional tallies", async () => {
    const refGate = Promise.withResolvers<void>();
    const s = await setup([
      edit,
      call("practice", { tasks: ["t-1"] }),
      call("practice", { tasks: ["t-1"], under: "reference" }),
      call("write_guide", { text: "queued-v2\n" }),
      call("practice", { tasks: ["t-2"] }),
      () => {
        const out = call("write_guide", { text: "post-queue-v3\n" });
        refGate.resolve();
        return out;
      },
      call("drain", {}),
      finish,
    ]);
    const contract = {
      ...s.request.contract,
      objective: { quantity: "score", direction: "higher" as const, scale: "unit" as const },
    };
    const { log } = s.request;
    const addSolve = (solve: string, version: string, taskId: string, harness: string, score: number) => {
      const cond = recordCondition(log, s.condition(version, harness));
      append(log, SOLVE_STARTED, { solve, condition: cond, task: taskId });
      append(log, "verdict", { solve, kind: "pass", answer: { answer: 6 }, objective: score });
      append(log, SOLVE_FINISHED, { solve, ending: { outcome: "pass" } });
    };
    addSolve("s-ref-1a", "v1", "t-1", s.digest, 0.7);
    addSolve("s-ref-1b", "v1", "t-1", s.digest, 0.7);
    addSolve("s-ref-2a", "v2", "t-2", s.digest, 0.7);
    const seen: { readonly taskId: string; readonly digest: string; readonly guide: string }[] = [];
    let callNum = 0;
    await session(
      {
        ...s.request,
        contract,
        limits: { ...LIMITS, practiceSolves: 6 },
        practiceWaitSeconds: 0.5,
        practise: async (task, dir, digest) => {
          callNum += 1;
          const guide = readFileSync(join(dir, "agent", "BUILT_AGENTS.md"), "utf8");
          seen.push({ taskId: task.task.taskId, digest, guide });
          if (callNum === 2) await refGate.promise;
          const id = `s-q-${String(callNum)}`;
          addSolve(id, task.version, task.task.taskId, digest, digest === s.digest ? 0.7 : 0.8);
          return { solve: id, ending: { outcome: "pass" as const } };
        },
      },
      s,
      (bench) => [
        ...s.walled(bench),
        tool({
          name: "write_guide",
          description: "Overwrites the guide.",
          parameters: Type.Object({ text: Type.String() }),
          execute: async (args) => {
            writeFileSync(join(s.home, "harness", "agent", "BUILT_AGENTS.md"), args.text);
            return text("ok");
          },
        }),
        tool({
          name: "drain",
          description: "Waits for queued practice.",
          parameters: Type.Object({}),
          execute: async () => {
            await bench.practising;
            return text("drained");
          },
        }),
      ],
    );
    const practiceCalls = s.of(BUILD_CALL).filter(({ tool: name }) => name === "practice");
    expect(practiceCalls[2]?.text).toContain("Practice queued behind an in-flight batch.");
    expect(isNumber(practiceCalls[2]?.ms) && practiceCalls[2].ms < 200).toBe(true);
    const steers = s
      .of(BUILD_CALL)
      .filter(({ tool: name }) => name === "steer")
      .map(({ text: t }) => (isString(t) ? t : ""));
    expect(steers[0]).toContain(`candidate ${(seen[0]?.digest ?? "").slice(0, 8)}:`);
    expect(seen[2]?.guide).toBe("queued-v2\n");
    expect(seen[2]?.digest).not.toBe(seen[0]?.digest);

    const mixed = await setup([edit, call("practice", { tasks: ["t-1", "t-1", "t-2"] }), finish]);
    const mixedAdd = (solve: string, version: string, taskId: string, harness: string, score: number) => {
      const cond = recordCondition(mixed.request.log, mixed.condition(version, harness));
      append(mixed.request.log, SOLVE_STARTED, { solve, condition: cond, task: taskId });
      append(mixed.request.log, "verdict", { solve, kind: "pass", answer: { answer: 6 }, objective: score });
      append(mixed.request.log, SOLVE_FINISHED, { solve, ending: { outcome: "pass" } });
    };
    mixedAdd("m-ref-1a", "v1", "t-1", mixed.digest, 0.7);
    mixedAdd("m-ref-1b", "v1", "t-1", mixed.digest, 0.7);
    mixedAdd("m-ref-2a", "v2", "t-2", mixed.digest, 0.8);
    let mId = 0;
    await session(
      {
        ...mixed.request,
        contract,
        limits: { ...LIMITS, practiceSolves: 4 },
        practise: async (task, _dir, digest) => {
          mId += 1;
          const id = `m-c-${String(mId)}`;
          mixedAdd(id, task.version, task.task.taskId, digest, task.task.taskId === "t-1" ? 0.85 : 0.7);
          return { solve: id, ending: { outcome: "pass" as const } };
        },
      },
      mixed,
      mixed.walled,
    );
    const mixedOut = mixed.of(BUILD_CALL).find(({ tool: name }) => name === "practice")?.text;
    expect(mixedOut).toContain(
      "Paired vs reference across 1 repeated task: 1 won, 0 lost, 0 tied; provisional across 1 task (unreplicated on at least one arm): 0 won, 1 lost, 0 tied;",
    );
  });

  it("aborts background practice when the turn limit ends the session, and lets it finish after finish", async () => {
    const outlasting = (seen: boolean[], gate?: Promise<void>) =>
      (async (_task, _dir, _digest, kill) => {
        await Promise.race([
          gate ?? Bun.sleep(3000),
          new Promise((resolve) => {
            if (kill.aborted) resolve(undefined);
            else kill.addEventListener("abort", resolve, { once: true });
          }),
        ]);
        seen.push(kill.aborted);
        return { solve: "s-bg", ending: { outcome: "non-result", kind: "killed", reason: "killed" } };
      }) satisfies typeof capped.request.practise;
    const capped = await setup([
      call("practice", { tasks: ["t-1"] }),
      fauxAssistantMessage("Waiting for practice."),
    ]);
    const cappedSeen: boolean[] = [];
    await session(
      {
        ...capped.request,
        limits: { ...LIMITS, turns: 2 },
        practiceWaitSeconds: 0.02,
        practise: outlasting(cappedSeen),
      },
      capped,
      capped.walled,
    );
    expect(cappedSeen).toEqual([true]);

    const gate = Promise.withResolvers<void>();
    const finished = await setup([
      call("practice", { tasks: ["t-1"] }),
      () => {
        setTimeout(() => gate.resolve(), 30);
        return finish;
      },
    ]);
    const finishedSeen: boolean[] = [];
    await session(
      { ...finished.request, practiceWaitSeconds: 0.02, practise: outlasting(finishedSeen, gate.promise) },
      finished,
      finished.walled,
    );
    expect(finishedSeen).toEqual([false]);
  });

  it("ends crashed, without another model turn, when background practice faults while the Builder waits", async () => {
    const gate = Promise.withResolvers<void>();
    const s = await setup([
      call("practice", { tasks: ["t-1"] }),
      () => {
        setTimeout(() => gate.resolve(), 30);
        return fauxAssistantMessage("Waiting for practice.");
      },
      finish,
    ]);
    await expect(
      session(
        {
          ...s.request,
          practiceWaitSeconds: 0.02,
          practise: async () => {
            await gate.promise;
            throw new Error("host fault");
          },
        },
        s,
        s.walled,
      ),
    ).rejects.toThrow("host fault");
    expect(s.sent).toHaveLength(1);
    expect(s.of(BUILD_FINISHED)[0]).toMatchObject({ ended: "crashed", crash: "host fault" });
  });

  it("stops background practice on kill, refunds unstarted solves, and steers late non-fatal errors", async () => {
    const kill = new AbortController();
    const killed = await setup([
      call("practice", { tasks: ["t-1", "t-2"] }),
      () => {
        kill.abort(new Error("stopped"));
        return fauxAssistantMessage("Waiting for practice.");
      },
    ]);
    let started = 0;
    const built = await session(
      {
        ...killed.request,
        limits: { ...LIMITS, concurrency: 1 },
        kill: kill.signal,
        practiceWaitSeconds: 0.02,
        practise: async (_task, _dir, _digest, signal) => {
          if (signal.aborted) throw signal.reason;
          started += 1;
          await new Promise((resolve) => {
            signal.addEventListener("abort", resolve);
          });
          return { solve: "s-killed", ending: { outcome: "non-result", kind: "killed", reason: "killed" } };
        },
      },
      killed,
      killed.walled,
    );
    expect(started).toBe(1);
    expect(built).toMatchObject({ ended: "killed", changed: false });
    expect(killed.of(BUILD_FINISHED)[0]).toMatchObject({ ended: "killed", crash: null, practiceSolves: 1 });

    const gate = Promise.withResolvers<void>();
    const lateErr = await setup(
      [
        call("practice", { tasks: ["t-1"] }),
        call("practice", { tasks: ["missing-task"] }),
        call("practice", { tasks: ["t-1"] }),
        () => {
          gate.resolve();
          return fauxAssistantMessage("Waiting for error.");
        },
        finish,
      ],
      [{ outcome: "non-result", kind: "check", reason: "boom" }],
    );
    await session(
      {
        ...lateErr.request,
        practiceWaitSeconds: 0.02,
        practise: async (task, dir, digest, signal) => {
          await gate.promise;
          return await lateErr.request.practise(task, dir, digest, signal);
        },
      },
      lateErr,
      lateErr.walled,
    );
    expect(lateErr.of(BUILD_CALL)[1]).toMatchObject({ tool: "practice", isError: true });
    expect(lateErr.sent.at(-1)).toContain("Practice begun earlier failed: t-1 is no longer a practice task");

    let queuedSolves = 0;
    const skippedAfterFinish = await setup([
      call("practice", { tasks: ["t-1"] }),
      call("practice", { tasks: ["t-2"] }),
      finish,
    ]);
    await session(
      {
        ...skippedAfterFinish.request,
        practiceWaitSeconds: 0.02,
        practise: async (task, dir, digest, signal) => {
          queuedSolves += 1;
          while (skippedAfterFinish.of(BUILD_CALL).every((made) => made.tool !== "finish"))
            await Bun.sleep(1);
          return await skippedAfterFinish.request.practise(task, dir, digest, signal);
        },
      },
      skippedAfterFinish,
      skippedAfterFinish.walled,
    );
    expect(queuedSolves).toBe(1);
    expect(skippedAfterFinish.of(BUILD_FINISHED)[0]).toMatchObject({
      ended: "finished",
      practiceSolves: 1,
      environmentNotes: environment_notes,
    });

    const refCond = skippedAfterFinish.condition("v-fault", "ref-h");
    const candCond = skippedAfterFinish.condition("v-fault", "cand-h");
    const refId = recordCondition(skippedAfterFinish.request.log, refCond);
    const candId = recordCondition(skippedAfterFinish.request.log, candCond);
    const at = "2026-12-12T00:00:00.000Z";
    const mkSolve = (id: string, cond: string, ending?: JsonObject) => [
      logged(at, "solve.started" as const, { solve: id, condition: cond, task: "t-fault" }),
      logged(at, "solve.finished" as const, { solve: id, ending: ending ?? { outcome: "pass" } }),
    ];
    const condEvents = read(skippedAfterFinish.request.log).filter(
      ({ kind, data }) => kind === "condition.recorded" && (data.id === refId || data.id === candId),
    );
    const faultyLog = [
      ...condEvents,
      ...mkSolve("r-1", refId),
      ...mkSolve("r-2", refId),
      ...mkSolve("k-1", candId),
      ...mkSolve("k-2", candId),
    ];
    expect(exactPracticeSummary(faultyLog, "cand-h", "ref-h")).toContain("1 replicated pair vs reference");
    expect(exactPracticeSummary(faultyLog, "cand-h", "ref-h", new Set(["v-fault"]))).toContain(
      "0 replicated pairs vs reference",
    );
    const excludedLog = [
      ...faultyLog,
      ...mkSolve("k-refused", candId, { outcome: "fail", kind: "rejected" }),
      ...mkSolve("r-refused", refId, { outcome: "fail", kind: "rejected" }),
      ...mkSolve("r-refused-2", refId, { outcome: "fail", kind: "rejected" }),
      ...mkSolve("k-lost", candId, { outcome: "non-result" }),
    ];
    expect(exactPracticeSummary(excludedLog, "cand-h", "ref-h")).toContain("2 practice solves across 1 task");
    expect(exactPracticeSummary(excludedLog, "cand-h", "ref-h")).toContain(", 1 excluded on");
    const otherSettingRefId = recordCondition(skippedAfterFinish.request.log, {
      ...refCond,
      limits: { ...refCond.limits, wallSeconds: refCond.limits.wallSeconds + 60 },
    });
    const otherSettingEvents = read(skippedAfterFinish.request.log).filter(
      ({ kind, data }) =>
        kind === "condition.recorded" && (data.id === otherSettingRefId || data.id === candId),
    );
    const mixedSettingLog = [
      logged(at, "build.started" as const, { parent: "ref-h" }),
      ...otherSettingEvents,
      ...mkSolve("r-1", otherSettingRefId),
      ...mkSolve("r-2", otherSettingRefId),
      ...mkSolve("k-1", candId),
      ...mkSolve("k-2", candId),
    ];
    const faultTasks: readonly PracticeTask[] = [
      { version: "v-fault", task: { taskId: "t-fault", family: "f", publicInput: {} } },
    ];
    expect(exactPracticeSummary(mixedSettingLog, "cand-h", "ref-h")).toContain(
      "0 replicated pairs vs reference",
    );
    expect(
      listedPractice(
        mixedSettingLog,
        faultTasks,
        practiceRecords(mixedSettingLog, "cand-h", "ref-h"),
        skippedAfterFinish.request.contract,
      ),
    ).toEqual([
      "- t-fault (family f): Working candidate cand-h: passed 2 of 2. Solves: k-1, k-2. No reference practice.",
    ]);
    const pastId = recordCondition(
      skippedAfterFinish.request.log,
      skippedAfterFinish.condition("v-fault", "past-h"),
    );
    const staleCandLog = [
      ...condEvents,
      ...otherSettingEvents,
      ...read(skippedAfterFinish.request.log).filter(
        ({ kind, data }) => kind === "condition.recorded" && data.id === pastId,
      ),
      ...mkSolve("k-old-1", candId),
      ...mkSolve("k-old-2", candId),
      ...mkSolve("r-old-1", refId),
      ...mkSolve("r-old-2", refId),
      ...mkSolve("r-new-1", otherSettingRefId),
      ...mkSolve("r-new-2", otherSettingRefId),
      ...mkSolve("p-old", pastId),
    ];
    expect([...(practiceRecords(staleCandLog, "new-h").records.get("v-fault")?.keys() ?? [])]).toEqual([
      "cand-h",
      "ref-h",
      "past-h",
    ]);
    expect(exactPracticeSummary(staleCandLog, "cand-h", "ref-h")).toBe(
      "0 practice solves on these exact bytes",
    );
    expect(
      listedPractice(
        staleCandLog,
        faultTasks,
        practiceRecords(staleCandLog, "cand-h", "ref-h"),
        skippedAfterFinish.request.contract,
      ),
    ).toEqual([
      "- t-fault (family f): No candidate practice. Reference: passed 2 of 2. Solves: r-new-1, r-new-2.",
    ]);

    const compStates = mkdtempSync(join(tmpdir(), "ana-comp-prog-"));
    try {
      const binDir = join(compStates, "cand-h", TOOL_TREE_DIR, "bin");
      mkdirSync(binDir, { recursive: true });
      for (const name of ["pyrun", "extra-est", "did-est"]) {
        writeFileSync(join(binDir, name), "#!/bin/sh\necho ok\n");
        chmodSync(join(binDir, name), 0o755);
      }
      const compLog = [
        ...condEvents,
        logged(at, "solve.started" as const, {
          solve: "c-1",
          condition: candId,
          task: "t-1",
          comparison: "g-1",
        }),
        logged(at, "solve.call" as const, {
          solve: "c-1",
          tool: "bash",
          args: { command: "pyrun a.py && python3 b.py" },
          isError: true,
        }),
        logged(at, "solve.call" as const, {
          solve: "c-1",
          tool: "bash",
          args: { command: "extra-est --help" },
          isError: false,
        }),
        ...[
          { tool: "bash", args: { command: "cat out.csv" }, text: "Y" },
          { tool: "submit", args: {}, text: "Submitted." },
        ].map((made) => logged(at, "solve.call" as const, { solve: "c-1", isError: false, ...made })),
        logged(at, "solve.finished" as const, { solve: "c-1", ending: { outcome: "pass" } }),
        logged(at, "solve.started" as const, {
          solve: "c-retry",
          condition: candId,
          task: "t-2",
          comparison: "g-1",
        }),
        logged(at, "solve.finished" as const, {
          solve: "c-retry",
          ending: { outcome: "non-result", kind: "provider" },
        }),
        logged(at, "solve.started" as const, {
          solve: "c-open",
          condition: candId,
          task: "t-3",
          comparison: "g-1",
        }),
        logged(at, "solve.started" as const, {
          solve: "c-old",
          condition: refId,
          task: "t-1",
          comparison: "g-1",
        }),
        logged(at, "solve.call" as const, {
          solve: "c-old",
          tool: "bash",
          args: { command: "did-est" },
          isError: false,
        }),
        logged(at, "solve.finished" as const, { solve: "c-old", ending: { outcome: "pass" } }),
      ];
      const expectedLine =
        "Programs run: pyrun 1/1 (1 multi-cmd failed call). Help-only: extra-est 1/1. No direct call observed: did-est 0/1. Tool use: failed calls 1/4.";
      const usageOf = (rows: typeof compLog, id: string, fresh: string) => {
        const path = join(compStates, "log.jsonl");
        writeFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
        return (
          comparisonProgramUsageMap(readCompact(path), [{ id, fresh }], compStates, path).get(id) ?? null
        );
      };
      expect(usageOf(compLog, "g-1", "cand-h")).toBe(expectedLine);
      expect(usageOf(compLog, "g-2", "cand-h")).toBeNull();
      expect(usageOf(compLog, "g-1", "no-tools-h")).toBeNull();
      const perturbed = compLog.map((event) =>
        event.kind === "solve.started"
          ? { ...event, data: { ...event.data, task: "secret-held-999" } }
          : event.kind === "solve.call" && event.data.solve === "c-1" && event.data.isError === true
            ? {
                ...event,
                data: { ...event.data, args: { command: "pyrun secret_x.py && python3 hidden.py" } },
              }
            : event,
      );
      expect(usageOf(perturbed, "g-1", "cand-h")).toBe(expectedLine);

      const libDir = join(compStates, "cand-h", TOOL_TREE_DIR, "lib");
      const pkgDir = join(libDir, "pkg");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(binDir, "pyrun"), "#!/usr/bin/env python3\nimport anakit\n");
      writeFileSync(join(binDir, "extra-est"), '#!/bin/sh\nexec python3 -m sh_mod "$@"\n');
      writeFileSync(join(libDir, "anakit.py"), "import anakit_helper\n");
      writeFileSync(join(libDir, "anakit_helper.py"), "def h(): return 1\n");
      writeFileSync(join(libDir, "sh_mod.py"), "def s(): return 1\n");
      writeFileSync(join(libDir, "statkit.py"), "import statkit_core\ndef run(): return 1\n");
      writeFileSync(join(libDir, "statkit_core.py"), "def c(): return 1\n");
      writeFileSync(join(pkgDir, "__init__.py"), '"""Pkg summary."""\nfrom . import rel_helper\n');
      writeFileSync(join(pkgDir, "rel_helper.py"), "def r(): return 1\n");
      writeFileSync(join(pkgDir, "sub.py"), "from .rel_helper import r\ndef sub_run(): return r()\n");
      writeFileSync(join(libDir, "unused_mod.py"), "def dead(): return 0\n");
      const libLog = [
        ...compLog.slice(0, -1),
        logged(at, "solve.call" as const, {
          solve: "c-1",
          tool: "bash",
          args: {
            command:
              "python3 -c \"import sys; from statkit import run; from pkg import sub\nx = 1 # note; import unused_mod\nmsg = 'hint; from unused_mod import dead'\"",
          },
          isError: false,
        }),
        ...compLog.slice(-1),
      ];
      const libUsage = usageOf(libLog, "g-1", "cand-h") ?? "";
      expect(libUsage).toContain("modules imported: pkg 1/1, pkg.sub 1/1, statkit 1/1");
      expect(libUsage).toContain("modules not imported: unused_mod.");
      expect(libUsage).not.toContain("anakit");
      expect(libUsage).not.toContain("sh_mod");
      expect(libUsage).not.toContain("rel_helper");
      expect(libUsage).not.toContain("statkit_core");
    } finally {
      rmSync(compStates, { recursive: true, force: true });
    }
  });

  it("excludes stale-condition practice from openingFor while keeping historical solves readable via read_trace", async () => {
    const s = await setup([call(READ_TRACE, { solve: "stale-old-1" }), finish]);
    const oldCond = s.condition("v1", s.digest);
    const newCond = {
      ...oldCond,
      limits: { ...oldCond.limits, wallSeconds: oldCond.limits.wallSeconds + 60 },
    };
    const oldId = recordCondition(s.request.log, oldCond);
    const newId = recordCondition(s.request.log, newCond);
    append(s.request.log, "solve.started", { solve: "stale-old-1", condition: oldId, task: "t-1" });
    append(s.request.log, "solve.turn", { solve: "stale-old-1", turn: 1, text: "old-setting note" });
    append(s.request.log, "solve.finished", { solve: "stale-old-1", ending: { outcome: "pass" } });
    append(s.request.log, "solve.started", { solve: "fresh-new-1", condition: newId, task: "t-1" });
    append(s.request.log, "solve.finished", { solve: "fresh-new-1", ending: { outcome: "pass" } });
    const built = await building(s.request);
    expect(built.opening).toContain("fresh-new-1");
    expect(built.opening).not.toContain("stale-old-1");
    const noticed = built.tools.filter(({ description }) => description.includes(sandboxNotice("uv")));
    expect(noticed.map(({ name }) => name)).toEqual(["bash"]);
    await session(s.request, s, s.walled);
    const readCall = s.of(BUILD_CALL).find(({ tool: name }) => name === READ_TRACE);
    expect(readCall).toMatchObject({ isError: false });
    expect(readCall?.text).toContain("old-setting note");

    const otherDigest = "b".repeat(64);
    const otherNewId = recordCondition(s.request.log, { ...newCond, harness: otherDigest });
    append(s.request.log, "solve.started", { solve: "fail-30s", condition: oldId, task: "t-1" });
    append(s.request.log, "solve.finished", {
      solve: "fail-30s",
      ending: { outcome: "fail", kind: "no-answer" },
    });
    append(s.request.log, "solve.started", { solve: "pass-90s-1", condition: otherNewId, task: "t-1" });
    append(s.request.log, "solve.finished", { solve: "pass-90s-1", ending: { outcome: "pass" } });
    append(s.request.log, "solve.started", { solve: "pass-90s-2", condition: otherNewId, task: "t-1" });
    append(s.request.log, "solve.finished", { solve: "pass-90s-2", ending: { outcome: "pass" } });
    const failRow = campaignOf(read(s.request.log)).fails.find((f) => f.solve === "fail-30s");
    expect(failRow).toMatchObject({ solve: "fail-30s", kind: "no-answer" });
    expect(failRow).not.toHaveProperty("standing");
  });

  it("refuses a custom tool name over 45 characters in check_harness and practice alike", async () => {
    const over45 = "a".repeat(46);
    const s = await setup(
      [
        call("bash", {
          command: `mkdir -p "$HOME/harness/.toolchain/bin" && printf '#!/bin/sh\\necho ok\\n' > "$HOME/harness/.toolchain/bin/${over45}" && chmod +x "$HOME/harness/.toolchain/bin/${over45}"`,
        }),
        call(WRITE_FILE, {
          path: "harness/agent/tools-spec.json",
          content: JSON.stringify({
            presets: ["bash"],
            tools: [{ name: over45, description: "Too long for MCP.", parameters: {} }],
          }),
        }),
        call("check_harness", {}),
        call("practice", { tasks: ["t-1"] }),
        call(WRITE_FILE, {
          path: "harness/agent/tools-spec.json",
          content: JSON.stringify({ presets: ["bash"], tools: [] }),
        }),
        call(WRITE_FILE, { path: "harness/.toolchain/env.sh", content: "exit 0\n" }),
        call("check_harness", {}),
        finish,
      ],
      [],
      true,
    );
    await build({ ...s.request, id: `b-mcp-${s.scratch.slice(-6)}` });
    const [checked, renamed] = s.of(BUILD_CALL).filter(({ tool: name }) => name === "check_harness");
    const practised = s.of(BUILD_CALL).find(({ tool: name }) => name === "practice");
    expect(practised?.isError).toBe(true);
    for (const needle of ["needs distinct tool names of at most 45 letters", over45])
      for (const answer of [checked, practised]) expect(answer?.text).toContain(needle);
    expect(renamed?.text).toContain("harness/.toolchain/env.sh exited early when sourced");
  });

  it("reports per-task dearer costs and previews first program calls even when piped", async () => {
    let n = 0;
    const s = await setup(
      [
        call("bash", {
          command:
            'mkdir -p "$HOME/harness/.toolchain/bin" && printf \'#!/bin/sh\\necho ok\\n\' > "$HOME/harness/.toolchain/bin/calc" && chmod +x "$HOME/harness/.toolchain/bin/calc"',
        }),
        call("practice", { tasks: ["t-1", "t-2"], under: "reference" }),
        call("practice", { tasks: ["t-1", "t-2"] }),
        finish,
      ],
      [],
      true,
    );
    const unpriced = '"ending":{"outcome":"fail","kind":"rejected"}';
    writeFileSync(
      s.request.log,
      readFileSync(s.request.log, "utf8").replace(unpriced, `"billed":1,${unpriced}`),
    );
    await build({
      ...s.request,
      id: `b-erg-${s.scratch.slice(-6)}`,
      limits: { ...LIMITS, practiceSolves: 4, turns: 16 },
      practise: async (task, _dir, digest) => {
        n += 1;
        const solve = `s-erg-${String(n)}`;
        const isRef = digest === s.digest;
        const cid = recordCondition(s.request.log, s.condition(task.version, digest));
        append(s.request.log, "solve.started", { solve, condition: cid, task: task.task.taskId });
        if (!isRef) {
          append(s.request.log, "solve.call", {
            solve,
            turn: 1,
            tool: "bash",
            args: { command: "# calculate baseline\ncalc --spec bad.json | tail -n 5" },
            isError: false,
            text: "usage: calc --limits PATH\n",
          });
        }
        append(s.request.log, "verdict", { solve, kind: "pass", files: [] });
        append(s.request.log, SOLVE_FINISHED, {
          solve,
          ending: { outcome: "pass" },
          billed: isRef ? (task.task.taskId === "t-1" ? 1 : 0.4) : task.task.taskId === "t-1" ? 0.3 : 0.6,
        });
        return { solve, ending: { outcome: "pass" } };
      },
    });
    const allText = s.sent.join("\n");
    expect(allText).toContain(
      "first calc call: calc --spec bad.json | tail -n 5 -> usage: calc --limits PATH",
    );
    expect(allText).toContain("mean cost of a solve on these tasks $0.45 vs $0.70 (dearer on 1 of 2: t-2)");
  });

  it("reports handwork gaps, checks module imports and missing summaries, and shows every point of open practice, and gives a sealed fresh reading as totals", async () => {
    let n = 0;
    const marked: (readonly [string, boolean])[] = [];
    const opened = new Set<string>();
    const sealed = {
      version: "v-sealed-1",
      task: { taskId: "t-sealed", family: "fam-sealed", publicInput: { prompt: "Unseen work." } },
    };
    const sealedRetry = {
      version: "v-sealed-2",
      task: { taskId: "t-sealed-2", family: "fam-sealed-2", publicInput: { prompt: "Flaky work." } },
    };
    const s = await setup(
      [
        call("bash", {
          command: [
            'mkdir -p "$HOME/harness/.toolchain/bin" "$HOME/harness/.toolchain/lib/pkg"',
            "printf '#!/bin/sh\\necho ok\\n' > \"$HOME/harness/.toolchain/bin/bare-cli\"",
            'chmod +x "$HOME/harness/.toolchain/bin/bare-cli"',
            "printf 'import nonexistent_pkg_xyz\\n' > \"$HOME/harness/.toolchain/lib/broken_mod.py\"",
            "printf 'def alpha(): return 1\\n' > \"$HOME/harness/.toolchain/lib/pkg/a.py\"",
            "printf 'def beta(): return 2\\n' > \"$HOME/harness/.toolchain/lib/pkg/b.py\"",
            "printf '' > \"$HOME/harness/.toolchain/lib/pkg/__init__.py\"",
          ].join(" && "),
        }),
        call("check_harness", {}),
        call("bash", {
          command: [
            'rm -f "$HOME/harness/.toolchain/lib/broken_mod.py"',
            'printf \'export PYTHONPATH="$ANA_TOOLCHAIN/lib${PYTHONPATH:+:$PYTHONPATH}"\\n\' > "$HOME/harness/.toolchain/env.sh"',
            'printf \'"""Good summary."""\\ndef calc(x): return x + 1\\n\' > "$HOME/harness/.toolchain/lib/good_mod.py"',
          ].join(" && "),
        }),
        call("check_harness", {}),
        call("practice", { tasks: ["t-1", "t-2"], under: "reference" }),
        call("practice", { tasks: ["t-1", "t-2"] }),
        call("read_trace", { solve: "s-pre-sealed" }),
        call("practice", { fresh: true }),
        call("read_trace", { solve: "s-fresh-6" }),
        call("read_trace", { solve: "s-fresh-8" }),
        call("practice", { tasks: ["t-sealed"] }),
        finish,
      ],
      [],
      true,
    );
    for (const one of [sealed, sealedRetry]) {
      append(s.request.log, "task.proposed", {
        version: one.version,
        taskId: one.task.taskId,
        task: { ...one.task, hidden: { points: [{ point: "secret-point", weight: 1 }] } },
      });
      append(s.request.log, "task.gate", { version: one.version, gate: 1, outcome: "passed" });
      append(s.request.log, "task.state", { version: one.version, state: "released" });
    }
    const preCid = recordCondition(s.request.log, s.condition(sealed.version, s.digest));
    append(s.request.log, "solve.started", { solve: "s-pre-sealed", condition: preCid });
    append(s.request.log, "solve.finished", { solve: "s-pre-sealed", ending: { outcome: "pass" } });
    await build({
      ...s.request,
      id: `b-ws4-${s.scratch.slice(-6)}`,
      sealedTasks: [sealed, sealedRetry],
      contract: {
        ...s.request.contract,
        objective: {
          quantity: "quality",
          direction: "higher",
          scale: "unit",
          items: [{ id: "judge", kind: "judge", weight: 1, criterion: "hidden-criterion" }],
        },
      },
      limits: { ...LIMITS, practiceSolves: 12, turns: 24 },
      markPractice: async (version, { solve, shown }) => {
        marked.push([version, shown]);
        if (solve === "s-fresh-1") throw new Error("the marker is gone");
        return ["Marked as in a comparison: 0.90 of 1.", `- MISSED, weight 2: point of ${version}`];
      },
      practise: async (task, _dir, digest) => {
        n += 1;
        const solve = `s-fresh-${String(n)}`;
        const isRef = digest === s.digest;
        const cid = recordCondition(s.request.log, s.condition(task.version, digest));
        append(s.request.log, "solve.started", { solve, condition: cid, task: task.task.taskId });
        if (task.version === sealedRetry.version && !isRef) {
          append(s.request.log, SOLVE_FINISHED, {
            solve,
            ending: { outcome: "non-result", kind: "provider" },
            seconds: 5,
            billed: 0.1,
            turns: 1,
          });
          return { solve, ending: { outcome: "non-result", kind: "provider", reason: "timeout" } };
        }
        append(s.request.log, "solve.call", {
          solve,
          turn: 1,
          tool: "write",
          args: {
            path: "work.py",
            content: isRef
              ? "def repeat_calc(rows):\n    return sum(rows)\n"
              : "from good_mod import calc\ndef repeat_calc(rows):\n    return calc(len(rows))\n",
          },
          isError: false,
          ms: 100,
        });
        if (!isRef) {
          append(s.request.log, "solve.call", {
            solve,
            turn: 2,
            tool: "edit",
            args: { path: "work.py", edits: [{ oldText: "", newText: "from pkg import a\n" }] },
            isError: false,
            ms: 20,
          });
          append(s.request.log, "solve.call", {
            solve,
            turn: 2,
            tool: "bash",
            args: { command: "bare-cli --help" },
            isError: false,
            ms: 15,
          });
        }
        append(s.request.log, "solve.call", {
          solve,
          turn: 3,
          tool: "write",
          args: { path: "report.md", content: "x".repeat(40_000) },
          isError: false,
          ms: 10,
        });
        append(s.request.log, "verdict", { solve, kind: "pass", files: [] });
        append(s.request.log, "referee.marks", {
          task: task.version,
          solve,
          share: isRef ? 0.4 : 0.9,
          marks: [],
          shown: task.version !== sealed.version || opened.has(digest),
        });
        if (task.version === sealed.version) opened.add(digest);
        append(s.request.log, SOLVE_FINISHED, {
          solve,
          ending: { outcome: "pass" },
          seconds: isRef ? 20 : 12,
          billed: isRef ? 0.5 : 0.3,
          turns: 3,
          tokens: { output: isRef ? 1000 : 600 },
        });
        return { solve, ending: { outcome: "pass" } };
      },
    });
    const calls = s.of(BUILD_CALL);
    const [checkBad, checkGood] = calls.filter(({ tool: name }) => name === "check_harness");
    expect(checkBad?.text).toContain("No summary: bare-cli, hello, module broken_mod");
    expect(checkBad?.text).toContain(
      "Library import faults: broken_mod: ModuleNotFoundError: No module named 'nonexistent_pkg_xyz'",
    );
    expect(checkGood?.text).toContain("No summary: bare-cli, hello");
    expect(checkGood?.text).not.toContain("Library import faults");
    const [traceBlocked, traceOpened, traceStillSealed] = calls.filter(
      ({ tool: name }) => name === "read_trace",
    );
    expect(traceBlocked?.isError).toBe(true);
    expect(traceOpened?.isError).toBe(false);
    expect(traceStillSealed?.isError).toBe(true);
    const [openRef, openCand, freshCall, reopened] = calls.filter(({ tool: name }) => name === "practice");
    expect(openRef?.text).toContain("The marker gave no reading of this answer.");
    for (const task of s.request.tasks)
      expect(openCand?.text).toContain(`- MISSED, weight 2: point of ${task.version}`);
    expect(new Map(marked)).toEqual(
      new Map([
        ...s.request.tasks.map(({ version }) => [version, true] as const),
        [sealed.version, true],
        [sealedRetry.version, false],
      ]),
    );
    expect(freshCall?.text).not.toContain("point of");
    expect(freshCall?.text).toContain("Marks vs reference: 1 ahead, 0 behind, 0 level.");
    const events = s.events();
    const candidate = asString(
      eventsOf(events, "condition.recorded")
        .map(({ event }) => asRecord(event.data.condition)?.harness)
        .find((harness) => harness !== s.digest),
    );
    const ids = practiceRan(events).map(({ id }) => id);
    const versions = s.request.tasks.map(({ version }) => version);
    const digestFor = (judged: boolean, candidateDigest = candidate, openVersions = versions) =>
      handworkDigest({
        judged,
        openVersions,
        practice: practiceRecords(events, candidate, s.digest),
        candidateDigest,
        referenceDigest: s.digest,
        calls: readSolveCalls(s.request.log, ids),
        programs: ["bare-cli"],
        modules: ["good_mod"],
      })?.split("\n");
    const [marksRead, codeRead] = [digestFor(true), digestFor(false)];
    expect(codeRead?.filter((line) => marksRead?.includes(line) !== true)).toEqual([
      expect.stringMatching(/^- code written: \d/u),
      "- written again on several tasks: repeat_calc (2 tasks)",
    ]);
    expect(marksRead?.filter((line) => codeRead?.includes(line) !== true)).toEqual([]);
    expect(digestFor(false, s.digest, versions.slice(0, 1))?.slice(0, 3)).toEqual([
      expect.stringMatching(/^How the reference Solver worked on open tasks/u),
      expect.stringMatching(/^- code written: \d+\.\d KB a solve$/u),
      "- failed calls: 0 of 3",
    ]);
    for (const gone of ["code written", "written again", "by hand"]) {
      expect(openCand?.text).not.toContain(gone);
      expect(freshCall?.text).not.toContain(gone);
    }
    expect(openCand?.text).toContain("module good_mod imported in 2 of 2");
    expect(openCand?.text).toContain("module pkg.a imported in 2 of 2");
    expect(openCand?.text).toContain("module pkg.b imported in 0 of 2");
    expect(openCand?.text).not.toContain("solves using");
    expect(openCand?.text).not.toContain("40 KB");
    expect(freshCall?.text).toContain("Fresh reading of");
    expect(freshCall?.text).toContain("on 1 task you had not seen, one solve per side:");
    expect(freshCall?.text).toContain("valid 1/1 against 1/1");
    expect(freshCall?.text).toContain("1 sealed task ended without a usable result and stayed sealed.");
    expect(freshCall?.text).toContain("tokens x0.60");
    expect(freshCall?.text).toContain("On open tasks the same harness wrote x0.60 tokens.");
    expect(freshCall?.text).toContain(
      "Programs run: none. Help-only: bare-cli 1/1. No direct call observed: hello 0/1.",
    );
    expect(freshCall?.text).toContain("module good_mod imported in 1 of 1");
    expect(freshCall?.text).toContain("modules not imported: pkg.b");
    expect(freshCall?.text).toContain("These tasks are now open in shared/practice/.");
    expect(freshCall?.text).not.toContain("secret-point");
    expect(freshCall?.text).not.toContain("hidden-criterion");
    expect(freshCall?.text).not.toContain("Code vs reference");
    expect(openCand?.text).toMatch(/Paired vs reference: (ahead|behind|level)/u);
    expect(reopened?.text).toContain("point of v-sealed-1");
    expect(reopened?.text).toContain("provisional across 2 tasks");
    expect(reopened?.text).not.toMatch(/Paired vs reference: (ahead|behind|level)/u);
  });

  it("formats freshReadingSummary program usage for empty toolchains, failures, and multi-pair mixes", () => {
    const contract: Contract = {
      scope: "test",
      conventions: "",
      rules: [],
      objective: {
        quantity: "quality",
        direction: "higher",
        scale: "unit",
        items: [{ id: "judge", kind: "judge", weight: 1, criterion: "hidden" }],
      },
    };
    const bash = (id: string, command: string, isError = false): Call => ({
      part: "call",
      seat: "solve",
      at: "2026-12-27T00:00:00Z",
      id,
      callId: null,
      turn: 1,
      tool: "bash",
      args: { command },
      isError,
      unfinished: false,
      text: "",
      ms: 10,
      index: 0,
    });
    const pair = (n: number) => ({
      version: `v-${String(n)}`,
      freshSolve: `f-${String(n)}`,
      oldSolve: `o-${String(n)}`,
      freshPassed: true,
      oldPassed: true,
    });
    const cases: {
      readonly programs: readonly string[];
      readonly pairs: ReturnType<typeof pair>[];
      readonly calls: Map<string, ReturnType<typeof bash>[]>;
      readonly shares?: Readonly<Record<string, number>>;
      readonly expectHas: readonly string[];
      readonly expectLacks: readonly string[];
    }[] = [
      {
        programs: [],
        pairs: [pair(1)],
        calls: new Map([["f-1", [bash("f-1", "echo ok")]]]),
        shares: { "f-1": 0.9 },
        expectHas: [],
        expectLacks: ["Programs run", "\n\n", "vs reference"],
      },
      {
        programs: ["calc", "unused"],
        pairs: [pair(1)],
        calls: new Map([["f-1", [bash("f-1", "calc run", true), bash("f-1", "calc run && false", true)]]]),
        expectHas: [
          "Programs run: calc 1/1 (1 failed call, 1 multi-cmd failed call). No direct call observed: unused 0/1.",
        ],
        expectLacks: ["Help-only"],
      },
      {
        programs: ["calc", "probe"],
        pairs: [pair(1), pair(2)],
        calls: new Map([
          ["f-1", [bash("f-1", "calc run"), bash("f-1", "probe --help")]],
          ["f-2", [bash("f-2", "calc --help")]],
        ]),
        shares: { "f-1": 0.9, "f-2": 0.9, "o-2": 0.5 },
        expectHas: [
          "Programs run: calc 1/2. Help-only: probe 1/2.",
          "Marks vs reference: 1 ahead, 0 behind, 0 level.",
        ],
        expectLacks: ["No direct call observed"],
      },
    ];
    for (const one of cases) {
      const out = freshReadingSummary({
        digest: "abcdef1234567890",
        contract,
        pairs: one.pairs,
        solves: new Map(),
        verdicts: new Map(),
        marks: new Map(
          Object.entries(one.shares ?? {}).map(([id, share]) => [id, { share, sealed: false, marks: [] }]),
        ),
        calls: one.calls,
        programUsage: programUsageLine(
          one.pairs.map((p) => one.calls.get(p.freshSolve) ?? []),
          one.programs,
          "Programs run",
        ),
        modules: [],
        unimportedOf: () => [],
        openTokenRatio: null,
      });
      for (const expected of one.expectHas) expect(out).toContain(expected);
      for (const absent of one.expectLacks) expect(out).not.toContain(absent);
    }
    const wrote = (id: string, lines: number): readonly [string, Call[]] => [
      id,
      [{ ...bash(id, ""), tool: "write", args: { path: "a.py", content: "x = 1\n".repeat(lines) } }],
    ];
    const coded: Contract = { ...contract, objective: { quantity: "cost", direction: "lower" } };
    for (const [asked, calls, want] of [
      [coded, new Map([wrote("f-1", 20), wrote("o-1", 10)]), "code by hand x2.00"],
      [coded, new Map([wrote("f-1", 20)]), null],
      [contract, new Map([wrote("f-1", 20), wrote("o-1", 10)]), null],
    ] as const) {
      const said = freshReadingSummary({
        digest: "abcdef1234567890",
        contract: asked,
        pairs: [pair(1)],
        solves: new Map(),
        verdicts: new Map(),
        marks: new Map(),
        calls,
        programUsage: null,
        modules: [],
        unimportedOf: () => [],
        openTokenRatio: null,
      });
      expect(/code by hand \S+(?=[;.])/u.exec(said)?.[0] ?? null).toBe(want);
    }
  });
});
