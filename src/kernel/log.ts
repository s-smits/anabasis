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
import { hashJsonValue } from "../meta/stable-json.ts";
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
type ParseOpts = readonly [path: string, skip: SkipFn | null, compact: boolean, seek: boolean];
type Slice = readonly [number, number];
type Cursor = readonly [boolean, number, number];
type IndexedEvent = { readonly index: number; readonly event: LogEvent };
type TailEntry = {
  readonly dev: number;
  readonly ino: number;
  mtimeMs: number;
  ctimeMs: number;
  fileSize: number;
  offset: number;
  lineNo: number;
  head: Buffer;
  mid: Buffer;
  tail: Buffer;
  readonly events: LogEvent[];
};

const [NL, QUOTE, BS, COMMA, LBRK, RBRK, LBRC, RBRC, CHUNK] = [
  0x0a, 0x22, 0x5c, 0x2c, 0x5b, 0x5d, 0x7b, 0x7d, 1_048_576,
];
const PRIM_BYTE = new Uint8Array(256);
const DELIM_BYTE = new Uint8Array(256);
for (const b of [0x2d, 0x66, 0x6e, 0x74, 0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39])
  PRIM_BYTE[b] = 1;
for (const b of [COMMA, RBRC, RBRK]) DELIM_BYTE[b] = 1;
const [AT_END, FP_BYTES, HEAD_LIMIT, REVAL_BYTES, MAX_CACHE, MAX_FULL_CACHE] = [
  31,
  64,
  4096,
  65_536,
  2,
  16 * 1024 * 1024,
];
const [KIND_B, TASK_B, PUB_B, HID_B, ANS_B] = [
  Buffer.from(`","kind":"`, "utf8"),
  Buffer.from(`"task":{`, "utf8"),
  Buffer.from(`,"publicInput":`, "utf8"),
  Buffer.from(`,"hidden":`, "utf8"),
  Buffer.from(`,"answer":`, "utf8"),
];
const KINDS: ReadonlySet<string> = new Set(EVENT_KINDS);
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
const COMPACT_PUBLIC_SPAN = new WeakMap<LogEvent, readonly [path: string, offset: number, len: number]>();
const TAIL_CACHE = new Map<string, TailEntry>();
const [SCRATCH, CHECK_BUF] = [Buffer.allocUnsafe(CHUNK), Buffer.allocUnsafe(FP_BYTES)];
let scratchBusy = false;

export const logIndexOf = (event: LogEvent, fallback: number): number =>
  ORIGINAL_INDEX.get(event) ?? fallback;
