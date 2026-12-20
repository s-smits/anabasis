import { type ReactNode, useState } from "react";
import { plural, tallyText } from "../../../../src/meta/text.ts";
import {
  AnswerIssues,
  Badge,
  Button,
  Card,
  DetailHead,
  Disclosure,
  endingOf,
  enter,
  Facts,
  harnessLabel,
  HashValue,
  NoSignal,
  Pending,
  Section,
  Trace,
  useDrill,
} from "../components/primitives.tsx";
import { type Column, ExamSide, Table } from "../components/table.tsx";
import { detailsOf, type Live, useMove, useSolve, useWaited } from "../live.ts";
import {
  type CampaignReading,
  type ComparisonBar,
  type ComparisonDetail,
  type Move,
  type MoveDetail,
  type Outcome,
  type Promotion,
  type ScoredTask,
  type Sensitivity,
  type SessionDetail,
  shortHash,
  type SolveRow,
  type Tone,
} from "../models.ts";
import { type Navigation, type PaneProps, useKept } from "../route.ts";
import {
  carriedText,
  duration,
  leftOutText,
  money,
  moveTitle,
  outcomeLabel,
  OUTCOMES,
  percent,
  pText,
  time,
} from "./campaign-data.ts";
import { HarnessFiles } from "./inspector.tsx";
import { rulingLabel, RulingsCell, SolveAnswerView, SolveTable } from "./tasks.tsx";

type Level = 0 | 1 | 2;
type FactRow = readonly [string, ReactNode];

const WIDE = "Scheduler trigger";
const RULING_KINDS = ["solver-fail", "check-defect", "unclear"] as const;
const KINDS: Readonly<Record<Move["step"], string>> = {
  examiner: "Examiner session",
  builder: "Builder session",
  comparison: "Comparison",
};
const FILTER_LABELS: Readonly<Record<string, string>> = {
  examiner: "Examiner sessions",
  builder: "Builder sessions",
  comparison: "Comparisons",
};
const ROW_WORD: Readonly<Record<string, string>> = {
  stop: "operator stopped campaign",
  exam: "exam failed validation",
  bound: "budget or patience limit reached",
  tasks: "initial tasks needed",
  unfinished: "comparison in progress",
  step: "ready to promote",
  "no-room": "no scoring headroom left",
  short: "not enough eval tasks to compare",
  unread: "new tasks ready for comparison",
  build: "headroom available",
  practice: "practice tasks due",
  unshown: "last session had nothing new to work on",
  asked: "Builder requested",
  led: "Builder leads",
};
const READING_TONES: Readonly<Record<string, Tone>> = {
  step: "info",
  "no-step": "neutral",
  "not-scored": "warn",
  "check-defects": "bad",
  "no-change": "neutral",
};
const BROKE: ReadonlySet<string> = new Set(["crashed", "killed"]);

function standingOf(move: Move): { readonly label: string; readonly tone: Tone; readonly detail: string } {
  if (move.step === "comparison") {
    const detail = `${String(move.solved)} of ${plural(move.begun, "solve")} ended`;
    if (move.reading !== null) {
      return { label: outcomeLabel(move.reading), tone: READING_TONES[move.reading] ?? "neutral", detail };
    }
    return move.cut ? { label: "cut", tone: "warn", detail } : { label: "open", tone: "info", detail };
  }
  const turns = plural(move.turns, "turn");
  if (move.ended !== null) {
    return { label: move.ended, tone: BROKE.has(move.ended) ? "warn" : "neutral", detail: turns };
  }
  return move.cut
    ? { label: "cut", tone: "warn", detail: turns }
    : { label: "open", tone: "info", detail: `${turns} so far` };
}

