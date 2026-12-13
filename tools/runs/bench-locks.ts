import { sha256, sha256OfFile, treeContent } from "#src/meta/digest.ts";
import { existsSync, lstatSync, readdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, asString, isNumber, isRecord, isString } from "#src/meta/json-shape.ts";
import type { JsonObject } from "#src/meta/json-shape.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import {
  hasFailedReasonPrefix,
  isContainedAbsentOrEmptyDir,
  isContainedRealDir,
  isContainedRegularFile,
  isFailedReasonText,
  isSafeStoredTaskId,
  isTerminalSolverOutcome,
  metaCutMatches,
  metaPeekedMatches,
  recordedSpendMatchesSummary,
} from "./bench-contract.ts";
import type { ParsedConditionLock } from "./bench-confirm.ts";

export { isTerminalSolverOutcome };
export const DEFAULT_CUT_CAP = 200_000;
export const DEFAULT_JUDGE_EFFORT = "medium";
export const JUDGE_DETAILS_FILE = "claude-opus-5-5_judge.json";
export interface RubricDef {
  readonly weight?: number;
}

const SHA256_HEX = /^[0-9a-f]{64}$/u;
const GIT_COMMIT_HEX = /^[0-9a-f]{7,40}$/u;

export {
  armExportProvenanceMatches,
  confirmLocksConsistent,
  deliveredTrajFile,
  isHistoricalTermsShape,
  isRegularFileNoSymlink,
  type ParsedConditionLock,
  standaloneArmExportOk,
  verifiedComparisonTerms,
  withheldConfirmationFor,
} from "./bench-confirm.ts";

export function isAbsentOrEmptyRealDir(dir: string): boolean {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (st === undefined) return true;
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  return readdirSync(dir).length === 0;
}

export function isRealDirNoSymlink(dir: string): boolean {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  return st !== undefined && !st.isSymbolicLink() && st.isDirectory() && !hasSymlink(dir);
}

export function isVerifiedTerminalUndelivered(raw: JsonObject): boolean {
  return (
    raw.delivered === false &&
    isTerminalSolverOutcome(raw.terminalOutcome) &&
    raw.points === 0 &&
    (raw.passed === 0 || raw.passed === null || raw.passed === undefined)
  );
}

const isHashMap = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((v) => isString(v) && SHA256_HEX.test(v));

function lockCapMatchesCondition(cap: number, condition: string): boolean {
  const match = /, cap (\d+)$/u.exec(condition);
  return cap === DEFAULT_CUT_CAP ? match === null : match !== null && Number(match[1]) === cap;
}

export function shortInstrumentTag(key: string): string {
  return key === "legacy" ? "legacy" : sha256(key).slice(0, 8);
}

export function parseConditionLockRaw(raw: unknown): ParsedConditionLock | null {
  if (
    !isRecord(raw) ||
    !isString(raw.arm) ||
    raw.arm === "" ||
    !isString(raw.harness) ||
    (raw.portableHarness !== undefined &&
      (!isString(raw.portableHarness) || !SHA256_HEX.test(raw.portableHarness))) ||
    !isString(raw.condition) ||
    raw.condition === "" ||
    !isNumber(raw.cap) ||
    !Number.isSafeInteger(raw.cap) ||
    raw.cap <= 0 ||
    !lockCapMatchesCondition(raw.cap, raw.condition) ||
    (raw.peer !== undefined &&
      (!isString(raw.peer) || raw.peer.split(",").some((part) => part.trim() === ""))) ||
    (raw.scorerCommit !== undefined &&
      raw.scorerCommit !== null &&
      (!isString(raw.scorerCommit) || !GIT_COMMIT_HEX.test(raw.scorerCommit))) ||
    (raw.judgeHash !== undefined &&
      raw.judgeHash !== null &&
      (!isString(raw.judgeHash) || !SHA256_HEX.test(raw.judgeHash))) ||
    (raw.rubrics !== undefined && !isHashMap(raw.rubrics)) ||
    (raw.inputs !== undefined && !isHashMap(raw.inputs))
  ) {
    return null;
  }
  const toMap = (val: unknown): Record<string, string> =>
    isHashMap(val) ? Object.fromEntries(Object.entries(val)) : {};
  return {
    arm: raw.arm,
    harness: raw.harness,
    portableHarness: asString(raw.portableHarness),
    condition: raw.condition,
    cap: raw.cap,
    peer: asString(raw.peer),
    rubrics: toMap(raw.rubrics),
    inputs: toMap(raw.inputs),
    scorerCommit: asString(raw.scorerCommit),
    judgeHash: asString(raw.judgeHash),
  };
}

