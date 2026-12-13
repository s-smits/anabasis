import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asNumber, asRecord, asString, isNumber, isRecord, isString } from "#src/meta/json-shape.ts";
import type { JsonObject, JsonValue } from "#src/meta/json-shape.ts";
import { basename, join } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import type { Bench } from "./host-config.ts";

const FAILED_REASON_PREFIXES = [
  "opus judge failed",
  "claude judge failed",
  "llm judge failed",
  "judge failed",
  "failed to get judge response",
  "judge raised an exception:",
] as const;
const FAILED_AFTER_RETRY_RE = /^failed after \d+\s+(?:attempt|attempts|retry|retries)(?:$|[.:;])/u;

export function isFailedReasonText(candidate: unknown): boolean {
  if (!isString(candidate)) return false;
  const normalized = candidate.trim().toLowerCase();
  return (
    FAILED_AFTER_RETRY_RE.test(normalized) ||
    FAILED_REASON_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  );
}

export function hasFailedReasonPrefix(row: JsonObject, res: JsonObject): boolean {
  for (const err of [res.error, row.error]) {
    if (isString(err) && err.trim() !== "") return true;
  }
  for (const candidate of [res.overall_reasoning, row.overall_reasoning, res.reasoning, row.reasoning]) {
    if (isFailedReasonText(candidate)) return true;
  }
  return false;
}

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

export const isTerminalSolverOutcome = (value: unknown): value is string =>
  isString(value) && TERMINAL_SOLVER_OUTCOMES.has(value);

export type SolverTier = "bareSolver" | "baseStarter" | "builtSolver";

export interface PairFilter {
  readonly harness?: string | undefined;
  readonly arm?: string | undefined;
  readonly expectedCampaign?: string | undefined;
  readonly runtimePrefix?: string | undefined;
  readonly expectedRuntime?: string | undefined;
  readonly baselineTier?: SolverTier | undefined;
  readonly requiredTasks?: readonly string[] | undefined;
  readonly canonicalTotals?: ReadonlyMap<string, number> | undefined;
  readonly requireSameRuntime?: boolean | undefined;
  readonly requireExactTasks?: boolean | undefined;
  readonly requireDeliveredFlag?: boolean | undefined;
  readonly requireCleanMetadata?: boolean | undefined;
  readonly requireValid?: boolean | undefined;
}

