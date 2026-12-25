import {
  countedSolves,
  failWrongPasses,
  familiesOf,
  passed,
  ranUnder,
  rejected,
  rulingsOf,
  settingId,
  type Solve,
  solvesIn,
  verdictsOf,
  wrongPasses,
} from "../kernel/solves.ts";
import {
  decidedBy,
  type DecidingFactor,
  differenceOf,
  expectedVotes,
  firstBuilds,
  hasMaterialRegression,
  informative,
  judgedPairs,
  judgeIn,
  type JudgeWeights,
  type Measures,
  minDetectableWinRate,
  needsTieBreak,
  type ObjectiveRule,
  objectiveRuleIn,
  pairArms,
  type Paired,
  pinComparisonBuilds,
  pointsOf,
  power,
  scored,
  splitMirroredAA,
  type StepTest,
  type Tally,
  testOf,
  UNMEASURED,
  unsolved,
  validCount,
  validTied,
  wholePoints,
} from "../kernel/compare.ts";
import { codeObjective, hasJudge, type Objective } from "../kernel/contract.ts";
import { eventsOf, type LogEvent } from "../kernel/log.ts";
import { poolOf } from "../kernel/reports.ts";
import { taskSets, taskStates } from "../kernel/task.ts";
import { objectiveOf } from "../kernel/verify.ts";
import {
  asNumber,
  asRecord,
  asString,
  asStrings,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
  keyIfNotNull,
  numberOf,
} from "../meta/json-shape.ts";
import { parseJsonAs } from "../meta/json-runtime.ts";
import { mean, median, pushTo } from "../meta/text.ts";
import type { PassLabel, Ruling } from "../audit/agreement.ts";

type Reading = "step" | "no-step" | "not-scored" | "check-defects" | "no-change";
type Tested = ReturnType<typeof scored> & {
  readonly test?: StepTest;
  readonly vetoed?: true;
  readonly dearer?: true;
};
type Entered = Tested & {
  readonly tasks: readonly string[];
  readonly aside: readonly string[];
  readonly of?: readonly string[];
};
interface Valid {
  readonly old: readonly number[];
  readonly fresh: readonly number[];
  readonly informative: { readonly old: number; readonly fresh: number };
}
export interface Report {
  readonly old: string;
  readonly fresh: string | null;
  readonly starter: string;
  readonly scored:
    | (Tested & {
        readonly unsolved: number;
        readonly detectable?: number | null;
        readonly falseRate?: number;
      })
    | null;
  readonly valid: Valid | null;
  readonly billed: { readonly old: number | null; readonly fresh: number | null } | null;
  readonly frontier: (Entered & { readonly detectable?: number | null; readonly falseRate?: number }) | null;
  readonly retained: Entered | typeof UNMEASURED | null;
  readonly families: Readonly<Record<string, { readonly frontier: Tally }>> | null;
  readonly overlap: { readonly with: string; readonly tasks: readonly string[] } | null;
  readonly noise:
    | (Tested & {
        readonly flips: number | null;
        readonly detectable?: number | null;
        readonly judging?: "none" | "measured" | "omitted";
      })
    | null;
  readonly counted: Tested | null;
  readonly versions: readonly string[];
  readonly disputed: readonly string[];
  readonly aside: readonly string[];
  readonly short: readonly string[];
  readonly flagged: readonly string[];
  readonly withdrawn: readonly string[];
  readonly capped: boolean;
  readonly reading: Reading;
  readonly objective: ObjectiveRule | null;
  readonly points: Measures | null;
  readonly carried: Readonly<Record<DecidingFactor, readonly [number, number]>> | null;
  readonly turns: Readonly<
    Record<string, { readonly old: number | null; readonly fresh: number | null }>
  > | null;
  readonly settled:
    | typeof UNSETTLED
    | {
        readonly labelled: number;
        readonly defects: number;
        readonly disputed: readonly string[];
        readonly restored: readonly string[];
        readonly labels: Readonly<Record<string, Ruling>>;
        readonly passes: Readonly<Record<string, PassLabel>>;
      }
    | null;
}
export interface ComparisonSpec {
  readonly id: string;
  readonly old: string;
  readonly fresh: string;
  readonly starter: string;
  readonly setting: string;
  readonly solves: number;
  readonly level: number;
  readonly tasks: readonly string[];
  readonly objective: ObjectiveRule | undefined;
  readonly judge?: JudgeWeights | undefined;
  readonly screen?: number | undefined;
  readonly test?: StepTest | undefined;
  readonly priced?: true | undefined;
  readonly defects?: number | undefined;
}

