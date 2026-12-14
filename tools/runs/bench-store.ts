import { existsSync, readdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import {
  asNumber,
  asRecord,
  asString,
  isBoolean,
  isNumber,
  isString,
  type JsonObject,
} from "#src/meta/json-shape.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { hasEscapingSymlinkInTree, isContainedRealDir } from "#src/meta/path-containment.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { compareCodeUnits, hashJsonValue } from "#src/meta/stable-json.ts";
import {
  BARE_HARNESS_DIGEST,
  BASELINE_PREFIXES,
  benchEligibilityOf,
  benchMinPromo,
  type BlindRegistry,
  CANONICAL_HARNESS_DIGEST,
  CONDITION_LOCK_FILE,
  type ConditionLock,
  conditionOf,
  criteriaFromRubrics,
  criteriaOfDetails,
  DEFAULT_JUDGE_EFFORT,
  DEFAULT_JUDGE_MODEL,
  DEFAULT_PAIR_CAP_USD,
  expectedBenchCondition,
  findJudgeDetailsIn,
  formatCriteria,
  hasOneBefore,
  isBaselineArmName,
  isCut,
  isNativeRuntime,
  isScoredBenchOutcome,
  isTerminalSolverOutcome,
  JOBBENCH_CANONICAL,
  JOBBENCH_CANONICAL_MAX,
  JOBBENCH_FAIR_TASKS,
  JOBBENCH_FIRST_TASK,
  JOBBENCH_OUTSIDE_PAIR,
  JOBBENCH_TASKS,
  JUDGE_DETAILS_FILE,
  NATIVE_RUNTIME,
  parseRolloutLog,
  readBlindRegistry,
  readConditionLock,
  readJsonRecordContained,
  redactBlindText,
  requiredBenchTasks,
  type SolverTier,
  solverTierOf,
  taskFile,
  uniformRuntime,
  validateArmName,
  validateTaskId,
  verifyLocalExport,
  withheldConfirmationFor,
  writeConditionLock,
} from "./bench-contract.ts";

export {
  BARE_HARNESS_DIGEST,
  benchEligibilityOf,
  benchMinPromo,
  CONDITION_LOCK_FILE,
  type ConditionLock,
  conditionOf,
  criteriaFromRubrics,
  criteriaOfDetails,
  DEFAULT_PAIR_CAP_USD,
  expectedBenchCondition,
  formatCriteria,
  hasOneBefore,
  isCut,
  isNativeRuntime,
  isScoredBenchOutcome,
  isTerminalSolverOutcome,
  JOBBENCH_CANONICAL,
  JOBBENCH_CANONICAL_MAX,
  JOBBENCH_FAIR_TASKS,
  JOBBENCH_FIRST_TASK,
  JOBBENCH_OUTSIDE_PAIR,
  JOBBENCH_TASKS,
  JUDGE_DETAILS_FILE,
  NATIVE_RUNTIME,
  parseRolloutLog,
  readBlindRegistry,
  readConditionLock,
  redactBlindText,
  requiredBenchTasks,
  type SolverTier,
  solverTierOf,
  uniformRuntime,
  validateArmName,
  validateTaskId,
  withheldConfirmationFor,
  writeConditionLock,
};

export interface BenchRecord {
  readonly arm: string;
  readonly task: string;
  readonly label: string;
  readonly harness: string;
  readonly portableHarness: string | null;
  readonly runtime: string;
  readonly tier: SolverTier;
  readonly points: number;
  readonly total: number;
  readonly criteriaPassed: number | null;
  readonly criteriaTotal: number | null;
  readonly rubricsPassed: number | null;
  readonly rubricsTotal: number | null;
  readonly solveUsd: number;
  readonly judgeUsd: number;
  readonly solveUsdKnown: boolean;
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
  readonly rubricHash: string | null;
  readonly judgeHash: string | null;
  readonly outputHash: string | null;
  readonly cap: number | null;
  readonly campaign: string | null;
  readonly buildOf: string | null;
  readonly fileMatchesTask: boolean;
  readonly labelValid: boolean;
  readonly scoreValid: boolean;
  readonly buildValid: boolean;
  readonly provenanceFaults: readonly string[];
}

export interface PairedBenchArm {
  readonly arm: string;
  readonly baselineArm: string;
  readonly builtTier: SolverTier;
  readonly baselineTier: SolverTier;
  readonly harness: string;
  readonly runtime: string;
  readonly baselineRuntime: string;
  readonly sharedTasks: readonly string[];
  readonly droppedBaselineTasks: readonly string[];
  readonly built: readonly BenchRecord[];
  readonly baseline: readonly BenchRecord[];
}

export interface StoreSnapshot {
  readonly records: readonly BenchRecord[];
  readonly byArm: ReadonlyMap<string, readonly BenchRecord[]>;
  readonly fileCounts: ReadonlyMap<string, number>;
  readonly locks: ReadonlyMap<
    string,
    { readonly status: "missing" | "corrupt" | "ok"; readonly lock: ConditionLock | null }
  >;
  readonly blind: BlindRegistry;
  readonly withheldArms: readonly string[];
}

interface PairContract {
  readonly harness?: string | undefined;
  readonly arm?: string | undefined;
  readonly expectedCampaign?: string | undefined;
  readonly expectedRuntime?: string | undefined;
  readonly baselineTier?: SolverTier | undefined;
  readonly requiredTasks?: readonly string[] | undefined;
  readonly canonicalTotals?: ReadonlyMap<string, number> | undefined;
  readonly requireNative?: boolean | undefined;
  readonly allowCustomJudgeEffort?: boolean | undefined;
}

export interface ProbeResult {
  readonly arms: Readonly<Record<string, string>>;
  readonly modes: Readonly<Record<string, "claude" | "pi">>;
  readonly programsOf: Readonly<Record<string, string>>;
  readonly exportDigests: Readonly<Record<string, string>>;
  readonly badExports: readonly string[];
  readonly blindSides: Readonly<Record<string, string>>;
  readonly blindCorrupt: readonly string[];
  readonly completedPairs: readonly { readonly label: string; readonly baseline: string }[];
}

const LEGACY_PI_STARTER_DIGEST = "26cefa2d376237cb521a8a312989495ed972ebc1fba098bc906a8a13ff14fc7f";

function baselineProvenanceOk(rec: BenchRecord, hasLock: boolean, leadHarness?: string): boolean {
  const effective = rec.portableHarness ?? rec.harness;
  if (leadHarness !== undefined && (rec.harness === leadHarness || effective === leadHarness)) return false;
  if (rec.tier === "bareSolver") {
    if (rec.buildOf !== "base") return false;
    if (!isNativeRuntime(rec.runtime)) {
      return (
        effective === rec.harness &&
        (rec.harness === "" ||
          rec.harness === "base" ||
          rec.harness === "sweep:base1" ||
          rec.harness.endsWith("/base"))
      );
    }
    return rec.harness === BARE_HARNESS_DIGEST && effective === BARE_HARNESS_DIGEST;
  }
  if (rec.tier !== "baseStarter" || rec.buildOf !== "starter") return false;
  if (!isNativeRuntime(rec.runtime)) {
    return effective === rec.harness && (rec.harness === "" || CANONICAL_HARNESS_DIGEST.test(rec.harness));
  }
  if (hasLock || rec.rubricHash !== null) {
    return rec.harness === BARE_HARNESS_DIGEST && effective === BARE_HARNESS_DIGEST;
  }
  return (
    effective === rec.harness &&
    (rec.harness === BARE_HARNESS_DIGEST || rec.harness === LEGACY_PI_STARTER_DIGEST)
  );
}

function verifyJudgeMeta(store: string, rec: { task: string; label: string; raw: JsonObject }): string[] {
  const evalDir = join(store, "dataset", rec.task, "eval_result", `eval_${rec.label}`);
  const metaFile = findJudgeDetailsIn(evalDir, ".meta.json");
  if (metaFile === null) return [];
  const meta = readJsonRecordContained(store, metaFile);
  if (meta === null) return ["corrupt judge provenance metadata"];
  const faults: string[] = [];
  for (const key of ["rubricHash", "judgeHash", "outputHash"] as const) {
    if (meta[key] !== undefined && meta[key] !== rec.raw[key]) {
      faults.push(`judge meta ${key} mismatch`);
    }
  }
  if (meta.judgeModel !== undefined && meta.judgeModel !== (rec.raw.judgeModel ?? DEFAULT_JUDGE_MODEL)) {
    faults.push("judge meta judgeModel mismatch");
  }
  if (meta.judgeEffort !== undefined && meta.judgeEffort !== (rec.raw.judgeEffort ?? DEFAULT_JUDGE_EFFORT)) {
    faults.push("judge meta judgeEffort mismatch");
  }
  if ("cut" in meta && hashJsonValue(meta.cut ?? null) !== hashJsonValue(rec.raw.cut ?? null)) {
    faults.push("judge meta cut mismatch");
  }
  if ("peeked" in meta && hashJsonValue(meta.peeked ?? null) !== hashJsonValue(rec.raw.peeked ?? null)) {
    faults.push("judge meta peeked mismatch");
  }
  return faults;
}

function campaignNameOf(rawOf: string | null): string | null {
  const trimmed = rawOf?.trim().replace(/\/+$/u, "") ?? "";
  if (trimmed === "" || trimmed === "starter" || trimmed === "base" || trimmed.startsWith("sweep ")) {
    return null;
  }
  const rawLeaf = basename(trimmed);
  const leaf = rawLeaf === "log.jsonl" ? basename(dirname(trimmed)) : rawLeaf;
  return leaf === "" || leaf === "." || leaf === "starter" || leaf === "base" ? null : leaf;
}

function lockFaultsFor(
  lockState: { readonly status: "missing" | "corrupt" | "ok"; readonly lock: ConditionLock | null },
  rec: {
    readonly task: string;
    readonly harness: string;
    readonly runtime: string;
    readonly judgeHash: string | null;
    readonly rubricHash: string | null;
  },
): string[] {
  if (lockState.status === "corrupt") return ["corrupt condition lock"];
  const lk = lockState.lock;
  if (lk === null) return [];
  return [
    ...(lk.harness !== rec.harness ? ["lock harness mismatch"] : []),
    ...(lk.runtime !== rec.runtime ? ["lock runtime mismatch"] : []),
    ...(lk.judgeHash !== undefined && lk.judgeHash !== rec.judgeHash ? ["lock judgeHash mismatch"] : []),
    ...(lk.rubrics?.[rec.task] !== undefined && lk.rubrics[rec.task] !== rec.rubricHash
      ? ["lock rubricHash mismatch"]
      : []),
  ];
}

const finiteNonNegative = (value: unknown): number | null =>
  isNumber(value) && Number.isFinite(value) && value >= 0 ? value : null;

function parseBenchRecord(
  store: string,
  armDir: string,
  fileName: string,
  lockState: { readonly status: "missing" | "corrupt" | "ok"; readonly lock: ConditionLock | null },
): BenchRecord | null {
  const full = join(store, "judged", armDir, fileName);
  const raw = readJsonRecordContained(store, full);
  if (raw === null || !isString(raw.task) || !isNumber(raw.points) || !isNumber(raw.total)) return null;
  const arm = isString(raw.arm) ? raw.arm : armDir;
  const label = isString(raw.label) ? raw.label : "";
  const buildObj = asRecord(raw.build);
  const buildOf = asString(buildObj?.of);
  const buildValid =
    raw.build === null ||
    raw.build === undefined ||
    (buildObj !== null && isString(buildObj.of) && finiteNonNegative(buildObj.usd) !== null);
  const [criteriaPassed, criteriaTotal] =
    isNumber(raw.criteriaPassed) && isNumber(raw.criteriaTotal)
      ? [raw.criteriaPassed, raw.criteriaTotal]
      : criteriaOfDetails(join(store, "dataset"), raw.task, label);
  const parsedSolveUsd = finiteNonNegative(raw.solveUsd);
  const parsedJudgeUsd = finiteNonNegative(raw.judgeUsd);
  const scoreValid =
    Number.isFinite(raw.points) &&
    Number.isFinite(raw.total) &&
    raw.total > 0 &&
    raw.points >= 0 &&
    raw.points <= raw.total;
  const runtime = conditionOf(raw);
  const harness = asString(raw.harness) ?? "";
  const rubricHash = asString(raw.rubricHash);
  const judgeHash = asString(raw.judgeHash);
  const faults = [
    ...lockFaultsFor(lockState, { task: raw.task, harness, runtime, judgeHash, rubricHash }),
    ...verifyJudgeMeta(store, { task: raw.task, label, raw }),
  ];
  return {
    arm,
    task: raw.task,
    label,
    harness,
    portableHarness: asString(raw.portableHarness),
    runtime,
    tier: solverTierOf({ arm, buildOf }),
    points: raw.points,
    total: raw.total,
    criteriaPassed,
    criteriaTotal,
    rubricsPassed: asNumber(raw.passed),
    rubricsTotal: asNumber(raw.rubrics),
    solveUsd: parsedSolveUsd ?? 0,
    judgeUsd: parsedJudgeUsd ?? 0,
    solveUsdKnown: parsedSolveUsd !== null,
    judgeUsdKnown: parsedJudgeUsd !== null,
    seconds: finiteNonNegative(raw.seconds) ?? 0,
    cutCount: Array.isArray(raw.cut) ? raw.cut.length : 0,
    cutUnknown: raw.cut === null,
    cutKnown: Array.isArray(raw.cut) || raw.cut === null,
    peekedCount: Array.isArray(raw.peeked) ? raw.peeked.length : 0,
    peekedKnown: Array.isArray(raw.peeked),
    delivered: isBoolean(raw.delivered) ? raw.delivered : true,
    deliveredKnown: isBoolean(raw.delivered),
    terminalOutcome: asString(raw.terminalOutcome),
    rubricHash,
    judgeHash,
    outputHash: asString(raw.outputHash),
    cap: asNumber(raw.cap),
    campaign: campaignNameOf(buildOf),
    buildOf,
    fileMatchesTask: fileName === taskFile(raw.task) && arm === armDir,
    labelValid: label === `${arm}__${raw.task.replace("/", "__")}`,
    scoreValid,
    buildValid,
    provenanceFaults: faults,
  };
}

export function readJudgedStoreSnapshot(
  store: string,
  options: { readonly includeBlinded?: boolean } = {},
): StoreSnapshot {
  const blind = readBlindRegistry(store);
  const withheldArms: string[] = [];
  const fileCounts = new Map<string, number>();
  const locks = new Map<
    string,
    { readonly status: "missing" | "corrupt" | "ok"; readonly lock: ConditionLock | null }
  >();
  const records: BenchRecord[] = [];
  const root = join(store, "judged");
  if (!isContainedRealDir(store, root)) {
    return { records, byArm: new Map(), fileCounts, locks, blind, withheldArms };
  }
  const arms = readdirSync(root, { withFileTypes: true })
    .filter((e) => !e.isSymbolicLink() && e.isDirectory())
    .map((e) => e.name)
    .toSorted(compareCodeUnits);
  for (const arm of arms) {
    if (options.includeBlinded !== true && withheldConfirmationFor(blind, arm) !== null) {
      withheldArms.push(arm);
      continue;
    }
    const armDir = join(root, arm);
    if (!isContainedRealDir(root, armDir)) continue;
    const lockState = readConditionLock(store, arm);
    locks.set(arm, lockState);
    const files = readdirSync(armDir)
      .filter((f) => f.endsWith(".json") && f !== CONDITION_LOCK_FILE)
      .toSorted(compareCodeUnits);
    fileCounts.set(arm, files.length);
    for (const file of files) {
      const parsed = parseBenchRecord(store, arm, file, lockState);
      if (parsed !== null) records.push(parsed);
    }
  }
  return { records, byArm: Map.groupBy(records, ({ arm }) => arm), fileCounts, locks, blind, withheldArms };
}

export const readJudgedStore = (
  store: string,
  options: { readonly includeBlinded?: boolean } = {},
): BenchRecord[] => [...readJudgedStoreSnapshot(store, options).records];

const baselineCandidates = (byArm: ReadonlyMap<string, readonly unknown[]>, label: string): string[] =>
  BASELINE_PREFIXES.map((p) => `${p}${label}`).filter((c) => byArm.has(c));

export function pairedArmsOf(records: readonly BenchRecord[]): PairedBenchArm[] {
  const byArm = Map.groupBy(records, ({ arm }) => arm);
  const pairs: PairedBenchArm[] = [];
  for (const [arm, own] of [...byArm.entries()].toSorted(([a], [b]) => compareCodeUnits(a, b))) {
    if (isBaselineArmName(arm) || own.some((rec) => rec.tier !== "builtSolver")) continue;
    const ownRuntime = uniformRuntime(own);
    if (ownRuntime === null) continue;
    const ownByTask = new Map(own.map((rec) => [rec.task, rec]));
    const candidates: PairedBenchArm[] = [];
    for (const baselineArm of baselineCandidates(byArm, arm)) {
      const baselineAll = byArm.get(baselineArm);
      const baseRuntime = baselineAll === undefined ? null : uniformRuntime(baselineAll);
      if (baselineAll === undefined || baseRuntime === null) continue;
      const baselineByTask = new Map(baselineAll.map((rec) => [rec.task, rec]));
      const droppedBaselineTasks = own
        .filter((rec) => {
          const b = baselineByTask.get(rec.task);
          return b !== undefined && !isScoredBenchOutcome(b);
        })
        .map((rec) => rec.task)
        .toSorted(compareCodeUnits);
      const sharedTasks = own
        .filter((rec) => {
          const b = baselineByTask.get(rec.task);
          return b !== undefined && isScoredBenchOutcome(b);
        })
        .map((rec) => rec.task)
        .toSorted(compareCodeUnits);
      if (sharedTasks.length === 0) continue;
      const built = sharedTasks.flatMap((t) => ownByTask.get(t) ?? []);
      const baseline = sharedTasks.flatMap((t) => baselineByTask.get(t) ?? []);
      const [lead, baseLead] = [built[0], baseline[0]];
      if (lead === undefined || baseLead === undefined) continue;
      candidates.push({
        arm,
        baselineArm,
        builtTier: lead.tier,
        baselineTier: baseLead.tier,
        harness: lead.harness,
        runtime: ownRuntime,
        baselineRuntime: baseRuntime,
        sharedTasks,
        droppedBaselineTasks,
        built,
        baseline,
      });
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

export function armFaults(
  store: string,
  arm: string,
  own: readonly BenchRecord[],
  snap: StoreSnapshot,
  options: {
    readonly role: string;
    readonly requiredTasks?: readonly string[] | undefined;
    readonly canonicalTotals?: ReadonlyMap<string, number> | undefined;
    readonly leadHarness?: string | undefined;
    readonly strict?: boolean | undefined;
  },
): string[] {
  const { role, requiredTasks, canonicalTotals, leadHarness } = options;
  const unique = new Set(own.map((r) => r.task));
  const lockState = snap.locks.get(arm) ?? { status: "missing", lock: null };
  const strict =
    options.strict ??
    (requiredTasks !== undefined || canonicalTotals !== undefined || lockState.lock !== null);
  const faults: string[] = [];
  if (own.length !== unique.size) faults.push(`${role} duplicate tasks`);
  if ((snap.fileCounts.get(arm) ?? own.length) !== own.length) faults.push(`${role} corrupt judged file(s)`);
  if (requiredTasks !== undefined) {
    const req = new Set(requiredTasks);
    const missing = requiredTasks.filter((t) => !unique.has(t));
    const extra = [...unique].filter((t) => !req.has(t));
    if (missing.length > 0) {
      faults.push(
        `${role} incomplete ${String(requiredTasks.length - missing.length)}/${String(requiredTasks.length)}`,
      );
    }
    if (extra.length > 0) faults.push(`${role} +${String(extra.length)} extra task(s)`);
  }
  if (
    canonicalTotals !== undefined &&
    own.some((r) => canonicalTotals.has(r.task) && r.total !== canonicalTotals.get(r.task))
  ) {
    faults.push(`${role} non-canonical task maxima`);
  }
  if (own.some((r) => !r.scoreValid || !r.fileMatchesTask || !r.buildValid)) {
    faults.push(`${role} invalid score/file/build`);
  }
  if (strict && own.some((r) => !r.labelValid)) faults.push(`${role} invalid label`);
  if (strict && own.some((r) => !r.solveUsdKnown || !r.judgeUsdKnown)) faults.push(`${role} unknown spend`);
  if (strict && own.some((r) => !r.cutKnown)) faults.push(`${role} missing cut field`);
  if (strict && own.some((r) => !r.deliveredKnown)) faults.push(`${role} missing delivered flag`);
  if (own.some((r) => !isScoredBenchOutcome(r))) faults.push(`${role} undelivered`);
  if (strict && own.some((r) => !r.peekedKnown)) faults.push(`${role} missing peeked field`);
  if (own.some((r) => r.peekedCount > 0)) faults.push(`${role} PEEKED`);
  if (own.some((r) => r.provenanceFaults.length > 0)) {
    faults.push(`${role} provenance (${[...new Set(own.flatMap((r) => r.provenanceFaults))].join(", ")})`);
  }
  const digests = new Set(own.map((r) => r.harness));
  const [first] = own;
  if (first !== undefined) {
    if (digests.size !== 1) faults.push(`${role} mixed harness digests`);
    if (strict && first.tier === "builtSolver") {
      if (
        (isNativeRuntime(first.runtime) || lockState.lock !== null) &&
        (!CANONICAL_HARNESS_DIGEST.test(first.harness) || first.harness === BARE_HARNESS_DIGEST)
      ) {
        faults.push(`${role} invalid built harness digest`);
      }
    } else if (strict && !baselineProvenanceOk(first, lockState.lock !== null, leadHarness)) {
      faults.push(`${role} invalid baseline provenance`);
    }
    const exp = verifyLocalExport(
      store,
      arm,
      first.harness,
      lockState.lock?.exportDigest,
      lockState.lock?.tree,
    );
    if (!exp.ok) faults.push(`${role} export (${exp.reason ?? "invalid"})`);
  }
  return faults;
}

export function pairInstrumentFaults(
  built: readonly BenchRecord[],
  baseline: readonly BenchRecord[],
): string[] {
  const faults: string[] = [];
  const baseByTask = new Map(baseline.map((r) => [r.task, r]));
  for (const b of built) {
    const a = baseByTask.get(b.task);
    if (a === undefined) continue;
    if (b.rubricHash !== null && a.rubricHash !== null && b.rubricHash !== a.rubricHash) {
      faults.push(`rubricHash differs on ${b.task}`);
    }
    if (b.judgeHash !== null && a.judgeHash !== null && b.judgeHash !== a.judgeHash) {
      faults.push(`judgeHash differs on ${b.task}`);
    }
    if ((b.cap ?? null) !== (a.cap ?? null)) faults.push(`cap differs on ${b.task}`);
  }
  return faults;
}

export function contractFilterFor(
  benchName: string | undefined,
  opts: {
    readonly expectedRuntime?: string | undefined;
    readonly expectedCampaign?: string | undefined;
  } = {},
): PairContract {
  const isJobBench = benchName === "jobbench";
  return {
    ...(isJobBench
      ? {
          requiredTasks: JOBBENCH_TASKS,
          canonicalTotals: JOBBENCH_CANONICAL_MAX,
          baselineTier: "bareSolver" as const,
          requireNative: true,
        }
      : {}),
    expectedRuntime: opts.expectedRuntime,
    expectedCampaign: opts.expectedCampaign,
  };
}

export function selectQualifiedPair(
  store: string,
  promotedDigests: readonly string[],
  contract: PairContract = {},
): PairedBenchArm | null {
  const snap = readJudgedStoreSnapshot(store);
  if (snap.blind.corrupt.length > 0) return null;
  const rankOf = new Map(promotedDigests.map((d, i) => [d, i]));
  const matches = pairedArmsOf(snap.records)
    .filter((p) => {
      if (p.runtime !== p.baselineRuntime || p.droppedBaselineTasks.length > 0) return false;
      if (contract.arm !== undefined && p.arm !== contract.arm) return false;
      if (contract.harness !== undefined && p.harness !== contract.harness) return false;
      if (contract.harness === undefined && promotedDigests.length > 0 && !rankOf.has(p.harness))
        return false;
      if (contract.requireNative === true && !isNativeRuntime(p.runtime)) return false;
      if (contract.expectedRuntime !== undefined) {
        const matchesRuntime =
          p.runtime === contract.expectedRuntime ||
          (contract.allowCustomJudgeEffort === true &&
            (p.runtime.startsWith(`${contract.expectedRuntime}, judged at `) ||
              p.runtime.startsWith(`${contract.expectedRuntime}, judged by `)));
        if (!matchesRuntime) return false;
      }
      if (contract.baselineTier !== undefined && p.baselineTier !== contract.baselineTier) return false;
      if (
        contract.expectedCampaign !== undefined &&
        p.built.some((r) => r.campaign !== null && r.campaign !== contract.expectedCampaign)
      ) {
        return false;
      }
      const ownBuilt = snap.byArm.get(p.arm) ?? [];
      const ownBase = snap.byArm.get(p.baselineArm) ?? [];
      const faults = [
        ...armFaults(store, p.arm, ownBuilt, snap, {
          role: "built",
          requiredTasks: contract.requiredTasks,
          canonicalTotals: contract.canonicalTotals,
        }),
        ...armFaults(store, p.baselineArm, ownBase, snap, {
          role: "baseline",
          requiredTasks: contract.requiredTasks,
          canonicalTotals: contract.canonicalTotals,
          leadHarness: p.harness,
        }),
        ...pairInstrumentFaults(p.built, p.baseline),
      ];
      return faults.length === 0;
    })
    .toSorted(
      (a, b) =>
        (rankOf.get(b.harness) ?? -1) - (rankOf.get(a.harness) ?? -1) ||
        Number(isNativeRuntime(b.runtime)) - Number(isNativeRuntime(a.runtime)) ||
        b.sharedTasks.length - a.sharedTasks.length ||
        Number(b.baselineTier === "bareSolver") - Number(a.baselineTier === "bareSolver") ||
        compareCodeUnits(a.arm, b.arm),
    );
  return matches[0] ?? null;
}

function scoredCovers(file: string, tasks: number): boolean {
  if (!existsSync(file)) return false;
  const head = /^all (\d+)\b/u.exec(readFileSync(file, "utf8"));
  return head === null || Number(head[1]) >= tasks;
}

export function completedBenchPairs(
  store: string,
  benchName?: string,
  options: { readonly includeTabled?: boolean } = {},
): { readonly label: string; readonly baseline: string }[] {
  const snap = readJudgedStoreSnapshot(store);
  const req = benchName === undefined ? undefined : requiredBenchTasks(benchName);
  const totals = benchName === "jobbench" ? JOBBENCH_CANONICAL_MAX : undefined;
  return pairedArmsOf(snap.records)
    .filter((p) => {
      if (p.runtime !== p.baselineRuntime || p.droppedBaselineTasks.length > 0) return false;
      if (
        options.includeTabled !== true &&
        scoredCovers(join(store, "scored", `${p.arm}.txt`), p.sharedTasks.length)
      ) {
        return false;
      }
      const ownBuilt = snap.byArm.get(p.arm) ?? [];
      const ownBase = snap.byArm.get(p.baselineArm) ?? [];
      if (ownBuilt.length !== ownBase.length || ownBuilt.length !== p.sharedTasks.length) return false;
      const faults = [
        ...armFaults(store, p.arm, ownBuilt, snap, {
          role: "built",
          requiredTasks: req,
          canonicalTotals: totals,
        }),
        ...armFaults(store, p.baselineArm, ownBase, snap, {
          role: "baseline",
          requiredTasks: req,
          canonicalTotals: totals,
          leadHarness: p.harness,
        }),
        ...pairInstrumentFaults(p.built, p.baseline),
      ];
      return faults.length === 0;
    })
    .map((p) => ({ label: p.arm, baseline: p.baselineArm }))
    .toSorted((a, b) => compareCodeUnits(a.label, b.label));
}

export function probeStore(store: string): ProbeResult {
  const arms: Record<string, string> = {};
  const modes: Record<string, "claude" | "pi"> = {};
  const programsOf: Record<string, string> = {};
  const exportDigests: Record<string, string> = {};
  const badExports: string[] = [];
  const trees = join(store, "trees");
  if (isContainedRealDir(store, trees)) {
    for (const entry of readdirSync(trees, { withFileTypes: true }).toSorted((a, b) =>
      compareCodeUnits(a.name, b.name),
    )) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const dir = join(trees, entry.name);
      const meta = readJsonRecordContained(trees, join(dir, "export.json"));
      if (meta === null || !isString(meta.harness)) {
        badExports.push(`${entry.name}: missing or invalid export.json`);
        continue;
      }
      if (hasEscapingSymlinkInTree(dir)) {
        badExports.push(`${entry.name}: escaping symlink inside tree`);
        continue;
      }
      const mode: "claude" | "pi" = meta.mode === "pi" ? "pi" : "claude";
      arms[entry.name] = meta.harness;
      modes[entry.name] = mode;
      if (isString(meta.programsOf)) programsOf[entry.name] = meta.programsOf;
      if (isString(meta.exportDigest)) {
        exportDigests[entry.name] = meta.exportDigest;
        const checked = verifyLocalExport(store, entry.name, meta.harness);
        if (!checked.ok) badExports.push(`${entry.name}: ${checked.reason ?? "exportDigest mismatch"}`);
      }
    }
  }
  const blind = readBlindRegistry(store);
  return {
    arms,
    modes,
    programsOf,
    exportDigests,
    badExports,
    blindSides: Object.fromEntries(blind.confirmSides),
    blindCorrupt: blind.corrupt,
    completedPairs: completedBenchPairs(store, undefined, { includeTabled: true }),
  };
}

if (import.meta.main) {
  const [verb, store] = Bun.argv.slice(2);
  if (verb !== "probe" || store === undefined) {
    console.error("usage: bench-store.ts probe <store>");
    runtimeProcess.exitCode = 1;
  } else {
    console.log(capturedJsonStringify(probeStore(store)));
  }
}
