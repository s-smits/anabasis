/**
 * One Examiner drafting session (`bun tools/eval/draft.ts`): each draft is read offline
 * (`draftReading`), mechanically clean drafts run cached `baseStarter` calibration and an
 * Adversarial Judge audit (`reviewDraft`) when a reviewer is named, and an accepted draft records
 * `checker.read` / `contract.frozen`.
 */
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { CLAUDE_SESSIONS_DIR } from "#src/agent/backends/claude-transcript.ts";
import { practised } from "#src/builder/session.ts";
import { unaudited } from "#src/campaign/scheduler.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { type Examined, examine, type Session } from "#src/examiner/session.ts";
import { readAnswerFiles } from "#src/kernel/answer-files.ts";
import { type Limits, recordCondition } from "#src/kernel/condition.ts";
import { objectiveLine } from "#src/kernel/contract.ts";
import { eventsOf, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { nonRetryableProvider } from "#src/kernel/solve.ts";
import { checkerVerdict, solvesIn, verdictsOf } from "#src/kernel/solves.ts";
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
import { asRecord, isNumber, isString } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { dirname, join } from "#src/meta/path.ts";
import { pooled } from "#src/meta/pool.ts";
import { parseArgs } from "#src/meta/process.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import {
  campaignLog,
  examinerSession,
  hostSession,
  recordedUnder,
  REPO,
  seatBackends,
  starter,
  stayAwake,
  worktreesOf,
} from "../campaign/campaign.ts";
import { FORK_OPTIONS, seatFork } from "../campaign/seat-fork.ts";
import { rubricLaneOf } from "../campaign/round.ts";
import { keepReading } from "../eval/accept.ts";
import { draftReading } from "../campaign/exam.ts";
import { recordedSetting, SETTING_OPTIONS, settingAsked } from "../campaign/setting.ts";
import { modelNamed, packageOf, readPack, sweepOptions, sweepResources } from "../m0/stored-sweep.ts";

export type DraftAuditor = (reader: Reader, target: DraftAuditCase) => Promise<DraftAuditFinding>;
type DraftCalibrator = (seen: DraftSeen, signal?: AbortSignal) => Promise<readonly CalibrationRun[]>;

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

type DraftSeen = NonNullable<Awaited<ReturnType<typeof draftReading>>["read"]>;

function loggedCalibration(log: string): Map<string, CalibrationRun> {
  const events = read(log, TRACE_KINDS);
  const verdicts = verdictsOf(events);
  const out = new Map<string, CalibrationRun>();
  for (const {
    event: { data },
  } of eventsOf(events, "referee.draft")) {
    for (const raw of Array.isArray(data.calibration) ? data.calibration : []) {
      const row = asRecord(raw);
      if (row === null || !isString(row.cacheKey) || !isString(row.taskId) || !isString(row.outcome)) {
        continue;
      }
      if (row.outcome === "non-result") continue;
      const solve = isString(row.solve) ? row.solve : undefined;
      const judged = solve === undefined ? undefined : verdicts.get(solve);
      const recordedVerdict = asRecord(row.verdict);
      out.set(row.cacheKey, {
        taskId: row.taskId,
        ...keyIfDefined("solve", solve),
        cacheKey: row.cacheKey,
        outcome: row.outcome,
        verdict:
          (recordedVerdict === null ? null : checkerVerdict(recordedVerdict)) ?? judged?.checker ?? null,
        ...keyIfDefined("answer", judged?.answer),
        ...keyIfDefined(
          "files",
          judged?.files === undefined ? undefined : readAnswerFiles(log, judged.files),
        ),
        turns: isNumber(row.turns) ? row.turns : 0,
        seconds: isNumber(row.seconds) ? row.seconds : 0,
      });
    }
  }
  return out;
}

