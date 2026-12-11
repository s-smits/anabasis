import { memo, useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, Rectangle, ReferenceLine, XAxis, YAxis } from "recharts";
import type { BarShapeProps } from "recharts";
import type { ComparisonBar } from "../../models.ts";
import {
  carriedText,
  CARRIERS,
  digestText,
  efficiencyRows,
  headroomRows,
  pText,
  signalRows,
  signedPercentText,
  symmetricTicks,
  tallyText,
} from "../../views/campaign-data.ts";
import type { EfficiencyRow, HeadroomRow, SignalRow } from "../../views/campaign-data.ts";
import { money } from "../../views/format.ts";
import { ChartContainer, ChartTooltip } from "../ui/chart.tsx";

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
  if (index === null || index === undefined || index === "") return;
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

function SignalTooltip({
  active,
  payload,
  names,
}: {
  active?: boolean;
  payload?: readonly { payload?: SignalRow }[];
  names: Readonly<Record<string, string>>;
}) {
  const row = payload?.[0]?.payload;
  if (active !== true || row === undefined) return null;
  const { bar } = row;
  const netPrefix = row.net > 0 ? "+" : "";
  return (
    <div className="ana-chart-tooltip">
      <strong>
        {row.key}
        {row.step ? ", significant" : row.quiet ? ", control" : ""}
      </strong>
      <small>
        {digestText(bar.fresh, names)} against {digestText(bar.old, names)}
      </small>
      <span className="ana-num">
        Net {netPrefix}
        {row.net} ({tallyText(bar.tally)}, {pText(bar.p)})
      </span>
      {bar.noise === null || row.noiseUntied === null ? null : (
        <span className="ana-num">
          Ref A/A {tallyText(bar.noise.tally)} (±{row.noiseUntied} untied, {pText(bar.noise.p)})
        </span>
      )}
      {bar.carried === null ? null : (
        <small className="ana-num">
          Won: {carriedText(bar.carried.won)} · Lost: {carriedText(bar.carried.lost)}
        </small>
      )}
      {bar.detectable === null ? null : (
        <small className="ana-num">80% power detects {Math.round(bar.detectable * 100)}% win share</small>
      )}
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
    <div className="ana-diag-body">
      <div className="ana-section-head">
        <div className="ana-diag-title">
          <h2>Signal vs A/A noise</h2>
          <span className="ana-campaign-qualifier">
            {mode === "net"
              ? "Net wins minus losses beside reference A/A ±untied band"
              : "Won (+) and lost (−) tasks by deciding measure"}
          </span>
        </div>
        {hasCarried ? (
          <ModeToggle
            value={mode}
            label="Signal chart mode"
            options={[
              { id: "net", label: "Net vs A/A" },
              { id: "measure", label: "By measure" },
            ]}
            onChange={setMode}
          />
        ) : null}
      </div>
      <ChartContainer>
        <BarChart
          accessibilityLayer
          data={rows}
          margin={MARGIN}
          stackOffset="sign"
          onClick={(state) => openRow(rows, state.activeTooltipIndex, onOpen)}
        >
          <CartesianGrid vertical={false} />
          <XAxis dataKey="key" minTickGap={12} tickLine={false} axisLine={{ stroke: BORDER }} />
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
            content={<SignalTooltip names={names} />}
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
        </BarChart>
      </ChartContainer>
      <ul className="ana-legend-list is-quiet">
        {mode === "net" ? (
          <>
            <li>
              <span aria-hidden className="ana-swatch" style={{ background: ACCENT }} />
              <span>Net gain</span>
            </li>
            <li>
              <span aria-hidden className="ana-swatch" style={{ background: BAD }} />
              <span>Net loss</span>
            </li>
            {hasNoise ? (
              <li>
                <span aria-hidden className="ana-swatch" style={{ background: WARN, opacity: 0.55 }} />
                <span>Ref A/A ±untied</span>
              </li>
            ) : null}
          </>
        ) : (
          <>
            <li>
              <span aria-hidden className="ana-swatch" style={{ background: ACCENT }} />
              <span>Won</span>
            </li>
            <li>
              <span aria-hidden className="ana-swatch" style={{ background: BAD }} />
              <span>Lost</span>
            </li>
            {CARRIERS.map((measure) => (
              <li key={measure}>
                <span
                  aria-hidden
                  className="ana-swatch"
                  style={{ background: "var(--ana-dim)", opacity: STRENGTH[measure] }}
                />
                <span>{measure}</span>
              </li>
            ))}
          </>
        )}
      </ul>
    </div>
  );
});

