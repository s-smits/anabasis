import { formatTally } from "#skills/main/print.ts";
import { climbReportData } from "#src/campaign/climb.ts";
import { summarizeSolvePrograms } from "#src/kernel/call-programs.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { AGENT_DIR, GUIDE_FILE, TOOL_TREE_DIR } from "#src/meta/bundle-layout.ts";
import { existsSync, readdirSync, readFileSync, statSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString } from "#src/meta/json-shape.ts";
import { dirname, join } from "#src/meta/path.ts";
import { median } from "#src/meta/tally.ts";
import {
  armFaults,
  type BenchRecord,
  formatCriteria,
  hasOneBefore,
  isCut,
  JOBBENCH_CANONICAL_MAX,
  JOBBENCH_TASKS,
  pairedArmsOf,
  type PairedBenchArm,
  pairInstrumentFaults,
  readJudgedStoreSnapshot,
  type SolverTier,
  type StoreSnapshot,
} from "../runs/bench-store.ts";
import { indexOf } from "./folds.ts";
import type { DomainReadiness } from "./trajectory.ts";

interface CohortArmRow {
  readonly arm: string;
  readonly harness: string;
  readonly flags: readonly string[];
  readonly builtTotal: number;
  readonly baselineTotal: number;
  readonly maxTotal: number;
  readonly delta: number;
  readonly builtCriteria: string;
  readonly baselineCriteria: string;
  readonly builtSolveUsd: number;
  readonly baselineSolveUsd: number;
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
  readonly uncutBuilt: number;
  readonly uncutBaseline: number;
  readonly uncutMax: number;
  readonly uncutDelta: number;
  readonly builtCuts: number;
  readonly baselineCuts: number;
}

interface RuntimeCohort {
  readonly runtime: string;
  readonly baselineTier: SolverTier;
  readonly fullTaskCount: number;
  readonly uncutTaskCount: number;
  readonly rows: readonly CohortArmRow[];
  readonly baselineAllRange: readonly [number, number] | null;
  readonly baselineUncutRange: readonly [number, number] | null;
  readonly medianAllDelta: number | null;
  readonly medianUncutDelta: number | null;
  readonly bestByDelta: CohortArmRow | null;
  readonly bestByRaw: CohortArmRow | null;
  readonly targetVerdict: string | null;
}

interface RubricMiss {
  readonly index: number;
  readonly weight: number;
  readonly passed: number;
  readonly total: number;
}

interface TaskDelta {
  readonly task: string;
  readonly builtPoints: number;
  readonly baselinePoints: number;
  readonly total: number;
  readonly delta: number;
  readonly builtCuts: number;
  readonly baselineCuts: number;
  readonly builtRubricMisses: readonly RubricMiss[];
  readonly baselineRubricMisses: readonly RubricMiss[];
  readonly builtToolsUsed: readonly string[];
}

interface ToolTransferRow {
  readonly tool: string;
  readonly campaignSolves: number;
  readonly externalTasks: number;
  readonly externalWins: number;
  readonly externalLosses: number;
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
  readonly tools: readonly ToolTransferRow[];
  readonly campaignSolveCount: number;
  readonly externalTrajCount: number;
  readonly cohorts: readonly RuntimeCohort[];
}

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
  if (k === 0) {
    return { k: 0, mean: null, sd: null, se: null, range: null, halfWidth: null, lower: null, upper: null };
  }
  const mean = values.reduce((s, v) => s + v, 0) / k;
  const range: readonly [number, number] = [Math.min(...values), Math.max(...values)];
  if (k < 2) {
    return { k, mean, sd: null, se: null, range, halfWidth: null, lower: null, upper: null };
  }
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
    if (a === undefined) {
      continue;
    }
    if (b.points > a.points) {
      wins += 1;
    } else if (b.points < a.points) {
      losses += 1;
    } else {
      ties += 1;
    }
  }
  return { wins, losses, ties };
}