export const BASELINE_PREFIXES = ["base-", "starter-"] as const;
export const CANONICAL_HARNESS_DIGEST = /^[0-9a-f]{64}$/u;
export const NATIVE_RUNTIME = /^pi-durable(?:$| \(|, )/u;
export const DEFAULT_BENCH_SOLVER = { model: "claude/claude-opus-5-5", effort: "high" } as const;
export const BARE_HARNESS_DIGEST = "08079533f10dda3b8549a83156564a84807126753349a7a2ea49d95d20c4c2e5";
export const isNativeRuntime = (runtime: string): boolean => NATIVE_RUNTIME.test(runtime);

const LEGACY_PI_STARTER_DIGEST = "26cefa2d376237cb521a8a312989495ed972ebc1fba098bc906a8a13ff14fc7f";

export function baselineRecordProvenanceOk(
  rec: {
    readonly buildOf: string | null;
    readonly harness: string;
    readonly portableHarness: string | null;
    readonly runtime: string;
    readonly rubricHash: string | null;
  },
  opts: {
    readonly tier: SolverTier;
    readonly hasLock?: boolean | undefined;
    readonly requireCanonicalNative?: boolean | undefined;
    readonly leadHarness?: string | undefined;
    readonly leadEffective?: string | undefined;
  },
): boolean {
  const effective = rec.portableHarness ?? rec.harness;
  if (
    opts.leadHarness !== undefined &&
    (rec.harness === opts.leadHarness || effective === opts.leadEffective)
  ) {
    return false;
  }
  if (opts.tier === "bareSolver") {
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
  if (opts.tier !== "baseStarter" || rec.buildOf !== "starter") return false;
  if (!isNativeRuntime(rec.runtime)) {
    return effective === rec.harness && (rec.harness === "" || CANONICAL_HARNESS_DIGEST.test(rec.harness));
  }
  const modern = opts.hasLock === true || rec.rubricHash !== null || opts.requireCanonicalNative === true;
  if (modern) return rec.harness === BARE_HARNESS_DIGEST && effective === BARE_HARNESS_DIGEST;
  return (
    effective === rec.harness &&
    (rec.harness === BARE_HARNESS_DIGEST || rec.harness === LEGACY_PI_STARTER_DIGEST)
  );
}
export const DEFAULT_PAIR_CAP_USD = 250;
const JOBBENCH_MIN_PROMO = 2;
const SWEEP_NAMESPACE = "jb-cc-agg1";

export const JOBBENCH_CANONICAL = [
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
export const JOBBENCH_CANONICAL_MAX: ReadonlyMap<string, number> = new Map(JOBBENCH_CANONICAL);

export const benchMinPromo = (entry: Pick<Bench, "name" | "minPromo">): number =>
  entry.minPromo ?? (entry.name === "jobbench" ? JOBBENCH_MIN_PROMO : 1);

export const requiredBenchTasks = (benchName: string): readonly string[] | undefined =>
  benchName === "jobbench" ? JOBBENCH_TASKS : undefined;

export const isBaselineArmName = (arm: string): boolean =>
  BASELINE_PREFIXES.some((prefix) => arm.startsWith(prefix));

export function validateArmName(
  name: string,
  options: { readonly allowBaselinePrefix?: boolean } = {},
): void {
  if (
    name === "" ||
    name === "." ||
    name === ".." ||
    name.includes("__") ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    name.startsWith("_") ||
    name.endsWith("_") ||
    name.startsWith(SWEEP_NAMESPACE)
  ) {
    throw new Error(
      `--name '${name}' must be a plain label without '/', '__', leading/trailing '_', or '${SWEEP_NAMESPACE}'`,
    );
  }
  if (options.allowBaselinePrefix === false && isBaselineArmName(name)) {
    throw new Error(`--name '${name}' uses a reserved baseline prefix (base- or starter-)`);
  }
}

export const taskFile = (task: string): string => `${task.replace("/", "__")}.json`;

const TASK_SEGMENT_RE = /^[A-Za-z0-9._-]+$/u;

const isSafeTaskSegment = (seg: string): boolean =>
  seg !== "" &&
  seg !== "." &&
  seg !== ".." &&
  !seg.startsWith("_") &&
  !seg.endsWith("_") &&
  !seg.includes("__") &&
  TASK_SEGMENT_RE.test(seg);

export function isValidTaskId(task: string): boolean {
  const parts = task.split("/");
  return parts.length === 2 && parts.every(isSafeTaskSegment);
}

export function isSafeStoredTaskId(task: string): boolean {
  const parts = task.split("/");
  return (parts.length === 1 || parts.length === 2) && parts.every(isSafeTaskSegment);
}

export function validateTaskId(task: string): void {
  if (!isValidTaskId(task)) {
    throw new Error(`malformed JobBench task id '${task}' (expected '<profession>/task<N>')`);
  }
}

function isContainedEntry(root: string, relParts: readonly string[], leafKind: "dir" | "file"): boolean {
  if (!existsSync(root)) return false;
  let realRoot: string;
  try {
    const rStat = lstatSync(root);
    if (!rStat.isDirectory() && !rStat.isSymbolicLink()) return false;
    realRoot = realpathSync(root);
  } catch {
    return false;
  }
  let cur = root;
  for (let i = 0; i < relParts.length; i += 1) {
    const seg = relParts[i] ?? "";
    if (
      seg === "" ||
      seg === "." ||
      seg === ".." ||
      seg.includes("/") ||
      seg.includes("\\") ||
      seg.includes("\0")
    ) {
      return false;
    }
    cur = join(cur, seg);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st === undefined || st.isSymbolicLink()) return false;
    const isLast = i === relParts.length - 1;
    if (isLast ? (leafKind === "file" ? !st.isFile() : !st.isDirectory()) : !st.isDirectory()) {
      return false;
    }
  }
  try {
    return containsPath(realpathSync(cur), realRoot);
  } catch {
    return false;
  }
}

export const isContainedRealDir = (root: string, relParts: readonly string[]): boolean =>
  isContainedEntry(root, relParts, "dir");

export const isContainedRegularFile = (root: string, relParts: readonly string[]): boolean =>
  isContainedEntry(root, relParts, "file");

export function isContainedAbsentOrEmptyDir(root: string, relParts: readonly string[]): boolean {
  if (!existsSync(root)) return true;
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return false;
  }
  let cur = root;
  for (const seg of relParts) {
    if (
      seg === "" ||
      seg === "." ||
      seg === ".." ||
      seg.includes("/") ||
      seg.includes("\\") ||
      seg.includes("\0")
    ) {
      return false;
    }
    cur = join(cur, seg);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st === undefined) return true;
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  try {
    return containsPath(realpathSync(cur), realRoot) && readdirSync(cur).length === 0;
  } catch {
    return false;
  }
}

export function metaPeekedMatches(raw: JsonObject, meta: JsonObject, modern = false): boolean {
  if (!("peeked" in meta) || meta.peeked === undefined) return !modern;
  if (!Array.isArray(meta.peeked) || !meta.peeked.every(isString)) return false;
  if (!Array.isArray(raw.peeked) || !raw.peeked.every(isString)) return false;
  const a = [...meta.peeked].toSorted();
  const b = [...raw.peeked].toSorted();
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export interface CutEntry {
  readonly file: string;
  readonly chars: number;
}

export function isCutList(val: unknown): val is readonly CutEntry[] {
  return (
    Array.isArray(val) &&
    val.every(
      (item) =>
        isRecord(item) &&
        isString(item.file) &&
        item.file !== "" &&
        isNumber(item.chars) &&
        Number.isInteger(item.chars) &&
        item.chars > 0,
    )
  );
}

const sortCuts = (items: readonly CutEntry[]): CutEntry[] =>
  items.toSorted((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.chars - b.chars));

export function metaCutMatches(raw: JsonObject, meta: JsonObject, modern = false): boolean {
  if (!("cut" in meta) || meta.cut === undefined) return !modern;
  if (meta.cut === null) return raw.cut === null;
  if (!isCutList(meta.cut) || !isCutList(raw.cut)) return false;
  const a = sortCuts(meta.cut);
  const b = sortCuts(raw.cut);
  return (
    a.length === b.length && a.every((item, i) => item.file === b[i]?.file && item.chars === b[i]?.chars)
  );
}

function judgeSpendLedgerForTask(
  store: string,
  arm: string,
  task: string,
): { readonly status: "absent" | "corrupt" | "unknown" } | { readonly status: "ok"; readonly total: number } {
  const metaDir = join(store, "judged-meta");
  const dirStat = lstatSync(metaDir, { throwIfNoEntry: false });
  if (dirStat === undefined) return { status: "absent" };
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { status: "corrupt" };
  const file = join(metaDir, `${arm}.spend.jsonl`);
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st === undefined) return { status: "absent" };
  if (!isContainedRegularFile(store, ["judged-meta", `${arm}.spend.jsonl`])) return { status: "corrupt" };
  let seen = false;
  let known = true;
  let total = 0;
  try {
    for (const line of readFileSync(file, "utf8")
      .split("\n")
      .filter((each) => each.trim() !== "")) {
      const parsed = asRecord(capturedJsonParse(line));
      if (parsed === null || !isString(parsed.task)) return { status: "corrupt" };
      if (parsed.task !== task) continue;
      seen = true;
      if (!isNumber(parsed.usd) || !Number.isFinite(parsed.usd) || parsed.usd < 0) known = false;
      else total += parsed.usd;
    }
  } catch {
    return { status: "corrupt" };
  }
  if (!seen) return { status: "absent" };
  return known ? { status: "ok", total } : { status: "unknown" };
}

const ATTEMPT_LINE_RE =
  /^\[(\d\d):(\d\d):(\d\d)\] attempt (\d+): rc=(-?\d+) result=(\S+) turns=(\d+) tools=(\d+) cost_usd=(unknown|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/u;
const ATTEMPT_ANY_RE = /\battempt \d+:/u;
const RUN_START_RE = /^\[[^\]]+\] run\b.*\battempt (\d+) -> (.+)$/u;
const TERMINAL_LINE_RE = /^\[[\d:]+\] (?:output -> |NO OUTPUT for )/u;

export interface ParsedRolloutAttempt {
  readonly clock: readonly number[];
  readonly result: string;
  readonly usd: number;
  readonly unknownCost: boolean;
}

export function parseRolloutLogText(text: string): {
  readonly attempts: readonly ParsedRolloutAttempt[];
  readonly runTargets: readonly string[];
  readonly hasTerminal: boolean;
  readonly hadUnknownAttempt: boolean;
  readonly hadMalformedOrUnknown: boolean;
  readonly hasOpenAttempt: boolean;
} {
  const attempts: ParsedRolloutAttempt[] = [];
  const runTargets: string[] = [];
  let started = 0;
  let openAttempt: number | null = null;
  const seenResults = new Set<number>();
  let hadMalformed = false;
  let hasTerminal = false;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trimEnd();
    const startMatch = RUN_START_RE.exec(line);
    if (startMatch !== null) {
      const n = Number(startMatch[1]);
      if (hasTerminal || openAttempt !== null || !Number.isInteger(n) || n !== started + 1) {
        hadMalformed = true;
      }
      started += 1;
      openAttempt = n;
      runTargets.push(basename((startMatch[2] ?? "").trim()));
      continue;
    }
    if (TERMINAL_LINE_RE.test(line)) {
      if (hasTerminal || openAttempt !== null) hadMalformed = true;
      hasTerminal = true;
      continue;
    }
    const strict = ATTEMPT_LINE_RE.exec(line);
    if (strict !== null) {
      const n = Number(strict[4]);
      if (hasTerminal || !Number.isInteger(n) || n < 1 || seenResults.has(n)) {
        hadMalformed = true;
      }
      if (started > 0) {
        if (openAttempt !== n) hadMalformed = true;
        else openAttempt = null;
      } else if (n !== attempts.length + 1) {
        hadMalformed = true;
      }
      seenResults.add(n);
      const result = strict[6] ?? "";
      const costRaw = strict[9] ?? "unknown";
      const usd = costRaw === "unknown" ? Number.NaN : Number(costRaw);
      const unknownCost = result === "None" || !Number.isFinite(usd) || usd < 0;
      attempts.push({
        clock: strict.slice(1, 4).map(Number),
        result,
        usd: unknownCost ? 0 : usd,
        unknownCost,
      });
    } else if (ATTEMPT_ANY_RE.test(line)) {
      hadMalformed = true;
    }
  }
  const hasOpenAttempt =
    !hadMalformed && !hasTerminal && openAttempt !== null && started === attempts.length + 1;
  const hadMalformedOrUnknown =
    hadMalformed ||
    (started > 0 && started !== attempts.length && !hasOpenAttempt) ||
    attempts.some((attempt) => attempt.unknownCost);
  const hadUnknownAttempt = hadMalformedOrUnknown || hasOpenAttempt;
  return { attempts, runTargets, hasTerminal, hadUnknownAttempt, hadMalformedOrUnknown, hasOpenAttempt };
}

