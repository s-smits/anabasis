import { describe, expect, it } from "bun:test";
import { UNSETTLED } from "../src/campaign/comparison.ts";
import type { EventKind, LogEvent } from "../src/kernel/log.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { standingWaits } from "../tools/runs/receipt.ts";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

const event = (kind: EventKind, data: JsonObject, offsetMs = 0): LogEvent => ({
  at: new Date(NOW + offsetMs).toISOString(),
  kind,
  data,
});

const waited = (hours: number, seat: JsonObject): LogEvent =>
  event("campaign.waited", { for: "provider", ms: hours * HOUR, ...seat });

describe("standingWaits comparison.reported handling", () => {
  it("ignores abandoned and sessionless comparison.reported events while registered reports clear comparison waits", () => {
    const base: LogEvent[] = [
      event("comparison.started", { session: "g-2", old: "h1", fresh: "h2" }),
      waited(1, { solve: "g-2-t1-0-1" }),
      waited(2, { referee: "judge-2:ab" }),
      waited(3, { exam: "x-1" }),
      waited(4, { build: "b-1" }),
    ];
    const hours = (events: readonly LogEvent[]) =>
      standingWaits(events).map(({ wait }) => (wait.until - NOW) / HOUR);

    expect(
      hours([
        ...base,
        event("comparison.reported", { old: "h1", fresh: "h2", reading: "not-scored", abandoned: true }),
      ]),
    ).toEqual([1, 2, 3, 4]);
    expect(hours([...base, event("comparison.reported", { reading: "no-step" })])).toEqual([1, 2, 3, 4]);
    expect(
      hours([...base, event("comparison.reported", { session: "g-2", reading: "step", settled: UNSETTLED })]),
    ).toEqual([3, 4]);
    expect(
      standingWaits([...base, event("comparison.reported", { session: "g-2", reading: "step" })]).map(
        ({ wait }) => wait,
      ),
    ).toEqual([
      { for: "provider", until: NOW + 3 * HOUR },
      { for: "provider", until: NOW + 4 * HOUR },
    ]);
  });
});
