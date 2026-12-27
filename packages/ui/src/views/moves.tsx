import { type ReactNode, useState } from "react";
import { plural, tallyText } from "#src/meta/text.ts";
import {
  AnswerIssues,
  Badge,
  Button,
  Card,
  DetailHead,
  Disclosure,
  DrillPane,
  endingOf,
  enter,
  Facts,
  harnessLabel,
  HashValue,
  NoSignal,
  Pending,
  RowFacts,
  Section,
  Trace,
  useDrill,
} from "../components/primitives.tsx";
import { type Column, ExamSide, Table } from "../components/table.tsx";
import { detailsOf, useMove, useSolve, useWaited } from "../live.ts";
import {
  type CampaignReading,
  type ComparisonBar,
  type ComparisonDetail,
  type Move,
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
const keepFacts = (rows: readonly (FactRow | false)[]): FactRow[] =>
  rows.filter((r): r is FactRow => r !== false);

const WIDE = "Scheduler trigger";
const RULING_KINDS = ["solver-fail", "check-defect", "unclear"] as const;
const KINDS: Readonly<Record<Move["step"], string>> = {
  examiner: "Examiner session",
  builder: "Builder session",
  comparison: "Comparison",
};
const KIND_BY_NAME = new Map<string, string>(Object.entries(KINDS));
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
  const detail =
    move.step === "comparison"
      ? `${String(move.solved)} of ${plural(move.begun, "solve")} ended`
      : plural(move.turns, "turn");
  if (move.step === "comparison" && move.reading !== null) {
    return { label: outcomeLabel(move.reading), tone: READING_TONES[move.reading] ?? "neutral", detail };
  }
  if (move.step !== "comparison" && move.ended !== null) {
    return { label: move.ended, tone: BROKE.has(move.ended) ? "warn" : "neutral", detail };
  }
  return move.cut
    ? { label: "cut", tone: "warn", detail }
    : { label: "open", tone: "info", detail: move.step === "comparison" ? detail : `${detail} so far` };
}

function handedOver(move: Move, reading: CampaignReading): string {
  if (move.step === "examiner") {
    return `${String(move.proposed)} proposed · ${String(move.held)} added to eval pool · ${String(move.refused)} refused`;
  }
  if (move.step === "builder") {
    const from = `from ${harnessLabel(reading, move.parent)}`;
    const practice = plural(move.practiceSolves, "practice solve");
    if (move.ended === null) return `${from} · ${practice} so far`;
    const left = move.changed ? `produced ${harnessLabel(reading, move.harness)}` : "no harness changes";
    return `${from}, ${left} · ${practice}, ${String(move.fails)} failed`;
  }
  const stepped = reading.comparisons.find((each) => each.id === move.id)?.tally ?? move.tally;
  const aside = move.aside > 0 ? ` · ${String(move.aside)} needs review` : "";
  return `${harnessLabel(reading, move.fresh)} against ${harnessLabel(reading, move.old)} · ${plural(move.tasks, "task")} × ${String(move.solves)} · ${stepped === null ? "no tasks scored" : tallyText(stepped)}${aside}`;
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

function MovesList({ reading, onOpen }: { reading: CampaignReading; onOpen: (index: number) => void }) {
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
      words: (step) => {
        const label = KIND_BY_NAME.get(step);
        return label === undefined ? step : `${label}s`;
      },
      cell: (move) => (
        <>
          <button
            type="button"
            className="ana-row-select"
            data-row={move.index}
            onClick={() => onOpen(move.index)}
          >
            {moveTitle(move.id)}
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
  const between = (from: number, to: number) =>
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
          `${moveTitle(move.id)} ${move.id} ${kindOf(move, reading)} ${handedOver(move, reading)}`
        }
        placeholder="Search timeline by id, kind, or harness"
        between={(move, previous) => between(previous?.index ?? -1, move.index)}
        after={between(moves.at(-1)?.index ?? -1, Infinity)}
      />
    </div>
  );
}

const rulingsText = ({ rulings }: Pick<ComparisonBar, "rulings">): string =>
  rulings.withheld
    ? `${plural(rulings.ruled, "rejection")} ruled; the kinds stay hidden while any ruling is withheld`
    : RULING_KINDS.map((kind) => `${String(rulings.kinds[kind])} ${rulingLabel(kind)}`).join(" · ");

