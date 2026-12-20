#!/usr/bin/env bun
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { formatOf, MISSING, printed } from "#skills/main/print.ts";
import { loadRuns, type Promotion, type Run, rungsOf } from "#skills/main/runs.ts";
import { falseSteps as againstBar, type Shift, shiftOf } from "#skills/main/stats.ts";
import { DAY_MS } from "#src/meta/clock.ts";
import { existsSync } from "#src/meta/filesystem.ts";
import { join } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { median } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import {
  armFaults,
  type BenchRecord,
  formatCriteria,
  isCut,
  isScoredBenchOutcome,
  readJudgedStoreSnapshot,
  type SolverTier,
  uniformRuntime,
} from "#tools/runs/bench-store.ts";

export interface Score
  extends Pick<
    BenchRecord,
    | "arm"
    | "harness"
    | "task"
    | "runtime"
    | "tier"
    | "points"
    | "total"
    | "criteria"
    | "solveUsd"
    | "delivered"
  > {
  readonly scored?: boolean;
  readonly valid?: boolean;
  readonly of: string | null;
  readonly cut: boolean;
}

const OUTSIDE_HEAD = [
  "arm",
  "runtime",
  "pack",
  "promotion",
  "promoted on",
  "confirmed by the starter",
  "tasks",
  "points",
  "criteria",
  "solve USD",
  "baseline",
  "baseline, lowest to highest",
  "against baseline",
];
const VERDICTS = ["above", "inside", "below"] as const;
type Verdict = (typeof VERDICTS)[number];
const confirmedWord = (confirmed: boolean | null): string =>
  confirmed === null ? "not read" : confirmed ? "confirmed" : "not confirmed";

export function scoresOf(store: string, only: readonly string[] | null = null): Score[] {
  const root = join(store, "judged");
  if (!existsSync(root)) throw new Error(`${root} is not there: --bench takes a score store`);
  const snap = readJudgedStoreSnapshot(store);
  const armValid = new Map(
    [...snap.byArm].map(([arm, own]) => [arm, armFaults(store, arm, own, snap, { role: arm }).length === 0]),
  );
  const all: Score[] = snap.records.map((r) => ({
    ...r,
    scored: isScoredBenchOutcome(r),
    valid: armValid.get(r.arm) === true,
    of: r.tier === "builtSolver" ? r.campaign : null,
    cut: isCut(r),
  }));
  if (only === null) return all;
  const absent = only.filter((task) => all.every((score) => score.task !== task));
  if (absent.length > 0) throw new Error(`no judged rollout on ${absent.join(", ")}`);
  return all.filter(({ task }) => only.includes(task));
}

const campaignsOf = (scores: readonly Score[]): string[] => [
  ...new Set(scores.flatMap(({ tier, of }) => (tier !== "builtSolver" || of === null ? [] : [of]))),
];

const summed = (scores: readonly Score[]) => scores.reduce((sum, { points }) => sum + points, 0);

function againstBaseline(arm: string, own: readonly Score[], baselines: readonly Score[]) {
  const [runtime, tasks, points] = [uniformRuntime(own), new Set(own.map(({ task }) => task)), summed(own)];
  const [total, cut] = [own.reduce((s, r) => s + r.total, 0), own.filter((r) => r.cut).length];
  const empty = {
    tier: null,
    tasks: own.length,
    points,
    total,
    low: 0,
    high: 0,
    rollouts: 0,
    verdict: null,
    cut,
  };
  if (runtime === null) return empty;
  const sameRuntime = [...Map.groupBy(baselines, ({ arm: name }) => name).values()].flatMap((rollout) =>
    uniformRuntime(rollout) === runtime &&
    rollout.every((s) => (s.scored ?? s.delivered) && s.valid !== false)
      ? rollout
      : [],
  );
  const byArm = Map.groupBy(sameRuntime, ({ arm: name }) => name);
  const tierOrder: readonly SolverTier[] =
    !byArm.has(`base-${arm}`) && byArm.has(`starter-${arm}`)
      ? ["baseStarter", "bareSolver"]
      : ["bareSolver", "baseStarter"];
  for (const tier of tierOrder) {
    const sums = [
      ...Map.groupBy(
        sameRuntime.filter((s) => s.tier === tier),
        ({ arm: name }) => name,
      ).values(),
    ].flatMap((rollout) => {
      const held = rollout.filter(({ task }) => tasks.has(task));
      return held.length === own.length ? [summed(held)] : [];
    });
    if (sums.length === 0) continue;
    const [low, high] = [Math.min(...sums), Math.max(...sums)];
    const verdict: Verdict = points > high ? "above" : points < low ? "below" : "inside";
    return { tier, tasks: own.length, points, total, low, high, rollouts: sums.length, verdict, cut };
  }
  return empty;
}

