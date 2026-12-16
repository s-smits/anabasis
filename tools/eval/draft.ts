import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { CLAUDE_SESSIONS_DIR } from "#src/agent/backends/claude-transcript.ts";
import type { AuditorConfig } from "#src/audit/auditor.ts";
import type { DraftAuditCase, DraftAuditFinding } from "#src/audit/draft-audit.ts";
import {
  draftContentDigest,
  draftInstrumentDigest,
  formatDraftFinding,
  persistedDraftDefects,
  reviewDraft,
} from "#src/audit/draft-audit.ts";
import { formedOnly } from "#src/audit/probe.ts";
import { practised } from "#src/builder/session.ts";
import { type AgentConfig, openingOf } from "#src/campaign/opening.ts";
import { DEFECTS_AFTER_FREEZE, INSTRUMENT_MISMATCH, unaudited } from "#src/campaign/scheduler.ts";
import { type Draft, draftOf } from "#src/examiner/draft.ts";
import { examine, type Examined, type Session } from "#src/examiner/session.ts";
import { checkerDigest, frozenChecker } from "#src/kernel/acceptance.ts";
import { type AnswerFile, readAnswerFiles } from "#src/kernel/answer-files.ts";
import { objectiveScoreDelta } from "#src/kernel/compare.ts";
import { type Limits, recordCondition } from "#src/kernel/condition.ts";
import { codeObjective, hasJudge, publicContractHash } from "#src/kernel/contract.ts";
import { read, TRACE_KINDS } from "#src/kernel/log.ts";
import { nonRetryableProvider } from "#src/kernel/solve.ts";
import { verdictsOf } from "#src/kernel/solves.ts";
import { blockingOf, objectiveOf, scoresOf, type Task, type VerifyResult } from "#src/kernel/verify.ts";
import { isString, type JsonValue } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { dirname, join } from "#src/meta/path.ts";
import { pooled } from "#src/meta/pool.ts";
import { parseArgs } from "#src/meta/process.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import {
  type AskedSetting,
  campaignLog,
  FORK_OPTIONS,
  hostSession,
  modelNamed,
  recordedSetting,
  recordedUnder,
  REPO,
  seatBackends,
  seatFork,
  SETTING_OPTIONS,
  settingAsked,
  starter,
  stayAwake,
  sweepOptions,
  worktreesOf,
} from "../campaign/campaign.ts";
import { draftReading, packageOf, readPack, sweepResources } from "../campaign/exam.ts";
import { rubricLaneOf } from "../campaign/round.ts";
import { keepReading } from "./accept.ts";

export type DraftAuditor = (reader: AuditorConfig, target: DraftAuditCase) => Promise<DraftAuditFinding>;

interface CalibrationResult {
  readonly taskId: string;
  readonly outcome: "pass" | "fail" | "flagged" | "non-result";
  readonly verdict: VerifyResult | null;
  readonly answer?: JsonValue;
  readonly files?: readonly AnswerFile[];
  readonly turns?: number;
}

type DraftCalibrator = (seen: DraftSeen, signal?: AbortSignal) => Promise<readonly CalibrationResult[]>;
type DraftSeen = NonNullable<Awaited<ReturnType<typeof draftReading>>["read"]>;
type GateReading = { readonly faults: readonly string[]; readonly notes: readonly string[] };

const MAX_AUDITS = 3;
const CALIBRATE_TASKS = 3;
const CALIBRATE_WALL_SECONDS = 900;
const HEADROOM_GAP = 0.03;

const OPTIONS = {
  name: { type: "string" },
  session: { type: "string" },
  examiner: { type: "string" },
  "examiner-effort": { type: "string", default: "high" },
  reviewer: { type: "string" },
  "reviewer-effort": { type: "string" },
  tries: { type: "string", default: "8" },
  minutes: { type: "string", default: "90" },
  turns: { type: "string", default: "80" },
  jobs: { type: "string", default: "4" },
  ...SETTING_OPTIONS,
  ...FORK_OPTIONS,
  target: { type: "string" },
} as const;

const auditFailure = (error: string): Error =>
  new Error(`the reviewer's audit of the drafted exam ended on an error, so it is not frozen: ${error}`);

const isRetryableAuditError = (error: string | null): error is string =>
  error !== null && error !== DEFECTS_AFTER_FREEZE && !nonRetryableProvider(error);

