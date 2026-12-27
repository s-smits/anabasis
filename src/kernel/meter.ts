import type { ModelUsage } from "@anthropic-ai/claude-agent-sdk";
import type { Api, AssistantMessage, Model, Models, Usage } from "@earendil-works/pi-ai";
import { calculateCost } from "@earendil-works/pi-ai/models";
import type { UsageState } from "@earendil-works/pi-durable";
import { asString, isNumber, isString, memoByArray, numberOf } from "../meta/json-shape.ts";
import { type EventKind, eventsOf, type LogEvent } from "./log.ts";
import { examinerSessions } from "./solves.ts";
import { ownersOf, ROLE_ENDS, unfinished } from "./trace.ts";

interface PriceTier {
  readonly inputTokensAbove: number;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}
interface Price {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly tiers?: readonly PriceTier[];
}
export type PriceTable = Readonly<Record<string, Price>>;
type Tokens = Readonly<Record<"input" | "output" | "cacheRead" | "cacheWrite" | "cacheWrite1h", number>>;
type Spend = Tokens & { readonly dollars: number };
export type Ledger = Readonly<Record<string, Spend>>;
export interface BackendSpend {
  readonly ledger: Ledger;
  readonly byServed: boolean;
  readonly reported: number | null;
}
export type Spent = Readonly<{ turns: number; tokens: Tokens; billed: number; reportedCost: number | null }>;
type Turn = Pick<AssistantMessage, "provider" | "model" | "responseModel" | "usage">;
interface Parts {
  session: number;
  span: number;
  comparison: number;
}

const TOKEN_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"] as const;
const FIELDS = [...TOKEN_FIELDS, "dollars"] as const;
const NO_TOKENS: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
const NONE: Spend = { ...NO_TOKENS, dollars: 0 };
export const NOTHING_SPENT: Spent = { turns: 0, tokens: NO_TOKENS, billed: 0, reportedCost: null };

const BILLED_KINDS: readonly EventKind[] = [...Object.values(ROLE_ENDS).flat(), "diagnosis.recorded"];
const BUILD_STARTED = "build.started";
const BILL_SPAN_KINDS: readonly EventKind[] = [BUILD_STARTED, ...BILLED_KINDS];
const ROLES = new Map([
  ["solve", "solver"],
  ["build", "builder"],
  ["exam", "examiner"],
  ["draft", "examiner"],
  ["referee", "referee"],
  ["diagnosis", "diagnoser"],
]);
const ROLE_ORDER = [...new Set(ROLES.values())];

export const priceKey = (model: Pick<Model<Api>, "provider" | "id">): string =>
  `${model.provider}/${model.id}`;
const priced = ({ provider, cost }: Pick<Model<Api>, "provider" | "cost">) =>
  provider === "local" ? cost.input >= 0 && cost.output >= 0 : cost.input > 0 && cost.output > 0;

export function sumSpent(items: readonly Spent[]): Spent {
  const [first, ...rest] = items;
  if (first === undefined) return NOTHING_SPENT;
  let { turns, billed, reportedCost } = first;
  const tokens = { ...first.tokens };
  for (const next of rest) {
    turns += next.turns;
    billed += next.billed;
    reportedCost =
      reportedCost !== null && next.reportedCost !== null ? reportedCost + next.reportedCost : null;
    for (const field of TOKEN_FIELDS) tokens[field] += next.tokens[field];
  }
  return { turns, billed, reportedCost, tokens };
}

