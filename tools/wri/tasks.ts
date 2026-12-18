import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { campaignName } from "#skills/main/logs.ts";
import { practiceRecords } from "#src/builder/store.ts";
import { epochsOf, starterIn, tasksByEpoch } from "#src/campaign/climb.ts";
import { executedTasks } from "#src/campaign/comparison.ts";
import { draftOf } from "#src/examiner/draft.ts";
import {
  isReferenceSaturated,
  judgeIn,
  objectiveRuleIn,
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
import { countBy } from "#src/meta/tally.ts";
import { hasWholeToken, plural } from "#src/meta/text.ts";
import { exampleId } from "#tools/campaign/exam.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { type Index, indexOf, practiceOf, type Solve, strings, tally } from "./folds.ts";
import { type AuthorGap, authorGapOf, formatMedianGap, summarizeGaps } from "./pairs.ts";
import { judgeDecisions, testedOf } from "./promotion.ts";

export const VALUE_BYTES = 1500;
const USAGE = `usage:\n  bun tools/wri/tasks.ts <log.jsonl | campaign folder | name> [--shape | --rows]\n  bun tools/wri/tasks.ts <log.jsonl | campaign folder | name> --task <id | version prefix>`;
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
  for (const {
    event: { data },
  } of eventsOf(events, "comparison.started")) {
    if (!isString(data.session) || !Array.isArray(data.tasks)) continue;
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
      report.scored === null || asRecord(report.frontier) !== null || reportedOf.length > 0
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
  return (s: Solve, taskId: string): BuildCall | undefined => {
    const base = baseOf(s.id);
    const prior = byRequest.get(base);
    if (prior !== undefined) {
      if (s.outcome !== "non-result") byRequest.delete(base);
      return prior;
    }
    const ref = refAt(s.index);
    const matching = (item: string) => item === taskId || item === s.version;
    const slots = pool.filter((c) => remaining.get(c.index)?.some(matching) === true);
    const side = (c: BuildCall, exact: boolean) => {
      const under = asRecord(c.args)?.under;
      if (under === "reference") return s.harness === ref;
      if (under === "starter") return s.harness === starter;
      return !exact || ref === null || s.harness !== ref;
    };
    const best = (candidates: readonly BuildCall[]) =>
      candidates.find((c) => side(c, true)) ?? candidates.find((c) => side(c, false));
    const call =
      pool.find((c) => hasWholeToken(c.text, s.id)) ??
      best(slots.filter((c) => c.index < s.index)) ??
      best(slots) ??
      slots[0];
    if (call !== undefined) {
      const items = remaining.get(call.index);
      const at = items?.findIndex(matching) ?? -1;
      if (at !== -1) items?.splice(at, 1);
    }
    const picked =
      call ?? pool.find(({ index }) => index > s.index) ?? pool.findLast(({ index }) => index < s.index);
    if (picked !== undefined && s.outcome === "non-result") byRequest.set(base, picked);
    return picked;
  };
}

function feedbackRows(log: Index): string[] {
  const { events, traces } = log;
  const freezes = eventsOf(events, "build.checkpoint");
  const audits = eventsOf(events, "referee.practice");
  const passes = new Set(log.solves.filter((s) => s.outcome === "pass").map((s) => s.id));
  const files = Map.groupBy(
    callsOf(traces, "referee").filter((c) => {
      const args = asRecord(c.args);
      return (
        c.tool === "read_trace" &&
        !c.isError &&
        !c.unfinished &&
        args?.call === undefined &&
        isString(args?.file)
      );
    }),
    (c) => c.id,
  );
  const starts = eventsOf(events, "comparison.started");
  const rows = starts.flatMap(({ index, event: { data } }, n) => {
    const { session, fresh, old } = data;
    if (
      !isString(session) ||
      !isString(fresh) ||
      !isString(old) ||
      fresh === old ||
      data.noise === true ||
      data.ladder === true
    )
      return [];
    const compared = log.compared.find((c) => c.session === session);
    const decisions = compared === undefined ? null : judgeDecisions(compared);
    const outcome =
      decisions === null
        ? "No comparison report"
        : decisions.total === 0
          ? "Held-out decisions unmeasured"
          : `Judge decided ${String(decisions.judged)}/${String(decisions.total)} held-out tasks`;
    if (fresh === data.starter)
      return [`${session} starter check against reference ${old.slice(0, 8)}. ${outcome}.`];
    const previous = starts[n - 1]?.index ?? -1;
    const checkpoint = freezes.findLast(
      (c) => c.index > previous && c.index < index && c.event.data.harness === fresh,
    );
    const cut = checkpoint?.index ?? index;
    const { records } = practiceRecords(
      events.slice(0, cut),
      fresh,
      old,
      asString(data.setting ?? compared?.last.setting),
    );
    const candidate = [...records.values()].filter((r) => r.has(fresh));
    const earlier = [...records.values()].filter(
      (r) => r.has(old) && [...r.keys()].some((h) => h !== old && h !== fresh),
    );
    const paired = candidate.filter((r) => r.has(old));
    const passing = paired.filter((r) => [fresh, old].every((arm) => (r.get(arm)?.passed ?? 0) > 0));
    const scope =
      judgeIn(data) === undefined
        ? ""
        : objectiveRuleIn(data) === undefined
          ? " Practice tests validity only."
          : " Practice tests validity and code only.";
    const reviews = audits
      .filter((a) => a.event.data.after === session)
      .map((a) => {
        const review = a.event.data;
        const reads = new Set(
          (files.get(asString(review.reader) ?? "") ?? []).flatMap((call) =>
            call.index > index && call.index < a.index ? [asString(asRecord(call.args)?.solve)] : [],
          ),
        );
        const both = passing.filter((r) =>
          [old, fresh].every(
            (arm) => r.get(arm)?.solves.some((id) => passes.has(id) && reads.has(id)) === true,
          ),
        );
        const status = isString(review.crash) ? "crashed" : review.cut === true ? "cut" : "recorded";
        const count = asNumber(review.solves);
        const inspected =
          passing.length === 0
            ? "no passing pair at cutoff"
            : `file requests on both arms for ${String(both.length)}/${String(passing.length)} passing pairs at cutoff`;
        return `  audit @${String(a.index)} ${status}, ${count === null ? "solve count unknown" : `${plural(count, "solve")} listed`}, ${inspected}`;
      });
    return [
      `${session} reference ${old.slice(0, 8)}, candidate ${fresh.slice(0, 8)} before ${checkpoint ? "freeze" : "start"} @${String(cut)}: ${plural(candidate.length, "candidate task")}, ${String(paired.length)} paired, ${String(passing.length)} with passes on both arms. Reference paired with other revisions on ${plural(earlier.length, "task")}. ${outcome}.${scope}`,
      ...(reviews.length > 0 ? reviews : ["  no practice audit recorded"]),
    ];
  });
  return [
    "Feedback by revision. Counts use distinct practice tasks on the named digests, including earlier uses of the same bytes in either role. Other revisions may overlap. Audit coverage refers only to these pre-comparison pairs. File requests alone cannot establish what the Auditor learnt.",
    ...rows,
    ...handoverRows(log),
  ];
}

function handoverRows(log: Index): string[] {
  const { events, traces } = log;
  const freezes = eventsOf(events, "build.checkpoint");
  const messages = events.flatMap(({ kind, data }, index) => {
    if (kind === "build.call" && data.tool === "steer")
      return [
        `@${String(index)} Builder steering ${data.isError === true ? "refused" : data.isError === false ? "accepted" : "unknown"}`,
      ];
    const hint =
      kind === "exam.call" &&
      (data.tool === "send_message" || data.tool === "send_hint") &&
      data.isError === false &&
      data.unfinished !== true;
    const audit = kind === "referee.practice" && isString(data.message) && data.message.trim() !== "";
    if (!hint && !audit) return [];
    const to = hint
      ? "builder"
      : data.to === "both" || data.to === "builder" || data.to === "examiner"
        ? data.to
        : "unknown";
    const source = hint ? "Examiner" : "Practice Auditor";
    const stamp = `@${String(index)} ${source} to ${to}`;
    if (to === "examiner" || to === "unknown") return [stamp];
    const freeze = freezes.find((c) => c.index > index)?.index;
    const before = freeze ?? events.length;
    const turns = traces.some(
      (t) => t.seat === "build" && t.part === "turn" && t.index > index && t.index < before,
    );
    const attempts = log.solves.filter((s) => s.role === "practice" && s.index > index && s.index < before);
    return [
      `${stamp} before ${freeze === undefined ? "log end" : `freeze @${String(freeze)}`}: later Builder turn ${turns ? "yes" : "no"}, ${plural(attempts.length, "practice start")}`,
    ];
  });
  return [
    "Recorded sends and Builder steering. Event indices start at zero. Steering includes unrelated updates. Later activity establishes neither delivery nor use.",
    ...(messages.length > 0 ? messages : ["none recorded"]),
  ];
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
    if (s.harness === "") return NOT_RECORDED;
    if (s.harness === starter) return "starter";
    if (s.harness === refAt(s.index)) return "reference";
    const frozen = compared.filter(({ harness }) => harness === s.harness);
    return frozen.length > 0
      ? frozen.map(({ session, reading }) => `compared ${session} (${reading})`).join(", ")
      : "practised-only";
  };
  const ids = new Map(
    proposedTasks(events).map(({ version, taskId }) => [version, taskId ?? version.slice(0, 8)]),
  );
  const practiceCalls = Map.groupBy(
    callsOf(log.traces, "build").filter(({ tool }) => tool === "practice"),
    ({ id }) => id,
  );
  const sessions = log.builds
    .filter(({ session }) => only === null || session === only)
    .map((build) => {
      const solves = practiceOf(log, build);
      const calls = practiceCalls.get(build.session) ?? [];
      const answered = new Set<number>();
      const matchCall = practiceCallMatcher(calls, starter, refAt);
      const rows = solves.map((s) => {
        const taskId = ids.get(s.version) ?? s.version.slice(0, 8);
        const call = matchCall(s, taskId);
        if (call !== undefined) {
          answered.add(call.index);
        }
        return [
          build.session,
          call?.turn === null || call === undefined ? "-" : String(call.turn),
          s.id,
          taskId,
          s.harness.slice(0, 8) || "-",
          roleOf(s),
          s.outcome ?? "unfinished",
          s.kind ?? "-",
          s.seconds > 0 ? s.seconds.toFixed(1) : "-",
          s.turns ?? "-",
          s.billed?.toFixed(4) ?? "-",
        ].join("\t");
      });
      return { rows, empty: calls.filter(({ index }) => !answered.has(index)).length, solves };
    });
  const all = sessions.flatMap(({ solves }) => solves);
  const inWin = new Set(all.map(({ id }) => id));
  const outside = only === null ? practiceRan(events).filter(({ id }) => !inWin.has(id)).length : 0;
  return [
    "practice: one row per solve, with the harness actually run. Reference and candidate solves can alternate without an edit.",
    "session\tturn\tsolve\ttask\tharness\trole\toutcome\tkind\tseconds\tturns\tbilled",
    ...sessions.flatMap(({ rows }) => rows),
    `totals: ${String(all.length)} practice solves; by role ${tally(countBy(all, (s) => roleOf(s).replace(/ \(.*$/u, "")))}`,
    `by role and outcome: ${tally(countBy(all, (s) => `${roleOf(s).replace(/ \(.*$/u, "")} ${s.outcome ?? "unfinished"}`))}`,
    `practice calls that started no solve: ${String(sessions.reduce((sum, { empty }) => sum + empty, 0))}`,
    ...(outside === 0
      ? []
      : [`practice solves in no Builder session's window (practiceRan): ${String(outside)}`]),
    ...(only === null ? feedbackRows(log) : []),
  ];
}

function harnessLabels(digests: Set<string>) {
  const distinct = [...digests];
  let width = 8;
  while (new Set(distinct.map((digest) => digest.slice(0, width))).size < distinct.length) width += 1;
  return (digest: string, starter: string | null) =>
    `${digest.slice(0, width)}${digest === starter ? " starter" : ""}`;
}

interface MeasuredRow {
  readonly writer: string;
  readonly harness: string;
  readonly tasks: Set<string>;
  readonly comps: Set<string>;
  valid: number;
  invalid: number;
  readonly gaps: AuthorGap[];
}

function aimMeasuredAndSaturation(
  log: Index,
  reported: readonly {
    readonly session: string;
    readonly data: JsonObject;
    readonly pairs: readonly Paired[];
  }[],
  order: readonly string[],
  labelOf: ReturnType<typeof harnessLabels>,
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
        const key = capturedJsonStringify([writer, digest, digest === starter]);
        const row: MeasuredRow = rows.get(key) ?? {
          writer,
          harness: labelOf(digest, starter),
          tasks: new Set(),
          comps: new Set(),
          valid: 0,
          invalid: 0,
          gaps: [],
        };
        rows.set(key, row);
        row.tasks.add(pair.task);
        row.comps.add(session);
        const valid = pair[side].filter(Boolean).length;
        row.valid += valid;
        row.invalid += pair[side].length - valid;
        if (best === null) continue;
        for (const measure of pair.objective[side].filter(isNumber)) {
          row.gaps.push(authorGapOf(pair.objective, best, measure));
        }
      }
    }
  }
  const rank = (w: string) => (w === OPENING ? -1 : order.indexOf(w));
  const table =
    rows.size === 0
      ? ["no comparison tallied a task under an objective"]
      : [
          "writer, harness: tasks, valid solves (invalid), >=best and within floor of the valid measures on tasks with a best on record, median vs best (+ better for unit; <=1x better for ratio), comparisons",
          ...[...rows.values()]
            .toSorted((a, b) => rank(a.writer) - rank(b.writer))
            .map((r) => {
              const gap = summarizeGaps(r.gaps);
              const med = formatMedianGap(gap);
              return `${r.writer}, ${r.harness}: ${String(r.tasks.size)} tasks, ${String(r.valid)} valid (${String(r.invalid)}), >=best ${String(gap.atBest)}/${String(gap.read)}, within ${String(TIE_TOLERANCE)} ${String(gap.withinFloor)}/${String(gap.read)}, median vs best ${med === "-" ? "none" : med}, in ${[...r.comps].join(" ")}`;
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
  const pct = (n: number, d: number) => (d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)}%`);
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
  if (starts.length === 0 && reported.length === 0) {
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
  const labelOf = harnessLabels(
    new Set([
      ...epochs.map(({ reference }) => reference),
      ...promoted.map(({ value }) => value),
      ...reported.flatMap(({ data }) => [data.old, data.fresh].filter(isString)),
      ...[...triesBy.values()].flat(),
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
    "aim: each Examiner writing session as the log records it, then each side's measures on the tasks each session wrote, against the author's best on record, plus first-comparison saturation and redraw costs; counts and digest prefixes only",
    ...(calls.length === 0 ? [`${NOT_RECORDED}: a field or call this log's code did not write`] : []),
    ...lines,
    ...aimMeasuredAndSaturation(
      log,
      reported,
      starts.map(({ value }) => value),
      labelOf,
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
