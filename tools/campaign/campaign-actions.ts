import { auditPractice, practiceAdvice } from "#src/audit/practice-audit.ts";
import { Type } from "typebox";
import { formatComparisonHistory } from "#src/builder/prompt.ts";
import {
  type BuildRequest,
  layPractice,
  openingFor,
  publishShared,
  writeOpening,
} from "#src/builder/session.ts";
import {
  comparisonProgramUsageMap,
  exactPracticeSummary,
  seedSavedHarnesses,
  snapshot,
} from "#src/builder/store.ts";
import {
  type Bench,
  PRACTICE_FAULT,
  practiceFeedback,
  referenceWork,
  traceTool,
} from "#src/builder/tools.ts";
import {
  comparisonsOf,
  crashedRun,
  Refused,
  type ScheduledAction,
  short,
  stopRule,
} from "#src/campaign/admission.ts";
import { startOf } from "#src/campaign/comparison.ts";
import { boundedPause, draftRecord, type Opening, pendingSignals } from "#src/campaign/opening.ts";
import { besideBuild, CRASHES_IN_A_ROW, nextAction } from "#src/campaign/scheduler.ts";
import { campaignOf, isTalliedComparison } from "#src/campaign/summary.ts";
import { conversing, examine } from "#src/examiner/session.ts";
import { openHarness } from "#src/harness/programs.ts";
import { sharedContractHash } from "#src/kernel/contract.ts";
import {
  append,
  CALL_KINDS,
  countLogLines,
  eventsOf,
  type LogEvent,
  readCompact,
  TRACE_KINDS,
} from "#src/kernel/log.ts";
import { billedParts } from "#src/kernel/meter.ts";
import {
  freshPractice,
  maxStalledRoundsOf,
  pendingDecision,
  practiceSplit,
  promoted as promotedOf,
} from "#src/kernel/reports.ts";
import { deliverablesSummary, ended as endedSolves, practiceRan, solvesIn } from "#src/kernel/solves.ts";
import { taskSets } from "#src/kernel/task.ts";
import { comparisonToolErrors, isHighToolErrorRate } from "#src/kernel/trace.ts";
import { asString, isString, keyIfDefined } from "#src/meta/json-shape.ts";
import { dirname, join } from "#src/meta/path.ts";
import { asError, errorMessage } from "#src/meta/process.ts";
import { plural } from "#src/meta/text.ts";
import { endingWith, text, tool } from "#src/tools/answer.ts";
import { runExamine } from "../eval/examine.ts";
import { type AskedSetting, REFERENCE, resolveCheckpoint } from "./campaign.ts";
import {
  awaitsOperator,
  checkAblationPause,
  comparisonOf,
  examinerRun,
  minutesFrom,
  moved,
  nextId,
  notComparable,
  opened,
  prepared,
  promoteMade,
  readAgainst,
  type Seats,
  type Turn,
  turnOf,
  type Values,
  waitCrashed,
  waitedFor,
  waitPaused,
} from "./campaign-terms.ts";
import {
  type Campaign,
  packaged,
  readyNewTasks,
  releasedPractice,
  runCheckpoint,
  type Seated,
  solved,
  splitReleasedPractice,
  tryingBeside,
} from "./round.ts";

export interface CampaignContext {
  readonly log: string;
  readonly values: Values;
  opening: Opening;
  readonly seats: Seats;
  readonly held: Seated;
  campaign: Campaign;
  readonly setting: AskedSetting;
  readonly paid: "paid" | "scripted";
  readonly maxMoves: number;
  used: number;
  readonly began: number;
  failed: { readonly move: string; readonly why: string } | null;
  readonly over: AbortController;
  examining?: boolean;
  supplying?: Promise<void> | null;
  releasing?: Promise<void>;
  examiner?: ReturnType<typeof conversing>;
  examSharedTasks?: ReturnType<typeof releasedPractice>;
}

