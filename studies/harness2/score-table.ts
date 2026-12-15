import { existsSync, readdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asString, isNumber, isRecord, isString } from "#src/meta/json-shape.ts";
import type { JsonObject, JsonValue } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import { isContainedRealDir, isContainedRegularFile } from "#src/meta/path-containment.ts";
import {
  CONDITION_LOCK_FILE,
  readBlindRegistry,
  withheldConfirmationFor,
} from "#tools/runs/bench-contract.ts";
import {
  conditionOf,
  criteriaOfDetails,
  formatCriteria,
  hasOneBefore,
  isTerminalSolverOutcome,
  JOBBENCH_FAIR_TASKS,
  JOBBENCH_TASKS,
  solverTierOf,
} from "#tools/runs/bench-store.ts";

export function fair(tasks: readonly string[]): string[] {
  const canonical = new Set(JOBBENCH_TASKS);
  if (tasks.length === JOBBENCH_TASKS.length && tasks.every((t) => canonical.has(t))) {
    return [...JOBBENCH_FAIR_TASKS];
  }
  return tasks.filter(hasOneBefore);
}

export function tasksOf(named: string | undefined, otherwise: readonly string[]): string[] {
  const list =
    named === undefined
      ? [...otherwise]
      : named
          .split(",")
          .map((task) => task.trim())
          .filter((task) => task !== "");
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const task of list) {
    if (seen.has(task)) duplicates.push(task);
    else seen.add(task);
  }
  if (duplicates.length > 0) {
    throw new Error(`duplicate task id(s): ${[...new Set(duplicates)].join(", ")}`);
  }
  return list;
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

export const field = (value: JsonValue | undefined, ...keys: string[]): JsonValue | undefined => {
  let at = value;
  for (const key of keys) at = isRecord(at) ? at[key] : undefined;
  return at;
};

export const readJson = (path: string): JsonValue =>
  existsSync(path) ? capturedJsonParse(readFileSync(path, "utf8")) : null;

export const text = (value: JsonValue | undefined): string =>
  isString(value) ? value : value === undefined ? "" : capturedJsonStringify(value);

function assertUnblindedArms(shown: readonly string[], blind: ReturnType<typeof readBlindRegistry>): void {
  if (new Set(shown).size !== shown.length) throw new Error("--name lists the same arm more than once");
  for (const arm of shown) {
    const withheld = withheldConfirmationFor(blind, arm);
    if (withheld !== null) {
      throw new Error(`${arm} is withheld while confirmation ${withheld} remains blinded`);
    }
  }
}

