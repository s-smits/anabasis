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
  deepFreeze,
  isFunction,
  isString,
  type JsonObject,
  type JsonValue,
} from "../meta/json-shape.ts";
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
  tail: Buffer;
  readonly events: LogEvent[];
};

const [NL, QUOTE, BS, COMMA, LBRK, RBRK, LBRC, RBRC, CHUNK] = [
  0x0a, 0x22, 0x5c, 0x2c, 0x5b, 0x5d, 0x7b, 0x7d, 262_144,
];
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
const BY_KIND = new WeakMap<
  readonly LogEvent[],
  {
    readonly length: number;
    readonly last: LogEvent | undefined;
    readonly map: Map<EventKind, IndexedEvent[]>;
    readonly multi: Map<readonly EventKind[], IndexedEvent[]>;
  }
>();
const ORIGINAL_INDEX = new WeakMap<LogEvent, number>();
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

function withOpen<T>(path: string, fallback: T, fn: (fd: number) => T): T {
  if (!existsSync(path)) return fallback;
  const fd = openSync(path, "r");
  try {
    return fn(fd);
  } finally {
    closeSync(fd);
  }
}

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
    if (!((c0 >= 0x30 && c0 <= 0x39) || c0 === 0x2d || c0 === 0x74 || c0 === 0x66 || c0 === 0x6e)) return -1;
    let i = pos + 1;
    while (i < end && buf[i] !== COMMA && buf[i] !== RBRC && buf[i] !== RBRK) i += 1;
    return i;
  }
  for (let depth = c0 === QUOTE ? 0 : 1, i = c0 === QUOTE ? pos : pos + 1; i < end; ) {
    const c = buf[i];
    i += 1;
    if (c === QUOTE) {
      let hit = false;
      for (const lim = Math.min(end, i + 64); i < lim; ) {
        const b = buf[i];
        i += 1;
        if (b === QUOTE) {
          hit = true;
          break;
        }
        if (b === BS) i += 1;
      }
      while (!hit) {
        const q = buf.indexOf(QUOTE, i);
        if (q === -1 || q >= end) return -1;
        let bs = q - 1;
        while (bs >= i && buf[bs] === BS) bs -= 1;
        i = q + 1;
        if (((q - 1 - bs) & 1) === 0) hit = true;
      }
      if (depth === 0) return i;
    } else if (c === LBRC || c === LBRK) depth += 1;
    else if ((c === RBRC || c === RBRK) && --depth === 0) return i;
  }
  return -1;
}

function spliceCompact(buf: Buffer, s: number, e: number, kind: EventKind | null): string | null {
  if (e - s <= 2048) return null;
  const isTask = kind === "task.proposed";
  if (!isTask && kind !== "verdict" && kind !== "task.feasible") return null;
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
    after !== -1 &&
    after + HID_B.length < e &&
    buf.compare(HID_B, 0, HID_B.length, after, after + HID_B.length) === 0
  ) {
    after = skipVal(buf, after + HID_B.length, e);
  }
  return after !== -1 && after < e && (buf[after] === COMMA || buf[after] === RBRC)
    ? `${buf.toString("utf8", s, idx)}${buf.toString("utf8", after, e)}`
    : null;
}

function stripCompactEvent(event: LogEvent): LogEvent {
  const { kind, data } = event;
  if (kind === "task.proposed") {
    const task = asRecord(data.task);
    if (task === null || (task.publicInput === undefined && task.hidden === undefined)) return event;
    const { publicInput: _p, hidden: _h, ...restTask } = task;
    return { ...event, data: { ...data, task: restTask } };
  }
  if ((kind === "verdict" || kind === "task.feasible") && data.answer !== undefined) {
    const { answer: _a, ...rest } = data;
    return { ...event, data: rest };
  }
  if (TRACE_KINDS.has(kind) && (data.text !== undefined || data.args !== undefined)) {
    const { text, args: _ar, ...rest } = data;
    return {
      ...event,
      data: kind === "draft.call" && data.tool === "draft_exam" && isString(text) ? { ...rest, text } : rest,
    };
  }
  if (kind === "exam.drafted") {
    const draft = asRecord(data.draft);
    if (draft === null) return event;
    const { evaluator: _e, accept: _ac, baseline: _b, reject: _r, tasks, ...rest } = draft;
    const slim = Array.isArray(tasks)
      ? tasks.map((one) => (isString(asRecord(one)?.family) ? { family: asRecord(one)?.family ?? "" } : {}))
      : undefined;
    return { ...event, data: { ...data, draft: slim === undefined ? rest : { ...rest, tasks: slim } } };
  }
  return event;
}

