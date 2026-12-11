/**
 * The solves, turns and calls the detail endpoints show, and what of them each tier may carry. A
 * solve is the kernel's join of its events and its condition (`solvesIn`, `conditionsOf`) with the
 * calls it made since its last start; its ruling is a person's label where a settled report holds
 * one, else the Referee's last finding, withheld where `rulingWithheld` says so. Turns and calls are
 * `traceOf`'s reading, the one the Builder's `read_trace` pages, with a call's result cut for the
 * default tier.
 */
import { eventsOf } from "../../../../src/kernel/log.ts";
import type { Ending } from "../../../../src/kernel/solve.ts";
import type { Solve } from "../../../../src/kernel/solves.ts";
import { traceOf } from "../../../../src/kernel/trace.ts";
import type { TraceRole } from "../../../../src/kernel/trace.ts";
import { asNumber, asString, isString } from "../../../../src/meta/json-shape.ts";
import type { JsonObject } from "../../../../src/meta/json-shape.ts";
import { keyIfDefined } from "../../../../src/meta/optional-key.ts";
import { countBy } from "../../../../src/meta/tally.ts";
import { settledLabels } from "../../../../src/audit/agreement.ts";
import { normalizeRuling } from "../../../../src/kernel/solves.ts";
import type { Ruling } from "../../../../src/audit/auditor.ts";
import type { SolveRow, Tier, ToolCall, Turn } from "../models.ts";
import { conditionsIn, once, practiceIn, rulingWithheld } from "./folds.ts";
import type { Log } from "./folds.ts";
import { movesIn } from "./moves.ts";

/** How much of a call's result an answer carries; the raw event is the exam tier's. */
const RESULT_CHARS = 8000;
const FAIL_KINDS = ["rejected", "wall-ended", "turns-ended", "context-ended", "no-answer"] as const;
const NON_RESULTS = ["provider", "sandbox-crash", "killed", "moved-files", "check", "verifier"] as const;
const EXAM_REASONS: ReadonlySet<string> = new Set(["check", "verifier"]);
const RULINGS = ["solver-fail", "check-defect", "unclear"] as const;
const WITHHELD = "withheld in the default tier: it names what the exam side's checks saw";
const FLAGGED_WITHHELD = "withheld in the default tier: the reason may quote the task";

export const examTier = (tier: Tier): boolean => tier === "exam";

/** A logged ending as the kernel types it, or null where it holds none it can read; a reason naming
 *  a check or the verifier's view of an answer is the exam tier's. */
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

const sidesIn = once(
  (log) =>
    new Map(movesIn(log).flatMap((move) => (move.step === "comparison" ? [[move.id, move] as const] : []))),
);

const labelsIn = once(({ events }) => settledLabels(events));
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

/** What stands of a solve's rejection, who said it and why; null where nobody has ruled. */
export function rulingOf(
  log: Log,
  solve: string,
): { readonly ruling: Ruling; readonly by: "referee" | "host" | "label"; readonly reason: string } | null {
  const label = labelsIn(log).get(solve);
  if (label !== undefined) {
    return { ruling: label, by: "label", reason: "a person's label, which stands over the ruling" };
  }
  const finding = findingsIn(log).get(solve);
  const normalized = normalizeRuling(finding?.ruling);
  const ruling = RULINGS.find((each) => each === normalized);
  if (finding === undefined || ruling === undefined) return null;
  // The host rules what needs no reading and meters nothing; a reader's finding carries its probes'
  // rows and what it billed (`referee`, `src/audit/auditor.ts`).
  return {
    ruling,
    by: Object.hasOwn(finding, "probeRows") ? "referee" : "host",
    reason: isString(finding.reason) ? finding.reason : "",
  };
}

function sideOf(
  log: Log,
  id: string,
  { comparison, harness }: { readonly comparison: string | null; readonly harness: string },
): SolveRow["side"] {
  const sides = comparison === null ? undefined : sidesIn(log).get(comparison);
  if (sides === undefined) return practiceIn(log).has(id) ? "practice" : "other";
  if (harness === sides.fresh) return "fresh";
  return harness === sides.old ? "old" : "other";
}

export function solveRow(log: Log, solve: Solve, tier: Tier): SolveRow {
  const under = conditionsIn(log).get(solve.condition);
  const task = under?.task ?? "";
  const harness = under?.harness ?? "";
  const comparison = asString(solve.start.comparison);
  const ruling =
    examTier(tier) && rulingWithheld(log, solve.id) === null
      ? (rulingOf(log, solve.id)?.ruling ?? null)
      : undefined;
  const { end } = solve;
  return {
    id: solve.id,
    task,
    taskId: asString(solve.start.task),
    harness,
    side: sideOf(log, solve.id, { comparison, harness }),
    comparison,
    ending: endingOf(solve.ending, tier),
    turns: asNumber(end?.turns),
    calls: callsIn(log)[solve.id] ?? 0,
    seconds: asNumber(end?.seconds),
    billed: asNumber(end?.billed),
    ...keyIfDefined("ruling", ruling),
  };
}

function traced(log: Log, role: TraceRole, id: string): { turns: Turn[]; calls: ToolCall[] } {
  const { turns, calls } = traceOf(log.events, role, id);
  return {
    turns: turns.map(({ index, turn, text, stopReason, error, billed }, at) => ({
      index,
      turn: turn ?? at + 1,
      text,
      stopReason,
      error,
      billed,
    })),
    calls: calls.map(({ index, turn, tool, args, isError, text, ms }, at) => ({
      index,
      seq: at + 1,
      turn: turn ?? 0,
      tool,
      args,
      isError,
      // An empty result reads as none, as the Builder's page of a call says it (`callText`).
      result: text === "" ? null : text.slice(0, RESULT_CHARS),
      truncated: text.length > RESULT_CHARS,
      ms,
    })),
  };
}

export const solveTrace = (log: Log, solve: string): { turns: Turn[]; calls: ToolCall[] } =>
  traced(log, "solve", solve);

export const sessionTrace = (
  log: Log,
  session: string,
  seat: "build" | "exam",
): { turns: Turn[]; calls: ToolCall[] } => traced(log, seat, session);
