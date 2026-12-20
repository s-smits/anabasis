import { eventsOf, type LogEvent } from "#src/kernel/log.ts";
import { type Degradation, modelService, TRACE_ROLES } from "#src/kernel/trace.ts";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, isBoolean, isNumber, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { countBy } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import { keepsItself } from "./logins.ts";
import { onStatus } from "./pulse.ts";
import { effectiveEndedOf, lastLaunch, runState, type RunState } from "./receipt.ts";
import {
  archived,
  archiveOf,
  HERE,
  isCampaign,
  keeperLogPath,
  logEvents,
  processes,
  remember,
  runs,
  writers,
} from "./registry.ts";
import type { Run, Running } from "./registry.ts";
import { answerOf, asked, logAcross } from "./snapshots.ts";
import { climbed, ENDED, type Promotion, promotionsOf, word } from "./summary.ts";

export interface Row {
  readonly name: string;
  readonly promotions: readonly Promotion[];
  readonly state: RunState;
  readonly owed: boolean;
  readonly lastAt: string | null;
  readonly kept: readonly string[];
  readonly paused: boolean;
  readonly endings: readonly string[];
  readonly endingStands?: boolean;
}

export interface HostRows {
  readonly rows: readonly Row[];
  readonly held: readonly string[];
  readonly retired: readonly string[];
}

interface Answer {
  readonly host: string;
  readonly said: HostRows | null;
}

interface Seen {
  readonly host: string;
  readonly promotions: number;
  readonly reads: readonly string[];
  readonly ending: string | null;
  readonly gap: string | null;
  readonly quiet: boolean;
  readonly kept: number;
  readonly endings?: number;
}
export interface AlertState {
  readonly down: readonly string[];
  readonly looks?: Readonly<Record<string, number>>;
  readonly runs: Readonly<Record<string, Seen>>;
}

const STATE = join(".ana", "runs-alerts.json");
const REPEAT_ALERT_CYCLES = 6;
const keeperActed = (line: string): boolean =>
  /: (?:move|continue) (?:on login|without a login)|; left waiting$|(?:no seat took a model turn|non-retryable provider refusal[^:]*): kept no longer$/u.test(
    line,
  );
const isStrings = (v: JsonValue | undefined): v is readonly string[] => Array.isArray(v) && v.every(isString);
const maybeText = (v: JsonValue | undefined): v is string | null => v === null || isString(v);

function parseSeen(raw: JsonValue): Seen | null {
  const r = asRecord(raw);
  if (
    r === null ||
    !isString(r.host) ||
    !isNumber(r.promotions) ||
    !isStrings(r.reads) ||
    !maybeText(r.ending) ||
    !maybeText(r.gap) ||
    !isBoolean(r.quiet) ||
    !isNumber(r.kept) ||
    (r.endings !== undefined && !isNumber(r.endings))
  ) {
    return null;
  }
  return parseJsonAs<Seen>(r);
}

const validRecord = (raw: JsonValue | undefined, ok: (v: JsonValue) => boolean): boolean => {
  const r = asRecord(raw);
  return r !== null && Object.values(r).every(ok);
};

function parseAlertState(raw: JsonValue): AlertState | null {
  const r = asRecord(raw);
  if (
    r === null ||
    !isStrings(r.down) ||
    (r.looks !== undefined && !validRecord(r.looks, isNumber)) ||
    !validRecord(r.runs, (v) => parseSeen(v) !== null)
  ) {
    return null;
  }
  return parseJsonAs<AlertState>(r);
}

function parseHostRows(raw: JsonValue): HostRows | null {
  const r = asRecord(raw);
  if (r === null || !Array.isArray(r.rows) || !isStrings(r.held) || !isStrings(r.retired)) return null;
  const ok = r.rows.every((item) => {
    const row = asRecord(item);
    return (
      row !== null &&
      isString(row.name) &&
      isString(asRecord(row.state)?.kind) &&
      Array.isArray(row.kept) &&
      isBoolean(row.paused) &&
      isStrings(row.endings) &&
      (row.endingStands === undefined || isBoolean(row.endingStands)) &&
      Array.isArray(row.promotions) &&
      row.promotions.every((p) => {
        const pr = asRecord(p);
        const rd = pr?.read === null ? null : asRecord(pr?.read);
        return (
          pr !== null &&
          isString(pr.digest) &&
          (pr.read === null || (rd !== null && isString(rd.session) && asRecord(rd.tally) !== null))
        );
      })
    );
  });
  return ok ? parseJsonAs<HostRows>(r) : null;
}