function cachedCalibrator(log: string, runOne: DraftCalibrator): DraftCalibrator {
  const cache = loggedCalibration(log);
  return async (seen, signal) => {
    const pub = hashJsonValue({
      scope: seen.contract.scope,
      conventions: seen.contract.conventions,
      rules: seen.contract.rules,
      answerFormat: seen.contract.answerFormat,
      objective:
        seen.contract.objective === undefined ? null : objectiveLine(seen.contract.objective, "build"),
    });
    const keyOf = (task: DraftSeen["tasks"][number]) => hashJsonValue([pub, taskContentDigest(task)]);
    const hits = new Map<string, CalibrationRun>();
    const missing = seen.tasks.filter((task) => !cache.has(keyOf(task)));
    for (const task of seen.tasks) {
      const prior = cache.get(keyOf(task));
      if (prior === undefined) continue;
      const verdict =
        prior.answer === undefined
          ? prior.verdict
          : await seen.verify(task, prior.answer, signal, prior.files);
      const outcome =
        prior.answer === undefined || verdict === null
          ? prior.outcome
          : verdict.kind === "pass" || verdict.kind === "fail"
            ? verdict.kind
            : "non-result";
      hits.set(task.taskId, { ...prior, taskId: task.taskId, outcome, verdict });
    }
    if (missing.length > 0) {
      const byTask = new Map(missing.map((task) => [task.taskId, task]));
      for (const one of await runOne({ ...seen, tasks: missing }, signal)) {
        const task = byTask.get(one.taskId);
        const cacheKey = task === undefined ? undefined : keyOf(task);
        const tagged = { ...one, ...keyIfDefined("cacheKey", cacheKey) };
        if (cacheKey !== undefined && one.outcome !== "non-result") cache.set(cacheKey, tagged);
        hits.set(one.taskId, tagged);
      }
    }
    return seen.tasks.flatMap((task) => {
      const hit = hits.get(task.taskId);
      return hit === undefined ? [] : [hit];
    });
  };
}

function liveCalibrator(
  name: string,
  session: string,
  log: string,
  solver: { readonly model: string; readonly effort: string } | null,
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
        notes: [
          ...seen.reading.notes,
          ...seen.reading.answered.map(
            ({ finding, text, why }) => `the author answered [${finding}] ${text} — saying: ${why}`,
          ),
        ],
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
  values: { readonly reviewer?: string | undefined; readonly "reviewer-effort"?: string | undefined },
  opening: ReturnType<typeof openingOf>,
): Reader | null {
  const recorded = opening?.seats.reviewer ?? null;
  const model = values.reviewer ?? recorded?.model;
  if (model === undefined) return null;
  const effort = values["reviewer-effort"] ?? recorded?.effort ?? "high";
  return {
    model: modelNamed(model),
    // SAFETY: `effort` is a pi thinking level validated by the backend on call.
    effort: effort as ThinkingLevel,
    models: examinerSession,
  };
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
  const events = read(log);
  const opening = openingOf(events);
  const prompt = opening?.prompt;
  if (!isString(prompt)) {
    throw new Error(
      `campaign ${name} did not open from a prompt, so there is nothing to draft its exam from: open it with tools/campaign/harness-builder.ts --prompt`,
    );
  }
  const defaultAuditor: DraftAuditor | null = session === examine ? reviewDraft : null;
  const auditor: DraftAuditor | null = audit === undefined ? defaultAuditor : audit;
  const auditReader = draftAuditReader(values, opening);
  const lane = rubricLaneOf(values.reviewer ?? opening?.seats.reviewer?.model);
  const setting = settingAsked(values, recordedSetting(events));
  const { wallSeconds, modelTurns } = setting.named.limits;
  const defaultCalibrator: DraftCalibrator | null =
    session === examine ? liveCalibrator(name, id, log, opening?.solver ?? null, setting.named.limits) : null;
  const rawCalibrator: DraftCalibrator | null = calibrate === undefined ? defaultCalibrator : calibrate;
  const calibrator: DraftCalibrator | null =
    rawCalibrator === null ? null : cachedCalibrator(log, rawCalibrator);
  const readings: (DraftSeen | undefined)[] = [];
  const auditClean = draftAuditGate({ session: id, prompt, log, auditor, calibrator, reader: auditReader });
  const model = modelNamed(examiner);
  const forked = seatFork(log, "draft", model, values);
  stayAwake();
  const drafted = await session(
    {
      id,
      mode: "draft",
      prompt,
      lane,
      budget: { modelTurns: modelTurns ?? null, minutes: wallSeconds / 60, solves: setting.solves },
      reading: async (draft, home, signal) => {
        const { faults, read: seen } = await draftReading(dirname(log), draft, Number(values.jobs), home);
        readings.push(seen);
        const notes = seen?.reading.notes ?? [];
        return {
          faults: faults.length > 0 || seen === undefined ? faults : await auditClean(seen, signal),
          notes,
        };
      },
      model,
      // SAFETY: effort is a pi thinking level; unsupported values are rejected by the backend.
      effort: values["examiner-effort"] as ThinkingLevel,
      limits: {
        wallSeconds: Number(values.minutes) * 60,
        turns: Number(values.turns),
        puts: Number(values.tries),
      },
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

if (import.meta.main) await draftCommand(Bun.argv.slice(2));
