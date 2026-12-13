#!/usr/bin/env bun
import { openHarness } from "#src/harness/open.ts";
import { minUnanimousTasks } from "#src/kernel/compare.ts";
import { sizeLines } from "#src/kernel/size.ts";
import { AGENT_DIR, GUIDE_FILE, TOOL_TREE_DIR } from "#src/meta/bundle-layout.ts";
import { sha256, sha256OfFile, treeContent } from "#src/meta/digest.ts";
import {
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import {
  asString,
  isBoolean,
  isNumber,
  isRecord,
  isString,
  type JsonObject,
  type JsonValue,
} from "#src/meta/json-shape.ts";
import { keyIfDefined, keyIfNotNull } from "#src/meta/optional-key.ts";
import { basename, dirname, join, resolve } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { asError, errorMessage } from "#src/meta/runtime-values.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import {
  isContainedRealDir,
  isContainedRegularFile,
  isValidTaskId,
  metaCutMatches,
  metaPeekedMatches,
  recordedSpendMatchesSummary,
} from "#tools/runs/bench-contract.ts";
import {
  AMBIGUOUS_JUDGE_DETAILS,
  isHistoricalTermsShape,
  metaUsdMatches,
  resolveJudgeDetailsFile,
} from "#tools/runs/bench-locks.ts";
import {
  BARE_HARNESS_DIGEST,
  CANONICAL_HARNESS_DIGEST,
  conditionOf,
  DEFAULT_JUDGE_EFFORT,
  incompleteBlindConfirmSides,
  isNativeRuntime,
  isRegularFileNoSymlink,
  isVerifiedTerminalUndelivered,
  JOBBENCH_TASKS,
  JUDGE_DETAILS_FILE,
  registeredBlindConfirmSides,
  summaryOutputMatchesMeta,
  validateArmName,
  withheldConfirmationFor,
} from "#tools/runs/bench-store.ts";
import {
  assertExactHarnessEntries,
  HARNESS_DIR,
  harnessExportDigest,
  hasSymlinkInTree,
  stripBytecodeDirs,
  toolchainTreeDigest,
} from "../shared/bundle.ts";
import { comparisonFolders, isBlindedTreeDir, reservedSweepProfessions } from "./confirm-seal.ts";
import { NAMESPACE } from "./h2/recursion.ts";
import {
  assertCanonicalBenchmarkTasks,
  canonicalBenchmarkTasks,
  MAX_CHARS_PER_FILE,
  pilotClaude,
} from "./jobbench.ts";
import { armOf, bothWays, type Graded, levelLines, parseRubricSource, partOf } from "./levels.ts";
import { capOf, keyOf, PILOT_TASKS, score, validateExecutionFlags, type Values } from "./score.ts";
import {
  type ArmConditionLock,
  assertContainedStorePath,
  conditionLockPathOf,
  judgeEffortOfCondition,
  judgeHashOf,
  parseJudgedTaskRecord,
  readConditionLock,
  withMetaLock,
} from "./score-guard.ts";
import { hasOneBefore, readJson, tasksOf } from "./score-table.ts";

const OPTIONS = {
  out: { type: "string" },
  dataset: { type: "string" },
  id: { type: "string" },
  jb: { type: "string" },
  arm: { type: "string", multiple: true },
  of: { type: "string", multiple: true },
  salt: { type: "string" },
  predict: { type: "string" },
  count: { type: "string" },
  tasks: { type: "string" },
  burned: { type: "string" },
  repeats: { type: "string" },
  baseline: { type: "string" },
  "min-gain": { type: "string" },
  confirm: { type: "boolean" },
  "at-once": { type: "string" },
  times: { type: "string" },
  split: { type: "boolean" },
  cap: { type: "string" },
  unblind: { type: "boolean" },
  unseal: { type: "boolean" },
  from: { type: "string" },
  guide: { type: "string" },
  into: { type: "string" },
  "api-base": { type: "string" },
  "judge-log": { type: "string" },
  "judge-effort": { type: "string" },
  solver: { type: "string" },
  effort: { type: "string" },
  "answer-keys-hash": { type: "string", multiple: true },
  "max-usd": { type: "string" },
  "dry-run": { type: "boolean" },
  yes: { type: "boolean" },
} as const;
const AT_ONCE = 3;
const MEASURE = "points";
const LEVEL = 0.02;
const SEALED_FILE = "sealed-professions.json";
const DEFAULT_BASELINE = "pi:base";
const PI_TREE = "pi:tree:";

export interface Terms {
  readonly id: string;
  readonly salt: string;
  readonly tasks: readonly string[];
  readonly sides: readonly string[];
  readonly burned: readonly string[];
  readonly primary: string;
  readonly level: number;
  readonly prediction: string;
  readonly baseline?: string;
  readonly minGain?: number;
  readonly confirm?: boolean;
  readonly condition?: string;
  readonly cap?: number;
  readonly sealedProfessions?: readonly string[];
  readonly rubricHashes?: Readonly<Record<string, string>>;
  readonly inputHashes?: Readonly<Record<string, string>>;
  readonly judgeHash?: string;
  readonly armDigests?: Readonly<Record<string, string>>;
  readonly armDigestsHash?: string;
  readonly keyHash?: string;
}

interface BlindData {
  readonly salt: string;
  readonly baseline?: string | undefined;
  readonly nonce?: string | undefined;
  readonly tagSecret?: "nonce" | undefined;
  readonly portableDigests?: Readonly<Record<string, string>> | undefined;
  readonly answerKeysHashes?: Readonly<Record<string, string>> | undefined;
}

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("hex");
}

interface Planned {
  readonly out: string;
  readonly id: string;
  readonly arms: readonly string[];
  readonly repeats: number;
  readonly salt: string;
  readonly prediction: string;
  readonly tasks: readonly string[];
  readonly burned: readonly string[];
  readonly baseline?: string;
  readonly minGain?: number;
  readonly confirm?: boolean;
  readonly condition?: string;
  readonly cap?: number;
  readonly rubricHashes?: Readonly<Record<string, string>>;
  readonly inputHashes?: Readonly<Record<string, string>>;
  readonly judgeHash?: string;
  readonly armDigests?: Readonly<Record<string, string>>;
  readonly portableDigests?: Readonly<Record<string, string>>;
  readonly answerKeysHashes?: Readonly<Record<string, string>>;
}

type Options = Readonly<Record<string, string | boolean | string[] | undefined>>;

const inHashOrder = <T>(items: readonly T[], keyed: (item: T) => string): T[] =>
  items
    .map((item) => ({ item, order: sha256(keyed(item)) }))
    .toSorted((one, other) => one.order.localeCompare(other.order))
    .map(({ item }) => item);
const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const professionOf = (task: string): string => task.split("/")[0] ?? "";
const armTag = (side: string): string => side.replace(/r\d+$/u, "");
const folderOf = (out: string, id: string): string => {
  if (!PLAIN_ID.test(id)) {
    throw new Error(`--id '${id}' must be a plain comparison identifier (letters, digits, '.', '_', '-')`);
  }
  const compsDir = join(out, "comparisons");
  const compsStat = lstatSync(compsDir, { throwIfNoEntry: false });
  if (compsStat !== undefined && (compsStat.isSymbolicLink() || !compsStat.isDirectory())) {
    throw new Error(`${compsDir}: comparisons root must be a real directory`);
  }
  const folder = join(compsDir, id);
  const folderStat = lstatSync(folder, { throwIfNoEntry: false });
  if (folderStat !== undefined && (folderStat.isSymbolicLink() || !folderStat.isDirectory())) {
    throw new Error(`${folder}: comparison registration must be a real directory`);
  }
  return folder;
};
const owes = (arm: string | undefined, task: string): boolean => arm !== "heldout" || hasOneBefore(task);

export function benchmarkTasks(jb: string): string[] {
  return canonicalBenchmarkTasks(jb);
}

export const defaultCount = (tasks: number): number => Math.ceil((tasks * 3) / 50) * 5;

export function drawTasks(
  all: readonly string[],
  burned: readonly string[],
  count: number,
  salt: string,
): string[] {
  const closed = new Set(burned.map((task) => professionOf(task).toLowerCase()));
  const open = [...new Set(all.map(professionOf))].filter(
    (profession) => !closed.has(profession.toLowerCase()),
  );
  const drawn: string[] = [];
  for (const profession of inHashOrder(open, (name) => `${salt}\n${name}`)) {
    const stream = all.filter((task) => professionOf(task) === profession);
    const left = count - drawn.length - stream.length;
    if (stream.length >= 2 && left >= 0 && left !== 1) drawn.push(...stream);
  }
  if (drawn.length < count) {
    throw new Error(
      `${String(count)} tasks asked, and whole professions outside the burned ones reach ${String(drawn.length)}`,
    );
  }
  return drawn.toSorted();
}

