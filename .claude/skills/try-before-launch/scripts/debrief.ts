import type { Api, AssistantMessage, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { antigravityExecutable, servedByAntigravity } from "#src/agent/backends/antigravity-auth.ts";
import { backends } from "#src/agent/backends/models.ts";
import { type AgentRun, runAgent, textsOf } from "#src/agent/session.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { stepTestIn } from "#src/kernel/compare.ts";
import { countLogLines, eventsOf, type LogEvent, read } from "#src/kernel/log.ts";
import { lastReports } from "#src/kernel/reports.ts";
import { ownersOf, tracesIn, type Turn } from "#src/kernel/trace.ts";
import { boundText, plural } from "#src/meta/text.ts";
import { mkdirSync, writeFileSync } from "#src/meta/filesystem.ts";
import { asRecord, asString, isNumber, isString, textOf } from "#src/meta/json-shape.ts";
import { dirname } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { modelNamed, sweepOptions } from "#tools/campaign/campaign.ts";
import { seats as seatFlags } from "#tools/runs/fresh.ts";
import { loginEnv } from "#tools/runs/manage.ts";
import { seatFlagsOf } from "#tools/runs/receipt.ts";
import { BUILDER } from "#tools/runs/registry.ts";
import { modelAlias, requireLogins } from "./seat-tools.ts";
import { artifactSummary, toolLine, traceReadingOf } from "./trace-forks.ts";

type SeatKind = "draft" | "exam" | "build" | "comparison" | "campaign";
interface DebriefModelCall {
  readonly model: string;
  readonly effort: ThinkingLevel;
  readonly system: string;
  readonly opening: string;
}
interface DebriefModelReply {
  readonly text: string;
  readonly billed: number;
  readonly crash: string | null;
}

const SEAT_STARTS: readonly (readonly [SeatKind, string])[] = [
  ["draft", "draft.started"],
  ["exam", "exam.started"],
  ["build", "build.started"],
  ["comparison", "comparison.started"],
];
const EFFORTS: readonly ThinkingLevel[] = ["low", "medium", "high", "xhigh"];
const NUMBERED_CLAUDE_TOKEN = /^CLAUDE_CODE_OAUTH_TOKEN\d+$/u;
const DEBRIEF_TIMEOUT_MS = 180_000;
const [READING_BYTES, TRACE_BYTES, TEXT_SECTION_BYTES, TURN_TEXT_BYTES, MAX_TRACE_ROWS] = [
  4000, 16_000, 4000, 1500, 40,
];

function normalizeModel(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.includes(",")) {
    throw new Error(
      `--model ${raw}: debrief takes one model (e.g. opus, gpt-6.2-sol, or provider/id), not a multi-seat list`,
    );
  }
  if (trimmed.includes("/")) return trimmed;
  const resolved = seatFlagsOf(seatFlags(modelAlias(trimmed), undefined).seated).builder;
  if (resolved === undefined) throw new Error(`could not resolve debrief model ${trimmed}`);
  return resolved;
}

function resolveSeat(input: {
  readonly events: readonly LogEvent[];
  readonly from: number;
  readonly command: readonly string[];
  readonly sessionFilter: string | null;
  readonly modelOverride: string | null;
  readonly effortOverride: string | null;
}) {
  const { events, from, command, sessionFilter, modelOverride, effortOverride } = input;
  const stretch = events.slice(from);
  const findStarted = (pool: readonly LogEvent[], wanted?: string) =>
    pool.findLast(
      ({ kind, data }) =>
        (wanted === undefined ? SEAT_STARTS.some(([, k]) => k === kind) : kind === wanted) &&
        isString(data.session) &&
        (sessionFilter === null || data.session === sessionFilter),
    );
  const prefersBuilder = sessionFilter === null && (command[0] ?? "").endsWith(BUILDER);
  let started = (prefersBuilder ? findStarted(stretch, "build.started") : undefined) ?? findStarted(stretch);
  if (started === undefined && sessionFilter !== null) {
    const owned = comparisonScope(events, sessionFilter);
    const hasActivity =
      tracesIn(stretch).some(({ id }) => owned.has(id)) ||
      stretch.some(({ data }) => data.session === sessionFilter || data.comparison === sessionFilter);
    if (!hasActivity) {
      throw new Error(`session ${sessionFilter} has no events after event ${String(from)}`);
    }
    started = findStarted(events);
  }
  const seat: SeatKind = SEAT_STARTS.find(([, k]) => k === started?.kind)?.[0] ?? "campaign";
  const session = asString(started?.data.session) ?? sessionFilter;
  const flags = seatFlagsOf(command);
  const openingSeats = openingOf(events)?.seats;
  const turnModel =
    sessionFilter === null
      ? null
      : (tracesIn(events).findLast(
          (item): item is Turn => item.part === "turn" && item.id === sessionFilter && item.model !== null,
        )?.model ?? null);
  const inferred =
    asString(started?.data.model) ??
    (seat === "draft" || seat === "exam"
      ? (flags.examiner ?? openingSeats?.examiner?.model ?? null)
      : seat === "build"
        ? (flags.builder ?? openingSeats?.builder?.model ?? null)
        : seat === "comparison"
          ? (flags.reviewer ?? openingSeats?.reviewer?.model ?? null)
          : sessionFilter !== null
            ? turnModel
            : (Object.values(flags).find(isString) ??
              openingSeats?.builder?.model ??
              openingSeats?.examiner?.model ??
              null));
  const model = modelOverride !== null ? normalizeModel(modelOverride) : inferred;
  const effort = EFFORTS.find((level) => level === (effortOverride ?? "medium"));
  if (effort === undefined)
    throw new Error(`--effort ${effortOverride ?? ""}: expected ${EFFORTS.join(", ")}`);
  return { seat, session, model, effort };
}