function handedOver(move: Move, reading: CampaignReading): string {
  if (move.step === "examiner") {
    return `${String(move.proposed)} proposed · ${String(move.held)} added to eval pool · ${String(move.refused)} refused`;
  }
  if (move.step === "builder") {
    const from = `from ${harnessLabel(reading, move.parent)}`;
    if (move.ended === null) return `${from} · ${plural(move.practiceSolves, "practice solve")} so far`;
    const left = move.changed ? `produced ${harnessLabel(reading, move.harness)}` : "no harness changes";
    return `${from}, ${left} · ${plural(move.practiceSolves, "practice solve")}, ${String(move.fails)} failed`;
  }
  const stepped = reading.comparisons.find((each) => each.id === move.id)?.tally ?? move.tally;
  const tally = stepped === null ? "no tasks scored" : tallyText(stepped);
  const aside = move.aside > 0 ? ` · ${String(move.aside)} needs review` : "";
  return `${harnessLabel(reading, move.fresh)} against ${harnessLabel(reading, move.old)} · ${plural(move.tasks, "task")} × ${String(move.solves)} · ${tally}${aside}`;
}

function kindOf(move: Move, reading: CampaignReading): string {
  if (move.step !== "comparison") return KINDS[move.step];
  const bar = reading.comparisons.find((each) => each.id === move.id);
  return bar === undefined || bar.kind === "candidate"
    ? KINDS.comparison
    : `${KINDS.comparison}, ${bar.kind}`;
}

function PromotionRow({ promotion, reading }: { promotion: Promotion; reading: CampaignReading }) {
  const rests = promotion.rests.map((each) => each.comparison).join(", ");
  const said = promotion.toStarter
    ? "Reverted reference to Starter Pack"
    : `Promoted ${harnessLabel(reading, promotion.harness)} to reference`;
  return (
    <tr className="ana-move-divider">
      <td colSpan={6}>
        <span>{said}</span> {rests === "" ? null : <span>on {rests}</span>}{" "}
        {promotion.despite === null ? null : (
          <Badge tone="warn" title={promotion.despite}>
            despite the rule
          </Badge>
        )}{" "}
        <time>{time(promotion.at)}</time>
      </td>
    </tr>
  );
}

function MovesList({
  reading,
  onOpen,
}: {
  reading: CampaignReading;
  onOpen: (index: number) => void;
}): React.JSX.Element {
  const { moves, promotions } = reading;
  if (moves.length === 0) {
    return <NoSignal title="No timeline entries yet">No sessions or comparisons recorded yet</NoSignal>;
  }
  const columns: readonly Column<Move>[] = [
    {
      id: "move",
      head: "Entry",
      sort: (move) => move.index,
      choice: (move) => move.step,
      chooser: "Kind",
      words: (step) => FILTER_LABELS[step] ?? step,
      cell: (move) => (
        <>
          <button
            type="button"
            className="ana-row-select"
            data-row={move.index}
            onClick={() => onOpen(move.index)}
          >
            {moveTitle(move.id, move.step)}
          </button>
          <small
            className="ana-cell-note"
            title={move.named === null ? undefined : `${move.named.code}: ${move.named.why}`}
          >
            {move.id} · {kindOf(move, reading)}
            {move.named === null ? "" : ` · ${ROW_WORD[move.named.code] ?? `row ${move.named.code}`}`}
          </small>
        </>
      ),
    },
    {
      id: "stands",
      head: "Outcome",
      sort: (move) => standingOf(move).label,
      choice: (move) => standingOf(move).label,
      chooser: "Outcome",
      cell: (move) => {
        const s = standingOf(move);
        return (
          <>
            <Badge tone={s.tone}>{s.label}</Badge>
            <small className="ana-cell-note">{s.detail}</small>
          </>
        );
      },
    },
    {
      id: "handed",
      head: "Summary",
      className: "ana-move-handover",
      cell: (move) => handedOver(move, reading),
    },
    {
      id: "cost",
      head: "Cost",
      numeric: true,
      sort: (move) => move.billed,
      cell: (move) => money(move.billed),
    },
    {
      id: "ran",
      head: "Duration",
      numeric: true,
      sort: (move) => (move.endedAt === null ? null : Date.parse(move.endedAt) - Date.parse(move.startedAt)),
      cell: (move) => duration(move.startedAt, move.endedAt),
    },
    {
      id: "started",
      head: "Started",
      numeric: true,
      sort: (move) => move.index,
      cell: (move) => time(move.startedAt),
    },
  ];
  const promotionsBetween = (from: number, to: number) =>
    promotions
      .filter((p) => p.index > from && p.index < to)
      .map((p) => <PromotionRow key={`p${String(p.index)}`} promotion={p} reading={reading} />);
  return (
    <div className="ana-dense">
      <Table
        label="timeline entries"
        rows={moves}
        columns={columns}
        rowKey={(move) => String(move.index)}
        search={(move) =>
          `${moveTitle(move.id, move.step)} ${move.id} ${kindOf(move, reading)} ${handedOver(move, reading)}`
        }
        placeholder="Search timeline by id, kind, or harness"
        between={(move, previous) => promotionsBetween(previous?.index ?? -1, move.index)}
        after={promotionsBetween(moves.at(-1)?.index ?? -1, Infinity)}
      />
    </div>
  );
}