export const STARTED = "comparison.started";
export const REPORTED = "comparison.reported";
export const UNSETTLED = "unsettled";
export const CHECK_DEFECT = "check-defect";
const SOLVER_FAIL = "solver-fail";
type Labels = ReadonlyMap<string, Ruling>;
export const NO_LABELS: Labels = new Map();
export const NOTHING = {
  scored: null,
  frontier: null,
  retained: null,
  families: null,
  overlap: null,
  valid: null,
  billed: null,
  noise: null,
  counted: null,
  versions: [],
  disputed: [],
  aside: [],
  short: [],
  flagged: [],
  withdrawn: [],
  capped: false,
  settled: null,
  objective: null,
  points: null,
  carried: null,
  turns: null,
} as const;
const REPORT_KEYS = [
  "old",
  "fresh",
  "starter",
  "reading",
  // SAFETY: `NOTHING` is a literal, so its keys are the ones it names.
  ...(Object.keys(NOTHING) as (keyof typeof NOTHING)[]),
] satisfies readonly (keyof Report)[];

const reportedUpTo = (events: readonly LogEvent[], id: string) =>
  eventsOf(events, REPORTED).find(({ event }) => event.data.session === id)?.index ?? events.length;
const isScreenedReport = (events: readonly LogEvent[], id: string) =>
  eventsOf(events, REPORTED).findLast(({ event }) => event.data.session === id)?.event.data.screened === true;
export const effectiveFixed = (fixed: ComparisonSpec, screened: boolean): ComparisonSpec =>
  screened && fixed.screen !== undefined ? { ...fixed, tasks: fixed.tasks.slice(0, fixed.screen) } : fixed;

export function validTotals(histogram: readonly number[]) {
  const tasks = histogram.reduce((sum, c) => sum + c, 0);
  const passedCount = histogram.reduce((sum, c, k) => sum + c * k, 0);
  const total = Math.max(0, histogram.length - 1) * tasks;
  return {
    none: histogram[0] ?? 0,
    tasks,
    passed: passedCount,
    total,
    share: total > 0 ? passedCount / total : null,
  };
}

function validOf(
  events: readonly LogEvent[],
  fixed: ComparisonSpec,
  {
    coverage: { held, solves: allSolves, rejectedRows, upTo },
    pairs,
    scorable,
  }: {
    readonly coverage: ReturnType<typeof coverageData>;
    readonly pairs: readonly Paired[];
    readonly scorable: (t: string) => boolean;
  },
): Valid {
  const start = eventsOf(events, STARTED, upTo).find(({ event: { data } }) => data.session === fixed.id);
  const { referenceFeasible, bests } = poolOf(events, start?.index ?? upTo);
  const { objective, judge, solves } = fixed;
  const verdicts = objective === undefined ? undefined : verdictsOf(events, upTo);
  const live = fixed.tasks.filter((task) => held.has(task) && scorable(task));
  const attempts = allSolves.filter(({ counts }) => counts);
  const excluded = new Set(
    rejectedRows.flatMap(({ solve, ruling }) => (ruling === SOLVER_FAIL ? [] : [solve])),
  );
  const pureJudgeNeither =
    judge !== undefined &&
    objective === undefined &&
    pairs.length > 0 &&
    pairs.every((p) => {
      const votes = p.judged?.votes;
      return (
        validTied(p) &&
        p.old.every(Boolean) &&
        votes !== undefined &&
        votes.length >= expectedVotes(p) &&
        votes.every((v) => v.judge === 0 && v.holistic === 0)
      );
    });
  const room = (harness: string) => {
    if (judge?.marks === true) {
      const side = harness === fixed.old ? "old" : "fresh";
      return pairs.filter((pair) => informative(pair, side, referenceFeasible)).length;
    }
    const own = Map.groupBy(
      attempts.filter(({ under }) => under.harness === harness),
      ({ under }) => under.task,
    );
    return live.filter((task) => {
      const list = (own.get(task) ?? []).slice(0, solves);
      if (list.length < solves || list.some(({ id }) => excluded.has(id))) return false;
      const old = list.map((s) => passed(s) === true);
      if (judge !== undefined && old.some(Boolean)) return !pureJudgeNeither;
      const oldMeasures =
        objective === undefined
          ? []
          : list.map(({ id }, i) => (old[i] === true ? objectiveOf(verdicts?.get(id)?.checker) : null));
      const known =
        objective === undefined || objective.scale === "unit" || bests.has(task)
          ? bests
          : new Map(oldMeasures.filter(isNumber).map((value) => [task, value]));
      return informative(
        {
          task,
          old,
          fresh: [],
          ...keyIfDefined(
            "objective",
            objective === undefined ? undefined : { ...objective, old: oldMeasures, fresh: [] },
          ),
        },
        "old",
        referenceFeasible,
        known,
      );
    }).length;
  };
  const census = (side: "old" | "fresh") =>
    Array.from({ length: solves + 1 }, (_, k) => pairs.filter((p) => validCount(p[side]) === k).length);
  return {
    old: census("old"),
    fresh: census("fresh"),
    informative: { old: room(fixed.old), fresh: room(fixed.fresh) },
  };
}

