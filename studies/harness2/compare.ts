#!/usr/bin/env bun
import { minUnanimousTasks, sizeLines } from "#src/kernel/compare.ts";
import { AGENT_DIR, GUIDE_FILE } from "#src/meta/bundle-layout.ts";
import { sha256 } from "#src/meta/digest.ts";
import {
  assertContainedNoSymlink,
  cpSync,
  existsSync,
  isContainedRealDir,
  isContainedRegularFile,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  replaceFile,
  withFileLock,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import {
  isBoolean,
  isNumber,
  isRecord,
  isString,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
} from "#src/meta/json-shape.ts";
import { basename, dirname, isSafePathSegment, join, resolve } from "#src/meta/path.ts";
import { errorMessage, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { modelNamed } from "#tools/campaign/campaign.ts";
import { readBlindRegistry, readConditionLock } from "#tools/runs/bench-contract.ts";
import {
  type BenchRecord,
  hasOneBefore,
  isScoredBenchOutcome,
  JOBBENCH_TASKS,
  readJudgedStoreSnapshot,
} from "#tools/runs/bench-store.ts";
import { HARNESS_DIR, harnessExportDigest } from "../shared/bundle.ts";
import {
  DEFAULT_JUDGE_EFFORT,
  DEFAULT_JUDGE_MODEL,
  JUDGE_EFFORTS,
  judgeHashOf,
  parseJudgeEffort,
  validateJudgeModel,
} from "./judge.ts";
import { armOf, bothWays, type Graded, levelLines, partOf } from "./levels.ts";
import { capOf, keyOf, score, type Values } from "./score.ts";
import { assertUnblinded, redactBlindText, tasksOf } from "./score-table.ts";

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
  "max-usd": { type: "string" },
  solver: { type: "string" },
  effort: { type: "string" },
  "external-web-search": { type: "boolean" },
  "judge-model": { type: "string" },
  "judge-effort": { type: "string" },
  unblind: { type: "boolean" },
  unseal: { type: "boolean" },
  from: { type: "string" },
  guide: { type: "string" },
  into: { type: "string" },
  "dry-run": { type: "boolean" },
  yes: { type: "boolean" },
} as const;
const AT_ONCE = 3;
const MEASURE = "points";
const LEVEL = 0.02;
const SEALED_FILE = "sealed-professions.json";
const DEFAULT_BASELINE = "pi:base";
const PI_TREE = "pi:tree:";

interface ExecutionTerms {
  readonly solver?: string;
  readonly effort?: string;
  readonly judgeModel?: string;
  readonly judgeEffort?: string;
  readonly webSearch?: boolean;
}

export interface Terms extends ExecutionTerms {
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
  readonly sealedProfessions?: readonly string[];
}

interface Planned extends ExecutionTerms {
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
}

type Options = Readonly<Record<string, string | boolean | string[] | undefined>>;
const optStr = (value: unknown) => (isString(value) ? value : undefined);
const pickExec = (raw: Options & Partial<ExecutionTerms>, defaultWeb?: boolean): ExecutionTerms => ({
  ...keyIfDefined("solver", optStr(raw.solver)),
  ...keyIfDefined("effort", optStr(raw.effort)),
  ...keyIfDefined("judgeModel", optStr(raw.judgeModel ?? raw["judge-model"])),
  ...keyIfDefined("judgeEffort", optStr(raw.judgeEffort ?? raw["judge-effort"])),
  ...keyIfDefined(
    "webSearch",
    isBoolean(raw.webSearch) ? raw.webSearch : raw["external-web-search"] === true ? true : defaultWeb,
  ),
});
const pickExecJson = (raw: JsonObject): ExecutionTerms => ({
  ...keyIfDefined("solver", optStr(raw.solver)),
  ...keyIfDefined("effort", optStr(raw.effort)),
  ...keyIfDefined("judgeModel", optStr(raw.judgeModel)),
  ...keyIfDefined("judgeEffort", optStr(raw.judgeEffort)),
  ...keyIfDefined("webSearch", isBoolean(raw.webSearch) ? raw.webSearch : undefined),
});

const inHashOrder = <T>(items: readonly T[], keyed: (item: T) => string): T[] =>
  items
    .map((item) => ({ item, order: sha256(keyed(item)) }))
    .toSorted((one, other) => one.order.localeCompare(other.order))
    .map(({ item }) => item);
const professionOf = (task: string): string => task.split("/")[0] ?? "";
const armTag = (side: string): string => side.replace(/r\d+$/u, "");
const folderOf = (out: string, id: string): string => {
  if (!isSafePathSegment(id)) throw new Error(`invalid comparison id '${id}'`);
  return assertContainedNoSymlink(out, join(out, "comparisons", id));
};
const writePrettyJson = (file: string, value: JsonValue): void =>
  replaceFile(file, `${capturedJsonStringify(value, null, 2)}\n`);

const owes = (arm: string | undefined, task: string): boolean => arm !== "heldout" || hasOneBefore(task);

export function benchmarkTasks(jb: string): string[] {
  const tasksRoot = join(jb, "dataset", "main");
  return readdirSync(tasksRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((profession) =>
      readdirSync(join(tasksRoot, profession.name))
        .filter((task) => existsSync(join(tasksRoot, profession.name, task, "RUBRICS.json")))
        .map((task) => `${profession.name}/${task}`),
    );
}

export const defaultCount = (tasks: number): number => Math.ceil((tasks * 3) / 50) * 5;

export function drawTasks(
  all: readonly string[],
  burned: readonly string[],
  count: number,
  salt: string,
): string[] {
  const closed = new Set(burned.map(professionOf));
  const open = [...new Set(all.map(professionOf))].filter((profession) => !closed.has(profession));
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
  exclude: ReadonlySet<string> = new Set(),
): { sides: string[]; key: Map<string, string> } {
  if (new Set(arms).size !== arms.length) {
    throw new Error("an arm is named twice; --repeats gives an arm two sides");
  }
  const usedTags = new Set<string>();
  const key = new Map<string, string>();
  const rawSides: string[] = [];
  for (const arm of arms) {
    for (;;) {
      const tag = `x${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
      const armSides = Array.from({ length: repeats }, (_, index) => `${tag}r${String(index + 1)}`);
      if (!usedTags.has(tag) && armSides.every((side) => !exclude.has(side))) {
        usedTags.add(tag);
        key.set(tag, arm);
        rawSides.push(...armSides);
        break;
      }
    }
  }
  const sides = rawSides
    .map((side) => ({ side, order: crypto.randomUUID() }))
    .toSorted((a, b) => a.order.localeCompare(b.order))
    .map(({ side }) => side);
  return { sides, key };
}

export function blocksOf(terms: Pick<Terms, "tasks" | "sides" | "salt">): { task: string; side: string }[] {
  return inHashOrder(terms.tasks, (task) => `${terms.salt}\n${task}`).flatMap((task) =>
    inHashOrder(terms.sides, (side) => `${terms.salt}\n${task}\n${side}`).map((side) => ({ task, side })),
  );
}

function perRollout(out: string): { usd: number; records: number } | null {
  const root = join(out, "judged");
  if (!isContainedRealDir(out, root)) return null;
  const paid = readdirSync(root, { withFileTypes: true })
    .filter((e) => !e.isSymbolicLink() && e.isDirectory())
    .flatMap((arm) =>
      readdirSync(join(root, arm.name))
        .filter((f) => f.endsWith(".json") && f !== ".condition.json")
        .map((name) => join(root, arm.name, name)),
    )
    .flatMap((file) => {
      if (!isContainedRegularFile(root, file)) return [];
      const record = capturedJsonParse(readFileSync(file, "utf8"));
      return isRecord(record) && isNumber(record.solveUsd) && record.solveUsd > 0 && isNumber(record.judgeUsd)
        ? [record.solveUsd + record.judgeUsd]
        : [];
    });
  if (paid.length === 0) return null;
  return { usd: paid.reduce((sum, usd) => sum + usd, 0) / paid.length, records: paid.length };
}

function readSealed(out: string): string[] {
  const file = join(out, SEALED_FILE);
  if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return [];
  if (!isContainedRegularFile(out, file)) {
    throw new Error(`${file} must be a regular file inside ${out}`);
  }
  const parsed = capturedJsonParse(readFileSync(file, "utf8"));
  if (!Array.isArray(parsed) || !parsed.every(isString)) {
    throw new Error(`${file} must hold a JSON array of sealed profession names`);
  }
  return parsed.toSorted();
}

function commitTerms(
  out: string,
  folder: string,
  terms: Terms,
  key: ReadonlyMap<string, string>,
  sealedProfessions: readonly string[] | undefined,
): void {
  const writeFiles = (): void => {
    if (existsSync(folder)) throw new Error(`${folder} is there already; terms are fixed once`);
    if (sealedProfessions !== undefined) {
      const target = assertContainedNoSymlink(out, join(out, SEALED_FILE));
      const prior = new Set(readSealed(out));
      const reused = sealedProfessions.filter((profession) => prior.has(profession));
      if (reused.length > 0) {
        throw new Error(`already sealed in a prior confirmation: ${reused.join(", ")}`);
      }
      const merged = [...new Set([...prior, ...sealedProfessions])].toSorted();
      mkdirSync(out, { recursive: true });
      writePrettyJson(target, merged);
    }
    mkdirSync(folder, { recursive: true });
    const termsBody = `${capturedJsonStringify(terms, null, 2)}\n`;
    replaceFile(join(folder, "terms.json"), termsBody);
    replaceFile(join(folder, "terms.sha256"), `${sha256(termsBody)}\n`);
    writePrettyJson(join(folder, "key.json"), Object.fromEntries(key));
  };
  if (sealedProfessions !== undefined) withFileLock(join(out, ".sealed.lock"), writeFiles);
  else writeFiles();
}

export function fixTerms(planned: Planned): string[] {
  const { out, id, arms, repeats, salt, prediction, tasks, burned, baseline, minGain, confirm, ...rawExec } =
    planned;
  const exec = pickExec({ ...rawExec });
  const folder = folderOf(out, id);
  if (existsSync(folder)) throw new Error(`${folder} is there already; terms are fixed once`);
  if (tasks.length === 0) throw new Error("comparison needs at least one task");
  const dupes = [...new Set(tasks.filter((task, at) => tasks.indexOf(task) !== at))];
  if (dupes.length > 0) throw new Error(`duplicate task id(s): ${dupes.join(", ")}`);
  if (arms.length < 2 && repeats < 2)
    throw new Error("two arms, or one arm with --repeats 2, make a comparison");
  if (minGain !== undefined && (!Number.isFinite(minGain) || minGain < 0))
    throw new Error("--min-gain takes a number of points per task from 0");
  if (
    (exec.solver !== undefined || exec.effort !== undefined || exec.webSearch === true) &&
    arms.some((arm) => !arm.startsWith("pi:"))
  )
    throw new Error("--solver, --effort, and --external-web-search apply only to native pi: arms");
  if (exec.solver !== undefined) modelNamed(exec.solver);
  if (exec.effort !== undefined && !JUDGE_EFFORTS.has(exec.effort))
    throw new Error(`--effort takes one of ${[...JUDGE_EFFORTS.keys()].join(", ")}`);
  if (exec.judgeModel !== undefined) validateJudgeModel(exec.judgeModel);
  if (exec.judgeEffort !== undefined) parseJudgeEffort(exec.judgeEffort);
  const minTasks = minUnanimousTasks(LEVEL);
  let sealedProfessions: string[] | undefined;
  if (confirm === true) {
    if (arms.length < 2) throw new Error("confirmation compares at least two arms");
    if (repeats < 2)
      throw new Error("confirmation needs --repeats 2 or more to read A/A spread beside the comparison");
    if (minGain === undefined || minGain <= 0)
      throw new Error("confirmation fixes --min-gain above 0 points per task before any rollout");
    if (tasks.length < minTasks)
      throw new Error(
        `confirmation at level ${String(LEVEL)} needs at least ${String(minTasks)} tasks to clear even with all wins; got ${String(tasks.length)} (repeats pool per task and cannot lower task-level p)`,
      );
    sealedProfessions = [...new Set(tasks.map(professionOf))].toSorted();
  }
  const closed = new Set(burned.map(professionOf));
  const shut = tasks.filter((task) => closed.has(professionOf(task)));
  if (shut.length > 0)
    throw new Error(`in a burned profession: ${shut.join(", ")}; --burned "" reads noise on them`);
  const stored = arms.find((arm) => /^(?:sweep|again):/u.test(arm));
  if (stored !== undefined)
    throw new Error(
      `${stored} is a stored rollout, never solved afresh here; score.ts table reads it beside`,
    );
  const existingSides = new Set(readBlindRegistry(out).allSides.keys());
  const { sides, key } = sidesOf(arms, repeats, existingSides);
  const terms: Terms = {
    id,
    salt,
    tasks,
    sides,
    burned,
    primary: MEASURE,
    level: LEVEL,
    prediction,
    ...keyIfDefined("baseline", baseline),
    ...keyIfDefined("minGain", minGain),
    ...keyIfDefined("confirm", confirm === true ? true : undefined),
    ...keyIfDefined("sealedProfessions", sealedProfessions),
    ...exec,
  };
  commitTerms(out, folder, terms, key, sealedProfessions);
  const rollouts = sides.flatMap((side) => tasks.filter((task) => owes(key.get(armTag(side)), task))).length;
  const rate = perRollout(out);
  const powerLine = arms.length >= 2 ? (sizeLines(tasks.length, LEVEL)[0] ?? null) : null;
  return [
    `terms fixed in ${folder}: ${String(tasks.length)} tasks, ${String(sides.length)} sides, ${String(rollouts)} rollouts, primary ${MEASURE} at ${String(LEVEL)}${minGain === undefined ? "" : `, minGain ${String(minGain)} pts/task`}${confirm === true ? ", confirmation sealed" : ""}`,
    ...(powerLine === null ? [] : [`power: ${powerLine}`]),
    rate === null
      ? "price: this store has no record to price a rollout from"
      : `price: about ${(rate.usd * rollouts).toFixed(0)} dollars at ${rate.usd.toFixed(2)} a rollout, the mean of ${String(rate.records)} records here`,
    ...tasks.map((task) => `  ${task}`),
  ];
}

function termsIn(out: string, id: string): Terms {
  const folder = folderOf(out, id);
  const file = join(folder, "terms.json");
  if (!isContainedRegularFile(folder, file))
    throw new Error(`${file} is missing or symlinked: run plan first`);
  const rawBytes = readFileSync(file);
  const hashFile = join(folder, "terms.sha256");
  if (
    lstatSync(hashFile, { throwIfNoEntry: false }) !== undefined &&
    (!isContainedRegularFile(folder, hashFile) || readFileSync(hashFile, "utf8").trim() !== sha256(rawBytes))
  ) {
    throw new Error(`${file}: terms.sha256 mismatch (terms modified after pre-registration)`);
  }
  const held = capturedJsonParse(rawBytes.toString("utf8"));
  if (!isRecord(held)) throw new Error(`${file} holds no terms`);
  const text = (key: string): string => {
    const value = held[key];
    if (!isString(value)) throw new Error(`${file} has no ${key}`);
    return value;
  };
  const list = (key: string): string[] => {
    const value = held[key];
    if (!Array.isArray(value) || !value.every(isString)) throw new Error(`${file} has invalid ${key}`);
    return [...value];
  };
  const { level } = held;
  if (!isNumber(level)) throw new Error(`${file} has no level`);
  return {
    id: text("id"),
    salt: text("salt"),
    tasks: list("tasks"),
    sides: list("sides"),
    burned: list("burned"),
    primary: text("primary"),
    level,
    prediction: text("prediction"),
    ...keyIfDefined("baseline", isString(held.baseline) ? held.baseline : undefined),
    ...keyIfDefined("minGain", isNumber(held.minGain) ? held.minGain : undefined),
    ...keyIfDefined("confirm", held.confirm === true ? true : undefined),
    ...keyIfDefined(
      "sealedProfessions",
      Array.isArray(held.sealedProfessions) && held.sealedProfessions.every(isString)
        ? [...held.sealedProfessions]
        : undefined,
    ),
    ...pickExecJson(held),
  };
}

function armsIn(out: string, id: string): Map<string, string> {
  const folder = folderOf(out, id);
  const keyFile = join(folder, "key.json");
  if (!isContainedRegularFile(folder, keyFile)) throw new Error(`${keyFile} is missing or symlinked`);
  const key = capturedJsonParse(readFileSync(keyFile, "utf8"));
  if (!isRecord(key)) throw new Error(`${keyFile} holds no key map`);
  return new Map(Object.entries(key).flatMap(([tag, arm]) => (isString(arm) ? [[tag, arm] as const] : [])));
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

function crossSideLines(options: {
  readonly tags: readonly string[];
  readonly of: (tag: string) => readonly string[];
  readonly named: (tag: string) => string;
  readonly graded: ReadonlyMap<string, Map<string, Graded>>;
  readonly blind: boolean;
}): string[] {
  const { tags, of, named, graded, blind } = options;
  const out: string[] = [];
  for (const [index, tagA] of tags.entries()) {
    for (const tagB of tags.slice(index + 1)) {
      const sidesB = of(tagB);
      for (const [at, sideA] of of(tagA).entries()) {
        const sideB = sidesB[at];
        if (sideB === undefined) continue;
        out.push(
          "",
          ...levelLines({
            label: { a: `${named(tagA)} ${sideA}`, b: `${named(tagB)} ${sideB}` },
            a: graded.get(sideA) ?? new Map(),
            b: graded.get(sideB) ?? new Map(),
            salt: null,
            unseal: false,
            blind,
          }),
        );
      }
    }
  }
  return out;
}

function treeSecretTokens(resolved: string): string[] {
  const meta = join(resolved, "export.json");
  if (!existsSync(meta)) return [];
  try {
    const parsed = capturedJsonParse(readFileSync(meta, "utf8"));
    if (!isRecord(parsed)) return [];
    const tokens: string[] = [];
    for (const key of ["harness", "portableHarness", "campaign"] as const) {
      const value = parsed[key];
      if (!isString(value) || value.length < 3) continue;
      tokens.push(value);
      if (value.length >= 8) tokens.push(value.slice(0, 8));
    }
    return tokens;
  } catch {
    return [];
  }
}

function secretsOfArms(arms: Iterable<string>): string[] {
  const out = new Set<string>();
  const add = (value: string): void => {
    if (value.length >= 3) out.add(value);
  };
  for (const arm of arms) {
    add(arm);
    add(arm.replace(/^(?:pi:tree:|pi:|tree:|again:)/u, ""));
    const tree = treePathOf(arm);
    if (tree === undefined) continue;
    const resolved = resolve(tree);
    for (const token of [tree, resolved, basename(resolved), ...treeSecretTokens(resolved)]) add(token);
  }
  return [...out];
}

const DISQUALIFYING_FAULTS: ReadonlySet<string> = new Set([
  "invalid label",
  "missing delivered flag",
  "missing peeked field",
]);

function isValidFinalRecord(record: BenchRecord): boolean {
  return (
    record.recordValid &&
    !record.strictFaults.some((fault) => DISQUALIFYING_FAULTS.has(fault)) &&
    isScoredBenchOutcome(record) &&
    (record.delivered || record.points === 0) &&
    record.provenanceFaults.length === 0 &&
    record.peekedCount === 0
  );
}

function qualifiedSideGrades(
  out: string,
  terms: Terms,
  arms: ReadonlyMap<string, string>,
  blind: boolean,
): Map<string, Map<string, Graded>> {
  const snap = readJudgedStoreSnapshot(out, { includeBlinded: true });
  if (terms.confirm === true && snap.blind.corrupt.length > 0) {
    throw new Error(`corrupt blind metadata: ${snap.blind.corrupt.join("; ")}`);
  }
  const allowedTasks = new Set(terms.tasks);
  const dataset = join(out, "dataset");
  const judgeHashes = new Set<string>();
  const rubricByTask = new Map<string, Set<string>>();
  const bySide = new Map(
    terms.sides.map((side) => {
      const details = armOf(dataset, side, blind ? null : treePathOf(arms.get(armTag(side))));
      const own = new Map<string, Graded>();
      for (const record of snap.byArm.get(side) ?? []) {
        if (!allowedTasks.has(record.task) || !isValidFinalRecord(record)) continue;
        judgeHashes.add(record.judgeHash ?? "");
        const seenRubrics = rubricByTask.get(record.task) ?? new Set<string>();
        seenRubrics.add(record.rubricHash ?? "");
        rubricByTask.set(record.task, seenRubrics);
        const detail = details.get(record.task);
        const matchesDetail =
          detail !== undefined && detail.points === record.points && detail.most === record.total;
        own.set(record.task, {
          points: record.points,
          most: record.total,
          rubrics: matchesDetail ? detail.rubrics : [],
          shell: detail?.shell ?? null,
        });
      }
      return [side, own] as const;
    }),
  );
  if (judgeHashes.size > 1) {
    throw new Error("comparison sides use mismatched judge instruments");
  }
  const mixedRubric = [...rubricByTask].find(([, hashes]) => hashes.size > 1)?.[0];
  if (mixedRubric !== undefined) {
    throw new Error(`comparison sides use mismatched rubric hashes on ${mixedRubric}`);
  }
  return bySide;
}

export function readLines(out: string, id: string, { unblind }: { readonly unblind: boolean }): string[] {
  const terms = termsIn(out, id);
  const arms = armsIn(out, id);
  const blind = terms.confirm === true && !unblind;
  const secrets = blind ? secretsOfArms(arms.values()) : [];
  let blindFailure: string;
  try {
    const named = (tag: string): string => (unblind ? (arms.get(tag) ?? tag) : tag);
    const graded = qualifiedSideGrades(out, terms, arms, blind);
    const tags = [...new Set(terms.sides.map(armTag))].toSorted();
    const of = (tag: string) => terms.sides.filter((side) => armTag(side) === tag).toSorted();
    const grades = (sides: readonly string[]) => sides.flatMap((side) => graded.get(side) ?? []);
    const missing = terms.sides.flatMap((side) =>
      terms.tasks
        .filter((task) => owes(arms.get(armTag(side)), task) && graded.get(side)?.has(task) !== true)
        .map((task) => `${side} ${task}`),
    );
    if (terms.confirm === true && unblind && missing.length > 0) {
      throw new Error(
        `cannot --unblind confirmation ${id} while ${String(missing.length)} rollout(s) remain ungraded (${missing.slice(0, 4).join(", ")})`,
      );
    }
    const lines = [
      `comparison ${id}: primary ${terms.primary} at ${String(terms.level)}, ${String(terms.tasks.length)} tasks${terms.minGain === undefined ? "" : `, minGain ${String(terms.minGain)} pts/task`}${terms.baseline === undefined ? "" : `, baseline ${terms.baseline}`}, prediction: ${terms.prediction}`,
      `not graded yet: ${missing.join(", ") || "none"}`,
    ];
    for (const [index, rawA] of tags.entries()) {
      for (const rawB of tags.slice(index + 1)) {
        const swap =
          unblind &&
          terms.baseline !== undefined &&
          arms.get(rawA) === terms.baseline &&
          arms.get(rawB) !== terms.baseline;
        const [tagA, tagB] = swap ? [rawB, rawA] : [rawA, rawB];
        const label = { a: named(tagA), b: named(tagB) };
        const diffs = pooled(grades(of(tagA)), grades(of(tagB)));
        const note = gainNote(
          diffs,
          label,
          terms.minGain,
          unblind && terms.baseline !== undefined && arms.get(tagB) === terms.baseline
            ? "signed"
            : "magnitude",
        );
        lines.push("", `primary, each task's mean over its sides: ${bothWays(MEASURE, label, diffs)}${note}`);
      }
    }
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
          blind,
        }),
      );
    }
    lines.push(...crossSideLines({ tags, of, named, graded, blind }));
    if (terms.confirm === true && unblind) {
      const marker = join(folderOf(out, id), "unblinded.json");
      if (!existsSync(marker)) writePrettyJson(marker, { id, at: new Date().toISOString() });
    }
    return lines;
  } catch (error) {
    if (secrets.length > 0) blindFailure = redactBlindText(errorMessage(error), secrets);
    else throw error;
  }
  throw new Error(blindFailure);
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
  assertContainedNoSymlink(out, join(out, "rejudged", name, `${keyOf(task)}.json`));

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
  const from = assertContainedNoSymlink(
    dataset,
    join(dataset, task, "model_output", `${label}__${keyOf(task)}`),
  );
  const to = assertContainedNoSymlink(
    dataset,
    join(dataset, task, "model_output", `${name}__${keyOf(task)}`),
  );
  if (!existsSync(from)) throw new Error(`${from} is missing: there is no deliverable to judge again`);
  if (!existsSync(to)) cpSync(from, to, { recursive: true });
  const source = capturedJsonParse(readFileSync(join(jb, "dataset", "main", task, "RUBRICS.json"), "utf8"));
  const rubrics = isRecord(source) && Array.isArray(source.rubrics) ? source.rubrics : [];
  const chosen = indexes ?? rubrics.map((_, index) => index);
  const file = indexFile(out, name, task);
  mkdirSync(join(out, "rejudged", name), { recursive: true });
  replaceFile(
    file,
    `${capturedJsonStringify({ rubrics: chosen.map((index) => rubrics[index] ?? null), indexes: chosen })}\n`,
  );
  return file;
}

