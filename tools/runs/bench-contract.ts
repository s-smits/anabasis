import { carriedTreeDigest, compareCodeUnits, sha256 } from "#src/meta/digest.ts";
import {
  assertContainedNoSymlink,
  hasEscapingSymlinkInTree,
  isContainedRealDir,
  isContainedRegularFile,
  lstatSync,
  readdirSync,
  readFileSync,
  replaceFile,
  withFileLock,
} from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isBoolean, isNumber, isString, type JsonObject } from "#src/meta/json-shape.ts";
import { dirname, join } from "#src/meta/path.ts";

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
  readonly buildDigest?: string | undefined;
  readonly tree?: string | undefined;
  readonly judgeHash?: string | undefined;
  readonly solverHash?: string | undefined;
  readonly pythonPackages?: string | undefined;
  readonly sandboxed?: boolean | undefined;
  readonly transferAccepted?: string | undefined;
  readonly rubrics?: Readonly<Record<string, string>> | undefined;
}

export type LockState =
  | { readonly status: "ok"; readonly lock: ConditionLock }
  | { readonly status: "missing" | "corrupt"; readonly lock: null };

export interface BlindRegistry {
  readonly confirmSides: ReadonlyMap<string, string>;
  readonly allSides: ReadonlyMap<string, string>;
  readonly corrupt: readonly string[];
}

export const DEFAULT_JUDGE_MODEL = "claude/claude-opus-5-5";
export const DEFAULT_JUDGE_EFFORT = "medium";
export const CONDITION_LOCK_FILE = ".condition.json";
export const SYNCED_PROGRAMS_ONLY_MARKER = ".synced-programs-only";
export const BASELINE_PREFIXES = ["base-", "starter-"] as const;

const JUDGE_DETAILS_FILE = "claude-opus-5-5_judge.json";
const SWEEP_NAMESPACE = "jb-cc-agg1";
const SEALED_FILE = "sealed-professions.json";
const VALID_ARM_RE = /^(?!\.{1,2}$)(?!_)(?!.*_$)(?!.*__)(?!jb-cc-agg1)[^/\\\0]+$/u;
const BLIND_DERIVATIVE_RE = /^(.+?)(?:-c\d+)?-j\d+$/u;
const BLIND_SIDE_RE = /^x[0-9a-f]{6,16}r\d+(?:-c\d+)?(?:-j\d+)?$/u;
const LOCK_EQUALITY_FIELDS: readonly (keyof ConditionLock)[] = [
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
  "buildDigest",
  "tree",
  "judgeHash",
  "solverHash",
  "pythonPackages",
  "sandboxed",
];

const isBaselineArmName = (arm: string): boolean => BASELINE_PREFIXES.some((p) => arm.startsWith(p));
export const taskFile = (task: string): string => `${task.replace("/", "__")}.json`;

export function validateArmName(
  name: string,
  { allowBaselinePrefix }: { readonly allowBaselinePrefix?: boolean } = {},
): void {
  if (!VALID_ARM_RE.test(name)) {
    throw new Error(
      `--name '${name}' must be a plain label without '/', '__', leading/trailing '_', or '${SWEEP_NAMESPACE}'`,
    );
  }
  if (allowBaselinePrefix === false && isBaselineArmName(name)) {
    throw new Error(`--name '${name}' uses a reserved baseline prefix (base- or starter-)`);
  }
}

