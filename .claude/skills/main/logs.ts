import { type EventKind, eventsOf, LOG_FILE, type LogEvent } from "#src/kernel/log.ts";
import { HOUR_MS, MINUTE_MS } from "#src/meta/text.ts";
import {
  closeSync,
  containsPath,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readHeadSync,
  readSync,
  realpathSync,
  statSync,
} from "#src/meta/filesystem.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import {
  asRecord,
  asString,
  isNumber,
  isString,
  memoByArray,
  numberOf,
  textOf,
} from "#src/meta/json-shape.ts";
import { basename, dirname, join, resolve } from "#src/meta/path.ts";
import { compareCodeUnits } from "#src/meta/digest.ts";
import { campaignOriginKey, CAMPAIGNS, everyRun, type Run, SEED_FILE } from "#tools/runs/registry.ts";
import { logAcross, readableAcross } from "#tools/runs/snapshots.ts";

export type Found = Pick<Run, "name" | "path" | "archived">;

const [TAIL, NEWLINE, AT_OPEN, QUOTE] = [4096, 0x0a, Buffer.from(`{"at":"`, "utf8"), 0x22];
const isRehearsal = (name: string): boolean => /^(?:sim|rh|test)-/u.test(name);
const TAIL_BUF = Buffer.allocUnsafe(TAIL);
const BUILD_STARTED: EventKind = "build.started";
const SAMPLE_MS = 15 * MINUTE_MS;
const SILENCE_MS = 30 * MINUTE_MS;
const ONWARD: ReadonlySet<EventKind> = new Set(["campaign.ended", BUILD_STARTED, "exam.started"]);
const WAIT_SCAN_KINDS: readonly EventKind[] = ["campaign.waited", ...ONWARD];
const LOAD_SCAN_KINDS: readonly EventKind[] = ["solve.started", "solve.finished", "campaign.waited"];
const SPAN_STARTS = new Map<EventKind, string>([
  [BUILD_STARTED, "builder"],
  ["exam.started", "examiner"],
  ["draft.started", "examiner"],
  ["comparison.started", "comparisons"],
]);
const SPAN_ENDS = new Map<EventKind, EventKind>([
  ["build.finished", BUILD_STARTED],
  ["exam.finished", "exam.started"],
  ["draft.finished", "draft.started"],
  ["comparison.reported", "comparison.started"],
]);
const SPAN_KINDS: readonly EventKind[] = [...SPAN_STARTS.keys(), ...SPAN_ENDS.keys(), "campaign.ended"];

export interface Span {
  readonly part: string;
  readonly id: string;
  readonly from: number;
  readonly until: number;
}

export function spansOf(events: readonly LogEvent[]): Span[] {
  const spans: Span[] = [];
  const open = new Map<string, Omit<Span, "until">>();
  const close = (key: string, until: number) => {
    const started = open.get(key);
    if (started !== undefined) spans.push({ ...started, until });
    open.delete(key);
  };
  for (const { index, event } of eventsOf(events, SPAN_KINDS)) {
    const { at, kind, data } = event;
    const time = Date.parse(at);
    if (kind === "draft.started") {
      for (const key of [...open.keys()].filter((each) => each.startsWith("draft.started:"))) {
        close(key, time);
      }
    }
    const part = SPAN_STARTS.get(kind);
    if (part !== undefined) {
      const id = textOf(data.session);
      const key = `${kind}:${id}`;
      if (!open.has(key)) open.set(key, { part, id, from: time });
      continue;
    }
    const start = SPAN_ENDS.get(kind);
    if (start !== undefined) {
      close(`${start}:${textOf(data.session)}`, time);
      continue;
    }
    const cut = [...open].filter(([, span]) => span.part === "comparisons");
    for (const key of open.keys()) close(key, time);
    const next = events[index + 1];
    if (next === undefined) continue;
    const resumed = Date.parse(next.at);
    for (const [key, span] of cut) open.set(key, { ...span, from: resumed });
  }
  const last = Date.parse(events.at(-1)?.at ?? "");
  for (const key of open.keys()) close(key, last);
  return spans;
}

export function unionMs(windows: readonly { readonly from: number; readonly until: number }[]): number {
  let [held, reached] = [0, -Infinity];
  for (const { from, until } of windows.toSorted((a, b) => a.from - b.from)) {
    held += Math.max(0, until - Math.max(from, reached));
    reached = Math.max(reached, until);
  }
  return held;
}

export const waitsOf = memoByArray(
  (
    events: readonly LogEvent[],
  ): readonly { readonly from: number; readonly until: number; readonly kind: string }[] => {
    const waits: { from: number; until: number; kind: string }[] = [];
    let boundary = Date.parse(events.at(-1)?.at ?? "");
    for (const {
      event: { at, kind, data },
    } of eventsOf(events, WAIT_SCAN_KINDS).toReversed()) {
      const from = Date.parse(at);
      if (ONWARD.has(kind)) {
        boundary = from;
        continue;
      }
      if (!isNumber(data.ms)) continue;
      if (data.for === undefined) waits.push({ from: from - data.ms, until: from, kind: "load" });
      else if (data.for === "provider" || data.for === "network") {
        waits.push({ from, until: Math.min(from + data.ms, boundary), kind: data.for });
      }
    }
    return waits;
  },
);

