/**
 * Campaign conduct, seat continuity, and health triggers: endings, operator words, draft/launch/order
 * integrity, compactions and interrupted handovers, pass soundness, deliverables, practice probing,
 * Examiner yield/concentration, underpowered no-steps, tool errors, and billing residuals.
 */
import { passAgreement, settledPassLabels } from "#src/audit/agreement.ts";
import { short } from "#src/campaign/move.ts";
import { ANSWERED, PAUSE, pendingSignals } from "#src/campaign/signal.ts";
import { draftExpectsDeliverables } from "#src/examiner/draft.ts";
import { COMPACTED_OPENING_CUE } from "#src/builder/tools.ts";
import { type EventKind, eventsOf, type LogEvent } from "#src/kernel/log.ts";
import { costLine, roleOf, type Span, spansOf, spendOf, unionMs, waitsOf } from "#src/kernel/meter.ts";
import { AT_A_LIMIT, familyConcentration } from "#src/kernel/reports.ts";
import { isUnderpoweredPool, MIN_POWERED_TASKS } from "#src/kernel/size.ts";
import { deliverablesSummary } from "#src/kernel/solves.ts";
import {
  type Call,
  degradations,
  isHighToolErrorRate,
  type Traced,
  tracesIn,
  type Turn,
  unpricedCompactions,
} from "#src/kernel/trace.ts";
import { HOUR_MS, MINUTE_MS } from "#src/meta/clock.ts";
import { asRecord, isNumber, isString, type JsonObject, type JsonValue } from "#src/meta/json-shape.ts";
import { countBy, median } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import type { Receipt } from "../runs/receipt.ts";
import { firstComparisonDelay } from "../runs/view.ts";
import { inheritedPracticeReleases } from "./climb.ts";
import {
  type Compared,
  emitIf,
  EXAM_END,
  fired,
  heavyPracticeByBuild,
  type Index,
  indexOf,
  items,
  measured,
  percent,
  share,
  type Solve,
  strings,
  tally,
  tallyOf,
  text,
  type Trigger,
} from "./folds.ts";

