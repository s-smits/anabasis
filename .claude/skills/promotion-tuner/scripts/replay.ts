#!/usr/bin/env bun
import { type CommandArgs, runCommand, SKILL_REPO } from "#skills/main/cli.ts";
import { campaignLogs, type Found, rehearsed, type Span, spansOf, unionMs } from "#skills/main/logs.ts";
import { falseSteps } from "#skills/main/stats.ts";
import { startOf } from "#src/campaign/comparison.ts";
import { short } from "#src/campaign/admission.ts";
import { judgeIn, type Paired, type StepTest, stepTestIn, wholePoints } from "#src/kernel/compare.ts";
import { eventsOf, type LogEvent } from "#src/kernel/log.ts";
import type { ComparisonReport } from "#src/kernel/reports.ts";
import { ownersOf } from "#src/kernel/trace.ts";
import { DAY_MS, HOUR_MS, median } from "#src/meta/text.ts";
import {
  asNumbers,
  asRecord,
  asStrings,
  isNumber,
  isString,
  type JsonValue,
  numberOf,
} from "#src/meta/json-shape.ts";
import { errorMessage } from "#src/meta/process.ts";
import { dollars } from "#tools/runs/summary.ts";
import {
  formatTally,
  FROM,
  loadTree,
  lost,
  type Measure,
  MEASURES,
  panelMain,
  type Points,
  type Tree,
  treeMechanism,
  won,
} from "./panel.ts";
import { readsStarter, selfTerms } from "./record.ts";

const USAGE = `usage:
  bun --env-file=.env.runs .claude/skills/promotion-tuner/scripts/replay.ts [--tree <worktree>]
    [--logs <dir>] [--name <campaign>]... [--since <date>] [--totals]
    [--try <knobs>|standard]... [--mechanism <file>]... [--against <worktree>]...
    [--from <tag or date>] [--record <file>] [--refresh] [--split <tag or date>] [--named]
  --from defaults to ${FROM}`;
const OPTIONS = {
  tree: "abs",
  logs: "abs",
  since: "text",
  name: "list",
  totals: "flag",
  try: "list",
  mechanism: "list",
  against: "list",
  from: "text",
  record: "abs",
  refresh: "flag",
  split: "text",
  named: "flag",
} as const;

interface Reading {
  readonly session: string;
  readonly key: string;
  readonly differences: readonly number[];
  readonly unbilled: readonly number[] | null;
  readonly level: number;
  readonly test: StepTest;
  readonly screened: boolean;
  readonly step: boolean;
  readonly starter: boolean;
  readonly noise: boolean;
  readonly wonBy: Readonly<Record<Measure, number>>;
  readonly aa: {
    readonly differences: readonly number[];
    readonly powered: boolean;
    readonly step: boolean;
  } | null;
}

interface Promotion {
  readonly key: string;
  readonly index: number;
}

export function emptyTotals() {
  const [hours, spent]: [number[], number[]] = [[], []];
  return {
    campaigns: 0,
    compared: 0,
    recorded: 0,
    rightful: 0,
    doubted: 0,
    added: 0,
    dropped: 0,
    unread: 0,
    readings: 0,
    weighted: 0,
    moved: 0,
    toStep: 0,
    fromStep: 0,
    byTest: 0,
    storedTasks: 0,
    controls: 0,
    powered: 0,
    aaSteps: 0,
    levels: new Set<number>(),
    releaseControls: 0,
    releasePowered: 0,
    releaseSteps: 0,
    releaseLevels: new Set<number>(),
    aaWon: 0,
    aaLost: 0,
    aaMoved: 0,
    wonBy: { validity: 0, objective: 0, bill: 0 },
    followed: 0,
    held: 0,
    cleared: 0,
    hours,
    dollars: spent,
  };
}
type Totals = ReturnType<typeof emptyTotals>;

const numbers = asNumbers;
const scoresOf = ({ validity, objective, bill }: Points) => ({
  scored: wholePoints(validity + objective + bill),
  unbilled: wholePoints(validity + objective),
});

function carriedBy(points: Points): Measure | null {
  const { scored, unbilled } = scoresOf(points);
  if (scored === 0) return null;
  if (Math.sign(unbilled) !== Math.sign(scored)) return "bill";
  return Math.sign(wholePoints(points.validity)) === Math.sign(scored) ? "validity" : "objective";
}

