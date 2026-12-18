import { passAgreement, settledPassLabels } from "#src/audit/agreement.ts";
import { short } from "#src/campaign/move.ts";
import { PAUSE, pendingSignals, SIGNAL_KINDS } from "#src/campaign/signal.ts";
import { draftExpectsDeliverables } from "#src/examiner/draft.ts";
import { COMPACTED_OPENING_CUE } from "#src/builder/tools.ts";
import { type EventKind, eventsOf, type LogEvent } from "#src/kernel/log.ts";
import { costLine, roleOf, type Span, spansOf, spendOf, unionMs, waitsOf } from "#src/kernel/meter.ts";
import { AT_A_LIMIT, familyConcentration } from "#src/kernel/reports.ts";
import { isUnderpoweredPool, MIN_POWERED_TASKS } from "#src/kernel/size.ts";
import { deliverablesSummary } from "#src/kernel/solves.ts";
import { isHighToolErrorRate, modelService, tracesIn, unpricedCompactions } from "#src/kernel/trace.ts";
import type { Call, Traced, Turn } from "#src/kernel/trace.ts";
import { HOUR_MS, MINUTE_MS } from "#src/meta/clock.ts";
import { asRecord, isNumber, isString, type JsonObject, type JsonValue } from "#src/meta/json-shape.ts";
import { countBy, median } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import { modelChange, modelSummary } from "../runs/alerts.ts";
import type { Receipt } from "../runs/receipt.ts";
import { firstComparisonDelay } from "../runs/view.ts";
import { inheritedPracticeReleases } from "./climb.ts";
import {
  emit,
  emitIf,
  EXAM_END,
  fired,
  heavyPracticeByBuild,
  indexOf,
  items,
  measured,
  percent,
  share,
  strings,
  tally,
  tallyOf,
  text,
} from "./folds.ts";
import type { Compared, Index, Solve, Trigger } from "./folds.ts";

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

