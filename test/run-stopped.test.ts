import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type EventKind, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { mkdtempSync, rmSync } from "#src/meta/filesystem.ts";
import { type JsonObject, keyIfDefined, keysIf } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { join } from "#src/meta/path.ts";
import { capturedExecPath } from "#src/meta/process.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { recordStop } from "../tools/runs/manage.ts";
import { onStatus, pulse } from "../tools/runs/pulse.ts";
import {
  type Life,
  liveHere,
  runState,
  type RunState,
  stateOf,
  stillRunning,
} from "../tools/runs/receipt.ts";
import type { Run } from "../tools/runs/registry.ts";
import { indexOf } from "../tools/wri/folds.ts";
import { runTriggers } from "../tools/wri/signals.ts";
import { lay } from "./helpers/lay.ts";

const NOW = Date.parse("2026-11-09T12:00:00.000Z");
const MINUTE = 60_000;
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * MINUTE).toISOString();
const event = (minutesAgo: number, kind: EventKind, data: JsonObject = {}): LogEvent => ({
  at: at(minutesAgo),
  kind,
  data,
});
const provider = (minutesAgo: number, untilIn: number, seat?: JsonObject) =>
  event(minutesAgo, "campaign.waited", {
    for: "provider",
    ms: (minutesAgo + untilIn) * MINUTE,
    ...(seat ?? { build: "b-1" }),
  });
const loaded = (minutesAgo: number) =>
  event(minutesAgo, "campaign.waited", { load: 9.2, cores: 8, ms: 5000 });
const build = (minutesAgo: number) => event(minutesAgo, "build.started", { session: "b-1" });
const built = (minutesAgo: number) => event(minutesAgo, "build.finished", { session: "b-1" });
const examined = (minutesAgo: number) => event(minutesAgo, "exam.finished", { session: "e-1" });
const pause = (minutesAgo: number, after?: string, why = "runs pause") =>
  event(minutesAgo, "campaign.word", {
    word: "pause",
    why,
    ...keyIfDefined("after", after),
    ...keysIf(after !== undefined && after !== "ablation", () => ({ base: 0 })),
  });
const ended = (minutesAgo: number, ending: string) => event(minutesAgo, "campaign.ended", { ending });
const begun = (minutesAgo: number, solve: string) => event(minutesAgo, "solve.started", { solve });
const lost = (minutesAgo: number, solve: string, kind = "provider") =>
  event(minutesAgo, "solve.finished", { solve, ending: { outcome: "non-result", kind } });
const judged = (minutesAgo: number, reader: string) =>
  event(minutesAgo, "referee.turn", { reader, turn: 1, stopReason: "stop" });
const budget = (minutesAgo: number) => event(minutesAgo, "campaign.word", { word: "budget", dollars: 500 });

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ana-run-stopped-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface Beside {
  readonly events?: readonly LogEvent[];
  readonly observation?: { open: boolean; kept?: boolean };
  readonly archived?: string;
  readonly launched?: string;
}

function copy(name: string, { events = [], observation, archived, launched }: Beside = {}): Run {
  const receipt = { at: launched, pid: 1, flags: [], envFile: null, commit: "abc", dirty: false };
  lay(join(dir, name), {
    "log.jsonl": events.map((row) => `${JSON.stringify(row)}\n`).join(""),
    ...(observation && { "observation.json": JSON.stringify({ ...observation, stderr: null }) }),
    ...(launched !== undefined && { "launch-run-1.json": JSON.stringify({ ...receipt, load: 0, cores: 1 }) }),
  });
  const path = join(dir, name, "log.jsonl");
  return { name, tree: dir, path, end: "comparison.reported", ...keyIfDefined("archived", archived) };
}
const keeping = (name: string) => ({
  pid: 101.5,
  cwd: dir,
  args: ["bun", "/x/tools/runs/cli.ts", "keep", name, "--here"],
});

