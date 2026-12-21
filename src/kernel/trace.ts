import { capturedJsonStringify } from "../meta/json-runtime.ts";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  memoByArray,
  textOf,
} from "../meta/json-shape.ts";
import { plural } from "../meta/text.ts";
import { proposalsOf } from "./solves.ts";
import { type EventKind, eventsOf, type LogEvent } from "./log.ts";
import { admissionsOf } from "./task.ts";

export const TRACE_TEXT_BYTES = 64 * 1024;
export const TRACE_ROLES = ["build", "exam", "draft", "referee", "solve"] as const;
export type TraceRole = (typeof TRACE_ROLES)[number];

export interface Degradation {
  readonly seat: TraceRole;
  readonly id: string;
  readonly asked: string;
  readonly served: string;
  readonly turns: number;
  readonly first: string;
  readonly last: string;
  readonly longest: number;
  readonly startTurn: number | null;
  readonly admitted: number;
}

interface Unfinished {
  readonly of: TraceRole;
  readonly id: JsonValue | undefined;
  readonly dollars: number;
  readonly turns: number;
  readonly began: string;
  readonly last: string;
}

interface OpenSession {
  readonly of: TraceRole;
  readonly id: JsonValue | undefined;
  dollars: number;
  turns: number;
  readonly began: string;
  last: string;
}

interface Owner {
  readonly by: string | undefined;
  readonly asked: boolean;
}

interface Mark {
  readonly index: number;
  readonly at: string;
  readonly seat: TraceRole;
  readonly id: string;
}

export interface Turn extends Mark {
  readonly part: "turn";
  readonly turn: number | null;
  readonly text: string;
  readonly stopReason: string | null;
  readonly error: string | null;
  readonly usage: JsonObject | null;
  readonly billed: number | null;
  readonly model: string | null;
}

export interface Call extends Mark {
  readonly part: "call";
  readonly callId: string | null;
  readonly turn: number | null;
  readonly tool: string;
  readonly args: JsonValue;
  readonly isError: boolean;
  readonly unfinished: boolean;
  readonly text: string;
  readonly ms: number | null;
}

interface Compaction extends Mark {
  readonly part: "compacted";
  readonly billed: number;
}

export type Traced = Turn | Call | Compaction;

const ARGUMENT_HEAD = 100;

const BUILD_FINISHED = "build.finished";
const SOLVE_STARTED = "solve.started";
const REFEREE_FINDING = "referee.finding";
const OWNER_KINDS: readonly EventKind[] = [
  "build.started",
  BUILD_FINISHED,
  SOLVE_STARTED,
  REFEREE_FINDING,
  "referee.brief",
  "referee.pair",
];

const SESSION_ID_FIELD = {
  build: "session",
  exam: "session",
  draft: "session",
  referee: "reader",
  solve: "solve",
} as const satisfies Record<TraceRole, string>;
const ROLE_ENDS: Readonly<Record<TraceRole, readonly EventKind[]>> = {
  build: ["build.finished"],
  exam: ["exam.finished"],
  draft: ["draft.finished"],
  referee: [REFEREE_FINDING, "referee.draft", "referee.practice", "referee.brief", "referee.pair"],
  solve: ["solve.finished"],
};
export const sessionIdField = (role: TraceRole): "session" | "solve" | "reader" => SESSION_ID_FIELD[role];

export const traceKind = (role: TraceRole, part: Traced["part"]) => `${role}.${part}` as const;

const TRACE_KINDS = new Map<EventKind, readonly [TraceRole, Traced["part"], string]>(
  TRACE_ROLES.flatMap((role) =>
    (["turn", "call", "compacted"] as const).map((part) => [
      traceKind(role, part),
      [role, part, sessionIdField(role)],
    ]),
  ),
);
const ALL_TRACE_KINDS: readonly EventKind[] = [...TRACE_KINDS.keys()];
const TURN_KINDS: readonly EventKind[] = TRACE_ROLES.map((role) => traceKind(role, "turn"));
const startsOf = (role: TraceRole): readonly EventKind[] =>
  role === "referee" ? ["referee.turn", "referee.compacted"] : [`${role}.started`];
