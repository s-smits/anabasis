import { stopRule } from "../../../../src/campaign/admission.ts";
import { epochsOf } from "../../../../src/campaign/climb.ts";
import { fixedIn, type Report, reported } from "../../../../src/campaign/comparison.ts";
import { decidedLine, namesOf, type ScheduledAction } from "../../../../src/campaign/move.ts";
import { budgetLeft, openingOf, recordedSetting } from "../../../../src/campaign/opening.ts";
import { nextBound, openSteps } from "../../../../src/campaign/summary.ts";
import {
  decidedBy,
  differenceOf,
  isStepResult,
  type Paired,
  scoresIn,
  type StepTest,
  stepTestIn,
  testedSet,
  testOf,
} from "../../../../src/kernel/compare.ts";
import { eventsOf } from "../../../../src/kernel/log.ts";
import { billedAll, billedParts, spendOf } from "../../../../src/kernel/meter.ts";
import {
  comparedAs,
  effectiveEndedOf,
  maxStalledRoundsOf,
  pairsReported,
} from "../../../../src/kernel/reports.ts";
import { passed, type Ran } from "../../../../src/kernel/solves.ts";
import { asNumber, asString, isNumber, isString, textOf } from "../../../../src/meta/json-shape.ts";
import { keyIfDefined } from "../../../../src/meta/optional-key.ts";
import { errorMessage } from "../../../../src/meta/process.ts";
import { median } from "../../../../src/meta/tally.ts";
import { decidedOn } from "../../../../tools/runs/view.ts";
import {
  type CampaignList,
  type CampaignReading,
  type CampaignRow,
  type Carried,
  type ComparisonBar,
  type HarnessCard,
  type Issue,
  type LeftOut,
  type Move,
  NO_PROJECT,
  type Outcome,
  type Query,
  type Share,
  type ShownEnding,
  type Tier,
} from "../models.ts";
import {
  campaignAt,
  campaignIn,
  campaignsFound,
  examTier,
  type Found,
  loaded,
  type Log,
  once,
  poolIn,
  practiceIn,
  type Process,
  ranIn,
  type Reading,
  reportsIn,
  rulingsOf,
  sourceOf,
  stampOf,
  unsettledCount,
  writing,
} from "./logs.ts";

type Step = Move["step"];
type ComparisonMove = Extract<Move, { readonly step: "comparison" }>;

const STARTS = new Map<string, Step>([
  ["exam.started", "examiner"],
  ["build.started", "builder"],
  ["comparison.started", "comparison"],
  ["comparison.reported", "comparison"],
]);
const ENDS = new Map<string, Step>([
  ["exam.finished", "examiner"],
  ["build.finished", "builder"],
  ["comparison.reported", "comparison"],
]);
const STEP_OF = new Map([
  ["examine", "examiner"],
  ["build", "builder"],
  ["compare", "comparison"],
]);

const PLACE_KINDS = [
  "exam.started",
  "build.started",
  "comparison.started",
  "comparison.reported",
  "exam.finished",
  "build.finished",
] as const;

const placesIn = once(({ events }) => {
  const [starts, ends] = [new Map<string, number>(), new Map<string, number>()];
  for (const {
    index,
    event: { kind, data },
  } of eventsOf(events, PLACE_KINDS)) {
    if (!isString(data.session)) continue;
    const s = STARTS.get(kind);
    if (s !== undefined && !starts.has(`${s} ${data.session}`)) starts.set(`${s} ${data.session}`, index);
    const e = ENDS.get(kind);
    if (e !== undefined && !ends.has(`${e} ${data.session}`)) ends.set(`${e} ${data.session}`, index);
  }
  return { starts, ends };
});

const recordsIn = once(
  ({ events }) =>
    new Map(
      eventsOf(events, "campaign.move").flatMap(({ event: { data } }) => {
        const step = STEP_OF.get(textOf(data.move));
        if (step === undefined || !isString(data.session)) return [];
        const named = isString(data.code) && isString(data.why) ? { code: data.code, why: data.why } : null;
        return [[`${step} ${data.session}`, { load: asNumber(data.load), named }] as const];
      }),
    ),
);

