import { asRecord, asString, isNumber, isString } from "../meta/json-shape.ts";
import type { JsonObject } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { countBy, mean } from "../meta/tally.ts";
import {
  decidedBy,
  differenceOf,
  draw,
  hasHeadroomAgainst,
  judgeIn,
  minUnanimousTasks,
  needsJudgeVotes,
  objectiveCeiling,
  objectiveRuleIn,
  objectiveScoreDelta,
  observedObjectiveCeiling,
  pairArms,
  splitMirroredAA,
} from "./compare.ts";
import type { DecidingFactor, Paired } from "./compare.ts";
import { failWrongPasses, OPENING, proposalsOf, writersOf, wrongPasses, wrongPassesIn } from "./history.ts";
import { eventsOf } from "./log.ts";
import type { EventKind, LogEvent } from "./log.ts";
import { effectiveRulings, passed, ranUnder, rejected } from "./solves.ts";
import { validityConsistency } from "./size.ts";
import { taskSets } from "./task.ts";
import { validScores } from "./verify.ts";

export interface ComparisonReport {
  readonly session: string;
  readonly index: number;
  readonly data: JsonObject;
}

export type Outcome =
  | "reference-all"
  | "reference-partial"
  | "reference-none"
  | "earlier-reference"
  | "awaiting-review";

export interface TaskOutcome {
  readonly won: "reference" | "other" | null;
  readonly by: DecidingFactor | null;
}

type TaskReading =
  | { readonly validity: null }
  | {
      readonly validity: "all" | "partial" | "none";
      readonly won: "reference" | "other" | null;
      readonly by: DecidingFactor | null;
    };

interface TaskRecord {
  readonly version: string;
  readonly held: boolean;
  validAnswer: boolean;
  best: number | null;
  bestScores: Readonly<Record<string, number>> | null;
  last: TaskReading | "aside" | null;
}

export interface Cap {
  readonly dollars: number;
  readonly reserve: number;
}

export const MAX_STALLED_ROUNDS = 6;
export const AT_A_LIMIT: ReadonlySet<unknown> = new Set(["wall-ended", "turns-ended", "context-ended"]);
export const INTERRUPTED: ReadonlySet<unknown> = new Set(["killed", "crashed"]);
const REPORTED = "comparison.reported";
const STARTED = "comparison.started";
const BUILD_FINISHED = "build.finished";
const REVERTED = "harness.reverted";
const REFERENCE_KINDS: readonly EventKind[] = ["harness.promoted", REVERTED];
const RECORD_KINDS: readonly EventKind[] = ["task.state", "task.gate", "task.feasible"];
const BUILT_KINDS: readonly EventKind[] = ["build.checkpoint", BUILD_FINISHED, REVERTED];
export function capHolds({ dollars, reserve }: Cap): boolean {
  return [dollars, reserve].every((amount) => Number.isFinite(amount) && amount > 0);
}

export function lastReports(
  events: readonly LogEvent[],
  read: "all" | "current" = "current",
): ComparisonReport[] {
  const found = new Map<string, ComparisonReport>();
  for (const { index, event } of eventsOf(events, REPORTED)) {
    const { data } = event;
    if (!isString(data.session) || (data.ladder === true && read !== "all")) continue;
    found.set(data.session, { session: data.session, index: found.get(data.session)?.index ?? index, data });
  }
  return [...found.values()];
}

export function startedComparisons(events: readonly LogEvent[]): string[] {
  const seen = new Set<string>();
  for (const { event } of eventsOf(events, STARTED)) {
    if (event.data.ladder !== true && isString(event.data.session)) seen.add(event.data.session);
  }
  return [...seen];
}

export function latestBuilt(events: readonly LogEvent[]): string | null {
  const undone = new Set(
    eventsOf(events, BUILD_FINISHED).flatMap(({ event: { data } }) =>
      data.changed === false && !INTERRUPTED.has(data.ended) ? [data.session] : [],
    ),
  );
  const made = new Set(eventsOf(events, REFERENCE_KINDS).map(({ event }) => event.data.harness));
  const left = eventsOf(events, BUILT_KINDS).findLast(
    ({ event: { kind, data } }) =>
      ((kind === "build.checkpoint" && (!undone.has(data.session) || made.has(data.harness))) ||
        (kind === BUILD_FINISHED && data.changed === true && !INTERRUPTED.has(data.ended)) ||
        kind === REVERTED) &&
      isString(data.harness),
  )?.event.data.harness;
  return asString(left);
}

