import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import type { Spent } from "../../kernel/meter.ts";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "../../meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "../../meta/json-runtime.ts";
import {
  asRecord,
  asString,
  isRecord,
  isString,
  type JsonObject,
  keyIfDefined,
  keysIf,
} from "../../meta/json-shape.ts";
import { isSafePathSegment, join } from "../../meta/path.ts";
import { runtimeProcess } from "../../meta/process.ts";

export const CLAUDE_PROJECT_DIR = "seat";
export const CLAUDE_SESSIONS_DIR = "claude-sessions";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface ClaudePersist {
  readonly dir: string;
  readonly seat: string;
}

export interface ClaudeFork {
  readonly transcript: string;
  readonly atTurn: number;
}

interface TranscriptTurn {
  readonly turn: number;
  readonly endUuid: string;
  readonly endLine: number;
  readonly open: readonly string[];
  readonly calls: readonly string[];
  readonly searches: readonly string[];
  readonly tools: readonly string[];
  readonly thinking: string;
  readonly compactedInside: boolean;
}

export interface ParsedTranscript {
  readonly assistantUuid: string | null;
  readonly sessionId: string | null;
  readonly lines: readonly string[];
  readonly turns: readonly TranscriptTurn[];
  readonly compactions: readonly number[];
}

interface TurnAcc {
  end: string;
  endLine: number;
  readonly open: Map<string, unknown>;
  readonly calls: string[];
  readonly tools: string[];
  thinking: string;
  compactedInside: boolean;
}

const TOOL_PREFIX = "mcp__custom-tools__";

function parsedLines(jsonl: string): readonly (readonly [string, JsonObject])[] {
  const lines = jsonl.split("\n").filter((line) => line.trim() !== "");
  return lines.flatMap((line, index) => {
    try {
      return [[line, asRecord(capturedJsonParse(line)) ?? {}] as const];
    } catch (error) {
      if (index === lines.length - 1 && error instanceof SyntaxError) return [];
      throw error;
    }
  });
}

const idsOf = (blocks: readonly JsonObject[], type: string, key: string): readonly string[] =>
  blocks.flatMap((block) => (block.type === type && isString(block[key]) ? [block[key]] : []));

const shortTool = (name: string) => (name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name);

function thinkingHead(blocks: readonly JsonObject[]): string {
  for (const block of blocks) {
    if (block.type === "thinking" && isString(block.thinking)) {
      const clean = block.thinking.replaceAll(/\s+/gu, " ").trim();
      if (clean !== "") return clean;
    }
  }
  return "";
}

export function transcriptTurns(jsonl: string): ParsedTranscript {
  const rows = parsedLines(jsonl);
  const sessionId =
    rows.map(([, entry]) => entry.sessionId).find((id): id is string => isString(id) && UUID.test(id)) ??
    null;
  const turns: TurnAcc[] = [];
  const compactions: number[] = [];
  let current: TurnAcc | null = null;
  let messageId: string | null = null;
  let assistantUuid: string | null = null;
  for (const [lineIndex, [, entry]] of rows.entries()) {
    if (entry.subtype === "compact_boundary") {
      compactions.push(turns.length);
      if (current !== null && current.open.size > 0) current.compactedInside = true;
    }
    if (!isString(entry.uuid) || entry.isSidechain === true || entry.teamName !== undefined) continue;
    const message = asRecord(entry.message);
    const blocks = Array.isArray(message?.content) ? message.content.filter(isRecord) : [];
    if (entry.type === "assistant" && message !== null && message.model !== "<synthetic>") {
      const id = asString(message.id);
      if (current === null || id === null || id !== messageId) {
        current = {
          end: entry.uuid,
          endLine: lineIndex,
          open: new Map(),
          calls: [],
          tools: [],
          thinking: "",
          compactedInside: false,
        };
        turns.push(current);
      }
      assistantUuid = entry.uuid;
      messageId = id;
      current.end = entry.uuid;
      current.endLine = lineIndex;
      if (current.thinking === "") current.thinking = thinkingHead(blocks);
      for (const block of blocks) {
        if (block.type !== "tool_use" || !isString(block.id)) continue;
        current.open.set(block.id, block.name);
        current.calls.push(block.id);
        if (isString(block.name)) current.tools.push(shortTool(block.name));
      }
    } else if (current === null) {
      continue;
    } else if (entry.type === "attachment") {
      current.end = entry.uuid;
      current.endLine = lineIndex;
    } else if (entry.type === "user") {
      const answered = idsOf(blocks, "tool_result", "tool_use_id");
      if (answered.length > 0) {
        for (const id of answered) current.open.delete(id);
        current.end = entry.uuid;
        current.endLine = lineIndex;
      }
      if (
        answered.length === 0 ||
        (current.open.size === 0 && blocks.some(({ type }) => type !== "tool_result"))
      ) {
        current = null;
      }
    }
  }
  return {
    sessionId,
    assistantUuid,
    lines: rows.map(([line]) => line),
    compactions,
    turns: turns.map((turn, index) => ({
      turn: index + 1,
      endUuid: turn.end,
      endLine: turn.endLine,
      open: [...turn.open.keys()],
      calls: turn.calls,
      searches: [...turn.open].flatMap(([id, name]) => (name === "WebSearch" ? [id] : [])),
      tools: turn.tools,
      thinking: turn.thinking,
      compactedInside: turn.compactedInside,
    })),
  };
}

