import { BYTECODE } from "#src/meta/bundle-layout.ts";
import { sha256, sha256OfFile, treeContent } from "#src/meta/digest.ts";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  lockExclusiveSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe } from "#src/meta/git.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { isBoolean, isNumber, isRecord, isString, type JsonObject } from "#src/meta/json-shape.ts";
import { basename, dirname, join, relative, resolve } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import {
  CANONICAL_HARNESS_DIGEST,
  conditionMetaValid,
  conditionOf,
  DEFAULT_JUDGE_EFFORT,
  DEFAULT_PAIR_CAP_USD,
  isRegularFileNoSymlink,
  isVerifiedTerminalUndelivered,
  parseConditionLockRaw,
  resolveJudgeDetailsFile,
  summaryOutputMatchesMeta,
  taskFile,
} from "#tools/runs/bench-store.ts";
import {
  assertSealedProfessionsAllowed,
  registeredConfirmationPeersOf,
  type SealAuthContext,
} from "./confirm-seal.ts";
import {
  isContainedRealDir,
  isContainedRegularFile,
  isValidTaskId,
  metaCutMatches,
  metaPeekedMatches,
  type ParsedRolloutAttempt,
  parseRolloutLogText,
  recordedSpendMatchesSummary,
} from "#tools/runs/bench-contract.ts";
import {
  AMBIGUOUS_JUDGE_DETAILS,
  DEFAULT_CUT_CAP as MAX_CHARS_PER_FILE,
  metaUsdMatches,
} from "#tools/runs/bench-locks.ts";
import { judgeRecordFault, type RubricDef } from "./levels.ts";
import { readJson } from "./score-table.ts";

export { type ParsedRolloutAttempt, parseRolloutLogText };

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const TRAILING_TERMINAL_RE = /(?:\r?\n)?\[[\d:]+\] (?:output -> [^\n]*|NO OUTPUT for [^\n]*)\r?\n?$/u;
const JUDGE_LOG_QUEUES = new Map<string, Promise<void>>();
const TASK_JUDGE_RESERVE_USD: Readonly<Record<string, number>> = {
  "statisticians/task1": 55,
  "statisticians/task3": 35,
  "sociology_teachers_postsecondary/task2": 15,
  "social_science_research_assistants/task2": 15,
  "social_science_research_assistants/task3": 15,
  "statisticians/task2": 15,
  "supply_chain_managers/task2": 10,
  "biostatisticians/task2": 10,
};
const DEFAULT_JUDGE_RESERVE_USD = 25;
let tempSeq = 0;

export interface ArmConditionLock {
  readonly arm: string;
  readonly harness: string;
  readonly portableHarness?: string;
  readonly condition: string;
  readonly cap: number;
  readonly peer?: string;
  readonly rubrics?: Readonly<Record<string, string>>;
  readonly inputs?: Readonly<Record<string, string>>;
  readonly scorerCommit?: string | null;
  readonly judgeHash?: string | null;
}

export function maxUsdOf(raw: string | undefined, pi: boolean): number | null {
  if (raw === undefined) return pi ? DEFAULT_PAIR_CAP_USD : null;
  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("--max-usd takes a positive number of dollars");
  }
  return amount;
}

const metaDirOf = (out: string): string => join(out, "judged-meta");
const reservationsDirOf = (out: string): string => join(metaDirOf(out), "reservations");
export const conditionLockPathOf = (out: string, armName: string): string =>
  join(metaDirOf(out), `${armName}.condition.json`);
const spendPathOf = (out: string, armName: string): string => join(metaDirOf(out), `${armName}.spend.jsonl`);
const rolloutLogsLedgerPathOf = (out: string, armName: string): string =>
  join(metaDirOf(out), `${armName}.rollout-logs.jsonl`);
const currentScorerCommit = (): string | null => gitMaybe(REPO_ROOT, "rev-parse", "--short", "HEAD");
export const judgeReserveFor = (task: string): number =>
  TASK_JUDGE_RESERVE_USD[task] ?? DEFAULT_JUDGE_RESERVE_USD;
export const judgeEffortOfCondition = (condition: string): string =>
  /, judged at ([^,]+)(?:,|$)/u.exec(condition)?.[1] ?? DEFAULT_JUDGE_EFFORT;
const escapeRegExp = (value: string): string => value.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
export const rubricHashOf = (rubricsFile: string): string => sha256OfFile(rubricsFile);

export const isEvalExcludedPath = (relPath: string): boolean =>
  BYTECODE.test(relPath) ||
  relPath.endsWith(".pyc") ||
  relPath.endsWith(".pyo") ||
  relPath === ".DS_Store" ||
  relPath.endsWith("/.DS_Store");

export function assertContainedStorePath(
  storeRoot: string,
  targetPath: string,
  options: {
    readonly createDir?: boolean | undefined;
    readonly leafKind?: "dir" | "file" | undefined;
    readonly allowMissingLeaf?: boolean | undefined;
  } = {},
): string {
  const { createDir = false, leafKind = "dir", allowMissingLeaf = false } = options;
  const rootResolved = resolve(storeRoot);
  const targetResolved = resolve(targetPath);
  const rel = relative(rootResolved, targetResolved);
  if (rel.startsWith("..") || rel.startsWith("/")) {
    throw new Error(`${targetPath}: path escapes store root ${storeRoot}`);
  }
  const rootStat = lstatSync(rootResolved, { throwIfNoEntry: false });
  if (rootStat?.isSymbolicLink() === true) {
    throw new Error(`${storeRoot}: store root must not be a symbolic link`);
  }
  if (rootStat !== undefined && !rootStat.isDirectory()) {
    throw new Error(`${storeRoot}: store root must be a directory`);
  }
  if (createDir && rootStat === undefined) mkdirSync(rootResolved, { recursive: true });
  const parts = rel === "" ? [] : rel.split("/").filter((part) => part !== "" && part !== ".");
  const dirParts = leafKind === "file" ? parts.slice(0, -1) : parts;
  let cur = rootResolved;
  for (const part of dirParts) {
    cur = join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st !== undefined && (st.isSymbolicLink() || !st.isDirectory())) {
      throw new Error(`${cur}: refusing to traverse symlink or non-directory inside ${storeRoot}`);
    }
    if (st === undefined && createDir) mkdirSync(cur, { recursive: true });
  }
  const realRoot = existsSync(rootResolved) ? realpathSync(rootResolved) : rootResolved;
  if (leafKind === "file") {
    const leafStat = lstatSync(targetResolved, { throwIfNoEntry: false });
    if (leafStat !== undefined && (leafStat.isSymbolicLink() || !leafStat.isFile())) {
      throw new Error(`${targetPath}: refusing symlink or non-file inside ${storeRoot}`);
    }
    if (leafStat === undefined && !allowMissingLeaf) {
      throw new Error(`${targetPath}: missing regular file inside ${storeRoot}`);
    }
    const parent = dirname(targetResolved);
    if (existsSync(parent) && !containsPath(realpathSync(parent), realRoot)) {
      throw new Error(`${targetPath}: resolves outside store root ${storeRoot}`);
    }
    return targetResolved;
  }
  if (existsSync(targetResolved) && !containsPath(realpathSync(targetResolved), realRoot)) {
    throw new Error(`${targetPath}: resolves outside store root ${storeRoot}`);
  }
  return targetResolved;
}

export function hashEvalTree(evalDir: string): string | null {
  const rootStat = lstatSync(evalDir, { throwIfNoEntry: false });
  if (rootStat === undefined) return null;
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`${evalDir}: evaluator directory must be a real directory without symlinks`);
  }
  const judgePy = join(evalDir, "judge.py");
  const judgeStat = lstatSync(judgePy, { throwIfNoEntry: false });
  if (judgeStat === undefined) return null;
  if (judgeStat.isSymbolicLink() || !judgeStat.isFile()) {
    throw new Error(`${judgePy}: evaluator entrypoint must be a regular file`);
  }
  const assertNoSymlinks = (dir: string, relPrefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
      if (isEvalExcludedPath(rel)) continue;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`${full}: evaluator tree must not contain symbolic links`);
      }
      if (entry.isDirectory()) assertNoSymlinks(full, rel);
      else if (!entry.isFile()) {
        throw new Error(`${full}: evaluator tree must contain only regular files and directories`);
      }
    }
  };
  assertNoSymlinks(evalDir, "");
  const entries = treeContent(evalDir)
    .filter(({ path }) => !isEvalExcludedPath(path))
    .map((entry) => ({ ...entry, mode: entry.mode & ~0o7000 }));
  return hashJsonValue({ entries, judgePy: sha256OfFile(judgePy) });
}

