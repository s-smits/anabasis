import { PASS_LABELS, RULINGS } from "../../src/audit/agreement.ts";
import type { Ruling } from "../../src/audit/auditor.ts";
import { climbReportData, postPromotionOutcome } from "../../src/campaign/climb.ts";
import {
  CHECK_DEFECT,
  compared,
  type ComparisonSpec,
  coverageOf,
  executedTasks,
  fixedIn,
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
import { openingOf } from "../../src/campaign/opening.ts";
import { capStopped } from "../../src/campaign/round.ts";
import { isQualifyingStep, unaudited } from "../../src/campaign/scheduler.ts";
import { comparisonsOf } from "../../src/campaign/state.ts";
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
import { isSignificant, scoresIn, type StepTest } from "../../src/kernel/compare.ts";
import { codeObjective, type Objective } from "../../src/kernel/contract.ts";
import { eventsOf, isReferenceChange, LOG_FILE, type LogEvent, read } from "../../src/kernel/log.ts";
import { type Cap, capHolds, type ComparisonReport, lastReports } from "../../src/kernel/reports.ts";
import { ranUnder } from "../../src/kernel/solves.ts";
import { taskStates } from "../../src/kernel/task.ts";
import { OBJECTIVE } from "../../src/kernel/verify.ts";
import { sha256 } from "../../src/meta/digest.ts";
import { existsSync } from "../../src/meta/filesystem.ts";
import { parseJsonAs } from "../../src/meta/json-runtime.ts";
import { asRecord, asString, isNumber, isString, type JsonObject } from "../../src/meta/json-shape.ts";
import { basename, dirname, join } from "../../src/meta/path.ts";
import { sameJsonValue } from "../../src/meta/stable-json.ts";
import { plural } from "../../src/meta/text.ts";
import { receipts } from "../runs/receipt.ts";
import { SEED_FILE } from "../runs/registry.ts";
import { short } from "./gate.ts";

const PROOF_FAMILIES = ["claude", "openai-codex"] as const;
type ProofFamily = (typeof PROOF_FAMILIES)[number];
const POLICY_MODELS: Readonly<Record<ProofFamily, string>> = {
  claude: "claude/claude-opus-5-5",
  "openai-codex": "openai-codex/gpt-6.2-sol",
};
const POLICY_EFFORTS = ["high", "high", "medium", "medium"] as const;
const DEFAULT_DEFECT_ALLOWANCE = 3;

interface ProofSummary {
  readonly family: ProofFamily;
  readonly confirmed: number;
  readonly domain: string;
  readonly summary: string;
}

interface ReleaseProofCheck {
  readonly ok: boolean;
  readonly lines: readonly string[];
  readonly reasons: readonly string[];
}

function canonicalDomain(prompt: string | null, project: string | null, fallback: string): string {
  const cleanPrompt = prompt?.trim().replaceAll(/\s+/gu, " ") ?? "";
  if (cleanPrompt !== "") return `prompt:${sha256(cleanPrompt).slice(0, 16)}`;
  const chosen = project !== null && project.trim() !== "" ? project : fallback;
  const raw = chosen.trim().toLowerCase();
  const stripped = raw.replace(
    /-(?:fresh|seeded|run|opus|codex|claude|gpt|forked|stacked|ablation|pr\d+).*$/u,
    "",
  );
  return stripped === "" ? raw : stripped;
}

function releaseBarOf(tag: string): { readonly minConfirmed: number; readonly minDomains: number } {
  const [, maj = "0", min = "0", pat = "0"] = /^v(\d+)\.(\d+)\.(\d+)$/u.exec(tag) ?? [];
  const [major, minor, patch] = [Number(maj), Number(min), Number(pat)];
  if (major >= 1 && minor === 0 && patch === 0) return { minConfirmed: 6, minDomains: 2 };
  return patch === 0 ? { minConfirmed: 2, minDomains: 1 } : { minConfirmed: 1, minDomains: 1 };
}

const START_EFFORTS: Readonly<Record<string, string>> = {
  "build.started": POLICY_EFFORTS[0],
  "draft.started": POLICY_EFFORTS[1],
  "exam.started": POLICY_EFFORTS[1],
};
const REFEREE_AUDIT_KINDS: ReadonlySet<string> = new Set([
  "referee.draft",
  "referee.finding",
  "referee.pair",
]);

function seatPolicyFault(
  path: string,
  events: readonly LogEvent[],
  opening: NonNullable<ReturnType<typeof openingOf>>,
): { readonly reason: string } | { readonly family: ProofFamily; readonly model: string } {
  const ordered = [opening.seats.builder, opening.seats.examiner, opening.seats.reviewer, opening.solver];
  if (ordered.some((seat) => seat === null)) {
    return { reason: `${path}: missing seat record(s) in campaign.opened` };
  }
  const seats = ordered.filter((seat): seat is NonNullable<typeof seat> => seat !== null);
  const providers = [...new Set(seats.map((seat) => seat.model.split("/")[0] ?? ""))];
  if (providers.length !== 1) {
    return { reason: `${path}: mixed model providers (${providers.join(", ")}); each proof runs one family` };
  }
  const family = PROOF_FAMILIES.find((one) => one === providers[0]);
  if (family === undefined) {
    return {
      reason: `${path}: provider ${providers[0] ?? "unknown"} is not in ${PROOF_FAMILIES.join(", ")}`,
    };
  }
  const expectedModel = POLICY_MODELS[family];
  const badModel = seats.find((seat) => seat.model !== expectedModel);
  if (badModel !== undefined) {
    return { reason: `${path}: seat model ${badModel.model} does not match policy ${expectedModel}` };
  }
  if (!seats.every((seat, i) => seat.effort === POLICY_EFFORTS[i])) {
    const seen = seats.map((seat) => seat.effort).join("/");
    return { reason: `${path}: seat efforts are ${seen}, expected policy ${POLICY_EFFORTS.join("/")}` };
  }
  const policyMismatch = (what: string, m: string | null, e: string | null, want: string) =>
    m !== expectedModel || e !== want
      ? {
          reason: `${path}: executed ${what} on ${m ?? "?"}/${e ?? "?"}, expected policy ${expectedModel}/${want}`,
        }
      : null;
  for (const { kind, data } of events) {
    const expectedStartEffort = START_EFFORTS[kind];
    if (expectedStartEffort !== undefined) {
      const bad = policyMismatch(kind, asString(data.model), asString(data.effort), expectedStartEffort);
      if (bad !== null) return bad;
    } else if (kind === "condition.recorded") {
      const cond = asRecord(data.condition);
      const bad = policyMismatch(
        "solve condition",
        asString(cond?.model),
        asString(cond?.effort),
        POLICY_EFFORTS[3],
      );
      if (bad !== null) return bad;
    } else if (kind === "comparison.started") {
      const rev = asString(asRecord(data.judge)?.reviewer);
      if (rev !== null && rev !== expectedModel) {
        return { reason: `${path}: comparison judge ran ${rev}, expected policy ${expectedModel}` };
      }
    } else if (REFEREE_AUDIT_KINDS.has(kind)) {
      if (kind === "referee.finding" && !isString(data.reader) && !isString(data.model)) continue;
      const bad = policyMismatch(kind, asString(data.model), asString(data.effort), POLICY_EFFORTS[2]);
      if (bad !== null) return bad;
    }
  }
  return { family, model: expectedModel };
}

type RowSpec = { readonly kind: "judge" } | { readonly kind: "authored"; readonly tools: readonly string[] };

function declaredRows(draft: ReturnType<typeof asRecord>): Map<string, RowSpec> {
  const specs = new Map<string, RowSpec>();
  if (draft === null) return specs;
  if (Array.isArray(draft.checks)) {
    for (const check of draft.checks) {
      const rec = asRecord(check);
      const id = asString(rec?.id);
      if (id === null || id === "") continue;
      const tools = Array.isArray(rec?.tools) ? rec.tools.filter(isString) : [];
      specs.set(id, { kind: "authored", tools });
    }
  }
  const rawObj = asRecord(draft.objective);
  const obj = rawObj === null ? undefined : parseJsonAs<Objective>(rawObj);
  if (codeObjective(obj) !== undefined) {
    const tools = Array.isArray(draft.objectiveTools) ? draft.objectiveTools.filter(isString) : [];
    specs.set(OBJECTIVE.id, { kind: "authored", tools });
  }
  for (const item of Array.isArray(obj?.items) ? obj.items : []) {
    if (item.kind === "judge") specs.set(item.id, { kind: "judge" });
  }
  return specs;
}

function instrumentMatchesSpec(instrument: string, spec: RowSpec): boolean {
  if (!isKnownInstrument(instrument)) return false;
  if (spec.kind === "judge") return instrument === JUDGE;
  if (spec.tools.length === 0) return instrument === AUTHOR;
  if (instrument === AUTHOR) return false;
  const declared = new Set(spec.tools);
  const seen = new Set<string>();
  for (const part of instrument.split(", ")) {
    const name = part.startsWith(DRAFT_TOOL)
      ? part.slice(DRAFT_TOOL.length)
      : part.startsWith(HOST_TOOL)
        ? part.slice(HOST_TOOL.length)
        : null;
    if (name === null || !declared.has(name) || seen.has(name)) return false;
    seen.add(name);
  }
  return seen.size === declared.size;
}

function parseCheckerRows(raw: unknown): Map<string, string> | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const parsed = raw.flatMap((row) => {
    const r = asRecord(row);
    const [id, instrument] = [asString(r?.id), asString(r?.instrument)];
    return id !== null && id !== "" && instrument !== null && isKnownInstrument(instrument)
      ? [[id, instrument] as const]
      : [];
  });
  const map = new Map(parsed);
  return parsed.length === raw.length && map.size === raw.length ? map : null;
}

