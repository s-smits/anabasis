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
import { asRecord, isFunction, isString, type JsonObject, type JsonValue } from "../meta/json-shape.ts";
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

const [NEWLINE, QUOTE, BACKSLASH, COMMA, LBRACK, RBRACK, LBRACE, RBRACE, CHUNK] = [
  0x0a,
  0x22,
  0x5c,
  0x2c,
  0x5b,
  0x5d,
  0x7b,
  0x7d,
  256 * 1024,
];
const [
  AT_END,
  FINGERPRINT_BYTES,
  COMPACT_HEAD_BYTES,
  SMALL_REVALIDATE_BYTES,
  MAX_CACHE,
  MAX_FULL_CACHE_BYTES,
] = [31, 64, 4096, 65_536, 4, 16 * 1024 * 1024];
const KIND_BYTES = Buffer.from(`","kind":"`, "utf8");
const TASK_OBJ_BYTES = Buffer.from(`"task":{`, "utf8");
const PUBLIC_INPUT_BYTES = Buffer.from(`,"publicInput":`, "utf8");
const HIDDEN_BYTES = Buffer.from(`,"hidden":`, "utf8");

export interface LogEvent {
  readonly at: string;
  readonly kind: EventKind;
  readonly data: JsonObject;
}

type KindFilter = ReadonlySet<EventKind> | ((kind: EventKind) => boolean);
type SkipFn = (kind: EventKind) => boolean;

const KINDS: ReadonlySet<string> = new Set(EVENT_KINDS);
export const CALL_KINDS: ReadonlySet<EventKind> = new Set(
  EVENT_KINDS.filter((kind) => kind.endsWith(".call")),
);
export const TRACE_KINDS: ReadonlySet<EventKind> = new Set(
  EVENT_KINDS.filter((kind) => kind.endsWith(".call") || kind.endsWith(".turn")),
);
const NON_FOLD_KINDS: ReadonlySet<EventKind> = new Set(EVENT_KINDS.filter((kind) => !foldsEvent(kind)));

interface IndexedEvent {
  readonly index: number;
  readonly event: LogEvent;
}
interface KindCache {
  readonly length: number;
  readonly last: LogEvent | undefined;
  readonly map: Map<EventKind, IndexedEvent[]>;
}
interface TailEntry {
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
}

const BY_KIND = new WeakMap<readonly LogEvent[], KindCache>();
const ORIGINAL_INDEX = new WeakMap<LogEvent, number>();
const TAIL_CACHE = new Map<string, TailEntry>();
const SCRATCH = Buffer.allocUnsafe(CHUNK);
const CHECK_BUF = Buffer.allocUnsafe(FINGERPRINT_BYTES);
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

function cacheTag(without: KindFilter | null, compact: boolean): string | null {
  const base =
    without === null
      ? "all"
      : without === TRACE_KINDS
        ? "trace"
        : without === CALL_KINDS
          ? "call"
          : without === NON_FOLD_KINDS
            ? "folds"
            : null;
  return base === null ? null : `${compact ? "c:" : "f:"}${base}`;
}

function sliceAt(fd: number, pos: number, len: number): Buffer {
  if (len <= 0) return Buffer.alloc(0);
  const out = Buffer.allocUnsafe(len);
  const got = readSync(fd, out, 0, len, pos);
  return got === len ? out : out.subarray(0, got);
}

function matchesSlice(fd: number, pos: number, expected: Buffer): boolean {
  if (expected.length === 0) return true;
  if (pos < 0) return false;
  const got = readSync(fd, CHECK_BUF, 0, expected.length, pos);
  return got === expected.length && CHECK_BUF.compare(expected, 0, expected.length, 0, got) === 0;
}

function deepFreeze(root: unknown): void {
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    const node = Array.isArray(value) ? value : asRecord(value);
    if (node === null || Object.isFrozen(node)) continue;
    Object.freeze(node);
    for (const child of Object.values(node)) pending.push(child);
  }
}

interface TaskSkip {
  phase: "pub" | "afterPub" | "hid" | "afterHid" | "bad";
  depth: number;
  inStr: boolean;
  escaped: boolean;
  need: number;
  tail: number;
}

