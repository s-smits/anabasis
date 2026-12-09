import {
  type Api,
  type AssistantMessageEventStream,
  type CredentialStore,
  createModels,
  createProvider,
  envApiKeyAuth,
  lazyStream,
  type Model,
  ModelsError,
  type MutableModels,
  type Provider,
  type StreamOptions,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  CompactionTask,
  type CommitPublication,
  type CompactionPolicy,
  type ConversationRetryPolicy,
  hook,
  type TaskId,
  UsageDoc,
  type UsageState,
} from "@earendil-works/pi-durable";
import { durableSpend, type Ledger, minus } from "../../kernel/meter.ts";
import { capturedJsonParse } from "../../meta/json-runtime.ts";
import { asRecord, isNumber, isString, type JsonObject } from "../../meta/json-shape.ts";
import { runtimeProcess } from "../../meta/process.ts";
import { hasText } from "../../meta/text.ts";
import {
  CLAUDE_API_PROVIDER,
  type ClaudeOptions,
  claudeCompactionMode,
  claudeProvider,
  resetOf,
  servedByClaude,
  SWEEP_COMPACT_WINDOW,
} from "./claude.ts";
import { codexCredential, hasCodexAuth } from "./codex-auth.ts";

export const CODEX = "openai-codex";
const LOCAL = "local";
const DEFAULT_LOCAL_MODEL = "inkling-2-mini";
const LOCAL_CONTEXT_WINDOW = 131_072;
const LOCAL_MAX_TOKENS = 8192;
const OPENROUTER_MAX_TOKENS = 65_536;

const DEEPSEEK_FLASH = {
  cost: { input: 0.098, output: 0.294, cacheRead: 0.00294, cacheWrite: 0 },
  maxTokens: 131_072,
};

const ENDPOINTS: readonly {
  readonly id: string;
  readonly baseUrl: string;
  readonly key: string;
  readonly models: readonly Pick<
    Model<"openai-completions">,
    "id" | "cost" | "contextWindow" | "maxTokens"
  >[];
}[] = [
  {
    id: "deepinfra",
    baseUrl: "https://api.deepinfra.com/v1/openai",
    key: "DEEPINFRA_KEY",
    models: [{ id: "deepseek-ai/DeepSeek-V4.1-Flash-1017", ...DEEPSEEK_FLASH, contextWindow: 1_048_576 }],
  },
];

export interface BackendOptions {
  readonly claude: ClaudeOptions;
}

const codexLogin: CredentialStore = {
  read: async (providerId) => (providerId === CODEX && hasCodexAuth() ? codexCredential() : undefined),
  list: async () => (hasCodexAuth() ? [{ providerId: CODEX, type: "oauth" }] : []),
  modify: async (providerId) => {
    throw new ModelsError(
      "auth",
      `${providerId}: this store only reads the Codex CLI's login; run \`codex\` to renew it`,
    );
  },
  delete: async (providerId) => {
    throw new ModelsError(
      "auth",
      `${providerId}: this store only reads the Codex CLI's login; run \`codex logout\` to end it`,
    );
  },
};

