/**
 * Solver execution, tool friction, route diversity, wait share and resource limits, in one `Index`
 * pass (lane 9):
 *
 *   bun tools/wri/wri.ts reader execution --log <log>
 */
import { spansOf, waitedMs, waitsOf } from "#skills/main/time.ts";
import { epochsOf, starterIn } from "#src/campaign/climb.ts";
import { short } from "#src/campaign/move.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { billedAll, billedBetween, billedFor, costLine, spendOf } from "#src/kernel/meter.ts";
import { AT_A_LIMIT } from "#src/kernel/reports.ts";
import { type Call, type Traced, tracesIn, unfinished } from "#src/kernel/trace.ts";
import { HOUR_MS, MINUTE_MS } from "#src/meta/clock.ts";
import { isNumber, isString } from "#src/meta/json-shape.ts";
import { median } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import { type Index, indexOf, measured, type Solve, solveEconomySummary } from "./folds.ts";
import { clockOf } from "./trajectory.ts";

const LONG_CALL = 0.95;
const SIDES = new Set(["old", "new", "both"]);
const SESSION_SEATS: ReadonlySet<string> = new Set(["build", "exam", "draft"]);
const NONZERO = /Command exited with code [1-9]\d*\s*$/u;

const isTimedCall = (each: Traced): each is Call & { readonly ms: number } =>
  each.part === "call" && each.ms !== null;

const most = (values: readonly number[]) => (values.length === 0 ? null : Math.max(...values));
const said = (value: number | null, digits = 0) => (value === null ? "none" : value.toFixed(digits));

/** Format a `[0, 1]` share as a whole percentage, or `"none"` when missing. */
export const percent = (value: number | null) =>
  value === null ? "none" : `${String(Math.round(value * 100))}%`;

function insideMs(calls: readonly Traced[]): number {
  const spans = calls
    .filter(isTimedCall)
    .map(({ at, ms }) => [Date.parse(at) - ms, Date.parse(at)] as const)
    .toSorted(([one], [other]) => one - other);
  let [total, reached] = [0, Number.NEGATIVE_INFINITY];
  for (const [from, until] of spans) {
    total += Math.max(0, until - Math.max(from, reached));
    reached = Math.max(reached, until);
  }
  return total;
}

function waitShare(solves: readonly Solve[], tracesBySolve: ReadonlyMap<string, readonly Traced[]>): string {
  const shares = solves.flatMap((solve) => {
    const calls = tracesBySolve.get(solve.id) ?? [];
    return solve.seconds > 0 && calls.some(isTimedCall)
      ? [Math.min(1, insideMs(calls) / (solve.seconds * 1000))]
      : [];
  });
  const middle = median(shares);
  return middle === null ? "none" : `${middle.toFixed(2)} (${String(shares.length)})`;
}

function bump(counts: Map<string, number>, id: string): void {
  counts.set(id, (counts.get(id) ?? 0) + 1);
}

function traceStatsOf(index: Index) {
  const bySolve = new Map<string, Traced[]>();
  const long = new Map<string, number>();
  const nonzero = new Map<string, number>();
  const compacted = new Map<string, number>();
  const solves = new Map(index.solves.map((solve) => [solve.id, solve]));
  for (const each of index.traces) {
    if (each.seat !== "solve") continue;
    const list = bySolve.get(each.id);
    if (list === undefined) bySolve.set(each.id, [each]);
    else list.push(each);
    if (each.part === "compacted") {
      bump(compacted, each.id);
      continue;
    }
    if (each.part !== "call") continue;
    if (NONZERO.test(each.text)) bump(nonzero, each.id);
    const solve = solves.get(each.id);
    const limit =
      solve === undefined ? undefined : index.conditions.get(solve.condition)?.limits.shellDefaultSeconds;
    if (each.ms !== null && isNumber(limit) && each.ms >= limit * 1000 * LONG_CALL) bump(long, each.id);
  }
  return { bySolve, long, nonzero, compacted };
}

