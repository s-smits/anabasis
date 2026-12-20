import { sha256 } from "../meta/digest.ts";
import {
  asRecord,
  asString,
  asStrings,
  isNumber,
  isString,
  type JsonObject,
  memoByArray,
} from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { compareCodeUnits, hashJsonValue } from "../meta/stable-json.ts";
import { countBy, mean } from "../meta/tally.ts";
import {
  isReferenceSaturated,
  judgeIn,
  minUnanimousTasks,
  objectiveRuleIn,
  pairArms,
  remainingCodeHeadroom,
  splitMirroredAA,
} from "./compare.ts";
import type { Paired } from "./compare.ts";
import { settingId } from "./condition.ts";
import { failWrongPasses, familiesOf, OPENING, writersOf, wrongPasses, wrongPassesIn } from "./history.ts";
import { type EventKind, eventsOf, isReferenceChange, type LogEvent } from "./log.ts";
import {
  effectiveRulings,
  ended,
  isExcludedRejection,
  passed,
  practiceRan,
  ranUnder,
  rejected,
} from "./solves.ts";
import { validityConsistency } from "./size.ts";
import { releasedVersions, taskSets, taskStates } from "./task.ts";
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

interface TaskRecord {
  readonly version: string;
  readonly held: boolean;
  validAnswer: boolean;
  referenceValidAnswer: boolean;
  best: number | null;
  bestScores: Readonly<Record<string, number>> | null;
  last: Outcome | null;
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
  return Number.isFinite(dollars) && dollars > 0 && Number.isFinite(reserve) && reserve > 0;
}

function computeLastReports(
  events: readonly LogEvent[],
  read: "all" | "current",
  upTo: number,
): ComparisonReport[] {
  const found = new Map<string, ComparisonReport>();
  for (const {
    index,
    event: { data },
  } of eventsOf(events, REPORTED, upTo)) {
    if (!isString(data.session) || (data.ladder === true && read !== "all")) continue;
    found.set(data.session, { session: data.session, index: found.get(data.session)?.index ?? index, data });
  }
  return [...found.values()];
}

const currentReports = memoByArray((events: readonly LogEvent[]) =>
  computeLastReports(events, "current", events.length - 1),
);

export function lastReports(
  events: readonly LogEvent[],
  read: "all" | "current" = "current",
  upTo = events.length - 1,
): ComparisonReport[] {
  return read === "current" && upTo >= events.length - 1
    ? currentReports(events)
    : computeLastReports(events, read, upTo);
}

export const startedComparisons = (events: readonly LogEvent[]): string[] => [
  ...new Set(
    eventsOf(events, STARTED).flatMap(({ event: { data } }) =>
      data.ladder !== true && isString(data.session) ? [data.session] : [],
    ),
  ),
];