export function agreeLines(
  out: string,
  labels: readonly [string, string],
  times: number,
  cap?: string,
): string[] {
  assertUnblinded(out, labels);
  const dataset = join(out, "dataset");
  const judged = (label: string, time: number): Map<string, Map<number, number>> => {
    const name = againOf(label, time, cap);
    const scores = new Map<string, Map<number, number>>();
    for (const [task, graded] of armOf(dataset, name)) {
      const mapped: JsonValue = capturedJsonParse(readFileSync(indexFile(out, name, task), "utf8"));
      const indexes = isRecord(mapped) && Array.isArray(mapped.indexes) ? mapped.indexes : [];
      const row = new Map<number, number>();
      for (const rubric of graded.rubrics) {
        const original = indexes[rubric.index];
        if (isNumber(original)) row.set(original, rubric.score);
      }
      scores.set(task, row);
    }
    return scores;
  };
  const [a, b] = labels;
  const firsts = [armOf(dataset, a), armOf(dataset, b)] as const;
  const rounds = Array.from(
    { length: times },
    (_, index) => [judged(a, index + 1), judged(b, index + 1)] as const,
  );
  const lines: string[] = [];
  const gaps = Array.from({ length: times + 1 }, () => 0);
  let [rows, moved, split] = [0, 0, 0];
  for (const [task, graded] of firsts[0]) {
    for (const rubric of graded.rubrics) {
      const other = firsts[1].get(task)?.rubrics.find((each) => each.index === rubric.index)?.score;
      const againA = rounds.map(([one]) => one.get(task)?.get(rubric.index));
      const againB = rounds.map(([, two]) => two.get(task)?.get(rubric.index));
      if (other === undefined || againA.includes(undefined) || againB.includes(undefined)) continue;
      const [readsA, readsB] = [
        [rubric.score, ...againA],
        [other, ...againB],
      ].map((reads) => reads.map((read) => read ?? 0));
      if (readsA === undefined || readsB === undefined) continue;
      rows += 1;
      if (new Set(readsA).size > 1 || new Set(readsB).size > 1) moved += 1;
      if (readsA.every((read, at) => read !== readsB[at])) split += 1;
      for (const [at, read] of readsA.entries()) gaps[at] = (gaps[at] ?? 0) + read - (readsB[at] ?? 0);
      lines.push(
        `  ${task} rubric ${String(rubric.index)} weight ${String(rubric.weight)}: ${a} ${readsA.join(", ")}; ${b} ${readsB.join(", ")}`,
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
  const guideBytes = readFileSync(guide);
  cpSync(from, into, { recursive: true });
  writeFileSync(join(into, targetGuide), guideBytes);
  const exportedMeta = join(into, "export.json");
  if (existsSync(exportedMeta)) {
    const parsed = capturedJsonParse(readFileSync(exportedMeta, "utf8"));
    if (isRecord(parsed)) {
      const { harness: derivedFrom, exportDigest: _stale, ...rest } = parsed;
      const hDir = join(into, HARNESS_DIR);
      const nextDigest = existsSync(hDir) ? harnessExportDigest(hDir) : undefined;
      writePrettyJson(exportedMeta, {
        ...rest,
        ...keyIfDefined("derivedFrom", isString(derivedFrom) ? derivedFrom : undefined),
        ...keyIfDefined("exportDigest", nextDigest),
      });
    }
  }
  writePrettyJson(join(into, "derived.json"), { from, guide: sha256(guideBytes) });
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
const paidWith = (values: Options): Pick<Values, "out" | "jb" | "yes"> & Partial<Values> => ({
  out: resolve(named(values, "out")),
  jb: resolve(named(values, "jb")),
  yes: true,
  ...keyIfDefined("max-usd", isString(values["max-usd"]) ? values["max-usd"] : undefined),
  ...keyIfDefined("solver", isString(values.solver) ? values.solver : undefined),
  ...keyIfDefined("effort", isString(values.effort) ? values.effort : undefined),
  ...keyIfDefined("external-web-search", values["external-web-search"] === true ? true : undefined),
  ...keyIfDefined("judge-model", isString(values["judge-model"]) ? values["judge-model"] : undefined),
  ...keyIfDefined("judge-effort", isString(values["judge-effort"]) ? values["judge-effort"] : undefined),
});

async function runTerms(values: Options): Promise<void> {
  const out = resolve(named(values, "out"));
  const terms = termsIn(out, named(values, "id"));
  const arms = armsIn(out, terms.id);
  const control = {
    allowBlindSide: true,
    blindSecrets: terms.confirm === true ? secretsOfArms(arms.values()) : [],
    budgetArms: terms.sides,
    budgetTasks: terms.tasks,
  };
  const armFor = (side: string): string => {
    const arm = arms.get(armTag(side));
    if (arm === undefined) throw new Error(`${side} has no arm in the key`);
    return arm;
  };
  const sealedStr = (flag: string, given: unknown, sealed: string | undefined) => {
    const text = isString(given) ? given : undefined;
    if (sealed !== undefined && text !== undefined && text !== sealed)
      throw new Error(`${terms.id}: ${flag} ${text} disagrees with pre-registered ${sealed}`);
    return text ?? sealed;
  };
  if (terms.webSearch === false && values["external-web-search"] === true)
    throw new Error(`${terms.id}: --external-web-search disagrees with pre-registered webSearch=false`);
  const base = paidWith({
    ...values,
    solver: sealedStr("--solver", values.solver, terms.solver),
    effort: sealedStr("--effort", values.effort, terms.effort),
    "judge-model": sealedStr("--judge-model", values["judge-model"], terms.judgeModel),
    "judge-effort": sealedStr("--judge-effort", values["judge-effort"], terms.judgeEffort),
    "external-web-search": terms.webSearch ?? (values["external-web-search"] === true ? true : undefined),
  });
  for (const side of terms.sides) {
    const tasks = terms.tasks.filter((task) => owes(armFor(side), task)).join(",");
    await score({ ...base, arm: armFor(side), name: side, tasks, "dry-run": true }, control);
  }
  if (values["dry-run"] === true) return;
  if (values.yes !== true) {
    throw new Error("a comparison starts paid rollouts and judgements; --yes is the operator's word");
  }
  const hasCap = isString(values["max-usd"]) && values["max-usd"] !== "";
  const workers = hasCap ? 1 : isString(values["at-once"]) ? whole(values["at-once"], "at-once") : AT_ONCE;
  const blocks = blocksOf(terms).filter(({ task, side }) => owes(armFor(side), task));
  const queue = [...blocks];
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      if (hasCap && runtimeProcess.exitCode !== undefined && runtimeProcess.exitCode !== 0) break;
      await score(
        { ...base, arm: armFor(next.side), name: next.side, tasks: next.task, "solve-only": true },
        control,
      );
    }
  };
  await Promise.all(Array.from({ length: workers }, worker));
  for (const { task, side } of blocks) {
    if (hasCap && runtimeProcess.exitCode !== undefined && runtimeProcess.exitCode !== 0) break;
    await score({ ...base, arm: armFor(side), name: side, tasks: task }, control);
  }
}

async function rejudge(values: Options): Promise<void> {
  const labels = values.of;
  if (!Array.isArray(labels) || labels.length === 0) throw new Error("name --of");
  const out = resolve(named(values, "out"));
  const jb = resolve(named(values, "jb"));
  assertUnblinded(out, labels, "withheld for rejudge while");
  const currentHash = judgeHashOf(jb);
  let [lockedModel, lockedEffort]: [string | undefined, string | undefined] = [undefined, undefined];
  for (const label of labels) {
    const { lock } = readConditionLock(out, label);
    if (lock === null) continue;
    if (lock.judgeHash !== undefined && currentHash !== lock.judgeHash)
      throw new Error(
        `${label}: judge digest (${currentHash.slice(0, 8)}) disagrees with locked ${lock.judgeHash.slice(0, 8)}`,
      );
    const [armModel, armEffort] = [
      lock.judgeModel ?? DEFAULT_JUDGE_MODEL,
      lock.judgeEffort ?? DEFAULT_JUDGE_EFFORT,
    ];
    for (const [flag, given, want, locked] of [
      ["--judge-model", values["judge-model"], armModel, lockedModel],
      ["--judge-effort", values["judge-effort"], armEffort, lockedEffort],
    ] as const) {
      if (isString(given) && given !== want)
        throw new Error(`${label}: ${flag} ${given} disagrees with locked ${want}`);
      if (locked !== undefined && locked !== want)
        throw new Error(`${label}: locked ${flag.slice(2)} ${want} disagrees with ${locked}`);
    }
    [lockedModel, lockedEffort] = [armModel, armEffort];
  }
  const times = whole(named(values, "times"), "times");
  const salt = named(values, "salt");
  const [first = "", second = ""] = labels;
  const split = values.split === true ? splitRubrics(join(out, "dataset"), first, second) : null;
  const tasks =
    split === null
      ? tasksOf(isString(values.tasks) ? values.tasks : undefined, JOBBENCH_TASKS)
      : [...split.keys()];
  const jobs = labels.flatMap((label) =>
    tasks.flatMap((task) => Array.from({ length: times }, (_, index) => ({ label, task, time: index + 1 }))),
  );
  console.log(
    `${String(jobs.length)} judgements of ${String(tasks.length)} tasks${split === null ? "" : `, on ${String([...split.values()].flat().length)} split rubrics`}`,
  );
  if (values.yes !== true) throw new Error("judging again is paid; --yes is the operator's word");
  const base = paidWith({
    ...values,
    "judge-model": values["judge-model"] ?? lockedModel,
    "judge-effort": values["judge-effort"] ?? lockedEffort,
  });
  const cap = capName(values);
  const hasCap = isString(values["max-usd"]) && values["max-usd"] !== "";
  const control = {
    budgetArms: [...new Set(jobs.map((job) => againOf(job.label, job.time, cap)))],
    budgetTasks: tasks,
  };
  for (const { label, task, time } of inHashOrder(
    jobs,
    (j) => `${salt}\n${j.label}\n${j.task}\n${String(j.time)}`,
  )) {
    if (hasCap && runtimeProcess.exitCode !== undefined && runtimeProcess.exitCode !== 0) break;
    const rubrics = prepareAgain({
      out,
      jb,
      label,
      time,
      task,
      indexes: split?.get(task) ?? null,
      ...keyIfDefined("cap", cap),
    });
    await score(
      {
        ...base,
        arm: `again:${label}`,
        name: againOf(label, time, cap),
        tasks: task,
        rubrics,
        ...keyIfDefined("cap", cap),
      },
      control,
    );
  }
}

const canonicalArm = (arm: string): string => {
  const prefix = treePrefixOf(arm);
  return prefix === undefined ? arm : `${prefix}${resolve(arm.slice(prefix.length))}`;
};

function planOf(values: Options): string[] {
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
  const [out, salt] = [resolve(named(values, "out")), named(values, "salt")];
  const burnedGiven = tasksOf(optStr(values.burned), JOBBENCH_TASKS);
  const burned = [...burnedGiven, ...(confirm ? readSealed(out).map((p) => `${p}/task1`) : [])];
  const all = benchmarkTasks(resolve(named(values, "jb")));
  const count = isString(values.count) ? whole(values.count, "count") : defaultCount(all.length);
  const tasks = isString(values.tasks) ? tasksOf(values.tasks, []) : drawTasks(all, burned, count, salt);
  const told = fixTerms({
    out,
    id: named(values, "id"),
    arms,
    repeats: isString(values.repeats) ? whole(values.repeats, "repeats") : confirm ? 2 : 1,
    salt,
    prediction: named(values, "predict"),
    tasks,
    burned: burnedGiven,
    ...keyIfDefined("baseline", baseline),
    ...keyIfDefined("minGain", isString(values["min-gain"]) ? Number(values["min-gain"]) : undefined),
    ...keyIfDefined("confirm", confirm ? true : undefined),
    ...pickExec(values, confirm ? false : undefined),
  });
  return [
    `${String(tasks.length)} of ${String(all.length)} tasks, ${String(Math.round((100 * tasks.length) / all.length))}% of the benchmark, in ${String(new Set(tasks.map(professionOf)).size)} professions`,
    ...told,
  ];
}

async function main(args: readonly string[]): Promise<void> {
  const [verb, ...rest] = args;
  const { values } = parseArgs({ args: [...rest], options: OPTIONS, strict: true });
  if (verb === "plan") console.log(planOf(values).join("\n"));
  else if (verb === "run") await runTerms(values);
  else if (verb === "read")
    console.log(
      readLines(resolve(named(values, "out")), named(values, "id"), {
        unblind: values.unblind === true,
      }).join("\n"),
    );
  else if (verb === "rejudge") await rejudge(values);
  else if (verb === "agree") {
    const [a = "", b = ""] = values.of ?? [];
    console.log(
      agreeLines(
        resolve(named(values, "out")),
        [a, b],
        whole(named(values, "times"), "times"),
        capName(values),
      ).join("\n"),
    );
  } else if (verb === "derive")
    deriveTree(
      resolve(named(values, "from")),
      resolve(named(values, "guide")),
      resolve(named(values, "into")),
    );
  else if (verb === "levels") {
    const [a, b] = values.of ?? [];
    if (a === undefined || b === undefined) throw new Error("levels reads two arms, each named by --of");
    const dataset = resolve(named(values, "dataset"));
    assertUnblinded(dirname(dataset), [a, b]);
    const { salt = null, unseal = false } = values;
    if (salt === null && unseal) throw new Error("--unseal reads beside --salt");
    const graded = { a: armOf(dataset, a), b: armOf(dataset, b) };
    const part = isString(values.tasks) ? partOf(graded.a, graded.b, tasksOf(values.tasks, [])) : graded;
    console.log(levelLines({ label: { a, b }, ...part, salt, unseal }).join("\n"));
  } else
    throw new Error(
      "usage: compare.ts plan | run | read | rejudge | agree | derive | levels; the head of this file has each one's options",
    );
}

if (import.meta.main) await main(Bun.argv.slice(2));
