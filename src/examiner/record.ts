import { needsStarterCheck, starterIn, tasksByEpoch } from "../campaign/climb.ts";
import {
  decidedBy,
  isReferenceSaturated,
  needsTieBreak,
  type Paired,
  pairSwapStatus,
  remainingCodeHeadroom,
  scoresIn,
  spreadApart,
  TIE_TOLERANCE,
  unsolved,
} from "../kernel/compare.ts";
import { familySizes, OPENING, proposalsOf } from "../kernel/history.ts";
import { isReferenceChange, type LogEvent } from "../kernel/log.ts";
import {
  type ComparisonReport,
  familyConcentration,
  firstComparisonSaturation,
  lastReports,
  pairsReported,
  poolOf,
  referenceOf,
  releasedFamiliesOf,
} from "../kernel/reports.ts";
import { effectiveRulings, ranUnder, solvesIn, verdictsOf } from "../kernel/solves.ts";
import { taskStates } from "../kernel/task.ts";
import { formatScores, OBJECTIVE, objectiveOf, scoresOf, type Task } from "../kernel/verify.ts";
import { boundText } from "../meta/bounded-text.ts";
import {
  asNumber,
  asRecord,
  asString,
  isNumber,
  isString,
  type JsonObject,
  recordOf,
} from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { mean, median } from "../meta/tally.ts";
import { plural } from "../meta/text.ts";

interface Review {
  readonly source: "pair" | "finding" | "draft";
  readonly outcomes: readonly string[];
  readonly text: string;
}
interface TaskSolveStats {
  readonly turns: readonly number[];
  readonly measures: readonly number[];
  readonly itemMeans: Readonly<Record<string, number>>;
  readonly saturated: boolean;
  readonly spread: boolean;
}
export interface HistoryView {
  readonly latestComparison: string | null;
  readonly reviews: string | null;
  readonly metrics: {
    readonly activeFrontier: number;
    readonly turnBudget: number | null;
    readonly summary: string | null;
    readonly releasedFamilies: readonly string[];
    readonly tasks: readonly JsonObject[];
  };
  readonly groups: readonly { readonly heading: string; readonly lines: readonly string[] }[];
  readonly promoted: string | null;
  readonly refused: readonly string[];
}

const [PAIR, FINDING, DRAFT, HOLISTIC, UNK] = [
  "referee.pair",
  "referee.finding",
  "referee.draft",
  "holistic",
  "unknown",
] as const;
const REASON_BYTES = 600;
const SCORE_FAULT = /^score ([a-z][a-z0-9-]*) /u;
const EMPTY_ANSWERED: TaskSolveStats = {
  turns: [],
  measures: [],
  itemMeans: {},
  saturated: false,
  spread: false,
};
const BLOCKS = {
  "reference-none": "Failed every attempt (reference)",
  "reference-partial": "Passed some attempts (reference)",
  "reference-all": "Passed every attempt (reference)",
  new: "Not yet compared",
  "awaiting-review": "Awaiting human review",
  faulted: "Quarantined (check defect)",
  "earlier-reference": "Compared on earlier harnesses",
  practice: "Released for practice",
} as const;
const CARRIED = { validity: "on validity", code: "on code items", judge: "on judged criteria" } as const;
const WON = { reference: "reference", other: "candidate" } as const;
const INVENTORY = [
  [
    "pair",
    "pair",
    { disagreed: "swap-disagreed", "swap-skipped": "swap-skipped", "holistic-oppose": "holistic-opposed" },
  ],
  ["finding", "finding", { "check-defect": "check-defect", "solver-fail": "solver-fail" }],
  ["draft", "draft audit", {}],
] as const;

export const measured = (measure: number): string => String(Number(measure.toPrecision(6)));
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter(isString) : []);
const keep = (items: readonly (string | false | null | undefined)[]): string[] => items.filter(isString);
const fmt = (value: number): string => String(Number(Math.abs(value).toPrecision(4)));
const ratio = (a: number, b: number): string => `${String(a)}/${String(b)}`;
const pct = (a: number, b: number): string => `${String(Math.round((a / b) * 100))}%`;
const clip = (value: unknown): string => boundText(asString(value) ?? "", REASON_BYTES).shown;
const str = (value: unknown, fallback: string = UNK): string => asString(value) ?? fallback;
const named = (row: JsonObject, keys: readonly string[], sep: string): string[] =>
  keys.flatMap((key) => (isString(row[key]) ? [`${key}${sep}${row[key]}`] : []));