describe("whether a campaign may still write its log", () => {
  it("reads a peer's copy by the observation its last fetch kept, and this machine's own by its processes", () => {
    for (const [running, archived, observation] of [
      [true, "peer", { open: true }],
      [false, "peer", { open: false }],
      [true, "peer", { open: false, kept: true }],
      [false, "peer", { open: false, kept: false }],
      [false, "here", { open: true }],
      [false, undefined, { open: true }],
    ] as const) {
      const run = copy("wri-test-copy", { observation, ...keyIfDefined("archived", archived) });
      expect(stillRunning(run, [])).toBe(running);
    }
    const run = copy("wri-test-written");
    const args = ["bun", "/x/tools/campaign/harness-builder.ts", "--name", run.name];
    expect(stillRunning({ ...run, tree: "/x" }, [{ pid: 1, cwd: dir, args }])).toBe(true);
    expect(stillRunning(run, [keeping(run.name)])).toBe(true);
    expect(stillRunning(run, [keeping("another-run")])).toBe(false);
  });

  it("shows a closed campaign for a day and a closed test run never", () => {
    const day = 24 * 60 * MINUTE;
    for (const [name, writing, age, shown] of [
      ["jobstat-r1", "closed", day, true],
      ["jobstat-r1", "closed", day + 1, false],
      ["test-r1", "closed", 0, false],
      ["test-r1", "open", 0, true],
    ] as const)
      expect(onStatus({ ...copy("wri-test-shown"), name }, writing, age)).toBe(shown);
  });
});

