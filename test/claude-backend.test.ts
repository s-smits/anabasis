import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import {
  type Api,
  type AssistantMessage,
  calculateCost,
  createModels,
  type Message,
  type Model,
  normalizeContext,
  type SimpleStreamOptions,
  type Tool,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  CLAUDE_COMPACTED,
  CLAUDE_NATIVE_TOOL,
  CLAUDE_RESPONSE_MODELS,
  claudeCompactionMode,
  claudeLedger,
  type ClaudeOptions,
  claudeProvider,
  claudeSpendNow,
  servedByClaude,
  SWEEP_COMPACT_WINDOW,
} from "../src/agent/backends/claude.ts";
import { CLAUDE_PROJECT_DIR, stageResume, transcriptTurns } from "../src/agent/backends/claude-transcript.ts";
import type { AgentSpec } from "../src/agent/session.ts";
import { read } from "../src/kernel/log.ts";
import type { Spent } from "../src/kernel/meter.ts";
import { callsOf, tracesIn } from "../src/kernel/trace.ts";
import { sha256 } from "../src/meta/digest.ts";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "../src/meta/filesystem.ts";
import { capturedJsonParse } from "../src/meta/json-runtime.ts";
import { asRecord, isString, type JsonObject, keyIfDefined } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { claimed } from "../src/sandbox/policy.ts";
import { sendMessage } from "../src/tools/answer.ts";
import { claudeProgram, ends, lines, result, said, SERVED, SID } from "./helpers/claude-stream.ts";
import { lay } from "./helpers/lay.ts";
import { runSeat } from "./helpers/seat-run.ts";

setDefaultTimeout(60_000);

const stream = (name: string) =>
  readFileSync(join(import.meta.dir, "fixtures", "claude-sdk-streams", `${name}.jsonl`), "utf8");
const TEXT = stream("text");
const PARALLEL = stream("parallel-tools");
const rowsOf = (text: string) => text.trim().split("\n");
const cut = (text: string) => lines(...rowsOf(text).slice(0, -1));
const INIT = rowsOf(TEXT)[0] ?? "";
const ZERO_USAGE = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  webSearchRequests: 0,
  costUSD: 0,
  contextWindow: 200_000,
  maxOutputTokens: 32_000,
  costBasis: "list",
};
const EMPTY_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const UNFINISHED = { isError: false, unfinished: true, text: "no result before the turn ended", ms: null };
const COMPACT: JsonObject = {
  type: "system",
  subtype: "compact_boundary",
  compact_metadata: { pre_tokens: 180_000, duration_ms: 2500 },
};
const limitEvent = (status: "allowed" | "rejected", resetsAt: number): JsonObject => ({
  type: "rate_limit_event",
  rate_limit_info: { status, resetsAt },
});

const root = mkdtempSync(join(tmpdir(), "ana-claude-backend-"));
const executable = claudeProgram(root);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const modelIn = (provider: ReturnType<typeof claudeProvider>, id: string): Model<Api> => {
  const found = provider.getModels().find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`missing model ${id}`);
  return found;
};
const catalog = claudeProvider({ executable, compaction: "off", home: root });
const haiku = modelIn(catalog, "claude-haiku-4-5");
const opus = modelIn(catalog, "claude-opus-5-5");

type Content = Extract<Message, { role: "user" }>["content"];
const user = (content: Content, timestamp = 0): Message => ({ role: "user", content, timestamp });
const OPENING = user("Read the three files.");
const AGAIN = user("Again.");
const named = (name: string, field: string): Tool => ({
  name,
  description: name,
  parameters: Type.Object({ [field]: Type.String() }),
});

const prior = (extra: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text: "prior" }],
  api: haiku.api,
  provider: haiku.provider,
  model: haiku.id,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: EMPTY_COST },
  stopReason: "stop",
  timestamp: 0,
  ...extra,
});

const callsIn = (message: AssistantMessage) =>
  message.content.flatMap((block) => (block.type === "toolCall" ? [block] : []));

const answered = (message: AssistantMessage): Message[] =>
  callsIn(message).map(({ id, name }) => ({
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text: "contents" }],
    isError: false,
    timestamp: 0,
  }));

function ending(text: string, patch: JsonObject, ...before: readonly (JsonObject | string)[]): string {
  const last = asRecord(capturedJsonParse(rowsOf(text).at(-1) ?? ""));
  if (last?.type !== "result") throw new Error("recording does not end on result");
  return lines(cut(text), ...before, { ...last, ...patch });
}

function modelsWith(provider: ReturnType<typeof claudeProvider>) {
  const models = createModels({
    authContext: {
      env: async (name) => (name === "CLAUDE_CODE_OAUTH_TOKEN" ? "token" : undefined),
      fileExists: async () => false,
    },
  });
  models.setProvider(provider);
  return models;
}

function launchIn(home: string) {
  const rows = readFileSync(join(home, "launch.jsonl"), "utf8")
    .split("\n")
    .flatMap((line) => (line === "" ? [] : [asRecord(capturedJsonParse(line)) ?? {}]));
  const starts = rows.filter(({ argv }) => Array.isArray(argv));
  const last = starts.at(-1);
  const argv = Array.isArray(last?.argv) ? last.argv.filter(isString) : [];
  const stdin = rows.flatMap(({ pid, stdin: sent }) => {
    const told = pid === last?.pid ? asRecord(sent) : null;
    return told === null ? [] : [told];
  });
  return {
    launches: starts.length,
    argv,
    env: asRecord(last?.env) ?? {},
    cwd: isString(last?.cwd) ? last.cwd : "",
    stdin,
    flag: (name: string): string | undefined => {
      const at = argv.indexOf(name);
      return at === -1
        ? argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1)
        : argv[at + 1];
    },
    request: (subtype: string) =>
      asRecord(stdin.find((line) => asRecord(line.request)?.subtype === subtype)?.request),
    sent: stdin
      .filter(({ type }) => type === "user")
      .map(({ priority, message }) => [priority ?? null, asRecord(message)?.content]),
  };
}