const pushMap = <T>(map: Map<string, T[]>, key: string, value: T): void => {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
};
const relation = (score: unknown, holistic: unknown): "aligned" | "opposed" | "tie" | null => {
  if (!isNumber(score) || !isNumber(holistic)) return null;
  return score === 0 || holistic === 0
    ? "tie"
    : Math.sign(score) === Math.sign(holistic)
      ? "aligned"
      : "opposed";
};

type Part = string | false | null | undefined;
const makeReview = (
  source: Review["source"],
  outcomes: readonly Part[],
  head: readonly Part[],
  body: readonly Part[],
): Review => ({
  source,
  outcomes: keep(outcomes),
  text: [`[${source}] ${keep(head).join(" | ")}`, ...keep(body)].join("\n"),
});

const probeRowsOf = (data: JsonObject) =>
  (Array.isArray(data.probeRows) ? data.probeRows : []).flatMap((raw) => {
    const row = asRecord(raw);
    if (row === null) return [];
    const [moved, id] = [strings(row.moved), asNumber(row.id)];
    const [o, c] = [str(asRecord(row.original)?.kind, "?"), str(asRecord(row.changed)?.kind, "?")];
    const tag = moved.length === 0 ? "" : ` moved=[${moved.join(", ")}]`;
    return [{ id, text: `probe #${id === null ? "?" : String(id)}: ${o}->${c}${tag}` }];
  });

function pairReview(data: JsonObject, kind: "mirror" | "cross"): Review {
  const { judge, holistic } = data;
  const criteria = asRecord(data.criteria) ?? {};
  const swap = pairSwapStatus(data);
  const complete = isNumber(judge) && isNumber(holistic);
  const voted = strings(data.readers).flatMap((id) => {
    const p = id.split(":");
    return p.length < 3 ? [] : [p.at(-2) ?? ""];
  });
  let hasOpposed = false;
  const lines = [...new Set([...Object.keys(criteria), ...voted])].map((item) => {
    const score = criteria[item];
    const vs = item === HOLISTIC ? null : relation(score, holistic);
    if (vs === "opposed") hasOpposed = true;
    const gap = score === 0 ? "tie" : isNumber(score) ? `gap=${fmt(score)}` : "incomplete";
    return `  - ${item}: ${gap}, swap-${pairSwapStatus(data, item)}${vs === null ? "" : `, holistic=${vs}`}`;
  });
  const ext = recordOf(data.extracts, asNumber);
  const extText =
    ext !== null &&
    `extracts: ${String(ext.files ?? 0)} files (${String(ext.empty ?? 0)} empty, ${String(ext.faults ?? 0)} faults, ${String(ext.truncated ?? 0)} truncated)`;
  const status = complete
    ? `judge-gap=${fmt(judge)} holistic-gap=${fmt(holistic)} (${relation(judge, holistic) ?? "tie"})`
    : "incomplete";
  const outcomes: Part[] = [
    complete ? "complete" : "incomplete",
    kind,
    swap === "disagreed" && "disagreed",
    swap === "skipped" && "swap-skipped",
    hasOpposed && "holistic-oppose",
  ];
  const head: Part[] = [str(data.comparison), `task=${str(data.task)}`, kind, status, extText];
  return makeReview("pair", outcomes, head, lines);
}

function findingReview(data: JsonObject, comparison: string, standing: string, reusedBy: number): Review {
  const [ruling, reused] = [str(data.ruling, "unruled"), isString(data.reusedFrom)];
  const reason =
    reused || /^reused\b/u.test(str(data.reason, ""))
      ? `reused ${ruling}${isString(data.check) ? ` on ${data.check}` : ""} in ${comparison}`
      : clip(data.reason);
  const outcomes: Part[] = [
    standing,
    standing !== ruling && `originally-${ruling}`,
    reused ? "reused" : "replayed",
  ];
  const head: Part[] = [
    comparison,
    `task=${str(data.task)}`,
    `ruling=${ruling}`,
    standing !== ruling && `standing=${standing}`,
    ...named(data, ["check", "rule", "field"], "="),
    `evidence=${reused ? "reused" : "replayed"}${reusedBy > 0 ? ` (+${String(reusedBy)} reused)` : ""}`,
  ];
  const body: Part[] = [
    reason !== "" && `  reason: ${reason}`,
    ...probeRowsOf(data).map(({ text }) => `  ${text}`),
  ];
  return makeReview("finding", outcomes, head, body);
}