export function outsideLines(scores: readonly Score[], runs: readonly Run[], format: "md" | "tsv"): string[] {
  const baselines = scores.filter(({ tier }) => tier !== "builtSolver");
  const arms = Map.groupBy(
    scores.filter(({ tier }) => tier === "builtSolver"),
    ({ arm }) => arm,
  );
  const joined: { confirmed: boolean | null; verdict: Verdict }[] = [];
  const rows = [...arms].map(([arm, own]) => {
    const [first] = own;
    const promotes = ({ harness }: Promotion) => harness === first?.harness;
    const run =
      runs.find(({ promotions }) => promotions.some(promotes)) ?? runs.find(({ name }) => name === first?.of);
    const promotion = run?.promotions.find(promotes);
    const read = againstBaseline(arm, own, baselines);
    if (promotion !== undefined && read.verdict !== null)
      joined.push({ confirmed: promotion.confirmed, verdict: read.verdict });
    const criteria = formatCriteria(own.map((s) => s.criteria));
    const solveUsd = own.reduce((s, r) => s + r.solveUsd, 0).toFixed(2);
    const spread = read.rollouts === 1 && read.tier !== null ? `, one ${read.tier} rollout` : "";
    return [
      arm,
      first?.runtime ?? MISSING,
      run?.pack ?? MISSING,
      promotion === undefined || run === undefined
        ? "no recorded promotion"
        : `${String(promotion.nth)} of ${String(run.promotions.length)}`,
      promotion?.tally ?? MISSING,
      promotion === undefined ? MISSING : confirmedWord(promotion.confirmed),
      `${String(read.tasks)}${read.cut > 0 ? ` (${String(read.cut)} cut)` : ""}`,
      `${String(read.points)}/${String(read.total)}`,
      criteria === "?/?" ? MISSING : criteria,
      solveUsd,
      read.tier ?? MISSING,
      read.verdict === null ? MISSING : `${String(read.low)} to ${String(read.high)}`,
      read.verdict === null ? MISSING : `${read.verdict}${spread}`,
    ];
  });
  if (format === "tsv") return [printed(OUTSIDE_HEAD, rows, format)];
  const counted = (confirmed: boolean | null) => {
    const own = joined.filter((each) => each.confirmed === confirmed);
    const by = VERDICTS.map((v) => `${String(own.filter((e) => e.verdict === v).length)} ${v}`);
    return `${confirmedWord(confirmed)} ${String(own.length)} (${by.join(", ")})`;
  };
  const agree = joined.filter(
    ({ confirmed, verdict }) => (confirmed === true) === (verdict === "above"),
  ).length;
  return [
    "## Outside: the promotions a bench has scored",
    "",
    printed(OUTSIDE_HEAD, rows, format),
    "",
    `Arms that name a promotion ${String(joined.length)}, by what the starter read of it: ${[true, false, null].map(counted).join("; ")}.`,
    `The two readings agree on ${String(agree)} of ${String(joined.length)}: a promotion the starter confirmed that scores above the baseline spread, or one it did not that does not.`,
    "An arm is read on its tasks strictly against same-runtime delivered baseline rollouts of one solver tier (bareSolver or baseStarter) that hold them all; inside that spread is no reading, and one rollout a task reads a direction only. A deficit is a difference in conditions first (what the export carries and tells the solver, the interpreter, the day) and the harness only once those are equal.",
    "A campaign climbs on its own comparisons alone: promotions that come faster while these rows stay inside or below the baseline spread are fitted to those comparisons. A bench score promotes nothing, and no seat, prompt, check or query reads this table.",
  ];
}

