/**
 * Each epoch's billed dollars by role, active and wall hours, comparison spend share, billing
 * residual (`costLine`), unpriced compactions and average cost per promotion (lane 14):
 *
 *   bun tools/wri/wri.ts reader epoch-spend --log <log>
 */
import { spansOf, waitedMs, waitsOf } from "#skills/main/time.ts";
import { epochsOf, starterIn } from "#src/campaign/climb.ts";
import { short } from "#src/campaign/move.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { billedAll, billedBetween, billedFor, costLine, spendOf } from "#src/kernel/meter.ts";
import { type Traced, tracesIn, unfinished } from "#src/kernel/trace.ts";
import { HOUR_MS } from "#src/meta/clock.ts";
import { isString } from "#src/meta/json-shape.ts";
import { median } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import { indexOf, measured } from "./folds.ts";
import { clockOf } from "./trajectory.ts";

function harnessEconomyLines(events: readonly LogEvent[]): string[] {
  const log = indexOf(events);
  const starter = starterIn(events);
  const measuredSolves = log.solves.filter((solve) => solve.comparison !== null && measured(solve));
  if (measuredSolves.length === 0) return [];
  const groups = Map.groupBy(measuredSolves, (solve) => solve.harness);
  const meanOf = (solves: readonly (typeof measuredSolves)[number][]) => {
    const bills = solves.flatMap((solve) => (solve.billed === null ? [] : [solve.billed]));
    return bills.length === 0 ? null : bills.reduce((sum, value) => sum + value, 0) / bills.length;
  };
  const starterMean = starter === null ? null : meanOf(groups.get(starter) ?? []);
  return [
    "solve economy by harness (comparison measured solves):",
    ...[...groups].map(([harness, solves]) => {
      const mean = meanOf(solves);
      const validTurns = solves.flatMap((solve) =>
        solve.outcome === "pass" && solve.turns !== null ? [solve.turns] : [],
      );
      const caps = [
        ...new Set(solves.flatMap((solve) => (solve.modelTurns === null ? [] : [solve.modelTurns]))),
      ].toSorted((a, b) => a - b);
      const cap = caps.length === 1 ? (caps[0] ?? null) : null;
      const capLabel =
        caps.length === 0
          ? "?"
          : caps.length === 1
            ? String(caps[0])
            : `${String(caps[0])}–${String(caps.at(-1))}`;
      const med = median(validTurns);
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
