/**
 * Across campaigns and epochs: climb rows, starter transfer matrix, practice discipline,
 * per-comparison solver execution, and epoch spend/economy rollups.
 */
import { formatTally } from "#skills/main/print.ts";
import { summed } from "#skills/main/stats.ts";
import {
  epochsOf as epochsRead,
  ORIGINS,
  type Origin,
  starterIn,
  type StarterRead,
  starterReads,
} from "#src/campaign/climb.ts";
import { short } from "#src/campaign/move.ts";
import {
  differenceOf,
  wilcoxonP,
  isSignificant,
  type Paired,
  pointsOf,
  type Tally,
  testOf,
  wholePoints,
} from "#src/kernel/compare.ts";
import { familiesOf } from "#src/kernel/history.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import {
  activeClockOf,
  billedAll,
  billedBetween,
  billedFor,
  costLine,
  solveEconomyOf,
  spansOf,
  spendOf,
  waitedMs,
  waitsOf,
} from "#src/kernel/meter.ts";
import { AT_A_LIMIT } from "#src/kernel/reports.ts";
import { taskSets } from "#src/kernel/task.ts";
import { type Call, callsOf, type Traced, tracesIn, unpricedCompactions } from "#src/kernel/trace.ts";
import { HOUR_MS, MINUTE_MS } from "#src/meta/clock.ts";
import { asRecord, isNumber, isString } from "#src/meta/json-shape.ts";
import { countBy, median } from "#src/meta/tally.ts";
import { percent, plural, printed } from "#src/meta/text.ts";
import { validityOf } from "#tools/campaign/close.ts";
import {
  count,
  emitIf,
  type Index,
  indexOf,
  items,
  measured,
  practiceOf,
  type Solve,
  text,
  type Trigger,
} from "./folds.ts";
import {
  epochsOf,
  formatPValue,
  formatTestSummary,
  formatValidityRate,
  joinedTest,
  pinnedRule,
  sharedPaths,
  spentTo,
  testedOf,
  untied,
  validOf,
} from "./promotion.ts";

interface Campaign {
  readonly name: string;
  readonly events: readonly LogEvent[];
}

/** Where a path under `/tmp` was first named in one campaign: by which call, and when. */
interface Named {
  readonly campaign: string;
  readonly by: string;
  readonly at: string;
  readonly side: string | null;
}

interface Crossed {
  readonly left: string[];
  readonly scratch: string;
}

const COLUMNS = [
  "campaign",
  "host code",
  "rule",
  "first promotion",
  "to it",
  "rests: tally, untied, reference's own untied",
  "reference valid at the rests",
  "since",
  "comparisons after",
  "room on validity",
  "steps with validity points, confirmed",
  "spent so far",
  "last move ended",
] as const;