function sideLines(
  name: string,
  solves: readonly Solve[],
  stats: ReturnType<typeof traceStatsOf>,
  waitedHours: number,
): string[] {
  const done = solves.filter(measured);
  const passes = done.filter((solve) => solve.outcome === "pass");
  const misses = done.filter((solve) => solve.outcome === "fail");
  const endings = Map.groupBy(solves, (solve) =>
    solve.outcome === null ? "open" : `${solve.outcome}${solve.kind === null ? "" : ` ${solve.kind}`}`,
  );
  const turns = done.flatMap((solve) => (solve.turns === null ? [] : [solve.turns]));
  const bound = new Set(done.map((solve) => solve.modelTurns));
  const shares = done.flatMap((solve) => (solve.wallSeconds > 0 ? [solve.seconds / solve.wallSeconds] : []));
  const seconds = done.map((solve) => solve.seconds);
  const loads = solves.flatMap((solve) =>
    solve.load !== null && solve.cores !== null && solve.cores > 0 ? [solve.load / solve.cores] : [],
  );
  let [atLimit, totalCalls, totalErrors, totalNonzero, totalLong, totalCompact] = [0, 0, 0, 0, 0, 0];
  for (const solve of solves) {
    atLimit += Number(AT_A_LIMIT.has(solve.kind));
    totalCalls += solve.calls.length;
    totalErrors += solve.errors;
    totalNonzero += stats.nonzero.get(solve.id) ?? 0;
    totalLong += stats.long.get(solve.id) ?? 0;
    totalCompact += stats.compacted.get(solve.id) ?? 0;
  }
  const { meanBill: avgBill, validTurnsMedian } = solveEconomySummary(done);
  const meanBill = avgBill === null ? "n/a" : `$${avgBill.toFixed(2)}/solve`;
  const passCalls = median(passes.map(({ calls }) => calls.length));
  const routes = new Set(passes.map(({ calls }) => calls.join(" "))).size;
  const errPct = totalCalls === 0 ? "0%" : percent(totalErrors / totalCalls);
  const compactPart = totalCompact === 0 ? "" : ` · ${String(totalCompact)} compactions`;
  return [
    `${name}: ${String(solves.length)} solves (${String(done.length)} measured: ${[...endings].map(([ending, each]) => `${ending} ${String(each.length)}`).join(", ")}) · turns med ${said(median(turns))} (valid ${said(validTurnsMedian)})/${[...bound].map((each) => said(each)).join("/")} · ${meanBill} · wall med ${percent(median(shares))} max ${percent(most(shares))} (${String(atLimit)} at limit) · err ${String(totalErrors)}/${String(totalCalls)} (${errPct}, ${String(totalNonzero)} non-zero)${compactPart}`,
    `  detail: turns max ${said(most(turns))} (${String(done.filter((solve) => solve.limit === "last turn").length)} last-turn) · sec med ${said(median(seconds))} max ${said(most(seconds))} · inside-calls pass ${waitShare(passes, stats.bySolve)} miss ${waitShare(misses, stats.bySolve)} · pass routes ${passCalls === null ? "none" : `${String(passCalls)} med calls, ${String(routes)} routes in ${String(passes.length)}`} · long calls ${String(totalLong)} · queued ${waitedHours.toFixed(1)} h · load/core med ${said(median(loads), 2)}`,
  ];
}