export function judgeHashOf(jb: string): string | null {
  return hashEvalTree(join(jb, "eval"));
}

function canonicalLockTarget(targetPath: string): string {
  let cur = resolve(targetPath);
  for (let depth = 0; depth < 16; depth += 1) {
    if (existsSync(cur)) return realpathSync(cur);
    const link = lstatSync(cur, { throwIfNoEntry: false });
    if (link?.isSymbolicLink() === true) {
      cur = resolve(dirname(cur), readlinkSync(cur));
      continue;
    }
    const parent = dirname(cur);
    if (parent === cur) return cur;
    if (existsSync(parent)) return join(realpathSync(parent), basename(cur));
    return cur;
  }
  return cur;
}

export async function withJudgeLogLock<T>(shimLog: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (shimLog === undefined) return await fn();
  const target = canonicalLockTarget(shimLog);
  mkdirSync(dirname(target), { recursive: true });
  const probeFd = openSync(target, existsSync(target) ? "r" : "a");
  let queueKey: string;
  try {
    const st = fstatSync(probeFd);
    queueKey = `${String(st.dev)}:${String(st.ino)}`;
  } finally {
    closeSync(probeFd);
  }
  const previous = JUDGE_LOG_QUEUES.get(queueKey) ?? Promise.resolve();
  let releaseQueue: () => void = () => {};
  const current = new Promise<void>((done) => {
    releaseQueue = done;
  });
  const queued = previous.then(() => current);
  JUDGE_LOG_QUEUES.set(queueKey, queued);
  await previous;
  let fd: number | undefined;
  try {
    fd = openSync(target, existsSync(target) ? "r" : "a");
    lockExclusiveSync(fd);
    return await fn();
  } finally {
    if (fd !== undefined) closeSync(fd);
    releaseQueue();
    if (JUDGE_LOG_QUEUES.get(queueKey) === queued) JUDGE_LOG_QUEUES.delete(queueKey);
  }
}

export function withMetaLock<T>(out: string, fn: () => T): T {
  const dir = metaDirOf(out);
  assertContainedStorePath(out, dir, { createDir: true });
  const guard = openSync(dir, "r");
  try {
    lockExclusiveSync(guard);
    return fn();
  } finally {
    closeSync(guard);
  }
}

function parsePeers(raw: string | undefined, armName: string): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  const rawParts = raw.split(",").map((one) => one.trim());
  if (rawParts.some((one) => one === "")) {
    throw new Error(`--peer '${raw}' contains an empty arm name`);
  }
  const peers = [...new Set(rawParts)].toSorted();
  if (peers.includes(armName)) {
    throw new Error("--peer must name the paired counter-arm, not this arm itself");
  }
  return peers;
}

const normalizePeerList = (raw: string | undefined, armName: string): string | undefined => {
  const peers = parsePeers(raw, armName);
  return peers.length === 0 ? undefined : peers.join(",");
};

function assertNoLegacyMeta(out: string, armName: string): void {
  for (const suffix of [".condition.json", ".spend.jsonl"]) {
    const legacy = join(out, "judged", `${armName}${suffix}`);
    if (existsSync(legacy)) {
      throw new Error(
        `${legacy}: legacy metadata sits inside judged/; move it into ${metaDirOf(out)} before resuming`,
      );
    }
  }
}

export function parseJudgedTaskRecord(filePath: string, fileName: string, expectedArm: string): JsonObject {
  if (!isRegularFileNoSymlink(filePath)) {
    throw new Error(`${filePath}: judged record is missing, symlinked, or non-regular`);
  }
  let parsed: unknown;
  try {
    parsed = capturedJsonParse(readFileSync(filePath, "utf8"));
  } catch {
    throw new Error(`${filePath}: corrupt judged JSON; remove or repair it before resuming`);
  }
  if (
    !isRecord(parsed) ||
    !conditionMetaValid(parsed) ||
    !isString(parsed.arm) ||
    parsed.arm !== expectedArm ||
    !isString(parsed.task) ||
    !isValidTaskId(parsed.task) ||
    taskFile(parsed.task) !== fileName ||
    !isBoolean(parsed.delivered) ||
    !isNumber(parsed.points) ||
    !isNumber(parsed.total) ||
    !Number.isFinite(parsed.points) ||
    !Number.isFinite(parsed.total) ||
    parsed.total <= 0 ||
    parsed.points < 0 ||
    parsed.points > parsed.total
  ) {
    throw new Error(
      `${filePath}: corrupt or incomplete judged record (requires matching arm, task, delivered, points, total, and valid condition metadata); remove or repair it before resuming`,
    );
  }
  return parsed;
}

