/**
 * Every task a campaign's comparisons scored, with its public input and nothing of how it was
 * answered, so the blind grading lane grades reach before it reads an outcome. It prints no hidden
 * value, check or answer, though the file stays on the exam side with the log it reads.
 *
 *   bun tools/wri/tasks.ts <log.jsonl | campaign folder | name> [--shape | --rows]
 *   bun tools/wri/tasks.ts <log.jsonl | campaign folder | name> --task <id | version prefix>
 */
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { campaignName } from "#skills/main/logs.ts";
import { epochsOf, starterIn, tasksByEpoch } from "#src/campaign/climb.ts";
import { draftOf } from "#src/examiner/draft.ts";
import { gainOver, GAP_FLOOR, type Paired } from "#src/kernel/compare.ts";
import { OPENING, proposalsOf, writersOf } from "#src/kernel/history.ts";
import { eventsOf, type LogEvent, read } from "#src/kernel/log.ts";
import { firstComparisonDoa, isSaturatedOnReference, poolOf } from "#src/kernel/reports.ts";
import { practiceRan } from "#src/kernel/solves.ts";
import { taskSets } from "#src/kernel/task.ts";
import { type Call, callsOf } from "#src/kernel/trace.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString, type JsonObject, type JsonValue } from "#src/meta/json-shape.ts";
import { countBy, median } from "#src/meta/tally.ts";
import { exampleId } from "#tools/campaign/exam.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { type Build, FILE_WRITERS, type Index, indexOf, practiceOf, type Solve, tally } from "./folds.ts";

interface Place {
  readonly kinds: Set<string>;
  lengths: number[];
}

const USAGE = `usage:
  bun tools/wri/tasks.ts <log.jsonl | campaign folder | name> [--shape | --rows]
  bun tools/wri/tasks.ts <log.jsonl | campaign folder | name> --task <id | version prefix>`;
const OPTIONS = { log: "text", task: "text", shape: "flag", rows: "flag" } as const;
/** A public text shown whole up to this many characters: a requirement fits, a long table does not. */
export const VALUE_BYTES = 1500;

export function proposedTasks(events: readonly LogEvent[]) {
  const drafted = new Map(
    (draftOf(events)?.tasks ?? []).map((example, index) => [exampleId(index), example]),
  );
  return proposalsOf(events).map(({ version, taskId, family, session, task }) => ({
    version,
    taskId,
    family,
    session,
    input: task ?? drafted.get(taskId ?? ""),
  }));
}

function scoredTasks(events: readonly LogEvent[]) {
  const scoredIn = new Map<string, string[]>();
  for (const { kind, data } of events) {
    if (kind !== "comparison.started" || !isString(data.session) || !Array.isArray(data.tasks)) continue;
    for (const version of data.tasks.filter(isString)) {
      scoredIn.set(version, [...(scoredIn.get(version) ?? []), data.session]);
    }
  }
  return proposedTasks(events).flatMap((task) => {
    const sessions = scoredIn.get(task.version);
    return sessions === undefined ? [] : [{ ...task, sessions }];
  });
}

const taskLines = (
  { version, taskId, family, session, input }: ReturnType<typeof proposedTasks>[number],
  where: string,
) => [
  `${version.slice(0, 8)}  ${taskId ?? "no id"}  written by ${session ?? (input === undefined ? "the pack" : "the draft")}  ${where}`,
  `  family: ${family ?? "none"}`,
  `  public: ${input === undefined ? "none in the log (a pack's task: its public input is in the pack)" : JSON.stringify(input.publicInput)}`,
];

function placesOf(value: JsonValue | undefined, path: string, into: Map<string, Place>): void {
  const place = into.get(path) ?? { kinds: new Set<string>(), lengths: [] };
  into.set(path, place);
  if (Array.isArray(value)) {
    place.kinds.add("list");
    place.lengths.push(value.length);
    for (const item of value) placesOf(item, `${path}[]`, into);
    return;
  }
  const record = asRecord(value);
  if (record !== null) {
    place.kinds.add("object");
    for (const [key, each] of Object.entries(record)) {
      placesOf(each, path === "" ? key : `${path}.${key}`, into);
    }
    return;
  }
  if (isString(value)) {
    place.kinds.add("text");
    place.lengths.push(value.length);
  } else {
    place.kinds.add(value === null || value === undefined ? "null" : isNumber(value) ? "number" : "boolean");
  }
}