function turnsOf(solves: readonly Solve[], pairs: readonly Paired[]): NonNullable<Report["turns"]> {
  const turns = new Map(solves.map((s) => [s.id, s.end?.turns]));
  const side = (pair: Paired, k: "old" | "fresh") =>
    median(
      (pair.solves?.[k] ?? [])
        .flatMap((id, at) => (pair[k][at] === true ? [turns.get(id)] : []))
        .filter(isNumber),
    );
  return Object.fromEntries(pairs.map((p) => [p.task, { old: side(p, "old"), fresh: side(p, "fresh") }]));
}

export function reportIn(found: JsonObject): Report {
  const data: JsonObject = { ...NOTHING, ...found, counted: asRecord(found.counted) };
  return parseJsonAs<Report>(Object.fromEntries(REPORT_KEYS.map((key) => [key, data[key] ?? null])));
}

export function reported(events: readonly LogEvent[], id: string): Report | null {
  const found = eventsOf(events, REPORTED).findLast(({ event }) => event.data.session === id);
  return found === undefined ? null : reportIn(found.event.data);
}

export function comparisonToolsPinner(readEvents: () => readonly LogEvent[]) {
  const pinned = new Map<string, Map<string, string>>();
  return (comparison: string, harness: string, solverTools: string): void => {
    let builds = pinned.get(comparison);
    if (builds === undefined) {
      const events = readEvents();
      const counted = countedSolves(events, events.length, comparison).filter((s) => passed(s) !== null);
      builds = firstBuilds(ranUnder(events, counted));
      pinned.set(comparison, builds);
    }
    const expected = builds.get(harness) ?? solverTools;
    if (expected !== solverTools)
      throw new Error(
        `comparison ${comparison}: harness ${harness} build identity changed from ${expected} to ${solverTools}`,
      );
    builds.set(harness, solverTools);
  };
}

export function solvesUnder(events: readonly LogEvent[], fixed: ComparisonSpec, upTo = events.length) {
  const harnesses = new Set([fixed.old, fixed.fresh, fixed.starter]);
  const matched = ranUnder(events, countedSolves(events, upTo, fixed.id), upTo).flatMap((solve) =>
    solve.under.side === "test" &&
    harnesses.has(solve.under.harness) &&
    settingId(solve.under) === fixed.setting
      ? [{ ...solve, counts: passed(solve) !== null }]
      : [],
  );
  return pinComparisonBuilds(matched, firstBuilds(matched.filter(({ counts }) => counts)));
}

const rejectionsFrom = (
  events: readonly LogEvent[],
  solves: ReturnType<typeof solvesUnder>,
  labels: Labels,
  end: number,
) => {
  const ruled = rulingsOf(events, end);
  return solves.flatMap(({ id, ending, under }) =>
    rejected(ending)
      ? [{ solve: id, task: under.task, ruling: labels.get(id) ?? ruled.get(id) ?? null }]
      : [],
  );
};

export const rejections = (
  events: readonly LogEvent[],
  fixed: ComparisonSpec,
  labels: Labels,
  upTo = events.length,
) => rejectionsFrom(events, solvesUnder(events, fixed, upTo), labels, upTo);

const pairScope = ({ id, setting, objective, judge }: ComparisonSpec) => ({
  comparison: id,
  setting,
  objective,
  judge,
});

