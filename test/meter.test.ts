import { describe, expect, it } from "bun:test";
import type { Usage } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { EventKind, LogEvent } from "../src/kernel/log.ts";
import {
  billedAll,
  billedBetween,
  billedFor,
  billedParts,
  billOf,
  claudeSpend,
  costLine,
  durableSpend,
  excess,
  freezePrices,
  ledgerOf,
  markServedCost,
  minus,
  NOTHING_SPENT,
  reportedShare,
  sessionLedger,
  sessionMeter,
  spendOf,
  sumSpent,
} from "../src/kernel/meter.ts";
import { activeClockOf, overloadOf, spansOf, unionMs, waitedMs, waitsOf } from "#skills/main/logs.ts";
import { type JsonObject, keyIfDefined } from "../src/meta/json-shape.ts";
import { nearly } from "./helpers/matchers.ts";

const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

const catalog = getBuiltinModels("anthropic").find((model) => model.id === "claude-opus-5-5");
if (catalog === undefined) throw new Error("pi's Anthropic catalog has no claude-opus-5-5");
const opus = {
  ...catalog,
  provider: "claude",
  cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
};
const served = {
  ...opus,
  id: "claude-opus-5",
  cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
};
const usage = (tokens: Partial<typeof none>, dollars = 0): Usage => ({
  ...none,
  ...tokens,
  totalTokens: 0,
  cost: { ...zero, total: dollars },
});
const turn = (responseModel: string | undefined, tokens: Partial<typeof none>, dollars = 0) => ({
  provider: "claude",
  model: "claude-opus-5-5",
  usage: usage(tokens, dollars),
  ...keyIfDefined("responseModel", responseModel),
});
const sum = (values: readonly number[]) => values.reduce((total, one) => total + one, 0);
const event = (kind: EventKind, data: JsonObject): LogEvent => ({ at: "2026-11-01T00:00:00Z", kind, data });

