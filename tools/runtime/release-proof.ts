import { THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import { PASS_LABELS, RULINGS } from "../../src/audit/agreement.ts";
import { climbReportData, postPromotionOutcome } from "../../src/campaign/climb.ts";
import {
  CHECK_DEFECT,
  compared,
  type ComparisonSpec,
  coverageOf,
  executedTasks,
  fixedIn,
  judgeWeightsFor,
  judgingLeft,
  NO_LABELS,
  passesIn,
  rejections,
  screenedReading,
  solvesUnder,
  toLabel,
  UNSETTLED,
  wrongAsFailed,
} from "../../src/campaign/comparison.ts";
import { type AgentConfig, type Opening, openingOf } from "../../src/campaign/opening.ts";
import { capStopped } from "../../src/campaign/round.ts";
import { isQualifyingStep, unaudited } from "../../src/campaign/scheduler.ts";
import {
  AUTHOR,
  checkerDigest,
  DRAFT_TOOL,
  frozenChecker,
  HOST_TOOL,
  isKnownInstrument,
  JUDGE,
  unadmitted,
} from "../../src/kernel/acceptance.ts";
import { isSignificant, type JudgeWeights, scoresIn } from "../../src/kernel/compare.ts";
import { codeObjective, hasJudge, type Objective } from "../../src/kernel/contract.ts";
import { eventsOf, LOG_FILE, type LogEvent, read } from "../../src/kernel/log.ts";
import { type Cap, capHolds, type ComparisonReport, lastReports } from "../../src/kernel/reports.ts";
import { ranUnder } from "../../src/kernel/solves.ts";
import { taskStates } from "../../src/kernel/task.ts";
import { OBJECTIVE } from "../../src/kernel/verify.ts";
import { sha256 } from "../../src/meta/digest.ts";
import { existsSync, realpathSync } from "../../src/meta/filesystem.ts";
import { parseJsonAs } from "../../src/meta/json-runtime.ts";
import {
  asRecord,
  asString,
  isBoolean,
  isNumber,
  isString,
  type JsonObject,
} from "../../src/meta/json-shape.ts";
import { basename, dirname, join } from "../../src/meta/path.ts";
import { errorMessage } from "../../src/meta/runtime-values.ts";
import { hashJsonValue, sameJsonValue } from "../../src/meta/stable-json.ts";
import { plural } from "../../src/meta/text.ts";
import { parseReceiptTimestamp, receipts } from "../runs/receipt.ts";
import { domainOf, SEED_FILE } from "../runs/registry.ts";
import { short } from "./gate.ts";

const RECOMMENDED_FAMILIES = ["claude", "openai-codex"] as const;
const MEASURED_STARTS = [
  "draft.started",
  "exam.started",
  "build.started",
  "comparison.started",
  "solve.started",
] as const;
const DEFAULT_DEFECT_ALLOWANCE = 3;
const VALID_EFFORTS: ReadonlySet<string> = new Set(THINKING_LEVELS);
const MODEL_ID_RE =
  /^([a-z0-9][a-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._:-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:-]*)*)$/u;
const seatsOf = (o: Opening) => [o.seats.builder, o.seats.examiner, o.seats.reviewer, o.solver] as const;

interface ProofSummary {
  readonly family: string;
  readonly confirmed: number;
  readonly events: number;
  readonly key: string;
  readonly promptDomain: string;
  readonly projectDomain: string;
  readonly summary: string;
}

const canonicalDomain = (prompt: string | null, project: string | null, fallback: string): string => {
  const clean = prompt?.trim().replaceAll(/\s+/gu, " ") ?? "";
  if (clean !== "") return `prompt:${sha256(clean).slice(0, 16)}`;
  const raw = (project !== null && project.trim() !== "" ? project : fallback).trim().toLowerCase();
  return (
    raw.replace(/-(?:fresh|seeded|run|opus|codex|claude|gpt|forked|stacked|ablation|pr\d+).*$/u, "") || raw
  );
};

function releaseBarOf(tag: string) {
  const [, maj = "0", min = "0", pat = "0"] = /^v(\d+)\.(\d+)\.(\d+)$/u.exec(tag) ?? [];
  const [major, minor, patch] = [Number(maj), Number(min), Number(pat)];
  if (major >= 1 && minor === 0 && patch === 0) return { minConfirmed: 6, minDomains: 2 };
  return patch === 0 ? { minConfirmed: 2, minDomains: 1 } : { minConfirmed: 1, minDomains: 1 };
}

