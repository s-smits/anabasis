import { settledLabels } from "../../../../src/audit/agreement.ts";
import type { Ruling } from "../../../../src/audit/auditor.ts";
import { fixedIn, predicted, type Report, reported } from "../../../../src/campaign/comparison.ts";
import { decidedBy, type DecidingFactor, testedSet } from "../../../../src/kernel/compare.ts";
import { conditionsOf } from "../../../../src/kernel/condition.ts";
import { eachEvent, eventsOf, readEventAt } from "../../../../src/kernel/log.ts";
import type { Ending } from "../../../../src/kernel/solve.ts";
import {
  normalizeRuling,
  type Ran,
  type Solve,
  solvesIn,
  verdictsOf,
} from "../../../../src/kernel/solves.ts";
import { taskSets } from "../../../../src/kernel/task.ts";
import {
  sessionIdField,
  traced as tracedEvent,
  traceKind,
  type TraceRole,
} from "../../../../src/kernel/trace.ts";
import { blockingOf } from "../../../../src/kernel/verify.ts";
import { asNumber, asString, isString, type JsonObject } from "../../../../src/meta/json-shape.ts";
import { keyIfDefined } from "../../../../src/meta/optional-key.ts";
import { countBy } from "../../../../src/meta/tally.ts";
import {
  isRejection,
  type Move,
  type MoveDetail,
  type Outcome,
  type Query,
  type ScoredTask,
  type Sensitivity,
  type SolveDetail,
  type SolveRow,
  type Tier,
  type ToolCall,
  type Turn,
} from "../models.ts";
import {
  campaignAt,
  examTier,
  type Log,
  once,
  practiceIn,
  proposalsIn,
  ranIn,
  type Reading,
  rulingWithheld,
  Unanswerable,
} from "./logs.ts";
import { barsIn, movesIn, outcomeOf, ownSolves, pairsIn, steppedOf } from "./moves.ts";

type ComparisonMove = Extract<Move, { readonly step: "comparison" }>;

const RESULT_CHARS = 8000;
const WITHHELD_ORDER = ["report", "label"] as const;
const FAIL_KINDS = ["rejected", "wall-ended", "turns-ended", "context-ended", "no-answer"] as const;
const NON_RESULTS = ["provider", "sandbox-crash", "killed", "moved-files", "check", "verifier"] as const;
const RULINGS = ["solver-fail", "check-defect", "unclear"] as const;
const EXAM_REASONS: ReadonlySet<string> = new Set(["check", "verifier"]);
const WITHHELD = "withheld in the default tier: it names what the exam side's checks saw";
const FLAGGED_WITHHELD = "withheld in the default tier: the reason may quote the task";

const conditionsIn = once(({ events }) => conditionsOf(events));
const labelsIn = once(({ events }) => settledLabels(events));
const solvedIn = once(({ events }) => new Map(solvesIn(events).map((s) => [s.id, s])));
const verdictsIn = once(({ events }) => verdictsOf(events));
const ranByIdIn = once((log) => new Map(ranIn(log).map((s) => [s.id, s])));
const taskIdsIn = once((log) => new Map(proposalsIn(log).map(({ version, taskId }) => [version, taskId])));
const sidesIn = once(
  (log) => new Map(movesIn(log).flatMap((m) => (m.step === "comparison" ? [[m.id, m] as const] : []))),
);
const callsIn = once(({ events }) =>
  countBy(eventsOf(events, "solve.call"), ({ event: { data } }) => (isString(data.solve) ? data.solve : "")),
);
const findingsIn = once(
  ({ events }) =>
    new Map(
      eventsOf(events, "referee.finding").flatMap(({ event: { data } }) =>
        isString(data.solve) ? [[data.solve, data] as const] : [],
      ),
    ),
);
const verdictIndexIn = once(
  ({ events }) =>
    new Map(
      eventsOf(events, "verdict").flatMap(({ index, event: { data } }) =>
        isString(data.solve) ? [[data.solve, index] as const] : [],
      ),
    ),
);

function endingOf(ending: JsonObject | null, tier: Tier): Ending | null {
  if (ending === null) return null;
  const { outcome, kind, reason } = ending;
  const said = isString(reason) ? reason : "";
  if (outcome === "pass") return { outcome };
  if (outcome === "flagged") return { outcome, reason: examTier(tier) ? said : FLAGGED_WITHHELD };
  if (outcome === "fail" && kind === "broken-harness") return { outcome, kind, reason: said };
  const failed = FAIL_KINDS.find((each) => each === kind);
  if (outcome === "fail" && failed !== undefined) return { outcome, kind: failed };
  const non = NON_RESULTS.find((each) => each === kind);
  if (outcome !== "non-result" || non === undefined) return null;
  return { outcome, kind: non, reason: EXAM_REASONS.has(non) && !examTier(tier) ? WITHHELD : said };
}

