import { afterAll, describe, expect, it } from "bun:test";
import {
  type AssistantMessage,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseStep,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { eventsOf, read } from "../src/kernel/log.ts";
import { billOf, freezePrices, ledgerOf } from "../src/kernel/meter.ts";
import { asArray, asRecord, isFunction, keyIfDefined, numberOf } from "../src/meta/json-shape.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import { cpSync, existsSync, mkdtempSync, rmSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { type AgentSpec, runAgent, sessionClock } from "../src/agent/session.ts";
import { text, tool } from "../src/tools/answer.ts";

const scratch = mkdtempSync(join(tmpdir(), "ana-seat-"));
const TOOL_USE = { stopReason: "toolUse" } as const;
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const look = fauxAssistantMessage([fauxToolCall("look", {})], TOOL_USE);

function seated(responses: readonly FauxResponseStep[], over: Partial<AgentSpec> = {}, provider = "faux") {
  const faux = fauxProvider({
    provider,
    models: [
      {
        id: "faux-seat",
        contextWindow: 200_000,
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      },
      {
        id: "faux-served",
        contextWindow: 200_000,
        cost: { input: 6, output: 30, cacheRead: 0.6, cacheWrite: 7.5 },
      },
    ],
  });
  const sent: string[] = [];
  faux.setResponses(
    responses.map((step): FauxResponseStep =>
      isFunction(step)
        ? step
        : (context) => {
            sent.push(JSON.stringify(context));
            return step;
          },
    ),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const looked: AbortSignal[] = [];
  const homes: string[] = [];
  const shutdowns: AbortSignal[] = [];
  const looking = tool({
    name: "look",
    description: "Look.",
    parameters: Type.Object({}),
    execute: async (_args, _api, context) => {
      const signal = context.abortSignal ?? new AbortController().signal;
      looked.push(signal);
      return text("seen");
    },
  });
  const seat: AgentSpec = {
    models: (home, shutdown) => {
      shutdowns.push(shutdown);
      homes.push(home);
      return models;
    },
    id: `s-${String(homes.length)}-${crypto.randomUUID().slice(0, 8)}`,
    model: faux.getModel(),
    effort: "medium",
    system: "A seat.",
    opening: "Begin.",
    tools: [looking],
    turns: [],
    stops: [],
    ...over,
  };
  return { seat, sent, looked, homes, shutdowns, faux };
}

describe("a seat's session", () => {
  it("nears its end at two turns left, or in the last fifth of its time and at most two minutes", () => {
    const nears = (seconds: number, used: number, turnsLeft: number) => {
      const clock = sessionClock(performance.now() - used * 1000, seconds);
      try {
        return clock.nearEnd(turnsLeft);
      } finally {
        clock.close();
      }
    };
    expect([nears(600, 0, 3), nears(600, 0, 2)]).toEqual([false, true]);
    expect([nears(300, 238, 9), nears(300, 241, 9)]).toEqual([false, true]);
    expect([nears(3000, 2878, 9), nears(3000, 2881, 9)]).toEqual([false, true]);
  });

  it("stops its clock while the host works, and ends at its own limit unless it was closed", async () => {
    const [clock, closed, late] = [9.6, 9.6, 11].map((used) =>
      sessionClock(performance.now() - used * 1000, 10),
    );
    if (clock === undefined || closed === undefined || late === undefined) throw new Error("no clock");
    await closed.within(async () => closed.close());
    const spent = sessionClock(performance.now(), 0.01);
    Bun.sleepSync(20);
    expect(await spent.within(async () => spent.signal.aborted)).toBeTrue();
    await clock.within(async () => {
      await clock.within(() => Bun.sleep(300));
      await Bun.sleep(300);
      expect(clock.seconds()).toBeWithin(9.6, 9.9);
    });
    expect(clock.seconds()).toBeWithin(9.6, 9.9);
    expect([clock, closed, late].map(({ signal }) => signal.aborted)).toEqual([false, false, true]);
    await Bun.sleep(600);
    expect([clock, closed].map(({ signal }) => signal.aborted)).toEqual([true, false]);
  });

  it("ends when its work is over or when a stop fires, and a cut one has no crash", async () => {
    const done = seated([look, look, look]);
    Object.assign(done.seat, { over: () => done.seat.turns.length >= 2 });
    const ended = await runAgent(done.seat);
    expect([done.seat.turns.length, ended.cut, ended.crash]).toEqual([2, false, null]);
    expect(ended.spent.turns).toBe(2);

    const kill = new AbortController();
    const killed = seated(
      [
        () => {
          kill.abort();
          return fauxAssistantMessage("", { stopReason: "error", errorMessage: "aborted" });
        },
      ],
      { stops: [kill.signal, undefined] },
    );
    const cut = await runAgent(killed.seat);
    expect([cut.cut, cut.crash]).toEqual([true, null]);
  });

  it("takes its crash from what threw, or from a last turn the provider failed", async () => {
    const told: string[] = [];
    const failed = seated(
      [fauxAssistantMessage("", { stopReason: "error", errorMessage: "session limit" })],
      {
        onTurn: ({ stopReason }) => {
          told.push(stopReason);
        },
      },
      "openai-codex",
    );
    expect(await runAgent(failed.seat)).toMatchObject({ cut: false, thrown: null, crash: "session limit" });
    expect(told).toEqual(["error"]);
    const errorMessage = "prompt is too long: 213462 tokens > 200000 maximum";
    const full = seated([fauxAssistantMessage("", { stopReason: "error", errorMessage })]);
    expect(await runAgent(full.seat)).toMatchObject({ cut: false, thrown: null, crash: errorMessage });

    for (const [hook, message] of [
      ["models", "no backend"],
      ["before", "seat cap"],
    ] as const) {
      const throwing = seated([look], {
        [hook]: () => {
          throw new Error(message);
        },
      });
      expect(await runAgent(throwing.seat)).toMatchObject({ cut: false, thrown: message, crash: message });
      expect(throwing.faux.state.callCount).toBe(0);
      expect(throwing.looked).toEqual([]);
    }
    const unread = seated([look]);
    Object.defineProperty(unread.seat, "system", {
      get: () => {
        throw new Error("no prompt");
      },
    });
    expect(await runAgent(unread.seat)).toMatchObject({ thrown: "no prompt" });
  });

  it("closes the model's process at the session's end, and removes the scratch home it made", async () => {
    const s = seated([look, fauxAssistantMessage("Done.")]);
    await runAgent(s.seat);
    expect(s.shutdowns.length).toBeGreaterThan(0);
    expect(s.shutdowns.every((signal) => signal.aborted)).toBe(true);
    expect(s.homes.map(existsSync)).toEqual([false]);

    const own = join(scratch, "own-home");
    let cleaned = 0;
    const env: Pick<NonNullable<AgentSpec["env"]>, "cleanup"> = {
      cleanup: async () => {
        cleaned += 1;
      },
    };
    // SAFETY: runAgent forwards `env` without taking ownership of its cleanup lifecycle.
    const kept = seated([fauxAssistantMessage("Done.")], {
      home: own,
      env: env as NonNullable<AgentSpec["env"]>,
    });
    await runAgent(kept.seat);
    expect(kept.homes).toEqual([own]);
    expect(cleaned).toBe(0);
  });
});

describe("durable session boundaries", () => {
  it("admits the opening only once when the host still has zero recorded turns", async () => {
    const persistence = { dir: join(scratch, "first-turn"), offset: 0, elapsed: () => 0 };
    const s = seated([fauxAssistantMessage("First."), fauxAssistantMessage("Duplicate.")], { persistence });
    expect((await runAgent(s.seat)).crash).toBeNull();
    expect((await runAgent({ ...s.seat, turns: [] })).crash).toBeNull();
    const lost = { ...persistence, dir: join(scratch, "lost"), offset: 1 };
    expect((await runAgent({ ...s.seat, turns: [], persistence: lost })).thrown).not.toBeNull();
    expect(s.sent).toHaveLength(1);
  });

  it("continues an unanswered opening after restart without repeating the input", async () => {
    const persistence = { dir: join(scratch, "unanswered"), offset: 0, elapsed: () => 0 };
    const s = seated(
      [
        fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider failed" }),
        fauxAssistantMessage("Recovered."),
      ],
      { persistence },
    );
    expect((await runAgent(s.seat)).crash).toContain("provider failed");
    expect((await runAgent({ ...s.seat, turns: [] })).crash).toBeNull();
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]?.match(/Begin[.]/gu)).toHaveLength(1);
  });

  it("asks the model again in one session after the host died during an answer", async () => {
    const dir = join(scratch, "cut-answer");
    const cut = join(scratch, "cut-answer-copy");
    const s = seated(
      [
        look,
        () => {
          cpSync(dir, cut, { recursive: true });
          return fauxAssistantMessage("Lost.");
        },
        fauxAssistantMessage("Recovered."),
      ],
      { persistence: { dir, offset: 0, elapsed: () => 0 } },
    );
    expect((await runAgent(s.seat)).crash).toBeNull();
    const turns: AssistantMessage[] = [];
    const persistence = { dir: cut, offset: 1, elapsed: () => 0 };
    const again = await runAgent({ ...s.seat, turns, opening: "Go on.", persistence });
    expect(again).toMatchObject({ crash: null, thrown: null, cut: false });
    expect(turns).toHaveLength(1);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]?.match(/Go on[.]/gu)).toHaveLength(1);
    expect(s.sent[1]).not.toContain("Lost.");
  });

  it("bills a compaction right after a restart for itself, not for the conversation before it", async () => {
    const log = join(scratch, "resumed-compaction.jsonl");
    const dir = join(scratch, "resumed-compaction");
    const s = seated([
      fauxAssistantMessage("First."),
      fauxAssistantMessage("A summary."),
      fauxAssistantMessage("Second."),
    ]);
    const run = async (offset: number, opening: string) => {
      const persistence = { dir, offset, elapsed: () => 0 };
      const trace = { log, of: "referee" } as const;
      return await runAgent({ ...s.seat, opening, turns: [], persistence, trace });
    };
    const first = await run(0, "a ".repeat(200_000));
    expect((await run(1, "b ".repeat(180_000))).crash).toBeNull();
    const [event, ...others] = eventsOf(read(log), "referee.compacted");
    expect(others).toHaveLength(0);
    const usages = asArray(event?.event.data.usages).map(asRecord);
    expect(usages).toHaveLength(1);
    const own = numberOf(asRecord(usages[0]?.cost)?.total);
    expect([own > 0, first.spent.billed > 0]).toEqual([true, true]);
    expect(own).toBeLessThan(first.spent.billed * 1.5);
  });

  it("traces and meters each turn before its tools read the log", async () => {
    const log = join(scratch, "before-tools.jsonl");
    let observed = false;
    const reader = tool({
      name: "look",
      description: "Look.",
      parameters: Type.Object({}),
      execute: async () => {
        const events = read(log);
        expect(events.at(-1)?.kind).toBe("build.turn");
        expect(events.at(-1)?.data.usage).toBeDefined();
        observed = true;
        return text("seen");
      },
    });
    const s = seated([look, fauxAssistantMessage("Done.")], { trace: { log, of: "build" }, tools: [reader] });
    await runAgent(s.seat);
    expect(observed).toBe(true);
    expect(read(log).map(({ kind }) => kind)).toEqual(["build.turn", "build.call", "build.turn"]);
    expect(read(log)[0]?.data).not.toHaveProperty("retried");
  });

  it("bills a retried attempt in the session's bill once, without a turn and without the next turn's dollars", async () => {
    const log = join(scratch, "retry.jsonl");
    const failed = fauxAssistantMessage("charged partial", {
      stopReason: "error",
      errorMessage: "WebSocket closed 1000",
    });
    const s = seated(
      [failed, look, fauxAssistantMessage("Done.")],
      { trace: { log, of: "solve" } },
      "openai-codex",
    );
    const sat = await runAgent(s.seat);
    expect(s.faux.state.callCount).toBe(3);
    expect(sat.spent.turns).toBe(2);
    const events = read(log).filter((event) => event.kind === "solve.turn");
    expect(events.map(({ data }) => data.retried)).toEqual([["WebSocket closed 1000"], undefined]);
    const used = s.seat.turns.map(({ usage }) => usage);
    const own = billOf(
      freezePrices([s.seat.model]),
      ledgerOf(used.map((usage) => ["openai-codex/faux-seat", usage] as const)),
    );
    expect(used.reduce((sum, { cost }) => sum + cost.total, 0)).toBeCloseTo(own, 10);
    const prompt = (tokens: { input: number; cacheRead: number; cacheWrite: number }) =>
      tokens.input + tokens.cacheRead + tokens.cacheWrite;
    expect(prompt(sat.spent.tokens)).toBeGreaterThan(used.reduce((sum, each) => sum + prompt(each), 0));
    expect(sat.spent.billed).toBeGreaterThan(own);
  });

  it("prices each turn, and the session, at the model that served it where the seat's catalogue lists it, and at its own otherwise", async () => {
    const served = (responseModel: string | undefined) => (): AssistantMessage => ({
      ...fauxAssistantMessage([fauxToolCall("look", {})], TOOL_USE),
      ...keyIfDefined("responseModel", responseModel),
    });
    const s = seated([
      served("faux-served"),
      served("faux-unlisted"),
      served(undefined),
      fauxAssistantMessage("Done."),
    ]);
    const sat = await runAgent(s.seat);
    const prices = freezePrices(s.faux.models);
    const at = (key: string, turn: AssistantMessage) => billOf(prices, ledgerOf([[key, turn.usage]]));
    const turnsBill = s.seat.turns.reduce((sum, turn) => sum + turn.usage.cost.total, 0);
    expect(sat.spent.billed).toBeCloseTo(turnsBill, 10);
    const [first, second, third] = s.seat.turns;
    if (first === undefined || second === undefined || third === undefined) throw new Error("too few turns");
    expect(first.usage.cost.total).toBeCloseTo(at("faux/faux-served", first), 10);
    expect(first.usage.cost.total).toBeGreaterThan(at("faux/faux-seat", first));
    expect(second.usage.cost.total).toBeCloseTo(at("faux/faux-seat", second), 10);
    expect(third.usage.cost.total).toBeCloseTo(at("faux/faux-seat", third), 10);
  });
});

