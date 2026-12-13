import { openingOf } from "#src/campaign/opening.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { existsSync, lstatSync, readdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asNumber, asRecord, asString, isBoolean, isNumber, isString } from "#src/meta/json-shape.ts";
import type { JsonObject } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import {
  armExportProvenanceMatches,
  confirmLocksConsistent,
  criteriaOfDetails,
  DEFAULT_CUT_CAP,
  DEFAULT_JUDGE_EFFORT,
  deliveredTrajFile,
  inspectJudgeDetails,
  isRegularFileNoSymlink,
  isVerifiedTerminalUndelivered,
  lockMatchesRecords,
  pairLocksConsistent,
  readConditionLockSnapshot,
  standaloneArmExportOk,
  verifiedComparisonTerms,
  withheldConfirmationFor,
} from "./bench-locks.ts";
import type { ParsedConditionLock } from "./bench-locks.ts";
import {
  BARE_HARNESS_DIGEST,
  BASELINE_PREFIXES,
  baselineRecordProvenanceOk,
  campaignNameOf,
  CANONICAL_HARNESS_DIGEST,
  DEFAULT_BENCH_SOLVER,
  isBaselineArmName,
  isContainedRealDir,
  isContainedRegularFile,
  isNativeRuntime,
  isSafeStoredTaskId,
  matchesRuntimePrefix,
  type PairFilter,
  type SolverTier,
  taskFile,
} from "./bench-contract.ts";

export { deliveredTrajFile, standaloneArmExportOk };

export {
  BARE_HARNESS_DIGEST,
  baselineRecordProvenanceOk,
  benchMinPromo,
  CANONICAL_HARNESS_DIGEST,
  contractFilterFor,
  DEFAULT_PAIR_CAP_USD,
  isJobBenchTaskList,
  isNativeRuntime,
  JOBBENCH_CANONICAL,
  JOBBENCH_CANONICAL_MAX,
  JOBBENCH_FAIR_TASKS,
  JOBBENCH_TASKS,
  NATIVE_RUNTIME,
  requiredBenchTasks,
  taskFile,
  validateArmName,
} from "./bench-contract.ts";
export type { PairFilter, SolverTier } from "./bench-contract.ts";

export {
  armRubricKey,
  criteriaFromRubrics,
  criteriaOfDetails,
  DEFAULT_JUDGE_EFFORT,
  formatCriteria,
  isAbsentOrEmptyRealDir,
  isRealDirNoSymlink,
  isRegularFileNoSymlink,
  isTerminalSolverOutcome,
  isVerifiedTerminalUndelivered,
  JUDGE_DETAILS_FILE,
  lockMatchesRecords,
  pairLocksConsistent,
  pairRubricKey,
  parseConditionLockRaw,
  readConditionLockSnapshot,
  resolveJudgeDetailsFile,
  shortInstrumentTag,
  summaryOutputMatchesMeta,
  verifiedComparisonTerms,
  withheldConfirmationFor,
} from "./bench-locks.ts";

export interface BenchRecord {
  readonly arm: string;
  readonly task: string;
  readonly label: string;
  readonly harness: string;
  readonly portableHarness: string | null;
  readonly runtime: string;
  readonly cap: number;
  readonly tier: SolverTier;
  readonly points: number;
  readonly total: number;
  readonly criteriaPassed: number | null;
  readonly criteriaTotal: number | null;
  readonly rubricsPassed: number | null;
  readonly rubricsTotal: number | null;
  readonly solveUsd: number;
  readonly solveUsdKnown: boolean;
  readonly judgeUsd: number;
  readonly judgeUsdKnown: boolean;
  readonly seconds: number;
  readonly cutCount: number;
  readonly cutUnknown: boolean;
  readonly cutKnown: boolean;
  readonly peekedCount: number;
  readonly peekedKnown: boolean;
  readonly delivered: boolean;
  readonly deliveredKnown: boolean;
  readonly terminalOutcome: string | null;
  readonly fileMatchesTask: boolean;
  readonly labelValid: boolean;
  readonly scoreValid: boolean;
  readonly campaign: string | null;
  readonly buildOf: string | null;
  readonly buildUsd: number | null;
  readonly buildValid: boolean;
  readonly rubricHash: string | null;
  readonly judgeHash: string | null;
}