/** A campaign's row. Before any promotion its comparisons stand where the rests would. */
function rowOf({ name, events }: Campaign): string[] {
  const log = indexOf(events);
  const [epoch] = epochsOf(events);
  const { scored, room, onValidity, stepped } = validityOf(
    log.compared.map(({ last }) => {
      const points = asRecord(last.points);
      return {
        fresh: text(last.fresh),
        reading: text(last.reading),
        valid: { old: items(asRecord(last.valid)?.old).map(count) },
        points: isNumber(points?.validity) ? { validity: points.validity } : null,
      };
    }),
    events,
  );
  const rests =
    epoch === undefined
      ? log.compared
      : log.compared.filter(({ session }) =>
          items(epoch.data.rests).some((rest) => asRecord(rest)?.comparison === session),
        );
  const tallies = rests.map(
    ({ session, last }) =>
      `${session} ${formatTestSummary(last.scored)}, ${untied(last.scored)}, ${untied(last.noise)}`,
  );
  const valid = rests.map(
    ({ session, last }) => `${session} ${formatValidityRate(validOf(asRecord(last.valid)?.old).share)}`,
  );
  const after = epoch === undefined ? [] : log.compared.filter(({ at }) => at > epoch.at);
  const move = log.of("campaign.move").at(-1);
  // Run again, a campaign goes on past an ending, so it ended only where its last ending came after
  // its last move, and a live campaign continued past an ending does not read as ended.
  const ended = events.findLast(({ kind }) => kind === "campaign.move" || kind === "campaign.ended")?.kind;
  return [
    name,
    short(text(asRecord(log.of("condition.recorded").at(-1)?.condition)?.host)) || "none",
    pinnedRule(log).join(", ") || "default",
    epoch === undefined
      ? "none yet"
      : `${short(text(epoch.data.harness))} at ${events[epoch.at]?.at.slice(11, 16) ?? ""}Z`,
    epoch === undefined ? "-" : spentTo(log, 0, epoch.at),
    tallies.join("; ") || "none reported",
    valid.join("; ") || "-",
    epoch === undefined ? "-" : spentTo(log, epoch.at, events.length),
    epoch === undefined
      ? "-"
      : after
          .map(({ session, last }) => `${session} ${formatTestSummary(last.scored)} ${text(last.reading)}`)
          .join("; ") || "none",
    // What the comparisons could win on validity, beside the hours (the operator's choice).
    scored === 0 ? "-" : `${String(room)} of ${String(scored)} scored tasks`,
    `${String(onValidity)} of ${String(stepped)}, ${String(epochsRead(events).filter(({ confirmed }) => confirmed === true).length)} confirmed`,
    spentTo(log, 0, events.length),
    ended === "campaign.ended" ? "ended" : `${text(move?.move)} ${text(move?.session)}`.trim() || "opening",
  ];
}

const climbTable = (campaigns: readonly Campaign[]): string =>
  printed(
    COLUMNS,
    campaigns.map((each) => rowOf(each).map((cell) => cell.replaceAll("|", "/"))),
  );

/**
 * Safeguard 9, the one safeguard left (numbers are never reused): a promotion whose joined frontier
 * on validity alone does not clear the level, so the objective or the bill decided it, the
 * objective being the drafted exam's own unchecked computation. It is a reading, not an alarm,
 * since under this score it names most promotions, and is never acted on.
 */
export function safeguardTriggers(log: Index): Trigger[] {
  const reported = new Map(log.compared.map((compared) => [compared.session, compared] as const));
  const formatDiff = (differences: readonly number[]) =>
    `${String(differences.filter((one) => one > 0).length)}-${String(differences.filter((one) => one < 0).length)} p ${formatPValue(wilcoxonP(differences))}`;
  const promotions = epochsOf(log.events).flatMap(({ data }) => {
    const rests = items(data.rests).flatMap((rest) => reported.get(text(asRecord(rest)?.comparison)) ?? []);
    const level = count(rests[0]?.last.level);
    const reports = rests.map(({ last }) => last);
    const joined = joinedTest(reports);
    if (rests.length === 0 || !isSignificant(joined, level)) return [];
    const harness = `${short(text(data.harness))} ${formatDiff(joined)} joined at level ${String(level)}`;
    const settled = rests.map(({ last, pairs }) => ({ tested: new Set(testedOf(last).of), pairs: pairs() }));
    const valid = measuredOf(settled, (pair) => wholePoints(pointsOf(pair).validity));
    return [{ level, harness, valid, scored: measuredOf(settled, differenceOf) }];
  });
  const beyond = promotions.filter(({ valid, level }) => !isSignificant(valid, level));
  return emitIf(
    beyond.length > 0,
    "SAFEGUARD-9 PROMOTION BEYOND VALIDITY",
    beyond
      .map(
        ({ harness, valid, scored }) =>
          `${harness}, ${formatDiff(valid)} on validity alone, ${formatDiff(scored)} by the current score`,
      )
      .join("; "),
  );
}

/** Each tested task's score (`testedOf`) by `scoreOf`, from the settled pairs (`pairsReported`),
 *  summed over a promotion's two readings as `joinedTest` sums them. */
