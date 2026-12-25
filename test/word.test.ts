import { describe, expect, it } from "bun:test";
import {
  ABLATION_AFTER,
  ablationPause,
  awaitingPromotion,
  boundedPause,
  isAblationPaused,
  PAUSE,
  PAUSE_STOP_WINDOW_MS,
  paused,
  pausePointReached,
  pauseWaitMs,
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
    expect(pauseWaitMs(minutes)).toBe(31 * 60_000);
    const held = START + 32 * 60_000;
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

  it("activates an armed boundary pause only after its report lands, holding 9s later without deadlocking", () => {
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
    const reached = [
      ...armed,
      event("comparison.started", { session: "g-2", starter: "s" }, 5000),
      event("comparison.reported", { session: "g-2", old: "h1", fresh: "h2", reading: "no-step" }, 10_000),
    ];
    expect(reachedPausesSince(reached, 0)[0]?.event.data.after).toBe("reported");
    expect(paused(reached, 0, START + 19_000, minutes)).toBe(true);
    expect(paused(reached, 0, START + 10_000 + PAUSE_STOP_WINDOW_MS - 1, minutes)).toBe(true);
    expect(paused(reached, 0, START + 10_000 + PAUSE_STOP_WINDOW_MS, minutes)).toBe(false);
  });

  it("dates a pause from the event that reached it, and from its own word when it was reached before", () => {
    const report = (n: number) =>
      event(
        "comparison.reported",
        { session: `g-${String(n)}`, old: "s", fresh: "h", reading: "no-step" },
        n,
      );
    const asked = (base: number | null, after = "reported") =>
      word({ word: PAUSE, after, ...(base === null ? {} : { base }) }, 10);
    for (const [events, reachedIndex, bounded] of [
      [[asked(0), report(1), report(2)], 1, true],
      [[asked(1), report(1), report(2)], 2, true],
      [[report(1), report(2), asked(0)], 2, true],
      [[report(1), report(2), asked(0), report(3)], 2, true],
      [[asked(null), report(1)], 0, false],
      [[asked(0, "next"), report(1)], 0, false],
    ] as const)
      expect(reachedPausesSince(events, 0)).toMatchObject([{ reachedIndex, bounded }]);
  });

  it("reaches pre-solves when a new comparison is named, never on other moves or a comparison already solving", () => {
    const move = (named: string, session: string, ms: number) =>
      event("campaign.move", { move: named, session }, ms);
    const armed = [
      event("campaign.opened", {}, 0),
      move("compare", "g-1", 1000),
      event("comparison.started", { session: "g-1", starter: "s" }, 1000),
      word({ word: PAUSE, why: "runs pause --after pre-solves", after: "pre-solves", base: 1 }, 2000),
      move("compare", "g-1", 3000),
      event("comparison.reported", { session: "g-1", old: "s", fresh: "h", reading: "no-step" }, 4000),
      move("examine", "x-2", 5000),
      event("exam.finished", { session: "x-2" }, 6000),
    ];
    expect(boundedPause(armed, 0)).toBe(false);
    const reached = [...armed, move("compare", "g-2", 7000)];
    expect(reachedPausesSince(reached, 0)).toMatchObject([
      { bounded: true, reached: START + 7000, reachedIndex: armed.length },
    ]);
    const solving = [...reached, event("comparison.started", { session: "g-2", starter: "s" }, 8000)];
    expect(boundedPause(solving, 0)).toBe(true);
    expect(boundedPause(solving, reached.length)).toBe(false);
  });

  it("holds across unpromoted steps, latches pre-promotion arming onto the promotion, and keeps reached pauses intact across self-stop teardown", () => {
    const minutes = 30 * 60;
    const preArmed = [
      event("campaign.opened", {}, 0),
      word({ word: PAUSE, why: "runs pause --after reported", after: "reported", base: 0 }, 1000),
      event("comparison.started", { session: "g-1", starter: "s" }, 2000),
      event("comparison.reported", { session: "g-1", old: "s", fresh: "h1", reading: "step" }, 300_000),
    ];
    expect(awaitingPromotion(preArmed)).toEqual(["h1"]);
    for (const after of ["reported", "reported|examined"])
      expect(pausePointReached(preArmed, after, 0)).toBe(false);
    expect(paused(preArmed, 0, START + 301_000, minutes)).toBe(false);
    const byHand = [event("campaign.opened", { attended: true }, 0), ...preArmed.slice(1)];
    expect(pausePointReached(byHand, "reported|examined", 0)).toBe(true);

    const promoted = [...preArmed, event("harness.promoted", { harness: "h1" }, 1_500_000)];
    expect(awaitingPromotion(promoted)).toEqual([]);
    expect(awaitingPromotion([...promoted, event("harness.promoted", { harness: "s" }, 1_600_000)])).toEqual(
      [],
    );
    expect(pausePointReached(promoted, "reported", 0)).toBe(true);
    expect(paused(promoted, 0, START + 1_510_000, minutes)).toBe(true);
    expect(paused(promoted, 0, START + 1_500_000 + PAUSE_STOP_WINDOW_MS - 1, minutes)).toBe(true);
    expect(paused(promoted, 0, START + 1_500_000 + PAUSE_STOP_WINDOW_MS, minutes)).toBe(false);
    expect(reachedPausesSince(promoted, 0)[0]?.event.data.after).toBe("reported");

    const halted = [
      ...promoted,
      event("build.call", { session: "b-2" }, 1_500_000 + PAUSE_STOP_WINDOW_MS + 500),
      event("build.finished", { session: "b-2", ended: "stopped" }, 1_500_000 + PAUSE_STOP_WINDOW_MS + 1000),
    ];
    expect(boundedPause(halted, 0)).toBe(true);
    expect(boundedPause([...halted, word({ word: "continue" })], 0)).toBe(true);
    expect(boundedPause([...halted, word({ word: "stop" })], 0)).toBe(false);
    expect(boundedPause([event("campaign.opened", {}), word({ word: "pause" })], 0)).toBe(false);
    expect(reachedPausesSince(halted, 0)[0]?.event.data.after).toBe("reported");
  });

  it("triggers ablationPause at 2 settled candidate comparisons, and yields once on resume", () => {
    const minutes = 30 * 60;
    const comp = (n: number, reading: string, old = "s", fresh = `h${String(n)}`) => [
      event("comparison.started", { session: `g-${String(n)}`, starter: "s" }, n * 1000),
      event("comparison.reported", { session: `g-${String(n)}`, old, fresh, reading }, n * 1000 + 500),
    ];

    const oneNoStep = [event("campaign.opened", {}), ...comp(1, "no-step")];
    expect(ablationPause(oneNoStep)).toBeNull();

    const twoNoStep = [...oneNoStep, ...comp(2, "no-step")];
    expect(ablationPause(twoNoStep)).toBe("--ablation (2 comparisons)");

    expect(ablationPause([...oneNoStep, ...comp(2, "check-defects")])).toBeNull();

    const unpromoted = [...oneNoStep, ...comp(2, "step")];
    expect(ablationPause(unpromoted)).toBeNull();
    expect(ablationPause([...unpromoted, event("harness.promoted", { harness: "h2" }, 2600)])).toBe(
      "--ablation (2 comparisons)",
    );

    const starterAgain = [
      event("campaign.opened", {}),
      ...comp(1, "step", "s", "h1"),
      event("harness.promoted", { harness: "h1" }, 1600),
      ...comp(2, "no-step", "h1", "s"),
    ];
    expect(ablationPause(starterAgain)).toBeNull();
    expect(ablationPause([...starterAgain, ...comp(3, "no-step", "h1", "h3")])).toBe(
      "--ablation (3 comparisons)",
    );

    const pausedWord = word({ word: PAUSE, why: "--ablation (2 comparisons)", after: ABLATION_AFTER }, 5000);
    const afterAblation = [...twoNoStep, pausedWord];
    expect(boundedPause(afterAblation, 0)).toBe(true);
    expect(boundedPause([...afterAblation, word({ word: "stop" }, 5100)], 0)).toBe(false);
    expect(reachedPausesSince(afterAblation, 0)[0]?.event.data.after).toBe(ABLATION_AFTER);
    expect(paused(afterAblation, 0, START + 5100, minutes)).toBe(false);
    expect(ablationPause(afterAblation)).toBeNull();
    expect(ablationPause([...afterAblation, word({ word: "stop" }, 5100)])).toBeNull();
    expect(isAblationPaused([])).toBe(false);
    expect(isAblationPaused(twoNoStep)).toBe(false);
    expect(isAblationPaused([...twoNoStep, word({ word: "stop", after: ABLATION_AFTER }, 5000)])).toBe(false);
    expect(isAblationPaused(afterAblation)).toBe(true);
    expect(isAblationPaused([...afterAblation, event("comparison.started", { session: "g-5" }, 5100)])).toBe(
      false,
    );
    expect(isAblationPaused([...afterAblation, event("build.started", { session: "b-9" }, 5100)])).toBe(
      false,
    );
    expect(isAblationPaused([event("exam.started", { session: "x-1" }, 100), ...afterAblation])).toBe(false);
    expect(isAblationPaused([...afterAblation, word({ word: "tasks" }, 5100)])).toBe(true);
    for (const durable of [true, false])
      expect(isAblationPaused([event("build.started", { session: "b-1", durable }), ...afterAblation])).toBe(
        durable,
      );

    const manualEarlier = [
      event("campaign.opened", {}),
      word({ word: PAUSE, why: "runs pause --after reported", after: "reported", base: 0 }, 100),
      ...comp(1, "no-step"),
      ...comp(2, "no-step"),
    ];
    expect(ablationPause(manualEarlier)).toBe("--ablation (2 comparisons)");
  });
});
