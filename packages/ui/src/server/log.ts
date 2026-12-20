import { type LogEvent, readEventAt, TRACE_KINDS } from "../../../../src/kernel/log.ts";
import type { TraceRole } from "../../../../src/kernel/trace.ts";
import { asNumber, asString, isNumber, isRecord, isString } from "../../../../src/meta/json-shape.ts";
import { plural } from "../../../../src/meta/text.ts";
import type { LogEventDetail, Query, Timeline, TimelineGroup, TimelineRow } from "../models.ts";
import { money, seconds } from "../views/format.ts";
import { campaignAt, once, type Reading, Unanswerable } from "./logs.ts";

interface Open {
  readonly row: TimelineRow;
  until: string | null;
  turns: number;
  calls: number;
  compactions: number;
  said: string;
}

const SEAT_LABELS: Record<string, string | null> = {
  build: "Builder session",
  exam: "Examiner session",
  draft: "Exam draft",
  referee: null,
  solve: null,
} satisfies Record<TraceRole, string | null>;
const UNSAID = new Set(["verdict", "condition.recorded", "referee.finding", "referee.pair", "referee.brief"]);
const STRIPPED = new Set(["task.proposed", "verdict", "task.feasible", "exam.drafted"]);
const WAITS: Record<string, string> = {
  provider: "for the provider's limit to reset",
  network: "after the network failed a session",
};
const TRACE_PART: Record<string, "turns" | "calls" | "compactions"> = {
  turn: "turns",
  call: "calls",
  compacted: "compactions",
};
const TASK_NOTE: Record<string, (data: LogEvent["data"]) => string | null> = {
  "task.proposed": (d) => `proposed in ${asString(d.session) ?? "?"}`,
  "task.state": (d) => asString(d.state),
  "task.feasible": () => "valid answer recorded",
};
const GROUP_OF: Record<string, TimelineGroup> = {
  "campaign.waited": "wait",
  "harness.version": "harness",
  "harness.promoted": "harness",
  "harness.reverted": "harness",
  "harness.imported": "harness",
  "build.checkpoint": "harness",
  "comparison.started": "session",
  "comparison.reported": "session",
};

const many = (v: unknown): number | null => (Array.isArray(v) ? v.length : asNumber(v));
const joined = (...parts: readonly (string | null)[]): string =>
  parts.filter((p): p is string => p !== null && p !== "").join(" · ");
const digest = (d: LogEvent["data"]) => asString(d.harness)?.slice(0, 12) ?? "a harness";
const checkerLine = (d: LogEvent["data"], kind: string) => {
  const [checks, admitted, faults] = [many(d.checks) ?? many(d.rows), many(d.admitted), many(d.faults)];
  return joined(
    kind === "contract.frozen" ? "Contract frozen" : "Checks read",
    checks === null ? null : plural(checks, "check"),
    admitted === null ? null : `${String(admitted)} admitted`,
    faults === null ? null : plural(faults, "fault"),
  );
};

