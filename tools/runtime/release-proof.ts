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
import {
  isScreenLosing,
  isSignificant,
  type ObjectiveRule,
  objectiveRuleIn,
  scoresIn,
} from "../../src/kernel/compare.ts";
import { codeObjective, type Objective } from "../../src/kernel/contract.ts";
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

type ProofSummary = ReturnType<typeof summarizeProof>;

const canonicalDomain = (prompt: string | null, project: string | null, fallback: string): string => {
  const clean = prompt?.trim().replaceAll(/\s+/gu, " ") ?? "";
  if (clean !== "") return `prompt:${sha256(clean).slice(0, 16)}`;
  const raw = (project !== null && project.trim() !== "" ? project : fallback).trim().toLowerCase();
  return (
    raw.replace(/-(?:fresh|seeded|run|opus|codex|claude|gpt|forked|stacked|ablation|pr\d+).*$/u, "") || raw
  );
};

function releaseBarOf(tag: string) {
  const [, maj = "0", , pat = "0"] = /^v(\d+)\.(\d+)\.(\d+)$/u.exec(tag) ?? [];
  return Number(maj) >= 1
    ? { blocking: true, minConfirmed: 2, minDomains: 2 }
    : { blocking: false, minConfirmed: Number(pat) === 0 ? 2 : 1, minDomains: 1 };
}

type ReleaseBar = ReturnType<typeof releaseBarOf>;

function seatPolicyFault(path: string, events: readonly LogEvent[], opening: Opening) {
  const fail = (why: string) => ({ reason: `${path}: ${why}` });
  const { builder, examiner, reviewer } = opening.seats;
  const { solver } = opening;
  if (!builder || !examiner || !reviewer || !solver) return fail("missing seat record(s) in campaign.opened");
  const seats: readonly AgentConfig[] = [builder, examiner, reviewer, solver];
  const drifted = eventsOf(events, "campaign.opened").some(({ event }) => {
    const prior = openingOf([event]);
    return (
      prior === null ||
      seatsOf(prior).some(
        (s, i) => s === null || s.model !== seats[i]?.model || s.effort !== seats[i]?.effort,
      )
    );
  });
  if (drifted) return fail("seat models or efforts drifted across campaign.opened events");
  const providers = new Set<string>();
  for (const { model, effort } of seats) {
    const provider = MODEL_ID_RE.exec(model)?.[1] ?? null;
    if (provider === null) return fail(`invalid seat model identifier "${model}"`);
    if (provider === "faux") return fail("synthetic faux provider cannot verify a live run");
    if (!VALID_EFFORTS.has(effort))
      return fail(`unrecognised seat effort "${effort}" (expected one of ${THINKING_LEVELS.join(", ")})`);
    providers.add(provider);
  }
  const [family, extra] = [...providers];
  if (family === undefined || extra !== undefined)
    return fail(`mixed model providers (${[...providers].join(", ")}); each proof runs one family`);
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
      if (judge !== null && asString(judge.reviewer) !== reviewer.model)
        return fail(
          `comparison judge ran ${asString(judge.reviewer) ?? "?"}, expected recorded reviewer ${reviewer.model}`,
        );
      continue;
    }
    const want = expectedFor[kind];
    if (want === undefined || (kind === "referee.finding" && !isString(data.reader) && !isString(data.model)))
      continue;
    const seat = kind === "condition.recorded" ? asRecord(data.condition) : data;
    const [model, effort] = [asString(seat?.model), asString(seat?.effort)];
    if (model !== want.model || effort !== want.effort)
      return fail(
        `executed ${kind === "condition.recorded" ? "solve condition" : kind} on ${model ?? "?"}/${effort ?? "?"}, expected recorded ${want.model}/${want.effort}`,
      );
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
    if (!instrumentMatchesSpec(observed, spec))
      return `${path}: checker.read recorded mismatched instrument "${observed}" for declared row ${id}`;
  }
  const extraRows = [...rowMap.keys()].filter((id) => !declared.has(id));
  return extraRows.length > 0
    ? `${path}: checker.read recorded undeclared row(s): ${extraRows.join(", ")}`
    : null;
}

