import { formatTally } from "#skills/main/print.ts";
import { climbReportData } from "#src/campaign/climb.ts";
import { callPrograms } from "#src/kernel/call-programs.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { AGENT_DIR, GUIDE_FILE, TOOL_TREE_DIR } from "#src/meta/bundle-layout.ts";
import { existsSync, readdirSync, readFileSync, statSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString } from "#src/meta/json-shape.ts";
import { dirname, join } from "#src/meta/path.ts";
import { median } from "#src/meta/tally.ts";
import {
  armRubricKey,
  BARE_HARNESS_DIGEST,
  baselineRecordProvenanceOk,
  CANONICAL_HARNESS_DIGEST,
  deliveredTrajFile,
  formatCriteria,
  hasOneBefore,
  hasValidBuiltProvenance,
  isCut,
  isJobBenchTaskList,
  isNativeRuntime,
  isScoredBenchOutcome,
  JOBBENCH_CANONICAL_MAX,
  JOBBENCH_FAIR_TASKS,
  JOBBENCH_TASKS,
  localExportProvenanceMatches,
  lockMatchesRecords,
  pairedArmsOf,
  pairLocksConsistent,
  pairRubricKey,
  readConditionLockSnapshot,
  readJudgedStoreSnapshot,
  registeredBlindConfirmSides,
  shortInstrumentTag,
  standaloneArmExportOk,
  uniformRuntime,
  withheldConfirmationFor,
} from "../runs/bench-store.ts";
import type { BenchRecord, PairedBenchArm, SolverTier } from "../runs/bench-store.ts";
import { indexOf } from "./folds.ts";
import type { DomainReadiness } from "./trajectory.ts";

type RubricMiss = ReturnType<typeof rubricMissesFor>[number];

interface TaskDelta {
  readonly task: string;
  readonly builtPoints: number;
  readonly baselinePoints: number;
  readonly total: number;
  readonly delta: number;
  readonly builtCuts: number;
  readonly baselineCuts: number;
  readonly builtCutUnknown: boolean;
  readonly baselineCutUnknown: boolean;
  readonly builtRubricMisses: readonly RubricMiss[];
  readonly baselineRubricMisses: readonly RubricMiss[];
  readonly builtToolsUsed: readonly string[];
}

interface RegressionReport {
  readonly readiness: DomainReadiness;
  readonly status: "below-min-promo" | "ablation-needed" | "no-bench" | "scored";
  readonly builtTotal: number;
  readonly baselineTotal: number;
  readonly maxTotal: number;
  readonly delta: number;
  readonly builtCriteria: string;
  readonly baselineCriteria: string;
  readonly droppedBaselineTasks: readonly string[];
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
  readonly builtSolveUsd: number;
  readonly builtJudgeUsd: number;
  readonly baselineSolveUsd: number;
  readonly baselineJudgeUsd: number;
  readonly guideBytes: number | null;
  readonly internalStarterSummary: string;
  readonly tasks: readonly TaskDelta[];
  readonly tools: readonly {
    readonly tool: string;
    readonly campaignSolves: number;
    readonly externalTasks: number;
    readonly externalWins: number;
    readonly externalLosses: number;
  }[];
  readonly campaignSolveCount: number;
  readonly externalTrajCount: number;
  readonly cohorts: readonly RuntimeCohort[];
}

type RuntimeCohort = ReturnType<typeof buildRuntimeCohort>;

const T_ONE_SIDED_90 = [
  3.0777, 1.8856, 1.6377, 1.5332, 1.4759, 1.4398, 1.4149, 1.3968, 1.383, 1.3722, 1.3634, 1.3562, 1.3502,
  1.345, 1.3406, 1.3368, 1.3334, 1.3304, 1.3277, 1.3253, 1.3232, 1.3212, 1.3195, 1.3178, 1.3163, 1.315,
  1.3137, 1.3125, 1.3114, 1.3104,
];
const Z_90 = 1.2815515655446004;

function oneSidedT90(k: number): number {
  const df = k - 1;
  const exact = T_ONE_SIDED_90[df - 1];
  if (exact !== undefined) return exact;
  return Z_90 + (Z_90 ** 3 + Z_90) / (4 * df) + (5 * Z_90 ** 5 + 16 * Z_90 ** 3 + 3 * Z_90) / (96 * df * df);
}

export function baselineBand(values: readonly number[]) {
  const k = values.length;
  if (k === 0)
    return { k: 0, mean: null, sd: null, se: null, range: null, halfWidth: null, lower: null, upper: null };
  const mean = values.reduce((s, v) => s + v, 0) / k;
  const range: readonly [number, number] = [Math.min(...values), Math.max(...values)];
  if (k < 2) return { k, mean, sd: null, se: null, range, halfWidth: null, lower: null, upper: null };
  const sd = Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / (k - 1));
  const halfWidth = oneSidedT90(k) * sd * Math.sqrt(1 + 1 / k);
  return {
    k,
    mean,
    sd,
    se: sd / Math.sqrt(k),
    range,
    halfWidth,
    lower: mean - halfWidth,
    upper: mean + halfWidth,
  };
}
const UNKNOWN = "?/?";
const sumBy = (recs: readonly BenchRecord[], k: "points" | "total" | "solveUsd" | "judgeUsd") =>
  recs.reduce((s, r) => s + r[k], 0);