function rulingOf(
  log: Log,
  solve: string,
): { readonly ruling: Ruling; readonly by: "referee" | "host" | "label"; readonly reason: string } | null {
  const label = labelsIn(log).get(solve);
  if (label !== undefined) {
    return { ruling: label, by: "label", reason: "a person's label, which stands over the ruling" };
  }
  const finding = findingsIn(log).get(solve);
  const ruling = RULINGS.find((each) => each === normalizeRuling(finding?.ruling));
  if (finding === undefined || ruling === undefined) return null;
  return {
    ruling,
    by: Object.hasOwn(finding, "probeRows") ? "referee" : "host",
    reason: isString(finding.reason) ? finding.reason : "",
  };
}

export function solveRow(log: Log, solve: Solve, tier: Tier): SolveRow {
  const under = conditionsIn(log).get(solve.condition);
  const [task, harness, comparison] = [
    under?.task ?? "",
    under?.harness ?? "",
    asString(solve.start.comparison),
  ];
  const sides = comparison === null ? undefined : sidesIn(log).get(comparison);
  const side: SolveRow["side"] =
    sides === undefined
      ? practiceIn(log).has(solve.id)
        ? "practice"
        : "other"
      : harness === sides.fresh
        ? "fresh"
        : harness === sides.old
          ? "old"
          : "other";
  const ruling =
    examTier(tier) && rulingWithheld(log, solve.id) === null
      ? (rulingOf(log, solve.id)?.ruling ?? null)
      : undefined;
  return {
    id: solve.id,
    task,
    taskId: asString(solve.start.task),
    harness,
    side,
    comparison,
    ending: endingOf(solve.ending, tier),
    turns: asNumber(solve.end?.turns),
    calls: callsIn(log)[solve.id] ?? 0,
    seconds: asNumber(solve.end?.seconds),
    billed: asNumber(solve.end?.billed),
    ...keyIfDefined("ruling", ruling),
  };
}

function traced(path: string, role: TraceRole, id: string): { turns: Turn[]; calls: ToolCall[] } {
  const [turnKind, callKind, field] = [
    traceKind(role, "turn"),
    traceKind(role, "call"),
    sessionIdField(role),
  ];
  const [turns, calls]: [Turn[], ToolCall[]] = [[], []];
  eachEvent(
    path,
    (event, index) => {
      if (event.data[field] !== id) return;
      const found = tracedEvent(event, index);
      if (found?.part === "turn") {
        const { part: _p, ...rest } = found;
        turns.push({ ...rest, turn: found.turn ?? turns.length + 1 });
      } else if (found?.part === "call") {
        const { part: _p, text, ...rest } = found;
        calls.push({
          ...rest,
          seq: calls.length + 1,
          turn: found.turn ?? 0,
          result: text === "" ? null : text.slice(0, RESULT_CHARS),
          truncated: text.length > RESULT_CHARS,
        });
      }
    },
    (kind) => kind !== turnKind && kind !== callKind,
  );
  return { turns, calls };
}

function moveNamed(log: Log, named: string): Move {
  const moves = movesIn(log);
  if (/^\d+$/u.test(named)) {
    const at = moves.find((m) => String(m.index) === named);
    if (at === undefined) throw new Unanswerable(404, `no move starts at event ${named} in this campaign`);
    return at;
  }
  const found = moves.filter((m) => m.id === named);
  const [move, ...others] = found;
  if (move === undefined) throw new Unanswerable(404, `no move ${named} in this campaign`);
  if (others.length === 0) return move;
  throw new Unanswerable(
    400,
    `${named} names ${String(found.length)} moves, ${found.map((e) => `the ${e.step} at ${String(e.index)}`).join(" and ")}: name one by its place`,
  );
}

function scoredTasks(log: Log, move: ComparisonMove, tier: Tier): ScoredTask[] {
  const [solves, ids] = [ranByIdIn(log), taskIdsIn(log)];
  const rows = (named: readonly Ran[]) => named.map((s) => solveRow(log, s, tier));
  const byId = (named: readonly string[]) => rows(named.flatMap((id) => solves.get(id) ?? []));
  const scoredTask = (
    task: string,
    outcome: Outcome | null,
    [old, fresh]: readonly [SolveRow[], SolveRow[]],
    carried: DecidingFactor | null = null,
  ): ScoredTask => {
    const reasons = new Set(
      [...old, ...fresh].flatMap((r) => (isRejection(r) ? [rulingWithheld(log, r.id)] : [])),
    );
    return {
      task,
      taskId: ids.get(task) ?? null,
      outcome,
      withheld: WITHHELD_ORDER.find((why) => reasons.has(why)) ?? null,
      carried,
      old,
      fresh,
    };
  };
  const report = reported(log.events, move.id);
  if (report === null) {
    return (fixedIn(log.events, move.id)?.tasks ?? []).map((task) =>
      scoredTask(task, null, [
        rows(ownSolves(log, move.id, task, move.old)),
        rows(ownSolves(log, move.id, task, move.fresh)),
      ]),
    );
  }
  return [
    ...(pairsIn(log).get(move.id) ?? []).map((pair) =>
      scoredTask(
        pair.task,
        outcomeOf(pair),
        [byId(pair.solves?.old ?? []), byId(pair.solves?.fresh ?? [])],
        decidedBy(pair),
      ),
    ),
    ...report.aside.map((task) =>
      scoredTask(task, "aside", [
        rows(ownSolves(log, move.id, task, move.old, move.solves)),
        rows(ownSolves(log, move.id, task, move.fresh, move.solves)),
      ]),
    ),
  ];
}