export function runTriggers(log: Index, launches: readonly Receipt[]): Trigger[] {
  const refused = log.of("referee.refused");
  const lastSubstantive = log.events.findLastIndex(({ kind }) => kind !== "campaign.word");
  const endings = log.events.flatMap(({ kind, data }, i) =>
    kind === "campaign.ended" && i < lastSubstantive ? [`${text(data.ending)} at event ${String(i)}`] : [],
  );
  const words = log.events.filter(({ kind }) => kind === "campaign.word");
  const saidWord = ({ data }: LogEvent) =>
    data.word === PAUSE && isString(data.why) ? `${PAUSE} (${data.why})` : text(data.word);
  const owed = words.filter(({ data }) => SIGNAL_KINDS.some((w) => w === data.word)).length;
  const drafted = log.of("exam.drafted");
  const draftSessions = log.of("draft.finished").map((d) => {
    const status = asRecord(d.measurement)?.status;
    return `${text(d.session)} ${text(d.ended)} after ${plural(isNumber(d.tries) ? d.tries : 0, "attempt")}${isString(status) ? `, measurement ${status}` : ""}`;
  });
  const commits = new Set(launches.map((l) => l.commit.slice(0, 8)));
  const dirty = launches.filter((l) => l.dirty).length;
  const logins = new Set(launches.map((l) => l.login ?? "unnamed"));
  const buns = new Set(launches.map((l) => l.bun ?? "unrecorded"));
  const pythons = new Set(launches.flatMap(({ python }) => python ?? []).map((p) => JSON.stringify(p)));
  const backwards = log.events.filter((e, i) => i > 0 && e.at < (log.events[i - 1]?.at ?? "")).length;
  const started = new Set(log.of("solve.started").map((d) => text(d.solve)));
  const orphans = log.of("solve.finished").filter((d) => !started.has(text(d.solve))).length;
  const twice = Object.entries(countBy(log.of("comparison.started"), (d) => text(d.session))).filter(
    ([, n]) => n > 1,
  );
  const orderNotes = [
    ...(backwards > 0 ? [`${plural(backwards, "event")} stamped before the one above it`] : []),
    ...(orphans > 0 ? [`${plural(orphans, "solve")} finished with no start`] : []),
    ...(twice.length > 0 ? [`comparison started twice: ${twice.map(([id]) => id).join(", ")}`] : []),
  ];
  const envNotes = [
    ...log.of("build.finished"),
    ...log.of("exam.finished"),
    ...log.of("draft.finished"),
    ...log.of("referee.finding"),
    ...log.of("referee.draft"),
  ].flatMap((d) => {
    const notes = strings(d.environmentNotes);
    const who = text(d.session) || text(d.solve) || "seat";
    return notes.map((note) => `${who}: ${note}`);
  });
  return emit([
    [refused.length > 0, "RULINGS REFUSED", tally(countBy(refused, (d) => text(asRecord(d.asked)?.ruling)))],
    [endings.length > 0, "ENDED AND WENT ON", endings.join("; ")],
    [
      words.length > 0,
      "OPERATOR WORDS",
      `${tally(countBy(words, saidWord))}; of the words a move answers, ${share(owed - pendingSignals(log.events).length, owed)} acted on`,
    ],
    [
      drafted.length > 0,
      "EXAM DRAFTED",
      `${plural(drafted.length, "draft")} recorded; ${draftSessions.join("; ") || "no drafting session ended"}`,
    ],
    [
      launches.length === 0 && log.of("campaign.opened").length > 0,
      "NO LAUNCH RECEIPT",
      "a campaign command opened this log and no receipt lies beside it",
    ],
    [
      launches.length > 1 || dirty > 0,
      "LAUNCHES",
      `${String(launches.length)} launch${launches.length === 1 ? "" : "es"} at ${plural(commits.size, "commit")} (${[...commits].join(", ")}), ${String(dirty)} from a dirty tree, under ${plural(logins.size, "login")}, ${plural(buns.size, "Bun version")} and ${plural(pythons.size, "recorded Python")} for the solver`,
    ],
    [orderNotes.length > 0, "LOG OUT OF ORDER", orderNotes.join("; ")],
    [
      envNotes.length > 0,
      "ENVIRONMENT NOTES",
      `${plural(envNotes.length, "note")}: ${envNotes.slice(0, MAX_SHOWN).join("; ")}${envNotes.length > MAX_SHOWN ? ` (+${String(envNotes.length - MAX_SHOWN)} more)` : ""}`,
    ],
  ]);
}

function examinerSignalTriggers(log: Index): Trigger[] {
  const proposedBy = countBy(
    log.of("task.proposed").filter((d) => isString(d.session)),
    (d) => text(d.session),
  );
  const zeroYield = log.of(EXAM_END).flatMap((d) => {
    const s = text(d.session);
    return items(d.held).length > 0
      ? []
      : [`${s} (${text(d.ended) || "ended"}, ${String(proposedBy[s] ?? 0)} proposed)`];
  });
  const familyOf = new Map<string, string>();
  for (const d of log.of("task.proposed")) {
    const [v, f] = [text(d.version), text(asRecord(d.task)?.family) || text(d.family)];
    if (v !== "" && f !== "") {
      familyOf.set(v, f);
    }
  }
  const run = familyConcentration(
    log.held.map((v) => familyOf.get(v)),
    MIN_FAMILY_POOL,
  );
  const bySession = log.of(EXAM_END).flatMap((d) => {
    const held = strings(d.held);
    const c = familyConcentration(
      held.map((v) => familyOf.get(v)),
      MIN_SESSION_FAMILY_POOL,
    );
    return c.concentrated
      ? [
          `${text(d.session) || "x-?"} ${share(c.top, held.length)} (${String(c.distinct)} ${c.distinct === 1 ? "family" : "families"})`,
        ]
      : [];
  });
  const familyParts = [
    ...(run.concentrated
      ? [
          `largest family holds ${share(run.top, log.held.length)} held tasks across ${String(run.distinct)} ${run.distinct === 1 ? "family" : "families"}`,
        ]
      : []),
    ...(bySession.length > 0 ? [`by session: ${bySession.join("; ")}`] : []),
  ];
  return emit([
    [zeroYield.length > 0, "EXAMINER ZERO YIELD", zeroYield.join("; ")],
    [familyParts.length > 0, "FAMILY CONCENTRATION", familyParts.join("; ")],
  ]);
}

