import { Type } from "typebox";
import { formatComparisonHistory } from "#src/builder/prompt.ts";
import { type BuildRequest, layPractice, openingFor, writeOpening } from "#src/builder/session.ts";
import {
  comparisonProgramUsage,
  exactPracticeSummary,
  harnessNow,
  seedSavedHarnesses,
  snapshot,
} from "#src/builder/store.ts";
import { type Bench, endingWith, PRACTICE_FAULT } from "#src/builder/tools.ts";
import { Refused, stopRule } from "#src/campaign/admission.ts";
import { cohortSplitSummary, needsStarterCheck, starterReads } from "#src/campaign/climb.ts";
import { type ScheduledAction, short } from "#src/campaign/move.ts";
import type { Opening } from "#src/campaign/opening.ts";
import { CRASHES_IN_A_ROW, nextAction, practiceDue, supplyRun } from "#src/campaign/scheduler.ts";
import { boundedPause, pendingSignals } from "#src/campaign/signal.ts";
import { comparisonsOf, crashedRun } from "#src/campaign/state.ts";
import { campaignOf } from "#src/campaign/summary.ts";
import { draftOf } from "#src/examiner/draft.ts";
import { conversing, examine, type Examined } from "#src/examiner/session.ts";
import { openHarness } from "#src/harness/open.ts";
import { publicContractHash } from "#src/kernel/contract.ts";
import { append, CALL_KINDS, eventsOf, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { isUnderpoweredPool, poweredFloor } from "#src/kernel/size.ts";
import { billedParts } from "#src/kernel/meter.ts";
import { promoted as lastPromoted, maxStalledRoundsOf, poolOf } from "#src/kernel/reports.ts";
import { deliverablesSummary, ended as endedSolves, practiceRan, solvesIn } from "#src/kernel/solves.ts";
import { heldAtGate, taskSets } from "#src/kernel/task.ts";
import { comparisonToolErrors, isHighToolErrorRate } from "#src/kernel/trace.ts";
import { asString, isString, type JsonObject } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { plural } from "#src/meta/text.ts";
import { publicView } from "#src/solver/prompt.ts";
import { waitOut } from "#src/solver/run.ts";
import { text, tool } from "#src/tools/answer.ts";
import { runExamine } from "../eval/examine.ts";
import { type AskedSetting, PROMOTED, recordedSetting, resolveCheckpoint, settingAsked } from "./campaign.ts";
import {
  awaitsOperator,
  checkAblationPause,
  CHOSE,
  comparisonOf,
  examinerRun,
  headroomStatus,
  idleOf,
  LED,
  moved,
  MOVED,
  nextId,
  opened,
  prepared,
  promoteMade,
  readAgainst,
  revertMade,
  selectComparison,
  turnOf,
  waitCrashed,
  waitPaused,
} from "./campaign-terms.ts";
import type { Seats, Turn, Values } from "./campaign-terms.ts";
import { type Campaign, runCheckpoint, type Seated, solved } from "./round.ts";

type Compare = Extract<ScheduledAction, { move: "compare" }>;

export interface CampaignContext {
  readonly log: string;
  readonly values: Values;
  opening: Opening;
  readonly seats: Seats;
  readonly held: Seated;
  campaign: Campaign;
  readonly setting?: AskedSetting | undefined;
  readonly paid: "paid" | "scripted";
  readonly maxMoves: number;
  used: number;
  readonly began: number;
  failed: { readonly move: string; readonly why: string } | null;
  examining?: { readonly session: string; readonly done: Promise<void> } | null;
  awaitingExam?: number;
  releasing?: Promise<void>;
  examiner?: ReturnType<typeof conversing>;
}

const COMPARE_SKIP = new Set([...CALL_KINDS].filter((kind) => kind !== "solve.call"));

const EXAMINED_LABELS = new Map(
  Object.entries({
    stands: "ended whole",
    finished: "ended whole",
    supplied: "ended whole",
    crashed: "crashed",
    killed: "was stopped",
    stopped: "was stopped",
    wall: "ended at its limits",
    turns: "ended at its limits",
  } satisfies Record<Examined["ended"], string>),
);

const hasExaminerSeat = (context: CampaignContext): boolean =>
  context.seats.seated === solved || context.seats.examine !== undefined;

const settingFor = (context: CampaignContext, events: readonly LogEvent[]): AskedSetting =>
  context.setting ?? settingAsked(context.values, recordedSetting(events));

const activeExam = (context: CampaignContext) => context.examining ?? null;

async function awaitExam(context: CampaignContext, bench: Bench, writing: { readonly done: Promise<void> }) {
  context.awaitingExam = (context.awaitingExam ?? 0) + 1;
  try {
    await bench.within(() => writing.done);
  } finally {
    context.awaitingExam = Math.max(0, (context.awaitingExam ?? 1) - 1);
  }
}

function actionTurn(context: CampaignContext) {
  let turn = turnOf(context);
  const words = pendingSignals(turn.events).filter(({ kind }) => kind === "budget");
  if (words.length > 0) {
    context.opening = opened(context.log, context.values, context.paid, words);
    turn = turnOf(context);
  }
  return { turn, decided: nextAction(turn.events, turn.plan) };
}

function halted(context: CampaignContext, bench: Bench) {
  const reading = actionTurn(context);
  const { decided } = reading;
  const waits = decided.move === "promote" && context.opening.attended;
  if (
    (context.used >= context.maxMoves && (context.examining === null || context.examining === undefined)) ||
    decided.move === "end" ||
    decided.code === "bound" ||
    waits
  ) {
    bench.halt.abort();
  }
  return reading;
}

const statusOf = (context: CampaignContext, bench: Bench, omitBudget = false): string =>
  formatCampaignStatus(halted(context, bench).turn, context.examining?.session, undefined, omitBudget);

async function refreshCampaign(context: CampaignContext, bench: Bench): Promise<void> {
  const { campaign } = context;
  const packages = campaign.packages();
  const events = read(campaign.log, TRACE_KINDS);
  bench.tasks = taskSets(events).released.flatMap((version) => {
    const task = packages.get(version);
    return task === undefined ? [] : [{ version, task: publicView(task) }];
  });
  layPractice(bench.home, bench.tasks, { staged: bench.staged, contract: bench.request.contract });
  const { dir } = await resolveCheckpoint(campaign, "--reference", PROMOTED);
  bench.reference = { dir, harness: await openHarness(dir) };
  seedSavedHarnesses(bench.home, bench.request.states, events, bench.parent);
  writeOpening(bench.home, [openingFor(bench), statusOf(context, bench)].filter(Boolean).join("\n\n"));
}

function launchBackgroundExamPass(
  context: CampaignContext,
  bench: Bench,
  passTurn: Turn,
  passDecided: ScheduledAction,
) {
  const session = nextId(passTurn.events, "x");
  const run = examinerRun(passTurn, session, "write");
  const named = passDecided.move === "examine";
  context.used += 1;
  moved(
    context.log,
    { move: "examine", code: named ? passDecided.code : LED, why: named ? passDecided.why : CHOSE },
    {
      session,
      ...keyIfDefined(
        "answers",
        named && passDecided.answers !== undefined ? [...passDecided.answers] : undefined,
      ),
    },
  );
  const { promise: onRecord, resolve } = Promise.withResolvers<void>();
  context.examiner ??= conversing(context.seats.examine ?? examine);
  const { examiner } = context;
  const kill =
    bench.request.kill === undefined
      ? bench.halt.signal
      : AbortSignal.any([bench.halt.signal, bench.request.kill]);
  const work = runExamine({
    campaign: context.campaign,
    setting: settingFor(context, passTurn.events),
    id: session,
    examiner: run.examiner,
    tasks: run.tasks,
    requireWitness: context.seats.examine === undefined,
    session: (request, wall) => examiner.session({ ...request, opened: resolve }, wall),
    kill,
  }).then(() => refreshCampaign(context, bench));
  return { session, run, work, onRecord };
}

async function startBackgroundExaminer(
  context: CampaignContext,
  bench: Bench,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  const blocked =
    !hasExaminerSeat(context) ||
    Boolean(context.examining) ||
    context.failed !== null ||
    bench.halt.signal.aborted ||
    signal?.aborted === true ||
    context.used >= context.maxMoves;
  if (blocked) return null;
  const { turn, decided } = actionTurn(context);
  if (decided.move === "end" || boundedPause(turn.events, context.began)) return null;
  if (needsStarterCheck(turn.events) && decided.move === "compare" && decided.fresh === "starter")
    return null;

  let heldBefore = new Set(taskSets(turn.events).held);
  const beforeCount = read(context.log).length;
  const first = launchBackgroundExamPass(context, bench, turn, decided);
  try {
    await Promise.race([first.work, first.onRecord]);
  } catch (error) {
    if (await waitOut(context.log, error, context.seats.host?.sleep, new Date(), { exam: first.session })) {
      return "The provider's limit ended Examiner, and the host waited it out.";
    }
    if (read(context.log).length <= beforeCount + 1) {
      return "The host could not start Examiner.";
    }
    context.failed = { move: "examine", why: errorMessage(error) };
    bench.halt.abort();
    return "The host could not complete Examiner. The campaign has been stopped.";
  }
  const done = (async () => {
    let lastSession = first.session;
    try {
      await first.work;
      for (;;) {
        halted(context, bench);
        await waitCrashed(context.log, context.seats.host, { exam: lastSession });
        if (context.failed !== null || bench.halt.signal.aborted || context.used >= context.maxMoves) break;
        const current = actionTurn(context);
        const nowHeld = taskSets(current.turn.events).held;
        const previousHeld = heldBefore;
        const added = nowHeld.some((version) => !previousHeld.has(version));
        if (
          !added ||
          boundedPause(current.turn.events, context.began) ||
          !needsStarterCheck(current.turn.events) ||
          current.decided.move !== "examine"
        ) {
          break;
        }
        heldBefore = new Set(nowHeld);
        const next = launchBackgroundExamPass(context, bench, current.turn, current.decided);
        lastSession = next.session;
        await next.work;
      }
      await releasePendingPractice(
        context,
        `Examiner session ${lastSession} beside the conversation ended`,
        bench,
      );
    } catch (error) {
      if (await waitOut(context.log, error, context.seats.host?.sleep, new Date(), { exam: lastSession })) {
        return;
      }
      context.failed = { move: "examine", why: errorMessage(error) };
      bench.halt.abort();
    } finally {
      context.examining = null;
      if ((context.awaitingExam ?? 0) === 0 && context.failed === null && !bench.halt.signal.aborted) {
        await bench.steer(`Background Examiner finished:\n${statusOf(context, bench)}`);
      }
    }
  })();
  context.examining = { session: first.session, done };
  return `Examiner session ${first.session} is writing tasks beside this conversation${first.run.tasks === undefined ? "" : `, stopping once it holds ${plural(first.run.tasks, "task")}`}.`;
}

export function releasePendingPractice(
  context: CampaignContext,
  cause: string,
  bench?: Bench,
): Promise<boolean> {
  const release = Promise.resolve(context.releasing).then(() => releaseOnce(context, cause, bench));
  context.releasing = release.then(
    () => undefined,
    () => undefined,
  );
  return release;
}

async function releaseOnce(context: CampaignContext, cause: string, bench?: Bench): Promise<boolean> {
  if (context.failed !== null || bench?.halt.signal.aborted === true || context.used >= context.maxMoves) {
    return false;
  }
  const { turn, decided } = actionTurn(context);
  if (decided.move === "promote" || decided.move === "revert" || decided.move === "end") return false;
  const comparing = (events: readonly LogEvent[]) =>
    comparisonsOf(events).some(({ reported }) => reported === null);
  if (comparing(turn.events)) return false;
  const before = taskSets(turn.events).released.length;
  const selected = practiceDue(
    turn.events,
    turn.plan.practice,
    turn.plan.wanted.level,
    turn.plan.wanted.target,
    `${publicContractHash(context.campaign.contract)}:practice`,
  );
  if (selected === null) return false;
  if ((await prepared(context, selected.to, comparing, selected.picked)) !== 0) {
    throw new Error("the practice release was refused");
  }
  if (bench !== undefined) await refreshCampaign(context, bench);
  if (taskSets(read(context.log, TRACE_KINDS)).released.length === before) return false;
  context.used += 1;
  moved(context.log, {
    move: "prepare",
    code: "practice",
    why: `${selected.said}, and ${cause}: the host releases the practice owed`,
  });
  return true;
}

async function comparedOf(
  context: CampaignContext,
  bench: Bench,
  { events, plan }: Turn,
  decided: ScheduledAction,
): Promise<
  | { readonly move: Compare; readonly froze?: string; readonly note: string }
  | { readonly refused: string; readonly needsTasks?: true }
> {
  if (decided.move === "compare" && decided.id !== undefined) return { move: decided, note: "" };
  let working: string;
  try {
    working = (await snapshot(bench)).harness.digest;
  } catch (error) {
    return { refused: `harness/ cannot be compared: ${errorMessage(error)}` };
  }
  const reference = (await resolveCheckpoint(context.campaign, "--reference", PROMOTED)).digest;
  return selectComparison({
    events,
    plan,
    decided,
    working,
    reference,
    contractHash: () => publicContractHash(context.campaign.contract),
    hasExaminer: hasExaminerSeat(context),
    examiningSession: context.examining?.session ?? null,
  });
}

async function topUpForCompare(
  context: CampaignContext,
  bench: Bench,
  signal: AbortSignal | undefined,
): Promise<void> {
  const stopped = () => signal?.aborted === true || context.failed !== null || bench.fatal !== null;
  if (stopped()) return;
  await bench.practising;
  if (stopped()) return;
  const probe = async () => {
    const reading = actionTurn(context);
    const { decided } = reading;
    if (decided.move === "end" || (decided.move === "compare" && decided.id !== undefined)) return null;
    return { ...reading, named: await comparedOf(context, bench, reading.turn, decided) };
  };
  let checked = await probe();
  if (checked === null) return;
  const writing = context.examining;
  if (
    writing !== null &&
    writing !== undefined &&
    ("needsTasks" in checked.named ||
      needsStarterCheck(checked.turn.events) ||
      checked.decided.move === "examine" ||
      !("refused" in checked.named) ||
      poolOf(checked.turn.events).frontier.length <
        poweredFloor(checked.turn.plan.wanted.level, checked.turn.plan.wanted.target))
  ) {
    await awaitExam(context, bench, writing);
    if (stopped()) return;
    checked = await probe();
    if (checked === null) return;
  }
  for (let pass = 0; pass < 2; pass += 1) {
    if (
      !hasExaminerSeat(context) ||
      (context.examining !== null && context.examining !== undefined) ||
      context.used + 1 >= context.maxMoves ||
      boundedPause(checked.turn.events, context.began)
    ) {
      return;
    }
    const { turn, named } = checked;
    const floor = poweredFloor(turn.plan.wanted.level, turn.plan.wanted.target);
    const beforeFrontier = new Set(poolOf(turn.events).frontier);
    const wantsMore =
      "needsTasks" in named ||
      pendingSignals(turn.events).some(({ kind }) => kind === "tasks") ||
      (!("refused" in named) &&
        supplyRun(turn.events, turn.plan) < turn.plan.patience &&
        beforeFrontier.size < floor);
    if (!wantsMore) return;
    await startBackgroundExaminer(context, bench, signal);
    const started = activeExam(context);
    if (started !== null) await awaitExam(context, bench, started);
    if (stopped()) return;
    checked = await probe();
    if (checked === null) return;
    const afterFrontier = poolOf(checked.turn.events).frontier;
    const added = afterFrontier.some((version) => !beforeFrontier.has(version));
    const crashed =
      started !== null &&
      eventsOf(checked.turn.events, "exam.finished").findLast(
        ({ event: { data } }) => data.session === started.session,
      )?.event.data.ended === "crashed" &&
      crashedRun(checked.turn.events).count < CRASHES_IN_A_ROW;
    if ((!added && !crashed) || (afterFrontier.length >= floor && !("needsTasks" in checked.named))) {
      return;
    }
  }
}

function practiceWaitNotice(
  before: readonly LogEvent[],
  after: readonly LogEvent[],
  currentDigest?: string | null,
): string | null {
  const afterDone = endedSolves(practiceRan(after));
  const drained = afterDone.length - endedSolves(practiceRan(before)).length;
  const releasedAfter = taskSets(after).released.length;
  const newTasks = needsStarterCheck(after) ? 0 : releasedAfter - taskSets(before).released.length;
  if (drained <= 0 && newTasks <= 0) return null;
  const untried =
    drained > 0 &&
    isString(currentDigest) &&
    currentDigest !== "" &&
    !afterDone.some(
      ({ under, ending }) => under.harness === currentDigest && ending?.outcome !== "non-result",
    )
      ? " Current harness/ bytes have 0 practice solves; practise them before calling compare again."
      : "";
  if (drained > 0 && newTasks > 0) {
    return `In-flight practice solves finished and ${plural(newTasks, "new practice task")} entered practice/ (${String(releasedAfter)} total) while compare waited.${untried} Review them or call compare again to measure harness/ as it stands.`;
  }
  if (drained > 0) {
    return `In-flight practice solves finished while compare waited.${untried} Review their results or call compare again to measure harness/ as it stands.`;
  }
  return `Examiner finished a batch and released ${plural(newTasks, "new practice task")} into practice/ (${String(releasedAfter)} total). Inspect or practise on them, or call compare again to measure harness/ as it stands.`;
}

async function applyPendingPromotions(context: CampaignContext, bench: Bench): Promise<string[]> {
  const canSettle = (m: ScheduledAction): m is Extract<ScheduledAction, { move: "promote" | "revert" }> =>
    (m.move === "promote" || m.move === "revert") && context.used < context.maxMoves;
  const { decided } = actionTurn(context);
  if (!canSettle(decided)) return [];
  if (decided.move === "promote" && context.opening.attended) {
    console.log(awaitsOperator(context.values.name ?? "", decided.harness));
    return [];
  }
  if (context.examining !== null && context.examining !== undefined)
    await awaitExam(context, bench, context.examining);
  const owed = actionTurn(context).decided;
  if (!canSettle(owed)) return [];
  context.used += 1;
  if (owed.move === "revert") {
    revertMade(context.log, owed);
    await refreshCampaign(context, bench);
    return [
      `The starter comparison did not confirm the promoted reference, so the host reverted the campaign's reference to ${short(owed.harness)}.`,
    ];
  }
  await promoteMade(context.log, owed);
  await refreshCampaign(context, bench);
  return [
    `Harness ${short(owed.harness)} read a step against the reference, and the host has made it the campaign's reference.`,
  ];
}

async function settleCompare(
  context: CampaignContext,
  bench: Bench,
  session: string,
  note: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  const events = read(context.log, COMPARE_SKIP);
  const step = campaignOf(events).steps.findLast((each) => each.id === session);
  const tallied = formatComparisonHistory(step === undefined ? [] : [step]).length > 0;
  const starterRead = starterReads(events).find((each) => each.session === session);
  const armErrors = comparisonToolErrors(events, session);
  const fmtArm = ({ errors, calls }: { readonly errors: number; readonly calls: number }) =>
    calls === 0
      ? "0/0"
      : `${String(errors)}/${String(calls)} (${String(Math.round((100 * errors) / calls))}%)`;
  const promoted = await applyPendingPromotions(context, bench);
  const ablated =
    actionTurn(context).decided.move !== "end" && checkAblationPause(context.log, context.values) !== null;
  let examNote: string | null = null;
  if (ablated) {
    if (context.examining !== null && context.examining !== undefined)
      await awaitExam(context, bench, context.examining);
    bench.halt.abort();
  } else {
    await releasePendingPractice(context, `comparison ${session} reported`, bench);
    await refreshCampaign(context, bench);
    if (
      !bench.halt.signal.aborted &&
      (context.examining === null || context.examining === undefined) &&
      actionTurn(context).decided.move === "examine"
    ) {
      examNote = await startBackgroundExaminer(context, bench, signal);
    }
  }
  const started = eventsOf(events, "comparison.started").findLast(
    ({ event }) => event.data.session === session,
  )?.event.data;
  const [comparedDigest, comparedRef] = [asString(started?.fresh), asString(started?.old)];
  const highErr =
    isHighToolErrorRate(armErrors.reference.errors, armErrors.reference.calls) ||
    isHighToolErrorRate(armErrors.candidate.errors, armErrors.candidate.calls);
  return [
    comparedDigest === null
      ? null
      : `Compared harness ${short(comparedDigest)} (${exactPracticeSummary(events, comparedDigest, comparedRef, bench.faulty)}).`,
    tallied ? null : "The comparison has no tally yet.",
    starterRead === undefined ? null : `Starter split (aggregate): ${cohortSplitSummary(starterRead)}.`,
    comparedDigest === null
      ? null
      : comparisonProgramUsage(events, session, comparedDigest, context.campaign.states),
    highErr
      ? `Solver tool-call errors (aggregate): reference ${fmtArm(armErrors.reference)}, candidate ${fmtArm(armErrors.candidate)}.`
      : null,
    note || null,
    ...promoted,
    examNote,
  ]
    .filter(isString)
    .join("\n");
}

async function runCompare(
  context: CampaignContext,
  bench: Bench,
  signal: AbortSignal | undefined,
): Promise<ReturnType<typeof text>> {
  const halt = (message: string) => {
    bench.halt.abort();
    return text(message);
  };
  const aborted = () => signal?.aborted === true;
  if (aborted()) return text("The campaign has been stopped by the host.");
  const beforeCompare = read(context.log, TRACE_KINDS);
  await bench.within(async () => {
    await topUpForCompare(context, bench, signal);
    await bench.practising;
  });
  if (bench.fatal !== null) return text(PRACTICE_FAULT);
  const done = Promise.withResolvers<void>();
  const previous = context.releasing;
  context.releasing = done.promise;
  let unlocked = false;
  const unlock = () => {
    if (!unlocked) {
      unlocked = true;
      done.resolve();
    }
  };
  if (previous !== undefined) await bench.within(() => previous);
  try {
    if (context.failed !== null) return text("The campaign has been stopped by the host.");
    const { host } = context.seats;
    await waitPaused(context.log, context.began, context.campaign.limits.wallSeconds, {
      host,
      signal,
      within: (work) => bench.within(work),
    });
    if (aborted()) return text("The campaign has been stopped by the host.");
    if (boundedPause(read(context.log), context.began)) {
      return halt("The campaign reached its operator pause point; no further action may start.");
    }
    const { turn, decided } = actionTurn(context);
    if (decided.move === "end") {
      return halt(`The campaign is at its ${decided.ending} gate; no action may start.`);
    }
    const drainedPractice =
      endedSolves(practiceRan(turn.events)).length > endedSolves(practiceRan(beforeCompare)).length;
    const nowDigest = drainedPractice ? await harnessNow(bench) : null;
    const waitingNotice = practiceWaitNotice(
      beforeCompare,
      turn.events,
      nowDigest instanceof Error ? null : nowDigest,
    );
    if (waitingNotice !== null) return text(waitingNotice);
    if (pendingSignals(turn.events).some(({ kind }) => kind === "tasks")) {
      return text("Other tasks are requested before another comparison, and none could be written.");
    }
    let begun: number | null = null;
    const begin = (made: JsonObject) => {
      begun = read(context.log).length + 1;
      context.used += 1;
      const named = decided.move === "compare";
      moved(
        context.log,
        { move: "compare", code: named ? decided.code : LED, why: named ? decided.why : CHOSE },
        made,
      );
    };
    return await bench.within(async () => {
      try {
        const named = await comparedOf(context, bench, turn, decided);
        if ("refused" in named) return text(named.refused);
        const built = comparisonOf(named.move, turn);
        if (named.froze !== undefined) {
          append(context.log, "build.checkpoint", { session: bench.request.id, harness: named.froze });
        }
        await runCheckpoint({
          ...built,
          campaign: context.campaign,
          setting: settingFor(context, turn.events),
          seated: context.held,
          kill: signal,
          admitted: () => begin({ ...built.moved, code: named.move.code, why: named.move.why }),
        });
        unlock();
        await waitCrashed(context.log, host);
        return text(await settleCompare(context, bench, built.session, named.note, signal));
      } catch (error) {
        if (await waitOut(context.log, error, host?.sleep)) {
          return text(
            "The provider's limit ended the compare action, and the host has waited it out: call compare again.",
          );
        }
        if (begun === null || read(context.log).length <= begun) {
          return text(
            error instanceof Refused
              ? `The host refused the compare action: ${error.message}`
              : "The host refused the compare action; choose another action.",
          );
        }
        context.failed = { move: "compare", why: errorMessage(error) };
        bench.halt.abort();
        return text("The host could not complete the compare action. The campaign has been stopped.");
      }
    });
  } finally {
    unlock();
  }
}

export function campaignTools(
  context: CampaignContext,
  opening: "starts-examiner" | "starts-nothing" = "starts-nothing",
): NonNullable<BuildRequest["campaign"]> {
  return (bench) => {
    const compare = endingWith(
      tool({
        name: "compare",
        description:
          "Freeze harness/ and compare it against the current reference on fresh held-out solves. A step advances the reference harness. The host automatically tops up tasks, runs any owed post-promotion starter confirmation, and releases practice tasks.",
        parameters: Type.Object({}),
        execute: async (_args, _api, execution) => runCompare(context, bench, execution.abortSignal),
      }),
      () => statusOf(context, bench, true),
    );
    return {
      start: async () =>
        opening === "starts-examiner"
          ? ((await startBackgroundExaminer(context, bench, undefined)) ?? "")
          : "",
      tools: [compare],
      hook: (omitBudget = false) => statusOf(context, bench, omitBudget),
      halts: () => {
        halted(context, bench);
      },
      closing: async () => {
        if (context.examining !== null && context.examining !== undefined)
          await awaitExam(context, bench, context.examining);
        await context.examiner?.close();
      },
      unmeasured: async (digest) => {
        const reference = (await resolveCheckpoint(context.campaign, "--reference", PROMOTED)).digest;
        const { decided } = actionTurn(context);
        if (decided.move === "end" || (decided.move === "examine" && decided.code === "no-room")) {
          return null;
        }
        if (digest === reference) {
          return lastPromoted(read(context.log, TRACE_KINDS)) === digest
            ? "harness/ is the harness last promoted, and no step past it has been tried."
            : null;
        }
        if (readAgainst(read(context.log, TRACE_KINDS), digest, reference)) return null;
        const writing = context.examining?.session;
        return `No comparison has read harness/ as it stands against the reference, and finish leaves it unmeasured.${writing === undefined ? "" : ` Examiner session ${writing} is still writing tasks beside this conversation, and finish waits for it to end.`}`;
      },
    };
  };
}

function minutesFrom(from: string | undefined, to = new Date().toISOString()): string {
  const minutes =
    from === undefined ? 0 : Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 60_000));
  return plural(minutes, "minute");
}