describe("refused durable tool calls", () => {
  it("traces an unavailable tool and invalid arguments once each, in call order, as the model read them", async () => {
    const log = join(scratch, "refused-calls.jsonl");
    const phases: string[] = [];
    const reached = () => {
      throw new Error("invalid arguments reached the tool");
    };
    const required = tool({
      name: "look",
      description: "Look.",
      parameters: Type.Object({ key: Type.String() }),
      execute: reached,
    });
    const plain = {
      ...required,
      name: "note",
      parameters: structuredClone(Type.Object({ note: Type.String({ minLength: 1 }) })),
    };
    const malformed = {
      ...fauxToolCall("look", {}),
      argumentsError: 'Unexpected end of JSON input\n\nReceived arguments:\n{"key": ',
    };
    const s = seated(
      [
        fauxAssistantMessage(
          [
            fauxToolCall("look", { other: 1 }),
            fauxToolCall("absent", {}),
            malformed,
            fauxToolCall("note", { note: "" }),
          ],
          TOOL_USE,
        ),
        fauxAssistantMessage("Done."),
      ],
      {
        tools: [required, plain],
        trace: { log, of: "solve" },
        onTool: (phase, _id, name) => {
          phases.push(`${phase} ${name}`);
        },
      },
    );
    expect(await runAgent(s.seat)).toMatchObject({ crash: null });
    const calls = read(log).filter(({ kind }) => kind === "solve.call");
    expect(calls.map(({ data }) => [data.tool, data.args, data.isError, data.ms])).toEqual([
      ["look", { other: 1 }, true, null],
      ["absent", {}, true, null],
      ["look", {}, true, null],
      ["note", { note: "" }, true, null],
    ]);
    expect(phases).toEqual(
      ["look", "absent", "look", "note"].flatMap((name) => [`start ${name}`, `end ${name}`]),
    );
    const [, sent] = s.sent;
    if (sent === undefined) throw new Error("the session made no second request");
    const results = parseJsonAs<{ messages: { role: string; content: { text: string }[] }[] }>(sent)
      .messages.filter(({ role }) => role === "toolResult")
      .map(({ content }) => content.map((part) => part.text).join("\n"));
    expect(calls.map(({ data }) => data.text)).toEqual(results);
    const refused = (message: string) => `<harness>\n[error] ${message}\n</harness>`;
    expect(results).toEqual([
      refused(
        'Validation failed for tool "look":\n  - key: missing\n\nReceived arguments:\n{\n  "other": 1\n}',
      ),
      refused("Tool absent is not available"),
      refused(
        'Invalid arguments for tool "look": Unexpected end of JSON input\n\nReceived arguments:\n{"key": ',
      ),
      refused(
        'Validation failed for tool "note":\n  - note: expected at least 1 characters\n\nReceived arguments:\n{\n  "note": ""\n}',
      ),
    ]);
  });
});