const seenInstrument = (seen: DraftSeen): string =>
  draftInstrumentDigest(seen.contract, { checks: seen.checks, tools: join(seen.bundle, ".toolchain") });

function formatPriorFindings(
  prior: ReturnType<typeof persistedDraftDefects>["prior"],
  tasks: readonly Task[],
): string[] {
  const familyByTask = new Map(tasks.map((task) => [task.taskId, task.family]));
  return prior.flatMap((entry) =>
    entry.findings.map((finding) => formatDraftFinding(finding, familyByTask.get(finding.task))),
  );
}

function instrumentReasonOf(instrumentDigest: string | null, currentInstrument: string): string | null {
  if (instrumentDigest === null) {
    return "last draft audit did not record a complete instrument identity (contract, checks, and verifier tools) and must be re-audited";
  }
  return instrumentDigest !== currentInstrument
    ? "exam instrument (contract, checks, or verifier tools) changed after the last draft audit and has not been reviewed"
    : null;
}

function draftAuditGate(given: {
  readonly session: string;
  readonly prompt: string;
  readonly log: string;
  readonly auditor: DraftAuditor | null;
  readonly reader: AuditorConfig | null;
}) {
  let lastAudited: DraftSeen | null = null;
  return async (seen: DraftSeen, signal?: AbortSignal): Promise<GateReading> => {
    if (given.auditor === null || given.reader === null) return { faults: [], notes: [] };
    const { audits, sessionAudits, prior, lastSummary, instrumentDigest, draftDigest } =
      persistedDraftDefects(read(given.log, TRACE_KINDS), given.session);
    const priorFindings = formatPriorFindings(prior, seen.tasks);
    const currentInstrument = seenInstrument(seen);
    const currentDraft = draftContentDigest(currentInstrument, seen.tasks, seen.controls);
    if (sessionAudits >= MAX_AUDITS) {
      const reason = instrumentReasonOf(instrumentDigest, currentInstrument);
      return {
        faults: [
          ...priorFindings,
          ...(reason === null ? [] : [reason]),
          "draft audit limit reached in this session without a sound audit: finish this session so a fresh draft session can audit the revised exam",
        ],
        notes: [],
      };
    }
    if (prior.length > 0 && draftDigest !== null && draftDigest === currentDraft) {
      return {
        faults: [
          ...priorFindings,
          "draft instrument, example tasks, and accept controls did not change since the prior draft audit found defects",
        ],
        notes: [],
      };
    }
    const priorTargets = [
      ...new Set(
        prior.flatMap((entry) =>
          entry.findings.flatMap((f) => (f.kind === "coverage-defect" ? [] : [f.task])),
        ),
      ),
    ];
    const review = await given.auditor(
      { ...given.reader, ...keyIfDefined("kill", signal) },
      {
        session: given.session,
        pass: audits + 1,
        prompt: given.prompt,
        contract: seen.contract,
        checks: seen.checks,
        verify: seen.verify,
        tasks: seen.tasks,
        controls: seen.controls,
        notes: [...seen.reading.notes],
        priorFindings,
        priorTargets,
        ...keyIfDefined(
          "previous",
          lastAudited === null
            ? undefined
            : {
                checks: lastAudited.checks,
                contract: lastAudited.contract,
                tasks: lastAudited.tasks,
                summary: lastSummary,
                toolsDigest: lastAudited.checker.tools,
              },
        ),
        log: given.log,
        sandbox: {
          repoRoot: REPO,
          otherTrees: worktreesOf(REPO),
          engines: { checks: seen.checks, tools: join(seen.bundle, ".toolchain") },
        },
      },
    );
    if (review.verdict === "skipped") {
      return {
        faults:
          review.error === undefined
            ? [
                `independent check audit recorded no verdict (${review.summary}); submit the draft again to retry`,
              ]
            : [],
        notes: [],
      };
    }
    if (review.verdict !== "defects") {
      const afterInstrument = seenInstrument(seen);
      return afterInstrument !== currentInstrument ||
        (review.instrumentDigest !== undefined && review.instrumentDigest !== afterInstrument)
        ? {
            faults: [
              "exam instrument (contract, checks, or verifier tools) changed during draft audit and must be re-audited",
            ],
            notes: [],
          }
        : { faults: [], notes: [] };
    }
    lastAudited = seen;
    const left = Math.max(0, MAX_AUDITS - (sessionAudits + 1));
    return {
      faults: review.findings.map((finding) => formatDraftFinding(finding)),
      notes: [
        left === 0
          ? "Final draft audit pass used in this session: any further unaudited evaluator or instrument change will end this session without freezing."
          : `Revise the draft to resolve each audit finding above (${String(left)} revision audit pass${left === 1 ? "" : "es"} left in this session).`,
      ],
    };
  };
}