const ROLE_START = new Map(
  TRACE_ROLES.flatMap((role) => startsOf(role).map((kind) => [kind, role] as const)),
);
const START_KINDS = [...ROLE_START.keys()].filter((kind) => kind.endsWith(".started"));
const SERVICE_KINDS: readonly EventKind[] = [
  "campaign.opened",
  ...START_KINDS,
  "task.proposed",
  "exam.finished",
  ...TURN_KINDS,
];

function costOf(usage: JsonValue | undefined): number | null {
  const total = asRecord(asRecord(usage)?.cost)?.total;
  return asNumber(total);
}

const orNull = <T>(value: JsonValue | undefined, is: (value: unknown) => value is T) =>
  is(value) ? value : null;

export function traced({ kind, at, data }: LogEvent, index: number): Traced | null {
  const matched = TRACE_KINDS.get(kind);
  if (matched === undefined) return null;
  const [seat, part, field] = matched;
  const mark = { index, at, seat, id: textOf(data[field]) };
  if (part === "turn") {
    const { usage, turn, text, stopReason, error, responseModel } = data;
    return {
      ...mark,
      part,
      turn: orNull(turn, isNumber),
      text: textOf(text),
      stopReason: orNull(stopReason, isString),
      error: orNull(error, isString),
      usage: asRecord(usage),
      billed: costOf(usage),
      model: orNull(responseModel, isString),
    };
  }
  if (part === "call") {
    const { toolCallId, turn, tool, args, isError, unfinished: open, text, ms } = data;
    return {
      ...mark,
      part,
      callId: orNull(toolCallId, isString),
      turn: orNull(turn, isNumber),
      tool: textOf(tool),
      args: args ?? null,
      isError: isError === true,
      unfinished: open === true,
      text: textOf(text),
      ms: orNull(ms, isNumber),
    };
  }
  const usages = asArray(data.usages);
  return { ...mark, part, billed: usages.reduce<number>((sum, usage) => sum + (costOf(usage) ?? 0), 0) };
}

const ASKED_KINDS: readonly EventKind[] = [
  ...START_KINDS,
  REFEREE_FINDING,
  "referee.draft",
  "referee.practice",
];

export function requestedModels(events: readonly LogEvent[]): Map<string, string> {
  const models = new Map<string, string>();
  for (const {
    event: { kind, data },
  } of eventsOf(events, ASKED_KINDS)) {
    const id = data[sessionIdField(ROLE_START.get(kind) ?? "referee")];
    if (isString(id) && isString(data.model)) models.set(id, data.model);
  }
  return models;
}

export const sameServedModel = (served: string, wanted: string): boolean =>
  served === wanted || served.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/u, "") === wanted;

const readerIds = (data: JsonObject): string[] => [data.reader, ...asArray(data.readers)].filter(isString);

function reviewerRequests(events: readonly LogEvent[]) {
  const models = new Map<string, string>();
  for (const {
    event: { data },
  } of eventsOf(events, ROLE_ENDS.referee)) {
    if (!isString(data.model)) continue;
    for (const id of readerIds(data)) models.set(id, data.model);
  }
  return models;
}

