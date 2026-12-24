import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { campaignName } from "#skills/main/logs.ts";
import { practiceRecords, referenceAtStart } from "#src/builder/store.ts";
import { epochsOf, starterIn, tasksByEpoch } from "#src/campaign/climb.ts";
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
import { ended, practiceRan } from "#src/kernel/solves.ts";
import { admissionsOf, releasedVersions, taskSets } from "#src/kernel/task.ts";
import { callsOf } from "#src/kernel/trace.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asNumber, asRecord, asString, isNumber, isRecord, isString } from "#src/meta/json-shape.ts";
import type { JsonObject, JsonValue } from "#src/meta/json-shape.ts";
import { countBy } from "#src/meta/tally.ts";
import { hasWholeToken, plural } from "#src/meta/text.ts";
import { workspaceInstruction } from "#src/solver/prompt.ts";
import { exampleId } from "#tools/campaign/exam.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { type Index, indexOf, practiceOf, type Solve, strings, tally } from "./folds.ts";
import { type AuthorGap, authorGapOf, formatMedianGap, observedTasks, summarizeGaps } from "./pairs.ts";
import { judgeDecisions, testedOf } from "./promotion.ts";

export const VALUE_BYTES = 1500;
const USAGE = `usage:\n  bun tools/wri/tasks.ts <log.jsonl | campaign folder | name> [--shape | --rows]\n  bun tools/wri/tasks.ts <log.jsonl | campaign folder | name> --task <id | version prefix>`;
const REFERENCE_HOME = "reference-harness";
const NOT_RECORDED = "not recorded";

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

const taskIds = (events: readonly LogEvent[]) =>
  new Map(
    proposalsOf(events).flatMap(({ version, taskId }) =>
      taskId === null ? [] : [[version, taskId] as const],
    ),
  );

function addLabel(groups: Map<string, string[]>, key: string, label: string) {
  const values = groups.get(key);
  if (values) values.push(label);
  else groups.set(key, [label]);
}

function taskGroups(events: readonly LogEvent[]) {
  const reports = new Map(lastReports(events).map((r) => [r.session, r]));
  const scored = new Map<string, string[]>();
  const executed = new Map<string, string[]>();
  for (const {
    event: { data: start },
  } of eventsOf(events, "comparison.started")) {
    const { session } = start;
    if (!isString(session) || !Array.isArray(start.tasks)) continue;
    const last = reports.get(session);
    if (!last) continue;
    const report = last.data;
    const ran = observedTasks(events, start, last);
    const named = testedOf(report).of.filter(isString);
    const tested =
      report.scored === null || asRecord(report.frontier) !== null || named.length > 0
        ? named
        : Array.isArray(report.versions)
          ? strings(report.versions)
          : ran;
    for (const v of tested) addLabel(scored, v, session);
    for (const v of ran) addLabel(executed, v, session);
  }
  const released = new Set(taskSets(events).released);
  type Row = { task: ReturnType<typeof proposedTasks>[number]; where: string };
  const groups: { scored: Row[]; executed: Row[]; practice: Row[] } = {
    scored: [],
    executed: [],
    practice: [],
  };
  for (const task of proposedTasks(events)) {
    const rated = scored.get(task.version);
    const ran = executed.get(task.version);
    if (rated) groups.scored.push({ task, where: `scored in ${rated.join(", ")}` });
    else if (ran) groups.executed.push({ task, where: `executed, not scored in ${ran.join(", ")}` });
    else if (released.has(task.version)) groups.practice.push({ task, where: "practised, never scored" });
  }
  return groups;
}

const taskLines = (
  { version, taskId, family, session, input }: ReturnType<typeof proposedTasks>[number],
  where: string,
  preview?: string,
) => [
  `${version.slice(0, 8)}  ${taskId ?? "no id"}  written by ${session ?? (input === undefined ? "the pack" : "the draft")}  ${where}`,
  `  family: ${family ?? "none"}`,
  preview === undefined
    ? `  public: ${input === undefined ? "none in the log (a pack's task: its public input is in the pack)" : JSON.stringify(input.publicInput)}`
    : `  public:\n${preview}`,
];

