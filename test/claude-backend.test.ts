import { afterAll, describe, expect, it } from "bun:test";
import {
  type Api,
  type AssistantMessage,
  calculateCost,
  createModels,
  type Message,
  type Model,
  normalizeContext,
  type ThinkingLevel,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  CLAUDE_COMPACTED,
  CLAUDE_RESPONSE_MODELS,
  claudeCompactionMode,
  claudeLedger,
  type ClaudeOptions,
  claudeProvider,
  claudeSpendNow,
  servedByClaude,
  SWEEP_COMPACT_WINDOW,
} from "../src/agent/backends/claude.ts";
import { NATIVE_TOOL } from "../src/agent/backends/common.ts";
import { CLAUDE_PROJECT_DIR, stageResume, transcriptTurns } from "../src/agent/backends/claude-transcript.ts";
import { tool as hostTool, sendMessage } from "../src/tools/answer.ts";
import { runAgent } from "../src/agent/session.ts";
import { read } from "../src/kernel/log.ts";
import type { Spent } from "../src/kernel/meter.ts";
import { callsOf, tracesIn } from "../src/kernel/trace.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { capturedJsonParse } from "../src/meta/json-runtime.ts";
import { asRecord, isString, type JsonObject, keyIfDefined } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { claimed } from "../src/sandbox/policy.ts";
import { lay } from "./helpers/lay.ts";

interface Launch {
  argv: string[];
  env: JsonObject;
  stdin: JsonObject[];
  cwd: string;
  secret?: string;
}

const FIXTURES = join(import.meta.dir, "fixtures", "claude-sdk-streams");
const FAKE = join(import.meta.dir, "fixtures", "fake-claude-cli.ts");
const TEXT = "text.jsonl";
const PARALLEL = "parallel-tools.jsonl";
const READ_TOOL = { name: "read", description: "Read", parameters: Type.Object({ path: Type.String() }) };
const OPENING: Message = { role: "user", content: "Read the three files.", timestamp: 0 };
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
const STALL_MS = 60_000;

const root = mkdtempSync(join(tmpdir(), "ana-claude-backend-"));
const executable = join(root, "claude");
writeFileSync(executable, `#!/bin/sh\nexec '${runtimeProcess.execPath}' '${FAKE}' "$@"\n`, { mode: 0o755 });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const catalog = claudeProvider({ executable, compaction: "off", home: root }).getModels();
const modelOf = (id: string): Model<Api> => {
  const found = catalog.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`missing model ${id}`);
  return found;
};
const haiku = modelOf("claude-haiku-4-5");
const opus = modelOf("claude-opus-5-5");
let seq = 0;

const ctx = (messages: Message[]) =>
  normalizeContext({ systemPrompt: "You are a solver.", messages, tools: [READ_TOOL] });

const flag = (launch: Launch, name: string): string | undefined => {
  const at = launch.argv.indexOf(name);
  return at === -1
    ? launch.argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1)
    : launch.argv[at + 1];
};

function patchLast(raw: string, patch: JsonObject, prefix = ""): string {
  const lines = raw.trim().split("\n");
  const last = asRecord(capturedJsonParse(lines.pop() ?? ""));
  if (last?.type !== "result") throw new Error("recording does not end on result");
  const added = prefix === "" ? [] : [prefix];
  return `${[...lines, ...added, JSON.stringify({ ...last, ...patch })].join("\n")}\n`;
}

function answered(message: AssistantMessage): Message[] {
  return message.content
    .filter((block) => block.type === "toolCall")
    .map((block) => ({
      role: "toolResult",
      toolCallId: block.id,
      toolName: block.name,
      content: [{ type: "text", text: "contents" }],
      isError: false,
      timestamp: 0,
    }));
}

function readLaunch(home: string): Launch {
  const launch: Launch = { argv: [], env: {}, stdin: [], cwd: "" };
  const rows = readFileSync(join(home, "launch.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => asRecord(capturedJsonParse(line)) ?? {});
  const last = rows.findLast((row) => Array.isArray(row.argv))?.pid;
  for (const row of rows.filter(({ pid }) => pid === last)) {
    if (isString(row.cwd)) launch.cwd = row.cwd;
    if (isString(row.secret)) launch.secret = row.secret;
    if (Array.isArray(row.argv)) launch.argv = row.argv.filter(isString);
    launch.env = asRecord(row.env) ?? launch.env;
    const sent = asRecord(row.stdin);
    if (sent !== null) launch.stdin.push(sent);
  }
  return launch;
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

function sandbox(
  options: Partial<Omit<ClaudeOptions, "home">> = {},
  account = "claude",
  replayName = TEXT,
  edit: (text: string) => string = (text) => text,
) {
  const id = `s-${String((seq += 1))}`;
  const home = mkdtempSync(join(root, `${id}-`));
  const [shutdown, signal] = [new AbortController(), new AbortController()];
  lay(home, { "launch.jsonl": "", "usage.jsonl": "" });
  const replay = (name = TEXT, mutate: (text: string) => string = (text) => text) =>
    writeFileSync(join(home, "replay.jsonl"), mutate(readFileSync(join(FIXTURES, name), "utf8")));
  replay(replayName, edit);
  const provider = claudeProvider(
    { executable, compaction: { window: SWEEP_COMPACT_WINDOW }, home, shutdown: shutdown.signal, ...options },
    account,
  );
  return {
    id,
    home,
    shutdown,
    signal,
    provider,
    replay,
    usage: (row: JsonObject) => writeFileSync(join(home, "usage.jsonl"), `${JSON.stringify(row)}\n`),
    launched: () => readLaunch(home),
    launches: () =>
      readFileSync(join(home, "launch.jsonl"), "utf8")
        .split("\n")
        .filter((line) => line.includes('"argv"')).length,
    turn: (
      messages: Message[],
      extra: {
        model?: Model<Api>;
        reasoning?: ThinkingLevel;
        sessionId?: string | undefined;
        apiKey?: string | undefined;
        signal?: AbortSignal;
      } = {},
    ) => {
      const target = extra.model ?? provider.getModels().find((entry) => entry.id === haiku.id) ?? haiku;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`the turn stalled past ${String(STALL_MS)} ms`)), STALL_MS);
      });
      const result = provider
        .streamSimple(target, ctx(messages), {
          ...keyIfDefined("sessionId", "sessionId" in extra ? extra.sessionId : id),
          ...keyIfDefined("apiKey", "apiKey" in extra ? extra.apiKey : "token"),
          signal: extra.signal ?? signal.signal,
          ...keyIfDefined("reasoning", extra.reasoning),
        })
        .result();
      return Promise.race([result, stalled]).finally(() => clearTimeout(timer));
    },
  };
}

describe.concurrent("Claude provider validation", () => {
  it("validates account ids, compaction window bounds, and long-context clamping", () => {
    expect([servedByClaude("claude"), servedByClaude("claude-api"), servedByClaude("openai-codex")]).toEqual([
      true,
      true,
      false,
    ]);
    expect(claudeCompactionMode("off", haiku.id)).toBe("off");
    expect(claudeCompactionMode({ window: 200_000 }, haiku.id)).toBe("autoCompactWindow=200000");
    expect(claudeCompactionMode({ window: 1_000_000 }, opus.id)).toBe("autoCompactWindow=1000000");
    expect(() => claudeCompactionMode({ window: 200_001 }, haiku.id)).toThrow("clamped");
    expect(() => claudeProvider({ executable, compaction: "off", home: root }, "claude-max")).toThrow(
      "claude-max",
    );
    for (const bad of [99_999, 1_000_001]) {
      expect(() => claudeProvider({ executable, compaction: { window: bad }, home: root })).toThrow(
        "100000 to 1000000",
      );
    }
    for (const ok of [100_000, 1_000_000]) {
      expect(() => claudeProvider({ executable, compaction: { window: ok }, home: root })).not.toThrow();
    }
  });
});

