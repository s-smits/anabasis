import { gatedSince, starterIn } from "../campaign/climb.ts";
import {
  type Paired,
  pairSwapStatus,
  remainingCodeHeadroom,
  scoresIn,
  SIZE,
  spreadApart,
  TIE_TOLERANCE,
} from "../kernel/compare.ts";
import {
  calibrationsOf,
  effectiveRulings,
  familySizes,
  proposalsOf,
  ranUnder,
  solvesIn,
  verdictsOf,
} from "../kernel/solves.ts";
import { eventsOf, type LogEvent, REFERENCE_KINDS } from "../kernel/log.ts";
import {
  type ComparisonReport,
  familyConcentration,
  freshIncumbent,
  lastReports,
  pairsReported,
  pendingDecision,
  poolOf,
  referenceOf,
  releasedFamiliesOf,
} from "../kernel/reports.ts";
import { checkCouldNotRun } from "../kernel/solve.ts";
import { taskStates } from "../kernel/task.ts";
import { blockingOf, formatScores, OBJECTIVE, objectiveOf, scoresOf, type Task } from "../kernel/verify.ts";
import { addToSet, boundText, mean, median, plural, pushTo } from "../meta/text.ts";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  asStrings,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
  recordOf,
  textOf,
} from "../meta/json-shape.ts";