export function signalTriggers(log: Index): Trigger[] {
  const pass = passAgreement(settledPassLabels(log.events));
  const deliv = deliverablesSummary(log.events);
  const repeated = heavyPracticeByBuild(log, REPEATED_PRACTICE).flatMap(({ build, heavy }) =>
    heavy.length === 0
      ? []
      : [
          `${build.session}: ${heavy
            .slice(0, MAX_SHOWN)
            .map(([v, n]) => `${short(v)} (${String(n)})`)
            .join(", ")}${heavy.length > MAX_SHOWN ? ` +${String(heavy.length - MAX_SHOWN)} more` : ""}`,
        ],
  );
  const inherited = inheritedPracticeReleases(log.events).map(short);
  const promoted = log.of("harness.promoted").map((d) => short(text(d.harness)));
  const built = new Set(
    log.compared.flatMap(({ own }) => {
      const fresh = text(own.fresh);
      return fresh !== "" && fresh !== text(own.old) && fresh !== text(own.starter) ? [short(fresh)] : [];
    }),
  );
  const underpowered = log.compared.flatMap(({ session, own, last }) => {
    if (text(last.reading) !== "no-step" || own.fresh === own.starter || own.old === own.fresh) {
      return [];
    }
    const scored = tallyOf(last.scored);
    if (scored === null) {
      return [];
    }
    const raw = asRecord(last.scored);
    const det = raw !== null && "detectable" in raw ? raw.detectable : undefined;
    const tasks = scored.wins + scored.losses + scored.ties;
    if (det === undefined) {
      return isUnderpoweredPool(tasks) ? [`${session} (${String(tasks)} tasks)`] : [];
    }
    const untied = `${String(scored.wins + scored.losses)}/${String(tasks)} untied`;
    if (det === null) {
      return [`${session} (unpowered, ${untied})`];
    }
    return isNumber(det) && det > UNDERPOWERED_DETECTABLE
      ? [`${session} (detectable ${percent(det)}, ${untied})`]
      : [];
  });
  const highErrors = log.compared.flatMap(({ session, own, scoring }) =>
    (
      [
        ["reference", own.old],
        ["new", own.fresh],
      ] as const
    ).flatMap(([label, harness]) => {
      const side = scoring.filter((s) => s.harness === harness);
      const [calls, errors] = [
        side.reduce((n, s) => n + s.calls.length, 0),
        side.reduce((n, s) => n + s.errors, 0),
      ];
      return isHighToolErrorRate(errors, calls)
        ? [`${session} ${label}: ${share(errors, calls)} calls (${percent(errors / calls)})`]
        : [];
    }),
  );
  const line = costLine(log.events);
  const pct = Math.abs(Number(RESIDUAL_RE.exec(line)?.[1] ?? 0));
  const unpriced = unpricedCompactions(log.events, log.traces);
  const billing = [
    ...(pct > RESIDUAL_PCT ? [line] : []),
    ...(unpriced > 0 ? [`${plural(unpriced, "open compaction")} with 0 locally priced usage`] : []),
  ];
  return [
    ...emit([
      [
        pass.total > 0,
        "PASSES LABELLED",
        `${plural(pass.total, "labelled pass")}: sound ${String(pass.counts.sound)}, wrong ${String(pass.counts.wrong)}, unclear ${String(pass.counts.unclear)}; wrong rate ${pass.wrongRate === null ? "none" : `${(pass.wrongRate * 100).toFixed(1)}%`} (${share(pass.counts.wrong, pass.decided)} decided); bar ${pass.clears ? "clears" : "unmet"}`,
      ],
      [
        deliv.withFiles > 0,
        "DELIVERABLES CAPTURED",
        `${share(deliv.withFiles, deliv.verdicts)} verdicts carried ${plural(deliv.totalFiles, "file")} (max ${String(deliv.maxBytes)} bytes; ${String(deliv.atBound)} at capture bound)`,
      ],
      [
        deliv.withFiles === 0 && draftExpectsDeliverables(log.events) && deliv.verdicts > 0,
        "NO DELIVERABLES CAPTURED",
        `drafted exam references deliverables but 0 of ${plural(deliv.verdicts, "verdict")} carried files`,
      ],
      [
        repeated.length > 0,
        "PRACTICE CONCENTRATION",
        `tasks practised ${String(REPEATED_PRACTICE)}+ times in one session: ${repeated.join("; ")}`,
      ],
      [
        inherited.length > 0,
        "PRE-PROMOTION PRACTICE RELEASED",
        `${plural(inherited.length, "pre-promotion task")} released after a promotion: ${inherited.slice(0, MAX_SHOWN).join(" ")}`,
      ],
      [
        promoted.length > 0 || built.size > 0,
        "BUILT HARNESS FOR EXPORT",
        `${String(promoted.length)} promoted ${promoted.length === 1 ? "harness" : "harnesses"} (${promoted.join(", ") || "none"}), ${plural(built.size, "compared candidate")}`,
      ],
    ]),
    ...examinerSignalTriggers(log),
    ...emit([
      [
        underpowered.length >= UNDERPOWERED_MIN_RUNS,
        "UNDERPOWERED NO-STEPS",
        `${plural(underpowered.length, "candidate no-step")} underpowered (detectable > ${percent(UNDERPOWERED_DETECTABLE)}, unpowered, or legacy <= ${String(MIN_POWERED_TASKS - 1)} tasks): ${underpowered.join("; ")}`,
      ],
      [highErrors.length > 0, "HIGH TOOL ERROR RATE", highErrors.join("; ")],
      [billing.length > 0, "BILLING RESIDUAL", billing.join("; ")],
    ]),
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
    (e): e is Call =>
      e.part === "call" && e.seat === seat && e.id === id && e.index > after && e.index < until,
  );
  if (next.length === 0) {
    return "end";
  }
  const firstTurn = next[0]?.turn ?? null;
  const win = next.filter((c, i) => i < REREAD_WINDOW || (firstTurn !== null && c.turn === firstTurn));
  return win.some((c) => {
    const readPath = asRecord(c.args)?.path;
    return (
      c.tool === "read_opening" ||
      c.text.includes(COMPACTED_OPENING_CUE) ||
      (c.tool === "read" && isString(readPath) && /(?:^|\/)opening\.md$/u.test(readPath))
    );
  })
    ? "yes"
    : "no";
}

