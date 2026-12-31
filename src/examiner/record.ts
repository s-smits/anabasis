import { byReference, starterIn } from "../campaign/climb.ts";
import { judgeWeightsFor } from "../campaign/comparison.ts";
import { measuredFrontier } from "../campaign/room.ts";
import {
  type Paired,
  remainingCodeHeadroom,
  scoresIn,
  SIZE,
  solveScore,
  spreadApart,
  TIE_TOLERANCE,
} from "../kernel/compare.ts";
import {
  calibrationsOf,
  effectiveRulings,
  familiesOf,
  familySizes,
  type MarkedAnswer,
  marksOf,
  passed,
  proposalsOf,
  ranUnder,
  solvesIn,
  verdictsOf,
} from "../kernel/solves.ts";
import { eventsOf, type LogEvent, REFERENCE_KINDS } from "../kernel/log.ts";
import {
  canonicalFamily,
  type ComparisonReport,
  familyConcentration,
  lastReports,
  pairsReported,
  poolOf,
  referenceSideOf,
  releasedFamiliesOf,
  shownFamiliesOf,
  standingOf,
} from "../kernel/reports.ts";
import { rubricPoints } from "../kernel/points.ts";
import type { Objective } from "../kernel/contract.ts";
import { checkCouldNotRun } from "../kernel/solve.ts";
import { ROOM_GATE, taskStates } from "../kernel/task.ts";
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
  textOf,
} from "../meta/json-shape.ts";

interface Review {
  readonly source: "finding" | "draft";
  readonly outcomes: readonly string[];
  readonly text: string;
}
interface TaskSolveStats {
  readonly turns: readonly number[];
  readonly measures: readonly number[];
  readonly itemMeans: Readonly<Record<string, number>>;
  readonly marked: boolean;
  readonly passed: number;
  readonly attempted: number;
  readonly spread: boolean;
}
export interface HistoryView {
  readonly health: string;
  readonly latestComparison: string | null;
  readonly reviews: string;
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

const [FINDING, DRAFT, UNK] = ["referee.finding", "referee.draft", "unknown"] as const;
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
  ["finding", "finding", { "check-defect": "check-defect", "solver-fail": "solver-fail" }],
  ["draft", "draft audit", {}],
] as const;

