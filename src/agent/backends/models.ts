import { createModels, createProvider, envApiKeyAuth, lazyStream, ModelsError } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessageEventStream,
  CredentialStore,
  Model,
  MutableModels,
  Provider,
  StreamOptions,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import {
  type CommitPublication,
  type CompactionPolicy,
  CompactionTask,
  type ConversationRetryPolicy,
  hook,
  type TaskId,
  UsageDoc,
  type UsageState,
} from "@earendil-works/pi-durable";
import { durableSpend, type Ledger, minus } from "../../kernel/meter.ts";
import { resetOf } from "../../kernel/solve.ts";
import { capturedJsonParse } from "../../meta/json-runtime.ts";
import { asRecord, isNumber, isString, type JsonObject } from "../../meta/json-shape.ts";
import { runtimeProcess } from "../../meta/process.ts";
import { hasText } from "../../meta/text.ts";
import { ANTIGRAVITY_PROVIDER, servedByAntigravity } from "./antigravity-auth.ts";
import { type AntigravityOptions, antigravityProvider } from "./antigravity.ts";
import {
  CLAUDE_API_PROVIDER,
  claudeCompactionMode,
  type ClaudeOptions,
  claudeProvider,
  servedByClaude,
  SWEEP_COMPACT_WINDOW,
} from "./claude.ts";
import { codexCredential, hasCodexAuth } from "./codex-auth.ts";

export const CODEX = "openai-codex";
export const ANTIGRAVITY = ANTIGRAVITY_PROVIDER;
const LOCAL = "local";
const DEEPSEEK_FLASH = {
  cost: { input: 0.098, output: 0.294, cacheRead: 0.00294, cacheWrite: 0 },
  maxTokens: 131_072,
};
const ENDPOINTS = [
  {
    id: "deepinfra",
    baseUrl: "https://api.deepinfra.com/v1/openai",
    key: "DEEPINFRA_KEY",
    models: [{ id: "deepseek-ai/DeepSeek-V4.1-Flash-1017", ...DEEPSEEK_FLASH, contextWindow: 1_048_576 }],
  },
] as const;

export interface BackendOptions {
  readonly claude: ClaudeOptions;
  readonly antigravity?: AntigravityOptions | undefined;
}

const codexLogin: CredentialStore = {
  read: async (id) => (id === CODEX && hasCodexAuth() ? codexCredential() : undefined),
  list: async () => [],
  modify: async (id) => {
    if (id === CODEX && hasCodexAuth()) {
      const fresh = codexCredential();
      if (fresh.expires > Date.now()) return fresh;
      throw new ModelsError("oauth", `${id}: Codex CLI login expired; run \`codex\` to renew it`);
    }
    throw new ModelsError(
      "auth",
      `${id}: this store only reads the Codex CLI's login; run \`codex\` to renew it`,
    );
  },
  delete: async (id) => {
    throw new ModelsError(
      "auth",
      `${id}: this store only reads the Codex CLI's login; run \`codex logout\` to end it`,
    );
  },
};

export const CODEX_STREAM_TIMEOUT_MS = 360_000;

export function backends(options: BackendOptions): MutableModels {
  const models = createModels({ credentials: codexLogin });
  const codex: Provider = openaiCodexProvider();
  const timed = <T extends StreamOptions | undefined>(request: T) => ({
    ...request,
    timeoutMs: request?.timeoutMs ?? CODEX_STREAM_TIMEOUT_MS,
  });
  models.setProvider({
    ...codex,
    stream: (model, context, request) =>
      codexStream(
        model,
        (hooks) => codex.stream<Api>(model, context, { ...timed(request), ...hooks }),
        request,
      ),
    streamSimple: (model, context, request) =>
      codexStream(
        model,
        (hooks) => codex.streamSimple(model, context, { ...timed(request), ...hooks }),
        request,
      ),
  });
  models.setProvider(googleProvider());
  models.setProvider(openrouter());
  for (const each of ENDPOINTS) models.setProvider(endpoint(each));
  const local = localProvider();
  if (local !== undefined) models.setProvider(local);
  models.setProvider(claudeProvider(options.claude));
  models.setProvider(claudeProvider(options.claude, CLAUDE_API_PROVIDER));
  models.setProvider(antigravityProvider(options.antigravity));
  return models;
}

