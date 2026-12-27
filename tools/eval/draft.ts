import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { CLAUDE_SESSIONS_DIR } from "#src/agent/backends/claude-transcript.ts";
import type { AuditorConfig } from "#src/audit/auditor.ts";
import {
  type DraftAuditCase,
  type DraftAuditFinding,
  draftInstrumentDigest,
  formatDraftFinding,
  persistedDraftDefects,
  reviewDraft,
} from "#src/audit/draft-audit.ts";
import { affords, type AgentConfig, draftOf, flying, openingOf } from "#src/campaign/opening.ts";
import { DEFECTS_AFTER_FREEZE, INSTRUMENT_MISMATCH, unaudited } from "#src/campaign/scheduler.ts";
import { type Draft, draftContentDigest, type DraftReading } from "#src/examiner/draft.ts";
import { markAnswer } from "#src/audit/judge.ts";
import { hasJudge } from "#src/kernel/contract.ts";
import { referenceTrial } from "#src/examiner/record.ts";
import { examine, type Examined, type Session } from "#src/examiner/session.ts";
import { checkerDigest, frozenChecker } from "#src/kernel/acceptance.ts";
import { eventsOf, read, readCompact, TRACE_KINDS } from "#src/kernel/log.ts";
import { checkCouldNotRun, nonRetryableProvider } from "#src/kernel/solve.ts";
import { calibrationsOf } from "#src/kernel/solves.ts";
import type { Task } from "#src/kernel/verify.ts";
import { isString, keyIfDefined, textOf } from "#src/meta/json-shape.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { errorMessage, parseArgs } from "#src/meta/process.ts";
import { pooled } from "#src/meta/subprocess.ts";
import {
  type AskedSetting,
  campaignLog,
  FORK_OPTIONS,
  hostSession,
  modelNamed,
  recordedSetting,
  REPO,
  seatFork,
  SETTING_OPTIONS,
  settingAsked,
  solvePath,
  starter,
  stayAwake,
  testSolverOf,
  worktreesOf,
} from "../campaign/campaign.ts";
import { draftReading, packageOf, plainAnswers, readPack, sweepResources } from "../campaign/exam.ts";
import { rubricLaneOf } from "../campaign/round.ts";
import { keepReading } from "./accept.ts";

export type DraftAuditor = (reader: AuditorConfig, target: DraftAuditCase) => Promise<DraftAuditFinding>;
type DraftSeen = NonNullable<Awaited<ReturnType<typeof draftReading>>["read"]>;
export interface Scripted {
  readonly examiner: Partial<Parameters<Session<"draft">>[0]>;
  readonly solver: Partial<Parameters<ReturnType<typeof solvePath>["solveOnce"]>[2]>;
}
interface DraftReview {
  readonly prompt: string;
  readonly log: string;
  readonly auditor: DraftAuditor | null;
  readonly reader: AuditorConfig | null;
  readonly lane: ReturnType<typeof rubricLaneOf>;
}

