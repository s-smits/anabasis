import { capturedJsonStringify } from "../meta/json-runtime.ts";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  isString,
  type JsonObject,
  type JsonValue,
  textOf,
} from "../meta/json-shape.ts";
import { plural } from "../meta/text.ts";
import { calibrationsOf, proposalsOf } from "./solves.ts";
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
  ...TRACE_ROLES.map((role) => traceKind(role, "turn")),
];
const ASKED_KINDS: readonly EventKind[] = [
  ...START_KINDS,
  REFEREE_FINDING,
  "referee.draft",
  "referee.practice",
];

const costOf = (usage: JsonValue | undefined): number | null =>
  asNumber(asRecord(asRecord(usage)?.cost)?.total);
const usagesCost = (usages: JsonValue | undefined): number =>
  asArray(usages).reduce<number>((sum, usage) => sum + (costOf(usage) ?? 0), 0);
const readerIds = (data: JsonObject): string[] => [data.reader, ...asArray(data.readers)].filter(isString);
const collapse = (text: string) => text.replaceAll(/\s+/gu, " ").trim();
const callSize = (call: Call) =>
  `(${plural(call.text.length, "character")}${call.ms === null ? "" : `, ${(call.ms / 1000).toFixed(1)} s`})`;

export function traced({ kind, at, data }: LogEvent, index: number): Traced | null {
  const matched = TRACE_KINDS.get(kind);
  if (matched === undefined) return null;
  const [seat, part, field] = matched;
  const mark = { index, at, seat, id: textOf(data[field]) };
  if (part === "turn") {
    return {
      ...mark,
      part,
      turn: asNumber(data.turn),
      text: textOf(data.text),
      stopReason: asString(data.stopReason),
      error: asString(data.error),
      usage: asRecord(data.usage),
      billed: costOf(data.usage),
      model: asString(data.responseModel),
    };
  }
  if (part === "call") {
    return {
      ...mark,
      part,
      callId: asString(data.toolCallId),
      turn: asNumber(data.turn),
      tool: textOf(data.tool),
      args: data.args ?? null,
      isError: data.isError === true,
      unfinished: data.unfinished === true,
      text: textOf(data.text),
      ms: asNumber(data.ms),
    };
  }
  return { ...mark, part, billed: usagesCost(data.usages) };
}

export function requestedModels(events: readonly LogEvent[]): Map<string, string> {
  return new Map(
    eventsOf(events, ASKED_KINDS).flatMap(({ event: { kind, data } }) => {
      const id = data[sessionIdField(ROLE_START.get(kind) ?? "referee")];
      return isString(id) && isString(data.model) ? [[id, data.model] as const] : [];
    }),
  );
}

export const sameServedModel = (served: string, wanted: string): boolean =>
  served === wanted || served.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/u, "") === wanted;