export function modelService(events: readonly LogEvent[], from = 0) {
  const reviews = reviewerRequests(events);
  const asked = new Map<string, string>();
  let reviewer: string | undefined;
  const solves = new Map<string, boolean>();
  const rows = new Map<string, Degradation>();
  const active = new Map<string, { key: string; turn: number | null; length: number }>();
  const checked = new Map<TraceRole, number>();
  const unserved: TraceRole[] = [];
  let unknown = 0;
  let admitted: ReturnType<typeof admissionsOf> | undefined;
  for (const { index, event } of eventsOf(events, SERVICE_KINDS)) {
    const { kind, data } = event;
    if (kind === "campaign.opened") {
      const model = asRecord(asRecord(data.seats)?.reviewer)?.model;
      reviewer = isString(model) ? model : undefined;
      continue;
    }
    const role = ROLE_START.get(kind);
    if (role !== undefined && role !== "referee") {
      const session = `${role}/${textOf(data[sessionIdField(role)])}`;
      active.delete(session);
      if (isString(data.model)) asked.set(session, data.model);
      else asked.delete(session);
      continue;
    }
    if (index < from) continue;
    if (event.kind === "task.proposed" || event.kind === "exam.finished") {
      const session = `exam/${textOf(event.data.session)}`;
      const owner = active.get(session);
      if (event.kind === "exam.finished") active.delete(session);
      else if (owner !== undefined) {
        const row = rows.get(owner.key);
        admitted ??= admissionsOf(events);
        if (row && admitted.get(textOf(event.data.version)) === true)
          rows.set(owner.key, { ...row, admitted: row.admitted + 1 });
      }
      continue;
    }
    if (!event.kind.endsWith(".turn")) continue;
    const each = traced(event, index);
    if (each?.part !== "turn") continue;
    const session = `${each.seat}/${each.id}`;
    const previous = active.get(session);
    active.delete(session);
    if (each.stopReason === "error") {
      unserved.push(each.seat);
      continue;
    }
    const seat = each.seat === "referee" ? (reviews.get(each.id) ?? reviewer) : asked.get(session);
    if (each.seat === "solve" && solves.get(each.id) !== false)
      solves.set(each.id, seat !== undefined && each.model !== null);
    if (each.model === null) continue;
    if (seat === undefined) {
      unknown += 1;
      continue;
    }
    checked.set(each.seat, (checked.get(each.seat) ?? 0) + 1);
    const wanted = seat.slice(seat.indexOf("/") + 1);
    if (sameServedModel(each.model, wanted)) continue;
    const key = `${session}\u0000${seat}\u0000${each.model}`;
    const was = rows.get(key);
    const length =
      previous?.key === key && previous.turn !== null && each.turn === previous.turn + 1
        ? previous.length + 1
        : 1;
    active.set(session, { key, turn: each.turn, length });
    rows.set(key, {
      seat: each.seat,
      id: each.id,
      asked: seat,
      served: each.model,
      turns: (was?.turns ?? 0) + 1,
      first: was?.first ?? each.at,
      last: each.at,
      longest: each.turn === null || was?.longest === 0 ? 0 : Math.max(length, was?.longest ?? 0),
      startTurn:
        was !== undefined && was.longest >= length
          ? was.startTurn
          : each.turn === null
            ? null
            : each.turn - length + 1,
      admitted: was?.admitted ?? 0,
    });
  }
  return { rows: [...rows.values()], checked, solves, unserved, unknown };
}

export function tracesIn(events: readonly LogEvent[]): Traced[] {
  return eventsOf(events, ALL_TRACE_KINDS).flatMap(({ index, event }) => {
    const found = traced(event, index);
    return found === null ? [] : [found];
  });
}

export const callsOf = (traces: readonly Traced[], role: TraceRole): Call[] =>
  traces.filter((each): each is Call => each.part === "call" && each.seat === role);

export function traceOf(
  events: readonly LogEvent[],
  role: TraceRole,
  id: string,
): { turns: Turn[]; calls: Call[] } {
  const turns: Turn[] = [];
  const calls: Call[] = [];
  const field = sessionIdField(role);
  for (const { index, event } of eventsOf(events, [traceKind(role, "turn"), traceKind(role, "call")])) {
    if (event.data[field] !== id) continue;
    const found = traced(event, index);
    if (found?.part === "turn") turns.push(found);
    else if (found?.part === "call") calls.push(found);
  }
  return { turns, calls };
}

export const closingOf = (turns: readonly Turn[]) =>
  turns.map(({ text }) => text).findLast((reply) => reply !== "");

function callSize(call: Call): string {
  const took = call.ms === null ? "" : `, ${(call.ms / 1000).toFixed(1)} s`;
  return `(${plural(call.text.length, "character")}${took})`;
}

const collapse = (text: string) => text.replaceAll(/\s+/gu, " ").trim();

export function failedCallPreviews(calls: readonly Call[]): string[] {
  const failed = calls
    .flatMap((call, at) =>
      call.isError
        ? [`  #${String(at + 1)} ${call.tool}: ${collapse(call.text).slice(0, 240) || "(no output)"}`]
        : [],
    )
    .slice(0, 3);
  return failed.length === 0 ? [] : ["failed calls:", ...failed];
}