function finishDraft(log: string, id: string, last: DraftSeen | undefined, requireAudit: boolean): void {
  const after = read(log);
  const stood = after.some(({ kind, data }) => kind === "exam.drafted" && data.session === id);
  const currentInstrument = last === undefined ? undefined : seenInstrument(last);
  const error = stood ? unaudited(after, currentInstrument, requireAudit) : null;
  if (
    stood &&
    last !== undefined &&
    (currentInstrument === undefined ||
      checkerDigest(last.checker) !== currentInstrument ||
      error === INSTRUMENT_MISMATCH)
  ) {
    throw new Error(
      "exam instrument (contract, checks, or verifier tools) changed after draft audit before freezing; re-audit the revised exam before freezing",
    );
  }
  if (isRetryableAuditError(error)) throw auditFailure(error);
  if (!stood || error !== null || last === undefined) return;
  const unattended = openingOf(after)?.attended !== true;
  keepReading(log, last.checker, last.reading, {
    admitted: new Set(),
    authored: unattended,
    judge: openingOf(after)?.judged === true,
    freeze: unattended,
    despite: "",
  });
}

async function recoverStandingDraft(given: {
  readonly log: string;
  readonly events: ReturnType<typeof read>;
  readonly prompt: string;
  readonly jobs: number;
  readonly auditor: DraftAuditor | null;
  readonly reader: AuditorConfig | null;
}): Promise<Examined | null> {
  const { log, events, prompt, jobs, auditor, reader } = given;
  const standing = draftOf(events);
  const priorSession = events.findLast(({ kind }) => kind === "exam.drafted")?.data.session;
  if (standing === null || !isString(priorSession) || frozenChecker(events) !== null) return null;
  const preliminary = unaudited(events);
  if (preliminary !== null && !isRetryableAuditError(preliminary)) return null;
  const { faults, read: seen } = await draftReading(dirname(log), standing, jobs);
  if (faults.length > 0 || seen === undefined) return null;
  const currentInstrument = checkerDigest(seen.checker);
  const needed = unaudited(events, currentInstrument);
  if (!isRetryableAuditError(needed) && needed !== INSTRUMENT_MISMATCH) return null;
  const { faults: auditFaults } = await draftAuditGate({
    session: priorSession,
    prompt,
    log,
    auditor,
    reader,
  })(seen);
  const afterError = unaudited(read(log), currentInstrument);
  if (isRetryableAuditError(afterError)) throw auditFailure(afterError);
  if (afterError !== null && afterError !== DEFECTS_AFTER_FREEZE) {
    const crashed: Examined = { ended: "crashed", puts: 0, held: [], refused: [] };
    console.log(JSON.stringify(crashed, null, 2));
    return crashed;
  }
  if (auditFaults.length > 0) return null;
  finishDraft(log, priorSession, seen, auditor !== null && reader !== null);
  const recovered: Examined = { ended: "stands", puts: 0, held: [], refused: [] };
  console.log(JSON.stringify(recovered, null, 2));
  return recovered;
}

function pickCalibrationTasks(tasks: readonly Task[], limit = CALIBRATE_TASKS): Task[] {
  const groups = [...Map.groupBy(tasks, ({ family }) => family).values()];
  const picked: Task[] = [];
  for (let round = 0; picked.length < limit; round += 1) {
    const step = groups.flatMap((group) => {
      const task = group[round];
      return task === undefined ? [] : [task];
    });
    if (step.length === 0) break;
    picked.push(...step.slice(0, limit - picked.length));
  }
  return picked;
}

const isAborted = (signal?: AbortSignal): boolean => signal?.aborted === true;

