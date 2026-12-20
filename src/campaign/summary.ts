import { pointsOf, scoresIn, testOf } from "../kernel/compare.ts";
import type { Tally } from "../kernel/compare.ts";
import { proposalsOf } from "../kernel/history.ts";
import { type EventKind, eventsOf, type LogEvent } from "../kernel/log.ts";
import { INTERRUPTED, lastReports, latestBuilt, pairsReported, promoted } from "../kernel/reports.ts";
import { ownedBy, ownersOf, traceKind } from "../kernel/trace.ts";
import { billedAll, billedParts } from "../kernel/meter.ts";
import {
  effectiveRulings,
  ended,
  isExcludedRejection,
  passed,
  practiceRan,
  type Ran,
  ranUnder,
  rulingsOf,
  solvesIn,
} from "../kernel/solves.ts";
import { admissionsOf, taskSets } from "../kernel/task.ts";
import { asNumber, asRecord, asString, isNumber, isString, numberOf, textOf } from "../meta/json-shape.ts";
import { countBy, mean } from "../meta/tally.ts";
import { type Supply, supplyOf } from "./admission.ts";
import type { Ruling } from "../audit/auditor.ts";
import { executedTasks, fixedIn, overlapOf, reported, STARTED } from "./comparison.ts";

export type PracticeFail = {
  readonly solve: string;
  readonly task: string;
  readonly harness: string;
  readonly kind: string | null;
};

export interface SideMean {
  readonly seconds: number | null;
  readonly billed: number;
  readonly turns: number;
}

export type CampaignStep =
  | ReturnType<typeof examStep>
  | ReturnType<typeof buildStep>
  | ReturnType<typeof compared>;

const TALLIED_READINGS: ReadonlySet<string> = new Set([
  "step",
  "no-step",
  "regressed",
  "narrow",
  "below-starter",
  "starter-unread",
]);

export const isTalliedComparison = (
  step: CampaignStep | undefined,
): step is ReturnType<typeof compared> & { readonly tally: Tally; readonly reading: string } =>
  step?.step === "comparison" && step.tally !== null && TALLIED_READINGS.has(step.reading ?? "");

export interface Campaign {
  readonly supply: Supply;
  readonly reference: string | null;
  readonly latest: string | null;
  readonly steps: readonly CampaignStep[];
  readonly fails: readonly PracticeFail[];
}

type Shared = ReturnType<typeof sharedOf>;

const EXAM_STARTED: EventKind = "exam.started";
const BUILD_STARTED: EventKind = "build.started";
const BOUND_KINDS: readonly EventKind[] = [
  EXAM_STARTED,
  "exam.finished",
  BUILD_STARTED,
  "build.finished",
  "draft.started",
  "draft.finished",
  STARTED,
  "comparison.reported",
  "campaign.ended",
];
const STEP_KINDS: readonly EventKind[] = [EXAM_STARTED, BUILD_STARTED, STARTED, "comparison.reported"];

function sharedOf(events: readonly LogEvent[]) {
  const bySession = (kind: EventKind) =>
    Map.groupBy(eventsOf(events, kind), ({ event }) => event.data.session);
  const [practised, rulings] = [practiceRan(events), effectiveRulings(events)];
  const endedAt = eventsOf(events, "campaign.ended");
  return {
    owners: ownersOf(events),
    practised,
    fails: practiceFails(events, practised, rulings),
    admissions: admissionsOf(events),
    reports: new Map(lastReports(events).map((report) => [report.session, report])),
    solves: Map.groupBy(solvesIn(events), ({ start }) => start.comparison),
    rulings: rulingsOf(events),
    settings: eventsOf(events, "campaign.setting").map(({ index: at, event: { data } }) => ({ at, data })),
    lastCut: Math.max(eventsOf(events, STARTED).at(-1)?.index ?? -1, endedAt.at(-1)?.index ?? -1),
    checkpoints: bySession("build.checkpoint"),
    finished: { exam: bySession("exam.finished"), build: bySession("build.finished") },
    turns: { exam: bySession(traceKind("exam", "turn")), build: bySession(traceKind("build", "turn")) },
    started: { exam: eventsOf(events, EXAM_STARTED), build: eventsOf(events, BUILD_STARTED) },
    ended: endedAt,
  };
}

const listed = (value: unknown): number => (Array.isArray(value) ? value.length : 0);

export function nextBound(events: readonly LogEvent[], index: number): number {
  const next = Math.min(
    ...BOUND_KINDS.map((kind) => eventsOf(events, kind).find(({ index: i }) => i > index)?.index ?? Infinity),
  );
  return Number.isFinite(next) ? next : -1;
}