export function inputPaths(publicInput: JsonValue | undefined): string {
  const places = new Map<string, { kinds: Set<string>; min: number; max: number }>();
  function visit(v: JsonValue | undefined, path: string) {
    const place = places.get(path) ?? { kinds: new Set<string>(), min: Infinity, max: 0 };
    places.set(path, place);
    if (Array.isArray(v) || isString(v)) {
      place.min = Math.min(place.min, v.length);
      place.max = Math.max(place.max, v.length);
      place.kinds.add(isString(v) ? "text" : "list");
      if (Array.isArray(v)) for (const item of v) visit(item, `${path}[]`);
    } else if (isRecord(v)) {
      place.kinds.add("object");
      for (const [k, item] of Object.entries(v)) visit(item, path === "" ? k : `${path}.${k}`);
    } else place.kinds.add(v == null ? "null" : isNumber(v) ? "number" : "boolean");
  }
  visit(publicInput, "");
  return [...places]
    .flatMap(([path, { kinds, min, max }]) => {
      if (kinds.size === 1 && kinds.has("object")) return [];
      const size = min === max ? String(max) : `${String(min)}-${String(max)}`;
      const kind = kinds.has("list")
        ? `list(${size})`
        : kinds.has("text")
          ? `text(${size})`
          : [...kinds].toSorted().join("|");
      return [`${path || "(whole)"} ${kind}`];
    })
    .join("; ");
}

