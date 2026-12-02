/**
 * Campaign conduct and health triggers: endings, operator words, draft/launch/order integrity,
 * pass soundness, deliverables, practice probing, Examiner yield/concentration, underpowered
 * no-steps, tool errors, and billing residuals.
 */
import { passAgreement, settledPassLabels } from "#src/audit/agreement.ts";
import { isUnderpoweredPool, UNDERPOWERED_MAX_TASKS } from "#src/campaign/admission.ts";
import { short } from "#src/campaign/move.ts";
import { ANSWERED, PAUSE, pendingSignals } from "#src/campaign/signal.ts";
import { draftExpectsDeliverables } from "#src/examiner/draft.ts";
import { DELIVERABLES, manifestOf } from "#src/kernel/answer-files.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { costLine } from "#src/kernel/meter.ts";
import { familyConcentration } from "#src/kernel/reports.ts";
import { isHighToolErrorRate } from "#src/kernel/trace.ts";
import { asRecord, isNumber, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { countBy } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import type { Receipt } from "../runs/receipt.ts";
import { inheritedPracticeReleases } from "./climb.ts";
import { unpricedCompactions } from "./execution.ts";
import {
  emitIf,
  EXAM_END,
  fired,
  heavyPracticeByBuild,
  type Index,
  items,
  percent,
  share,
  tally,
  tallyOf,
  text,
  type Trigger,
} from "./folds.ts";

const REPEATED_PRACTICE = 4;
const MAX_SHOWN = 6;
const MIN_FAMILY_POOL = 8;
const MIN_SESSION_FAMILY_POOL = 6;
const UNDERPOWERED_MIN_RUNS = 2;
const RESIDUAL_PCT = 5;
const RESIDUAL_RE = /\(([+-]\d+(?:\.\d+)?)%\)$/u;

function moveTriggers(log: Index): Trigger[] {
  const last = log.events.length - 1;
  const endings = log.events.flatMap(({ kind, data }, index) =>
    kind === "campaign.ended" && index < last ? [`${text(data.ending)} at event ${String(index)}`] : [],
  );
  const words = log.events.filter(({ kind }) => kind === "campaign.word");
  const said = ({ data }: LogEvent): string =>
    data.word === PAUSE && isString(data.why) ? `${PAUSE} (${data.why})` : text(data.word);
  const owed = words.filter(({ data }) => ANSWERED.some((each) => each === data.word)).length;
  return [
    ...emitIf(endings.length > 0, "ENDED AND WENT ON", endings.join("; ")),
    ...emitIf(
      words.length > 0,
      "OPERATOR WORDS",
      `${tally(countBy(words, said))}; of the words a move answers, ${share(owed - pendingSignals(log.events).length, owed)} acted on`,
    ),
  ];
}

function draftTriggers(log: Index): Trigger[] {
  const drafted = log.of("exam.drafted");
  if (drafted.length === 0) return [];
  const sessions = log.of("draft.finished").map((data) => {
    const measured = asRecord(data.measurement)?.status;
    return `${text(data.session)} ${text(data.ended)} after ${plural(isNumber(data.tries) ? data.tries : 0, "attempt")}${isString(measured) ? `, measurement ${measured}` : ""}`;
  });
  return [
    fired(
      "EXAM DRAFTED",
      `${plural(drafted.length, "draft")} recorded; ${sessions.join("; ") || "no drafting session ended"}`,
    ),
  ];
}

function launchTriggers(log: Index, launches: readonly Receipt[]): Trigger[] {
  if (launches.length === 0) {
    return emitIf(
      log.of("campaign.opened").length > 0,
      "NO LAUNCH RECEIPT",
      "a campaign command opened this log and no receipt lies beside it",
    );
  }
  const commits = new Set(launches.map((launch) => launch.commit.slice(0, 8)));
  const dirty = launches.filter((launch) => launch.dirty).length;
  const logins = new Set(launches.map((launch) => launch.login ?? "unnamed"));
  const buns = new Set(launches.map((launch) => launch.bun ?? "unrecorded"));
  const pythons = new Set(
    launches.flatMap(({ python }) => python ?? []).map((python) => JSON.stringify(python)),
  );
  return emitIf(
    launches.length > 1 || dirty > 0,
    "LAUNCHES",
    `${String(launches.length)} launch${launches.length === 1 ? "" : "es"} at ${plural(commits.size, "commit")} (${[...commits].join(", ")}), ${String(dirty)} from a dirty tree, under ${plural(logins.size, "login")}, ${plural(buns.size, "Bun version")} and ${plural(pythons.size, "recorded Python")} for the solver`,
  );
}

function orderTriggers(log: Index): Trigger[] {
  const backwards = log.events.filter(
    (event, index) => index > 0 && event.at < (log.events[index - 1]?.at ?? ""),
  );
  const started = new Set(log.of("solve.started").map((data) => text(data.solve)));
  const orphans = log.of("solve.finished").filter((data) => !started.has(text(data.solve)));
  const twice = Object.entries(countBy(log.of("comparison.started"), (data) => text(data.session))).filter(
    ([, times]) => times > 1,
  );
  const said = [
    ...(backwards.length > 0 ? [`${plural(backwards.length, "event")} stamped before the one above it`] : []),
    ...(orphans.length > 0 ? [`${plural(orphans.length, "solve")} finished with no start`] : []),
    ...(twice.length > 0 ? [`comparison started twice: ${twice.map(([id]) => id).join(", ")}`] : []),
  ];
  return emitIf(said.length > 0, "LOG OUT OF ORDER", said.join("; "));
}

export function runTriggers(log: Index, launches: readonly Receipt[]): Trigger[] {
  const refused = log.of("referee.refused");
  return [
    ...emitIf(
      refused.length > 0,
      "RULINGS REFUSED",
      tally(countBy(refused, (data) => text(asRecord(data.asked)?.ruling))),
    ),
    ...moveTriggers(log),
    ...draftTriggers(log),
    ...launchTriggers(log, launches),
    ...orderTriggers(log),
  ];
}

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