export function sidesOf(
  arms: readonly string[],
  repeats: number,
  salt: string,
  tagSecret?: string,
): { sides: string[]; key: Map<string, string> } {
  const secret = tagSecret ?? salt;
  const entries = arms.map((arm) => [`x${sha256(`${secret}\n${arm}`).slice(0, 6)}`, arm] as const);
  const key = new Map(entries.toSorted((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
  if (key.size !== arms.length) throw new Error("an arm is named twice; --repeats gives an arm two sides");
  const orderedTags = inHashOrder([...key.keys()], (tag) => `${secret}\norder\n${tag}`);
  const sides = orderedTags.flatMap((tag) =>
    Array.from({ length: repeats }, (_, index) => `${tag}r${String(index + 1)}`),
  );
  return { sides, key };
}

export function blocksOf(terms: Pick<Terms, "tasks" | "sides" | "salt">): { task: string; side: string }[] {
  return inHashOrder(terms.tasks, (task) => `${terms.salt}\n${task}`).flatMap((task) =>
    inHashOrder(terms.sides, (side) => `${terms.salt}\n${task}\n${side}`).map((side) => ({ task, side })),
  );
}

function perRollout(out: string): { usd: number; records: number } | null {
  const root = join(out, "judged");
  const paid = (
    existsSync(root)
      ? readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      : []
  )
    .flatMap((arm) =>
      readdirSync(join(root, arm), { withFileTypes: true })
        .filter((entry) => !entry.isSymbolicLink() && entry.isFile() && entry.name.endsWith(".json"))
        .map((entry) => join(root, arm, entry.name)),
    )
    .flatMap((file) => {
      if (!isRegularFileNoSymlink(file)) return [];
      try {
        const record = capturedJsonParse(readFileSync(file, "utf8"));
        return isRecord(record) &&
          isNumber(record.solveUsd) &&
          record.solveUsd > 0 &&
          isNumber(record.judgeUsd)
          ? [record.solveUsd + record.judgeUsd]
          : [];
      } catch {
        return [];
      }
    });
  if (paid.length === 0) return null;
  return { usd: paid.reduce((sum, usd) => sum + usd, 0) / paid.length, records: paid.length };
}

const hasNonEmptyDir = (dir: string): boolean => {
  try {
    return readdirSync(dir).length > 0;
  } catch {
    return false;
  }
};

function comparisonTermsEntries(out: string): readonly Terms[] {
  const list: Terms[] = [];
  for (const folder of comparisonFolders(out)) {
    if (!existsSync(join(folder, "terms.json"))) continue;
    list.push(termsIn(out, basename(folder), { allowHistorical: true }));
  }
  return list;
}

function sealedFromComparisons(out: string): string[] {
  const found: string[] = [...reservedSweepProfessions(out)];
  const adaptConfig = join(out, "adapt", NAMESPACE, "config.json");
  if (existsSync(adaptConfig)) {
    const cfg = readJson(adaptConfig);
    if (isRecord(cfg) && Array.isArray(cfg.tasks)) {
      for (const task of cfg.tasks.filter(isString)) {
        const prof = professionOf(task);
        if (prof !== "") found.push(prof);
      }
    }
  }
  for (const existing of comparisonTermsEntries(out)) {
    found.push(...existing.tasks.map(professionOf));
    if (existing.sealedProfessions !== undefined) found.push(...existing.sealedProfessions);
  }
  const judgedRoot = join(out, "judged");
  if (existsSync(judgedRoot)) {
    for (const armDir of readdirSync(judgedRoot, { withFileTypes: true })) {
      if (!armDir.isDirectory()) continue;
      for (const file of readdirSync(join(judgedRoot, armDir.name))) {
        if (!file.endsWith(".json")) continue;
        const prof = file.slice(0, -".json".length).split("__")[0];
        if (prof !== undefined && prof !== "") found.push(prof);
      }
    }
  }
  const metaRoot = join(out, "judged-meta");
  if (existsSync(metaRoot)) {
    for (const file of readdirSync(metaRoot)) {
      if (!file.endsWith(".condition.json")) continue;
      const lock = readConditionLock(join(metaRoot, file));
      if (lock === null) continue;
      for (const task of [...Object.keys(lock.rubrics ?? {}), ...Object.keys(lock.inputs ?? {})]) {
        const prof = professionOf(task);
        if (prof !== "") found.push(prof);
      }
    }
  }
  const datasetRoot = join(out, "dataset");
  if (existsSync(datasetRoot)) {
    for (const profEntry of readdirSync(datasetRoot, { withFileTypes: true })) {
      if (!profEntry.isDirectory() || profEntry.name.startsWith(".")) continue;
      const profDir = join(datasetRoot, profEntry.name);
      for (const taskEntry of readdirSync(profDir, { withFileTypes: true })) {
        if (!taskEntry.isDirectory()) continue;
        const taskDir = join(profDir, taskEntry.name);
        const outDir = join(taskDir, "model_output");
        const trajDir = join(taskDir, "model_traj");
        const hasOut =
          existsSync(outDir) &&
          readdirSync(outDir, { withFileTypes: true }).some(
            (e) =>
              (e.isDirectory() && hasNonEmptyDir(join(outDir, e.name))) ||
              (e.isFile() && e.name.endsWith(".rollout.json")),
          );
        const hasTraj =
          existsSync(trajDir) &&
          readdirSync(trajDir, { withFileTypes: true }).some(
            (e) => e.isDirectory() && hasNonEmptyDir(join(trajDir, e.name)),
          );
        if (hasOut || hasTraj) {
          found.push(profEntry.name);
          break;
        }
      }
    }
  }
  return found;
}

function readConfirmSealed(out: string): string[] {
  const sealed = new Set<string>();
  for (const existing of comparisonTermsEntries(out)) {
    if (existing.confirm !== true) continue;
    for (const task of existing.tasks) sealed.add(professionOf(task));
    for (const prof of existing.sealedProfessions ?? []) sealed.add(prof);
  }
  const file = join(out, SEALED_FILE);
  if (lstatSync(file, { throwIfNoEntry: false }) !== undefined) {
    if (!isRegularFileNoSymlink(file)) {
      throw new Error(`${file}: symlinked or non-regular sealed-professions file`);
    }
    const parsed = capturedJsonParse(readFileSync(file, "utf8"));
    if (!Array.isArray(parsed) || !parsed.every(isString)) {
      throw new Error(`${file} must hold a JSON array of sealed profession names`);
    }
    for (const prof of parsed) sealed.add(prof);
  }
  return [...sealed].toSorted();
}

function readSealed(out: string): string[] {
  const sealed = new Set<string>([...sealedFromComparisons(out), ...readConfirmSealed(out)]);
  return [...sealed].toSorted();
}

function recordSealed(out: string, professions: readonly string[]): void {
  const merged = [...new Set([...readConfirmSealed(out), ...professions])].toSorted();
  mkdirSync(out, { recursive: true });
  const target = join(out, SEALED_FILE);
  const part = `${target}.part-${String(runtimeProcess.pid)}-${String(Date.now())}`;
  writeFileSync(part, `${capturedJsonStringify(merged, null, 2)}\n`);
  renameSync(part, target);
}

function explicitArmDigestOf(arm: string): string | undefined {
  if (arm === "pi:base" || arm === "pi:starter") return BARE_HARNESS_DIGEST;
  if (!arm.startsWith("pi:") || arm.startsWith(PI_TREE)) return undefined;
  const atIdx = arm.lastIndexOf("@");
  const suffix = atIdx === -1 ? "" : arm.slice(atIdx + 1);
  if (suffix === "starter") return BARE_HARNESS_DIGEST;
  return CANONICAL_HARNESS_DIGEST.test(suffix) ? suffix : undefined;
}

function blindedArmDigestsOf(
  key: ReadonlyMap<string, string>,
  supplied?: Readonly<Record<string, string>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [tag, arm] of key) {
    const raw = supplied?.[tag] ?? supplied?.[arm] ?? explicitArmDigestOf(arm);
    if (raw === undefined) continue;
    if (!CANONICAL_HARNESS_DIGEST.test(raw)) {
      throw new Error(`registered digest for ${arm} must be a 64-hex SHA-256 digest`);
    }
    result[tag] = raw;
  }
  return result;
}

const isPinnedArm = (arm: string, tag: string, digests: Readonly<Record<string, string>>): boolean => {
  if (!arm.startsWith("pi:")) return false;
  const digest = digests[tag];
  return digest !== undefined && CANONICAL_HARNESS_DIGEST.test(digest);
};

function writeTermsBundleAtomically(
  out: string,
  folder: string,
  id: string,
  nonce: string,
  bundle: {
    readonly terms: Terms;
    readonly key: ReadonlyMap<string, string>;
    readonly blindPayload: JsonValue;
    readonly blindedDigests: Readonly<Record<string, string>>;
    readonly sealedProfessions: readonly string[] | undefined;
  },
): void {
  const { terms, key, blindPayload, blindedDigests, sealedProfessions } = bundle;
  const compsParent = dirname(folder);
  mkdirSync(compsParent, { recursive: true });
  const staging = join(compsParent, `.staging-${id}-${String(runtimeProcess.pid)}-${nonce.slice(0, 8)}`);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  try {
    writeFileSync(join(staging, "terms.json"), `${capturedJsonStringify(terms, null, 2)}\n`);
    writeFileSync(join(staging, "key.json"), `${capturedJsonStringify(Object.fromEntries(key), null, 2)}\n`);
    writeFileSync(join(staging, "blind.json"), `${capturedJsonStringify(blindPayload, null, 2)}\n`);
    if (Object.keys(blindedDigests).length > 0) {
      writeFileSync(join(staging, "arm-digests.json"), `${capturedJsonStringify(blindedDigests, null, 2)}\n`);
    }
    writeFileSync(join(staging, "terms.sha256"), `${hashJsonValue(terms)}\n`);
    renameSync(staging, folder);
    if (sealedProfessions !== undefined) recordSealed(out, sealedProfessions);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

export function fixTerms(planned: Planned): string[] {
  const {
    out,
    id,
    arms,
    repeats,
    salt,
    prediction,
    tasks,
    burned,
    baseline,
    minGain,
    confirm,
    condition,
    cap,
    rubricHashes,
    inputHashes,
    judgeHash,
    armDigests,
    portableDigests,
    answerKeysHashes,
  } = planned;
  return withMetaLock(out, () => {
    const folder = folderOf(out, id);
    if (existsSync(folder)) throw new Error(`${folder} is there already; terms are fixed once`);
    if (new Set(tasks).size !== tasks.length) throw new Error("--tasks must not contain duplicate tasks");
    if (arms.length < 2 && repeats < 2) {
      throw new Error("two arms, or one arm with --repeats 2, make a comparison");
    }
    if (minGain !== undefined && (!Number.isFinite(minGain) || minGain < 0)) {
      throw new Error("--min-gain takes a number of points per task from 0");
    }
    const stored = arms.find((arm) => /^(?:sweep|again):/u.test(arm));
    if (stored !== undefined) {
      throw new Error(
        `${stored} is a stored rollout, never solved afresh here; score.ts table reads it beside`,
      );
    }
    if (arms.some((arm) => arm.startsWith("pi:")) && arms.some((arm) => !arm.startsWith("pi:"))) {
      throw new Error(
        `comparison cannot mix native pi: arms with non-native arms (${arms.join(", ")}); their runtime conditions can never agree`,
      );
    }
    const nonce = randomNonce();
    const { sides, key } = sidesOf(arms, repeats, salt, nonce);
    const tagForArm = new Map([...key.entries()].map(([tag, arm]) => [arm, tag]));
    const blindedDigests = blindedArmDigestsOf(key, armDigests);
    const blindedPortables = Object.fromEntries(
      [...key.entries()].flatMap(([tag, arm]) => {
        const digest = portableDigests?.[arm];
        return digest !== undefined && CANONICAL_HARNESS_DIGEST.test(digest) ? [[tag, digest] as const] : [];
      }),
    );
    const blindedAnswerKeys = Object.fromEntries(
      [...key.entries()].flatMap(([tag, arm]) => {
        const hash = answerKeysHashes?.[arm] ?? answerKeysHashes?.[tag];
        return hash !== undefined && CANONICAL_HARNESS_DIGEST.test(hash) ? [[tag, hash] as const] : [];
      }),
    );
    const minTasks = minUnanimousTasks(LEVEL);
    let sealedProfessions: string[] | undefined;
    const drawn = [...new Set(tasks.map(professionOf))].toSorted();
    if (confirm === true) {
      if (arms.length !== 2) {
        throw new Error(
          `confirmation pre-registers one primary contrast (2 arms: candidate and baseline); got ${String(arms.length)}`,
        );
      }
      if (baseline === undefined || !arms.includes(baseline)) {
        throw new Error("confirmation requires --baseline naming one of the two compared arms");
      }
      if (repeats < 2) {
        throw new Error("confirmation needs --repeats 2 or more to read A/A spread beside the comparison");
      }
      if (minGain === undefined || minGain <= 0) {
        throw new Error("confirmation fixes --min-gain above 0 points per task before any rollout");
      }
      const unpinned = arms.find((arm) => !isPinnedArm(arm, tagForArm.get(arm) ?? "", blindedDigests));
      if (unpinned !== undefined) {
        throw new Error(
          `confirmation requires a sandboxed native pi: arm with an explicit pinned harness digest (pi:base, pi:starter, pi:<run>@<64-hex>, or pi:tree:<dir>), not '${unpinned}'`,
        );
      }
      const distinctDigests = new Set(
        arms.map((arm) => blindedDigests[tagForArm.get(arm) ?? ""]).filter(isString),
      );
      if (distinctDigests.size < arms.length) {
        const bothBare = distinctDigests.size === 1 && distinctDigests.has(BARE_HARNESS_DIGEST);
        throw new Error(
          bothBare
            ? "confirmation arms both resolve to bare harness digest; use an explicit A/A comparison without --confirm"
            : "confirmation arms resolve to identical harness digests; use an explicit A/A comparison without --confirm",
        );
      }
      const distinctPortables = new Set(
        arms
          .map((arm) => {
            const tag = tagForArm.get(arm) ?? "";
            return blindedPortables[tag] ?? blindedDigests[tag];
          })
          .filter(isString),
      );
      if (distinctPortables.size < arms.length) {
        throw new Error(
          "confirmation arms resolve to identical effective portable harness digests; use an explicit A/A comparison without --confirm",
        );
      }
      const pairedTasks = tasks.filter((task) => arms.every((arm) => owes(arm, task)));
      if (pairedTasks.length < minTasks) {
        throw new Error(
          `confirmation at level ${String(LEVEL)} needs at least ${String(minTasks)} paired tasks to clear even with all wins; got ${String(pairedTasks.length)} (repeats pool per task and cannot lower task-level p)`,
        );
      }
      const prior = new Set(readSealed(out).map((p) => p.toLowerCase()));
      const reused = drawn.filter((profession) => prior.has(profession.toLowerCase()));
      if (reused.length > 0) {
        throw new Error(`already sealed in a prior confirmation or comparison: ${reused.join(", ")}`);
      }
      sealedProfessions = drawn;
    } else {
      const priorConfirm = new Set(readConfirmSealed(out).map((p) => p.toLowerCase()));
      const reusedConfirm = drawn.filter((profession) => priorConfirm.has(profession.toLowerCase()));
      if (reusedConfirm.length > 0) {
        throw new Error(
          `already sealed by a confirmation comparison: ${reusedConfirm.join(", ")}; ordinary comparisons cannot reuse sealed confirmation professions`,
        );
      }
    }
    const effectiveBurned =
      confirm === true ? [...new Set([...burned, ...PILOT_TASKS, ...JOBBENCH_TASKS])] : burned;
    const closed = new Set(effectiveBurned.map((task) => professionOf(task).toLowerCase()));
    const shut = tasks.filter((task) => closed.has(professionOf(task).toLowerCase()));
    if (shut.length > 0) {
      throw new Error(`in a burned profession: ${shut.join(", ")}; --burned "" reads noise on them`);
    }
    const existingSides = new Set<string>(comparisonTermsEntries(out).flatMap((t) => [...t.sides]));
    const reusedSide = sides.find(
      (side) =>
        existingSides.has(side) ||
        existsSync(join(out, "judged", side)) ||
        existsSync(conditionLockPathOf(out, side)),
    );
    if (reusedSide !== undefined) {
      throw new Error(`comparison side ${reusedSide} already exists in this store; choose a fresh --salt`);
    }
    const baselineTag = baseline === undefined ? undefined : (tagForArm.get(baseline) ?? baseline);
    const hasArmDigests = Object.keys(blindedDigests).length > 0;
    const rate = perRollout(out);
    const orderSeed = sha256(`order\n${salt}`).slice(0, 16);
    const committedCondition = confirm === true ? (condition ?? "pi-durable") : condition;
    const committedCap = confirm === true ? (cap ?? MAX_CHARS_PER_FILE) : cap;
    const blindPayload = {
      salt,
      nonce,
      tagSecret: "nonce" as const,
      ...keyIfDefined("baseline", baselineTag),
      ...(Object.keys(blindedPortables).length > 0 ? { portableDigests: blindedPortables } : {}),
      ...(Object.keys(blindedAnswerKeys).length > 0 ? { answerKeysHashes: blindedAnswerKeys } : {}),
    };
    const keyHash = hashJsonValue({
      key: Object.fromEntries(key),
      ...blindPayload,
    });
    const terms: Terms = {
      id,
      salt: orderSeed,
      tasks,
      sides,
      burned: effectiveBurned,
      primary: MEASURE,
      level: LEVEL,
      prediction,
      ...keyIfDefined("minGain", minGain),
      ...keyIfDefined("confirm", confirm === true ? true : undefined),
      ...keyIfDefined("condition", committedCondition),
      ...keyIfDefined("cap", committedCap),
      ...keyIfDefined("sealedProfessions", sealedProfessions),
      ...keyIfDefined(
        "rubricHashes",
        rubricHashes !== undefined && Object.keys(rubricHashes).length > 0 ? rubricHashes : undefined,
      ),
      ...keyIfDefined(
        "inputHashes",
        inputHashes !== undefined && Object.keys(inputHashes).length > 0 ? inputHashes : undefined,
      ),
      ...keyIfDefined("judgeHash", judgeHash),
      ...keyIfDefined(
        "armDigestsHash",
        hasArmDigests ? hashJsonValue({ digests: blindedDigests, nonce }) : undefined,
      ),
      keyHash,
    };
    writeTermsBundleAtomically(out, folder, id, nonce, {
      terms,
      key,
      blindPayload,
      blindedDigests,
      sealedProfessions,
    });
    const rollouts = sides.flatMap((side) =>
      tasks.filter((task) => owes(key.get(armTag(side)), task)),
    ).length;
    const powerLine = arms.length >= 2 ? (sizeLines(tasks.length, LEVEL)[0] ?? null) : null;
    return [
      `terms fixed in ${folder}: ${String(tasks.length)} tasks, ${String(sides.length)} sides, ${String(rollouts)} rollouts, primary ${MEASURE} at ${String(LEVEL)}${minGain === undefined ? "" : `, minGain ${String(minGain)} pts/task`}${confirm === true ? ", confirmation sealed" : ""}`,
      ...(powerLine === null ? [] : [`power: ${powerLine}`]),
      rate === null
        ? "price: this store has no record to price a rollout from"
        : `price: about ${(rate.usd * rollouts).toFixed(0)} dollars at ${rate.usd.toFixed(2)} a rollout, the mean of ${String(rate.records)} records here`,
      ...tasks.map((task) => `  ${task}`),
    ];
  });
}

function assertOptionalTermsFields(held: JsonObject, file: string): void {
  if (held.confirm !== undefined && !isBoolean(held.confirm)) {
    throw new Error(`${file}: confirm must be a boolean`);
  }
  if (held.condition !== undefined && (!isString(held.condition) || held.condition === "")) {
    throw new Error(`${file}: condition must be a non-empty string`);
  }
  if (held.cap !== undefined && (!isNumber(held.cap) || !Number.isSafeInteger(held.cap) || held.cap <= 0)) {
    throw new Error(`${file}: cap must be a positive integer`);
  }
  if (held.baseline !== undefined && (!isString(held.baseline) || held.baseline === "")) {
    throw new Error(`${file}: baseline must be a non-empty string`);
  }
  if (
    held.minGain !== undefined &&
    (!isNumber(held.minGain) || !Number.isFinite(held.minGain) || held.minGain < 0)
  ) {
    throw new Error(`${file}: minGain must be a non-negative number`);
  }
  if (
    held.sealedProfessions !== undefined &&
    (!Array.isArray(held.sealedProfessions) ||
      !held.sealedProfessions.every((item) => isString(item) && item !== ""))
  ) {
    throw new Error(`${file}: sealedProfessions must be an array of strings`);
  }
}

function termsIn(out: string, id: string, options?: { readonly allowHistorical?: boolean }): Terms {
  const folder = folderOf(out, id);
  const file = join(folder, "terms.json");
  if (lstatSync(file, { throwIfNoEntry: false }) === undefined) {
    throw new Error(`${file} is missing: run plan first`);
  }
  if (!isRegularFileNoSymlink(file)) {
    throw new Error(`${file}: symlinked or non-regular terms.json`);
  }
  const held = capturedJsonParse(readFileSync(file, "utf8"));
  if (!isRecord(held)) throw new Error(`${file} holds no terms`);
  const text = (key: string): string => {
    const value = held[key];
    if (!isString(value) || value === "") throw new Error(`${file} has no ${key}`);
    return value;
  };
  const strictList = (key: string): string[] => {
    const value = held[key];
    if (!Array.isArray(value) || !value.every((item): item is string => isString(item) && item !== "")) {
      throw new Error(`${file}: ${key} must be an array of non-empty strings`);
    }
    return [...value];
  };
  const { level } = held;
  if (!isNumber(level) || !Number.isFinite(level) || level <= 0 || level >= 1) {
    throw new Error(`${file} has no valid level`);
  }
  assertOptionalTermsFields(held, file);
  const optionalHashMap = (key: string): Readonly<Record<string, string>> | undefined => {
    const value = held[key];
    if (value === undefined) return undefined;
    if (
      !isRecord(value) ||
      !Object.values(value).every((v) => isString(v) && CANONICAL_HARNESS_DIGEST.test(v))
    ) {
      throw new Error(`${file}: ${key} must be an object of 64-hex SHA-256 digests`);
    }
    return Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => isString(e[1])));
  };
  const rubricHashes = optionalHashMap("rubricHashes");
  const inputHashes = optionalHashMap("inputHashes");
  const judgeHash = held.judgeHash;
  if (judgeHash !== undefined && (!isString(judgeHash) || !CANONICAL_HARNESS_DIGEST.test(judgeHash))) {
    throw new Error(`${file}: judgeHash must be a 64-hex SHA-256 digest`);
  }
  const legacyArmDigests = optionalHashMap("armDigests");
  const armDigestsHash = held.armDigestsHash;
  if (
    armDigestsHash !== undefined &&
    (!isString(armDigestsHash) || !CANONICAL_HARNESS_DIGEST.test(armDigestsHash))
  ) {
    throw new Error(`${file}: armDigestsHash must be a 64-hex SHA-256 digest`);
  }
  if (legacyArmDigests !== undefined && armDigestsHash !== undefined) {
    throw new Error(`${file}: cannot declare both armDigests and armDigestsHash`);
  }
  const keyHash = held.keyHash;
  if (keyHash !== undefined && (!isString(keyHash) || !CANONICAL_HARNESS_DIGEST.test(keyHash))) {
    throw new Error(`${file}: keyHash must be a 64-hex SHA-256 digest`);
  }
  const tasks = strictList("tasks");
  const sides = strictList("sides");
  const burned = strictList("burned");
  if (new Set(tasks).size !== tasks.length) throw new Error(`${file}: duplicate tasks`);
  if (new Set(sides).size !== sides.length) throw new Error(`${file}: duplicate sides`);
  const parsedId = text("id");
  if (parsedId !== id) throw new Error(`${file}: id '${parsedId}' disagrees with '${id}'`);
  const terms: Terms = {
    id: parsedId,
    salt: text("salt"),
    tasks,
    sides,
    burned,
    primary: text("primary"),
    level,
    prediction: text("prediction"),
    ...keyIfDefined("baseline", isString(held.baseline) ? held.baseline : undefined),
    ...keyIfDefined("minGain", isNumber(held.minGain) ? held.minGain : undefined),
    ...keyIfDefined("confirm", held.confirm === true ? true : undefined),
    ...keyIfDefined("condition", isString(held.condition) ? held.condition : undefined),
    ...keyIfDefined("cap", isNumber(held.cap) ? held.cap : undefined),
    ...keyIfDefined(
      "sealedProfessions",
      Array.isArray(held.sealedProfessions) ? held.sealedProfessions.filter(isString) : undefined,
    ),
    ...keyIfDefined("rubricHashes", rubricHashes),
    ...keyIfDefined("inputHashes", inputHashes),
    ...keyIfDefined("judgeHash", isString(judgeHash) ? judgeHash : undefined),
    ...keyIfDefined("armDigests", legacyArmDigests),
    ...keyIfDefined("armDigestsHash", isString(armDigestsHash) ? armDigestsHash : undefined),
    ...keyIfDefined("keyHash", isString(keyHash) ? keyHash : undefined),
  };
  const shaFile = join(folder, "terms.sha256");
  if (lstatSync(shaFile, { throwIfNoEntry: false }) === undefined) {
    if (options?.allowHistorical === true && isHistoricalTermsShape(held, folder)) return terms;
    throw new Error(`${file}: missing terms commitment digest ${shaFile}`);
  }
  if (!isRegularFileNoSymlink(shaFile)) {
    throw new Error(`${shaFile}: symlinked or non-regular terms commitment digest`);
  }
  if (readFileSync(shaFile, "utf8").trim() !== hashJsonValue(held)) {
    throw new Error(`${file}: terms digest disagrees with ${shaFile}`);
  }
  return terms;
}

function blindIn(out: string, id: string, terms: Terms): BlindData {
  const file = join(folderOf(out, id), "blind.json");
  const hasFile = lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  if (terms.keyHash === undefined) {
    if (hasFile) {
      throw new Error(`comparison ${id}: unexpected blind.json without terms.keyHash`);
    }
    return { salt: terms.salt, baseline: terms.baseline };
  }
  if (!hasFile) {
    throw new Error(`comparison ${id}: missing ${file} required by terms.keyHash`);
  }
  if (!isRegularFileNoSymlink(file)) {
    throw new Error(`${file}: symlinked or non-regular blind.json`);
  }
  const raw = capturedJsonParse(readFileSync(file, "utf8"));
  const parseOptDigestMap = (val: unknown): Readonly<Record<string, string>> | undefined => {
    if (val === undefined) return undefined;
    if (!isRecord(val) || !Object.values(val).every((v) => isString(v) && CANONICAL_HARNESS_DIGEST.test(v))) {
      throw new Error(`${file}: invalid digest map in blind commitment payload`);
    }
    return Object.fromEntries(Object.entries(val).filter((e): e is [string, string] => isString(e[1])));
  };
  if (
    !isRecord(raw) ||
    !isString(raw.salt) ||
    raw.salt === "" ||
    !isString(raw.nonce) ||
    raw.nonce === "" ||
    (raw.baseline !== undefined && (!isString(raw.baseline) || raw.baseline === "")) ||
    (raw.tagSecret !== undefined && raw.tagSecret !== "nonce")
  ) {
    throw new Error(`${file}: invalid blind commitment payload`);
  }
  return {
    salt: raw.salt,
    nonce: raw.nonce,
    ...(raw.tagSecret === "nonce" ? { tagSecret: "nonce" as const } : {}),
    baseline: isString(raw.baseline) ? raw.baseline : undefined,
    portableDigests: parseOptDigestMap(raw.portableDigests),
    answerKeysHashes: parseOptDigestMap(raw.answerKeysHashes),
  };
}

function armDigestsIn(
  out: string,
  id: string,
  terms: Terms,
  nonce: string | undefined,
): Readonly<Record<string, string>> | undefined {
  if (terms.armDigests !== undefined) return terms.armDigests;
  const file = join(folderOf(out, id), "arm-digests.json");
  const hasFile = lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  if (terms.armDigestsHash === undefined) {
    if (hasFile) {
      throw new Error(`comparison ${id}: unexpected arm-digests.json without terms.armDigestsHash`);
    }
    return undefined;
  }
  if (!hasFile) {
    throw new Error(`comparison ${id}: missing ${file} required by terms.armDigestsHash`);
  }
  if (!isRegularFileNoSymlink(file)) {
    throw new Error(`${file}: symlinked or non-regular arm-digests.json`);
  }
  const raw = capturedJsonParse(readFileSync(file, "utf8"));
  const tags = new Set(terms.sides.map(armTag));
  if (
    !isRecord(raw) ||
    !Object.entries(raw).every(([k, v]) => tags.has(k) && isString(v) && CANONICAL_HARNESS_DIGEST.test(v))
  ) {
    throw new Error(`${file}: must map registered side tags to 64-hex digests`);
  }
  const map = Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => isString(e[1])));
  const expectedHash = nonce === undefined ? hashJsonValue(map) : hashJsonValue({ digests: map, nonce });
  if (expectedHash !== terms.armDigestsHash) {
    throw new Error(`${file}: digest disagrees with committed terms.armDigestsHash`);
  }
  return map;
}