describe("where a run stands, in one fold every reader shares", () => {
  const WRITING = { writing: true, kept: false };
  const KEPT = { writing: false, kept: true };
  const CLOSED = { writing: false, kept: false };
  const MOVED = { ...KEPT, afterMove: true };
  const LIVE = { kind: "live", kept: false } as const;
  const waits = (untilIn: number, draining = false): RunState => ({
    kind: "waiting",
    kept: false,
    wait: { for: "provider", until: NOW + untilIn * MINUTE },
    ...keysIf(draining, () => ({ draining: true as const })),
  });
  const quiet = (minutesAgo: number): RunState => ({
    kind: "quiet",
    kept: false,
    since: NOW - minutesAgo * MINUTE,
  });
  const paused = (minutesAgo: number, why = "runs pause"): RunState => ({
    kind: "stopped",
    pause: { at: at(minutesAgo), why },
  });
  const over = (ending: string): RunState => ({ kind: "ended", ending });

  const called = [provider(5, 90), event(4, "exam.call"), event(3, "exam.turn", { stopReason: "error" })];
  const parallel = [
    begun(65, "s-a-1"),
    begun(64, "s-b-1"),
    lost(62, "s-b-1", "sandbox-crash"),
    begun(62, "s-b-2"),
    lost(61, "s-a-1"),
    provider(60, 90, { solve: "s-a-1" }),
    event(59, "solve.turn", { solve: "s-b-2", stopReason: "toolUse" }),
    lost(59, "s-b-2", "sandbox-crash"),
    begun(58, "s-b-3"),
    begun(58, "s-c-1"),
    event(57, "solve.turn", { solve: "s-c-1", stopReason: "stop" }),
    event(57, "solve.finished", { solve: "s-c-1" }),
  ];
  const overlapping = [
    begun(65, "s-a-1"),
    begun(64, "s-b-1"),
    lost(61, "s-a-1"),
    provider(60, 180, { solve: "s-a-1" }),
    lost(59, "s-b-1"),
    provider(58, 30, { solve: "s-b-1" }),
    event(20, "solve.compacted", { solve: "s-b-1" }),
    judged(15, "r-b-1"),
    event(14, "referee.finding", { solve: "s-b-1", verdict: "solver-fail" }),
    event(13, "condition.recorded", { condition: "c-1" }),
    begun(10, "s-b-2"),
  ];
  const refereed = [
    event(65, "comparison.started", { comparison: "g-1" }),
    provider(60, 120, { referee: "r-a-1" }),
    judged(55, "r-b-1"),
    provider(54, 15, { solve: "s-c-1" }),
  ];
  const practising = [
    build(70),
    event(68, "exam.started", { session: "e-1" }),
    begun(65, "s-p-1"),
    lost(61, "s-p-1"),
    provider(60, 120, { solve: "s-p-1" }),
    event(40, "campaign.move", { move: "examine", code: "led", why: "background top-up" }),
    examined(25),
    event(20, "campaign.move", { move: "prepare", code: "practice", why: "release practice owed" }),
    budget(15),
  ];
  const examining = [
    build(70),
    event(67, "exam.started", { session: "e-1" }),
    provider(65, 90, { exam: "e-1" }),
    event(10, "build.turn", { session: "b-1", stopReason: "toolUse" }),
  ];
  const drained = [
    event(70, "comparison.started", { comparison: "g-1" }),
    pause(60, "compacted"),
    event(55, "solve.compacted", { solve: "s-1" }),
    lost(50, "s-1"),
    provider(49, 120, { solve: "s-1" }),
  ];
  const crossing = [
    event(70, "comparison.started", { comparison: "g-1" }),
    begun(64, "s-old-1"),
    lost(63, "s-old-1"),
    provider(62, 180, { solve: "s-old-1" }),
    provider(61, 200, { referee: "judge-old" }),
    ...drained.slice(1),
  ];
  const masked = [provider(60, 120), pause(59, "ablation", "ablation"), pause(57, undefined, "next")];
  const overtaken = [provider(60, 90), pause(59)];
  const expired = [pause(120), provider(30, 60)];

  const STANDS: readonly (readonly [
    what: string,
    events: readonly LogEvent[],
    life: Life,
    state: RunState,
    from?: number,
    since?: number,
  ])[] = [
    ["a writer is live, whatever its log says", [ended(1, "budget")], WRITING, LIVE],
    ["a kept writer is live", [build(1)], { writing: true, kept: true }, { ...LIVE, kept: true }],
    ["an empty log of a writer is live", [], WRITING, LIVE],
    ["a keeper alone is kept", [], KEPT, { kind: "kept" }],
    [
      "a keeper goes on after the environment",
      [ended(1, "environment")],
      KEPT,
      { kind: "kept", ending: "environment" },
    ],
    ["an ending counts once nothing writes", [ended(1, "budget")], CLOSED, over("budget")],
    ["nothing writes and nothing ended", [build(1)], CLOSED, { kind: "stopped" }],
    ["a pause left to this launch", [pause(3), build(2)], CLOSED, paused(3)],
    ["a pause left to an earlier launch", [pause(3), build(2)], CLOSED, { kind: "stopped" }, 1],
    ["an ending after a pause", [pause(3), build(2), ended(1, "stop")], CLOSED, over("stop")],
    ["a word after an ending", [ended(10, "stop"), budget(5)], KEPT, over("stop")],

    ["a wait stands through calls and failed turns", called, WRITING, waits(90)],
    ["a wait stands through an unreached pause", [...called, pause(1, "reported")], WRITING, waits(90)],
    ["a pause at once ends a wait", [...called, pause(1)], WRITING, LIVE],
    ["a new build ends a wait", [provider(5, 90), pause(1, "reported"), build(1)], WRITING, LIVE],
    ["a wait of an earlier launch is over", called, WRITING, LIVE, 1],
    ["a wait for the machine's load is none", [loaded(5)], WRITING, LIVE],
    ["a wait reaches its last half minute", [provider(61, 0.5)], WRITING, waits(0.5)],
    ["a wait past its bound", [provider(60, -5)], WRITING, LIVE],
    ["a wait past its bound for long", [provider(60, -25), pause(1, "reported")], WRITING, quiet(25)],

    ["a silent writer", [build(25)], WRITING, quiet(25)],
    ["a word is no sign of life", [build(25), pause(1, "reported")], WRITING, quiet(25)],
    ["silence is counted from this launch", [provider(60, 90), pause(1, "reported")], WRITING, LIVE, 1],
    [
      "a launch that long ago without an event",
      [provider(60, 90), pause(1, "reported")],
      WRITING,
      quiet(25),
      1,
      NOW - 25 * MINUTE,
    ],
    ["a pause during a wait", [provider(60, 90), pause(1)], WRITING, LIVE],
    ["a pause during a wait, long ago", [provider(60, 90), pause(25)], WRITING, quiet(25)],
    ["a pause during a wait that is nearly over", [provider(60, 1), pause(25)], WRITING, quiet(25)],
    ["a pause during a wait that is over", [provider(60, -1), pause(25)], WRITING, quiet(25)],
    ["a build after a wait", [provider(50, 90), build(25)], WRITING, quiet(25)],
    ["a build after a wait that is over", [provider(60, -5), build(30)], WRITING, quiet(30)],

    ["a pause that ran out no longer ends a wait", expired, WRITING, waits(60)],
    ["a pause that ran out no longer stops a keeper", expired, KEPT, { kind: "kept" }],
    ["a pause two minutes old does", [pause(2), provider(1, 60)], WRITING, LIVE],
    ["a pause overtaken by its wait", overtaken, WRITING, waits(90)],
    ["a pause overtaken by its wait, between two starts", overtaken, MOVED, { kind: "kept" }],
    ["a pause and a failure", [provider(60, 90), pause(25), ended(24, "environment")], KEPT, paused(25)],
    [
      "a pause after a session, reached",
      [build(10), pause(8, "examined"), examined(7), built(6)],
      KEPT,
      paused(8),
    ],
    [
      "a pause after a session, passed by a new one",
      [pause(60, "examined"), examined(5), build(5)],
      KEPT,
      { kind: "kept" },
    ],
    ["an ablation's pause", [build(10), pause(8, "ablation"), built(6)], KEPT, paused(8)],
    ["an old pause at a session's end", [pause(120), built(119)], KEPT, paused(120)],
    ["an ablation's pause masked by a later one", masked, WRITING, quiet(59)],
    ["an ablation's pause masked by a later one, between two starts", masked, MOVED, paused(59, "ablation")],

    ["other solves go on beside a waiting one", parallel, WRITING, waits(90)],
    ["the waiting solve itself goes on", [...parallel, begun(10, "s-a-2")], WRITING, LIVE],
    ["the later of two waits stands", overlapping, WRITING, waits(180)],
    [
      "a report ends every solve's wait",
      [...overlapping, event(5, "comparison.reported", { comparison: "g-1" })],
      WRITING,
      LIVE,
    ],
    ["another Judge goes on beside a waiting one", refereed, WRITING, waits(120)],
    ["the waiting Judge itself goes on", [...refereed, judged(20, "r-a-1")], WRITING, waits(15)],
    ["an exam and moves beside a waiting practice solve", practising, WRITING, waits(120)],
    ["the next practice solve", [...practising, begun(12, "s-p-2")], WRITING, LIVE],
    ["the end of its build", [...practising, built(10)], WRITING, LIVE],
    ["a build beside a waiting exam", examining, WRITING, waits(90)],
    [
      "the waiting exam itself goes on",
      [...examining, event(5, "exam.turn", { session: "e-1", stopReason: "stop" })],
      WRITING,
      LIVE,
    ],
    [
      "a wait for load after an exam's wait",
      [examined(20), provider(15, 90, { exam: "e-1" }), loaded(10)],
      WRITING,
      waits(90),
    ],
    [
      "a wait for load and an exam's shorter wait after a build's",
      [build(30), provider(25, 90), loaded(20), provider(15, 5, { exam: "e-1" })],
      WRITING,
      waits(90),
    ],

    ["a wait after a reached pause drains", drained, WRITING, waits(120, true)],
    ["a reached pause between two starts", drained, KEPT, paused(60)],
    ["a wait from before the pause and one after it", crossing, WRITING, waits(200, true)],
    [
      "the seats of the older waits went on",
      [...crossing, judged(45, "judge-old"), begun(44, "s-old-2")],
      WRITING,
      waits(120, true),
    ],
    [
      "only a wait from before the pause",
      [
        begun(69, "s-a-1"),
        begun(68, "s-b-1"),
        lost(67, "s-a-1"),
        provider(66, 120, { solve: "s-a-1" }),
        pause(65, "compacted"),
        event(64, "solve.compacted", { solve: "s-b-1" }),
        event(63, "solve.finished", { solve: "s-b-1" }),
      ],
      WRITING,
      waits(120, true),
    ],
    [
      "a pause, its bound and a wait in one millisecond",
      [
        event(60, "comparison.started"),
        pause(60, "compacted"),
        event(55, "solve.compacted", { solve: "s-1" }),
        lost(55, "s-1"),
        provider(55, 120, { solve: "s-1" }),
      ],
      WRITING,
      waits(120, true),
    ],
    [
      "an exam's wait at the pause it reached",
      [pause(60, "examined"), examined(55), provider(55, 120, { exam: "e-1" })],
      WRITING,
      waits(120, true),
    ],
  ];
  for (const [what, events, life, state, from, since] of STANDS)
    it(what, () => {
      expect(stateOf(events, life, NOW, from, since)).toEqual(state);
    });

  it("keeps the network's wait too, by its own bound", () => {
    const network = event(5, "campaign.waited", { for: "network", ms: 10 * MINUTE });
    expect(stateOf([network], WRITING, NOW)).toMatchObject({
      kind: "waiting",
      wait: { for: "network", until: NOW + 5 * MINUTE },
    });
  });

  it("records a stop over a pause that no longer holds, and none over one that does", () => {
    for (const [name, events, recorded] of [
      ["expired", expired, true],
      ["overtaken", overtaken, true],
      ["masked", masked, false],
    ] as const)
      expect(recordStop(copy(name, { events }), NOW)).toBe(recorded);
  });

  it("reads the launch from its receipt, and the whole log where the receipt names no time", () => {
    const [ablation, finished] = [pause(20, "ablation", "ablation"), built(10)];
    const resumed = [pause(60, "ablation", "ablation"), built(59), build(15), ended(10, "environment")];
    const run = copy("bad-receipt", { launched: "bad" });
    expect(runState(run, [ablation, finished], [], NOW)).toEqual(paused(20, "ablation"));
    expect(runState(run, resumed, [], NOW)).toEqual(over("environment"));
    for (const [name, launched, events, state] of [
      [
        "traced",
        at(70),
        [
          event(90, "build.turn", { session: "b-1", turn: 1 }),
          event(85, "campaign.word", { word: "stop", why: "earlier stop" }),
          event(80, "campaign.ended", { ending: "stop", why: "earlier stop", answers: [1] }),
          pause(60, "examined"),
          examined(55),
        ],
        paused(60),
      ],
      ["expired", at(250), [pause(200), event(10, "build.turn", { session: "b-1", turn: 1 })], paused(200)],
    ] as const) {
      const kept = copy(name, { events, launched });
      for (const without of [undefined, TRACE_KINDS])
        expect(runState(kept, read(kept.path, without), [keeping(name)], NOW)).toEqual(state);
      expect(liveHere("here", [keeping(name)], [kept])).toEqual([]);
    }
  });
});