export function readJsonRecordContained(root: string, file: string): JsonObject | null {
  if (!isContainedRegularFile(root, file)) return null;
  try {
    return asRecord(capturedJsonParse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

export function findJudgeDetailsIn(dir: string, suffix: "" | ".meta.json" = ""): string | null {
  const preferred = join(dir, `${JUDGE_DETAILS_FILE}${suffix}`);
  if (lstatSync(preferred, { throwIfNoEntry: false }) !== undefined) return preferred;
  if (!isContainedRealDir(dirname(dir), dir)) return null;
  const matches = readdirSync(dir)
    .filter((entry) => entry.endsWith(`_judge.json${suffix}`))
    .toSorted();
  if (matches.length > 1) {
    throw new Error(`ambiguous judge details files in ${dir}: ${matches.join(", ")}`);
  }
  const found = matches[0];
  return found === undefined ? null : join(dir, found);
}

function validateSealedFile(store: string): string | null {
  const sealedPath = join(store, SEALED_FILE);
  if (lstatSync(sealedPath, { throwIfNoEntry: false }) === undefined) return null;
  if (!isContainedRegularFile(store, sealedPath)) return `${SEALED_FILE}: symlink or escaping path`;
  try {
    const parsed = capturedJsonParse(readFileSync(sealedPath, "utf8"));
    return Array.isArray(parsed) && parsed.every(isString) ? null : `${SEALED_FILE}: invalid JSON`;
  } catch {
    return `${SEALED_FILE}: unreadable JSON`;
  }
}

export function readBlindRegistry(store: string): BlindRegistry {
  const [confirmSides, allSides] = [new Map<string, string>(), new Map<string, string>()];
  const sealedErr = validateSealedFile(store);
  const corrupt = sealedErr === null ? [] : [sealedErr];
  const comps = join(store, "comparisons");
  if (lstatSync(comps, { throwIfNoEntry: false }) === undefined) {
    return { confirmSides, allSides, corrupt };
  }
  if (!isContainedRealDir(store, comps)) {
    corrupt.push("comparisons: symlink or escaping path");
    return { confirmSides, allSides, corrupt };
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
    const terms = readJsonRecordContained(dir, termsPath);
    if (terms === null || !Array.isArray(terms.sides) || !Array.isArray(terms.tasks)) {
      corrupt.push(`comparisons/${entry.name}/terms.json: invalid terms`);
      continue;
    }
    const [sides, tasks] = [terms.sides.filter(isString), terms.tasks.filter(isString)];
    const id = isString(terms.id) ? terms.id : entry.name;
    const allJudged =
      tasks.length > 0 &&
      sides.every((s) =>
        tasks.every((t) => isContainedRegularFile(store, join(store, "judged", s, taskFile(t)))),
      );
    const unblinded = allJudged && isContainedRegularFile(dir, join(dir, "unblinded.json"));
    for (const side of sides) {
      allSides.set(side, id);
      if (terms.confirm === true && !unblinded) confirmSides.set(side, id);
    }
  }
  return { confirmSides, allSides, corrupt };
}

export function withheldConfirmationFor(registry: BlindRegistry, arm: string): string | null {
  const deriv = BLIND_DERIVATIVE_RE.exec(arm)?.[1];
  const direct =
    registry.confirmSides.get(arm) ?? (deriv === undefined ? undefined : registry.confirmSides.get(deriv));
  if (direct !== undefined) return direct;
  if (registry.corrupt.length === 0) return null;
  const anyDirect =
    registry.allSides.get(arm) ?? (deriv === undefined ? undefined : registry.allSides.get(deriv));
  return anyDirect ?? (BLIND_SIDE_RE.test(arm) ? "corrupt-blind-store" : null);
}

export function readConditionLock(store: string, arm: string): LockState {
  const file = join(store, "judged", arm, CONDITION_LOCK_FILE);
  if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return { status: "missing", lock: null };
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
  const s = (k: string): string | undefined => (isString(raw[k]) ? raw[k] : undefined);
  const n = (k: string): number | undefined => (isNumber(raw[k]) ? raw[k] : undefined);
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
      portableHarness: s("portableHarness"),
      mode: raw.mode,
      runtime: raw.runtime,
      solver: s("solver"),
      effort: s("effort"),
      externalWebSearch: raw.externalWebSearch === true ? true : undefined,
      judgeModel: s("judgeModel"),
      judgeEffort: raw.judgeEffort,
      cap: n("cap"),
      maxUsd: n("maxUsd"),
      peer: s("peer"),
      exportDigest: s("exportDigest"),
      buildDigest: s("buildDigest"),
      tree: s("tree"),
      judgeHash: s("judgeHash"),
      solverHash: s("solverHash"),
      pythonPackages: s("pythonPackages"),
      sandboxed: isBoolean(raw.sandboxed) ? raw.sandboxed : undefined,
      transferAccepted: s("transferAccepted"),
      rubrics,
    },
  };
}

const PAIR_RUNTIME_FIELDS = ["solverHash", "pythonPackages", "sandboxed"] as const;

export function joinedConditionLock(store: string, arm: string, next: ConditionLock): ConditionLock {
  if (next.peer !== undefined) {
    const peer = readConditionLock(store, next.peer);
    if (peer.status === "ok") {
      const pairDiff = PAIR_RUNTIME_FIELDS.find((k) => peer.lock[k] !== next[k]);
      if (pairDiff !== undefined) {
        throw new Error(
          `${arm}: peer ${next.peer} condition lock mismatch on '${pairDiff}' (${capturedJsonStringify(peer.lock[pairDiff]) ?? "undefined"} vs ${capturedJsonStringify(next[pairDiff]) ?? "undefined"})`,
        );
      }
    }
  }
  const existing = readConditionLock(store, arm);
  if (existing.status === "corrupt") {
    throw new Error(`${arm}: corrupt ${CONDITION_LOCK_FILE}; refusing to mix conditions`);
  }
  if (existing.status !== "ok") return next;
  const prev = existing.lock;
  const mismatch = LOCK_EQUALITY_FIELDS.find((k) => prev[k] !== next[k]);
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
  return {
    ...prev,
    ...(next.maxUsd === undefined ? {} : { maxUsd: prev.maxUsd ?? next.maxUsd }),
    ...(next.peer === undefined ? {} : { peer: prev.peer ?? next.peer }),
    ...(Object.keys(mergedRubrics).length === 0 ? {} : { rubrics: mergedRubrics }),
  };
}

export function writeConditionLock(store: string, arm: string, next: ConditionLock): ConditionLock {
  const dir = assertContainedNoSymlink(store, join(store, "judged", arm));
  return withFileLock(join(dir, ".condition.lock"), () => {
    const written = joinedConditionLock(store, arm, next);
    replaceFile(join(dir, CONDITION_LOCK_FILE), `${capturedJsonStringify(written, null, 2)}\n`);
    return written;
  });
}

export function verifyLocalExport(
  store: string,
  arm: string,
  expectedHarness: string,
  expectedExportDigest?: string,
  lockedTree?: string,
): string | null {
  const defaultTree = join(store, "trees", arm);
  const usingLocked =
    lstatSync(defaultTree, { throwIfNoEntry: false }) === undefined && lockedTree !== undefined;
  const treeDir = usingLocked ? lockedTree : defaultTree;
  if (lstatSync(treeDir, { throwIfNoEntry: false }) === undefined) {
    return expectedExportDigest === undefined ? null : "missing local tree for locked exportDigest";
  }
  if (!isContainedRealDir(usingLocked ? dirname(treeDir) : store, treeDir)) {
    return "tree dir is symlink/escaping";
  }
  if (hasEscapingSymlinkInTree(treeDir)) return "escaping symlink inside exported tree";
  const meta = readJsonRecordContained(treeDir, join(treeDir, "export.json"));
  if (meta === null) return "missing or corrupt export.json";
  if (expectedHarness !== "" && meta.harness !== expectedHarness) {
    return `export.json harness disagrees with ${expectedHarness.slice(0, 8)}`;
  }
  const harnessDir = join(treeDir, "harness");
  if (
    isString(meta.programsOf) &&
    lstatSync(join(harnessDir, "agent", "BUILT_AGENTS.md"), { throwIfNoEntry: false }) !== undefined
  ) {
    return "programs-of control tree cannot carry BUILT_AGENTS.md";
  }
  if (expectedExportDigest !== undefined && meta.exportDigest !== expectedExportDigest) {
    return "export.json exportDigest disagrees with lock";
  }
  const wantDigest = expectedExportDigest ?? (isString(meta.exportDigest) ? meta.exportDigest : undefined);
  const treesDir = join(store, "trees");
  const isSyncedPartial =
    !usingLocked &&
    isContainedRegularFile(treesDir, join(treesDir, SYNCED_PROGRAMS_ONLY_MARKER)) &&
    !isContainedRealDir(treeDir, join(harnessDir, "agent"));
  if (wantDigest !== undefined && !isSyncedPartial) {
    if (!isContainedRealDir(treeDir, harnessDir)) return "missing harness/ for exportDigest";
    const actual = carriedTreeDigest(harnessDir);
    if (actual !== wantDigest) return `exportDigest mismatch (${actual.slice(0, 8)})`;
  }
  return null;
}