export function savedTurnOf(
  { turns }: Pick<ParsedTranscript, "turns">,
  recorded: readonly { readonly callId: string | null; readonly turn: number | null }[],
  turn: number | null,
): TranscriptTurn | null {
  const ids = new Set(
    recorded.flatMap((call) => (call.turn === turn && call.callId !== null ? [call.callId] : [])),
  );
  return turns.findLast(({ calls }) => calls.some((id) => ids.has(id))) ?? null;
}

function forkPoint(
  parsed: ParsedTranscript,
  atTurn: number,
): { readonly resume: string; readonly at: string; readonly endLine: number } {
  if (parsed.sessionId === null) throw new Error("the Claude transcript records no valid sessionId UUID");
  const turn = parsed.turns[atTurn - 1];
  if (turn === undefined) {
    throw new Error(
      `turn ${String(atTurn)} is out of range: the transcript holds ${String(parsed.turns.length)} turns`,
    );
  }
  if (turn.open.length > 0) {
    throw new Error(`turn ${String(atTurn)} has unanswered tool calls (${turn.open.join(", ")})`);
  }
  if (turn.compactedInside) {
    throw new Error(`turn ${String(atTurn)} was split by a compaction before its tool results landed`);
  }
  return { resume: parsed.sessionId, at: turn.endUuid, endLine: turn.endLine };
}

function unpinned(line: string): string {
  if (!line.includes("prompt_snapshot") && !line.includes("\\u")) return line;
  const entry = parsedLines(line)[0]?.[1];
  const { systemPrompt: _pinned, ...attachment } = asRecord(entry?.attachment) ?? {};
  return attachment.type === "prompt_snapshot" ? capturedJsonStringify({ ...entry, attachment }) : line;
}

function stage(configDir: string, id: string, lines: readonly string[]): string {
  const project = join(configDir, "projects", CLAUDE_PROJECT_DIR);
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, `${id}.jsonl`), `${lines.join("\n")}\n`);
  return id;
}

export function stageFork(configDir: string, fork: ClaudeFork) {
  const parsed = transcriptTurns(readFileSync(fork.transcript, "utf8"));
  const { resume, at, endLine } = forkPoint(parsed, fork.atTurn);
  return {
    resume: stage(configDir, resume, parsed.lines.slice(0, endLine + 1).map(unpinned)),
    resumeSessionAt: at,
  };
}

const hostCalls = (turn: TranscriptTurn) => turn.open.filter((id) => !turn.searches.includes(id));