type Turn = Omit<SimpleStreamOptions, "sessionId" | "apiKey"> & {
  readonly model?: string;
  readonly tools?: Tool[];
  readonly sessionId?: string | undefined;
  readonly apiKey?: string | undefined;
};

function sandbox(options: Partial<Omit<ClaudeOptions, "home">> = {}, replay = TEXT, account = "claude") {
  const home = mkdtempSync(join(root, "s-"));
  const id = home.slice(root.length + 1);
  const [shutdown, signal] = [new AbortController(), new AbortController()];
  lay(home, { "launch.jsonl": "", "replay.jsonl": replay });
  const provider = claudeProvider(
    { executable, compaction: "off", home, shutdown: shutdown.signal, ...options },
    account,
  );
  const saved = (sid: string) => join("claude-config", "projects", CLAUDE_PROJECT_DIR, `${sid}.jsonl`);
  return {
    id,
    home,
    shutdown,
    signal,
    replay: (text: string) => lay(home, { "replay.jsonl": text }),
    lay: (files: Record<string, string>) => lay(home, files),
    save: (text: string, sid = SID) => lay(home, { [saved(sid)]: text }),
    saved: (sid = SID) => readFileSync(join(home, saved(sid)), "utf8"),
    launch: () => launchIn(home),
    turn: async (messages: Message[], extra: Turn = {}) => {
      const {
        model = haiku.id,
        tools = [named("read", "path")],
        sessionId,
        apiKey,
        ...rest
      } = { sessionId: id, apiKey: "token", ...extra };
      return await provider
        .streamSimple(
          modelIn(provider, model),
          normalizeContext({ systemPrompt: "You are a solver.", messages, tools }),
          {
            signal: signal.signal,
            ...rest,
            ...keyIfDefined("sessionId", sessionId),
            ...keyIfDefined("apiKey", apiKey),
          },
        )
        .result();
    },
    seat: async (spec: Partial<AgentSpec> = {}) =>
      await runSeat({ models: () => modelsWith(provider), id, model: haiku, ...spec }),
    [Symbol.dispose]: () => shutdown.abort(),
  };
}

describe.concurrent("Claude provider launch", () => {
  it("validates account ids, compaction window bounds, and long-context clamping", () => {
    expect(["claude", "claude-api", "openai-codex"].map(servedByClaude)).toEqual([true, true, false]);
    expect(claudeCompactionMode("off", haiku.id)).toBe("off");
    expect(claudeCompactionMode({ window: 200_000 }, haiku.id)).toBe("autoCompactWindow=200000");
    expect(claudeCompactionMode({ window: 1_000_000 }, opus.id)).toBe("autoCompactWindow=1000000");
    expect(() => claudeCompactionMode({ window: 200_001 }, haiku.id)).toThrow("clamped");
    expect(() => sandbox({}, TEXT, "claude-max")).toThrow("claude-max");
    for (const window of [99_999, 1_000_001])
      expect(() => sandbox({ compaction: { window } })).toThrow("100000 to 1000000");
    for (const window of [100_000, 1_000_000])
      expect(() => sandbox({ compaction: { window } })).not.toThrow();
  });

  const elsewhere = mkdtempSync(join(root, "cwd-"));
  const compaction = { window: SWEEP_COMPACT_WINDOW };
  const LAUNCHES: readonly {
    asked: string;
    options: Partial<Omit<ClaudeOptions, "home">>;
    account?: string;
    turn: Turn;
    flags: readonly (string | undefined)[];
    env: readonly (string | undefined)[];
  }[] = [
    {
      asked: "with a long cache and window",
      options: { compaction, cacheTtl: "1h" },
      turn: { model: opus.id, reasoning: "xhigh" },
      flags: [`${opus.id}[1m]`, "xhigh", "WebSearch", "summarized"],
      env: ["token", undefined, "300000", undefined, "1h"],
    },
    {
      asked: "without web search, elsewhere, on an API key",
      options: { webSearch: false, cwd: elsewhere, cacheTtl: "5m" },
      account: "claude-api",
      turn: { reasoning: "xhigh" },
      flags: [haiku.id, "max", "", "summarized"],
      env: [undefined, "token", undefined, "1", "5m"],
    },
    {
      asked: "with its own effort and cache",
      options: { compaction },
      turn: {},
      flags: [haiku.id, undefined, "WebSearch", undefined],
      env: ["token", undefined, "300000", undefined, undefined],
    },
  ];
  it.each(LAUNCHES)(
    "launches Claude Code as asked: $asked",
    async ({ options, account, turn, flags, env }) => {
      using box = sandbox(options, TEXT, account);
      expect((await box.turn([OPENING], turn)).errorMessage).toBeUndefined();
      const launch = box.launch();
      expect(["--model", "--effort", "--tools", "--thinking-display"].map(launch.flag)).toEqual([...flags]);
      expect(launch.flag("--permission-mode")).toBe("bypassPermissions");
      for (const arg of [
        ..."--allow-dangerously-skip-permissions --strict-mcp-config --include-partial-messages".split(" "),
        ..."--setting-sources= --no-session-persistence".split(" "),
      ])
        expect(launch.argv).toContain(arg);
      expect(realpathSync.native(launch.cwd)).toBe(realpathSync.native(options.cwd ?? box.home));
      const init = launch.request("initialize");
      expect(init).toMatchObject({
        systemPrompt: ["You are a solver."],
        systemPromptSnapshot: false,
        skills: [],
        sdkMcpServers: ["custom-tools"],
        toolAliases: { read: "mcp__custom-tools__read" },
      });
      expect(init?.appendSystemPrompt).toBeUndefined();
      expect(launch.stdin.find((line) => line.type === "user")?.client_composed).toBe(true);
      expect(launch.env).toMatchObject({
        HOME: box.home,
        CLAUDE_CONFIG_DIR: join(box.home, "claude-config"),
        CLAUDE_CODE_PROJECT_DIR_NAME: CLAUDE_PROJECT_DIR,
        ENABLE_CLAUDEAI_MCP_SERVERS: "0",
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      });
      expect([
        launch.env.CLAUDE_CODE_OAUTH_TOKEN,
        launch.env.ANTHROPIC_API_KEY,
        launch.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW,
        launch.env.DISABLE_AUTO_COMPACT,
        launch.env.CLAUDE_CODE_PROMPT_CACHE_TTL,
      ]).toEqual([...env]);
    },
  );
});

