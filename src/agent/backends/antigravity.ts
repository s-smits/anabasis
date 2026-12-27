import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { boundOutput, OutputBuffer, type OutputLimits } from "@earendil-works/chord/output";
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  createProvider,
  type Model,
  type Models,
  type Provider,
  type ThinkingLevel,
  type ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type {
  ToolDiagnostic,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolHookCall,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { sessionMeter } from "../../kernel/meter.ts";
import { CODING_TOOLS as CODING_TOOL_NAMES } from "../../meta/bundle-layout.ts";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "../../meta/filesystem.ts";
import { capturedJsonStringify } from "../../meta/json-runtime.ts";
import {
  asRecord,
  asString,
  isObject,
  type JsonObject,
  keyIfDefined,
  keysIf,
  numberOf,
  textOf,
} from "../../meta/json-shape.ts";
import { join } from "../../meta/path.ts";
import { capturedSpawn, errorMessage } from "../../meta/process.ts";
import { createLineReader, terminateAndReapProcessGroupId } from "../../meta/subprocess.ts";
import { hasText } from "../../meta/text.ts";
import { removeWhole } from "../../sandbox/policy.ts";
import { toolchainSearchDirs, toolTreeEnv } from "../../sandbox/isolation.ts";
import type { AgentRun, AgentSpec, traceSink } from "../session.ts";
import {
  addUsage,
  emptyTurn,
  finishAgentRun,
  QUIET_MS,
  refused,
  type ToolAnswer,
  toolServer,
  usageOf,
} from "./common.ts";
import {
  ANTIGRAVITY_PROVIDER,
  antigravityAuthStatus,
  antigravityDepletedResetUnix,
  antigravityEnv,
  antigravityExecutable,
  parseJsonObject,
  stageAntigravityHome,
} from "./antigravity-auth.ts";
import { resetOf } from "../../kernel/solve.ts";

const API = "antigravity-cli";
const SERVER = "anabasis";
const AGENT_NAME = "anabasis-seat";
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const OUTPUT_LIMITS: OutputLimits = { maxBytes: 50 * 1024, maxLines: 2000, retain: "head" };
const CODING_TOOLS: ReadonlySet<string> = new Set(CODING_TOOL_NAMES);
const isCut = (stops: readonly AbortSignal[]): boolean => stops.some((stop) => stop.aborted);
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
  readonly meter: Pick<ReturnType<typeof sessionMeter>, "turn" | "spent">;
  readonly sink: ReturnType<typeof traceSink> | undefined;
  readonly record: (message: AssistantMessage) => void;
  readonly over: () => boolean;
  readonly options: AntigravityOptions;
}

interface StreamState {
  readonly run: AntigravitySeatContext;
  readonly executable: string;
  readonly stopProcess: () => Promise<void>;
  readonly writePrompt: (content: string) => Promise<void>;
  readonly activeTools: Set<string>;
  readonly textByStep: Map<number, string>;
  readonly recorded: ReturnType<typeof usageOf>;
  servedModel: string | undefined;
  turnRecorded: boolean;
}

const PROVIDER_OPTIONS = new WeakMap<Provider, AntigravityOptions>();

export function antigravityOptionsOf(models: Pick<Models, "getProvider">): AntigravityOptions {
  const provider = models.getProvider(ANTIGRAVITY_PROVIDER);
  return (provider === undefined ? undefined : PROVIDER_OPTIONS.get(provider)) ?? {};
}

function modelSlug(model: Pick<Model<Api>, "id" | "thinkingLevelMap">, effort: ThinkingLevel): string {
  return `${model.id}-${model.thinkingLevelMap?.[effort] ?? effort}`;
}

function annotateLimitReset(
  message: string,
  { seat, options }: AntigravitySeatContext,
  executable: string,
): string {
  if (!/limit|quota|rate|429/iu.test(message) || resetOf(message, new Date()) !== null) return message;
  const resetUnix = antigravityDepletedResetUnix(seat.model.id, executable, options.env);
  return resetUnix === null ? message : `${message} (limit reached|${String(resetUnix)})`;
}

function parseUsage(value: unknown) {
  const r = asRecord(value);
  return r === null
    ? null
    : usageOf(
        numberOf(r.input_tokens),
        numberOf(r.output_tokens),
        numberOf(r.cache_read_tokens),
        numberOf(r.thinking_tokens),
      );
}

function rejectRawStream(model: Model<Api>): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  out.push({
    type: "error",
    reason: "error",
    error: {
      ...emptyTurn(model),
      stopReason: "error",
      errorMessage:
        "the Antigravity backend runs through the unmodified agy CLI via runAgent, never as a raw model proxy",
    },
  });
  out.end();
  return out;
}