function seatPolicyFault(path: string, events: readonly LogEvent[], opening: Opening) {
  const fail = (why: string) => ({ reason: `${path}: ${why}` });
  const { builder, examiner, reviewer } = opening.seats;
  const { solver } = opening;
  if (builder === null || examiner === null || reviewer === null || solver === null) {
    return fail("missing seat record(s) in campaign.opened");
  }
  const seats: readonly AgentConfig[] = [builder, examiner, reviewer, solver];
  const drifted = eventsOf(events, "campaign.opened").some(({ event }) => {
    const prior = openingOf([event]);
    return (
      prior === null ||
      seatsOf(prior).some(
        (seat, i) => seat === null || seat.model !== seats[i]?.model || seat.effort !== seats[i]?.effort,
      )
    );
  });
  if (drifted) return fail("seat models or efforts drifted across campaign.opened events");
  const providers = new Set<string>();
  for (const { model, effort } of seats) {
    const provider = MODEL_ID_RE.exec(model)?.[1] ?? null;
    if (provider === null) return fail(`invalid seat model identifier "${model}"`);
    if (provider === "faux") return fail("synthetic faux provider cannot verify a live run");
    if (!VALID_EFFORTS.has(effort)) {
      return fail(`unrecognised seat effort "${effort}" (expected one of ${THINKING_LEVELS.join(", ")})`);
    }
    providers.add(provider);
  }
  const [family, extra] = [...providers];
  if (family === undefined || extra !== undefined) {
    return fail(`mixed model providers (${[...providers].join(", ")}); each proof runs one family`);
  }
  const expectedFor: Readonly<Record<string, AgentConfig>> = {
    "build.started": builder,
    "draft.started": examiner,
    "exam.started": examiner,
    "referee.draft": reviewer,
    "referee.finding": reviewer,
    "referee.pair": reviewer,
    "condition.recorded": solver,
    "solve.started": solver,
  };
  for (const { kind, data } of events) {
    if (kind === "comparison.started") {
      const judge = asRecord(data.judge);
      if (judge !== null && asString(judge.reviewer) !== reviewer.model) {
        return fail(
          `comparison judge ran ${asString(judge.reviewer) ?? "?"}, expected recorded reviewer ${reviewer.model}`,
        );
      }
      continue;
    }
    const want = expectedFor[kind];
    if (want === undefined) continue;
    if (kind === "referee.finding" && !isString(data.reader) && !isString(data.model)) continue;
    const seat = kind === "condition.recorded" ? asRecord(data.condition) : data;
    const [model, effort] = [asString(seat?.model), asString(seat?.effort)];
    if (model !== want.model || effort !== want.effort) {
      const what = kind === "condition.recorded" ? "solve condition" : kind;
      return fail(
        `executed ${what} on ${model ?? "?"}/${effort ?? "?"}, expected recorded ${want.model}/${want.effort}`,
      );
    }
  }
  return {
    family,
    model: [...new Set(seats.map((s) => s.model))].join(", "),
    efforts: seats.map((s) => s.effort).join("/"),
  };
}

type RowSpec = typeof JUDGE | readonly string[];

function declaredRows(draft: JsonObject | null): Map<string, RowSpec> {
  const specs = new Map<string, RowSpec>();
  if (draft === null) return specs;
  const tools = (raw: unknown) => (Array.isArray(raw) ? raw.filter(isString) : []);
  for (const check of Array.isArray(draft.checks) ? draft.checks : []) {
    const rec = asRecord(check);
    if (isString(rec?.id) && rec.id !== "") specs.set(rec.id, tools(rec.tools));
  }
  const rawObj = asRecord(draft.objective);
  const obj = rawObj === null ? undefined : parseJsonAs<Objective>(rawObj);
  if (codeObjective(obj) !== undefined) specs.set(OBJECTIVE.id, tools(draft.objectiveTools));
  for (const item of Array.isArray(obj?.items) ? obj.items : []) {
    if (item.kind === "judge") specs.set(item.id, JUDGE);
  }
  return specs;
}

function instrumentMatchesSpec(instrument: string, spec: RowSpec): boolean {
  if (spec === JUDGE) return instrument === JUDGE;
  if (spec.length === 0) return instrument === AUTHOR;
  const missing = new Set(spec);
  for (const part of instrument.split(", ")) {
    const prefix = [DRAFT_TOOL, HOST_TOOL].find((one) => part.startsWith(one));
    if (prefix === undefined || !missing.delete(part.slice(prefix.length))) return false;
  }
  return missing.size === 0;
}

function parseCheckerRows(raw: unknown): Map<string, string> | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const rows = new Map<string, string>();
  for (const row of raw) {
    const { id, instrument } = asRecord(row) ?? {};
    if (!isString(id) || id === "" || !isString(instrument) || !isKnownInstrument(instrument)) return null;
    rows.set(id, instrument);
  }
  return rows.size === raw.length ? rows : null;
}