describe.concurrent("Claude turns", () => {
  it("answers parallel tool calls in one query, also those Claude asks for early", async () => {
    const asks = (id: string): JsonObject => ({
      type: "control_request",
      request_id: id,
      request: {
        subtype: "mcp_message",
        server_name: "custom-tools",
        message: {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "read", arguments: {}, _meta: { "claudecode/toolUseId": id } },
        },
      },
    });
    const [before, after] = ["toolu_01NGPi3nrvstMqcxUMzqUBzc", "toolu_01JCvqboLqcpnctFBRKBBszp"];
    using box = sandbox({}, lines(asks(before), PARALLEL));
    const first = await box.turn([OPENING], { reasoning: "high" });
    expect([first.stopReason, first.responseModel]).toEqual(["toolUse", SERVED]);
    expect(first.usage.output).toBeGreaterThan(0);
    expect(callsIn(first).map(({ name }) => name)).toEqual(["read", "read", "read"]);
    const second = await box.turn([OPENING, first, ...answered(first)]);
    expect(second.stopReason).toBe("stop");
    box.replay(lines(asks(after), TEXT));
    const third = await box.turn([OPENING, first, ...answered(first), second, AGAIN]);
    expect(third.stopReason).toBe("stop");
    const replies = () => box.launch().stdin.filter((line) => line.type === "control_response");
    while (replies().length < 2) await Bun.sleep(5);
    expect(replies()).toMatchObject(
      [before, after].map((id) => ({
        response: {
          request_id: id,
          response: { mcp_response: { id, result: { content: [{ type: "text", text: "contents" }] } } },
        },
      })),
    );
    expect(box.launch()).toMatchObject({
      launches: 1,
      sent: [
        [null, "Read the three files."],
        [null, "Again."],
      ],
    });
  });

  const others = /"index":[23]\b|toolu_01NGPi3nrvstMqcxUMzqUBzc|toolu_01JCvqboLqcpnctFBRKBBszp/u;
  it.each([
    [3, PARALLEL],
    [1, lines(...rowsOf(PARALLEL).filter((line) => !others.test(line)))],
  ])("sends a steer along with the answers to %d open calls", async (calls, asked) => {
    using box = sandbox({}, asked);
    const first = await box.turn([OPENING]);
    expect(callsIn(first)).toHaveLength(calls);
    box.replay(TEXT);
    const two = (what: string) => [user(`${what} one`), user([{ type: "text", text: `${what} two` }])];
    const steered = [OPENING, first, ...answered(first), ...two("Steer")];
    const second = await box.turn(steered);
    expect(second.stopReason).toBe("stop");
    expect((await box.turn([...steered, second, ...two("Final")])).stopReason).toBe("stop");
    expect(box.launch().sent).toEqual([
      [null, "Read the three files."],
      ["next", "Steer one\n\nSteer two"],
      [null, "Final one\n\nFinal two"],
    ]);
  });

  it("reports a compaction and an unfinished native tool, leaves out synthetic text and adds up the usage", async () => {
    const usage = {
      input_tokens: 5,
      cache_creation_input_tokens: 100,
      cache_read_input_tokens: 2,
      output_tokens: 12,
    };
    using box = sandbox(
      {},
      lines(
        COMPACT,
        said("synthetic", [{ type: "text", text: "ignore" }], { model: "<synthetic>" }),
        said("own", [{ type: "tool_use", id: "toolu_internal", name: "WebSearch", input: { q: "x" } }], {
          usage: { ...usage, cache_creation: { ephemeral_1h_input_tokens: 100 } },
        }),
        ends("tool_use", { ...usage, output_tokens_details: { thinking_tokens: 4 } }),
        TEXT,
      ),
    );
    const out = await box.turn([OPENING]);
    expect(out.stopReason).toBe("stop");
    expect(out.diagnostics?.map(({ type, details }) => [type, details])).toEqual([
      [CLAUDE_COMPACTED, { tokensBefore: 180_000, seconds: 2.5 }],
      [
        CLAUDE_NATIVE_TOOL,
        { toolCallId: "toolu_internal", tool: "WebSearch", args: { q: "x" }, ...UNFINISHED },
      ],
    ]);
    expect(JSON.stringify(out.content)).not.toContain("ignore");
    expect(out.usage).toMatchObject({
      input: 15,
      output: 59,
      cacheRead: 2,
      cacheWrite: 10_188,
      cacheWrite1h: 10_188,
      reasoning: 43,
      totalTokens: 10_264,
    });
    const expected = calculateCost(haiku, { ...out.usage, cost: { ...EMPTY_COST } });
    for (const field of ["input", "output", "cacheRead", "cacheWrite", "total"] as const)
      expect(out.usage.cost[field]).toBeCloseTo(expected[field], 12);
  });

  it("continues a rate-limited Builder on the original Claude query without spending its last turn", async () => {
    const limit = limitEvent("rejected", Math.floor(Date.now() / 1000) + 60);
    using box = sandbox({}, ending(TEXT, { is_error: true, result: "limited" }, COMPACT, limit));
    const log = join(box.home, "log.jsonl");
    let compacted = 0;
    const turns: AssistantMessage[] = [];
    const waits: string[] = [];
    const sat = await box.seat({
      turns,
      most: 1,
      trace: { log, of: "build" },
      onCompact: () => {
        compacted += 1;
      },
      waitForProvider: async (reason) => {
        waits.push(reason);
        box.replay(TEXT);
        return waits.length === 1;
      },
    });
    expect([sat.crash, waits.length, compacted]).toEqual([null, 1, 1]);
    expect(waits[0]).toContain("limit reached|");
    expect(read(log).filter(({ kind }) => kind === "build.compacted")).toHaveLength(1);
    expect(turns.map(({ stopReason }) => stopReason)).toEqual(["stop"]);
    expect(box.launch()).toMatchObject({
      launches: 1,
      sent: [
        [null, "Begin."],
        [null, "Continue."],
      ],
    });
  });

  it.each([
    ["refusal", false, TEXT.replaceAll('"stop_reason":"end_turn"', '"stop_reason":"refusal"')],
    [
      "limit reached|1700000000",
      true,
      ending(TEXT, { is_error: true, result: "limited" }, limitEvent("rejected", 1_700_000_000)),
    ],
    [
      "limit reached|9999999999",
      true,
      ending(TEXT, { is_error: true, result: "usage limit (limit reached|9999999999)" }),
    ],
    [
      "error_max_turns: cap hit",
      false,
      ending(TEXT, { subtype: "error_max_turns", errors: ["cap hit"] }, limitEvent("allowed", 1_700_000_000)),
    ],
  ])("names the provider's error %s and keeps the query only after a limit", async (error, waits, replay) => {
    using box = sandbox({}, replay);
    const failed = await box.turn([OPENING]);
    expect(failed.stopReason).toBe("error");
    expect(failed.errorMessage).toContain(error);
    expect(failed.errorMessage?.includes("limit reached|")).toBe(waits);
    box.replay(TEXT);
    const again = await box.turn([OPENING, ...(waits ? [] : [failed]), AGAIN]);
    expect(again.errorMessage?.includes("no live Claude Code query") ?? false).toBe(!waits);
    expect(again.stopReason).toBe(waits ? "stop" : "error");
    expect(box.launch()).toMatchObject({
      launches: 1,
      sent: [[null, "Read the three files."], ...(waits ? [[null, "Again."]] : [])],
    });
  });

  it("names every model that served a turn, and the first one that was not asked for", async () => {
    const by = (model: string) => said(model, [{ type: "text", text: "part " }], { model });
    const [lower, lowest] = ["claude-sonnet-4-8", "claude-sonnet-4-7"];
    for (const [served, models] of [
      [
        [lower, haiku.id, lower, lowest],
        [lower, haiku.id, lowest],
      ],
      [
        [haiku.id, lower],
        [haiku.id, lower],
      ],
    ] as const) {
      using box = sandbox({}, lines(INIT, ...served.map(by), ends("end_turn"), result(0.01)));
      const turn = await box.turn([OPENING]);
      expect(turn.responseModel).toBe(lower);
      expect(turn.diagnostics?.map(({ type, details }) => [type, details])).toEqual([
        [CLAUDE_RESPONSE_MODELS, { models: [...models] }],
      ]);
    }
  });

  it("shortens tool names over 45 characters on the wire and maps the calls back", async () => {
    const long = `analyze_${"historical_metric_".repeat(2)}v1`;
    const fits = "f".repeat(45);
    expect(long.length).toBeGreaterThan(fits.length);
    const wire = `mcp__custom-tools__${long.slice(0, 36)}_${sha256(long).slice(0, 8)}`;
    expect(wire).toHaveLength(64);
    using box = sandbox(
      {},
      lines(
        INIT,
        said("calls", [
          { type: "tool_use", id: "toolu_long", name: wire, input: { x: "1" } },
          { type: "tool_use", id: "toolu_fits", name: `mcp__custom-tools__${fits}` },
        ]),
        ends("tool_use"),
      ),
    );
    const turn = await box.turn([OPENING], { tools: [named(long, "x"), named(fits, "x")] });
    expect(turn.stopReason).toBe("toolUse");
    expect(callsIn(turn)).toEqual([
      { type: "toolCall", id: "toolu_long", name: long, arguments: { x: "1" } },
      { type: "toolCall", id: "toolu_fits", name: fits, arguments: {} },
    ]);
  });
});

