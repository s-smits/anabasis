import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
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
import { read } from "../src/kernel/log.ts";
import { traceOf } from "../src/kernel/trace.ts";
import { asRecord, type JsonObject, type JsonValue, keyIfDefined } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { errorMessage } from "../src/meta/process.ts";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { join } from "../src/meta/path.ts";
import { withEnv } from "./helpers/env.ts";
import { runSeat } from "./helpers/seat-run.ts";

const home = mkdtempSync(join(tmpdir(), "ana-backends-"));
const previous = Bun.env.CODEX_HOME;
const options: BackendOptions = {
  claude: { executable: claudeExecutable(), compaction: "off", home: tmpdir() },
};

const jwt = (exp: number, account?: string) => {
  const claims = {
    exp,
    ...(account === undefined ? {} : { "https://api.openai.com/auth": { chatgpt_account_id: account } }),
  };
  return ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "sig"].join(".");
};
const tokens = (access: string, refresh?: string) =>
  JSON.stringify({ tokens: { access_token: access, ...keyIfDefined("refresh_token", refresh) } });
const lay = (raw: string) => {
  writeFileSync(join(home, "auth.json"), raw);
};
const login = (seconds: number, account: string) => {
  const access = jwt(Math.floor(Date.now() / 1000) + seconds, account);
  const raw = tokens(access, "r");
  lay(raw);
  return { access, raw };
};

const STREAMED = { headers: { "Content-Type": "text/event-stream" } };
const line = (event: JsonObject) => `data: ${JSON.stringify(event)}\n\n`;
const sse = (event: JsonObject) => new Response(line(event), STREAMED);
const streaming = (start: (controller: ReadableStreamDefaultController) => void) =>
  new Response(new ReadableStream({ start }), STREAMED);
const silent = () =>
  streaming((controller) => {
    controller.enqueue(
      new TextEncoder().encode(line({ type: "response.created", response: { id: "resp-silent" } })),
    );
  });