describe.concurrent("Claude SDK launch surface", () => {
  it("launches Claude Code with account credentials, cwd, effort, tools, compaction, and cacheTtl", async () => {
    const workspace = mkdtempSync(join(root, "cwd-"));
    const cases: readonly [
      Partial<Omit<ClaudeOptions, "home">>,
      string,
      Model<Api>,
      ThinkingLevel | undefined,
      readonly [
        string,
        string | undefined,
        string,
        string | null,
        string,
        string | undefined,
        string | undefined,
        string | undefined,
      ],
    ][] = [
      [
        { cacheTtl: "1h" },
        "claude",
        opus,
        "xhigh",
        [
          `${opus.id}[1m]`,
          "xhigh",
          "WebSearch",
          null,
          "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
          "300000",
          undefined,
          "1h",
        ],
      ],
      [
        { compaction: "off", webSearch: false, cwd: workspace, cacheTtl: "5m" },
        "claude-api",
        haiku,
        "xhigh",
        [haiku.id, "max", "", workspace, "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", undefined, "1", "5m"],
      ],
      [
        {},
        "claude",
        haiku,
        undefined,
        [
          haiku.id,
          undefined,
          "WebSearch",
          null,
          "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
          "300000",
          undefined,
          undefined,
        ],
      ],
    ];
    for (const [
      opts,
      account,
      chosen,
      reasoning,
      [expModel, expEffort, expTools, expCwd, expKey, expWin, expOff, expTtl],
    ] of cases) {
      const box = sandbox(opts, account);
      try {
        const model = box.provider.getModels().find((entry) => entry.id === chosen.id) ?? chosen;
        expect(
          (await box.turn([OPENING], { model, ...keyIfDefined("reasoning", reasoning) })).errorMessage,
        ).toBeUndefined();
        const launch = box.launched();
        expect([
          flag(launch, "--model"),
          flag(launch, "--effort"),
          flag(launch, "--tools"),
          flag(launch, "--permission-mode"),
        ]).toEqual([expModel, expEffort, expTools, "bypassPermissions"]);
        expect(flag(launch, "--thinking-display")).toBe(reasoning === undefined ? undefined : "summarized");
        for (const arg of [
          ..."--allow-dangerously-skip-permissions --strict-mcp-config --include-partial-messages".split(" "),
          ..."--setting-sources= --no-session-persistence".split(" "),
        ]) {
          expect(launch.argv).toContain(arg);
        }
        expect(launch.env.CLAUDE_CODE_PROJECT_DIR_NAME).toBe(CLAUDE_PROJECT_DIR);
        expect(realpathSync.native(launch.cwd)).toBe(realpathSync.native(expCwd ?? box.home));
        const init = asRecord(
          launch.stdin.find((line) => asRecord(line.request)?.subtype === "initialize")?.request,
        );
        expect(init).toMatchObject({
          systemPrompt: ["You are a solver."],
          systemPromptSnapshot: false,
          skills: [],
          sdkMcpServers: ["custom-tools"],
          toolAliases: { read: "mcp__custom-tools__read" },
        });
        expect(launch.stdin.find((line) => line.type === "user")?.client_composed).toBe(true);
        expect(init?.appendSystemPrompt).toBeUndefined();
        expect(launch.env).toMatchObject({
          HOME: box.home,
          CLAUDE_CONFIG_DIR: join(box.home, "claude-config"),
          [expKey]: "3",
          ENABLE_CLAUDEAI_MCP_SERVERS: "0",
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        });
        expect(launch.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
        expect(launch.env.ANTHROPIC_API_KEY).toBeUndefined();
        expect(launch.secret).toBe("token");
        expect([
          launch.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW,
          launch.env.DISABLE_AUTO_COMPACT,
          launch.env.CLAUDE_CODE_PROMPT_CACHE_TTL,
        ]).toEqual([expWin, expOff, expTtl]);
      } finally {
        box.shutdown.abort();
      }
    }

    const crash = sandbox({}, "claude");
    try {
      writeFileSync(join(crash.home, "stderr-crash"), "1");
      const failed = await crash.turn([OPENING]);
      expect(failed.errorMessage).toContain("stderr:");
      expect(failed.errorMessage).toContain("auth failed for [redacted]: detail-42");
      expect(failed.errorMessage).not.toContain("token");
    } finally {
      crash.shutdown.abort();
    }
  });
});

describe.concurrent("Claude turn protocol and provider error mapping", () => {
  it("handles parallel tool calls, continuation, compaction diagnostics, and ignores synthetic turns", async () => {
    const asks = (id: string) => (text: string) =>
      `${JSON.stringify({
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
      })}\n${text}`;
    const [before, after] = ["toolu_01NGPi3nrvstMqcxUMzqUBzc", "toolu_01JCvqboLqcpnctFBRKBBszp"];
    const box = sandbox({}, "claude", PARALLEL, asks(before));
    try {
      const first = await box.turn([OPENING], { reasoning: "high" });
      expect([first.stopReason, first.responseModel]).toEqual(["toolUse", "claude-haiku-4-5-20251001"]);
      expect(first.usage.output).toBeGreaterThan(0);
      expect(first.content.filter((b) => b.type === "toolCall").map((b) => b.name)).toEqual([
        "read",
        "read",
        "read",
      ]);
      const second = await box.turn([OPENING, first, ...answered(first)]);
      expect(second.stopReason).toBe("stop");
      box.replay(TEXT, asks(after));
      const done: Message = { role: "user", content: "Done", timestamp: 0 };
      expect((await box.turn([OPENING, first, ...answered(first), second, done])).stopReason).toBe("stop");
      expect(box.launches()).toBe(1);
      const replies = () => box.launched().stdin.filter((line) => line.type === "control_response");
      while (replies().length < 2) await Bun.sleep(5);
      expect(replies()).toMatchObject(
        [before, after].map((id) => ({
          response: {
            request_id: id,
            response: { mcp_response: { id, result: { content: [{ type: "text", text: "contents" }] } } },
          },
        })),
      );
      expect(
        box
          .launched()
          .stdin.filter((line) => line.type === "user")
          .map((line) => [line.priority ?? null, asRecord(line.message)?.content]),
      ).toEqual([
        [null, "Read the three files."],
        [null, "Done"],
      ]);
    } finally {
      box.shutdown.abort();
    }

    const cancelled = sandbox(
      {},
      "claude",
      PARALLEL,
      (text) => `${text.trim().split("\n").slice(0, -1).join("\n")}\n`,
    );
    try {
      const first = await cancelled.turn([OPENING]);
      const pending = cancelled.turn([
        OPENING,
        first,
        ...answered(first),
        { role: "user", content: "Steer", timestamp: 0 },
      ]);
      cancelled.signal.abort();
      expect((await pending).stopReason).toBe("aborted");
    } finally {
      cancelled.shutdown.abort();
    }

    const steered = sandbox({}, "claude", PARALLEL);
    try {
      const first = await steered.turn([OPENING]);
      steered.replay(TEXT);
      const second = await steered.turn([
        OPENING,
        first,
        ...answered(first),
        { role: "user", content: "Steer one", timestamp: 0 },
        { role: "user", content: [{ type: "text", text: "Steer two" }], timestamp: 0 },
      ]);
      expect(second.stopReason).toBe("stop");
      const third = await steered.turn([
        OPENING,
        first,
        ...answered(first),
        second,
        { role: "user", content: "Final one", timestamp: 0 },
        { role: "user", content: [{ type: "text", text: "Final two" }], timestamp: 0 },
      ]);
      expect(third.stopReason).toBe("stop");
      expect(
        steered
          .launched()
          .stdin.filter((line) => line.type === "user")
          .map((line) => [line.priority ?? null, asRecord(line.message)?.content]),
      ).toEqual([
        [null, "Read the three files."],
        ["next", "Steer one\n\nSteer two"],
        [null, "Final one\n\nFinal two"],
      ]);
    } finally {
      steered.shutdown.abort();
    }

    const oneTool = (text: string) =>
      text
        .split("\n")
        .filter(
          (line) =>
            !/"index":[23]\b|toolu_01NGPi3nrvstMqcxUMzqUBzc|toolu_01JCvqboLqcpnctFBRKBBszp/u.test(line),
        )
        .join("\n");
    const single = sandbox({}, "claude", PARALLEL, oneTool);
    try {
      const first = await single.turn([OPENING]);
      expect(answered(first)).toHaveLength(1);
      single.replay(TEXT);
      const steer: Message = { role: "user", content: "Steer alone", timestamp: 0 };
      const second = await single.turn([OPENING, first, ...answered(first), steer]);
      expect(second.stopReason).toBe("stop");
      const done: Message = { role: "user", content: "Done", timestamp: 0 };
      expect((await single.turn([OPENING, first, ...answered(first), steer, second, done])).stopReason).toBe(
        "stop",
      );
      expect(
        single
          .launched()
          .stdin.filter((line) => line.type === "user")
          .map((line) => [line.priority ?? null, asRecord(line.message)?.content]),
      ).toEqual([
        [null, "Read the three files."],
        ["next", "Steer alone"],
        [null, "Done"],
      ]);
    } finally {
      single.shutdown.abort();
    }

    const compact = JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { pre_tokens: 180_000, duration_ms: 2500 },
    });
    const synth = JSON.stringify({
      type: "assistant",
      parent_tool_use_id: null,
      message: { model: "<synthetic>", content: [{ type: "text", text: "ignore" }], usage: {} },
    });
    const internalTool = [
      JSON.stringify({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          model: "claude-haiku-4-5-20251001",
          content: [{ type: "tool_use", id: "toolu_internal", name: "WebSearch", input: { q: "x" } }],
          usage: {
            input_tokens: 5,
            cache_creation_input_tokens: 100,
            cache_read_input_tokens: 2,
            output_tokens: 12,
            cache_creation: { ephemeral_1h_input_tokens: 100 },
          },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: {
            input_tokens: 5,
            cache_creation_input_tokens: 100,
            cache_read_input_tokens: 2,
            output_tokens: 12,
            output_tokens_details: { thinking_tokens: 4 },
          },
        },
      }),
      JSON.stringify({ type: "stream_event", event: { type: "message_stop" } }),
    ].join("\n");
    const compacted = sandbox({}, "claude", TEXT, (raw) => `${compact}\n${synth}\n${internalTool}\n${raw}`);
    try {
      const out = await compacted.turn([OPENING]);
      expect(out.stopReason).toBe("stop");
      expect(out.diagnostics).toEqual([
        expect.objectContaining({ type: CLAUDE_COMPACTED, details: { tokensBefore: 180_000, seconds: 2.5 } }),
        expect.objectContaining({
          type: NATIVE_TOOL,
          details: {
            toolCallId: "toolu_internal",
            tool: "WebSearch",
            args: { q: "x" },
            isError: false,
            unfinished: true,
            text: "no result before the turn ended",
            ms: null,
          },
        }),
      ]);
      expect(out.content.some((part) => part.type === "text" && part.text.includes("ignore"))).toBe(false);
      expect(out.usage).toMatchObject({
        input: 15,
        output: 59,
        cacheRead: 2,
        cacheWrite: 10_188,
        cacheWrite1h: 10_188,
        reasoning: 43,
      });
      const expected = calculateCost(haiku, { ...out.usage, cost: { ...EMPTY_COST } });
      for (const field of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
        expect(out.usage.cost[field]).toBeCloseTo(expected[field], 12);
      }
    } finally {
      compacted.shutdown.abort();
    }
  });

  it("forwards a new steer without replaying the opening after a provider wait", async () => {
    const box = sandbox({}, "claude", TEXT, (raw) =>
      patchLast(raw, { is_error: true, result: "usage limit (limit reached|9999999999)" }),
    );
    try {
      expect((await box.turn([OPENING])).stopReason).toBe("error");
      box.replay(TEXT);
      const steer: Message = { role: "user", content: "Background Examiner finished.", timestamp: 1 };
      expect((await box.turn([OPENING, steer])).stopReason).toBe("stop");
      expect(box.launches()).toBe(1);
      expect(
        box
          .launched()
          .stdin.filter((line) => line.type === "user")
          .map((line) => asRecord(line.message)?.content),
      ).toEqual(["Read the three files.", "Background Examiner finished."]);
    } finally {
      box.shutdown.abort();
    }
  });

  it("continues a rate-limited Builder on the original Claude query without spending its last turn", async () => {
    const limit = JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.now() / 1000) + 60 },
    });
    const compact = JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { pre_tokens: 180_000, duration_ms: 2500 },
    });
    const box = sandbox({}, "claude", TEXT, (raw) =>
      patchLast(raw, { is_error: true, result: "limited" }, `${compact}\n${limit}`),
    );
    const log = join(box.home, "log.jsonl");
    let compacted = 0;
    const turns: AssistantMessage[] = [];
    const waits: string[] = [];
    try {
      const result = await runAgent({
        models: () => modelsWith(box.provider),
        id: box.id,
        model: opus,
        effort: "medium",
        system: "Build a harness.",
        opening: "Begin.",
        tools: [],
        turns,
        most: 1,
        stops: [],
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
      expect(result.crash).toBeNull();
      expect(waits).toHaveLength(1);
      expect(compacted).toBe(1);
      expect(read(log).filter(({ kind }) => kind === "build.compacted")).toHaveLength(1);
      expect(waits[0]).toContain("limit reached|");
      expect(turns.map(({ stopReason }) => stopReason)).toEqual(["stop"]);
      expect(box.launches()).toBe(1);
      expect(
        box
          .launched()
          .stdin.filter((line) => line.type === "user")
          .map((line) => asRecord(line.message)?.content),
      ).toEqual(["Begin.", "Continue."]);
    } finally {
      box.shutdown.abort();
    }
  });

  it("maps refusal, rate-limit error, and non-success subtypes to provider errors", async () => {
    const limit = (status: "allowed" | "rejected") =>
      JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status, resetsAt: 1_700_000_000 } });
    const cases: readonly (readonly [(raw: string) => string, string])[] = [
      [(raw) => raw.replaceAll('"stop_reason":"end_turn"', '"stop_reason":"refusal"'), "refusal"],
      [
        (raw) => patchLast(raw, { is_error: true, result: "limited" }, limit("rejected")),
        "limit reached|1700000000",
      ],
      [
        (raw) => patchLast(raw, { subtype: "error_max_turns", errors: ["cap hit"] }, limit("allowed")),
        "error_max_turns: cap hit",
      ],
    ];
    for (const [mutate, expected] of cases) {
      const box = sandbox({}, "claude", TEXT, mutate);
      try {
        const failed = await box.turn([OPENING]);
        expect(failed.stopReason).toBe("error");
        expect(failed.errorMessage).toContain(expected);
        expect(failed.errorMessage?.includes("limit reached|")).toBe(expected.includes("limit reached|"));
        const again = await box.turn([OPENING, failed, { role: "user", content: "Again.", timestamp: 0 }]);
        expect(again.errorMessage?.includes("no live Claude Code query")).toBe(
          !expected.includes("limit reached|"),
        );
      } finally {
        box.shutdown.abort();
      }
    }
  });
});

