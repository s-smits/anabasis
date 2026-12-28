import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { Type } from "typebox";
import {
  antigravityAuthStatus,
  antigravityVendor,
  CODEX_AUTH_ENV,
  codexAuthStatus,
  codexCredential,
} from "../src/agent/backends/antigravity-auth.ts";
import { claudeExecutable } from "../src/agent/backends/claude.ts";
import { nonRetryableProvider, resetOf, waitableProviderReason } from "../src/kernel/solve.ts";
import {
  type BackendOptions,
  backends,
  CODEX_STREAM_TIMEOUT_MS,
  compactionMode,
  compactionPolicy,
  retryPolicy,
} from "../src/agent/backends/models.ts";
import { runAgent } from "../src/agent/session.ts";
import { read } from "../src/kernel/log.ts";
import { traceOf } from "../src/kernel/trace.ts";
import { asArray, asRecord, type JsonObject, type JsonValue, keyIfDefined } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { errorMessage } from "../src/meta/process.ts";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { join } from "../src/meta/path.ts";
import { text, tool } from "../src/tools/answer.ts";

const home = mkdtempSync(join(tmpdir(), "ana-backends-"));
const previous = Bun.env.CODEX_HOME;
const options: BackendOptions = {
  claude: { executable: claudeExecutable(), compaction: "off", home: tmpdir() },
};

const makeAuth = (seconds: number, account: string) => {
  const claims = {
    exp: Math.floor(Date.now() / 1000) + seconds,
    "https://api.openai.com/auth": { chatgpt_account_id: account },
  };
  const access = ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "sig"].join(".");
  return { access, raw: JSON.stringify({ tokens: { access_token: access, refresh_token: "r" } }) };
};

beforeAll(() => {
  Bun.env.CODEX_HOME = home;
});

beforeEach(() => {
  writeFileSync(join(home, "auth.json"), makeAuth(3600, "test-login").raw);
});

afterAll(() => {
  if (previous === undefined) delete Bun.env.CODEX_HOME;
  else Bun.env.CODEX_HOME = previous;
  rmSync(home, { recursive: true, force: true });
});