function examinedLines(events: readonly LogEvent[], writing: string | undefined, now?: string): string[] {
  const begun = events.findLast(
    ({ kind, data }) => kind === MOVED && data.move === "examine" && isString(data.session),
  )?.data.session;
  if (!isString(begun)) return [];
  const ended = events.findLast(({ kind, data }) => kind === "exam.finished" && data.session === begun)?.data;
  if (begun === writing || ended === undefined) {
    const started = events.findIndex(({ kind, data }) => kind === "exam.started" && data.session === begun);
    const admitted = events.filter(
      ({ kind, data }, index) => index > started && kind === "task.gate" && heldAtGate(data.outcome),
    );
    const held = plural(started === -1 ? 0 : admitted.length, "task");
    return [
      begun === writing
        ? `Examiner session ${begun} is writing beside this conversation, ${minutesFrom(events[started]?.at, now)}, and has had ${held} admitted so far.`
        : `Examiner session ${begun} stopped with the run of the campaign that began it, and had ${held} admitted.`,
    ];
  }
  const said = EXAMINED_LABELS.get(isString(ended.ended) ? ended.ended : "") ?? "ended at its limits";
  return [
    `Examiner session ${begun} ${said}, and had ${plural(Array.isArray(ended.held) ? ended.held.length : 0, "task")} admitted.`,
  ];
}