function coverageData(all: readonly LogEvent[], fixed: ComparisonSpec, labels: Labels = NO_LABELS) {
  const upTo = reportedUpTo(all, fixed.id);
  const { states, held: heldList } = taskSets(all, upTo);
  const held = new Set(heldList);
  const scorable = fixed.tasks.filter((task) => states.get(task) !== "disputed");
  const live = scorable.filter((task) => held.has(task));
  const solves = solvesUnder(all, fixed, upTo);
  const rejectedRows = rejectionsFrom(all, solves, labels, upTo);
  const open = new Set(rejectedRows.flatMap(({ task, ruling }) => (ruling === SOLVER_FAIL ? [] : [task])));
  const first = pairArms(
    all,
    live,
    { ...pairScope(fixed), old: fixed.old, fresh: fixed.fresh, upTo },
    fixed.solves,
  );
  return {
    upTo,
    held,
    solves,
    rejectedRows,
    short: first.short,
    aside: live.filter((task) => open.has(task)),
    withdrawn: scorable.filter((task) => !held.has(task)),
    pairs: first.pairs,
  };
}

export const coverageOf = (all: readonly LogEvent[], fixed: ComparisonSpec, labels: Labels = NO_LABELS) => {
  const { short, aside, withdrawn, pairs } = coverageData(all, fixed, labels);
  return { short, aside, withdrawn, pairs };
};

function scoredPairs(all: readonly LogEvent[], fixed: ComparisonSpec, labels: Labels = NO_LABELS) {
  const coverage = coverageData(all, fixed, labels);
  const { upTo } = coverage;
  const states = taskStates(all);
  const scorable = (task: string) => states.get(task) !== "disputed";
  const first = coverage.pairs.filter(({ task }) => scorable(task));
  const open = new Set(coverage.aside);
  const pairs = first.filter(({ task }) => !open.has(task));
  const kept = new Set(pairs.map(({ task }) => task));
  const prior = asStrings(
    eventsOf(all, REPORTED, upTo).find(({ event }) => event.data.session === fixed.id)?.event.data.versions,
  );
  const halves =
    fixed.solves % 2 !== 0
      ? []
      : splitMirroredAA(
          all,
          [...new Set([...prior, ...kept])],
          { ...pairScope(fixed), harness: fixed.old, upTo },
          fixed.solves / 2,
        ).pairs.filter(({ task }) => kept.has(task));
  return { upTo, coverage, scorable, first, pairs, halves };
}

export const judgeWeightsFor = (objective: Objective | undefined): JudgeWeights | undefined =>
  hasJudge(objective)
    ? { code: codeObjective(objective) === undefined ? 0 : 1, judge: 1, marks: true }
    : undefined;

export function executedTasks(start: JsonObject | undefined, report?: JsonObject): string[] {
  const tasks = asStrings(start?.tasks);
  return report?.screened !== true
    ? tasks
    : tasks.slice(0, numberOf(start?.screen, numberOf(report.tasks, tasks.length)));
}

export const screenedReading = (reading: Reading, screened: boolean): Reading =>
  screened && reading === "step" ? "not-scored" : reading;

interface Unjudged {
  readonly task: string;
  readonly solve: string;
  readonly against?: string;
}

function unjudged(comparisonId: string, pair: Paired): Unjudged[] {
  const { task, fresh, old, solves, judged, marked } = pair;
  if (solves === undefined) return [];
  if (marked !== undefined)
    return !validTied(pair)
      ? []
      : (["fresh", "old"] as const).flatMap((side) =>
          solves[side].flatMap((solve, at) =>
            pair[side][at] === true && marked.shares[side][at] === null ? [{ task, solve }] : [],
          ),
        );
  if (judged === undefined || !(judged.weights.tieBreak === true ? needsTieBreak(pair) : validTied(pair)))
    return [];
  const cast = new Set(judged.votes.map((vote) => `${String(vote.fresh)}:${String(vote.old)}`));
  return judgedPairs(`${comparisonId}:${task}`, solves, { fresh, old }).flatMap(([f, o]) =>
    cast.has(`${String(f)}:${String(o)}`)
      ? []
      : [{ task, solve: solves.fresh[f] ?? "", against: solves.old[o] ?? "" }],
  );
}

export function judgingLeft(
  all: readonly LogEvent[],
  fixed: ComparisonSpec,
  labels: Labels | "cross-only" = NO_LABELS,
): Map<string, Unjudged> {
  const { pairs, halves } = scoredPairs(all, fixed, labels === "cross-only" ? NO_LABELS : labels);
  const crossOnly = labels === "cross-only" || isScreenedReport(all, fixed.id);
  return new Map(
    (crossOnly ? pairs : [...pairs, ...halves])
      .flatMap((pair) => unjudged(fixed.id, pair))
      .map((one) => [`${one.solve}:${one.against ?? ""}`, one] as const),
  );
}