function checkerRowFault(
  path: string,
  rowMap: ReadonlyMap<string, string>,
  draft: JsonObject | null,
): string | null {
  const declared = declaredRows(draft);
  if (declared.size === 0) return `${path}: drafted exam declared no checks`;
  for (const [id, spec] of declared) {
    const observed = rowMap.get(id);
    if (observed === undefined) return `${path}: checker.read omitted declared row(s): ${id}`;
    if (!instrumentMatchesSpec(observed, spec)) {
      return `${path}: checker.read recorded mismatched instrument "${observed}" for declared row ${id}`;
    }
  }
  const extraRows = [...rowMap.keys()].filter((id) => !declared.has(id));
  return extraRows.length > 0
    ? `${path}: checker.read recorded undeclared row(s): ${extraRows.join(", ")}`
    : null;
}

function checkerProofFault(path: string, events: readonly LogEvent[]): string | null {
  const frozenEntry = eventsOf(events, "contract.frozen").at(-1);
  const frozen = frozenChecker(events);
  if (frozen === null || frozenEntry === undefined) {
    return `${path}: exam checker was never frozen`;
  }
  const frozenAt = frozenEntry.index;
  const frozenEvent = frozenEntry.event.data;
  if (frozen.tools === undefined) {
    return `${path}: frozen exam checker lacks verifier tools identity`;
  }
  if ((isNumber(frozenEvent.faults) && frozenEvent.faults > 0) || isString(frozenEvent.despite)) {
    return `${path}: contract was frozen despite faults`;
  }
  const allReads = eventsOf(events, "checker.read");
  const readEntry = allReads.findLast(({ index }) => index <= frozenAt);
  const rowMap = parseCheckerRows(readEntry?.event.data.rows);
  const matchesFrozen = (data: JsonObject) =>
    data.contract === frozen.contract &&
    data.checks === frozen.checks &&
    asString(data.tools) === frozen.tools &&
    Array.isArray(data.faults) &&
    data.faults.length === 0;
  if (readEntry === undefined || rowMap === null || !matchesFrozen(readEntry.event.data)) {
    return `${path}: missing fault-free checker.read matching the frozen exam checker`;
  }
  for (const { index, event } of allReads) {
    if (index <= frozenAt) continue;
    const { data } = event;
    if (
      !matchesFrozen(data) ||
      parseCheckerRows(data.rows) === null ||
      !sameJsonValue(readEntry.event.data.rows, data.rows)
    ) {
      return `${path}: contradictory checker.read recorded after contract.frozen`;
    }
  }
  const draftedEntry = eventsOf(events, "exam.drafted").at(-1);
  const draftSession = asString(draftedEntry?.event.data.session);
  if (draftedEntry === undefined || draftSession === null || draftedEntry.index >= frozenAt) {
    return `${path}: missing drafted exam session before contract.frozen`;
  }
  if (readEntry.index < draftedEntry.index) return `${path}: checker.read preceded exam.drafted`;
  const rowFault = checkerRowFault(path, rowMap, asRecord(draftedEntry.event.data.draft));
  if (rowFault !== null) return rowFault;
  const auditFault = unaudited(events, checkerDigest(frozen), true);
  if (auditFault !== null) return `${path}: ${auditFault}`;
  const auditEntry = eventsOf(events, "referee.draft").findLast(
    ({ event: { data } }) => data.session === draftSession,
  );
  if (auditEntry === undefined || auditEntry.index >= frozenAt) {
    return `${path}: independent draft audit did not precede contract.frozen`;
  }
  const earlyExecution = eventsOf(events, [
    "comparison.started",
    "build.started",
    "solve.started",
    "exam.started",
  ]).find(({ index }) => index < frozenAt);
  if (earlyExecution !== undefined) {
    return `${path}: ${earlyExecution.event.kind} preceded contract.frozen`;
  }
  for (const {
    event: { data },
  } of eventsOf(events, "condition.recorded")) {
    const cond = asRecord(data.condition);
    if (asString(cond?.contract) !== frozen.contract) {
      return `${path}: solve condition contract differs from frozen exam contract`;
    }
    if (asString(cond?.verifierTools) !== frozen.tools) {
      return `${path}: solve condition verifierTools differs from frozen exam tools`;
    }
  }
  const preFreeze = events.slice(0, frozenAt + 1);
  const frozenAdmitted = Array.isArray(frozenEvent.admitted) ? frozenEvent.admitted : [];
  const badInstruments = [
    ...unadmitted(preFreeze, frozenAdmitted, "author"),
    ...unadmitted(preFreeze, frozenAdmitted, "judge"),
  ];
  return badInstruments.length > 0 ? `${path}: unadmitted instrument(s): ${badInstruments.join(", ")}` : null;
}