export function freezePrices(models: readonly Model<Api>[]): PriceTable {
  return Object.freeze(
    Object.fromEntries(
      models.map((model) => {
        if (!priced(model)) throw new Error(`${priceKey(model)} has no list price to freeze`);
        const { input, output, cacheRead, cacheWrite, tiers } = model.cost;
        const frozenTiers =
          tiers !== undefined && tiers.length > 0
            ? Object.freeze(
                tiers.map(({ inputTokensAbove, input: ti, output: to, cacheRead: tcr, cacheWrite: tcw }) =>
                  Object.freeze({ inputTokensAbove, input: ti, output: to, cacheRead: tcr, cacheWrite: tcw }),
                ),
              )
            : undefined;
        return [
          priceKey(model),
          Object.freeze({
            input,
            output,
            cacheRead,
            cacheWrite,
            ...(frozenTiers === undefined ? {} : { tiers: frozenTiers }),
          }),
        ];
      }),
    ),
  );
}

function sum(entries: Iterable<readonly [string, Spend, number]>): Ledger {
  const ledger = new Map<string, Record<(typeof FIELDS)[number], number>>();
  for (const [key, spend, sign] of entries) {
    const held = ledger.get(key) ?? { ...NONE };
    for (const field of FIELDS) held[field] += sign * spend[field];
    ledger.set(key, held);
  }
  return Object.fromEntries([...ledger].filter(([, spend]) => FIELDS.some((field) => spend[field] !== 0)));
}

const signed = (ledger: Ledger, sign: number) =>
  Object.entries(ledger).map(([key, spend]) => [key, spend, sign] as const);
const totalOf = (ledger: Ledger): Spend =>
  sum(Object.values(ledger).map((spend) => ["", spend, 1] as const))[""] ?? NONE;
const tokensOf = ({ dollars: _dollars, ...tokens }: Spend): Tokens => tokens;
const sizeOf = ({
  input,
  output,
  cacheRead,
  cacheWrite,
}: Pick<Tokens, "input" | "output" | "cacheRead" | "cacheWrite">) => input + output + cacheRead + cacheWrite;

export const ledgerOf = (entries: Iterable<readonly [string, Usage]>): Ledger =>
  sum(
    Array.from(
      entries,
      ([key, { input, output, cacheRead, cacheWrite, cacheWrite1h = 0, cost }]) =>
        [key, { input, output, cacheRead, cacheWrite, cacheWrite1h, dollars: cost.total }, 1] as const,
    ),
  );

export const minus = (later: Ledger, earlier: Ledger): Ledger =>
  sum([...signed(later, 1), ...signed(earlier, -1)]);

export const plus = (first: Ledger, second: Ledger): Ledger =>
  sum([...signed(first, 1), ...signed(second, 1)]);

export function excess(later: Ledger, earlier: Ledger): Ledger {
  const positive: [string, Spend][] = [];
  for (const [key, diff] of Object.entries(minus(later, earlier))) {
    const clamped = {
      input: Math.max(0, diff.input),
      output: Math.max(0, diff.output),
      cacheRead: Math.max(0, diff.cacheRead),
      cacheWrite: Math.max(0, diff.cacheWrite),
      cacheWrite1h: Math.max(0, diff.cacheWrite1h),
      dollars: Math.max(0, diff.dollars),
    };
    if (TOKEN_FIELDS.some((field) => clamped[field] > 0)) positive.push([key, clamped]);
  }
  return Object.fromEntries(positive);
}

export function claudeSpend(
  provider: string,
  result: { readonly total_cost_usd: number; readonly modelUsage: Readonly<Record<string, ModelUsage>> },
): BackendSpend {
  const ledger = sum(
    Object.entries(result.modelUsage).map(([name, used]) => [
      `${provider}/${used.canonicalModel ?? name}`,
      {
        input: used.inputTokens,
        output: used.outputTokens,
        cacheRead: used.cacheReadInputTokens,
        cacheWrite: used.cacheCreationInputTokens,
        cacheWrite1h: used.cacheCreationEphemeral1hInputTokens ?? 0,
        dollars: used.costUSD,
      },
      1,
    ]),
  );
  return { ledger, byServed: true, reported: result.total_cost_usd };
}