const COMPARE_SKIP = new Set([...CALL_KINDS].filter((k) => k !== "solve.call"));
const STOPPED = "The campaign has been stopped by the host.";
const PAUSE_POINT =
  "The host paused the campaign here. When it resumes and no result follows, call `compare` again.";
const hasExaminerSeat = (c: CampaignContext) => c.seats.seated === solved || c.seats.examine !== undefined;
const spent = (c: CampaignContext, b?: Bench) =>
  c.failed !== null || b?.halt.signal.aborted === true || c.used >= c.maxMoves;
const failMove = (c: CampaignContext, b: Bench, move: string, error: unknown) => {
  c.failed = { move, why: errorMessage(error) };
  b.halt.abort();
};
const isEndingMove = (m: ScheduledAction["move"]) => m === "end" || m === "promote";

function actionTurn(c: CampaignContext) {
  let turn = turnOf(c);
  const words = pendingSignals(turn.events).filter(({ kind }) => kind === "budget");
  if (words.length > 0) {
    c.opening = opened(c.log, c.values, c.paid, words);
    turn = turnOf(c);
  }
  return { turn, decided: nextAction(turn.events, turn.plan) };
}

function supplyTurn(c: CampaignContext) {
  const { turn, decided } = actionTurn(c);
  const beside = decided.move === "build" ? besideBuild(turn.events, turn.plan) : null;
  return { turn, decided: beside ?? decided };
}

function halted(c: CampaignContext, b: Bench) {
  const reading = actionTurn(c);
  const { move } = reading.decided;
  if (
    (c.used >= c.maxMoves && c.examining !== true) ||
    move === "end" ||
    (move === "promote" && c.opening.attended)
  )
    b.halt.abort();
  return reading;
}

const statusOf = (c: CampaignContext, b: Bench, omit = false) =>
  formatCampaignStatus(halted(c, b).turn, omit);

function syncExamShared(c: CampaignContext, events: readonly LogEvent[]): string {
  const dir = join(dirname(c.log), "exam-shared");
  if (c.examSharedTasks === undefined) publishShared(dir, c.campaign.contract, c.campaign.resources);
  const released = releasedPractice(events, packaged(c.campaign));
  layPractice({ sharedDir: dir, tasks: released }, c.examSharedTasks ?? []);
  c.examSharedTasks = released;
  return dir;
}

async function refreshCampaign(c: CampaignContext, b: Bench): Promise<void> {
  const { campaign } = c;
  const events = readCompact(campaign.log, TRACE_KINDS);
  const { open: tasks, sealed } = splitReleasedPractice(
    events,
    packaged(campaign),
    sharedContractHash(campaign.contract),
  );
  layPractice({ home: b.home, sharedDir: b.sharedDir, tasks }, b.tasks);
  syncExamShared(c, events);
  b.tasks = tasks;
  b.sealedTasks = sealed;
  const { dir } = await resolveCheckpoint(campaign, "--reference", REFERENCE);
  b.reference = { dir, harness: await openHarness(dir) };
  seedSavedHarnesses(b.home, b.request.states, events, b.parent);
  writeOpening(b.home, [await openingFor(b), statusOf(c, b)].filter(Boolean).join("\n\n"));
}

async function practiceWaitNotice(before: readonly LogEvent[], after: readonly LogEvent[], b: Bench) {
  const hash = sharedContractHash(b.request.contract);
  const prevReleased = new Set(taskSets(before).released);
  const next = practiceSplit(after, hash);
  const newOpen = next.open.filter((v) => !prevReleased.has(v)).length;
  const newSealed = next.sealed.filter((v) => !prevReleased.has(v)).length;
  const counts =
    next.sealed.length > 0
      ? `${String(next.open.length)} open, ${String(next.sealed.length)} sealed`
      : `${String(next.open.length)} total`;
  const releaseLine =
    newOpen > 0 && newSealed > 0
      ? `Examiner finished a batch and released ${plural(newOpen, "new practice task")} into shared/practice/ and sealed ${String(newSealed)} for practice({ fresh: true }) (${counts}).`
      : newOpen > 0
        ? `Examiner finished a batch and released ${plural(newOpen, "new practice task")} into shared/practice/ (${counts}).`
        : newSealed > 0
          ? `Examiner finished a batch and sealed ${plural(newSealed, "new practice task")} for practice({ fresh: true }) (${counts}).`
          : false;
  const updates = [
    builderAdvice(b.request.log),
    ...(endedSolves(practiceRan(after)).length > endedSolves(practiceRan(before)).length
      ? ["In-flight practice solves finished while compare waited.", (await practiceFeedback(b, after)).line]
      : []),
    releaseLine,
  ].filter(Boolean);
  return updates.length === 0
    ? null
    : [...updates, "Review the updates or call compare again to measure harness/ as it stands."].join("\n");
}