const judgeEffortOf = (condition: string): string =>
  /, judged at ([^,]+)(?:,|$)/u.exec(condition)?.[1] ?? DEFAULT_JUDGE_EFFORT;

function readJsonObj(file: string): JsonObject | null {
  try {
    return asRecord(capturedJsonParse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

function hasSymlink(path: string): boolean {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st === undefined) return false;
  if (st.isSymbolicLink()) return true;
  return (
    st.isDirectory() &&
    readdirSync(path, { withFileTypes: true }).some(
      (entry) => entry.isSymbolicLink() || (entry.isDirectory() && hasSymlink(join(path, entry.name))),
    )
  );
}

function parseValidatedRubricRow(
  item: unknown,
  seen: Set<number>,
  rowCount: number,
  expectedRubrics?: readonly RubricDef[] | null,
):
  | { readonly fault: string }
  | {
      readonly fault: null;
      readonly score: number;
      readonly weight: number;
      readonly passed: number;
      readonly total: number;
    } {
  const row = asRecord(item);
  const res = asRecord(row?.result);
  if (row === null || res === null) return { fault: "malformed rubric entry" };
  if (hasFailedReasonPrefix(row, res)) return { fault: "a rubric the judge never answered" };
  if (
    !isNumber(row.index) ||
    !Number.isInteger(row.index) ||
    row.index < 0 ||
    row.index >= rowCount ||
    seen.has(row.index) ||
    !isNumber(row.weight) ||
    !Number.isFinite(row.weight) ||
    row.weight < 0 ||
    !isNumber(res.score) ||
    !Number.isFinite(res.score) ||
    res.score < 0 ||
    res.score > row.weight ||
    !isNumber(res.criteria_passed) ||
    !Number.isInteger(res.criteria_passed) ||
    res.criteria_passed < 0 ||
    !isNumber(res.criteria_count) ||
    !Number.isInteger(res.criteria_count) ||
    res.criteria_count < res.criteria_passed ||
    (res.score > 0 && res.criteria_passed === 0)
  ) {
    return { fault: "malformed rubric score or criteria" };
  }
  const wantWeight = expectedRubrics?.[row.index]?.weight;
  if (wantWeight !== undefined && Math.abs(row.weight - wantWeight) > 1e-6) {
    return {
      fault: `rubric ${String(row.index)} weight ${String(row.weight)} disagrees with rubrics file (${String(wantWeight)})`,
    };
  }
  seen.add(row.index);
  return {
    fault: null,
    score: res.score,
    weight: row.weight,
    passed: res.criteria_passed,
    total: res.criteria_count,
  };
}

export function validateJudgeDetails(
  record: JsonObject | null,
  expectedRubrics?: readonly RubricDef[] | null,
): { readonly fault: string } | { readonly fault: null; readonly passed: number; readonly total: number } {
  if (record === null) return { fault: "missing or non-object judgement" };
  if (isString(record.error) && record.error.trim() !== "") return { fault: `judge error: ${record.error}` };
  for (const key of ["overall_reasoning", "reasoning", "error"] as const) {
    if (isFailedReasonText(record[key])) return { fault: "judge failed" };
  }
  if (record.rubrics !== undefined && !Array.isArray(record.rubrics)) {
    return { fault: "invalid rubrics field" };
  }
  if (record.details !== undefined && !Array.isArray(record.details)) {
    return { fault: "invalid details field" };
  }
  const rows = Array.isArray(record.rubrics)
    ? record.rubrics
    : Array.isArray(record.details)
      ? record.details
      : null;
  if (rows === null || rows.length === 0) return { fault: "missing rubric results" };
  if (expectedRubrics !== undefined && expectedRubrics !== null && rows.length !== expectedRubrics.length) {
    return {
      fault: `rubric count (${String(rows.length)}) disagrees with rubrics file (${String(expectedRubrics.length)})`,
    };
  }
  const totalCount = record.total_count;
  if (totalCount !== undefined) {
    if (!isNumber(totalCount) || !Number.isInteger(totalCount) || totalCount < 0) {
      return { fault: "invalid total_count" };
    }
    if (rows.length !== totalCount) {
      return { fault: `partial: ${String(rows.length)}/${String(totalCount)} rubrics` };
    }
  }
  const seen = new Set<number>();
  let [sSum, wSum, cPassed, cTotal] = [0, 0, 0, 0];
  for (const item of rows) {
    const parsed = parseValidatedRubricRow(item, seen, rows.length, expectedRubrics);
    if (parsed.fault !== null) return parsed;
    [sSum, wSum, cPassed, cTotal] = [
      sSum + parsed.score,
      wSum + parsed.weight,
      cPassed + parsed.passed,
      cTotal + parsed.total,
    ];
  }
  const points = record.total_score;
  const most = record.max_score;
  if (
    !isNumber(points) ||
    !isNumber(most) ||
    !Number.isFinite(points) ||
    !Number.isFinite(most) ||
    most <= 0 ||
    points < 0 ||
    points > most
  ) {
    return { fault: "invalid judge score bounds" };
  }
  if (Math.abs(sSum - points) > 1e-6 || Math.abs(wSum - most) > 1e-6) {
    return { fault: "judge total disagrees with rubric sum" };
  }
  return { fault: null, passed: cPassed, total: cTotal };
}

function summaryCriteriaMatch(
  raw: JsonObject,
  rawTotals: { readonly passed: number; readonly total: number } | null,
): boolean {
  const hasP = raw.criteriaPassed !== undefined;
  const hasT = raw.criteriaTotal !== undefined;
  if (!hasP && !hasT) return true;
  if (!hasP || !hasT) return false;
  if (
    !isNumber(raw.criteriaPassed) ||
    !Number.isInteger(raw.criteriaPassed) ||
    !isNumber(raw.criteriaTotal) ||
    !Number.isInteger(raw.criteriaTotal) ||
    raw.criteriaPassed < 0 ||
    raw.criteriaTotal < raw.criteriaPassed
  ) {
    return false;
  }
  return (
    rawTotals === null || (raw.criteriaPassed === rawTotals.passed && raw.criteriaTotal === rawTotals.total)
  );
}

export function summaryOutputMatchesMeta(
  raw: JsonObject,
  meta: JsonObject,
  outputDir: string,
  modern: boolean,
  contained?: { readonly storeRoot: string; readonly relParts: readonly string[] },
): boolean {
  if (raw.delivered === false) {
    const emptyOk =
      contained === undefined
        ? isAbsentOrEmptyRealDir(outputDir)
        : isContainedAbsentOrEmptyDir(contained.storeRoot, contained.relParts);
    return (
      isVerifiedTerminalUndelivered(raw) &&
      meta.outputDigest === null &&
      meta.terminalOutcome === raw.terminalOutcome &&
      emptyOk
    );
  }
  if (modern && raw.delivered !== true) return false;
  if (raw.terminalOutcome !== undefined && raw.terminalOutcome !== null) return false;
  if (meta.terminalOutcome !== undefined && meta.terminalOutcome !== null) return false;
  if (!modern && !isString(meta.outputDigest)) return true;
  const dirOk =
    contained === undefined
      ? isRealDirNoSymlink(outputDir)
      : isContainedRealDir(contained.storeRoot, contained.relParts) && isRealDirNoSymlink(outputDir);
  return isString(meta.outputDigest) && dirOk && hashJsonValue(treeContent(outputDir)) === meta.outputDigest;
}

export const AMBIGUOUS_JUDGE_DETAILS = Symbol("ambiguous-judge-details");

export function resolveJudgeDetailsFile(
  evalDir: string,
  allowFallback: boolean,
): string | null | typeof AMBIGUOUS_JUDGE_DETAILS {
  const evalStat = lstatSync(evalDir, { throwIfNoEntry: false });
  if (evalStat === undefined) return null;
  if (evalStat.isSymbolicLink() || !evalStat.isDirectory()) return AMBIGUOUS_JUDGE_DETAILS;
  const found = readdirSync(evalDir)
    .filter((name) => name.endsWith("_judge.json"))
    .toSorted();
  if (found.length === 0) return null;
  if (found.length > 1) return AMBIGUOUS_JUDGE_DETAILS;
  const only = found[0];
  if (only === undefined) return null;
  if (!allowFallback && only !== JUDGE_DETAILS_FILE) return null;
  return join(evalDir, only);
}

export function metaUsdMatches(raw: JsonObject, meta: JsonObject): boolean {
  if (meta.usd === undefined || meta.usd === null) return true;
  if (!isNumber(meta.usd) || !Number.isFinite(meta.usd) || meta.usd < 0) return false;
  return isNumber(raw.judgeUsd) && Number.isFinite(raw.judgeUsd) && raw.judgeUsd + 1e-6 >= meta.usd;
}

function metaMatchesJudgeDetails(
  raw: JsonObject,
  meta: JsonObject,
  detailsFile: string,
  outputDir: string,
  opts: {
    readonly cap: number;
    readonly runtime: string;
    readonly modern: boolean;
    readonly containedOut?: { readonly storeRoot: string; readonly relParts: readonly string[] };
  },
): { readonly ok: boolean; readonly judgeHash: string | null } {
  const metaJudgeOk =
    meta.judgeHash === undefined || (isString(meta.judgeHash) && SHA256_HEX.test(meta.judgeHash));
  const ok =
    isString(meta.detailsDigest) &&
    sha256OfFile(detailsFile) === meta.detailsDigest &&
    meta.cap === opts.cap &&
    metaJudgeOk &&
    metaUsdMatches(raw, meta) &&
    metaPeekedMatches(raw, meta, opts.modern) &&
    metaCutMatches(raw, meta, opts.modern) &&
    (meta.effort === undefined ? !opts.modern : meta.effort === judgeEffortOf(opts.runtime)) &&
    (!opts.modern || meta.rubricHash === raw.rubricHash) &&
    summaryOutputMatchesMeta(raw, meta, outputDir, opts.modern, opts.containedOut);
  return { ok, judgeHash: isString(meta.judgeHash) && metaJudgeOk ? meta.judgeHash : null };
}

function evalChainState(storeRoot: string, relParts: readonly string[]): "ok" | "missing" | "bad" {
  let cur = storeRoot;
  for (const seg of relParts) {
    cur = join(cur, seg);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st === undefined) return "missing";
    if (st.isSymbolicLink() || !st.isDirectory()) return "bad";
  }
  return isContainedRealDir(storeRoot, relParts) ? "ok" : "bad";
}

const isSafeSeg = (s: string): boolean =>
  s !== "" && s !== "." && s !== ".." && !s.includes("/") && !s.includes("\\") && !s.includes("\0");

export function inspectJudgeDetails(
  raw: JsonObject,
  context: {
    readonly datasetDir: string | undefined;
    readonly evalLabel: string;
    readonly cap: number;
    readonly runtime: string;
    readonly hasLock?: boolean | undefined;
    readonly probeState?: "ok" | "missing" | "bad" | undefined;
    readonly probeJudgeHash?: string | null | undefined;
  },
): { readonly ok: boolean; readonly judgeHash: string | null } {
  const { datasetDir, evalLabel, cap, runtime, hasLock, probeState, probeJudgeHash } = context;
  if (!isString(raw.task) || !isSafeStoredTaskId(raw.task) || !isSafeSeg(evalLabel)) {
    return { ok: false, judgeHash: null };
  }
  const taskParts = raw.task.split("/");
  const storeRoot = datasetDir === undefined ? undefined : dirname(datasetDir);
  const evalParts = ["dataset", ...taskParts, "eval_result", `eval_${evalLabel}`];
  const chainState = storeRoot === undefined ? "missing" : evalChainState(storeRoot, evalParts);
  if (chainState === "bad") return { ok: false, judgeHash: null };
  const evalDir =
    datasetDir === undefined || chainState !== "ok"
      ? undefined
      : join(datasetDir, raw.task, "eval_result", `eval_${evalLabel}`);
  const metaFile = evalDir === undefined ? undefined : join(evalDir, "judge-meta.json");
  const hasMetaFile = metaFile !== undefined && lstatSync(metaFile, { throwIfNoEntry: false }) !== undefined;
  const hasRubricHash = isString(raw.rubricHash) && SHA256_HEX.test(raw.rubricHash);
  const modern = isString(raw.rubricHash) || hasLock === true || hasMetaFile;
  if (modern && !hasRubricHash) return { ok: false, judgeHash: null };
  if (!summaryCriteriaMatch(raw, null)) return { ok: false, judgeHash: null };
  if (probeState !== undefined) {
    const hashOk = probeJudgeHash === undefined || probeJudgeHash === null || SHA256_HEX.test(probeJudgeHash);
    if (!hashOk) return { ok: false, judgeHash: null };
    return {
      ok: probeState === "ok" ? true : probeState === "missing" ? !modern : false,
      judgeHash: probeJudgeHash ?? null,
    };
  }
  if (
    datasetDir === undefined ||
    storeRoot === undefined ||
    evalDir === undefined ||
    metaFile === undefined
  ) {
    return { ok: !modern, judgeHash: null };
  }
  const detailsFile = resolveJudgeDetailsFile(evalDir, modern);
  if (detailsFile === AMBIGUOUS_JUDGE_DETAILS) return { ok: false, judgeHash: null };
  if (detailsFile === null) return { ok: !modern, judgeHash: null };
  if (!isContainedRegularFile(storeRoot, [...evalParts, basename(detailsFile)])) {
    return { ok: false, judgeHash: null };
  }
  const details = readJsonObj(detailsFile);
  const validated = validateJudgeDetails(details);
  if (
    details === null ||
    validated.fault !== null ||
    details.total_score !== raw.points ||
    details.max_score !== raw.total ||
    !summaryCriteriaMatch(raw, validated)
  ) {
    return { ok: false, judgeHash: null };
  }
  const label = isString(raw.label) && raw.label !== "" ? raw.label : evalLabel;
  if (!isSafeSeg(label)) return { ok: false, judgeHash: null };
  const armName = isString(raw.arm) ? raw.arm : (evalLabel.split("__")[0] ?? "");
  if (!recordedSpendMatchesSummary({ store: storeRoot, arm: armName, task: raw.task, label, raw, modern })) {
    return { ok: false, judgeHash: null };
  }
  const metaStat = lstatSync(metaFile, { throwIfNoEntry: false });
  if (metaStat === undefined) return { ok: !modern, judgeHash: null };
  if (!isContainedRegularFile(storeRoot, [...evalParts, "judge-meta.json"]))
    return { ok: false, judgeHash: null };
  const meta = readJsonObj(metaFile);
  if (meta === null) return { ok: false, judgeHash: null };
  const outputDir = join(datasetDir, raw.task, "model_output", label);
  return metaMatchesJudgeDetails(raw, meta, detailsFile, outputDir, {
    cap,
    runtime,
    modern,
    containedOut: { storeRoot, relParts: ["dataset", ...taskParts, "model_output", label] },
  });
}

interface LockCheckRecord {
  readonly task: string;
  readonly harness: string;
  readonly portableHarness: string | null;
  readonly runtime: string;
  readonly cap: number;
  readonly rubricHash: string | null;
  readonly judgeHash?: string | null | undefined;
}

interface LockCheckPair {
  readonly arm: string;
  readonly baselineArm: string;
  readonly built: readonly LockCheckRecord[];
  readonly baseline: readonly LockCheckRecord[];
  readonly sharedTasks: readonly string[];
}

const peerIncludes = (peer: string | null, member: string): boolean =>
  peer === null ||
  peer
    .split(",")
    .map((p) => p.trim())
    .includes(member);

const normalizedPeerGroup = (arm: string, peer: string | null): string | null =>
  peer === null
    ? null
    : [
        ...new Set([
          arm,
          ...peer
            .split(",")
            .map((p) => p.trim())
            .filter((p) => p !== ""),
        ]),
      ]
        .toSorted()
        .join("\0");

export function lockMatchesRecords(
  lock: ParsedConditionLock | null | "corrupt",
  arm: string,
  records: readonly LockCheckRecord[],
  tasks: readonly string[],
): boolean {
  if (lock === "corrupt") return false;
  if (lock === null) return records.every((rec) => rec.rubricHash === null);
  if (lock.arm !== arm) return false;
  const expectedPortable = lock.portableHarness ?? lock.harness;
  for (const rec of records) {
    if (rec.harness !== lock.harness || rec.runtime !== lock.condition || rec.cap !== lock.cap) return false;
    const effectivePortable = rec.portableHarness ?? rec.harness;
    if (effectivePortable !== expectedPortable) return false;
    if (rec.rubricHash === null || lock.rubrics[rec.task] !== rec.rubricHash) return false;
    const recJudgeHash = rec.judgeHash ?? null;
    if (lock.judgeHash !== null && recJudgeHash !== lock.judgeHash) return false;
    if (lock.judgeHash === null && recJudgeHash !== null) return false;
  }
  return tasks.every(
    (task) =>
      isString(lock.rubrics[task]) &&
      SHA256_HEX.test(lock.rubrics[task]) &&
      isString(lock.inputs[task]) &&
      SHA256_HEX.test(lock.inputs[task]),
  );
}

export function locksAgreeOnPair(
  ownLock: ParsedConditionLock | null | "corrupt",
  baseLock: ParsedConditionLock | null | "corrupt",
  pair: LockCheckPair,
): boolean {
  if (ownLock === null && baseLock === null) {
    return [...pair.built, ...pair.baseline].every((rec) => rec.rubricHash === null);
  }
  if (ownLock === "corrupt" || baseLock === "corrupt" || ownLock === null || baseLock === null) return false;
  if (!lockMatchesRecords(ownLock, pair.arm, pair.built, pair.sharedTasks)) return false;
  if (!lockMatchesRecords(baseLock, pair.baselineArm, pair.baseline, pair.sharedTasks)) return false;
  if (ownLock.condition !== baseLock.condition || ownLock.cap !== baseLock.cap) return false;
  if (ownLock.scorerCommit !== baseLock.scorerCommit) return false;
  if (ownLock.judgeHash !== baseLock.judgeHash) return false;
  if (!peerIncludes(ownLock.peer, pair.baselineArm) || !peerIncludes(baseLock.peer, pair.arm)) return false;
  if (
    ownLock.peer !== null &&
    baseLock.peer !== null &&
    normalizedPeerGroup(ownLock.arm, ownLock.peer) !== normalizedPeerGroup(baseLock.arm, baseLock.peer)
  ) {
    return false;
  }
  return pair.sharedTasks.every((task) => {
    const [ownHash, baseHash] = [ownLock.rubrics[task], baseLock.rubrics[task]];
    const [ownIn, baseIn] = [ownLock.inputs[task], baseLock.inputs[task]];
    return (
      isString(ownHash) &&
      SHA256_HEX.test(ownHash) &&
      ownHash === baseHash &&
      isString(ownIn) &&
      SHA256_HEX.test(ownIn) &&
      ownIn === baseIn
    );
  });
}

export function readConditionLockSnapshot(
  store: string,
  arm: string,
): ParsedConditionLock | null | "corrupt" {
  const metaDir = join(store, "judged-meta");
  const dirStat = lstatSync(metaDir, { throwIfNoEntry: false });
  if (dirStat === undefined) return null;
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return "corrupt";
  const file = join(metaDir, `${arm}.condition.json`);
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st === undefined) return null;
  if (st.isSymbolicLink() || !st.isFile()) return "corrupt";
  return parseConditionLockRaw(readJsonObj(file)) ?? "corrupt";
}

