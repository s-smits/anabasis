import { sha256OfFile, treeContent } from "#src/meta/digest.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isRecord, isString, type JsonObject } from "#src/meta/json-shape.ts";
import { basename, dirname, join, resolve } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { validateTaskId } from "#tools/runs/bench-contract.ts";
import {
  CANONICAL_HARNESS_DIGEST,
  incompleteBlindConfirmSides,
  isAbsentOrEmptyRealDir,
  isNativeRuntime,
  isRealDirNoSymlink,
  isRegularFileNoSymlink,
  isVerifiedTerminalUndelivered,
  parseConditionLockRaw,
  verifiedComparisonTerms,
  withheldConfirmationFor,
} from "#tools/runs/bench-store.ts";
import { DEFAULT_CUT_CAP as MAX_CHARS_PER_FILE } from "#tools/runs/bench-locks.ts";
import { parseRubricSource } from "./levels.ts";
import { readJson } from "./score-table.ts";

const SEALED_FILE = "sealed-professions.json";
const SWEEP_PROFESSIONS_FILE = ".sweep-professions.json";
const armTagOfSide = (side: string): string => side.replace(/r\d+$/u, "");

export interface SealAuthContext {
  readonly store: string;
  readonly jb?: string | undefined;
  readonly harness: string;
  readonly portableHarness?: string | undefined;
  readonly answerKeysHash?: string | undefined;
  readonly expectedCondition: string;
  readonly effectiveCap?: number | undefined;
  readonly peer?: string | undefined;
  readonly pi: boolean;
  readonly rubricHashes: Readonly<Record<string, string>>;
  readonly inputHashes?: Readonly<Record<string, string>> | undefined;
  readonly judgeHash?: string | null | undefined;
}

interface SealedRegistration {
  readonly executable: boolean;
  readonly expectedHarness: string;
  readonly expectedPortableHarness: string | undefined;
  readonly expectedAnswerKeysHash: string | undefined;
  readonly expectedCondition: string | undefined;
  readonly expectedCap: number | undefined;
  readonly expectedPeers: string | undefined;
  readonly expectedNative: boolean;
  readonly expectedRubricHash: string | undefined;
  readonly expectedInputHash: string | undefined;
  readonly expectedJudgeHash: string | undefined;
}

function isPreCommitmentConfirmation(folder: string, raw: JsonObject): boolean {
  return (
    !existsSync(join(folder, "terms.sha256")) &&
    !existsSync(join(folder, "blind.json")) &&
    raw.keyHash === undefined &&
    raw.armDigestsHash === undefined
  );
}

function normalizePeerCsv(raw: string | undefined, armName: string): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parts = [
    ...new Set(
      raw
        .split(",")
        .map((one) => one.trim())
        .filter((one) => one !== ""),
    ),
  ]
    .filter((one) => one !== armName)
    .toSorted();
  return parts.length === 0 ? undefined : parts.join(",");
}

