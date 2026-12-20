import { ExamSide } from "../components/exam-side.tsx";
import { Section } from "../components/layout.tsx";
import { Badge, Card, Disclosure, HashValue } from "../components/primitives.tsx";
import { RecordView } from "../components/record.tsx";
import { detailsOf, useTask, useTasks } from "../live.ts";
import type { CampaignReading, TaskDetail, TaskGrid } from "../models.ts";
import type { Navigation, PaneProps } from "../route.ts";
import { useLate } from "../waited.ts";
import { AnswerIssues, DetailHead, enter, Pending, useDrill } from "./drill.tsx";
import { time } from "./format.ts";
import { SolveTable } from "./solve-rows.tsx";
import { SolveView } from "./solve.tsx";
import { countsOf, drawWords, leftOutWords, outcomeOf, STATE_WORDS, TaskGridView } from "./tasks-grid.tsx";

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