export const movesIn = once((log): Move[] => {
  const { events } = log;
  const { starts, ends } = placesIn(log);
  return campaignIn(log).steps.map((step) => {
    const index = starts.get(`${step.step} ${step.id}`) ?? 0;
    const end = ends.get(`${step.step} ${step.id}`);
    const done = step.step === "comparison" ? step.reading !== null : step.ended !== null;
    const named = recordsIn(log).get(`${step.step} ${step.id}`)?.named ?? null;
    const when = { index, startedAt: events[index]?.at ?? "", named };
    const endedAt = done && end !== undefined ? (events[end]?.at ?? null) : null;
    return step.step === "comparison"
      ? { ...step, rulings: rulingsOf(log, step), ...when, endedAt }
      : { ...step, ...when, endedAt };
  });
});

function endOf(log: Log, move: Move): number {
  const end = placesIn(log).ends.get(`${move.step} ${move.id}`);
  if (end !== undefined && move.endedAt !== null) return end;
  const bound = nextBound(log.events, move.index);
  return bound === -1 ? log.events.length - 1 : bound - 1;
}

export const pairsIn = once(
  (log) => new Map(reportsIn(log).map((report) => [report.session, pairsReported(log.events, report)])),
);

const starterIn = once((log): string | null => {
  const first = movesIn(log).find((move) => move.step === "comparison");
  const named = first === undefined ? undefined : fixedIn(log.events, first.id)?.starter;
  return named ?? asString(reportsIn(log)[0]?.data.starter);
});

export function outcomeOf(pair: Paired): Outcome {
  const difference = differenceOf(pair);
  if (difference !== 0) return difference > 0 ? "won" : "lost";
  const valid = pair.old.filter(Boolean).length;
  if (valid === pair.old.length) return "tiedEvery";
  return valid === 0 ? "tiedNone" : "tiedSome";
}

function carriedIn(pairs: readonly Paired[]): { won: Carried; lost: Carried } {
  const [won, lost] = [
    { validity: 0, code: 0, judge: 0 },
    { validity: 0, code: 0, judge: 0 },
  ];
  for (const pair of pairs) {
    const by = decidedBy(pair);
    if (by !== null) (differenceOf(pair) > 0 ? won : lost)[by] += 1;
  }
  return { won, lost };
}

export const shareOf = (side: readonly boolean[]): Share => ({
  valid: side.filter(Boolean).length,
  solves: side.length,
});

function validShare(counts: readonly number[]): Share {
  let [valid, tasks] = [0, 0];
  for (const [solves, many] of counts.entries()) {
    valid += solves * many;
    tasks += many;
  }
  return { valid, solves: tasks * Math.max(0, counts.length - 1) };
}

export function steppedOf(
  tested: {
    readonly differences: readonly number[];
    readonly unbilled?: readonly number[];
    readonly test?: StepTest;
  },
  method?: StepTest,
) {
  const { wins, losses, ties, p } = testOf(tested.unbilled ?? tested.differences, tested.test ?? method);
  return { tally: { wins, losses, ties }, p };
}

const ownSolvesByKey = once((log) => {
  const grouped = Map.groupBy(
    ranIn(log).filter(({ start }) => isString(start.comparison)),
    ({ start, under }) => `${textOf(start.comparison)}\0${under.task}\0${under.harness}`,
  );
  for (const list of grouped.values()) list.sort((one, other) => one.started - other.started);
  return grouped;
});

export function ownSolves(log: Log, id: string, task: string, harness: string, solves?: number): Ran[] {
  const own = ownSolvesByKey(log).get(`${id}\0${task}\0${harness}`) ?? [];
  return solves === undefined ? own : own.filter((solve) => passed(solve) !== null).slice(0, solves);
}

function medianTurnsOf(turns: Report["turns"]): ComparisonBar["medianTurns"] {
  if (turns === null) return null;
  const rows = Object.values(turns);
  const old = median(rows.map((row) => row.old).filter(isNumber));
  const fresh = median(rows.map((row) => row.fresh).filter(isNumber));
  return old === null && fresh === null ? null : { old, fresh };
}