describe.concurrent("Claude guards and interrupts", () => {
  it("refuses a turn it cannot send before it starts Claude Code", async () => {
    using box = sandbox();
    const called = prior({ content: [{ type: "toolCall", id: "tc1", name: "read", arguments: {} }] });
    const image = (data: string, mimeType: string) => user([{ type: "image", data, mimeType }]);
    const badImage = "non-empty jpeg, png, gif, or webp image";
    const refusals: readonly [messages: Message[], error: string, extra?: Turn][] = [
      [[OPENING], "sessionId", { sessionId: undefined }],
      [[OPENING], "OAuth token", { apiKey: undefined }],
      [[OPENING, prior()], "no live Claude Code query"],
      [[OPENING, called, ...answered(called)], "no live Claude Code query"],
      [[], "no user message to open the query with"],
      [[image("", "image/png")], badImage],
      [[image("AAAA", "image/bmp")], badImage],
    ];
    for (const [messages, error, extra] of refusals)
      expect((await box.turn(messages, extra)).errorMessage).toContain(error);
    const early = await box.turn([OPENING], { signal: AbortSignal.abort() });
    expect(early.stopReason).toBe("aborted");
    expect(early.errorMessage).toContain("before its turn");
    box.shutdown.abort();
    expect((await box.turn([OPENING])).stopReason).toBe("aborted");
    expect(box.launch().launches).toBe(0);
  });

  it("sends an image along with the words", async () => {
    using box = sandbox();
    const data =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const words = { type: "text", text: "Inspect this figure." } as const;
    const reply = await box.turn([user([words, { type: "image", data, mimeType: "image/png" }])]);
    expect(reply.stopReason).toBe("stop");
    expect(box.launch().sent).toEqual([
      [null, [words, { type: "image", source: { type: "base64", media_type: "image/png", data } }]],
    ]);
  });

  it("says when Claude Code leaves, falls silent or is asked twice at once", async () => {
    using left = sandbox();
    left.lay({ leave: "" });
    expect((await left.turn([OPENING])).errorMessage).toBe("Claude Code ended the query without a result");

    using silent = sandbox({ quiet: 3000 }, cut(TEXT));
    const first = silent.turn([OPENING]);
    expect((await silent.turn([OPENING])).errorMessage).toContain("already has a turn in flight");
    const timedOut = await first;
    expect(timedOut.stopReason).toBe("error");
    expect(Number(timedOut.errorMessage?.match(/[\d.]+/u)?.[0])).toBeCloseTo(3000 / 60_000, 6);
    silent.replay(TEXT);
    expect((await silent.turn([OPENING, timedOut, AGAIN])).stopReason).toBe("error");
    expect(silent.launch().launches).toBe(1);
  });

  it("stops a turn while its tool answers wait", async () => {
    using box = sandbox({}, cut(PARALLEL));
    const first = await box.turn([OPENING]);
    const pending = box.turn([OPENING, first, ...answered(first), user("Steer")]);
    box.signal.abort();
    expect((await pending).stopReason).toBe("aborted");
  });

  it("keeps the query open after an abort between turns and after an interrupted request", async () => {
    const { signal } = new AbortController();
    using kept = sandbox({}, PARALLEL);
    const asked = await kept.turn([OPENING]);
    kept.signal.abort();
    expect((await kept.turn([OPENING, asked, ...answered(asked)], { signal })).stopReason).toBe("stop");
    expect([kept.launch().launches, kept.launch().request("interrupt")]).toEqual([1, null]);

    using box = sandbox({}, cut(TEXT));
    box.lay({ "interrupted.jsonl": lines(rowsOf(TEXT).at(-1) ?? "") });
    const pending = box.turn([OPENING]);
    while (box.launch().sent.length === 0) await Bun.sleep(10);
    box.signal.abort();
    const first = await pending;
    expect(first.stopReason).toBe("aborted");
    box.replay(TEXT);
    expect((await box.turn([OPENING, first, AGAIN], { signal })).stopReason).toBe("stop");
    expect(box.launch().launches).toBe(1);
  });
});