export function stageResume(
  configDir: string,
  persist: ClaudePersist,
  results: readonly { readonly tool_use_id: string | undefined }[],
): string {
  if (!isSafePathSegment(persist.seat)) throw new Error("Invalid transcript name");
  const source = join(persist.dir, `${persist.seat}.jsonl`);
  const { sessionId, turns, lines } = transcriptTurns(readFileSync(source, "utf8"));
  const last = turns.at(-1);
  if (sessionId === null || last === undefined) throw new Error("Missing Claude conversation");
  const pending = new Set(hostCalls(last));
  for (const result of results) {
    if (!isString(result.tool_use_id) || !pending.delete(result.tool_use_id))
      throw new Error("Claude and Pi disagree about the last tool call");
  }
  if (pending.size > 0) throw new Error("Missing results for the last Claude tool calls");
  if (results.length === 0 && last.searches.length === 0) return stage(configDir, sessionId, lines);
  const interrupted = last.searches.map((id) => ({
    type: "tool_result",
    tool_use_id: id,
    is_error: true,
    content: "WebSearch was interrupted before its result was saved.",
  }));
  const reply = capturedJsonStringify({
    type: "user",
    uuid: crypto.randomUUID(),
    parentUuid: last.endUuid,
    sessionId,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: [...results, ...interrupted] },
  });
  return stage(configDir, sessionId, [...lines, reply]);
}

export function saveTranscript(
  configDir: string,
  persist: ClaudePersist,
  sessionId: string,
  uuid: string,
  pending: readonly string[],
): string | null {
  if (!isSafePathSegment(persist.seat) || !isSafePathSegment(sessionId)) return "unsafe transcript path";
  const source = join(configDir, "projects", CLAUDE_PROJECT_DIR, `${sessionId}.jsonl`);
  if (!existsSync(source)) return "transcript file not created";
  const snapshot = readFileSync(source, "utf8");
  if (!snapshot.includes(uuid)) return `assistant uuid ${uuid} not yet on disk`;
  const parsed = transcriptTurns(snapshot);
  const last = parsed.turns.at(-1);
  const open = last ? hostCalls(last) : [];
  if (parsed.assistantUuid !== uuid)
    return `assistant uuid mismatch (disk ${parsed.assistantUuid ?? "none"} vs ${uuid})`;
  if (open.length !== pending.length || !pending.every((id) => open.includes(id)))
    return `open tools mismatch (disk [${open.join(",")}] vs expected [${pending.join(",")}])`;
  mkdirSync(persist.dir, { recursive: true });
  const target = join(persist.dir, `${persist.seat}.jsonl`);
  const temp = `${target}.${String(runtimeProcess.pid)}.tmp`;
  writeFileSync(temp, snapshot);
  renameSync(temp, target);
  return null;
}

export const usageOf = (input = 0, output = 0, cacheRead = 0, reasoning = 0): Usage => ({
  input,
  output,
  cacheRead,
  cacheWrite: 0,
  totalTokens: input + output + cacheRead,
  ...keysIf(reasoning > 0, () => ({ reasoning })),
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

const USAGE_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const;
const COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;

export function addUsage(into: Usage, usage: Usage): void {
  for (const field of USAGE_FIELDS) into[field] += usage[field];
  for (const field of COST_FIELDS) into.cost[field] += usage.cost[field];
  if (usage.cacheWrite1h !== undefined) into.cacheWrite1h = (into.cacheWrite1h ?? 0) + usage.cacheWrite1h;
  if (usage.reasoning !== undefined) into.reasoning = (into.reasoning ?? 0) + usage.reasoning;
}

export const emptyTurn = (model: Model<Api>, responseModel?: string): AssistantMessage => ({
  role: "assistant",
  content: [],
  api: model.api,
  provider: model.provider,
  model: model.id,
  ...keyIfDefined("responseModel", responseModel),
  usage: usageOf(),
  stopReason: "stop",
  timestamp: Date.now(),
});

export function finishAgentRun(
  stops: readonly AbortSignal[],
  turns: readonly AssistantMessage[],
  thrown: string | null,
  spent: Spent,
) {
  const cut = stops.some((stop) => stop.aborted);
  const last = turns.at(-1);
  return {
    cut,
    thrown,
    crash: cut
      ? null
      : (thrown ??
        (last?.stopReason === "error" ? (last.errorMessage ?? "the provider failed the turn") : null)),
    spent,
  };
}
