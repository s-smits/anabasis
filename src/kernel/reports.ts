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
  objectiveRuleIn,
  pairArms,
  type Paired,
  scoresIn,
  splitMirroredAA,
  THRIFT,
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
import { validScores } from "./verify.ts";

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

export function lastReports(
  events: readonly LogEvent[],
  read: "all" | "current" = "current",
  upTo = events.length,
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

export const opponentOf = (events: readonly LogEvent[], upTo = events.length): string | null =>
  promoted(events, upTo);

export function thriftLossBudget(events: readonly LogEvent[], upTo = events.length): number {
  let chain: { readonly harness: string; readonly at: number }[] = [];
  const firstAt = new Map<string, number>();
  for (const {
    index,
    event: { kind, data },
  } of eventsOf(events, REFERENCE_KINDS, upTo)) {
    const harness = asString(data.harness);
    if (harness === null) continue;
    if (kind === REVERTED) {
      const at = chain.findLastIndex((entry) => entry.harness === harness);
      const prior = firstAt.get(harness);
      chain = at === -1 && prior !== undefined ? [{ harness, at: prior }] : chain.slice(0, at + 1);
    } else {
      chain = [...chain.filter((entry) => entry.harness !== harness), { harness, at: index }];
      firstAt.set(harness, index);
    }
  }
  const reports = lastReports(events, "current", upTo);
  let drift = 0;
  for (const { harness, at } of chain) {
    const step = reports.findLast(
      ({ index, data }) => index < at && data.fresh === harness && data.reading === "step",
    );
    const delta = step === undefined ? 0 : (mean(scoresIn(step.data.scored)) ?? 0);
    drift = Math.min(0, drift + delta);
  }
  return Math.round((THRIFT.loss + drift) * 1000) / 1000;
}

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

export const referenceOf = (events: readonly LogEvent[], upTo = events.length): string | null =>
  opponentOf(events, upTo) ?? standingOf(events, upTo);

export function standingOf(events: readonly LogEvent[], upTo = events.length): string | null {
  const current = promoted(events, upTo);
  if (current !== null) return current;
  const reports = lastReports(events, "current", upTo);
  return asString(reports.map(({ data }) => data.starter).find(isString) ?? reports[0]?.data.old);
}

export function referenceSideOf(events: readonly LogEvent[], upTo = events.length) {
  const standing = standingOf(events, upTo);
  return ({ data }: Pick<ComparisonReport, "data">): "old" | "fresh" | null =>
    data.fresh === standing ? "fresh" : data.old === standing ? "old" : null;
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
  if (sides !== "both") {
    const first = eventsOf(events, REPORTED).find(({ event }) => event.data.session === session)?.event.data
      .versions;
    const kept = new Set(versions);
    return splitMirroredAA(
      source,
      [...new Set([...asStrings(first), ...versions])],
      { ...shared, harness: sides === "fresh" ? fresh : old },
      Math.ceil(solves / 2),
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
): Map<string, number> {
  const released = new Map<string, number>();
  for (const { index, event } of eventsOf(events, "task.state", upTo)) {
    for (const version of releasedVersions(event.data)) {
      const family = families.get(version);
      if (hasText(family)) released.set(canonicalFamily(family), index);
    }
  }
  return released;
}

export function shownFamiliesOf(events: readonly LogEvent[], upTo = events.length): Set<string> {
  const families = familiesOf(events);
  const shown = new Set(
    eventsOf(events, "referee.marks", upTo).flatMap(({ event: { data } }) =>
      data.shown === true ? [data.solve] : [],
    ),
  );
  return new Set(
    practiceRan(events, upTo).flatMap(({ id, under }) => {
      const family = families.get(under.task);
      return shown.has(id) && hasText(family) ? [canonicalFamily(family)] : [];
    }),
  );
}

export const freshIncumbent = (events: readonly LogEvent[], upTo = events.length): boolean =>
  eventsOf(events, "campaign.opened", upTo).at(-1)?.event.data.freshIncumbent === true;

export function pendingDecision(events: readonly LogEvent[], upTo = events.length) {
  const frozen = eventsOf(events, "build.checkpoint", upTo)
    .flatMap(({ index, event: { data } }) =>
      isString(data.incumbent) ? [{ after: index, old: data.incumbent, fresh: asString(data.harness) }] : [],
    )
    .at(-1);
  if (!isString(frozen?.fresh)) return null;
  const { after, old, fresh } = frozen;
  const decided = eventsOf(events, [...REFERENCE_KINDS, REPORTED], upTo).some(
    ({ index, event: { kind, data } }) =>
      index > after && (isReferenceChange(kind) || (data.old === old && data.fresh === fresh)),
  );
  const moved = opponentOf(events, upTo) !== opponentOf(events, after);
  return decided || moved ? null : { after, old, fresh };
}

const openingTasks = (events: readonly LogEvent[], upTo?: number): unknown[] =>
  eventsOf(events, "task.proposed", upTo).flatMap(({ event: { data } }) =>
    data.session === undefined ? [data.version] : [],
  );

function comparedTasks(events: readonly LogEvent[], reports: readonly ComparisonReport[]): string[] {
  const screened = new Map<unknown, boolean>(
    reports.map(({ session, data }) => [session, data.screened === true]),
  );
  return eventsOf(events, STARTED).flatMap(({ event: { data } }) => {
    const cut = screened.get(data.session);
    if (cut === undefined) return [];
    return asStrings(data.tasks).slice(0, cut && isNumber(data.screen) ? data.screen : undefined);
  });
}

function computePool(events: readonly LogEvent[], upTo = events.length) {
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
  const [sideOf, rulings, awaiting] = [
    referenceSideOf(events, upTo),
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
      const side = sideOf(report);
      for (const task of asStrings(report.data.aside)) {
        outcomes.set(task, "awaiting-review");
        const own = rejectedIn.get(solveKey(report.session, task, textOf(report.data.old))) ?? [];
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
  const activeAt = freshIncumbent(events, upTo) ? null : activePromotionAt(events, upTo);
  const uncountable = freshIncumbent(events, upTo)
    ? [...openingTasks(events, upTo), ...comparedTasks(events, lastReports(events, "all", upTo))]
    : [];
  const prior = new Set<unknown>([
    ...(activeAt === null ? [] : taskSets(events, activeAt).held),
    ...uncountable,
  ]);
  const awaitingReview = [...awaiting].filter((v) => heldSet.has(v));
  const families = familiesOf(events);
  const releases = releasedFamiliesOf(events, families, upTo);
  const shown = shownFamiliesOf(events, upTo);
  const proposed = new Map(
    eventsOf(events, "task.proposed", upTo).map(({ index, event }) => [event.data.version, index]),
  );
  const frontier = held.filter((task) => {
    const family = canonicalFamily(families.get(task) ?? "");
    const closed = shown.has(family) ? Infinity : (releases.get(family) ?? -1);
    return !awaiting.has(task) && !prior.has(task) && closed < (proposed.get(task) ?? 0);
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

const fullPool = memoByArray((events: readonly LogEvent[]) => computePool(events));

export function poolOf(events: readonly LogEvent[], upTo?: number) {
  return upTo === undefined ? fullPool(events) : computePool(events, upTo);
}

export function activePromotionAt(events: readonly LogEvent[], upTo = events.length): number | null {
  const installed = new Map<unknown, number>();
  let current: number | null = null;
  for (const {
    index,
    event: { kind, data },
  } of eventsOf(events, REFERENCE_KINDS, upTo)) {
    if (kind === REVERTED) {
      current = installed.get(data.harness) ?? null;
    } else {
      installed.set(data.harness, index);
      current = index;
    }
  }
  return current;
}

export function publicDraw(events: readonly LogEvent[], versions: readonly string[], seed: string): string[] {
  const proposed = new Map(eventsOf(events, "task.proposed").map(({ event }) => [event.data.version, event]));
  return [...new Set(versions)]
    .map((version) => {
      const event = proposed.get(version);
      const key = event === undefined ? version : publicTaskKey(event, version);
      return { version, key, rank: sha256(`${seed}:${key}`) };
    })
    .toSorted((a, b) => compareCodeUnits(a.rank, b.rank) || compareCodeUnits(a.key, b.key))
    .map(({ version }) => version);
}

export function freshPractice(events: readonly LogEvent[], practice: number): string[] {
  if (practice === 0 || pendingDecision(events) !== null) return [];
  const last = lastReports(events).at(-1);
  if (last?.data.reading === "check-defects") return [];
  const due = new Set<unknown>(last === undefined ? openingTasks(events) : comparedTasks(events, [last]));
  return taskSets(events).held.filter((version) => due.has(version));
}

const MAX_SEALED_PER_RELEASE = 6;

export function practiceSplit(
  events: readonly LogEvent[],
  seed: string,
  upTo = events.length,
): { readonly open: readonly string[]; readonly sealed: readonly string[] } {
  const active = new Set(taskSets(events, upTo).released);
  if (active.size === 0) return { open: [], sealed: [] };
  const families = familiesOf(events);
  const initiallySealed = new Set<string>();
  let release = 0;
  for (const { event } of eventsOf(events, "task.state", upTo)) {
    const batch = releasedVersions(event.data);
    if (batch.length === 0) continue;
    const nth = release;
    release += 1;
    const cap = Math.min(MAX_SEALED_PER_RELEASE, Math.floor(batch.length / 3));
    if (cap <= 0) continue;
    const ordered = publicDraw(events, batch, `${seed}:release:${String(nth)}`);
    const byFamily = new Map<string, string[]>();
    for (const version of ordered) {
      const fam = canonicalFamily(families.get(version) ?? version);
      pushTo(byFamily, fam, version);
    }
    let taken = 0;
    for (const versions of byFamily.values()) {
      if (taken + versions.length <= cap) {
        for (const version of versions) initiallySealed.add(version);
        taken += versions.length;
      }
    }
  }
  const rulings = effectiveRulings(events, upTo);
  const harnessesByTask = new Map<string, Set<string>>();
  for (const solve of ended(practiceRan(events, upTo))) {
    if (
      passed(solve) === null ||
      !active.has(solve.under.task) ||
      isExcludedRejection(events, solve, rulings)
    )
      continue;
    const set = harnessesByTask.get(solve.under.task) ?? new Set<string>();
    set.add(solve.under.harness);
    harnessesByTask.set(solve.under.task, set);
  }
  const [open, sealed]: [string[], string[]] = [[], []];
  for (const version of taskSets(events, upTo).released) {
    const isSealed = initiallySealed.has(version) && (harnessesByTask.get(version)?.size ?? 0) < 2;
    (isSealed ? sealed : open).push(version);
  }
  return { open, sealed };
}

export function familyConcentration(families: readonly (string | null | undefined)[], planned: number) {
  const valid = families.filter((family): family is string => isString(family) && family !== "");
  const ranked = Object.entries(countBy(valid, (family) => family)).toSorted(([, a], [, b]) => b - a);
  const [topFamily = null, top = 0] = ranked[0] ?? [];
  return {
    total: families.length,
    distinct: ranked.length,
    top,
    topFamily,
    concentrated: top * 4 > Math.max(valid.length, planned),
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
  const starts = eventsOf(events, "build.started", upTo).flatMap(({ index, event: { data } }) =>
    session === undefined || data.session === session
      ? [{ index, harness: asString(data.reference ?? data.parent), named: isString(data.reference) }]
      : [],
  );
  const installed = eventsOf(events, REFERENCE_KINDS, upTo).map(({ index, event: { data } }) => ({
    index,
    harness: asString(data.harness),
    named: true,
  }));
  const changes = [...starts, ...installed]
    .toSorted((a, b) => a.index - b.index)
    .filter(({ named }, i) => i === 0 || named);
  return (started: number) => changes.findLast(({ index }) => index < started)?.harness ?? undefined;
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
    const pass = passed(solve);
    if (pass === null) continue;
    if (isExcludedRejection(events, solve, stands)) {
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
    const key = (previous ? selected.get(task) : digest) ?? "";
    const record = candidates.get(task)?.get(key);
    return record === undefined ? null : { digest: key, ...record };
  };
  return { records, excluded, finished, candidateFor, history, former, digest, referenceDigest };
}