function measuredOf(
  settled: readonly { tested: ReadonlySet<string | undefined>; pairs: readonly Paired[] }[],
  scoreOf: (pair: Paired) => number,
) {
  const sums = new Map<string, number>();
  for (const { tested, pairs } of settled) {
    for (const pair of pairs) {
      if (tested.has(pair.task)) sums.set(pair.task, (sums.get(pair.task) ?? 0) + scoreOf(pair));
    }
  }
  return [...sums.values()];
}

function namedIn({ name, events }: Campaign): Map<string, Named> {
  const log = indexOf(events);
  const reference = new Map(
    log.of("comparison.started").map((start) => [text(start.session), text(start.old)]),
  );
  const sideOf = new Map(
    log.solves.map(({ id, comparison, harness }) => [
      id,
      comparison === null
        ? "practice"
        : `${comparison} ${harness === reference.get(comparison) ? "reference" : "new"}`,
    ]),
  );
  const first = new Map<string, Named>();
  for (const call of log.traces) {
    if (call.part !== "call") continue;
    for (const path of sharedPaths(call)) {
      if (first.has(path)) continue;
      const side = call.seat === "solve" ? (sideOf.get(call.id) ?? "unknown") : null;
      first.set(path, { campaign: name, by: call.id, at: call.at, side });
    }
  }
  return first;
}

const clock = (at: string) => `${at.slice(11, 16)}Z`;

/**
 * The solves that named a path another campaign named first. Where a Builder or Examiner session
 * named it first, it is something that session left under `/tmp` on the path of a solve that should
 * have seen only its own harness, and each such solve is named. Where another campaign's solve
 * named it first, it is a scratch name two solvers both chose (`/tmp/m.py`), harmless unless they
 * ran at once, and is only counted.
 */
function crossings(campaigns: readonly Campaign[]): Crossed {
  const named = campaigns.map(namedIn);
  const left = new Map<string, string[]>();
  const scratch = { paths: new Set<string>(), solves: new Set<string>() };
  for (const here of named) {
    for (const [path, use] of here) {
      if (use.side === null) continue;
      const [earliest] = named
        .flatMap((there) => {
          const other = there.get(path);
          return other !== undefined && other.campaign !== use.campaign && other.at < use.at ? [other] : [];
        })
        .toSorted((a, b) => a.at.localeCompare(b.at));
      if (earliest === undefined) continue;
      if (earliest.side !== null) {
        scratch.paths.add(path);
        scratch.solves.add(use.by);
        continue;
      }
      const key = `${use.campaign} solve ${use.by} (${use.side}) from ${clock(use.at)}`;
      left.set(key, [
        ...(left.get(key) ?? []),
        `${path} (${earliest.campaign} ${earliest.by}, ${clock(earliest.at)})`,
      ]);
    }
  }
  return {
    left: [...left].map(([solve, paths]) => `${solve}: ${paths.join(", ")}`),
    scratch: `${String(scratch.paths.size)} scratch paths named by solves of two campaigns, in ${String(scratch.solves.size)} solves`,
  };
}

/** The campaigns in the climb columns, and the `/tmp` paths one named before another's solve ran them. */
export function climbText(campaigns: readonly Campaign[]): string {
  const { left, scratch } = crossings(campaigns);
  return [
    "### The climb, side by side",
    climbTable(campaigns),
    "### Solves that named what another campaign's session left under `/tmp`",
    left.length > 0 ? left.map((line) => `- ${line}`).join("\n") : "None.",
    `And ${scratch}.`,
  ].join("\n\n");
}

const SHORT_ORIGIN: Readonly<Record<Origin, string>> = {
  [ORIGINS[0]]: "chosen",
  [ORIGINS[1]]: "before",
  [ORIGINS[2]]: "after",
};
const RAW_MEASURE_LEAK_RE = /\bobjective\s*(?:=|:)\s*-?\d+(?:\.\d+)?\b/iu;

interface SplitCell {
  readonly practised: Tally;
  readonly unpractised: Tally;
}

const EMPTY_CELL: SplitCell = {
  practised: { wins: 0, losses: 0, ties: 0 },
  unpractised: { wins: 0, losses: 0, ties: 0 },
};

