import {
  closeSync,
  detachHardlink,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lockExclusiveSync,
  openSync,
  readSync,
  writeSync,
} from "../meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "../meta/json-runtime.ts";
import {
  asRecord,
  asString,
  deepFreeze,
  isFunction,
  isString,
  type JsonObject,
  type JsonValue,
  memoByArray,
} from "../meta/json-shape.ts";
import { hashJsonValue } from "../meta/digest.ts";
import { foldsEvent, taskStates } from "./task.ts";

const EVENT_KINDS = [
  "campaign.opened",
  "campaign.setting",
  "campaign.move",
  "campaign.word",
  "campaign.waited",
  "campaign.ended",
  "checker.read",
  "checker.admitted",
  "contract.frozen",
  "condition.recorded",
  "harness.version",
  "harness.promoted",
  "harness.reverted",
  "harness.imported",
  "build.started",
  "build.checkpoint",
  "build.turn",
  "build.call",
  "build.compacted",
  "build.finished",
  "draft.started",
  "draft.turn",
  "draft.call",
  "draft.compacted",
  "draft.finished",
  "exam.drafted",
  "exam.revised",
  "exam.started",
  "exam.turn",
  "exam.call",
  "exam.compacted",
  "exam.finished",
  "task.proposed",
  "task.feasible",
  "task.gate",
  "task.state",
  "solve.started",
  "solve.turn",
  "solve.call",
  "solve.compacted",
  "solve.finished",
  "verdict",
  "referee.turn",
  "referee.call",
  "referee.compacted",
  "referee.finding",
  "referee.refused",
  "referee.draft",
  "referee.draft.refused",
  "referee.practice",
  "referee.brief",
  "referee.pair",
  "diagnosis.recorded",
  "comparison.started",
  "comparison.reported",
  "stop.overridden",
] as const;

export type EventKind = (typeof EVENT_KINDS)[number];
export const LOG_FILE = "log.jsonl";
export interface LogEvent {
  readonly at: string;
  readonly kind: EventKind;
  readonly data: JsonObject;
}
type KindFilter = ReadonlySet<EventKind> | ((kind: EventKind) => boolean);
type SkipFn = (kind: EventKind) => boolean;
type ParseOpts = readonly [path: string, skip: SkipFn | null, compact: boolean];
type Cursor = readonly [offset: number, lineNo: number];
type IndexedEvent = { readonly index: number; readonly event: LogEvent };
type TailEntry = {
  ctimeMs: number;
  fileSize: number;
  offset: number;
  lineNo: number;
  sample: Buffer;
  readonly events: LogEvent[];
};

const [NL, QUOTE, CHUNK] = [0x0a, 0x22, 1_048_576];
const [AT_END, FP_BYTES, MAX_CACHE, MAX_FULL_CACHE] = [31, 64, 2, 16 * 1024 * 1024];
const KIND_B = Buffer.from(`","kind":"`, "utf8");
const KINDS: ReadonlySet<string> = new Set(EVENT_KINDS);
export const REFERENCE_KINDS: readonly EventKind[] = ["harness.promoted", "harness.reverted"];
export const CALL_KINDS: ReadonlySet<EventKind> = new Set(EVENT_KINDS.filter((k) => k.endsWith(".call")));
export const TRACE_KINDS: ReadonlySet<EventKind> = new Set(
  EVENT_KINDS.filter((k) => k.endsWith(".call") || k.endsWith(".turn")),
);
const NON_FOLD_KINDS: ReadonlySet<EventKind> = new Set(EVENT_KINDS.filter((k) => !foldsEvent(k)));
const CACHE_TAGS = new Map<KindFilter | null, string>([
  [null, "a"],
  [TRACE_KINDS, "t"],
  [CALL_KINDS, "c"],
  [NON_FOLD_KINDS, "f"],
]);
const indexByKind = memoByArray((events: readonly LogEvent[]) => {
  const map = new Map<EventKind, IndexedEvent[]>();
  for (const [index, event] of events.entries()) {
    const list = map.get(event.kind);
    if (list === undefined) map.set(event.kind, [{ index, event }]);
    else list.push({ index, event });
  }
  return { map, multi: new Map<string, IndexedEvent[]>() };
});
const ORIGINAL_INDEX = new WeakMap<LogEvent, number>();
const PUBLIC_TASK_KEYS = new WeakMap<LogEvent, string>();
const TAIL_CACHE = new Map<string, TailEntry>();