function loadVerifiedConfirmRegistrations(
  folder: string,
  raw: JsonObject,
  out: { readonly sealed: Set<string>; readonly regs: Map<string, SealedRegistration> },
): void {
  const compTasks = Array.isArray(raw.tasks) ? raw.tasks.filter(isString) : [];
  const compSides = Array.isArray(raw.sides) ? raw.sides.filter(isString) : [];
  const compSealed = Array.isArray(raw.sealedProfessions) ? raw.sealedProfessions.filter(isString) : [];
  for (const task of compTasks) {
    const prof = (task.split("/")[0] ?? "").toLowerCase();
    if (prof !== "") out.sealed.add(prof);
  }
  for (const prof of compSealed) out.sealed.add(prof.toLowerCase());
  if (isPreCommitmentConfirmation(folder, raw)) return;
  const termsFile = join(folder, "terms.json");
  const shaFile = join(folder, "terms.sha256");
  if (!isRegularFileNoSymlink(shaFile) || readFileSync(shaFile, "utf8").trim() !== hashJsonValue(raw)) {
    throw new Error(`${termsFile}: missing or mismatched confirmation digest ${shaFile}`);
  }
  const blindFile = join(folder, "blind.json");
  const keyFile = join(folder, "key.json");
  const digestsFile = join(folder, "arm-digests.json");
  if (
    !isRegularFileNoSymlink(blindFile) ||
    !isRegularFileNoSymlink(keyFile) ||
    !isRegularFileNoSymlink(digestsFile)
  ) {
    throw new Error(
      `${termsFile}: confirmation is missing or symlinked blind.json, key.json, or arm-digests.json`,
    );
  }
  const blind = readJson(blindFile);
  const keyObj = readJson(keyFile);
  const digestsObj = readJson(digestsFile);
  if (
    !isRecord(blind) ||
    !isString(blind.nonce) ||
    !isRecord(keyObj) ||
    !isRecord(digestsObj) ||
    !isString(raw.keyHash) ||
    hashJsonValue({ key: keyObj, ...blind }) !== raw.keyHash ||
    !isString(raw.armDigestsHash) ||
    hashJsonValue({ digests: digestsObj, nonce: blind.nonce }) !== raw.armDigestsHash
  ) {
    throw new Error(`${termsFile}: confirmation key, blind, or arm-digests commitment disagrees`);
  }
  const portableMap = asRecord(blind.portableDigests);
  const answerKeysMap = asRecord(blind.answerKeysHashes);
  const rubricMap = asRecord(raw.rubricHashes);
  const inputMap = asRecord(raw.inputHashes);
  const expectedCondition = isString(raw.condition) && raw.condition !== "" ? raw.condition : undefined;
  const expectedCap = isNumber(raw.cap) && Number.isSafeInteger(raw.cap) && raw.cap > 0 ? raw.cap : undefined;
  const expectedJudgeHash =
    isString(raw.judgeHash) && CANONICAL_HARNESS_DIGEST.test(raw.judgeHash) ? raw.judgeHash : undefined;
  const hasFullConditionPin = expectedCondition !== undefined && expectedCap !== undefined;
  for (const side of compSides) {
    const tag = armTagOfSide(side);
    const armSpec = keyObj[tag];
    const expectedHarness = digestsObj[tag];
    if (!isString(armSpec) || !isString(expectedHarness) || !CANONICAL_HARNESS_DIGEST.test(expectedHarness)) {
      throw new Error(`${termsFile}: confirmation side '${side}' lacks verified arm or digest binding`);
    }
    const isNative = armSpec.startsWith("pi:");
    const rawPortable = portableMap?.[tag];
    const expectedPortableHarness =
      isString(rawPortable) && CANONICAL_HARNESS_DIGEST.test(rawPortable) ? rawPortable : undefined;
    const rawAnswerKeys = answerKeysMap?.[tag];
    const expectedAnswerKeysHash =
      isString(rawAnswerKeys) && CANONICAL_HARNESS_DIGEST.test(rawAnswerKeys) ? rawAnswerKeys : undefined;
    const expectedPeers = normalizePeerCsv(compSides.filter((other) => other !== side).join(","), side);
    for (const task of compTasks) {
      const rHash = rubricMap?.[task];
      const iHash = inputMap?.[task];
      out.regs.set(`${side}\0${task}`, {
        executable: isNative && hasFullConditionPin,
        expectedHarness,
        expectedPortableHarness,
        expectedAnswerKeysHash,
        expectedCondition,
        expectedCap,
        expectedPeers,
        expectedNative: isNative,
        expectedRubricHash: isString(rHash) ? rHash : undefined,
        expectedInputHash: isString(iHash) ? iHash : undefined,
        expectedJudgeHash,
      });
    }
  }
}