interface Review {
  readonly source: "pair" | "finding" | "draft";
  readonly outcomes: readonly string[];
  readonly text: string;
}
interface TaskSolveStats {
  readonly turns: readonly number[];
  readonly measures: readonly number[];
  readonly itemMeans: Readonly<Record<string, number>>;
  readonly comparisons: number;
  readonly passed: number;
  readonly attempted: number;
  readonly spread: boolean;
}
export interface HistoryView {
  readonly health: string;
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
const SCORE_FAULT = /^score ([a-z][a-z0-9-]*) /u;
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
const INVENTORY = [
  [
    "pair",
    "pair",
    { disagreed: "swap-disagreed", "swap-skipped": "swap-skipped", "holistic-oppose": "holistic-opposed" },
  ],
  ["finding", "finding", { "check-defect": "check-defect", "solver-fail": "solver-fail" }],
  ["draft", "draft audit", {}],
] as const;

type Part = string | false | null | undefined;
export const measured = (m: number): string => String(Number(m.toPrecision(6)));
const keep = (items: readonly Part[]): string[] => items.filter(isString);
const fmt = (v: number): string => String(Number(Math.abs(v).toPrecision(4)));
const ratio = (a: number, b: number): string => `${String(a)}/${String(b)}`;
const pct = (a: number, b: number): string => `${String(Math.round((a / b) * 100))}%`;
const clip = (v: JsonValue | undefined): string => boundText(textOf(v), 600).shown;
const asc = (values: readonly number[]) => values.toSorted((a, b) => a - b);
const named = (row: JsonObject, keys: readonly string[]): string[] =>
  keys.flatMap((k) => (isString(row[k]) ? [`${k}=${row[k]}`] : []));
const relation = (s: unknown, h: unknown): "aligned" | "opposed" | "tie" | null =>
  !isNumber(s) || !isNumber(h)
    ? null
    : s === 0 || h === 0
      ? "tie"
      : Math.sign(s) === Math.sign(h)
        ? "aligned"
        : "opposed";
const meanByItem = (entries: readonly (readonly [string, number])[]): Record<string, number> =>
  Object.fromEntries(
    [...Map.groupBy(entries, ([id]) => id)].flatMap(([id, rows]) => {
      const avg = mean(rows.map(([, v]) => v));
      return avg === null ? [] : [[id, avg] as const];
    }),
  );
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
  asArray(data.probeRows).map((raw) => {
    const row = asRecord(raw) ?? {};
    const moved = asStrings(row.moved);
    const id = asNumber(row.id);
    const [o, c] = [textOf(asRecord(row.original)?.kind, "?"), textOf(asRecord(row.changed)?.kind, "?")];
    return {
      id,
      text: `probe #${id === null ? "?" : String(id)}: ${o}->${c}${moved.length === 0 ? "" : ` moved=[${moved.join(", ")}]`}`,
    };
  });

function pairReview(data: JsonObject): Review {
  const { judge, holistic } = data;
  const criteria = asRecord(data.criteria) ?? {};
  const swap = pairSwapStatus(data);
  const complete = isNumber(judge) && isNumber(holistic);
  const voted = asStrings(data.readers).flatMap((id) =>
    id.split(":").length < 3 ? [] : id.split(":").slice(-2, -1),
  );
  let hasOpposed = false;
  const lines = [...new Set([...Object.keys(criteria), ...voted])].map((item) => {
    const score = criteria[item];
    const vs = item === HOLISTIC ? null : relation(score, holistic);
    if (vs === "opposed") hasOpposed = true;
    const gap = score === 0 ? "tie" : isNumber(score) ? `gap=${fmt(score)}` : "incomplete";
    return `  - ${item}: ${gap}, swap-${pairSwapStatus(data, item)}${vs === null ? "" : `, holistic=${vs}`}`;
  });
  const ext = recordOf(data.extracts, asNumber);
  const extCount = (k: string) => String(ext?.[k] ?? 0);
  return makeReview(
    "pair",
    [
      complete ? "complete" : "incomplete",
      "mirror",
      swap === "disagreed" && "disagreed",
      swap === "skipped" && "swap-skipped",
      hasOpposed && "holistic-oppose",
    ],
    [
      textOf(data.comparison, UNK),
      `task=${textOf(data.task, UNK)}`,
      "mirror",
      complete
        ? `judge-gap=${fmt(judge)} holistic-gap=${fmt(holistic)} (${relation(judge, holistic) ?? "tie"})`
        : "incomplete",
      ext !== null &&
        `extracts: ${extCount("files")} files (${extCount("empty")} empty, ${extCount("faults")} faults, ${extCount("truncated")} truncated)`,
    ],
    lines,
  );
}

function findingReview(data: JsonObject, comparison: string, standing: string, reusedBy: number): Review {
  const [ruling, reused] = [textOf(data.ruling, "unruled"), isString(data.reusedFrom)];
  const reason = reused
    ? `reused ${ruling}${isString(data.check) ? ` on ${data.check}` : ""} in ${comparison}`
    : clip(data.reason);
  return makeReview(
    "finding",
    [standing, standing !== ruling && `originally-${ruling}`, reused ? "reused" : "replayed"],
    [
      comparison,
      `task=${textOf(data.task, UNK)}`,
      `ruling=${ruling}`,
      standing !== ruling && `standing=${standing}`,
      ...named(data, ["check", "rule", "field"]),
      `evidence=${reused ? "reused" : "replayed"}${reusedBy > 0 ? ` (+${String(reusedBy)} reused)` : ""}`,
    ],
    [reason !== "" && `  reason: ${reason}`, ...probeRowsOf(data).map(({ text }) => `  ${text}`)],
  );
}

function draftReview(data: JsonObject): Review {
  const verdict = textOf(data.verdict, UNK);
  const probeRows = probeRowsOf(data);
  const probes = new Map(probeRows.flatMap((p) => (p.id === null ? [] : [[p.id, p.text] as const])));
  const findings = asArray(data.findings).map((value) => {
    const one = asRecord(value) ?? {};
    const probe = isNumber(one.probe) ? probes.get(one.probe) : undefined;
    return `  - ${[textOf(one.kind, "defect"), ...named(one, ["task", "rule", "check", "item"])].join(" ")}: ${textOf(one.reason)}${probe === undefined ? "" : ` (${probe})`}`;
  });
  const summary = verdict === "skipped" ? "draft audit skipped" : textOf(data.summary);
  const label = `${textOf(data.session, "draft")}${isNumber(data.pass) ? ` pass=${String(data.pass)}` : ""}`;
  return makeReview(
    "draft",
    [verdict],
    [label, `verdict=${verdict}`, probeRows.length > 0 && `probes=${String(probeRows.length)}`],
    [summary !== "" && `  summary: ${summary}`, ...findings],
  );
}

export function reviewsOf(events: readonly LogEvent[]): Review[] {
  const reference = referenceOf(events) ?? starterIn(events);
  const reported = new Set(lastReports(events, "all").map(({ session }) => session));
  const harnessOf = new Map(ranUnder(events).map(({ id, under }) => [id, under.harness]));
  const comparisonOf = new Map(solvesIn(events).map(({ id, start }) => [id, asString(start.comparison)]));
  const stands = effectiveRulings(events);
  const [reuses, primaries] = [new Map<string, number>(), new Set<string>()];
  const entries = eventsOf(events, [DRAFT, PAIR, FINDING]);
  const findingOf = (data: JsonObject) => {
    const solve = textOf(data.solve);
    const cmp = comparisonOf.get(solve);
    if (harnessOf.get(solve) !== reference || cmp === undefined || (cmp !== null && !reported.has(cmp)))
      return null;
    return { solve, from: asString(data.reusedFrom), cmp };
  };
  for (const {
    event: { kind, data },
  } of entries) {
    if (kind !== FINDING) continue;
    const hit = findingOf(data);
    if (hit === null) continue;
    if (hit.from === null) primaries.add(hit.solve);
    else if (harnessOf.get(hit.from) === reference) reuses.set(hit.from, (reuses.get(hit.from) ?? 0) + 1);
  }
  return entries
    .flatMap(({ event: { kind, data } }): Review[] => {
      if (kind === DRAFT) return [draftReview(data)];
      if (kind === PAIR) {
        return reported.has(textOf(data.comparison)) &&
          harnessOf.get(textOf(data.solve)) === reference &&
          harnessOf.get(textOf(data.old)) === reference
          ? [pairReview(data)]
          : [];
      }
      const hit = findingOf(data);
      if (
        hit === null ||
        (hit.from !== null && (harnessOf.get(hit.from) !== reference || primaries.has(hit.from)))
      )
        return [];
      return [
        findingReview(
          data,
          hit.cmp ?? "practice",
          stands.get(hit.solve) ?? textOf(data.ruling, "unruled"),
          reuses.get(hit.solve) ?? 0,
        ),
      ];
    })
    .toReversed();
}

function formatOutcomeLine(
  ctx: RecordContext,
  report: ComparisonReport,
  namedReport: string,
  pairs: readonly Paired[],
): string {
  const { events, reference, byPair, budget, pool } = ctx;
  const side = report.data.fresh === reference ? "fresh" : "old";
  const { sizes } = familySizes(
    events,
    pairs.map(({ task }) => task),
  );
  let [refPassed, refTotal, refEvery] = [0, 0, 0];
  for (const pair of pairs) {
    const ok = pair[side].filter(Boolean).length;
    refPassed += ok;
    refTotal += pair[side].length;
    if (pair[side].length > 0 && ok === pair[side].length) refEvery += 1;
  }
  const own = side === "old" ? scoresIn(report.data.noise) : [];
  const pairStats = pairs.flatMap((p) => byPair.get(p) ?? []);
  const med = median(pairStats.flatMap((s) => s.turns));
  const reads = pairs.flatMap((p) => remainingCodeHeadroom(p, side, pool.bests.get(p.task)) ?? []);
  const avg = mean(reads.map((r) => r.mean));
  const headrooms = reads.flatMap((r) => (r.headroom === null ? [] : [r.headroom]));
  const headroom = mean(headrooms);
  const itemText = formatScores(
    meanByItem(pairStats.flatMap((s) => Object.entries(s.itemMeans))),
    (id, v) => `${id}=${measured(v)}`,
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
    `${namedReport} scored ${plural(pairs.length, "task")}.`,
    sizes.length > 0 &&
      `Named families seen once in this draw: ${ratio(sizes.filter((s) => s === 1).length, sizes.length)}. Largest family: ${String(sizes[0])}.`,
    refTotal > 0 &&
      `Ref validity: ${ratio(refPassed, refTotal)} (${pct(refPassed, refTotal)}; ${ratio(refEvery, pairs.length)} all-pass).`,
    headrooms.length > 0 &&
      `Ref code headroom: ${ratio(headrooms.filter((h) => h >= TIE_TOLERANCE).length, headrooms.length)}.`,
    med !== null && `Ref median turns: ${measured(med)}${pace}.`,
    objParts.length > 0 && `${objParts.join("; ")}.`,
    report.data.reading === "check-defects" && "Stopped on check defects.",
    own.length > 0 &&
      `Ref A/A: ${ratio(own.filter((s) => s !== 0).length, own.length)} differed, max ${measured(Math.max(0, ...own.map(Math.abs)))}.`,
  ]).join(" ");
}