export const logIndexOf = (event: LogEvent, fallback: number): number =>
  ORIGINAL_INDEX.get(event) ?? fallback;
export function logIndexAt(events: readonly LogEvent[], index: number): number {
  const at = events[index];
  return at === undefined ? Number.POSITIVE_INFINITY : logIndexOf(at, index);
}
export const isKind = (value: unknown): value is EventKind => isString(value) && KINDS.has(value);
export const isReferenceChange = (kind: EventKind): boolean =>
  kind === "harness.promoted" || kind === "harness.reverted";
const toSkip = (without: KindFilter | null): SkipFn | null =>
  without === null ? null : isFunction(without) ? without : (kind: EventKind) => without.has(kind);

function withFd<T>(path: string, mode: "r" | "r+" | "a+", fn: (fd: number) => T): T {
  const fd = openSync(path, mode);
  try {
    return fn(fd);
  } finally {
    closeSync(fd);
  }
}

const withOpen = <T>(path: string, fallback: T, fn: (fd: number) => T): T =>
  existsSync(path) ? withFd(path, "r", fn) : fallback;

function sliceAt(fd: number, pos: number, len: number): Buffer {
  const out = Buffer.allocUnsafe(len);
  return out.subarray(0, readSync(fd, out, 0, len, pos));
}

const sampleOf = (fd: number, end: number): Buffer =>
  Buffer.concat(
    [0, end >>> 1, Math.max(0, end - FP_BYTES)].map((from) =>
      sliceAt(fd, from, Math.min(FP_BYTES, end - from)),
    ),
  );

function computePublicTaskKey(data: JsonObject): string | null {
  const task = asRecord(data.task);
  const taskId = asString(task?.taskId) ?? asString(data.taskId);
  if (taskId === null) return null;
  const family = asString(task?.family) ?? asString(data.family);
  return hashJsonValue({
    taskId,
    ...(family === null ? {} : { family }),
    ...(task?.publicInput === undefined ? {} : { publicInput: task.publicInput }),
  });
}

export function publicTaskKey(event: LogEvent, version: string): string {
  return PUBLIC_TASK_KEYS.get(event) ?? computePublicTaskKey(event.data) ?? version;
}

function stripCompactEvent(event: LogEvent): LogEvent {
  const { kind, data } = event;
  if (kind === "task.proposed") {
    const task = asRecord(data.task);
    if (task === null) return event;
    const { publicInput: _p, hidden: _h, ...rest } = task;
    return { ...event, data: { ...data, task: rest } };
  }
  if (kind === "verdict" || kind === "task.feasible") {
    const { answer: _a, ...rest } = data;
    return { ...event, data: rest };
  }
  if (TRACE_KINDS.has(kind)) {
    const { text, args: _ar, ...rest } = data;
    return {
      ...event,
      data: kind === "draft.call" && data.tool === "draft_exam" && isString(text) ? { ...rest, text } : rest,
    };
  }
  const draft = asRecord(data.draft);
  if (draft === null) return event;
  const { evaluator: _e, accept: _ac, baseline: _b, reject: _r, tasks, ...rest } = draft;
  const slim = Array.isArray(tasks)
    ? {
        tasks: tasks.map((one) => {
          const family = asRecord(one)?.family;
          return isString(family) ? { family } : {};
        }),
      }
    : {};
  return { ...event, data: { ...data, draft: { ...rest, ...slim } } };
}

function parseLine(
  opts: ParseOpts,
  buf: Buffer,
  [from, end]: readonly [number, number],
  lineNo: number,
): LogEvent | null {
  const [path, skip, compact] = opts;
  const kind = kindAt(buf, from, end);
  if (kind !== null && skip?.(kind) === true) return null;
  const raw = asRecord(parsed(buf.toString("utf8", from, end)));
  const data = asRecord(raw?.data);
  if (raw === null || !isString(raw.at) || !isKind(raw.kind) || data === null) {
    throw new Error(`${path}:${String(lineNo)} is not a log event`);
  }
  if (skip?.(raw.kind) === true) return null;
  const base: LogEvent = { at: raw.at, kind: raw.kind, data };
  const event = compact ? stripCompactEvent(base) : base;
  if (compact && base.kind === "task.proposed") {
    const key = computePublicTaskKey(base.data);
    if (key !== null) PUBLIC_TASK_KEYS.set(event, key);
  }
  ORIGINAL_INDEX.set(event, lineNo - 1);
  return event;
}