const USAGE = `usage:
  bun --env-file=.env.runs .claude/skills/promotion-tuner/scripts/trend.ts
    [--window <days>] [--back <n>] [--until <date>] [--pack <pack>]... [--any-setting]
    [--has <text>]... [--holds <commit>]... [--bench <store> [--bench-tasks <list>]]
    [--format md|tsv] [--runs <dir>]

--window       the days a window spans, 7 by default; a run is placed by the day it opened
--back         how many earlier windows the newest is read against, 2 by default
--until        where the newest window ends and every log is read to, now by default; a date
               repeats a reading
--pack         these packs only (repeatable); every pack the newest window holds by default
--any-setting  keep earlier runs under settings the newest window does not hold
--has, --holds only runs whose every launch ran with code that holds this text or commit (repeatable)
--bench        a score store, absolute: adds the outside scores of the promoted harnesses in it
--bench-tasks  the tasks, comma-separated, the outside scores are read on: one part of a read alone
--format       md (default) or tsv
--runs         the campaigns under this folder only, read without the hosts' registry or an env file`;
const OPTIONS = {
  window: "int",
  back: "int",
  until: "time",
  pack: "list",
  "any-setting": "flag",
  has: "list",
  holds: "list",
  bench: "abs",
  "bench-tasks": "text",
  format: "text",
  runs: "abs",
} as const;
const LEVEL = 0.05;
const FLOOR = 6;
const ALL = "all packs";
const MIXED = "no single direction";
const READINGS = new Map([
  [
    "apart faster",
    "promotions came faster while fewer held, the shape of a climb fitted to its own comparisons",
  ],
  ["apart slower", "promotions came slower and more of them held"],
  ["together faster", "promotions came faster and more of them held"],
  ["together slower", "promotions came slower and fewer held"],
]);

export interface Measure {
  readonly factor: "supply" | "climb" | "holding" | "honesty" | "economy";
  readonly name: string;
  readonly better: "higher" | "lower";
  readonly of: (runs: readonly Run[]) => number | null;
  readonly counts: (runs: readonly Run[]) => string;
}

interface Window {
  readonly back: number;
  readonly from: number;
  readonly to: number;
  readonly runs: readonly Run[];
}

interface Change {
  readonly relative: number | null;
  readonly shift: Shift;
  readonly verdict:
    | "too few runs"
    | "within inter-run variance"
    | "moved, better"
    | "moved, worse"
    | "no value";
}

type Each = (run: Run) => number;

const total = (runs: readonly Run[], each: Each) => runs.reduce((sum, run) => sum + each(run), 0);
const promoted: Each = (run) => run.promotions.length;
const one: Each = () => 1;

function rate(factor: Measure["factor"], name: string, part: Each, whole: Each, per = 1): Measure {
  return {
    factor,
    name,
    better: "higher",
    of: (runs) => {
      const denom = total(runs, whole);
      return denom === 0 ? null : (per * total(runs, part)) / denom;
    },
    counts: (runs) => `${total(runs, part).toFixed(0)}/${total(runs, whole).toFixed(0)}`,
  };
}

function middle(factor: Measure["factor"], name: string, values: (run: Run) => readonly number[]): Measure {
  return {
    factor,
    name,
    better: "lower",
    of: (runs) => median(runs.flatMap(values)),
    counts: (runs) => `n ${String(runs.flatMap(values).length)}`,
  };
}

const lower = (measure: Measure): Measure => ({ ...measure, better: "lower" });

function falseSteps(name: string, part: Each, whole: Each): Measure {
  const measure = lower(rate("honesty", name, part, whole));
  const levels = (runs: readonly Run[]) => [...new Set(runs.flatMap(({ aaLevels }) => aaLevels))];
  return { ...measure, counts: (runs) => againstBar(total(runs, part), total(runs, whole), levels(runs)) };
}

