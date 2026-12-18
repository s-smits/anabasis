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
import { type AgentConfig, openingOf } from "#src/campaign/opening.ts";
import { DEFECTS_AFTER_FREEZE, INSTRUMENT_MISMATCH, unaudited } from "#src/campaign/scheduler.ts";
import { type Draft, draftOf } from "#src/examiner/draft.ts";
import { examine, type Examined, type Session } from "#src/examiner/session.ts";
import { checkerDigest, frozenChecker } from "#src/kernel/acceptance.ts";
import { read, TRACE_KINDS } from "#src/kernel/log.ts";
import { nonRetryableProvider } from "#src/kernel/solve.ts";
import type { Task } from "#src/kernel/verify.ts";
import { isString } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { dirname, join } from "#src/meta/path.ts";
import { parseArgs } from "#src/meta/process.ts";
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
  stayAwake,
  worktreesOf,
} from "../campaign/campaign.ts";
import { draftReading } from "../campaign/exam.ts";
import { rubricLaneOf } from "../campaign/round.ts";
import { keepReading } from "./accept.ts";

export type DraftAuditor = (reader: AuditorConfig, target: DraftAuditCase) => Promise<DraftAuditFinding>;

type DraftSeen = NonNullable<Awaited<ReturnType<typeof draftReading>>["read"]>;
type GateReading = { readonly faults: readonly string[]; readonly notes: readonly string[] };

const MAX_AUDITS = 3;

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

interface DraftReview {
  readonly prompt: string;
  readonly log: string;
  readonly auditor: DraftAuditor | null;
  readonly reader: AuditorConfig | null;
  readonly lane: ReturnType<typeof rubricLaneOf>;
}

function draftAuditGate(given: DraftReview & { readonly session: string }) {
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
    const priorTargets = [...new Set(prior.flatMap((entry) => entry.findings.map((f) => f.task)))];
    const review = await given.auditor(
      { ...given.reader, ...keyIfDefined("kill", signal) },
      {
        session: given.session,
        pass: audits + 1,
        prompt: given.prompt,
        canJudge: given.lane === "judged",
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

async function recoverStandingDraft(
  given: DraftReview & {
    readonly events: ReturnType<typeof read>;
    readonly jobs: number;
  },
): Promise<Examined | null> {
  const { log, events, jobs, auditor, reader } = given;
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
  const { faults: auditFaults } = await draftAuditGate({ ...given, session: priorSession })(seen);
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
  readonly auditClean: (seen: DraftSeen, signal?: AbortSignal) => Promise<GateReading>;
}) {
  const { log, jobs, readings, auditClean } = given;
  return async (draft: Draft, home?: string, signal?: AbortSignal): Promise<GateReading> => {
    const { faults, read: seen } = await draftReading(dirname(log), draft, jobs, home);
    readings.push(seen);
    if (faults.length > 0 || seen === undefined) return { faults, notes: seen?.reading.notes ?? [] };
    if (signal?.aborted === true) {
      return { faults: ["draft session was aborted"], notes: seen.reading.notes };
    }
    const audited = await auditClean(seen, signal);
    return {
      faults: audited.faults,
      notes: [...seen.reading.notes, ...audited.notes],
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
  const review = { log, prompt, auditor, reader: auditReader, lane: rubricLaneOf(reviewerModel) };
  const recovered = await recoverStandingDraft({ ...review, events, jobs });
  if (recovered !== null) return recovered;
  const readings: (DraftSeen | undefined)[] = [];
  const reading = buildDraftEvaluator({
    log,
    jobs,
    readings,
    auditClean: draftAuditGate({ ...review, session: id }),
  });
  const model = modelNamed(examiner.model);
  const forked = input.fork === undefined ? null : seatFork(log, "draft", model, input.fork);
  stayAwake();
  const drafted = await session(
    {
      id,
      mode: "draft",
      prompt,
      lane: review.lane,
      budget: { modelTurns: modelTurns ?? null, minutes: wallSeconds / 60, solves: setting.solves },
      reading,
      model,
      // SAFETY: effort is a pi thinking level; unsupported values are rejected by the backend.
      effort: examiner.effort as ThinkingLevel,
      limits: { wallSeconds: minutes * 60, turns, puts: tries },
      models: hostSession({
        webSearch: false,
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