export function promoted(events: readonly LogEvent[]): string | null {
  const harness = eventsOf(events, REFERENCE_KINDS).at(-1)?.event.data.harness;
  return asString(harness);
}

export function endedOf(events: readonly LogEvent[]) {
  const last = events.at(-1);
  if (last?.kind !== "campaign.ended" || !isString(last.data.ending)) return null;
  return { ending: last.data.ending, why: isString(last.data.why) ? last.data.why : "" };
}

export const endingOf = (events: readonly LogEvent[]): string | null => endedOf(events)?.ending ?? null;

export function endedData(
  events: readonly LogEvent[],
  {
    ending,
    why,
    answers,
  }: { readonly ending: string; readonly why: string; readonly answers?: readonly number[] },
): JsonObject {
  return {
    ending,
    why,
    reference: promoted(events) ?? "starter",
    latest: latestBuilt(events),
    ...keyIfDefined("answers", answers === undefined ? undefined : [...answers]),
  };
}

export function referenceOf(events: readonly LogEvent[]): string | null {
  const current = promoted(events);
  if (current !== null) return current;
  const reports = lastReports(events);
  const harness = reports.map(({ data }) => data.starter).find(isString) ?? reports[0]?.data.old;
  return asString(harness);
}

export function comparedAs(
  events: readonly LogEvent[],
  harness: string,
): { comparison: string; against: string; reading: string }[] {
  return lastReports(events).flatMap(({ session, data }) =>
    data.fresh === harness && isString(data.old) && isString(data.reading)
      ? [{ comparison: session, against: data.old, reading: data.reading }]
      : [],
  );
}

export function headroomStatus(
  report: JsonObject,
  side: "old" | "fresh" = "old",
): "saturated" | "unsolvable" | "open" {
  const valid = asRecord(report.valid);
  const informativeCount = asRecord(valid?.informative)?.[side];
  const floor = isNumber(report.level) && report.level > 0 ? minUnanimousTasks(report.level) : 1;
  if (!isNumber(informativeCount) || informativeCount >= floor) return "open";
  const anyValid = (counts: unknown) =>
    Array.isArray(counts) && counts.some((n, at) => at > 0 && isNumber(n) && n > 0);
  return anyValid(valid?.old) || anyValid(valid?.fresh) ? "saturated" : "unsolvable";
}

export { objectiveCeiling };

export function remainingCodeHeadroom(
  pair: Paired,
  side: "old" | "fresh" | null,
  best: number | undefined,
): { readonly mean: number; readonly headroom: number | null } | null {
  const obj = pair.objective;
  const avg = mean(side === null ? [] : (obj?.[side].filter(isNumber) ?? []));
  if (obj === undefined || avg === null) return null;
  const observed = [...obj.old, ...obj.fresh].filter(isNumber);
  const ceiling = observedObjectiveCeiling(obj, best, observed, true);
  return {
    mean: avg,
    headroom: ceiling === null ? null : Math.max(0, objectiveScoreDelta(obj, ceiling, avg)),
  };
}

export function maxStalledRoundsOf(events: readonly LogEvent[]): number {
  const named = eventsOf(events, "campaign.opened").at(-1)?.event.data.patience;
  return isNumber(named) ? named : MAX_STALLED_ROUNDS;
}

export function pairsReported(
  events: readonly LogEvent[],
  report: ComparisonReport,
  sides: "both" | "old" | "fresh" = "both",
): Paired[] {
  const { session, index, data } = report;
  const { old, fresh, setting, solves } = data;
  if (data.scored === null || !isString(old) || !isString(fresh) || !isString(setting) || !isNumber(solves)) {
    return [];
  }
  const started = eventsOf(events, STARTED).find(({ event }) => event.data.session === session)?.event.data;
  const aaOnly = started?.noise === true;
  const halved = sides !== "both" && !aaOnly;
  if ((sides === "fresh" && aaOnly) || (halved && solves % 2 !== 0)) return [];
  const versions = Array.isArray(data.versions) ? data.versions.filter(isString) : [];
  const wrong = wrongPasses(asRecord(asRecord(data.settled)?.passes) ?? {});
  const source = failWrongPasses(events, wrong);
  const shared = {
    setting,
    comparison: session,
    objective: objectiveRuleIn(data),
    judge: started === undefined ? undefined : judgeIn(started),
    upTo: index,
  };
  if (aaOnly || halved) {
    const harness = sides === "fresh" ? fresh : old;
    return splitMirroredAA(source, versions, { ...shared, harness }, halved ? solves / 2 : solves).pairs;
  }
  return pairArms(source, versions, { ...shared, old, fresh }, solves).pairs;
}