function sameList(raw: unknown, expected: readonly (string | number)[]): boolean {
  return (
    Array.isArray(raw) &&
    raw.length === expected.length &&
    raw.every((value, index) => value === expected[index])
  );
}

function settledInput(path: string, events: readonly LogEvent[], report: ComparisonReport) {
  const rawSettled = report.data.settled;
  if (rawSettled === undefined || rawSettled === null || rawSettled === UNSETTLED) {
    return { events, labels: NO_LABELS, rawLabels: NO_LABELS, passes: {} };
  }
  const rec = asRecord(rawSettled);
  if (rec === null) return { reason: `${path}: comparison ${report.session} recorded malformed settlement` };
  const labelsObj = rec.labels === undefined ? {} : asRecord(rec.labels);
  const passesObj = rec.passes === undefined ? {} : asRecord(rec.passes);
  if (labelsObj === null || passesObj === null) {
    return { reason: `${path}: comparison ${report.session} settlement labels or passes are malformed` };
  }
  const { aside, others } = toLabel(events, report.session);
  const knownRejections = new Set([...aside, ...others]);
  const validPasses = new Set(passesIn(events, report.session));
  const labelMap = new Map<string, (typeof RULINGS)[number]>();
  for (const [solve, raw] of Object.entries(labelsObj)) {
    const ruling = RULINGS.find((one) => one === raw);
    if (ruling === undefined || !knownRejections.has(solve)) {
      return {
        reason: `${path}: comparison ${report.session} settlement labelled invalid rejection ${solve}`,
      };
    }
    labelMap.set(solve, ruling);
  }
  for (const [solve, raw] of Object.entries(passesObj)) {
    if (!PASS_LABELS.some((one) => one === raw) || !validPasses.has(solve)) {
      return { reason: `${path}: comparison ${report.session} settlement labelled invalid pass ${solve}` };
    }
  }
  const versionOf = new Map(ranUnder(events).map((solve) => [solve.id, solve.under.task] as const));
  const states = taskStates(events);
  for (const [solve, ruling] of labelMap) {
    if (ruling === CHECK_DEFECT && states.get(versionOf.get(solve) ?? "") !== "disputed") {
      return { reason: `${path}: comparison ${report.session} check-defect settlement left task undisputed` };
    }
  }
  return { ...wrongAsFailed(events, labelMap, passesObj), rawLabels: labelMap, passes: passesObj };
}

function screenProofFault(
  path: string,
  report: ComparisonReport,
  boundary: readonly LogEvent[],
  fixed: ComparisonSpec,
): string | null {
  if (report.data.screened !== true) return null;
  if (fixed.screen === undefined || fixed.screen < 2 || fixed.screen >= fixed.tasks.length) {
    return `${path}: comparison ${report.session} claimed Stage 1 screening without a valid preregistered screen`;
  }
  const screenTasks = fixed.tasks.slice(0, fixed.screen);
  const screenSet = new Set(screenTasks);
  if (solvesUnder(boundary, fixed).some(({ under }) => !screenSet.has(under.task))) {
    return `${path}: comparison ${report.session} claimed Stage 1 screening despite executed Stage 2 solves`;
  }
  const stage1 = compared(
    boundary.slice(0, report.index + 1),
    { ...fixed, tasks: screenTasks },
    NO_LABELS,
  ).scored;
  if (stage1.wins + stage1.losses < 2 || stage1.differences.reduce((total, one) => total + one, 0) >= 0) {
    return `${path}: comparison ${report.session} claimed Stage 1 screening without a negative Stage 1 decision`;
  }
  return null;
}

function capFrom(raw: unknown): Cap | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  const rec = asRecord(raw);
  if (rec === null || !isNumber(rec.dollars) || !isNumber(rec.reserve)) return null;
  const cap: Cap = { dollars: rec.dollars, reserve: rec.reserve };
  return capHolds(cap) ? cap : null;
}