const isPrimitiveStart = (byte: number): boolean =>
  (byte >= 0x30 && byte <= 0x39) || byte === 0x2d || byte === 0x74 || byte === 0x66 || byte === 0x6e;

function skipQuoted(buf: Buffer, pos: number, end: number, escaped: boolean): readonly [number, boolean] {
  let i = pos;
  if (escaped) {
    if (i >= end) return [-1, true];
    i += 1;
  }
  while (i < end) {
    const q = buf.indexOf(QUOTE, i);
    if (q === -1 || q >= end) {
      let bs = end - 1;
      while (bs >= i && buf[bs] === BACKSLASH) bs -= 1;
      return [-1, (end - 1 - bs) % 2 === 1];
    }
    if (q === i || buf[q - 1] !== BACKSLASH) return [q + 1, false];
    let bs = q - 1;
    while (bs >= i && buf[bs] === BACKSLASH) bs -= 1;
    if ((q - 1 - bs) % 2 === 0) return [q + 1, false];
    i = q + 1;
  }
  return [-1, false];
}

function advanceNested(
  skip: TaskSkip,
  buf: Buffer,
  from: number,
  end: number,
  nextPhase: "afterPub" | "afterHid",
): number {
  let i = from;
  while (i < end) {
    const c = buf[i] ?? 0;
    if (c === QUOTE) {
      const [next, esc] = skipQuoted(buf, i + 1, end, false);
      if (next === -1) {
        skip.inStr = true;
        skip.escaped = esc;
        return end;
      }
      i = next;
      continue;
    }
    if (c === LBRACE || c === LBRACK) skip.depth += 1;
    else if (c === RBRACE || c === RBRACK) {
      skip.depth -= 1;
      if (skip.depth === 0) {
        skip.phase = nextPhase;
        return i + 1;
      }
    }
    i += 1;
  }
  return end;
}

function advanceTaskSkip(skip: TaskSkip, buf: Buffer, from: number, end: number): void {
  let i = from;
  while (i < end && skip.phase !== "bad") {
    if (skip.phase === "pub" || skip.phase === "hid") {
      const nextPhase = skip.phase === "pub" ? "afterPub" : "afterHid";
      if (skip.inStr) {
        const [next, esc] = skipQuoted(buf, i, end, skip.escaped);
        skip.escaped = esc;
        if (next === -1) return;
        skip.inStr = false;
        i = next;
        if (skip.depth === 0) skip.phase = nextPhase;
      } else if (skip.depth === 0) {
        const c = buf[i] ?? 0;
        if (c === QUOTE) {
          skip.inStr = true;
          i += 1;
        } else if (c === LBRACE || c === LBRACK) {
          skip.depth = 1;
          i += 1;
        } else if (isPrimitiveStart(c)) {
          skip.depth = -1;
          i += 1;
        } else {
          skip.phase = "bad";
        }
      } else if (skip.depth === -1) {
        while (i < end && buf[i] !== COMMA && buf[i] !== RBRACE) i += 1;
        if (i < end) {
          skip.depth = 0;
          skip.phase = nextPhase;
        }
      } else {
        i = advanceNested(skip, buf, i, end, nextPhase);
      }
    } else if (skip.phase === "afterPub") {
      const c = buf[i] ?? 0;
      if (skip.need === 0 && c === RBRACE) {
        skip.phase = "afterHid";
        skip.tail = 1;
        i += 1;
      } else if (c === HIDDEN_BYTES[skip.need]) {
        skip.need += 1;
        i += 1;
        if (skip.need === HIDDEN_BYTES.length) {
          skip.phase = "hid";
          skip.need = 0;
        }
      } else {
        skip.phase = "bad";
      }
    } else if (buf[i] === RBRACE && skip.tail < 3) {
      skip.tail += 1;
      i += 1;
    } else {
      skip.phase = "bad";
    }
  }
}