export function modelService(events: readonly LogEvent[], from = 0) {
  const reviews = new Map(
    eventsOf(events, ROLE_ENDS.referee).flatMap(({ event: { data } }) => {
      const model = data.model;
      return isString(model) ? readerIds(data).map((id) => [id, model] as const) : [];
    }),
  );
  const [asked, solves, rows, active, checked] = [
    new Map<string, string>(),
    new Map<string, boolean>(),
    new Map<string, Degradation>(),
    new Map<string, { key: string; turn: number | null; length: number }>(),
    new Map<TraceRole, number>(),
  ];
  const unserved: TraceRole[] = [];
  let [reviewer, unknown, admitted]: [string | null, number, ReturnType<typeof admissionsOf> | undefined] = [
    null,
    0,
    undefined,
  ];
  for (const { index, event } of eventsOf(events, SERVICE_KINDS)) {
    const { kind, data } = event;
    if (kind === "campaign.opened") {
      reviewer = asString(asRecord(asRecord(data.seats)?.reviewer)?.model);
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
    if (kind === "task.proposed" || kind === "exam.finished") {
      const session = `exam/${textOf(data.session)}`;
      const owner = active.get(session);
      if (kind === "exam.finished") active.delete(session);
      else if (owner !== undefined) {
        const row = rows.get(owner.key);
        admitted ??= admissionsOf(events);
        if (row && admitted.get(textOf(data.version)) === true)
          rows.set(owner.key, { ...row, admitted: row.admitted + 1 });
      }
      continue;
    }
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
      solves.set(each.id, seat != null && each.model !== null);
    if (each.model === null) continue;
    if (seat == null) {
      unknown += 1;
      continue;
    }
    checked.set(each.seat, (checked.get(each.seat) ?? 0) + 1);
    if (sameServedModel(each.model, seat.slice(seat.indexOf("/") + 1))) continue;
    const key = `${session}\u0000${seat}\u0000${each.model}`;
    const was = rows.get(key);
    const length =
      previous?.key === key && previous.turn !== null && each.turn === previous.turn + 1
        ? previous.length + 1
        : 1;
    active.set(session, { key, turn: each.turn, length });
    const startTurn = each.turn === null ? null : each.turn - length + 1;
    rows.set(
      key,
      was === undefined
        ? {
            seat: each.seat,
            id: each.id,
            asked: seat,
            served: each.model,
            turns: 1,
            first: each.at,
            last: each.at,
            longest: each.turn === null ? 0 : length,
            startTurn,
            admitted: 0,
          }
        : {
            ...was,
            turns: was.turns + 1,
            last: each.at,
            longest: each.turn === null || was.longest === 0 ? 0 : Math.max(length, was.longest),
            startTurn: was.longest >= length ? was.startTurn : startTurn,
          },
    );
  }
  return { rows: [...rows.values()], checked, solves, unserved, unknown };
}

export const tracesIn = (events: readonly LogEvent[]): Traced[] =>
  eventsOf(events, ALL_TRACE_KINDS).flatMap(({ index, event }) => traced(event, index) ?? []);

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
  const n = Math.floor(number);
  const call = calls[n - 1];
  if (call === undefined) throw new Error(`the solve recorded ${String(calls.length)} tool calls`);
  const head = call.unfinished
    ? `call ${String(n)} unfinished ${call.tool}`
    : `call ${String(n)} ${call.isError ? "failed" : "completed"} ${call.tool} ${callSize(call)}`;
  return [
    head,
    `arguments: ${capturedJsonStringify(call.args)}`,
    `result: ${call.text || "(no result recorded)"}`,
  ].join("\n");
}

export function unfinished(
  events: readonly LogEvent[],
  upTo = events.length - 1,
  minStart = 0,
): Unfinished[] {
  const last = Math.min(upTo, events.length - 1);
  if (last < minStart) return [];
  let from = last + 1;
  const active = TRACE_ROLES.flatMap((of) => {
    const id = SESSION_ID_FIELD[of];
    const ended = new Set<JsonValue | undefined>(
      eventsOf(events, ROLE_ENDS[of]).flatMap(({ index, event }) =>
        index < minStart || index > last
          ? []
          : of === "referee"
            ? [event.data[id], ...readerIds(event.data)]
            : [event.data[id]],
      ),
    );
    const first = eventsOf(events, startsOf(of)).find(
      ({ index, event }) => index >= minStart && index <= last && !ended.has(event.data[id]),
    );
    if (first === undefined) return [];
    from = Math.min(from, first.index);
    return [{ of, id, ended, open: new Map<JsonValue | undefined, Unfinished>() }];
  });
  if (active.length === 0) return [];
  for (let index = from; index <= last; index += 1) {
    const event = events[index];
    if (event === undefined) continue;
    const { at, kind, data } = event;
    const info = TRACE_KINDS.get(kind);
    for (const { of, id, ended, open } of active) {
      const which = data[id];
      if (ROLE_START.get(kind) === of && !ended.has(which) && (of !== "referee" || !open.has(which)))
        open.set(which, { of, id: which, dollars: 0, turns: 0, began: at, last: at });
      const found = open.get(which);
      if (found === undefined) continue;
      found.last = at;
      if (info === undefined || info[0] !== of || info[1] === "call") continue;
      if (info[1] === "turn") {
        found.turns += 1;
        found.dollars += costOf(data.usage) ?? 0;
      } else found.dollars += usagesCost(data.usages);
    }
  }
  return active.flatMap(({ open }) => [...open.values()]);
}

