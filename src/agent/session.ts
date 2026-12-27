import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Api, AssistantMessage, Message, Model, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import {
  type CommitPublication,
  CompactionTask,
  type ConversationId,
  createRegistry,
  defineExtension,
  GenerationTask,
  Harness,
  hook,
  type HookApi,
  MemoryStorage,
  ProviderDoc,
  recordUsage,
  section,
  type SubmissionDraft,
  type ToolExecutionResult,
  type ToolHookCall,
  type ToolRegistration,
  ToolTask,
  type UsageState,
} from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { servedByAntigravity } from "./backends/antigravity-auth.ts";
import { antigravityOptionsOf, runAntigravitySeat } from "./backends/antigravity.ts";
import {
  CLAUDE_COMPACTED,
  CLAUDE_NATIVE_TOOL,
  claudeLedger,
  claudeSpendNow,
  servedByClaude,
} from "./backends/claude.ts";
import { finishAgentRun } from "./backends/common.ts";
import { compactionPolicy, compactionTrace, retryPolicy } from "./backends/models.ts";
import { append } from "../kernel/log.ts";
import { durableSpend, excess, type Ledger, plus, sessionMeter, type Spent } from "../kernel/meter.ts";
import { sessionIdField, TRACE_TEXT_BYTES, traceKind, type TraceRole } from "../kernel/trace.ts";
import { boundText } from "../meta/text.ts";
import { Cancellation } from "../kernel/solve.ts";
import {
  asNumber,
  asRecord,
  isString,
  type JsonObject,
  keyIfDefined,
  keysIf,
  textOf,
} from "../meta/json-shape.ts";
import { errorMessage } from "../meta/process.ts";
import type { ToolOverlay } from "../sandbox/linux-bwrap.ts";
import { hostScratch, releaseRoot } from "../sandbox/policy.ts";

export type AgentTool = ToolRegistration;

type AgentModels = (home: string, shutdown: AbortSignal, cwd?: string, role?: string) => Models;

export interface AgentSpec {
  readonly models: AgentModels;
  readonly home?: string;
  readonly cwd?: string;
  readonly id: string;
  readonly persistence?:
    { readonly dir: string; readonly offset: number; readonly elapsed: () => number } | undefined;
  readonly cacheSessionId?: string | undefined;
  readonly model: Model<Api>;
  readonly effort: ThinkingLevel;
  readonly system: string;
  readonly opening: string;
  readonly tools: readonly AgentTool[];
  readonly env?: ExecutionEnv;
  readonly toolTree?: string | ToolOverlay | null;
  readonly toolBuild?: string | null | undefined;
  readonly trace?: { readonly log: string; readonly of: TraceRole; readonly as?: () => string };
  readonly before?: () => void | Promise<void>;
  readonly waitForProvider?: ((reason: string) => Promise<boolean>) | undefined;
  readonly turns: AssistantMessage[];
  readonly most?: number | undefined;
  readonly over?: () => boolean;
  readonly afterTools?: () => Promise<string | null | undefined>;
  readonly next?: () => Promise<string | null>;
  readonly onTurn?: (message: AssistantMessage) => void;
  readonly onTool?: (phase: "start" | "end", callId: string, tool: string) => void;
  readonly onCompact?: () => void;
  readonly stops: readonly (AbortSignal | undefined)[];
  readonly spending?: (now: () => Promise<Spent>) => void;
  readonly steer?: (send: (content: string) => Promise<void>) => void;
}

export interface AgentRun {
  readonly cut: boolean;
  readonly thrown: string | null;
  readonly crash: string | null;
  readonly spent: Spent;
}

const HARNESS_WRITTEN: ReadonlySet<string> = new Set([
  "tool_unavailable",
  "invalid_arguments",
  "blocked",
  "interrupted",
  "restart_limit",
  "aborted",
  "abandoned",
]);