export const MEASURES = {
  reported: rate(
    "supply",
    "runs that reported a comparison",
    (run) => (run.firstReported === null ? 0 : 1),
    one,
  ),
  firstReport: middle("supply", "hours to the first report", (run) =>
    run.firstReported === null ? [] : [run.firstReported],
  ),
  firstAdmissible: middle("supply", "hours until a first comparison is admissible", (run) =>
    run.firstAdmissible === null ? [] : [run.firstAdmissible],
  ),
  heldOff: middle("supply", "hours from then until it began", (run) =>
    run.firstAdmissible === null || run.firstCompared === null
      ? []
      : [run.firstCompared - run.firstAdmissible],
  ),
  room: rate(
    "supply",
    "room on validity, of scored tasks",
    (run) => run.room,
    (run) => run.scored,
  ),
  firstPromotion: middle("climb", "hours to the first promotion", (run) =>
    run.promotions.slice(0, 1).map((first) => first.elapsed),
  ),
  byHorizon: rate("climb", "runs promoted by the horizon", (run) => Math.min(promoted(run), 1), one),
  speed: rate("climb", "promotions per 100 active hours", promoted, (run) => run.active, 100),
  perComparison: rate("climb", "promotions per comparison", promoted, (run) => run.compared),
  rung: middle("climb", "hours per rung", (run) => rungsOf(run).map((rung) => rung.epochElapsed)),
  confirmed: rate(
    "holding",
    "promotions the starter confirmed, of those it read",
    (run) => run.confirmed,
    (run) => run.reads,
  ),
  after: rate(
    "holding",
    "tasks written after a promotion, won of won and lost",
    (run) => run.after.wins,
    (run) => run.after.wins + run.after.losses,
  ),
  onValidity: rate(
    "holding",
    "steps won on validity, of steps",
    (run) => run.onValidity,
    (run) => run.stepped,
  ),
  aa: falseSteps(
    "A/A false steps, of powered A/As",
    (run) => run.aaSteps,
    (run) => run.controls,
  ),
  aaValidity: falseSteps(
    "A/A false steps where reference validity varied",
    (run) => run.aaValiditySteps,
    (run) => run.aaValidityControls,
  ),
  aaObjective: falseSteps(
    "A/A false steps on objective alone",
    (run) => run.aaObjectiveSteps,
    (run) => run.aaObjectiveControls,
  ),
  rungDollars: middle("economy", "dollars per rung", (run) => rungsOf(run).map((rung) => rung.dollars)),
  perPromotion: lower(rate("economy", "dollars per promotion", (run) => run.dollars, promoted)),
  repriced: lower(
    rate(
      "economy",
      "repriced dollars per promotion",
      (run) => run.repriced ?? 0,
      (run) => (run.repriced === null ? 0 : promoted(run)),
    ),
  ),
  perConfirmed: lower(
    rate(
      "economy",
      "dollars per confirmed promotion",
      (run) => run.dollars,
      (run) => run.confirmed,
    ),
  ),
} satisfies Record<string, Measure>;
const LISTED: readonly Measure[] = Object.values(MEASURES);

export function windowsOf(runs: readonly Run[], until: number, days: number, back: number): Window[] {
  return Array.from({ length: back + 1 }, (_, nth) => {
    const [from, to] = [until - (nth + 1) * days * DAY_MS, until - nth * days * DAY_MS];
    return { back: nth, from, to, runs: runs.filter(({ launched }) => launched >= from && launched < to) };
  });
}

export function comparable(windows: readonly Window[]) {
  const held = new Set(windows[0]?.runs.map(({ setting }) => setting));
  return keptOf(windows, ({ setting }) => held.has(setting));
}

function keptOf(windows: readonly Window[], keep: (run: Run) => boolean) {
  const kept = windows.map((window) => ({ ...window, runs: window.runs.filter(keep) }));
  const size = (each: readonly Window[]) => each.reduce((sum, { runs }) => sum + runs.length, 0);
  return { windows: kept, left: size(windows) - size(kept) };
}

const cutShort = (run: Run) => run.live || run.ending === "no ending" || run.ending === "operator";

function atHorizon(windows: readonly Window[], at: (run: Run, hours: number) => Run) {
  const ages = (windows[0]?.runs ?? []).flatMap((run) =>
    cutShort(run) && run.elapsed >= FLOOR ? [run.elapsed] : [],
  );
  const hours = Math.min(...ages);
  const { windows: kept, left } = keptOf(
    windows,
    (run) => !cutShort(run) || run.elapsed >= (Number.isFinite(hours) ? hours : FLOOR),
  );
  const read = Number.isFinite(hours)
    ? `Read at ${hours.toFixed(1)} hours from each run's first event, the least a newest run cut short has lasted past ${String(FLOOR)} h`
    : `No newest run was cut short past ${String(FLOOR)} h, so each run is read whole`;
  return {
    windows: kept.map((window) => ({ ...window, runs: window.runs.map((run) => at(run, hours)) })),
    line: `${read}; ${plural(left, "run")} cut short sooner ${left === 1 ? "is" : "are"} left out.`,
  };
}