describe("durable's loop under a seat", () => {
  it("runs a round's calls one at a time, in the order the model wrote them", async () => {
    const order: string[] = [];
    const slow = tool({
      name: "slow",
      description: "Slow.",
      parameters: Type.Object({ n: Type.Number() }),
      execute: async ({ n }) => {
        order.push(`start ${String(n)}`);
        await Promise.resolve();
        order.push(`end ${String(n)}`);
        return text(String(n));
      },
    });
    const s = seated(
      [
        fauxAssistantMessage(
          [0, 1, 2].map((n) => fauxToolCall("slow", { n })),
          TOOL_USE,
        ),
        fauxAssistantMessage("Done."),
      ],
      { tools: [slow] },
    );
    await runAgent(s.seat);
    expect(order).toEqual(["start 0", "end 0", "start 1", "end 1", "start 2", "end 2"]);
  });

  it("gives the model a tool's throw as an error result and goes on", async () => {
    const log = join(scratch, "tool-threw.jsonl");
    const broken = tool({
      name: "look",
      description: "Look.",
      parameters: Type.Object({}),
      execute: async () => {
        throw new Error("disk on fire");
      },
    });
    const s = seated([look, fauxAssistantMessage("Done.")], { tools: [broken], trace: { log, of: "build" } });
    expect(await runAgent(s.seat)).toMatchObject({ crash: null, thrown: null });
    expect(s.faux.state.callCount).toBe(2);
    expect(s.sent[1]).toContain("disk on fire");
    const call = read(log).find(({ kind }) => kind === "build.call");
    expect(call?.data).toMatchObject({ tool: "look", isError: true });
    expect(call?.data.text).toContain("disk on fire");
  });
});