function baselineTagOf(
  terms: Terms,
  arms: ReadonlyMap<string, string>,
  blind: BlindData,
): string | undefined {
  const baseline = blind.baseline ?? terms.baseline;
  if (baseline === undefined) return undefined;
  if (arms.has(baseline)) return baseline;
  for (const [tag, arm] of arms) {
    if (arm === baseline) return tag;
  }
  return undefined;
}

function armsIn(out: string, id: string): Map<string, string> {
  const file = join(folderOf(out, id), "key.json");
  if (!isRegularFileNoSymlink(file)) {
    throw new Error(`${file}: missing, symlinked, or non-regular key.json`);
  }
  const key = capturedJsonParse(readFileSync(file, "utf8"));
  return new Map(
    Object.entries(isRecord(key) ? key : {}).flatMap(([tag, arm]) =>
      isString(arm) ? [[tag, arm] as const] : [],
    ),
  );
}

function verifyArmsKey(terms: Terms, arms: ReadonlyMap<string, string>, blind: BlindData): void {
  const tags = new Set(terms.sides.map(armTag));
  if (arms.size !== tags.size) {
    throw new Error(`comparison ${terms.id}: key.json arm count disagrees with terms.sides`);
  }
  if (terms.keyHash !== undefined) {
    const expectedKeyHash = hashJsonValue({
      key: Object.fromEntries(arms),
      salt: blind.salt,
      nonce: blind.nonce ?? "",
      ...keyIfDefined("tagSecret", blind.tagSecret),
      ...keyIfDefined("baseline", blind.baseline),
      ...keyIfDefined("portableDigests", blind.portableDigests),
      ...keyIfDefined("answerKeysHashes", blind.answerKeysHashes),
    });
    if (expectedKeyHash !== terms.keyHash) {
      throw new Error(
        `comparison ${terms.id}: key.json or blind.json disagrees with committed terms.keyHash`,
      );
    }
  }
  const counts = new Map<string, number>();
  for (const side of terms.sides) {
    const tag = armTag(side);
    counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  const tagSecret = blind.tagSecret === "nonce" ? (blind.nonce ?? blind.salt) : blind.salt;
  for (const tag of tags) {
    const arm = arms.get(tag);
    if (arm === undefined) throw new Error(`comparison ${terms.id}: key.json missing side tag ${tag}`);
    const expectedTag = `x${sha256(`${tagSecret}\n${arm}`).slice(0, 6)}`;
    if (expectedTag !== tag) {
      throw new Error(
        terms.confirm === true
          ? `comparison ${terms.id}: blinded key.json tag disagrees with salted commitment`
          : `comparison ${terms.id}: key.json tag '${tag}' disagrees with salted hash '${expectedTag}' for '${arm}'`,
      );
    }
  }
  if (terms.confirm === true) {
    if (tags.size !== 2) {
      throw new Error(
        `comparison ${terms.id}: confirmation requires exactly 2 arms; got ${String(tags.size)}`,
      );
    }
    const repeatCounts = [...new Set(counts.values())];
    if (repeatCounts.length !== 1 || (repeatCounts[0] ?? 0) < 2) {
      throw new Error(`comparison ${terms.id}: confirmation requires equal repeat count >= 2 per arm`);
    }
    const repeats = repeatCounts[0] ?? 0;
    for (const tag of tags) {
      for (let r = 1; r <= repeats; r += 1) {
        if (!terms.sides.includes(`${tag}r${String(r)}`)) {
          throw new Error(`comparison ${terms.id}: confirmation missing repeat side ${tag}r${String(r)}`);
        }
      }
    }
    const armValues = [...arms.values()];
    const pairedTasks = terms.tasks.filter((task) => armValues.every((arm) => owes(arm, task)));
    if (pairedTasks.length < minUnanimousTasks(terms.level)) {
      throw new Error(
        `comparison ${terms.id}: confirmation has fewer paired tasks than required at level ${String(terms.level)}`,
      );
    }
    if (terms.minGain === undefined || terms.minGain <= 0) {
      throw new Error(`comparison ${terms.id}: confirmation requires positive minGain`);
    }
    if ((blind.baseline ?? terms.baseline) === undefined || baselineTagOf(terms, arms, blind) === undefined) {
      throw new Error(`comparison ${terms.id}: confirmation baseline is not among registered arms`);
    }
  }
}

function pooled(sidesA: readonly Map<string, Graded>[], sidesB: readonly Map<string, Graded>[]) {
  const every = [...sidesA, ...sidesB];
  const mean = (sides: readonly Map<string, Graded>[], task: string): number =>
    sides.reduce((sum, side) => sum + (side.get(task)?.points ?? 0), 0) / sides.length;
  const tasks = [...(every[0]?.keys() ?? [])].filter((task) => every.every((side) => side.has(task)));
  return tasks.map((task) => mean(sidesA, task) - mean(sidesB, task));
}

const treePrefixOf = (arm: string | undefined): string | undefined =>
  [PI_TREE, "tree:"].find((prefix) => arm?.startsWith(prefix) === true);

function treePathOf(arm: string | undefined): string | undefined {
  const prefix = treePrefixOf(arm);
  return prefix === undefined || arm === undefined ? undefined : resolve(arm.slice(prefix.length));
}

function gainNote(
  diffs: readonly number[],
  label: { readonly a: string; readonly b: string },
  minGain: number | undefined,
  direction: "signed" | "magnitude",
): string {
  if (diffs.length === 0) return "";
  const meanDelta = diffs.reduce((sum, diff) => sum + diff, 0) / diffs.length;
  const check =
    minGain === undefined
      ? ""
      : direction === "signed"
        ? ` (${meanDelta >= minGain ? "meets" : "below"} minGain ${String(minGain)})`
        : ` (|mean delta| ${Math.abs(meanDelta) >= minGain ? ">=" : "<"} minGain ${String(minGain)}; direction needs --unblind)`;
  return `; mean delta (${label.a} - ${label.b}) ${meanDelta.toFixed(2)} pts/task${check}`;
}

function assertCommittedJudgeMeta(args: {
  readonly dataset: string;
  readonly side: string;
  readonly task: string;
  readonly summary: JsonObject;
  readonly lock: ArmConditionLock;
  readonly expectedEffort: string;
  readonly lockedRubric: string;
  readonly requireCommitted: boolean;
  readonly blindErrors?: boolean | undefined;
}): void {
  const { dataset, side, task, summary, lock, expectedEffort, lockedRubric, requireCommitted, blindErrors } =
    args;
  const [prof = "", taskName = ""] = task.split("/");
  const storeRoot = dirname(dataset);
  const evalParts = ["dataset", prof, taskName, "eval_result", `eval_${side}__${keyOf(task)}`];
  const evalDir = join(dataset, task, "eval_result", `eval_${side}__${keyOf(task)}`);
  const metaFile = join(evalDir, "judge-meta.json");
  if (!isValidTaskId(task) || !isContainedRealDir(storeRoot, evalParts)) {
    throw new Error(`${side}/${task}: eval directory is missing, symlinked, or outside store`);
  }
  const detailFile = resolveJudgeDetailsFile(evalDir, true);
  if (detailFile === AMBIGUOUS_JUDGE_DETAILS) {
    throw new Error(
      blindErrors === true
        ? `${side}/${task}: competing or symlinked judge detail files`
        : `${side}/${task}: competing or symlinked judge detail files in ${evalDir}`,
    );
  }
  if (
    detailFile === null ||
    !isContainedRegularFile(storeRoot, [...evalParts, "judge-meta.json"]) ||
    !isContainedRegularFile(storeRoot, [...evalParts, basename(detailFile)])
  ) {
    throw new Error(`${side}/${task}: judge-meta.json or raw judge details is missing or symlinked`);
  }
  const meta = readJson(metaFile);
  const expectedLabel = `${side}__${keyOf(task)}`;
  if (requireCommitted && summary.label !== expectedLabel) {
    throw new Error(
      blindErrors === true
        ? `${side}/${task}: committed summary label disagrees with expected side`
        : `${side}/${task}: committed summary label '${isString(summary.label) ? summary.label : ""}' disagrees with '${expectedLabel}'`,
    );
  }
  const label = isString(summary.label) && summary.label !== "" ? summary.label : expectedLabel;
  const outputDir = join(dataset, task, "model_output", label);
  const outputOk =
    isRecord(meta) &&
    summaryOutputMatchesMeta(summary, meta, outputDir, requireCommitted, {
      storeRoot,
      relParts: ["dataset", prof, taskName, "model_output", label],
    });
  const metaJudgeOk =
    isRecord(meta) &&
    (isString(lock.judgeHash)
      ? isString(meta.judgeHash) && meta.judgeHash === lock.judgeHash
      : meta.judgeHash === undefined);
  if (
    !isRecord(meta) ||
    !isString(meta.detailsDigest) ||
    sha256OfFile(detailFile) !== meta.detailsDigest ||
    meta.cap !== lock.cap ||
    meta.effort !== expectedEffort ||
    !isString(meta.rubricHash) ||
    meta.rubricHash !== lockedRubric ||
    !metaJudgeOk ||
    !metaUsdMatches(summary, meta) ||
    !metaPeekedMatches(summary, meta, requireCommitted) ||
    !metaCutMatches(summary, meta, requireCommitted) ||
    !recordedSpendMatchesSummary({
      store: storeRoot,
      arm: side,
      task,
      label,
      raw: summary,
      modern: requireCommitted,
    }) ||
    !outputOk
  ) {
    throw new Error(
      `${side}/${task}: judge-meta digest, effort, cap, deliverable, or rubric binding mismatches`,
    );
  }
}

function assertCommittedTaskGrade(
  dataset: string,
  side: string,
  task: string,
  grade: Graded,
  context: {
    readonly lock: ArmConditionLock;
    readonly expectedEffort: string;
    readonly judgedFile: string;
    readonly fileName: string;
    readonly requireCommitted: boolean;
    readonly blindErrors?: boolean | undefined;
  },
): void {
  const { lock, expectedEffort, judgedFile, fileName, requireCommitted, blindErrors } = context;
  const summary = parseJudgedTaskRecord(judgedFile, fileName, side);
  if (conditionOf(summary) !== lock.condition) {
    throw new Error(
      `${side}/${task}: committed judged condition '${conditionOf(summary)}' disagrees with lock '${lock.condition}'`,
    );
  }
  const seenHarness = isString(summary.harness) ? summary.harness : "";
  if (seenHarness !== lock.harness) {
    throw new Error(
      blindErrors === true
        ? `${side}/${task}: committed judged harness disagrees with lock`
        : `${side}/${task}: committed judged harness '${seenHarness || "none"}' disagrees with lock '${lock.harness || "none"}'`,
    );
  }
  const expectedPortable = lock.portableHarness ?? lock.harness;
  const seenPortable = isString(summary.portableHarness) ? summary.portableHarness : seenHarness;
  if (seenPortable !== expectedPortable) {
    throw new Error(
      blindErrors === true
        ? `${side}/${task}: committed judged portableHarness disagrees with lock`
        : `${side}/${task}: committed judged portableHarness disagrees with lock '${expectedPortable.slice(0, 8)}'`,
    );
  }
  const terminalUndelivered = isVerifiedTerminalUndelivered(summary);
  if (
    summary.delivered !== true &&
    !terminalUndelivered &&
    (requireCommitted || summary.runtime === "pi-durable")
  ) {
    throw new Error(`${side}/${task}: committed judged record is undelivered`);
  }
  if (requireCommitted) {
    if (!Array.isArray(summary.peeked) || summary.peeked.length > 0) {
      throw new Error(`${side}/${task}: committed judged record has missing or non-empty peeked evidence`);
    }
  } else if (Array.isArray(summary.peeked) && summary.peeked.length > 0) {
    throw new Error(`${side}/${task}: committed judged record reported peeking`);
  }
  if (summary.points !== grade.points || summary.total !== grade.most) {
    if (blindErrors === true) {
      throw new Error(`${side}/${task}: committed judged summary disagrees with raw judge details`);
    }
    const sumPts = isNumber(summary.points) ? String(summary.points) : "?";
    const sumTot = isNumber(summary.total) ? String(summary.total) : "?";
    throw new Error(
      `${side}/${task}: committed judged summary (${sumPts}/${sumTot}) disagrees with raw judge details (${String(grade.points)}/${String(grade.most)})`,
    );
  }
  const rawCriteriaPassed = grade.rubrics.reduce((sum, rubric) => sum + rubric.passed, 0);
  const rawCriteriaTotal = grade.rubrics.reduce((sum, rubric) => sum + rubric.criteria, 0);
  if (
    (summary.criteriaPassed !== undefined && summary.criteriaPassed !== rawCriteriaPassed) ||
    (summary.criteriaTotal !== undefined && summary.criteriaTotal !== rawCriteriaTotal)
  ) {
    throw new Error(`${side}/${task}: committed judged criteria counts disagree with raw judge details`);
  }
  const lockedRubric = lock.rubrics?.[task];
  if (
    lockedRubric === undefined ||
    (requireCommitted && (!isString(summary.rubricHash) || summary.rubricHash !== lockedRubric)) ||
    (isString(summary.rubricHash) && summary.rubricHash !== lockedRubric)
  ) {
    throw new Error(`${side}/${task}: committed summary rubricHash is missing or disagrees with lock`);
  }
  assertCommittedJudgeMeta({
    dataset,
    side,
    task,
    summary,
    lock,
    expectedEffort,
    lockedRubric,
    requireCommitted,
    blindErrors,
  });
}

function hasAnyModernJudgeMeta(dataset: string, side: string, tasks: Iterable<string>): boolean {
  for (const task of tasks) {
    if (!isValidTaskId(task)) continue;
    const metaFile = join(dataset, task, "eval_result", `eval_${side}__${keyOf(task)}`, "judge-meta.json");
    if (lstatSync(metaFile, { throwIfNoEntry: false }) !== undefined) return true;
  }
  return false;
}

function isPureLegacyJudgedDir(
  dataset: string,
  side: string,
  judgedDir: string,
  raw: ReadonlyMap<string, Graded>,
): boolean {
  const files = readdirSync(judgedDir).filter((name) => name.endsWith(".json"));
  for (const fileName of files) {
    const summary = parseJudgedTaskRecord(join(judgedDir, fileName), fileName, side);
    if (summary.rubricHash !== undefined) return false;
    if (Array.isArray(summary.peeked) && summary.peeked.length > 0) {
      throw new Error(`${side}/${fileName}: historical judged record reported peeking`);
    }
    const task = isString(summary.task)
      ? summary.task
      : fileName.slice(0, -".json".length).replace("__", "/");
    const rawGrade = raw.get(task);
    if (rawGrade !== undefined && (summary.points !== rawGrade.points || summary.total !== rawGrade.most)) {
      const sumPts = isNumber(summary.points) ? String(summary.points) : "?";
      const sumTot = isNumber(summary.total) ? String(summary.total) : "?";
      throw new Error(
        `${side}/${task}: historical judged summary (${sumPts}/${sumTot}) disagrees with raw judge details (${String(rawGrade.points)}/${String(rawGrade.most)})`,
      );
    }
    const metaFile = join(dataset, task, "eval_result", `eval_${side}__${keyOf(task)}`, "judge-meta.json");
    if (existsSync(metaFile)) return false;
  }
  return true;
}

function verifiedSideGrades(
  out: string,
  dataset: string,
  side: string,
  raw: Map<string, Graded>,
  options: { readonly requireCommitted: boolean; readonly blindErrors?: boolean | undefined },
): { readonly grades: Map<string, Graded>; readonly lock: ArmConditionLock | null } {
  const { requireCommitted, blindErrors } = options;
  const lockFile = conditionLockPathOf(out, side);
  const judgedDir = join(out, "judged", side);
  const hasLock = lstatSync(lockFile, { throwIfNoEntry: false }) !== undefined;
  const hasJudged = lstatSync(judgedDir, { throwIfNoEntry: false }) !== undefined;
  if (hasJudged && !isContainedRealDir(out, ["judged", side])) {
    throw new Error(`${side}: judged directory is symlinked or escapes store`);
  }
  const hasModernMeta = hasAnyModernJudgeMeta(dataset, side, raw.keys());
  if (
    !requireCommitted &&
    !hasLock &&
    !hasModernMeta &&
    (!hasJudged || isPureLegacyJudgedDir(dataset, side, judgedDir, raw))
  ) {
    return { grades: raw, lock: null };
  }
  const lock = readConditionLock(lockFile);
  if (lock === null) {
    if (hasJudged || hasModernMeta) {
      throw new Error(`${side}: judged records exist without condition lock ${lockFile}`);
    }
    return { grades: new Map(), lock: null };
  }
  if (lock.arm !== side) {
    throw new Error(`${lockFile}: condition lock arm '${lock.arm}' disagrees with side '${side}'`);
  }
  const expectedEffort = judgeEffortOfCondition(lock.condition);
  const accepted = new Map<string, Graded>();
  for (const [task, grade] of raw) {
    const fileName = `${keyOf(task)}.json`;
    const judgedFile = join(judgedDir, fileName);
    if (lstatSync(judgedFile, { throwIfNoEntry: false }) === undefined) continue;
    if (!isContainedRegularFile(out, ["judged", side, fileName])) {
      throw new Error(`${side}/${task}: judged summary is symlinked or escapes store`);
    }
    assertCommittedTaskGrade(dataset, side, task, grade, {
      lock,
      expectedEffort,
      judgedFile,
      fileName,
      requireCommitted,
      blindErrors,
    });
    accepted.set(task, grade);
  }
  return { grades: accepted, lock };
}

function assertNativeArmSpecLock(
  lock: ArmConditionLock,
  armSpec: string,
  meta: {
    readonly sideLabel: string;
    readonly reveal: boolean;
    readonly pinnedDigest: string | undefined;
    readonly terms: Terms;
    readonly arms: ReadonlyMap<string, string>;
    readonly blind: BlindData;
    readonly tag: string;
  },
): void {
  const { sideLabel, reveal, pinnedDigest, terms, arms, blind, tag } = meta;
  if (!CANONICAL_HARNESS_DIGEST.test(lock.harness)) {
    throw new Error(`comparison side ${sideLabel} lacks a valid 64-hex harness digest`);
  }
  if ((armSpec === "pi:base" || armSpec === "pi:starter") && lock.harness !== BARE_HARNESS_DIGEST) {
    throw new Error(
      reveal
        ? `comparison side ${sideLabel} did not run bare harness`
        : `comparison side ${sideLabel} harness disagrees with registered commitment`,
    );
  }
  const atIdx = armSpec.lastIndexOf("@");
  const explicitDigest = atIdx === -1 ? "" : armSpec.slice(atIdx + 1);
  if (explicitDigest === "starter" && lock.harness !== BARE_HARNESS_DIGEST) {
    throw new Error(
      reveal
        ? `comparison side ${sideLabel} did not run bare starter harness`
        : `comparison side ${sideLabel} harness disagrees with registered commitment`,
    );
  }
  if (CANONICAL_HARNESS_DIGEST.test(explicitDigest) && lock.harness !== explicitDigest) {
    throw new Error(
      reveal
        ? `comparison side ${sideLabel} ran harness ${lock.harness.slice(0, 8)}, not registered ${explicitDigest.slice(0, 8)}`
        : `comparison side ${sideLabel} harness disagrees with registered commitment`,
    );
  }
  if (armSpec.startsWith(PI_TREE) && pinnedDigest === undefined) {
    const treeMetaPath = join(resolve(armSpec.slice(PI_TREE.length)), "export.json");
    const treeMeta = existsSync(treeMetaPath) ? readJson(treeMetaPath) : null;
    if (!isRecord(treeMeta)) {
      throw new Error(`comparison side ${sideLabel} is missing readable export.json`);
    }
    const derivedFrom = asString(treeMeta.derivedFrom);
    const declaredTreeHarness = asString(treeMeta.harness);
    if (derivedFrom !== null) {
      if (!CANONICAL_HARNESS_DIGEST.test(derivedFrom) || lock.harness === derivedFrom) {
        throw new Error(`comparison side ${sideLabel} has invalid derived harness identity`);
      }
    } else if (declaredTreeHarness === null || lock.harness !== declaredTreeHarness) {
      throw new Error(
        reveal
          ? `comparison side ${sideLabel} ran harness ${lock.harness.slice(0, 8)}, not exported ${(declaredTreeHarness ?? "none").slice(0, 8)}`
          : `comparison side ${sideLabel} harness disagrees with exported metadata`,
      );
    }
  }
  const bTag = baselineTagOf(terms, arms, blind);
  const baseArm = bTag === undefined ? undefined : arms.get(bTag);
  if (
    terms.confirm === true &&
    (baseArm === "pi:base" || baseArm === "pi:starter") &&
    tag !== bTag &&
    lock.harness === BARE_HARNESS_DIGEST
  ) {
    throw new Error(
      reveal
        ? `comparison candidate side ${sideLabel} claimed bare harness digest`
        : `comparison side ${sideLabel} harness disagrees with registered confirmation contrast`,
    );
  }
}

function assertLockMatchesArmSpec(
  lock: ArmConditionLock,
  armSpec: string,
  context: {
    readonly terms: Terms;
    readonly arms: ReadonlyMap<string, string>;
    readonly blind: BlindData;
    readonly armDigests?: Readonly<Record<string, string>> | undefined;
    readonly unblind?: boolean | undefined;
    readonly blindErrors?: boolean | undefined;
  },
): void {
  const { terms, arms, blind, armDigests, blindErrors } = context;
  const reveal = blindErrors === true ? false : (context.unblind ?? terms.confirm !== true);
  const sideLabel = reveal ? `${lock.arm} (${armSpec})` : lock.arm;
  const expectsNative = armSpec.startsWith("pi:");
  if (expectsNative !== isNativeRuntime(lock.condition)) {
    throw new Error(`comparison side ${sideLabel} ran under mismatched runtime '${lock.condition}'`);
  }
  const tag = armTag(lock.arm);
  const pinnedDigest = armDigests?.[tag];
  if (pinnedDigest !== undefined && lock.harness !== pinnedDigest) {
    throw new Error(
      reveal
        ? `comparison side ${sideLabel} ran harness ${lock.harness.slice(0, 8)}, not registered ${pinnedDigest.slice(0, 8)}`
        : `comparison side ${sideLabel} harness disagrees with registered commitment`,
    );
  }
  const pinnedPortable = blind.portableDigests?.[tag];
  if (pinnedPortable !== undefined && lock.portableHarness !== pinnedPortable) {
    throw new Error(
      reveal
        ? `comparison side ${sideLabel} ran portable harness ${(lock.portableHarness ?? "none").slice(0, 8)}, not registered ${pinnedPortable.slice(0, 8)}`
        : `comparison side ${sideLabel} portable harness disagrees with registered commitment`,
    );
  }
  if (terms.condition !== undefined && lock.condition !== terms.condition) {
    throw new Error(
      `comparison side ${sideLabel} ran under '${lock.condition}', not registered '${terms.condition}'`,
    );
  }
  if (terms.cap !== undefined && lock.cap !== terms.cap) {
    throw new Error(
      `comparison side ${sideLabel} ran under cap ${String(lock.cap)}, not registered ${String(terms.cap)}`,
    );
  }
  if (terms.confirm === true && pinnedDigest === undefined) {
    throw new Error(`comparison side ${sideLabel} lacks a committed digest in arm-digests.json`);
  }
  if (!expectsNative) return;
  assertNativeArmSpecLock(lock, armSpec, { sideLabel, reveal, pinnedDigest, terms, arms, blind, tag });
}

function assertLockTasksConsistent(
  lock: ArmConditionLock,
  tasks: readonly string[],
  graded: ReadonlyMap<string, Map<string, Graded>>,
  state: {
    readonly rubricByTask: Map<string, string>;
    readonly inputByTask: Map<string, string | null>;
    readonly anyInputs: boolean;
  },
): void {
  const { rubricByTask, inputByTask, anyInputs } = state;
  for (const task of tasks) {
    const seenRubric = lock.rubrics?.[task];
    if (seenRubric !== undefined) {
      const wantRubric = rubricByTask.get(task);
      if (wantRubric !== undefined && wantRubric !== seenRubric) {
        throw new Error(`comparison sides disagree on rubrics for ${task}`);
      }
      rubricByTask.set(task, seenRubric);
    }
    const coversTask = graded.get(lock.arm)?.has(task) === true || lock.rubrics?.[task] !== undefined;
    if (!coversTask || !anyInputs) continue;
    const seenInput = lock.inputs?.[task] ?? null;
    if (seenInput === null) {
      throw new Error(`comparison side ${lock.arm} is missing task input hash for ${task}`);
    }
    const wantInput = inputByTask.get(task);
    if (wantInput !== undefined && wantInput !== seenInput) {
      throw new Error(`comparison sides disagree on task inputs for ${task}`);
    }
    inputByTask.set(task, seenInput);
  }
}

function assertComparisonLocksConsistent(
  locks: readonly ArmConditionLock[],
  graded: ReadonlyMap<string, Map<string, Graded>>,
  context: {
    readonly terms: Terms;
    readonly arms: ReadonlyMap<string, string>;
    readonly blind: BlindData;
    readonly armDigests?: Readonly<Record<string, string>> | undefined;
    readonly unblind?: boolean | undefined;
    readonly blindErrors?: boolean | undefined;
  },
): void {
  const { terms, arms, blind, armDigests, unblind, blindErrors } = context;
  const [first, ...rest] = locks;
  if (first !== undefined) {
    const harnessByTag = new Map<string, string>();
    const portableByTag = new Map<string, string>();
    const rubricByTask = new Map<string, string>(Object.entries(terms.rubricHashes ?? {}));
    const inputByTask = new Map<string, string | null>(Object.entries(terms.inputHashes ?? {}));
    const anyInputs = locks.some((lock) => Object.keys(lock.inputs ?? {}).length > 0) || inputByTask.size > 0;
    const expectedSideSet = new Set(terms.sides);
    const requirePeer =
      terms.confirm === true &&
      terms.sides.length > 1 &&
      (terms.keyHash !== undefined ||
        terms.armDigestsHash !== undefined ||
        terms.rubricHashes !== undefined ||
        terms.inputHashes !== undefined ||
        terms.judgeHash !== undefined);
    for (const lock of locks) {
      if (requirePeer && (lock.peer === undefined || lock.peer === "")) {
        throw new Error(`comparison side ${lock.arm} is missing required peer lock`);
      }
      if (lock.peer !== undefined && lock.peer !== "") {
        const members = new Set([lock.arm, ...lock.peer.split(",").map((s) => s.trim())]);
        if (members.size !== expectedSideSet.size || [...members].some((m) => !expectedSideSet.has(m))) {
          throw new Error(`comparison side ${lock.arm} peer lock disagrees with registered comparison sides`);
        }
      }
      if (terms.judgeHash !== undefined && lock.judgeHash !== terms.judgeHash) {
        throw new Error(`comparison side ${lock.arm} judge evaluator disagrees with registered judgeHash`);
      }
      const tag = armTag(lock.arm);
      const priorHarness = harnessByTag.get(tag);
      if (priorHarness !== undefined && priorHarness !== lock.harness) {
        throw new Error(`comparison repeats for arm ${tag} used different harnesses`);
      }
      harnessByTag.set(tag, lock.harness);
      const curPortable = lock.portableHarness ?? lock.harness;
      if (portableByTag.has(tag) && portableByTag.get(tag) !== curPortable) {
        throw new Error(`comparison repeats for arm ${tag} used different portable harnesses`);
      }
      portableByTag.set(tag, curPortable);
      const armSpec = arms.get(tag);
      if (armSpec !== undefined) {
        assertLockMatchesArmSpec(lock, armSpec, { terms, arms, blind, armDigests, unblind, blindErrors });
      }
      assertLockTasksConsistent(lock, terms.tasks, graded, { rubricByTask, inputByTask, anyInputs });
    }
    if (
      terms.confirm === true &&
      harnessByTag.size >= 2 &&
      new Set(harnessByTag.values()).size < harnessByTag.size
    ) {
      throw new Error("confirmation comparison sides ran identical harness digests");
    }
    if (
      terms.confirm === true &&
      portableByTag.size >= 2 &&
      new Set(portableByTag.values()).size < portableByTag.size
    ) {
      throw new Error("confirmation comparison sides ran identical effective portable harness digests");
    }
    for (const other of rest) {
      if (other.condition !== first.condition || other.cap !== first.cap) {
        throw new Error(
          `comparison sides ${first.arm} and ${other.arm} disagree on condition or cap (${first.condition} vs ${other.condition})`,
        );
      }
      if ((other.scorerCommit ?? null) !== (first.scorerCommit ?? null)) {
        throw new Error(
          `comparison sides ${first.arm} and ${other.arm} used different scorer revisions (${first.scorerCommit ?? "none"} vs ${other.scorerCommit ?? "none"})`,
        );
      }
      if ((other.judgeHash ?? null) !== (first.judgeHash ?? null)) {
        throw new Error(`comparison sides ${first.arm} and ${other.arm} used different judge evaluators`);
      }
    }
  }
  const maxByTask = new Map<string, number>();
  for (const [side, grades] of graded) {
    for (const [task, grade] of grades) {
      const seen = maxByTask.get(task);
      if (seen !== undefined && seen !== grade.most) {
        throw new Error(
          blindErrors === true
            ? `comparison side ${side} scored ${task} on a disagreeing rubric scale`
            : `comparison side ${side} scored ${task} out of ${String(grade.most)}, disagreeing with ${String(seen)}`,
        );
      }
      maxByTask.set(task, grade.most);
    }
  }
}

export function readLines(out: string, id: string, { unblind }: { readonly unblind: boolean }): string[] {
  const terms = termsIn(out, id, { allowHistorical: true });
  if (terms.confirm === true && !existsSync(join(folderOf(out, id), "terms.sha256"))) {
    throw new Error(
      `${join(folderOf(out, id), "terms.json")}: missing terms commitment digest ${join(folderOf(out, id), "terms.sha256")}`,
    );
  }
  const arms = armsIn(out, id);
  const blind = blindIn(out, id, terms);
  verifyArmsKey(terms, arms, blind);
  const armDigests = armDigestsIn(out, id, terms, blind.nonce);
  const anyMissingRollout =
    terms.confirm === true &&
    terms.sides.some((side) =>
      terms.tasks.some(
        (task) =>
          owes(arms.get(armTag(side)), task) && !existsSync(join(out, "judged", side, `${keyOf(task)}.json`)),
      ),
    );
  const confirmIncomplete =
    terms.confirm === true &&
    (anyMissingRollout ||
      (() => {
        const withheld = incompleteBlindConfirmSides(out);
        return terms.sides.some((side) => withheldConfirmationFor(withheld, side) !== undefined);
      })());
  if (terms.confirm === true && unblind && anyMissingRollout) {
    throw new Error(`comparison ${id}: cannot --unblind an incomplete confirmation`);
  }
  const blindErrors = terms.confirm === true && (!unblind || confirmIncomplete);
  const bTag = baselineTagOf(terms, arms, blind);
  const named = (tag: string): string => (unblind ? (arms.get(tag) ?? tag) : tag);
  const dataset = join(out, "dataset");
  const allowed = new Set(terms.tasks);
  const requireCommitted =
    terms.confirm === true ||
    terms.rubricHashes !== undefined ||
    terms.inputHashes !== undefined ||
    terms.armDigestsHash !== undefined ||
    terms.armDigests !== undefined;
  const sideLocks: ArmConditionLock[] = [];
  const graded = new Map(
    terms.sides.map((side) => {
      const tag = armTag(side);
      let raw: Map<string, Graded>;
      if (!blindErrors) {
        raw = armOf(dataset, side, treePathOf(arms.get(tag)), allowed, armDigests?.[tag]);
      } else {
        try {
          raw = armOf(dataset, side, treePathOf(arms.get(tag)), allowed, armDigests?.[tag]);
        } catch {
          throw new Error(`comparison ${id}: blinded confirmation raw grading could not be read`);
        }
      }
      const verified = verifiedSideGrades(out, dataset, side, raw, { requireCommitted, blindErrors });
      if (verified.lock !== null) sideLocks.push(verified.lock);
      return [side, verified.grades] as const;
    }),
  );
  assertComparisonLocksConsistent(sideLocks, graded, {
    terms,
    arms,
    blind,
    armDigests,
    unblind,
    blindErrors,
  });
  const tags = [...new Set(terms.sides.map(armTag))].toSorted();
  const of = (tag: string) => terms.sides.filter((side) => armTag(side) === tag);
  const grades = (sides: readonly string[]) => sides.flatMap((side) => graded.get(side) ?? []);
  const missing = terms.sides.flatMap((side) =>
    terms.tasks
      .filter((task) => owes(arms.get(armTag(side)), task) && graded.get(side)?.has(task) !== true)
      .map((task) => `${side} ${task}`),
  );
  const baselineLabel = !unblind
    ? undefined
    : bTag === undefined
      ? (blind.baseline ?? terms.baseline)
      : named(bTag);
  const lines = [
    `comparison ${id}: primary ${terms.primary} at ${String(terms.level)}, ${String(terms.tasks.length)} tasks${terms.minGain === undefined ? "" : `, minGain ${String(terms.minGain)} pts/task`}${baselineLabel === undefined ? "" : `, baseline ${baselineLabel}`}, prediction: ${terms.prediction}`,
    `not graded yet: ${missing.join(", ") || "none"}`,
  ];
  if (terms.confirm === true && (missing.length > 0 || confirmIncomplete)) {
    if (unblind) {
      throw new Error(
        `comparison ${id}: cannot --unblind a confirmation while ${String(missing.length)} rollout(s) remain ungraded or unverified`,
      );
    }
    lines.push(
      "",
      missing.length > 0
        ? `primary: withheld until all registered confirmation rollouts are graded (${String(missing.length)} missing)`
        : "primary: withheld until all registered confirmation rollouts and locks pass verification",
    );
    return lines;
  }
  for (const [index, rawA] of tags.entries()) {
    for (const rawB of tags.slice(index + 1)) {
      const swap = unblind && bTag !== undefined && rawA === bTag && rawB !== bTag;
      const [tagA, tagB] = swap ? [rawB, rawA] : [rawA, rawB];
      const label = { a: named(tagA), b: named(tagB) };
      const diffs = pooled(grades(of(tagA)), grades(of(tagB)));
      const note = gainNote(
        diffs,
        label,
        terms.minGain,
        unblind && bTag !== undefined && tagB === bTag ? "signed" : "magnitude",
      );
      lines.push("", `primary, each task's mean over its sides: ${bothWays(MEASURE, label, diffs)}${note}`);
    }
  }
  const blindDiagnostics = terms.confirm === true && !unblind;
  for (const tag of tags) {
    const [first, second] = of(tag);
    if (first === undefined || second === undefined) continue;
    const differences = pooled(grades([first]), grades([second]));
    lines.push(
      "",
      `A/A ${named(tag)}, one arm's two sides, where no gain can be: ${bothWays(MEASURE, { a: first, b: second }, differences)}`,
      ...levelLines({
        label: { a: first, b: second },
        a: graded.get(first) ?? new Map(),
        b: graded.get(second) ?? new Map(),
        salt: null,
        unseal: false,
        blind: blindDiagnostics,
      }),
    );
  }
  for (const [index, tagA] of tags.entries()) {
    for (const tagB of tags.slice(index + 1)) {
      for (const [at, sideA] of of(tagA).entries()) {
        const sideB = of(tagB)[at];
        if (sideB === undefined) continue;
        lines.push(
          "",
          ...levelLines({
            label: { a: `${named(tagA)} ${sideA}`, b: `${named(tagB)} ${sideB}` },
            a: graded.get(sideA) ?? new Map(),
            b: graded.get(sideB) ?? new Map(),
            salt: null,
            unseal: false,
            blind: blindDiagnostics,
          }),
        );
      }
    }
  }
  return lines;
}

export function splitRubrics(dataset: string, a: string, b: string): Map<string, number[]> {
  const [one, other] = [armOf(dataset, a), armOf(dataset, b)];
  const split = new Map<string, number[]>();
  for (const [task, graded] of one) {
    const rival = new Map((other.get(task)?.rubrics ?? []).map((rubric) => [rubric.index, rubric.score]));
    const differ = graded.rubrics
      .filter((rubric) => rival.has(rubric.index) && rival.get(rubric.index) !== rubric.score)
      .map((rubric) => rubric.index);
    if (differ.length > 0) split.set(task, differ);
  }
  return split;
}

const capName = (values: Options): string | undefined => {
  const cap = capOf(isString(values.cap) ? values.cap : undefined);
  return cap === undefined ? undefined : String(cap);
};
const againOf = (label: string, time: number, cap: string | undefined): string =>
  cap === undefined ? `${label}-j${String(time)}` : `${label}-c${cap}-j${String(time)}`;
const indexFile = (out: string, name: string, task: string): string =>
  join(out, "rejudged", name, `${keyOf(task)}.json`);

export function prepareAgain(place: {
  out: string;
  jb: string;
  label: string;
  time: number;
  task: string;
  indexes: readonly number[] | null;
  cap?: string;
}): string {
  const { out, jb, label, time, task, indexes, cap } = place;
  const dataset = join(out, "dataset");
  const name = againOf(label, time, cap);
  const from = join(dataset, task, "model_output", `${label}__${keyOf(task)}`);
  const to = join(dataset, task, "model_output", `${name}__${keyOf(task)}`);
  assertContainedStorePath(out, dirname(to), { createDir: true });
  assertContainedStorePath(out, to, { allowMissingLeaf: true });
  if (!existsSync(from)) throw new Error(`${from} is missing: there is no deliverable to judge again`);
  if (hasSymlinkInTree(from)) throw new Error(`${from}: source deliverable contains a symlink`);
  if (!existsSync(to)) {
    cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  } else if (hasSymlinkInTree(to) || hashJsonValue(treeContent(from)) !== hashJsonValue(treeContent(to))) {
    throw new Error(
      `${to}: rejudge deliverable disagrees with current source ${from}; remove stale copy or choose another label`,
    );
  }
  const sourceRubricsPath = join(jb, "dataset", "main", task, "RUBRICS.json");
  const sourceRubricHash = sha256OfFile(sourceRubricsPath);
  const origLock = readConditionLock(conditionLockPathOf(out, label));
  const origRubricHash = origLock?.rubrics?.[task];
  if (origRubricHash !== undefined && sourceRubricHash !== origRubricHash) {
    throw new Error(
      `${sourceRubricsPath}: rubrics file changed since original judgement of ${label}/${task}`,
    );
  }
  const rubrics = parseRubricSource(sourceRubricsPath);
  const chosen = indexes ?? rubrics.map((_, index) => index);
  if (
    chosen.length === 0 ||
    new Set(chosen).size !== chosen.length ||
    chosen.some((index) => !Number.isInteger(index) || index < 0 || index >= rubrics.length)
  ) {
    throw new Error(
      `${sourceRubricsPath}: invalid rubric index selection [${chosen.join(", ")}] for ${String(rubrics.length)} rubric(s)`,
    );
  }
  const selected = chosen.flatMap((index) => {
    const item = rubrics[index];
    return item === undefined ? [] : [item];
  });
  const sourceDefHashes = Object.fromEntries(
    chosen.flatMap((index, pos) => {
      const item = selected[pos];
      return item === undefined ? [] : ([[String(index), hashJsonValue(item)]] as const);
    }),
  );
  const file = indexFile(out, name, task);
  assertContainedStorePath(out, join(out, "rejudged", name), { createDir: true });
  assertContainedStorePath(out, file, { leafKind: "file", allowMissingLeaf: true });
  const payload = `${capturedJsonStringify({ sourceRubricHash, rubrics: selected, indexes: chosen, sourceDefHashes })}\n`;
  const assertSame = () => {
    if (readFileSync(file, "utf8") !== payload) {
      throw new Error(
        `${file}: already holds a different rubric selection for ${name}/${task}; choose another label or salt`,
      );
    }
  };
  if (existsSync(file)) {
    assertSame();
    return file;
  }
  const existingJudged = join(out, "judged", name, `${keyOf(task)}.json`);
  const existingDetails = join(
    dataset,
    task,
    "eval_result",
    `eval_${name}__${keyOf(task)}`,
    JUDGE_DETAILS_FILE,
  );
  if (
    existsSync(existingJudged) ||
    existsSync(existingDetails) ||
    readConditionLock(conditionLockPathOf(out, name))?.rubrics?.[task] !== undefined
  ) {
    throw new Error(
      `${file}: rubric index is missing for already-judged arm ${name}; choose another label or restore the original index`,
    );
  }
  const temp = `${file}.part-${String(runtimeProcess.pid)}-${String(Date.now())}`;
  writeFileSync(temp, payload, { flag: "wx" });
  try {
    linkSync(temp, file);
  } catch (error) {
    if (isRecord(error) && error.code === "EEXIST") assertSame();
    else throw error;
  } finally {
    rmSync(temp, { force: true });
  }
  return file;
}

interface RejudgeRubricRow {
  readonly score: number;
  readonly weight: number;
  readonly criteria: number;
  readonly defHash: string;
}

function origRubricDefHashesOf(
  dataset: string,
  sides: readonly [string, string],
  task: string,
): readonly string[] | null {
  const lists = sides.map((side) => {
    const meta = readJson(
      join(dataset, task, "eval_result", `eval_${side}__${keyOf(task)}`, "judge-meta.json"),
    );
    if (!isRecord(meta) || meta.rubricDefHashes === undefined) return null;
    if (
      !Array.isArray(meta.rubricDefHashes) ||
      !meta.rubricDefHashes.every((h) => isString(h) && CANONICAL_HARNESS_DIGEST.test(h))
    ) {
      throw new Error(`${side}/${task}: judge-meta rubricDefHashes is malformed`);
    }
    return meta.rubricDefHashes.filter(isString);
  });
  const [aList, bList] = lists;
  if (aList !== null && bList !== null && hashJsonValue(aList) !== hashJsonValue(bList)) {
    throw new Error(`${task}: ${sides[0]} and ${sides[1]} judge-meta rubricDefHashes disagree`);
  }
  return aList ?? bList ?? null;
}

function parseValidatedRejudgeIndex(
  idxPath: string,
  task: string,
  graded: Graded,
  context: {
    readonly origHash: string | null;
    readonly origCount: number;
    readonly origMetaHashes: readonly string[] | null;
    readonly origDefs: readonly JsonValue[] | null;
  },
): Map<number, RejudgeRubricRow> {
  const { origHash, origCount, origMetaHashes, origDefs } = context;
  if (origMetaHashes === null && origDefs === null) {
    throw new Error(
      `${idxPath}: cannot verify rejudge rubric definitions for ${task} without original judge-meta rubricDefHashes or --jb`,
    );
  }
  const mapped: JsonValue = capturedJsonParse(readFileSync(idxPath, "utf8"));
  const rejudgeSourceHash =
    isRecord(mapped) && isString(mapped.sourceRubricHash) ? mapped.sourceRubricHash : null;
  if (
    origHash === null ||
    rejudgeSourceHash === null ||
    !CANONICAL_HARNESS_DIGEST.test(rejudgeSourceHash) ||
    rejudgeSourceHash !== origHash
  ) {
    throw new Error(
      `${idxPath}: rejudge source rubric hash is missing or disagrees with original judgement of ${task}`,
    );
  }
  const indexes = isRecord(mapped) && Array.isArray(mapped.indexes) ? mapped.indexes : null;
  const defs = isRecord(mapped) && Array.isArray(mapped.rubrics) ? mapped.rubrics : null;
  const sourceDefHashes =
    isRecord(mapped) && isRecord(mapped.sourceDefHashes) ? mapped.sourceDefHashes : null;
  if (
    indexes === null ||
    defs === null ||
    sourceDefHashes === null ||
    indexes.length === 0 ||
    indexes.length !== defs.length ||
    indexes.length !== graded.rubrics.length
  ) {
    throw new Error(
      `${idxPath}: rejudge index mapping or sourceDefHashes is missing or disagrees with judged rubrics`,
    );
  }
  const seenOrig = new Set<number>();
  for (const [pos, origIdx] of indexes.entries()) {
    if (
      !isNumber(origIdx) ||
      !Number.isInteger(origIdx) ||
      origIdx < 0 ||
      (origCount > 0 && origIdx >= origCount) ||
      seenOrig.has(origIdx)
    ) {
      throw new Error(`${idxPath}: rejudge index mapping must be unique in-range integers for ${task}`);
    }
    seenOrig.add(origIdx);
    const def = defs[pos];
    if (!isRecord(def)) throw new Error(`${idxPath}: rejudge rubric definition ${String(pos)} is invalid`);
    const defHash = hashJsonValue(def);
    const committed = sourceDefHashes[String(origIdx)];
    if (!isString(committed) || committed !== defHash) {
      throw new Error(
        `${idxPath}: rejudge rubric ${String(origIdx)} definition disagrees with sourceDefHashes`,
      );
    }
    if (origMetaHashes !== null && origMetaHashes[origIdx] !== defHash) {
      throw new Error(
        `${idxPath}: rejudge rubric ${String(origIdx)} definition disagrees with original judge-meta commitment`,
      );
    }
    if (
      origDefs !== null &&
      (origIdx >= origDefs.length || hashJsonValue(origDefs[origIdx] ?? null) !== defHash)
    ) {
      throw new Error(
        `${idxPath}: rejudge rubric ${String(origIdx)} definition disagrees with original RUBRICS.json`,
      );
    }
  }
  const row = new Map<number, RejudgeRubricRow>();
  for (const rubric of graded.rubrics) {
    const original = indexes[rubric.index];
    if (!isNumber(original) || row.has(original)) {
      throw new Error(
        `${idxPath}: graded rubric index ${String(rubric.index)} lacks a unique original mapping`,
      );
    }
    row.set(original, {
      score: rubric.score,
      weight: rubric.weight,
      criteria: rubric.criteria,
      defHash: hashJsonValue(defs[rubric.index] ?? null),
    });
  }
  return row;
}

function readRejudgeRound(
  out: string,
  dataset: string,
  label: string,
  time: number,
  options: {
    readonly cap: string | undefined;
    readonly expectedCap: number;
    readonly expectedJudgeHash: string | null;
    readonly labels: readonly [string, string];
    readonly firsts: readonly [Map<string, Graded>, Map<string, Graded>];
    readonly origHashFor: (task: string) => string | null;
    readonly liveOrigDefs: (task: string, origHash: string) => readonly JsonValue[] | null;
    readonly blindErrors?: boolean | undefined;
  },
): Map<string, Map<number, RejudgeRubricRow>> {
  const { cap, expectedCap, expectedJudgeHash, labels, firsts, origHashFor, liveOrigDefs, blindErrors } =
    options;
  const name = againOf(label, time, cap);
  const raw = armOf(dataset, name);
  const { grades, lock } = verifiedSideGrades(out, dataset, name, raw, {
    requireCommitted: true,
    blindErrors,
  });
  if (raw.size > 0 && (lock === null || grades.size !== raw.size || lock.cap !== expectedCap)) {
    throw new Error(
      `${name}: agree requires committed rejudge summaries and condition lock with cap ${String(expectedCap)}`,
    );
  }
  const roundJudgeHash = lock?.judgeHash ?? null;
  if (raw.size > 0 && expectedJudgeHash !== null && roundJudgeHash !== expectedJudgeHash) {
    throw new Error(
      `${name}: agree requires matching judge evaluator hash across original and rejudged rounds`,
    );
  }
  if (raw.size > 0 && expectedJudgeHash === null && roundJudgeHash !== null) {
    throw new Error(
      `${name}: agree requires matching judge evaluator hash across original and rejudged rounds`,
    );
  }
  const scores = new Map<string, Map<number, RejudgeRubricRow>>();
  for (const [task, graded] of grades) {
    const idxPath = indexFile(out, name, task);
    const lockedHash = lock?.rubrics?.[task];
    if (lockedHash === undefined || sha256OfFile(idxPath) !== lockedHash) {
      throw new Error(`${idxPath}: rubric index hash mismatches condition lock for ${name}/${task}`);
    }
    const from = join(dataset, task, "model_output", `${label}__${keyOf(task)}`);
    const to = join(dataset, task, "model_output", `${name}__${keyOf(task)}`);
    if (
      existsSync(from) &&
      existsSync(to) &&
      (hasSymlinkInTree(from) ||
        hasSymlinkInTree(to) ||
        hashJsonValue(treeContent(from)) !== hashJsonValue(treeContent(to)))
    ) {
      throw new Error(`${name}/${task}: rejudged deliverable disagrees with source ${label}`);
    }
    const origHash = origHashFor(task);
    const origCount = firsts[0].get(task)?.rubrics.length ?? firsts[1].get(task)?.rubrics.length ?? 0;
    scores.set(
      task,
      parseValidatedRejudgeIndex(idxPath, task, graded, {
        origHash,
        origCount,
        origMetaHashes: origRubricDefHashesOf(dataset, labels, task),
        origDefs: origHash === null ? null : liveOrigDefs(task, origHash),
      }),
    );
  }
  return scores;
}

export function agreeLines(
  out: string,
  labels: readonly [string, string],
  times: number,
  cap?: string,
  jb?: string,
): string[] {
  for (const side of labels) validateArmName(side, { allowBaselinePrefix: true });
  const withheld = incompleteBlindConfirmSides(out);
  const registered = registeredBlindConfirmSides(out);
  for (const side of labels) {
    const compId = withheldConfirmationFor(withheld, side);
    if (compId !== undefined) {
      throw new Error(
        `agree: side '${side}' belongs to incomplete blinded confirmation '${compId}'; partial grades are withheld`,
      );
    }
  }
  const dataset = join(out, "dataset");
  const expectedCap = cap === undefined ? MAX_CHARS_PER_FILE : Number(cap);
  const verifiedArm = (
    side: string,
  ): { readonly grades: Map<string, Graded>; readonly lock: ArmConditionLock | null } => {
    const raw = armOf(dataset, side);
    const { grades, lock } = verifiedSideGrades(out, dataset, side, raw, {
      requireCommitted: true,
      blindErrors: withheldConfirmationFor(registered, side) !== undefined,
    });
    if (raw.size > 0 && (lock === null || grades.size !== raw.size)) {
      throw new Error(`${side}: agree requires committed summaries, condition lock, and judge metadata`);
    }
    return { grades, lock };
  };
  const [a, b] = labels;
  const firstVerified = [verifiedArm(a), verifiedArm(b)] as const;
  const firsts = [firstVerified[0].grades, firstVerified[1].grades] as const;
  const origHashFor = (task: string): string | null => {
    const [hA, hB] = [firstVerified[0].lock?.rubrics?.[task], firstVerified[1].lock?.rubrics?.[task]];
    if (hA !== undefined && hB !== undefined && hA !== hB) {
      throw new Error(`${task}: ${a} and ${b} were originally judged with different rubrics files`);
    }
    return hA ?? hB ?? null;
  };
  const origDefsCache = new Map<string, readonly JsonValue[] | null>();
  const liveOrigDefs = (task: string, origHash: string): readonly JsonValue[] | null => {
    if (jb === undefined) return null;
    if (origDefsCache.has(task)) return origDefsCache.get(task) ?? null;
    const origPath = join(jb, "dataset", "main", task, "RUBRICS.json");
    if (!existsSync(origPath) || sha256OfFile(origPath) !== origHash) {
      throw new Error(`${origPath}: source RUBRICS.json missing or disagrees with original hash for ${task}`);
    }
    const parsed = parseRubricSource(origPath);
    origDefsCache.set(task, parsed);
    return parsed;
  };
  const [jA, jB] = [firstVerified[0].lock?.judgeHash ?? null, firstVerified[1].lock?.judgeHash ?? null];
  if (jA !== jB) {
    throw new Error(`${a} and ${b}: agree requires matching judge evaluator hash across original arms`);
  }
  const roundOpts = {
    cap,
    expectedCap,
    expectedJudgeHash: jA,
    labels,
    firsts,
    origHashFor,
    liveOrigDefs,
    blindErrors:
      withheldConfirmationFor(registered, a) !== undefined ||
      withheldConfirmationFor(registered, b) !== undefined,
  };
  const rounds = Array.from(
    { length: times },
    (_, index) =>
      [
        readRejudgeRound(out, dataset, a, index + 1, roundOpts),
        readRejudgeRound(out, dataset, b, index + 1, roundOpts),
      ] as const,
  );
  const lines: string[] = [];
  const gaps = Array.from({ length: times + 1 }, () => 0);
  let [rows, moved, split] = [0, 0, 0];
  const allTasks = [
    ...new Set([
      ...firsts[0].keys(),
      ...firsts[1].keys(),
      ...rounds.flatMap(([one, two]) => [...one.keys(), ...two.keys()]),
    ]),
  ].toSorted();
  for (const task of allTasks) {
    origHashFor(task);
    const aRubrics = new Map((firsts[0].get(task)?.rubrics ?? []).map((r) => [r.index, r] as const));
    const bRubrics = new Map((firsts[1].get(task)?.rubrics ?? []).map((r) => [r.index, r] as const));
    const allIndexes = [
      ...new Set([
        ...aRubrics.keys(),
        ...bRubrics.keys(),
        ...rounds.flatMap(([one, two]) => [
          ...(one.get(task)?.keys() ?? []),
          ...(two.get(task)?.keys() ?? []),
        ]),
      ]),
    ].toSorted((x, y) => x - y);
    for (const idx of allIndexes) {
      const rubric = aRubrics.get(idx);
      const otherRubric = bRubrics.get(idx);
      const againA = rounds.map(([one]) => one.get(task)?.get(idx));
      const againB = rounds.map(([, two]) => two.get(task)?.get(idx));
      const allPresent =
        rubric !== undefined &&
        otherRubric !== undefined &&
        !againA.includes(undefined) &&
        !againB.includes(undefined);
      const anyPresent = againA.some((e) => e !== undefined) || againB.some((e) => e !== undefined);
      if (!allPresent) {
        if (anyPresent) {
          throw new Error(
            `${task} rubric ${String(idx)}: incomplete rejudge coverage across sides or rounds`,
          );
        }
        continue;
      }
      const defHashes = new Set(
        [...againA, ...againB].flatMap((entry) => (entry === undefined ? [] : [entry.defHash])),
      );
      if (
        otherRubric.weight !== rubric.weight ||
        otherRubric.criteria !== rubric.criteria ||
        defHashes.size > 1 ||
        [...againA, ...againB].some(
          (entry) =>
            entry !== undefined && (entry.weight !== rubric.weight || entry.criteria !== rubric.criteria),
        )
      ) {
        throw new Error(
          `${task} rubric ${String(idx)}: rejudged rubric definition, weight, or criteria count disagrees with original judgement`,
        );
      }
      const [readsA, readsB] = [
        [rubric.score, ...againA.map((entry) => entry?.score ?? 0)],
        [otherRubric.score, ...againB.map((entry) => entry?.score ?? 0)],
      ];
      rows += 1;
      if (new Set(readsA).size > 1 || new Set(readsB).size > 1) moved += 1;
      if (readsA.every((read, at) => read !== readsB[at])) split += 1;
      for (const [at, read] of readsA.entries()) gaps[at] = (gaps[at] ?? 0) + read - (readsB[at] ?? 0);
      lines.push(
        `  ${task} rubric ${String(idx)} weight ${String(rubric.weight)}: ${a} ${readsA.join(", ")}; ${b} ${readsB.join(", ")}`,
      );
    }
  }
  return [
    `judged ${String(times + 1)} times: ${String(rows)} rubrics, ${String(moved)} moved on at least one side, ${String(split)} split in every judging`,
    `${a} minus ${b} on those rubrics, first judging then each again: ${gaps.join(", ")}`,
    ...lines,
  ];
}

export function deriveTree(from: string, guide: string, into: string): void {
  if (existsSync(into)) throw new Error(`${into} is there already; a derived tree is made once`);
  if (
    isBlindedTreeDir(dirname(resolve(from)), from) ||
    isBlindedTreeDir(dirname(resolve(guide)), guide) ||
    isBlindedTreeDir(dirname(resolve(from)), guide)
  ) {
    throw new Error(
      "derive: target export belongs to a blinded confirmation; refusing to copy or disclose identity",
    );
  }
  if (!isRegularFileNoSymlink(guide)) {
    throw new Error(`${guide}: guide file must be a regular file, not a symlink`);
  }
  const piGuide = join(HARNESS_DIR, AGENT_DIR, GUIDE_FILE);
  const piAgent = join(HARNESS_DIR, AGENT_DIR);
  const targetGuide = existsSync(join(from, piAgent))
    ? piGuide
    : existsSync(join(from, "CLAUDE.md"))
      ? "CLAUDE.md"
      : null;
  if (targetGuide === null) {
    throw new Error(`${from} holds no ${piAgent} or CLAUDE.md, so it is no tree`);
  }
  for (const check of [
    from,
    join(from, HARNESS_DIR),
    join(from, piAgent),
    join(from, targetGuide),
    join(from, "export.json"),
    join(from, "derived.json"),
  ]) {
    if (lstatSync(check, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
      throw new Error(`${check} is a symlink; refusing to derive`);
    }
  }
  const text = readFileSync(guide);
  cpSync(from, into, { recursive: true, verbatimSymlinks: true });
  const canonInto = realpathSync(into);
  const safeWrite = (dest: string, content: string | Buffer): void => {
    const parent = realpathSync(dirname(dest));
    if (!containsPath(parent, canonInto)) {
      throw new Error(`${dest} escapes derived tree ${into}`);
    }
    if (lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
      rmSync(dest, { force: true });
    }
    writeFileSync(dest, content);
  };
  safeWrite(join(into, targetGuide), text);
  stripBytecodeDirs(join(into, HARNESS_DIR));
  const exportedMeta = join(into, "export.json");
  if (existsSync(exportedMeta)) {
    const parsed = capturedJsonParse(readFileSync(exportedMeta, "utf8"));
    if (isRecord(parsed)) {
      const { harness: derivedFrom, programsOf: _dropped, portableDigest: _portable, ...rest } = parsed;
      const toolDir = join(into, HARNESS_DIR, TOOL_TREE_DIR);
      const exportDigest = existsSync(join(into, HARNESS_DIR))
        ? harnessExportDigest(join(into, HARNESS_DIR))
        : null;
      const toolchainDigest = existsSync(toolDir) ? toolchainTreeDigest(toolDir) : null;
      safeWrite(
        exportedMeta,
        `${capturedJsonStringify(
          {
            ...rest,
            ...keyIfNotNull("exportDigest", exportDigest),
            ...keyIfNotNull("toolchainDigest", toolchainDigest),
            ...keyIfDefined("derivedFrom", isString(derivedFrom) ? derivedFrom : undefined),
          },
          null,
          2,
        )}\n`,
      );
    }
  }
  safeWrite(join(into, "derived.json"), `${capturedJsonStringify({ from, guide: sha256(text) }, null, 2)}\n`);
}

const named = (values: Options, key: string): string => {
  const value = values[key];
  if (!isString(value) || value === "") throw new Error(`name --${key}`);
  return value;
};
const whole = (value: string, key: string): number => {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`--${key} takes a whole number from 1`);
  return parsed;
};
const paidWith = (values: Options): Pick<Values, "out" | "jb" | "api-base" | "yes"> & Partial<Values> => {
  const judgeLog = values["judge-log"];
  const maxUsd = values["max-usd"];
  const solver = values.solver;
  const effort = values.effort;
  const judgeEffort = values["judge-effort"];
  return {
    out: resolve(named(values, "out")),
    jb: resolve(named(values, "jb")),
    "api-base": named(values, "api-base"),
    yes: true,
    ...keyIfDefined("judge-log", isString(judgeLog) ? judgeLog : undefined),
    ...keyIfDefined("max-usd", isString(maxUsd) ? maxUsd : undefined),
    ...keyIfDefined("solver", isString(solver) ? solver : undefined),
    ...keyIfDefined("effort", isString(effort) ? effort : undefined),
    ...keyIfDefined("judge-effort", isString(judgeEffort) ? judgeEffort : undefined),
  };
};

const canonicalArm = (arm: string): string => {
  const prefix = treePrefixOf(arm);
  return prefix === undefined ? arm : `${prefix}${resolve(arm.slice(prefix.length))}`;
};

function parseAnswerKeysHashes(
  rawList: string | boolean | readonly string[] | undefined,
  arms: readonly string[],
): Record<string, string> {
  if (!Array.isArray(rawList) || rawList.length === 0) return {};
  const out: Record<string, string> = {};
  for (const raw of rawList) {
    if (!isString(raw)) continue;
    const eq = raw.indexOf("=");
    if (eq > 0) {
      const target = canonicalArm(raw.slice(0, eq).trim());
      const hash = raw.slice(eq + 1).trim();
      if (!CANONICAL_HARNESS_DIGEST.test(hash)) {
        throw new Error(`--answer-keys-hash '${raw}' must specify a 64-hex SHA-256 digest`);
      }
      out[target] = hash;
    } else {
      const hash = raw.trim();
      if (!CANONICAL_HARNESS_DIGEST.test(hash)) {
        throw new Error(`--answer-keys-hash '${raw}' must be a 64-hex SHA-256 digest or <arm>=<64-hex>`);
      }
      for (const arm of arms) {
        if (arm.startsWith(PI_TREE)) out[arm] = hash;
      }
    }
  }
  return out;
}

function parsePlannedConditionFlags(condition: string): {
  readonly solver?: string;
  readonly effort?: string;
  readonly judgeEffort?: string;
} {
  const solverMatch = /\(([^@\s)]+)@([^)\s]+)\)/u.exec(condition);
  const judgeMatch = /, judged at ([^,\s]+)/u.exec(condition);
  return {
    ...keyIfDefined("solver", solverMatch?.[1]),
    ...keyIfDefined("effort", solverMatch?.[2]),
    ...keyIfDefined("judgeEffort", judgeMatch?.[1]),
  };
}