function sensitivityOf(report: Report): Sensitivity | null {
  const { scored, frontier, valid, noise, families, overlap } = report;
  if (scored === null) return null;
  const untied = Object.values(families ?? {}).map(({ frontier: { wins, losses } }) => wins + losses);
  const test = testedSet(scored, frontier);
  const { wins, losses } = test === null ? { wins: 0, losses: 0 } : steppedOf(test).tally;
  return {
    frontier:
      test?.falseRate === undefined
        ? null
        : { untied: wins + losses, detectable: test.detectable ?? null, falseRate: test.falseRate },
    informative: valid?.informative ?? null,
    unsolved: scored.unsolved,
    flagged: report.flagged.length,
    points: report.points ?? null,
    overlap: overlap === null ? null : { with: overlap.with, tasks: overlap.tasks.length },
    billed: report.billed,
    noise: noise === null ? null : { flips: noise.flips, detectable: noise.detectable ?? null },
    families:
      families === null
        ? null
        : { count: untied.filter((e) => e > 0).length, largest: Math.max(0, ...untied) },
  };
}

export function moveAnswer(reading: Reading, query: Query<"move">): MoveDetail {
  const { found, log, issues } = campaignAt(reading, query.key);
  const [move, { tier }] = [moveNamed(log, query.move), reading];
  if (move.step !== "comparison") {
    const trace =
      move.step === "builder" || examTier(tier)
        ? traced(found.path, move.step === "builder" ? "build" : "exam", move.id)
        : null;
    const solves =
      move.step === "builder"
        ? ranIn(log).flatMap((s) =>
            practiceIn(log).has(s.id) && s.started > move.index && s.started < move.until
              ? [solveRow(log, s, tier)]
              : [],
          )
        : [];
    return {
      tier,
      issues,
      kind: "session",
      move,
      ...keyIfDefined("turns", trace?.turns),
      ...keyIfDefined("calls", trace?.calls),
      solves,
    };
  }
  const bar = barsIn(log).find((e) => e.id === move.id);
  if (bar === undefined) throw new Error(`comparison ${move.id} has no bar`);
  const [fixed, report] = [fixedIn(log.events, move.id), reported(log.events, move.id)];
  return {
    tier,
    issues,
    kind: "comparison",
    move,
    bar,
    terms: {
      old: move.old,
      fresh: move.fresh,
      starter: fixed?.starter ?? null,
      setting: bar.setting,
      solves: move.solves,
      cap: move.cap,
      modelTurns: move.modelTurns,
      objective: fixed?.objective ?? null,
      prediction: predicted(log.events, move.id),
    },
    sensitivity: report === null ? null : sensitivityOf(report),
    tasks: scoredTasks(log, move, tier),
  };
}

export function solveAnswer(reading: Reading, query: Query<"solve">): SolveDetail {
  const { found, log, issues } = campaignAt(reading, query.key);
  const solve = solvedIn(log).get(query.id);
  if (solve === undefined) throw new Unanswerable(404, `no solve ${query.id} in this campaign`);
  const { tier } = reading;
  const [row, then, exam, judged, withheld] = [
    solveRow(log, solve, tier),
    taskSets(log.events, solve.started - 1),
    examTier(tier),
    verdictsIn(log).get(solve.id),
    rulingWithheld(log, solve.id),
  ];
  const practised = then.released.includes(row.task) && practiceIn(log).has(solve.id);
  const [load] = Array.isArray(solve.start.load) ? solve.start.load : [];
  const verdictIdx = exam && judged !== undefined ? verdictIndexIn(log).get(solve.id) : undefined;
  const fullAnswer = verdictIdx === undefined ? undefined : readEventAt(found.path, verdictIdx)?.data.answer;
  return {
    tier,
    issues,
    solve: row,
    heldOut: then.held.includes(row.task),
    withheld: isRejection(row) ? withheld : null,
    model: asString(solve.start.model),
    effort: asString(solve.start.effort),
    load: asNumber(load),
    ...keyIfDefined("trace", exam || practised ? traced(found.path, "solve", solve.id) : undefined),
    ...keyIfDefined(
      "verdict",
      exam
        ? judged === undefined
          ? null
          : {
              kind: judged.kind,
              answer: fullAnswer ?? judged.answer ?? null,
              fault: judged.fault,
              refusedBy: [...blockingOf(judged.checker)],
            }
        : undefined,
    ),
    ...keyIfDefined("ruling", exam && withheld === null ? rulingOf(log, solve.id) : undefined),
  };
}