export interface PairedBenchArm {
  readonly arm: string;
  readonly baselineArm: string;
  readonly builtTier: SolverTier;
  readonly baselineTier: SolverTier;
  readonly harness: string;
  readonly uniformHarness: boolean;
  readonly validRecords: boolean;
  readonly baselineProvenanceValid: boolean;
  readonly runtime: string;
  readonly baselineRuntime: string;
  readonly sharedTasks: readonly string[];
  readonly droppedBaselineTasks: readonly string[];
  readonly built: readonly BenchRecord[];
  readonly baseline: readonly BenchRecord[];
}

export function hasValidBuiltProvenance(records: readonly BenchRecord[]): boolean {
  if (records.length === 0) return false;
  const campaigns = new Set<string>();
  const origins = new Set<string>();
  let seenUsd: number | null = null;
  for (const rec of records) {
    if (!rec.buildValid || rec.campaign === null || rec.buildOf === null || rec.buildOf.trim() === "") {
      return false;
    }
    if (rec.buildUsd !== null) {
      if (seenUsd !== null && Math.abs(rec.buildUsd - seenUsd) > 1e-6) return false;
      seenUsd = rec.buildUsd;
    }
    campaigns.add(rec.campaign);
    origins.add(rec.buildOf);
  }
  return campaigns.size === 1 && origins.size === 1;
}

const RUNTIME_TOKEN = /^[a-z0-9][a-z0-9._-]*$/u;
const SOLVER_TOKEN = /^[^\s@,()]+$/u;
const EFFORT_TOKEN = /^[a-z0-9._-]+$/u;

export function conditionMetaValid(raw: JsonObject): boolean {
  if (raw.runtime !== undefined && (!isString(raw.runtime) || !RUNTIME_TOKEN.test(raw.runtime))) return false;
  if (raw.solver !== undefined && (!isString(raw.solver) || !SOLVER_TOKEN.test(raw.solver))) return false;
  for (const key of ["effort", "judgeEffort"] as const) {
    const value = raw[key];
    if (value !== undefined && (!isString(value) || !EFFORT_TOKEN.test(value))) return false;
  }
  if (
    raw.rubricHash !== undefined &&
    (!isString(raw.rubricHash) || raw.rubricHash.trim() === "" || /\s/u.test(raw.rubricHash))
  ) {
    return false;
  }
  const { cap } = raw;
  return cap === undefined || (isNumber(cap) && Number.isSafeInteger(cap) && cap > 0);
}

export function conditionOf(raw: JsonObject): string {
  const runtime = isString(raw.runtime) ? raw.runtime : "claude-code";
  const solver = `${isString(raw.solver) ? raw.solver : ""}${isString(raw.effort) ? `@${raw.effort}` : ""}`;
  const base = solver === "" ? runtime : `${runtime} (${solver})`;
  const judged = isString(raw.judgeEffort) ? `${base}, judged at ${raw.judgeEffort}` : base;
  return isNumber(raw.cap) && raw.cap !== DEFAULT_CUT_CAP ? `${judged}, cap ${String(raw.cap)}` : judged;
}

function benchConditionFor(
  solver: { readonly model: string; readonly effort: string } | null,
  judgeEffort = DEFAULT_JUDGE_EFFORT,
): string {
  const custom =
    solver !== null &&
    (solver.model !== DEFAULT_BENCH_SOLVER.model || solver.effort !== DEFAULT_BENCH_SOLVER.effort);
  return conditionOf({
    runtime: "pi-durable",
    ...(custom ? { solver: solver.model, effort: solver.effort } : {}),
    ...(judgeEffort !== DEFAULT_JUDGE_EFFORT ? { judgeEffort } : {}),
  });
}

export function expectedBenchCondition(events: readonly LogEvent[], judgeEffort?: string): string {
  return benchConditionFor(openingOf(events)?.solver ?? null, judgeEffort ?? DEFAULT_JUDGE_EFFORT);
}

export function solverTierOf(record: Pick<BenchRecord, "arm" | "buildOf">): SolverTier {
  const origin = record.buildOf?.trim() ?? "";
  if (origin === "base") return "bareSolver";
  if (origin === "starter") return "baseStarter";
  if (origin !== "") return "builtSolver";
  if (record.arm === "base" || record.arm.startsWith("base-") || record.arm.startsWith("bare-")) {
    return "bareSolver";
  }
  return record.arm.startsWith("starter-") ? "baseStarter" : "builtSolver";
}

