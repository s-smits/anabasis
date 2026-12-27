import { type CommandArgs, countsLine } from "#skills/main/cli.ts";
import {
  CLAUDE_SESSIONS_DIR,
  type ParsedTranscript,
  savedTurnOf,
  transcriptTurns,
} from "#src/agent/backends/claude-transcript.ts";
import { EXAMINE } from "#src/campaign/admission.ts";
import { eventsOf, LOG_FILE, type LogEvent, read } from "#src/kernel/log.ts";
import { billedBetween } from "#src/kernel/meter.ts";
import {
  type Call,
  callsOf,
  TRACE_ROLES,
  traceOf,
  type TraceRole,
  tracesIn,
  type Turn,
} from "#src/kernel/trace.ts";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, asString, isString, textOf } from "#src/meta/json-shape.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { countBy, plural } from "#src/meta/text.ts";
import { DRAFT, SEED_FILE } from "#tools/runs/registry.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { lockedSolverOf } from "./seat-tools.ts";

type ForkSeat = "draft" | "exam";
export const FORK_SEATS: readonly ForkSeat[] = ["draft", "exam"];
const FORK_ROLES: readonly (ForkSeat | "all")[] = [...FORK_SEATS, "all"];
const ALL_ROLES: readonly (TraceRole | "all")[] = [...TRACE_ROLES, "all"];
const SLOW_MS = 30_000;
const WAIT_TOOLS = new Set(["compare", "practice"]);
const SIGNAL_TOOLS = new Set([
  "draft_exam",
  "check_harness",
  "steer",
  "submit",
  "record_draft_review",
  "record_ruling",
  "update_taskset",
  "finish",
]);
const ERROR_LINE = /error|denied|not found|no such|not permitted|timed out|refused|invalid|cannot|failed/iu;
export const COMMAND_FOR_SEAT: Readonly<Record<ForkSeat, string>> = { draft: DRAFT, exam: EXAMINE };

const clip = (text: string, max = 110): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const secondsText = (ms: number | null): string => (ms === null ? "" : `${(ms / 1000).toFixed(1)}s`);
const isSlow = <T extends { readonly tool: string; readonly ms: number | null }>(
  call: T,
): call is T & { readonly ms: number } =>
  !WAIT_TOOLS.has(call.tool) && call.ms !== null && call.ms >= SLOW_MS;