function SolveChips({ rows, onOpen }: { rows: readonly SolveRow[]; onOpen: (id: string) => void }) {
  if (rows.length === 0) return <span className="ana-faint">no solve</span>;
  const alike =
    new Set(rows.map((row) => endingOf(row.ending).label)).size === 1
      ? endingOf(rows[0]?.ending ?? null)
      : null;
  const billed = rows.some((row) => row.billed === null)
    ? null
    : rows.reduce((sum, row) => sum + (row.billed ?? 0), 0);
  return (
    <span className="ana-solve-chips">
      {alike === null ? null : (
        <span
          className={`ana-solve-count ana-solve-count--${alike.tone}`}
        >{`${String(rows.length)} ${alike.label}`}</span>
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
  detail: { bar },
  chosen,
  onChoose,
}: {
  detail: ComparisonDetail;
  chosen: Outcome | null;
  onChoose: (outcome: Outcome | null) => void;
}) {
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

function Readings({
  detail: { bar, terms },
  reading,
}: {
  detail: ComparisonDetail;
  reading: CampaignReading;
}) {
  const share = (side: "old" | "fresh") =>
    bar.valid === null
      ? "no report"
      : `${String(bar.valid[side].valid)} of ${plural(bar.valid[side].solves, "solve")}`;
  const vetoReason =
    bar.thrifty === true
      ? " (cheaper, no loss seen)"
      : bar.p === null || bar.p > bar.level
        ? ""
        : bar.dearer
          ? " (vetoed: dearer per solve)"
          : bar.vetoed === true
            ? " (vetoed: material regression)"
            : "";
  const facts = keepFacts([
    ["Tally", bar.tally === null ? "none" : tallyText(bar.tally)],
    [
      bar.test === "sign" ? "Sign test" : "Wilcoxon test",
      bar.p === null ? "not run" : `${pText(bar.p)} at alpha = ${String(bar.level)}${vetoReason}`,
    ],
    bar.carried !== null && ["Won on", carriedText(bar.carried.won)],
    bar.carried !== null && ["Lost on", carriedText(bar.carried.lost)],
    ["Valid (reference)", share("old")],
    ["Valid (candidate)", share("fresh")],
    bar.sets !== null && [
      "Active eval tasks",
      `${tallyText(bar.sets.frontier.tally)} · ${pText(bar.sets.frontier.p)}`,
    ],
    bar.sets?.retained != null && ["Older regression tasks", tallyText(bar.sets.retained)],
    ["Rulings", rulingsText(bar)],
    bar.noise !== null && [
      "Reference A/A control",
      `${tallyText(bar.noise.tally)} · ${pText(bar.noise.p)}${bar.noise.vetoed === true ? " (vetoed)" : bar.noise.thrifty === true ? " (cheaper, no loss seen)" : ""}${bar.noise.judging === "omitted" ? " (code-only; judge omitted)" : ""}`,
    ],
  ]);
  const termFacts: FactRow[] = [
    ["Rollouts per arm", String(terms.solves)],
    ["Dollar cap", money(terms.cap)],
    ["Model turns", terms.modelTurns === null ? "unlimited" : String(terms.modelTurns)],
    ["Code objective", terms.objective === null ? "none" : `${terms.objective.direction} is better`],
    ["Starter Pack", harnessLabel(reading, terms.starter)],
    ["Host load", bar.load === null ? "not recorded" : bar.load.toFixed(1)],
    [WIDE, bar.named === null ? "not recorded" : `${bar.named.code} · ${bar.named.why}`],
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
  const { frontier, informative, billed, noise, families } = seen;
  const detectable = (rate: number | null, lead: string) =>
    rate === null ? "none: too few untied tasks" : `${lead} ${percent(rate)}`;
  return keepFacts([
    frontier !== null && ["Untied in the test", plural(frontier.untied, "task")],
    frontier !== null && [
      "80% power detectable win rate",
      detectable(frontier.detectable, "candidate wins") +
        (frontier.detectable === null ? "" : " of untied tasks"),
    ],
    frontier !== null && ["False-promotion rate per attempt", percent(frontier.falseRate)],
    frontier !== null &&
      families !== null &&
      frontier.untied > 0 && [
        "Families",
        `the largest of ${plural(families.count, "family", "families")} holds ${String(families.largest)} of them`,
      ],
    informative !== null && [
      "Tasks with room to improve",
      `${String(informative.old)} reference, ${String(informative.fresh)} candidate`,
    ],
    ["Tied with no valid answer", plural(seen.unsolved, "task")],
    ["Flagged as malformed", plural(seen.flagged, "task")],
    seen.points !== null && [
      "Net points (candidate)",
      `validity ${String(seen.points.validity)}, objective ${String(seen.points.objective)}`,
    ],
    billed !== null && [
      "Mean cost per solve",
      `${money(billed.old)} reference, ${money(billed.fresh)} candidate`,
    ],
    noise !== null && ["Reference replicate flip rate", percent(noise.flips)],
    noise !== null && ["A/A 80% detectable win rate", detectable(noise.detectable, "one half wins")],
  ]);
}

function scoredColumns(detail: ComparisonDetail, navigation: Navigation): readonly Column<ScoredTask>[] {
  const openSolve = (id: string) => enter(navigation, { solve: id });
  const outcomeOf = (task: ScoredTask) => OUTCOMES.find((each) => each.outcome === task.outcome);
  const passCount = (rows: readonly SolveRow[]) =>
    rows.filter(({ ending }) => ending?.outcome === "pass").length;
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
      sort: (task) => passCount(task.old),
      cell: (task) => <SolveChips rows={task.old} onOpen={openSolve} />,
    },
    {
      id: "fresh",
      head: "Candidate solves",
      sort: (task) => passCount(task.fresh),
      cell: (task) => <SolveChips rows={task.fresh} onOpen={openSolve} />,
    },
    {
      id: "rulings",
      head: "Rulings",
      className: "ana-rulings-cell",
      cell: (task) => (
        <RulingsCell rows={[...task.old, ...task.fresh]} tier={detail.tier} withheld={task.withheld} />
      ),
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
  return (
    <div className="ana-detail">
      <DetailHead
        navigation={navigation}
        back={{ move: null }}
        backLabel="Back to timeline"
        title={moveTitle(move.id)}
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
        title={`${detail.bar.outcomes === null ? "Tasks fixed" : "Scored tasks"} (${String(tasks.length)}${chosen === null ? "" : ` of ${String(detail.tasks.length)}`})`}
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

function sessionFacts({ move }: SessionDetail, reading: CampaignReading): FactRow[] {
  const common: readonly FactRow[] = [
    ["Turns", String(move.turns)],
    ["Last activity", time(move.last)],
    [WIDE, move.named === null ? "not recorded" : `${move.named.code} · ${move.named.why}`],
  ];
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
  return [
    ["Parent", harness(move.parent)],
    ["Output", move.ended === null ? "none yet" : move.changed ? harness(move.harness) : "unchanged"],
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
  const left = move.step === "builder" && move.changed ? move.harness : null;
  const parent = move.step === "builder" ? move.parent : null;
  return (
    <div className="ana-detail">
      <DetailHead
        navigation={navigation}
        back={{ move: null }}
        backLabel="Back to timeline"
        title={moveTitle(move.id)}
        kind={`${KINDS[move.step]} · ${move.id}`}
        badges={<Badge tone={standing.tone}>{standing.label}</Badge>}
      >
        started {time(move.startedAt)} · ran {duration(move.startedAt, move.endedAt)} · {money(move.billed)}
      </DetailHead>
      <AnswerIssues answer={detail} />
      <RowFacts items={sessionFacts(detail, reading)} wide={WIDE} />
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
        title={`Turns and calls${detail.turns === undefined ? "" : ` · ${String(detail.turns.length)} turns`}`}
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

export function MovesPane({ reading, navigation }: PaneProps): React.JSX.Element {
  const { move, solve } = navigation.route;
  const of = detailsOf(reading);
  const moveLive = useMove(of, move);
  const solveLive = useSolve(of, solve);
  const asked: Level = solve !== null ? 2 : move === null ? 0 : 1;
  const { current, error } = asked === 1 ? moveLive : solveLive;
  const arrived = asked === 0 || current || error !== null;
  const late = useWaited(arrived ? null : `${String(move)} ${solve ?? ""}`);
  const [before, setBefore] = useState<Level | null>(null);
  const kept = before === null || before >= asked ? asked : before;
  const shown = arrived || late || (kept === 1 && move === null) ? asked : kept;
  if (shown !== before) setBefore(shown);
  const outer = useDrill(
    shown === 0 ? null : move === null ? (solve === null ? null : `solve:${solve}`) : String(move),
  );
  const inner = useDrill(shown === 2 ? solve : null);
  const entry = reading.moves.find((each) => each.index === move);
  const named = entry === undefined ? "the entry" : moveTitle(entry.id);
  const busy = arrived ? undefined : true;
  return (
    <Section title="Timeline">
      <div ref={outer.list} hidden={shown !== 0} aria-busy={busy}>
        <MovesList reading={reading} onOpen={(index) => enter(navigation, { move: index })} />
      </div>
      {move === null ? null : (
        <DrillPane paneRef={outer.detail} label={named} busy={busy} hidden={shown !== 1}>
          <div ref={inner.list}>
            {moveLive.data === null || (!moveLive.current && late) ? (
              <Pending live={moveLive} what={entry === undefined ? "timeline entry" : named} />
            ) : moveLive.data.kind === "session" ? (
              <SessionDetailView detail={moveLive.data} reading={reading} navigation={navigation} />
            ) : (
              <ComparisonDetailView detail={moveLive.data} reading={reading} navigation={navigation} />
            )}
          </div>
        </DrillPane>
      )}
      {solve === null ? null : (
        <DrillPane paneRef={inner.detail} label={`Solve ${solve}`} busy={busy} hidden={shown !== 2}>
          <SolveAnswerView
            live={solveLive}
            late={late}
            reading={reading}
            navigation={navigation}
            back={{ solve: null }}
            backLabel={move === null ? "Back to timeline" : `Back to ${named}`}
          />
        </DrillPane>
      )}
      {outer.marker}
      {inner.marker}
    </Section>
  );
}
