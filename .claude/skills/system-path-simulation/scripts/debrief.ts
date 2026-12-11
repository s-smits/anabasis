import type { Api, AssistantMessage, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { antigravityExecutable, servedByAntigravity } from "#src/agent/backends/antigravity-auth.ts";
import { servedByClaude } from "#src/agent/backends/claude.ts";
import {
  CLAUDE_SESSIONS_DIR,
  type ClaudeFork,
  transcriptTurns,
} from "#src/agent/backends/claude-transcript.ts";
import { backends } from "#src/agent/backends/models.ts";
import { type AgentRun, runAgent, textsOf } from "#src/agent/session.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { type LogEvent, read } from "#src/kernel/log.ts";
import { traceOf, tracesIn, type Turn } from "#src/kernel/trace.ts";
import { boundText } from "#src/meta/bounded-text.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "#src/meta/filesystem.ts";
import { asString, isString } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { dirname, join } from "#src/meta/path.ts";
import { isSafePathSegment } from "#src/meta/path-segment.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { plural } from "#src/meta/text.ts";
import { modelNamed, sweepOptions } from "#tools/campaign/campaign.ts";
import { seats as seatFlags } from "#tools/runs/fresh.ts";
import { loginEnv } from "#tools/runs/manage.ts";
import { seatFlagsOf } from "#tools/runs/receipt.ts";
import { BUILDER } from "#tools/runs/registry.ts";
import { requireCodexReady } from "./seat-tools.ts";
import { artifactSummary, toolLine, traceReadingOf } from "./trace-forks.ts";

type DebriefSeatKind = "draft" | "exam" | "build" | "comparison" | "campaign";

interface DebriefSeat {
  readonly seat: DebriefSeatKind;
  readonly session: string | null;
  readonly model: string | null;
  readonly effort: ThinkingLevel;
  readonly mode: "forked-session" | "trace-replay";
  readonly fork: ClaudeFork | null;
  readonly reason: string;
}

interface DebriefPrompt {
  readonly system: string;
  readonly opening: string;
}

interface DebriefModelCall {
  readonly model: string;
  readonly effort: ThinkingLevel;
  readonly system: string;
  readonly opening: string;
  readonly fork: ClaudeFork | null;
}

interface DebriefModelReply {
  readonly text: string;
  readonly billed: number;
  readonly crash: string | null;
}

const SEAT_STARTS: readonly (readonly [DebriefSeatKind, string])[] = [
  ["draft", "draft.started"],
  ["exam", "exam.started"],
  ["build", "build.started"],
  ["comparison", "comparison.started"],
];
const EFFORTS: readonly ThinkingLevel[] = ["low", "medium", "high", "xhigh"];
const NUMBERED_CLAUDE_TOKEN = /^CLAUDE_CODE_OAUTH_TOKEN\d+$/u;
const DEBRIEF_TIMEOUT_MS = 180_000;
const READING_BYTES = 4000;
const TRACE_BYTES = 16_000;
const TEXT_SECTION_BYTES = 4000;
const TURN_TEXT_BYTES = 1500;
const MAX_TRACE_ROWS = 40;

function normalizeModel(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.includes(",")) {
    throw new Error(
      `--model ${raw}: debrief takes one model (e.g. opus, gpt-6.2-sol, or provider/id), not a multi-seat list`,
    );
  }
  if (trimmed.includes("/")) return trimmed;
  const alias = trimmed === "gpt-6.2-sol" ? "gpt" : trimmed;
  const resolved = seatFlagsOf(seatFlags(alias, undefined).seated).builder;
  if (resolved === undefined) throw new Error(`could not resolve debrief model ${trimmed}`);
  return resolved;
}

function parseEffort(chosen: string): ThinkingLevel {
  const found = EFFORTS.find((level) => level === chosen);
  if (found === undefined) {
    throw new Error(`--effort ${chosen}: expected one of ${EFFORTS.join(", ")}`);
  }
  return found;
}