function rulingsText({ rulings }: Pick<ComparisonBar, "rulings">): string {
  if (rulings.withheld) {
    return `${plural(rulings.ruled, "rejection")} ruled; the kinds stay hidden while any ruling is withheld`;
  }
  return RULING_KINDS.map((kind) => `${String(rulings.kinds[kind])} ${rulingLabel(kind)}`).join(" · ");
}

function SolveChips({ rows, onOpen }: { rows: readonly SolveRow[]; onOpen: (id: string) => void }) {
  if (rows.length === 0) return <span className="ana-faint">no solve</span>;
  const labels = new Set(rows.map((row) => endingOf(row.ending).label));
  const alike = labels.size === 1 ? endingOf(rows[0]?.ending ?? null) : null;
  const billed = rows.some((row) => row.billed === null)
    ? null
    : rows.reduce((sum, row) => sum + (row.billed ?? 0), 0);
  return (
    <span className="ana-solve-chips">
      {alike === null ? null : (
        <span className={`ana-solve-count ana-solve-count--${alike.tone}`}>
          {`${String(rows.length)} ${alike.label}`}
        </span>
      )}
      {rows.map((row, at) => {
        const { label, tone } = endingOf(row.ending);
        return (
          <button
            key={row.id}
            type="button"
            className={`ana-solve-chip ana-solve-chip--${tone}`}
            data-row={row.id}
            aria-label={`${label}, solve ${row.id}`}
            title={`Open solve ${row.id}`}
            onClick={() => onOpen(row.id)}
          >
            {alike === null ? label : String(at + 1)}
          </button>
        );
      })}
      <span className="ana-faint ana-num">{money(billed)}</span>
    </span>
  );
}

function OutcomeSplit({
  detail,
  chosen,
  onChoose,
}: {
  detail: ComparisonDetail;
  chosen: Outcome | null;
  onChoose: (outcome: Outcome | null) => void;
}) {
  const { bar } = detail;
  if (bar.outcomes === null) {
    return (
      <p className="ana-faint">
        No report yet: {String(bar.solved)} of {plural(bar.begun, "solve")} ended.
      </p>
    );
  }
  const counts = bar.outcomes;
  const total = OUTCOMES.reduce((sum, { outcome }) => sum + counts[outcome], 0);
  const left = leftOutText(bar);
  return (
    <div className="ana-split">
      <div
        className="ana-split-bar"
        role="img"
        aria-label={OUTCOMES.map(({ outcome, label }) => `${label} ${String(counts[outcome])}`).join(", ")}
      >
        {OUTCOMES.flatMap(({ outcome, color }) =>
          counts[outcome] === 0
            ? []
            : [
                <span
                  key={outcome}
                  style={{ flexGrow: counts[outcome], background: color }}
                  className={chosen === null || chosen === outcome ? "" : "is-quiet"}
                >
                  {counts[outcome]}
                </span>,
              ],
        )}
      </div>
      <ul className="ana-split-legend">
        {OUTCOMES.map(({ outcome, label, color }) => (
          <li key={outcome}>
            <button
              type="button"
              aria-pressed={chosen === outcome}
              disabled={counts[outcome] === 0}
              onClick={() => onChoose(chosen === outcome ? null : outcome)}
            >
              <span className="ana-swatch" style={{ background: color }} aria-hidden />
              <span>{label}</span>
              <strong className="ana-num">{counts[outcome]}</strong>
            </button>
          </li>
        ))}
      </ul>
      <p className="ana-faint">
        {plural(total, "task")} scored of {String(bar.tasks)} the comparison fixed
        {left === "" ? "" : `; ${left}`}.
      </p>
    </div>
  );
}

