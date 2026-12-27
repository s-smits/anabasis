import { campaignLogs, rehearsed } from "#skills/main/logs.ts";
import { epochsOf } from "#src/campaign/climb.ts";
import { startOf } from "#src/campaign/comparison.ts";
import { judgeIn, objectiveRuleIn, type Paired, type StepTest, stepTestIn } from "#src/kernel/compare.ts";
import { familiesOf, solvesIn } from "#src/kernel/solves.ts";
import { eventsOf, type LogEvent, readCompact, TRACE_KINDS } from "#src/kernel/log.ts";
import { type ComparisonReport, lastReports, pairsReported } from "#src/kernel/reports.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "#src/meta/filesystem.ts";
import { gitText } from "#src/meta/git.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import {
  asNumber,
  asRecord,
  asStrings,
  isNumber,
  isString,
  type JsonObject,
  keyIfDefined,
  numberOf,
  textOf,
} from "#src/meta/json-shape.ts";
import { dirname } from "#src/meta/path.ts";
import { errorMessage } from "#src/meta/process.ts";
import { packOf } from "#tools/runs/registry.ts";

export interface Solve {
  readonly valid: boolean;
  readonly measure: number | null;
  readonly billed: number | null;
  readonly turns: number | null;
  readonly seconds: number | null;
}

export interface Task {
  readonly task: string;
  readonly family: string | null;
  readonly direction: "lower" | "higher" | null;
  readonly scale?: "unit";
  readonly judged?: Paired["judged"];
  readonly marked?: Paired["marked"];
  readonly retained: boolean;
  readonly old: readonly Solve[];
  readonly fresh: readonly Solve[];
}

export interface Comparison {
  readonly campaign: string;
  readonly pack: string;
  readonly opened: number;
  readonly session: string;
  readonly kind: "candidate" | "starter";
  readonly old: string;
  readonly fresh: string;
  readonly level: number;
  readonly test?: StepTest;
  readonly screened?: true;
  readonly dearer?: true;
  readonly reading: string;
  readonly tasks: readonly Task[];
  readonly aa: readonly Task[];
  readonly after: { readonly promoted: readonly string[]; readonly readings: number };
  readonly confirmed: boolean | null;
}

const AT = '{"at":"';

export function paired(task: Task): Paired {
  const { direction, scale, old, fresh } = task;
  return {
    task: task.task,
    old: old.map(({ valid }) => valid),
    fresh: fresh.map(({ valid }) => valid),
    used: { old: old.map(({ billed }) => ({ billed })), fresh: fresh.map(({ billed }) => ({ billed })) },
    ...keyIfDefined(
      "objective",
      direction === null
        ? undefined
        : {
            direction,
            ...keyIfDefined("scale", scale),
            old: old.map(({ measure }) => measure),
            fresh: fresh.map(({ measure }) => measure),
          },
    ),
    ...keyIfDefined("judged", task.judged),
    ...keyIfDefined("marked", task.marked),
  };
}

function taskOf(
  pair: Paired,
  retained: ReadonlySet<string>,
  ends: Map<string, JsonObject | null>,
  families: ReadonlyMap<string, string | null>,
): Task {
  const side = (which: "old" | "fresh"): Solve[] =>
    pair[which].map((valid, at) => {
      const end = ends.get(pair.solves?.[which][at] ?? "");
      return {
        valid,
        measure: asNumber(pair.objective?.[which][at]),
        billed: asNumber(pair.used?.[which][at]?.billed),
        turns: asNumber(end?.turns),
        seconds: asNumber(end?.seconds),
      };
    });
  return {
    task: pair.task,
    family: families.get(pair.task) ?? null,
    direction: pair.objective?.direction ?? null,
    ...keyIfDefined("scale", pair.objective?.scale),
    ...keyIfDefined("judged", pair.judged),
    ...keyIfDefined("marked", pair.marked),
    retained: retained.has(pair.task),
    old: side("old"),
    fresh: side("fresh"),
  };
}

export function selfTerms(events: readonly LogEvent[], { index, session, data }: ComparisonReport) {
  const { old, setting, solves } = data;
  const start = startOf(events, session);
  if (!isString(old) || !isString(setting) || !isNumber(solves) || solves % 2 !== 0) return null;
  return {
    sides: {
      old,
      fresh: old,
      setting,
      comparison: session,
      objective: objectiveRuleIn(data),
      judge: start === undefined ? undefined : judgeIn(start),
      halves: "mirrored" as const,
      upTo: index,
    },
    solves: solves / 2,
  };
}

export function readsStarter(events: readonly LogEvent[], { session, data }: ComparisonReport): boolean {
  return data.fresh === (startOf(events, session)?.starter ?? data.starter);
}