export const durableSpend = (usage: Pick<UsageState, "models" | "tools">): BackendSpend => ({
  ledger: ledgerOf([
    ...Object.entries(usage.models),
    ...Object.entries(usage.tools).map(([n, s]) => [`tool/${n}`, s] as const),
  ]),
  byServed: false,
  reported: null,
});

const isTiered = (price: Price): boolean => price.tiers !== undefined && price.tiers.length > 0;

const costOf = (price: Price, used: Tokens) =>
  (price.input * (used.input + 2 * used.cacheWrite1h) +
    price.output * used.output +
    price.cacheRead * used.cacheRead +
    price.cacheWrite * (used.cacheWrite - used.cacheWrite1h)) /
  1_000_000;

export function billOf(prices: PriceTable, ledger: Ledger): number {
  let total = 0;
  for (const [key, spend] of Object.entries(ledger)) {
    const price = prices[key];
    if (price === undefined) {
      total += spend.dollars;
      continue;
    }
    if (sizeOf(spend) === 0) continue;
    const perTurn = isTiered(price) || key.startsWith("openai-codex/");
    total += perTurn && spend.dollars > 0 ? spend.dollars : costOf(price, spend);
  }
  return total;
}

export const sessionLedger = (backend: Ledger | null, filed: Ledger, served: Ledger): Ledger =>
  backend === null || sizeOf(totalOf(backend)) < sizeOf(totalOf(filed))
    ? served
    : sum([...signed(served, 1), ...signed(filed, -1), ...signed(backend, 1)]);