const aborted = () => new DOMException("The operation was aborted.", "AbortError");
const answering = (answer: (init?: RequestInit) => Response): typeof globalThis.fetch =>
  Object.assign(async (_input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => answer(init), {
    preconnect: globalThis.fetch.preconnect,
  });

function codex(id = "gpt-6.2-sol") {
  const models = backends(options);
  const provider = models.getProvider("openai-codex");
  const model = models.getModel("openai-codex", id);
  if (provider === undefined || model === undefined) throw new Error(`the Codex catalog has no ${id}`);
  return { models, provider, model };
}

beforeAll(() => {
  Bun.env.CODEX_HOME = home;
});

beforeEach(() => {
  login(3600, "test-login");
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
    const { models, provider } = codex();
    const { oauth } = provider.auth;
    if (oauth === undefined) throw new Error("the Codex OAuth provider is missing");
    let refreshes = 0;
    const refresh: typeof oauth.refresh = async (credential) => {
      refreshes += 1;
      return { ...credential, expires: Date.now() + 3_600_000 };
    };
    models.setProvider({ ...provider, auth: { ...provider.auth, oauth: { ...oauth, refresh } } });
    const key = async () => (await models.getAuth("openai-codex"))?.auth.apiKey;
    const kept = () => readFileSync(join(home, "auth.json"), "utf8");

    const expiringSoon = login(60, "test-soon");
    expect(await key()).toBe(expiringSoon.access);
    expect(kept()).toBe(expiringSoon.raw);

    const expired = login(-60, "test-expired");
    const reason = await key().then(String, errorMessage);
    expect(reason).toContain("Codex CLI login expired");
    await expect(models.logout("openai-codex")).rejects.toThrow("codex logout");
    for (const [said, final] of [
      [reason, false],
      ["Provided authentication token is expired.", true],
      ["Your authentication token has expired. Please try refreshing it.", true],
    ] as const)
      expect(nonRetryableProvider(said)).toBe(final);
    expect(kept()).toBe(expired.raw);

    const renewed = login(3600, "test-renewed");
    expect(await key()).toBe(renewed.access);
    expect(refreshes).toBe(0);
  });

  describe("a seat on Codex", () => {
    const completed = (model?: string) =>
      sse({
        type: "response.completed",
        response: {
          id: "resp-test",
          status: "completed",
          ...keyIfDefined("model", model),
          output: [],
          usage: {
            input_tokens: 10,
            input_tokens_details: { cached_tokens: 3 },
            output_tokens: 4,
            output_tokens_details: { reasoning_tokens: 2 },
            total_tokens: 14,
          },
        },
      });

    it("records the model Codex serves from its terminal event, and leaves an absent one unknown", async () => {
      const { models, provider, model } = codex("gpt-6.1-sol");
      const log = join(home, "codex.jsonl");
      const seen: JsonValue[] = [];
      const onProviderStreamEvent = (event: unknown) => {
        seen.push(asRecord(asRecord(event)?.response)?.model ?? null);
      };
      for (const [id, served] of [
        ["served", "gpt-served-snapshot"],
        ["absent", undefined],
      ] as const) {
        const over = { transport: "sse", fetch: answering(() => completed(served)) } as const;
        const full = await models
          .stream(model, { messages: [] }, { ...over, onProviderStreamEvent })
          .result();
        expect([full.model, full.responseModel, seen.splice(0)]).toEqual([
          model.id,
          served,
          [served ?? null],
        ]);
        models.setProvider({
          ...provider,
          streamSimple: (asked, context, request) =>
            provider.streamSimple(asked, context, { ...request, ...over }),
        });
        const sat = await runSeat({ models: () => models, id, model, trace: { log, of: "solve" } });
        expect(sat.crash).toBeNull();
        expect(traceOf(read(log), "solve", id).turns[0]).toMatchObject({
          model: served ?? null,
          usage: { input: 7, output: 4, cacheRead: 3, reasoning: 2 },
        });
      }
    });

    it("ends on a stop that comes between two tries, with the failed try in the log", async () => {
      const { models, provider, model } = codex("gpt-6.1-sol");
      const log = join(home, "retry.jsonl");
      const stop = new AbortController();
      const caches: (string | undefined)[] = [];
      models.setProvider({
        ...provider,
        streamSimple: (asked, context, request) => {
          if (caches.push(request?.sessionId) === 1) setTimeout(() => stop.abort(), 120);
          const over = { transport: "sse", timeoutMs: 20, fetch: answering(silent) } as const;
          return provider.streamSimple(asked, context, { ...request, ...over });
        },
      });
      const sat = await runSeat({
        models: () => models,
        id: "cut",
        cacheSessionId: "shared-cache-key",
        model,
        stops: [stop.signal],
        trace: { log, of: "solve" },
      });
      expect(sat.cut).toBe(true);
      expect(new Set(caches)).toEqual(new Set(["shared-cache-key"]));
      expect(read(log).flatMap(({ kind, data }) => (kind === "solve.turn" ? [data] : []))).toMatchObject([
        { solve: "cut", turn: 1, stopReason: "error" },
      ]);
    });

    it("gives Claude a session of its own where Codex shares a pair's cache", async () => {
      const { access } = login(3600, "test-login");
      const { models, provider, model } = codex("gpt-6.1-sol");
      const seen: (string | undefined)[] = [];
      const claude = models.getProvider("claude");
      const seat = models.getModels("claude")[0];
      if (claude === undefined || seat === undefined) throw new Error("the Claude provider is missing");
      models.setProvider({
        ...claude,
        auth: fauxProvider().provider.auth,
        streamSimple: (_asked, context, request) => {
          seen.push(request?.sessionId);
          const over = { apiKey: access, transport: "sse", fetch: answering(() => completed()) } as const;
          return provider.streamSimple(model, context, { ...request, ...over });
        },
      });
      await runSeat({ models: () => models, id: "pair:ab", cacheSessionId: "pair", model: seat });
      expect(seen).toEqual(["pair:ab"]);
    });
  });

  it("carries Codex reset times from stream error events and 429 headers onto errorMessage", async () => {
    const { models, model } = codex();
    const AT = 1_791_811_800;
    const LIMIT = { message: "The usage limit has been reached" };
    const BUSY = { message: "Too many requests" };
    const windows = { "x-codex-primary-reset-at": String(AT), "x-codex-secondary-reset-at": String(AT + 60) };
    const failed = (error: JsonObject, more: JsonObject = {}) =>
      sse({ type: "response.failed", response: { ...more, error } });
    const refused = (headers: Record<string, string>, error: JsonObject = BUSY) =>
      Response.json({ error }, { status: 429, headers });
    const inAWhile = new Date(Date.now() + 90_000).toUTCString();
    for (const [answer, reset, message, served] of [
      [
        () => sse({ type: "error", error: { ...LIMIT, type: "usage_limit_reached", resets_at: AT } }),
        { at: AT },
        LIMIT.message,
      ],
      [
        () =>
          failed({ ...LIMIT, code: "usage_limit_reached", resets_in_seconds: 5400 }, { model: "gpt-served" }),
        { within: 5400 },
        LIMIT.message,
        "gpt-served",
      ],
      [() => failed({ message: "Too many requests (retry-after: 45)" }), { within: 45 }],
      [
        () => refused({ "x-codex-primary-reset-after-seconds": "600", "retry-after": "900" }),
        { within: 600 },
      ],
      [() => refused({ "x-codex-primary-reset-at": "0", "retry-after": "900" }), { within: 900 }],
      [() => refused({ "retry-after": "1" }), { within: 1 }],
      [() => refused({ "retry-after": inAWhile }), { within: 90 }],
      [() => refused({ "x-codex-secondary-used-percent": "99", ...windows }), { at: AT }],
      [() => refused({ "x-codex-secondary-used-percent": "100", ...windows }), { at: AT + 60 }],
      [
        () =>
          refused(
            { "x-codex-primary-reset-at": String(AT) },
            { ...LIMIT, code: "usage_limit_reached", plan_type: "plus" },
          ),
        { at: AT },
      ],
      [() => refused({}), null],
    ] as const satisfies readonly (readonly [
      () => Response,
      { readonly at: number } | { readonly within: number } | null,
      message?: string,
      served?: string,
    ])[]) {
      const over = { transport: "sse", fetch: answering(answer) } as const;
      const result = await models.stream(model, { messages: [] }, over).result();
      const said = result.errorMessage ?? "";
      expect(result.stopReason).toBe("error");
      expect(said).toContain(message ?? "");
      expect(result.responseModel).toBe(served);
      expect(waitableProviderReason(said, new Date())).toBe(reset !== null);
      const until = resetOf(said, new Date())?.getTime() ?? null;
      if (reset === null) expect(until).toBeNull();
      else if ("at" in reset) expect(until).toBe(reset.at * 1000);
      else {
        const left = (until ?? 0) - Date.now();
        expect(left).toBeWithin((reset.within - 10) * 1000, (reset.within + 1) * 1000);
      }
    }
  });

  it("gives up on a silent Codex stream as an error worth another try, and tells a caller's stop apart", async () => {
    expect(CODEX_STREAM_TIMEOUT_MS).toBe(360_000);
    const { models, model } = codex();
    const ask = async (
      fetch: typeof globalThis.fetch,
      more: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
    ) => await models.streamSimple(model, { messages: [] }, { transport: "sse", fetch, ...more }).result();

    let signalled = false;
    const done = answering((init) => {
      signalled = init?.signal !== undefined;
      return sse({
        type: "response.completed",
        response: { id: "resp-to", status: "completed", output: [], usage: {} },
      });
    });
    expect((await ask(done)).stopReason).toBe("stop");
    expect(signalled).toBe(true);

    const midway = new AbortController();
    setTimeout(() => midway.abort(), 20);
    expect(await ask(answering(silent), { timeoutMs: 80, signal: AbortSignal.abort() })).toMatchObject({
      stopReason: "aborted",
    });
    expect(await ask(answering(silent), { signal: midway.signal })).toMatchObject({
      stopReason: "aborted",
      errorMessage: "Request was aborted",
    });

    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, upgrading) {
        return upgrading.upgrade(request) ? undefined : new Response("upgrade", { status: 426 });
      },
      websocket: {
        message(socket) {
          socket.send(JSON.stringify({ type: "response.created", response: { id: "resp-1" } }));
        },
      },
    });
    const socket = { ...model, baseUrl: `http://127.0.0.1:${String(server.port)}/backend-api` };
    const refused = answering(() => {
      throw aborted();
    });
    const broken = answering(() =>
      streaming((controller) => {
        controller.error(aborted());
      }),
    );
    for (const [failed, why] of [
      [ask(answering(silent), { timeoutMs: 80 }), "idle timeout"],
      [
        models.streamSimple(socket, { messages: [] }, { transport: "websocket", timeoutMs: 80 }).result(),
        "idle timeout",
      ],
      [ask(refused), ""],
      [ask(broken), ""],
    ] as const) {
      const result = await failed;
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toContain(why);
      expect(isRetryableAssistantError(result)).toBe(true);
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

describe("the Codex login", () => {
  const SECRET = "fake-refresh-secret-value";
  const nowhere = join(home, "nowhere");
  const withLogin = async (inline: string | undefined, run: () => void, folder = home) => {
    await withEnv({ CODEX_HOME: folder, [CODEX_AUTH_ENV]: inline }, run);
  };

  it("is missing, ready, expired or invalid, told without its tokens", async () => {
    for (const [file, inline, folder, now, state] of [
      ["", undefined, nowhere, 1000, "missing"],
      [tokens(jwt(1000), SECRET), undefined, home, 100_000, "ready"],
      [tokens(jwt(1000), SECRET), undefined, home, 699_999, "ready"],
      [tokens(jwt(1000), SECRET), undefined, home, 700_000, "expired"],
      [tokens(jwt(1000), SECRET), undefined, home, 1_100_000, "expired"],
      ["{not-json", undefined, home, 100_000, "invalid"],
      ["", tokens(jwt(1000), SECRET), nowhere, 100_000, "ready"],
      ["", "{bad", nowhere, 100_000, "invalid"],
    ] as const) {
      lay(file);
      await withLogin(inline, () => expect(codexAuthStatus(now)).toBe(state), folder);
    }
  });

  it("comes from the environment, or from the file where that holds a newer one of the same account", async () => {
    lay(tokens(jwt(2000, "acct-a"), "disk"));
    for (const [exp, account, folder, from] of [
      [1000, "acct-a", home, "disk"],
      [2000, "acct-a", home, "env"],
      [1000, "acct-b", home, "env"],
      [1000, undefined, home, "env"],
      [1000, "acct-a", nowhere, "env"],
    ] as const)
      await withLogin(
        tokens(jwt(exp, account), "env"),
        () => expect(codexCredential().refresh).toBe(from),
        folder,
      );
  });

  it("is refused without a refresh token or an expiry", async () => {
    for (const [inline, why] of [
      [tokens(jwt(1000)), "holds no ChatGPT login"],
      [tokens("h.e30.s", SECRET), "the access token carries no expiry"],
    ] as const)
      await withLogin(inline, () => expect(() => codexCredential()).toThrow(why));
  });
});