const span = (lengths: readonly number[]) => {
  const low = Math.min(...lengths);
  const high = Math.max(...lengths);
  return low === high ? String(high) : `${String(low)}-${String(high)}`;
};

/** One task's public input as its key paths, each with its kind, a list's length and a text's
 *  longest, and no value. */
export function inputPaths(publicInput: JsonValue | undefined): string {
  const places = new Map<string, Place>();
  placesOf(publicInput, "", places);
  return [...places]
    .filter(([, { kinds }]) => !(kinds.size === 1 && kinds.has("object")))
    .map(([path, { kinds, lengths }]) => {
      const kind = [...kinds].toSorted().join("|");
      const sized = kinds.has("list")
        ? `list(${span(lengths)})`
        : kinds.has("text")
          ? `text(${span(lengths)})`
          : kind;
      return `${path === "" ? "(whole)" : path} ${kinds.size > 1 && !kinds.has("list") && !kinds.has("text") ? kind : sized}`;
    })
    .join("; ");
}

function wholeOf(value: JsonValue | undefined): string {
  return JSON.stringify(
    value ?? null,
    (_key, each: unknown) =>
      isString(each) && each.length > VALUE_BYTES
        ? `${each.slice(0, VALUE_BYTES)} [cut after ${String(VALUE_BYTES)} of ${String(each.length)} characters]`
        : each,
    2,
  );
}

function listed(events: readonly LogEvent[]) {
  const scored = scoredTasks(events);
  const released = new Set(taskSets(events).released);
  for (const { version } of scored) released.delete(version);
  return [
    ...scored.map((task) => ({ task, where: `scored in ${task.sessions.join(", ")}` })),
    ...proposedTasks(events)
      .filter(({ version }) => released.has(version))
      .map((task) => ({ task, where: "practised, never scored" })),
  ];
}

/** The skeleton of the grade rows, as `gradesIn` and `wri.ts trajectory --grades` read them: a row
 *  a scored task and a row a version a comparison measured. */
function gradeRows(events: readonly LogEvent[], campaign: string): string[] {
  const starter = starterIn(events);
  const versions = [
    ...new Set(events.flatMap(({ kind, data }) => (kind === "comparison.started" ? [data.fresh] : []))),
  ].filter((digest): digest is string => isString(digest) && digest !== starter);
  return [
    ...scoredTasks(events).map(({ taskId, version }) => `task\t${campaign}\t${taskId ?? version}\t`),
    ...versions.map((digest) => `version\t${campaign}\t${digest}\t`),
  ];
}

export function tasksLines(events: readonly LogEvent[], form: "shape" | "blocks" = "blocks"): string[] {
  const tasks = listed(events);
  const lines =
    form === "shape"
      ? tasks.map(
          ({ task, where }) =>
            `${task.version.slice(0, 8)}  ${task.taskId ?? "no id"}  ${where}  ${task.input === undefined ? "none in the log" : inputPaths(task.input.publicInput)}`,
        )
      : tasks.flatMap(({ task, where }) => taskLines(task, where));
  return lines.length === 0 ? ["no comparison has scored a task"] : lines;
}