function authoritativeRubricDefHashes(
  jb: string | undefined,
  task: string,
  expectedRubricHash: string,
  sourceDefHashes: unknown,
): readonly string[] | null {
  const validSourceMeta =
    Array.isArray(sourceDefHashes) &&
    sourceDefHashes.length > 0 &&
    sourceDefHashes.every((entry): entry is string => isString(entry) && CANONICAL_HARNESS_DIGEST.test(entry))
      ? sourceDefHashes
      : null;
  if (sourceDefHashes !== undefined && validSourceMeta === null) return null;
  if (jb !== undefined) {
    const fullPath = join(jb, "dataset", "main", task, "RUBRICS.json");
    if (!isRegularFileNoSymlink(fullPath) || sha256OfFile(fullPath) !== expectedRubricHash) return null;
    let defs: readonly JsonObject[];
    try {
      defs = parseRubricSource(fullPath);
    } catch {
      return null;
    }
    const fullHashes = defs.map((item) => hashJsonValue(item));
    if (validSourceMeta !== null && hashJsonValue(validSourceMeta) !== hashJsonValue(fullHashes)) {
      return null;
    }
    return fullHashes;
  }
  return validSourceMeta;
}

function verifiedRejudgeIndexRubrics(args: {
  readonly out: string;
  readonly jb?: string | undefined;
  readonly armName: string;
  readonly task: string;
  readonly wantRubricHash: string;
  readonly expectedRubricHash: string;
  readonly sourceDefHashes: unknown;
}): boolean {
  const { out, jb, armName, task, wantRubricHash, expectedRubricHash, sourceDefHashes } = args;
  const indexFile = join(out, "rejudged", armName, `${task.replace("/", "__")}.json`);
  if (!isRegularFileNoSymlink(indexFile) || sha256OfFile(indexFile) !== wantRubricHash) return false;
  const raw = readJson(indexFile);
  if (
    !isRecord(raw) ||
    raw.sourceRubricHash !== expectedRubricHash ||
    !Array.isArray(raw.rubrics) ||
    raw.rubrics.length === 0 ||
    !Array.isArray(raw.indexes) ||
    raw.indexes.length !== raw.rubrics.length ||
    !isRecord(raw.sourceDefHashes)
  ) {
    return false;
  }
  const sourceList = authoritativeRubricDefHashes(jb, task, expectedRubricHash, sourceDefHashes);
  if (sourceList === null) return false;
  const seen = new Set<number>();
  for (let pos = 0; pos < raw.indexes.length; pos += 1) {
    const idx = raw.indexes[pos];
    const item = raw.rubrics[pos];
    if (
      !isNumber(idx) ||
      !Number.isInteger(idx) ||
      idx < 0 ||
      idx >= sourceList.length ||
      seen.has(idx) ||
      !isRecord(item)
    ) {
      return false;
    }
    seen.add(idx);
    const itemHash = hashJsonValue(item);
    if (raw.sourceDefHashes[String(idx)] !== itemHash) return false;
    if (sourceList[idx] !== itemHash) return false;
  }
  return true;
}