export function traceSink(
  log: string,
  of: TraceRole,
  id: string | (() => string),
  turn: () => number,
  elapsed?: () => number,
) {
  const named = () => ({ [sessionIdField(of)]: isString(id) ? id : id() });
  const calls = new Map<string, { at: number; owner: ReturnType<typeof named> }>();
  return {
    beforeTool: (call: ToolHookCall) => {
      calls.set(call.id, { at: performance.now(), owner: named() });
    },
    afterTool: (call: ToolHookCall, result: ToolExecutionResult) => {
      const started = calls.get(call.id);
      calls.delete(call.id);
      append(log, traceKind(of, "call"), {
        ...(started?.owner ?? named()),
        ...keyIfDefined("activeSeconds", elapsed?.()),
        toolCallId: call.id,
        turn: turn(),
        tool: call.name,
        args: call.arguments,
        isError: result.isError ?? false,
        text: traceText([
          ...(result.output ?? []),
          ...(result.diagnostics ?? []).map(({ message }) => ({ type: "text", text: message })),
        ]),
        ms: started === undefined ? null : performance.now() - started.at,
      });
    },
    steer: (text: string, refused: boolean) => {
      append(log, traceKind(of, "call"), {
        ...named(),
        turn: turn(),
        tool: "steer",
        args: {},
        isError: refused,
        text,
      });
    },
    compacted: (event: JsonObject) => {
      append(log, traceKind(of, "compacted"), { ...named(), ...event });
    },
    turn: (message: AssistantMessage, retried: readonly string[] = []) => {
      const { stopReason, errorMessage: error, responseModel, usage, content, diagnostics } = message;
      append(log, traceKind(of, "turn"), {
        ...named(),
        turn: turn(),
        ...keyIfDefined("activeSeconds", elapsed?.()),
        stopReason,
        error: error ?? null,
        responseModel: responseModel ?? null,
        usage: { ...usage },
        text: traceText(content),
        ...keysIf(retried.length > 0, () => ({ retried: [...retried] })),
      });
      for (const { type, details } of diagnostics ?? []) {
        if (type !== CLAUDE_NATIVE_TOOL) continue;
        const row = asRecord(details);
        if (row === null || !isString(row.tool)) continue;
        append(log, traceKind(of, "call"), {
          ...named(),
          ...keyIfDefined("toolCallId", isString(row.toolCallId) ? row.toolCallId : undefined),
          turn: turn(),
          tool: row.tool,
          args: asRecord(row.args) ?? {},
          isError: row.isError === true,
          text: boundText(textOf(row.text), TRACE_TEXT_BYTES).text,
          ms: asNumber(row.ms),
          ...keyIfDefined("unfinished", row.unfinished === true ? true : undefined),
        });
      }
    },
  };
}

const STEER = { type: "input", whenBusy: "steer", whenIdle: "reject" } as const;

function sessionFor(spec: AgentSpec) {
  const home = spec.home ?? hostScratch("claude-cli-agent-");
  const meter = sessionMeter(spec.model);
  const stops = spec.stops.filter((stop) => stop !== undefined);
  const done = new AbortController();
  const shutdown = AbortSignal.any([...stops, done.signal]);
  const sink =
    spec.trace === undefined
      ? undefined
      : traceSink(
          spec.trace.log,
          spec.trace.of,
          spec.trace.as ?? spec.id,
          () => (spec.persistence?.offset ?? 0) + spec.turns.length,
          spec.persistence?.elapsed,
        );
  const models = () => {
    const catalogue = spec.models(home, shutdown, spec.cwd, spec.id);
    meter.catalogue(catalogue);
    return catalogue;
  };
  const storage = () =>
    spec.persistence === undefined
      ? new MemoryStorage()
      : openNodeJsonlStorage(spec.persistence.dir, BACKGROUND_CONTEXT);
  const agent = {
    model: { provider: spec.model.provider, modelId: spec.model.id },
    thinkingLevel: spec.effort,
  };
  const record = (message: AssistantMessage, retried?: readonly string[]) => {
    message.usage.cost = meter.priceTurn(message);
    spec.turns.push(message);
    sink?.turn(message, retried);
    spec.onTurn?.(message);
  };
  const over = () => spec.over?.() === true || (spec.most !== undefined && spec.turns.length >= spec.most);
  return { home, meter, stops, done, shutdown, sink, models, storage, agent, record, over };
}

export async function runAgent(spec: AgentSpec): Promise<AgentRun> {
  const session = sessionFor(spec);
  const { home, meter, stops, done, shutdown, sink, record, over } = session;
  try {
    if (!servedByAntigravity(spec.model.provider)) return await runDurable(spec, session);
    return await runAntigravitySeat({
      seat: spec,
      workDir: spec.cwd ?? home,
      shutdown,
      stops,
      meter,
      sink,
      record,
      over,
      options: antigravityOptionsOf(session.models()),
    });
  } finally {
    done.abort();
    if (spec.home === undefined) await releaseRoot(home);
  }
}