export function logIndexAt(events: readonly LogEvent[], index: number): number {
  if (index <= 0) return 0;
  const at = events[index];
  if (at !== undefined) return logIndexOf(at, index);
  const last = events.at(-1);
  return last === undefined ? index : logIndexOf(last, events.length - 1) + 1;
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

function withScratch<T>(fn: (buf: Buffer) => T): T {
  const borrowed = !scratchBusy;
  if (borrowed) scratchBusy = true;
  try {
    return fn(borrowed ? SCRATCH : Buffer.allocUnsafe(CHUNK));
  } finally {
    if (borrowed) scratchBusy = false;
  }
}

function sliceAt(fd: number, pos: number, len: number): Buffer {
  if (len <= 0) return Buffer.alloc(0);
  const out = Buffer.allocUnsafe(len);
  return out.subarray(0, readSync(fd, out, 0, len, pos));
}

const matchesSlice = (fd: number, pos: number, expected: Buffer): boolean =>
  expected.length === 0 ||
  (pos >= 0 &&
    readSync(fd, CHECK_BUF, 0, expected.length, pos) === expected.length &&
    CHECK_BUF.compare(expected, 0, expected.length, 0, expected.length) === 0);

function skipVal(buf: Buffer, pos: number, end: number): number {
  const c0 = buf[pos];
  if (c0 === undefined) return -1;
  if (c0 !== LBRC && c0 !== LBRK && c0 !== QUOTE) {
    if (PRIM_BYTE[c0] === 0) return -1;
    let i = pos + 1;
    while (i < end && DELIM_BYTE[buf[i] ?? 0] === 0) i += 1;
    return i;
  }
  let [depth, i] = c0 === QUOTE ? [0, pos] : [1, pos + 1];
  while (i < end) {
    const c = buf[i++];
    if (c === QUOTE) {
      for (;;) {
        const q = buf.indexOf(QUOTE, i);
        if (q === -1 || q >= end) return -1;
        let bs = q - 1;
        while (bs >= i && buf[bs] === BS) bs -= 1;
        i = q + 1;
        if (((q - 1 - bs) & 1) === 0) break;
      }
      if (depth === 0) return i;
    } else if (c === LBRC || c === LBRK) depth += 1;
    else if ((c === RBRC || c === RBRK) && --depth === 0) return i;
  }
  return -1;
}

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
  const cached = PUBLIC_TASK_KEYS.get(event);
  if (cached !== undefined) return cached;
  const span = COMPACT_PUBLIC_SPAN.get(event);
  let { data } = event;
  if (span !== undefined) {
    const [path, offset, len] = span;
    const restored = withOpen(path, null, (fd) => {
      const raw = asRecord(parsed(sliceAt(fd, offset, len).toString("utf8")));
      return raw?.kind === "task.proposed" && raw.at === event.at ? asRecord(raw.data) : null;
    });
    if (restored === null || restored.version !== event.data.version)
      throw new Error(`${path}: cannot restore compact task.proposed at byte ${String(offset)}`);
    data = restored;
  }
  const key = computePublicTaskKey(data);
  if (key === null) return version;
  PUBLIC_TASK_KEYS.set(event, key);
  return key;
}

function spliceCompact(buf: Buffer, [s, e]: Slice, kind: EventKind | null, seek: boolean): string | null {
  if (e - s <= 2048) return null;
  const isTask = kind === "task.proposed";
  if ((isTask && !seek) || (!isTask && kind !== "verdict" && kind !== "task.feasible")) return null;
  const needle = isTask ? PUB_B : ANS_B;
  const idx = buf.indexOf(needle, s);
  if (idx === -1 || idx >= Math.min(e, s + (isTask ? HEAD_LIMIT : 1024))) return null;
  if (isTask) {
    const task = buf.indexOf(TASK_B, s);
    if (task === -1 || task >= idx) return null;
  }
  let after = skipVal(buf, idx + needle.length, e);
  if (
    isTask &&
    after > 0 &&
    after + HID_B.length < e &&
    buf.compare(HID_B, 0, HID_B.length, after, after + HID_B.length) === 0
  )
    after = skipVal(buf, after + HID_B.length, e);
  return after > 0 && after < e && (buf[after] === COMMA || buf[after] === RBRC)
    ? `${buf.toString("utf8", s, idx)}${buf.toString("utf8", after, e)}`
    : null;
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
  if (kind !== "exam.drafted") return event;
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
  slice: Slice,
  loc: readonly [lineNo: number, fileOffset: number],
): LogEvent | null {
  const [path, skip, compact, seek] = opts;
  const [from, end] = slice;
  const [lineNo, fileOffset] = loc;
  const kind = kindAt(buf, from, end);
  if (kind !== null && skip?.(kind) === true) return null;
  const spliced = compact ? spliceCompact(buf, slice, kind, seek) : null;
  const splicedRaw = spliced === null ? undefined : parsed(spliced);
  const raw = asRecord(splicedRaw ?? parsed(buf.toString("utf8", from, end)));
  const data = asRecord(raw?.data);
  if (raw === null || !isString(raw.at) || !isKind(raw.kind) || data === null) {
    throw new Error(`${path}:${String(lineNo)} is not a log event`);
  }
  if (skip?.(raw.kind) === true) return null;
  const base: LogEvent = { at: raw.at, kind: raw.kind, data };
  const event = compact ? stripCompactEvent(base) : base;
  if (compact && base.kind === "task.proposed") {
    if (splicedRaw !== undefined) COMPACT_PUBLIC_SPAN.set(event, [path, fileOffset, end - from]);
    else {
      const key = computePublicTaskKey(base.data);
      if (key !== null) PUBLIC_TASK_KEYS.set(event, key);
    }
  }
  ORIGINAL_INDEX.set(event, lineNo - 1);
  return event;
}

