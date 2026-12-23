import {
  countedSolves,
  effectiveRulings,
  ended,
  failWrongPasses,
  familiesOf,
  isExcludedRejection,
  passed,
  practiceRan,
  ranUnder,
  rejected,
  settingId,
  verdictsOf,
  wrongPasses,
  wrongPassesIn,
} from "./solves.ts";
import { compareCodeUnits, sha256 } from "../meta/digest.ts";
import {
  asArray,
  asRecord,
  asString,
  asStrings,
  isNumber,
  isString,
  type JsonObject,
  keyIfDefined,
  memoByArray,
  numberOf,
  textOf,
} from "../meta/json-shape.ts";
import { countBy, hasText, mean, pushTo } from "../meta/text.ts";
import {
  judgeIn,
  minUnanimousTasks,
  objectiveCeiling,
  objectiveRuleIn,
  objectiveScoreDelta,
  pairArms,
  type Paired,
  splitMirroredAA,
  TIE_TOLERANCE,
  validityConsistency,
} from "./compare.ts";
import {
  type EventKind,
  eventsOf,
  isReferenceChange,
  type LogEvent,
  publicTaskKey,
  REFERENCE_KINDS,
} from "./log.ts";
import { releasedVersions, taskSets, taskStates } from "./task.ts";
import { objectiveOf, validScores } from "./verify.ts";

export interface ComparisonReport {
  readonly session: string;
  readonly index: number;
  readonly data: JsonObject;
}

type Outcome =
  "reference-all" | "reference-partial" | "reference-none" | "earlier-reference" | "awaiting-review";

export interface Cap {
  readonly dollars: number;
  readonly reserve: number;
}

