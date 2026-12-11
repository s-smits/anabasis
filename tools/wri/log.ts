import { familiesOf } from "#src/kernel/history.ts";
import { LOG_FILE, read } from "#src/kernel/log.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { tracesIn } from "#src/kernel/trace.ts";
import type { TraceRole } from "#src/kernel/trace.ts";
import { existsSync, statSync } from "#src/meta/filesystem.ts";
import { asRecord, isNumber, isString, typeName } from "#src/meta/json-shape.ts";
import type { JsonObject, JsonValue } from "#src/meta/json-shape.ts";
import { keysIf } from "#src/meta/optional-key.ts";
import { join } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { countBy } from "#src/meta/tally.ts";
import { indexOf } from "./folds.ts";

const CELL_CHARS = 80;
const DIGEST = /^[0-9a-f]{64}$/u;
const NOT_RECORDED = "n/r";
const SOLVE_PATH = "solve.";
const GRAB_TRACES = ".claude/skills/oracle-handover/scripts/grab-traces.ts";
const TRACE_SEATS: Readonly<Record<TraceRole, string>> = {
  build: "Builder",
  exam: "Examiner",
  draft: "Drafter",
  referee: "Referee",
  solve: "Solver",
};
const VERBS = ["kinds", "events", "solves", "trace"];
const BOUNDS = new Map<string, (v: number, b: number) => boolean>([
  [">", (v, b) => v > b],
  [">=", (v, b) => v >= b],
  ["<", (v, b) => v < b],
  ["<=", (v, b) => v <= b],
]);
const SOLVE_COLUMNS = [
  "solve",
  "comparison",
  "role",
  "harness",
  "task",
  "family",
  "outcome",
  "kind",
  "ruled",
  "turns",
  "bound",
  "prompts",
  "seconds",
  "deadline",
  "load",
  "cores",
  "billed",
] as const;
const DIGITS = new Map([
  ["deadline", 0],
  ["load", 1],
  ["billed", 2],
]);

const span = (ls: readonly number[]) => {
  const [a = 0, b = a] = [ls[0], ls.at(-1)];
  return a === b ? `line ${String(a)}` : `lines ${String(a)}-${String(b)}`;
};
const whole = (v: JsonValue | undefined) => (v === undefined ? "-" : isString(v) ? v : JSON.stringify(v));
const cell = (v: JsonValue | undefined, full: boolean) => {
  const s = whole(v).replaceAll("\n", String.raw`\n`);
  if (full) {
    return s;
  }
  if (DIGEST.test(s)) {
    return s.slice(0, 8);
  }
  return s.length > CELL_CHARS ? `${s.slice(0, CELL_CHARS)}[+${String(s.length - CELL_CHARS)} chars]` : s;
};
const fieldOf = (data: JsonValue, path: string): JsonValue | undefined => {
  let v: JsonValue | undefined = data;
  for (const part of path.split(".")) {
    v = asRecord(v)?.[part];
  }
  return v;
};

type Lookup = (path: string) => JsonValue | undefined;

function filtered<T>(items: readonly T[], lookupOf: (item: T) => Lookup, where: readonly string[]) {
  let unmeasured = 0;
  const chosen = items.filter((item) => {
    const met = where.map((cond) => {
      const [, path = "", op = "", wanted = ""] =
        /^(?<path>[\w.]+)(?<op>!=|>=|<=|=|~|>|<)(?<wanted>.*)$/u.exec(cond) ?? [];
      const bound = BOUNDS.get(op);
      if (
        path === "" ||
        (bound !== undefined && (wanted.trim() === "" || !Number.isFinite(Number(wanted))))
      ) {
        throw new Error(`--where ${cond}: write f=v, f!=v, f~prefix, or f>n, f>=n, f<n, f<=n with a number`);
      }
      const field = lookupOf(item)(path);
      if (bound !== undefined) {
        return isNumber(field) ? bound(field, Number(wanted)) : "unmeasured";
      }
      const v = whole(field);
      return op === "~" ? v.startsWith(wanted) : op === "=" ? v === wanted : v !== wanted;
    });
    if (met.includes("unmeasured")) {
      unmeasured += 1;
    }
    return met.every((x) => x === true);
  });
  const left =
    unmeasured === 0 ? "" : ` (${String(unmeasured)} left out: a bounded field absent or not a number)`;
  return { chosen, filters: where.length === 0 ? "" : ` where ${where.join(" and ")}${left}` };
}

