/**
 * Login open/closed state cache (`noteReadings`, `notClosed`) and weekly quota forecasting model
 * (`poolLine`, `forecastLine`) shared by `logins.ts` and tests.
 */
import { HOUR_MS, MINUTE_MS } from "#src/meta/clock.ts";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { mainTree } from "#src/meta/git.ts";
import { capturedJsonParse, capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import type { Reading, Window } from "./logins.ts";
import { remember } from "./pulse-readers.ts";

export interface Snapshot {
  readonly at: number;
  readonly weeks: Record<string, { pct: number; reset: number }>;
  readonly runs?: Record<string, number>;
}

export interface Week {
  readonly login: string;
  readonly pct: number;
  readonly reset: number;
  readonly room?: boolean;
}

type Closures = Readonly<Record<string, { readonly at: number; readonly until: number }>>;

const CLOSED_CACHE_MS = 45 * MINUTE_MS;
const WEEK = 168 * HOUR_MS;
const AHEAD = 4 * WEEK;
const STEP = HOUR_MS / 12;

export const resetOf = (iso: string | null): number | null => {
  const at = iso === null ? Number.NaN : new Date(iso).getTime();
  return Number.isNaN(at) ? null : at;
};

export const windowOpen = (window: Window): boolean =>
  (window.status ?? "allowed").startsWith("allowed") && (window.pct ?? 0) < 100;

export function closedOf(reading: Reading): { until: number | null } | null {
  if ("error" in reading) return null;
  const closed = [reading.fiveHour ?? [], reading.sevenDay].flat().filter((window) => !windowOpen(window));
  if (closed.length === 0) return null;
  const resets = closed.map(({ resetsAt }) => resetOf(resetsAt));
  return { until: resets.includes(null) ? null : Math.max(...resets.flatMap((at) => at ?? [])) };
}

export function listedBy(
  readings: readonly Reading[],
  { open, closed }: { readonly open: boolean; readonly closed: boolean },
): readonly Reading[] {
  if (!open && !closed) return readings;
  return readings.filter((reading) => !("error" in reading) && (closedOf(reading) === null ? open : closed));
}

export function stateWords(
  reading: Reading,
  allowed: readonly string[],
  clockOf: (at: number) => string,
): string {
  if ("error" in reading) return "";
  const closed = closedOf(reading);
  const state =
    closed === null ? "open" : `closed${closed.until === null ? "" : ` until ${clockOf(closed.until)}`}`;
  return ` · ${state}${allowed.includes(reading.login) ? "" : " · not in the pool"}`;
}

export function notClosed(wanted: readonly string[], kept: Closures, now: number): string[] {
  return wanted.filter((login) => {
    const closed = kept[login];
    return closed === undefined || now - closed.at >= CLOSED_CACHE_MS || closed.until <= now;
  });
}

export function noted(kept: Closures, readings: readonly Reading[], now: number): Closures {
  const next = { ...kept };
  for (const reading of readings) {
    if ("error" in reading) continue;
    const until = closedOf(reading)?.until ?? null;
    if (until === null) delete next[reading.login];
    else next[reading.login] = { at: now, until };
  }
  return Object.fromEntries(Object.entries(next).filter(([, { until }]) => until > now));
}

const closuresFile = (): string => join(mainTree(runtimeProcess.cwd()), ".ana", "logins-closed.json");

export function closures(file = closuresFile()): Closures {
  if (!existsSync(file)) return {};
  try {
    const parsed = asRecord(capturedJsonParse(readFileSync(file, "utf8")));
    if (parsed === null) return {};
    return Object.fromEntries(
      Object.entries(parsed).flatMap(([login, entry]) => {
        const record = asRecord(entry);
        return record !== null && isNumber(record.at) && isNumber(record.until)
          ? [[login, { at: record.at, until: record.until }]]
          : [];
      }),
    );
  } catch {
    return {};
  }
}

export function noteReadings(readings: readonly Reading[], now = Date.now(), file = closuresFile()): void {
  remember(file, capturedJsonStringify(noted(closures(file), readings, now)));
}

export const historyFile = (): string => join(mainTree(runtimeProcess.cwd()), ".ana", "logins-history.jsonl");

export function cachedUsageHistory(history: string): Snapshot[] {
  return existsSync(history)
    ? readFileSync(history, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => parseJsonAs<Snapshot>(line))
    : [];
}

export const weekPace = (week: { pct: number; reset: number }, at: number) =>
  week.pct / Math.max(12, (at - (week.reset - WEEK)) / HOUR_MS);
export const sameWindow = (earlier: { pct: number; reset: number }, later: { pct: number; reset: number }) =>
  Math.abs(earlier.reset - later.reset) < HOUR_MS && later.pct >= earlier.pct;
export const byTime = (history: readonly Snapshot[]) =>
  history.filter(({ runs }) => runs !== undefined).toSorted((one, other) => one.at - other.at);

export const spanOf = (mins: number): string =>
  mins >= 1440
    ? `${String(Math.floor(mins / 1440))}d${String(Math.floor((mins % 1440) / 60))}h`
    : `${String(Math.floor(mins / 60))}h${String(mins % 60).padStart(2, "0")}m`;
export const clock = (at: number): string =>
  new Date(at).toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit" });
const stamp = (at: number): string =>
  new Date(at)
    .toLocaleString("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    })
    .replace(" at ", " ");

function forecast(weeks: readonly Week[], rate: number, now: number): string {
  if (weeks.length === 0) return "no login is in the pool or carries a run";
  const pool = weeks.map((week) => ({
    login: week.login,
    left: Math.max(0, 100 - week.pct),
    reset: week.reset,
  }));
  const gaps: { from: number; to: number | null; by: string }[] = [];
  let lowest = { left: Number.POSITIVE_INFINITY, at: now };
  for (let at = now; at < now + AHEAD; at += STEP) {
    const refilled = pool.filter((login) => at >= login.reset);
    for (const login of refilled) Object.assign(login, { left: 100, reset: login.reset + WEEK });
    const room = pool.reduce((sum, login) => sum + login.left, 0);
    let need = (rate * STEP) / HOUR_MS;
    for (const login of pool.toSorted((one, other) => one.reset - other.reset)) {
      const take = Math.min(login.left, need);
      login.left -= take;
      need -= take;
    }
    const open = gaps.at(-1)?.to === null ? gaps.at(-1) : undefined;
    if (need > 1e-9 || room <= 1e-9) {
      if (open === undefined) gaps.push({ from: at, to: null, by: "" });
    } else if (open !== undefined) {
      Object.assign(open, { to: at, by: refilled.map(({ login }) => `login ${login}`).join(", ") });
    }
    const left = pool.reduce((sum, login) => sum + login.left, 0);
    if (at < now + WEEK && left < lowest.left) lowest = { left, at };
  }
  const lasting = (gap: (typeof gaps)[number]) => (gap.to ?? now + AHEAD) - gap.from;
  const said = (gap: (typeof gaps)[number]) =>
    `${gap.from - now < STEP ? "now" : `in ${spanOf(Math.round((gap.from - now) / 60_000))} (${stamp(gap.from)})`} for ${spanOf(Math.round(lasting(gap) / 60_000))}${gap.to === null ? "+" : gap.by === "" ? "" : `, till ${gap.by} resets`}`;
  const [first] = gaps;
  if (first === undefined || first.from >= now + WEEK) {
    const week = `makes the next 7d, lowest ~${String(Math.round(lowest.left))}% of one login left (${stamp(lowest.at)})`;
    return `${week}; ${first === undefined ? "lasts the 4 weeks looked ahead" : `then all out ${said(first)}`}`;
  }
  const inWeek = gaps.filter((gap) => gap.from < now + WEEK);
  const out = inWeek.reduce(
    (sum, gap) => sum + Math.min(gap.to ?? Number.POSITIVE_INFINITY, now + WEEK) - gap.from,
    0,
  );
  const longest = inWeek.reduce((one, other) => (lasting(other) > lasting(one) ? other : one));
  return `all out ${said(first)} · ${String(Math.round(out / HOUR_MS))}h out over the next 7d${longest === first ? "" : `, longest ${said(longest)}`}`;
}

const roomy = (week: Week) => week.room !== false;
const perDay = (rate: number) => `~${String(Math.round(rate * 24))}%/day`;
const poolPace = (weeks: readonly Week[], now: number) =>
  weeks.reduce((sum, week) => sum + (week.pct >= 100 ? 0 : weekPace(week, now)), 0);

export function poolLine(weeks: readonly Week[], unread: number, now: number): string {
  const pool = weeks.filter(roomy);
  return `pool  ${perDay(poolPace(pool, now))} of one login's week at the week's pace; ${String(pool.length)} login${pool.length === 1 ? "" : "s"} refill ~${String(Math.round((pool.length * 100) / 7))}%/day${
    unread > 0 ? ` (${String(unread)} unread, left out)` : ""
  }`;
}

export function forecastLine(
  weeks: readonly Week[],
  recorded: readonly Snapshot[],
  now: number,
  rate: number | null,
): string {
  const live = byTime(recorded).at(-1)?.runs ?? {};
  const pool = weeks.filter(roomy);
  const rateNow =
    rate === null
      ? poolPace(pool, now)
      : pool.reduce((sum, week) => sum + (week.pct >= 100 ? 0 : (live[week.login] ?? 0) * rate), 0);
  return `  ${(rate === null ? "week pace" : "per run").padEnd(12)}${perDay(rateNow)}: ${forecast(pool, rateNow, now)}`;
}