function comparisonScope(events: readonly LogEvent[], session: string): ReadonlySet<string> {
  const ids = new Set<string>([session]);
  for (const [id, owner] of ownersOf(events)) {
    if (owner.by === session) ids.add(id);
  }
  return ids;
}

function comparisonHostSummary(events: readonly LogEvent[], scope: ReadonlySet<string>): string[] {
  const reports = lastReports(events, "all").filter(({ session }) => scope.has(session));
  if (reports.length === 0) return [];
  return reports.map(({ session, data }) => {
    const start = eventsOf(events, "comparison.started").findLast(
      ({ event }) => event.data.session === session,
    )?.event.data;
    const scored = asRecord(data.scored);
    const noise = asRecord(data.noise);
    const tally =
      scored !== null && isNumber(scored.wins) && isNumber(scored.losses) && isNumber(scored.ties)
        ? ` ${String(scored.wins)}-${String(scored.losses)}-${String(scored.ties)}${isNumber(scored.p) ? ` p=${scored.p.toFixed(4)}` : ""}`
        : "";
    const flags = [
      ...(data.screened === true ? ["screened after stage 1"] : []),
      ...(noise?.judging === "omitted" ? ["A/A judging omitted"] : []),
      `test=${stepTestIn(start)}`,
    ];
    return `Host comparison ${session}: ${textOf(data.reading, "unknown")}${tally}${flags.length === 0 ? "" : ` (${flags.join(", ")})`}`;
  });
}

function tracePacketOf(req: {
  readonly folder: string;
  readonly events: readonly LogEvent[];
  readonly from: number;
  readonly scope: string | ReadonlySet<string> | null;
  readonly summaryLines: readonly string[];
}): string {
  const { folder, events, from, scope, summaryLines } = req;
  const matches = (id: string) => scope === null || (isString(scope) ? id === scope : scope.has(id));
  const trace = traceReadingOf(folder, events, from, scope);
  const shown = trace.rows.slice(-MAX_TRACE_ROWS);
  const omitted = trace.rows.length - shown.length;
  const turnLines = shown.flatMap((row) => [
    `  ${row.session} T${String(row.logTurn ?? row.index)}: ${toolLine(row)}`,
    ...row.tools.flatMap((call) =>
      call.isError && call.errorHead !== ""
        ? [`    err(${call.tool}): ${call.errorHead}`]
        : call.note !== ""
          ? [`    -> ${call.tool}: ${call.note}`]
          : [],
    ),
  ]);
  const finalTexts = tracesIn(events.slice(from))
    .filter((item): item is Turn => item.part === "turn" && item.text.trim() !== "" && matches(item.id))
    .slice(-2)
    .map(
      (turn) =>
        `--- ${turn.id} T${turn.turn === null ? "?" : String(turn.turn)} assistant text ---\n${boundText(turn.text.trim(), TURN_TEXT_BYTES).shown}`,
    );
  const reading = [
    ...(scope === null ? summaryLines : []),
    ...(scope === null || isString(scope)
      ? artifactSummary(events, from, scope)
      : comparisonHostSummary(events, scope)),
  ];
  const traceBlock = [
    `${plural(trace.rows.length, "turn")}, ${plural(trace.totalErrors, "tool error")}, ${plural(trace.slowCalls.length, "slow call")} (>=30s), ended ${trace.endings.join(", ") || "none"}`,
    ...(omitted > 0
      ? [`(${String(omitted)} earlier turns omitted; showing last ${String(shown.length)})`]
      : []),
    ...turnLines,
  ].join("\n");
  return [
    ...(reading.length > 0 ? [`=== READING\n${boundText(reading.join("\n"), READING_BYTES).shown}`] : []),
    `=== TURN TRACE\n${boundText(traceBlock, TRACE_BYTES, "tail").shown}`,
    ...(finalTexts.length > 0
      ? [`=== RECENT ASSISTANT TEXT\n${boundText(finalTexts.join("\n"), TEXT_SECTION_BYTES, "tail").shown}`]
      : []),
  ].join("\n");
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
          },
          antigravity: { executable: antigravityExecutable(), webSearch: false },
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

