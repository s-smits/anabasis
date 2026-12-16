import { executedTasks } from "#src/campaign/comparison.ts";
import { campaignOf } from "#src/campaign/summary.ts";
import { manifestOf } from "#src/kernel/answer-files.ts";
import {
  decidedBy,
  differenceOf,
  isSignificant,
  type ObjectiveRule,
  objectiveScoreDelta,
  type Paired,
  pairSwapStatus,
  pointsOf,
  scoresIn,
  spreadApart,
  type StepTest,
  stepTestIn,
  testOf,
  TIE_TOLERANCE,
  unsolved,
  wholePoints,
} from "#src/kernel/compare.ts";
import { familiesOf, OPENING, proposalsOf } from "#src/kernel/history.ts";
import { eventsOf, type LogEvent } from "#src/kernel/log.ts";
import {
  lastReports,
  pairsReported,
  poolOf,
  releasedFamiliesOf,
  startedComparisons,
} from "#src/kernel/reports.ts";
import type { ComparisonReport } from "#src/kernel/reports.ts";
import { ended, type Judged, passed, type Ran, ranUnder, solvesIn, verdictsOf } from "#src/kernel/solves.ts";
import { asNumber, asRecord, asString, isNumber, isString } from "#src/meta/json-shape.ts";
import type { JsonObject } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { median } from "#src/meta/tally.ts";
import { indexOf, strings } from "./folds.ts";
import { formatPValue, formatTestSummary, spareOf, testedOf } from "./promotion.ts";

export interface AuthorGap {
  readonly scale: "unit" | "ratio";
  readonly value: number | null;
  readonly atBest: boolean;
  readonly withinFloor: boolean;
}

export interface SideGap {
  readonly scale: "unit" | "ratio" | null;
  readonly value: number | null;
  readonly medianCount: number;
  readonly atBest: number;
  readonly withinFloor: number;
  readonly read: number;
  readonly unread: number;
}

type Counted = Ran & { readonly finished: number; readonly end: JsonObject };
type TieKind = "both-invalid" | "exact-repeat" | "within-room" | "both-valid" | "cancelling";
type Grain = { readonly largest: number; readonly of: number } | null;

interface PairCtx {
  readonly session: string;
  readonly read: "candidate" | "starter";
  readonly method: StepTest;
  readonly retained: ReadonlySet<string>;
  readonly writers: ReadonlyMap<string, { readonly session: string; readonly family: string }>;
  readonly ran: ReadonlyMap<string, Counted>;
  readonly byTask: ReadonlyMap<string, readonly Counted[]>;
  readonly stored: ReadonlyMap<string, number>;
  readonly aa: ReadonlyMap<string, Paired>;
  readonly noiseOmitted: boolean;
  readonly self: ReadonlyMap<string, Paired>;
  readonly bests: ReadonlyMap<string, number>;
}

const EXACTLY = 1e-6;
const NOT_RECORDED = "not recorded";
const APART = ["aside", "short", "disputed", "flagged", "withdrawn"] as const;
const KINDS: readonly TieKind[] = ["exact-repeat", "within-room", "both-valid", "both-invalid", "cancelling"];
const HEAD =
  "comparison\tread\tpart\ttask\twriter\tfamily\told\tnew\tdiff\tcarried\taa_stored\taa_rebuilt\tnew_self\tflips\trepeat\tspread\tvs_best\tbilled\ttie";
const NONE = "-";
const PASS = "pass";
const SCORE_LEVEL = 0.02;
const MEASURES: readonly (readonly [string, (p: Paired) => number])[] = [
  ["recounted", differenceOf],
  ["validity alone", (p) => wholePoints(pointsOf(p).validity)],
  ["objective alone", (p) => wholePoints(pointsOf(p).objective)],
];

const measuresOf = (p: Paired): (number | null)[] =>
  p.objective === undefined ? [] : [...p.objective.old, ...p.objective.fresh];
const flipped = (valid: readonly boolean[]) => valid.includes(true) && valid.includes(false);
const biasPct = (num: number, den: number) =>
  den === 0 ? "0/0" : `${String(num)}/${String(den)} (${((100 * num) / den).toFixed(1)}%)`;
const billedOf = (bills: readonly (number | null | undefined)[]): string => {
  const known = bills.filter(isNumber);
  return known.length === 0 ? NONE : known.reduce((s, b) => s + b, 0).toFixed(2);
};
const quantile = (values: readonly number[], share: number): number =>
  values.toSorted((a, b) => a - b)[Math.max(0, Math.ceil(share * values.length) - 1)] ?? 0;

function pairingOf(p: Paired, o: number, f: number): Paired {
  const obj = p.objective;
  return {
    task: p.task,
    old: p.old.slice(o, o + 1),
    fresh: p.fresh.slice(f, f + 1),
    ...keyIfDefined(
      "objective",
      obj && { ...obj, old: obj.old.slice(o, o + 1), fresh: obj.fresh.slice(f, f + 1) },
    ),
  };
}