function Readings({ detail, reading }: { detail: ComparisonDetail; reading: CampaignReading }) {
  const { bar, terms } = detail;
  const share = (side: "old" | "fresh") =>
    bar.valid === null
      ? "no report"
      : `${String(bar.valid[side].valid)} of ${plural(bar.valid[side].solves, "solve")}`;
  const facts: FactRow[] = [
    ["Tally", bar.tally === null ? "none" : tallyText(bar.tally)],
    [
      bar.test === "sign" ? "Sign test" : "Wilcoxon test",
      bar.p === null ? "not run" : `${pText(bar.p)} at alpha = ${String(bar.level)}`,
    ],
    ...(bar.carried === null
      ? []
      : ([
          ["Won on", carriedText(bar.carried.won)],
          ["Lost on", carriedText(bar.carried.lost)],
        ] as const)),
    ["Valid (reference)", share("old")],
    ["Valid (candidate)", share("fresh")],
    ...(bar.sets === null
      ? []
      : ([
          ["Active eval tasks", `${tallyText(bar.sets.frontier.tally)} · ${pText(bar.sets.frontier.p)}`],
          [
            "Older regression tasks",
            bar.sets.retained === "unmeasured"
              ? "unmeasured (no older regression tasks were scored)"
              : tallyText(bar.sets.retained),
          ],
        ] as const)),
    ["Rulings", rulingsText(bar)],
    ...(bar.noise === null
      ? []
      : ([
          [
            "Reference A/A control",
            `${tallyText(bar.noise.tally)} · ${pText(bar.noise.p)}${bar.noise.judging === "omitted" ? " (code-only; judge omitted)" : ""}`,
          ],
        ] as const)),
  ];
  const termFacts: FactRow[] = [
    ["Rollouts per arm", String(terms.solves)],
    ["Dollar cap", money(terms.cap)],
    ["Model turns", terms.modelTurns === null ? "unlimited" : String(terms.modelTurns)],
    ["Objective", terms.objective === null ? "none" : `${terms.objective.direction} is better`],
    ["Starter Pack", harnessLabel(reading, terms.starter)],
    ["Host load", bar.load === null ? "not recorded" : bar.load.toFixed(1)],
    ["Scheduler trigger", bar.named === null ? "not recorded" : `${bar.named.code} · ${bar.named.why}`],
    ["Prediction", terms.prediction ?? "none"],
  ];
  return (
    <>
      <Facts items={facts} />
      <Disclosure title="Pre-registered comparison terms">
        <Facts items={termFacts} />
      </Disclosure>
    </>
  );
}

function sensitivityFacts(seen: Sensitivity): FactRow[] {
  const { frontier, informative, overlap, billed, noise, families } = seen;
  const rows: FactRow[] = [];
  if (frontier !== null) {
    rows.push(
      ["Untied in the test", plural(frontier.untied, "task")],
      [
        "80% power detectable win rate",
        frontier.detectable === null
          ? "none: too few untied tasks"
          : `candidate wins ${percent(frontier.detectable)} of untied tasks`,
      ],
      ["False-promotion rate per attempt", percent(frontier.falseRate)],
    );
    if (families !== null && frontier.untied > 0) {
      rows.push([
        "Families",
        `the largest of ${plural(families.count, "family", "families")} holds ${String(families.largest)} of them`,
      ]);
    }
  }
  if (informative !== null) {
    rows.push([
      "Tasks with room to improve",
      `${String(informative.old)} reference, ${String(informative.fresh)} candidate`,
    ]);
  }
  rows.push(
    ["Tied with no valid answer", plural(seen.unsolved, "task")],
    ["Flagged as malformed", plural(seen.flagged, "task")],
  );
  if (seen.points !== null) {
    rows.push([
      "Net points (candidate)",
      `validity ${String(seen.points.validity)}, objective ${String(seen.points.objective)}`,
    ]);
  }
  if (overlap !== null)
    rows.push([`Shared with ${overlap.with}`, `${plural(overlap.tasks, "task")} both scored`]);
  if (billed !== null) {
    rows.push(["Mean cost per solve", `${money(billed.old)} reference, ${money(billed.fresh)} candidate`]);
  }
  if (noise !== null) {
    rows.push(
      ["Reference replicate flip rate", percent(noise.flips)],
      [
        "A/A 80% detectable win rate",
        noise.detectable === null
          ? "none: too few untied tasks"
          : `one half wins ${percent(noise.detectable)}`,
      ],
    );
  }
  return rows;
}

