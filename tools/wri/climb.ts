import { formatTally } from "#skills/main/cli.ts";
import { activeClockOf, spansOf, waitedMs, waitsOf } from "#skills/main/logs.ts";
import { summed } from "#skills/main/stats.ts";
import {
  epochsOf as epochsRead,
  starterIn,
  starterReads,
  TASK_COHORTS,
  type TaskCohort,
  validityOf,
} from "#src/campaign/climb.ts";
import { short } from "#src/campaign/admission.ts";
import {
  differenceOf,
  isSignificant,
  type Paired,
  pointsOf,
  type StepTest,
  type Tally,
  testOf,
  wholePoints,
} from "#src/kernel/compare.ts";
import { programUsageLine } from "#src/builder/store.ts";
import { installedHooks, installedPrograms } from "#src/harness/programs.ts";
import { BEFORE_SUBMIT_NUDGE_PREFIX } from "#src/kernel/answer-files.ts";
import { callPrograms, summarizeSolvePrograms } from "#src/kernel/call-programs.ts";
import { familiesOf } from "#src/kernel/solves.ts";
import { eventsOf, type LogEvent } from "#src/kernel/log.ts";
import { billedAll, billedBetween, billedFor, costLine, spendOf } from "#src/kernel/meter.ts";
import { releasedVersions } from "#src/kernel/task.ts";
import { activePromotionAt, lastReports, releasedFamiliesOf } from "#src/kernel/reports.ts";
import { type Call, callsOf, type Traced } from "#src/kernel/trace.ts";
import {
  countBy,
  HOUR_MS,
  mean,
  median,
  MINUTE_MS,
  percent,
  plural,
  printed,
  pushTo,
} from "#src/meta/text.ts";
import { TOOL_TREE_DIR } from "#src/meta/bundle-layout.ts";
import { asRecord, isNumber, isString } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import { hookText } from "#src/tools/hooks.ts";
import {
  AT_A_LIMIT,
  count,
  emitIf,
  type Index,
  indexOf,
  items,
  measured,
  practiceOf,
  type Solve,
  TEST,
  text,
  type Trigger,
  unpricedCompactions,
} from "./folds.ts";
import {
  epochsOf,
  formatPValue,
  formatTestSummary,
  formatValidityRate,
  joinedTest,
  pinnedRule,
  sharedPaths,
  sharedPathSide,
  spentTo,
  testedOf,
  untied,
  validOf,
} from "./promotion.ts";

interface SolveEconomy {
  readonly meanBill: number | null;
  readonly validTurnsMedian: number | null;
  readonly turnCaps: readonly number[];
}

function solveEconomyOf(
  solves: readonly {
    readonly outcome: string | null;
    readonly turns: number | null;
    readonly modelTurns: number | null;
    readonly billed: number | null;
  }[],
): SolveEconomy {
  const bills = solves.flatMap((solve) => (solve.billed === null ? [] : [solve.billed]));
  const validTurns = solves.flatMap((solve) =>
    solve.outcome === "pass" && solve.turns !== null ? [solve.turns] : [],
  );
  const turnCaps = [
    ...new Set(solves.flatMap((solve) => (solve.modelTurns === null ? [] : [solve.modelTurns]))),
  ].toSorted((a, b) => a - b);
  return { meanBill: mean(bills), validTurnsMedian: median(validTurns), turnCaps };
}