function cachedCalibrator(runOne: DraftCalibrator): DraftCalibrator {
  const cache = new Map<string, CalibrationResult>();
  return async (seen, signal) => {
    if (isAborted(signal)) return [];
    const picked = pickCalibrationTasks(seen.tasks);
    const pub = publicContractHash(seen.contract);
    const resourcesHash = hashJsonValue(sweepResources(readPack(seen.bundle, seen.checks).brief));
    const keyOf = (task: Task) =>
      hashJsonValue([
        pub,
        seen.checker.tools ?? null,
        resourcesHash,
        task.taskId,
        task.family,
        task.publicInput,
      ]);
    const verifyFormed = formedOnly(seen.contract, seen.verify);
    const hits = new Map<string, CalibrationResult>();
    const missing = picked.filter((task) => !cache.has(keyOf(task)));
    for (const task of picked) {
      if (isAborted(signal)) return [];
      const prior = cache.get(keyOf(task));
      if (prior === undefined) continue;
      const verdict =
        prior.answer === undefined || prior.verdict === null
          ? prior.verdict
          : await verifyFormed(task, prior.answer, signal, prior.files);
      const outcome =
        verdict === null
          ? prior.outcome
          : verdict.kind === "pass"
            ? "pass"
            : verdict.kind === "fail"
              ? "fail"
              : "non-result";
      hits.set(task.taskId, { ...prior, taskId: task.taskId, outcome, verdict });
    }
    if (isAborted(signal)) return [];
    if (missing.length > 0) {
      const byTask = new Map(missing.map((task) => [task.taskId, task]));
      for (const one of await runOne({ ...seen, tasks: missing }, signal)) {
        const task = byTask.get(one.taskId);
        if (task !== undefined && (one.outcome !== "non-result" || one.answer !== undefined)) {
          cache.set(keyOf(task), one);
        }
        hits.set(one.taskId, one);
      }
    }
    return picked.flatMap((task) => {
      const hit = hits.get(task.taskId);
      return hit === undefined ? [] : [hit];
    });
  };
}

interface LiveCalibratorConfig {
  readonly name: string;
  readonly session: string;
  readonly log: string;
  readonly solver: { readonly model: string; readonly effort: string; readonly window?: number };
  readonly limits: Limits;
  readonly externalWebSearch: true | undefined;
}

function liveCalibrator(input: LiveCalibratorConfig): DraftCalibrator {
  const { name, session, log, solver, limits, externalWebSearch } = input;
  let seq = 0;
  return async (seen, signal) => {
    const base = await starter({ states: join(dirname(log), "states") });
    const calLimits: Limits = {
      ...limits,
      wallSeconds: Math.min(limits.wallSeconds, CALIBRATE_WALL_SECONDS),
    };
    const { conditionOf } = recordedUnder({
      contract: seen.contract,
      verifierTools: seen.checker.tools,
      limits: calLimits,
      externalWebSearch,
    });
    const [trees, resources, model] = [
      worktreesOf(REPO),
      sweepResources(readPack(seen.bundle, seen.checks).brief),
      modelNamed(solver.model),
    ];
    // SAFETY: `solver.effort` comes from the campaign setting or `--solver-effort`.
    const by = {
      model,
      effort: solver.effort as ThinkingLevel,
      side: "calibrate" as const,
      ...keyIfDefined("window", solver.window),
    };
    const concurrency = Math.max(1, Math.min(limits.concurrency, CALIBRATE_TASKS));
    return await pooled(seen.tasks, concurrency, async (task) => {
      const packaged = packageOf(seen.checks, task);
      const ran = await practised({
        id: `${name}-cal-${session}-${String((seq += 1))}`,
        condition: recordCondition(log, conditionOf(packaged, base, by)),
        comparison: session,
        task: packaged,
        contract: seen.contract,
        harness: base.dir,
        resources,
        model: by.model,
        effort: by.effort,
        limits: calLimits,
        models: (home, shutdown, cwd) => seatBackends(sweepOptions(home, solver.window, shutdown, cwd)),
        verify: seen.verify,
        log,
        repoRoot: REPO,
        ...keyIfDefined("externalWebSearch", externalWebSearch),
        otherTrees: trees,
        ...keyIfDefined("kill", signal),
      });
      const traceEvents = read(log, TRACE_KINDS);
      const judged = verdictsOf(traceEvents).get(ran.solve);
      const turns = traceEvents.filter(
        ({ kind, data }) => kind === "solve.turn" && data.solve === ran.solve,
      ).length;
      return {
        taskId: task.taskId,
        outcome: ran.ending.outcome,
        verdict: judged?.checker ?? null,
        ...keyIfDefined("answer", judged?.answer),
        ...keyIfDefined(
          "files",
          judged?.files === undefined ? undefined : readAnswerFiles(log, judged.files),
        ),
        ...keyIfDefined("turns", turns > 0 ? turns : undefined),
      };
    });
  };
}

