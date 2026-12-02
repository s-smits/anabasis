/**
 * Triggers for pass soundness, deliverable capture, practice probing and release, export readiness,
 * Examiner yield and family concentration, compaction and interrupted handover, underpowered
 * no-steps, tool-error friction and billing residuals. They print only counts, digests and session
 * ids, never task text, family names, file paths or hidden values.
 */
import { isUnderpoweredPool, UNDERPOWERED_MAX_TASKS } from "#src/campaign/admission.ts";
import { short } from "#src/campaign/move.ts";
import { draftExpectsDeliverables } from "#src/examiner/draft.ts";
import { DELIVERABLES, manifestOf } from "#src/kernel/answer-files.ts";
import { costLine } from "#src/kernel/meter.ts";
import { familyConcentration } from "#src/kernel/reports.ts";
import { isHighToolErrorRate } from "#src/kernel/trace.ts";
import { asRecord, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { countBy } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import { passAgreement, settledPassLabels } from "#src/audit/agreement.ts";
import { unpricedCompactions } from "./epoch-spend.ts";
import {
  EXAM_END,
  emitIf,
  heavyPracticeByBuild,
  type Index,
  items,
  percent,
  share,
  tallyOf,
  text,
  type Trigger,
} from "./folds.ts";
import { inheritedPracticeReleases } from "./transfer.ts";

const REPEATED_PRACTICE = 4;
const MAX_SHOWN = 6;
const MIN_FAMILY_POOL = 8;
const MIN_SESSION_FAMILY_POOL = 6;
const UNDERPOWERED_MIN_RUNS = 2;
const RESIDUAL_PCT = 5;
const RESIDUAL_RE = /\(([+-]\d+(?:\.\d+)?)%\)$/u;

/** Human pass-soundness labels recorded on this log (`passAgreement`). */
function passLabelTriggers(log: Index): Trigger[] {
  const summary = passAgreement(settledPassLabels(log.events));
  if (summary.total === 0) return [];
  const rate = summary.wrongRate === null ? "none" : `${(summary.wrongRate * 100).toFixed(1)}%`;
  return emitIf(
    true,
    "PASSES LABELLED",
    `${plural(summary.total, "labelled pass")}: sound ${String(summary.counts.sound)}, wrong ${String(summary.counts.wrong)}, unclear ${String(summary.counts.unclear)}; wrong rate ${rate} (${share(summary.counts.wrong, summary.decided)} decided); bar ${summary.clears ? "clears" : "unmet"}`,
  );
}

function deliverableTriggers(log: Index): Trigger[] {
  const verdicts = log.of("verdict");
  let [withFiles, totalFiles, maxBytes, atBound] = [0, 0, 0, 0];
  for (const data of verdicts) {
    if (data.files === undefined) continue;
    const files = manifestOf(data.files);
    if (files.length === 0) continue;
    withFiles += 1;
    totalFiles += files.length;
    const bytes = files.reduce((sum, entry) => sum + entry.bytes, 0);
    if (bytes > maxBytes) maxBytes = bytes;
    if (files.length >= DELIVERABLES.count || bytes >= DELIVERABLES.bytes) atBound += 1;
  }
  const draftUsesFiles = draftExpectsDeliverables(log.events);
  return [
    ...emitIf(
      withFiles > 0,
      "DELIVERABLES CAPTURED",
      `${share(withFiles, verdicts.length)} verdicts carried ${plural(totalFiles, "file")} (max ${String(maxBytes)} bytes; ${String(atBound)} at capture bound)`,
    ),
    ...emitIf(
      withFiles === 0 && draftUsesFiles && verdicts.length > 0,
      "NO DELIVERABLES CAPTURED",
      `drafted exam references deliverables but 0 of ${plural(verdicts.length, "verdict")} carried files`,
    ),
  ];
}

/** Repeated single-task practice probing, and pre-promotion tasks released after promotion. */
function practiceSignalTriggers(log: Index): Trigger[] {
  const repeated = heavyPracticeByBuild(log, REPEATED_PRACTICE).flatMap(({ build, heavy }) =>
    heavy.length === 0
      ? []
      : [
          `${build.session}: ${heavy
            .slice(0, MAX_SHOWN)
            .map(([version, times]) => `${short(version)} (${String(times)})`)
            .join(", ")}${heavy.length > MAX_SHOWN ? ` +${String(heavy.length - MAX_SHOWN)} more` : ""}`,
        ],
  );
  const inherited = inheritedPracticeReleases(log.events).map(short);
  return [
    ...emitIf(
      repeated.length > 0,
      "PRACTICE CONCENTRATION",
      `tasks practised ${String(REPEATED_PRACTICE)}+ times in one session: ${repeated.join("; ")}`,
    ),
    ...emitIf(
      inherited.length > 0,
      "PRE-PROMOTION PRACTICE RELEASED",
      `${plural(inherited.length, "pre-promotion task")} released after a promotion: ${inherited.slice(0, MAX_SHOWN).join(" ")}`,
    ),
  ];
}

function exportTriggers(log: Index): Trigger[] {
  const promoted = log.of("harness.promoted").map((data) => short(text(data.harness)));
  const built = new Set(
    log.compared.flatMap(({ own }) => {
      const fresh = text(own.fresh);
      return fresh !== "" && fresh !== text(own.old) && fresh !== text(own.starter) ? [short(fresh)] : [];
    }),
  );
  return emitIf(
    promoted.length > 0 || built.size > 0,
    "BUILT HARNESS FOR EXPORT",
    `${String(promoted.length)} promoted ${promoted.length === 1 ? "harness" : "harnesses"} (${promoted.join(", ") || "none"}), ${plural(built.size, "compared candidate")}`,
  );
}

function examinerSignalTriggers(log: Index): Trigger[] {
  const proposedBy = countBy(
    log.of("task.proposed").filter((data) => isString(data.session)),
    (data) => text(data.session),
  );
  const zeroYield = log.of(EXAM_END).flatMap((data) => {
    const session = text(data.session);
    const held = items(data.held).length;
    if (held > 0) return [];
    const proposed = proposedBy[session] ?? 0;
    return [`${session} (${text(data.ended) || "ended"}, ${String(proposed)} proposed)`];
  });
  const familyOf = new Map<string, string>();
  for (const data of log.of("task.proposed")) {
    const version = text(data.version);
    const task = asRecord(data.task);
    const family = text(task?.family) || text(data.family);
    if (version !== "" && family !== "") familyOf.set(version, family);
  }
  const run = familyConcentration(
    log.held.map((version) => familyOf.get(version)),
    MIN_FAMILY_POOL,
  );
  const sessionConcentrated = log.of(EXAM_END).flatMap((data) => {
    const session = text(data.session) || "x-?";
    const held = items(data.held).filter(isString);
    const conc = familyConcentration(
      held.map((version) => familyOf.get(version)),
      MIN_SESSION_FAMILY_POOL,
    );
    return conc.concentrated
      ? [
          `${session} ${share(conc.top, held.length)} (${String(conc.distinct)} ${conc.distinct === 1 ? "family" : "families"})`,
        ]
      : [];
  });
  const familyParts = [
    ...(run.concentrated
      ? [
          `largest family holds ${share(run.top, log.held.length)} held tasks across ${String(run.distinct)} ${run.distinct === 1 ? "family" : "families"}`,
        ]
      : []),
    ...(sessionConcentrated.length > 0 ? [`by session: ${sessionConcentrated.join("; ")}`] : []),
  ];
  return [
    ...emitIf(zeroYield.length > 0, "EXAMINER ZERO YIELD", zeroYield.join("; ")),
    ...emitIf(familyParts.length > 0, "FAMILY CONCENTRATION", familyParts.join("; ")),
  ];
}

/** Repeated candidate no-steps scored on 10 or fewer tasks, which burn stop-rule patience. */
function underpoweredTriggers(log: Index): Trigger[] {
  const small = log.compared.flatMap(({ session, own, last }) => {
    if (text(last.reading) !== "no-step" || own.fresh === own.starter || own.old === own.fresh) return [];
    const scored = tallyOf(last.scored);
    if (scored === null) return [];
    const tasks = scored.wins + scored.losses + scored.ties;
    return isUnderpoweredPool(tasks) ? [`${session} (${String(tasks)} tasks)`] : [];
  });
  return emitIf(
    small.length >= UNDERPOWERED_MIN_RUNS,
    "UNDERPOWERED NO-STEPS",
    `${plural(small.length, "candidate no-step")} scored <= ${String(UNDERPOWERED_MAX_TASKS)} tasks: ${small.join("; ")}`,
  );
}

/** Comparison arms whose solver tool calls exceed a 20% error rate. */
function toolErrorTriggers(log: Index): Trigger[] {
  const high = log.compared.flatMap(({ session, own, scoring }) => {
    const checkSide = (label: string, harness: JsonValue | undefined) => {
      const side = scoring.filter((solve) => solve.harness === harness);
      const calls = side.reduce((sum, solve) => sum + solve.calls.length, 0);
      const errors = side.reduce((sum, solve) => sum + solve.errors, 0);
      return isHighToolErrorRate(errors, calls)
        ? [`${session} ${label}: ${share(errors, calls)} calls (${percent(errors / calls)})`]
        : [];
    };
    return [...checkSide("reference", own.old), ...checkSide("new", own.fresh)];
  });
  return emitIf(high.length > 0, "HIGH TOOL ERROR RATE", high.join("; "));
}

/** A billing residual over 5% between the local meter and backend totals, or open unpriced compactions. */
function billingTriggers(log: Index): Trigger[] {
  const line = costLine(log.events);
  const match = RESIDUAL_RE.exec(line);
  const pct = match === null ? 0 : Math.abs(Number(match[1]));
  const unpriced = unpricedCompactions(log.events, log.traces);
  const parts = [
    ...(pct > RESIDUAL_PCT ? [line] : []),
    ...(unpriced > 0 ? [`${plural(unpriced, "open compaction")} with 0 locally priced usage`] : []),
  ];
  return emitIf(parts.length > 0, "BILLING RESIDUAL", parts.join("; "));
}

export function signalTriggers(log: Index): Trigger[] {
  return [
    ...passLabelTriggers(log),
    ...deliverableTriggers(log),
    ...practiceSignalTriggers(log),
    ...exportTriggers(log),
    ...examinerSignalTriggers(log),
    ...underpoweredTriggers(log),
    ...toolErrorTriggers(log),
    ...billingTriggers(log),
  ];
}