const rangeOf = (v: readonly number[]): readonly [number, number] | null =>
  v.length > 0 ? [Math.min(...v), Math.max(...v)] : null;
const signed = (v: number) => (v > 0 ? `+${String(v)}` : String(v));

export function tallyPaired(built: readonly BenchRecord[], base: readonly BenchRecord[]) {
  let [wins, losses, ties] = [0, 0, 0];
  for (const [i, b] of built.entries()) {
    const a = base[i];
    if (a === undefined) continue;
    if (b.points > a.points) wins += 1;
    else if (b.points < a.points) losses += 1;
    else ties += 1;
  }
  return { wins, losses, ties };
}

function cohortVerdict(
  target: { readonly uncutBuilt: number; readonly uncutDelta: number } | undefined,
  baselines: readonly number[],
  tier: SolverTier,
  best: { readonly arm: string; readonly uncutDelta: number } | null,
  uncutTaskCount: number,
): string | null {
  if (target === undefined) return null;
  if (uncutTaskCount === 0)
    return `insufficient-baseline (0 common fair-uncut tasks; ${tier} direction only)`;
  const band = baselineBand(baselines);
  if (band.k < 2 || band.mean === null || band.sd === null || band.halfWidth === null) {
    return `insufficient-baseline (k=${String(band.k)} same-runtime ${tier}; direction only)`;
  }
  const { k, mean, sd, halfWidth: w } = band;
  const label = `${tier} band ${(mean - w).toFixed(1)}–${(mean + w).toFixed(1)} (k=${String(k)}, mean ${mean.toFixed(1)}, s ${sd.toFixed(1)}, one-sided 10%)`;
  if (target.uncutBuilt > mean + w) return `above ${label}`;
  if (target.uncutBuilt < mean - w) return `below ${label}`;
  if (best !== null && best.uncutDelta - target.uncutDelta > w) {
    return `regressed vs best (${best.arm}, gap ${String(target.uncutDelta - best.uncutDelta)} > ${w.toFixed(0)}) within ${label}`;
  }
  return `within ${label}`;
}

const JOBBENCH_FAIR_SET: ReadonlySet<string> = new Set(JOBBENCH_FAIR_TASKS);
const isCanonicalJobBenchRecord = (r: BenchRecord): boolean =>
  r.labelValid &&
  r.cutKnown &&
  r.peekedKnown &&
  r.deliveredKnown &&
  r.solveUsdKnown &&
  r.judgeUsdKnown &&
  JOBBENCH_CANONICAL_MAX.get(r.task) === r.total;

function pairCohortFlags(
  p: PairedBenchArm,
  fullTaskCount: number,
  canonicalJobBench: boolean,
  counts: {
    readonly store: string | null;
    readonly fileCounts: ReadonlyMap<string, number>;
    readonly validCounts: ReadonlyMap<string, number>;
  },
): readonly string[] {
  const anyPeeked = [...p.built, ...p.baseline].some((r) => r.peekedCount > 0);
  const ownFiles = counts.fileCounts.get(p.arm) ?? 0;
  const baseFiles = counts.fileCounts.get(p.baselineArm) ?? 0;
  const ownValid = counts.validCounts.get(p.arm) ?? 0;
  const baseValid = counts.validCounts.get(p.baselineArm) ?? 0;
  const extraOrCorrupt =
    ownFiles !== ownValid ||
    baseFiles !== baseValid ||
    ownValid !== p.sharedTasks.length ||
    baseValid !== p.sharedTasks.length;
  const locksOk =
    (counts.store === null || pairLocksConsistent(counts.store, p)) &&
    pairRubricKey(counts.store, p) !== null;
  const exportOk = counts.store === null || localExportProvenanceMatches(counts.store, p);
  const badCanonical =
    canonicalJobBench &&
    (!p.baselineProvenanceValid ||
      !p.validRecords ||
      !locksOk ||
      !exportOk ||
      !CANONICAL_HARNESS_DIGEST.test(p.harness) ||
      p.harness === BARE_HARNESS_DIGEST ||
      !hasValidBuiltProvenance(p.built) ||
      extraOrCorrupt ||
      p.sharedTasks.some((t) => !JOBBENCH_CANONICAL_MAX.has(t)) ||
      [...p.built, ...p.baseline].some((r) => !isCanonicalJobBenchRecord(r)));
  return [
    ...(p.sharedTasks.length !== fullTaskCount
      ? [`partial ${String(p.sharedTasks.length)}/${String(fullTaskCount)}`]
      : []),
    ...(anyPeeked ? ["PEEKED"] : []),
    ...(badCanonical ? ["NON-CANONICAL"] : []),
    ...(!canonicalJobBench && (extraOrCorrupt || !locksOk || !exportOk) ? ["EXTRA-OR-CORRUPT"] : []),
    ...(p.droppedBaselineTasks.length > 0
      ? [`${String(p.droppedBaselineTasks.length)} undelivered-baseline dropped`]
      : []),
  ];
}

