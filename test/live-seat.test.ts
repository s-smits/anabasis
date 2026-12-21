import { afterAll, describe, expect, it } from "bun:test";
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
import { append, type LogEvent, read } from "../src/kernel/log.ts";
import { taskVersion } from "../src/kernel/task.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { execTextSync, spawnTextSync } from "./helpers/bun-spawn-sync.ts";
import { fixtureDraft, fixtureTasks, layOutDraft } from "./helpers/fixture-pack.ts";
import { packageOf, readPack, stageExam } from "../tools/campaign/exam.ts";

const ROOT = resolve(import.meta.dir, "..");
const tmp = mkdtempSync(join(tmpdir(), "ana-live-seat-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("live-seat draft visibility", () => {
  it("reads draft sessions, tool calls, audits, freeze events, and live news", () => {
    const events: LogEvent[] = [
      { at: "2026-11-26T00:00:00.000Z", kind: "draft.started", data: { session: "d-1" } },
      {
        at: "2026-11-26T00:01:00.000Z",
        kind: "draft.call",
        data: { session: "d-1", tool: "draft_exam", args: { target: "jobstat" }, isError: false, text: "" },
      },
      {
        at: "2026-11-26T00:01:30.000Z",
        kind: "solve.started",
        data: { solve: "draft-s-1", comparison: "d-1" },
      },
      { at: "2026-11-26T00:01:45.000Z", kind: "solve.finished", data: { solve: "draft-s-1" } },
      {
        at: "2026-11-26T00:02:00.000Z",
        kind: "referee.draft",
        data: { session: "d-1", pass: 1, verdict: "defects", billed: 0.5 },
      },
      { at: "2026-11-26T00:02:30.000Z", kind: "referee.draft.refused", data: { session: "d-1" } },
      {
        at: "2026-11-26T00:03:00.000Z",
        kind: "referee.draft",
        data: { session: "d-1", pass: 2, verdict: "sound", billed: 0.4 },
      },
      { at: "2026-11-26T00:03:30.000Z", kind: "exam.drafted", data: { session: "d-1" } },
      {
        at: "2026-11-26T00:04:00.000Z",
        kind: "draft.finished",
        data: { session: "d-1", ended: "finished", billed: 1.1 },
      },
      { at: "2026-11-26T00:04:30.000Z", kind: "contract.frozen", data: { contract: "c-1" } },
    ];
    const reading = readingOf(events, 0, ["jobstat"]);
    expect(reading.sessions).toEqual(["d-1"]);
    expect(reading.ended).toEqual(["finished"]);
    expect(reading.drafted).toBe(1);
    expect(reading.audits).toEqual({ defects: 1, sound: 1 });
    expect(reading.frozen).toBe(1);
    expect(reading.calls).toEqual({ draft_exam: 1 });
    expect(reading.mentions).toEqual({ jobstat: 1 });
    expect(reading.billed).toBeCloseTo(2, 6);
    expect(told(reading)).toContain("exam drafted 1, audits defects 1, sound 1, frozen 1");
    expect(told(reading).some((line) => line.startsWith("comparisons "))).toBe(false);
    expect(told(reading).some((line) => line.startsWith("drafts proposed"))).toBe(false);
    expect(told(reading).some((line) => line.startsWith("task admission ran"))).toBe(false);
    expect(told(reading).some((line) => line.startsWith("the reference's valid"))).toBe(false);
    expect(reading.solves).toEqual({ started: 0, finished: 0 });
    expect(reading.trial).toEqual({ started: 1, finished: 1 });
    expect(told(reading)).toContain("reference solves on the draft 1/1");
    expect(newsOf(events, 0)).toEqual([
      "draft audit defects pass 1",
      "draft audit refused",
      "draft audit sound pass 2",
      "exam drafted",
      "d-1 ended finished",
      "contract frozen",
    ]);

    const writingOnly: LogEvent[] = [
      { at: "2026-11-26T00:00:00.000Z", kind: "exam.started", data: { session: "x-1" } },
      {
        at: "2026-11-26T00:00:30.000Z",
        kind: "solve.started",
        data: { solve: "gate-s-1", comparison: "x-1" },
      },
      { at: "2026-11-26T00:00:40.000Z", kind: "solve.started", data: { solve: "legacy-gate-1" } },
      { at: "2026-11-26T00:00:45.000Z", kind: "solve.finished", data: { solve: "gate-s-1" } },
      { at: "2026-11-26T00:00:50.000Z", kind: "solve.finished", data: { solve: "legacy-gate-1" } },
      { at: "2026-11-26T00:01:00.000Z", kind: "exam.finished", data: { session: "x-1", ended: "finished" } },
    ];
    const writingReading = readingOf(writingOnly, 0, []);
    expect(writingReading.practice).toEqual({ started: 0, finished: 0 });
    expect(writingReading.trial).toEqual({ started: 0, finished: 0 });
    expect(told(writingReading).some((line) => line.startsWith("exam drafted"))).toBe(false);
    expect(told(writingReading).some((line) => line.startsWith("builder "))).toBe(false);
    expect(told(writingReading).some((line) => line.startsWith("comparisons "))).toBe(false);

    const compEvents: LogEvent[] = [
      { at: "2026-11-26T00:00:00.000Z", kind: "comparison.started", data: { session: "g-5" } },
      { at: "2026-11-26T00:01:00.000Z", kind: "solve.started", data: { solve: "s-1", comparison: "g-5" } },
      { at: "2026-11-26T00:02:00.000Z", kind: "solve.started", data: { solve: "s-2", comparison: "g-5" } },
      { at: "2026-11-26T00:03:00.000Z", kind: "solve.finished", data: { solve: "s-1", billed: 0.7 } },
      {
        at: "2026-11-26T00:04:00.000Z",
        kind: "referee.finding",
        data: { solve: "s-1", ruling: "check-defect", billed: 0.3 },
      },
      {
        at: "2026-11-26T00:05:00.000Z",
        kind: "comparison.reported",
        data: { session: "g-5", reading: "no-step" },
      },
    ];
    const compReading = readingOf(compEvents, 0, []);
    expect(compReading.comparisons).toEqual(["g-5"]);
    expect(compReading.solves).toEqual({ started: 2, finished: 1 });
    expect(compReading.rulings).toEqual({ "check-defect": 1 });
    expect(compReading.reported).toBe(1);
    expect(told(compReading)).toContain("comparisons g-5 (reported 1), solves 1/2, rulings check-defect 1");
    expect(told(compReading).some((line) => line.startsWith("sessions "))).toBe(false);
    expect(told(compReading).some((line) => line.startsWith("drafts proposed"))).toBe(false);
    expect(newsOf(compEvents, 0)).toEqual(["ruling check-defect on s-1", "g-5 reported no-step"]);

    const buildEvents: LogEvent[] = [
      { at: "2026-11-26T00:00:00.000Z", kind: "build.started", data: { session: "b-1" } },
      {
        at: "2026-11-26T00:01:00.000Z",
        kind: "build.call",
        data: { session: "b-1", tool: "check_harness", args: { focus: "env" }, isError: false, text: "" },
      },
      { at: "2026-11-26T00:02:00.000Z", kind: "solve.started", data: { solve: "prac-1" } },
      { at: "2026-11-26T00:03:00.000Z", kind: "solve.finished", data: { solve: "prac-1", billed: 0.4 } },
      {
        at: "2026-11-26T00:04:00.000Z",
        kind: "build.checkpoint",
        data: { session: "b-1", harness: "abcdef123456" },
      },
      { at: "2026-11-26T00:05:00.000Z", kind: "harness.promoted", data: { harness: "abcdef123456" } },
      { at: "2026-11-26T00:06:00.000Z", kind: "harness.reverted", data: { harness: "26cefa2d9999" } },
      {
        at: "2026-11-26T00:07:00.000Z",
        kind: "build.finished",
        data: { session: "b-1", ended: "finished", billed: 0.6 },
      },
      { at: "2026-11-26T00:08:00.000Z", kind: "campaign.ended", data: { ending: "finished" } },
    ];
    const buildReading = readingOf(buildEvents, 0, ["env"]);
    expect(buildReading.sessions).toEqual(["b-1"]);
    expect(buildReading.ended).toEqual(["finished"]);
    expect(buildReading.checkpoints).toBe(1);
    expect(buildReading.practice).toEqual({ started: 1, finished: 1 });
    expect(buildReading.promotions).toBe(1);
    expect(buildReading.reverts).toBe(1);
    expect(buildReading.campaignEnded).toEqual(["finished"]);
    expect(buildReading.calls).toEqual({ check_harness: 1 });
    expect(buildReading.mentions).toEqual({ env: 1 });
    expect(told(buildReading)).toContain("builder checkpoints 1, practice 1/1, promoted 1, reverted 1");
    expect(told(buildReading)).toContain("campaign ended finished");
    expect(newsOf(buildEvents, 0)).toEqual([
      "checkpoint abcdef12",
      "promoted abcdef12",
      "reverted to 26cefa2d",
      "b-1 ended finished",
      "campaign ended finished",
    ]);
  });

  it("composes a tools/eval/draft.ts prompt without seating a model or writing log events", () => {
    const tree = join(tmp, "tree");
    mkdirSync(tree, { recursive: true });
    execTextSync("git", ["-C", tree, "init", "-q"]);
    cpSync(join(ROOT, "tools"), join(tree, "tools"), { recursive: true });
    for (const entry of ["src", "node_modules", "package.json", "tsconfig.json"]) {
      symlinkSync(join(ROOT, entry), join(tree, entry));
    }
    const seed = join(tree, ".ana", "d2", "sim-draft-prompt");
    mkdirSync(seed, { recursive: true });
    writeFileSync(join(seed, "seed.json"), JSON.stringify({ from: "src", events: 1 }));
    const log = join(seed, "log.jsonl");
    append(log, "campaign.opened", {
      project: "p",
      prompt: "Statistical data analysis over multi-table datasets.",
      judged: false,
      seats: {
        builder: { model: "claude/claude-opus-5-5", effort: "medium" },
        examiner: { model: "claude/claude-opus-5-5", effort: "medium" },
        reviewer: { model: "openai-codex/gpt-6.1-sol", effort: "medium" },
      },
      solver: { model: "claude/claude-opus-5-5", effort: "medium" },
    });
    const out = execTextSync(process.execPath, [
      join(ROOT, ".claude/skills/try-before-launch/scripts/live-seat.ts"),
      "prompt",
      "--tree",
      tree,
      "--name",
      "sim-draft-prompt",
      "--model",
      "gpt-6.2-sol",
      "--effort",
      "high",
      "--",
      "tools/eval/draft.ts",
      "--session",
      "d-1",
    ]);
    expect(out).toContain("=== SYSTEM");
    expect(out).toContain('"const": "code"');
    expect(out).toContain("=== OPENING");
    expect(out).toContain("=== TOOL draft_exam");
    expect(out).toContain("=== SCHEMA draft_exam");
    expect(out).toContain('"criterion"');
    expect(read(log)).toHaveLength(1);
    const seat = join(tmp, "seat");
    const refused = spawnTextSync(process.execPath, [
      join(ROOT, ".claude/skills/try-before-launch/scripts/live-seat.ts"),
      "start",
      "--tree",
      tree,
      "--name",
      "sim-draft-prompt",
      "--out",
      seat,
      "--cap",
      "1",
      "--minutes",
      "1",
      "--model",
      "gpt-6.2-sol",
      "--effort",
      "high",
      "--",
      "tools/eval/draft.ts",
      "--examiner",
      "openai-codex/gpt-6.2-sol",
    ]);
    expect(refused.stderr).toContain("do not repeat seat flags");
    expect(existsSync(`${seat}.stopped`)).toBe(false);
    expect(read(log)).toHaveLength(1);
  });

  it("maps --model gpt-6.2-sol and --effort across seat commands, guards Codex auth, and lists non-Claude boundaries", () => {
    const die = (msg: string): never => {
      throw new Error(msg);
    };
    const seats = (model: string | null, effort: string | null, command: readonly string[]) =>
      prepareSeatCommand({ model, effort, command, die }).slice(command.length);
    expect(seats("gpt-6.2-sol", "high", ["tools/eval/draft.ts", "--session", "d-1"])).toEqual([
      "--examiner",
      "openai-codex/gpt-6.2-sol",
      "--examiner-effort",
      "high",
      "--reviewer",
      "openai-codex/gpt-6.2-sol",
      "--reviewer-effort",
      "high",
    ]);
    expect(seats("gpt", null, ["tools/eval/examine.ts", "--session", "x-1"])).toEqual([
      "--examiner",
      "openai-codex/gpt-6.2-sol",
      "--examiner-effort",
      "high",
    ]);
    expect(seats("astra", null, ["tools/eval/examine.ts", "--session", "x-1"])).toEqual([
      "--examiner",
      "openai-codex/gpt-6.3-astra",
      "--examiner-effort",
      "medium",
    ]);
    expect(seats("gpt-6.3-astra", "medium", ["tools/eval/examine.ts", "--session", "x-1"])).toEqual([
      "--examiner",
      "openai-codex/gpt-6.3-astra",
      "--examiner-effort",
      "medium",
    ]);
    expect(seats("gpt-6.2-astra", "medium", ["tools/eval/examine.ts", "--session", "x-1"])).toEqual([
      "--examiner",
      "openai-codex/gpt-6.2-astra",
      "--examiner-effort",
      "medium",
    ]);
    expect(seats("gpt-6.2-sol", "high", ["tools/campaign/session.ts", "--session", "b-1"])).toEqual([
      "--builder",
      "openai-codex/gpt-6.2-sol",
      "--builder-effort",
      "high",
      "--reviewer",
      "openai-codex/gpt-6.2-sol",
      "--reviewer-effort",
      "high",
    ]);
    expect(seats("gpt-6.2-sol", "high", ["tools/campaign/checkpoint.ts", "--id", "g-1"])).toEqual([
      "--reviewer",
      "openai-codex/gpt-6.2-sol",
      "--reviewer-effort",
      "high",
    ]);
    expect(seats("gpt-6.2-sol", "high", ["tools/campaign/harness-builder.ts"])).toEqual([
      "--builder",
      "openai-codex/gpt-6.2-sol",
      "--builder-effort",
      "high",
      "--examiner",
      "openai-codex/gpt-6.2-sol",
      "--examiner-effort",
      "high",
      "--reviewer",
      "openai-codex/gpt-6.2-sol",
      "--reviewer-effort",
      "high",
      "--solver",
      "openai-codex/gpt-6.2-sol",
      "--solver-effort",
      "high",
    ]);
    expect(() => seats("gpt-6.2-sol", "high", ["tools/other.ts"])).toThrow("seat harness-builder.ts");
    for (const [model, env, auth, refused] of [
      ["openai-codex/gpt-6.2-sol", {}, "expired", "Codex auth is expired"],
      ["openai-codex/gpt-6.3-astra", {}, "missing", "Codex auth is missing"],
      ["openai-codex/gpt-6.3-astra", {}, "ready", null],
      ["claude/claude-opus-5-5", { ANTHROPIC_API_KEY: "k" }, "missing", "need CLAUDE_CODE_OAUTH_TOKEN"],
      ["claude/claude-opus-5-5", { CLAUDE_CODE_OAUTH_TOKEN: "" }, "missing", "need CLAUDE_CODE_OAUTH_TOKEN"],
      ["claude/claude-opus-5-5", { CLAUDE_CODE_OAUTH_TOKEN: "t" }, "missing", null],
      ["claude-api/claude-opus-5-5", { CLAUDE_CODE_OAUTH_TOKEN: "t" }, "missing", "need ANTHROPIC_API_KEY"],
      ["claude-api/claude-opus-5-5", { ANTHROPIC_API_KEY: "k" }, "missing", null],
    ] as const) {
      const seated = () => requireLogins(["tools/eval/draft.ts", "--examiner", model], env, die, () => auth);
      if (refused === null) expect(seated).not.toThrow();
      else expect(seated).toThrow(refused);
    }

    const codexCamp = join(tmp, "camp-codex");
    mkdirSync(codexCamp, { recursive: true });
    const codexEvents: LogEvent[] = [
      {
        at: "2026-12-09T00:00:00Z",
        kind: "draft.started",
        data: { session: "d-1", model: "openai-codex/gpt-6.2-sol" },
      },
      { at: "2026-12-09T00:01:00Z", kind: "draft.turn", data: { session: "d-1", turn: 1 } },
      {
        at: "2026-12-09T00:01:30Z",
        kind: "draft.call",
        data: { session: "d-1", turn: 1, tool: "bash", isError: true, text: "err", ms: 40_000 },
      },
    ];
    const codexCatalog = forkCatalog(codexCamp, codexEvents, "all");
    expect(codexCatalog.sessions).toEqual([]);
    expect(codexCatalog.boundarySessions).toEqual([
      { seat: "draft", session: "d-1", model: "openai-codex/gpt-6.2-sol", turns: 1, errors: 1, slow: 1 },
    ]);
  });

  it("discovers pre-compaction smart forks, resolves aligned cuts, and diffs paired traces", () => {
    const camp = join(tmp, "camp-fork");
    mkdirSync(join(camp, CLAUDE_SESSIONS_DIR), { recursive: true });
    const sid = "11111111-2222-3333-4444-555555555555";
    const row = (type: string, uuid: string, extra: JsonObject = {}) =>
      JSON.stringify({ type, uuid, sessionId: sid, ...extra });
    const turn = (n: number, thought: string, tool: string) => [
      row("assistant", `a${String(n)}`, {
        message: {
          id: `m_${String(n)}`,
          model: "claude-opus-5-5",
          content: [
            { type: "thinking", thinking: thought },
            { type: "tool_use", id: `tu_${String(n)}`, name: `mcp__custom-tools__${tool}` },
          ],
        },
      }),
      row("user", `u${String(n)}`, {
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: `tu_${String(n)}`, content: "ok" }],
        },
      }),
    ];
    writeFileSync(
      join(camp, CLAUDE_SESSIONS_DIR, "x-1.jsonl"),
      `${[
        row("user", "u0", { message: { role: "user", content: "Open." } }),
        ...turn(1, "Checking harness before practice", "check_harness"),
        ...turn(2, "Running shell check", "bash"),
        row("system", "cx-1", { subtype: "compact_boundary" }),
        ...turn(3, "Ready to compare now", "compare"),
      ].join("\n")}\n`,
    );
    const events: LogEvent[] = [
      { at: "2026-12-08T00:00:00Z", kind: "exam.started", data: { session: "x-1", parent: "aaaa11112222" } },
      {
        at: "2026-12-08T00:01:00Z",
        kind: "exam.turn",
        data: { session: "x-1", turn: 1, usage: { cost: { total: 0.1 } } },
      },
      {
        at: "2026-12-08T00:01:05Z",
        kind: "exam.call",
        data: {
          session: "x-1",
          turn: 1,
          toolCallId: "tu_1",
          tool: "check_harness",
          isError: false,
          text: "ok",
          ms: 200,
        },
      },
      {
        at: "2026-12-08T00:02:00Z",
        kind: "exam.turn",
        data: { session: "x-1", turn: 2, usage: { cost: { total: 0.2 } } },
      },
      {
        at: "2026-12-08T00:02:45Z",
        kind: "exam.call",
        data: {
          session: "x-1",
          turn: 2,
          toolCallId: "tu_2",
          tool: "bash",
          isError: true,
          text: "FileNotFoundError: x",
          ms: 45_000,
        },
      },
      {
        at: "2026-12-08T00:03:00Z",
        kind: "campaign.move",
        data: { session: "x-1", harness: "bbbb33334444" },
      },
      {
        at: "2026-12-08T00:04:00Z",
        kind: "exam.turn",
        data: { session: "x-1", turn: 3, usage: { cost: { total: 0.15 } } },
      },
      {
        at: "2026-12-08T00:05:00Z",
        kind: "exam.call",
        data: {
          session: "x-1",
          turn: 3,
          toolCallId: "tu_3",
          tool: "compare",
          isError: false,
          text: "no-step",
          ms: 600_000,
        },
      },
      { at: "2026-12-08T00:06:00Z", kind: "exam.finished", data: { session: "x-1", ended: "finished" } },
    ];
    const builder: LogEvent[] = [{ at: "", kind: "build.started", data: { session: "b-1" } }];
    expect(forkCatalog(camp, builder).boundarySessions).toEqual([]);
    expect(() => resolveCutEvent(camp, builder, "b-1", 1)).toThrow("was not found");
    const catalog = forkCatalog(camp, events);
    expect(catalog.sessions).toEqual([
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

    const beforeTrace = traceReadingOf(camp, events, 0, "x-1");
    expect(beforeTrace.totalErrors).toBe(1);
    expect(beforeTrace.slowCalls).toHaveLength(1);
    expect(beforeTrace.slowCalls[0]?.tool).toBe("bash");
    expect(beforeTrace.billed).toBeCloseTo(0.45, 6);
    expect(beforeTrace.rows[0]?.thinking).toContain("Checking harness");
    const midSession = traceReadingOf(camp, events, 3, "x-1");
    expect(midSession.rows[0]?.thinking).toContain("Running shell check");
    expect(midSession.rows[1]?.thinking).toContain("Ready to compare now");
    const afterEvents: LogEvent[] = events.map((e, i) =>
      i === 4 ? { ...e, data: { ...e.data, tool: "read_trace", isError: false, ms: 120 } } : e,
    );
    const diff = formatTraceDiff("before", beforeTrace, "after", traceReadingOf(camp, afterEvents, 0, "x-1"));
    expect(diff.join("\n")).toContain("first turn with other tools: post-cut turn +2");
  });

  it("auto-forwards --cap, guards locked solver mismatches, and extracts Codex fork metadata and trace artifact summaries", () => {
    const die = (msg: string): never => {
      throw new Error(msg);
    };
    const hhmmEvents: LogEvent[] = [
      {
        at: "2026-12-11T00:00:00Z",
        kind: "campaign.setting",
        data: { solver: { model: "openai-codex/gpt-6.2-sol", effort: "medium" } },
      },
      {
        at: "2026-12-11T00:01:00Z",
        kind: "draft.started",
        data: { session: "d-1", model: "openai-codex/gpt-6.2-sol" },
      },
      { at: "2026-12-11T00:01:10Z", kind: "draft.turn", data: { session: "d-1", turn: 1 } },
      {
        at: "2026-12-11T00:01:20Z",
        kind: "draft.call",
        data: {
          session: "d-1",
          turn: 1,
          tool: "draft_exam",
          args: { evaluator_language: "python", checks: [{ id: "c1" }] },
          isError: false,
          text: "The draft does not stand. 1 fault:\n- rule R1 has 0 checks\n[Turn 1 of 80]",
        },
      },
      {
        at: "2026-12-11T00:02:00Z",
        kind: "referee.call",
        data: { reader: "draft-d-1-1", turn: 1, tool: "verify_dir", isError: false, text: "probe 1 ok" },
      },
      {
        at: "2026-12-11T00:02:30Z",
        kind: "referee.draft",
        data: { session: "d-1", pass: 1, verdict: "sound" },
      },
      {
        at: "2026-12-11T00:02:45Z",
        kind: "exam.drafted",
        data: { session: "d-1", draft: { evaluatorLanguage: "python", checks: [{ id: "c1" }] } },
      },
      { at: "2026-12-11T00:03:00Z", kind: "contract.frozen", data: { contract: "c-1" } },
      {
        at: "2026-12-11T00:04:00Z",
        kind: "build.started",
        data: { session: "b-1", model: "openai-codex/gpt-6.2-sol" },
      },
      { at: "2026-12-11T00:04:10Z", kind: "build.turn", data: { session: "b-1", turn: 1 } },
      {
        at: "2026-12-11T00:04:15Z",
        kind: "build.call",
        data: {
          session: "b-1",
          turn: 1,
          tool: "check_harness",
          isError: false,
          text: "The harness opens.\nHooks: before_submit.\n[Session: turn 1]",
        },
      },
      { at: "2026-12-11T00:04:20Z", kind: "solve.started", data: { solve: "p-1" } },
      {
        at: "2026-12-11T00:04:30Z",
        kind: "solve.finished",
        data: { solve: "p-1", ending: { outcome: "pass" } },
      },
      {
        at: "2026-12-11T00:04:40Z",
        kind: "harness.version",
        data: { session: "b-1", version: "deadbeef12345678" },
      },
      { at: "2026-12-11T00:04:50Z", kind: "build.finished", data: { session: "b-1", ended: "finished" } },
      { at: "2026-12-11T00:05:00Z", kind: "comparison.started", data: { session: "g-1" } },
      { at: "2026-12-11T00:05:10Z", kind: "solve.started", data: { solve: "c-1", comparison: "g-1" } },
      {
        at: "2026-12-11T00:05:20Z",
        kind: "solve.finished",
        data: { solve: "c-1", ending: { outcome: "fail" } },
      },
    ];

    expect(lockedSolverOf(hhmmEvents)).toEqual({ model: "openai-codex/gpt-6.2-sol", effort: "medium" });
    expect(() =>
      prepareSeatCommand({
        model: "gpt-6.2-sol",
        effort: "high",
        cap: 10,
        command: ["tools/campaign/session.ts", "--session", "b-1"],
        events: hhmmEvents,
        die,
      }),
    ).toThrow("pass --effort hhhm");
    expect(() =>
      prepareSeatCommand({
        model: "opus",
        effort: "medium",
        cap: 10,
        command: ["tools/campaign/checkpoint.ts", "--id", "g-1"],
        events: hhmmEvents,
        die,
      }),
    ).toThrow("conflicting with --model opus");
    expect(
      prepareSeatCommand({
        model: "gpt-6.2-sol",
        effort: "hhhm",
        cap: 10,
        command: ["tools/campaign/session.ts", "--session", "b-1"],
        events: hhmmEvents,
        die,
      }),
    ).toEqual([
      "tools/campaign/session.ts",
      "--session",
      "b-1",
      "--cap",
      "10",
      "--builder",
      "openai-codex/gpt-6.2-sol",
      "--builder-effort",
      "high",
      "--reviewer",
      "openai-codex/gpt-6.2-sol",
      "--reviewer-effort",
      "high",
    ]);
    const legacyAstraSeed: LogEvent[] = [
      {
        at: "2026-12-09T09:59:00Z",
        kind: "campaign.setting",
        data: { solver: { model: "openai-codex/gpt-6.2-astra", effort: "medium" } },
      },
    ];
    expect(
      prepareSeatCommand({
        model: "gpt-6.2-astra",
        effort: null,
        cap: 10,
        command: ["tools/campaign/harness-builder.ts"],
        events: legacyAstraSeed,
        die,
      }),
    ).toEqual([
      "tools/campaign/harness-builder.ts",
      "--builder",
      "openai-codex/gpt-6.2-astra",
      "--builder-effort",
      "high",
      "--examiner",
      "openai-codex/gpt-6.2-astra",
      "--examiner-effort",
      "high",
      "--reviewer",
      "openai-codex/gpt-6.2-astra",
      "--reviewer-effort",
      "medium",
      "--solver",
      "openai-codex/gpt-6.2-astra",
      "--solver-effort",
      "medium",
    ]);
    expect(
      prepareSeatCommand({
        model: "openai-codex/gpt-6.2-astra",
        effort: null,
        cap: 10,
        command: ["tools/campaign/harness-builder.ts"],
        events: [],
        die,
      }),
    ).toEqual([
      "tools/campaign/harness-builder.ts",
      "--builder",
      "openai-codex/gpt-6.2-astra",
      "--builder-effort",
      "high",
      "--examiner",
      "openai-codex/gpt-6.2-astra",
      "--examiner-effort",
      "high",
      "--reviewer",
      "openai-codex/gpt-6.2-astra",
      "--reviewer-effort",
      "high",
      "--solver",
      "openai-codex/gpt-6.2-astra",
      "--solver-effort",
      "high",
    ]);
    expect(
      prepareSeatCommand({
        model: "gpt-6.2-sol",
        effort: "hhhm",
        cap: 10,
        command: ["tools/campaign/session.ts", "--session", "b-1", "--cap", "6"],
        events: hhmmEvents,
        die,
      }).filter((part) => part === "--cap"),
    ).toHaveLength(1);
    expect(
      prepareSeatCommand({
        model: "gpt-6.2-sol",
        effort: "high",
        cap: 10,
        command: ["tools/eval/draft.ts", "--session", "d-1"],
        events: hhmmEvents,
        die,
      }),
    ).not.toContain("--cap");
    expect(seatedSolver(["tools/eval/draft.ts"], hhmmEvents)).toBe("openai-codex/gpt-6.2-sol");
    expect(seatedSolver(["tools/eval/examine.ts"], hhmmEvents)).toBeNull();

    const codexDir = join(tmp, "camp-codex-rich");
    mkdirSync(codexDir, { recursive: true });
    const cat = forkCatalog(codexDir, hhmmEvents, "all");
    expect(cat.lockedSolver).toEqual({ model: "openai-codex/gpt-6.2-sol", effort: "medium" });
    expect(cat.examShape).toBe("plain-workspace, python, 1 check");
    expect(cat.comparisons).toEqual(["g-1"]);

    const trace = traceReadingOf(codexDir, hhmmEvents, 0, null);
    expect(trace.rows[0]?.tools[0]?.note).toBe("The draft does not stand. 1 fault: | - rule R1 has 0 checks");
    expect(trace.rows[1]?.tools[0]?.note).toBe("The harness opens. | Hooks: before_submit.");
    expect(artifactSummary(hhmmEvents, 0, null)).toEqual([
      "artifacts (draft): plain-workspace, python, 1 check; verify_dir 1/1 ok; audits sound 1; frozen 1",
      "artifacts (build): 1 harness version (latest deadbeef); solves pass 1, fail 1",
    ]);
    expect(artifactSummary(hhmmEvents, 0, "d-1")).toEqual([
      "artifacts (draft): plain-workspace, python, 1 check; verify_dir 1/1 ok; audits sound 1",
    ]);
    expect(artifactSummary(hhmmEvents, 0, "b-1")).toEqual([
      "artifacts (build): 1 harness version (latest deadbeef); solves pass 1",
    ]);
    expect(newsOf(hhmmEvents, 0)).toContain("harness deadbeef");
  });

  it("renders blinded actor packets with wall-safe home snapshots and rejects removed pairs verb", () => {
    const tree = join(tmp, "actor-tree");
    mkdirSync(tree, { recursive: true });
    execTextSync("git", ["-C", tree, "init", "-q"]);
    cpSync(join(ROOT, "tools"), join(tree, "tools"), { recursive: true });
    for (const entry of ["src", "node_modules", "package.json", "tsconfig.json"]) {
      symlinkSync(join(ROOT, entry), join(tree, entry));
    }

    const draftSeed = join(tree, ".ana", "d2", "sim-actor-draft");
    const sampleSeeds = join(tmp, "sample-seeds");
    mkdirSync(join(draftSeed, "examiner-home", "node_modules", "pkg"), { recursive: true });
    mkdirSync(sampleSeeds, { recursive: true });
    writeFileSync(join(draftSeed, "examiner-home", "notes.md"), "draft notes\n");
    writeFileSync(join(draftSeed, "examiner-home", ".env"), "SECRET=1\n");
    writeFileSync(join(draftSeed, "examiner-home", "node_modules", "pkg", "index.js"), "x\n");
    writeFileSync(join(sampleSeeds, "case-a.csv"), "a,b\n1,2\n");
    writeFileSync(join(sampleSeeds, ".env.local"), "SECRET=2\n");
    writeFileSync(join(draftSeed, "seed.json"), JSON.stringify({ from: "src", events: 1 }));
    const draftLog = join(draftSeed, "log.jsonl");
    append(draftLog, "campaign.opened", {
      project: "p",
      prompt: "Statistical diagnostics over multi-table datasets.",
      seedDir: sampleSeeds,
      judged: false,
      seats: {
        builder: { model: "claude/claude-opus-5-5", effort: "medium" },
        examiner: { model: "claude/claude-opus-5-5", effort: "medium" },
        reviewer: { model: "openai-codex/gpt-6.2-sol", effort: "medium" },
      },
      solver: { model: "claude/claude-opus-5-5", effort: "medium" },
    });
    const draftPacket = execTextSync(process.execPath, [
      join(ROOT, ".claude/skills/try-before-launch/scripts/live-seat.ts"),
      "actor",
      "--tree",
      tree,
      "--name",
      "sim-actor-draft",
      "--model",
      "gpt-6.2-sol",
      "--effort",
      "high",
      "--",
      "tools/eval/draft.ts",
      "--session",
      "d-1",
    ]);
    expect(draftPacket).toContain("=== ACTOR SIMULATION BRIEF");
    expect(draftPacket).toContain("=== HOME SNAPSHOT");
    expect(draftPacket).toContain("$HOME (examiner-home/):");
    expect(draftPacket).toContain("notes.md");
    expect(draftPacket).toContain("seeds/:");
    expect(draftPacket).toContain("case-a.csv");
    expect(draftPacket).not.toContain(".env");
    expect(draftPacket).not.toContain("node_modules");
    expect(draftPacket).toContain("=== TOOL draft_exam");
    expect(draftPacket).toContain("from_file");
    expect(draftPacket).toContain("=== TOOL bash");
    expect(draftPacket).toContain("=== TOOL read");
    expect(draftPacket).toContain("=== TOOL write");
    expect(draftPacket).toContain("=== TOOL finish");
    expect(read(draftLog)).toHaveLength(1);

    const buildSeed = join(tree, ".ana", "d2", "sim-actor-build");
    const tasks = fixtureTasks(2);
    const baseDraft = fixtureDraft(tasks, 2);
    const buildDraft = {
      ...baseDraft,
      tasks: [
        {
          family: "fixture",
          publicInput: { base: 2, label: "VISIBLE_PRACTICE_TASK" },
          hidden: "SECRET_RELEASED_HIDDEN",
        },
        {
          family: "fixture",
          publicInput: { base: 3, label: "SECRET_HELD_PROMPT" },
          hidden: "SECRET_HELD_HIDDEN",
        },
      ],
    };
    layOutDraft(buildSeed, buildDraft);
    const staged = stageExam(buildSeed, buildDraft);
    const pack = readPack(staged.bundle);
    const buildLog = join(buildSeed, "log.jsonl");
    writeFileSync(join(buildSeed, "seed.json"), JSON.stringify({ from: "src", events: 2 }));
    append(buildLog, "campaign.opened", { ...read(draftLog)[0]?.data, budget: { dollars: 99, reserve: 2 } });
    const [pubTask, heldTask] = pack.tasks;
    if (pubTask === undefined || heldTask === undefined) throw new Error("expected 2 staged tasks");
    const pubVer = taskVersion(packageOf(staged.checks, pubTask));
    const heldVer = taskVersion(packageOf(staged.checks, heldTask));
    append(buildLog, "task.proposed", {
      session: "x-1",
      taskId: pubTask.taskId,
      task: { ...pubTask },
      version: pubVer,
    });
    append(buildLog, "task.gate", { session: "x-1", version: pubVer, gate: 1, outcome: "passed" });
    append(buildLog, "task.state", { version: pubVer, state: "released" });
    append(buildLog, "task.proposed", {
      session: "x-1",
      taskId: heldTask.taskId,
      task: { ...heldTask },
      version: heldVer,
    });
    append(buildLog, "task.gate", { session: "x-1", version: heldVer, gate: 1, outcome: "passed" });
    append(buildLog, "referee.practice", { to: "examiner", message: "Check competing units." });
    append(buildLog, "referee.practice", { to: "builder", message: "Check the importer." });
    append(buildLog, "campaign.word", { word: "budget", dollars: 10 });
    const beforeBuild = read(buildLog).length;

    const examPacket = execTextSync(process.execPath, [
      join(ROOT, ".claude/skills/try-before-launch/scripts/live-seat.ts"),
      "actor",
      "--tree",
      tree,
      "--name",
      "sim-actor-build",
      "--model",
      "gpt-6.2-sol",
      "--effort",
      "high",
      "--",
      "tools/eval/examine.ts",
      "--session",
      "x-2",
    ]);
    expect(examPacket).toContain("=== HOME SNAPSHOT");
    expect(examPacket).toContain("metrics.json");
    expect(examPacket).toContain("Practice Auditor (optional):\nCheck competing units.");
    expect(examPacket).not.toContain("Check the importer.");
    expect(examPacket).toContain("reviews.json");
    expect(examPacket).toContain("=== TOOL update_taskset");
    expect(examPacket).toContain("=== TOOL bash");
    expect(examPacket).toContain("=== TOOL finish");
    expect(existsSync(join(buildSeed, "examiner-home"))).toBe(false);
    expect(read(buildLog)).toHaveLength(beforeBuild);

    const buildPacket = execTextSync(process.execPath, [
      join(ROOT, ".claude/skills/try-before-launch/scripts/live-seat.ts"),
      "actor",
      "--tree",
      tree,
      "--name",
      "sim-actor-build",
      "--",
      "tools/campaign/session.ts",
      "--session",
      "b-1",
      "--practice-solves",
      "7",
      "--cap",
      "10",
      "--reserve",
      "3",
    ]);
    expect(buildPacket).toContain("This session has 3 practice solves");
    expect(buildPacket).toContain("3 practice solves left");
    expect(buildPacket).not.toContain("Check competing units.");
    expect(buildPacket).toContain("=== ACTOR SIMULATION BRIEF");
    expect(buildPacket).toContain("=== HOME SNAPSHOT");
    expect(buildPacket).toContain("harness inventory:");
    expect(buildPacket).toContain("kept/:");
    expect(buildPacket).toContain("shared/practice/: 1 released task");
    expect(buildPacket).toContain("VISIBLE_PRACTICE_TASK");
    expect(buildPacket).not.toContain("outside your wall");
    expect(buildPacket).not.toContain("SECRET_RELEASED_HIDDEN");
    expect(buildPacket).not.toContain("SECRET_HELD_PROMPT");
    expect(buildPacket).not.toContain("SECRET_HELD_HIDDEN");
    expect(buildPacket).not.toContain("ex-002");
    expect(read(buildLog)).toHaveLength(beforeBuild);

    const campaignPacket = execTextSync(process.execPath, [
      join(ROOT, ".claude/skills/try-before-launch/scripts/live-seat.ts"),
      "actor",
      "--tree",
      tree,
      "--name",
      "sim-actor-build",
      "--",
      "tools/campaign/harness-builder.ts",
      "--project",
      "p",
      "--budget",
      "60",
      "--reserve",
      "3",
      "--moves",
      "1",
    ]);
    expect(campaignPacket).toContain("This session has up to 3 practice solves");
    expect(campaignPacket).toContain("$10.00 campaign budget left");
    expect(campaignPacket).toContain("Practice Auditor (optional):\nCheck the importer.");
    expect(campaignPacket).not.toContain("Check competing units.");
    expect(read(buildLog)).toHaveLength(beforeBuild);

    const removedPairs = spawnTextSync(process.execPath, [
      join(ROOT, ".claude/skills/try-before-launch/scripts/live-seat.ts"),
      "pairs",
      "a,b",
    ]);
    expect(removedPairs.status).not.toBe(0);
    expect(removedPairs.stderr).toContain("debrief, prompt or actor, not pairs");
  });

  it("runs trace-replay debriefs across seats, comparisons, crashes, aliases, and CLI guards without mutating logs", async () => {
    const camp = join(tmp, "debrief-hb");
    mkdirSync(camp, { recursive: true });
    const hbLog = join(camp, "log.jsonl");
    append(hbLog, "build.started", { session: "b-1", model: "claude/claude-opus-5-5" });
    append(hbLog, "build.turn", { session: "b-1", turn: 1, text: "Checked practice." });
    append(hbLog, "build.call", {
      session: "b-1",
      turn: 1,
      tool: "steer",
      isError: false,
      text: "New evidence.",
    });
    append(hbLog, "build.call", {
      session: "b-1",
      turn: 1,
      tool: "compare",
      isError: false,
      ms: 200200,
      text: "No budget for this comparison.",
    });
    append(hbLog, "exam.started", { session: "x-1", model: "claude/claude-opus-5-5" });
    append(hbLog, "comparison.started", { session: "g-1" });
    append(hbLog, "exam.turn", { session: "x-1", turn: 1, text: "Separate session." });
    append(hbLog, "exam.call", {
      session: "x-1",
      turn: 1,
      tool: "update_taskset",
      isError: false,
      text: "Private evidence.",
    });
    const hbDry = await runDebrief({
      log: hbLog,
      from: 0,
      command: ["tools/campaign/harness-builder.ts", "--moves", "1"],
      target: "Check builder prefers build seat",
      stopped: "ended by itself",
      dryRun: true,
    });
    expect([hbDry.seat.seat, hbDry.seat.session]).toEqual(["build", "b-1"]);
    expect(hbDry.prompt.opening).toContain("steer (host update), compare[200.2s]");
    expect(hbDry.prompt.opening).toContain("-> compare: No budget for this comparison.");
    expect(hbDry.prompt.opening).not.toContain("Private evidence.");
    expect(traceReadingOf(camp, read(hbLog), 0, "b-1").slowCalls).toEqual([]);
    expect(traceReadingOf(camp, read(hbLog), 0, "x-1").rows[0]?.tools[0]?.note).toBe("Private evidence.");
    await expect(
      runDebrief({
        log: hbLog,
        from: 4,
        sessionFilter: "b-1",
        target: "Missing",
        stopped: "ended",
        dryRun: true,
      }),
    ).rejects.toThrow("has no events after event 4");

    const compCamp = join(tmp, "debrief-comp");
    mkdirSync(compCamp, { recursive: true });
    const compLog = join(compCamp, "log.jsonl");
    append(compLog, "build.started", { session: "b-0", model: "claude/claude-opus-5-5" });
    append(compLog, "comparison.started", { session: "g-1", test: "wilcoxon" });
    append(compLog, "solve.started", { solve: "s-1", comparison: "g-1" });
    append(compLog, "solve.turn", { solve: "s-1", turn: 1, text: "Solved task via CLI." });
    append(compLog, "solve.call", {
      solve: "s-1",
      turn: 1,
      tool: "bash",
      isError: false,
      text: "ok",
      ms: 400,
    });
    append(compLog, "solve.finished", { solve: "s-1", ending: { outcome: "pass" } });
    append(compLog, "comparison.reported", {
      session: "g-1",
      reading: "no-step",
      screened: true,
      scored: { wins: 2, losses: 2, ties: 4, p: 0.6875 },
      noise: { judging: "omitted" },
    });
    append(compLog, "comparison.started", { session: "g-2" });
    append(compLog, "solve.started", { solve: "s-2", comparison: "g-2" });
    append(compLog, "solve.turn", { solve: "s-2", turn: 1, text: "Solved second comparison." });
    append(compLog, "solve.call", {
      solve: "s-2",
      turn: 1,
      tool: "bash",
      isError: false,
      text: "ok",
      ms: 400,
    });
    append(compLog, "solve.finished", { solve: "s-2", ending: { outcome: "pass" } });
    await expect(
      runDebrief({
        log: compLog,
        from: 0,
        sessionFilter: "g-1",
        command: ["tools/campaign/checkpoint.ts", "--builder", "claude/claude-opus-5-5"],
        target: "Refuse builder fallback on comparison",
        stopped: "ended by itself",
        dryRun: true,
      }),
    ).rejects.toThrow("could not infer debrief model");
    const compDry = await runDebrief({
      log: compLog,
      from: 0,
      sessionFilter: "g-1",
      command: ["tools/campaign/checkpoint.ts", "--reviewer", "claude/claude-opus-5-5"],
      target: "Verify comparison runs cleanly",
      stopped: "ended by itself",
      summaryLines: () => ["CAMPAIGN-WIDE-SENTINEL"],
      dryRun: true,
    });
    expect(compDry.seat.seat).toBe("comparison");
    expect(compDry.prompt.opening).toContain(
      "Host comparison g-1: no-step 2-2-4 p=0.6875 (screened after stage 1, A/A judging omitted, test=wilcoxon)",
    );
    expect(compDry.prompt.opening).toContain("s-1 T1: bash");
    expect(compDry.prompt.opening).toContain("Solved task via CLI.");
    expect(compDry.prompt.opening).not.toContain("s-2");
    expect(compDry.prompt.opening).not.toContain("Solved second comparison.");
    expect(compDry.prompt.opening).not.toContain("CAMPAIGN-WIDE-SENTINEL");

    const postStartDry = await runDebrief({
      log: compLog,
      from: 2,
      sessionFilter: "g-1",
      command: ["tools/campaign/checkpoint.ts", "--reviewer", "claude/claude-opus-5-5"],
      target: "Cut mid-comparison",
      stopped: "ended by itself",
      dryRun: true,
    });
    expect([postStartDry.seat.seat, postStartDry.seat.session]).toEqual(["comparison", "g-1"]);
    expect(postStartDry.prompt.opening).toContain("s-1 T1: bash");

    await expect(
      runDebrief({
        log: compLog,
        from: 0,
        sessionFilter: "s-1",
        command: ["tools/campaign/harness-builder.ts", "--builder", "claude/claude-opus-5-5"],
        target: "Refuse builder fallback on direct solve id",
        stopped: "ended by itself",
        dryRun: true,
      }),
    ).rejects.toThrow("could not infer debrief model");

    const codexCamp = join(tmp, "debrief-codex");
    mkdirSync(codexCamp, { recursive: true });
    const codexLog = join(codexCamp, "log.jsonl");
    append(codexLog, "draft.started", { session: "d-1", model: "openai-codex/gpt-6.2-sol" });
    for (let t = 1; t <= 45; t += 1) {
      append(codexLog, "draft.turn", {
        session: "d-1",
        turn: t,
        text: `Turn ${String(t)} reasoning ${"x".repeat(400)}`,
      });
      append(codexLog, "draft.call", {
        session: "d-1",
        turn: t,
        tool: t === 45 ? "draft_exam" : "compare",
        isError: t === 45,
        text: t === 45 ? "error: missing rule check" : "ok",
        ms: t === 45 ? 35_000 : 600_000,
      });
    }
    const codexEvents = read(codexLog);
    const outPath = join(tmp, "nested", "codex.debrief.md");
    const ran = await runDebrief({
      log: codexLog,
      from: 0,
      target: "Check python draft quality",
      stopped: "ended by itself",
      outPath,
      runModel: async (call) => {
        expect(call.opening).toContain("draft_exam[ERR 35.0s]");
        expect(call.opening).not.toContain("compare[600.0s]");
        expect(call.opening).toContain("Turn 45 reasoning");
        return { text: "1. Draft aligned.", billed: 0.12, crash: null };
      },
    });
    expect(ran.crash).toBeNull();
    expect(readFileSync(outPath, "utf8")).toContain("1. Draft aligned.");

    const crashOut = join(tmp, "crash-debrief.md");
    const crashRan = await runDebrief({
      log: codexLog,
      from: 0,
      target: "Check crash note",
      stopped: "ended by itself",
      outPath: crashOut,
      runModel: async () => ({ text: "", billed: 0, crash: "debrief timed out after 180s" }),
    });
    expect(crashRan.crash).toBe("debrief timed out after 180s");
    expect(readFileSync(crashOut, "utf8")).toContain("debrief timed out after 180s");

    await expect(
      runDebrief({ log: codexLog, from: 0, target: "   ", stopped: "ended", dryRun: true }),
    ).rejects.toThrow("non-empty");
    await expect(
      runDebrief({
        log: codexLog,
        from: 0,
        target: "Guard",
        stopped: "ended",
        modelOverride: "opus,gpt",
        dryRun: true,
      }),
    ).rejects.toThrow("one model");
    await expect(
      runDebrief({
        log: codexLog,
        from: 0,
        target: "Guard",
        stopped: "ended",
        modelOverride: "toString",
        dryRun: true,
      }),
    ).rejects.toThrow("--model takes");
    const astraDry = await runDebrief({
      log: codexLog,
      from: 0,
      target: "Check astra alias",
      stopped: "ended",
      modelOverride: "gpt-6.2-astra",
      dryRun: true,
    });
    expect(astraDry.seat.model).toBe("openai-codex/gpt-6.2-astra");

    const seatTree = join(tmp, "debrief-cli-tree");
    const seatCamp = join(seatTree, ".ana", "d2", "sim-debrief-cli");
    mkdirSync(seatCamp, { recursive: true });
    cpSync(codexLog, join(seatCamp, "log.jsonl"));
    const seatPrefix = join(tmp, "sim-debrief-seat");
    writeFileSync(
      `${seatPrefix}.json`,
      JSON.stringify({
        tree: seatTree,
        name: "sim-debrief-cli",
        commit: "abc123456",
        command: ["tools/eval/draft.ts", "--examiner", "openai-codex/gpt-6.2-sol"],
        from: 0,
        pid: null,
        wrapper: null,
        debriefTarget: "Saved target from start --debrief",
      }),
    );
    const cliDry = execTextSync(process.execPath, [
      join(ROOT, ".claude/skills/try-before-launch/scripts/live-seat.ts"),
      "debrief",
      "--seat",
      seatPrefix,
      "--dry-run",
    ]);
    expect(cliDry).toContain(
      "debrief dry-run: seat draft (d-1), model openai-codex/gpt-6.2-sol, effort medium",
    );
    expect(cliDry).toContain("Saved target from start --debrief");
    expect(existsSync(`${seatPrefix}.debrief.md`)).toBe(false);
    expect(read(join(seatCamp, "log.jsonl"))).toHaveLength(codexEvents.length);

    const conflict = spawnTextSync(process.execPath, [
      join(ROOT, ".claude/skills/try-before-launch/scripts/live-seat.ts"),
      "debrief",
      "--seat",
      seatPrefix,
      "--log",
      codexLog,
      "--dry-run",
    ]);
    expect(conflict.status).not.toBe(0);
    expect(conflict.stderr).toContain("name a seat, or a log and an event, not both");

    const badStartFlag = spawnTextSync(process.execPath, [
      join(ROOT, ".claude/skills/try-before-launch/scripts/live-seat.ts"),
      "start",
      "--tree",
      seatTree,
      "--name",
      "sim-debrief-cli",
      "--out",
      join(tmp, "bad-start"),
      "--cap",
      "1",
      "--minutes",
      "1",
      "--target",
      "wrong flag",
      "--",
      "tools/eval/draft.ts",
    ]);
    expect(badStartFlag.status).not.toBe(0);
    expect(badStartFlag.stderr).toContain("start takes --debrief");
  });
});