function lastSolveAt(events: readonly LogEvent[], id: string, fallbackAt: number): number {
  const own = solvesIn(events).filter(({ start }) => start.comparison === id);
  return Math.max(fallbackAt, ...own.map(({ started, finished }) => finished ?? started));
}

function spentLines({ events }: Pick<Turn, "events">): string[] {
  const last = comparisonsOf(events).at(-1);
  const { sinceStep } = stopRule(events);
  const { count } = crashedRun(events);
  return [
    ...(last === undefined
      ? []
      : [
          `Comparison ${last.id} ${last.reported === null ? "has run" : "took"} ${minutesFrom(events[last.at]?.at, events[last.reported ?? lastSolveAt(events, last.id, last.at)]?.at)} and billed ${billedParts(events, last.id).comparison.toFixed(2)} dollars.`,
        ]),
    `Moves without a gain since the last step: ${String(sinceStep)} of the patience's ${String(maxStalledRoundsOf(events))}. A move here is a candidate harness compared with room left to gain, counted once however often it is compared, or a revert since the last promotion.`,
    ...(count === 0
      ? []
      : [
          `Sessions the provider failed in a row: ${String(count)} of the ${String(CRASHES_IN_A_ROW)} that end the campaign.`,
        ]),
  ];
}

function firstFacts({ practice, wanted }: Turn["plan"], released: number): string {
  if (practice === null) return "";
  const more =
    released > 0 && released < practice
      ? `, and another only while more than ${String(poweredFloor(wanted.level, wanted.target))} tasks stay held out`
      : "";
  return ` Released for practice: ${String(released)} of the ${plural(practice, "task")} the campaign names${more}.`;
}