export function pairLocksConsistent(store: string, pair: LockCheckPair): boolean {
  return locksAgreeOnPair(
    readConditionLockSnapshot(store, pair.arm),
    readConditionLockSnapshot(store, pair.baselineArm),
    pair,
  );
}

export function armRubricKey(
  records: readonly LockCheckRecord[],
  lock: ParsedConditionLock | null | "corrupt",
  tasks: readonly string[],
): string | null {
  if (lock === "corrupt") return null;
  const byTask = new Map(records.map((rec) => [rec.task, rec]));
  const parts: string[] = [];
  let missing = 0;
  for (const task of tasks.toSorted()) {
    const recHash = byTask.get(task)?.rubricHash ?? null;
    const lockHash = lock?.rubrics[task] ?? null;
    if (lock !== null && recHash === null) return null;
    if (recHash !== null && lockHash !== null && recHash !== lockHash) return null;
    const hash = recHash ?? lockHash;
    const inHash = lock?.inputs[task] ?? null;
    if (lock !== null && (inHash === null || !SHA256_HEX.test(inHash))) return null;
    if (hash === null || !SHA256_HEX.test(hash)) missing += 1;
    else parts.push(`${task}=${hash}@${inHash ?? "none"}`);
  }
  if (lock === null) return parts.length === 0 ? "legacy" : null;
  if (missing > 0 || parts.length === 0) return null;
  const scorer = lock.scorerCommit ?? "unpinned";
  const judge = lock.judgeHash ?? "unpinned";
  return `scorer=${scorer}\njudge=${judge}\n${parts.join("\n")}`;
}