function rowOf(run: Run, running: readonly Running[], now: number): Row {
  const events = logEvents(run.path);
  const file = keeperLogPath(run);
  const state = runState(run, events, running, now);
  const lastEvent = events.findLast(({ kind }) => kind !== "campaign.word") ?? events.at(-1);
  return {
    name: run.name,
    promotions: promotionsOf(events),
    state,
    owed: keepsItself(runtimeProcess.env, lastLaunch(run.path)?.login),
    lastAt: lastEvent?.at ?? null,
    kept: existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(keeperActed) : [],
    paused: state.kind === "stopped" && state.pause !== undefined,
    endings: eventsOf(events, ENDED).map(({ event: { data } }) => word(data.ending)),
    endingStands: effectiveEndedOf(events) !== null,
  };
}

function rowsHere(now: number): HostRows {
  const running = processes();
  const held = runs().filter(isCampaign);
  const rows = held.flatMap((run) => {
    const log = statSync(run.path, { throwIfNoEntry: false });
    if (log === undefined) return [];
    const writing = writers(run, running).length > 0 ? "open" : "closed";
    return lastLaunch(run.path) !== undefined && onStatus(run, writing, now - log.mtimeMs)
      ? [rowOf(run, running, now)]
      : [];
  });
  return {
    rows,
    held: held.map(({ name }) => name),
    retired: archived().flatMap((run) => (run.archived === HERE ? [run.name] : [])),
  };
}

const written = (state: RunState): state is Extract<RunState, { kept: boolean }> => "kept" in state;
const endingOf = (state: RunState): string | null =>
  state.kind === "kept" ? (state.ending ?? null) : state.kind === "ended" ? state.ending : null;

function gapOf({ state, owed, paused }: Row): string | null {
  if (written(state)) return owed && !state.kept ? "no keeper" : null;
  if (state.kind === "ended") return null;
  if (state.kind === "kept") return "no writer process; its keeper lives";
  state.kind satisfies "stopped";
  return paused ? "paused" : owed ? "no writer process and no keeper" : "no writer process";
}

const seenOf = (row: Row, host: string): Seen => ({
  host,
  promotions: row.promotions.length,
  reads: row.promotions.flatMap(({ read }) => (read === null ? [] : [read.session])),
  ending: endingOf(row.state),
  gap: gapOf(row),
  quiet: row.state.kind === "quiet",
  kept: row.kept.length,
  endings: row.endings.length,
});

function newsOf(row: Row, now: Seen, seen: Seen | undefined): string[] {
  const last = row.promotions.at(-1);
  const first =
    last === undefined
      ? []
      : [`first seen with ${plural(row.promotions.length, "promotion")}, the last ${last.digest}`];
  const gap = now.gap === seen?.gap ? null : now.gap;
  const fresh = now.ending === null || now.ending === seen?.ending ? [] : [now.ending];
  const gained = seen?.endings === undefined ? fresh : row.endings.slice(seen.endings);
  const endsStanding = row.endingStands ?? now.ending !== null;
  const quietSince =
    row.state.kind === "quiet" && Number.isFinite(row.state.since)
      ? new Date(row.state.since).toISOString()
      : (row.lastAt ?? "its start");
  return [
    ...(seen === undefined ? first : climbed(row, seen).map(({ line }) => line)),
    ...row.kept
      .slice(seen?.kept ?? row.kept.length)
      .map((line) => `keeper: ${line.replace(`${row.name}: `, "")}`),
    ...(gap === null ? [] : [gap]),
    ...(now.quiet && seen?.quiet !== true
      ? [`quiet: no new event since ${quietSince}, and no login limit waited on`]
      : []),
    ...gained.map(
      (said, at) => `ended ${said}${endsStanding && at === gained.length - 1 ? "" : ", and went on"}`,
    ),
  ];
}

