import { Badge, Card, Code, Section } from "../components/primitives.tsx";
import { RecordView } from "../components/record.tsx";
import {
  ExamSide,
  RulingWithheld,
  Table,
  type Column as TableColumn,
  withheldWords,
} from "../components/table.tsx";
import { Trace } from "../components/trace.tsx";
import { detailsOf, type Live, useSolve } from "../live.ts";
import {
  type CampaignReading,
  isRejection,
  shortHash,
  type SolveDetail,
  type SolveRow,
  type Tier,
  type Tone,
  type Withheld,
} from "../models.ts";
import type { Navigation, RouteChange } from "../route.ts";
import {
  AnswerIssues,
  DetailHead,
  EndingBadge,
  endingOf,
  harnessLabel,
  Pending,
  sideLabel,
} from "./drill.tsx";
import { money, seconds } from "./format.ts";
import type { Ruling } from "../../../../src/audit/auditor.ts";
import { plural } from "../../../../src/meta/text.ts";

interface Back {
  readonly back: RouteChange;
  readonly backLabel: string;
}

const BY = { referee: "Auditor", host: "host (non-reproducible failure)", label: "human review" } as const;

function Verdict({ detail }: { detail: SolveDetail }) {
  if (detail.verdict === undefined) {
    return <ExamSide what="the verdict, with the answer and the checks that refused it" />;
  }
  if (detail.verdict === null) return <p className="ana-faint">No verdict recorded</p>;
  const { kind, refusedBy, fault, answer } = detail.verdict;
  return (
    <div className="ana-stack">
      <dl className="ana-facts">
        <div>
          <dt>Verdict</dt>
          <dd>{kind}</dd>
        </div>
        <div>
          <dt>Refused by</dt>
          <dd>
            {refusedBy.length === 0 ? "no check" : refusedBy.map((check) => <Code key={check}>{check}</Code>)}
          </dd>
        </div>
        {fault === null ? null : (
          <div>
            <dt>Fault</dt>
            <dd>{fault}</dd>
          </div>
        )}
        <div>
          <dt>Answer</dt>
          <dd>
            <RecordView value={answer} defaultExpanded />
          </dd>
        </div>
      </dl>
    </div>
  );
}

function RulingPart({ detail }: { detail: SolveDetail }) {
  if (detail.ruling === undefined) {
    if (detail.withheld !== null) return <RulingWithheld why={detail.withheld} />;
    return <ExamSide what="the Referee's ruling and its reason" />;
  }
  if (detail.ruling === null) return <p className="ana-faint">No ruling recorded</p>;
  return (
    <div className="ana-stack">
      <p className="ana-ruling-line">
        <RulingBadge ruling={detail.ruling.ruling} />
        <span>by {BY[detail.ruling.by]}</span>
      </p>
      <p className="ana-prose">{detail.ruling.reason}</p>
    </div>
  );
}

function SolveDetailView({
  detail,
  reading,
  navigation,
  back,
  backLabel,
}: Back & { detail: SolveDetail; reading: CampaignReading; navigation: Navigation }) {
  const { solve } = detail;
  const task = solve.taskId ?? shortHash(solve.task, 8);
  const ruled =
    (detail.heldOut && isRejection(solve)) || (detail.ruling !== undefined && detail.ruling !== null);
  const facts = [
    ["Turns", solve.turns === null ? "open" : String(solve.turns)],
    ["Calls", String(solve.calls)],
    ["Time", seconds(solve.seconds)],
    ["Cost", money(solve.billed)],
    ["Solver", `${detail.model ?? "not recorded"}${detail.effort === null ? "" : ` at ${detail.effort}`}`],
    ["Host load", detail.load === null ? "not recorded" : detail.load.toFixed(1)],
  ] as const;
  return (
    <div className="ana-detail">
      <DetailHead
        navigation={navigation}
        back={back}
        backLabel={backLabel}
        title={`${task} · ${sideLabel(solve.side)}`}
        kind="Solve"
        badges={
          <>
            <Badge tone="neutral">{detail.heldOut ? "held-out task" : "practice task"}</Badge>
            <EndingBadge ending={solve.ending} />
          </>
        }
      >
        <button
          type="button"
          className="ana-evidence-link"
          onClick={() => navigation.push({ pane: "tasks", task: solve.task, solve: null })}
        >
          {task}
        </button>
        <span>
          harness {harnessLabel(reading, solve.harness)}
          {solve.comparison === null ? "" : ` · comparison ${solve.comparison}`} ·{" "}
          <span className="ana-num">{solve.id}</span>
        </span>
      </DetailHead>
      <AnswerIssues answer={detail} />
      <dl className="ana-facts ana-facts--row">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <div className={ruled ? "ana-detail-pair" : "ana-stack"}>
        <Card className="ana-detail-card">
          <h3>Verdict</h3>
          <Verdict detail={detail} />
        </Card>
        {ruled ? (
          <Card className="ana-detail-card">
            <h3>Ruling</h3>
            <RulingPart detail={detail} />
          </Card>
        ) : null}
      </div>
      <Section
        title={`Trace${detail.trace === undefined ? "" : ` · ${String(detail.trace.turns.length)} turns`}`}
      >
        {detail.trace === undefined ? (
          <ExamSide what="the trace of a held-out task's solve" />
        ) : (
          <Trace turns={detail.trace.turns} calls={detail.trace.calls} />
        )}
      </Section>
    </div>
  );
}

