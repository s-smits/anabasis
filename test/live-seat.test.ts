import { afterAll, describe, expect, it } from "bun:test";
import { newsOf, readingOf, told } from "#skills/system-path-simulation/scripts/live-seat.ts";
import {
  lockedSolverOf,
  prepareSeatCommand,
  requireCodexReady,
} from "#skills/system-path-simulation/scripts/seat-tools.ts";
import {
  artifactSummary,
  forkCatalog,
  formatTraceDiff,
  resolveCutEvent,
  traceReadingOf,
} from "#skills/system-path-simulation/scripts/trace-forks.ts";
import { CLAUDE_SESSIONS_DIR } from "../src/agent/backends/claude-transcript.ts";
import { append, type LogEvent, read } from "../src/kernel/log.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { execTextSync, spawnTextSync } from "./helpers/bun-spawn-sync.ts";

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
      join(ROOT, ".claude/skills/system-path-simulation/scripts/live-seat.ts"),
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
      join(ROOT, ".claude/skills/system-path-simulation/scripts/live-seat.ts"),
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
    expect(() =>
      requireCodexReady(
        ["tools/eval/draft.ts", "--examiner", "openai-codex/gpt-6.2-sol"],
        die,
        () => "expired",
      ),
    ).toThrow("Codex auth is expired");
    expect(() =>
      requireCodexReady(
        ["tools/eval/draft.ts", "--examiner", "claude/claude-opus-5-5"],
        die,
        () => "missing",
      ),
    ).not.toThrow();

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
      join(camp, CLAUDE_SESSIONS_DIR, "b-1.jsonl"),
      `${[
        row("user", "u0", { message: { role: "user", content: "Open." } }),
        ...turn(1, "Checking harness before practice", "check_harness"),
        ...turn(2, "Running shell check", "bash"),
        row("system", "cb-1", { subtype: "compact_boundary" }),
        ...turn(3, "Ready to compare now", "compare"),
      ].join("\n")}\n`,
    );
    const events: LogEvent[] = [
      { at: "2026-12-08T00:00:00Z", kind: "build.started", data: { session: "b-1", parent: "aaaa11112222" } },
      {
        at: "2026-12-08T00:01:00Z",
        kind: "build.turn",
        data: { session: "b-1", turn: 1, usage: { cost: { total: 0.1 } } },
      },
      {
        at: "2026-12-08T00:01:05Z",
        kind: "build.call",
        data: { session: "b-1", turn: 1, tool: "check_harness", isError: false, text: "ok", ms: 200 },
      },
      {
        at: "2026-12-08T00:02:00Z",
        kind: "build.turn",
        data: { session: "b-1", turn: 2, usage: { cost: { total: 0.2 } } },
      },
      {
        at: "2026-12-08T00:02:45Z",
        kind: "build.call",
        data: {
          session: "b-1",
          turn: 2,
          tool: "bash",
          isError: true,
          text: "FileNotFoundError: x",
          ms: 45_000,
        },
      },
      {
        at: "2026-12-08T00:03:00Z",
        kind: "build.checkpoint",
        data: { session: "b-1", harness: "bbbb33334444" },
      },
      {
        at: "2026-12-08T00:04:00Z",
        kind: "build.turn",
        data: { session: "b-1", turn: 3, usage: { cost: { total: 0.15 } } },
      },
      {
        at: "2026-12-08T00:05:00Z",
        kind: "build.call",
        data: { session: "b-1", turn: 3, tool: "compare", isError: false, text: "no-step", ms: 600_000 },
      },
      { at: "2026-12-08T00:06:00Z", kind: "build.finished", data: { session: "b-1", ended: "finished" } },
    ];
    const catalog = forkCatalog(camp, events, "build");
    expect(catalog.sessions).toEqual([
      {
        seat: "build",
        session: "b-1",
        root: "b-1",
        turns: 3,
        forkable: 3,
        errors: 1,
        slow: 1,
        compactions: [2],
        preCompactionUnlockable: 2,
      },
    ]);
    const cut = resolveCutEvent(camp, events, "b-1", 2);
    expect(cut).toMatchObject({
      seat: "build",
      cutEvents: 6,
      preCompaction: true,
    });
    expect(resolveCutEvent(camp, events, "b-1", 3).cutEvents).toBe(8);

    const beforeTrace = traceReadingOf(camp, events, 0, "b-1");
    expect(beforeTrace.totalErrors).toBe(1);
    expect(beforeTrace.slowCalls).toHaveLength(1);
    expect(beforeTrace.slowCalls[0]?.tool).toBe("bash");
    expect(beforeTrace.billed).toBeCloseTo(0.45, 6);
    expect(beforeTrace.rows[0]?.thinking).toContain("Checking harness");
    const midSession = traceReadingOf(camp, events, 3, "b-1");
    expect(midSession.rows[0]?.thinking).toContain("Running shell check");
    expect(midSession.rows[1]?.thinking).toContain("Ready to compare now");
    const afterEvents: LogEvent[] = events.map((e, i) =>
      i === 4 ? { ...e, data: { ...e.data, tool: "read_trace", isError: false, ms: 120 } } : e,
    );
    const diff = formatTraceDiff("before", beforeTrace, "after", traceReadingOf(camp, afterEvents, 0, "b-1"));
    expect(diff.join("\n")).toContain("first divergence: post-cut turn +2");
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
});