function tieKind(p: Paired): TieKind | null {
  if (differenceOf(p) !== 0) {
    return null;
  }
  if (unsolved(p)) {
    return "both-invalid";
  }
  if (![...p.old, ...p.fresh].every(Boolean)) {
    return "cancelling";
  }
  const m = measuresOf(p);
  if (m.length === 0 || !m.every(isNumber)) {
    return "both-valid";
  }
  if (Math.max(...m) - Math.min(...m) <= EXACTLY) {
    return "exact-repeat";
  }
  return [...p.old.keys()].every((o) =>
    [...p.fresh.keys()].every((f) => differenceOf(pairingOf(p, o, f)) === 0),
  )
    ? "within-room"
    : "cancelling";
}

function repeatOf(p: Paired, side: "old" | "fresh"): string {
  const known = (p.objective?.[side] ?? []).filter(isNumber);
  if (known.length < 2 || known.length !== p[side].length) {
    return NONE;
  }
  return Math.max(...known) - Math.min(...known) <= EXACTLY
    ? "exact"
    : spreadApart(p, side)
      ? "apart"
      : "within";
}

function measureSpread(p: Paired): string {
  const known = measuresOf(p).filter(isNumber);
  if (known.length < 2) {
    return NONE;
  }
  const [low, high] = [Math.min(...known), Math.max(...known)];
  if (p.objective?.scale === "unit") {
    return (high - low).toFixed(3);
  }
  const larger = Math.max(Math.abs(low), Math.abs(high));
  return larger === 0 ? "0" : ((high - low) / larger).toFixed(3);
}

const endingOf = (s: Counted | undefined): string => {
  const e = s?.ending;
  if (e?.outcome === PASS) {
    return "wrong-pass";
  }
  const named = isString(e?.kind) ? e.kind : e?.outcome;
  return isString(named) ? named : NONE;
};

const originOf = (ctx: PairCtx, task: string): [string, string] => {
  const w = ctx.writers.get(task);
  return [w?.session ?? NOT_RECORDED, w?.family ?? NONE];
};
const placeOf = (ctx: PairCtx, part: string, task: string) => [
  ctx.session,
  ctx.read,
  part,
  task.slice(0, 8),
  ...originOf(ctx, task),
];

function againstNoise(ctx: PairCtx, p: Paired): "inside" | "level" | "outside" | "none" | null {
  if (ctx.noiseOmitted) return null;
  const [win, aa] = [differenceOf(p), ctx.aa.get(p.task)];
  if (win <= 0) {
    return null;
  }
  if (aa === undefined) {
    return "none";
  }
  const noise = Math.abs(differenceOf(aa));
  return win < noise ? "inside" : win === noise ? "level" : "outside";
}

function storedOf(data: JsonObject): Map<string, number> {
  const versions = strings(data.versions);
  const scores = scoresIn(asRecord(data.noise) ?? {});
  return scores.length === versions.length && scores.length > 0
    ? new Map(versions.map((v, i) => [v, scores[i] ?? 0]))
    : new Map<string, number>();
}

export function authorGapOf(rule: ObjectiveRule, best: number, measure: number): AuthorGap {
  const delta = objectiveScoreDelta(rule, measure, best);
  const scale = rule.scale === "unit" ? "unit" : "ratio";
  const value =
    scale === "unit"
      ? delta
      : best > 0 && measure > 0
        ? rule.direction === "lower"
          ? measure / best
          : best / measure
        : null;
  return { scale, value, atBest: delta >= 0, withinFloor: delta > -TIE_TOLERANCE };
}

export function formatGapCell({ scale, value }: Pick<SideGap, "scale" | "value">): string {
  if (value === null || scale === null) return NONE;
  if (scale === "ratio") return `${value.toFixed(2)}x`;
  if (value === 0) return "0.00";
  const mag = Math.abs(value);
  const sign = value > 0 ? "+" : "-";
  if (mag < 0.0005) return `${sign}<0.001`;
  if (mag < TIE_TOLERANCE) return `${sign}${String(Number(mag.toFixed(10)))}`;
  return `${sign}${mag.toFixed(2)}`;
}

export function formatMedianGap(gap: SideGap): string {
  const cell = formatGapCell(gap);
  return gap.value !== null && gap.medianCount < gap.read
    ? `${cell} (median from ${String(gap.medianCount)}/${String(gap.read)})`
    : cell;
}

export function formatSideGap(gap: SideGap): string {
  const left = gap.unread === 0 ? "" : `, ${String(gap.unread)} unread`;
  if (gap.read === 0) return `nothing read${left}`;
  const head =
    gap.scale === "unit" && gap.value !== null
      ? `${formatGapCell(gap)} vs best (+ better)`
      : gap.scale === "ratio" && gap.value !== null
        ? `${formatMedianGap(gap)} best (<=1 better)`
        : "no median gap";
  return `${head}, >=best ${String(gap.atBest)}/${String(gap.read)}, within ${String(TIE_TOLERANCE)} of best ${String(gap.withinFloor)}/${String(gap.read)}${left}`;
}