export function alertsOf(
  before: AlertState | null,
  answers: readonly Answer[],
): { lines: string[]; next: AlertState } {
  const down = answers.flatMap(({ host, said }) => (said === null ? [host] : []));
  const heard = answers.flatMap(({ host, said }) => (said === null ? [] : [{ host, said }]));
  const answered = new Set(heard.map(({ host }) => host));
  const held = new Set(heard.flatMap(({ said }) => said.held));
  const retired = new Set(heard.flatMap(({ said }) => said.retired));
  const current = new Map(
    heard
      .flatMap(({ host, said }) => said.rows.map((row) => ({ host, row })))
      .toSorted((a, b) => Number(written(a.row.state)) - Number(written(b.row.state)))
      .map((each) => [each.row.name, each]),
  );
  const lines: string[] = [];
  const next: Record<string, Seen> = {};
  const looks = Object.fromEntries(down.map((host) => [host, (before?.looks?.[host] ?? 0) + 1]));
  for (const host of down) {
    const silent = looks[host] ?? 1;
    const open = Object.values(before?.runs ?? {}).some((seen) => seen.host === host && seen.ending === null);
    if (before !== null && !before.down.includes(host)) {
      lines.push(`${host}: unreachable from this checkout; retaining last known run status`);
    } else if (open && silent % REPEAT_ALERT_CYCLES === 0) {
      lines.push(
        `${host}: unreachable for ${String(silent)} consecutive polls while a run was last seen active`,
      );
    }
  }
  for (const [name, seen] of Object.entries(before?.runs ?? {})) {
    if (current.has(name)) continue;
    if (held.has(name) || !answered.has(seen.host)) next[name] = seen;
    else if (seen.ending === null && !retired.has(name)) {
      lines.push(`${name} (${seen.host}): left the registry with no ending seen`);
    }
  }
  for (const [name, { host, row }] of current) {
    const now = seenOf(row, host);
    if (before !== null) {
      lines.push(...newsOf(row, now, before.runs[name]).map((line) => `${name} (${host}): ${line}`));
    }
    next[name] = now;
  }
  if (before === null) {
    const silent = down.length === 0 ? "" : `; ${down.join(", ")} gave no answer this tree reads`;
    lines.push(
      `first look: recorded ${plural(current.size, "run")} on ${plural(heard.length, "host")}, and each later look prints what is new${silent}`,
    );
  }
  return { lines, next: { down, looks, runs: next } };
}

export async function alerts(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...args],
    options: { state: { type: "string", default: STATE }, rows: { type: "boolean", default: false } },
  });
  if (values.rows) return console.log(capturedJsonStringify(rowsHere(Date.now())));
  const exists = existsSync(values.state);
  const before = exists ? answerOf(parseAlertState, [readFileSync(values.state, "utf8")]) : null;
  const away = await asked(["alerts", "--rows"]);
  const { lines, next } = alertsOf(before, [
    { host: HERE, said: rowsHere(Date.now()) },
    ...away.map(({ host, lines: raw }) => ({ host: host.name, said: answerOf(parseHostRows, raw) })),
  ]);
  if (exists && before === null) {
    console.log(`${values.state} could not be read, so this look is a first look`);
  }
  for (const line of lines) console.log(line);
  remember(values.state, capturedJsonStringify(next));
}

const RECENT_MS = 60 * 60_000;
const DEG_COLUMNS = [
  "seat",
  "id",
  "asked",
  "served",
  "turns",
  "first",
  "last",
] as const satisfies readonly (keyof Degradation)[];

const whichDegraded = (rows: readonly Degradation[]) =>
  [...new Set(rows.map(({ asked: a, served }) => `${served} for ${a}`))].join("; ");

const recordOf = (rows: readonly Degradation[]): string =>
  rows.length === 0
    ? ""
    : [DEG_COLUMNS.join("\t"), ...rows.map((row) => DEG_COLUMNS.map((col) => String(row[col])).join("\t"))]
        .map((line) => `${line}\n`)
        .join("");