describe.concurrent("Claude spend", () => {
  it("reads the served models once a query closes, and the last result of several", async () => {
    using box = sandbox(
      {},
      ending(TEXT, {
        total_cost_usd: 0.75,
        modelUsage: {
          [SERVED]: {
            ...ZERO_USAGE,
            inputTokens: 10,
            outputTokens: 47,
            cacheCreationInputTokens: 10_088,
            cacheCreationEphemeral1hInputTokens: 10_000,
            canonicalModel: "claude-haiku-4-5",
            costUSD: 0.7,
          },
          "claude-side-model": { ...ZERO_USAGE, inputTokens: 900, outputTokens: 30, costUSD: 0.05 },
        },
      }),
    );
    expect((await box.turn([OPENING])).stopReason).toBe("stop");
    box.shutdown.abort();
    expect(await claudeLedger(box.id)).toMatchObject({
      byServed: true,
      reported: 0.75,
      ledger: {
        "claude/claude-haiku-4-5": {
          input: 10,
          output: 47,
          cacheWrite: 10_088,
          cacheWrite1h: 10_000,
          dollars: 0.7,
        },
        "claude/claude-side-model": { input: 900, output: 30, dollars: 0.05 },
      },
    });
    expect(await claudeLedger(box.id)).toBeNull();
    expect(await claudeLedger("unknown")).toBeNull();

    const costs = (inputTokens: number) =>
      ending(TEXT, {
        total_cost_usd: inputTokens / 10,
        modelUsage: { [haiku.id]: { ...ZERO_USAGE, inputTokens, costUSD: inputTokens / 10 } },
      });
    using twice = sandbox({}, costs(1));
    const first = await twice.turn([OPENING]);
    twice.replay(costs(5));
    await twice.turn([OPENING, first, AGAIN]);
    twice.shutdown.abort();
    expect((await claudeLedger(twice.id))?.reported).toBe(0.5);

    using open = sandbox({}, PARALLEL);
    expect((await open.turn([OPENING])).stopReason).toBe("toolUse");
    open.shutdown.abort();
    expect((await claudeLedger(open.id))?.reported).toBeCloseTo(0.0056776, 10);
  });

  it("reads what a live seat has spent so far", async () => {
    using box = sandbox();
    const usage = { ...ZERO_USAGE, inputTokens: 41_000, costUSD: 0.75, canonicalModel: haiku.id };
    box.lay({
      "usage.jsonl": lines({ session: { total_cost_usd: 0.75, model_usage: { [SERVED]: usage } } }),
    });
    let readNow: (() => Promise<Spent>) | undefined;
    let spent: Spent | undefined;
    const sat = await box.seat({
      spending: (reader) => {
        readNow = reader;
      },
      next: async () => {
        spent = await readNow?.();
        return null;
      },
    });
    expect(sat.crash).toBeNull();
    expect(box.launch().request("initialize")?.sdkMcpServers).toBeUndefined();
    expect(box.launch().request("get_usage")).toMatchObject({ skip_behaviors: true });
    expect(spent?.billed).toBeCloseTo((haiku.cost.input * 41_000) / 1_000_000, 10);
    expect(await claudeSpendNow("no-such-session")).toBeNull();
  });

  it.each<JsonObject>([
    { error: "unsupported" },
    {},
    { silent: true },
    { session: { total_cost_usd: 1, model_usage: { m: { input_tokens: 1 } } } },
  ])("takes no spend from the reply %j", async (reply) => {
    using box = sandbox({ quiet: 120 });
    box.lay({ "usage.jsonl": lines(reply) });
    await box.turn([OPENING]);
    expect(await claudeSpendNow(box.id)).toBeNull();
  });

  it("claims and releases a generated seat home even when Claude Code outlives close on darwin", async () => {
    const there = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
    const seated = async (files: Record<string, string>) => {
      let [made, held] = ["", false];
      const sat = await runSeat({
        models: (own, shutdown) => {
          made = own;
          lay(own, { "replay.jsonl": TEXT, ...files });
          return modelsWith(claudeProvider({ executable, compaction: "off", home: own, shutdown }));
        },
        id: `seat-${crypto.randomUUID()}`,
        model: haiku,
        next: async () => {
          held = claimed(made);
          return null;
        },
      });
      expect([sat.crash, held]).toEqual([null, true]);
      return made;
    };
    const clean = await seated({});
    expect([clean, `${clean}.owner`].map(there)).toEqual([false, false]);
    if (runtimeProcess.platform !== "darwin") return;
    const lingering = await seated({ outlive: "" });
    await Bun.sleep(1200);
    expect(there(lingering)).toBe(false);
  });
});

