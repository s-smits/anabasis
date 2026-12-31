import { starterIn } from "#src/campaign/climb.ts";
import { draftOf, PRE_SOLVES, reachedPausesSince } from "#src/campaign/opening.ts";
import { DRAFT_TOOL, HOST_TOOL, unadmitted } from "#src/kernel/acceptance.ts";
import { type EventKind, eventsOf, type LogEvent } from "#src/kernel/log.ts";
import { spendOf } from "#src/kernel/meter.ts";
import { calibrationsOf } from "#src/kernel/solves.ts";
import { type Traced, type TraceRole, tracesIn } from "#src/kernel/trace.ts";
import { releasedVersions } from "#src/kernel/task.ts";
import { HOST_TOOLS_FILE } from "#src/kernel/verify.ts";
import { TOOL_TREE_DIR } from "#src/meta/bundle-layout.ts";
import { existsSync, readdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asNumber, asRecord, isNumber, isString, numberOf, textOf } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import { hashJsonValue } from "#src/meta/digest.ts";
import { countBy, hasWholeToken, plural } from "#src/meta/text.ts";
import {
  emit,
  EXAM_END,
  FILE_WRITERS,
  type Index,
  items,
  percent,
  share,
  strings,
  tally,
  text,
  type Trigger,
} from "./folds.ts";

