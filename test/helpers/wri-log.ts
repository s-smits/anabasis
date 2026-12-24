import { expect } from "bun:test";
import type { EventKind, LogEvent } from "#src/kernel/log.ts";
import type { Condition } from "#src/kernel/solves.ts";
import { hashJsonValue, requireJsonValue } from "#src/meta/digest.ts";
import { type JsonObject, keyIfDefined } from "#src/meta/json-shape.ts";
import { overview } from "#tools/wri/read.ts";

export const AT = "2026-11-22T12:00:00.000Z";
export const ev = (kind: EventKind, data: JsonObject, at = AT): LogEvent => ({ at, kind, data });

export const gated = (version: string, more: JsonObject = {}, state?: string): LogEvent[] => [
  ev("task.proposed", { version, taskId: version, ...more }),
  ev("task.gate", { version, gate: 1, outcome: "passed" }),
  ...(state === undefined ? [] : [ev("task.state", { version, state })]),
];

interface Solved {
  readonly comparison?: string;
  readonly started?: JsonObject;
  readonly finished?: JsonObject;
  readonly verdict?: JsonObject;
  readonly at?: readonly [start: string, end: string];
}
export function solved(solve: string, condition: Condition, more: Solved = {}): LogEvent[] {
  const id = hashJsonValue(condition);
  const [start, end] = more.at ?? [AT, AT];
  const began = { solve, condition: id, ...keyIfDefined("comparison", more.comparison), ...more.started };
  const { verdict } = more;
  return [
    ev("condition.recorded", { id, condition: requireJsonValue(condition) }, start),
    ev("solve.started", began, start),
    ev("solve.finished", { solve, ending: { outcome: "pass" }, ...more.finished }, end),
    ...(verdict === undefined
      ? []
      : [ev("verdict", { solve, task: condition.task, kind: "pass", ...verdict }, end)]),
  ];
}

interface Compared {
  readonly started?: JsonObject;
  readonly during?: readonly LogEvent[];
  readonly reported?: JsonObject;
  readonly at?: readonly [start: string, end: string];
}
export function compared(
  session: string,
  [old, fresh, starter = old]: readonly [old: string, fresh: string, starter?: string],
  { started, during = [], reported, at = [AT, AT] }: Compared,
): LogEvent[] {
  const arms = { session, old, fresh, starter };
  return [
    ev("comparison.started", { ...arms, ...started }, at[0]),
    ...during,
    ...(reported === undefined ? [] : [ev("comparison.reported", { ...arms, ...reported }, at[1])]),
  ];
}

export const triggered = (log: readonly LogEvent[], name: string): string | null => {
  const found = overview(log).triggers.filter((trigger) => trigger.name === name);
  return found.length === 0 ? null : found.map(({ detail }) => detail).join("\n");
};

export function says(lines: readonly string[], has: readonly string[], lacks: readonly string[] = []): void {
  const text = lines.join("\n");
  for (const part of has) expect(text).toContain(part);
  for (const part of ["SECRET", ...lacks]) expect(text).not.toContain(part);
}

export const draftOf = (more: JsonObject = {}): JsonObject => ({
  domain: "stats",
  scope: "s",
  conventions: "c",
  rules: [{ id: "R1", statement: "ok", source: "s" }],
  answerFormat: { type: "object", properties: { v: { type: "number" } } },
  checks: [{ id: "c1", rule: "R1", assertion: "a" }],
  evaluator: "export const checks = {};",
  tasks: [{ family: "f", publicInput: {}, hidden: null }],
  accept: [],
  reject: [],
  ...more,
});