export async function runDebrief(input: {
  readonly log: string;
  readonly from: number;
  readonly target: string;
  readonly stopped: string;
  readonly command?: readonly string[];
  readonly sessionFilter?: string | null;
  readonly modelOverride?: string | null;
  readonly effortOverride?: string | null;
  readonly login?: string;
  readonly outPath?: string | null;
  readonly dryRun?: boolean;
  readonly summaryLines?: (events: readonly LogEvent[], from: number) => readonly string[];
  readonly runModel?: (call: DebriefModelCall) => Promise<DebriefModelReply>;
}) {
  const cleanTarget = input.target.trim();
  if (cleanTarget === "") {
    throw new Error("debrief target must be a non-empty description of what you intended to simulate");
  }
  const events = read(input.log);
  const before = events.length;
  const seat = resolveSeat({
    events,
    from: input.from,
    command: input.command ?? [],
    sessionFilter: input.sessionFilter ?? null,
    modelOverride: input.modelOverride ?? null,
    effortOverride: input.effortOverride ?? null,
  });
  if (seat.model === null) {
    throw new Error("could not infer debrief model from log or command; pass --model <provider>/<id>");
  }
  if (input.runModel === undefined) modelNamed(seat.model);
  const scope =
    seat.seat === "comparison" && seat.session !== null
      ? comparisonScope(events, seat.session)
      : seat.session;
  const packet = tracePacketOf({
    folder: dirname(input.log),
    events,
    from: input.from,
    scope,
    summaryLines: input.summaryLines?.(events, input.from) ?? [],
  });
  const seatLabel = `${seat.seat}${seat.session === null ? "" : ` (${seat.session})`}`;
  const prompt = {
    system:
      "You are reviewing the recorded trace of a seat that your model held in Anabasis. You have no memory of it, so rest every claim on the trace and say where it is silent. You have no tools. Answer directly in plain markdown.",
    opening: [
      `The simulation has ended (${input.stopped}). Review what the seat did candidly.`,
      `Seat: ${seatLabel}`,
      `Custom simulation target: ${cleanTarget}`,
      "",
      packet,
      "",
      "Answer concisely in plain markdown with concrete turn/tool citations (no tool calls):",
      "1. **Alignment with target:** How well did the seat's behaviour match the custom simulation target, and what in the prompt, home files, or tool outputs steered it towards or away from that?",
      "2. **Friction and failure modes:** Where did it lose turns, hit errors, timeouts or ambiguities, or face conflicting incentives?",
      "3. **What to do differently:** Given more time, budget or cleaner tooling, which next step or earlier decision would you change?",
      "4. **Highest-leverage system edit:** Name the single highest-leverage change (preferring deletion or simplification over adding guards or prose) to the prompt, tool schema, home layout, or host protocol.",
    ].join("\n"),
  };
  if (input.dryRun === true) {
    return { seat, prompt, markdown: null, billed: 0, outPath: null, crash: null };
  }
  if (input.runModel === undefined) {
    const env = loginEnv(runtimeProcess.env, input.login);
    requireLogins(["debrief", "--builder", seat.model], env, (msg) => {
      throw new Error(msg);
    });
  }
  const outPath = input.outPath ?? null;
  if (outPath !== null) mkdirSync(dirname(outPath), { recursive: true });
  const reply = await (input.runModel ?? ((call) => runLiveDebriefModel(call, input.login)))({
    model: seat.model,
    effort: seat.effort,
    ...prompt,
  });
  const wrote = countLogLines(input.log) - before;
  if (wrote !== 0) throw new Error(`debrief wrote ${String(wrote)} unexpected log events to ${input.log}`);
  const body =
    reply.text !== "" && reply.crash !== null
      ? `> Warning: debrief interrupted (${reply.crash})\n\n${reply.text}`
      : reply.text !== ""
        ? reply.text
        : reply.crash !== null
          ? `(debrief failed: ${reply.crash})`
          : "(debrief model returned empty text)";
  const markdown = [
    "# Post-simulation debrief",
    "",
    `- **Seat:** ${seatLabel}`,
    `- **Model:** ${seat.model} (${seat.effort})`,
    `- **Stopped:** ${input.stopped}`,
    `- **Debrief billed:** $${reply.billed.toFixed(2)}`,
    `- **Custom target:** ${cleanTarget}`,
    ...(reply.crash === null ? [] : [`- **Crash:** ${reply.crash}`]),
    "",
    "---",
    "",
    body,
    "",
  ].join("\n");
  if (outPath !== null) writeFileSync(outPath, markdown);
  return { seat, prompt, markdown, billed: reply.billed, outPath, crash: reply.crash };
}
