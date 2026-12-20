import { eachEvent, type EventKind, eventsOf } from "../../../../src/kernel/log.ts";
import type { Ending } from "../../../../src/kernel/solve.ts";
import {
  sessionIdField,
  traced as tracedEvent,
  traceKind,
  type TraceRole,
} from "../../../../src/kernel/trace.ts";
import { asNumber, asString, isString, type JsonObject } from "../../../../src/meta/json-shape.ts";
import { keyIfDefined } from "../../../../src/meta/optional-key.ts";
import { countBy } from "../../../../src/meta/tally.ts";
import { settledLabels } from "../../../../src/audit/agreement.ts";
import { normalizeRuling, type Solve } from "../../../../src/kernel/solves.ts";
import type { Ruling } from "../../../../src/audit/auditor.ts";
import type { SolveRow, Tier, ToolCall, Turn } from "../models.ts";
import { conditionsIn, type Log, once, practiceIn, rulingWithheld } from "./folds.ts";
import { movesIn } from "./moves.ts";

const RESULT_CHARS = 8000;
const FAIL_KINDS = ["rejected", "wall-ended", "turns-ended", "context-ended", "no-answer"] as const;
const NON_RESULTS = ["provider", "sandbox-crash", "killed", "moved-files", "check", "verifier"] as const;
const EXAM_REASONS: ReadonlySet<string> = new Set(["check", "verifier"]);
const RULINGS = ["solver-fail", "check-defect", "unclear"] as const;
const WITHHELD = "withheld in the default tier: it names what the exam side's checks saw";
const FLAGGED_WITHHELD = "withheld in the default tier: the reason may quote the task";

export const examTier = (tier: Tier): boolean => tier === "exam";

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

function traced(path: string, role: TraceRole, id: string): { turns: Turn[]; calls: ToolCall[] } {
  const keep = new Set<EventKind>([traceKind(role, "turn"), traceKind(role, "call")]);
  const field = sessionIdField(role);
  const turns: Turn[] = [];
  const calls: ToolCall[] = [];
  eachEvent(
    path,
    (event, index) => {
      if (event.data[field] !== id) return;
      const found = tracedEvent(event, index);
      if (found?.part === "turn") {
        turns.push({
          index: found.index,
          turn: found.turn ?? turns.length + 1,
          text: found.text,
          stopReason: found.stopReason,
          error: found.error,
          billed: found.billed,
        });
      } else if (found?.part === "call") {
        calls.push({
          index: found.index,
          seq: calls.length + 1,
          turn: found.turn ?? 0,
          tool: found.tool,
          args: found.args,
          isError: found.isError,
          unfinished: found.unfinished,
          result: found.text === "" ? null : found.text.slice(0, RESULT_CHARS),
          truncated: found.text.length > RESULT_CHARS,
          ms: found.ms,
        });
      }
    },
    (kind) => !keep.has(kind),
  );
  return { turns, calls };
}

export const solveTrace = (path: string, solve: string): { turns: Turn[]; calls: ToolCall[] } =>
  traced(path, "solve", solve);

export const sessionTrace = (
  path: string,
  session: string,
  seat: "build" | "exam",
): { turns: Turn[]; calls: ToolCall[] } => traced(path, seat, session);