function formatCalibrationItems(base: VerifyResult, accept: VerifyResult): string {
  const [baseScores, acceptScores] = [scoresOf(base), scoresOf(accept)];
  if (baseScores === null || acceptScores === null) return "";
  const parts = Object.entries(acceptScores).flatMap(([id, target]) => {
    const got = baseScores[id];
    return got === undefined ? [] : [`${id} ${got.toFixed(2)} vs ${target.toFixed(2)}`];
  });
  return parts.length === 0 ? "" : ` [${parts.join(", ")}]`;
}

function evaluateCalibrationRow(
  one: CalibrationResult,
  coded: NonNullable<ReturnType<typeof codeObjective>>,
  family: string,
  acceptVerdict: VerifyResult | undefined,
): { readonly faulty?: string; readonly row?: { readonly line: string; readonly saturated: boolean } } {
  if (one.verdict?.kind === "faulty") {
    return {
      faulty: `[headroom] check ${one.verdict.check} threw on a baseStarter solve of ${one.taskId} (${family}): ${one.verdict.reason}`,
    };
  }
  if (one.outcome === "non-result") return {};
  if (one.outcome !== "pass" || one.verdict?.kind !== "pass") {
    const failed = one.verdict === null ? one.outcome : blockingOf(one.verdict).join(", ") || one.outcome;
    return {
      row: { line: `${one.taskId} (${family}): failed validity (${failed}) — open`, saturated: false },
    };
  }
  const [baseObj, acceptObj] = [
    objectiveOf(one.verdict),
    acceptVerdict === undefined ? null : objectiveOf(acceptVerdict),
  ];
  if (baseObj === null || acceptObj === null) return {};
  const gap = objectiveScoreDelta(coded, acceptObj, baseObj);
  const saturated =
    Math.abs(gap) < HEADROOM_GAP ||
    (coded.scale === "unit" && (baseObj >= 1 - HEADROOM_GAP || (baseObj >= 0.9 && gap <= 0)));
  const sign = gap >= 0 ? "+" : "";
  const items = acceptVerdict === undefined ? "" : formatCalibrationItems(one.verdict, acceptVerdict);
  const fileNames = one.files?.map(({ path }) => path) ?? [];
  const traceParts = [
    ...(one.turns === undefined ? [] : [`${String(one.turns)} turns`]),
    ...(fileNames.length === 0 ? [] : [`files: ${fileNames.join(", ")}`]),
  ];
  const trace = saturated && traceParts.length > 0 ? ` (${traceParts.join("; ")})` : "";
  return {
    row: {
      line: `${one.taskId} (${family}): valid, baseStarter ${baseObj.toFixed(3)} vs accept ${acceptObj.toFixed(3)} (gap ${sign}${gap.toFixed(3)}, ${saturated ? "saturated" : "open"})${items}${trace}`,
      saturated,
    },
  };
}

function headroomGate(calibrator: DraftCalibrator | null) {
  return async (seen: DraftSeen, signal?: AbortSignal): Promise<GateReading> => {
    const coded = codeObjective(seen.contract.objective);
    if (calibrator === null || coded === undefined) return { faults: [], notes: [] };
    if (isAborted(signal)) {
      return { faults: ["[headroom] draft calibration was aborted before finishing"], notes: [] };
    }
    const results = await calibrator(seen, signal);
    if (isAborted(signal)) {
      return { faults: ["[headroom] draft calibration was aborted before finishing"], notes: [] };
    }
    const acceptByTask = new Map(
      seen.reading.runs
        .filter((run) => run.refusedBy === null && run.baseline !== true)
        .map((run) => [run.taskId, run.verdicts[0]]),
    );
    const familyByTask = new Map(seen.tasks.map((task) => [task.taskId, task.family]));
    const evaluated = results.map((one) =>
      evaluateCalibrationRow(
        one,
        coded,
        familyByTask.get(one.taskId) ?? "unknown",
        acceptByTask.get(one.taskId),
      ),
    );
    const faultyChecks = evaluated.flatMap(({ faulty }) => (faulty === undefined ? [] : [faulty]));
    if (faultyChecks.length > 0) return { faults: faultyChecks, notes: [] };
    const rows = evaluated.flatMap(({ row }) => (row === undefined ? [] : [row]));
    if (rows.length < 2) {
      return {
        faults: ["[headroom] Fewer than 2 baseStarter calibration solves decided; retry draft submission."],
        notes: [],
      };
    }
    const satCount = rows.filter((row) => row.saturated).length;
    const summary = rows.map((row) => `  - ${row.line}`).join("\n");
    const judged = hasJudge(seen.contract.objective);
    return !judged && satCount > rows.length / 2
      ? {
          faults: [
            `[headroom] Unaided baseStarter already matched or saturated accept controls on ${String(satCount)}/${String(rows.length)} calibrated draft tasks (threshold ${String(HEADROOM_GAP * 100)}% gap or >= ${String(1 - HEADROOM_GAP)} on [0, 1]):\n${summary}\nFix: deepen structural task difficulty and remove flat-top tolerance deadbands or coarse scoring plateaus so unaided baseStarter lands clearly below 1.0 and leaves real headroom (keep checks on genuine validity, not brittle format traps). Unchanged (contract, public check assertions, taskId, family, publicInput) tasks reuse cached baseStarter solves at $0; edit only saturated tasks first.`,
          ],
          notes: [],
        }
      : {
          faults: [],
          notes: [
            judged && satCount > rows.length / 2
              ? `[headroom] ${String(satCount)}/${String(rows.length)} calibrated tasks saturated on code; the judged criterion resolves code ties (qualitative headroom remains unmeasured):\n${summary}`
              : `[headroom] baseStarter calibration (${String(rows.length - satCount)}/${String(rows.length)} open):\n${summary}`,
          ],
        };
  };
}

