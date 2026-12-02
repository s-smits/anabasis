/**
 * One Examiner drafting session (`bun tools/eval/draft.ts`): runs offline check reading, cached
 * `baseStarter` calibration, and Adversarial Judge auditing, then records `checker.read` /
 * `contract.frozen` on accepted drafts.
 */
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { CLAUDE_SESSIONS_DIR } from "#src/agent/backends/claude-transcript.ts";
import { practised } from "#src/builder/session.ts";
import { unaudited } from "#src/campaign/scheduler.ts";
import { openingOf, type Seat } from "#src/campaign/opening.ts";
import { type Examined, examine, type Session } from "#src/examiner/session.ts";
import { readAnswerFiles } from "#src/kernel/answer-files.ts";
import { type Limits, recordCondition } from "#src/kernel/condition.ts";
import { read, TRACE_KINDS } from "#src/kernel/log.ts";
import { nonRetryableProvider } from "#src/kernel/solve.ts";
import { solvesIn, verdictsOf } from "#src/kernel/solves.ts";
import {
  type CalibrationRun,
  type DraftAuditCase,
  type DraftAuditFinding,
  formatDraftFinding,
  persistedDraftDefects,
  replayDraftProbes,
  reviewDraft,
} from "#src/audit/draft-audit.ts";
import { taskContentDigest } from "#src/audit/probe.ts";
import type { Reader } from "#src/audit/auditor.ts";
import { isNumber, isString } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { dirname, join } from "#src/meta/path.ts";
import { pooled } from "#src/meta/pool.ts";
import { parseArgs } from "#src/meta/process.ts";
import {
  campaignLog,
  examinerSession,
  FORK_OPTIONS,
  hostSession,
  modelNamed,
  recordedUnder,
  REPO,
  seatBackends,
  seatFork,
  starter,
  stayAwake,
  sweepOptions,
  worktreesOf,
} from "../campaign/campaign.ts";
import { draftReading, packageOf, readPack, sweepResources } from "../campaign/exam.ts";
import { rubricLaneOf } from "../campaign/round.ts";
import { type AskedSetting, recordedSetting, SETTING_OPTIONS, settingAsked } from "../campaign/setting.ts";
import { keepReading } from "./accept.ts";

export type DraftAuditor = (reader: Reader, target: DraftAuditCase) => Promise<DraftAuditFinding>;
type DraftCalibrator = (seen: DraftSeen, signal?: AbortSignal) => Promise<readonly CalibrationRun[]>;
type DraftSeen = NonNullable<Awaited<ReturnType<typeof draftReading>>["read"]>;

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

function cachedCalibrator(runOne: DraftCalibrator): DraftCalibrator {
  const cache = new Map<string, CalibrationRun>();
  return async (seen, signal) => {
    const keyOf = (task: DraftSeen["tasks"][number]) =>
      `${seen.checker.contract}:${seen.checker.checks}:${taskContentDigest(task)}`;
    const missing = seen.tasks.filter((task) => !cache.has(keyOf(task)));
    const ran = new Map<string, CalibrationRun>();
    if (missing.length > 0) {
      const byTask = new Map(missing.map((task) => [task.taskId, task]));
      for (const one of await runOne({ ...seen, tasks: missing }, signal)) {
        const task = byTask.get(one.taskId);
        if (task !== undefined && one.outcome !== "non-result") cache.set(keyOf(task), one);
        ran.set(one.taskId, one);
      }
    }
    return seen.tasks.flatMap((task) => {
      const hit = ran.get(task.taskId) ?? cache.get(keyOf(task));
      return hit === undefined ? [] : [{ ...hit, taskId: task.taskId }];
    });
  };
}