export function pairRubricKey(store: string | null, pair: LockCheckPair): string | null {
  const ownKey = armRubricKey(
    pair.built,
    store === null ? null : readConditionLockSnapshot(store, pair.arm),
    pair.sharedTasks,
  );
  const baseKey = armRubricKey(
    pair.baseline,
    store === null ? null : readConditionLockSnapshot(store, pair.baselineArm),
    pair.sharedTasks,
  );
  return ownKey !== null && ownKey === baseKey ? ownKey : null;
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

export function criteriaOfDetails(
  datasetDir: string,
  task: string,
  label: string,
  evalLabel?: string,
): readonly [number | null, number | null] {
  const candidate = evalLabel !== undefined && evalLabel !== "" ? evalLabel : label;
  if (!isSafeStoredTaskId(task) || !isSafeSeg(candidate)) return [null, null];
  const taskParts = task.split("/");
  const storeRoot = dirname(datasetDir);
  const evalParts = ["dataset", ...taskParts, "eval_result", `eval_${candidate}`];
  if (!isContainedRealDir(storeRoot, evalParts)) return [null, null];
  const evalDir = join(datasetDir, task, "eval_result", `eval_${candidate}`);
  const file = resolveJudgeDetailsFile(evalDir, existsSync(join(evalDir, "judge-meta.json")));
  if (
    file !== null &&
    file !== AMBIGUOUS_JUDGE_DETAILS &&
    isContainedRegularFile(storeRoot, [...evalParts, basename(file)])
  ) {
    const rec = readJsonObj(file);
    return criteriaFromRubrics(Array.isArray(rec?.rubrics) ? rec.rubrics : rec?.details);
  }
  return [null, null];
}

export function formatCriteria(
  records: readonly { readonly criteriaPassed: number | null; readonly criteriaTotal: number | null }[],
): string {
  const [passed, total] = sumPairs(records.map((r) => [r.criteriaPassed, r.criteriaTotal] as const));
  return passed === null || total === null ? "?/?" : `${String(passed)}/${String(total)}`;
}