function rolloutSolveSpendForTask(
  store: string,
  task: string,
  label: string,
): { readonly status: "absent" | "corrupt" | "unknown" } | { readonly status: "ok"; readonly total: number } {
  const logDir = join(store, "dataset", ".harness2-logs");
  const st = lstatSync(logDir, { throwIfNoEntry: false });
  if (st === undefined) return { status: "absent" };
  if (!isContainedRealDir(store, ["dataset", ".harness2-logs"])) return { status: "corrupt" };
  const prefix = `hevo_${task.replace("/", "_")}_${label}_`;
  const files = readdirSync(logDir)
    .filter(
      (name) => name.startsWith(prefix) && /^\d{8}_\d{6}(?:_\d+)?\.log$/u.test(name.slice(prefix.length)),
    )
    .toSorted();
  if (files.length === 0) return { status: "absent" };
  let seen = false;
  let unknown = false;
  let total = 0;
  for (const name of files) {
    if (!isContainedRegularFile(store, ["dataset", ".harness2-logs", name])) return { status: "corrupt" };
    const parsed = parseRolloutLogText(readFileSync(join(logDir, name), "utf8"));
    if (parsed.hadUnknownAttempt) {
      seen = true;
      unknown = true;
    }
    for (const attempt of parsed.attempts) {
      seen = true;
      total += attempt.usd;
    }
  }
  if (!seen) return { status: "absent" };
  return unknown ? { status: "unknown" } : { status: "ok", total };
}