export function requireBetweenDraws(events: readonly LogEvent[]): void {
  const reported = new Set(lastReports(events).map((row) => row.session));
  if (startedComparisons(events).some((id) => !reported.has(id))) {
    throw new Error("Wait for the registered comparison to finish.");
  }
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

export const promoted = (events: readonly LogEvent[], upTo = events.length - 1): string | null =>
  asString(eventsOf(events, REFERENCE_KINDS, upTo).at(-1)?.event.data.harness);

const endingAt = (last: LogEvent | undefined) =>
  last?.kind === "campaign.ended" && isString(last.data.ending)
    ? { ending: last.data.ending, why: asString(last.data.why) ?? "" }
    : null;

export const endedOf = (events: readonly LogEvent[]) => endingAt(events.at(-1));
export const effectiveEndedOf = (events: readonly LogEvent[]) =>
  endingAt(events.findLast(({ kind }) => kind !== "campaign.word"));
export const endingOf = (events: readonly LogEvent[]): string | null =>
  effectiveEndedOf(events)?.ending ?? null;

export const endedData = (
  events: readonly LogEvent[],
  {
    ending,
    why,
    answers,
  }: { readonly ending: string; readonly why: string; readonly answers?: readonly number[] },
): JsonObject => ({
  ending,
  why,
  reference: promoted(events) ?? "starter",
  latest: latestBuilt(events),
  ...keyIfDefined("answers", answers === undefined ? undefined : [...answers]),
});

export function referenceOf(events: readonly LogEvent[], upTo = events.length - 1): string | null {
  const current = promoted(events, upTo);
  if (current !== null) return current;
  const reports = lastReports(events, "current", upTo);
  return asString(reports.map(({ data }) => data.starter).find(isString) ?? reports[0]?.data.old);
}

export function comparedAs(
  events: readonly LogEvent[],
  harness: string,
  upTo = events.length - 1,
): { comparison: string; against: string; reading: string }[] {
  return lastReports(events, "current", upTo).flatMap(({ session, data }) =>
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
  return anyValid(valid?.[side]) ? "saturated" : "unsolvable";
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
  const versions = asStrings(data.versions);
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
    const first = eventsOf(events, REPORTED).find(({ event }) => event.data.session === session)?.event.data
      .versions;
    const prior = aaOnly ? [] : asStrings(first);
    const kept = new Set(versions);
    return splitMirroredAA(
      source,
      [...new Set([...prior, ...versions])],
      { ...shared, harness },
      halved ? solves / 2 : solves,
    ).pairs.filter(({ task }) => kept.has(task));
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
      referenceValidAnswer: false,
      best: null,
      bestScores: null,
      last: null,
    };
    records.set(version, made);
    return made;
  };
  const wrong = wrongPassesIn(events);
  const references = new Set<string>(
    [
      ...eventsOf(events, REFERENCE_KINDS).map(({ event }) => asString(event.data.harness)),
      ...eventsOf(events, ["campaign.opened", STARTED, REPORTED]).map(({ event }) =>
        asString(event.data.starter),
      ),
    ].filter(isString),
  );
  const passedTasks = new Set<string>();
  const referencePassedTasks = new Set<string>();
  const rejectedIn = new Map<string, string[]>();
  for (const solve of ranUnder(events)) {
    const { task, harness } = solve.under;
    const { comparison } = solve.start;
    if (passed(solve) === true && !wrong.has(solve.id)) {
      passedTasks.add(task);
      if (references.has(harness)) referencePassedTasks.add(task);
    }
    if (!isString(comparison)) continue;
    const key = solveKey(comparison, task, harness);
    if (rejected(solve.ending)) rejectedIn.set(key, [...(rejectedIn.get(key) ?? []), solve.id]);
  }
  const reportAt = new Map(lastReports(events, "all").map((report) => [report.index, report]));
  const reference = referenceOf(events);
  const rulings = effectiveRulings(events);
  const awaiting = new Set<string>();
  for (const { index, event } of eventsOf(events, [...RECORD_KINDS, REPORTED])) {
    const { kind, data } = event;
    if (kind === REPORTED) {
      const report = reportAt.get(index);
      if (report !== undefined) {
        addReportReading(events, report, { reference, rulings, recordOf, rejectedIn, awaiting });
      }
      continue;
    }
    const version = asString(data.version) ?? "";
    if (kind === "task.state") {
      if (data.state === "held") awaiting.delete(version);
    } else if (kind === "task.gate") {
      const valid = asRecord(data.reference)?.valid;
      if (isNumber(valid) && valid > 0) {
        const record = recordOf(version);
        record.validAnswer = true;
        record.referenceValidAnswer = true;
      }
    } else {
      const record = recordOf(version);
      record.validAnswer = true;
      record.referenceValidAnswer = true;
      recordFeasibleBest(record, asRecord(data.objective));
    }
  }
  for (const task of passedTasks) recordOf(task).validAnswer = true;
  for (const task of referencePassedTasks) recordOf(task).referenceValidAnswer = true;
  const awaitingReview = [...awaiting].filter((version) => held.has(version));
  return { records: [...records.values()], awaitingReview, held: heldOut, released };
}