function scanLines(
  fd: number,
  [startOffset, startLine]: Cursor,
  skipLongLine: ((chunk: Buffer, s: number, end: number, lineNo: number) => boolean) | null,
  onLine: (buf: Buffer, s: number, e: number, lineNo: number) => boolean | void,
): { readonly offset: number; readonly lineNo: number } {
  const buf = Buffer.allocUnsafe(CHUNK);
  const seek = fstatSync(fd).isFile();
  let [pos, offset, lineNo, skipLong] = [startOffset, startOffset, startLine, false];
  let held: Buffer[] = [];
  for (
    let got = readSync(fd, buf, 0, buf.length, seek ? pos : null);
    got > 0;
    got = readSync(fd, buf, 0, buf.length, seek ? pos : null)
  ) {
    const chunk = buf.subarray(0, got);
    let s = 0;
    for (let nl = chunk.indexOf(NL); nl !== -1; nl = chunk.indexOf(NL, s)) {
      lineNo += 1;
      let cont: boolean | void = true;
      if (skipLong) skipLong = false;
      else if (held.length === 0) cont = onLine(chunk, s, nl, lineNo);
      else {
        const whole = Buffer.concat([...held, chunk.subarray(s, nl)]);
        held = [];
        cont = onLine(whole, 0, whole.length, lineNo);
      }
      s = nl + 1;
      offset = pos + s;
      if (cont === false) return { offset, lineNo };
    }
    if (s < got && !skipLong) {
      if (held.length === 0 && skipLongLine?.(chunk, s, got, lineNo + 1) === true) skipLong = true;
      else held.push(Buffer.from(chunk.subarray(s, got)));
    }
    pos += got;
  }
  return { offset, lineNo };
}

const skipByKind = (skip: SkipFn | null) =>
  skip === null
    ? null
    : (b: Buffer, s: number, e: number) => {
        const k = kindAt(b, s, e);
        return k !== null && skip(k);
      };

function readCachedFd(fd: number, path: string, without: KindFilter | null, compact: boolean) {
  const stat = fstatSync(fd);
  const skip = toSkip(without);
  const baseTag = stat.isFile() ? CACHE_TAGS.get(without) : undefined;
  const collect = (from: Cursor, freeze: boolean) => {
    const events: LogEvent[] = [];
    const scanned = scanLines(fd, from, skipByKind(skip), (b, s, e, n) => {
      const ev = parseLine([path, skip, compact], b, [s, e], n);
      if (ev === null) return;
      if (freeze) deepFreeze(ev);
      events.push(ev);
    });
    return { events, ...scanned };
  };
  if (baseTag === undefined || (!compact && stat.size > MAX_FULL_CACHE)) {
    const { events, offset } = collect([0, 0], false);
    return { events, torn: stat.size > offset, stat };
  }
  const key = `${compact ? "1" : "0"}${baseTag}\0${path}`;
  const cached = TAIL_CACHE.get(key);
  const base: Pick<TailEntry, "offset" | "lineNo" | "events"> =
    cached !== undefined &&
    (stat.size > cached.fileSize || stat.ctimeMs === cached.ctimeMs) &&
    sampleOf(fd, cached.offset).equals(cached.sample)
      ? cached
      : { offset: 0, lineNo: 0, events: [] };
  const { events: added, offset, lineNo } = collect([base.offset, base.lineNo], true);
  const { events } = base;
  for (const event of added) events.push(event);
  TAIL_CACHE.delete(key);
  TAIL_CACHE.set(key, {
    fileSize: stat.size,
    ctimeMs: stat.ctimeMs,
    offset,
    lineNo,
    sample: sampleOf(fd, offset),
    events,
  });
  if (TAIL_CACHE.size > MAX_CACHE) TAIL_CACHE.delete(TAIL_CACHE.keys().next().value ?? "");
  return { events: events.slice(), torn: stat.size > offset, stat };
}

function trimTail(fd: number): number {
  const full = fstatSync(fd).size;
  const size = wholeSize(fd, full);
  if (size !== full) {
    ftruncateSync(fd, size);
    fsyncSync(fd);
  }
  return size;
}