function reconcileRunBase(
  terms: Terms,
  arms: ReadonlyMap<string, string>,
  values: Options,
  base: Pick<Values, "out" | "jb" | "api-base" | "yes"> & Partial<Values>,
): Pick<Values, "out" | "jb" | "api-base" | "yes"> & Partial<Values> {
  if (terms.condition === undefined && terms.cap === undefined) return base;
  const parsed = terms.condition === undefined ? {} : parsePlannedConditionFlags(terms.condition);
  const nextSolver = base.solver ?? parsed.solver;
  const nextEffort = base.effort ?? parsed.effort;
  const nextJudgeEffort = base["judge-effort"] ?? parsed.judgeEffort;
  const capVal = isString(values.cap) ? Number(values.cap) : undefined;
  const nextCap = capVal ?? terms.cap;
  if (terms.cap !== undefined && nextCap !== terms.cap) {
    throw new Error(
      `comparison ${terms.id}: --cap ${String(nextCap)} disagrees with registered cap ${String(terms.cap)}`,
    );
  }
  if (terms.condition !== undefined && base.jb !== undefined) {
    const allPi = [...arms.values()].every((arm) => arm.startsWith("pi:"));
    const claude = pilotClaude(base.jb);
    const defaultSolver = `claude/${claude.model}`;
    const effSolver = nextSolver ?? defaultSolver;
    const effEffort = nextEffort ?? claude.effort;
    const effJudge = nextJudgeEffort ?? DEFAULT_JUDGE_EFFORT;
    const custom = effSolver !== defaultSolver || effEffort !== claude.effort;
    const effectiveCondition = conditionOf({
      ...(allPi
        ? { runtime: "pi-durable", ...(custom ? { solver: effSolver, effort: effEffort } : {}) }
        : {}),
      ...(effJudge !== DEFAULT_JUDGE_EFFORT ? { judgeEffort: effJudge } : {}),
      ...(nextCap !== undefined && nextCap !== MAX_CHARS_PER_FILE ? { cap: nextCap } : {}),
    });
    if (effectiveCondition !== terms.condition) {
      throw new Error(
        `comparison ${terms.id}: effective condition '${effectiveCondition}' disagrees with registered '${terms.condition}'`,
      );
    }
  }
  return {
    ...base,
    ...keyIfDefined("solver", nextSolver),
    ...keyIfDefined("effort", nextEffort),
    ...keyIfDefined("judge-effort", nextJudgeEffort),
    ...keyIfDefined(
      "cap",
      nextCap !== undefined && nextCap !== MAX_CHARS_PER_FILE ? String(nextCap) : undefined,
    ),
  };
}