function draftReview(data: JsonObject): Review {
  const verdict = str(data.verdict);
  const rawProbes = Array.isArray(data.probeRows) ? data.probeRows.length : 0;
  const probes = new Map(probeRowsOf(data).flatMap((p) => (p.id === null ? [] : [[p.id, p.text] as const])));
  const findings = (Array.isArray(data.findings) ? data.findings : []).flatMap((value) => {
    const one = asRecord(value);
    if (one === null) return [];
    const probe = isNumber(one.probe) ? probes.get(one.probe) : undefined;
    const head = [str(one.kind, "defect"), ...named(one, ["task", "rule", "check", "item"], "=")].join(" ");
    return [`  - ${head}: ${clip(one.reason)}${probe === undefined ? "" : ` (${probe})`}`];
  });
  const summary = verdict === "skipped" ? "draft audit skipped" : clip(data.summary);
  const label = `${str(data.session, "draft")}${isNumber(data.pass) ? ` pass=${String(data.pass)}` : ""}`;
  const head: Part[] = [label, `verdict=${verdict}`, rawProbes > 0 && `probes=${String(rawProbes)}`];
  return makeReview("draft", [verdict], head, [summary !== "" && `  summary: ${summary}`, ...findings]);
}

export function reviewsOf(events: readonly LogEvent[]): Review[] {
  const reported = new Set(lastReports(events, "all").map(({ session }) => session));
  const harnessOf = new Map(ranUnder(events).map(({ id, under }) => [id, under.harness]));
  const comparisonOf = new Map(solvesIn(events).map(({ id, start }) => [id, asString(start.comparison)]));
  const stands = effectiveRulings(events);
  const [reuses, primaries, shown] = [new Map<string, number>(), new Set<string>(), new Set<JsonObject>()];
  for (const { kind, data } of events) {
    if (kind !== FINDING) continue;
    const cmp = comparisonOf.get(str(data.solve, ""));
    if (cmp === undefined || (cmp !== null && !reported.has(cmp))) continue;
    const from = asString(data.reusedFrom);
    if (from === null) {
      primaries.add(str(data.solve, ""));
      shown.add(data);
    } else {
      reuses.set(from, (reuses.get(from) ?? 0) + 1);
      if (!primaries.has(from)) shown.add(data);
    }
  }
  const out: Review[] = [];
  for (const { kind, data } of events) {
    if (kind === DRAFT) out.push(draftReview(data));
    else if (kind === PAIR && reported.has(str(data.comparison, ""))) {
      const [solve, old] = [asString(data.solve), asString(data.old)];
      const h = solve === null ? undefined : harnessOf.get(solve);
      const mirror =
        solve !== null && old !== null && (solve === old || (h !== undefined && h === harnessOf.get(old)));
      out.push(pairReview(data, mirror ? "mirror" : "cross"));
    } else if (kind === FINDING && shown.has(data)) {
      const solve = str(data.solve, "");
      const [cmp, st, r] = [
        comparisonOf.get(solve) ?? "practice",
        stands.get(solve) ?? str(data.ruling, "unruled"),
        reuses.get(solve) ?? 0,
      ];
      out.push(findingReview(data, cmp, st, r));
    }
  }
  return out.toReversed();
}

function formatReviewInventory(reviews: readonly Review[], postDraftOnly: boolean): string | null {
  const chunks = INVENTORY.flatMap(([source, noun, flags]) => {
    if (postDraftOnly && source === "draft") return [];
    const mine = reviews.filter((one) => one.source === source);
    if (mine.length === 0) return [];
    const detail = Object.entries(flags).flatMap(([o, label]) => {
      const n = mine.filter((one) => one.outcomes.includes(o)).length;
      return n === 0 ? [] : [`${String(n)} ${label}`];
    });
    return [`${plural(mine.length, noun)}${detail.length === 0 ? "" : ` (${detail.join(", ")})`}`];
  });
  return chunks.length === 0 ? null : `reviews.json (newest first): ${chunks.join(", ")}.`;
}

