import { formatTally } from "#skills/main/print.ts";
import { summed } from "#skills/main/stats.ts";
import { epochsOf as epochsRead, starterReads, type TaskCohort } from "#src/campaign/climb.ts";
import { validTotals } from "#src/campaign/comparison.ts";
import { short } from "#src/campaign/move.ts";
import {
  decidedBy,
  differenceOf,
  expectedVotes,
  isSignificant,
  needsTieBreak,
  objectiveScoreDelta,
  pointsOf,
  scoresIn,
  type StepTest,
  testOf,
  TIE_TOLERANCE,
  validTied,
} from "#src/kernel/compare.ts";
import { eventsOf, type LogEvent } from "#src/kernel/log.ts";
import { billedBetween } from "#src/kernel/meter.ts";
import { minSignificantTallies } from "#src/kernel/size.ts";
import type { Call, TraceRole } from "#src/kernel/trace.ts";
import { HOUR_MS } from "#src/meta/clock.ts";
import { asRecord, isNumber, isString, type JsonObject, type JsonValue } from "#src/meta/json-shape.ts";
import { countBy, median } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import {
  count,
  emit,
  emitIf,
  EXAM_END,
  fired,
  items,
  measured,
  practiceOf,
  share,
  strings,
  tally,
  tallyOf,
  text,
} from "./folds.ts";
import type { Compared, Index, Trigger } from "./folds.ts";

