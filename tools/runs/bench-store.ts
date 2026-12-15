import { usesExternalWebSearch } from "#src/agent/backends/models.ts";
import { retainedPromotedDigests } from "#src/campaign/climb.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { pendingAfterReport } from "#src/campaign/signal.ts";
import { BARE_HARNESS_DIGEST } from "#src/harness/open.ts";
import type { LogEvent } from "#src/kernel/log.ts";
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
  BASELINE_PREFIXES,
  type BlindRegistry,
  CONDITION_LOCK_FILE,
  DEFAULT_JUDGE_EFFORT,
  DEFAULT_JUDGE_MODEL,
  findJudgeDetailsIn,
  isBaselineArmName,
  type LockState,
  readBlindRegistry,
  readConditionLock,
  readJsonRecordContained,
  taskFile,
  verifyLocalExport,
  withheldConfirmationFor,
} from "./bench-contract.ts";
import type { Bench } from "./host-config.ts";

export { BARE_HARNESS_DIGEST };
export type SolverTier = "bareSolver" | "baseStarter" | "builtSolver";

export interface BenchRecord {
  readonly arm: string;
  readonly task: string;
  readonly harness: string;
  readonly portableHarness: string | null;
  readonly runtime: string;
  readonly tier: SolverTier;
  readonly points: number;
  readonly total: number;
  readonly criteriaPassed: number | null;
  readonly criteriaTotal: number | null;
  readonly solveUsd: number;
  readonly judgeUsd: number;
  readonly spendKnown: boolean;
  readonly cutCount: number;
  readonly cutUnknown: boolean;
  readonly peekedCount: number;
  readonly delivered: boolean;
  readonly terminalOutcome: string | null;
  readonly rubricHash: string | null;
  readonly judgeHash: string | null;
  readonly cap: number | null;
  readonly campaign: string | null;
  readonly buildOf: string | null;
  readonly recordValid: boolean;
  readonly strictFaults: readonly string[];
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
  readonly locks: ReadonlyMap<string, LockState>;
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

const CANONICAL_HARNESS_DIGEST = /^[0-9a-f]{64}$/u;
const NATIVE_RUNTIME = /^pi-durable(?:$| \(|, )/u;
const DEFAULT_BENCH_SOLVER = { model: "claude/claude-opus-5-5", effort: "high" } as const;
const JOBBENCH_MIN_PROMO = 2;
const LEGACY_PI_STARTER_DIGEST = "26cefa2d376237cb521a8a312989495ed972ebc1fba098bc906a8a13ff14fc7f";
const TERMINAL_SOLVER_OUTCOMES: ReadonlySet<string> = new Set([
  "success",
  "no-answer",
  "wall-ended",
  "context-ended",
  "turns-ended",
  "broken-harness",
  "error_max_turns",
  "error_max_budget_usd",
  "error_max_structured_output_retries",
]);
const JOBBENCH_CANONICAL = [
  ["biostatisticians/task2", 58],
  ["statisticians/task2", 66],
  ["statisticians/task3", 54],
  ["social_science_research_assistants/task2", 68],
  ["social_science_research_assistants/task3", 50],
  ["statisticians/task1", 116],
  ["supply_chain_managers/task2", 40],
  ["sociology_teachers_postsecondary/task2", 66],
] as const;

export const JOBBENCH_TASKS: readonly string[] = JOBBENCH_CANONICAL.map(([task]) => task);
export const JOBBENCH_FAIR_TASKS: readonly string[] = JOBBENCH_CANONICAL.slice(0, 5).map(([task]) => task);
export const JOBBENCH_FIRST_TASK: readonly string[] = [JOBBENCH_CANONICAL[5][0]];
export const JOBBENCH_OUTSIDE_PAIR: readonly string[] = JOBBENCH_CANONICAL.slice(6).map(([task]) => task);
export const JOBBENCH_CANONICAL_MAX: ReadonlyMap<string, number> = new Map(JOBBENCH_CANONICAL);

export const isNativeRuntime = (runtime: string): boolean => NATIVE_RUNTIME.test(runtime);
export const hasOneBefore = (task: string): boolean => !task.endsWith("/task1");
export const isCut = (record: { readonly cutCount: number; readonly cutUnknown: boolean }): boolean =>
  record.cutUnknown || record.cutCount > 0;
export const isTerminalSolverOutcome = (value: unknown): value is string =>
  isString(value) && TERMINAL_SOLVER_OUTCOMES.has(value);
export const isScoredBenchOutcome = (rec: {
  readonly delivered: boolean;
  readonly terminalOutcome: string | null;
}): boolean => rec.delivered || isTerminalSolverOutcome(rec.terminalOutcome);
export const benchMinPromo = (entry: Pick<Bench, "name" | "minPromo">): number =>
  entry.minPromo ?? (entry.name === "jobbench" ? JOBBENCH_MIN_PROMO : 1);
export const requiredBenchTasks = (benchName: string): readonly string[] | undefined =>
  benchName === "jobbench" ? JOBBENCH_TASKS : undefined;
const finiteNonNegative = (value: unknown): number | null =>
  isNumber(value) && Number.isFinite(value) && value >= 0 ? value : null;

export function conditionOf(raw: JsonObject): string {
  const runtime = isString(raw.runtime) ? raw.runtime : "claude-code";
  const [solver, effort] = [isString(raw.solver) ? raw.solver : "", isString(raw.effort) ? raw.effort : ""];
  const isDefaultPi =
    runtime === "pi-durable" &&
    (solver === "" || solver === DEFAULT_BENCH_SOLVER.model) &&
    (effort === "" || effort === DEFAULT_BENCH_SOLVER.effort);
  const tag = isDefaultPi ? "" : `${solver}${effort === "" ? "" : `@${effort}`}`;
  const base = `${tag === "" ? runtime : `${runtime} (${tag})`}${raw.externalWebSearch === true ? "+web" : ""}`;
  const jm = isString(raw.judgeModel) && raw.judgeModel !== DEFAULT_JUDGE_MODEL ? raw.judgeModel : "";
  const je = isString(raw.judgeEffort) && raw.judgeEffort !== DEFAULT_JUDGE_EFFORT ? raw.judgeEffort : "";
  const judgeSuffix =
    jm !== "" ? `, judged by ${jm}${je === "" ? "" : `@${je}`}` : je === "" ? "" : `, judged at ${je}`;
  return `${base}${judgeSuffix}`;
}

export function expectedBenchCondition(
  events: readonly LogEvent[],
  judgeEffort?: string,
  judgeModel?: string,
): string {
  const opening = openingOf(events);
  const solver = opening?.solver ?? null;
  const web =
    opening?.externalWebSearch === true &&
    solver !== null &&
    usesExternalWebSearch(solver.model.split("/")[0] ?? "");
  return conditionOf({
    runtime: "pi-durable",
    ...(solver === null ? {} : { solver: solver.model, effort: solver.effort }),
    ...(web ? { externalWebSearch: true } : {}),
    ...(judgeModel === undefined ? {} : { judgeModel }),
    ...(judgeEffort === undefined ? {} : { judgeEffort }),
  });
}

export function benchEligibilityOf(events: readonly LogEvent[], minPromo: number) {
  const [retained, pending] = [retainedPromotedDigests(events), pendingAfterReport(events)];
  const floor = Math.max(1, minPromo);
  const reason =
    pending.length > 0
      ? `pending before outside read: ${pending.join(", ")}`
      : retained.length < floor
        ? `retained promotions ${String(retained.length)} below threshold ${String(floor)}`
        : null;
  return { retained, pending, eligible: reason === null, reason };
}

export function solverTierOf(record: { readonly arm: string; readonly buildOf: string | null }): SolverTier {
  const origin = record.buildOf?.trim() ?? "";
  if (
    origin === "base" ||
    record.arm === "base" ||
    record.arm.startsWith("base-") ||
    record.arm.startsWith("bare-")
  ) {
    return "bareSolver";
  }
  return origin === "starter" || record.arm.startsWith("starter-") ? "baseStarter" : "builtSolver";
}

export const uniformRuntime = (records: readonly { readonly runtime: string }[]): string | null =>
  new Set(records.map(({ runtime }) => runtime)).size === 1 ? (records[0]?.runtime ?? null) : null;

function sumPairs(
  pairs: readonly (readonly [number | null, number | null])[],
): readonly [number | null, number | null] {
  let [passed, total] = [0, 0];
  for (const [p, t] of pairs) {
    if (p === null || t === null) return [null, null];
    [passed, total] = [passed + p, total + t];
  }
  return [passed, total];
}

export function criteriaFromRubrics(rubrics: unknown): readonly [number | null, number | null] {
  if (!Array.isArray(rubrics)) return [null, null];
  return sumPairs(
    rubrics.map((entry) => {
      const r = asRecord(asRecord(entry)?.result);
      return r !== null && isNumber(r.criteria_passed) && isNumber(r.criteria_count)
        ? ([r.criteria_passed, r.criteria_count] as const)
        : ([null, null] as const);
    }),
  );
}

export function criteriaOfDetails(
  datasetDir: string,
  task: string,
  label: string,
): readonly [number | null, number | null] {
  if (label === "") return [null, null];
  const file = findJudgeDetailsIn(join(datasetDir, task, "eval_result", `eval_${label}`));
  return file === null
    ? [null, null]
    : criteriaFromRubrics(readJsonRecordContained(datasetDir, file)?.rubrics);
}

export function formatCriteria(
  records: readonly { readonly criteriaPassed: number | null; readonly criteriaTotal: number | null }[],
): string {
  const [passed, total] = sumPairs(records.map((r) => [r.criteriaPassed, r.criteriaTotal] as const));
  return passed === null || total === null ? "?/?" : `${String(passed)}/${String(total)}`;
}

function baselineProvenanceOk(rec: BenchRecord, hasLock: boolean, leadHarness?: string): boolean {
  const eff = rec.portableHarness ?? rec.harness;
  if (leadHarness !== undefined && (rec.harness === leadHarness || eff === leadHarness)) return false;
  if (rec.tier === "bareSolver") {
    if (rec.buildOf !== "base") return false;
    return isNativeRuntime(rec.runtime)
      ? rec.harness === BARE_HARNESS_DIGEST && eff === BARE_HARNESS_DIGEST
      : eff === rec.harness &&
          (["", "base", "sweep:base1"].includes(rec.harness) || rec.harness.endsWith("/base"));
  }
  if (rec.tier !== "baseStarter" || rec.buildOf !== "starter") return false;
  if (!isNativeRuntime(rec.runtime)) {
    return eff === rec.harness && (rec.harness === "" || CANONICAL_HARNESS_DIGEST.test(rec.harness));
  }
  if (hasLock || rec.rubricHash !== null) {
    return rec.harness === BARE_HARNESS_DIGEST && eff === BARE_HARNESS_DIGEST;
  }
  return (
    eff === rec.harness && (rec.harness === BARE_HARNESS_DIGEST || rec.harness === LEGACY_PI_STARTER_DIGEST)
  );
}

function verifyJudgeMeta(store: string, task: string, label: string, raw: JsonObject): string[] {
  const metaFile = findJudgeDetailsIn(
    join(store, "dataset", task, "eval_result", `eval_${label}`),
    ".meta.json",
  );
  if (metaFile === null) return [];
  const meta = readJsonRecordContained(store, metaFile);
  if (meta === null) return ["corrupt judge provenance metadata"];
  const defaults: Readonly<Record<string, string>> = {
    judgeModel: DEFAULT_JUDGE_MODEL,
    judgeEffort: DEFAULT_JUDGE_EFFORT,
  };
  return [
    ...(["rubricHash", "judgeHash", "outputHash", "judgeModel", "judgeEffort"] as const)
      .filter((k) => meta[k] !== undefined && meta[k] !== (raw[k] ?? defaults[k]))
      .map((k) => `judge meta ${k} mismatch`),
    ...(["cut", "peeked"] as const)
      .filter((k) => k in meta && hashJsonValue(meta[k] ?? null) !== hashJsonValue(raw[k] ?? null))
      .map((k) => `judge meta ${k} mismatch`),
  ];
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
  lockState: LockState,
  rec: Pick<BenchRecord, "task" | "harness" | "runtime" | "judgeHash" | "rubricHash">,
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

function parseBenchRecord(
  store: string,
  armDir: string,
  fileName: string,
  lockState: LockState,
): BenchRecord | null {
  const raw = readJsonRecordContained(store, join(store, "judged", armDir, fileName));
  if (raw === null || !isString(raw.task) || !isNumber(raw.points) || !isNumber(raw.total)) return null;
  const [arm, label] = [isString(raw.arm) ? raw.arm : armDir, isString(raw.label) ? raw.label : ""];
  const buildObj = asRecord(raw.build);
  const buildOf = asString(buildObj?.of);
  const [criteriaPassed, criteriaTotal] =
    isNumber(raw.criteriaPassed) && isNumber(raw.criteriaTotal)
      ? [raw.criteriaPassed, raw.criteriaTotal]
      : criteriaOfDetails(join(store, "dataset"), raw.task, label);
  const [parsedSolveUsd, parsedJudgeUsd] = [finiteNonNegative(raw.solveUsd), finiteNonNegative(raw.judgeUsd)];
  const spendKnown = parsedSolveUsd !== null && parsedJudgeUsd !== null;
  const [runtime, harness] = [conditionOf(raw), asString(raw.harness) ?? ""];
  const [rubricHash, judgeHash] = [asString(raw.rubricHash), asString(raw.judgeHash)];
  const recordValid =
    fileName === taskFile(raw.task) &&
    arm === armDir &&
    Number.isFinite(raw.points) &&
    Number.isFinite(raw.total) &&
    raw.total > 0 &&
    raw.points >= 0 &&
    raw.points <= raw.total &&
    (raw.build === null ||
      raw.build === undefined ||
      (buildObj !== null && isString(buildObj.of) && finiteNonNegative(buildObj.usd) !== null));
  const strictFaults = [
    ...(label === `${arm}__${raw.task.replace("/", "__")}` ? [] : ["invalid label"]),
    ...(spendKnown ? [] : ["unknown spend"]),
    ...(Array.isArray(raw.cut) || raw.cut === null ? [] : ["missing cut field"]),
    ...(isBoolean(raw.delivered) ? [] : ["missing delivered flag"]),
    ...(Array.isArray(raw.peeked) ? [] : ["missing peeked field"]),
  ];
  return {
    arm,
    task: raw.task,
    harness,
    portableHarness: asString(raw.portableHarness),
    runtime,
    tier: solverTierOf({ arm, buildOf }),
    points: raw.points,
    total: raw.total,
    criteriaPassed,
    criteriaTotal,
    solveUsd: parsedSolveUsd ?? 0,
    judgeUsd: parsedJudgeUsd ?? 0,
    spendKnown,
    cutCount: Array.isArray(raw.cut) ? raw.cut.length : 0,
    cutUnknown: raw.cut === null,
    peekedCount: Array.isArray(raw.peeked) ? raw.peeked.length : 0,
    delivered: isBoolean(raw.delivered) ? raw.delivered : true,
    terminalOutcome: asString(raw.terminalOutcome),
    rubricHash,
    judgeHash,
    cap: asNumber(raw.cap),
    campaign: campaignNameOf(buildOf),
    buildOf,
    recordValid,
    strictFaults,
    provenanceFaults: [
      ...lockFaultsFor(lockState, { task: raw.task, harness, runtime, judgeHash, rubricHash }),
      ...verifyJudgeMeta(store, raw.task, label, raw),
    ],
  };
}

export function readJudgedStoreSnapshot(
  store: string,
  options: { readonly includeBlinded?: boolean } = {},
): StoreSnapshot {
  const blind = readBlindRegistry(store);
  const withheldArms: string[] = [];
  const records: BenchRecord[] = [];
  const fileCounts = new Map<string, number>();
  const locks = new Map<string, LockState>();
  const root = join(store, "judged");
  if (!isContainedRealDir(store, root)) {
    return { records, byArm: new Map(), fileCounts, locks, blind, withheldArms };
  }
  for (const arm of readdirSync(root, { withFileTypes: true })
    .filter((e) => !e.isSymbolicLink() && e.isDirectory())
    .map((e) => e.name)
    .toSorted(compareCodeUnits)) {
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

export function pairedArmsOf(records: readonly BenchRecord[]): PairedBenchArm[] {
  const byArm = Map.groupBy(records, ({ arm }) => arm);
  const pairs: PairedBenchArm[] = [];
  for (const [arm, own] of [...byArm.entries()].toSorted(([a], [b]) => compareCodeUnits(a, b))) {
    if (isBaselineArmName(arm) || own.some((rec) => rec.tier !== "builtSolver")) continue;
    const ownRuntime = uniformRuntime(own);
    if (ownRuntime === null) continue;
    const ownByTask = new Map(own.map((rec) => [rec.task, rec]));
    const candidates: PairedBenchArm[] = [];
    for (const baselineArm of BASELINE_PREFIXES.map((p) => `${p}${arm}`).filter((c) => byArm.has(c))) {
      const baselineAll = byArm.get(baselineArm);
      const baseRuntime = baselineAll === undefined ? null : uniformRuntime(baselineAll);
      if (baselineAll === undefined || baseRuntime === null) continue;
      const baselineByTask = new Map(baselineAll.map((rec) => [rec.task, rec]));
      const sharedTasks: string[] = [];
      const droppedBaselineTasks: string[] = [];
      for (const rec of own) {
        const b = baselineByTask.get(rec.task);
        if (b !== undefined) (isScoredBenchOutcome(b) ? sharedTasks : droppedBaselineTasks).push(rec.task);
      }
      sharedTasks.sort(compareCodeUnits);
      droppedBaselineTasks.sort(compareCodeUnits);
      const [built, baseline] = [
        sharedTasks.flatMap((t) => ownByTask.get(t) ?? []),
        sharedTasks.flatMap((t) => baselineByTask.get(t) ?? []),
      ];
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
  if (own.some((r) => !r.recordValid)) faults.push(`${role} invalid score/file/build`);
  if (strict) {
    for (const msg of new Set(own.flatMap((r) => r.strictFaults))) faults.push(`${role} ${msg}`);
  }
  if (own.some((r) => !isScoredBenchOutcome(r))) faults.push(`${role} undelivered`);
  if (own.some((r) => r.peekedCount > 0)) faults.push(`${role} PEEKED`);
  if (own.some((r) => r.provenanceFaults.length > 0)) {
    faults.push(`${role} provenance (${[...new Set(own.flatMap((r) => r.provenanceFaults))].join(", ")})`);
  }
  const [first] = own;
  if (first !== undefined) {
    if (new Set(own.map((r) => r.harness)).size !== 1) faults.push(`${role} mixed harness digests`);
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
  const baseByTask = new Map(baseline.map((r) => [r.task, r]));
  return built.flatMap((b) => {
    const a = baseByTask.get(b.task);
    if (a === undefined) return [];
    return [
      ...(b.rubricHash !== null && a.rubricHash !== null && b.rubricHash !== a.rubricHash
        ? [`rubricHash differs on ${b.task}`]
        : []),
      ...(b.judgeHash !== null && a.judgeHash !== null && b.judgeHash !== a.judgeHash
        ? [`judgeHash differs on ${b.task}`]
        : []),
      ...((b.cap ?? null) !== (a.cap ?? null) ? [`cap differs on ${b.task}`] : []),
    ];
  });
}

function pairHasFaults(
  store: string,
  pair: PairedBenchArm,
  snap: StoreSnapshot,
  opts: Pick<PairContract, "requiredTasks" | "canonicalTotals">,
): boolean {
  const [ownBuilt, ownBase] = [snap.byArm.get(pair.arm) ?? [], snap.byArm.get(pair.baselineArm) ?? []];
  return (
    armFaults(store, pair.arm, ownBuilt, snap, { role: "built", ...opts }).length > 0 ||
    armFaults(store, pair.baselineArm, ownBase, snap, {
      role: "baseline",
      ...opts,
      leadHarness: pair.harness,
    }).length > 0 ||
    pairInstrumentFaults(pair.built, pair.baseline).length > 0
  );
}

export function contractFilterFor(
  benchName: string | undefined,
  opts: Pick<PairContract, "expectedRuntime" | "expectedCampaign"> = {},
): PairContract {
  return {
    ...(benchName === "jobbench"
      ? {
          requiredTasks: JOBBENCH_TASKS,
          canonicalTotals: JOBBENCH_CANONICAL_MAX,
          baselineTier: "bareSolver" as const,
          requireNative: true,
        }
      : {}),
    ...opts,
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
  return (
    pairedArmsOf(snap.records)
      .filter((p) => {
        if (p.runtime !== p.baselineRuntime || p.droppedBaselineTasks.length > 0) return false;
        if (contract.arm !== undefined && p.arm !== contract.arm) return false;
        if (contract.harness !== undefined && p.harness !== contract.harness) return false;
        if (contract.harness === undefined && promotedDigests.length > 0 && !rankOf.has(p.harness)) {
          return false;
        }
        if (contract.requireNative === true && !isNativeRuntime(p.runtime)) return false;
        if (contract.expectedRuntime !== undefined) {
          const ok =
            p.runtime === contract.expectedRuntime ||
            (contract.allowCustomJudgeEffort === true &&
              (p.runtime.startsWith(`${contract.expectedRuntime}, judged at `) ||
                p.runtime.startsWith(`${contract.expectedRuntime}, judged by `)));
          if (!ok) return false;
        }
        if (contract.baselineTier !== undefined && p.baselineTier !== contract.baselineTier) return false;
        if (
          contract.expectedCampaign !== undefined &&
          p.built.some((r) => r.campaign !== null && r.campaign !== contract.expectedCampaign)
        ) {
          return false;
        }
        return !pairHasFaults(store, p, snap, contract);
      })
      .toSorted(
        (a, b) =>
          (rankOf.get(b.harness) ?? -1) - (rankOf.get(a.harness) ?? -1) ||
          Number(isNativeRuntime(b.runtime)) - Number(isNativeRuntime(a.runtime)) ||
          b.sharedTasks.length - a.sharedTasks.length ||
          Number(b.baselineTier === "bareSolver") - Number(a.baselineTier === "bareSolver") ||
          compareCodeUnits(a.arm, b.arm),
      )[0] ?? null
  );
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
  const opts = {
    requiredTasks: benchName === undefined ? undefined : requiredBenchTasks(benchName),
    canonicalTotals: benchName === "jobbench" ? JOBBENCH_CANONICAL_MAX : undefined,
  };
  return pairedArmsOf(snap.records)
    .filter((p) => {
      if (p.runtime !== p.baselineRuntime || p.droppedBaselineTasks.length > 0) return false;
      if (
        options.includeTabled !== true &&
        scoredCovers(join(store, "scored", `${p.arm}.txt`), p.sharedTasks.length)
      ) {
        return false;
      }
      const [ownBuilt, ownBase] = [snap.byArm.get(p.arm) ?? [], snap.byArm.get(p.baselineArm) ?? []];
      return (
        ownBuilt.length === ownBase.length &&
        ownBuilt.length === p.sharedTasks.length &&
        !pairHasFaults(store, p, snap, opts)
      );
    })
    .map((p) => ({ label: p.arm, baseline: p.baselineArm }))
    .toSorted((a, b) => compareCodeUnits(a.label, b.label));
}

export function probeStore(store: string, benchName?: string) {
  const arms: Record<string, string> = {};
  const programsOf: Record<string, string> = {};
  const exportDigests: Record<string, string> = {};
  const modes: Record<string, "claude" | "pi"> = {};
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
      arms[entry.name] = meta.harness;
      modes[entry.name] = meta.mode === "pi" ? "pi" : "claude";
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
    completedPairs: completedBenchPairs(store, benchName, { includeTabled: true }),
  };
}

if (import.meta.main) {
  const [verb, store, benchName] = Bun.argv.slice(2);
  if (verb !== "probe" || store === undefined) {
    console.error("usage: bench-store.ts probe <store> [bench]");
    runtimeProcess.exitCode = 1;
  } else {
    console.log(capturedJsonStringify(probeStore(store, benchName)));
  }
}