function readJsonRecord(file: string): JsonObject | null {
  if (!isRegularFileNoSymlink(file)) return null;
  try {
    return asRecord(capturedJsonParse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

export function uniformRuntime(records: readonly Pick<BenchRecord, "runtime">[]): string | null {
  const runtimes = new Set(records.map(({ runtime }) => runtime));
  return runtimes.size === 1 ? (records[0]?.runtime ?? null) : null;
}

export const hasOneBefore = (task: string): boolean => !task.endsWith("/task1");
export const isCut = (record: Pick<BenchRecord, "cutCount" | "cutUnknown">): boolean =>
  record.cutUnknown || record.cutCount > 0;

function parseBuildMeta(rawBuild: unknown): {
  readonly buildOf: string | null;
  readonly buildUsd: number | null;
  readonly buildValid: boolean;
} {
  if (rawBuild === undefined || rawBuild === null) {
    return { buildOf: null, buildUsd: null, buildValid: true };
  }
  const buildRec = asRecord(rawBuild);
  if (buildRec === null) return { buildOf: null, buildUsd: null, buildValid: false };
  const buildOf = asString(buildRec.of);
  const rawBuildUsd = buildRec.usd;
  const buildUsd =
    isNumber(rawBuildUsd) && Number.isFinite(rawBuildUsd) && rawBuildUsd >= 0 ? rawBuildUsd : null;
  const ofValid = buildRec.of === undefined || (isString(buildRec.of) && buildRec.of.trim() !== "");
  const usdValid = rawBuildUsd === undefined || rawBuildUsd === null || buildUsd !== null;
  return { buildOf, buildUsd, buildValid: ofValid && usdValid };
}

export function parseBenchRecordFromRaw(
  armDir: string,
  fileName: string,
  raw: JsonObject | null,
  options?: {
    readonly datasetDir?: string | undefined;
    readonly hasLock?: boolean | undefined;
    readonly probeState?: "ok" | "missing" | "bad" | undefined;
    readonly probeJudgeHash?: string | null | undefined;
  },
): BenchRecord | null {
  const { datasetDir, hasLock, probeState, probeJudgeHash } = options ?? {};
  if (
    raw === null ||
    !conditionMetaValid(raw) ||
    !isString(raw.arm) ||
    raw.arm !== armDir ||
    !isString(raw.task) ||
    !isSafeStoredTaskId(raw.task) ||
    !isNumber(raw.points) ||
    !isNumber(raw.total)
  ) {
    return null;
  }
  const arm = raw.arm;
  const runtime = conditionOf(raw);
  const cap = isNumber(raw.cap) ? raw.cap : DEFAULT_CUT_CAP;
  const evalLabel = `${arm}__${raw.task.replace("/", "__")}`;
  const detailsInfo = inspectJudgeDetails(raw, {
    datasetDir,
    evalLabel,
    cap,
    runtime,
    hasLock,
    probeState,
    probeJudgeHash,
  });
  const portableValid =
    raw.portableHarness === undefined ||
    (isString(raw.portableHarness) && CANONICAL_HARNESS_DIGEST.test(raw.portableHarness));
  const scoreValid =
    Number.isFinite(raw.points) &&
    Number.isFinite(raw.total) &&
    raw.total > 0 &&
    raw.points >= 0 &&
    raw.points <= raw.total &&
    portableValid &&
    detailsInfo.ok;
  const label = isString(raw.label) ? raw.label : "";
  const labelValid = !isNativeRuntime(runtime)
    ? raw.label === undefined || isString(raw.label)
    : isString(raw.label) && raw.label === evalLabel;
  const { buildOf, buildUsd, buildValid } = parseBuildMeta(raw.build);
  const detailCriteria =
    datasetDir === undefined
      ? ([null, null] as const)
      : criteriaOfDetails(datasetDir, raw.task, label, evalLabel);
  const [criteriaPassed, criteriaTotal] =
    detailCriteria[0] !== null && detailCriteria[1] !== null
      ? detailCriteria
      : isNumber(raw.criteriaPassed) && isNumber(raw.criteriaTotal)
        ? ([raw.criteriaPassed, raw.criteriaTotal] as const)
        : ([null, null] as const);
  const solveUsd =
    isNumber(raw.solveUsd) && Number.isFinite(raw.solveUsd) && raw.solveUsd >= 0 ? raw.solveUsd : null;
  const judgeUsd =
    isNumber(raw.judgeUsd) && Number.isFinite(raw.judgeUsd) && raw.judgeUsd >= 0 ? raw.judgeUsd : null;
  return {
    arm,
    task: raw.task,
    label,
    harness: isString(raw.harness) ? raw.harness : "",
    portableHarness: asString(raw.portableHarness),
    runtime,
    cap,
    tier: solverTierOf({ arm, buildOf }),
    points: raw.points,
    total: raw.total,
    criteriaPassed,
    criteriaTotal,
    rubricsPassed: asNumber(raw.passed),
    rubricsTotal: asNumber(raw.rubrics),
    solveUsd: solveUsd ?? 0,
    solveUsdKnown: solveUsd !== null,
    judgeUsd: judgeUsd ?? 0,
    judgeUsdKnown: judgeUsd !== null,
    seconds: isNumber(raw.seconds) ? raw.seconds : 0,
    cutCount: Array.isArray(raw.cut) ? raw.cut.length : 0,
    cutUnknown: raw.cut === null,
    cutKnown: Array.isArray(raw.cut) || raw.cut === null,
    peekedCount: Array.isArray(raw.peeked) ? raw.peeked.length : 0,
    peekedKnown: Array.isArray(raw.peeked),
    delivered: isBoolean(raw.delivered) ? raw.delivered : true,
    deliveredKnown: isBoolean(raw.delivered),
    terminalOutcome: isVerifiedTerminalUndelivered(raw) ? asString(raw.terminalOutcome) : null,
    fileMatchesTask: taskFile(raw.task) === fileName,
    labelValid,
    scoreValid,
    campaign: campaignNameOf(buildOf),
    buildOf,
    buildUsd,
    buildValid,
    rubricHash: asString(raw.rubricHash),
    judgeHash: detailsInfo.judgeHash,
  };
}

export function judgedFilesByArm(store: string): Map<string, readonly string[]> {
  const root = join(store, "judged");
  const rootStat = lstatSync(root, { throwIfNoEntry: false });
  if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return new Map();
  return new Map(
    readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name)
      .toSorted()
      .map((arm) => [
        arm,
        readdirSync(join(root, arm))
          .filter((file) => file.endsWith(".json"))
          .toSorted(),
      ]),
  );
}

export function readJudgedStoreSnapshot(store: string): {
  readonly records: BenchRecord[];
  readonly fileCounts: ReadonlyMap<string, number>;
} {
  const root = join(store, "judged");
  const dataset = join(store, "dataset");
  const byArm = judgedFilesByArm(store);
  const metaDir = join(store, "judged-meta");
  const metaDirStat = lstatSync(metaDir, { throwIfNoEntry: false });
  const metaDirOk = metaDirStat !== undefined && !metaDirStat.isSymbolicLink() && metaDirStat.isDirectory();
  const fileCounts = new Map<string, number>();
  const records: BenchRecord[] = [];
  for (const [arm, files] of byArm) {
    fileCounts.set(arm, files.length);
    const hasLock =
      metaDirOk && lstatSync(join(metaDir, `${arm}.condition.json`), { throwIfNoEntry: false }) !== undefined;
    for (const file of files) {
      const parsed = parseBenchRecordFromRaw(arm, file, readJsonRecord(join(root, arm, file)), {
        datasetDir: dataset,
        hasLock,
      });
      if (parsed !== null) records.push(parsed);
    }
  }
  return { records, fileCounts };
}

export function readJudgedStore(store: string): BenchRecord[] {
  return readJudgedStoreSnapshot(store).records;
}

const baselineCandidates = (byArm: ReadonlyMap<string, readonly unknown[]>, label: string): string[] =>
  BASELINE_PREFIXES.map((prefix) => `${prefix}${label}`).filter((candidate) => byArm.has(candidate));

export const isScoredBenchOutcome = (
  rec: Pick<BenchRecord, "delivered" | "terminalOutcome" | "points">,
): boolean => rec.delivered || (rec.terminalOutcome !== null && rec.points === 0);

function matchesPairFilter(pair: PairedBenchArm, filter: PairFilter): boolean {
  if (filter.requireValid !== false && (!pair.uniformHarness || !pair.validRecords)) return false;
  if (filter.arm !== undefined && pair.arm !== filter.arm) return false;
  if (filter.harness !== undefined && pair.harness !== filter.harness) return false;
  if (
    filter.expectedCampaign !== undefined &&
    !pair.built.every((rec) => rec.campaign === filter.expectedCampaign)
  ) {
    return false;
  }
  if (filter.requireSameRuntime === true && pair.runtime !== pair.baselineRuntime) return false;
  if (filter.runtimePrefix !== undefined && !matchesRuntimePrefix(pair.runtime, filter.runtimePrefix)) {
    return false;
  }
  if (filter.expectedRuntime !== undefined && pair.runtime !== filter.expectedRuntime) return false;
  if (filter.baselineTier !== undefined && pair.baselineTier !== filter.baselineTier) return false;
  const hasOutcome = (rec: BenchRecord): boolean => rec.deliveredKnown && isScoredBenchOutcome(rec);
  if (
    filter.requireDeliveredFlag === true &&
    (pair.built.some((rec) => !hasOutcome(rec)) || pair.baseline.some((rec) => !hasOutcome(rec)))
  ) {
    return false;
  }
  if (
    filter.requireCleanMetadata === true &&
    (!pair.baselineProvenanceValid ||
      !hasValidBuiltProvenance(pair.built) ||
      !pair.built.every(
        (rec) =>
          rec.labelValid && CANONICAL_HARNESS_DIGEST.test(rec.harness) && rec.harness !== BARE_HARNESS_DIGEST,
      ) ||
      !pair.baseline.every((rec) => rec.labelValid) ||
      [...pair.built, ...pair.baseline].some(
        (rec) =>
          !rec.cutKnown ||
          !rec.peekedKnown ||
          rec.peekedCount > 0 ||
          !rec.solveUsdKnown ||
          !rec.judgeUsdKnown,
      ))
  ) {
    return false;
  }
  if (
    filter.canonicalTotals !== undefined &&
    [...pair.built, ...pair.baseline].some((rec) => filter.canonicalTotals?.get(rec.task) !== rec.total)
  ) {
    return false;
  }
  if (filter.requiredTasks !== undefined) {
    const shared = new Set(pair.sharedTasks);
    if (!filter.requiredTasks.every((task) => shared.has(task))) return false;
    if (filter.requireExactTasks === true && pair.sharedTasks.length !== filter.requiredTasks.length) {
      return false;
    }
  }
  return true;
}

function baselineProvenanceOk(
  baselineAll: readonly BenchRecord[],
  baselineTier: SolverTier,
  lead: BenchRecord,
): boolean {
  const leadEffective = lead.portableHarness ?? lead.harness;
  return baselineAll.every((rec) =>
    baselineRecordProvenanceOk(rec, {
      tier: baselineTier,
      requireCanonicalNative: true,
      leadHarness: lead.harness,
      leadEffective,
    }),
  );
}

export function pairedArmsOf(records: readonly BenchRecord[], filter: PairFilter = {}): PairedBenchArm[] {
  const byArm = Map.groupBy(records, ({ arm }) => arm);
  const pairs: PairedBenchArm[] = [];
  for (const [arm, own] of [...byArm.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    if (isBaselineArmName(arm) || own.some((rec) => rec.tier !== "builtSolver")) continue;
    const ownRuntime = uniformRuntime(own);
    if (ownRuntime === null) continue;
    const ownUniformHarness =
      new Set(own.map(({ harness }) => harness)).size === 1 &&
      new Set(own.map((rec) => rec.portableHarness ?? rec.harness)).size === 1;
    const ownByTask = new Map(own.map((rec) => [rec.task, rec]));
    const ownUnique = ownByTask.size === own.length;
    const candidates: PairedBenchArm[] = [];
    for (const baselineArm of baselineCandidates(byArm, arm)) {
      const baselineAll = byArm.get(baselineArm);
      const baseRuntime = baselineAll === undefined ? null : uniformRuntime(baselineAll);
      if (baselineAll === undefined || baseRuntime === null) continue;
      const baselineByTask = new Map(baselineAll.map((rec) => [rec.task, rec]));
      const baseUnique = baselineByTask.size === baselineAll.length;
      const droppedBaselineTasks = own
        .filter((rec) => {
          const base = baselineByTask.get(rec.task);
          return base !== undefined && !isScoredBenchOutcome(base);
        })
        .map((rec) => rec.task)
        .toSorted();
      const sharedTasks = own
        .filter((rec) => {
          const base = baselineByTask.get(rec.task);
          return (
            isScoredBenchOutcome(rec) &&
            base !== undefined &&
            isScoredBenchOutcome(base) &&
            base.total === rec.total
          );
        })
        .map((rec) => rec.task)
        .toSorted();
      if (sharedTasks.length === 0) continue;
      const built = sharedTasks.flatMap((t) => ownByTask.get(t) ?? []);
      const baseline = sharedTasks.flatMap((t) => baselineByTask.get(t) ?? []);
      const [lead, baselineLead] = [built[0], baseline[0]];
      if (lead === undefined || baselineLead === undefined) continue;
      const baselineUniform =
        baselineAll.every((rec) => rec.tier === baselineLead.tier) &&
        new Set(baselineAll.map(({ harness }) => harness)).size === 1 &&
        new Set(baselineAll.map((rec) => rec.portableHarness ?? rec.harness)).size === 1;
      const baselineProvenanceValid = baselineProvenanceOk(baselineAll, baselineLead.tier, lead);
      const rubricConsistent = built.every((rec, idx) => {
        const other = baseline[idx];
        return (
          other !== undefined &&
          (rec.rubricHash === null && other.rubricHash === null
            ? true
            : rec.rubricHash !== null && rec.rubricHash === other.rubricHash)
        );
      });
      const validRecords =
        ownUnique &&
        baseUnique &&
        baselineUniform &&
        rubricConsistent &&
        own.every((rec) => rec.fileMatchesTask && rec.scoreValid && rec.buildValid) &&
        baselineAll.every((rec) => rec.fileMatchesTask && rec.scoreValid && rec.buildValid);
      const pair: PairedBenchArm = {
        arm,
        baselineArm,
        builtTier: lead.tier,
        baselineTier: baselineLead.tier,
        harness: lead.harness,
        uniformHarness: ownUniformHarness,
        validRecords,
        baselineProvenanceValid,
        runtime: ownRuntime,
        baselineRuntime: baseRuntime,
        sharedTasks,
        droppedBaselineTasks,
        built,
        baseline,
      };
      if (matchesPairFilter(pair, filter)) candidates.push(pair);
    }
    candidates.sort(
      (a, b) =>
        Number(b.runtime === b.baselineRuntime) - Number(a.runtime === a.baselineRuntime) ||
        b.sharedTasks.length - a.sharedTasks.length ||
        Number(b.baselineTier === "bareSolver") - Number(a.baselineTier === "bareSolver"),
    );
    if (candidates[0] !== undefined) pairs.push(candidates[0]);
  }
  return pairs;
}

function readCompleteSideLock(
  out: string,
  side: string,
  tasks: readonly string[],
): {
  readonly lock: ParsedConditionLock;
  readonly totals: Map<string, number>;
} | null {
  const dataset = join(out, "dataset");
  if (!isContainedRealDir(out, ["judged", side])) return null;
  const judgedDir = join(out, "judged", side);
  const lock = readConditionLockSnapshot(out, side);
  if (lock === null || lock === "corrupt") return null;
  const parsedRows: BenchRecord[] = [];
  const totals = new Map<string, number>();
  for (const task of tasks) {
    if (!isSafeStoredTaskId(task)) return null;
    const file = taskFile(task);
    if (!isContainedRegularFile(out, ["judged", side, file])) return null;
    const full = join(judgedDir, file);
    const raw = readJsonRecord(full);
    if (raw === null) return null;
    const parsed = parseBenchRecordFromRaw(side, file, raw, { datasetDir: dataset, hasLock: true });
    if (
      parsed === null ||
      !parsed.fileMatchesTask ||
      !parsed.scoreValid ||
      !parsed.labelValid ||
      !parsed.buildValid ||
      !parsed.deliveredKnown ||
      !isScoredBenchOutcome(parsed) ||
      !parsed.peekedKnown ||
      parsed.peekedCount > 0
    ) {
      return null;
    }
    parsedRows.push(parsed);
    totals.set(task, parsed.total);
  }
  return lockMatchesRecords(lock, side, parsedRows, tasks) ? { lock, totals } : null;
}

function scanComparisonFolders(
  out: string,
  onValid: (folder: string, raw: JsonObject, compId: string, sides: readonly string[]) => void,
): void {
  const compsDir = join(out, "comparisons");
  const compsStat = lstatSync(compsDir, { throwIfNoEntry: false });
  if (compsStat === undefined) return;
  if (compsStat.isSymbolicLink() || !compsStat.isDirectory()) {
    throw new Error(`${compsDir}: comparisons root is not a real directory; refusing to disclose grades`);
  }
  for (const entry of readdirSync(compsDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const folder = join(compsDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`${folder}: symlinked comparison registration; refusing to disclose grades`);
    }
    if (!entry.isDirectory()) continue;
    const raw = verifiedComparisonTerms(folder);
    if (raw === null) continue;
    if (raw === "corrupt") {
      throw new Error(`${folder}: corrupt or incomplete comparison terms; refusing to disclose grades`);
    }
    if (raw.confirm !== true) continue;
    const sides = Array.isArray(raw.sides) ? raw.sides.filter(isString) : [];
    const compId = isString(raw.id) && raw.id !== "" ? raw.id : entry.name;
    onValid(folder, raw, compId, sides);
  }
}

export function registeredBlindConfirmSides(out: string): Map<string, string> {
  const registered = new Map<string, string>();
  scanComparisonFolders(out, (_folder, _raw, compId, sides) => {
    for (const side of sides) registered.set(side, compId);
  });
  return registered;
}

export function incompleteBlindConfirmSides(out: string): Map<string, string> {
  const withheld = new Map<string, string>();
  scanComparisonFolders(out, (folder, raw, compId, sides) => {
    const tasks = Array.isArray(raw.tasks) ? raw.tasks.filter(isString) : [];
    const locks = new Map<string, ParsedConditionLock>();
    const totalsBySide = new Map<string, Map<string, number>>();
    let complete = sides.length > 0 && tasks.length > 0;
    if (complete) {
      for (const side of sides) {
        const sideInfo = readCompleteSideLock(out, side, tasks);
        if (sideInfo === null) {
          complete = false;
          break;
        }
        locks.set(side, sideInfo.lock);
        totalsBySide.set(side, sideInfo.totals);
      }
    }
    if (!complete || !confirmLocksConsistent(folder, raw, locks, sides, { tasks, totalsBySide })) {
      for (const side of sides) withheld.set(side, compId);
    }
  });
  return withheld;
}

export function localExportProvenanceMatches(
  store: string,
  pair: PairedBenchArm,
  requireTree = false,
): boolean {
  const [ownLock, baseLock] = [
    readConditionLockSnapshot(store, pair.arm),
    readConditionLockSnapshot(store, pair.baselineArm),
  ];
  const isHistorical =
    ownLock === null &&
    baseLock === null &&
    [...pair.built, ...pair.baseline].every((rec) => rec.rubricHash === null);
  const needTree =
    requireTree || !isHistorical || existsSync(join(store, "trees")) || existsSync(join(store, "dataset"));
  const opts = { isHistorical, requireTree: needTree };
  return (
    armExportProvenanceMatches(store, pair.arm, pair.harness, pair.built, opts) &&
    armExportProvenanceMatches(store, pair.baselineArm, pair.baseline[0]?.harness ?? "", pair.baseline, opts)
  );
}

export function qualifiedPairsInStore(store: string, filter: PairFilter = {}): PairedBenchArm[] {
  const byArmFiles = judgedFilesByArm(store);
  const withheld = registeredBlindConfirmSides(store);
  const records = readJudgedStore(store).filter(
    (rec) => withheldConfirmationFor(withheld, rec.arm) === undefined,
  );
  const validByArm = Map.groupBy(records, ({ arm }) => arm);
  const strictCounts = filter.requireExactTasks === true;
  return pairedArmsOf(records, filter).filter((pair) => {
    if (!pairLocksConsistent(store, pair)) return false;
    if (!localExportProvenanceMatches(store, pair, filter.requireCleanMetadata === true)) return false;
    if (!strictCounts) return true;
    const ownFiles = byArmFiles.get(pair.arm)?.length ?? 0;
    const baseFiles = byArmFiles.get(pair.baselineArm)?.length ?? 0;
    const ownValid = validByArm.get(pair.arm)?.length ?? 0;
    const baseValid = validByArm.get(pair.baselineArm)?.length ?? 0;
    return (
      ownValid === ownFiles &&
      baseValid === baseFiles &&
      ownValid === pair.sharedTasks.length &&
      baseValid === pair.sharedTasks.length
    );
  });
}