export function recordedSpendMatchesSummary(args: {
  readonly store: string;
  readonly arm: string;
  readonly task: string;
  readonly label: string;
  readonly raw: JsonObject;
  readonly modern: boolean;
}): boolean {
  const { store, arm, task, label, raw, modern } = args;
  const judgeLedger = judgeSpendLedgerForTask(store, arm, task);
  if (judgeLedger.status === "corrupt") return false;
  if (judgeLedger.status === "unknown" && raw.judgeUsd !== null && raw.judgeUsd !== undefined) return false;
  if (
    judgeLedger.status === "ok" &&
    (!isNumber(raw.judgeUsd) || !Number.isFinite(raw.judgeUsd) || raw.judgeUsd + 1e-6 < judgeLedger.total)
  ) {
    return false;
  }
  if (!modern) return true;
  const solveLedger = rolloutSolveSpendForTask(store, task, label);
  if (solveLedger.status === "corrupt") return false;
  if (solveLedger.status === "unknown" && raw.solveUsd !== null && raw.solveUsd !== undefined) return false;
  if (
    solveLedger.status === "ok" &&
    (!isNumber(raw.solveUsd) || !Number.isFinite(raw.solveUsd) || raw.solveUsd + 1e-6 < solveLedger.total)
  ) {
    return false;
  }
  return true;
}