function checkerProofFault(path: string, events: readonly LogEvent[]): string | null {
  const fail = (why: string) => `${path}: ${why}`;
  const frozenEntry = eventsOf(events, "contract.frozen").at(-1);
  const frozen = frozenChecker(events);
  if (frozen === null || frozenEntry === undefined) return fail("exam checker was never frozen");
  const frozenAt = frozenEntry.index;
  const frozenEvent = frozenEntry.event.data;
  if (frozen.tools === undefined) return fail("frozen exam checker lacks verifier tools identity");
  if ((isNumber(frozenEvent.faults) && frozenEvent.faults > 0) || isString(frozenEvent.despite))
    return fail("contract was frozen despite faults");
  const allReads = eventsOf(events, "checker.read");
  const readEntry = allReads.findLast(({ index }) => index <= frozenAt);
  const rowMap = parseCheckerRows(readEntry?.event.data.rows);
  const matchesFrozen = (data: JsonObject) =>
    data.contract === frozen.contract &&
    data.checks === frozen.checks &&
    asString(data.tools) === frozen.tools &&
    Array.isArray(data.faults) &&
    data.faults.length === 0;
  if (readEntry === undefined || rowMap === null || !matchesFrozen(readEntry.event.data))
    return fail("missing fault-free checker.read matching the frozen exam checker");
  if (
    allReads.some(
      ({ index, event: { data } }) =>
        index > frozenAt &&
        (!matchesFrozen(data) ||
          parseCheckerRows(data.rows) === null ||
          !sameJsonValue(readEntry.event.data.rows, data.rows)),
    )
  )
    return fail("contradictory checker.read recorded after contract.frozen");
  const draftedEntry = eventsOf(events, "exam.drafted").at(-1);
  const draftSession = asString(draftedEntry?.event.data.session);
  if (draftedEntry === undefined || draftSession === null || draftedEntry.index >= frozenAt)
    return fail("missing drafted exam session before contract.frozen");
  if (readEntry.index < draftedEntry.index) return fail("checker.read preceded exam.drafted");
  const rowFault = checkerRowFault(path, rowMap, asRecord(draftedEntry.event.data.draft));
  if (rowFault !== null) return rowFault;
  const auditFault = unaudited(events, checkerDigest(frozen), true);
  if (auditFault !== null) return fail(auditFault);
  const auditEntry = eventsOf(events, "referee.draft").findLast(
    ({ event }) => event.data.session === draftSession,
  );
  if (auditEntry === undefined || auditEntry.index >= frozenAt)
    return fail("independent draft audit did not precede contract.frozen");
  const draftSessions = new Set(
    eventsOf(events, ["draft.started", "exam.drafted"])
      .filter(({ index }) => index < frozenAt)
      .map(({ event }) => asString(event.data.session))
      .filter(isString),
  );
  const calibrationConditions = new Set<string>();
  for (const { index, event } of eventsOf(events, "condition.recorded")) {
    const [cond, condId] = [asRecord(event.data.condition), asString(event.data.id)];
    if (index < frozenAt && asString(cond?.side) === "calibrate") {
      if (condId !== null) calibrationConditions.add(condId);
      continue;
    }
    if (asString(cond?.contract) !== frozen.contract)
      return fail("solve condition contract differs from frozen exam contract");
    if (asString(cond?.verifierTools) !== frozen.tools)
      return fail("solve condition verifierTools differs from frozen exam tools");
  }
  const early = eventsOf(events, [
    "comparison.started",
    "build.started",
    "solve.started",
    "exam.started",
  ]).find(({ index, event }) => {
    if (index >= frozenAt) return false;
    if (event.kind !== "solve.started") return true;
    const [comp, condId] = [asString(event.data.comparison), asString(event.data.condition)];
    return comp === null || !draftSessions.has(comp) || condId === null || !calibrationConditions.has(condId);
  });
  if (early !== undefined) return fail(`${early.event.kind} preceded contract.frozen`);
  const preFreeze = events.slice(0, frozenAt + 1);
  const admitted = Array.isArray(frozenEvent.admitted) ? frozenEvent.admitted : [];
  const bad = [...unadmitted(preFreeze, admitted, "author"), ...unadmitted(preFreeze, admitted, "judge")];
  return bad.length > 0 ? fail(`unadmitted instrument(s): ${bad.join(", ")}`) : null;
}

const sameList = (raw: unknown, expected: readonly (string | number)[]): boolean =>
  Array.isArray(raw) && raw.length === expected.length && raw.every((value, i) => value === expected[i]);

