import { decidedBy, scoresIn, unsolved } from "../kernel/compare.ts";
import type { Paired } from "../kernel/compare.ts";
import { familySizes, OPENING, proposalsOf } from "../kernel/history.ts";
import { eventsOf, isReferenceChange } from "../kernel/log.ts";
import type { LogEvent } from "../kernel/log.ts";
import {
  familyConcentration,
  firstComparisonSaturation,
  isReferenceSaturated,
  lastReports,
  pairsReported,
  poolOf,
  referenceOf,
  remainingCodeHeadroom,
} from "../kernel/reports.ts";
import type { ComparisonReport, Outcome, TaskOutcome } from "../kernel/reports.ts";
import { effectiveRulings, ranUnder, solvesIn, verdictsOf } from "../kernel/solves.ts";
import { taskStates } from "../kernel/task.ts";
import { formatScores, OBJECTIVE, objectiveOf, scoresOf } from "../kernel/verify.ts";
import type { Task } from "../kernel/verify.ts";
import { asNumber, asRecord, isNumber, isString } from "../meta/json-shape.ts";
import type { JsonObject } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { mean, median } from "../meta/tally.ts";
import { plural } from "../meta/text.ts";
import { needsStarterCheck, starterIn, tasksByEpoch } from "../campaign/climb.ts";
import { reviewInventoryLine } from "./reviews.ts";

interface TaskSolveStats {
  readonly turns: readonly number[];
  readonly measures: readonly number[];
  readonly itemMeans: Readonly<Record<string, number>>;
  readonly saturated: boolean;
}

const BLOCKS = {
  "reference-none": "Failed every attempt (reference)",
  "reference-partial": "Passed some attempts (reference)",
  "reference-all": "Passed every attempt (reference)",
  new: "Not yet compared",
  "awaiting-review": "Awaiting human review on a rejection",
  faulted: "Quarantined (check bug on an answer)",
  "earlier-reference": "Last compared between two earlier harnesses",
  practice: "Released for practice (unscored)",
} as const;
const CARRIED = {
  validity: "on validity",
  code: "on the code items",
  judge: "on the judged criteria",
} as const;
const WON = { reference: "the reference harness", other: "the harness it was compared with" } as const;
const SCORE_FAULT = /^score (?<part>[a-z][a-z0-9-]*) /u;

export const measured = (measure: number): string => String(Number(measure.toPrecision(6)));

function blockOf(state: string | undefined, outcome: Outcome | undefined): keyof typeof BLOCKS {
  if (state === "released") return "practice";
  if (state === "disputed") return "faulted";
  return outcome ?? "new";
}

const EMPTY_ANSWERED: TaskSolveStats = {
  turns: [],
  measures: [],
  itemMeans: {},
  saturated: false,
};

function clausesOf(
  block: keyof typeof BLOCKS,
  pool: ReturnType<typeof poolOf>,
  version: string,
  { turns, measures, itemMeans, saturated }: TaskSolveStats = EMPTY_ANSWERED,
  budget?: number,
): string[] {
  const answered = block === "reference-all" || block === "reference-partial";
  const best = pool.bests.get(version);
  const authorItems = pool.bestScores.get(version);
  const sorted = (values: readonly number[]) => values.toSorted((a, b) => a - b);
  const rubricText = formatScores(itemMeans, (id, value) => {
    const authorVal = authorItems?.[id];
    return authorVal === undefined
      ? `${id}=${measured(value)}`
      : `${id}=${measured(value)} (author ${measured(authorVal)})`;
  });
  const standing: TaskOutcome | undefined = pool.standings.get(version);
  const isSaturated = block === "reference-all" && saturated;
  return [
    ...(answered && turns.length > 0
      ? [`in ${sorted(turns).join(", ")}${budget === undefined ? "" : ` of ${String(budget)}`} turns`]
      : []),
    ...(answered && measures.length > 0 ? [`measured ${sorted(measures).map(measured).join(", ")}`] : []),
    ...(answered && rubricText !== "" ? [`rubric ${rubricText}`] : []),
    ...(answered && measures.length > 0 && best !== undefined
      ? [`the author's answer measured ${measured(best)}`]
      : []),
    ...(isSaturated ? ["no code headroom (saturated)"] : []),
    ...(answered
      ? []
      : [pool.feasible.has(version) ? "a valid answer on record" : "no valid answer on record"]),
    ...(standing === undefined
      ? []
      : [
          standing.won === null
            ? "tied there"
            : `won there by ${WON[standing.won]}${standing.by === null ? "" : ` ${CARRIED[standing.by]}`}`,
        ]),
  ];
}