function parseLine(opts: ParseOpts, lineNo: number, buf: Buffer, slice: Slice): LogEvent | null {
  const [path, skip, compact] = opts;
  const [from, end] = slice;
  const kind = kindAt(buf, from, end);
  if (kind !== null && skip?.(kind) === true) return null;
  const spliced = compact ? spliceCompact(buf, from, end, kind) : null;
  const raw = asRecord(
    (spliced === null ? undefined : parsed(spliced)) ?? parsed(buf.toString("utf8", from, end)),
  );
  const data = asRecord(raw?.data);
  if (raw === null || !isString(raw.at) || !isKind(raw.kind) || data === null) {
    throw new Error(`${path}:${String(lineNo)} is not a log event`);
  }
  if (skip?.(raw.kind) === true) return null;
  const base: LogEvent = { at: raw.at, kind: raw.kind, data };
  const event = compact ? stripCompactEvent(base) : base;
  ORIGINAL_INDEX.set(event, lineNo - 1);
  return event;
}

function scanLines(
  fd: number,
  cursor: Cursor,
  skipLongLine: ((chunk: Buffer, s: number, end: number, lineNo: number) => boolean) | null,
  onLine: (buf: Buffer, s: number, e: number, lineNo: number) => boolean | void,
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
        else if (accLen === 0) cont = onLine(chunk, s, nl, lineNo);
        else {
          push(chunk, s, nl);
          const len = accLen;
          accLen = 0;
          cont = onLine(acc, 0, len, lineNo);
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
    : (chunk: Buffer, s: number, e: number) => {
        const k = kindAt(chunk, s, e);
        return k !== null && skip(k);
      };

function touchCache(key: string, entry: TailEntry): LogEvent[] {
  TAIL_CACHE.delete(key);
  TAIL_CACHE.set(key, entry);
  if (TAIL_CACHE.size > MAX_CACHE) {
    const oldest = TAIL_CACHE.keys().next().value;
    if (oldest !== undefined) TAIL_CACHE.delete(oldest);
  }
  return entry.events.slice();
}

function readCachedFd(fd: number, path: string, without: KindFilter | null, compact: boolean): LogEvent[] {
  const stat = fstatSync(fd);
  const [seek, skip] = [stat.isFile(), toSkip(without)];
  const opts: ParseOpts = [path, skip, compact];
  const baseTag = seek ? CACHE_TAGS.get(without) : undefined;
  const collect = (startOffset: number, startLine: number, freeze: boolean) => {
    const out: LogEvent[] = [];
    const scanned = scanLines(fd, [seek, startOffset, startLine], skipByKind(skip), (b, s, e, n) => {
      const ev = parseLine(opts, n, b, [s, e]);
      if (ev === null) return;
      if (freeze) deepFreeze(ev);
      out.push(ev);
    });
    return { out, scanned };
  };
  if (baseTag === undefined || (!compact && stat.size > MAX_FULL_CACHE)) return collect(0, 0, false).out;
  const key = `${compact ? "1" : "0"}${baseTag}\0${path}`;
  const cached = TAIL_CACHE.get(key);
  const ok =
    cached !== undefined &&
    cached.dev === stat.dev &&
    cached.ino === stat.ino &&
    stat.size >= cached.offset &&
    matchesSlice(fd, 0, cached.head) &&
    matchesSlice(fd, cached.offset - cached.tail.length, cached.tail);
  if (
    ok &&
    stat.size === cached.fileSize &&
    stat.mtimeMs === cached.mtimeMs &&
    stat.ctimeMs === cached.ctimeMs &&
    (stat.size > REVAL_BYTES || Math.abs(Date.now() - stat.mtimeMs) >= 2000)
  ) {
    return touchCache(key, cached);
  }
  const canTail = ok && stat.size > cached.fileSize;
  const { out: added, scanned } = collect(canTail ? cached.offset : 0, canTail ? cached.lineNo : 0, true);
  const tailLen = Math.min(scanned.offset, FP_BYTES);
  const meta = {
    fileSize: stat.size,
    offset: scanned.offset,
    lineNo: scanned.lineNo,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    head: canTail && cached.head.length === FP_BYTES ? cached.head : sliceAt(fd, 0, tailLen),
    tail:
      canTail && scanned.offset === cached.offset
        ? cached.tail
        : sliceAt(fd, scanned.offset - tailLen, tailLen),
  };
  const entry: TailEntry = canTail
    ? Object.assign(cached, meta)
    : { dev: stat.dev, ino: stat.ino, ...meta, events: added };
  if (canTail) entry.events.push(...added);
  return touchCache(key, entry);
}

export function append(path: string, kind: EventKind, data: JsonObject): LogEvent {
  const event: LogEvent = { at: new Date().toISOString(), kind, data };
  const fd = openSync(path, "a+");
  try {
    lockExclusiveSync(fd);
    if (foldsEvent(kind)) taskStates([...readCachedFd(fd, path, NON_FOLD_KINDS, true), event]);
    const full = fstatSync(fd).size;
    const size = wholeSize(fd, full);
    if (size !== full) ftruncateSync(fd, size);
    const line = Buffer.from(`${capturedJsonStringify(event)}\n`, "utf8");
    let written = 0;
    try {
      written = writeSync(fd, line);
    } finally {
      if (written !== line.length) ftruncateSync(fd, size);
    }
    if (written !== line.length) throw new Error(`${path}: the log line was not written whole`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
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
  const writable = openSync(path, "r+");
  try {
    ftruncateSync(writable, got.size);
  } finally {
    closeSync(writable);
  }
  return got.size;
}

export function eachEvent(
  path: string,
  visit: (event: LogEvent, index: number) => boolean | void,
  without: KindFilter | null = null,
): void {
  const skip = toSkip(without);
  const opts: ParseOpts = [path, skip, false];
  withOpen(path, undefined, (fd) => {
    scanLines(fd, [fstatSync(fd).isFile(), 0, 0], skipByKind(skip), (b, s, e, n) => {
      const ev = parseLine(opts, n, b, [s, e]);
      return ev === null ? true : visit(ev, n - 1);
    });
  });
}

export const read = (path: string, without: KindFilter | null = null): LogEvent[] =>
  withOpen(path, [], (fd) => readCachedFd(fd, path, without, false));

export const readCompact = (path: string, without: KindFilter | null = TRACE_KINDS): LogEvent[] =>
  withOpen(path, [], (fd) => readCachedFd(fd, path, without, true));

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
        found = parseLine([path, null, false], n, b, [s, e]);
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
  const last = events.at(-1);
  let cached = BY_KIND.get(events);
  if (cached?.length !== events.length || cached.last !== last) {
    const map = new Map<EventKind, IndexedEvent[]>();
    for (const [index, event] of events.entries()) {
      const list = map.get(event.kind);
      if (list === undefined) map.set(event.kind, [{ index, event }]);
      else list.push({ index, event });
    }
    cached = { length: events.length, last, map, multi: new Map() };
    BY_KIND.set(events, cached);
  }
  let list: IndexedEvent[];
  if (isString(kinds)) list = cached.map.get(kinds) ?? [];
  else {
    const hit = cached.multi.get(kinds);
    if (hit !== undefined) list = hit;
    else {
      list = kinds.flatMap((kind) => cached.map.get(kind) ?? []).toSorted((a, b) => a.index - b.index);
      cached.multi.set(kinds, list);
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
