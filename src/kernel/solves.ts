import {
  asNumber,
  asRecord,
  asString,
  asStrings,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
  keyIfNotNull,
  memoByArray,
  recordOf,
  textOf,
} from "../meta/json-shape.ts";
import { hashJsonValue, requireJsonValue } from "../meta/digest.ts";
import { DELIVERABLES, type FileManifest, manifestOf } from "./answer-files.ts";
import {
  append,
  eachEvent,
  type EventKind,
  eventsOf,
  type LogEvent,
  logIndexOf,
  readCompact,
  TRACE_KINDS,
} from "./log.ts";
import { type Task, validScores, type VerifyResult } from "./verify.ts";
import { parseJsonAs } from "../meta/json-runtime.ts";
import type { PriceTable } from "./meter.ts";

export const OPENING = "the opening exam";

export const contentOf = ({ family, publicInput, hidden }: Omit<Task, "taskId">): string =>
  hashJsonValue({ family, publicInput, hidden: hidden ?? null });

const pastRubric = (rubric: unknown) =>
  Array.isArray(rubric)
    ? {
        rubric: rubric.flatMap((row) => {
          const { id, criterion } = asRecord(row) ?? {};
          return isString(id) && isString(criterion) ? [{ id, criterion }] : [];
        }),
      }
    : {};

export function proposalsOf(events: readonly LogEvent[]) {
  return eventsOf(events, "task.proposed").flatMap(({ event: { data } }) => {
    if (!isString(data.version)) return [];
    const task = asRecord(data.task);
    return [
      {
        version: data.version,
        taskId: asString(data.taskId),
        family: asString(task?.family ?? data.family),
        session: asString(data.session),
        task:
          task !== null && isString(task.taskId) && isString(task.family)
            ? ({
                taskId: task.taskId,
                family: task.family,
                publicInput: task.publicInput ?? null,
                hidden: task.hidden ?? null,
                ...(isString(data.checker) ? { checker: data.checker } : {}),
                ...pastRubric(task.rubric),
              } satisfies Task)
            : null,
      },
    ];
  });
}

export const writersOf = (events: readonly LogEvent[]): Map<string, string> =>
  new Map(proposalsOf(events).map(({ version, session }) => [version, session ?? OPENING]));

export const familiesOf = (events: readonly LogEvent[]): Map<string, string | null> =>
  new Map(proposalsOf(events).map(({ version, family }) => [version, family]));

export function familySizes(events: readonly LogEvent[], tasks: readonly string[]) {
  const named = familiesOf(events);
  const kin = Map.groupBy(tasks, (task) => named.get(task) ?? null);
  const sizes = [...kin].flatMap(([family, some]) => (family === null ? [] : [some.length]));
  return { sizes: sizes.toSorted((one, other) => other - one), unnamed: kin.get(null)?.length ?? 0 };
}

export function acceptedAnswers(
  events: readonly LogEvent[],
  version: string | undefined,
  log?: string,
): { readonly answer: JsonValue; readonly files: FileManifest[] }[] {
  if (version === undefined) return [];
  const taskId = proposalsOf(events).findLast((proposal) => proposal.version === version)?.taskId ?? null;
  const wrong =
    taskId === null
      ? new Set<string>()
      : new Set([...wrongPassesIn(events), ...calibrationsOf(events).map(({ id }) => id)]);
  const rows = eventsOf(events, ["task.feasible", "verdict"]).flatMap(({ index, event }) => {
    const { kind, data } = event;
    const matched =
      (kind === "task.feasible" && data.version === version) ||
      (kind === "verdict" &&
        taskId !== null &&
        data.task === taskId &&
        data.kind === "pass" &&
        !(isString(data.solve) && wrong.has(data.solve)));
    return matched ? [{ logIndex: logIndexOf(event, index), data }] : [];
  });
  const missing = new Set(
    rows.flatMap(({ logIndex, data }) => (data.answer === undefined ? [logIndex] : [])),
  );
  const recovered = new Map<number, JsonValue>();
  if (missing.size > 0 && log !== undefined) {
    eachEvent(
      log,
      (event, index) => {
        if (!missing.has(index)) return;
        if (event.data.answer !== undefined) recovered.set(index, event.data.answer);
        missing.delete(index);
        if (missing.size === 0) return false;
      },
      (kind) => kind !== "task.feasible" && kind !== "verdict",
    );
  }
  return rows.flatMap(({ logIndex, data }) => {
    const answer = data.answer ?? recovered.get(logIndex);
    return answer === undefined ? [] : [{ answer, files: manifestOf(data.files) }];
  });
}

