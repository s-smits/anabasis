import { retainedPromotedDigests } from "#src/campaign/climb.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { pendingAfterReport } from "#src/campaign/signal.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { sha256, treeContent } from "#src/meta/digest.ts";
import { lstatSync, readdirSync, readFileSync, replaceFile, withFileLock } from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString, type JsonObject } from "#src/meta/json-shape.ts";
import { dirname, join } from "#src/meta/path.ts";
import {
  assertContainedNoSymlink,
  hasEscapingSymlinkInTree,
  isContainedRealDir,
  isContainedRegularFile,
} from "#src/meta/path-containment.ts";
import { compareCodeUnits, hashJsonValue } from "#src/meta/stable-json.ts";
import { usesExternalWebSearch } from "#src/agent/backends/models.ts";
import type { Bench } from "./host-config.ts";

export type SolverTier = "bareSolver" | "baseStarter" | "builtSolver";

export interface ConditionLock {
  readonly arm: string;
  readonly harness: string;
  readonly portableHarness?: string | undefined;
  readonly mode: "pi" | "claude";
  readonly runtime: string;
  readonly solver?: string | undefined;
  readonly effort?: string | undefined;
  readonly externalWebSearch?: true | undefined;
  readonly judgeModel?: string | undefined;
  readonly judgeEffort: string;
  readonly cap?: number | undefined;
  readonly maxUsd?: number | undefined;
  readonly peer?: string | undefined;
  readonly exportDigest?: string | undefined;
  readonly tree?: string | undefined;
  readonly judgeHash?: string | undefined;
  readonly rubrics?: Readonly<Record<string, string>> | undefined;
}

export interface BlindRegistry {
  readonly confirmSides: ReadonlyMap<string, string>;
  readonly incompleteConfirmSides: ReadonlyMap<string, string>;
  readonly allSides: ReadonlyMap<string, string>;
  readonly corrupt: readonly string[];
}

interface RolloutLogSummary {
  readonly usd: number;
  readonly costValid: boolean;
  readonly attempts: number;
  readonly ran: boolean;
  readonly seconds: number | null;
  readonly lastResult: string;
}