describe.concurrent("Claude conversations kept on disk", () => {
  const inSession = (text: string, sid = SID) =>
    text.replaceAll(/"session_id":"[^"]+"/gu, `"session_id":"${sid}"`);
  const row = (type: string, uuid: string, content?: string | JsonObject[]): JsonObject => ({
    type,
    uuid,
    sessionId: SID,
    ...(content === undefined ? {} : { message: { role: "user", content } }),
  });
  const SAVED = lines(
    row("user", "u0", "Open."),
    said("a1-think", [{ type: "thinking", thinking: "hmm" }], { id: "msg_1" }),
    said("a1-tool", [{ type: "tool_use", id: "tu_1", name: "mcp__custom-tools__bash" }], { id: "msg_1" }),
    row("user", "u1-res", [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }]),
    row("attachment", "att-1"),
    said("00000000-0000-4000-8000-000000000038", [{ type: "text", text: "Done." }], { id: "msg_2" }),
  );
  const kept = (seat: string) => {
    const dir = mkdtempSync(join(root, "kept-"));
    return { persist: { dir, seat }, copy: join(dir, `${seat}.jsonl`) };
  };

  it("resumes after delayed Claude writes across consecutive handovers and a silent review", async () => {
    const { persist, copy } = kept("practice-auditor");
    const delivered: string[] = [];
    for (const offset of [0, 1, 2, 3]) {
      const id = `note-${String(offset)}`;
      const silent = offset === 2;
      const reply = said(id, [
        silent
          ? { type: "text", text: "No further findings." }
          : { type: "tool_use", id, name: "mcp__custom-tools__send_message", input: { message: id } },
      ]);
      const home = mkdtempSync(join(persist.dir, "model-"));
      lay(home, {
        "replay.jsonl": lines(reply, ends(silent ? "end_turn" : "tool_use"), result(0.25)),
        "delayed.jsonl": lines(reply),
      });
      const send = sendMessage({
        recipients: ["both"],
        description: "Finish the audit",
        deliver: (_to, message) => {
          delivered.push(message);
        },
      });
      const sat = await runSeat({
        id: persist.seat,
        home,
        models: (_, shutdown) =>
          modelsWith(claudeProvider({ home, executable, shutdown, compaction: "off", persist })),
        persistence: { dir: join(persist.dir, "pi"), offset, elapsed: () => 0 },
        model: haiku,
        opening: `Review ${id}`,
        tools: [send],
        over: () => delivered.includes(id),
      });
      expect([sat.crash, sat.spent.reportedCost]).toEqual([null, offset === 0 ? 0.25 : null]);
      const saved = transcriptTurns(readFileSync(copy, "utf8"));
      expect(saved.turns.map((turn) => turn.open)).toEqual([
        ...Array.from({ length: offset }, () => []),
        silent ? [] : [id],
      ]);
      expect(saved.lines.filter((line) => line.includes('"tool_result"'))).toHaveLength(
        delivered.length - Number(!silent),
      );
      expect(saved.lines.join("")).not.toContain("the query was closed");
      expect(launchIn(home).flag("--resume")).toBe(offset === 0 ? undefined : SID);
    }
    expect(delivered).toEqual(["note-0", "note-1", "note-3"]);
  });

  it("copies the conversation after a turn and goes on from the copy", async () => {
    const { copy, persist } = kept("x-1");
    using writer = sandbox({ persist }, inSession(TEXT));
    writer.save(SAVED);
    const first = await writer.turn([OPENING]);
    expect(writer.launch().argv).not.toContain("--no-session-persistence");
    expect(readFileSync(copy, "utf8")).toBe(SAVED);

    using next = sandbox({ persist }, inSession(TEXT));
    const turn = await next.turn([OPENING, { ...first, responseId: "msg_2" }, user("Carry on.", 1)]);
    expect(turn.stopReason).toBe("stop");
    expect(next.launch().flag("--resume")).toBe(SID);
    for (const arg of ["--fork-session", "--resume-session-at"])
      expect(next.launch().argv).not.toContain(arg);
    expect(next.saved()).toBe(SAVED);
  });

  it("goes back to the last turn on record, answers its tool call there and leaves the copy alone on an error", async () => {
    const { copy, persist } = kept("b-1");
    lay(persist.dir, { "b-1.jsonl": SAVED });
    const called = prior({
      responseId: "msg_1",
      content: [{ type: "toolCall", id: "tu_1", name: "bash", arguments: {} }],
      stopReason: "toolUse",
    });
    const history = [OPENING, called, ...answered(called), user("Continue.", 1)];
    const crashed = ending(inSession(TEXT), { is_error: true, result: "provider failed" });
    using failing = sandbox({ persist }, crashed);
    expect((await failing.turn(history)).stopReason).toBe("error");
    expect(readFileSync(copy, "utf8")).toBe(SAVED);

    using box = sandbox({ persist }, inSession(TEXT));
    box.lay({ "delayed.jsonl": lines(rowsOf(SAVED).at(-1) ?? "") });
    expect((await box.turn(history)).stopReason).toBe("stop");
    expect(box.launch().sent).toEqual([[null, "Continue."]]);
    const [saved, staged] = [rowsOf(SAVED), rowsOf(box.saved())];
    expect([staged.slice(0, 3), staged.slice(4)]).toEqual([saved.slice(0, 3), saved.slice(5)]);
    expect(capturedJsonParse(staged[3] ?? "")).toMatchObject({
      type: "user",
      sessionId: SID,
      parentUuid: "a1-tool",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_1",
            is_error: false,
            content: [{ type: "text", text: "contents" }],
          },
        ],
      },
    });
    expect(readFileSync(copy, "utf8")).toBe(box.saved());
  });

  it("forks a conversation at a turn into a copy of its own", async () => {
    const { copy, persist } = kept("x-fork");
    lay(persist.dir, { "x-1.jsonl": SAVED });
    const child = "22222222-2222-3333-4444-555555555555";
    const fork = { transcript: join(persist.dir, "x-1.jsonl"), atTurn: 1 };
    using box = sandbox({ fork, persist }, inSession(TEXT, child));
    box.save(SAVED.replaceAll(SID, child), child);
    await box.turn([user("Try non-uniform constraints.")]);
    const launch = box.launch();
    expect(launch.argv).toContain("--fork-session");
    expect(launch.argv).not.toContain("--no-session-persistence");
    expect(launch.request("initialize")).toMatchObject({ systemPromptSnapshot: false });
    expect(["--resume", "--resume-session-at"].map(launch.flag)).toEqual([SID, "att-1"]);
    expect(rowsOf(box.saved())).toEqual(rowsOf(SAVED).slice(0, 5));
    expect(readFileSync(copy, "utf8")).toBe(box.saved(child));
    expect(launch.sent).toEqual([[null, "Try non-uniform constraints."]]);
  });

  const calls = (id: string) =>
    said("tool-turn", [{ type: "tool_use", id, name: "mcp__custom-tools__read", input: {} }]);
  const toolTurn = lines(inSession(INIT), calls("tu_delayed"), ends("tool_use"));

  it("waits for Claude to write the turn down, over two seconds if need be", async () => {
    const { copy, persist } = kept("slow");
    const reply = said("slow-turn", [{ type: "text", text: "persisted late" }]);
    using slow = sandbox({ persist }, lines(inSession(INIT), reply, ends("end_turn"), result(0.01)));
    setTimeout(() => slow.save(lines(reply)), 2200);
    expect((await slow.turn([OPENING])).stopReason).toBe("stop");
    expect(existsSync(copy)).toBe(true);

    const tool = { ...persist, seat: "tool" };
    using asked = sandbox({ persist: tool }, toolTurn);
    setTimeout(() => asked.save(lines(calls("tu_delayed"))), 300);
    expect((await asked.turn([OPENING])).stopReason).toBe("toolUse");
    const again = mkdtempSync(join(root, "again-"));
    stageResume(again, tool, undefined, [{ tool_use_id: "tu_delayed" }]);
    const staged = readFileSync(join(again, "projects", CLAUDE_PROJECT_DIR, `${SID}.jsonl`), "utf8");
    expect(staged.match(/"tu_delayed"/gu)).toHaveLength(2);
  });

  it("fails a turn that never reaches the disk, and stops waiting when told to", async () => {
    const { copy, persist } = kept("bad");
    using other = sandbox({ persist }, toolTurn);
    other.save(lines(calls("tu_other")));
    const failed = await other.turn([OPENING]);
    expect(failed.stopReason).toBe("error");
    expect(failed.errorMessage).toContain(
      "Claude did not persist the last turn (open calls [tu_other] on disk lack one of [tu_delayed])",
    );
    expect(existsSync(copy)).toBe(false);

    lay(persist.dir, { "not-a-dir": "file" });
    const nowhere = { ...persist, dir: join(persist.dir, "not-a-dir") };
    using blocked = sandbox({ persist: nowhere }, inSession(TEXT));
    blocked.save(SAVED);
    expect((await blocked.turn([OPENING])).stopReason).toBe("error");
    blocked.shutdown.abort();
    expect(await claudeLedger(blocked.id)).not.toBeNull();

    using stopped = sandbox({ quiet: 2000, persist }, toolTurn);
    const began = performance.now();
    const turn = stopped.turn([OPENING]);
    while (stopped.launch().sent.length === 0) await Bun.sleep(10);
    await Bun.sleep(200);
    stopped.signal.abort();
    expect((await turn).stopReason).toBe("aborted");
    expect(performance.now() - began).toBeLessThan(8000);
  });
});