function modelForSeat(
  seat: DebriefSeatKind,
  started: LogEvent | undefined,
  command: readonly string[],
  events: readonly LogEvent[],
): string | null {
  const recorded = asString(started?.data.model);
  if (recorded !== null) return recorded;
  const flags = seatFlagsOf(command);
  const openingSeats = openingOf(events)?.seats;
  if (seat === "draft" || seat === "exam") {
    return flags.examiner ?? openingSeats?.examiner?.model ?? Object.values(flags).find(isString) ?? null;
  }
  if (seat === "build") {
    return flags.builder ?? openingSeats?.builder?.model ?? Object.values(flags).find(isString) ?? null;
  }
  if (seat === "comparison") {
    return flags.reviewer ?? openingSeats?.reviewer?.model ?? Object.values(flags).find(isString) ?? null;
  }
  return (
    Object.values(flags).find(isString) ??
    openingSeats?.builder?.model ??
    openingSeats?.examiner?.model ??
    null
  );
}

function claudeForkFor(input: {
  readonly folder: string;
  readonly events: readonly LogEvent[];
  readonly seat: "draft" | "exam" | "build";
  readonly session: string;
  readonly started: LogEvent | undefined;
  readonly model: string;
  readonly recordedModel: string | null;
}): { readonly fork: ClaudeFork | null; readonly reason: string } {
  const { folder, events, seat, session, started, model, recordedModel } = input;
  if (recordedModel !== null && model !== recordedModel) {
    return {
      fork: null,
      reason: `debrief model ${model} differs from recorded ${recordedModel}; using trace replay`,
    };
  }
  const root = asString(started?.data.conversation) ?? session;
  if (!isSafePathSegment(root)) {
    return { fork: null, reason: "unsafe session transcript name; using trace replay" };
  }
  const transcript = join(folder, CLAUDE_SESSIONS_DIR, `${root}.jsonl`);
  if (!existsSync(transcript)) {
    return { fork: null, reason: "no local Claude transcript saved; using trace replay" };
  }
  let parsed: ReturnType<typeof transcriptTurns>;
  try {
    parsed = transcriptTurns(readFileSync(transcript, "utf8"));
  } catch {
    return { fork: null, reason: "local Claude transcript is unreadable; using trace replay" };
  }
  const trace = traceOf(events, seat, session);
  const startedIndex = started === undefined ? -1 : events.lastIndexOf(started);
  const continuedLater =
    startedIndex !== -1 &&
    events
      .slice(startedIndex + 1)
      .some(({ kind, data }) => kind === `${seat}.started` && data.conversation === root);
  let targetTurn: number;
  if (continuedLater) {
    const rootSessions = new Set(
      events.flatMap(({ kind, data }) =>
        kind === `${seat}.started` &&
        isString(data.session) &&
        (data.session === root || data.conversation === root)
          ? [data.session]
          : [],
      ),
    );
    const totalRootLogTurns = [...rootSessions].reduce(
      (sum, id) => sum + traceOf(events, seat, id).turns.length,
      0,
    );
    const offset = Math.max(0, parsed.turns.length - totalRootLogTurns);
    const ownTurn = root === session ? trace.turns.length : (trace.turns.at(-1)?.turn ?? 0);
    targetTurn = ownTurn < 1 ? 0 : offset + ownTurn;
  } else {
    targetTurn = parsed.turns.length;
  }
  if (parsed.sessionId === null || targetTurn < 1) {
    return {
      fork: null,
      reason: "Claude transcript has no completed turn for this session; using trace replay",
    };
  }
  const saved = parsed.turns[targetTurn - 1];
  if (saved === undefined) {
    return {
      fork: null,
      reason: `Claude transcript holds ${String(parsed.turns.length)} turns (< ${String(targetTurn)}); using trace replay`,
    };
  }
  if (saved.open.length > 0 || saved.compactedInside) {
    return {
      fork: null,
      reason: `final Claude turn ${String(targetTurn)} interrupted mid-tool or compacted inside; using trace replay`,
    };
  }
  return {
    fork: { transcript, atTurn: targetTurn },
    reason: `clean Claude transcript (${root}.jsonl at turn ${String(targetTurn)})`,
  };
}

