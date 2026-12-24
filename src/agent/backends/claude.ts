import {
  type EffortLevel,
  type Query,
  query,
  type SDKAssistantMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  createProvider,
  envApiKeyAuth,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Message,
  type Model,
  type Provider,
  type SimpleStreamOptions,
  type StopReason,
  type ThinkingLevel,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import {
  extractAllToolResults,
  type McpResult,
} from "../../../vendor/pi-claude-bridge/extract-tool-results.ts";
import { createToolServer } from "../../../vendor/pi-claude-bridge/mcp-server.ts";
import {
  makePromptStream,
  type PromptStream,
  userMessage,
} from "../../../vendor/pi-claude-bridge/prompt-stream.ts";
import { updateUsage } from "../../../vendor/pi-claude-bridge/usage.ts";
import { sameServedModel, TRACE_TEXT_BYTES } from "../../kernel/trace.ts";
import { boundText } from "../../meta/bounded-text.ts";
import { sha256 } from "../../meta/digest.ts";
import { existsSync, mkdirSync } from "../../meta/filesystem.ts";
import { asRecord, isString, type JsonObject } from "../../meta/json-shape.ts";
import { keyIfDefined, keysIf } from "../../meta/optional-key.ts";
import { dirname, join } from "../../meta/path.ts";
import { runtimeProcess, warn } from "../../meta/process.ts";
import { waitableProviderReason } from "../../kernel/solve.ts";
import { type BackendSpend, claudeSpend } from "../../kernel/meter.ts";
import { addUsage, emptyTurn, usageOf } from "./turn.ts";
import { errorMessage } from "../../meta/runtime-values.ts";
import {
  CLAUDE_PROJECT_DIR,
  type ClaudeFork,
  type ClaudePersist,
  saveTranscript,
  stageFork,
  stageResume,
} from "./claude-transcript.ts";

const CLAUDE_PROVIDER = "claude";
export const CLAUDE_API_PROVIDER = "claude-api";
const ACCOUNTS = new Map([
  [
    CLAUDE_PROVIDER,
    {
      name: "Claude Code (Agent SDK)",
      holds: "Claude Code OAuth token",
      variable: "CLAUDE_CODE_OAUTH_TOKEN",
    },
  ],
  [
    CLAUDE_API_PROVIDER,
    {
      name: "Claude Code (Agent SDK), on an API key",
      holds: "Anthropic API key",
      variable: "ANTHROPIC_API_KEY",
    },
  ],
]);
const API = "claude-agent-sdk";

const SERVER = "custom-tools";
const TOOL_PREFIX = `mcp__${SERVER}__`;
const MAX_MCP_TOOL_NAME = 64 - TOOL_PREFIX.length;
const CLI_TOOLS = ["WebSearch"];
const INTERRUPT_MS = 1000;
const USAGE_MS = 5000;
const QUIET_MS = 30 * 60_000;
const UNFINISHED_NATIVE = "no result before the turn ended";
type EffortMap = Readonly<Partial<Record<ThinkingLevel, EffortLevel>>>;
const EFFORTS: EffortMap = { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "max" };

interface PendingNativeTool {
  readonly tool: string;
  readonly args: JsonObject;
  readonly at: number;
}

interface Session {
  readonly query: Query;
  readonly prompt: PromptStream;
  readonly abort: AbortController;
  readonly parked: Map<string, (result: McpResult) => void>;
  readonly early: Map<string, McpResult>;
  reading: boolean;
  resumeAt: number | null;
  readonly quiet: number;
  readonly provider: string;
  readonly wireNames: ReadonlyMap<string, string>;
  readonly persist?:
    | ((message: SDKAssistantMessage, pending: readonly string[]) => string | null)
    | undefined;
}

type TurnEnd = Extract<StopReason, "stop" | "length" | "toolUse">;

const FINAL_STOPS: ReadonlyMap<string, TurnEnd> = new Map([
  ["end_turn", "stop"],
  ["stop_sequence", "stop"],
  ["max_tokens", "length"],
  ["model_context_window_exceeded", "length"],
]);

const WINDOW_BOUNDS = [100_000, 1_000_000] as const;

const LONG_CONTEXT = new Set(
  getBuiltinModels("anthropic")
    .filter((model) => model.contextWindow >= WINDOW_BOUNDS[1])
    .map((model) => model.id),
);

const sessions = new Map<string, Session>();
const reads = new Map<string, Promise<BackendSpend | null>>();

export const CLAUDE_COMPACTED = "claude-code-compaction";
export const CLAUDE_NATIVE_TOOL = "claude-code-native-tool";
export const CLAUDE_RESPONSE_MODELS = "claude-code-response-models";

type ClaudeCompaction = { readonly window: number } | "off";

export const SWEEP_COMPACT_WINDOW = 300_000;

export interface ClaudeOptions {
  readonly executable: string;
  readonly compaction: ClaudeCompaction;
  readonly home: string;
  readonly cwd?: string;
  readonly webSearch?: boolean;
  readonly cacheTtl?: "5m" | "1h";
  readonly shutdown?: AbortSignal | undefined;
  readonly quiet?: number;
  readonly persist?: ClaudePersist | undefined;
  readonly fork?: ClaudeFork | undefined;
}

const BARE_WINDOW = 200_000;

export function claudeCompactionMode(compaction: ClaudeCompaction, modelId: string): string {
  if (compaction === "off") return "off";
  const served = LONG_CONTEXT.has(modelId) ? WINDOW_BOUNDS[1] : BARE_WINDOW;
  if (compaction.window > served) {
    throw new Error(
      `Claude Code serves ${modelId} a ${String(served)}-token context, so a ${String(compaction.window)}-token compaction window would be clamped`,
    );
  }
  return `autoCompactWindow=${String(compaction.window)}`;
}

export const servedByClaude = (provider: string): boolean => ACCOUNTS.has(provider);

export function claudeExecutable(): string {
  const sdk = dirname(Bun.resolveSync("@anthropic-ai/claude-agent-sdk", import.meta.dir));
  const platform = `@anthropic-ai/claude-agent-sdk-${runtimeProcess.platform}-${runtimeProcess.arch}`;
  const cli = join(dirname(Bun.resolveSync(`${platform}/package.json`, sdk)), "claude");
  if (!existsSync(cli)) throw new Error(`${platform} ships no Claude Code binary at ${cli}`);
  return cli;
}

export function claudeProvider(options: ClaudeOptions, id: string = CLAUDE_PROVIDER): Provider {
  const { compaction } = options;
  const account = ACCOUNTS.get(id);
  if (account === undefined) throw new Error(`${id} is no account of the Claude backend`);
  if (
    compaction !== "off" &&
    (compaction.window < WINDOW_BOUNDS[0] || compaction.window > WINDOW_BOUNDS[1])
  ) {
    throw new Error(`Claude Code compacts at a window of ${WINDOW_BOUNDS.join(" to ")} tokens`);
  }
  const stream = (model: Model<Api>, context: TranscriptContext, request?: SimpleStreamOptions) =>
    streamClaude(options, model, context, request);
  return createProvider({
    id,
    name: account.name,
    auth: { apiKey: envApiKeyAuth(account.holds, [account.variable]) },
    models: getBuiltinModels("anthropic").map(({ compat: _unsent, ...model }) => ({
      ...model,
      provider: id,
      api: API,
    })),
    api: { stream, streamSimple: stream },
  });
}

interface TurnRequest {
  readonly claude: ClaudeOptions;
  readonly model: Model<Api>;
  readonly context: TranscriptContext;
  readonly options: SimpleStreamOptions;
  readonly turn: AssistantMessage;
}

interface TurnReader {
  last?: SDKAssistantMessage;
  readonly key: string;
  readonly session: Session;
  readonly model: Model<Api>;
  readonly turn: AssistantMessage;
  readonly signal: AbortSignal | undefined;
  readonly spent: Usage[];
  readonly pending: Map<string, PendingNativeTool>;
  readonly servedModels: string[];
}

function streamClaude(
  claude: ClaudeOptions,
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  const turn = emptyTurn(model);
  out.push({ type: "start", partial: turn });
  runTurn({ claude, model, context, options: options ?? {}, turn }).then(
    (reason) => {
      turn.stopReason = reason;
      out.push({ type: "done", reason, message: turn });
      out.end();
    },
    (cause: unknown) => {
      turn.stopReason =
        options?.signal?.aborted === true || claude.shutdown?.aborted === true ? "aborted" : "error";
      turn.errorMessage = errorMessage(cause);
      out.push({ type: "error", reason: turn.stopReason, error: turn });
      out.end();
    },
  );
  return out;
}

type ClaudeImageMedia = "image/jpeg" | "image/png" | "image/gif" | "image/webp";
type UserBlock = Exclude<Parameters<typeof userMessage>[0], string>[number];
const CLAUDE_IMAGE_MIMES = new Map<string, ClaudeImageMedia>(
  (["image/jpeg", "image/png", "image/gif", "image/webp"] as const).map((mime) => [mime, mime]),
);
function imageBlock(part: {
  readonly mimeType: string;
  readonly data: string;
}): Extract<UserBlock, { type: "image" }> {
  const mediaType = CLAUDE_IMAGE_MIMES.get(part.mimeType);
  if (mediaType === undefined || part.data === "")
    throw new Error("the Claude backend needs a non-empty jpeg, png, gif, or webp image");
  return { type: "image", source: { type: "base64", media_type: mediaType, data: part.data } };
}

function userContentOf(messages: readonly Message[]): Parameters<typeof userMessage>[0] | null {
  const blocks = messages.flatMap((message): UserBlock[] => {
    if (message.role !== "user") return [];
    if (isString(message.content)) return [{ type: "text", text: message.content }];
    return message.content.map((part) => {
      if (part.type === "text") return { type: "text" as const, text: part.text };
      if (part.type === "image") return imageBlock(part);
      throw new Error("the Claude backend opens a query on text or image parts");
    });
  });
  if (blocks.length === 0) return null;
  return blocks.every((part) => part.type === "text") ? blocks.map((part) => part.text).join("\n\n") : blocks;
}

async function pushSteer(
  session: Session,
  steer: Parameters<typeof userMessage>[0],
  hasResults: boolean,
  signal: AbortSignal | undefined,
): Promise<void> {
  const stop = signal === undefined ? session.abort.signal : AbortSignal.any([signal, session.abort.signal]);
  if (stop.aborted) throw new Error("the Claude Code request was interrupted");
  const pushed = session.prompt.push(userMessage(steer, hasResults ? "next" : undefined));
  pushed.catch(() => undefined);
  const { promise: stopped, reject } = Promise.withResolvers<never>();
  const onStop = () => reject(new Error("the Claude Code request was interrupted"));
  stop.addEventListener("abort", onStop);
  try {
    await Promise.race([pushed, stopped]);
  } finally {
    stop.removeEventListener("abort", onStop);
  }
}

async function runTurn(req: TurnRequest): Promise<TurnEnd> {
  const { claude, context, options } = req;
  const key = options.sessionId;
  if (key === undefined) throw new Error("the Claude backend needs a sessionId: one per Claude Code query");
  if (options.signal?.aborted === true) throw new Error(`session ${key} was aborted before its turn`);
  if (claude.shutdown?.aborted === true) throw new Error(`session ${key} was shut down before its turn`);
  const { results, stopIdx } = extractAllToolResults(context.messages.map((message) => ({ ...message })));
  let session = sessions.get(key);
  if (session?.reading === true) {
    throw new Error(`session ${key} already has a turn in flight: concurrent seats need distinct sessionIds`);
  }
  const restoring = session === undefined && stopIdx >= 0;
  const steer = userContentOf(context.messages.slice(stopIdx + 1));
  if (restoring && (claude.persist === undefined || claude.fork !== undefined)) {
    const why = results.length > 0 ? "takes these tool results" : "holds this conversation";
    throw new Error(`no live Claude Code query in session ${key} ${why}`);
  }
  if (steer === null && results.length === 0)
    throw new Error("the transcript has no user message to open the query with");
  session ??= open(req, key, restoring ? results : undefined);
  session.reading = true;
  try {
    if (restoring || session.resumeAt !== null) {
      const next =
        session.resumeAt === null ? steer : userContentOf(context.messages.slice(session.resumeAt));
      session.resumeAt = null;
      await pushSteer(session, next ?? "Continue.", false, options.signal);
    } else {
      if (steer !== null) await pushSteer(session, steer, results.length > 0, options.signal);
      for (const result of results) deliver(session, result);
    }
    return await readTurn(key, session, req);
  } finally {
    session.reading = false;
  }
}

function open(
  { claude, model, context, options }: TurnRequest,
  key: string,
  restore?: readonly McpResult[],
): Session {
  const parked = new Map<string, (result: McpResult) => void>();
  const early = new Map<string, McpResult>();
  const resolved = new Map<string, string>();
  const wire = (name: string) =>
    name.length <= MAX_MCP_TOOL_NAME
      ? name
      : `${name.slice(0, MAX_MCP_TOOL_NAME - 9)}_${sha256(name).slice(0, 8)}`;
  const tools = getCurrentTools(context.messages).map((tool) => {
    const name = wire(tool.name);
    if (name !== tool.name) resolved.set(name, tool.name);
    return {
      name,
      description: tool.description,
      inputSchema: tool.parameters,
      handler: (toolCallId: string) =>
        new Promise<McpResult>((resolve) => {
          const ready = early.get(toolCallId);
          if (ready) {
            early.delete(toolCallId);
            resolve(ready);
          } else parked.set(toolCallId, resolve);
        }),
    };
  });
  const prompt = makePromptStream();
  const abort = new AbortController();
  const effort = claudeEffort(model, options.reasoning);
  const own = getCurrentSystemPrompt(context.messages).trim();
  mkdirSync(claude.home, { recursive: true });
  const { persist, fork } = claude;
  const configDir = join(claude.home, "claude-config");
  const staged = fork === undefined ? undefined : stageFork(configDir, fork);
  const live = query({
    prompt: prompt.stream,
    options: {
      pathToClaudeCodeExecutable: claude.executable,
      cwd: claude.cwd ?? claude.home,
      model: LONG_CONTEXT.has(model.id) ? `${model.id}[1m]` : model.id,
      ...keyIfDefined("effort", effort),
      ...keyIfDefined("extraArgs", effort && { "thinking-display": "summarized" }),
      ...keyIfDefined(
        "resume",
        restore === undefined || persist === undefined
          ? staged?.resume
          : stageResume(
              configDir,
              persist,
              restore.map((result) => ({
                type: "tool_result",
                tool_use_id: result.toolCallId,
                is_error: result.isError,
                content: result.content.map((part) => (part.type === "image" ? imageBlock(part) : part)),
              })),
            ),
      ),
      ...keysIf(staged !== undefined, () => ({ forkSession: true })),
      ...keyIfDefined("resumeSessionAt", staged?.resumeSessionAt),
      systemPrompt: own,
      tools: claude.webSearch === false ? [] : CLI_TOOLS,
      skills: [],
      ...keysIf(tools.length > 0, () => ({ mcpServers: { [SERVER]: createToolServer(SERVER, tools) } })),
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      strictMcpConfig: true,
      settingSources: [],
      persistSession: persist !== undefined || fork !== undefined,
      includePartialMessages: true,
      abortController: abort,
      env: claudeEnv(claude, { provider: model.provider, token: options.apiKey }),
    },
  });
  const session: Session = {
    query: live,
    prompt,
    abort,
    parked,
    early,
    reading: false,
    resumeAt: null,
    quiet: claude.quiet ?? QUIET_MS,
    provider: model.provider,
    wireNames: resolved,
    ...keyIfDefined(
      "persist",
      persist &&
        ((message: SDKAssistantMessage, pending: readonly string[]) =>
          message.session_id === staged?.resume
            ? null
            : saveTranscript(configDir, persist, message.session_id, message.uuid, pending)),
    ),
  };
  sessions.set(key, session);
  claude.shutdown?.addEventListener("abort", () => close(key, session), { once: true, signal: abort.signal });
  return session;
}

function claudeEffort(model: Model<Api>, level: ThinkingLevel | undefined): EffortLevel | undefined {
  if (level === undefined) return undefined;
  // SAFETY: a catalog map spells its levels in the effort set Claude Code takes, as v1 relied on.
  return (model.thinkingLevelMap?.[level] as EffortLevel | null | undefined) ?? EFFORTS[level];
}

function claudeEnv(
  { cacheTtl, compaction, home }: ClaudeOptions,
  credential: { readonly provider: string; readonly token: string | undefined },
): Record<string, string> {
  const account = ACCOUNTS.get(credential.provider);
  const { token } = credential;
  if (account === undefined || token === undefined) {
    throw new Error(
      `the Claude backend needs ${account === undefined ? "an account" : `a ${account.holds}`}`,
    );
  }
  const config = join(home, "claude-config");
  mkdirSync(config, { recursive: true });
  return {
    HOME: home,
    ...keyIfDefined("PATH", Bun.env.PATH),
    ...keyIfDefined("TMPDIR", Bun.env.TMPDIR),
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_PROJECT_DIR_NAME: CLAUDE_PROJECT_DIR,
    [account.variable]: token,
    ENABLE_CLAUDEAI_MCP_SERVERS: "0",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    ...(compaction === "off"
      ? { DISABLE_AUTO_COMPACT: "1" }
      : { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(compaction.window) }),
    ...keyIfDefined("CLAUDE_CODE_PROMPT_CACHE_TTL", cacheTtl),
  };
}

function deliver(session: Session, result: McpResult): void {
  const id = result.toolCallId;
  if (id === undefined) throw new Error("a tool result carries no toolCallId to pair it with its call");
  const resolve = session.parked.get(id);
  if (!resolve) session.early.set(id, result);
  else {
    session.parked.delete(id);
    resolve(result);
  }
}

async function readTurn(
  key: string,
  session: Session,
  { model, turn, options: { signal }, claude, context }: TurnRequest,
): Promise<TurnEnd> {
  const reader: TurnReader = {
    key,
    session,
    model,
    turn,
    signal,
    spent: [],
    pending: new Map(),
    servedModels: [],
  };
  const interrupt = () => {
    session.query.interrupt().catch(() => close(key, session));
  };
  reads.delete(key);
  signal?.addEventListener("abort", interrupt, { once: true });
  if (signal?.aborted === true) interrupt();
  try {
    const end = await readMessages(reader, claude.shutdown === undefined ? null : context.messages.length);
    await saveTurn(reader);
    return end;
  } finally {
    signal?.removeEventListener("abort", interrupt);
    for (const usage of reader.spent) addUsage(turn.usage, usage);
  }
}

async function saveTurn({ session, last, turn, signal }: TurnReader): Promise<void> {
  if (!session.persist || !last) return;
  const pending = turn.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []));
  const deadline = performance.now() + 10_000;
  let delay = 25;
  try {
    let fault = session.persist(last, pending);
    while (fault !== null) {
      if (session.abort.signal.aborted || signal?.aborted === true)
        throw new Error("the Claude Code request was interrupted");
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error(`Claude did not persist the last turn (${fault})`);
      await Bun.sleep(Math.min(delay, remaining));
      delay = Math.min(250, Math.round(delay * 1.5));
      fault = session.persist(last, pending);
    }
  } catch (error) {
    if (pending.length > 0) throw error;
    warn(`Claude transcript save skipped: ${errorMessage(error)}`);
  }
}

