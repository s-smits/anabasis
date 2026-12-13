import { existsSync, lstatSync, readdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asString, isNumber, isRecord, isString } from "#src/meta/json-shape.ts";
import type { JsonObject, JsonValue } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import { baselineRecordProvenanceOk, isContainedRealDir, isContainedRegularFile } from "./bench-contract.ts";
import {
  conditionOf,
  criteriaOfDetails,
  formatCriteria,
  hasOneBefore,
  incompleteBlindConfirmSides,
  isJobBenchTaskList,
  isRegularFileNoSymlink,
  isScoredBenchOutcome,
  isVerifiedTerminalUndelivered,
  JOBBENCH_CANONICAL_MAX,
  JOBBENCH_FAIR_TASKS,
  judgedFilesByArm,
  localExportProvenanceMatches,
  lockMatchesRecords,
  pairedArmsOf,
  pairLocksConsistent,
  parseBenchRecordFromRaw,
  readConditionLockSnapshot,
  readJudgedStore,
  registeredBlindConfirmSides,
  solverTierOf,
  standaloneArmExportOk,
  withheldConfirmationFor,
} from "./bench-store.ts";
import type { BenchRecord, PairFilter } from "./bench-store.ts";

export { parseProbeOutput, PROBE_SCRIPT } from "./bench-probe.ts";

const JOBBENCH_FAIR_SET: ReadonlySet<string> = new Set(JOBBENCH_FAIR_TASKS);

export const fairTasksOf = (tasks: readonly string[]): string[] =>
  tasks.filter((task) =>
    JOBBENCH_CANONICAL_MAX.has(task) ? JOBBENCH_FAIR_SET.has(task) : hasOneBefore(task),
  );

export const parseTasksFlag = (named: string | undefined, otherwise: readonly string[]): string[] => {
  const tasks =
    named === undefined
      ? [...otherwise]
      : named
          .split(",")
          .map((task) => task.trim())
          .filter((task) => task !== "");
  if (new Set(tasks).size !== tasks.length) {
    throw new Error(`duplicate tasks in --tasks: ${named ?? tasks.join(",")}`);
  }
  return tasks;
};

export const jsonField = (value: JsonValue | undefined, ...keys: string[]): JsonValue | undefined => {
  let at = value;
  for (const key of keys) at = isRecord(at) ? at[key] : undefined;
  return at;
};

export const readBenchJson = (path: string): JsonValue =>
  existsSync(path) ? capturedJsonParse(readFileSync(path, "utf8")) : null;

export const jsonText = (value: JsonValue | undefined): string =>
  isString(value) ? value : value === undefined ? "" : capturedJsonStringify(value);

function recordsOf(out: string, shown: readonly string[] | undefined): JsonObject[] {
  const root = join(out, "judged");
  const dataset = join(out, "dataset");
  if (!isContainedRealDir(out, ["judged"])) return [];
  const arms =
    shown ??
    readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name);
  return arms.flatMap((arm) => {
    const armDir = join(root, arm);
    if (shown !== undefined && lstatSync(armDir, { throwIfNoEntry: false }) === undefined) {
      throw new Error(`ENOENT: no such judged arm directory '${armDir}'`);
    }
    if (!isContainedRealDir(out, ["judged", arm])) return [];
    const lock = readConditionLockSnapshot(out, arm);
    const hasLock = lock !== null;
    const accepted: { readonly raw: JsonObject; readonly parsed: BenchRecord }[] = [];
    let invalidFile = false;
    for (const name of readdirSync(join(root, arm)).filter((file) => file.endsWith(".json"))) {
      if (!isContainedRegularFile(out, ["judged", arm, name])) {
        invalidFile = true;
        continue;
      }
      const fullPath = join(root, arm, name);
      const record = readBenchJson(fullPath);
      if (!isRecord(record)) {
        invalidFile = true;
        continue;
      }
      const parsed = parseBenchRecordFromRaw(arm, name, record, { datasetDir: dataset, hasLock });
      const badExplicitOutcome =
        record.delivered === false &&
        record.terminalOutcome !== undefined &&
        !isVerifiedTerminalUndelivered(record);
      const modernRow = hasLock || parsed?.rubricHash !== null;
      const outcomeOk =
        !badExplicitOutcome &&
        (!modernRow || (parsed?.deliveredKnown === true && isScoredBenchOutcome(parsed)));
      if (
        parsed?.fileMatchesTask === true &&
        parsed.scoreValid &&
        parsed.labelValid &&
        parsed.buildValid &&
        outcomeOk
      ) {
        accepted.push({ raw: record, parsed });
      } else {
        invalidFile = true;
      }
    }
    if (accepted.length === 0 || (hasLock && invalidFile)) return [];
    const parsedRows = accepted.map(({ parsed }) => parsed);
    const tasks = parsedRows.map(({ task }) => task);
    if (!lockMatchesRecords(lock, arm, parsedRows, tasks)) return [];
    if (!standaloneArmExportOk(out, arm, parsedRows, hasLock)) return [];
    const badBaseline = parsedRows.some(
      (rec) =>
        (rec.tier === "bareSolver" || rec.tier === "baseStarter") &&
        !baselineRecordProvenanceOk(rec, { tier: rec.tier, hasLock }),
    );
    if (badBaseline) return [];
    return accepted.map(({ raw }) => raw);
  });
}

