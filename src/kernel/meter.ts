import type { ModelUsage } from "@anthropic-ai/claude-agent-sdk";
import type { Api, AssistantMessage, Model, Models, Usage } from "@earendil-works/pi-ai";
import type { UsageState } from "@earendil-works/pi-durable";
import { HOUR_MS, MINUTE_MS } from "../meta/clock.ts";
import { asNumber, asString, isNumber, isString, memoByArray, numberOf, textOf } from "../meta/json-shape.ts";
import { mean, median } from "../meta/tally.ts";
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

const FIELDS = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "dollars"] as const;
const NO_TOKENS: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
const NONE: Spend = { ...NO_TOKENS, dollars: 0 };

export const NOTHING_SPENT: Spent = { turns: 0, tokens: NO_TOKENS, billed: 0, reportedCost: null };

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
    tokens.input += next.tokens.input;
    tokens.output += next.tokens.output;
    tokens.cacheRead += next.tokens.cacheRead;
    tokens.cacheWrite += next.tokens.cacheWrite;
    tokens.cacheWrite1h += next.tokens.cacheWrite1h;
  }
  return { turns, billed, reportedCost, tokens };
}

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

export function priceKey(model: Pick<Model<Api>, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

const priced = ({ provider, cost }: Pick<Model<Api>, "provider" | "cost">) =>
  provider === "local" ? cost.input >= 0 && cost.output >= 0 : cost.input > 0 && cost.output > 0;

export function freezePrices(models: readonly Model<Api>[]): PriceTable {
  return Object.freeze(
    Object.fromEntries(
      models.map((model) => {
        if (!priced(model)) throw new Error(`${priceKey(model)} has no list price to freeze`);
        const { input, output, cacheRead, cacheWrite, tiers } = model.cost;
        const tiered = tiers !== undefined && tiers.length > 0 ? ({ tiered: true } as const) : {};
        return [priceKey(model), Object.freeze({ input, output, cacheRead, cacheWrite, ...tiered })];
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

export function ledgerOf(entries: Iterable<readonly [string, Usage]>): Ledger {
  return sum(
    Array.from(entries, ([key, usage]) => {
      const { input, output, cacheRead, cacheWrite, cacheWrite1h = 0 } = usage;
      return [
        key,
        { input, output, cacheRead, cacheWrite, cacheWrite1h, dollars: usage.cost.total },
        1,
      ] as const;
    }),
  );
}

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

export function durableSpend(usage: Pick<UsageState, "models" | "tools">): BackendSpend {
  const tools = Object.entries(usage.tools).map(([name, spent]) => [`tool/${name}`, spent] as const);
  return { ledger: ledgerOf([...Object.entries(usage.models), ...tools]), byServed: false, reported: null };
}

export function billOf(prices: PriceTable, ledger: Ledger): number {
  let total = 0;
  for (const [key, spend] of Object.entries(ledger)) {
    const price = prices[key];
    total +=
      price === undefined || (price.tiered === true && spend.dollars > 0)
        ? spend.dollars
        : (spend.input * price.input +
            spend.output * price.output +
            spend.cacheRead * price.cacheRead +
            (spend.cacheWrite - spend.cacheWrite1h) * price.cacheWrite +
            spend.cacheWrite1h * 2 * price.input) /
          1_000_000;
  }
  return total;
}

export function sessionLedger(backend: Ledger | null, filed: Ledger, served: Ledger): Ledger {
  if (backend === null || sizeOf(totalOf(backend)) < sizeOf(totalOf(filed))) return served;
  return sum([...signed(served, 1), ...signed(filed, -1), ...signed(backend, 1)]);
}

function priceUsage(model: Model<Api>, usage: Usage): Usage["cost"] {
  const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  let rates: Pick<Model<Api>["cost"], "input" | "output" | "cacheRead" | "cacheWrite"> = model.cost;
  let matched = -1;
  for (const tier of model.cost.tiers ?? []) {
    if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matched) {
      rates = tier;
      matched = tier.inputTokensAbove;
    }
  }
  const longWrite = usage.cacheWrite1h ?? 0;
  const imageRate = model.cost.imageOutput;
  const imageTokens = imageRate === undefined ? 0 : Math.min(usage.output, usage.imageOutput ?? usage.output);
  const input = (rates.input * usage.input) / 1_000_000;
  const output = (rates.output * (usage.output - imageTokens) + (imageRate ?? 0) * imageTokens) / 1_000_000;
  const cacheRead = (rates.cacheRead * usage.cacheRead) / 1_000_000;
  const cacheWrite =
    (rates.cacheWrite * (usage.cacheWrite - longWrite) + rates.input * 2 * longWrite) / 1_000_000;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
    totalFromProvider: false,
  };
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
        const requested = priceKey({ provider: turn.provider, id: turn.model });
        const servedModel = key !== requested ? byKey.get(key) : undefined;
        const usage =
          servedModel === undefined
            ? turn.usage
            : { ...turn.usage, cost: priceUsage(servedModel, turn.usage) };
        return [key, usage] as const;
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
      const filed =
        backend?.byServed === false ? turnsOf(turns, (turn) => `${turn.provider}/${turn.model}`) : served;
      const ledger = sessionLedger(backend?.ledger ?? null, filed, served);
      return {
        turns: turns.length,
        tokens: tokensOf(totalOf(ledger)),
        billed: billOf(prices, ledger),
        reportedCost: backend?.reported ?? null,
      };
    },
  };
}

export const roleOf = (kind: string): string | undefined => ROLES.get(kind.split(".")[0] ?? "");

const billedOn = ({ kind, data }: LogEvent) => (kind === BUILD_STARTED ? null : asNumber(data.billed));

export function billedAll(events: readonly LogEvent[], upTo = events.length - 1): number {
  if (upTo < 0) return 0;
  let total = 0;
  for (const { event } of eventsOf(events, BILLED_KINDS, upTo)) total += billedOn(event) ?? 0;
  return unfinished(events, upTo).reduce((all, { dollars }) => all + dollars, total);
}

export const reportedShare = (total: number | null, before: number | null): number | null =>
  total === null || before === null ? null : Math.max(0, total - before);

export function billedBetween(events: readonly LogEvent[], from: number, to = events.length): number {
  const prefix = (at: number) => billedAll(events, Math.min(at, events.length) - 1);
  return from === 0 ? prefix(to) : prefix(to) - prefix(from);
}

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

export function billedFor(events: readonly LogEvent[], id: string): number {
  const { span, comparison } = billedParts(events, id);
  return span + comparison;
}

const billedIndex = memoByArray((events: readonly LogEvent[]): Map<string, Parts> => {
  const [owners, map, active] = [ownersOf(events), new Map<string, Parts>(), new Set<string>()];
  const add = (id: string, key: keyof Parts, dollars: number) => {
    const held = map.get(id) ?? { session: 0, span: 0, comparison: 0 };
    held[key] += dollars;
    map.set(id, held);
  };
  const credit = (event: LogEvent, session: string | null, own: number) => {
    const of = isString(event.data.solve) ? event.data.solve : event.data.reader;
    const asked = isString(event.data.comparison) ? { by: event.data.comparison, asked: true } : undefined;
    const owner = (isString(of) ? owners.get(of) : undefined) ?? asked;
    for (const build of active) {
      add(build, "span", own);
      if ((session === null || session === build) && (owner === undefined || owner.by === build)) {
        add(build, "session", own);
      }
    }
    if (
      (isString(event.data.solve) || asked !== undefined) &&
      owner?.asked === true &&
      owner.by !== undefined &&
      !active.has(owner.by)
    ) {
      add(owner.by, "comparison", own);
    }
  };
  for (const { event } of eventsOf(events, BILL_SPAN_KINDS)) {
    const session = asString(event.data.session);
    if (event.kind === BUILD_STARTED && session !== null) active.add(session);
    const own = billedOn(event);
    if (own !== null) credit(event, session, own);
    if (event.kind === "build.finished" && session !== null) active.delete(session);
  }
  for (const { of, id: which, dollars } of unfinished(events)) {
    if (!isString(which)) continue;
    if (of === "build") {
      add(which, "span", dollars);
      add(which, "session", dollars);
      continue;
    }
    const owner = owners.get(which);
    if (owner?.by !== undefined && (owner.asked || of === "solve")) {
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
  for (const { event } of eventsOf(events, BILLED_KINDS, upTo)) {
    add(event.kind, event.data.solve, billedOn(event) ?? 0);
  }
  for (const { of, id, dollars } of unfinished(events, upTo)) add(of, id, dollars);
  return ROLE_ORDER.flatMap((role): [string, number][] =>
    billed.has(role) ? [[role, billed.get(role) ?? 0]] : [],
  ).toSorted(([, a], [, b]) => b - a);
}

const SAMPLE_MS = 15 * MINUTE_MS;
const SILENCE_MS = 30 * MINUTE_MS;
const ONWARD: ReadonlySet<EventKind> = new Set(["campaign.ended", BUILD_STARTED, "exam.started"]);
const WAIT_SCAN_KINDS: readonly EventKind[] = ["campaign.waited", ...ONWARD];
const LOAD_SCAN_KINDS: readonly EventKind[] = ["solve.started", "solve.finished", "campaign.waited"];
const SPAN_STARTS = new Map<EventKind, string>([
  [BUILD_STARTED, "builder"],
  ["exam.started", "examiner"],
  ["draft.started", "examiner"],
  ["comparison.started", "comparisons"],
]);
const SPAN_ENDS = new Map<EventKind, EventKind>([
  ["build.finished", BUILD_STARTED],
  ["exam.finished", "exam.started"],
  ["draft.finished", "draft.started"],
  ["comparison.reported", "comparison.started"],
]);
const SPAN_KINDS: readonly EventKind[] = [...SPAN_STARTS.keys(), ...SPAN_ENDS.keys(), "campaign.ended"];

export interface Span {
  readonly part: string;
  readonly id: string;
  readonly from: number;
  readonly until: number;
}

export function spansOf(events: readonly LogEvent[]): Span[] {
  const spans: Span[] = [];
  const open = new Map<string, Omit<Span, "until">>();
  const close = (key: string, until: number) => {
    const started = open.get(key);
    if (started !== undefined) spans.push({ ...started, until });
    open.delete(key);
  };
  for (const { index, event } of eventsOf(events, SPAN_KINDS)) {
    const { at, kind, data } = event;
    const time = Date.parse(at);
    if (kind === "draft.started") {
      for (const key of [...open.keys()].filter((each) => each.startsWith("draft.started:"))) {
        close(key, time);
      }
    }
    const part = SPAN_STARTS.get(kind);
    if (part !== undefined) {
      const id = textOf(data.session);
      const key = `${kind}:${id}`;
      if (!open.has(key)) open.set(key, { part, id, from: time });
      continue;
    }
    const start = SPAN_ENDS.get(kind);
    if (start !== undefined) {
      close(`${start}:${textOf(data.session)}`, time);
      continue;
    }
    const cut = [...open].filter(([, span]) => span.part === "comparisons");
    for (const key of open.keys()) close(key, time);
    const next = events[index + 1];
    if (next === undefined) continue;
    const resumed = Date.parse(next.at);
    for (const [key, span] of cut) open.set(key, { ...span, from: resumed });
  }
  const last = Date.parse(events.at(-1)?.at ?? "");
  for (const key of open.keys()) close(key, last);
  return spans;
}

export function unionMs(windows: readonly { readonly from: number; readonly until: number }[]): number {
  let [held, reached] = [0, -Infinity];
  for (const { from, until } of windows.toSorted((a, b) => a.from - b.from)) {
    held += Math.max(0, until - Math.max(from, reached));
    reached = Math.max(reached, until);
  }
  return held;
}

export const waitsOf = memoByArray(
  (
    events: readonly LogEvent[],
  ): readonly { readonly from: number; readonly until: number; readonly kind: string }[] => {
    const waits: { from: number; until: number; kind: string }[] = [];
    let boundary = Date.parse(events.at(-1)?.at ?? "");
    for (const {
      event: { at, kind, data },
    } of eventsOf(events, WAIT_SCAN_KINDS).toReversed()) {
      const from = Date.parse(at);
      if (ONWARD.has(kind)) {
        boundary = from;
        continue;
      }
      if (!isNumber(data.ms)) continue;
      if (data.for === undefined) waits.push({ from: from - data.ms, until: from, kind: "load" });
      else if (data.for === "provider" || data.for === "network") {
        waits.push({ from, until: Math.min(from + data.ms, boundary), kind: data.for });
      }
    }
    return waits;
  },
);

export const waitedMs = (
  waits: readonly { from: number; until: number }[],
  from: number,
  to: number,
): number =>
  unionMs(waits.map((wait) => ({ from: Math.max(wait.from, from), until: Math.min(wait.until, to) })));

export function overloadOf(events: readonly LogEvent[]): (from: number, to: number) => number {
  const waits = waitsOf(events);
  let cores: number | undefined;
  const samples = eventsOf(events, LOAD_SCAN_KINDS).flatMap(({ event: { at, data } }) => {
    if (numberOf(data.cores) > 0) cores = numberOf(data.cores);
    const load = Array.isArray(data.load) ? data.load[0] : data.load;
    return isNumber(load) && cores !== undefined
      ? [{ at: Date.parse(at), unserved: Math.max(0, 1 - cores / load) }]
      : [];
  });
  const overloaded = samples.flatMap(({ at, unserved }, index) =>
    unserved > 0
      ? [{ at, until: Math.min(at + SAMPLE_MS, samples[index + 1]?.at ?? Infinity), unserved }]
      : [],
  );
  return (from, to) => {
    let lost = 0;
    for (const { at, until, unserved } of overloaded) {
      const [start, end] = [Math.max(at, from), Math.min(until, to)];
      lost += Math.max(0, end - start - waitedMs(waits, start, end)) * unserved;
    }
    return lost;
  };
}

export const activeClockOf = memoByArray((events: readonly LogEvent[]): ((at: string) => number) => {
  const times = events.map(({ at }) => Date.parse(at)).filter((ms) => !Number.isNaN(ms));
  const [first] = times;
  if (first === undefined) return () => 0;
  const raw: { from: number; until: number }[] = [...waitsOf(events)];
  for (let i = 1; i < times.length; i += 1) {
    const [prev, at] = [times[i - 1] ?? 0, times[i] ?? 0];
    if (at - prev >= SILENCE_MS) raw.push({ from: prev, until: at });
  }
  const idle: { from: number; until: number }[] = [];
  for (const { from, until } of raw.toSorted((a, b) => a.from - b.from)) {
    if (!(until > from)) continue;
    const prev = idle.at(-1);
    if (prev !== undefined && from <= prev.until) prev.until = Math.max(prev.until, until);
    else idle.push({ from, until });
  }
  return (at) => {
    const ms = Date.parse(at);
    if (Number.isNaN(ms)) return 0;
    let waited = 0;
    for (const { from, until } of idle) {
      if (from >= ms) break;
      if (until > first) waited += Math.min(until, ms) - Math.max(from, first);
    }
    return Math.max(0, ms - first - waited) / HOUR_MS;
  };
});

interface SolveEconomy {
  readonly meanBill: number | null;
  readonly validTurnsMedian: number | null;
  readonly turnCaps: readonly number[];
}

export function solveEconomyOf(
  solves: readonly {
    readonly outcome: string | null;
    readonly turns: number | null;
    readonly modelTurns: number | null;
    readonly billed: number | null;
  }[],
): SolveEconomy {
  const bills = solves.flatMap((solve) => (solve.billed === null ? [] : [solve.billed]));
  const validTurns = solves.flatMap((solve) =>
    solve.outcome === "pass" && solve.turns !== null ? [solve.turns] : [],
  );
  const turnCaps = [
    ...new Set(solves.flatMap((solve) => (solve.modelTurns === null ? [] : [solve.modelTurns]))),
  ].toSorted((a, b) => a - b);
  return { meanBill: mean(bills), validTurnsMedian: median(validTurns), turnCaps };
}