export function changeOf(measure: Measure, then: readonly Run[], now: readonly Run[]): Change {
  const [before, after] = [measure.of(then), measure.of(now)];
  const shift = shiftOf(then, now, measure.of);
  const relative = before === null || after === null || before === 0 ? null : after / before - 1;
  if (shift.p === null || before === null || after === null) return { relative, shift, verdict: "no value" };
  if ((shift.least ?? 1) > LEVEL) return { relative, shift, verdict: "too few runs" };
  if (shift.p > LEVEL) return { relative, shift, verdict: "within inter-run variance" };
  const up = after > before;
  return {
    relative,
    shift,
    verdict: up === (measure.better === "higher") ? "moved, better" : "moved, worse",
  };
}

export function valued(measure: Measure, runs: readonly Run[]): string {
  const value = measure.of(runs);
  if (value === null) return MISSING;
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} (${measure.counts(runs)})`;
}

function changed({ relative, shift, verdict }: Change): string {
  if (verdict === "no value") return MISSING;
  const moved =
    relative === null ? "" : `${relative >= 0 ? "+" : "-"}${Math.abs(100 * relative).toFixed(0)}%, `;
  const untested = shift.p === null || verdict === "too few runs";
  const chance = untested ? "" : shift.p < 0.001 ? "p < 0.001, " : `p ${shift.p.toFixed(3)}, `;
  return `${moved}${chance}${verdict}`;
}
const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const labelOf = ({ back }: Window) => (back === 0 ? "now" : `${String(back)} back`);

function pooledLine(window: Window): string {
  const distinct = (key: "release" | "setting") => [...new Set(window.runs.map((run) => run[key]))];
  const opened = `${labelOf(window)}: opened ${day(window.from)} to ${day(window.to - 1)}`;
  if (window.runs.length === 0) return `${opened}, no run`;
  return `${opened}, ${plural(window.runs.length, "run")}, ${plural(distinct("setting").length, "setting")}, ${distinct("release").join(", ")}`;
}

function guardOf(then: readonly Run[], now: readonly Run[], byMeasure: ReadonlyMap<Measure, Change>): string {
  const read = [MEASURES.speed, MEASURES.confirmed, MEASURES.after].flatMap((measure) => {
    const change = byMeasure.get(measure);
    return change === undefined ? [] : [{ measure, change }];
  });
  const [speed, ...held] = read.map(({ change }) => change);
  if (
    speed === undefined ||
    speed.verdict === "no value" ||
    held.every(({ verdict }) => verdict === "no value")
  ) {
    return "not read: a window holds no promotion the starter read, or no active hour.";
  }
  const faster = Math.sign(speed.relative ?? 0);
  const signs = held.map(({ relative }) => Math.sign(relative ?? 0)).filter((sign) => sign !== 0);
  const holding = signs.every((sign) => sign === signs[0]) ? (signs[0] ?? 0) : 0;
  const pattern = faster === 0 || holding === 0 ? MIXED : faster === holding ? "together" : "apart";
  const reading =
    READINGS.get(`${pattern} ${faster > 0 ? "faster" : "slower"}`) ??
    "speed did not move, or the two holding counts moved opposite ways";
  const past = read.some(({ change }) => change.verdict.startsWith("moved"));
  const told = read.map(
    ({ measure, change }) =>
      `${measure.name} ${valued(measure, now)} against ${valued(measure, then)} (${changed(change)})`,
  );
  return `${pattern}: ${reading}${past ? "" : "; none of the three moved past the spread between runs, so the pattern is a lead only"}. ${told.join("; ")}.`;
}

function packLines(
  pack: string,
  read: { windows: readonly Window[]; left: number; line: string },
  format: "md" | "tsv",
) {
  const { windows, left } = read;
  const [now, ...before] = windows;
  if (now === undefined) return { lines: [], tested: 0, moved: 0 };
  const earlier = before.filter(({ runs }) => runs.length > 0);
  const changes = LISTED.map((measure) => earlier.map((then) => changeOf(measure, then.runs, now.runs)));
  const named = format === "tsv" ? [pack] : [];
  const rows = LISTED.map((measure, at) => [
    ...named,
    measure.factor,
    measure.name,
    ...[now, ...earlier].map((window) => valued(measure, window.runs)),
    ...(changes[at] ?? []).map(changed),
  ]);
  const head = [
    ...named.map(() => "pack"),
    "factor",
    "measure",
    ...[now, ...earlier].map(labelOf),
    ...earlier.map((then) => `current vs ${labelOf(then)}`),
  ];
  const verdicts = changes.flat().map(({ verdict }) => verdict);
  const moved = verdicts.filter((verdict) => verdict.startsWith("moved")).length;
  const counts = {
    tested: moved + verdicts.filter((verdict) => verdict === "within inter-run variance").length,
    moved,
  };
  if (format === "tsv") return { lines: [printed(head, rows, format)], ...counts };
  const minors = (window: Window) =>
    new Set(window.runs.flatMap(({ release }) => /v\d+\.\d+/u.exec(release)?.[0] ?? []));
  const notes = [
    read.line,
    left > 0 && `Left out: ${String(left)} earlier runs under settings the newest window does not hold.`,
    "Honesty here counts the windows' runs to the horizon above; the honesty bar pools whole runs by release (`table.ts --rows releases`).",
    pack === ALL &&
      "Every pack and setting is pooled here, so a difference can be the mix of packs alone: read each pack's block first.",
    earlier.length === 0 && "No earlier window holds a run to read the newest against.",
    ...earlier.map(
      (then) =>
        minors(then).symmetricDifference(minors(now)).size > 0 &&
        `Now against ${labelOf(then)} spans minor releases, which change what a run measures: a description of the record, not the effect of a change.`,
    ),
  ];
  return {
    lines: [
      `## ${pack}`,
      "",
      ...windows.map(pooledLine),
      ...notes.filter((note) => note !== false),
      "",
      printed(head, rows, format),
      "",
      ...earlier.map((then, nth) => {
        const byMeasure = new Map(
          LISTED.flatMap((measure, at) => {
            const change = changes[at]?.[nth];
            return change === undefined ? [] : [[measure, change] as const];
          }),
        );
        return `Climb vs confirmation (current vs ${labelOf(then)}): ${guardOf(then.runs, now.runs, byMeasure)}`;
      }),
      "",
    ],
    ...counts,
  };
}

