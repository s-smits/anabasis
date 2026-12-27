import { settingId } from "../src/kernel/solves.ts";
import { describe, expect, it } from "bun:test";
import type { EventKind, LogEvent } from "../src/kernel/log.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
import { climbText } from "../tools/wri/climb.ts";
import { epochsOf, judgeDecisions } from "../tools/wri/promotion.ts";
import { overview } from "../tools/wri/read.ts";
import { practiceRows } from "../tools/wri/tasks.ts";
import { conditionOf, roundSolves } from "./helpers/logged-round.ts";

const old = "a".repeat(64);
const fresh = "b".repeat(64);
const other = "c".repeat(64);
const session = "g-1";
const reader = "practice-g-1-1";
const secret = "PRIVATE-CONTENT";
const event = (kind: EventKind, data: JsonObject): LogEvent => ({ at: "2026-12-18T00:00:00Z", kind, data });
const start = {
  session,
  old,
  fresh,
  starter: old,
  tasks: ["held"],
  setting: settingId(conditionOf("held", old)),
  judge: { weights: { code: 0, judge: 1 } },
};
const freeze = event("build.checkpoint", { session: "b-1", harness: fresh });

function practice(solve: string, harness: string, task = "released", seconds = 7200) {
  const under = conditionOf(task, harness, { wallSeconds: seconds });
  const condition = hashJsonValue(under);
  return [
    event("condition.recorded", { id: condition, condition: requireJsonValue(under) }),
    event("solve.started", { solve, condition }),
    event("solve.finished", { solve, ending: { outcome: "pass" } }),
  ];
}

const file = (solve: string, isError = false) =>
  event("referee.call", { reader, tool: "read_trace", args: { solve, file: secret }, isError, text: secret });

