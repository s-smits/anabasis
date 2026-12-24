import { afterAll, describe, expect, it } from "bun:test";
import type { EventKind, LogEvent } from "../src/kernel/log.ts";
import { readFileSync, rmSync } from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { join } from "../src/meta/path.ts";
import { capturedExecPath, capturedSpawn } from "../src/meta/process.ts";
import { seats } from "../tools/runs/fresh.ts";
import { keeperOf, nextLogin, roomFor } from "../tools/runs/keep.ts";
import { type Live, standingWaits, stateOf } from "../tools/runs/receipt.ts";
import { billsLogin, fiveHourWith, type Reading } from "../tools/runs/logins.ts";
import { type Started, type StartGuard, WAIT_HOURS } from "../tools/runs/manage.ts";
import { fakeHosts } from "./helpers/fake-hosts.ts";
import { lay } from "./helpers/lay.ts";
import { logged } from "./helpers/logged.ts";

const NOW = Date.parse("2026-10-15T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const OPUS = "claude/claude-opus-5-5";
const [GPT, API] = ["openai-codex/gpt-6.2-sol", "openai/gpt-5"];
const at = (minutes: number): string => new Date(NOW + minutes * MINUTE).toISOString();
const event = (kind: EventKind, data: JsonObject, minutes = 0): LogEvent => logged(at(minutes), kind, data);
const waited = (hours: number, reason = "provider", seat?: JsonObject) =>
  event("campaign.waited", {
    for: reason,
    until: at(hours * 60),
    ms: hours * HOUR,
    ...(seat ?? { exam: "x-1" }),
  });
const ended = (ending: string, why = "") => event("campaign.ended", { ending, why });
const word = (data: JsonObject) => event("campaign.word", data);
const PAUSE = word({ word: "pause", why: "runs pause" });
const openedBy = (models: { examiner?: string; reviewer?: string; solver?: string } = {}) =>
  event("campaign.opened", {
    seats: {
      builder: { model: OPUS, effort: "high" },
      examiner: { model: models.examiner ?? OPUS, effort: "high" },
      reviewer: { model: models.reviewer ?? OPUS, effort: "medium" },
    },
    solver: { model: models.solver ?? OPUS, effort: "medium" },
  });

const fixtures: string[] = [];
afterAll(() => {
  for (const root of fixtures) rmSync(root, { recursive: true, force: true });
});

it("reports a wait until the seat that waits goes on, whatever the others do", () => {
  const owners: JsonObject[] = [
    { solve: "g-a-1" },
    { referee: "r-1" },
    { exam: "x-1" },
    { build: "b-1" },
    {},
  ];
  const waits = owners.map((seat, i) => waited(i + 1, "provider", seat));
  for (const [next, left] of [
    [word({ word: "tasks" }), [1, 2, 3, 4, 5]],
    [event("exam.call", { session: "x-1" }), [1, 2, 3, 4, 5]],
    [event("exam.turn", { session: "x-1", stopReason: "error" }), [1, 2, 3, 4, 5]],
    [event("campaign.waited", { task: "t-1", ms: HOUR }), [1, 2, 3, 4, 5]],
    [event("solve.turn", { solve: "g-a-1" }), [1, 2, 3, 4]],
    [event("solve.started", { solve: "g-b-2" }), [1, 2, 3, 4]],
    [event("solve.started", { solve: "g-a-2" }), [2, 3, 4]],
    [event("referee.turn", { reader: "r-2" }), [1, 2, 3, 4]],
    [event("referee.turn", { reader: "r-1" }), [1, 3, 4]],
    [event("exam.started", { session: "x-2" }), [1, 2, 4]],
    [event("draft.started", { session: "d-2" }), [1, 2, 4]],
    [event("build.turn", { session: "b-1" }), [1, 2, 3]],
    [event("comparison.reported", { comparison: "g" }), [3, 4]],
    [event("build.finished", { session: "b-1" }), [3]],
    [ended("budget"), []],
  ] as const) {
    const standing = standingWaits([...waits, next]).map(({ wait }) => (wait.until - NOW) / HOUR);
    expect([next.kind, standing]).toEqual([next.kind, [...left]]);
  }
});

const read = (login: string, week: number, five = 10, reset = 1): Reading => ({
  login,
  plain: false,
  via: "ratelimit-headers",
  fiveHour: { pct: five, resetsAt: at(240), status: "allowed" },
  sevenDay: { pct: week, resetsAt: at(reset * 60), status: "allowed" },
  notes: [],
});

it("leaves a login at its live-run cap across the fleet, and waits while a host goes uncounted", async () => {
  const live = [1, 2].map((n) => ({ name: `run-${n}`, login: "2", host: n === 1 ? "here" : "m1" }));
  const on = {
    read: async (wanted: readonly string[]) =>
      [read("2", 10), read("3", 50, 10, 40)].filter(({ login }) => wanted.includes(login)),
    env: { ANA_LOGIN_RUNS: "2" },
    now: NOW,
  };
  const logins = async (runs: typeof live, unasked: string[] = []) =>
    (await roomFor(["2", "3"], new Set(), { live: runs, unasked }, on)).logins;
  expect(await logins(live)).toEqual(["3"]);
  expect(await logins(live.slice(1))).toEqual(["2", "3"]);
  expect(await logins([], ["m1"])).toEqual([]);
});

it("reads a login's five hours with a run added: a live login's pace shared over its runs, an idle one by its window", () => {
  const five = (pct: number | null, hoursLeft: number | null): Reading => ({
    ...read("2", 10),
    fiveHour: { pct, resetsAt: hoursLeft === null ? null : at(hoursLeft * 60) },
  });
  const rows: [Reading, number, number | null][] = [
    [five(20, 4), 2, 140],
    [five(10, 4), 2, 70],
    [five(0, null), 0, 75],
    [five(0, 5), 0, 75],
    [five(60, 1), 0, 75],
    [five(60, 4), 0, 120],
    [{ login: "2", plain: false, error: "unauthorized" }, 0, null],
    [five(null, 4), 0, null],
    [five(30, null), 1, null],
  ];
  for (const [reading, runs, expected] of rows) {
    const said = fiveHourWith(reading, runs, NOW);
    if (expected === null) expect(said).toBeNull();
    else expect(said).toBeCloseTo(expected);
  }
  expect(fiveHourWith(five(90, 0.01), 3, NOW)).toBeLessThan(100);
});

const BUILDER = `--builder=${OPUS}`;
type Hands = Parameters<typeof keeperOf>[3];
const LAUNCH: ReturnType<Hands["last"]> = { at: at(-360), pid: 4242, login: "2", flags: [BUILDER] };
const OWNED = { launch: LAUNCH, writers: [4242] };
interface Kept {
  events: readonly LogEvent[];
  open: boolean;
  otherKeeper: boolean;
  launched: number;
  launch: ReturnType<Hands["last"]>;
  writers: readonly number[] | null;
  pool: readonly string[];
  readings: readonly Reading[];
  live: Live[];
  unasked: string[];
  refusal: string;
  starts: (Started | Error)[];
  clock: number | null;
  onCheck: () => void;
  onStop: () => void;
}

function scripted(given: Partial<Kept> = {}) {
  const state: Kept = {
    events: [waited(40)],
    open: true,
    otherKeeper: false,
    launched: 0,
    launch: { ...LAUNCH, at: null, pid: null },
    writers: null,
    pool: ["2", "3", "4"],
    readings: [read("3", 10), read("4", 10, 10, 2)],
    live: [],
    unasked: [],
    refusal: "",
    starts: [],
    clock: null,
    onCheck: () => undefined,
    onStop: () => undefined,
    ...given,
  };
  const did = { asked: 0, acted: new Array<string>(), said: [""], guards: new Array<StartGuard>() };
  const look = keeperOf("sample", async () => state.pool, Number(WAIT_HOURS) * HOUR, {
    events: () => state.events,
    stands: (events, now, afterMove) =>
      stateOf(
        events,
        { writing: state.open, kept: state.otherKeeper, ...(afterMove ? { afterMove } : {}) },
        now,
        state.launched,
        state.launch.at === null ? undefined : Date.parse(state.launch.at),
      ),
    launched: () => state.launched,
    last: () => state.launch,
    writers: () => state.writers,
    fleet: async () => ({ live: state.live, unasked: state.unasked }),
    read: async (wanted) => {
      did.asked += wanted.length > 0 ? 1 : 0;
      return state.readings.filter(({ login }) => wanted.includes(login));
    },
    checkStart: async () => {
      if (state.refusal !== "") throw new Error(state.refusal);
      state.onCheck();
    },
    stop: async (pids) => {
      did.acted.push(["stop", ...(pids ?? [])].join(" "));
      state.open = false;
      if (state.writers !== null) state.writers = [];
      state.onStop();
    },
    start: async (to, guard) => {
      did.acted.push(`start ${to ?? "none"}`);
      did.guards.push(guard);
      const started = state.starts.shift() ?? "running";
      if (started instanceof Error) throw started;
      return started;
    },
    say: (line) => {
      did.said.push(line);
    },
    clock: () => state.clock,
    env: { ANA_LOGIN_RUNS: "2" },
  });
  return { state, did, look };
}
const MOVED = ["stop", "start 3"];
const looked = async (given: Partial<Kept>) => {
  const { did, look } = scripted(given);
  const done = await look(NOW);
  return { done, ...did, last: did.said.at(-1) ?? "" };
};

describe("a keeper's looks, scripted", () => {
  const closed = { open: false };
  const kept = { open: false, otherKeeper: true };
  const builds = (more: JsonObject = {}) => event("build.started", { session: "b-1", ...more });
  const calls = event("exam.call", { session: "x-1" });
  const crashed = [event("build.finished", { session: "b-1", ended: "crashed" }), ended("environment")];
  const pausedBy = (why: string) => `paused (${why}): kept no longer`;
  const LOST = "lost its Builder conversation: kept no longer";
  const ABLATION = "--ablation (4 comparisons, 0 promotions)";
  const REPORTED = "runs pause --after reported";
  const refused = (kind: "build" | "exam", stopReason: string) =>
    event(`${kind}.turn`, { session: kind === "exam" ? "x-1" : "b-1", stopReason });
  type Look = [string, LogEvent[], Partial<Kept>, does: string[] | "done", says?: string];
  const rows: Look[] = [
    ["a provider wait past its bound", [waited(Number(WAIT_HOURS) + 0.01)], {}, MOVED],
    ["a wait of exactly the bound", [waited(Number(WAIT_HOURS))], {}, []],
    ["a wait for the machine", [waited(5, "load")], {}, []],
    ["a waiting seat that failed again", [waited(2), calls, refused("exam", "error")], {}, MOVED],
    ["a waiting seat that went on", [waited(2), refused("exam", "toolUse")], {}, []],
    ["a wait from before the last launch", [waited(2), calls], { launched: 1 }, []],
    ["a wait no seat is named for", [waited(2, "provider", {})], {}, []],
    ["a live run without a wait", [], {}, []],
    ["an interrupted run", [event("exam.started", { session: "x-1" })], closed, ["start 2"]],
    ["a run its environment ended", [ended("environment")], closed, ["start 2"]],
    ["a kept run a limit cut", [waited(2)], kept, ["start 2"]],
    ["a kept run its environment ended", [waited(2), ended("environment")], kept, ["start 2"]],
    ...["budget", "stop", "operator", "finished", "no-room", "exam", "revise"].flatMap((ending) =>
      [closed, kept].map((life): Look => [
        ending,
        [ended(ending)],
        life,
        "done",
        `ended on ${ending}: kept no longer`,
      ]),
    ),
    [
      "a pause that was reached",
      [
        word({ word: "pause", why: REPORTED, after: "reported", base: 0 }),
        event("comparison.reported", { session: "g-1", reading: "no-step" }),
      ],
      kept,
      "done",
      pausedBy(REPORTED),
    ],
    [
      "an ablation's pause",
      [word({ word: "pause", why: ABLATION, after: "ablation" })],
      kept,
      "done",
      pausedBy(ABLATION),
    ],
    ["a durable Builder's open writer", [builds({ durable: true }), waited(40)], {}, []],
    ["a durable Builder after its writer", [builds({ durable: true }), waited(40)], closed, ["start 2"]],
    ["a Builder that waits", [waited(5, "provider", { build: "b-1" }), builds()], {}, []],
    ["a Builder's open conversation", [builds(), waited(40)], { launched: 1 }, []],
    ...[false, true].flatMap((otherKeeper): Look[] => [
      ["a Builder at work", [builds(), waited(40)], { otherKeeper }, []],
      ["a Builder cut off", [builds(), waited(40)], { ...closed, otherKeeper }, "done", LOST],
      ["a Builder that crashed", [builds(), waited(40), ...crashed], { ...closed, otherKeeper }, "done"],
    ]),
    [
      "a bounded pause that still drains a wait",
      [
        event("comparison.started", { comparison: "g-1" }, -350),
        event("campaign.word", { word: "pause", after: "compacted", base: 0, why: "runs pause" }, -340),
        event("solve.compacted", { solve: "s-1" }, -335),
        event("campaign.waited", { for: "provider", solve: "s-1", until: at(240), ms: 570 * MINUTE }, -330),
      ],
      { otherKeeper: true, ...OWNED },
      [],
    ],
    [
      "a refusal the operator raised the budget after",
      [
        event("build.turn", { session: "b-1", error: "authentication required" }, -3),
        event("campaign.ended", { ending: "environment", why: "authentication required" }, -2),
        event("campaign.word", { word: "budget", dollars: 500 }, -1),
      ],
      closed,
      ["start 3"],
    ],
  ];
  it.each(rows)("%s", async (_what, ...row) => {
    const [events, given, does, says = ""] = row;
    const { done, acted, asked, last } = await looked({ ...given, events });
    expect([done, acted]).toEqual(does === "done" ? [true, []] : [false, [...does]]);
    if (acted.length === 0) expect(asked).toBe(0);
    expect(last).toContain(says);
  });

  it("looks again after its check and after its stop, and acts on what then stands", async () => {
    const midCheck = scripted();
    midCheck.state.onCheck = () => {
      midCheck.state.events = [waited(40), PAUSE];
    };
    expect([await midCheck.look(NOW), midCheck.did.acted]).toEqual([false, []]);
    midCheck.state.open = false;
    expect([await midCheck.look(NOW), midCheck.did.acted]).toEqual([true, []]);
    expect(midCheck.did.said.at(-1)).toContain(pausedBy("runs pause"));

    for (const [otherKeeper, after] of [
      [false, [PAUSE]],
      [true, [PAUSE, ended("environment")]],
    ] as const) {
      const midStop = scripted({ otherKeeper });
      midStop.state.onStop = () => {
        midStop.state.events = [waited(40), ...after];
      };
      expect([await midStop.look(NOW), midStop.did.acted]).toEqual([true, ["stop"]]);
      expect(midStop.did.said.at(-1)).toContain(pausedBy("runs pause"));
    }

    const changes: Partial<Kept>[] = [
      { launch: { ...LAUNCH, at: at(-359) } },
      { launch: { ...LAUNCH, pid: 4243 } },
      { launch: { ...LAUNCH, login: "3" } },
      { writers: [4243] },
      { writers: [] },
      { writers: null },
      { events: [waited(4)] },
      { clock: NOW + 40 * HOUR - Number(WAIT_HOURS) * HOUR },
    ];
    for (const change of changes) {
      const { state, did, look } = scripted(OWNED);
      let checked = false;
      state.onCheck = () => {
        checked = true;
        Object.assign(state, change);
      };
      expect([change, await look(NOW), checked, did.acted]).toEqual([change, false, true, []]);
    }
  });

  it("stops only the writers of the launch it read, and names that launch to the one that follows", async () => {
    const { done, acted, guards } = await looked({ ...OWNED, otherKeeper: true });
    expect([done, acted]).toEqual([false, ["stop 4242", "start 3"]]);
    expect(guards).toEqual([{ expectedLaunchAt: LAUNCH.at, afterMove: true }]);
    for (const [pid, writers] of [
      [4242, [9999]],
      [null, [4242]],
      [0, [0]],
      [4242, []],
    ] as const)
      expect(await looked({ launch: { ...LAUNCH, pid }, writers })).toMatchObject({
        done: false,
        asked: 0,
        acted: [],
      });
  });

  it("keeps the writer alive when the restart is refused and retries once it can start", async () => {
    const { state, did, look } = scripted({ refusal: "the run's commit is on no remote branch or tag" });
    expect([await look(NOW), did.acted]).toEqual([false, []]);
    expect(did.said.at(-1)).toContain(state.refusal);
    state.refusal = "";
    expect([await look(NOW + MINUTE), did.acted]).toEqual([false, []]);
    expect([await look(NOW + 10 * MINUTE), did.acted]).toEqual([false, MOVED]);
  });

  it("does not take the login it moved off again until its limit resets, and then may", async () => {
    const { state, did, look } = scripted({ events: [waited(2)], readings: [read("2", 10), read("3", 100)] });
    await look(NOW);
    expect(did.acted).toEqual([]);
    Object.assign(state, { events: [], open: false });
    await look(NOW + 3 * HOUR);
    expect(did.acted).toEqual(["start 2"]);
  });

  it("goes on with a kept run on its own login where it is first by name of more kept runs than the cap", async () => {
    const unwritten = (name: string): Live => ({ name, login: "2", host: "here", unwritten: true });
    const written = (name: string): Live => ({ name, login: "2", host: "m1" });
    for (const [live, acted] of [
      [["sample", "t", "u"].map(unwritten), ["start 2"]],
      [["r", "s", "sample"].map(unwritten), []],
      [[unwritten("sample"), ...["t", "u"].map(written)], []],
    ] as const)
      expect((await looked({ ...kept, pool: ["2"], live: [...live] })).acted).toEqual([...acted]);
  });

  it("stops nothing while every login is at its cap, unread, or a host goes uncounted", async () => {
    const live = ["3", "4"].flatMap((login) =>
      [1, 2].map((n) => ({ name: `on-${login}-${n}`, login, host: "here" })),
    );
    const readings: Reading[] = [
      { login: "3", plain: false, error: "unauthorized" },
      { ...read("4", 10), fiveHour: { pct: null, resetsAt: null } },
    ];
    const left: [Partial<Kept>, number, string][] = [
      [{ live }, 0, "no login to go on with"],
      [{ readings }, 1, "login 3, 4 could not be read"],
      [{ unasked: ["peer"] }, 0, "no login to go on with"],
    ];
    for (const [given, asked, says] of left) {
      const did = await looked(given);
      expect([did.acted, did.asked]).toEqual([[], asked]);
      expect(did.last).toContain(says);
    }
  });

  const CUT = "disabled Claude subscription access";
  it("rotates off a login permanently after a non-retryable provider ending, while retrying transient ones", async () => {
    const crashes = (why: string) => [ended("environment", `3 sessions in a row crashed (${why})`)];
    for (const otherKeeper of [true, false]) {
      const { state, did, look } = scripted({ open: false, otherKeeper, events: crashes(CUT) });
      await look(NOW);
      expect(did.acted).toEqual(["start 3"]);
      Object.assign(state, { pool: ["2", "3"], readings: [read("3", 100)] });
      expect(await look(NOW + HOUR)).toBe(false);
      state.pool = ["2"];
      expect(await look(NOW + 168 * HOUR)).toBe(true);
      expect(did.acted).toEqual(["start 3"]);
      expect(did.said.at(-1)).toContain("non-retryable provider refusal on every login: kept no longer");
    }
    expect((await looked({ ...kept, events: crashes("fetch failed") })).acted).toEqual(["start 2"]);
  });

  const CREDITS = "requires more credits";
  const failed = (kind: "referee" | "build" | "solve", error: string) =>
    event(`${kind}.turn`, {
      ...{ referee: { reader: "draft-d-1-1" }, build: { session: "b-1" }, solve: { solve: "s-1" } }[kind],
      turn: 1,
      stopReason: "error",
      error,
    });
  const noVote = ended("environment", `the judge recorded no vote (${CREDITS})`);
  const byApi = openedBy({ reviewer: API });
  const apiSolve = event("solve.started", { solve: "s-1", model: API });
  const both = [byApi, failed("referee", CREDITS), failed("build", CUT)];
  it.each<[string, LogEvent[], Partial<Kept["launch"]>, string[]]>([
    ["the opening's reviewer", [byApi, failed("referee", CREDITS), noVote], {}, []],
    [
      "a solve's own model",
      [openedBy(), apiSolve, failed("solve", CREDITS), ended("environment", `crashed (${CREDITS})`)],
      {},
      [],
    ],
    [
      "a flag's reviewer",
      [openedBy(), failed("referee", CREDITS), noVote],
      { flags: [BUILDER, `--reviewer=${API}`] },
      [],
    ],
    [
      "a Claude reviewer its flag names",
      [byApi, failed("referee", CREDITS), noVote],
      { flags: [BUILDER, `--reviewer=${OPUS}`] },
      ["start 3"],
    ],
    ["no seat", [ended("environment", "Provider is not configured")], {}, []],
    ["no login", [ended("environment", CUT)], { login: undefined }, []],
    ["the reviewer, beside a Claude seat's own refusal", [...both, noVote], {}, []],
    ["the Claude seat, beside the reviewer's", [...both, ended("environment", CUT)], {}, ["start 3"]],
  ])("a permanent refusal moves a Claude login only where a Claude seat met it: %s", async (_w, ...row) => {
    const [events, launch, does] = row;
    const { done, acted, last } = await looked({ open: false, events, launch: { ...LAUNCH, ...launch } });
    expect([done, acted]).toEqual([does.length === 0, does]);
    if (done) expect(last).toContain("outside the Claude login: kept no longer");
  });

  it("retains pending move across a failed restart and non-stop control words instead of resurrecting an expired ordinary pause", async () => {
    const wait = { for: "provider", until: at(120), ms: 415 * MINUTE, exam: "x-1" };
    const { state, did, look } = scripted({
      ...OWNED,
      otherKeeper: true,
      events: [
        event("campaign.word", { word: "pause", why: "earlier" }, -300),
        event("campaign.waited", wait, -295),
      ],
      starts: [new Error("transient launch failure"), "gone", "writing"],
    });
    expect(await look(NOW)).toBe(false);
    expect(did.acted).toEqual(["stop 4242", "start 3"]);
    state.events = [
      ...state.events,
      event("campaign.word", { word: "budget", dollars: 600 }, 0.3),
      event("campaign.word", { word: "tasks", why: "more" }, 0.5),
    ];
    for (const minutes of [1, 2]) expect(await look(NOW + minutes * MINUTE)).toBe(false);
    expect(did.acted).toEqual(["stop 4242", "start 3", "start 3", "start 3"]);
    expect(did.guards.map(({ afterMove }) => afterMove)).toEqual([true, true, true]);
    expect(did.said.join("\n")).not.toContain("kept no longer");
  });

  const solves = ["s-a-1", "s-b-1"];
  const gptSolves = [
    openedBy({ solver: GPT }),
    event("comparison.started", { comparison: "g-1" }),
    ...solves.map((solve) => event("solve.started", { solve, comparison: "g-1", model: GPT })),
    event("solve.finished", { solve: "s-a-1", ending: { outcome: "non-result", kind: "provider" } }),
    waited(2, "provider", { solve: "s-a-1" }),
    event("solve.turn", { solve: "s-b-1", turn: 1, stopReason: "stop" }),
    event("solve.finished", { solve: "s-b-1" }),
  ];
  const draft = { session: "d-1" };
  it.each<[string, LogEvent[], string[]]>([
    ["a GPT solve's", gptSolves, []],
    ["a Claude reviewer's beside it", [...gptSolves, waited(1.5, "provider", { referee: "r-1" })], MOVED],
    [
      "a GPT Examiner's draft",
      [
        openedBy({ examiner: GPT }),
        event("draft.started", draft),
        event("draft.finished", { ...draft, ended: "crashed", crash: "rate limit" }),
        waited(2, "provider", { exam: "d-1" }),
      ],
      [],
    ],
    [
      "a Claude solve's beside a longer one for the network",
      [
        openedBy(),
        event("comparison.started", { comparison: "g-1" }),
        waited(3, "network", { solve: "s-a-1" }),
        waited(2, "provider", { solve: "s-b-1" }),
      ],
      MOVED,
    ],
  ])("a wait moves the run only where a Claude seat waits: %s", async (_what, events, does) => {
    const { done, acted, said } = await looked({ events });
    expect([done, acted]).toEqual([false, does]);
    if (does.length === 0) expect(said).toEqual([""]);
  });
});

function campaignHost(name: string, opening: LogEvent, script: (log: string) => string) {
  const made = fakeHosts();
  fixtures.push(made.root);
  const folder = join(made.main, ".ana", "d2", name);
  const log = join(folder, "log.jsonl");
  lay(folder, { "log.jsonl": `${JSON.stringify(opening)}\n` });
  lay(made.main, {
    "package.json": '{ "name": "fixture" }\n',
    "tools/campaign/harness-builder.ts": script(log),
  });
  return { made, folder, log };
}

async function goOnLive(level: string) {
  const terms = join(import.meta.dir, "..", "tools", "campaign", "campaign-terms.ts");
  const began = event("comparison.started", { comparison: "c-1", level: 0.02 });
  const { made, log } = campaignHost(
    "sample",
    began,
    (path) => `import { appendFileSync, readFileSync } from "node:fs";
import { flagsOf, opened } from ${JSON.stringify(terms)};
const log = ${JSON.stringify(path)};
if (process.argv.includes("--dry-run")) opened(log, flagsOf(process.argv.slice(2)), "scripted");
else {
  // It finishes a solve only once paused by a word, however long a loaded host takes to write one.
  while (!readFileSync(log, "utf8").includes("campaign.word")) await Bun.sleep(100);
  appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), kind: "solve.finished", data: { solve: "s-1" } }) + "\\n");
  await Bun.sleep(3000);
}
`,
  );
  const live = capturedSpawn([capturedExecPath, "tools/campaign/harness-builder.ts", "--name", "sample"], {
    cwd: made.main,
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  const row = `${String(live.pid)} ${capturedExecPath} tools/campaign/harness-builder.ts --name sample`;
  const ps = `#!${capturedExecPath}
const stat = Bun.spawnSync(["/bin/ps", "-o", "stat=", "-p", "${String(live.pid)}"]).stdout.toString().trim();
if (stat !== "" && !stat.startsWith("Z")) console.log(${JSON.stringify(row)});
`;
  lay(made.root, { "bin/ps": [ps, 0o755] });
  const before = readFileSync(log, "utf8");
  const flags = ["--project", "p", "--prompt", "a domain", "--solver", OPUS, "--level", level];
  const words = JSON.stringify(["sample", "--after", "next", "--yes", "--", ...flags]);
  const result = await made.runAsync(
    `import { continueRun } from "REPOSITORY/tools/runs/manage.ts"; await continueRun(${words});`,
    { FAKE_CWDS: `p${String(live.pid)}\nn${made.main}` },
  );
  const alive = await Promise.race([live.exited.then(() => false), Bun.sleep(1000).then(() => true)]);
  live.kill();
  return { result, before, after: readFileSync(log, "utf8"), alive };
}

describe.concurrent("going on with a live run after a pause", () => {
  it("refuses the campaign command's own refusal before it pauses the run, and leaves the log as it was", async () => {
    const { result, before, after, alive } = await goOnLive("0.05");
    expect(result.code).toBe(1);
    expect(result.err).toContain("--level 0.05: the campaign's comparisons began at level 0.02");
    expect(after).toBe(before);
    expect(alive).toBe(true);
  }, 60_000);

  it("pauses the run and goes on with it where the dry run passes", async () => {
    const { result, before, after, alive } = await goOnLive("0.02");
    expect([result.code, result.err]).toEqual([0, ""]);
    expect(result.out).toContain("running");
    expect(after.startsWith(before)).toBe(true);
    expect(after).toContain('"kind":"campaign.word"');
    expect(alive).toBe(false);
  }, 60_000);

  it.each<[string, afterMove: boolean, code: number, got: string]>([
    ["process.pid", false, 1, "gone"],
    ["1", true, 0, "writing"],
  ])(
    "reports gone when a spawned child writes its own launch receipt and exits early, and writing when another launch took the run: pid %s",
    async (pid, afterMove, code, got) => {
      const { made, folder, log } = campaignHost(
        "early",
        event("campaign.opened", { pack: "buffer" }),
        (path) => `import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const folder = dirname(${JSON.stringify(path)});
if (!process.argv.includes("--dry-run")) {
  writeFileSync(join(folder, "env.json"), JSON.stringify([process.env.ANA_EXPECTED_LAUNCH, process.env.ANA_AFTER_MOVE ?? ""]));
  writeFileSync(
    join(folder, "launch-run-1.json"),
    JSON.stringify({ at: new Date().toISOString(), pid: ${pid}, flags: [], envFile: null, commit: "abc", dirty: false, load: 0, cores: 1 }) + "\\n",
  );
  process.exit(1);
}
`,
      );
      const run = JSON.stringify({ name: "early", host: "here", tree: made.main, path: log });
      const result = await made.runAsync(
        `import { start } from "REPOSITORY/tools/runs/manage.ts";
const got = await start(${run}, ["--project", "p"], { login: undefined, at: undefined, guard: { expectedLaunchAt: null, afterMove: ${String(afterMove)} } });
console.log("STARTED=" + got);`,
      );
      expect(result.code).toBe(code);
      expect(result.out).toContain(`STARTED=${got}`);
      expect(JSON.parse(readFileSync(join(folder, "env.json"), "utf8"))).toEqual(["", afterMove ? "1" : ""]);
    },
    30_000,
  );
});

describe("the login a run goes on with", () => {
  const claude = ["--builder", OPUS, "--solver", OPUS];
  const codex = ["--builder", GPT, "--solver", GPT];
  it("keeps a Claude run on its own available login or takes room, and gives GPT none", async () => {
    type Logins = { spent?: string[]; roomy?: string[]; full?: string[] };
    type Turn = Parameters<typeof nextLogin>[0];
    const cases: [Turn, string | undefined, string[], Logins, string | null | undefined][] = [
      ["continue", "2", claude, {}, "2"],
      ["continue", "2", claude, { spent: ["2"] }, null],
      ["move", "2", claude, { spent: ["2"], roomy: ["1"] }, "1"],
      ["continue", undefined, claude, {}, null],
      ["continue", "2", claude, { full: ["2"], roomy: ["3"] }, "3"],
      ["continue", "2", claude, { full: ["2"] }, null],
      ["continue", "2", claude, { full: ["3"], roomy: ["3"] }, "2"],
      ["continue", undefined, codex, {}, undefined],
      ["continue", "2", codex, { spent: ["2"] }, undefined],
      ["move", "2", codex, { roomy: ["1"] }, null],
    ];
    for (const [turn, current, flags, { spent = [], roomy = [], full = [] }, expected] of cases) {
      const run = { current, spent: new Set(spent), billed: billsLogin([], flags) };
      const next = nextLogin(
        turn,
        run,
        async () => roomy,
        async (login) => full.includes(login),
      );
      expect(await next).toBe(expected);
    }
  });

  it("bills a login for a Claude seat in effect, by its last flag, its opening or its setting", () => {
    const opening = (model: string) =>
      event("campaign.opened", { seats: { builder: { model, effort: "high" } } });
    const setting = event("campaign.setting", {
      solver: { model: OPUS, effort: "high" },
      minutes: 30,
      modelTurns: 20,
      target: 24,
    });
    const [preset, overrides] = [seats(OPUS, "hhhh").seated, seats(GPT, "hhhh").seated];
    const budget = ["--budget", "800"];
    for (const [events, flags, billed] of [
      [[], [...codex, ...budget], false],
      [[opening(GPT)], [BUILDER], true],
      [[opening(OPUS)], budget, true],
      [[opening(GPT)], budget, false],
      [[opening(GPT), setting], [], true],
      [[], [...preset, ...overrides], false],
      [[], [...overrides, "--prompt", "claude/a domain"], false],
      [[openedBy()], overrides, false],
    ] as const)
      expect([flags, billsLogin(events, flags)]).toEqual([flags, billed]);
  });
});

describe("the seats a fresh run names", () => {
  const NAMES = ["opus", "sonnet", "gpt", "claude/claude-haiku-5-5"];
  const seatOf = (flags: readonly string[], seat: number) => flags.slice(seat * 4, seat * 4 + 4);

  it("gives each of four models its own seat at its own letter, and one model every seat", () => {
    const four = NAMES.flatMap((a) =>
      NAMES.flatMap((b) => NAMES.flatMap((c) => NAMES.map((d) => [a, b, c, d]))),
    );
    for (const names of four) {
      const { label, seated } = seats(names.join(","), undefined);
      for (const [seat, name] of names.entries())
        expect(seatOf(seated, seat)).toEqual(seatOf(seats(name, undefined).seated, seat));
      expect(label).toBe(seats(names.at(-1) ?? "", undefined).label);
      const efforts = seats(names.join(","), "lmhx").seated.filter((_, i) => i % 4 === 3);
      expect(efforts).toEqual(["low", "medium", "high", "xhigh"]);
    }
    for (const name of NAMES)
      expect(seats(name, "hmxl")).toEqual(seats([name, name, name, name].join(","), "hmxl"));
  });

  it("refuses two, three or five models, and an effort of other than four letters", () => {
    for (const count of [2, 3, 5]) {
      const models = Array.from({ length: count }, () => "opus").join(",");
      expect(() => seats(models, undefined)).toThrow("--model takes");
    }
    expect(() => seats("opus", "hhm")).toThrow("--effort takes");
  });
});