type Part = string | false | null | undefined;
export const measured = (m: number): string => String(Number(m.toPrecision(6)));
const keep = (items: readonly Part[]): string[] => items.filter(isString);
const ratio = (a: number, b: number): string => `${String(a)}/${String(b)}`;
const pct = (a: number, b: number): string => `${String(Math.round((a / b) * 100))}%`;
const QUOTED_BYTES = 600;
const clip = (v: JsonValue | undefined): string => boundText(textOf(v), QUOTED_BYTES).shown;
const asc = (values: readonly number[]) => values.toSorted((a, b) => a - b);
const named = (row: JsonObject, keys: readonly string[]): string[] =>
  keys.flatMap((k) => (isString(row[k]) ? [`${k}=${row[k]}`] : []));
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
  const own = new Map(
    ranUnder(events)
      .filter(byReference(events))
      .map(({ id, start }) => [id, asString(start.comparison)]),
  );
  const stands = effectiveRulings(events);
  const findingOf = (data: JsonObject) => {
    const solve = textOf(data.solve);
    const cmp = own.get(solve);
    return cmp === undefined ? null : { solve, from: asString(data.reusedFrom), cmp };
  };
  const findings = eventsOf(events, FINDING).flatMap(({ event }) => findingOf(event.data) ?? []);
  const primaries = new Set(findings.filter(({ from }) => from === null).map(({ solve }) => solve));
  return eventsOf(events, [DRAFT, FINDING])
    .flatMap(({ event: { kind, data } }): Review[] => {
      if (kind === DRAFT) return [draftReview(data)];
      const hit = findingOf(data);
      if (hit === null || (hit.from !== null && (!own.has(hit.from) || primaries.has(hit.from)))) return [];
      return [
        findingReview(
          data,
          hit.cmp ?? "practice",
          stands.get(hit.solve) ?? textOf(data.ruling, "unruled"),
          findings.filter(({ from }) => from === hit.solve).length,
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
  const { events, sideOf, byPair, budget, pool } = ctx;
  const side = sideOf(report) ?? "old";
  const { sizes } = familySizes(
    events,
    pairs.map(({ task }) => task),
  );
  let [refPassed, refTotal, refEvery] = [0, 0, 0];
  for (const pair of pairs) {
    const ok = pair[side].filter(Boolean).length;
    refPassed += ok;
    refTotal += pair[side].length;
    if (ok === pair[side].length) refEvery += 1;
  }
  const noise = asRecord(report.data.noise);
  const own = side === "old" && noise?.judging !== "omitted" ? scoresIn(noise) : [];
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
  const basis = pairs.some(({ marked }) => marked !== undefined) ? "score" : "code";
  const objParts = keep([
    avg !== null &&
      `Ref ${basis} mean ${measured(avg)}${headroom === null ? "" : ` (headroom ${measured(headroom)})`}`,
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
    refTotal !== 0 &&
      `Ref validity: ${ratio(refPassed, refTotal)} (${pct(refPassed, refTotal)}; ${ratio(refEvery, pairs.length)} all-pass).`,
    headrooms.length > 0 &&
      `Ref ${basis} headroom: ${ratio(headrooms.filter((h) => h >= TIE_TOLERANCE).length, headrooms.length)}.`,
    med !== null && `Ref median turns: ${measured(med)}${pace}.`,
    objParts.length > 0 && `${objParts.join("; ")}.`,
    report.data.reading === "check-defects" && "Stopped on check defects.",
    own.length > 0 && `Ref A/A: ${ratio(own.filter((s) => s !== 0).length, own.length)} differed.`,
  ]).join(" ");
}

function tracesAndFaults(
  events: readonly LogEvent[],
  harnessIn: (comparison: string | null) => string | null,
  ran: ReturnType<typeof ranUnder>,
  verdicts: ReturnType<typeof verdictsOf>,
) {
  const stands = effectiveRulings(events);
  const accepted = (id: string) => verdicts.get(id)?.checker?.kind === "pass";
  const tried = new Set(calibrationsOf(events).map(({ id }) => id));
  const flagged = new Map<string, string>();
  const chosen = new Map<string, ReturnType<typeof ranUnder>[number]>();
  for (const solve of ran) {
    if (solve.under.side !== "test" || solve.under.harness !== harnessIn(asString(solve.start.comparison)))
      continue;
    if (solve.ending?.outcome === "flagged" && isString(solve.ending.reason)) {
      const reason = solve.ending.reason.replaceAll(/\s+/gu, " ").trim().slice(0, 160);
      if (reason !== "") flagged.set(solve.under.task, reason);
    }
    const held = chosen.get(solve.under.task);
    if (solve.end !== null && (held === undefined || accepted(solve.id) || !accepted(held.id)))
      chosen.set(solve.under.task, solve);
  }
  const faulted = new Map<string, Set<string>>();
  const lastFinding = new Map<string, { readonly task: string; readonly check: string }>();
  for (const {
    event: { kind, data },
  } of eventsOf(events, [FINDING, "verdict"])) {
    if (kind === FINDING && isString(data.solve) && isString(data.task) && isString(data.check))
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
          valid: accepted(solve.id),
          turns: asNumber(solve.end?.turns),
          ...keyIfDefined("deliveredFiles", files.length > 0 ? files.length : undefined),
          ...keyIfDefined("emptyDeliverables", empty > 0 ? empty : undefined),
        },
      ];
    }),
  );
  return { flagged, faulted, referenceTraces };
}

const DETAIL_BYTES = 240;
const PLACE_BYTES = 160;