function stoppedProofFault(
  path: string,
  report: ComparisonReport,
  effective: ComparisonSpec,
  orig: { readonly events: readonly LogEvent[]; readonly cap: Cap | undefined },
  settled: { readonly events: readonly LogEvent[]; readonly labels: typeof NO_LABELS },
): string | null {
  const { session, data } = report;
  if (data.reading !== "not-scored" && data.reading !== "check-defects") {
    return `${path}: comparison ${session} recorded reading "${asString(data.reading) ?? "unknown"}" without scored evidence`;
  }
  if (isString(data.broken)) {
    return `${path}: comparison ${session} recorded unsupported broken stop in a fresh release proof`;
  }
  const origCov = coverageOf(orig.events, effective, NO_LABELS);
  const origJudgingLeft = judgingLeft(orig.events, effective);
  const origDefects = new Set([
    ...origCov.disputed,
    ...rejections(orig.events, effective, NO_LABELS).flatMap(({ task, ruling }) =>
      ruling === CHECK_DEFECT ? [task] : [],
    ),
    ...solvesUnder(orig.events, effective).flatMap(({ ending, under }) =>
      ending?.outcome === "non-result" && ending.kind === "check" ? [under.task] : [],
    ),
  ]);
  const allowance = effective.defects ?? DEFAULT_DEFECT_ALLOWANCE;
  const validCause =
    data.reading === "not-scored"
      ? data.capped === true &&
        capStopped(orig.events, session, orig.cap, origCov.short.length, origJudgingLeft.length)
      : origDefects.size > allowance;
  const cov = coverageOf(settled.events, effective, settled.labels);
  const states = taskStates(settled.events);
  const expectedAside = cov.aside.filter((task) => states.get(task) !== "disputed");
  if (
    !validCause ||
    (data.noise !== null && data.noise !== undefined) ||
    !sameList(data.versions, []) ||
    !sameList(data.short, cov.short) ||
    !sameList(data.aside, expectedAside)
  ) {
    return `${path}: comparison ${session} recorded an invalid stopped comparison report`;
  }
  return null;
}

function noiseProofFault(
  path: string,
  session: string,
  rawNoise: unknown,
  rebuiltNoise: ReturnType<typeof compared>["noise"],
): string | null {
  if (rebuiltNoise === null) {
    return rawNoise !== null && rawNoise !== undefined
      ? `${path}: comparison ${session} recorded A/A noise when solves are odd`
      : null;
  }
  const noise = asRecord(rawNoise);
  if (noise === null) {
    return `${path}: comparison ${session} omitted A/A noise present in mirrored reference solves`;
  }
  if (rebuiltNoise.judging === "omitted") {
    return `${path}: comparison ${session} omitted mirrored A/A judging; release proofs require complete A/A controls`;
  }
  const { judging = "none" } = noise;
  if (
    judging !== rebuiltNoise.judging ||
    !sameList(noise.differences, rebuiltNoise.differences) ||
    !sameList(scoresIn(noise), rebuiltNoise.differences)
  ) {
    return `${path}: comparison ${session} recorded A/A differences that disagree with mirrored reference solves`;
  }
  return null;
}

interface CurrentReading extends Pick<ComparisonSpec, "old" | "fresh" | "level" | "test"> {
  readonly at: number;
  readonly reported: number;
  readonly reading: string;
  readonly screened: boolean;
  readonly stillStep: boolean;
  readonly versions: readonly string[];
  readonly margins: readonly number[];
}

function preregistrationFault(
  path: string,
  report: ComparisonReport,
  start: JsonObject,
  fixed: ComparisonSpec,
  cap: Cap | undefined | null,
): string | null {
  if (
    !Array.isArray(start.tasks) ||
    !start.tasks.every((task) => isString(task) && task !== "") ||
    fixed.tasks.length === 0 ||
    new Set(fixed.tasks).size !== fixed.tasks.length ||
    !Number.isInteger(fixed.solves) ||
    fixed.solves <= 0 ||
    fixed.level <= 0 ||
    fixed.level >= 1 ||
    (start.defects !== undefined &&
      (!isNumber(start.defects) || !Number.isInteger(start.defects) || start.defects < 0)) ||
    cap === null
  ) {
    return `${path}: comparison ${report.session} preregistered invalid task versions or test terms`;
  }
  const terms = ["level", "old", "fresh", "setting", "solves"] as const;
  if (terms.some((key) => report.data[key] !== fixed[key])) {
    return `${path}: comparison ${report.session} report terms disagree with preregistered comparison.started`;
  }
  return null;
}

function expectedJudgeWeights(
  path: string,
  events: readonly LogEvent[],
): { readonly reason: string } | { readonly judge: JudgeWeights | undefined } {
  const rawObj = asRecord(asRecord(eventsOf(events, "exam.drafted").at(-1)?.event.data.draft)?.objective);
  const objective = rawObj === null ? undefined : parseJsonAs<Objective>(rawObj);
  if (hasJudge(objective) && codeObjective(objective) !== undefined) {
    return {
      reason: `${path}: exam mixes code and judge items, which is unsupported for fresh release proofs`,
    };
  }
  return { judge: judgeWeightsFor(objective) };
}