function solveRecords(events: readonly LogEvent[]): ReadonlyMap<string, JsonObject> {
  const [index, families] = [indexOf(events), familiesOf(events)];
  return new Map(
    index.solves.map((s) => {
      const ended = s.outcome !== null;
      return [
        s.id,
        {
          solve: s.id,
          comparison: s.comparison ?? "-",
          role: s.role,
          harness: s.harness.slice(0, 8),
          task: s.task === "" ? null : s.task,
          family: families.get(s.version) ?? null,
          outcome: s.outcome ?? "open",
          kind: s.kind ?? "-",
          ruled: index.stands.get(s.id) ?? "-",
          turns: s.turns,
          bound: s.modelTurns,
          prompts: s.prompts,
          ...keysIf(ended, () => ({
            seconds: Math.round(s.seconds),
            deadline: s.wallSeconds > 0 ? Math.round((s.seconds / s.wallSeconds) * 100) : null,
          })),
          load: s.load,
          cores: s.cores,
          billed: s.billed,
        },
      ];
    }),
  );
}

function kindRows(events: readonly LogEvent[], only?: ReadonlySet<string>): string[] {
  const kinds = new Map<
    string,
    { lines: number[]; keys: Map<string, { types: Set<string>; lines: number[] }> }
  >();
  for (const [i, { kind, data }] of events.entries()) {
    const entry: { lines: number[]; keys: Map<string, { types: Set<string>; lines: number[] }> } = kinds.get(
      kind,
    ) ?? { lines: [], keys: new Map() };
    kinds.set(kind, entry);
    entry.lines.push(i + 1);
    for (const [k, v] of Object.entries(data)) {
      const held: { types: Set<string>; lines: number[] } = entry.keys.get(k) ?? {
        types: new Set(),
        lines: [],
      };
      entry.keys.set(k, held);
      held.types.add(typeName(v));
      held.lines.push(i + 1);
    }
  }
  const rows = [
    "kinds: each event kind's count and lines, then each data key's JSON types, how many events hold it and on which lines; no value is printed",
  ];
  for (const [kind, { lines, keys }] of [...kinds].toSorted(([a], [b]) => a.localeCompare(b))) {
    if (only !== undefined && !only.has(kind)) {
      continue;
    }
    rows.push(`${kind} ${String(lines.length)}, ${span(lines)}`);
    for (const [k, { types, lines: on }] of [...keys].toSorted(([a], [b]) => a.localeCompare(b))) {
      rows.push(
        `  ${k} ${[...types].toSorted().join("|")}${on.length === lines.length ? "" : `, in ${String(on.length)} of ${String(lines.length)}`}, ${span(on)}`,
      );
    }
  }
  return rows;
}