const cutsOf = (record: JsonObject | undefined): number =>
  Array.isArray(record?.cut) ? record.cut.length : 0;

const cutUnknownOrCut = (record: JsonObject | undefined): boolean =>
  record !== undefined && record.delivered !== false && (!Array.isArray(record.cut) || record.cut.length > 0);

const uncutTasksOf = (tasks: readonly string[], records: readonly JsonObject[]): string[] =>
  fairTasksOf(tasks).filter(
    (task) => !records.some((record) => record.task === task && cutUnknownOrCut(record)),
  );

const indexRecords = (records: readonly JsonObject[]) =>
  new Map(records.toReversed().map((r) => [`${jsonText(r.arm)}\0${jsonText(r.task)}`, r] as const));

const isScoredRaw = (row: JsonObject): boolean =>
  row.delivered !== false || isVerifiedTerminalUndelivered(row);

const armTag = (arm: string, held: readonly JsonObject[], blinded: boolean): string => {
  const runtimes = [...new Set(held.map(conditionOf))].toSorted();
  const buildOfValue = asString(jsonField(held[0]?.build, "of"));
  const rawTier = solverTierOf({ arm, buildOf: buildOfValue });
  const tierValid =
    rawTier === "builtSolver" ||
    held.every((row) =>
      baselineRecordProvenanceOk(
        {
          buildOf: asString(jsonField(row.build, "of")),
          harness: asString(row.harness) ?? "",
          portableHarness: asString(row.portableHarness),
          runtime: conditionOf(row),
          rubricHash: asString(row.rubricHash),
        },
        { tier: rawTier },
      ),
    );
  const tier = blinded ? "blinded" : tierValid ? rawTier : "builtSolver";
  const cutTasks = held.filter(cutUnknownOrCut).length;
  const peekTasks = held.filter((row) => Array.isArray(row.peeked) && row.peeked.length > 0).length;
  const undelivered = held.filter((row) => row.delivered === false).length;
  return [
    runtimes.join("+"),
    tier,
    ...(cutTasks > 0 ? [`cut ${String(cutTasks)}`] : []),
    ...(peekTasks > 0 ? [`PEEKED ${String(peekTasks)}`] : []),
    ...(undelivered > 0 ? [`undelivered ${String(undelivered)}`] : []),
  ].join(", ");
};

