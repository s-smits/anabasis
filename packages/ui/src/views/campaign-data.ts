import type { DecidingFactor, Tally } from "#src/kernel/compare.ts";
import type {
  CampaignRow,
  Carried,
  ComparisonBar,
  Outcome,
  Outcomes,
  Promotion,
  RoleSpend,
  SpendPoint,
} from "../models.ts";

export const OUTCOMES: readonly {
  readonly outcome: Outcome;
  readonly label: string;
  readonly color: string;
}[] = [
  { outcome: "won", label: "Won", color: "var(--ana-out-won)" },
  { outcome: "lost", label: "Lost", color: "var(--ana-out-lost)" },
  { outcome: "tiedEvery", label: "Tied, reference always valid", color: "var(--ana-out-tied-every)" },
  { outcome: "tiedSome", label: "Tied, reference sometimes valid", color: "var(--ana-out-tied-some)" },
  { outcome: "tiedNone", label: "Tied, reference never valid", color: "var(--ana-out-tied-none)" },
  { outcome: "aside", label: "Needs human review", color: "var(--ana-out-aside)" },
];

const STARTER_LETTER = "A";
export const STARTER_NAME = "Starter Pack";

export type Slot =
  | {
      readonly kind: "bar";
      readonly key: string;
      readonly bar: ComparisonBar;
      readonly values: Partial<Record<Outcome | "open", number>>;
      readonly height: number;
    }
  | { readonly kind: "break"; readonly key: string; readonly setting: string | null };

export const CARRIERS = ["validity", "code", "judge"] as const satisfies readonly DecidingFactor[];

export function comparisonSlots(bars: readonly ComparisonBar[]): Slot[] {
  return bars.flatMap((bar, at): Slot[] => {
    const before = bars[at - 1];
    const broken = before !== undefined && before.setting !== bar.setting;
    const values: Partial<Record<Outcome | "open", number>> = {};
    const { outcomes } = bar;
    if (outcomes === null) values.open = bar.tasks;
    else {
      for (const { outcome } of OUTCOMES) if (outcomes[outcome] > 0) values[outcome] = outcomes[outcome];
    }
    const height =
      outcomes === null ? bar.tasks : OUTCOMES.reduce((sum, { outcome }) => sum + outcomes[outcome], 0);
    const column: Slot = { kind: "bar", key: bar.id, bar, values, height };
    return broken ? [{ kind: "break", key: `setting-${bar.id}`, setting: bar.setting }, column] : [column];
  });
}

export function outcomeTotals(bars: readonly ComparisonBar[]): Outcomes {
  const totals = { won: 0, lost: 0, tiedEvery: 0, tiedSome: 0, tiedNone: 0, aside: 0 };
  for (const { outcomes } of bars) {
    if (outcomes === null) continue;
    for (const { outcome } of OUTCOMES) totals[outcome] += outcomes[outcome];
  }
  return totals;
}

const LEFT_OUT = {
  disputed: "disputed",
  short: "short of its solves",
  withdrawn: "withdrawn while it ran",
} as const;

export function leftOutText({ leftOut }: Pick<ComparisonBar, "leftOut">): string {
  if (leftOut === null) return "";
  return (["disputed", "short", "withdrawn"] as const)
    .flatMap((why) => (leftOut[why] > 0 ? [`${String(leftOut[why])} ${LEFT_OUT[why]}`] : []))
    .join(", ");
}

export function tallyText(tally: Tally | null): string {
  if (tally === null) return "no tally";
  return `${String(tally.wins)}–${String(tally.losses)}–${String(tally.ties)}`;
}

export function pText(p: number | null): string {
  return p === null ? "no test" : `p ${p.toFixed(3)}`;
}

const OUTCOME_LABELS: Readonly<Record<string, string>> = {
  step: "significant",
  "no-step": "inconclusive",
  "not-scored": "unscorable",
  "check-defects": "check defects",
  "no-change": "no change",
};

export function outcomeLabel(reading: string | null): string {
  if (reading === null) return "no outcome";
  return OUTCOME_LABELS[reading] ?? reading;
}

const MOVE_WORDS: Readonly<Record<string, string>> = { g: "Compare", b: "Build", d: "Draft", x: "Exam" };

export function moveTitle(id: string): string {
  const [, letter = "", number = ""] = /^([a-z])-(\d+)$/u.exec(id) ?? [];
  const word = MOVE_WORDS[letter];
  return word === undefined ? id : `${word} ${number}`;
}

export function carriedText(counts: Carried): string {
  const said = CARRIERS.flatMap((by) => (counts[by] === 0 ? [] : [`${by} ${String(counts[by])}`]));
  return said.length === 0 ? "none" : said.join(", ");
}

export function digestText(digest: string | null, names: Readonly<Record<string, string>>): string {
  if (digest === null) return STARTER_NAME;
  const letter = names[digest];
  if (letter === STARTER_LETTER) return STARTER_NAME;
  return letter === undefined ? digest.slice(0, 8) : `${letter} (${digest.slice(0, 8)})`;
}

const rowOf = (bar: ComparisonBar) => ({ key: bar.id, move: bar.move, quiet: bar.kind === "control", bar });

const pctOf = (part: number, whole: number): number | null =>
  whole > 0 ? Math.round((part / whole) * 100) : null;

export type SignalRow = ReturnType<typeof signalRows>[number];

export function signalRows(bars: readonly ComparisonBar[]) {
  return bars.flatMap((bar) => {
    if (bar.tally === null) return [];
    const noise = bar.noise?.judging === "omitted" ? null : (bar.noise?.tally ?? null);
    const untied = noise === null ? null : noise.wins + noise.losses;
    return [
      {
        ...rowOf(bar),
        net: bar.tally.wins - bar.tally.losses,
        noiseBand: untied === null ? null : [0 - untied, untied],
        step: bar.reading === "step",
      },
    ];
  });
}