const MOST_TASKS = 4096;
const UNITS = ["turns", "prompts", "cpu", "seconds"] as const;
const WALL_DENIED_RE = /\b(?:Operation not permitted|EPERM|Read-only file system)\b/u;
const BARE = 0.5;
const SHARED_PATH =
  /(?:^|[\s"'=:;(|&>])(\/(?:private\/)?(?:var\/)?tmp\/(?!ana-built-bash\/)[^\s"'\\;)|&<>*]+)/gu;
const MOST_PATHS = 6;

const largestOf = (scores: readonly number[], sign: 1 | -1) =>
  scores.filter((one) => Math.sign(one) === sign).toSorted((a, b) => Math.abs(b) - Math.abs(a));

export function spareOf(scores: readonly number[], level: number, method: StepTest = "wilcoxon"): number {
  const wins = largestOf(scores, 1);
  const rest = scores.filter((one) => one <= 0);
  const lost = wins.findIndex((_, i) => !isSignificant([...rest, ...wins.slice(i + 1)], level, method));
  return lost === -1 ? wins.length : lost;
}

export function shortOf(
  scores: readonly number[],
  level: number,
  method: StepTest = "wilcoxon",
): number | null {
  const losses = largestOf(scores, -1);
  const rest = scores.filter((one) => one >= 0);
  for (let turned = 0; turned <= losses.length; turned += 1) {
    if (isSignificant([...rest, ...losses.map((one, i) => (i < turned ? -one : one))], level, method)) {
      return turned;
    }
  }
  return null;
}

export function equalNeed(losses: number, level: number): number | null {
  for (let tasks = losses + 8; tasks <= MOST_TASKS; tasks *= 2) {
    const found = minSignificantTallies(tasks, level).find((r) => r.losses === losses);
    if (found !== undefined) {
      return found.wins;
    }
  }
  return null;
}

export const equalMost = (countUntied: number, level: number) =>
  minSignificantTallies(countUntied, level).at(-1) ?? null;

export function sharedPaths({ args }: Call): string[] {
  const raw = JSON.stringify(args);
  return raw.includes("tmp/") ? [...raw.matchAll(SHARED_PATH)].map(([, path = ""]) => path) : [];
}

export function sharedPathSide(log: Index, id: string): string {
  const s = log.solveById.get(id);
  if (s?.role == null) return "unknown";
  if (s.role === "practice") return s.role;
  const side = s.role === "old" ? "reference" : s.role === "both" ? "control" : s.role;
  return [s.comparison, side, short(s.harness)].filter(Boolean).join(" ");
}

export const formatPValue = (p: number): string => (p < 0.001 ? p.toExponential(1) : p.toFixed(3));

export function formatTestSummary(tested: JsonValue | undefined, method: StepTest = "wilcoxon"): string {
  const record = asRecord(tested);
  const step = tallyOf(tested, method);
  if (record === null || step === null) {
    return "not scored";
  }
  const fmt = (r: typeof step) => `${formatTally(r)} p ${formatPValue(r.p)}`;
  const billed = fmt({
    wins: count(record.wins),
    losses: count(record.losses),
    ties: count(record.ties),
    p: count(record.p),
  });
  return fmt(step) === billed ? billed : `${billed}, without the bill ${fmt(step)}`;
}

export function testedOf(report: JsonObject): { differences: number[]; of: (string | undefined)[] } {
  const pooled = asRecord(report.scored)?.falseRate !== undefined;
  const tested: { differences: number[]; of: (string | undefined)[] } = { differences: [], of: [] };
  for (const set of (pooled ? [report.frontier, report.retained] : [report.frontier]).map(asRecord)) {
    const diffs = Array.isArray(set?.differences) ? set.differences.filter(isNumber) : [];
    const named =
      Array.isArray(set?.of) && set.of.every(isString) && set.of.length === diffs.length ? set.of : [];
    tested.differences.push(...diffs);
    tested.of.push(...diffs.map((_, i) => named[i]));
  }
  return tested;
}

export function judgeDecisions({ last, pairs }: Pick<Compared, "last" | "pairs">) {
  const tested = new Set(testedOf(last).of);
  const tasks = asRecord(last.frontier) === null ? pairs() : pairs().filter((p) => tested.has(p.task));
  const balloted = tasks.filter(
    (p) =>
      p.judged !== undefined &&
      (p.judged.weights.tieBreak === true ? needsTieBreak(p) : validTied(p)) &&
      p.judged.votes.length === expectedVotes(p),
  );
  return {
    judged: tasks.filter((p) => decidedBy(p) === "judge").length,
    total: tasks.length,
    balloted: balloted.length,
    tied: balloted.filter((p) => decidedBy(p) === null).length,
  };
}

export function joinedTest(reports: readonly JsonObject[]): number[] {
  const sums = new Map<string, number>();
  const unnamed: number[] = [];
  for (const report of reports) {
    const { differences, of } = testedOf(report);
    for (const [i, d] of differences.entries()) {
      const task = of[i];
      if (task === undefined) {
        unnamed.push(d);
      } else {
        sums.set(task, (sums.get(task) ?? 0) + d);
      }
    }
  }
  return [...sums.values(), ...unnamed];
}

export function validOf(side: JsonValue | undefined) {
  return validTotals(items(side).map(count));
}

export const formatValidityRate = (value: number | null): string =>
  value === null ? "unmeasured" : `${(value * 100).toFixed(0)}%`;

export function epochsOf(events: readonly LogEvent[]): { at: number; until: number; data: JsonObject }[] {
  const promoted = eventsOf(events, "harness.promoted");
  return promoted.map(({ index, event }, pos) => ({
    at: index,
    until: promoted[pos + 1]?.index ?? events.length,
    data: event.data,
  }));
}

export function pinnedRule(log: Index): string[] {
  const terms = asRecord(log.of("campaign.opened").at(-1)?.terms);
  return ["level", "trigger"].flatMap((k) => (isString(terms?.[k]) ? [`${k} ${text(terms[k])}`] : []));
}

export function untied(tested: JsonValue | undefined): string {
  const step = tallyOf(tested);
  return step === null ? "-" : share(step.wins + step.losses, step.wins + step.losses + step.ties);
}

export function spentTo(log: Index, from: number, to: number): string {
  const { events } = log;
  const [start, end] = [
    Date.parse(events[from]?.at ?? ""),
    Date.parse(events[Math.max(from, to - 1)]?.at ?? ""),
  ];
  const hours = Number.isNaN(start) || Number.isNaN(end) ? 0 : (end - start) / HOUR_MS;
  return `${hours.toFixed(1)} h and $${billedBetween(events, from, to).toFixed(0)}`;
}

function formatSupporting(log: Index, { session, last, test }: Compared): string {
  const noise =
    asRecord(last.noise) === null
      ? ""
      : `, against the reference's own ${untied(last.noise)} (${formatTestSummary(last.noise, test)})`;
  const budgets = items(last.budgets).flatMap((b) => {
    const r = asRecord(b);
    const u = UNITS.find((each) => isNumber(r?.[each]));
    return r === null || u === undefined ? [] : [`${u} ${String(count(r[u]))} ${formatTestSummary(r, test)}`];
  });
  const solves = log.solves.filter((s) => s.comparison === session && measured(s));
  const loads = solves.flatMap(({ load }) => (load === null ? [] : [load]));
  const cores = solves.find((s) => s.cores !== null)?.cores ?? null;
  const load =
    loads.length === 0
      ? ""
      : `; load median ${(median(loads) ?? 0).toFixed(1)}${cores === null ? "" : ` on ${String(cores)} cores`}`;
  return `${session} ${formatTestSummary(last.scored, test)} at level ${String(count(last.level))}, untied ${untied(last.scored)}${noise}${budgets.length > 0 ? `; by budget ${budgets.join(", ")}` : ""}${load}`;
}

function restTriggers(
  log: Index,
  { at, until, data }: ReturnType<typeof epochsOf>[number],
  since: number,
  rule: string,
): Trigger[] {
  const harness = text(data.harness);
  const byTable = eventsOf(log.events, "campaign.move").some(
    ({ index, event: { data: m } }) =>
      index > since && index < until && m.move === "promote" && m.harness === harness,
  );
  const despite = items(asRecord(data.despite)?.faults ?? data.despite).length;
  const rests = items(data.rests).flatMap((r) => {
    const found = log.compared.find((c) => c.session === text(asRecord(r)?.comparison));
    return found === undefined ? [] : [found];
  });
  const joined = joinedTest(rests.map(({ last }) => last));
  const [wins, losses] = [joined.filter((o) => o > 0).length, joined.filter((o) => o < 0).length];
  const joinedMethod: StepTest =
    rests.length > 0 && rests.every(({ test }) => test === "sign") ? "sign" : "wilcoxon";
  const together =
    rests.length < 2 || joined.length === 0
      ? ""
      : `; joined ${String(wins)}-${String(losses)}-${String(joined.length - wins - losses)} p ${formatPValue(testOf(joined, joinedMethod).p)}`;
  const bare = rests.flatMap(({ session, last }) => {
    const [old, fresh] = [validOf(asRecord(last.valid)?.old), validOf(asRecord(last.valid)?.fresh)];
    return old.tasks > 0 && old.none / old.tasks > BARE
      ? [
          `${session}: the reference answered none of its solves on ${share(old.none, old.tasks)} tasks (${formatValidityRate(old.share)} of solves valid), the new harness ${formatValidityRate(fresh.share)}`,
        ]
      : [];
  });
  return [
    fired(
      "PROMOTED",
      `${short(harness)} from ${short(text(data.from))} at event ${String(at)}, ${spentTo(log, 0, at)} after the opening, ${byTable ? "by the table" : "by the operator"}${despite > 0 ? ` despite ${plural(despite, "fault")}` : ""}; ${rule}; rests on ${rests.map((c) => formatSupporting(log, c)).join("; ") || "no comparison on record"}${together}`,
    ),
    ...emitIf(bare.length > 0, "STARTER BARE", bare.join("; ")),
  ];
}

function afterTrigger(
  log: Index,
  { at, until, data }: ReturnType<typeof epochsOf>[number],
  starter: string,
  drawn: ReadonlyMap<string, number>,
): Trigger {
  const promoted = text(data.harness);
  const within = (i: number) => i > at && i < until;
  const ended = new Set(log.of(EXAM_END).map((e) => text(e.session)));
  const exams = eventsOf(log.events, ["exam.started", EXAM_END]).flatMap(
    ({ index, event: { kind, data: e } }) =>
      within(index)
        ? kind === EXAM_END
          ? [`${text(e.session)} held ${String(items(e.held).length)}`]
          : ended.has(text(e.session))
            ? []
            : [`${text(e.session)} started, not finished`]
        : [],
  );
  const proposed = new Set(
    eventsOf(log.events, "task.proposed").flatMap(({ index, event }) =>
      within(index) ? [text(event.data.version)] : [],
    ),
  );
  const byAge = (last: JsonObject, method: StepTest) => {
    const ages = ["frontier", "retained"].flatMap((part) => {
      const r = asRecord(last[part]);
      const [tasks, scores] = [items(r?.of), scoresIn(r)];
      return tasks.length === scores.length
        ? tasks.map((t, i) => ({ newer: (drawn.get(text(t)) ?? 0) > at, score: -(scores[i] ?? 0) }))
        : [];
    });
    const fmt = (newer: boolean) => {
      const s = ages.filter((a) => a.newer === newer).map(({ score }) => score);
      const step = tallyOf({ unbilled: s }, method);
      return step === null || s.length === 0 ? "none" : `${formatTally(step)} p ${formatPValue(step.p)}`;
    };
    return `; for the reference on tasks first drawn after the promotion ${fmt(true)}, before it ${fmt(false)}`;
  };
  const read = ({ session, last, test }: Compared) => {
    const old = validOf(asRecord(last.valid)?.old);
    return last.fresh === starter && last.old === promoted
      ? `control ${session}: the promoted harness valid on ${formatValidityRate(old.share)} of its solves of ${plural(old.tasks, "task")}, ${formatTestSummary(last.scored, test)}${byAge(last, test)}`
      : `${session} ${short(text(last.fresh))} against ${last.old === promoted ? "the promoted harness" : short(text(last.old))} ${formatTestSummary(last.scored, test)}, ${text(last.reading)}, valid ${formatValidityRate(validOf(asRecord(last.valid)?.fresh).share)} against ${formatValidityRate(old.share)}`;
  };
  const reported = new Set(log.of("comparison.reported").map((r) => text(r.session)));
  const running = eventsOf(log.events, "comparison.started").flatMap(({ index, event: { data: s } }) =>
    within(index) && !reported.has(text(s.session)) ? [`${text(s.session)} started, not reported`] : [],
  );
  const builds = log.builds
    .filter((b) => within(b.from) || b.calls.some((c) => within(c.index)))
    .map((b) => {
      const practised = new Set(practiceOf(log, b).map((s) => s.version));
      return `${b.session} from ${b.parent === promoted ? "the promoted harness" : short(b.parent)}, practising ${String(practised.size)} (${String([...practised].filter((v) => proposed.has(v)).length)} written since the promotion)`;
    });
  const settings = eventsOf(log.events, "campaign.setting").flatMap(({ index, event: { data: s } }) =>
    within(index) ? [`model turns ${String(count(s.modelTurns))}`] : [],
  );
  return fired(
    "AFTER THE PROMOTION",
    `${short(promoted)}, ${spentTo(log, at, until)} since: ${[
      ...(settings.length > 0 ? [`settings: ${settings.join(", ")}`] : []),
      `Examiner sessions: ${exams.join(", ") || "none"}`,
      ...log.compared.filter((c) => within(c.at)).map(read),
      ...running,
      `Builder sessions: ${builds.join("; ") || "none"}`,
    ].join("; ")}`,
  );
}

function sharedTmpTrigger(log: Index): Trigger[] {
  const hits: { call: Call; paths: string[] }[] = [];
  for (const e of log.traces) {
    if (e.part !== "call" || e.isError || WALL_DENIED_RE.test(e.text)) {
      continue;
    }
    const paths = sharedPaths(e);
    if (paths.length > 0) {
      hits.push({ call: e, paths });
    }
  }
  if (hits.length === 0) {
    return [];
  }
  const of = (role: TraceRole) => hits.filter(({ call }) => call.seat === role).map(({ call }) => call);
  const touched = [...new Set(of("solve").map(({ id }) => id))];
  const bySide = countBy(touched, (id) => sharedPathSide(log, id));
  const namers = new Map<string, Set<string>>();
  for (const { call, paths } of hits) {
    for (const p of paths) {
      namers.set(p, (namers.get(p) ?? new Set()).add(call.id));
    }
  }
  const crossing = [...namers]
    .filter(([, b]) => b.size > 1)
    .toSorted(([, a], [, b]) => b.size - a.size)
    .slice(0, MOST_PATHS)
    .map(([p, b]) => `${p} by ${String(b.size)}`);
  const programs = [...namers].flatMap(([p, b]) =>
    p.includes("/bin/") ? [`${p} by ${[...b].toSorted().join(" ")}`] : [],
  );
  const sessions = (role: TraceRole) => tally(countBy(of(role), ({ id }) => id || "unknown"));
  const lines = [
    ...(touched.length > 0 ? [`${plural(touched.length, "solve")} by side: ${tally(bySide)}`] : []),
    ...(of("build").length > 0 ? [`Builder calls: ${sessions("build")}`] : []),
    ...(of("exam").length > 0 ? [`Examiner calls: ${sessions("exam")}`] : []),
    ...(programs.length > 0 ? [`programs under it: ${programs.join(", ")}`] : []),
    ...(crossing.length > 0 ? [`named by more than one solve or session: ${crossing.join(", ")}`] : []),
  ];
  return emitIf(lines.length > 0, "SHARED TEMPORARY FOLDER", lines.join("; "));
}

export function promotionTriggers(log: Index): Trigger[] {
  const starter = log.compared.map(({ last }) => last.starter).find(isString) ?? "";
  const epochs = epochsOf(log.events);
  const pinned = pinnedRule(log);
  const rule =
    pinned.length > 0
      ? `opened with ${pinned.join(", ")}`
      : "opened with no level in its terms (the tree's default)";
  const drawn = new Map<string, number>();
  if (epochs.length > 0) {
    for (const { index, event } of eventsOf(log.events, "comparison.started")) {
      for (const task of strings(event.data.tasks)) {
        if (!drawn.has(task)) drawn.set(task, index);
      }
    }
  }
  const readEpochs = epochsRead(log.events);
  const unconfirmed = readEpochs.flatMap(({ nth, reference, to, starter_tally: against, confirmed }) =>
    confirmed === false
      ? [
          `${short(reference)} in epoch ${String(nth)}, ${to === null ? "open" : "closed"}: ${against === null ? "no starter comparison reported" : `against the starter ${formatTally(against)} without the bill, no step`}`,
        ]
      : [],
  );
  const reads = starterReads(log.events);
  const sumCohort = (c: TaskCohort) => summed(reads.map(({ cohorts }) => cohorts[c].whole));
  const afterSum = reads.length >= 2 ? sumCohort("post-promotion") : null;
  const carriers = log.compared.flatMap(({ session, test, last }) => {
    const unbilled = scoresIn(last.scored);
    if (text(last.reading) !== "step" || unbilled.length === 0) {
      return [];
    }
    const spare = spareOf(unbilled, count(last.level), test);
    const ret = testOf(scoresIn(last.retained), test);
    const won = Object.values(asRecord(last.families) ?? {})
      .map((f) => asRecord(asRecord(f)?.frontier))
      .filter((h) => count(h?.wins) + count(h?.losses) + count(h?.ties) > 0)
      .map((h) => count(h?.wins));
    return [
      `${session} won ${share(unbilled.filter((o) => o > 0).length, unbilled.filter((o) => o !== 0).length)} untied, ${spare === 0 ? "none" : String(spare)} to spare${ret.losses > ret.wins ? `, its retained tasks ${formatTally(ret)}` : ""}${won.length > 1 && won.filter((w) => w > 0).length === 1 ? `, every win in one of its ${String(won.length)} families` : ""}`,
    ];
  });
  const margins = log.compared.flatMap((report) => {
    if (report.last.reading !== "step") {
      return [];
    }
    const unequal = report.pairs().filter((p) => differenceOf(p) !== 0 && pointsOf(p).validity === 0);
    if (unequal.length === 0) {
      return [];
    }
    const own = (side: "old" | "fresh") =>
      new Map(
        report
          .pairs(side)
          .filter((p) => pointsOf(p).validity === 0)
          .map((p) => [p.task, Math.abs(differenceOf(p))]),
      );
    const [ref, cand] = [own("old"), own("fresh")];
    if (ref.size === 0) {
      return [];
    }
    const wins = unequal.filter((p) => differenceOf(p) > 0);
    if (wins.length === 0) {
      return [];
    }
    const inside = wins.filter(
      (p) => differenceOf(p) <= Math.max(ref.get(p.task) ?? -1, cand.get(p.task) ?? -1),
    );
    if (inside.length * 2 < wins.length) {
      return [];
    }
    const steady = inside.filter(
      ({ task, objective: r }) =>
        cand.get(task) === 0 &&
        r?.fresh.every((a) => r.old.every((b) => objectiveScoreDelta(r, a, b) > -TIE_TOLERANCE)) === true,
    ).length;
    return [
      `${report.session} won ${share(inside.length, wins.length)} by no more than the wider of the two sides' own differences on the same task where validity tied${steady === 0 ? "" : `, ${String(steady)} of them where the new side repeated itself and lost no pairing`}`,
    ];
  });
  return [
    ...epochs.flatMap((epoch, pos) => [
      ...restTriggers(log, epoch, epochs[pos - 1]?.at ?? -1, rule),
      afterTrigger(log, epoch, starter, drawn),
    ]),
    ...emit([
      [
        unconfirmed.length > 0,
        "PROMOTION UNCONFIRMED",
        `${share(unconfirmed.length, readEpochs.filter(({ confirmed }) => confirmed !== null).length)} promotions: ${unconfirmed.join("; ")}`,
      ],
      [
        afterSum !== null && afterSum.losses > afterSum.wins,
        "CHAIN AGAINST THE STARTER",
        afterSum === null
          ? ""
          : `the reference's wins, losses and ties against the starter on tasks written after its promotion, oldest read first: ${reads.map(({ session, cohorts }) => `${session} ${formatTally(cohorts["post-promotion"].whole)}`).join(", ")}; summed ${formatTally(afterSum)}, on prior unseen tasks ${formatTally(sumCohort("prior-unseen"))}, on selection tasks ${formatTally(sumCohort("selection"))}; on post-promotion tasks alone, ${share(reads.filter((r) => r.after === "gain").length, reads.length)} gain and ${String(reads.filter((r) => r.after === "regression").length)} regression`,
      ],
      [carriers.length > 0, "STEP CARRIERS", carriers.join("; ")],
      [margins.length > 0, "MARGINS INSIDE THE NOISE", margins.join("; ")],
    ]),
    ...sharedTmpTrigger(log),
  ];
}