async function readMessages(reader: TurnReader, resumeAt: number | null): Promise<TurnEnd> {
  const { key, session, model, turn, signal, spent } = reader;
  let apiStop: string | null = null;
  let limited = "";
  try {
    for (;;) {
      const next = await nextMessage(key, session);
      if (next.done === true) throw new Error("Claude Code ended the query without a result");
      const message = next.value;
      if (message.type === "assistant" && message.parent_tool_use_id === null) {
        take(reader, message);
      } else if (message.type === "user" && message.parent_tool_use_id === null) {
        takeNativeResults(reader, message);
      } else if (message.type === "system" && message.subtype === "compact_boundary") {
        const { pre_tokens: tokensBefore, duration_ms: ms } = message.compact_metadata;
        pushDiagnostic(turn, CLAUDE_COMPACTED, {
          tokensBefore,
          seconds: ms === undefined ? null : ms / 1000,
        });
      } else if (message.type === "stream_event" && message.event.type === "message_delta") {
        apiStop = message.event.delta.stop_reason;
        updateUsage(turn, message.event.usage, model);
      } else if (
        message.type === "stream_event" &&
        message.event.type === "message_stop" &&
        apiStop === "tool_use"
      ) {
        if (signal?.aborted !== true && turn.content.some((block) => block.type === "toolCall")) {
          return "toolUse";
        }
        spent.push(turn.usage);
        turn.usage = usageOf();
      } else if (message.type === "rate_limit_event") {
        const { status, resetsAt } = message.rate_limit_info;
        if (status === "rejected" && resetsAt !== undefined) limited = ` (limit reached|${String(resetsAt)})`;
      } else if (message.type === "result") {
        reads.set(key, Promise.resolve(claudeSpend(session.provider, message)));
        if (signal?.aborted === true) throw new Error("the Claude Code request was interrupted");
        const end = apiStop === null ? undefined : FINAL_STOPS.get(apiStop);
        if (message.subtype === "success" && !message.is_error && end !== undefined) return end;
        if (sessions.get(key) !== session) throw new Error("the host closed the query");
        const detail =
          message.subtype !== "success"
            ? `${message.subtype}: ${message.errors.join("; ")}${limited}`
            : message.is_error
              ? `${message.result}${limited}`
              : `the model stopped on ${apiStop ?? "no stop reason"}`;
        if (waitableProviderReason(detail, new Date())) session.resumeAt = resumeAt;
        if (session.resumeAt === null) close(key, session);
        throw new Error(`Claude Code: ${detail}`);
      }
    }
  } finally {
    flushNative(reader);
    if (reader.servedModels.length > 1) {
      pushDiagnostic(reader.turn, CLAUDE_RESPONSE_MODELS, { models: [...reader.servedModels] });
    }
  }
}

