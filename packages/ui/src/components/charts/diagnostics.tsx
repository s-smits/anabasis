import { type ComponentProps, memo, type ReactNode, useId, useMemo, useState } from "react";
import {
  Area,
  Bar,
  BarChart,
  CartesianGrid,
  Tooltip as ChartTooltip,
  ComposedChart,
  Rectangle,
  ReferenceLine,
  ResponsiveContainer,
  XAxis,
  YAxis,
} from "recharts";
import type { BarShapeProps } from "recharts";
import type { ComparisonBar, Move, Promotion, RoleSpend, SpendPoint } from "../../models.ts";
import {
  carriedText,
  CARRIERS,
  digestText,
  efficiencyRows,
  headroomRows,
  promotionSpendMarks,
  pText,
  signalRows,
  signedPercentText,
  spendRoles,
  symmetricTicks,
  tallyText,
} from "../../views/campaign-data.ts";
import type { EfficiencyRow, HeadroomRow, SignalRow } from "../../views/campaign-data.ts";
import { money, time } from "../../views/format.ts";

export { ChartTooltip };

export function ChartContainer({
  children,
}: {
  children: ComponentProps<typeof ResponsiveContainer>["children"];
}): React.JSX.Element {
  const id = useId();
  return (
    <div data-slot="chart" data-chart={id} className="ana-climb-chart">
      <ResponsiveContainer initialDimension={{ width: 900, height: 360 }}>{children}</ResponsiveContainer>
    </div>
  );
}

const ACCENT = "var(--ana-accent)";
const BAD = "var(--ana-bad)";
const WARN = "var(--ana-warn)";
const BORDER = "var(--ana-border)";
const REF_BAR = "var(--ana-faint)";
const MARGIN = { top: 10, right: 14, bottom: 4, left: 0 } as const;
const STRENGTH = { validity: 1, code: 0.65, judge: 0.35 } as const satisfies Record<
  (typeof CARRIERS)[number],
  number
>;

function openRow(
  rows: readonly { readonly move: number }[],
  index: number | string | null | undefined,
  onOpen: (move: number) => void,
): void {
  if (index == null || index === "") return;
  const row = rows[Number(index)];
  if (row !== undefined) onOpen(row.move);
}

type SignalMode = "net" | "measure";
type EfficiencyMode = "cost" | "turns";

interface ToggleProps<T extends string> {
  readonly value: T;
  readonly options: readonly { readonly id: T; readonly label: string }[];
  readonly label: string;
  readonly onChange: (next: T) => void;
}

