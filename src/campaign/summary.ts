import { pointsOf, scoresIn, type Tally, testOf } from "../kernel/compare.ts";
import {
  ended,
  isExcludedRejection,
  labelsIn,
  passed,
  practiceRan,
  proposalsOf,
  type Ran,
  ranUnder,
  rulingsOf,
  solvesIn,
} from "../kernel/solves.ts";
import { type EventKind, eventsOf, type LogEvent } from "../kernel/log.ts";
import {
  canonicalFamily,
  INTERRUPTED,
  lastReports,
  latestBuilt,
  opponentOf,
  pairsReported,
  releasedFamiliesOf,
} from "../kernel/reports.ts";
import { ownedBy, ownersOf, traceKind } from "../kernel/trace.ts";
import { billedAll, billedParts } from "../kernel/meter.ts";
import { admissionsOf, taskSets } from "../kernel/task.ts";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  isNumber,
  isString,
  type JsonObject,
  numberOf,
  textOf,
} from "../meta/json-shape.ts";
import { countBy, mean } from "../meta/text.ts";
import { type Supply, supplyOf } from "./admission.ts";
import type { Ruling } from "../audit/agreement.ts";
import { executedTasks, reported, STARTED } from "./comparison.ts";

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
  readonly written: number | null;
}
export const tokensWritten = (end: JsonObject): number | null => asNumber(asRecord(end.tokens)?.output);
export type CampaignStep =
  ReturnType<typeof examStep> | ReturnType<typeof buildStep> | ReturnType<typeof compared>;
export interface Campaign {
  readonly supply: Supply;
  readonly reference: string | null;
  readonly latest: string | null;
  readonly steps: readonly CampaignStep[];
  readonly fails: readonly PracticeFail[];
}
type Shared = ReturnType<typeof sharedOf>;

const TALLIED_READINGS = [
  "step",
  "no-step",
  "regressed",
  "narrow",
  "below-starter",
  "starter-unread",
] as const;
export type TalliedReading = (typeof TALLIED_READINGS)[number];
export const isTalliedComparison = (
  step: CampaignStep | undefined,
): step is ReturnType<typeof compared> & { readonly tally: Tally; readonly reading: TalliedReading } =>
  step?.step === "comparison" &&
  step.tally !== null &&
  TALLIED_READINGS.some((each) => each === step.reading);

const [EXAM_STARTED, BUILD_STARTED]: readonly [EventKind, EventKind] = ["exam.started", "build.started"];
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
  const [practised, rawRulings] = [practiceRan(events), rulingsOf(events)];
  const rulings = new Map([...rawRulings, ...labelsIn(events, "labels")]);
  const released = new Set(taskSets(events).released);
  return {
    owners: ownersOf(events),
    practised,
    fails: ended(practised.filter(({ under }) => released.has(under.task)))
      .filter((solve) => passed(solve) === false && !isExcludedRejection(events, solve, rulings))
      .map((solve) => ({
        solve: solve.id,
        task: solve.under.task,
        harness: solve.under.harness,
        kind: asString(solve.ending?.kind),
        started: solve.started,
      })),
    admissions: admissionsOf(events),
    reports: new Map(lastReports(events).map((report) => [report.session, report])),
    solves: Map.groupBy(solvesIn(events), ({ start }) => start.comparison),
    rulings: rawRulings,
    settings: eventsOf(events, "campaign.setting").map(({ index: at, event: { data } }) => ({ at, data })),
    cuts: eventsOf(events, [STARTED, "campaign.ended"]),
    finished: { exam: bySession("exam.finished"), build: bySession("build.finished") },
    started: { exam: eventsOf(events, EXAM_STARTED), build: eventsOf(events, BUILD_STARTED) },
    ended: eventsOf(events, "campaign.ended"),
  };
}

export const nextBound = (events: readonly LogEvent[], index: number): number =>
  eventsOf(events, BOUND_KINDS).find(({ index: at }) => at > index)?.index ?? events.length;

function stepOf(events: readonly LogEvent[], index: number, seat: "exam" | "build", shared: Shared) {
  const id = textOf(events[index]?.data.session);
  const next = (list: Shared["ended"] = []) => list.find(({ index: at }) => at > index);
  const closed = next(shared.finished[seat].get(id));
  const bounds = [shared.started[seat], shared.ended].map((list) => next(list)?.index ?? events.length);
  const until = closed?.index ?? Math.min(...bounds);
  const window = events.slice(index, until);
  const own = window.filter(({ data }) => data.session === id);
  return {
    read: {
      ended: closed === undefined ? null : asString(closed.event.data.ended),
      cut: closed === undefined && until < events.length,
      turns: own.filter(({ kind }) => kind === traceKind(seat, "turn")).length,
      last: (closed?.event ?? own.at(-1))?.at ?? "",
    },
    end: closed?.event.data,
    until,
    window,
    own,
    spent: () => billedAll(window.filter(ownedBy(events, id, shared.owners))),
  };
}