function codexEventResetAt(data: JsonObject | null): number | undefined {
  if (data === null) return undefined;
  for (const source of [data, asRecord(data.error), asRecord(asRecord(data.response)?.error)]) {
    if (source === null) continue;
    if (isNumber(source.resets_at) && source.resets_at > 0) return Math.floor(source.resets_at);
    if (isNumber(source.resets_in_seconds) && source.resets_in_seconds > 0) {
      return Math.ceil(Date.now() / 1000 + source.resets_in_seconds);
    }
  }
  return undefined;
}

function codexResponseResetAt(headers: Readonly<Record<string, string>>): number | undefined {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const [first, second] =
    Number(lower["x-codex-secondary-used-percent"]) >= 100
      ? ["secondary", "primary"]
      : ["primary", "secondary"];
  for (const key of [`x-codex-${first}-reset-at`, `x-codex-${second}-reset-at`]) {
    const v = Number(lower[key]);
    if (Number.isFinite(v) && v > 0) return Math.floor(v);
  }
  for (const key of [
    `x-codex-${first}-reset-after-seconds`,
    `x-codex-${second}-reset-after-seconds`,
    "retry-after",
  ]) {
    const v = Number(lower[key]);
    if (Number.isFinite(v) && v > 0) return Math.ceil(Date.now() / 1000 + v);
  }
  const parsedDate = Date.parse(lower["retry-after"]?.trim() ?? "");
  return Number.isFinite(parsedDate) && parsedDate > Date.now() ? Math.ceil(parsedDate / 1000) : undefined;
}

function normalizeCodexError<
  T extends {
    readonly reason: string;
    readonly error: { stopReason: string; errorMessage?: string; responseModel?: string };
  },
>(
  event: T,
  ctx: {
    readonly idleAborted: boolean;
    readonly callerAborted: boolean;
    readonly idleMessage: string;
    readonly responseModel: string | undefined;
    readonly resetsAt: number | undefined;
  },
): T {
  const msg = event.error.errorMessage ?? "";
  const runtimeAbort = /the operation was aborted|request was aborted/iu.test(msg);
  const abortedTimeout =
    (event.reason === "aborted" || event.error.stopReason === "aborted") &&
    /timed?\s*out|timeout|idle/iu.test(msg);
  const out =
    !ctx.callerAborted && (ctx.idleAborted || runtimeAbort || abortedTimeout)
      ? {
          ...event,
          reason: "error",
          error: {
            ...event.error,
            stopReason: "error",
            errorMessage: ctx.idleAborted
              ? ctx.idleMessage
              : runtimeAbort
                ? `stream was interrupted (${msg})`
                : msg || ctx.idleMessage,
          },
        }
      : event;
  if (ctx.responseModel !== undefined) out.error.responseModel = ctx.responseModel;
  const finalMsg = out.error.errorMessage;
  if (finalMsg !== undefined && resetOf(finalMsg, new Date()) === null) {
    const now = new Date();
    const hint =
      ctx.resetsAt ??
      (/\b(?:resets_(?:at|in_seconds)|retry-after)\b/iu.test(finalMsg)
        ? Math.ceil((resetOf(`limit ${finalMsg}`, now)?.getTime() ?? 0) / 1000)
        : 0);
    if (hint > 0) out.error.errorMessage = `${finalMsg} (limit reached|${String(hint)})`;
  }
  return out;
}