export function antigravityProvider(options: AntigravityOptions = {}): Provider {
  const bySource = {
    google: new Map(
      googleProvider()
        .getModels()
        .map((m) => [m.id, m]),
    ),
    anthropic: new Map(
      anthropicProvider()
        .getModels()
        .map((m) => [m.id, m]),
    ),
  };
  const models: Model<Api>[] = OFFERED.flatMap(({ source, id, levels }) => {
    const base = bySource[source].get(id);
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

function boundParts(parts: ToolAnswer["content"], limits: OutputLimits) {
  const texts = parts.filter((part) => part.type === "text");
  const { text, droppedBytes, droppedLines } = boundOutput(texts.map((part) => part.text).join(""), limits);
  const kept = limits.retain === "head" ? texts[0] : texts.at(-1);
  const output =
    droppedBytes === 0
      ? parts
      : parts.flatMap((part): ToolAnswer["content"] =>
          part.type !== "text" ? [part] : part === kept ? [{ ...part, text }] : [],
        );
  return { output, droppedBytes, droppedLines };
}

async function executeDomainTool(
  { seat, sink, shutdown }: AntigravitySeatContext,
  tool: ToolRegistration,
  id: string,
  args: JsonObject,
) {
  const call: ToolHookCall = { type: "toolCall", id, name: tool.name, arguments: args };
  sink?.beforeTool(call);
  seat.onTool?.("start", id, tool.name);
  const limits = { ...OUTPUT_LIMITS, ...tool.outputLimits };
  const streamed = new OutputBuffer(limits);
  const reported: ToolDiagnostic[] = [];
  const api: Partial<Pick<ToolExecutionApi, "env">> &
    Pick<ToolExecutionApi, "callId" | "output" | "retainedOutput" | "diagnostic" | "agent"> = {
    ...keyIfDefined("env", seat.env),
    callId: id,
    output: (chunk, skipped) => {
      streamed.push(chunk, skipped);
    },
    retainedOutput: () => {
      const { text, droppedBytes } = streamed.snapshot();
      return { text, truncated: droppedBytes > 0 };
    },
    diagnostic: (note) => {
      reported.push(note);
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
  const execute = async () => {
    const prepared =
      tool.prepareArguments === undefined ? args : (asRecord(tool.prepareArguments(args)) ?? args);
    const validated: unknown = validateToolArguments(
      { name: tool.name, description: tool.description, parameters: tool.parameters },
      { ...call, arguments: prepared },
    );
    // SAFETY: Anabasis host domain tools read only `env`, `callId`, `output`, `retainedOutput`, `diagnostic`, and `agent`.
    return await tool.execute(
      validated,
      api as ToolExecutionApi,
      withAbortSignal(shutdown, BACKGROUND_CONTEXT),
    );
  };
  try {
    const result = await execute().catch((error: unknown): ToolExecutionResult => ({
      isError: true,
      diagnostics: [{ severity: "error", code: "tool_error", message: errorMessage(error) }],
    }));
    streamed.end();
    const { text, ...dropped } = streamed.snapshot();
    const { output, droppedBytes, droppedLines } =
      result.output === undefined
        ? { ...dropped, output: text === "" ? [] : [{ type: "text" as const, text }] }
        : boundParts(result.output, limits);
    const diagnostics: ToolDiagnostic[] = [...reported, ...(result.diagnostics ?? [])];
    if (droppedBytes > 0)
      diagnostics.push({
        severity: "warn",
        code: "truncated",
        message: `Output truncated to its ${limits.retain === "head" ? "beginning" : "end"}: ${String(droppedLines)} lines, ${String(droppedBytes)} bytes dropped`,
      });
    const isError = result.isError === true;
    sink?.afterTool(call, { output, isError, diagnostics });
    const notes = diagnostics.map(({ severity, message }) => `[${severity}] ${message}`).join("\n");
    return {
      content:
        notes === ""
          ? output
          : [...output, { type: "text" as const, text: `<harness>\n${notes}\n</harness>` }],
      isError,
    };
  } finally {
    seat.onTool?.("end", id, tool.name);
  }
}

function startMcpBridge(run: AntigravitySeatContext, domainTools: readonly ToolRegistration[]) {
  const token = crypto.randomUUID();
  let queue: Promise<unknown> = Promise.resolve();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: async (request) => {
      if (request.headers.get("authorization") !== `Bearer ${token}`)
        return new Response("unauthorized", { status: 401 });
      if (request.method !== "POST")
        return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
      const mcp = toolServer(SERVER, domainTools, async (tool, params) => {
        const next = queue.then(() =>
          run.shutdown.aborted
            ? refused("the Antigravity seat was aborted")
            : executeDomainTool(
                run,
                tool,
                `agy-mcp-${crypto.randomUUID()}`,
                asRecord(params.arguments) ?? {},
              ),
        );
        queue = next.catch(() => undefined);
        return await next;
      });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp.connect(transport);
      return await transport.handleRequest(request);
    },
  });
  return {
    url: `http://127.0.0.1:${String(server.port)}/mcp`,
    token,
    close: async () => {
      await server.stop(true).catch(() => undefined);
      await queue;
    },
  };
}

function stageWorkspace(
  workDir: string,
  system: string,
  mcp: { readonly url: string; readonly token: string } | null,
): () => void {
  mkdirSync(workDir, { recursive: true });
  const dirs = [".agents", ".agents/agents", `.agents/agents/${AGENT_NAME}`].map((d) => join(workDir, d));
  const made = dirs.filter((dir) => !existsSync(dir));
  const [mcpDir = workDir, , agentDir = workDir] = dirs;
  const [agentFile, mcpFile] = [join(agentDir, "agent.md"), join(mcpDir, "mcp_config.json")];
  const priorMcp = existsSync(mcpFile) ? readFileSync(mcpFile, "utf8") : null;
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    agentFile,
    `---\nname: ${AGENT_NAME}\ndescription: Anabasis seat instructions\n---\n${system.trimEnd()}\n`,
  );
  if (mcp !== null) {
    const base = parseJsonObject(priorMcp ?? "") ?? {};
    const entry = { serverUrl: mcp.url, headers: { Authorization: `Bearer ${mcp.token}` }, eager: true };
    writeFileSync(
      mcpFile,
      `${capturedJsonStringify({ ...base, mcpServers: { ...asRecord(base.mcpServers), [SERVER]: entry } }, null, 2)}\n`,
    );
  }
  return () => {
    rmSync(agentFile, { force: true });
    if (priorMcp === null) rmSync(mcpFile, { force: true });
    else {
      mkdirSync(mcpDir, { recursive: true });
      writeFileSync(mcpFile, priorMcp);
    }
    for (const dir of made.toReversed()) {
      try {
        rmdirSync(dir);
      } catch {
        // the seat removed it, or left files of its own in it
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
  const names = new Set(seat.tools.filter((each) => !domainTools.includes(each)).map((each) => each.name));
  const hasWrite = names.has("write") || names.has("edit");
  const deny = [
    ...(names.has("bash") ? [] : ["command(*)"]),
    ...(hasWrite ? [] : ["write_file(*)"]),
    ...(names.has("read") ? [] : ["read_file(*)"]),
    ...(options.webSearch === false ? ["read_url(*)", "execute_url(*)", "download_url(*)"] : []),
  ];
  const settings = capturedJsonStringify({
    ...keysIf(hasWrite, () => ({ agentMode: "accept-edits" })),
    toolPermission: "proceed-in-sandbox",
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    disableSlashCommands: true,
    artifactReviewPolicy: "always-proceed",
    queuedMessages: "send-immediately",
    permissions: { ...keysIf(domainTools.length > 0, () => ({ allow: [`mcp(${SERVER}/*)`] })), deny },
  });
  const env = antigravityEnv({ ...(isolatedHome === null ? {} : { HOME: isolatedHome }), ...options.env });
  const toolTree = asString(seat.toolTree);
  let toolBuild: string | null = null;
  if (toolTree !== null) {
    toolBuild = seat.toolBuild ?? null;
    env.ANA_TOOLCHAIN = toolTree;
    const envScript = toolTreeEnv(toolTree);
    if (envScript !== undefined) env.BASH_ENV = envScript;
    if (toolBuild !== null) env.ANA_TOOLCHAIN_BUILD = toolBuild;
  }
  env.PATH = [...toolchainSearchDirs(toolTree, toolBuild), env.PATH].filter(hasText).join(":");
  const args = [
    executable,
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--sandbox",
    "--disable-slash-commands",
    "--model",
    modelSlug(seat.model, seat.effort),
    "--agent",
    AGENT_NAME,
    "--settings",
    settings,
    ...[toolTree, toolBuild].flatMap((d) => (d === null ? [] : ["--add-dir", d])),
  ];
  return capturedSpawn(args, {
    cwd: run.workDir,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
}

function recordTurn(state: StreamState, message: AssistantMessage): void {
  state.run.record(message);
  state.turnRecorded = true;
}

async function handleStepUpdate(state: StreamState, update: JsonObject): Promise<boolean> {
  const { seat } = state.run;
  const index = numberOf(update.step_index);
  const phase = textOf(update.state);
  const kind = textOf(update.step_type);
  if (kind === "tool") {
    const info = asRecord(update.tool_info) ?? {};
    const name = asString(info.name) ?? textOf(update.tool_name, "tool");
    const params = asRecord(info.parameters) ?? {};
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
      if (state.run.over()) {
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
      const err = asRecord(info.error);
      const text = err === null ? textOf(info.output) : (asString(err.message) ?? capturedJsonStringify(err));
      if (state.run.sink !== undefined) {
        state.run.sink.beforeTool(call);
        state.run.sink.afterTool(call, { output: [{ type: "text", text }], isError: err !== null });
      }
      seat.onTool?.("end", callId, name);
    }
    return true;
  }
  if (kind === "agent_response") {
    const nextText = `${state.textByStep.get(index) ?? ""}${textOf(update.text_delta)}`;
    state.textByStep.set(index, nextText);
    if (phase === "DONE") {
      state.textByStep.delete(index);
      const turn = emptyTurn(seat.model, state.servedModel);
      if (nextText !== "") turn.content.push({ type: "text", text: nextText });
      const usage = parseUsage(update.usage);
      if (usage !== null) {
        addUsage(state.recorded, usage);
        turn.usage = usage;
      }
      recordTurn(state, turn);
      if (seat.most !== undefined && seat.turns.length >= seat.most) {
        if (!state.run.shutdown.aborted) await seat.afterTools?.();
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
  const stopped = () => state.run.over() || run.shutdown.aborted;
  let retry = false;
  const status = textOf(result.status, "ERROR");
  const total = parseUsage(result.usage);
  const unrecorded = (field: "input" | "output" | "cacheRead" | "reasoning") =>
    total === null ? 0 : Math.max(0, total[field] - state.recorded[field]);
  const residual = usageOf(
    unrecorded("input"),
    unrecorded("output"),
    unrecorded("cacheRead"),
    unrecorded("reasoning"),
  );
  const used = residual.totalTokens > 0;
  if (status !== "SUCCESS" || !state.turnRecorded) {
    const turn = emptyTurn(seat.model, state.servedModel);
    if (status === "SUCCESS") {
      const text = textOf(result.response);
      if (text !== "") turn.content.push({ type: "text", text });
    } else {
      const raw = asString(result.error);
      turn.stopReason = isCut(run.stops) ? "aborted" : "error";
      turn.errorMessage = annotateLimitReset(
        hasText(raw) ? raw : `Antigravity CLI ended with status ${status}`,
        run,
        state.executable,
      );
    }
    if (used) {
      addUsage(state.recorded, residual);
      turn.usage = residual;
      recordTurn(state, turn);
    }
    retry =
      turn.stopReason === "error" &&
      !stopped() &&
      (await seat.waitForProvider?.(turn.errorMessage ?? "")) === true;
    if (!used && !retry) recordTurn(state, turn);
  } else if (used) {
    const last = seat.turns.at(-1);
    if (last !== undefined) {
      addUsage(state.recorded, residual);
      addUsage(last.usage, residual);
      last.usage.cost = { ...last.usage.cost, total: run.meter.turn(last) };
    }
  }
  state.turnRecorded = false;
  const lost = status !== "SUCCESS" && !retry;
  if (lost || run.shutdown.aborted) {
    return false;
  }
  const wake = retry ? "Continue." : await seat.afterTools?.();
  const nextPrompt = wake ?? (stopped() ? null : await seat.next?.());
  if (nextPrompt == null || stopped()) {
    return false;
  }
  await seat.before?.();
  await state.writePrompt(nextPrompt);
  return true;
}

async function readFrames(
  reader: ReturnType<typeof createLineReader>,
  base: Pick<StreamState, "run" | "executable" | "stopProcess" | "writePrompt">,
  quietMs: number,
): Promise<boolean> {
  const state: StreamState = {
    ...base,
    activeTools: new Set(),
    textByStep: new Map(),
    recorded: usageOf(),
    servedModel: undefined,
    turnRecorded: false,
  };
  for (;;) {
    const line = await reader.nextLine({
      ms: quietMs,
      signal: state.run.shutdown,
      onAbort: "the Antigravity seat was aborted",
      onTimeout: `Antigravity CLI sent nothing for ${String(quietMs / 60_000)} minutes`,
    });
    if (line === null) return false;
    const frame = parseJsonObject(line.trim());
    if (frame === null) continue;
    const event = textOf(frame.event);
    const given = asRecord(frame[event]);
    if (given === null) continue;
    if (event === "init") {
      const raw = asString(given.model);
      if (hasText(raw)) {
        const stripped = raw.replace(/-(?:low|medium|high|xhigh|max)$/u, "");
        state.servedModel = stripped === state.run.seat.model.id ? state.run.seat.model.id : raw;
      }
      continue;
    }
    const handle = { step_update: handleStepUpdate, result: handleResult }[event];
    if (handle !== undefined && !(await handle(state, given))) return true;
  }
}

async function awaitCompletedExit(
  exited: Promise<number>,
  graceMs: number,
  stopProcess: () => Promise<void>,
): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), graceMs);
  });
  try {
    const first = await Promise.race([exited, timedOut]);
    if (first !== "timeout") return first;
    await stopProcess();
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

export async function runAntigravitySeat(run: AntigravitySeatContext): Promise<AgentRun> {
  const { seat, over } = run;
  const executable = antigravityExecutable(run.options.executable);
  if (executable === null) {
    const thrown = "Antigravity CLI (`agy`) not found on PATH: install it or set ANA_ANTIGRAVITY_CLI";
    return finishAgentRun(run.stops, seat.turns, thrown, run.meter.spent(seat.turns, null));
  }
  const domainTools =
    isObject(seat.toolTree) || (seat.env !== undefined && seat.trace?.of !== "solve")
      ? seat.tools
      : seat.tools.filter((each) => !CODING_TOOLS.has(each.name));
  const mcp = domainTools.length > 0 ? startMcpBridge(run, domainTools) : null;
  const unstage = stageWorkspace(run.workDir, seat.system, mcp);
  const isolated = run.options.env?.HOME === undefined ? stageAntigravityHome() : null;

  let thrown: string | null = null;
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
  let reader: ReturnType<typeof createLineReader> | undefined;
  let stopping: Promise<void> | undefined;
  let listening = true;
  const endStdin = async () => {
    listening = false;
    if (proc !== undefined) await Promise.resolve(proc.stdin.end()).catch(() => undefined);
  };
  const stopProcess = async () => {
    if (proc === undefined) return;
    const target = proc;
    stopping ??= (async () => {
      await endStdin();
      await reader?.close();
      await terminateAndReapProcessGroupId(target.pid).catch(() => undefined);
    })();
    await stopping;
  };
  const onShutdown = () => {
    stopProcess().catch(() => undefined);
  };
  run.shutdown.addEventListener("abort", onShutdown);

  try {
    seat.spending?.(async () => run.meter.spent(seat.turns, null));
    const ready = () => !run.shutdown.aborted && !over();
    if (ready()) {
      await seat.before?.();
      if (ready()) {
        proc = spawnAntigravity(executable, run, domainTools, isolated);
        const stderrPromise = new Response(proc.stderr)
          .text()
          .then((text) => text.trim())
          .catch(() => "");
        reader = createLineReader(proc.stdout, {
          maxBytes: MAX_LINE_BYTES,
          overflow: "Antigravity CLI emitted an oversized frame",
        });
        const { stdin } = proc;
        const writePrompt = async (content: string) => {
          await stdin.write(`${capturedJsonStringify({ event: "user", message: { content } })}\n`);
          await stdin.flush();
        };
        seat.steer?.(async (content) => {
          const heard = listening
            ? writePrompt(content).then(
                () => true,
                () => false,
              )
            : false;
          run.sink?.steer(content, !(await heard));
        });
        await writePrompt(seat.opening);
        const completed = await readFrames(
          reader,
          { run, executable, stopProcess, writePrompt },
          run.options.quiet ?? QUIET_MS,
        );
        await endStdin();
        const graceMs = Math.min(3000, run.options.quiet ?? QUIET_MS);
        const exited = completed
          ? await awaitCompletedExit(proc.exited, graceMs, stopProcess)
          : await proc.exited;
        const stderr = await stderrPromise;
        if ((!completed || exited !== 0) && !over() && seat.turns.at(-1)?.stopReason !== "error") {
          const exit = exited === 0 ? "before a result" : String(exited);
          const detail = `Antigravity CLI exited ${exit}${hasText(stderr) ? `: ${stderr}` : ""}`;
          thrown = annotateLimitReset(detail, run, executable);
        }
      }
    }
  } catch (error) {
    thrown = annotateLimitReset(errorMessage(error), run, executable);
  } finally {
    run.shutdown.removeEventListener("abort", onShutdown);
    await stopProcess();
    await mcp?.close();
    unstage();
    if (isolated !== null) await removeWhole(isolated);
  }

  if (isCut(run.stops)) thrown = null;
  return finishAgentRun(run.stops, seat.turns, thrown, run.meter.spent(seat.turns, null));
}