export function backends(options: BackendOptions): MutableModels {
  const models = createModels({ credentials: codexLogin });
  const codex: Provider = openaiCodexProvider();
  models.setProvider({
    ...codex,
    stream: (model, context, request) =>
      codexStream(model, (hooks) => codex.stream<Api>(model, context, { ...request, ...hooks }), request),
    streamSimple: (model, context, request) =>
      codexStream(model, (hooks) => codex.streamSimple(model, context, { ...request, ...hooks }), request),
  });
  models.setProvider(openrouter());
  for (const each of ENDPOINTS) models.setProvider(endpoint(each));
  const local = localProvider();
  if (local !== undefined) models.setProvider(local);
  models.setProvider(claudeProvider(options.claude));
  models.setProvider(claudeProvider(options.claude, CLAUDE_API_PROVIDER));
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
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  const secondary = Number(lower["x-codex-secondary-used-percent"]) >= 100;
  const atKeys = secondary
    ? ["x-codex-secondary-reset-at", "x-codex-primary-reset-at"]
    : ["x-codex-primary-reset-at", "x-codex-secondary-reset-at"];
  for (const key of atKeys) {
    const value = Number(lower[key]);
    if (Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  const afterKeys = secondary
    ? ["x-codex-secondary-reset-after-seconds", "x-codex-primary-reset-after-seconds", "retry-after"]
    : ["x-codex-primary-reset-after-seconds", "x-codex-secondary-reset-after-seconds", "retry-after"];
  for (const key of afterKeys) {
    const value = Number(lower[key]);
    if (Number.isFinite(value) && value > 0) return Math.ceil(Date.now() / 1000 + value);
  }
  return undefined;
}

function codexStream(
  model: Model<Api>,
  start: (hooks: Pick<StreamOptions, "onProviderStreamEvent" | "onResponse">) => AssistantMessageEventStream,
  request: StreamOptions | undefined,
): AssistantMessageEventStream {
  return lazyStream(model, async () => {
    let responseModel: string | undefined;
    let resetsAt: number | undefined;
    const stream = start({
      onResponse: async (response, asked) => {
        resetsAt = response.status === 429 ? (codexResponseResetAt(response.headers) ?? resetsAt) : undefined;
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
        for await (const event of stream) {
          const turn =
            event.type === "done" ? event.message : event.type === "error" ? event.error : undefined;
          if (turn !== undefined && responseModel !== undefined) turn.responseModel = responseModel;
          if (
            event.type === "error" &&
            resetsAt !== undefined &&
            turn?.errorMessage !== undefined &&
            resetOf(turn.errorMessage, new Date()) === null
          ) {
            turn.errorMessage = `${turn.errorMessage} (limit reached|${String(resetsAt)})`;
          }
          yield event;
        }
      },
    };
  });
}

export function retryPolicy(provider: string): ConversationRetryPolicy {
  const enabled =
    provider === CODEX ||
    provider === "openrouter" ||
    provider === LOCAL ||
    ENDPOINTS.some(({ id }) => id === provider);
  return { enabled, maxRetries: 3, baseDelayMs: 2000 };
}

function localProvider(): Provider<"openai-completions"> | undefined {
  const raw = (runtimeProcess.env.ANA_LOCAL ?? "").trim();
  if (raw === "") return undefined;
  let parsed: unknown;
  try {
    parsed = capturedJsonParse(raw);
  } catch {
    return undefined;
  }
  const entry = asRecord(parsed);
  if (entry === null || !isString(entry.url) || !/^https?:\/\/\S+$/u.test(entry.url)) return undefined;
  const baseUrl = `${entry.url.replace(/\/+$/u, "")}/v1`;
  const id = isString(entry.model) && hasText(entry.model) ? entry.model.trim() : DEFAULT_LOCAL_MODEL;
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
        api: "openai-completions" as const,
        provider: LOCAL,
        baseUrl,
        input: ["text" as const],
        reasoning: true,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: LOCAL_CONTEXT_WINDOW,
        maxTokens: LOCAL_MAX_TOKENS,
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
    return (base.maxTokens ?? 0) > OPENROUTER_MAX_TOKENS
      ? { ...base, maxTokens: OPENROUTER_MAX_TOKENS }
      : base;
  };
  return {
    ...router,
    getModels: () => router.getModels().map(cap),
    getAllModels: () => (router.getAllModels?.() ?? router.getModels()).map(cap),
  };
}

export function compactionPolicy(model: Pick<Model<Api>, "provider" | "contextWindow">): CompactionPolicy {
  return {
    enabled: !servedByClaude(model.provider),
    reserveTokens: 16_384 + Math.max(0, model.contextWindow - SWEEP_COMPACT_WINDOW),
    keepRecentTokens: 20_000,
    backgroundTokens: 0,
  };
}

function durableCompactionMode(model: Pick<Model<Api>, "provider" | "contextWindow">): string {
  const policy = compactionPolicy(model);
  return `durable window=${String(Math.min(model.contextWindow, SWEEP_COMPACT_WINDOW))} reserve=16384 keep=${String(policy.keepRecentTokens)} summaryReserve=${String(policy.reserveTokens)} background=off`;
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
  return servedByClaude(model.provider)
    ? claudeCompactionMode(options.claude.compaction, model.id)
    : durableCompactionMode(model);
}