function HeadroomTooltip({
  active,
  payload,
  names,
}: {
  active?: boolean;
  payload?: readonly { payload?: HeadroomRow }[];
  names: Readonly<Record<string, string>>;
}) {
  const row = payload?.[0]?.payload;
  if (active !== true || row === undefined) return null;
  const { bar } = row;
  return (
    <div className="ana-chart-tooltip">
      <strong>{row.key}</strong>
      <small>
        {digestText(bar.fresh, names)} against {digestText(bar.old, names)}
      </small>
      {bar.valid === null ? null : (
        <>
          <span className="ana-num">
            Reference valid: {row.oldPct === null ? "—" : `${String(row.oldPct)}%`} ({bar.valid.old.valid}/
            {bar.valid.old.solves})
          </span>
          <span className="ana-num">
            Candidate valid: {row.freshPct === null ? "—" : `${String(row.freshPct)}%`} (
            {bar.valid.fresh.valid}/{bar.valid.fresh.solves})
          </span>
        </>
      )}
      {bar.informative === null ? null : (
        <span className="ana-num">
          Reference headroom: {row.headroomPct === null ? "—" : `${String(row.headroomPct)}%`} (
          {bar.informative.old}/{row.scored} tasks)
          {row.saturated ? " · saturated" : ""}
        </span>
      )}
    </div>
  );
}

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
    <div className="ana-diag-body">
      <div className="ana-section-head">
        <div className="ana-diag-title">
          <h2>Validity &amp; headroom</h2>
          <span className="ana-campaign-qualifier">
            Valid solve rate by arm and tasks still leaving reference headroom
          </span>
        </div>
        {latest?.saturated === true ? (
          <span className="ana-diag-callout is-warn ana-num">Latest 0% headroom</span>
        ) : latest?.headroomPct === null || latest?.headroomPct === undefined ? null : (
          <span className="ana-diag-callout ana-num">Latest {latest.headroomPct}% headroom</span>
        )}
      </div>
      <ChartContainer>
        <BarChart
          accessibilityLayer
          data={rows}
          margin={MARGIN}
          barGap={3}
          onClick={(state) => openRow(rows, state.activeTooltipIndex, onOpen)}
        >
          <CartesianGrid vertical={false} />
          <XAxis dataKey="key" minTickGap={12} tickLine={false} axisLine={{ stroke: BORDER }} />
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
            content={<HeadroomTooltip names={names} />}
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
            shape={(props: BarShapeProps) => (
              <Rectangle
                {...props}
                fill={ACCENT}
                fillOpacity={rows[props.index]?.quiet === true ? 0.45 : 1}
              />
            )}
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
        </BarChart>
      </ChartContainer>
      <ul className="ana-legend-list is-quiet">
        <li>
          <span aria-hidden className="ana-swatch" style={{ background: REF_BAR }} />
          <span>Ref valid</span>
        </li>
        <li>
          <span aria-hidden className="ana-swatch" style={{ background: ACCENT }} />
          <span>Candidate valid</span>
        </li>
        {hasHeadroom ? (
          <li>
            <span aria-hidden className="ana-swatch" style={{ background: WARN, opacity: 0.85 }} />
            <span>Ref headroom</span>
          </li>
        ) : null}
      </ul>
    </div>
  );
});

function EfficiencyTooltip({
  active,
  payload,
  names,
}: {
  active?: boolean;
  payload?: readonly { payload?: EfficiencyRow }[];
  names: Readonly<Record<string, string>>;
}) {
  const row = payload?.[0]?.payload;
  if (active !== true || row === undefined) return null;
  const { bar } = row;
  return (
    <div className="ana-chart-tooltip">
      <strong>{row.key}</strong>
      <small>
        {digestText(bar.fresh, names)} against {digestText(bar.old, names)}
      </small>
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
    </div>
  );
}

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
    <div className="ana-diag-body">
      <div className="ana-section-head">
        <div className="ana-diag-title">
          <h2>Solve efficiency</h2>
          <span className="ana-campaign-qualifier">
            {mode === "cost" ? "Mean billed dollars per solve" : "Median task turns on valid solves"}
            {delta === null
              ? ""
              : ` · latest ${signedPercentText(delta)} ${mode === "cost" ? "cost" : "turns"}`}
          </span>
        </div>
        {hasCost && hasTurns ? (
          <ModeToggle
            value={mode}
            label="Efficiency metric"
            options={[
              { id: "cost", label: "Cost / solve" },
              { id: "turns", label: "Turns" },
            ]}
            onChange={setChosen}
          />
        ) : null}
      </div>
      <ChartContainer>
        <BarChart
          accessibilityLayer
          data={rows}
          margin={MARGIN}
          barGap={4}
          onClick={(state) => openRow(rows, state.activeTooltipIndex, onOpen)}
        >
          <CartesianGrid vertical={false} />
          <XAxis dataKey="key" minTickGap={12} tickLine={false} axisLine={{ stroke: BORDER }} />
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
            content={<EfficiencyTooltip names={names} />}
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
            shape={(props: BarShapeProps) => (
              <Rectangle
                {...props}
                fill={ACCENT}
                fillOpacity={rows[props.index]?.quiet === true ? 0.45 : 1}
              />
            )}
          />
        </BarChart>
      </ChartContainer>
      <ul className="ana-legend-list is-quiet">
        <li>
          <span aria-hidden className="ana-swatch" style={{ background: REF_BAR }} />
          <span>Reference</span>
        </li>
        <li>
          <span aria-hidden className="ana-swatch" style={{ background: ACCENT }} />
          <span>Candidate harness</span>
        </li>
      </ul>
    </div>
  );
});