function faultedOf(events: readonly LogEvent[]): Map<string, Set<string>> {
  const stands = effectiveRulings(events);
  const faulted = new Map<string, Set<string>>();
  const add = (task: string, label: string) =>
    faulted.set(task, new Set([...(faulted.get(task) ?? []), label]));
  const last = new Map<string, { readonly task: string; readonly check: string }>();
  for (const { kind, data } of events) {
    if (kind === "referee.finding" && isString(data.solve) && isString(data.task) && isString(data.check)) {
      last.set(data.solve, { task: data.task, check: data.check });
    } else if (kind === "verdict" && data.kind === "faulty" && isString(data.task) && isString(data.check)) {
      const hit =
        data.check === OBJECTIVE.id && isString(data.reason) ? SCORE_FAULT.exec(data.reason)?.[1] : undefined;
      add(data.task, hit === undefined ? data.check : `${data.check} (${hit})`);
    }
  }
  for (const [solve, { task, check }] of last) {
    if (stands.get(solve) === "check-defect") add(task, check);
  }
  return faulted;
}

function meanByItem(entries: readonly (readonly [string, number])[]): Record<string, number> {
  const grouped = Map.groupBy(entries, ([id]) => id);
  return Object.fromEntries(
    [...grouped].flatMap(([id, rows]) => {
      const avg = mean(rows.map(([, value]) => value));
      return avg === null ? [] : [[id, avg] as const];
    }),
  );
}

type RanSolve = ReturnType<typeof ranUnder>[number];
type VerdictMap = ReturnType<typeof verdictsOf>;

interface SolveState {
  readonly reference: string | null;
  readonly solves: ReturnType<typeof solvesIn>;
  readonly verdicts: VerdictMap;
}

function referenceAnswers(
  state: SolveState,
  reports: readonly ComparisonReport[],
  pairsOf: (report: ComparisonReport) => Paired[],
  bests: ReadonlyMap<string, number>,
): Map<string, TaskSolveStats> {
  const { reference, solves, verdicts } = state;
  const took = new Map(
    solves.flatMap(({ id, end }) => (isNumber(end?.turns) ? [[id, end.turns] as const] : [])),
  );
  const answered = new Map<string, TaskSolveStats>();
  for (const report of reports) {
    const side = report.data.fresh === reference ? "fresh" : report.data.old === reference ? "old" : null;
    if (side === null) continue;
    for (const pair of pairsOf(report)) {
      const ids = pair.solves?.[side] ?? [];
      const valid = ids.filter((_, nth) => pair[side][nth] === true);
      answered.set(pair.task, {
        turns: valid.flatMap((solve) => took.get(solve) ?? []),
        measures: valid.flatMap((solve) => objectiveOf(verdicts.get(solve)?.checker) ?? []),
        itemMeans: meanByItem(
          valid.flatMap((solve) => Object.entries(scoresOf(verdicts.get(solve)?.checker) ?? {})),
        ),
        saturated:
          pair.objective !== undefined && isReferenceSaturated(pair, bests.get(pair.task) ?? null, side),
      });
    }
  }
  return answered;
}

function pacingSummary(
  pairs: readonly Paired[],
  answered: ReadonlyMap<string, TaskSolveStats>,
  budget: number | undefined,
): string | null {
  const med = median(pairs.flatMap((pair) => answered.get(pair.task)?.turns ?? []));
  if (med === null) return null;
  if (budget === undefined) {
    return `Reference valid solves used median ${measured(med)} turns.`;
  }
  const unused = Math.max(0, Math.round((1 - med / budget) * 100));
  return `Reference valid solves used median ${measured(med)}/${String(budget)} turns (${String(unused)}% of turn budget unused).`;
}