function ModeToggle<T extends string>({ value, options, label, onChange }: ToggleProps<T>) {
  return (
    <div className="ana-chart-toggle" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          className={value === option.id ? "is-active" : undefined}
          aria-pressed={value === option.id}
          onClick={() => onChange(option.id)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

const quietShape = (rows: readonly { readonly quiet: boolean }[]) => (props: BarShapeProps) => (
  <Rectangle {...props} fill={ACCENT} fillOpacity={rows[props.index]?.quiet === true ? 0.45 : 1} />
);

function ComparisonTooltip<T extends { readonly key: string; readonly bar: ComparisonBar }>({
  active,
  payload,
  names,
  tag,
  body,
}: {
  active?: boolean;
  payload?: readonly { payload?: T }[];
  names: Readonly<Record<string, string>>;
  tag?: (row: T) => string;
  body: (row: T) => ReactNode;
}) {
  const row = payload?.[0]?.payload;
  if (active !== true || row === undefined) return null;
  return (
    <div className="ana-chart-tooltip">
      <strong>
        {row.key}
        {tag?.(row) ?? ""}
      </strong>
      <small>
        {digestText(row.bar.fresh, names)} against {digestText(row.bar.old, names)}
      </small>
      {body(row)}
    </div>
  );
}

function ComparisonFrame({
  title,
  qualifier,
  action,
  rows,
  barGap,
  stackOffset,
  legend,
  onOpen,
  children,
}: {
  title: string;
  qualifier: ReactNode;
  action: ReactNode;
  rows: readonly { readonly key: string; readonly move: number }[];
  barGap?: number;
  stackOffset?: "sign";
  legend: readonly (readonly [string, string, number?])[];
  onOpen: (move: number) => void;
  children: ReactNode;
}) {
  return (
    <div className="ana-diag-body">
      <div className="ana-section-head">
        <div className="ana-diag-title">
          <h2>{title}</h2>
          <span className="ana-campaign-qualifier">{qualifier}</span>
        </div>
        {action}
      </div>
      <ChartContainer>
        <BarChart
          accessibilityLayer
          data={[...rows]}
          margin={MARGIN}
          {...(barGap === undefined ? {} : { barGap })}
          {...(stackOffset === undefined ? {} : { stackOffset })}
          onClick={(state) => openRow(rows, state.activeTooltipIndex, onOpen)}
        >
          <CartesianGrid vertical={false} />
          <XAxis dataKey="key" minTickGap={12} tickLine={false} axisLine={{ stroke: BORDER }} />
          {children}
        </BarChart>
      </ChartContainer>
      <ul className="ana-legend-list is-quiet">
        {legend.map(([label, background, opacity]) => (
          <li key={label}>
            <span
              aria-hidden
              className="ana-swatch"
              style={opacity === undefined ? { background } : { background, opacity }}
            />
            <span>{label}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export const SignalChart = memo(function SignalChart({
  bars,
  names,
  onOpen,
}: {
  bars: readonly ComparisonBar[];
  names: Readonly<Record<string, string>>;
  onOpen: (move: number) => void;
}) {
  const [mode, setMode] = useState<SignalMode>("net");
  const rows = useMemo(() => signalRows(bars), [bars]);
  const hasCarried = rows.some((row) => row.bar.carried !== null);
  const hasNoise = rows.some((row) => row.noiseBand !== null);
  const ticks = useMemo(() => {
    const maxAbs = Math.max(
      1,
      ...rows.map((row) =>
        mode === "net"
          ? Math.max(Math.abs(row.net), row.noiseUntied ?? 0)
          : Math.max(
              row.wonValidity + row.wonCode + row.wonJudge,
              Math.abs(row.lostValidity + row.lostCode + row.lostJudge),
            ),
      ),
    );
    return symmetricTicks(maxAbs);
  }, [rows, mode]);
  return (
    <ComparisonFrame
      title="Signal vs A/A noise"
      qualifier={
        mode === "net"
          ? "Net wins minus losses beside reference A/A ±untied band"
          : "Won (+) and lost (−) tasks by deciding measure"
      }
      action={
        hasCarried ? (
          <ModeToggle
            value={mode}
            label="Signal chart mode"
            options={[
              { id: "net", label: "Net vs A/A" },
              { id: "measure", label: "By measure" },
            ]}
            onChange={setMode}
          />
        ) : null
      }
      rows={rows}
      stackOffset="sign"
      legend={
        mode === "net"
          ? [
              ["Net gain", ACCENT],
              ["Net loss", BAD],
              ...(hasNoise ? [["Ref A/A ±untied", WARN, 0.55] as const] : []),
            ]
          : [
              ["Won", ACCENT],
              ["Lost", BAD],
              ...CARRIERS.map((measure) => [measure, "var(--ana-dim)", STRENGTH[measure]] as const),
            ]
      }
      onOpen={onOpen}
    >
      <YAxis
        allowDecimals={false}
        domain={[ticks[0] ?? -2, ticks.at(-1) ?? 2]}
        ticks={ticks}
        tickFormatter={(value: number) => (value > 0 ? `+${String(value)}` : String(value))}
        tickLine={false}
        axisLine={false}
        width={40}
      />
      <ReferenceLine y={0} stroke={BORDER} strokeWidth={1.5} />
      <ChartTooltip
        cursor={{ fill: "var(--ana-border-soft)" }}
        isAnimationActive={false}
        content={
          <ComparisonTooltip<SignalRow>
            names={names}
            tag={(row) => (row.step ? ", significant" : row.quiet ? ", control" : "")}
            body={(row) => (
              <>
                <span className="ana-num">
                  Net {row.net > 0 ? "+" : ""}
                  {row.net} ({tallyText(row.bar.tally)}, {pText(row.bar.p)})
                </span>
                {row.bar.noise === null || row.noiseUntied === null ? null : (
                  <span className="ana-num">
                    Ref A/A {tallyText(row.bar.noise.tally)} (±{row.noiseUntied} untied,{" "}
                    {pText(row.bar.noise.p)})
                  </span>
                )}
                {row.bar.carried === null ? null : (
                  <small className="ana-num">
                    Won: {carriedText(row.bar.carried.won)} · Lost: {carriedText(row.bar.carried.lost)}
                  </small>
                )}
                {row.bar.detectable === null ? null : (
                  <small className="ana-num">
                    80% power detects {Math.round(row.bar.detectable * 100)}% win share
                  </small>
                )}
              </>
            )}
          />
        }
      />
      {mode === "net" ? (
        <>
          <Bar
            dataKey="net"
            name="Candidate net"
            maxBarSize={26}
            isAnimationActive={false}
            className="ana-comparisons-bar"
            shape={(props: BarShapeProps) => {
              const row = rows[props.index];
              return (
                <Rectangle
                  {...props}
                  fill={(row?.net ?? 0) >= 0 ? ACCENT : BAD}
                  fillOpacity={row?.quiet === true ? 0.35 : row?.step === true ? 1 : 0.72}
                />
              );
            }}
          />
          {hasNoise ? (
            <Bar
              dataKey="noiseBand"
              name="Reference A/A ±untied"
              fill={WARN}
              fillOpacity={0.35}
              maxBarSize={14}
              isAnimationActive={false}
              className="ana-comparisons-bar"
            />
          ) : null}
        </>
      ) : (
        <>
          {CARRIERS.map((measure) => (
            <Bar
              key={`won-${measure}`}
              dataKey={`won${measure[0]?.toUpperCase() ?? ""}${measure.slice(1)}`}
              name={`Won on ${measure}`}
              stackId="measure"
              fill={ACCENT}
              fillOpacity={STRENGTH[measure]}
              maxBarSize={28}
              isAnimationActive={false}
              className="ana-comparisons-bar"
            />
          ))}
          {CARRIERS.map((measure) => (
            <Bar
              key={`lost-${measure}`}
              dataKey={`lost${measure[0]?.toUpperCase() ?? ""}${measure.slice(1)}`}
              name={`Lost on ${measure}`}
              stackId="measure"
              fill={BAD}
              fillOpacity={STRENGTH[measure]}
              maxBarSize={28}
              isAnimationActive={false}
              className="ana-comparisons-bar"
            />
          ))}
        </>
      )}
    </ComparisonFrame>
  );
});

export const HeadroomChart = memo(function HeadroomChart({
  bars,
  names,
  onOpen,
}: {
  bars: readonly ComparisonBar[];
  names: Readonly<Record<string, string>>;
  onOpen: (move: number) => void;
}) {
  const rows = useMemo(() => headroomRows(bars), [bars]);
  const hasHeadroom = rows.some((row) => row.headroomPct !== null);
  const latest = rows.findLast((row) => !row.quiet) ?? rows.at(-1);
  return (
    <ComparisonFrame
      title="Validity & headroom"
      qualifier="Valid solve rate by arm and tasks still leaving reference headroom"
      action={
        latest?.saturated === true ? (
          <span className="ana-diag-callout is-warn ana-num">Latest 0% headroom</span>
        ) : latest?.headroomPct == null ? null : (
          <span className="ana-diag-callout ana-num">Latest {latest.headroomPct}% headroom</span>
        )
      }
      rows={rows}
      barGap={3}
      legend={[
        ["Ref valid", REF_BAR],
        ["Candidate valid", ACCENT],
        ...(hasHeadroom ? [["Ref headroom", WARN, 0.85] as const] : []),
      ]}
      onOpen={onOpen}
    >
      <YAxis
        domain={[0, 100]}
        ticks={[0, 25, 50, 75, 100]}
        tickFormatter={(value: number) => `${String(value)}%`}
        tickLine={false}
        axisLine={false}
        width={42}
      />
      <ChartTooltip
        cursor={{ fill: "var(--ana-border-soft)" }}
        isAnimationActive={false}
        content={
          <ComparisonTooltip<HeadroomRow>
            names={names}
            body={(row) => (
              <>
                {row.bar.valid === null ? null : (
                  <>
                    <span className="ana-num">
                      Reference valid: {row.oldPct === null ? "—" : `${String(row.oldPct)}%`} (
                      {row.bar.valid.old.valid}/{row.bar.valid.old.solves})
                    </span>
                    <span className="ana-num">
                      Candidate valid: {row.freshPct === null ? "—" : `${String(row.freshPct)}%`} (
                      {row.bar.valid.fresh.valid}/{row.bar.valid.fresh.solves})
                    </span>
                  </>
                )}
                {row.bar.informative === null ? null : (
                  <span className="ana-num">
                    Reference headroom: {row.headroomPct === null ? "—" : `${String(row.headroomPct)}%`} (
                    {row.bar.informative.old}/{row.scored} tasks)
                    {row.saturated ? " · saturated" : ""}
                  </span>
                )}
              </>
            )}
          />
        }
      />
      <Bar
        dataKey="oldPct"
        name="Reference valid %"
        fill={REF_BAR}
        maxBarSize={18}
        isAnimationActive={false}
        className="ana-comparisons-bar"
      />
      <Bar
        dataKey="freshPct"
        name="Candidate valid %"
        maxBarSize={18}
        isAnimationActive={false}
        className="ana-comparisons-bar"
        shape={quietShape(rows)}
      />
      {hasHeadroom ? (
        <Bar
          dataKey="headroomPct"
          name="Reference headroom %"
          fill={WARN}
          fillOpacity={0.8}
          maxBarSize={12}
          isAnimationActive={false}
          className="ana-comparisons-bar"
        />
      ) : null}
    </ComparisonFrame>
  );
});

export const EfficiencyChart = memo(function EfficiencyChart({
  bars,
  names,
  onOpen,
}: {
  bars: readonly ComparisonBar[];
  names: Readonly<Record<string, string>>;
  onOpen: (move: number) => void;
}) {
  const rows = useMemo(() => efficiencyRows(bars), [bars]);
  const hasCost = rows.some((row) => row.oldCost !== null || row.freshCost !== null);
  const hasTurns = rows.some((row) => row.oldTurns !== null || row.freshTurns !== null);
  const [chosen, setChosen] = useState<EfficiencyMode>("cost");
  const mode: EfficiencyMode = chosen === "cost" && !hasCost && hasTurns ? "turns" : chosen;
  const latest = rows.findLast((row) => !row.quiet) ?? rows.at(-1);
  const delta = mode === "cost" ? (latest?.costDeltaPct ?? null) : (latest?.turnsDeltaPct ?? null);
  return (
    <ComparisonFrame
      title="Solve efficiency"
      qualifier={
        <>
          {mode === "cost" ? "Mean billed dollars per solve" : "Median task turns on valid solves"}
          {delta === null
            ? ""
            : ` · latest ${signedPercentText(delta)} ${mode === "cost" ? "cost" : "turns"}`}
        </>
      }
      action={
        hasCost && hasTurns ? (
          <ModeToggle
            value={mode}
            label="Efficiency metric"
            options={[
              { id: "cost", label: "Cost / solve" },
              { id: "turns", label: "Turns" },
            ]}
            onChange={setChosen}
          />
        ) : null
      }
      rows={rows}
      barGap={4}
      legend={[
        ["Reference", REF_BAR],
        ["Candidate harness", ACCENT],
      ]}
      onOpen={onOpen}
    >
      <YAxis
        domain={[0, "auto"]}
        allowDecimals={mode === "cost"}
        tickFormatter={(value: number) =>
          mode === "cost" ? `$${value.toFixed(value < 1 ? 2 : 1)}` : String(value)
        }
        tickLine={false}
        axisLine={false}
        width={44}
      />
      <ChartTooltip
        cursor={{ fill: "var(--ana-border-soft)" }}
        isAnimationActive={false}
        content={
          <ComparisonTooltip<EfficiencyRow>
            names={names}
            body={(row) => (
              <>
                {row.oldCost === null && row.freshCost === null ? null : (
                  <span className="ana-num">
                    Cost/solve: ref {money(row.oldCost)} → cand {money(row.freshCost)}
                    {row.costDeltaPct === null ? "" : ` (${signedPercentText(row.costDeltaPct)})`}
                  </span>
                )}
                {row.oldTurns === null && row.freshTurns === null ? null : (
                  <span className="ana-num">
                    Median turns: ref {row.oldTurns ?? "—"} → cand {row.freshTurns ?? "—"}
                    {row.turnsDeltaPct === null ? "" : ` (${signedPercentText(row.turnsDeltaPct)})`}
                  </span>
                )}
              </>
            )}
          />
        }
      />
      <Bar
        dataKey={mode === "cost" ? "oldCost" : "oldTurns"}
        name="Reference"
        fill={REF_BAR}
        maxBarSize={20}
        isAnimationActive={false}
        className="ana-comparisons-bar"
      />
      <Bar
        dataKey={mode === "cost" ? "freshCost" : "freshTurns"}
        name="Candidate harness"
        maxBarSize={20}
        isAnimationActive={false}
        className="ana-comparisons-bar"
        shape={quietShape(rows)}
      />
    </ComparisonFrame>
  );
});

const SPEND_MARGIN = { top: 22, right: 16, bottom: 4, left: 0 } as const;
const STEP_COLOR: Record<Move["step"], string> = {
  comparison: ACCENT,
  examiner: "var(--ana-dim)",
  builder: "var(--ana-faint)",
};
const FALLBACK_ROLE = "color-mix(in srgb, var(--ana-faint) 60%, var(--ana-card))";
const ROLE_COLOR: Record<string, string> = {
  solver: ACCENT,
  examiner: "var(--ana-dim)",
  builder: "var(--ana-faint)",
  referee: "var(--ana-warn)",
  diagnoser: FALLBACK_ROLE,
};
const STEP_WORD: Record<Move["step"], string> = {
  comparison: "Comparison",
  examiner: "Examiner",
  builder: "Builder",
};

function SpendTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: readonly { payload?: SpendPoint }[];
}) {
  const point = payload?.[0]?.payload;
  if (active !== true || point === undefined) return null;
  return (
    <div className="ana-chart-tooltip">
      <strong>
        {point.move} · {STEP_WORD[point.step]}
      </strong>
      <span className="ana-num">{money(point.billed)} this move</span>
      <span className="ana-num">{money(point.cumulative)} cumulative</span>
      <small>{time(point.at)}</small>
    </div>
  );
}

export const SpendChart = memo(function SpendChart({
  spend,
  spendByRole,
  promotions,
  names,
  onOpen,
}: {
  spend: readonly SpendPoint[];
  spendByRole: readonly RoleSpend[];
  promotions: readonly Promotion[];
  names: Readonly<Record<string, string>>;
  onOpen: (move: number) => void;
}) {
  const roles = useMemo(() => spendRoles(spendByRole), [spendByRole]);
  const marks = useMemo(() => promotionSpendMarks(spend, promotions, names), [spend, promotions, names]);
  const openAt = (index: number | string | null | undefined) => {
    if (index == null || index === "") return;
    const point = spend[Number(index)];
    if (point !== undefined) onOpen(point.moveIndex);
  };
  return (
    <>
      {roles.length === 0 ? null : (
        <div className="ana-role-mix">
          <div
            className="ana-role-bar"
            role="img"
            aria-label={roles.map((r) => `${r.label} ${money(r.dollars)} (${String(r.pct)}%)`).join(", ")}
          >
            {roles.map((row) => (
              <span
                key={row.role}
                style={{ flexGrow: row.dollars, background: ROLE_COLOR[row.role] ?? FALLBACK_ROLE }}
                title={`${row.label}: ${money(row.dollars)} (${String(row.pct)}%)`}
              />
            ))}
          </div>
          <ul className="ana-legend-list is-quiet">
            {roles.map((row) => (
              <li key={row.role}>
                <span
                  aria-hidden
                  className="ana-swatch"
                  style={{ background: ROLE_COLOR[row.role] ?? FALLBACK_ROLE }}
                />
                <span>{row.label}</span>
                <span className="ana-num">
                  {money(row.dollars)} ({row.pct}%)
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <ChartContainer>
        <ComposedChart
          accessibilityLayer
          data={[...spend]}
          margin={SPEND_MARGIN}
          onClick={(state) => openAt(state.activeTooltipIndex)}
        >
          <CartesianGrid vertical={false} />
          <XAxis dataKey="move" tickLine={false} axisLine={{ stroke: BORDER }} minTickGap={16} />
          <YAxis
            domain={[0, "auto"]}
            tickFormatter={(value: number) => `$${value.toFixed(Number.isInteger(value) ? 0 : 2)}`}
            tickLine={false}
            axisLine={false}
            width={48}
          />
          <ChartTooltip cursor={{ stroke: BORDER }} isAnimationActive={false} content={<SpendTooltip />} />
          <Bar
            dataKey="billed"
            name="Move spend"
            maxBarSize={22}
            isAnimationActive={false}
            className="ana-comparisons-bar"
            shape={(props: BarShapeProps) => {
              const point = spend[props.index];
              return (
                <Rectangle
                  {...props}
                  fill={point === undefined ? ACCENT : STEP_COLOR[point.step]}
                  fillOpacity={0.5}
                />
              );
            }}
          />
          <Area
            dataKey="cumulative"
            name="Cumulative billed"
            type="linear"
            stroke={ACCENT}
            strokeWidth={2}
            fill={ACCENT}
            fillOpacity={0.08}
            isAnimationActive={false}
            dot={{ r: 2, fill: ACCENT, strokeWidth: 0 }}
            activeDot={{ r: 4, fill: ACCENT, stroke: "var(--ana-card)", strokeWidth: 2 }}
          />
          {marks.map((mark, index) => (
            <ReferenceLine
              key={`${mark.move}-${String(index)}`}
              x={mark.move}
              stroke="var(--ana-text)"
              strokeOpacity={0.55}
              strokeDasharray={mark.toStarter ? "4 3" : "2 3"}
              label={{ value: mark.label, position: "top", fill: "var(--ana-dim)", fontSize: 11 }}
            />
          ))}
        </ComposedChart>
      </ChartContainer>
    </>
  );
});