const EXAM_HASH_PREFIX = 16;
const CHECK_ID_RE = /^check-[a-z0-9-]+$/u;
const INTERNAL_KIND_RE = /\b(?:referee\.finding|referee\.draft(?:\.refused)?|campaign\.word)\b/u;
const WRITE_REFUSAL_RE = /\b(?:EPERM|EACCES)\b|operation not permitted|permission denied/iu;
const BUILDER_PROGRAM_FILE_RE = /(?:^|\/)\.toolchain\/(?:bin|host)\/([a-z0-9][a-z0-9._-]*)$/u;
const HARNESS_PATH_RE = /(?:^|\/)harness\//u;
const BASH_HARNESS_TARGET_RE =
  /(?:^|[\s"'=/])(?:harness\/|agent\/BUILT_AGENTS\.md|\.toolchain\/(?:bin|host)\/)/u;
const BASH_WRITE_PROGRAM_RE =
  /(?:>>?|\b(?:tee|install|cp|mv|touch|ln|chmod)\b)[^\n;|&]*\.toolchain\/(?:bin|host)\/([a-z0-9][a-z0-9._-]*)(?![a-z0-9._-])/gu;
const PRACTICE_PROGRAMS_RUN_RE = /Harness programs run: [^.\n]+\./gu;
const TRACE_BASH_PREVIEW_RE = /^\d+ bash \([^)]+\): /u;
const NON_SOLVER_SKEW = 0.4;
const MIN_SKEW_DOLLARS = 10;
const MIN_TASK_ID_LEN = 4;
const FULL_DIGEST_LEN = 64;
const SHORT_DIGEST_LEN = 8;
const CLEAN_DRAFT_ENDS = new Set(["stands", "finished"]);
const CLEAN_EXAM_ENDS = new Set(["supplied", "finished"]);
const VERIFIER_NON_RESULTS = new Set(["check", "verifier"]);
const REFEREE_DRAFT = "referee.draft";
const REFEREE_ADJUDICATE = "referee.adjudicate";
const REFEREE_PAIR = "referee.pair";
const REFEREE_BATCH = "referee.batch";
const JUDGED = [REFEREE_PAIR, "referee.marks"] as const;
const SOLVE_FINISHED = "solve.finished";
const SEAT_ROLES = {
  draft: "draft",
  exam: "examiner",
  build: "builder",
  solve: "solver",
  referee: REFEREE_ADJUDICATE,
} satisfies Record<TraceRole, string>;
const WALL_TARGET_KINDS: readonly EventKind[] = [
  "task.state",
  "task.proposed",
  "harness.promoted",
  "build.checkpoint",
  "build.finished",
];

const REFEREE_PRACTICE = "referee.practice";

const refereeRole = (id: string) =>
  id.startsWith("draft-")
    ? REFEREE_DRAFT
    : id.startsWith("judge-")
      ? REFEREE_PAIR
      : id.startsWith("batch-")
        ? REFEREE_BATCH
        : id.startsWith("practice-")
          ? REFEREE_PRACTICE
          : REFEREE_ADJUDICATE;
const passesText = (n: number) => (n === 1 ? "1 pass" : `${String(n)} passes`);
const tallyStrings = (values: readonly string[]) => tally(countBy(values, (v) => v));

const sessionOf = (data: LogEvent["data"]) => text(data.session) || "d-?";

export function draftAuditPasses(events: readonly LogEvent[]) {
  return eventsOf(events, REFEREE_DRAFT).map(({ index, event: { data } }) => {
    const probeRows = items(data.probeRows);
    const probeIds = new Set(probeRows.map((e) => asRecord(e)?.id).filter(isNumber));
    const rawFindings = items(data.findings).flatMap((e) => {
      const r = asRecord(e);
      const kind = text(r?.kind);
      return kind === "" ? [] : [{ kind, probe: asNumber(r?.probe) }];
    });
    return {
      index,
      session: sessionOf(data),
      pass: numberOf(data.pass, 1),
      verdict: text(data.verdict) || "unknown",
      findings: rawFindings.map(({ kind }) => kind),
      allFindingsProbed:
        rawFindings.length > 0 && rawFindings.every(({ probe }) => probe !== null && probeIds.has(probe)),
      probes: probeRows.length,
      turns: numberOf(data.turns),
      billed: numberOf(data.billed),
    };
  });
}

type DraftAuditPass = ReturnType<typeof draftAuditPasses>[number];

function finalDefectPasses(events: readonly LogEvent[], passes: readonly DraftAuditPass[]) {
  const byIndex = new Map(passes.map((pass) => [pass.index, pass]));
  const latest = new Map<string, DraftAuditPass>();
  const finalBySession = new Map<string, DraftAuditPass | undefined>();
  for (const { index, event } of eventsOf(events, [REFEREE_DRAFT, "exam.drafted"])) {
    if (event.kind === "exam.drafted") {
      const session = sessionOf(event.data);
      finalBySession.set(session, latest.get(session));
    } else {
      const pass = byIndex.get(index);
      if (pass !== undefined) latest.set(pass.session, pass);
    }
  }
  const [unverified, replayed]: [DraftAuditPass[], DraftAuditPass[]] = [[], []];
  for (const last of finalBySession.values()) {
    if (last?.verdict === "defects") (last.allFindingsProbed ? replayed : unverified).push(last);
  }
  return { unverified, replayed };
}

export const unverifiedFinalPasses = (
  events: readonly LogEvent[],
  passes: readonly DraftAuditPass[],
): DraftAuditPass[] => finalDefectPasses(events, passes).unverified;

function draftAuditSummary(events: readonly LogEvent[]) {
  const passes = draftAuditPasses(events);
  const refused = eventsOf(events, "referee.draft.refused").map(({ event }) => event.data);
  return {
    passes,
    refused,
    billed: passes.reduce((s, r) => s + r.billed, 0),
    turns: passes.reduce((s, r) => s + r.turns, 0),
    probes: passes.reduce((s, r) => s + r.probes, 0),
    verdicts: tally(countBy(passes, ({ verdict }) => verdict)),
    findings: tallyStrings(passes.flatMap((r) => r.findings)),
    refusedRulings: tally(countBy(refused, (d) => text(d.ruling) || "unknown")),
    ...finalDefectPasses(events, passes),
  };
}

export function draftAuditRows(events: readonly LogEvent[]): string[] {
  const { passes, refused, billed, turns, probes, verdicts, findings, refusedRulings, unverified, replayed } =
    draftAuditSummary(events);
  if (passes.length === 0 && refused.length === 0) return ["draft-audit: none recorded"];
  const finalParts = [
    ...(unverified.length > 0 ? [`unverified (${String(unverified.length)})`] : []),
    ...(replayed.length > 0 ? [`frozen-after-defects (${String(replayed.length)})`] : []),
  ];
  return [
    `draft-audit: ${passesText(passes.length)} across ${plural(new Set(passes.map((p) => p.session)).size, "session")}, $${billed.toFixed(2)} billed (${plural(turns, "turn")}, ${plural(probes, "probe")}); verdicts: ${verdicts}; findings: ${findings}; refused: ${String(refused.length)}; final-pass defects: ${finalParts.join(", ") || "none"}`,
    ...passes.map(
      (r) =>
        `  ${r.session} pass ${String(r.pass)}: ${r.verdict}, ${plural(r.findings.length, "finding")} (${tallyStrings(r.findings)}), ${plural(r.probes, "probe")}, ${plural(r.turns, "turn")}, $${r.billed.toFixed(2)}`,
    ),
    ...(refused.length === 0 ? [] : [`  refused: ${refusedRulings}`]),
  ];
}

function groundingStats(events: readonly LogEvent[]) {
  const [draft, extensions] = [draftOf(events), eventsOf(events, "checker.admitted").length];
  const checks = draft?.checks ?? [];
  const reading = eventsOf(events, "checker.read").at(-1)?.event.data;
  const frozen = eventsOf(events, "contract.frozen").at(-1)?.event.data;
  const rows = items(reading?.rows);
  const inst = (row: unknown) => text(asRecord(row)?.instrument);
  const hostNames = [
    ...new Set(
      rows
        .flatMap((row) => inst(row).split(","))
        .map((p) => p.trim())
        .filter((p) => p.startsWith(HOST_TOOL) && p.length > HOST_TOOL.length)
        .map((p) => p.slice(HOST_TOOL.length)),
    ),
  ].toSorted();
  const trial = new Set(calibrationsOf(events).map(({ id }) => id));
  const inExam = ({ event }: { readonly event: LogEvent }) => !trial.has(text(event.data.solve));
  return {
    hasDraft: draft !== null,
    totalChecks: checks.length,
    extendedCheckers: extensions,
    checksWithTools: checks.filter(({ tools }) => (tools?.length ?? 0) > 0).length,
    objectiveTools: new Set(draft?.objectiveTools).size,
    readRows: rows.length,
    draftStaged: rows.filter((row) => inst(row).startsWith(DRAFT_TOOL)).length,
    hostTools: rows.filter((row) => inst(row).startsWith(HOST_TOOL)).length,
    hostNames,
    authored: unadmitted(events, []).length,
    admitted: strings(frozen?.admitted).length,
    faultyVerdicts: eventsOf(events, "verdict")
      .filter(inExam)
      .filter(({ event }) => event.data.kind === "faulty").length,
    nonResults: eventsOf(events, SOLVE_FINISHED)
      .filter(inExam)
      .flatMap(({ event: { data } }) => {
        const ending = asRecord(data.ending);
        const kind = text(ending?.kind);
        return ending?.outcome === "non-result" && VERIFIER_NON_RESULTS.has(kind) ? [kind] : [];
      }),
  };
}

function stagedToolchainText(events: readonly LogEvent[], examsDir: string | undefined): string {
  const draft = examsDir === undefined ? null : draftOf(events);
  const toolchain =
    draft === null || examsDir === undefined
      ? null
      : join(examsDir, hashJsonValue(draft).slice(0, EXAM_HASH_PREFIX), "bundle", TOOL_TREE_DIR);
  if (toolchain === null || !existsSync(toolchain)) return "staged toolchain: none or unavailable";
  const binDir = join(toolchain, "bin");
  const stagedNames = existsSync(binDir) ? readdirSync(binDir).toSorted() : [];
  const hostPath = join(toolchain, HOST_TOOLS_FILE);
  let [origin, hostTools] = ["absent", 0];
  if (existsSync(hostPath)) {
    try {
      const parsed = asRecord(capturedJsonParse(readFileSync(hostPath, "utf8")));
      [origin, hostTools] = [text(parsed?.origin) || "unknown", strings(parsed?.tools).length];
    } catch {
      origin = "unreadable";
    }
  }
  const suffix = stagedNames.length === 0 ? "" : ` (${stagedNames.join(", ")})`;
  return `staged toolchain: host-tools origin=${origin}, host-tools=${String(hostTools)}, staged-bins=${String(stagedNames.length)}${suffix}`;
}

export function groundingRows(events: readonly LogEvent[], examsDir?: string): string[] {
  const s = groundingStats(events);
  const hostLabel = s.hostNames.length === 0 ? "" : ` (${s.hostNames.join(", ")})`;
  const extLabel = s.extendedCheckers === 0 ? "" : `; ${plural(s.extendedCheckers, "extended checker")}`;
  return [
    `grounding: ${plural(s.totalChecks, "drafted check")} (${String(s.checksWithTools)} with tools), ${plural(s.objectiveTools, "objective tool")}; checker.read ${String(s.readRows)} rows, ${String(s.draftStaged)} draft-staged, ${String(s.hostTools)} host-tool${hostLabel}, ${String(s.authored)} author-decided, ${String(s.admitted)} admitted${extLabel}`,
    `  ${stagedToolchainText(events, examsDir)}`,
    `  verifier faults: ${plural(s.faultyVerdicts, "faulty verdict")}, ${plural(s.nonResults.length, "verifier non-result")} (${tallyStrings(s.nonResults)})`,
  ];
}

function isOwnProgramMention(
  created: ReadonlySet<string | undefined>,
  toolName: string,
  args: ReturnType<typeof asRecord>,
  body: string,
  id: string,
): boolean {
  if (!created.has(id)) return false;
  if (FILE_WRITERS.has(toolName) || toolName === "read") return HARNESS_PATH_RE.test(text(args?.path));
  if (toolName === "check_harness") return true;
  if (toolName === "bash") return BASH_HARNESS_TARGET_RE.test(text(args?.command));
  if (toolName === "practice") return !hasWholeToken(body.replace(PRACTICE_PROGRAMS_RUN_RE, ""), id);
  if (toolName === "read_trace") {
    const rest = body
      .split("\n")
      .filter((l) => !TRACE_BASH_PREVIEW_RE.test(l))
      .join("\n");
    return !hasWholeToken(rest, id);
  }
  return false;
}

function wallScanOf(events: readonly LogEvent[]) {
  const checkList = [
    ...new Set(
      [
        ...(draftOf(events)?.checks ?? []).map(({ id }) => id),
        ...items(eventsOf(events, "checker.read").at(-1)?.event.data.rows).map((r) => text(asRecord(r)?.id)),
      ].filter((id) => CHECK_ID_RE.test(id)),
    ),
  ];
  const starter = starterIn(events);
  const releasedAt = new Map<string, number>();
  const proposed: { readonly version: string; readonly taskId: string }[] = [];
  const digests = new Set<string>();
  for (const {
    index,
    event: { kind, data },
  } of eventsOf(events, WALL_TARGET_KINDS)) {
    const version = text(data.version);
    if (kind === "task.state") {
      for (const task of releasedVersions(data)) if (!releasedAt.has(task)) releasedAt.set(task, index);
    } else if (kind === "task.proposed") {
      const taskId = text(data.taskId) || text(asRecord(data.task)?.taskId);
      if (version !== "" && taskId.length >= MIN_TASK_ID_LEN) proposed.push({ version, taskId });
    } else {
      const d = text(data.harness);
      if (d.length === FULL_DIGEST_LEN && d !== starter) digests.add(d);
    }
  }
  const releasedByTaskId = new Map<string, number>();
  for (const { version, taskId } of proposed) {
    const at = releasedAt.get(version) ?? Number.POSITIVE_INFINITY;
    const prev = releasedByTaskId.get(taskId);
    if (prev === undefined || at < prev) releasedByTaskId.set(taskId, at);
  }
  const heldTasks = [...releasedByTaskId].map(([taskId, at]) => ({ taskId, releasedAt: at }));
  const digestList = [...digests];
  const shortDigests = [...new Set(digestList.map((d) => d.slice(0, SHORT_DIGEST_LEN)))];
  const created = new Set<string | undefined>();
  let [buildCheckIds, buildHeldTasks, buildInternalKinds, examHarnessDigests, examInternalKinds] = [
    0, 0, 0, 0, 0,
  ];
  for (const { index, event } of eventsOf(events, ["build.call", "exam.call"])) {
    const body = text(event.data.text);
    if (event.kind === "build.call") {
      const [toolName, args] = [text(event.data.tool), asRecord(event.data.args)];
      if (FILE_WRITERS.has(toolName)) created.add(BUILDER_PROGRAM_FILE_RE.exec(text(args?.path))?.[1]);
      else for (const m of text(args?.command).matchAll(BASH_WRITE_PROGRAM_RE)) created.add(m[1]);
      if (
        body.includes("check-") &&
        checkList.some(
          (id) => hasWholeToken(body, id) && !isOwnProgramMention(created, toolName, args, body, id),
        )
      )
        buildCheckIds += 1;
      if (heldTasks.some(({ taskId, releasedAt: at }) => index < at && hasWholeToken(body, taskId)))
        buildHeldTasks += 1;
      if (INTERNAL_KIND_RE.test(body)) buildInternalKinds += 1;
    } else {
      if (digestList.some((d) => body.includes(d)) || shortDigests.some((s) => hasWholeToken(body, s)))
        examHarnessDigests += 1;
      if (body.includes("campaign.word")) examInternalKinds += 1;
    }
  }
  const compBySolve = new Map<string, string>();
  const networks: string[] = [];
  const byComp = new Map<string, Set<string>>();
  for (const {
    event: { kind, data },
  } of eventsOf(events, ["solve.started", SOLVE_FINISHED])) {
    if (kind === "solve.started") {
      const c = text(data.comparison);
      if (c !== "") compBySolve.set(text(data.solve), c);
    } else {
      const net = textOf(data.network, "absent");
      networks.push(net);
      const c = compBySolve.get(text(data.solve));
      if (c !== undefined) byComp.set(c, (byComp.get(c) ?? new Set()).add(net));
    }
  }
  const networkCounts = countBy(networks, (v) => v);
  const recorded = networks.length - (networkCounts.absent ?? 0);
  return {
    buildCheckIds,
    buildHeldTasks,
    buildInternalKinds,
    examHarnessDigests,
    examInternalKinds,
    wallHits: buildCheckIds + buildHeldTasks + buildInternalKinds + examHarnessDigests + examInternalKinds,
    networkCounts,
    networkMismatches: [...byComp].flatMap(([c, seen]) =>
      seen.size > 1 ? [`${c} (${[...seen].toSorted().join(" vs ")})`] : [],
    ),
    mixedNetworkPresence: recorded > 0 && recorded < networks.length,
  };
}

export function wallAuditRows(events: readonly LogEvent[]): string[] {
  const s = wallScanOf(events);
  const unobserved = Object.keys(s.networkCounts).length === 1 && s.networkCounts.absent !== undefined;
  const netState = unobserved
    ? "unobserved"
    : s.networkMismatches.length === 0 && !s.mixedNetworkPresence
      ? "clean"
      : `mismatched (${s.networkMismatches.join("; ") || "mixed present/absent"})`;
  const solveTraces = tracesIn(events).filter((e) => e.seat === "solve");
  const refusedSolves = new Set(
    solveTraces.flatMap((e) =>
      e.part === "call" &&
      (e.tool === "write" || e.tool === "edit") &&
      e.isError &&
      WRITE_REFUSAL_RE.test(e.text)
        ? [e.id]
        : [],
    ),
  ).size;
  return [
    `wall-audit: ${plural(s.wallHits, "boundary signal")} (build: check-ids ${String(s.buildCheckIds)}, held-tasks ${String(s.buildHeldTasks)}, internal-kinds ${String(s.buildInternalKinds)}; exam: harness-digests ${String(s.examHarnessDigests)}, internal-kinds ${String(s.examInternalKinds)})`,
    `network-parity: ${netState}; solve.finished.network: ${tally(s.networkCounts)}`,
    ...(refusedSolves === 0
      ? []
      : [
          `write-refusals: ${String(refusedSolves)}/${String(new Set(solveTraces.map((e) => e.id)).size)} solves hit EPERM/EACCES`,
        ]),
  ];
}

function pauseOvershoots(events: readonly LogEvent[]): string[] {
  const out: string[] = [];
  const marks = eventsOf(events, ["campaign.opened", "comparison.started"]);
  for (const hit of reachedPausesSince(events, 0).toReversed()) {
    const after = hit.event.data.after;
    if (!hit.bounded || ("immediate" in hit && hit.immediate) || !isString(after)) continue;
    if (after === PRE_SOLVES) continue;
    for (const { index, event: later } of marks) {
      if (index <= hit.reachedIndex) continue;
      if (later.kind === "campaign.opened") break;
      out.push(`${text(later.data.session) || "g-?"} after pause(${after})`);
    }
  }
  return out;
}

function cleanStopChecker(events: readonly LogEvent[]) {
  const campaignEnded = eventsOf(events, "campaign.ended").map(({ index }) => index);
  const pauseResets = eventsOf(events, ["campaign.opened", "campaign.ended", "build.finished"]).flatMap(
    ({ index, event: { kind, data } }) =>
      kind !== "build.finished" || text(data.ended) === "stopped" ? [index] : [],
  );
  const stopBounds = eventsOf(events, ["build.started", "campaign.move"]).map(({ index }) => index);
  return (i: number, d: LogEvent["data"]) => {
    if (text(d.ended) !== "stopped") return false;
    const b = stopBounds.find((at) => at > i) ?? events.length;
    const since = (pauseResets.findLast((at) => at < i) ?? -1) + 1;
    return (
      campaignEnded.some((at) => at > i && at < b) || reachedPausesSince(events, since, i - 1).length > 0
    );
  };
}

function seatLedger(events: readonly LogEvent[], traces: readonly Traced[] = tracesIn(events)) {
  const counts = new Map<
    string,
    { runs: number; turns: number; calls: number; errors: number; anomalies: number }
  >();
  const rowOf = (role: string) => {
    const held = counts.get(role) ?? { runs: 0, turns: 0, calls: 0, errors: 0, anomalies: 0 };
    counts.set(role, held);
    return held;
  };
  for (const t of traces) {
    const entry = rowOf(t.seat === "referee" ? refereeRole(t.id) : SEAT_ROLES[t.seat]);
    if (t.part === "turn") entry.turns += 1;
    else if (t.part === "call") {
      entry.calls += 1;
      if (t.isError) entry.errors += 1;
    }
  }
  const auditPasses = draftAuditPasses(events);
  const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
  const billedSum = (kind: EventKind) =>
    sum(eventsOf(events, kind).map(({ event: { data } }) => numberOf(data.billed)));
  const [auditBilled, pairBilled, batchBilled, practiceBilled, draftBilled] = [
    sum(auditPasses.map((r) => r.billed)),
    sum(JUDGED.map(billedSum)),
    billedSum(REFEREE_BATCH),
    billedSum(REFEREE_PRACTICE),
    billedSum("draft.finished"),
  ];
  const stoppedClean = cleanStopChecker(events);
  const specs: readonly [string, EventKind, EventKind, (d: LogEvent["data"], i: number) => boolean][] = [
    ["draft", "draft.started", "draft.finished", (d) => !CLEAN_DRAFT_ENDS.has(text(d.ended))],
    [
      "examiner",
      "exam.started",
      EXAM_END,
      (d) => !CLEAN_EXAM_ENDS.has(text(d.ended)) || items(d.held).length === 0,
    ],
    [
      "builder",
      "build.started",
      "build.finished",
      (d, i) => (text(d.ended) !== "finished" && !stoppedClean(i, d)) || isString(d.broken),
    ],
    [
      "solver",
      SOLVE_FINISHED,
      SOLVE_FINISHED,
      (d) => asRecord(d.ending)?.outcome === "fail" && text(asRecord(d.ending)?.kind) === "broken-harness",
    ],
    [
      REFEREE_ADJUDICATE,
      "referee.finding",
      "referee.finding",
      (d) => !isString(d.reusedFrom) && text(d.ruling) === "unclear" && items(d.probes).length === 0,
    ],
    [REFEREE_PAIR, REFEREE_PAIR, REFEREE_PAIR, (d) => !isNumber(d.judge)],
    [REFEREE_PAIR, "referee.marks", "referee.marks", (d) => !isNumber(d.share)],
    [REFEREE_BATCH, REFEREE_BATCH, REFEREE_BATCH, (d) => numberOf(d.probes) === 0],
  ];
  for (const [role, start, end, bad] of specs) {
    const e = rowOf(role);
    e.runs += eventsOf(events, start).length;
    e.anomalies += eventsOf(events, end).filter(({ index, event: { data } }) => bad(data, index)).length;
  }
  const practiceEnds = eventsOf(events, REFEREE_PRACTICE).filter(({ event: { data } }) =>
    isNumber(data.turns),
  );
  const practiceRow = rowOf(REFEREE_PRACTICE);
  practiceRow.runs = practiceEnds.length;
  practiceRow.anomalies = practiceEnds.filter(
    ({ event: { data } }) => isString(data.crash) || data.cut === true,
  ).length;
  const auditRow = rowOf(REFEREE_DRAFT);
  auditRow.errors += eventsOf(events, "referee.draft.refused").length;
  auditRow.runs = auditPasses.length;
  auditRow.turns = sum(auditPasses.map((r) => r.turns));
  auditRow.anomalies = auditPasses.filter(({ verdict }) => verdict === "skipped").length;
  const spend = new Map(spendOf(events));
  const effDraft =
    rowOf("examiner").runs === 0 && rowOf("draft").runs > 0 ? (spend.get("examiner") ?? 0) : draftBilled;
  const pairRow = rowOf(REFEREE_PAIR);
  const billedBy: readonly (readonly [string, number])[] = [
    ["draft", effDraft],
    [REFEREE_DRAFT, auditBilled],
    ["examiner", Math.max(0, (spend.get("examiner") ?? 0) - effDraft)],
    ["builder", spend.get("builder") ?? 0],
    ["solver", spend.get("solver") ?? 0],
    [
      REFEREE_ADJUDICATE,
      Math.max(0, (spend.get("referee") ?? 0) - auditBilled - pairBilled - batchBilled - practiceBilled),
    ],
    ...(pairRow.runs > 0 || pairRow.turns > 0 || pairBilled > 0
      ? ([[REFEREE_PAIR, pairBilled]] as const)
      : []),
    ...(rowOf(REFEREE_BATCH).runs > 0 ? ([[REFEREE_BATCH, batchBilled]] as const) : []),
    ...(practiceRow.runs > 0 || practiceRow.turns > 0 || practiceBilled > 0
      ? ([[REFEREE_PRACTICE, practiceBilled]] as const)
      : []),
  ];
  const rows = billedBy.map(([role, billed]) => ({ role, ...rowOf(role), billed }));
  const totalBilled = sum(rows.map((r) => r.billed));
  return {
    rows,
    totalBilled,
    nonSolverBilled: Math.max(0, totalBilled - (spend.get("solver") ?? 0)),
    overshoots: pauseOvershoots(events),
  };
}

export function seatSummaryRows(events: readonly LogEvent[]): string[] {
  const l = seatLedger(events);
  const pct = (part: number) => (l.totalBilled > 0 ? percent(part / l.totalBilled) : "0.0%");
  return [
    `seats: $${l.totalBilled.toFixed(2)} total, non-solver $${l.nonSolverBilled.toFixed(2)} (${pct(l.nonSolverBilled)}); pause overshoots: ${l.overshoots.join("; ") || "none"}`,
    ...l.rows.map(
      (r) =>
        `  ${r.role}: ${String(r.runs)} runs, ${String(r.turns)} turns, ${String(r.calls)} calls (${String(r.errors)} err), ${String(r.anomalies)} anomalies, $${r.billed.toFixed(2)} (${pct(r.billed)})`,
    ),
  ];
}

export function componentTriggers(log: Index): Trigger[] {
  const audit = draftAuditSummary(log.events);
  const defects = audit.passes.filter(({ verdict }) => verdict === "defects");
  const skipped = audit.passes.filter(({ verdict }) => verdict === "skipped");
  const stats = groundingStats(log.events);
  const scan = wallScanOf(log.events);
  const ledger = seatLedger(log.events, log.traces);
  const anomalyParts = [
    ...ledger.rows
      .filter(({ anomalies }) => anomalies > 0)
      .map(({ role, anomalies }) => `${role} ${String(anomalies)}`),
    ...(ledger.overshoots.length > 0 ? [`pause overshoot: ${ledger.overshoots.join("; ")}`] : []),
  ];
  const skewed =
    log.compared.length > 0 &&
    ledger.totalBilled >= MIN_SKEW_DOLLARS &&
    ledger.nonSolverBilled / ledger.totalBilled > NON_SOLVER_SKEW;
  return emit([
    [
      audit.passes.length > 0,
      "DRAFT AUDITED",
      `${passesText(audit.passes.length)}, $${audit.billed.toFixed(2)} billed; verdicts ${audit.verdicts}; findings ${audit.findings}`,
    ],
    [
      defects.length > 0,
      "DRAFT AUDIT DEFECTS",
      `${share(defects.length, audit.passes.length)} passes found defects (${audit.findings})${audit.unverified.length > 0 ? `; ${plural(audit.unverified.length, "unverified final pass")} before freeze` : ""}${audit.replayed.length > 0 ? `; ${plural(audit.replayed.length, "replayed final pass")} before freeze` : ""}`,
    ],
    [
      audit.refused.length > 0,
      "DRAFT AUDIT REFUSED",
      `${plural(audit.refused.length, "refusal")} (${audit.refusedRulings})`,
    ],
    [
      skipped.length > 0,
      "DRAFT AUDIT SKIPPED",
      `${share(skipped.length, audit.passes.length)} passes ended skipped`,
    ],
    [
      stats.hasDraft && (stats.checksWithTools > 0 || stats.objectiveTools > 0 || stats.readRows > 0),
      "VERIFIER TOOL PROVENANCE",
      `${String(stats.checksWithTools)}/${String(stats.totalChecks)} drafted checks declare tools, ${String(stats.objectiveTools)} objective tools; ${String(stats.draftStaged)} draft-staged, ${String(stats.hostTools)} host-tool, ${String(stats.authored)} author-decided, ${String(stats.admitted)} admitted`,
    ],
    [
      stats.faultyVerdicts > 0 || stats.nonResults.length > 0,
      "VERIFIER FAULTS",
      `${plural(stats.faultyVerdicts, "faulty verdict")}, ${plural(stats.nonResults.length, "verifier non-result")} (${tallyStrings(stats.nonResults)})`,
    ],
    [
      scan.networkMismatches.length > 0 || scan.mixedNetworkPresence,
      "NETWORK PARITY MISMATCH",
      scan.networkMismatches.length > 0
        ? `cross-arm network drift: ${scan.networkMismatches.join("; ")}`
        : `mixed solve.finished.network presence (${tally(scan.networkCounts)})`,
    ],
    [
      scan.wallHits > 0,
      "WALL BOUNDARY SIGNAL",
      `${plural(scan.wallHits, "signal")} (build check-ids ${String(scan.buildCheckIds)}, held-tasks ${String(scan.buildHeldTasks)}, internal ${String(scan.buildInternalKinds)}; exam digests ${String(scan.examHarnessDigests)}, internal ${String(scan.examInternalKinds)})`,
    ],
    [anomalyParts.length > 0, "SEAT BOUNDARY ANOMALY", anomalyParts.join("; ")],
    [
      skewed,
      "ROLE YIELD SKEW",
      `non-solver roles spent $${ledger.nonSolverBilled.toFixed(2)} of $${ledger.totalBilled.toFixed(2)} (${percent(ledger.nonSolverBilled / ledger.totalBilled)})`,
    ],
  ]);
}
