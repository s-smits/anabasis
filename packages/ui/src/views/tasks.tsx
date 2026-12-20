import { Section } from "../components/layout.tsx";
import { detailsOf, useTask, useTasks } from "../live.ts";
import type { PaneProps } from "../route.ts";
import { enter, Pending, useDrill } from "./drill.tsx";
import { useLate } from "../waited.ts";
import { SolveView } from "./solve.tsx";
import { TaskDetailView } from "./tasks-detail.tsx";
import { TaskGridView } from "./tasks-grid.tsx";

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