export type HeadroomRow = ReturnType<typeof headroomRows>[number];

export function headroomRows(bars: readonly ComparisonBar[]) {
  return bars.flatMap((bar) => {
    if (bar.valid === null) return [];
    const { old, fresh } = bar.valid;
    const scored = bar.tally === null ? 0 : bar.tally.wins + bar.tally.losses + bar.tally.ties;
    return [
      {
        ...rowOf(bar),
        oldPct: pctOf(old.valid, old.solves),
        freshPct: pctOf(fresh.valid, fresh.solves),
        scored,
        headroomPct: bar.informative === null ? null : pctOf(bar.informative.old, scored),
      },
    ];
  });
}

export type EfficiencyRow = ReturnType<typeof efficiencyRows>[number];

const deltaPct = (old: number | null, fresh: number | null): number | null =>
  old === null || fresh === null ? null : pctOf(fresh - old, old);

export function efficiencyRows(bars: readonly ComparisonBar[]) {
  return bars.flatMap((bar) => {
    const cost = bar.billedPerSolve ?? { old: null, fresh: null };
    const turns = bar.medianTurns ?? { old: null, fresh: null };
    if ([cost.old, cost.fresh, turns.old, turns.fresh].every((value) => value === null)) return [];
    return [
      {
        ...rowOf(bar),
        cost: { ...cost, delta: deltaPct(cost.old, cost.fresh) },
        turns: { ...turns, delta: deltaPct(turns.old, turns.fresh) },
      },
    ];
  });
}

const ROLE_LABELS = new Map<string, string>([
  ["solver", "Solves"],
  ["examiner", "Examiner"],
  ["builder", "Builder"],
  ["referee", "Auditor"],
  ["diagnoser", "Diagnoser"],
]);

export function spendRoles(roles: readonly RoleSpend[]) {
  const paid = roles.filter(({ dollars }) => dollars > 0);
  const total = paid.reduce((sum, { dollars }) => sum + dollars, 0);
  return paid.map(({ role, dollars }) => ({
    role,
    label: ROLE_LABELS.get(role) ?? role,
    dollars,
    pct: Math.round((dollars / total) * 100),
  }));
}

export function signedPercentText(value: number | null): string {
  if (value === null) return "";
  if (value === 0) return "0%";
  return `${value > 0 ? "+" : "−"}${String(Math.abs(value))}%`;
}

interface PromotionSpendMark {
  readonly move: string;
  readonly label: string;
  readonly toStarter: boolean;
}

export function promotionSpendMarks(
  spend: readonly SpendPoint[],
  promotions: readonly Promotion[],
  names: Readonly<Record<string, string>>,
): PromotionSpendMark[] {
  const byMove = new Map<string, { readonly labels: string[]; toStarter: boolean }>();
  for (const promotion of promotions) {
    const target =
      spend.find((point) => point.move === promotion.afterComparison) ??
      spend.findLast((point) => point.moveIndex <= promotion.index);
    if (target === undefined) continue;
    const label = names[promotion.harness] ?? "?";
    const held = byMove.get(target.move);
    if (held === undefined) byMove.set(target.move, { labels: [label], toStarter: promotion.toStarter });
    else {
      held.labels.push(label);
      held.toStarter ||= promotion.toStarter;
    }
  }
  return [...byMove].map(([move, { labels, toStarter }]) => ({ move, label: labels.join(", "), toStarter }));
}

export function matchesTerms(text: string, query: string): boolean {
  const content = text.toLowerCase();
  return query
    .toLowerCase()
    .trim()
    .split(/\s+/u)
    .every((term) => content.includes(term));
}

const UNRECORDED = "not recorded";

export function time(value: string | null): string {
  if (value === null) return UNRECORDED;
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }).format(date);
}

export const money = (value: number | null): string => (value === null ? UNRECORDED : `$${value.toFixed(2)}`);

export function bytes(value: number): string {
  if (value < 1000) return `${value} B`;
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)} kB`;
  return `${(value / 1_000_000).toFixed(1)} MB`;
}

export function seconds(value: number | null): string {
  if (value === null) return UNRECORDED;
  if (value < 60) return `${String(Math.round(value))} s`;
  const minutes = Math.round(value / 60);
  if (minutes < 60) return `${String(minutes)} min`;
  const rest = minutes % 60;
  return rest === 0
    ? `${String(Math.floor(minutes / 60))} h`
    : `${String(Math.floor(minutes / 60))} h ${String(rest)} min`;
}

export const duration = (startedAt: string, endedAt: string | null): string =>
  endedAt === null ? "no end" : seconds((Date.parse(endedAt) - Date.parse(startedAt)) / 1000);

export function percent(value: number | null): string {
  if (value === null) return UNRECORDED;
  const shown = value * 100;
  return `${shown < 10 ? shown.toFixed(1) : String(Math.round(shown))}%`;
}

function ago(value: string | null, now: number): string {
  if (value === null) return UNRECORDED;
  const at = Date.parse(value);
  return Number.isNaN(at) ? value : `${seconds(Math.max(0, now - at) / 1000)} ago`;
}

export function standing(row: Pick<CampaignRow, "status" | "ending" | "lastEventAt">, now: number): string {
  if (row.ending !== null) return `ended: ${row.ending.ending}`;
  return row.status === "running" ? "running" : `open, wrote ${ago(row.lastEventAt, now)}`;
}