export function sideGap(
  pairs: readonly Paired[],
  side: "old" | "fresh",
  bests: ReadonlyMap<string, number>,
): SideGap {
  const gaps: AuthorGap[] = [];
  let unread = 0;
  for (const { task, objective } of pairs) {
    if (objective === undefined) continue;
    const measure = median(objective[side].filter(isNumber));
    if (measure === null) continue;
    const best = bests.get(task);
    if (best === undefined) unread += 1;
    else gaps.push(authorGapOf(objective, best, measure));
  }
  return summarizeGaps(gaps, unread);
}

export function summarizeGaps(gaps: readonly AuthorGap[], unread = 0): SideGap {
  const first = gaps[0]?.scale ?? null;
  const scale = gaps.every((gap) => gap.scale === first) ? first : null;
  const values = scale === null ? [] : gaps.map((gap) => gap.value).filter(isNumber);
  return {
    scale,
    value: median(values),
    medianCount: values.length,
    atBest: gaps.filter((gap) => gap.atBest).length,
    withinFloor: gaps.filter((gap) => gap.withinFloor).length,
    read: gaps.length,
    unread,
  };
}

function judgeBiasIndex(events: readonly LogEvent[]) {
  const log = indexOf(events);
  const pairs = log.of("referee.pair").flatMap((d) =>
    isNumber(d.judge) && isNumber(d.holistic) && isString(d.solve) && isString(d.old)
      ? [
          {
            comparison: asString(d.comparison),
            solve: d.solve,
            old: d.old,
            score: (d.judge + d.holistic) / 2,
            criteria: asRecord(d.criteria) ?? {},
            disagreed: Array.isArray(d.disagreed) ? d.disagreed.length : 0,
            swap: pairSwapStatus(d),
          },
        ]
      : [],
  );
  const solveById = new Map(log.solves.map((s) => [s.id, s]));
  const bytesBySolve = new Map(
    log
      .of("verdict")
      .flatMap((d) =>
        isString(d.solve) ? [[d.solve, manifestOf(d.files).reduce((s, e) => s + e.bytes, 0)] as const] : [],
      ),
  );
  return { pairs, solveById, bytesBySolve };
}

function judgeBiasLines(
  events: readonly LogEvent[],
  session?: string,
  pre?: ReturnType<typeof judgeBiasIndex>,
): string[] {
  const { pairs: allPairs, solveById, bytesBySolve } = pre ?? judgeBiasIndex(events);
  const pairs = session === undefined ? allPairs : allPairs.filter((d) => d.comparison === session);
  if (pairs.length === 0) {
    return [];
  }
  const [aa, cross] = [
    { longer: 0, decided: 0, gapLonger: 0, gapDecided: 0 },
    { longer: 0, decided: 0, gapLonger: 0, gapDecided: 0 },
  ];
  let [agreedCrit, totalCrit, fullAgree, swappedPairs, unanPairs] = [0, 0, 0, 0, 0];
  for (const d of pairs) {
    const [s1, s2] = [solveById.get(d.solve), solveById.get(d.old)];
    const target = s1 !== undefined && s2 !== undefined && s1.harness === s2.harness ? aa : cross;
    const keys = Object.keys(d.criteria);
    if (d.swap !== "skipped") {
      swappedPairs += 1;
      totalCrit += keys.length;
      agreedCrit += Math.max(0, keys.length - d.disagreed);
      if (d.swap === "consistent") fullAgree += 1;
    }
    const signs = keys.map((k) => Math.sign(Number(d.criteria[k] ?? 0))).filter((s) => s !== 0);
    if (signs.length > 0 && new Set(signs).size === 1) {
      unanPairs += 1;
    }
    const [b1, b2] = [bytesBySolve.get(d.solve) ?? 0, bytesBySolve.get(d.old) ?? 0];
    if (d.score === 0 || b1 === b2) {
      continue;
    }
    const longerWon = (d.score > 0 && b1 > b2) || (d.score < 0 && b2 > b1);
    target.decided += 1;
    if (longerWon) {
      target.longer += 1;
    }
    if (Math.abs(b1 - b2) / Math.max(b1, b2) > 0.1) {
      target.gapDecided += 1;
      if (longerWon) {
        target.gapLonger += 1;
      }
    }
  }
  const skipped = pairs.length - swappedPairs;
  const skippedPart = skipped === 0 ? "" : `, swap-skipped ${String(skipped)}/${String(pairs.length)}`;
  return [
    `${session === undefined ? "" : `== ${session} `}judge bias (${String(pairs.length)} referee.pair votes): A/A longer-wins ${biasPct(aa.longer, aa.decided)} (>10% gap ${biasPct(aa.gapLonger, aa.gapDecided)}); cross-arm longer-wins ${biasPct(cross.longer, cross.decided)} (>10% gap ${biasPct(cross.gapLonger, cross.gapDecided)})`,
    `  swap agreement: criteria ${biasPct(agreedCrit, totalCrit)}, full-pair ${biasPct(fullAgree, swappedPairs)}${skippedPart}, unanimous criteria ${biasPct(unanPairs, pairs.length)}`,
  ];
}