type Writing = Extract<ScheduledAction, { move: "examine" }>;

async function examPass(
  c: CampaignContext,
  b: Bench,
  { turn: passTurn, decided: passDec }: { readonly turn: Turn; readonly decided: Writing },
  kill: AbortSignal,
): Promise<void> {
  const id = nextId(passTurn.events, "x");
  const { examiner: ex, tasks } = examinerRun(passTurn, id, "write");
  c.used += 1;
  moved(c.log, passDec, { session: id, ...keyIfDefined("answers", passDec.answers?.slice()) });
  const examiner = c.examiner ?? conversing(c.seats.examine ?? examine);
  c.examiner = examiner;
  const tries = tryingBeside(c.campaign, c.setting, b.request.tryTask, kill);
  await runExamine({
    campaign: c.campaign,
    setting: c.setting,
    id,
    examiner: ex,
    tasks,
    requireWitness: c.seats.examine === undefined,
    kill,
    tries,
    session: (req, wall) =>
      examiner.session(
        {
          ...req,
          turning: () => {
            halted(c, b);
          },
        },
        wall && { ...wall, sharedDir: syncExamShared(c, passTurn.events) },
      ),
  });
}

async function examined(
  c: CampaignContext,
  b: Bench,
  asked: { readonly turn: Turn; readonly decided: Writing },
  kill: AbortSignal,
): Promise<boolean> {
  const session = nextId(asked.turn.events, "x");
  c.examining = true;
  try {
    await examPass(c, b, asked, kill);
    halted(c, b);
    await waitCrashed(c.log, c.seats.host, kill);
    const ended = eventsOf(turnOf(c).events, "exam.finished").at(-1)?.event.data;
    return ended?.session === session && ended.ended !== "killed" && ended.ended !== "stopped";
  } catch (error) {
    if (await waitedFor(c.log, error, c.seats.host, { kill, exam: session })) return true;
    if (!kill.aborted) failMove(c, b, "examine", error);
    return false;
  } finally {
    c.examining = false;
  }
}

export function releasePendingPractice(c: CampaignContext, cause: string, b?: Bench): Promise<boolean> {
  const release = Promise.resolve(c.releasing).then(async () => {
    if (spent(c, b)) return false;
    const { turn, decided } = actionTurn(c);
    const { events: ev, plan } = turn;
    if (isEndingMove(decided.move) || boundedPause(ev, c.began)) return false;
    const before = taskSets(ev).released.length;
    const practice = plan.practice ?? 0;
    if (freshPractice(ev, practice).length === 0) return false;
    if ((await prepared(c, practice)) !== 0) throw new Error("the practice release was refused");
    if (b !== undefined) await refreshCampaign(c, b);
    if (taskSets(readCompact(c.log, TRACE_KINDS)).released.length === before) return false;
    const why = `no comparison can count these tasks any more, and ${cause}: the host releases them for practice`;
    c.used += 1;
    moved(c.log, { move: "prepare", code: "practice", why });
    return true;
  });
  const settle = () => undefined;
  c.releasing = release.then(settle, settle);
  return release;
}
async function candidateOf(
  c: CampaignContext,
  b: Bench,
  events: readonly LogEvent[],
  signal?: AbortSignal,
): Promise<{ readonly digest: string } | { readonly refused: string }> {
  if (!hasExaminerSeat(c))
    return { refused: "No Examiner is seated, and a comparison needs newly written tasks." };
  try {
    const { digest } = (await snapshot(b, signal)).harness;
    const refused = notComparable(events, digest, b.reference.harness.digest);
    return refused === null ? { digest } : { refused };
  } catch (error) {
    return { refused: `harness/ cannot be compared: ${errorMessage(error)}` };
  }
}