function codexStream(
  model: Model<Api>,
  start: (
    hooks: Pick<StreamOptions, "onProviderStreamEvent" | "onResponse" | "signal">,
  ) => AssistantMessageEventStream,
  request: StreamOptions | undefined,
): AssistantMessageEventStream {
  const timeoutMs = request?.timeoutMs ?? CODEX_STREAM_TIMEOUT_MS;
  const outerTimeoutMs =
    timeoutMs > 0 ? timeoutMs + Math.min(30_000, Math.max(10, Math.round(timeoutMs * 0.1))) : 0;
  return lazyStream(
    model,
    async () => {
      let responseModel: string | undefined;
      let resetsAt: number | undefined;
      const idle = new AbortController();
      const signal =
        request?.signal === undefined ? idle.signal : AbortSignal.any([request.signal, idle.signal]);
      const stream = start({
        signal,
        onResponse: async (response, asked) => {
          resetsAt =
            response.status === 429 ? (codexResponseResetAt(response.headers) ?? resetsAt) : undefined;
          await request?.onResponse?.(response, asked);
        },
        onProviderStreamEvent: async (event, asked) => {
          const data = asRecord(event);
          if (
            isString(data?.type) &&
            ["response.done", "response.completed", "response.incomplete", "response.failed"].includes(
              data.type,
            )
          ) {
            const served = asRecord(data.response)?.model;
            responseModel = isString(served) ? served : undefined;
          }
          resetsAt = codexEventResetAt(data) ?? resetsAt;
          await request?.onProviderStreamEvent?.(event, asked);
        },
      });
      return {
        async *[Symbol.asyncIterator]() {
          const iterator = stream[Symbol.asyncIterator]();
          const idleError = () => new Error(`Codex stream idle timeout after ${String(outerTimeoutMs)}ms`);
          try {
            for (;;) {
              let timer: ReturnType<typeof setTimeout> | undefined;
              const next =
                outerTimeoutMs > 0
                  ? await Promise.race([
                      iterator.next(),
                      new Promise<never>((_, reject) => {
                        timer = setTimeout(() => {
                          const err = idleError();
                          reject(err);
                          idle.abort(err);
                        }, outerTimeoutMs);
                      }),
                    ]).finally(() => clearTimeout(timer))
                  : await iterator.next();
              if (next.done === true) break;
              let event = next.value;
              if (event.type === "done") {
                if (responseModel !== undefined) event.message.responseModel = responseModel;
              } else if (event.type === "error") {
                event = normalizeCodexError(event, {
                  idleAborted: idle.signal.aborted,
                  callerAborted: request?.signal?.aborted === true,
                  idleMessage: idleError().message,
                  responseModel,
                  resetsAt,
                });
              }
              yield event;
            }
          } finally {
            if (!idle.signal.aborted) idle.abort();
            iterator.return?.().catch(() => undefined);
          }
        },
      };
    },
    undefined,
    request?.signal,
  );
}

export function retryPolicy(provider: string): ConversationRetryPolicy {
  return {
    enabled:
      [CODEX, "google", "openrouter", LOCAL].includes(provider) ||
      ENDPOINTS.some(({ id }) => id === provider),
    maxRetries: 3,
    baseDelayMs: 2000,
  };
}

function localProvider(): Provider<"openai-completions"> | undefined {
  const raw = (runtimeProcess.env.ANA_LOCAL ?? "").trim();
  if (raw === "") return undefined;
  let entry: JsonObject | null;
  try {
    entry = asRecord(capturedJsonParse(raw));
  } catch {
    return undefined;
  }
  if (entry === null || !isString(entry.url) || !/^https?:\/\/\S+$/u.test(entry.url)) return undefined;
  const baseUrl = `${entry.url.replace(/\/+$/u, "")}/v1`;
  const id = isString(entry.model) && hasText(entry.model) ? entry.model.trim() : "inkling-2-mini";
  return createProvider({
    id: LOCAL,
    baseUrl,
    auth: {
      apiKey: {
        name: "local cluster",
        resolve: () => Promise.resolve({ auth: { apiKey: LOCAL }, source: "ANA_LOCAL" }),
      },
    },
    models: [
      {
        id,
        name: id,
        api: "openai-completions",
        provider: LOCAL,
        baseUrl,
        input: ["text"],
        reasoning: true,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 131_072,
        maxTokens: 8192,
        compat: {
          supportsDeveloperRole: false,
          maxTokensField: "max_tokens",
          supportsReasoningEffort: true,
          supportsUsageInStreaming: true,
        },
      },
    ],
    api: openAICompletionsApi(),
  });
}