interface Campaign {
  readonly name: string;
  readonly events: readonly LogEvent[];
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
const SHORT_COHORT: Readonly<Record<TaskCohort, string>> = {
  selection: "chosen",
  "prior-unseen": "before",
  "post-promotion": "after",
};
const RAW_MEASURE_LEAK_RE = /\bobjective\s*(?:=|:)\s*-?\d+(?:\.\d+)?\b/iu;
const EMPTY_CELL = {
  practised: { wins: 0, losses: 0, ties: 0 },
  unpractised: { wins: 0, losses: 0, ties: 0 },
};
const LONG_CALL = 0.95;
const SIDES = new Set(["old", "new", "both"]);
const SESSION_SEATS: ReadonlySet<string> = new Set(["build", "exam", "draft"]);
const NONZERO = /Command exited with code [1-9]\d*\s*$/u;

const winShare = ({ wins, losses }: Tally): string =>
  wins + losses === 0 ? "n/a" : `${String(Math.round((100 * wins) / (wins + losses)))}%`;
const isTimedCall = (e: Traced): e is Call & { readonly ms: number } => e.part === "call" && e.ms !== null;
const most = (vs: readonly number[]) => (vs.length === 0 ? null : Math.max(...vs));
const said = (v: number | null, digits = 0) => (v === null ? "none" : v.toFixed(digits));

function rowOf({ name, events }: Campaign): string[] {
  const log = indexOf(events);
  const [epoch] = epochsOf(events);
  const { scored, room, onValidity, stepped } = validityOf(
    log.compared.map(({ last }) => {
      const pts = asRecord(last.points);
      return {
        fresh: text(last.fresh),
        reading: text(last.reading),
        valid: { old: items(asRecord(last.valid)?.old).map(count) },
        points: isNumber(pts?.validity) ? { validity: pts.validity } : null,
      };
    }),
    events,
  );
  const rests =
    epoch === undefined
      ? log.compared
      : log.compared.filter(({ session }) =>
          items(epoch.data.rests).some((r) => asRecord(r)?.comparison === session),
        );
  const after = epoch === undefined ? [] : log.compared.filter(({ at }) => at > epoch.at);
  const move = log.of("campaign.move").at(-1);
  const ended = eventsOf(events, ["campaign.move", "campaign.ended"]).at(-1)?.event.kind;
  return [
    name,
    short(text(asRecord(log.of("condition.recorded").at(-1)?.condition)?.host)) || "none",
    pinnedRule(log).join(", ") || "default",
    epoch === undefined
      ? "none yet"
      : `${short(text(epoch.data.harness))} at ${events[epoch.at]?.at.slice(11, 16) ?? ""}Z`,
    epoch === undefined ? "-" : spentTo(log, 0, epoch.at),
    rests
      .map(
        ({ session, last, test }) =>
          `${session} ${formatTestSummary(last.scored, test)}, ${untied(last.scored)}, ${untied(last.noise)}`,
      )
      .join("; ") || "none reported",
    rests
      .map(
        ({ session, last }) => `${session} ${formatValidityRate(validOf(asRecord(last.valid)?.old).share)}`,
      )
      .join("; ") || "-",
    epoch === undefined ? "-" : spentTo(log, epoch.at, events.length),
    epoch === undefined
      ? "-"
      : after
          .map(
            ({ session, last, test }) =>
              `${session} ${formatTestSummary(last.scored, test)} ${text(last.reading)}`,
          )
          .join("; ") || "none",
    scored === 0 ? "-" : `${String(room)} of ${String(scored)} scored tasks`,
    `${String(onValidity)} of ${String(stepped)}, ${String(epochsRead(events).filter(({ confirmed }) => confirmed === true).length)} confirmed`,
    spentTo(log, 0, events.length),
    ended === "campaign.ended" ? "ended" : `${text(move?.move)} ${text(move?.session)}`.trim() || "opening",
  ];
}

export function safeguardTriggers(log: Index): Trigger[] {
  const reported = new Map(log.compared.map((c) => [c.session, c] as const));
  const fmt = (ds: readonly number[], method: StepTest) =>
    `${String(ds.filter((x) => x > 0).length)}-${String(ds.filter((x) => x < 0).length)} p ${formatPValue(testOf(ds, method).p)}`;
  const measuredOf = (
    settled: readonly { tested: ReadonlySet<string | undefined>; pairs: readonly Paired[] }[],
    scoreOf: (p: Paired) => number,
  ) => {
    const sums = new Map<string, number>();
    for (const { tested, pairs } of settled) {
      for (const p of pairs) if (tested.has(p.task)) sums.set(p.task, (sums.get(p.task) ?? 0) + scoreOf(p));
    }
    return [...sums.values()];
  };
  const beyond = epochsOf(log.events).flatMap(({ data }) => {
    const rests = items(data.rests).flatMap((r) => reported.get(text(asRecord(r)?.comparison)) ?? []);
    const method: StepTest =
      rests.length > 0 && rests.every(({ test }) => test === "sign") ? "sign" : "wilcoxon";
    const [level, joined] = [count(rests[0]?.last.level), joinedTest(rests.map(({ last }) => last))];
    if (rests.length === 0 || !isSignificant(joined, level, method)) return [];
    const settled = rests.map(({ last, pairs }) => ({ tested: new Set(testedOf(last).of), pairs: pairs() }));
    const valid = measuredOf(settled, (p) => wholePoints(pointsOf(p).validity));
    return isSignificant(valid, level, method)
      ? []
      : [
          `${short(text(data.harness))} ${fmt(joined, method)} joined at level ${String(level)}, ${fmt(valid, method)} on validity alone, ${fmt(measuredOf(settled, differenceOf), method)} by the current score`,
        ];
  });
  return emitIf(beyond.length > 0, "SAFEGUARD-9 PROMOTION BEYOND VALIDITY", beyond.join("; "));
}

export function climbText(campaigns: readonly Campaign[]): string {
  const named = campaigns.map(({ name, events }) => {
    const log = indexOf(events);
    const first = new Map<string, { campaign: string; by: string; at: string; side: string | null }>();
    for (const call of log.traces) {
      if (call.part !== "call") continue;
      for (const path of sharedPaths(call)) {
        if (!first.has(path))
          first.set(path, {
            campaign: name,
            by: call.id,
            at: call.at,
            side: call.seat === "solve" ? sharedPathSide(log, call.id) : null,
          });
      }
    }
    return first;
  });
  const left = new Map<string, string[]>();
  const [scratchPaths, scratchSolves] = [new Set<string>(), new Set<string>()];
  const clock = (at: string) => `${at.slice(11, 16)}Z`;
  for (const here of named) {
    for (const [path, use] of here) {
      if (use.side === null) continue;
      const [earliest] = named
        .flatMap((t) => {
          const o = t.get(path);
          return o !== undefined && o.campaign !== use.campaign && o.at < use.at ? [o] : [];
        })
        .toSorted((a, b) => a.at.localeCompare(b.at));
      if (earliest === undefined) continue;
      if (earliest.side !== null) {
        scratchPaths.add(path);
        scratchSolves.add(use.by);
        continue;
      }
      const key = `${use.campaign} solve ${use.by} (${use.side}) from ${clock(use.at)}`;
      pushTo(left, key, `${path} (${earliest.campaign} ${earliest.by}, ${clock(earliest.at)})`);
    }
  }
  const leftLines = [...left].map(([solve, paths]) => `- ${solve}: ${paths.join(", ")}`);
  return [
    "### The climb, side by side",
    printed(
      COLUMNS,
      campaigns.map((c) => rowOf(c).map((cell) => cell.replaceAll("|", "/"))),
    ),
    "### Solves that named what another campaign's session left under `/tmp`",
    leftLines.length > 0 ? leftLines.join("\n") : "None.",
    `And ${String(scratchPaths.size)} scratch paths named by solves of two campaigns, in ${String(scratchSolves.size)} solves.`,
  ].join("\n\n");
}

export function inheritedPracticeReleases(events: readonly LogEvent[]): string[] {
  const proposedAt = new Map<string, number>();
  const inherited: string[] = [];
  for (const {
    index: i,
    event: { kind, data },
  } of eventsOf(events, ["task.proposed", "task.state"])) {
    if (kind === "task.proposed" && isString(data.version) && !proposedAt.has(data.version)) {
      proposedAt.set(data.version, i);
    } else if (kind === "task.state" && data.state === "released") {
      const activeAt = activePromotionAt(events, i);
      if (activeAt === null) continue;
      for (const v of releasedVersions(data)) {
        const p = proposedAt.get(v);
        if (p !== undefined && p < activeAt) inherited.push(v);
      }
    }
  }
  return inherited;
}

export function transferRows(events: readonly LogEvent[]): string[] {
  const [reads, families, log] = [starterReads(events), familiesOf(events), indexOf(events)];
  const reportAt = new Map(lastReports(events).map(({ session, index }) => [session, index]));
  const splits = reads.map((read) => {
    const rep = reportAt.get(read.session) ?? events.length;
    const promoted = eventsOf(events, "harness.promoted", rep).findLast(
      ({ event: { data } }) => data.harness === read.reference,
    );
    const practised = releasedFamiliesOf(events, families, promoted?.index ?? rep);
    const byCohort = new Map<TaskCohort, typeof EMPTY_CELL>();
    for (const cohort of TASK_COHORTS) {
      const rows = read.rows.filter((r) => r.cohort === cohort);
      const isPrac = (t: string) => {
        const f = families.get(t);
        return isString(f) && practised.has(f);
      };
      const [k, n] = [
        testOf(rows.filter((r) => isPrac(r.task)).map((r) => r.margin)),
        testOf(rows.filter((r) => !isPrac(r.task)).map((r) => r.margin)),
      ];
      byCohort.set(cohort, {
        practised: { wins: k.wins, losses: k.losses, ties: k.ties },
        unpractised: { wins: n.wins, losses: n.losses, ties: n.ties },
      });
    }
    const afterRows = read.rows.filter(({ cohort }) => cohort === "post-promotion");
    return {
      read,
      byCohort,
      afterBatches: new Set(afterRows.map(({ writer }) => writer)).size,
      afterFamilies: new Set(
        afterRows
          .map(({ task }) => families.get(task))
          .filter((family): family is string => isString(family) && !practised.has(family)),
      ).size,
    };
  });
  const transfer =
    reads.length === 0
      ? ["starter transfer: no starter read on record"]
      : [
          ...splits.map(({ read, byCohort, afterBatches, afterFamilies }) => {
            const [after, chosen] = [
              byCohort.get("post-promotion") ?? EMPTY_CELL,
              byCohort.get("selection") ?? EMPTY_CELL,
            ];
            const parts = TASK_COHORTS.map((c) => {
              const cell = byCohort.get(c) ?? EMPTY_CELL;
              return `${SHORT_COHORT[c]} prac ${formatTally(cell.practised)} (${winShare(cell.practised)}) / unprac ${formatTally(cell.unpractised)} (${winShare(cell.unpractised)})`;
            });
            return `${read.session} transfer (${read.confirmed ? "confirmed" : "unconfirmed"}, ${String(afterBatches)} post-promo batches, ${String(afterFamilies)} unseen families): after prac ${formatTally(after.practised)} (${winShare(after.practised)}) vs unprac ${formatTally(after.unpractised)} (${winShare(after.unpractised)}) | chosen prac ${formatTally(chosen.practised)} vs unprac ${formatTally(chosen.unpractised)} | all: ${parts.join("; ")}`;
          }),
          `transfer totals (${plural(reads.length, "starter read")}): ${TASK_COHORTS.map((c) => {
            const [prac, unprac] = [
              summed(splits.map(({ byCohort }) => (byCohort.get(c) ?? EMPTY_CELL).practised)),
              summed(splits.map(({ byCohort }) => (byCohort.get(c) ?? EMPTY_CELL).unpractised)),
            ];
            return `${SHORT_COHORT[c]}: prac ${formatTally(prac)} (${winShare(prac)}) vs unprac ${formatTally(unprac)} (${winShare(unprac)})`;
          }).join(" | ")}`,
        ];
  const buildCalls = callsOf(log.traces, "build");
  const practice =
    log.builds.length === 0
      ? ["practice discipline: no Builder session on record"]
      : [
          ...log.builds.map((b) => {
            const solves = practiceOf(log, b);
            const byTask = Object.values(countBy(solves, (s) => s.version));
            const digests = new Set(solves.map((s) => s.harness).filter((h) => h !== ""));
            const own = buildCalls.filter(({ id }) => id === b.session);
            const cnt = (n: string) => own.filter(({ tool }) => tool === n).length;
            const leaks = own.filter(
              ({ tool, text: o }) => tool === "practice" && RAW_MEASURE_LEAK_RE.test(o),
            ).length;
            return `${b.session} practice: ${String(solves.length)} solves across ${String(byTask.length)} tasks (max ${String(byTask.length === 0 ? 0 : Math.max(...byTask))}/task, ${plural(digests.size, "distinct harness digest")} across all roles); read_trace ${String(cnt("read_trace"))}, check_harness ${String(cnt("check_harness"))}${leaks === 0 ? "" : `, ${String(leaks)} raw-measure leaks`}`;
          }),
          `epoch practice scoping: ${plural(inheritedPracticeReleases(events).length, "pre-promotion task")} released after a promotion`,
        ];
  return [
    "transfer: 2x2 starter-read matrix (task origin x whether family was practised before promotion) and Builder practice discipline; wall-safe counts only",
    ...transfer,
    ...practice,
  ];
}

function insideMs(calls: readonly Traced[]): number {
  let [total, reached] = [0, Number.NEGATIVE_INFINITY];
  for (const [from, until] of calls
    .filter(isTimedCall)
    .map(({ at, ms }) => [Date.parse(at) - ms, Date.parse(at)] as const)
    .toSorted(([a], [b]) => a - b)) {
    total += Math.max(0, until - Math.max(from, reached));
    reached = Math.max(reached, until);
  }
  return total;
}

export function executionRows(index: Index): string[] {
  const ofComparison = new Map<string, string>();
  for (const { session, scoring } of index.compared) {
    for (const s of scoring) ofComparison.set(s.id, session);
  }
  for (const s of index.solves) {
    if (s.comparison !== null) ofComparison.set(s.id, s.comparison);
  }
  const waited = new Map<string, number>();
  for (const { comparison, harness, ms } of index.of("campaign.waited")) {
    if (isString(comparison) && isString(harness) && isNumber(ms)) {
      waited.set(`${comparison} ${harness}`, (waited.get(`${comparison} ${harness}`) ?? 0) + ms / HOUR_MS);
    }
  }
  const bySolve = Map.groupBy(
    index.traces.filter(({ seat }) => seat === "solve"),
    ({ id }) => id,
  );
  const waitShare = (ss: readonly Solve[]) => {
    const shares = ss.flatMap((s) => {
      const cs = bySolve.get(s.id) ?? [];
      return s.seconds > 0 && cs.some(isTimedCall) ? [Math.min(1, insideMs(cs) / (s.seconds * 1000))] : [];
    });
    const mid = median(shares);
    return mid === null ? "none" : `${mid.toFixed(2)} (${String(shares.length)})`;
  };
  const armRows = [
    ...Map.groupBy(
      index.solves.filter((s) => ofComparison.has(s.id) && SIDES.has(s.role ?? "")),
      (s) => `${ofComparison.get(s.id) ?? ""} ${s.role ?? ""}`,
    ),
  ].flatMap(([key, solves]) => {
    const [harness, done] = [solves[0]?.harness ?? "", solves.filter(measured)];
    const [passes, misses] = [
      done.filter((s) => s.outcome === "pass"),
      done.filter((s) => s.outcome === "fail"),
    ];
    const endings = Map.groupBy(solves, (s) =>
      s.outcome === null ? "open" : `${s.outcome}${s.kind === null ? "" : ` ${s.kind}`}`,
    );
    const turns = done.flatMap((s) => (s.turns === null ? [] : [s.turns]));
    const shares = done.flatMap((s) => (s.wallSeconds > 0 ? [s.seconds / s.wallSeconds] : []));
    const loads = solves.flatMap((s) =>
      s.load !== null && s.cores !== null && s.cores > 0 ? [s.load / s.cores] : [],
    );
    let [atLimit, totalCalls, totalErrors, totalNonzero, totalLong, totalCompact] = [0, 0, 0, 0, 0, 0];
    for (const s of solves) {
      atLimit += Number(AT_A_LIMIT.has(s.kind));
      totalCalls += s.calls.length;
      totalErrors += s.errors;
      const limit = index.conditions.get(s.condition)?.limits.shellDefaultSeconds;
      for (const each of bySolve.get(s.id) ?? []) {
        if (each.part === "compacted") totalCompact += 1;
        if (each.part !== "call") continue;
        totalNonzero += Number(NONZERO.test(each.text));
        totalLong += Number(isNumber(limit) && each.ms !== null && each.ms >= limit * 1000 * LONG_CALL);
      }
    }
    const { meanBill: avgBill, validTurnsMedian } = solveEconomyOf(done);
    const passCalls = median(passes.map(({ calls }) => calls.length));
    return [
      `${key} ${harness.slice(0, 8)}: ${String(solves.length)} solves (${String(done.length)} measured: ${[...endings].map(([e, xs]) => `${e} ${String(xs.length)}`).join(", ")}) · turns med ${said(median(turns))} (valid ${said(validTurnsMedian)})/${[...new Set(done.map((s) => s.modelTurns))].map((x) => said(x)).join("/")} · ${avgBill === null ? "n/a" : `$${avgBill.toFixed(2)}/solve`} · wall med ${percent(median(shares))} max ${percent(most(shares))} (${String(atLimit)} at limit) · err ${String(totalErrors)}/${String(totalCalls)} (${totalCalls === 0 ? "0%" : percent(totalErrors / totalCalls)}, ${String(totalNonzero)} non-zero)${totalCompact === 0 ? "" : ` · ${String(totalCompact)} compactions`}`,
      `  detail: turns max ${said(most(turns))} (${String(done.filter((s) => s.limit === "last turn").length)} last-turn) · sec med ${said(median(done.map((s) => s.seconds)))} max ${said(most(done.map((s) => s.seconds)))} · inside-calls pass ${waitShare(passes)} miss ${waitShare(misses)} · pass routes ${passCalls === null ? "none" : `${String(passCalls)} med calls, ${String(new Set(passes.map(({ calls }) => calls.join(" "))).size)} routes in ${String(passes.length)}`} · long calls ${String(totalLong)} · queued ${(waited.get(`${key.split(" ")[0] ?? ""} ${harness}`) ?? 0).toFixed(1)} h · load/core med ${said(median(loads), 2)}`,
    ];
  });
  const sessionRows = [
    ...Map.groupBy(
      index.traces.filter(({ seat }) => SESSION_SEATS.has(seat)),
      ({ seat, id }) => `${seat} ${id}`,
    ),
  ].flatMap(([name, marks]) => {
    const times = marks.map(({ at }) => Date.parse(at));
    const span = Math.max(...times) - Math.min(...times);
    return span <= 0 || !marks.some(isTimedCall)
      ? []
      : [
          `session ${name} inside calls: ${Math.min(1, insideMs(marks) / span).toFixed(2)} of ${String(Math.round(span / MINUTE_MS))} min`,
        ];
  });
  return armRows.length === 0 && sessionRows.length === 0
    ? ["execution: no comparison solve or timed session call on record"]
    : [
        "execution: per comparison side (old, new, or both for A/A): endings, turns, deadline share, tool errors/non-zero exits, compactions, inside-call wait share, pass routes, long calls, queue and load; then seat session inside-call shares",
        ...armRows,
        ...sessionRows,
      ];
}

export function epochSpendLines(events: readonly LogEvent[]): string[] {
  const [epochs, activeClock, spans, waits] = [
    epochsRead(events),
    activeClockOf(events),
    spansOf(events),
    waitsOf(events),
  ];
  const starterSessions = new Set(epochs.flatMap((e) => (e.starter_read === null ? [] : [e.starter_read])));
  for (const {
    event: { data },
  } of eventsOf(events, "comparison.started")) {
    if (isString(data.session) && data.fresh === data.starter && data.old !== data.starter)
      starterSessions.add(data.session);
  }
  const cumStarter = [
    ...waits,
    ...spans.filter((s) => s.part === "comparisons" && starterSessions.has(s.id)),
  ];
  const cumCand = [
    ...cumStarter,
    ...spans.filter((s) => s.part === "comparisons" && !starterSessions.has(s.id)),
  ];
  const cumExam = [...cumCand, ...spans.filter((s) => s.part === "examiner")];
  const cumBuild = [...cumExam, ...spans.filter((s) => s.part === "builder")];
  const roles = (upTo: number) => new Map(spendOf(events, upTo - 1));
  const rows = epochs.map((epoch) => {
    const to = epoch.to ?? events.length;
    const [before, after] = [roles(epoch.from), roles(to)];
    const parts = [...after].map(([r, d]) => `${r} ${(d - (before.get(r) ?? 0)).toFixed(2)}`);
    const [fromAt, endAt] = [events[epoch.from]?.at ?? "", events[to - 1]?.at ?? ""];
    const [lo, hi] = [Date.parse(fromAt), Date.parse(endAt)];
    const wallH = Number.isNaN(lo) || Number.isNaN(hi) ? 0 : Math.max(0, (hi - lo) / HOUR_MS);
    const [u0 = 0, u1 = 0, u2 = 0, u3 = 0, u4 = 0] =
      lo < hi ? [waits, cumStarter, cumCand, cumExam, cumBuild].map((w) => waitedMs(w, lo, hi)) : [];
    const [wH = 0, stH = 0, caH = 0, exH = 0, buH = 0] = [u0, u1 - u0, u2 - u1, u3 - u2, u4 - u3].map(
      (ms) => ms / HOUR_MS,
    );
    return [
      `epoch ${String(epoch.nth)}  reference ${epoch.reference === "starter" ? "starter" : short(epoch.reference)}  lines ${String(epoch.from + 1)} to ${String(to)}  wall ${wallH.toFixed(2)} h / active ${Math.max(0, activeClock(endAt) - activeClock(fromAt)).toFixed(2)} h  ${epoch.promoted === null ? "open at the log's end" : `promoted ${short(epoch.promoted)}`}`,
      `  disjoint hours: cand ${caH.toFixed(2)}, starter ${stH.toFixed(2)}, exam ${exH.toFixed(2)}, build ${buH.toFixed(2)}, wait ${wH.toFixed(2)}, idle ${Math.max(0, wallH - u4 / HOUR_MS).toFixed(2)}`,
      `  billed ${billedBetween(events, epoch.from, to).toFixed(2)}: ${parts.join(", ") || "nothing"}`,
      `  its ${plural(epoch.comparisons.length, "reported comparison")} billed ${epoch.comparisons.reduce((s, { id }) => s + billedFor(events, id), 0).toFixed(2)}`,
    ].join("\n");
  });
  const [starter, measuredSolves] = [
    starterIn(events),
    indexOf(events).solves.filter((s) => s.side === TEST && s.comparison !== null && measured(s)),
  ];
  const groups = Map.groupBy(measuredSolves, (s) => s.harness);
  const starterMean = starter === null ? null : solveEconomyOf(groups.get(starter) ?? []).meanBill;
  const economy =
    measuredSolves.length === 0
      ? []
      : [
          "solve economy by harness (comparison measured solves):",
          ...[...groups].map(([h, ss]) => {
            const { meanBill: avg, validTurnsMedian: med, turnCaps: caps } = solveEconomyOf(ss);
            const cap = caps.length === 1 ? (caps[0] ?? null) : null;
            const capLabel =
              caps.length === 0
                ? "?"
                : caps.length === 1
                  ? String(caps[0])
                  : `${String(caps[0])}–${String(caps.at(-1))}`;
            const delta =
              avg !== null && starterMean !== null && starterMean > 0 && h !== starter
                ? ` (${avg >= starterMean ? "+" : ""}${String(Math.round(((avg - starterMean) / starterMean) * 100))}% vs starter)`
                : "";
            return `  ${h === starter ? `${short(h)} starter` : short(h)}: ${String(ss.length)} solves, mean ${avg === null ? "n/a" : `$${avg.toFixed(2)}/solve${delta}`}, valid turns med ${med === null ? "none" : `${String(med)}/${capLabel}${cap !== null && cap > 0 ? ` (${String(Math.round((100 * med) / cap))}%)` : ""}`}`;
          }),
        ];
  const [total, promoted, confirmed] = [
    billedAll(events),
    epochs.filter((e) => e.promoted !== null).length,
    epochs.filter((e) => e.confirmed === true).length,
  ];
  return [
    ...rows,
    ...economy,
    `economy summary: total $${total.toFixed(2)} · ${String(promoted)} promoted (${promoted === 0 ? "none" : `$${(total / promoted).toFixed(2)}`}/prom), ${String(confirmed)} confirmed (${confirmed === 0 ? "none" : `$${(total / confirmed).toFixed(2)}`}/confirmed) · ${String(unpricedCompactions(events, indexOf(events).traces))} unpriced compactions · ${costLine(events)}`,
  ];
}

const CALL_SIDE_RANK = new Map(
  ["practice", "candidate", "reference", "control", "examiner", "other"].map((s, i) => [s, i]),
);

const COMPARED: ReadonlySet<string> = new Set(["candidate", "reference", "control"]);

function taskCoverage(
  done: readonly Solve[],
  programs: readonly string[],
  callsIn: (solve: Solve) => readonly Call[],
): string {
  const byTask = Map.groupBy(done, ({ task, version }) => (task === "" ? short(version) : task));
  const served = [...byTask].map(([task, solves]) => {
    const used = summarizeSolvePrograms(solves.flatMap(callsIn), programs);
    const ok = used.filter((row) => row.substantiveCalls > row.failedCalls + row.ambiguousFailedCalls);
    return { task, ok: ok.map(({ name }) => name) };
  });
  const narrow = (prog: string) => served.filter(({ ok }) => ok.includes(prog)).length * 2 < served.length;
  const none = served.filter(({ ok }) => ok.length === 0).map(({ task }) => task);
  const special = served.filter(({ ok }) => ok.some(narrow)).length;
  const total = String(served.length);
  return `tasks: ${String(none.length)}/${total} without an ok program${none.length > 0 ? ` (${none.join(", ")})` : ""}, ${String(special)}/${total} with one that served under half of them, ${(mean(served.map(({ ok }) => ok.length)) ?? 0).toFixed(1)} programs per task.`;
}

function toolsetRows(index: Index, sideOf: (solve: Solve) => string, statesDir: string): string[] {
  const calls = Map.groupBy(
    callsOf(index.traces, "solve").map((c) => ({ ...c, isError: c.isError || NONZERO.test(c.text) })),
    ({ id }) => id,
  );
  const callsIn = ({ id }: Solve) => calls.get(id) ?? [];
  const ends = new Map(index.of("solve.finished").map((data) => [data.solve, data]));
  const rows = [...Map.groupBy(index.solves, ({ harness }) => harness)].flatMap(([harness, solves]) => {
    const tree = join(statesDir, harness, TOOL_TREE_DIR);
    const programs = installedPrograms(tree);
    if (programs.length + installedHooks(tree).length === 0) return [];
    const scopes = Map.groupBy(solves, (s) => (COMPARED.has(sideOf(s)) ? "held-out" : sideOf(s)));
    return ["held-out", "practice"].flatMap((scope) => {
      const all = scopes.get(scope) ?? [];
      if (all.length === 0) return [];
      const done = all.filter(measured);
      const tries = done.map(callsIn);
      const solvesWith = (is: (call: Call) => boolean) =>
        `${String(tries.filter((own) => own.some(is)).length)}/${String(done.length)}`;
      const paused = solvesWith(
        ({ tool, text: reply }) => tool === "submit" && reply.startsWith(BEFORE_SUBMIT_NUDGE_PREFIX),
      );
      const parts = [
        programUsageLine(tries, programs, "programs run"),
        programs.length > 0 && taskCoverage(done, programs, callsIn),
        hookText(done.map(({ id }) => ends.get(id))) || `Submits paused: ${paused}.`,
        `Solves with a script of their own: ${solvesWith((c) => callPrograms(c).unshipped.length > 0)}.`,
      ];
      return [
        `  ${harness.slice(0, 8)} (${scope}, ${String(done.length)} of ${plural(all.length, "solve")} measured): ${done.length === 0 ? "none to read" : parts.filter(Boolean).join(" ")}`,
      ];
    });
  });
  return rows.length === 0
    ? []
    : [
        "toolset: per kept harness and scope, over measured solves: the solves that ran each shipped program with its failed calls, the tasks served by a call that did not fail, the hooks, and the solves that ran a script of their own",
        ...rows,
      ];
}

export function callRows(events: readonly LogEvent[], statesDir: string): string[] {
  const index = indexOf(events);
  const exams = new Set(
    eventsOf(events, "exam.started").flatMap(({ event: { data } }) =>
      isString(data.session) ? [data.session] : [],
    ),
  );
  const sideOf = (s: Solve) => {
    if (s.side !== TEST) return "other";
    if (s.comparison === null) return "practice";
    const t = index.starts.get(s.comparison);
    if (t === undefined) return exams.has(s.comparison) ? "examiner" : "other";
    if (t.old === t.fresh) return "control";
    return s.harness === t.fresh ? "candidate" : s.harness === t.old ? "reference" : "other";
  };
  const endOf = (s: Solve) =>
    s.outcome === "pass" ? "pass" : ["fail", "flagged"].includes(s.outcome ?? "") ? "fail" : "non-result";
  const harnesses = [...new Set(index.solves.map(({ harness }) => harness))];
  const rows = new Map<string, { solves: Set<Solve>; calls: number; erred: number; nonzero: number }>();
  let [unattributed, bash] = [0, 0];
  for (const c of index.traces) {
    if (c.seat !== "solve" || c.part !== "call") continue;
    const s = index.solveById.get(c.id);
    if (s === undefined) continue;
    const ran = callPrograms(c);
    const nonzero = NONZERO.test(c.text);
    unattributed += ran.unattributed;
    bash += c.tool === "bash" ? 1 : 0;
    for (const prog of new Set(ran.programs)) {
      const key = `${s.harness}\0${sideOf(s)}\0${prog}`;
      const r = rows.get(key) ?? { solves: new Set(), calls: 0, erred: 0, nonzero: 0 };
      r.solves.add(s);
      r.calls += 1;
      r.erred += c.isError ? 1 : 0;
      r.nonzero += nonzero ? 1 : 0;
      rows.set(key, r);
    }
  }
  const under = Map.groupBy(index.solves, (s) => `${s.harness}\0${sideOf(s)}`);
  const lines = [...rows]
    .toSorted(([a, ra], [b, rb]) => {
      const [h1 = "", s1 = "", p1 = ""] = a.split("\0");
      const [h2 = "", s2 = "", p2 = ""] = b.split("\0");
      return (
        harnesses.indexOf(h1) - harnesses.indexOf(h2) ||
        (CALL_SIDE_RANK.get(s1) ?? 0) - (CALL_SIDE_RANK.get(s2) ?? 0) ||
        rb.calls - ra.calls ||
        p1.localeCompare(p2)
      );
    })
    .map(([key, r]) => {
      const [harness = "", side = "", prog = ""] = key.split("\0");
      const ends = Map.groupBy(r.solves, endOf);
      const cnt = (e: ReturnType<typeof endOf>) => String(ends.get(e)?.length ?? 0);
      return [
        harness.slice(0, 8),
        side,
        String(under.get(`${harness}\0${side}`)?.length ?? 0),
        prog,
        String(r.solves.size),
        String(r.calls),
        String(r.erred),
        String(r.nonzero),
        `${cnt("pass")}/${cnt("fail")}/${cnt("non-result")}`,
      ].join("\t");
    });
  return [
    "calls: per harness, side and program, the solves under that harness and side, those calling it, its calls, calls the host marked as errors, calls whose result says the command exited non-zero, and how the calling solves ended (pass/fail/non-result, as the comparison counts them); imports are not traced, so a library a script imports counts under the script",
    "harness\tside\tsolves\tprogram\tcalling\tcalls\terred\tnonzero\tpass/fail/non-result",
    ...(lines.length === 0 ? ["no solve call on record passes the filters"] : lines),
    `${String(unattributed)} shell segments in ${String(bash)} bash calls named no program the text shows (a variable or a quoted word), counted under none`,
    ...toolsetRows(index, sideOf, statesDir),
  ];
}