function recordsOf(out: string, shown: readonly string[] | undefined): JsonObject[] {
  const blind = readBlindRegistry(out);
  if (shown !== undefined) assertUnblindedArms(shown, blind);
  const root = join(out, "judged");
  if (!isContainedRealDir(out, root)) return [];
  const arms = (
    shown ??
    readdirSync(root, { withFileTypes: true })
      .filter((e) => !e.isSymbolicLink() && e.isDirectory())
      .map((e) => e.name)
  ).filter((arm) => withheldConfirmationFor(blind, arm) === null);
  return arms.flatMap((arm) => {
    const dir = join(root, arm);
    if (!isContainedRealDir(root, dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith(".json") && name !== CONDITION_LOCK_FILE)
      .flatMap((name) => {
        const full = join(dir, name);
        if (!isContainedRegularFile(dir, full)) return [];
        const record = readJson(full);
        return isRecord(record) ? [record] : [];
      });
  });
}

const cuts = (record: JsonObject | undefined): number => (Array.isArray(record?.cut) ? record.cut.length : 0);
const isScoredRow = (record: JsonObject | undefined): boolean =>
  record?.delivered !== false || isTerminalSolverOutcome(record.terminalOutcome);

const uncutOf = (tasks: readonly string[], records: readonly JsonObject[]): string[] =>
  fair(tasks).filter(
    (task) =>
      !records.some(
        (record) => record.task === task && isScoredRow(record) && (record.cut === null || cuts(record) > 0),
      ),
  );

const indexRecords = (records: readonly JsonObject[]) =>
  new Map(records.toReversed().map((r) => [`${text(r.arm)}\0${text(r.task)}`, r] as const));

const armTag = (arm: string, held: readonly JsonObject[]): string => {
  const runtimes = [...new Set(held.map(conditionOf))].toSorted();
  const buildOfValue = field(held[0]?.build, "of");
  const tier = solverTierOf({ arm, buildOf: asString(buildOfValue) });
  const cutTasks = held.filter((row) => isScoredRow(row) && (row.cut === null || cuts(row) > 0)).length;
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

export function spread(out: string, shown: readonly string[]): void {
  assertUnblindedArms(shown, readBlindRegistry(out));
  const store = recordsOf(out, undefined);
  const byKey = indexRecords(store);
  const rowOf = (label: string, task: string) => byKey.get(`${label}\0${task}`);
  const held = [...new Set(store.map((record) => text(record.task)))].toSorted();
  const tasks = uncutOf(held, store).filter((task) =>
    shown.every((label) => isNumber(rowOf(label, task)?.points)),
  );
  if (tasks.length === 0) throw new Error(`no fair uncut task that each of ${shown.join(", ")} scored`);
  const pointsOf = (label: string, task: string) => Number(rowOf(label, task)?.points);
  const totalOf = (task: string) => Number(rowOf(shown[0] ?? "", task)?.total);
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

function summarizeArmRow(
  arm: string,
  held: readonly JsonObject[],
  width: number,
  criteria: (rows: readonly JsonObject[]) => string,
): string {
  const money = (value: number | null): string => (value === null ? "?" : value.toFixed(2));
  const sumNumbers = (values: Iterable<JsonValue | undefined>): number | null => {
    let all = 0;
    for (const value of values) {
      if (!isNumber(value)) return null;
      all += value;
    }
    return all;
  };
  const sum = (key: string): number | null => sumNumbers(held.map((row) => row[key]));
  const builds = new Map(
    held.map((row) => [text(field(row.build, "of") ?? row.task), field(row.build, "usd")] as const),
  );
  const build = sumNumbers(builds.values());
  const [points, total, solve] = [sum("points"), sum("total"), sum("solveUsd")];
  const [judgeUsd, seconds] = [sum("judgeUsd"), sum("seconds")];
  const system = build === null || solve === null ? null : build + solve;
  const share = points === null || total === null || total === 0 ? "?" : ((100 * points) / total).toFixed(1);
  return `  ${arm.padEnd(width)} score ${String(points)}/${String(total)} (${share}%) criteria ${criteria(held)} system ${money(system)} (build ${money(build)}, solve ${money(solve)}) judge ${money(judgeUsd)} solve hours ${seconds === null ? "?" : (seconds / 3600).toFixed(2)} [${armTag(arm, held)}]`;
}

export function table(out: string, named: string | undefined, shown: readonly string[] | undefined): void {
  const records = recordsOf(out, shown);
  const byKey = indexRecords(records);
  const arms = [...new Set(records.map((record) => text(record.arm)))].toSorted();
  const tasks = tasksOf(named, [...new Set(records.map((record) => text(record.task)))].toSorted());
  const width = Math.max(10, ...arms.map((arm) => arm.length));
  const [uncut, dataset] = [uncutOf(tasks, records), join(out, "dataset")];
  const detailTotals = new Map<string, readonly [number | null, number | null]>();
  const rowCriteria = (row: JsonObject): readonly [number | null, number | null] => {
    if (isNumber(row.criteriaPassed) && isNumber(row.criteriaTotal)) {
      return [row.criteriaPassed, row.criteriaTotal];
    }
    const [task, label] = [text(row.task), text(row.label)];
    const key = `${task}\0${label}`;
    const cached = detailTotals.get(key);
    if (cached !== undefined) return cached;
    const totals = criteriaOfDetails(dataset, task, label);
    detailTotals.set(key, totals);
    return totals;
  };
  const criteria = (rows: readonly JsonObject[]): string =>
    formatCriteria(
      rows.map((row) => {
        const [criteriaPassed, criteriaTotal] = rowCriteria(row);
        return { criteriaPassed, criteriaTotal };
      }),
    );
  for (const [title, set] of [
    ["all", tasks],
    ["fair", fair(tasks)],
    ["fair uncut", uncut],
  ] as const) {
    console.log(`${title} ${set.length}`);
    for (const arm of arms) {
      const held = set.flatMap((task) => {
        const row = byKey.get(`${arm}\0${task}`);
        return row === undefined ? [] : [row];
      });
      if (held.length < set.length) {
        console.log(`  ${arm.padEnd(width)} ${held.length} of ${set.length} tasks scored`);
        continue;
      }
      console.log(summarizeArmRow(arm, held, width, criteria));
    }
  }
  for (const task of tasks) {
    const cells = arms.flatMap((arm) => {
      const row = byKey.get(`${arm}\0${task}`);
      const peeked = Array.isArray(row?.peeked) && row.peeked.length > 0 ? " PEEKED" : "";
      const cut = cuts(row) > 0 ? ` CUT ${String(cuts(row))}` : "";
      const undelivered = row?.delivered === false ? " UNDELIVERED" : "";
      return row === undefined
        ? []
        : [`${arm} ${text(row.points)}/${text(row.total)}${peeked}${cut}${undelivered}`];
    });
    if (cells.length > 0) console.log(`${task}: ${cells.join(", ")}`);
  }
}
