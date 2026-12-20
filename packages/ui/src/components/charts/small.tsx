import { type ComponentProps, memo, useId, useMemo } from "react";
import {
  Area,
  Bar,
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
import type { Move, Promotion, RoleSpend, SpendPoint } from "../../models.ts";
import { promotionSpendMarks, spendRoles } from "../../views/campaign-data.ts";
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
const BORDER = "var(--ana-border)";
const MARGIN = { top: 22, right: 16, bottom: 4, left: 0 } as const;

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
    if (index === null || index === undefined || index === "") return;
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
          margin={MARGIN}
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
