/**
 * The move table replayed over a campaign's log, one row a change point: each recorded
 * `campaign.move` beside what this tree's table names just before it (`decidedOn`), each point
 * where the replayed move changes and how long it stood, the Builder's `wait` calls and the
 * Examiner's sessions. An `admissible` row marks where admission first refused no comparison.
 *
 *   bun tools/wri/table-timeline.ts <log>
 */
import { type ScheduledAction, short } from "#src/campaign/move.ts";
import { nextAction } from "#src/campaign/scheduler.ts";
import { type EventKind, eventsOf, type LogEvent, TRACE_KINDS } from "#src/kernel/log.ts";
import { roleOf, type Span, spansOf, spendOf, unionMs, waitsOf } from "#src/kernel/meter.ts";
import { AT_A_LIMIT } from "#src/kernel/reports.ts";
import { type Solve as KernelSolve, solvesIn } from "#src/kernel/solves.ts";
import { type Call, degradations, tracesIn, type Turn } from "#src/kernel/trace.ts";
import { HOUR_MS, MINUTE_MS } from "#src/meta/clock.ts";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { asRecord, isNumber, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { dirname, join, resolve } from "#src/meta/path.ts";
import { countBy, median } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import { codeOf } from "#tools/campaign/campaign.ts";
import { type Receipt, receipts } from "#tools/runs/receipt.ts";
import { logEvents, openComparisons } from "#tools/runs/registry.ts";
import { builderWaits, firstComparisonDelay, planOn, poolOn, waitedIn } from "#tools/runs/view.ts";
import {
  type Compared,
  emitIf,
  fired,
  type Index,
  measured,
  percent,
  printRows,
  share,
  type Solve,
  strings,
  tally,
  text,
  type Trigger,
} from "./folds.ts";

interface Table {
  readonly decided: ScheduledAction;
  readonly key: string;
}

interface Change {
  readonly upTo: number;
  readonly table: Table;
  readonly hours: number;
  readonly waited: number;
  readonly until: string;
}

const CAMPAIGN_ENDED = "campaign.ended";
const EXAM_STARTED = "exam.started";
const EXAM_FINISHED = "exam.finished";
const POINTS: readonly EventKind[] = [
  "campaign.opened",
  "campaign.move",
  "campaign.word",
  CAMPAIGN_ENDED,
  "comparison.started",
  "comparison.reported",
  "harness.promoted",
  "harness.reverted",
  "build.checkpoint",
  "build.started",
  "build.finished",
  EXAM_STARTED,
  EXAM_FINISHED,
];
/** The events between two points that can move the table without being a point themselves. */
const FINE: readonly EventKind[] = ["task.proposed", "task.state", "task.feasible"];
const EXAM_BOUNDS: readonly EventKind[] = [EXAM_STARTED, EXAM_FINISHED];
const MOVED = "campaign.move";
const NOT_RECORDED = "not recorded";
const REPO = resolve(import.meta.dir, "../..");

const named = (harness: string) => (harness.length > 16 ? short(harness) : harness);

function keyOf(decided: ScheduledAction): string {
  const head = `${decided.move}/${decided.code}`;
  if (decided.move === "compare") {
    return `${head} ${named(decided.fresh)} against ${named(decided.reference)}`;
  }
  if (decided.move === "promote") return `${head} ${short(decided.harness)}`;
  if (decided.move === "end") return `${head} ${decided.ending}`;
  return head;
}

/** Non-trace events plus the last `solve.turn` of each `turns-ended` solve (`poolOf` reads no other
 *  trace events), keeping each kept event's raw log index for prefix mapping. */
function compactReplay(events: readonly LogEvent[]) {
  const turnsEnded = new Set(
    eventsOf(events, "solve.finished").flatMap(({ event: { data } }) =>
      isString(data.solve) && asRecord(data.ending)?.kind === "turns-ended" ? [data.solve] : [],
    ),
  );
  const lastTurn = new Map<string, number>();
  for (const { index, event } of eventsOf(events, "solve.turn")) {
    if (isString(event.data.solve) && turnsEnded.has(event.data.solve)) lastTurn.set(event.data.solve, index);
  }
  const keepTurns = new Set(lastTurn.values());
  const raw: number[] = [];
  const compact: LogEvent[] = [];
  for (const [index, event] of events.entries()) {
    if (!TRACE_KINDS.has(event.kind) || keepTurns.has(index)) {
      raw.push(index);
      compact.push(event);
    }
  }
  const cutOf = (upTo: number): number => {
    let [lo, hi] = [0, raw.length];
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((raw[mid] ?? upTo) < upTo) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const prefixes = new Map<number, LogEvent[]>();
  const prefixAt = (upTo: number): { readonly cut: number; readonly prefix: LogEvent[] } => {
    const cut = cutOf(upTo);
    const cached = prefixes.get(cut);
    if (cached !== undefined) return { cut, prefix: cached };
    const prefix = compact.slice(0, cut);
    prefixes.set(cut, prefix);
    return { cut, prefix };
  };
  const tables = new Map<number, Table>();
  const pools = new Map<number, ReturnType<typeof poolOn>>();
  return {
    tableAt: (upTo: number): Table => {
      const { cut, prefix } = prefixAt(upTo);
      const known = tables.get(cut);
      if (known !== undefined) return known;
      const decided = nextAction(prefix, planOn(prefix));
      const table = { decided, key: keyOf(decided) };
      tables.set(cut, table);
      return table;
    },
    poolAt: (upTo: number) => {
      const { cut, prefix } = prefixAt(upTo);
      const known = pools.get(cut);
      if (known !== undefined) return known;
      const pool = poolOn(prefix, prefix.length);
      pools.set(cut, pool);
      return pool;
    },
  };
}

/** The table is read just before each point event, so a move's own row and the point share one replay. */
function changesOf(events: readonly LogEvent[], tableAt: (upTo: number) => Table): number[] {
  const points = [...eventsOf(events, POINTS).map(({ index }) => index), events.length];
  const fine = eventsOf(events, FINE).map(({ index }) => index + 1);
  const changes: number[] = [];
  let before = -1;
  for (const point of points) {
    if (point <= before || point === 0) continue;
    const key = tableAt(point).key;
    if (before !== -1 && key === tableAt(before).key) {
      before = point;
      continue;
    }
    const between =
      before === -1 ? [] : [before + 1, ...fine.filter((upTo) => upTo > before + 1 && upTo < point)];
    let [low, high] = [0, between.length];
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (tableAt(between[middle] ?? point).key === key) high = middle;
      else low = middle + 1;
    }
    changes.push(between[low] ?? point);
    before = point;
  }
  return changes;
}

function tableDecisionsOf(
  events: readonly LogEvent[],
  tableAt: (upTo: number) => Table,
  waits: readonly Call[],
) {
  const changes = changesOf(events, tableAt);
  const moves = eventsOf(events, MOVED);
  const end = events.at(-1)?.at ?? "";
  return changes.map((upTo, index): Change => {
    const table = tableAt(upTo);
    const next = changes[index + 1];
    const began =
      moves.find(({ index: at, event }) => at >= upTo && event.data.move === table.decided.move)?.index ?? -1;
    const cut = next ?? events.length;
    const ran = began !== -1 && began < cut;
    const from = events[Math.max(0, upTo - 1)]?.at ?? end;
    const to = ran ? (events[began]?.at ?? end) : (events[cut - 1]?.at ?? end);
    const until = ran
      ? `the move began at line ${String(began + 1)}`
      : next === undefined
        ? "the log ends"
        : `the table named another at line ${String(next)}`;
    return {
      upTo,
      table,
      hours: (Date.parse(to) - Date.parse(from)) / HOUR_MS,
      waited: waitedIn(waits, from, to),
      until,
    };
  });
}

function examinerLine({ kind, data }: LogEvent): string {
  const session = isString(data.session) ? data.session : "?";
  if (kind === "exam.started") return `examiner ${session} started`;
  const held = Array.isArray(data.held) ? data.held.length : data.held;
  const seconds = isNumber(data.seconds) ? `${(data.seconds / 3600).toFixed(2)} h` : "seconds not recorded";
  return `examiner ${session} ${isString(data.ended) ? data.ended : "finished"} after ${seconds}, ${isNumber(held) ? String(held) : NOT_RECORDED} held`;
}

function timelineLines(events: readonly LogEvent[], here: string): string[] {
  const { tableAt, poolAt } = compactReplay(events);
  const conditions = eventsOf(events, "condition.recorded").flatMap(({ index, event: { data } }) => {
    const host = asRecord(data.condition)?.host;
    return isString(host) ? [{ index, host }] : [];
  });
  const ranAt = (index: number) => {
    const digest = conditions.findLast((each) => each.index <= index)?.host ?? null;
    if (digest === null) return NOT_RECORDED;
    return `${digest === here ? "=" : ""}${digest.slice(0, 8)}`;
  };
  const waits = builderWaits(events);
  const rows = new Map<number, string[]>();
  const put = (index: number, what: string) => {
    const at = (events[index]?.at ?? "").slice(0, 16);
    const row = `${String(index + 1).padStart(6)}  ${at}Z  ${ranAt(index).padEnd(12)}  ${what}`;
    rows.set(index, [...(rows.get(index) ?? []), row]);
  };
  for (const change of tableDecisionsOf(events, tableAt, waits)) {
    const { upTo, table, hours, waited, until } = change;
    put(
      Math.max(0, upTo - 1),
      `table      replayed ${table.key} · ${poolAt(upTo).text} · named ${hours.toFixed(2)} h, ${waited.toFixed(2)} h of it inside Builder waits, until ${until}`,
    );
  }
  const delay = firstComparisonDelay(events);
  if (delay !== null) {
    put(
      delay.index,
      `admissible first comparison from ${(events[delay.index]?.at ?? "").slice(11, 19)}: ${poolAt(delay.index + 1).text} · ${delay.summary}`,
    );
  }
  const moves = eventsOf(events, MOVED);
  const lastMove = moves.at(-1)?.index ?? events.length;
  const endedAfter = (eventsOf(events, CAMPAIGN_ENDED).at(-1)?.index ?? -1) >= lastMove;
  const open = endedAfter ? [] : openAt(events);
  const moveSessions = new Set(moves.map(({ event: { data } }) => data.session));
  const unmatched = open.filter((id) => !moveSessions.has(id));
  for (const { index, event } of moves) {
    const { data } = event;
    const fieldText = (value: unknown) => (isString(value) ? value : NOT_RECORDED);
    const recorded = `${fieldText(data.move)}/${fieldText(data.code)}${isString(data.session) ? ` ${data.session}` : ""}`;
    const mine = open.filter((id) => id === data.session);
    const left = index === lastMove ? [...mine, ...unmatched] : mine;
    const last = left.length > 0 ? ` · begun, ${left.join(", ")} open at the log's end` : "";
    const pool = data.move === "compare" ? ` · ${poolAt(index).text}` : "";
    put(index, `move       recorded ${recorded.padEnd(24)} replayed ${tableAt(index).key}${pool}${last}`);
  }
  for (const { index, at, ms } of waits) {
    const from = new Date(Date.parse(at) - (ms ?? 0)).toISOString();
    put(
      index,
      `wait       Builder wait from ${from.slice(11, 19)} to ${at.slice(11, 19)} (${((ms ?? 0) / MINUTE_MS).toFixed(1)} min)`,
    );
  }
  for (const { index, event } of eventsOf(events, EXAM_BOUNDS)) put(index, examinerLine(event));
  const distinct = [...new Set(conditions.map(({ host }) => host))];
  return [
    `table-timeline: this tree's table (host-code digest ${here.slice(0, 8)}) replayed on each prefix of the log; "recorded" is the log's own, "replayed" this tree's`,
    distinct.some((each) => each !== here)
      ? `warning: the log ran under ${distinct.map((each) => each.slice(0, 8)).join(", ")}; on a row without "=" the replayed move is this tree's rule on an old log`
      : `the log ran under this tree's digest${distinct.length === 0 ? " (no condition recorded)" : ""}`,
    `a table row stands at the last line it read; a move row's replay reads the lines before the move`,
    `  line  at                 ran under     row`,
    ...[...rows].toSorted(([one], [other]) => one - other).flatMap(([, lines]) => lines),
  ];
}

if (import.meta.main) printRows("table-timeline", (log) => timelineLines(logEvents(log), codeOf(REPO).host));

const DEADLINE_BOUND_SHARE = 0.95;
const LOAD_MOVED = 2;
const LOAD_WORTH_A_LINE = 4;
const MIRRORS = ["offo", "foof"] as const;
const SILENCE_SOLVES = 5;
const SILENCE_FLOOR_SECONDS = 600;
const SILENCES_NAMED = 5;
const BURST_MS = 1000;
const BETWEEN_MOVES = "between moves";
const WAIT_KINDS = ["provider", "network", "load"] as const;

const atALimit = (solve: Solve) =>
  AT_A_LIMIT.has(solve.kind) ||
  solve.limit !== null ||
  (solve.wallSeconds > 0 && solve.seconds > solve.wallSeconds * DEADLINE_BOUND_SHARE);
const limitOf = (solve: Solve) => (AT_A_LIMIT.has(solve.kind) ? solve.kind : solve.limit) ?? "wall share";

const tallied = ({ own, scoring }: Compared) => {
  const versions = new Set(strings(own.versions));
  return scoring.filter((solve) => versions.has(solve.version));
};

function limitTriggers(log: Index): Trigger[] {
  const misses = (solves: readonly Solve[]) => solves.filter((solve) => solve.outcome === "fail");
  const detail = (missed: readonly Solve[]) => {
    const at = missed.filter(atALimit);
    const told = [...new Set(at.flatMap((solve) => (solve.modelTurns === null ? [] : [solve.modelTurns])))];
    const bound = told.length === 0 ? "" : `; turns ${told.toSorted((a, b) => a - b).join(", ")}`;
    return { at: at.length, of: `(${tally(countBy(at, limitOf))}${bound})` };
  };
  const compared = log.compared.flatMap((each) => {
    const { session, own } = each;
    const missed = misses(tallied(each));
    const side = (harness: JsonValue | undefined) => {
      const mine = missed.filter((solve) => solve.harness === harness);
      return share(mine.filter(atALimit).length, mine.length);
    };
    const { at, of } = detail(missed);
    return emitIf(
      at !== 0,
      "MISSES AT A LIMIT",
      `${session}: ${side(own.old)} reference misses and ${side(own.fresh)} new at a limit ${of}`,
    );
  });
  const started = new Set(log.of("comparison.started").map((start) => text(start.session)));
  const outside = misses(log.solves.filter((solve) => !started.has(solve.comparison ?? "")));
  const { at, of } = detail(outside);
  return [
    ...compared,
    ...emitIf(
      at > 0,
      "MISSES AT A LIMIT",
      `outside a comparison: ${share(at, outside.length)} misses at a limit ${of}`,
    ),
  ];
}

function servedTriggers(log: Index, results: ReturnType<typeof scoredOf>): Trigger[] {
  const degraded = degradations(log.events);
  const servedBy = Map.groupBy(
    degraded.filter((row) => row.seat === "solve"),
    (row) => row.id,
  );
  const otherModel = results.flatMap(({ session, own, scoring }) => {
    const other = scoring.filter((solve) => servedBy.has(solve.id));
    const under = other.filter((solve) => solve.harness === own.old).length;
    const models = other.flatMap((solve) => (servedBy.get(solve.id) ?? []).map((row) => row.served));
    return emitIf(
      other.length > 0,
      "SERVED ANOTHER MODEL",
      `${session}: ${share(other.length, scoring.length)} solves, ${String(under)} of them under the reference harness; ${tally(
        countBy(models, (model) => model),
      )}`,
    );
  });
  const turns = degraded.reduce((sum, row) => sum + row.turns, 0);
  return [
    ...otherModel,
    ...emitIf(
      otherModel.length === 0 && turns > 0,
      "SERVED ANOTHER MODEL",
      `the campaign: ${plural(turns, "turn")} in ${String(new Set(degraded.map((row) => row.id)).size)} sessions and solves, none a comparison's scored solve; served by ${[...new Set(degraded.map((row) => row.served))].join(", ")}`,
    ),
  ];
}

const scoredOf = (log: Index) =>
  log.compared.map((each) => ({ ...each, scoring: tallied(each).filter(measured) }));

export function deadlineTriggers(log: Index): Trigger[] {
  const results = scoredOf(log);
  const deadlineShares = results.flatMap(({ session, own, scoring }) => {
    if (own.old === own.fresh) return [];
    const under = (harness: JsonValue | undefined) =>
      median(
        scoring.flatMap((solve) =>
          solve.harness === harness && solve.wallSeconds > 0 ? [solve.seconds / solve.wallSeconds] : [],
        ),
      );
    const [before, after] = [under(own.old), under(own.fresh)];
    return before === null || after === null
      ? []
      : [
          fired(
            "WALL SHARE",
            `${session}: median ${percent(before)} under the reference harness, ${percent(after)} under the new`,
          ),
        ];
  });
  const loads = results.flatMap(({ session, scoring }) => {
    const at = scoring.flatMap((solve) => (solve.load === null ? [] : [solve.load]));
    const middle = median(at);
    if (middle === null) return [];
    const halves = [at.slice(0, at.length / 2), at.slice(at.length / 2)].flatMap(
      (half) => median(half) ?? [],
    );
    const cores = scoring.findLast((solve) => solve.cores !== null)?.cores ?? null;
    return [{ session, middle, most: Math.max(...at), cores, halves }];
  });
  const loaded = loads.flatMap(({ session, middle, most, cores }) =>
    cores !== null && middle > cores
      ? [
          fired(
            "HOST LOADED",
            `${session}: load ${middle.toFixed(1)} at the median and ${most.toFixed(1)} at most when its solves started, on ${plural(cores, "core")}`,
          ),
        ]
      : [],
  );
  const outOfTurn = results.flatMap(({ session, own, scoring }) => {
    if (own.old === own.fresh) return [];
    const tasks = Map.groupBy(
      scoring.toSorted((one, other) => one.index - other.index),
      (solve) => solve.version,
    );
    const late = [...tasks.values()].filter((solves) => {
      const order = solves.map((solve) => (solve.harness === own.old ? "o" : "f")).join("");
      return !MIRRORS.some((mirror) => mirror.repeat(order.length).startsWith(order));
    }).length;
    return emitIf(
      late > 0,
      "STARTS OUT OF TURN",
      `${session}: ${share(late, tasks.size)} tasks started their harnesses' solves out of turn`,
    );
  });
  const middles = loads.flatMap(({ halves }) => halves);
  const [calmest, busiest] = [Math.min(...middles), Math.max(...middles)];
  return [
    ...limitTriggers(log),
    ...deadlineShares,
    ...loaded,
    ...outOfTurn,
    ...servedTriggers(log, results),
    ...emitIf(
      busiest >= LOAD_WORTH_A_LINE && busiest >= calmest * LOAD_MOVED,
      "LOAD MOVED",
      `median load when each comparison's solves started, its first half then its second: ${loads.map(({ session, halves }) => `${session} ${halves.map((half) => half.toFixed(1)).join(" then ")}`).join("; ")}`,
    ),
  ];
}

export function hoursLine(log: Index): string {
  const spans = spansOf(log.events);
  const [first, last] = [Date.parse(log.events[0]?.at ?? ""), Date.parse(log.events.at(-1)?.at ?? "")];
  const whole = Number.isNaN(first) ? 0 : last - first;
  const parts = new Map<string, number>();
  for (const { part, from, until } of spans) parts.set(part, (parts.get(part) ?? 0) + until - from);
  const waits = waitsOf(log.events);
  const promotions = log.of("harness.promoted").length;
  const hours = (ms: number) => (ms / HOUR_MS).toFixed(1);
  const spanParts = [...parts]
    .toSorted(([, a], [, b]) => b - a)
    .concat([[BETWEEN_MOVES, whole - unionMs(spans)]])
    .map(([part, ms]) => `${part} ${hours(ms)} (${whole > 0 ? ((ms / whole) * 100).toFixed(0) : "0"}%)`);
  const waited = unionMs(waits);
  const kinds = WAIT_KINDS.filter((kind) => waits.some((wait) => wait.kind === kind)).map(
    (kind) => `${kind} ${hours(unionMs(waits.filter((wait) => wait.kind === kind)))}`,
  );
  const perPromotion =
    promotions > 0
      ? `; ${hours(whole / promotions)} h per promotion, ${hours((whole - waited) / promotions)} h excluding recorded waits`
      : "";
  return `hours: elapsed open spans (overlapping), ${spanParts.join(", ")}, of ${hours(whole)}; recorded waits ${hours(waited)} h${kinds.length > 0 ? ` (${kinds.join(", ")})` : ""}${perPromotion}`;
}

function causeOf(log: Index, spans: readonly Span[], index: number, gap: number): string {
  const end = Date.parse(log.events[index]?.at ?? "");
  const burst: LogEvent[] = [];
  for (let i = index; i < log.events.length; i += 1) {
    const event = log.events[i];
    if (event === undefined || Date.parse(event.at) - end > BURST_MS) break;
    burst.push(event);
  }
  const traces = tracesIn(burst);
  const command = traces.find((each) => each.part === "call" && each.ms !== null && each.ms * 2 >= gap);
  if (command !== undefined) return `${roleOf(command.seat) ?? command.seat} command`;
  const turn = traces.find((each): each is Turn => each.part === "turn");
  if (turn !== undefined) {
    const output = turn.usage?.output;
    return `${roleOf(turn.seat) ?? turn.seat} turn${isNumber(output) ? ` (${output.toLocaleString("en-US")} output tokens)` : ""}`;
  }
  const open = spans.some(({ from, until }) => from <= end - gap && end - gap < until);
  return open ? `before ${log.events[index]?.kind ?? ""}` : BETWEEN_MOVES;
}

export function costTriggers(log: Index): Trigger[] {
  const scaled = (median(log.solves.filter(measured).map((solve) => solve.seconds)) ?? 0) * SILENCE_SOLVES;
  const threshold = Math.max(scaled, SILENCE_FLOOR_SECONDS) * 1000;
  const why =
    scaled > SILENCE_FLOOR_SECONDS
      ? `${String(SILENCE_SOLVES)} times the median measured solve`
      : "the floor";
  const gaps: { index: number; gap: number }[] = [];
  let prev = Date.parse(log.events[0]?.at ?? "");
  for (let index = 1; index < log.events.length; index += 1) {
    const at = Date.parse(log.events[index]?.at ?? "");
    const gap = at - prev;
    if (gap > threshold) gaps.push({ index, gap });
    prev = at;
  }
  gaps.sort((a, b) => b.gap - a.gap);
  const spans = gaps.length > 0 ? spansOf(log.events) : [];
  const gapLines = gaps
    .slice(0, SILENCES_NAMED)
    .map(
      ({ index, gap }) =>
        `${(gap / MINUTE_MS).toFixed(1)} min ${causeOf(log, spans, index, gap)} (lines ${String(index)}-${String(index + 1)})`,
    );
  const spend = spendOf(log.events);
  const total = spend.reduce((sum, [, dollars]) => sum + dollars, 0);
  const [[leader, most] = ["", 0]] = spend;
  const delay = firstComparisonDelay(log.events);
  return [
    ...emitIf(delay?.long === true, "FIRST COMPARISON HELD OFF", `admissible ${delay?.summary ?? ""}`),
    ...emitIf(
      gaps.length > 0,
      "LONG SILENCES",
      `${plural(gaps.length, "gap")} over ${(threshold / MINUTE_MS).toFixed(1)} min, ${why}: ${gapLines.join("; ")}`,
    ),
    ...emitIf(
      total > 0 && leader !== "solver" && most > total / 2,
      "SPEND LED BY A ROLE",
      `${leader}: ${percent(most / total)} of billed dollars`,
    ),
  ];
}

type Launch = Receipt & { readonly session: string };
const SESSION_ENDS = new Set(["build.finished", EXAM_FINISHED, "draft.finished"]);
const STEP_STARTS: ReadonlySet<string> = new Set([EXAM_STARTED, "build.started"]);
const STEP_ENDS: ReadonlySet<string> = new Set([EXAM_FINISHED, "build.finished"]);
const KILLED = "killed";
const OPENED_MS = 1000;

function launchLogLines(log: string, launch: Launch, extension: "out" | "err"): string {
  const file = join(dirname(log), `launch-${launch.session}.${extension}`);
  if (!existsSync(file)) return `no .${extension}`;
  const content = readFileSync(file, "utf8");
  const count = content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
  return `.${extension} ${plural(count, "line")}`;
}

function launchStartOf(events: readonly LogEvent[], at: string, from: number): number {
  const time = Date.parse(at);
  const found = events.findIndex((event, index) => index >= from && Date.parse(event.at) >= time);
  const start = found === -1 ? events.length : found;
  const before = events[start - 1];
  return start - 1 >= from && before?.kind === "campaign.opened" && time - Date.parse(before.at) <= OPENED_MS
    ? start - 1
    : start;
}

function openAt(events: readonly LogEvent[]): string[] {
  const active = new Map<string, { id: string; at: number }>();
  const unnamed: { id: string; at: number }[] = [];
  for (const [at, { kind, data }] of events.entries()) {
    if (kind === CAMPAIGN_ENDED) active.clear();
    if (!isString(data.session)) continue;
    const seat = kind.slice(0, 4);
    if (STEP_STARTS.has(kind)) active.set(seat, { id: data.session, at });
    const open = STEP_ENDS.has(kind) ? active.get(seat) : undefined;
    if (open?.id !== data.session) continue;
    active.delete(seat);
    if (!isString(data.ended)) unnamed.push(open);
  }
  return [
    ...[...active.values(), ...unnamed].toSorted((a, b) => a.at - b.at).map(({ id }) => id),
    ...openComparisons(events),
  ];
}

function stretchLines(
  events: readonly LogEvent[],
  every: readonly KernelSolve[],
  from: number,
  to: number,
): string[] {
  const stretch = events.slice(from, to);
  const last = stretch.at(-1);
  const label = (value: unknown) => (isString(value) ? value : "unnamed");
  const endings = stretch.flatMap(({ kind, data }) => (kind === CAMPAIGN_ENDED ? [label(data.ending)] : []));
  const killed = stretch.flatMap(({ kind, data }) =>
    SESSION_ENDS.has(kind) && data.ended === KILLED ? [label(data.session)] : [],
  );
  const solves = every.filter(({ started }) => started >= from && started < to);
  const solvesKilled = solves.filter(({ ending }) => ending?.kind === KILLED).length;
  const unended = solves.filter(({ finished }) => finished === null || finished >= to).length;
  const open = openAt(events.slice(0, to));
  return [
    last === undefined
      ? "  no event in its stretch"
      : `  ${plural(stretch.length, "event")}, lines ${String(from + 1)} to ${String(to)}; the last ${last.kind} at ${last.at}`,
    `  campaign.ended: ${endings.length === 0 ? "none" : endings.join(", ")}`,
    `  open where the stretch ends: ${open.length === 0 ? "nothing" : open.join(", ")}`,
    `  ended killed: ${plural(killed.length, "session")}${killed.length === 0 ? "" : ` (${killed.join(", ")})`}, ${plural(solvesKilled, "solve")} of ${String(solves.length)} begun; ${String(unended)} begun with no end in it`,
  ];
}

export function launchLines(log: string, events: readonly LogEvent[]): string[] {
  const launches = receipts(log);
  if (launches.length === 0) return ["launches: no launch receipt beside the log"];
  const starts: number[] = [];
  for (const launch of launches) starts.push(launchStartOf(events, launch.at, starts.at(-1) ?? 0));
  const first = starts[0] ?? events.length;
  const solves = solvesIn(events);
  return [
    `launches: ${plural(launches.length, "launch receipt")} beside the log, each beside the events from its time to the next one's`,
    `before the first receipt: ${plural(first, "event")}`,
    ...launches.flatMap((launch, index) => {
      const [from, to] = [starts[index] ?? events.length, starts[index + 1] ?? events.length];
      const next = launches[index + 1];
      const lastAt = events[to - 1]?.at;
      const quiet = to > from && lastAt !== undefined ? lastAt : launch.at;
      const before = launches[index - 1];
      const firstLogin = launch.login === undefined ? "login not named" : "login named";
      const nextLogin = launch.login === before?.login ? "login same" : "login changed";
      const login = before === undefined ? firstLogin : nextLogin;
      return [
        `${launch.session}  ${launch.at}  commit ${launch.commit.slice(0, 8)}${launch.dirty ? " with uncommitted changes" : ""}  ${login}  ${launchLogLines(log, launch, "out")}, ${launchLogLines(log, launch, "err")}`,
        ...stretchLines(events, solves, from, to),
        next === undefined
          ? "  the last launch"
          : `  from its last event to the next launch: ${((Date.parse(next.at) - Date.parse(quiet)) / HOUR_MS).toFixed(2)} h`,
      ];
    }),
  ];
}