function judgeSummaryOf(
  events: readonly LogEvent[],
  session: string,
  bias: ReturnType<typeof judgeBiasIndex>,
): string[] {
  const ofSession = (kind: "referee.pair" | "referee.brief") =>
    eventsOf(events, kind).flatMap(({ event: { data } }) => (data.comparison === session ? [data] : []));
  const [pairs, briefs] = [ofSession("referee.pair"), ofSession("referee.brief")];
  if (pairs.length === 0 && briefs.length === 0) {
    return [];
  }
  const done = pairs.filter((d) => isNumber(d.judge) && isNumber(d.holistic));
  const swapped = done.filter((d) => pairSwapStatus(d) !== "skipped");
  const votes = swapped.reduce((s, d) => s + Object.keys(asRecord(d.criteria) ?? {}).length, 0);
  const disagreed = swapped.reduce((s, d) => s + (Array.isArray(d.disagreed) ? d.disagreed.length : 0), 0);
  const billed = [...pairs, ...briefs].reduce((s, d) => s + (isNumber(d.billed) ? d.billed : 0), 0);
  const extracts = pairs.map((d) => asRecord(d.extracts)).filter((e) => e !== null);
  const extSum = (k: string) => extracts.reduce((s, e) => s + (isNumber(e[k]) ? e[k] : 0), 0);
  const extPart =
    extracts.length === 0
      ? ""
      : `, extracts ${String(extSum("files"))} files (${String(extSum("empty"))} empty, ${String(extSum("faults"))} faults, ${String(extSum("truncated"))} truncated)`;
  return [
    `== ${session} judge: ${String(done.length)}/${String(pairs.length)} pairs (${String(pairs.length - done.length)} null), swap disagreements ${String(disagreed)}/${String(votes)} votes${extPart}, billed $${billed.toFixed(2)}`,
    ...judgeBiasLines(events, session, bias),
  ];
}