describe.concurrent("Claude's own web search on record", () => {
  const usage = { input_tokens: 4, output_tokens: 6 };
  const search = (id: string, query: string) =>
    lines(
      said(id, [{ type: "tool_use", id, name: "WebSearch", input: { query } }], { usage }),
      ends("tool_use", usage),
    );
  const found = (id: string, content: string | JsonObject[], block?: JsonObject, extra?: JsonObject) => ({
    type: "user",
    parent_tool_use_id: null,
    ...extra,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...block }] },
  });
  const recorded = async (replay: string, options: Partial<Omit<ClaudeOptions, "home">> = {}) => {
    using box = sandbox(options, replay);
    const log = join(box.home, "log.jsonl");
    const { crash } = await box.seat({ trace: { log, of: "solve", as: () => "s-web" } });
    const events = read(log);
    return { crash, events, calls: callsOf(tracesIn(events), "solve") };
  };

  it("records paired, failed, detached and oversized results after the turn that asked", async () => {
    const began = performance.now();
    const { crash, events, calls } = await recorded(
      lines(
        search("ws-ok", "ICH E9 subgroup interaction guidance"),
        search("ws-err", "broken query"),
        search("ws-det", "USDA ERS county codes"),
        search("ws-big", "large result"),
        found("ws-ok", "ICH E9 section 5.7 consistency"),
        found("ws-err", [{ type: "text", text: "rate limited" }], { is_error: true }),
        found("ws-det", "detached placeholder", {}, { tool_use_result: { detachedToolCall: true } }),
        found("ws-big", "x".repeat(70 * 1024)),
        TEXT,
      ),
    );
    expect(crash).toBeNull();
    const web = { turn: 1, tool: "WebSearch", unfinished: false, isError: false };
    expect(calls).toMatchObject([
      {
        ...web,
        callId: "ws-ok",
        args: { query: "ICH E9 subgroup interaction guidance" },
        text: "ICH E9 section 5.7 consistency",
      },
      { ...web, callId: "ws-err", args: { query: "broken query" }, isError: true, text: "rate limited" },
      { ...web, callId: "ws-det", args: { query: "USDA ERS county codes" }, text: "detached placeholder" },
      { ...web, callId: "ws-big", text: "x".repeat(64 * 1024) },
    ]);
    for (const { ms } of calls) {
      expect(ms).toBeGreaterThanOrEqual(0);
      expect(ms).toBeLessThanOrEqual(performance.now() - began);
    }
    const kinds = events.map(({ kind }) => kind);
    expect(kinds.indexOf("solve.turn")).toBeGreaterThanOrEqual(0);
    expect(kinds.indexOf("solve.call")).toBeGreaterThan(kinds.indexOf("solve.turn"));
  });

  it("records a search without a result when the turn fails or falls silent", async () => {
    const open = search("ws-open", "hanging query");
    for (const { calls } of [
      await recorded(lines(open, ending(TEXT, { is_error: true, result: "boom" }))),
      await recorded(open, { quiet: 1000 }),
    ])
      expect(calls).toMatchObject([
        { callId: "ws-open", turn: 1, tool: "WebSearch", args: { query: "hanging query" }, ...UNFINISHED },
      ]);
  });

  it.each(["WebSearch", "bash", "mcp__custom-tools__no_such_tool"])(
    "leaves %s to Claude when it stands beside a call of ours",
    async (tool) => {
      const args = { query: "parallel search" };
      const both = said("both", [
        { type: "tool_use", id: "ws-par", name: tool, input: args },
        { type: "tool_use", id: "mcp-par", name: "mcp__custom-tools__read", input: { path: "a.txt" } },
      ]);
      using box = sandbox({}, lines(both, ends("tool_use")));
      const turn = await box.turn([OPENING]);
      expect([turn.stopReason, callsIn(turn).map(({ id }) => id)]).toEqual(["toolUse", ["mcp-par"]]);
      expect(turn.diagnostics?.map(({ type, details }) => [type, details])).toEqual([
        [CLAUDE_NATIVE_TOOL, { toolCallId: "ws-par", tool, args, ...UNFINISHED }],
      ]);
    },
  );
});
