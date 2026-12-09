import type { CommandArgs } from "#skills/main/cli.ts";
import {
  CLAUDE_SESSIONS_DIR,
  type ParsedTranscript,
  transcriptTurns,
} from "#src/agent/backends/claude-transcript.ts";
import { EXAMINE } from "#src/campaign/admission.ts";
import { EXAMINER_HOMES } from "#src/examiner/shell.ts";
import { LOG_FILE, type LogEvent, read } from "#src/kernel/log.ts";
import { billedBetween } from "#src/kernel/meter.ts";
import { practiceRan } from "#src/kernel/solves.ts";
import { type Call, callsOf, SEATS, type Seat, traceOf, tracesIn, type Turn } from "#src/kernel/trace.ts";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isString } from "#src/meta/json-shape.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { countBy } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import { seedCampaign } from "#tools/runs/manage.ts";
import { BUILDER, CAMPAIGNS, DRAFT, SEED_FILE } from "#tools/runs/registry.ts";
import { logAcross } from "#tools/runs/snapshots.ts";

type ForkSeat = "draft" | "exam" | "build";
type AngleKind = "friction" | "sink" | "pivot" | "control";

interface ForkCandidate {
  readonly seat: ForkSeat;
  readonly session: string;
  readonly atTurn: number;
  readonly cutEvents: number;
  readonly preCompaction: boolean;
  readonly kind: AngleKind;
  readonly why: string;
  readonly stateNote: string;
}

interface TurnRow {
  readonly seat: Seat;
  readonly session: string;
  readonly index: number;
  readonly logTurn: number | null;
  readonly tools: readonly {
    readonly tool: string;
    readonly isError: boolean;
    readonly ms: number | null;
    readonly errorHead: string;
  }[];
  readonly thinking: string;
  readonly billed: number;
}

const FORK_SEATS: readonly ForkSeat[] = ["draft", "exam", "build"];
const FORK_ROLES: readonly (ForkSeat | "all")[] = [...FORK_SEATS, "all"];
const ALL_ROLES: readonly (Seat | "all")[] = [...SEATS, "all"];
const SLOW_MS = 30_000;
const ERROR_LINE = /error|denied|not found|no such|not permitted|timed out|refused|invalid|cannot|failed/iu;
const PIVOT_TOOLS = new Set([
  "compare",
  "examine",
  "draft_exam",
  "propose_tasks",
  "retire_tasks",
  "finish",
  "read_reviews",
]);
const WRITE_TOOLS = new Set(["write", "edit", "bash"]);
const WAIT_TOOLS = new Set(["compare", "wait", "practice"]);
const COMMAND_FOR_SEAT: Readonly<Record<ForkSeat, string>> = { draft: DRAFT, exam: EXAMINE, build: BUILDER };