function cohortVerdict(
  target: CohortArmRow | undefined,
  baselines: readonly number[],
  tier: SolverTier,
  best: CohortArmRow | null,
): string | null {
  if (target === undefined) {
    return null;
  }
  const band = baselineBand(baselines);
  if (band.k < 2 || band.mean === null || band.sd === null || band.halfWidth === null) {
    return `insufficient-baseline (k=${String(band.k)} same-runtime ${tier}; direction only)`;
  }
  const { k, mean, sd, halfWidth: w } = band;
  const label = `${tier} band ${(mean - w).toFixed(1)}–${(mean + w).toFixed(1)} (k=${String(k)}, mean ${mean.toFixed(1)}, s ${sd.toFixed(1)}, one-sided 10%)`;
  if (target.uncutBuilt > mean + w) {
    return `above ${label}`;
  }
  if (target.uncutBuilt < mean - w) {
    return `below ${label}`;
  }
  if (best !== null && best.uncutDelta - target.uncutDelta > w) {
    return `regressed vs best (${best.arm}, gap ${String(target.uncutDelta - best.uncutDelta)} > ${w.toFixed(0)}) within ${label}`;
  }
  return `within ${label}`;
}

function buildRuntimeCohort(options: {
  readonly store: string | null;
  readonly snap: StoreSnapshot | null;
  readonly runtime: string;
  readonly baselineTier: SolverTier;
  readonly pairs: readonly PairedBenchArm[];
  readonly targetArm: string | null;
  readonly isJobBench: boolean;
}): RuntimeCohort {
  const { store, snap, runtime, baselineTier, pairs, targetArm, isJobBench } = options;
  const fullTaskCount = isJobBench
    ? JOBBENCH_TASKS.length
    : Math.max(0, ...pairs.map((p) => p.sharedTasks.length));
  const full = pairs.filter((p) => p.sharedTasks.length === fullTaskCount);
  const [firstFull, ...restFull] = full;
  let common = firstFull === undefined ? [] : [...firstFull.sharedTasks];
  for (const p of restFull) common = common.filter((t) => p.sharedTasks.includes(t));
  const fair = new Set(
    common.filter(
      (t) =>
        hasOneBefore(t) &&
        full.every((p) => ![...p.built, ...p.baseline].some((r) => r.task === t && isCut(r))),
    ),
  );
  const rows: CohortArmRow[] = pairs.map((p) => {
    const [builtTotal, baselineTotal] = [sumBy(p.built, "points"), sumBy(p.baseline, "points")];
    const [uB, uBase] = [p.built.filter((r) => fair.has(r.task)), p.baseline.filter((r) => fair.has(r.task))];
    const [uncutBuilt, uncutBaseline] = [sumBy(uB, "points"), sumBy(uBase, "points")];
    const ownFaults =
      store !== null && snap !== null
        ? [
            ...armFaults(store, p.arm, snap.byArm.get(p.arm) ?? [], snap, {
              role: "built",
              requiredTasks: isJobBench ? JOBBENCH_TASKS : undefined,
              canonicalTotals: isJobBench ? JOBBENCH_CANONICAL_MAX : undefined,
            }),
            ...armFaults(store, p.baselineArm, snap.byArm.get(p.baselineArm) ?? [], snap, {
              role: "baseline",
              requiredTasks: isJobBench ? JOBBENCH_TASKS : undefined,
              canonicalTotals: isJobBench ? JOBBENCH_CANONICAL_MAX : undefined,
              leadHarness: p.harness,
            }),
            ...pairInstrumentFaults(p.built, p.baseline),
          ]
        : [];
    return {
      arm: p.arm,
      harness: p.harness,
      flags: [
        ...(p.sharedTasks.length < fullTaskCount
          ? [`partial ${String(p.sharedTasks.length)}/${String(fullTaskCount)}`]
          : []),
        ...(p.built.some((r) => r.peekedCount > 0) ? ["PEEKED"] : []),
        ...(p.droppedBaselineTasks.length > 0
          ? [`${String(p.droppedBaselineTasks.length)} undelivered-baseline dropped`]
          : []),
        ...ownFaults,
      ],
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
  return {
    runtime,
    baselineTier,
    fullTaskCount,
    uncutTaskCount: fair.size,
    rows,
    baselineAllRange: rangeOf(clean.map((r) => r.baselineTotal)),
    baselineUncutRange: rangeOf(clean.map((r) => r.uncutBaseline)),
    medianAllDelta: clean.length > 0 ? median(clean.map((r) => r.delta)) : null,
    medianUncutDelta: clean.length > 0 ? median(clean.map((r) => r.uncutDelta)) : null,
    bestByDelta,
    bestByRaw: clean.toSorted((a, b) => b.builtTotal - a.builtTotal)[0] ?? null,
    targetVerdict: cohortVerdict(
      targetArm === null ? undefined : clean.find((r) => r.arm === targetArm),
      clean.map((r) => r.uncutBaseline),
      baselineTier,
      bestByDelta,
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

function rubricMissesFor(store: string, arm: string, task: string): RubricMiss[] {
  const [group = "", name = "", extra] = task.split("/");
  if (extra !== undefined || name === "") {
    return [];
  }
  const dir = join(store, "dataset", group, name, "eval_result", `eval_${arm}__${group}__${name}`);
  const file = existsSync(dir) ? readdirSync(dir).find((e) => e.endsWith("_judge.json")) : undefined;
  const rubrics = file === undefined ? null : parseJsonSafe(readFileSync(join(dir, file), "utf8"))?.rubrics;
  return (Array.isArray(rubrics) ? rubrics : []).flatMap((entry, pos) => {
    const item = asRecord(entry);
    const res = asRecord(item?.result);
    if (item === null || res === null || res.passed === true) {
      return [];
    }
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
  if (obj === null) {
    return [];
  }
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
    const tDir = join(store, "dataset", group, name, "model_traj", `${arm}__${group}__${name}`);
    const latest = existsSync(tDir)
      ? readdirSync(tDir)
          .filter((e) => e.endsWith(".jsonl"))
          .toSorted()
          .at(-1)
      : undefined;
    if (latest === undefined) {
      continue;
    }
    trajCount += 1;
    if (toolNames.length === 0) {
      continue;
    }
    const cmds = readFileSync(join(tDir, latest), "utf8")
      .split("\n")
      .flatMap(commandsInLine)
      .map((command) => ({ tool: "bash", args: { command }, isError: false }));
    const used = summarizeSolvePrograms(cmds, toolNames)
      .filter((row) => row.substantiveCalls > 0)
      .map((row) => row.name);
    byTask.set(task, used);
    for (const t of used) {
      counts.set(t, (counts.get(t) ?? 0) + 1);
    }
  }
  return { counts, byTask, trajCount };
}

function insideTools(
  traces: ReturnType<typeof indexOf>["traces"],
  solveIds: ReadonlySet<string>,
  toolNames: readonly string[],
): Map<string, number> {
  const grouped = Map.groupBy(
    traces.flatMap((c) => (c.seat === "solve" && c.part === "call" && solveIds.has(c.id) ? [c] : [])),
    (c) => c.id,
  );
  const counts = new Map<string, number>();
  for (const calls of grouped.values()) {
    for (const row of summarizeSolvePrograms(calls, toolNames)) {
      if (row.substantiveCalls > 0) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
    }
  }
  return counts;
}

function cohortsFor(readiness: DomainReadiness): RuntimeCohort[] {
  const snap = readiness.store === null ? null : readJudgedStoreSnapshot(readiness.store);
  const target = readiness.pairedArm;
  const sameRt = pairedArmsOf(
    snap?.records ?? [],
    (p) =>
      p.runtime === p.baselineRuntime &&
      (target === null || p.arm !== target.arm || p.baselineArm === target.baselineArm),
  );
  const grouped = Map.groupBy(sameRt, ({ runtime, baselineTier }) => `${runtime}\0${baselineTier}`);
  const isJobBench = readiness.inferredBench === "jobbench";
  const targetKey =
    readiness.pairedArm === null
      ? null
      : `${readiness.pairedArm.runtime}\0${readiness.pairedArm.baselineTier}`;
  return [...grouped.keys()]
    .toSorted((a, b) => (a === targetKey ? -1 : b === targetKey ? 1 : a.localeCompare(b)))
    .map((key) => {
      const g = grouped.get(key) ?? [];
      return buildRuntimeCohort({
        store: readiness.store,
        snap,
        runtime: g[0]?.runtime ?? "",
        baselineTier: g[0]?.baselineTier ?? "baseStarter",
        pairs: g,
        targetArm: key === targetKey ? (readiness.pairedArm?.arm ?? null) : null,
        isJobBench,
      });
    });
}

export function analyzeRegressions(
  readiness: DomainReadiness,
  events: readonly LogEvent[],
  campaignDir = dirname(readiness.log),
): RegressionReport {
  const cohorts = cohortsFor(readiness);
  if (!readiness.evalsActive) return emptyReport(readiness, cohorts, "below-min-promo");
  if (readiness.qualifiedPair === null || readiness.store === null) {
    return emptyReport(readiness, cohorts, readiness.ablationNeeded ? "ablation-needed" : "no-bench");
  }
  const pair = readiness.qualifiedPair;
  const { arm, baselineArm, harness } = pair;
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
  const indexed = indexOf(events);
  const solves = indexed.solves.filter((s) => s.harness === harness);
  const insideCounts = insideTools(indexed.traces, new Set(solves.map((s) => s.id)), toolNames);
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
  if (cohorts.length === 0) {
    return [];
  }
  const out = [
    "",
    "## Cross-version cohort backtrack (paired arms in store, stratified by runtime and baseline tier)",
  ];
  for (const c of cohorts) {
    const same = targetArm !== null && c.rows.some((r) => r.arm === targetArm);
    out.push(
      "",
      `### ${c.runtime} vs ${c.baselineTier}${same ? "" : " (other stratum — non-comparable reference)"} (${String(c.rows.length)} paired arms, full=${String(c.fullTaskCount)} tasks, fair-uncut=${String(c.uncutTaskCount)} tasks)`,
    );
    if (c.baselineAllRange !== null && c.baselineUncutRange !== null) {
      const [[aMin, aMax], [uMin, uMax]] = [c.baselineAllRange, c.baselineUncutRange];
      out.push(
        `  ${c.baselineTier} spread: all ${String(aMin)}–${String(aMax)} (span ${String(aMax - aMin)}) | fair-uncut ${String(uMin)}–${String(uMax)} (span ${String(uMax - uMin)})`,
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
    if (c.targetVerdict !== null) {
      out.push(`  target verdict: ${c.targetVerdict}`);
    }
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
  const cohorts = formatCohortLines(report.cohorts, rd.pairedArm?.arm ?? null);
  if (report.status !== "scored") {
    const detail =
      report.status === "below-min-promo"
        ? [
            `status: skipped — promotions (${String(rd.promotions)}) below minPromo (${String(rd.minPromo)}). Pass --min-promo 0 or --with-evals to override.`,
          ]
        : report.status === "ablation-needed"
          ? [
              `status: ablation required — benchmark ${rd.bench?.name ?? "unknown"} has no paired external arm for promoted harness ${rd.promotedDigests.at(-1)?.slice(0, 8) ?? "none"}.`,
              `run first: ${rd.ablationCommand ?? ""}`,
            ]
          : ["status: no external benchmark configured or paired arm found for this domain."];
    return [...header, ...detail, ...cohorts].join("\n");
  }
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
    `internal starter read: ${report.internalStarterSummary}`,
    `score: ${String(report.builtTotal)}/${String(report.maxTotal)} (${pct(report.builtTotal)}%) vs ${String(report.baselineTotal)}/${String(report.maxTotal)} (${pct(report.baselineTotal)}%) | delta ${signed(report.delta)} | W-L-T ${String(report.wins)}-${String(report.losses)}-${String(report.ties)}${crit}${dropped}`,
    `spend: built $${(report.builtSolveUsd + report.builtJudgeUsd).toFixed(2)} (solve $${report.builtSolveUsd.toFixed(2)}, judge $${report.builtJudgeUsd.toFixed(2)}) | ${baseLabel} $${(report.baselineSolveUsd + report.baselineJudgeUsd).toFixed(2)} (solve $${report.baselineSolveUsd.toFixed(2)}, judge $${report.baselineJudgeUsd.toFixed(2)})`,
    `harness guide: ${report.guideBytes === null ? "unavailable locally" : `${String(report.guideBytes)} B`}`,
    "",
    "## Per-task deltas (regressions and improvements; equal tasks summarized)",
    ...report.tasks.map((r) => {
      const cuts =
        r.builtCuts > 0 || r.baselineCuts > 0
          ? ` | cuts built=${String(r.builtCuts)} ${baseLabel}=${String(r.baselineCuts)}`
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