function settledInput(path: string, events: readonly LogEvent[], report: ComparisonReport) {
  const fail = (why: string) => ({ reason: `${path}: comparison ${report.session} ${why}` });
  const rawSettled = report.data.settled;
  if (rawSettled === undefined || rawSettled === null || rawSettled === UNSETTLED)
    return { events, labels: NO_LABELS, rawLabels: NO_LABELS, passes: {} };
  const rec = asRecord(rawSettled);
  if (rec === null) return fail("recorded malformed settlement");
  const [labelsObj, passesObj] = [
    rec.labels === undefined ? {} : asRecord(rec.labels),
    rec.passes === undefined ? {} : asRecord(rec.passes),
  ];
  if (labelsObj === null || passesObj === null) return fail("settlement labels or passes are malformed");
  const { aside, others } = toLabel(events, report.session);
  const [knownRejections, validPasses] = [
    new Set([...aside, ...others]),
    new Set(passesIn(events, report.session)),
  ];
  const labelMap = new Map<string, (typeof RULINGS)[number]>();
  for (const [solve, raw] of Object.entries(labelsObj)) {
    const ruling = RULINGS.find((one) => one === raw);
    if (ruling === undefined || !knownRejections.has(solve))
      return fail(`settlement labelled invalid rejection ${solve}`);
    labelMap.set(solve, ruling);
  }
  for (const [solve, raw] of Object.entries(passesObj)) {
    if (!PASS_LABELS.some((one) => one === raw) || !validPasses.has(solve))
      return fail(`settlement labelled invalid pass ${solve}`);
  }
  const [versionOf, states] = [
    new Map(ranUnder(events).map((s) => [s.id, s.under.task] as const)),
    taskStates(events),
  ];
  for (const [solve, ruling] of labelMap) {
    if (ruling === CHECK_DEFECT && states.get(versionOf.get(solve) ?? "") !== "disputed")
      return fail("check-defect settlement left task undisputed");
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
  const fail = (why: string) => `${path}: comparison ${report.session} claimed Stage 1 screening ${why}`;
  if (fixed.screen === undefined || fixed.screen < 2 || fixed.screen >= fixed.tasks.length)
    return fail("without a valid preregistered screen");
  const screenTasks = fixed.tasks.slice(0, fixed.screen);
  const screenSet = new Set(screenTasks);
  if (solvesUnder(boundary, fixed).some(({ under }) => !screenSet.has(under.task)))
    return fail("despite executed Stage 2 solves");
  const stage1 = compared(boundary.slice(0, report.index + 1), { ...fixed, tasks: screenTasks }, NO_LABELS);
  return isScreenLosing(stage1.scored.differences, fixed.test)
    ? null
    : fail("without a negative Stage 1 decision");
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
  ctx: {
    readonly origEvents: readonly LogEvent[];
    readonly cap: Cap | undefined;
    readonly settled: { readonly events: readonly LogEvent[]; readonly labels: typeof NO_LABELS };
  },
): string | null {
  const { session, data } = report;
  const { origEvents, cap, settled } = ctx;
  if (data.reading !== "not-scored" && data.reading !== "check-defects")
    return `${path}: comparison ${session} recorded reading "${asString(data.reading) ?? "unknown"}" without scored evidence`;
  if (isString(data.broken))
    return `${path}: comparison ${session} recorded unsupported broken stop in a fresh release proof`;
  const origCov = coverageOf(origEvents, effective, NO_LABELS);
  const origDefects = new Set([
    ...origCov.disputed,
    ...rejections(origEvents, effective, NO_LABELS).flatMap(({ task, ruling }) =>
      ruling === CHECK_DEFECT ? [task] : [],
    ),
    ...solvesUnder(origEvents, effective).flatMap(({ ending, under }) =>
      ending?.outcome === "non-result" && ending.kind === "check" ? [under.task] : [],
    ),
  ]);
  const validCause =
    data.reading === "not-scored"
      ? data.capped === true &&
        capStopped(origEvents, session, cap, origCov.short.length, judgingLeft(origEvents, effective).length)
      : origDefects.size > (effective.defects ?? DEFAULT_DEFECT_ALLOWANCE);
  const cov = coverageOf(settled.events, effective, settled.labels);
  const states = taskStates(settled.events);
  const expectedAside = cov.aside.filter((task) => states.get(task) !== "disputed");
  return !validCause ||
    (data.noise !== null && data.noise !== undefined) ||
    !sameList(data.versions, []) ||
    !sameList(data.short, cov.short) ||
    !sameList(data.aside, expectedAside)
    ? `${path}: comparison ${session} recorded an invalid stopped comparison report`
    : null;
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
  if (noise === null)
    return `${path}: comparison ${session} omitted A/A noise present in mirrored reference solves`;
  if (rebuiltNoise.judging === "omitted")
    return `${path}: comparison ${session} omitted mirrored A/A judging; release proofs require complete A/A controls`;
  return (noise.judging ?? "none") !== rebuiltNoise.judging ||
    !sameList(noise.differences, rebuiltNoise.differences) ||
    !sameList(scoresIn(noise), rebuiltNoise.differences)
    ? `${path}: comparison ${session} recorded A/A differences that disagree with mirrored reference solves`
    : null;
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
  ctx: { readonly fixed: ComparisonSpec; readonly cap: Cap | undefined | null },
): string | null {
  const { fixed, cap } = ctx;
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
  )
    return `${path}: comparison ${report.session} preregistered invalid task versions or test terms`;
  const terms = ["level", "old", "fresh", "setting", "solves"] as const;
  return terms.some((key) => report.data[key] !== fixed[key]) ||
    ((fixed.objective !== undefined || report.data.objective !== undefined) &&
      !sameJsonValue(objectiveRuleIn(report.data) ?? null, fixed.objective ?? null))
    ? `${path}: comparison ${report.session} report terms disagree with preregistered comparison.started`
    : null;
}

