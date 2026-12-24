import { describe, expect, it } from "bun:test";
import { namesOf } from "../src/campaign/admission.ts";
import type { EventKind, LogEvent } from "../src/kernel/log.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";

const at = "2026-10-14T00:00:00.000Z";
const event = (kind: EventKind, data: JsonObject): LogEvent => ({ at, kind, data });
const [starter, first, second, third] = ["a".repeat(64), "b".repeat(64), "c".repeat(64), "d".repeat(64)];

const round = (id: string, parent: string, version: string, old: string): LogEvent[] => [
  event("build.started", { session: id, parent }),
  event("harness.version", { session: id, parent, version }),
  event("build.finished", { session: id, harness: version }),
  event("comparison.started", { session: `${id}-c`, starter, old, fresh: version }),
];

describe("harness names", () => {
  it("keeps each letter whatever is appended after, a harness named again and a promotion among it", () => {
    const log = [...round("b-1", starter, first, starter), ...round("b-2", first, second, starter)];
    expect(namesOf(log.slice(0, 1)).get(starter)).toBe("A");
    const before = namesOf(log);
    const after = namesOf([
      ...log,
      event("harness.promoted", { harness: second, from: starter }),
      ...round("b-3", second, third, second),
      event("comparison.started", { session: "g-1", starter, old: second, fresh: first }),
    ]);
    expect([starter, first, second].map((each) => before.get(each))).toEqual(["A", "B", "C"]);
    expect([starter, first, second, third].map((each) => after.get(each))).toEqual(["A", "B", "C", "D"]);
    const many = Array.from({ length: 28 }, (_, nth) => String(nth).padStart(64, "0"));
    const named = namesOf([
      event("comparison.started", { session: "g-1", starter, old: "starter", fresh: 7 }),
      ...many.map((harness) =>
        event("harness.version", { session: "b-1", parent: harness, version: harness }),
      ),
    ]);
    expect([named.size, ...[0, 24, 25, 26].map((nth) => named.get(many[nth] ?? ""))]).toEqual([
      29,
      "B",
      "Z",
      "AA",
      "AB",
    ]);
  });
});