export function callList(calls: readonly Call[]): string {
  return (
    calls
      .map((call, index) => {
        const command = asRecord(call.args)?.command;
        const preview = collapse(isString(command) ? command : capturedJsonStringify(call.args));
        const line = preview.length > ARGUMENT_HEAD ? `${preview.slice(0, ARGUMENT_HEAD)}...` : preview;
        const status = call.unfinished
          ? " (unfinished)"
          : `${call.isError ? " failed" : ""} ${callSize(call)}`;
        return `${String(index + 1)} ${call.tool}${status}: ${line}`;
      })
      .join("\n") || "no tool call recorded"
  );
}

export function callText(calls: readonly Call[], number: number): string {
  const call = calls[Math.floor(number) - 1];
  if (call === undefined) throw new Error(`the solve recorded ${String(calls.length)} tool calls`);
  const head = call.unfinished
    ? `call ${String(Math.floor(number))} unfinished ${call.tool}`
    : `call ${String(Math.floor(number))} ${call.isError ? "failed" : "completed"} ${call.tool} ${callSize(call)}`;
  return [
    head,
    `arguments: ${capturedJsonStringify(call.args)}`,
    `result: ${call.text || "(no result recorded)"}`,
  ].join("\n");
}

const endedForRole = (
  of: TraceRole,
  id: string,
  events: readonly LogEvent[],
  minStart: number,
  last: number,
) =>
  new Set<JsonValue | undefined>(
    eventsOf(events, ROLE_ENDS[of]).flatMap(({ index, event }) =>
      index < minStart || index > last
        ? []
        : of === "referee"
          ? [event.data[id], ...readerIds(event.data)]
          : [event.data[id]],
    ),
  );

function openRoles(events: readonly LogEvent[], minStart: number, last: number) {
  let from = last + 1;
  const active = TRACE_ROLES.flatMap((of) => {
    const id = SESSION_ID_FIELD[of];
    const ended = endedForRole(of, id, events, minStart, last);
    const first = eventsOf(events, startsOf(of)).find(
      ({ index, event }) => index >= minStart && index <= last && !ended.has(event.data[id]),
    );
    if (first === undefined) return [];
    if (first.index < from) from = first.index;
    return [{ of, id, ended, open: new Map<JsonValue | undefined, OpenSession>() }];
  });
  return { active, from };
}

function computeUnfinished(events: readonly LogEvent[], upTo: number, minStart: number): Unfinished[] {
  const last = Math.min(upTo, events.length - 1);
  if (last < minStart) return [];
  const { active, from } = openRoles(events, minStart, last);
  if (active.length === 0) return [];
  for (let index = from; index <= last; index += 1) {
    const event = events[index];
    if (event === undefined) continue;
    const { at, kind, data } = event;
    for (const { of, id, ended, open } of active) {
      const which = data[id];
      if (ROLE_START.get(kind) === of && !ended.has(which) && (of !== "referee" || !open.has(which))) {
        open.set(which, { of, id: which, dollars: 0, turns: 0, began: at, last: at });
      }
      const found = open.get(which);
      if (found === undefined) continue;
      found.last = at;
      const info = TRACE_KINDS.get(kind);
      if (info === undefined || info[0] !== of || info[1] === "call") continue;
      if (info[1] === "turn") {
        found.turns += 1;
        found.dollars += costOf(data.usage) ?? 0;
      } else {
        found.dollars += asArray(data.usages).reduce<number>((sum, usage) => sum + (costOf(usage) ?? 0), 0);
      }
    }
  }
  return active.flatMap(({ open }) => [...open.values()]);
}

const fullUnfinished = memoByArray((events: readonly LogEvent[]): readonly Unfinished[] =>
  computeUnfinished(events, events.length - 1, 0),
);

export function unfinished(
  events: readonly LogEvent[],
  upTo = events.length - 1,
  minStart = 0,
): readonly Unfinished[] {
  return minStart === 0 && upTo >= events.length - 1
    ? fullUnfinished(events).map((row) => ({ ...row }))
    : computeUnfinished(events, upTo, minStart);
}

export function cutSessions(events: readonly LogEvent[]) {
  return unfinished(events).flatMap(({ of, id, dollars, turns, began, last }) =>
    (of === "build" || of === "exam" || of === "draft") && isString(id)
      ? [
          {
            of,
            session: id,
            turns,
            billed: dollars,
            seconds: (Date.parse(last) - Date.parse(began)) / 1000,
            ...cutCounts(events, of, id),
          },
        ]
      : [],
  );
}