function splitOf(
  pairs: readonly Paired[],
  report: Pick<Report, "scored" | "aside" | "disputed" | "short" | "withdrawn">,
) {
  const counted = new Set(pairs.map(({ task }) => task));
  const take = (tasks: readonly string[]) => {
    let taken = 0;
    for (const task of tasks) {
      if (counted.has(task)) continue;
      counted.add(task);
      taken += 1;
    }
    return taken;
  };
  const outcomes: Record<Outcome, number> = {
    won: 0,
    lost: 0,
    tiedEvery: 0,
    tiedSome: 0,
    tiedNone: 0,
    aside: take(report.aside),
  };
  for (const pair of pairs) outcomes[outcomeOf(pair)] += 1;
  const leftOut: LeftOut = {
    disputed: take(report.disputed),
    short: take(report.short),
    withdrawn: take(report.withdrawn),
  };
  return { outcomes, leftOut };
}

function reportFieldsOf(
  move: ComparisonMove,
  report: Report | null,
  pairs: readonly Paired[],
  methods: { readonly main: StepTest; readonly base: StepTest },
) {
  const valid =
    move.valid === null ? null : { old: validShare(move.valid.old), fresh: validShare(move.valid.fresh) };
  if (report === null) {
    return {
      p: null,
      outcomes: null,
      leftOut: null,
      valid,
      informative: null,
      billedPerSolve: null,
      medianTurns: null,
      detectable: null,
      noise: null,
      carried: null,
      rulings: move.rulings,
      sets: null,
    };
  }
  const { outcomes, leftOut } = splitOf(pairs, report);
  const { scored, noise, frontier, retained } = report;
  const tested = scored === null ? null : testedSet(scored, frontier);
  return {
    p: scored === null ? null : steppedOf(scored, methods.main).p,
    outcomes,
    leftOut,
    valid,
    informative: report.valid?.informative ?? null,
    billedPerSolve: report.billed,
    medianTurns: medianTurnsOf(report.turns),
    detectable: tested?.detectable ?? null,
    noise:
      noise == null
        ? null
        : {
            ...steppedOf(noise, noise.test ?? methods.base),
            scores: scoresIn(noise),
            flips: noise.flips,
            ...keyIfDefined("test", noise.test),
            ...keyIfDefined("vetoed", noise.vetoed === true ? (true as const) : undefined),
            ...keyIfDefined("judging", noise.judging),
          },
    carried: carriedIn(pairs),
    rulings: move.rulings,
    sets:
      frontier == null || retained === null
        ? null
        : {
            frontier: steppedOf(frontier, methods.main),
            retained: retained === "unmeasured" ? retained : steppedOf(retained, methods.main).tally,
          },
  };
}

export const barsIn = once((log): ComparisonBar[] => {
  const { events } = log;
  const moves = movesIn(log);
  const reports = new Map(reportsIn(log).map((report) => [report.session, report]));
  const [pairs, records, starter] = [pairsIn(log), recordsIn(log), starterIn(log)];
  const examiners = moves.filter((move) => move.step === "examiner");
  const builders = moves.filter((move) => move.step === "builder");
  const comparisons = moves
    .filter((move) => move.step === "comparison")
    .toSorted(
      (one, other) =>
        (reports.get(one.id)?.index ?? one.index) - (reports.get(other.id)?.index ?? other.index) ||
        one.index - other.index,
    );
  const earlier = new Map<string, string>();
  return comparisons.map((move, at) => {
    const repeats = earlier.get(`${move.old} ${move.fresh}`) ?? null;
    const kind =
      move.fresh === starter || move.fresh === move.old
        ? { kind: "control" as const, repeats: null }
        : { kind: repeats === null ? ("candidate" as const) : ("repeat" as const), repeats };
    earlier.set(`${move.old} ${move.fresh}`, move.id);
    const before = comparisons[at - 1]?.index ?? -1;
    const between = (list: readonly Move[]) =>
      list.flatMap((each) => (each.index > before && each.index < move.index ? [each.id] : []));
    const fixed = fixedIn(events, move.id);
    const reportData = reports.get(move.id)?.data;
    const report = reported(events, move.id);
    const setting = fixed?.setting ?? reportData?.setting;
    const baseMethod = fixed?.test ?? stepTestIn(reportData);
    const method = report?.scored?.test ?? baseMethod;
    return {
      id: move.id,
      move: move.index,
      old: move.old,
      fresh: move.fresh,
      ...kind,
      setting: asString(setting),
      ...(method === "wilcoxon" ? {} : { test: method }),
      level: move.level,
      tasks: move.tasks,
      tally: move.tally,
      reading: move.reading,
      ...reportFieldsOf(move, report, pairs.get(move.id) ?? [], { main: method, base: baseMethod }),
      load: records.get(`comparison ${move.id}`)?.load ?? null,
      named: move.named,
      cut: move.cut,
      begun: move.begun,
      solved: move.solved,
      between: { examiner: between(examiners), builder: between(builders) },
    };
  });
});