export function campaignNameOf(rawOf: string | null): string | null {
  const trimmed = rawOf?.trim().replace(/\/+$/u, "") ?? "";
  if (trimmed === "" || trimmed === "starter" || trimmed === "base" || trimmed.startsWith("sweep ")) {
    return null;
  }
  const leaf = basename(trimmed);
  return leaf === "" || leaf === "starter" || leaf === "base" ? null : leaf;
}

export interface ExportMetaSnapshot {
  readonly harness: string | null;
  readonly mode: "claude" | "pi" | "invalid" | null;
  readonly hasPortableDigest?: boolean | undefined;
  readonly portableDigest?: JsonValue | undefined;
  readonly hasCampaign: boolean;
  readonly campaign: JsonValue | undefined;
  readonly hasEmbeddedBuild: boolean;
  readonly embeddedBuild: JsonValue | undefined;
  readonly hasBuildJson: boolean;
  readonly buildJsonValid: boolean;
  readonly hasBuildOf: boolean;
  readonly buildOf: JsonValue | undefined;
  readonly hasBuildUsd: boolean;
  readonly buildUsd: JsonValue | undefined;
  readonly requiresTransformProof?: boolean | undefined;
  readonly hasTransformProof?: boolean | undefined;
  readonly transformProofValid?: boolean | undefined;
  readonly hasExportDigest?: boolean | undefined;
  readonly exportDigestValid?: boolean | undefined;
  readonly toolchainDigestValid?: boolean | undefined;
  readonly programsOfValid?: boolean | undefined;
}

interface ExportProvenanceRow {
  readonly harness?: string | undefined;
  readonly portableHarness?: string | null | undefined;
  readonly runtime?: string | undefined;
  readonly buildOf: string | null;
  readonly buildUsd: number | null;
  readonly buildValid: boolean;
  readonly campaign: string | null;
}

export function parseExportMode(rawMode: JsonValue | undefined): "claude" | "pi" | "invalid" | null {
  if (rawMode === undefined || rawMode === null) return null;
  if (rawMode === "pi" || rawMode === "claude") return rawMode;
  return "invalid";
}

function parsePortableDigestField(meta: ExportMetaSnapshot): {
  readonly valid: boolean;
  readonly digest: string | null;
} {
  if (meta.hasPortableDigest !== true) return { valid: true, digest: null };
  if (meta.portableDigest === null) return { valid: true, digest: null };
  if (isString(meta.portableDigest) && CANONICAL_HARNESS_DIGEST.test(meta.portableDigest)) {
    return { valid: true, digest: meta.portableDigest };
  }
  return { valid: false, digest: null };
}