const winShare = ({ wins, losses }: Tally): string => {
  const decided = wins + losses;
  return decided === 0 ? "n/a" : `${String(Math.round((100 * wins) / decided))}%`;
};

export function inheritedPracticeReleases(events: readonly LogEvent[]): string[] {
  const proposedAt = new Map<string, number>();
  let lastPromo = -1;
  const inherited: string[] = [];
  for (const [index, { kind, data }] of events.entries()) {
    if (kind === "task.proposed" && isString(data.version) && !proposedAt.has(data.version)) {
      proposedAt.set(data.version, index);
    } else if (kind === "harness.promoted") {
      lastPromo = index;
    } else if (kind === "task.state" && data.state === "released" && lastPromo >= 0) {
      const version = text(data.version);
      const proposed = proposedAt.get(version);
      if (proposed !== undefined && proposed < lastPromo) inherited.push(version);
    }
  }
  return inherited;
}

function splitStarterRead(
  events: readonly LogEvent[],
  read: StarterRead,
  families: ReadonlyMap<string, string | null>,
) {
  const promoIndex = events.findIndex(
    ({ kind, data }) => kind === "harness.promoted" && data.harness === read.reference,
  );
  const reportIndex = events.findLastIndex(
    ({ kind, data }) => kind === "comparison.reported" && data.session === read.session,
  );
  const fallbackCutoff = reportIndex === -1 ? events.length : reportIndex;
  const cutoff = promoIndex === -1 ? fallbackCutoff : promoIndex;
  const practised = new Set(
    taskSets(events.slice(0, cutoff))
      .released.map((version) => families.get(version))
      .filter(isString),
  );
  const byOrigin = new Map<Origin, SplitCell>();
  for (const origin of ORIGINS) {
    const rows = read.rows.filter((row) => row.origin === origin);
    const isPractised = (task: string) => {
      const fam = families.get(task);
      return isString(fam) && practised.has(fam);
    };
    const [kTally, nTally] = [
      testOf(rows.filter((row) => isPractised(row.task)).map(({ margin }) => margin)),
      testOf(rows.filter((row) => !isPractised(row.task)).map(({ margin }) => margin)),
    ];
    byOrigin.set(origin, {
      practised: { wins: kTally.wins, losses: kTally.losses, ties: kTally.ties },
      unpractised: { wins: nTally.wins, losses: nTally.losses, ties: nTally.ties },
    });
  }
  const afterRows = read.rows.filter(({ origin }) => origin === ORIGINS[2]);
  return {
    byOrigin,
    afterBatches: new Set(afterRows.map(({ writer }) => writer)).size,
    afterFamilies: new Set(afterRows.map(({ task }) => families.get(task)).filter(isString)).size,
  };
}

function starterTransferSection(events: readonly LogEvent[]): string[] {
  const reads = starterReads(events);
  if (reads.length === 0) return ["starter transfer: no starter read on record"];
  const families = familiesOf(events);
  const splits = reads.map((read) => ({ read, ...splitStarterRead(events, read, families) }));
  const lines = splits.map(({ read, byOrigin, afterBatches, afterFamilies }) => {
    const after = byOrigin.get(ORIGINS[2]) ?? EMPTY_CELL;
    const chosen = byOrigin.get(ORIGINS[0]) ?? EMPTY_CELL;
    const parts = ORIGINS.map((origin) => {
      const cell = byOrigin.get(origin) ?? EMPTY_CELL;
      return `${SHORT_ORIGIN[origin]} prac ${formatTally(cell.practised)} (${winShare(cell.practised)}) / unprac ${formatTally(cell.unpractised)} (${winShare(cell.unpractised)})`;
    });
    return `${read.session} transfer (${read.confirmed ? "confirmed" : "unconfirmed"}, ${String(afterBatches)} post-promo batches, ${String(afterFamilies)} unseen families): after prac ${formatTally(after.practised)} (${winShare(after.practised)}) vs unprac ${formatTally(after.unpractised)} (${winShare(after.unpractised)}) | chosen prac ${formatTally(chosen.practised)} vs unprac ${formatTally(chosen.unpractised)} | all: ${parts.join("; ")}`;
  });
  const totalParts = ORIGINS.map((origin) => {
    const prac = summed(splits.map(({ byOrigin }) => (byOrigin.get(origin) ?? EMPTY_CELL).practised));
    const unprac = summed(splits.map(({ byOrigin }) => (byOrigin.get(origin) ?? EMPTY_CELL).unpractised));
    return `${SHORT_ORIGIN[origin]}: prac ${formatTally(prac)} (${winShare(prac)}) vs unprac ${formatTally(unprac)} (${winShare(unprac)})`;
  });
  return [...lines, `transfer totals (${plural(reads.length, "starter read")}): ${totalParts.join(" | ")}`];
}