export const MAX_STALLED_ROUNDS = 6;
export const INTERRUPTED: ReadonlySet<unknown> = new Set(["killed", "crashed"]);
const REPORTED = "comparison.reported";
const STARTED = "comparison.started";
const BUILD_FINISHED = "build.finished";
const REVERTED = "harness.reverted";
const RECORD_KINDS: readonly EventKind[] = ["task.state", "task.gate", "task.feasible", REPORTED];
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
  upTo = events.length,
): ComparisonReport[] {
  return read === "current" && upTo >= events.length - 1
    ? currentReports(events).slice()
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

export const promoted = (events: readonly LogEvent[], upTo = events.length): string | null =>
  asString(eventsOf(events, REFERENCE_KINDS, upTo).at(-1)?.event.data.harness);

const endingAt = (last: LogEvent | undefined) =>
  last?.kind === "campaign.ended" && isString(last.data.ending)
    ? { ending: last.data.ending, why: textOf(last.data.why) }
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

export function referenceOf(events: readonly LogEvent[], upTo = events.length): string | null {
  const current = promoted(events, upTo);
  if (current !== null) return current;
  const reports = lastReports(events, "current", upTo);
  return asString(reports.map(({ data }) => data.starter).find(isString) ?? reports[0]?.data.old);
}

export function comparedAs(
  events: readonly LogEvent[],
  harness: string,
  upTo = events.length,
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
  if (valid === null) return "open";
  const informativeCount = asRecord(valid.informative)?.[side];
  const floor = numberOf(report.level) > 0 ? minUnanimousTasks(numberOf(report.level)) : 1;
  if (!isNumber(informativeCount) || informativeCount >= floor) return "open";
  return asArray(valid[side]).some((n, at) => at > 0 && numberOf(n) > 0) ? "saturated" : "unsolvable";
}

export function maxStalledRoundsOf(events: readonly LogEvent[]): number {
  return numberOf(eventsOf(events, "campaign.opened").at(-1)?.event.data.patience, MAX_STALLED_ROUNDS);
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

export const canonicalFamily = (family: string): string => family.trim().toLowerCase();

export function releasedFamiliesOf(
  events: readonly LogEvent[],
  families: ReadonlyMap<string, string | null> = familiesOf(events),
  upTo = events.length,
): Set<string> {
  const released = new Set<string>();
  for (const { event } of eventsOf(events, "task.state", upTo)) {
    for (const version of releasedVersions(event.data)) {
      const family = families.get(version);
      if (hasText(family)) released.add(family);
    }
  }
  return released;
}

export const freshIncumbent = (events: readonly LogEvent[], upTo = events.length): boolean =>
  eventsOf(events, "campaign.opened", upTo).at(-1)?.event.data.freshIncumbent === true;

export function pendingDecision(events: readonly LogEvent[], upTo = events.length) {
  const marker = eventsOf(events, "build.checkpoint", upTo).findLast(({ event }) =>
    isString(event.data.incumbent),
  );
  const { incumbent, harness } = marker?.event.data ?? {};
  if (marker === undefined || !isString(incumbent) || !isString(harness)) return null;
  if (
    eventsOf(events, [...REFERENCE_KINDS, REPORTED], upTo).some(
      ({ index, event: { kind, data } }) =>
        index > marker.index &&
        (isReferenceChange(kind) || (kind === REPORTED && data.old === incumbent && data.fresh === harness)),
    )
  )
    return null;
  return { after: marker.index, old: incumbent, fresh: harness };
}

function computePool(events: readonly LogEvent[], upTo: number) {
  const { held, released } = taskSets(events, upTo);
  const heldSet = new Set(held);
  const feasible = new Set<string>();
  const referenceFeasible = new Set<string>();
  const bests = new Map<string, number>();
  const bestScores = new Map<string, Readonly<Record<string, number>>>();
  const outcomes = new Map<string, Outcome>();
  const wrong = wrongPassesIn(events, upTo);
  const references = new Set<string>(
    [
      ...eventsOf(events, REFERENCE_KINDS, upTo).map(({ event }) => asString(event.data.harness)),
      ...eventsOf(events, ["campaign.opened", STARTED, REPORTED], upTo).map(({ event }) =>
        asString(event.data.starter),
      ),
    ].filter(isString),
  );
  const rejectedIn = new Map<string, string[]>();
  for (const solve of ranUnder(events, countedSolves(events, upTo), upTo)) {
    const { task, harness } = solve.under;
    if (passed(solve) === true && !wrong.has(solve.id)) {
      feasible.add(task);
      if (references.has(harness)) referenceFeasible.add(task);
    }
    if (isString(solve.start.comparison) && rejected(solve.ending)) {
      pushTo(rejectedIn, solveKey(solve.start.comparison, task, harness), solve.id);
    }
  }
  const reportAt = new Map(lastReports(events, "all", upTo).map((report) => [report.index, report]));
  const [reference, rulings, awaiting] = [
    referenceOf(events, upTo),
    effectiveRulings(events, upTo),
    new Set<string>(),
  ];
  for (const {
    index,
    event: { kind, data },
  } of eventsOf(events, RECORD_KINDS, upTo)) {
    if (kind === REPORTED) {
      const report = reportAt.get(index);
      if (report === undefined) continue;
      const side = report.data.fresh === reference ? "fresh" : report.data.old === reference ? "old" : null;
      const refHarness = side === null ? undefined : report.data[side];
      for (const task of asStrings(report.data.aside)) {
        outcomes.set(task, "awaiting-review");
        const own = isString(refHarness)
          ? (rejectedIn.get(solveKey(report.session, task, refHarness)) ?? [])
          : [];
        if (own.some((solve) => rulings.get(solve) !== "solver-fail")) {
          awaiting.delete(task);
          awaiting.add(task);
        }
      }
      for (const pair of pairsReported(events, report)) {
        outcomes.set(
          pair.task,
          side === null ? "earlier-reference" : `reference-${validityConsistency(pair[side])}`,
        );
        awaiting.delete(pair.task);
      }
      continue;
    }
    const version = textOf(data.version);
    if (kind === "task.state") {
      if (data.state === "held") awaiting.delete(version);
      continue;
    }
    if (kind !== "task.feasible" && numberOf(asRecord(data.reference)?.valid) <= 0) continue;
    feasible.add(version);
    referenceFeasible.add(version);
    const obj = kind === "task.feasible" ? asRecord(data.objective) : null;
    if (obj === null || !isNumber(obj.measure)) continue;
    const { measure, direction } = obj;
    const prev = bests.get(version);
    const better = prev === undefined || (direction === "lower" ? measure < prev : measure > prev);
    if (!better && (prev !== measure || bestScores.has(version))) continue;
    bests.set(version, measure);
    const scores = validScores(obj.scores);
    if (scores !== null) bestScores.set(version, scores);
    else bestScores.delete(version);
  }
  const pending = pendingDecision(events, upTo);
  const prior = new Set(freshIncumbent(events, upTo) ? [] : beforePromotion(events, upTo).held);
  if (pending !== null) {
    for (const { index, event } of eventsOf(events, "task.proposed", upTo)) {
      if (index <= pending.after && isString(event.data.version)) prior.add(event.data.version);
    }
  }
  const awaitingReview = [...awaiting].filter((v) => heldSet.has(v));
  const families = familiesOf(events);
  const releasedFamilies = new Set([...releasedFamiliesOf(events, families, upTo)].map(canonicalFamily));
  const frontier = held.filter((task) => {
    const family = families.get(task);
    return (
      !awaiting.has(task) &&
      !prior.has(task) &&
      !(isString(family) && releasedFamilies.has(canonicalFamily(family)))
    );
  });
  return {
    held: held.length,
    released: released.length,
    frontier,
    awaitingReview,
    feasible,
    referenceFeasible,
    bests,
    bestScores,
    outcomes,
  };
}

const fullPool = memoByArray((events: readonly LogEvent[]) => computePool(events, events.length - 1));

export function poolOf(events: readonly LogEvent[], upTo = events.length) {
  return upTo >= events.length - 1 ? fullPool(events) : computePool(events, upTo);
}

export function activePromotionAt(events: readonly LogEvent[], upTo = events.length): number | null {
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

function beforePromotion(events: readonly LogEvent[], upTo = events.length) {
  const at = activePromotionAt(events, upTo);
  return at === null ? { states: new Map(), held: [], released: [] } : taskSets(events, at);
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
    (solve) => textOf(solve.start.comparison),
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
  const [heldSet, releasedSet, poolSet] = [new Set(held), new Set(released), new Set(pool)];
  const prior = beforePromotion(events);
  const priorEpoch = new Set([...prior.held, ...prior.released]);
  const failed = [...referenceFailedTasks(events)].filter(
    (v) => !priorEpoch.has(v) && (heldSet.has(v) || releasedSet.has(v)),
  );
  const failedSet = new Set(failed);
  const familyByVersion = familiesOf(events);
  const familyOf = (v: string) => familyByVersion.get(v) ?? v;
  const membersByFamily = Map.groupBy(pool, familyOf);
  const [chosen, seenFamilies]: [string[], Set<string>] = [[], new Set()];
  let failedReleased = failed.filter((v) => releasedSet.has(v)).length;
  const failedLimit = Math.floor(failed.length / 2);
  for (const version of [
    ...publicDraw(
      events,
      failed.filter((v) => poolSet.has(v)),
      seed,
    ),
    ...publicDraw(
      events,
      pool.filter((v) => !failedSet.has(v)),
      seed,
    ),
  ]) {
    const family = familyOf(version);
    if (seenFamilies.has(family)) continue;
    seenFamilies.add(family);
    const members = membersByFamily.get(family) ?? [];
    const famFailed = members.filter((m) => failedSet.has(m)).length;
    if (chosen.length + members.length > count || (famFailed > 0 && failedReleased + famFailed > failedLimit))
      continue;
    chosen.push(...members);
    failedReleased += famFailed;
  }
  return chosen.map((v) => [
    v,
    failedSet.has(v) ? ": the reference harness failed it in the last comparison, and it is" : ":",
  ]);
}

function creditLost(events: readonly LogEvent[], { session, data }: ComparisonReport): Map<string, number> {
  const rule = objectiveRuleIn(data);
  const { bests } = poolOf(events);
  const [rulings, verdicts] = [effectiveRulings(events), verdictsOf(events)];
  const wrong = wrongPasses(asRecord(asRecord(data.settled)?.passes) ?? {});
  const own = ranUnder(events).filter(
    (solve) =>
      solve.under.side === "test" &&
      solve.start.comparison === session &&
      solve.under.harness === data.old &&
      passed(solve) !== null &&
      !isExcludedRejection(events, solve, rulings),
  );
  const lostBy = (solve: (typeof own)[number]): number => {
    if (passed(solve) !== true || wrong.has(solve.id)) return 1;
    if (rule === undefined) return 0;
    const ceiling = objectiveCeiling(rule, bests.get(solve.under.task));
    return Math.max(0, objectiveScoreDelta(rule, ceiling, objectiveOf(verdicts.get(solve.id)?.checker)));
  };
  return new Map(
    [...Map.groupBy(own, ({ under }) => under.task)].map(([task, list]) => {
      const lost = mean(list.map(lostBy)) ?? 0;
      return [task, lost < TIE_TOLERANCE ? 0 : lost];
    }),
  );
}

export function freshPractice(events: readonly LogEvent[], count: number, seed: string): string[] {
  if (count === 0 || pendingDecision(events) !== null) return [];
  const last = lastReports(events).at(-1);
  const written = new Set(
    eventsOf(events, "task.gate").flatMap(({ index, event }) =>
      index > (last?.index ?? -1) ? [event.data.version] : [],
    ),
  );
  const { frontier } = poolOf(events);
  const chosen = frontier.filter((version) => written.has(version));
  if (last === undefined || last.data.reading === "check-defects") return chosen;
  const lost = creditLost(events, last);
  const answered = eventsOf(events, "task.state").some(({ event }) =>
    releasedVersions(event.data).some((version) => lost.has(version)),
  );
  if (answered) return chosen;
  const families = familiesOf(events);
  const familyOf = (version: string) => {
    const family = families.get(version);
    return hasText(family) ? canonicalFamily(family) : version;
  };
  const compared = publicDraw(
    events,
    frontier.filter((version) => !written.has(version)),
    seed,
  );
  const ranked = [...Map.groupBy(compared, familyOf).values()]
    .filter((members) => members.some((version) => lost.has(version)))
    .map((members) => ({ members, lost: members.reduce((sum, v) => sum + (lost.get(v) ?? 0), 0) }))
    .toSorted((one, other) => other.lost - one.lost);
  let size = 0;
  for (const family of ranked) {
    if (size > 0 && (family.lost === 0 || size + family.members.length > count)) continue;
    size += family.members.length;
    chosen.push(...family.members);
  }
  return chosen;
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

export function referenceAtStart(events: readonly LogEvent[], upTo = events.length, session?: string) {
  const changes = eventsOf(events, ["build.started", ...REFERENCE_KINDS], upTo)
    .filter(
      ({ event: { kind, data } }) =>
        session === undefined || isReferenceChange(kind) || data.session === session,
    )
    .filter(({ event }, i) => i === 0 || isReferenceChange(event.kind) || isString(event.data.reference));
  return (started: number) => {
    const at = changes.findLast(({ index }) => index < started)?.event.data;
    return at === undefined ? undefined : (at.harness ?? at.reference ?? at.parent);
  };
}

export function practiceRecords(
  events: readonly LogEvent[],
  digest?: string | null,
  referenceDigest: string | null = null,
  slice: { readonly setting: string | null; readonly upTo: number } | null = null,
) {
  const { upTo = events.length, setting = null } = slice ?? {};
  const [stands, referenceAt, states] = [
    effectiveRulings(events, upTo),
    referenceAtStart(events, upTo),
    taskStates(events, upTo),
  ];
  const [records, candidates, history, selected] = [
    new Map<string, Map<string, PracticeRecord>>(),
    new Map<string, Map<string, PracticeRecord>>(),
    new Map<string, Map<string, PracticeRecord>>(),
    new Map<string, string>(),
  ];
  const former = new Set(
    eventsOf(events, "harness.reverted", upTo)
      .map(({ event }) => event.data.from)
      .filter(isString),
  );
  const finished = ended(practiceRan(events, upTo)).filter(
    ({ under }) => !states.has(under.task) || states.get(under.task) === "released",
  );
  const activeSetting =
    setting ??
    (digest === undefined
      ? null
      : (() => {
          const picked =
            finished.findLast(({ under }) => under.harness === digest || under.harness === referenceDigest) ??
            finished.at(-1);
          return picked === undefined ? null : settingId(picked.under);
        })());
  const add = (
    index: Map<string, Map<string, PracticeRecord>>,
    solve: (typeof finished)[number],
    pass: boolean,
  ) => {
    const { task, harness } = solve.under;
    const byDigest = index.get(task) ?? new Map<string, PracticeRecord>();
    const held = byDigest.get(harness) ?? { solves: [], passed: 0 };
    held.solves.push(solve.id);
    if (pass) held.passed += 1;
    byDigest.set(harness, held);
    index.set(task, byDigest);
  };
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
    add(records, solve, pass);
    if (harness === referenceDigest) continue;
    if (at === harness && former.has(harness)) add(history, solve, pass);
    if (isString(at) && at !== harness) {
      add(candidates, solve, pass);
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