async function commitExtraUsage(
  harness: Harness | undefined,
  conversationId: ConversationId,
  rows: ReturnType<ReturnType<typeof sessionMeter>["rows"]>,
  context: Context,
): Promise<void> {
  if (harness === undefined || rows.length === 0) return;
  await harness.commit(async (tx) => {
    for (const { model: key, input, output, cacheRead, cacheWrite, cacheWrite1h, cost } of rows) {
      await recordUsage(tx, conversationId, "models", key, {
        input,
        output,
        cacheRead,
        cacheWrite,
        ...keyIfDefined("cacheWrite1h", cacheWrite1h > 0 ? cacheWrite1h : undefined),
        totalTokens: input + output + cacheRead + cacheWrite,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost.total },
      });
    }
  }, context);
}

async function openDurableHarness(
  spec: AgentSpec,
  session: ReturnType<typeof sessionFor>,
  frame: ReturnType<typeof sessionHooks>,
): Promise<Harness> {
  const registry = createRegistry<AgentTool>();
  registry.install(
    defineExtension({
      name: "seat",
      tools: spec.tools,
      sections: [section("seat", () => spec.system, { tag: false })],
      hooks: [...frame.hooks, hook(CompactionTask, { beforeCompact: frame.before }), frame.compactions.hook],
    }),
  );
  return await Harness.open(
    await session.storage(),
    {
      models: session.models(),
      registry,
      env: () => spec.env,
      settings: {
        toolExecution: "sequential",
        steeringMode: "all",
        retry: retryPolicy(spec.model.provider),
        compaction: compactionPolicy(spec.model),
      },
      onReport: (report) => {
        if (report.kind !== "task_interrupted" || report.reason !== "interrupted") frame.fail(report.error);
      },
    },
    BACKGROUND_CONTEXT,
  );
}

async function runDurable(spec: AgentSpec, session: ReturnType<typeof sessionFor>): Promise<AgentRun> {
  const { meter, stops, done, shutdown, sink, agent } = session;
  const offset = spec.persistence?.offset;
  const resumed = offset !== undefined && offset !== 0;
  const halt = Promise.withResolvers<void>();
  let sendSteer: ((content: string) => Promise<void>) | undefined;
  let harness: Harness | undefined;
  const recordExtra = (cid: ConversationId, rows: ReturnType<typeof meter.rows>, context: Context) =>
    commitExtraUsage(harness, cid, rows, context);
  const frame = sessionHooks(spec, halt.resolve, session, () => sendSteer, recordExtra);
  const { compactions } = frame;
  let usage: UsageState | null = null;
  const wakeOnStop = () => halt.resolve();
  shutdown.addEventListener("abort", wakeOnStop);
  try {
    harness = await openDurableHarness(spec, session, frame);
    if (resumed) compactions.resume(await harness.usage(BACKGROUND_CONTEXT));
    harness.observeCommits({
      advance: (pub) => {
        compactions.committed(pub);
        frame.committed(pub);
      },
      end: () => undefined,
    });
    const open = harness;
    spec.spending?.(async () =>
      meter.spent(
        spec.turns,
        (resumed ? null : await claudeSpendNow(spec.id)) ??
          durableSpend(await open.usage(BACKGROUND_CONTEXT)),
      ),
    );
    const conversation = await harness.root(BACKGROUND_CONTEXT, {
      agent,
      init: async (tx, id) => {
        if (resumed) throw new Error("The recorded conversation is missing.");
        (await tx.doc(ProviderDoc, id)).sessionId = servedByClaude(spec.model.provider)
          ? spec.id
          : (spec.cacheSessionId ?? spec.id);
      },
    });
    sendSteer = async (content) => {
      const refused = await conversation.submit({ ...STEER, content }, BACKGROUND_CONTEXT).then(
        () => false,
        () => true,
      );
      sink?.steer(content, refused);
    };
    spec.steer?.(sendSteer);
    const opening = keysIf(offset === 0, () => ({ requestId: "opening" }));
    let request: SubmissionDraft = { type: "input", content: spec.opening, whenBusy: "steer", ...opening };
    while (!shutdown.aborted && frame.thrown === null && spec.over?.() !== true) {
      const input = await conversation.submit(request, BACKGROUND_CONTEXT);
      await Promise.race([conversation.waitForIdle(BACKGROUND_CONTEXT), halt.promise]);
      const status = await input.status(BACKGROUND_CONTEXT);
      const last = frame.failed ?? spec.turns.at(-1);
      const waiting =
        status.status === "queued" || (status.status === "unanswered" && request.requestId === "opening");
      if (waiting && last === undefined) {
        request = { type: "continue" };
        continue;
      }
      if (frame.thrown !== null || status.status !== "unanswered" || shutdown.aborted) break;
      const reason = last?.errorMessage ?? textOf(status.detail, "the model run failed");
      if (spec.waitForProvider !== undefined && (await spec.waitForProvider(reason))) {
        request = { type: "continue" };
        continue;
      }
      if (last?.stopReason !== "error") frame.fail(new Error(reason));
      break;
    }
    await conversation.abort(BACKGROUND_CONTEXT);
  } catch (error) {
    frame.fail(error);
  } finally {
    done.abort();
    if (harness !== undefined) {
      usage = await harness.usage(BACKGROUND_CONTEXT).catch(() => null);
      await harness.close(BACKGROUND_CONTEXT).catch(frame.fail);
    }
    frame.settle();
    shutdown.removeEventListener("abort", wakeOnStop);
  }
  const ledger = await claudeLedger(spec.id);
  const total = usage === null ? null : durableSpend(usage);
  return finishAgentRun(
    stops,
    spec.turns,
    frame.thrown,
    meter.spent(spec.turns, resumed ? total : (ledger ?? total)),
  );
}