function pairSummaryLines(
  ctx: PairCtx,
  report: JsonObject,
  pairs: readonly Paired[],
  untallied: string,
  grain: Grain,
): string[] {
  const counts = { inside: 0, level: 0, outside: 0, none: 0 };
  for (const p of pairs) {
    const s = againstNoise(ctx, p);
    if (s !== null) {
      counts[s] += 1;
    }
  }
  const groupLine = (by: "writer" | "family") =>
    `== ${ctx.session} by ${by} (won-lost-tied of the new arm, summed diff, wins outside their task's A/A): ${[
      ...Map.groupBy(pairs, ({ task }) => originOf(ctx, task)[by === "writer" ? 0 : 1]),
    ]
      .toSorted(([, a], [, b]) => b.length - a.length)
      .map(([k, some]) => {
        const diffs = some.map(differenceOf);
        const cnt = (s: number) => String(diffs.filter((d) => Math.sign(d) === s).length);
        const net = diffs.reduce((a, b) => a + b, 0);
        const out = ctx.noiseOmitted
          ? "omitted"
          : `${String(some.filter((p) => againstNoise(ctx, p) === "outside").length)} outside`;
        const ret = some.filter(({ task }) => ctx.retained.has(task)).length;
        return `${k} ${cnt(1)}-${cnt(-1)}-${cnt(0)}, diff ${net > 0 ? "+" : ""}${String(net)}, ${out}${ret === 0 ? "" : `, ${String(ret)} retained`}`;
      })
      .join("; ")}`;
  const [largest = 0, ...rest] = pairs.map((p) => Math.abs(differenceOf(p))).toSorted((a, b) => b - a);
  const others = rest.reduce((a, b) => a + b, 0);
  const kinds = pairs.flatMap((p) => tieKind(p) ?? []);
  const rebuilt = pairs.flatMap(({ task }) => {
    const aa = ctx.aa.get(task);
    return aa === undefined ? [] : [Math.abs(differenceOf(aa))];
  });
  const differ = pairs.filter(({ task }) => {
    const [aa, st] = [ctx.aa.get(task), ctx.stored.get(task)];
    return aa !== undefined && st !== undefined && differenceOf(aa) !== st;
  }).length;
  const tied = pairs.filter((p) => differenceOf(p) === 0);
  const billed = (some: readonly Paired[]) => {
    const a = billedOf(
      some.flatMap((p) => [...(p.used?.old ?? []), ...(p.used?.fresh ?? [])].map((u) => u.billed)),
    );
    return a === NONE ? "none recorded" : `$${a}`;
  };
  const halves =
    pairs.length === 0 || pairs.some(({ old, fresh }) => old.length < 2 || fresh.length < 2)
      ? "solve halves: not split, fewer than two rollouts per arm"
      : `solve halves (descriptive only): first rollouts ${(() => {
          const t = testOf(
            pairs.map((p) => differenceOf(pairingOf(p, 0, 0))),
            ctx.method,
          );
          return `${String(t.wins)}-${String(t.losses)}-${String(t.ties)} p ${t.p.toFixed(4)}`;
        })()}, second rollouts ${(() => {
          const t = testOf(
            pairs.map((p) => differenceOf(pairingOf(p, 1, 1))),
            ctx.method,
          );
          return `${String(t.wins)}-${String(t.losses)}-${String(t.ties)} p ${t.p.toFixed(4)}`;
        })()}`;
  const retained = pairs.filter(({ task }) => ctx.retained.has(task)).length;
  const authorLine = pairs.some(({ objective }) => objective !== undefined)
    ? [
        `== ${ctx.session} vs author best: old ${formatSideGap(sideGap(pairs, "old", ctx.bests))}; new ${formatSideGap(sideGap(pairs, "fresh", ctx.bests))}`,
      ]
    : [];
  return [
    ...(ctx.noiseOmitted
      ? [
          `== ${ctx.session} wins of the new side against their own task's rebuilt A/A: omitted (judging omitted)`,
        ]
      : [
          `== ${ctx.session} wins of the new side against their own task's rebuilt A/A: inside ${String(counts.inside)}, level ${String(counts.level)}, outside ${String(counts.outside)}, no A/A ${String(counts.none)}`,
        ]),
    groupLine("writer"),
    groupLine("family"),
    ...authorLine,
    `== ${ctx.session} grain, naming no family: ${grain === null ? "no family tallies" : `the largest family holds ${String(grain.largest)} of ${String(grain.of)} tallied frontier tasks`}; ${rest.length > 0 && largest > others ? `one task's diff (${String(largest)} in size) exceeds the other ${String(rest.length)} together (${String(others)})` : "no task's diff exceeds the others together"}`,
    [
      `== ${ctx.session} ${ctx.read} ${isString(report.reading) ? report.reading : "unread"}: tallied ${String(pairs.length)} (frontier ${String(pairs.length - retained)}, retained ${String(retained)})${untallied}`,
      `ties ${String(tied.length)}: ${KINDS.map((k) => `${k} ${String(kinds.filter((x) => x === k).length)}`).join(", ")}`,
      ctx.noiseOmitted
        ? "A/A omitted (judging omitted)"
        : rebuilt.length === 0
          ? "A/A not rebuilt"
          : `A/A |difference| rebuilt median ${String(quantile(rebuilt, 0.5))}, p75 ${String(quantile(rebuilt, 0.75))}, p90 ${String(quantile(rebuilt, 0.9))}, max ${String(quantile(rebuilt, 1))} over ${String(rebuilt.length)}; stored ${ctx.stored.size === 0 ? NOT_RECORDED : `differs from rebuilt on ${String(differ)} of ${String(rebuilt.length)}`}`,
      halves,
      `billed ${billed(tied)} on tied tasks, ${billed(pairs.filter((p) => differenceOf(p) !== 0))} on untied`,
    ].join("; "),
  ];
}