function sideMeanOf(solves: readonly Ran[], harness: string): SideMean | null {
  const rows = solves.flatMap((solve) =>
    solve.under.harness === harness &&
    passed(solve) !== null &&
    isNumber(solve.end?.billed) &&
    isNumber(solve.end?.turns)
      ? [
          {
            billed: solve.end.billed,
            turns: solve.end.turns,
            seconds: solve.end.seconds,
            written: tokensWritten(solve.end),
          },
        ]
      : [],
  );
  if (rows.length === 0) return null;
  const seconds = rows.map((row) => row.seconds);
  const written = rows.map((row) => row.written);
  return {
    seconds: seconds.every(isNumber) ? mean(seconds) : null,
    written: written.every(isNumber) ? mean(written) : null,
    billed: rows.reduce((sum, { billed }) => sum + billed, 0) / rows.length,
    turns: rows.reduce((sum, { turns }) => sum + turns, 0) / rows.length,
  };
}

interface ComparedOutcome {
  readonly reading: string | null;
  readonly vetoed: boolean;
  readonly dearer: boolean;
  readonly tally: Tally | null;
  readonly practised: { readonly returning: Tally; readonly fresh: Tally } | null;
  readonly valid: { readonly old: readonly number[]; readonly fresh: readonly number[] } | null;
  readonly points: ReturnType<typeof pointsOf> | null;
  readonly carried: NonNullable<ReturnType<typeof reported>>["carried"];
  readonly aside: number;
  readonly grain: { readonly largest: number; readonly of: number } | null;
}
const EMPTY_OUTCOME: ComparedOutcome = {
  reading: null,
  vetoed: false,
  dearer: false,
  tally: null,
  practised: null,
  valid: null,
  points: null,
  carried: null,
  aside: 0,
  grain: null,
};

function talliesByPractice(
  families: NonNullable<NonNullable<ReturnType<typeof reported>>["families"]>,
  practised: ReadonlyMap<string, number>,
) {
  const tallies = { returning: { wins: 0, losses: 0, ties: 0 }, fresh: { wins: 0, losses: 0, ties: 0 } };
  for (const [family, { frontier }] of Object.entries(families)) {
    const side = practised.has(canonicalFamily(family)) ? tallies.returning : tallies.fresh;
    side.wins += frontier.wins;
    side.losses += frontier.losses;
    side.ties += frontier.ties;
  }
  const { wins, losses, ties } = tallies.returning;
  return wins + losses + ties === 0 ? null : tallies;
}

function reportOutcome(
  report: ReturnType<typeof reported>,
  practised: ReadonlyMap<string, number>,
  level: number,
): ComparedOutcome {
  if (report === null) return EMPTY_OUTCOME;
  const raw = report.scored;
  const scored = raw !== null && "unbilled" in raw ? testOf(scoresIn(raw)) : raw;
  const sizes =
    report.families == null
      ? null
      : Object.values(report.families).map(({ frontier: f }) => f.wins + f.losses + f.ties);
  return {
    reading: report.reading,
    vetoed: raw?.vetoed === true && raw.dearer !== true,
    dearer: raw?.dearer === true && raw.p <= level,
    practised: report.families == null ? null : talliesByPractice(report.families, practised),
    tally: scored === null ? null : { wins: scored.wins, losses: scored.losses, ties: scored.ties },
    valid: report.valid == null ? null : { old: report.valid.old, fresh: report.valid.fresh },
    points: report.points,
    carried: report.carried,
    aside: report.aside.length,
    grain: sizes === null ? null : { largest: Math.max(0, ...sizes), of: sizes.reduce((a, b) => a + b, 0) },
  };
}

