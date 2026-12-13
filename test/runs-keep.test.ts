import { afterAll, describe, expect, it } from "bun:test";
import type { EventKind, LogEvent } from "../src/kernel/log.ts";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { join } from "../src/meta/path.ts";
import { capturedExecPath, capturedSpawn } from "../src/meta/process.ts";
import { seats } from "../tools/runs/fresh.ts";
import { keeperOf, nextLogin, roomFor, type Turn, turnOf } from "../tools/runs/keep.ts";
import { stateOf } from "../tools/runs/receipt.ts";
import { billsLogin, fiveHourWith, type Reading } from "../tools/runs/logins.ts";
import { WAIT_HOURS } from "../tools/runs/manage.ts";
import { fakeHosts } from "./helpers/fake-hosts.ts";

const NOW = Date.parse("2026-10-15T12:00:00.000Z");
const HOUR = 3_600_000;
const OPUS = "claude/claude-opus-5-5";
const ENDED = "campaign.ended" as const;
const fixtures: string[] = [];

afterAll(() => {
  for (const root of fixtures) rmSync(root, { recursive: true, force: true });
});

const event = (kind: EventKind, data: JsonObject): LogEvent => ({
  at: "2026-10-15T12:00:00.000Z",
  kind,
  data,
});
const waited = (hours: number, reason = "provider") =>
  event("campaign.waited", { for: reason, until: new Date(NOW + hours * HOUR).toISOString() });

describe("the turn a keeper takes", () => {
  it("moves only a live provider wait past its bound and continues only interrupted runs", () => {
    const turn = (events: readonly LogEvent[], writing: boolean, launched = 0) =>
      turnOf(stateOf(events, { writing, kept: false }, NOW, launched), NOW, HOUR);
    for (const [events, status, expected] of [
      [[waited(2)], "open", "move"],
      [[waited(1)], "open", "watch"],
      [[waited(5, "load")], "open", "watch"],
      [[waited(5), event("build.started", { session: "b-1" })], "open", "watch"],
      [
        [waited(2), event("exam.call", { session: "x-1" }), event("exam.turn", { stopReason: "error" })],
        "open",
        "move",
      ],
      [[waited(2), event("exam.turn", { session: "x-1", stopReason: "toolUse" })], "open", "watch"],
      [[], "open", "watch"],
      [[event("build.started", { session: "b-1" })], "closed", "continue"],
      [[event(ENDED, { ending: "environment" })], "closed", "continue"],
    ] as const) {
      expect(turn(events, status === "open")).toBe(expected);
    }
    for (const ending of ["budget", "stop", "operator", "finished", "no-room"]) {
      expect(turn([event(ENDED, { ending })], false)).toBe("done");
    }
    expect(turn([event(ENDED, { ending: "revise", successor: "sample-rev2" })], false)).toBe("done");
    expect(turn([waited(2), event("exam.call", { session: "x-1" })], true, 1)).toBe("watch");
  });

  it("leaves a run that ended on its own terms whatever other keeper lives, and keeps one a login limit cut", () => {
    const kept = (events: readonly LogEvent[]) => stateOf(events, { writing: false, kept: true }, NOW);
    for (const ending of ["budget", "stop", "operator", "finished", "no-room", "exam"]) {
      const state = kept([event(ENDED, { ending })]);
      expect(state).toEqual({ kind: "ended", ending });
      expect(turnOf(state, NOW, HOUR)).toBe("done");
    }
    for (const events of [[waited(2)], [waited(2), event(ENDED, { ending: "environment" })]]) {
      expect(kept(events).kind).toBe("kept");
      expect(turnOf(kept(events), NOW, HOUR)).toBe("continue");
    }
    const paused = kept([
      event("campaign.word", {
        word: "pause",
        why: "runs pause --after reported",
        after: "reported",
        base: 0,
      }),
      event("comparison.reported", { session: "g-1", reading: "no-step" }),
    ]);
    expect(paused).toMatchObject({ kind: "stopped", pause: { why: "runs pause --after reported" } });
    expect(turnOf(paused, NOW, HOUR)).toBe("done");
    const ablated = kept([
      event("campaign.word", {
        word: "pause",
        why: "--ablation (4 comparisons, 0 promotions)",
        after: "ablation",
      }),
    ]);
    expect(ablated).toMatchObject({
      kind: "stopped",
      pause: { why: "--ablation (4 comparisons, 0 promotions)" },
    });
    expect(turnOf(ablated, NOW, HOUR)).toBe("done");
  });
});

const read = (login: string, week: number, five = 10, status = "allowed", reset = 1): Reading => ({
  login,
  plain: false,
  via: "ratelimit-headers",
  fiveHour: { pct: five, resetsAt: new Date(NOW + 4 * HOUR).toISOString(), status },
  sevenDay: { pct: week, resetsAt: new Date(NOW + reset * HOUR).toISOString(), status },
  notes: [],
});

describe("the login a run moves to", () => {
  it("leaves a login at its live-run cap across the fleet, and waits while a host goes uncounted", async () => {
    const live = [1, 2].map((n) => ({ name: `run-${n}`, login: "2", host: n === 1 ? "here" : "m1" }));
    const readAll = (wanted: readonly string[]) =>
      Promise.resolve(
        [read("2", 10, 10, "allowed", 1), read("3", 50, 10, "allowed", 40)].filter((reading) =>
          wanted.includes(reading.login),
        ),
      );
    const env = { ANA_LOGIN_RUNS: "2" };
    const on = { env, now: NOW };
    const logins = async (counted: { live: typeof live; unasked: string[] }) =>
      (await roomFor(["2", "3"], new Set(), counted, readAll, on)).logins;
    expect(await logins({ live, unasked: [] })).toEqual(["3"]);
    expect(await logins({ live: live.slice(1), unasked: [] })).toEqual(["2", "3"]);
    expect(await logins({ live: [], unasked: ["m1"] })).toEqual([]);
  });
});

