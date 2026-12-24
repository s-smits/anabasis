import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { runDebrief } from "#skills/try-before-launch/scripts/debrief.ts";
import { newsOf, readingOf, told } from "#skills/try-before-launch/scripts/live-seat.ts";
import {
  lockedSolverOf,
  prepareSeatCommand,
  requireLogins,
  seatedSolver,
} from "#skills/try-before-launch/scripts/seat-tools.ts";
import {
  artifactSummary,
  forkCatalog,
  formatTraceDiff,
  resolveCutEvent,
  traceReadingOf,
} from "#skills/try-before-launch/scripts/trace-forks.ts";
import { CLAUDE_SESSIONS_DIR } from "../src/agent/backends/claude-transcript.ts";
import { append, type EventKind, LOG_FILE, type LogEvent, read } from "../src/kernel/log.ts";
import { taskVersion } from "../src/kernel/task.ts";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "../src/meta/filesystem.ts";
import { isString, type JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { dirname, join, resolve } from "../src/meta/path.ts";
import { packageOf, readPack, stageExam } from "../tools/campaign/exam.ts";
import { execTextSync, spawnTextSync } from "./helpers/bun-spawn-sync.ts";
import { fixtureDraft, fixtureTasks, layOutDraft } from "./helpers/fixture-pack.ts";
import { lay } from "./helpers/lay.ts";

const ROOT = resolve(import.meta.dir, "..");
const CLI = join(ROOT, ".claude/skills/try-before-launch/scripts/live-seat.ts");
const SOL = "openai-codex/gpt-6.2-sol";
const OPUS = "claude/claude-opus-5-5";
const DRAFT = "tools/eval/draft.ts";
const EXAMINE = "tools/eval/examine.ts";
const SESSION = "tools/campaign/session.ts";
const CHECKPOINT = "tools/campaign/checkpoint.ts";
const BUILDER = "tools/campaign/harness-builder.ts";

const tmp = mkdtempSync(join(tmpdir(), "ana-live-seat-"));
const tree = join(tmp, "tree");
const words = (line: string) => line.split(" ");
const said = (verb: string, ...args: string[]) => spawnTextSync(process.execPath, [CLI, verb, ...args]);
const printed = (verb: string, ...args: string[]) => execTextSync(process.execPath, [CLI, verb, ...args]);
const die = (why: string): never => {
  throw new Error(why);
};
const timed = (...rows: readonly (readonly [EventKind, JsonObject?])[]): LogEvent[] =>
  rows.map(([kind, data = {}], n) => ({
    at: new Date(Date.UTC(2026, 10, 26, 0, n)).toISOString(),
    kind,
    data,
  }));
const called = (session: string, turn: number, tool: string, more: JsonObject = {}): JsonObject => ({
  session,
  turn,
  tool,
  isError: false,
  text: "ok",
  ...more,
});

function laid(folder: string, events: readonly LogEvent[]): string {
  lay(folder, { [LOG_FILE]: events.map((event) => `${JSON.stringify(event)}\n`).join("") });
  return join(folder, LOG_FILE);
}

beforeAll(() => {
  mkdirSync(tree, { recursive: true });
  execTextSync("git", ["-C", tree, "init", "-q"]);
  cpSync(join(ROOT, "tools"), join(tree, "tools"), { recursive: true });
  for (const entry of ["src", "node_modules", "package.json", "tsconfig.json"])
    symlinkSync(join(ROOT, entry), join(tree, entry));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("what a live seat did", () => {
  it("counts a session's calls, audits, solves, rulings and bills from the event it began at", () => {
    const [drafting, comparing, building] = [
      timed(
        ["draft.started", { session: "d-1" }],
        ["draft.call", called("d-1", 1, "draft_exam", { args: { target: "jobstat" } })],
        ["solve.started", { solve: "draft-s-1", comparison: "d-1" }],
        ["solve.finished", { solve: "draft-s-1" }],
        ["referee.draft", { session: "d-1", pass: 1, verdict: "defects", billed: 0.5 }],
        ["referee.draft.refused", { session: "d-1" }],
        ["referee.draft", { session: "d-1", pass: 2, verdict: "sound", billed: 0.4 }],
        ["exam.drafted", { session: "d-1" }],
        ["draft.finished", { session: "d-1", ended: "finished", billed: 1.1 }],
        ["contract.frozen", { contract: "c-1" }],
      ),
      timed(
        ["comparison.started", { session: "g-5" }],
        ["solve.started", { solve: "s-1", comparison: "g-5" }],
        ["solve.started", { solve: "s-2", comparison: "g-5" }],
        ["solve.finished", { solve: "s-1", billed: 0.7 }],
        ["referee.finding", { solve: "s-1", ruling: "check-defect", billed: 0.3 }],
        ["comparison.reported", { session: "g-5", reading: "no-step" }],
      ),
      timed(
        ["build.started", { session: "b-1" }],
        ["build.call", called("b-1", 1, "check_harness", { args: { focus: "env" } })],
        ["solve.started", { solve: "prac-1" }],
        ["solve.finished", { solve: "prac-1", billed: 0.4 }],
        ["build.checkpoint", { session: "b-1", harness: "abcdef123456" }],
        ["harness.promoted", { harness: "abcdef123456" }],
        ["harness.reverted", { harness: "26cefa2d9999" }],
        ["build.finished", { session: "b-1", ended: "finished", billed: 0.6 }],
        ["campaign.ended", { ending: "finished" }],
      ),
    ];
    const none = { started: 0, finished: 0 };
    const drafted = readingOf([...building, ...drafting], building.length, ["jobstat"]);
    expect(drafted).toMatchObject({
      sessions: ["d-1"],
      ended: ["finished"],
      drafted: 1,
      audits: { defects: 1, sound: 1 },
      frozen: 1,
      calls: { draft_exam: 1 },
      mentions: { jobstat: 1 },
      solves: none,
      trial: { started: 1, finished: 1 },
    });
    expect(drafted.billed).toBeCloseTo(2, 6);
    const compared = readingOf(comparing, 0, []);
    expect(compared).toMatchObject({
      comparisons: ["g-5"],
      solves: { started: 2, finished: 1 },
      rulings: { "check-defect": 1 },
      reported: 1,
    });
    expect(told(compared)).toContain("comparisons g-5 (reported 1), solves 1/2, rulings check-defect 1");
    const built = readingOf(building, 0, ["env"]);
    expect(
      [drafted, compared, built].map((one) =>
        told(one)
          .map((line) => words(line)[0])
          .join(" "),
      ),
    ).toEqual([
      "events sessions exam reference calls calls",
      "events comparisons calls",
      "events sessions builder campaign calls calls",
    ]);
    expect(built).toMatchObject({
      sessions: ["b-1"],
      ended: ["finished"],
      checkpoints: 1,
      practice: { started: 1, finished: 1 },
      promotions: 1,
      reverts: 1,
      campaignEnded: ["finished"],
      calls: { check_harness: 1 },
      mentions: { env: 1 },
    });
    const writing = timed(
      ["exam.started", { session: "x-1" }],
      ["solve.started", { solve: "gate-s-1", comparison: "x-1" }],
      ["solve.started", { solve: "legacy-gate-1" }],
      ["solve.finished", { solve: "gate-s-1" }],
      ["solve.finished", { solve: "legacy-gate-1" }],
      ["exam.finished", { session: "x-1", ended: "finished" }],
    );
    expect(readingOf(writing, 0, [])).toMatchObject({ practice: none, trial: none });
    expect([drafting, comparing, building].map((events) => newsOf(events, 0).length)).toEqual([6, 2, 5]);
  });

  it("finds where a Claude session can be cut, before a compaction too, and lines up two traces", () => {
    const camp = join(tmp, "camp-fork");
    const row = (type: string, uuid: string, more: JsonObject = {}) =>
      JSON.stringify({ type, uuid, sessionId: "11111111-2222-3333-4444-555555555555", ...more });
    const turn = (n: number, thinking: string, tool: string) => {
      const id = `tu_${String(n)}`;
      const asked = { type: "tool_use", id, name: `mcp__custom-tools__${tool}` };
      const result = { type: "tool_result", tool_use_id: id, content: "ok" };
      return [
        row("assistant", `a${String(n)}`, {
          message: {
            id: `m_${String(n)}`,
            model: "claude-opus-5-5",
            content: [{ type: "thinking", thinking }, asked],
          },
        }),
        row("user", `u${String(n)}`, { message: { role: "user", content: [result] } }),
      ];
    };
    const lines = [
      row("user", "u0", { message: { role: "user", content: "Open." } }),
      ...turn(1, "Checking harness before practice", "check_harness"),
      ...turn(2, "Running shell check", "bash"),
      row("system", "cx-1", { subtype: "compact_boundary" }),
      ...turn(3, "Ready to compare now", "compare"),
    ];
    lay(join(camp, CLAUDE_SESSIONS_DIR), { "x-1.jsonl": `${lines.join("\n")}\n` });
    const turned = (n: number, total: number): [EventKind, JsonObject] => [
      "exam.turn",
      { session: "x-1", turn: n, usage: { cost: { total } } },
    ];
    const asked = (n: number, tool: string, ms: number, more: JsonObject = {}): [EventKind, JsonObject] => [
      "exam.call",
      called("x-1", n, tool, { toolCallId: `tu_${String(n)}`, ms, ...more }),
    ];
    const rows = [
      ["exam.started", { session: "x-1", parent: "aaaa11112222" }],
      turned(1, 0.1),
      asked(1, "check_harness", 200),
      turned(2, 0.2),
      asked(2, "bash", 45_000, { isError: true }),
      ["campaign.move", { session: "x-1", harness: "bbbb33334444" }],
      turned(3, 0.15),
      asked(3, "compare", 600_000),
      ["exam.finished", { session: "x-1", ended: "finished" }],
    ] as const;
    const events = timed(...rows);
    const builder = timed(["build.started", { session: "b-1" }]);
    expect(forkCatalog(camp, builder).boundarySessions).toEqual([]);
    expect(() => resolveCutEvent(camp, builder, "b-1", 1)).toThrow("was not found");
    expect(forkCatalog(camp, events).sessions).toEqual([
      {
        seat: "exam",
        session: "x-1",
        root: "x-1",
        turns: 3,
        forkable: 3,
        errors: 1,
        slow: 1,
        compactions: [2],
        preCompactionUnlockable: 2,
      },
    ]);
    const cut = resolveCutEvent(camp, events, "x-1", 2);
    expect(cut).toMatchObject({ seat: "exam", cutEvents: 6, preCompaction: true });
    expect(resolveCutEvent(camp, events, "x-1", 3).cutEvents).toBe(8);

    const before = traceReadingOf(camp, events, 0, "x-1");
    expect(before.totalErrors).toBe(1);
    expect(before.slowCalls.map(({ tool }) => tool)).toEqual(["bash"]);
    expect(before.billed).toBeCloseTo(0.45, 6);
    expect(before.rows[0]?.thinking).toContain("Checking harness");
    const middle = traceReadingOf(camp, events, 3, "x-1").rows.map(({ thinking }) => thinking);
    expect(middle).toEqual(["Running shell check", "Ready to compare now"]);
    const other = timed(...rows.with(4, asked(2, "read_trace", 120)));
    const diff = formatTraceDiff("before", before, "after", traceReadingOf(camp, other, 0, "x-1"));
    expect(diff.join("\n")).toContain("first turn with other tools: post-cut turn +2");
  });

  it("lists a Codex session by its turns alone, and sums up what each seat made", () => {
    const camp = join(tmp, "camp-codex");
    const codex = timed(
      ["draft.started", { session: "d-1", model: SOL }],
      ["draft.turn", { session: "d-1", turn: 1 }],
      ["draft.call", called("d-1", 1, "bash", { isError: true, ms: 40_000 })],
    );
    mkdirSync(camp, { recursive: true });
    const catalog = forkCatalog(camp, codex, "all");
    expect(catalog.sessions).toEqual([]);
    expect(catalog.boundarySessions).toEqual([
      { seat: "draft", session: "d-1", model: SOL, turns: 1, errors: 1, slow: 1 },
    ]);

    const solver = { model: SOL, effort: "medium" };
    const checks = [{ id: "c1" }];
    const refusal = "The draft does not stand. 1 fault:\n- rule R1 has 0 checks\n[Turn 1 of 80]";
    const events = timed(
      ["campaign.setting", { solver }],
      ["draft.started", { session: "d-1", model: SOL }],
      ["draft.turn", { session: "d-1", turn: 1 }],
      [
        "draft.call",
        called("d-1", 1, "draft_exam", { args: { evaluator_language: "python", checks }, text: refusal }),
      ],
      ["referee.call", { reader: "draft-d-1-1", turn: 1, tool: "verify_dir", isError: false, text: "ok" }],
      ["referee.draft", { session: "d-1", pass: 1, verdict: "sound" }],
      ["exam.drafted", { session: "d-1", draft: { evaluatorLanguage: "python", checks } }],
      ["contract.frozen", { contract: "c-1" }],
      ["build.started", { session: "b-1", model: SOL }],
      ["build.turn", { session: "b-1", turn: 1 }],
      [
        "build.call",
        called("b-1", 1, "check_harness", {
          text: "The harness opens.\nHooks: before_submit.\n[Session: turn 1]",
        }),
      ],
      ["solve.started", { solve: "p-1" }],
      ["solve.finished", { solve: "p-1", ending: { outcome: "pass" } }],
      ["harness.version", { session: "b-1", version: "deadbeef12345678" }],
      ["build.finished", { session: "b-1", ended: "finished" }],
      ["comparison.started", { session: "g-1" }],
      ["solve.started", { solve: "c-1", comparison: "g-1" }],
      ["solve.finished", { solve: "c-1", ending: { outcome: "fail" } }],
    );
    expect(forkCatalog(camp, events, "all")).toMatchObject({
      lockedSolver: solver,
      examShape: "plain-workspace, python, 1 check",
      comparisons: ["g-1"],
    });
    const notes = traceReadingOf(camp, events, 0, null).rows.map(({ tools }) => tools[0]?.note);
    expect(notes).toEqual([
      "The draft does not stand. 1 fault: | - rule R1 has 0 checks",
      "The harness opens. | Hooks: before_submit.",
    ]);
    const drafted = "artifacts (draft): plain-workspace, python, 1 check; verify_dir 1/1 ok; audits sound 1";
    const built = "artifacts (build): 1 harness version (latest deadbeef); solves pass 1";
    expect(artifactSummary(events, 0, null)).toEqual([`${drafted}; frozen 1`, `${built}, fail 1`]);
    expect(artifactSummary(events, 0, "d-1")).toEqual([drafted]);
    expect(artifactSummary(events, 0, "b-1")).toEqual([built]);
  });
});

describe("the seats a command may take", () => {
  const seats = (model: string, effort: string, ...names: string[]) =>
    names.flatMap((seat) => [`--${seat}`, model, `--${seat}-effort`, effort]);

  it("gives each command its own seats, and keeps the Solver a campaign locked", () => {
    const locked = timed(["campaign.setting", { solver: { model: SOL, effort: "medium" } }]);
    const astra = "openai-codex/gpt-6.2-astra";
    const legacy = timed(["campaign.setting", { solver: { model: astra, effort: "medium" } }]);
    expect(lockedSolverOf(locked)).toEqual({ model: SOL, effort: "medium" });
    expect(seatedSolver([DRAFT], locked)).toBe(SOL);
    expect(seatedSolver([EXAMINE], locked)).toBeNull();
    const ALL = ["builder", "examiner", "reviewer", "solver"];
    for (const [model, effort, command, events, added] of [
      ["gpt-6.2-sol", "high", DRAFT, [], seats(SOL, "high", "examiner", "reviewer")],
      ["gpt", null, EXAMINE, [], seats(SOL, "high", "examiner")],
      ["astra", null, EXAMINE, [], seats("openai-codex/gpt-6.3-astra", "medium", "examiner")],
      ["gpt-6.3-astra", "medium", EXAMINE, [], seats("openai-codex/gpt-6.3-astra", "medium", "examiner")],
      ["gpt-6.2-astra", "medium", EXAMINE, [], seats(astra, "medium", "examiner")],
      ["gpt-6.2-sol", "high", SESSION, [], ["--cap", "10", ...seats(SOL, "high", "builder", "reviewer")]],
      ["gpt-6.2-sol", "hhhm", SESSION, locked, ["--cap", "10", ...seats(SOL, "high", "builder", "reviewer")]],
      ["gpt-6.2-sol", "high", CHECKPOINT, [], ["--cap", "10", ...seats(SOL, "high", "reviewer")]],
      ["gpt-6.2-sol", "high", BUILDER, [], seats(SOL, "high", ...ALL)],
      [astra, null, BUILDER, [], seats(astra, "high", ...ALL)],
      [
        "gpt-6.2-astra",
        null,
        BUILDER,
        legacy,
        [...seats(astra, "high", "builder", "examiner"), ...seats(astra, "medium", "reviewer", "solver")],
      ],
      ["gpt-6.2-sol", "high", SESSION, locked, "pass --effort hhhm"],
      ["opus", "medium", CHECKPOINT, locked, "conflicting with --model opus"],
      ["gpt-6.2-sol", "high", "tools/other.ts", [], "seat harness-builder.ts"],
    ] as const) {
      const made = () => prepareSeatCommand({ model, effort, cap: 10, command: [command], events, die });
      if (isString(added)) expect(made).toThrow(added);
      else expect(made()).toEqual([command, ...added]);
    }
    const capped = [SESSION, "--cap", "6"];
    const once = prepareSeatCommand({
      model: "opus",
      effort: "medium",
      cap: 10,
      command: capped,
      events: [],
      die,
    });
    expect(once.filter((part) => part === "--cap")).toHaveLength(1);
  });

  it("refuses a seat whose provider holds no login of its own kind", () => {
    const api = "claude-api/claude-opus-5-5";
    for (const [model, env, auth, refused] of [
      [SOL, {}, "expired", "Codex auth is expired"],
      ["openai-codex/gpt-6.3-astra", {}, "missing", "Codex auth is missing"],
      ["openai-codex/gpt-6.3-astra", {}, "ready", null],
      [OPUS, { ANTHROPIC_API_KEY: "k" }, "missing", "need CLAUDE_CODE_OAUTH_TOKEN"],
      [OPUS, { CLAUDE_CODE_OAUTH_TOKEN: "" }, "missing", "need CLAUDE_CODE_OAUTH_TOKEN"],
      [OPUS, { CLAUDE_CODE_OAUTH_TOKEN: "t" }, "missing", null],
      [api, { CLAUDE_CODE_OAUTH_TOKEN: "t" }, "missing", "need ANTHROPIC_API_KEY"],
      [api, { ANTHROPIC_API_KEY: "k" }, "missing", null],
    ] as const) {
      const seated = () => requireLogins([DRAFT, "--examiner", model], env, die, () => auth);
      if (refused === null) expect(seated).not.toThrow();
      else expect(seated).toThrow(refused);
    }
  });
});

describe("a seat composed without a model", () => {
  const medium = (model: string) => ({ model, effort: "medium" });
  const opening = {
    freshIncumbent: true,
    project: "p",
    prompt: "Statistical diagnostics over multi-table datasets.",
    judged: false,
    seats: { builder: medium(OPUS), examiner: medium(OPUS), reviewer: medium(SOL) },
    solver: medium(OPUS),
  };
  const at = (name: string) => join(tree, ".ana", "d2", name);
  const seated = (name: string, ...more: string[]) => ["--tree", tree, "--name", name, ...more];
  const sol = words("--model gpt-6.2-sol --effort high --");

  it("shows a drafting Examiner its prompt, tools and home, and no secret of the machine", () => {
    const name = "sim-draft";
    const seeds = join(tmp, "sample-seeds");
    lay(seeds, { "case-a.csv": "a,b\n1,2\n", ".env.local": "SECRET=2\n" });
    lay(at(name), {
      "seed.json": JSON.stringify({ from: "src", events: 1 }),
      "examiner-home/notes.md": "draft notes\n",
      "examiner-home/.env": "SECRET=1\n",
      "examiner-home/node_modules/pkg/index.js": "x\n",
    });
    const log = join(at(name), LOG_FILE);
    append(log, "campaign.opened", { ...opening, seedDir: seeds });
    const given = seated(name, ...sol, DRAFT, "--session", "d-1");
    const prompt = printed("prompt", ...given);
    for (const part of [
      "=== SYSTEM",
      "=== OPENING",
      "=== SCHEMA draft_exam",
      '"const": "code"',
      '"criterion"',
    ])
      expect(prompt).toContain(part);
    const packet = printed("actor", ...given);
    for (const part of ["$HOME (examiner-home/):", "notes.md", "seeds/:", "case-a.csv", "from_file"])
      expect(packet).toContain(part);
    for (const tool of ["draft_exam", "bash", "read", "write", "finish"])
      expect(packet).toContain(`=== TOOL ${tool}`);
    for (const hidden of [".env", "SECRET", "node_modules"]) expect(packet).not.toContain(hidden);

    const out = join(tmp, "seat");
    const limits = words(`--out ${out} --cap 1 --minutes 1`);
    const repeated = said("start", ...seated(name, ...limits, ...sol, DRAFT, "--examiner", SOL));
    expect(repeated.stderr).toContain("do not repeat seat flags");
    expect(existsSync(`${out}.stopped`)).toBe(false);
    expect(read(log)).toHaveLength(1);
  });

  it("shows each seat of a running campaign its own side of the wall, and writes nothing", () => {
    const name = "sim-build";
    const folder = at(name);
    const task = (base: number, label: string, hidden: string) => ({
      family: "fixture",
      publicInput: { base, label },
      hidden,
    });
    const draft = {
      ...fixtureDraft(fixtureTasks(2), 2),
      tasks: [
        task(2, "VISIBLE_PRACTICE_TASK", "SECRET_RELEASED_HIDDEN"),
        task(3, "SECRET_HELD_PROMPT", "SECRET_HELD_HIDDEN"),
      ],
    };
    layOutDraft(folder, draft);
    lay(folder, { "seed.json": JSON.stringify({ from: "src", events: 2 }) });
    const staged = stageExam(folder, draft);
    const log = join(folder, LOG_FILE);
    append(log, "campaign.opened", { ...opening, budget: { dollars: 99, reserve: 2 } });
    const versions = readPack(staged.bundle).tasks.map((each) => {
      const version = taskVersion(packageOf(staged.checks, each));
      append(log, "task.proposed", { session: "x-1", taskId: each.taskId, task: { ...each }, version });
      append(log, "task.gate", { session: "x-1", version, gate: 1, outcome: "passed" });
      return version;
    });
    expect(versions).toHaveLength(2);
    append(log, "task.state", { version: versions[0] ?? "", state: "released" });
    const [toExaminer, toBuilder] = ["Check competing units.", "Check the importer."];
    append(log, "referee.practice", { to: "examiner", message: toExaminer });
    append(log, "referee.practice", { to: "builder", message: toBuilder });
    append(log, "campaign.word", { word: "budget", dollars: 10 });
    const before = readFileSync(log, "utf8");
    const packet = (...given: string[]) => printed("actor", ...seated(name, ...given));
    const examiner = packet(...sol, EXAMINE, "--session", "x-2");
    const builder = packet(
      "--",
      ...words(`${SESSION} --session b-1 --practice-solves 7 --cap 10 --reserve 3`),
    );
    const campaign = packet("--", ...words(`${BUILDER} --project p --budget 60 --reserve 3 --moves 1`));
    for (const [shown, holds, hides] of [
      [
        examiner,
        ["metrics.json", "reviews.json", `says:\n${toExaminer}`, "=== TOOL update_taskset", "=== TOOL bash"],
        [toBuilder],
      ],
      [
        builder,
        ["This session has 3 practice solves", "harness inventory:", "kept/:", "VISIBLE_PRACTICE_TASK"],
        ["outside your wall", "SECRET_", "ex-002", toExaminer],
      ],
      [
        campaign,
        ["up to 3 practice solves", "$10.00 campaign budget left", `Practice Auditor:\n${toBuilder}`],
        ["SECRET_", toExaminer],
      ],
    ] as const) {
      expect(shown).toContain("=== HOME SNAPSHOT");
      for (const part of holds) expect(shown).toContain(part);
      for (const part of hides) expect(shown).not.toContain(part);
    }
    expect(existsSync(join(folder, "examiner-home"))).toBe(false);
    expect(readFileSync(log, "utf8")).toBe(before);
  });
});

describe("a debrief", () => {
  type Asked = Parameters<typeof runDebrief>[0];
  const debrief = (log: string, more: Partial<Asked> = {}) =>
    runDebrief({ log, from: 0, target: "Check", stopped: "ended by itself", dryRun: true, ...more });
  const shows = (prompt: { opening: string }, holds: readonly string[], hides: readonly string[]) => {
    for (const part of holds) expect(prompt.opening).toContain(part);
    for (const part of hides) expect(prompt.opening).not.toContain(part);
  };

  it("shows a session its own work and nothing of another's", async () => {
    const camp = join(tmp, "debrief-sessions");
    const log = laid(
      camp,
      timed(
        ["build.started", { session: "b-1", model: OPUS }],
        ["build.turn", { session: "b-1", turn: 1, text: "Checked practice." }],
        ["build.call", called("b-1", 1, "steer", { text: "New evidence." })],
        ["build.call", called("b-1", 1, "compare", { ms: 200_200, text: "No budget for this comparison." })],
        ["exam.started", { session: "x-1", model: OPUS }],
        ["comparison.started", { session: "g-1" }],
        ["exam.turn", { session: "x-1", turn: 1, text: "Separate session." }],
        ["exam.call", called("x-1", 1, "update_taskset", { text: "Private evidence." })],
      ),
    );
    const { seat, prompt } = await debrief(log, { command: [BUILDER, "--moves", "1"] });
    expect([seat.seat, seat.session]).toEqual(["build", "b-1"]);
    shows(
      prompt,
      ["steer (host update), compare[200.2s]", "-> compare: No budget for this comparison."],
      ["Private evidence."],
    );
    expect(traceReadingOf(camp, read(log), 0, "b-1").slowCalls).toEqual([]);
    const other = traceReadingOf(camp, read(log), 0, "x-1");
    expect(other.rows[0]?.tools[0]?.note).toBe("Private evidence.");
    await expect(debrief(log, { from: 4, sessionFilter: "b-1" })).rejects.toThrow(
      "has no events after event 4",
    );
  });

  it("shows a comparison its own solves, and never falls back on the Builder's model", async () => {
    const solved = (solve: string, comparison: string, text: string): [EventKind, JsonObject][] => [
      ["solve.started", { solve, comparison }],
      ["solve.turn", { solve, turn: 1, text }],
      ["solve.call", { solve, turn: 1, tool: "bash", isError: false, text: "ok", ms: 400 }],
      ["solve.finished", { solve, ending: { outcome: "pass" } }],
    ];
    const log = laid(
      join(tmp, "debrief-comparison"),
      timed(
        ["build.started", { session: "b-0", model: OPUS }],
        ["comparison.started", { session: "g-1", test: "wilcoxon" }],
        ...solved("s-1", "g-1", "Solved task via CLI."),
        [
          "comparison.reported",
          {
            session: "g-1",
            reading: "no-step",
            screened: true,
            scored: { wins: 2, losses: 2, ties: 4, p: 0.6875 },
            noise: { judging: "omitted" },
          },
        ],
        ["comparison.started", { session: "g-2" }],
        ...solved("s-2", "g-2", "Solved second comparison."),
      ),
    );
    for (const [sessionFilter, command] of [
      ["g-1", CHECKPOINT],
      ["s-1", BUILDER],
    ] as const)
      await expect(debrief(log, { sessionFilter, command: [command, "--builder", OPUS] })).rejects.toThrow(
        "could not infer debrief model",
      );
    for (const from of [0, 2]) {
      const { seat, prompt } = await debrief(log, {
        from,
        sessionFilter: "g-1",
        command: [CHECKPOINT, "--reviewer", OPUS],
        summaryLines: () => ["CAMPAIGN-WIDE-SENTINEL"],
      });
      expect([seat.seat, seat.session]).toEqual(["comparison", "g-1"]);
      shows(
        prompt,
        ["g-1: no-step 2-2-4 p=0.6875", "s-1 T1: bash", "Solved task via CLI."],
        ["s-2", "Solved second comparison.", "CAMPAIGN-WIDE-SENTINEL"],
      );
    }
  });

  it("keeps the last turns and errors of a long session, writes its answer or crash, and leaves the log alone", async () => {
    const name = "sim-debrief-cli";
    const camp = join(tmp, "debrief-tree", ".ana", "d2", name);
    const turns = Array.from({ length: 45 }, (_, at): [EventKind, JsonObject][] => {
      const last = at === 44;
      const text = `Turn ${String(at + 1)} reasoning ${"x".repeat(400)}`;
      const failed = { isError: true, text: "error: missing rule check", ms: 35_000 };
      return [
        ["draft.turn", { session: "d-1", turn: at + 1, text }],
        [
          "draft.call",
          called("d-1", at + 1, last ? "draft_exam" : "compare", last ? failed : { ms: 600_000 }),
        ],
      ];
    });
    const log = laid(camp, timed(["draft.started", { session: "d-1", model: SOL }], ...turns.flat()));
    const before = readFileSync(log, "utf8");
    for (const [file, answer] of [
      ["nested/answered.md", { text: "1. Draft aligned.", billed: 0.12, crash: null }],
      ["crashed.md", { text: "", billed: 0, crash: "debrief timed out after 180s" }],
    ] as const) {
      const outPath = join(tmp, file);
      const { crash } = await debrief(log, {
        dryRun: false,
        outPath,
        runModel: async (prompt) => {
          shows(prompt, ["draft_exam[ERR 35.0s]", "Turn 45 reasoning"], ["compare[600.0s]"]);
          return answer;
        },
      });
      expect(crash).toBe(answer.crash);
      expect(readFileSync(outPath, "utf8")).toContain(answer.crash ?? answer.text);
    }
    for (const [asked, refusal] of [
      [{ target: "   " }, "non-empty"],
      [{ modelOverride: "opus,gpt" }, "one model"],
      [{ modelOverride: "toString" }, "--model takes"],
    ] as const)
      await expect(debrief(log, asked)).rejects.toThrow(refusal);
    const { seat } = await debrief(log, { modelOverride: "gpt-6.2-astra" });
    expect(seat.model).toBe("openai-codex/gpt-6.2-astra");

    const prefix = join(tmp, "sim-debrief-seat");
    const target = "Saved target from start --debrief";
    const saved = {
      tree: dirname(dirname(dirname(camp))),
      name,
      commit: "abc123456",
      command: [DRAFT, "--examiner", SOL],
      from: 0,
      pid: null,
      wrapper: null,
      debriefTarget: target,
    };
    lay(tmp, { "sim-debrief-seat.json": JSON.stringify(saved) });
    const dry = printed("debrief", "--seat", prefix, "--dry-run");
    expect(dry).toContain(`seat draft (d-1), model ${SOL}`);
    expect(dry).toContain(target);
    expect(existsSync(`${prefix}.debrief.md`)).toBe(false);
    expect(readFileSync(log, "utf8")).toBe(before);
    const start = words(
      `--tree ${saved.tree} --name ${name} --out ${tmp}/bad --cap 1 --minutes 1 --target x`,
    );
    for (const [verb, args, refusal] of [
      [
        "debrief",
        ["--seat", prefix, "--log", log, "--dry-run"],
        "name a seat, or a log and an event, not both",
      ],
      ["start", [...start, "--", DRAFT], "start takes --debrief"],
      ["pairs", ["a,b"], "debrief, prompt or actor, not pairs"],
    ] as const) {
      const refused = said(verb, ...args);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain(refusal);
    }
  });
});
