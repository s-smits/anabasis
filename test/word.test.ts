import { describe, expect, it } from "bun:test";
import {
  ABLATION_AFTER,
  ablationPause,
  boundedPause,
  isAblationPaused,
  PAUSE,
  PAUSE_STOP_WINDOW_MS,
  paused,
  pausePointReached,
  pauseWaitMs,
  pendingAfterReport,
  pendingSignals,
  reachedPausesSince,
  SIGNAL_KINDS,
} from "../src/campaign/opening.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";

const START = Date.parse("2026-11-09T00:00:00.000Z");
const event = (kind: LogEvent["kind"], data: JsonObject, ms = 0): LogEvent => ({
  at: new Date(START + ms).toISOString(),
  kind,
  data,
});
const word = (data: JsonObject, ms = 0) => event("campaign.word", data, ms);

describe("an operator's word", () => {
  it("is pending until the event that acts on it names it, for a stop, other tasks and a total", () => {
    const left = [
      event("campaign.opened", {}),
      word({ word: "stop", why: "enough" }),
      word({ word: "tasks" }),
      word({ word: "budget", dollars: 50 }),
    ];
    expect(pendingSignals(left)).toEqual([
      { at: 1, kind: "stop", why: "enough", dollars: null },
      { at: 2, kind: "tasks", why: "", dollars: null },
      { at: 3, kind: "budget", why: "", dollars: 50 },
    ]);
    const answered = [
      ...left,
      event("campaign.move", { move: "examine", answers: [2] }),
      event("campaign.opened", { answers: [3] }),
    ];
    expect(pendingSignals(answered).map(({ kind }) => kind)).toEqual(["stop"]);
    expect(pendingSignals([...answered, event("campaign.ended", { answers: [1] })])).toEqual([]);
  });

  it("is never pending as a pause or as a word no move reads, however long ago it was left", () => {
    const left = [
      event("campaign.opened", {}),
      word({ word: "pause" }),
      word({ word: "cause", why: "x" }),
      word({ word: 7 }),
      word({ word: "stop" }),
    ];
    expect(pendingSignals(left).map(({ at, kind }) => [at, kind])).toEqual([[4, "stop"]]);
    expect(SIGNAL_KINDS).not.toContain(PAUSE);
  });

  it("holds the solves as a pause for its wait and a minute, from the process it was left for on", () => {
    const minutes = 30 * 60;
    const held = START + pauseWaitMs(minutes) + 60_000;
    const left = [event("campaign.opened", {}), word({ word: "pause" })];
    expect(paused(left, 0, START, minutes)).toBe(true);
    expect(paused(left, 0, held - 1, minutes)).toBe(true);
    expect(paused(left, 0, held, minutes)).toBe(false);
    expect(paused(left, 2, START, minutes)).toBe(false);
    const unknown = [word({ word: PAUSE, after: "unknown", base: 0 })];
    expect(paused(unknown, 0, START + PAUSE_STOP_WINDOW_MS - 1, minutes)).toBe(true);
    expect(paused(unknown, 0, START + PAUSE_STOP_WINDOW_MS, minutes)).toBe(false);
    expect(paused([event("campaign.opened", {}), word({ word: "stop" })], 0, START, minutes)).toBe(false);
  });

  it("activates an armed boundary pause only after its report and starter confirmation land, holding 9s later without deadlocking", () => {
    const minutes = 30 * 60;
    const armed = [
      event("campaign.opened", {}),
      event("comparison.started", { session: "g-1", starter: "s" }),
      event("comparison.reported", { session: "g-1", old: "s", fresh: "h1", reading: "step" }),
      event("harness.promoted", { harness: "h1" }),
      word({ word: PAUSE, why: "runs pause --after reported", after: "reported", base: 1 }, 1000),
    ];
    expect(reachedPausesSince(armed, 0)[0]).toBeUndefined();
    expect(paused(armed, 0, START + 2000, minutes)).toBe(false);
    const unread = [
      ...armed,
      event("comparison.started", { session: "g-2", starter: "s" }, 5000),
      event("comparison.reported", { session: "g-2", old: "h1", fresh: "h2", reading: "no-step" }, 6000),
    ];
    expect(reachedPausesSince(unread, 0)[0]).toBeUndefined();
    expect(paused(unread, 0, START + 7000, minutes)).toBe(false);
    const reached = [
      ...unread,
      event("comparison.started", { session: "g-3", starter: "s" }, 8000),
      event(
        "comparison.reported",
        {
          session: "g-3",
          old: "h1",
          fresh: "s",
          reading: "no-step",
          level: 0.05,
          scored: { differences: [-1, -1, -1, -1, -1] },
        },
        10_000,
      ),
    ];
    expect(reachedPausesSince(reached, 0)[0]?.event.data.after).toBe("reported");
    expect(paused(reached, 0, START + 19_000, minutes)).toBe(true);
    expect(paused(reached, 0, START + 10_000 + PAUSE_STOP_WINDOW_MS - 1, minutes)).toBe(true);
    expect(paused(reached, 0, START + 10_000 + PAUSE_STOP_WINDOW_MS, minutes)).toBe(false);
  });

  it("holds across unpromoted steps, latches pre-promotion arming onto starter confirmation, and keeps reached pauses intact across self-stop teardown", () => {
    const minutes = 30 * 60;
    const preArmed = [
      event("campaign.opened", {}, 0),
      word({ word: PAUSE, why: "runs pause --after reported", after: "reported", base: 0 }, 1000),
      event("comparison.started", { session: "g-1", starter: "s" }, 2000),
      event("comparison.reported", { session: "g-1", old: "s", fresh: "h1", reading: "step" }, 300_000),
    ];
    expect(pendingAfterReport(preArmed)).toEqual(["the promotion of a reported step"]);
    expect(pausePointReached(preArmed, "reported", 0)).toBe(false);
    expect(paused(preArmed, 0, START + 301_000, minutes)).toBe(false);
    expect(
      pausePointReached(
        [
          event("campaign.opened", {}, 0),
          event(
            "comparison.reported",
            { old: "s", fresh: "h1", reading: "not-scored", abandoned: true },
            1000,
          ),
        ],
        "reported",
        0,
      ),
    ).toBe(false);

    const confirmed = [
      ...preArmed,
      event("harness.promoted", { harness: "h1" }, 301_000),
      event("comparison.started", { session: "g-2", starter: "s" }, 400_000),
      event(
        "comparison.reported",
        {
          session: "g-2",
          old: "h1",
          fresh: "s",
          reading: "no-step",
          level: 0.05,
          scored: { differences: [-1, -1, -1, -1, -1] },
        },
        1_500_000,
      ),
    ];
    expect(pendingAfterReport(confirmed)).toEqual([]);
    expect(pausePointReached(confirmed, "reported", 0)).toBe(true);
    expect(paused(confirmed, 0, START + 1_510_000, minutes)).toBe(true);
    expect(paused(confirmed, 0, START + 1_500_000 + PAUSE_STOP_WINDOW_MS - 1, minutes)).toBe(true);
    expect(paused(confirmed, 0, START + 1_500_000 + PAUSE_STOP_WINDOW_MS, minutes)).toBe(false);
    expect(reachedPausesSince(confirmed, 0)[0]?.event.data.after).toBe("reported");

    const halted = [
      ...confirmed,
      event("build.call", { session: "b-2" }, 1_500_000 + PAUSE_STOP_WINDOW_MS + 500),
      event("build.finished", { session: "b-2", ended: "stopped" }, 1_500_000 + PAUSE_STOP_WINDOW_MS + 1000),
    ];
    expect(boundedPause(halted, 0)).toBe(true);
    expect(boundedPause([...halted, word({ word: "continue" })], 0)).toBe(true);
    expect(boundedPause([...halted, word({ word: "stop" })], 0)).toBe(false);
    expect(boundedPause([event("campaign.opened", {}), word({ word: "pause" })], 0)).toBe(false);
    expect(reachedPausesSince(halted, 0)[0]?.event.data.after).toBe("reported");
  });

  it("triggers ablationPause at 2 confirmed net promotions or 4 settled comparisons, waits for starter confirmation, and yields once on resume", () => {
    const minutes = 30 * 60;
    const comp = (n: number, reading: string, old = "s", fresh = `h${String(n)}`, scored?: JsonObject) => [
      event("comparison.started", { session: `g-${String(n)}`, starter: "s" }, n * 1000),
      event(
        "comparison.reported",
        {
          session: `g-${String(n)}`,
          old,
          fresh,
          reading,
          ...(scored === undefined ? {} : { level: 0.05, scored }),
        },
        n * 1000 + 500,
      ),
    ];
    const confirmed = { differences: [-1, -1, -1, -1, -1] };
    const failed = { differences: [0, 0, 0, 0, 0] };

    const threeNoStep = [
      event("campaign.opened", {}),
      ...comp(1, "no-step"),
      ...comp(2, "no-step"),
      ...comp(3, "no-step"),
    ];
    expect(ablationPause(threeNoStep)).toBeNull();

    const fourNoStep = [...threeNoStep, ...comp(4, "no-step")];
    expect(ablationPause(fourNoStep)).toBe("--ablation (4 comparisons, 0 promotions)");

    const fourUnpromoted = [...threeNoStep, ...comp(4, "step")];
    expect(ablationPause(fourUnpromoted)).toBeNull();

    const twoPromosUnread = [
      event("campaign.opened", {}),
      ...comp(1, "step", "s", "h1"),
      event("harness.promoted", { harness: "h1" }, 1600),
      ...comp(2, "no-step", "h1", "s", confirmed),
      ...comp(3, "step", "h1", "h2"),
      event("harness.promoted", { harness: "h2" }, 3600),
    ];
    expect(ablationPause(twoPromosUnread)).toBeNull();

    const twoPromosConfirmed = [...twoPromosUnread, ...comp(4, "no-step", "h2", "s", confirmed)];
    expect(ablationPause(twoPromosConfirmed)).toBe("--ablation (2 promotions in 4 comparisons)");

    const twoPromosRevertedPending = [...twoPromosUnread, ...comp(4, "no-step", "h2", "s", failed)];
    expect(ablationPause(twoPromosRevertedPending)).toBeNull();

    const oneNetAfterRevert = [
      event("campaign.opened", {}),
      ...comp(1, "step", "s", "h1"),
      event("harness.promoted", { harness: "h1" }, 1600),
      ...comp(2, "no-step", "h1", "s", confirmed),
      ...comp(3, "step", "h1", "h2"),
      event("harness.promoted", { harness: "h2" }, 3600),
      event("harness.reverted", { harness: "h1", from: "h2" }, 3900),
    ];
    expect(ablationPause(oneNetAfterRevert)).toBeNull();
    const afterRevertWith3Candidates = [...oneNetAfterRevert, ...comp(4, "no-step", "h1", "h3")];
    expect(ablationPause(afterRevertWith3Candidates)).toBeNull();
    expect(ablationPause([...afterRevertWith3Candidates, ...comp(5, "no-step", "h1", "h4")])).toBe(
      "--ablation (5 comparisons, 1 promotion)",
    );

    const onePromoPlusTwoMisses = [
      event("campaign.opened", {}),
      ...comp(1, "no-step", "s", "h1"),
      ...comp(2, "no-step", "s", "h2"),
      ...comp(3, "step", "s", "h3"),
      event("harness.promoted", { harness: "h3" }, 3600),
      ...comp(4, "no-step", "h3", "s", confirmed),
    ];
    expect(ablationPause(onePromoPlusTwoMisses)).toBeNull();
    expect(ablationPause([...onePromoPlusTwoMisses, ...comp(5, "no-step", "h3", "h4")])).toBe(
      "--ablation (5 comparisons, 1 promotion)",
    );

    const resetToStarter = [
      event("campaign.opened", { starter: "s" }),
      ...comp(1, "step", "s", "h1"),
      event("harness.promoted", { harness: "h1", from: "s" }, 1600),
      ...comp(2, "no-step", "h1", "s", confirmed),
      ...comp(3, "step", "h1", "s"),
      event("harness.promoted", { harness: "s", from: "h1" }, 3600),
    ];
    expect(ablationPause(resetToStarter)).toBeNull();

    const pausedWord = word(
      { word: PAUSE, why: "--ablation (4 comparisons, 0 promotions)", after: ABLATION_AFTER },
      5000,
    );
    const afterAblation = [...fourNoStep, pausedWord];
    expect(boundedPause(afterAblation, 0)).toBe(true);
    expect(boundedPause([...afterAblation, word({ word: "stop" }, 5100)], 0)).toBe(false);
    expect(reachedPausesSince(afterAblation, 0)[0]?.event.data.after).toBe(ABLATION_AFTER);
    expect(paused(afterAblation, 0, START + 5100, minutes)).toBe(false);
    expect(ablationPause(afterAblation)).toBeNull();
    expect(ablationPause([...afterAblation, word({ word: "stop" }, 5100)])).toBeNull();
    expect(isAblationPaused([])).toBe(false);
    expect(isAblationPaused(fourNoStep)).toBe(false);
    expect(isAblationPaused([...fourNoStep, word({ word: "stop", after: ABLATION_AFTER }, 5000)])).toBe(
      false,
    );
    expect(isAblationPaused(afterAblation)).toBe(true);
    expect(isAblationPaused([...afterAblation, event("comparison.started", { session: "g-5" }, 5100)])).toBe(
      false,
    );
    expect(isAblationPaused([...afterAblation, event("build.started", { session: "b-9" }, 5100)])).toBe(
      false,
    );
    expect(isAblationPaused([event("exam.started", { session: "x-1" }, 100), ...afterAblation])).toBe(false);

    const manualEarlier = [
      event("campaign.opened", {}),
      word({ word: PAUSE, why: "runs pause --after reported", after: "reported", base: 0 }, 100),
      ...comp(1, "no-step"),
      ...comp(2, "no-step"),
      ...comp(3, "no-step"),
      ...comp(4, "no-step"),
    ];
    expect(ablationPause(manualEarlier)).toBe("--ablation (4 comparisons, 0 promotions)");
  });
});