async function nextMessage(key: string, session: Session) {
  const { promise: silent, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    close(key, session);
    reject(new Error(`Claude Code sent nothing for ${String(session.quiet / 60_000)} minutes`));
  }, session.quiet);
  try {
    return await Promise.race([session.query.next(), silent]);
  } finally {
    clearTimeout(timer);
  }
}

function pushDiagnostic(turn: AssistantMessage, type: string, details: JsonObject): void {
  turn.diagnostics = [...(turn.diagnostics ?? []), { type, timestamp: Date.now(), details }];
}

function takeNativeResults({ pending, turn }: TurnReader, message: SDKUserMessage): void {
  const { content } = message.message;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block.type !== "tool_result") continue;
    const started = pending.get(block.tool_use_id);
    if (started === undefined) continue;
    pending.delete(block.tool_use_id);
    const raw = isString(block.content)
      ? block.content
      : Array.isArray(block.content)
        ? block.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
        : "";
    pushDiagnostic(turn, CLAUDE_NATIVE_TOOL, {
      toolCallId: block.tool_use_id,
      tool: started.tool,
      args: started.args,
      isError: block.is_error === true,
      text: boundText(raw, TRACE_TEXT_BYTES).text,
      ms: performance.now() - started.at,
    });
  }
}

function flushNative({ pending, turn }: TurnReader): void {
  for (const [toolCallId, { tool, args }] of pending)
    pushDiagnostic(turn, CLAUDE_NATIVE_TOOL, {
      toolCallId,
      tool,
      args,
      isError: false,
      text: UNFINISHED_NATIVE,
      ms: null,
      unfinished: true,
    });
  pending.clear();
}

