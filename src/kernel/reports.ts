import { asRecord, isNumber, isString, type JsonObject } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { countBy, mean } from "../meta/tally.ts";
import {
  carriedBy,
  draw,
  gainOver,
  gapAgainst,
  type Carrier,
  judgeIn,
  judgedOpen,
  objectiveCeiling,
  objectiveRuleIn,
  type Paired,
  pairsOf,
  differenceOf,
  minSweep,
} from "./compare.ts";
import { failWrongPasses, OPENING, proposalsOf, writersOf, wrongPasses, wrongPassesIn } from "./history.ts";
import { type EventKind, eventsOf, type LogEvent } from "./log.ts";
import { passed, ranUnder, rejected, standsOf } from "./solves.ts";
import { howOftenValid } from "./size.ts";
import { taskSets } from "./task.ts";
import { validScores } from "./verify.ts";

export interface Reported {
  readonly session: string;
  readonly index: number;
  readonly data: JsonObject;
}

export type Outcome =
  | "reference-every"
  | "reference-some"
  | "reference-none"
  | "earlier-reference"
  | "disputed";

export interface Standing {
  readonly won: "reference" | "other" | null;
  readonly by: Carrier | null;
}

interface TaskReading {
  readonly index: number;
  readonly order: number;
  readonly validity: "every" | "some" | "none" | null;
  readonly won: "reference" | "other" | null;
  readonly by: Carrier | null;
}

interface TaskRecord {
  readonly version: string;
  readonly held: boolean;
  heldAt: number;
  validAnswer: boolean;
  best: number | null;
  bestScores: Readonly<Record<string, number>> | null;
  readonly tallied: TaskReading[];
  excludedAt: number;
  awaitingReviewAt: number | null;
}

export interface Cap {
  readonly dollars: number;
  readonly reserve: number;
}

export const PATIENCE = 6;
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

export function lastReports(events: readonly LogEvent[], read: "all" | "current" = "current"): Reported[] {
  const found = new Map<string, Reported>();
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
  return isString(left) ? left : null;
}

export function promoted(events: readonly LogEvent[]): string | null {
  const harness = eventsOf(events, REFERENCE_KINDS).at(-1)?.event.data.harness;
  return isString(harness) ? harness : null;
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
  return isString(harness) ? harness : null;
}

export function comparedAs(events: readonly LogEvent[], harness: string) {
  return lastReports(events).flatMap(({ session, data }) =>
    data.fresh === harness && isString(data.old) && isString(data.reading)
      ? [{ comparison: session, against: data.old, reading: data.reading }]
      : [],
  );
}

export function evalHeadroom(
  report: JsonObject,
  side: "old" | "fresh" = "old",
): "none" | "too-hard" | "room" {
  const valid = asRecord(report.valid);
  const informativeCount = asRecord(valid?.informative)?.[side];
  const floor = isNumber(report.level) && report.level > 0 ? minSweep(report.level) : 1;
  if (!isNumber(informativeCount) || informativeCount >= floor) return "room";
  const anyValid = (counts: unknown) =>
    Array.isArray(counts) && counts.some((n, at) => at > 0 && isNumber(n) && n > 0);
  return anyValid(valid?.old) || anyValid(valid?.fresh) ? "none" : "too-hard";
}

export { objectiveCeiling };

export function codeRoomFor(
  pair: Paired,
  side: "old" | "fresh" | null,
  best: number | undefined,
): { readonly mean: number; readonly room: number | null } | null {
  const obj = pair.objective;
  const avg = mean(side === null ? [] : (obj?.[side].filter(isNumber) ?? []));
  if (obj === undefined || avg === null) return null;
  const observed = [...obj.old, ...obj.fresh].filter(isNumber);
  const bestOf = obj.direction === "lower" ? Math.min : Math.max;
  const known = best === undefined ? bestOf(...observed) : bestOf(best, ...observed);
  const ceiling = objectiveCeiling(obj, known);
  return { mean: avg, room: ceiling === null ? null : Math.max(0, gainOver(obj, ceiling, avg)) };
}

export function patienceOf(events: readonly LogEvent[]): number {
  const named = eventsOf(events, "campaign.opened").at(-1)?.event.data.patience;
  return isNumber(named) ? named : PATIENCE;
}