function clausesOf(
  block: keyof typeof BLOCKS,
  { pool, budget }: Pick<RecordContext, "pool" | "budget">,
  version: string,
  { turns, measures, itemMeans, saturated }: TaskSolveStats = EMPTY_ANSWERED,
): string[] {
  const asc = (values: readonly number[]) => values.toSorted((a, b) => a - b);
  const standing = pool.standings.get(version);
  const won =
    standing !== undefined &&
    (standing.won === null
      ? "tied"
      : `won by ${WON[standing.won]}${standing.by === null ? "" : ` ${CARRIED[standing.by]}`}`);
  if (block !== "reference-all" && block !== "reference-partial") {
    return keep([pool.feasible.has(version) ? "a valid answer on record" : "no valid answer on record", won]);
  }
  const [best, authorItems] = [pool.bests.get(version), pool.bestScores.get(version)];
  const rubric = formatScores(itemMeans, (id, v) =>
    authorItems?.[id] === undefined
      ? `${id}=${measured(v)}`
      : `${id}=${measured(v)} (author ${measured(authorItems[id])})`,
  );
  const cap = budget === undefined ? "" : ` of ${String(budget)}`;
  return keep([
    turns.length > 0 && `in ${asc(turns).join(", ")}${cap} turns`,
    measures.length > 0 && `measured ${asc(measures).map(measured).join(", ")}`,
    rubric !== "" && `rubric ${rubric}`,
    measures.length > 0 && best !== undefined && `author ${measured(best)}`,
    block === "reference-all" && saturated && "saturated",
    won,
  ]);
}

function faultedOf(events: readonly LogEvent[], stands: ReadonlyMap<string, string | null>) {
  const faulted = new Map<string, Set<string>>();
  const add = (task: string, label: string) =>
    faulted.set(task, new Set([...(faulted.get(task) ?? []), label]));
  const last = new Map<string, { readonly task: string; readonly check: string }>();
  for (const { kind, data } of events) {
    if (kind === FINDING && isString(data.solve) && isString(data.task) && isString(data.check)) {
      last.set(data.solve, { task: data.task, check: data.check });
    } else if (kind === "verdict" && data.kind === "faulty" && isString(data.task) && isString(data.check)) {
      const hit =
        data.check === OBJECTIVE.id && isString(data.reason) ? SCORE_FAULT.exec(data.reason)?.[1] : undefined;
      add(data.task, hit === undefined ? data.check : `${data.check} (${hit})`);
    }
  }
  for (const [solve, { task, check }] of last) if (stands.get(solve) === "check-defect") add(task, check);
  return faulted;
}

const meanByItem = (entries: readonly (readonly [string, number])[]): Record<string, number> =>
  Object.fromEntries(
    [...Map.groupBy(entries, ([id]) => id)].flatMap(([id, rows]) => {
      const avg = mean(rows.map(([, value]) => value));
      return avg === null ? [] : [[id, avg] as const];
    }),
  );