async function fence(context: Context, halt: () => void): Promise<never> {
  halt();
  const signal = context.abortSignal;
  if (signal === undefined) throw new Error("durable supplied no invocation signal");
  await new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve());
  });
  throw new Error("the session round ended");
}

function claudeCompactionTracker(
  spec: AgentSpec,
  { meter, sink }: Pick<ReturnType<typeof sessionFor>, "meter" | "sink">,
  recordExtra: (
    conversationId: ConversationId,
    rows: ReturnType<ReturnType<typeof sessionMeter>["rows"]>,
    context: Context,
  ) => Promise<void>,
) {
  const claude = servedByClaude(spec.model.provider);
  const resumed = (spec.persistence?.offset ?? 0) !== 0;
  let accounted: Ledger = {};
  let seeded = false;
  return async (message: AssistantMessage, conversationId: ConversationId, context: Context) => {
    if (claude) accounted = plus(accounted, meter.turns([message]));
    const compactDiags = (message.diagnostics ?? []).filter(({ type }) => type === CLAUDE_COMPACTED);
    if (compactDiags.length > 0) {
      seeded = true;
      const now = await claudeSpendNow(spec.id);
      const delta = now === null ? {} : excess(meter.canonical(now.ledger), accounted);
      const rows = meter.rows(delta);
      if (rows.length > 0) {
        accounted = plus(accounted, delta);
        await recordExtra(conversationId, rows, context);
      }
      for (const [at, { details }] of compactDiags.entries()) {
        // SAFETY: `details` comes from the Claude backend's own compaction diagnostic (numbers and `null`).
        sink?.compacted({ ...(details as JsonObject), usages: at === 0 ? rows : [], error: null });
      }
      spec.onCompact?.();
    } else if (claude && resumed && !seeded) {
      seeded = true;
      const now = await claudeSpendNow(spec.id);
      if (now !== null) accounted = meter.canonical(now.ledger);
    }
  };
}