const live = (c: CampaignContext, b: Bench, signal?: AbortSignal) =>
  signal?.aborted !== true &&
  !b.kill.aborted &&
  !c.over.signal.aborted &&
  c.failed === null &&
  b.fatal === null;

async function freezePair(
  c: CampaignContext,
  b: Bench,
  signal: AbortSignal | undefined,
  before: readonly LogEvent[],
) {
  const candidate = async () => {
    if (!live(c, b, signal)) return null;
    const { turn, decided } = actionTurn(c);
    if (decided.move === "end") return null;
    const named = await candidateOf(c, b, turn.events, signal);
    return "refused" in named ? null : { events: turn.events, digest: named.digest };
  };
  const asked = await candidate();
  if (asked === null) return null;
  await review(c, b, "before", asked.digest);
  const now = await candidate();
  if (now === null || boundedPause(now.events, c.began)) return null;
  const notice = await practiceWaitNotice(before, now.events, b);
  if (notice === null)
    append(c.log, "build.checkpoint", {
      session: b.request.id,
      harness: now.digest,
      incumbent: b.reference.harness.digest,
    });
  return notice;
}

async function attacked(c: CampaignContext, b: Bench, kill: AbortSignal): Promise<boolean> {
  const { tryTask, reviewTasks } = b.request;
  const heeding =
    <A extends readonly unknown[], R>(work: (...args: A) => Promise<R>) =>
    (...args: A) => {
      halted(c, b);
      return work(...args);
    };
  try {
    return await readyNewTasks(
      c.campaign,
      c.setting,
      { tryTask: tryTask && heeding(tryTask), reviewTasks: reviewTasks && heeding(reviewTasks) },
      kill,
    );
  } catch (error) {
    if (await waitedFor(c.log, asError(error).cause ?? error, c.seats.host, { kill })) return true;
    if (!kill.aborted) failMove(c, b, "examine", error);
    return false;
  }
}

async function supply(c: CampaignContext, b: Bench): Promise<void> {
  const kill = AbortSignal.any([b.kill, c.over.signal]);
  const { host } = c.seats;
  while (live(c, b) && !spent(c, b)) {
    if (boundedPause(readCompact(c.log, TRACE_KINDS), c.began)) return;
    if (await waitPaused(c.log, c.began, c.campaign.limits.wallSeconds, { host, signal: kill })) continue;
    const { turn, decided } = supplyTurn(c);
    if (
      !["build", "examine"].includes(decided.move) &&
      (decided.move !== "compare" || decided.id !== undefined)
    )
      return;
    if (await attacked(c, b, kill)) continue;
    if (decided.move !== "examine" || !hasExaminerSeat(c) || c.used + 1 >= c.maxMoves) return;
    if (!(await examined(c, b, { turn, decided }, kill))) return;
  }
}

function keepSupplied(c: CampaignContext, b: Bench): void {
  if (c.supplying != null || !live(c, b)) return;
  c.supplying = supply(c, b)
    .catch((error: unknown) => {
      failMove(c, b, "examine", error);
    })
    .finally(() => {
      c.supplying = null;
    });
}

async function supplyPair(c: CampaignContext, b: Bench, signal: AbortSignal | undefined) {
  if (!live(c, b, signal) || pendingDecision(turnOf(c).events) === null) return;
  if (c.examining === true) c.seats.onExamWait?.();
  const supplied = (async () => {
    await c.supplying;
    if (live(c, b, signal)) keepSupplied(c, b);
    await c.supplying;
  })();
  const { promise: left, resolve } = Promise.withResolvers<void>();
  const leave = () => {
    resolve();
  };
  signal?.addEventListener("abort", leave, { once: true });
  if (signal?.aborted === true) leave();
  await Promise.race([supplied, left]);
  signal?.removeEventListener("abort", leave);
}