describe("practice feedback in WRI", () => {
  it("uses the reference at solve start across promotions and reversions", () => {
    const rows = practiceRows([
      event("build.started", { session: "b-1", parent: old, reference: fresh }),
      ...practice("initial", fresh),
      event("harness.promoted", { harness: other }),
      event("build.started", { session: "b-2", parent: fresh }),
      ...practice("promoted", other),
      event("harness.reverted", { harness: fresh, from: other }),
      ...practice("restored", fresh),
      ...practice("discarded", other),
    ]);
    expect(rows.filter((line) => line.startsWith("b-")).map((line) => line.split("\t")[5])).toEqual([
      "reference",
      "reference",
      "reference",
      "practised-only",
    ]);
  });

  it("attributes shared paths consistently even when a comparison start is missing", () => {
    const args = { command: "cat /tmp/common.txt" };
    const prior = { ...event("build.call", { session: "b-1", args }), at: "2026-12-17T00:00:00Z" };
    const round = roundSolves(session, [old, fresh], { held: "P P" });
    const solve = round.events.find((e) => e.kind === "solve.started")?.data.solve ?? "";
    for (const known of [true, false]) {
      const events = [
        ...(known ? [event("comparison.started", start)] : []),
        ...round.events,
        event("solve.call", { solve, tool: "bash", args }),
      ];
      const side = known ? `${session} reference ${old.slice(0, 8)}` : "unknown";
      const trigger = overview(events).triggers.find((t) => t.name === "SHARED TEMPORARY FOLDER");
      expect(trigger?.detail).toContain(side);
      const report = climbText([
        { name: "before", events: [prior] },
        { name: "after", events },
      ]);
      expect(report).toContain(`(${side})`);
    }
  });

  it("counts comparable passing tasks at freeze, separates prior revisions and never infers receipt", () => {
    const later = practice("late", fresh, "second");
    const events = [
      event("build.started", { session: "b-1", parent: old }),
      ...practice("ref", old),
      ...practice("one", fresh),
      ...practice("repeat", fresh),
      ...practice("older", other, "second"),
      ...practice("base", old, "second"),
      ...practice("incompatible", fresh, "second", 60),
      ...later.slice(0, 2),
      freeze,
      ...later.slice(2),
      event("comparison.started", start),
      file("ref"),
      file("one", true),
      event("referee.call", {
        reader,
        tool: "read_trace",
        args: { solve: "one", file: secret, call: 1 },
        isError: false,
      }),
      file("older"),
      event("referee.practice", { reader, after: session, solves: 4, cut: true, crash: secret }),
      file("one"),
      file("one"),
      event("referee.practice", { reader, after: session, solves: 4, to: "both", message: secret }),
      event("exam.call", { session: "x-1", tool: "send_hint", isError: false, args: { message: secret } }),
      event("build.call", { session: "b-1", tool: "steer", isError: true, text: secret }),
      event("build.turn", { session: "b-1", turn: 1, text: secret }),
      ...practice("retry", fresh),
      event("exam.call", { session: "x-1", tool: "send_message", isError: true }),
      event("exam.call", { session: "x-1", tool: "send_message", isError: false, unfinished: true }),
      event("exam.call", { session: "x-1", tool: "send_message", isError: false }),
      event("referee.practice", { reader, after: session, to: "examiner", message: secret }),
      event("referee.practice", { reader, after: session, to: secret, message: secret }),
      freeze,
      ...practice("after", fresh),
    ];
    const text = practiceRows(events).join("\n");
    expect(text).toContain("1 candidate task, 1 paired, 1 with passes on both arms");
    expect(text).toContain("other revisions on 1 task");
    expect(text).toContain("No comparison report. Practice tests validity only.");
    expect(text).toContain("crashed, 4 solves listed, file requests on both arms for 0/1");
    expect(text).toContain("file requests on both arms for 1/1");
    const sends = text.slice(text.indexOf("Recorded sends")).replaceAll(/@\d+/gu, "@").split("\n").slice(1);
    expect(sends).toEqual([
      "@ Practice Auditor to both before freeze @: later Builder turn yes, 1 practice start",
      "@ Examiner to builder before freeze @: later Builder turn yes, 1 practice start",
      "@ Builder steering refused",
      "@ Examiner to builder before freeze @: later Builder turn no, 0 practice starts",
      "@ Practice Auditor to examiner",
      "@ Practice Auditor to unknown",
    ]);
    expect(text).not.toContain(secret);
  });

  it("includes further practice before a repeat comparison without a new freeze", () => {
    const rows = practiceRows([
      freeze,
      event("comparison.started", start),
      ...practice("ref", old),
      ...practice("again", fresh),
      event("comparison.started", { ...start, session: "g-2" }),
    ]);
    expect(rows.find((r) => r.startsWith("g-1 "))).toContain("0 paired");
    expect(rows.find((r) => r.startsWith("g-2 "))).toContain("1 paired");
  });

  it("groups before-work and before-exam audits with the next comparison and ends reverted epochs", () => {
    const events = [
      event("build.started", { session: "b-1", parent: old }),
      ...practice("ref", old),
      ...practice("cand", fresh),
      event("referee.call", {
        reader: "practice-opening-before-work",
        tool: "read_trace",
        args: { solve: "ref", file: "a.txt" },
        isError: false,
      }),
      event("referee.call", {
        reader: "practice-opening-before-work",
        tool: "read_trace",
        args: { solve: "cand", file: "a.txt" },
        isError: false,
      }),
      event("referee.practice", { reader: "practice-opening-before-work", after: "opening", solves: 2 }),
      event("referee.practice", { reader: "practice-opening-before-2-work", after: "opening", solves: 2 }),
      event("referee.practice", { reader: "practice-opening-before-exam", after: "opening", solves: 2 }),
      freeze,
      event("comparison.started", start),
      event("harness.promoted", { harness: fresh }),
      event("harness.reverted", { harness: old, from: fresh }),
      event("harness.promoted", { harness: other }),
    ];
    const text = practiceRows(events).join("\n");
    expect(text).toContain("audit work @");
    expect(text).toContain("audit work recheck @");
    expect(text).toContain("file requests on both arms for 1/1 passing pairs at cutoff");
    expect(text).toContain("audit exam @");
    expect(text).not.toMatch(/audit exam @\d+ recorded, 2 solves listed, file requests/u);
    const epochs = epochsOf(events);
    expect(epochs).toHaveLength(2);
    expect(epochs[0]?.until).toBe(events.findIndex((e) => e.kind === "harness.reverted"));
    expect(epochs[1]?.until).toBe(events.length);
  });

  it("excludes missing and partial votes from the count of fully judged ties", () => {
    const ballots = [0, 1].map((i) => ({ old: i, fresh: i, judge: 0, holistic: 0 }));
    const pairs = () =>
      [0, 1, 2].map((n) => ({
        task: String(n),
        old: [true, true],
        fresh: [true, true],
        judged: { weights: start.judge.weights, votes: ballots.slice(0, n) },
      }));
    const settled = () => pairs().map((pair) => ({ ...pair, old: [true, false] }));
    expect(judgeDecisions({ last: {}, pairs: settled }).balloted).toBe(0);
    expect(judgeDecisions({ last: {}, pairs })).toEqual({ judged: 0, total: 3, balloted: 1, tied: 1 });
  });

  it("routes actual Judge decisions to lane 5, keeping ties and starter checks separate", () => {
    const { events, terms } = roundSolves(session, [old, fresh], { held: "P P" });
    const [reference = "", candidate = ""] = events
      .filter((e) => e.kind === "solve.started")
      .map((e) => e.data.solve);
    for (const vote of [0, 1]) {
      const input = [
        event("task.proposed", { version: "held", taskId: "held" }),
        event("task.gate", { version: "held", gate: 1, outcome: "passed" }),
        event("comparison.started", start),
        ...events,
        event("referee.pair", {
          comparison: session,
          solve: candidate,
          old: reference,
          judge: vote,
          holistic: vote,
        }),
        event("comparison.reported", {
          ...start,
          ...terms,
          solves: 1,
          reading: "no-step",
          scored: { wins: vote, losses: 0, ties: 1 - vote },
        }),
        event("comparison.started", { ...start, session: "g-2", old: fresh, fresh: old }),
      ];
      const rows = practiceRows(input).join("\n");
      expect(rows).toContain(`${String(1 - vote)}/1 fully judged tasks ended tied`);
      expect(rows).toContain(`Judge decided ${String(vote)}/1 held-out tasks`);
      expect(rows).toContain("g-2 starter check against reference");
      const triggers = overview(input).triggers.filter((t) => t.name === "JUDGE DECIDED HELD-OUT TASKS");
      expect(triggers.map((t) => t.lane)).toEqual(vote === 0 ? [] : [5]);
      const retained = input.map((e) =>
        e.kind === "comparison.reported"
          ? event(e.kind, { ...e.data, frontier: { differences: [], of: [] } })
          : e,
      );
      expect(overview(retained).triggers.some((t) => t.name === "JUDGE DECIDED HELD-OUT TASKS")).toBe(false);
    }
  });
});