const NAMES_HARNESS = /(^|[\s"'=/])(harness\/|\.toolchain|agent\/)/;

function practiceRolesOf(log: Index) {
  const started = log.events.flatMap(({ kind, data }, at) =>
    kind === "comparison.started" ? [{ at, data }] : [],
  );
  const starter =
    starterIn(log.events) ?? log.builds.map(({ parent }) => parent).find((parent) => parent !== "") ?? null;
  const promotions = log.events.flatMap(({ kind, data }, at) =>
    kind === "harness.promoted" && isString(data.harness) ? [{ at, harness: data.harness }] : [],
  );
  const readings = new Map(
    log.compared.map(({ session, last }) => [session, isString(last.reading) ? last.reading : "no report"]),
  );
  const compared = started.flatMap(({ at, data }) =>
    isString(data.fresh) && isString(data.session)
      ? [
          {
            harness: data.fresh,
            at,
            session: data.session,
            reading: readings.get(data.session) ?? "no report",
          },
        ]
      : [],
  );
  return (solve: Solve): string => {
    if (solve.harness === "") return "not recorded";
    const reference = promotions.findLast(({ at }) => at < solve.index)?.harness ?? starter;
    if (solve.harness === starter && reference === starter) return "starter";
    if (solve.harness === reference) return "reference";
    if (solve.harness === starter) return "starter";
    const frozen = compared.filter(({ harness }) => harness === solve.harness);
    return frozen.length > 0
      ? frozen.map(({ session, reading }) => `compared ${session} (${reading})`).join(", ")
      : "practised-only";
  };
}

function practiceEditsBetween(build: Build, from: number, until: number): string {
  const calls = build.calls.filter(({ index }) => index > from && index < until);
  const files = calls.filter(({ tool }) => FILE_WRITERS.has(tool)).length;
  const shell = calls.filter(({ tool, args }) => {
    const command = asRecord(args)?.command;
    return tool === "bash" && isString(command) && NAMES_HARNESS.test(command);
  }).length;
  return `${String(files)} file-tool, ${String(shell)} shell naming the harness`;
}

export function practiceRows(events: readonly LogEvent[], only: string | null = null): string[] {
  const log = indexOf(events);
  const roleOf = practiceRolesOf(log);
  const ids = new Map(
    proposedTasks(events).map(({ version, taskId }) => [version, taskId ?? version.slice(0, 8)]),
  );
  const taskOf = (version: string) => ids.get(version) ?? version.slice(0, 8);
  const sessions = log.builds
    .filter(({ session }) => only === null || session === only)
    .map((build) => {
      const solves = practiceOf(log, build);
      const calls = callsOf(log.traces, "build").filter(
        ({ id, tool }) => id === build.session && tool === "practice",
      );
      const answered = new Set<number>();
      let previous: { readonly index: number; readonly harness: string } = {
        index: build.from,
        harness: build.parent,
      };
      const rows = solves.map((solve) => {
        const call = calls.find(({ index }) => index > solve.index);
        if (call !== undefined) answered.add(call.index);
        const before = calls.findLast(({ index }) => index < solve.index)?.index ?? build.from;
        const edits = practiceEditsBetween(build, before, solve.index);
        const state =
          solve.harness === ""
            ? `state not recorded; rests on edit calls alone: ${edits}`
            : `${solve.harness === previous.harness ? "same state" : `state moved from ${previous.harness.slice(0, 8) || "none"}`}; ${edits}`;
        if (before !== previous.index || solve.harness !== previous.harness) {
          previous = { index: before, harness: solve.harness === "" ? previous.harness : solve.harness };
        }
        return [
          build.session,
          call?.turn === null || call === undefined ? "-" : String(call.turn),
          solve.id,
          taskOf(solve.version),
          solve.harness.slice(0, 8) || "-",
          roleOf(solve),
          solve.outcome ?? "unfinished",
          solve.kind ?? "-",
          state,
        ].join("\t");
      });
      return { rows, empty: calls.filter(({ index }) => !answered.has(index)).length, solves };
    });
  const all = sessions.flatMap(({ solves }) => solves);
  const inWindow = new Set(all.map(({ id }) => id));
  const outside = only === null ? practiceRan(events).filter(({ id }) => !inWindow.has(id)).length : 0;
  const roles = countBy(all, (solve) => roleOf(solve).replace(/ \(.*$/u, ""));
  const ends = countBy(
    all,
    (solve) => `${roleOf(solve).replace(/ \(.*$/u, "")} ${solve.outcome ?? "unfinished"}`,
  );
  return [
    "practice: one row a practice solve of a Builder session (practiceOf), the role its harness held when it started, how it ended, and whether the state moved since the session's previous practice call (from the solves' harness digests; the calls that wrote the harness beside it)",
    "session\tturn\tsolve\ttask\tharness\trole\toutcome\tkind\tsince the previous practice call",
    ...sessions.flatMap(({ rows }) => rows),
    `totals: ${String(all.length)} practice solves; by role ${tally(roles)}`,
    `by role and outcome: ${tally(ends)}`,
    `practice calls that started no solve: ${String(sessions.reduce((sum, { empty }) => sum + empty, 0))}`,
    ...(outside === 0
      ? []
      : [`practice solves in no Builder session's window (practiceRan): ${String(outside)}`]),
  ];
}

async function main(args: CommandArgs): Promise<number> {
  const [named = ""] = args.positionals;
  const log = await logAcross(args.value("log") ?? named);
  const events = read(log);
  const asked = args.value("task");
  if (args.flag("rows")) {
    console.log(gradeRows(events, campaignName(log)).join("\n"));
    return 0;
  }
  if (asked !== null) {
    const found = listed(events).find(({ task }) => task.taskId === asked || task.version.startsWith(asked));
    if (found === undefined) return args.die(`${asked} is no task this log scored or released`);
    const { task, where } = found;
    console.log(
      [...taskLines(task, where).slice(0, 2), `  public:`, wholeOf(task.input?.publicInput)].join("\n"),
    );
    return 0;
  }
  console.log(tasksLines(events, args.flag("shape") ? "shape" : "blocks").join("\n"));
  return 0;
}

if (import.meta.main) {
  await runCommand({ name: "tasks", usage: USAGE, options: OPTIONS, positionals: [0, 1] }, main);
}

const REFERENCE_HOME = "reference-harness";
const NOT_RECORDED = "not recorded";

interface PairedReport {
  readonly session: string;
  readonly data: JsonObject;
  readonly pairs: readonly Paired[];
}

interface KeyedEvent {
  readonly index: number;
  readonly value: string;
  readonly data: JsonObject;
}

interface ExamSession {
  readonly session: string;
  readonly conversation: string | null;
  readonly started: number;
  readonly finished: number | null;
  readonly ended: string | null;
  readonly reference: { readonly start: string; readonly finish: string | null };
  readonly promotedWithin: readonly string[];
  readonly lastReport: string | null;
  readonly referenceHome: boolean;
  readonly tries: ReadonlyMap<string, number>;
  readonly referenceShell: { readonly naming: number; readonly of: number } | null;
  readonly proposed: readonly string[];
  readonly admitted: readonly string[];
  readonly familySpread: { readonly distinct: number; readonly top: number };
  readonly friction: { readonly tryAnswers: number; readonly tryErrors: number; readonly bashErrors: number };
  readonly billed: number | null;
  readonly scoredIn: readonly {
    readonly comparison: string;
    readonly tasks: number;
    readonly starterRead: boolean;
  }[];
}

interface Gathered {
  readonly total: number;
  readonly epochs: ReturnType<typeof epochsOf>;
  readonly admitted: ReadonlySet<string>;
  readonly proposalsBy: ReadonlyMap<string | null, readonly ReturnType<typeof proposalsOf>[number][]>;
  readonly starterReads: ReadonlySet<string>;
  readonly callsBy: ReadonlyMap<string, readonly Call[]>;
  readonly anyCall: boolean;
  readonly tries: ReadonlyMap<string, readonly string[]>;
  readonly reported: readonly PairedReport[];
  readonly finishedBy: ReadonlyMap<string, readonly KeyedEvent[]>;
  readonly reports: readonly KeyedEvent[];
  readonly promoted: readonly KeyedEvent[];
}

interface Measured {
  readonly writer: string;
  readonly harness: string;
  readonly tasks: Set<string>;
  readonly comparisons: Set<string>;
  valid: number;
  invalid: number;
  againstBest: number;
  atBest: number;
  readonly ratios: number[];
}

const str = (value: unknown): string | null => (isString(value) ? value : null);
const orNone = (value: string): string => (value === "" ? "none" : value);
const keyed = (events: readonly LogEvent[], kind: LogEvent["kind"], field: "session" | "harness") =>
  eventsOf(events, kind).flatMap(({ index, event: { data } }) => {
    const value = data[field];
    return isString(value) ? [{ index, value, data }] : [];
  });

const labelOf = (digest: string, starter: string | null) =>
  `${digest === "starter" ? digest : digest.slice(0, 8)}${digest === starter ? " starter" : ""}`;

function referenceAt(epochs: ReturnType<typeof epochsOf>, index: number): string {
  return epochs.findLast(({ from }) => from <= index)?.reference ?? "starter";
}

function readOnce(
  log: Index,
  reported: readonly PairedReport[],
): { readonly gathered: Gathered; readonly starts: readonly KeyedEvent[] } {
  const { events } = log;
  const epochs = epochsOf(events);
  const calls = callsOf(log.traces, "exam");
  const tries = Map.groupBy(log.solves, ({ comparison }) => comparison ?? "");
  return {
    starts: keyed(events, "exam.started", "session"),
    gathered: {
      total: events.length,
      epochs,
      admitted: new Set(tasksByEpoch(events).flat()),
      proposalsBy: Map.groupBy(proposalsOf(events), ({ session }) => session),
      starterReads: new Set(epochs.flatMap(({ starter_read: found }) => (found === null ? [] : [found]))),
      callsBy: Map.groupBy(calls, ({ id }) => id),
      anyCall: calls.length > 0,
      tries: new Map(
        [...tries].map(([named, solves]) => [
          named,
          solves.map(({ condition }) => log.conditions.get(condition)?.harness ?? NOT_RECORDED),
        ]),
      ),
      reported,
      finishedBy: Map.groupBy(keyed(events, "exam.finished", "session"), ({ value }) => value),
      reports: keyed(events, "comparison.reported", "session"),
      promoted: keyed(events, "harness.promoted", "harness"),
    },
  };
}

function sessionAt(started: KeyedEvent, log: Gathered): ExamSession {
  const { index, value: session, data } = started;
  const endRow = log.finishedBy.get(session)?.find((each) => each.index > index);
  const until = endRow === undefined ? log.total : endRow.index;
  const proposedRows = log.proposalsBy.get(session) ?? [];
  const proposed = proposedRows.map(({ version }) => version);
  const admitted = proposed.filter((version) => log.admitted.has(version));
  const admittedSet = new Set(admitted);
  const famCounts = Object.values(
    countBy(
      proposedRows.filter(({ version, family }) => admittedSet.has(version) && isString(family)),
      ({ family }) => family ?? "",
    ),
  );
  const own = log.callsBy.get(session) ?? [];
  const shells = own.filter(({ tool }) => tool === "bash");
  const tryAnswers = own.filter(({ tool }) => tool === "try_answer");
  const tries = new Map<string, number>();
  for (const harness of log.tries.get(session) ?? []) tries.set(harness, (tries.get(harness) ?? 0) + 1);
  return {
    session,
    conversation: str(data.conversation),
    started: index + 1,
    finished: endRow === undefined ? null : endRow.index + 1,
    ended: endRow === undefined ? null : (str(endRow.data.ended) ?? NOT_RECORDED),
    reference: {
      start: referenceAt(log.epochs, index),
      finish: endRow === undefined ? null : referenceAt(log.epochs, endRow.index),
    },
    promotedWithin: log.promoted
      .filter((each) => each.index > index && each.index < until)
      .map(({ value }) => value),
    lastReport: log.reports.findLast((each) => each.index < index)?.value ?? null,
    referenceHome: data.referenceHome === true,
    tries,
    referenceShell: log.anyCall
      ? {
          naming: shells.filter(({ args }) => {
            const command = str(args) ?? str(asRecord(args)?.command);
            return command?.includes(REFERENCE_HOME) === true;
          }).length,
          of: shells.length,
        }
      : null,
    proposed,
    admitted,
    familySpread: { distinct: famCounts.length, top: Math.max(0, ...famCounts) },
    friction: {
      tryAnswers: tryAnswers.length,
      tryErrors: tryAnswers.filter(({ isError }) => isError).length,
      bashErrors: shells.filter(({ isError }) => isError).length,
    },
    billed: isNumber(endRow?.data.billed) ? endRow.data.billed : null,
    scoredIn: log.reported.flatMap(({ session: comparison, pairs }) => {
      const tasks = pairs.filter(({ task }) => admittedSet.has(task)).length;
      return tasks === 0 ? [] : [{ comparison, tasks, starterRead: log.starterReads.has(comparison) }];
    }),
  };
}

function sessionLines(each: ExamSession, starter: string | null): string[] {
  const { reference, referenceShell } = each;
  const label = (digest: string) => labelOf(digest, starter);
  const finish = reference.finish === null ? "no end on record" : `${label(reference.finish)} at its end`;
  const promoted =
    each.promotedWithin.length === 0
      ? "none promoted within"
      : `promoted within: ${each.promotedWithin.map(label).join(", ")}`;
  const tries = orNone(
    [...each.tries].map(([harness, count]) => `${String(count)} under ${label(harness)}`).join(", "),
  );
  const shell =
    referenceShell === null
      ? NOT_RECORDED
      : `${String(referenceShell.naming)} of ${String(referenceShell.of)}`;
  const scored = orNone(
    each.scoredIn
      .map(
        ({ comparison, tasks, starterRead }) =>
          `${comparison}${starterRead ? " (starter read)" : ""} ${String(tasks)}`,
      )
      .join(", "),
  );
  const lineSpan =
    each.finished === null ? "open" : `${String(each.finished)} (${each.ended ?? NOT_RECORDED})`;
  const perHeld =
    each.billed !== null && each.admitted.length > 0
      ? ` ($${(each.billed / each.admitted.length).toFixed(2)}/held)`
      : " (zero-yield)";
  const costPart = each.billed === null ? "billed n/a" : `billed $${each.billed.toFixed(2)}${perHeld}`;
  const famPart =
    each.familySpread.distinct === 0
      ? "families none"
      : `${String(each.familySpread.distinct)} families (largest ${String(each.familySpread.top)}/${String(each.admitted.length)})`;
  return [
    `${each.session}: ${each.conversation === null ? "opens a conversation" : `continues ${each.conversation}`}; lines ${String(each.started)} to ${lineSpan}; reference ${label(reference.start)} at its start, ${finish}; ${promoted}; last report before it: ${each.lastReport ?? "none"}`,
    `  reference copy in its home: ${String(each.referenceHome)}; tries solved: ${tries}; shell calls naming ${REFERENCE_HOME}/: ${shell}; try_answer ${String(each.friction.tryAnswers)} (${String(each.friction.tryErrors)} err), bash err ${String(each.friction.bashErrors)}`,
    `  admitted ${String(each.admitted.length)} of ${String(each.proposed.length)} proposed (${famPart}; ${costPart}); tallied later in: ${scored}`,
  ];
}

function tick(row: Measured, pair: Paired, side: "old" | "fresh", best: number | null): void {
  const rule = pair.objective;
  if (rule === undefined) return;
  row.tasks.add(pair.task);
  for (const ok of pair[side]) {
    if (ok) row.valid += 1;
    else row.invalid += 1;
  }
  for (const measure of rule[side]) {
    if (measure === null || best === null) continue;
    row.againstBest += 1;
    if (gainOver(rule, best, measure) < GAP_FLOOR) row.atBest += 1;
    if (rule.scale === "unit") row.ratios.push(1 - gainOver(rule, best, measure));
    else if (best > 0 && measure >= 0) row.ratios.push(measure / best);
  }
}

function measuredOf(events: readonly LogEvent[], reported: readonly PairedReport[]): Measured[] {
  const writers = writersOf(events);
  const bests = poolOf(events).bests;
  const rows = new Map<string, Measured>();
  for (const { session, data, pairs } of reported) {
    const starter = str(data.starter);
    for (const pair of pairs) {
      const writer = writers.get(pair.task) ?? OPENING;
      for (const side of ["old", "fresh"] as const) {
        const digest = str(data[side]);
        if (digest === null || pair.objective === undefined) continue;
        const harness = labelOf(digest, starter);
        const key = `${writer} ${harness}`;
        const row = rows.get(key) ?? {
          writer,
          harness,
          tasks: new Set(),
          comparisons: new Set(),
          valid: 0,
          invalid: 0,
          againstBest: 0,
          atBest: 0,
          ratios: [],
        };
        rows.set(key, row);
        row.comparisons.add(session);
        tick(row, pair, side, bests.get(pair.task) ?? null);
      }
    }
  }
  return [...rows.values()];
}

function tableLines(rows: readonly Measured[], order: readonly string[]): string[] {
  if (rows.length === 0) return ["no comparison tallied a task under an objective"];
  const rank = (writer: string) => (writer === OPENING ? -1 : order.indexOf(writer));
  return [
    "writer, harness: tasks, valid solves (invalid), at the author's best within the floor of the valid measures on tasks with a best on record, median measure over best, comparisons",
    ...rows
      .toSorted((one, other) => rank(one.writer) - rank(other.writer))
      .map((row) => {
        const ratio = median(row.ratios);
        return `${row.writer}, ${row.harness}: ${String(row.tasks.size)} tasks, ${String(row.valid)} valid (${String(row.invalid)}), at best ${String(row.atBest)} of ${String(row.againstBest)}, median over best ${ratio === null ? "none" : ratio.toFixed(2)}, in ${[...row.comparisons].join(" ")}`;
      }),
  ];
}

function saturationLines(log: Index, reported: readonly PairedReport[], order: readonly string[]): string[] {
  if (reported.length === 0) return [];
  const bests = poolOf(log.events).bests;
  const doa = firstComparisonDoa(log.events, reported, bests);
  const solveById = new Map(log.solves.map((solve) => [solve.id, solve]));
  const taskIdByVersion = new Map(
    log
      .of("task.proposed")
      .flatMap((data) =>
        isString(data.version) && isString(data.taskId) ? [[data.version, data.taskId] as const] : [],
      ),
  );
  const judgeByCompTask = new Map<string, number>();
  for (const data of log.of("referee.pair")) {
    if (!isString(data.comparison) || !isString(data.task) || !isNumber(data.billed)) continue;
    const key = `${data.comparison}:${data.task}`;
    judgeByCompTask.set(key, (judgeByCompTask.get(key) ?? 0) + data.billed);
  }
  const previouslySaturated = new Set<string>();
  let [totalDraws, satRedraws, redrawSolveBilled, redrawJudgeBilled] = [0, 0, 0, 0];
  const draws = reported.flatMap(({ session, data, pairs }) => {
    const reference = isString(data.old) ? data.old : "";
    return pairs.map((pair) => ({ session, reference, pair }));
  });
  for (const { session, reference, pair } of draws) {
    totalDraws += 1;
    const key = `${reference}:${pair.task}`;
    const saturated = isSaturatedOnReference(pair, bests.get(pair.task) ?? null);
    if (previouslySaturated.has(key)) {
      satRedraws += 1;
      const ids = [...(pair.solves?.old ?? []), ...(pair.solves?.fresh ?? [])];
      redrawSolveBilled += ids.reduce((sum, id) => sum + (solveById.get(id)?.billed ?? 0), 0);
      const taskId = taskIdByVersion.get(pair.task);
      if (taskId !== undefined) redrawJudgeBilled += judgeByCompTask.get(`${session}:${taskId}`) ?? 0;
    }
    if (saturated) previouslySaturated.add(key);
  }
  const rank = (writer: string) => (writer === OPENING ? -1 : order.indexOf(writer));
  const byWriter = [...doa.byWriter]
    .toSorted(([left], [right]) => rank(left) - rank(right))
    .map(([writer, { doa: dead, total }]) => `${writer} ${String(dead)}/${String(total)}`);
  const pctOf = (num: number, den: number) => (den === 0 ? "0%" : `${((100 * num) / den).toFixed(1)}%`);
  return [
    `first-comparison DOA (reference valid on all solves, no code headroom): ${String(doa.totalDoa)}/${String(doa.totalFirst)} (${pctOf(doa.totalDoa, doa.totalFirst)}); by writer: ${byWriter.join(", ") || "none"}`,
    `saturated redraws: ${String(satRedraws)}/${String(totalDraws)} draws (${pctOf(satRedraws, totalDraws)}), billed $${(redrawSolveBilled + redrawJudgeBilled).toFixed(2)} (solves $${redrawSolveBilled.toFixed(2)}, judge $${redrawJudgeBilled.toFixed(2)})`,
  ];
}

export function aimRows(events: readonly LogEvent[]): string[] {
  const log = indexOf(events);
  const reported = log.compared.map((each) => ({
    session: each.session,
    data: each.last,
    pairs: each.pairs(),
  }));
  const { starts, gathered } = readOnce(log, reported);
  const sessions = starts.map((started) => sessionAt(started, gathered));
  if (sessions.length === 0) return ["aim: the log holds no Examiner writing session"];
  const starter = reported.map(({ data }) => data.starter).find(isString) ?? null;
  const unrecorded = sessions.some(({ referenceShell }) => referenceShell === null);
  const order = sessions.map(({ session }) => session);
  return [
    "aim: each Examiner writing session as the log records it, then each side's measures on the tasks each session wrote, against the author's best on record, plus DOA and saturated-redraw waste; counts and digest prefixes only",
    ...(unrecorded ? [`${NOT_RECORDED}: a field or call this log's code did not write`] : []),
    ...sessions.flatMap((each) => sessionLines(each, starter)),
    ...tableLines(measuredOf(events, reported), order),
    ...saturationLines(log, reported, order),
  ];
}

const SHINGLE = 3;
const NEAR_FLOOR = 0.55;

function shinglesOf(value: string): Set<string> {
  const words = value.toLowerCase().match(/[a-z0-9]+/gu) ?? [];
  const out = new Set<string>();
  if (words.length < SHINGLE) {
    if (words.length > 0) out.add(words.join(" "));
    return out;
  }
  for (let i = 0; i <= words.length - SHINGLE; i += 1) {
    out.add(words.slice(i, i + SHINGLE).join(" "));
  }
  return out;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared += 1;
  return shared / (a.size + b.size - shared);
}

export function nearnessRows(events: readonly LogEvent[]): string[] {
  const tasks = [...proposedTasks(events).values()].map((task) => ({
    id: task.taskId ?? task.version,
    session: task.session ?? "none",
    grams: shinglesOf(capturedJsonStringify(task.input?.publicInput ?? null)),
  }));
  if (tasks.length < 2) return ["nearness: fewer than two proposed tasks on record"];
  const pairs: { session: string; id: string; nearest: string; score: number }[] = [];
  for (let i = 1; i < tasks.length; i += 1) {
    const current = tasks[i];
    if (current === undefined) continue;
    let bestScore = 0;
    let bestId = "";
    for (let j = 0; j < i; j += 1) {
      const earlier = tasks[j];
      if (earlier === undefined) continue;
      const score = jaccard(current.grams, earlier.grams);
      if (score > bestScore) {
        bestScore = score;
        bestId = earlier.id;
      }
    }
    if (bestScore >= NEAR_FLOOR) {
      pairs.push({ session: current.session, id: current.id, nearest: bestId, score: bestScore });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  return [
    `nearness: ${String(pairs.length)} of ${String(tasks.length)} proposed tasks reach >= ${NEAR_FLOOR.toFixed(2)} 3-gram Jaccard wording overlap with an earlier task`,
    ...(pairs.length === 0
      ? ["none"]
      : [
          "session\ttask\tnearest\tjaccard",
          ...pairs.slice(0, 40).map((p) => `${p.session}\t${p.id}\t${p.nearest}\t${p.score.toFixed(2)}`),
        ]),
  ];
}
