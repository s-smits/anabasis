import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  createModels,
  createProvider,
  type CredentialStore,
  envApiKeyAuth,
  lazyStream,
  type Model,
  ModelsError,
  type MutableModels,
  type Provider,
  type StreamOptions,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { calculateCost } from "@earendil-works/pi-ai/models";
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
import {
  canonicalModelId,
  durableSpend,
  type Ledger,
  markServedCost,
  minus,
  priceKey,
  scaleCost,
} from "../../kernel/meter.ts";
import { resetOf } from "../../kernel/solve.ts";
import { capturedJsonParse } from "../../meta/json-runtime.ts";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  isString,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
  textOf,
} from "../../meta/json-shape.ts";
import { runtimeProcess } from "../../meta/process.ts";
import { raceTimed } from "../../meta/subprocess.ts";
import { hasText } from "../../meta/text.ts";
import { CODEX, codexCredential, hasCodexAuth, servedByAntigravity } from "./antigravity-auth.ts";
import { type AntigravityOptions, antigravityProvider } from "./antigravity.ts";
import { NATIVE_TOOL, pushDiagnostic } from "./common.ts";
import {
  CLAUDE_API_PROVIDER,
  claudeCompactionMode,
  type ClaudeOptions,
  claudeProvider,
  servedByClaude,
  SWEEP_COMPACT_WINDOW,
} from "./claude.ts";

export { CODEX };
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
  readonly claude: Omit<ClaudeOptions, "webSearch">;
  readonly antigravity?: Omit<AntigravityOptions, "webSearch"> | undefined;
  readonly webSearch?: false | undefined;
}

const readOnly = (command: string, purpose: string) => () =>
  Promise.reject(
    new ModelsError(
      "auth",
      `${CODEX}: this store only reads the Codex CLI's login; run \`${command}\` to ${purpose}`,
    ),
  );

const codexLogin: CredentialStore = {
  read: async (id) => (id === CODEX && hasCodexAuth() ? codexCredential() : undefined),
  list: readOnly("codex login status", "see it"),
  modify: async (id) => {
    const fresh = await codexLogin.read(id);
    if (fresh?.type === "oauth" && fresh.expires > Date.now()) return fresh;
    throw new ModelsError("oauth", `${id}: Codex CLI login expired; run \`codex\` to renew it`);
  },
  delete: readOnly("codex logout", "end it"),
};

export const CODEX_STREAM_TIMEOUT_MS = 360_000;
const CODEX_SEARCH = { type: "web_search", external_web_access: true };
const CODEX_SOURCES = "web_search_call.action.sources";

const searchesIn = (context: Context): JsonObject[] =>
  context.messages
    .flatMap((message) => (message.role === "assistant" ? (message.diagnostics ?? []) : []))
    .flatMap(({ type, details }) => {
      const search = type === NATIVE_TOOL ? asRecord(details) : null;
      return search === null ? [] : [search];
    });

const withCodexSearch =
  (context: Context, request: StreamOptions | undefined): StreamOptions["onPayload"] =>
  async (asked, model) => {
    const body = asRecord((await request?.onPayload?.(asked, model)) ?? asked);
    const made = Map.groupBy(searchesIn(context), ({ before }) => before);
    const input = asArray(body?.input).flatMap((item) => [
      ...(made.get(asRecord(item)?.id)?.flatMap((search) => search.item ?? []) ?? []),
      item,
    ]);
    const include = [...asArray(body?.include), CODEX_SOURCES];
    return { ...body, input, include, tools: [...asArray(body?.tools), CODEX_SEARCH] };
  };

function codexSearches() {
  let made: { readonly item: JsonObject; before: JsonValue }[] = [];
  return {
    reset: () => {
      made = [];
    },
    see: (event: JsonObject | null) => {
      const item = asRecord(event?.item);
      if (event?.type !== "response.output_item.done" || item === null) return;
      if (item.type === "web_search_call") made.push({ item, before: null });
      else for (const search of made) search.before ??= item.id ?? null;
    },
    keep: (message: AssistantMessage) => {
      for (const { item, before } of made)
        pushDiagnostic(message, NATIVE_TOOL, {
          toolCallId: textOf(item.id),
          tool: "web_search",
          args: asRecord(item.action) ?? {},
          isError: item.status !== "completed",
          before,
          item,
        });
    },
  };
}