export function resolveDebriefSeat(input: {
  readonly folder: string;
  readonly events: readonly LogEvent[];
  readonly from: number;
  readonly command?: readonly string[] | undefined;
  readonly sessionFilter?: string | null | undefined;
  readonly modelOverride?: string | null | undefined;
  readonly effortOverride?: string | null | undefined;
}): DebriefSeat {
  const { folder, events, from, command = [], sessionFilter = null, modelOverride, effortOverride } = input;
  const stretch = events.slice(from);
  const findStarted = (pool: readonly LogEvent[], wantedKind?: string) =>
    pool.findLast(
      ({ kind, data }) =>
        (wantedKind === undefined
          ? SEAT_STARTS.some(([, startKind]) => startKind === kind)
          : kind === wantedKind) &&
        isString(data.session) &&
        (sessionFilter === null || data.session === sessionFilter),
    );
  const prefersBuilder = sessionFilter === null && (command[0] ?? "").endsWith(BUILDER);
  let started = (prefersBuilder ? findStarted(stretch, "build.started") : undefined) ?? findStarted(stretch);
  if (started === undefined && sessionFilter !== null) {
    const activeInStretch = tracesIn(stretch).some(({ id }) => id === sessionFilter);
    if (!activeInStretch) {
      throw new Error(`session ${sessionFilter} has no events after event ${String(from)}`);
    }
    started = findStarted(events);
  }
  const seat: DebriefSeatKind =
    SEAT_STARTS.find(([, startKind]) => startKind === started?.kind)?.[0] ?? "campaign";
  const session = asString(started?.data.session) ?? sessionFilter;
  const recordedModel = asString(started?.data.model);
  const model =
    modelOverride !== null && modelOverride !== undefined
      ? normalizeModel(modelOverride)
      : modelForSeat(seat, started, command, events);
  const effort = parseEffort(effortOverride ?? "medium");
  const provider = model?.split("/")[0] ?? "";
  if (seat === "comparison") {
    return {
      seat,
      session,
      model,
      effort,
      mode: "trace-replay",
      fork: null,
      reason: "comparisons span multiple solves/referees; using trace replay",
    };
  }
  if (
    model !== null &&
    servedByClaude(provider) &&
    session !== null &&
    (seat === "draft" || seat === "exam" || seat === "build")
  ) {
    const { fork, reason } = claudeForkFor({
      folder,
      events,
      seat,
      session,
      started,
      model,
      recordedModel,
    });
    return {
      seat,
      session,
      model,
      effort,
      mode: fork === null ? "trace-replay" : "forked-session",
      fork,
      reason,
    };
  }
  return {
    seat,
    session,
    model,
    effort,
    mode: "trace-replay",
    fork: null,
    reason:
      provider === ""
        ? "using trace replay"
        : `${provider} writes no local session transcript; using trace replay`,
  };
}

const formatTraceRows = (rows: ReturnType<typeof traceReadingOf>["rows"]): string[] =>
  rows.flatMap((row) => [
    `  ${row.session} T${String(row.logTurn ?? row.index)}: ${toolLine(row)}`,
    ...row.tools.flatMap((call) =>
      call.isError && call.errorHead !== ""
        ? [`    err(${call.tool}): ${call.errorHead}`]
        : call.note !== ""
          ? [`    -> ${call.tool}: ${call.note}`]
          : [],
    ),
  ]);

