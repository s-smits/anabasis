/**
 * The repository's folds of one log, each computed once and kept with the log as read, so every
 * endpoint and the list's poll share one reading. A log read again after it changed is another
 * `Log`, and the old one's folds go with it.
 */
import { epochsOf } from "../../../../src/campaign/climb.ts";
import { toLabel } from "../../../../src/campaign/comparison.ts";
import { campaignOf } from "../../../../src/campaign/summary.ts";
import type { CampaignStep } from "../../../../src/campaign/summary.ts";
import { openingOf } from "../../../../src/campaign/opening.ts";
import { conditionsOf } from "../../../../src/kernel/condition.ts";
import { proposalsOf } from "../../../../src/kernel/history.ts";
import type { LogEvent } from "../../../../src/kernel/log.ts";
import { stopRule } from "../../../../src/campaign/admission.ts";
import { lastReports, poolOf } from "../../../../src/kernel/reports.ts";
import { practiceRan, ranUnder, rejected, solvesIn, verdictsOf } from "../../../../src/kernel/solves.ts";
import { taskSets } from "../../../../src/kernel/task.ts";
import { isString } from "../../../../src/meta/json-shape.ts";
import type { Rulings, TaskDraw, Withheld } from "../models.ts";

export interface Log {
  readonly events: readonly LogEvent[];
}

export function once<T>(make: (log: Log) => T): (log: Log) => T {
  const kept = new WeakMap<Log, { readonly value: T }>();
  return (log) => {
    const found = kept.get(log);
    if (found !== undefined) return found.value;
    const value = make(log);
    kept.set(log, { value });
    return value;
  };
}

export const campaignIn = once(({ events }) => campaignOf(events));
export const reportsIn = once(({ events }) => lastReports(events));
export const epochsIn = once(({ events }) => epochsOf(events));
export const setsIn = once(({ events }) => taskSets(events));
export const solvedIn = once(({ events }) => new Map(solvesIn(events).map((solve) => [solve.id, solve])));
export const ranIn = once(({ events }) => ranUnder(events));
export const practiceIn = once(({ events }) => new Set(practiceRan(events).map(({ id }) => id)));
export const verdictsIn = once(({ events }) => verdictsOf(events));
export const conditionsIn = once(({ events }) => conditionsOf(events));
/** The one place each held-out task has (`poolOf`). */
const poolIn = once(({ events }) => poolOf(events));
export const awaitingReviewIn = once((log) => new Set(poolIn(log).awaitingReview));
export const drawsIn = once((log): ReadonlyMap<string, TaskDraw> => {
  const { frontier, awaitingReview } = poolIn(log);
  return new Map<string, TaskDraw>([
    ...frontier.map((task) => [task, { place: "frontier" }] as const),
    ...awaitingReview.map((task) => [task, { place: "awaitingReview" }] as const),
  ]);
});
export const stopIn = once(({ events }) => stopRule(events));
export const openingIn = once(({ events }) => openingOf(events));
export const proposalsIn = once(({ events }) => proposalsOf(events));

const reportedIdsIn = once((log) => new Set(reportsIn(log).map(({ session }) => session)));

const unsettledIn = once((log) => {
  const waiting = new Set<string>();
  for (const { session, data } of reportsIn(log)) {
    if ((data.settled ?? null) !== null) continue;
    for (const solve of toLabel(log.events, session).aside) waiting.add(solve);
  }
  return waiting;
});

const unreportedIn = once((log) => {
  const reports = reportedIdsIn(log);
  return new Set(
    [...solvedIn(log).values()].flatMap(({ id, start }) =>
      isString(start.comparison) && !reports.has(start.comparison) ? [id] : [],
    ),
  );
});

const withheldComparisonsIn = once((log) => {
  const held = new Set<string>();
  const [unreported, unsettled] = [unreportedIn(log), unsettledIn(log)];
  for (const { id: solve, start, ending } of ranIn(log)) {
    const id = start.comparison;
    if (!isString(id) || held.has(id) || !rejected(ending)) continue;
    if (unreported.has(solve) || unsettled.has(solve)) held.add(id);
  }
  return held;
});

export function rulingWithheld(log: Log, solve: string): Withheld {
  if (unreportedIn(log).has(solve)) return "report";
  return unsettledIn(log).has(solve) ? "label" : null;
}

export const unsettledCount = (log: Log): number => unsettledIn(log).size;

export function rulingsOf(log: Log, step: Extract<CampaignStep, { readonly step: "comparison" }>): Rulings {
  const { rulings: kinds } = step;
  return !reportedIdsIn(log).has(step.id) || withheldComparisonsIn(log).has(step.id)
    ? { withheld: true, ruled: kinds["solver-fail"] + kinds["check-defect"] + kinds.unclear }
    : { withheld: false, kinds };
}
