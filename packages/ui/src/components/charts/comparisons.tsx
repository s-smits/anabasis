import { memo, type MouseEvent, type ReactNode, useMemo } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  usePlotArea,
  useXAxisScale,
  useYAxisScale,
  XAxis,
  type XAxisTickContentProps,
  YAxis,
} from "recharts";
import { keyIfDefined } from "#src/meta/json-shape.ts";
import type { ComparisonBar, Outcome, Promotion } from "../../models.ts";
import {
  carriedText,
  comparisonSlots,
  digestText,
  leftOutText,
  outcomeLabel,
  OUTCOMES,
  outcomeTotals,
  pText,
  type Slot,
  tallyText,
} from "../../views/campaign-data.ts";
import { ChartContainer, ChartTooltip } from "./diagnostics.tsx";

type Series = Outcome | `${Outcome}Quiet` | "open";
type Row = { readonly key: string } & Partial<Record<Series, number>>;

interface Props {
  readonly bars: readonly ComparisonBar[];
  readonly promotions: readonly Promotion[];
  readonly names: Readonly<Record<string, string>>;
  readonly onOpen: (move: number) => void;
}

const SLOT_PX = 80;
const FEW = 8;
const FEW_SLOT_PX = 96;
const BAR_PX = 48;
const AXIS_PX = 36;
const MARGIN = { top: 54, right: 20, bottom: 4, left: 0 } as const;
const KIND_WORD = { candidate: null, repeat: "repeat", control: "control" } as const;
const PROMOTION_ROW = 46;
const FLAG_ROW_PX = 14;
const SETTING_ROW = 16;
const CHAR_PX = 6.4;
const BETWEEN_DROP = 48;
const DIM = "var(--ana-dim)";
const TEXT = "var(--ana-text)";
const FAINT = "var(--ana-faint)";

const SERIES: readonly { readonly key: Series; readonly color: string; readonly quiet: boolean }[] =
  OUTCOMES.flatMap(({ outcome, color }) => [
    { key: outcome, color, quiet: false },
    { key: `${outcome}Quiet` as const, color, quiet: true },
  ]);

function rowOf(slot: Slot): Row {
  if (slot.kind === "break") return { key: slot.key };
  const quiet = slot.bar.kind === "control";
  const row: Partial<Record<Series, number>> = { ...keyIfDefined("open", slot.values.open) };
  for (const { outcome } of OUTCOMES) {
    const count = slot.values[outcome];
    if (count === undefined) continue;
    const series: Series = quiet ? `${outcome}Quiet` : outcome;
    row[series] = count;
  }
  return { key: slot.key, ...row };
}

function promotionWord(promotion: Promotion, names: Readonly<Record<string, string>>): string {
  if (promotion.toStarter) return "back to the starter";
  const named = `promoted ${digestText(promotion.harness, names)}`;
  const despite = promotion.despite === null ? "" : `, despite: ${promotion.despite}`;
  const tally = promotion.againstStarter;
  const starter =
    promotion.incumbentOnly === true
      ? "; fresh incumbent comparison"
      : tally === null
        ? "; not yet read against the starter"
        : `; against the starter ${tallyText(tally)}, ${promotion.confirmed ? "confirmed" : "not confirmed"}`;
  return `${named}${despite}${starter}`;
}

function sessionGlyphs(x: number, y: number, examiner: number, builder: number): ReactNode[] {
  const glyph = (kind: "examiner" | "builder", at: number) =>
    kind === "examiner" ? (
      <circle key={`e${String(at)}`} cx={at} cy={y} r={3} fill="none" stroke={DIM} strokeWidth={1.2} />
    ) : (
      <rect key={`b${String(at)}`} x={at - 3} y={y - 3} width={6} height={6} fill={DIM} />
    );
  if (examiner + builder <= 4) {
    const kinds = [
      ...Array.from({ length: examiner }, () => "examiner" as const),
      ...Array.from({ length: builder }, () => "builder" as const),
    ];
    const start = x - ((kinds.length - 1) * 9) / 2;
    return kinds.map((kind, at) => glyph(kind, start + at * 9));
  }
  const parts: ReactNode[] = [];
  let at = x - 16;
  for (const [kind, count] of [
    ["examiner", examiner],
    ["builder", builder],
  ] as const) {
    if (count === 0) continue;
    parts.push(
      glyph(kind, at),
      <text key={`${kind}-n`} x={at + 6} y={y + 3.5} className="ana-comparisons-mark-text">
        {count}
      </text>,
    );
    at += 22;
  }
  return parts;
}