function comparisonProofFault(
  path: string,
  events: readonly LogEvent[],
): { readonly reason: string } | { readonly current: ReadonlyMap<string, CurrentReading> } {
  const judged = expectedJudgeWeights(path, events);
  if ("reason" in judged) return judged;
  const expectedJudge = judged.judge;
  const allStarts = eventsOf(events, "comparison.started");
  const allReports = eventsOf(events, "comparison.reported");
  const ladder = [...allStarts, ...allReports].find(({ event }) => event.data.ladder === true);
  if (ladder !== undefined) {
    const what = ladder.event.kind === "comparison.started" ? "start" : "report";
    return {
      reason: `${path}: comparison ${asString(ladder.event.data.session) ?? "?"} recorded legacy ladder ${what} in a fresh release proof`,
    };
  }
  const startsBySession = Map.groupBy(allStarts, ({ event }) => asString(event.data.session) ?? "");
  const firstActivity = new Map<string, number>();
  for (const { index, event } of eventsOf(events, ["solve.started", "referee.pair"])) {
    const comp = asString(event.data.comparison);
    if (comp !== null && !firstActivity.has(comp)) firstActivity.set(comp, index);
  }
  const firstReportData = new Map<string, JsonObject>();
  const lastReportIndex = new Map<string, number>();
  for (const { index, event } of allReports) {
    const session = asString(event.data.session);
    if (session === null) continue;
    const orig = firstReportData.get(session);
    if (orig === undefined) firstReportData.set(session, event.data);
    else if (
      (orig.scored === null) !== (event.data.scored === null) ||
      (orig.capped === true) !== (event.data.capped === true)
    ) {
      return { reason: `${path}: comparison ${session} altered scored or capped status across reports` };
    }
    lastReportIndex.set(session, index);
  }
  const current = new Map<string, CurrentReading>();
  for (const report of lastReports(events, "all")) {
    const starts = startsBySession.get(report.session) ?? [];
    const startEntry = starts[0];
    const atReport = events.slice(0, (lastReportIndex.get(report.session) ?? report.index) + 1);
    const fixed = fixedIn(atReport, report.session);
    if (starts.length !== 1 || startEntry === undefined || fixed === null) {
      return {
        reason: `${path}: comparison ${report.session} is missing unique preregistered comparison.started terms`,
      };
    }
    const start = startEntry.event.data;
    const earliest = firstActivity.get(report.session);
    if (startEntry.index >= report.index || (earliest !== undefined && earliest <= startEntry.index)) {
      return {
        reason: `${path}: comparison ${report.session} ran solves or judging before comparison.started`,
      };
    }
    const cap = capFrom(start.cap);
    const fault =
      preregistrationFault(path, report, start, fixed, cap) ??
      screenProofFault(path, report, atReport, fixed);
    if (fault !== null) return { reason: fault };
    if (!sameJsonValue(fixed.judge ?? null, expectedJudge ?? null)) {
      return {
        reason: `${path}: comparison ${report.session} preregistered judge terms disagree with the frozen exam`,
      };
    }
    const effective = { ...fixed, tasks: executedTasks(start, report.data) };
    const settled = settledInput(path, atReport, report);
    if (settled.reason !== undefined) return { reason: settled.reason };
    if (report.data.scored === null) {
      const stopFault = stoppedProofFault(
        path,
        report,
        effective,
        { events: events.slice(0, report.index + 1), cap: cap ?? undefined },
        settled,
      );
      if (stopFault !== null) return { reason: stopFault };
      continue;
    }
    const rebuilt = compared(settled.events, effective, settled.labels);
    const expectedReading = screenedReading(rebuilt.reading, report.data.screened === true);
    if (!sameList(report.data.versions, rebuilt.versions)) {
      return {
        reason: `${path}: comparison ${report.session} recorded task versions that disagree with eligible solves`,
      };
    }
    if (report.data.reading !== expectedReading) {
      return {
        reason: `${path}: comparison ${report.session} recorded reading "${asString(report.data.reading) ?? "unknown"}" instead of "${expectedReading}"`,
      };
    }
    const scoredRec = asRecord(report.data.scored);
    if (
      scoredRec === null ||
      !sameList(scoredRec.differences, rebuilt.scored.differences) ||
      (scoredRec.unbilled !== undefined && !sameList(scoredRec.unbilled, rebuilt.scored.differences))
    ) {
      return {
        reason: `${path}: comparison ${report.session} recorded scored differences that disagree with eligible solves`,
      };
    }
    const aaFault = noiseProofFault(path, report.session, report.data.noise, rebuilt.noise);
    if (aaFault !== null) return { reason: aaFault };
    const missingVotes = judgingLeft(settled.events, effective);
    if (missingVotes.length > 0) {
      return {
        reason: `${path}: comparison ${report.session} omitted ${plural(missingVotes.length, "required judge vote")}`,
      };
    }
    const nowFailed = wrongAsFailed(events, settled.rawLabels, settled.passes);
    const now = compared(nowFailed.events, effective, nowFailed.labels);
    current.set(report.session, {
      at: startEntry.index,
      reported: report.index,
      old: fixed.old,
      fresh: fixed.fresh,
      level: fixed.level,
      test: fixed.test,
      reading: expectedReading,
      screened: report.data.screened === true,
      stillStep: now.reading === "step",
      versions: now.versions,
      margins: now.scored.differences.map((one) => -one),
    });
  }
  return { current };
}