function scanLines(
  fd: number,
  cursor: Cursor,
  skipLongLine: ((chunk: Buffer, s: number, end: number, lineNo: number) => boolean) | null,
  onLine: (buf: Buffer, s: number, e: number, lineNo: number, fileOffset: number) => boolean | void,
): { readonly offset: number; readonly lineNo: number } {
  return withScratch((buf) => {
    const [seek, startOffset, startLine] = cursor;
    let [pos, offset, lineNo, skipLong, accLen] = [startOffset, startOffset, startLine, false, 0];
    let acc = Buffer.alloc(0);
    const push = (src: Buffer, from: number, to: number) => {
      const len = to - from;
      if (len <= 0) return;
      if (accLen + len > acc.length) {
        const next = Buffer.allocUnsafe(Math.max(acc.length * 2, accLen + len));
        if (accLen > 0) acc.copy(next, 0, 0, accLen);
        acc = next;
      }
      src.copy(acc, accLen, from, to);
      accLen += len;
    };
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
        else if (accLen === 0) cont = onLine(chunk, s, nl, lineNo, offset);
        else {
          push(chunk, s, nl);
          const len = accLen;
          accLen = 0;
          cont = onLine(acc, 0, len, lineNo, offset);
        }
        s = nl + 1;
        offset = pos + s;
        if (cont === false) return { offset, lineNo };
      }
      if (s < got && !skipLong) {
        if (accLen === 0 && skipLongLine?.(chunk, s, got, lineNo + 1) === true) skipLong = true;
        else push(chunk, s, got);
      }
      pos += got;
    }
    return { offset, lineNo };
  });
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
  const [seek, skip] = [stat.isFile(), toSkip(without)];
  const opts: ParseOpts = [path, skip, compact, seek];
  const baseTag = seek ? CACHE_TAGS.get(without) : undefined;
  const collect = (startOffset: number, startLine: number, freeze: boolean) => {
    const out: LogEvent[] = [];
    const scanned = scanLines(fd, [seek, startOffset, startLine], skipByKind(skip), (b, s, e, n, off) => {
      const ev = parseLine(opts, b, [s, e], [n, off]);
      if (ev === null) return;
      if (freeze) deepFreeze(ev);
      out.push(ev);
    });
    return { out, scanned };
  };
  if (baseTag === undefined || (!compact && stat.size > MAX_FULL_CACHE)) {
    const { out, scanned } = collect(0, 0, false);
    return { events: out, torn: stat.size > scanned.offset, stat };
  }
  const key = `${compact ? "1" : "0"}${baseTag}\0${path}`;
  const cached = TAIL_CACHE.get(key);
  const ok =
    cached !== undefined &&
    cached.dev === stat.dev &&
    cached.ino === stat.ino &&
    stat.size >= cached.offset &&
    matchesSlice(fd, 0, cached.head) &&
    matchesSlice(fd, cached.offset >>> 1, cached.mid) &&
    matchesSlice(fd, cached.offset - cached.tail.length, cached.tail);
  const keep = (entry: TailEntry) => {
    TAIL_CACHE.delete(key);
    TAIL_CACHE.set(key, entry);
    if (TAIL_CACHE.size > MAX_CACHE) TAIL_CACHE.delete(TAIL_CACHE.keys().next().value ?? "");
    return { events: entry.events.slice(), torn: stat.size > entry.offset, stat };
  };
  if (
    ok &&
    cached.fileSize === cached.offset &&
    stat.size === cached.fileSize &&
    stat.mtimeMs === cached.mtimeMs &&
    stat.ctimeMs === cached.ctimeMs &&
    (stat.size > REVAL_BYTES || Math.abs(Date.now() - stat.mtimeMs) >= 2000)
  )
    return keep(cached);
  const base = ok && stat.size > cached.fileSize ? cached : null;
  const { out: added, scanned } = collect(base?.offset ?? 0, base?.lineNo ?? 0, true);
  const sameEnd = base !== null && scanned.offset === base.offset;
  const [tailLen, midPos] = [Math.min(scanned.offset, FP_BYTES), scanned.offset >>> 1];
  const meta = {
    fileSize: stat.size,
    offset: scanned.offset,
    lineNo: scanned.lineNo,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    head: base?.head.length === FP_BYTES ? base.head : sliceAt(fd, 0, tailLen),
    mid: sameEnd ? base.mid : sliceAt(fd, midPos, Math.min(scanned.offset - midPos, FP_BYTES)),
    tail: sameEnd ? base.tail : sliceAt(fd, scanned.offset - tailLen, tailLen),
  };
  const entry: TailEntry =
    base !== null ? Object.assign(base, meta) : { dev: stat.dev, ino: stat.ino, ...meta, events: added };
  if (base !== null) entry.events.push(...added);
  return keep(entry);
}