function comparisonRows(
  events: readonly LogEvent[],
  start: JsonObject,
  report: ComparisonReport | undefined,
  shared: Pick<PairCtx, "writers" | "ran" | "byTask" | "bests"> & {
    readonly bias: ReturnType<typeof judgeBiasIndex>;
  },
  grain: Grain = null,
): string[] {
  const data = report?.data ?? start;
  const [old, fresh] = [isString(data.old) ? data.old : "", isString(data.fresh) ? data.fresh : ""];
  const byTaskMap = (ps: readonly Paired[]) => new Map(ps.map((p) => [p.task, p]));
  const ctx: PairCtx = {
    ...shared,
    session: isString(start.session) ? start.session : "",
    read: fresh === data.starter && old !== data.starter ? "starter" : "candidate",
    method: stepTestIn(start),
    retained: new Set(strings(start.retained)),
    stored: report === undefined ? new Map() : storedOf(report.data),
    aa: report === undefined ? new Map() : byTaskMap(pairsReported(events, report, "old")),
    noiseOmitted: asRecord(report?.data.noise)?.judging === "omitted",
    self: report === undefined ? new Map() : byTaskMap(pairsReported(events, report, "fresh")),
  };
  const unpairedRow = (part: string, task: string) => {
    const solves = ctx.byTask.get(`${ctx.session}\0${task}`) ?? [];
    const said = (h: string) =>
      solves
        .filter(({ under }) => under.harness === h)
        .map((s) => (passed(s) === true ? PASS : endingOf(s)))
        .join(",") || NONE;
    return [
      ...placeOf(ctx, part, task),
      said(old),
      said(fresh),
      ...Array.from({ length: 9 }, () => NONE),
      billedOf(solves.map(({ end }) => asNumber(end.billed))),
      NONE,
    ].join("\t");
  };
  const judged = judgeSummaryOf(events, ctx.session, shared.bias);
  if (report === undefined) {
    const rows = strings(start.tasks).map((t) => unpairedRow("open", t));
    return [
      ...rows,
      `== ${ctx.session} ${ctx.read} open: no report; ${String(rows.length)} tasks named at its start`,
      ...judged,
    ];
  }
  const pairs = pairsReported(events, report);
  const listed = new Map(APART.flatMap((part) => strings(report.data[part]).map((t) => [t, part] as const)));
  const tallied = new Set(pairs.map(({ task }) => task));
  const emptyNothing =
    report.data.scored === null && Array.isArray(report.data.versions) && report.data.versions.length === 0;
  const executed = new Set(
    emptyNothing
      ? ranUnder(events, solvesIn(events, events.length, ctx.session)).map(({ under }) => under.task)
      : executedTasks(start, report.data),
  );
  const unpaired = [...executed].filter((t) => !tallied.has(t) && !listed.has(t));
  const screened =
    report.data.screened === true
      ? strings(start.tasks).filter((t) => !executed.has(t) && !tallied.has(t) && !listed.has(t))
      : [];
  const untallied = [
    ...APART.map((p) => [p, [...listed.values()].filter((x) => x === p).length] as const),
    ["unpaired", unpaired.length] as const,
    ["screened", screened.length] as const,
  ]
    .flatMap(([part, n]) => (n === 0 ? [] : [`, ${part} ${String(n)}`]))
    .join("");
  const sideText = (p: Paired, w: "old" | "fresh") =>
    p[w].map((v, i) => (v ? PASS : endingOf(ctx.ran.get(p.solves?.[w][i] ?? "")))).join(",");
  return [
    ...pairs.map((p) => {
      const [reb, self, st] = [ctx.aa.get(p.task), ctx.self.get(p.task), ctx.stored.get(p.task)];
      return [
        ...placeOf(ctx, ctx.retained.has(p.task) ? "retained" : "frontier", p.task),
        sideText(p, "old"),
        sideText(p, "fresh"),
        String(differenceOf(p)),
        decidedBy(p) ?? NONE,
        ctx.noiseOmitted ? "omitted" : st === undefined ? NONE : String(st),
        ctx.noiseOmitted ? "omitted" : reb === undefined ? NONE : String(differenceOf(reb)),
        ctx.noiseOmitted ? "omitted" : self === undefined ? NONE : String(differenceOf(self)),
        `${flipped(p.old) ? "1" : "0"}/${flipped(p.fresh) ? "1" : "0"}`,
        `${repeatOf(p, "old")}/${repeatOf(p, "fresh")}`,
        measureSpread(p),
        `${formatGapCell(sideGap([p], "old", ctx.bests))}/${formatGapCell(sideGap([p], "fresh", ctx.bests))}`,
        billedOf([...(p.used?.old ?? []), ...(p.used?.fresh ?? [])].map(({ billed }) => billed)),
        tieKind(p) ?? NONE,
      ].join("\t");
    }),
    ...[...listed].map(([t, part]) => unpairedRow(part, t)),
    ...unpaired.map((t) => unpairedRow("unpaired", t)),
    ...screened.map((t) => unpairedRow("screened", t)),
    ...pairSummaryLines(ctx, report.data, pairs, untallied, grain),
    ...judged,
  ];
}

export function pairRows(events: readonly LogEvent[]): string[] {
  const reports = new Map(lastReports(events).map((r) => [r.session, r]));
  const starts = new Map(
    eventsOf(events, "comparison.started").flatMap(({ event: { data } }) =>
      isString(data.session) ? [[data.session, data] as const] : [],
    ),
  );
  const writers = new Map(
    proposalsOf(events).map(({ version, session, family }) => [
      version,
      { session: session ?? OPENING, family: family ?? NONE },
    ]),
  );
  const testSolves = ended(ranUnder(events)).filter((s) => s.under.side === "test");
  const shared = {
    writers,
    ran: new Map(testSolves.map((s) => [s.id, s] as const)),
    byTask: Map.groupBy(
      testSolves,
      ({ start, under }) => `${isString(start.comparison) ? start.comparison : ""}\0${under.task}`,
    ),
    bests: poolOf(events).bests,
    bias: judgeBiasIndex(events),
  };
  const grains = new Map(
    campaignOf(events).steps.flatMap((s) => (s.step === "comparison" ? [[s.id, s.grain]] : [])),
  );
  const unaligned = [...reports.values()].filter(
    ({ data }) => asRecord(data.noise) !== null && storedOf(data).size === 0,
  ).length;
  return [
    `pairs: one row per task each comparison named, by its last report; diff, aa_stored, aa_rebuilt and new_self in thousandths, new side over reference${unaligned === 0 ? "" : `; the stored A/A of ${String(unaligned)} reports is not recorded by task`}`,
    HEAD,
    ...[...starts].flatMap(([session, start]) =>
      comparisonRows(events, start, reports.get(session), shared, grains.get(session)),
    ),
  ];
}