function parsedExportSidecar(
  meta: ExportMetaSnapshot,
  allowLegacy = meta.mode !== "pi",
): {
  readonly malformed: boolean;
  readonly isLegacy: boolean;
  readonly buildOf: string | null;
  readonly buildUsd: number | null;
  readonly exportCampaign: string | null;
  readonly portableDigest: string | null;
} {
  const portable = parsePortableDigestField(meta);
  if (meta.mode === "invalid" || !portable.valid) {
    return {
      malformed: true,
      isLegacy: false,
      buildOf: null,
      buildUsd: null,
      exportCampaign: null,
      portableDigest: null,
    };
  }
  const { digest: portableDigest } = portable;
  const isLegacy = allowLegacy && meta.mode !== "pi";
  if (!meta.hasCampaign && !isLegacy) {
    return {
      malformed: true,
      isLegacy,
      buildOf: null,
      buildUsd: null,
      exportCampaign: null,
      portableDigest,
    };
  }
  const campaignValid =
    !meta.hasCampaign || meta.campaign === null || (isString(meta.campaign) && meta.campaign.trim() !== "");
  if (!campaignValid) {
    return {
      malformed: true,
      isLegacy,
      buildOf: null,
      buildUsd: null,
      exportCampaign: null,
      portableDigest,
    };
  }
  const exportCampaign = asString(meta.campaign);
  const embBuild = meta.hasEmbeddedBuild ? asRecord(meta.embeddedBuild) : null;
  const embOf = embBuild === null ? null : asString(embBuild.of);
  const embUsd = embBuild !== null && isNumber(embBuild.usd) ? embBuild.usd : null;
  const embInvalid =
    meta.hasEmbeddedBuild &&
    (embBuild === null ||
      embOf === null ||
      embOf.trim() === "" ||
      embUsd === null ||
      !Number.isFinite(embUsd) ||
      embUsd < 0);
  if (embInvalid) {
    return {
      malformed: true,
      isLegacy,
      buildOf: null,
      buildUsd: null,
      exportCampaign,
      portableDigest,
    };
  }
  if (!meta.hasBuildJson) {
    return {
      malformed: false,
      isLegacy,
      buildOf: embOf,
      buildUsd: embUsd,
      exportCampaign,
      portableDigest,
    };
  }
  const of = meta.buildJsonValid && meta.hasBuildOf ? asString(meta.buildOf) : null;
  const rawUsd = meta.hasBuildUsd ? meta.buildUsd : undefined;
  const usdValid =
    rawUsd === undefined
      ? isLegacy && embBuild === null
      : isNumber(rawUsd) && Number.isFinite(rawUsd) && rawUsd >= 0;
  const ofValid =
    of !== null &&
    of.trim() !== "" &&
    (!meta.hasCampaign ||
      (meta.campaign === null
        ? of === "base" || of === "starter"
        : of === meta.campaign ||
          (isLegacy && campaignNameOf(of) !== null && campaignNameOf(of) === meta.campaign)));
  const embMatches =
    embBuild === null || (embOf === of && isNumber(rawUsd) && Math.abs((embUsd ?? 0) - rawUsd) <= 1e-6);
  if (!meta.buildJsonValid || !usdValid || !ofValid || !embMatches) {
    return {
      malformed: true,
      isLegacy,
      buildOf: null,
      buildUsd: null,
      exportCampaign,
      portableDigest,
    };
  }
  return {
    malformed: false,
    isLegacy,
    buildOf: of,
    buildUsd: asNumber(rawUsd),
    exportCampaign,
    portableDigest,
  };
}

export const isExportSidecarMalformed = (meta: ExportMetaSnapshot): boolean =>
  parsedExportSidecar(meta, meta.mode !== "pi").malformed;