function take(reader: TurnReader, message: SDKAssistantMessage): void {
  const served = message.message.model;
  if (served === "<synthetic>") return;
  const { model, turn, pending, servedModels } = reader;
  reader.last = message;
  if (!servedModels.includes(served)) servedModels.push(served);
  if (
    turn.responseModel === undefined ||
    (sameServedModel(turn.responseModel, model.id) && !sameServedModel(served, model.id))
  ) {
    turn.responseModel = served;
  }
  for (const block of message.message.content) {
    if (block.type === "text") turn.content.push({ type: "text", text: block.text });
    else if (block.type === "thinking") {
      turn.content.push({ type: "thinking", thinking: block.thinking, thinkingSignature: block.signature });
    } else if (block.type === "tool_use" && block.name.startsWith(TOOL_PREFIX)) {
      const args = asRecord(block.input);
      if (!args) throw new Error(`${block.name}: Claude Code sent arguments that are not an object`);
      const wire = block.name.slice(TOOL_PREFIX.length);
      turn.content.push({
        type: "toolCall",
        id: block.id,
        name: reader.session.wireNames.get(wire) ?? wire,
        arguments: args,
      });
    } else if (block.type === "tool_use") {
      pending.set(block.id, { tool: block.name, args: asRecord(block.input) ?? {}, at: performance.now() });
    }
  }
  const longWrite = message.message.usage.cache_creation?.ephemeral_1h_input_tokens;
  if (longWrite !== undefined) turn.usage.cacheWrite1h = longWrite;
  updateUsage(turn, message.message.usage, model);
}