function summarizeArmRow(
  arm: string,
  held: readonly JsonObject[],
  width: number,
  criteria: (rows: readonly JsonObject[]) => string,
  blinded = false,
): string {
  const money = (value: number | null): string => (value === null ? "?" : value.toFixed(2));
  const sumNumbers = (values: Iterable<JsonValue | undefined>): number | null => {
    let all = 0;
    for (const value of values) {
      if (!isNumber(value) || !Number.isFinite(value) || value < 0) return null;
      all += value;
    }
    return all;
  };
  const scored = held.filter(isScoredRaw);
  const sum = (rows: readonly JsonObject[], key: string): number | null =>
    sumNumbers(rows.map((row) => row[key]));
  const builds = new Map<string, JsonValue | undefined>();
  if (!blinded) {
    for (const row of held) {
      const key = jsonText(jsonField(row.build, "of") ?? row.task);
      const usd = jsonField(row.build, "usd");
      if (builds.has(key)) {
        const prev = builds.get(key);
        if (isNumber(prev) && isNumber(usd) && Math.abs(prev - usd) > 1e-6) {
          throw new Error(
            `arm '${arm}': conflicting build.usd for '${key}' (${String(prev)} vs ${String(usd)})`,
          );
        }
        if (prev !== usd && (!isNumber(prev) || !isNumber(usd))) {
          throw new Error(`arm '${arm}': conflicting build.usd for '${key}'`);
        }
      } else {
        builds.set(key, usd);
      }
    }
  }
  const build = blinded ? null : sumNumbers(builds.values());
  const [points, total, solve] = [sum(scored, "points"), sum(scored, "total"), sum(held, "solveUsd")];
  const [judgeUsd, seconds] = [sum(held, "judgeUsd"), sum(held, "seconds")];
  const system = build === null || solve === null ? null : build + solve;
  const share = points === null || total === null || total === 0 ? "?" : ((100 * points) / total).toFixed(1);
  return `  ${arm.padEnd(width)} score ${String(points)}/${String(total)} (${share}%) criteria ${criteria(scored)} system ${money(system)} (build ${money(build)}, solve ${money(solve)}) judge ${money(judgeUsd)} solve hours ${seconds === null ? "?" : (seconds / 3600).toFixed(2)} [${armTag(arm, held, blinded)}]`;
}

export function renderBenchTableLines(
  out: string,
  named: string | undefined,
  shown: readonly string[] | undefined,
): string[] {
  const withheld = incompleteBlindConfirmSides(out);
  const registeredBlind = registeredBlindConfirmSides(out);
  if (shown !== undefined) {
    for (const arm of shown) {
      const compId = withheldConfirmationFor(withheld, arm);
      if (compId !== undefined) {
        throw new Error(
          `arm '${arm}' belongs to incomplete blinded confirmation '${compId}'; partial grades are withheld until all confirmation rollouts finish`,
        );
      }
    }
  }
  const records = recordsOf(out, shown).filter(
    (record) => withheldConfirmationFor(withheld, jsonText(record.arm)) === undefined,
  );
  const hiddenSides =
    shown !== undefined
      ? []
      : [...withheld.entries()]
          .filter(([side]) => existsSync(join(out, "judged", side)))
          .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const byKey = indexRecords(records);
  const arms = [...new Set(records.map((record) => jsonText(record.arm)))].toSorted();
  const tasks = parseTasksFlag(
    named,
    [...new Set(records.map((record) => jsonText(record.task)))].toSorted(),
  );
  const width = Math.max(10, ...arms.map((arm) => arm.length));
  const [uncut, dataset] = [uncutTasksOf(tasks, records), join(out, "dataset")];
  const detailTotals = new Map<string, readonly [number | null, number | null]>();
  const rowCriteria = (row: JsonObject): readonly [number | null, number | null] => {
    const [task, label, arm] = [jsonText(row.task), jsonText(row.label), jsonText(row.arm)];
    const evalLabel = arm === "" ? undefined : `${arm}__${task.replace("/", "__")}`;
    const key = `${task}\0${evalLabel ?? label}`;
    let totals = detailTotals.get(key);
    if (totals === undefined) {
      totals = criteriaOfDetails(dataset, task, label, evalLabel);
      detailTotals.set(key, totals);
    }
    if (totals[0] !== null && totals[1] !== null) return totals;
    if (isNumber(row.criteriaPassed) && isNumber(row.criteriaTotal)) {
      return [row.criteriaPassed, row.criteriaTotal];
    }
    return totals;
  };
  const criteria = (rows: readonly JsonObject[]): string =>
    formatCriteria(
      rows.map((row) => {
        const [criteriaPassed, criteriaTotal] = rowCriteria(row);
        return { criteriaPassed, criteriaTotal };
      }),
    );
  const lines: string[] = [];
  for (const [title, set] of [
    ["all", tasks],
    ["fair", fairTasksOf(tasks)],
    ["fair uncut", uncut],
  ] as const) {
    lines.push(`${title} ${set.length}`);
    for (const arm of arms) {
      const held = set.flatMap((task) => {
        const row = byKey.get(`${arm}\0${task}`);
        return row === undefined ? [] : [row];
      });
      if (held.length < set.length) {
        lines.push(`  ${arm.padEnd(width)} ${held.length} of ${set.length} tasks scored`);
        continue;
      }
      const blinded = withheldConfirmationFor(registeredBlind, arm) !== undefined;
      lines.push(summarizeArmRow(arm, held, width, criteria, blinded));
    }
  }
  for (const task of tasks) {
    const cells = arms.flatMap((arm) => {
      const row = byKey.get(`${arm}\0${task}`);
      const peeked = Array.isArray(row?.peeked) && row.peeked.length > 0 ? " PEEKED" : "";
      const cut =
        row?.delivered !== false && !Array.isArray(row?.cut)
          ? " CUT ?"
          : cutsOf(row) > 0
            ? ` CUT ${String(cutsOf(row))}`
            : "";
      const undelivered = row?.delivered === false ? " UNDELIVERED" : "";
      return row === undefined
        ? []
        : [`${arm} ${jsonText(row.points)}/${jsonText(row.total)}${peeked}${cut}${undelivered}`];
    });
    if (cells.length > 0) lines.push(`${task}: ${cells.join(", ")}`);
  }
  if (hiddenSides.length > 0) {
    lines.push(
      `withheld (incomplete blinded confirmation): ${hiddenSides.map(([side, compId]) => `${side} (${compId})`).join(", ")}`,
    );
  }
  return lines;
}