const FORMATTERS: Record<string, (d: LogEvent["data"], kind: string) => string> = {
  "referee.practice": (d) =>
    joined(
      "Practice audit",
      asString(d.to) === null ? "No handover" : `To ${asString(d.to) ?? ""}`,
      asString(d.crash),
    ),
  "campaign.opened": (d) => {
    const solver = asString(isRecord(d.solver) ? d.solver.model : d.solver);
    const parent = asString(isRecord(d.parent) ? d.parent.campaign : null);
    return joined(
      "Campaign opened",
      asString(d.project),
      parent === null ? null : `from ${parent}`,
      solver === null ? null : `solver ${solver}`,
      isNumber(d.budget) ? `budget ${money(d.budget)}` : null,
    );
  },
  "campaign.setting": (d) =>
    joined(
      "Setting fixed",
      isNumber(d.modelTurns) ? plural(d.modelTurns, "model turn") : null,
      isNumber(d.minutes) ? `${String(d.minutes)} min a solve` : null,
      isNumber(d.solves) ? `${plural(d.solves, "rollout")} per arm` : null,
    ),
  "campaign.move": (d) => joined(`Move: ${asString(d.move) ?? "?"}`, asString(d.why)),
  "campaign.word": (d) => joined(`Operator signal: ${asString(d.word) ?? "?"}`, asString(d.why)),
  "campaign.ended": (d) =>
    joined(
      `Campaign ended: ${asString(d.ending) ?? "?"}`,
      isString(d.successor) ? `successor ${d.successor}` : asString(d.why),
    ),
  "exam.revised": (d) =>
    joined(`Exam revised (${asString(d.kind) ?? "?"})`, asString(d.draftHash)?.slice(0, 12) ?? null),
  "campaign.waited": (d) => {
    const w = asString(d.for);
    return [
      "Waited",
      isNumber(d.ms) ? seconds(d.ms / 1000) : null,
      w === null ? null : (WAITS[w] ?? `for ${w}`),
    ]
      .filter((p) => p !== null)
      .join(" ");
  },
  "checker.read": checkerLine,
  "checker.admitted": () => "Task checker admitted",
  "contract.frozen": checkerLine,
  "harness.version": (d) => joined("Harness version", asString(d.version), asString(d.note)),
  "harness.promoted": (d) => `Promoted ${digest(d)} to reference`,
  "harness.reverted": (d) => `Reverted reference to ${digest(d)}`,
  "harness.imported": (d) => `Imported ${digest(d)}`,
  "build.checkpoint": (d) =>
    d.harness === null ? "Pending checkpoint released" : "Harness kept before a comparison",
  "comparison.started": (d) => {
    const tasks = many(d.tasks);
    return joined(
      "Comparison started",
      tasks === null ? null : plural(tasks, "task"),
      isNumber(d.solves) ? `${plural(d.solves, "rollout")} per arm` : null,
    );
  },
  "comparison.reported": (d) =>
    d.abandoned === true
      ? "Pending comparison abandoned"
      : `Comparison read ${asString(d.reading) ?? "nothing"}${d.screened === true ? " (screened)" : ""}`,
};

function handedOver(seat: string, d: LogEvent["data"]): string | null {
  if (seat === "exam") {
    return (
      [
        ["proposed", many(d.proposed)],
        ["held out", many(d.held)],
        ["refused", many(d.refused)],
      ] as const
    )
      .flatMap(([word, v]) => (v === null ? [] : [`${String(v)} ${word}`]))
      .join(", ");
  }
  if (seat !== "build") return null;
  const solves = many(d.practiceSolves);
  return joined(
    d.changed === true ? "changed the harness" : d.changed === false ? "left the harness" : null,
    solves === null ? null : plural(solves, "practice solve"),
  );
}

const ownerOf = (seat: string, d: LogEvent["data"]): string | null =>
  seat === "solve"
    ? isString(d.solve)
      ? `solve ${d.solve}`
      : null
    : seat === "referee"
      ? isString(d.reader)
        ? `referee ${d.reader}`
        : null
      : isString(d.session)
        ? `${seat} ${d.session}`
        : null;

const endingWords = (e: unknown): string =>
  !isRecord(e)
    ? "ended"
    : e.outcome === "pass"
      ? "valid"
      : e.outcome === "flagged"
        ? "flagged"
        : (asString(e.kind) ?? asString(e.outcome) ?? "ended");

