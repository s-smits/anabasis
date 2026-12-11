import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  ImageContent,
  Model,
  Models,
  Provider,
  TextContent,
  ThinkingLevel,
  ThinkingLevelMap,
  Usage,
} from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type {
  ToolDiagnostic,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolHookCall,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Spent } from "../../kernel/meter.ts";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../../meta/filesystem.ts";
import { capturedJsonStringify } from "../../meta/json-runtime.ts";
import { asNumber, asRecord, asString } from "../../meta/json-shape.ts";
import type { JsonObject } from "../../meta/json-shape.ts";
import { keyIfDefined, keysIf } from "../../meta/optional-key.ts";
import { join } from "../../meta/path.ts";
import { capturedSpawn, runtimeProcess } from "../../meta/process.ts";
import { errorMessage } from "../../meta/runtime-values.ts";
import { decodeOutput, terminateAndReapProcessGroupId } from "../../meta/subprocess.ts";
import { hasText } from "../../meta/text.ts";
import { toolTreeEnv, toolTreeSearchDirs } from "../../sandbox/isolation.ts";
import type { AgentRun, AgentSpec } from "../session.ts";
import {
  ANTIGRAVITY_PROVIDER,
  antigravityAuthStatus,
  antigravityDepletedResetUnix,
  antigravityExecutable,
  parseJsonObject,
  stageAntigravityHome,
} from "./antigravity-auth.ts";
import { resetOf } from "./claude.ts";

const API = "antigravity-cli";
const SERVER = "anabasis";
const AGENT_NAME = "anabasis-seat";
const QUIET_MS = 30 * 60_000;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const CODING_TOOLS: ReadonlySet<string> = new Set(["read", "bash", "edit", "write"]);
const XHIGH: ThinkingLevelMap = {
  off: null,
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "xhigh",
};
const HIGH: ThinkingLevelMap = { ...XHIGH, xhigh: "high", max: "high" };
const OFFERED = [
  { source: "google", id: "gemini-4-neon", levels: XHIGH },
  { source: "google", id: "gemini-4-carbon", levels: HIGH },
  { source: "google", id: "gemini-4-hydrogen", levels: XHIGH },
  { source: "anthropic", id: "claude-opus-5-5", levels: HIGH },
  { source: "anthropic", id: "claude-sonnet-5-5", levels: HIGH },
] as const;