describe.concurrent("Claude pre-turn guards, interrupts, and quiet timeouts", () => {
  it("enforces pre-turn guards, concurrent-turn refusal, and quiet timeouts", async () => {
    const box = sandbox();
    try {
      expect((await box.turn([OPENING], { sessionId: undefined })).errorMessage).toContain("sessionId");
      expect((await box.turn([OPENING], { apiKey: undefined })).errorMessage).toContain("OAuth token");
      const aborted = new AbortController();
      aborted.abort();
      expect((await box.turn([OPENING], { signal: aborted.signal })).stopReason).toBe("aborted");
      const prior: AssistantMessage = {
        role: "assistant",
        content: [{ type: "text", text: "prior" }],
        api: haiku.api,
        provider: haiku.provider,
        model: haiku.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: EMPTY_COST },
        stopReason: "stop",
        timestamp: 0,
      };
      expect((await box.turn([OPENING, prior])).errorMessage).toContain("no live Claude Code query");
      expect((await box.turn([])).errorMessage).toContain("no user message to open the query with");
      const emptyImage = { type: "image", data: "", mimeType: "image/png" } as const;
      expect(
        (await box.turn([{ role: "user", content: [emptyImage], timestamp: 0 }])).errorMessage,
      ).toContain("non-empty jpeg, png, gif, or webp image");
      const badMime = { type: "image", data: "AAAA", mimeType: "image/bmp" } as const;
      expect((await box.turn([{ role: "user", content: [badMime], timestamp: 0 }])).errorMessage).toContain(
        "non-empty jpeg, png, gif, or webp image",
      );
      expect(
        (
          await box.turn([
            OPENING,
            { ...prior, content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a" } }] },
            {
              role: "toolResult",
              toolCallId: "tc1",
              toolName: "read",
              content: [{ type: "text", text: "ok" }],
              isError: false,
              timestamp: 0,
            },
          ])
        ).errorMessage,
      ).toContain("no live Claude Code query");
      box.shutdown.abort();
      expect((await box.turn([OPENING])).stopReason).toBe("aborted");
      expect(box.launches()).toBe(0);
    } finally {
      box.shutdown.abort();
    }

    const left = sandbox();
    writeFileSync(join(left.home, "leave"), "");
    expect((await left.turn([OPENING])).errorMessage).toBe("Claude Code ended the query without a result");

    const vision = sandbox({ compaction: "off", webSearch: false });
    vision.replay(TEXT);
    try {
      const pngBase64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const reply = await vision.turn([
        {
          role: "user",
          content: [
            { type: "text", text: "Inspect this figure." },
            { type: "image", data: pngBase64, mimeType: "image/png" },
          ],
          timestamp: 0,
        },
      ]);
      expect(reply.stopReason).toBe("stop");
      const sent = vision.launched().stdin.find((frame) => frame.type === "user");
      const content = asRecord(sent?.message)?.content;
      expect(content).toEqual([
        { type: "text", text: "Inspect this figure." },
        { type: "image", source: { type: "base64", media_type: "image/png", data: pngBase64 } },
      ]);
    } finally {
      vision.shutdown.abort();
    }

    const silent = sandbox(
      { compaction: "off", quiet: 3000 },
      "claude",
      TEXT,
      (raw) => `${raw.trim().split("\n").slice(0, -1).join("\n")}\n`,
    );
    try {
      const first = silent.turn([OPENING]);
      expect((await silent.turn([OPENING])).errorMessage).toContain("already has a turn in flight");
      const timedOut = await first;
      expect(timedOut.stopReason).toBe("error");
      expect(Number(timedOut.errorMessage?.match(/[\d.]+/u)?.[0])).toBeCloseTo(3000 / 60_000, 6);
      silent.replay(TEXT);
      expect(
        (await silent.turn([OPENING, timedOut, { role: "user", content: "Again.", timestamp: 0 }]))
          .stopReason,
      ).toBe("error");
      expect(silent.launches()).toBe(1);
    } finally {
      silent.shutdown.abort();
    }
  });
});

