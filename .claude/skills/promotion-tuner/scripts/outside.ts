import { MISSING, printed } from "#skills/main/print.ts";
import type { Promotion, Run } from "#skills/main/runs.ts";
import { existsSync } from "#src/meta/filesystem.ts";
import { join } from "#src/meta/path.ts";
import {
  CANONICAL_HARNESS_DIGEST,
  formatCriteria,
  isCut,
  isScoredBenchOutcome,
  readConditionLockSnapshot,
  readJudgedStoreSnapshot,
  registeredBlindConfirmSides,
  uniformRuntime,
  withheldConfirmationFor,
} from "#tools/runs/bench.ts";
import { baselineRecordProvenanceOk, standaloneArmExportOk } from "#tools/runs/bench-store.ts";
import { lockMatchesRecords } from "#tools/runs/bench-locks.ts";
import type { SolverTier } from "#tools/runs/bench.ts";

export interface Score {
  readonly arm: string;
  readonly harness: string;
  readonly effectiveHarness?: string | undefined;
  readonly task: string;
  readonly runtime: string;
  readonly tier: SolverTier;
  readonly points: number;
  readonly total: number;
  readonly criteriaPassed: number | null;
  readonly criteriaTotal: number | null;
  readonly solveUsd: number | null;
  readonly delivered: boolean;
  readonly terminalOutcome: string | null;
  readonly cap: number;
  readonly rubricHash: string | null;
  readonly inputHash: string | null;
  readonly scorerCommit: string | null;
  readonly judgeHash: string | null;
  readonly locked: boolean;
  readonly of: string | null;
  readonly cut: boolean;
}