async function applyPendingPromotions(c: CampaignContext, b: Bench): Promise<string[]> {
  const canSettle = (m: ScheduledAction): m is Extract<ScheduledAction, { move: "promote" }> =>
    m.move === "promote" && c.used < c.maxMoves;
  const { decided } = actionTurn(c);
  if (!canSettle(decided)) return [];
  if (c.opening.attended) {
    console.log(awaitsOperator(c.values.name ?? "", decided.harness));
    return [];
  }
  c.used += 1;
  await promoteMade(c.log, decided);
  await refreshCampaign(c, b);
  return [
    `Harness ${short(decided.harness)} read a step against the reference, and the host has made it the campaign's reference.`,
  ];
}

async function review(c: CampaignContext, b: Bench, place: "before" | "after", candidate?: string) {
  const { practiceReviewer: reviewer, repoRoot, otherTrees, contract } = b.request;
  const { turn, decided } = actionTurn(c);
  const { events } = turn;
  if (
    reviewer === undefined ||
    spent(c, b) ||
    isEndingMove(decided.move) ||
    pendingDecision(events) !== null ||
    boundedPause(events, c.began)
  )
    return;
  const last = campaignOf(events).steps.findLast(({ step }) => step === "comparison");
  const pair =
    candidate !== undefined
      ? { old: b.reference.harness.digest, fresh: candidate }
      : isTalliedComparison(last)
        ? last
        : null;
  if (pair === null) return;
  await b.within(() =>
    auditPractice({
      log: c.log,
      place,
      last: last?.id ?? null,
      old: pair.old,
      fresh: pair.fresh,
      repoRoot,
      otherTrees,
      contract,
      reviewer,
      sharedDir: b.sharedDir,
      trace: (solves) => traceTool(b, solves),
      signal: b.kill,
    }),
  );
}

async function settleCompare(c: CampaignContext, b: Bench, id: string) {
  const ev = readCompact(c.log, COMPARE_SKIP);
  const step = campaignOf(ev).steps.findLast((e) => e.id === id);
  const tallied = isTalliedComparison(step);
  const { reference: ref, candidate: cand } = comparisonToolErrors(ev, id);
  const fmt = (e: number, n: number) =>
    n === 0 ? "0/0" : `${String(e)}/${String(n)} (${String(Math.round((100 * e) / n))}%)`;
  const promoted = await applyPendingPromotions(c, b);
  let practiceNote: string | null = null;
  const released = await releasePendingPractice(c, `comparison ${id} reported`, b);
  await refreshCampaign(c, b);
  if (released)
    practiceNote =
      b.sealedTasks.length > 0
        ? `New practice tasks from this comparison were released (${String(b.tasks.length)} open in shared/practice/, ${String(b.sealedTasks.length)} sealed for practice({ fresh: true })).`
        : "New practice tasks from this comparison are in shared/practice/.";
  const pauseHit =
    checkAblationPause(c.log, c.values) !== null || boundedPause(readCompact(c.log, TRACE_KINDS), c.began);
  if (!pauseHit) await review(c, b, "after");
  if (!pauseHit) keepSupplied(c, b);
  else if (actionTurn(c).decided.move !== "end") b.halt.abort();
  const started = startOf(ev, id);
  const digest = asString(started?.fresh);
  const errs =
    isHighToolErrorRate(ref.errors, ref.calls) || isHighToolErrorRate(cand.errors, cand.calls)
      ? `Solver tool-call errors (aggregate): reference ${fmt(ref.errors, ref.calls)}, candidate ${fmt(cand.errors, cand.calls)}.`
      : null;
  return [
    ...(digest === null
      ? []
      : [
          `Compared harness ${short(digest)} (${exactPracticeSummary(ev, digest, asString(started?.old), b.faulty)}).`,
          comparisonProgramUsageMap(ev, [{ id, fresh: digest }], c.campaign.states, c.log).get(id) ?? null,
        ]),
    !tallied &&
      (step?.step === "comparison" && step.reading === "check-defects"
        ? "Faulty checks stopped this comparison without a result. That says nothing about your harness. You may compare the same harness again on new tasks."
        : "The comparison has no tally yet."),
    errs,
    ...promoted,
    practiceNote,
    builderAdvice(c.log) || null,
  ]
    .filter(isString)
    .join("\n");
}