export const scaleCost = (cost: Usage["cost"], factor: number): Usage["cost"] => {
  if (factor === 1) return cost;
  const input = cost.input * factor;
  const output = cost.output * factor;
  const cacheRead = cost.cacheRead * factor;
  const cacheWrite = cost.cacheWrite * factor;
  return { ...cost, input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
};

const servedCostFingerprints = new WeakMap<Usage["cost"], string>();

const usageFingerprint = (key: string, usage: Usage): string =>
  `${key}|${String(usage.input)}|${String(usage.output)}|${String(usage.cacheRead)}|${String(usage.cacheWrite)}|${String(usage.cacheWrite1h ?? 0)}`;

export function markServedCost(key: string, usage: Usage): Usage["cost"] {
  servedCostFingerprints.set(usage.cost, usageFingerprint(key, usage));
  return usage.cost;
}

const hasServedCost = (key: string, usage: Usage): boolean =>
  servedCostFingerprints.get(usage.cost) === usageFingerprint(key, usage);

const priceFor = (model: Model<Api>, usage: Usage): Usage["cost"] =>
  calculateCost(model, { ...usage, cost: { ...usage.cost } });

const snapshotModel = (model: Model<Api>): Model<Api> => ({
  ...model,
  cost: {
    ...model.cost,
    ...(model.cost.tiers === undefined ? {} : { tiers: model.cost.tiers.map((tier) => ({ ...tier })) }),
  },
});

const DATED_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/u;
export const canonicalModelId = (id: string): string => id.replace(DATED_SUFFIX, "");

export function sessionMeter(model: Model<Api>) {
  let prices = freezePrices([model]);
  const own = priceKey(model);
  const fallbackModel = snapshotModel(model);
  let byKey = new Map<string, Model<Api>>([[own, fallbackModel]]);
  const canonicalKey = (key: string): string => {
    const base = canonicalModelId(key);
    return base !== key && Object.hasOwn(prices, base) ? base : key;
  };
  const servedKey = ({ responseModel }: Turn) => {
    const base = canonicalKey(own);
    if (responseModel === undefined) return base;
    const key = canonicalKey(priceKey({ provider: model.provider, id: responseModel }));
    return Object.hasOwn(prices, key) ? key : base;
  };
  const turnCost = (turn: Turn): Usage["cost"] => {
    const key = servedKey(turn);
    if (hasServedCost(key, turn.usage)) return turn.usage.cost;
    const requestedKey = canonicalKey(priceKey({ provider: turn.provider, id: turn.model }));
    const price = prices[key];
    if (
      key === requestedKey &&
      !servedCostFingerprints.has(turn.usage.cost) &&
      price !== undefined &&
      isTiered(price) &&
      sizeOf(turn.usage) > 0 &&
      turn.usage.cost.total > 0
    ) {
      return markServedCost(key, turn.usage);
    }
    const cost = priceFor(byKey.get(key) ?? fallbackModel, turn.usage);
    servedCostFingerprints.set(cost, usageFingerprint(key, turn.usage));
    return cost;
  };
  const turnsOf = (turns: readonly Turn[], keyOf: (turn: Turn) => string, reprice: boolean) =>
    ledgerOf(
      turns.map((turn) => {
        const key = keyOf(turn);
        if (!reprice) return [key, turn.usage] as const;
        if (hasServedCost(key, turn.usage)) return [key, turn.usage] as const;
        const requestedKey = canonicalKey(priceKey({ provider: turn.provider, id: turn.model }));
        const price = prices[key];
        const needsPrice =
          key !== requestedKey ||
          servedCostFingerprints.has(turn.usage.cost) ||
          (price !== undefined && isTiered(price) && turn.usage.cost.total <= 0);
        return [
          key,
          needsPrice
            ? { ...turn.usage, cost: priceFor(byKey.get(key) ?? fallbackModel, turn.usage) }
            : turn.usage,
        ] as const;
      }),
    );
  return {
    catalogue: (models: Pick<Models, "getModels">) => {
      const listed = [...models.getModels(model.provider).filter(priced), model];
      prices = freezePrices(listed);
      byKey = new Map(listed.map((each) => [priceKey(each), snapshotModel(each)]));
    },
    priceTurn: turnCost,
    turns: (turns: readonly Turn[]) => turnsOf(turns, servedKey, true),
    canonical: (ledger: Ledger) =>
      sum(Object.entries(ledger).map(([key, spend]) => [canonicalKey(key), spend, 1] as const)),
    rows: (ledger: Ledger) =>
      Object.entries(ledger).map(([key, spend]) => ({
        model: key,
        ...tokensOf(spend),
        cost: { total: billOf(prices, { [key]: spend }) },
      })),
    spent: (turns: readonly Turn[], backend: BackendSpend | null): Spent => {
      const served = turnsOf(turns, servedKey, true);
      if (backend === null) {
        return {
          turns: turns.length,
          tokens: tokensOf(totalOf(served)),
          billed: billOf(prices, served),
          reportedCost: null,
        };
      }
      const filed = backend.byServed
        ? served
        : turnsOf(turns, (turn) => `${turn.provider}/${turn.model}`, false);
      const ledger = sessionLedger(backend.ledger, filed, served);
      return {
        turns: turns.length,
        tokens: tokensOf(totalOf(ledger)),
        billed: billOf(prices, ledger),
        reportedCost: backend.reported,
      };
    },
  };
}

export const roleOf = (kind: string): string | undefined => ROLES.get(kind.split(".")[0] ?? "");

function computeBilledAll(events: readonly LogEvent[], upTo = events.length): number {
  let total = 0;
  for (const { event } of eventsOf(events, BILLED_KINDS, upTo)) total += numberOf(event.data.billed);
  return unfinished(events, upTo).reduce((all, { dollars }) => all + dollars, total);
}

const fullBilledAll = memoByArray((events: readonly LogEvent[]) => computeBilledAll(events));
export const billedAll = (events: readonly LogEvent[], upTo?: number): number =>
  upTo === undefined ? fullBilledAll(events) : computeBilledAll(events, upTo);
export const reportedShare = (total: number | null, before: number | null): number | null =>
  total === null || before === null ? null : Math.max(0, total - before);
export const billedBetween = (events: readonly LogEvent[], from: number, to = events.length): number => {
  const before = (at: number) => (at < events.length ? billedAll(events, at - 1) : billedAll(events));
  return before(to) - before(from);
};

export function costLine(events: readonly LogEvent[]): string {
  let [records, covered, backend, billed] = [0, 0, 0, 0];
  for (const { event } of eventsOf(events, BILLED_KINDS)) {
    const own = event.data.billed;
    if (!isNumber(own)) continue;
    records += 1;
    if (!isNumber(event.data.reportedCost)) continue;
    covered += 1;
    backend += event.data.reportedCost;
    billed += own;
  }
  const off =
    billed > 0 ? ` (${backend >= billed ? "+" : ""}${((backend / billed - 1) * 100).toFixed(1)}%)` : "";
  return `backend $${backend.toFixed(2)} on ${String(covered)} of ${String(records)} ending records, calculated $${billed.toFixed(2)} on the same${off}`;
}

export const billedFor = (events: readonly LogEvent[], id: string): number => {
  const { span, comparison } = billedParts(events, id);
  return span + comparison;
};

const billedIndex = memoByArray((events: readonly LogEvent[]): Map<string, Parts> => {
  const [owners, map, active] = [ownersOf(events), new Map<string, Parts>(), new Set<string>()];
  const add = (id: string, key: keyof Parts, dollars: number) => {
    const held = map.get(id) ?? { session: 0, span: 0, comparison: 0 };
    held[key] += dollars;
    map.set(id, held);
  };
  for (const { event } of eventsOf(events, BILL_SPAN_KINDS)) {
    const session = asString(event.data.session);
    const own = event.data.billed;
    if (event.kind === BUILD_STARTED) {
      if (session !== null) active.add(session);
    } else if (isNumber(own)) {
      const of = isString(event.data.solve) ? event.data.solve : event.data.reader;
      const owner = isString(of) ? owners.get(of) : undefined;
      const by = owner?.by ?? asString(event.data.comparison);
      for (const build of active) {
        add(build, "span", own);
        if ((session === null || session === build) && (by === null || by === build))
          add(build, "session", own);
      }
      if (by !== null && owner?.asked !== false && !active.has(by)) add(by, "comparison", own);
    }
    if (event.kind === "build.finished" && session !== null) active.delete(session);
  }
  for (const { of, id: which, dollars } of unfinished(events)) {
    if (!isString(which)) continue;
    if (of === "build") {
      add(which, "span", dollars);
      add(which, "session", dollars);
    } else {
      const owner = owners.get(which);
      if (owner?.by !== undefined) add(owner.by, owner.asked ? "comparison" : "session", dollars);
    }
  }
  return map;
});

export function billedParts(events: readonly LogEvent[], id: string): Readonly<Parts> {
  return { ...(billedIndex(events).get(id) ?? { session: 0, span: 0, comparison: 0 }) };
}

export function spendOf(events: readonly LogEvent[], upTo = events.length): [string, number][] {
  const [sessions, owners, billed] = [
    examinerSessions(events, upTo),
    ownersOf(events),
    new Map<string, number>(),
  ];
  const add = (kind: string, solve: unknown, dollars: number) => {
    const base = roleOf(kind);
    const owner = isString(solve) ? owners.get(solve) : undefined;
    const role = base === "solver" && owner?.asked === true && sessions.has(owner.by) ? "examiner" : base;
    if (role !== undefined) billed.set(role, (billed.get(role) ?? 0) + dollars);
  };
  for (const { event } of eventsOf(events, BILLED_KINDS, upTo))
    add(event.kind, event.data.solve, numberOf(event.data.billed));
  for (const { of, id, dollars } of unfinished(events, upTo)) add(of, id, dollars);
  return ROLE_ORDER.flatMap((role): [string, number][] => {
    const amount = billed.get(role);
    return amount === undefined ? [] : [[role, amount]];
  }).toSorted(([, a], [, b]) => b - a);
}