function formatOutcomeLine(
  ctx: RecordContext,
  report: ComparisonReport,
  namedReport: string,
  pairs: readonly Paired[],
): string {
  const { events, reference, answered, budget, pool } = ctx;
  const side = report.data.fresh === reference ? "fresh" : "old";
  const taskIds = pairs.map(({ task }) => task);
  const largest = familySizes(events, taskIds).sizes[0] ?? 0;
  const scores = scoresIn(report.data.scored).map((s) => (side === "fresh" ? s : -s));
  const won = (sign: number) => String(scores.filter((s) => Math.sign(s) === sign).length);
  const b = { beyond: 0, validity: 0, code: 0, judge: 0, even: 0 };
  let [refPassed, refTotal, refEvery] = [0, 0, 0];
  for (const pair of pairs) {
    b[unsolved(pair) ? "beyond" : (decidedBy(pair) ?? "even")] += 1;
    const ok = pair[side].filter(Boolean).length;
    refPassed += ok;
    refTotal += pair[side].length;
    if (pair[side].length > 0 && ok === pair[side].length) refEvery += 1;
  }
  const aside = Array.isArray(report.data.aside) ? report.data.aside.length : 0;
  const own = side === "old" ? scoresIn(report.data.noise) : [];
  const maxOwn = Math.max(0, ...own.map(Math.abs));
  const ownDiff = own.filter((s) => s !== 0).length;
  const larger = scores.filter((s) => Math.abs(s) > maxOwn).length;
  const inf = asRecord(asRecord(report.data.valid)?.informative)?.[side];
  const med = median(pairs.flatMap((p) => answered.get(p.task)?.turns ?? []));
  const reads = pairs.flatMap((p) => remainingCodeHeadroom(p, side, pool.bests.get(p.task)) ?? []);
  const avg = mean(reads.map((r) => r.mean));
  const headrooms = reads.flatMap((r) => (r.headroom === null ? [] : [r.headroom]));
  const headroom = mean(headrooms);
  const hasTieBreak = pairs.some((p) => p.judged?.weights.tieBreak === true);
  const headroomLine = hasTieBreak
    ? headrooms.length > 0
      ? `Ref code headroom: ${ratio(headrooms.filter((h) => h >= TIE_TOLERANCE).length, headrooms.length)} (judge eligible: ${ratio(pairs.filter(needsTieBreak).length, pairs.length)}).`
      : `Judge eligible: ${ratio(pairs.filter(needsTieBreak).length, pairs.length)}.`
    : isNumber(inf) && `Ref headroom: ${ratio(inf, pairs.length)}.`;
  const itemText = formatScores(
    meanByItem(pairs.flatMap((p) => Object.entries(answered.get(p.task)?.itemMeans ?? {}))),
    (id, val) => `${id}=${measured(val)}`,
  );
  const objParts = keep([
    avg !== null &&
      `Ref code mean ${measured(avg)}${headroom === null ? "" : ` (headroom ${measured(headroom)})`}`,
    itemText !== "" && `${avg === null ? "Ref items" : "items"}: ${itemText}`,
  ]);
  const pace =
    budget === undefined
      ? ""
      : `/${String(budget)} (${pct(Math.max(0, budget - (med ?? 0)), budget)} unused)`;
  return keep([
    `${namedReport} scored ${plural(pairs.length, "task")}: ref ${won(1)}, candidate ${won(-1)}, tied ${won(0)}.`,
    `Largest family: ${String(largest)}.`,
    `Outcomes: ${String(b.beyond)} unsolved; validity ${String(b.validity)}, code ${String(b.code)}, judge ${String(b.judge)}; ${String(b.even)} tied, ${String(aside)} excluded.`,
    refTotal > 0 &&
      `Ref validity: ${ratio(refPassed, refTotal)} (${pct(refPassed, refTotal)}; ${ratio(refEvery, pairs.length)} all-pass).`,
    headroomLine,
    med !== null && `Ref median turns: ${measured(med)}${pace}.`,
    objParts.length > 0 && `${objParts.join("; ")}.`,
    report.data.reading === "check-defects" && "Stopped on check defects.",
    own.length > 0 &&
      `Ref A/A: ${ratio(ownDiff, own.length)} differed, max ${measured(maxOwn)}; ${ratio(larger, scores.length)} larger.`,
  ]).join(" ");
}

function referenceTracesOf(given: {
  readonly events: readonly LogEvent[];
  readonly target: string | null;
  readonly starter: string | null;
  readonly ran: ReturnType<typeof ranUnder>;
  readonly verdicts: ReturnType<typeof verdictsOf>;
}): Map<string, JsonObject> {
  const { events, target, starter, ran, verdicts } = given;
  const passed = (id: string) => verdicts.get(id)?.checker?.kind === "pass";
  const chosen = new Map<string, { solve: ReturnType<typeof ranUnder>[number]; isStarter: boolean }>();
  for (const harness of (target === starter ? [starter] : [starter, target]).filter(isString)) {
    const picked = new Map<string, ReturnType<typeof ranUnder>[number]>();
    for (const solve of ran) {
      if (solve.under.harness !== harness || solve.under.side !== "test" || solve.end === null) continue;
      const held = picked.get(solve.under.task);
      if (held === undefined || passed(solve.id) || !passed(held.id)) picked.set(solve.under.task, solve);
    }
    for (const [task, solve] of picked) chosen.set(task, { solve, isStarter: harness === starter });
  }
  const bySolve = new Map([...chosen.values()].map((e) => [e.solve.id, e.isStarter] as const));
  const [tools, cmds] = [new Map<string, Record<string, number>>(), new Map<string, string[]>()];
  for (const { kind, data } of events) {
    if (kind !== "solve.call") continue;
    const id = str(data.solve, "");
    const isStarter = bySolve.get(id);
    if (isStarter === undefined) continue;
    const name = str(data.tool);
    const counts = tools.get(id) ?? {};
    counts[name] = (counts[name] ?? 0) + 1;
    tools.set(id, counts);
    const cmd = isStarter && name === "bash" ? asString(asRecord(data.args)?.command) : null;
    if (cmd !== null && (cmds.get(id)?.length ?? 0) < 4)
      pushMap(cmds, id, cmd.replaceAll(/\s+/gu, " ").trim().slice(0, 120));
  }
  const out = new Map<string, JsonObject>();
  for (const [task, { solve }] of chosen) {
    const files = verdicts.get(solve.id)?.files ?? [];
    const empty = files.filter(({ bytes }) => bytes === 0).length;
    out.set(task, {
      valid: passed(solve.id),
      turns: asNumber(solve.end?.turns),
      tools: tools.get(solve.id) ?? {},
      firstCommands: cmds.get(solve.id) ?? [],
      ...keyIfDefined("deliveredFiles", files.length > 0 ? files.length : undefined),
      ...keyIfDefined("emptyDeliverables", empty > 0 ? empty : undefined),
    });
  }
  return out;
}