const SHOWN_ENDINGS: readonly ShownEnding[] = [
  "budget",
  "stop",
  "exam",
  "no-room",
  "operator",
  "control",
  "finished",
  "environment",
  "revise",
];
const PUBLIC_ENDINGS: ReadonlySet<string> = new Set(SHOWN_ENDINGS.slice(0, -2));
const WITHHELD_ENV = "withheld in the default tier: it quotes the error that ended a session";

const showsEndingWhy = (ending: ShownEnding, tier: Tier): boolean =>
  examTier(tier) || PUBLIC_ENDINGS.has(ending);

const tryRead = <T>(read: () => T, label: string, fallback: T) => {
  try {
    return { value: read(), issue: null };
  } catch (error) {
    return {
      value: fallback,
      issue: label === "" ? errorMessage(error) : `${label}: ${errorMessage(error)}`,
    };
  }
};

export const harnessesIn = once((log): HarnessCard[] => {
  const [campaign, starter, practice, bars, moves] = [
    campaignIn(log),
    starterIn(log),
    practiceIn(log),
    barsIn(log),
    movesIn(log),
  ];
  const reference = campaign.reference ?? starter;
  const builders = moves.filter((m) => m.step === "builder");
  const parents = new Map(builders.map((m) => [m.id, m.parent] as const));
  const broken = new Map(
    eventsOf(log.events, "build.finished").flatMap(({ event: { data } }) =>
      isString(data.session) ? [[data.session, asString(data.broken)] as const] : [],
    ),
  );
  const practiceBy = new Map<string | null, { passed: number; solves: number }>();
  for (const solve of ranIn(log)) {
    const ok = practice.has(solve.id) ? passed(solve) : null;
    if (ok === null) continue;
    const tally = practiceBy.get(solve.under.harness) ?? { passed: 0, solves: 0 };
    tally.solves += 1;
    if (ok) tally.passed += 1;
    practiceBy.set(solve.under.harness, tally);
  }
  const comparedBy = Map.groupBy(bars, (bar) => bar.fresh);
  type Kept = Pick<HarnessCard, "parent" | "session" | "at" | "by"> & {
    readonly digest: string;
    readonly index: number;
  };
  const kept: Kept[] = [];
  for (const m of builders) {
    if (m.changed && m.harness !== null)
      kept.push({
        digest: m.harness,
        parent: m.parent,
        session: m.id,
        at: m.endedAt,
        index: endOf(log, m),
        by: "session",
      });
  }
  for (const {
    index,
    event: { kind, data, at },
  } of eventsOf(log.events, ["harness.imported", "build.checkpoint"])) {
    if (!isString(data.harness)) continue;
    if (kind === "harness.imported")
      kept.push({ digest: data.harness, parent: null, session: null, at, index, by: "imported" });
    else if (isString(data.session))
      kept.push({
        digest: data.harness,
        parent: parents.get(data.session) ?? null,
        session: data.session,
        at,
        index,
        by: "frozen",
      });
  }
  const unique = new Map<string, Kept>();
  for (const one of kept.toSorted((a, b) => a.index - b.index))
    if (!unique.has(one.digest)) unique.set(one.digest, one);
  const compared = (digest: string) =>
    (comparedBy.get(digest) ?? []).map(({ id, move, old: against, tally, reading }) => ({
      id,
      move,
      against,
      tally,
      reading,
    }));
  const card = (
    digest: string | null,
    rest: Pick<HarnessCard, "parent" | "session" | "at" | "by" | "broken">,
  ): HarnessCard => ({
    digest,
    ...rest,
    reference: digest === null ? campaign.reference === null : digest === reference,
    latest: digest !== null && digest === campaign.latest,
    practice: practiceBy.get(digest) ?? { passed: 0, solves: 0 },
    comparedIn: digest === null ? [] : compared(digest),
  });
  return [
    card(starter, { parent: null, session: null, at: null, by: "starter", broken: null }),
    ...[...unique.values()].flatMap((one) =>
      one.digest === starter
        ? []
        : [
            card(one.digest, {
              parent: one.parent,
              session: one.session,
              at: one.at,
              by: one.by,
              broken: one.by === "session" && one.session !== null ? (broken.get(one.session) ?? null) : null,
            }),
          ],
    ),
  ];
});