export const waitedMs = (
  waits: readonly { from: number; until: number }[],
  from: number,
  to: number,
): number =>
  unionMs(waits.map((wait) => ({ from: Math.max(wait.from, from), until: Math.min(wait.until, to) })));

export function overloadOf(events: readonly LogEvent[]): (from: number, to: number) => number {
  const waits = waitsOf(events);
  let cores: number | undefined;
  const samples = eventsOf(events, LOAD_SCAN_KINDS).flatMap(({ event: { at, data } }) => {
    if (numberOf(data.cores) > 0) cores = numberOf(data.cores);
    const load = Array.isArray(data.load) ? data.load[0] : data.load;
    return isNumber(load) && cores !== undefined
      ? [{ at: Date.parse(at), unserved: Math.max(0, 1 - cores / load) }]
      : [];
  });
  const overloaded = samples.flatMap(({ at, unserved }, index) =>
    unserved > 0
      ? [{ at, until: Math.min(at + SAMPLE_MS, samples[index + 1]?.at ?? Infinity), unserved }]
      : [],
  );
  return (from, to) => {
    let lost = 0;
    for (const { at, until, unserved } of overloaded) {
      const [start, end] = [Math.max(at, from), Math.min(until, to)];
      lost += Math.max(0, end - start - waitedMs(waits, start, end)) * unserved;
    }
    return lost;
  };
}

export const activeClockOf = memoByArray((events: readonly LogEvent[]): ((at: string) => number) => {
  const times = events.map(({ at }) => Date.parse(at)).filter((ms) => !Number.isNaN(ms));
  const [first] = times;
  if (first === undefined) return () => 0;
  const raw: { from: number; until: number }[] = [...waitsOf(events)];
  for (let i = 1; i < times.length; i += 1) {
    const [prev, at] = [times[i - 1] ?? 0, times[i] ?? 0];
    if (at - prev >= SILENCE_MS) raw.push({ from: prev, until: at });
  }
  const idle: { from: number; until: number }[] = [];
  for (const { from, until } of raw.toSorted((a, b) => a.from - b.from)) {
    if (!(until > from)) continue;
    const prev = idle.at(-1);
    if (prev !== undefined && from <= prev.until) prev.until = Math.max(prev.until, until);
    else idle.push({ from, until });
  }
  return (at) => {
    const ms = Date.parse(at);
    if (Number.isNaN(ms)) return 0;
    let waited = 0;
    for (const { from, until } of idle) {
      if (from >= ms) break;
      if (until > first) waited += Math.min(until, ms) - Math.max(from, first);
    }
    return Math.max(0, ms - first - waited) / HOUR_MS;
  };
});

export function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export const campaignName = (logPath: string): string => basename(dirname(logPath));
export const campaignLabel = (log: string, logs: readonly string[]): string => {
  const name = campaignName(log);
  return logs.filter((each) => campaignName(each) === name).length > 1
    ? `${name}@${basename(dirname(dirname(log)))}`
    : name;
};
export const namedLogs = (names: readonly string[]): Promise<Found[]> =>
  Promise.all(
    names.map(async (named) => {
      const path = await logAcross(named);
      return { name: campaignName(path), path };
    }),
  );

export function lastAt(path: string): string {
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return "";
    for (let window = TAIL; ; window *= 2) {
      const len = Math.min(size, window);
      const start = size - len;
      const buf = len <= TAIL ? TAIL_BUF : Buffer.allocUnsafe(len);
      const got = readSync(fd, buf, 0, len, start);
      const end = buf.lastIndexOf(NEWLINE, got - 1);
      if (end <= 0) {
        if (start === 0) return "";
        continue;
      }
      const prev = buf.lastIndexOf(NEWLINE, end - 1);
      if (prev === -1 && start > 0) continue;
      const lineStart = prev + 1;
      if (lineStart === end) return "";
      const atStart = lineStart + AT_OPEN.length;
      if (end > atStart && buf.compare(AT_OPEN, 0, AT_OPEN.length, lineStart, atStart) === 0) {
        const close = buf.indexOf(QUOTE, atStart);
        if (close > atStart && close < end) return buf.toString("utf8", atStart, close);
      }
      return parseJsonAs<LogEvent>(buf.toString("utf8", lineStart, end)).at;
    }
  } finally {
    closeSync(fd);
  }
}

export const isInsideRoot = (path: string, root: string): boolean =>
  containsPath(canonicalPath(path), canonicalPath(root));