const attempt = <T>(fn: () => T): { readonly ok: T } | { readonly err: string } => {
  try {
    return { ok: fn() };
  } catch (error) {
    return { err: errorMessage(error) };
  }
};

export function inspectRunIntegrity(path: string, headSha: string) {
  const fail = (why: string) => ({ reason: `${path}: ${why}` });
  const rawLog = path.endsWith(LOG_FILE) ? path : join(path, LOG_FILE);
  if (!existsSync(rawLog)) return fail(`missing ${LOG_FILE}`);
  const canon = attempt(() => [realpathSync(dirname(rawLog)), realpathSync(rawLog)] as const);
  if ("err" in canon) return fail(`unreadable run directory or log (${canon.err})`);
  const [canonDir, canonLog] = canon.ok;
  if (dirname(canonLog) !== canonDir) return fail(`${LOG_FILE} resolves outside its run directory`);
  const log = join(canonDir, basename(canonLog));
  if (existsSync(join(canonDir, SEED_FILE)))
    return fail(`seeded run (${SEED_FILE} present); release proofs require fresh runs`);
  const gotLaunches = attempt(() => receipts(log));
  if ("err" in gotLaunches) return fail(`unreadable launch receipt (${gotLaunches.err})`);
  const launches = gotLaunches.ok;
  const runReceipts = launches
    .flatMap((one) => {
      const m = /^run-(\d+)$/u.exec(one.session);
      return m === null ? [] : [{ index: Number(m[1]), at: parseReceiptTimestamp(one.at) }];
    })
    .toSorted((a, b) => a.index - b.index);
  if (runReceipts.length === 0 || runReceipts.some((one, i) => one.index !== i + 1))
    return fail("launch-run receipts must form a complete sequence starting at run-1");
  if (launches.some((one) => !isBoolean(one.dirty) || one.dirty))
    return fail("launch receipt recorded uncommitted changes or omitted dirty: false");
  if (launches.some((one) => !isString(one.commit) || !/^[0-9a-f]{40}$/u.test(one.commit)))
    return fail("launch receipt missing valid 40-char commit SHA");
  if (launches.some((one) => parseReceiptTimestamp(one.at) === null))
    return fail("launch receipt missing valid ISO UTC timestamp");
  if (!launches.every((one) => one.commit === headSha))
    return fail(
      `ran at ${[...new Set(launches.map((one) => short(one.commit)))].join(", ")}, not stack top ${short(headSha)}`,
    );
  const gotEvents = attempt(() => read(log));
  if ("err" in gotEvents) return fail(`unreadable log (${gotEvents.err})`);
  const events = gotEvents.ok;
  const firstMeasured = eventsOf(events, MEASURED_STARTS)[0];
  const firstAt = firstMeasured === undefined ? null : parseReceiptTimestamp(firstMeasured.event.at);
  if (firstMeasured !== undefined && (firstAt === null || (runReceipts[0]?.at ?? Infinity) > firstAt))
    return fail(`launch-run-1.json post-dates or cannot verify the first measured event in ${LOG_FILE}`);
  const opening = openingOf(events);
  if (!opening?.solver) return fail("missing campaign.opened solver record");
  const seated = seatPolicyFault(path, events, opening);
  if ("reason" in seated) return seated;
  const checkerFault = checkerProofFault(path, events);
  if (checkerFault !== null) return { reason: checkerFault };
  const comparedProof = comparisonProofFault(path, events);
  if ("reason" in comparedProof) return comparedProof;
  const reverts = eventsOf(events, "harness.reverted").length;
  if (reverts > 0) return fail(`recorded ${plural(reverts, "revert")}`);
  const { controls, reads } = climbReportData(events);
  if (!controls.some((one) => one.able)) return fail("no powered A/A control recorded");
  const aaSteps = controls.filter((one) => one.step).length;
  if (aaSteps > 0) return fail(`recorded ${plural(aaSteps, "A/A false step")}`);
  return { log, events, opening, ...seated, current: comparedProof.current, controls, reads };
}