function scoredSet(
  tree: Tree,
  set: JsonValue | undefined,
  pairs: ReadonlyMap<string, Paired>,
  totals: Totals,
) {
  const record = asRecord(set);
  const stored = numbers(record?.differences);
  const tasks =
    Array.isArray(record?.of) && record.of.length === stored.length ? record.of : stored.map(() => null);
  const without = numbers(record?.unbilled);
  const unbilled = without.length === stored.length ? without : [];
  const points: Points[] = [];
  const matched: Paired[] = [];
  const scores = tasks.map((task, at) => {
    const pair = isString(task) ? pairs.get(task) : undefined;
    if (pair === undefined) {
      totals.storedTasks += 1;
      return { scored: stored[at] ?? 0, unbilled: unbilled[at] ?? null };
    }
    matched.push(pair);
    const one = tree.points(pair);
    points.push(one);
    return scoresOf(one);
  });
  return {
    stored,
    points,
    pairs: matched,
    differences: scores.map((one) => one.scored),
    unbilled: scores.every((one) => one.unbilled !== null)
      ? scores.flatMap((one) => one.unbilled ?? [])
      : null,
  };
}

function aaOf(
  tree: Tree,
  events: readonly LogEvent[],
  report: ComparisonReport,
  level: number,
  method: StepTest,
): Reading["aa"] {
  const terms = selfTerms(events, report);
  if (terms === null) return null;
  const tasks = asStrings(report.data.versions);
  const aaPairs = tree.pairsOf(events, tasks, terms.sides, terms.solves);
  const scores = aaPairs.map((pair) => scoresOf(tree.points(pair)));
  const [differences, unbilled] = [scores.map((o) => o.scored), scores.map((o) => o.unbilled)];
  const vetoed =
    method === "sign" && terms.sides.judge !== undefined && tree.hasMaterialRegression?.(aaPairs) === true;
  return {
    differences,
    powered: tree.isSignificant(differences.map(Math.abs), unbilled.map(Math.abs), level, method),
    step: !vetoed && tree.isSignificant(differences, unbilled, level, method),
  };
}

function readingsOf(tree: Tree, events: readonly LogEvent[], totals: Totals): Reading[] {
  return tree.lastReports(events).flatMap((report): Reading[] => {
    const { old, fresh, frontier, retained, noise, points, reading, level: recorded } = report.data;
    if (!Array.isArray(asRecord(frontier)?.differences) || !isString(old) || !isString(fresh)) return [];
    const pairs = new Map(tree.pairsReported(events, report).map((pair) => [pair.task, pair]));
    const sets = [scoredSet(tree, frontier, pairs, totals), scoredSet(tree, retained, pairs, totals)];
    const differences = sets.flatMap((set) => set.differences);
    const level = numberOf(recorded);
    const start = startOf(events, report.session);
    const method = stepTestIn(start);
    const screened = report.data.screened === true;
    const unbilled = sets.every((set) => set.unbilled !== null)
      ? sets.flatMap((set) => set.unbilled ?? [])
      : null;
    const scoredPairs = sets.flatMap((set) => set.pairs);
    const vetoed =
      method === "sign" &&
      start !== undefined &&
      judgeIn(start) !== undefined &&
      tree.hasMaterialRegression?.(scoredPairs) === true;
    const step = !vetoed && tree.isSignificant(differences, unbilled, level, method);
    const pts = asRecord(points);
    const weighted = isNumber(pts?.validity) && isNumber(pts?.objective);
    const aa = aaOf(tree, events, report, level, method);
    const starter = readsStarter(events, report);
    const noiseOnly = !starter && old === fresh;
    totals.readings += 1;
    totals.weighted += weighted ? 1 : 0;
    if (weighted) {
      totals.moved += differences.join(",") === sets.flatMap((set) => set.stored).join(",") ? 0 : 1;
      totals.aaMoved +=
        aa !== null && aa.differences.join(",") !== numbers(asRecord(noise)?.differences).join(",") ? 1 : 0;
    }
    if (!starter && !noiseOnly && step !== (reading === "step")) {
      totals.toStep += step ? 1 : 0;
      totals.fromStep += step ? 0 : 1;
      totals.byTest +=
        tree.isSignificant(
          sets.flatMap((set) => set.stored),
          null,
          level,
          method,
        ) === step
          ? 1
          : 0;
    }
    const wonBy = { validity: 0, objective: 0, bill: 0 };
    for (const one of sets.flatMap((set) => set.points)) {
      const by = scoresOf(one).scored > 0 ? carriedBy(one) : null;
      if (by !== null) wonBy[by] += 1;
    }
    return [
      {
        session: report.session,
        key: `${old}>${fresh}`,
        differences,
        unbilled,
        level,
        test: method,
        screened,
        step,
        starter,
        noise: noiseOnly,
        wonBy,
        aa,
      },
    ];
  });
}