function tracesAndFaults(
  events: readonly LogEvent[],
  flagTarget: string | null,
  ran: ReturnType<typeof ranUnder>,
  verdicts: ReturnType<typeof verdictsOf>,
) {
  const stands = effectiveRulings(events);
  const passed = (id: string) => verdicts.get(id)?.checker?.kind === "pass";
  const tried = new Set(calibrationsOf(events).map(({ id }) => id));
  const flagged = new Map<string, string>();
  const chosen = new Map<string, ReturnType<typeof ranUnder>[number]>();
  for (const solve of ran) {
    if (flagTarget === null || solve.under.harness !== flagTarget || solve.under.side !== "test") continue;
    if (solve.ending?.outcome === "flagged" && isString(solve.ending.reason)) {
      const reason = solve.ending.reason.replaceAll(/\s+/gu, " ").trim().slice(0, 160);
      if (reason !== "") flagged.set(solve.under.task, reason);
    }
    const held = chosen.get(solve.under.task);
    if (solve.end !== null && (held === undefined || passed(solve.id) || !passed(held.id)))
      chosen.set(solve.under.task, solve);
  }
  const bySolve = new Set([...chosen.values()].map((s) => s.id));
  const [tools, faulted] = [new Map<string, Record<string, number>>(), new Map<string, Set<string>>()];
  const lastFinding = new Map<string, { readonly task: string; readonly check: string }>();
  for (const {
    event: { kind, data },
  } of eventsOf(events, ["solve.call", FINDING, "verdict"])) {
    if (kind === "solve.call" && bySolve.has(textOf(data.solve))) {
      const [id, name] = [textOf(data.solve), textOf(data.tool, UNK)];
      const counts = tools.get(id) ?? {};
      counts[name] = (counts[name] ?? 0) + 1;
      tools.set(id, counts);
    } else if (kind === FINDING && isString(data.solve) && isString(data.task) && isString(data.check))
      lastFinding.set(data.solve, { task: data.task, check: data.check });
    else if (
      kind === "verdict" &&
      data.kind === "faulty" &&
      isString(data.task) &&
      isString(data.check) &&
      !tried.has(textOf(data.solve))
    ) {
      const hit =
        data.check === OBJECTIVE.id && isString(data.reason) ? SCORE_FAULT.exec(data.reason)?.[1] : undefined;
      addToSet(faulted, data.task, hit === undefined ? data.check : `${data.check} (${hit})`);
    }
  }
  for (const [solve, { task, check }] of lastFinding)
    if (stands.get(solve) === "check-defect") addToSet(faulted, task, check);
  const referenceTraces = new Map<string, JsonObject>(
    [...chosen].map(([task, solve]) => {
      const files = verdicts.get(solve.id)?.files ?? [];
      const empty = files.filter(({ bytes }) => bytes === 0).length;
      return [
        task,
        {
          valid: passed(solve.id),
          turns: asNumber(solve.end?.turns),
          tools: tools.get(solve.id) ?? {},
          ...keyIfDefined("deliveredFiles", files.length > 0 ? files.length : undefined),
          ...keyIfDefined("emptyDeliverables", empty > 0 ? empty : undefined),
        },
      ];
    }),
  );
  return { flagged, faulted, referenceTraces };
}

