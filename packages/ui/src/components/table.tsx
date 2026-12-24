import {
  type ColumnDef,
  type ColumnFiltersState,
  getCoreRowModel,
  getFacetedRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  type Header,
  type SortingState,
  useReactTable,
} from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { Fragment, type ReactNode, useMemo } from "react";
import type { Withheld } from "../models.ts";
import { useKept } from "../route.ts";
import { matchesTerms } from "../views/campaign-data.ts";
import { Choose, Filters, Search } from "./picker.tsx";
import { Button, NoSignal } from "./primitives.tsx";

const WHY = {
  label: "while its rejection waits for a person's label",
  report: "until its comparison reports",
} as const satisfies Record<Exclude<Withheld, null>, string>;

export function ExamSide({ what }: { what: string }): React.JSX.Element {
  return (
    <p className="ana-exam-side">
      The exam side holds {what}: start the server with <code>--exam-side</code> to open it.
    </p>
  );
}

export const withheldWords = (why: Exclude<Withheld, null>): string => WHY[why];

export function RulingWithheld({ why }: { why: Exclude<Withheld, null> }): React.JSX.Element {
  return <p className="ana-exam-side">The ruling is withheld {WHY[why]}, in either tier.</p>;
}

const ROWS = 200;

export interface Column<Row> {
  readonly id: string;
  readonly head: string;
  readonly cell: (row: Row) => ReactNode;
  readonly sort?: (row: Row) => string | number | null;
  readonly choice?: (row: Row) => string;
  readonly words?: (value: string) => string;
  readonly chooser?: string;
  readonly numeric?: boolean;
  readonly className?: string;
}

function SortMark({ sorted }: { sorted: false | "asc" | "desc" }) {
  if (sorted === "asc") return <ArrowUp aria-hidden="true" />;
  if (sorted === "desc") return <ArrowDown aria-hidden="true" />;
  return <ArrowUpDown aria-hidden="true" className="ana-sort-idle" />;
}

export function choiceCounts<Row>(rows: readonly Row[], choice: (row: Row) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(choice(row), (counts.get(choice(row)) ?? 0) + 1);
  return counts;
}

function HeadCell<Row>({
  header,
  column,
}: {
  header: Header<Row, unknown>;
  column: Column<Row> | undefined;
}) {
  const way = header.column.getIsSorted();
  return (
    <th
      className={column?.numeric === true ? "ana-num" : undefined}
      aria-sort={way === false ? undefined : way === "asc" ? "ascending" : "descending"}
    >
      {header.column.getCanSort() ? (
        <button type="button" className="ana-sort" onClick={header.column.getToggleSortingHandler()}>
          {column?.head}
          <SortMark sorted={way} />
        </button>
      ) : (
        column?.head
      )}
    </th>
  );
}

function ChoiceFilter<Row>({
  column,
  rows,
  facet,
  ticked,
  onChange,
}: {
  column: Column<Row>;
  rows: readonly Row[];
  facet: readonly Row[];
  ticked: readonly string[];
  onChange: (next: readonly string[]) => void;
}) {
  const choice = column.choice ?? String;
  const counts = choiceCounts(facet, choice);
  const name = column.chooser ?? column.head;
  return (
    <Choose
      label={name}
      chosen={ticked}
      values={[...new Set(rows.map(choice))].filter((each) => ticked.includes(each) || counts.has(each))}
      every={{ label: `Every ${name.toLowerCase()}`, detail: String(facet.length) }}
      format={(each) => column.words?.(each) ?? each}
      detail={(each) => String(counts.get(each) ?? 0)}
      onChange={onChange}
    />
  );
}

function Cells<Row>({ row, columns }: { row: Row; columns: readonly Column<Row>[] }) {
  return columns.map((column) => (
    <td
      key={column.id}
      className={
        [column.numeric === true ? "ana-num" : "", column.className ?? ""].join(" ").trim() || undefined
      }
    >
      {column.cell(row)}
    </td>
  ));
}

interface TableProps<Row> {
  readonly label: string;
  readonly rows: readonly Row[];
  readonly columns: readonly Column<Row>[];
  readonly rowKey: (row: Row) => string;
  readonly search?: (row: Row) => string;
  readonly placeholder?: string;
  readonly between?: (row: Row, previous: Row | undefined) => ReactNode;
  readonly after?: ReactNode;
  readonly selected?: (row: Row) => boolean;
  readonly sorted?: SortingState;
}