function close(key: string, session: Session): void {
  if (sessions.get(key) !== session) return;
  sessions.delete(key);
  session.prompt.end();
  const end = () => session.abort.abort();
  const interrupted = session.query.interrupt();
  if (session.reading) interrupted.then(end, end);
  else {
    interrupted.catch(end);
    const before = reads.get(key) ?? Promise.resolve(null);
    reads.set(
      key,
      resultAtClose(session)
        .then(async (read) => read ?? (await before))
        .finally(end),
    );
  }
  setTimeout(end, INTERRUPT_MS).unref();
  for (const resolve of session.parked.values()) {
    resolve({ content: [{ type: "text", text: "the query was closed" }] });
  }
  session.parked.clear();
  session.early.clear();
}

export async function claudeLedger(key: string): Promise<BackendSpend | null> {
  const read = (await reads.get(key)) ?? null;
  reads.delete(key);
  return read;
}

export async function claudeSpendNow(key: string): Promise<BackendSpend | null> {
  const session = sessions.get(key);
  if (session === undefined) return null;
  const read = session.query
    .usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
    .then(({ session: { total_cost_usd, model_usage } }) => {
      const spend = claudeSpend(session.provider, { total_cost_usd, modelUsage: model_usage });
      const finite = Object.values(spend.ledger).every((each) => Object.values(each).every(Number.isFinite));
      return finite ? spend : null;
    })
    .catch(() => null);
  return await Promise.race([read, Bun.sleep(Math.min(USAGE_MS, session.quiet)).then(() => null)]);
}

async function resultAtClose(session: Session): Promise<BackendSpend | null> {
  // SAFETY: abort listeners never replay a prior abort, so guard before racing `query.next()`.
  if (session.abort.signal.aborted) return null;
  const aborted = new Promise<null>((resolve) => {
    session.abort.signal.addEventListener("abort", () => resolve(null), { once: true });
  });
  for (;;) {
    if (session.abort.signal.aborted) return null;
    const next = await Promise.race([session.query.next(), aborted]).catch(() => null);
    if (next === null || next.done === true) return null;
    if (next.value.type === "result") return claudeSpend(session.provider, next.value);
  }
}