describe("prices", () => {
  it("prices each class of tokens at its own rate, an hour-long cache write at twice the input rate", () => {
    const bill = billOf(freezePrices([opus]), {
      "claude/claude-opus-5-5": {
        input: 1500,
        output: 5000,
        cacheRead: 900_000,
        cacheWrite: 98_500,
        cacheWrite1h: 90_000,
        dollars: 123,
      },
    });
    expect(bill).toEqual(nearly(0.006 + 0.1 + 0.18 + 0.0425 + 0.72, 10));
  });

  it("keeps the price frozen when the catalogue changes after it", () => {
    const model = { ...opus, cost: { ...opus.cost } };
    const prices = freezePrices([model]);
    model.cost.input = 500;
    expect(billOf(prices, { "claude/claude-opus-5-5": { ...none, input: 1_000_000, dollars: 0 } })).toEqual(
      nearly(4, 10),
    );
  });

  it("prices a model the table does not list at the dollars its backend reported, never at zero", () => {
    const bill = billOf(freezePrices([opus]), {
      "claude/claude-opus-5-5": { ...none, input: 1_000_000, dollars: 99 },
      "claude/claude-side-model": { ...none, input: 1_000_000, dollars: 0.42 },
      "tool/web_search": { ...none, dollars: 0.01 },
    });
    expect(bill).toEqual(nearly(4 + 0.42 + 0.01, 10));
  });

  it("refuses to freeze a model with no input or no output price, and takes one of a few cents", () => {
    const cents = freezePrices([{ ...opus, cost: { ...opus.cost, input: 0.1, output: 0.4 } }]);
    expect(cents["claude/claude-opus-5-5"]).toMatchObject({ input: 0.1, output: 0.4 });
    expect(() => freezePrices([{ ...opus, cost: { ...opus.cost, input: 0 } }])).toThrow(/no list price/u);
    expect(() => freezePrices([{ ...opus, cost: { ...opus.cost, output: 0 } }])).toThrow(/no list price/u);
    expect(() =>
      freezePrices([{ ...opus, provider: "local", cost: { ...opus.cost, input: 0, output: -1 } }]),
    ).toThrow(/no list price/u);
    const localZero = freezePrices([
      { ...opus, provider: "local", cost: { ...opus.cost, input: 0, output: 0, tiers: [] } },
    ]);
    expect(localZero["local/claude-opus-5-5"]?.tiers).toBeUndefined();
    const tierSpec = { inputTokensAbove: 200_000, input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 };
    const tieredModel = { ...opus, cost: { ...opus.cost, tiers: [tierSpec] } };
    const tiered = freezePrices([tieredModel]);
    tierSpec.input = 999;
    expect(tiered["claude/claude-opus-5-5"]?.tiers).toEqual([
      { inputTokensAbove: 200_000, input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
    ]);
    expect(billOf(tiered, { "claude/claude-opus-5-5": { ...none, input: 100_000, dollars: 0 } })).toEqual(
      nearly(0.4, 10),
    );
    expect(billOf(tiered, { "claude/claude-opus-5-5": { ...none, input: 300_000, dollars: 0 } })).toEqual(
      nearly(1.2, 10),
    );
    expect(billOf(tiered, { "claude/claude-opus-5-5": { ...none, input: 1_000_000, dollars: 9 } })).toEqual(
      nearly(9, 10),
    );
    expect(billOf(tiered, { "claude/claude-opus-5-5": { ...none, dollars: 0.6 } })).toBe(0);
    expect(billOf(tiered, { "tool/web_search": { ...none, dollars: 0.01 } })).toEqual(nearly(0.01, 10));
    const codexFlat = freezePrices([
      {
        ...opus,
        provider: "openai-codex",
        id: "gpt-5.5",
        cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
      },
    ]);
    expect(
      billOf(codexFlat, { "openai-codex/gpt-5.5": { ...none, cacheWrite: 100_000, dollars: 2.5 } }),
    ).toEqual(nearly(2.5, 10));
  });
});

describe("ledgers", () => {
  it("adds a backend's usages by the key they are filed under, with the dollars it reported", () => {
    const { cacheWrite1h: _unreported, ...short } = usage({ input: 7, output: 1 }, 0.01);
    const ledger = ledgerOf([
      ["codex/a", usage({ input: 100, output: 20, cacheRead: 1000, cacheWrite: 50 }, 0.25)],
      ["codex/a", usage({ input: 300, output: 40, cacheWrite: 10, cacheWrite1h: 10 }, 0.5)],
      ["codex/b", short],
    ]);
    expect(ledger).toEqual({
      "codex/a": { input: 400, output: 60, cacheRead: 1000, cacheWrite: 60, cacheWrite1h: 10, dollars: 0.75 },
      "codex/b": { ...none, input: 7, output: 1, dollars: 0.01 },
    });
  });

  it("takes what a ledger gained since an earlier reading of it, and nothing for a key that did not move", () => {
    const earlier = {
      "faux/a": { ...none, input: 10, output: 5, dollars: 1 },
      "faux/still": { ...none, input: 3, output: 3, dollars: 0.2 },
    };
    const later = {
      "faux/a": { ...none, input: 30, output: 9, cacheRead: 4, dollars: 3 },
      "faux/still": earlier["faux/still"],
      "faux/b": { ...none, input: 7, output: 1, dollars: 0.5 },
    };
    expect(minus(later, earlier)).toEqual({
      "faux/a": { ...none, input: 20, output: 4, cacheRead: 4, dollars: 2 },
      "faux/b": later["faux/b"],
    });
    expect(minus(later, later)).toEqual({});
    expect(
      excess(
        { "faux/a": { ...none, input: 10, dollars: 1.5 } },
        { "faux/a": { ...none, input: 10, dollars: 1 } },
      ),
    ).toEqual({});
    expect(
      excess(
        { "faux/a": { ...none, input: 15, dollars: 1.5 } },
        { "faux/a": { ...none, input: 10, dollars: 1 } },
      ),
    ).toEqual({ "faux/a": { ...none, input: 5, dollars: 0.5 } });
  });
});

describe("a backend's ledger", () => {
  it("reads Claude Code's result by the model that served each call, under its canonical name where it gives one", () => {
    const used = (input: number, costUSD: number) => ({
      inputTokens: input,
      outputTokens: 10,
      cacheReadInputTokens: 100,
      cacheCreationInputTokens: 40,
      webSearchRequests: 0,
      costUSD,
      contextWindow: 200_000,
      maxOutputTokens: 32_000,
    });
    const spend = claudeSpend("claude", {
      total_cost_usd: 1.5,
      modelUsage: {
        "claude-opus-5": { ...used(1000, 1), cacheCreationEphemeral1hInputTokens: 40 },
        "claude-opus-5-20261001": { ...used(500, 0.25), canonicalModel: "claude-opus-5" },
        "claude-haiku-5-5": used(20, 0.25),
      },
    });
    expect(spend).toEqual({
      ledger: {
        "claude/claude-opus-5": {
          input: 1500,
          output: 20,
          cacheRead: 200,
          cacheWrite: 80,
          cacheWrite1h: 40,
          dollars: 1.25,
        },
        "claude/claude-haiku-5-5": {
          input: 20,
          output: 10,
          cacheRead: 100,
          cacheWrite: 40,
          cacheWrite1h: 0,
          dollars: 0.25,
        },
      },
      byServed: true,
      reported: 1.5,
    });
  });

  it("reads pi-durable's usage under the model asked for, a tool's own under tool/<name>, with no total of its own", () => {
    const spend = durableSpend({
      models: { "openai-codex/gpt-6-luna": usage({ input: 900, output: 30 }, 0.4) },
      tools: { web_search: usage({}, 0.01) },
    });
    expect(spend).toEqual({
      ledger: {
        "openai-codex/gpt-6-luna": { ...none, input: 900, output: 30, dollars: 0.4 },
        "tool/web_search": { ...none, dollars: 0.01 },
      },
      byServed: false,
      reported: null,
    });
  });
});

describe("a session's ledger", () => {
  const spend = (input: number, dollars: number) => ({
    ...none,
    input,
    output: 50,
    cacheRead: 5000,
    dollars,
  });
  const turns = { "claude/claude-opus-5-5": spend(100, 0.1) };

  it("is the backend's where it files the turns as served and holds at least their tokens", () => {
    const backend = { "claude/claude-opus-5-5": spend(40_100, 0.3) };
    expect(sessionLedger(backend, turns, turns)).toEqual(backend);
    const dearer = { "claude/claude-opus-5-5": spend(100, 0.3) };
    expect(sessionLedger(dearer, turns, turns)).toEqual(dearer);
  });

  it("bills the turns at the model that served them, and only the backend's excess at the key it filed", () => {
    const ledger = sessionLedger(
      { "openai-codex/gpt-6-luna": spend(1100, 0.12) },
      { "openai-codex/gpt-6-luna": spend(100, 0.1) },
      { "openai-codex/gpt-6.1-sol": spend(100, 0.1) },
    );
    expect(Object.keys(ledger).toSorted()).toEqual(["openai-codex/gpt-6-luna", "openai-codex/gpt-6.1-sol"]);
    expect(ledger["openai-codex/gpt-6.1-sol"]).toEqual(spend(100, 0.1));
    expect(ledger["openai-codex/gpt-6-luna"]).toEqual({ ...none, input: 1000, dollars: nearly(0.02, 10) });
  });

  it("is the turns' own where the backend reported none, a zeroed one, or less than the turns hold", () => {
    for (const backend of [
      null,
      { "claude/claude-opus-5-5": spend(0, 0) },
      { "claude/claude-opus-5-5": spend(99, 0.1) },
    ]) {
      expect(sessionLedger(backend, turns, turns)).toEqual(turns);
    }
    for (const kind of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      const holding = (count: number) => ({ key: { ...none, [kind]: count, dollars: 1 } });
      expect(sessionLedger(holding(8), holding(9), holding(9))).toEqual(holding(9));
    }
  });
});

describe("a seat's meter", () => {
  const catalogued = () => {
    const meter = sessionMeter(opus);
    meter.catalogue({ getModels: () => [served, { ...served, id: "claude-free", cost: { ...zero } }] });
    return meter;
  };

  it("prices a turn at the model that served it where the table lists it, and at the seat's own otherwise", () => {
    const meter = catalogued();
    expect(meter.priceTurn(turn("claude-opus-5", { input: 1_000_000 })).total).toEqual(nearly(2, 10));
    expect(meter.priceTurn(turn("claude-free", { input: 1_000_000 })).total).toEqual(nearly(4, 10));
    expect(meter.priceTurn(turn("claude-unknown", { input: 1_000_000 })).total).toEqual(nearly(4, 10));
    expect(meter.priceTurn(turn(undefined, { input: 1_000_000 })).total).toEqual(nearly(4, 10));
  });

  it("prices a turn at the seat's own model before the catalogue is read", () => {
    const meter = sessionMeter(opus);
    const drifted = turn("claude-opus-5", { input: 1_000_000 });
    drifted.usage.cost = meter.priceTurn(drifted);
    expect(drifted.usage.cost.total).toEqual(nearly(4, 10));
    meter.catalogue({ getModels: () => [served] });
    expect(meter.priceTurn(drifted).total).toEqual(nearly(2, 10));
  });

  it("bills a seat Claude Code served on its result, a compaction included, with the total it reported", () => {
    const meter = catalogued();
    const turns = [turn("claude-opus-5", { input: 100_000, output: 1000 }, 0.21)];
    const backend = claudeSpend("claude", {
      total_cost_usd: 1.23,
      modelUsage: {
        "claude-opus-5": {
          inputTokens: 500_000,
          outputTokens: 1000,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          webSearchRequests: 0,
          costUSD: 1.01,
          contextWindow: 200_000,
          maxOutputTokens: 32_000,
        },
      },
    });
    expect(meter.spent(turns, backend)).toEqual({
      turns: 1,
      tokens: { ...none, input: 500_000, output: 1000 },
      billed: nearly(1.01, 10),
      reportedCost: 1.23,
    });
  });

  it("bills a seat with no backend ledger read on its turns, and reports no total", () => {
    const meter = catalogued();
    const turns = [turn("claude-opus-5", { input: 1_000_000 }), turn(undefined, { output: 100_000 })];
    expect(meter.spent(turns, null)).toEqual({
      turns: 2,
      tokens: { ...none, input: 1_000_000, output: 100_000 },
      billed: nearly(4, 10),
      reportedCost: null,
    });
  });

  it("bills a seat pi-durable served on its turns as served and its ledger's excess at the model asked for", () => {
    const meter = catalogued();
    const turns = [turn("claude-opus-5", { input: 1_000_000 }, 2)];
    const backend = durableSpend({
      models: { "claude/claude-opus-5-5": usage({ input: 1_500_000 }, 6) },
      tools: {},
    });
    expect(meter.spent(turns, backend)).toEqual({
      turns: 1,
      tokens: { ...none, input: 1_500_000 },
      billed: nearly(4, 10),
      reportedCost: null,
    });
  });

  it("gives a seat that never sat nothing spent", () => {
    expect(NOTHING_SPENT).toEqual({ turns: 0, tokens: none, billed: 0, reportedCost: null });
  });

  it("preserves reported backend dollars for models with tiered pricing", () => {
    const tiered = {
      ...opus,
      id: "claude-tiered",
      cost: {
        ...opus.cost,
        tiers: [{ inputTokensAbove: 100_000, input: 8, output: 40, cacheRead: 0.8, cacheWrite: 10 }],
      },
    };
    const prices = freezePrices([tiered]);
    expect(billOf(prices, { "claude/claude-tiered": { ...none, input: 100_000, dollars: 0.85 } })).toEqual(
      nearly(0.85, 10),
    );
  });

  it("re-prices served-model drift at the served model's own tiers instead of leaking requested-model dollars", () => {
    const requestedTiered = {
      ...opus,
      provider: "openai-codex",
      id: "gpt-6.3-astra",
      cost: {
        input: 8,
        output: 40,
        cacheRead: 0.4,
        cacheWrite: 10,
        tiers: [{ inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
      },
    };
    const servedTiered = {
      ...requestedTiered,
      id: "gpt-6.2-sol",
      cost: {
        input: 2,
        output: 10,
        cacheRead: 0.1,
        cacheWrite: 2.5,
        tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
      },
    };
    const meter = sessionMeter(requestedTiered);
    meter.catalogue({ getModels: () => [requestedTiered, servedTiered] });
    servedTiered.cost.input = 40;
    const [firstTier] = servedTiered.cost.tiers;
    if (firstTier !== undefined) firstTier.input = 40;
    const driftedLow = {
      provider: "openai-codex",
      model: "gpt-6.3-astra",
      responseModel: "gpt-6.2-sol",
      usage: usage({ input: 100_000 }, 0.8),
    };
    const driftedHigh = {
      provider: "openai-codex",
      model: "gpt-6.3-astra",
      responseModel: "gpt-6.2-sol",
      usage: usage({ input: 300_000 }, 4.8),
    };
    const servedFastUsage = usage({ cacheWrite: 100_000 }, 0.5);
    servedFastUsage.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0.5, total: 0.5 };
    markServedCost("openai-codex/gpt-6.2-sol", servedFastUsage);
    const driftedServedFast = {
      provider: "openai-codex",
      model: "gpt-6.3-astra",
      responseModel: "gpt-6.2-sol",
      usage: servedFastUsage,
    };
    expect(meter.priceTurn(driftedLow).total).toEqual(nearly(0.2, 10));
    expect(meter.priceTurn(driftedHigh).total).toEqual(nearly(1.2, 10));
    expect(meter.priceTurn(driftedLow)).toMatchObject({
      input: nearly(0.2, 10),
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: nearly(0.2, 10),
    });
    expect(meter.priceTurn(driftedServedFast)).toMatchObject({
      input: 0,
      cacheWrite: nearly(0.5, 10),
      total: nearly(0.5, 10),
    });
    expect(meter.spent([driftedServedFast], null).billed).toEqual(nearly(0.5, 10));
    servedFastUsage.cacheWrite += 50_000;
    expect(meter.priceTurn(driftedServedFast)).toMatchObject({
      cacheWrite: nearly(0.375, 10),
      total: nearly(0.375, 10),
    });
    const nonDrifted = {
      provider: "openai-codex",
      model: "gpt-6.3-astra",
      usage: usage({ input: 100_000 }, 0),
    };
    nonDrifted.usage.cost = meter.priceTurn(nonDrifted);
    expect(nonDrifted.usage.cost.total).toEqual(nearly(0.8, 10));
    nonDrifted.usage.input += 50_000;
    expect(meter.priceTurn(nonDrifted).total).toEqual(nearly(1.2, 10));
    nonDrifted.usage.cost = meter.priceTurn(nonDrifted);
    nonDrifted.usage.input = 0;
    nonDrifted.usage.output = 150_000;
    expect(meter.priceTurn(nonDrifted).total).toEqual(nearly(6, 10));
    const threeShort = [1, 2, 3].map(() => ({
      provider: "openai-codex",
      model: "gpt-6.3-astra",
      usage: usage({ input: 100_000 }, 0),
    }));
    expect(meter.spent(threeShort, null).billed).toEqual(nearly(2.4, 10));
    const datedRequested = { ...requestedTiered, id: "gpt-6.3-astra-2026-12-01" };
    const datedMeter = sessionMeter(datedRequested);
    datedMeter.catalogue({ getModels: () => [requestedTiered, datedRequested] });
    const datedTurn = {
      provider: "openai-codex",
      model: "gpt-6.3-astra-2026-12-01",
      usage: usage({ input: 100_000 }, 1.6),
    };
    const datedBackend = durableSpend({
      models: { "openai-codex/gpt-6.3-astra-2026-12-01": usage({ input: 200_000 }, 2.4) },
      tools: {},
    });
    expect(datedMeter.spent([datedTurn], datedBackend).billed).toEqual(nearly(2.4, 10));
    const pricedLow = { ...driftedLow, usage: { ...driftedLow.usage, cost: meter.priceTurn(driftedLow) } };
    expect(meter.priceTurn(pricedLow).total).toEqual(nearly(0.2, 10));
    expect(meter.spent([pricedLow], null).billed).toEqual(nearly(0.2, 10));
    const backend = durableSpend({
      models: { "openai-codex/gpt-6.3-astra": usage({ input: 200_000 }, 1.6) },
      tools: {},
    });
    expect(meter.spent([driftedLow], backend).billed).toEqual(nearly(1, 10));
    const exactCancel = durableSpend({
      models: { "openai-codex/gpt-6.3-astra": usage({ input: 100_000 }, 0.8) },
      tools: {},
    });
    expect(
      meter.spent([{ ...driftedLow, usage: usage({ input: 100_000 }, 0.2) }], exactCancel).billed,
    ).toEqual(nearly(0.2, 10));
  });
});

describe("what a log holds billed", () => {
  it("sets the backend's totals beside the bill on the same endings, and counts an ending with no total only as a record", () => {
    const line = costLine([
      event("solve.finished", { solve: "s-1", billed: 2, reportedCost: 2.2 }),
      event("build.finished", { session: "b-1", billed: 1, reportedCost: 1.1 }),
      event("exam.finished", { session: "x-1", billed: 5 }),
      event("exam.finished", { session: "x-2", billed: null }),
      event("solve.started", { solve: "s-2", billed: 7, reportedCost: 7 }),
    ]);
    expect(line).toMatch(/\$3\.30\D+2\D+3\D+\$3\.00\D+\+10\.0%/u);
    expect(costLine([])).toEndWith("$0.00 on the same");
  });

  it("gives each ask of one conversation its own share of the backend's total, and none where a read gave no total", () => {
    expect([reportedShare(5, 0), reportedShare(7, 5), reportedShare(5, 5)]).toEqual([5, 2, 0]);
    expect([reportedShare(null, 5), reportedShare(9, null)]).toEqual([null, null]);
    const asks = (second: number | null) => [
      event("exam.finished", { session: "x-1", billed: 4, reportedCost: reportedShare(5, 0) }),
      event("exam.finished", { session: "x-2", billed: 2, reportedCost: second }),
    ];
    expect(costLine(asks(reportedShare(7, 5)))).toMatch(/\$7\.00\D+2\D+2\D+\$6\.00\D+\+16\.7%/u);
    expect(costLine(asks(null))).toMatch(/\$5\.00\D+1\D+2\D+\$4\.00\D+\+25\.0%/u);
  });

  it("bills each role its own, the Examiner the solves its sessions asked for, and leaves out a role with no event", () => {
    const spend = spendOf([
      event("exam.started", { session: "x-1" }),
      event("solve.started", { solve: "s-1", comparison: "x-1" }),
      event("solve.finished", { solve: "s-1", billed: 1 }),
      event("exam.finished", { session: "x-1", billed: 0.5 }),
      event("solve.started", { solve: "s-2", comparison: "c-1" }),
      event("solve.finished", { solve: "s-2", billed: 2 }),
      event("referee.finding", { solve: "s-2", reader: "r-1", billed: 0.125 }),
      event("build.started", { session: "b-1" }),
      event("build.turn", { session: "b-1", usage: { cost: { total: 0.25 } } }),
      event("solve.started", { solve: "s-3", comparison: "x-1" }),
      event("solve.turn", { solve: "s-3", usage: { cost: { total: 0.75 } } }),
    ]);
    expect(spend).toEqual([
      ["examiner", 2.25],
      ["solver", 2],
      ["builder", 0.25],
      ["referee", 0.125],
    ]);
  });

  it("bills any stretch of a log for the endings in it, and nothing before its first event", () => {
    const bills = [1, 2, 4, 8, 16];
    const events = bills.map((billed, i) => event("solve.finished", { solve: `s-${String(i)}`, billed }));
    const points = Array.from({ length: bills.length + 2 }, (_, i) => i);
    for (const from of points)
      for (const to of points.slice(from))
        expect(billedBetween(events, from, to)).toBe(sum(bills.slice(from, to)));
    expect(billedBetween(events, 2)).toBe(28);
    expect([billedAll(events, -1), billedAll(events, 1), billedAll(events), spendOf(events, -1)]).toEqual([
      0,
      3,
      31,
      [],
    ]);
  });

  it("splits a round's bill into its Builder session's own, the session's whole span and its comparison's", () => {
    const events = [
      event("build.started", { session: "b-1" }),
      event("solve.started", { solve: "p-1" }),
      event("solve.finished", { solve: "p-1", billed: 1 }),
      event("exam.finished", { session: "x-1", billed: 4 }),
      event("build.finished", { session: "b-1", billed: 0.5 }),
      event("solve.started", { solve: "s-1", comparison: "b-1" }),
      event("solve.finished", { solve: "s-1", billed: 2 }),
      event("solve.started", { solve: "s-2", comparison: "b-1" }),
      event("solve.turn", { solve: "s-2", usage: { cost: { total: 0.25 } } }),
    ];
    expect(billedParts(events, "b-1")).toEqual({ session: 1.5, span: 5.5, comparison: 2.25 });
    expect(billedParts(events, "b-unknown")).toEqual({ session: 0, span: 0, comparison: 0 });
    expect(billedFor(events, "b-1")).toBe(5.5 + 2.25);
  });

  it("closes prior draft spans, sorts overlapping unions, bounds waits, and caps overload samples", () => {
    const m = (minute: number) => Date.UTC(2026, 10, 1, 0, minute);
    const at = (minute: number, kind: EventKind, data: JsonObject): LogEvent => ({
      at: new Date(m(minute)).toISOString(),
      kind,
      data,
    });
    expect(
      spansOf([
        at(0, "draft.started", { session: "d-1" }),
        at(5, "draft.started", { session: "d-2" }),
        at(12, "build.turn", { session: "b-1" }),
      ]),
    ).toEqual([
      { part: "examiner", id: "d-1", from: m(0), until: m(5) },
      { part: "examiner", id: "d-2", from: m(5), until: m(12) },
    ]);
    expect(
      unionMs([
        { from: 10, until: 20 },
        { from: 0, until: 15 },
      ]),
    ).toBe(20);
    expect(
      waitedMs(
        [
          { from: 0, until: 5 },
          { from: 8, until: 14 },
          { from: 20, until: 30 },
        ],
        10,
        18,
      ),
    ).toBe(4);
    expect(
      waitsOf([
        at(10, "campaign.waited", { ms: 60_000 }),
        at(12, "campaign.waited", { for: "network", ms: 600_000 }),
        at(13, "campaign.waited", { for: "other", ms: 60_000 }),
        at(15, "build.turn", { session: "b-1" }),
      ]),
    ).toEqual([
      { from: m(12), until: m(15), kind: "network" },
      { from: m(9), until: m(10), kind: "load" },
    ]);
    expect(
      overloadOf([
        at(0, "solve.started", { load: 8, cores: 0 }),
        at(5, "solve.started", { load: 8, cores: 4 }),
        at(7, "campaign.waited", { ms: 60_000 }),
        at(10, "solve.started", { load: 4, cores: 4 }),
        at(30, "solve.finished", { load: 4 }),
      ])(m(5), m(30)),
    ).toBe(0.5 * 4 * 60_000);
    expect(overloadOf([at(0, "solve.started", { load: 8, cores: 4 })])(m(20), m(30))).toBe(0);
    expect(
      overloadOf([at(5, "solve.started", { load: 8, cores: 4 }), at(30, "solve.finished", { load: 4 })])(
        m(0),
        m(30),
      ),
    ).toBe(0.5 * 15 * 60_000);
    expect(activeClockOf([])(new Date(m(10)).toISOString())).toBe(0);
    const clock = activeClockOf([
      at(5, "build.started", { session: "b-1" }),
      at(10, "campaign.waited", { ms: 120_000 }),
    ]);
    expect([clock("not-a-date"), clock(new Date(m(5)).toISOString())]).toEqual([0, 0]);
    expect(clock(new Date(m(15)).toISOString())).toBeCloseTo(8 / 60, 10);
    expect(sumSpent([])).toEqual(NOTHING_SPENT);
    const s1 = {
      turns: 2,
      billed: 1.5,
      reportedCost: 2,
      tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, cacheWrite1h: 50 },
    };
    const s2 = {
      turns: 3,
      billed: 0.5,
      reportedCost: 1,
      tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cacheWrite1h: 5 },
    };
    expect(sumSpent([s1, s2])).toEqual({
      turns: 5,
      billed: 2,
      reportedCost: 3,
      tokens: { input: 11, output: 22, cacheRead: 33, cacheWrite: 44, cacheWrite1h: 55 },
    });
    expect(sumSpent([s1, { ...s2, reportedCost: null }]).reportedCost).toBeNull();
    expect(sumSpent([{ ...s1, reportedCost: null }, s2]).reportedCost).toBeNull();
  });
});
