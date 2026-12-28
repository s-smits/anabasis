import { afterAll, describe, expect, it } from "bun:test";
import { resetOf, waitableProviderReason } from "../src/kernel/solve.ts";
import { crashedRun } from "../src/campaign/admission.ts";
import { affords, BudgetExhausted, flying } from "../src/campaign/opening.ts";
import { append, type EventKind, type LogEvent, read } from "../src/kernel/log.ts";
import type { TaskPackage } from "../src/kernel/task.ts";
import { mkdtempSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { dirname, join } from "../src/meta/path.ts";
import type { Kept } from "../tools/campaign/campaign.ts";
import { waiting, waitOut } from "../src/solver/run.ts";
import {
  gated,
  HOST,
  type Host,
  waitCrashed,
  waitedFor,
  waitPaused,
} from "../tools/campaign/campaign-terms.ts";
import type { Campaign, Seats } from "../tools/campaign/round.ts";
import { seat as examinerSeat, EXAMPLE, sweep } from "./helpers/examiner-seat.ts";

const NOW = new Date("2026-10-12T12:09:00Z");
const TASK: TaskPackage = { ...EXAMPLE, ruleIds: [], checks: "" };
const HARNESS: Kept = { dir: "", digest: "h1" };
afterAll(sweep);

const REPO = dirname(import.meta.dir);
const logIn = (name: string) => join(mkdtempSync(join(tmpdir(), `ana-host-${name}-`)), "campaign.jsonl");
const waits = (log: string) => read(log).filter(({ kind }) => kind === "campaign.waited");

function hostOf(
  load: () => number,
  cores = 4,
  slept: (count: number, ms: number) => void = () => {},
  now?: () => number,
) {
  const sleeps: number[] = [];
  const host: Host = {
    load,
    cores,
    waitMs: HOST.waitMs,
    now,
    sleep: async (ms) => {
      sleeps.push(ms);
      slept(sleeps.length, ms);
    },
  };
  return { ...host, slept: sleeps };
}

function gate(
  log: string,
  host: Host | undefined,
  loaded = false,
  concurrency = 4,
  onSolve?: (count: number) => void,
) {
  const calls: string[] = [];
  const seat: Seats = {
    builder: null,
    setting: "s",
    solve: async (task) => {
      calls.push(task.taskId);
      onSolve?.(calls.length);
      return { solve: `s-${String(calls.length)}`, ending: { outcome: "pass" } };
    },
    plain: async (task) => {
      calls.push(`plain ${task.taskId}`);
      return { solve: "s-plain", ending: { outcome: "pass" } };
    },
  };
  // SAFETY: the host reads only these solve limits; the scripted seat reads no campaign fields.
  const campaign = { limits: { concurrency, wallSeconds: 1800 } } as Campaign;
  const seats = gated({ seated: () => seat, loaded, host }, log)(campaign, {
    builder: undefined,
    reference: "h1",
  });
  return { ...seats, calls };
}

describe("shared solve slots", () => {
  it("holds the solves of two seatings within the condition's shared concurrency", async () => {
    const s = examinerSeat("write", []);
    const { log } = s;
    const release = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    let running = 0;
    let peak = 0;
    let starts = 0;
    const held = gated(
      {
        loaded: true,
        host: { load: () => 0, cores: 8, waitMs: 30_000, sleep: () => release.promise },
        seated: () => ({
          builder: null,
          setting: "s",
          solve: async () => {
            starts += 1;
            running += 1;
            peak = Math.max(peak, running);
            if (running === 4) ready.resolve();
            try {
              await release.promise;
              return { solve: `s-${String(starts)}`, ending: { outcome: "pass" } };
            } finally {
              running -= 1;
            }
          },
        }),
      },
      log,
    );
    // SAFETY: the scripted seat reads no campaign fields; the host reads only its solve limits.
    const campaign = { limits: { concurrency: 4 } } as Campaign;
    const given = { builder: undefined, reference: HARNESS.dir };
    const comparison = held(campaign, given);
    const other = held(campaign, given);
    const work = Promise.all([
      comparison.solve(TASK, HARNESS, undefined, "g-1"),
      ...Array.from({ length: 7 }, (_, index) =>
        other.solve({ ...TASK, taskId: `t-${String(index)}` }, HARNESS, undefined, "x-1"),
      ),
    ]);
    await ready.promise;
    try {
      expect(running).toBe(4);
    } finally {
      release.resolve();
      await work;
    }
    expect(starts).toBe(8);
    expect(peak).toBe(4);
    expect(running).toBe(0);
  });
});

describe("load and reserve admission", () => {
  it("starts a solve at once on a host at or under its cores, and under --loaded on any", async () => {
    const log = logIn("idle");
    for (const [load, loaded] of [
      [4, false],
      [99, true],
    ] as const) {
      const host = hostOf(() => load);
      const seated = gate(log, host, loaded);
      await seated.solve(TASK, HARNESS, undefined);
      expect(seated.calls).toEqual([TASK.taskId]);
      expect(host.slept).toEqual([]);
    }
    expect(waits(log)).toEqual([]);
  });

  it("starts the solve when load falls or the half-hour wait expires, recording the initial load", async () => {
    for (const [name, clears, elapsed] of [
      ["falls", 60_000, 60_000],
      ["sustained", 1_830_000, 1_800_000],
    ] as const) {
      const log = logIn(name);
      let now = 0;
      const host = hostOf(
        () => (now === 0 ? 12 : now < clears ? 9 : 6),
        8,
        (_, ms) => {
          now += ms;
        },
        () => now,
      );
      const ended = await gate(log, host).solve(TASK, HARNESS, undefined, "g-1");
      expect(ended).toMatchObject({ ending: { outcome: "pass" } });
      expect(host.slept).toEqual(Array.from({ length: elapsed / 30_000 }, () => 30_000));
      expect(waits(log).map(({ data }) => data)).toEqual([
        { task: EXAMPLE.taskId, harness: "h1", comparison: "g-1", load: 12, cores: 8, ms: elapsed },
      ]);
    }
  });

  it("reads the load again while a solve waits for a slot, and waits for it before the start", async () => {
    const log = logIn("slot-then-load");
    let load = 0;
    const free = Promise.withResolvers<void>();
    const host = hostOf(
      () => load,
      4,
      (count) => {
        if (count === 1) [load] = [99, free.resolve()];
        if (count === 3) load = 0;
      },
    );
    const held = gate(log, host, false, 1);
    const [, ended] = await Promise.all([
      flying(log, () => free.promise),
      held.solve(TASK, HARNESS, undefined, "x-1"),
    ]);
    expect(ended).toMatchObject({ ending: { outcome: "pass" } });
    expect(waits(log).map(({ data }) => data.load)).toEqual([99]);
  });

  it("puts on record only the time slept at a high load, not the slot wait after it cleared", async () => {
    const log = logIn("load-then-slot");
    let [load, now] = [99, 0];
    const free = Promise.withResolvers<void>();
    const host = hostOf(
      () => load,
      4,
      (count) => {
        now += 10_000;
        if (count === 1) load = 0;
        if (count === 4) free.resolve();
      },
      () => now,
    );
    const held = gate(log, host, false, 1);
    await Promise.all([flying(log, () => free.promise), held.solve(TASK, HARNESS, undefined, "x-1")]);
    expect(host.slept).toHaveLength(4);
    expect(waits(log).map(({ data }) => data.ms)).toEqual([10_000]);
  });

  it("holds a solve while another is in flight and the reserve is short, until the kill, and puts nothing on record", async () => {
    const log = logIn("reserve");
    append(log, "campaign.opened", { budget: { dollars: 0.7, reserve: 0.4 } });
    const kill = new AbortController();
    const reason = new Error("the reserve wait was cancelled");
    const host = hostOf(
      () => 0,
      4,
      (count) => {
        if (count === 3) kill.abort(reason);
      },
    );
    const held = gate(log, host);
    await expect(flying(log, () => held.solve(TASK, HARNESS, kill.signal))).rejects.toBe(reason);
    expect(host.slept).toHaveLength(3);
    const { plain = held.solve } = held;
    await expect(flying(log, () => plain(TASK, HARNESS, kill.signal))).rejects.toBe(reason);
    expect([held.calls, affords(log, 1)]).toEqual([[], true]);
    await held.solve(TASK, HARNESS, new AbortController().signal);
    expect(held.calls).toEqual([TASK.taskId]);
    expect(host.slept).toHaveLength(3);
    expect(waits(log)).toEqual([]);
  });
});

describe("a pause's word", () => {
  it("starts no further solve once left, until the kill, and a word from before the process holds none", async () => {
    const log = logIn("pause");
    append(log, "campaign.opened", {});
    append(log, "campaign.word", { word: "pause" });
    const seats = gate(
      log,
      hostOf(() => 0),
    );
    await seats.solve(TASK, HARNESS, new AbortController().signal);
    expect(seats.calls).toHaveLength(1);

    const reason = new Error("the run stopped");
    const kill = new AbortController();
    const left = hostOf(
      () => 0,
      4,
      () => kill.abort(reason),
    );
    const held = gate(log, left);
    append(log, "campaign.word", { word: "pause" });
    const solving = expect(held.solve(TASK, HARNESS, kill.signal)).rejects.toBe(reason);
    await Bun.sleep(0);
    expect(left.slept.length).toBeGreaterThan(0);
    expect(held.calls).toEqual([]);
    await solving;
  });

  it("holds a rehearsal's scripted solves too, where no host stands in, until the kill", async () => {
    const log = logIn("pause-rehearsed");
    append(log, "campaign.opened", {});
    append(log, "campaign.word", { word: "pause" });
    const seats = gate(log, undefined);
    await seats.solve(TASK, HARNESS, new AbortController().signal);
    expect(seats.calls).toHaveLength(1);

    append(log, "campaign.word", { word: "pause" });
    const reason = new Error("the run stopped");
    const kill = new AbortController();
    const solving = seats.solve(TASK, HARNESS, kill.signal);
    await Bun.sleep(0);
    expect(seats.calls).toHaveLength(1);
    kill.abort(reason);
    await expect(solving).rejects.toBe(reason);
    expect(seats.calls).toHaveLength(1);
  });

  it("lets solves start again once a pause that never stopped the run is past a solve's limit", async () => {
    const log = logIn("pause-abandoned");
    append(log, "campaign.opened", {});
    const seats = gate(
      log,
      hostOf(
        () => 0,
        4,
        () => {},
        () => Date.now() + 2 * 3_600_000,
      ),
    );
    append(log, "campaign.word", { word: "pause" });
    await seats.solve(TASK, HARNESS, new AbortController().signal);
    expect(seats.calls).toHaveLength(1);
  });
});

describe("cancelling queued solves", () => {
  it("leaves a load, reserve or slot wait on cancellation without releasing the host's sleep", async () => {
    for (const queued of ["load", "reserve", "slot"]) {
      const log = logIn(queued);
      const kill = new AbortController();
      const reason = new Error("the queued solve was cancelled");
      const sleeping = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let now = 1000;
      const host: Host = {
        load: () => (queued === "load" ? 99 : 0),
        cores: 4,
        waitMs: 30_000,
        now: () => now,
        sleep: () => {
          sleeping.resolve();
          return release.promise;
        },
      };
      if (queued === "reserve") append(log, "campaign.opened", { budget: { dollars: 0.7, reserve: 0.4 } });
      const held = gate(log, host, false, queued === "slot" ? 1 : 4);
      const pending =
        queued === "load"
          ? held.solve(TASK, HARNESS, kill.signal, "x-1")
          : flying(log, () => held.solve(TASK, HARNESS, kill.signal));
      const deadline = AbortSignal.timeout(200);
      const bounded = Promise.race([
        pending.then(
          () => false,
          (error: unknown) => error instanceof Error && error === reason,
        ),
        new Promise<boolean>((resolve) => {
          if (deadline.aborted) resolve(false);
          else deadline.addEventListener("abort", () => resolve(false), { once: true });
        }),
      ]);
      await sleeping.promise;
      now += 1234;
      kill.abort(reason);
      expect(await bounded).toBe(true);
      expect(held.calls).toEqual([]);
      expect(waits(log).map(({ data }) => data)).toEqual(
        queued === "load"
          ? [{ task: TASK.taskId, harness: HARNESS.digest, comparison: "x-1", load: 99, cores: 4, ms: 1234 }]
          : [],
      );
    }
  }, 1000);

  it("starts no cancelled solve when load falls at wake or when an idle or --loaded host is already cancelled", async () => {
    for (const mode of ["falls", "idle", "loaded"]) {
      const log = logIn(mode);
      const kill = new AbortController();
      let load = mode === "idle" ? 0 : 99;
      const host = hostOf(
        () => load,
        4,
        () => {
          load = 0;
          kill.abort();
        },
      );
      if (mode !== "falls") kill.abort();
      const held = gate(log, host, mode === "loaded");
      await expect(held.solve(TASK, HARNESS, kill.signal)).rejects.toBe(kill.signal.reason);
      expect(held.calls).toEqual([]);
      expect(host.slept).toHaveLength(mode === "falls" ? 1 : 0);
      expect(waits(log)).toHaveLength(mode === "falls" ? 1 : 0);
    }
  });

  it("holds no process past a cancelled load wait on this host's own sleep", () => {
    const script = `
      const { gated, HOST } = await import(${JSON.stringify(join(REPO, "tools/campaign/campaign-terms.ts"))});
      const seat = { builder: null, setting: "s", solve: async () => ({ solve: "s-1", ending: { outcome: "pass" } }) };
      const host = { ...HOST, load: () => 99, cores: 1, waitMs: 20_000 };
      const seats = gated({ seated: () => seat, loaded: false, host }, ${JSON.stringify(logIn("exit"))})({ limits: { concurrency: 4 } }, {});
      const kill = new AbortController();
      setTimeout(() => kill.abort(), 50);
      await seats.solve({ taskId: "t" }, { dir: "", digest: "h1" }, kill.signal).catch(() => {});
    `;
    const started = performance.now();
    const ran = Bun.spawnSync({ cmd: [capturedExecPath, "-e", script], cwd: REPO });
    expect(ran.exitCode).toBe(0);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});

describe("shared solve reserve", () => {
  it("counts the reserve over the solves in flight in this process, whoever started them", async () => {
    const log = logIn("reserve");
    expect(affords(log, 99)).toBe(true);
    append(log, "campaign.opened", { budget: { dollars: 1, reserve: 0.5 } });
    append(log, "checker.admitted", { digest: "e".repeat(64), billed: 99 });
    expect([affords(log, 2), affords(log, 3)]).toEqual([true, false]);
    await flying(log, async () => {
      expect([affords(log, 1), affords(log, 2)]).toEqual([true, false]);
    });
    expect(affords(log, 2)).toBe(true);
  });

  it("refuses a queued solve once balance drops below reserve with zero solves in flight", async () => {
    const log = logIn("reserve-exhausted");
    append(log, "campaign.opened", { budget: { dollars: 2, reserve: 1 } });
    const held = gate(
      log,
      hostOf(() => 0, 4),
      true,
      1,
      (n) => {
        append(log, "solve.finished", { solve: `s-${String(n)}`, billed: 1.5, ending: { outcome: "pass" } });
      },
    );
    await held.solve(TASK, HARNESS, undefined);
    await expect(held.solve(TASK, HARNESS, undefined)).rejects.toBeInstanceOf(BudgetExhausted);
    expect(held.calls).toHaveLength(1);
  });
});

describe("the seats behind the gate", () => {
  it("say they are paid where the seats they hold do, so a move the campaign command makes asks its admission", () => {
    const script: Seats = {
      builder: null,
      setting: "s",
      solve: async () => ({ solve: "s-1", ending: { outcome: "pass" } }),
    };
    // SAFETY: as in `gate`, the gate hands the campaign to the seat it wraps and reads nothing of it.
    const through = (seats: Seats) =>
      gated({ seated: () => seats, loaded: false, host: hostOf(() => 0) }, logIn("paid"))({} as Campaign, {
        builder: undefined,
        reference: "h1",
      });
    expect(through({ ...script, paid: true }).paid).toBe(true);
    expect(through(script).paid).toBeUndefined();
  });
});

describe("the provider's named reset", () => {
  it("is read from a clock time in a named zone, from the host's, from a week's date, or from Unix seconds", () => {
    const january = "weekly limit · resets Jan 4 at 8pm (Europe/Amsterdam)";
    const october = "weekly limit · resets Oct 27 at 9pm (Europe/Amsterdam)";
    for (const [message, reset, at] of [
      ["You've hit your limit · resets 3:50pm (Europe/Amsterdam)", "2026-10-12T13:50:00.000Z"],
      ["Session limit reached ∙ resets 1am (Europe/Amsterdam)", "2026-10-12T23:00:00.000Z"],
      ["Claude AI usage limit reached|1791811800", "2026-10-12T13:30:00.000Z"],
      ["weekly limit · resets Oct 15 at 9pm (Europe/Amsterdam)", "2026-10-15T19:00:00.000Z"],
      ["limit resets 12am (Europe/Amsterdam)", "2026-10-12T22:00:00.000Z"],
      ["limit resets 12pm (Europe/Amsterdam)", "2026-10-13T10:00:00.000Z", "2026-10-12T10:00:00Z"],
      ["limit resets 23:59 (Europe/Amsterdam)", "2026-10-12T21:59:00.000Z"],
      [january, "2026-01-04T19:00:00.000Z", "2026-07-04T10:00:00Z"],
      [january, "2027-01-04T19:00:00.000Z", "2026-08-04T10:00:00Z"],
      [january, "2027-01-04T19:00:00.000Z", "2026-12-28T10:00:00Z"],
      ["limit resets Nov 1 at 2:15am (America/New_York)", "2026-11-01T07:15:00.000Z"],
      [january, "2027-01-04T19:00:00.000Z", "2027-01-04T19:00:30Z"],
      [october, "2026-10-27T20:00:00.000Z", "2026-10-22T10:00:00Z"],
    ] as const) {
      const now = at === undefined ? NOW : new Date(at);
      expect(resetOf(message, now)?.toISOString()).toBe(reset);
      expect(waitableProviderReason(message, now)).toBe(true);
    }
    expect(resetOf("You've hit your limit · resets 15:50", NOW)).not.toBeNull();
    for (const message of [
      "You've hit your limit",
      "socket hang up",
      "limit · resets 3pm (Mars/Olympus)",
      ...["24:00", "23:60", "Abc 3 at 4pm", "13pm", "0am"].map((clock) => `limit resets ${clock}`),
      "Rate limit reached. Please try again in 3 fortnights.",
      "Please try again in 20s.",
    ]) {
      expect(resetOf(message, NOW)).toBeNull();
    }
  });

  it("is read from the delay an OpenAI or Codex limit names, whatever its units", () => {
    const after = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
    for (const [message, ms] of [
      ["Rate limit reached for gpt-6.1-sol. Please try again in 6.2s.", 6200],
      ["Rate limit reached. Please try again in 1h2m3.5s.", 3_723_500],
      ["Rate limit reached. Please try again in 120ms.", 120],
      ["You've hit your usage limit. Try again in 2 days 3 hours.", 183_600_000],
      ["You have hit your ChatGPT usage limit (plus plan). Try again in ~285 min.", 17_100_000],
      ["usage limit: try again in 4 minutes and 30 seconds", 270_000],
      ['{"type":"usage_limit_reached","resets_in_seconds":5400}', 5_400_000],
      ["429 rate limit exceeded; Retry-After: 30", 30_000],
      ["RESOURCE_EXHAUSTED: Quota exceeded. Please retry in 34.07s.", 34_070],
    ] as const) {
      expect(resetOf(message, NOW)?.toISOString()).toBe(after(ms));
    }
    expect(resetOf('{"type":"usage_limit_reached","resets_at":1791811800}', NOW)?.toISOString()).toBe(
      "2026-10-12T13:30:00.000Z",
    );
  });

  it("is waited out to a minute past it and on record, however far on, from what a move threw", async () => {
    const log = logIn("reset");
    const host = hostOf(() => 0);
    const daily = new Error("You've hit your limit · resets 3:50pm (Europe/Amsterdam)");
    expect(await waitOut(log, daily, host.sleep, NOW, { solve: "s1" })).toBe(true);
    const weekly = "Weekly limit reached|1792416600";
    expect(await waitOut(log, weekly, host.sleep, NOW, { kill: AbortSignal.abort() })).toBe(false);
    const kill = new AbortController();
    const stopping = async () => kill.abort();
    expect(await waitOut(logIn("stopped"), weekly, stopping, NOW, { kill: kill.signal })).toBe(false);
    const owners = [{ referee: "r1" }, { exam: "e1" }];
    for (const owner of owners) expect(await waitOut(log, weekly, host.sleep, NOW, owner)).toBe(true);
    for (const [at, waited] of [
      ["2026-10-12T13:31:00.000Z", false],
      ["2026-10-12T13:30:59.000Z", true],
    ] as const) {
      const passed = await waitOut(logIn(at), "limit reached|1791811800", async () => {}, new Date(at));
      expect(passed).toBe(waited);
    }
    const slept: number[] = [];
    const wait = (ms: number) => Promise.resolve(slept.push(ms)).then(() => undefined);
    await waiting(60_000, AbortSignal.abort(), wait);
    await waiting(60_000, new AbortController().signal, wait);
    expect(slept).toEqual([60_000]);
    expect(await waitOut(log, new Error("exited 1"), host.sleep, NOW)).toBe(false);
    expect(await waitOut(log, null, host.sleep, NOW)).toBe(false);
    const minutes = 101 * 60_000 + 60_000;
    const week = 7 * 86_400_000 + 81 * 60_000 + 60_000;
    expect(host.slept).toEqual([minutes, week, week]);
    expect(waits(log).map(({ data }) => data)).toEqual([
      { for: "provider", until: "2026-10-12T13:50:00.000Z", ms: minutes, solve: "s1" },
      ...owners.map((owner) => ({ for: "provider", until: "2026-10-19T13:30:00.000Z", ms: week, ...owner })),
    ]);
    const bareLog = logIn("bare-limit");
    const bareHost = hostOf(() => 0);
    const bare = "Codex error: The usage limit has been reached";
    const context = "exceeded the context usage limit of this model";
    expect(waitableProviderReason(context, NOW)).toBe(false);
    expect(await waitOut(bareLog, context, bareHost.sleep, NOW)).toBe(false);
    for (const reason of [bare, "rate_limit_error", "too many requests"]) {
      expect(waitableProviderReason(reason, NOW)).toBe(true);
      expect(await waitOut(bareLog, reason, bareHost.sleep, NOW)).toBe(true);
    }
    expect(await waitOut(bareLog, bare, bareHost.sleep, NOW)).toBe(false);
    expect(bareHost.slept).toEqual([5, 10, 20].map((each) => each * 60_000));
    expect(waits(bareLog)[0]?.data).toMatchObject({
      until: new Date(NOW.getTime() + 5 * 60_000).toISOString(),
      estimated: true,
    });
    const between: [EventKind, LogEvent["data"], number][] = [
      ["comparison.reported", { session: "g-1", reading: "not-scored" }, 5],
      ["campaign.ended", { ending: "environment", why: "limit" }, 5],
      ["exam.drafted", {}, 5],
      ["referee.draft", { verdict: "approve" }, 5],
      ["referee.draft", { verdict: "skipped" }, 10],
      ["solve.finished", { ending: { outcome: "pass" } }, 5],
      ["solve.finished", { ending: { outcome: "non-result" } }, 10],
      ["build.turn", { billed: 1 }, 5],
      ["build.turn", { billed: 0, usage: { totalTokens: 0 } }, 10],
      ["build.turn", { usage: { totalTokens: 1 } }, 5],
      ["campaign.waited", { for: "provider" }, 5],
      ["campaign.waited", { load: 99 }, 10],
    ];
    for (const [at, [kind, data, minutesNext]] of between.entries()) {
      const [each, eachHost] = [logIn(`bare-${String(at)}`), hostOf(() => 0)];
      await waitOut(each, bare, eachHost.sleep, NOW);
      append(each, kind, data);
      await waitOut(each, bare, eachHost.sleep, NOW);
      expect([kind, data, ...eachHost.slept]).toEqual([kind, data, 5 * 60_000, minutesNext * 60_000]);
    }
  });

  it("starts the crash rule's count again, as an ending does, and a wait on the load does not", () => {
    const crashed = (at: number): LogEvent => ({
      kind: "exam.finished",
      at: new Date(at).toISOString(),
      data: { session: `x-${String(at)}`, ended: "crashed", crash: "limit · resets 3:50pm" },
    });
    const waited = (data: LogEvent["data"]): LogEvent => ({
      kind: "campaign.waited",
      at: NOW.toISOString(),
      data,
    });
    expect(crashedRun([crashed(1), crashed(2)]).count).toBe(2);
    expect(crashedRun([crashed(1), waited({ for: "provider" }), crashed(2)]).count).toBe(1);
    expect(crashedRun([crashed(1), waited({ load: 99 }), crashed(2)]).count).toBe(2);
  });

  it("starts the crash rule's count again at the first turn served to a session that does not crash", () => {
    const ending = (kind: LogEvent["kind"], session: string, ended: string): LogEvent => ({
      kind,
      at: NOW.toISOString(),
      data: { session, ended, crash: ended === "crashed" ? "exited 1" : null },
    });
    const turn = (session: string, error: string | null = null): LogEvent => ({
      kind: "build.turn",
      at: NOW.toISOString(),
      data: { session, turn: 1, error },
    });
    const two = [ending("build.finished", "b-1", "crashed"), ending("build.finished", "b-2", "crashed")];
    const beside = ending("exam.finished", "x-1", "crashed");
    expect(crashedRun([...two, turn("b-3"), beside]).count).toBe(1);
    const stopped = ending("build.finished", "b-3", "stopped");
    expect(crashedRun([...two, turn("b-3"), beside, stopped]).count).toBe(1);
    expect(crashedRun([...two, turn("b-3", "overloaded"), beside]).count).toBe(3);
    const crashed = ending("build.finished", "b-3", "crashed");
    expect(crashedRun([...two, turn("b-3"), beside, crashed]).count).toBe(4);
    const row = ["x-1", "x-2", "x-3"].flatMap((id) => [ending("exam.finished", id, "crashed"), turn("b-3")]);
    expect(crashedRun([turn("b-3"), ...row]).count).toBe(3);
    for (const [changed, checkpointed, count] of [
      [true, "b-2", 0],
      [true, "b-1", 2],
      [false, "b-2", 2],
    ] as const) {
      const kept: LogEvent = {
        kind: "build.checkpoint",
        at: NOW.toISOString(),
        data: { session: checkpointed },
      };
      const last = ending("build.finished", "b-2", "crashed");
      expect(crashedRun([...two.slice(0, 1), kept, { ...last, data: { ...last.data, changed } }]).count).toBe(
        count,
      );
    }
  });

  it("is waited out after any seat's session crashed on it, a draft's as a Builder's", async () => {
    const log = logIn("draft");
    const host = hostOf(() => 0);
    const reset = `limit reached|${String(Math.ceil(Date.now() / 1000) + 3600)}`;
    append(log, "draft.finished", { session: "d-1", tries: 0, ended: "crashed", crash: reset });
    expect(crashedRun(read(log))).toEqual({ count: 1, crash: reset });
    await waitCrashed(log, host);
    expect(host.slept).toHaveLength(1);
    expect(waits(log).map(({ data }) => data.exam)).toEqual(["d-1"]);
    expect(crashedRun(read(log)).count).toBe(0);
    append(log, "draft.finished", { session: "d-2", tries: 1, ended: "crashed", crash: "exited 1" });
    expect(crashedRun(read(log)).count).toBe(0);
  });
});

describe("the wait after a session the network failed", () => {
  const crash = (log: string, session: string, said: string) =>
    append(log, "exam.finished", { session, ended: "crashed", crash: said, held: [] });

  it("is owed where the provider's edge refused the session, and never where its API did", async () => {
    const [edge, api] = [logIn("edge"), logIn("api")];
    const [waited, unwaited] = [hostOf(() => 0), hostOf(() => 0)];
    for (const session of ["x-1", "x-2", "x-3"]) {
      crash(edge, session, "Failed to authenticate. API Error: 403 Attention Required! | Cloudflare");
      append(edge, "campaign.waited", { for: "load", ms: 1000 });
      await waitCrashed(edge, waited);
      await waitCrashed(edge, waited);
      crash(api, session, 'API Error: 403 {"error":{"type":"permission_error","message":"credit"}}');
      await waitCrashed(api, unwaited);
    }
    expect(waited.slept).toEqual([60_000, 300_000]);
    expect(waits(edge).map(({ data }) => data.for)).toEqual(["load", "network", "load", "network", "load"]);
    expect(crashedRun(read(edge)).count).toBe(3);
    expect(unwaited.slept).toEqual([]);
    expect(waits(api)).toEqual([]);
    expect(crashedRun(read(api)).count).toBe(3);
  });

  it("shares 1m then 5m waits across network and invalidated OAuth token errors, resets only on real recovery, collapses concurrent-seat overlap, and stops on abort", async () => {
    const log = logIn("shared-network");
    const host = hostOf(() => 0);
    append(log, "comparison.started", { session: "g-1", old: "h0", fresh: "h1", versions: ["v1"] });
    expect(
      await waitedFor(log, new Error("getaddrinfo ENOTFOUND api.example.com"), host, { build: "b-1" }),
    ).toBe(true);
    append(log, "build.turn", { session: "b-1", turn: 1, error: null, billed: 1 });
    append(log, "solve.finished", { solve: "s-nr", ending: { outcome: "non-result", kind: "provider" } });
    append(log, "draft.finished", { session: "d-1", ended: "crashed", crash: "invalidated oauth token" });
    expect(
      await waitedFor(log, "Encountered invalidated oauth token for user, failing request", host, {
        build: "b-1",
      }),
    ).toBe(true);
    expect(await waitedFor(log, new Error("ECONNRESET"), host, { build: "b-1" })).toBe(false);
    expect(host.slept).toEqual([60_000, 300_000]);

    const overlapLog = logIn("net-overlap");
    const overlapHost = hostOf(() => 0);
    expect(await waitedFor(overlapLog, "ENOTFOUND", overlapHost, { build: "b-1" })).toBe(true);
    expect(await waitedFor(overlapLog, "ENOTFOUND", overlapHost, { exam: "x-1" })).toBe(true);
    expect(await waitedFor(overlapLog, "ENOTFOUND", overlapHost, { build: "b-1" })).toBe(true);
    expect(await waitedFor(overlapLog, "ENOTFOUND", overlapHost, { build: "b-1" })).toBe(false);
    expect(overlapHost.slept).toEqual([60_000, 300_000, 300_000]);

    const resets: [EventKind, LogEvent["data"]][] = [
      ["solve.finished", { solve: "s-ok", ending: { outcome: "pass" } }],
      ["draft.finished", { session: "d-2", ended: "stands" }],
      ["comparison.reported", { session: "g-1", reading: "no-step" }],
      ["campaign.ended", { ending: "environment", why: "network" }],
      ["contract.frozen", { contract: "c1" }],
      ["referee.draft", { session: "d-1", verdict: "sound" }],
      ["build.turn", { session: "b-1", turn: 2, stopReason: "endTurn", error: null }],
    ];
    for (const [at, [kind, data]] of resets.entries()) {
      const each = logIn(`net-reset-${String(at)}`);
      const eachHost = hostOf(() => 0);
      expect(await waitedFor(each, "ENOTFOUND", eachHost)).toBe(true);
      append(each, kind, data);
      expect(await waitedFor(each, "ENOTFOUND", eachHost)).toBe(true);
      expect([kind, ...eachHost.slept]).toEqual([kind, 60_000, 60_000]);
    }
    expect(
      await waitedFor(
        logIn("nonretryable-network"),
        "Provider is not configured (Cloudflare)",
        hostOf(() => 0),
      ),
    ).toBe(false);

    const oauth = logIn("oauth-crash");
    const oauthHost = hostOf(() => 0);
    for (const [session, ended] of [
      ["d-1", "crashed"],
      ["d-2", "crashed"],
      ["d-3", "crashed"],
    ] as const) {
      append(oauth, "draft.finished", {
        session,
        tries: 0,
        ended,
        crash: "Encountered invalidated oauth token for user, failing request",
      });
      await waitCrashed(oauth, oauthHost);
    }
    expect(oauthHost.slept).toEqual([60_000, 300_000]);

    const abortLog = logIn("net-abort");
    const ac = new AbortController();
    const abortedHost = hostOf(() => 0);
    const abortSleep = async () => {
      ac.abort();
    };
    expect(
      await waitedFor(abortLog, "ENOTFOUND", { ...abortedHost, sleep: abortSleep }, { kill: ac.signal }),
    ).toBe(false);
    expect(await waitedFor(abortLog, "ENOTFOUND", abortedHost, { kill: AbortSignal.abort() })).toBe(false);
  });

  it("polls while paused with a live abort signal until aborted", async () => {
    const log = logIn("paused-signal");
    append(log, "campaign.word", { word: "pause" });
    for (const [waitMs, expected] of [
      [50, 50],
      [HOST.waitMs, 5000],
    ] as const) {
      const ac = new AbortController();
      const slept: number[] = [];
      const sleep = async (ms: number) => {
        if (slept.push(ms) === 1) return;
        ac.abort();
        await Bun.sleep(0);
        throw new Error("pause sleep outlasted cancellation");
      };
      expect(await waitPaused(log, 0, 60, { host: { ...HOST, waitMs, sleep }, signal: ac.signal })).toBe(
        true,
      );
      expect(slept).toEqual([expected, expected]);
    }
  });
});