export const factsIn = once((log) => {
  const { events } = log;
  const [opening, last, ended] = [openingOf(events), reportsIn(log).at(-1), effectiveEndedOf(events)];
  const ending = SHOWN_ENDINGS.find((each) => each === ended?.ending);
  const report = last === undefined ? null : reported(events, last.session);
  return {
    project: opening?.project ?? NO_PROJECT,
    ending: ended === null || ending === undefined ? null : { ending, why: ended.why },
    lastEventAt: events.at(-1)?.at ?? null,
    lastReading:
      last === undefined || report === null
        ? null
        : {
            id: last.session,
            reading: report.reading,
            tally: report.scored === null ? null : steppedOf(report.scored).tally,
          },
    billed: billedAll(events),
    budget: opening?.budget?.dollars ?? null,
    opened: events[0]?.at ?? "",
  };
});

export const campaignRow = (
  found: Found,
  { project, ending, opened: _opened, ...facts }: ReturnType<typeof factsIn>,
  { process, tier }: { readonly process: Process | null; readonly tier: Tier },
): CampaignRow => ({
  key: found.key,
  name: found.name,
  tree: found.label,
  project,
  status: process === "open" ? "running" : ending === null ? "open" : "ended",
  ending:
    ending === null
      ? null
      : {
          ending: ending.ending,
          ...keyIfDefined("why", showsEndingWhy(ending.ending, tier) ? ending.why : undefined),
        },
  ...facts,
});

const coreIn = once((log) => {
  const { events } = log;
  const [campaign, bars, opening, moves, starter, epochs] = [
    campaignIn(log),
    barsIn(log),
    openingOf(events),
    movesIn(log),
    starterIn(log),
    epochsOf(events),
  ];
  const [left, lastFull] = [budgetLeft(events), reportsIn(log).findLast(({ data }) => data.capped !== true)];
  const controls = bars.filter(({ noise }) => noise !== null && noise.judging !== "omitted");
  const next = tryRead<ScheduledAction | null>(
    () => decidedOn(events),
    "the decision table could not be asked",
    null,
  );
  const setting = tryRead(() => recordedSetting(events), "the setting does not read", null);
  return {
    next,
    setting,
    opening,
    body: {
      prompt: opening?.prompt ?? null,
      terms: opening?.terms ?? {},
      attended: opening?.attended ?? false,
      supply: { ...campaign.supply, awaitingReview: new Set(poolIn(log).awaitingReview).size },
      reference: campaign.reference,
      starter,
      names: Object.fromEntries(namesOf(events)),
      open: openSteps(campaign.steps),
      moves,
      comparisons: bars,
      promotions: epochs
        .slice(1)
        .map(
          ({ reference: harness, from: index, starter_tally: againstStarter, confirmed, incumbentOnly }) => ({
            harness,
            rests: comparedAs(events, harness, index - 1),
            despite: asString(events[index]?.data.despite),
            toStarter: harness === starter,
            againstStarter,
            confirmed: confirmed === true,
            ...(incumbentOnly === true ? { incumbentOnly } : {}),
            at: events[index]?.at ?? "",
            index,
            afterComparison: bars.findLast((bar) => bar.move < index)?.id ?? null,
          }),
        ),
      harnesses: harnessesIn(log),
      spend: moves
        .map((m) => ({ move: m.id, moveIndex: m.index, step: m.step, billed: m.billed, end: endOf(log, m) }))
        .toSorted((a, b) => a.end - b.end)
        .map(({ end, ...rest }) => ({
          at: events[end]?.at ?? "",
          ...rest,
          cumulative: billedAll(events, end),
        })),
      spendByRole: spendOf(events).map(([role, dollars]) => ({ role, dollars })),
      counters: {
        withoutGain: stopRule(events).sinceStep,
        patience: maxStalledRoundsOf(events),
        labels: { rejections: unsettledCount(log) },
        controls: controls.length,
        controlSteps: controls.filter(
          ({ noise, level, test }) =>
            noise !== null && isStepResult(noise.scores, level, noise.test ?? test, noise.vetoed === true),
        ).length,
        risk: epochs.at(-1)?.falsePromotion ?? null,
        runway:
          left === null || lastFull === undefined
            ? null
            : {
                left: left.dollars,
                each: billedParts(events, lastFull.session).comparison,
                comparison: lastFull.session,
              },
      },
    },
  };
});

