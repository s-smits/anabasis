import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { campaignName } from "#skills/main/logs.ts";
import { epochsOf, starterIn, tasksByEpoch } from "#src/campaign/climb.ts";
import { executedTasks } from "#src/campaign/comparison.ts";
import { draftOf } from "#src/examiner/draft.ts";
import {
  isReferenceSaturated,
  objectiveScoreDelta,
  type Paired,
  TIE_TOLERANCE,
} from "#src/kernel/compare.ts";
import { OPENING, proposalsOf, writersOf } from "#src/kernel/history.ts";
import { eventsOf, type LogEvent, read } from "#src/kernel/log.ts";
import { firstComparisonSaturation, lastReports, poolOf } from "#src/kernel/reports.ts";
import { practiceRan, ranUnder, solvesIn } from "#src/kernel/solves.ts";
import { taskSets } from "#src/kernel/task.ts";
import { callsOf } from "#src/kernel/trace.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asNumber, asRecord, asString, isNumber, isString } from "#src/meta/json-shape.ts";
import type { JsonObject, JsonValue } from "#src/meta/json-shape.ts";
import { countBy, median } from "#src/meta/tally.ts";
import { hasWholeToken } from "#src/meta/text.ts";
import { exampleId } from "#tools/campaign/exam.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import {
  type Build,
  FILE_WRITERS,
  type Index,
  indexOf,
  practiceOf,
  type Solve,
  strings,
  tally,
} from "./folds.ts";
import { testedOf } from "./promotion.ts";