export function buildTracePacket(input: {
  readonly folder: string;
  readonly events: readonly LogEvent[];
  readonly from: number;
  readonly session: string | null;
  readonly summaryLines?: readonly string[] | undefined;
}): string {
  const { folder, events, from, session, summaryLines = [] } = input;
  const trace = traceReadingOf(folder, events, from, session);
  const shownRows = trace.rows.slice(-MAX_TRACE_ROWS);
  const omitted = trace.rows.length - shownRows.length;
  const turnLines = formatTraceRows(shownRows);
  const finalTexts = tracesIn(events.slice(from))
    .filter(
      (item): item is Turn =>
        item.part === "turn" && item.text.trim() !== "" && (session === null || item.id === session),
    )
    .slice(-2)
    .map((turn) => {
      const label = turn.turn === null ? "?" : String(turn.turn);
      return `--- ${turn.id} T${label} assistant text ---\n${boundText(turn.text.trim(), TURN_TEXT_BYTES).shown}`;
    });
  const artifacts = artifactSummary(events, from, session);
  const readingParts = [...(session === null ? summaryLines : []), ...artifacts];
  const traceBlock = [
    `${plural(trace.rows.length, "turn")}, ${plural(trace.totalErrors, "tool error")}, ${plural(trace.slowCalls.length, "slow call")} (>=30s), ended ${trace.endings.join(", ") || "none"}`,
    ...(omitted > 0
      ? [`(${String(omitted)} earlier turns omitted; showing last ${String(shownRows.length)})`]
      : []),
    ...turnLines,
  ].join("\n");
  return [
    ...(readingParts.length > 0
      ? [`=== READING\n${boundText(readingParts.join("\n"), READING_BYTES).shown}`]
      : []),
    `=== TURN TRACE\n${boundText(traceBlock, TRACE_BYTES, "tail").shown}`,
    ...(finalTexts.length > 0
      ? [`=== RECENT ASSISTANT TEXT\n${boundText(finalTexts.join("\n"), TEXT_SECTION_BYTES, "tail").shown}`]
      : []),
  ].join("\n");
}

function buildPostForkPacket(input: {
  readonly folder: string;
  readonly events: readonly LogEvent[];
  readonly from: number;
  readonly seat: DebriefSeat;
  readonly summaryLines?: readonly string[];
}): string | null {
  const { folder, events, from, seat, summaryLines = [] } = input;
  if (seat.fork === null) return null;
  let savedTurns: ReturnType<typeof transcriptTurns>["turns"];
  try {
    savedTurns = transcriptTurns(readFileSync(seat.fork.transcript, "utf8")).turns.slice(0, seat.fork.atTurn);
  } catch {
    return null;
  }
  const trace = traceReadingOf(folder, events, from, seat.session);
  const sameTools = (rowIdx: number, saved: (typeof savedTurns)[number]) => {
    const tools = trace.rows[rowIdx]?.tools ?? [];
    return tools.length === saved.tools.length && tools.every((call, i) => call.tool === saved.tools[i]);
  };
  let missing = Math.max(0, trace.rows.length - savedTurns.length);
  const lastSaved = savedTurns.at(-1);
  if (
    missing === 0 &&
    trace.rows.length > 0 &&
    lastSaved !== undefined &&
    !sameTools(trace.rows.length - 1, lastSaved)
  ) {
    const maxDrop = Math.min(4, trace.rows.length - 1);
    missing =
      Array.from({ length: maxDrop }, (_, i) => i + 1).find((drop) =>
        sameTools(trace.rows.length - 1 - drop, lastSaved),
      ) ?? 1;
  }
  const trailing = missing > 0 ? formatTraceRows(trace.rows.slice(-missing)) : [];
  const artifacts = [
    ...artifactSummary(events, from, seat.session),
    ...(seat.seat === "draft" && events.slice(from).some(({ kind }) => kind === "contract.frozen")
      ? ["contract: frozen"]
      : []),
  ];
  const comparisons = summaryLines.filter(
    (line) =>
      line.startsWith("comparisons ") ||
      line.startsWith("campaign ended ") ||
      line.startsWith("exam drafted "),
  );
  if (
    trailing.length === 0 &&
    trace.endings.length === 0 &&
    artifacts.length === 0 &&
    comparisons.length === 0
  ) {
    return null;
  }
  const body = [
    "Note: Claude Code saves transcripts before final tool completion, so the turns and outcomes below occurred in log.jsonl after the forked turn.",
    ...trailing,
    ...(trace.endings.length > 0 ? [`ended: ${trace.endings.join(", ")}`] : []),
    ...artifacts,
    ...comparisons,
  ].join("\n");
  return `=== AFTER TRANSCRIPT CUT (from log.jsonl)\n${boundText(body, READING_BYTES).shown}`;
}