function soFar(events: readonly LogEvent[], index: number, seat: "exam" | "build", shared: Shared) {
  const id = textOf(events[index]?.data.session);
  const closed = shared.finished[seat].get(id)?.find(({ index: at }) => at > index);
  const nextAfter = (list: readonly { readonly index: number }[]) =>
    list.find(({ index: at }) => at > index)?.index ?? events.length;
  const past = Math.min(nextAfter(shared.started[seat]), nextAfter(shared.ended));
  const until = closed?.index ?? past;
  const endAt = closed === undefined ? until : closed.index + 1;
  const turns = (shared.turns[seat].get(id) ?? []).filter(
    ({ index: at }) => at >= index && at < endAt,
  ).length;
  if (closed !== undefined) {
    const read = { ended: asString(closed.event.data.ended), cut: false, turns, last: closed.event.at };
    const window: readonly LogEvent[] = [];
    return { read, end: closed.event.data, until, endAt, window, billed: 0 };
  }
  const window = events.slice(index, until);
  const last =
    window.findLast(({ kind, data }) => kind.startsWith(`${seat}.`) && data.session === id)?.at ?? "";
  return {
    read: { ended: null, cut: past < events.length, turns, last },
    end: undefined,
    until,
    endAt,
    window,
    billed: billedAll(window.filter(ownedBy(events, id, shared.owners))),
  };
}

function practiceFails(
  events: readonly LogEvent[],
  practised: readonly Ran[],
  rulings: ReturnType<typeof effectiveRulings>,
) {
  const released = new Set(taskSets(events).released);
  return ended(practised.filter(({ under }) => released.has(under.task)))
    .filter((solve) => passed(solve) === false && !isExcludedRejection(events, solve, rulings))
    .map((solve) => ({
      solve: solve.id,
      task: solve.under.task,
      harness: solve.under.harness,
      kind: asString(solve.ending?.kind),
      started: solve.started,
    }));
}

function reportFields(report: ReturnType<typeof reported>) {
  const raw = report?.scored ?? null;
  const scored = raw !== null && "unbilled" in raw ? testOf(scoresIn(raw)) : raw;
  const sizes =
    report?.families == null
      ? null
      : Object.values(report.families).map(({ frontier: f }) => f.wins + f.losses + f.ties);
  return {
    reading: report?.reading ?? null,
    vetoed: raw?.vetoed === true,
    tally: scored === null ? null : { wins: scored.wins, losses: scored.losses, ties: scored.ties },
    valid: report?.valid == null ? null : { old: report.valid.old, fresh: report.valid.fresh },
    points: report?.points ?? null,
    carried: report?.carried ?? null,
    aside: report?.aside.length ?? 0,
    grain: sizes === null ? null : { largest: Math.max(0, ...sizes), of: sizes.reduce((a, b) => a + b, 0) },
  };
}

function rulingCounts(
  solves: readonly { readonly id: string }[],
  rulings: ReadonlyMap<string, string | null>,
): Readonly<Record<Ruling, number>> {
  const counts = countBy(solves, ({ id }) => rulings.get(id) ?? "");
  return {
    "solver-fail": counts["solver-fail"] ?? 0,
    "check-defect": counts["check-defect"] ?? 0,
    unclear: counts.unclear ?? 0,
  };
}

function candidateFailKinds(solves: readonly Ran[], fresh: string): Readonly<Record<string, number>> {
  return countBy(
    solves.filter(({ under, ending }) => under.harness === fresh && ending?.outcome === "fail"),
    ({ ending }) => textOf(ending?.kind, "fail"),
  );
}

function sideMeanOf(solves: readonly Ran[], harness: string): SideMean | null {
  const rows = solves.flatMap((solve) =>
    solve.under.harness === harness &&
    passed(solve) !== null &&
    isNumber(solve.end?.billed) &&
    isNumber(solve.end?.turns)
      ? [{ billed: solve.end.billed, turns: solve.end.turns, seconds: solve.end.seconds }]
      : [],
  );
  if (rows.length === 0) return null;
  const seconds = rows.map((row) => row.seconds);
  return {
    seconds: seconds.every(isNumber) ? mean(seconds) : null,
    billed: rows.reduce((sum, { billed }) => sum + billed, 0) / rows.length,
    turns: rows.reduce((sum, { turns }) => sum + turns, 0) / rows.length,
  };
}

