import type { Ruling } from "../../../../src/audit/auditor.ts";
import { plural } from "../../../../src/meta/text.ts";
import { Choose, Filters, Search } from "../components/picker.tsx";
import {
  AnswerIssues,
  Badge,
  Button,
  Card,
  Code,
  DetailHead,
  Disclosure,
  EndingBadge,
  endingOf,
  enter,
  Facts,
  harnessLabel,
  HashValue,
  NoSignal,
  Pending,
  RecordView,
  Section,
  sideLabel,
  Trace,
  useDrill,
} from "../components/primitives.tsx";
import {
  choiceCounts,
  ExamSide,
  RulingWithheld,
  Table,
  type Column as TableColumn,
  withheldWords,
} from "../components/table.tsx";
import { detailsOf, type Live, useLate, useSolve, useTask, useTasks } from "../live.ts";
import {
  type CampaignReading,
  isRejection,
  type LeftOut,
  type Outcome,
  type Share,
  shortHash,
  type SolveDetail,
  type SolveRow,
  type TaskCell,
  type TaskDetail,
  type TaskGrid,
  type TaskLeftOut,
  type TaskRow,
  type Tier,
  type Tone,
  type Withheld,
} from "../models.ts";
import type { Navigation, PaneProps, RouteChange } from "../route.ts";
import { useKept } from "../route.ts";
import { matchesTerms, money, OUTCOMES, seconds, time } from "./campaign-data.ts";

const STATES = ["held", "released", "refused", "disputed"];
const STATE_WORDS = new Map<string, string>([
  ["held", "held-out"],
  ["released", "practice"],
  ["refused", "rejected"],
  ["disputed", "quarantined"],
]);
const UNSCORED_WORDS = new Map([
  ["released", "practice"],
  ["refused", "not in the exam"],
]);
const CELL_WORDS = {
  won: "won",
  lost: "lost",
  tiedEvery: "tied",
  tiedSome: "tied",
  tiedNone: "tied",
  aside: "needs review",
} as const satisfies Record<Outcome, string>;
const LEFT_OUT_WORDS = {
  disputed: "disputed",
  short: "short of solves",
  withdrawn: "withdrawn",
} as const satisfies Record<keyof LeftOut, string>;

const countsOf = (cell: TaskCell): string => {
  const share = ({ valid, solves }: Share) => `${String(valid)}/${String(solves)}`;
  return `${share(cell.old)} · ${share(cell.fresh)}`;
};
const leftOutWords = (cell: TaskLeftOut): string => `excluded, ${LEFT_OUT_WORDS[cell.leftOut]}`;
const outcomeOf = (outcome: Outcome): { readonly label: string; readonly color: string } =>
  OUTCOMES.find((each) => each.outcome === outcome) ?? { label: outcome, color: "var(--ana-faint)" };
const isQuarantined = (row: TaskRow): boolean => row.draw?.place === "awaitingReview";
const taskNote = (row: TaskRow): string => {
  const base = STATE_WORDS.get(row.state) ?? row.state;
  return isQuarantined(row) ? `${base} · quarantined` : base;
};

function Cell({ cell, state }: { cell: TaskCell | TaskLeftOut | null; state: TaskRow["state"] }) {
  if (cell === null) {
    const words = UNSCORED_WORDS.get(state);
    return (
      <td
        className={words === undefined ? "ana-grid-cell is-none is-undrawn" : "ana-grid-cell is-none"}
        data-outcome="none"
        title={words === undefined ? "not drawn in this comparison" : undefined}
      >
        <span className="ana-sr-only">{words ?? "not scored"}</span>
      </td>
    );
  }
  if ("leftOut" in cell) {
    return (
      <td className="ana-grid-cell is-left-out" data-outcome="left-out" data-left-out={cell.leftOut}>
        <span>excluded</span>
        <small>{LEFT_OUT_WORDS[cell.leftOut]}</small>
      </td>
    );
  }
  const { label, color } = outcomeOf(cell.outcome);
  const counts = countsOf(cell);
  return (
    <td
      className="ana-grid-cell"
      data-outcome={cell.outcome}
      data-counts={counts}
      title={`${label}: reference ${counts.replace(" · ", ", new ")} valid`}
      style={{ background: `color-mix(in srgb, ${color} 22%, transparent)` }}
    >
      <span>
        <span className="ana-swatch" style={{ background: color }} aria-hidden />
        {CELL_WORDS[cell.outcome]}
      </span>
      <small className="ana-num">{counts}</small>
    </td>
  );
}