function promotionFlags(
  promotions: readonly Promotion[],
  names: Readonly<Record<string, string>>,
  frame: {
    readonly at: (after: string, position: "start" | "end") => number;
    readonly first: string | undefined;
    readonly top: number;
    readonly bottom: number;
    readonly right: number;
  },
): ReactNode[] {
  const drawn = promotions.flatMap((promotion) => {
    const after = promotion.afterComparison ?? frame.first;
    if (after === undefined) return [];
    const word = names[promotion.harness] ?? "?";
    const at = frame.at(after, promotion.afterComparison === null ? "start" : "end");
    return [{ promotion, word, at }];
  });
  return drawn.map(({ promotion, word, at }, index) => {
    const row = Math.min(drawn.slice(0, index).filter((each) => Math.abs(each.at - at) < 1).length, 1);
    const side = at + 12 + word.length * CHAR_PX > frame.right ? -1 : 1;
    const flagTop = frame.top - PROMOTION_ROW + row * FLAG_ROW_PX;
    const said = promotionWord(promotion, names);
    return (
      <g key={`promotion-${String(promotion.index)}`}>
        <title>{said}</title>
        <line
          x1={at}
          x2={at}
          y1={flagTop}
          y2={frame.bottom}
          stroke={TEXT}
          strokeOpacity={0.7}
          strokeWidth={1.5}
          strokeDasharray={promotion.toStarter ? "5 4" : undefined}
        />
        <path
          d={`M${String(at)} ${String(flagTop)}l${String(7 * side)} 4l${String(-7 * side)} 4z`}
          fill={promotion.despite === null ? TEXT : "var(--ana-card)"}
          stroke={TEXT}
        />
        <text
          x={at + 11 * side}
          y={flagTop + 8}
          textAnchor={side > 0 ? "start" : "end"}
          className="ana-comparisons-mark-text is-strong"
        >
          {word}
        </text>
      </g>
    );
  });
}

function Marks({
  slots,
  promotions,
  names,
}: {
  slots: readonly Slot[];
  promotions: readonly Promotion[];
  names: Readonly<Record<string, string>>;
}) {
  const x = useXAxisScale();
  const y = useYAxisScale();
  const plot = usePlotArea();
  if (x === undefined || y === undefined || plot === undefined) return null;
  const top = plot.y;
  const bottom = plot.y + plot.height;
  const bars = slots.filter((slot) => slot.kind === "bar");
  const first = bars[0]?.key;
  const marks: ReactNode[] = [];
  for (const slot of slots) {
    const middle = x(slot.key, { position: "middle" }) ?? 0;
    if (slot.kind === "break") {
      marks.push(
        <g key={slot.key} className="ana-comparisons-break">
          <title>{`The setting changes here, to ${slot.setting ?? "none recorded"}`}</title>
          <line
            x1={middle}
            x2={middle}
            y1={top - SETTING_ROW + 4}
            y2={bottom}
            stroke={FAINT}
            strokeDasharray="1 4"
          />
          <text x={middle} y={top - SETTING_ROW} textAnchor="middle" className="ana-comparisons-mark-text">
            setting
          </text>
        </g>,
      );
      continue;
    }
    const { bar } = slot;
    const start = x(slot.key, { position: "start" }) ?? middle;
    const { examiner, builder } = bar.between;
    if (examiner.length + builder.length > 0) {
      marks.push(
        <g key={`${slot.key}-between`}>
          <title>
            {[
              examiner.length > 0 ? `Examiner ${examiner.join(", ")}` : "",
              builder.length > 0 ? `Builder ${builder.join(", ")}` : "",
            ]
              .filter((part) => part !== "")
              .join("; ")}
          </title>
          {sessionGlyphs(
            Math.max(start, middle - 34),
            bottom + BETWEEN_DROP,
            examiner.length,
            builder.length,
          )}
        </g>,
      );
    }
    if (bar.outcomes === null) {
      marks.push(
        <text
          key={`${slot.key}-open`}
          x={middle}
          y={(y(slot.height) ?? bottom) - 6}
          textAnchor="middle"
          className="ana-comparisons-mark-text"
        >
          {bar.cut ? "cut" : "open"}
        </text>,
      );
    }
    const repeated = bars.find((each) => each.key === bar.repeats);
    if (repeated !== undefined) {
      const from = x(repeated.key, { position: "middle" }) ?? middle;
      const level = Math.min(y(repeated.height) ?? bottom, y(slot.height) ?? bottom) - 10;
      marks.push(
        <path
          key={`${slot.key}-repeat`}
          d={`M${String(from)} ${String(level + 5)}V${String(level)}H${String(middle)}V${String(level + 5)}`}
          fill="none"
          stroke={DIM}
        >
          <title>{`${bar.id} repeats ${repeated.key}`}</title>
        </path>,
      );
    }
  }
  marks.push(
    ...promotionFlags(promotions, names, {
      at: (after, position) => x(after, { position }) ?? 0,
      first,
      top,
      bottom,
      right: plot.x + plot.width + MARGIN.right,
    }),
  );
  return <g className="ana-comparisons-marks">{marks}</g>;
}