async function runTerms(values: Options): Promise<void> {
  const out = resolve(named(values, "out"));
  const terms = termsIn(out, named(values, "id"));
  const arms = armsIn(out, terms.id);
  const blind = blindIn(out, terms.id, terms);
  verifyArmsKey(terms, arms, blind);
  const armDigests = armDigestsIn(out, terms.id, terms, blind.nonce);
  const cliAnswerKeys = parseAnswerKeysHashes(values["answer-keys-hash"], [...arms.values()]);
  const armFor = (side: string): string => {
    const arm = arms.get(armTag(side));
    if (arm === undefined) throw new Error(`${side} has no arm in the key`);
    return arm;
  };
  const digestFor = (side: string): string | undefined => armDigests?.[armTag(side)];
  const portableFor = (side: string): string | undefined => blind.portableDigests?.[armTag(side)];
  const answerKeysFor = (side: string): string | undefined => {
    const tag = armTag(side);
    const arm = armFor(side);
    const cliHash = cliAnswerKeys[arm] ?? cliAnswerKeys[tag];
    const regHash = blind.answerKeysHashes?.[tag];
    if (regHash !== undefined && cliHash !== undefined && cliHash !== regHash) {
      throw new Error(
        terms.confirm === true
          ? `comparison ${terms.id}: --answer-keys-hash disagrees with registered confirmation commitment`
          : `comparison ${terms.id}: --answer-keys-hash disagrees with registered commitment for side ${side}`,
      );
    }
    return regHash ?? cliHash;
  };
  const peerFor = (side: string): string | undefined => {
    const others = terms.sides.filter((other) => other !== side);
    return others.length > 0 ? others.join(",") : undefined;
  };
  if (terms.confirm === true) {
    for (const side of terms.sides) {
      if (!armFor(side).startsWith("pi:")) {
        throw new Error(`comparison ${terms.id}: confirmation execution requires sandboxed native pi: arms`);
      }
      if (digestFor(side) === undefined) {
        throw new Error(`comparison ${terms.id}: confirmation side ${side} lacks a registered arm digest`);
      }
    }
  }
  const base = reconcileRunBase(terms, arms, values, paidWith(values));
  const blindMode = terms.confirm === true;
  if (blindMode && Object.keys(cliAnswerKeys).length > 0) {
    throw new Error(
      `comparison ${terms.id}: confirmation runs use registered answer-key commitments only; omit runtime --answer-keys-hash`,
    );
  }
  const blindSafeMessage = (error: unknown, phase: "preflight" | "execution" | "judgement"): string => {
    const msg = errorMessage(error);
    if (/changed since comparison registration/u.test(msg)) {
      return `comparison ${terms.id}: input or rubric changed since comparison registration`;
    }
    if (/judge evaluator source changed|evaluator snapshot changed/u.test(msg)) {
      return `comparison ${terms.id}: judge evaluator source changed during blinded confirmation`;
    }
    if (/exportDigest|modified after export|disagreeing with registered/u.test(msg)) {
      return `comparison ${terms.id}: exported harness disagrees with registered confirmation (exportDigest)`;
    }
    if (/changed after preflight/u.test(msg)) {
      return `comparison ${terms.id}: exported harness changed after preflight; refusing to run`;
    }
    if (/exceeded --max-usd|max-usd|budget/u.test(msg)) {
      return `comparison ${terms.id}: blinded confirmation stopped at budget cap`;
    }
    if (/foreign|Mach-O|ELF|host path/u.test(msg)) {
      return `comparison ${terms.id}: blinded confirmation tree contains unsupported foreign programs`;
    }
    return `comparison ${terms.id}: blinded confirmation ${phase} failed (details withheld while blinded)`;
  };
  const resolvedAnswerKeys = new Map<string, string | undefined>();
  for (const side of terms.sides) {
    resolvedAnswerKeys.set(side, answerKeysFor(side));
  }
  const committedHashes = {
    ...keyIfDefined("expectedRubricHashes", terms.rubricHashes),
    ...keyIfDefined("expectedInputHashes", terms.inputHashes),
    ...keyIfDefined("expectedJudgeHash", terms.judgeHash),
  };
  const preflightOutput: string[] = [];
  for (const side of terms.sides) {
    const armSpec = armFor(side);
    const tasks = terms.tasks.filter((task) => owes(armSpec, task)).join(",");
    let blindFailure: string | null = null;
    try {
      await score({
        ...base,
        ...committedHashes,
        ...keyIfDefined("expectedArmDigest", digestFor(side)),
        ...keyIfDefined("expectedPortableDigest", portableFor(side)),
        ...keyIfDefined("answer-keys-hash", resolvedAnswerKeys.get(side)),
        arm: armSpec,
        name: side,
        tasks,
        ...keyIfDefined("peer", peerFor(side)),
        blind: blindMode,
        "dry-run": true,
        ...(blindMode ? { outputBuffer: preflightOutput } : {}),
      });
    } catch (error) {
      if (!blindMode) throw error;
      blindFailure = blindSafeMessage(error, "preflight");
    }
    if (blindFailure !== null) throw new Error(blindFailure);
  }
  if (terms.confirm === true) {
    const materializedPortables = new Map<string, string>();
    let blindMatError: string | null = null;
    try {
      for (const side of terms.sides) {
        const tag = armTag(side);
        if (materializedPortables.has(tag)) continue;
        const armSpec = armFor(side);
        const portable =
          armSpec === "pi:base" || armSpec === "pi:starter"
            ? BARE_HARNESS_DIGEST
            : armSpec.startsWith(PI_TREE)
              ? (await openHarness(join(resolve(armSpec.slice(PI_TREE.length)), HARNESS_DIR))).digest
              : (await openHarness(join(out, "trees", side, HARNESS_DIR))).digest;
        materializedPortables.set(tag, portable);
      }
    } catch (error) {
      blindMatError = blindSafeMessage(error, "preflight");
    }
    if (blindMatError !== null) throw new Error(blindMatError);
    if (
      materializedPortables.size >= 2 &&
      new Set(materializedPortables.values()).size < materializedPortables.size
    ) {
      throw new Error(
        `comparison ${terms.id}: confirmation arms materialized to identical effective portable harness digests`,
      );
    }
    for (const line of preflightOutput) console.log(line);
  }
  if (values["dry-run"] === true) return;
  if (values.yes !== true) {
    throw new Error("a comparison starts paid rollouts and judgements; --yes is the operator's word");
  }
  if (
    (terms.sides.some((side) => armFor(side).startsWith("pi:")) || base["max-usd"] !== undefined) &&
    base["judge-log"] === undefined
  ) {
    throw new Error(
      "compare run with native pi: arms or --max-usd requires --judge-log so judge expenditure is accounted",
    );
  }
  const workers = isString(values["at-once"]) ? whole(values["at-once"], "at-once") : AT_ONCE;
  const blocks = blocksOf(terms).filter(({ task, side }) => owes(armFor(side), task));
  const queue = [...blocks];
  let aborted = false;
  let firstError: unknown = null;
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next !== undefined && !aborted; next = queue.shift()) {
      try {
        await score({
          ...base,
          ...committedHashes,
          ...keyIfDefined("expectedArmDigest", digestFor(next.side)),
          ...keyIfDefined("expectedPortableDigest", portableFor(next.side)),
          ...keyIfDefined("answer-keys-hash", resolvedAnswerKeys.get(next.side)),
          arm: armFor(next.side),
          name: next.side,
          tasks: next.task,
          ...keyIfDefined("peer", peerFor(next.side)),
          blind: blindMode,
          "solve-only": true,
          strictRefusal: true,
        });
      } catch (error) {
        if (!aborted) firstError = error;
        aborted = true;
        return;
      }
    }
  };
  await Promise.allSettled(Array.from({ length: workers }, worker));
  if (firstError !== null) {
    if (blindMode) throw new Error(blindSafeMessage(firstError, "execution"));
    throw asError(firstError);
  }
  for (const { task, side } of blocks) {
    let blindJudgeFailure: string | null = null;
    try {
      await score({
        ...base,
        ...committedHashes,
        ...keyIfDefined("expectedArmDigest", digestFor(side)),
        ...keyIfDefined("expectedPortableDigest", portableFor(side)),
        ...keyIfDefined("answer-keys-hash", resolvedAnswerKeys.get(side)),
        arm: armFor(side),
        name: side,
        tasks: task,
        ...keyIfDefined("peer", peerFor(side)),
        blind: blindMode,
        judgeOnly: true,
        strictRefusal: true,
      });
    } catch (error) {
      if (!blindMode) throw error;
      blindJudgeFailure = blindSafeMessage(error, "judgement");
    }
    if (blindJudgeFailure !== null) throw new Error(blindJudgeFailure);
  }
}