export function backends(options: BackendOptions): MutableModels {
  const models = createModels({ credentials: codexLogin });
  const codex: Provider = openaiCodexProvider();
  const search = keyIfDefined("webSearch", options.webSearch);
  const timed = <T extends StreamOptions | undefined>(context: Context, request: T) => ({
    ...request,
    timeoutMs: request?.timeoutMs ?? CODEX_STREAM_TIMEOUT_MS,
    ...(options.webSearch === false ? {} : { onPayload: withCodexSearch(context, request) }),
  });
  const codexModels = codex.getModels();
  models.setProvider({
    ...codex,
    stream: (model, context, request) =>
      codexStream(
        model,
        codexModels,
        (hooks) => codex.stream<Api>(model, context, { ...timed(context, request), ...hooks }),
        request,
      ),
    streamSimple: (model, context, request) =>
      codexStream(
        model,
        codexModels,
        (hooks) => codex.streamSimple(model, context, { ...timed(context, request), ...hooks }),
        request,
      ),
  });
  models.setProvider(googleProvider());
  models.setProvider(openrouter());
  for (const { id, baseUrl, key, models: list } of ENDPOINTS)
    models.setProvider(openAiProvider(id, baseUrl, { apiKey: envApiKeyAuth(`${id} API key`, [key]) }, list));
  const local = localProvider();
  if (local !== undefined) models.setProvider(local);
  models.setProvider(claudeProvider({ ...options.claude, ...search }));
  models.setProvider(claudeProvider({ ...options.claude, ...search }, CLAUDE_API_PROVIDER));
  models.setProvider(antigravityProvider({ ...options.antigravity, ...search }));
  return models;
}

const positive = (values: readonly unknown[]): number | undefined =>
  values.map(Number).find((value) => value > 0);

function resetAt(at: readonly unknown[], secondsLeft: readonly unknown[]): number | undefined {
  const left = positive(secondsLeft);
  return positive(at) ?? (left === undefined ? undefined : Date.now() / 1000 + left);
}

function codexEventResetAt(data: JsonObject | null): number | undefined {
  const sources = [data, asRecord(data?.error), asRecord(asRecord(data?.response)?.error)];
  return resetAt(
    sources.map((source) => source?.resets_at),
    sources.map((source) => source?.resets_in_seconds),
  );
}

function codexResponseResetAt(headers: Readonly<Record<string, string>>): number | undefined {
  const given = new Headers(headers);
  const used = (name: string): number | null => {
    const raw = given.get(`x-codex-${name}-used-percent`);
    if (raw === null || raw.trim() === "") return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  };
  const hasReset = (name: string): boolean =>
    (given.get(`x-codex-${name}-reset-at`)?.trim() ?? "") !== "" ||
    (given.get(`x-codex-${name}-reset-after-seconds`)?.trim() ?? "") !== "";
  const [primary, secondary] = [used("primary"), used("secondary")];
  const retry = given.get("retry-after");
  const retrySeconds = [retry, (Date.parse(retry ?? "") - Date.now()) / 1000];
  const underCap = (value: number | null, reset: boolean) => (value === null ? !reset : value < 100);
  if (
    (primary !== null || secondary !== null) &&
    underCap(primary, hasReset("primary")) &&
    underCap(secondary, hasReset("secondary"))
  ) {
    const shortRetry = resetAt([], retrySeconds);
    if (shortRetry !== undefined) return shortRetry;
  }
  const windows = (secondary ?? 0) >= 100 ? ["secondary", "primary"] : ["primary", "secondary"];
  return resetAt(
    windows.map((one) => given.get(`x-codex-${one}-reset-at`)),
    [...windows.map((one) => given.get(`x-codex-${one}-reset-after-seconds`)), ...retrySeconds],
  );
}

function codexError(said: string, idle: string | null, reset: number | undefined): string {
  const message =
    idle ??
    (/the operation was aborted|request was aborted/iu.test(said)
      ? `stream was interrupted (${said})`
      : said);
  const now = new Date();
  const named = /\b(?:resets_(?:at|in_seconds)|retry-after)\b/iu.test(message)
    ? resetOf(`limit ${message}`, now)
    : null;
  const at = reset ?? (named === null ? undefined : named.getTime() / 1000);
  return at === undefined ? message : `${message} (limit reached|${String(Math.ceil(at))})`;
}

