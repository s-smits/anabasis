import { asNumber, asRecord, asString, isString, recordOf } from "../meta/json-shape.ts";
import type { JsonObject, JsonValue } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { DELIVERABLES, manifestOf } from "./answer-files.ts";
import type { FileManifest } from "./answer-files.ts";
import { conditionsOf, limitsIn } from "./condition.ts";
import type { Condition, Limits } from "./condition.ts";
import { eventsOf } from "./log.ts";
import type { LogEvent } from "./log.ts";
import { validScores } from "./verify.ts";
import type { Verdict } from "./verify.ts";

export interface Solve {
  readonly id: string;
  readonly started: number;
  readonly finished: number | null;
  readonly condition: string;
  readonly ending: JsonObject | null;
  readonly start: JsonObject;
  readonly end: JsonObject | null;
}

export interface Ran extends Solve {
  readonly under: Condition;
}

interface Ended {
  readonly finished: number;
  readonly end: JsonObject;
}

type Stands = ReadonlyMap<string, string | null>;
type Checked = Pick<Solve, "id" | "ending">;

export interface Judged {
  readonly solve: string;
  readonly task: string | null;
  readonly answer: JsonValue | undefined;
  readonly files?: readonly FileManifest[];
  readonly kind: string;
  readonly fault: string | null;
  readonly checker: Verdict | null;
}

const EXAMINER_STARTS = ["exam.started", "draft.started"] as const;

export function solvesIn(events: readonly LogEvent[], upTo = events.length - 1): Solve[] {
  const solves = new Map<string, Solve>();
  for (const {
    index,
    event: { data },
  } of eventsOf(events, "solve.started", upTo)) {
    if (!isString(data.solve)) continue;
    solves.set(data.solve, {
      id: data.solve,
      started: index,
      finished: null,
      condition: asString(data.condition) ?? "",
      ending: null,
      start: data,
      end: null,
    });
  }
  for (const {
    index,
    event: { data },
  } of eventsOf(events, "solve.finished", upTo)) {
    const started = isString(data.solve) ? solves.get(data.solve) : undefined;
    if (started !== undefined && index > started.started) {
      solves.set(started.id, { ...started, finished: index, ending: asRecord(data.ending), end: data });
    }
  }
  return [...solves.values()];
}

export function examinerSessions(
  events: readonly LogEvent[],
  upTo = events.length - 1,
): Set<JsonValue | undefined> {
  return new Set(
    EXAMINER_STARTS.flatMap((kind) => eventsOf(events, kind, upTo).map(({ event }) => event.data.session)),
  );
}

export function countedSolves(events: readonly LogEvent[], upTo = events.length - 1): Solve[] {
  const sessions = examinerSessions(events, upTo);
  return solvesIn(events, upTo).filter(({ start }) => !sessions.has(start.comparison));
}

export function calibratedTasks(events: readonly LogEvent[]): Set<string> {
  const calibrated = new Set(
    eventsOf(events, "condition.recorded").flatMap(({ event: { data } }) =>
      isString(data.id) && asRecord(data.condition)?.side === "calibrate" ? [data.id] : [],
    ),
  );
  return new Set(
    eventsOf(events, "solve.started").flatMap(({ event: { data } }) =>
      isString(data.condition) && calibrated.has(data.condition) && isString(data.task) ? [data.task] : [],
    ),
  );
}

export function ranUnder(
  events: readonly LogEvent[],
  solves = countedSolves(events),
  upTo = events.length - 1,
): Ran[] {
  if (solves.length === 0) return [];
  const conditions = conditionsOf(events, new Set(solves.map(({ condition }) => condition)), upTo);
  return solves.flatMap((solve) => {
    const under = conditions.get(solve.condition);
    const opened = solve.end?.harness;
    return under === undefined || (isString(opened) && opened !== under.harness) ? [] : [{ ...solve, under }];
  });
}

export function practiceRan(events: readonly LogEvent[]): Ran[] {
  const uncompared = countedSolves(events).filter(({ start }) => start.comparison === undefined);
  return ranUnder(events, uncompared).filter(({ under }) => under.side === "test");
}

export function solverLast(
  events: readonly LogEvent[],
): { readonly model: string; readonly effort: string; readonly limits: Limits } | null {
  const tested = new Map(
    eventsOf(events, "condition.recorded").flatMap(({ event: { data } }) => {
      const condition = asRecord(data.condition);
      return isString(data.id) && condition?.side === "test" ? [[data.id, condition] as const] : [];
    }),
  );
  const started = eventsOf(events, "solve.started").findLast(
    ({ event: { data } }) => isString(data.condition) && tested.has(data.condition),
  )?.event.data.condition;
  const ran = isString(started) ? tested.get(started) : undefined;
  const limits = limitsIn(ran?.limits);
  return ran !== undefined && isString(ran.model) && isString(ran.effort) && limits !== null
    ? { model: ran.model, effort: ran.effort, limits }
    : null;
}