const talliedScores = (scores: readonly number[], method: StepTest): string => {
  const { wins, losses, ties, p } = testOf(scores, method);
  return `${String(wins)}-${String(losses)}-${String(ties)} p ${formatPValue(p)}`;
};

function repeatLine(pairs: readonly Paired[], verdicts: ReadonlyMap<string, Judged>): string | null {
  const box = () => ({ same: 0, of: 0, exact: 0, near: 0, measured: 0 });
  const [fresh, old] = [box(), box()];
  let [acrossSame, acrossOf] = [0, 0];
  const tick = (into: ReturnType<typeof box>, p: Paired, side: "old" | "fresh") => {
    const held = (p.solves?.[side] ?? []).flatMap((s) => {
      const a = verdicts.get(s)?.answer;
      return a === undefined ? [] : [hashJsonValue(a)];
    });
    const digests =
      held.length >= 2 && held.length === p[side].length && p[side].every(Boolean) ? held : null;
    if (digests !== null) {
      into.of += 1;
      if (new Set(digests).size === 1) {
        into.same += 1;
      }
    }
    const m = p.objective?.[side].filter(isNumber) ?? [];
    if (m.length >= 2 && m.length === p[side].length) {
      into.measured += 1;
      if (Math.max(...m) - Math.min(...m) <= EXACTLY) {
        into.exact += 1;
      }
      if (!spreadApart(p, side)) {
        into.near += 1;
      }
    }
    return digests;
  };
  for (const p of pairs) {
    const [n, o] = [tick(fresh, p, "fresh"), tick(old, p, "old")];
    if (n !== null && o !== null) {
      acrossOf += 1;
      if (new Set([...n, ...o]).size === 1) {
        acrossSame += 1;
      }
    }
  }
  if (fresh.of === 0 && old.of === 0 && fresh.measured === 0 && old.measured === 0) {
    return null;
  }
  const obj =
    fresh.measured === 0 && old.measured === 0
      ? ""
      : `; objective exact/near new ${String(fresh.exact)}/${String(fresh.near)} of ${String(fresh.measured)}, ref ${String(old.exact)}/${String(old.near)} of ${String(old.measured)}`;
  return `repeat: identical answer new ${String(fresh.same)}/${String(fresh.of)}, ref ${String(old.same)}/${String(old.of)}, across ${String(acrossSame)}/${String(acrossOf)}${obj}`;
}