function billedIn(pairs: readonly Paired[]) {
  const meanOf = (side: "old" | "fresh") => {
    const bills = pairs.flatMap((p) => (p.used?.[side] ?? []).map(({ billed }) => billed));
    const known = bills.filter(isNumber);
    return known.length === bills.length ? mean(known) : null;
  };
  return { old: meanOf("old"), fresh: meanOf("fresh") };
}

function costsMore(pairs: readonly Paired[]): boolean {
  const billed = billedIn(pairs);
  if (billed.old === null || billed.fresh === null) return false;
  const [old, fresh] = [validCount(pairs.flatMap((p) => p.old)), validCount(pairs.flatMap((p) => p.fresh))];
  return fresh > old ? billed.fresh * old > billed.old * fresh : billed.fresh > billed.old;
}

export function compared(all: readonly LogEvent[], fixed: ComparisonSpec, labels: Labels) {
  const { upTo, coverage, scorable, first, pairs, halves } = scoredPairs(all, fixed, labels);
  const aside = coverage.aside.filter(scorable);
  const method = fixed.test ?? "wilcoxon";
  const evaluate = (list: readonly Paired[], priced = false) => {
    const regressed = method === "sign" && fixed.judge !== undefined && hasMaterialRegression(list);
    const dearer = !regressed && priced && costsMore(list);
    return {
      ...scored(list, method),
      ...keyIfDefined("test", method === "sign" ? ("sign" as const) : undefined),
      ...keyIfDefined("vetoed", regressed || dearer ? (true as const) : undefined),
      ...keyIfDefined("dearer", dearer ? (true as const) : undefined),
    };
  };
  const tested = evaluate(pairs, fixed.priced);
  const aa = fixed.solves % 2 === 0 ? evaluate(halves) : null;
  const noise =
    aa === null
      ? null
      : {
          ...aa,
          flips: mean(
            halves.map(({ old, fresh }) => {
              const list = [...old, ...fresh];
              const valid = list.filter(Boolean).length;
              return (valid * (list.length - valid)) / ((list.length * (list.length - 1)) / 2);
            }),
          ),
          detectable: minDetectableWinRate(aa.differences, fixed.level, method),
          judging:
            fixed.judge === undefined
              ? ("none" as const)
              : halves.some((p) => unjudged(fixed.id, p).length > 0)
                ? ("omitted" as const)
                : ("measured" as const),
        };
  const solves = solvesIn(all, upTo);
  const flags = new Set(solves.flatMap((s) => (s.ending?.outcome === "flagged" ? [s.id] : [])));
  const named = familiesOf(all);
  const familyOf = (task: string) => named.get(task) ?? "unnamed";
  const carriedBy = (factor: DecidingFactor) => {
    const { wins, losses } = testOf(pairs.filter((p) => decidedBy(p) === factor).map(differenceOf));
    return [wins, losses] as const;
  };
  const familyDiffs = new Map<string, number[]>();
  let [validitySum, objectiveSum] = [0, 0];
  for (const p of pairs) {
    const pts = pointsOf(p);
    validitySum += pts.validity;
    objectiveSum += pts.objective;
    pushTo(familyDiffs, familyOf(p.task), differenceOf(p));
  }
  const reading: Reading =
    pairs.length === 0
      ? "not-scored"
      : tested.vetoed !== true && tested.p <= fixed.level
        ? "step"
        : "no-step";
  return {
    scored: {
      ...tested,
      unsolved: pairs.filter(unsolved).length,
      detectable: minDetectableWinRate(tested.differences, fixed.level, method),
      falseRate: power(tested.differences, 0.5, fixed.level, method),
    },
    frontier: { tasks: fixed.tasks, aside, ...tested, of: pairs.map(({ task }) => task) },
    retained: UNMEASURED,
    families: Object.fromEntries(
      [...new Set(fixed.tasks.map(familyOf))].map((family) => {
        const { wins, losses, ties } = testOf(familyDiffs.get(family) ?? [], "sign");
        return [family, { frontier: { wins, losses, ties } }] as const;
      }),
    ),
    overlap: null,
    valid: validOf(all, fixed, { coverage, pairs, scorable }),
    billed: billedIn(pairs),
    noise,
    counted: pairs.length === first.length ? null : evaluate(first, fixed.priced),
    versions: pairs.map(({ task }) => task),
    aside,
    short: coverage.short.filter(scorable),
    flagged: pairs.flatMap(({ task, solves: ps }) =>
      ps !== undefined && [...ps.old, ...ps.fresh].some((s) => flags.has(s)) ? [task] : [],
    ),
    withdrawn: coverage.withdrawn.filter(scorable),
    reading,
    turns: turnsOf(solves, pairs),
    objective: fixed.objective ?? null,
    ...(reading === "not-scored"
      ? { points: null, carried: null }
      : {
          points: { validity: wholePoints(validitySum), objective: wholePoints(objectiveSum) },
          carried: { validity: carriedBy("validity"), code: carriedBy("code"), judge: carriedBy("judge") },
        }),
  };
}