const solveKey = (comparison: string, task: string, harness: string) => `${comparison} ${task} ${harness}`;

function recordFeasibleBest(record: TaskRecord, obj: JsonObject | null): void {
  const { measure, direction } = obj ?? {};
  if (!isNumber(measure)) return;
  const better =
    record.best === null || (direction === "lower" ? measure < record.best : measure > record.best);
  if (better || (record.best === measure && record.bestScores === null)) {
    record.best = measure;
    record.bestScores = validScores(obj?.scores);
  }
}

function taskRecords(events: readonly LogEvent[]) {
  const { held: heldOut, released } = taskSets(events);
  const held = new Set(heldOut);
  const records = new Map<string, TaskRecord>();
  const recordOf = (version: string): TaskRecord => {
    const found = records.get(version);
    if (found !== undefined) return found;
    const made: TaskRecord = {
      version,
      held: held.has(version),
      validAnswer: false,
      best: null,
      bestScores: null,
      last: null,
    };
    records.set(version, made);
    return made;
  };
  const wrong = wrongPassesIn(events);
  const passedTasks = new Set<string>();
  const rejectedIn = new Map<string, string[]>();
  for (const solve of ranUnder(events)) {
    const { task, harness } = solve.under;
    const { comparison } = solve.start;
    if (passed(solve) === true && !wrong.has(solve.id)) passedTasks.add(task);
    if (!isString(comparison)) continue;
    const key = solveKey(comparison, task, harness);
    if (rejected(solve.ending)) rejectedIn.set(key, [...(rejectedIn.get(key) ?? []), solve.id]);
  }
  const reportAt = new Map(lastReports(events, "all").map((report) => [report.index, report]));
  const reference = referenceOf(events);
  const rulings = effectiveRulings(events);
  const lastTallied = new Map<TaskRecord, TaskReading>();
  const awaiting = new Set<string>();
  for (const { index, event } of eventsOf(events, [...RECORD_KINDS, REPORTED])) {
    const { kind, data } = event;
    if (kind === REPORTED) {
      const report = reportAt.get(index);
      if (report !== undefined) {
        addReportReading(events, report, { reference, rulings, recordOf, rejectedIn, lastTallied, awaiting });
      }
      continue;
    }
    const version = asString(data.version) ?? "";
    if (kind === "task.state") {
      if (data.state === "held") awaiting.delete(version);
    } else if (kind === "task.gate") {
      const valid = asRecord(data.reference)?.valid;
      if (isNumber(valid) && valid > 0) recordOf(version).validAnswer = true;
    } else {
      const record = recordOf(version);
      record.validAnswer = true;
      recordFeasibleBest(record, asRecord(data.objective));
    }
  }
  for (const task of passedTasks) recordOf(task).validAnswer = true;
  const awaitingReview = [...awaiting].filter((version) => held.has(version));
  return { records: [...records.values()], lastTallied, awaitingReview, held: heldOut, released };
}