const DETAIL_BYTES = 240;

export function referenceTrial(events: readonly LogEvent[], from = 0) {
  const verdicts = verdictsOf(events);
  const tried = calibrationsOf(events).filter(({ started }) => started >= from);
  const lines = new Map(
    tried.flatMap(({ id, start, ending, end }) => {
      const task = textOf(start.task);
      const crashed = checkCouldNotRun(ending);
      if (ending === null || (ending.outcome === "non-result" && !crashed))
        return [[task, `${task}: no result, which says nothing about the exam`] as const];
      const checker = verdicts.get(id)?.checker;
      const [measure, turns, failed] = [objectiveOf(checker), asNumber(end?.turns), blockingOf(checker)];
      const details = checker?.kind === "fail" ? checker.details : undefined;
      const said = (check: string) =>
        details?.[check] === undefined ? "" : ` (${boundText(details[check], DETAIL_BYTES).text})`;
      const rubric = formatScores(scoresOf(checker) ?? {}, (item, v) => `${item}=${measured(v)}`);
      const parts = keep([
        crashed ? "a check crashed on its answer" : ending.outcome === "pass" ? "valid" : "no valid answer",
        crashed
          ? `check ${checker?.kind === "faulty" ? checker.check : "unnamed"}`
          : failed.length > 0
            ? `failed ${failed.map((check) => `${check}${said(check)}`).join(", ")}`
            : textOf(ending.kind),
        measure !== null && `measured ${measured(measure)}`,
        rubric !== "" && `rubric ${rubric}`,
        turns !== null && plural(turns, "turn"),
      ]).filter((part) => part !== "");
      return [[task, `${task}: ${parts.join("; ")}`] as const];
    }),
  );
  return {
    lines,
    answers: tried.flatMap(({ id, start, ending }) => {
      const { answer, files = [] } = verdicts.get(id) ?? {};
      const unread = ending === null || (ending.outcome === "non-result" && !checkCouldNotRun(ending));
      return answer === undefined || unread
        ? []
        : [{ taskId: textOf(start.task), answer, files, valid: ending.outcome === "pass" }];
    }),
    whole: tried.length > 0 && tried.every(({ ending }) => ending !== null && ending.kind !== "killed"),
  };
}