it("reads a login's five hours with a run added: a live login's pace shared over its runs, an idle one by its window", () => {
  const five = (pct: number | null, hoursLeft: number | null): Reading => ({
    ...read("2", 10),
    fiveHour: { pct, resetsAt: hoursLeft === null ? null : new Date(NOW + hoursLeft * HOUR).toISOString() },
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

describe("a keeper's looks, scripted", () => {
  const MINUTE = 60_000;
  const WAIT_MS = Number(WAIT_HOURS) * HOUR;

  function scripted(flags: readonly string[] = [`--builder=${OPUS}`], login: string | null = "2") {
    const none: string[] = [];
    const nobody: { name: string; login: string; host: string }[] = [];
    const log: LogEvent[] = [waited(40)];
    const state = {
      events: log,
      open: true,
      otherKeeper: false,
      readings: [read("3", 10), read("4", 10, 10, "allowed", 2)],
      pool: ["2", "3", "4"],
      live: nobody,
      unasked: none,
      asked: 0,
      refusal: "",
      acted: [...none],
      said: [...none],
    };
    const look = keeperOf("sample", async () => state.pool, WAIT_MS, {
      events: () => state.events,
      stands: (events, now) => stateOf(events, { writing: state.open, kept: state.otherKeeper }, now),
      last: () => ({ login: login ?? undefined, flags }),
      fleet: () => Promise.resolve({ live: state.live, unasked: state.unasked }),
      read: (wanted) => {
        state.asked += wanted.length > 0 ? 1 : 0;
        return Promise.resolve(state.readings.filter((one) => wanted.includes(one.login)));
      },
      checkStart: () => (state.refusal === "" ? Promise.resolve() : Promise.reject(new Error(state.refusal))),
      stop: () => {
        state.acted.push("stop");
        return Promise.resolve();
      },
      start: (to) => {
        state.acted.push(`start ${to ?? "none"}`);
        return Promise.resolve("running" as const);
      },
      say: (line) => {
        state.said.push(line);
      },
      env: { ANA_LOGIN_RUNS: "2" },
    });
    return { state, look };
  }

  it("revalidates the turn before stopping or restarting when the log changes mid-check", async () => {
    const pausedMidCheck = scripted();
    let injected = false;
    const look = keeperOf("sample", async () => pausedMidCheck.state.pool, WAIT_MS, {
      events: () => pausedMidCheck.state.events,
      stands: (events, now) => stateOf(events, { writing: pausedMidCheck.state.open, kept: false }, now),
      last: () => ({ login: "2", flags: [`--builder=${OPUS}`] }),
      fleet: () => Promise.resolve({ live: [], unasked: [] }),
      read: (wanted) =>
        Promise.resolve(pausedMidCheck.state.readings.filter((one) => wanted.includes(one.login))),
      checkStart: () => {
        if (!injected) {
          injected = true;
          pausedMidCheck.state.events = [
            ...pausedMidCheck.state.events,
            event("campaign.word", { word: "pause", why: "runs pause" }),
          ];
        }
        return Promise.resolve();
      },
      stop: () => {
        pausedMidCheck.state.acted.push("stop");
        return Promise.resolve();
      },
      start: (to) => {
        pausedMidCheck.state.acted.push(`start ${to ?? "none"}`);
        return Promise.resolve("running" as const);
      },
      say: (line) => {
        pausedMidCheck.state.said.push(line);
      },
      env: { ANA_LOGIN_RUNS: "2" },
    });
    expect(await look(NOW)).toBe(false);
    expect(pausedMidCheck.state.acted).toEqual([]);
    pausedMidCheck.state.open = false;
    expect(await look(NOW)).toBe(true);
    expect(pausedMidCheck.state.acted).toEqual([]);
    expect(pausedMidCheck.state.said.at(-1)).toContain("paused (runs pause): kept no longer");

    const pausedDuringStop = scripted();
    const stopLook = keeperOf("sample", async () => pausedDuringStop.state.pool, WAIT_MS, {
      events: () => pausedDuringStop.state.events,
      stands: (events, now) => stateOf(events, { writing: pausedDuringStop.state.open, kept: false }, now),
      last: () => ({ login: "2", flags: [`--builder=${OPUS}`] }),
      fleet: () => Promise.resolve({ live: [], unasked: [] }),
      read: (wanted) =>
        Promise.resolve(pausedDuringStop.state.readings.filter((one) => wanted.includes(one.login))),
      checkStart: () => Promise.resolve(),
      stop: () => {
        pausedDuringStop.state.acted.push("stop");
        pausedDuringStop.state.open = false;
        pausedDuringStop.state.events = [
          ...pausedDuringStop.state.events,
          event("campaign.word", { word: "pause", why: "runs pause" }),
        ];
        return Promise.resolve();
      },
      start: (to) => {
        pausedDuringStop.state.acted.push(`start ${to ?? "none"}`);
        return Promise.resolve("running" as const);
      },
      say: (line) => {
        pausedDuringStop.state.said.push(line);
      },
      env: { ANA_LOGIN_RUNS: "2" },
    });
    expect(await stopLook(NOW)).toBe(true);
    expect(pausedDuringStop.state.acted).toEqual(["stop"]);
    expect(pausedDuringStop.state.said.at(-1)).toContain("paused (runs pause): kept no longer");

    let clockNow = NOW;
    const clockExpired = scripted();
    clockExpired.state.events = [
      event("campaign.waited", { for: "provider", until: new Date(NOW + WAIT_MS + 1).toISOString() }),
    ];
    const clockLook = keeperOf("sample", async () => clockExpired.state.pool, WAIT_MS, {
      events: () => clockExpired.state.events,
      stands: (events, now) => stateOf(events, { writing: true, kept: false }, now),
      last: () => ({ login: "2", flags: [`--builder=${OPUS}`] }),
      fleet: () => Promise.resolve({ live: [], unasked: [] }),
      read: (wanted) =>
        Promise.resolve(clockExpired.state.readings.filter((one) => wanted.includes(one.login))),
      checkStart: () => {
        clockNow = NOW + 10;
        return Promise.resolve();
      },
      stop: () => {
        clockExpired.state.acted.push("stop");
        return Promise.resolve();
      },
      start: (to) => {
        clockExpired.state.acted.push(`start ${to ?? "none"}`);
        return Promise.resolve("running" as const);
      },
      say: () => {},
      clock: () => clockNow,
      env: { ANA_LOGIN_RUNS: "2" },
    });
    expect(await clockLook(NOW)).toBe(false);
    expect(clockExpired.state.acted).toEqual([]);

    const envPause = scripted();
    const envPauseLook = keeperOf("sample", async () => envPause.state.pool, WAIT_MS, {
      events: () => envPause.state.events,
      stands: (events, now) => stateOf(events, { writing: envPause.state.open, kept: true }, now),
      last: () => ({ at: "2026-12-13T00:00:00Z", login: "2", flags: [`--builder=${OPUS}`] }),
      fleet: () => Promise.resolve({ live: [], unasked: [] }),
      read: (wanted) => Promise.resolve(envPause.state.readings.filter((one) => wanted.includes(one.login))),
      checkStart: () => Promise.resolve(),
      stop: () => {
        envPause.state.acted.push("stop");
        envPause.state.open = false;
        envPause.state.events = [
          ...envPause.state.events,
          event("campaign.word", { word: "pause", why: "runs pause" }),
          event("campaign.ended", { ending: "environment" }),
        ];
        return Promise.resolve();
      },
      start: (to) => {
        envPause.state.acted.push(`start ${to ?? "none"}`);
        return Promise.resolve("running" as const);
      },
      say: (line) => {
        envPause.state.said.push(line);
      },
      env: { ANA_LOGIN_RUNS: "2" },
    });
    expect(await envPauseLook(NOW)).toBe(true);
    expect(envPause.state.acted).toEqual(["stop"]);
    expect(envPause.state.said.at(-1)).toContain("paused (runs pause): kept no longer");

    const replaced = scripted();
    let launchMeta = { at: "2026-12-13T00:00:00Z", login: "2", flags: [`--builder=${OPUS}`] };
    const replacedLook = keeperOf("sample", async () => replaced.state.pool, WAIT_MS, {
      events: () => replaced.state.events,
      stands: (events, now) => stateOf(events, { writing: true, kept: false }, now),
      last: () => launchMeta,
      fleet: () => Promise.resolve({ live: [], unasked: [] }),
      read: (wanted) => Promise.resolve(replaced.state.readings.filter((one) => wanted.includes(one.login))),
      checkStart: () => {
        launchMeta = { at: "2026-12-13T00:01:00Z", login: "3", flags: [`--builder=${OPUS}`] };
        replaced.state.events = [waited(4)];
        return Promise.resolve();
      },
      stop: () => {
        replaced.state.acted.push("stop");
        return Promise.resolve();
      },
      start: (to) => {
        replaced.state.acted.push(`start ${to ?? "none"}`);
        return Promise.resolve("running" as const);
      },
      say: () => {},
      env: { ANA_LOGIN_RUNS: "2" },
    });
    expect(await replacedLook(NOW)).toBe(false);
    expect(replaced.state.acted).toEqual([]);

    const pidBound = scripted();
    const stoppedPids: (readonly number[] | undefined)[] = [];
    const seenExpectedLaunch: (string | null | undefined)[] = [];
    const pidLook = keeperOf("sample", async () => pidBound.state.pool, WAIT_MS, {
      events: () => pidBound.state.events,
      stands: (events, now) => stateOf(events, { writing: pidBound.state.open, kept: true }, now),
      last: () => ({ at: "2026-12-13T00:00:00Z", pid: 4242, login: "2", flags: [`--builder=${OPUS}`] }),
      writers: () => [4242],
      fleet: () => Promise.resolve({ live: [], unasked: [] }),
      read: (wanted) => Promise.resolve(pidBound.state.readings.filter((one) => wanted.includes(one.login))),
      checkStart: () => Promise.resolve(),
      stop: (pids) => {
        stoppedPids.push(pids);
        pidBound.state.open = false;
        return Promise.resolve();
      },
      start: (to, expectedLaunchAt) => {
        seenExpectedLaunch.push(expectedLaunchAt);
        pidBound.state.acted.push(`start ${to ?? "none"}`);
        return Promise.resolve("running" as const);
      },
      say: () => {},
      env: { ANA_LOGIN_RUNS: "2" },
    });
    expect(await pidLook(NOW)).toBe(false);
    expect(stoppedPids).toEqual([[4242]]);
    expect(seenExpectedLaunch).toEqual(["2026-12-13T00:00:00Z"]);
    expect(pidBound.state.acted).toEqual(["start 3"]);

    const wrongPid = scripted();
    const wrongPidLook = keeperOf("sample", async () => wrongPid.state.pool, WAIT_MS, {
      events: () => wrongPid.state.events,
      stands: (events, now) => stateOf(events, { writing: wrongPid.state.open, kept: true }, now),
      last: () => ({ at: "2026-12-13T00:00:00Z", pid: 4242, login: "2", flags: [`--builder=${OPUS}`] }),
      writers: () => [9999],
      fleet: () => Promise.resolve({ live: [], unasked: [] }),
      read: (wanted) => Promise.resolve(wrongPid.state.readings.filter((one) => wanted.includes(one.login))),
      checkStart: () => Promise.resolve(),
      stop: () => {
        wrongPid.state.acted.push("stop");
        return Promise.resolve();
      },
      start: (to) => {
        wrongPid.state.acted.push(`start ${to ?? "none"}`);
        return Promise.resolve("running" as const);
      },
      say: () => {},
      env: { ANA_LOGIN_RUNS: "2" },
    });
    expect(await wrongPidLook(NOW)).toBe(false);
    expect(wrongPid.state.acted).toEqual([]);

    const missingPid = scripted();
    const missingPidLook = keeperOf("sample", async () => missingPid.state.pool, WAIT_MS, {
      events: () => missingPid.state.events,
      stands: (events, now) => stateOf(events, { writing: missingPid.state.open, kept: true }, now),
      last: () => ({ at: "2026-12-13T00:00:00Z", login: "2", flags: [`--builder=${OPUS}`] }),
      writers: () => [4242],
      fleet: () => Promise.resolve({ live: [], unasked: [] }),
      read: (wanted) =>
        Promise.resolve(missingPid.state.readings.filter((one) => wanted.includes(one.login))),
      checkStart: () => Promise.resolve(),
      stop: () => {
        missingPid.state.acted.push("stop");
        return Promise.resolve();
      },
      start: (to) => {
        missingPid.state.acted.push(`start ${to ?? "none"}`);
        return Promise.resolve("running" as const);
      },
      say: () => {},
      env: { ANA_LOGIN_RUNS: "2" },
    });
    expect(await missingPidLook(NOW)).toBe(false);
    expect(missingPid.state.acted).toEqual([]);

    const drainingPause = scripted();
    drainingPause.state.events = [
      { at: "2026-12-12T22:50:00Z", kind: "comparison.started", data: { comparison: "g-1" } },
      {
        at: "2026-12-12T23:00:00Z",
        kind: "campaign.word",
        data: { word: "pause", after: "compacted", base: 0, why: "runs pause" },
      },
      { at: "2026-12-12T23:05:00Z", kind: "solve.compacted", data: { solve: "s-1" } },
      {
        at: "2026-12-12T23:10:00Z",
        kind: "campaign.waited",
        data: { for: "provider", solve: "s-1", until: "2026-12-13T04:00:00Z" },
      },
    ];
    const drainingState = stateOf(drainingPause.state.events, { writing: true, kept: true }, NOW);
    expect(drainingState).toEqual({
      kind: "waiting",
      kept: true,
      wait: { for: "provider", until: Date.parse("2026-12-13T04:00:00Z") },
      draining: true,
    });
    expect(turnOf(drainingState, NOW, WAIT_MS)).toBe("watch");
    const drainingLook = keeperOf("sample", async () => drainingPause.state.pool, WAIT_MS, {
      events: () => drainingPause.state.events,
      stands: (events, now) => stateOf(events, { writing: drainingPause.state.open, kept: true }, now),
      last: () => ({ at: "2026-12-12T22:45:00Z", pid: 4242, login: "2", flags: [`--builder=${OPUS}`] }),
      writers: () => [4242],
      fleet: () => Promise.resolve({ live: [], unasked: [] }),
      read: (wanted) =>
        Promise.resolve(drainingPause.state.readings.filter((one) => wanted.includes(one.login))),
      checkStart: () => Promise.resolve(),
      stop: () => {
        drainingPause.state.acted.push("stop");
        return Promise.resolve();
      },
      start: (to) => {
        drainingPause.state.acted.push(`start ${to ?? "none"}`);
        return Promise.resolve("running" as const);
      },
      say: () => {},
      env: { ANA_LOGIN_RUNS: "2" },
    });
    expect(await drainingLook(NOW)).toBe(false);
    expect(drainingPause.state.acted).toEqual([]);

    const trailedRefusal = scripted();
    trailedRefusal.state.open = false;
    trailedRefusal.state.events = [
      {
        at: "2026-12-13T00:00:00Z",
        kind: "build.turn",
        data: { session: "b-1", error: "authentication required" },
      },
      {
        at: "2026-12-13T00:01:00Z",
        kind: "campaign.ended",
        data: { ending: "environment", why: "authentication required" },
      },
      { at: "2026-12-13T00:02:00Z", kind: "campaign.word", data: { word: "budget", dollars: 500 } },
    ];
    expect(await trailedRefusal.look(NOW)).toBe(false);
    expect(trailedRefusal.state.acted).toEqual(["start 3"]);
  });

  it("keeps the writer alive when the restart is refused and retries once it can start", async () => {
    const { state, look } = scripted();
    state.refusal = "the run's commit is on no remote branch or tag";
    expect(await look(NOW)).toBe(false);
    expect(state.acted).toEqual([]);
    expect(state.said[0]).toContain(state.refusal);
    state.refusal = "";
    expect(await look(NOW + MINUTE)).toBe(false);
    expect(state.acted).toEqual([]);
    expect(await look(NOW + 10 * MINUTE)).toBe(false);
    expect(state.acted).toEqual(["stop", "start 3"]);
  });

  it("does not take the login it moved off again until its limit resets, and then may", async () => {
    const { state, look } = scripted();
    state.readings = [read("2", 10), read("3", 100)];
    state.events = [waited(2)];
    await look(NOW);
    expect(state.acted).toEqual([]);
    state.events = [];
    state.open = false;
    await look(NOW + 3 * HOUR);
    expect(state.acted).toEqual(["start 2"]);
  });

  it("goes on with a kept run on its own login where it is first by name of more kept runs than the cap", async () => {
    const kept = (name: string) => ({ name, login: "2", host: "here", unwritten: true as const });
    const acted = async (live: { name: string; login: string; host: string; unwritten?: true }[]) => {
      const { state, look } = scripted();
      state.open = false;
      state.otherKeeper = true;
      state.pool = ["2"];
      state.live = live;
      await look(NOW);
      return state.acted;
    };
    expect(await acted(["sample", "t", "u"].map(kept))).toEqual(["start 2"]);
    expect(await acted(["r", "s", "sample"].map(kept))).toEqual([]);
    expect(
      await acted([kept("sample"), ...["t", "u"].map((name) => ({ name, login: "2", host: "m1" }))]),
    ).toEqual([]);
  });

  it("stops nothing while every login is at its cap, unread, or a host goes uncounted", async () => {
    const full = scripted();
    full.state.live = ["3", "4"].flatMap((login) =>
      [1, 2].map((n) => ({ name: `on-${login}-${n}`, login, host: "here" })),
    );
    await full.look(NOW);
    expect(full.state.acted).toEqual([]);
    expect(full.state.asked).toBe(0);
    expect(full.state.said[0]).toContain("no login to go on with");

    const unread = scripted();
    unread.state.readings = [
      { login: "3", plain: false, error: "unauthorized" },
      { ...read("4", 10), fiveHour: { pct: null, resetsAt: null } },
    ];
    await unread.look(NOW);
    expect(unread.state.acted).toEqual([]);
    expect(unread.state.said[0]).toContain("login 3, 4 could not be read");

    const uncounted = scripted();
    uncounted.state.unasked = ["peer"];
    await uncounted.look(NOW);
    expect(uncounted.state.acted).toEqual([]);
    expect(uncounted.state.asked).toBe(0);
  });

  it("rotates off a login permanently after a non-retryable provider ending, while retrying transient ones", async () => {
    for (const otherKeeper of [true, false]) {
      const dead = scripted();
      dead.state.open = false;
      dead.state.otherKeeper = otherKeeper;
      dead.state.events = [
        event(ENDED, {
          ending: "environment",
          why: "3 sessions in a row crashed (disabled Claude subscription access)",
        }),
      ];
      await dead.look(NOW);
      expect(dead.state.acted).toEqual(["start 3"]);
      dead.state.acted = [];
      dead.state.pool = ["2", "3"];
      dead.state.readings = [read("3", 100)];
      expect(await dead.look(NOW + HOUR)).toBe(false);
      expect(dead.state.acted).toEqual([]);
      dead.state.pool = ["2"];
      expect(await dead.look(NOW + 168 * HOUR)).toBe(true);
      expect(dead.state.acted).toEqual([]);
      expect(dead.state.said.at(-1)).toContain(
        "non-retryable provider refusal on every login: kept no longer",
      );
    }
    const transient = scripted();
    transient.state.open = false;
    transient.state.otherKeeper = true;
    transient.state.events = [
      event(ENDED, {
        ending: "environment",
        why: "3 sessions in a row crashed (fetch failed)",
      }),
    ];
    await transient.look(NOW);
    expect(transient.state.acted).toEqual(["start 2"]);
  });

  it("exits immediately instead of rotating Claude logins when a non-Claude seat permanently refuses", async () => {
    const opening = (reviewer: string) =>
      event("campaign.opened", {
        seats: {
          builder: { model: OPUS, effort: "high" },
          examiner: { model: OPUS, effort: "high" },
          reviewer: { model: reviewer, effort: "medium" },
        },
        solver: { model: OPUS, effort: "medium" },
      });
    const refTurn = event("referee.turn", {
      reader: "draft-d-1-1",
      turn: 1,
      stopReason: "error",
      error: "requires more credits",
    });
    const claudeTurn = event("build.turn", {
      session: "b-1",
      turn: 1,
      stopReason: "error",
      error: "disabled Claude subscription access",
    });
    const ended = (why: string) => event(ENDED, { ending: "environment", why });
    const run = async (events: LogEvent[], flags?: readonly string[], login: string | null = "2") => {
      const k = scripted(flags, login);
      k.state.open = false;
      k.state.events = events;
      return { done: await k.look(NOW), acted: k.state.acted, said: k.state.said.at(-1) ?? "" };
    };

    const apiReviewer = await run([
      opening("openai/gpt-5"),
      refTurn,
      ended("the judge recorded no vote (requires more credits)"),
    ]);
    expect(apiReviewer).toMatchObject({ done: true, acted: [] });
    expect(apiReviewer.said).toContain("outside the Claude login: kept no longer");

    expect(
      await run([
        opening(OPUS),
        event("solve.started", { solve: "s-1", model: "openai/gpt-5" }),
        event("solve.turn", { solve: "s-1", turn: 1, stopReason: "error", error: "requires more credits" }),
        ended("3 sessions in a row crashed (requires more credits)"),
      ]),
    ).toMatchObject({ done: true, acted: [] });

    expect(
      await run(
        [opening(OPUS), refTurn, ended("the judge recorded no vote (requires more credits)")],
        [`--builder=${OPUS}`, "--reviewer=openai/gpt-5"],
      ),
    ).toMatchObject({ done: true, acted: [] });

    expect(
      await run(
        [opening("openai/gpt-5"), refTurn, ended("the judge recorded no vote (requires more credits)")],
        [`--builder=${OPUS}`, `--reviewer=${OPUS}`],
      ),
    ).toMatchObject({ done: false, acted: ["start 3"] });

    expect(await run([ended("Provider is not configured")])).toMatchObject({ done: true, acted: [] });
    expect(
      await run([ended("disabled Claude subscription access")], [`--builder=${OPUS}`], null),
    ).toMatchObject({
      done: true,
      acted: [],
    });

    const both = [opening("openai/gpt-5"), refTurn, claudeTurn];
    expect(await run([...both, ended("the judge recorded no vote (requires more credits)")])).toMatchObject({
      done: true,
      acted: [],
    });
    expect(await run([...both, ended("disabled Claude subscription access")])).toMatchObject({
      done: false,
      acted: ["start 3"],
    });
  });

  it("retains pending move across a failed restart and non-stop control words instead of resurrecting an expired ordinary pause", async () => {
    const expiredPause = [
      {
        at: new Date(NOW - 5 * HOUR).toISOString(),
        kind: "campaign.word" as const,
        data: { word: "pause", why: "earlier" },
      },
      {
        at: new Date(NOW - 5 * HOUR + 5 * 60_000).toISOString(),
        kind: "campaign.waited" as const,
        data: { for: "provider", until: new Date(NOW + 2 * HOUR).toISOString() },
      },
    ];
    let alive = true;
    let launchAt = NOW - 6 * HOUR;
    let startPhase = 0;
    const events: LogEvent[] = [...expiredPause];
    const started: (string | undefined)[] = [];
    const said: string[] = [];
    const look = keeperOf("retry-move", async () => ["2", "3"], 30 * 60_000, {
      env: { ANA_LOGINS: "2,3" },
      events: () => events,
      stands: (ev, now, afterMove) =>
        stateOf(
          ev,
          { writing: alive, kept: true, ...(afterMove === true ? { afterMove: true } : {}) },
          now,
          0,
          launchAt,
        ),
      last: () => ({
        login: "2",
        flags: [`--builder=${OPUS}`],
        at: new Date(launchAt).toISOString(),
        pid: 4242,
      }),
      writers: () => (alive ? [4242] : []),
      fleet: async () => ({ live: [], unasked: [] }),
      read: async () => [read("3", 10)],
      checkStart: async () => undefined,
      stop: async () => {
        alive = false;
      },
      start: async (login) => {
        startPhase += 1;
        if (startPhase === 1) throw new Error("transient launch failure");
        if (startPhase === 2) return "gone";
        started.push(login);
        launchAt = NOW + 120_000;
        alive = true;
        return "writing";
      },
      say: (line) => {
        said.push(line);
      },
    });
    expect(await look(NOW)).toBe(false);
    expect(alive).toBe(false);
    expect(started).toEqual([]);
    events.push(
      {
        at: new Date(NOW + 20_000).toISOString(),
        kind: "campaign.word",
        data: { word: "budget", dollars: 600 },
      },
      {
        at: new Date(NOW + 30_000).toISOString(),
        kind: "campaign.word",
        data: { word: "tasks", why: "more" },
      },
    );
    expect(await look(NOW + 60_000)).toBe(false);
    expect(started).toEqual([]);
    expect(await look(NOW + 120_000)).toBe(false);
    expect(started).toEqual(["3"]);
    expect(alive).toBe(true);
    expect(said.join("\n")).not.toContain("kept no longer");
  });

  it("keeps watching without rotating Claude logins when only a non-Claude seat is waiting", async () => {
    const mixedOpening = event("campaign.opened", {
      seats: {
        builder: { model: OPUS, effort: "high" },
        examiner: { model: OPUS, effort: "high" },
        reviewer: { model: OPUS, effort: "medium" },
      },
      solver: { model: "openai-codex/gpt-6.2-sol", effort: "high" },
    });
    const solverWaitOnly = scripted([`--builder=${OPUS}`, "--solver=openai-codex/gpt-6.2-sol"]);
    solverWaitOnly.state.events = [
      mixedOpening,
      event("comparison.started", { comparison: "g-1" }),
      event("solve.started", { solve: "s-a-1", comparison: "g-1", model: "openai-codex/gpt-6.2-sol" }),
      event("solve.started", { solve: "s-b-1", comparison: "g-1", model: "openai-codex/gpt-6.2-sol" }),
      event("solve.finished", {
        solve: "s-a-1",
        ending: { outcome: "non-result", kind: "provider" },
      }),
      event("campaign.waited", {
        for: "provider",
        solve: "s-a-1",
        until: new Date(NOW + 2 * HOUR).toISOString(),
      }),
      event("solve.turn", { solve: "s-b-1", turn: 1, stopReason: "stop" }),
      event("solve.finished", { solve: "s-b-1" }),
    ];
    expect(await solverWaitOnly.look(NOW)).toBe(false);
    expect(solverWaitOnly.state.acted).toEqual([]);
    expect(solverWaitOnly.state.said).toEqual([]);
    solverWaitOnly.state.events = [
      ...solverWaitOnly.state.events,
      event("campaign.waited", {
        for: "provider",
        referee: "r-1",
        until: new Date(NOW + 90 * MINUTE).toISOString(),
      }),
    ];
    expect(await solverWaitOnly.look(NOW)).toBe(false);
    expect(solverWaitOnly.state.acted).toEqual(["stop", "start 3"]);

    const nonClaudeBuilderCrash = scripted([
      "--builder=openai-codex/gpt-6.2-sol",
      `--examiner=${OPUS}`,
      `--reviewer=${OPUS}`,
      `--solver=${OPUS}`,
    ]);
    nonClaudeBuilderCrash.state.events = [
      event("campaign.opened", {
        seats: {
          builder: { model: "openai-codex/gpt-6.2-sol", effort: "high" },
          examiner: { model: OPUS, effort: "high" },
          reviewer: { model: OPUS, effort: "medium" },
        },
        solver: { model: OPUS, effort: "medium" },
      }),
      event("build.started", { session: "b-1" }),
      event("build.finished", { session: "b-1", ended: "crashed", crash: "rate limit" }),
      event("campaign.waited", { for: "provider", until: new Date(NOW + 2 * HOUR).toISOString() }),
    ];
    expect(await nonClaudeBuilderCrash.look(NOW)).toBe(false);
    expect(nonClaudeBuilderCrash.state.acted).toEqual([]);

    const nonClaudeDraftWait = scripted([
      `--builder=${OPUS}`,
      "--examiner=openai-codex/gpt-6.2-sol",
      `--reviewer=${OPUS}`,
      `--solver=${OPUS}`,
    ]);
    nonClaudeDraftWait.state.events = [
      event("campaign.opened", {
        seats: {
          builder: { model: OPUS, effort: "high" },
          examiner: { model: "openai-codex/gpt-6.2-sol", effort: "high" },
          reviewer: { model: OPUS, effort: "medium" },
        },
        solver: { model: OPUS, effort: "medium" },
      }),
      event("draft.started", { session: "d-1" }),
      event("campaign.waited", { for: "provider", until: new Date(NOW + 2 * HOUR).toISOString() }),
    ];
    expect(await nonClaudeDraftWait.look(NOW)).toBe(false);
    expect(nonClaudeDraftWait.state.acted).toEqual([]);

    const netAndClaudeProvider = scripted([`--builder=${OPUS}`, `--solver=${OPUS}`]);
    netAndClaudeProvider.state.events = [
      event("campaign.opened", {
        seats: {
          builder: { model: OPUS, effort: "high" },
          examiner: { model: OPUS, effort: "high" },
          reviewer: { model: OPUS, effort: "medium" },
        },
        solver: { model: OPUS, effort: "medium" },
      }),
      event("comparison.started", { comparison: "g-1" }),
      event("campaign.waited", {
        for: "network",
        solve: "s-a-1",
        until: new Date(NOW + 3 * HOUR).toISOString(),
      }),
      event("campaign.waited", {
        for: "provider",
        solve: "s-b-1",
        until: new Date(NOW + 2 * HOUR).toISOString(),
      }),
    ];
    expect(await netAndClaudeProvider.look(NOW)).toBe(false);
    expect(netAndClaudeProvider.state.acted).toEqual(["stop", "start 3"]);
  });
});

describe.concurrent("going on with a live run after a pause", () => {
  async function goOnLive(level: string) {
    const made = fakeHosts();
    fixtures.push(made.root);
    const folder = join(made.main, ".ana", "d2", "sample");
    mkdirSync(folder, { recursive: true });
    mkdirSync(join(made.main, "tools", "campaign"), { recursive: true });
    writeFileSync(join(made.main, "package.json"), '{ "name": "fixture" }\n');
    const log = join(folder, "log.jsonl");
    const terms = join(import.meta.dir, "..", "tools", "campaign", "campaign-terms.ts");
    writeFileSync(
      join(made.main, "tools", "campaign", "harness-builder.ts"),
      `import { appendFileSync, readFileSync } from "node:fs";
import { flagsOf, opened } from ${JSON.stringify(terms)};
const log = ${JSON.stringify(log)};
if (process.argv.includes("--dry-run")) opened(log, flagsOf(process.argv.slice(2)), "scripted");
else {
  // It finishes a solve only once paused by a word, however long a loaded host takes to write one.
  while (!readFileSync(log, "utf8").includes("campaign.word")) await Bun.sleep(100);
  appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), kind: "solve.finished", data: { solve: "s-1" } }) + "\\n");
  await Bun.sleep(3000);
}
`,
    );
    writeFileSync(
      log,
      `${JSON.stringify(event("comparison.started", { comparison: "c-1", level: 0.02 }))}\n`,
    );
    const live = capturedSpawn([capturedExecPath, "tools/campaign/harness-builder.ts", "--name", "sample"], {
      cwd: made.main,
      detached: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const row = `${String(live.pid)} ${capturedExecPath} tools/campaign/harness-builder.ts --name sample`;
    writeFileSync(
      join(made.root, "bin", "ps"),
      `#!${capturedExecPath}
const stat = Bun.spawnSync(["/bin/ps", "-o", "stat=", "-p", "${String(live.pid)}"]).stdout.toString().trim();
if (stat !== "" && !stat.startsWith("Z")) console.log(${JSON.stringify(row)});
`,
    );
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

  it("refuses the campaign command's own refusal before it pauses the run, and leaves the log as it was", async () => {
    const { result, before, after, alive } = await goOnLive("0.05");
    expect(result.code).toBe(1);
    expect(result.err).toContain("--level 0.05: the campaign's comparisons began at level 0.02");
    expect(after).toBe(before);
    expect(alive).toBe(true);
  }, 60_000);

  it("pauses the run and goes on with it where the dry run passes", async () => {
    const { result, before, after, alive } = await goOnLive("0.02");
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain("running");
    expect(after.startsWith(before)).toBe(true);
    expect(after).toContain('"kind":"campaign.word"');
    expect(alive).toBe(false);
  }, 60_000);

  it("reports gone when a spawned child writes its own launch receipt and exits early", async () => {
    const made = fakeHosts();
    fixtures.push(made.root);
    const folder = join(made.main, ".ana", "d2", "early");
    mkdirSync(folder, { recursive: true });
    mkdirSync(join(made.main, "tools", "campaign"), { recursive: true });
    writeFileSync(join(made.main, "package.json"), '{ "name": "fixture" }\n');
    const log = join(folder, "log.jsonl");
    writeFileSync(log, `${JSON.stringify(event("campaign.opened", { pack: "buffer" }))}\n`);
    writeFileSync(
      join(made.main, "tools", "campaign", "harness-builder.ts"),
      `import { writeFileSync } from "node:fs";
import { join } from "node:path";
if (!process.argv.includes("--dry-run")) {
  writeFileSync(
    join(${JSON.stringify(folder)}, "launch-run-1.json"),
    JSON.stringify({ at: new Date().toISOString(), pid: process.pid, flags: [], envFile: null, commit: "abc", dirty: false, load: 0, cores: 1 }) + "\\n",
  );
  process.exit(1);
}
`,
    );
    const result = await made.runAsync(
      `import { start } from "REPOSITORY/tools/runs/manage.ts";
const run = { name: "early", host: "here", tree: ${JSON.stringify(made.main)}, path: ${JSON.stringify(log)} };
const got = await start(run, ["--project", "p"], undefined, undefined, { expectedLaunchAt: null });
console.log("STARTED=" + got);`,
    );
    expect(result.code).toBe(1);
    expect(result.out).toContain("STARTED=gone");
  }, 30_000);
});

describe("the login a run goes on with", () => {
  const claude = ["--builder", OPUS, "--solver", OPUS];
  const codex = ["--builder", "openai-codex/gpt-6.1-sol", "--solver", "openai-codex/gpt-6.1-sol"];
  it("keeps a Claude run on its own available login or takes room, and gives GPT none", async () => {
    const cases: [
      Turn,
      string | undefined,
      readonly string[],
      { spent?: string[]; roomy?: string[]; full?: string[] },
      string | null | undefined,
    ][] = [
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
      expect(
        await nextLogin(
          turn,
          { current, spent: new Set(spent), billed: billsLogin([], flags) },
          async () => roomy,
          async (login) => full.includes(login),
        ),
      ).toBe(expected);
    }
  });

  it("bills a login for a Claude seat its flags name, by a space or a sign, or its record names", () => {
    const codexOpening = event("campaign.opened", {
      seats: { builder: { model: "openai-codex/gpt-6.1-sol", effort: "high" } },
    });
    const claudeOpening = event("campaign.opened", {
      seats: { builder: { model: OPUS, effort: "high" } },
    });
    const claudeSolver = event("campaign.setting", {
      solver: { model: OPUS, effort: "high" },
      minutes: 30,
      modelTurns: 20,
      target: 24,
    });
    expect(billsLogin([], [...codex, "--budget", "800"])).toBe(false);
    expect(billsLogin([codexOpening], [`--builder=${OPUS}`])).toBe(true);
    expect(billsLogin([claudeOpening], ["--budget", "800"])).toBe(true);
    expect(billsLogin([codexOpening], ["--budget", "800"])).toBe(false);
    expect(billsLogin([codexOpening, claudeSolver], [])).toBe(true);
  });

  it("bills only the effective seats after the campaign's overrides", () => {
    const preset = seats(OPUS, "hhhh").seated;
    const overrides = seats("openai-codex/gpt-6.1-sol", "hhhh").seated;
    expect(billsLogin([], [...preset, ...overrides])).toBe(false);
    expect(billsLogin([], [...overrides, "--prompt", "claude/a domain"])).toBe(false);
    const opening = event("campaign.opened", {
      seats: Object.fromEntries(
        ["builder", "examiner", "reviewer"].map((name) => [name, { model: OPUS, effort: "high" }]),
      ),
      solver: { model: OPUS, effort: "high" },
    });
    expect(billsLogin([opening], overrides)).toBe(false);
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
      for (const [seat, name] of names.entries()) {
        expect(seatOf(seated, seat)).toEqual(seatOf(seats(name, undefined).seated, seat));
      }
      expect(label).toBe(seats(names.at(-1) ?? "", undefined).label);
      expect(seats(names.join(","), "lmhx").seated.filter((_, at) => at % 4 === 3)).toEqual([
        "low",
        "medium",
        "high",
        "xhigh",
      ]);
    }
    for (const name of NAMES) {
      expect(seats(name, "hmxl")).toEqual(seats([name, name, name, name].join(","), "hmxl"));
    }
  });

  it("refuses two, three or five models, and an effort of other than four letters", () => {
    for (const count of [2, 3, 5]) {
      expect(() => seats(Array.from({ length: count }, () => "opus").join(","), undefined)).toThrow(
        "--model takes",
      );
    }
    expect(() => seats("opus", "hhm")).toThrow("--effort takes");
  });
});