export function readConditionLock(file: string): ArmConditionLock | null {
  const dirStat = lstatSync(dirname(file), { throwIfNoEntry: false });
  if (dirStat === undefined) return null;
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`${file}: condition lock directory is symlinked or invalid`);
  }
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st === undefined) return null;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${file}: condition lock must be a regular file, not a symlink`);
  }
  let raw: unknown;
  try {
    raw = readJson(file);
  } catch {
    throw new Error(`${file}: corrupt arm condition lock; remove or repair it before resuming`);
  }
  const parsed = parseConditionLockRaw(raw);
  if (parsed === null) {
    throw new Error(`${file}: corrupt arm condition lock; remove or repair it before resuming`);
  }
  return {
    arm: parsed.arm,
    harness: parsed.harness,
    ...(parsed.portableHarness === null ? {} : { portableHarness: parsed.portableHarness }),
    condition: parsed.condition,
    cap: parsed.cap,
    ...(parsed.peer === null ? {} : { peer: parsed.peer }),
    ...(Object.keys(parsed.rubrics).length === 0 ? {} : { rubrics: parsed.rubrics }),
    ...(Object.keys(parsed.inputs).length === 0 ? {} : { inputs: parsed.inputs }),
    ...(isRecord(raw) && "scorerCommit" in raw ? { scorerCommit: parsed.scorerCommit } : {}),
    ...(isRecord(raw) && "judgeHash" in raw ? { judgeHash: parsed.judgeHash } : {}),
  };
}

function rolloutTaskKeyForArm(logFileName: string, armName: string): string | null {
  const re = new RegExp(
    `^hevo_(.+)_${escapeRegExp(armName)}__([^/]+__[^/]+)_\\d{8}_\\d{6}(?:_\\d+)?\\.log$`,
    "u",
  );
  const match = re.exec(logFileName);
  if (match === null) return null;
  const [, taskSingle = "", taskDouble = ""] = match;
  return taskSingle === taskDouble.replaceAll("__", "_") ? taskDouble : null;
}

function findOrphanArmArtefact(
  store: string,
  armName: string,
  judgedFiles: ReadonlySet<string>,
  hasOwnRollout: boolean,
): string | null {
  if (hasOwnRollout) {
    const logDir = join(store, ".harness2-logs");
    if (existsSync(logDir)) {
      for (const name of readdirSync(logDir).toSorted()) {
        const taskKey = rolloutTaskKeyForArm(name, armName);
        if (taskKey !== null && !judgedFiles.has(`${taskKey}.json`)) return taskKey;
      }
    }
  }
  if (!existsSync(store)) return null;
  const prefix = `${armName}__`;
  for (const prof of readdirSync(store, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .toSorted()) {
    const profDir = join(store, prof);
    for (const taskName of readdirSync(profDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .toSorted()) {
      const taskKey = `${prof}__${taskName}`;
      if (judgedFiles.has(`${taskKey}.json`)) continue;
      const taskDir = join(profDir, taskName);
      if (hasOwnRollout) {
        const outDir = join(taskDir, "model_output", `${prefix}${taskKey}`);
        if (
          statSync(outDir, { throwIfNoEntry: false })?.isDirectory() === true &&
          readdirSync(outDir).length > 0
        ) {
          return taskKey;
        }
      }
      const evalDir = join(taskDir, "eval_result", `eval_${prefix}${taskKey}`);
      const details = resolveJudgeDetailsFile(evalDir, true);
      if (
        details === AMBIGUOUS_JUDGE_DETAILS ||
        (details !== null && existsSync(details) && statSync(details).size > 0)
      ) {
        return taskKey;
      }
    }
  }
  return null;
}

function assertLockHarnessIdentity(
  lockFile: string,
  lock: ArmConditionLock,
  expected: {
    readonly armName: string;
    readonly harness: string;
    readonly portableHarness?: string | undefined;
    readonly expectedCondition: string;
    readonly effectiveCap: number;
    readonly peer: string | undefined;
    readonly blind: boolean;
  },
): void {
  const { armName, harness, portableHarness, expectedCondition, effectiveCap, peer, blind } = expected;
  if (lock.arm !== armName || lock.harness !== harness) {
    throw new Error(
      blind
        ? `${armName}: condition lock disagrees with registered harness commitment`
        : `${lockFile}: locked to harness ${lock.harness || "none"}, not ${harness || "none"}; pick a new --name instead of mixing`,
    );
  }
  if (
    portableHarness !== undefined &&
    ((lock.portableHarness !== undefined && lock.portableHarness !== portableHarness) ||
      (lock.portableHarness === undefined && portableHarness !== harness))
  ) {
    throw new Error(
      blind
        ? `${armName}: condition lock disagrees with registered portable harness commitment`
        : `${lockFile}: locked portable harness ${(lock.portableHarness ?? lock.harness).slice(0, 8)} disagrees with ${portableHarness.slice(0, 8)}; pick a new --name instead of mixing transformed harnesses`,
    );
  }
  if (lock.cap !== effectiveCap) {
    throw new Error(
      `${lockFile}: locked to cap ${String(lock.cap)}, not ${String(effectiveCap)}; pick a new --name instead of mixing cuts`,
    );
  }
  if (lock.condition !== expectedCondition) {
    throw new Error(
      `${lockFile}: locked to '${lock.condition}', not '${expectedCondition}'; pick a new --name instead of mixing conditions`,
    );
  }
  const lockedPeer = normalizePeerList(lock.peer, armName);
  const wantPeer = normalizePeerList(peer, armName);
  if (lockedPeer !== undefined && wantPeer !== undefined && lockedPeer !== wantPeer) {
    throw new Error(
      `${lockFile}: locked to peer '${lockedPeer}', not '${wantPeer}'; pick a new --name instead of switching peers`,
    );
  }
}

function assertLockAgreement(
  out: string,
  lockFile: string,
  lock: ArmConditionLock,
  expected: {
    readonly armName: string;
    readonly harness: string;
    readonly portableHarness?: string | undefined;
    readonly expectedCondition: string;
    readonly effectiveCap: number;
    readonly peer: string | undefined;
    readonly tasks: readonly string[];
    readonly rubricHashes: Readonly<Record<string, string>>;
    readonly inputHashes?: Readonly<Record<string, string>> | undefined;
    readonly judgeHash?: string | null | undefined;
    readonly blind?: boolean | undefined;
  },
): void {
  const {
    armName,
    harness,
    portableHarness,
    expectedCondition,
    effectiveCap,
    peer,
    tasks,
    rubricHashes,
    inputHashes,
    judgeHash,
    blind = false,
  } = expected;
  assertLockHarnessIdentity(lockFile, lock, {
    armName,
    harness,
    portableHarness,
    expectedCondition,
    effectiveCap,
    peer,
    blind,
  });
  const head = currentScorerCommit();
  if (isString(lock.scorerCommit) && head !== null && lock.scorerCommit !== head) {
    throw new Error(
      `${lockFile}: locked to scorer revision ${lock.scorerCommit}, not ${head}; pick a new --name instead of mixing scorer revisions`,
    );
  }
  if (isString(lock.judgeHash) && isString(judgeHash) && lock.judgeHash !== judgeHash) {
    throw new Error(
      `${lockFile}: locked to judge evaluator ${lock.judgeHash.slice(0, 8)}, not ${judgeHash.slice(0, 8)}; pick a new --name instead of mixing evaluators`,
    );
  }
  const judgedArmDir = join(out, "judged", armName);
  const hasAnyJudged =
    existsSync(judgedArmDir) && readdirSync(judgedArmDir).some((name) => name.endsWith(".json"));
  const hasAnyBound = Object.keys(lock.rubrics ?? {}).length > 0;
  for (const task of tasks) {
    const priorRubric = lock.rubrics?.[task];
    const wantRubric = rubricHashes[task];
    const hasJudged = existsSync(join(out, "judged", armName, taskFile(task)));
    if (hasJudged && priorRubric === undefined) {
      throw new Error(
        `${lockFile}: ${task} has an existing judged record with no rubric binding; pick a new --name instead of adopting an unbound lock`,
      );
    }
    if (priorRubric !== undefined && wantRubric !== undefined && wantRubric !== priorRubric) {
      throw new Error(
        `${lockFile}: ${task} is locked to a different rubrics file; pick a new --name instead of mixing rubrics`,
      );
    }
    const priorInput = lock.inputs?.[task];
    const wantInput = inputHashes?.[task];
    if ((hasJudged || priorRubric !== undefined) && wantInput !== undefined && priorInput === undefined) {
      throw new Error(
        `${lockFile}: ${task} has existing evaluation evidence with no input hash binding; pick a new --name instead of backfilling historical inputs`,
      );
    }
    if (priorInput !== undefined && wantInput !== undefined && wantInput !== priorInput) {
      throw new Error(
        `${lockFile}: ${task} is locked to different task inputs; pick a new --name instead of mixing task versions`,
      );
    }
  }
  if (isString(judgeHash) && !isString(lock.judgeHash) && (hasAnyJudged || hasAnyBound)) {
    throw new Error(
      `${lockFile}: arm has existing evaluation evidence with no judge evaluator hash binding; pick a new --name instead of backfilling historical evaluator provenance`,
    );
  }
  if (head !== null && !isString(lock.scorerCommit) && (hasAnyJudged || hasAnyBound)) {
    throw new Error(
      `${lockFile}: arm has existing evaluation evidence with no scorer revision binding; pick a new --name instead of backfilling historical scorer provenance`,
    );
  }
}

function assertPeerLocksAgree(
  out: string,
  armName: string,
  peers: readonly string[],
  expected: {
    readonly harness: string;
    readonly portableHarness?: string | undefined;
    readonly expectedCondition: string;
    readonly effectiveCap: number;
    readonly tasks: readonly string[];
    readonly rubricHashes: Readonly<Record<string, string>>;
    readonly inputHashes?: Readonly<Record<string, string>> | undefined;
    readonly judgeHash?: string | null | undefined;
  },
): void {
  const {
    harness,
    portableHarness,
    expectedCondition,
    effectiveCap,
    tasks,
    rubricHashes,
    inputHashes,
    judgeHash,
  } = expected;
  const ownTag = armName.replace(/r\d+$/u, "");
  const head = currentScorerCommit();
  for (const member of peers) {
    if (member === armName) continue;
    const memberFile = conditionLockPathOf(out, member);
    const memberLock = readConditionLock(memberFile);
    if (memberLock === null) continue;
    if (
      member.replace(/r\d+$/u, "") === ownTag &&
      memberLock.harness === harness &&
      (memberLock.portableHarness ?? memberLock.harness) !== (portableHarness ?? harness)
    ) {
      throw new Error(
        `peer repeat ${member} is locked to a different portable harness; pick a new --name instead of mixing transformed harnesses across repeats`,
      );
    }
    if (memberLock.cap !== effectiveCap) {
      throw new Error(
        `peer ${member} is locked to cap ${String(memberLock.cap)}, not ${String(effectiveCap)}; pick a new --name instead of mixing cuts across paired arms`,
      );
    }
    if (memberLock.condition !== expectedCondition) {
      throw new Error(
        `peer ${member} is locked to '${memberLock.condition}', not '${expectedCondition}'; pick a new --name instead of mixing conditions across paired arms`,
      );
    }
    if (isString(memberLock.scorerCommit) && head !== null && memberLock.scorerCommit !== head) {
      throw new Error(
        `peer ${member} is locked to scorer revision ${memberLock.scorerCommit}, not ${head}; pick a new --name instead of mixing scorer revisions across paired arms`,
      );
    }
    if (isString(memberLock.judgeHash) && isString(judgeHash) && memberLock.judgeHash !== judgeHash) {
      throw new Error(
        `peer ${member} is locked to judge evaluator ${memberLock.judgeHash.slice(0, 8)}, not ${judgeHash.slice(0, 8)}; pick a new --name instead of mixing evaluators across paired arms`,
      );
    }
    for (const task of tasks) {
      const peerRubric = memberLock.rubrics?.[task];
      const wantRubric = rubricHashes[task];
      if (peerRubric !== undefined && wantRubric !== undefined && peerRubric !== wantRubric) {
        throw new Error(
          `peer ${member} locked ${task} to a different rubrics file; pick a new --name instead of mixing rubrics across paired arms`,
        );
      }
      const peerInput = memberLock.inputs?.[task];
      const wantInput = inputHashes?.[task];
      if (peerInput !== undefined && wantInput !== undefined && peerInput !== wantInput) {
        throw new Error(
          `peer ${member} locked ${task} to different task inputs; pick a new --name instead of mixing task versions across paired arms`,
        );
      }
    }
  }
}

export function assertJudgedTaskMeta(args: {
  readonly store: string;
  readonly armName: string;
  readonly task: string;
  readonly expectedCap: number;
  readonly expectedEffort: string;
  readonly expectedRubricHash: string | undefined;
  readonly expectedJudgeHash?: string | null | undefined;
  readonly expectedRubrics?: readonly RubricDef[] | null | undefined;
  readonly raw: JsonObject;
}): void {
  const {
    store,
    armName,
    task,
    expectedCap,
    expectedEffort,
    expectedRubricHash,
    expectedJudgeHash,
    expectedRubrics,
    raw,
  } = args;
  if (
    expectedRubricHash !== undefined &&
    (!isString(raw.rubricHash) || raw.rubricHash !== expectedRubricHash)
  ) {
    throw new Error(
      `${armName}/${task}: existing judged summary is missing rubricHash or bound to a different rubrics file; pick a new --name instead of mixing rubrics`,
    );
  }
  const evalLabel = `${armName}__${task.replace("/", "__")}`;
  const label = isString(raw.label) && raw.label !== "" ? raw.label : evalLabel;
  const [prof = "", taskName = ""] = task.split("/");
  const storeRoot = dirname(store);
  const evalParts = ["dataset", prof, taskName, "eval_result", `eval_${evalLabel}`];
  const evalDir = join(store, task, "eval_result", `eval_${evalLabel}`);
  const metaFile = join(evalDir, "judge-meta.json");
  if (!isValidTaskId(task) || !isContainedRealDir(storeRoot, evalParts)) {
    throw new Error(`${armName}/${task}: eval directory is missing, symlinked, or outside store`);
  }
  const detailsFile = resolveJudgeDetailsFile(evalDir, true);
  const outputDir = join(store, task, "model_output", label);
  if (detailsFile === AMBIGUOUS_JUDGE_DETAILS) {
    throw new Error(
      `${armName}/${task}: competing or symlinked judge detail files in ${evalDir}; remove ${evalDir} or pick a new --name`,
    );
  }
  if (
    !isContainedRegularFile(storeRoot, [...evalParts, "judge-meta.json"]) ||
    detailsFile === null ||
    !isContainedRegularFile(storeRoot, [...evalParts, basename(detailsFile)])
  ) {
    throw new Error(
      `${armName}/${task}: existing judged summary is missing or symlinked judge-meta.json or raw judge details; pick a new --name or remove ${evalDir}`,
    );
  }
  let meta: unknown;
  let details: unknown;
  try {
    meta = readJson(metaFile);
    details = readJson(detailsFile);
  } catch {
    throw new Error(`${armName}/${task}: corrupt judge-meta.json or raw judge details`);
  }
  const outputOk =
    isRecord(meta) &&
    summaryOutputMatchesMeta(raw, meta, outputDir, true, {
      storeRoot,
      relParts: ["dataset", prof, taskName, "model_output", label],
    });
  const metaJudgeOk =
    isRecord(meta) &&
    (isString(expectedJudgeHash)
      ? isString(meta.judgeHash) && meta.judgeHash === expectedJudgeHash
      : meta.judgeHash === undefined);
  if (
    !isRecord(meta) ||
    !isRecord(details) ||
    judgeRecordFault(details, expectedRubrics) !== null ||
    details.total_score !== raw.points ||
    details.max_score !== raw.total ||
    !isString(meta.detailsDigest) ||
    sha256OfFile(detailsFile) !== meta.detailsDigest ||
    meta.cap !== expectedCap ||
    meta.effort !== expectedEffort ||
    (expectedRubricHash !== undefined && meta.rubricHash !== expectedRubricHash) ||
    !metaJudgeOk ||
    !metaUsdMatches(raw, meta) ||
    !metaPeekedMatches(raw, meta, true) ||
    !metaCutMatches(raw, meta, true) ||
    !recordedSpendMatchesSummary({ store: storeRoot, arm: armName, task, label, raw, modern: true }) ||
    !outputOk
  ) {
    throw new Error(
      `${armName}/${task}: existing deliverable, raw judgement, or judge-meta disagrees with committed judgement; pick a new --name or remove ${evalDir}`,
    );
  }
}

export function assertArmCondition(args: {
  readonly out: string;
  readonly store: string;
  readonly jb?: string | undefined;
  readonly armName: string;
  readonly harness: string;
  readonly portableHarness?: string | undefined;
  readonly answerKeysHash?: string | undefined;
  readonly tasks: readonly string[];
  readonly expectedCondition: string;
  readonly cap: number | undefined;
  readonly peer: string | undefined;
  readonly rubricHashes: Readonly<Record<string, string>>;
  readonly inputHashes?: Readonly<Record<string, string>> | undefined;
  readonly judgeHash?: string | null | undefined;
  readonly blind?: boolean | undefined;
  readonly hasOwnRollout: boolean;
  readonly pi: boolean;
  readonly rejudgeSourceArm?: string | undefined;
}): void {
  const {
    out,
    store,
    jb,
    armName,
    harness,
    portableHarness,
    answerKeysHash,
    tasks,
    expectedCondition,
    cap,
    peer,
    rubricHashes,
    inputHashes,
    judgeHash,
    blind = false,
    hasOwnRollout,
    pi,
    rejudgeSourceArm,
  } = args;
  const effectiveCap = cap ?? MAX_CHARS_PER_FILE;
  const effectiveJudgeHash = judgeHash ?? (jb === undefined ? undefined : judgeHashOf(jb));
  assertSealedProfessionsAllowed(
    out,
    armName,
    tasks,
    {
      store,
      jb,
      harness,
      portableHarness,
      answerKeysHash,
      expectedCondition,
      effectiveCap,
      peer,
      pi,
      rubricHashes,
      inputHashes,
      judgeHash: effectiveJudgeHash,
    },
    rejudgeSourceArm,
  );
  const normalizedPeer = normalizePeerList(peer, armName);
  assertNoLegacyMeta(out, armName);
  const peers = pairPeersOf(out, armName, normalizedPeer);
  for (const member of peers) assertNoLegacyMeta(out, member);
  const expectedEffort = judgeEffortOfCondition(expectedCondition);
  const lockFile = conditionLockPathOf(out, armName);
  const lock = readConditionLock(lockFile);
  if (lock !== null) {
    assertLockAgreement(out, lockFile, lock, {
      armName,
      harness,
      portableHarness,
      expectedCondition,
      effectiveCap,
      peer: normalizedPeer,
      tasks,
      rubricHashes,
      inputHashes,
      judgeHash: effectiveJudgeHash,
      blind,
    });
  }
  assertPeerLocksAgree(out, armName, peers, {
    harness,
    portableHarness,
    expectedCondition,
    effectiveCap,
    tasks,
    rubricHashes,
    inputHashes,
    judgeHash: effectiveJudgeHash,
  });
  const judgedDir = join(out, "judged", armName);
  const judgedFiles = new Set<string>();
  if (existsSync(judgedDir)) {
    for (const file of readdirSync(judgedDir)
      .filter((name) => name.endsWith(".json"))
      .toSorted()) {
      judgedFiles.add(file);
      const raw = parseJudgedTaskRecord(join(judgedDir, file), file, armName);
      if (pi && raw.delivered === false && !isVerifiedTerminalUndelivered(raw)) {
        throw new Error(
          `${judgedDir}/${file}: existing judged record is undelivered without a verified terminal outcome; remove or repair it before resuming`,
        );
      }
      const seenHarness = isString(raw.harness) ? raw.harness : "";
      if (seenHarness !== harness) {
        throw new Error(
          blind
            ? `${armName}: existing judged record disagrees with registered harness commitment`
            : `${judgedDir}/${file}: judged under harness ${seenHarness || "none"}, not ${harness || "none"}; pick a new --name instead of mixing`,
        );
      }
      if (
        portableHarness !== undefined &&
        ((isString(raw.portableHarness) && raw.portableHarness !== portableHarness) ||
          (!isString(raw.portableHarness) && portableHarness !== harness))
      ) {
        throw new Error(
          blind
            ? `${armName}: existing judged record disagrees with registered portable harness commitment`
            : `${judgedDir}/${file}: judged portable harness disagrees with ${portableHarness.slice(0, 8)}; pick a new --name instead of mixing transformed harnesses`,
        );
      }
      const seenCondition = conditionOf(raw);
      if (seenCondition !== expectedCondition) {
        throw new Error(
          `${judgedDir}/${file}: judged under '${seenCondition}', not '${expectedCondition}'; pick a new --name instead of mixing conditions`,
        );
      }
      const seenCap = isNumber(raw.cap) ? raw.cap : MAX_CHARS_PER_FILE;
      if (seenCap !== effectiveCap) {
        throw new Error(
          `${judgedDir}/${file}: judged under cap ${String(seenCap)}, not ${String(effectiveCap)}; pick a new --name instead of mixing cuts`,
        );
      }
      if (lock === null) {
        throw new Error(
          `${armName}: existing judged records have no condition lock (${lockFile}); pick a new --name instead of adopting an unlocked arm`,
        );
      }
      if (isString(raw.task)) {
        const expectedRubricHash = lock.rubrics?.[raw.task] ?? rubricHashes[raw.task];
        assertJudgedTaskMeta({
          store,
          armName,
          task: raw.task,
          expectedCap: effectiveCap,
          expectedEffort,
          expectedRubricHash,
          expectedJudgeHash: lock.judgeHash ?? judgeHash,
          raw,
        });
      }
    }
  }
  if (lock === null) {
    const orphan = findOrphanArmArtefact(store, armName, judgedFiles, hasOwnRollout);
    if (orphan !== null) {
      throw new Error(
        `${armName}/${orphan.replaceAll("__", "/")}: existing rollout or judge artefacts have no condition lock (${lockFile}); pick a new --name instead of mixing conditions`,
      );
    }
  }
}

const isEexistError = (error: unknown): boolean => isRecord(error) && error.code === "EEXIST";

export interface PersistLockArgs {
  readonly out: string;
  readonly armName: string;
  readonly harness: string;
  readonly portableHarness?: string | undefined;
  readonly expectedCondition: string;
  readonly cap: number | undefined;
  readonly peer: string | undefined;
  readonly tasks: readonly string[];
  readonly rubricHashes: Readonly<Record<string, string>>;
  readonly inputHashes?: Readonly<Record<string, string>> | undefined;
  readonly judgeHash?: string | null | undefined;
  readonly blind?: boolean | undefined;
}

function persistLockUnlocked(args: PersistLockArgs): void {
  const {
    out,
    armName,
    harness,
    portableHarness,
    expectedCondition,
    cap,
    peer,
    tasks,
    rubricHashes,
    inputHashes,
    judgeHash,
    blind = false,
  } = args;
  const normalizedPeer = normalizePeerList(peer, armName);
  const effectiveCap = cap ?? MAX_CHARS_PER_FILE;
  const peers = pairPeersOf(out, armName, normalizedPeer);
  assertPeerLocksAgree(out, armName, peers, {
    harness,
    portableHarness,
    expectedCondition,
    effectiveCap,
    tasks,
    rubricHashes,
    inputHashes,
    judgeHash,
  });
  const lockFile = conditionLockPathOf(out, armName);
  const makeLock = (existing: ArmConditionLock | null): ArmConditionLock => {
    const mergedRubrics = {
      ...existing?.rubrics,
      ...Object.fromEntries(
        tasks.flatMap((task) => {
          const hash = rubricHashes[task];
          return hash === undefined ? [] : [[task, hash] as const];
        }),
      ),
    };
    const mergedInputs = {
      ...existing?.inputs,
      ...Object.fromEntries(
        tasks.flatMap((task) => {
          const hash = inputHashes?.[task];
          return hash === undefined ? [] : [[task, hash] as const];
        }),
      ),
    };
    const effectivePeer = existing?.peer ?? normalizedPeer;
    const effectivePortable = existing?.portableHarness ?? portableHarness;
    const effectiveJudge = existing?.judgeHash ?? judgeHash;
    return {
      arm: armName,
      harness,
      ...(effectivePortable === undefined ? {} : { portableHarness: effectivePortable }),
      condition: expectedCondition,
      cap: effectiveCap,
      ...(effectivePeer === undefined ? {} : { peer: effectivePeer }),
      ...(Object.keys(mergedRubrics).length === 0 ? {} : { rubrics: mergedRubrics }),
      ...(Object.keys(mergedInputs).length === 0 ? {} : { inputs: mergedInputs }),
      scorerCommit: existing === null ? currentScorerCommit() : (existing.scorerCommit ?? null),
      ...(effectiveJudge === undefined || effectiveJudge === null ? {} : { judgeHash: effectiveJudge }),
    };
  };
  const temp = `${lockFile}.part-${String(runtimeProcess.pid)}-${String(++tempSeq)}`;
  if (!existsSync(lockFile)) {
    const judgedDir = join(out, "judged", armName);
    if (existsSync(judgedDir) && readdirSync(judgedDir).some((name) => name.endsWith(".json"))) {
      throw new Error(
        `${armName}: existing judged records have no condition lock (${lockFile}); pick a new --name instead of adopting an unlocked arm`,
      );
    }
    writeFileSync(temp, `${capturedJsonStringify(makeLock(null), null, 2)}\n`, { flag: "wx" });
    try {
      linkSync(temp, lockFile);
      return;
    } catch (error) {
      if (!isEexistError(error)) throw error;
    } finally {
      rmSync(temp, { force: true });
    }
  }
  const existing = readConditionLock(lockFile);
  if (existing === null) throw new Error(`${lockFile}: condition lock disappeared during persistence`);
  assertLockAgreement(out, lockFile, existing, {
    armName,
    harness,
    portableHarness,
    expectedCondition,
    effectiveCap,
    peer: normalizedPeer,
    tasks,
    rubricHashes,
    inputHashes,
    judgeHash,
    blind,
  });
  const needsRubricWrite = tasks.some(
    (task) => rubricHashes[task] !== undefined && existing.rubrics?.[task] !== rubricHashes[task],
  );
  const needsInputWrite = tasks.some(
    (task) => inputHashes?.[task] !== undefined && existing.inputs?.[task] !== inputHashes[task],
  );
  const needsPeerWrite = normalizedPeer !== undefined && existing.peer === undefined;
  const needsPortableWrite = portableHarness !== undefined && existing.portableHarness === undefined;
  const needsJudgeWrite = isString(judgeHash) && existing.judgeHash === undefined;
  if (!needsRubricWrite && !needsInputWrite && !needsPeerWrite && !needsPortableWrite && !needsJudgeWrite) {
    return;
  }
  writeFileSync(temp, `${capturedJsonStringify(makeLock(existing), null, 2)}\n`, { flag: "wx" });
  renameSync(temp, lockFile);
}

export function persistArmConditionLock(args: PersistLockArgs): void {
  withMetaLock(args.out, () => {
    persistLockUnlocked(args);
  });
}

export function recordRolloutLogs(
  out: string,
  armName: string,
  store: string,
  task: string,
  label: string,
): void {
  const dir = join(store, ".harness2-logs");
  if (!existsSync(dir)) return;
  const prefix = `hevo_${task.replace("/", "_")}_${label}_`;
  const logs = readdirSync(dir)
    .filter(
      (name) => name.startsWith(prefix) && /^\d{8}_\d{6}(?:_\d+)?\.log$/u.test(name.slice(prefix.length)),
    )
    .toSorted();
  if (logs.length === 0) return;
  withMetaLock(out, () => {
    const file = rolloutLogsLedgerPathOf(out, armName);
    assertContainedStorePath(out, file, { leafKind: "file", allowMissingLeaf: true });
    const seen = new Map<string, string>();
    if (existsSync(file)) {
      for (const line of readFileSync(file, "utf8")
        .split("\n")
        .filter((each) => each.trim() !== "")) {
        const parsed = capturedJsonParse(line);
        if (isRecord(parsed) && isString(parsed.logFile) && isString(parsed.logDigest)) {
          seen.set(parsed.logFile, parsed.logDigest);
        }
      }
    }
    for (const logFile of logs) {
      const digest = sha256OfFile(join(dir, logFile));
      if (seen.get(logFile) === digest) continue;
      appendFileSync(
        file,
        `${capturedJsonStringify({ at: new Date().toISOString(), task, logFile, logDigest: digest })}\n`,
      );
      seen.set(logFile, digest);
    }
  });
}

export function recordJudgeSpend(out: string, armName: string, task: string, usd: number | null): void {
  withMetaLock(out, () => {
    const spendFile = spendPathOf(out, armName);
    assertContainedStorePath(out, spendFile, { leafKind: "file", allowMissingLeaf: true });
    appendFileSync(spendFile, `${capturedJsonStringify({ at: new Date().toISOString(), task, usd })}\n`);
  });
}

export function totalRecordedJudgeSpend(
  out: string,
  armName: string,
  task: string,
): { readonly known: boolean; readonly total: number } | null {
  const file = spendPathOf(out, armName);
  if (!existsSync(file)) return null;
  let seen = false;
  let known = true;
  let total = 0;
  for (const line of readFileSync(file, "utf8")
    .split("\n")
    .filter((each) => each.trim() !== "")) {
    const parsed = capturedJsonParse(line);
    if (!isRecord(parsed) || parsed.task !== task) continue;
    seen = true;
    if (!isNumber(parsed.usd) || !Number.isFinite(parsed.usd) || parsed.usd < 0) {
      known = false;
    } else {
      total += parsed.usd;
    }
  }
  return seen ? { known, total } : null;
}

export function recordedJudgeSpend(out: string, armName: string, task: string): number | null {
  const summary = totalRecordedJudgeSpend(out, armName, task);
  return summary === null || !summary.known ? null : summary.total;
}

function hasArmPresence(out: string, armName: string): boolean {
  if (
    existsSync(join(out, "judged", armName)) ||
    existsSync(conditionLockPathOf(out, armName)) ||
    existsSync(spendPathOf(out, armName))
  ) {
    return true;
  }
  const logDir = join(out, "dataset", ".harness2-logs");
  if (!existsSync(logDir)) return false;
  return readdirSync(logDir).some((name) => rolloutTaskKeyForArm(name, armName) !== null);
}

function allConditionLocks(out: string, requiredArms: ReadonlySet<string>): ArmConditionLock[] {
  const dir = metaDirOf(out);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".condition.json"))
    .toSorted()
    .flatMap((name) => {
      const arm = name.slice(0, -".condition.json".length);
      const file = join(dir, name);
      try {
        const lock = readConditionLock(file);
        return lock === null ? [] : [lock];
      } catch (error) {
        if (requiredArms.has(arm)) throw error;
        return [];
      }
    });
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((item) => b.has(item));

function canonicalCounterpartsOf(name: string): readonly string[] {
  if (name.startsWith("base-")) return [name.slice("base-".length)];
  if (name.startsWith("starter-")) return [name.slice("starter-".length)];
  return [`base-${name}`, `starter-${name}`];
}

function assertCanonicalCounterparts(out: string, armName: string, explicitPeers: readonly string[]): void {
  if (explicitPeers.length === 0) return;
  const members = new Set([armName, ...explicitPeers]);
  for (const member of members) {
    const existing = canonicalCounterpartsOf(member).filter((paired) => hasArmPresence(out, paired));
    if (existing.length > 0 && !existing.some((paired) => members.has(paired))) {
      throw new Error(
        `--peer '${explicitPeers.join(",")}' excludes existing paired arm '${existing[0] ?? ""}' for '${member}'`,
      );
    }
  }
}

function pairPeersOf(out: string, armName: string, explicitPeer?: string): readonly string[] {
  const explicitPeers = parsePeers(explicitPeer, armName);
  assertCanonicalCounterparts(out, armName, explicitPeers);
  const lockedPeers = parsePeers(readConditionLock(conditionLockPathOf(out, armName))?.peer, armName);
  const registeredConfirmPeers = registeredConfirmationPeersOf(out, armName) ?? [];
  const chosenPeers =
    explicitPeers.length > 0 ? explicitPeers : lockedPeers.length > 0 ? lockedPeers : registeredConfirmPeers;
  const explicitGroup = explicitPeers.length > 0 ? new Set([armName, ...explicitPeers]) : null;
  const group = new Set<string>([armName, ...registeredConfirmPeers]);
  if (chosenPeers.length > 0) {
    for (const one of chosenPeers) group.add(one);
  } else if (armName.startsWith("base-")) {
    group.add(armName.slice("base-".length));
  } else if (armName.startsWith("starter-")) {
    group.add(armName.slice("starter-".length));
  } else {
    const [bare, starter] = [`base-${armName}`, `starter-${armName}`];
    group.add(hasArmPresence(out, bare) || !hasArmPresence(out, starter) ? bare : starter);
  }
  const locks = allConditionLocks(out, new Set([...group, ...canonicalCounterpartsOf(armName)]));
  let grew = true;
  while (grew) {
    grew = false;
    for (const other of locks) {
      const otherPeers = parsePeers(other.peer, other.arm);
      if (otherPeers.length === 0) continue;
      const otherGroup = new Set([other.arm, ...otherPeers]);
      const overlaps = [...otherGroup].some((member) => group.has(member));
      if (!overlaps) continue;
      if (explicitGroup !== null && !sameSet(otherGroup, explicitGroup)) {
        throw new Error(
          `--peer '${explicitPeers.join(",")}' conflicts with '${other.arm}', which is locked to group '${[...otherGroup].toSorted().join(",")}'`,
        );
      }
      for (const member of otherGroup) {
        if (!group.has(member)) {
          group.add(member);
          grew = true;
        }
      }
    }
  }
  return [...group].toSorted();
}

export function matchesRolloutLogDigest(
  rawText: string,
  actualDigest: string,
  expectedDigest: string,
  preTerminalDigest: unknown,
): boolean {
  if (CANONICAL_HARNESS_DIGEST.test(expectedDigest) && actualDigest === expectedDigest) return true;
  if (isString(preTerminalDigest) && CANONICAL_HARNESS_DIGEST.test(preTerminalDigest)) {
    const stripped = rawText.replace(TRAILING_TERMINAL_RE, (match) => (match.startsWith("\n") ? "\n" : ""));
    if (sha256(stripped) === preTerminalDigest || sha256(rawText) === preTerminalDigest) return true;
  }
  return false;
}

function assertRolloutHandoffLogMatches(
  store: string,
  logDir: string,
  armName: string,
  taskKey: string,
  latestLog: string | undefined,
): void {
  const task = taskKey.replace("__", "/");
  const metaPath = join(store, task, "model_output", `${armName}__${taskKey}.rollout.json`);
  if (!existsSync(metaPath)) return;
  const meta = readJson(metaPath);
  if (
    !isRecord(meta) ||
    !isString(meta.logFile) ||
    !isString(meta.logDigest) ||
    !CANONICAL_HARNESS_DIGEST.test(meta.logDigest) ||
    meta.logFile !== latestLog ||
    !existsSync(join(logDir, meta.logFile))
  ) {
    throw new Error(
      `cannot enforce --max-usd: ${armName}/${taskKey} rollout log disagrees with .rollout.json handoff`,
    );
  }
  const full = join(logDir, meta.logFile);
  const raw = readFileSync(full, "utf8");
  if (!matchesRolloutLogDigest(raw, sha256OfFile(full), meta.logDigest, meta.preTerminalLogDigest)) {
    throw new Error(
      `cannot enforce --max-usd: ${armName}/${taskKey} rollout log disagrees with .rollout.json handoff`,
    );
  }
  if (isRecord(meta.priorLogDigests)) {
    for (const [priorName, priorDigest] of Object.entries(meta.priorLogDigests)) {
      const priorPath = join(logDir, priorName);
      if (
        !isString(priorDigest) ||
        !CANONICAL_HARNESS_DIGEST.test(priorDigest) ||
        !existsSync(priorPath) ||
        sha256OfFile(priorPath) !== priorDigest
      ) {
        throw new Error(
          `cannot enforce --max-usd: ${armName}/${taskKey} prior rollout log ${priorName} is missing or modified`,
        );
      }
    }
  }
}

function assertBoundRolloutLogsIntact(out: string, logDir: string, armName: string): void {
  const file = rolloutLogsLedgerPathOf(out, armName);
  if (!existsSync(file)) return;
  const latestByName = new Map<string, string>();
  for (const line of readFileSync(file, "utf8")
    .split("\n")
    .filter((each) => each.trim() !== "")) {
    const parsed = capturedJsonParse(line);
    if (
      !isRecord(parsed) ||
      !isString(parsed.logFile) ||
      !isString(parsed.logDigest) ||
      !CANONICAL_HARNESS_DIGEST.test(parsed.logDigest)
    ) {
      throw new Error(`${file}: corrupt rollout log ledger entry`);
    }
    latestByName.set(parsed.logFile, parsed.logDigest);
  }
  for (const [logFile, expectedDigest] of latestByName) {
    const full = join(logDir, logFile);
    if (!existsSync(full) || sha256OfFile(full) !== expectedDigest) {
      throw new Error(
        `cannot enforce --max-usd: committed rollout log ${logFile} for ${armName} is missing or modified`,
      );
    }
  }
}

function rolloutSpendByTask(
  out: string,
  store: string,
  armName: string,
  activeTaskKeys?: ReadonlySet<string>,
): Map<string, number> {
  const dir = join(store, ".harness2-logs");
  assertBoundRolloutLogsIntact(out, dir, armName);
  const totals = new Map<string, number>();
  const byTask = new Map<string, string[]>();
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).toSorted()) {
      const taskKey = rolloutTaskKeyForArm(name, armName);
      if (taskKey === null) continue;
      const list = byTask.get(taskKey) ?? [];
      list.push(name);
      byTask.set(taskKey, list);
    }
  }
  const checkedTasks = new Set<string>();
  for (const [taskKey, names] of byTask) {
    checkedTasks.add(taskKey);
    assertRolloutHandoffLogMatches(store, dir, armName, taskKey, names.at(-1));
    for (const [idx, name] of names.entries()) {
      const parsed = parseRolloutLogText(readFileSync(join(dir, name), "utf8"));
      const liveInflight =
        parsed.hasOpenAttempt &&
        idx === names.length - 1 &&
        activeTaskKeys?.has(`${armName}\0${taskKey}`) === true;
      if (parsed.hadMalformedOrUnknown || (parsed.hasOpenAttempt && !liveInflight)) {
        throw new Error(
          `cannot enforce --max-usd: ${armName}/${taskKey} rollout log has unknown, malformed, or incomplete attempt cost`,
        );
      }
      const sum = parsed.attempts.reduce((acc, attempt) => acc + attempt.usd, 0);
      totals.set(taskKey, (totals.get(taskKey) ?? 0) + sum);
    }
  }
  if (existsSync(store)) {
    const suffix = ".rollout.json";
    const prefix = `${armName}__`;
    for (const prof of readdirSync(store, { withFileTypes: true })) {
      if (!prof.isDirectory() || prof.name.startsWith(".")) continue;
      const profDir = join(store, prof.name);
      for (const taskEntry of readdirSync(profDir, { withFileTypes: true })) {
        if (!taskEntry.isDirectory()) continue;
        const taskKey = `${prof.name}__${taskEntry.name}`;
        if (checkedTasks.has(taskKey)) continue;
        const outDir = join(profDir, taskEntry.name, "model_output");
        if (existsSync(join(outDir, `${prefix}${taskKey}${suffix}`))) {
          assertRolloutHandoffLogMatches(store, dir, armName, taskKey, undefined);
        }
      }
    }
  }
  return totals;
}

function judgeLedgerByTask(out: string, armName: string): Map<string, number> {
  const file = spendPathOf(out, armName);
  const totals = new Map<string, number>();
  if (!existsSync(file)) return totals;
  for (const line of readFileSync(file, "utf8")
    .split("\n")
    .filter((each) => each.trim() !== "")) {
    const parsed = capturedJsonParse(line);
    if (!isRecord(parsed) || !isString(parsed.task)) {
      throw new Error(`${file}: corrupt spend ledger entry`);
    }
    if (!isNumber(parsed.usd) || !Number.isFinite(parsed.usd) || parsed.usd < 0) {
      throw new Error(
        `cannot enforce --max-usd: ${armName}/${parsed.task} recorded unknown or negative judge spend (${capturedJsonStringify(parsed.usd)})`,
      );
    }
    const taskKey = parsed.task.replace("/", "__");
    totals.set(taskKey, (totals.get(taskKey) ?? 0) + parsed.usd);
  }
  return totals;
}

function committedMetaUsd(store: string, peer: string, task: unknown, taskKey: string): number {
  if (!isString(task) || !isValidTaskId(task)) return 0;
  const metaFile = join(store, task, "eval_result", `eval_${peer}__${taskKey}`, "judge-meta.json");
  if (!isRegularFileNoSymlink(metaFile)) return 0;
  try {
    const m = readJson(metaFile);
    return isRecord(m) && isNumber(m.usd) && Number.isFinite(m.usd) && m.usd > 0 ? m.usd : 0;
  } catch {
    return 0;
  }
}

function pairSpentDetail(
  out: string,
  peers: readonly string[],
  activeTaskKeys?: ReadonlySet<string>,
): { readonly total: number; readonly byTask: ReadonlyMap<string, number> } {
  const store = join(out, "dataset");
  const byTask = new Map<string, number>();
  let total = 0;
  for (const peer of peers) {
    assertNoLegacyMeta(out, peer);
    const solveByTask = rolloutSpendByTask(out, store, peer, activeTaskKeys);
    const judgeByTask = judgeLedgerByTask(out, peer);
    const dir = join(out, "judged", peer);
    if (existsSync(dir)) {
      for (const file of readdirSync(dir)
        .filter((f) => f.endsWith(".json"))
        .toSorted()) {
        const raw = parseJudgedTaskRecord(join(dir, file), file, peer);
        const taskKey = isString(raw.task) ? raw.task.replace("/", "__") : file;
        if (!isNumber(raw.solveUsd) || !Number.isFinite(raw.solveUsd) || raw.solveUsd < 0) {
          throw new Error(`cannot enforce --max-usd: ${peer}/${file} has unknown or negative solveUsd`);
        }
        if (!isNumber(raw.judgeUsd) || !Number.isFinite(raw.judgeUsd) || raw.judgeUsd < 0) {
          throw new Error(`cannot enforce --max-usd: ${peer}/${file} has unknown or negative judgeUsd`);
        }
        solveByTask.set(taskKey, Math.max(solveByTask.get(taskKey) ?? 0, raw.solveUsd));
        const metaUsd = committedMetaUsd(store, peer, raw.task, taskKey);
        judgeByTask.set(taskKey, Math.max(judgeByTask.get(taskKey) ?? 0, raw.judgeUsd, metaUsd));
      }
    }
    const keys = new Set([...solveByTask.keys(), ...judgeByTask.keys()]);
    for (const taskKey of keys) {
      const taskUsd = (solveByTask.get(taskKey) ?? 0) + (judgeByTask.get(taskKey) ?? 0);
      byTask.set(`${peer}\0${taskKey}`, taskUsd);
      total += taskUsd;
    }
  }
  return { total, byTask };
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    runtimeProcess.kill(pid, 0);
    return true;
  } catch (error) {
    return isRecord(error) && error.code === "EPERM";
  }
}

interface ActiveReservation {
  readonly arm: string;
  readonly taskKey: string;
  readonly usd: number;
  readonly priorUsd: number;
}

function scanReservations(
  out: string,
  peers: readonly string[],
  armName: string,
  task: string,
  ignoreOwnTask = false,
): ActiveReservation[] {
  const dir = reservationsDirOf(out);
  assertContainedStorePath(out, dir);
  if (!existsSync(dir)) return [];
  const member = new Set(peers);
  const active: ActiveReservation[] = [];
  for (const name of readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .toSorted()) {
    const file = join(dir, name);
    assertContainedStorePath(out, file, { leafKind: "file" });
    const raw = readJson(file);
    if (
      !isRecord(raw) ||
      !isNumber(raw.pid) ||
      !isString(raw.arm) ||
      !isString(raw.task) ||
      !isNumber(raw.usd) ||
      !Number.isFinite(raw.usd) ||
      raw.usd < 0 ||
      (raw.priorUsd !== undefined &&
        (!isNumber(raw.priorUsd) || !Number.isFinite(raw.priorUsd) || raw.priorUsd < 0))
    ) {
      throw new Error(`${file}: corrupt task reservation; inspect and remove before resuming`);
    }
    if (raw.abandoned === true) {
      if (member.has(raw.arm)) {
        throw new Error(
          `${file}: abandoned paid task ${raw.arm}/${raw.task} (unknown expenditure, reserved $${raw.usd.toFixed(2)}) needs reconciliation before resuming`,
        );
      }
      continue;
    }
    if (!pidAlive(raw.pid)) {
      if (raw.usd > 0) {
        if (member.has(raw.arm)) {
          throw new Error(
            `${file}: interrupted paid task ${raw.arm}/${raw.task} (dead pid ${String(raw.pid)}, reserved $${raw.usd.toFixed(2)}) needs reconciliation before resuming`,
          );
        }
        continue;
      }
      if (member.has(raw.arm)) rmSync(file, { force: true });
      continue;
    }
    if (raw.arm === armName && raw.task === task) {
      if (ignoreOwnTask) continue;
      throw new Error(`${armName}/${task}: already in progress under pid ${String(raw.pid)}`);
    }
    if (member.has(raw.arm) && raw.usd > 0) {
      active.push({
        arm: raw.arm,
        taskKey: raw.task.replace("/", "__"),
        usd: raw.usd,
        priorUsd: isNumber(raw.priorUsd) ? raw.priorUsd : 0,
      });
    }
  }
  return active;
}

export function spendOverrun(
  out: string,
  armName: string,
  peer: string | undefined,
  maxUsd: number,
): number | null {
  return withMetaLock(out, () => {
    const peers = pairPeersOf(out, armName, peer);
    const active = scanReservations(out, peers, armName, "", true);
    const activeKeys = new Set(active.map((res) => `${res.arm}\0${res.taskKey}`));
    const spent = pairSpentDetail(out, peers, activeKeys).total;
    return spent > maxUsd ? spent : null;
  });
}

export function claimJudgeAllowance(
  out: string,
  armName: string,
  peer: string | undefined,
  task: string,
  maxUsd: number,
): { readonly allowance: number; readonly restore: () => void } {
  return withMetaLock(out, () => {
    const peers = pairPeersOf(out, armName, peer);
    const active = scanReservations(out, peers, armName, task, true);
    const activeKeys = new Set(active.map((res) => `${res.arm}\0${res.taskKey}`));
    const spent = pairSpentDetail(out, peers, activeKeys);
    let otherInflight = 0;
    for (const res of active) {
      const accrued = Math.max(0, (spent.byTask.get(`${res.arm}\0${res.taskKey}`) ?? 0) - res.priorUsd);
      otherInflight += Math.max(0, res.usd - accrued);
    }
    const allowance = Math.max(0, maxUsd - spent.total - otherInflight);
    const taskKey = task.replace("/", "__");
    const file = join(reservationsDirOf(out), `${armName}__${taskKey}.json`);
    assertContainedStorePath(out, file, { leafKind: "file", allowMissingLeaf: true });
    const prev = existsSync(file) ? readFileSync(file, "utf8") : null;
    if (prev !== null) {
      const ownPrior = spent.byTask.get(`${armName}\0${taskKey}`) ?? 0;
      writeFileSync(
        file,
        `${capturedJsonStringify({ pid: runtimeProcess.pid, arm: armName, task, usd: allowance, priorUsd: ownPrior })}\n`,
      );
    }
    return {
      allowance,
      restore: () => {
        if (prev === null) return;
        withMetaLock(out, () => {
          assertContainedStorePath(out, file, { leafKind: "file", allowMissingLeaf: true });
          if (existsSync(file)) writeFileSync(file, prev);
        });
      },
    };
  });
}

export function reserveTaskSpend(args: {
  readonly out: string;
  readonly armName: string;
  readonly peer: string | undefined;
  readonly task: string;
  readonly maxUsd: number | null;
  readonly solveBudgetUsd: number;
  readonly hasShimLog: boolean;
  readonly lock?: PersistLockArgs | undefined;
  readonly sealAuth?: SealAuthContext | undefined;
  readonly rejudgeSourceArm?: string | undefined;
  readonly plan: () => {
    readonly alreadyJudged: boolean;
    readonly needsSolve: boolean;
    readonly needsJudge: boolean;
    readonly judgeFree?: boolean | undefined;
    readonly remainingSolveAttempts?: number | undefined;
    readonly priorSolveUsd?: number | undefined;
    readonly exhaustedReason?: string | undefined;
  };
}): {
  readonly alreadyJudged: boolean;
  readonly needsSolve: boolean;
  readonly needsJudge: boolean;
  readonly remainingSolveBudgetUsd?: number | undefined;
  readonly refusal: string | null;
  readonly release: () => void;
  readonly abandon: () => void;
} {
  const {
    out,
    armName,
    peer,
    task,
    maxUsd,
    solveBudgetUsd,
    hasShimLog,
    lock,
    sealAuth,
    rejudgeSourceArm,
    plan,
  } = args;
  const noop = () => {};
  return withMetaLock(out, () => {
    assertSealedProfessionsAllowed(out, armName, [task], sealAuth, rejudgeSourceArm);
    const peers = pairPeersOf(out, armName, peer);
    const activeReservations = scanReservations(out, peers, armName, task);
    const {
      alreadyJudged,
      needsSolve,
      needsJudge,
      judgeFree,
      remainingSolveAttempts,
      priorSolveUsd,
      exhaustedReason,
    } = plan();
    if (alreadyJudged) {
      return {
        alreadyJudged: true,
        needsSolve: false,
        needsJudge: false,
        refusal: null,
        release: noop,
        abandon: noop,
      };
    }
    if (needsSolve && exhaustedReason !== undefined) {
      return {
        alreadyJudged: false,
        needsSolve,
        needsJudge,
        refusal: `${task}: ${exhaustedReason}`,
        release: noop,
        abandon: noop,
      };
    }
    const needsPaidJudge = needsJudge && judgeFree !== true;
    const attemptsLeft = Math.max(0, Math.min(2, remainingSolveAttempts ?? 2));
    const priorSolve = Math.max(0, priorSolveUsd ?? 0);
    const solveTaskCap = Math.max(
      0,
      Math.min(attemptsLeft * solveBudgetUsd, 2 * solveBudgetUsd - priorSolve),
    );
    if (needsSolve && (attemptsLeft <= 0 || (solveBudgetUsd > 0 && solveTaskCap <= 0))) {
      return {
        alreadyJudged: false,
        needsSolve,
        needsJudge,
        refusal: `${task}: solve retry allowance exhausted (${String(attemptsLeft)} attempts, $${solveTaskCap.toFixed(2)} remaining); inspect rollout logs or pick a new --name`,
        release: noop,
        abandon: noop,
      };
    }
    const reserve =
      maxUsd === null ? 0 : (needsSolve ? solveTaskCap : 0) + (needsPaidJudge ? judgeReserveFor(task) : 0);
    let priorUsd = 0;
    let remainingSolveBudgetUsd: number | undefined = needsSolve ? solveTaskCap : undefined;
    if (maxUsd !== null) {
      const activeKeys = new Set(activeReservations.map((res) => `${res.arm}\0${res.taskKey}`));
      const spent = pairSpentDetail(out, peers, activeKeys);
      priorUsd = spent.byTask.get(`${armName}\0${task.replace("/", "__")}`) ?? 0;
      let inflight = 0;
      for (const res of activeReservations) {
        const accrued = Math.max(0, (spent.byTask.get(`${res.arm}\0${res.taskKey}`) ?? 0) - res.priorUsd);
        inflight += Math.max(0, res.usd - accrued);
      }
      if (reserve > 0 && spent.total + inflight + reserve > maxUsd) {
        const committed = spent.total + inflight;
        return {
          alreadyJudged: false,
          needsSolve,
          needsJudge,
          refusal: `${task}: two-arm spend admission bound $${maxUsd.toFixed(2)} would be exceeded ($${committed.toFixed(2)} spent + $${reserve.toFixed(2)} reserved for next task; note solver turns bill post-turn); stopping`,
          release: noop,
          abandon: noop,
        };
      }
      if (needsSolve) {
        const roomForSolve = Math.max(
          0,
          maxUsd - (spent.total + inflight) - (needsPaidJudge ? judgeReserveFor(task) : 0),
        );
        remainingSolveBudgetUsd = Math.min(solveTaskCap, roomForSolve);
      }
      if (needsPaidJudge && !hasShimLog) {
        throw new Error("--max-usd requires --judge-log so judge expenditure is accounted");
      }
    }
    if (lock !== undefined) persistLockUnlocked(lock);
    const dir = reservationsDirOf(out);
    assertContainedStorePath(out, dir, { createDir: true });
    const file = join(dir, `${armName}__${task.replace("/", "__")}.json`);
    assertContainedStorePath(out, file, { leafKind: "file", allowMissingLeaf: true });
    writeFileSync(
      file,
      `${capturedJsonStringify({ pid: runtimeProcess.pid, arm: armName, task, usd: reserve, priorUsd })}\n`,
    );
    return {
      alreadyJudged: false,
      needsSolve,
      needsJudge,
      ...(remainingSolveBudgetUsd === undefined ? {} : { remainingSolveBudgetUsd }),
      refusal: null,
      release: () =>
        withMetaLock(out, () => {
          assertContainedStorePath(out, file, { leafKind: "file", allowMissingLeaf: true });
          rmSync(file, { force: true });
        }),
      abandon: () =>
        withMetaLock(out, () => {
          assertContainedStorePath(out, file, { leafKind: "file", allowMissingLeaf: true });
          writeFileSync(
            file,
            `${capturedJsonStringify({ pid: runtimeProcess.pid, arm: armName, task, usd: reserve, priorUsd, abandoned: true })}\n`,
          );
        }),
    };
  });
}