function eventRows(
  events: readonly LogEvent[],
  query: {
    readonly kind: string | undefined;
    readonly lines: string | undefined;
    readonly fields: readonly string[];
    readonly where: readonly string[];
    readonly countBy: string | undefined;
    readonly full: boolean;
  },
): string[] {
  const range = /^(?<num>\d+)(?:-(?<num2>\d+))?$/u.exec(query.lines ?? "");
  const [from, to] = [Number(range?.[1] ?? 1), Number(range?.[2] ?? range?.[1] ?? events.length)];
  if (query.lines !== undefined && (range === null || from < 1 || to < from)) {
    throw new Error(`--lines takes <from>-<to> or one line, counted from 1, as 120-140: ${query.lines}`);
  }
  const every = (query.kind ?? "") === "";
  if (every && query.lines === undefined) {
    throw new Error("name one --kind (log.ts kinds lists them) or a range of --lines");
  }
  const kinds = new Set((query.kind ?? "").split(","));
  let solves: ReadonlyMap<string, JsonObject> | undefined;
  const lookupOf =
    (data: JsonValue): Lookup =>
    (path) => {
      const id = asRecord(data)?.solve;
      if (!path.startsWith(SOLVE_PATH) || !isString(id)) {
        return fieldOf(data, path);
      }
      solves ??= solveRecords(events);
      const rec = solves.get(id);
      return rec === undefined ? undefined : fieldOf(rec, path.slice(SOLVE_PATH.length));
    };
  const { chosen, filters: met } = filtered(
    events.flatMap((event, i) =>
      (every || kinds.has(event.kind)) && i + 1 >= from && i + 1 <= to ? [{ line: i + 1, event }] : [],
    ),
    ({ event }) => lookupOf(event.data),
    query.where,
  );
  const [asked, filters, several] = [
    every ? "of every kind" : (query.kind ?? ""),
    `${query.lines === undefined ? "" : ` on lines ${String(from)}-${String(to)}`}${met}`,
    every || kinds.size > 1,
  ];
  if (query.countBy !== undefined) {
    const by = query.countBy;
    const counts = countBy(chosen, ({ event }) =>
      by
        .split(",")
        .map((f) => cell(lookupOf(event.data)(f), query.full))
        .join(" "),
    );
    return [
      `events: ${String(chosen.length)} ${asked}${filters}, counted by ${by}`,
      ...Object.entries(counts)
        .toSorted(([, a], [, b]) => b - a)
        .map(([v, n]) => `${String(n)} ${v}`),
    ];
  }
  return [
    `events: ${String(chosen.length)} ${asked}${filters}, a row each: log line, time, ${several ? "kind, " : ""}then ${query.fields.length === 0 ? "every data field" : query.fields.join(", ")}${query.full ? "" : `, strings cut at ${String(CELL_CHARS)} characters and digests at 8 (--full lifts both)`}`,
    ...chosen.map(({ line, event }) => {
      const [named, valueAt] = [
        query.fields.length === 0 ? Object.keys(event.data) : query.fields,
        lookupOf(event.data),
      ];
      return [
        String(line),
        event.at,
        ...(several ? [event.kind] : []),
        ...named.map((p) =>
          query.fields.length === 0 ? `${p}=${cell(valueAt(p), query.full)}` : cell(valueAt(p), query.full),
        ),
      ].join("\t");
    }),
  ];
}

function solveRows(
  events: readonly LogEvent[],
  only: {
    readonly comparison?: string | undefined;
    readonly role?: string | undefined;
    readonly where?: readonly string[] | undefined;
    readonly countBy?: string | undefined;
  },
): string[] {
  const solveCell = (r: JsonObject, col: string) => {
    const v = r[col];
    return v === undefined
      ? "-"
      : v === null
        ? NOT_RECORDED
        : isNumber(v)
          ? `${v.toFixed(DIGITS.get(col) ?? 0)}${col === "deadline" ? "%" : ""}`
          : whole(v);
  };
  const records = [...solveRecords(events).values()].filter(
    (r) =>
      (only.comparison === undefined || r.comparison === only.comparison) &&
      (only.role === undefined || r.role === only.role),
  );
  const { chosen, filters } = filtered(records, (r) => (p) => fieldOf(r, p), only.where ?? []);
  if (only.countBy !== undefined) {
    const cols = only.countBy.split(",");
    const unknown = cols.find((c) => !SOLVE_COLUMNS.some((sc) => sc === c));
    if (unknown !== undefined) {
      throw new Error(`--count-by ${unknown}: name a column, one of ${SOLVE_COLUMNS.join(", ")}`);
    }
    const counts = countBy(chosen, (r) => cols.map((c) => solveCell(r, c)).join(" "));
    return [
      `solves: ${String(chosen.length)}${filters}, counted by ${only.countBy}`,
      ...Object.entries(counts)
        .toSorted(([, a], [, b]) => b - a)
        .map(([v, n]) => `${String(n)} ${v}`),
    ];
  }
  const tally = countBy(chosen, (r) => `${solveCell(r, "role")} ${solveCell(r, "outcome")}`);
  return [
    `solves: ${String(chosen.length)}${filters}, a row each from the folds (indexOf); ${NOT_RECORDED} is a field this log does not record, an open solve has no end on record, and deadline is the share of the wall-clock limit its seconds took`,
    SOLVE_COLUMNS.join("\t"),
    ...chosen.map((r) => SOLVE_COLUMNS.map((c) => solveCell(r, c)).join("\t")),
    `by role and outcome: ${
      chosen.length === 0
        ? "none"
        : Object.entries(tally)
            .map(([n, c]) => `${n} ${String(c)}`)
            .join(", ")
    }`,
  ];
}