function objectiveSummary(
  pairs: readonly Paired[],
  side: "old" | "fresh",
  bests: ReadonlyMap<string, number>,
  answered: ReadonlyMap<string, TaskSolveStats>,
): string | null {
  const reads = pairs.flatMap((pair) => remainingCodeHeadroom(pair, side, bests.get(pair.task)) ?? []);
  const avg = mean(reads.map((read) => read.mean));
  const headroom = mean(reads.flatMap((read) => (read.headroom === null ? [] : [read.headroom])));
  const parts: string[] = [];
  if (avg !== null) {
    const headroomPart = headroom === null ? "" : ` (mean headroom ${measured(headroom)})`;
    parts.push(`Reference code-item mean ${measured(avg)}${headroomPart}`);
  }
  const itemText = formatScores(
    meanByItem(pairs.flatMap((pair) => Object.entries(answered.get(pair.task)?.itemMeans ?? {}))),
    (id, val) => `${id}=${measured(val)}`,
  );
  if (itemText !== "") {
    parts.push(parts.length === 0 ? `Reference item means: ${itemText}` : `item means: ${itemText}`);
  }
  return parts.length === 0 ? null : `${parts.join("; ")}.`;
}

function formatOutcomeLine(
  ctx: RecordContext,
  report: ComparisonReport,
  named: string,
  pairs: readonly Paired[],
): string {
  const { events, reference, pool, answered, budget } = ctx;
  const side = report.data.fresh === reference ? "fresh" : "old";
  const largest =
    familySizes(
      events,
      pairs.map(({ task }) => task),
    ).sizes[0] ?? 0;
  const scores = scoresIn(report.data.scored).map((score) => (side === "fresh" ? score : -score));
  const won = (sign: number) => String(scores.filter((score) => Math.sign(score) === sign).length);
  const bandOf = (pair: Paired) => (unsolved(pair) ? "beyond" : (decidedBy(pair) ?? "even"));
  const landed = (band: string) => String(pairs.filter((pair) => bandOf(pair) === band).length);
  const aside = Array.isArray(report.data.aside) ? report.data.aside.length : 0;
  const own = side === "old" ? scoresIn(report.data.noise) : [];
  const objLine = objectiveSummary(pairs, side, pool.bests, answered);
  const paceLine = pacingSummary(pairs, answered, budget);
  const refPassed = pairs.reduce((sum, pair) => sum + pair[side].filter(Boolean).length, 0);
  const refTotal = pairs.reduce((sum, pair) => sum + pair[side].length, 0);
  const refEvery = pairs.filter((pair) => pair[side].length > 0 && pair[side].every(Boolean)).length;
  const validLine =
    refTotal > 0
      ? `Reference validity: ${String(refPassed)}/${String(refTotal)} solves valid (${String(Math.round((refPassed / refTotal) * 100))}%; ${String(refEvery)}/${String(pairs.length)} tasks passed every attempt).`
      : null;
  const inf = asRecord(asRecord(report.data.valid)?.informative)?.[side];
  const headroomLine = isNumber(inf)
    ? `Reference headroom: ${String(inf)} of ${plural(pairs.length, "task")} left scoring headroom.`
    : null;
  return [
    `${named} scored ${plural(pairs.length, "task")}: reference won ${won(1)}, candidate won ${won(-1)}, ${won(0)} tied.`,
    `Largest family: ${String(largest)} tasks.`,
    `Task outcomes: ${landed("beyond")} unsolved by both arms; decided on validity (${landed("validity")}), code items (${landed("code")}), and judged criteria (${landed("judge")}), with ${landed("even")} tied and ${String(aside)} excluded pending review.`,
    ...(validLine === null ? [] : [validLine]),
    ...(headroomLine === null ? [] : [headroomLine]),
    ...(paceLine === null ? [] : [paceLine]),
    ...(objLine === null ? [] : [objLine]),
    ...(report.data.reading === "check-defects" ? ["Comparison stopped on check defects."] : []),
    ...(own.length === 0
      ? []
      : [
          `Reference A/A control differed on ${String(own.filter((score) => score !== 0).length)} of ${String(own.length)} tasks, its largest margin ${measured(Math.max(0, ...own.map(Math.abs)))}; ${String(scores.filter((score) => Math.abs(score) > Math.max(0, ...own.map(Math.abs))).length)} of ${String(scores.length)} comparison margins were larger.`,
        ]),
  ].join(" ");
}