function addReportReading(
  events: readonly LogEvent[],
  report: ComparisonReport,
  ctx: {
    readonly reference: string | null;
    readonly rulings: ReadonlyMap<string, string | null>;
    readonly recordOf: (version: string) => TaskRecord;
    readonly rejectedIn: ReadonlyMap<string, readonly string[]>;
    readonly lastTallied: Map<TaskRecord, TaskReading>;
    readonly awaiting: Set<string>;
  },
): void {
  const { session, data } = report;
  const { reference, rulings, recordOf, rejectedIn, lastTallied, awaiting } = ctx;
  const side = data.fresh === reference ? "fresh" : data.old === reference ? "old" : null;
  const refHarness = side === null ? undefined : data[side];
  for (const task of Array.isArray(data.aside) ? data.aside.filter(isString) : []) {
    const record = recordOf(task);
    record.last = "aside";
    lastTallied.delete(record);
    const own = isString(refHarness) ? (rejectedIn.get(solveKey(session, task, refHarness)) ?? []) : [];
    if (own.some((solve) => rulings.get(solve) !== "solver-fail")) {
      awaiting.delete(task);
      awaiting.add(task);
    }
  }
  for (const pair of pairsReported(events, report)) {
    const score = differenceOf(pair);
    const sign = Math.sign(side === "fresh" ? score : -score);
    const record = recordOf(pair.task);
    const reading: TaskReading =
      side === null
        ? { validity: null }
        : {
            validity: validityConsistency(pair[side]),
            won: sign === 0 ? null : sign === -1 ? "other" : "reference",
            by: decidedBy(pair),
          };
    record.last = reading;
    awaiting.delete(pair.task);
    lastTallied.delete(record);
    lastTallied.set(record, reading);
  }
}

export function poolOf(events: readonly LogEvent[]) {
  const { records, awaitingReview, held } = taskRecords(events);
  const prior = new Set(beforePromotion(events).held);
  const awaitingReviewSet = new Set(awaitingReview);
  return {
    frontier: held.filter((task) => !prior.has(task) && !awaitingReviewSet.has(task)),
    awaitingReview,
    feasible: new Set(records.flatMap(({ version, validAnswer }) => (validAnswer ? [version] : []))),
    bests: new Map(records.flatMap(({ version, best }) => (best === null ? [] : [[version, best] as const]))),
    bestScores: new Map(
      records.flatMap(({ version, bestScores }) =>
        bestScores === null ? [] : [[version, bestScores] as const],
      ),
    ),
    outcomes: new Map(records.flatMap(outcomeOf)),
    standings: new Map(records.flatMap(taskOutcomeOf)),
  };
}

function outcomeOf({ version, last }: TaskRecord): [string, Outcome][] {
  if (last === null) return [];
  if (last === "aside") return [[version, "awaiting-review"]];
  return [[version, last.validity === null ? "earlier-reference" : `reference-${last.validity}`]];
}

function taskOutcomeOf({ version, last }: TaskRecord): [string, TaskOutcome][] {
  if (last === null || last === "aside" || last.validity === null) return [];
  return [[version, { won: last.won, by: last.by }]];
}

export function activePromotionAt(events: readonly LogEvent[]): number | null {
  const installed = new Map<string, number>();
  let current: number | null = null;
  for (const {
    index,
    event: { kind, data },
  } of eventsOf(events, REFERENCE_KINDS)) {
    if (!isString(data.harness)) continue;
    if (kind === REVERTED) {
      current = installed.get(data.harness) ?? null;
    } else {
      installed.set(data.harness, index);
      current = index;
    }
  }
  return current;
}

function beforePromotion(events: readonly LogEvent[]) {
  const at = activePromotionAt(events);
  return at === null ? { states: new Map(), held: [], released: [] } : taskSets(events, at);
}