function promotedLine(events: readonly LogEvent[], since: number, listed: readonly string[]): string | null {
  const promotion = events[since];
  if (promotion === undefined) return null;
  const under = new Set(tasksByEpoch(events.slice(since)).flat());
  const before = listed.filter((v) => !under.has(v)).length;
  const on = Array.isArray(promotion.data.rests) ? asRecord(promotion.data.rests[0])?.comparison : undefined;
  const lead =
    promotion.kind === "harness.reverted"
      ? "The reference harness was reverted to an earlier harness."
      : `The reference harness was promoted${isString(on) ? ` on the step of comparison ${on}` : ""}.`;
  const owed =
    promotion.kind === "harness.promoted" && needsStarterCheck(events)
      ? " Starter confirmation pending: needs fresh tasks challenging the new reference."
      : "";
  return `${lead} ${ratio(before, listed.length)} listed predate it.${owed} Prior home files are from the old reference.`;
}

function refusedLines(
  events: readonly LogEvent[],
  since: number,
  allProposals: ReturnType<typeof proposalsOf>,
) {
  const drafts = new Map(allProposals.map(({ version, task }) => [version, task]));
  const why = new Map<string, string[]>();
  for (const { kind, data } of events.slice(since + 1)) {
    const task = isString(data.version) ? drafts.get(data.version) : undefined;
    if (kind === "task.gate" && data.outcome === "refused" && isString(data.reason) && task != null) {
      pushMap(why, data.reason, `${task.taskId} (${task.family})`);
    }
  }
  return [...why].map(([reason, namedTasks]) => `${reason}: ${namedTasks.join(", ")}`);
}

function buildContext(events: readonly LogEvent[]) {
  const [states, pool, allProposals] = [taskStates(events), poolOf(events), proposalsOf(events)];
  const proposals = new Map(
    allProposals.flatMap((p) => {
      const id = p.task?.taskId ?? p.taskId;
      return id === null ? [] : [[id, p] as const];
    }),
  );
  const pairsCache = new Map<string, Paired[]>();
  const pairsOf = (report: ComparisonReport): Paired[] => {
    const cached = pairsCache.get(report.session) ?? pairsReported(events, report);
    pairsCache.set(report.session, cached);
    return cached;
  };
  const [reference, starter] = [referenceOf(events), starterIn(events)];
  const [solves, verdicts] = [solvesIn(events), verdictsOf(events)];
  const ran = ranUnder(events, solves);
  const [allReports, reports, stands] = [
    lastReports(events, "all"),
    lastReports(events),
    effectiveRulings(events),
  ];
  const took = new Map(
    solves.flatMap(({ id, end }) => (isNumber(end?.turns) ? [[id, end.turns] as const] : [])),
  );
  const answered = new Map<string, TaskSolveStats>();
  for (const report of allReports) {
    const side = report.data.fresh === reference ? "fresh" : report.data.old === reference ? "old" : null;
    if (side === null) continue;
    for (const pair of pairsOf(report)) {
      const valid = (pair.solves?.[side] ?? []).filter((_, nth) => pair[side][nth] === true);
      answered.set(pair.task, {
        turns: valid.flatMap((s) => took.get(s) ?? []),
        measures: valid.flatMap((s) => objectiveOf(verdicts.get(s)?.checker) ?? []),
        itemMeans: meanByItem(valid.flatMap((s) => Object.entries(scoresOf(verdicts.get(s)?.checker) ?? {}))),
        saturated:
          pair.objective !== undefined && isReferenceSaturated(pair, pool.bests.get(pair.task) ?? null, side),
        spread: spreadApart(pair, side),
      });
    }
  }
  const flagTarget = reference ?? starter;
  const [flagged, calibrated] = [new Map<string, string>(), new Set<string>()];
  for (const { under, start, ending } of ran) {
    if (under.side === "calibrate" && isString(start.task)) calibrated.add(start.task);
    if (
      flagTarget === null ||
      under.harness !== flagTarget ||
      under.side !== "test" ||
      ending?.outcome !== "flagged"
    )
      continue;
    const reason = isString(ending.reason) ? ending.reason.replaceAll(/\s+/gu, " ").trim().slice(0, 160) : "";
    if (reason !== "") flagged.set(under.task, reason);
  }
  const setting = events.findLast(({ kind }) => kind === "campaign.setting")?.data.modelTurns;
  const faulted = faultedOf(events, stands);
  const referenceTraces = referenceTracesOf({ events, target: flagTarget, starter, ran, verdicts });
  const budget = isNumber(setting) ? setting : undefined;
  return {
    events,
    allProposals,
    proposals,
    states,
    pool,
    reference,
    reports,
    pairsOf,
    answered,
    faulted,
    flagged,
    referenceTraces,
    calibrated,
    budget,
  };
}
type RecordContext = ReturnType<typeof buildContext>;