export function recordDegradations(brought: readonly string[], repo: string, now = Date.now()): string[] {
  const own = runs(repo)
    .filter((run) => isCampaign(run) && existsSync(run.path) && now - statSync(run.path).mtimeMs < RECENT_MS)
    .map((run) => run.path);
  return [...new Set([...brought, ...own])].flatMap((path) => {
    const rows = modelService(logEvents(path)).rows;
    const text = recordOf(rows);
    const name = basename(dirname(path));
    const file = archiveOf(repo, "degradations", `${name}.tsv`);
    if (text === "" || (existsSync(file) && readFileSync(file, "utf8") === text)) return [];
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    const turns = rows.reduce((sum, row) => sum + row.turns, 0);
    return [
      `degraded: ${name}: ${String(turns)} turns served by another model (${whichDegraded(rows)}), in ${file}`,
    ];
  });
}

export function modelSummary({
  rows,
  checked,
  unserved,
  unknown,
}: ReturnType<typeof modelService>): string[] {
  const total = rows.reduce((sum, row) => sum + row.turns, 0);
  const known = [...checked.values()].reduce((sum, n) => sum + n, 0);
  const unservedBySeat = Object.entries(countBy(unserved, (seat) => seat))
    .map(([seat, count]) => `${seat} ${String(count)}`)
    .join(", ");
  const lines =
    unserved.length === 0
      ? []
      : [
          `${String(unserved.length)} of ${String(known + unknown + unserved.length)} turns went unserved (${unservedBySeat})`,
        ];
  if (unknown > 0) lines.push(`No requested model recorded for ${plural(unknown, "turn")} naming a model`);
  if (total === 0)
    return known === 0
      ? lines
      : [...lines, `all ${String(known)} turns naming a model were served as their seat asked`];
  return [
    `${String(total)} of ${String(known)} turns naming a model were served by another than their seat asked for`,
    ...lines,
  ];
}

export function modelChange(row: Degradation): string {
  const span = row.startTurn === null ? "" : ` from turn ${String(row.startTurn)}`;
  const length =
    row.longest === 0
      ? `${plural(row.turns, "turn")}, incomplete numbering`
      : row.longest === row.turns
        ? `${plural(row.turns, row.turns === 1 ? "turn" : "consecutive turn")}${span}`
        : `${plural(row.turns, "turn")}, longest stretch ${String(row.longest)}${span}`;
  const tasks =
    row.seat === "exam" ? `, ${plural(row.admitted, "admitted task")} proposed during these turns` : "";
  return `${row.seat} ${row.id}: ${row.asked} → ${row.served}, ${length}${tasks}`;
}

export function degradationLines(events: readonly LogEvent[]): string[] {
  const service = modelService(events);
  const { rows, checked } = service;
  const summary = modelSummary(service);
  if (rows.length === 0) return summary;
  const comparisonOf = new Map(
    events.flatMap(({ kind, data }) =>
      kind === "solve.started" && isString(data.solve) && isString(data.comparison)
        ? [[data.solve, data.comparison] as const]
        : [],
    ),
  );
  const seats = TRACE_ROLES.flatMap((seat) => {
    const own = rows.filter((row) => row.seat === seat);
    return own.length === 0
      ? []
      : [
          `  ${seat}: ${String(own.reduce((s, r) => s + r.turns, 0))} of ${String(checked.get(seat) ?? 0)} turns; ${whichDegraded(own)}`,
        ];
  });
  const solves = [...new Set(rows.flatMap((row) => (row.seat === "solve" ? [row.id] : [])))];
  const compared = Object.entries(
    countBy(solves, (solve) => comparisonOf.get(solve) ?? "no comparison or Examiner"),
  ).map(([under, count]) => `  solves under ${under}: ${String(count)} served another model`);
  return [
    ...summary,
    ...seats,
    ...compared,
    ...rows.map((row) => `  ${modelChange(row)}, ${row.first} to ${row.last}`),
  ];
}

if (import.meta.main) {
  const named = runtimeProcess.argv.slice(2);
  if (named.length === 0) throw new Error("usage: bun tools/runs/alerts.ts <log or campaign name>...");
  for (const one of named) {
    const path = await logAcross(one);
    console.log(`${basename(dirname(path))}: ${degradationLines(logEvents(path)).join("\n")}`);
  }
}