const ownerOf = (data: LogEvent["data"], owners: ReadonlyMap<string, string>) =>
  isString(data.comparison)
    ? data.comparison
    : ((isString(data.solve) ? owners.get(data.solve) : undefined) ??
      (isString(data.reader) ? owners.get(data.reader) : undefined) ??
      (isString(data.session) ? data.session : undefined));

const unownedRefereePart = ({ kind, data }: LogEvent) =>
  !kind.startsWith("referee.")
    ? undefined
    : !isString(data.reader)
      ? "unattributed"
      : data.reader.startsWith("draft-")
        ? "examiner"
        : data.reader.startsWith("judge-")
          ? "comparisons"
          : "unattributed";

export function epochLines(tree: Tree, events: readonly LogEvent[], promotions: readonly number[]) {
  const all = spansOf(events);
  const ids = new Map<string, Span["part"]>(all.map(({ id, part }) => [id, part]));
  const owners = new Map<string, string>([
    ...[...ownersOf(events)].flatMap(([id, { by }]) => (by === undefined ? [] : [[id, by] as const])),
    ...eventsOf(events, "referee.draft").flatMap(({ event: { data } }) =>
      isString(data.reader) && isString(data.session) ? [[data.reader, data.session] as const] : [],
    ),
  ]);
  const eventParts = events.map((event) => {
    const owner = ownerOf(event.data, owners);
    return (owner === undefined ? undefined : ids.get(owner)) ?? unownedRefereePart(event) ?? "builder";
  });
  const hours = (ms: number) => (ms / HOUR_MS).toFixed(1);
  const block = ([from, to]: readonly [number, number], title: string) => {
    const [start, end] = [Date.parse(events[from]?.at ?? ""), Date.parse(events[to]?.at ?? "")];
    const cut = (part: string) =>
      all.flatMap(({ part: own, id, from: a, until: b }) =>
        own === part && Math.min(b, end) > Math.max(a, start)
          ? [{ id, from: Math.max(a, start), until: Math.min(b, end) }]
          : [],
      );
    const [examiner, comparisons, builder] = [cut("examiner"), cut("comparisons"), cut("builder")];
    const billed = (part: string) => {
      const own = events.slice(0, to + 1).filter((_, i) => eventParts[i] === part);
      const startAt = eventParts.slice(0, from).filter((p) => p === part).length;
      return tree.billedBetween(own, startAt, own.length);
    };
    const [exBill, cmpBill, bldBill, unattBill] = [
      billed("examiner"),
      billed("comparisons"),
      billed("builder"),
      billed("unattributed"),
    ];
    const total = tree.billedBetween(events, from, to + 1);
    const each = (spans: typeof examiner) =>
      spans.length === 0
        ? ""
        : ` (${spans.map(({ id, from: a, until: b }) => `${id} ${hours(b - a)}`).join(", ")})`;
    const [others, every] = [
      unionMs([...examiner, ...comparisons]),
      unionMs([...examiner, ...comparisons, ...builder]),
    ];
    return {
      lines: [
        `  ${title}: ${hours(end - start)} h, ${dollars(total)} billed`,
        `    Examiner ${String(examiner.length)} sessions, ${hours(unionMs(examiner))} h${each(examiner)}, ${dollars(exBill)}`,
        `    comparisons ${String(comparisons.length)}, ${hours(unionMs(comparisons))} h${each(comparisons)}, ${dollars(cmpBill)}`,
        `    Builder alone ${hours(every - others)} h, ${dollars(bldBill)}; neither ${hours(end - start - every)} h${unattBill > 0 ? `; unattributed referee ${dollars(unattBill)}` : ""}`,
      ],
      hours: (end - start) / HOUR_MS,
      dollars: total,
    };
  };
  const starts = [0, ...promotions];
  const promoted = promotions.map((to, nth) =>
    block([starts[nth] ?? 0, to], `epoch ${String(nth + 1)} to its promotion`),
  );
  const last = starts.at(-1) ?? 0;
  const open =
    last < events.length - 1
      ? [
          block(
            [last, events.length - 1],
            promotions.length === 0 ? "since the opening" : "since the last promotion",
          ),
        ]
      : [];
  return {
    lines: [...promoted, ...open].flatMap(({ lines }) => lines),
    promoted: promoted.map(({ hours: h, dollars: d }) => ({ hours: h, dollars: d })),
  };
}