function expectedMeasurement(events: readonly LogEvent[]) {
  const rawObj = asRecord(asRecord(eventsOf(events, "exam.drafted").at(-1)?.event.data.draft)?.objective);
  const parsed = rawObj === null ? undefined : parseJsonAs<Objective>(rawObj);
  const code = codeObjective(parsed);
  const objective: ObjectiveRule | undefined =
    code === undefined
      ? undefined
      : { direction: code.direction, ...(code.scale === "unit" ? { scale: "unit" } : {}) };
  return { objective, judge: judgeWeightsFor(parsed) };
}

function comparisonProofFault(
  path: string,
  events: readonly LogEvent[],
): { readonly reason: string } | { readonly current: ReadonlyMap<string, CurrentReading> } {
  const fail = (session: string, why: string) => ({ reason: `${path}: comparison ${session} ${why}` });
  const expected = expectedMeasurement(events);
  const [allStarts, allReports] = [
    eventsOf(events, "comparison.started"),
    eventsOf(events, "comparison.reported"),
  ];
  const ladder = [...allStarts, ...allReports].find(({ event }) => event.data.ladder === true);
  if (ladder !== undefined)
    return fail(
      asString(ladder.event.data.session) ?? "?",
      `recorded legacy ladder ${ladder.event.kind === "comparison.started" ? "start" : "report"} in a fresh release proof`,
    );
  const startsBySession = Map.groupBy(allStarts, ({ event }) => asString(event.data.session) ?? "");
  const firstActivity = new Map<string, number>();
  for (const { index, event } of eventsOf(events, ["solve.started", "referee.pair"])) {
    const comp = asString(event.data.comparison);
    if (comp !== null && !firstActivity.has(comp)) firstActivity.set(comp, index);
  }
  const [firstReportData, lastReportIndex] = [new Map<string, JsonObject>(), new Map<string, number>()];
  for (const { index, event } of allReports) {
    const session = asString(event.data.session);
    if (session === null) continue;
    const orig = firstReportData.get(session);
    if (orig === undefined) firstReportData.set(session, event.data);
    else if (
      (orig.scored === null) !== (event.data.scored === null) ||
      (orig.capped === true) !== (event.data.capped === true)
    )
      return fail(session, "altered scored or capped status across reports");
    lastReportIndex.set(session, index);
  }
  const current = new Map<string, CurrentReading>();
  for (const report of lastReports(events, "all")) {
    const starts = startsBySession.get(report.session) ?? [];
    const startEntry = starts[0];
    const atReport = events.slice(0, (lastReportIndex.get(report.session) ?? report.index) + 1);
    const fixed = fixedIn(atReport, report.session);
    if (starts.length !== 1 || startEntry === undefined || fixed === null)
      return fail(report.session, "is missing unique preregistered comparison.started terms");
    const [start, earliest] = [startEntry.event.data, firstActivity.get(report.session)];
    if (startEntry.index >= report.index || (earliest !== undefined && earliest <= startEntry.index))
      return fail(report.session, "ran solves or judging before comparison.started");
    const cap = capFrom(start.cap);
    const fault =
      preregistrationFault(path, report, start, { fixed, cap }) ??
      screenProofFault(path, report, atReport, fixed);
    if (fault !== null) return { reason: fault };
    if (!sameJsonValue(fixed.judge ?? null, expected.judge ?? null))
      return fail(report.session, "preregistered judge terms disagree with the frozen exam");
    if (!sameJsonValue(fixed.objective ?? null, expected.objective ?? null))
      return fail(report.session, "preregistered objective terms disagree with the frozen exam");
    const effective = { ...fixed, tasks: executedTasks(start, report.data) };
    const settled = settledInput(path, atReport, report);
    if ("reason" in settled) return settled;
    if (report.data.scored === null) {
      const stopFault = stoppedProofFault(path, report, effective, {
        origEvents: events.slice(0, report.index + 1),
        cap: cap ?? undefined,
        settled,
      });
      if (stopFault !== null) return { reason: stopFault };
      continue;
    }
    const scored = verifyScoredReport(path, events, report, {
      startAt: startEntry.index,
      fixed,
      effective,
      settled,
    });
    if ("reason" in scored) return scored;
    current.set(report.session, scored.reading);
  }
  return { current };
}

