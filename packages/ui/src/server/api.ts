import { programsOf } from "#src/harness/programs.ts";
import { type LogEvent, readEventAt, TRACE_KINDS } from "#src/kernel/log.ts";
import type { TraceRole } from "#src/kernel/trace.ts";
import { sha256 } from "#src/meta/digest.ts";
import {
  closeSync,
  containsPath,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import {
  asNumber,
  asString,
  isNumber,
  isRecord,
  isString,
  type JsonValue,
  textOf,
} from "#src/meta/json-shape.ts";
import { dirname, extname, isSafePathSegment, join, relative } from "#src/meta/path.ts";
import { errorMessage } from "#src/meta/process.ts";
import { hasText, plural } from "#src/meta/text.ts";
import {
  type AnswerOf,
  API_PREFIX,
  type ApiError,
  type Endpoint,
  type Endpoints,
  EXAM_ONLY,
  type FileContent,
  type HarnessDiff,
  type HarnessFile,
  type HarnessFiles,
  type Issue,
  type LogEventDetail,
  PARAMETERS,
  type Query,
  type Refusal,
  type Tier,
  type Timeline,
  type TimelineGroup,
  type TimelineRow,
  TOKEN_HEADER,
} from "../models.ts";
import { money, seconds } from "../views/campaign-data.ts";
import { campaignAnswer, campaignsAnswer, harnessesIn, PUBLIC_ENDINGS, readAll } from "./campaigns.ts";
import {
  campaignAt,
  examTier,
  type Found,
  type Handler,
  type Log,
  once,
  type Reading,
  type Trees,
  Unanswerable,
} from "./logs.ts";
import { moveAnswer, solveAnswer, taskAnswer, tasksAnswer } from "./move.ts";

type Open = {
  readonly row: TimelineRow;
  until: string | null;
  turns: number;
  calls: number;
  compactions: number;
  said: string;
};

const SEAT_LABELS: Record<string, string | null> = {
  build: "Builder session",
  exam: "Examiner session",
  draft: "Exam draft",
  referee: null,
  solve: null,
} satisfies Record<TraceRole, string | null>;
const UNSAID = new Set([
  "verdict",
  "condition.recorded",
  "referee.finding",
  "referee.pair",
  "referee.marks",
  "referee.brief",
]);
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
  "task.proposed": (d) => `proposed in ${textOf(d.session, "?")}`,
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
const when = <T>(v: T | null, fmt: (x: T) => string): string | null => (v === null ? null : fmt(v));
const joined = (...parts: readonly (string | null)[]): string => parts.filter(hasText).join(" · ");
const digest = (d: LogEvent["data"]) => asString(d.harness)?.slice(0, 12) ?? "a harness";
const checkerLine = (d: LogEvent["data"], kind: string) =>
  joined(
    kind === "contract.frozen" ? "Contract frozen" : "Checks read",
    when(many(d.checks) ?? many(d.rows), (n) => plural(n, "check")),
    when(many(d.admitted), (n) => `${String(n)} admitted`),
    when(many(d.faults), (n) => plural(n, "fault")),
  );

const FORMATTERS: Record<string, (d: LogEvent["data"], kind: string, exam: boolean) => string> = {
  "referee.practice": (d, _kind, exam) => {
    const reader = textOf(d.reader);
    const side = reader.endsWith("-exam") ? "exam" : reader.endsWith("-work") ? "work" : null;
    const place = reader.includes("-before-") ? "before" : reader.includes("-after-") ? "after" : null;
    const recheck = /-(?:before|after)-\d+-(?:work|exam)$/u.test(reader) ? "recheck" : null;
    const crashText = asString(d.crash);
    const crash = hasText(crashText) ? (exam || side !== "exam" ? crashText : "crashed") : null;
    return joined(
      "Practice audit",
      side,
      place,
      recheck,
      when(asString(d.to), (to) => `To ${to}`),
      when(asNumber(d.turns), (n) => plural(n, "turn")),
      d.cut === true ? "cut" : null,
      crash,
    );
  },
  "referee.batch": (d, _kind, exam) => {
    const [reviewed, repaired, returned] = [many(d.reviewed), asNumber(d.repaired), asNumber(d.returned)];
    const hasCounts = [reviewed, repaired, returned].some((n) => n !== null && n > 0);
    const errorText = asString(d.error);
    const fail = hasText(errorText) ? (exam ? errorText : "failed") : null;
    return fail !== null && !hasCounts
      ? joined("New tasks attacked", fail)
      : joined(
          "New tasks attacked",
          when(reviewed, (n) => `${String(n)} stand`),
          when(repaired, (n) => `${String(n)} repaired`),
          when(returned, (n) => `${String(n)} returned`),
          when(
            isRecord(d.plainErrors) ? Object.keys(d.plainErrors).length : null,
            (n) => `${plural(n, "plain error")} shown`,
          ),
          fail,
        );
  },
  "referee.repair": (d) => joined("Task repaired", asString(d.task)),
  "campaign.opened": (d) =>
    joined(
      "Campaign opened",
      asString(d.project),
      when(asString(isRecord(d.parent) ? d.parent.campaign : null), (p) => `from ${p}`),
      when(asString(isRecord(d.solver) ? d.solver.model : d.solver), (s) => `solver ${s}`),
      when(asNumber(d.budget), (n) => `budget ${money(n)}`),
    ),
  "campaign.setting": (d) =>
    joined(
      "Setting fixed",
      when(asNumber(d.modelTurns), (n) => plural(n, "model turn")),
      when(asNumber(d.minutes), (n) => `${String(n)} min a solve`),
      when(asNumber(d.solves), (n) => `${plural(n, "rollout")} per arm`),
    ),
  "campaign.move": (d, _kind, exam) =>
    joined(
      `Move: ${textOf(d.move, "?")}`,
      !exam && (d.move === "accept" || d.move === "draft") ? null : asString(d.why),
    ),
  "campaign.word": (d) => joined(`Operator signal: ${textOf(d.word, "?")}`, asString(d.why)),
  "campaign.ended": (d) =>
    joined(
      `Campaign ended: ${textOf(d.ending, "?")}`,
      when(asString(d.successor), (s) => `successor ${s}`) ??
        (PUBLIC_ENDINGS.has(textOf(d.ending)) ? asString(d.why) : null),
    ),
  "exam.revised": (d) =>
    joined(`Exam revised (${textOf(d.kind, "?")})`, asString(d.draftHash)?.slice(0, 12) ?? null),
  "campaign.waited": (d) =>
    [
      "Waited",
      when(asNumber(d.ms), (n) => seconds(n / 1000)),
      when(asString(d.for), (w) => WAITS[w] ?? `for ${w}`),
    ]
      .filter(hasText)
      .join(" "),
  "checker.read": checkerLine,
  "checker.admitted": () => "Task checker admitted",
  "contract.frozen": checkerLine,
  "harness.version": (d) => joined("Harness version", asString(d.version), asString(d.note)),
  "harness.promoted": (d) => `Promoted ${digest(d)} to reference`,
  "harness.reverted": (d) => `Reverted reference to ${digest(d)}`,
  "harness.imported": (d) => `Imported ${digest(d)}`,
  "build.checkpoint": () => "Harness kept before a comparison",
  "comparison.started": (d) =>
    joined(
      "Comparison started",
      when(many(d.tasks), (n) => plural(n, "task")),
      when(asNumber(d.solves), (n) => `${plural(n, "rollout")} per arm`),
    ),
  "comparison.reported": (d) =>
    `Comparison read ${textOf(d.reading, "nothing")}${d.screened === true ? " (screened)" : ""}`,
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
  return joined(
    d.changed === true ? "changed the harness" : d.changed === false ? "left the harness" : null,
    when(many(d.practiceSolves), (n) => plural(n, "practice solve")),
  );
}

const OWNER_FIELD: Record<string, string> = { solve: "solve", referee: "reader" };
const ownerOf = (seat: string, d: LogEvent["data"]): string | null =>
  when(asString(d[OWNER_FIELD[seat] ?? "session"]), (id) => `${seat} ${id}`);

const endingWords = (e: unknown): string =>
  !isRecord(e)
    ? "ended"
    : e.outcome === "pass"
      ? "valid"
      : e.outcome === "flagged"
        ? "flagged"
        : (asString(e.kind) ?? textOf(e.outcome, "ended"));

function buildLines(events: readonly LogEvent[], exam: boolean): readonly TimelineRow[] {
  const lines: Open[] = [];
  const [open, held] = [new Map<string, Open>(), new Map<string, string>()];
  const solveKey = (d: LogEvent["data"]) => `${textOf(d.task, "?")} ${textOf(d.comparison)}`;
  const start = (
    [index, event]: readonly [number, LogEvent],
    group: TimelineGroup,
    what: string,
    owner?: string,
  ) => {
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
  for (const entry of events.entries()) {
    const [index, event] = entry;
    const { kind, data } = event;
    if (UNSAID.has(kind)) continue;
    const [seat = "", part = ""] = kind.split(".");
    const owner = ownerOf(seat, data);
    const counter = TRACE_PART[part];
    if (counter !== undefined) {
      const counting =
        (owner === null ? undefined : open.get(owner)) ??
        start(entry, seat === "solve" ? "solve" : "session", owner ?? kind, owner ?? undefined);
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
        what = joined(`Solve ${textOf(data.solve, "?")}`, textOf(data.comparison, "practice"), waited);
      } else what = joined(`${label} ${textOf(data.session, "?")}`, asString(data.model));
      start(entry, seat === "solve" ? "solve" : "session", what, owner);
      continue;
    }
    const line = owner === null ? undefined : open.get(owner);
    if (part === "finished" && line !== undefined && tracked) {
      line.said = joined(
        line.said,
        seat === "solve"
          ? endingWords(data.ending)
          : joined(textOf(data.ended, "ended"), handedOver(seat, data)),
        when(asNumber(data.seconds), seconds),
        when(asNumber(data.billed), money),
      );
      line.until = event.at;
      continue;
    }
    if (seat === "task" && isString(data.version)) {
      const task = `task ${data.version}`;
      const known =
        open.get(task) ??
        start(entry, "task", `Task ${asString(data.taskId) ?? data.version.slice(0, 12)}`, task);
      known.said = joined(known.said, TASK_NOTE[kind]?.(data) ?? null);
      if (known.row.index !== index) known.until = event.at;
      continue;
    }
    const plain = kind.replaceAll(".", " ");
    start(
      entry,
      GROUP_OF[kind] ?? "campaign",
      FORMATTERS[kind]?.(data, kind, exam) ?? `${plain.charAt(0).toUpperCase()}${plain.slice(1)}`,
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
}

const linesIn = once(({ events }) => ({
  default: buildLines(events, false),
  exam: buildLines(events, true),
}));

function logAnswer(reading: Reading, query: Query<"log">): Timeline {
  const { log, issues } = campaignAt(reading, query.key);
  const rows = examTier(reading.tier) ? linesIn(log).exam : linesIn(log).default;
  return { tier: reading.tier, issues, rows, events: log.events.length };
}

function eventAnswer(reading: Reading, query: Query<"event">): LogEventDetail {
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

type HarnessPart = { readonly path: string; readonly at: string; readonly bytes: number };
type Kept = { readonly root: string; readonly states: string };

const [CLOSED, FILE_BYTES, DEPTH, MOST_FILES, FILE_DIFF_EDITS, DIFF_MS] = [
  "correctness-model",
  512 * 1024,
  12,
  400,
  50_000,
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

function harnessAnswer(reading: Reading, query: Query<"harness">): HarnessFiles {
  const { kept, issues } = rooted(reading, query.key, query.digest);
  if (kept === null) return { tier: reading.tier, issues, files: [] };
  const about = new Map(programsOf(kept.root).map(({ at, account }) => [relative(kept.root, at), account]));
  return {
    tier: reading.tier,
    issues,
    files: walk(kept, issues).map(({ path, bytes }) => ({ path, bytes, about: about.get(path) ?? null })),
  };
}

function harnessFileAnswer(reading: Reading, query: Query<"harness-file">): HarnessFile {
  const { kept, issues } = rooted(reading, query.key, query.digest);
  const file = kept === null ? null : fileAt(kept, query.path);
  const base = { tier: reading.tier, issues };
  if (file?.at == null) {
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

function harnessDiffAnswer(reading: Reading, query: Query<"harness-diff">): HarnessDiff {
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
    const diff =
      Date.now() < deadline
        ? Bun.diff.createPatch(before, after, {
            oldFileName: `a/${path}`,
            newFileName: `b/${path}`,
            maxEditLength: FILE_DIFF_EDITS,
          })
        : undefined;
    if (diff === undefined) {
      issues.push({
        level: "warning",
        source: path,
        message: `not diffed: exceeded the ${String(FILE_DIFF_EDITS)}-edit per-file cap or the ${String(DIFF_MS)} ms answer diff budget`,
      });
    }
    return [{ path, change, diff: diff ?? null } as const];
  });
  return { tier: reading.tier, issues, files };
}

export interface ServerOptions {
  readonly repo: string;
  readonly trees: Trees;
  readonly token: string;
  readonly examSide: boolean;
  readonly now?: (() => number) | undefined;
}

type Handlers = { readonly [Name in Endpoint]: Handler<Name> };

export const HANDLERS: Handlers = {
  campaigns: campaignsAnswer,
  campaign: campaignAnswer,
  move: moveAnswer,
  solve: solveAnswer,
  tasks: tasksAnswer,
  task: taskAnswer,
  log: logAnswer,
  event: eventAnswer,
  harness: harnessAnswer,
  "harness-file": harnessFileAnswer,
  "harness-diff": harnessDiffAnswer,
};

const LOOPBACK = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/u;

function json(status: number, body: AnswerOf<Endpoint> | ApiError): Response {
  return new Response(capturedJsonStringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

const refusal = (refused: Refusal, error: string): Response => json(403, { error, refused });

const loopbackHost = (host: string | null): boolean => LOOPBACK.test((host ?? "").trim().toLowerCase());

const isEndpoint = (name: string): name is Endpoint => Object.hasOwn(PARAMETERS, name);

function examSideRefusal(endpoint: Endpoint, tier: Tier): Response | null {
  if (tier === "exam" || !EXAM_ONLY.has(endpoint)) return null;
  return refusal(
    "exam-side",
    `/api/${endpoint} is exam-side: start the server with --exam-side to read it, on a host no Builder or solver shares`,
  );
}

function queryOf<Name extends Endpoint>(endpoint: Name, url: URL): Query<Name> {
  const { required, optional } = PARAMETERS[endpoint];
  const missing = required.filter((name) => !url.searchParams.has(name));
  if (missing.length > 0) {
    throw new Unanswerable(400, `/api/${endpoint} needs ${missing.join(", ")}`);
  }
  const query: Record<string, string> = {};
  for (const name of [...required, ...optional]) {
    const value = url.searchParams.get(name);
    if (value !== null) query[name] = value;
  }
  // SAFETY: every required key in PARAMETERS[endpoint] was checked present above and optional keys hold strings.
  return query as Query<Name>;
}

function answerOf<Name extends Endpoint>(
  endpoint: Name,
  query: Query<Name>,
  reading: Reading,
): Endpoints[Name]["answer"] {
  const handler: Handler<Name> = HANDLERS[endpoint];
  return handler(reading, query);
}

export async function handleApiRequest(options: ServerOptions, request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (!loopbackHost(request.headers.get("host"))) {
    return refusal("host", "the API answers a loopback Host alone");
  }
  const offered = request.headers.get(TOKEN_HEADER);
  if (offered === null || sha256(offered) !== sha256(options.token)) {
    return refusal("token", "the API needs the token the server printed at its start");
  }
  if (request.method !== "GET") return json(405, { error: "the API reads and writes nothing" });
  const endpoint = url.pathname.slice(API_PREFIX.length);
  if (!url.pathname.startsWith(API_PREFIX) || !isEndpoint(endpoint)) {
    return json(404, { error: `no endpoint ${url.pathname}` });
  }
  const tier: Tier = options.examSide ? "exam" : "default";
  const refused = examSideRefusal(endpoint, tier);
  if (refused !== null) return refused;
  try {
    const query = queryOf(endpoint, url);
    if (endpoint === "campaigns") await readAll(options);
    return json(
      200,
      answerOf(endpoint, query, { repo: options.repo, trees: options.trees, tier, now: options.now }),
    );
  } catch (error) {
    return json(error instanceof Unanswerable ? error.status : 500, { error: errorMessage(error) });
  }
}