export function SolveAnswerView({
  live,
  late,
  reading,
  navigation,
  back,
  backLabel,
}: Back & {
  live: Live<SolveDetail>;
  late: boolean;
  reading: CampaignReading;
  navigation: Navigation;
}): React.JSX.Element {
  if (live.data === null || (!live.current && late)) {
    return <Pending live={live} what={`solve ${navigation.route.solve ?? ""}`} />;
  }
  return (
    <SolveDetailView
      detail={live.data}
      reading={reading}
      navigation={navigation}
      back={back}
      backLabel={backLabel}
    />
  );
}

export function SolveView({
  reading,
  navigation,
  back,
  backLabel,
}: Back & { reading: CampaignReading; navigation: Navigation }): React.JSX.Element {
  const live = useSolve(detailsOf(reading), navigation.route.solve);
  return (
    <SolveAnswerView
      live={live}
      late
      reading={reading}
      navigation={navigation}
      back={back}
      backLabel={backLabel}
    />
  );
}

type Column = "task" | "comparison" | "side" | "harness" | "ruling";

const RULINGS = {
  "solver-fail": { label: "solver fail", tone: "bad" },
  "check-defect": { label: "check bug", tone: "warn" },
  unclear: { label: "unclear", tone: "neutral" },
} as const satisfies Record<Ruling, { readonly label: string; readonly tone: Tone }>;

function RulingBadge({ ruling }: { ruling: Ruling }): React.JSX.Element {
  return <Badge tone={RULINGS[ruling].tone}>{RULINGS[ruling].label}</Badge>;
}

export function rulingLabel(ruling: Ruling): string {
  return RULINGS[ruling].label;
}

function RulingCell({ row, tier, withheld }: { row: SolveRow; tier: Tier; withheld: Withheld }) {
  if (!isRejection(row)) return null;
  if (row.ruling !== undefined) {
    return row.ruling === null ? (
      <span className="ana-faint">not ruled</span>
    ) : (
      <RulingBadge ruling={row.ruling} />
    );
  }
  if (withheld !== null) return <span className="ana-faint">withheld {withheldWords(withheld)}</span>;
  if (tier === "exam") return <span className="ana-faint">withheld in either tier</span>;
  return <span className="ana-faint">exam side</span>;
}

export function RulingsCell({
  rows,
  tier,
  withheld,
}: {
  rows: readonly SolveRow[];
  tier: Tier;
  withheld: Withheld;
}): React.JSX.Element {
  const rejected = rows.filter(isRejection);
  if (rejected.length === 0) return <span className="ana-faint">no rejection</span>;
  if (tier === "default" || withheld !== null) {
    const said = withheld === null ? "ruled on the exam side" : `withheld ${withheldWords(withheld)}`;
    return <span className="ana-faint">{`${plural(rejected.length, "rejection")}, ${said}`}</span>;
  }
  return (
    <span className="ana-solve-chips">
      {rejected.map((row) => (
        <RulingCell key={row.id} row={row} tier={tier} withheld={withheld} />
      ))}
    </span>
  );
}

export function SolveTable({
  rows,
  reading,
  tier,
  show,
  onOpen,
}: {
  rows: readonly SolveRow[];
  reading: CampaignReading;
  tier: Tier;
  show: readonly Column[];
  onOpen: (id: string) => void;
}): React.JSX.Element {
  const task = (row: SolveRow) => row.taskId ?? shortHash(row.task, 8);
  const comparison = (row: SolveRow) => row.comparison ?? "practice";
  const columns: readonly (TableColumn<SolveRow> & { readonly part?: Column })[] = [
    {
      id: "solve",
      head: "Solve",
      sort: (row) => row.id,
      cell: (row) => (
        <button type="button" className="ana-row-select" data-row={row.id} onClick={() => onOpen(row.id)}>
          {row.id}
        </button>
      ),
    },
    { id: "task", part: "task", head: "Task", className: "ana-mono", sort: task, cell: task },
    {
      id: "comparison",
      part: "comparison",
      head: "Comparison",
      className: "ana-mono",
      sort: comparison,
      choice: comparison,
      cell: comparison,
    },
    {
      id: "side",
      part: "side",
      head: "Side",
      sort: (row) => sideLabel(row.side),
      choice: (row) => sideLabel(row.side),
      cell: (row) => sideLabel(row.side),
    },
    {
      id: "harness",
      part: "harness",
      head: "Harness",
      className: "ana-mono",
      sort: (row) => harnessLabel(reading, row.harness),
      cell: (row) => harnessLabel(reading, row.harness),
    },
    {
      id: "ending",
      head: "Ending",
      sort: (row) => endingOf(row.ending).label,
      choice: (row) => endingOf(row.ending).label,
      cell: (row) => <EndingBadge ending={row.ending} />,
    },
    {
      id: "turns",
      head: "Turns",
      numeric: true,
      sort: (row) => row.turns,
      cell: (row) => row.turns ?? "open",
    },
    { id: "calls", head: "Calls", numeric: true, sort: (row) => row.calls, cell: (row) => row.calls },
    {
      id: "time",
      head: "Time",
      numeric: true,
      sort: (row) => row.seconds,
      cell: (row) => seconds(row.seconds),
    },
    { id: "cost", head: "Cost", numeric: true, sort: (row) => row.billed, cell: (row) => money(row.billed) },
    {
      id: "ruling",
      part: "ruling",
      head: "Ruling",
      cell: (row) => <RulingCell row={row} tier={tier} withheld={null} />,
    },
  ];
  return (
    <div className="ana-dense">
      <Table
        label="solves"
        rows={rows}
        columns={columns.filter(({ part }) => part === undefined || show.includes(part))}
        rowKey={(row) => row.id}
        search={(row) => `${row.id} ${task(row)} ${comparison(row)} ${harnessLabel(reading, row.harness)}`}
        placeholder="Search solves by id, task or harness"
      />
    </div>
  );
}