function verifyScoredReport(
  path: string,
  events: readonly LogEvent[],
  report: ComparisonReport,
  {
    startAt,
    fixed,
    effective,
    settled,
  }: {
    readonly startAt: number;
    readonly fixed: ComparisonSpec;
    readonly effective: ComparisonSpec;
    readonly settled: Exclude<ReturnType<typeof settledInput>, { readonly reason: string }>;
  },
): { readonly reason: string } | { readonly reading: CurrentReading } {
  const fail = (why: string) => ({ reason: `${path}: comparison ${report.session} ${why}` });
  const rebuilt = compared(settled.events, effective, settled.labels);
  const expectedReading = screenedReading(rebuilt.reading, report.data.screened === true);
  if (!sameList(report.data.versions, rebuilt.versions))
    return fail("recorded task versions that disagree with eligible solves");
  if (report.data.reading !== expectedReading)
    return fail(
      `recorded reading "${asString(report.data.reading) ?? "unknown"}" instead of "${expectedReading}"`,
    );
  const scoredRec = asRecord(report.data.scored);
  if (
    scoredRec === null ||
    !sameList(scoredRec.differences, rebuilt.scored.differences) ||
    (scoredRec.unbilled !== undefined && !sameList(scoredRec.unbilled, rebuilt.scored.differences))
  )
    return fail("recorded scored differences that disagree with eligible solves");
  const aaFault = noiseProofFault(path, report.session, report.data.noise, rebuilt.noise);
  if (aaFault !== null) return { reason: aaFault };
  const missingVotes = judgingLeft(settled.events, effective, settled.labels);
  if (missingVotes.length > 0) return fail(`omitted ${plural(missingVotes.length, "required judge vote")}`);
  const nowFailed = wrongAsFailed(events, settled.rawLabels, settled.passes);
  const now = compared(nowFailed.events, effective, nowFailed.labels);
  const { old, fresh, level, test } = fixed;
  return {
    reading: {
      at: startAt,
      reported: report.index,
      old,
      fresh,
      level,
      test,
      reading: expectedReading,
      screened: report.data.screened === true,
      stillStep: now.reading === "step",
      versions: now.versions,
      margins: now.scored.differences.map((one) => -one),
    },
  };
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
    .flatMap((o) => {
      const m = /^run-(\d+)$/u.exec(o.session);
      return m === null ? [] : [{ index: Number(m[1]), at: parseReceiptTimestamp(o.at) }];
    })
    .toSorted((a, b) => a.index - b.index);
  if (runReceipts.length === 0 || runReceipts.some((o, i) => o.index !== i + 1))
    return fail("launch-run receipts must form a complete sequence starting at run-1");
  const badLaunch = launches.some((o) => !isBoolean(o.dirty) || o.dirty)
    ? "launch receipt recorded uncommitted changes or omitted dirty: false"
    : launches.some((o) => !isString(o.commit) || !/^[0-9a-f]{40}$/u.test(o.commit))
      ? "launch receipt missing valid 40-char commit SHA"
      : launches.some((o) => parseReceiptTimestamp(o.at) === null)
        ? "launch receipt missing valid ISO UTC timestamp"
        : !launches.every((o) => o.commit === headSha)
          ? `ran at ${[...new Set(launches.map((o) => short(o.commit)))].join(", ")}, not stack top ${short(headSha)}`
          : null;
  if (badLaunch !== null) return fail(badLaunch);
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
  if (!controls.some((o) => o.able)) return fail("no powered A/A control recorded");
  const aaSteps = controls.filter((o) => o.step).length;
  return aaSteps > 0
    ? fail(`recorded ${plural(aaSteps, "A/A false step")}`)
    : { log, events, opening, ...seated, current: comparedProof.current, controls, reads };
}