function buildContext(events: readonly LogEvent[]) {
  const [states, pool, allProposals, reference, solves, verdicts] = [
    taskStates(events),
    poolOf(events),
    proposalsOf(events),
    referenceOf(events),
    solvesIn(events),
    verdictsOf(events),
  ];
  const proposals = new Map(allProposals.flatMap((p) => (p.taskId === null ? [] : [[p.taskId, p] as const])));
  const drafts = new Map(allProposals.map(({ version, task }) => [version, task]));
  const took = new Map(
    solves.flatMap(({ id, end }) => (isNumber(end?.turns) ? [[id, end.turns] as const] : [])),
  );
  const allReports = lastReports(events, "all");
  const [pairsBySession, answered, byPair] = [
    new Map<string, Paired[]>(),
    new Map<string, TaskSolveStats>(),
    new Map<Paired, TaskSolveStats>(),
  ];
  for (const report of allReports) {
    const side = report.data.fresh === reference ? "fresh" : report.data.old === reference ? "old" : null;
    if (side === null) continue;
    const pairs: Paired[] = pairsReported(events, report).map(
      ({ task, old, fresh, solves: s, objective }) => ({
        task,
        old,
        fresh,
        ...keyIfDefined("solves", s),
        ...keyIfDefined("objective", objective && { ...objective, [side === "old" ? "fresh" : "old"]: [] }),
      }),
    );
    pairsBySession.set(report.session, pairs);
    for (const pair of pairs) {
      const valid = (pair.solves?.[side] ?? []).filter((_, nth) => pair[side][nth] === true);
      const checkers = valid.flatMap((s) => verdicts.get(s)?.checker ?? []);
      const prior = answered.get(pair.task) ?? { comparisons: 0, passed: 0, attempted: 0 };
      const stats: TaskSolveStats = {
        comparisons: prior.comparisons + 1,
        passed: prior.passed + valid.length,
        attempted: prior.attempted + pair[side].length,
        turns: valid.flatMap((s) => took.get(s) ?? []),
        measures: checkers.flatMap((c) => objectiveOf(c) ?? []),
        itemMeans: meanByItem(checkers.flatMap((c) => Object.entries(scoresOf(c) ?? {}))),
        spread: spreadApart(pair, side),
      };
      answered.set(pair.task, stats);
      byPair.set(pair, stats);
    }
  }
  const setting = eventsOf(events, "campaign.setting").at(-1)?.event.data;
  return {
    events,
    isFresh: freshIncumbent(events),
    drawing: pendingDecision(events) !== null,
    drafts,
    proposals,
    states,
    pool,
    reference,
    reports: allReports.filter(({ data }) => data.ladder !== true),
    pairsOf: (report: ComparisonReport) =>
      pairsBySession.get(report.session) ?? pairsReported(events, report),
    byPair,
    answered,
    ...tracesAndFaults(events, reference ?? starterIn(events), ranUnder(events, solves), verdicts),
    budget: asNumber(setting?.modelTurns) ?? undefined,
    target: asNumber(setting?.target) ?? SIZE.tasks,
  };
}
type RecordContext = ReturnType<typeof buildContext>;