function practiceDisciplineSection(events: readonly LogEvent[]): string[] {
  const log = indexOf(events);
  if (log.builds.length === 0) return ["practice discipline: no Builder session on record"];
  const buildCalls = callsOf(tracesIn(events), "build");
  const lines = log.builds.map((build) => {
    const solves = practiceOf(log, build);
    const byTask = Object.values(countBy(solves, (solve) => solve.version));
    const maxOnOne = byTask.length === 0 ? 0 : Math.max(...byTask);
    let moved = 0;
    let prev = build.parent;
    for (const solve of solves) {
      if (solve.harness !== "" && solve.harness !== prev) moved += 1;
      if (solve.harness !== "") prev = solve.harness;
    }
    const ownCalls = buildCalls.filter(({ id }) => id === build.session);
    const countTool = (name: string) => ownCalls.filter(({ tool }) => tool === name).length;
    const rawLeaks = ownCalls.filter(
      ({ tool, text: out }) => tool === "practice" && RAW_MEASURE_LEAK_RE.test(out),
    ).length;
    const leakNote = rawLeaks === 0 ? "" : `, ${String(rawLeaks)} raw-measure leaks`;
    return `${build.session} practice: ${String(solves.length)} solves across ${String(byTask.length)} tasks (max ${String(maxOnOne)}/task, ${String(moved)} state moves); read_trace ${String(countTool("read_trace"))}, check_harness ${String(countTool("check_harness"))}, preview_harness ${String(countTool("preview_harness"))}${leakNote}`;
  });
  const inheritedReleased = inheritedPracticeReleases(events).length;
  return [
    ...lines,
    `epoch practice scoping: ${plural(inheritedReleased, "pre-promotion task")} released after a promotion`,
  ];
}

export function transferRows(events: readonly LogEvent[]): string[] {
  return [
    "transfer: 2x2 starter-read matrix (task origin x whether family was practised before promotion) and Builder practice discipline; wall-safe counts only",
    ...starterTransferSection(events),
    ...practiceDisciplineSection(events),
  ];
}

const LONG_CALL = 0.95;
const SIDES = new Set(["old", "new", "both"]);
const SESSION_SEATS: ReadonlySet<string> = new Set(["build", "exam", "draft"]);
const NONZERO = /Command exited with code [1-9]\d*\s*$/u;

const isTimedCall = (each: Traced): each is Call & { readonly ms: number } =>
  each.part === "call" && each.ms !== null;

const most = (values: readonly number[]) => (values.length === 0 ? null : Math.max(...values));
const said = (value: number | null, digits = 0) => (value === null ? "none" : value.toFixed(digits));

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
  const { meanBill: avgBill, validTurnsMedian } = solveEconomyOf(done);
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
  const starterMean = starter === null ? null : solveEconomyOf(groups.get(starter) ?? []).meanBill;
  return [
    "solve economy by harness (comparison measured solves):",
    ...[...groups].map(([harness, solves]) => {
      const { meanBill: mean, validTurnsMedian: med, turnCaps: caps } = solveEconomyOf(solves);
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

export function epochSpendLines(events: readonly LogEvent[]): string[] {
  const epochs = epochsRead(events);
  const activeClock = activeClockOf(events);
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
    const activeH = Math.max(0, activeClock(endAt) - activeClock(fromAt)).toFixed(2);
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
