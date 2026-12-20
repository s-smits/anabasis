import type { DecidingFactor, Tally } from "../../../../src/kernel/compare.ts";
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

const STEPS = [1, 2, 5, 10, 20, 25, 50, 100] as const;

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

export function countTicks(top: number): number[] {
  const step = STEPS.find((each) => top / each <= 5) ?? Math.ceil(top / 5);
  const last = Math.max(step, Math.ceil(top / step) * step);
  return Array.from({ length: last / step + 1 }, (_, at) => at * step);
}

export function outcomeTotals(bars: readonly ComparisonBar[]): Outcomes {
  const totals = { won: 0, lost: 0, tiedEvery: 0, tiedSome: 0, tiedNone: 0, aside: 0 };
  for (const { outcomes } of bars) {
    if (outcomes === null) continue;
    for (const { outcome } of OUTCOMES) totals[outcome] += outcomes[outcome];
  }
  return totals;
}

export function leftOutText({ leftOut }: Pick<ComparisonBar, "leftOut">): string {
  if (leftOut === null) return "";
  const parts = [
    leftOut.disputed > 0 ? `${String(leftOut.disputed)} disputed` : "",
    leftOut.short > 0 ? `${String(leftOut.short)} short of its solves` : "",
    leftOut.withdrawn > 0 ? `${String(leftOut.withdrawn)} withdrawn while it ran` : "",
  ];
  return parts.filter((part) => part !== "").join(", ");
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

const SESSION_PREFIX = /^(?<prefix>[a-z]+)-(?<num>\d+)$/u;
const MOVE_PREFIX: Readonly<Record<"examiner" | "builder" | "comparison", Readonly<Record<string, string>>>> =
  {
    comparison: { g: "Compare", r: "Repeat", c: "Control" },
    builder: { b: "Build" },
    examiner: { d: "Draft", x: "Exam" },
  };

export function moveTitle(id: string, step: "examiner" | "builder" | "comparison"): string {
  const match = SESSION_PREFIX.exec(id);
  const word = match?.[1] === undefined ? undefined : MOVE_PREFIX[step][match[1]];
  return word === undefined || match?.[2] === undefined ? id : `${word} ${match[2]}`;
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

export interface SignalRow {
  readonly key: string;
  readonly move: number;
  readonly net: number;
  readonly noiseUntied: number | null;
  readonly noiseBand: readonly [number, number] | null;
  readonly step: boolean;
  readonly quiet: boolean;
  readonly wonValidity: number;
  readonly wonCode: number;
  readonly wonJudge: number;
  readonly lostValidity: number;
  readonly lostCode: number;
  readonly lostJudge: number;
  readonly bar: ComparisonBar;
}

export function signalRows(bars: readonly ComparisonBar[]): SignalRow[] {
  return bars.flatMap((bar) => {
    if (bar.tally === null) return [];
    const { won, lost } = bar.carried ?? {
      won: { validity: 0, code: 0, judge: 0 },
      lost: { validity: 0, code: 0, judge: 0 },
    };
    const noise = bar.noise?.judging === "omitted" ? null : (bar.noise?.tally ?? null);
    const noiseUntied = noise === null ? null : noise.wins + noise.losses;
    return [
      {
        key: bar.id,
        move: bar.move,
        net: bar.tally.wins - bar.tally.losses,
        noiseUntied,
        noiseBand: noiseUntied === null ? null : noiseUntied === 0 ? [0, 0] : [-noiseUntied, noiseUntied],
        step: bar.reading === "step",
        quiet: bar.kind === "control",
        wonValidity: won.validity,
        wonCode: won.code,
        wonJudge: won.judge,
        lostValidity: lost.validity === 0 ? 0 : -lost.validity,
        lostCode: lost.code === 0 ? 0 : -lost.code,
        lostJudge: lost.judge === 0 ? 0 : -lost.judge,
        bar,
      },
    ];
  });
}

export function symmetricTicks(maxAbs: number): number[] {
  const half = countTicks(Math.max(1, maxAbs));
  const top = half.at(-1) ?? 1;
  const step = Math.max(1, Math.ceil(top / 2));
  const bound = step * 2;
  return [-bound, -step, 0, step, bound];
}

export interface HeadroomRow {
  readonly key: string;
  readonly move: number;
  readonly oldPct: number | null;
  readonly freshPct: number | null;
  readonly scored: number;
  readonly headroomPct: number | null;
  readonly saturated: boolean;
  readonly quiet: boolean;
  readonly bar: ComparisonBar;
}

export function headroomRows(bars: readonly ComparisonBar[]): HeadroomRow[] {
  return bars.flatMap((bar) => {
    if (bar.valid === null) return [];
    const oldPct =
      bar.valid.old.solves > 0 ? Math.round((bar.valid.old.valid / bar.valid.old.solves) * 100) : null;
    const freshPct =
      bar.valid.fresh.solves > 0 ? Math.round((bar.valid.fresh.valid / bar.valid.fresh.solves) * 100) : null;
    const scored = bar.tally === null ? 0 : bar.tally.wins + bar.tally.losses + bar.tally.ties;
    const headroomPct =
      bar.informative !== null && scored > 0 ? Math.round((bar.informative.old / scored) * 100) : null;
    return [
      {
        key: bar.id,
        move: bar.move,
        oldPct,
        freshPct,
        scored,
        headroomPct,
        saturated: bar.informative !== null && scored > 0 && bar.informative.old === 0,
        quiet: bar.kind === "control",
        bar,
      },
    ];
  });
}

export interface EfficiencyRow {
  readonly key: string;
  readonly move: number;
  readonly oldCost: number | null;
  readonly freshCost: number | null;
  readonly oldTurns: number | null;
  readonly freshTurns: number | null;
  readonly costDeltaPct: number | null;
  readonly turnsDeltaPct: number | null;
  readonly quiet: boolean;
  readonly bar: ComparisonBar;
}

function deltaPct(oldValue: number | null, freshValue: number | null): number | null {
  if (oldValue === null || freshValue === null || oldValue <= 0) return null;
  return Math.round(((freshValue - oldValue) / oldValue) * 100);
}

export function efficiencyRows(bars: readonly ComparisonBar[]): EfficiencyRow[] {
  return bars.flatMap((bar) => {
    const oldCost = bar.billedPerSolve?.old ?? null;
    const freshCost = bar.billedPerSolve?.fresh ?? null;
    const oldTurns = bar.medianTurns?.old ?? null;
    const freshTurns = bar.medianTurns?.fresh ?? null;
    if (oldCost === null && freshCost === null && oldTurns === null && freshTurns === null) return [];
    return [
      {
        key: bar.id,
        move: bar.move,
        oldCost,
        freshCost,
        oldTurns,
        freshTurns,
        costDeltaPct: deltaPct(oldCost, freshCost),
        turnsDeltaPct: deltaPct(oldTurns, freshTurns),
        quiet: bar.kind === "control",
        bar,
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

interface RoleShare {
  readonly role: string;
  readonly label: string;
  readonly dollars: number;
  readonly pct: number;
}

export function spendRoles(roles: readonly RoleSpend[]): RoleShare[] {
  const total = roles.reduce((sum, { dollars }) => sum + Math.max(0, dollars), 0);
  if (total <= 0) return [];
  return roles
    .filter(({ dollars }) => dollars > 0)
    .map(({ role, dollars }) => ({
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
  if (spend.length === 0) return [];
  const byMove = new Map<string, { readonly labels: string[]; toStarter: boolean }>();
  for (const promotion of promotions) {
    const target =
      (promotion.afterComparison === null
        ? undefined
        : spend.find((point) => point.move === promotion.afterComparison)) ??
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