async function main(args: CommandArgs): Promise<number> {
  const format = formatOf(args);
  const [days, back] = [args.int("window") ?? 7, args.int("back") ?? 2];
  if (days < 1 || back < 1) return args.die("--window and --back take a whole number from 1");
  const until = args.time("until") ?? Date.now();
  const kept = { home: args.value("runs"), repo: runtimeProcess.cwd() };
  const { runs, skipped, at } = await loadRuns({
    until,
    ...kept,
    since: day(until - (back + 1) * days * DAY_MS),
    has: args.list("has"),
    holds: args.list("holds"),
  });
  const windows = windowsOf(runs, until, days, back);
  const asked = args.list("pack");
  const packs = asked.length > 0 ? asked : [...new Set(windows[0]?.runs.map(({ pack }) => pack))].toSorted();
  let [tested, moved] = [0, 0];
  for (const pack of packs.length === 1 || asked.length > 0 ? packs : [...packs, ALL]) {
    const own = windows.map((window) => ({
      ...window,
      runs: pack === ALL ? window.runs : window.runs.filter((run) => run.pack === pack),
    }));
    const read = pack === ALL || args.flag("any-setting") ? { windows: own, left: 0 } : comparable(own);
    const block = packLines(pack, { ...atHorizon(read.windows, at), left: read.left }, format);
    console.log(block.lines.join("\n"));
    if (pack === ALL) continue;
    tested += block.tested;
    moved += block.moved;
  }
  const bench = args.value("bench");
  if (bench !== null) {
    const scores = scoresOf(bench, args.value("bench-tasks")?.split(",") ?? null);
    const names = campaignsOf(scores);
    const built =
      names.length === 0 ? { runs: [], skipped: [] } : await loadRuns({ ...kept, since: "", names });
    console.log(outsideLines(scores, [...built.runs, ...runs], format).join("\n"));
    skipped.push(...built.skipped);
  }
  if (format === "tsv") return 0;
  console.log(
    `\n${String(tested)} per-pack tests at alpha=${String(LEVEL)}: ${String(moved)} flagged as shifted. Under a true null, each test fires at 5%; because metrics share runs and counts, false shifts tend to cluster rather than occur independently.`,
  );
  console.log(
    "Campaigns are the unit of analysis: p is the permutation share of window reassignments that separate the metric at least as far. Rows are descriptive only and do not represent a step or govern promotion.",
  );
  if (skipped.length > 0) console.log(`not read (${String(skipped.length)}): ${skipped.join("; ")}`);
  return 0;
}

if (import.meta.main) await runCommand({ name: "trend", usage: USAGE, options: OPTIONS }, main);