async function rejudge(values: Options): Promise<void> {
  const labels = values.of;
  if (!Array.isArray(labels) || labels.length === 0) throw new Error("name --of");
  for (const label of labels) validateArmName(label, { allowBaselinePrefix: true });
  const out = resolve(named(values, "out"));
  const withheld = incompleteBlindConfirmSides(out);
  const registered = registeredBlindConfirmSides(out);
  for (const label of labels) {
    const compId = withheldConfirmationFor(withheld, label);
    if (compId !== undefined) {
      throw new Error(
        `rejudge: side '${label}' belongs to incomplete blinded confirmation '${compId}'; partial grades are withheld`,
      );
    }
  }
  const jb = resolve(named(values, "jb"));
  const times = whole(named(values, "times"), "times");
  const salt = named(values, "salt");
  const dataset = join(out, "dataset");
  const [first = "", second = ""] = labels;
  const split = values.split === true ? splitRubrics(dataset, first, second) : null;
  const tasks =
    split === null
      ? tasksOf(isString(values.tasks) ? values.tasks : undefined, PILOT_TASKS)
      : [...split.keys()];
  assertCanonicalBenchmarkTasks(jb, tasks);
  const taskSet = new Set(tasks);
  const liveDefHashesByTask = new Map<string, readonly string[]>();
  for (const task of tasks) {
    const rubricsFile = join(jb, "dataset", "main", task, "RUBRICS.json");
    if (!existsSync(rubricsFile)) throw new Error(`${rubricsFile} is missing`);
    liveDefHashesByTask.set(
      task,
      parseRubricSource(rubricsFile).map((rec) => hashJsonValue(rec)),
    );
  }
  let originalJudgeHash: string | null = null;
  const origLocks = new Map<string, ArmConditionLock>();
  for (const label of labels) {
    const raw = armOf(dataset, label, undefined, taskSet);
    const { grades, lock } = verifiedSideGrades(out, dataset, label, raw, {
      requireCommitted: true,
      blindErrors: withheldConfirmationFor(registered, label) !== undefined,
    });
    if (lock === null) {
      throw new Error(`${label}: rejudge requires committed summaries, condition lock, and judge metadata`);
    }
    origLocks.set(label, lock);
    for (const task of tasks) {
      if (!grades.has(task)) {
        throw new Error(`${label}/${task}: rejudge requires committed original judgement before rejudging`);
      }
      const from = join(dataset, task, "model_output", `${label}__${keyOf(task)}`);
      if (!existsSync(from)) {
        throw new Error(`${from} is missing: there is no deliverable to judge again`);
      }
      if (hasSymlinkInTree(from)) throw new Error(`${from}: source deliverable contains a symlink`);
      const rubricsFile = join(jb, "dataset", "main", task, "RUBRICS.json");
      const origHash = lock.rubrics?.[task];
      if (origHash !== undefined && sha256OfFile(rubricsFile) !== origHash) {
        throw new Error(`${rubricsFile}: rubrics file changed since original judgement of ${label}/${task}`);
      }
      const meta = readJson(
        join(dataset, task, "eval_result", `eval_${label}__${keyOf(task)}`, "judge-meta.json"),
      );
      if (isRecord(meta) && meta.rubricDefHashes !== undefined) {
        if (
          !Array.isArray(meta.rubricDefHashes) ||
          !meta.rubricDefHashes.every((h) => isString(h) && CANONICAL_HARNESS_DIGEST.test(h))
        ) {
          throw new Error(`${label}/${task}: judge-meta rubricDefHashes is malformed`);
        }
        const liveHashes = liveDefHashesByTask.get(task) ?? [];
        if (hashJsonValue(meta.rubricDefHashes) !== hashJsonValue(liveHashes)) {
          throw new Error(
            `${label}/${task}: original judge-meta rubricDefHashes disagrees with current ${rubricsFile}`,
          );
        }
      }
    }
  }
  const liveJudgeHash = judgeHashOf(jb);
  for (const [label, lock] of origLocks) {
    if (!isString(lock.judgeHash)) {
      throw new Error(
        `${label}: original lock lacks a judge evaluator hash; rejudge cannot verify agreement against current evaluator`,
      );
    }
    if (liveJudgeHash === null) {
      throw new Error(`${join(jb, "eval")}: missing evaluator directory or judge.py`);
    }
    if (lock.judgeHash !== liveJudgeHash) {
      throw new Error(
        `${label}: current judge evaluator (${liveJudgeHash.slice(0, 8)}) disagrees with original lock (${lock.judgeHash.slice(0, 8)})`,
      );
    }
    if (originalJudgeHash !== null && originalJudgeHash !== lock.judgeHash) {
      throw new Error(`${label}: original arm locks disagree on judge evaluator hash`);
    }
    originalJudgeHash = lock.judgeHash;
  }
  const jobs = labels.flatMap((label) =>
    tasks.flatMap((task) => Array.from({ length: times }, (_, index) => ({ label, task, time: index + 1 }))),
  );
  const cap = capName(values);
  console.log(
    `${String(jobs.length)} judgements of ${String(tasks.length)} tasks${split === null ? "" : `, on ${String([...split.values()].flat().length)} split rubrics`}`,
  );
  if (values["dry-run"] === true) return;
  if (values.yes !== true) throw new Error("judging again is paid; --yes is the operator's word");
  const base = paidWith(values);
  const allArms = [...new Set(jobs.map(({ label, time }) => againOf(label, time, cap)))].toSorted();
  for (const { label, task, time } of inHashOrder(
    jobs,
    (job) => `${salt}\n${job.label}\n${job.task}\n${String(job.time)}`,
  )) {
    const armName = againOf(label, time, cap);
    const peers = allArms.filter((other) => other !== armName);
    const rubrics = prepareAgain({
      out,
      jb,
      label,
      time,
      task,
      indexes: split?.get(task) ?? null,
      ...keyIfDefined("cap", cap),
    });
    await score({
      ...base,
      arm: `again:${label}`,
      name: armName,
      tasks: task,
      rubrics,
      ...keyIfDefined("expectedJudgeHash", originalJudgeHash ?? liveJudgeHash ?? undefined),
      ...keyIfDefined("peer", peers.length > 0 ? peers.join(",") : undefined),
      ...keyIfDefined("cap", cap),
    });
  }
}

