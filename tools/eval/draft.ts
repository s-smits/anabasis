/**
 * One Examiner drafting session (`bun tools/eval/draft.ts`): runs offline check reading and bounded
 * Draft Auditor review, then records `checker.read` / `contract.frozen` on accepted drafts.
 */
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { CLAUDE_SESSIONS_DIR } from "#src/agent/backends/claude-transcript.ts";
import { DEFECTS_AFTER_STANDING, unaudited } from "#src/campaign/scheduler.ts";
import { openingOf, type Seat } from "#src/campaign/opening.ts";
import { draftOf } from "#src/examiner/draft.ts";
import { type Examined, examine, type Session } from "#src/examiner/session.ts";
import { codeObjective } from "#src/kernel/contract.ts";
import { OBJECTIVE } from "#src/kernel/verify.ts";
import { read, TRACE_KINDS } from "#src/kernel/log.ts";
import { nonRetryableProvider } from "#src/kernel/solve.ts";
import {
  type DraftAuditCase,
  type DraftAuditFinding,
  formatDraftFinding,
  persistedDraftDefects,
  replayDraftProbes,
  reviewDraft,
} from "#src/audit/draft-audit.ts";
import type { Reader } from "#src/audit/auditor.ts";
import { isString } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { dirname, join } from "#src/meta/path.ts";
import { parseArgs } from "#src/meta/process.ts";
import {
  campaignLog,
  examinerSession,
  FORK_OPTIONS,
  hostSession,
  modelNamed,
  REPO,
  seatFork,
  stayAwake,
  worktreesOf,
  type AskedSetting,
  recordedSetting,
  SETTING_OPTIONS,
  settingAsked,
} from "../campaign/campaign.ts";
import { draftReading } from "../campaign/exam.ts";
import { rubricLaneOf } from "../campaign/round.ts";
import { keepReading } from "./accept.ts";

export type DraftAuditor = (reader: Reader, target: DraftAuditCase) => Promise<DraftAuditFinding>;
type DraftSeen = NonNullable<Awaited<ReturnType<typeof draftReading>>["read"]>;

const MAX_FRESH_AUDITS = 2;
const MAX_TOTAL_AUDITS = 4;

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

function auditLimitFaults(
  unverified: readonly string[],
  newChecks: readonly string[],
  newItems: readonly string[],
): readonly string[] {
  return [
    ...unverified,
    ...(unverified.length === 0
      ? []
      : [
          "draft audit limit reached in this session: restore the audited example task content so prior probes can replay, or finish this session",
        ]),
    ...(newChecks.length === 0
      ? []
      : [`new unaudited check(s) added after audit limit: ${newChecks.join(", ")}`]),
    ...(newItems.length === 0
      ? []
      : [`new unaudited rubric item(s) added after audit limit: ${newItems.join(", ")}`]),
  ];
}

function draftAuditGate(given: {
  readonly session: string;
  readonly prompt: string;
  readonly log: string;
  readonly auditor: DraftAuditor | null;
  readonly reader: Reader | null;
}) {
  return async (seen: DraftSeen, signal?: AbortSignal): Promise<readonly string[]> => {
    const {
      audits,
      sessionAudits,
      prior: priorReviews,
      auditedChecks,
      auditedItems,
      lastAudited,
    } = persistedDraftDefects(read(given.log, TRACE_KINDS), given.session);
    const verifiedFixed: string[] = [];
    const unverified: string[] = [];
    for (const [index, prior] of priorReviews.entries()) {
      const laterProbedTasks = new Set(
        priorReviews
          .slice(index + 1)
          .flatMap((later) =>
            later.probes.flatMap(({ task, taskDigest }) =>
              taskDigest === undefined ? [] : [`${task}:${taskDigest}`],
            ),
          ),
      );
      const replay = await replayDraftProbes(prior, {
        contract: seen.contract,
        verify: seen.verify,
        tasks: seen.tasks,
        controls: seen.controls,
        log: given.log,
        laterProbedTasks,
      });
      if (replay.stillBroken.length > 0) return replay.stillBroken;
      verifiedFixed.push(...replay.verifiedFixed);
      unverified.push(...replay.unverified);
    }
    if (given.auditor === null || given.reader === null) return [];
    const obj = codeObjective(seen.contract.objective);
    const itemIds =
      obj === undefined ? [] : obj.items === undefined ? [OBJECTIVE.id] : obj.items.map(({ id }) => id);
    const newChecks = auditedChecks.size === 0 ? [] : seen.checkIds.filter((id) => !auditedChecks.has(id));
    const newItems = auditedChecks.size === 0 ? [] : itemIds.filter((id) => !auditedItems.has(id));
    if (sessionAudits >= MAX_TOTAL_AUDITS) return auditLimitFaults(unverified, newChecks, newItems);
    const rewriteAfterDefects =
      priorReviews.length > 0 && (lastAudited === null || lastAudited !== seen.checker.checks);
    const needsTargeted =
      newChecks.length > 0 || newItems.length > 0 || unverified.length > 0 || rewriteAfterDefects;
    if (sessionAudits >= MAX_FRESH_AUDITS && !needsTargeted) return [];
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
        priorFindings: unverified,
        verifiedFixed,
        audited: seen.checker.checks,
        auditedChecks: seen.checkIds,
        auditedItems: itemIds,
        auditedRules: seen.contract.rules.map(({ id }) => id),
        log: given.log,
        wall: {
          repoRoot: REPO,
          otherTrees: worktreesOf(REPO),
          engines: { checks: seen.checks, tools: join(seen.bundle, ".toolchain") },
        },
      },
    );
    if (review.verdict === "skipped") {
      return review.error === undefined
        ? [`independent check audit recorded no verdict (${review.summary}); submit the draft again to retry`]
        : [];
    }
    return review.verdict === "defects" ? review.findings.map(formatDraftFinding) : [];
  };
}