const toldReading = (tree: Tree, reading: Reading) => {
  const flags = [...(reading.test === "sign" ? ["sign"] : []), ...(reading.screened ? ["screened"] : [])];
  const note = flags.length === 0 ? "" : ` [${flags.join(", ")}]`;
  return `${reading.session}${note} ${formatTally(reading.differences)} p ${tree.testP(reading.differences, reading.test).toFixed(4)}; without the bill ${reading.unbilled === null ? "unread" : `${formatTally(reading.unbilled)} p ${tree.testP(reading.unbilled, reading.test).toFixed(4)}`}`;
};
const aaLine = (reading: Reading) =>
  reading.aa === null
    ? "A/A unread"
    : `A/A ${formatTally(reading.aa.differences)}${reading.aa.step ? " STEP" : ""}`;

function pairLines(
  tree: Tree,
  readings: readonly Reading[],
  promotions: readonly Promotion[],
  totals: Totals,
) {
  const pairs = Map.groupBy(
    readings.filter(({ starter, noise }) => !starter && !noise),
    ({ key }) => key,
  );
  const lines: string[] = [];
  for (const [key, list] of pairs) {
    const recorded = promotions.some((one) => one.key === key);
    const at = list.findIndex((one) => one.step);
    for (const [idx, r] of list.entries()) {
      const next = list[idx + 1]?.differences;
      if (!r.step || next === undefined) continue;
      totals.followed += 1;
      totals.held += won(next) >= lost(next) ? 1 : 0;
      totals.cleared += list[idx + 1]?.step === true ? 1 : 0;
    }
    const [old = "", fresh = ""] = key.split(">");
    lines.push(`  ${short(old)} > ${short(fresh)}${recorded ? ", promoted on record" : ""}`);
    const rests = at === -1 ? undefined : list[at];
    if (rests !== undefined) {
      const later = list.slice(at + 1);
      const against = later.filter(({ differences }) => lost(differences) > won(differences));
      const doubts = [
        ...(rests.aa?.step === true ? ["its A/A read a step"] : []),
        ...(against.length > 0 ? [`${String(against.length)} later reading lost more than it won`] : []),
      ];
      for (const m of MEASURES) totals.wonBy[m] += rests.wonBy[m];
      if (!recorded) totals.added += 1;
      else if (doubts.length === 0) totals.rightful += 1;
      else totals.doubted += 1;
      const verdict = doubts.length === 0 ? "rightful" : `in doubt: ${doubts.join("; ")}`;
      lines.push(
        `    ${toldReading(tree, rests)}: promotes; ${recorded ? verdict : "added by this score"}`,
        `    won by validity ${String(rests.wonBy.validity)}, by the objective ${String(rests.wonBy.objective)}, by the bill alone ${String(rests.wonBy.bill)}; ${aaLine(rests)}`,
        `    later readings of the pair: ${later.length === 0 ? "none" : later.map((o) => toldReading(tree, o)).join(", ")}`,
      );
      continue;
    }
    if (recorded) totals.dropped += 1;
    for (const one of list) {
      lines.push(
        `    ${toldReading(tree, one)}: reads no step by the tree's rule at ${String(one.level)}; ${aaLine(one)}`,
      );
    }
    lines.push(`    ${recorded ? "NOT PROMOTED by this score" : "no promotion"}`);
  }
  for (const promotion of promotions) {
    if (pairs.has(promotion.key)) continue;
    totals.unread += 1;
    const [old = "", fresh = ""] = promotion.key.split(">");
    lines.push(
      `  ${short(old)} > ${short(fresh)}, promoted on record with no reading of the pair that holds a frontier`,
    );
  }
  return lines;
}