function SlotTooltip({
  active,
  payload,
  slots,
  names,
}: {
  active?: boolean;
  payload?: readonly { payload?: Row }[];
  slots: ReadonlyMap<string, Slot>;
  names: Readonly<Record<string, string>>;
}) {
  const key = payload?.[0]?.payload?.key;
  const slot = key === undefined ? undefined : slots.get(key);
  if (active !== true || slot?.kind !== "bar") return null;
  const { bar } = slot;
  const { tally } = bar;
  const left = leftOutText(bar);
  return (
    <div className="ana-chart-tooltip ana-comparisons-tooltip">
      <strong>
        {bar.id}
        {KIND_WORD[bar.kind] === null ? "" : `, ${KIND_WORD[bar.kind] ?? ""}`}
      </strong>
      <small>
        {digestText(bar.fresh, names)} against {digestText(bar.old, names)}
        {bar.repeats === null ? "" : `, repeating ${bar.repeats}`}
      </small>
      {bar.outcomes === null ? (
        <span>
          {bar.cut ? "Cut before a report" : "No report yet"}: {bar.solved} of {bar.begun} solves ended
        </span>
      ) : (
        <ul className="ana-legend-list">
          {OUTCOMES.map(({ outcome, label, color }) => (
            <li key={outcome}>
              <span aria-hidden className="ana-swatch" style={{ background: color }} />
              <span>{label}</span>
              <span className="ana-num">{bar.outcomes?.[outcome] ?? 0}</span>
            </li>
          ))}
        </ul>
      )}
      {left === "" ? null : (
        <span>
          Left out of {bar.tasks} fixed: {left}
        </span>
      )}
      <span className="ana-num">
        {tally === null
          ? "No tally"
          : `${String(tally.wins)} won, ${String(tally.losses)} lost, ${String(tally.ties)} tied`}
        {` · ${outcomeLabel(bar.reading)}${bar.dearer ? ", blocked by its cost" : bar.thrifty === true ? ", cheaper, no loss seen" : ""} · alpha ${bar.level.toFixed(2)} · ${pText(bar.p)}`}
      </span>
      {bar.practised === null ? null : (
        <small className="ana-num">
          {`Practised kinds ${tallyText(bar.practised.returning)} · new kinds ${tallyText(bar.practised.fresh)}`}
        </small>
      )}
      {bar.valid === null ? null : (
        <small className="ana-num">
          {`Valid: ref ${String(bar.valid.old.valid)}/${String(bar.valid.old.solves)}, cand ${String(bar.valid.fresh.valid)}/${String(bar.valid.fresh.solves)}`}
          {bar.informative === null || tally === null
            ? ""
            : ` · ref headroom ${String(bar.informative.old)}/${String(tally.wins + tally.losses + tally.ties)}`}
        </small>
      )}
      {bar.noise === null && bar.carried === null ? null : (
        <small className="ana-num">
          {[
            bar.noise === null ? "" : `Ref A/A ${tallyText(bar.noise.tally)}`,
            bar.carried === null ? "" : `Won on ${carriedText(bar.carried.won)}`,
          ]
            .filter((part) => part !== "")
            .join(" · ")}
        </small>
      )}
    </div>
  );
}

