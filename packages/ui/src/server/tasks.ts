import { fixedIn, reported } from "../../../../src/campaign/comparison.ts";
import { eventsOf, readEventAt } from "../../../../src/kernel/log.ts";
import { passed } from "../../../../src/kernel/solves.ts";
import { taskSets } from "../../../../src/kernel/task.ts";
import { asRecord, isString } from "../../../../src/meta/json-shape.ts";
import { keyIfDefined } from "../../../../src/meta/optional-key.ts";
import type {
  Issue,
  LeftOut,
  Query,
  TaskCell,
  TaskDetail,
  TaskGrid,
  TaskLeftOut,
  TaskRow,
} from "../models.ts";
import {
  campaignAt,
  examTier,
  once,
  poolIn,
  proposalsIn,
  ranIn,
  type Reading,
  Unanswerable,
} from "./logs.ts";
import { solveRow } from "./move.ts";
import { barsIn, outcomeOf, ownSolves, pairsIn, shareOf } from "./moves.ts";

const proposedIn = once(
  ({ events }) =>
    new Map(
      eventsOf(events, "task.proposed").flatMap(({ index, event: { at, data } }) =>
        isString(data.version) ? [[data.version, { at, index }] as const] : [],
      ),
    ),
);

const rowsIn = once((log): TaskRow[] => {
  const { states } = taskSets(log.events);
  const [proposed, { frontier, awaitingReview }] = [proposedIn(log), poolIn(log)];
  const [front, review] = [new Set(frontier), new Set(awaitingReview)];
  return proposalsIn(log).map(({ version, taskId }) => ({
    version,
    id: taskId,
    state: states.get(version) ?? "held",
    draw: front.has(version)
      ? { place: "frontier" }
      : review.has(version)
        ? { place: "awaitingReview" }
        : null,
    proposedAt: proposed.get(version)?.at ?? null,
  }));
});

const rowByVersionIn = once((log) => new Map(rowsIn(log).map((row) => [row.version, row])));
const taskByVersionIn = once((log) => new Map(proposalsIn(log).map(({ version, task }) => [version, task])));
const ranByTaskIn = once((log) => Map.groupBy(ranIn(log), ({ under }) => under.task));

const LEFT_OUT = ["disputed", "short", "withdrawn"] as const satisfies readonly (keyof LeftOut)[];

const gridIn = once((log) => {
  const [bars, pairs] = [barsIn(log), pairsIn(log)];
  const indexed = bars.map((bar) => {
    const report = reported(log.events, bar.id);
    const leftOut = new Map(
      LEFT_OUT.toReversed().flatMap((list) => (report?.[list] ?? []).map((task) => [task, list] as const)),
    );
    return {
      bar,
      pairByTask: new Map((pairs.get(bar.id) ?? []).map((pair) => [pair.task, pair])),
      aside: new Set(report?.aside),
      leftOut,
      solves: fixedIn(log.events, bar.id)?.solves ?? 0,
    };
  });
  const cell = (column: (typeof indexed)[number], version: string): TaskCell | TaskLeftOut | null => {
    const pair = column.pairByTask.get(version);
    if (pair !== undefined) {
      return { outcome: outcomeOf(pair), old: shareOf(pair.old), fresh: shareOf(pair.fresh) };
    }
    if (!column.aside.has(version)) {
      const left = column.leftOut.get(version);
      return left === undefined ? null : { leftOut: left };
    }
    const under = (harness: string) =>
      shareOf(
        ownSolves(log, column.bar.id, version, harness, column.solves).map((solve) => passed(solve) === true),
      );
    return { outcome: "aside", old: under(column.bar.old), fresh: under(column.bar.fresh) };
  };
  return {
    columns: bars.map(({ id, move, kind, reading: read, cut, old, fresh }) => ({
      id,
      move,
      kind,
      reading: read,
      cut,
      old,
      fresh,
    })),
    rows: rowsIn(log).map((row) => ({ ...row, cells: indexed.map((col) => cell(col, row.version)) })),
  };
});

export function tasksAnswer(reading: Reading, query: Query<"tasks">): TaskGrid {
  const { log, issues } = campaignAt(reading, query.key);
  return { tier: reading.tier, issues, ...gridIn(log) };
}

export function taskAnswer(reading: Reading, query: Query<"task">): TaskDetail {
  const { found, log, issues: read } = campaignAt(reading, query.key);
  const row = rowByVersionIn(log).get(query.id);
  if (row === undefined) throw new Unanswerable(404, `no task version ${query.id} in this campaign`);
  const { tier } = reading;
  const exam = examTier(tier);
  const task = taskByVersionIn(log).get(query.id) ?? null;
  const shown = exam || row.state === "released";
  const issues: Issue[] = [...read];
  if (shown && task === null) {
    issues.push({
      level: "warning",
      source: `${found.label}/.ana/d2/${found.name}`,
      message:
        "the log names this task by its id alone: its text is in the stored pack, which this server does not read",
    });
  }
  const solves = (ranByTaskIn(log).get(query.id) ?? []).map((solve) => solveRow(log, solve, tier));
  const fullIndex = shown && task !== null ? proposedIn(log).get(query.id)?.index : undefined;
  const fullTask = fullIndex === undefined ? null : asRecord(readEventAt(found.path, fullIndex)?.data.task);
  return {
    tier,
    issues,
    row,
    solves,
    ...keyIfDefined(
      "input",
      shown && task !== null ? (fullTask?.publicInput ?? task.publicInput) : undefined,
    ),
    ...keyIfDefined("family", exam ? (task?.family ?? null) : undefined),
    ...keyIfDefined("hidden", exam && task !== null ? (fullTask?.hidden ?? task.hidden) : undefined),
  };
}