async function resolvedArmDigests(
  arm: string,
  out: string,
): Promise<{ readonly harness?: string; readonly portable?: string }> {
  const explicit = explicitArmDigestOf(arm);
  if (explicit !== undefined) {
    const portable = arm === "pi:base" || arm === "pi:starter" ? BARE_HARNESS_DIGEST : undefined;
    return { harness: explicit, ...keyIfDefined("portable", portable) };
  }
  if (arm.startsWith(PI_TREE)) {
    const dir = resolve(arm.slice(PI_TREE.length));
    if (isBlindedTreeDir(out, dir) || isBlindedTreeDir(dirname(dir), dir)) {
      throw new Error("plan: target export belongs to a blinded confirmation; refusing to disclose identity");
    }
    const metaPath = join(dir, "export.json");
    if (
      lstatSync(metaPath, { throwIfNoEntry: false })?.isSymbolicLink() === true ||
      isBlindedTreeDir(out, metaPath) ||
      isBlindedTreeDir(dirname(dir), metaPath)
    ) {
      throw new Error("plan: export.json is symlinked or belongs to a blinded confirmation");
    }
    const meta = isRegularFileNoSymlink(metaPath) ? readJson(metaPath) : null;
    if (!isRecord(meta) || meta.mode !== "pi") {
      throw new Error(`${dir} is missing a native pi export.json; cannot pin ${arm}`);
    }
    const harnessDir = join(dir, HARNESS_DIR);
    assertExactHarnessEntries(harnessDir);
    const actualDigest = (await openHarness(harnessDir)).digest;
    if (meta.derivedFrom !== undefined) {
      const derivedPath = join(dir, "derived.json");
      if (
        !isRegularFileNoSymlink(derivedPath) ||
        !isString(meta.derivedFrom) ||
        !CANONICAL_HARNESS_DIGEST.test(meta.derivedFrom)
      ) {
        throw new Error(`${dir} has invalid derivedFrom metadata or missing derived.json`);
      }
      if (actualDigest === meta.derivedFrom) {
        throw new Error(`${dir}: derived harness digest equals parent derivedFrom`);
      }
      return { harness: actualDigest, portable: actualDigest };
    }
    if (!isString(meta.harness) || !CANONICAL_HARNESS_DIGEST.test(meta.harness)) {
      throw new Error(`${dir}/export.json lacks a valid 64-hex harness digest`);
    }
    return { harness: meta.harness, portable: actualDigest };
  }
  if (arm.startsWith("tree:")) {
    const dir = resolve(arm.slice("tree:".length));
    if (isBlindedTreeDir(out, dir) || isBlindedTreeDir(dirname(dir), dir)) {
      throw new Error("plan: target export belongs to a blinded confirmation; refusing to disclose identity");
    }
    if (!existsSync(dir)) throw new Error(`${dir} is missing; cannot pin ${arm}`);
    return { harness: hashJsonValue(treeContent(dir)) };
  }
  return {};
}