describe("a seat's stops and its neighbours under durable", () => {
  it("aborts a running tool when a stop fires, makes no further request, and reads as cut", async () => {
    const stop = new AbortController();
    let aborted = false;
    const started = Promise.withResolvers<void>();
    const hang = tool({
      name: "look",
      description: "Look.",
      parameters: Type.Object({}),
      execute: async (_args, _api, context) => {
        const stopped = Promise.withResolvers<void>();
        context.abortSignal?.addEventListener("abort", () => stopped.resolve(), { once: true });
        started.resolve();
        await stopped.promise;
        aborted = true;
        return text("stopped");
      },
    });
    const s = seated([look, look], { tools: [hang], stops: [stop.signal] });
    const sitting = runAgent(s.seat);
    await started.promise;
    stop.abort();
    expect(await sitting).toMatchObject({ cut: true, crash: null });
    expect(aborted).toBe(true);
    expect(s.faux.state.callCount).toBe(1);
    expect(s.shutdowns[0]?.aborted).toBe(true);
  });

  it("makes no request once a tool has spent the seat's work, whatever the round's other calls", async () => {
    let spent = false;
    const spend = tool({
      name: "spend",
      description: "Spend.",
      parameters: Type.Object({}),
      execute: async () => {
        spent = true;
        return text("spent");
      },
    });
    const s = seated([
      fauxAssistantMessage([fauxToolCall("spend", {}), fauxToolCall("look", {})], TOOL_USE),
      look,
    ]);
    Object.assign(s.seat, { tools: [spend, ...s.seat.tools], over: () => spent });
    expect(await runAgent(s.seat)).toMatchObject({ crash: null, cut: false });
    expect(s.faux.state.callCount).toBe(1);
  });

  it("keeps two seats sitting at once apart: their own session ids, tools and turns", async () => {
    const ids: string[][] = [[], []];
    const pair = [0, 1].map((n) =>
      seated([
        (_context, options) => {
          ids[n]?.push(options?.sessionId ?? "");
          return look;
        },
        (_context, options) => {
          ids[n]?.push(options?.sessionId ?? "");
          return fauxAssistantMessage("Done.");
        },
      ]),
    );
    await Promise.all(pair.map(({ seat }) => runAgent(seat)));
    for (const [n, { seat, looked }] of pair.entries()) {
      expect(ids[n]).toEqual([seat.id, seat.id]);
      expect(seat.turns).toHaveLength(2);
      expect(looked).toHaveLength(1);
    }
  });
});