function compared(events: readonly LogEvent[], id: string, shared: Shared, began: number) {
  const [report, last] = [reported(events, id), shared.reports.get(id)];
  const lastData = last?.data;
  const screened = lastData?.screened === true;
  const start = events[began]?.data ?? lastData ?? {};
  const solves = shared.solves.get(id) ?? [];
  const setting = shared.settings.findLast(({ at }) => at < began)?.data;
  const told = setting === undefined ? asRecord(solves[0]?.start.limits)?.modelTurns : setting.modelTurns;
  const pairs = last === undefined ? [] : pairsReported(events, last);
  const [old, fresh, ran] = [textOf(start.old), textOf(start.fresh), ranUnder(events, solves)];
  const scored = new Set(
    pairs.flatMap((pair) => [...(pair.solves?.old ?? []), ...(pair.solves?.fresh ?? [])]),
  );
  const counted = scored.size === 0 ? ran : ran.filter((solve) => scored.has(solve.id));
  const [oldMean, freshMean] = [sideMeanOf(counted, old), sideMeanOf(counted, fresh)];
  const ruled = countBy(solves, ({ id: s }) => shared.rulings.get(s) ?? "");
  const outcome = reportOutcome(report, releasedFamiliesOf(events, undefined, began), numberOf(start.level));
  return {
    step: "comparison" as const,
    id,
    old,
    fresh,
    tasks: Array.isArray(start.tasks)
      ? executedTasks(start, lastData).length
      : screened && isNumber(lastData?.tasks)
        ? lastData.tasks
        : numberOf(start.tasks),
    solves: numberOf(start.solves),
    level: numberOf(start.level),
    cap: asNumber(asRecord(start.cap)?.dollars),
    modelTurns: asNumber(told),
    ...outcome,
    screened,
    candidateFails: countBy(
      ran.flatMap(({ under, ending }) =>
        under.harness === fresh && ending?.outcome === "fail" ? [textOf(ending.kind, "fail")] : [],
      ),
      (kind) => kind,
    ),
    means: oldMean !== null && freshMean !== null ? { old: oldMean, fresh: freshMean } : null,
    validity: pairs.length === 0 ? null : pairs.filter((pair) => pointsOf(pair).validity !== 0).length,
    rulings: {
      "solver-fail": ruled["solver-fail"] ?? 0,
      "check-defect": ruled["check-defect"] ?? 0,
      unclear: ruled.unclear ?? 0,
    } satisfies Readonly<Record<Ruling, number>>,
    billed: billedParts(events, id).comparison,
    cut: report === null && shared.cuts.some(({ index }) => index > began),
    begun: solves.length,
    solved: ended(solves).length,
  };
}

function examStep(events: readonly LogEvent[], index: number, id: string, shared: Shared) {
  const { read, end, window, spent } = stepOf(events, index, "exam", shared);
  const step = { step: "examiner" as const, id, ...read };
  if (end !== undefined) {
    return {
      ...step,
      proposed: numberOf(end.proposed),
      held: asArray(end.held).length,
      refused: asArray(end.refused).length,
      billed: numberOf(end.billed) + billedParts(events, id).comparison,
    };
  }
  const admitted = proposalsOf(window).map(({ version }) => shared.admissions.get(version));
  return {
    ...step,
    proposed: admitted.length,
    held: admitted.filter((held) => held === true).length,
    refused: admitted.filter((held) => held === false).length,
    billed: spent(),
  };
}

function buildStep(events: readonly LogEvent[], index: number, id: string, shared: Shared) {
  const { read, end, until, own, spent } = stepOf(events, index, "build", shared);
  const within = ({ started }: { readonly started: number }) => started > index && started < until;
  const frozen = own.findLast(({ kind }) => kind === "build.checkpoint");
  const endData = end ?? {};
  const interrupted = INTERRUPTED.has(endData.ended);
  const named = interrupted ? null : asString(endData.harness);
  const [harness, parent] = [named ?? asString(frozen?.data.harness), asString(events[index]?.data.parent)];
  return {
    step: "builder" as const,
    id,
    ...read,
    parent,
    harness,
    unfinished: interrupted && endData.changed === true ? asString(endData.harness) : null,
    changed: named === null ? harness !== null && harness !== parent : endData.changed === true,
    practiceSolves: isNumber(endData.practiceSolves)
      ? endData.practiceSolves
      : new Set(shared.practised.filter(within).map((solve) => solve.id.replace(/-\d+$/u, ""))).size,
    until,
    fails: shared.fails.filter(within).length,
    billed: end === undefined ? spent() : billedParts(events, id).session,
  };
}

export const openSteps = (steps: readonly CampaignStep[]): string[] =>
  steps.flatMap((step) =>
    (step.step === "comparison" ? step.reading === null : step.ended === null) && !step.cut ? [step.id] : [],
  );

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
    reference: opponentOf(events),
    latest: latestBuilt(events),
    steps,
    fails: shared.fails.map(({ started: _started, ...fail }) => fail),
  };
}