export interface AntigravityOptions {
  readonly executable?: string | null | undefined;
  readonly webSearch?: boolean | undefined;
  readonly quiet?: number | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

interface AntigravitySeatContext {
  readonly seat: AgentSpec;
  readonly workDir: string;
  readonly shutdown: AbortSignal;
  readonly stops: readonly AbortSignal[];
  readonly meter: {
    readonly turn: (turn: AssistantMessage) => number;
    readonly spent: (turns: readonly AssistantMessage[], backend: null) => Spent;
  };
  readonly sink?:
    | {
        readonly beforeTool: (call: ToolHookCall) => void;
        readonly afterTool: (call: ToolHookCall, result: ToolExecutionResult) => void;
        readonly steer: (text: string, refused: boolean) => void;
        readonly turn: (message: AssistantMessage, retried?: readonly string[]) => void;
      }
    | undefined;
  readonly options: AntigravityOptions;
}

interface StreamState {
  readonly run: AntigravitySeatContext;
  readonly executable: string;
  readonly over: () => boolean;
  readonly stopProcess: () => Promise<void>;
  readonly endStdin: () => Promise<void>;
  readonly writePrompt: (content: string) => Promise<void>;
  readonly activeTools: Set<string>;
  readonly textByStep: Map<number, string>;
  readonly recorded: Usage;
  servedModel: string | undefined;
  turnRecorded: boolean;
}

const PROVIDER_OPTIONS = new WeakMap<Provider, AntigravityOptions>();

export function antigravityOptionsOf(models: Pick<Models, "getProvider">): AntigravityOptions {
  const provider = models.getProvider(ANTIGRAVITY_PROVIDER);
  return (provider === undefined ? undefined : PROVIDER_OPTIONS.get(provider)) ?? {};
}

function modelSlug(model: Pick<Model<Api>, "id" | "thinkingLevelMap">, effort: ThinkingLevel): string {
  const level = model.thinkingLevelMap?.[effort] ?? (effort === "minimal" ? "low" : effort);
  return `${model.id}-${level}`;
}

function annotateLimitReset(message: string, modelId: string, executable: string): string {
  if (!/limit|quota|rate|429/iu.test(message) || resetOf(message, new Date()) !== null) return message;
  const resetUnix = antigravityDepletedResetUnix(modelId, executable);
  return resetUnix === null ? message : `${message} (limit reached|${String(resetUnix)})`;
}

function usageOf(input = 0, output = 0, cacheRead = 0, reasoning = 0): Usage {
  return {
    input,
    output,
    cacheRead,
    cacheWrite: 0,
    totalTokens: input + output + cacheRead,
    ...keysIf(reasoning > 0, () => ({ reasoning })),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function parseUsage(value: unknown): Usage | null {
  const r = asRecord(value);
  return r === null
    ? null
    : usageOf(
        asNumber(r.input_tokens) ?? 0,
        asNumber(r.output_tokens) ?? 0,
        asNumber(r.cache_read_tokens) ?? 0,
        asNumber(r.thinking_tokens) ?? 0,
      );
}

function addUsage(target: Usage, delta: Usage): void {
  target.input += delta.input;
  target.output += delta.output;
  target.cacheRead += delta.cacheRead;
  target.totalTokens += delta.input + delta.output + delta.cacheRead;
  if ((delta.reasoning ?? 0) > 0) target.reasoning = (target.reasoning ?? 0) + (delta.reasoning ?? 0);
}

function diffUsage(total: Usage, recorded: Usage): Usage {
  return usageOf(
    Math.max(0, total.input - recorded.input),
    Math.max(0, total.output - recorded.output),
    Math.max(0, total.cacheRead - recorded.cacheRead),
    Math.max(0, (total.reasoning ?? 0) - (recorded.reasoning ?? 0)),
  );
}

function emptyTurn(model: Model<Api>, responseModel?: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    ...keyIfDefined("responseModel", responseModel),
    usage: usageOf(),
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function rejectRawStream(model: Model<Api>): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  const turn = {
    ...emptyTurn(model),
    stopReason: "error" as const,
    errorMessage:
      "the Antigravity backend runs through the unmodified agy CLI via runAgent, never as a raw model proxy",
  };
  out.push({ type: "error", reason: "error", error: turn });
  out.end();
  return out;
}

export function antigravityProvider(options: AntigravityOptions = {}): Provider {
  const catalog = {
    google: new Map(getBuiltinModels("google").map((model) => [model.id, model])),
    anthropic: new Map(getBuiltinModels("anthropic").map((model) => [model.id, model])),
  };
  const models: Model<Api>[] = OFFERED.flatMap(({ source, id, levels }) => {
    const base = catalog[source].get(id);
    if (base === undefined) return [];
    const { compat: _unsent, ...rest } = base;
    return [{ ...rest, provider: ANTIGRAVITY_PROVIDER, api: API, thinkingLevelMap: levels }];
  });
  const provider = createProvider({
    id: ANTIGRAVITY_PROVIDER,
    name: "Google Antigravity (CLI)",
    auth: {
      apiKey: {
        name: "Antigravity CLI login",
        resolve: async () =>
          antigravityAuthStatus(options.executable) === "ready"
            ? { auth: { apiKey: API }, source: "agy" }
            : undefined,
      },
    },
    models,
    api: { stream: rejectRawStream, streamSimple: rejectRawStream },
  });
  PROVIDER_OPTIONS.set(provider, options);
  return provider;
}

async function executeDomainTool(
  run: AntigravitySeatContext,
  tool: ToolRegistration,
  callId: string,
  args: JsonObject,
) {
  const { seat } = run;
  const call: ToolHookCall = { type: "toolCall", id: callId, name: tool.name, arguments: args };
  run.sink?.beforeTool(call);
  seat.onTool?.("start", callId, tool.name);
  let streamed = "";
  const diagnostics: ToolDiagnostic[] = [];
  const api: Partial<Pick<ToolExecutionApi, "env">> &
    Pick<ToolExecutionApi, "callId" | "output" | "retainedOutput" | "diagnostic" | "agent"> = {
    ...keyIfDefined("env", seat.env),
    callId,
    output: (chunk) => {
      streamed += chunk instanceof Uint8Array ? decodeOutput(chunk) : chunk;
    },
    retainedOutput: () => ({ text: streamed, truncated: false }),
    diagnostic: (note) => {
      diagnostics.push(note);
    },
    agent: async () => ({
      thinkingLevel: "off",
      extensions: [],
      tools: [],
      callable: [],
      deferred: [],
      sections: [],
    }),
  };
  try {
    const validated = asRecord(
      validateToolArguments(
        { name: tool.name, description: tool.description, parameters: tool.parameters },
        call,
      ),
    );
    // SAFETY: Anabasis host domain tools read only `env`, `callId`, `output`, `retainedOutput`, `diagnostic`, and `agent`.
    const result = await tool.execute(
      validated ?? args,
      api as ToolExecutionApi,
      withAbortSignal(run.shutdown, BACKGROUND_CONTEXT),
    );
    const blocks: (TextContent | ImageContent)[] = [];
    for (const part of result.output ?? []) {
      if (part.type === "text") {
        blocks.push({ type: "text", text: part.text });
      } else if (part.type === "image") {
        blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
      }
    }
    for (const note of result.diagnostics ?? []) {
      if (hasText(note.message)) blocks.push({ type: "text", text: note.message });
    }
    const content: (TextContent | ImageContent)[] =
      blocks.length > 0 ? blocks : [{ type: "text", text: streamed }];
    const allDiagnostics = [...diagnostics, ...(result.diagnostics ?? [])];
    run.sink?.afterTool(call, {
      output: content,
      ...keysIf(result.isError === true, () => ({ isError: true })),
      ...keysIf(allDiagnostics.length > 0, () => ({ diagnostics: allDiagnostics })),
    });
    seat.onTool?.("end", callId, tool.name);
    return {
      content,
      isError: result.isError === true,
      terminated: seat.over?.() === true,
    };
  } catch (error) {
    const text = errorMessage(error);
    run.sink?.afterTool(call, { output: [{ type: "text", text }], isError: true });
    seat.onTool?.("end", callId, tool.name);
    return { content: [{ type: "text" as const, text }], isError: true, terminated: false };
  }
}

function startMcpBridge(run: AntigravitySeatContext, domainTools: readonly ToolRegistration[]) {
  const token = crypto.randomUUID();
  const byName = new Map(domainTools.map((each) => [each.name, each]));
  const listPayload = {
    tools: domainTools.map(({ name, description, parameters }) => ({
      name,
      description,
      inputSchema: { type: "object" as const, ...asRecord(parameters) },
    })),
  };
  let callIndex = 0;
  let terminated = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: async (request) => {
      if (request.headers.get("authorization") !== `Bearer ${token}`) {
        return new Response("unauthorized", { status: 401 });
      }
      if (request.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
      }
      const mcp = new McpServer({ name: SERVER, version: "1.0.0" }, { capabilities: { tools: {} } });
      mcp.server.setRequestHandler(ListToolsRequestSchema, () => listPayload);
      mcp.server.setRequestHandler(CallToolRequestSchema, async (req) => {
        const tool = byName.get(req.params.name);
        if (tool === undefined) {
          return {
            content: [{ type: "text" as const, text: `Unknown tool: ${req.params.name}` }],
            isError: true,
          };
        }
        const out = await executeDomainTool(
          run,
          tool,
          `agy-mcp-${String((callIndex += 1))}`,
          asRecord(req.params.arguments) ?? {},
        );
        if (out.terminated) terminated = true;
        return { content: out.content, isError: out.isError };
      });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp.connect(transport);
      return await transport.handleRequest(request);
    },
  });
  return {
    url: `http://127.0.0.1:${String(server.port)}/mcp`,
    token,
    terminated: () => terminated,
    close: () => {
      server.stop(true).catch(() => undefined);
    },
  };
}

function stageWorkspace(
  workDir: string,
  system: string,
  domainTools: readonly ToolRegistration[],
  mcp: ReturnType<typeof startMcpBridge> | null,
): () => void {
  mkdirSync(workDir, { recursive: true });
  const dirs = [
    join(workDir, ".agents"),
    join(workDir, ".agents", "agents"),
    join(workDir, ".agents", "agents", AGENT_NAME),
  ] as const;
  const existed = dirs.map(existsSync);
  const agentFile = join(dirs[2], "agent.md");
  const mcpFile = join(dirs[0], "mcp_config.json");
  const priorMcp = existsSync(mcpFile) ? readFileSync(mcpFile, "utf8") : null;
  mkdirSync(dirs[2], { recursive: true });
  const toolNote =
    domainTools.length === 0
      ? ""
      : `\n\nHost domain tools are served on MCP server \`${SERVER}\`: ${domainTools.map((each) => `\`${each.name}\``).join(", ")}. Invoke them through MCP when the prompt calls for those actions.`;
  writeFileSync(
    agentFile,
    `---\nname: ${AGENT_NAME}\ndescription: Anabasis seat instructions\n---\n${system.trimEnd()}${toolNote}\n`,
  );
  if (mcp !== null) {
    const base = parseJsonObject(priorMcp ?? "") ?? {};
    writeFileSync(
      mcpFile,
      `${capturedJsonStringify(
        {
          ...base,
          mcpServers: {
            ...asRecord(base.mcpServers),
            [SERVER]: { serverUrl: mcp.url, headers: { Authorization: `Bearer ${mcp.token}` }, eager: true },
          },
        },
        null,
        2,
      )}\n`,
    );
  }
  return () => {
    rmSync(agentFile, { force: true });
    if (mcp !== null) {
      if (priorMcp === null) rmSync(mcpFile, { force: true });
      else writeFileSync(mcpFile, priorMcp);
    }
    for (let i = dirs.length - 1; i >= 0; i -= 1) {
      const dir = dirs[i];
      if (existed[i] !== true && dir !== undefined && existsSync(dir) && readdirSync(dir).length === 0) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  };
}

function spawnAntigravity(
  executable: string,
  run: AntigravitySeatContext,
  domainTools: readonly ToolRegistration[],
  isolatedHome: string | null,
) {
  const { seat, options } = run;
  const names = new Set(seat.tools.map((each) => each.name));
  const hasWrite = names.has("write") || names.has("edit");
  const deny = [
    ...(names.has("bash") ? [] : ["command(*)"]),
    ...(hasWrite ? [] : ["write_file(*)"]),
    ...(names.has("read") ? [] : ["read_file(*)"]),
    ...(options.webSearch === true ? [] : ["read_url(*)", "execute_url(*)", "download_url(*)"]),
  ];
  const settings = capturedJsonStringify({
    ...keysIf(hasWrite, () => ({ agentMode: "accept-edits" })),
    toolPermission: "proceed-in-sandbox",
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    disableSlashCommands: true,
    artifactReviewPolicy: "always-proceed",
    queuedMessages: "send-immediately",
    permissions: {
      ...keysIf(domainTools.length > 0, () => ({ allow: [`mcp(${SERVER}/*)`] })),
      ...keysIf(deny.length > 0, () => ({ deny })),
    },
  });
  const env = Object.fromEntries(
    Object.entries({
      ...runtimeProcess.env,
      ...(isolatedHome === null ? {} : { HOME: isolatedHome }),
      ...options.env,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  if (seat.toolTree !== undefined && seat.toolTree !== null) {
    const bins = toolTreeSearchDirs(seat.toolTree);
    if (bins.length > 0) env.PATH = [...bins, ...(hasText(env.PATH) ? [env.PATH] : [])].join(":");
    const envScript = toolTreeEnv(seat.toolTree);
    if (envScript !== undefined) env.BASH_ENV = envScript;
  }
  return capturedSpawn(
    [
      executable,
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--model",
      modelSlug(seat.model, seat.effort),
      "--agent",
      AGENT_NAME,
      "--sandbox",
      "--disable-slash-commands",
      "--settings",
      settings,
      ...(seat.toolTree !== undefined && seat.toolTree !== null ? ["--add-dir", seat.toolTree] : []),
    ],
    { cwd: run.workDir, env, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true },
  );
}

function createLineReader(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffered = "";
  return {
    nextLine: async (quietMs: number, signal: AbortSignal): Promise<string | null> => {
      for (;;) {
        const nl = buffered.indexOf("\n");
        if (nl !== -1) {
          const line = buffered.slice(0, nl);
          buffered = buffered.slice(nl + 1);
          return line;
        }
        if (signal.aborted) return null;
        const guard = Promise.withResolvers<never>();
        const onAbort = () => guard.reject(new Error("the Antigravity seat was aborted"));
        const timer = setTimeout(
          () =>
            guard.reject(new Error(`Antigravity CLI sent nothing for ${String(quietMs / 60_000)} minutes`)),
          quietMs,
        );
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          const chunk = await Promise.race([reader.read(), guard.promise]);
          if (chunk.done) {
            const tail = buffered;
            buffered = "";
            return tail === "" ? null : tail;
          }
          buffered += decoder.decode(chunk.value, { stream: true });
          if (buffered.length > MAX_LINE_BYTES) throw new Error("Antigravity CLI emitted an oversized frame");
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
        }
      }
    },
    close: async () => {
      await reader.cancel().catch(() => undefined);
    },
  };
}

function recordTurn(state: StreamState, message: AssistantMessage): void {
  message.usage.cost = { ...message.usage.cost, total: state.run.meter.turn(message) };
  state.run.seat.turns.push(message);
  state.run.sink?.turn(message);
  state.run.seat.onTurn?.(message);
  state.turnRecorded = true;
}

async function handleStepUpdate(state: StreamState, update: JsonObject): Promise<boolean> {
  const { seat } = state.run;
  const index = asNumber(update.step_index) ?? -1;
  const phase = asString(update.state) ?? "";
  const kind = asString(update.step_type) ?? "";
  if (kind === "tool") {
    const info = asRecord(update.tool_info);
    const name = asString(info?.name) ?? asString(update.tool_name) ?? "tool";
    const params = asRecord(info?.parameters) ?? {};
    const server = params.ServerName ?? params.server ?? params.server_name;
    if (
      name.startsWith(`mcp_${SERVER}_`) ||
      name.startsWith(`mcp__${SERVER}__`) ||
      (name === "call_mcp_tool" && server === SERVER)
    ) {
      return true;
    }
    const callId = `agy-step-${String(index)}`;
    if (phase === "ACTIVE") {
      if (state.over()) {
        await state.stopProcess();
        return false;
      }
      if (!state.activeTools.has(callId)) {
        state.activeTools.add(callId);
        seat.onTool?.("start", callId, name);
      }
    } else if (phase === "DONE") {
      const call: ToolHookCall = { type: "toolCall", id: callId, name, arguments: params };
      if (!state.activeTools.has(callId)) seat.onTool?.("start", callId, name);
      state.activeTools.delete(callId);
      state.run.sink?.beforeTool(call);
      const err = asRecord(info?.error);
      const text =
        err === null ? (asString(info?.output) ?? "") : (asString(err.message) ?? capturedJsonStringify(err));
      state.run.sink?.afterTool(call, { output: [{ type: "text", text }], isError: err !== null });
      seat.onTool?.("end", callId, name);
    }
    return true;
  }
  if (kind === "agent_response") {
    const nextText = `${state.textByStep.get(index) ?? ""}${asString(update.text_delta) ?? ""}`;
    state.textByStep.set(index, nextText);
    if (phase === "DONE") {
      state.textByStep.delete(index);
      const usage = parseUsage(update.usage);
      if (usage !== null) addUsage(state.recorded, usage);
      const turn = emptyTurn(seat.model, state.servedModel);
      if (nextText !== "") turn.content.push({ type: "text", text: nextText });
      if (usage !== null) turn.usage = usage;
      recordTurn(state, turn);
      if (seat.most !== undefined && seat.turns.length >= seat.most) {
        await state.stopProcess();
        return false;
      }
    }
  }
  return true;
}

async function handleResult(state: StreamState, result: JsonObject): Promise<boolean> {
  const { run } = state;
  const { seat } = run;
  const status = asString(result.status) ?? "ERROR";
  const total = parseUsage(result.usage);
  const residual = total === null ? null : diffUsage(total, state.recorded);
  if (status !== "SUCCESS") {
    const raw = asString(result.error);
    const turn = emptyTurn(seat.model, state.servedModel);
    turn.stopReason = run.stops.some((stop) => stop.aborted) ? "aborted" : "error";
    turn.errorMessage = annotateLimitReset(
      hasText(raw) ? raw : `Antigravity CLI ended with status ${status}`,
      seat.model.id,
      state.executable,
    );
    if (residual !== null) {
      addUsage(state.recorded, residual);
      turn.usage = residual;
    }
    recordTurn(state, turn);
    return false;
  }
  if (!state.turnRecorded) {
    const turn = emptyTurn(seat.model, state.servedModel);
    const text = asString(result.response) ?? "";
    if (text !== "") turn.content.push({ type: "text", text });
    if (residual !== null) {
      addUsage(state.recorded, residual);
      turn.usage = residual;
    }
    recordTurn(state, turn);
  } else if (residual !== null && residual.totalTokens + (residual.reasoning ?? 0) > 0) {
    const last = seat.turns.at(-1);
    if (last !== undefined) {
      addUsage(state.recorded, residual);
      addUsage(last.usage, residual);
      last.usage.cost = { ...last.usage.cost, total: run.meter.turn(last) };
    }
  }
  state.turnRecorded = false;
  const wake = state.over() || run.shutdown.aborted ? null : await seat.afterTools?.();
  const nextPrompt = wake ?? (state.over() || run.shutdown.aborted ? null : await seat.next?.());
  if (nextPrompt === undefined || nextPrompt === null || state.over() || run.shutdown.aborted) {
    await state.endStdin();
    return false;
  }
  await seat.before?.();
  await state.writePrompt(nextPrompt);
  return true;
}

async function readFrames(
  reader: ReturnType<typeof createLineReader>,
  state: StreamState,
  quietMs: number,
): Promise<void> {
  for (;;) {
    const line = await reader.nextLine(quietMs, state.run.shutdown);
    if (line === null) return;
    const frame = parseJsonObject(line.trim());
    const event = asString(frame?.event);
    if (event === "init") {
      const raw = asString(asRecord(frame?.init)?.model);
      if (hasText(raw)) {
        const stripped = raw.replace(/-(?:low|medium|high|xhigh|max)$/u, "");
        state.servedModel = stripped === state.run.seat.model.id ? state.run.seat.model.id : raw;
      }
    } else if (event === "step_update") {
      const update = asRecord(frame?.step_update);
      if (update !== null && !(await handleStepUpdate(state, update))) return;
    } else if (event === "result") {
      const result = asRecord(frame?.result);
      if (result !== null && !(await handleResult(state, result))) return;
    }
  }
}

export async function runAntigravitySeat(run: AntigravitySeatContext): Promise<AgentRun> {
  const { seat } = run;
  const executable = antigravityExecutable(run.options.executable);
  if (executable === null) {
    const thrown = "Antigravity CLI (`agy`) not found on PATH: install it or set ANA_ANTIGRAVITY_CLI";
    return { cut: false, thrown, crash: thrown, spent: run.meter.spent(seat.turns, null) };
  }
  const domainTools = seat.tools.filter((each) => !CODING_TOOLS.has(each.name));
  const mcp = domainTools.length > 0 ? startMcpBridge(run, domainTools) : null;
  const unstage = stageWorkspace(run.workDir, seat.system, domainTools, mcp);
  const isolated = run.options.env?.HOME === undefined ? stageAntigravityHome() : null;
  const over = () =>
    seat.over?.() === true ||
    mcp?.terminated() === true ||
    (seat.most !== undefined && seat.turns.length >= seat.most);

  let thrown: string | null = null;
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
  let reader: ReturnType<typeof createLineReader> | undefined;
  const endStdin = async () => {
    if (proc !== undefined) await Promise.resolve(proc.stdin.end()).catch(() => undefined);
  };
  const stopProcess = async () => {
    if (proc === undefined) return;
    await endStdin();
    await reader?.close();
    await terminateAndReapProcessGroupId(proc.pid).catch(() => undefined);
  };
  const onShutdown = () => {
    stopProcess().catch(() => undefined);
  };
  run.shutdown.addEventListener("abort", onShutdown, { once: true });

  try {
    seat.spending?.(async () => run.meter.spent(seat.turns, null));
    if (!run.shutdown.aborted && !over()) {
      await seat.before?.();
      proc = spawnAntigravity(executable, run, domainTools, isolated?.home ?? null);
      const stderrPromise = new Response(proc.stderr)
        .text()
        .then((text) => text.trim())
        .catch(() => "");
      reader = createLineReader(proc.stdout);
      const writePrompt = async (content: string) => {
        if (proc === undefined) throw new Error("Antigravity CLI process is not running");
        await Promise.resolve(
          proc.stdin.write(`${capturedJsonStringify({ event: "user", message: { content } })}\n`),
        );
        await proc.stdin.flush();
      };
      seat.steer?.(async (content) => {
        if (proc === undefined || run.shutdown.aborted) return run.sink?.steer(content, true);
        try {
          await writePrompt(content);
          run.sink?.steer(content, false);
        } catch {
          run.sink?.steer(content, true);
        }
      });
      await writePrompt(seat.opening);
      await readFrames(
        reader,
        {
          run,
          executable,
          over,
          stopProcess,
          endStdin,
          writePrompt,
          activeTools: new Set(),
          textByStep: new Map(),
          recorded: usageOf(),
          servedModel: undefined,
          turnRecorded: false,
        },
        run.options.quiet ?? QUIET_MS,
      );
      const [code, stderr] = await Promise.all([proc.exited, stderrPromise]);
      if (
        code !== 0 &&
        !run.stops.some((stop) => stop.aborted) &&
        !over() &&
        seat.turns.at(-1)?.stopReason !== "error"
      ) {
        const detail = hasText(stderr)
          ? `Antigravity CLI exited ${String(code)}: ${stderr}`
          : `Antigravity CLI exited ${String(code)}`;
        thrown = annotateLimitReset(detail, seat.model.id, executable);
      }
    }
  } catch (error) {
    if (!run.stops.some((stop) => stop.aborted)) {
      thrown ??= annotateLimitReset(errorMessage(error), seat.model.id, executable);
    }
  } finally {
    run.shutdown.removeEventListener("abort", onShutdown);
    await stopProcess();
    mcp?.close();
    unstage();
    isolated?.cleanup();
  }

  const cut = run.stops.some((stop) => stop.aborted);
  const last = seat.turns.at(-1);
  return {
    cut,
    thrown,
    crash: cut
      ? null
      : (thrown ??
        (last?.stopReason === "error" ? (last.errorMessage ?? "the provider failed the turn") : null)),
    spent: run.meter.spent(seat.turns, null),
  };
}