export const wrongAsFailed = (
  events: readonly LogEvent[],
  labels: Labels,
  passes: Readonly<Record<string, JsonValue>>,
) => {
  const wrong = wrongPasses(passes);
  return {
    events: failWrongPasses(events, wrong),
    labels: new Map<string, Ruling>([...labels, ...[...wrong].map((solve) => [solve, SOLVER_FAIL] as const)]),
  };
};

export function swapped(
  events: readonly LogEvent[],
  id: string,
): { decided: Reading; unlabelled: Reading; swapped: Reading; scored: Tested } | null {
  const upTo = reportedUpTo(events, id);
  const own = events.slice(0, upTo + 1);
  const [settled, fixed, original] = [
    reported(events, id)?.settled ?? null,
    fixedIn(events, id),
    reported(own, id),
  ];
  if (!fixed || !original?.scored || settled === null || settled === UNSETTLED) return null;
  const defects = new Set(Object.keys(settled.labels).filter((s) => settled.labels[s] === CHECK_DEFECT));
  const failed = wrongAsFailed(own, new Map(Object.entries(settled.labels)), settled.passes);
  const swappedIn = failed.events.map((event) =>
    event.kind === "solve.finished" && isString(event.data.solve) && defects.has(event.data.solve)
      ? { ...event, data: { ...event.data, ending: { outcome: "pass" } } }
      : event,
  );
  const screened = isScreenedReport(events, id);
  const effective = effectiveFixed(fixed, screened);
  const found = compared(swappedIn, effective, failed.labels);
  return {
    decided: original.reading,
    unlabelled: screenedReading(compared(own, effective, NO_LABELS).reading, screened),
    swapped: screenedReading(found.reading, screened),
    scored: found.scored,
  };
}

export const startOf = (events: readonly LogEvent[], id: string) =>
  eventsOf(events, STARTED).find(({ event }) => event.data.session === id)?.event.data;
export const predicted = (events: readonly LogEvent[], id: string) =>
  asString(startOf(events, id)?.prediction);

export function fixedIn(events: readonly LogEvent[], id: string): ComparisonSpec | null {
  const start = startOf(events, id) ?? {};
  const { old, fresh, starter, setting, solves, level, tasks } = start;
  return isString(old) &&
    isString(fresh) &&
    isString(starter) &&
    isString(setting) &&
    isNumber(solves) &&
    isNumber(level)
    ? {
        id,
        old,
        fresh,
        starter,
        setting,
        solves,
        level,
        tasks: asStrings(tasks),
        objective: objectiveRuleIn(start),
        judge: judgeIn(start),
        ...keyIfNotNull("screen", asNumber(start.screen)),
        ...keyIfDefined("test", start.test === "sign" ? ("sign" as const) : undefined),
        ...keyIfDefined("priced", start.priced === true ? (true as const) : undefined),
        ...keyIfNotNull("defects", asNumber(start.defects)),
      }
    : null;
}

export const passesIn = (events: readonly LogEvent[], id: string) =>
  solvesIn(events).flatMap((s) => (s.start.comparison === id && passed(s) === true ? [s.id] : []));

export function toLabel(
  events: readonly LogEvent[],
  id: string,
): { readonly aside: readonly string[]; readonly others: readonly string[] } {
  const [report, fixed] = [reported(events, id), fixedIn(events, id)];
  if (report === null || fixed === null) return { aside: [], others: [] };
  const upTo = reportedUpTo(events, id);
  const states = taskStates(events, upTo);
  const undisputed = rejections(events, fixed, NO_LABELS, upTo).filter(
    ({ task }) => states.get(task) !== "disputed",
  );
  const pick = (aside: boolean) =>
    undisputed.flatMap(({ solve, ruling }) => ((ruling !== SOLVER_FAIL) === aside ? [solve] : []));
  return { aside: pick(true), others: pick(false) };
}