export function pairsReported(
  events: readonly LogEvent[],
  report: Reported,
  sides: "both" | "old" | "fresh" = "both",
): Paired[] {
  const { session, index, data } = report;
  const { old, fresh, setting, solves } = data;
  if (data.scored === null || !isString(old) || !isString(fresh) || !isString(setting) || !isNumber(solves)) {
    return [];
  }
  const started = eventsOf(events, STARTED).find(({ event }) => event.data.session === session)?.event.data;
  const noise = started?.noise === true;
  const halved = sides !== "both" && !noise;
  if ((sides === "fresh" && noise) || (halved && solves % 2 !== 0)) return [];
  const versions = Array.isArray(data.versions) ? data.versions.filter(isString) : [];
  const wrong = wrongPasses(asRecord(asRecord(data.settled)?.passes) ?? {});
  const source = failWrongPasses(events, wrong);
  return pairsOf(
    source,
    versions,
    {
      old: sides === "fresh" ? fresh : old,
      fresh: sides === "old" ? old : fresh,
      setting,
      comparison: session,
      objective: objectiveRuleIn(data),
      judge: started === undefined ? undefined : judgeIn(started),
      halves: noise || halved ? "mirrored" : undefined,
      upTo: index,
    },
    halved ? solves / 2 : solves,
  ).pairs;
}

function orderedBy(
  records: readonly TaskRecord[],
  place: (record: TaskRecord) => number | undefined,
): string[] {
  return records
    .flatMap((record) => {
      const at = place(record);
      return at === undefined ? [] : [[record.version, at] as const];
    })
    .toSorted((one, other) => one[1] - other[1])
    .map(([version]) => version);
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
      heldAt: -1,
      validAnswer: false,
      best: null,
      bestScores: null,
      tallied: [],
      excludedAt: -1,
      awaitingReviewAt: null,
    };
    records.set(version, made);
    return made;
  };
  for (const { index, event } of eventsOf(events, RECORD_KINDS)) {
    const { kind, data } = event;
    if (!isString(data.version)) continue;
    if (kind === "task.state") {
      if (data.state === "held") recordOf(data.version).heldAt = index;
    } else if (kind === "task.gate") {
      const valid = asRecord(data.reference)?.valid;
      if (isNumber(valid) && valid > 0) recordOf(data.version).validAnswer = true;
    } else if (kind === "task.feasible") {
      const record = recordOf(data.version);
      record.validAnswer = true;
      recordFeasibleBest(record, asRecord(data.objective));
    }
  }
  const wrong = wrongPassesIn(events);
  const rejectedIn = new Map<string, string[]>();
  for (const solve of ranUnder(events)) {
    const { task, harness } = solve.under;
    const { comparison } = solve.start;
    if (passed(solve) === true && !wrong.has(solve.id)) recordOf(task).validAnswer = true;
    if (!isString(comparison)) continue;
    const key = solveKey(comparison, task, harness);
    if (rejected(solve.ending)) rejectedIn.set(key, [...(rejectedIn.get(key) ?? []), solve.id]);
  }
  addReportReadings(events, recordOf, rejectedIn);
  return { records: [...records.values()], held: heldOut, released };
}

function addReportReadings(
  events: readonly LogEvent[],
  recordOf: (version: string) => TaskRecord,
  rejectedIn: ReadonlyMap<string, readonly string[]>,
): void {
  const reference = referenceOf(events);
  const stands = standsOf(events);
  let order = 0;
  for (const report of lastReports(events, "all")) {
    const { index, session, data } = report;
    const side = data.fresh === reference ? "fresh" : data.old === reference ? "old" : null;
    const refHarness = side === null ? undefined : data[side];
    for (const pair of pairsReported(events, report)) {
      const { task } = pair;
      const score = differenceOf(pair);
      order += 1;
      recordOf(task).tallied.push({
        index,
        order,
        validity: side === null ? null : howOftenValid(pair[side]),
        won: side === null || score === 0 ? null : score > 0 === (side === "fresh") ? "reference" : "other",
        by: carriedBy(pair),
      });
    }
    for (const task of Array.isArray(data.aside) ? data.aside.filter(isString) : []) {
      const record = recordOf(task);
      record.excludedAt = index;
      const own = isString(refHarness) ? (rejectedIn.get(solveKey(session, task, refHarness)) ?? []) : [];
      if (own.some((solve) => stands.get(solve) !== "solver-fail")) record.awaitingReviewAt = index;
    }
  }
}

export function poolOf(events: readonly LogEvent[]) {
  const { records, held } = taskRecords(events);
  const heldRecords = records.filter((record) => record.held);
  const awaitingReview = orderedBy(heldRecords, ({ awaitingReviewAt, heldAt, tallied }) => {
    const lastTallied = tallied.at(-1)?.index;
    return awaitingReviewAt !== null &&
      awaitingReviewAt > heldAt &&
      (lastTallied === undefined || awaitingReviewAt > lastTallied)
      ? awaitingReviewAt
      : undefined;
  });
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
    standings: new Map(records.flatMap(standingOf)),
  };
}

function outcomeOf(record: TaskRecord): [string, Outcome][] {
  const last = lastReading(record);
  if (last === null) return [];
  if (last === "aside") return [[record.version, "disputed"]];
  return [[record.version, last.validity === null ? "earlier-reference" : `reference-${last.validity}`]];
}