function summarizeProof(
  checked: Exclude<ReturnType<typeof inspectRunIntegrity>, { readonly reason: string }>,
  headSha: string,
) {
  const { log, events, opening, family, model, efforts, current, reads } = checked;
  const promotions = eventsOf(events, "harness.promoted");
  const validPromotions = new Set(
    promotions.flatMap(({ index, event }, i) => {
      const { harness, from, rests, despite } = event.data;
      if (!isString(harness) || !isString(from) || despite !== undefined || !Array.isArray(rests)) return [];
      const scope = { after: promotions[i - 1]?.index ?? -1, before: index, fresh: harness, old: from };
      const ok = rests.some((entry) => {
        const comp = current.get(asString(asRecord(entry)?.comparison) ?? "");
        return comp?.stillStep === true && comp.reported < index && isQualifyingStep(comp, scope);
      });
      return ok ? [index] : [];
    }),
  );
  const confirmed = reads.filter((one) => {
    const cur = current.get(one.session);
    if (!one.confirmed || one.after !== "gain" || !validPromotions.has(one.promotedAt) || cur === undefined)
      return false;
    if (cur.versions.length === 0 || !isSignificant(cur.margins, cur.level, cur.test)) return false;
    const postPromo = new Set(one.rows.filter((r) => r.cohort === "post-promotion").map((r) => r.task));
    const curAfter = cur.margins.filter((_, idx) => postPromo.has(cur.versions[idx] ?? ""));
    return postPromotionOutcome(curAfter, cur.level, cur.test) === "gain";
  }).length;
  const [firstOpen, fallback] = [eventsOf(events, "campaign.opened")[0]?.event, basename(dirname(log))];
  return {
    family,
    confirmed,
    events: events.length,
    key: firstOpen === undefined ? log : hashJsonValue({ at: firstOpen.at, data: firstOpen.data }),
    promptDomain: canonicalDomain(opening.prompt, opening.project, fallback),
    projectDomain: domainOf(opening.project ?? fallback),
    summary: `${family} (${model} ${efforts}): ${plural(confirmed, "confirmed promotion")} at ${short(headSha)}`,
  };
}

function inspectProof(path: string, headSha: string) {
  const checked = inspectRunIntegrity(path, headSha);
  return "reason" in checked ? checked : { proof: summarizeProof(checked, headSha) };
}

const domainCount = (groups: readonly (readonly ProofSummary[])[], pick: (o: ProofSummary) => string) => {
  const [first = new Set<string>(), ...rest] = groups.map((g) => new Set(g.map(pick)));
  return [...first].filter((d) => rest.every((other) => other.has(d))).length;
};

