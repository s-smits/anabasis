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

function streamed(calls: readonly string[], asked = 0): Response {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const blocks =
    calls.length === 0
      ? [{ type: "text", text: "" }]
      : calls.map((name, at) => ({
          type: "tool_use",
          id: `toolu_${String(asked)}_${String(at)}`,
          name,
          input: {},
        }));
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

function claudeCode(...turns: readonly (readonly string[])[]) {
  const asked: JsonObject[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      if (request.method !== "POST") return new Response("{}", { status: 404 });
      const body = asRecord(await request.json()) ?? {};
      if (!JSON.stringify(body.tools ?? []).includes(HOST)) return streamed([]);
      asked.push(body);
      return streamed(turns[asked.length - 1] ?? [], asked.length);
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
const answers = (turn: AssistantMessage, told = (name: string) => `ran ${name}`): Message[] =>
  hostCalls(turn).map(({ id, name }) => ({
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text: told(name) }],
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
        const { toolu_1_0: read, toolu_1_1: bash, toolu_1_2: none } = box.results();
        expect(read).toContain("ran read");
        expect(bash).toContain("ran bash");
        expect(none).toContain(resumed ? "interrupted" : "No such tool");
      } finally {
        next.end();
        await box.stop();
      }
    },
  );

  it.each([
    { recorded: [], lost: [[]] },
    { recorded: [], lost: [["bash"]] },
    { recorded: [], lost: [["WebSearch"], ["bash"]] },
    { recorded: ["read"], lost: [[]] },
    { recorded: ["read"], lost: [["bash"]] },
    { recorded: ["read"], lost: [["WebSearch"], ["bash"]] },
  ])("resumes at the turn Pi recorded when a later one was saved before a crash: %j", async (turns) => {
    const box = claudeCode(turns.recorded, ...turns.lost);
    const first = box.seat("first", "You are a solver.");
    const next = box.seat("next", "You are a solver.");
    try {
      const turn = await first.turn([said("Go.")]);
      const history = [said("Go."), turn, ...answers(turn), said("Go on.")];
      expect((await first.turn(history)).errorMessage).toBeUndefined();
      first.end();
      const before = box.asked.length;
      expect((await next.turn(history)).stopReason).toBe("stop");
      expect(box.asked).toHaveLength(before + 1);
      const sent = JSON.stringify(box.asked.at(-1)?.messages);
      expect(sent.split("Go on.")).toHaveLength(2);
      expect(sent.split("ran read")).toHaveLength(1 + turns.recorded.length);
      expect(sent.split('"tool_use"')).toHaveLength(1 + turns.recorded.length);
      expect(sent.split("Done.")).toHaveLength(2 - turns.recorded.length);
    } finally {
      next.end();
      await box.stop();
    }
  });

  it("hands the model a tool result far over our own limit in full", async () => {
    const box = claudeCode(["read"]);
    const seat = box.seat("first", "You are a solver.");
    try {
      const turn = await seat.turn([said("Go.")]);
      const full = `${"x".repeat(400_000)} the end`;
      await seat.turn([said("Go."), turn, ...answers(turn, () => full)]);
      expect(box.results().toolu_1_0).toContain(full);
    } finally {
      seat.end();
      await box.stop();
    }
  });

  it.each(["Read @FILE now.", "/context is a word here"])(
    "sends a message as written, opening no file and running no command it names: %s",
    async (text) => {
      const box = claudeCode();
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

  it("forks a saved session under the new system prompt, and keeps it when the fork resumes", async () => {
    const box = claudeCode();
    const first = box.seat("first", "The old prompt.");
    const kept = { dir: box.dir, seat: "forked" };
    const fork = box.seat("fork", "The new prompt.", {
      fork: { transcript: join(box.dir, "saved.jsonl"), atTurn: 1 },
      persist: kept,
    });
    const next = box.seat("next", "The new prompt.", { persist: kept });
    try {
      await first.turn([said("The first question.")]);
      first.end();
      const turn = await fork.turn([said("The second question.")]);
      expect(turn.errorMessage).toBeUndefined();
      fork.end();
      const later = [said("The second question."), turn, said("The third question.")];
      expect((await next.turn(later)).errorMessage).toBeUndefined();
      const sent = box.asked.slice(1).map((body) => JSON.stringify(body));
      expect(sent).toHaveLength(2);
      for (const body of sent) {
        for (const text of ["The new prompt.", "The first question.", "The second question."])
          expect(body).toContain(text);
        expect(body).not.toContain("The old prompt.");
      }
    } finally {
      next.end();
      await box.stop();
    }
  });
});