describe("the three backends", () => {
  const catalog = backends(options);
  it("serve Codex, OpenRouter and Claude Code from pi's catalogs", () => {
    expect(catalog.getModel("openai-codex", "gpt-6.1-sol")?.api).toBe("openai-codex-responses");
    expect(catalog.getAllModels("openrouter").length).toBeGreaterThan(catalog.getModels("openrouter").length);
    expect(catalog.getModel("openai-codex", "gpt-6.1-terra")).toMatchObject({
      contextWindow: 500_000,
      maxTokens: 128_000,
      cost: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
    });
    expect(catalog.getModel("openrouter", "anthropic/claude-opus-5")).toBeDefined();
    expect(catalog.getModel("claude", "claude-opus-5")?.api).toBe("claude-agent-sdk");
    const [login_, key] = ["claude", "claude-api"].map((id) => catalog.getModel(id, "claude-sonnet-5-5"));
    expect(key).toMatchObject({ provider: "claude-api", api: "claude-agent-sdk", cost: login_?.cost });
    if (login_ === undefined || key === undefined) throw new Error("the catalog has no claude-sonnet-5-5");
    expect(compactionMode(key, options)).toBe(compactionMode(login_, options));
    const geminiApi = catalog.getModel("google", "gemini-4-neon");
    expect(geminiApi).toMatchObject({ provider: "google", cost: { input: 3, output: 15 } });
    const agyGemini = catalog.getModel("antigravity", "gemini-4-neon");
    const agyClaude = catalog.getModel("antigravity", "claude-opus-5-5");
    expect(agyGemini).toMatchObject({
      provider: "antigravity",
      api: "antigravity-cli",
      cost: geminiApi?.cost,
    });
    expect(agyClaude).toMatchObject({
      provider: "antigravity",
      api: "antigravity-cli",
      cost: catalog.getModel("claude", "claude-opus-5-5")?.cost,
    });
    if (agyGemini === undefined || agyClaude === undefined) throw new Error("antigravity models missing");
    expect([login_, agyGemini].map((model) => compactionMode(model, options))).toEqual([
      "off",
      "antigravity",
    ]);
    const windows = ["claude", "antigravity", "openrouter", "openrouter"].map((provider, at) => ({
      provider,
      contextWindow: at === 3 ? 400_000 : 45_000,
    }));
    expect(
      windows.map(compactionPolicy).map((each) => [each.enabled, each.reserveTokens, each.backgroundTokens]),
    ).toEqual([
      [false, 16_384, 0],
      [false, 16_384, 0],
      [true, 16_384, 0],
      [true, 116_384, 0],
    ]);
    expect(antigravityVendor(agyGemini.id)).toBe("google");
    expect(antigravityVendor(agyClaude.id)).toBe("anthropic");
    expect(antigravityVendor("other-model")).toBeNull();
    expect(antigravityAuthStatus("/nonexistent/agy-binary")).toBe("missing");
    expect(
      resetOf(
        "Quota limit reached, resets at 2026-12-17T15:04:53Z",
        new Date("2026-12-17T10:00:00Z"),
      )?.toISOString(),
    ).toBe("2026-12-17T15:04:53.000Z");
  });

  it("route a model pinned to one OpenRouter endpoint there alone, at that endpoint's price", () => {
    const dated = catalog.getModel("openrouter", "deepseek/deepseek-v4.1-flash-1017");
    expect(dated?.compat).toMatchObject({
      openRouterRouting: { only: ["deepinfra/fp8"], allow_fallbacks: false },
    });
    expect(dated?.cost).toMatchObject({ input: 0.098, output: 0.294, cacheRead: 0.00294 });
    expect(dated).toMatchObject({
      name: "DeepSeek: DeepSeek V4.1 Flash 1017",
      api: "openai-completions",
      baseUrl: "https://openrouter.ai/api/v1",
      reasoning: true,
      contextWindow: 1_048_576,
      maxTokens: 65_536,
    });
    expect(
      Math.max(...catalog.getModels("openrouter").map(({ maxTokens }) => maxTokens)),
    ).toBeLessThanOrEqual(65_536);
    const under = openrouterProvider()
      .getModels()
      .find(({ maxTokens }) => maxTokens < 65_536);
    if (under === undefined) throw new Error("the OpenRouter catalog has no model below 65,536 maxTokens");
    expect(catalog.getModel("openrouter", under.id)?.maxTokens).toBe(under.maxTokens);
    const chat = catalog.getModelsOfType("chat", "openrouter");
    expect(chat.map(({ id }) => id)).toContain("deepseek/deepseek-v4.1-flash-1017");
    expect(Math.max(...chat.map(({ maxTokens }) => maxTokens))).toBeLessThanOrEqual(65_536);
    const base = catalog.getModel("openrouter", "deepseek/deepseek-v4.1-flash");
    expect(base?.compat ?? {}).not.toHaveProperty("openRouterRouting");
    expect(catalog.getModel("openrouter", "deepseek/deepseek-v4.1-flash-0101")).toBeUndefined();
  });

  it("serve an OpenAI-compatible endpoint at its own /v1 base, on its own key, at its own price", () => {
    const served = catalog.getModel("deepinfra", "deepseek-ai/DeepSeek-V4.1-Flash-1017");
    expect(served).toMatchObject({
      provider: "deepinfra",
      api: "openai-completions",
      baseUrl: "https://api.deepinfra.com/v1/openai",
      reasoning: true,
      cost: { input: 0.098, output: 0.294, cacheRead: 0.00294 },
    });
    expect(served?.compat ?? {}).not.toHaveProperty("openRouterRouting");
    expect(catalog.getModel("deepinfra", "deepseek/deepseek-v4.1-flash-1017")).toBeUndefined();
  });

  it("reloads an unexpired Codex login inside the 5-minute refresh window without refreshing, and fails retryably once expired", async () => {
    const expiringSoon = makeAuth(60, "test-soon");
    writeFileSync(join(home, "auth.json"), expiringSoon.raw);
    const models = backends(options);
    const provider = models.getProvider("openai-codex");
    const oauth = provider?.auth.oauth;
    if (provider === undefined || oauth === undefined) {
      throw new Error("the Codex OAuth provider is missing");
    }
    let refreshes = 0;
    models.setProvider({
      ...provider,
      auth: {
        ...provider.auth,
        oauth: {
          ...oauth,
          refresh: async (credential) => {
            refreshes += 1;
            return { ...credential, expires: Date.now() + 3_600_000 };
          },
        },
      },
    });
    expect((await models.getAuth("openai-codex"))?.auth.apiKey).toBe(expiringSoon.access);
    expect(refreshes).toBe(0);
    expect(readFileSync(join(home, "auth.json"), "utf8")).toBe(expiringSoon.raw);

    const expired = makeAuth(-60, "test-expired");
    writeFileSync(join(home, "auth.json"), expired.raw);
    let failure: unknown;
    try {
      await models.getAuth("openai-codex");
    } catch (error) {
      failure = error;
    }
    const reason = errorMessage(failure);
    expect(reason).toContain("Codex CLI login expired");
    await expect(models.logout("openai-codex")).rejects.toThrow("codex logout");
    expect(nonRetryableProvider(reason)).toBe(false);
    expect(nonRetryableProvider("Provided authentication token is expired.")).toBe(true);
    expect(nonRetryableProvider("Your authentication token has expired. Please try refreshing it.")).toBe(
      true,
    );
    expect(refreshes).toBe(0);
    expect(readFileSync(join(home, "auth.json"), "utf8")).toBe(expired.raw);

    const renewed = makeAuth(3600, "test-renewed");
    writeFileSync(join(home, "auth.json"), renewed.raw);
    expect((await models.getAuth("openai-codex"))?.auth.apiKey).toBe(renewed.access);
    expect(refreshes).toBe(0);
  });

  it("records the model Codex serves from its terminal event, leaving an absent model and backend bill unknown", async () => {
    const claims = {
      exp: Math.floor(Date.now() / 1000) + 60 * 60,
      "https://api.openai.com/auth": { chatgpt_account_id: "test-account" },
    };
    const access = ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "sig"].join(".");
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({ tokens: { access_token: access, refresh_token: "r" } }),
    );
    let served: string | undefined = "gpt-served-snapshot";
    const fetch = Object.assign(
      async () => {
        const event = {
          type: "response.completed",
          response: {
            id: "resp-test",
            status: "completed",
            ...keyIfDefined("model", served),
            output: [],
            usage: {
              input_tokens: 10,
              input_tokens_details: { cached_tokens: 3 },
              output_tokens: 4,
              output_tokens_details: { reasoning_tokens: 2 },
              total_tokens: 14,
            },
          },
        };
        return new Response(`data: ${JSON.stringify(event)}\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    );
    const models = backends(options);
    expect((await models.getAuth("openai-codex"))?.auth.apiKey).toBe(access);
    const provider = models.getProvider("openai-codex");
    const model = models.getModel("openai-codex", "gpt-6.1-sol");
    if (provider === undefined || model === undefined) throw new Error("the Codex provider is missing");
    const observed: JsonValue[] = [];
    const full = await models
      .stream(
        model,
        { messages: [] },
        {
          transport: "sse",
          fetch,
          onProviderStreamEvent: (event) => {
            observed.push(asRecord(asRecord(event)?.response)?.model ?? null);
          },
        },
      )
      .result();
    expect(full).toMatchObject({ model: model.id, responseModel: served });
    expect(observed).toEqual([served]);
    models.setProvider({
      ...provider,
      streamSimple: (asked, context, request) =>
        provider.streamSimple(asked, context, { ...request, transport: "sse", fetch }),
    });
    const log = join(home, "codex.jsonl");
    for (const id of ["served", "absent"]) {
      const sat = await runAgent({
        models: () => models,
        id,
        model,
        effort: "medium",
        system: "A seat.",
        opening: "Begin.",
        tools: [],
        turns: [],
        stops: [],
        trace: { log, of: "solve" },
      });
      expect(sat.crash).toBeNull();
      const [turn] = traceOf(read(log), "solve", id).turns;
      expect(turn?.model).toBe(served ?? null);
      expect(turn?.usage).toMatchObject({ input: 7, output: 4, cacheRead: 3, cacheWrite: 0, reasoning: 2 });
      served = undefined;
    }

    const astra = models.getModel("openai-codex", "gpt-6.3-astra");
    if (astra === undefined) throw new Error("gpt-6.3-astra is missing");
    const billCases: readonly {
      readonly name: string;
      readonly response: JsonObject;
      readonly wantUsage: {
        readonly input: number;
        readonly output: number;
        readonly cacheRead: number;
        readonly cacheWrite: number;
      };
      readonly wantTotal: number;
    }[] = [
      {
        name: "automatic-30m-cache-write",
        response: {
          model: "gpt-6.3-astra",
          usage: {
            input_tokens: 10_000,
            input_tokens_details: { cached_tokens: 4000 },
            output_tokens: 1000,
            output_tokens_details: { reasoning_tokens: 400 },
            total_tokens: 11_000,
          },
        },
        wantUsage: { input: 0, output: 1000, cacheRead: 4000, cacheWrite: 6000 },
        wantTotal: 6000 * 10e-6 + 4000 * 0.4e-6 + 1000 * 40e-6,
      },
      {
        name: "wire-cache-write-zero-suppresses-promotion",
        response: {
          model: "gpt-6.3-astra",
          usage: {
            input_tokens: 10_000,
            input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 0 },
            output_tokens: 1000,
            total_tokens: 11_000,
          },
        },
        wantUsage: { input: 6000, output: 1000, cacheRead: 4000, cacheWrite: 0 },
        wantTotal: 6000 * 8e-6 + 4000 * 0.4e-6 + 1000 * 40e-6,
      },
      {
        name: "wire-cache-write-field-wins",
        response: {
          model: "gpt-6.3-astra",
          usage: {
            input_tokens: 10_000,
            input_tokens_details: { cached_tokens: 4000, cache_write_input_tokens: 5000 },
            output_tokens: 1000,
            total_tokens: 11_000,
          },
        },
        wantUsage: { input: 1000, output: 1000, cacheRead: 4000, cacheWrite: 5000 },
        wantTotal: 1000 * 8e-6 + 5000 * 10e-6 + 4000 * 0.4e-6 + 1000 * 40e-6,
      },
      {
        name: "long-context-above-272k",
        response: {
          model: "gpt-6.3-astra",
          usage: {
            input_tokens: 280_000,
            input_tokens_details: { cached_tokens: 270_000 },
            output_tokens: 2000,
            total_tokens: 282_000,
          },
        },
        wantUsage: { input: 0, output: 2000, cacheRead: 270_000, cacheWrite: 10_000 },
        wantTotal: 10_000 * 20e-6 + 270_000 * 0.8e-6 + 2000 * 60e-6,
      },
      {
        name: "fast-service-tier-2x",
        response: {
          model: "gpt-6.3-astra",
          service_tier: "fast",
          usage: {
            input_tokens: 10_000,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 1000,
            total_tokens: 11_000,
          },
        },
        wantUsage: { input: 0, output: 1000, cacheRead: 0, cacheWrite: 10_000 },
        wantTotal: 2 * (10_000 * 10e-6 + 1000 * 40e-6),
      },
      {
        name: "priority-no-double-multiply",
        response: {
          model: "gpt-6.3-astra",
          service_tier: "priority",
          usage: {
            input_tokens: 10_000,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 1000,
            total_tokens: 11_000,
          },
        },
        wantUsage: { input: 0, output: 1000, cacheRead: 0, cacheWrite: 10_000 },
        wantTotal: 2 * (10_000 * 10e-6 + 1000 * 40e-6),
      },
      {
        name: "flex-service-tier-half",
        response: {
          model: "gpt-6.3-astra",
          service_tier: "flex",
          usage: {
            input_tokens: 10_000,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 1000,
            total_tokens: 11_000,
          },
        },
        wantUsage: { input: 0, output: 1000, cacheRead: 0, cacheWrite: 10_000 },
        wantTotal: 0.5 * (10_000 * 10e-6 + 1000 * 40e-6),
      },
      {
        name: "drifted-fast-model-reprices-all-buckets",
        response: {
          model: "gpt-6.2-sol-2026-12-01",
          service_tier: "fast",
          usage: {
            input_tokens: 10_000,
            input_tokens_details: { cached_tokens: 4000 },
            output_tokens: 1000,
            total_tokens: 11_000,
          },
        },
        wantUsage: { input: 0, output: 1000, cacheRead: 4000, cacheWrite: 6000 },
        wantTotal: 2 * (6000 * 2.5e-6 + 4000 * 0.1e-6 + 1000 * 10e-6),
      },
    ];
    for (const tc of billCases) {
      const caseFetch = Object.assign(
        async () =>
          new Response(
            `data: ${JSON.stringify({
              type: "response.completed",
              response: { id: `resp-${tc.name}`, status: "completed", output: [], ...tc.response },
            })}\n\n`,
            { headers: { "Content-Type": "text/event-stream" } },
          ),
        { preconnect: globalThis.fetch.preconnect },
      );
      const caseModels = backends(options);
      const caseProvider = caseModels.getProvider("openai-codex");
      if (caseProvider === undefined) throw new Error("openai-codex missing");
      caseModels.setProvider({
        ...caseProvider,
        streamSimple: (asked, context, request) =>
          caseProvider.streamSimple(asked, context, { ...request, transport: "sse", fetch: caseFetch }),
      });
      const sat = await runAgent({
        models: () => caseModels,
        id: tc.name,
        model: astra,
        effort: "medium",
        system: "A seat.",
        opening: "Begin.",
        tools: [],
        turns: [],
        stops: [],
        trace: { log, of: "solve" },
      });
      expect(sat.crash).toBeNull();
      expect(sat.spent.billed).toBeCloseTo(tc.wantTotal, 8);
      const [recorded] = traceOf(read(log), "solve", tc.name).turns;
      expect(recorded?.usage).toMatchObject(tc.wantUsage);
      const cost = asRecord(asRecord(recorded?.usage)?.cost);
      const parts =
        Number(cost?.input) + Number(cost?.output) + Number(cost?.cacheRead) + Number(cost?.cacheWrite);
      expect(Number(cost?.total)).toBeCloseTo(tc.wantTotal, 8);
      expect(parts).toBeCloseTo(tc.wantTotal, 8);
    }

    const abortDuringRetry = new AbortController();
    let retryCalls = 0;
    const retryModels = backends(options);
    retryModels.setProvider({
      ...provider,
      streamSimple: (asked, context, request) => {
        retryCalls += 1;
        if (retryCalls === 1) setTimeout(() => abortDuringRetry.abort(), 120);
        expect(request?.sessionId).toBe("shared-cache-key");
        return provider.streamSimple(asked, context, {
          ...request,
          transport: "sse",
          timeoutMs: 20,
          fetch: Object.assign(
            async () =>
              new Response(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(
                      new TextEncoder().encode(
                        `data: ${JSON.stringify({ type: "response.created", response: { id: "resp-retry-abort" } })}\n\n`,
                      ),
                    );
                  },
                }),
                { headers: { "Content-Type": "text/event-stream" } },
              ),
            { preconnect: globalThis.fetch.preconnect },
          ),
        });
      },
    });
    const aborted = await runAgent({
      models: () => retryModels,
      id: "aborted-mid-retry",
      cacheSessionId: "shared-cache-key",
      model,
      effort: "medium",
      system: "A seat.",
      opening: "Begin.",
      tools: [],
      turns: [],
      stops: [abortDuringRetry.signal],
      trace: { log, of: "solve" },
    });
    expect(aborted.cut).toBe(true);
    const abortedTurns = read(log).filter(
      ({ kind, data }) => kind === "solve.turn" && data.solve === "aborted-mid-retry",
    );
    expect(abortedTurns).toHaveLength(1);
    expect(abortedTurns[0]?.data).toMatchObject({ turn: 1, stopReason: "error" });

    const claudeSeen: (string | undefined)[] = [];
    const claudeStub = backends(options);
    const claudeModel = claudeStub.getModels("claude")[0];
    const claudeBase = claudeStub.getProvider("claude");
    if (claudeBase === undefined || claudeModel === undefined) throw new Error("claude provider is missing");
    claudeStub.setProvider({
      ...claudeBase,
      auth: fauxProvider().provider.auth,
      streamSimple: (_asked, context, request) => {
        claudeSeen.push(request?.sessionId);
        return provider.streamSimple(model, context, { ...request, apiKey: access, transport: "sse", fetch });
      },
    });
    await runAgent({
      models: () => claudeStub,
      id: "pair:ab",
      cacheSessionId: "pair",
      model: claudeModel,
      effort: "medium",
      system: "A seat.",
      opening: "Begin.",
      tools: [],
      turns: [],
      stops: [],
    });
    expect(claudeSeen).toEqual(["pair:ab"]);
  });

  it("carries Codex reset times from stream error events and 429 headers onto errorMessage", async () => {
    const models = backends(options);
    const model = models.getModel("openai-codex", "gpt-6.2-sol");
    if (model === undefined) throw new Error("gpt-6.2-sol is missing");
    const resetUnix = 1_791_811_800;
    const expectedIso = new Date(resetUnix * 1000).toISOString();
    const at = (unix: number) => (msg: string) =>
      expect(resetOf(msg, new Date())?.getTime()).toBe(unix * 1000);
    const inSeconds = (seconds: number) => (msg: string) =>
      expect((resetOf(msg, new Date())?.getTime() ?? 0) - Date.now()).toBeWithin(
        (seconds - 10) * 1000,
        (seconds + 1) * 1000,
      );
    const windows = {
      "x-codex-primary-reset-at": String(resetUnix),
      "x-codex-secondary-reset-at": String(resetUnix + 60),
    };
    const cases: readonly {
      readonly make: () => Response;
      readonly check: (msg: string, served?: string) => void;
    }[] = [
      {
        make: () =>
          new Response(
            `data: ${JSON.stringify({
              type: "error",
              error: {
                type: "usage_limit_reached",
                message: "The usage limit has been reached",
                resets_at: resetUnix,
              },
            })}\n\n`,
            { headers: { "Content-Type": "text/event-stream" } },
          ),
        check: (msg) => {
          expect(msg).toContain("The usage limit has been reached");
          expect(resetOf(msg, new Date("2026-10-12T10:00:00Z"))?.toISOString()).toBe(expectedIso);
        },
      },
      {
        make: () =>
          new Response(
            `data: ${JSON.stringify({
              type: "response.failed",
              response: {
                model: "gpt-served",
                error: {
                  code: "usage_limit_reached",
                  message: "The usage limit has been reached",
                  resets_in_seconds: 5400,
                },
              },
            })}\n\n`,
            { headers: { "Content-Type": "text/event-stream" } },
          ),
        check: (msg, served) => {
          inSeconds(5400)(msg);
          expect(served).toBe("gpt-served");
        },
      },
      ...(
        [
          [{ "x-codex-primary-reset-after-seconds": "600", "retry-after": "900" }, inSeconds(600)],
          [
            {
              "x-codex-primary-used-percent": "12",
              "x-codex-primary-reset-after-seconds": "425000",
              "retry-after": "5",
            },
            inSeconds(5),
          ],
          [
            {
              "x-codex-primary-used-percent": "",
              "x-codex-primary-reset-after-seconds": "425000",
              "retry-after": "5",
            },
            inSeconds(425_000),
          ],
          [
            {
              "x-codex-secondary-used-percent": "99",
              "x-codex-primary-reset-after-seconds": "600",
              "retry-after": "5",
            },
            inSeconds(600),
          ],
          [{ "x-codex-primary-reset-at": "0", "retry-after": "900" }, inSeconds(900)],
          [{ "retry-after": "1" }, inSeconds(1)],
          [{ "x-codex-secondary-used-percent": "99", ...windows }, at(resetUnix)],
          [{ "x-codex-secondary-used-percent": "100", ...windows }, at(resetUnix + 60)],
          [{}, (msg: string) => expect(resetOf(msg, new Date())).toBeNull()],
        ] as const
      ).map(([headers, check]) => ({
        make: () => Response.json({ error: { message: "Too many requests" } }, { status: 429, headers }),
        check,
      })),
      {
        make: () =>
          Response.json(
            {
              error: {
                code: "usage_limit_reached",
                message: "The usage limit has been reached",
                plan_type: "plus",
              },
            },
            { status: 429, headers: { "x-codex-primary-reset-at": String(resetUnix) } },
          ),
        check: (msg) => {
          expect(resetOf(msg, new Date("2026-10-12T10:00:00Z"))?.toISOString()).toBe(expectedIso);
        },
      },
      {
        make: () =>
          Response.json(
            { error: { message: "Too many requests" } },
            { status: 429, headers: { "retry-after": new Date(Date.now() + 90_000).toUTCString() } },
          ),
        check: (msg) => {
          const parsed = resetOf(msg, new Date());
          expect(parsed).not.toBeNull();
          expect(waitableProviderReason(msg, new Date())).toBe(true);
          inSeconds(90)(msg);
        },
      },
      {
        make: () =>
          new Response(
            `data: ${JSON.stringify({
              type: "response.failed",
              response: { error: { message: "Too many requests (retry-after: 45)" } },
            })}\n\n`,
            { headers: { "Content-Type": "text/event-stream" } },
          ),
        check: (msg) => {
          const parsed = resetOf(msg, new Date());
          expect(parsed).not.toBeNull();
          expect(waitableProviderReason(msg, new Date())).toBe(true);
          inSeconds(45)(msg);
        },
      },
    ];
    for (const entry of cases) {
      const fetch: typeof globalThis.fetch = Object.assign(async () => entry.make(), {
        preconnect: globalThis.fetch.preconnect,
      });
      const result = await models.stream(model, { messages: [] }, { transport: "sse", fetch }).result();
      expect(result.stopReason).toBe("error");
      entry.check(result.errorMessage ?? "", result.responseModel);
    }
  });

  it("gives Codex its own web search, records each search and hands it back in its place, and leaves it out where search is off", async () => {
    const sse = (id: string, output: readonly JsonObject[]) =>
      [
        { type: "response.created", response: { id } },
        ...output.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
        { type: "response.completed", response: { id, status: "completed", output: [], usage: {} } },
      ]
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join("");
    const action = { type: "search", query: "Wilson interval coverage" };
    const [found, failed]: JsonObject[] = [
      { type: "web_search_call", id: "ws_1", status: "completed", action, encrypted_content: "sealed" },
      { type: "web_search_call", id: "ws_2", status: "incomplete" },
    ];
    if (found === undefined || failed === undefined) throw new Error("two searches");
    const saved = { type: "function_call", id: "fc_1", call_id: "call_1", name: "note", arguments: "{}" };
    const closed = { type: "message", id: "msg_1", role: "assistant", content: [] };
    const answers = [sse("resp-1", [found, failed, saved]), sse("resp-2", [closed])];
    const native = { type: "web_search", external_web_access: true };
    const log = join(home, "codex-search.jsonl");
    for (const [id, webSearch] of [
      ["on", undefined],
      ["off", false],
    ] as const) {
      const bodies: JsonObject[] = [];
      const fetch = Object.assign(
        async (...[, init]: Parameters<typeof globalThis.fetch>) => {
          const sent = new Uint8Array(await new Response(init?.body).arrayBuffer());
          bodies.push(asRecord(JSON.parse(new TextDecoder().decode(Bun.zstdDecompressSync(sent)))) ?? {});
          return new Response(answers[bodies.length - 1], {
            headers: { "Content-Type": "text/event-stream" },
          });
        },
        { preconnect: globalThis.fetch.preconnect },
      );
      const models = backends({ ...options, webSearch });
      const provider = models.getProvider("openai-codex");
      const model = models.getModel("openai-codex", "gpt-6.3-astra");
      if (provider === undefined || model === undefined) throw new Error("the Codex provider is missing");
      const asked: unknown[] = [];
      models.setProvider({
        ...provider,
        streamSimple: (wanted, context, request) =>
          provider.streamSimple(wanted, context, {
            ...request,
            transport: "sse",
            fetch,
            onPayload: (body) => {
              asked.push(body);
            },
          }),
      });
      const sat = await runAgent({
        models: () => models,
        id,
        model,
        effort: "medium",
        system: "A seat.",
        opening: "Begin.",
        tools: [
          tool({
            name: "note",
            description: "Save.",
            parameters: Type.Object({}),
            execute: async () => text("saved"),
          }),
        ],
        turns: [],
        stops: [],
        trace: { log, of: "solve" },
      });
      expect(sat.crash).toBeNull();
      expect([asked.length, bodies.length]).toEqual([2, 2]);
      for (const { include } of bodies)
        expect(asArray(include).includes("web_search_call.action.sources")).toBe(webSearch === undefined);
      for (const { tools } of bodies)
        expect(asArray(tools).filter((each) => asRecord(each)?.type === "web_search")).toEqual(
          webSearch === false ? [] : [native],
        );
      const kinds = asArray(bodies[1]?.input).map((item) => asRecord(item)?.type);
      const call = kinds.indexOf("function_call");
      expect(kinds.filter((kind) => kind === "web_search_call")).toHaveLength(webSearch === false ? 0 : 2);
      if (webSearch === undefined)
        expect(asArray(bodies[1]?.input).slice(call - 2, call)).toEqual([found, failed]);
    }
    const calls = traceOf(read(log), "solve", "on").calls.filter(({ tool: name }) => name === "web_search");
    expect(calls.map(({ callId, args, isError }) => [callId, args, isError])).toEqual([
      ["ws_1", action, false],
      ["ws_2", {}, true],
    ]);
  });

  it("applies default Codex stream timeout and aborts silent WebSocket hangs as retryable errors", async () => {
    expect(CODEX_STREAM_TIMEOUT_MS).toBe(360_000);
    const models = backends(options);
    const model = models.getModel("openai-codex", "gpt-6.2-sol");
    if (model === undefined) throw new Error("gpt-6.2-sol is missing");
    let sawSignal = false;
    const fetch: typeof globalThis.fetch = Object.assign(
      async (
        _input: Parameters<typeof globalThis.fetch>[0],
        init?: Parameters<typeof globalThis.fetch>[1],
      ) => {
        sawSignal = init?.signal !== undefined;
        return new Response(
          `data: ${JSON.stringify({
            type: "response.completed",
            response: { id: "resp-to", status: "completed", output: [], usage: {} },
          })}\n\n`,
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
      { preconnect: globalThis.fetch.preconnect },
    );
    const ok = await models.streamSimple(model, { messages: [] }, { transport: "sse", fetch }).result();
    expect(ok.stopReason).toBe("stop");
    expect(sawSignal).toBe(true);

    const hungSseFetch: typeof globalThis.fetch = Object.assign(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ type: "response.created", response: { id: "resp-sse-hang" } })}\n\n`,
                ),
              );
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
      { preconnect: globalThis.fetch.preconnect },
    );
    const hungSse = await models
      .streamSimple(model, { messages: [] }, { transport: "sse", fetch: hungSseFetch, timeoutMs: 80 })
      .result();
    expect(hungSse.stopReason).toBe("error");
    expect(hungSse.errorMessage).toContain("idle timeout");
    expect(isRetryableAssistantError(hungSse)).toBe(true);

    let endlessTimer: ReturnType<typeof setInterval> | undefined;
    const endlessSseFetch: typeof globalThis.fetch = Object.assign(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              const enc = new TextEncoder();
              const send = (payload: Record<string, unknown>) =>
                controller.enqueue(enc.encode(`data: ${JSON.stringify(payload)}\n\n`));
              send({ type: "response.created", response: { id: "resp-runaway" } });
              send({
                type: "response.output_item.added",
                output_index: 0,
                item: { type: "message", id: "msg-1", status: "in_progress", role: "assistant", content: [] },
              });
              send({
                type: "response.content_part.added",
                output_index: 0,
                content_index: 0,
                part: { type: "output_text", text: "", annotations: [] },
              });
              endlessTimer = setInterval(() => {
                try {
                  send({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "x" });
                } catch {
                  clearInterval(endlessTimer);
                }
              }, 20);
            },
            cancel() {
              clearInterval(endlessTimer);
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
      { preconnect: globalThis.fetch.preconnect },
    );
    try {
      const runaway = await models
        .streamSimple(model, { messages: [] }, { transport: "sse", fetch: endlessSseFetch, timeoutMs: 80 })
        .result();
      expect(runaway.stopReason).toBe("error");
      expect(runaway.errorMessage).toContain("total timeout");
      expect(isRetryableAssistantError(runaway)).toBe(true);
    } finally {
      clearInterval(endlessTimer);
    }

    const callerAbort = new AbortController();
    callerAbort.abort();
    const abortedByCaller = await models
      .streamSimple(
        model,
        { messages: [] },
        { transport: "sse", fetch: hungSseFetch, timeoutMs: 80, signal: callerAbort.signal },
      )
      .result();
    expect(abortedByCaller.stopReason).toBe("aborted");

    const abortedByRuntimeFetch: typeof globalThis.fetch = Object.assign(
      async () => {
        throw new DOMException("The operation was aborted.", "AbortError");
      },
      { preconnect: globalThis.fetch.preconnect },
    );
    const abortedMidStreamFetch: typeof globalThis.fetch = Object.assign(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new DOMException("The operation was aborted.", "AbortError"));
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
      { preconnect: globalThis.fetch.preconnect },
    );
    for (const badFetch of [abortedByRuntimeFetch, abortedMidStreamFetch]) {
      const runtimeAborted = await models
        .streamSimple(model, { messages: [] }, { transport: "sse", fetch: badFetch })
        .result();
      expect(runtimeAborted.stopReason).toBe("error");
      expect(isRetryableAssistantError(runtimeAborted)).toBe(true);
    }

    const midway = new AbortController();
    const abortedMidway = models
      .streamSimple(model, { messages: [] }, { transport: "sse", fetch: hungSseFetch, signal: midway.signal })
      .result();
    setTimeout(() => midway.abort(), 20);
    expect(await abortedMidway).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        return srv.upgrade(req) ? undefined : new Response("upgrade", { status: 426 });
      },
      websocket: {
        message(ws) {
          ws.send(JSON.stringify({ type: "response.created", response: { id: "resp-1" } }));
        },
      },
    });
    try {
      const hung = await models
        .streamSimple(
          { ...model, baseUrl: `http://127.0.0.1:${String(server.port)}/backend-api` },
          { messages: [] },
          { transport: "websocket", timeoutMs: 80 },
        )
        .result();
      expect(hung.stopReason).toBe("error");
      expect(hung.errorMessage).toContain("idle timeout");
      expect(isRetryableAssistantError(hung)).toBe(true);
    } finally {
      await server.stop(true);
    }
  });
});