export const VALUE_BYTES = 1500;
const USAGE = `usage:\n  bun tools/wri/tasks.ts <log.jsonl | campaign folder | name> [--shape | --rows]\n  bun tools/wri/tasks.ts <log.jsonl | campaign folder | name> --task <id | version prefix>`;
const NAMES_HARNESS = /(?:^|[\s"'=/])(?:harness\/|\.toolchain|agent\/)/u;
const REFERENCE_HOME = "reference-harness";
const NOT_RECORDED = "not recorded";
const SHINGLE = 3;
const NEAR_FLOOR = 0.55;

export function proposedTasks(events: readonly LogEvent[]) {
  const drafted = new Map((draftOf(events)?.tasks ?? []).map((ex, i) => [exampleId(i), ex]));
  return proposalsOf(events).map(({ version, taskId, family, session, task }) => ({
    version,
    taskId,
    family,
    session,
    input: task ?? drafted.get(taskId ?? ""),
  }));
}

function scoredTasks(events: readonly LogEvent[]) {
  const reports = new Map(lastReports(events).map((r) => [r.session, r.data]));
  const scoredIn = new Map<string, string[]>();
  const executedIn = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, version: string, session: string) =>
    map.set(version, [...(map.get(version) ?? []), session]);
  for (const { kind, data } of events) {
    if (kind !== "comparison.started" || !isString(data.session) || !Array.isArray(data.tasks)) {
      continue;
    }
    const report = reports.get(data.session);
    if (report === undefined) continue;
    const emptyNothing =
      report.scored === null && Array.isArray(report.versions) && report.versions.length === 0;
    const executed = emptyNothing
      ? [
          ...new Set(
            ranUnder(events, solvesIn(events, events.length, data.session)).map(({ under }) => under.task),
          ),
        ]
      : executedTasks(data, report);
    const reportedOf = testedOf(report).of.filter(isString);
    const scored =
      report.scored === null || asRecord(report.frontier) !== null
        ? reportedOf
        : reportedOf.length > 0
          ? reportedOf
          : Array.isArray(report.versions)
            ? report.versions.filter(isString)
            : executed;
    for (const v of scored) add(scoredIn, v, data.session);
    for (const v of executed) add(executedIn, v, data.session);
  }
  const proposed = proposedTasks(events);
  return {
    scored: proposed.flatMap((t) => {
      const sessions = scoredIn.get(t.version);
      return sessions === undefined ? [] : [{ ...t, sessions }];
    }),
    executedOnly: proposed.flatMap((t) => {
      const sessions = executedIn.get(t.version);
      return sessions === undefined || scoredIn.has(t.version) ? [] : [{ ...t, sessions }];
    }),
  };
}

const taskLines = (
  { version, taskId, family, session, input }: ReturnType<typeof proposedTasks>[number],
  where: string,
) => [
  `${version.slice(0, 8)}  ${taskId ?? "no id"}  written by ${session ?? (input === undefined ? "the pack" : "the draft")}  ${where}`,
  `  family: ${family ?? "none"}`,
  `  public: ${input === undefined ? "none in the log (a pack's task: its public input is in the pack)" : JSON.stringify(input.publicInput)}`,
];

export function inputPaths(publicInput: JsonValue | undefined): string {
  const places = new Map<string, { readonly kinds: Set<string>; lengths: number[] }>();
  const walk = (v: JsonValue | undefined, path: string): void => {
    const place = places.get(path) ?? { kinds: new Set<string>(), lengths: [] };
    places.set(path, place);
    if (Array.isArray(v)) {
      place.kinds.add("list");
      place.lengths.push(v.length);
      for (const item of v) {
        walk(item, `${path}[]`);
      }
      return;
    }
    const rec = asRecord(v);
    if (rec !== null) {
      place.kinds.add("object");
      for (const [k, each] of Object.entries(rec)) {
        walk(each, path === "" ? k : `${path}.${k}`);
      }
      return;
    }
    if (isString(v)) {
      place.kinds.add("text");
      place.lengths.push(v.length);
    } else {
      place.kinds.add(v === null || v === undefined ? "null" : isNumber(v) ? "number" : "boolean");
    }
  };
  walk(publicInput, "");
  const span = (ls: readonly number[]) => {
    const [lo, hi] = [Math.min(...ls), Math.max(...ls)];
    return lo === hi ? String(hi) : `${String(lo)}-${String(hi)}`;
  };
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

function listed(events: readonly LogEvent[]) {
  const { scored, executedOnly } = scoredTasks(events);
  const released = new Set(taskSets(events).released);
  for (const { version } of [...scored, ...executedOnly]) {
    released.delete(version);
  }
  return [
    ...scored.map((task) => ({ task, where: `scored in ${task.sessions.join(", ")}` })),
    ...executedOnly.map((task) => ({ task, where: `executed, not scored in ${task.sessions.join(", ")}` })),
    ...proposedTasks(events)
      .filter(({ version }) => released.has(version))
      .map((task) => ({ task, where: "practised, never scored" })),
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

type BuildCall = ReturnType<typeof callsOf>[number];

function practiceCallMatcher(
  calls: readonly BuildCall[],
  starter: string | null,
  refAt: (index: number) => string | null,
) {
  const okCalls = calls.filter(({ isError }) => !isError);
  const pool = okCalls.length > 0 ? okCalls : calls;
  const remaining = new Map(pool.map((c) => [c.index, strings(asRecord(c.args)?.tasks)] as const));
  const byRequest = new Map<string, BuildCall>();
  const baseOf = (id: string) => id.replace(/-\d+$/u, "");
  const sideExact = (c: BuildCall, s: Solve) => {
    const under = asRecord(c.args)?.under;
    const ref = refAt(s.index);
    if (under === "reference") return s.harness === ref;
    if (under === "starter") return s.harness === starter;
    return s.harness !== ref || ref === null;
  };
  const sideCompatible = (c: BuildCall, s: Solve) => {
    const under = asRecord(c.args)?.under;
    if (under === "reference") return s.harness === refAt(s.index);
    if (under === "starter") return s.harness === starter;
    return true;
  };
  const hasSlot = (c: BuildCall, taskId: string, version: string) =>
    remaining.get(c.index)?.some((item) => item === taskId || item === version) === true;
  const take = (c: BuildCall | undefined, taskId: string, version: string) => {
    if (c === undefined) return;
    const slots = remaining.get(c.index);
    const at = slots?.findIndex((item) => item === taskId || item === version) ?? -1;
    if (at !== -1) slots?.splice(at, 1);
    return c;
  };
  return (s: Solve, taskId: string): BuildCall | undefined => {
    const base = baseOf(s.id);
    const prior = byRequest.get(base);
    if (prior !== undefined) {
      if (s.outcome !== "non-result") byRequest.delete(base);
      return prior;
    }
    const picked =
      take(
        pool.find((c) => hasWholeToken(c.text, s.id)) ??
          pool.find((c) => c.index < s.index && hasSlot(c, taskId, s.version) && sideExact(c, s)) ??
          pool.find((c) => c.index < s.index && hasSlot(c, taskId, s.version) && sideCompatible(c, s)) ??
          pool.find((c) => hasSlot(c, taskId, s.version) && sideExact(c, s)) ??
          pool.find((c) => hasSlot(c, taskId, s.version) && sideCompatible(c, s)) ??
          pool.find((c) => hasSlot(c, taskId, s.version)),
        taskId,
        s.version,
      ) ??
      pool.find(({ index }) => index > s.index) ??
      pool.findLast(({ index }) => index < s.index);
    if (picked !== undefined && s.outcome === "non-result") byRequest.set(base, picked);
    return picked;
  };
}

export function practiceRows(events: readonly LogEvent[], only: string | null = null): string[] {
  const log = indexOf(events);
  const starter = starterIn(events) ?? log.builds.map(({ parent }) => parent).find(Boolean) ?? null;
  const promotions = eventsOf(events, "harness.promoted").flatMap(({ index: at, event: { data } }) =>
    isString(data.harness) ? [{ at, harness: data.harness }] : [],
  );
  const readings = new Map(
    log.compared.map(({ session, last }) => [session, isString(last.reading) ? last.reading : "no report"]),
  );
  const compared = eventsOf(events, "comparison.started").flatMap(({ event: { data } }) =>
    isString(data.fresh) && isString(data.session)
      ? [{ harness: data.fresh, session: data.session, reading: readings.get(data.session) ?? "no report" }]
      : [],
  );
  const refAt = (index: number) => promotions.findLast(({ at }) => at < index)?.harness ?? starter;
  const roleOf = (s: Solve): string => {
    if (s.harness === "") {
      return "not recorded";
    }
    const ref = refAt(s.index);
    if (s.harness === starter && ref === starter) {
      return "starter";
    }
    if (s.harness === ref) {
      return "reference";
    }
    if (s.harness === starter) {
      return "starter";
    }
    const frozen = compared.filter(({ harness }) => harness === s.harness);
    return frozen.length > 0
      ? frozen.map(({ session, reading }) => `compared ${session} (${reading})`).join(", ")
      : "practised-only";
  };
  const editsBetween = (build: Build, from: number, until: number) => {
    const cs = build.calls.filter(({ index }) => index > from && index < until);
    const shell = cs.filter(({ tool, args }) => {
      const cmd = asRecord(args)?.command;
      return tool === "bash" && isString(cmd) && NAMES_HARNESS.test(cmd);
    }).length;
    return `${String(cs.filter(({ tool }) => FILE_WRITERS.has(tool)).length)} file-tool, ${String(shell)} shell naming the harness`;
  };
  const ids = new Map(
    proposedTasks(events).map(({ version, taskId }) => [version, taskId ?? version.slice(0, 8)]),
  );
  const sessions = log.builds
    .filter(({ session }) => only === null || session === only)
    .map((build) => {
      const solves = practiceOf(log, build);
      const calls = callsOf(log.traces, "build").filter(
        ({ id, tool }) => id === build.session && tool === "practice",
      );
      const answered = new Set<number>();
      const matchCall = practiceCallMatcher(calls, starter, refAt);
      let prev = { index: build.from, harness: build.parent };
      const rows = solves.map((s) => {
        const taskId = ids.get(s.version) ?? s.version.slice(0, 8);
        const call = matchCall(s, taskId);
        if (call !== undefined) {
          answered.add(call.index);
        }
        const boundary = call !== undefined && call.index < s.index ? call.index : s.index;
        const before = calls.findLast(({ index }) => index < boundary)?.index ?? build.from;
        const edits = editsBetween(build, before, boundary);
        const state =
          s.harness === ""
            ? `state not recorded; rests on edit calls alone: ${edits}`
            : `${s.harness === prev.harness ? "same state" : `state moved from ${prev.harness.slice(0, 8) || "none"}`}; ${edits}`;
        if (before !== prev.index || s.harness !== prev.harness) {
          prev = { index: before, harness: s.harness === "" ? prev.harness : s.harness };
        }
        return [
          build.session,
          call?.turn === null || call === undefined ? "-" : String(call.turn),
          s.id,
          ids.get(s.version) ?? s.version.slice(0, 8),
          s.harness.slice(0, 8) || "-",
          roleOf(s),
          s.outcome ?? "unfinished",
          s.kind ?? "-",
          state,
        ].join("\t");
      });
      return { rows, empty: calls.filter(({ index }) => !answered.has(index)).length, solves };
    });
  const all = sessions.flatMap(({ solves }) => solves);
  const inWin = new Set(all.map(({ id }) => id));
  const outside = only === null ? practiceRan(events).filter(({ id }) => !inWin.has(id)).length : 0;
  return [
    "practice: one row a practice solve of a Builder session (practiceOf), the role its harness held when it started, how it ended, and whether the state moved since the session's previous practice call (from the solves' harness digests; the calls that wrote the harness beside it)",
    "session\tturn\tsolve\ttask\tharness\trole\toutcome\tkind\tsince the previous practice call",
    ...sessions.flatMap(({ rows }) => rows),
    `totals: ${String(all.length)} practice solves; by role ${tally(countBy(all, (s) => roleOf(s).replace(/ \(.*$/u, "")))}`,
    `by role and outcome: ${tally(countBy(all, (s) => `${roleOf(s).replace(/ \(.*$/u, "")} ${s.outcome ?? "unfinished"}`))}`,
    `practice calls that started no solve: ${String(sessions.reduce((sum, { empty }) => sum + empty, 0))}`,
    ...(outside === 0
      ? []
      : [`practice solves in no Builder session's window (practiceRan): ${String(outside)}`]),
  ];
}

const labelOf = (digest: string, starter: string | null) =>
  `${digest === "starter" ? digest : digest.slice(0, 8)}${digest === starter ? " starter" : ""}`;

interface MeasuredRow {
  readonly writer: string;
  readonly harness: string;
  readonly tasks: Set<string>;
  readonly comps: Set<string>;
  valid: number;
  invalid: number;
  againstBest: number;
  atBest: number;
  readonly ratios: number[];
}

function tickMeasured(row: MeasuredRow, pair: Paired, side: "old" | "fresh", best: number | null): void {
  const rule = pair.objective;
  if (rule === undefined) {
    return;
  }
  row.tasks.add(pair.task);
  for (const ok of pair[side]) {
    if (ok) {
      row.valid += 1;
    } else {
      row.invalid += 1;
    }
  }
  for (const m of rule[side]) {
    if (m === null || best === null) {
      continue;
    }
    row.againstBest += 1;
    if (objectiveScoreDelta(rule, best, m) < TIE_TOLERANCE) {
      row.atBest += 1;
    }
    if (rule.scale === "unit") {
      row.ratios.push(1 - objectiveScoreDelta(rule, best, m));
    } else if (best > 0 && m >= 0) {
      row.ratios.push(m / best);
    }
  }
}

function aimMeasuredAndSaturation(
  log: Index,
  reported: readonly {
    readonly session: string;
    readonly data: JsonObject;
    readonly pairs: readonly Paired[];
  }[],
  order: readonly string[],
): string[] {
  const [writers, bests] = [writersOf(log.events), poolOf(log.events).bests];
  const rows = new Map<string, MeasuredRow>();
  for (const { session, data, pairs } of reported) {
    const starter = asString(data.starter);
    for (const pair of pairs) {
      if (pair.objective === undefined) {
        continue;
      }
      const [writer, best] = [writers.get(pair.task) ?? OPENING, bests.get(pair.task) ?? null];
      for (const side of ["old", "fresh"] as const) {
        const digest = asString(data[side]);
        if (digest === null) {
          continue;
        }
        const harness = labelOf(digest, starter);
        const key = `${writer} ${harness}`;
        const row = rows.get(key) ?? {
          writer,
          harness,
          tasks: new Set(),
          comps: new Set(),
          valid: 0,
          invalid: 0,
          againstBest: 0,
          atBest: 0,
          ratios: [],
        };
        rows.set(key, row);
        row.comps.add(session);
        tickMeasured(row, pair, side, best);
      }
    }
  }
  const rank = (w: string) => (w === OPENING ? -1 : order.indexOf(w));
  const table =
    rows.size === 0
      ? ["no comparison tallied a task under an objective"]
      : [
          "writer, harness: tasks, valid solves (invalid), at the author's best within the floor of the valid measures on tasks with a best on record, median measure over best, comparisons",
          ...[...rows.values()]
            .toSorted((a, b) => rank(a.writer) - rank(b.writer))
            .map((r) => {
              const ratio = median(r.ratios);
              return `${r.writer}, ${r.harness}: ${String(r.tasks.size)} tasks, ${String(r.valid)} valid (${String(r.invalid)}), at best ${String(r.atBest)} of ${String(r.againstBest)}, median over best ${ratio === null ? "none" : ratio.toFixed(2)}, in ${[...r.comps].join(" ")}`;
            }),
        ];
  if (reported.length === 0) {
    return table;
  }
  const saturation = firstComparisonSaturation(log.events, reported, bests);
  const solveById = new Map(log.solves.map((s) => [s.id, s]));
  const taskIdByVersion = new Map(
    log
      .of("task.proposed")
      .flatMap((d) => (isString(d.version) && isString(d.taskId) ? [[d.version, d.taskId] as const] : [])),
  );
  const judgeByCompTask = new Map<string, number>();
  for (const d of log.of("referee.pair")) {
    if (isString(d.comparison) && isString(d.task) && isNumber(d.billed)) {
      const k = `${d.comparison}:${d.task}`;
      judgeByCompTask.set(k, (judgeByCompTask.get(k) ?? 0) + d.billed);
    }
  }
  const prevSat = new Set<string>();
  let [totalDraws, satRedraws, solveBilled, judgeBilled] = [0, 0, 0, 0];
  for (const { session, data, pairs } of reported) {
    const ref = asString(data.old) ?? "";
    for (const pair of pairs) {
      totalDraws += 1;
      const key = `${ref}:${pair.task}`;
      if (prevSat.has(key)) {
        satRedraws += 1;
        solveBilled += [...(pair.solves?.old ?? []), ...(pair.solves?.fresh ?? [])].reduce(
          (s, id) => s + (solveById.get(id)?.billed ?? 0),
          0,
        );
        const tid = taskIdByVersion.get(pair.task);
        if (tid !== undefined) {
          judgeBilled += judgeByCompTask.get(`${session}:${tid}`) ?? 0;
        }
      }
      if (isReferenceSaturated(pair, bests.get(pair.task) ?? null)) {
        prevSat.add(key);
      }
    }
  }
  const pct = (n: number, d: number) => (d === 0 ? "0%" : `${((100 * n) / d).toFixed(1)}%`);
  const byWriter = [...saturation.byWriter]
    .toSorted(([a], [b]) => rank(a) - rank(b))
    .map(([w, { saturated: x, total }]) => `${w} ${String(x)}/${String(total)}`);
  return [
    ...table,
    `first-comparison saturation (reference valid on all solves, no code headroom): ${String(saturation.totalSaturated)}/${String(saturation.totalFirst)} (${pct(saturation.totalSaturated, saturation.totalFirst)}); by writer: ${byWriter.join(", ") || "none"}`,
    `saturated redraws: ${String(satRedraws)}/${String(totalDraws)} draws (${pct(satRedraws, totalDraws)}), billed $${(solveBilled + judgeBilled).toFixed(2)} (solves $${solveBilled.toFixed(2)}, judge $${judgeBilled.toFixed(2)})`,
  ];
}

export function aimRows(events: readonly LogEvent[]): string[] {
  const log = indexOf(events);
  const reported = log.compared.map((c) => ({ session: c.session, data: c.last, pairs: c.pairs() }));
  const keyed = (kind: LogEvent["kind"], field: "session" | "harness") =>
    eventsOf(events, kind).flatMap(({ index, event: { data } }) =>
      isString(data[field]) ? [{ index, value: data[field], data }] : [],
    );
  const starts = keyed("exam.started", "session");
  if (starts.length === 0) {
    return ["aim: the log holds no Examiner writing session"];
  }
  const [epochs, admitted, proposalsBy, calls] = [
    epochsOf(events),
    new Set(tasksByEpoch(events).flat()),
    Map.groupBy(proposalsOf(events), ({ session }) => session),
    callsOf(log.traces, "exam"),
  ];
  const [callsBy, finishedBy, reports, promoted] = [
    Map.groupBy(calls, ({ id }) => id),
    Map.groupBy(keyed("exam.finished", "session"), ({ value }) => value),
    keyed("comparison.reported", "session"),
    keyed("harness.promoted", "harness"),
  ];
  const starterReads = new Set(epochs.flatMap(({ starter_read: f }) => (f === null ? [] : [f])));
  const triesBy = new Map(
    [...Map.groupBy(log.solves, ({ comparison }) => comparison ?? "")].map(([k, ss]) => [
      k,
      ss.map(({ condition }) => log.conditions.get(condition)?.harness ?? NOT_RECORDED),
    ]),
  );
  const starter = reported.map(({ data }) => data.starter).find(isString) ?? null;
  const refAt = (idx: number) =>
    labelOf(epochs.findLast(({ from }) => from <= idx)?.reference ?? "starter", starter);
  const lines = starts.flatMap(({ index, value: session, data }) => {
    const endRow = finishedBy.get(session)?.find((e) => e.index > index);
    const until = endRow === undefined ? events.length : endRow.index;
    const props = proposalsBy.get(session) ?? [];
    const adm = props.map(({ version }) => version).filter((v) => admitted.has(v));
    const admSet = new Set(adm);
    const famCounts = Object.values(
      countBy(
        props.filter(({ version, family }) => admSet.has(version) && isString(family)),
        ({ family }) => family ?? "",
      ),
    );
    const own = callsBy.get(session) ?? [];
    const [shells, tryAns] = [
      own.filter(({ tool }) => tool === "bash"),
      own.filter(({ tool }) => tool === "try_answer"),
    ];
    const tries = countBy(triesBy.get(session) ?? [], (h) => h);
    const promWithin = promoted
      .filter((e) => e.index > index && e.index < until)
      .map(({ value }) => labelOf(value, starter));
    const scored = reported.flatMap(({ session: comp, pairs }) => {
      const n = pairs.filter(({ task }) => admSet.has(task)).length;
      return n === 0 ? [] : [`${comp}${starterReads.has(comp) ? " (starter read)" : ""} ${String(n)}`];
    });
    const billed = asNumber(endRow?.data.billed);
    const naming = shells.filter(
      ({ args }) => (asString(args) ?? asString(asRecord(args)?.command))?.includes(REFERENCE_HOME) === true,
    ).length;
    return [
      `${session}: ${asString(data.conversation) === null ? "opens a conversation" : `continues ${asString(data.conversation) ?? ""}`}; lines ${String(index + 1)} to ${endRow === undefined ? "open" : `${String(endRow.index + 1)} (${asString(endRow.data.ended) ?? NOT_RECORDED})`}; reference ${refAt(index)} at its start, ${endRow === undefined ? "no end on record" : `${refAt(endRow.index)} at its end`}; ${promWithin.length === 0 ? "none promoted within" : `promoted within: ${promWithin.join(", ")}`}; last report before it: ${reports.findLast((e) => e.index < index)?.value ?? "none"}`,
      `  reference copy in its home: ${String(data.referenceHome === true)}; tries solved: ${
        Object.entries(tries)
          .map(([h, n]) => `${String(n)} under ${labelOf(h, starter)}`)
          .join(", ") || "none"
      }; shell calls naming ${REFERENCE_HOME}/: ${calls.length > 0 ? `${String(naming)} of ${String(shells.length)}` : NOT_RECORDED}; try_answer ${String(tryAns.length)} (${String(tryAns.filter(({ isError }) => isError).length)} err), bash err ${String(shells.filter(({ isError }) => isError).length)}`,
      `  admitted ${String(adm.length)} of ${String(props.length)} proposed (${famCounts.length === 0 ? "families none" : `${String(famCounts.length)} families (largest ${String(Math.max(0, ...famCounts))}/${String(adm.length)})`}; ${billed === null ? "billed n/a" : `billed $${billed.toFixed(2)}${adm.length > 0 ? ` ($${(billed / adm.length).toFixed(2)}/held)` : " (zero-yield)"}`}); tallied later in: ${scored.join(", ") || "none"}`,
    ];
  });
  return [
    "aim: each Examiner writing session as the log records it, then each side's measures on the tasks each session wrote, against the author's best on record, plus DOA and saturated-redraw waste; counts and digest prefixes only",
    ...(calls.length === 0 ? [`${NOT_RECORDED}: a field or call this log's code did not write`] : []),
    ...lines,
    ...aimMeasuredAndSaturation(
      log,
      reported,
      starts.map(({ value }) => value),
    ),
  ];
}

export function nearnessRows(events: readonly LogEvent[]): string[] {
  const shinglesOf = (v: string) => {
    const words = v.toLowerCase().match(/[a-z0-9]+/gu) ?? [];
    if (words.length < SHINGLE) {
      return new Set(words.length > 0 ? [words.join(" ")] : []);
    }
    return new Set(
      Array.from({ length: words.length - SHINGLE + 1 }, (_, i) => words.slice(i, i + SHINGLE).join(" ")),
    );
  };
  const { states } = taskSets(events);
  const tasks = proposedTasks(events)
    .filter((t) => states.get(t.version) !== "refused")
    .map((t) => ({
      id: t.taskId ?? t.version,
      session: t.session ?? "none",
      grams: shinglesOf(capturedJsonStringify(t.input?.publicInput ?? null)),
    }));
  if (tasks.length < 2) {
    return ["nearness: fewer than two proposed tasks on record"];
  }
  const pairs: { session: string; id: string; nearest: string; score: number }[] = [];
  for (let i = 1; i < tasks.length; i += 1) {
    const cur = tasks[i];
    if (cur === undefined) {
      continue;
    }
    let [bestScore, bestId] = [0, ""];
    for (let j = 0; j < i; j += 1) {
      const prev = tasks[j];
      if (prev === undefined || cur.grams.size === 0 || prev.grams.size === 0) {
        continue;
      }
      let shared = 0;
      for (const g of cur.grams) {
        if (prev.grams.has(g)) shared += 1;
      }
      const score = shared / (cur.grams.size + prev.grams.size - shared);
      if (score > bestScore) {
        bestScore = score;
        bestId = prev.id;
      }
    }
    if (bestScore >= NEAR_FLOOR) {
      pairs.push({ session: cur.session, id: cur.id, nearest: bestId, score: bestScore });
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

async function main(args: CommandArgs): Promise<number> {
  const log = await logAcross(args.value("log") ?? args.positionals[0] ?? "");
  const events = read(log);
  const asked = args.value("task");
  if (args.flag("rows")) {
    const [starter, name] = [starterIn(events), campaignName(log)];
    const versions = [
      ...new Set(events.flatMap(({ kind, data }) => (kind === "comparison.started" ? [data.fresh] : []))),
    ].filter((d): d is string => isString(d) && d !== starter);
    console.log(
      [
        ...scoredTasks(events).scored.map(({ taskId, version }) => `task\t${name}\t${taskId ?? version}\t`),
        ...versions.map((d) => `version\t${name}\t${d}\t`),
      ].join("\n"),
    );
    return 0;
  }
  if (asked !== null) {
    const found = listed(events).find(({ task }) => task.taskId === asked || task.version.startsWith(asked));
    if (found === undefined) {
      return args.die(`${asked} is no task this log scored or released`);
    }
    const whole = JSON.stringify(
      found.task.input?.publicInput ?? null,
      (_k, e: unknown) =>
        isString(e) && e.length > VALUE_BYTES
          ? `${e.slice(0, VALUE_BYTES)} [cut after ${String(VALUE_BYTES)} of ${String(e.length)} characters]`
          : e,
      2,
    );
    console.log([...taskLines(found.task, found.where).slice(0, 2), "  public:", whole].join("\n"));
    return 0;
  }
  console.log(tasksLines(events, args.flag("shape") ? "shape" : "blocks").join("\n"));
  return 0;
}

if (import.meta.main) {
  await runCommand(
    {
      name: "tasks",
      usage: USAGE,
      options: { log: "text", task: "text", shape: "flag", rows: "flag" },
      positionals: [0, 1],
    },
    main,
  );
}