export function cutSessions(events: readonly LogEvent[]) {
  return unfinished(events).flatMap(({ of, id, dollars, turns, began, last }) => {
    if ((of !== "build" && of !== "exam" && of !== "draft") || !isString(id)) return [];
    const base = {
      of,
      session: id,
      turns,
      billed: dollars,
      seconds: (Date.parse(last) - Date.parse(began)) / 1000,
    };
    if (of === "draft") {
      const own = eventsOf(events, "draft.call").filter(
        ({ event: { data } }) => data.session === id && data.tool === "draft_exam",
      );
      const after = own.at(-1)?.index ?? -1;
      const trial = new Set(calibrationsOf(events).map((solve) => solve.id));
      const solves = eventsOf(events, SOLVE_STARTED).filter(({ event }) => event.data.comparison === id);
      const isTrial = ({ event }: (typeof solves)[number]) => trial.has(textOf(event.data.solve));
      const measuring = solves.some((solve) => solve.index > after && !isTrial(solve));
      const tried = solves.findLast(isTrial)?.index ?? Number.POSITIVE_INFINITY;
      const read = own.filter(({ event: { data } }) => data.isError !== true);
      return [
        { ...base, tries: read.length + Number(measuring) - Number(read.some(({ index }) => index > tried)) },
      ];
    }
    if (of === "exam") {
      const proposed = proposalsOf(events).flatMap(({ session, version }) =>
        session === id ? [version] : [],
      );
      const gates = admissionsOf(events);
      return [
        {
          ...base,
          proposed: proposed.length,
          held: proposed.filter((v) => gates.get(v) === true),
          refused: proposed.filter((v) => gates.get(v) === false),
        },
      ];
    }
    return [base];
  });
}

export function ownersOf(events: readonly LogEvent[]): Map<string, Owner> {
  const owners = new Map<string, Owner>();
  let open: string | undefined;
  for (const {
    event: { kind, data },
  } of eventsOf(events, OWNER_KINDS)) {
    if (kind === "build.started" && isString(data.session)) open = data.session;
    else if (kind === BUILD_FINISHED && data.session === open) open = undefined;
    else if (kind === SOLVE_STARTED && isString(data.solve))
      owners.set(data.solve, {
        by: isString(data.comparison) ? data.comparison : open,
        asked: isString(data.comparison),
      });
    else if (kind === REFEREE_FINDING && isString(data.reader) && isString(data.solve)) {
      const owner = owners.get(data.solve);
      if (owner !== undefined) owners.set(data.reader, owner);
    } else if ((kind === "referee.brief" || kind === "referee.pair") && isString(data.comparison)) {
      for (const one of readerIds(data)) owners.set(one, { by: data.comparison, asked: true });
    }
  }
  return owners;
}

export const isHighToolErrorRate = (errors: number, calls: number): boolean =>
  calls >= 10 && errors * 5 > calls;

export function comparisonToolErrors(events: readonly LogEvent[], session: string) {
  const started =
    eventsOf(events, "comparison.started").findLast(({ event: { data } }) => data.session === session)?.event
      .data ?? {};
  const [oldHarness, freshHarness] = [asString(started.old), asString(started.fresh)];
  const conditionHarness = new Map<string, string>();
  for (const {
    event: { data },
  } of eventsOf(events, "condition.recorded")) {
    const harness = asRecord(data.condition)?.harness;
    if (isString(data.id) && isString(harness)) conditionHarness.set(data.id, harness);
  }
  const [reference, candidate] = [
    { errors: 0, calls: 0 },
    { errors: 0, calls: 0 },
  ];
  const bucketBySolve = new Map<string, { errors: number; calls: number }>();
  for (const {
    event: { data },
  } of eventsOf(events, "solve.started")) {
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

export function ownedBy(events: readonly LogEvent[], id: string, owners = ownersOf(events)) {
  return ({ data }: LogEvent) => {
    const of = isString(data.solve) ? data.solve : data.reader;
    const solve = isString(of) ? owners.get(of) : undefined;
    return !(isString(data.session) && data.session !== id) && (solve === undefined || solve.by === id);
  };
}