function annotatedCompactions(traces: readonly Traced[]) {
  const compactions = traces.filter((e) => e.part === "compacted");
  const bySeat = Map.groupBy(compactions, ({ seat, id }) => `${seat}:${id}`);
  return compactions.map((each) => ({
    each,
    reread:
      each.seat === "solve"
        ? ("n/a" as const)
        : rereadAfter(
            traces,
            each.seat,
            each.id,
            each.index,
            bySeat.get(`${each.seat}:${each.id}`)?.find(({ index }) => index > each.index)?.index,
          ),
  }));
}

function interruptedBuilds(log: Index) {
  return log.builds.slice(1).flatMap((build, i) => {
    const prev = log.builds[i];
    if (prev === undefined) {
      return [];
    }
    const ended = prev.finished === null ? "unfinished" : text(prev.finished.ended) || NOT_RECORDED;
    return ended === "finished" ? [] : [{ build, prev, ended }];
  });
}

export function continuityTriggers(log: Index): Trigger[] {
  const annotated = annotatedCompactions(log.traces);
  const byKey = Map.groupBy(annotated, ({ each: { seat, id } }) => `${seat}:${id}`);
  const buildTurns = countBy(log.of("build.turn"), (d) => text(d.session));
  const buildLines = log.builds.flatMap(({ session }) => {
    const rows = byKey.get(`build:${session}`) ?? [];
    if (rows.length === 0) {
      return [];
    }
    const opened = rows.filter(({ reread }) => reread === "yes").length;
    return [
      `${session}: ${plural(rows.length, "compaction")} in ${plural(buildTurns[session] ?? 0, "turn")}, read_opening ${String(opened)}`,
    ];
  });
  const examLines = [...byKey].flatMap(([key, rows]) => {
    const [seat = "", id = ""] = key.split(":");
    return seat === "exam" || seat === "draft"
      ? [
          `${id}: ${plural(rows.length, "compaction")}, read_opening ${String(rows.filter(({ reread }) => reread === "yes").length)}`,
        ]
      : [];
  });
  const solveCompacted = annotated.filter(({ each }) => each.seat === "solve");
  const handovers = interruptedBuilds(log).map(
    ({ build, prev, ended }) => `${build.session} after ${prev.session} (${ended})`,
  );
  return emit([
    [buildLines.length > 0, "BUILDER COMPACTED", buildLines.join("; ")],
    [examLines.length > 0, "EXAMINER COMPACTED", examLines.join("; ")],
    [
      solveCompacted.length > 0,
      "SOLVER COMPACTED",
      `${plural(solveCompacted.length, "compaction")} across ${plural(new Set(solveCompacted.map(({ each }) => each.id)).size, "solve")}`,
    ],
    [handovers.length > 0, "INTERRUPTED HANDOVER", handovers.join("; ")],
  ]);
}