function referenceTracesOf(
  events: readonly LogEvent[],
  reference: string | null,
  starter: string | null,
  ran: readonly RanSolve[],
  verdicts: VerdictMap,
): Map<string, JsonObject> {
  const passed = (id: string): boolean => verdicts.get(id)?.checker?.kind === "pass";
  const pick = (harness: string | null): Map<string, RanSolve> => {
    const latest = new Map<string, RanSolve>();
    if (harness === null) return latest;
    for (const solve of ran) {
      const held = latest.get(solve.under.task);
      if (solve.under.harness !== harness || solve.under.side !== "test" || solve.end === null) continue;
      if (held === undefined || passed(solve.id) || !passed(held.id)) latest.set(solve.under.task, solve);
    }
    return latest;
  };
  const starterOnly = reference === null || reference === starter;
  const chosen = new Map<string, { readonly solve: RanSolve; readonly isStarter: boolean }>();
  if (!starterOnly) {
    for (const [task, solve] of pick(starter)) chosen.set(task, { solve, isStarter: true });
  }
  for (const [task, solve] of pick(reference ?? starter)) chosen.set(task, { solve, isStarter: starterOnly });
  const wanted = new Set([...chosen.values()].map(({ solve }) => solve.id));
  const starterWanted = new Set(
    [...chosen.values()].flatMap(({ solve, isStarter }) => (isStarter ? [solve.id] : [])),
  );
  const tools = new Map<string, Record<string, number>>();
  const cmds = new Map<string, string[]>();
  for (const {
    event: { data },
  } of eventsOf(events, "solve.call")) {
    if (!isString(data.solve) || !wanted.has(data.solve)) continue;
    const id = data.solve;
    const name = isString(data.tool) ? data.tool : "unknown";
    const counts = tools.get(id) ?? {};
    counts[name] = (counts[name] ?? 0) + 1;
    tools.set(id, counts);
    if (name === "bash" && starterWanted.has(id)) {
      const cmd = asRecord(data.args)?.command;
      const list = cmds.get(id) ?? [];
      if (isString(cmd) && list.length < 4) list.push(cmd.replaceAll(/\s+/gu, " ").trim().slice(0, 120));
      cmds.set(id, list);
    }
  }
  return new Map(
    [...chosen].map(([task, { solve }]) => {
      const files = verdicts.get(solve.id)?.files ?? [];
      const empty = files.filter(({ bytes }) => bytes === 0).length;
      return [
        task,
        {
          valid: passed(solve.id),
          turns: asNumber(solve.end?.turns),
          tools: tools.get(solve.id) ?? {},
          firstCommands: cmds.get(solve.id) ?? [],
          ...keyIfDefined("deliveredFiles", files.length > 0 ? files.length : undefined),
          ...keyIfDefined("emptyDeliverables", empty > 0 ? empty : undefined),
        },
      ];
    }),
  );
}

function promotedLine(events: readonly LogEvent[], since: number, listed: readonly string[]): string | null {
  const promotion = events[since];
  if (promotion === undefined) return null;
  const under = new Set(tasksByEpoch(events.slice(since)).flat());
  const before = listed.filter((version) => !under.has(version)).length;
  const { rests } = promotion.data;
  const on = Array.isArray(rests) ? asRecord(rests[0])?.comparison : undefined;
  const lead =
    promotion.kind === "harness.reverted"
      ? "The reference harness was reverted to an earlier harness."
      : `The reference harness was promoted${isString(on) ? ` on the step of comparison ${on}` : ""}.`;
  const owed =
    promotion.kind === "harness.promoted" && needsStarterCheck(events)
      ? " Its confirmation comparison against the starter has not run yet and needs fresh unseen tasks written after the promotion that challenge the new reference above the level it just solved."
      : "";
  return `${lead} ${String(before)} of the ${String(listed.length)} tasks listed were held out before then, under the harness it replaced.${owed} Files in your home from sessions before then were written while the harness it replaced was the reference.`;
}

function refusedLines(
  events: readonly LogEvent[],
  since: number,
  allProposals: ReturnType<typeof proposalsOf>,
): string[] {
  const drafts = new Map(allProposals.map(({ version, task }) => [version, task]));
  const why = new Map<string, string[]>();
  for (const { kind, data } of events.slice(since + 1)) {
    const task = isString(data.version) ? drafts.get(data.version) : undefined;
    if (kind !== "task.gate" || data.outcome !== "refused" || !isString(data.reason)) continue;
    if (task === undefined || task === null) continue;
    why.set(data.reason, [...(why.get(data.reason) ?? []), `${task.taskId} (${task.family})`]);
  }
  return [...why].map(([reason, named]) => `${reason}: ${named.join(", ")}`);
}