function useRows<Row>({ label, rows, columns, rowKey, search, sorted = [] }: TableProps<Row>) {
  const [sorting, setSorting] = useKept<SortingState>(`${label}.sort`, sorted);
  const [chosen, setChosen] = useKept<ColumnFiltersState>(`${label}.chosen`, []);
  const [query, setQuery] = useKept(`${label}.search`, "");
  const defs = useMemo(
    () =>
      columns.map((column): ColumnDef<Row> => ({
        id: column.id,
        accessorFn: (row) => column.sort?.(row) ?? undefined,
        enableSorting: column.sort !== undefined,
        sortUndefined: "last",
        filterFn: (row, _id, value: readonly string[]) => value.includes(column.choice?.(row.original) ?? ""),
      })),
    [columns],
  );
  const table = useReactTable({
    // SAFETY: TanStack Table reads `data` and never writes to it.
    data: rows as Row[],
    columns: defs,
    state: { sorting, columnFilters: chosen, globalFilter: query },
    onSortingChange: setSorting,
    onColumnFiltersChange: setChosen,
    globalFilterFn: (row, _id, value: string) =>
      search === undefined || matchesTerms(search(row.original), value),
    getRowId: rowKey,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getFacetedRowModel: getFacetedRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });
  return { table, sorting, chosen, setChosen, query, setQuery };
}

export function Table<Row>(props: TableProps<Row>): React.JSX.Element {
  const { label, rows, columns, rowKey, search, placeholder, between, after, selected } = props;
  const { table, sorting, chosen, setChosen, query, setQuery } = useRows(props);
  const [shown, setShown] = useKept(`${label}.shown`, ROWS);
  const narrowed = query.trim() !== "" || chosen.length > 0;
  const recorded = !narrowed && sorting.length === 0;
  const visible = table.getRowModel().rows;
  const choiceOf = (id: string) =>
    // SAFETY: every filter value is set by a `Choose` below, whose ticks are a list of strings.
    (chosen.find((each) => each.id === id)?.value as readonly string[] | undefined) ?? [];
  const choices = columns.filter(
    ({ id, choice }) =>
      choice !== undefined && (choiceOf(id).length > 0 || new Set(rows.map(choice)).size > 1),
  );
  return (
    <>
      <Filters>
        {search === undefined ? null : (
          <Search value={query} onChange={setQuery} placeholder={placeholder ?? `Search ${label}`} />
        )}
        {choices.map((column) => (
          <ChoiceFilter
            key={column.id}
            column={column}
            rows={rows}
            facet={(table.getColumn(column.id)?.getFacetedRowModel().rows ?? []).map((row) => row.original)}
            ticked={choiceOf(column.id)}
            onChange={(next) =>
              table.getColumn(column.id)?.setFilterValue(next.length === 0 ? undefined : next)
            }
          />
        ))}
        <span className="ana-filter-count" role="status">
          {narrowed ? `${String(visible.length)} of ${String(rows.length)}` : String(rows.length)} {label}
        </span>
        {narrowed ? (
          <Button
            onClick={() => {
              setQuery("");
              setChosen([]);
            }}
          >
            Clear filters
          </Button>
        ) : null}
      </Filters>
      {visible.length === 0 ? (
        <NoSignal title={`No matching ${label}`}>Change the search or clear the filters</NoSignal>
      ) : (
        <div className="ana-table-wrap">
          <table className="ana-table">
            <thead>
              <tr>
                {table.getHeaderGroups()[0]?.headers.map((header) => (
                  <HeadCell key={header.id} header={header} column={columns[header.index]} />
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.slice(0, shown).map(({ original, index }) => (
                <Fragment key={rowKey(original)}>
                  {recorded ? between?.(original, index === 0 ? undefined : rows[index - 1]) : null}
                  <tr className={selected?.(original) === true ? "is-selected" : undefined}>
                    <Cells row={original} columns={columns} />
                  </tr>
                </Fragment>
              ))}
              {recorded && shown >= visible.length ? after : null}
            </tbody>
          </table>
        </div>
      )}
      {visible.length > shown ? (
        <div className="ana-file-pagination">
          <Button onClick={() => setShown(shown + ROWS)}>
            Show {Math.min(ROWS, visible.length - shown)} more
            {visible.length - shown > ROWS ? ` of ${String(visible.length - shown)}` : ""}
          </Button>
        </div>
      ) : null}
    </>
  );
}