const MAX_AUDITS = 5;
const MAX_TRIALS = 1;
const DEFAULT_TURNS = 300;
const OPTIONS = {
  name: { type: "string" },
  session: { type: "string" },
  examiner: { type: "string" },
  "examiner-effort": { type: "string", default: "high" },
  reviewer: { type: "string" },
  "reviewer-effort": { type: "string" },
  tries: { type: "string", default: "8" },
  minutes: { type: "string", default: "90" },
  turns: { type: "string", default: String(DEFAULT_TURNS) },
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

const sandboxOf = ({ checks, bundle }: Pick<DraftSeen, "checks" | "bundle">) => ({
  repoRoot: REPO,
  otherTrees: worktreesOf(REPO),
  engines: { checks, tools: join(bundle, ".toolchain") },
});

function referenceTrialOf(
  log: string,
  session: string,
  setting: AskedSetting,
  scripted: Scripted["solver"] | undefined,
  marker: AuditorConfig | null,
) {
  const name = basename(dirname(log));
  return async (
    seen: Omit<DraftSeen, "controls" | "reading">,
    signal?: AbortSignal,
    subset: readonly Task[] = seen.tasks,
  ): Promise<void> => {
    const events = readCompact(log, TRACE_KINDS);
    const { solver, limits } = setting.named;
    const by = { ...testSolverOf({ name, solver }, events), ...scripted, side: "calibrate" } as const;
    const harness = await starter({ states: join(dirname(log), "states") });
    const { solveOnce } = solvePath({
      name,
      written: log,
      trees: worktreesOf(REPO),
      contract: seen.contract,
      resources: sweepResources(readPack(seen.bundle).brief),
      limits,
      verify: seen.verify,
      externalWebSearch: openingOf(events)?.externalWebSearch,
      verifierTools: seen.checker.tools,
    });
    await pooled(subset, limits.concurrency, async (task) => {
      if (signal?.aborted === true || !affords(log, 1)) return;
      const { checks, contract, bundle } = seen;
      const packed = packageOf(checks, task);
      await flying(log, async () => {
        const { solve, ending } = await solveOnce(packed, harness, by, signal, session);
        if (marker === null || ending.outcome === "non-result" || !hasJudge(contract.objective)) return;
        await markAnswer(
          { ...marker, ...keyIfDefined("kill", signal) },
          { log, task: packed, contract, comparison: session, solve, sandbox: sandboxOf({ checks, bundle }) },
        );
      }).catch((error: unknown) => {
        console.error(`the reference trial of ${task.taskId} stopped: ${errorMessage(error)}`);
      });
    });
  };
}

function draftAuditGate(
  given: DraftReview & { readonly session: string; readonly plain?: ReturnType<typeof plainAnswers> },
) {
  let previous: DraftAuditCase["previous"];
  return async (seen: DraftSeen, signal?: AbortSignal): Promise<DraftReading> => {
    const { contract, checks, verify, tasks, controls } = seen;
    const { notes } = seen.reading;
    const clear = { faults: [], notes };
    if (given.auditor === null || given.reader === null) return clear;
    const { attempts, sessionAudits, latest, earlier, draftDigest } = persistedDraftDefects(
      readCompact(given.log, TRACE_KINDS),
      given.session,
    );
    const left = MAX_AUDITS - sessionAudits;
    if (left <= 0) return { faults: ["No independent review available."], notes, auditsLeft: 0 };
    const priorFindings = latest.map((f) =>
      formatDraftFinding(f, tasks.find((t) => t.taskId === f.task)?.family),
    );
    const currentInstrument = seenInstrument(seen);
    if (draftDigest !== null && draftDigest === draftContentDigest(currentInstrument, tasks, controls))
      return {
        faults: ["The draft did not change since the prior draft audit.", ...priorFindings],
        notes,
        auditsLeft: left,
      };
    const review = await given.auditor(
      { ...given.reader, ...keyIfDefined("kill", signal) },
      {
        session: given.session,
        pass: attempts + 1,
        prompt: given.prompt,
        canJudge: given.lane === "judged",
        contract,
        checks,
        verify,
        tasks,
        controls,
        tried: given.plain?.of(seen) ?? [],
        notes,
        priorFindings,
        earlier,
        ...keyIfDefined("previous", previous),
        log: given.log,
        sandbox: sandboxOf(seen),
      },
    );
    if (review.verdict === "skipped" && review.error !== undefined) return clear;
    if (review.verdict === "sound") {
      const after = seenInstrument(seen);
      if (after === currentInstrument && (review.instrumentDigest ?? after) === after) return clear;
      return {
        faults: [
          "exam instrument (contract, checks, or verifier tools) changed during draft audit and must be re-audited",
        ],
        notes,
      };
    }
    if (review.verdict === "defects")
      previous = { checks, contract, tasks, summary: review.summary, toolsDigest: seen.checker.tools };
    return {
      faults:
        review.verdict === "skipped"
          ? [`independent check audit recorded no verdict (${review.summary})`]
          : review.findings.map((f) => formatDraftFinding(f)),
      notes,
      auditsLeft: left - 1,
    };
  };
}

function finishDraft(log: string, id: string, last: DraftSeen | undefined, requireAudit: boolean): void {
  const after = read(log);
  if (last === undefined || !eventsOf(after, "exam.drafted").some(({ event }) => event.data.session === id))
    return;
  const currentInstrument = seenInstrument(last);
  const error = unaudited(after, currentInstrument, requireAudit);
  if (checkerDigest(last.checker) !== currentInstrument || error === INSTRUMENT_MISMATCH)
    throw new Error(
      "exam instrument (contract, checks, or verifier tools) changed after draft audit before freezing; re-audit the revised exam before freezing",
    );
  if (isRetryableAuditError(error)) throw auditFailure(error);
  if (error !== null) return;
  const opening = openingOf(after);
  const unattended = opening?.attended !== true;
  keepReading(log, last.checker, last.reading, {
    admitted: new Set(),
    authored: unattended,
    judge: opening?.judged === true,
    freeze: unattended,
    despite: "",
  });
}

async function recoverStandingDraft(
  given: DraftReview & { readonly events: ReturnType<typeof read>; readonly jobs: number },
): Promise<Examined | null> {
  const { log, events, jobs, auditor, reader } = given;
  const standing = draftOf(events);
  const priorSession = eventsOf(events, "exam.drafted").at(-1)?.event.data.session;
  if (standing === null || !isString(priorSession)) return null;
  const preliminary = unaudited(events);
  if (preliminary !== null && !isRetryableAuditError(preliminary)) return null;
  const { faults, read: seen } = await draftReading(dirname(log), standing, jobs);
  if (faults.length > 0 || seen === undefined) return null;
  const currentInstrument = checkerDigest(seen.checker);
  const needed = unaudited(events, currentInstrument);
  if (!isRetryableAuditError(needed) && needed !== INSTRUMENT_MISMATCH) return null;
  const plain = plainAnswers(log);
  plain.keep(seen, 0);
  const { faults: auditFaults } = await draftAuditGate({ ...given, session: priorSession, plain })(seen);
  const afterError = unaudited(readCompact(log, TRACE_KINDS), currentInstrument);
  if (isRetryableAuditError(afterError)) throw auditFailure(afterError);
  const emit = (ended: Examined["ended"]): Examined => {
    const out: Examined = { ended, puts: 0, held: [], refused: [] };
    console.log(JSON.stringify(out, null, 2));
    return out;
  };
  if (afterError === DEFECTS_AFTER_FREEZE) return emit("finished");
  if (afterError !== null || auditFaults.length > 0) return emit("crashed");
  finishDraft(log, priorSession, seen, auditor !== null && reader !== null);
  return emit("stands");
}

function priorTrialLines(log: string, id: string): string[] {
  const compact = readCompact(log, TRACE_KINDS);
  const latestSession = new Map(
    calibrationsOf(compact).map(({ start }) => [textOf(start.task), start.comparison] as const),
  );
  return [...referenceTrial(compact).lines.entries()].map(([task, line]) =>
    latestSession.get(task) === id ? line : `${line} (from an earlier draft session)`,
  );
}

function draftTrialGate(
  log: string,
  plain: ReturnType<typeof plainAnswers>,
  trial: ReturnType<typeof referenceTrialOf> | null,
) {
  let trials = 0;
  return async (seen: DraftSeen, home: string | undefined, signal: AbortSignal | undefined) => {
    const halted = () => signal?.aborted === true;
    const completed = new Set(
      calibrationsOf(readCompact(log, TRACE_KINDS))
        .filter(
          ({ ending }) => ending != null && (ending.outcome !== "non-result" || checkCouldNotRun(ending)),
        )
        .map(({ start }) => start.comparison),
    ).size;
    if (trial === null || halted() || Math.max(trials, completed) >= MAX_TRIALS) return null;
    const changed = seen.tasks.filter((task) => !plain.hasTried(task));
    if (changed.every((task) => plain.hasAttempted(task)) || !affords(log, changed.length)) return null;
    trials += 1;
    const from = read(log, TRACE_KINDS).length;
    await trial(seen, signal, changed);
    if (halted()) return null;
    const told = plain.keep(seen, from, home);
    return told.length === 0 ? null : told;
  };
}

export async function runDraft(input: {
  readonly name: string;
  readonly id: string;
  readonly examiner: AgentConfig;
  readonly reviewer?:
    { readonly model?: string | undefined; readonly effort?: string | undefined } | undefined;
  readonly setting?: AskedSetting | undefined;
  readonly tries?: number;
  readonly minutes?: number;
  readonly turns?: number;
  readonly jobs?: number;
  readonly fork?: Parameters<typeof seatFork>[3] | undefined;
  readonly session?: Session<"draft"> | undefined;
  readonly audit?: DraftAuditor | null | undefined;
  readonly scripted?: Scripted | undefined;
}): Promise<Examined> {
  const {
    name,
    id,
    examiner,
    session = examine,
    tries = 8,
    minutes = 90,
    turns = DEFAULT_TURNS,
    jobs = 4,
  } = input;
  const log = campaignLog(name);
  const events = read(log);
  if (frozenChecker(events) !== null)
    throw new Error(`campaign ${name} already has a frozen exam; refusing to draft over a frozen exam`);
  const opening = openingOf(events);
  const prompt = opening?.prompt;
  if (!isString(prompt))
    throw new Error(
      `campaign ${name} did not open from a prompt, so there is nothing to draft its exam from: open it with tools/campaign/harness-builder.ts --prompt`,
    );
  const recordedReviewer = opening?.seats.reviewer ?? null;
  const reviewerModel = input.reviewer?.model ?? recordedReviewer?.model;
  const auditReader: AuditorConfig | null =
    reviewerModel === undefined
      ? null
      : {
          model: modelNamed(reviewerModel),
          // SAFETY: `effort` is a pi thinking level validated by the backend on call.
          effort: (input.reviewer?.effort ?? recordedReviewer?.effort ?? "high") as ThinkingLevel,
          models: hostSession({ webSearch: false, cacheTtl: "5m" }),
        };
  const setting = input.setting ?? settingAsked({}, recordedSetting(events));
  const { wallSeconds, modelTurns } = setting.named.limits;
  const auditor = input.audit === undefined ? (session === examine ? reviewDraft : null) : input.audit;
  const review = { log, prompt, auditor, reader: auditReader, lane: rubricLaneOf(reviewerModel) };
  const recovered = await recoverStandingDraft({ ...review, events, jobs });
  if (recovered !== null) return recovered;
  const solves = session === examine && (setting.named.solver ?? opening?.solver ?? null) !== null;
  const marker = auditor === reviewDraft ? auditReader : null;
  const plain = plainAnswers(log);
  const runTrial = draftTrialGate(
    log,
    plain,
    solves ? referenceTrialOf(log, id, setting, input.scripted?.solver, marker) : null,
  );
  let last: DraftSeen | undefined;
  const auditClean = draftAuditGate({ ...review, session: id, plain });
  const reading = async (draft: Draft, home?: string, signal?: AbortSignal): Promise<DraftReading> => {
    const { faults, read: seen } = await draftReading(dirname(log), draft, jobs, home);
    last = seen;
    if (faults.length > 0 || seen === undefined) return { faults, notes: seen?.reading.notes ?? [] };
    const { notes } = seen.reading;
    const told = await runTrial(seen, home, signal);
    if (told !== null) return { faults, notes, trial: told };
    plain.keep(seen, 0);
    if (signal?.aborted === true) return { faults: ["draft session was aborted"], notes };
    return auditClean(seen, signal);
  };
  const model = modelNamed(examiner.model);
  const forked = input.fork === undefined ? null : seatFork(log, "draft", model, input.fork);
  stayAwake();
  const drafted = await session(
    {
      id,
      mode: "draft",
      prompt,
      previousFindings: () =>
        persistedDraftDefects(readCompact(log, TRACE_KINDS)).latest.map((f) => formatDraftFinding(f)),
      trial: () => priorTrialLines(log, id),
      lane: review.lane,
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
      ...input.scripted?.examiner,
    },
    {
      repoRoot: REPO,
      otherTrees: worktreesOf(REPO),
      keep: join(dirname(log), "examiner-home"),
      ...keyIfDefined("seedDir", opening?.seedDir),
    },
  );
  finishDraft(log, id, last, auditor !== null && auditReader !== null);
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
  if (name === undefined || id === undefined || examiner === undefined)
    throw new Error("name --name, --session and --examiner");
  return runDraft({
    name,
    id,
    examiner: { model: examiner, effort: values["examiner-effort"] },
    reviewer: { model: values.reviewer, effort: values["reviewer-effort"] },
    setting: settingAsked(values, recordedSetting(readCompact(campaignLog(name), TRACE_KINDS))),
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