function pointsLine({ share, marks }: MarkedAnswer): string {
  const missed = marks.filter(({ met }) => !met);
  const met = `points ${measured(share)}, ${ratio(marks.length - missed.length, marks.length)} met`;
  return missed.length === 0
    ? met
    : `${met}; missed ${missed.map(({ point, place }) => `${String(point)} (${boundText(place, PLACE_BYTES).text})`).join(", ")}`;
}

export function markedLines(
  events: readonly LogEvent[],
  objective: Objective | undefined,
  { hidden }: Pick<Task, "hidden">,
  solve: string,
): readonly string[] {
  const marked = marksOf(events).get(solve);
  if (marked === undefined) return [];
  const checker = verdictsOf(events).get(solve)?.checker;
  const score = solveScore(judgeWeightsFor(objective), objectiveOf(checker), marked.share);
  const code = formatScores(scoresOf(checker) ?? {}, (item, value) => `${item} ${value.toFixed(2)}`);
  const points = rubricPoints(hidden);
  return [
    `Marked as in a comparison: ${(score ?? marked.share).toFixed(2)} of 1${code === "" ? "" : `, by code ${code}`}, by points ${marked.share.toFixed(2)}.`,
    ...marked.marks.flatMap(({ point, met, place }) => {
      const asked = points[point - 1];
      return asked === undefined
        ? []
        : [`- ${met ? "met" : "MISSED"}, weight ${String(asked.weight)}: ${asked.point} Marker: ${place}`];
    }),
  ];
}

function triesIn(events: readonly LogEvent[]) {
  const [verdicts, marked] = [verdictsOf(events), marksOf(events)];
  return (id: string) => {
    const { kind = null, checker = null, files = [] } = verdicts.get(id) ?? {};
    return { kind, checker, files, marked: marked.get(id) };
  };
}

export function plainWork(events: readonly LogEvent[]) {
  const report = lastReports(events, "all").findLast(({ data }) => data.scored !== null);
  const tryOf = triesIn(events);
  const proposals = proposalsOf(events);
  const names = new Map(proposals.map(({ version, taskId }) => [version, taskId]));
  const current = new Map(proposals.map(({ version, taskId }) => [taskId, version]));
  const tried = calibrationsOf(events).filter(
    (solve) =>
      solve.started > (report?.index ?? -1) &&
      passed(solve) !== null &&
      current.has(textOf(solve.start.task)),
  );
  if (tried.length > 0) {
    const last = new Map(
      tried.map(({ id, start, under }) => {
        const [taskId, one] = [textOf(start.task), tryOf(id)];
        const outdated = one.marked !== undefined && current.get(taskId) !== under.task;
        return [taskId, outdated ? { ...one, marked: { ...one.marked, marks: [] } } : one] as const;
      }),
    );
    const session = tried
      .map(({ id }) => `${id}:${tryOf(id).marked === undefined ? "" : "marked"}`)
      .join(",");
    return { session, tasks: [...last].map(([taskId, one]) => ({ taskId, tries: [one] })) };
  }
  if (report === undefined) return null;
  const tasks = pairsReported(events, report).flatMap(({ task, solves }) => {
    const taskId = names.get(task);
    const tries = (solves?.old ?? []).map(tryOf);
    return taskId == null || tries.length === 0 ? [] : [{ taskId, tries }];
  });
  return { session: report.session, tasks };
}