function inspectProof(path: string, headSha: string) {
  const checked = inspectRunIntegrity(path, headSha);
  if ("reason" in checked) return checked;
  const { log, events, opening, family, model, efforts, current, reads } = checked;
  const validPromotions = new Set<number>();
  const promotions = eventsOf(events, "harness.promoted");
  for (const [i, { index, event }] of promotions.entries()) {
    const { harness, from, rests, despite } = event.data;
    if (!isString(harness) || !isString(from) || despite !== undefined || !Array.isArray(rests)) continue;
    const scope = { after: promotions[i - 1]?.index ?? -1, before: index, fresh: harness, old: from };
    const supported = rests.some((entry) => {
      const comp = current.get(asString(asRecord(entry)?.comparison) ?? "");
      return comp?.stillStep === true && comp.reported < index && isQualifyingStep(comp, scope);
    });
    if (supported) validPromotions.add(index);
  }
  const confirmed = reads.filter((one) => {
    const cur = current.get(one.session);
    if (!one.confirmed || one.after !== "gain" || !validPromotions.has(one.promotedAt) || cur === undefined) {
      return false;
    }
    if (cur.versions.length === 0 || !isSignificant(cur.margins, cur.level, cur.test)) return false;
    const postPromo = new Set(one.rows.filter((r) => r.cohort === "post-promotion").map((r) => r.task));
    const curAfter = cur.margins.filter((_, idx) => postPromo.has(cur.versions[idx] ?? ""));
    return postPromotionOutcome(curAfter, cur.level, cur.test) === "gain";
  }).length;
  const firstOpen = eventsOf(events, "campaign.opened")[0]?.event;
  const fallback = basename(dirname(log));
  return {
    proof: {
      family,
      confirmed,
      events: events.length,
      key: firstOpen === undefined ? log : hashJsonValue({ at: firstOpen.at, data: firstOpen.data }),
      promptDomain: canonicalDomain(opening.prompt, opening.project, fallback),
      projectDomain: domainOf(opening.project ?? fallback),
      summary: `${family} (${model} ${efforts}): ${plural(confirmed, "confirmed promotion")} at ${short(headSha)}`,
    },
  };
}

export function checkReleaseProofs(input: {
  readonly tag: string;
  readonly headSha: string;
  readonly proofs: readonly string[];
}) {
  const bar = releaseBarOf(input.tag);
  const notes: string[] = [];
  const byKey = new Map<string, ProofSummary>();
  for (const path of input.proofs) {
    try {
      const checked = inspectProof(path, input.headSha);
      if ("reason" in checked) notes.push(checked.reason);
      else {
        const prev = byKey.get(checked.proof.key);
        if (
          prev === undefined ||
          checked.proof.events > prev.events ||
          (checked.proof.events === prev.events && checked.proof.confirmed < prev.confirmed)
        )
          byKey.set(checked.proof.key, checked.proof);
      }
    } catch (error) {
      notes.push(`${path}: malformed proof data (${errorMessage(error)})`);
    }
  }
  const valid = [...byKey.values()];
  for (const family of RECOMMENDED_FAMILIES) {
    const own = valid.filter((one) => one.family === family);
    const total = own.reduce((sum, one) => sum + one.confirmed, 0);
    if (total < bar.minConfirmed) {
      notes.push(
        own.length === 0
          ? `missing fresh ${family} proof at ${short(input.headSha)} (recommended >= ${plural(bar.minConfirmed, "confirmed promotion")})`
          : `${family} proof reached ${String(total)}/${String(bar.minConfirmed)} confirmed promotions at ${short(input.headSha)}`,
      );
      continue;
    }
    const positive = own.filter((one) => one.confirmed > 0);
    const domains = Math.min(
      new Set(positive.map((one) => one.promptDomain)).size,
      new Set(positive.map((one) => one.projectDomain)).size,
    );
    if (domains < bar.minDomains)
      notes.push(
        `${family} proofs cover ${plural(domains, "domain")}; ${input.tag} recommends >= ${String(bar.minDomains)}`,
      );
  }
  const verified = valid.map((one) => one.summary);
  const met = notes.length === 0;
  const lines = met
    ? [
        `release proof advisory for ${input.tag}: recommended bar met (${RECOMMENDED_FAMILIES.join(" + ")}, >= ${String(bar.minConfirmed)} confirmed/family):`,
        ...verified.map((s) => `  ${s}`),
        ...(bar.minConfirmed >= 2
          ? [
              "  operator check (AGENTS.md §11): verify a reported factor moved past inter-run spread before tagging a minor/major release",
            ]
          : []),
      ]
    : [
        `release proof advisory for ${input.tag}: recommended bar not met (advisory only):`,
        ...verified.map((s) => `  verified: ${s}`),
        ...notes.map((n) => `  note: ${n}`),
      ];
  return { met, lines, verified, notes };
}