function checkerRowFault(
  path: string,
  rowMap: ReadonlyMap<string, string>,
  draft: ReturnType<typeof asRecord>,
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
  const frozenEvent = frozenEntry?.event.data;
  const frozen = frozenChecker(events);
  if (frozen === null || frozenEntry === undefined || frozenEvent === undefined) {
    return `${path}: exam checker was never frozen`;
  }
  const frozenAt = frozenEntry.index;
  if (frozen.tools === undefined) {
    return `${path}: frozen exam checker lacks verifier tools identity`;
  }
  if ((isNumber(frozenEvent.faults) && frozenEvent.faults > 0) || isString(frozenEvent.despite)) {
    return `${path}: contract was frozen despite faults`;
  }
  const allReads = eventsOf(events, "checker.read");
  const readEntry = allReads.findLast(({ index }) => index <= frozenAt);
  const reading = readEntry?.event.data;
  const rowMap = parseCheckerRows(reading?.rows);
  const matchesFrozen = (data: JsonObject) =>
    data.contract === frozen.contract &&
    data.checks === frozen.checks &&
    asString(data.tools) === frozen.tools &&
    Array.isArray(data.faults) &&
    data.faults.length === 0;
  if (readEntry === undefined || reading === undefined || rowMap === null || !matchesFrozen(reading)) {
    return `${path}: missing fault-free checker.read matching the frozen exam checker`;
  }
  for (const { event } of allReads.filter(({ index }) => index > frozenAt)) {
    if (
      !matchesFrozen(event.data) ||
      parseCheckerRows(event.data.rows) === null ||
      !sameJsonValue(reading.rows, event.data.rows)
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

const sameList = <T>(raw: unknown, expected: readonly T[], guard: (value: unknown) => value is T) =>
  Array.isArray(raw) &&
  raw.length === expected.length &&
  raw.every((value, index) => guard(value) && value === expected[index]);
const sameNumbers = (raw: unknown, expected: readonly number[]) => sameList(raw, expected, isNumber);
const sameStrings = (raw: unknown, expected: readonly string[]) => sameList(raw, expected, isString);

interface SettledReplay {
  readonly events: readonly LogEvent[];
  readonly labels: ReadonlyMap<string, Ruling>;
  readonly rawLabels: ReadonlyMap<string, Ruling>;
  readonly passes: JsonObject;
}

function settledInput(
  path: string,
  events: readonly LogEvent[],
  report: ComparisonReport,
): { readonly reason: string } | SettledReplay {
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
  const labelMap = new Map<string, Ruling>();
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
  const failed = wrongAsFailed(events, labelMap, passesObj);
  return { events: failed.events, labels: failed.labels, rawLabels: labelMap, passes: passesObj };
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
  const firstIdx =
    eventsOf(boundary, "comparison.reported").find(({ event }) => event.data.session === report.session)
      ?.index ?? boundary.length - 1;
  const stage1 = compared(
    boundary.slice(0, firstIdx + 1),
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
  settled: SettledReplay,
): string | null {
  const { session, data } = report;
  if (data.reading !== "not-scored" && data.reading !== "check-defects") {
    return `${path}: comparison ${session} recorded reading "${asString(data.reading) ?? "unknown"}" without scored evidence`;
  }
  if (isString(data.broken)) {
    return `${path}: comparison ${session} recorded unsupported broken stop in a fresh release proof`;
  }
  const origCov = coverageOf(orig.events, effective, NO_LABELS);
  const origJudgingLeft = judgingLeft(orig.events, effective, data.screened === true ? "mirrored" : "all");
  const origUnfinished = origCov.short.length > 0 || origJudgingLeft.length > 0;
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
        origUnfinished &&
        capStopped(orig.events, session, orig.cap, origCov.short.length, origJudgingLeft.length)
      : origDefects.size > allowance;
  const cov = coverageOf(settled.events, effective, settled.labels);
  const states = taskStates(settled.events);
  const expectedAside = cov.aside.filter((task) => states.get(task) !== "disputed");
  if (
    !validCause ||
    (data.noise !== null && data.noise !== undefined) ||
    !sameStrings(data.versions, []) ||
    !sameStrings(data.short, cov.short) ||
    !sameStrings(data.aside, expectedAside)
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
  const judgingOk =
    noise.judging === undefined ? rebuiltNoise.judging === "none" : noise.judging === rebuiltNoise.judging;
  if (
    !judgingOk ||
    !sameNumbers(noise.differences, rebuiltNoise.differences) ||
    !sameNumbers(scoresIn(noise), rebuiltNoise.differences)
  ) {
    return `${path}: comparison ${session} recorded A/A differences that disagree with mirrored reference solves`;
  }
  return null;
}

interface CurrentReading {
  readonly reading: string;
  readonly starterConfirmed: boolean;
  readonly versions: readonly string[];
  readonly differences: readonly number[];
  readonly level: number;
  readonly test: StepTest | undefined;
}

function preregistrationFault(
  path: string,
  report: ComparisonReport,
  start: JsonObject,
  fixed: ComparisonSpec,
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
    capFrom(start.cap) === null
  ) {
    return `${path}: comparison ${report.session} preregistered invalid task versions or test terms`;
  }
  if (
    report.data.level !== fixed.level ||
    report.data.old !== fixed.old ||
    report.data.fresh !== fixed.fresh ||
    report.data.setting !== fixed.setting ||
    report.data.solves !== fixed.solves
  ) {
    return `${path}: comparison ${report.session} report terms disagree with preregistered comparison.started`;
  }
  return null;
}

function comparisonProofFault(
  path: string,
  events: readonly LogEvent[],
): { readonly reason: string } | { readonly current: ReadonlyMap<string, CurrentReading> } {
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
    const termFault = preregistrationFault(path, report, start, fixed);
    if (termFault !== null) return { reason: termFault };
    const screenFault = screenProofFault(path, report, atReport, fixed);
    if (screenFault !== null) return { reason: screenFault };
    const effective = { ...fixed, tasks: executedTasks(start, report.data) };
    const settled = settledInput(path, atReport, report);
    if ("reason" in settled) return settled;
    if (report.data.scored === null) {
      const cap = capFrom(start.cap);
      const stopFault = stoppedProofFault(
        path,
        report,
        effective,
        { events: events.slice(0, report.index + 1), cap: cap === null ? undefined : cap },
        settled,
      );
      if (stopFault !== null) return { reason: stopFault };
      continue;
    }
    const rebuilt = compared(settled.events, effective, settled.labels);
    const expectedReading = screenedReading(rebuilt.reading, report.data.screened === true);
    if (!sameStrings(report.data.versions, rebuilt.versions)) {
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
      !sameNumbers(scoredRec.differences, rebuilt.scored.differences) ||
      (scoredRec.unbilled !== undefined && !sameNumbers(scoredRec.unbilled, rebuilt.scored.differences))
    ) {
      return {
        reason: `${path}: comparison ${report.session} recorded scored differences that disagree with eligible solves`,
      };
    }
    const aaFault = noiseProofFault(path, report.session, report.data.noise, rebuilt.noise);
    if (aaFault !== null) return { reason: aaFault };
    const nowFailed = wrongAsFailed(events, settled.rawLabels, settled.passes);
    const now = compared(nowFailed.events, effective, nowFailed.labels);
    current.set(report.session, {
      reading: screenedReading(now.reading, report.data.screened === true),
      starterConfirmed:
        now.versions.length > 0 &&
        isSignificant(
          now.scored.differences.map((one) => -one),
          fixed.level,
          fixed.test,
        ),
      versions: now.versions,
      differences: now.scored.differences,
      level: fixed.level,
      test: fixed.test,
    });
  }
  return { current };
}

function inspectProof(
  path: string,
  headSha: string,
): { readonly reason: string } | { readonly proof: ProofSummary } {
  const log = path.endsWith(LOG_FILE) ? path : join(path, LOG_FILE);
  if (!existsSync(log)) return { reason: `${path}: missing ${LOG_FILE}` };
  if (existsSync(join(dirname(log), SEED_FILE))) {
    return { reason: `${path}: seeded run (${SEED_FILE} present); release proofs require fresh runs` };
  }
  const launches = receipts(log);
  if (launches.length === 0) return { reason: `${path}: no launch-run-*.json receipt found` };
  if (launches.some((one) => one.dirty)) {
    return { reason: `${path}: launch receipt recorded uncommitted changes` };
  }
  if (!launches.every((one) => one.commit === headSha)) {
    const seen = [...new Set(launches.map((one) => short(one.commit)))].join(", ");
    return { reason: `${path}: ran at ${seen}, not stack top ${short(headSha)}` };
  }
  const events = read(log);
  const opening = openingOf(events);
  if (!opening?.solver) {
    return { reason: `${path}: missing campaign.opened solver record` };
  }
  const seated = seatPolicyFault(path, events, opening);
  if ("reason" in seated) return seated;
  const checkerFault = checkerProofFault(path, events);
  if (checkerFault !== null) return { reason: checkerFault };
  const comparedProof = comparisonProofFault(path, events);
  if ("reason" in comparedProof) return comparedProof;
  const { current } = comparedProof;
  const reverts = eventsOf(events, "harness.reverted").length;
  if (reverts > 0) return { reason: `${path}: recorded ${plural(reverts, "revert")}` };
  const { controls, reads } = climbReportData(events);
  const poweredControls = controls.filter((one) => one.able);
  if (poweredControls.length === 0) {
    return { reason: `${path}: no powered A/A control recorded` };
  }
  const aaSteps = controls.filter((one) => one.step).length;
  if (aaSteps > 0) return { reason: `${path}: recorded ${plural(aaSteps, "A/A false step")}` };
  const comparisonsBySession = new Map(comparisonsOf(events).map((comp) => [comp.id, comp]));
  const refChanges = events
    .map(({ kind }, index) => (isReferenceChange(kind) ? index : -1))
    .filter((index) => index >= 0);
  const validPromotions = new Set(
    eventsOf(events, "harness.promoted").flatMap(({ index: promoAt, event: { data } }) => {
      const [harness, from] = [asString(data.harness), asString(data.from)];
      if (harness === null || from === null || data.despite !== undefined) return [];
      const prevRefAt = refChanges.findLast((at) => at < promoAt) ?? -1;
      const rests = Array.isArray(data.rests) ? data.rests : [];
      const supported = rests.some((entry) => {
        const comp = comparisonsBySession.get(asString(asRecord(entry)?.comparison) ?? "");
        if (comp?.report == null || comp.reported >= promoAt) return false;
        return (
          current.get(comp.id)?.reading === "step" &&
          isQualifyingStep(
            {
              at: comp.at,
              fresh: comp.fresh,
              old: comp.old,
              reading: asString(comp.report.reading),
              screened: comp.report.screened === true,
            },
            { after: prevRefAt, before: promoAt, fresh: harness, old: from },
          )
        );
      });
      return supported ? [promoAt] : [];
    }),
  );
  const confirmed = reads.filter((one) => {
    const cur = current.get(one.session);
    if (
      !one.confirmed ||
      one.after !== "gain" ||
      !validPromotions.has(one.promotedAt) ||
      cur?.starterConfirmed !== true
    ) {
      return false;
    }
    const postPromo = new Set(
      one.rows.filter((row) => row.cohort === "post-promotion").map((row) => row.task),
    );
    const curAfter = cur.differences
      .filter((_, index) => postPromo.has(cur.versions[index] ?? ""))
      .map((diff) => -diff);
    return postPromotionOutcome(curAfter, cur.level, cur.test) === "gain";
  }).length;
  return {
    proof: {
      family: seated.family,
      confirmed,
      domain: canonicalDomain(opening.prompt, opening.project, basename(dirname(log))),
      summary: `${seated.family} (${seated.model} hhmm): ${plural(confirmed, "confirmed promotion")} at ${short(headSha)}`,
    },
  };
}

export function checkReleaseProofs(input: {
  readonly tag: string;
  readonly headSha: string;
  readonly proofs: readonly string[];
  readonly waive: string | null;
}): ReleaseProofCheck {
  if (input.waive !== null) {
    const why = input.waive.trim();
    return why === ""
      ? { ok: false, lines: [], reasons: ["--waive-proof requires a non-empty operator reason"] }
      : { ok: true, lines: [`release proof gate waived for ${input.tag}: ${why}`], reasons: [] };
  }
  const bar = releaseBarOf(input.tag);
  const reasons: string[] = [];
  const valid: ProofSummary[] = [];
  for (const path of input.proofs) {
    const checked = inspectProof(path, input.headSha);
    if ("reason" in checked) reasons.push(checked.reason);
    else valid.push(checked.proof);
  }
  for (const family of PROOF_FAMILIES) {
    const own = valid.filter((one) => one.family === family);
    const qualified = own.filter((one) => one.confirmed >= bar.minConfirmed);
    if (qualified.length === 0) {
      const best = Math.max(0, ...own.map((one) => one.confirmed));
      reasons.push(
        own.length === 0
          ? `missing fresh ${family} proof at ${short(input.headSha)} (need >= ${plural(bar.minConfirmed, "confirmed promotion")})`
          : `${family} proof reached ${String(best)}/${String(bar.minConfirmed)} confirmed promotions at ${short(input.headSha)}`,
      );
      continue;
    }
    const domains = new Set(qualified.map((one) => one.domain)).size;
    if (domains < bar.minDomains) {
      reasons.push(
        `${family} proofs cover ${plural(domains, "domain")}; ${input.tag} requires >= ${String(bar.minDomains)}`,
      );
    }
  }
  return reasons.length > 0
    ? { ok: false, lines: [], reasons }
    : {
        ok: true,
        lines: [
          `release proof gate cleared for ${input.tag} (${PROOF_FAMILIES.join(" + ")}, >= ${String(bar.minConfirmed)} confirmed/family):`,
          ...valid.map((one) => `  ${one.summary}`),
          ...(bar.minConfirmed >= 2
            ? [
                "  operator check (AGENTS.md §11): verify a reported factor moved past inter-run spread before tagging a minor/major release",
              ]
            : []),
        ],
        reasons: [],
      };
}