export function releaseOrder(
  events: readonly LogEvent[],
  pool: readonly string[],
  count: number,
  seed: string,
): [string, string][] {
  const { lastTallied, released } = taskRecords(events);
  const releasedSet = new Set(released);
  const prior = beforePromotion(events);
  const priorEpoch = new Set([...prior.held, ...prior.released]);
  const failed = [...lastTallied].flatMap(([{ version, held }, { validity }]) =>
    !priorEpoch.has(version) && (held || releasedSet.has(version)) && validity !== null && validity !== "all"
      ? [version]
      : [],
  );
  const poolSet = new Set(pool);
  const failedLimit = Math.floor(failed.length / 2);
  const failedAlreadyReleased = failed.filter((version) => releasedSet.has(version)).length;
  const releasedFirst = failed
    .filter((version) => poolSet.has(version))
    .slice(0, Math.max(0, failedLimit - failedAlreadyReleased));
  const failedSet = new Set(failed);
  const takenSet = new Set(releasedFirst);
  const rest = pool.filter((version) => !takenSet.has(version) && !failedSet.has(version));
  const familyByVersion = new Map(proposalsOf(events).map(({ version, family }) => [version, family]));
  const familyOf = (version: string) => familyByVersion.get(version) ?? version;
  const membersByFamily = Map.groupBy(pool, familyOf);
  const chosen: string[] = [];
  if (membersByFamily.size <= 1) {
    chosen.push(
      ...releasedFirst.slice(0, count),
      ...draw(rest, Math.min(rest.length, Math.max(0, count - releasedFirst.length)), seed),
    );
  } else {
    let failedReleased = failedAlreadyReleased;
    const seenFamilies = new Set<string>();
    const candidates = [
      ...failed.filter((version) => poolSet.has(version)),
      ...draw(rest, rest.length, seed),
    ];
    for (const version of candidates) {
      const family = familyOf(version);
      if (seenFamilies.has(family)) continue;
      seenFamilies.add(family);
      const members = membersByFamily.get(family) ?? [];
      const famFailed = members.filter((member) => failedSet.has(member)).length;
      if (
        chosen.length + members.length > count ||
        (famFailed > 0 && failedReleased + famFailed > failedLimit)
      ) {
        continue;
      }
      chosen.push(...members);
      failedReleased += famFailed;
    }
  }
  return chosen.map((version) => [
    version,
    failedSet.has(version) ? ": the reference harness failed it in the last comparison, and it is" : ":",
  ]);
}

export function isReferenceSaturated(
  pair: Paired,
  best: number | null,
  side: "old" | "fresh" = "old",
): boolean {
  if (pair[side].length === 0 || !pair[side].every(Boolean)) return false;
  if (needsJudgeVotes(pair)) return false;
  const rule = pair.objective;
  if (rule === undefined) return true;
  if (rule[side].filter(isNumber).length !== pair[side].length) return false;
  const other = mean(rule[side === "old" ? "fresh" : "old"].filter(isNumber));
  const observed = [...rule.old, ...rule.fresh].filter(isNumber);
  const ceiling = observedObjectiveCeiling(rule, best, observed, false);
  return ceiling !== null && !hasHeadroomAgainst(pair, side, [other, ceiling]);
}

export function familyConcentration(families: readonly (string | null | undefined)[], minPool = 6) {
  const valid = families.filter((family): family is string => isString(family) && family !== "");
  const ranked = Object.entries(countBy(valid, (family) => family)).toSorted(([, a], [, b]) => b - a);
  const [topFamily = null, top = 0] = ranked[0] ?? [];
  return {
    total: families.length,
    distinct: ranked.length,
    top,
    topFamily,
    concentrated:
      valid.length >= minPool && (top * 20 >= valid.length * 7 || ranked.length * 2 < valid.length),
  };
}

export function firstComparisonSaturation(
  events: readonly LogEvent[],
  reported: readonly { readonly pairs: readonly Paired[] }[],
  bests: ReadonlyMap<string, number> = poolOf(events).bests,
) {
  const writers = writersOf(events);
  const firstByTask = new Map<
    string,
    { readonly writer: string; readonly saturated: boolean; readonly headroom: number | null }
  >();
  for (const { pairs } of reported) {
    for (const pair of pairs) {
      if (firstByTask.has(pair.task)) continue;
      const best = bests.get(pair.task);
      firstByTask.set(pair.task, {
        writer: writers.get(pair.task) ?? OPENING,
        saturated: isReferenceSaturated(pair, best ?? null),
        headroom: remainingCodeHeadroom(pair, "old", best)?.headroom ?? null,
      });
    }
  }
  const byWriter = new Map<
    string,
    {
      readonly saturated: number;
      readonly total: number;
      readonly meanHeadroom: number | null;
      readonly headroomCount: number;
    }
  >();
  for (const [writer, rows] of Map.groupBy([...firstByTask.values()], ({ writer: who }) => who)) {
    const headrooms = rows.flatMap(({ headroom }) => (headroom === null ? [] : [headroom]));
    byWriter.set(writer, {
      saturated: rows.filter(({ saturated }) => saturated).length,
      total: rows.length,
      meanHeadroom: mean(headrooms),
      headroomCount: headrooms.length,
    });
  }
  return {
    totalFirst: firstByTask.size,
    totalSaturated: [...firstByTask.values()].filter(({ saturated }) => saturated).length,
    byWriter,
  };
}
