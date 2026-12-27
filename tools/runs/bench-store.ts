import { usesExternalWebSearch } from "#src/agent/backends/antigravity-auth.ts";
import { epochsOf, retainedPromotedDigests } from "#src/campaign/climb.ts";
import { awaitingPromotion, openingOf } from "#src/campaign/opening.ts";
import { BARE_HARNESS_DIGEST } from "#src/harness/files.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { existsSync, isContainedRealDir, readdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  isBoolean,
  isNumber,
  isString,
  type JsonObject,
  textOf,
} from "#src/meta/json-shape.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { compareCodeUnits, hashJsonValue } from "#src/meta/digest.ts";
import {
  BASELINE_PREFIXES,
  type BlindRegistry,
  CONDITION_LOCK_FILE,
  DEFAULT_JUDGE_EFFORT,
  DEFAULT_JUDGE_MODEL,
  findJudgeDetailsIn,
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

export type CriteriaCount = readonly [passed: number, total: number] | null;

export interface BenchRecord {
  readonly arm: string;
  readonly task: string;
  readonly harness: string;
  readonly portableHarness: string | null;
  readonly runtime: string;
  readonly tier: SolverTier;
  readonly points: number;
  readonly total: number;
  readonly criteria: CriteriaCount;
  readonly solveUsd: number;
  readonly reservedUsd: number;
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
  readonly arm?: string | undefined;
  readonly expectedCampaign?: string | undefined;
  readonly expectedRuntime?: string | undefined;
  readonly baselineTier?: SolverTier | undefined;
  readonly canonicalTotals?: ReadonlyMap<string, number> | undefined;
  readonly allowCustomJudgeEffort?: boolean | undefined;
}

const CANONICAL_HARNESS_DIGEST = /^[0-9a-f]{64}$/u;
const NATIVE_RUNTIME = /^pi-durable(?:$| \(|, )/u;
const DEFAULT_BENCH_SOLVER = { model: "claude/claude-opus-5-5", effort: "high" } as const;
const LEGACY_PI_STARTER_DIGEST = "26cefa2d376237cb521a8a312989495ed972ebc1fba098bc906a8a13ff14fc7f";
const TERMINAL_SOLVER_OUTCOMES: ReadonlySet<unknown> = new Set([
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
  TERMINAL_SOLVER_OUTCOMES.has(value);
export const isScoredBenchOutcome = (rec: {
  readonly delivered: boolean;
  readonly terminalOutcome: string | null;
}): boolean => rec.delivered || isTerminalSolverOutcome(rec.terminalOutcome);
export const benchMinPromo = (entry: Pick<Bench, "name" | "minPromo">): number => entry.minPromo ?? 1;
export const requiredBenchTasks = (benchName?: string): readonly string[] | undefined =>
  benchName === "jobbench" ? JOBBENCH_TASKS : undefined;
const finiteNonNegative = (value: unknown): number | null =>
  isNumber(value) && Number.isFinite(value) && value >= 0 ? value : null;

export function conditionOf(raw: JsonObject): string {
  const [runtime, solver, effort] = [
    textOf(raw.runtime, "claude-code"),
    textOf(raw.solver),
    textOf(raw.effort),
  ];
  const isDefaultPi =
    runtime === "pi-durable" &&
    (solver === "" || solver === DEFAULT_BENCH_SOLVER.model) &&
    (effort === "" || effort === DEFAULT_BENCH_SOLVER.effort);
  const tag = isDefaultPi ? "" : `${solver}${effort === "" ? "" : `@${effort}`}`;
  const base = `${tag === "" ? runtime : `${runtime} (${tag})`}${raw.externalWebSearch === true ? "+web" : ""}`;
  const [jm, je] = [textOf(raw.judgeModel), textOf(raw.judgeEffort)];
  const judgeM = jm !== DEFAULT_JUDGE_MODEL ? jm : "";
  const judgeE = je !== DEFAULT_JUDGE_EFFORT ? je : "";
  const suffix =
    judgeM !== ""
      ? `, judged by ${judgeM}${judgeE === "" ? "" : `@${judgeE}`}`
      : judgeE === ""
        ? ""
        : `, judged at ${judgeE}`;
  return `${base}${suffix}`;
}

export function expectedBenchCondition(events: readonly LogEvent[]): string {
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
  });
}

export function benchEligibilityOf(events: readonly LogEvent[], minPromo: number) {
  const retained = retainedPromotedDigests(events);
  const last = epochsOf(events).at(-1);
  const unconfirmed =
    last !== undefined &&
    last.reference !== "starter" &&
    last.incumbentOnly !== true &&
    last.confirmed !== true;
  const pending = [
    ...(awaitingPromotion(events).length > 0 ? ["the promotion of a reported step"] : []),
    ...(unconfirmed ? ["a promotion that no starter comparison confirmed"] : []),
  ];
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
  if (origin === "base" || record.arm === "base" || /^(?:base|bare)-/u.test(record.arm)) return "bareSolver";
  return origin === "starter" || record.arm.startsWith("starter-") ? "baseStarter" : "builtSolver";
}

export const uniformRuntime = (records: readonly { readonly runtime: string }[]): string | null =>
  new Set(records.map(({ runtime }) => runtime)).size === 1 ? (records[0]?.runtime ?? null) : null;

function sumCriteria(counts: readonly CriteriaCount[]): CriteriaCount {
  let [passed, total] = [0, 0];
  for (const count of counts) {
    if (count === null) return null;
    [passed, total] = [passed + count[0], total + count[1]];
  }
  return [passed, total];
}

export function criteriaFromRubrics(rubrics: unknown): CriteriaCount {
  if (!Array.isArray(rubrics)) return null;
  return sumCriteria(
    rubrics.map((entry) => {
      const r = asRecord(asRecord(entry)?.result);
      return r !== null && isNumber(r.criteria_passed) && isNumber(r.criteria_count)
        ? [r.criteria_passed, r.criteria_count]
        : null;
    }),
  );
}

export function criteriaOfDetails(datasetDir: string, task: string, label: string): CriteriaCount {
  if (label === "") return null;
  const file = findJudgeDetailsIn(join(datasetDir, task, "eval_result", `eval_${label}`));
  return file === null ? null : criteriaFromRubrics(readJsonRecordContained(datasetDir, file)?.rubrics);
}

export function formatCriteria(counts: readonly CriteriaCount[]): string {
  const sum = sumCriteria(counts);
  return sum === null ? "?/?" : `${String(sum[0])}/${String(sum[1])}`;
}

function baselineProvenanceOk(rec: BenchRecord, hasLock: boolean, leadHarness?: string): boolean {
  const eff = rec.portableHarness ?? rec.harness;
  if (leadHarness !== undefined && rec.harness === leadHarness) return false;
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
  if (trimmed.startsWith("sweep ")) return null;
  const rawLeaf = basename(trimmed);
  const leaf = rawLeaf === "log.jsonl" ? basename(dirname(trimmed)) : rawLeaf;
  return ["", ".", "starter", "base"].includes(leaf) ? null : leaf;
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
  const [arm, label] = [textOf(raw.arm, armDir), textOf(raw.label)];
  const buildObj = asRecord(raw.build);
  const buildOf = asString(buildObj?.of);
  const criteria: CriteriaCount =
    isNumber(raw.criteriaPassed) && isNumber(raw.criteriaTotal)
      ? [raw.criteriaPassed, raw.criteriaTotal]
      : criteriaOfDetails(join(store, "dataset"), raw.task, label);
  const [parsedSolveUsd, parsedJudgeUsd] = [finiteNonNegative(raw.solveUsd), finiteNonNegative(raw.judgeUsd)];
  const spendKnown = parsedSolveUsd !== null && parsedJudgeUsd !== null;
  const [runtime, harness] = [conditionOf(raw), textOf(raw.harness)];
  const [rubricHash, judgeHash] = [asString(raw.rubricHash), asString(raw.judgeHash)];
  const recordValid =
    fileName === taskFile(raw.task) &&
    arm === armDir &&
    Number.isFinite(raw.points) &&
    Number.isFinite(raw.total) &&
    raw.total > 0 &&
    raw.points >= 0 &&
    raw.points <= raw.total &&
    (raw.build == null ||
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
    criteria,
    solveUsd: parsedSolveUsd ?? 0,
    reservedUsd: finiteNonNegative(raw.reservedUsd) ?? 0,
    judgeUsd: parsedJudgeUsd ?? 0,
    spendKnown,
    cutCount: asArray(raw.cut).length,
    cutUnknown: raw.cut === null,
    peekedCount: asArray(raw.peeked).length,
    delivered: raw.delivered !== false,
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
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .toSorted(compareCodeUnits)) {
    if (options.includeBlinded !== true && withheldConfirmationFor(blind, arm) !== null) {
      withheldArms.push(arm);
      continue;
    }
    const lockState = readConditionLock(store, arm);
    locks.set(arm, lockState);
    const files = readdirSync(join(root, arm))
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

const compareCandidatePairs = (a: PairedBenchArm, b: PairedBenchArm): number =>
  Number(b.runtime === b.baselineRuntime) - Number(a.runtime === a.baselineRuntime) ||
  b.sharedTasks.length - a.sharedTasks.length ||
  compareCodeUnits(a.baselineArm, b.baselineArm);

export function pairedArmsOf(
  records: readonly BenchRecord[],
  accept?: (pair: PairedBenchArm) => boolean,
): PairedBenchArm[] {
  const byArm = Map.groupBy(records, ({ arm }) => arm);
  const pairs: PairedBenchArm[] = [];
  for (const [arm, rawOwn] of [...byArm.entries()].toSorted(([a], [b]) => compareCodeUnits(a, b))) {
    if (rawOwn.some((rec) => rec.tier !== "builtSolver")) continue;
    const ownRuntime = uniformRuntime(rawOwn);
    const own = rawOwn.toSorted((a, b) => compareCodeUnits(a.task, b.task));
    const candidates: PairedBenchArm[] = [];
    for (const baselineArm of BASELINE_PREFIXES.map((p) => `${p}${arm}`)) {
      const baselineAll = byArm.get(baselineArm) ?? [];
      const baseRuntime = uniformRuntime(baselineAll);
      if (ownRuntime === null || baseRuntime === null) continue;
      const baselineByTask = new Map(baselineAll.map((rec) => [rec.task, rec]));
      const shared: (readonly [BenchRecord, BenchRecord])[] = [];
      const droppedBaselineTasks: string[] = [];
      for (const rec of own) {
        const b = baselineByTask.get(rec.task);
        if (b === undefined) continue;
        if (isScoredBenchOutcome(b)) shared.push([rec, b]);
        else droppedBaselineTasks.push(rec.task);
      }
      const first = shared[0];
      if (first === undefined) continue;
      const [lead, baseLead] = first;
      const sharedTasks = shared.map(([rec]) => rec.task);
      const built = shared.map(([rec]) => rec);
      const baseline = shared.map(([, b]) => b);
      const pair: PairedBenchArm = {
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
      };
      if (accept !== undefined && !accept(pair)) continue;
      candidates.push(pair);
    }
    const best = candidates.toSorted(compareCandidatePairs)[0];
    if (best !== undefined) pairs.push(best);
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
    readonly canonicalTotals?: ReadonlyMap<string, number> | undefined;
    readonly leadHarness?: string | undefined;
  },
): string[] {
  const { role, canonicalTotals, leadHarness } = options;
  const unique = new Set(own.map((r) => r.task));
  const lockState = snap.locks.get(arm) ?? { status: "missing", lock: null };
  const strict = canonicalTotals !== undefined || lockState.lock !== null;
  const faults: string[] = [];
  if (snap.fileCounts.get(arm) !== own.length) faults.push(`${role} corrupt judged file(s)`);
  if (canonicalTotals !== undefined) {
    const held = [...canonicalTotals.keys()].filter((t) => unique.has(t)).length;
    if (held < canonicalTotals.size)
      faults.push(`${role} incomplete ${String(held)}/${String(canonicalTotals.size)}`);
    if (unique.size > held) faults.push(`${role} +${String(unique.size - held)} extra task(s)`);
    if (own.some((r) => canonicalTotals.has(r.task) && r.total !== canonicalTotals.get(r.task)))
      faults.push(`${role} non-canonical task maxima`);
  }
  if (own.some((r) => !r.recordValid)) faults.push(`${role} invalid score/file/build`);
  if (strict) for (const msg of new Set(own.flatMap((r) => r.strictFaults))) faults.push(`${role} ${msg}`);
  if (own.some((r) => !isScoredBenchOutcome(r))) faults.push(`${role} undelivered`);
  if (own.some((r) => r.peekedCount > 0)) faults.push(`${role} PEEKED`);
  if (own.some((r) => r.provenanceFaults.length > 0))
    faults.push(`${role} provenance (${[...new Set(own.flatMap((r) => r.provenanceFaults))].join(", ")})`);
  const [first] = own;
  if (first !== undefined) {
    if (new Set(own.map((r) => r.harness)).size !== 1) faults.push(`${role} mixed harness digests`);
    if (strict && first.tier === "builtSolver") {
      if (
        (isNativeRuntime(first.runtime) || lockState.lock !== null) &&
        (!CANONICAL_HARNESS_DIGEST.test(first.harness) || first.harness === BARE_HARNESS_DIGEST)
      )
        faults.push(`${role} invalid built harness digest`);
    } else if (
      strict &&
      own.some(
        (rec) => rec.tier !== first.tier || !baselineProvenanceOk(rec, lockState.lock !== null, leadHarness),
      )
    )
      faults.push(`${role} invalid baseline provenance`);
    const fault = verifyLocalExport(
      store,
      arm,
      first.harness,
      lockState.lock?.exportDigest,
      lockState.lock?.tree,
    );
    if (fault !== null) faults.push(`${role} export (${fault})`);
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
      ...(b.cap !== a.cap ? [`cap differs on ${b.task}`] : []),
    ];
  });
}

export function pairFaults(
  store: string,
  pair: PairedBenchArm,
  snap: StoreSnapshot,
  opts: Pick<PairContract, "canonicalTotals">,
): string[] {
  const [ownBuilt, ownBase] = [snap.byArm.get(pair.arm) ?? [], snap.byArm.get(pair.baselineArm) ?? []];
  const [builtLock, baseLock] = [snap.locks.get(pair.arm)?.lock, snap.locks.get(pair.baselineArm)?.lock];
  const runtimeFaults =
    builtLock == null || baseLock == null
      ? []
      : (["solverHash", "pythonPackages", "sandboxed"] as const).flatMap((field) =>
          builtLock[field] !== baseLock[field] ? [`pair ${field} differs`] : [],
        );
  return [
    ...armFaults(store, pair.arm, ownBuilt, snap, { role: "built", ...opts }),
    ...armFaults(store, pair.baselineArm, ownBase, snap, {
      role: "baseline",
      ...opts,
      leadHarness: pair.harness,
    }),
    ...pairInstrumentFaults(pair.built, pair.baseline),
    ...runtimeFaults,
  ];
}

const pairHasFaults = (
  store: string,
  pair: PairedBenchArm,
  snap: StoreSnapshot,
  opts: Pick<PairContract, "canonicalTotals">,
): boolean => pairFaults(store, pair, snap, opts).length > 0;

export function contractFilterFor(
  benchName: string | undefined,
  opts: Pick<PairContract, "expectedRuntime" | "expectedCampaign"> = {},
): PairContract {
  return {
    ...(benchName === "jobbench"
      ? { canonicalTotals: JOBBENCH_CANONICAL_MAX, baselineTier: "bareSolver" as const }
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
  return (
    pairedArmsOf(snap.records, (p) => {
      if (p.runtime !== p.baselineRuntime) return false;
      if (contract.arm !== undefined && p.arm !== contract.arm) return false;
      if (promotedDigests.length > 0 && !promotedDigests.includes(p.harness)) return false;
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
      )
        return false;
      return !pairHasFaults(store, p, snap, contract);
    }).toSorted(
      (a, b) =>
        promotedDigests.lastIndexOf(b.harness) - promotedDigests.lastIndexOf(a.harness) ||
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
  const opts = { canonicalTotals: benchName === "jobbench" ? JOBBENCH_CANONICAL_MAX : undefined };
  return pairedArmsOf(snap.records, (p) => {
    if (
      p.runtime !== p.baselineRuntime ||
      (options.includeTabled !== true &&
        scoredCovers(join(store, "scored", `${p.arm}.txt`), p.sharedTasks.length))
    )
      return false;
    const [ownBuilt, ownBase] = [snap.byArm.get(p.arm) ?? [], snap.byArm.get(p.baselineArm) ?? []];
    return (
      ownBuilt.length === ownBase.length &&
      ownBuilt.length === p.sharedTasks.length &&
      !pairHasFaults(store, p, snap, opts)
    );
  }).map((p) => ({ label: p.arm, baseline: p.baselineArm }));
}

export function probeStore(store: string, benchName?: string) {
  const arms: Record<string, string> = {};
  const programsOf: Record<string, string> = {};
  const modes: Record<string, "claude" | "pi"> = {};
  const badExports: string[] = [];
  const trees = join(store, "trees");
  if (isContainedRealDir(store, trees)) {
    const names = readdirSync(trees, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map(({ name }) => name);
    for (const name of names.toSorted(compareCodeUnits)) {
      const meta = readJsonRecordContained(trees, join(trees, name, "export.json"));
      if (meta === null || !isString(meta.harness)) {
        badExports.push(`${name}: missing or invalid export.json`);
        continue;
      }
      arms[name] = meta.harness;
      modes[name] = meta.mode === "pi" ? "pi" : "claude";
      if (isString(meta.programsOf)) programsOf[name] = meta.programsOf;
      const reason = verifyLocalExport(store, name, meta.harness);
      if (reason !== null) badExports.push(`${name}: ${reason}`);
    }
  }
  const blind = readBlindRegistry(store);
  return {
    arms,
    modes,
    programsOf,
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
