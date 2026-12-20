import { nextBound } from "../../../../src/campaign/summary.ts";
import { fixedIn, type Report, reported } from "../../../../src/campaign/comparison.ts";
import {
  decidedBy,
  differenceOf,
  type Paired,
  scoresIn,
  type StepTest,
  stepTestIn,
  testedSet,
  testOf,
} from "../../../../src/kernel/compare.ts";
import { pairsReported } from "../../../../src/kernel/reports.ts";
import { passed, type Ran } from "../../../../src/kernel/solves.ts";
import { asNumber, asString, isNumber, isString } from "../../../../src/meta/json-shape.ts";
import { median } from "../../../../src/meta/tally.ts";
import type { Carried, ComparisonBar, LeftOut, Move, Outcome, Share } from "../models.ts";
import { campaignIn, type Log, once, ranIn, reportsIn, rulingsOf } from "./folds.ts";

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

const placesIn = once(({ events }) => {
  const [starts, ends] = [new Map<string, number>(), new Map<string, number>()];
  for (const [index, { kind, data }] of events.entries()) {
    if (!isString(data.session)) continue;
    for (const [table, into] of [
      [STARTS, starts],
      [ENDS, ends],
    ] as const) {
      const step = table.get(kind);
      const key = `${String(step)} ${data.session}`;
      if (step !== undefined && !into.has(key)) into.set(key, index);
    }
  }
  return { starts, ends };
});

const STEP_OF = new Map([
  ["examine", "examiner"],
  ["build", "builder"],
  ["compare", "comparison"],
]);

const recordsIn = once(
  ({ events }) =>
    new Map(
      events.flatMap(({ kind, data }) => {
        const step = kind === "campaign.move" && isString(data.move) ? STEP_OF.get(data.move) : undefined;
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

export function endOf(log: Log, move: Move): number {
  const end = placesIn(log).ends.get(`${move.step} ${move.id}`);
  if (end !== undefined && move.endedAt !== null) return end;
  const bound = nextBound(log.events, move.index);
  return bound === -1 ? log.events.length - 1 : bound - 1;
}

export const pairsIn = once(
  (log) => new Map(reportsIn(log).map((report) => [report.session, pairsReported(log.events, report)])),
);

export const starterIn = once((log): string | null => {
  const first = movesIn(log).find((move) => move.step === "comparison");
  const named = first === undefined ? undefined : fixedIn(log.events, first.id)?.starter;
  const reportedAs = reportsIn(log)[0]?.data.starter;
  return named ?? asString(reportedAs);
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

function kindOf(
  move: ComparisonMove,
  starter: string | null,
  earlier: ReadonlyMap<string, string>,
): Pick<ComparisonBar, "kind" | "repeats"> {
  if (move.fresh === starter || move.fresh === move.old) return { kind: "control", repeats: null };
  const repeats = earlier.get(`${move.old} ${move.fresh}`) ?? null;
  return { kind: repeats === null ? "candidate" : "repeat", repeats };
}

const ownSolvesByKey = once((log) => {
  const grouped = Map.groupBy(
    ranIn(log).filter(({ start }) => isString(start.comparison)),
    ({ start, under }) =>
      `${isString(start.comparison) ? start.comparison : ""}\0${under.task}\0${under.harness}`,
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

function reportFieldsOf(
  move: ComparisonMove,
  report: Report | null,
  pairs: readonly Paired[],
  method: StepTest,
  baseMethod: StepTest,
) {
  const split = report === null ? null : splitOf(pairs, report);
  const scored = report?.scored ?? null;
  const tested = scored === null ? null : testedSet(scored, report?.frontier ?? null);
  return {
    p: scored === null ? null : steppedOf(scored, method).p,
    outcomes: split?.outcomes ?? null,
    leftOut: split?.leftOut ?? null,
    valid:
      move.valid === null ? null : { old: validShare(move.valid.old), fresh: validShare(move.valid.fresh) },
    informative: report?.valid?.informative ?? null,
    billedPerSolve: report?.billed ?? null,
    medianTurns: report === null ? null : medianTurnsOf(report.turns),
    detectable: tested?.detectable ?? null,
    noise:
      report?.noise == null
        ? null
        : {
            ...steppedOf(report.noise, report.noise.test ?? baseMethod),
            scores: scoresIn(report.noise),
            flips: report.noise.flips,
            ...(report.noise.test === undefined ? {} : { test: report.noise.test }),
            ...(report.noise.vetoed === true ? { vetoed: true as const } : {}),
            ...(report.noise.judging === undefined ? {} : { judging: report.noise.judging }),
          },
    carried: report === null ? null : carriedIn(pairs),
    rulings: move.rulings,
    sets:
      report?.frontier == null || report.retained === null
        ? null
        : {
            frontier: steppedOf(report.frontier, method),
            retained:
              report.retained === "unmeasured" ? report.retained : steppedOf(report.retained, method).tally,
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
    .flatMap((move) => (move.step === "comparison" ? [move] : []))
    .toSorted(
      (one, other) =>
        (reports.get(one.id)?.index ?? one.index) - (reports.get(other.id)?.index ?? other.index) ||
        one.index - other.index,
    );
  const earlier = new Map<string, string>();
  return comparisons.map((move, at) => {
    const kind = kindOf(move, starter, earlier);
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
      ...reportFieldsOf(move, report, pairs.get(move.id) ?? [], method, baseMethod),
      load: records.get(`comparison ${move.id}`)?.load ?? null,
      named: move.named,
      cut: move.cut,
      begun: move.begun,
      solved: move.solved,
      between: { examiner: between(examiners), builder: between(builders) },
    };
  });
});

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
  const disputed = take(report.disputed);
  const short = take(report.short);
  const leftOut: LeftOut = { disputed, short, withdrawn: take(report.withdrawn) };
  return { outcomes, leftOut };
}