function scoredColumns(detail: ComparisonDetail, navigation: Navigation): readonly Column<ScoredTask>[] {
  const openSolve = (id: string) => enter(navigation, { solve: id });
  const outcomeOf = (task: ScoredTask) => OUTCOMES.find((each) => each.outcome === task.outcome);
  const solves = (task: ScoredTask) => [...task.old, ...task.fresh];
  return [
    {
      id: "task",
      head: "Task",
      sort: (task) => task.taskId ?? task.task,
      cell: (task) => (
        <button
          type="button"
          className="ana-row-select"
          title="Open the task"
          onClick={() => navigation.push({ pane: "tasks", task: task.task, solve: null })}
        >
          {task.taskId ?? shortHash(task.task, 8)}
        </button>
      ),
    },
    {
      id: "outcome",
      head: "Outcome",
      sort: (task) => outcomeOf(task)?.label ?? null,
      choice: (task) => outcomeOf(task)?.label ?? "no report yet",
      cell: (task) => {
        const outcome = outcomeOf(task);
        return outcome === undefined ? (
          <span className="ana-faint">no report yet</span>
        ) : (
          <span className="ana-outcome">
            <span className="ana-swatch" style={{ background: outcome.color }} aria-hidden />
            {outcome.label}
          </span>
        );
      },
    },
    {
      id: "carried",
      head: "Decided by",
      sort: (task) => task.carried,
      choice: (task) => task.carried ?? "none",
      chooser: "Measure",
      cell: (task) => task.carried ?? <span className="ana-faint">none</span>,
    },
    {
      id: "old",
      head: "Reference solves",
      sort: (task) => task.old.filter(({ ending }) => ending?.outcome === "pass").length,
      cell: (task) => <SolveChips rows={task.old} onOpen={openSolve} />,
    },
    {
      id: "fresh",
      head: "Candidate solves",
      sort: (task) => task.fresh.filter(({ ending }) => ending?.outcome === "pass").length,
      cell: (task) => <SolveChips rows={task.fresh} onOpen={openSolve} />,
    },
    {
      id: "rulings",
      head: "Rulings",
      className: "ana-rulings-cell",
      cell: (task) => <RulingsCell rows={solves(task)} tier={detail.tier} withheld={task.withheld} />,
    },
  ];
}