const errorHeadOf = (text: string): string => {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  return clip((lines.findLast((line) => ERROR_LINE.test(line)) ?? lines[0] ?? "").trim(), 90);
};
const ALERT_LINE =
  /^(?:Practice and comparisons refuse|Tree faults:|Cross-OS|Startup check|Names a practice|Practice-task literals|Advisory|The draft|- \[)/u;
const SIGNAL_LINE = /^(?:Libraries:|Hooks?:|Docs:|Practice (?:use|tasks that ran)|Digest:|Notes)/u;
const FOOTER_LINE = /^\[(?:Solve time|elapsed|time|turn|budget)\b/iu;
const noteHeadOf = (text: string): string => {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !FOOTER_LINE.test(line));
  const alerts = lines.filter((line) => ALERT_LINE.test(line));
  const rest = lines.filter((line) => !ALERT_LINE.test(line));
  const head = alerts.length > 0 ? 1 : 2;
  const picked = [
    ...alerts,
    ...rest.slice(0, head),
    ...rest.slice(head).filter((line) => SIGNAL_LINE.test(line)),
  ]
    .slice(0, 5)
    .map((line) => clip(line, 110));
  return clip(picked.join(" | "), 360);
};

function transcriptLoader(folder: string) {
  const cache = new Map<string, { readonly path: string; readonly parsed: ParsedTranscript } | null>();
  return (root: string) => {
    const hit = cache.get(root);
    if (hit !== undefined) return hit;
    const path = join(folder, CLAUDE_SESSIONS_DIR, `${root}.jsonl`);
    const value = existsSync(path) ? { path, parsed: transcriptTurns(readFileSync(path, "utf8")) } : null;
    cache.set(root, value);
    return value;
  };
}

function cutAfterTurn(
  events: readonly LogEvent[],
  seat: ForkSeat,
  session: string,
  trace: { readonly turns: readonly Turn[]; readonly calls: readonly Call[] },
  atTurn: number,
): number {
  const current = trace.turns[atTurn - 1];
  if (current === undefined) return events.length;
  if (trace.turns[atTurn] !== undefined) return trace.turns[atTurn].index;
  const lastCall = trace.calls.findLast(({ turn }) => turn === current.turn)?.index ?? current.index;
  const fin =
    eventsOf(events, `${seat}.finished`).find(
      ({ index, event: { data } }) => index > current.index && data.session === session,
    )?.index ?? -1;
  return fin !== -1 && fin > lastCall ? fin : lastCall + 1;
}

export function resolveCutEvent(
  folder: string,
  events: readonly LogEvent[],
  session: string,
  atTurn: number,
) {
  if (!Number.isInteger(atTurn) || atTurn < 1) {
    throw new Error(`--at-turn ${String(atTurn)}: expected a positive integer`);
  }
  const seat = FORK_SEATS.find((s) =>
    eventsOf(events, `${s}.started`).some(({ event: { data } }) => data.session === session),
  );
  if (seat === undefined) throw new Error(`session ${session} was not found in ${join(folder, LOG_FILE)}`);
  const started = eventsOf(events, `${seat}.started`).find(
    ({ event: { data } }) => data.session === session,
  )?.event;
  const root = textOf(started?.data.conversation, session);
  const trace = traceOf(events, seat, session);
  const logTurn = trace.turns[atTurn - 1]?.turn;
  if (logTurn == null) {
    throw new Error(
      `--at-turn ${String(atTurn)}: session ${session} recorded ${plural(trace.turns.length, "turn")}`,
    );
  }
  const loaded = transcriptLoader(folder)(root);
  if (loaded === null) throw new Error(`no ${CLAUDE_SESSIONS_DIR}/${root}.jsonl transcript in ${folder}`);
  const entry = savedTurnOf(loaded.parsed, trace.calls, logTurn);
  if (entry === null) {
    throw new Error(`turn ${String(atTurn)}: no saved message holds the tool calls of that turn`);
  }
  if (entry.open.length > 0) {
    throw new Error(`turn ${String(atTurn)} has unanswered tool calls (${entry.open.join(", ")})`);
  }
  if (entry.compactedInside) {
    throw new Error(`turn ${String(atTurn)} was split by a compaction before its tool results landed`);
  }
  return {
    seat,
    session,
    root,
    transcript: loaded.path,
    atTurn,
    transcriptTurn: entry.turn,
    cutEvents: cutAfterTurn(events, seat, session, trace, atTurn),
    preCompaction: entry.turn <= (loaded.parsed.compactions.at(-1) ?? 0),
    command: COMMAND_FOR_SEAT[seat],
  };
}

function resumable(parsed: ParsedTranscript, { turns, calls }: ReturnType<typeof traceOf>) {
  return turns.flatMap(({ turn }, index) => {
    const saved = savedTurnOf(parsed, calls, turn);
    return saved?.open.length === 0 && !saved.compactedInside
      ? [{ atTurn: index + 1, saved: saved.turn }]
      : [];
  });
}

export function resumableTurns(folder: string, events: readonly LogEvent[], session: string): number[] {
  const started = eventsOf(events, ["draft.started", "exam.started"]).find(
    ({ event: { data } }) => data.session === session,
  )?.event;
  if (started === undefined) return [];
  const root = textOf(started.data.conversation, session);
  const loaded = transcriptLoader(folder)(root);
  if (loaded === null) return [];
  const trace = traceOf(events, started.kind === "draft.started" ? "draft" : "exam", session);
  return resumable(loaded.parsed, trace).map(({ atTurn }) => atTurn);
}

function examShapeOf(events: readonly LogEvent[]): string | null {
  const drafted = asRecord(eventsOf(events, "exam.drafted").at(-1)?.event.data.draft);
  const inline = eventsOf(events, "draft.call").findLast(
    ({ event: { data } }) => data.tool === "draft_exam" && asRecord(data.args)?.checks !== undefined,
  )?.event.data.args;
  const source = drafted ?? asRecord(inline);
  if (source === null) return null;
  const plain = source.answerFormat === undefined && source.answer_format === undefined;
  const mode = plain ? "plain-workspace" : "answer_format";
  const lang =
    asString(source.evaluatorLanguage) ?? textOf(source.evaluator_language, plain ? "python" : "ts");
  return `${mode}, ${lang}${Array.isArray(source.checks) ? `, ${plural(source.checks.length, "check")}` : ""}`;
}

function practiceSolveIds(events: readonly LogEvent[], session: string): Set<string> {
  const ids = new Set<string>();
  let active = false;
  for (const {
    event: { kind, data },
  } of eventsOf(events, ["build.started", "build.finished", "solve.started"])) {
    if (kind === "build.started" && data.session === session) active = true;
    else if (kind === "build.finished" && data.session === session) active = false;
    else if (active && kind === "solve.started" && isString(data.solve) && !isString(data.comparison)) {
      ids.add(data.solve);
    }
  }
  return ids;
}

export function artifactSummary(
  events: readonly LogEvent[],
  from: number,
  sessionFilter: string | null = null,
): string[] {
  const stretch = events.slice(from);
  const lines: string[] = [];
  if (sessionFilter === null || sessionFilter.startsWith("d-") || sessionFilter.startsWith("draft-")) {
    const scope =
      sessionFilter === null
        ? stretch
        : stretch.filter(
            ({ data }) =>
              data.session === sessionFilter ||
              data.reader === sessionFilter ||
              asString(data.reader)?.startsWith(`draft-${sessionFilter}-`) === true,
          );
    const verify = tracesIn(scope).filter(
      (item): item is Call => item.part === "call" && item.tool === "verify_dir",
    );
    const audits = countBy(eventsOf(scope, "referee.draft"), ({ event }) =>
      textOf(event.data.verdict, "unknown"),
    );
    const frozen = sessionFilter === null ? eventsOf(stretch, "contract.frozen").length : 0;
    const shape = examShapeOf(scope);
    const parts = [
      ...(shape === null ? [] : [shape]),
      ...(verify.length > 0
        ? [`verify_dir ${String(verify.filter((c) => !c.isError).length)}/${String(verify.length)} ok`]
        : []),
      ...(Object.keys(audits).length > 0 ? [`audits ${countsLine(audits)}`] : []),
      ...(frozen > 0 ? [`frozen ${String(frozen)}`] : []),
    ];
    if (parts.length > 0) lines.push(`artifacts (draft): ${parts.join("; ")}`);
  }
  if (sessionFilter === null || sessionFilter.startsWith("b-")) {
    const versions = eventsOf(stretch, "harness.version").filter(
      ({ event }) => sessionFilter === null || event.data.session === sessionFilter,
    );
    const ids = sessionFilter === null ? null : practiceSolveIds(stretch, sessionFilter);
    const solves = eventsOf(stretch, "solve.finished").filter(
      ({ event }) => ids === null || (isString(event.data.solve) && ids.has(event.data.solve)),
    );
    const latest = asString(versions.at(-1)?.event.data.version)?.slice(0, 8);
    const parts = [
      ...(versions.length > 0
        ? [
            `${plural(versions.length, "harness version")}${latest === undefined ? "" : ` (latest ${latest})`}`,
          ]
        : []),
      ...(solves.length > 0
        ? [
            `solves ${countsLine(countBy(solves, ({ event }) => asString(asRecord(event.data.ending)?.outcome) ?? "unknown"))}`,
          ]
        : []),
    ];
    if (parts.length > 0) lines.push(`artifacts (build): ${parts.join("; ")}`);
  }
  return lines;
}

export function forkCatalog(
  folder: string,
  events: readonly LogEvent[],
  seatFilter: ForkSeat | "all" = "all",
) {
  const load = transcriptLoader(folder);
  const sessions = [];
  const boundarySessions = [];
  for (const seat of seatFilter === "all" ? FORK_SEATS : [seatFilter]) {
    for (const event of events) {
      if (event.kind !== `${seat}.started` || !isString(event.data.session)) continue;
      const { session } = event.data;
      const root = asString(event.data.conversation) ?? session;
      const trace = traceOf(events, seat, session);
      const [errors, slow] = [
        trace.calls.filter(({ isError }) => isError).length,
        trace.calls.filter(isSlow).length,
      ];
      const loaded = load(root);
      if (loaded === null) {
        boundarySessions.push({
          seat,
          session,
          model: textOf(event.data.model, "?"),
          turns: trace.turns.length,
          errors,
          slow,
        });
        continue;
      }
      const lastCompact = loaded.parsed.compactions.at(-1) ?? 0;
      const forkable = resumable(loaded.parsed, trace);
      sessions.push({
        seat,
        session,
        root,
        turns: trace.turns.length,
        forkable: forkable.length,
        errors,
        slow,
        compactions: loaded.parsed.compactions,
        preCompactionUnlockable: forkable.filter(({ saved }) => saved <= lastCompact).length,
      });
    }
  }
  return {
    sessions,
    boundarySessions,
    comparisons: eventsOf(events, "comparison.started").flatMap(({ event }) =>
      isString(event.data.session) ? [event.data.session] : [],
    ),
    lockedSolver: lockedSolverOf(events),
    examShape: examShapeOf(events),
  };
}

export function traceReadingOf(
  folder: string,
  events: readonly LogEvent[],
  from: number,
  sessionFilter: string | ReadonlySet<string> | null = null,
) {
  const matches = (id: string) =>
    sessionFilter === null || (isString(sessionFilter) ? id === sessionFilter : sessionFilter.has(id));
  const stretch = events.slice(from);
  const traces = tracesIn(stretch);
  const load = transcriptLoader(folder);
  const roots = new Map(
    eventsOf(events, [
      "build.started",
      "exam.started",
      "draft.started",
      "solve.started",
      "comparison.started",
    ]).flatMap(({ event: { data } }) =>
      isString(data.session) ? [[data.session, textOf(data.conversation, data.session)] as const] : [],
    ),
  );
  const callsByKey = Map.groupBy(
    traces.filter((item): item is Call => item.part === "call"),
    (c) => `${c.seat}:${c.id}:${String(c.turn ?? -1)}`,
  );
  const fullBySession = Map.groupBy(
    tracesIn(events).filter((item): item is Turn => item.part === "turn"),
    ({ id }) => id,
  );
  const slowCalls: {
    readonly session: string;
    readonly turn: number | null;
    readonly tool: string;
    readonly ms: number;
  }[] = [];
  let totalErrors = 0;
  const perSession = new Map<string, number>();
  const rows = traces
    .filter((item): item is Turn => item.part === "turn" && matches(item.id))
    .map((turn) => {
      const index = (perSession.get(turn.id) ?? 0) + 1;
      perSession.set(turn.id, index);
      const tools = (callsByKey.get(`${turn.seat}:${turn.id}:${String(turn.turn ?? -1)}`) ?? []).map(
        (call) => {
          if (call.isError) totalErrors += 1;
          if (isSlow(call)) {
            slowCalls.push({ session: call.id, turn: call.turn, tool: call.tool, ms: call.ms });
          }
          return {
            tool: call.tool,
            isError: call.isError,
            ms: call.ms,
            errorHead: call.isError ? errorHeadOf(call.text) : "",
            note:
              call.tool === "send_message"
                ? clip(textOf(asRecord(call.args)?.message), 360)
                : !call.isError &&
                    (SIGNAL_TOOLS.has(call.tool) || (turn.seat === "build" && WAIT_TOOLS.has(call.tool)))
                  ? noteHeadOf(call.text)
                  : "",
          };
        },
      );
      const root = roots.get(turn.id);
      const saved = root === undefined ? null : (load(root)?.parsed.turns ?? null);
      const full = fullBySession.get(turn.id);
      const offset =
        saved !== null && root === turn.id && full?.[0]?.turn === 1 && saved.length > full.length
          ? saved.length - full.length
          : 0;
      return {
        seat: turn.seat,
        session: turn.id,
        index,
        logTurn: turn.turn,
        tools,
        thinking:
          saved === null || turn.turn === null
            ? ""
            : clip(saved[offset + turn.turn - 1]?.thinking ?? "", 120),
        billed: turn.billed ?? 0,
      };
    });
  slowCalls.sort((a, b) => b.ms - a.ms);
  const endings = stretch.flatMap(({ kind, data }) =>
    ["draft.finished", "exam.finished", "build.finished"].includes(kind) &&
    isString(data.session) &&
    isString(data.ended) &&
    matches(data.session)
      ? [`${data.session}:${data.ended}`]
      : [],
  );
  return {
    rows,
    totalErrors,
    slowCalls,
    billed: sessionFilter === null ? billedBetween(events, from) : rows.reduce((sum, r) => sum + r.billed, 0),
    endings,
  };
}

export const toolLine = (row: ReturnType<typeof traceReadingOf>["rows"][number]): string =>
  row.tools.length === 0
    ? "(text only)"
    : row.tools
        .map((c) => {
          if (row.seat === "build" && c.tool === "steer") return "steer (host update)";
          const wait = row.seat === "build" && WAIT_TOOLS.has(c.tool);
          const flags = [c.isError ? "ERR" : "", wait || isSlow(c) ? secondsText(c.ms) : ""]
            .filter(Boolean)
            .join(" ");
          return flags === "" ? c.tool : `${c.tool}[${flags}]`;
        })
        .join(", ");

export function formatTraceDiff(
  beforeLabel: string,
  before: ReturnType<typeof traceReadingOf>,
  afterLabel: string,
  after: ReturnType<typeof traceReadingOf>,
): string[] {
  const max = Math.max(before.rows.length, after.rows.length);
  let firstDiff = -1;
  const side = Array.from({ length: max }, (_, i) => {
    const [aText, bText] = [
      before.rows[i] === undefined ? "—" : toolLine(before.rows[i]),
      after.rows[i] === undefined ? "—" : toolLine(after.rows[i]),
    ];
    if (aText !== bText && firstDiff === -1) firstDiff = i + 1;
    return `  +${String(i + 1).padStart(2)}${aText === bText ? "  " : " *"} ${aText}  |  ${bText}`;
  });
  const summary = (label: string, r: ReturnType<typeof traceReadingOf>) =>
    `  ${label}: ${plural(r.rows.length, "turn")}, ${plural(r.totalErrors, "error")}, ${plural(r.slowCalls.length, "slow call")}, $${r.billed.toFixed(2)}, ended ${r.endings.join(", ") || "none"}`;
  return [
    `paired trace diff: ${beforeLabel} vs ${afterLabel}`,
    summary("before", before),
    summary("after ", after),
    firstDiff === -1
      ? "  same tools on every turn (this does not compare what was written)"
      : `  first turn with other tools: post-cut turn +${String(firstDiff)}`,
    ...side.slice(0, 30),
    ...(side.length > 30 ? [`  … ${String(side.length - 30)} more turns`] : []),
  ];
}

function seedFolderOf(log: string): string {
  const folder = dirname(log);
  const seedFile = join(folder, SEED_FILE);
  if (!existsSync(seedFile) || existsSync(join(folder, CLAUDE_SESSIONS_DIR))) return folder;
  const from = asString(asRecord(capturedJsonParse(readFileSync(seedFile, "utf8")))?.from);
  return from !== null && existsSync(join(from, CLAUDE_SESSIONS_DIR)) ? from : folder;
}

const pickRole = <T extends string>(
  value: string | null,
  fallback: T,
  allowed: readonly T[],
  die: CommandArgs["die"],
): T =>
  allowed.find((item) => item === (value ?? fallback)) ??
  die(`--role is ${allowed.join(", ")}, not ${value ?? fallback}`);

async function runCalls(
  named: readonly string[],
  role: TraceRole | "all",
  cutOf: (log: string) => number | null,
  die: CommandArgs["die"],
) {
  const wanted = role === "all" ? TRACE_ROLES : [role];
  const calls = new Map<string, Call>();
  const sessions = new Set<string>();
  const key = ({ at, index }: { at: string; index: number }) => `${at} ${String(index)}`;
  for (const each of named) {
    const log = await logAcross(each);
    if (!existsSync(log)) die(`${log} does not exist`);
    const events = read(log).slice(cutOf(log) ?? 0);
    const traces = tracesIn(events);
    for (const seat of wanted) {
      for (const call of callsOf(traces, seat)) calls.set(key(call), call);
      for (const [index, event] of events.entries()) {
        if (event.kind === `${seat}.started`) sessions.add(key({ at: event.at, index }));
      }
    }
  }
  const all = [...calls.values()];
  const failed = all.filter(({ isError }) => isError);
  const [byTool, failedByTool] = [countBy(all, ({ tool }) => tool), countBy(failed, ({ tool }) => tool)];
  const kinds = countBy(
    failed,
    ({ seat, tool, text }) =>
      `${role === "all" ? `${seat}/` : ""}${tool}: ${errorHeadOf(text).replaceAll(/[\da-f]{12,}|\d+/gu, "N")}`,
  );
  const slowest = all
    .filter(isSlow)
    .toSorted((a, b) => b.ms - a.ms)
    .slice(0, 5);
  const most = (counts: Readonly<Record<string, number>>) =>
    Object.entries(counts).toSorted(([, a], [, b]) => b - a);
  return [
    `${plural(all.length, role === "exam" ? "Examiner call" : `${role} call`)} in ${plural(sessions.size, "session")} over ${plural(named.length, "log")}`,
    ...most(byTool).map(
      ([tool, count]) => `  ${tool} ${String(count)}, failed ${String(failedByTool[tool] ?? 0)}`,
    ),
    "failed calls by kind:",
    ...most(kinds)
      .slice(0, 25)
      .map(([kind, count]) => `  ${String(count).padStart(4)}  ${kind}`),
    ...(slowest.length === 0
      ? []
      : [
          "slowest calls (>=30s):",
          ...slowest.map(
            (c) =>
              `  ${secondsText(c.ms).padStart(7)}  ${c.seat}/${c.id} T${String(c.turn ?? "?")} ${c.tool}`,
          ),
        ]),
  ];
}

async function runForks(args: CommandArgs, rest: readonly string[]): Promise<number> {
  if (rest.length !== 1) args.die("name one campaign or log path");
  const target = rest[0] ?? "";
  const log = existsSync(join(target, LOG_FILE)) ? join(target, LOG_FILE) : await logAcross(target);
  if (!existsSync(log)) args.die(`${log} does not exist`);
  const campaign = basename(dirname(log));
  const cat = forkCatalog(
    seedFolderOf(log),
    read(log),
    pickRole(args.value("role"), "all", FORK_ROLES, args.die),
  );
  const meta = [
    cat.lockedSolver === null
      ? "solver unlocked"
      : `locked solver ${cat.lockedSolver.model} (${cat.lockedSolver.effort})`,
    ...(cat.examShape === null ? [] : [`exam ${cat.examShape}`]),
  ].join("; ");
  const comps = cat.comparisons.map((id) => `  comp  ${id.padEnd(4)} -> --before ${id}`);
  const rows =
    cat.sessions.length === 0
      ? [
          `forkable Claude sessions in ${campaign}: none (cut non-Claude seats with --before <session>)`,
          ...cat.boundarySessions.map(
            (s) =>
              `  ${s.seat.padEnd(5)} ${s.session.padEnd(4)} (${s.model}): ${plural(s.turns, "turn")}, ${plural(s.errors, "error")}, ${plural(s.slow, "slow call")} -> --before ${s.session}`,
          ),
        ]
      : [
          `forkable Claude sessions in ${campaign}:`,
          ...cat.sessions.map(
            (s) =>
              `  ${s.seat.padEnd(5)} ${s.session.padEnd(4)} (${s.root}.jsonl): ${String(s.forkable)}/${String(s.turns)} forkable, ${plural(s.errors, "error")}, ${plural(s.slow, "slow call")}; compactions ${s.compactions.join(", ") || "none"}`,
          ),
        ];
  console.log([`campaign ${campaign}: ${meta}`, ...rows, ...comps].join("\n"));
  return 0;
}

export async function runTraceVerb(
  verb: "calls" | "forks" | "trace",
  args: CommandArgs,
  rest: readonly string[],
  io: {
    readonly cutOf: (log: string) => number | null;
    readonly readSeat: (seat: string) => { readonly log: string; readonly from: number };
    readonly stretch: () => { readonly log: string; readonly from: number };
  },
): Promise<number> {
  if (verb === "calls") {
    if (rest.length === 0) args.die("name the logs or campaign folders to count");
    console.log(
      (
        await runCalls(rest, pickRole(args.value("role"), "exam", ALL_ROLES, args.die), io.cutOf, args.die)
      ).join("\n"),
    );
    return 0;
  }
  if (verb === "forks") return runForks(args, rest);
  const sessionFilter = args.value("session");
  if (rest.length === 2) {
    const [a, b] = [io.readSeat(rest[0] ?? ""), io.readSeat(rest[1] ?? "")];
    console.log(
      formatTraceDiff(
        basename(rest[0] ?? ""),
        traceReadingOf(seedFolderOf(a.log), read(a.log), a.from, sessionFilter),
        basename(rest[1] ?? ""),
        traceReadingOf(seedFolderOf(b.log), read(b.log), b.from, sessionFilter),
      ).join("\n"),
    );
    return 0;
  }
  if (rest.length > 0) args.die("trace takes --seat / --log, or two seat prefixes <before> <after>");
  const stretch = io.stretch();
  const log = await logAcross(stretch.log);
  if (!existsSync(log)) args.die(`${log} does not exist`);
  const events = read(log);
  const r = traceReadingOf(seedFolderOf(log), events, stretch.from, sessionFilter);
  console.log(
    [
      `trace: ${plural(r.rows.length, "turn")}, ${plural(r.totalErrors, "tool error")}, ${plural(r.slowCalls.length, "slow call")} (>=30s), $${r.billed.toFixed(2)} billed; ended ${r.endings.join(", ") || "none yet"}`,
      ...artifactSummary(events, stretch.from, sessionFilter),
      ...r.rows.flatMap((row) => [
        `  ${row.session} T${String(row.logTurn ?? row.index)}: ${toolLine(row)}`,
        ...row.tools.flatMap((c) =>
          c.isError && c.errorHead !== ""
            ? [`    err(${c.tool}): ${c.errorHead}`]
            : c.note !== ""
              ? [`    -> ${c.tool}: ${c.note}`]
              : [],
        ),
        ...(row.thinking === "" ? [] : [`    thought: ${row.thinking}`]),
      ]),
      ...(r.slowCalls.length === 0
        ? []
        : [
            "slowest calls (>=30s):",
            ...r.slowCalls
              .slice(0, 5)
              .map((c) => `  - ${c.session} T${String(c.turn ?? "?")}: ${c.tool} ${secondsText(c.ms)}`),
          ]),
    ].join("\n"),
  );
  return 0;
}