export function campaignReading(
  found: Found,
  log: Log,
  {
    row,
    tier,
    issues,
  }: { readonly row: CampaignRow; readonly tier: Tier; readonly issues: readonly Issue[] },
): CampaignReading {
  const [source, { next, setting, opening, body }] = [sourceOf(found), coreIn(log)];
  const warnings: Issue[] = [next.issue, setting.issue].flatMap((message): Issue[] =>
    message === null ? [] : [{ level: "warning", source, message }],
  );
  const shown =
    next.value?.move === "end" && !showsEndingWhy(next.value.ending, tier)
      ? { ...next.value, why: WITHHELD_ENV }
      : next.value;
  return {
    tier,
    issues: [...issues, ...warnings],
    row,
    ...body,
    seats: {
      builder: opening?.seats.builder ?? null,
      examiner: opening?.seats.examiner ?? null,
      reviewer: opening?.seats.reviewer ?? null,
      solver: setting.value?.solver ?? opening?.solver ?? null,
    },
    target: setting.value?.target ?? null,
    nextMove: shown === null ? null : { ...shown, line: decidedLine(shown) },
  };
}

type Listed = {
  readonly stamp: string | null;
  readonly facts: ReturnType<typeof factsIn> | null;
  readonly issues: readonly Issue[];
};
const listed = new Map<string, Listed>();

function factsOf(found: Found): { readonly read: boolean; readonly listing: Listed } {
  const [stamp, was] = [stampOf(found), listed.get(found.path)];
  if (was !== undefined && stamp !== null && was.stamp === stamp) return { read: false, listing: was };
  const { log, issues, stamp: cleanStamp } = loaded(found, "list");
  const got = tryRead(() => (log === null ? null : factsIn(log)), "", null);
  const listing: Listed =
    got.issue === null
      ? { stamp: cleanStamp, facts: got.value, issues }
      : {
          stamp: null,
          facts: null,
          issues: [{ level: "error", source: sourceOf(found), message: got.issue }],
        };
  if (listing.stamp !== null) listed.set(found.path, listing);
  else listed.delete(found.path);
  return { read: true, listing };
}

export async function readAll(reading: Pick<Reading, "repo" | "trees" | "now">): Promise<void> {
  for (const each of campaignsFound(reading).found) if (factsOf(each).read) await Bun.sleep(0);
}

export function campaignsAnswer(reading: Reading, _query: Query<"campaigns">): CampaignList {
  const { found, issues: looked } = campaignsFound(reading);
  const paths = new Set(found.map(({ path }) => path));
  for (const path of listed.keys()) if (!paths.has(path)) listed.delete(path);
  const issues: Issue[] = [...looked];
  let unlisted = false;
  const rows = found.flatMap((each) => {
    const { facts, issues: read } = factsOf(each).listing;
    issues.push(...read);
    if (facts === null) return [];
    const process = writing(each);
    unlisted ||= process === null;
    return [{ row: campaignRow(each, facts, { process, tier: reading.tier }), opened: facts.opened }];
  });
  if (unlisted) {
    issues.push({
      level: "warning",
      source: "ps, lsof",
      message: "the host's processes could not be listed, so no campaign reads as running",
    });
  }
  return {
    tier: reading.tier,
    issues,
    campaigns: rows.toSorted((a, b) => b.opened.localeCompare(a.opened)).map(({ row }) => row),
  };
}

export function campaignAnswer(reading: Reading, query: Query<"campaign">): CampaignReading {
  const { found, log, issues } = campaignAt(reading, query.key);
  const row = campaignRow(found, factsIn(log), { process: writing(found), tier: reading.tier });
  return campaignReading(found, log, { row, tier: reading.tier, issues });
}