function containedCampaignsIn(dir: string, canonHome: string): (Found & { readonly seed?: boolean })[] {
  if (!existsSync(dir) || !containsPath(canonicalPath(dir), canonHome)) return [];
  const out: (Found & { readonly seed?: boolean })[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
    compareCodeUnits(a.name, b.name),
  )) {
    const candDir = join(dir, entry.name);
    const canonDir = canonicalPath(candDir);
    if (!containsPath(canonDir, canonHome)) continue;
    const log = join(candDir, LOG_FILE);
    if (!existsSync(log)) continue;
    const canonLog = canonicalPath(log);
    if (!containsPath(canonLog, canonDir)) continue;
    const seedPath = join(candDir, SEED_FILE);
    out.push({
      name: entry.name,
      path: canonLog,
      seed: existsSync(seedPath) && containsPath(canonicalPath(seedPath), canonDir),
    });
  }
  return out;
}

export function rawLocalLogs(home: string | null, repo?: string): (Found & { readonly seed?: boolean })[] {
  const canonHome = home === null ? null : canonicalPath(home);
  const dirs =
    home === null || canonHome === null
      ? null
      : [
          home,
          ...readdirSync(home, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .toSorted(compareCodeUnits)
            .map((name) => join(home, name))
            .filter((dir) => containsPath(canonicalPath(dir), canonHome)),
        ];
  const found: (Found & { readonly seed?: boolean })[] =
    dirs === null || canonHome === null
      ? everyRun(repo)
      : dirs.flatMap((dir) => [
          ...containedCampaignsIn(dir, canonHome),
          ...containedCampaignsIn(join(dir, CAMPAIGNS), canonHome),
        ]);
  const deduped = new Map<string, Found & { readonly seed?: boolean }>();
  for (const entry of found) {
    const canon = dirs === null ? canonicalPath(entry.path) : entry.path;
    if (canonHome !== null && !containsPath(canon, canonHome)) continue;
    if (!deduped.has(canon)) deduped.set(canon, { ...entry, path: canon });
  }
  return [...deduped.values()];
}

function headOriginKey(path: string): string | null {
  try {
    let raw = readHeadSync(path, TAIL).toString("utf8");
    let nl = raw.indexOf("\n");
    if (nl === -1 && raw.length === TAIL) {
      raw = readHeadSync(path, 65_536).toString("utf8");
      nl = raw.indexOf("\n");
    }
    const line = nl === -1 ? raw.trim() : raw.slice(0, nl);
    if (line === "") return null;
    const first = parseJsonAs<{ at?: unknown; kind?: unknown; data?: { project?: unknown } }>(line);
    return first.kind === "campaign.opened" && isString(first.at)
      ? campaignOriginKey(first.at, asString(first.data?.project))
      : null;
  } catch {
    return null;
  }
}

export async function campaignLogs(
  home: string | null,
  names: readonly string[],
  since: string,
  match: ((name: string) => boolean) | null = null,
  opts: { readonly localOnly?: boolean; readonly repo?: string } = {},
): Promise<Found[]> {
  let all: Found[];
  if (home !== null || opts.localOnly === true) {
    const largest = new Map<string, Found & { readonly size: number }>();
    for (const { name, path, seed, archived } of rawLocalLogs(home, opts.repo)) {
      if ((seed === true || isRehearsal(name)) && !names.includes(name)) continue;
      if (match !== null && !match(name)) continue;
      const { size } = statSync(path);
      const key = `${name}\0${headOriginKey(path) ?? path}`;
      const prev = largest.get(key);
      if (prev === undefined || size > prev.size) {
        largest.set(key, archived === undefined ? { name, path, size } : { name, path, archived, size });
      }
    }
    all = [...largest.values()]
      .map(({ name, path, archived }) => (archived === undefined ? { name, path } : { name, path, archived }))
      .toSorted((a, b) => (a.name === b.name ? (a.path < b.path ? -1 : 1) : a.name < b.name ? -1 : 1));
  } else {
    all = (await readableAcross(names)).filter(
      (run) =>
        ((run.seed !== true && !isRehearsal(run.name)) || names.includes(run.name)) &&
        (match === null || match(run.name)),
    );
  }
  const unknown = match === null ? names.filter((name) => !all.some((found) => found.name === name)) : [];
  if (unknown.length > 0) throw new Error(`no campaign is named ${unknown.join(", ")}: give the whole name`);
  return all.filter(({ name, path }) => {
    if (names.includes(name)) return true;
    if (match === null && names.length > 0) return false;
    try {
      return lastAt(path) >= since;
    } catch {
      return true;
    }
  });
}

const REHEARSED_KINDS: readonly EventKind[] = ["campaign.setting", "campaign.opened"];

export function rehearsed(events: readonly LogEvent[]): boolean {
  for (const {
    event: { kind, data },
  } of eventsOf(events, REHEARSED_KINDS)) {
    if (kind === "campaign.setting") {
      if (textOf(asRecord(data.solver)?.model).startsWith("faux/")) return true;
    } else {
      for (const seat of Object.values(asRecord(data.seats) ?? {})) {
        if (textOf(asRecord(seat)?.model).startsWith("faux/")) return true;
      }
    }
  }
  return false;
}