function sessionHooks(
  spec: AgentSpec,
  halt: () => void,
  { meter, shutdown, sink, record, over }: ReturnType<typeof sessionFor>,
  steer: () => ((content: string) => Promise<void>) | undefined,
  recordExtra: (
    conversationId: ConversationId,
    rows: ReturnType<ReturnType<typeof sessionMeter>["rows"]>,
    context: Context,
  ) => Promise<void>,
) {
  const tools = toolHooks(spec, sink);
  const failed: AssistantMessage[] = [];
  const trackClaudeCompaction = claudeCompactionTracker(spec, { meter, sink }, recordExtra);
  let thrown: string | null = null;
  const frame = {
    get failed() {
      return failed.at(-1);
    },
    get thrown(): string | null {
      return thrown;
    },
    fail: (error: unknown) => {
      thrown ??= errorMessage(error);
      halt();
    },
  };
  const guarded = async <T>(context: Context, action: () => Promise<T>): Promise<T> => {
    try {
      return await action();
    } catch (error) {
      if (context.abortSignal?.aborted === true) throw error;
      frame.fail(error);
      return await fence(context, halt);
    }
  };
  const recordTurn = (message: AssistantMessage) => {
    record(
      message,
      failed.splice(0).map(({ errorMessage: said }) => said ?? "provider failure"),
    );
  };
  const before = async (
    _event: { readonly messages: readonly Message[] },
    _api: HookApi,
    context: Context,
  ): Promise<undefined> => {
    await guarded(context, async () => {
      if (over()) await fence(context, halt);
      await spec.before?.();
    });
  };
  const compactions = compactionTrace(({ spent, ...event }) => {
    spec.onCompact?.();
    sink?.compacted({ ...event, usages: meter.rows(spent) });
  });
  return Object.assign(frame, {
    compactions,
    before,
    committed: tools.committed,
    settle: () => {
      const last = failed.pop();
      if (last !== undefined) recordTurn(last);
    },
    hooks: [
      hook(GenerationTask, {
        beforeRequest: before,
        afterResponse: (message, api, context) =>
          guarded(context, async () => {
            await trackClaudeCompaction(message, api.conversationId, context);
            message.usage.cost = meter.priceTurn(message);
            if (message.stopReason === "error" && !isContextOverflow(message)) {
              failed.push(message);
              return;
            }
            tools.reset();
            recordTurn(message);
          }),
        afterTools: async (_assistant, _results, _api, context) => {
          await guarded(context, async () => {
            const wake = await spec.afterTools?.();
            if (wake != null && !shutdown.aborted) await steer()?.(wake);
          });
        },
        onYield: async (_message, _api, context) =>
          over()
            ? undefined
            : guarded(context, async () => {
                const nextPrompt = await spec.next?.();
                return nextPrompt == null ? undefined : { kind: "continue", continue: nextPrompt };
              }),
      }),
      tools.hook,
    ],
  });
}

function toolHooks(spec: AgentSpec, sink: ReturnType<typeof traceSink> | undefined) {
  const recorded = new Set<string>();
  const ended = (call: ToolHookCall, result: ToolExecutionResult) => {
    recorded.add(call.id);
    sink?.afterTool(call, result);
    spec.onTool?.("end", call.id, call.name);
  };
  return {
    reset: () => recorded.clear(),
    hook: hook(ToolTask, {
      beforeTool: (call) => {
        sink?.beforeTool(call);
        spec.onTool?.("start", call.id, call.name);
      },
      afterTool: (call, result) => {
        if (result.diagnostics?.some(({ code }) => code !== undefined && HARNESS_WRITTEN.has(code)) === true)
          return;
        ended(call, result);
      },
    }),
    committed: ({ changes }: CommitPublication) => {
      for (const change of changes) {
        if (change.type !== "entry") continue;
        for (const message of change.value.model ?? []) {
          if (message.role !== "toolResult" || recorded.has(message.toolCallId)) continue;
          const call = spec.turns
            .at(-1)
            ?.content.find((block) => block.type === "toolCall" && block.id === message.toolCallId);
          if (call?.type !== "toolCall") continue;
          spec.onTool?.("start", call.id, call.name);
          ended(call, { output: message.content, isError: message.isError });
        }
      }
    },
  };
}

const [LAST_SECONDS, LAST_SHARE] = [120, 5];

export function sessionClock(began: number, seconds: number) {
  const deadline = new AbortController();
  let start = began;
  let since = began;
  let depth = 0;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ownSeconds = () => ((depth === 0 ? performance.now() : since) - start) / 1000;
  const arm = () => {
    clearTimeout(timer);
    if (closed) return;
    if (ownSeconds() >= seconds) deadline.abort(new Cancellation("session-wall"));
    else if (depth === 0) timer = setTimeout(arm, (seconds - ownSeconds()) * 1000);
  };
  arm();
  return {
    began,
    signal: deadline.signal,
    seconds: ownSeconds,
    nearEnd: (turnsLeft: number) =>
      turnsLeft <= 2 || seconds - ownSeconds() <= Math.min(LAST_SECONDS, seconds / LAST_SHARE),
    within: async <T>(action: () => Promise<T>): Promise<T> => {
      if (depth === 0) since = performance.now();
      depth += 1;
      arm();
      try {
        return await action();
      } finally {
        depth -= 1;
        if (depth === 0) {
          start += performance.now() - since;
          arm();
        }
      }
    },
    close: () => {
      closed = true;
      clearTimeout(timer);
    },
  };
}

export function textsOf(content: readonly { readonly type: string; readonly text?: string }[]): string[] {
  return content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []));
}

function traceText(content: readonly { type: string; text?: string }[]): string {
  return boundText(textsOf(content).join("\n"), TRACE_TEXT_BYTES).text;
}