function flaggedOf(ran: readonly RanSolve[], reference: string | null): Map<string, string> {
  const flagged = new Map<string, string>();
  if (reference === null) return flagged;
  for (const solve of ran) {
    if (
      solve.under.harness === reference &&
      solve.under.side === "test" &&
      solve.ending?.outcome === "flagged" &&
      isString(solve.ending.reason)
    ) {
      const reason = solve.ending.reason.replaceAll(/\s+/gu, " ").trim().slice(0, 160);
      if (reason !== "") flagged.set(solve.under.task, reason);
    }
  }
  return flagged;
}

interface RecordContext {
  readonly events: readonly LogEvent[];
  readonly proposals: ReadonlyMap<string, ReturnType<typeof proposalsOf>[number]>;
  readonly states: ReturnType<typeof taskStates>;
  readonly pool: ReturnType<typeof poolOf>;
  readonly reference: string | null;
  readonly reports: readonly ComparisonReport[];
  readonly pairsOf: (report: ComparisonReport) => Paired[];
  readonly answered: ReadonlyMap<string, TaskSolveStats>;
  readonly faulted: ReadonlyMap<string, ReadonlySet<string>>;
  readonly flagged: ReadonlyMap<string, string>;
  readonly referenceTraces: ReadonlyMap<string, JsonObject>;
  readonly calibrated: ReadonlySet<string>;
  readonly budget: number | undefined;
}

function formatTaskEntry(ctx: RecordContext, task: Pick<Task, "taskId" | "family">, version: string) {
  const { states, pool, answered, faulted, flagged, referenceTraces, budget } = ctx;
  const state = states.get(version);
  const ans = answered.get(version);
  const fault = faulted.get(task.taskId);
  const flaggedReason = flagged.get(version);
  const block = blockOf(state, pool.outcomes.get(version));
  const plain = block === "practice" || block === "earlier-reference" || block === "faulted";
  const heading = BLOCKS[block];
  const clauses = plain ? [] : clausesOf(block, pool, version, ans, budget);
  const standing = pool.standings.get(version);
  const line = [
    `${task.taskId} (${task.family})`,
    ...clauses,
    ...(fault === undefined ? [] : [`ruled at fault on an answer to it: ${[...fault].join(", ")}`]),
    ...(plain || flaggedReason === undefined ? [] : [`flagged malformed by reference: ${flaggedReason}`]),
  ].join("; ");
  const metric: JsonObject = {
    taskId: task.taskId,
    family: task.family,
    state: state ?? "unknown",
    outcome: heading,
    feasible: pool.feasible.has(version),
    saturated: block === "reference-all" && ans?.saturated === true,
    turns: ans?.turns ?? [],
    measures: ans?.measures ?? [],
    bestAuthor: pool.bests.get(version) ?? null,
    itemMeans: ans?.itemMeans ?? {},
    referenceTrace: referenceTraces.get(version) ?? null,
    ...keyIfDefined("faults", fault === undefined ? undefined : [...fault]),
    ...keyIfDefined("standing", standing === undefined ? undefined : { won: standing.won, by: standing.by }),
    ...keyIfDefined("flaggedReason", flaggedReason),
  };
  return { block, heading, line, metric };
}

function outcomeSummary(ctx: RecordContext, after: number | undefined): string | null {
  const { reports, reference, pairsOf } = ctx;
  const matching = reports.filter(({ data }) => data.old === reference || data.fresh === reference);
  const selected = after === undefined ? matching.slice(-1) : matching.filter(({ index }) => index >= after);
  if (selected.length === 0) return null;
  return selected
    .map((report) =>
      formatOutcomeLine(
        ctx,
        report,
        after === undefined
          ? `Latest reference comparison (${report.session})`
          : `Reference comparison ${report.session}`,
        pairsOf(report),
      ),
    )
    .join("\n\n");
}

function comparedVersions(
  reports: readonly ComparisonReport[],
  after: number | undefined,
): Set<string> | null {
  if (after === undefined) return null;
  return new Set(
    reports
      .filter(({ index }) => index >= after)
      .flatMap(({ data }) => (Array.isArray(data.versions) ? data.versions.filter(isString) : [])),
  );
}