function reportedScoreLines(
  events: readonly LogEvent[],
  report: ComparisonReport,
  ctx: {
    readonly family: ReadonlyMap<string, string | null>;
    readonly verdicts: ReadonlyMap<string, Judged>;
    readonly reports: readonly ComparisonReport[];
    readonly starts: ReturnType<typeof eventsOf>;
    readonly taskEvents: ReturnType<typeof eventsOf>;
  },
): string[] {
  const { data, session, index } = report;
  const level = isNumber(data.level) ? data.level : SCORE_LEVEL;
  const head = `${session}: ${isString(data.reading) ? data.reading : NOT_RECORDED}, level ${String(level)}${isNumber(data.level) ? "" : " (not recorded; the default)"}`;
  const { differences, of } = testedOf(data);
  const start = ctx.starts.findLast(({ index: at, event }) => at < index && event.data.session === session);
  const cut = start?.index ?? index;
  const method = stepTestIn(start?.event.data);
  if (data.scored === null || differences.length === 0) {
    return [
      head,
      `  recorded: ${formatTestSummary(data.scored, method)}; no task scores recorded, so no recount`,
    ];
  }
  const pairs = pairsReported(events, report);
  const byTask = new Map(pairs.map((p) => [p.task, p]));
  const [tested, recorded]: [Paired[], number[]] = [[], []];
  let unmatched = 0;
  for (const [i, d] of differences.entries()) {
    const p = of[i] === undefined ? undefined : byTask.get(of[i] ?? "");
    if (p === undefined) {
      unmatched += 1;
    } else {
      tested.push(p);
      recorded.push(d);
    }
  }
  const halves = pairsReported(events, report, "old");
  const noiseRec = asRecord(data.noise);
  const noiseOmitted = noiseRec?.judging === "omitted";
  const noise = noiseRec?.differences;
  const noted = Array.isArray(noise) ? noise.filter(isNumber) : [];
  const aaSummary = noiseOmitted ? "judging omitted; code-only" : formatTestSummary(data.noise, method);
  const step = isSignificant(recorded, level, method);
  const repeat = repeatLine(pairs, ctx.verdicts);
  const beatsAll = (p: Paired) =>
    p.fresh.every((fv, f) =>
      p.old.every((ov, o) =>
        fv === ov
          ? fv &&
            p.objective !== undefined &&
            objectiveScoreDelta(p.objective, p.objective.fresh[f], p.objective.old[o]) >= TIE_TOLERANCE
          : fv,
      ),
    );
  const practised = releasedFamiliesOf(
    ctx.taskEvents.flatMap(({ index: at, event }) => (at < cut ? [event] : [])),
  );
  const before = new Set(ctx.reports.filter((r) => r.index < index).flatMap(({ data: d }) => testedOf(d).of));
  const split = (keep: (t: string) => boolean) => {
    const [kin, none] = [true, false].map((w) =>
      recorded.filter((_, i) => {
        const t = tested[i]?.task ?? "";
        const fam = ctx.family.get(t) ?? null;
        return keep(t) && (fam !== null && practised.has(fam)) === w;
      }),
    );
    return `a task of the family was practice before the start ${talliedScores(kin ?? [], method)}; none was ${talliedScores(none ?? [], method)}`;
  };
  const wins = recorded.flatMap((s, i) => (s > 0 ? [i] : []));
  const ps = wins.map(
    (i) =>
      testOf(
        recorded.filter((_, j) => j !== i),
        method,
      ).p,
  );
  const spare = spareOf(recorded, level, method);
  return [
    `${head} · validity ${talliedScores(
      tested.map((p) => wholePoints(pointsOf(p).validity)),
      method,
    )} · objective ${talliedScores(
      tested.map((p) => wholePoints(pointsOf(p).objective)),
      method,
    )} · A/A ${aaSummary}${step ? `; spare ${String(spare)} wins` : ""}`,
    `  recorded: ${talliedScores(differences, method)} over ${String(differences.length)} tested tasks; the report's A/A ${aaSummary}`,
    `  recount: ${String(tested.filter((p, i) => differenceOf(p) !== recorded[i]).length)} of ${String(tested.length)} tasks matched by task (${String(unmatched)} unmatched) score otherwise in this tree than the report recorded; the recorded tally and the step lines read the record, the tallies by measure read the recount`,
    `  ${noiseOmitted ? "the report's A/A omitted judging (code-only; excluded from A/A comparison)" : noted.length === halves.length ? `${String(halves.filter((p, i) => differenceOf(p) !== noted[i]).length)} of ${String(halves.length)} A/A scores differ from the report's, by position (its A/A names no task; a report written before the mirrored split ran on from task to task split otherwise, pairsReported)` : `the report's A/A holds ${String(noted.length)} scores and this tree's halves ${String(halves.length)}`}`,
    ...MEASURES.map(
      ([name, m]) =>
        `  ${name}: ${talliedScores(tested.map(m), method)}; A/A halves ${noiseOmitted ? "judging omitted" : halves.length === 0 ? NOT_RECORDED : talliedScores(halves.map(m), method)}`,
    ),
    ...(repeat === null ? [] : [`  ${repeat}`]),
    `  every new solve beat every reference solve: ${String(tested.filter(beatsAll).length)} of ${String(tested.length)} tasks`,
    `  by practice: ${split(() => true)}`,
    `  first tested here, ${String(tested.filter(({ task }) => !before.has(task)).length)} of ${String(tested.length)} tasks: ${split((t) => !before.has(t))}`,
    ...(step
      ? [
          `  without each win: ${wins.length === 0 ? "no win to remove" : `p from ${formatPValue(Math.min(...ps))} to ${formatPValue(Math.max(...ps))}; ${String(ps.filter((p) => p > level).length)} of ${String(wins.length)} single removals lose the step`}`,
          `  wins to spare, largest first (spareOf): ${String(spare)}; the step is lost once the ${String(Math.min(spare + 1, wins.length))} largest are removed`,
        ]
      : []),
  ];
}

export function scoreRows(events: readonly LogEvent[]): string[] {
  const allReports = lastReports(events);
  const reports = new Map(allReports.map((r) => [r.session, r]));
  const sessions = [...new Set([...startedComparisons(events), ...reports.keys()])];
  if (sessions.length === 0) {
    return ["scores: no comparison on record"];
  }
  const ctx = {
    family: familiesOf(events),
    verdicts: verdictsOf(events),
    reports: allReports,
    starts: eventsOf(events, "comparison.started"),
    taskEvents: eventsOf(events, ["task.proposed", "task.gate", "task.state"]),
  };
  let solves: ReturnType<typeof solvesIn> | undefined;
  return [
    "scores (lane 5): each comparison's task scores recounted by this tree's differenceOf, measure splits, A/A halves, answer/objective repetition, practised-family split, judge length/swap bias, and step sensitivity.",
    ...sessions.flatMap((session) => {
      const report = reports.get(session);
      if (report === undefined || asRecord(report.data) === null) {
        solves ??= solvesIn(events);
        const begun = solves.filter(({ start }) => start.comparison === session);
        return [
          `${session}: report absent (cut short or still open); nothing is recounted`,
          `  solves begun ${String(begun.length)}, ended ${String(begun.filter(({ finished }) => finished !== null).length)}`,
        ];
      }
      return reportedScoreLines(events, report, ctx);
    }),
    ...judgeBiasLines(events),
  ];
}
