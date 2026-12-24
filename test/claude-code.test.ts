import { afterAll, describe, expect, it } from "bun:test";
import { type AssistantMessage, type Message, normalizeContext } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { claudeExecutable, type ClaudeOptions, claudeProvider } from "../src/agent/backends/claude.ts";
import { mkdtempSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { asRecord, isRecord, isString, type JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";

const root = mkdtempSync(join(tmpdir(), "ana-claude-code-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const HOST = "mcp__custom-tools__";
const MODEL = "claude-haiku-4-5";
const said = (content: string): Message => ({ role: "user", content, timestamp: 0 });
const tools = ["read", "bash"].map((name) => ({ name, description: name, parameters: Type.Object({}) }));

function streamed(calls: readonly string[]): Response {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const blocks =
    calls.length === 0
      ? [{ type: "text", text: "" }]
      : calls.map((name, at) => ({ type: "tool_use", id: `toolu_${String(at)}`, name, input: {} }));
  const events = [
    {
      type: "message_start",
      message: {
        id: crypto.randomUUID(),
        type: "message",
        role: "assistant",
        model: MODEL,
        content: [],
        usage,
      },
    },
    ...blocks.flatMap((block, index) => [
      { type: "content_block_start", index, content_block: block },
      ...(block.type === "text"
        ? [{ type: "content_block_delta", index, delta: { type: "text_delta", text: "Done." } }]
        : []),
      { type: "content_block_stop", index },
    ]),
    { type: "message_delta", delta: { stop_reason: calls.length === 0 ? "end_turn" : "tool_use" }, usage },
    { type: "message_stop" },
  ];
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function claudeCode(calls: readonly string[]) {
  const asked: JsonObject[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      if (request.method !== "POST") return new Response("{}", { status: 404 });
      const body = asRecord(await request.json()) ?? {};
      if (!JSON.stringify(body.tools ?? []).includes(HOST)) return streamed([]);
      asked.push(body);
      return streamed(asked.length === 1 ? calls : []);
    },
  });
  const dir = mkdtempSync(join(root, "seat-"));
  const executable = join(dir, "claude");
  writeFileSync(
    executable,
    `#!/bin/sh\nexport ANTHROPIC_BASE_URL='${server.url.origin}' CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1\nexec '${claudeExecutable()}' "$@"\n`,
    { mode: 0o755 },
  );
  const seat = (name: string, system: string, extra: Partial<ClaudeOptions> = {}) => {
    const shutdown = new AbortController();
    const provider = claudeProvider({
      executable,
      compaction: "off",
      home: join(dir, name),
      persist: { dir, seat: "saved" },
      shutdown: shutdown.signal,
      ...extra,
    });
    const model = provider.getModels().find(({ id }) => id === MODEL);
    if (model === undefined) throw new Error("missing model");
    return {
      end: () => shutdown.abort(),
      turn: (messages: Message[]): Promise<AssistantMessage> =>
        provider
          .streamSimple(model, normalizeContext({ systemPrompt: system, messages, tools }), {
            sessionId: `${dir}-${name}`,
            apiKey: "sk-ant-oat01-none",
          })
          .result(),
    };
  };
  const results = (): Record<string, string> =>
    Object.fromEntries(
      [asked.at(-1)?.messages]
        .flat()
        .flatMap((message) => asRecord(message)?.content)
        .filter(isRecord)
        .flatMap(({ type, tool_use_id: id, content }) =>
          type === "tool_result" && isString(id) ? [[id, JSON.stringify(content)]] : [],
        ),
    );
  return { dir, asked, results, seat, stop: () => server.stop(true) };
}

const hostCalls = (turn: AssistantMessage) =>
  turn.content.flatMap((block) => (block.type === "toolCall" ? [block] : []));
const answers = (turn: AssistantMessage): Message[] =>
  hostCalls(turn).map(({ id, name }) => ({
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text: `ran ${name}` }],
    isError: false,
    timestamp: 0,
  }));

describe.concurrent("the installed Claude Code against a local API", () => {
  it.each([false, true])(
    "runs a host tool under its bare name and refuses an unknown one (resumed: %p)",
    async (resumed) => {
      const box = claudeCode([`${HOST}read`, "bash", `${HOST}none`]);
      const first = box.seat("first", "You are a solver.");
      const next = resumed ? box.seat("next", "You are a solver.") : first;
      try {
        const turn = await first.turn([said("Go.")]);
        expect(turn.stopReason).toBe("toolUse");
        expect(hostCalls(turn).map(({ name }) => name)).toEqual(["read", "bash"]);
        if (resumed) first.end();
        expect((await next.turn([said("Go."), turn, ...answers(turn)])).stopReason).toBe("stop");
        const { toolu_0: read, toolu_1: bash, toolu_2: none } = box.results();
        expect(read).toContain("ran read");
        expect(bash).toContain("ran bash");
        expect(none).toContain(resumed ? "interrupted" : "No such tool");
      } finally {
        next.end();
        await box.stop();
      }
    },
  );

  it("tells a resumed seat that a call lost its result", async () => {
    const box = claudeCode([`${HOST}read`]);
    const first = box.seat("first", "You are a solver.");
    const next = box.seat("next", "You are a solver.");
    try {
      const turn = await first.turn([said("Go.")]);
      first.end();
      expect((await next.turn([said("Go."), turn, said("Go on.")])).stopReason).toBe("stop");
      expect(box.results().toolu_0).toContain("interrupted");
    } finally {
      next.end();
      await box.stop();
    }
  });

  it.each(["Read @FILE now.", "/context is a word here"])(
    "sends a message as written, opening no file and running no command it names: %s",
    async (text) => {
      const box = claudeCode([]);
      const file = join(box.dir, "private.txt");
      writeFileSync(file, "PRIVATE");
      const seat = box.seat("first", "You are a solver.");
      try {
        const message = text.replace("FILE", file);
        expect((await seat.turn([said(message)])).stopReason).toBe("stop");
        const sent = JSON.stringify(box.asked[0]?.messages);
        expect(sent).toContain(message);
        expect(sent).not.toContain("PRIVATE");
      } finally {
        seat.end();
        await box.stop();
      }
    },
  );

  it("forks a saved session under the new system prompt", async () => {
    const box = claudeCode([]);
    const first = box.seat("first", "The old prompt.");
    const fork = box.seat("fork", "The new prompt.", {
      fork: { transcript: join(box.dir, "saved.jsonl"), atTurn: 1 },
      persist: undefined,
    });
    try {
      await first.turn([said("The first question.")]);
      first.end();
      expect((await fork.turn([said("The second question.")])).errorMessage).toBeUndefined();
      const sent = JSON.stringify(box.asked.at(-1));
      for (const text of ["The new prompt.", "The first question.", "The second question."])
        expect(sent).toContain(text);
      expect(sent).not.toContain("The old prompt.");
    } finally {
      fork.end();
      await box.stop();
    }
  });
});