/** Per-comparison solver execution rows, followed by session-level tool-wait shares. */
export function executionRows(index: Index): string[] {
  const ofComparison = new Map<string, string>();
  for (const { session, scoring } of index.compared) {
    for (const solve of scoring) ofComparison.set(solve.id, session);
  }
  for (const solve of index.solves) {
    if (solve.comparison !== null) ofComparison.set(solve.id, solve.comparison);
  }
  const waited = new Map<string, number>();
  for (const { comparison, harness, ms } of index.of("campaign.waited")) {
    if (isString(comparison) && isString(harness) && isNumber(ms)) {
      const key = `${comparison} ${harness}`;
      waited.set(key, (waited.get(key) ?? 0) + ms / HOUR_MS);
    }
  }
  const stats = traceStatsOf(index);
  const groups = Map.groupBy(
    index.solves.filter((solve) => ofComparison.has(solve.id) && SIDES.has(solve.role ?? "")),
    (solve) => `${ofComparison.get(solve.id) ?? ""} ${solve.role ?? ""}`,
  );
  const armRows = [...groups].flatMap(([key, solves]) => {
    const harness = solves[0]?.harness ?? "";
    const comparison = key.split(" ")[0] ?? "";
    return sideLines(
      `${key} ${harness.slice(0, 8)}`,
      solves,
      stats,
      waited.get(`${comparison} ${harness}`) ?? 0,
    );
  });
  const sessions = Map.groupBy(
    index.traces.filter(({ seat }) => SESSION_SEATS.has(seat)),
    ({ seat, id }) => `${seat} ${id}`,
  );
  const sessionRows = [...sessions].flatMap(([name, marks]) => {
    const times = marks.map(({ at }) => Date.parse(at));
    const span = Math.max(...times) - Math.min(...times);
    if (span <= 0 || !marks.some(isTimedCall)) return [];
    const share = Math.min(1, insideMs(marks) / span);
    return [
      `session ${name} inside calls: ${share.toFixed(2)} of ${String(Math.round(span / MINUTE_MS))} min`,
    ];
  });
  if (armRows.length === 0 && sessionRows.length === 0) {
    return ["execution: no comparison solve or timed session call on record"];
  }
  return [
    "execution: per comparison side (old, new, or both for A/A): endings, turns, deadline share, tool errors/non-zero exits, compactions, inside-call wait share, pass routes, long calls, queue and load; then seat session inside-call shares",
    ...armRows,
    ...sessionRows,
  ];
}

function harnessEconomyLines(events: readonly LogEvent[]): string[] {
  const log = indexOf(events);
  const starter = starterIn(events);
  const measuredSolves = log.solves.filter((solve) => solve.comparison !== null && measured(solve));
  if (measuredSolves.length === 0) return [];
  const groups = Map.groupBy(measuredSolves, (solve) => solve.harness);
  const starterMean = starter === null ? null : solveEconomySummary(groups.get(starter) ?? []).meanBill;
  return [
    "solve economy by harness (comparison measured solves):",
    ...[...groups].map(([harness, solves]) => {
      const { meanBill: mean, validTurnsMedian: med, turnCaps: caps } = solveEconomySummary(solves);
      const cap = caps.length === 1 ? (caps[0] ?? null) : null;
      const capLabel =
        caps.length === 0
          ? "?"
          : caps.length === 1
            ? String(caps[0])
            : `${String(caps[0])}–${String(caps.at(-1))}`;
      const turnPct =
        med !== null && cap !== null && cap > 0 ? ` (${String(Math.round((100 * med) / cap))}%)` : "";
      const delta =
        mean !== null && starterMean !== null && starterMean > 0 && harness !== starter
          ? ` (${mean >= starterMean ? "+" : ""}${String(Math.round(((mean - starterMean) / starterMean) * 100))}% vs starter)`
          : "";
      const tag = harness === starter ? `${short(harness)} starter` : short(harness);
      const meanText = mean === null ? "n/a" : `$${mean.toFixed(2)}/solve${delta}`;
      const turnText = med === null ? "none" : `${String(med)}/${capLabel}${turnPct}`;
      return `  ${tag}: ${String(solves.length)} solves, mean ${meanText}, valid turns med ${turnText}`;
    }),
  ];
}

export function unpricedCompactions(events: readonly LogEvent[], traces: readonly Traced[]): number {
  const zero = traces.filter((each) => each.part === "compacted" && each.billed === 0);
  if (zero.length === 0) return 0;
  const open = new Set(unfinished(events).flatMap(({ of, id }) => (isString(id) ? [`${of}:${id}`] : [])));
  return zero.filter((each) => open.has(`${each.seat}:${each.id}`)).length;
}