const clip = (text: string, max = 110): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const secondsText = (ms: number | null): string => (ms === null ? "" : `${(ms / 1000).toFixed(1)}s`);
const errorHeadOf = (text: string): string => {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  return clip((lines.findLast((line) => ERROR_LINE.test(line)) ?? lines[0] ?? "").trim(), 90);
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

function seatForSession(events: readonly LogEvent[], session: string) {
  for (const seat of FORK_SEATS) {
    const started = events.find(({ kind, data }) => kind === `${seat}.started` && data.session === session);
    if (started !== undefined) {
      return { seat, root: isString(started.data.conversation) ? started.data.conversation : session };
    }
  }
  return null;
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
  const next = trace.turns[atTurn];
  if (next !== undefined) return next.index;
  const lastCall = trace.calls.findLast(({ turn }) => turn === current.turn)?.index ?? current.index;
  const fin = events.findIndex(
    ({ kind, data }, i) => i > current.index && kind === `${seat}.finished` && data.session === session,
  );
  return fin !== -1 && fin > lastCall ? fin : lastCall + 1;
}

function stateNoteFor(
  folder: string,
  events: readonly LogEvent[],
  seat: ForkSeat,
  session: string,
  cutEvents: number,
): string {
  const prefix = events.slice(0, cutEvents);
  if (seat === "build") {
    const started = prefix.find(({ kind, data }) => kind === "build.started" && data.session === session);
    let snapIdx = started === undefined ? -1 : prefix.indexOf(started);
    let digest = isString(started?.data.parent) ? started.data.parent.slice(0, 8) : "?";
    for (const [i, { kind, data }] of prefix.entries()) {
      if (kind === "build.checkpoint" && data.session === session && isString(data.harness)) {
        [snapIdx, digest] = [i, data.harness.slice(0, 8)];
      }
    }
    const prac = practiceRan(prefix).at(-1);
    if (prac !== undefined && prac.started > snapIdx) {
      [snapIdx, digest] = [prac.started, prac.under.harness.slice(0, 8)];
    }
    const edits = callsOf(tracesIn(prefix.slice(snapIdx + 1)), "build").filter(
      ({ id, tool }) => id === session && WRITE_TOOLS.has(tool),
    ).length;
    return edits === 0
      ? `harness clean @${digest}`
      : `harness: ${plural(edits, "edit/bash call")} since @${digest}`;
  }
  const writes = callsOf(tracesIn(prefix), seat).filter(
    ({ id, tool }) => id === session && WRITE_TOOLS.has(tool),
  ).length;
  if (seat === "draft") {
    return writes === 0
      ? "draft home clean"
      : `draft home: ${plural(writes, "write/bash call")} not in snapshot`;
  }
  const prior = prefix.findLast(
    ({ kind, data }) => (kind === "exam.finished" || kind === "draft.finished") && isString(data.session),
  )?.data.session;
  const snap =
    isString(prior) && existsSync(join(folder, EXAMINER_HOMES, `${prior}.json`)) ? prior : "opening";
  return writes === 0
    ? `home matches ${snap} snapshot`
    : `home: ${plural(writes, "write/bash call")} in ${session} since ${snap} snapshot`;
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
  const found = seatForSession(events, session);
  if (found === null) throw new Error(`session ${session} was not found in ${join(folder, LOG_FILE)}`);
  const { seat, root } = found;
  const trace = traceOf(events, seat, session);
  const logTurn = trace.turns[atTurn - 1]?.turn;
  if (logTurn === null || logTurn === undefined) {
    throw new Error(
      `--at-turn ${String(atTurn)}: session ${session} recorded ${plural(trace.turns.length, "turn")}`,
    );
  }
  const transcriptTurn = root === session ? atTurn : logTurn;
  const loaded = transcriptLoader(folder)(root);
  if (loaded === null) throw new Error(`no ${CLAUDE_SESSIONS_DIR}/${root}.jsonl transcript in ${folder}`);
  const entry = loaded.parsed.turns[transcriptTurn - 1];
  if (entry === undefined) {
    throw new Error(
      `turn ${String(atTurn)} (transcript turn ${String(transcriptTurn)}) exceeds ${String(loaded.parsed.turns.length)} saved turns`,
    );
  }
  if (entry.open.length > 0) {
    throw new Error(`turn ${String(atTurn)} has unanswered tool calls (${entry.open.join(", ")})`);
  }
  if (entry.compactedInside) {
    throw new Error(`turn ${String(atTurn)} was split by a compaction before its tool results landed`);
  }
  const cutEvents = cutAfterTurn(events, seat, session, trace, atTurn);
  return {
    seat,
    session,
    root,
    transcript: loaded.path,
    atTurn,
    transcriptTurn,
    cutEvents,
    preCompaction: transcriptTurn <= (loaded.parsed.compactions.at(-1) ?? 0),
    stateNote: stateNoteFor(folder, events, seat, session, cutEvents),
    command: COMMAND_FOR_SEAT[seat],
  };
}

function classifyTurn(
  seat: ForkSeat,
  curr: readonly Call[],
  next: readonly Call[],
  between: readonly LogEvent[],
): { readonly kind: AngleKind; readonly why: string } | null {
  const err = next.find(({ isError }) => isError);
  if (err !== undefined) {
    return { kind: "friction", why: `before ${err.tool} error: ${errorHeadOf(err.text)}` };
  }
  const fault = next.find(
    ({ tool, text }) =>
      (tool === "draft_exam" && text.startsWith("The draft does not stand")) ||
      (tool === "propose_tasks" && /refused|rejected|invalid/iu.test(text.slice(0, 140))),
  );
  if (fault !== undefined) {
    return {
      kind: "friction",
      why: `before ${fault.tool} fault: ${clip(fault.text.split("\n")[0] ?? "", 75)}`,
    };
  }
  const slow = next.find(({ tool, ms }) => !WAIT_TOOLS.has(tool) && ms !== null && ms >= SLOW_MS);
  if (slow !== undefined) return { kind: "sink", why: `before slow ${slow.tool} (${secondsText(slow.ms)})` };
  const trans = between.find(({ kind }) =>
    ["comparison.reported", "harness.promoted", "harness.reverted", "referee.draft"].includes(kind),
  );
  if (trans !== undefined) {
    const detail = isString(trans.data.reading)
      ? trans.data.reading
      : isString(trans.data.verdict)
        ? trans.data.verdict
        : trans.kind;
    return { kind: "pivot", why: `after ${trans.kind} (${detail})` };
  }
  const pivot = next.find(({ tool }) => PIVOT_TOOLS.has(tool));
  if (pivot !== undefined) return { kind: "pivot", why: `before ${pivot.tool}` };
  const currErr = curr.find(({ isError }) => isError);
  if (currErr !== undefined) return { kind: "friction", why: `after ${currErr.tool} error (escape check)` };
  const clean =
    (seat === "draft" &&
      next.some(({ tool, text }) => tool === "draft_exam" && text.startsWith("The draft stands"))) ||
    (seat === "exam" && next.some(({ tool, isError }) => tool === "propose_tasks" && !isError)) ||
    (seat === "build" &&
      next.some(({ tool, isError }) => (tool === "practice" || tool === "check_harness") && !isError));
  return clean
    ? {
        kind: "control",
        why: `clean ${[...new Set(next.map(({ tool }) => tool))].join(", ")} (positive control)`,
      }
    : null;
}

export function forkCatalog(
  folder: string,
  events: readonly LogEvent[],
  seatFilter: ForkSeat | "all" = "all",
) {
  const load = transcriptLoader(folder);
  const sessions: {
    readonly seat: ForkSeat;
    readonly session: string;
    readonly root: string;
    readonly turns: number;
    readonly forkable: number;
    readonly compactions: readonly number[];
    readonly preCompactionUnlockable: number;
  }[] = [];
  const boundarySessions: {
    readonly seat: ForkSeat;
    readonly session: string;
    readonly model: string;
    readonly turns: number;
    readonly errors: number;
    readonly slow: number;
  }[] = [];
  const candidates: ForkCandidate[] = [];
  for (const seat of seatFilter === "all" ? FORK_SEATS : [seatFilter]) {
    for (const event of events) {
      if (event.kind !== `${seat}.started` || !isString(event.data.session)) continue;
      const session = event.data.session;
      const root = isString(event.data.conversation) ? event.data.conversation : session;
      const trace = traceOf(events, seat, session);
      const loaded = load(root);
      if (loaded === null) {
        boundarySessions.push({
          seat,
          session,
          model: isString(event.data.model) ? event.data.model : "?",
          turns: trace.turns.length,
          errors: trace.calls.filter(({ isError }) => isError).length,
          slow: trace.calls.filter(({ tool, ms }) => !WAIT_TOOLS.has(tool) && ms !== null && ms >= SLOW_MS)
            .length,
        });
        continue;
      }
      const lastCompact = loaded.parsed.compactions.at(-1) ?? 0;
      const byTurn = Map.groupBy(trace.calls, ({ turn }) => turn ?? -1);
      let [forkable, preCompact] = [0, 0];
      for (const [idx, turn] of trace.turns.entries()) {
        const atTurn = idx + 1;
        const tTurn = root === session ? atTurn : (turn.turn ?? -1);
        const saved = loaded.parsed.turns[tTurn - 1];
        if (saved === undefined || saved.open.length > 0 || saved.compactedInside) continue;
        forkable += 1;
        const preCompaction = tTurn <= lastCompact;
        if (preCompaction) preCompact += 1;
        const cutEvents = cutAfterTurn(events, seat, session, trace, atTurn);
        const nextTurn = trace.turns[idx + 1];
        const hit = classifyTurn(
          seat,
          byTurn.get(turn.turn ?? -1) ?? [],
          nextTurn === undefined ? [] : (byTurn.get(nextTurn.turn ?? -1) ?? []),
          events.slice(turn.index + 1, cutEvents),
        );
        if (hit !== null) {
          candidates.push({
            seat,
            session,
            atTurn,
            cutEvents,
            preCompaction,
            ...hit,
            stateNote: stateNoteFor(folder, events, seat, session, cutEvents),
          });
        }
      }
      sessions.push({
        seat,
        session,
        root,
        turns: trace.turns.length,
        forkable,
        compactions: loaded.parsed.compactions,
        preCompactionUnlockable: preCompact,
      });
    }
  }
  return { sessions, boundarySessions, candidates };
}

function curateCandidates(candidates: readonly ForkCandidate[]): ForkCandidate[] {
  const isClean = ({ stateNote }: ForkCandidate) =>
    stateNote.startsWith("harness clean") ||
    stateNote.startsWith("home matches") ||
    stateNote.endsWith("clean");
  const kinds: readonly AngleKind[] = ["friction", "sink", "pivot", "control"];
  return kinds.flatMap((kind) => {
    const own = candidates.filter((item) => item.kind === kind);
    const buckets = FORK_SEATS.map((seat) =>
      own.filter((item) => item.seat === seat).toSorted((a, b) => Number(isClean(b)) - Number(isClean(a))),
    ).filter((list) => list.length > 0);
    const picked: ForkCandidate[] = [];
    for (let round = 0; picked.length < 4; round += 1) {
      let added = false;
      for (const bucket of buckets) {
        const next = bucket[round];
        if (next !== undefined && picked.length < 4) {
          picked.push(next);
          added = true;
        }
      }
      if (!added) break;
    }
    return picked;
  });
}

function formatForkCatalog(
  campaign: string,
  catalog: ReturnType<typeof forkCatalog>,
  showAll: boolean,
): string[] {
  const lines = [`forkable Claude sessions in ${campaign}:`];
  if (catalog.sessions.length === 0) {
    lines.push("  none (no claude-sessions/*.jsonl transcripts; non-Claude seats cut at --before <session>)");
    if (catalog.boundarySessions.length > 0) {
      lines.push("\nsession-boundary cuts from log.jsonl:");
      for (const s of catalog.boundarySessions) {
        lines.push(
          `  ${s.seat.padEnd(5)} ${s.session.padEnd(4)} (${s.model}): ${plural(s.turns, "turn")}, ${plural(s.errors, "error")}, ${plural(s.slow, "slow call")} -> --before ${s.session}`,
        );
      }
      const first = catalog.boundarySessions[0];
      if (first !== undefined) {
        lines.push(
          `\nsession-boundary seed command:\n  bun run runs seed --from ${campaign} --name sim-<what> --before ${first.session}`,
        );
      }
    }
    return lines;
  }
  for (const s of catalog.sessions) {
    const compact =
      s.compactions.length === 0
        ? "0 compactions"
        : `compacted after turn ${s.compactions.join(", ")} (${String(s.preCompactionUnlockable)} pre-compaction turns unlocked)`;
    lines.push(
      `  ${s.seat.padEnd(5)} ${s.session.padEnd(4)} (${s.root}.jsonl): ${String(s.forkable)}/${String(s.turns)} forkable; ${compact}`,
    );
  }
  const picked = showAll ? catalog.candidates : curateCandidates(catalog.candidates);
  if (picked.length === 0) {
    return [...lines, "no standout friction, sink, pivot, or control candidates detected"];
  }
  lines.push(
    showAll
      ? `\nall ${String(picked.length)} candidate fork points:`
      : "\ncurated smart-fork angles (pass --all for every turn):",
  );
  for (const item of picked) {
    const tag = item.preCompaction ? " [pre-compaction]" : "";
    lines.push(
      `  [${item.kind.padEnd(8)}] ${item.session} turn ${String(item.atTurn)} (cut --events ${String(item.cutEvents)})${tag}: ${item.why} | ${item.stateNote}`,
    );
  }
  const first = picked[0];
  if (first !== undefined) {
    lines.push(
      `\naligned seed command:\n  bun .claude/skills/system-path-simulation/scripts/live-seat.ts cut --from ${campaign} --tree <worktree> --name sim-<what> --session ${first.session} --at-turn ${String(first.atTurn)}`,
    );
  }
  return lines;
}

export function traceReadingOf(
  folder: string,
  events: readonly LogEvent[],
  from: number,
  sessionFilter: string | null = null,
) {
  const stretch = events.slice(from);
  const traces = tracesIn(stretch);
  const load = transcriptLoader(folder);
  const roots = new Map(
    events.flatMap(({ kind, data }) =>
      kind.endsWith(".started") && isString(data.session)
        ? [[data.session, isString(data.conversation) ? data.conversation : data.session] as const]
        : [],
    ),
  );
  const callsByKey = Map.groupBy(
    traces.filter((item): item is Call => item.part === "call"),
    (c) => `${c.seat}:${c.id}:${String(c.turn ?? -1)}`,
  );
  const fullBySession = new Map<string, { count: number; firstTurn: number | null }>();
  for (const item of tracesIn(events)) {
    if (item.part !== "turn") continue;
    const prev = fullBySession.get(item.id);
    if (prev === undefined) fullBySession.set(item.id, { count: 1, firstTurn: item.turn });
    else prev.count += 1;
  }
  const turns = traces
    .filter((item): item is Turn => item.part === "turn")
    .filter((item) => sessionFilter === null || item.id === sessionFilter);
  const rows: TurnRow[] = [];
  const slowCalls: {
    readonly session: string;
    readonly turn: number | null;
    readonly tool: string;
    readonly ms: number;
  }[] = [];
  const errorStreaks: string[] = [];
  let [totalErrors, streakStart, streakLen, lastSession] = [0, -1, 0, ""];
  const flush = (recovered: boolean) => {
    if (streakLen >= 2) {
      errorStreaks.push(
        `${lastSession} turns ${String(streakStart)}..${String(streakStart + streakLen - 1)} (${String(streakLen)} consecutive error turns, ${recovered ? "recovered" : "ended in error"})`,
      );
    }
    [streakStart, streakLen] = [-1, 0];
  };
  const perSession = new Map<string, number>();
  for (const turn of turns) {
    if (turn.id !== lastSession) {
      flush(false);
      lastSession = turn.id;
    }
    const idx = (perSession.get(turn.id) ?? 0) + 1;
    perSession.set(turn.id, idx);
    const calls = (callsByKey.get(`${turn.seat}:${turn.id}:${String(turn.turn ?? -1)}`) ?? []).map((call) => {
      if (call.isError) totalErrors += 1;
      if (!WAIT_TOOLS.has(call.tool) && call.ms !== null && call.ms >= SLOW_MS) {
        slowCalls.push({ session: call.id, turn: call.turn, tool: call.tool, ms: call.ms });
      }
      return {
        tool: call.tool,
        isError: call.isError,
        ms: call.ms,
        errorHead: call.isError ? errorHeadOf(call.text) : "",
      };
    });
    if (calls.some(({ isError }) => isError) || turn.error !== null) {
      if (streakLen === 0) streakStart = turn.turn ?? idx;
      streakLen += 1;
    } else if (streakLen > 0) flush(true);
    const root = roots.get(turn.id);
    const saved = root === undefined ? null : (load(root)?.parsed.turns ?? null);
    const full = fullBySession.get(turn.id);
    const offset =
      saved !== null &&
      root === turn.id &&
      full !== undefined &&
      full.firstTurn === 1 &&
      saved.length > full.count
        ? saved.length - full.count
        : 0;
    const thinking =
      saved === null || turn.turn === null ? "" : clip(saved[offset + turn.turn - 1]?.thinking ?? "", 120);
    rows.push({
      seat: turn.seat,
      session: turn.id,
      index: idx,
      logTurn: turn.turn,
      tools: calls,
      thinking,
      billed: turn.billed ?? 0,
    });
  }
  flush(false);
  slowCalls.sort((a, b) => b.ms - a.ms);
  const endings = stretch.flatMap(({ kind, data }) =>
    (kind === "draft.finished" || kind === "exam.finished" || kind === "build.finished") &&
    isString(data.session) &&
    isString(data.ended) &&
    (sessionFilter === null || data.session === sessionFilter)
      ? [`${data.session}:${data.ended}`]
      : [],
  );
  const billed =
    sessionFilter === null ? billedBetween(events, from) : rows.reduce((sum, r) => sum + r.billed, 0);
  return { rows, totalErrors, errorStreaks, slowCalls, billed, endings };
}

const toolLine = (row: TurnRow): string =>
  row.tools.length === 0
    ? "(text only)"
    : row.tools
        .map(({ tool, isError, ms }) => {
          const flags = [
            isError ? "ERR" : "",
            !WAIT_TOOLS.has(tool) && ms !== null && ms >= SLOW_MS ? secondsText(ms) : "",
          ]
            .filter(Boolean)
            .join(" ");
          return flags === "" ? tool : `${tool}[${flags}]`;
        })
        .join(", ");

function formatTrace(r: ReturnType<typeof traceReadingOf>): string[] {
  const lines = [
    `trace: ${plural(r.rows.length, "turn")}, ${plural(r.totalErrors, "tool error")}, ${plural(r.slowCalls.length, "slow call")} (>=30s), $${r.billed.toFixed(2)} billed; ended ${r.endings.join(", ") || "none yet"}`,
  ];
  for (const row of r.rows) {
    lines.push(`  ${row.session} T${String(row.logTurn ?? row.index)}: ${toolLine(row)}`);
    for (const c of row.tools) {
      if (c.isError && c.errorHead !== "") lines.push(`    err(${c.tool}): ${c.errorHead}`);
    }
    if (row.thinking !== "") lines.push(`    thought: ${row.thinking}`);
  }
  if (r.errorStreaks.length > 0) lines.push("error streaks:", ...r.errorStreaks.map((s) => `  - ${s}`));
  if (r.slowCalls.length > 0) {
    lines.push(
      "slowest calls (>=30s):",
      ...r.slowCalls
        .slice(0, 5)
        .map((c) => `  - ${c.session} T${String(c.turn ?? "?")}: ${c.tool} ${secondsText(c.ms)}`),
    );
  }
  return lines;
}

export function formatTraceDiff(
  beforeLabel: string,
  before: ReturnType<typeof traceReadingOf>,
  afterLabel: string,
  after: ReturnType<typeof traceReadingOf>,
): string[] {
  const max = Math.max(before.rows.length, after.rows.length);
  let firstDiff = -1;
  const side: string[] = [];
  for (let i = 0; i < max; i += 1) {
    const [a, b] = [before.rows[i], after.rows[i]];
    const [aText, bText] = [a === undefined ? "—" : toolLine(a), b === undefined ? "—" : toolLine(b)];
    const diff = aText !== bText;
    if (diff && firstDiff === -1) firstDiff = i + 1;
    side.push(`  +${String(i + 1).padStart(2)}${diff ? " *" : "  "} ${aText}  |  ${bText}`);
  }
  return [
    `paired trace diff: ${beforeLabel} vs ${afterLabel}`,
    `  before: ${plural(before.rows.length, "turn")}, ${plural(before.totalErrors, "error")}, ${plural(before.slowCalls.length, "slow call")}, $${before.billed.toFixed(2)}, ended ${before.endings.join(", ") || "none"}`,
    `  after:  ${plural(after.rows.length, "turn")}, ${plural(after.totalErrors, "error")}, ${plural(after.slowCalls.length, "slow call")}, $${after.billed.toFixed(2)}, ended ${after.endings.join(", ") || "none"}`,
    firstDiff === -1
      ? "  first divergence: none (identical tool/error sequence)"
      : `  first divergence: post-cut turn +${String(firstDiff)}`,
    ...side.slice(0, 30),
    ...(side.length > 30 ? [`  … ${String(side.length - 30)} more turns`] : []),
  ];
}

async function seatCallCensus(
  named: readonly string[],
  role: Seat | "all",
  cutOf: (log: string) => number | null,
  die: CommandArgs["die"],
): Promise<string[]> {
  const wanted = role === "all" ? SEATS : [role];
  const calls = new Map<string, Call>();
  const [wentOn, sessions] = [new Set<string>(), new Set<string>()];
  const key = ({ at, index }: { at: string; index: number }) => `${at} ${String(index)}`;
  for (const each of named) {
    const log = await logAcross(each);
    if (!existsSync(log)) die(`${log} does not exist`);
    const events = read(log).slice(cutOf(log) ?? 0);
    const traces = tracesIn(events);
    for (const seat of wanted) {
      const own = callsOf(traces, seat);
      for (const [at, call] of own.entries()) {
        calls.set(key(call), call);
        if (call.tool === "finish" && own.slice(at + 1).some(({ id }) => id === call.id)) {
          wentOn.add(key(call));
        }
      }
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
    .filter(
      (c): c is Call & { readonly ms: number } => !WAIT_TOOLS.has(c.tool) && c.ms !== null && c.ms >= SLOW_MS,
    )
    .toSorted((a, b) => b.ms - a.ms)
    .slice(0, 5);
  const most = (counts: Readonly<Record<string, number>>) =>
    Object.entries(counts).toSorted(([, a], [, b]) => b - a);
  return [
    `${plural(all.length, role === "exam" ? "Examiner call" : `${role} call`)} in ${plural(sessions.size, "session")} over ${plural(named.length, "log")}, each call once`,
    ...most(byTool).map(
      ([tool, count]) => `  ${tool} ${String(count)}, failed ${String(failedByTool[tool] ?? 0)}`,
    ),
    "failed calls by kind, the commonest first:",
    ...most(kinds)
      .slice(0, 30)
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
    `finish ${String(all.filter(({ tool }) => tool === "finish").length)}, the session went on after ${String(wentOn.size)}`,
  ];
}

function seedFolderOf(log: string): string {
  const folder = dirname(log);
  const seedFile = join(folder, SEED_FILE);
  if (!existsSync(seedFile)) return folder;
  const from = asRecord(capturedJsonParse(readFileSync(seedFile, "utf8")))?.from;
  return existsSync(join(folder, CLAUDE_SESSIONS_DIR))
    ? folder
    : isString(from) && existsSync(join(from, CLAUDE_SESSIONS_DIR))
      ? from
      : folder;
}

function forkCommandPreview(cut: ReturnType<typeof resolveCutEvent>, name: string): string {
  const common = `--fork-from ${cut.session} --at-turn ${String(cut.atTurn)}`;
  if (cut.seat === "build") {
    return `bun .claude/skills/system-path-simulation/scripts/live-seat.ts start --tree <tree> --name ${name} --out <scratch>/${name} --cap 6 --minutes 20 --login <N> --model <model> -- ${BUILDER} --moves 1 ${common}`;
  }
  const flag = cut.seat === "draft" ? "--examiner <model>" : "--examiner <model> --examiner-effort <effort>";
  return `bun .claude/skills/system-path-simulation/scripts/live-seat.ts start --tree <tree> --name ${name} --out <scratch>/${name} --cap 6 --minutes 20 --login <N> -- ${cut.command} --session ${cut.seat === "draft" ? "d" : "x"}-sim ${flag} ${common}`;
}

function pickRole<T extends string>(
  value: string | null,
  fallback: T,
  allowed: readonly T[],
  die: CommandArgs["die"],
): T {
  const chosen = value ?? fallback;
  return allowed.find((item) => item === chosen) ?? die(`--role is ${allowed.join(", ")}, not ${chosen}`);
}

async function runCut(args: CommandArgs): Promise<number> {
  const [fromArg, tree, name, session] = [
    args.required("from"),
    args.required("tree"),
    args.required("name"),
    args.required("session"),
  ];
  const atTurn = args.int("at-turn") ?? args.die("--at-turn is required");
  if (!name.startsWith("sim-")) args.die(`--name ${name}: a simulation seed starts with sim-`);
  const source = existsSync(join(fromArg, LOG_FILE)) ? fromArg : dirname(await logAcross(fromArg, "whole"));
  const log = join(source, LOG_FILE);
  if (!existsSync(log)) args.die(`${log} does not exist`);
  const resolved = resolveCutEvent(source, read(log), session, atTurn);
  const target = join(tree, CAMPAIGNS, name);
  seedCampaign(source, target, { events: String(resolved.cutEvents) });
  if (args.flag("json")) {
    console.log(capturedJsonStringify({ ...resolved, target, basename: basename(target) }, null, 2));
    return 0;
  }
  const tag = resolved.preCompaction ? " [pre-compaction unlocked]" : "";
  console.log(
    `seeded ${name} in ${tree} at event ${String(resolved.cutEvents)} (${resolved.session} turn ${String(resolved.atTurn)}, transcript turn ${String(resolved.transcriptTurn)}${tag})`,
  );
  console.log(`  state: ${resolved.stateNote}`);
  console.log(`  run:   ${forkCommandPreview(resolved, name)}`);
  return 0;
}

export async function runTraceVerb(
  verb: "calls" | "forks" | "cut" | "trace",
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
        await seatCallCensus(
          rest,
          pickRole(args.value("role"), "exam", ALL_ROLES, args.die),
          io.cutOf,
          args.die,
        )
      ).join("\n"),
    );
    return 0;
  }
  if (verb === "forks") {
    if (rest.length !== 1) args.die("name one campaign or log path");
    const target = rest[0] ?? "";
    const log = existsSync(join(target, LOG_FILE)) ? join(target, LOG_FILE) : await logAcross(target);
    if (!existsSync(log)) args.die(`${log} does not exist`);
    const catalog = forkCatalog(
      seedFolderOf(log),
      read(log),
      pickRole(args.value("role"), "all", FORK_ROLES, args.die),
    );
    console.log(formatForkCatalog(basename(dirname(log)), catalog, args.flag("all")).join("\n"));
    return 0;
  }
  if (verb === "cut") return runCut(args);
  const sessionFilter = args.value("session");
  if (rest.length === 2) {
    const [a, b] = [io.readSeat(rest[0] ?? ""), io.readSeat(rest[1] ?? "")];
    const [before, after] = [
      traceReadingOf(seedFolderOf(a.log), read(a.log), a.from, sessionFilter),
      traceReadingOf(seedFolderOf(b.log), read(b.log), b.from, sessionFilter),
    ];
    console.log(formatTraceDiff(basename(rest[0] ?? ""), before, basename(rest[1] ?? ""), after).join("\n"));
    return 0;
  }
  if (rest.length > 0) args.die("trace takes --seat / --log, or two seat prefixes <before> <after>");
  const stretch = io.stretch();
  const log = await logAcross(stretch.log);
  if (!existsSync(log)) args.die(`${log} does not exist`);
  console.log(
    formatTrace(traceReadingOf(seedFolderOf(log), read(log), stretch.from, sessionFilter)).join("\n"),
  );
  return 0;
}