const CODEX_ENDINGS = new Set([
  "response.done",
  "response.completed",
  "response.incomplete",
  "response.failed",
]);
const CODEX_CACHE_MIN_TOKENS = 1024;

function codexWireCacheWrite(response: JsonObject | null): number | undefined {
  const usage = asRecord(response?.usage);
  const details = asRecord(usage?.input_tokens_details);
  for (const candidate of [
    details?.cache_write_tokens,
    details?.cache_write_input_tokens,
    usage?.cache_write_input_tokens,
  ]) {
    const count = asNumber(candidate);
    if (count !== null && Number.isFinite(count) && count >= 0) return count;
  }
  return undefined;
}

function codexServiceTierMultiplier(modelId: string, tier: string | undefined): number {
  switch (tier ?? "") {
    case "flex":
      return 0.5;
    case "priority":
    case "fast":
      return modelId === "gpt-5.5" ? 2.5 : 2;
    default:
      return 1;
  }
}

function resolveCodexServed(
  catalog: readonly Model<Api>[],
  requested: Model<Api>,
  responseModel: string | undefined,
): Model<Api> {
  if (responseModel === undefined) return requested;
  const canonical = canonicalModelId(responseModel);
  if (responseModel === requested.id || canonical === requested.id) return requested;
  return (
    catalog.find(({ id }) => id === responseModel) ?? catalog.find(({ id }) => id === canonical) ?? requested
  );
}

function billCodexMessage(
  message: AssistantMessage,
  requested: Model<Api>,
  catalog: readonly Model<Api>[],
  wire: { readonly cacheWrite: number | undefined; readonly serviceTier: string | undefined },
): void {
  const served = resolveCodexServed(catalog, requested, message.responseModel);
  const servedId = priceKey(served);
  const { usage } = message;
  const totalInput = usage.input + usage.cacheRead + usage.cacheWrite;
  if (usage.cacheWrite === 0 && usage.input > 0 && served.cost.cacheWrite > 0) {
    if (wire.cacheWrite !== undefined) {
      const moved = Math.min(wire.cacheWrite, usage.input);
      usage.cacheWrite = moved;
      usage.input -= moved;
    } else if (totalInput >= CODEX_CACHE_MIN_TOKENS) {
      usage.cacheWrite = usage.input;
      usage.input = 0;
    }
  }
  usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  if (usage.totalTokens === 0) {
    usage.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    markServedCost(servedId, usage);
    return;
  }
  calculateCost(served, usage);
  const multiplier = codexServiceTierMultiplier(served.id, wire.serviceTier);
  usage.cost = scaleCost(usage.cost, multiplier);
  markServedCost(servedId, usage);
}