export function append(path: string, kind: EventKind, data: JsonObject): LogEvent {
  const event: LogEvent = { at: new Date().toISOString(), kind, data };
  withFd(path, "a+", (fd) => {
    lockExclusiveSync(fd);
    if (foldsEvent(kind)) taskStates([...readCachedFd(fd, path, NON_FOLD_KINDS, true).events, event]);
    trimTail(fd);
    const line = Buffer.from(`${capturedJsonStringify(event)}\n`, "utf8");
    if (writeSync(fd, line) !== line.length) throw new Error(`${path}: the log line was not written whole`);
    fsyncSync(fd);
  });
  return event;
}

function wholeSize(fd: number, total: number): number {
  const block = Buffer.alloc(65_536);
  for (let end = total; end > 0;) {
    const from = Math.max(0, end - block.length);
    const newline = block.subarray(0, readSync(fd, block, 0, end - from, from)).lastIndexOf(NL);
    if (newline !== -1) return from + newline + 1;
    end = from;
  }
  return 0;
}

export function truncatePartial(path: string): number {
  const got = withOpen(path, null, (fd) => {
    const stat = fstatSync(fd);
    return { stat, size: wholeSize(fd, stat.size) };
  });
  if (got === null) throw new Error(`${path}: no log file`);
  if (got.size === got.stat.size) return got.size;
  if (got.stat.nlink > 1) detachHardlink(path);
  return withFd(path, "r+", (fd) => {
    lockExclusiveSync(fd);
    return trimTail(fd);
  });
}

export function eachEvent(
  path: string,
  visit: (event: LogEvent, index: number) => boolean | void,
  without: KindFilter | null = null,
): void {
  const skip = toSkip(without);
  withOpen(path, undefined, (fd) => {
    scanLines(fd, [0, 0], skipByKind(skip), (b, s, e, n) => {
      const ev = parseLine([path, skip, false], b, [s, e], n);
      return ev === null ? true : visit(ev, n - 1);
    });
  });
}

export const read = (path: string, without: KindFilter | null = null): LogEvent[] =>
  withOpen(path, [], (fd) => readCachedFd(fd, path, without, false).events);

export const readCompact = (path: string, without: KindFilter | null = TRACE_KINDS): LogEvent[] =>
  withOpen(path, [], (fd) => readCachedFd(fd, path, without, true).events);

export const readLog = (path: string, without: KindFilter | null = TRACE_KINDS) =>
  withFd(path, "r", (fd) => readCachedFd(fd, path, without, true));

export const countLogLines = (path: string): number =>
  withOpen(path, 0, (fd) => scanLines(fd, [0, 0], null, () => {}).lineNo);

export function readFirstOfKind(path: string, kind: EventKind): LogEvent | null {
  let found: LogEvent | null = null;
  eachEvent(
    path,
    (ev) => {
      found = ev;
      return false;
    },
    (k) => k !== kind,
  );
  return found;
}

export function readEventAt(path: string, targetIndex: number): LogEvent | null {
  const want = targetIndex + 1;
  let found: LogEvent | null = null;
  withOpen(path, null, (fd) => {
    scanLines(
      fd,
      [0, 0],
      (_c, _s, _e, n) => n !== want,
      (b, s, e, n) => {
        if (n !== want) return true;
        found = parseLine([path, null, false], b, [s, e], n);
        return false;
      },
    );
    return null;
  });
  return found;
}

export function eventsOf(
  events: readonly LogEvent[],
  kinds: EventKind | readonly EventKind[],
  upTo = events.length,
): readonly IndexedEvent[] {
  const cached = indexByKind(events);
  let list: IndexedEvent[];
  if (isString(kinds)) list = cached.map.get(kinds) ?? [];
  else {
    const key = kinds.join("|");
    const hit = cached.multi.get(key);
    if (hit !== undefined) list = hit;
    else {
      list = kinds.flatMap((kind) => cached.map.get(kind) ?? []).toSorted((a, b) => a.index - b.index);
      cached.multi.set(key, list);
    }
  }
  return upTo >= events.length - 1 ? list : list.filter(({ index }) => index <= upTo);
}

function kindAt(chunk: Buffer, start: number, end: number): EventKind | null {
  const [at, from] = [start + AT_END, start + AT_END + KIND_B.length];
  if (end <= from || chunk.compare(KIND_B, 0, KIND_B.length, at, from) !== 0) return null;
  const close = chunk.indexOf(QUOTE, from);
  const kind = close > from && close < end ? chunk.toString("utf8", from, close) : "";
  return isKind(kind) ? kind : null;
}

function parsed(line: string): JsonValue | undefined {
  try {
    return capturedJsonParse(line);
  } catch {
    return undefined;
  }
}