function addReportReading(
  events: readonly LogEvent[],
  report: ComparisonReport,
  ctx: {
    readonly reference: string | null;
    readonly rulings: ReadonlyMap<string, string | null>;
    readonly recordOf: (version: string) => TaskRecord;
    readonly rejectedIn: ReadonlyMap<string, readonly string[]>;
    readonly awaiting: Set<string>;
  },
): void {
  const { session, data } = report;
  const { reference, rulings, recordOf, rejectedIn, awaiting } = ctx;
  const side = data.fresh === reference ? "fresh" : data.old === reference ? "old" : null;
  const refHarness = side === null ? undefined : data[side];
  for (const task of asStrings(data.aside)) {
    const record = recordOf(task);
    record.last = "awaiting-review";
    const own = isString(refHarness) ? (rejectedIn.get(solveKey(session, task, refHarness)) ?? []) : [];
    if (own.some((solve) => rulings.get(solve) !== "solver-fail")) {
      awaiting.delete(task);
      awaiting.add(task);
    }
  }
  for (const pair of pairsReported(events, report)) {
    const record = recordOf(pair.task);
    record.last = side === null ? "earlier-reference" : `reference-${validityConsistency(pair[side])}`;
    awaiting.delete(pair.task);
  }
}

export const canonicalFamily = (family: string): string => family.trim().toLowerCase();

export function releasedFamiliesOf(
  events: readonly LogEvent[],
  families: ReadonlyMap<string, string | null> = familiesOf(events),
  upTo = events.length - 1,
): Set<string> {
  const released = new Set<string>();
  for (const { event } of eventsOf(events, "task.state", upTo)) {
    for (const version of releasedVersions(event.data)) {
      const family = families.get(version);
      if (isString(family) && family !== "") released.add(family);
    }
  }
  return released;
}

export const freshIncumbent = (events: readonly LogEvent[], upTo = events.length - 1): boolean =>
  eventsOf(events, "campaign.opened", upTo).at(-1)?.event.data.freshIncumbent === true;

export function pendingDecision(events: readonly LogEvent[]) {
  const marker = eventsOf(events, "build.checkpoint").findLast(({ event }) => isString(event.data.incumbent));
  if (marker === undefined) return null;
  const { incumbent, harness } = marker.event.data;
  if (!isString(incumbent) || !isString(harness)) return null;
  if (
    eventsOf(events, [...REFERENCE_KINDS, REPORTED]).some(
      ({ index, event: { kind, data } }) =>
        index > marker.index &&
        (isReferenceChange(kind) || (kind === REPORTED && data.old === incumbent && data.fresh === harness)),
    )
  )
    return null;
  return { after: marker.index, old: incumbent, fresh: harness };
}

export const poolOf = memoByArray((events: readonly LogEvent[]) => {
  const { records, awaitingReview, held, released } = taskRecords(events);
  const pending = pendingDecision(events);
  const prior = new Set(freshIncumbent(events) ? [] : beforePromotion(events).held);
  if (pending !== null) {
    for (const { index, event } of eventsOf(events, "task.proposed")) {
      if (index <= pending.after && isString(event.data.version)) prior.add(event.data.version);
    }
  }
  const awaitingReviewSet = new Set(awaitingReview);
  const families = familiesOf(events);
  const releasedFamilies = new Set([...releasedFamiliesOf(events, families)].map(canonicalFamily));
  const inReleasedFamily = (task: string) => {
    const family = families.get(task);
    return isString(family) && releasedFamilies.has(canonicalFamily(family));
  };
  const eligible = held.filter((task) => !awaitingReviewSet.has(task) && !inReleasedFamily(task));
  return {
    held: held.length,
    released: released.length,
    frontier: eligible.filter((task) => !prior.has(task)),
    awaitingReview,
    feasible: new Set(records.flatMap(({ version, validAnswer }) => (validAnswer ? [version] : []))),
    referenceFeasible: new Set(
      records.flatMap(({ version, referenceValidAnswer }) => (referenceValidAnswer ? [version] : [])),
    ),
    bests: new Map(records.flatMap(({ version, best }) => (best === null ? [] : [[version, best] as const]))),
    bestScores: new Map(
      records.flatMap(({ version, bestScores }) =>
        bestScores === null ? [] : [[version, bestScores] as const],
      ),
    ),
    outcomes: new Map(
      records.flatMap(({ version, last }) => (last === null ? [] : [[version, last] as const])),
    ),
  };
});