function rowDetail(
  block: keyof typeof BLOCKS,
  version: string,
  ans: TaskSolveStats | undefined,
  ctx: RecordContext,
): string[] {
  if (block !== "reference-all" && block !== "reference-partial")
    return [
      ctx.pool.referenceFeasible.has(version) ? "a valid answer on record" : "no valid answer on record",
    ];
  if (ans === undefined) return [];
  const [best, authorItems] = [ctx.pool.bests.get(version), ctx.pool.bestScores.get(version)];
  const rubric = formatScores(
    ans.itemMeans,
    (id, v) =>
      `${id}=${measured(v)}${authorItems?.[id] === undefined ? "" : ` (author ${measured(authorItems[id])})`}`,
  );
  return keep([
    ans.turns.length > 0 &&
      `in ${asc(ans.turns).join(", ")}${ctx.budget === undefined ? "" : ` of ${String(ctx.budget)}`} turns`,
    ans.measures.length > 0 && `measured ${asc(ans.measures).map(measured).join(", ")}`,
    rubric !== "" && `rubric ${rubric}`,
    ans.measures.length > 0 && best !== undefined && `author ${measured(best)}`,
  ]);
}

function collectTaskRows(
  ctx: RecordContext,
  tasks: readonly Pick<Task, "taskId" | "family">[],
  compared: ReadonlySet<string> | null,
) {
  const { proposals, states, pool, answered, faulted, flagged, referenceTraces } = ctx;
  const [lines, heldIdByVersion] = [new Map<string, string[]>(), new Map<string, string>()];
  const [listed, heldFamilies, metricRows]: [string[], string[], JsonObject[]] = [[], [], []];
  const frontier = new Set(pool.frontier);
  for (const { taskId, family } of tasks) {
    const version = proposals.get(taskId)?.version ?? "";
    const state = states.get(version);
    const inFrontier = state === "held" && frontier.has(version);
    if (inFrontier || (frontier.size === 0 && state === "held")) heldFamilies.push(family);
    if (inFrontier || (ctx.drawing && state === "held")) heldIdByVersion.set(version, taskId);
    if (state === "refused" || compared?.has(version) === false) continue;
    const [ans, fault, flaggedReason] = [answered.get(version), faulted.get(taskId), flagged.get(version)];
    const block: keyof typeof BLOCKS =
      state === "released"
        ? "practice"
        : state === "disputed"
          ? "faulted"
          : (pool.outcomes.get(version) ?? "new");
    const plain = ["practice", "earlier-reference", "faulted"].includes(block);
    const heading = BLOCKS[block];
    if (block !== "practice") listed.push(version);
    pushTo(
      lines,
      heading,
      keep([
        `${taskId} (${family})`,
        ...(plain ? [] : rowDetail(block, version, ans, ctx)),
        !plain &&
          ans !== undefined &&
          ans.comparisons > 1 &&
          `reference passed ${ratio(ans.passed, ans.attempted)} attempts across ${plural(ans.comparisons, "comparison")}`,
        fault !== undefined && `check fault: ${[...fault].join(", ")}`,
        !plain && flaggedReason !== undefined && `flagged by ref: ${flaggedReason}`,
      ]).join("; "),
    );
    const ansFields =
      ans === undefined
        ? { turns: [], measures: [], itemMeans: {} }
        : {
            turns: ans.turns,
            measures: ans.measures,
            itemMeans: ans.itemMeans,
            comparisons: ans.comparisons,
          };
    metricRows.push({
      taskId,
      family,
      state: state ?? UNK,
      ...keyIfDefined("inDrawPool", ctx.drawing ? inFrontier : undefined),
      outcome: heading,
      feasible: pool.referenceFeasible.has(version),
      ...ansFields,
      bestAuthor: pool.bests.get(version) ?? null,
      referenceTrace: referenceTraces.get(version) ?? null,
      ...(fault === undefined ? {} : { faults: [...fault] }),
      ...keyIfDefined("flaggedReason", flaggedReason),
    });
  }
  return { lines, listed, metricRows, heldIdByVersion, heldFamilies };
}

