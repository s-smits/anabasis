import { createTwoFilesPatch } from "diff";
import { programsOf } from "../../../../src/harness/programs.ts";
import { type LogEvent, readEventAt, TRACE_KINDS } from "../../../../src/kernel/log.ts";
import type { TraceRole } from "../../../../src/kernel/trace.ts";
import { TOOL_TREE_DIR } from "../../../../src/meta/bundle-layout.ts";
import { sha256 } from "../../../../src/meta/digest.ts";
import {
  closeSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "../../../../src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "../../../../src/meta/json-runtime.ts";
import {
  asNumber,
  asString,
  isNumber,
  isRecord,
  isString,
  type JsonValue,
} from "../../../../src/meta/json-shape.ts";
import { dirname, extname, join, relative } from "../../../../src/meta/path.ts";
import { containsPath } from "../../../../src/meta/path-containment.ts";
import { isSafePathSegment } from "../../../../src/meta/path-segment.ts";
import { errorMessage } from "../../../../src/meta/runtime-values.ts";
import { plural } from "../../../../src/meta/text.ts";
import type {
  FileContent,
  HarnessDiff,
  HarnessFile,
  HarnessFiles,
  Issue,
  LogEventDetail,
  Query,
  Timeline,
  TimelineGroup,
  TimelineRow,
} from "../models.ts";
import { money, seconds } from "../views/format.ts";
import { harnessesIn } from "./campaigns.ts";
import { campaignAt, type Found, type Log, once, type Reading, Unanswerable } from "./logs.ts";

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

interface HarnessPart {
  readonly path: string;
  readonly at: string;
  readonly bytes: number;
}
interface Kept {
  readonly root: string;
  readonly states: string;
}

const [CLOSED, FILE_BYTES, DEPTH, MOST_FILES, FILE_DIFF_MS, DIFF_MS] = [
  "correctness-model",
  512 * 1024,
  12,
  400,
  500,
  2000,
];
const SEGMENT = /^[A-Za-z0-9._-]+$/u;
const TEXT_EXT = new Set([".md", ".txt", ".log", ".yaml", ".yml", ".js", ".mjs", ".cjs", ".py", ".sh", ""]);

function contentOf(path: string): FileContent {
  if (path.endsWith(".jsonl")) return "jsonl";
  if (path.endsWith(".json")) return "json";
  if (path.endsWith(".ts") || path.endsWith(".tsx")) return "typescript";
  return TEXT_EXT.has(extname(path)) ? "text" : "other";
}

function resolved(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

const isOpen = (at: string, states: string): boolean =>
  containsPath(at, states) && !at.slice(states.length).split("/").includes(CLOSED);

function harnessRoot(
  found: Found,
  log: Log,
  hash: string,
): { readonly kept: Kept | null; readonly issue: Issue | null } {
  const refused = (message: string) => ({
    kept: null,
    issue: { level: "error", source: `states/${hash}`, message } satisfies Issue,
  });
  if (!isSafePathSegment(hash)) return refused("a digest is one path segment, and this is not");
  if (!harnessesIn(log).some((card) => card.digest === hash))
    return refused("the log names no harness by this digest, so nothing under states/ is read for it");
  const named = join(dirname(found.path), "states");
  const [states, root] = [resolved(named), resolved(join(named, hash))];
  if (states === null || root === null)
    return refused("no such folder beside the log: the harness is not kept on this disk");
  return root === join(states, hash)
    ? { kept: { root, states }, issue: null }
    : refused("the folder is a link or resolves outside states/, so it is not read");
}

function walk({ root, states }: Kept, issues: Issue[]): HarnessPart[] {
  const files: HarnessPart[] = [];
  const entered = new Set<string>([root]);
  const visit = (dir: string, under: string, depth: number): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (files.length >= MOST_FILES || entry.name === CLOSED || !SEGMENT.test(entry.name)) continue;
      const [at, path] = [
        resolved(join(dir, entry.name)),
        under === "" ? entry.name : `${under}/${entry.name}`,
      ];
      if (at === null || !isOpen(at, states)) {
        issues.push({
          level: "warning",
          source: path,
          message:
            "a link that leaves the campaign's kept harnesses or enters the exam side's copy, not followed",
        });
        continue;
      }
      const stat = statSync(at);
      if (stat.isFile()) files.push({ path, at, bytes: stat.size });
      else if (stat.isDirectory() && depth < DEPTH && !entered.has(at)) {
        entered.add(at);
        visit(at, path, depth + 1);
      }
    }
  };
  visit(root, "", 0);
  if (files.length >= MOST_FILES)
    issues.push({
      level: "warning",
      source: `states/${root.split("/").at(-1) ?? ""}`,
      message: `listed the first ${String(MOST_FILES)} files only`,
    });
  return files;
}