function traceRows(events: readonly LogEvent[], id: string, log: string): string[] {
  const owners = new Map<string, string>();
  for (const { seat, id: owner } of tracesIn(events)) {
    owners.set(`${seat} ${owner}`, owner);
  }
  for (const { kind, data } of events) {
    if (kind === "solve.started" && isString(data.solve)) owners.set(`solve ${data.solve}`, data.solve);
  }
  const exact = [...owners].filter(([, o]) => o === id);
  const found = exact.length > 0 ? exact : [...owners].filter(([, o]) => o.endsWith(id) || o.startsWith(id));
  if (found.length === 0) {
    return [`trace: no solve or session ${id} in this log`];
  }
  if (new Set(found.map(([, o]) => o)).size > 1) {
    return [
      `trace: ${id} names ${String(found.length)} solves or sessions; name one whole`,
      ...found.map(([k]) => `  ${k}`),
    ];
  }
  const seatMap = new Map(Object.entries(TRACE_SEATS));
  return [
    `trace: the command that prints ${id}'s turns, each with the calls it made (grab-traces.ts, oracle-handover), cut at 2000 characters an item`,
    ...found.map(
      ([k, owner]) =>
        `bun ${GRAB_TRACES} ${log} '${seatMap.get(k.split(" ")[0] ?? "") ?? ""}:${owner}{1-}' --max-chars 2000`,
    ),
  ];
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: runtimeProcess.argv.slice(2),
    allowPositionals: true,
    options: {
      log: { type: "string" },
      kind: { type: "string" },
      lines: { type: "string" },
      fields: { type: "string" },
      where: { type: "string", multiple: true },
      "count-by": { type: "string" },
      full: { type: "boolean", default: false },
      comparison: { type: "string" },
      role: { type: "string" },
    },
  });
  const [verb = "", named] = positionals;
  if (!VERBS.includes(verb) || values.log === undefined) {
    throw new Error(`usage: bun tools/wri/log.ts ${VERBS.join("|")} --log <log> (see the head comment)`);
  }
  const log =
    existsSync(values.log) && statSync(values.log).isDirectory() ? join(values.log, LOG_FILE) : values.log;
  if (!existsSync(log)) {
    throw new Error(`${log}: no log`);
  }
  const events = read(log);
  const out =
    verb === "kinds"
      ? kindRows(events, values.kind === undefined ? undefined : new Set(values.kind.split(",")))
      : verb === "solves"
        ? solveRows(events, {
            comparison: values.comparison,
            role: values.role,
            where: values.where,
            countBy: values["count-by"],
          })
        : verb === "trace"
          ? (() => {
              if (named === undefined) {
                throw new Error("name a solve or session: log.ts trace --log <log> <id>");
              }
              return traceRows(events, named, log);
            })()
          : eventRows(events, {
              kind: values.kind,
              lines: values.lines,
              fields: values.fields?.split(",").filter(Boolean) ?? [],
              where: values.where ?? [],
              countBy: values["count-by"],
              full: values.full,
            });
  console.log(out.join("\n"));
}