function calibratorFor(
  calibrate: DraftCalibrator | null | undefined,
  live: LiveCalibratorConfig | null,
): DraftCalibrator | null {
  if (calibrate !== undefined) return calibrate === null ? null : cachedCalibrator(calibrate);
  return live === null ? null : cachedCalibrator(liveCalibrator(live));
}

function resolveAuditReader(
  asked: { readonly model?: string | undefined; readonly effort?: string | undefined } | undefined,
  recorded: { readonly model: string; readonly effort: string } | null,
): { readonly reviewerModel: string | undefined; readonly auditReader: AuditorConfig | null } {
  const reviewerModel = asked?.model ?? recorded?.model;
  if (reviewerModel === undefined) return { reviewerModel: undefined, auditReader: null };
  return {
    reviewerModel,
    auditReader: {
      model: modelNamed(reviewerModel),
      // SAFETY: `effort` is a pi thinking level validated by the backend on call.
      effort: (asked?.effort ?? recorded?.effort ?? "high") as ThinkingLevel,
      models: hostSession({ webSearch: false, cacheTtl: "1h" }),
    },
  };
}

function buildDraftEvaluator(given: {
  readonly log: string;
  readonly jobs: number;
  readonly readings: (DraftSeen | undefined)[];
  readonly checkHeadroom: (seen: DraftSeen, signal?: AbortSignal) => Promise<GateReading>;
  readonly auditClean: (seen: DraftSeen, signal?: AbortSignal) => Promise<GateReading>;
}) {
  const { log, jobs, readings, checkHeadroom, auditClean } = given;
  return async (draft: Draft, home?: string, signal?: AbortSignal): Promise<GateReading> => {
    const { faults, read: seen } = await draftReading(dirname(log), draft, jobs, home);
    readings.push(seen);
    if (faults.length > 0 || seen === undefined) return { faults, notes: seen?.reading.notes ?? [] };
    const headroom = await checkHeadroom(seen, signal);
    if (headroom.faults.length > 0 || isAborted(signal)) {
      return {
        faults: headroom.faults.length > 0 ? headroom.faults : ["draft session was aborted"],
        notes: [...seen.reading.notes, ...headroom.notes],
      };
    }
    const forAudit: DraftSeen =
      headroom.notes.length === 0
        ? seen
        : { ...seen, reading: { ...seen.reading, notes: [...seen.reading.notes, ...headroom.notes] } };
    const audited = await auditClean(forAudit, signal);
    return {
      faults: audited.faults,
      notes: [...seen.reading.notes, ...headroom.notes, ...audited.notes],
    };
  };
}