function rejudgeSourceVerified(args: {
  readonly out: string;
  readonly armName: string;
  readonly store: string;
  readonly sourceArm: string;
  readonly task: string;
  readonly auth: SealAuthContext;
  readonly reg: SealedRegistration;
}): boolean {
  const { out, armName, store, sourceArm, task, auth, reg } = args;
  if (withheldConfirmationFor(incompleteBlindConfirmSides(out), sourceArm) !== undefined) return false;
  const lockFile = join(out, "judged-meta", `${sourceArm}.condition.json`);
  const lock = isRegularFileNoSymlink(lockFile) ? parseConditionLockRaw(readJson(lockFile)) : null;
  if (lock === null || lock.harness !== reg.expectedHarness) return false;
  if (reg.expectedPortableHarness !== undefined && lock.portableHarness !== reg.expectedPortableHarness) {
    return false;
  }
  if (isNativeRuntime(lock.condition) !== reg.expectedNative) return false;
  if (reg.expectedCondition !== undefined && lock.condition !== reg.expectedCondition) return false;
  if (reg.expectedRubricHash !== undefined && lock.rubrics[task] !== reg.expectedRubricHash) return false;
  const tKey = task.replace("/", "__");
  const judgedFile = join(out, "judged", sourceArm, `${tKey}.json`);
  if (!isRegularFileNoSymlink(judgedFile)) return false;
  const summary = readJson(judgedFile);
  if (
    !isRecord(summary) ||
    summary.harness !== reg.expectedHarness ||
    (summary.delivered !== true && !isVerifiedTerminalUndelivered(summary))
  ) {
    return false;
  }
  const evalDir = join(store, task, "eval_result", `eval_${sourceArm}__${tKey}`);
  const metaFile = join(evalDir, "judge-meta.json");
  if (!isRegularFileNoSymlink(metaFile)) return false;
  const meta = readJson(metaFile);
  if (!isRecord(meta)) return false;
  const sourceOutputDir = join(store, task, "model_output", `${sourceArm}__${tKey}`);
  const targetOutputDir = join(store, task, "model_output", `${armName}__${tKey}`);
  if (meta.outputDigest === null) {
    if (!isVerifiedTerminalUndelivered(summary)) return false;
    if (!isAbsentOrEmptyRealDir(sourceOutputDir) || !isAbsentOrEmptyRealDir(targetOutputDir)) return false;
  } else {
    if (
      summary.delivered === false ||
      !isString(meta.outputDigest) ||
      !isRealDirNoSymlink(sourceOutputDir) ||
      hashJsonValue(treeContent(sourceOutputDir)) !== meta.outputDigest ||
      !isRealDirNoSymlink(targetOutputDir) ||
      hashJsonValue(treeContent(targetOutputDir)) !== meta.outputDigest
    ) {
      return false;
    }
  }
  const wantRubric = auth.rubricHashes[task];
  if (
    reg.expectedRubricHash !== undefined &&
    wantRubric !== undefined &&
    wantRubric !== reg.expectedRubricHash
  ) {
    return verifiedRejudgeIndexRubrics({
      out,
      jb: auth.jb,
      armName,
      task,
      wantRubricHash: wantRubric,
      expectedRubricHash: reg.expectedRubricHash,
      sourceDefHashes: meta.rubricDefHashes,
    });
  }
  return true;
}

function realPathSafe(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

export function comparisonFolders(store: string): string[] {
  const compsDir = join(store, "comparisons");
  const compsStat = lstatSync(compsDir, { throwIfNoEntry: false });
  if (compsStat === undefined) return [];
  if (compsStat.isSymbolicLink() || !compsStat.isDirectory()) {
    throw new Error(`${compsDir}: comparisons root is not a real directory; refusing to disclose identity`);
  }
  const folders: string[] = [];
  for (const entry of readdirSync(compsDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const folder = join(compsDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`${folder}: symlinked comparison registration; refusing to disclose identity`);
    }
    if (entry.isDirectory()) folders.push(folder);
  }
  return folders;
}

export function reservedSweepProfessions(out: string): Set<string> {
  const file = join(out, SWEEP_PROFESSIONS_FILE);
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st === undefined) return new Set();
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${file}: sweep professions reservation must be a regular file`);
  }
  let parsed: unknown;
  try {
    parsed = capturedJsonParse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file}: corrupt sweep professions reservation JSON`);
  }
  if (!Array.isArray(parsed) || !parsed.every(isString)) {
    throw new Error(`${file}: sweep professions reservation must be a string array`);
  }
  return new Set(parsed.map((p) => p.toLowerCase()));
}