export function continuityRows(events: readonly LogEvent[]): string[] {
  const log = indexOf(events);
  const annotated = annotatedCompactions(log.traces);
  const endBilled = (seat: string, id: string) => {
    const end = eventsOf(events, END_KINDS).findLast(
      ({ event: { kind, data } }) =>
        kind === `${seat}.finished` && (data.session === id || data.solve === id),
    );
    if (end === undefined) {
      return "no end";
    }
    return isNumber(end.event.data.billed)
      ? `end billed $${end.event.data.billed.toFixed(2)}`
      : `end billed ${NOT_RECORDED}`;
  };
  const compactions =
    annotated.length === 0
      ? ["compactions: none on record"]
      : [
          ...[...Map.groupBy(annotated, ({ each: { seat, id } }) => `${seat} ${id}`)].map(([name, own]) => {
            const [seat = "", id = ""] = name.split(" ");
            const sum = own.reduce((t, { each }) => t + each.billed, 0);
            const missed = own.filter(({ reread }) => reread === "no").length;
            return `${id} (${seat}): ${plural(own.length, "compaction")} ($${sum.toFixed(2)}${missed === 0 ? "" : `, ${String(missed)} missed read_opening`}; ${endBilled(seat, id)})`;
          }),
          ...annotated.map(({ each, reread }) => {
            const d: JsonObject = events[each.index]?.data ?? {};
            return `  line ${String(each.index + 1)} ${each.seat} ${each.id}: ${isNumber(d.tokensBefore) ? d.tokensBefore.toLocaleString("en-US") : NOT_RECORDED} tok, ${isNumber(d.seconds) ? d.seconds.toFixed(0) : NOT_RECORDED} s, err ${isString(d.error) ? d.error.slice(0, 80) : "none"}, ${Array.isArray(d.usages) ? String(d.usages.length) : NOT_RECORDED} usages ($${each.billed.toFixed(2)}), read_opening<=3: ${reread}`;
          }),
        ];
  const finished = new Map(
    eventsOf(events, EXAM_END).flatMap(({ index, event: { data } }) =>
      isString(data.session)
        ? [[data.session, { index, ended: text(data.ended) || NOT_RECORDED }] as const]
        : [],
    ),
  );
  const starts = eventsOf(events, "exam.started").flatMap(({ index, event: { data } }) =>
    isString(data.session)
      ? [
          {
            session: data.session,
            conversation: text(data.conversation) || data.session,
            index,
            end: finished.get(data.session),
          },
        ]
      : [],
  );
  const promotions = eventsOf(events, "harness.promoted").map(({ index }) => index);
  const exams = [...Map.groupBy(starts, ({ conversation }) => conversation)].map(([conv, asks]) => {
    const [first, last] = [asks[0]?.index ?? 0, asks.at(-1)?.end?.index ?? events.length];
    const crossed = promotions.filter((at) => at > first && at < last).length;
    const endings =
      asks
        .filter(({ end }) => end?.ended !== "finished")
        .map(({ session, end }) => `${session} ${end?.ended ?? "open"}`)
        .join(", ") || "all finished";
    return `${asks.at(-1)?.session ?? conv} (exam conversation ${conv}): ${plural(asks.length, "ask")} (${asks.map(({ session }) => session).join(" -> ")}), crossed ${plural(crossed, "promotion")}, ${endings}`;
  });
  const handovers = interruptedBuilds(log).map(
    ({ build, prev, ended }) =>
      `${build.session} (interrupted handover): opened after ${prev.session} (${ended}, ${isNumber(prev.finished?.turns) ? `${String(prev.finished.turns)} turns` : "turns n/a"}) on parent ${build.parent.slice(0, 8) || "-"} (prev parent ${prev.parent.slice(0, 8) || "-"})`,
  );
  return [
    "continuity: compactions with read_opening recovery (within 3 calls), Examiner conversations and interrupted Builder handovers",
    ...compactions,
    ...(exams.length === 0 ? ["examiner conversations: none recorded"] : exams),
    `Builder sessions: ${String(log.builds.length)}, interrupted handovers: ${String(handovers.length)}`,
    ...handovers,
  ];
}