export function ended<Each extends Solve>(solves: readonly Each[]): (Each & Ended)[] {
  return solves
    .flatMap((s) =>
      s.finished !== null && s.end !== null ? [{ ...s, finished: s.finished, end: s.end }] : [],
    )
    .toSorted((a, b) => a.finished - b.finished);
}

export function passed({ ending }: Pick<Solve, "ending">): boolean | null {
  if (ending?.outcome === "pass") return true;
  return ending?.outcome === "fail" || ending?.outcome === "flagged" ? false : null;
}

export function rejected(ending: JsonObject | null | undefined): boolean {
  return ending?.outcome === "fail" && ending.kind === "rejected";
}

export function normalizeRuling(value: unknown): string | null {
  if (!isString(value)) return null;
  return value === "earned" ? "solver-fail" : value;
}

export function rulingsOf(events: readonly LogEvent[], upTo = events.length - 1): Map<string, string | null> {
  return new Map(
    eventsOf(events, "referee.finding", upTo).flatMap(({ event: { data } }) =>
      isString(data.solve) ? [[data.solve, normalizeRuling(data.ruling)] as const] : [],
    ),
  );
}

export function auditErrorOf(events: readonly LogEvent[], solves: readonly string[]): string | null {
  const wanted = new Set(solves);
  return asString(
    eventsOf(events, "referee.finding").findLast(
      ({ event: { data } }) => isString(data.solve) && wanted.has(data.solve) && isString(data.error),
    )?.event.data.error,
  );
}

export function labelsIn(
  events: readonly LogEvent[],
  field: "labels" | "passes" = "labels",
): Map<string, string> {
  const last = new Map(
    eventsOf(events, "comparison.reported").flatMap(({ event: { data } }) =>
      isString(data.session) ? [[data.session, data] as const] : [],
    ),
  );
  return new Map(
    [...last.values()].flatMap((data) =>
      Object.entries(recordOf(asRecord(data.settled)?.[field], asString) ?? {}),
    ),
  );
}

export function effectiveRulings(events: readonly LogEvent[]): Map<string, string | null> {
  return new Map([...rulingsOf(events), ...labelsIn(events)]);
}

export function isExcludedRejection(
  events: readonly LogEvent[],
  solve: Checked,
  rulings: Stands | null = null,
): boolean {
  return rejected(solve.ending) && (rulings ?? effectiveRulings(events)).get(solve.id) !== "solver-fail";
}

export function verdictsOf(events: readonly LogEvent[]): Map<string, Judged> {
  const found = new Map<string, Judged>();
  for (const {
    event: { data },
  } of eventsOf(events, "verdict")) {
    if (!isString(data.solve)) continue;
    found.set(data.solve, {
      solve: data.solve,
      task: asString(data.task),
      answer: data.answer,
      ...keyIfDefined("files", data.files === undefined ? undefined : manifestOf(data.files)),
      kind: asString(data.kind) ?? "",
      fault: asString(data.fault),
      checker: checkerVerdict(data),
    });
  }
  return found;
}

export function checkerVerdict(data: JsonObject): Verdict | null {
  if (data.kind === "pass") {
    return {
      kind: "pass",
      ...keyIfDefined("objective", asNumber(data.objective) ?? undefined),
      ...keyIfDefined("scores", validScores(data.scores) ?? undefined),
    };
  }
  if (data.kind === "fail") {
    const blocking = Array.isArray(data.blocking) ? data.blocking.filter(isString) : [];
    return blocking.length === 0
      ? null
      : {
          kind: "fail",
          blocking,
          ...keyIfDefined("details", recordOf(data.details, asString) ?? undefined),
        };
  }
  return data.kind === "faulty" && isString(data.check) && isString(data.reason)
    ? { kind: "faulty", check: data.check, reason: data.reason }
    : null;
}

interface DeliverablesSummary {
  readonly verdicts: number;
  readonly withFiles: number;
  readonly totalFiles: number;
  readonly maxBytes: number;
  readonly atBound: number;
}

export function deliverablesSummary(
  events: readonly LogEvent[],
  solveIds?: ReadonlySet<string>,
): DeliverablesSummary {
  let [verdicts, withFiles, totalFiles, maxBytes, atBound] = [0, 0, 0, 0, 0];
  for (const {
    event: { data },
  } of eventsOf(events, "verdict")) {
    if (solveIds !== undefined && (!isString(data.solve) || !solveIds.has(data.solve))) continue;
    verdicts += 1;
    const files = manifestOf(data.files);
    if (files.length === 0) continue;
    withFiles += 1;
    totalFiles += files.length;
    const bytes = files.reduce((sum, entry) => sum + entry.bytes, 0);
    maxBytes = Math.max(maxBytes, bytes);
    if (files.length >= DELIVERABLES.count || bytes >= DELIVERABLES.bytes) atBound += 1;
  }
  return { verdicts, withFiles, totalFiles, maxBytes, atBound };
}