export function reserveSweepProfessions(out: string, tasks: readonly string[]): void {
  const existing = reservedSweepProfessions(out);
  for (const task of tasks) {
    validateTaskId(task);
    const prof = (task.split("/")[0] ?? "").toLowerCase();
    if (prof !== "") existing.add(prof);
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, SWEEP_PROFESSIONS_FILE), `${capturedJsonStringify([...existing].toSorted())}\n`);
}

export function isRegisteredBlindConfirmSide(out: string, armName: string): boolean {
  const want = armName.toLowerCase();
  for (const folder of comparisonFolders(out)) {
    const raw = verifiedComparisonTerms(folder);
    if (raw === null) continue;
    if (raw === "corrupt") {
      throw new Error(`${folder}: corrupt or mismatched comparison terms; refusing to disclose identity`);
    }
    if (raw.confirm !== true || !Array.isArray(raw.sides)) continue;
    if (raw.sides.filter(isString).some((side) => side.toLowerCase() === want)) return true;
  }
  return false;
}

export function isBlindedTreeDir(out: string, treeDir: string): boolean {
  const realTree = realPathSafe(treeDir);
  const stores = new Set<string>([realPathSafe(out)]);
  let cur = realTree;
  for (;;) {
    const parent = dirname(cur);
    if (parent === cur) break;
    if (basename(parent) === "trees") stores.add(dirname(parent));
    cur = parent;
  }
  for (const store of stores) {
    for (const folder of comparisonFolders(store)) {
      const raw = verifiedComparisonTerms(folder);
      if (raw === null) continue;
      if (raw === "corrupt") {
        throw new Error(`${folder}: corrupt or mismatched comparison terms; refusing to disclose identity`);
      }
      if (raw.confirm !== true || !Array.isArray(raw.sides)) continue;
      for (const side of raw.sides.filter(isString)) {
        const sideTree = realPathSafe(join(store, "trees", side));
        if (
          sideTree === realTree ||
          sideTree.toLowerCase() === realTree.toLowerCase() ||
          containsPath(realTree, sideTree) ||
          containsPath(realTree.toLowerCase(), sideTree.toLowerCase())
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export function registeredAnswerKeysHashFor(out: string, armName: string): string | undefined {
  const want = armName.toLowerCase();
  for (const folder of comparisonFolders(out)) {
    const raw = verifiedComparisonTerms(folder);
    if (raw === null) continue;
    if (raw === "corrupt") {
      throw new Error(`${folder}: corrupt or mismatched comparison terms`);
    }
    if (raw.confirm !== true || !Array.isArray(raw.sides)) continue;
    const match = raw.sides.filter(isString).find((side) => side.toLowerCase() === want);
    if (match === undefined) continue;
    const blindFile = join(folder, "blind.json");
    const keyFile = join(folder, "key.json");
    if (!isRegularFileNoSymlink(blindFile) || !isRegularFileNoSymlink(keyFile)) {
      throw new Error(`${folder}: missing or symlinked confirmation blind.json or key.json`);
    }
    const blind = readJson(blindFile);
    const keyObj = readJson(keyFile);
    if (
      !isRecord(blind) ||
      !isRecord(keyObj) ||
      !isString(raw.keyHash) ||
      hashJsonValue({ key: keyObj, ...blind }) !== raw.keyHash
    ) {
      throw new Error(`${folder}: confirmation blind commitment disagrees`);
    }
    const map = asRecord(blind.answerKeysHashes);
    const hash = map?.[armTagOfSide(match)];
    return isString(hash) && CANONICAL_HARNESS_DIGEST.test(hash) ? hash : undefined;
  }
  return undefined;
}

export function registeredConfirmationPeersOf(out: string, armName: string): readonly string[] | undefined {
  const want = armName.toLowerCase();
  for (const folder of comparisonFolders(out)) {
    const raw = verifiedComparisonTerms(folder);
    if (raw === null || raw === "corrupt") continue;
    if (raw.confirm !== true || !Array.isArray(raw.sides)) continue;
    const sides = raw.sides.filter(isString);
    if (sides.some((side) => side.toLowerCase() === want)) {
      return sides.filter((other) => other.toLowerCase() !== want).toSorted();
    }
  }
  return undefined;
}

export function assertSealedProfessionsAllowed(
  out: string,
  armName: string,
  tasks: readonly string[],
  auth: SealAuthContext | undefined,
  rejudgeSourceArm?: string,
): void {
  for (const task of tasks) validateTaskId(task);
  const sealed = new Set<string>();
  const sealedFile = join(out, SEALED_FILE);
  if (lstatSync(sealedFile, { throwIfNoEntry: false }) !== undefined) {
    if (!isRegularFileNoSymlink(sealedFile)) {
      throw new Error(`${sealedFile}: symlinked or non-regular sealed-professions file`);
    }
    let parsed: unknown;
    try {
      parsed = capturedJsonParse(readFileSync(sealedFile, "utf8"));
    } catch {
      throw new Error(`${sealedFile}: corrupt sealed-professions JSON`);
    }
    if (!Array.isArray(parsed) || !parsed.every(isString)) {
      throw new Error(`${sealedFile} must hold a JSON array of sealed profession names`);
    }
    for (const prof of parsed) sealed.add(prof.toLowerCase());
  }
  const regs = new Map<string, SealedRegistration>();
  for (const folder of comparisonFolders(out)) {
    const raw = verifiedComparisonTerms(folder);
    if (raw === null) continue;
    if (raw === "corrupt") {
      throw new Error(`${folder}: corrupt or missing terms commitment digest`);
    }
    if (raw.confirm !== true) continue;
    loadVerifiedConfirmRegistrations(folder, raw, { sealed, regs });
  }
  if (sealed.size === 0) return;
  const authPeer = auth === undefined ? undefined : normalizePeerCsv(auth.peer, armName);
  const authCap = auth?.effectiveCap ?? MAX_CHARS_PER_FILE;
  for (const task of tasks) {
    const prof = (task.split("/")[0] ?? "").toLowerCase();
    if (!sealed.has(prof)) continue;
    const directReg = regs.get(`${armName}\0${task}`);
    const directOk =
      directReg?.executable === true &&
      auth !== undefined &&
      auth.harness === directReg.expectedHarness &&
      (directReg.expectedPortableHarness === undefined ||
        auth.portableHarness === directReg.expectedPortableHarness) &&
      (directReg.expectedAnswerKeysHash === undefined ||
        auth.answerKeysHash === directReg.expectedAnswerKeysHash) &&
      auth.pi === directReg.expectedNative &&
      isNativeRuntime(auth.expectedCondition) === directReg.expectedNative &&
      auth.expectedCondition === directReg.expectedCondition &&
      authCap === directReg.expectedCap &&
      (directReg.expectedPeers === undefined || authPeer === directReg.expectedPeers) &&
      (directReg.expectedRubricHash === undefined ||
        auth.rubricHashes[task] === directReg.expectedRubricHash) &&
      (directReg.expectedInputHash === undefined ||
        auth.inputHashes?.[task] === directReg.expectedInputHash) &&
      (directReg.expectedJudgeHash === undefined || auth.judgeHash === directReg.expectedJudgeHash);
    const rejudgeReg = rejudgeSourceArm === undefined ? undefined : regs.get(`${rejudgeSourceArm}\0${task}`);
    const rejudgeOk =
      rejudgeReg?.executable === true &&
      rejudgeSourceArm !== undefined &&
      auth !== undefined &&
      rejudgeSourceVerified({
        out,
        armName,
        store: auth.store,
        sourceArm: rejudgeSourceArm,
        task,
        auth,
        reg: rejudgeReg,
      });
    if (!directOk && !rejudgeOk) {
      throw new Error(
        `${armName}/${task}: profession '${task.split("/")[0] ?? ""}' is sealed for confirmation; request does not match a verified confirmation registration`,
      );
    }
  }
}