function ComparisonDetailView({
  detail,
  reading,
  navigation,
}: {
  detail: ComparisonDetail;
  reading: CampaignReading;
  navigation: Navigation;
}) {
  const [chosen, setChosen] = useKept<Outcome | null>("comparison.outcome", null);
  const { move, terms } = detail;
  const standing = standingOf(move);
  const tasks = detail.tasks.filter((task) => chosen === null || task.outcome === chosen);
  const named = detail.bar.outcomes === null ? "Tasks fixed" : "Scored tasks";
  return (
    <div className="ana-detail">
      <DetailHead
        navigation={navigation}
        back={{ move: null }}
        backLabel="Back to timeline"
        title={moveTitle(move.id, move.step)}
        kind={`${kindOf(move, reading)} · ${move.id}`}
        badges={<Badge tone={standing.tone}>{standing.label}</Badge>}
      >
        {harnessLabel(reading, terms.fresh)} against reference {harnessLabel(reading, terms.old)}
        {terms.setting === null ? null : (
          <>
            {" · setting "}
            <HashValue value={terms.setting} length={8} />
          </>
        )}{" "}
        · started {time(move.startedAt)} · ran {duration(move.startedAt, move.endedAt)} · {money(move.billed)}
      </DetailHead>
      <AnswerIssues answer={detail} />
      <div className="ana-detail-pair">
        <Card className="ana-detail-card">
          <h3>Outcome split</h3>
          <OutcomeSplit detail={detail} chosen={chosen} onChoose={setChosen} />
        </Card>
        <Card className="ana-detail-card">
          <h3>Outcome</h3>
          <Readings detail={detail} reading={reading} />
        </Card>
      </div>
      {detail.sensitivity === null ? null : (
        <Card className="ana-detail-card">
          <h3>Statistical power</h3>
          <Facts items={sensitivityFacts(detail.sensitivity)} />
        </Card>
      )}
      <Section
        title={`${named} (${String(tasks.length)}${chosen === null ? "" : ` of ${String(detail.tasks.length)}`})`}
        aside={chosen === null ? null : <Button onClick={() => setChosen(null)}>Show every task</Button>}
      >
        <div className="ana-dense">
          <Table
            label="tasks"
            rows={tasks}
            columns={scoredColumns(detail, navigation)}
            rowKey={(task) => task.task}
            search={(task) => `${task.taskId ?? ""} ${task.task}`}
            placeholder="Search tasks by id or version"
          />
        </div>
      </Section>
    </div>
  );
}

function factsOf(detail: SessionDetail, reading: CampaignReading): (readonly [string, ReactNode])[] {
  const { move } = detail;
  const common = [
    ["Turns", String(move.turns)],
    ["Last activity", time(move.last)],
    [WIDE, move.named === null ? "not recorded" : `${move.named.code} · ${move.named.why}`],
  ] as const;
  if (move.step === "examiner") {
    return [
      ["Proposed", String(move.proposed)],
      ["Held out", String(move.held)],
      ["Refused", String(move.refused)],
      ...common,
    ];
  }
  const harness = (digest: string | null) =>
    digest !== null && digest in reading.names ? (
      harnessLabel(reading, digest)
    ) : (
      <HashValue value={digest} length={8} />
    );
  const left = move.changed ? harness(move.harness) : "unchanged";
  return [
    ["Parent", harness(move.parent)],
    ["Output", move.ended === null ? "none yet" : left],
    ["Practice solves", String(move.practiceSolves)],
    ["Failed", String(move.fails)],
    ...common,
  ];
}

function SessionDetailView({
  detail,
  reading,
  navigation,
}: {
  detail: SessionDetail;
  reading: CampaignReading;
  navigation: Navigation;
}) {
  const { move } = detail;
  const standing = standingOf(move);
  const kind = move.step === "builder" ? "Builder session" : "Examiner session";
  const left = move.step === "builder" && move.changed ? move.harness : null;
  const parent = move.step === "builder" ? move.parent : null;
  return (
    <div className="ana-detail">
      <DetailHead
        navigation={navigation}
        back={{ move: null }}
        backLabel="Back to timeline"
        title={moveTitle(move.id, move.step)}
        kind={`${kind} · ${move.id}`}
        badges={<Badge tone={standing.tone}>{standing.label}</Badge>}
      >
        started {time(move.startedAt)} · ran {duration(move.startedAt, move.endedAt)} · {money(move.billed)}
      </DetailHead>
      <AnswerIssues answer={detail} />
      <Facts items={factsOf(detail, reading)} row wide={WIDE} />
      {left === null ? null : (
        <Section
          title="Produced harness"
          aside={
            parent === null ? null : (
              <Button
                onClick={() => navigation.push({ harness: left, diff: parent, file: null, event: null })}
              >
                Compare with {harnessLabel(reading, parent)}
              </Button>
            )
          }
        >
          <Card>
            <HarnessFiles
              of={detailsOf(reading)}
              digest={left}
              current={navigation.route.file}
              navigation={navigation}
            />
          </Card>
        </Section>
      )}
      {move.step === "builder" ? (
        <Section title={`Practice solves (${String(detail.solves.length)})`}>
          {detail.solves.length === 0 ? (
            <p className="ana-faint">No practice solves recorded</p>
          ) : (
            <SolveTable
              rows={detail.solves}
              reading={reading}
              tier={detail.tier}
              show={["task"]}
              onOpen={(id) => enter(navigation, { solve: id })}
            />
          )}
        </Section>
      ) : null}
      <Section
        title={
          detail.turns === undefined
            ? "Turns and calls"
            : `Turns and calls · ${String(detail.turns.length)} turns`
        }
      >
        {detail.turns === undefined ? (
          <ExamSide what="an Examiner session's turns and calls" />
        ) : (
          <Trace turns={detail.turns} calls={detail.calls ?? []} />
        )}
      </Section>
    </div>
  );
}