export function activePromotionAt(events: readonly LogEvent[], upTo = events.length - 1): number | null {
  const installed = new Map<string, number>();
  let current: number | null = null;
  for (const {
    index,
    event: { kind, data },
  } of eventsOf(events, REFERENCE_KINDS, upTo)) {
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

const PUBLIC_TASK_KEYS = new WeakMap<LogEvent, string>();

function publicTaskKey(event: LogEvent, version: string): string {
  const cached = PUBLIC_TASK_KEYS.get(event);
  if (cached !== undefined) return cached;
  const { data } = event;
  const task = asRecord(data.task);
  const taskId = asString(task?.taskId) ?? asString(data.taskId);
  const family = asString(task?.family) ?? asString(data.family);
  const key =
    taskId === null
      ? version
      : hashJsonValue({
          taskId,
          ...(family === null ? {} : { family }),
          ...(task?.publicInput === undefined ? {} : { publicInput: task.publicInput }),
        });
  PUBLIC_TASK_KEYS.set(event, key);
  return key;
}

export function publicDraw(events: readonly LogEvent[], versions: readonly string[], seed: string): string[] {
  const unique = [...new Set(versions)];
  const wanted = new Set(unique);
  const keys = new Map<string, string>();
  for (const { event } of eventsOf(events, "task.proposed")) {
    const version = asString(event.data.version);
    if (version !== null && wanted.has(version)) keys.set(version, publicTaskKey(event, version));
  }
  return unique
    .map((version) => {
      const key = keys.get(version) ?? version;
      return { version, key, rank: sha256(`${seed}:${key}`) };
    })
    .toSorted((a, b) => compareCodeUnits(a.rank, b.rank) || compareCodeUnits(a.key, b.key))
    .map(({ version }) => version);
}

function referenceFailedTasks(events: readonly LogEvent[]): Set<string> {
  const reference = referenceOf(events);
  const rulings = effectiveRulings(events);
  const started = new Map(
    eventsOf(events, STARTED).flatMap(({ event: { data } }) =>
      isString(data.session) ? [[data.session, data] as const] : [],
    ),
  );
  const byComparison = Map.groupBy(
    ranUnder(events).filter(
      (solve) =>
        solve.under.side === "test" && isString(solve.start.comparison) && solve.under.harness === reference,
    ),
    (solve) => asString(solve.start.comparison) ?? "",
  );
  const failed = new Set<string>();
  for (const { session, data } of lastReports(events, "all")) {
    const required = (started.get(session)?.noise === true ? 2 : 1) * Number(data.solves);
    const wrong = wrongPasses(asRecord(asRecord(data.settled)?.passes) ?? {});
    const own = (byComparison.get(session) ?? []).filter((solve) => settingId(solve.under) === data.setting);
    for (const [task, list] of Map.groupBy(own, (solve) => solve.under.task)) {
      if (list.some((solve) => isExcludedRejection(events, solve, rulings))) {
        failed.delete(task);
        continue;
      }
      const counted = list.filter((solve) => passed(solve) !== null).slice(0, required);
      if (counted.length < required) continue;
      if (counted.every((solve) => passed(solve) === true && !wrong.has(solve.id))) {
        failed.delete(task);
      } else {
        failed.add(task);
      }
    }
  }
  return failed;
}

export function releaseOrder(
  events: readonly LogEvent[],
  pool: readonly string[],
  count: number,
  seed: string,
): [string, string][] {
  const { held, released } = taskSets(events);
  const heldSet = new Set(held);
  const releasedSet = new Set(released);
  const prior = beforePromotion(events);
  const priorEpoch = new Set([...prior.held, ...prior.released]);
  const failed = [...referenceFailedTasks(events)].filter(
    (version) => !priorEpoch.has(version) && (heldSet.has(version) || releasedSet.has(version)),
  );
  const poolSet = new Set(pool);
  const failedLimit = Math.floor(failed.length / 2);
  const failedAlreadyReleased = failed.filter((version) => releasedSet.has(version)).length;
  const failedSet = new Set(failed);
  const rest = pool.filter((version) => !failedSet.has(version));
  const familyByVersion = familiesOf(events);
  const familyOf = (version: string) => familyByVersion.get(version) ?? version;
  const membersByFamily = Map.groupBy(pool, familyOf);
  const chosen: string[] = [];
  let failedReleased = failedAlreadyReleased;
  const seenFamilies = new Set<string>();
  const candidates = [
    ...publicDraw(
      events,
      failed.filter((version) => poolSet.has(version)),
      seed,
    ),
    ...publicDraw(events, rest, seed),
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
  return chosen.map((version) => [
    version,
    failedSet.has(version) ? ": the reference harness failed it in the last comparison, and it is" : ":",
  ]);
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
        saturated: isReferenceSaturated(pair, best),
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

export function spent(events: readonly LogEvent[], id: string): string | null {
  const mine = eventsOf(events, ["build.started", BUILD_FINISHED]).filter(
    ({ event: { data } }) => data.session === id,
  );
  if (!mine.some(({ event: { kind } }) => kind === "build.started")) return null;
  const endedAs = mine.findLast(({ event: { kind } }) => kind === BUILD_FINISHED)?.event.data.ended;
  if (endedAs === undefined) {
    return `session ${id} started and never finished; a round does not run a second session under one id`;
  }
  return INTERRUPTED.has(endedAs)
    ? `session ${id} ${endedAs === "killed" ? "was killed" : "crashed"}, so what it froze is not compared`
    : null;
}

type PracticeRecord = { readonly solves: string[]; passed: number };

export function referenceAtStart(events: readonly LogEvent[]) {
  const changes = eventsOf(events, ["build.started", "harness.promoted", "harness.reverted"]).filter(
    ({ event }, i) => i === 0 || isReferenceChange(event.kind) || isString(event.data.reference),
  );
  return (started: number) => {
    const at = changes.findLast(({ index }) => index < started)?.event.data;
    return at?.harness ?? at?.reference ?? at?.parent;
  };
}

export function practiceRecords(
  events: readonly LogEvent[],
  digest?: string | null,
  referenceDigest: string | null = null,
  setting: string | null = null,
) {
  const stands = effectiveRulings(events);
  const records = new Map<string, Map<string, PracticeRecord>>();
  const referenceAt = referenceAtStart(events);
  const former = new Set(
    eventsOf(events, "harness.reverted")
      .map(({ event }) => event.data.from)
      .filter(isString),
  );
  const candidates = new Map<string, Map<string, PracticeRecord>>();
  const selected = new Map<string, string>();
  const history = new Map<string, Map<string, PracticeRecord>>();
  const states = taskStates(events);
  const finished = ended(practiceRan(events)).filter(
    ({ under }) => !states.has(under.task) || states.get(under.task) === "released",
  );
  const current = finished.findLast(
    ({ under }) => under.harness === digest || under.harness === referenceDigest,
  );
  const activeUnder = digest === undefined ? undefined : (current ?? finished.at(-1))?.under;
  const activeSetting = setting ?? (activeUnder === undefined ? null : settingId(activeUnder));
  let excluded = 0;
  for (const solve of finished) {
    const { harness, task } = solve.under;
    if (activeSetting !== null && settingId(solve.under) !== activeSetting) continue;
    if (solve.ending?.outcome === "non-result") continue;
    const pass = passed(solve);
    if (isExcludedRejection(events, solve, stands) || pass === null) {
      if (harness === digest) excluded += 1;
      continue;
    }
    const at = referenceAt(solve.started);
    const add = (index: typeof records) => {
      const byDigest = index.get(task) ?? new Map<string, PracticeRecord>();
      const held = byDigest.get(harness) ?? { solves: [], passed: 0 };
      held.solves.push(solve.id);
      if (pass) held.passed += 1;
      byDigest.set(harness, held);
      index.set(task, byDigest);
    };
    add(records);
    if (harness === referenceDigest) continue;
    if (at === harness && former.has(harness)) add(history);
    if (isString(at) && at !== harness) {
      add(candidates);
      if (selected.get(task) !== digest || !selected.has(task)) selected.set(task, harness);
    }
  }
  const candidateFor = (task: string, previous: boolean) => {
    const key = previous ? selected.get(task) : digest;
    if (!isString(key)) return null;
    const record = candidates.get(task)?.get(key);
    return record === undefined ? null : { digest: key, ...record };
  };
  return { records, excluded, finished, candidateFor, history, former, digest, referenceDigest };
}
