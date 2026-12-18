import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Api, AssistantMessage, Message, Model, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import {
  type CommitPublication,
  CompactionTask,
  createRegistry,
  defineExtension,
  GenerationTask,
  Harness,
  hook,
  type HookApi,
  LiveDoc,
  MemoryStorage,
  ProviderDoc,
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
import { retryPolicy } from "./backends/models.ts";
import { compactionPolicy, compactionTrace } from "./backends/compaction.ts";
import { append } from "../kernel/log.ts";
import { durableSpend, sessionMeter, type Spent } from "../kernel/meter.ts";
import { sessionIdField, TRACE_TEXT_BYTES, traceKind, type TraceRole } from "../kernel/trace.ts";
import { boundText } from "../meta/bounded-text.ts";
import { Cancellation, waitableProviderReason } from "../kernel/solve.ts";
import { asNumber, asRecord, asString, isString, type JsonObject } from "../meta/json-shape.ts";
import { keyIfDefined, keysIf } from "../meta/optional-key.ts";
import { errorMessage } from "../meta/runtime-values.ts";
import type { ToolOverlay } from "../sandbox/linux-bwrap.ts";
import { hostScratch } from "../sandbox/policy.ts";
import { releaseRoot } from "../sandbox/sandbox-root.ts";

export type AgentTool = ToolRegistration;

export type AgentModels = (home: string, shutdown: AbortSignal, cwd?: string, role?: string) => Models;

export interface AgentSpec {
  readonly models: AgentModels;
  readonly home?: string;
  readonly cwd?: string;
  readonly id: string;
  readonly persistence?:
    | { readonly dir: string; readonly offset: number; readonly elapsed: () => number }
    | undefined;
  readonly cacheSessionId?: string | undefined;
  readonly model: Model<Api>;
  readonly effort: ThinkingLevel;
  readonly system: string;
  readonly opening: string;
  readonly tools: readonly AgentTool[];
  readonly env?: ExecutionEnv;
  readonly toolTree?: string | ToolOverlay | null | undefined;
  readonly toolCliStaging?: string | undefined;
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
    compact: ({ diagnostics }: AssistantMessage) => {
      for (const { type, details } of diagnostics ?? []) {
        if (type !== CLAUDE_COMPACTED) continue;
        // SAFETY: `details` comes from the Claude backend's own compaction diagnostic (numbers and `null`).
        append(log, traceKind(of, "compacted"), {
          ...named(),
          ...(details as JsonObject),
          usages: [],
          error: null,
        });
      }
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
          text: boundText(isString(row.text) ? row.text : "", TRACE_TEXT_BYTES).text,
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
  return { home, meter, stops, done, shutdown, sink, models, storage, agent };
}

export async function runAgent(spec: AgentSpec): Promise<AgentRun> {
  const session = sessionFor(spec);
  const { home, meter, stops, done, shutdown, sink } = session;
  try {
    if (!servedByAntigravity(spec.model.provider)) return await runDurable(spec, session);
    return await runAntigravitySeat({
      seat: spec,
      workDir: spec.cwd ?? home,
      shutdown,
      stops,
      meter,
      sink,
      options: antigravityOptionsOf(session.models()),
    });
  } finally {
    done.abort();
    if (spec.home === undefined) await releaseRoot(home);
  }
}

async function runDurable(spec: AgentSpec, session: ReturnType<typeof sessionFor>): Promise<AgentRun> {
  const { meter, stops, done, shutdown, sink, agent } = session;
  const resumed = (spec.persistence?.offset ?? 0) > 0;
  const halt = Promise.withResolvers<void>();
  let sendSteer: ((content: string) => Promise<void>) | undefined;
  const frame = sessionHooks(spec, halt.resolve, session, () => sendSteer);
  const { compactions } = frame;
  let harness: Harness | undefined;
  let usage: UsageState | null;
  const wakeOnStop = () => halt.resolve();
  shutdown.addEventListener("abort", wakeOnStop, { once: true });
  try {
    const registry = createRegistry<AgentTool>();
    registry.install(
      defineExtension({
        name: "seat",
        tools: spec.tools,
        sections: [section("seat", () => spec.system, { tag: false })],
        hooks: [...frame.hooks, hook(CompactionTask, { beforeCompact: frame.before }), compactions.hook],
      }),
    );
    harness = await Harness.open(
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
        onReport: ({ error }) => frame.fail(error),
      },
      BACKGROUND_CONTEXT,
    );
    harness.observeCommits({
      advance: (publication) => {
        compactions.committed(publication);
        frame.committed(publication);
      },
      end: () => undefined,
    });
    const open = harness;
    spec.spending?.(async () => {
      const current = resumed ? null : await claudeSpendNow(spec.id);
      return meter.spent(spec.turns, current ?? durableSpend(await open.usage(BACKGROUND_CONTEXT)));
    });
    const conversation = await harness.root(BACKGROUND_CONTEXT, {
      agent,
      init: async (tx, id) => {
        if (resumed) throw new Error("The recorded conversation is missing.");
        (await tx.doc(ProviderDoc, id)).sessionId = servedByClaude(spec.model.provider)
          ? spec.id
          : (spec.cacheSessionId ?? spec.id);
      },
    });
    if (resumed) await conversation.configure(agent, BACKGROUND_CONTEXT);
    sendSteer = async (content) => {
      try {
        await conversation.submit({ ...STEER, content }, BACKGROUND_CONTEXT);
      } catch {
        return sink?.steer(content, true);
      }
      sink?.steer(content, false);
    };
    spec.steer?.(sendSteer);
    const opening = keysIf(spec.persistence?.offset === 0, () => ({ requestId: "opening" }));
    let request: SubmissionDraft = { type: "input", content: spec.opening, whenBusy: "steer", ...opening };
    while (!shutdown.aborted && !(spec.persistence !== undefined && spec.over?.() === true)) {
      const input = await conversation.submit(request, BACKGROUND_CONTEXT);
      await Promise.race([conversation.waitForIdle(BACKGROUND_CONTEXT), halt.promise]);
      const status = await input.status(BACKGROUND_CONTEXT);
      if (status.status !== "unanswered") break;
      const last = frame.retrying ?? spec.turns.at(-1);
      if (request.requestId === "opening" && last === undefined && frame.thrown === null) {
        request = { type: "continue" };
        continue;
      }
      if (status.reason !== "model_error") break;
      const reason = last?.errorMessage ?? asString(status.detail) ?? "the model run failed";
      if (shutdown.aborted || frame.thrown !== null || (await spec.waitForProvider?.(reason)) !== true) {
        if (last?.stopReason !== "error") frame.fail(new Error(reason));
        break;
      }
      request = { type: "continue" };
    }
    await conversation.abort(BACKGROUND_CONTEXT);
  } catch (error) {
    frame.fail(error);
  } finally {
    done.abort();
    usage = (await harness?.usage(BACKGROUND_CONTEXT).catch(() => null)) ?? null;
    await harness?.close(BACKGROUND_CONTEXT).catch(frame.fail);
    frame.flushRetried();
    shutdown.removeEventListener("abort", wakeOnStop);
  }
  const ledger = await claudeLedger(spec.id);
  const total = usage === null ? null : durableSpend(usage);
  const cut = stops.some((stop) => stop.aborted);
  const last = spec.turns.at(-1);
  return {
    cut,
    thrown: frame.thrown,
    crash: cut
      ? null
      : (frame.thrown ??
        (last?.stopReason === "error" ? (last.errorMessage ?? "the provider failed the turn") : null)),
    spent: meter.spent(spec.turns, resumed ? (total ?? ledger) : (ledger ?? total)),
  };
}

async function fence(context: Context, halt: () => void): Promise<never> {
  halt();
  const signal = context.abortSignal;
  if (signal === undefined) throw new Error("durable supplied no invocation signal");
  await new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
  throw new Error("the session round ended");
}

function sessionHooks(
  spec: AgentSpec,
  halt: () => void,
  { meter, shutdown, sink }: ReturnType<typeof sessionFor>,
  steer: () => ((content: string) => Promise<void>) | undefined,
) {
  const tools = toolHooks(spec, sink);
  const retry = retryPolicy(spec.model.provider);
  const retried: string[] = [];
  let lastRetried: AssistantMessage | null = null;
  let thrown: string | null = null;
  const frame = {
    get retrying() {
      return lastRetried;
    },
    get thrown(): string | null {
      return thrown;
    },
    fail: (error: unknown) => {
      thrown ??= errorMessage(error);
      halt();
    },
  };
  const over = () => spec.over?.() === true || (spec.most !== undefined && spec.turns.length >= spec.most);
  const before = async (
    _event: { readonly messages: readonly Message[] },
    _api: HookApi,
    context: Context,
  ): Promise<undefined> => {
    try {
      if (over()) return await fence(context, halt);
      await spec.before?.();
      return undefined;
    } catch (error) {
      if (context.abortSignal?.aborted === true) throw error;
      frame.fail(error);
      return await fence(context, halt);
    }
  };
  const compactions = compactionTrace(({ spent, ...event }) => {
    spec.onCompact?.();
    if (spec.trace === undefined) return;
    append(spec.trace.log, traceKind(spec.trace.of, "compacted"), {
      [sessionIdField(spec.trace.of)]: spec.trace.as?.() ?? spec.id,
      ...event,
      usages: meter.rows(spent),
    });
  });
  return Object.assign(frame, {
    compactions,
    before,
    committed: tools.committed,
    flushRetried: () => {
      if (lastRetried === null || retried.length === 0) return;
      lastRetried.usage.cost = { ...lastRetried.usage.cost, total: meter.turn(lastRetried) };
      spec.turns.push(lastRetried);
      sink?.turn(lastRetried, retried);
      lastRetried = null;
      retried.length = 0;
    },
    hooks: [
      hook(GenerationTask, {
        beforeRequest: before,
        afterResponse: async (message, api, context) => {
          try {
            if (message.diagnostics?.some(({ type }) => type === CLAUDE_COMPACTED) === true) {
              sink?.compact(message);
              spec.onCompact?.();
            }
            const attempt =
              (await api.snapshot(LiveDoc, api.conversationId, context))?.generation?.attempt ?? 1;
            if (
              message.stopReason === "error" &&
              !isContextOverflow(message) &&
              ((isRetryableAssistantError(message) && retry.enabled && attempt <= retry.maxRetries) ||
                (spec.waitForProvider !== undefined &&
                  waitableProviderReason(message.errorMessage ?? "", new Date())))
            ) {
              lastRetried = message;
              retried.push(message.errorMessage ?? "provider failure");
              return;
            }
            message.usage.cost = { ...message.usage.cost, total: meter.turn(message) };
            tools.reset();
            spec.turns.push(message);
            sink?.turn(message, retried);
            lastRetried = null;
            retried.length = 0;
            spec.onTurn?.(message);
            if (message.stopReason === "error" && over()) await fence(context, halt);
          } catch (error) {
            if (context.abortSignal?.aborted === true) throw error;
            frame.fail(error);
            await fence(context, halt);
          }
        },
        afterTools: async (_assistant, _results, _api, context) => {
          try {
            const wake = await spec.afterTools?.();
            if (wake !== undefined && wake !== null && !shutdown.aborted) {
              await steer()?.(wake);
            }
            if (over()) await fence(context, halt);
          } catch (error) {
            if (context.abortSignal?.aborted === true) throw error;
            frame.fail(error);
            await fence(context, halt);
          }
        },
        onYield: async (_message, _api, context) => {
          if (over()) return;
          try {
            const nextPrompt = await spec.next?.();
            return nextPrompt === undefined || nextPrompt === null
              ? undefined
              : { kind: "continue", continue: nextPrompt };
          } catch (error) {
            frame.fail(error);
            await fence(context, halt);
          }
        },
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

export function sessionClock(began: number, seconds: number) {
  const deadline = new AbortController();
  let aside = 0;
  let since = 0;
  let depth = 0;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hostMilliseconds = () => aside + (depth === 0 ? 0 : performance.now() - since);
  const ownSeconds = () => (performance.now() - began - hostMilliseconds()) / 1000;
  const arm = () => {
    clearTimeout(timer);
    if (closed || deadline.signal.aborted) return;
    timer = setTimeout(
      () => deadline.abort(new Cancellation("session-wall")),
      Math.max(0, (seconds - ownSeconds()) * 1000),
    );
  };
  arm();
  return {
    began,
    signal: deadline.signal,
    seconds: ownSeconds,
    within: async <T>(action: () => Promise<T>): Promise<T> => {
      if (depth === 0) {
        if (ownSeconds() >= seconds) deadline.abort(new Cancellation("session-wall"));
        clearTimeout(timer);
        since = performance.now();
      }
      depth += 1;
      try {
        return await action();
      } finally {
        depth -= 1;
        if (depth === 0) {
          aside += performance.now() - since;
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