export const wrongPasses = (passes: Readonly<Record<string, JsonValue>>): Set<string> =>
  new Set(Object.keys(passes).filter((solve) => passes[solve] === "wrong"));

export function failWrongPasses(
  events: readonly LogEvent[],
  wrong: ReadonlySet<string>,
): readonly LogEvent[] {
  if (wrong.size === 0) return events;
  const ending = { outcome: "fail", kind: "rejected", reason: "a person labelled the pass wrong" };
  return events.map((event) => {
    if (!isString(event.data.solve) || !wrong.has(event.data.solve)) return event;
    if (event.kind === "solve.finished") return { ...event, data: { ...event.data, ending } };
    return event.kind === "verdict" ? { ...event, data: { ...event.data, kind: "fail" } } : event;
  });
}

export function wrongPassesIn(events: readonly LogEvent[], upTo = events.length - 1): Set<string> {
  return new Set(
    eventsOf(events, "comparison.reported", upTo).flatMap(({ event: { data } }) => [
      ...wrongPasses(asRecord(asRecord(data.settled)?.passes) ?? {}),
    ]),
  );
}

export function writtenTasks(events: readonly LogEvent[]): Task[] {
  return [
    ...new Map(
      proposalsOf(events).flatMap(({ task }) => (task === null ? [] : [[task.taskId, task] as const])),
    ).values(),
  ];
}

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
  readonly index: number;
  readonly answer: JsonValue | undefined;
  readonly files?: readonly FileManifest[];
  readonly kind: string;
  readonly fault: string | null;
  readonly checker: VerifyResult | null;
}

const EXAMINER_STARTS = ["exam.started", "draft.started"] as const;