function endpoint({ id, baseUrl, key, models }: (typeof ENDPOINTS)[number]): Provider<"openai-completions"> {
  return createProvider({
    id,
    baseUrl,
    auth: { apiKey: envApiKeyAuth(`${id} API key`, [key]) },
    models: models.map((model) => ({
      ...model,
      name: model.id,
      api: "openai-completions" as const,
      provider: id,
      baseUrl,
      input: ["text" as const],
      reasoning: true,
    })),
    api: openAICompletionsApi(),
  });
}

export function openrouter(): Provider<"anthropic-messages" | "openai-completions"> {
  const router = openrouterProvider();
  const dated = router.getModels().find(({ id }) => id === "deepseek/deepseek-v4.1-flash-1017");
  const pinned = dated && {
    ...dated,
    ...DEEPSEEK_FLASH,
    compat: { ...dated.compat, openRouterRouting: { only: ["deepinfra/fp8"], allow_fallbacks: false } },
  };
  const cap = <M extends { readonly id: string; readonly maxTokens?: number }>(model: M) => {
    const base = model.id === pinned?.id ? pinned : model;
    return (base.maxTokens ?? 0) > 65_536 ? { ...base, maxTokens: 65_536 } : base;
  };
  return {
    ...router,
    getModels: () => router.getModels().map(cap),
    getAllModels: () => (router.getAllModels?.() ?? router.getModels()).map(cap),
  };
}

export function usesExternalWebSearch(provider: string): boolean {
  return !servedByClaude(provider) && !servedByAntigravity(provider);
}

export function compactionPolicy(model: Pick<Model<Api>, "provider" | "contextWindow">): CompactionPolicy {
  return {
    enabled: !servedByClaude(model.provider) && !servedByAntigravity(model.provider),
    reserveTokens: 16_384 + Math.max(0, model.contextWindow - SWEEP_COMPACT_WINDOW),
    keepRecentTokens: 20_000,
    backgroundTokens: 0,
  };
}

export function compactionTrace(
  record: (event: {
    readonly tokensBefore: number;
    readonly seconds: number;
    readonly spent: Ledger;
    readonly error: string | null;
  }) => void,
) {
  let totals: Ledger = {};
  const active = new Map<TaskId, { at: number; tokens: number; from: Ledger }>();
  return {
    hook: hook(CompactionTask, {
      beforeCompact: (event, api) => {
        active.set(api.taskId, {
          at: performance.now(),
          tokens: estimateContextTokens(event.messages).tokens,
          from: totals,
        });
      },
    }),
    committed: ({ changes }: CommitPublication) => {
      for (const change of changes) {
        if (
          change.type === "document" &&
          change.kind === "change" &&
          change.record.kind === UsageDoc.definition.kind
        ) {
          // SAFETY: `change.value` is a revision of `pi-durable`'s internal `UsageDoc` rather than model output.
          totals = durableSpend(change.value as UsageState).ledger;
        }
      }
      const task = changes.find(
        (change) => change.type === "task" && change.value.kind === CompactionTask.definition.name,
      );
      const pending = task?.type === "task" ? active.get(task.value.id) : undefined;
      if (task?.type !== "task" || task.value.state.status !== "terminal" || pending === undefined) return;
      active.delete(task.value.id);
      const { outcome } = task.value.state;
      record({
        tokensBefore: pending.tokens,
        seconds: (performance.now() - pending.at) / 1000,
        spent: minus(totals, pending.from),
        error: outcome.status === "completed" ? null : (outcome.error?.message ?? outcome.status),
      });
    },
  };
}

export function compactionMode(
  model: Pick<Model<Api>, "provider" | "id" | "contextWindow">,
  options: BackendOptions,
): string {
  if (servedByClaude(model.provider)) return claudeCompactionMode(options.claude.compaction, model.id);
  if (servedByAntigravity(model.provider)) return "antigravity";
  const policy = compactionPolicy(model);
  return `durable window=${String(Math.min(model.contextWindow, SWEEP_COMPACT_WINDOW))} reserve=16384 keep=${String(policy.keepRecentTokens)} summaryReserve=${String(policy.reserveTokens)} background=off`;
}
