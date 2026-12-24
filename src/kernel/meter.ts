import type { ModelUsage } from "@anthropic-ai/claude-agent-sdk";
import type { Api, AssistantMessage, Model, Models, Usage } from "@earendil-works/pi-ai";
import type { UsageState } from "@earendil-works/pi-durable";
import { asNumber, asString, isNumber, isString, memoByArray } from "../meta/json-shape.ts";
import { type EventKind, eventsOf, type LogEvent } from "./log.ts";
import { examinerSessions } from "./solves.ts";
import { ownersOf, unfinished } from "./trace.ts";

interface Price {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly tiered?: true;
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

const BILLED_KINDS: readonly EventKind[] = [
  "solve.finished",
  "build.finished",
  "exam.finished",
  "draft.finished",
  "referee.finding",
  "referee.draft",
  "referee.practice",
  "referee.brief",
  "referee.pair",
  "diagnosis.recorded",
];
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
        return [
          priceKey(model),
          Object.freeze({
            input,
            output,
            cacheRead,
            cacheWrite,
            ...(tiers !== undefined && tiers.length > 0 ? { tiered: true as const } : {}),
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
const sizeOf = ({ input, output, cacheRead, cacheWrite }: Tokens) => input + output + cacheRead + cacheWrite;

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

function tokenCostParts(
  rates: Pick<Price, "input" | "output" | "cacheRead" | "cacheWrite">,
  u: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly cacheWrite1h?: number;
    readonly imageOutput?: number;
  },
  imageRate?: number,
) {
  const longWrite = u.cacheWrite1h ?? 0;
  const imageTokens = imageRate === undefined ? 0 : Math.min(u.output, u.imageOutput ?? u.output);
  const input = (rates.input * u.input) / 1_000_000;
  const output = (rates.output * (u.output - imageTokens) + (imageRate ?? 0) * imageTokens) / 1_000_000;
  const cacheRead = (rates.cacheRead * u.cacheRead) / 1_000_000;
  const cacheWrite =
    (rates.cacheWrite * (u.cacheWrite - longWrite) + rates.input * 2 * longWrite) / 1_000_000;
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}

export function billOf(prices: PriceTable, ledger: Ledger): number {
  let total = 0;
  for (const [key, spend] of Object.entries(ledger)) {
    const price = prices[key];
    total +=
      price === undefined || (price.tiered === true && spend.dollars > 0)
        ? spend.dollars
        : tokenCostParts(price, spend).total;
  }
  return total;
}

export const sessionLedger = (backend: Ledger | null, filed: Ledger, served: Ledger): Ledger =>
  backend === null || sizeOf(totalOf(backend)) < sizeOf(totalOf(filed))
    ? served
    : sum([...signed(served, 1), ...signed(filed, -1), ...signed(backend, 1)]);

function priceUsage(model: Model<Api>, usage: Usage): Usage["cost"] {
  const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  let rates: Pick<Model<Api>["cost"], "input" | "output" | "cacheRead" | "cacheWrite"> = model.cost;
  let matched = -1;
  for (const tier of model.cost.tiers ?? []) {
    if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matched)
      [rates, matched] = [tier, tier.inputTokensAbove];
  }
  return { ...tokenCostParts(rates, usage, model.cost.imageOutput), totalFromProvider: false };
}

const snapshotModel = (model: Model<Api>): Model<Api> => ({
  ...model,
  cost: {
    ...model.cost,
    ...(model.cost.tiers === undefined ? {} : { tiers: model.cost.tiers.map((tier) => ({ ...tier })) }),
  },
});

export function sessionMeter(model: Model<Api>) {
  let prices = freezePrices([model]);
  const own = priceKey(model);
  let byKey = new Map<string, Model<Api>>([[own, snapshotModel(model)]]);
  const servedKey = ({ responseModel }: Turn) => {
    const key = responseModel === undefined ? own : priceKey({ provider: model.provider, id: responseModel });
    return Object.hasOwn(prices, key) ? key : own;
  };
  const turnsOf = (turns: readonly Turn[], keyOf: (turn: Turn) => string) =>
    ledgerOf(
      turns.map((turn) => {
        const key = keyOf(turn);
        const servedModel =
          key !== priceKey({ provider: turn.provider, id: turn.model }) ? byKey.get(key) : undefined;
        return [
          key,
          servedModel === undefined
            ? turn.usage
            : { ...turn.usage, cost: priceUsage(servedModel, turn.usage) },
        ] as const;
      }),
    );
  return {
    catalogue: (models: Pick<Models, "getModels">) => {
      const listed = [...models.getModels(model.provider).filter(priced), model];
      prices = freezePrices(listed);
      byKey = new Map(listed.map((each) => [priceKey(each), snapshotModel(each)]));
    },
    turn: (turn: Turn) => billOf(prices, turnsOf([turn], servedKey)),
    rows: (ledger: Ledger) =>
      Object.entries(ledger).map(([key, spend]) => ({
        model: key,
        ...tokensOf(spend),
        cost: { total: billOf(prices, { [key]: spend }) },
      })),
    spent: (turns: readonly Turn[], backend: BackendSpend | null): Spent => {
      const served = turnsOf(turns, servedKey);
      if (backend === null) {
        return {
          turns: turns.length,
          tokens: tokensOf(totalOf(served)),
          billed: billOf(prices, served),
          reportedCost: null,
        };
      }
      const filed = backend.byServed ? served : turnsOf(turns, (turn) => `${turn.provider}/${turn.model}`);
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
const billedOn = ({ kind, data }: LogEvent) => (kind === BUILD_STARTED ? null : asNumber(data.billed));

function computeBilledAll(events: readonly LogEvent[], upTo: number): number {
  if (upTo < 0) return 0;
  let total = 0;
  for (const { event } of eventsOf(events, BILLED_KINDS, upTo)) total += billedOn(event) ?? 0;
  return unfinished(events, upTo).reduce((all, { dollars }) => all + dollars, total);
}

const fullBilledAll = memoByArray((events: readonly LogEvent[]) =>
  computeBilledAll(events, events.length - 1),
);
export const billedAll = (events: readonly LogEvent[], upTo = events.length - 1): number =>
  upTo >= events.length - 1 ? fullBilledAll(events) : computeBilledAll(events, upTo);
export const reportedShare = (total: number | null, before: number | null): number | null =>
  total === null || before === null ? null : Math.max(0, total - before);
export const billedBetween = (events: readonly LogEvent[], from: number, to = events.length): number => {
  const prefix = (at: number) => billedAll(events, Math.min(at, events.length) - 1);
  return from === 0 ? prefix(to) : prefix(to) - prefix(from);
};

export function costLine(events: readonly LogEvent[]): string {
  let [records, covered, backend, billed] = [0, 0, 0, 0];
  for (const { event } of eventsOf(events, BILLED_KINDS)) {
    const own = billedOn(event);
    if (own === null) continue;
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
    if (event.kind === BUILD_STARTED && session !== null) active.add(session);
    const own = billedOn(event);
    if (own !== null) {
      const of = isString(event.data.solve) ? event.data.solve : event.data.reader;
      const asked = isString(event.data.comparison) ? { by: event.data.comparison, asked: true } : undefined;
      const owner = (isString(of) ? owners.get(of) : undefined) ?? asked;
      for (const build of active) {
        add(build, "span", own);
        if ((session === null || session === build) && (owner === undefined || owner.by === build))
          add(build, "session", own);
      }
      if (
        (isString(event.data.solve) || asked !== undefined) &&
        owner?.asked === true &&
        owner.by !== undefined &&
        !active.has(owner.by)
      )
        add(owner.by, "comparison", own);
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
      if (owner?.by !== undefined && (owner.asked || of === "solve"))
        add(owner.by, owner.asked ? "comparison" : "session", dollars);
    }
  }
  return map;
});

export function billedParts(events: readonly LogEvent[], id: string): Readonly<Parts> {
  return { ...(billedIndex(events).get(id) ?? { session: 0, span: 0, comparison: 0 }) };
}

export function spendOf(events: readonly LogEvent[], upTo = events.length - 1): [string, number][] {
  if (upTo < 0) return [];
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
    add(event.kind, event.data.solve, billedOn(event) ?? 0);
  for (const { of, id, dollars } of unfinished(events, upTo)) add(of, id, dollars);
  return ROLE_ORDER.flatMap((role): [string, number][] => {
    const amount = billed.get(role);
    return amount === undefined ? [] : [[role, amount]];
  }).toSorted(([, a], [, b]) => b - a);
}