function supplyHealthLines(
  ctx: RecordContext,
  { heldIdByVersion, heldFamilies }: ReturnType<typeof collectTaskRows>,
): string[] {
  const { pool, target, isFresh: current } = ctx;
  const ready = pool.frontier.length;
  const request =
    ready < target
      ? "Write fresh tasks for the frozen candidate."
      : "Target met. Call `finish` when satisfied with coverage.";
  const [highVariance, repeated]: [string[], string[]] = [[], []];
  for (const [v, id] of heldIdByVersion) {
    const row = ctx.answered.get(v);
    if (pool.outcomes.get(v) === "reference-all" && row?.spread === true) highVariance.push(id);
    if (row !== undefined && row.comparisons > 1 && row.attempted > 0 && row.passed === row.attempted)
      repeated.push(`${id} (${String(row.comparisons)})`);
  }
  const conc = familyConcentration(heldFamilies);
  let [heldCount, spent] = [0, 0];
  for (const [v, state] of ctx.states) {
    if (state !== "held") continue;
    heldCount += 1;
    if (pool.outcomes.has(v)) spent += 1;
  }
  const ask = eventsOf(ctx.events, "campaign.move").findLast(({ event }) => event.data.move === "examine");
  return keep([
    current &&
      `${String(pool.held)} held, ${String(heldCount - spent)} without a recorded outcome, ${String(pool.released)} in practice.`,
    current &&
      (ctx.drawing
        ? `${String(ready)} of ${plural(target, "new task")} ready. ${request}`
        : ask?.event.data.code === "practice"
          ? "The held tasks can no longer count in a comparison. Review them for practice. Release first the families where sound attempts differed in quality, since those show the Builder which choice mattered. Discard easy repeats unless they test a distinct failure. Then call `finish`."
          : "Write new tasks. No harness is frozen yet, so they serve practice only."),
    repeated.length > 0 &&
      `Reference passed every attempt (comparisons): ${repeated.join(", ")}. Check for remaining differences in quality.`,
    highVariance.length > 0 &&
      `High-variance held (${String(highVariance.length)}): ${highVariance.join(", ")}.`,
    conc.concentrated &&
      conc.topFamily !== null &&
      `Family concentration: ${conc.topFamily} ${ratio(conc.top, conc.total)} (${String(conc.distinct)} ${conc.distinct === 1 ? "family" : "families"}).`,
  ]);
}