function deliverableNotice(events: readonly LogEvent[]): string | null {
  const draft = draftOf(events);
  if (draft === null || !isString(draft.domain) || draft.answerFormat !== undefined) return null;
  const practiceIds = new Set(practiceRan(events).map(({ id }) => id));
  const { verdicts, withFiles } = deliverablesSummary(events, practiceIds);
  if (verdicts === 0 || withFiles > 0) return null;
  return `Deliverables: drafted exam expects files, but 0 of ${plural(verdicts, "practice verdict")} captured deliverables.`;
}

export function formatCampaignStatus(
  turn: Pick<Turn, "events" | "plan">,
  writing: string | undefined,
  now?: string,
  omitBudget = false,
): string {
  const pool = poolOf(turn.events);
  const frontier = pool.frontier.length;
  const tallies = formatComparisonHistory(campaignOf(turn.events).steps);
  const idle = idleOf(turn.events) - 1;
  const starterNotice =
    writing === undefined && needsStarterCheck(turn.events)
      ? "Promoted reference awaits its starter comparison on post-promotion tasks (run first by the next compare)."
      : null;
  const thinPool =
    writing === undefined && starterNotice === null && isUnderpoweredPool(frontier, turn.plan.wanted.target)
      ? `Scorable frontier pool is thin (${plural(frontier, "task")}); Examiner tops it up automatically.`
      : null;
  const headroom =
    writing === undefined && starterNotice === null && thinPool === null
      ? headroomStatus(turn.events)
      : "open";
  const lowHeadroom =
    headroom === "open"
      ? null
      : headroom === "unsolvable"
        ? "Last comparison produced no valid answer on either harness; Examiner writes replacement tasks automatically."
        : "Last comparison left too little scoring headroom for the reference; Examiner writes fresh tasks automatically.";
  const missingFiles = deliverableNotice(turn.events);
  return [
    `Campaign facts: ${plural(pool.held, "held-out task")}, ${plural(pool.released, "practice task")}.`,
    ...(starterNotice === null ? [] : [starterNotice]),
    ...(thinPool === null ? [] : [thinPool]),
    ...(lowHeadroom === null ? [] : [lowHeadroom]),
    ...(missingFiles === null ? [] : [missingFiles]),
    ...(turn.plan.left === null || omitBudget
      ? []
      : [
          `Campaign budget: ${turn.plan.left.dollars.toFixed(2)} dollars left; ${String(turn.plan.left.reserve)} reserved for a solve.`,
        ]),
    tallies.length === 0
      ? `No comparison has a tally yet.${firstFacts(turn.plan, pool.released)}`
      : `${plural(tallies.length, "comparison")} with a tally; the last:\n${tallies.at(-1) ?? ""}`,
    ...examinedLines(turn.events, writing, now),
    ...spentLines(turn),
    ...(idle < 1
      ? []
      : [
          idle === 1
            ? "The conversation before this one made no campaign move."
            : `The ${String(idle)} conversations before this one made no campaign move.`,
        ]),
  ].join("\n");
}