const NOT_RECORDED = "not recorded";
const REREAD_WINDOW = 3;
const END_KINDS: readonly EventKind[] = [
  "build.finished",
  "exam.finished",
  "draft.finished",
  "solve.finished",
];
const REPEATED_PRACTICE = 4;
const MAX_SHOWN = 6;
const MIN_FAMILY_POOL = 8;
const MIN_SESSION_FAMILY_POOL = 6;
const UNDERPOWERED_MIN_RUNS = 2;
const UNDERPOWERED_DETECTABLE = 0.86;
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
    const status = asRecord(data.measurement)?.status;
    return `${text(data.session)} ${text(data.ended)} after ${plural(isNumber(data.tries) ? data.tries : 0, "attempt")}${isString(status) ? `, measurement ${status}` : ""}`;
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
  const { verdicts, withFiles, totalFiles, maxBytes, atBound } = deliverablesSummary(log.events);
  const draftUsesFiles = draftExpectsDeliverables(log.events);
  return [
    ...emitIf(
      withFiles > 0,
      "DELIVERABLES CAPTURED",
      `${share(withFiles, verdicts)} verdicts carried ${plural(totalFiles, "file")} (max ${String(maxBytes)} bytes; ${String(atBound)} at capture bound)`,
    ),
    ...emitIf(
      withFiles === 0 && draftUsesFiles && verdicts > 0,
      "NO DELIVERABLES CAPTURED",
      `drafted exam references deliverables but 0 of ${plural(verdicts, "verdict")} carried files`,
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
    const raw = asRecord(last.scored);
    const det = raw !== null && "detectable" in raw ? raw.detectable : undefined;
    const tasks = scored.wins + scored.losses + scored.ties;
    if (det === undefined) return isUnderpoweredPool(tasks) ? [`${session} (${String(tasks)} tasks)`] : [];
    const untied = `${String(scored.wins + scored.losses)}/${String(tasks)} untied`;
    if (det === null) return [`${session} (unpowered, ${untied})`];
    return isNumber(det) && det > UNDERPOWERED_DETECTABLE
      ? [`${session} (detectable ${percent(det)}, ${untied})`]
      : [];
  });
  return emitIf(
    small.length >= UNDERPOWERED_MIN_RUNS,
    "UNDERPOWERED NO-STEPS",
    `${plural(small.length, "candidate no-step")} underpowered (detectable > ${percent(UNDERPOWERED_DETECTABLE)}, unpowered, or legacy <= ${String(MIN_POWERED_TASKS - 1)} tasks): ${small.join("; ")}`,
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

function rereadAfter(
  traces: readonly Traced[],
  seat: string,
  id: string,
  after: number,
  until = Infinity,
): "yes" | "no" | "end" {
  const next = traces.filter(
    (each): each is Call =>
      each.part === "call" &&
      each.seat === seat &&
      each.id === id &&
      each.index > after &&
      each.index < until,
  );
  if (next.length === 0) return "end";
  const firstTurn = next[0]?.turn ?? null;
  const window = next.filter(
    (call, offset) => offset < REREAD_WINDOW || (firstTurn !== null && call.turn === firstTurn),
  );
  return window.some((call) => call.tool === "read_opening" || call.text.includes(COMPACTED_OPENING_CUE))
    ? "yes"
    : "no";
}

function endBilled(events: readonly LogEvent[], seat: string, id: string): number | null | undefined {
  const want = `${seat}.finished`;
  const end = eventsOf(events, END_KINDS).findLast(
    ({ event: { kind, data } }) => kind === want && (data.session === id || data.solve === id),
  );
  if (end === undefined) return undefined;
  return isNumber(end.event.data.billed) ? end.event.data.billed : null;
}

function compactionSection(events: readonly LogEvent[], traces: readonly Traced[]): string[] {
  const compactions = traces.filter((each) => each.part === "compacted");
  if (compactions.length === 0) return ["compactions: none on record"];
  const bySeat = Map.groupBy(compactions, ({ seat, id }) => `${seat}:${id}`);
  const annotated = compactions.map((each) => {
    const until = bySeat.get(`${each.seat}:${each.id}`)?.find(({ index }) => index > each.index)?.index;
    return {
      each,
      reread: each.seat === "solve" ? "n/a" : rereadAfter(traces, each.seat, each.id, each.index, until),
    };
  });
  const lines = annotated.map(({ each, reread }) => {
    const data: JsonObject = events[each.index]?.data ?? {};
    const tokens = isNumber(data.tokensBefore) ? data.tokensBefore.toLocaleString("en-US") : NOT_RECORDED;
    const seconds = isNumber(data.seconds) ? data.seconds.toFixed(0) : NOT_RECORDED;
    const error = isString(data.error) ? data.error.slice(0, 80) : "none";
    const usages = Array.isArray(data.usages) ? String(data.usages.length) : NOT_RECORDED;
    return `  line ${String(each.index + 1)} ${each.seat} ${each.id}: ${tokens} tok, ${seconds} s, err ${error}, ${usages} usages ($${each.billed.toFixed(2)}), read_opening<=3: ${reread}`;
  });
  const totals = [...Map.groupBy(annotated, ({ each: { seat, id } }) => `${seat} ${id}`)].map(
    ([name, own]) => {
      const [seat = "", id = ""] = name.split(" ");
      const sum = own.reduce((total, { each }) => total + each.billed, 0);
      const missed = own.filter(({ reread }) => reread === "no").length;
      const ended = endBilled(events, seat, id);
      const end =
        ended === undefined
          ? "no end"
          : ended === null
            ? `end billed ${NOT_RECORDED}`
            : `end billed $${ended.toFixed(2)}`;
      const missedNote = missed === 0 ? "" : `, ${String(missed)} missed read_opening`;
      return `${id} (${seat}): ${plural(own.length, "compaction")} ($${sum.toFixed(2)}${missedNote}; ${end})`;
    },
  );
  return [...totals, ...lines];
}

function examinerContinuity(events: readonly LogEvent[]): string[] {
  const finished = new Map(
    eventsOf(events, "exam.finished").flatMap(({ index, event: { data } }) =>
      isString(data.session)
        ? [[data.session, { index, ended: isString(data.ended) ? data.ended : NOT_RECORDED }] as const]
        : [],
    ),
  );
  const starts = eventsOf(events, "exam.started").flatMap(({ index, event: { data } }) =>
    isString(data.session)
      ? [
          {
            session: data.session,
            conversation: isString(data.conversation) ? data.conversation : data.session,
            index,
            end: finished.get(data.session),
          },
        ]
      : [],
  );
  const promotions = eventsOf(events, "harness.promoted").map(({ index }) => index);
  return [...Map.groupBy(starts, ({ conversation }) => conversation)].flatMap(([conversation, asks]) => {
    if (asks.length < 2 && asks.every(({ end }) => end === undefined || end.ended === "finished")) return [];
    const first = asks[0]?.index ?? 0;
    const last = asks.at(-1)?.end?.index ?? events.length;
    const crossed = promotions.filter((at) => at > first && at < last).length;
    const nonFinished = asks.filter(({ end }) => end !== undefined && end.ended !== "finished");
    const badNote =
      nonFinished.map(({ session, end }) => `${session} ${end?.ended ?? "open"}`).join(", ") ||
      "all finished";
    const latest = asks.at(-1)?.session ?? conversation;
    return [
      `${latest} (exam conversation ${conversation}): ${plural(asks.length, "ask")} (${asks.map(({ session }) => session).join(" -> ")}), crossed ${plural(crossed, "promotion")}, ${badNote}`,
    ];
  });
}

function handoverSection(events: readonly LogEvent[]): string[] {
  const ends = new Map(
    eventsOf(events, "build.finished").flatMap(({ event: { data } }) =>
      isString(data.session) ? [[data.session, data] as const] : [],
    ),
  );
  const starts = eventsOf(events, "build.started").flatMap(({ event: { data } }) =>
    isString(data.session)
      ? [{ session: data.session, parent: isString(data.parent) ? data.parent.slice(0, 8) : "-" }]
      : [],
  );
  const handovers = starts.slice(1).flatMap((build, index) => {
    const prev = starts[index];
    if (prev === undefined) return [];
    const prevEnd = ends.get(prev.session);
    const ended =
      prevEnd === undefined ? "unfinished" : isString(prevEnd.ended) ? prevEnd.ended : NOT_RECORDED;
    if (ended === "finished") return [];
    const prevTurns = isNumber(prevEnd?.turns) ? `${String(prevEnd.turns)} turns` : "turns n/a";
    return [
      `${build.session} (interrupted handover): opened after ${prev.session} (${ended}, ${prevTurns}) on parent ${build.parent} (prev parent ${prev.parent})`,
    ];
  });
  return handovers.length === 0 ? ["handovers: every Builder predecessor finished cleanly"] : handovers;
}

export function continuityTriggers(log: Index): Trigger[] {
  const compactions = log.traces.filter((each) => each.part === "compacted");
  const buildGroups = Map.groupBy(
    compactions.filter((each) => each.seat === "build"),
    ({ id }) => id,
  );
  const buildTurns = countBy(log.of("build.turn"), (data) => text(data.session));
  const buildLines = log.builds.flatMap(({ session }) => {
    const rows = buildGroups.get(session) ?? [];
    if (rows.length === 0) return [];
    const opened = rows.filter(
      (each, offset) =>
        rereadAfter(log.traces, "build", session, each.index, rows[offset + 1]?.index) === "yes",
    ).length;
    return [
      `${session}: ${plural(rows.length, "compaction")} in ${plural(buildTurns[session] ?? 0, "turn")}, read_opening ${String(opened)}`,
    ];
  });
  const examGroups = Map.groupBy(
    compactions.filter((each) => each.seat === "exam" || each.seat === "draft"),
    ({ seat, id }) => `${seat}:${id}`,
  );
  const examLines = [...examGroups].map(([key, rows]) => {
    const [seat = "", id = ""] = key.split(":");
    const opened = rows.filter(
      (each, offset) => rereadAfter(log.traces, seat, id, each.index, rows[offset + 1]?.index) === "yes",
    ).length;
    return `${id}: ${plural(rows.length, "compaction")}, read_opening ${String(opened)}`;
  });
  const solveCompacted = compactions.filter((each) => each.seat === "solve");
  const compactedSolves = new Set(solveCompacted.map((each) => each.id));
  const handovers = log.builds.slice(1).flatMap((build, index) => {
    const previous = log.builds[index];
    const prevEnded =
      previous === undefined ? "" : previous.finished === null ? "unfinished" : text(previous.finished.ended);
    return previous !== undefined && prevEnded !== "finished"
      ? [`${build.session} after ${previous.session} (${prevEnded})`]
      : [];
  });
  return [
    ...emitIf(buildLines.length > 0, "BUILDER COMPACTED", buildLines.join("; ")),
    ...emitIf(examLines.length > 0, "EXAMINER COMPACTED", examLines.join("; ")),
    ...emitIf(
      solveCompacted.length > 0,
      "SOLVER COMPACTED",
      `${plural(solveCompacted.length, "compaction")} across ${plural(compactedSolves.size, "solve")}`,
    ),
    ...emitIf(handovers.length > 0, "INTERRUPTED HANDOVER", handovers.join("; ")),
  ];
}

export function continuityRows(events: readonly LogEvent[]): string[] {
  const { traces } = indexOf(events);
  const exams = examinerContinuity(events);
  return [
    "continuity: compactions with read_opening recovery (within 3 calls), resting Examiner multi-ask spans, and interrupted Builder handovers",
    ...compactionSection(events, traces),
    ...(exams.length === 0 ? ["examiner conversations: single-ask and cleanly finished"] : exams),
    ...handoverSection(events),
  ];
}

const DEADLINE_BOUND_SHARE = 0.95;
const LOAD_MOVED = 2;
const LOAD_WORTH_A_LINE = 4;
const MIRRORS = ["offo", "foof"] as const;
const SILENCE_SOLVES = 5;
const SILENCE_FLOOR_SECONDS = 600;
const SILENCES_NAMED = 5;
const BURST_MS = 1000;
const BETWEEN_MOVES = "between moves";
const WAIT_KINDS = ["provider", "network", "load"] as const;

const atALimit = (solve: Solve) =>
  AT_A_LIMIT.has(solve.kind) ||
  solve.limit !== null ||
  (solve.wallSeconds > 0 && solve.seconds > solve.wallSeconds * DEADLINE_BOUND_SHARE);
const limitOf = (solve: Solve) => (AT_A_LIMIT.has(solve.kind) ? solve.kind : solve.limit) ?? "wall share";

const tallied = ({ own, scoring }: Compared) => {
  const versions = new Set(strings(own.versions));
  return scoring.filter((solve) => versions.has(solve.version));
};

function limitTriggers(log: Index): Trigger[] {
  const misses = (solves: readonly Solve[]) => solves.filter((solve) => solve.outcome === "fail");
  const detail = (missed: readonly Solve[]) => {
    const at = missed.filter(atALimit);
    const told = [
      ...new Set(
        at.flatMap((solve) =>
          solve.limit === "turns" && solve.modelTurns !== null ? [solve.modelTurns] : [],
        ),
      ),
    ];
    const bound = told.length === 0 ? "" : `; turns ${told.toSorted((a, b) => a - b).join(", ")}`;
    return { at: at.length, of: `(${tally(countBy(at, limitOf))}${bound})` };
  };
  const compared = log.compared.flatMap((each) => {
    const { session, own } = each;
    const missed = misses(tallied(each));
    const side = (harness: JsonValue | undefined) => {
      const mine = missed.filter((solve) => solve.harness === harness);
      return share(mine.filter(atALimit).length, mine.length);
    };
    const { at, of } = detail(missed);
    return emitIf(
      at !== 0,
      "MISSES AT A LIMIT",
      `${session}: ${side(own.old)} reference misses and ${side(own.fresh)} new at a limit ${of}`,
    );
  });
  const started = new Set(log.of("comparison.started").map((start) => text(start.session)));
  const outside = misses(log.solves.filter((solve) => !started.has(solve.comparison ?? "")));
  const { at, of } = detail(outside);
  return [
    ...compared,
    ...emitIf(
      at > 0,
      "MISSES AT A LIMIT",
      `outside a comparison: ${share(at, outside.length)} misses at a limit ${of}`,
    ),
  ];
}

function servedTriggers(log: Index, results: ReturnType<typeof scoredOf>): Trigger[] {
  const degraded = degradations(log.events);
  const servedBy = Map.groupBy(
    degraded.filter((row) => row.seat === "solve"),
    (row) => row.id,
  );
  const otherModel = results.flatMap(({ session, own, scoring }) => {
    const other = scoring.filter((solve) => servedBy.has(solve.id));
    const under = other.filter((solve) => solve.harness === own.old).length;
    const models = other.flatMap((solve) => (servedBy.get(solve.id) ?? []).map((row) => row.served));
    return emitIf(
      other.length > 0,
      "SERVED ANOTHER MODEL",
      `${session}: ${share(other.length, scoring.length)} solves, ${String(under)} of them under the reference harness; ${tally(
        countBy(models, (model) => model),
      )}`,
    );
  });
  const turns = degraded.reduce((sum, row) => sum + row.turns, 0);
  return [
    ...otherModel,
    ...emitIf(
      otherModel.length === 0 && turns > 0,
      "SERVED ANOTHER MODEL",
      `the campaign: ${plural(turns, "turn")} in ${String(new Set(degraded.map((row) => row.id)).size)} sessions and solves, none a comparison's scored solve; served by ${[...new Set(degraded.map((row) => row.served))].join(", ")}`,
    ),
  ];
}

const scoredOf = (log: Index) =>
  log.compared.map((each) => ({ ...each, scoring: tallied(each).filter(measured) }));

export function deadlineTriggers(log: Index): Trigger[] {
  const results = scoredOf(log);
  const deadlineShares = results.flatMap(({ session, own, scoring }) => {
    if (own.old === own.fresh) return [];
    const under = (harness: JsonValue | undefined) =>
      median(
        scoring.flatMap((solve) =>
          solve.harness === harness && solve.wallSeconds > 0 ? [solve.seconds / solve.wallSeconds] : [],
        ),
      );
    const [before, after] = [under(own.old), under(own.fresh)];
    return before === null || after === null
      ? []
      : [
          fired(
            "WALL SHARE",
            `${session}: median ${percent(before)} under the reference harness, ${percent(after)} under the new`,
          ),
        ];
  });
  const loads = results.flatMap(({ session, scoring }) => {
    const at = scoring.flatMap((solve) => (solve.load === null ? [] : [solve.load]));
    const middle = median(at);
    if (middle === null) return [];
    const halves = [at.slice(0, at.length / 2), at.slice(at.length / 2)].flatMap(
      (half) => median(half) ?? [],
    );
    const cores = scoring.findLast((solve) => solve.cores !== null)?.cores ?? null;
    return [{ session, middle, most: Math.max(...at), cores, halves }];
  });
  const loaded = loads.flatMap(({ session, middle, most, cores }) =>
    cores !== null && middle > cores
      ? [
          fired(
            "HOST LOADED",
            `${session}: load ${middle.toFixed(1)} at the median and ${most.toFixed(1)} at most when its solves started, on ${plural(cores, "core")}`,
          ),
        ]
      : [],
  );
  const outOfTurn = results.flatMap(({ session, own, scoring }) => {
    if (own.old === own.fresh) return [];
    const tasks = Map.groupBy(
      scoring.toSorted((one, other) => one.index - other.index),
      (solve) => solve.version,
    );
    const late = [...tasks.values()].filter((solves) => {
      const order = solves.map((solve) => (solve.harness === own.old ? "o" : "f")).join("");
      return !MIRRORS.some((mirror) => mirror.repeat(order.length).startsWith(order));
    }).length;
    return emitIf(
      late > 0,
      "STARTS OUT OF TURN",
      `${session}: ${share(late, tasks.size)} tasks started their harnesses' solves out of turn`,
    );
  });
  const middles = loads.flatMap(({ halves }) => halves);
  const [calmest, busiest] = [Math.min(...middles), Math.max(...middles)];
  return [
    ...limitTriggers(log),
    ...deadlineShares,
    ...loaded,
    ...outOfTurn,
    ...servedTriggers(log, results),
    ...emitIf(
      busiest >= LOAD_WORTH_A_LINE && busiest >= calmest * LOAD_MOVED,
      "LOAD MOVED",
      `median load when each comparison's solves started, its first half then its second: ${loads.map(({ session, halves }) => `${session} ${halves.map((half) => half.toFixed(1)).join(" then ")}`).join("; ")}`,
    ),
  ];
}

export function hoursLine(log: Index): string {
  const spans = spansOf(log.events);
  const [first, last] = [Date.parse(log.events[0]?.at ?? ""), Date.parse(log.events.at(-1)?.at ?? "")];
  const whole = Number.isNaN(first) ? 0 : last - first;
  const parts = new Map<string, number>();
  for (const { part, from, until } of spans) parts.set(part, (parts.get(part) ?? 0) + until - from);
  const waits = waitsOf(log.events);
  const promotions = log.of("harness.promoted").length;
  const hours = (ms: number) => (ms / HOUR_MS).toFixed(1);
  const spanParts = [...parts]
    .toSorted(([, a], [, b]) => b - a)
    .concat([[BETWEEN_MOVES, whole - unionMs(spans)]])
    .map(([part, ms]) => `${part} ${hours(ms)} (${whole > 0 ? ((ms / whole) * 100).toFixed(0) : "0"}%)`);
  const waited = unionMs(waits);
  const kinds = WAIT_KINDS.filter((kind) => waits.some((wait) => wait.kind === kind)).map(
    (kind) => `${kind} ${hours(unionMs(waits.filter((wait) => wait.kind === kind)))}`,
  );
  const perPromotion =
    promotions > 0
      ? `; ${hours(whole / promotions)} h per promotion, ${hours((whole - waited) / promotions)} h excluding recorded waits`
      : "";
  return `hours: elapsed open spans (overlapping), ${spanParts.join(", ")}, of ${hours(whole)}; recorded waits ${hours(waited)} h${kinds.length > 0 ? ` (${kinds.join(", ")})` : ""}${perPromotion}`;
}

function causeOf(log: Index, spans: readonly Span[], index: number, gap: number): string {
  const end = Date.parse(log.events[index]?.at ?? "");
  const burst: LogEvent[] = [];
  for (let i = index; i < log.events.length; i += 1) {
    const event = log.events[i];
    if (event === undefined || Date.parse(event.at) - end > BURST_MS) break;
    burst.push(event);
  }
  const traces = tracesIn(burst);
  const command = traces.find((each) => each.part === "call" && each.ms !== null && each.ms * 2 >= gap);
  if (command !== undefined) return `${roleOf(command.seat) ?? command.seat} command`;
  const turn = traces.find((each): each is Turn => each.part === "turn");
  if (turn !== undefined) {
    const output = turn.usage?.output;
    return `${roleOf(turn.seat) ?? turn.seat} turn${isNumber(output) ? ` (${output.toLocaleString("en-US")} output tokens)` : ""}`;
  }
  const open = spans.some(({ from, until }) => from <= end - gap && end - gap < until);
  return open ? `before ${log.events[index]?.kind ?? ""}` : BETWEEN_MOVES;
}

export function costTriggers(log: Index): Trigger[] {
  const scaled = (median(log.solves.filter(measured).map((solve) => solve.seconds)) ?? 0) * SILENCE_SOLVES;
  const threshold = Math.max(scaled, SILENCE_FLOOR_SECONDS) * 1000;
  const why =
    scaled > SILENCE_FLOOR_SECONDS
      ? `${String(SILENCE_SOLVES)} times the median measured solve`
      : "the floor";
  const gaps: { index: number; gap: number }[] = [];
  let prev = Date.parse(log.events[0]?.at ?? "");
  for (let index = 1; index < log.events.length; index += 1) {
    const at = Date.parse(log.events[index]?.at ?? "");
    const gap = at - prev;
    if (gap > threshold) gaps.push({ index, gap });
    prev = at;
  }
  gaps.sort((a, b) => b.gap - a.gap);
  const spans = gaps.length > 0 ? spansOf(log.events) : [];
  const gapLines = gaps
    .slice(0, SILENCES_NAMED)
    .map(
      ({ index, gap }) =>
        `${(gap / MINUTE_MS).toFixed(1)} min ${causeOf(log, spans, index, gap)} (lines ${String(index)}-${String(index + 1)})`,
    );
  const spend = spendOf(log.events);
  const total = spend.reduce((sum, [, dollars]) => sum + dollars, 0);
  const [[leader, most] = ["", 0]] = spend;
  const delay = firstComparisonDelay(log.events);
  return [
    ...emitIf(delay?.long === true, "FIRST COMPARISON HELD OFF", `admissible ${delay?.summary ?? ""}`),
    ...emitIf(
      gaps.length > 0,
      "LONG SILENCES",
      `${plural(gaps.length, "gap")} over ${(threshold / MINUTE_MS).toFixed(1)} min, ${why}: ${gapLines.join("; ")}`,
    ),
    ...emitIf(
      total > 0 && leader !== "solver" && most > total / 2,
      "SPEND LED BY A ROLE",
      `${leader}: ${percent(most / total)} of billed dollars`,
    ),
  ];
}