function compactTaskProposedHead(
  buf: Buffer,
  from: number,
  end: number,
): { readonly event: LogEvent; readonly skip: TaskSkip } | null {
  const limit = Math.min(end, from + COMPACT_HEAD_BYTES);
  const pubIdx = buf.indexOf(PUBLIC_INPUT_BYTES, from);
  if (pubIdx === -1 || pubIdx >= limit) return null;
  const taskIdx = buf.indexOf(TASK_OBJ_BYTES, from);
  if (taskIdx === -1 || taskIdx >= pubIdx) return null;
  const raw = asRecord(parsed(`${buf.toString("utf8", from, pubIdx)}}}}`));
  const data = asRecord(raw?.data);
  const task = asRecord(data?.task);
  if (raw === null || !isString(raw.at) || raw.kind !== "task.proposed" || data === null) return null;
  if (!isString(data.version) || task === null || task.hidden !== undefined) return null;
  const skip: TaskSkip = { phase: "pub", depth: 0, inStr: false, escaped: false, need: 0, tail: 0 };
  advanceTaskSkip(skip, buf, pubIdx + PUBLIC_INPUT_BYTES.length, end);
  if (skip.phase === "bad") return null;
  return { event: { at: raw.at, kind: "task.proposed", data }, skip };
}

export function stripCompactEvent(event: LogEvent): LogEvent {
  if (event.kind === "task.proposed") {
    const task = asRecord(event.data.task);
    if (task === null || (task.publicInput === undefined && task.hidden === undefined)) return event;
    const { publicInput: _p, hidden: _h, ...restTask } = task;
    return { ...event, data: { ...event.data, task: restTask } };
  }
  if (event.kind === "verdict" || event.kind === "task.feasible") {
    if (event.data.answer === undefined) return event;
    const { answer: _a, ...rest } = event.data;
    return { ...event, data: rest };
  }
  if (TRACE_KINDS.has(event.kind)) {
    if (event.data.text === undefined && event.data.args === undefined) return event;
    const { text: _t, args: _ar, ...rest } = event.data;
    return { ...event, data: rest };
  }
  if (event.kind === "exam.drafted") {
    const draft = asRecord(event.data.draft);
    if (draft === null) return event;
    const { evaluator: _e, accept: _ac, baseline: _b, reject: _r, tasks, ...restDraft } = draft;
    const compactTasks = Array.isArray(tasks)
      ? tasks.map((one) => {
          const rec = asRecord(one);
          return rec !== null && isString(rec.family) ? { family: rec.family } : {};
        })
      : undefined;
    return {
      ...event,
      data: {
        ...event.data,
        draft: compactTasks === undefined ? restDraft : { ...restDraft, tasks: compactTasks },
      },
    };
  }
  return event;
}

interface ScanOptions {
  readonly path: string;
  readonly skip: SkipFn | null;
  readonly compact: boolean;
  readonly seek: boolean;
}