function compared(events: readonly LogEvent[], id: string, shared: Shared, began: number) {
  const report = reported(events, id);
  const last = shared.reports.get(id);
  const start = events[began]?.data ?? last?.data ?? {};
  const solves = shared.solves.get(id) ?? [];
  const setting = shared.settings.findLast(({ at }) => at < began)?.data;
  const told = setting === undefined ? asRecord(solves[0]?.start.limits)?.modelTurns : setting.modelTurns;
  const dollars = asRecord(start.cap)?.dollars;
  const pairs = last === undefined ? [] : pairsReported(events, last);
  const fixed = fixedIn(events, id);
  const repeat = fixed === null ? null : overlapOf(events, fixed);
  const old = textOf(start.old);
  const fresh = textOf(start.fresh);
  const ran = ranUnder(events, solves);
  const [oldMean, freshMean] = [sideMeanOf(ran, old), sideMeanOf(ran, fresh)];
  const executed = Array.isArray(start.tasks)
    ? executedTasks(start, last?.data).length
    : last?.data.screened === true && isNumber(last.data.tasks)
      ? last.data.tasks
      : numberOf(start.tasks);
  return {
    step: "comparison" as const,
    id,
    old,
    fresh,
    tasks: executed,
    solves: numberOf(start.solves),
    level: numberOf(start.level),
    cap: asNumber(dollars),
    modelTurns: asNumber(told),
    ...reportFields(report),
    screened: last?.data.screened === true,
    candidateFails: candidateFailKinds(ran, fresh),
    means: oldMean !== null && freshMean !== null ? { old: oldMean, fresh: freshMean } : null,
    validity: pairs.length === 0 ? null : pairs.filter((pair) => pointsOf(pair).validity !== 0).length,
    repeat: repeat === null ? null : { with: repeat.with, tasks: repeat.tasks.length },
    rulings: rulingCounts(solves, shared.rulings),
    billed: billedParts(events, id).comparison,
    cut: report === null && shared.lastCut > began,
    begun: solves.length,
    solved: ended(solves).length,
  };
}

function examStep(events: readonly LogEvent[], index: number, id: string, shared: Shared) {
  const { read, end, window, billed } = soFar(events, index, "exam", shared);
  const proposed =
    end === undefined
      ? proposalsOf(window).flatMap(({ session, version }) => (session === id ? [version] : []))
      : [];
  const counts =
    end === undefined
      ? {
          proposed: proposed.length,
          held: proposed.filter((version) => shared.admissions.get(version) === true).length,
          refused: proposed.filter((version) => shared.admissions.get(version) === false).length,
          billed,
        }
      : {
          proposed: numberOf(end.proposed),
          held: listed(end.held),
          refused: listed(end.refused),
          billed: numberOf(end.billed) + billedParts(events, id).comparison,
        };
  return { step: "examiner" as const, id, ...read, ...counts };
}

function buildStep(events: readonly LogEvent[], index: number, id: string, shared: Shared) {
  const { read, end, until, endAt, billed } = soFar(events, index, "build", shared);
  const within = ({ started }: { readonly started: number }) => started > index && started < until;
  const frozen = shared.checkpoints.get(id)?.findLast(({ index: at }) => at >= index && at < endAt)?.event;
  const interrupted = INTERRUPTED.has(end?.ended);
  const named = interrupted ? null : asString(end?.harness);
  const [harness, parent] = [named ?? asString(frozen?.data.harness), asString(events[index]?.data.parent)];
  return {
    step: "builder" as const,
    id,
    ...read,
    parent,
    harness,
    unfinished: interrupted && end?.changed === true ? asString(end?.harness) : null,
    changed: named === null ? harness !== null && harness !== parent : end?.changed === true,
    practiceSolves: isNumber(end?.practiceSolves)
      ? end.practiceSolves
      : new Set(shared.practised.filter(within).map((solve) => solve.id.replace(/-\d+$/u, ""))).size,
    until,
    fails: shared.fails.filter(within).length,
    billed: end === undefined ? billed : billedParts(events, id).session,
  };
}

export function openSteps(steps: readonly CampaignStep[]): string[] {
  return steps.flatMap((step) => {
    const open = (step.step === "comparison" ? step.reading === null : step.ended === null) && !step.cut;
    return open ? [step.id] : [];
  });
}

export function campaignOf(events: readonly LogEvent[]): Campaign {
  const shared = sharedOf(events);
  const comparisons = new Set<string>();
  const steps = eventsOf(events, STEP_KINDS).flatMap(({ index, event: { kind, data } }): CampaignStep[] => {
    const id = data.session;
    if (!isString(id)) return [];
    if (kind === EXAM_STARTED) return [examStep(events, index, id, shared)];
    if (kind === BUILD_STARTED) return [buildStep(events, index, id, shared)];
    if (comparisons.has(id) || data.ladder === true) return [];
    comparisons.add(id);
    return [compared(events, id, shared, kind === STARTED ? index : -1)];
  });
  return {
    supply: supplyOf(events),
    reference: promoted(events),
    latest: latestBuilt(events),
    steps,
    fails: shared.fails.map(({ started: _started, ...fail }) => fail),
  };
}
