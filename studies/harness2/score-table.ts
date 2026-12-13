import {
  armRubricKey,
  baselineRecordProvenanceOk,
  hasOneBefore,
  incompleteBlindConfirmSides,
  isCut,
  isScoredBenchOutcome,
  lockMatchesRecords,
  readConditionLockSnapshot,
  readJudgedStoreSnapshot,
  standaloneArmExportOk,
  uniformRuntime,
  withheldConfirmationFor,
} from "#tools/runs/bench-store.ts";
import type { BenchRecord } from "#tools/runs/bench-store.ts";
import {
  fairTasksOf,
  jsonField,
  jsonText,
  parseTasksFlag,
  readBenchJson,
  renderBenchTableLines,
} from "#tools/runs/bench-table.ts";

export { hasOneBefore };
export const fair = fairTasksOf;
export const tasksOf = parseTasksFlag;
export const field = jsonField;
export const readJson = readBenchJson;
export const text = jsonText;

function spreadFairTasks(shared: readonly string[], records: readonly BenchRecord[]): string[] {
  return fair(shared).filter((task) => !records.some((record) => record.task === task && isCut(record)));
}

export function spread(out: string, shown: readonly string[]): void {
  if (new Set(shown).size !== shown.length) {
    throw new Error(`spread: duplicate arm name in ${shown.join(", ")}`);
  }
  const withheld = incompleteBlindConfirmSides(out);
  for (const arm of shown) {
    const compId = withheldConfirmationFor(withheld, arm);
    if (compId !== undefined) {
      throw new Error(
        `spread: arm '${arm}' belongs to incomplete blinded confirmation '${compId}'; partial grades are withheld`,
      );
    }
  }
  const { records: allRecords } = readJudgedStoreSnapshot(out);
  const shownSet = new Set(shown);
  const records = allRecords.filter(
    (rec) =>
      shownSet.has(rec.arm) &&
      rec.fileMatchesTask &&
      rec.scoreValid &&
      rec.labelValid &&
      rec.buildValid &&
      rec.deliveredKnown &&
      isScoredBenchOutcome(rec) &&
      rec.peekedKnown &&
      rec.peekedCount === 0 &&
      rec.cutKnown,
  );
  if (records.length > 0 && uniformRuntime(records) === null) {
    throw new Error(`spread: disagreeing execution conditions across ${shown.join(", ")}`);
  }
  const byKey = new Map(records.map((rec) => [`${rec.arm}\0${rec.task}`, rec] as const));
  const rowOf = (label: string, task: string) => byKey.get(`${label}\0${task}`);
  const shared = [...new Set(records.map((rec) => rec.task))]
    .filter((task) => shown.every((label) => rowOf(label, task) !== undefined))
    .toSorted();
  for (const task of shared) {
    const totals = new Set(shown.map((label) => rowOf(label, task)?.total));
    if (totals.size !== 1) {
      throw new Error(`spread: ${task} has disagreeing task maxima across ${shown.join(", ")}`);
    }
  }
  const tasks = spreadFairTasks(shared, records);
  if (tasks.length === 0) throw new Error(`no fair uncut task that each of ${shown.join(", ")} scored`);
  const keys = new Set<string>();
  for (const label of shown) {
    const own = tasks.flatMap((task) => rowOf(label, task) ?? []);
    const lock = readConditionLockSnapshot(out, label);
    if (!lockMatchesRecords(lock, label, own, tasks)) {
      throw new Error(`spread: ${label} has corrupt or mismatched condition lock`);
    }
    if (!standaloneArmExportOk(out, label, own, lock !== null)) {
      throw new Error(`spread: ${label} failed export provenance verification`);
    }
    if (
      own.some(
        (rec) =>
          (rec.tier === "bareSolver" || rec.tier === "baseStarter") &&
          !baselineRecordProvenanceOk(rec, { tier: rec.tier, hasLock: lock !== null }),
      )
    ) {
      throw new Error(`spread: ${label} failed baseline provenance verification`);
    }
    const key = armRubricKey(own, lock, tasks);
    if (key === null) throw new Error(`spread: ${label} has inconsistent rubric or input provenance`);
    keys.add(key);
  }
  if (keys.size > 1) {
    throw new Error(`spread: ${shown.join(", ")} were evaluated under different rubrics or inputs`);
  }
  const pointsOf = (label: string, task: string) => rowOf(label, task)?.points ?? 0;
  const totalOf = (task: string) => rowOf(shown[0] ?? "", task)?.total ?? 0;
  const whole = tasks.reduce((all, task) => all + totalOf(task), 0);
  const sums = shown.map((label) => tasks.reduce((all, task) => all + pointsOf(label, task), 0));
  const [low, high] = [Math.min(...sums), Math.max(...sums)];
  console.log(
    `${String(shown.length)} rollouts over the ${String(tasks.length)} fair uncut tasks each scored`,
  );
  for (const [index, label] of shown.entries()) {
    console.log(`  ${label} ${String(sums[index])}/${String(whole)}`);
  }
  console.log(`  range ${String(low)} to ${String(high)} (${String(high - low)} points)`);
  const rows = tasks.map((task) => {
    const points = shown.map((label) => pointsOf(label, task));
    const mean = points.reduce((all, each) => all + each, 0) / points.length / totalOf(task);
    return { task, low: Math.min(...points), high: Math.max(...points), mean };
  });
  for (const row of rows.toSorted((a, b) => a.mean - b.mean)) {
    console.log(
      `${row.task}: ${String(row.low)} to ${String(row.high)} of ${String(totalOf(row.task))}, mean ${(100 * row.mean).toFixed(1)}%`,
    );
  }
}

export function table(out: string, named: string | undefined, shown: readonly string[] | undefined): void {
  for (const line of renderBenchTableLines(out, named, shown)) console.log(line);
}