export const BASELINE_PREFIXES = ["base-", "starter-"] as const;
export const CANONICAL_HARNESS_DIGEST = /^[0-9a-f]{64}$/u;
export const NATIVE_RUNTIME = /^pi-durable(?:$| \(|, )/u;
const DEFAULT_BENCH_SOLVER = { model: "claude/claude-opus-5-5", effort: "high" } as const;
export const DEFAULT_JUDGE_MODEL = "claude/claude-opus-5-5";
export const DEFAULT_JUDGE_EFFORT = "medium";
export const DEFAULT_PAIR_CAP_USD = 250;
export const JUDGE_DETAILS_FILE = "claude-opus-5-5_judge.json";

export function judgeDetailsFileFor(model: string = DEFAULT_JUDGE_MODEL): string {
  if (model === DEFAULT_JUDGE_MODEL) return JUDGE_DETAILS_FILE;
  const leaf = model.split("/").at(-1) ?? model;
  return `${leaf.replaceAll(/[^A-Za-z0-9_-]+/gu, "-")}_judge.json`;
}

export function findJudgeDetailsIn(dir: string, suffix: "" | ".meta.json" = ""): string | null {
  const preferred = join(dir, `${JUDGE_DETAILS_FILE}${suffix}`);
  if (lstatSync(preferred, { throwIfNoEntry: false }) !== undefined) return preferred;
  if (!isContainedRealDir(dirname(dir), dir)) return null;
  const end = `_judge.json${suffix}`;
  const found = readdirSync(dir)
    .filter((entry) => entry.endsWith(end))
    .toSorted()[0];
  return found === undefined ? null : join(dir, found);
}
export const CONDITION_LOCK_FILE = ".condition.json";
export const SYNCED_PROGRAMS_ONLY_MARKER = ".synced-programs-only";
export { BARE_HARNESS_DIGEST } from "#src/harness/open.ts";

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
export const JOBBENCH_FIRST_TASK: readonly string[] = [JOBBENCH_CANONICAL[5][0]];
export const JOBBENCH_OUTSIDE_PAIR: readonly string[] = JOBBENCH_CANONICAL.slice(6).map(([task]) => task);
export const JOBBENCH_CANONICAL_MAX: ReadonlyMap<string, number> = new Map(JOBBENCH_CANONICAL);

const JOBBENCH_MIN_PROMO = 2;
const SWEEP_NAMESPACE = "jb-cc-agg1";
const SEALED_FILE = "sealed-professions.json";
const BLIND_DERIVATIVE_RE = /^(.+?)(?:-c\d+)?-j\d+$/u;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/task\d+$/u;
const FLOAT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u;
const DISPATCH_LINE_RE = /^\[[\d:]+\] run .+ attempt \d+ -> /gmu;
const ATTEMPT_LINE_RE =
  /^\[(\d\d):(\d\d):(\d\d)\] attempt \d+: rc=-?\d+ result=(\S*) turns=\d+ tools=\d+ cost_usd=(\S+)/gmu;
const FAILED_REASON_PREFIXES = [
  "opus judge failed",
  "claude judge failed",
  "llm judge failed",
  "judge failed",
  "failed to get judge response",
  "judge raised an exception:",
] as const;
const FAILED_AFTER_RETRY_RE = /^failed after \d+\s+(?:attempt|attempts|retry|retries)(?:$|[.:;])/u;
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

export const isNativeRuntime = (runtime: string): boolean => NATIVE_RUNTIME.test(runtime);
export const isBaselineArmName = (arm: string): boolean => BASELINE_PREFIXES.some((p) => arm.startsWith(p));
export const hasOneBefore = (task: string): boolean => !task.endsWith("/task1");
export const isCut = (record: { readonly cutCount: number; readonly cutUnknown: boolean }): boolean =>
  record.cutUnknown || record.cutCount > 0;
export const taskFile = (task: string): string => `${task.replace("/", "__")}.json`;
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

export function isFailedReasonText(candidate: unknown): boolean {
  if (!isString(candidate)) return false;
  const norm = candidate.trim().toLowerCase();
  return FAILED_AFTER_RETRY_RE.test(norm) || FAILED_REASON_PREFIXES.some((p) => norm.startsWith(p));
}

export function hasFailedReasonPrefix(row: JsonObject, res: JsonObject): boolean {
  for (const err of [res.error, row.error]) {
    if (isString(err) && err.trim() !== "") return true;
  }
  for (const field of [res.overall_reasoning, row.overall_reasoning, res.reasoning, row.reasoning]) {
    if (isFailedReasonText(field)) return true;
  }
  return false;
}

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

export function validateTaskId(task: string): void {
  if (!TASK_ID_RE.test(task) || task.includes("..")) {
    throw new Error(`malformed JobBench task id '${task}' (expected '<profession>/task<N>')`);
  }
}

export function conditionOf(raw: JsonObject): string {
  const runtime = isString(raw.runtime) ? raw.runtime : "claude-code";
  const solver = isString(raw.solver) ? raw.solver : "";
  const effort = isString(raw.effort) ? raw.effort : "";
  const isDefaultPi =
    runtime === "pi-durable" &&
    (solver === "" || solver === DEFAULT_BENCH_SOLVER.model) &&
    (effort === "" || effort === DEFAULT_BENCH_SOLVER.effort);
  const tag = isDefaultPi ? "" : `${solver}${effort === "" ? "" : `@${effort}`}`;
  const base = tag === "" ? runtime : `${runtime} (${tag})`;
  const ext = raw.externalWebSearch === true ? "+web" : "";
  const jm = isString(raw.judgeModel) && raw.judgeModel !== DEFAULT_JUDGE_MODEL ? raw.judgeModel : "";
  const je = isString(raw.judgeEffort) && raw.judgeEffort !== DEFAULT_JUDGE_EFFORT ? raw.judgeEffort : "";
  const judgeSuffix =
    jm !== "" ? `, judged by ${jm}${je === "" ? "" : `@${je}`}` : je === "" ? "" : `, judged at ${je}`;
  return `${base}${ext}${judgeSuffix}`;
}

export function expectedBenchCondition(
  events: readonly LogEvent[],
  judgeEffort?: string,
  judgeModel?: string,
): string {
  const opening = openingOf(events);
  const solver = opening?.solver ?? null;
  const externalWebSearch =
    opening?.externalWebSearch === true &&
    solver !== null &&
    usesExternalWebSearch(solver.model.split("/")[0] ?? "");
  return conditionOf({
    runtime: "pi-durable",
    ...(solver === null ? {} : { solver: solver.model, effort: solver.effort }),
    ...(externalWebSearch ? { externalWebSearch: true } : {}),
    ...(judgeModel === undefined ? {} : { judgeModel }),
    ...(judgeEffort === undefined ? {} : { judgeEffort }),
  });
}

export function benchEligibilityOf(events: readonly LogEvent[], minPromo: number) {
  const retained = retainedPromotedDigests(events);
  const pending = pendingAfterReport(events);
  const eligible = pending.length === 0 && retained.length >= minPromo && retained.length > 0;
  const reason =
    pending.length > 0
      ? `pending before outside read: ${pending.join(", ")}`
      : retained.length < Math.max(1, minPromo)
        ? `retained promotions ${String(retained.length)} below threshold ${String(Math.max(1, minPromo))}`
        : null;
  return { retained, pending, eligible, reason };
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

export function uniformRuntime(records: readonly { readonly runtime: string }[]): string | null {
  const runtimes = new Set(records.map(({ runtime }) => runtime));
  return runtimes.size === 1 ? (records[0]?.runtime ?? null) : null;
}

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

export function readJsonRecordContained(root: string, file: string): JsonObject | null {
  if (!isContainedRegularFile(root, file)) return null;
  try {
    return asRecord(capturedJsonParse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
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

export function parseRolloutLog(store: string, task: string, label: string): RolloutLogSummary {
  const dir = join(store, ".harness2-logs");
  if (!isContainedRealDir(store, dir)) {
    return { usd: 0, costValid: true, attempts: 0, ran: false, seconds: null, lastResult: "" };
  }
  const prefix = `hevo_${task.replace("/", "_")}_${label}_`;
  const logs = readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && /^\d{8}_\d{6}\.log$/u.test(name.slice(prefix.length)))
    .toSorted();
  let usd = 0;
  let costValid = true;
  let lastAttempts: { clock: number[]; result: string }[] = [];
  let lastText = "";
  for (const name of logs) {
    const file = join(dir, name);
    if (!isContainedRegularFile(dir, file)) continue;
    const text = readFileSync(file, "utf8");
    const parsed: { clock: number[]; result: string }[] = [];
    for (const match of text.matchAll(ATTEMPT_LINE_RE)) {
      const rawUsd = match[5] ?? "";
      const val = FLOAT_RE.test(rawUsd) ? Number(rawUsd) : Number.NaN;
      if (!Number.isFinite(val) || val < 0) costValid = false;
      else usd += val;
      parsed.push({ clock: match.slice(1, 4).map(Number), result: match[4] ?? "" });
    }
    const dispatches = [...text.matchAll(DISPATCH_LINE_RE)].length;
    if (dispatches > parsed.length) costValid = false;
    lastAttempts = parsed;
    lastText = text;
  }
  const stamp = /(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)\.log$/u
    .exec(logs.at(-1) ?? "")
    ?.slice(1)
    .map(Number);
  const end = lastAttempts.at(-1)?.clock;
  let seconds: number | null = null;
  if (stamp !== undefined && end !== undefined) {
    const [year = 0, month = 1, day = 1, ...clock] = stamp;
    const at = (hms: readonly number[]): number =>
      new Date(year, month - 1, day, hms[0] ?? 0, hms[1] ?? 0, hms[2] ?? 0).getTime() / 1000;
    seconds = (at(end) - at(clock) + 86_400) % 86_400;
  }
  const closed = /^\[[\d:]+\] (?:output -> |NO OUTPUT for )/mu.test(lastText);
  const lastResult = lastAttempts.at(-1)?.result ?? "";
  const ran = closed && lastResult !== "" && lastResult !== "None" && lastResult !== "refused";
  return { usd, costValid, attempts: lastAttempts.length, ran, seconds, lastResult };
}

export function readBlindRegistry(store: string): BlindRegistry {
  const confirmSides = new Map<string, string>();
  const incompleteConfirmSides = new Map<string, string>();
  const allSides = new Map<string, string>();
  const corrupt: string[] = [];
  const sealedPath = join(store, SEALED_FILE);
  if (lstatSync(sealedPath, { throwIfNoEntry: false }) !== undefined) {
    if (!isContainedRegularFile(store, sealedPath)) {
      corrupt.push(`${SEALED_FILE}: symlink or escaping path`);
    } else {
      try {
        const parsed = capturedJsonParse(readFileSync(sealedPath, "utf8"));
        if (!Array.isArray(parsed) || !parsed.every(isString)) corrupt.push(`${SEALED_FILE}: invalid JSON`);
      } catch {
        corrupt.push(`${SEALED_FILE}: unreadable JSON`);
      }
    }
  }
  const comps = join(store, "comparisons");
  if (lstatSync(comps, { throwIfNoEntry: false }) === undefined) {
    return { confirmSides, incompleteConfirmSides, allSides, corrupt };
  }
  if (!isContainedRealDir(store, comps)) {
    corrupt.push("comparisons: symlink or escaping path");
    return { confirmSides, incompleteConfirmSides, allSides, corrupt };
  }
  for (const entry of readdirSync(comps, { withFileTypes: true }).toSorted((a, b) =>
    compareCodeUnits(a.name, b.name),
  )) {
    const dir = join(comps, entry.name);
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      corrupt.push(`comparisons/${entry.name}: not a regular directory`);
      continue;
    }
    const termsPath = join(dir, "terms.json");
    if (!isContainedRegularFile(dir, termsPath)) {
      corrupt.push(`comparisons/${entry.name}/terms.json: missing or symlink`);
      continue;
    }
    const rawBytes = readFileSync(termsPath);
    const hashPath = join(dir, "terms.sha256");
    if (
      lstatSync(hashPath, { throwIfNoEntry: false }) !== undefined &&
      (!isContainedRegularFile(dir, hashPath) || readFileSync(hashPath, "utf8").trim() !== sha256(rawBytes))
    ) {
      corrupt.push(`comparisons/${entry.name}/terms.sha256: digest mismatch`);
    }
    let terms: JsonObject | null;
    try {
      terms = asRecord(capturedJsonParse(rawBytes.toString("utf8")));
    } catch {
      terms = null;
    }
    if (terms === null || !Array.isArray(terms.sides) || !Array.isArray(terms.tasks)) {
      corrupt.push(`comparisons/${entry.name}/terms.json: invalid terms`);
      continue;
    }
    const sides = terms.sides.filter(isString);
    const tasks = terms.tasks.filter(isString);
    const id = isString(terms.id) ? terms.id : entry.name;
    const allJudged =
      tasks.length > 0 &&
      sides.every((side) =>
        tasks.every((t) => isContainedRegularFile(store, join(store, "judged", side, taskFile(t)))),
      );
    const unblinded = allJudged && isContainedRegularFile(dir, join(dir, "unblinded.json"));
    const isConfirm = terms.confirm === true;
    for (const side of sides) {
      allSides.set(side, id);
      if (isConfirm && !unblinded) {
        confirmSides.set(side, id);
        if (!allJudged) incompleteConfirmSides.set(side, id);
      }
    }
  }
  return { confirmSides, incompleteConfirmSides, allSides, corrupt };
}

export function withheldConfirmationFor(registry: BlindRegistry, arm: string): string | null {
  const direct = registry.confirmSides.get(arm);
  if (direct !== undefined) return direct;
  const deriv = BLIND_DERIVATIVE_RE.exec(arm)?.[1];
  if (deriv !== undefined) {
    const match = registry.confirmSides.get(deriv);
    if (match !== undefined) return match;
  }
  if (registry.corrupt.length > 0) {
    const anyDirect =
      registry.allSides.get(arm) ?? (deriv === undefined ? undefined : registry.allSides.get(deriv));
    if (anyDirect !== undefined) return anyDirect;
    if (/^x[0-9a-f]{6}r\d+(?:-c\d+)?(?:-j\d+)?$/u.test(arm)) return "corrupt-blind-store";
  }
  return null;
}

export function redactBlindText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of [...new Set(secrets)]
    .filter((s) => s.length >= 3)
    .toSorted((a, b) => b.length - a.length)) {
    out = out.replaceAll(secret, "[redacted]");
  }
  return out;
}

export function readConditionLock(
  store: string,
  arm: string,
): { readonly status: "missing" | "corrupt" | "ok"; readonly lock: ConditionLock | null } {
  const file = join(store, "judged", arm, CONDITION_LOCK_FILE);
  if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return { status: "missing", lock: null };
  if (!isContainedRegularFile(store, file)) return { status: "corrupt", lock: null };
  const raw = readJsonRecordContained(store, file);
  if (
    raw === null ||
    raw.arm !== arm ||
    !isString(raw.harness) ||
    (raw.mode !== "pi" && raw.mode !== "claude") ||
    !isString(raw.runtime) ||
    !isString(raw.judgeEffort)
  ) {
    return { status: "corrupt", lock: null };
  }
  const rubricsObj = asRecord(raw.rubrics);
  const rubrics =
    rubricsObj === null
      ? undefined
      : Object.fromEntries(
          Object.entries(rubricsObj).flatMap(([k, v]) => (isString(v) ? [[k, v] as const] : [])),
        );
  return {
    status: "ok",
    lock: {
      arm: raw.arm,
      harness: raw.harness,
      portableHarness: isString(raw.portableHarness) ? raw.portableHarness : undefined,
      mode: raw.mode,
      runtime: raw.runtime,
      solver: isString(raw.solver) ? raw.solver : undefined,
      effort: isString(raw.effort) ? raw.effort : undefined,
      externalWebSearch: raw.externalWebSearch === true ? true : undefined,
      judgeModel: isString(raw.judgeModel) ? raw.judgeModel : undefined,
      judgeEffort: raw.judgeEffort,
      cap: isNumber(raw.cap) ? raw.cap : undefined,
      maxUsd: isNumber(raw.maxUsd) ? raw.maxUsd : undefined,
      peer: isString(raw.peer) ? raw.peer : undefined,
      exportDigest: isString(raw.exportDigest) ? raw.exportDigest : undefined,
      tree: isString(raw.tree) ? raw.tree : undefined,
      judgeHash: isString(raw.judgeHash) ? raw.judgeHash : undefined,
      rubrics,
    },
  };
}

export function writeConditionLock(store: string, arm: string, next: ConditionLock): ConditionLock {
  const dir = assertContainedNoSymlink(store, join(store, "judged", arm));
  return withFileLock(join(dir, ".condition.lock"), () => {
    const existing = readConditionLock(store, arm);
    if (existing.status === "corrupt") {
      throw new Error(`${arm}: corrupt ${CONDITION_LOCK_FILE}; refusing to mix conditions`);
    }
    if (existing.status === "ok" && existing.lock !== null) {
      const prev = existing.lock;
      const fields: (keyof ConditionLock)[] = [
        "harness",
        "portableHarness",
        "mode",
        "runtime",
        "solver",
        "effort",
        "externalWebSearch",
        "judgeModel",
        "judgeEffort",
        "cap",
        "exportDigest",
        "tree",
        "judgeHash",
      ];
      const mismatch = fields.find((k) => prev[k] !== next[k]);
      if (mismatch !== undefined) {
        throw new Error(
          `${arm}: condition lock mismatch on '${mismatch}' (locked ${capturedJsonStringify(prev[mismatch]) ?? "undefined"} vs ${capturedJsonStringify(next[mismatch]) ?? "undefined"})`,
        );
      }
      const mergedRubrics = { ...prev.rubrics, ...next.rubrics };
      for (const [t, h] of Object.entries(next.rubrics ?? {})) {
        if (prev.rubrics?.[t] !== undefined && prev.rubrics[t] !== h) {
          throw new Error(`${arm}: rubric hash mismatch for ${t} against locked condition`);
        }
      }
      const merged: ConditionLock = {
        ...prev,
        ...(next.maxUsd === undefined ? {} : { maxUsd: prev.maxUsd ?? next.maxUsd }),
        ...(next.peer === undefined ? {} : { peer: prev.peer ?? next.peer }),
        ...(Object.keys(mergedRubrics).length === 0 ? {} : { rubrics: mergedRubrics }),
      };
      replaceFile(join(dir, CONDITION_LOCK_FILE), `${capturedJsonStringify(merged, null, 2)}\n`);
      return merged;
    }
    replaceFile(join(dir, CONDITION_LOCK_FILE), `${capturedJsonStringify(next, null, 2)}\n`);
    return next;
  });
}

export function verifyLocalExport(
  store: string,
  arm: string,
  expectedHarness: string,
  expectedExportDigest?: string,
  lockedTree?: string,
): { readonly ok: boolean; readonly reason: string | null } {
  const defaultTree = join(store, "trees", arm);
  const usingLocked =
    lstatSync(defaultTree, { throwIfNoEntry: false }) === undefined && lockedTree !== undefined;
  const treeDir = usingLocked ? lockedTree : defaultTree;
  if (lstatSync(treeDir, { throwIfNoEntry: false }) === undefined) {
    return expectedExportDigest === undefined
      ? { ok: true, reason: null }
      : { ok: false, reason: "missing local tree for locked exportDigest" };
  }
  if (!isContainedRealDir(usingLocked ? dirname(treeDir) : store, treeDir)) {
    return { ok: false, reason: "tree dir is symlink/escaping" };
  }
  if (hasEscapingSymlinkInTree(treeDir))
    return { ok: false, reason: "escaping symlink inside exported tree" };
  const meta = readJsonRecordContained(treeDir, join(treeDir, "export.json"));
  if (meta === null) return { ok: false, reason: "missing or corrupt export.json" };
  if (expectedHarness !== "" && meta.harness !== expectedHarness) {
    return { ok: false, reason: `export.json harness disagrees with ${expectedHarness.slice(0, 8)}` };
  }
  const harnessDir = join(treeDir, "harness");
  if (
    isString(meta.programsOf) &&
    lstatSync(join(harnessDir, "agent", "BUILT_AGENTS.md"), { throwIfNoEntry: false }) !== undefined
  ) {
    return { ok: false, reason: "programs-of control tree cannot carry BUILT_AGENTS.md" };
  }
  if (expectedExportDigest !== undefined && meta.exportDigest !== expectedExportDigest) {
    return { ok: false, reason: "export.json exportDigest disagrees with lock" };
  }
  const wantDigest = expectedExportDigest ?? (isString(meta.exportDigest) ? meta.exportDigest : undefined);
  if (wantDigest !== undefined) {
    const treesDir = join(store, "trees");
    const isSyncedPartial =
      !usingLocked &&
      isContainedRegularFile(treesDir, join(treesDir, SYNCED_PROGRAMS_ONLY_MARKER)) &&
      !isContainedRealDir(treeDir, join(harnessDir, "agent"));
    if (!isSyncedPartial) {
      if (!isContainedRealDir(treeDir, harnessDir))
        return { ok: false, reason: "missing harness/ for exportDigest" };
      const actual = hashJsonValue(treeContent(harnessDir));
      if (actual !== wantDigest)
        return { ok: false, reason: `exportDigest mismatch (${actual.slice(0, 8)})` };
    }
  }
  return { ok: true, reason: null };
}