function parseLine(
  opts: ScanOptions,
  lineNo: number,
  buf: Buffer,
  from: number,
  end: number,
): LogEvent | null {
  const { path, skip, compact } = opts;
  if (skip !== null && skipAt(buf, from, end, skip)) return null;
  if (compact && end - from > 2048 && kindAt(buf, from, end) === "task.proposed") {
    const fast = compactTaskProposedHead(buf, from, end);
    if (fast?.skip.phase === "afterHid" && fast.skip.tail === 3) {
      ORIGINAL_INDEX.set(fast.event, lineNo - 1);
      return fast.event;
    }
  }
  const raw = asRecord(parsed(buf.toString("utf8", from, end)));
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

interface LongLine {
  readonly mode: "skip" | "head" | "full";
  readonly startOffset: number;
  readonly event: LogEvent | null;
  readonly skip: TaskSkip | null;
  readonly parts: Buffer[];
}

function startLongLine(chunk: Buffer, from: number, startOffset: number, opts: ScanOptions): LongLine {
  const { skip, compact, seek } = opts;
  if (skip !== null && skipAt(chunk, from, chunk.length, skip)) {
    return { mode: "skip", startOffset, event: null, skip: null, parts: [] };
  }
  if (compact && seek && kindAt(chunk, from, chunk.length) === "task.proposed") {
    const fast = compactTaskProposedHead(chunk, from, chunk.length);
    if (fast !== null) {
      return { mode: "head", startOffset, event: fast.event, skip: fast.skip, parts: [] };
    }
  }
  return { mode: "full", startOffset, event: null, skip: null, parts: [Buffer.from(chunk.subarray(from))] };
}

function finishLongLine(
  fd: number,
  state: LongLine,
  chunk: Buffer,
  at: { readonly nl: number; readonly endOffset: number; readonly lineNo: number },
  opts: ScanOptions,
): LogEvent | null {
  if (state.mode === "skip") return null;
  if (state.mode === "head" && state.event !== null && state.skip !== null) {
    if (at.nl > 0) advanceTaskSkip(state.skip, chunk, 0, at.nl);
    if (state.skip.phase === "afterHid" && state.skip.tail === 3) {
      ORIGINAL_INDEX.set(state.event, at.lineNo - 1);
      return state.event;
    }
    const whole = sliceAt(fd, state.startOffset, at.endOffset - state.startOffset);
    return parseLine(opts, at.lineNo, whole, 0, whole.length);
  }
  if (at.nl > 0) state.parts.push(Buffer.from(chunk.subarray(0, at.nl)));
  const whole = Buffer.concat(state.parts);
  return parseLine(opts, at.lineNo, whole, 0, whole.length);
}

function scanFd(
  fd: number,
  opts: ScanOptions,
  from: { readonly offset: number; readonly lineNo: number },
  visit: (event: LogEvent, index: number) => boolean | void,
): { readonly offset: number; readonly lineNo: number } {
  const borrowed = !scratchBusy;
  if (borrowed) scratchBusy = true;
  const buf = borrowed ? SCRATCH : Buffer.allocUnsafe(CHUNK);
  let [pos, offset, lineNo, carry] = [from.offset, from.offset, from.lineNo, 0];
  let long: LongLine | null = null;
  try {
    for (;;) {
      const got = readSync(fd, buf, carry, buf.length - carry, opts.seek ? pos : null);
      if (got === 0) break;
      const len = carry + got;
      const basePos = pos - carry;
      const chunk = buf.subarray(0, len);
      let start = 0;
      for (let nl = chunk.indexOf(NEWLINE); nl !== -1; nl = chunk.indexOf(NEWLINE, start)) {
        lineNo += 1;
        let event: LogEvent | null;
        if (long !== null) {
          event = finishLongLine(fd, long, chunk, { nl, endOffset: basePos + nl, lineNo }, opts);
          long = null;
        } else {
          event = parseLine(opts, lineNo, chunk, start, nl);
        }
        start = nl + 1;
        offset = basePos + start;
        if (event !== null && visit(event, lineNo - 1) === false) return { offset, lineNo };
      }
      const left = len - start;
      carry = 0;
      if (left > 0) {
        if (long === null && left < COMPACT_HEAD_BYTES) {
          buf.copyWithin(0, start, len);
          carry = left;
        } else if (long === null) {
          long = startLongLine(chunk, start, basePos + start, opts);
        } else if (long.mode === "head" && long.skip !== null) {
          advanceTaskSkip(long.skip, chunk, start, len);
        } else if (long.mode === "full") {
          long.parts.push(Buffer.from(chunk.subarray(start)));
        }
      }
      pos += got;
    }
    return { offset, lineNo };
  } finally {
    if (borrowed) scratchBusy = false;
  }
}

function readCachedFd(fd: number, path: string, without: KindFilter | null, compact: boolean): LogEvent[] {
  const stat = fstatSync(fd);
  const seek = stat.isFile();
  const opts: ScanOptions = { path, skip: toSkip(without), compact, seek };
  const tag = seek ? cacheTag(without, compact) : null;
  if (tag === null || (!compact && stat.size > MAX_FULL_CACHE_BYTES)) {
    const events: LogEvent[] = [];
    scanFd(fd, opts, { offset: 0, lineNo: 0 }, (event) => {
      events.push(event);
    });
    return events;
  }
  const key = `${tag}\0${path}`;
  const cached = TAIL_CACHE.get(key);
  const sameFile = cached !== undefined && cached.dev === stat.dev && cached.ino === stat.ino;
  const fingerprintOk =
    sameFile &&
    stat.size >= cached.offset &&
    matchesSlice(fd, 0, cached.head) &&
    matchesSlice(fd, cached.offset - cached.tail.length, cached.tail);
  if (
    fingerprintOk &&
    stat.size === cached.fileSize &&
    stat.mtimeMs === cached.mtimeMs &&
    stat.ctimeMs === cached.ctimeMs &&
    (stat.size > SMALL_REVALIDATE_BYTES || Math.abs(Date.now() - stat.mtimeMs) >= 2000)
  ) {
    TAIL_CACHE.delete(key);
    TAIL_CACHE.set(key, cached);
    return cached.events.slice();
  }
  const canTail = fingerprintOk && stat.size > cached.fileSize;
  const added: LogEvent[] = [];
  const start = canTail ? { offset: cached.offset, lineNo: cached.lineNo } : { offset: 0, lineNo: 0 };
  const scanned = scanFd(fd, opts, start, (event) => {
    deepFreeze(event);
    added.push(event);
  });
  const head =
    canTail && cached.head.length === FINGERPRINT_BYTES
      ? cached.head
      : sliceAt(fd, 0, Math.min(scanned.offset, FINGERPRINT_BYTES));
  const tailLen = Math.min(scanned.offset, FINGERPRINT_BYTES);
  const tail =
    canTail && scanned.offset === cached.offset
      ? cached.tail
      : sliceAt(fd, scanned.offset - tailLen, tailLen);
  if (canTail) {
    for (const event of added) cached.events.push(event);
    cached.fileSize = stat.size;
    cached.offset = scanned.offset;
    cached.lineNo = scanned.lineNo;
    cached.mtimeMs = stat.mtimeMs;
    cached.ctimeMs = stat.ctimeMs;
    cached.head = head;
    cached.tail = tail;
    TAIL_CACHE.delete(key);
    TAIL_CACHE.set(key, cached);
    return cached.events.slice();
  }
  const entry: TailEntry = {
    dev: stat.dev,
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    fileSize: stat.size,
    offset: scanned.offset,
    lineNo: scanned.lineNo,
    head,
    tail,
    events: added,
  };
  TAIL_CACHE.delete(key);
  TAIL_CACHE.set(key, entry);
  if (TAIL_CACHE.size > MAX_CACHE) {
    const oldest = TAIL_CACHE.keys().next().value;
    if (oldest !== undefined) TAIL_CACHE.delete(oldest);
  }
  return entry.events.slice();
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
  let end = total;
  while (end > 0) {
    const from = Math.max(0, end - block.length);
    const newline = block.subarray(0, readSync(fd, block, 0, end - from, from)).lastIndexOf(NEWLINE);
    if (newline !== -1) return from + newline + 1;
    end = from;
  }
  return 0;
}

export function truncatePartial(path: string): number {
  const fd = openSync(path, "r");
  let stat: ReturnType<typeof fstatSync>;
  let size: number;
  try {
    stat = fstatSync(fd);
    size = wholeSize(fd, stat.size);
  } finally {
    closeSync(fd);
  }
  if (size === stat.size) return size;
  if (stat.nlink > 1) detachHardlink(path);
  const writable = openSync(path, "r+");
  try {
    ftruncateSync(writable, size);
  } finally {
    closeSync(writable);
  }
  return size;
}

export function eachEvent(
  path: string,
  visit: (event: LogEvent, index: number) => void,
  without: KindFilter | null = null,
): void {
  if (!existsSync(path)) return;
  const fd = openSync(path, "r");
  try {
    scanFd(
      fd,
      { path, skip: toSkip(without), compact: false, seek: fstatSync(fd).isFile() },
      { offset: 0, lineNo: 0 },
      visit,
    );
  } finally {
    closeSync(fd);
  }
}

export function read(path: string, without: KindFilter | null = null): LogEvent[] {
  if (!existsSync(path)) return [];
  const fd = openSync(path, "r");
  try {
    return readCachedFd(fd, path, without, false);
  } finally {
    closeSync(fd);
  }
}

export function readCompact(path: string, without: KindFilter | null = TRACE_KINDS): LogEvent[] {
  if (!existsSync(path)) return [];
  const fd = openSync(path, "r");
  try {
    return readCachedFd(fd, path, without, true);
  } finally {
    closeSync(fd);
  }
}

export function countLogLines(path: string): number {
  if (!existsSync(path)) return 0;
  const fd = openSync(path, "r");
  const borrowed = !scratchBusy;
  if (borrowed) scratchBusy = true;
  const buf = borrowed ? SCRATCH : Buffer.allocUnsafe(CHUNK);
  let total = 0;
  try {
    for (
      let got = readSync(fd, buf, 0, buf.length, null);
      got > 0;
      got = readSync(fd, buf, 0, buf.length, null)
    ) {
      const view = buf.subarray(0, got);
      for (let at = view.indexOf(NEWLINE); at !== -1; at = view.indexOf(NEWLINE, at + 1)) total += 1;
    }
    return total;
  } finally {
    if (borrowed) scratchBusy = false;
    closeSync(fd);
  }
}

export function readFirstOfKind(path: string, kind: EventKind): LogEvent | null {
  if (!existsSync(path)) return null;
  const fd = openSync(path, "r");
  let found: LogEvent | null = null;
  try {
    scanFd(
      fd,
      { path, skip: (k) => k !== kind, compact: false, seek: fstatSync(fd).isFile() },
      { offset: 0, lineNo: 0 },
      (event) => {
        found = event;
        return false;
      },
    );
    return found;
  } finally {
    closeSync(fd);
  }
}

export function readEventAt(path: string, targetIndex: number): LogEvent | null {
  if (targetIndex < 0 || !existsSync(path)) return null;
  const fd = openSync(path, "r");
  const borrowed = !scratchBusy;
  if (borrowed) scratchBusy = true;
  const buf = borrowed ? SCRATCH : Buffer.allocUnsafe(CHUNK);
  let [lineIdx, pos] = [0, 0];
  const parts: Buffer[] = [];
  try {
    const seek = fstatSync(fd).isFile();
    const opts: ScanOptions = { path, skip: null, compact: false, seek };
    for (;;) {
      const got = readSync(fd, buf, 0, buf.length, seek ? pos : null);
      if (got === 0) return null;
      const view = buf.subarray(0, got);
      let start = 0;
      for (let nl = view.indexOf(NEWLINE); nl !== -1; nl = view.indexOf(NEWLINE, start)) {
        if (lineIdx !== targetIndex) {
          lineIdx += 1;
          start = nl + 1;
          continue;
        }
        if (parts.length === 0) return parseLine(opts, lineIdx + 1, view, start, nl);
        if (nl > start) parts.push(Buffer.from(view.subarray(start, nl)));
        const whole = Buffer.concat(parts);
        return parseLine(opts, lineIdx + 1, whole, 0, whole.length);
      }
      if (lineIdx === targetIndex && start < got) parts.push(Buffer.from(view.subarray(start, got)));
      pos += got;
    }
  } finally {
    if (borrowed) scratchBusy = false;
    closeSync(fd);
  }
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
    cached = { length: events.length, last, map };
    BY_KIND.set(events, cached);
  }
  const list = isString(kinds)
    ? (cached.map.get(kinds) ?? [])
    : kinds.flatMap((kind) => cached.map.get(kind) ?? []).toSorted((a, b) => a.index - b.index);
  return upTo >= events.length - 1 ? list : list.filter(({ index }) => index <= upTo);
}

function kindAt(chunk: Buffer, start: number, end: number): EventKind | null {
  const [at, from] = [start + AT_END, start + AT_END + KIND_BYTES.length];
  if (end <= from || chunk.compare(KIND_BYTES, 0, KIND_BYTES.length, at, from) !== 0) return null;
  const close = chunk.indexOf(QUOTE, from);
  const kind = close > from && close < end ? chunk.toString("utf8", from, close) : "";
  return isKind(kind) ? kind : null;
}

function skipAt(chunk: Buffer, start: number, end: number, skip: SkipFn): boolean {
  const kind = kindAt(chunk, start, end);
  return kind !== null && skip(kind);
}

function parsed(line: string): JsonValue | undefined {
  try {
    return capturedJsonParse(line);
  } catch {
    return undefined;
  }
}