export function exportMetaMatchesRecords(
  meta: ExportMetaSnapshot | null,
  expectedHarness: string,
  records: readonly ExportProvenanceRow[],
  opts: {
    readonly isHistorical: boolean;
    readonly requireTree: boolean;
    readonly hasTreeOrBuild?: boolean | undefined;
  },
): boolean {
  if (!records.every((rec) => rec.buildValid)) return false;
  if (meta === null) {
    return !opts.requireTree && opts.hasTreeOrBuild !== true;
  }
  if (meta.harness === null || meta.harness !== expectedHarness) return false;
  if (
    meta.exportDigestValid === false ||
    meta.toolchainDigestValid === false ||
    meta.programsOfValid === false ||
    (meta.hasTransformProof === true && meta.transformProofValid === false)
  ) {
    return false;
  }
  if (
    !opts.isHistorical &&
    meta.requiresTransformProof === true &&
    (meta.hasTransformProof !== true ||
      meta.transformProofValid !== true ||
      meta.hasExportDigest !== true ||
      meta.exportDigestValid !== true)
  ) {
    return false;
  }
  const isNative = records.some((rec) => rec.runtime !== undefined && isNativeRuntime(rec.runtime));
  if (isNative && meta.mode !== "pi") return false;
  const sidecar = parsedExportSidecar(meta, opts.isHistorical && !isNative);
  if (sidecar.malformed) return false;
  const portableMatches = records.every((rec) => {
    const recEffective = rec.portableHarness ?? rec.harness ?? expectedHarness;
    if (sidecar.portableDigest !== null) return recEffective === sidecar.portableDigest;
    if (meta.hasPortableDigest === true && meta.portableDigest === null) {
      return rec.portableHarness === null || rec.portableHarness === undefined;
    }
    return opts.isHistorical || recEffective === expectedHarness;
  });
  if (!portableMatches) return false;
  if (meta.hasBuildJson) {
    return records.every(
      (rec) =>
        (rec.buildOf === sidecar.buildOf ||
          (sidecar.isLegacy && rec.campaign !== null && rec.campaign === campaignNameOf(sidecar.buildOf))) &&
        (sidecar.buildUsd === null ||
          rec.buildUsd === null ||
          Math.abs(rec.buildUsd - sidecar.buildUsd) <= 1e-6),
    );
  }
  if (!opts.isHistorical) return false;
  const embOk =
    sidecar.buildOf === null ||
    records.every(
      (rec) =>
        rec.buildOf === sidecar.buildOf &&
        (sidecar.buildUsd === null ||
          rec.buildUsd === null ||
          Math.abs(rec.buildUsd - sidecar.buildUsd) <= 1e-6),
    );
  return (
    embOk &&
    (sidecar.exportCampaign === null ||
      records.every(
        (rec) => rec.buildOf === sidecar.exportCampaign || rec.campaign === sidecar.exportCampaign,
      ))
  );
}

export const isJobBenchTaskList = (tasks: readonly string[] | undefined): boolean =>
  tasks !== undefined &&
  tasks.length === JOBBENCH_TASKS.length &&
  new Set(tasks).size === JOBBENCH_TASKS.length &&
  tasks.every((task) => JOBBENCH_CANONICAL_MAX.has(task));

export const matchesRuntimePrefix = (runtime: string, prefix: string): boolean =>
  runtime === prefix || runtime.startsWith(`${prefix} (`) || runtime.startsWith(`${prefix}, `);

export function contractFilterFor(
  benchName: string | undefined,
  options: {
    readonly expectedCampaign?: string | undefined;
    readonly expectedRuntime?: string | undefined;
    readonly baselineTier?: SolverTier | undefined;
    readonly requiredTasks?: readonly string[] | undefined;
  } = {},
): PairFilter {
  const canonical = benchName === "jobbench" || isJobBenchTaskList(options.requiredTasks);
  const requiredTasks =
    options.requiredTasks ?? (benchName === undefined ? undefined : requiredBenchTasks(benchName));
  return {
    requireSameRuntime: true,
    ...(canonical
      ? {
          runtimePrefix: "pi-durable",
          baselineTier: options.baselineTier ?? "bareSolver",
          canonicalTotals: JOBBENCH_CANONICAL_MAX,
          requireExactTasks: true,
          requireDeliveredFlag: true,
          requireCleanMetadata: true,
        }
      : options.baselineTier === undefined
        ? {}
        : { baselineTier: options.baselineTier }),
    ...(requiredTasks === undefined ? {} : { requiredTasks }),
    ...(options.expectedCampaign === undefined ? {} : { expectedCampaign: options.expectedCampaign }),
    ...(options.expectedRuntime === undefined ? {} : { expectedRuntime: options.expectedRuntime }),
  };
}