function liveCalibrator(
  name: string,
  session: string,
  log: string,
  solver: Seat | null,
  limits: Limits,
): DraftCalibrator {
  let seq = 0;
  return async (seen, signal) => {
    if (solver === null) return [];
    const base = await starter({ states: join(dirname(log), "states") });
    const [trees, resources, model] = [
      worktreesOf(REPO),
      sweepResources(readPack(seen.bundle).brief),
      modelNamed(solver.model),
    ];
    // SAFETY: `solver.effort` is a pi thinking level recorded from `--solver-effort`.
    const effort = solver.effort as ThinkingLevel;
    const { conditionOf } = recordedUnder({
      contract: seen.contract,
      checks: seen.checks,
      tools: join(seen.bundle, ".toolchain"),
      limits,
    });
    return pooled(seen.tasks, Math.min(2, Math.max(1, limits.concurrency)), async (task) => {
      const packaged = packageOf(seen.checks, task);
      const ran = await practised({
        id: `${name}-cal-${Date.now().toString(36)}-${String(++seq)}`,
        condition: recordCondition(log, conditionOf(packaged, base, { model, effort, side: "calibrate" })),
        task: packaged,
        contract: seen.contract,
        harness: base.dir,
        resources,
        model,
        effort,
        limits,
        models: (home, shutdown, cwd) => seatBackends(sweepOptions(home, undefined, shutdown, cwd)),
        verify: seen.verify,
        log,
        repoRoot: REPO,
        otherTrees: trees,
        comparison: session,
        ...keyIfDefined("kill", signal),
      });
      const events = read(log, TRACE_KINDS);
      const judged = verdictsOf(events).get(ran.solve);
      const end = solvesIn(events).find((one) => one.id === ran.solve)?.end;
      return {
        taskId: task.taskId,
        solve: ran.solve,
        outcome: ran.ending.outcome,
        verdict: judged?.checker ?? null,
        ...keyIfDefined("answer", judged?.answer),
        ...keyIfDefined(
          "files",
          judged?.files === undefined ? undefined : readAnswerFiles(log, judged.files),
        ),
        turns: isNumber(end?.turns) ? end.turns : 0,
        seconds: isNumber(end?.seconds) ? end.seconds : 0,
      };
    });
  };
}

function draftAuditGate(given: {
  readonly session: string;
  readonly prompt: string;
  readonly log: string;
  readonly auditor: DraftAuditor | null;
  readonly calibrator: DraftCalibrator | null;
  readonly reader: Reader | null;
}) {
  return async (seen: DraftSeen, signal?: AbortSignal): Promise<readonly string[]> => {
    const { audits, prior: priorReviews } = persistedDraftDefects(read(given.log, TRACE_KINDS));
    const verifiedFixed: string[] = [];
    const unverified: string[] = [];
    for (const prior of priorReviews) {
      const replay = await replayDraftProbes(prior, {
        contract: seen.contract,
        verify: seen.verify,
        tasks: seen.tasks,
        controls: seen.controls,
        log: given.log,
      });
      if (replay.stillBroken.length > 0) return replay.stillBroken;
      verifiedFixed.push(...replay.verifiedFixed);
      unverified.push(...replay.unverified);
    }
    if (given.auditor === null || given.reader === null) return [];
    const calibration = given.calibrator === null ? undefined : await given.calibrator(seen, signal);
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
        ...keyIfDefined("calibration", calibration),
        notes: [...seen.reading.notes],
        priorFindings: unverified,
        verifiedFixed,
        audited: seen.checker.checks,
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
  readonly calibrate?: DraftCalibrator | null | undefined;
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
  const defaultAuditor = session === examine ? reviewDraft : null;
  const auditor = input.audit === undefined ? defaultAuditor : input.audit;
  const defaultCal =
    session === examine ? liveCalibrator(name, id, log, opening?.solver ?? null, setting.named.limits) : null;
  const rawCal = input.calibrate === undefined ? defaultCal : input.calibrate;
  const readings: (DraftSeen | undefined)[] = [];
  const auditClean = draftAuditGate({
    session: id,
    prompt,
    log,
    auditor,
    calibrator: rawCal === null ? null : cachedCalibrator(rawCal),
    reader: auditReader,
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
  const after = read(log);
  const stood = after.some(({ kind, data }) => kind === "exam.drafted" && data.session === id);
  const error = stood ? unaudited(after) : null;
  if (error !== null && !nonRetryableProvider(error)) {
    throw new Error(
      `the reviewer's audit of the drafted exam ended on an error, so it is not frozen: ${error}`,
    );
  }
  const last = readings.at(-1);
  if (stood && error === null && last !== undefined) {
    const unattended = openingOf(after)?.attended !== true;
    keepReading(log, last.checker, last.reading, {
      admitted: new Set(),
      authored: unattended,
      judge: openingOf(after)?.judged === true,
      freeze: unattended,
      despite: "",
    });
  }
  console.log(JSON.stringify(drafted, null, 2));
  return drafted;
}

export async function draftCommand(
  args: readonly string[],
  session: Session<"draft"> = examine,
  audit?: DraftAuditor | null,
  calibrate?: DraftCalibrator | null,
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
    calibrate,
  });
}

if (import.meta.main) await draftCommand(Bun.argv.slice(2));
