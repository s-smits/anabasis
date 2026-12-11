import type { DecidingFactor, Tally } from "../../../../src/kernel/compare.ts";
import { short } from "../../../../src/campaign/move.ts";
import type {
  Carried,
  ComparisonBar,
  Outcome,
  Outcomes,
  Promotion,
  RoleSpend,
  SpendPoint,
} from "../models.ts";
import { OUTCOMES } from "./outcome.ts";

// What the Campaign pane reads off its `CampaignReading` before it draws: the chart's slots, its axis
// and the legend's outcome totals. Each reads only what the server sent, so the page and `bun run runs
// view` agree as far as the contract does; the totals count a task once a comparison.

/** The Starter's letter, which it holds by role (`namesOf`), and its name on the page. */
const STARTER_LETTER = "A";
export const STARTER_NAME = "Starter Pack";

export type Slot =
  | {
      readonly kind: "bar";
      readonly key: string;
      readonly bar: ComparisonBar;
      /** What Recharts stacks: each outcome's count, absent at zero, and a comparison with no
       *  report yet as one open column of its scored tasks. */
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

/** A count axis up to `top`: whole numbers from nought at one even step, the last at or above
 *  `top`, about five ticks at most. Recharts left to itself prints 7, 6, 4, 2, 0 on a column of
 *  seven. */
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

/** Wilcoxon signed-rank test p-value to three decimal places, or "no test". */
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

export function moveTitle(id: string, step: "examiner" | "builder" | "comparison"): string {
  const match = SESSION_PREFIX.exec(id);
  if (match?.[1] === undefined || match[2] === undefined) return id;
  const [, prefix, num] = match;
  if (step === "comparison") {
    if (prefix === "g") return `Compare ${num}`;
    if (prefix === "r") return `Repeat ${num}`;
    if (prefix === "c") return `Control ${num}`;
    return id;
  }
  if (step === "builder") return prefix === "b" ? `Build ${num}` : id;
  if (prefix === "d") return `Draft ${num}`;
  return prefix === "x" ? `Exam ${num}` : id;
}

export function carriedText(counts: Carried): string {
  const said = CARRIERS.flatMap((by) => (counts[by] === 0 ? [] : [`${by} ${String(counts[by])}`]));
  return said.length === 0 ? "none" : said.join(", ");
}

/** A harness as the view, the closing report and promote.ts name it (`calledBy`): the Starter
 *  "Starter A", another its letter and digest's head, "B (f94de8ab)", an unnamed digest its head
 *  alone. Null is the Starter before any event names its digest. */
export function digestText(digest: string | null, names: Readonly<Record<string, string>>): string {
  if (digest === null) return STARTER_NAME;
  const letter = names[digest];
  if (letter === STARTER_LETTER) return STARTER_NAME;
  return letter === undefined ? short(digest) : `${letter} (${short(digest)})`;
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
    const noise = bar.noise?.tally ?? null;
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
  return [...byMove].map(([move, { labels, toStarter }]) => ({
    move,
    label: labels.join(", "),
    toStarter,
  }));
}
