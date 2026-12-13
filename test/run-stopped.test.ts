import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "#src/meta/filesystem.ts";
import { tmpdir } from "#src/meta/os.ts";
import { dirname, join } from "#src/meta/path.ts";
import { type EventKind, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import type { JsonObject } from "#src/meta/json-shape.ts";
import { capturedExecPath } from "#src/meta/process.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { recordStop } from "../tools/runs/manage.ts";
import { pulse } from "../tools/runs/pulse.ts";
import { liveHere, runState, stateOf, stillRunning } from "../tools/runs/receipt.ts";
import type { Run } from "../tools/runs/registry.ts";
import { indexOf } from "../tools/wri/folds.ts";
import { runTriggers } from "../tools/wri/signals.ts";

let dir = "";

function copy(
  name: string,
  observation: { open: boolean; kept?: boolean; stderr: null } | null,
  archived?: string,
): Run {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "log.jsonl"), "");
  if (observation !== null) writeFileSync(join(dir, name, "observation.json"), JSON.stringify(observation));
  const run: Run = { name, tree: dir, path: join(dir, name, "log.jsonl"), end: "comparison.reported" };
  return archived === undefined ? run : { ...run, archived };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ana-run-stopped-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("whether a campaign may still write its log", () => {
  it("reads a peer's copy by the observation its last fetch kept", () => {
    expect(stillRunning(copy("wri-test-open", { open: true, stderr: null }, "peer"), [])).toBe(true);
    expect(stillRunning(copy("wri-test-closed", { open: false, stderr: null }, "peer"), [])).toBe(false);
  });

  it("reads a peer's run whose keeper waits between two starts as still running", () => {
    const waiting = { open: false, kept: true, stderr: null };
    expect(stillRunning(copy("wri-test-kept", waiting, "peer"), [])).toBe(true);
    expect(stillRunning(copy("wri-test-unkept", { ...waiting, kept: false }, "peer"), [])).toBe(false);
  });

  it("reads this machine's own campaign by its processes, not a stale observation beside it", () => {
    expect(stillRunning(copy("wri-test-local", { open: true, stderr: null }), [])).toBe(false);
    expect(stillRunning(copy("wri-test-here", { open: true, stderr: null }, "here"), [])).toBe(false);
    const run = copy("wri-test-written", null);
    const writer = {
      pid: 1,
      cwd: dir,
      args: ["bun", "/x/tools/campaign/harness-builder.ts", "--name", run.name],
    };
    expect(stillRunning({ ...run, tree: "/x" }, [writer])).toBe(true);
  });

  it("reads a run whose keeper waits between two starts as running, and another run's keeper as nothing", () => {
    const run = copy("wri-test-kept", null);
    const keeper = (name: string) => ({
      pid: 2,
      cwd: dir,
      args: ["bun", "/x/tools/runs/cli.ts", "keep", name, "--here"],
    });
    expect(stillRunning(run, [keeper(run.name)])).toBe(true);
    expect(stillRunning(run, [keeper("another-run")])).toBe(false);
  });
});