const atALimit = (s: Solve) =>
  AT_A_LIMIT.has(s.kind) ||
  s.limit !== null ||
  (s.wallSeconds > 0 && s.seconds > s.wallSeconds * DEADLINE_BOUND_SHARE);
const limitOf = (s: Solve) => (AT_A_LIMIT.has(s.kind) ? s.kind : s.limit) ?? "wall share";
const tallied = ({ own, scoring }: Compared) => {
  const versions = new Set(strings(own.versions));
  return scoring.filter((s) => versions.has(s.version));
};

function limitTriggers(log: Index): Trigger[] {
  const detail = (missed: readonly Solve[]) => {
    const at = missed.filter(atALimit);
    const told = [
      ...new Set(at.flatMap((s) => (s.limit === "turns" && s.modelTurns !== null ? [s.modelTurns] : []))),
    ];
    return {
      at: at.length,
      of: `(${tally(countBy(at, limitOf))}${told.length === 0 ? "" : `; turns ${told.toSorted((a, b) => a - b).join(", ")}`})`,
    };
  };
  const compared = log.compared.flatMap((each) => {
    const missed = tallied(each).filter((s) => s.outcome === "fail");
    const side = (h: JsonValue | undefined) => {
      const m = missed.filter((s) => s.harness === h);
      return share(m.filter(atALimit).length, m.length);
    };
    const { at, of } = detail(missed);
    return emitIf(
      at !== 0,
      "MISSES AT A LIMIT",
      `${each.session}: ${side(each.own.old)} reference misses and ${side(each.own.fresh)} new at a limit ${of}`,
    );
  });
  const started = new Set(log.of("comparison.started").map((s) => text(s.session)));
  const outside = log.solves.filter((s) => s.outcome === "fail" && !started.has(s.comparison ?? ""));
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

export function modelSignals(log: Index) {
  const service = modelService(log.events);
  const summary = modelSummary(service);
  const name = "SERVED ANOTHER MODEL";
  const triggers = service.rows.filter((r) => r.seat !== "solve").map((r) => fired(name, modelChange(r)));
  const bySolve = Map.groupBy(
    service.rows.filter((r) => r.seat === "solve"),
    (r) => r.id,
  );
  const scored = new Set<string>();
  const total = bySolve.size;
  for (const { session, pairs } of log.compared) {
    const old = pairs().flatMap((p) => p.solves?.old ?? []);
    const fresh = pairs().flatMap((p) => p.solves?.fresh ?? []);
    const reference = old.filter((id) => bySolve.has(id)).length;
    const ids = [...old, ...fresh];
    const changed = ids.filter((id) => bySolve.has(id));
    if (changed.length > 0) {
      const models = changed.flatMap((id) => bySolve.get(id) ?? []);
      triggers.push(
        fired(
          name,
          `${session}: ${share(changed.length, ids.length)} scored solves (${String(reference)} reference, ${String(changed.length - reference)} candidate), ${tally(countBy(models, (r) => `${r.asked} → ${r.served}`))}`,
        ),
      );
    }
    for (const id of ids) {
      scored.add(id);
      bySolve.delete(id);
    }
  }
  if (scored.size > 0) {
    const covered = [...scored].filter((id) => service.solves.get(id) === true).length;
    summary.push(
      `${share(covered, scored.size)} scored solves with complete model records, ${String(total - bySolve.size)} with a recorded change`,
    );
  }
  if (bySolve.size > 0)
    triggers.push(
      fired(
        name,
        `${plural(bySolve.size, "solve")} outside scored comparisons, ${tally(countBy([...bySolve.values()].flat(), (r) => `${r.asked} → ${r.served}`))}`,
      ),
    );
  return { summary, triggers };
}

export function deadlineTriggers(log: Index): Trigger[] {
  const results = log.compared.map((each) => ({ ...each, scoring: tallied(each).filter(measured) }));
  const deadlineShares = results.flatMap(({ session, own, scoring }) => {
    if (own.old === own.fresh) {
      return [];
    }
    const under = (h: JsonValue | undefined) =>
      median(
        scoring.flatMap((s) => (s.harness === h && s.wallSeconds > 0 ? [s.seconds / s.wallSeconds] : [])),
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
    const at = scoring.flatMap((s) => (s.load === null ? [] : [s.load]));
    const middle = median(at);
    if (middle === null) {
      return [];
    }
    const halves = [at.slice(0, at.length / 2), at.slice(at.length / 2)].flatMap((h) => median(h) ?? []);
    return [
      {
        session,
        middle,
        most: Math.max(...at),
        cores: scoring.findLast((s) => s.cores !== null)?.cores ?? null,
        halves,
      },
    ];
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
    if (own.old === own.fresh) {
      return [];
    }
    const tasks = Map.groupBy(
      scoring.toSorted((a, b) => a.index - b.index),
      (s) => s.version,
    );
    const late = [...tasks.values()].filter((solves) => {
      const order = solves.map((s) => (s.harness === own.old ? "o" : "f")).join("");
      return !MIRRORS.some((m) => m.repeat(order.length).startsWith(order));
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
    ...emit([
      [
        busiest >= LOAD_WORTH_A_LINE && busiest >= calmest * LOAD_MOVED,
        "LOAD MOVED",
        `median load when each comparison's solves started, its first half then its second: ${loads.map(({ session, halves }) => `${session} ${halves.map((h) => h.toFixed(1)).join(" then ")}`).join("; ")}`,
      ],
    ]),
  ];
}

export function hoursLine(log: Index): string {
  const spans = spansOf(log.events);
  const [first, last] = [Date.parse(log.events[0]?.at ?? ""), Date.parse(log.events.at(-1)?.at ?? "")];
  const whole = Number.isNaN(first) ? 0 : last - first;
  const parts = new Map<string, number>();
  for (const { part, from, until } of spans) {
    parts.set(part, (parts.get(part) ?? 0) + until - from);
  }
  const waits = waitsOf(log.events);
  const promotions = log.of("harness.promoted").length;
  const hours = (ms: number) => (ms / HOUR_MS).toFixed(1);
  const spanParts = [...parts]
    .toSorted(([, a], [, b]) => b - a)
    .concat([[BETWEEN_MOVES, whole - unionMs(spans)]])
    .map(([part, ms]) => `${part} ${hours(ms)} (${whole > 0 ? ((ms / whole) * 100).toFixed(0) : "0"}%)`);
  const waited = unionMs(waits);
  const kinds = WAIT_KINDS.filter((k) => waits.some((w) => w.kind === k)).map(
    (k) => `${k} ${hours(unionMs(waits.filter((w) => w.kind === k)))}`,
  );
  const perPromo =
    promotions > 0
      ? `; ${hours(whole / promotions)} h per promotion, ${hours((whole - waited) / promotions)} h excluding recorded waits`
      : "";
  return `hours: elapsed open spans (overlapping), ${spanParts.join(", ")}, of ${hours(whole)}; recorded waits ${hours(waited)} h${kinds.length > 0 ? ` (${kinds.join(", ")})` : ""}${perPromo}`;
}

function causeOf(log: Index, spans: readonly Span[], index: number, gap: number): string {
  const end = Date.parse(log.events[index]?.at ?? "");
  const burst: LogEvent[] = [];
  for (let i = index; i < log.events.length; i += 1) {
    const e = log.events[i];
    if (e === undefined || Date.parse(e.at) - end > BURST_MS) {
      break;
    }
    burst.push(e);
  }
  const traces = tracesIn(burst);
  const command = traces.find((e) => e.part === "call" && e.ms !== null && e.ms * 2 >= gap);
  if (command !== undefined) {
    return `${roleOf(command.seat) ?? command.seat} command`;
  }
  const turn = traces.find((e): e is Turn => e.part === "turn");
  if (turn !== undefined) {
    const out = turn.usage?.output;
    return `${roleOf(turn.seat) ?? turn.seat} turn${isNumber(out) ? ` (${out.toLocaleString("en-US")} output tokens)` : ""}`;
  }
  return spans.some(({ from, until }) => from <= end - gap && end - gap < until)
    ? `before ${log.events[index]?.kind ?? ""}`
    : BETWEEN_MOVES;
}

export function costTriggers(log: Index): Trigger[] {
  const scaled = (median(log.solves.filter(measured).map((s) => s.seconds)) ?? 0) * SILENCE_SOLVES;
  const threshold = Math.max(scaled, SILENCE_FLOOR_SECONDS) * 1000;
  const gaps: { index: number; gap: number }[] = [];
  let prev = Date.parse(log.events[0]?.at ?? "");
  for (let i = 1; i < log.events.length; i += 1) {
    const at = Date.parse(log.events[i]?.at ?? "");
    if (at - prev > threshold) {
      gaps.push({ index: i, gap: at - prev });
    }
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
  const total = spend.reduce((sum, [, d]) => sum + d, 0);
  const [[leader, most] = ["", 0]] = spend;
  const delay = firstComparisonDelay(log.events);
  return emit([
    [delay?.long === true, "FIRST COMPARISON HELD OFF", `admissible ${delay?.summary ?? ""}`],
    [
      gaps.length > 0,
      "LONG SILENCES",
      `${plural(gaps.length, "gap")} over ${(threshold / MINUTE_MS).toFixed(1)} min, ${scaled > SILENCE_FLOOR_SECONDS ? `${String(SILENCE_SOLVES)} times the median measured solve` : "the floor"}: ${gapLines.join("; ")}`,
    ],
    [
      total > 0 && leader !== "solver" && most > total / 2,
      "SPEND LED BY A ROLE",
      `${leader}: ${percent(most / total)} of billed dollars`,
    ],
  ]);
}
