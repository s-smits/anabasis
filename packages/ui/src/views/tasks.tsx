import { Section } from "../components/layout.tsx";
import { Choose, Filters, Search } from "../components/picker.tsx";
import { Badge, Button, Card, Disclosure, HashValue, NoSignal } from "../components/primitives.tsx";
import { RecordView } from "../components/record.tsx";
import { choiceCounts, ExamSide } from "../components/table.tsx";
import { detailsOf, useTask, useTasks } from "../live.ts";
import {
  type CampaignReading,
  type LeftOut,
  type Outcome,
  type Share,
  shortHash,
  type TaskCell,
  type TaskDetail,
  type TaskDraw,
  type TaskGrid,
  type TaskLeftOut,
  type TaskRow,
} from "../models.ts";
import { type Navigation, type PaneProps, useKept } from "../route.ts";
import { useLate } from "../waited.ts";
import { AnswerIssues, DetailHead, enter, Pending, useDrill } from "./drill.tsx";
import { matchesTerms, OUTCOMES, time } from "./format.ts";
import { SolveTable } from "./solve-rows.tsx";
import { SolveView } from "./solve.tsx";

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
const drawWords = (draw: TaskDraw | null): string[] =>
  draw?.place === "awaitingReview" ? ["quarantined"] : [];
const taskNote = (row: TaskRow): string =>
  [STATE_WORDS.get(row.state) ?? row.state, ...drawWords(row.draw)].join(" · ");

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
  const choices = [
    {
      name: "Pool",
      every: "All pools",
      value: state,
      set: setState,
      of: (row: TaskRow) => row.state,
      words: STATE_WORDS,
    },
  ];
  const searched = grid.rows.filter((row) =>
    matchesTerms(`${row.id ?? ""} ${row.version} ${taskNote(row)}`, query),
  );
  const leaving = (skip: string | null) =>
    searched.filter((row) =>
      choices.every(({ name, value, of }) => name === skip || value.length === 0 || value.includes(of(row))),
    );
  const rows = leaving(null);
  const filtered = query.trim() !== "" || choices.some(({ value }) => value.length > 0);
  return (
    <>
      <Filters>
        <Search value={query} onChange={setQuery} placeholder="Search tasks by id or version" />
        {choices.map(({ name, every, value, set, of, words }) => {
          if (value.length === 0 && new Set(grid.rows.map(of)).size < 2) return null;
          const left = leaving(name);
          const counts = choiceCounts(left, of);
          return (
            <Choose
              key={name}
              label={name}
              chosen={value}
              onChange={set}
              values={STATES.filter((each) => value.includes(each) || counts.has(each))}
              every={{ label: every, detail: String(left.length) }}
              format={(each) => words.get(each) ?? each}
              detail={(each) => String(counts.get(each) ?? 0)}
            />
          );
        })}
        {filtered ? (
          <Button
            onClick={() => {
              setQuery("");
              for (const { set } of choices) set([]);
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
    return cell === null || cell === undefined ? [] : [{ column, cell }];
  });
  const words = drawWords(row.draw);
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
            {words
              .filter((word) => word !== "regression check")
              .map((word) => (
                <Badge key={word} tone="warn">
                  {word}
                </Badge>
              ))}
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