function TaskGridView({
  grid,
  onOpen,
}: {
  grid: TaskGrid;
  onOpen: (version: string) => void;
}): React.JSX.Element {
  const [query, setQuery] = useKept("tasks.search", "");
  const [state, setState] = useKept<readonly string[]>("tasks.state", []);
  if (grid.rows.length === 0)
    return <NoSignal title="No task yet">No task version has been proposed in this campaign</NoSignal>;
  const searched = grid.rows.filter((row) =>
    matchesTerms(`${row.id ?? ""} ${row.version} ${taskNote(row)}`, query),
  );
  const rows = state.length === 0 ? searched : searched.filter((row) => state.includes(row.state));
  const filtered = query.trim() !== "" || state.length > 0;
  const counts = choiceCounts(searched, (row) => row.state);
  const showPools = state.length > 0 || new Set(grid.rows.map((row) => row.state)).size >= 2;
  return (
    <>
      <Filters>
        <Search value={query} onChange={setQuery} placeholder="Search tasks by id or version" />
        {showPools ? (
          <Choose
            label="Pool"
            chosen={state}
            onChange={setState}
            values={STATES.filter((each) => state.includes(each) || counts.has(each))}
            every={{ label: "All pools", detail: String(searched.length) }}
            format={(each) => STATE_WORDS.get(each) ?? each}
            detail={(each) => String(counts.get(each) ?? 0)}
          />
        ) : null}
        {filtered ? (
          <Button
            onClick={() => {
              setQuery("");
              setState([]);
            }}
          >
            Clear filters
          </Button>
        ) : null}
      </Filters>
      <ul className="ana-grid-legend" aria-label="Outcomes">
        {OUTCOMES.map(({ outcome, label: said, color }) => (
          <li key={outcome}>
            <span className="ana-swatch" style={{ background: color }} aria-hidden />
            {said}
          </li>
        ))}
        <li className="ana-faint">Counts: valid of solves, reference · new</li>
      </ul>
      {rows.length === 0 ? (
        <NoSignal title="No matching task">Change the search or clear the filters</NoSignal>
      ) : (
        <div className="ana-grid-wrap" role="region" aria-label="Tasks by comparison" tabIndex={0}>
          <table className="ana-grid">
            <thead>
              <tr>
                <th className="ana-grid-corner">Tasks ({rows.length})</th>
                {grid.columns.map((column) => (
                  <th
                    key={column.id}
                    className={`ana-grid-col is-${column.kind}`}
                    title={`${shortHash(column.fresh, 8)} against ${shortHash(column.old, 8)}`}
                  >
                    <span>{column.id}</span>
                    <small>
                      {column.kind === "candidate" ? "" : `${column.kind}, `}
                      {column.reading ?? (column.cut ? "cut" : "open")}
                    </small>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.version}>
                  <th scope="row" className="ana-grid-task">
                    <button
                      type="button"
                      className="ana-row-select"
                      data-row={row.version}
                      onClick={() => onOpen(row.version)}
                    >
                      {row.id ?? shortHash(row.version, 8)}
                    </button>
                    <small>{taskNote(row)}</small>
                  </th>
                  {row.cells.map((cell, at) => (
                    <Cell key={grid.columns[at]?.id ?? String(at)} cell={cell} state={row.state} />
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

const STATE_TONES = { held: "info", released: "neutral", refused: "bad", disputed: "warn" } as const;

function TaskDetailView({
  detail,
  grid,
  reading,
  navigation,
}: {
  detail: TaskDetail;
  grid: TaskGrid;
  reading: CampaignReading;
  navigation: Navigation;
}): React.JSX.Element {
  const { row } = detail;
  const cells = grid.rows.find((each) => each.version === row.version)?.cells ?? [];
  const results = grid.columns.flatMap((column, at) => {
    const cell = cells[at];
    return cell == null ? [] : [{ column, cell }];
  });
  const exam = detail.tier === "exam";
  return (
    <div className="ana-detail">
      <DetailHead
        navigation={navigation}
        back={{ task: null }}
        backLabel="Back to tasks"
        title={row.id ?? row.version.slice(0, 12)}
        kind="Task"
        badges={
          <>
            <Badge tone={STATE_TONES[row.state]}>{STATE_WORDS.get(row.state) ?? row.state}</Badge>
            {isQuarantined(row) ? <Badge tone="warn">quarantined</Badge> : null}
          </>
        }
      >
        <span>
          version <HashValue value={row.version} length={12} />
        </span>
        <span>proposed {time(row.proposedAt)}</span>
      </DetailHead>
      <AnswerIssues answer={detail} />
      <Section title={`In ${String(results.length)} of ${String(grid.columns.length)} comparisons`}>
        {results.length === 0 ? (
          <p className="ana-faint">No comparison has scored this task</p>
        ) : (
          <ul className="ana-task-results">
            {results.map(({ column, cell }) => {
              const shown =
                "leftOut" in cell
                  ? { label: leftOutWords(cell), color: null, counts: null }
                  : { ...outcomeOf(cell.outcome), counts: countsOf(cell) };
              return (
                <li key={column.id} title={shown.label}>
                  <button
                    type="button"
                    className="ana-row-select"
                    onClick={() =>
                      navigation.push({ pane: "moves", move: column.move, task: null, solve: null })
                    }
                  >
                    {column.id}
                  </button>
                  <span className="ana-outcome">
                    {shown.color === null ? null : (
                      <span className="ana-swatch" style={{ background: shown.color }} aria-hidden />
                    )}
                    {shown.label}
                  </span>
                  {shown.counts === null ? null : <small className="ana-num">{shown.counts}</small>}
                </li>
              );
            })}
          </ul>
        )}
      </Section>
      <Section title="Task">
        {detail.input === undefined ? (
          <ExamSide what="a held-out task's text" />
        ) : (
          <Card>
            <RecordView key={row.version} value={detail.input} defaultExpanded />
          </Card>
        )}
        {exam ? (
          <Disclosure title="Family and hidden values">
            <dl className="ana-facts">
              <div>
                <dt>Family</dt>
                <dd>{detail.family ?? "not recorded"}</dd>
              </div>
            </dl>
            <RecordView value={detail.hidden ?? null} defaultExpanded />
          </Disclosure>
        ) : null}
      </Section>
      <Section title={`Solves (${String(detail.solves.length)})`}>
        {detail.solves.length === 0 ? (
          <p className="ana-faint">No solves recorded for this task</p>
        ) : (
          <SolveTable
            rows={detail.solves}
            reading={reading}
            tier={detail.tier}
            show={["comparison", "side", "harness", "ruling"]}
            onOpen={(id) => enter(navigation, { solve: id })}
          />
        )}
      </Section>
    </div>
  );
}

export function TasksPane({ reading, navigation }: PaneProps): React.JSX.Element {
  const { task, solve } = navigation.route;
  const grid = useTasks(detailsOf(reading));
  const detail = useTask(detailsOf(reading), task);
  const shown = task !== null && (detail.current || detail.error !== null) ? task : null;
  const late = useLate(task === null ? null : detail);
  const outer = useDrill(shown ?? (solve === null ? null : `solve:${solve}`));
  const inner = useDrill(solve);
  if (grid.data === null || !grid.current) {
    return (
      <Section title="Tasks">
        <Pending live={grid} what="the tasks" />
      </Section>
    );
  }
  return (
    <Section title="Tasks">
      <div
        ref={outer.list}
        hidden={shown !== null || solve !== null}
        className={late ? "is-reading" : undefined}
        aria-busy={late}
      >
        <p role="status" className="ana-sr-only">
          {late ? "Reading the task." : ""}
        </p>
        <TaskGridView grid={grid.data} onOpen={(version) => enter(navigation, { task: version })} />
      </div>
      {shown === null ? null : (
        <div
          ref={outer.detail}
          className="ana-drill"
          tabIndex={-1}
          aria-label="Selected task"
          hidden={solve !== null}
        >
          <div ref={inner.list}>
            {detail.data === null || !detail.current ? (
              <Pending live={detail} what="the task" />
            ) : (
              <TaskDetailView
                detail={detail.data}
                grid={grid.data}
                reading={reading}
                navigation={navigation}
              />
            )}
          </div>
        </div>
      )}
      {solve === null ? null : (
        <div ref={inner.detail} className="ana-drill" tabIndex={-1} aria-label={`Solve ${solve}`}>
          <SolveView
            reading={reading}
            navigation={navigation}
            back={{ solve: null }}
            backLabel={task === null ? "Back to tasks" : "Back to the task"}
          />
        </div>
      )}
      {outer.marker}
      {inner.marker}
    </Section>
  );
}

interface Back {
  readonly back: RouteChange;
  readonly backLabel: string;
}

const BY = { referee: "Auditor", host: "host (non-reproducible failure)", label: "human review" } as const;
const RULINGS = {
  "solver-fail": { label: "solver fail", tone: "bad" },
  "check-defect": { label: "check bug", tone: "warn" },
  unclear: { label: "unclear", tone: "neutral" },
} as const satisfies Record<Ruling, { readonly label: string; readonly tone: Tone }>;

type SolveColumn = "task" | "comparison" | "side" | "harness" | "ruling";

function RulingBadge({ ruling }: { ruling: Ruling }): React.JSX.Element {
  return <Badge tone={RULINGS[ruling].tone}>{RULINGS[ruling].label}</Badge>;
}

export const rulingLabel = (ruling: Ruling): string => RULINGS[ruling].label;

function Verdict({ detail }: { detail: SolveDetail }) {
  if (detail.verdict === undefined) {
    return <ExamSide what="the verdict, with the answer and the checks that refused it" />;
  }
  if (detail.verdict === null) return <p className="ana-faint">No verdict recorded</p>;
  const { kind, refusedBy, fault, answer } = detail.verdict;
  return (
    <div className="ana-stack">
      <Facts
        items={[
          ["Verdict", kind],
          [
            "Refused by",
            refusedBy.length === 0 ? "no check" : refusedBy.map((check) => <Code key={check}>{check}</Code>),
          ],
          ...(fault === null ? [] : ([["Fault", fault]] as const)),
          ["Answer", <RecordView key="a" value={answer} defaultExpanded />],
        ]}
      />
    </div>
  );
}

function RulingPart({ detail }: { detail: SolveDetail }) {
  if (detail.ruling === undefined) {
    return detail.withheld !== null ? (
      <RulingWithheld why={detail.withheld} />
    ) : (
      <ExamSide what="the Referee's ruling and its reason" />
    );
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
  const ruled = (detail.heldOut && isRejection(solve)) || detail.ruling != null;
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
      <Facts
        row
        items={[
          ["Turns", solve.turns === null ? "open" : String(solve.turns)],
          ["Calls", String(solve.calls)],
          ["Time", seconds(solve.seconds)],
          ["Cost", money(solve.billed)],
          [
            "Solver",
            `${detail.model ?? "not recorded"}${detail.effort === null ? "" : ` at ${detail.effort}`}`,
          ],
          ["Host load", detail.load === null ? "not recorded" : detail.load.toFixed(1)],
        ]}
      />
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

function SolveView({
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
  return <span className="ana-faint">{tier === "exam" ? "withheld in either tier" : "exam side"}</span>;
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
  show: readonly SolveColumn[];
  onOpen: (id: string) => void;
}): React.JSX.Element {
  const task = (row: SolveRow) => row.taskId ?? shortHash(row.task, 8);
  const comparison = (row: SolveRow) => row.comparison ?? "practice";
  const columns: readonly (TableColumn<SolveRow> & { readonly part?: SolveColumn })[] = [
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