describe.concurrent("Claude post-toolUse aborts and active request interrupts", () => {
  it("keeps the query open across post-toolUse aborts and interrupts active requests cleanly", async () => {
    const keep = sandbox({}, "claude", PARALLEL);
    try {
      const first = await keep.turn([OPENING]);
      keep.signal.abort();
      expect(
        (await keep.turn([OPENING, first, ...answered(first)], { signal: new AbortController().signal }))
          .stopReason,
      ).toBe("stop");
      expect(keep.launches()).toBe(1);
      expect(keep.launched().stdin.some((sent) => asRecord(sent.request)?.subtype === "interrupt")).toBe(
        false,
      );
    } finally {
      keep.shutdown.abort();
    }

    const script = join(root, "interrupt-cli.ts");
    writeFileSync(
      script,
      readFileSync(FAKE, "utf8").replace(
        'if (message.type === "control_request") {',
        'if (message.type === "control_request" && JSON.parse(line).request.subtype === "interrupt") { process.stdout.write(readFileSync(join(home, "interrupted.jsonl"), "utf8")); }\nif (message.type === "control_request") {',
      ),
    );
    const interruptCli = join(root, "claude-interrupt");
    writeFileSync(interruptCli, `#!/bin/sh\nexec '${runtimeProcess.execPath}' '${script}' "$@"\n`, {
      mode: 0o755,
    });
    const rawLines = readFileSync(join(FIXTURES, TEXT), "utf8").trim().split("\n");
    const resultLine = rawLines.pop() ?? "";
    const box = sandbox(
      { executable: interruptCli, compaction: "off" },
      "claude",
      TEXT,
      () => `${rawLines.join("\n")}\n`,
    );
    writeFileSync(join(box.home, "interrupted.jsonl"), `${resultLine}\n`);
    try {
      const pending = box.turn([OPENING]);
      const deadline = Date.now() + 2000;
      while (
        !readFileSync(join(box.home, "launch.jsonl"), "utf8").includes('"type":"user"') &&
        Date.now() < deadline
      ) {
        await Bun.sleep(10);
      }
      box.signal.abort();
      const first = await pending;
      expect(first.stopReason).toBe("aborted");
      box.replay(TEXT);
      expect(
        (
          await box.turn([OPENING, first, { role: "user", content: "Again.", timestamp: 0 }], {
            signal: new AbortController().signal,
          })
        ).stopReason,
      ).toBe("stop");
      expect(box.launches()).toBe(1);
    } finally {
      box.shutdown.abort();
    }
  });
});