function collectTaskRows(
  ctx: RecordContext,
  tasks: readonly Pick<Task, "taskId" | "family">[],
  compared: ReadonlySet<string> | null,
) {
  const { proposals, states, pool, answered, faulted, flagged, referenceTraces, calibrated } = ctx;
  const [lines, heldIdByVersion] = [new Map<string, string[]>(), new Map<string, string>()];
  const [listed, saturatedHeld, heldFamilies]: [string[], string[], string[]] = [[], [], []];
  const metricRows: JsonObject[] = [];
  const frontier = new Set(pool.frontier);
  for (const { taskId, family } of tasks) {
    const version = proposals.get(taskId)?.version ?? "";
    const state = states.get(version);
    const inFrontier = state === "held" && frontier.has(version);
    if (inFrontier || (frontier.size === 0 && state === "held")) heldFamilies.push(family);
    if (inFrontier) heldIdByVersion.set(version, taskId);
    if (
      state === "refused" ||
      (state === undefined && calibrated.has(taskId)) ||
      compared?.has(version) === false
    )
      continue;
    const [ans, fault, flaggedReason, standing] = [
      answered.get(version),
      faulted.get(taskId),
      flagged.get(version),
      pool.standings.get(version),
    ];
    const block: keyof typeof BLOCKS =
      state === "released"
        ? "practice"
        : state === "disputed"
          ? "faulted"
          : (pool.outcomes.get(version) ?? "new");
    const plain = block === "practice" || block === "earlier-reference" || block === "faulted";
    const heading = BLOCKS[block];
    const saturated = block === "reference-all" && ans?.saturated === true;
    const line = keep([
      `${taskId} (${family})`,
      ...(plain ? [] : clausesOf(block, ctx, version, ans)),
      fault !== undefined && `check fault: ${[...fault].join(", ")}`,
      !plain && flaggedReason !== undefined && `flagged by ref: ${flaggedReason}`,
    ]).join("; ");
    if (inFrontier && saturated) saturatedHeld.push(taskId);
    if (block !== "practice") listed.push(version);
    pushMap(lines, heading, line);
    metricRows.push({
      taskId,
      family,
      state: state ?? UNK,
      outcome: heading,
      feasible: pool.feasible.has(version),
      saturated,
      turns: ans?.turns ?? [],
      measures: ans?.measures ?? [],
      bestAuthor: pool.bests.get(version) ?? null,
      itemMeans: ans?.itemMeans ?? {},
      referenceTrace: referenceTraces.get(version) ?? null,
      ...(fault === undefined ? {} : { faults: [...fault] }),
      ...(standing === undefined ? {} : { standing: { won: standing.won, by: standing.by } }),
      ...keyIfDefined("flaggedReason", flaggedReason),
    });
  }
  return { lines, listed, metricRows, saturatedHeld, heldIdByVersion, heldFamilies };
}