function shouldSkipTask(
  state: string | undefined,
  taskId: string,
  version: string,
  calibrated: ReadonlySet<string>,
  compared: ReadonlySet<string> | null,
): boolean {
  return (
    state === "refused" || (state === undefined && calibrated.has(taskId)) || compared?.has(version) === false
  );
}

const HIGH_VARIANCE_MARGIN = 100;

function highVarianceHeldTasks(
  reports: readonly ComparisonReport[],
  reference: string | null,
  outcomes: ReturnType<typeof poolOf>["outcomes"],
  heldIdByVersion: ReadonlyMap<string, string>,
): string[] {
  if (reference === null) return [];
  const last = reports.findLast(({ data }) => data.old === reference && scoresIn(data.noise).length > 0);
  if (last === undefined) return [];
  const versions = Array.isArray(last.data.versions) ? last.data.versions.filter(isString) : [];
  const margins = scoresIn(last.data.noise);
  return versions.flatMap((version, at) => {
    const id = heldIdByVersion.get(version);
    const margin = Math.abs(margins[at] ?? 0);
    return id !== undefined && outcomes.get(version) === "reference-all" && margin >= HIGH_VARIANCE_MARGIN
      ? [id]
      : [];
  });
}

function supplyHealthLines(
  ctx: RecordContext,
  collected: Pick<ReturnType<typeof collectTaskRows>, "saturatedHeld" | "heldIdByVersion" | "heldFamilies">,
): string[] {
  const { events, reports, reference, pool, pairsOf } = ctx;
  const { saturatedHeld, heldIdByVersion, heldFamilies } = collected;
  const refReports = reference === null ? reports : reports.filter(({ data }) => data.old === reference);
  const saturation = firstComparisonSaturation(
    events,
    refReports.map((report) => ({ pairs: pairsOf(report) })),
    pool.bests,
  );
  const byWriter = [...saturation.byWriter]
    .filter(([writer, { total }]) => writer !== OPENING && total > 0)
    .map(([writer, { saturated, total, meanHeadroom, headroomCount }]) => {
      const headroomText =
        meanHeadroom === null
          ? ""
          : ` (mean headroom ${measured(meanHeadroom)} across ${String(headroomCount)}/${String(total)})`;
      return `${writer} had ${String(saturated)}/${String(total)} saturated${headroomText}`;
    });
  const highVariance = highVarianceHeldTasks(reports, reference, pool.outcomes, heldIdByVersion);
  const conc = familyConcentration(heldFamilies);
  return [
    ...(byWriter.length > 0 ? [`Saturated on first reference comparison: ${byWriter.join(", ")}.`] : []),
    ...(saturatedHeld.length > 0
      ? [
          `Saturated held tasks ready to retire (${String(saturatedHeld.length)}): ${saturatedHeld.join(", ")}.`,
        ]
      : []),
    ...(highVariance.length > 0
      ? [
          `High-variance held tasks ready to retire (wide reference replicate spread) (${String(highVariance.length)}): ${highVariance.join(", ")}.`,
        ]
      : []),
    ...(conc.concentrated && conc.topFamily !== null
      ? [
          `Held-pool family concentration: ${conc.topFamily} holds ${String(conc.top)}/${String(conc.total)} held tasks across ${String(conc.distinct)} ${conc.distinct === 1 ? "family" : "families"}.`,
        ]
      : []),
  ];
}

function collectTaskRows(
  ctx: RecordContext,
  tasks: readonly Pick<Task, "taskId" | "family">[],
  compared: ReadonlySet<string> | null,
) {
  const { proposals, states, pool, answered, calibrated } = ctx;
  const lines = new Map<string, string[]>();
  const [listed, metricRows, saturatedHeld, heldFamilies]: [string[], JsonObject[], string[], string[]] = [
    [],
    [],
    [],
    [],
  ];
  const heldIdByVersion = new Map<string, string>();
  const frontier = new Set(pool.frontier);
  for (const task of tasks) {
    const version = proposals.get(task.taskId)?.version ?? "";
    const state = states.get(version);
    const inFrontier = state === "held" && frontier.has(version);
    if (inFrontier || (frontier.size === 0 && state === "held")) heldFamilies.push(task.family);
    if (inFrontier) heldIdByVersion.set(version, task.taskId);
    if (shouldSkipTask(state, task.taskId, version, calibrated, compared)) continue;
    const row = formatTaskEntry(ctx, task, version);
    if (inFrontier && row.block === "reference-all" && answered.get(version)?.saturated === true) {
      saturatedHeld.push(task.taskId);
    }
    if (row.block !== "practice") listed.push(version);
    lines.set(row.heading, [...(lines.get(row.heading) ?? []), row.line]);
    metricRows.push(row.metric);
  }
  return { lines, listed, metricRows, saturatedHeld, heldIdByVersion, heldFamilies };
}