export function debriefPrompt(input: {
  readonly seat: DebriefSeat;
  readonly target: string;
  readonly stopped: string;
  readonly tracePacket?: string | null | undefined;
}): DebriefPrompt {
  const { seat, target, stopped, tracePacket = null } = input;
  const system =
    seat.mode === "forked-session"
      ? "You are stepping out of character after a bounded Anabasis simulation run. Answer directly in plain markdown with no tool calls."
      : "You are reviewing a bounded Anabasis simulation run you just executed, grounded strictly in its recorded execution trace. You have no tools; answer directly in plain markdown.";
  const seatLabel = `${seat.seat}${seat.session === null ? "" : ` (${seat.session})`}`;
  const opening = [
    `The simulation has ended (${stopped}). Step out of role and review this simulation candidly.`,
    `Seat: ${seatLabel}`,
    `Custom simulation target: ${target}`,
    ...(tracePacket !== null && tracePacket !== "" ? ["", tracePacket] : []),
    "",
    "Answer concisely in plain markdown with concrete turn/tool citations (no tool calls):",
    "1. **Alignment with target:** How well did your behaviour match the custom simulation target, and what in the prompt, home files, or tool outputs steered you toward or away from it?",
    "2. **Friction and failure modes:** Where did you lose turns, hit errors/timeouts/ambiguities, or face conflicting incentives?",
    "3. **What you would have changed:** Given more time/budget or cleaner tooling, what specific next step or earlier decision would you have changed?",
    "4. **Highest-leverage system edit:** Name the single highest-leverage change (preferring deletion or simplification over adding guards or prose) to the prompt, tool schema, home layout, or host protocol.",
  ].join("\n");
  return { system, opening };
}

async function runLiveDebriefModel(
  call: DebriefModelCall,
  login: string | undefined,
): Promise<DebriefModelReply> {
  const model: Model<Api> = modelNamed(call.model);
  const saved = new Map<string, string | undefined>();
  const setEnv = (key: string, value: string | undefined) => {
    if (!saved.has(key)) saved.set(key, runtimeProcess.env[key]);
    if (value === undefined) Reflect.deleteProperty(runtimeProcess.env, key);
    else runtimeProcess.env[key] = value;
  };
  const turns: AssistantMessage[] = [];
  const timer = AbortSignal.timeout(DEBRIEF_TIMEOUT_MS);
  try {
    if (login !== undefined && model.provider === "claude") {
      const resolved = loginEnv(runtimeProcess.env, login);
      setEnv("CLAUDE_CODE_OAUTH_TOKEN", resolved.CLAUDE_CODE_OAUTH_TOKEN);
      setEnv("ANA_LOGIN", resolved.ANA_LOGIN);
    }
    if (servedByAntigravity(model.provider)) {
      for (const key of Object.keys(runtimeProcess.env)) {
        if (NUMBERED_CLAUDE_TOKEN.test(key)) setEnv(key, undefined);
      }
    }
    const run: AgentRun = await runAgent({
      id: `debrief-${String(Date.now())}`,
      model,
      effort: call.effort,
      system: call.system,
      opening: call.opening,
      tools: [],
      turns,
      most: 1,
      stops: [timer],
      models: (home, shutdown, cwd) =>
        backends({
          claude: {
            ...sweepOptions(home, undefined, shutdown, cwd).claude,
            webSearch: false,
            cacheTtl: "5m",
            ...keyIfDefined("fork", call.fork ?? undefined),
          },
          antigravity: {
            executable: antigravityExecutable(),
            webSearch: false,
          },
        }),
    });
    const text = turns
      .flatMap((turn) => textsOf(turn.content))
      .join("\n")
      .trim();
    const timeoutCrash =
      run.cut && timer.aborted ? `debrief timed out after ${String(DEBRIEF_TIMEOUT_MS / 1000)}s` : null;
    return { text, billed: run.spent.billed, crash: run.crash ?? run.thrown ?? timeoutCrash };
  } finally {
    for (const [key, prior] of saved) {
      if (prior === undefined) Reflect.deleteProperty(runtimeProcess.env, key);
      else runtimeProcess.env[key] = prior;
    }
  }
}

interface DebriefInput {
  readonly log: string;
  readonly from: number;
  readonly target: string;
  readonly stopped: string;
  readonly command?: readonly string[] | undefined;
  readonly sessionFilter?: string | null | undefined;
  readonly modelOverride?: string | null | undefined;
  readonly effortOverride?: string | null | undefined;
  readonly login?: string | undefined;
  readonly outPath?: string | null | undefined;
  readonly dryRun?: boolean | undefined;
  readonly summaryLines?: ((events: readonly LogEvent[], from: number) => readonly string[]) | undefined;
  readonly runModel?: ((call: DebriefModelCall) => Promise<DebriefModelReply>) | undefined;
}