export function campaignLines(tree: Tree, found: Found, totals: Totals): string[] {
  let events: LogEvent[];
  try {
    events = tree.read(found.path);
  } catch (error) {
    return [`${found.name}: not read, ${errorMessage(error)}`];
  }
  if (rehearsed(events)) return [];
  totals.campaigns += 1;
  const promotions = eventsOf(events, "harness.promoted").flatMap(
    ({ index, event: { data } }): Promotion[] =>
      isString(data.from) && isString(data.harness) ? [{ key: `${data.from}>${data.harness}`, index }] : [],
  );
  totals.recorded += promotions.length;
  const readings = readingsOf(tree, events, totals);
  totals.compared += readings.length > 0 ? 1 : 0;
  for (const { aa, level } of readings) {
    if (aa === null) continue;
    totals.controls += 1;
    totals.powered += aa.powered ? 1 : 0;
    totals.aaSteps += aa.step ? 1 : 0;
    if (aa.powered) totals.levels.add(level);
    totals.aaWon += won(aa.differences);
    totals.aaLost += lost(aa.differences);
  }
  for (const control of tree.releaseControls?.(events) ?? []) {
    totals.releaseControls += 1;
    if (!control.able) continue;
    totals.releasePowered += 1;
    totals.releaseSteps += control.step ? 1 : 0;
    totals.releaseLevels.add(control.level);
  }
  const time = epochLines(
    tree,
    events,
    promotions.map(({ index }) => index),
  );
  totals.hours.push(...time.promoted.map(({ hours }) => hours));
  totals.dollars.push(...time.promoted.map(({ dollars: spend }) => spend));
  return [
    `${found.name}: ${String(promotions.length)} promoted on record, ${String(readings.length)} readings`,
    ...pairLines(tree, readings, promotions, totals),
    ...time.lines,
  ];
}

function totalLines(tree: Tree, totals: Totals): string[] {
  const per = (values: readonly number[], unit: string) =>
    values.length === 0
      ? "none"
      : `median ${(median(values) ?? 0).toFixed(1)}${unit}, from ${Math.min(...values).toFixed(1)} to ${Math.max(...values).toFixed(1)}`;
  const weights = MEASURES.map((m) => String(Math.round(tree.weights[m] * 100))).join(",");
  const { validity, objective, bill } = totals.wonBy;
  return [
    `totals, tree ${tree.path} at ${tree.commit}, weights ${weights}, the recorded level`,
    `  campaigns ${String(totals.campaigns)}, with a reading ${String(totals.compared)}; promotions on record ${String(totals.recorded)}: rightful ${String(totals.rightful)}, in doubt ${String(totals.doubted)}, not promoted by this score ${String(totals.dropped)}, on readings with no frontier (before 12 October) ${String(totals.unread)}`,
    `  pairs this score promotes ${String(totals.rightful + totals.doubted + totals.added)} (added ${String(totals.added)})`,
    `  readings ${String(totals.readings)}; of the ${String(totals.weighted)} written under the weights, read otherwise than stored ${String(totals.moved)}, A/A ${String(totals.aaMoved)}; candidates read otherwise than recorded: to a step ${String(totals.toStep)}, from a step ${String(totals.fromStep)}, of which ${String(totals.byTest)} by this tree's test on the stored scores and the rest by its scores; tasks read from the stored difference for want of a pair ${String(totals.storedTasks)}`,
    `  A/A controls (reference-only replay) ${String(totals.controls)}, powered ${String(totals.powered)}, false steps ${falseSteps(totals.aaSteps, totals.powered, [...totals.levels])}; untied won ${String(totals.aaWon)} lost ${String(totals.aaLost)}`,
    tree.releaseControls === undefined
      ? "  A/A controls (release fold) unavailable on this tree"
      : `  A/A controls (release fold) ${String(totals.releaseControls)}, powered ${String(totals.releasePowered)}, false steps ${falseSteps(totals.releaseSteps, totals.releasePowered, [...totals.releaseLevels])}`,
    `  tasks the promoting readings won: by validity ${String(validity)}, by the objective ${String(objective)}, by the bill alone ${String(bill)}`,
    `  steps followed by a reading of the same pair ${String(totals.followed)}, of which stepped again ${String(totals.cleared)} and won at least as many as lost ${String(totals.held)}`,
    `  per promotion: hours ${per(totals.hours, " h")}; dollars ${per(totals.dollars, "")}`,
  ];
}

async function main(args: CommandArgs): Promise<number> {
  const tree = await loadTree(args.value("tree") ?? SKILL_REPO);
  const panel = ["try", "mechanism", "against"].some((name) => args.list(name).length > 0);
  if (panel || args.flag("named") || args.value("split") !== null) {
    return panelMain(args, tree, treeMechanism(tree, "tree"));
  }
  const since = args.value("since") ?? new Date(Date.now() - 5 * DAY_MS).toISOString();
  const logs = await campaignLogs(args.value("logs"), args.list("name"), since);
  const totals = emptyTotals();
  for (const found of logs) {
    const lines = campaignLines(tree, found, totals);
    if (!args.flag("totals") && lines.length > 0) console.log(`${lines.join("\n")}\n`);
  }
  console.log(totalLines(tree, totals).join("\n"));
  return 0;
}

if (import.meta.main) await runCommand({ name: "replay", usage: USAGE, options: OPTIONS }, main);