export const ComparisonsChart = memo(function ComparisonsChart({ bars, promotions, names, onOpen }: Props) {
  const slots = useMemo(() => comparisonSlots(bars), [bars]);
  const byKey = useMemo(() => new Map(slots.map((slot) => [slot.key, slot])), [slots]);
  const rows = useMemo(() => slots.map(rowOf), [slots]);
  const frame =
    bars.length < FEW
      ? { width: slots.length * FEW_SLOT_PX + AXIS_PX + MARGIN.right }
      : { minWidth: slots.length * SLOT_PX + AXIS_PX + MARGIN.right };
  const open = (index: number | string | null | undefined) => {
    const slot = slots[Number(index)];
    if (slot?.kind === "bar") onOpen(slot.bar.move);
  };
  const tick = ({ x, y, index }: XAxisTickContentProps) => {
    const slot = slots[index];
    if (slot?.kind !== "bar") return null;
    const step = slot.bar.reading === "step";
    const word = [KIND_WORD[slot.bar.kind], step && "significant"].filter(Boolean).join(", ");
    const openLabel = (event: MouseEvent) => {
      event.stopPropagation();
      onOpen(slot.bar.move);
    };
    return (
      <g className="ana-comparisons-tick" onClick={openLabel}>
        <text
          x={Number(x)}
          y={Number(y) + 12}
          textAnchor="middle"
          fill={step ? TEXT : DIM}
          className={step ? "is-step" : undefined}
        >
          {slot.bar.id}
        </text>
        {word === "" ? null : (
          <text
            x={Number(x)}
            y={Number(y) + 26}
            textAnchor="middle"
            className={step ? "ana-comparisons-mark-text is-strong" : "ana-comparisons-mark-text"}
          >
            {word}
          </text>
        )}
      </g>
    );
  };
  return (
    <>
      <div className="ana-comparisons-scroll">
        <div className="ana-comparisons-frame" style={frame}>
          <ChartContainer>
            <BarChart
              accessibilityLayer
              data={rows}
              margin={MARGIN}
              barCategoryGap="20%"
              onClick={(state) => open(state.activeTooltipIndex)}
            >
              <CartesianGrid vertical={false} />
              <XAxis
                dataKey="key"
                interval={0}
                tickLine={false}
                axisLine={{ stroke: "var(--ana-border)" }}
                height={64}
                tick={tick}
              />
              <YAxis
                allowDecimals={false}
                domain={[0, "auto"]}
                tickLine={false}
                axisLine={false}
                width={AXIS_PX}
              />
              <ChartTooltip
                cursor={{ fill: "var(--ana-border-soft)" }}
                isAnimationActive={false}
                content={<SlotTooltip slots={byKey} names={names} />}
              />
              {SERIES.map(({ key, color, quiet }) => (
                <Bar
                  key={key}
                  dataKey={key}
                  stackId="tasks"
                  fill={color}
                  fillOpacity={quiet ? 0.4 : 1}
                  stroke="var(--ana-card)"
                  strokeWidth={2}
                  maxBarSize={BAR_PX}
                  isAnimationActive={false}
                  className="ana-comparisons-bar"
                />
              ))}
              <Bar
                dataKey="open"
                stackId="tasks"
                fill="transparent"
                stroke={FAINT}
                strokeDasharray="3 3"
                maxBarSize={BAR_PX}
                isAnimationActive={false}
                className="ana-comparisons-bar"
              />
              <Marks slots={slots} promotions={promotions} names={names} />
            </BarChart>
          </ChartContainer>
        </div>
      </div>
      <ChartKey bars={bars} slots={slots} promotions={promotions} />
      <CountsTable slots={slots} onOpen={onOpen} />
    </>
  );
});

function Glyph({ children }: { children: ReactNode }) {
  return (
    <svg aria-hidden className="ana-glyph" viewBox="0 0 16 12" width="16" height="12">
      {children}
    </svg>
  );
}