function fileAt({ root, states }: Kept, path: string): { readonly at: string | null; readonly why: string } {
  const segments = path.split("/");
  if (segments.some((each) => each === "." || each === ".." || !SEGMENT.test(each)))
    return { at: null, why: "a path is segments of letters, digits, dots, dashes and underscores" };
  const at = resolved(join(root, ...segments));
  if (at === null) return { at: null, why: "no such file in this harness" };
  return isOpen(at, states) && statSync(at).isFile()
    ? { at, why: "" }
    : {
        at: null,
        why: "the path leaves the campaign's kept harnesses, enters the exam side's copy, or is no file",
      };
}

function headOf(at: string, bytes: number): string {
  const fd = openSync(at, "r");
  try {
    const buffer = Buffer.alloc(Math.min(bytes, FILE_BYTES));
    return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function valueOf(text: string, path: string, bytes: number): JsonValue {
  if (text.includes("\0")) return null;
  if (contentOf(path) !== "json" || bytes > FILE_BYTES) return text;
  try {
    return capturedJsonParse(text);
  } catch {
    return text;
  }
}

function diffText(file: HarnessPart | undefined): string {
  if (file === undefined) return "";
  const text = headOf(file.at, file.bytes);
  const value = valueOf(text, file.path, file.bytes);
  if (value === null) return `a binary file of ${String(file.bytes)} bytes, ${sha256(text)}\n`;
  return isString(value) ? text : `${capturedJsonStringify(value, null, 2)}\n`;
}

function rooted(reading: Reading, key: string, hash: string) {
  const { found, log, issues: read } = campaignAt(reading, key);
  const { kept, issue } = harnessRoot(found, log, hash);
  return { kept, issues: issue === null ? [...read] : [...read, issue] };
}

export function harnessAnswer(reading: Reading, query: Query<"harness">): HarnessFiles {
  const { kept, issues } = rooted(reading, query.key, query.digest);
  if (kept === null) return { tier: reading.tier, issues, files: [] };
  const about = new Map(
    programsOf(join(kept.root, TOOL_TREE_DIR)).map(({ at, account }) => [relative(kept.root, at), account]),
  );
  return {
    tier: reading.tier,
    issues,
    files: walk(kept, issues).map(({ path, bytes }) => ({ path, bytes, about: about.get(path) ?? null })),
  };
}

export function harnessFileAnswer(reading: Reading, query: Query<"harness-file">): HarnessFile {
  const { kept, issues } = rooted(reading, query.key, query.digest);
  const file = kept === null ? null : fileAt(kept, query.path);
  const base = { tier: reading.tier, issues };
  if (file?.at === null || file?.at === undefined) {
    if (file !== null) issues.push({ level: "error", source: query.path, message: file.why });
    return { ...base, content: "other", value: null, truncated: false, bytes: 0 };
  }
  try {
    const { size } = statSync(file.at);
    const value = valueOf(headOf(file.at, size), query.path, size);
    return {
      ...base,
      content: value === null ? "other" : contentOf(query.path),
      value,
      truncated: size > FILE_BYTES,
      bytes: size,
    };
  } catch (error) {
    issues.push({ level: "error", source: query.path, message: errorMessage(error) });
    return { ...base, content: "other", value: null, truncated: false, bytes: 0 };
  }
}

export function harnessDiffAnswer(reading: Reading, query: Query<"harness-diff">): HarnessDiff {
  const { found, log, issues: read } = campaignAt(reading, query.key);
  const issues: Issue[] = [...read];
  const listed = (hash: string) => {
    const { kept, issue } = harnessRoot(found, log, hash);
    if (issue !== null) issues.push(issue);
    return new Map((kept === null ? [] : walk(kept, issues)).map((file) => [file.path, file]));
  };
  const [a, b] = [listed(query.a), listed(query.b)];
  const deadline = Date.now() + DIFF_MS;
  const files = [...new Set([...a.keys(), ...b.keys()])].toSorted().flatMap((path) => {
    const [left, right] = [a.get(path), b.get(path)];
    if (left !== undefined && left.at === right?.at) return [];
    const [before, after] = [diffText(left), diffText(right)];
    if (before === after) return [];
    const change = left === undefined ? "added" : right === undefined ? "removed" : "changed";
    const timeout = Math.min(FILE_DIFF_MS, deadline - Date.now());
    const diff =
      timeout > 0
        ? createTwoFilesPatch(`a/${path}`, `b/${path}`, before, after, undefined, undefined, { timeout })
        : undefined;
    if (diff === undefined)
      issues.push({
        level: "warning",
        source: path,
        message: `not diffed: a file's diff may take ${String(FILE_DIFF_MS)} ms and an answer's diffs ${String(DIFF_MS)} ms together, and this one did not finish within what was left`,
      });
    return [{ path, change, diff: diff ?? null } as const];
  });
  return { tier: reading.tier, issues, files };
}