export function tasksLines(events: readonly LogEvent[], form: "shape" | "blocks" = "blocks"): string[] {
  const tasks = Object.values(taskGroups(events)).flat();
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

function practiceAudits(log: Index) {
  const audits = Map.groupBy(eventsOf(log.events, "referee.practice"), (a) => a.event.data.after);
  const reads = Map.groupBy(
    callsOf(log.traces, "referee").flatMap((c) => {
      if (c.tool !== "read_trace" || c.isError || c.unfinished) return [];
      const args = asRecord(c.args);
      const solve = asString(args?.solve);
      return args?.call === undefined &&
        isString(args?.file) &&
        solve !== null &&
        log.solveById.get(solve)?.outcome === "pass"
        ? [{ reader: c.id, index: c.index, solve }]
        : [];
    }),
    (r) => r.reader,
  );
  return (session: string, start: number, pairs: readonly [string[], string[]][]) => {
    const reviews = audits.get(session);
    if (!reviews) return ["  no practice audit recorded"];
    return reviews.map(({ index, event: { data } }) => {
      const seen = new Set(
        (reads.get(asString(data.reader) ?? "") ?? [])
          .filter((r) => r.index > start && r.index < index)
          .map((r) => r.solve),
      );
      const both = pairs.filter((pair) => pair.every((arm) => arm.some((s) => seen.has(s))));
      const status = isString(data.crash) ? "crashed" : data.cut === true ? "cut" : "recorded";
      const solves = asNumber(data.solves);
      const listed = solves === null ? "solve count unknown" : `${plural(solves, "solve")} listed`;
      const coverage =
        pairs.length === 0
          ? "no passing pair at cutoff"
          : `file requests on both arms for ${String(both.length)}/${String(pairs.length)} passing pairs at cutoff`;
      return `  audit @${String(index)} ${status}, ${listed}, ${coverage}`;
    });
  };
}

function feedbackRows(log: Index): string[] {
  const { events } = log;
  const freezes = eventsOf(events, "build.checkpoint");
  const reviews = practiceAudits(log);
  const reported = new Map(log.compared.map((c) => [c.session, c]));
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
    const compared = reported.get(session);
    const decisions = compared && judgeDecisions(compared);
    const ties =
      decisions && decisions.balloted > 0
        ? `. ${String(decisions.tied)}/${String(decisions.balloted)} fully judged tasks ended tied`
        : "";
    const outcome = !decisions
      ? "No comparison report"
      : decisions.total === 0
        ? "Held-out decisions unmeasured"
        : `Judge decided ${String(decisions.judged)}/${String(decisions.total)} held-out tasks${ties}`;
    if (fresh === data.starter)
      return [`${session} starter check against reference ${old.slice(0, 8)}. ${outcome}.`];
    const previous = starts[n - 1]?.index ?? -1;
    const checkpoint = freezes.findLast(
      (c) => c.index > previous && c.index < index && c.event.data.harness === fresh,
    );
    const cut = checkpoint?.index ?? index;
    const setting = asString(data.setting ?? compared?.last.setting);
    const { records } = practiceRecords(events.slice(0, cut), fresh, old, setting);
    const groups = [...records.values()];
    const candidate = groups.filter((r) => r.has(fresh));
    const earlier = groups.filter((r) => r.has(old) && [...r.keys()].some((h) => h !== old && h !== fresh));
    const paired = candidate.filter((r) => r.has(old));
    const passing = paired.flatMap<[string[], string[]]>((r) => {
      const [a, b] = [r.get(old), r.get(fresh)];
      return a && b && a.passed > 0 && b.passed > 0 ? [[a.solves, b.solves]] : [];
    });
    const scope =
      judgeIn(data) === undefined
        ? ""
        : objectiveRuleIn(data) === undefined
          ? " Practice tests validity only."
          : " Practice tests validity and code only.";
    return [
      `${session} reference ${old.slice(0, 8)}, candidate ${fresh.slice(0, 8)} before ${checkpoint ? "freeze" : "start"} @${String(cut)}: ${plural(candidate.length, "candidate task")}, ${String(paired.length)} paired, ${String(passing.length)} with passes on both arms. Reference paired with other revisions on ${plural(earlier.length, "task")}. ${outcome}.${scope}`,
      ...reviews(session, index, passing),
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
  const referenceAt = referenceAtStart(events);
  const readings = new Map(log.compared.map((c) => [c.session, asString(c.last.reading)]));
  const compared = new Map<string, string[]>();
  for (const { session, fresh } of log.of("comparison.started")) {
    if (!isString(session) || !isString(fresh)) continue;
    const label = `compared ${session} (${readings.get(session) ?? "no report"})`;
    addLabel(compared, fresh, label);
  }
  const refAt = (index: number) => asString(referenceAt(index)) ?? starter;
  const roleOf = (s: Solve) => {
    if (s.harness === "") return NOT_RECORDED;
    if (s.harness === starter) return "starter";
    if (s.harness === refAt(s.index)) return "reference";
    return compared.get(s.harness)?.join(", ") ?? "practised-only";
  };
  const ids = taskIds(events);
  const practiceCalls = Map.groupBy(
    callsOf(log.traces, "build").filter(({ tool }) => tool === "practice"),
    ({ id }) => id,
  );
  const rows: string[] = [];
  const inWin = new Set<string>();
  const roles: { role: string; outcome: string }[] = [];
  let empty = 0;
  for (const build of log.builds) {
    if (only !== null && only !== build.session) continue;
    const calls = practiceCalls.get(build.session) ?? [];
    const unanswered = new Set(calls.map((c) => c.index));
    const match = practiceCallMatcher(calls, starter, refAt);
    for (const s of practiceOf(log, build)) {
      inWin.add(s.id);
      const taskId = ids.get(s.version) ?? s.version.slice(0, 8);
      const call = match(s, taskId);
      if (call) unanswered.delete(call.index);
      const label = roleOf(s);
      const outcome = s.outcome ?? "unfinished";
      roles.push({ role: label.replace(/ \(.*$/u, ""), outcome });
      rows.push(
        [
          build.session,
          call?.turn ?? "-",
          s.id,
          taskId,
          s.harness.slice(0, 8) || "-",
          label,
          outcome,
          s.kind ?? "-",
          s.seconds > 0 ? s.seconds.toFixed(1) : "-",
          s.turns ?? "-",
          s.billed?.toFixed(4) ?? "-",
        ].join("\t"),
      );
    }
    empty += unanswered.size;
  }
  const outside = only === null ? practiceRan(events).filter(({ id }) => !inWin.has(id)).length : 0;
  return [
    "practice: one row per solve, with the harness actually run. Reference and candidate solves can alternate without an edit.",
    "session\tturn\tsolve\ttask\tharness\trole\toutcome\tkind\tseconds\tturns\tbilled",
    ...rows,
    `totals: ${String(rows.length)} practice solves; by role ${tally(countBy(roles, (s) => s.role))}`,
    `by role and outcome: ${tally(countBy(roles, (s) => `${s.role} ${s.outcome}`))}`,
    `practice calls that started no solve: ${String(empty)}`,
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
  const taskIdByVersion = taskIds(log.events);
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
          (s, id) => s + (log.solveById.get(id)?.billed ?? 0),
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
  const triesBy = Map.groupBy(log.solves, (s) => s.comparison);
  const tried = (s: Solve) => log.conditions.get(s.condition)?.harness ?? NOT_RECORDED;
  const labelOf = harnessLabels(
    new Set([
      ...epochs.map(({ reference }) => reference),
      ...promoted.map(({ value }) => value),
      ...reported.flatMap(({ data }) => [data.old, data.fresh].filter(isString)),
      ...log.solves.map(tried),
    ]),
  );
  const starter = reported.map(({ data }) => data.starter).find(isString) ?? null;
  const refAt = (idx: number) =>
    labelOf(epochs.findLast(({ from }) => from <= idx)?.reference ?? "starter", starter);
  const lines = starts.flatMap(({ index, value: session, data }) => {
    const endRow = finishedBy.get(session)?.find((e) => e.index > index);
    const until = endRow === undefined ? events.length : endRow.index;
    const props = proposalsBy.get(session) ?? [];
    const adm = props.filter((p) => admitted.has(p.version));
    const admSet = new Set(adm.map((p) => p.version));
    const famCounts = Object.values(
      countBy(
        adm.filter((p) => isString(p.family)),
        ({ family }) => family ?? "",
      ),
    );
    const own = callsBy.get(session) ?? [];
    const [shells, tryAns] = [
      own.filter(({ tool }) => tool === "bash"),
      own.filter(({ tool }) => tool === "try_answer"),
    ];
    const tries = countBy(triesBy.get(session) ?? [], tried);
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

function duplicateRows(
  tasks: readonly {
    id: string;
    brief: string;
    draws: readonly { session: string }[];
  }[],
): string[] {
  const floor = 0.55;
  const groups = Map.groupBy(tasks, ({ brief }) => brief);
  const copies = [...groups.values()].filter((group) => group.length > 1);
  const earlier = new Map<string, Set<string>>();
  const near: { score: number; line: string }[] = [];
  for (const [brief, group] of groups) {
    const words = brief.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const grams = new Set<string>();
    for (let i = 2; i < words.length; i++) grams.add(words.slice(i - 2, i + 1).join(" "));
    if (grams.size === 0) continue;
    const ids = group.map(({ id }) => id).join(",");
    let score = 0;
    let nearest = "";
    for (const [other, prev] of earlier) {
      if (Math.min(grams.size, prev.size) < Math.max(floor, score) * Math.max(grams.size, prev.size))
        continue;
      const shared = grams.intersection(prev).size;
      const overlap = shared / (grams.size + prev.size - shared);
      if (overlap > score) {
        nearest = other;
        score = overlap;
      }
    }
    earlier.set(ids, grams);
    if (score >= floor) near.push({ score, line: [ids, nearest, score.toFixed(3)].join("\t") });
  }
  return [
    `Repeated briefs ignoring whitespace: ${String(copies.length)} clusters, ${String(tasks.length - groups.size)} extra copies. Check whether inputs change the decision.`,
    "identical instructions\tshared registrations",
    ...copies.map((group) => {
      const registrations = Map.groupBy(
        group.flatMap(({ id, draws }) => draws.map(({ session }) => ({ id, session }))),
        ({ session }) => session,
      );
      const shared = [...registrations].flatMap(([session, members]) =>
        members.length > 1 ? [`${session}=${members.map(({ id }) => id).join(",")}`] : [],
      );
      return [group.map(({ id }) => id).join(","), shared.join(" ") || "none"].join("\t");
    }),
    `distinct instructions\tnearest earlier\tword trigram Jaccard >= ${floor.toFixed(2)}`,
    ...near
      .toSorted((a, b) => b.score - a.score)
      .slice(0, 40)
      .map(({ line }) => line),
  ];
}

export function nearnessRows(events: readonly LogEvent[]): string[] {
  const admitted = admissionsOf(events);
  const releases = new Map(
    eventsOf(events, "task.state").flatMap(({ index, event }) =>
      releasedVersions(event.data).map((version) => [version, index] as const),
    ),
  );
  const practice = new Map<string, number>();
  for (const { under, finished } of ended(practiceRan(events))) {
    if ((releases.get(under.task) ?? Infinity) < finished)
      practice.set(under.task, Math.min(practice.get(under.task) ?? Infinity, finished));
  }
  const proposed = new Map(
    eventsOf(events, "task.proposed").map(({ index, event }) => [event.data.version, index]),
  );
  const draws = eventsOf(events, "comparison.started").map(({ index, event }) => ({
    index,
    session: asString(event.data.session) ?? String(index),
    versions: new Set(strings(event.data.tasks)),
  }));
  const tasks = proposedTasks(events).flatMap(({ input, taskId, family, version }) => {
    if (input === undefined || !isString(family) || family === "" || admitted.get(version) === false)
      return [];
    const brief = workspaceInstruction(input.publicInput, []).trim().replaceAll(/\s+/gu, " ");
    if (brief === "") return [];
    const words = new Set(brief.toLowerCase().match(/[\p{L}_]{4,}/gu));
    return [
      {
        id: taskId ?? version,
        version,
        family,
        brief,
        words,
        draws: draws.filter(({ versions }) => versions.has(version)),
      },
    ];
  });
  const counts = countBy(
    tasks.flatMap(({ words }) => [...words]),
    (word) => word,
  );
  const weight = (word: string) => Math.log((1 + tasks.length) / (counts[word] ?? 1)) ** 2;
  const norms = new Map(
    tasks.map((task) => [task, Math.sqrt([...task.words].reduce((n, w) => n + weight(w), 0))]),
  );
  const rows: { score: number; line: string }[] = [];
  for (const from of tasks) {
    const finished = practice.get(from.version);
    if (finished === undefined) continue;
    for (const to of tasks) {
      if (from.family === to.family) continue;
      const draw = to.draws.find(({ index }) => index > finished);
      if (!draw) continue;
      let shared = 0;
      for (const word of from.words) if (to.words.has(word)) shared += weight(word);
      if (shared === 0) continue;
      const score = shared / ((norms.get(from) ?? 0) * (norms.get(to) ?? 0));
      const later = (proposed.get(to.version) ?? 0) > (releases.get(from.version) ?? Infinity);
      rows.push({
        score,
        line: [
          from.id,
          to.id,
          draw.session,
          later ? "after release" : "already proposed",
          score.toFixed(3),
        ].join("\t"),
      });
    }
  }
  return [
    `nearness: ${String(tasks.length)} named briefs. Review shared decisions across families. Wording alone cannot establish leakage.`,
    "practice\theld-out\tfirst draw after practice\ttarget proposed\tIDF cosine",
    ...rows
      .toSorted((a, b) => b.score - a.score)
      .slice(0, 10)
      .map(({ line }) => line),
    ...duplicateRows(tasks),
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
        ...taskGroups(events).scored.map(({ task }) => `task\t${name}\t${task.taskId ?? task.version}\t`),
        ...versions.map((d) => `version\t${name}\t${d}\t`),
      ].join("\n"),
    );
    return 0;
  }
  if (asked !== null) {
    const found = Object.values(taskGroups(events))
      .flat()
      .find(({ task }) => task.taskId === asked || task.version.startsWith(asked));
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
    console.log(taskLines(found.task, found.where, whole).join("\n"));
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