function ChartKey({
  bars,
  slots,
  promotions,
}: {
  bars: readonly ComparisonBar[];
  slots: readonly Slot[];
  promotions: readonly Promotion[];
}): React.JSX.Element {
  const totals = outcomeTotals(bars);
  const flag = (fill: string, dash?: string) => (
    <Glyph>
      <line x1="2" x2="2" y1="1" y2="12" stroke={TEXT} strokeWidth="1.5" strokeDasharray={dash} />
      <path d="M2 1l7 4l-7 4z" fill={fill} stroke={TEXT} />
    </Glyph>
  );
  const marks: readonly { readonly shown: boolean; readonly label: string; readonly glyph: ReactNode }[] = [
    {
      shown: promotions.some((each) => each.despite === null && !each.toStarter),
      label: "Promotion",
      glyph: flag(TEXT),
    },
    {
      shown: promotions.some((each) => each.despite !== null),
      label: "Promotion despite the rule",
      glyph: flag("var(--ana-card)"),
    },
    {
      shown: promotions.some((each) => each.toStarter),
      label: "Back to the starter",
      glyph: flag(TEXT, "3 2"),
    },
    {
      shown: slots.some((slot) => slot.kind === "break"),
      label: "Setting changed",
      glyph: (
        <Glyph>
          <line x1="8" x2="8" y1="0" y2="12" stroke="var(--ana-faint)" strokeDasharray="1 3" />
        </Glyph>
      ),
    },
    {
      shown: bars.some((bar) => bar.kind === "control"),
      label: "Control, drawn quieter",
      glyph: <span aria-hidden className="ana-swatch is-quiet" />,
    },
    {
      shown: slots.some((slot) => slot.kind === "bar" && slot.bar.repeats !== null),
      label: "Repeat of an earlier comparison",
      glyph: (
        <Glyph>
          <path d="M2 10V4H14V10" fill="none" stroke={DIM} />
        </Glyph>
      ),
    },
    {
      shown: bars.some((bar) => bar.between.examiner.length > 0),
      label: "Examiner session",
      glyph: (
        <Glyph>
          <circle cx="8" cy="6" r="3" fill="none" stroke={DIM} strokeWidth="1.2" />
        </Glyph>
      ),
    },
    {
      shown: bars.some((bar) => bar.between.builder.length > 0),
      label: "Builder session",
      glyph: (
        <Glyph>
          <rect x="5" y="3" width="6" height="6" fill={DIM} />
        </Glyph>
      ),
    },
  ];
  return (
    <div className="ana-comparisons-key">
      <ul className="ana-legend-list" aria-label="Outcomes, tasks over every comparison">
        {OUTCOMES.map(({ outcome, label, color }) => (
          <li key={outcome}>
            <span aria-hidden className="ana-swatch" style={{ background: color }} />
            <span>{label}</span>
            <span className="ana-num" data-outcome={outcome}>
              {totals[outcome]}
            </span>
          </li>
        ))}
        {bars.some((bar) => bar.outcomes === null) ? (
          <li>
            <span aria-hidden className="ana-swatch is-open" />
            <span>No report yet</span>
          </li>
        ) : null}
      </ul>
      <ul className="ana-legend-list is-quiet" aria-label="Marks">
        {marks.flatMap(({ shown, label, glyph }) =>
          shown
            ? [
                <li key={label}>
                  {glyph}
                  <span>{label}</span>
                </li>,
              ]
            : [],
        )}
      </ul>
    </div>
  );
}

function CountsTable({
  slots,
  onOpen,
}: {
  slots: readonly Slot[];
  onOpen: (move: number) => void;
}): React.JSX.Element {
  return (
    <div className="ana-sr-only ana-shown-on-focus">
      <table className="ana-table">
        <caption>Scored tasks by outcome, one row per comparison, each opening in Timeline</caption>
        <thead>
          <tr>
            <th scope="col">Comparison</th>
            {OUTCOMES.map(({ outcome, label }) => (
              <th scope="col" key={outcome}>
                {label}
              </th>
            ))}
            <th scope="col">Outcome</th>
          </tr>
        </thead>
        <tbody>
          {slots.flatMap((slot) => {
            if (slot.kind === "break") return [];
            const { bar } = slot;
            const { outcomes } = bar;
            return [
              <tr key={slot.key} data-comparison={bar.id}>
                <th scope="row">
                  <button type="button" className="ana-row-select" onClick={() => onOpen(bar.move)}>
                    {bar.kind === "candidate" ? bar.id : `${bar.id}, ${bar.kind}`}
                  </button>
                </th>
                {outcomes === null ? (
                  <td colSpan={OUTCOMES.length}>{bar.cut ? "cut before a report" : "no report yet"}</td>
                ) : (
                  OUTCOMES.map(({ outcome }) => <td key={outcome}>{outcomes[outcome]}</td>)
                )}
                <td>{bar.reading === null ? "none" : outcomeLabel(bar.reading)}</td>
              </tr>,
            ];
          })}
        </tbody>
      </table>
    </div>
  );
}