function computeSolves(events: readonly LogEvent[], upTo: number, comparison?: string): Solve[] {
  const solves = new Map<string, Solve>();
  for (const {
    index,
    event: { data },
  } of eventsOf(events, "solve.started", upTo)) {
    if (!isString(data.solve) || (comparison !== undefined && data.comparison !== comparison)) continue;
    solves.set(data.solve, {
      id: data.solve,
      started: index,
      finished: null,
      condition: textOf(data.condition),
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

const allSolves = memoByArray((events: readonly LogEvent[]) => computeSolves(events, events.length));

export function solvesIn(events: readonly LogEvent[], upTo = events.length, comparison?: string): Solve[] {
  return upTo >= events.length - 1 && comparison === undefined
    ? allSolves(events).slice()
    : computeSolves(events, upTo, comparison);
}

export function examinerSessions(
  events: readonly LogEvent[],
  upTo = events.length,
): Set<JsonValue | undefined> {
  return new Set(
    EXAMINER_STARTS.flatMap((kind) => eventsOf(events, kind, upTo).map(({ event }) => event.data.session)),
  );
}

export function countedSolves(
  events: readonly LogEvent[],
  upTo = events.length,
  comparison?: string,
): Solve[] {
  const sessions = examinerSessions(events, upTo);
  return solvesIn(events, upTo, comparison).filter(({ start }) => !sessions.has(start.comparison));
}

export function ranUnder(
  events: readonly LogEvent[],
  solves = countedSolves(events),
  upTo = events.length,
): Ran[] {
  if (solves.length === 0) return [];
  const conditions = conditionsOf(events, new Set(solves.map(({ condition }) => condition)), upTo);
  return solves.flatMap((solve) => {
    const under = conditions.get(solve.condition);
    const opened = solve.end?.harness;
    return under === undefined || (isString(opened) && opened !== under.harness) ? [] : [{ ...solve, under }];
  });
}

export function calibrationsOf(events: readonly LogEvent[]): Ran[] {
  return ranUnder(events, solvesIn(events)).filter(({ under }) => under.side === "calibrate");
}

export function practiceRan(events: readonly LogEvent[], upTo = events.length - 1): Ran[] {
  const uncompared = countedSolves(events, upTo).filter(({ start }) => start.comparison === undefined);
  return ranUnder(events, uncompared, upTo).filter(({ under }) => under.side === "test");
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
  if (ran === undefined) return null;
  const limits = limitsIn(ran.limits);
  return isString(ran.model) && isString(ran.effort) && limits !== null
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
  const out = ending?.outcome;
  return out === "pass" ? true : out === "fail" || out === "flagged" ? false : null;
}

export function rejected(ending: JsonObject | null | undefined): boolean {
  return ending?.outcome === "fail" && ending.kind === "rejected";
}

export function normalizeRuling(value: unknown): string | null {
  if (!isString(value)) return null;
  return value === "earned" ? "solver-fail" : value;
}

export function rulingsOf(events: readonly LogEvent[], upTo = events.length): Map<string, string | null> {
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
  upTo = events.length - 1,
): Map<string, string> {
  const last = new Map(
    eventsOf(events, "comparison.reported", upTo).flatMap(({ event: { data } }) =>
      isString(data.session) ? [[data.session, data] as const] : [],
    ),
  );
  return new Map(
    [...last.values()].flatMap((data) =>
      Object.entries(recordOf(asRecord(data.settled)?.[field], asString) ?? {}),
    ),
  );
}

export function effectiveRulings(
  events: readonly LogEvent[],
  upTo = events.length - 1,
): Map<string, string | null> {
  return new Map([...rulingsOf(events, upTo), ...labelsIn(events, "labels", upTo)]);
}

export function isExcludedRejection(
  events: readonly LogEvent[],
  solve: Checked,
  rulings: Stands | null = null,
): boolean {
  return rejected(solve.ending) && (rulings ?? effectiveRulings(events)).get(solve.id) !== "solver-fail";
}

export function verdictsOf(events: readonly LogEvent[], upTo = events.length - 1): Map<string, Judged> {
  const found = new Map<string, Judged>();
  for (const { index, event } of eventsOf(events, "verdict", upTo)) {
    const { data } = event;
    if (!isString(data.solve)) continue;
    found.set(data.solve, {
      solve: data.solve,
      task: asString(data.task),
      index: logIndexOf(event, index),
      answer: data.answer,
      ...keyIfDefined("files", data.files === undefined ? undefined : manifestOf(data.files)),
      kind: textOf(data.kind),
      fault: asString(data.fault),
      checker: checkerVerdict(data),
    });
  }
  return found;
}

export function checkerVerdict(data: JsonObject): VerifyResult | null {
  if (data.kind === "pass") {
    return {
      kind: "pass",
      ...keyIfNotNull("objective", asNumber(data.objective)),
      ...keyIfNotNull("scores", validScores(data.scores)),
    };
  }
  if (data.kind === "fail") {
    const blocking = asStrings(data.blocking);
    return blocking.length === 0
      ? null
      : { kind: "fail", blocking, ...keyIfNotNull("details", recordOf(data.details, asString)) };
  }
  return data.kind === "faulty" && isString(data.check) && isString(data.reason)
    ? { kind: "faulty", check: data.check, reason: data.reason }
    : null;
}

export function deliverablesSummary(events: readonly LogEvent[], solveIds?: ReadonlySet<string>) {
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

const RECORDED: EventKind = "condition.recorded";
const VERIFIED = new WeakMap<LogEvent, { readonly id: string; readonly condition: Condition }>();
const SETTING_OF = new WeakMap<Setting, string>();

export type Limits = {
  readonly wallSeconds: number;
  readonly turns: number;
  readonly modelTurns?: number;
  readonly shellDefaultSeconds: number;
  readonly shellMaxSeconds: number;
  readonly concurrency: number;
};

export interface Condition {
  readonly contract: string;
  readonly harness: string;
  readonly task: string;
  readonly model: string;
  readonly effort: string;
  readonly prices: PriceTable;
  readonly runtime: Readonly<Record<string, string>>;
  readonly compaction: string;
  readonly solverTools: string;
  readonly verifierTools: string;
  readonly sandbox: string;
  readonly limits: Limits;
  readonly host: string;
  readonly side: "test" | "strong" | "calibrate";
  readonly externalWebSearch?: true | undefined;
}

export type Setting = Omit<Condition, "task" | "harness" | "solverTools">;

export function limitsIn(value: JsonValue | undefined): Limits | null {
  const held = asRecord(value);
  if (held === null) return null;
  const { wallSeconds, turns, shellDefaultSeconds, shellMaxSeconds, concurrency, modelTurns } = held;
  return isNumber(wallSeconds) &&
    isNumber(turns) &&
    isNumber(shellDefaultSeconds) &&
    isNumber(shellMaxSeconds) &&
    isNumber(concurrency)
    ? {
        wallSeconds,
        turns,
        shellDefaultSeconds,
        shellMaxSeconds,
        concurrency,
        ...keyIfNotNull("modelTurns", asNumber(modelTurns)),
      }
    : null;
}

function conditionId(condition: Condition): string {
  if (condition.prices[condition.model] === undefined) {
    throw new Error(`the condition runs ${condition.model} but prices no such model`);
  }
  return hashJsonValue(condition);
}

export function settingId(setting: Setting): string {
  const cached = SETTING_OF.get(setting);
  if (cached !== undefined) return cached;
  const {
    contract,
    model,
    effort,
    prices,
    runtime,
    compaction,
    verifierTools,
    sandbox,
    limits,
    host,
    side,
    externalWebSearch,
  } = setting;
  const id = hashJsonValue({
    contract,
    model,
    effort,
    prices,
    runtime,
    compaction,
    verifierTools,
    sandbox,
    limits,
    host,
    side,
    ...keyIfDefined("externalWebSearch", externalWebSearch),
  });
  SETTING_OF.set(setting, id);
  return id;
}

export function recordCondition(log: string, condition: Condition): string {
  const id = conditionId(condition);
  if (!eventsOf(readCompact(log, TRACE_KINDS), RECORDED).some(({ event }) => event.data.id === id)) {
    append(log, RECORDED, { id, condition: requireJsonValue(condition) });
  }
  return id;
}

export function lastHost(events: readonly LogEvent[]): string | undefined {
  const host = asRecord(eventsOf(events, RECORDED).at(-1)?.event.data.condition)?.host;
  return isString(host) ? host : undefined;
}

export function conditionsOf(
  events: readonly LogEvent[],
  ids: ReadonlySet<string> | null = null,
  upTo = events.length - 1,
): Map<string, Condition> {
  const conditions = new Map<string, Condition>();
  for (const { event } of eventsOf(events, RECORDED, upTo)) {
    if (ids !== null && (!isString(event.data.id) || !ids.has(event.data.id))) continue;
    let verified = VERIFIED.get(event);
    if (verified === undefined) {
      const condition = parseJsonAs<Condition>(asRecord(event.data.condition) ?? {});
      const id = conditionId(condition);
      if (id !== event.data.id) throw new Error(`${event.at}: a condition does not hash to its id`);
      verified = { id, condition };
      VERIFIED.set(event, verified);
    }
    conditions.set(verified.id, verified.condition);
  }
  return conditions;
}