describe.concurrent("Claude spend ledger and live spend", () => {
  it("reads served-model ledgers, drops stale results, and drains resultAtClose on shutdown", async () => {
    const box = sandbox({}, "claude", TEXT, (raw) =>
      patchLast(raw, {
        total_cost_usd: 0.75,
        modelUsage: {
          "claude-haiku-4-5-20251001": {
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

    const multi = sandbox({}, "claude", TEXT, (raw) =>
      patchLast(raw, {
        total_cost_usd: 0.1,
        modelUsage: { "claude-haiku-4-5": { ...ZERO_USAGE, inputTokens: 1, costUSD: 0.1 } },
      }),
    );
    const t1 = await multi.turn([OPENING]);
    multi.replay(TEXT, (raw) =>
      patchLast(raw, {
        total_cost_usd: 0.3,
        modelUsage: { "claude-haiku-4-5": { ...ZERO_USAGE, inputTokens: 3, costUSD: 0.3 } },
      }),
    );
    await multi.turn([OPENING, t1, { role: "user", content: "Again.", timestamp: 0 }]);
    multi.shutdown.abort();
    expect((await claudeLedger(multi.id))?.reported).toBe(0.3);

    const midTool = sandbox({}, "claude", PARALLEL);
    expect((await midTool.turn([OPENING])).stopReason).toBe("toolUse");
    midTool.shutdown.abort();
    expect((await claudeLedger(midTool.id))?.reported).toBeCloseTo(0.0056776, 10);
  });
});

describe.concurrent("Claude live spend via claudeSpendNow", () => {
  it("reads live spend via claudeSpendNow and ignores malformed or unanswered usage replies", async () => {
    const valid = sandbox();
    try {
      valid.usage({
        session: {
          total_cost_usd: 0.75,
          model_usage: {
            "claude-haiku-4-5-20251001": {
              ...ZERO_USAGE,
              inputTokens: 41_000,
              costUSD: 0.75,
              canonicalModel: "claude-haiku-4-5",
            },
          },
        },
      });
      let readNow: (() => Promise<Spent>) | undefined;
      let spent: Spent | undefined;
      const sat = await runAgent({
        models: () => modelsWith(valid.provider),
        id: valid.id,
        model: haiku,
        effort: "medium",
        system: "An examiner.",
        opening: "Begin.",
        tools: [],
        turns: [],
        stops: [],
        spending: (reader) => {
          readNow = reader;
        },
        next: async () => {
          spent = await readNow?.();
          return null;
        },
      });
      expect(sat.crash).toBeNull();
      const init = valid.launched().stdin.find((line) => asRecord(line.request)?.subtype === "initialize");
      expect(asRecord(init?.request)?.sdkMcpServers).toBeUndefined();
      const asked = valid.launched().stdin.find((line) => asRecord(line.request)?.subtype === "get_usage");
      expect(asRecord(asked?.request)).toMatchObject({ skip_behaviors: true });
      expect(spent?.billed).toBeCloseTo((haiku.cost.input * 41_000) / 1_000_000, 10);
      expect(await claudeSpendNow("no-such-session")).toBeNull();
    } finally {
      valid.shutdown.abort();
    }

    for (const bad of [
      { error: "unsupported" },
      {},
      { silent: true },
      { session: { total_cost_usd: 1, model_usage: { m: { input_tokens: 1 } } } },
    ] as const) {
      const box = sandbox({ compaction: "off", quiet: 120 });
      try {
        box.usage(bad);
        await box.turn([OPENING]);
        expect(await claudeSpendNow(box.id)).toBeNull();
      } finally {
        box.shutdown.abort();
      }
    }
  });
});

describe.concurrent("Claude seat home claim lifecycle", () => {
  it("claims and releases a generated seat home even when Claude Code outlives close on darwin", async () => {
    const there = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
    const runSeated = async (outlive: "yes" | "no") => {
      let [made, held] = ["", false];
      const sat = await runAgent({
        models: (own, closing) => {
          made = own;
          writeFileSync(join(own, "replay.jsonl"), readFileSync(join(FIXTURES, TEXT), "utf8"));
          if (outlive === "yes") writeFileSync(join(own, "outlive"), "");
          return modelsWith(
            claudeProvider({
              executable,
              compaction: { window: SWEEP_COMPACT_WINDOW },
              home: own,
              shutdown: closing,
            }),
          );
        },
        id: `seat-${String((seq += 1))}`,
        model: haiku,
        effort: "medium",
        system: "An examiner.",
        opening: "Begin.",
        tools: [],
        turns: [],
        stops: [],
        next: async () => {
          held = claimed(made);
          return null;
        },
      });
      expect(sat.crash).toBeNull();
      return { made, held };
    };
    const clean = await runSeated("no");
    expect(clean.held).toBe(true);
    expect([clean.made, `${clean.made}.owner`].map(there)).toEqual([false, false]);
    if (runtimeProcess.platform === "darwin") {
      const lingering = await runSeated("yes");
      await Bun.sleep(1200);
      expect(there(lingering.made)).toBe(false);
    }
  });
});

describe.concurrent("Claude SDK transcript persistence and turn-k forking", () => {
  const sid = "11111111-2222-3333-4444-555555555555";
  const row = (type: string, uuid: string, extra: JsonObject = {}) =>
    JSON.stringify({ type, uuid, sessionId: sid, ...extra });
  const assistant = (uuid: string, id: string, content: JsonObject[], extra: JsonObject = {}) =>
    row("assistant", uuid, { message: { id, model: "claude-opus-5-5", content }, ...extra });
  const transcript = `${[
    row("user", "u0", { message: { role: "user", content: "Open." } }),
    assistant("a1-think", "msg_1", [{ type: "thinking", thinking: "hmm" }]),
    assistant("a1-tool", "msg_1", [{ type: "tool_use", id: "tu_1", name: "mcp__custom-tools__bash" }]),
    row("user", "u1-res", {
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }] },
    }),
    row("attachment", "att-1"),
    assistant("00000000-0000-4000-8000-000000000038", "msg_2", [{ type: "text", text: "Done." }]),
  ].join("\n")}\n`;

  it("resumes after delayed Claude writes across consecutive handovers and a silent review", async () => {
    const dir = mkdtempSync(join(root, "handover-"));
    const seat = "practice-auditor";
    const delivered: string[] = [];
    for (const offset of [0, 1, 2, 3]) {
      const home = mkdtempSync(join(dir, "model-"));
      const id = `note-${String(offset)}`;
      const input = { to: "both", message: id };
      const silent = offset === 2;
      const block = silent
        ? { type: "text", text: "No further findings." }
        : { type: "tool_use", id, name: "mcp__custom-tools__send_message", input };
      const call = {
        type: "assistant",
        uuid: id,
        sessionId: sid,
        message: { id, model: haiku.id, content: [block], usage: {} },
      };
      const stream = (type: string, delta?: JsonObject) =>
        JSON.stringify({ type: "stream_event", session_id: sid, event: { type, delta, usage: {} } });
      writeFileSync(
        join(home, "replay.jsonl"),
        [
          JSON.stringify({ ...call, parent_tool_use_id: null, session_id: sid }),
          stream("message_delta", { stop_reason: silent ? "end_turn" : "tool_use" }),
          stream("message_stop"),
          JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: sid,
            modelUsage: {},
            total_cost_usd: 0.25,
          }),
          "",
        ].join("\n"),
      );
      writeFileSync(join(home, "delayed.jsonl"), `${JSON.stringify(call)}\n`);
      const send = sendMessage(["both"], "Finish the audit", (message) => {
        delivered.push(message);
      });
      const result = await runAgent({
        id: seat,
        home,
        models: (_, shutdown) =>
          modelsWith(
            claudeProvider({ home, executable, shutdown, compaction: "off", persist: { dir, seat } }),
          ),
        persistence: { dir: join(dir, "pi"), offset, elapsed: () => 0 },
        model: haiku,
        effort: "medium",
        system: "Review practice.",
        opening: `Review ${id}`,
        tools: [send],
        turns: [],
        stops: [],
        over: () => delivered.includes(id),
      });
      expect(result.crash).toBeNull();
      expect(result.spent.reportedCost).toBe(offset === 0 ? 0.25 : null);
      const saved = transcriptTurns(readFileSync(join(dir, `${seat}.jsonl`), "utf8"));
      expect(saved.turns.map((t) => t.open)).toEqual([
        ...Array.from({ length: offset }, () => []),
        silent ? [] : [id],
      ]);
      expect(saved.lines.filter((line) => line.includes('"tool_result"'))).toHaveLength(
        delivered.length - Number(!silent),
      );
      expect(saved.lines.join("")).not.toContain("the query was closed");
      expect(flag(readLaunch(home), "--resume")).toBe(offset === 0 ? undefined : sid);
    }
    expect(delivered).toEqual(["note-0", "note-1", "note-3"]);
  });

  it("persists under CLAUDE_CODE_PROJECT_DIR_NAME, forks cleanly, and fails a turn it cannot save", async () => {
    const withSid = (raw: string) => raw.replaceAll(/"session_id":"[^"]+"/gu, `"session_id":"${sid}"`);
    const persistDir = mkdtempSync(join(root, "persist-"));
    const writer = sandbox(
      { compaction: "off", persist: { dir: persistDir, seat: "x-1" } },
      "claude",
      TEXT,
      withSid,
    );
    const projectDir = join(writer.home, "claude-config", "projects", CLAUDE_PROJECT_DIR);
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, `${sid}.jsonl`), transcript);
    const sandboxedPrior = writer.turn([OPENING]);
    try {
      await sandboxedPrior;
      const launch = writer.launched();
      expect(launch.argv).not.toContain("--no-session-persistence");
      expect(launch.env.CLAUDE_CODE_PROJECT_DIR_NAME).toBe(CLAUDE_PROJECT_DIR);
      expect(readFileSync(join(persistDir, "x-1.jsonl"), "utf8")).toBe(transcript);
    } finally {
      writer.shutdown.abort();
    }

    const resume = sandbox(
      { compaction: "off", persist: { dir: persistDir, seat: "x-1" } },
      "claude",
      TEXT,
      withSid,
    );
    try {
      const prior: AssistantMessage = { ...(await sandboxedPrior), responseId: "msg_2" };
      const result = await resume.turn([
        OPENING,
        prior,
        { role: "user", content: "Carry on.", timestamp: 1 },
      ]);
      expect(result.stopReason).toBe("stop");
      const launch = resume.launched();
      expect(flag(launch, "--resume")).toBe(sid);
      expect(launch.argv).not.toContain("--fork-session");
      expect(launch.argv).not.toContain("--resume-session-at");
      expect(
        readFileSync(
          join(resume.home, "claude-config", "projects", CLAUDE_PROJECT_DIR, `${sid}.jsonl`),
          "utf8",
        ),
      ).toBe(transcript);
    } finally {
      resume.shutdown.abort();
    }

    writeFileSync(join(persistDir, "b-1.jsonl"), `${transcript.split("\n").slice(0, 3).join("\n")}\n`);
    const pending = sandbox(
      { compaction: "off", persist: { dir: persistDir, seat: "b-1" } },
      "claude",
      TEXT,
      withSid,
    );
    try {
      const prior: AssistantMessage = {
        ...(await sandboxedPrior),
        responseId: "msg_1",
        content: [{ type: "toolCall", id: "tu_1", name: "bash", arguments: {} }],
        stopReason: "toolUse",
      };
      const history = [
        OPENING,
        prior,
        ...answered(prior),
        { role: "user", content: "Continue.", timestamp: 1 } as const,
      ];
      const interrupted = sandbox(
        { compaction: "off", persist: { dir: persistDir, seat: "b-1" } },
        "claude",
        TEXT,
        (raw) => withSid(patchLast(raw, { is_error: true, result: "provider failed" })),
      );
      try {
        expect((await interrupted.turn(history)).stopReason).toBe("error");
        expect(readFileSync(join(persistDir, "b-1.jsonl"), "utf8")).not.toContain("tool_result");
      } finally {
        interrupted.shutdown.abort();
      }
      writeFileSync(join(pending.home, "delayed.jsonl"), `${transcript.trim().split("\n").at(-1)}\n`);
      const result = await pending.turn(history);
      expect(result.stopReason).toBe("stop");
      expect(asRecord(pending.launched().stdin.find((line) => line.type === "user")?.message)?.content).toBe(
        "Continue.",
      );
      const staged = readFileSync(
        join(pending.home, "claude-config", "projects", CLAUDE_PROJECT_DIR, `${sid}.jsonl`),
        "utf8",
      );
      expect(capturedJsonParse(staged.trim().split("\n").at(-2) ?? "")).toMatchObject({
        type: "user",
        sessionId: sid,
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
      expect(readFileSync(join(persistDir, "b-1.jsonl"), "utf8")).toBe(staged);
    } finally {
      pending.shutdown.abort();
    }

    const blocked = join(persistDir, "not-a-dir");
    writeFileSync(blocked, "file");
    const safeFail = sandbox(
      { compaction: "off", persist: { dir: blocked, seat: "x-bad" } },
      "claude",
      TEXT,
      withSid,
    );
    const badProject = join(safeFail.home, "claude-config", "projects", CLAUDE_PROJECT_DIR);
    mkdirSync(badProject, { recursive: true });
    writeFileSync(join(badProject, `${sid}.jsonl`), transcript);
    const turn = await safeFail.turn([OPENING]);
    expect(turn.stopReason).toBe("error");
    safeFail.shutdown.abort();
    expect(await claudeLedger(safeFail.id)).not.toBeNull();

    const childSid = "22222222-2222-3333-4444-555555555555";
    const withChildSid = (raw: string) =>
      raw.replaceAll(/"session_id":"[^"]+"/gu, `"session_id":"${childSid}"`);
    const forked = sandbox(
      {
        compaction: "off",
        fork: { transcript: join(persistDir, "x-1.jsonl"), atTurn: 1 },
        persist: { dir: persistDir, seat: "x-fork" },
      },
      "claude",
      TEXT,
      withChildSid,
    );
    const forkedProject = join(forked.home, "claude-config", "projects", CLAUDE_PROJECT_DIR);
    mkdirSync(forkedProject, { recursive: true });
    const childTranscript = transcript.replaceAll(sid, childSid);
    writeFileSync(join(forkedProject, `${childSid}.jsonl`), childTranscript);
    try {
      await forked.turn([{ role: "user", content: "Try non-uniform constraints.", timestamp: 0 }]);
      const launch = forked.launched();
      expect(launch.argv).toContain("--fork-session");
      expect(launch.stdin.map((line) => asRecord(line.request)?.systemPromptSnapshot)).toContain(false);
      expect([flag(launch, "--resume"), flag(launch, "--resume-session-at")]).toEqual([sid, "att-1"]);
      expect(launch.argv).not.toContain("--no-session-persistence");
      expect(launch.env.CLAUDE_CODE_PROJECT_DIR_NAME).toBe(CLAUDE_PROJECT_DIR);
      expect(existsSync(join(forkedProject, `${sid}.jsonl`))).toBe(true);
      expect(readFileSync(join(persistDir, "x-fork.jsonl"), "utf8")).toBe(childTranscript);
      expect(asRecord(launch.stdin.find((line) => line.type === "user")?.message)?.content).toBe(
        "Try non-uniform constraints.",
      );
    } finally {
      forked.shutdown.abort();
    }
  });

  it("records paired, errored, oversized, unfinished-on-error, quiet-timeout, and parallel calls that Claude Code answers itself, a host call with unreadable input among them", async () => {
    const searchTurn = (
      calls: readonly { readonly id: string; readonly query: string; readonly unread?: boolean }[],
      results: readonly {
        readonly id: string;
        readonly content: string | readonly { readonly type: "text"; readonly text: string }[];
        readonly isError?: boolean;
        readonly detached?: boolean;
      }[],
    ) =>
      [
        ...calls.flatMap(({ id, query, unread }) => [
          JSON.stringify({
            type: "assistant",
            parent_tool_use_id: null,
            message: {
              model: "claude-haiku-4-5-20251001",
              content: [
                unread === true
                  ? {
                      type: "tool_use",
                      id,
                      name: "mcp__custom-tools__read",
                      input: { __unparsedToolInput: query },
                    }
                  : { type: "tool_use", id, name: "WebSearch", input: { query } },
              ],
              usage: {
                input_tokens: 4,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
                output_tokens: 6,
              },
            },
          }),
          JSON.stringify({
            type: "stream_event",
            event: {
              type: "message_delta",
              delta: { stop_reason: "tool_use" },
              usage: { input_tokens: 4, output_tokens: 6 },
            },
          }),
          JSON.stringify({ type: "stream_event", event: { type: "message_stop" } }),
        ]),
        ...results.map(({ id, content, isError, detached }) =>
          JSON.stringify({
            type: "user",
            parent_tool_use_id: null,
            ...(detached === true ? { tool_use_result: { detachedToolCall: true } } : {}),
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: id,
                  content,
                  ...(isError === true ? { is_error: true } : {}),
                },
              ],
            },
          }),
        ),
      ].join("\n");

    const huge = "x".repeat(70 * 1024);
    const log = join(root, `native-search-${String((seq += 1))}.jsonl`);
    const turnOne = searchTurn(
      [
        { id: "ws-ok", query: "ICH E9 subgroup interaction guidance" },
        { id: "ws-err", query: "broken query" },
        { id: "ws-det", query: "USDA ERS county codes" },
        { id: "ws-big", query: "large result" },
        { id: "cut", query: '{"path": "a', unread: true },
      ],
      [
        { id: "ws-ok", content: "ICH E9 section 5.7 consistency" },
        { id: "ws-err", content: [{ type: "text", text: "rate limited" }], isError: true },
        { id: "ws-det", content: "detached placeholder", detached: true },
        { id: "ws-big", content: huge },
        { id: "cut", content: "invalid JSON", isError: true },
      ],
    );
    const began = performance.now();
    const box = sandbox({ compaction: "off" }, "claude", TEXT, (raw) => `${turnOne}\n${raw}`);
    try {
      const ran = await runAgent({
        models: () => modelsWith(box.provider),
        id: box.id,
        model: haiku,
        effort: "medium",
        system: "A solver.",
        opening: "Start.",
        tools: [
          hostTool({
            ...READ_TOOL,
            execute: async () => {
              throw new Error("a call with unreadable input reached the host");
            },
          }),
        ],
        turns: [],
        stops: [],
        trace: { log, of: "solve", as: () => "s-web" },
      });
      expect(ran.crash).toBeNull();
    } finally {
      box.shutdown.abort();
    }

    const events = read(log);
    const calls = callsOf(tracesIn(events), "solve");
    expect(calls).toHaveLength(5);
    expect(calls.at(-1)).toMatchObject({ callId: "cut", tool: "read", isError: true, text: "invalid JSON" });
    expect(calls.slice(0, 3).map((c) => [c.callId, c.turn, c.tool, c.args, c.isError, c.text])).toEqual([
      [
        "ws-ok",
        1,
        "WebSearch",
        { query: "ICH E9 subgroup interaction guidance" },
        false,
        "ICH E9 section 5.7 consistency",
      ],
      ["ws-err", 1, "WebSearch", { query: "broken query" }, true, "rate limited"],
      ["ws-det", 1, "WebSearch", { query: "USDA ERS county codes" }, false, "detached placeholder"],
    ]);
    expect(Buffer.byteLength(calls[3]?.text ?? "", "utf8")).toBe(64 * 1024);
    for (const c of calls) {
      expect(c.ms).toBeGreaterThanOrEqual(0);
      expect(c.ms).toBeLessThanOrEqual(performance.now() - began);
      expect(c.unfinished).toBe(false);
    }
    const firstTurnIdx = events.findIndex((e) => e.kind === "solve.turn" && e.data.turn === 1);
    const firstCallIdx = events.findIndex((e) => e.kind === "solve.call" && e.data.toolCallId === "ws-ok");
    expect(firstTurnIdx).toBeGreaterThanOrEqual(0);
    expect(firstCallIdx).toBeGreaterThan(firstTurnIdx);

    const openSearch = searchTurn([{ id: "ws-open", query: "hanging query" }], []);
    const errLog = join(root, `native-err-${String((seq += 1))}.jsonl`);
    const errBox = sandbox(
      { compaction: "off" },
      "claude",
      TEXT,
      (raw) => `${openSearch}\n${patchLast(raw, { is_error: true, result: "boom" })}`,
    );
    try {
      await runAgent({
        models: () => modelsWith(errBox.provider),
        id: errBox.id,
        model: haiku,
        effort: "medium",
        system: "A solver.",
        opening: "Start.",
        tools: [],
        turns: [],
        stops: [],
        trace: { log: errLog, of: "solve", as: () => "s-err" },
      });
    } finally {
      errBox.shutdown.abort();
    }
    expect(callsOf(tracesIn(read(errLog)), "solve")).toMatchObject([
      {
        callId: "ws-open",
        turn: 1,
        tool: "WebSearch",
        args: { query: "hanging query" },
        isError: false,
        unfinished: true,
        text: "no result before the turn ended",
        ms: null,
      },
    ]);

    const quietLog = join(root, `native-quiet-${String((seq += 1))}.jsonl`);
    const quietBox = sandbox({ compaction: "off", quiet: 1000 }, "claude", TEXT, () => `${openSearch}\n`);
    try {
      await runAgent({
        models: () => modelsWith(quietBox.provider),
        id: quietBox.id,
        model: haiku,
        effort: "medium",
        system: "A solver.",
        opening: "Start.",
        tools: [],
        turns: [],
        stops: [],
        trace: { log: quietLog, of: "solve", as: () => "s-quiet" },
      });
    } finally {
      quietBox.shutdown.abort();
    }
    expect(callsOf(tracesIn(read(quietLog)), "solve")).toMatchObject([
      {
        callId: "ws-open",
        turn: 1,
        tool: "WebSearch",
        args: { query: "hanging query" },
        isError: false,
        unfinished: true,
        text: "no result before the turn ended",
        ms: null,
      },
    ]);

    const mixedTurn = (name: string) =>
      [
        JSON.stringify({
          type: "assistant",
          parent_tool_use_id: null,
          message: {
            model: "claude-haiku-4-5-20251001",
            content: [
              { type: "tool_use", id: "ws-par", name, input: { query: "parallel search" } },
              { type: "tool_use", id: "mcp-par", name: "mcp__custom-tools__read", input: { path: "a.txt" } },
            ],
            usage: { input_tokens: 4, output_tokens: 6 },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { input_tokens: 4, output_tokens: 6 },
          },
        }),
        JSON.stringify({ type: "stream_event", event: { type: "message_stop" } }),
      ].join("\n");
    for (const tool of ["WebSearch", "bash", "mcp__custom-tools__no_such_tool"]) {
      const mixed = sandbox({ compaction: "off" }, "claude", TEXT, () => `${mixedTurn(tool)}\n`);
      try {
        const t1 = await mixed.turn([OPENING]);
        expect(t1.stopReason).toBe("toolUse");
        expect(t1.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []))).toEqual([
          "mcp-par",
        ]);
        expect(t1.diagnostics).toHaveLength(1);
        expect(t1.diagnostics?.[0]?.type).toBe(NATIVE_TOOL);
        expect(t1.diagnostics?.[0]?.details).toEqual({
          toolCallId: "ws-par",
          tool,
          args: { query: "parallel search" },
          isError: false,
          unfinished: true,
          text: "no result before the turn ended",
          ms: null,
        });
      } finally {
        mixed.shutdown.abort();
      }
    }
  });

  it("preserves degraded responseModel values across multi-message turns and records all distinct models", async () => {
    const degradedMsg = JSON.stringify({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        model: "claude-sonnet-4-8",
        content: [{ type: "text", text: "degraded prefix " }],
        usage: { input_tokens: 5, output_tokens: 3 },
      },
    });
    const matchedMsg = JSON.stringify({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        model: haiku.id,
        content: [{ type: "text", text: "matched suffix" }],
        usage: { input_tokens: 4, output_tokens: 2 },
      },
    });
    const tail = [
      JSON.stringify({
        type: "stream_event",
        event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "ok",
        total_cost_usd: 0.01,
        modelUsage: {},
      }),
    ].join("\n");

    const degradedFirst = sandbox(
      { compaction: "off" },
      "claude",
      TEXT,
      (raw) =>
        `${[raw.split("\n")[0], degradedMsg, matchedMsg, degradedMsg.replace("sonnet-4-8", "sonnet-4-7"), tail].join("\n")}\n`,
    );
    try {
      const turn = await degradedFirst.turn([OPENING]);
      expect(turn.responseModel).toBe("claude-sonnet-4-8");
      expect(turn.diagnostics).toEqual([
        expect.objectContaining({
          type: CLAUDE_RESPONSE_MODELS,
          details: { models: ["claude-sonnet-4-8", haiku.id, "claude-sonnet-4-7"] },
        }),
      ]);
    } finally {
      degradedFirst.shutdown.abort();
    }

    const degradedSecond = sandbox(
      { compaction: "off" },
      "claude",
      TEXT,
      (raw) => `${[raw.split("\n")[0], matchedMsg, degradedMsg, tail].join("\n")}\n`,
    );
    try {
      const turn = await degradedSecond.turn([OPENING]);
      expect(turn.responseModel).toBe("claude-sonnet-4-8");
      expect(turn.diagnostics).toEqual([
        expect.objectContaining({
          type: CLAUDE_RESPONSE_MODELS,
          details: { models: [haiku.id, "claude-sonnet-4-8"] },
        }),
      ]);
    } finally {
      degradedSecond.shutdown.abort();
    }
  });

  it("tolerates transcript flush delays past 2000ms under the 5000ms saveTurn backoff", async () => {
    const dir = mkdtempSync(join(root, "slow-flush-"));
    const slowSid = "33333333-3333-4333-8333-333333333333";
    const assistantUuid = "slow-turn-uuid";
    const replay = [
      JSON.stringify({
        type: "assistant",
        session_id: slowSid,
        uuid: assistantUuid,
        parent_tool_use_id: null,
        message: {
          id: "msg_slow",
          model: haiku.id,
          content: [{ type: "text", text: "persisted late" }],
          usage: { input_tokens: 4, output_tokens: 2 },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      }),
      JSON.stringify({
        type: "result",
        session_id: slowSid,
        subtype: "success",
        is_error: false,
        result: "persisted late",
        total_cost_usd: 0.01,
        modelUsage: {},
      }),
    ].join("\n");
    const box = sandbox(
      { compaction: "off", persist: { dir, seat: "slow" } },
      "claude",
      TEXT,
      (raw) =>
        `${[
          raw.split("\n")[0]?.replaceAll(/"session_id":"[^"]+"/gu, `"session_id":"${slowSid}"`) ?? "",
          replay,
        ].join("\n")}\n`,
    );
    const projectDir = join(box.home, "claude-config", "projects", CLAUDE_PROJECT_DIR);
    mkdirSync(projectDir, { recursive: true });
    const delayed = setTimeout(() => {
      writeFileSync(
        join(projectDir, `${slowSid}.jsonl`),
        `${JSON.stringify({
          type: "assistant",
          sessionId: slowSid,
          uuid: assistantUuid,
          message: { id: "msg_slow", model: haiku.id, content: [{ type: "text", text: "persisted late" }] },
        })}\n`,
      );
    }, 2200);
    try {
      const turn = await box.turn([OPENING]);
      expect(turn.stopReason).toBe("stop");
      expect(existsSync(join(dir, "slow.jsonl"))).toBe(true);
    } finally {
      clearTimeout(delayed);
      box.shutdown.abort();
    }
  });

  it("waits for a delayed tool-call flush before resuming without duplicating calls, and refuses unpersisted tool turns with the cause", async () => {
    const dir = mkdtempSync(join(root, "tool-flush-"));
    const toolSid = "44444444-4444-4444-8444-444444444444";
    const assistantUuid = "tool-turn-uuid";
    const toolReplay = [
      JSON.stringify({
        type: "assistant",
        session_id: toolSid,
        uuid: assistantUuid,
        parent_tool_use_id: null,
        message: {
          id: "msg_tool",
          model: haiku.id,
          content: [{ type: "tool_use", id: "tu_delayed", name: "mcp__custom-tools__read", input: {} }],
          usage: { input_tokens: 4, output_tokens: 2 },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } },
      }),
      JSON.stringify({ type: "stream_event", event: { type: "message_stop" } }),
    ].join("\n");
    const makeReplay = (raw: string) =>
      `${[
        raw.split("\n")[0]?.replaceAll(/"session_id":"[^"]+"/gu, `"session_id":"${toolSid}"`) ?? "",
        toolReplay,
      ].join("\n")}\n`;
    const okBox = sandbox(
      { compaction: "off", persist: { dir, seat: "tool-ok" } },
      "claude",
      TEXT,
      makeReplay,
    );
    const okProject = join(okBox.home, "claude-config", "projects", CLAUDE_PROJECT_DIR);
    mkdirSync(okProject, { recursive: true });
    const delayed = setTimeout(() => {
      writeFileSync(
        join(okProject, `${toolSid}.jsonl`),
        `${JSON.stringify({
          type: "assistant",
          sessionId: toolSid,
          uuid: assistantUuid,
          message: {
            id: "msg_tool",
            model: haiku.id,
            content: [{ type: "tool_use", id: "tu_delayed", name: "mcp__custom-tools__read", input: {} }],
          },
        })}\n`,
      );
    }, 300);
    try {
      const turn = await okBox.turn([OPENING]);
      expect(turn.stopReason).toBe("toolUse");
      const resumedConfig = mkdtempSync(join(root, "tool-resume-"));
      stageResume(resumedConfig, { dir, seat: "tool-ok" }, undefined, [{ tool_use_id: "tu_delayed" }]);
      const staged = readFileSync(
        join(resumedConfig, "projects", CLAUDE_PROJECT_DIR, `${toolSid}.jsonl`),
        "utf8",
      );
      expect(staged.match(/"tu_delayed"/gu)).toHaveLength(2);
    } finally {
      clearTimeout(delayed);
      okBox.shutdown.abort();
    }

    const stopped = sandbox(
      { compaction: "off", quiet: 2000, persist: { dir, seat: "tool-stopped" } },
      "claude",
      TEXT,
      makeReplay,
    );
    try {
      const began = performance.now();
      const turn = stopped.turn([OPENING]);
      while (!stopped.launched().stdin.some((line) => line.type === "user")) await Bun.sleep(10);
      await Bun.sleep(200);
      stopped.signal.abort();
      expect((await turn).stopReason).toBe("aborted");
      expect(performance.now() - began).toBeLessThan(8000);
    } finally {
      stopped.shutdown.abort();
    }

    const badBox = sandbox(
      { compaction: "off", persist: { dir, seat: "tool-bad" } },
      "claude",
      TEXT,
      makeReplay,
    );
    const badProject = join(badBox.home, "claude-config", "projects", CLAUDE_PROJECT_DIR);
    mkdirSync(badProject, { recursive: true });
    writeFileSync(
      join(badProject, `${toolSid}.jsonl`),
      `${JSON.stringify({
        type: "assistant",
        sessionId: toolSid,
        uuid: assistantUuid,
        message: {
          id: "msg_tool",
          model: haiku.id,
          content: [{ type: "tool_use", id: "tu_other", name: "mcp__custom-tools__read", input: {} }],
        },
      })}\n`,
    );
    try {
      const failed = await badBox.turn([OPENING]);
      expect(failed.stopReason).toBe("error");
      expect(failed.errorMessage).toContain(
        "Claude did not persist the last turn (open calls [tu_other] on disk lack one of [tu_delayed])",
      );
      expect(existsSync(join(dir, "tool-bad.jsonl"))).toBe(false);
    } finally {
      badBox.shutdown.abort();
    }
  });

  it("sums usage across max_tokens continuations and preserves Claude compaction spend in logs and resumed sessions", async () => {
    const maxTokensFirst = [
      JSON.stringify({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          model: haiku.id,
          content: [{ type: "text", text: "Part 1." }],
          usage: { input_tokens: 100, output_tokens: 32_000 },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "message_delta",
          delta: { stop_reason: "max_tokens" },
          usage: { input_tokens: 100, output_tokens: 32_000 },
        },
      }),
      JSON.stringify({ type: "stream_event", event: { type: "message_stop" } }),
    ].join("\n");
    const continued = sandbox({}, "claude", TEXT, (raw) => `${maxTokensFirst}\n${raw}`);
    try {
      const turn = await continued.turn([OPENING]);
      expect(turn.stopReason).toBe("stop");
      expect(turn.usage.output).toBe(32_000 + 47);
    } finally {
      continued.shutdown.abort();
    }

    const dir = mkdtempSync(join(root, "compact-resume-"));
    const log = join(dir, "log.jsonl");
    const seat = "compact-seat";
    const compact = JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { pre_tokens: 180_000, duration_ms: 1500 },
    });
    const runVisit = async (offset: number, compactInput: number, compactOutput: number, failed = false) => {
      const home = mkdtempSync(join(dir, `visit-${String(offset)}-${failed ? "err" : "ok"}-`));
      const turnId = `msg-c-${String(offset)}-${failed ? "e" : "o"}`;
      const assistantMsg = {
        type: "assistant",
        uuid: turnId,
        sessionId: sid,
        parent_tool_use_id: null,
        session_id: sid,
        message: {
          id: turnId,
          model: `${haiku.id}-20251001`,
          content: [{ type: "text", text: `Done ${String(offset)}.` }],
          usage: { input_tokens: 100, output_tokens: 20 },
        },
      };
      writeFileSync(
        join(home, "replay.jsonl"),
        [
          compact,
          JSON.stringify(assistantMsg),
          JSON.stringify({
            type: "stream_event",
            session_id: sid,
            event: {
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { input_tokens: 100, output_tokens: 20 },
            },
          }),
          JSON.stringify({ type: "stream_event", session_id: sid, event: { type: "message_stop" } }),
          JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: failed,
            ...(failed ? { result: "tool schema invalid" } : {}),
            session_id: sid,
            modelUsage: {
              [`${haiku.id}-20251001`]: {
                ...ZERO_USAGE,
                canonicalModel: haiku.id,
                inputTokens: 100 + compactInput,
                outputTokens: 20 + compactOutput,
                costUSD: 0,
              },
            },
            total_cost_usd: 0,
          }),
          "",
        ].join("\n"),
      );
      writeFileSync(join(home, "delayed.jsonl"), `${JSON.stringify(assistantMsg)}\n`);
      writeFileSync(
        join(home, "usage.jsonl"),
        `${JSON.stringify({
          session: {
            total_cost_usd: 0,
            model_usage: {
              [`${haiku.id}-20251001`]: {
                ...ZERO_USAGE,
                canonicalModel: haiku.id,
                inputTokens: 100 + compactInput,
                outputTokens: 20 + compactOutput,
                costUSD: 0,
              },
            },
          },
        })}\n`,
      );
      return await runAgent({
        id: seat,
        home,
        models: (_, shutdown) =>
          modelsWith(
            claudeProvider({ home, executable, shutdown, compaction: "off", persist: { dir, seat } }),
          ),
        persistence: { dir: join(dir, "pi"), offset, elapsed: () => 0 },
        trace: { log, of: "build" },
        model: haiku,
        effort: "medium",
        system: "Work.",
        opening: `Visit ${String(offset)}.`,
        tools: [],
        turns: [],
        stops: [],
      });
    };
    const first = await runVisit(0, 10_000, 1000);
    const second = await runVisit(1, 5000, 500);
    const errored = await runVisit(2, 3000, 300, true);
    expect([first.crash, second.crash, errored.crash]).toEqual([
      null,
      null,
      "Claude Code: tool schema invalid",
    ]);
    const compacted = read(log).filter(({ kind }) => kind === "build.compacted");
    expect(compacted).toHaveLength(3);
    expect(compacted[0]?.data.usages).toEqual([
      expect.objectContaining({ model: `claude/${haiku.id}`, input: 10_000, output: 1000 }),
    ]);
    expect(compacted[1]?.data.usages).toEqual([
      expect.objectContaining({ model: `claude/${haiku.id}`, input: 5000, output: 500 }),
    ]);
    expect(compacted[2]?.data.usages).toEqual([
      expect.objectContaining({ model: `claude/${haiku.id}`, input: 3000, output: 300 }),
    ]);
    expect(first.spent.tokens).toMatchObject({ input: 10_100, output: 1020 });
    expect(second.spent.tokens).toMatchObject({ input: 15_200, output: 1540 });
    expect(second.spent.billed).toBeGreaterThan(first.spent.billed);
  });
});