describe("what a look at a run says", () => {
  const LAST = { open: true, quiet: false, state: "live" } as const;
  const look = (events: LogEvent[], writing: boolean, seen?: number) =>
    pulse(
      copy("wri-test-looked", { events }),
      events,
      { writing, kept: false },
      seen === undefined ? undefined : { ...LAST, lines: seen },
      { now: NOW },
    );
  const pair = (fresh: string, old: string) => ({ old, fresh, starter: "s" });
  const closed = [
    event(40, "campaign.opened", { domain: "buffer" }),
    event(30, "solve.started", { solve: "s-1", comparison: "g-1" }),
    event(29, "comparison.started", { session: "g-1", ...pair("h1", "s") }),
    event(28, "harness.promoted", { from: "s", harness: "h1" }),
    event(27, "comparison.started", { session: "g-2", ...pair("s", "h1") }),
    event(26, "comparison.reported", {
      session: "g-2",
      ...pair("s", "h1"),
      reading: "no-step",
      level: 0.02,
      scored: { wins: 0, losses: 6, ties: 0, differences: [-1, -1, -1, -1, -1, -1] },
    }),
    event(20, "campaign.ended", { ending: "budget", why: "out of budget" }),
    event(10, "campaign.word", { word: "tasks", count: 5 }),
  ];

  it("names an ending once, a process that is gone after a reopening, and an armed pause", () => {
    const first = look(closed, false);
    expect(first.said.join("\n")).toContain("budget");
    expect(first.status).toContain("1 promoted, 1 confirmed");
    const GONE = "the process is gone";
    expect(look(closed, false, 2).said.join("\n")).not.toContain(GONE);
    const opened = (minutesAgo: number) => event(minutesAgo, "campaign.opened", { domain: "buffer" });
    expect(look([opened(50), ended(40, "budget"), opened(20)], false, 3).said.join("\n")).toContain(GONE);
    const armed = [opened(15), pause(10), pause(8, "examined"), examined(7)];
    expect(look(armed, true).status).toContain("pause armed");
  });

  it("sees work after an ending, and no word as work", () => {
    const wentOn = (events: LogEvent[]) =>
      runTriggers(indexOf(events), []).some(({ name }) => name === "ENDED AND WENT ON");
    expect(wentOn(closed)).toBe(false);
    expect(wentOn([...closed, event(5, "build.started", { session: "b-2" })])).toBe(true);
  });

  it("ends a wait for a bound that an ending cut off", () => {
    const until = join(import.meta.dir, "../.claude/skills/run-improvement-campaign/scripts/until.ts");
    const { path } = copy("wri-test-ended-word", { events: closed });
    const ran = runSync([capturedExecPath, until, path, "--at", "harness.promoted:next"], {
      timeout: 10_000,
    });
    expect(ran.exitCode, decodeOutput(ran.stderr)).toBe(0);
    expect(decodeOutput(ran.stdout)).toContain("an ending before any bound");
  });
});