function draftAuditReader(
  reviewer: { readonly model?: string | undefined; readonly effort?: string | undefined } | undefined,
  recorded: Seat | null,
): { readonly model: string | undefined; readonly reader: Reader | null } {
  const model = reviewer?.model ?? recorded?.model;
  if (model === undefined) return { model: undefined, reader: null };
  return {
    model,
    reader: {
      model: modelNamed(model),
      // SAFETY: `effort` is a pi thinking level validated by the backend on call.
      effort: (reviewer?.effort ?? recorded?.effort ?? "high") as ThinkingLevel,
      models: examinerSession,
    },
  };
}

function finishDraft(log: string, id: string, last: DraftSeen | undefined): void {
  const after = read(log);
  const stood = after.some(({ kind, data }) => kind === "exam.drafted" && data.session === id);
  const error = stood ? unaudited(after) : null;
  if (error !== null && error !== DEFECTS_AFTER_STANDING && !nonRetryableProvider(error)) {
    throw new Error(
      `the reviewer's audit of the drafted exam ended on an error, so it is not frozen: ${error}`,
    );
  }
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
  readonly reader: Reader | null;
}): Promise<Examined | null> {
  const { log, events, prompt, jobs, auditor, reader } = given;
  const standing = draftOf(events);
  const priorError = standing === null ? null : unaudited(events);
  const priorSession = events.findLast(({ kind }) => kind === "exam.drafted")?.data.session;
  if (
    standing === null ||
    priorError === null ||
    priorError === DEFECTS_AFTER_STANDING ||
    nonRetryableProvider(priorError) ||
    !isString(priorSession) ||
    priorSession === ""
  ) {
    return null;
  }
  const { faults, read: seen } = await draftReading(dirname(log), standing, jobs);
  if (faults.length > 0 || seen === undefined) return null;
  const auditPrior = draftAuditGate({ session: priorSession, prompt, log, auditor, reader });
  const auditFaults = await auditPrior(seen);
  const afterError = unaudited(read(log));
  if (afterError !== null && afterError !== DEFECTS_AFTER_STANDING) {
    if (nonRetryableProvider(afterError)) {
      const crashed: Examined = { ended: "crashed", puts: 0, held: [], refused: [] };
      console.log(JSON.stringify(crashed, null, 2));
      return crashed;
    }
    throw new Error(
      `the reviewer's audit of the drafted exam ended on an error, so it is not frozen: ${afterError}`,
    );
  }
  if (auditFaults.length > 0) return null;
  finishDraft(log, priorSession, seen);
  const recovered: Examined = { ended: "stands", puts: 0, held: [], refused: [] };
  console.log(JSON.stringify(recovered, null, 2));
  return recovered;
}

export async function runDraft(input: {
  readonly name: string;
  readonly id: string;
  readonly examiner: Seat;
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
  const { name, id, examiner, session = examine } = input;
  const [tries, minutes, turns, jobs] = [
    input.tries ?? Number(OPTIONS.tries.default),
    input.minutes ?? Number(OPTIONS.minutes.default),
    input.turns ?? Number(OPTIONS.turns.default),
    input.jobs ?? Number(OPTIONS.jobs.default),
  ];
  const log = campaignLog(name);
  const events = read(log);
  const opening = openingOf(events);
  const prompt = opening?.prompt;
  if (!isString(prompt)) {
    throw new Error(
      `campaign ${name} did not open from a prompt, so there is nothing to draft its exam from: open it with tools/campaign/harness-builder.ts --prompt`,
    );
  }
  const { model: reviewerModel, reader: auditReader } = draftAuditReader(
    input.reviewer,
    opening?.seats.reviewer ?? null,
  );
  const setting = input.setting ?? settingAsked({}, recordedSetting(events));
  const { wallSeconds, modelTurns } = setting.named.limits;
  const auditor = input.audit === undefined ? (session === examine ? reviewDraft : null) : input.audit;
  const recovered = await recoverStandingDraft({ log, events, prompt, jobs, auditor, reader: auditReader });
  if (recovered !== null) return recovered;
  const readings: (DraftSeen | undefined)[] = [];
  const auditClean = draftAuditGate({ session: id, prompt, log, auditor, reader: auditReader });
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
      reading: async (draft, home, signal) => {
        const { faults, read: seen } = await draftReading(dirname(log), draft, jobs, home);
        readings.push(seen);
        return {
          faults: faults.length > 0 || seen === undefined ? faults : await auditClean(seen, signal),
          notes: seen?.reading.notes ?? [],
        };
      },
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
      ...keyIfDefined("resumeWith", forked?.resumeWith),
    },
    { repoRoot: REPO, otherTrees: worktreesOf(REPO), keep: join(dirname(log), "examiner-home") },
  );
  finishDraft(log, id, readings.at(-1));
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
  const log = campaignLog(name);
  return runDraft({
    name,
    id,
    examiner: { model: examiner, effort: values["examiner-effort"] },
    reviewer: { model: values.reviewer, effort: values["reviewer-effort"] },
    setting: settingAsked(values, recordedSetting(read(log))),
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