it("lets durable retry Codex, Google, OpenRouter and the endpoints at the previous attempts and backoff, and leaves Claude and Antigravity alone", () => {
  for (const provider of ["openai-codex", "google", "openrouter", "deepinfra"]) {
    expect(retryPolicy(provider)).toEqual({ enabled: true, maxRetries: 3, baseDelayMs: 2000 });
  }
  for (const provider of ["claude", "claude-api", "antigravity", "faux"]) {
    expect(retryPolicy(provider).enabled).toBe(false);
  }
});

it("classifies Codex auth state without exposing tokens", () => {
  const fresh = join(tmpdir(), `ana-codex-status-${String(Date.now())}`);
  const prev = Bun.env.CODEX_HOME;
  try {
    Bun.env.CODEX_HOME = fresh;
    expect(codexAuthStatus(1000)).toBe("missing");
    const secret = "fake-refresh-secret-value";
    const jwt = (exp: number, accountId?: string) =>
      `h.${Buffer.from(
        JSON.stringify(
          accountId === undefined
            ? { exp }
            : { exp, "https://api.openai.com/auth": { chatgpt_account_id: accountId } },
        ),
      ).toString("base64url")}.s`;
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({ tokens: { access_token: jwt(1000), refresh_token: secret } }),
    );
    Bun.env.CODEX_HOME = home;
    for (const [now, expected] of [
      [100_000, "ready"],
      [699_999, "ready"],
      [700_000, "expired"],
      [1_100_000, "expired"],
    ] as const) {
      const state = codexAuthStatus(now);
      expect(state).toBe(expected);
      expect(state).not.toContain(secret);
    }
    writeFileSync(join(home, "auth.json"), "{not-json");
    expect(codexAuthStatus(100_000)).toBe("invalid");
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({ tokens: { access_token: jwt(2000, "acct-a"), refresh_token: "disk-refresh" } }),
    );
    Bun.env[CODEX_AUTH_ENV] = JSON.stringify({
      tokens: { access_token: jwt(1000, "acct-a"), refresh_token: "env-refresh" },
    });
    expect(codexCredential().refresh).toBe("disk-refresh");
    Bun.env[CODEX_AUTH_ENV] = JSON.stringify({
      tokens: { access_token: jwt(2000, "acct-a"), refresh_token: "env-refresh" },
    });
    expect(codexCredential().refresh).toBe("env-refresh");
    Bun.env[CODEX_AUTH_ENV] = JSON.stringify({
      tokens: { access_token: jwt(1000, "acct-b"), refresh_token: "env-refresh" },
    });
    expect(codexCredential().refresh).toBe("env-refresh");
    Bun.env[CODEX_AUTH_ENV] = JSON.stringify({
      tokens: { access_token: jwt(1000), refresh_token: "env-refresh" },
    });
    expect(codexCredential().refresh).toBe("env-refresh");
    Bun.env.CODEX_HOME = fresh;
    Bun.env[CODEX_AUTH_ENV] = JSON.stringify({ tokens: { access_token: jwt(1000), refresh_token: secret } });
    expect(codexAuthStatus(100_000)).toBe("ready");
    expect(codexCredential().refresh).toBe(secret);
    Bun.env[CODEX_AUTH_ENV] = JSON.stringify({ tokens: { access_token: jwt(1000) } });
    expect(() => codexCredential()).toThrow(`${CODEX_AUTH_ENV} holds no ChatGPT login`);
    Bun.env[CODEX_AUTH_ENV] = JSON.stringify({ tokens: { access_token: "h.e30.s", refresh_token: secret } });
    expect(() => codexCredential()).toThrow(`${CODEX_AUTH_ENV}: the access token carries no expiry`);
    Bun.env[CODEX_AUTH_ENV] = "{bad";
    expect(codexAuthStatus(100_000)).toBe("invalid");
  } finally {
    Reflect.deleteProperty(Bun.env, CODEX_AUTH_ENV);
    if (prev === undefined) delete Bun.env.CODEX_HOME;
    else Bun.env.CODEX_HOME = prev;
  }
});