const flipped = <T>({ old, fresh }: { readonly old: T; readonly fresh: T }) => ({ old: fresh, fresh: old });

export const swapped = (task: Task): Task => ({
  ...task,
  ...flipped(task),
  ...keyIfDefined(
    "judged",
    task.judged && {
      weights: task.judged.weights,
      votes: task.judged.votes.map((vote) => ({
        ...flipped(vote),
        judge: -vote.judge,
        holistic: -vote.holistic,
      })),
    },
  ),
  ...keyIfDefined(
    "marked",
    task.marked && {
      code: task.marked.code && flipped(task.marked.code),
      shares: flipped(task.marked.shares),
    },
  ),
});

export const isDearer = (report: JsonObject): boolean => asRecord(report.scored)?.dearer === true;

function comparisonsIn(name: string, events: readonly LogEvent[]): Comparison[] {
  const finished = new Map(solvesIn(events).map(({ id, end }) => [id, end]));
  const opened = Date.parse(events[0]?.at ?? "");
  const reports = lastReports(events);
  const families = familiesOf(events);
  const epochs = epochsOf(events);
  const promotions = eventsOf(events, "harness.promoted").flatMap(({ index, event: { data } }) =>
    isString(data.harness) ? [{ index, harness: data.harness }] : [],
  );
  return reports.flatMap((report, at): Comparison[] => {
    const { old, fresh, reading, level } = report.data;
    const pairs = pairsReported(events, report);
    if (pairs.length === 0 || !isString(old) || !isString(fresh)) return [];
    const start = startOf(events, report.session) ?? {};
    const test = stepTestIn(start);
    const retained = new Set(asStrings(start.retained));
    const of = (pair: Paired) => taskOf(pair, retained, finished, families);
    const next = epochs.find(({ from }) => from > report.index);
    return [
      {
        campaign: name,
        pack: packOf(name),
        opened,
        session: report.session,
        kind: readsStarter(events, report) ? "starter" : "candidate",
        old,
        fresh,
        level: numberOf(level),
        ...keyIfDefined("test", test === "sign" ? ("sign" as const) : undefined),
        ...keyIfDefined("screened", report.data.screened === true ? (true as const) : undefined),
        ...keyIfDefined("dearer", isDearer(report.data) ? (true as const) : undefined),
        reading: textOf(reading),
        tasks: pairs.map(of),
        aa: pairsReported(events, report, "old").map(of),
        after: {
          promoted: promotions.filter(({ index }) => index > report.index).map(({ harness }) => harness),
          readings: reports.length - at - 1,
        },
        confirmed:
          next?.reverted !== true && next?.reference === fresh && next.starter_read !== null
            ? next.confirmed
            : null,
      },
    ];
  });
}

export function once(comparisons: readonly Comparison[]): Comparison[] {
  const copies = Map.groupBy(
    comparisons.toSorted((one, other) => one.opened - other.opened),
    ({ old, fresh, tasks }) =>
      `${old}|${fresh}|${tasks
        .map(({ task }) => task)
        .toSorted()
        .join(",")}`,
  );
  return [...copies.values()].flatMap(([first]) => first ?? []);
}

export function timeOf(from: string): number {
  const asDate = Date.parse(from);
  return Number.isNaN(asDate) ? Date.parse(gitText(".", "log", "-1", "--format=%cI", from)) : asDate;
}

export async function recordOf({
  file,
  home,
  names,
  from,
  refresh,
}: {
  readonly file: string | null;
  readonly home: string | null;
  readonly names: readonly string[];
  readonly from: number;
  readonly refresh: boolean;
}): Promise<{ comparisons: Comparison[]; unread: string[] }> {
  if (file !== null && !refresh && existsSync(file)) {
    const kept = parseJsonAs<Comparison[]>(readFileSync(file, "utf8"));
    return { comparisons: kept.filter(({ opened }) => opened >= from), unread: [] };
  }
  const comparisons: Comparison[] = [];
  const unread: string[] = [];
  for (const { name, path } of await campaignLogs(home, names, "")) {
    const head = await Bun.file(path)
      .slice(0, AT.length + 24)
      .text();
    if (!(Date.parse(head.slice(AT.length)) >= from)) continue;
    try {
      const events = readCompact(path, TRACE_KINDS);
      if (names.length > 0 || !rehearsed(events)) comparisons.push(...comparisonsIn(name, events));
    } catch (error) {
      unread.push(`${name}: ${errorMessage(error)}`);
    }
    Bun.gc(true);
  }
  if (file !== null) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(comparisons));
  }
  return { comparisons, unread };
}