export function epochSpendLines(events: readonly LogEvent[]): string[] {
  const epochs = epochsOf(events);
  const clock = clockOf(events);
  const spans = spansOf(events);
  const waits = waitsOf(events);
  const starterSessions = new Set(
    epochs.flatMap((epoch) => (epoch.starter_read === null ? [] : [epoch.starter_read])),
  );
  for (const event of events) {
    if (
      event.kind === "comparison.started" &&
      isString(event.data.session) &&
      event.data.fresh === event.data.starter &&
      event.data.old !== event.data.starter
    ) {
      starterSessions.add(event.data.session);
    }
  }
  const compStarter = spans.filter((span) => span.part === "comparisons" && starterSessions.has(span.id));
  const compCand = spans.filter((span) => span.part === "comparisons" && !starterSessions.has(span.id));
  const examSpans = spans.filter((span) => span.part === "examiner");
  const buildSpans = spans.filter((span) => span.part === "builder");
  const cumStarter = [...waits, ...compStarter];
  const cumCand = [...cumStarter, ...compCand];
  const cumExam = [...cumCand, ...examSpans];
  const cumBuild = [...cumExam, ...buildSpans];
  const roles = (upTo: number) => new Map(spendOf(events.slice(0, upTo)));
  const rows = epochs.map((epoch) => {
    const to = epoch.to ?? events.length;
    const [before, after] = [roles(epoch.from), roles(to)];
    const parts = [...after].map(
      ([role, dollars]) => `${role} ${(dollars - (before.get(role) ?? 0)).toFixed(2)}`,
    );
    const compared = epoch.comparisons.reduce((sum, { id }) => sum + billedFor(events, id), 0);
    const [fromAt, endAt] = [events[epoch.from]?.at ?? "", events[to - 1]?.at ?? ""];
    const [lo, hi] = [Date.parse(fromAt), Date.parse(endAt)];
    const wallH = Number.isNaN(lo) || Number.isNaN(hi) ? 0 : Math.max(0, (hi - lo) / HOUR_MS);
    const activeH = Math.max(0, clock(endAt) - clock(fromAt)).toFixed(2);
    const [u0 = 0, u1 = 0, u2 = 0, u3 = 0, u4 = 0] =
      lo < hi ? [waits, cumStarter, cumCand, cumExam, cumBuild].map((wins) => waitedMs(wins, lo, hi)) : [];
    const [wH = 0, stH = 0, caH = 0, exH = 0, buH = 0] = [u0, u1 - u0, u2 - u1, u3 - u2, u4 - u3].map(
      (ms) => ms / HOUR_MS,
    );
    const idleH = Math.max(0, wallH - u4 / HOUR_MS);
    const reference = epoch.reference === "starter" ? "starter" : short(epoch.reference);
    const closed = epoch.promoted === null ? "open at the log's end" : `promoted ${short(epoch.promoted)}`;
    return [
      `epoch ${String(epoch.nth)}  reference ${reference}  lines ${String(epoch.from + 1)} to ${String(to)}  wall ${wallH.toFixed(2)} h / active ${activeH} h  ${closed}`,
      `  disjoint hours: cand ${caH.toFixed(2)}, starter ${stH.toFixed(2)}, exam ${exH.toFixed(2)}, build ${buH.toFixed(2)}, wait ${wH.toFixed(2)}, idle ${idleH.toFixed(2)}`,
      `  billed ${billedBetween(events, epoch.from, to).toFixed(2)}: ${parts.join(", ") || "nothing"}`,
      `  its ${plural(epoch.comparisons.length, "reported comparison")} billed ${compared.toFixed(2)}`,
    ].join("\n");
  });
  const total = billedAll(events);
  const promoted = epochs.filter(({ promoted: harness }) => harness !== null).length;
  const confirmed = epochs.filter(({ confirmed: ok }) => ok === true).length;
  const unpriced = unpricedCompactions(events, tracesIn(events));
  const perProm = promoted === 0 ? "none" : `$${(total / promoted).toFixed(2)}`;
  const perConf = confirmed === 0 ? "none" : `$${(total / confirmed).toFixed(2)}`;
  return [
    ...rows,
    ...harnessEconomyLines(events),
    `economy summary: total $${total.toFixed(2)} · ${String(promoted)} promoted (${perProm}/prom), ${String(confirmed)} confirmed (${perConf}/confirmed) · ${String(unpriced)} unpriced compactions · ${costLine(events)}`,
  ];
}