async function runCompare(c: CampaignContext, b: Bench, signal: AbortSignal | undefined) {
  const aborted = () => signal?.aborted === true;
  if (aborted()) return text(STOPPED);
  const notice = await b.within(async () => {
    const before = readCompact(c.log, TRACE_KINDS);
    await b.practising;
    const said = pendingDecision(before) === null ? await freezePair(c, b, signal, before) : null;
    if (said === null) await supplyPair(c, b, signal);
    return said;
  });
  if (notice !== null) return text(notice);
  if (b.fatal !== null) return text(PRACTICE_FAULT);
  const done = Promise.withResolvers<void>();
  const prev = c.releasing;
  c.releasing = done.promise;
  if (prev !== undefined) await b.within(() => prev);
  try {
    if (c.failed !== null) return text(STOPPED);
    const { host } = c.seats;
    const within = <T>(w: () => Promise<T>) => b.within(w);
    await waitPaused(c.log, c.began, c.campaign.limits.wallSeconds, { host, signal, within });
    if (aborted()) return text(STOPPED);
    const atPause = () => boundedPause(readCompact(c.log, TRACE_KINDS), c.began);
    const halt = () => {
      b.halt.abort();
      return text(PAUSE_POINT);
    };
    if (atPause() || c.used >= c.maxMoves) return halt();
    const { turn, decided } = actionTurn(c);
    if (decided.move === "end") {
      b.halt.abort();
      return text(`The campaign is at its ${decided.ending} gate; no action may start.`);
    }
    let begun: number | null = null;
    return await within(async () => {
      try {
        if (decided.move !== "compare") {
          const named =
            pendingDecision(turn.events) === null ? await candidateOf(c, b, turn.events, signal) : null;
          return text(
            named !== null && "refused" in named
              ? named.refused
              : "The frozen candidate awaits newly written tasks.",
          );
        }
        const built = comparisonOf(decided, turn);
        await runCheckpoint({
          ...built,
          campaign: c.campaign,
          setting: c.setting,
          seated: c.held,
          kill: signal,
          admitted: () => {
            begun = countLogLines(c.log) + 1;
            c.used += 1;
            moved(c.log, { move: "compare", code: decided.code, why: decided.why }, built.moved);
            if (atPause()) throw new Refused(PAUSE_POINT);
          },
        });
        done.resolve();
        await waitCrashed(c.log, host);
        return text(await settleCompare(c, b, built.session));
      } catch (error) {
        if (error instanceof Refused && atPause()) return halt();
        if (await waitedFor(c.log, error, host, { ...keyIfDefined("kill", signal), build: b.request.id }))
          return text(
            "The provider or network ended the compare action, and the host has waited it out: call compare again.",
          );
        if (aborted()) return text(STOPPED);
        if (begun === null || countLogLines(c.log) <= begun)
          return text(
            error instanceof Refused
              ? `The host refused the compare action: ${error.message}`
              : "The host refused the compare action; choose another action.",
          );
        failMove(c, b, "compare", error);
        return text("The host could not complete the compare action. The campaign has been stopped.");
      }
    });
  } finally {
    done.resolve();
  }
}

export function builderAdvice(log: string): string {
  const pending = practiceAdvice(readCompact(log, CALL_KINDS), "builder");
  return pending === "" ? "" : `Practice Auditor:\n${pending}`;
}