const BUILT: SolverTier = "builtSolver";
const BARE: SolverTier = "bareSolver";
const STARTER_TIER: SolverTier = "baseStarter";
const HEAD = [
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

export function scoresOf(store: string, only: readonly string[] | null = null): Score[] {
  const root = join(store, "judged");
  if (!existsSync(root)) throw new Error(`${root} is not there: --bench takes a score store`);
  const withheld = registeredBlindConfirmSides(store);
  const snapshot = readJudgedStoreSnapshot(store);
  const byArm = Map.groupBy(snapshot.records, ({ arm }) => arm);
  const all: Score[] = [];
  for (const [arm, rawRows] of byArm) {
    if (withheldConfirmationFor(withheld, arm) !== undefined) continue;
    const lock = readConditionLockSnapshot(store, arm);
    if (lock === "corrupt") continue;
    if (lock !== null && rawRows.length !== (snapshot.fileCounts.get(arm) ?? 0)) continue;
    const eligible = rawRows.filter(
      (record) =>
        record.fileMatchesTask &&
        record.scoreValid &&
        record.labelValid &&
        record.buildValid &&
        ((lock === null && record.rubricHash === null) || record.deliveredKnown) &&
        isScoredBenchOutcome(record) &&
        record.peekedCount === 0 &&
        (lock === null || record.peekedKnown),
    );
    if (eligible.length === 0) continue;
    const tasks = [...new Set(eligible.map((record) => record.task))];
    if (tasks.length !== eligible.length) continue;
    if (!lockMatchesRecords(lock, arm, eligible, tasks)) continue;
    if (!standaloneArmExportOk(store, arm, eligible, lock !== null)) continue;
    const baselineHarnessInvalid = eligible.some((record) => {
      if (record.tier !== BARE && record.tier !== STARTER_TIER) return false;
      return !baselineRecordProvenanceOk(record, { tier: record.tier, hasLock: lock !== null });
    });
    if (baselineHarnessInvalid) continue;
    for (const record of eligible) {
      all.push({
        arm: record.arm,
        harness: record.harness,
        effectiveHarness: record.portableHarness ?? record.harness,
        task: record.task,
        runtime: record.runtime,
        tier: record.tier,
        points: record.points,
        total: record.total,
        criteriaPassed: record.criteriaPassed,
        criteriaTotal: record.criteriaTotal,
        solveUsd: record.solveUsdKnown ? record.solveUsd : null,
        delivered: record.delivered,
        terminalOutcome: record.terminalOutcome,
        cap: record.cap,
        rubricHash: record.rubricHash,
        inputHash: lock?.inputs[record.task] ?? null,
        scorerCommit: lock?.scorerCommit ?? null,
        judgeHash: lock?.judgeHash ?? null,
        locked: lock !== null,
        of: record.tier === BUILT ? record.campaign : null,
        cut: isCut(record),
      });
    }
  }
  if (only === null) return all;
  const absent = only.filter((task) => all.every((score) => score.task !== task));
  if (absent.length > 0) throw new Error(`no judged rollout on ${absent.join(", ")}`);
  return all.filter(({ task }) => only.includes(task));
}

export const campaignsOf = (scores: readonly Score[]): string[] => [
  ...new Set(scores.flatMap(({ tier, of }) => (tier !== BUILT || of === null ? [] : [of]))),
];

const summed = (scores: readonly Score[]) => scores.reduce((sum, { points }) => sum + points, 0);

function compatibleTaskScore(own: Score, base: Score): boolean {
  const ownEff = own.effectiveHarness ?? own.harness;
  const baseEff = base.effectiveHarness ?? base.harness;
  const canonicalDistinct =
    (!CANONICAL_HARNESS_DIGEST.test(ownEff) && !CANONICAL_HARNESS_DIGEST.test(baseEff)) || ownEff !== baseEff;
  return (
    own.total === base.total &&
    own.cap === base.cap &&
    own.locked === base.locked &&
    own.scorerCommit === base.scorerCommit &&
    own.judgeHash === base.judgeHash &&
    own.rubricHash === base.rubricHash &&
    own.inputHash === base.inputHash &&
    canonicalDistinct
  );
}

function againstBaseline(arm: string, own: readonly Score[], baselines: readonly Score[]) {
  const runtime = uniformRuntime(own);
  const ownByTask = new Map(own.map((score) => [score.task, score]));
  const points = summed(own);
  const total = own.reduce((sum, score) => sum + score.total, 0);
  const cut = own.filter((score) => score.cut).length;
  if (runtime === null || ownByTask.size !== own.length) {
    return { tier: null, tasks: own.length, points, total, low: 0, high: 0, rollouts: 0, verdict: null, cut };
  }
  const sameRuntime = [...Map.groupBy(baselines, ({ arm: name }) => name).values()].flatMap((rollout) =>
    uniformRuntime(rollout) === runtime && rollout.every((score) => isScoredBenchOutcome(score))
      ? rollout
      : [],
  );
  const byArm = Map.groupBy(sameRuntime, ({ arm: name }) => name);
  const tierOrder: readonly SolverTier[] =
    !byArm.has(`base-${arm}`) && byArm.has(`starter-${arm}`) ? [STARTER_TIER, BARE] : [BARE, STARTER_TIER];
  for (const tier of tierOrder) {
    const sums = [
      ...Map.groupBy(
        sameRuntime.filter((score) => score.tier === tier),
        ({ arm: name }) => name,
      ).values(),
    ].flatMap((rollout) => {
      const held = rollout.filter((base) => {
        const matched = ownByTask.get(base.task);
        return matched !== undefined && compatibleTaskScore(matched, base);
      });
      return held.length === own.length ? [summed(held)] : [];
    });
    if (sums.length === 0) continue;
    const [low, high] = [Math.min(...sums), Math.max(...sums)];
    const verdict: Verdict = points > high ? "above" : points < low ? "below" : "inside";
    return { tier, tasks: own.length, points, total, low, high, rollouts: sums.length, verdict, cut };
  }
  return {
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
}

export function outsideLines(scores: readonly Score[], runs: readonly Run[], format: "md" | "tsv"): string[] {
  const baselines = scores.filter(({ tier }) => tier !== BUILT);
  const arms = Map.groupBy(
    scores.filter(({ tier }) => tier === BUILT),
    ({ arm }) => arm,
  );
  const joined: { confirmed: boolean | null; verdict: Verdict }[] = [];
  const rows = [...arms].map(([arm, own]) => {
    const [first] = own;
    const promotes = ({ harness }: Promotion) => harness === first?.harness;
    const hasExplicitOrigin = first?.of !== undefined && first.of !== null && first.of !== "";
    const run = hasExplicitOrigin
      ? runs.find(({ name }) => name === first.of)
      : runs.find(({ promotions }) => promotions.some(promotes));
    const promotion = run?.promotions.find(promotes);
    const read = againstBaseline(arm, own, baselines);
    if (promotion !== undefined && read.verdict !== null) {
      joined.push({ confirmed: promotion.confirmed, verdict: read.verdict });
    }
    const criteria = formatCriteria(own);
    const solveUsd = own.every((score) => score.solveUsd !== null)
      ? own.reduce((sum, score) => sum + (score.solveUsd ?? 0), 0).toFixed(2)
      : MISSING;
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
  if (format === "tsv") return [printed(HEAD, rows, format)];
  const counted = (confirmed: boolean | null) => {
    const own = joined.filter((each) => each.confirmed === confirmed);
    const by = VERDICTS.map(
      (verdict) => `${String(own.filter((each) => each.verdict === verdict).length)} ${verdict}`,
    );
    return `${confirmedWord(confirmed)} ${String(own.length)} (${by.join(", ")})`;
  };
  const directional = joined.filter(
    ({ confirmed, verdict }) => confirmed !== null && (verdict === "above" || verdict === "below"),
  );
  const agree = directional.filter(
    ({ confirmed, verdict }) => (confirmed === true) === (verdict === "above"),
  ).length;
  return [
    "## Outside: the promotions a bench has scored",
    "",
    printed(HEAD, rows, format),
    "",
    `Arms that name a promotion ${String(joined.length)}, by what the starter read of it: ${[true, false, null].map(counted).join("; ")}.`,
    `The two readings agree on ${String(agree)} of ${String(directional.length)} directional confirmed/unconfirmed readings: a promotion the starter confirmed that scores above the baseline spread, or one it did not that scores below.`,
    "An arm is read on its tasks strictly against same-runtime scored baseline rollouts (including verified terminal zeros) of one solver tier (bareSolver or baseStarter) that hold them all; inside that spread is no reading, and one rollout a task reads a direction only. A deficit is a difference in conditions first (what the export carries and tells the solver, the interpreter, the day) and the harness only once those are equal.",
    "A campaign climbs on its own comparisons alone: promotions that come faster while these rows stay inside or below the baseline spread are fitted to those comparisons. A bench score promotes nothing, and no seat, prompt, check or query reads this table.",
  ];
}

function confirmedWord(confirmed: boolean | null): string {
  return confirmed === null ? "not read" : confirmed ? "confirmed" : "not confirmed";
}