async function planOf(values: Options): Promise<string[]> {
  const givenArms = values.arm;
  if (!Array.isArray(givenArms) || givenArms.length === 0) throw new Error("name --arm");
  const normalized = givenArms.map(canonicalArm);
  const confirm = values.confirm === true;
  const baseline = isString(values.baseline)
    ? canonicalArm(values.baseline)
    : confirm
      ? DEFAULT_BASELINE
      : undefined;
  const arms =
    baseline !== undefined && !normalized.includes(baseline) ? [...normalized, baseline] : [...normalized];
  const allPi = arms.every((arm) => arm.startsWith("pi:"));
  const { effort: judgeEffort } = validateExecutionFlags({
    solver: isString(values.solver) ? values.solver : undefined,
    effort: isString(values.effort) ? values.effort : undefined,
    judgeEffort: isString(values["judge-effort"]) ? values["judge-effort"] : undefined,
    pi: allPi,
  });
  const out = resolve(named(values, "out"));
  const id = named(values, "id");
  folderOf(out, id);
  const salt = named(values, "salt");
  const defaultBurned = confirm ? [...new Set([...PILOT_TASKS, ...JOBBENCH_TASKS])] : PILOT_TASKS;
  const burnedGiven = tasksOf(isString(values.burned) ? values.burned : undefined, defaultBurned);
  const burnedEffective = confirm ? [...new Set([...burnedGiven, ...defaultBurned])] : burnedGiven;
  const sealed = confirm
    ? readSealed(out).map((profession) => `${profession}/task1`)
    : readConfirmSealed(out).map((profession) => `${profession}/task1`);
  const burned = [...burnedEffective, ...sealed];
  const jb = resolve(named(values, "jb"));
  const all = benchmarkTasks(jb);
  const count = isString(values.count) ? whole(values.count, "count") : defaultCount(all.length);
  const tasks = isString(values.tasks) ? tasksOf(values.tasks, []) : drawTasks(all, burned, count, salt);
  assertCanonicalBenchmarkTasks(jb, tasks);
  const minGain = isString(values["min-gain"]) ? Number(values["min-gain"]) : undefined;
  const share = Math.round((100 * tasks.length) / all.length);
  const professions = new Set(tasks.map(professionOf)).size;
  const rubricHashes: Record<string, string> = {};
  const inputHashes: Record<string, string> = {};
  for (const task of tasks) {
    const rubricPath = join(jb, "dataset", "main", task, "RUBRICS.json");
    if (!existsSync(rubricPath)) throw new Error(`${task}: ${rubricPath} is missing`);
    parseRubricSource(rubricPath);
    rubricHashes[task] = sha256OfFile(rubricPath);
    const inputDir = join(jb, "dataset", "main", task, "task_folder");
    if (!existsSync(inputDir)) throw new Error(`${task}: ${inputDir} is missing`);
    inputHashes[task] = hashJsonValue(treeContent(inputDir));
  }
  const judgeHash = judgeHashOf(jb);
  if (judgeHash === null) throw new Error(`${join(jb, "eval", "judge.py")} is missing`);
  const armDigests: Record<string, string> = {};
  const portableDigests: Record<string, string> = {};
  for (const arm of arms) {
    const resolved = await resolvedArmDigests(arm, out);
    if (resolved.harness !== undefined) armDigests[arm] = resolved.harness;
    if (resolved.portable !== undefined) portableDigests[arm] = resolved.portable;
  }
  const answerKeysHashes = parseAnswerKeysHashes(values["answer-keys-hash"], arms);
  const hasExplicitCondition =
    confirm || isString(values.solver) || isString(values.effort) || isString(values["judge-effort"]);
  let plannedCondition: string | undefined;
  if (hasExplicitCondition) {
    const claude = pilotClaude(jb);
    const defaultSolver = `claude/${claude.model}`;
    const solver = isString(values.solver) ? values.solver : defaultSolver;
    const effort = isString(values.effort) ? values.effort : claude.effort;
    const custom = solver !== defaultSolver || effort !== claude.effort;
    plannedCondition = conditionOf({
      ...(allPi ? { runtime: "pi-durable", ...(custom ? { solver, effort } : {}) } : {}),
      ...(judgeEffort !== DEFAULT_JUDGE_EFFORT ? { judgeEffort } : {}),
    });
  }
  const told = fixTerms({
    out,
    id,
    arms,
    repeats: isString(values.repeats) ? whole(values.repeats, "repeats") : confirm ? 2 : 1,
    salt,
    prediction: named(values, "predict"),
    tasks,
    burned: burnedEffective,
    rubricHashes,
    inputHashes,
    judgeHash,
    armDigests,
    ...(Object.keys(portableDigests).length > 0 ? { portableDigests } : {}),
    ...(Object.keys(answerKeysHashes).length > 0 ? { answerKeysHashes } : {}),
    ...keyIfDefined("condition", plannedCondition),
    ...keyIfDefined("cap", confirm ? MAX_CHARS_PER_FILE : undefined),
    ...keyIfDefined("baseline", baseline),
    ...keyIfDefined("minGain", minGain),
    ...keyIfDefined("confirm", confirm ? true : undefined),
  });
  return [
    `${String(tasks.length)} of ${String(all.length)} tasks, ${String(share)}% of the benchmark, in ${String(professions)} professions`,
    ...told,
  ];
}

function collectDatasetStoreRoots(rawDataset: string, realDataset: string): Set<string> {
  const storeRoots = new Set<string>([dirname(realDataset), realDataset, dirname(rawDataset), rawDataset]);
  if (!existsSync(realDataset)) return storeRoots;
  const addFromEval = (p: string): void => {
    const candidateStore = dirname(dirname(dirname(dirname(p))));
    if (existsSync(join(candidateStore, "comparisons"))) storeRoots.add(candidateStore);
  };
  for (const group of readdirSync(realDataset, { withFileTypes: true })) {
    if (!group.isDirectory() && !group.isSymbolicLink()) continue;
    const gDir = join(realDataset, group.name);
    if (!existsSync(gDir)) continue;
    for (const task of readdirSync(gDir, { withFileTypes: true })) {
      const evalRoot = join(gDir, task.name, "eval_result");
      if (!existsSync(evalRoot)) continue;
      addFromEval(realpathSync(evalRoot));
      for (const sub of readdirSync(evalRoot, { withFileTypes: true })) {
        const subPath = join(evalRoot, sub.name);
        if (existsSync(subPath)) addFromEval(dirname(realpathSync(subPath)));
      }
    }
  }
  return storeRoots;
}

function runLevelsCommand(values: Options): void {
  const [a, b] = Array.isArray(values.of) ? values.of : [];
  if (a === undefined || b === undefined) throw new Error("levels reads two arms, each named by --of");
  for (const side of [a, b]) validateArmName(side, { allowBaselinePrefix: true });
  const rawDataset = resolve(named(values, "dataset"));
  const realDataset = existsSync(rawDataset) ? realpathSync(rawDataset) : rawDataset;
  let blindDiagnostics = false;
  for (const storeRoot of collectDatasetStoreRoots(rawDataset, realDataset)) {
    const withheld = incompleteBlindConfirmSides(storeRoot);
    const registered = registeredBlindConfirmSides(storeRoot);
    for (const side of [a, b]) {
      const compId = withheldConfirmationFor(withheld, side);
      if (compId !== undefined) {
        throw new Error(
          `levels: side '${side}' belongs to incomplete blinded confirmation '${compId}'; partial grades are withheld`,
        );
      }
      if (withheldConfirmationFor(registered, side) !== undefined) blindDiagnostics = true;
    }
  }
  const salt = asString(values.salt);
  const unseal = values.unseal === true;
  if (salt === null && unseal) throw new Error("--unseal reads beside --salt");
  const storeRoot = dirname(realDataset);
  const [rawA, rawB] = [armOf(realDataset, a), armOf(realDataset, b)];
  const modernSide = (side: string, raw: Map<string, Graded>): boolean =>
    lstatSync(conditionLockPathOf(storeRoot, side), { throwIfNoEntry: false }) !== undefined ||
    hasAnyModernJudgeMeta(realDataset, side, raw.keys()) ||
    (lstatSync(join(storeRoot, "judged", side), { throwIfNoEntry: false }) !== undefined &&
      (!isContainedRealDir(storeRoot, ["judged", side]) ||
        !isPureLegacyJudgedDir(realDataset, side, join(storeRoot, "judged", side), raw)));
  let graded: { readonly a: Map<string, Graded>; readonly b: Map<string, Graded> };
  if (modernSide(a, rawA) || modernSide(b, rawB)) {
    const verA = verifiedSideGrades(storeRoot, realDataset, a, rawA, {
      requireCommitted: true,
      blindErrors: blindDiagnostics,
    });
    const verB = verifiedSideGrades(storeRoot, realDataset, b, rawB, {
      requireCommitted: true,
      blindErrors: blindDiagnostics,
    });
    if (verA.lock === null || verB.lock === null) {
      throw new Error(`levels: ${a} and ${b} require committed condition locks in modern store`);
    }
    if (
      verA.lock.condition !== verB.lock.condition ||
      verA.lock.cap !== verB.lock.cap ||
      (verA.lock.scorerCommit ?? null) !== (verB.lock.scorerCommit ?? null) ||
      (verA.lock.judgeHash ?? null) !== (verB.lock.judgeHash ?? null)
    ) {
      throw new Error(
        `levels: ${a} and ${b} have disagreeing condition, cap, scorer revision, or judge evaluator locks`,
      );
    }
    const shared = [...verA.grades.keys()].filter((task) => verB.grades.has(task));
    for (const task of shared) {
      const [rA, rB] = [verA.lock.rubrics?.[task], verB.lock.rubrics?.[task]];
      const [iA, iB] = [verA.lock.inputs?.[task], verB.lock.inputs?.[task]];
      if (
        !isString(rA) ||
        !CANONICAL_HARNESS_DIGEST.test(rA) ||
        rA !== rB ||
        !isString(iA) ||
        !CANONICAL_HARNESS_DIGEST.test(iA) ||
        iA !== iB
      ) {
        throw new Error(`levels: ${a} and ${b} disagree on committed rubric or input hashes for ${task}`);
      }
    }
    graded = { a: verA.grades, b: verB.grades };
  } else {
    graded = { a: rawA, b: rawB };
  }
  const part = isString(values.tasks) ? partOf(graded.a, graded.b, tasksOf(values.tasks, [])) : graded;
  console.log(levelLines({ label: { a, b }, ...part, salt, unseal, blind: blindDiagnostics }).join("\n"));
}

async function main(args: readonly string[]): Promise<void> {
  const [verb, ...rest] = args;
  const { values } = parseArgs({ args: [...rest], options: OPTIONS, strict: true });
  if (verb === "plan") {
    console.log((await planOf(values)).join("\n"));
  } else if (verb === "run") {
    await runTerms(values);
  } else if (verb === "read") {
    console.log(
      readLines(resolve(named(values, "out")), named(values, "id"), {
        unblind: values.unblind === true,
      }).join("\n"),
    );
  } else if (verb === "rejudge") {
    await rejudge(values);
  } else if (verb === "agree") {
    const [a = "", b = ""] = values.of ?? [];
    const cap = capName(values);
    const jb = isString(values.jb) ? resolve(values.jb) : undefined;
    console.log(
      agreeLines(resolve(named(values, "out")), [a, b], whole(named(values, "times"), "times"), cap, jb).join(
        "\n",
      ),
    );
  } else if (verb === "derive") {
    deriveTree(
      resolve(named(values, "from")),
      resolve(named(values, "guide")),
      resolve(named(values, "into")),
    );
  } else if (verb === "levels") {
    runLevelsCommand(values);
  } else {
    throw new Error(
      "usage: compare.ts plan | run | read | rejudge | agree | derive | levels; the head of this file has each one's options",
    );
  }
}

if (import.meta.main) await main(Bun.argv.slice(2));