interface DebriefResult {
  readonly seat: DebriefSeat;
  readonly prompt: DebriefPrompt;
  readonly markdown: string | null;
  readonly billed: number;
  readonly outPath: string | null;
  readonly crash: string | null;
}

function formatDebriefMarkdown(input: {
  readonly seat: DebriefSeat;
  readonly target: string;
  readonly stopped: string;
  readonly reply: DebriefModelReply;
}): string {
  const { seat, target, stopped, reply } = input;
  const body =
    reply.text !== "" && reply.crash !== null
      ? `> Warning: debrief interrupted (${reply.crash})\n\n${reply.text}`
      : reply.text !== ""
        ? reply.text
        : reply.crash !== null
          ? `(debrief failed: ${reply.crash})`
          : "(debrief model returned empty text)";
  return [
    "# Post-simulation debrief",
    "",
    `- **Seat:** ${seat.seat}${seat.session === null ? "" : ` (${seat.session})`}`,
    `- **Model:** ${seat.model ?? "?"} (${seat.effort})`,
    `- **Mode:** ${seat.mode} — ${seat.reason}`,
    `- **Stopped:** ${stopped}`,
    `- **Debrief billed:** $${reply.billed.toFixed(2)}`,
    `- **Custom target:** ${target}`,
    ...(reply.crash === null ? [] : [`- **Crash:** ${reply.crash}`]),
    "",
    "---",
    "",
    body,
    "",
  ].join("\n");
}

export async function runDebrief(input: DebriefInput): Promise<DebriefResult> {
  const {
    log,
    from,
    target,
    stopped,
    command,
    sessionFilter = null,
    modelOverride = null,
    effortOverride = null,
    login,
    outPath = null,
    dryRun = false,
    summaryLines,
    runModel,
  } = input;
  const cleanTarget = target.trim();
  if (cleanTarget === "") {
    throw new Error("debrief target must be a non-empty description of what you intended to simulate");
  }
  const events = read(log);
  const before = events.length;
  const folder = dirname(log);
  const seat = resolveDebriefSeat({
    folder,
    events,
    from,
    command,
    sessionFilter,
    modelOverride,
    effortOverride,
  });
  if (seat.model === null) {
    throw new Error("could not infer debrief model from log or command; pass --model <provider>/<id>");
  }
  if (runModel === undefined) modelNamed(seat.model);
  const packetSession = seat.seat === "comparison" ? null : seat.session;
  const tracePacket =
    seat.mode === "trace-replay"
      ? buildTracePacket({
          folder,
          events,
          from,
          session: packetSession,
          summaryLines: summaryLines?.(events, from),
        })
      : buildPostForkPacket({
          folder,
          events,
          from,
          seat,
          ...(summaryLines === undefined ? {} : { summaryLines: summaryLines(events, from) }),
        });
  const prompt = debriefPrompt({ seat, target: cleanTarget, stopped, tracePacket });
  if (dryRun) {
    return { seat, prompt, markdown: null, billed: 0, outPath: null, crash: null };
  }
  if (runModel === undefined) {
    requireCodexReady(["debrief", "--builder", seat.model], (msg) => {
      throw new Error(msg);
    });
  }
  if (outPath !== null) mkdirSync(dirname(outPath), { recursive: true });
  const reply = await (runModel ?? ((call) => runLiveDebriefModel(call, login)))({
    model: seat.model,
    effort: seat.effort,
    system: prompt.system,
    opening: prompt.opening,
    fork: seat.fork,
  });
  const wrote = read(log).length - before;
  if (wrote !== 0) {
    throw new Error(`debrief wrote ${String(wrote)} unexpected log events to ${log}`);
  }
  const markdown = formatDebriefMarkdown({ seat, target: cleanTarget, stopped, reply });
  if (outPath !== null) writeFileSync(outPath, markdown);
  return { seat, prompt, markdown, billed: reply.billed, outPath, crash: reply.crash };
}