function eligibleStandaloneBaselines(
  runtime: string,
  baselineTier: SolverTier,
  tasks: {
    readonly common: readonly string[];
    readonly fair: ReadonlySet<string>;
    readonly fullCount: number;
  },
  options: {
    readonly store: string | null;
    readonly rubricKey: string | null;
    readonly canonicalJobBench: boolean;
    readonly byArm: ReadonlyMap<string, readonly BenchRecord[]>;
    readonly fileCounts: ReadonlyMap<string, number>;
  },
): { readonly all: number[]; readonly uncut: number[] } {
  const { store, rubricKey, canonicalJobBench, byArm, fileCounts } = options;
  const all: number[] = [];
  const uncut: number[] = [];
  if (tasks.common.length === 0 || rubricKey === null) return { all, uncut };
  for (const [arm, own] of [...byArm.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    const byTask = new Map(own.map((r) => [r.task, r]));
    const lock = store === null ? null : readConditionLockSnapshot(store, arm);
    const allClean = own.every(
      (r) =>
        r.tier === baselineTier &&
        r.fileMatchesTask &&
        r.scoreValid &&
        r.buildValid &&
        r.deliveredKnown &&
        isScoredBenchOutcome(r),
    );
    if (
      !allClean ||
      uniformRuntime(own) !== runtime ||
      (fileCounts.get(arm) ?? 0) !== own.length ||
      own.length !== tasks.fullCount ||
      byTask.size !== own.length ||
      !tasks.common.every((t) => byTask.has(t)) ||
      !lockMatchesRecords(lock, arm, own, tasks.common) ||
      (store !== null && !standaloneArmExportOk(store, arm, own, lock !== null)) ||
      armRubricKey(own, lock, tasks.common) !== rubricKey
    ) {
      continue;
    }
    if (
      canonicalJobBench &&
      own.some(
        (r) =>
          !baselineRecordProvenanceOk(r, {
            tier: baselineTier,
            hasLock: lock !== null,
            requireCanonicalNative: true,
          }) ||
          !isCanonicalJobBenchRecord(r) ||
          r.peekedCount > 0,
      )
    ) {
      continue;
    }
    const commonRows = tasks.common.flatMap((t) => byTask.get(t) ?? []);
    const fairRows = commonRows.filter((r) => tasks.fair.has(r.task));
    all.push(sumBy(commonRows, "points"));
    if (tasks.fair.size > 0 && !fairRows.some(isCut)) uncut.push(sumBy(fairRows, "points"));
  }
  return { all, uncut };
}

function buildRuntimeCohort(
  runtime: string,
  baselineTier: SolverTier,
  pairs: readonly PairedBenchArm[],
  targetArm: string | null,
  options: {
    readonly store: string | null;
    readonly rubricKey: string | null;
    readonly canonicalJobBench: boolean;
    readonly byArm: ReadonlyMap<string, readonly BenchRecord[]>;
    readonly fileCounts: ReadonlyMap<string, number>;
    readonly validCounts: ReadonlyMap<string, number>;
  },
) {
  const { store, rubricKey, canonicalJobBench, byArm, fileCounts, validCounts } = options;
  const fullTaskCount = canonicalJobBench
    ? JOBBENCH_TASKS.length
    : Math.max(0, ...pairs.map((p) => p.sharedTasks.length));
  const flagged = pairs.map((pair) => ({
    pair,
    flags: pairCohortFlags(pair, fullTaskCount, canonicalJobBench, { store, fileCounts, validCounts }),
  }));
  const cleanPairs = flagged.filter(({ flags }) => flags.length === 0).map(({ pair }) => pair);
  const basis =
    cleanPairs.length > 0 ? cleanPairs : pairs.filter((p) => p.sharedTasks.length === fullTaskCount);
  const [firstBasis, ...restBasis] = basis;
  let common = firstBasis === undefined ? [] : [...firstBasis.sharedTasks];
  for (const p of restBasis) common = common.filter((t) => p.sharedTasks.includes(t));
  const useCanonicalFair = isJobBenchTaskList(common);
  const fair = new Set(
    common.filter(
      (t) =>
        (useCanonicalFair ? JOBBENCH_FAIR_SET.has(t) : hasOneBefore(t)) &&
        basis.every((p) => ![...p.built, ...p.baseline].some((r) => r.task === t && isCut(r))),
    ),
  );
  const rows = flagged.map(({ pair: p, flags }) => {
    const [builtTotal, baselineTotal] = [sumBy(p.built, "points"), sumBy(p.baseline, "points")];
    const [uB, uBase] = [p.built.filter((r) => fair.has(r.task)), p.baseline.filter((r) => fair.has(r.task))];
    const [uncutBuilt, uncutBaseline] = [sumBy(uB, "points"), sumBy(uBase, "points")];
    return {
      arm: p.arm,
      harness: p.harness,
      flags,
      builtTotal,
      baselineTotal,
      maxTotal: sumBy(p.built, "total"),
      delta: builtTotal - baselineTotal,
      builtCriteria: formatCriteria(p.built),
      baselineCriteria: formatCriteria(p.baseline),
      builtSolveUsd: sumBy(p.built, "solveUsd"),
      baselineSolveUsd: sumBy(p.baseline, "solveUsd"),
      ...tallyPaired(p.built, p.baseline),
      uncutBuilt,
      uncutBaseline,
      uncutMax: sumBy(uB, "total"),
      uncutDelta: uncutBuilt - uncutBaseline,
      builtCuts: p.built.filter(isCut).length,
      baselineCuts: p.baseline.filter(isCut).length,
    };
  });
  const clean = rows.filter((r) => r.flags.length === 0);
  const bestByDelta = clean.toSorted((a, b) => b.uncutDelta - a.uncutDelta || b.delta - a.delta)[0] ?? null;
  const standalone = eligibleStandaloneBaselines(
    runtime,
    baselineTier,
    { common, fair, fullCount: fullTaskCount },
    { store, rubricKey, canonicalJobBench, byArm, fileCounts },
  );
  const allBaselines = standalone.all.length > 0 ? standalone.all : clean.map((r) => r.baselineTotal);
  const uncutBaselines =
    fair.size === 0 ? [] : standalone.uncut.length > 0 ? standalone.uncut : clean.map((r) => r.uncutBaseline);
  return {
    runtime,
    instrumentTag: rubricKey === null ? null : shortInstrumentTag(rubricKey),
    baselineTier,
    fullTaskCount,
    uncutTaskCount: fair.size,
    rows,
    baselineAllRange: rangeOf(allBaselines),
    baselineUncutRange: rangeOf(uncutBaselines),
    medianAllDelta: clean.length > 0 ? median(clean.map((r) => r.delta)) : null,
    medianUncutDelta: clean.length > 0 && fair.size > 0 ? median(clean.map((r) => r.uncutDelta)) : null,
    bestByDelta: fair.size > 0 ? bestByDelta : (clean.toSorted((a, b) => b.delta - a.delta)[0] ?? null),
    bestByRaw: clean.toSorted((a, b) => b.builtTotal - a.builtTotal)[0] ?? null,
    targetVerdict: cohortVerdict(
      targetArm === null ? undefined : clean.find((r) => r.arm === targetArm),
      uncutBaselines,
      baselineTier,
      bestByDelta,
      fair.size,
    ),
  };
}

function parseJsonSafe(raw: string) {
  try {
    return asRecord(capturedJsonParse(raw));
  } catch {
    return null;
  }
}

function rubricMissesFor(store: string, arm: string, task: string) {
  const [group = "", name = "", extra] = task.split("/");
  if (extra !== undefined || name === "") return [];
  const dir = join(store, "dataset", group, name, "eval_result", `eval_${arm}__${group}__${name}`);
  const file = existsSync(dir) ? readdirSync(dir).find((e) => e.endsWith("_judge.json")) : undefined;
  const rubrics = file === undefined ? null : parseJsonSafe(readFileSync(join(dir, file), "utf8"))?.rubrics;
  return (Array.isArray(rubrics) ? rubrics : []).flatMap((entry, pos) => {
    const item = asRecord(entry);
    const res = asRecord(item?.result);
    if (item === null || res === null || res.passed === true) return [];
    return [
      {
        index: (isNumber(item.index) ? item.index : pos) + 1,
        weight: isNumber(item.weight) ? item.weight : 0,
        passed: isNumber(res.criteria_passed) ? res.criteria_passed : 0,
        total: isNumber(res.criteria_count) ? res.criteria_count : 0,
      },
    ];
  });
}

function commandsInLine(line: string): string[] {
  const obj = line.trim() === "" ? null : parseJsonSafe(line);
  if (obj === null) return [];
  if (obj.kind === "solve.call") {
    const args = asRecord(asRecord(obj.data)?.args ?? asRecord(obj.data)?.input);
    return isString(args?.command) ? [args.command] : [];
  }
  const content = obj.type === "assistant" ? asRecord(obj.message)?.content : undefined;
  return (Array.isArray(content) ? content : []).flatMap((b) => {
    const input = asRecord(asRecord(b)?.input ?? asRecord(b)?.arguments);
    return isString(input?.command) ? [input.command] : [];
  });
}

function emptyReport(
  readiness: DomainReadiness,
  cohorts: readonly RuntimeCohort[],
  status: RegressionReport["status"],
): RegressionReport {
  return {
    readiness,
    status,
    builtTotal: 0,
    baselineTotal: 0,
    maxTotal: 0,
    delta: 0,
    builtCriteria: UNKNOWN,
    baselineCriteria: UNKNOWN,
    droppedBaselineTasks: [],
    wins: 0,
    losses: 0,
    ties: 0,
    builtSolveUsd: 0,
    builtJudgeUsd: 0,
    baselineSolveUsd: 0,
    baselineJudgeUsd: 0,
    guideBytes: null,
    internalStarterSummary: "n/a",
    tasks: [],
    tools: [],
    campaignSolveCount: 0,
    externalTrajCount: 0,
    cohorts,
  };
}

function externalTools(store: string, arm: string, tasks: readonly string[], toolNames: readonly string[]) {
  const counts = new Map<string, number>();
  const byTask = new Map<string, readonly string[]>();
  let trajCount = 0;
  for (const task of tasks) {
    const [group = "", name = ""] = task.split("/");
    const label = `${arm}__${group}__${name}`;
    const tDir = join(store, "dataset", group, name, "model_traj", label);
    const latest = deliveredTrajFile(store, task, label);
    if (latest === undefined) continue;
    trajCount += 1;
    if (toolNames.length === 0) continue;
    const inv = new Set(
      readFileSync(join(tDir, latest), "utf8")
        .split("\n")
        .flatMap(commandsInLine)
        .flatMap((cmd) => callPrograms({ tool: "bash", args: { command: cmd } }).programs),
    );
    const used = toolNames.filter((t) => inv.has(t));
    byTask.set(task, used);
    for (const t of used) counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return { counts, byTask, trajCount };
}

function buildCohorts(readiness: DomainReadiness): RuntimeCohort[] {
  const snapshot =
    readiness.store === null
      ? { records: [], fileCounts: new Map<string, number>() }
      : readJudgedStoreSnapshot(readiness.store);
  const withheld =
    readiness.store === null ? new Map<string, string>() : registeredBlindConfirmSides(readiness.store);
  const visibleRecords = snapshot.records.filter(
    (rec) => withheldConfirmationFor(withheld, rec.arm) === undefined,
  );
  const isJobBench =
    readiness.bench !== null
      ? readiness.bench.name === "jobbench"
      : readiness.domain === "jobstat" || visibleRecords.some((r) => JOBBENCH_CANONICAL_MAX.has(r.task));
  const byArm = Map.groupBy(visibleRecords, ({ arm }) => arm);
  const validCounts = new Map([...byArm.entries()].map(([arm, rows]) => [arm, rows.length] as const));
  const sameRt = pairedArmsOf(visibleRecords, { requireSameRuntime: true }).filter(
    (p) => p.runtime === p.baselineRuntime,
  );
  const validRubricFor = (pair: PairedBenchArm): string | null =>
    readiness.store !== null && !pairLocksConsistent(readiness.store, pair)
      ? null
      : pairRubricKey(readiness.store, pair);
  const defaultRubricByBase = new Map<string, string>();
  for (const pair of sameRt) {
    const baseKey = `${pair.runtime}\0${pair.baselineTier}`;
    const rKey = validRubricFor(pair);
    if (rKey !== null && !defaultRubricByBase.has(baseKey)) defaultRubricByBase.set(baseKey, rKey);
  }
  const cohortKeyOf = (pair: PairedBenchArm): string => {
    const baseKey = `${pair.runtime}\0${pair.baselineTier}`;
    const rKey = validRubricFor(pair) ?? defaultRubricByBase.get(baseKey) ?? "invalid";
    return `${baseKey}\0${rKey}`;
  };
  const grouped = Map.groupBy(sameRt, cohortKeyOf);
  const scored = readiness.evalsActive && readiness.qualifiedPair !== null && readiness.store !== null;
  const cohortTarget = scored ? readiness.pairedArm : (readiness.diagnosticArm ?? readiness.pairedArm);
  const targetPair = cohortTarget === null ? undefined : sameRt.find((p) => p.arm === cohortTarget.arm);
  const targetKey = targetPair === undefined ? null : cohortKeyOf(targetPair);
  return [...grouped.keys()]
    .toSorted((a, b) => (a === targetKey ? -1 : b === targetKey ? 1 : a.localeCompare(b)))
    .map((key) => {
      const g = grouped.get(key) ?? [];
      const rt = g[0]?.runtime ?? "";
      const tier = g[0]?.baselineTier ?? "baseStarter";
      const rKeyPart = key.split("\0")[2] ?? "invalid";
      return buildRuntimeCohort(rt, tier, g, key === targetKey ? (cohortTarget?.arm ?? null) : null, {
        store: readiness.store,
        rubricKey: rKeyPart === "invalid" ? null : rKeyPart,
        canonicalJobBench: isJobBench && isNativeRuntime(rt) && tier === "bareSolver",
        byArm,
        fileCounts: snapshot.fileCounts,
        validCounts,
      });
    });
}

export function analyzeRegressions(
  readiness: DomainReadiness,
  events: readonly LogEvent[],
  campaignDir = dirname(readiness.log),
): RegressionReport {
  const cohorts = buildCohorts(readiness);
  if (!readiness.evalsActive) return emptyReport(readiness, cohorts, "below-min-promo");
  if (readiness.pairedArm === null || readiness.qualifiedPair === null || readiness.store === null) {
    return emptyReport(readiness, cohorts, readiness.ablationNeeded ? "ablation-needed" : "no-bench");
  }
  const { arm, baselineArm, harness } = readiness.pairedArm;
  const pair = readiness.qualifiedPair;
  const { store } = readiness;
  const stateDir = join(campaignDir, "states", harness);
  const binDir = [
    join(stateDir, TOOL_TREE_DIR, "bin"),
    join(store, "trees", arm, "scripts", "toolchain", "bin"),
    join(store, "trees", arm, "harness", TOOL_TREE_DIR, "bin"),
  ].find(existsSync);
  const toolNames =
    binDir === undefined
      ? []
      : readdirSync(binDir)
          .filter((n) => !n.startsWith("."))
          .toSorted();
  const guide = join(stateDir, AGENT_DIR, GUIDE_FILE);
  const guideBytes = existsSync(guide) ? statSync(guide).size : null;
  const solves = indexOf(events).solves.filter((s) => s.harness === harness);
  const insideCounts = new Map<string, number>();
  for (const s of solves) {
    const inv = new Set(s.programs);
    for (const t of toolNames) if (inv.has(t)) insideCounts.set(t, (insideCounts.get(t) ?? 0) + 1);
  }
  const { counts: outsideCounts, byTask, trajCount } = externalTools(store, arm, pair.sharedTasks, toolNames);
  const tasks: TaskDelta[] = pair.built
    .flatMap((b, i) => {
      const a = pair.baseline[i];
      if (a === undefined) return [];
      const delta = b.points - a.points;
      return [
        {
          task: b.task,
          builtPoints: b.points,
          baselinePoints: a.points,
          total: b.total,
          delta,
          builtCuts: b.cutCount,
          baselineCuts: a.cutCount,
          builtCutUnknown: b.cutUnknown,
          baselineCutUnknown: a.cutUnknown,
          builtRubricMisses: delta < 0 ? rubricMissesFor(store, arm, b.task) : [],
          baselineRubricMisses: delta > 0 ? rubricMissesFor(store, baselineArm, b.task) : [],
          builtToolsUsed: byTask.get(b.task) ?? [],
        },
      ];
    })
    .toSorted((a, b) => a.delta - b.delta || a.task.localeCompare(b.task));
  const [builtTotal, baselineTotal] = [sumBy(pair.built, "points"), sumBy(pair.baseline, "points")];
  const { epochs, reads } = climbReportData(events);
  const sr = reads.find((e) => e.reference === harness);
  const internalStarterSummary =
    sr === undefined
      ? epochs.some((e) => e.promoted === harness)
        ? "none recorded yet"
        : "not promoted in this log"
      : `${sr.session}: ${sr.confirmed ? "confirmed" : "unconfirmed"} (overall ${formatTally(sr.stored)}, post-promotion ${formatTally(sr.cohorts["post-promotion"].whole)}, ${sr.after})`;
  return {
    readiness,
    status: "scored",
    builtTotal,
    baselineTotal,
    maxTotal: sumBy(pair.built, "total"),
    delta: builtTotal - baselineTotal,
    builtCriteria: formatCriteria(pair.built),
    baselineCriteria: formatCriteria(pair.baseline),
    droppedBaselineTasks: pair.droppedBaselineTasks,
    ...tallyPaired(pair.built, pair.baseline),
    builtSolveUsd: sumBy(pair.built, "solveUsd"),
    builtJudgeUsd: sumBy(pair.built, "judgeUsd"),
    baselineSolveUsd: sumBy(pair.baseline, "solveUsd"),
    baselineJudgeUsd: sumBy(pair.baseline, "judgeUsd"),
    guideBytes,
    internalStarterSummary,
    tasks,
    tools: toolNames.map((tool) => ({
      tool,
      campaignSolves: insideCounts.get(tool) ?? 0,
      externalTasks: outsideCounts.get(tool) ?? 0,
      externalWins: tasks.filter((r) => r.delta > 0 && r.builtToolsUsed.includes(tool)).length,
      externalLosses: tasks.filter((r) => r.delta < 0 && r.builtToolsUsed.includes(tool)).length,
    })),
    campaignSolveCount: solves.length,
    externalTrajCount: trajCount,
    cohorts,
  };
}

const formatMisses = (misses: readonly RubricMiss[]) =>
  misses.length === 0
    ? "none"
    : misses
        .map((m) => `R${String(m.index)}(w${String(m.weight)},${String(m.passed)}/${String(m.total)})`)
        .join(" ");

function formatCohortLines(cohorts: readonly RuntimeCohort[], targetArm: string | null): string[] {
  if (cohorts.length === 0) return [];
  const out = [
    "",
    "## Cross-version cohort backtrack (paired arms in store, stratified by runtime and baseline tier)",
  ];
  for (const c of cohorts) {
    const same = targetArm !== null && c.rows.some((r) => r.arm === targetArm);
    const inst =
      c.instrumentTag !== null &&
      cohorts.filter((o) => o.runtime === c.runtime && o.baselineTier === c.baselineTier).length > 1
        ? ` [${c.instrumentTag}]`
        : "";
    out.push(
      "",
      `### ${c.runtime}${inst} vs ${c.baselineTier}${same ? "" : " (other stratum — non-comparable reference)"} (${String(c.rows.length)} paired arms, full=${String(c.fullTaskCount)} tasks, fair-uncut=${String(c.uncutTaskCount)} tasks)`,
    );
    if (c.baselineAllRange !== null) {
      const [aMin, aMax] = c.baselineAllRange;
      const uncutSpread =
        c.baselineUncutRange === null
          ? "n/a"
          : `${String(c.baselineUncutRange[0])}–${String(c.baselineUncutRange[1])} (span ${String(c.baselineUncutRange[1] - c.baselineUncutRange[0])})`;
      out.push(
        `  ${c.baselineTier} spread: all ${String(aMin)}–${String(aMax)} (span ${String(aMax - aMin)}) | fair-uncut ${uncutSpread}`,
        `  cohort median delta: all ${c.medianAllDelta === null ? "n/a" : signed(Math.round(c.medianAllDelta))} | fair-uncut ${c.medianUncutDelta === null ? "n/a" : signed(Math.round(c.medianUncutDelta))}`,
      );
    }
    if (c.bestByDelta !== null) {
      const rawNote =
        c.bestByRaw !== null && c.bestByRaw.arm !== c.bestByDelta.arm
          ? ` (highest raw: ${c.bestByRaw.arm} ${String(c.bestByRaw.builtTotal)}/${String(c.bestByRaw.maxTotal)}, Δ ${signed(c.bestByRaw.delta)})`
          : "";
      out.push(
        `  best paired delta: ${c.bestByDelta.arm} (fair-uncut ${signed(c.bestByDelta.uncutDelta)}, all ${signed(c.bestByDelta.delta)})${rawNote}`,
      );
    }
    if (c.targetVerdict !== null) out.push(`  target verdict: ${c.targetVerdict}`);
    for (const r of c.rows) {
      const crit =
        r.builtCriteria !== UNKNOWN || r.baselineCriteria !== UNKNOWN
          ? ` | crit ${r.builtCriteria} vs ${r.baselineCriteria}`
          : "";
      const flags = r.flags.length > 0 ? ` [${r.flags.join(", ")}]` : "";
      out.push(
        `  ${r.arm === targetArm ? "*" : " "} ${r.arm} (${r.harness.slice(0, 8)}): all ${String(r.builtTotal)}/${String(r.maxTotal)} vs ${String(r.baselineTotal)} (${signed(r.delta)}, ${String(r.wins)}-${String(r.losses)}-${String(r.ties)})${crit} | fair-uncut ${String(r.uncutBuilt)}/${String(r.uncutMax)} vs ${String(r.uncutBaseline)} (${signed(r.uncutDelta)}) | solve $${r.builtSolveUsd.toFixed(2)}/$${r.baselineSolveUsd.toFixed(2)} | cuts ${String(r.builtCuts)}/${String(r.baselineCuts)}${flags}`,
      );
    }
  }
  return out;
}

export function formatRegressionReport(report: RegressionReport): string {
  const { readiness: rd } = report;
  const header = [
    `# External benchmark regression analysis: ${rd.campaign}`,
    `domain: ${rd.domain} (pack: ${rd.pack}) | promotions: ${String(rd.promotions)} (minPromo: ${String(rd.minPromo)})`,
  ];
  const cohorts = formatCohortLines(
    report.cohorts,
    report.status === "scored"
      ? (rd.pairedArm?.arm ?? null)
      : ((rd.diagnosticArm ?? rd.pairedArm)?.arm ?? null),
  );
  const diagnosticNote =
    rd.diagnosticArm === null
      ? []
      : [
          `diagnostic arm (non-qualifying): ${rd.diagnosticArm.arm} vs ${rd.diagnosticArm.baselineArm} (${rd.diagnosticArm.runtime}, ${rd.diagnosticArm.baselineTier}, harness ${rd.diagnosticArm.harness.slice(0, 8)}, ${String(rd.diagnosticArm.tasks)} tasks) — does not satisfy campaign benchmark contract`,
        ];
  const statusLines: Record<Exclude<RegressionReport["status"], "scored">, readonly string[]> = {
    "below-min-promo": [
      `status: skipped — promotions (${String(rd.promotions)}) below minPromo (${String(rd.minPromo)}). Pass --min-promo 0 or --with-evals to override.`,
    ],
    "ablation-needed": [
      `status: ablation required — benchmark ${rd.bench?.name ?? rd.inferredBench ?? "unknown"}${rd.bench === null && rd.store === null ? " (inferred; configure EVAL_RUNNER or --store)" : ""} has no paired external arm for promoted harness ${rd.promotedDigests.at(-1)?.slice(0, 8) ?? "none"}.`,
      `run first: ${rd.ablationCommand ?? ""}`,
      ...diagnosticNote,
    ],
    "no-bench": [
      "status: no external benchmark configured or paired arm found for this domain.",
      ...diagnosticNote,
    ],
  };
  if (report.status !== "scored") return [...header, ...statusLines[report.status], ...cohorts].join("\n");
  const pair = rd.pairedArm;
  const pct = (pts: number) => (report.maxTotal > 0 ? ((100 * pts) / report.maxTotal).toFixed(1) : "0.0");
  const baseLabel = pair?.baselineTier ?? "baseline";
  const crit =
    report.builtCriteria !== UNKNOWN || report.baselineCriteria !== UNKNOWN
      ? ` | criteria ${report.builtCriteria} vs ${report.baselineCriteria}`
      : "";
  const dropped =
    report.droppedBaselineTasks.length > 0
      ? ` | dropped ${String(report.droppedBaselineTasks.length)} undelivered baseline task(s)`
      : "";
  return [
    ...header,
    `benchmark: ${rd.bench?.name ?? "local"} | pair: ${pair?.arm ?? ""} (${pair?.builtTier ?? "builtSolver"}) vs ${pair?.baselineArm ?? ""} (${baseLabel}, ${pair?.runtime ?? ""}, harness ${pair?.harness.slice(0, 8) ?? ""})`,
    ...diagnosticNote,
    `internal starter read: ${report.internalStarterSummary}`,
    `score: ${String(report.builtTotal)}/${String(report.maxTotal)} (${pct(report.builtTotal)}%) vs ${String(report.baselineTotal)}/${String(report.maxTotal)} (${pct(report.baselineTotal)}%) | delta ${signed(report.delta)} | W-L-T ${String(report.wins)}-${String(report.losses)}-${String(report.ties)}${crit}${dropped}`,
    `spend: built $${(report.builtSolveUsd + report.builtJudgeUsd).toFixed(2)} (solve $${report.builtSolveUsd.toFixed(2)}, judge $${report.builtJudgeUsd.toFixed(2)}) | ${baseLabel} $${(report.baselineSolveUsd + report.baselineJudgeUsd).toFixed(2)} (solve $${report.baselineSolveUsd.toFixed(2)}, judge $${report.baselineJudgeUsd.toFixed(2)})`,
    `harness guide: ${report.guideBytes === null ? "unavailable locally" : `${String(report.guideBytes)} B`}`,
    "",
    "## Per-task deltas (regressions and improvements; equal tasks summarized)",
    ...report.tasks.map((r) => {
      const fmtCut = (count: number, unknown: boolean) => (unknown ? "?" : String(count));
      const cuts =
        r.builtCuts > 0 || r.baselineCuts > 0 || r.builtCutUnknown || r.baselineCutUnknown
          ? ` | cuts built=${fmtCut(r.builtCuts, r.builtCutUnknown)} ${baseLabel}=${fmtCut(r.baselineCuts, r.baselineCutUnknown)}`
          : "";
      const misses =
        r.delta < 0
          ? ` | built misses: ${formatMisses(r.builtRubricMisses)}`
          : r.delta > 0
            ? ` | ${baseLabel} misses: ${formatMisses(r.baselineRubricMisses)}`
            : " | tied";
      const tools =
        r.delta === 0 || report.tools.length === 0
          ? ""
          : ` | tools: ${r.builtToolsUsed.join(", ") || "none"}`;
      return `  ${r.task}: ${String(r.builtPoints)}/${String(r.total)} vs ${String(r.baselinePoints)}/${String(r.total)} (${signed(r.delta)})${cuts}${misses}${tools}`;
    }),
    "",
    `## Toolchain transfer (.toolchain/bin: campaign solves=${String(report.campaignSolveCount)}, external trajs=${String(report.externalTrajCount)}, wins=${String(report.wins)}, losses=${String(report.losses)})`,
    ...(report.tools.length === 0
      ? ["  no .toolchain/bin executables found in local campaign state"]
      : report.tools.map(
          (r) =>
            `  ${r.tool}: campaign ${String(r.campaignSolves)}/${String(report.campaignSolveCount)} solves | external ${String(r.externalTasks)}/${String(report.externalTrajCount)} tasks (wins ${String(r.externalWins)}/${String(report.wins)}, losses ${String(r.externalLosses)}/${String(report.losses)})`,
        )),
    ...cohorts,
  ].join("\n");
}