export function referenceTrial(events: readonly LogEvent[], tried = calibrationsOf(events)) {
  const [verdicts, marked] = [verdictsOf(events), marksOf(events)];
  const trials = tried.map(({ id, start, ending, end, under }) => {
    const task = textOf(start.task);
    const crashed = checkCouldNotRun(ending);
    if (ending === null || (ending.outcome === "non-result" && !crashed))
      return { line: [task, `${task}: no result, which says nothing about the exam`] as const, answers: [] };
    const { checker, answer, files = [] } = verdicts.get(id) ?? {};
    const [measure, turns, failed] = [objectiveOf(checker), asNumber(end?.turns), blockingOf(checker)];
    const details = checker?.kind === "fail" ? checker.details : undefined;
    const said = (check: string) =>
      details?.[check] === undefined ? "" : ` (${boundText(details[check], DETAIL_BYTES).text})`;
    const rubric = formatScores(scoresOf(checker) ?? {}, (item, v) => `${item}=${measured(v)}`);
    const marks = marked.get(id);
    const parts = keep([
      crashed ? "a check crashed on its answer" : ending.outcome === "pass" ? "valid" : "no valid answer",
      crashed
        ? `check ${checker?.kind === "faulty" ? checker.check : "unnamed"}`
        : failed.length > 0
          ? `failed ${failed.map((check) => `${check}${said(check)}`).join(", ")}`
          : textOf(ending.kind),
      measure !== null && `measured ${measured(measure)}`,
      rubric !== "" && `rubric ${rubric}`,
      marks !== undefined && pointsLine(marks),
      turns !== null && plural(turns, "turn"),
    ]).filter((part) => part !== "");
    const valid = ending.outcome === "pass";
    const line = `${task}: ${parts.join("; ")}`;
    return {
      line: [task, line] as const,
      answers:
        answer === undefined
          ? []
          : [{ taskId: task, answer, files, valid, line, contract: under.contract, version: under.task }],
    };
  });
  return {
    lines: new Map(trials.map(({ line }) => line)),
    answers: trials.flatMap(({ answers }) => answers),
  };
}