export interface HistoryView {
  readonly latestComparison: string | null;
  readonly reviews: string | null;
  readonly metrics: {
    readonly activeFrontier: number;
    readonly turnBudget: number | null;
    readonly summary: string | null;
    readonly tasks: readonly JsonObject[];
  };
  readonly groups: readonly { readonly heading: string; readonly lines: readonly string[] }[];
  readonly promoted: string | null;
  readonly refused: readonly string[];
}

export function taskHistory(
  events: readonly LogEvent[],
  tasks: readonly Pick<Task, "taskId" | "family">[],
  after?: number,
  wakeAfter?: number,
): HistoryView & { readonly wake?: HistoryView } {
  const [states, pool, allProposals] = [taskStates(events), poolOf(events), proposalsOf(events)];
  const proposals = new Map(
    allProposals.flatMap((proposal) => {
      const id = proposal.task?.taskId ?? proposal.taskId;
      return id === null ? [] : [[id, proposal] as const];
    }),
  );
  const pairsCache = new Map<string, Paired[]>();
  const pairsOf = (report: ComparisonReport): Paired[] => {
    const cached = pairsCache.get(report.session);
    if (cached !== undefined) return cached;
    const computed = pairsReported(events, report);
    pairsCache.set(report.session, computed);
    return computed;
  };
  const [reference, starter, solves, verdicts] = [
    referenceOf(events),
    starterIn(events),
    solvesIn(events),
    verdictsOf(events),
  ];
  const ran = ranUnder(events, solves);
  const [allReports, currentReports] = [lastReports(events, "all"), lastReports(events)];
  const answered = referenceAnswers({ reference, solves, verdicts }, allReports, pairsOf, pool.bests);
  const setting = events.findLast(({ kind }) => kind === "campaign.setting")?.data.modelTurns;
  const budget = isNumber(setting) ? setting : undefined;
  const since = events.findLastIndex(({ kind }) => isReferenceChange(kind));
  const ctx: RecordContext = {
    events,
    proposals,
    states,
    pool,
    reference,
    reports: currentReports,
    pairsOf,
    answered,
    faulted: faultedOf(events),
    flagged: flaggedOf(ran, reference ?? starter),
    referenceTraces: referenceTracesOf(events, reference, starter, ran, verdicts),
    calibrated: new Set(
      ran.flatMap(({ under, start }) =>
        under.side === "calibrate" && isString(start.task) ? [start.task] : [],
      ),
    ),
    budget,
  };
  const full = after === undefined ? collectTaskRows(ctx, tasks, null) : null;
  const project = (cut?: number): HistoryView => {
    const collected =
      cut === undefined && full !== null
        ? full
        : collectTaskRows(ctx, tasks, comparedVersions(currentReports, cut));
    const latestComparison = outcomeSummary(ctx, cut);
    const health =
      cut === undefined || latestComparison !== null ? supplyHealthLines(ctx, full ?? collected) : [];
    const reviews =
      [
        cut === undefined
          ? reviewInventoryLine(events)
          : latestComparison === null
            ? null
            : reviewInventoryLine(events, true),
        ...health,
      ]
        .filter(isString)
        .join("\n") || null;
    return {
      latestComparison,
      reviews,
      metrics: {
        activeFrontier: pool.frontier.length,
        turnBudget: budget ?? null,
        summary: latestComparison,
        tasks: collected.metricRows,
      },
      groups: Object.values(BLOCKS).flatMap((heading): { heading: string; lines: string[] }[] => {
        const held = collected.lines.get(heading) ?? [];
        return held.length === 0 ? [] : [{ heading, lines: held }];
      }),
      promoted: cut === undefined || since > cut ? promotedLine(events, since, collected.listed) : null,
      refused: cut === undefined ? refusedLines(events, since, allProposals) : [],
    };
  };
  const main = project(after);
  return wakeAfter === undefined ? main : { ...main, wake: project(wakeAfter) };
}