function standingOf(record: TaskRecord): [string, Standing][] {
  const last = lastReading(record);
  if (last === null || last === "aside" || last.validity === null) return [];
  return [[record.version, { won: last.won, by: last.by }]];
}

export function activePromotionAt(events: readonly LogEvent[]): number {
  const installed = new Map<string, number>();
  let current = -1;
  for (const {
    index,
    event: { kind, data },
  } of eventsOf(events, REFERENCE_KINDS)) {
    if (!isString(data.harness)) continue;
    if (kind === REVERTED) {
      current = installed.get(data.harness) ?? -1;
    } else {
      installed.set(data.harness, index);
      current = index;
    }
  }
  return current;
}

const beforePromotion = (events: readonly LogEvent[]) => taskSets(events, activePromotionAt(events));

export function releaseOrder(
  events: readonly LogEvent[],
  pool: readonly string[],
  count: number,
  seed: string,
): [string, string][] {
  const { records, released } = taskRecords(events);
  const releasedSet = new Set(released);
  const prior = beforePromotion(events);
  const priorEpoch = new Set([...prior.held, ...prior.released]);
  const eligible = records.filter(
    ({ held, version }) => !priorEpoch.has(version) && (held || releasedSet.has(version)),
  );
  const failed = orderedBy(eligible, (record) => {
    const last = lastReading(record);
    if (last === null || last === "aside" || last.validity === null) return undefined;
    return last.validity === "every" ? undefined : last.order;
  });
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

function lastReading({ tallied, excludedAt }: TaskRecord): TaskReading | "aside" | null {
  const last = tallied.at(-1);
  if (last === undefined) return excludedAt === -1 ? null : "aside";
  return excludedAt > last.index ? "aside" : last;
}

export function isSaturatedOnReference(
  pair: Paired,
  best: number | null,
  side: "old" | "fresh" = "old",
): boolean {
  if (pair[side].length === 0 || !pair[side].every(Boolean)) return false;
  if (judgedOpen(pair)) return false;
  const rule = pair.objective;
  if (rule === undefined) return true;
  if (rule[side].filter(isNumber).length !== pair[side].length) return false;
  const other = mean(rule[side === "old" ? "fresh" : "old"].filter(isNumber));
  const observed = [...rule.old, ...rule.fresh].filter(isNumber);
  const bestOf = rule.direction === "lower" ? Math.min : Math.max;
  const known = best === null ? null : observed.length === 0 ? best : bestOf(best, ...observed);
  const ceiling = objectiveCeiling(rule, known ?? undefined);
  return ceiling !== null && !gapAgainst(pair, side, [other, ceiling]);
}

export function familyConcentration(families: readonly (string | null | undefined)[], minPool = 8) {
  const valid = families.filter((family): family is string => isString(family) && family !== "");
  const ranked = Object.entries(countBy(valid, (family) => family)).toSorted(([, a], [, b]) => b - a);
  const [topFamily = null, top = 0] = ranked[0] ?? [];
  return {
    total: families.length,
    distinct: ranked.length,
    top,
    topFamily,
    concentrated: families.length >= minPool && top * 2 > families.length,
  };
}

export function firstComparisonDoa(
  events: readonly LogEvent[],
  reported: readonly { readonly pairs: readonly Paired[] }[],
  bests: ReadonlyMap<string, number> = poolOf(events).bests,
) {
  const writers = writersOf(events);
  const firstByTask = new Map<
    string,
    { readonly writer: string; readonly doa: boolean; readonly room: number | null }
  >();
  for (const { pairs } of reported) {
    for (const pair of pairs) {
      if (firstByTask.has(pair.task)) continue;
      const best = bests.get(pair.task);
      firstByTask.set(pair.task, {
        writer: writers.get(pair.task) ?? OPENING,
        doa: isSaturatedOnReference(pair, best ?? null),
        room: codeRoomFor(pair, "old", best)?.room ?? null,
      });
    }
  }
  const byWriter = new Map<
    string,
    {
      readonly doa: number;
      readonly total: number;
      readonly meanRoom: number | null;
      readonly roomCount: number;
    }
  >();
  for (const [writer, rows] of Map.groupBy([...firstByTask.values()], ({ writer: who }) => who)) {
    const rooms = rows.flatMap(({ room }) => (room === null ? [] : [room]));
    byWriter.set(writer, {
      doa: rows.filter(({ doa }) => doa).length,
      total: rows.length,
      meanRoom: mean(rooms),
      roomCount: rooms.length,
    });
  }
  return {
    totalFirst: firstByTask.size,
    totalDoa: [...firstByTask.values()].filter(({ doa }) => doa).length,
    byWriter,
  };
}