function supplyHealthLines(
  ctx: RecordContext,
  collected: ReturnType<typeof collectTaskRows>,
  releasedFamilies: readonly string[],
): string[] {
  const { events, reports, reference, pool, pairsOf } = ctx;
  const { saturatedHeld, heldIdByVersion, heldFamilies } = collected;
  const refReports = reference === null ? reports : reports.filter(({ data }) => data.old === reference);
  const sat = firstComparisonSaturation(
    events,
    refReports.map((r) => ({ pairs: pairsOf(r) })),
    pool.bests,
  );
  const byWriter = [...sat.byWriter]
    .filter(([writer, { total }]) => writer !== OPENING && total > 0)
    .map(
      ([w, { saturated, total, meanHeadroom, headroomCount }]) =>
        `${w} ${ratio(saturated, total)}${meanHeadroom === null ? "" : ` (headroom ${measured(meanHeadroom)}, ${ratio(headroomCount, total)})`}`,
    );
  const highVariance = [...heldIdByVersion].flatMap(([v, id]) =>
    pool.outcomes.get(v) === "reference-all" && ctx.answered.get(v)?.spread === true ? [id] : [],
  );
  const conc = familyConcentration(heldFamilies);
  return keep([
    byWriter.length > 0 && `First-compare saturation: ${byWriter.join(", ")}.`,
    saturatedHeld.length > 0 &&
      `Saturated held (${String(saturatedHeld.length)}): ${saturatedHeld.join(", ")}.`,
    highVariance.length > 0 &&
      `High-variance held (${String(highVariance.length)}): ${highVariance.join(", ")}.`,
    conc.concentrated &&
      conc.topFamily !== null &&
      `Family concentration: ${conc.topFamily} ${ratio(conc.top, conc.total)} (${String(conc.distinct)} ${conc.distinct === 1 ? "family" : "families"}).`,
    releasedFamilies.length > 0 && `Closed practice families: ${releasedFamilies.join(", ")}.`,
  ]);
}

export function taskHistory(
  events: readonly LogEvent[],
  tasks: readonly Pick<Task, "taskId" | "family">[],
  after?: number,
  wakeAfter?: number,
  precomputedReviews?: readonly Review[],
): HistoryView & { readonly wake?: HistoryView } {
  const ctx = buildContext(events);
  const { allProposals, pool, reference, reports: currentReports, pairsOf, budget } = ctx;
  const since = events.findLastIndex(({ kind }) => isReferenceChange(kind));
  const reviewList = precomputedReviews ?? reviewsOf(events);
  const releasedFamilies = [...releasedFamiliesOf(events)].toSorted();
  const full = after === undefined ? collectTaskRows(ctx, tasks, null) : null;
  const refReports = currentReports.filter(({ data }) => data.old === reference || data.fresh === reference);
  const project = (cut?: number): HistoryView => {
    const afterCut = cut === undefined ? [] : currentReports.filter(({ index }) => index >= cut);
    const compared =
      cut === undefined ? null : new Set(afterCut.flatMap(({ data }) => strings(data.versions)));
    const collected = cut === undefined && full !== null ? full : collectTaskRows(ctx, tasks, compared);
    const selected =
      cut === undefined ? refReports.slice(-1) : refReports.filter(({ index }) => index >= cut);
    const labelOf = (s: string) => (cut === undefined ? `Latest comparison (${s})` : `Comparison ${s}`);
    const latestComparison =
      selected.map((r) => formatOutcomeLine(ctx, r, labelOf(r.session), pairsOf(r))).join("\n\n") || null;
    const active = cut === undefined || latestComparison !== null;
    const reviews =
      keep([
        active && formatReviewInventory(reviewList, cut !== undefined),
        ...(active ? supplyHealthLines(ctx, full ?? collected, releasedFamilies) : []),
      ]).join("\n") || null;
    return {
      latestComparison,
      reviews,
      metrics: {
        activeFrontier: pool.frontier.length,
        turnBudget: budget ?? null,
        summary: latestComparison,
        releasedFamilies,
        tasks: collected.metricRows,
      },
      groups: Object.values(BLOCKS).flatMap((heading) => {
        const held = collected.lines.get(heading);
        return held === undefined ? [] : [{ heading, lines: held }];
      }),
      promoted: cut === undefined || since > cut ? promotedLine(events, since, collected.listed) : null,
      refused: cut === undefined ? refusedLines(events, since, allProposals) : [],
    };
  };
  const main = project(after);
  return wakeAfter === undefined ? main : { ...main, wake: project(wakeAfter) };
}
