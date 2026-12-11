import { Badge, NoSignal } from "../components/primitives.tsx";
import { Table } from "../components/table.tsx";
import type { Column } from "../components/table.tsx";
import type { CampaignReading, Move, Promotion } from "../models.ts";
import { moveTitle, outcomeLabel } from "./campaign-data.ts";
import { harnessLabel } from "./drill.tsx";
import type { Toned } from "./drill.tsx";
import { duration, money, time } from "./format.ts";
import { plural } from "../../../../src/meta/text.ts";

// Every move of a campaign in the order it started, one row each, in the handover's own fields
// (`CampaignStep`). A promotion is no move, but the reference changes there, so it stands between the rows
// as a divider, as between the Campaign pane's bars.

type Kind = Move["step"];

const KINDS: Readonly<Record<Kind, string>> = {
  examiner: "Examiner session",
  builder: "Builder session",
  comparison: "Comparison",
};
const FILTER_LABELS = new Map([
  ["examiner", "Examiner sessions"],
  ["builder", "Builder sessions"],
  ["comparison", "Comparisons"],
]);
/** Why a move was made, in words, by the code of the table's row that named it (`ROWS`,
 *  `src/campaign/scheduler.ts`) or of a leading Builder's ask or conversation; the code stays in the
 *  row's title. */
const ROW_WORD = new Map([
  ["stop", "operator stopped campaign"],
  ["exam", "exam failed validation"],
  ["bound", "budget or patience limit reached"],
  ["tasks", "initial tasks needed"],
  ["unfinished", "comparison in progress"],
  ["step", "ready to promote"],
  ["no-room", "no scoring headroom left"],
  ["short", "not enough eval tasks to compare"],
  ["unread", "new tasks ready for comparison"],
  ["build", "headroom available"],
  ["practice", "practice tasks due"],
  ["unshown", "last session had nothing new to work on"],
  ["asked", "Builder requested"],
  ["led", "Builder leads"],
]);

const READING_TONES = new Map<string, Toned["tone"]>([
  ["step", "info"],
  ["no-step", "neutral"],
  ["not-scored", "warn"],
  ["check-defects", "bad"],
  ["no-change", "neutral"],
]);

/** The session endings that broke off, so not every ending but `finished` reads as a warning: an
 *  Examiner session that `supplied` its tasks ended as it should. */
const BROKE: ReadonlySet<string> = new Set(["crashed", "killed"]);

/** How a move stands: its ending or reading; cut, where the campaign went past it; or open. */
export function standingOf(move: Move): Toned & { readonly detail: string } {
  if (move.step === "comparison") {
    const solves = `${String(move.solved)} of ${plural(move.begun, "solve")} ended`;
    if (move.reading !== null) {
      return {
        label: outcomeLabel(move.reading),
        tone: READING_TONES.get(move.reading) ?? "neutral",
        detail: solves,
      };
    }
    return move.cut
      ? { label: "cut", tone: "warn", detail: solves }
      : { label: "open", tone: "info", detail: solves };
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
  const sides = `${harnessLabel(reading, move.fresh)} against ${harnessLabel(reading, move.old)}`;
  const size = `${plural(move.tasks, "task")} × ${String(move.solves)}`;
  const bar = reading.comparisons.find((each) => each.id === move.id);
  const stepped = bar?.tally ?? move.tally;
  const tally =
    stepped === null
      ? "no tasks scored"
      : `${String(stepped.wins)} won, ${String(stepped.losses)} lost, ${String(stepped.ties)} tied`;
  const aside = move.aside > 0 ? ` · ${String(move.aside)} needs review` : "";
  return `${sides} · ${size} · ${tally}${aside}`;
}

export function kindOf(move: Move, reading: CampaignReading): string {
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
        {/* The spaces keep the parts apart for a screen reader and a copy, as the margins do on
            screen: without them the row read "to referenceon b-1, r-1". */}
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

/** The list of moves, sorted, searched and narrowed by kind and standing (`Table`), each named by
 *  its place in the log. A promotion stands before the first move that started after it, in the
 *  list as recorded only: a sorted or narrowed one has lost that order. */
export function MovesList({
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
      words: (step) => FILTER_LABELS.get(step) ?? step,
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
            {move.named === null ? "" : ` · ${ROW_WORD.get(move.named.code) ?? `row ${move.named.code}`}`}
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
        const standing = standingOf(move);
        return (
          <>
            <Badge tone={standing.tone}>{standing.label}</Badge>
            <small className="ana-cell-note">{standing.detail}</small>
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
      .filter((promotion) => promotion.index > from && promotion.index < to)
      .map((promotion) => (
        <PromotionRow key={`p${String(promotion.index)}`} promotion={promotion} reading={reading} />
      ));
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