function trimTail(fd: number, sync = false): number {
  const full = fstatSync(fd).size;
  const size = wholeSize(fd, full);
  if (size !== full) {
    ftruncateSync(fd, size);
    if (sync) fsyncSync(fd);
  }
  return size;
}

export function append(path: string, kind: EventKind, data: JsonObject): LogEvent {
  const event: LogEvent = { at: new Date().toISOString(), kind, data };
  withFd(path, "a+", (fd) => {
    lockExclusiveSync(fd);
    if (foldsEvent(kind)) taskStates([...readCachedFd(fd, path, NON_FOLD_KINDS, true).events, event]);
    const size = trimTail(fd);
    const line = Buffer.from(`${capturedJsonStringify(event)}\n`, "utf8");
    let written = 0;
    try {
      written = writeSync(fd, line);
    } finally {
      if (written !== line.length) ftruncateSync(fd, size);
    }
    if (written !== line.length) throw new Error(`${path}: the log line was not written whole`);
    fsyncSync(fd);
  });
  return event;
}

function wholeSize(fd: number, total: number): number {
  const block = Buffer.alloc(65_536);
  for (let end = total; end > 0; ) {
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
    return trimTail(fd, true);
  });
}

export function eachEvent(
  path: string,
  visit: (event: LogEvent, index: number) => boolean | void,
  without: KindFilter | null = null,
): void {
  const skip = toSkip(without);
  withOpen(path, undefined, (fd) => {
    const seek = fstatSync(fd).isFile();
    const opts: ParseOpts = [path, skip, false, seek];
    scanLines(fd, [seek, 0, 0], skipByKind(skip), (b, s, e, n, off) => {
      const ev = parseLine(opts, b, [s, e], [n, off]);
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
  withOpen(
    path,
    0,
    (fd) =>
      scanLines(
        fd,
        [false, 0, 0],
        () => true,
        () => {},
      ).lineNo,
  );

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
  if (targetIndex < 0) return null;
  const want = targetIndex + 1;
  let found: LogEvent | null = null;
  withOpen(path, null, (fd) => {
    scanLines(
      fd,
      [fstatSync(fd).isFile(), 0, 0],
      (_c, _s, _e, n) => n !== want,
      (b, s, e, n) => {
        if (n !== want) return true;
        found = parseLine([path, null, false, true], b, [s, e], [n, 0]);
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
  upTo = events.length - 1,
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
