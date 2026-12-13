import { treeContent } from "#src/meta/digest.ts";
import { lstatSync, readdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asNumber, asRecord, asString, isNumber, isRecord, isString } from "#src/meta/json-shape.ts";
import type { JsonObject, JsonValue } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import {
  CANONICAL_HARNESS_DIGEST,
  exportMetaMatchesRecords,
  type ExportMetaSnapshot,
  isContainedRealDir,
  isContainedRegularFile,
  isSafeStoredTaskId,
  parseExportMode,
  parseRolloutLogText,
} from "./bench-contract.ts";

export interface ParsedConditionLock {
  readonly arm: string;
  readonly harness: string;
  readonly portableHarness: string | null;
  readonly condition: string;
  readonly cap: number;
  readonly peer: string | null;
  readonly rubrics: Readonly<Record<string, string>>;
  readonly inputs: Readonly<Record<string, string>>;
  readonly scorerCommit: string | null;
  readonly judgeHash: string | null;
}

export function isRegularFileNoSymlink(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat !== undefined && !stat.isSymbolicLink() && stat.isFile();
}

function readJsonObj(file: string): JsonObject | null {
  try {
    return asRecord(capturedJsonParse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

const MODERN_TERMS_FIELDS = [
  "keyHash",
  "armDigests",
  "armDigestsHash",
  "portableDigests",
  "answerKeysHashes",
  "sealedProfessions",
  "rubricHashes",
  "inputHashes",
  "judgeHash",
] as const;

export function isHistoricalTermsShape(raw: JsonObject, folder?: string): boolean {
  if (folder !== undefined) {
    for (const file of ["terms.sha256", "blind.json", "seal.json", "arm-digests.json"] as const) {
      if (lstatSync(join(folder, file), { throwIfNoEntry: false }) !== undefined) return false;
    }
  }
  return MODERN_TERMS_FIELDS.every((field) => raw[field] === undefined);
}

export function verifiedComparisonTerms(folder: string): JsonObject | null | "corrupt" {
  const termsPath = join(folder, "terms.json");
  const shaPath = join(folder, "terms.sha256");
  const hasTerms = lstatSync(termsPath, { throwIfNoEntry: false }) !== undefined;
  const hasSha = lstatSync(shaPath, { throwIfNoEntry: false }) !== undefined;
  const hasModernSidecar = ["key.json", "blind.json", "seal.json", "arm-digests.json"].some(
    (name) => lstatSync(join(folder, name), { throwIfNoEntry: false }) !== undefined,
  );
  if (!hasTerms && !hasSha && !hasModernSidecar) return null;
  if (!isRegularFileNoSymlink(termsPath)) return "corrupt";
  const raw = readJsonObj(termsPath);
  if (raw === null) return "corrupt";
  if (hasSha) {
    if (!isRegularFileNoSymlink(shaPath)) return "corrupt";
    if (readFileSync(shaPath, "utf8").trim() !== hashJsonValue(raw)) return "corrupt";
    return raw;
  }
  return isHistoricalTermsShape(raw, folder) ? raw : "corrupt";
}

function sameSideGroup(
  peer: string | null,
  side: string,
  sides: ReadonlySet<string>,
  requirePeer: boolean,
): boolean {
  if (peer === null) return !requirePeer;
  const members = new Set([side, ...peer.split(",").map((s) => s.trim())]);
  return members.size === sides.size && [...members].every((m) => sides.has(m));
}

function verifiedSidecarMaps(
  folder: string,
  rawTerms: JsonObject,
): { readonly armDigests: JsonObject | null; readonly portableDigests: JsonObject | null } | null {
  let blindObj: JsonObject | null;
  const keyHash = asString(rawTerms.keyHash);
  if (keyHash !== null) {
    const blindPath = join(folder, "blind.json");
    const keyPath = join(folder, "key.json");
    if (!isRegularFileNoSymlink(blindPath) || !isRegularFileNoSymlink(keyPath)) return null;
    blindObj = readJsonObj(blindPath);
    const keyObj = readJsonObj(keyPath);
    if (blindObj === null || keyObj === null || hashJsonValue({ key: keyObj, ...blindObj }) !== keyHash) {
      return null;
    }
  } else {
    blindObj = readJsonObj(join(folder, "blind.json"));
  }
  let armDigests = asRecord(rawTerms.armDigests);
  const armDigestsHash = asString(rawTerms.armDigestsHash);
  if (armDigestsHash !== null) {
    const digestsPath = join(folder, "arm-digests.json");
    if (!isRegularFileNoSymlink(digestsPath)) return null;
    const digestsObj = readJsonObj(digestsPath);
    if (digestsObj === null) return null;
    const nonce = asString(blindObj?.nonce);
    const computed =
      nonce === null ? hashJsonValue(digestsObj) : hashJsonValue({ digests: digestsObj, nonce });
    if (computed !== armDigestsHash) return null;
    armDigests = digestsObj;
  }
  return { armDigests, portableDigests: asRecord(blindObj?.portableDigests) };
}

function confirmTasksMatch(
  lock: ParsedConditionLock,
  first: ParsedConditionLock,
  tasks: readonly string[],
  check: {
    readonly termRubrics: JsonObject | null;
    readonly termInputs: JsonObject | null;
    readonly firstTotals: ReadonlyMap<string, number> | undefined;
    readonly sideTotals: ReadonlyMap<string, number> | undefined;
  },
): boolean {
  for (const task of tasks) {
    const [wantR, wantI] = [asString(check.termRubrics?.[task]), asString(check.termInputs?.[task])];
    if (
      lock.rubrics[task] !== first.rubrics[task] ||
      lock.inputs[task] !== first.inputs[task] ||
      (wantR !== null && lock.rubrics[task] !== wantR) ||
      (wantI !== null && lock.inputs[task] !== wantI) ||
      (check.firstTotals !== undefined && check.sideTotals?.get(task) !== check.firstTotals.get(task))
    ) {
      return false;
    }
  }
  return true;
}

export function confirmLocksConsistent(
  folder: string,
  rawTerms: JsonObject,
  locksBySide: ReadonlyMap<string, ParsedConditionLock>,
  sides: readonly string[],
  options: {
    readonly tasks: readonly string[];
    readonly totalsBySide?: ReadonlyMap<string, ReadonlyMap<string, number>> | undefined;
  },
): boolean {
  const { tasks, totalsBySide } = options;
  const first = locksBySide.get(sides[0] ?? "");
  if (first === undefined) return false;
  const sidecars = verifiedSidecarMaps(folder, rawTerms);
  if (sidecars === null) return false;
  const { armDigests, portableDigests } = sidecars;
  const sideSet = new Set(sides);
  const requirePeer = !isHistoricalTermsShape(rawTerms, folder) && sides.length > 1;
  const [termCond, termCap, termJudge] = [
    asString(rawTerms.condition),
    asNumber(rawTerms.cap),
    asString(rawTerms.judgeHash),
  ];
  const [termRubrics, termInputs] = [asRecord(rawTerms.rubricHashes), asRecord(rawTerms.inputHashes)];
  const firstTotals = totalsBySide?.get(sides[0] ?? "");
  const [portableByTag, harnessByTag] = [new Map<string, string>(), new Map<string, string>()];
  for (const side of sides) {
    const lock = locksBySide.get(side);
    const tag = side.replace(/r\d+$/u, "");
    const [pinnedH, pinnedP] = [asString(armDigests?.[tag]), asString(portableDigests?.[tag])];
    const effPort = lock?.portableHarness ?? lock?.harness ?? "";
    if (
      lock === undefined ||
      lock.condition !== first.condition ||
      lock.cap !== first.cap ||
      lock.scorerCommit !== first.scorerCommit ||
      lock.judgeHash !== first.judgeHash ||
      (termCond !== null && lock.condition !== termCond) ||
      (termCap !== null && lock.cap !== termCap) ||
      (termJudge !== null && lock.judgeHash !== termJudge) ||
      !sameSideGroup(lock.peer, side, sideSet, requirePeer) ||
      (pinnedH !== null && lock.harness !== pinnedH) ||
      (pinnedP !== null && lock.portableHarness !== pinnedP) ||
      (harnessByTag.has(tag) && harnessByTag.get(tag) !== lock.harness) ||
      (portableByTag.has(tag) && portableByTag.get(tag) !== effPort) ||
      !confirmTasksMatch(lock, first, tasks, {
        termRubrics,
        termInputs,
        firstTotals,
        sideTotals: totalsBySide?.get(side),
      })
    ) {
      return false;
    }
    harnessByTag.set(tag, lock.harness);
    portableByTag.set(tag, effPort);
  }
  return (
    rawTerms.confirm !== true ||
    (new Set(harnessByTag.values()).size === harnessByTag.size &&
      new Set(portableByTag.values()).size === portableByTag.size)
  );
}

export function withheldConfirmationFor(
  withheld: ReadonlyMap<string, string>,
  arm: string,
): string | undefined {
  const exact = withheld.get(arm);
  if (exact !== undefined) return exact;
  const lower = arm.toLowerCase();
  const base = lower.replace(/(?:(?:-c\d+)?-j\d+)+$/u, "");
  for (const [side, compId] of withheld) {
    const sideLower = side.toLowerCase();
    if (sideLower === lower || sideLower === base) return compId;
  }
  return undefined;
}

interface ArmExportRow {
  readonly harness: string;
  readonly portableHarness: string | null;
  readonly runtime: string;
  readonly buildOf: string | null;
  readonly buildUsd: number | null;
  readonly buildValid: boolean;
  readonly campaign: string | null;
  readonly rubricHash: string | null;
}

const NO_TOOLS_MOD =
  "// @bun\n\nvar createDomainHarness = () => ({\n  tools: []\n});\nexport {\n  createDomainHarness\n};\n";
const DEFAULT_HARNESS_SPEC = { presets: ["read", "bash", "edit", "write"], tools: [] };
const PYCACHE_RE = /(?:^|\/)__pycache__(?:\/|$)/u;

function isProofTreeEntry(
  val: unknown,
): val is { readonly path: string; readonly mode: number; readonly content: string | null } {
  return (
    isRecord(val) &&
    isString(val.path) &&
    val.path !== "" &&
    !val.path.startsWith("/") &&
    !val.path.includes("\\") &&
    !val.path.split("/").some((p) => p === "" || p === "." || p === "..") &&
    isNumber(val.mode) &&
    Number.isInteger(val.mode) &&
    (val.content === null || isString(val.content))
  );
}

function readExportAfterSnapshot(
  store: string,
  armName: string,
): {
  readonly afterGuide: string | null;
  readonly afterSpec: JsonValue;
  readonly hasToolDir: boolean;
  readonly entries: Map<
    string,
    { readonly path: string; readonly mode: number; readonly content: string | null }
  >;
} | null {
  if (!isContainedRealDir(store, ["trees", armName, "harness"])) return null;
  const guidePath = join(store, "trees", armName, "harness", "agent", "BUILT_AGENTS.md");
  let afterGuide: string | null = null;
  if (lstatSync(guidePath, { throwIfNoEntry: false }) !== undefined) {
    if (!isContainedRegularFile(store, ["trees", armName, "harness", "agent", "BUILT_AGENTS.md"]))
      return null;
    afterGuide = readFileSync(guidePath, "utf8");
  }
  let afterSpec: JsonValue = DEFAULT_HARNESS_SPEC;
  const specPath = join(store, "trees", armName, "harness", "agent", "tools-spec.json");
  if (lstatSync(specPath, { throwIfNoEntry: false }) !== undefined) {
    if (!isContainedRegularFile(store, ["trees", armName, "harness", "agent", "tools-spec.json"]))
      return null;
    try {
      afterSpec = capturedJsonParse(readFileSync(specPath, "utf8"));
    } catch {
      return null;
    }
  }
  const toolDir = join(store, "trees", armName, "harness", ".toolchain");
  const hasToolDir = lstatSync(toolDir, { throwIfNoEntry: false }) !== undefined;
  const entries = new Map<
    string,
    { readonly path: string; readonly mode: number; readonly content: string | null }
  >();
  if (hasToolDir) {
    if (!isContainedRealDir(store, ["trees", armName, "harness", ".toolchain"])) return null;
    for (const item of treeContent(toolDir)) {
      if (!PYCACHE_RE.test(item.path)) entries.set(item.path, item);
    }
  }
  return { afterGuide, afterSpec, hasToolDir, entries };
}

function reconstructExportProofs(
  store: string,
  armName: string,
  raw: JsonObject,
  flags: {
    readonly hasRebuilt: boolean;
    readonly hasStripped: boolean;
    readonly guideStripped: boolean;
    readonly hasProgramsOf: boolean;
    readonly hasRemovedNoise: boolean;
  },
): { readonly transformProofValid: boolean; readonly programsOfValid: boolean } {
  const hasTransform = flags.hasRebuilt || flags.hasStripped || flags.guideStripped || flags.hasRemovedNoise;
  if (!hasTransform && !flags.hasProgramsOf) {
    return { transformProofValid: true, programsOfValid: true };
  }
  const fail = { transformProofValid: false, programsOfValid: !flags.hasProgramsOf };
  const proof = asRecord(raw.transformProof);
  const snap = proof === null ? null : readExportAfterSnapshot(store, armName);
  if (proof === null || snap === null) return fail;
  const { afterGuide, afterSpec, hasToolDir, entries } = snap;
  const removedNoise = proof.removedNoise === undefined ? [] : proof.removedNoise;
  const rebuiltAdded = proof.rebuiltAdded === undefined ? [] : proof.rebuiltAdded;
  const rebuiltRemoved = proof.rebuiltRemoved === undefined ? [] : proof.rebuiltRemoved;
  const removedTree = proof.removedTree === undefined ? [] : proof.removedTree;
  if (
    !Array.isArray(removedNoise) ||
    !removedNoise.every(isProofTreeEntry) ||
    !Array.isArray(rebuiltAdded) ||
    !rebuiltAdded.every(isString) ||
    !Array.isArray(rebuiltRemoved) ||
    !rebuiltRemoved.every(isProofTreeEntry) ||
    !Array.isArray(removedTree) ||
    !removedTree.every(isProofTreeEntry)
  ) {
    return fail;
  }
  if (flags.hasRebuilt && rebuiltRemoved.length === 0 && rebuiltAdded.length === 0) return fail;
  if (flags.hasStripped && removedTree.length + removedNoise.length === 0) return fail;
  let origGuide = afterGuide;
  if (flags.guideStripped) {
    if (!isString(proof.guide) || proof.guide === afterGuide) return fail;
    origGuide = proof.guide;
  }
  for (const e of removedNoise) {
    if (entries.has(e.path)) return fail;
    entries.set(e.path, e);
  }
  for (const p of rebuiltAdded) {
    if (!entries.delete(p)) return fail;
  }
  for (const e of [...rebuiltRemoved, ...removedTree]) {
    if (entries.has(e.path)) return fail;
    entries.set(e.path, e);
  }
  const origTree =
    !hasToolDir && entries.size === 0
      ? null
      : [...entries.values()].toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const harnessOk =
    !hasTransform ||
    (isString(raw.harness) &&
      CANONICAL_HARNESS_DIGEST.test(raw.harness) &&
      hashJsonValue({ guide: origGuide, module: NO_TOOLS_MOD, spec: afterSpec, tree: origTree }) ===
        raw.harness);
  let programsOfValid = true;
  if (flags.hasProgramsOf) {
    const pGuide = proof.programsOfGuide;
    const pSpec = "programsOfSpec" in proof ? proof.programsOfSpec : afterSpec;
    programsOfValid =
      isString(raw.programsOf) &&
      CANONICAL_HARNESS_DIGEST.test(raw.programsOf) &&
      afterGuide === null &&
      (pGuide === null || isString(pGuide)) &&
      hashJsonValue({ guide: pGuide, module: NO_TOOLS_MOD, spec: pSpec, tree: origTree }) === raw.programsOf;
  }
  return { transformProofValid: harnessOk && programsOfValid, programsOfValid };
}

function exportProvenanceOnDiskValid(
  store: string,
  armName: string,
  raw: JsonObject,
): {
  readonly requiresTransformProof: boolean;
  readonly hasTransformProof: boolean;
  readonly transformProofValid: boolean;
  readonly hasExportDigest: boolean;
  readonly exportDigestValid: boolean;
  readonly toolchainDigestValid: boolean;
  readonly programsOfValid: boolean;
} {
  const hasRebuilt = raw.rebuilt !== undefined && raw.rebuilt !== null;
  const hasStripped = Array.isArray(raw.stripped) && raw.stripped.length > 0;
  const guideStripped = raw.guideStripped === true;
  const hasProgramsOf = raw.programsOf !== undefined && raw.programsOf !== null;
  const proofRec = asRecord(raw.transformProof);
  const hasRemovedNoise =
    proofRec !== null && Array.isArray(proofRec.removedNoise) && proofRec.removedNoise.length > 0;
  const requiresTransformProof =
    hasRebuilt || hasStripped || guideStripped || hasProgramsOf || hasRemovedNoise;
  const hasTransformProof = proofRec !== null;
  const hasExportDigest = "exportDigest" in raw && raw.exportDigest !== undefined;
  let exportDigestValid = true;
  if (hasExportDigest) {
    exportDigestValid =
      isString(raw.exportDigest) &&
      CANONICAL_HARNESS_DIGEST.test(raw.exportDigest) &&
      isContainedRealDir(store, ["trees", armName, "harness"]) &&
      hashJsonValue(treeContent(join(store, "trees", armName, "harness"))) === raw.exportDigest;
  }
  let toolchainDigestValid = true;
  if ("toolchainDigest" in raw && raw.toolchainDigest !== undefined && raw.toolchainDigest !== null) {
    toolchainDigestValid =
      isString(raw.toolchainDigest) &&
      CANONICAL_HARNESS_DIGEST.test(raw.toolchainDigest) &&
      isContainedRealDir(store, ["trees", armName, "harness", ".toolchain"]) &&
      hashJsonValue(treeContent(join(store, "trees", armName, "harness", ".toolchain"))) ===
        raw.toolchainDigest;
  }
  const { transformProofValid, programsOfValid } = reconstructExportProofs(store, armName, raw, {
    hasRebuilt,
    hasStripped,
    guideStripped,
    hasProgramsOf,
    hasRemovedNoise,
  });
  return {
    requiresTransformProof,
    hasTransformProof,
    transformProofValid,
    hasExportDigest,
    exportDigestValid,
    toolchainDigestValid,
    programsOfValid,
  };
}

export function armExportProvenanceMatches(
  store: string,
  armName: string,
  expectedHarness: string,
  records: readonly ArmExportRow[],
  opts: { readonly isHistorical: boolean; readonly requireTree: boolean },
): boolean {
  const treesDir = join(store, "trees");
  const treesStat = lstatSync(treesDir, { throwIfNoEntry: false });
  if (treesStat !== undefined && !isContainedRealDir(store, ["trees"])) return false;
  const exportDir = join(treesDir, armName);
  const dirStat = lstatSync(exportDir, { throwIfNoEntry: false });
  if (dirStat !== undefined && !isContainedRealDir(store, ["trees", armName])) return false;
  const exportPath = join(exportDir, "export.json");
  const buildPath = `${exportDir}.build.json`;
  const hasExport = dirStat !== undefined && lstatSync(exportPath, { throwIfNoEntry: false }) !== undefined;
  const hasBuild = lstatSync(buildPath, { throwIfNoEntry: false }) !== undefined;
  if (!hasExport) {
    return exportMetaMatchesRecords(null, expectedHarness, records, {
      ...opts,
      hasTreeOrBuild: dirStat !== undefined || hasBuild,
    });
  }
  if (!isContainedRegularFile(store, ["trees", armName, "export.json"])) return false;
  if (hasBuild && !isContainedRegularFile(store, ["trees", `${armName}.build.json`])) return false;
  const raw = readJsonObj(exportPath);
  if (raw === null) return false;
  const buildRaw = hasBuild ? readJsonObj(buildPath) : null;
  const diskProof = exportProvenanceOnDiskValid(store, armName, raw);
  const meta: ExportMetaSnapshot = {
    harness: asString(raw.harness),
    mode: parseExportMode(raw.mode),
    hasPortableDigest: "portableDigest" in raw,
    portableDigest: raw.portableDigest,
    hasCampaign: "campaign" in raw,
    campaign: raw.campaign,
    hasEmbeddedBuild: "build" in raw,
    embeddedBuild: raw.build,
    hasBuildJson: hasBuild,
    buildJsonValid: buildRaw !== null,
    hasBuildOf: buildRaw !== null && "of" in buildRaw,
    buildOf: buildRaw?.of,
    hasBuildUsd: buildRaw !== null && "usd" in buildRaw,
    buildUsd: buildRaw?.usd,
    ...diskProof,
  };
  return exportMetaMatchesRecords(meta, expectedHarness, records, opts);
}

export function standaloneArmExportOk(
  store: string,
  armName: string,
  records: readonly ArmExportRow[],
  hasLock: boolean,
): boolean {
  const treesStat = lstatSync(join(store, "trees"), { throwIfNoEntry: false });
  if (treesStat !== undefined && !isContainedRealDir(store, ["trees"])) return false;
  const hasEntry =
    lstatSync(join(store, "trees", armName), { throwIfNoEntry: false }) !== undefined ||
    lstatSync(join(store, "trees", `${armName}.build.json`), { throwIfNoEntry: false }) !== undefined;
  if (!hasEntry) return true;
  const isHistorical = !hasLock && records.every((rec) => rec.rubricHash === null);
  return armExportProvenanceMatches(store, armName, records[0]?.harness ?? "", records, {
    isHistorical,
    requireTree: true,
  });
}

const TRAJ_STAMP_RE = /_(\d{8}_\d{6})(?:_(\d+))?\.jsonl$/u;
const isSafeSeg = (s: string): boolean =>
  s !== "" && s !== "." && s !== ".." && !s.includes("/") && !s.includes("\\") && !s.includes("\0");

function lastNonRefusedTarget(logPath: string): { readonly found: boolean; readonly target?: string } {
  const parsed = parseRolloutLogText(readFileSync(logPath, "utf8"));
  for (let i = parsed.attempts.length - 1; i >= 0; i -= 1) {
    const att = parsed.attempts[i];
    if (att === undefined || att.result === "refused") continue;
    const target = parsed.runTargets[i];
    return target === undefined ? { found: true } : { found: true, target };
  }
  return { found: false };
}

export function deliveredTrajFile(store: string, task: string, label: string): string | undefined {
  if (!isSafeStoredTaskId(task) || !isSafeSeg(label)) return undefined;
  const taskParts = task.split("/");
  const trajParts = ["dataset", ...taskParts, "model_traj", label];
  if (!isContainedRealDir(store, trajParts)) return undefined;
  const tDir = join(store, ...trajParts);
  const files = new Set(
    readdirSync(tDir).filter(
      (entry) => entry.endsWith(".jsonl") && isContainedRegularFile(store, [...trajParts, entry]),
    ),
  );
  if (files.size === 0) return undefined;
  const handoffParts = ["dataset", ...taskParts, "model_output", `${label}.rollout.json`];
  if (isContainedRegularFile(store, handoffParts)) {
    const handoff = readJsonObj(join(store, ...handoffParts));
    if (handoff?.delivered === true && Array.isArray(handoff.traceFiles)) {
      const last = handoff.traceFiles.at(-1);
      return isString(last) && files.has(last) ? last : undefined;
    }
  }
  const logParts = ["dataset", ".harness2-logs"];
  if (isContainedRealDir(store, logParts)) {
    const logDir = join(store, ...logParts);
    const prefix = `hevo_${task.replace("/", "_")}_${label}_`;
    const logs = readdirSync(logDir)
      .filter(
        (n) => n.startsWith(prefix) && n.endsWith(".log") && isContainedRegularFile(store, [...logParts, n]),
      )
      .toSorted()
      .toReversed();
    for (const ln of logs) {
      const hit = lastNonRefusedTarget(join(logDir, ln));
      if (hit.found) return hit.target !== undefined && files.has(hit.target) ? hit.target : undefined;
    }
  }
  const stampKey = (file: string): string => {
    const m = TRAJ_STAMP_RE.exec(file);
    return m === null ? `0\0${file}` : `1\0${m[1] ?? ""}\0${(m[2] ?? "0").padStart(6, "0")}\0${file}`;
  };
  return [...files]
    .toSorted((a, b) => (stampKey(a) < stampKey(b) ? -1 : stampKey(a) > stampKey(b) ? 1 : 0))
    .at(-1);
}