function proofNotesFor(
  valid: readonly ProofSummary[],
  bar: ReleaseBar,
  { tag, headSha }: { readonly tag: string; readonly headSha: string },
): string[] {
  const notes: string[] = [];
  const [head, min] = [short(headSha), String(bar.minConfirmed)];
  const byFamily = RECOMMENDED_FAMILIES.map((f) => [f, valid.filter((o) => o.family === f)] as const);
  for (const [family, own] of byFamily) {
    if (own.length === 0) {
      const need = `${bar.blocking ? "requires" : "recommended"} >= ${plural(bar.minConfirmed, "confirmed promotion")}${bar.blocking ? ` in a single campaign across >= ${String(bar.minDomains)} domains` : ""}`;
      notes.push(`missing fresh ${family} proof at ${head} (${need})`);
    } else if (!bar.blocking) {
      const total = own.reduce((sum, o) => sum + o.confirmed, 0);
      if (total < bar.minConfirmed)
        notes.push(`${family} proof reached ${String(total)}/${min} confirmed promotions at ${head}`);
    } else {
      const qual = own.filter((o) => o.confirmed >= bar.minConfirmed);
      const domains = Math.min(
        domainCount([qual], (o) => o.promptDomain),
        domainCount([qual], (o) => o.projectDomain),
      );
      if (qual.length === 0)
        notes.push(
          `${family} proof reached at most ${String(Math.max(0, ...own.map((o) => o.confirmed)))}/${min} confirmed promotions in a single campaign at ${head}`,
        );
      else if (domains < bar.minDomains)
        notes.push(
          `${family} proofs cover ${plural(domains, "domain")} with >= ${min} confirmed promotions in a single campaign; ${tag} requires >= ${String(bar.minDomains)}`,
        );
    }
  }
  if (bar.blocking && notes.length === 0) {
    const qualGroups = byFamily.map(([, own]) => own.filter((o) => o.confirmed >= bar.minConfirmed));
    const shared = Math.min(
      domainCount(qualGroups, (o) => o.promptDomain),
      domainCount(qualGroups, (o) => o.projectDomain),
    );
    if (shared < bar.minDomains)
      notes.push(
        `proofs share ${plural(shared, "domain")} across ${RECOMMENDED_FAMILIES.join(" + ")} with >= ${min} confirmed promotions in a single campaign; ${tag} requires >= ${String(bar.minDomains)} common domains`,
      );
  }
  return notes;
}

export function checkReleaseProofs(input: {
  readonly tag: string;
  readonly headSha: string;
  readonly proofs: readonly string[];
  readonly waiveProof?: string | null;
}) {
  const notes: string[] = [];
  const [bar, byKey] = [releaseBarOf(input.tag), new Map<string, ProofSummary>()];
  for (const path of input.proofs) {
    const checked = attempt(() => inspectProof(path, input.headSha));
    if ("err" in checked) notes.push(`${path}: malformed proof data (${checked.err})`);
    else if ("reason" in checked.ok) notes.push(checked.ok.reason);
    else {
      const { proof } = checked.ok;
      const prev = byKey.get(proof.key);
      if (
        prev === undefined ||
        proof.events > prev.events ||
        (proof.events === prev.events && proof.confirmed < prev.confirmed)
      )
        byKey.set(proof.key, proof);
    }
  }
  const valid = [...byKey.values()];
  notes.push(...proofNotesFor(valid, bar, input));
  const waive = input.waiveProof?.trim() ?? "";
  const [waived, verified, met] = [waive !== "", valid.map((o) => o.summary), notes.length === 0];
  const [blocking, fams] = [bar.blocking && !met && !waived, RECOMMENDED_FAMILIES.join(" + ")];
  const header = !bar.blocking
    ? `release proof advisory for ${input.tag}: recommended bar ${met ? `met (${fams}, >= ${String(bar.minConfirmed)} confirmed/family)` : "not met (advisory only)"}:`
    : `release proof gate for ${input.tag}: ${met ? `4-cell single-campaign bar met (${fams} x >= ${String(bar.minDomains)} domains, >= ${String(bar.minConfirmed)} confirmed/campaign, 0 reverts)` : waived ? `4-cell bar not met, waived via --waive-proof (${waive})` : "4-cell single-campaign bar not met (blocking; pass --proof or --waive-proof <reason>)"}:`;
  const spread =
    bar.minConfirmed >= 2
      ? [
          "  operator check (AGENTS.md §11): verify a reported factor moved past inter-run spread before tagging a minor/major release",
        ]
      : [];
  const lines = met
    ? [header, ...verified.map((s) => `  ${s}`), ...spread]
    : [header, ...verified.map((s) => `  verified: ${s}`), ...notes.map((n) => `  note: ${n}`)];
  return { met, blocking, waived, lines, verified, notes };
}