function codexStream(
  model: Model<Api>,
  catalog: readonly Model<Api>[],
  start: (
    hooks: Pick<StreamOptions, "onProviderStreamEvent" | "onResponse" | "signal">,
  ) => AssistantMessageEventStream,
  request: StreamOptions | undefined,
): AssistantMessageEventStream {
  const timeoutMs = request?.timeoutMs ?? CODEX_STREAM_TIMEOUT_MS;
  const totalMs = timeoutMs * 2;
  return lazyStream(
    model,
    async () => {
      let responseModel: string | undefined;
      let serviceTier: string | undefined;
      let wireCacheWrite: number | undefined;
      let resetsAt: number | undefined;
      const searches = codexSearches();
      const resetTurnMetadata = () => {
        searches.reset();
        responseModel = undefined;
        serviceTier = undefined;
        wireCacheWrite = undefined;
      };
      const idle = new AbortController();
      const signal =
        request?.signal === undefined ? idle.signal : AbortSignal.any([request.signal, idle.signal]);
      const stream = start({
        signal,
        onResponse: async (response, asked) => {
          resetTurnMetadata();
          resetsAt =
            response.status === 429 ? (codexResponseResetAt(response.headers) ?? resetsAt) : undefined;
          await request?.onResponse?.(response, asked);
        },
        onProviderStreamEvent: async (event, asked) => {
          const data = asRecord(event);
          const type = textOf(data?.type);
          if (type === "response.created") resetTurnMetadata();
          searches.see(data);
          if (CODEX_ENDINGS.has(type)) {
            const response = asRecord(data?.response);
            responseModel = asString(response?.model) ?? undefined;
            serviceTier = asString(response?.service_tier) ?? undefined;
            wireCacheWrite = codexWireCacheWrite(response);
          }
          resetsAt = codexEventResetAt(data) ?? resetsAt;
          await request?.onProviderStreamEvent?.(event, asked);
        },
      });
      return {
        async *[Symbol.asyncIterator]() {
          const iterator = stream[Symbol.asyncIterator]();
          const deadlineAt = performance.now() + totalMs;
          const advance = () => {
            const leftMs = deadlineAt - performance.now();
            const expire = () => {
              const reason = new Error(
                leftMs <= timeoutMs
                  ? `Codex stream total timeout after ${String(totalMs)}ms`
                  : `Codex stream idle timeout after ${String(timeoutMs)}ms`,
              );
              idle.abort(reason);
              return reason;
            };
            if (leftMs <= 0) return Promise.reject(expire());
            return raceTimed(iterator.next(), {
              ms: Math.min(timeoutMs, leftMs),
              signal: null,
              onAbort: "",
              onTimeout: expire,
            });
          };
          try {
            for (let next = await advance(); next.done !== true; next = await advance()) {
              const event = next.value;
              const message =
                event.type === "done" ? event.message : event.type === "error" ? event.error : undefined;
              if (message !== undefined) {
                if (responseModel !== undefined) message.responseModel = responseModel;
                searches.keep(message);
                billCodexMessage(message, model, catalog, { cacheWrite: wireCacheWrite, serviceTier });
              }
              if (event.type !== "error" || request?.signal?.aborted === true) {
                yield event;
                continue;
              }
              const errorMessage = codexError(
                event.error.errorMessage ?? "",
                idle.signal.aborted && idle.signal.reason instanceof Error
                  ? idle.signal.reason.message
                  : null,
                resetsAt,
              );
              yield {
                ...event,
                reason: "error",
                error: { ...event.error, stopReason: "error", errorMessage },
              };
            }
          } finally {
            idle.abort();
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

function openAiProvider(
  id: string,
  baseUrl: string,
  auth: Provider<"openai-completions">["auth"],
  models: readonly Omit<
    Model<"openai-completions">,
    "name" | "api" | "provider" | "baseUrl" | "input" | "reasoning"
  >[],
): Provider<"openai-completions"> {
  return createProvider({
    id,
    baseUrl,
    auth,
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

function localProvider(): Provider<"openai-completions"> | undefined {
  let entry: JsonObject | null;
  try {
    entry = asRecord(capturedJsonParse(runtimeProcess.env.ANA_LOCAL ?? ""));
  } catch {
    return undefined;
  }
  if (entry === null || !isString(entry.url) || !/^https?:\/\/\S+$/u.test(entry.url)) return undefined;
  const baseUrl = `${entry.url.replace(/\/+$/u, "")}/v1`;
  const id = isString(entry.model) && hasText(entry.model) ? entry.model.trim() : "inkling-2-mini";
  return openAiProvider(
    LOCAL,
    baseUrl,
    {
      apiKey: {
        name: "local cluster",
        resolve: () => Promise.resolve({ auth: { apiKey: LOCAL }, source: "ANA_LOCAL" }),
      },
    },
    [
      {
        id,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 131_072,
        maxTokens: 8192,
        compat: { maxTokensField: "max_tokens" },
      },
    ],
  );
}

function openrouter(): Provider<"anthropic-messages" | "openai-completions"> {
  const router = openrouterProvider();
  const dated = router.getModels().find(({ id }) => id === "deepseek/deepseek-v4.1-flash-1017");
  const pinned = dated && {
    ...dated,
    ...DEEPSEEK_FLASH,
    compat: { ...dated.compat, openRouterRouting: { only: ["deepinfra/fp8"], allow_fallbacks: false } },
  };
  const cap = <M extends { readonly id: string; readonly maxTokens?: number }>(model: M) => {
    const base = model.id === pinned?.id ? pinned : model;
    return base.maxTokens === undefined ? base : { ...base, maxTokens: Math.min(base.maxTokens, 65_536) };
  };
  return {
    ...router,
    getModels: () => router.getModels().map(cap),
    getAllModels: () => (router.getAllModels?.() ?? router.getModels()).map(cap),
  };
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
    resume: (usage: UsageState) => {
      totals = durableSpend(usage).ledger;
    },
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