function scoredCovers(
  store: string,
  file: string,
  arms: readonly [string, string],
  requiredTasks: readonly string[] | undefined,
): boolean {
  const scoredDir = lstatSync(join(store, "scored"), { throwIfNoEntry: false });
  if (scoredDir === undefined || scoredDir.isSymbolicLink() || !scoredDir.isDirectory()) return false;
  if (!isRegularFileNoSymlink(file)) return false;
  const expected = renderBenchTableLines(store, requiredTasks?.join(","), arms).join("\n");
  return readFileSync(file, "utf8").trimEnd() === expected;
}

export function completedBenchPairs(
  store: string,
  requiredTasks?: readonly string[],
  filter: PairFilter = {},
): { readonly label: string; readonly baseline: string }[] {
  const byArmFiles = judgedFilesByArm(store);
  const canonical = isJobBenchTaskList(requiredTasks);
  const effective: PairFilter = {
    requireSameRuntime: true,
    ...(canonical
      ? {
          runtimePrefix: "pi-durable",
          baselineTier: "bareSolver",
          canonicalTotals: JOBBENCH_CANONICAL_MAX,
          requireExactTasks: true,
          requireDeliveredFlag: true,
          requireCleanMetadata: true,
        }
      : requiredTasks === undefined
        ? {}
        : { requireExactTasks: true, requireDeliveredFlag: true }),
    ...filter,
    ...(requiredTasks === undefined ? {} : { requiredTasks }),
  };
  const withheld = registeredBlindConfirmSides(store);
  const records = readJudgedStore(store).filter(
    (rec) => withheldConfirmationFor(withheld, rec.arm) === undefined,
  );
  const validByArm = Map.groupBy(records, ({ arm }) => arm);
  return pairedArmsOf(records, effective)
    .filter((pair) => {
      if (!pairLocksConsistent(store, pair)) return false;
      if (!localExportProvenanceMatches(store, pair, effective.requireCleanMetadata === true)) return false;
      const ownFiles = byArmFiles.get(pair.arm) ?? [];
      const baseFiles = byArmFiles.get(pair.baselineArm) ?? [];
      const ownValid = validByArm.get(pair.arm) ?? [];
      const baseValid = validByArm.get(pair.baselineArm) ?? [];
      if (ownValid.length !== ownFiles.length || baseValid.length !== baseFiles.length) return false;
      if (ownValid.length !== pair.sharedTasks.length || baseValid.length !== pair.sharedTasks.length) {
        return false;
      }
      return !scoredCovers(
        store,
        join(store, "scored", `${pair.arm}.txt`),
        [pair.arm, pair.baselineArm],
        requiredTasks,
      );
    })
    .map(({ arm, baselineArm }) => ({ label: arm, baseline: baselineArm }))
    .toSorted((a, b) => a.label.localeCompare(b.label));
}