const linesIn = once(({ events }) => {
  const lines: Open[] = [];
  const [open, held] = [new Map<string, Open>(), new Map<string, string>()];
  const solveKey = (d: LogEvent["data"]) => `${asString(d.task) ?? "?"} ${asString(d.comparison) ?? ""}`;
  const start = (index: number, event: LogEvent, group: TimelineGroup, what: string, owner?: string) => {
    const { data: d } = event;
    const line: Open = {
      row: {
        index,
        at: event.at,
        until: null,
        group,
        what,
        session: asString(d.session) ?? asString(d.comparison),
        solve: asString(d.solve),
        task: asString(d.version) ?? (event.kind === "solve.started" ? asString(d.task) : null),
      },
      until: null,
      turns: 0,
      calls: 0,
      compactions: 0,
      said: what,
    };
    lines.push(line);
    if (owner !== undefined) open.set(owner, line);
    return line;
  };
  for (const [index, event] of events.entries()) {
    const { kind, data } = event;
    if (UNSAID.has(kind)) continue;
    const [seat = "", part = ""] = kind.split(".");
    const owner = ownerOf(seat, data);
    const counter = TRACE_PART[part];
    if (counter !== undefined) {
      const counting =
        (owner === null ? undefined : open.get(owner)) ??
        start(index, event, seat === "solve" ? "solve" : "session", owner ?? kind, owner ?? undefined);
      counting[counter] += 1;
      counting.until = event.at;
      continue;
    }
    if (kind === "campaign.waited" && data.for === undefined && isNumber(data.ms)) {
      held.set(solveKey(data), `waited ${seconds(data.ms / 1000)} for the host's load`);
      continue;
    }
    const label = SEAT_LABELS[seat] ?? null;
    const tracked = seat === "solve" || label !== null;
    if (part === "started" && owner !== null && tracked) {
      let what: string;
      if (seat === "solve") {
        const waited = held.get(solveKey(data)) ?? null;
        held.delete(solveKey(data));
        what = joined(
          `Solve ${asString(data.solve) ?? "?"}`,
          asString(data.comparison) ?? "practice",
          waited,
        );
      } else what = joined(`${label} ${asString(data.session) ?? "?"}`, asString(data.model));
      start(index, event, seat === "solve" ? "solve" : "session", what, owner);
      continue;
    }
    const line = owner === null ? undefined : open.get(owner);
    if (part === "finished" && line !== undefined && tracked) {
      line.said = joined(
        line.said,
        seat === "solve"
          ? endingWords(data.ending)
          : joined(asString(data.ended) ?? "ended", handedOver(seat, data)),
        isNumber(data.seconds) ? seconds(data.seconds) : null,
        isNumber(data.billed) ? money(data.billed) : null,
      );
      line.until = event.at;
      continue;
    }
    if (seat === "task" && isString(data.version)) {
      const task = `task ${data.version}`;
      const known =
        open.get(task) ??
        start(index, event, "task", `Task ${asString(data.taskId) ?? data.version.slice(0, 12)}`, task);
      known.said = joined(known.said, TASK_NOTE[kind]?.(data) ?? null);
      if (known.row.index !== index) known.until = event.at;
      continue;
    }
    const plain = kind.replaceAll(".", " ");
    start(
      index,
      event,
      GROUP_OF[kind] ?? "campaign",
      FORMATTERS[kind]?.(data, kind) ?? `${plain.charAt(0).toUpperCase()}${plain.slice(1)}`,
    );
  }
  return lines.map(({ row, until, turns, calls, compactions, said }) => ({
    ...row,
    until,
    what: joined(
      said,
      turns + calls === 0 ? null : `${plural(turns, "turn")}, ${plural(calls, "call")}`,
      compactions === 0 ? null : plural(compactions, "compaction"),
    ),
  }));
});

export function logAnswer(reading: Reading, query: Query<"log">): Timeline {
  const { log, issues } = campaignAt(reading, query.key);
  return { tier: reading.tier, issues, rows: linesIn(log), events: log.events.length };
}

export function eventAnswer(reading: Reading, query: Query<"event">): LogEventDetail {
  const { found, log, issues } = campaignAt(reading, query.key);
  const raw = query.index;
  const index = raw === undefined ? 0 : Number(raw);
  if (raw !== undefined && (!/^\d+$/u.test(raw) || !Number.isSafeInteger(index))) {
    throw new Unanswerable(400, `index is a whole number from 0, and ${raw} is not`);
  }
  const compact = log.events[index];
  if (compact === undefined) {
    throw new Unanswerable(
      404,
      `the log holds ${String(log.events.length)} events, and no event ${String(index)}`,
    );
  }
  const event =
    STRIPPED.has(compact.kind) || TRACE_KINDS.has(compact.kind)
      ? (readEventAt(found.path, index) ?? compact)
      : compact;
  return { tier: reading.tier, issues, at: event.at, kind: event.kind, data: event.data };
}