describe("where a run stands, in one fold every reader shares", () => {
  const NOW = Date.parse("2026-11-09T12:00:00.000Z");
  const MINUTE = 60_000;
  const at = (minutesAgo: number) => new Date(NOW - minutesAgo * MINUTE).toISOString();
  const event = (minutesAgo: number, kind: EventKind, data: JsonObject = {}): LogEvent => ({
    at: at(minutesAgo),
    kind,
    data,
  });
  const writing = { writing: true, kept: false };
  const provider = (minutesAgo: number, untilIn: number) =>
    event(minutesAgo, "campaign.waited", {
      for: "provider",
      until: new Date(NOW + untilIn * MINUTE).toISOString(),
    });

  it("reads a writer before its log, and the log only once nothing writes", () => {
    const ended = [event(1, "campaign.ended", { ending: "budget" })];
    expect(stateOf(ended, writing, NOW)).toEqual({ kind: "live", kept: false });
    expect(stateOf([event(1, "build.started")], { writing: true, kept: true }, NOW)).toEqual({
      kind: "live",
      kept: true,
    });
    expect(stateOf([], { writing: false, kept: true }, NOW)).toEqual({ kind: "kept" });
    const cut = [event(1, "campaign.ended", { ending: "environment" })];
    expect(stateOf(cut, { writing: false, kept: true }, NOW)).toEqual({
      kind: "kept",
      ending: "environment",
    });
    expect(stateOf(ended, { writing: false, kept: false }, NOW)).toEqual({ kind: "ended", ending: "budget" });
    expect(stateOf([event(1, "build.started")], { writing: false, kept: false }, NOW)).toEqual({
      kind: "stopped",
    });
  });

  it("reads a stop as a pause only where this launch was left one", () => {
    const closed = { writing: false, kept: false };
    const log = [
      event(3, "campaign.word", { word: "pause", why: "runs pause --after reported" }),
      event(2, "build.started"),
    ];
    expect(stateOf(log, closed, NOW)).toEqual({
      kind: "stopped",
      pause: { at: at(3), why: "runs pause --after reported" },
    });
    expect(stateOf(log, closed, NOW, 1)).toEqual({ kind: "stopped" });
    expect(stateOf([...log, event(1, "campaign.ended", { ending: "stop" })], closed, NOW)).toEqual({
      kind: "ended",
      ending: "stop",
    });
  });

  it("reads a wait as standing through calls, failed turns, and unreached control words, until its bound, within the current launch", () => {
    const calls = [event(4, "exam.call"), event(3, "exam.turn", { stopReason: "error" })];
    const unreachedPause = event(1, "campaign.word", { word: "pause", after: "reported", base: 1 });
    const immediatePause = event(1, "campaign.word", { word: "pause", why: "runs pause" });
    expect(stateOf([provider(5, 90), ...calls], writing, NOW)).toMatchObject({
      kind: "waiting",
      wait: { for: "provider", until: NOW + 90 * MINUTE },
    });
    expect(stateOf([provider(5, 90), ...calls, unreachedPause], writing, NOW)).toMatchObject({
      kind: "waiting",
      wait: { for: "provider", until: NOW + 90 * MINUTE },
    });
    expect(stateOf([provider(5, 90), ...calls, immediatePause], writing, NOW).kind).toBe("live");
    expect(stateOf([provider(5, 90), unreachedPause, event(1, "build.started")], writing, NOW).kind).toBe(
      "live",
    );
    expect(stateOf([provider(5, 90), ...calls], writing, NOW, 1).kind).toBe("live");
    const network = event(5, "campaign.waited", { for: "network", ms: 10 * MINUTE });
    expect(stateOf([network], writing, NOW)).toMatchObject({
      kind: "waiting",
      wait: { until: NOW + 5 * MINUTE },
    });
    expect(stateOf([event(5, "campaign.waited", { load: 9, cores: 4, ms: MINUTE })], writing, NOW).kind).toBe(
      "live",
    );
  });

  it("bounds a wait that names no end, scopes quiet to the current launch, and ignores superseded future waits", () => {
    const unbounded = event(70, "campaign.waited", { for: "provider" });
    const pauseWord = event(1, "campaign.word", { word: "pause", after: "reported", base: 1 });
    expect(stateOf([unbounded], writing, NOW)).toEqual({ kind: "live", kept: false });
    expect(stateOf([unbounded], writing, NOW + 30 * MINUTE)).toEqual({
      kind: "quiet",
      kept: false,
      since: NOW - 10 * MINUTE,
    });
    expect(stateOf([event(25, "build.started")], writing, NOW)).toEqual({
      kind: "quiet",
      kept: false,
      since: NOW - 25 * MINUTE,
    });
    expect(stateOf([event(25, "build.started"), pauseWord], writing, NOW)).toEqual({
      kind: "quiet",
      kept: false,
      since: NOW - 25 * MINUTE,
    });
    expect(stateOf([provider(60, 90), pauseWord], writing, NOW, 1)).toEqual({ kind: "live", kept: false });
    expect(stateOf([provider(60, 90), pauseWord], writing, NOW, 1, NOW - 25 * MINUTE)).toEqual({
      kind: "quiet",
      kept: false,
      since: NOW - 25 * MINUTE,
    });
    expect(stateOf([provider(60, 90), event(1, "campaign.word", { word: "pause" })], writing, NOW)).toEqual({
      kind: "live",
      kept: false,
    });
    expect(stateOf([provider(60, 90), event(25, "campaign.word", { word: "pause" })], writing, NOW)).toEqual({
      kind: "quiet",
      kept: false,
      since: NOW - 25 * MINUTE,
    });
    expect(stateOf([provider(60, 1), event(25, "campaign.word", { word: "pause" })], writing, NOW)).toEqual({
      kind: "quiet",
      kept: false,
      since: NOW - 25 * MINUTE,
    });
    expect(
      stateOf([provider(60, 1), event(25, "campaign.word", { word: "pause" })], writing, NOW + 2 * MINUTE),
    ).toEqual({
      kind: "quiet",
      kept: false,
      since: NOW - 25 * MINUTE,
    });
    expect(stateOf([provider(50, 90), event(25, "build.started")], writing, NOW)).toEqual({
      kind: "quiet",
      kept: false,
      since: NOW - 25 * MINUTE,
    });
    expect(stateOf([provider(60, -5), event(30, "build.started")], writing, NOW)).toEqual({
      kind: "quiet",
      kept: false,
      since: NOW - 30 * MINUTE,
    });
    expect(
      stateOf(
        [provider(60, 90), event(40, "campaign.waited", { for: "network", ms: 10 * MINUTE }), pauseWord],
        writing,
        NOW,
      ),
    ).toEqual({
      kind: "quiet",
      kept: false,
      since: NOW - 30 * MINUTE,
    });
    expect(stateOf([provider(60, -5)], writing, NOW).kind).toBe("live");
    expect(stateOf([provider(60, -25), pauseWord], writing, NOW)).toMatchObject({
      kind: "quiet",
      since: NOW - 25 * MINUTE,
    });
    expect(stateOf([event(120, "campaign.word", { word: "pause" }), provider(30, 60)], writing, NOW)).toEqual(
      {
        kind: "waiting",
        kept: false,
        wait: { for: "provider", until: NOW + 60 * MINUTE },
      },
    );
    expect(
      stateOf(
        [event(120, "campaign.word", { word: "pause" }), provider(30, 60)],
        { writing: false, kept: true },
        NOW,
      ),
    ).toEqual({ kind: "kept" });
    expect(stateOf([event(2, "campaign.word", { word: "pause" }), provider(1, 60)], writing, NOW)).toEqual({
      kind: "live",
      kept: false,
    });
    expect(
      stateOf(
        [
          provider(60, 90),
          event(25, "campaign.word", { word: "pause", why: "runs pause" }),
          event(24, "campaign.ended", { ending: "environment" }),
        ],
        { writing: false, kept: true },
        NOW,
      ),
    ).toEqual({
      kind: "stopped",
      pause: { at: new Date(NOW - 25 * MINUTE).toISOString(), why: "runs pause" },
    });
    expect(
      stateOf(
        [
          event(10, "build.started"),
          event(8, "campaign.word", { word: "pause", after: "examined", base: 0, why: "runs pause" }),
          event(7, "exam.finished"),
          event(6, "build.finished"),
        ],
        { writing: false, kept: true },
        NOW,
      ),
    ).toEqual({
      kind: "stopped",
      pause: { at: new Date(NOW - 8 * MINUTE).toISOString(), why: "runs pause" },
    });
    expect(
      stateOf(
        [
          event(10, "build.started"),
          event(8, "campaign.word", { word: "pause", after: "ablation", base: 0, why: "ablation" }),
          event(6, "build.finished"),
        ],
        { writing: false, kept: true },
        NOW,
      ),
    ).toEqual({
      kind: "stopped",
      pause: { at: new Date(NOW - 8 * MINUTE).toISOString(), why: "ablation" },
    });
    expect(
      stateOf(
        [event(120, "campaign.word", { word: "pause", why: "runs pause" }), event(119, "build.finished")],
        { writing: false, kept: true },
        NOW,
      ),
    ).toEqual({
      kind: "stopped",
      pause: { at: new Date(NOW - 120 * MINUTE).toISOString(), why: "runs pause" },
    });
    const expiredRun = copy("expired-pause-stop", null);
    writeFileSync(
      expiredRun.path,
      `${[event(120, "campaign.word", { word: "pause" }), provider(30, 60)].map((e) => JSON.stringify(e)).join("\n")}\n`,
    );
    expect(recordStop(expiredRun, NOW)).toBe(true);
    const staleOrdinaryWhileWaiting = [provider(60, 90), event(59, "campaign.word", { word: "pause" })];
    expect(stateOf(staleOrdinaryWhileWaiting, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 90 * MINUTE },
    });
    expect(stateOf(staleOrdinaryWhileWaiting, { writing: false, kept: true, afterMove: true }, NOW)).toEqual({
      kind: "kept",
    });
    const staleWhileWaitingRun = copy("stale-ordinary-waiting", null);
    writeFileSync(
      staleWhileWaitingRun.path,
      `${staleOrdinaryWhileWaiting.map((e) => JSON.stringify(e)).join("\n")}\n`,
    );
    expect(recordStop(staleWhileWaitingRun, NOW)).toBe(true);
    const parallelWait = [
      event(65, "solve.started", { solve: "s-a-1" }),
      event(64, "solve.started", { solve: "s-b-1" }),
      event(62, "solve.finished", {
        solve: "s-b-1",
        ending: { outcome: "non-result", kind: "sandbox-crash" },
      }),
      event(62, "solve.started", { solve: "s-b-2" }),
      event(61, "solve.finished", { solve: "s-a-1", ending: { outcome: "non-result", kind: "provider" } }),
      provider(60, 90),
      event(59, "solve.turn", { solve: "s-b-2", stopReason: "toolUse" }),
      event(59, "solve.finished", {
        solve: "s-b-2",
        ending: { outcome: "non-result", kind: "sandbox-crash" },
      }),
      event(58, "solve.started", { solve: "s-b-3" }),
      event(58, "solve.started", { solve: "s-c-1" }),
      event(57, "solve.turn", { solve: "s-c-1", stopReason: "stop" }),
      event(57, "solve.finished", { solve: "s-c-1" }),
    ];
    expect(stateOf(parallelWait, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 90 * MINUTE },
    });
    expect(
      stateOf([...parallelWait, event(10, "solve.started", { solve: "s-a-2" })], writing, NOW).kind,
    ).toBe("live");
    const overlappingWaits = [
      event(65, "solve.started", { solve: "s-a-1" }),
      event(64, "solve.started", { solve: "s-b-1" }),
      event(61, "solve.finished", { solve: "s-a-1", ending: { outcome: "non-result", kind: "provider" } }),
      event(60, "campaign.waited", {
        for: "provider",
        solve: "s-a-1",
        until: new Date(NOW + 180 * MINUTE).toISOString(),
      }),
      event(59, "solve.finished", { solve: "s-b-1", ending: { outcome: "non-result", kind: "provider" } }),
      event(58, "campaign.waited", {
        for: "provider",
        solve: "s-b-1",
        until: new Date(NOW + 30 * MINUTE).toISOString(),
      }),
      event(20, "solve.compacted", { solve: "s-b-1" }),
      event(15, "referee.turn", { reader: "r-b-1", turn: 1, stopReason: "stop" }),
      event(14, "referee.finding", { solve: "s-b-1", verdict: "solver-fail" }),
      event(13, "condition.recorded", { condition: "c-1" }),
      event(10, "solve.started", { solve: "s-b-2" }),
    ];
    expect(stateOf(overlappingWaits, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 180 * MINUTE },
    });
    expect(
      stateOf([...overlappingWaits, event(5, "comparison.reported", { comparison: "g-1" })], writing, NOW)
        .kind,
    ).toBe("live");
    const resumedRefereeWait = [
      event(65, "comparison.started", { comparison: "g-1" }),
      event(60, "campaign.waited", {
        for: "provider",
        referee: "r-a-1",
        until: new Date(NOW + 120 * MINUTE).toISOString(),
      }),
      event(55, "referee.turn", { reader: "r-b-1", turn: 1, stopReason: "stop" }),
      event(54, "campaign.waited", {
        for: "provider",
        solve: "s-c-1",
        until: new Date(NOW + 15 * MINUTE).toISOString(),
      }),
    ];
    expect(stateOf(resumedRefereeWait, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 120 * MINUTE },
    });
    expect(
      stateOf(
        [...resumedRefereeWait, event(20, "referee.turn", { reader: "r-a-1", turn: 2, stopReason: "stop" })],
        writing,
        NOW,
      ),
    ).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 15 * MINUTE },
    });
    const practiceWithBackgroundExam = [
      event(70, "build.started", { session: "b-1" }),
      event(68, "exam.started", { session: "e-1" }),
      event(65, "solve.started", { solve: "s-p-1" }),
      event(61, "solve.finished", { solve: "s-p-1", ending: { outcome: "non-result", kind: "provider" } }),
      event(60, "campaign.waited", {
        for: "provider",
        solve: "s-p-1",
        until: new Date(NOW + 120 * MINUTE).toISOString(),
      }),
      event(40, "campaign.move", { move: "examine", code: "led", why: "background top-up" }),
      event(25, "exam.finished", { session: "e-1" }),
      event(20, "campaign.move", { move: "prepare", code: "practice", why: "release practice owed" }),
      event(15, "campaign.word", { word: "budget", dollars: 500 }),
    ];
    expect(stateOf(practiceWithBackgroundExam, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 120 * MINUTE },
    });
    expect(
      stateOf([...practiceWithBackgroundExam, event(12, "solve.started", { solve: "s-p-2" })], writing, NOW)
        .kind,
    ).toBe("live");
    expect(
      stateOf([...practiceWithBackgroundExam, event(10, "build.finished", { session: "b-1" })], writing, NOW)
        .kind,
    ).toBe("live");
    expect(
      stateOf(
        [
          event(68, "exam.started", { session: "e-2" }),
          event(65, "solve.started", { solve: "s-e-1" }),
          event(61, "solve.finished", {
            solve: "s-e-1",
            ending: { outcome: "non-result", kind: "provider" },
          }),
          event(60, "campaign.waited", {
            for: "provider",
            solve: "s-e-1",
            until: new Date(NOW + 120 * MINUTE).toISOString(),
          }),
          event(5, "exam.finished", { session: "e-2" }),
        ],
        writing,
        NOW,
      ).kind,
    ).toBe("live");
    const ownerlessAuditorWait = [
      event(65, "comparison.started", { comparison: "g-1" }),
      event(60, "campaign.waited", {
        for: "provider",
        until: new Date(NOW + 90 * MINUTE).toISOString(),
      }),
      event(55, "campaign.waited", {
        for: "provider",
        solve: "s-b-1",
        until: new Date(NOW + 5 * MINUTE).toISOString(),
      }),
    ];
    expect(stateOf(ownerlessAuditorWait, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 90 * MINUTE },
    });
    const historicalOverlapping = [
      event(70, "solve.started", { solve: "s-a-1" }),
      event(69, "solve.started", { solve: "s-b-1" }),
      event(65, "solve.finished", { solve: "s-a-1", ending: { outcome: "non-result", kind: "provider" } }),
      provider(64, 5),
      event(63, "solve.finished", { solve: "s-b-1", ending: { outcome: "non-result", kind: "provider" } }),
      provider(62, 90),
      event(60, "campaign.word", { word: "budget", dollars: 500 }),
      event(10, "solve.started", { solve: "s-a-2" }),
    ];
    expect(stateOf(historicalOverlapping, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 90 * MINUTE },
    });
    expect(
      stateOf([...historicalOverlapping, event(5, "solve.started", { solve: "s-b-2" })], writing, NOW).kind,
    ).toBe("live");
    const historicalUnlabelledPracticeWithExam = [
      event(70, "build.started", { session: "b-1" }),
      event(68, "exam.started", { session: "e-1" }),
      event(65, "solve.started", { solve: "s-p-1" }),
      event(61, "solve.finished", { solve: "s-p-1", ending: { outcome: "non-result", kind: "provider" } }),
      provider(60, 120),
      event(40, "exam.finished", { session: "e-1" }),
      event(15, "campaign.word", { word: "budget", dollars: 500 }),
    ];
    expect(stateOf(historicalUnlabelledPracticeWithExam, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 120 * MINUTE },
    });
    expect(
      stateOf(
        [...historicalUnlabelledPracticeWithExam, event(12, "solve.started", { solve: "s-p-2" })],
        writing,
        NOW,
      ).kind,
    ).toBe("live");
    const historicalTransientBeforeWait = [
      event(70, "solve.started", { solve: "s-a-1" }),
      event(69, "solve.started", { solve: "s-b-1" }),
      event(65, "solve.finished", {
        solve: "s-a-1",
        ending: { outcome: "non-result", kind: "provider", reason: "transient socket reset" },
      }),
      event(63, "solve.finished", {
        solve: "s-b-1",
        ending: { outcome: "non-result", kind: "provider", reason: "rate limit exceeded" },
      }),
      provider(62, 90),
      event(60, "campaign.word", { word: "budget", dollars: 500 }),
      event(10, "solve.started", { solve: "s-a-2" }),
    ];
    expect(stateOf(historicalTransientBeforeWait, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 90 * MINUTE },
    });
    expect(
      stateOf([...historicalTransientBeforeWait, event(5, "solve.started", { solve: "s-b-2" })], writing, NOW)
        .kind,
    ).toBe("live");
    const historicalAmbiguousTwoSolves = [
      event(70, "solve.started", { solve: "s-a-1" }),
      event(69, "solve.started", { solve: "s-b-1" }),
      event(65, "solve.finished", { solve: "s-a-1", ending: { outcome: "non-result", kind: "provider" } }),
      event(63, "solve.finished", { solve: "s-b-1", ending: { outcome: "non-result", kind: "provider" } }),
      provider(62, 90),
      event(10, "solve.started", { solve: "s-a-2" }),
    ];
    expect(stateOf(historicalAmbiguousTwoSolves, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 90 * MINUTE },
    });
    expect(
      stateOf([...historicalAmbiguousTwoSolves, event(5, "solve.started", { solve: "s-b-2" })], writing, NOW)
        .kind,
    ).toBe("live");
    const twoAnonymousAuditorWaits = [
      event(65, "comparison.started", { comparison: "g-1" }),
      provider(60, 90),
      provider(55, 5),
    ];
    expect(stateOf(twoAnonymousAuditorWaits, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 90 * MINUTE },
    });
    const backgroundExamWait = [
      event(70, "build.started", { session: "b-1" }),
      event(68, "campaign.move", { move: "examine", code: "led", why: "background top-up" }),
      event(67, "exam.started", { session: "e-1" }),
      event(66, "exam.finished", { session: "e-1" }),
      provider(65, 90),
      event(64, "campaign.word", { word: "tasks", count: 10 }),
      event(10, "build.turn", { session: "b-1", stopReason: "toolUse" }),
    ];
    expect(stateOf(backgroundExamWait, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 90 * MINUTE },
    });
    expect(
      stateOf([...backgroundExamWait, event(5, "exam.started", { session: "e-2" })], writing, NOW).kind,
    ).toBe("live");
    const explicitExamWait = [
      event(70, "build.started", { session: "b-1" }),
      event(67, "exam.started", { session: "e-1" }),
      event(65, "campaign.waited", {
        for: "provider",
        exam: "e-1",
        until: new Date(NOW + 90 * MINUTE).toISOString(),
      }),
      event(10, "build.turn", { session: "b-1", stopReason: "toolUse" }),
    ];
    expect(stateOf(explicitExamWait, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 90 * MINUTE },
    });
    expect(
      stateOf(
        [...explicitExamWait, event(5, "exam.turn", { session: "e-1", stopReason: "stop" })],
        writing,
        NOW,
      ).kind,
    ).toBe("live");
    expect(
      stateOf(
        [
          event(10, "campaign.ended", { ending: "stop", why: "operator" }),
          event(5, "campaign.word", { word: "budget", dollars: 500 }),
        ],
        { writing: false, kept: true },
        NOW,
      ),
    ).toEqual({ kind: "ended", ending: "stop" });
    const badReceiptRun = copy("bad-receipt-at", null);
    writeFileSync(
      join(dirname(badReceiptRun.path), "launch-run-1.json"),
      `${JSON.stringify({ at: "bad", pid: 1, flags: [], envFile: null, commit: "abc", dirty: false, load: 0, cores: 1 })}\n`,
    );
    const badReceiptEvents = [
      event(20, "campaign.word", { word: "pause", after: "ablation", why: "ablation" }),
      event(10, "build.finished"),
    ];
    expect(runState(badReceiptRun, badReceiptEvents, [], NOW)).toEqual({
      kind: "stopped",
      pause: { at: at(20), why: "ablation" },
    });
    const badReceiptResumed = [
      event(60, "campaign.word", { word: "pause", after: "ablation", why: "ablation" }),
      event(59, "build.finished"),
      event(15, "build.started"),
      event(10, "campaign.ended", { ending: "environment" }),
    ];
    expect(runState(badReceiptRun, badReceiptResumed, [], NOW)).toEqual({
      kind: "ended",
      ending: "environment",
    });
    const maskedAblation = [
      provider(60, 120),
      event(59, "campaign.word", { word: "pause", after: "ablation", why: "ablation" }),
      event(57, "campaign.word", { word: "pause", why: "next" }),
    ];
    expect(stateOf(maskedAblation, writing, NOW).kind).toBe("quiet");
    expect(stateOf(maskedAblation, { writing: false, kept: true, afterMove: true }, NOW)).toEqual({
      kind: "stopped",
      pause: { at: at(59), why: "ablation" },
    });
    const maskedRun = copy("masked-ablation-stop", null);
    writeFileSync(maskedRun.path, `${maskedAblation.map((e) => JSON.stringify(e)).join("\n")}\n`);
    expect(recordStop(maskedRun, NOW)).toBe(false);
    const pairVoteWait = [
      event(65, "comparison.started", { comparison: "g-1" }),
      event(60, "campaign.waited", {
        for: "provider",
        referee: "judge-1:ab",
        until: new Date(NOW + 120 * MINUTE).toISOString(),
      }),
      event(10, "referee.pair", {
        comparison: "g-1",
        reader: "judge-1",
        readers: ["judge-1:ab", "judge-1:ba"],
      }),
    ];
    expect(stateOf(pairVoteWait, writing, NOW).kind).toBe("live");
    const postBoundedPauseWait = [
      event(70, "comparison.started", { comparison: "g-1" }),
      event(60, "campaign.word", { word: "pause", after: "compacted", base: 0, why: "runs pause" }),
      event(55, "solve.compacted", { solve: "s-1" }),
      event(50, "solve.finished", { solve: "s-1", ending: { outcome: "non-result", kind: "provider" } }),
      event(49, "campaign.waited", {
        for: "provider",
        solve: "s-1",
        until: new Date(NOW + 120 * MINUTE).toISOString(),
      }),
    ];
    expect(stateOf(postBoundedPauseWait, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 120 * MINUTE },
      draining: true,
    });
    expect(stateOf(postBoundedPauseWait, { writing: false, kept: true }, NOW)).toEqual({
      kind: "stopped",
      pause: { at: at(60), why: "runs pause" },
    });
    const concurrentOlderAndPostPauseWait = [
      event(70, "comparison.started", { comparison: "g-1" }),
      event(64, "solve.started", { solve: "s-old-1", comparison: "g-1" }),
      event(63, "solve.finished", {
        solve: "s-old-1",
        ending: { outcome: "non-result", kind: "provider" },
      }),
      event(62, "campaign.waited", {
        for: "provider",
        solve: "s-old-1",
        until: new Date(NOW + 180 * MINUTE).toISOString(),
      }),
      event(61, "campaign.waited", {
        for: "provider",
        referee: "judge-old",
        until: new Date(NOW + 200 * MINUTE).toISOString(),
      }),
      event(60, "campaign.word", { word: "pause", after: "compacted", base: 0, why: "runs pause" }),
      event(55, "solve.compacted", { solve: "s-new-1" }),
      event(50, "solve.finished", {
        solve: "s-new-1",
        ending: { outcome: "non-result", kind: "provider" },
      }),
      event(49, "campaign.waited", {
        for: "provider",
        solve: "s-new-1",
        until: new Date(NOW + 120 * MINUTE).toISOString(),
      }),
    ];
    expect(stateOf(concurrentOlderAndPostPauseWait, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 200 * MINUTE },
      draining: true,
    });
    expect(
      stateOf(
        [
          ...concurrentOlderAndPostPauseWait,
          event(45, "referee.turn", { reader: "judge-old", turn: 2, stopReason: "stop" }),
          event(44, "solve.started", { solve: "s-old-2", comparison: "g-1" }),
        ],
        writing,
        NOW,
      ),
    ).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 120 * MINUTE },
      draining: true,
    });
    const preBoundaryOnlyWait = [
      event(70, "comparison.started", { comparison: "g-1" }),
      event(69, "solve.started", { solve: "s-a-1", comparison: "g-1" }),
      event(68, "solve.started", { solve: "s-b-1", comparison: "g-1" }),
      event(67, "solve.finished", {
        solve: "s-a-1",
        ending: { outcome: "non-result", kind: "provider" },
      }),
      event(66, "campaign.waited", {
        for: "provider",
        solve: "s-a-1",
        until: new Date(NOW + 120 * MINUTE).toISOString(),
      }),
      event(65, "campaign.word", { word: "pause", after: "compacted", base: 0, why: "runs pause" }),
      event(64, "solve.compacted", { solve: "s-b-1" }),
      event(63, "solve.finished", { solve: "s-b-1" }),
    ];
    expect(stateOf(preBoundaryOnlyWait, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 120 * MINUTE },
      draining: true,
    });
    const twoAnonymousDuringBackgroundExam = [
      event(70, "comparison.started", { comparison: "g-1" }),
      event(69, "solve.started", { solve: "s-a-1", comparison: "g-1" }),
      event(68, "solve.started", { solve: "s-b-1", comparison: "g-1" }),
      event(67, "exam.started", { session: "e-1" }),
      event(65, "solve.finished", { solve: "s-a-1", ending: { outcome: "non-result", kind: "provider" } }),
      event(64, "solve.finished", { solve: "s-b-1", ending: { outcome: "non-result", kind: "provider" } }),
      provider(63, 5),
      provider(62, 120),
      event(40, "exam.finished", { session: "e-1" }),
    ];
    expect(stateOf(twoAnonymousDuringBackgroundExam, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 120 * MINUTE },
    });
    expect(
      stateOf(
        [
          ...twoAnonymousDuringBackgroundExam,
          event(10, "solve.started", { solve: "s-a-2", comparison: "g-1" }),
          event(5, "solve.started", { solve: "s-b-2", comparison: "g-1" }),
        ],
        writing,
        NOW,
      ).kind,
    ).toBe("live");
    const bufferedResetWait = [
      event(61, "campaign.waited", {
        for: "provider",
        until: new Date(NOW - 30_000).toISOString(),
        ms: 61 * MINUTE + 30_000,
      }),
    ];
    expect(stateOf(bufferedResetWait, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 30_000 },
    });
    const sameMsPostPauseWait = [
      event(60, "comparison.started", { comparison: "g-1" }),
      event(60, "campaign.word", { word: "pause", after: "compacted", base: 0, why: "runs pause" }),
      event(55, "solve.compacted", { solve: "s-same-1" }),
      event(55, "solve.finished", {
        solve: "s-same-1",
        ending: { outcome: "non-result", kind: "provider" },
      }),
      event(55, "campaign.waited", {
        for: "provider",
        solve: "s-same-1",
        until: new Date(NOW + 120 * MINUTE).toISOString(),
      }),
    ];
    expect(stateOf(sameMsPostPauseWait, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 120 * MINUTE },
      draining: true,
    });
    expect(
      stateOf(
        [
          event(60, "campaign.word", { word: "pause", after: "examined", base: 0, why: "runs pause" }),
          event(55, "exam.finished", { session: "e-1" }),
          event(55, "campaign.waited", {
            for: "provider",
            exam: "e-1",
            until: new Date(NOW + 120 * MINUTE).toISOString(),
          }),
        ],
        writing,
        NOW,
      ),
    ).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 120 * MINUTE },
      draining: true,
    });
    expect(
      stateOf(
        [
          event(60, "campaign.word", { word: "pause", after: "examined", base: 0, why: "runs pause" }),
          event(5, "exam.finished", { session: "e-1" }),
          event(5, "build.started", { session: "b-2" }),
        ],
        { writing: false, kept: true },
        NOW,
      ),
    ).toEqual({ kind: "kept" });
    const traceFilteredRun = copy("wri-test-trace-ack", null);
    const traceEvents: LogEvent[] = [
      event(90, "build.turn", { session: "b-1", turn: 1 }),
      event(85, "campaign.word", { word: "stop", why: "earlier stop" }),
      event(80, "campaign.ended", { ending: "stop", why: "earlier stop", answers: [1] }),
      event(60, "campaign.word", { word: "pause", after: "examined", base: 0, why: "runs pause" }),
      event(55, "exam.finished", { session: "e-1" }),
    ];
    writeFileSync(traceFilteredRun.path, `${traceEvents.map((row) => JSON.stringify(row)).join("\n")}\n`);
    writeFileSync(
      join(dirname(traceFilteredRun.path), "launch-run-1.json"),
      JSON.stringify({ at: at(70), flags: [] }),
    );
    const keptProcess = [
      { pid: 901, cwd: dir, args: ["bun", "tools/runs/cli.ts", "keep", traceFilteredRun.name, "--here"] },
    ];
    expect(runState(traceFilteredRun, read(traceFilteredRun.path), keptProcess, NOW)).toEqual({
      kind: "stopped",
      pause: { at: at(60), why: "runs pause" },
    });
    expect(runState(traceFilteredRun, read(traceFilteredRun.path, TRACE_KINDS), keptProcess, NOW)).toEqual({
      kind: "stopped",
      pause: { at: at(60), why: "runs pause" },
    });
    expect(liveHere("here", keptProcess, [traceFilteredRun])).toEqual([]);

    const examLoadEvents: LogEvent[] = [
      event(20, "exam.finished", { session: "e-1" }),
      event(15, "campaign.waited", {
        for: "provider",
        exam: "e-1",
        until: new Date(NOW + 90 * MINUTE).toISOString(),
      }),
      event(10, "campaign.waited", { load: 9.2, cores: 8, ms: 5000 }),
    ];
    expect(stateOf(examLoadEvents, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 90 * MINUTE },
    });

    const expiredPauseTurnRun = copy("wri-test-expired-pause-turn", null);
    const expiredPauseTurnEvents: LogEvent[] = [
      event(200, "campaign.word", { word: "pause", why: "ordinary pause" }),
      event(10, "build.turn", { session: "b-1", turn: 1 }),
    ];
    writeFileSync(
      expiredPauseTurnRun.path,
      `${expiredPauseTurnEvents.map((row) => JSON.stringify(row)).join("\n")}\n`,
    );
    writeFileSync(
      join(dirname(expiredPauseTurnRun.path), "launch-run-1.json"),
      JSON.stringify({ at: at(250), flags: [] }),
    );
    const expiredKeptProcess = [
      { pid: 902, cwd: dir, args: ["bun", "tools/runs/cli.ts", "keep", expiredPauseTurnRun.name, "--here"] },
    ];
    expect(runState(expiredPauseTurnRun, read(expiredPauseTurnRun.path), expiredKeptProcess, NOW)).toEqual({
      kind: "stopped",
      pause: { at: at(200), why: "ordinary pause" },
    });
    expect(
      runState(expiredPauseTurnRun, read(expiredPauseTurnRun.path, TRACE_KINDS), expiredKeptProcess, NOW),
    ).toEqual({
      kind: "stopped",
      pause: { at: at(200), why: "ordinary pause" },
    });
    expect(liveHere("here", expiredKeptProcess, [expiredPauseTurnRun])).toEqual([]);

    const trailingWordRun = copy("wri-test-ended-word", null);
    const trailingWordEvents: LogEvent[] = [
      event(40, "campaign.opened", { domain: "buffer" }),
      event(30, "solve.started", { solve: "s-1", comparison: "g-1" }),
      event(20, "campaign.ended", { ending: "budget", why: "out of budget" }),
      event(10, "campaign.word", { word: "tasks", count: 5 }),
    ];
    writeFileSync(
      trailingWordRun.path,
      `${trailingWordEvents.map((row) => JSON.stringify(row)).join("\n")}\n`,
    );
    const firstLook = pulse(trailingWordRun, trailingWordEvents, { writing: false, kept: false }, undefined, {
      now: NOW,
    });
    expect(firstLook.said.some((line) => line.includes("budget"))).toBe(true);
    const closedLook = pulse(
      trailingWordRun,
      trailingWordEvents,
      { writing: false, kept: false },
      { lines: 2, open: true, quiet: false, state: "live" },
      { now: NOW },
    );
    expect(closedLook.said.some((line) => line.includes("the process is gone"))).toBe(false);

    expect(runTriggers(indexOf(trailingWordEvents), []).some((t) => t.name === "ENDED AND WENT ON")).toBe(
      false,
    );
    expect(
      runTriggers(indexOf([...trailingWordEvents, event(5, "build.started", { session: "b-2" })]), []).some(
        (t) => t.name === "ENDED AND WENT ON",
      ),
    ).toBe(true);

    const reopenedRun = copy("wri-test-reopened-gone", null);
    const reopenedEvents: LogEvent[] = [
      event(50, "campaign.opened", { domain: "buffer" }),
      event(40, "campaign.ended", { ending: "budget", why: "out of budget" }),
      event(20, "campaign.opened", { domain: "buffer" }),
    ];
    writeFileSync(reopenedRun.path, `${reopenedEvents.map((row) => JSON.stringify(row)).join("\n")}\n`);
    const reopenedLook = pulse(
      reopenedRun,
      reopenedEvents,
      { writing: false, kept: false },
      { lines: 3, open: true, quiet: false, state: "live" },
      { now: NOW },
    );
    expect(reopenedLook.said.some((line) => line.includes("the process is gone"))).toBe(true);

    const untilRes = runSync(
      [
        capturedExecPath,
        join(import.meta.dir, "..", ".claude", "skills", "run-improvement-campaign", "scripts", "until.ts"),
        trailingWordRun.path,
        "--at",
        "harness.promoted:next",
      ],
      { timeout: 10_000 },
    );
    expect(untilRes.exitCode, decodeOutput(untilRes.stderr)).toBe(0);
    expect(decodeOutput(untilRes.stdout)).toContain("an ending before any bound");

    expect(stateOf([], writing, NOW).kind).toBe("live");

    const serialThenLoadAndExam: LogEvent[] = [
      event(30, "build.started", { session: "b-1" }),
      event(25, "campaign.waited", {
        for: "provider",
        until: new Date(NOW + 90 * MINUTE).toISOString(),
      }),
      event(20, "campaign.waited", { load: 9.2, cores: 8, ms: 5000 }),
      event(15, "campaign.waited", {
        for: "provider",
        exam: "e-1",
        until: new Date(NOW + 5 * MINUTE).toISOString(),
      }),
    ];
    expect(stateOf(serialThenLoadAndExam, writing, NOW)).toEqual({
      kind: "waiting",
      kept: false,
      wait: { for: "provider", until: NOW + 90 * MINUTE },
    });

    const shadowedOrdPauseRun = copy("wri-test-shadowed-ord-pause", null);
    const shadowedOrdPauseEvents: LogEvent[] = [
      event(15, "campaign.opened", { domain: "buffer" }),
      event(10, "campaign.word", { word: "pause", why: "ordinary pause" }),
      event(8, "campaign.word", { word: "pause", after: "examined", base: 0, why: "bounded pause" }),
      event(7, "exam.finished", { session: "e-1" }),
    ];
    writeFileSync(
      shadowedOrdPauseRun.path,
      `${shadowedOrdPauseEvents.map((row) => JSON.stringify(row)).join("\n")}\n`,
    );
    const shadowedLook = pulse(
      shadowedOrdPauseRun,
      shadowedOrdPauseEvents,
      { writing: true, kept: false },
      undefined,
      { now: NOW },
    );
    expect(shadowedLook.status).toContain("pause armed");
  });
});