function buildContext(events: readonly LogEvent[]) {
  const [states, pool, allProposals, sideOf, solves, verdicts] = [
    taskStates(events),
    poolOf(events),
    proposalsOf(events),
    referenceSideOf(events),
    solvesIn(events),
    verdictsOf(events),
  ];
  const proposals = new Map(allProposals.flatMap((p) => (p.taskId === null ? [] : [[p.taskId, p] as const])));
  const drafts = new Map(allProposals.map(({ version, task }) => [version, task]));
  const took = new Map(
    solves.flatMap(({ id, end }) => (isNumber(end?.turns) ? [[id, end.turns] as const] : [])),
  );
  const allReports = lastReports(events, "all");
  const met = new Map<string, string | null>();
  const [pairsBySession, answered, byPair] = [
    new Map<string, Paired[]>(),
    new Map<string, TaskSolveStats>(),
    new Map<Paired, TaskSolveStats>(),
  ];
  for (const report of allReports) {
    const side = sideOf(report);
    if (side === null) continue;
    met.set(report.session, asString(report.data[side]));
    const pairs: Paired[] = pairsReported(events, report).map(
      ({ task, old, fresh, solves: s, objective, marked }) => ({
        task,
        old,
        fresh,
        ...keyIfDefined("solves", s),
        ...keyIfDefined("marked", marked),
        ...keyIfDefined("objective", objective && { ...objective, [side === "old" ? "fresh" : "old"]: [] }),
      }),
    );
    pairsBySession.set(report.session, pairs);
    for (const pair of pairs) {
      const valid = (pair.solves?.[side] ?? []).filter((_, nth) => pair[side][nth] === true);
      const checkers = valid.flatMap((s) => verdicts.get(s)?.checker ?? []);
      const stats: TaskSolveStats = {
        passed: valid.length,
        attempted: pair[side].length,
        turns: valid.flatMap((s) => took.get(s) ?? []),
        measures:
          pair.marked === undefined
            ? checkers.flatMap((c) => objectiveOf(c) ?? [])
            : (pair.objective?.[side] ?? []).filter(isNumber),
        marked: pair.marked !== undefined,
        itemMeans: meanByItem(checkers.flatMap((c) => Object.entries(scoresOf(c) ?? {}))),
        spread: spreadApart(pair, side),
      };
      answered.set(pair.task, stats);
      byPair.set(pair, stats);
    }
  }
  const setting = eventsOf(events, "campaign.setting").at(-1)?.event.data;
  const standing = standingOf(events) ?? starterIn(events);
  return {
    events,
    drafts,
    proposals,
    states,
    pool,
    sideOf,
    reports: allReports.filter(({ data }) => data.ladder !== true),
    pairsOf: (report: ComparisonReport) =>
      pairsBySession.get(report.session) ?? pairsReported(events, report),
    byPair,
    answered,
    ...tracesAndFaults(
      events,
      (comparison) => met.get(comparison ?? "") ?? standing,
      ranUnder(events, solves),
      verdicts,
    ),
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
  if (!["reference-all", "reference-partial", "practice"].includes(block))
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
  const [turns, measures] = [asc(ans.turns).join(", "), asc(ans.measures).map(measured).join(", ")];
  return keep([
    turns !== "" && `in ${turns}${ctx.budget === undefined ? "" : ` of ${String(ctx.budget)}`} turns`,
    measures !== "" && `${ans.marked ? "scored" : "measured"} ${measures}`,
    rubric !== "" && `rubric ${rubric}`,
    measures !== "" && !ans.marked && best !== undefined && `author ${measured(best)}`,
  ]);
}

function collectTaskRows(
  ctx: RecordContext,
  tasks: readonly Pick<Task, "taskId" | "family">[],
  compared: ReadonlySet<string> | null,
) {
  const { proposals, states, pool, answered, faulted, flagged, referenceTraces } = ctx;
  const [lines, heldIdByVersion] = [new Map<string, string[]>(), new Map<string, string>()];
  const [heldFamilies, metricRows]: [string[], JsonObject[]] = [[], []];
  const frontier = new Set(pool.frontier);
  for (const { taskId, family } of tasks) {
    const version = proposals.get(taskId)?.version ?? "";
    const state = states.get(version);
    const inFrontier = state === "held" && frontier.has(version);
    if (inFrontier) heldFamilies.push(family);
    if (state === "held") heldIdByVersion.set(version, taskId);
    if (state === "refused" || compared?.has(version) === false) continue;
    const [ans, fault, flaggedReason] = [answered.get(version), faulted.get(taskId), flagged.get(version)];
    const block: keyof typeof BLOCKS =
      state === "released"
        ? "practice"
        : state === "disputed"
          ? "faulted"
          : (pool.outcomes.get(version) ?? "new");
    const practised = block === "practice";
    const plain = ["earlier-reference", "faulted"].includes(block);
    const heading = BLOCKS[block];
    pushTo(
      lines,
      heading,
      keep([
        `${taskId} (${family})`,
        ...(plain ? [] : rowDetail(block, version, ans, ctx)),
        practised && ans !== undefined && `reference passed ${ratio(ans.passed, ans.attempted)} attempts`,
        fault !== undefined && `check fault: ${[...fault].join(", ")}`,
        !plain && !practised && flaggedReason !== undefined && `flagged by ref: ${flaggedReason}`,
      ]).join("; "),
    );
    metricRows.push({
      taskId,
      family,
      state: state ?? UNK,
      inDrawPool: inFrontier,
      outcome: heading,
      feasible: pool.referenceFeasible.has(version),
      turns: ans?.turns ?? [],
      measures: ans?.measures ?? [],
      itemMeans: ans?.itemMeans ?? {},
      bestAuthor: pool.bests.get(version) ?? null,
      referenceTrace: referenceTraces.get(version) ?? null,
      ...(fault === undefined ? {} : { faults: [...fault] }),
      ...keyIfDefined("flaggedReason", flaggedReason),
    });
  }
  return { lines, metricRows, heldIdByVersion, heldFamilies };
}

function supplyHealthLines(
  events: readonly LogEvent[],
  ctx: RecordContext,
  { heldIdByVersion, heldFamilies }: ReturnType<typeof collectTaskRows>,
  liveObjective?: Objective,
): string[] {
  const { pool, target } = ctx;
  const live = liveObjective === undefined ? null : measuredFrontier(events, liveObjective, target);
  const ready =
    live === null
      ? pool.frontier.length
      : pool.frontier.filter((version) => live.standing.has(version)).length;
  const pending = live === null ? 0 : pool.frontier.filter((version) => !live.tried.has(version)).length;
  const request =
    ready < target
      ? ""
      : " Target met, and now the best part! Read all tasks again as a quick, capable colleague would. Which new kind of work could they finish in full without one hard thought, and which returning job could they hand in carelessly without a loss? Replace the weakest with `update_taskset` while proposals are left, then call `finish`.";
  const highVariance = [...heldIdByVersion].flatMap(([v, id]) =>
    pool.outcomes.get(v) === "reference-all" && ctx.answered.get(v)?.spread === true ? [id] : [],
  );
  const conc = familyConcentration(heldFamilies, target);
  const unseen = [...ctx.states].filter(([v, state]) => state === "held" && !pool.outcomes.has(v)).length;
  return keep([
    `${String(pool.held)} held, ${String(unseen)} without a recorded outcome, ${String(pool.released)} in practice.`,
    pending === 0
      ? `${String(ready)} of ${plural(target, "new task")} ready.${request}`
      : `${String(ready)} of ${plural(target, "new task")} measured (${plural(pending, "plain solve")} in flight).${request}`,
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
  opts: {
    readonly wakeAfter?: number | undefined;
    readonly reviews?: readonly Review[];
    readonly liveObjective?: Objective | undefined;
  } = {},
): HistoryView & { readonly wake?: HistoryView } {
  const ctx = buildContext(events);
  const { drafts, pool, sideOf, reports: currentReports, pairsOf, budget } = ctx;
  const promotion = eventsOf(events, REFERENCE_KINDS).at(-1);
  const { wakeAfter, reviews: reviewList = reviewsOf(events), liveObjective } = opts;
  const [released, families, shown] = [
    releasedFamiliesOf(events),
    familiesOf(events),
    shownFamiliesOf(events),
  ];
  const releasedFamilies = [...released.keys()].filter((family) => !shown.has(family)).toSorted();
  const returning = pool.frontier.filter((version) =>
    released.has(canonicalFamily(families.get(version) ?? "")),
  ).length;
  const full = collectTaskRows(ctx, tasks, null);
  const ofReference = (report: ComparisonReport) => sideOf(report) !== null;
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
  const project = (cut?: number): HistoryView => {
    const later = (from: number) => currentReports.filter(({ index }) => index >= from);
    const collected =
      cut === undefined
        ? full
        : collectTaskRows(ctx, tasks, new Set(later(cut).flatMap(({ data }) => asStrings(data.versions))));
    const selected =
      cut === undefined ? currentReports.filter(ofReference).slice(-1) : later(cut).filter(ofReference);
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
    const health = supplyHealthLines(events, ctx, full, liveObjective).join("\n");
    const reviews = keep([
      active && formatInventory(cut !== undefined),
      health,
      releasedFamilies.length > 0 &&
        `Practised families: ${releasedFamilies.join(", ")}. Tasks in the pool that return to one: ${ratio(returning, pool.frontier.length)}.`,
      shown.size > 0 &&
        `Closed kinds of work, whose points the Builder has read, so the host refuses another task of them: ${[...shown].toSorted().join(", ")}.`,
    ]).join("\n");
    let promoted: string | null = null;
    if (promotion !== undefined && (cut === undefined || promotion.index >= cut)) {
      const on = asRecord(asArray(promotion.event.data.rests)[0])?.comparison;
      promoted = `The reference harness was promoted${isString(on) ? ` on the step of comparison ${on}` : ""}. Prior home files are from the old reference.`;
    }
    const refusedRows = eventsOf(events.slice(cut ?? promotion?.index), "task.gate").flatMap(
      ({ event: { data } }) => {
        const task = isString(data.version) ? drafts.get(data.version) : undefined;
        const news = cut === undefined || data.gate === ROOM_GATE;
        return news && data.outcome === "refused" && isString(data.reason) && task != null
          ? [[data.reason, `${task.taskId} (${task.family})`] as const]
          : [];
      },
    );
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
  const main = project();
  return wakeAfter === undefined ? main : { ...main, wake: project(wakeAfter) };
}