export function taskHistory(
  events: readonly LogEvent[],
  tasks: readonly Pick<Task, "taskId" | "family">[],
  after?: number,
  opts?: { readonly wakeAfter?: number | undefined; readonly reviews?: readonly Review[] },
): HistoryView & { readonly wake?: HistoryView } {
  const ctx = buildContext(events);
  const { drafts, pool, reference, reports: currentReports, pairsOf, budget } = ctx;
  const since = eventsOf(events, REFERENCE_KINDS).at(-1)?.index ?? -1;
  const { wakeAfter, reviews: providedReviews } = opts ?? {};
  const reviewList = providedReviews ?? reviewsOf(events);
  const releasedFamilies = [...releasedFamiliesOf(events)].toSorted();
  const full = after === undefined ? collectTaskRows(ctx, tasks, null) : undefined;
  const refReports = currentReports.filter(({ data }) => data.old === reference || data.fresh === reference);
  const formatInventory = (postDraftOnly: boolean) => {
    const chunks = INVENTORY.flatMap(([source, noun, flags]) => {
      if (postDraftOnly && source === "draft") return [];
      const mine = reviewList.filter((one) => one.source === source);
      if (mine.length === 0) return [];
      const detail = Object.entries(flags).flatMap(([o, label]) => {
        const n = mine.filter((one) => one.outcomes.includes(o)).length;
        return n === 0 ? [] : [`${String(n)} ${label}`];
      });
      return [`${plural(mine.length, noun)}${detail.length === 0 ? "" : ` (${detail.join(", ")})`}`];
    });
    return chunks.length === 0 ? null : `reviews.json (newest first): ${chunks.join(", ")}.`;
  };
  const project = (cut?: number, precollected?: ReturnType<typeof collectTaskRows>): HistoryView => {
    const compared =
      cut === undefined
        ? null
        : new Set(
            currentReports
              .filter(({ index }) => index >= cut)
              .flatMap(({ data }) => asStrings(data.versions)),
          );
    const collected = precollected ?? collectTaskRows(ctx, tasks, compared);
    const selected =
      cut === undefined ? refReports.slice(-1) : refReports.filter(({ index }) => index >= cut);
    const latestComparison =
      selected
        .map((r) =>
          formatOutcomeLine(
            ctx,
            r,
            cut === undefined ? `Latest comparison (${r.session})` : `Comparison ${r.session}`,
            pairsOf(r),
          ),
        )
        .join("\n\n") || null;
    const active = cut === undefined || latestComparison !== null;
    const health = supplyHealthLines(ctx, full ?? collected).join("\n");
    const reviews =
      keep([
        active && formatInventory(cut !== undefined),
        (active || ctx.isFresh) && health !== "" && health,
        active && releasedFamilies.length > 0 && `Closed practice families: ${releasedFamilies.join(", ")}.`,
      ]).join("\n") || null;
    const promotion = cut === undefined || since > cut ? events[since] : undefined;
    let promoted: string | null = null;
    if (promotion !== undefined) {
      const under = new Set(gatedSince(events, since));
      const before = collected.listed.filter((v) => !under.has(v)).length;
      const on = asRecord(asArray(promotion.data.rests)[0])?.comparison;
      const lead =
        promotion.kind === "harness.reverted"
          ? "The reference harness was reverted to an earlier harness."
          : `The reference harness was promoted${isString(on) ? ` on the step of comparison ${on}` : ""}.`;
      promoted = `${lead} ${ratio(before, collected.listed.length)} listed predate it. Prior home files are from the old reference.`;
    }
    const refusedRows =
      cut !== undefined
        ? []
        : eventsOf(events, "task.gate").flatMap(({ index, event: { data } }) => {
            if (index <= since) return [];
            const task = isString(data.version) ? drafts.get(data.version) : undefined;
            return data.outcome === "refused" && isString(data.reason) && task != null
              ? [[data.reason, `${task.taskId} (${task.family})`] as const]
              : [];
          });
    return {
      latestComparison,
      reviews,
      health,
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
      promoted,
      refused: [...Map.groupBy(refusedRows, ([r]) => r)].map(
        ([r, xs]) => `${r}: ${xs.map(([, l]) => l).join(", ")}`,
      ),
    };
  };
  const main = project(after, full);
  return wakeAfter === undefined ? main : { ...main, wake: project(wakeAfter) };
}
