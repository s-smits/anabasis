/**
 * Across campaigns: one row a campaign, in the columns the climb lanes compare, and the paths under
 * the host's `/tmp` that one campaign named before another campaign's solve ran them.
 */
import { formatTally, printed } from "#skills/main/print.ts";
import { summed } from "#skills/main/stats.ts";
import {
  epochsOf as epochsRead,
  ORIGINS,
  type Origin,
  type StarterRead,
  starterReads,
} from "#src/campaign/climb.ts";
import { short } from "#src/campaign/move.ts";
import {
  differenceOf,
  flipP,
  isSignificant,
  type Paired,
  pointsOf,
  type Tally,
  testOf,
  wholePoints,
} from "#src/kernel/compare.ts";
import { familiesOf } from "#src/kernel/history.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { taskSets } from "#src/kernel/task.ts";
import { callsOf, tracesIn } from "#src/kernel/trace.ts";
import { asRecord, isNumber, isString } from "#src/meta/json-shape.ts";
import { countBy } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import { validityOf } from "#tools/campaign/close.ts";
import { count, emitIf, type Index, indexOf, items, practiceOf, text, type Trigger } from "./folds.ts";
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
    `${String(differences.filter((one) => one > 0).length)}-${String(differences.filter((one) => one < 0).length)} p ${formatPValue(flipP(differences))}`;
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