export function campaignTools(c: CampaignContext): NonNullable<BuildRequest["campaign"]> {
  return (b) => {
    let comparing = false;
    const compare = endingWith(
      tool({
        name: "compare",
        description:
          "Freeze harness/ against the incumbent. Both harnesses solve newly written tasks. One comparison decides whether the candidate is promoted.",
        parameters: Type.Object({}),
        execute: async (_args, _api, exec) => {
          if (comparing) return text("A comparison is already in progress.");
          comparing = true;
          try {
            return await runCompare(c, b, exec.abortSignal);
          } finally {
            comparing = false;
          }
        },
      }),
      () => statusOf(c, b, true),
    );
    return {
      start: async () => {
        await review(c, b, "after");
        const work = await referenceWork(b);
        keepSupplied(c, b);
        return [builderAdvice(c.log), work].filter(Boolean).join("\n\n");
      },
      tools: [compare],
      waitForProvider: (reason) =>
        b.within(() =>
          waitedFor(c.log, reason, c.seats.host, { ...keyIfDefined("kill", b.kill), build: b.request.id }),
        ),
      hook: (omit = false) => statusOf(c, b, omit),
      halts: () => {
        halted(c, b);
      },
      closing: async () => {
        c.over.abort();
        await c.supplying;
        await c.examiner?.close();
      },
      unmeasured: async (digest) => {
        const ref = (await resolveCheckpoint(c.campaign, "--reference", REFERENCE)).digest;
        const { decided } = actionTurn(c);
        if (decided.move === "end") return null;
        const ev = readCompact(c.log, TRACE_KINDS);
        if (digest === ref)
          return promotedOf(ev) === digest
            ? "harness/ is the harness last promoted, and no step past it has been tried."
            : null;
        if (readAgainst(ev, digest, ref)) return null;
        return "No comparison has read harness/ as it stands against the reference, and finish leaves it unmeasured.";
      },
    };
  };
}

export function formatCampaignStatus(
  { events: ev, plan: { left } }: Pick<Turn, "events" | "plan">,
  omitBudget = false,
): string {
  const tallies = formatComparisonHistory(campaignOf(ev).steps);
  const draft = draftRecord(ev);
  const deliv =
    draft !== null && isString(draft.domain) && draft.answerFormat === undefined
      ? deliverablesSummary(ev, new Set(practiceRan(ev).map(({ id }) => id)))
      : null;
  const last = comparisonsOf(ev).at(-1);
  const elapsed = (comparison: NonNullable<typeof last>) => {
    const { id, reported, at } = comparison;
    const end = reported ?? Math.max(at, ...solvesIn(ev, ev.length, id).map((s) => s.finished ?? s.started));
    return minutesFrom(ev[at]?.at, ev[end]?.at);
  };
  const { count } = crashedRun(ev);
  return [
    `Campaign facts: ${plural(taskSets(ev).released.length, "practice task")}.`,
    deliv !== null &&
      deliv.verdicts > 0 &&
      deliv.withFiles === 0 &&
      `Deliverables: drafted exam expects files, but 0 of ${plural(deliv.verdicts, "practice verdict")} captured deliverables.`,
    left !== null &&
      !omitBudget &&
      `Campaign budget: ${left.dollars.toFixed(2)} dollars left; ${String(left.reserve)} reserved for a solve.`,
    tallies.length === 0
      ? "No comparison has a tally yet."
      : `${plural(tallies.length, "comparison")} with a tally; the last:\n${tallies.at(-1) ?? ""}`,
    last &&
      `Comparison ${last.id} ${last.reported === null ? "has run" : "took"} ${elapsed(last)} and billed ${billedParts(ev, last.id).comparison.toFixed(2)} dollars.`,
    `Comparisons without a step since the last promotion: ${String(stopRule(ev).sinceStep)} of the patience's ${String(maxStalledRoundsOf(ev))}.`,
    count > 0 &&
      `Sessions the provider failed in a row: ${String(count)} of the ${String(CRASHES_IN_A_ROW)} that end the campaign.`,
  ]
    .filter(isString)
    .join("\n");
}