function levelOf(move: number | null, solve: string | null): Level {
  if (solve !== null) return 2;
  return move === null ? 0 : 1;
}

function MoveView({
  live,
  late,
  reading,
  navigation,
}: {
  live: Live<MoveDetail>;
  late: boolean;
  reading: CampaignReading;
  navigation: Navigation;
}) {
  if (live.data === null || (!live.current && late)) {
    const entry = reading.moves.find((move) => move.index === navigation.route.move);
    const label = entry === undefined ? "timeline entry" : moveTitle(entry.id, entry.step);
    return <Pending live={live} what={label} />;
  }
  if (live.data.kind === "session") {
    return <SessionDetailView detail={live.data} reading={reading} navigation={navigation} />;
  }
  return <ComparisonDetailView detail={live.data} reading={reading} navigation={navigation} />;
}

export function MovesPane({ reading, navigation }: PaneProps): React.JSX.Element {
  const { move, solve } = navigation.route;
  const of = detailsOf(reading);
  const moveLive = useMove(of, move);
  const solveLive = useSolve(of, solve);
  const asked = levelOf(move, solve);
  const arrived = asked === 0 || (asked === 1 ? moveLive.current : solveLive.current);
  const late = useWaited(arrived ? null : `${String(move)} ${solve ?? ""}`);
  const [before, setBefore] = useState<Level | null>(null);
  const kept = before === null || before >= asked ? asked : before;
  const shown = arrived || late || (kept === 1 && move === null) ? asked : kept;
  if (shown !== before) setBefore(shown);
  const solveKey = solve === null ? null : `solve:${solve}`;
  const outer = useDrill(shown === 0 ? null : move === null ? solveKey : String(move));
  const inner = useDrill(shown === 2 ? solve : null);
  const entry = reading.moves.find((each) => each.index === move);
  const named = entry === undefined ? "the entry" : moveTitle(entry.id, entry.step);
  const busy = arrived ? undefined : true;
  return (
    <Section title="Timeline">
      <div ref={outer.list} hidden={shown !== 0} aria-busy={busy}>
        <MovesList reading={reading} onOpen={(index) => enter(navigation, { move: index })} />
      </div>
      {move === null ? null : (
        <div
          ref={outer.detail}
          className="ana-drill"
          tabIndex={-1}
          aria-label={named}
          aria-busy={busy}
          hidden={shown !== 1}
        >
          <div ref={inner.list}>
            <MoveView live={moveLive} late={late} reading={reading} navigation={navigation} />
          </div>
        </div>
      )}
      {solve === null ? null : (
        <div
          ref={inner.detail}
          className="ana-drill"
          tabIndex={-1}
          aria-label={`Solve ${solve}`}
          aria-busy={busy}
          hidden={shown !== 2}
        >
          <SolveAnswerView
            live={solveLive}
            late={late}
            reading={reading}
            navigation={navigation}
            back={{ solve: null }}
            backLabel={move === null ? "Back to timeline" : `Back to ${named}`}
          />
        </div>
      )}
      {outer.marker}
      {inner.marker}
    </Section>
  );
}