function cutCounts(events: readonly LogEvent[], of: "build" | "exam" | "draft", id: string) {
  if (of === "draft") {
    const own = eventsOf(events, "draft.call").filter(
      ({ event: { data } }) => data.session === id && data.tool === "draft_exam",
    );
    const after = own.at(-1)?.index ?? -1;
    const measuring = eventsOf(events, SOLVE_STARTED).some(
      ({ index, event: { data } }) => index > after && data.comparison === id,
    );
    return { tries: own.filter(({ event: { data } }) => data.isError !== true).length + (measuring ? 1 : 0) };
  }
  if (of === "build") return {};
  const proposed = proposalsOf(events).flatMap(({ session, version }) => (session === id ? [version] : []));
  const gates = admissionsOf(events);
  return {
    proposed: proposed.length,
    held: proposed.filter((version) => gates.get(version) === true),
    refused: proposed.filter((version) => gates.get(version) === false),
  };
}

export function ownersOf(events: readonly LogEvent[]): Map<string, Owner> {
  const owners = new Map<string, Owner>();
  let open: string | undefined;
  for (const { event } of eventsOf(events, OWNER_KINDS)) {
    const { kind, data } = event;
    if (kind === "build.started" && isString(data.session)) open = data.session;
    else if (kind === BUILD_FINISHED && data.session === open) open = undefined;
    else if (kind === SOLVE_STARTED && isString(data.solve)) {
      const asked = isString(data.comparison);
      owners.set(data.solve, { by: isString(data.comparison) ? data.comparison : open, asked });
    } else if (kind === "referee.finding" && isString(data.reader) && isString(data.solve)) {
      const owner = owners.get(data.solve);
      if (owner !== undefined) owners.set(data.reader, owner);
    } else if ((kind === "referee.brief" || kind === "referee.pair") && isString(data.comparison)) {
      const owner = { by: data.comparison, asked: true };
      for (const one of readerIds(data)) owners.set(one, owner);
    }
  }
  return owners;
}

const HIGH_TOOL_ERROR_MIN_CALLS = 10;

export const isHighToolErrorRate = (errors: number, calls: number): boolean =>
  calls >= HIGH_TOOL_ERROR_MIN_CALLS && errors * 5 > calls;

export function comparisonToolErrors(events: readonly LogEvent[], session: string) {
  const started = eventsOf(events, "comparison.started").findLast(
    ({ event: { data } }) => data.session === session,
  )?.event.data;
  const [oldHarness, freshHarness] = [asString(started?.old), asString(started?.fresh)];
  const conditionHarness = new Map<string, string>();
  for (const {
    event: { data },
  } of eventsOf(events, "condition.recorded")) {
    const harness = asRecord(data.condition)?.harness;
    if (isString(data.id) && isString(harness)) conditionHarness.set(data.id, harness);
  }
  const reference = { errors: 0, calls: 0 };
  const candidate = { errors: 0, calls: 0 };
  const bucketBySolve = new Map<string, { errors: number; calls: number }>();
  for (const {
    event: { data },
  } of eventsOf(events, SOLVE_STARTED)) {
    if (data.comparison !== session || !isString(data.solve) || !isString(data.condition)) continue;
    const harness = conditionHarness.get(data.condition);
    if (harness === freshHarness) bucketBySolve.set(data.solve, candidate);
    else if (harness === oldHarness) bucketBySolve.set(data.solve, reference);
  }
  for (const {
    event: { data },
  } of eventsOf(events, "solve.call")) {
    const bucket = isString(data.solve) ? bucketBySolve.get(data.solve) : undefined;
    if (bucket === undefined) continue;
    bucket.calls += 1;
    if (data.isError === true) bucket.errors += 1;
  }
  return { reference, candidate };
}

export function ownedBy(
  events: readonly LogEvent[],
  id: string,
  owners = ownersOf(events),
): ({ data }: LogEvent) => boolean {
  return ({ data }: LogEvent) => {
    const of = isString(data.solve) ? data.solve : data.reader;
    const solve = isString(of) ? owners.get(of) : undefined;
    return !(isString(data.session) && data.session !== id) && (solve === undefined || solve.by === id);
  };
}