export async function runDraft(input: {
  readonly name: string;
  readonly id: string;
  readonly examiner: AgentConfig;
  readonly reviewer?:
    | { readonly model?: string | undefined; readonly effort?: string | undefined }
    | undefined;
  readonly setting?: AskedSetting | undefined;
  readonly tries?: number;
  readonly minutes?: number;
  readonly turns?: number;
  readonly jobs?: number;
  readonly fork?: Parameters<typeof seatFork>[3] | undefined;
  readonly session?: Session<"draft"> | undefined;
  readonly audit?: DraftAuditor | null | undefined;
  readonly calibrate?: DraftCalibrator | null | undefined;
}): Promise<Examined> {
  const { name, id, examiner, session = examine, tries = 8, minutes = 90, turns = 80, jobs = 4 } = input;
  const log = campaignLog(name);
  const events = read(log);
  if (frozenChecker(events) !== null) {
    throw new Error(`campaign ${name} already has a frozen exam; refusing to draft over a frozen exam`);
  }
  const opening = openingOf(events);
  const prompt = opening?.prompt;
  if (!isString(prompt)) {
    throw new Error(
      `campaign ${name} did not open from a prompt, so there is nothing to draft its exam from: open it with tools/campaign/harness-builder.ts --prompt`,
    );
  }
  const { reviewerModel, auditReader } = resolveAuditReader(input.reviewer, opening?.seats.reviewer ?? null);
  const setting = input.setting ?? settingAsked({}, recordedSetting(events));
  const { wallSeconds, modelTurns } = setting.named.limits;
  const auditor = input.audit === undefined ? (session === examine ? reviewDraft : null) : input.audit;
  const liveSolver = session === examine ? (setting.named.solver ?? opening?.solver ?? undefined) : undefined;
  const calibrator = calibratorFor(
    input.calibrate,
    liveSolver === undefined
      ? null
      : {
          name,
          session: id,
          log,
          solver: liveSolver,
          limits: setting.named.limits,
          externalWebSearch: opening?.externalWebSearch,
        },
  );
  const recovered = await recoverStandingDraft({ log, events, prompt, jobs, auditor, reader: auditReader });
  if (recovered !== null) return recovered;
  const readings: (DraftSeen | undefined)[] = [];
  const reading = buildDraftEvaluator({
    log,
    jobs,
    readings,
    checkHeadroom: headroomGate(calibrator),
    auditClean: draftAuditGate({ session: id, prompt, log, auditor, reader: auditReader }),
  });
  const model = modelNamed(examiner.model);
  const forked = input.fork === undefined ? null : seatFork(log, "draft", model, input.fork);
  stayAwake();
  const drafted = await session(
    {
      id,
      mode: "draft",
      prompt,
      lane: rubricLaneOf(reviewerModel),
      budget: { modelTurns: modelTurns ?? null, minutes: wallSeconds / 60, solves: setting.solves },
      reading,
      model,
      // SAFETY: effort is a pi thinking level; unsupported values are rejected by the backend.
      effort: examiner.effort as ThinkingLevel,
      limits: { wallSeconds: minutes * 60, turns, puts: tries },
      models: hostSession({
        cacheTtl: "1h",
        persistDir: join(dirname(log), CLAUDE_SESSIONS_DIR),
        ...forked?.seat,
      }),
      log,
      ...keyIfDefined("externalWebSearch", opening?.externalWebSearch),
      ...keyIfDefined("resumeWith", forked?.resumeWith),
    },
    {
      repoRoot: REPO,
      otherTrees: worktreesOf(REPO),
      keep: join(dirname(log), "examiner-home"),
      ...keyIfDefined("seedDir", opening?.seedDir),
    },
  );
  finishDraft(log, id, readings.at(-1), auditor !== null && auditReader !== null);
  console.log(JSON.stringify(drafted, null, 2));
  return drafted;
}

export async function draftCommand(
  args: readonly string[],
  session: Session<"draft"> = examine,
  audit?: DraftAuditor | null,
): Promise<Examined> {
  const { values } = parseArgs({ args: [...args], options: OPTIONS });
  const { name, session: id, examiner } = values;
  if (name === undefined || id === undefined || examiner === undefined) {
    throw new Error("name --name, --session and --examiner");
  }
  return runDraft({
    name,
    id,
    examiner: { model: examiner, effort: values["examiner-effort"] },
    reviewer: { model: values.reviewer, effort: values["reviewer-effort"] },
    setting: settingAsked(values, recordedSetting(read(campaignLog(name)))),
    tries: Number(values.tries),
    minutes: Number(values.minutes),
    turns: Number(values.turns),
    jobs: Number(values.jobs),
    fork: values,
    session,
    audit,
  });
}

if (import.meta.main) await draftCommand(Bun.argv.slice(2));
