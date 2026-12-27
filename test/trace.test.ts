import { afterAll, describe, expect, it } from "bun:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { append, read } from "../src/kernel/log.ts";
import {
  callList,
  callText,
  closingOf,
  comparisonToolErrors,
  cutSessions,
  failedCallPreviews,
  isHighToolErrorRate,
  modelService,
  requestedModels,
  traceOf,
  tracesIn,
  unfinished,
} from "../src/kernel/trace.ts";
import { unpricedCompactions } from "../tools/wri/folds.ts";
import { mkdtempSync, rmSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { CLAUDE_NATIVE_TOOL } from "../src/agent/backends/claude.ts";
import { traceSink } from "../src/agent/session.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
import { conditionOf } from "./helpers/logged-round.ts";

const home = mkdtempSync(join(tmpdir(), "ana-trace-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("a trace", () => {
  it("recovers completed draft submissions without charging unread or failed calls as attempts", () => {
    const log = join(home, "draft-cut.jsonl");
    append(log, "draft.started", { session: "d-1" });
    const sink = traceSink(log, "draft", "d-1", () => 1);
    for (const [id, name, isError] of [
      ["c-0", "read_opening", false],
      ["c-1", "draft_exam", false],
      ["c-2", "draft_exam", false],
      ["c-3", "draft_exam", false],
      ["c-4", "draft_exam", true],
    ] as const) {
      sink.afterTool({ type: "toolCall", id, name, arguments: {} }, { output: [], isError });
    }
    append(log, "draft.started", { session: "d-2" });
    const timed = read(log).map((event, at) => ({ ...event, at: new Date(at * 1000).toISOString() }));
    expect(cutSessions(timed)).toMatchObject([
      { of: "draft", session: "d-1", tries: 3, seconds: 5 },
      { of: "draft", session: "d-2", tries: 0, seconds: 0 },
    ]);
    append(log, "draft.finished", { session: "d-1", ended: "killed", tries: 3 });
    expect(cutSessions(read(log))).toMatchObject([{ session: "d-2", tries: 0 }]);
  });
  it("counts a draft cut inside its measurement, and only once solves name the session after its last put", () => {
    const log = join(home, "draft-measuring.jsonl");
    append(log, "draft.started", { session: "d-1" });
    const sink = traceSink(log, "draft", "d-1", () => 1);
    append(log, "solve.started", { solve: "s-1", comparison: "d-1" });
    sink.afterTool({ type: "toolCall", id: "c-1", name: "draft_exam", arguments: {} }, { output: [] });
    append(log, "solve.started", { solve: "s-3", comparison: "d-9" });
    expect(cutSessions(read(log))).toMatchObject([{ session: "d-1", tries: 1 }]);
    append(log, "solve.started", { solve: "s-2", comparison: "d-1" });
    expect(cutSessions(read(log))).toMatchObject([{ session: "d-1", tries: 2 }]);
    const trialsLog = join(home, "draft-two-trials.jsonl");
    const cond = { ...conditionOf("t", "h"), side: "calibrate" as const };
    const condId = hashJsonValue(cond);
    append(trialsLog, "condition.recorded", { id: condId, condition: requireJsonValue(cond) });
    append(trialsLog, "draft.started", { session: "d-t" });
    const trialSink = traceSink(trialsLog, "draft", "d-t", () => 1);
    append(trialsLog, "solve.started", { solve: "t-1", comparison: "d-t", condition: condId });
    trialSink.afterTool({ type: "toolCall", id: "c-1", name: "draft_exam", arguments: {} }, { output: [] });
    append(trialsLog, "solve.started", { solve: "t-2", comparison: "d-t", condition: condId });
    trialSink.afterTool({ type: "toolCall", id: "c-2", name: "draft_exam", arguments: {} }, { output: [] });
    expect(cutSessions(read(trialsLog))).toMatchObject([{ session: "d-t", tries: 0 }]);
  });
  it("ends a cut Examiner session with what its task admissions held out and refused", () => {
    const log = join(home, "exam-cut.jsonl");
    append(log, "exam.started", { session: "x-1" });
    for (const [version, session] of [
      ["v-1", "x-1"],
      ["v-2", "x-1"],
      ["v-3", "x-1"],
      ["v-4", "x-0"],
    ] as const) {
      append(log, "task.proposed", { session, version });
    }
    append(log, "task.gate", { version: "v-1", outcome: "passed" });
    append(log, "task.gate", { version: "v-2", outcome: "refused" });
    append(log, "task.gate", { version: "v-4", outcome: "passed" });
    expect(cutSessions(read(log))).toMatchObject([
      { of: "exam", session: "x-1", proposed: 3, held: ["v-1"], refused: ["v-2"] },
    ]);
  });
  it("isolates seats, bills summaries and lists complete calls with bounded indices", () => {
    const log = join(home, "seats.jsonl");
    for (const [seat, id] of [
      ["solve", "s-1"],
      ["build", "b-1"],
    ] as const) {
      const sink = traceSink(log, seat, id, () => 1);
      for (const [call, result, isError] of [
        ["c-1", "listing", false],
        ["c-2", "", true],
      ] as const) {
        const invocation = {
          type: "toolCall" as const,
          id: call,
          name: "bash",
          arguments: { command: `ls ${id}` },
        };
        sink.beforeTool(invocation);
        sink.afterTool(invocation, { output: [{ type: "text", text: result }], isError });
      }
      sink.turn(fauxAssistantMessage(`done ${id}`));
    }
    append(log, "build.compacted", {
      session: "b-1",
      usages: [{ cost: { total: 0.5 } }, { cost: { total: 0.25 } }, {}],
    });
    append(log, "solve.finished", { solve: "s-1", billed: 1 });
    const events = read(log);
    const solve = traceOf(events, "solve", "s-1");
    expect(solve.calls.map(({ tool, isError, args }) => [tool, isError, args])).toEqual([
      ["bash", false, { command: "ls s-1" }],
      ["bash", true, { command: "ls s-1" }],
    ]);
    expect(closingOf(solve.turns)).toBe("done s-1");
    expect(traceOf(events, "build", "s-1").calls).toEqual([]);
    expect(traceOf(events, "build", "b-1").turns.map(({ text }) => text)).toEqual(["done b-1"]);

    const parts = tracesIn(events);
    const compacted = parts.filter(({ part }) => part === "compacted");
    expect(compacted.map(({ seat, id }) => [seat, id])).toEqual([["build", "b-1"]]);
    expect(compacted[0]?.part === "compacted" && compacted[0].billed).toBe(0.75);
    expect(parts.map(({ part }) => part)).toEqual([
      "call",
      "call",
      "turn",
      "call",
      "call",
      "turn",
      "compacted",
    ]);

    const { calls } = solve;
    const listed = callList(calls).split("\n");
    expect(listed).toHaveLength(2);
    for (const [index, line] of listed.entries()) {
      expect(line).toStartWith(`${String(index + 1)} bash`);
      expect(line.includes("failed")).toBe(index === 1);
      expect(line).toContain(index === 0 ? "7 characters" : "failed (0 characters");
      expect(line).toMatch(/\d+\.\d s/u);
      expect(line).toEndWith(`: ls s-1`);
    }
    const [passCall, failCall] = calls;
    if (passCall === undefined || failCall === undefined) throw new Error("expected two calls");
    expect(callList([{ ...passCall, args: { command: "x".repeat(100) } }])).toEndWith(`: ${"x".repeat(100)}`);
    expect(callList([{ ...passCall, args: { command: "x".repeat(101) } }])).toEndWith(
      `: ${"x".repeat(100)}...`,
    );
    expect(callText(calls, 1)).toContain("result: listing");
    expect(callText(calls, 2)).toContain("(no result recorded)");
    expect(() => callText(calls, 3)).toThrow(/2 tool calls/u);
    const openCall = {
      ...passCall,
      tool: "WebSearch",
      args: { query: "q" },
      text: "no result before the turn ended",
      ms: null,
      unfinished: true,
    };
    expect(callList([openCall])).toBe('1 WebSearch (unfinished): {"query":"q"}');
    expect(callText([openCall], 1)).toBe(
      'call 1 unfinished WebSearch\narguments: {"query":"q"}\nresult: no result before the turn ended',
    );
    expect(failedCallPreviews(calls.slice(0, 1))).toEqual([]);
    expect(failedCallPreviews(calls)).toEqual(["failed calls:", "  #2 bash: (no output)"]);
    const longErr = { ...failCall, text: `a\n${"x".repeat(250)}` };
    const many = failedCallPreviews([passCall, longErr, longErr, longErr, longErr]);
    expect(many).toHaveLength(4);
    expect(many[1]).toBe(`  #2 bash: a ${"x".repeat(238)}`);
  });
  it("reads who served each turn from a position on, and no stretch of turns without a number", () => {
    const log = join(home, "service.jsonl");
    const responseModel = "other";
    const model = "p/asked";
    append(log, "solve.turn", { solve: "s-0", turn: 1, responseModel });
    append(log, "solve.started", { solve: "s-1", model });
    append(log, "solve.turn", { solve: "s-1", turn: 1, responseModel });
    append(log, "solve.turn", { solve: "s-1", turn: 2 });
    append(log, "exam.started", { session: "x-1", model });
    append(log, "exam.turn", { session: "x-1", responseModel });
    append(log, "exam.turn", { session: "x-1", turn: 7, responseModel });
    append(log, "build.started", { session: "b-1", model });
    append(log, "build.turn", { session: "b-1", turn: 1, responseModel });
    append(log, "build.turn", { session: "b-1", responseModel });
    const events = read(log);
    const rowsFrom = (from?: number) =>
      modelService(events, from).rows.map(({ id, turns, longest }) => [id, turns, longest]);
    expect(rowsFrom()).toEqual([
      ["s-1", 1, 1],
      ["x-1", 2, 0],
      ["b-1", 2, 0],
    ]);
    expect(rowsFrom(6)).toEqual([
      ["x-1", 1, 1],
      ["b-1", 2, 0],
    ]);
    const { solves, unknown } = modelService(events);
    expect([[...solves], unknown]).toEqual([
      [
        ["s-0", false],
        ["s-1", false],
      ],
      1,
    ]);
  });

  it("records only native calls with a tool name in a mixed diagnostic stream", () => {
    const log = join(home, "native.jsonl");
    const sink = traceSink(log, "solve", "s-1", () => 2);
    const native = { type: CLAUDE_NATIVE_TOOL, timestamp: 0 };
    const details = { tool: "WebSearch", toolCallId: "c-1", args: { query: "tables" } };
    sink.turn({
      ...fauxAssistantMessage("done"),
      diagnostics: [
        { type: "provider-note", timestamp: 0, details: { tool: "Read" } },
        native,
        { ...native, details: { tool: 3 } },
        { ...native, details },
      ],
    });
    const events = read(log);
    expect(events.map(({ kind }) => kind)).toEqual(["solve.turn", "solve.call"]);
    expect(traceOf(events, "solve", "s-1").calls).toMatchObject([
      { tool: details.tool, args: details.args, turn: 2 },
    ]);
  });

  it("reads and bills Referee traces until their finding ends the same reading", () => {
    const log = join(home, "referee.jsonl");
    const sink = traceSink(log, "referee", "r-1", () => 1);
    append(log, "referee.compacted", { reader: "r-1", usages: [{ cost: { total: 0.5 } }] });
    expect(unfinished(read(log))).toMatchObject([{ of: "referee", turns: 0, dollars: 0.5 }]);
    sink.turn(fauxAssistantMessage("A ruling."));
    sink.turn(fauxAssistantMessage("Confirmed."));
    expect(traceOf(read(log), "referee", "r-1").turns).toHaveLength(2);
    expect(unfinished(read(log))).toMatchObject([{ of: "referee", id: "r-1", turns: 2, dollars: 0.5 }]);
    expect(unpricedCompactions(read(log), tracesIn(read(log)))).toBe(0);
    append(log, "referee.compacted", { reader: "r-1", usages: [{ cost: { total: 0 } }] });
    expect(unpricedCompactions(read(log), tracesIn(read(log)))).toBe(1);
    append(log, "referee.finding", { reader: "r-1", session: "b-1", solve: "s-1", ruling: "solver-fail" });
    expect(unfinished(read(log))).toEqual([]);
    expect(unfinished(read(log), 1)).toMatchObject([{ id: "r-1", turns: 1 }]);
    expect(unpricedCompactions(read(log), tracesIn(read(log)))).toBe(0);
    append(log, "solve.started", { solve: "s-1", model: "claude/opus" });
    append(log, "solve.started", { solve: "s-no-model" });
    append(log, "solve.started", { model: "claude/no-id" });
    expect(requestedModels(read(log))).toEqual(new Map([["s-1", "claude/opus"]]));
  });

  it("pins isHighToolErrorRate boundaries and isolates comparisonToolErrors by session and solve", () => {
    for (const [errors, calls, high] of [
      [3, 9, false],
      [2, 10, false],
      [3, 10, true],
      [3, 15, false],
      [4, 15, true],
    ] as const) {
      expect(isHighToolErrorRate(errors, calls)).toBe(high);
    }
    const log = join(home, "tool-errors.jsonl");
    append(log, "condition.recorded", { id: "c-old", condition: { harness: "h-old" } });
    append(log, "condition.recorded", { id: "c-new", condition: { harness: "h-new" } });
    append(log, "comparison.started", { session: "g-1", old: "h-old", fresh: "h-new" });
    append(log, "solve.started", { solve: "s-old", comparison: "g-1", condition: "c-old" });
    append(log, "solve.started", { solve: "s-new", comparison: "g-1", condition: "c-new" });
    append(log, "solve.started", { solve: "s-other", comparison: "g-2", condition: "c-old" });
    append(log, "solve.call", { solve: "s-old", tool: "bash", isError: true });
    append(log, "solve.call", { solve: "s-new", tool: "bash", isError: false });
    append(log, "solve.call", { solve: "s-other", tool: "bash", isError: true });
    append(log, "solve.call", { solve: "s-practice", tool: "bash", isError: true });
    expect(comparisonToolErrors(read(log), "g-1")).toEqual({
      reference: { calls: 1, errors: 1 },
      candidate: { calls: 1, errors: 0 },
    });
  });
});
