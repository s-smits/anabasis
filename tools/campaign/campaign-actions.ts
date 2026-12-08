import { Type } from "typebox";
import { type AgentTool, textsOf } from "#src/agent/session.ts";
import { formatComparisonHistory } from "#src/builder/past.ts";
import { type BuildRequest, layPractice } from "#src/builder/session.ts";
import { seedSavedHarnesses, snapshot } from "#src/builder/store.ts";
import { type Bench, endingWith, PRACTICE_FAULT, waitTool } from "#src/builder/tools.ts";
import { Refused, stopRule } from "#src/campaign/admission.ts";
import { originSplitSummary, starterOwed, starterReads } from "#src/campaign/climb.ts";
import { type ScheduledAction, short } from "#src/campaign/move.ts";
import type { Opening } from "#src/campaign/opening.ts";
import { CRASHES_IN_A_ROW, nextAction, practiceDue, supplyRun } from "#src/campaign/scheduler.ts";
import { boundedPause, pendingSignals } from "#src/campaign/signal.ts";
import { comparisonsOf, crashedRun } from "#src/campaign/state.ts";
import { campaignOf } from "#src/campaign/summary.ts";
import { draftExpectsDeliverables } from "#src/examiner/draft.ts";
import { conversing, type Examined, examine } from "#src/examiner/session.ts";
import { openHarness } from "#src/harness/open.ts";
import { contractHash } from "#src/kernel/contract.ts";
import { append, CALL_KINDS, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { isUnderpoweredPool, poweredFloor } from "#src/kernel/size.ts";
import { billedParts } from "#src/kernel/meter.ts";
import { patienceOf, poolOf, promoted as lastPromoted } from "#src/kernel/reports.ts";
import { deliverablesSummary, practiceRan, solvesIn } from "#src/kernel/solves.ts";
import { heldAtGate, taskSets } from "#src/kernel/task.ts";
import { comparisonToolErrors, isHighToolErrorRate } from "#src/kernel/trace.ts";
import { isString, type JsonObject } from "#src/meta/json-shape.ts";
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
  MOVED,
  moved,
  nextId,
  opened,
  prepared,
  promoteMade,
  readAgainst,
  revertMade,
  type Seats,
  selectComparison,
  type Turn,
  turnOf,
  type Values,
  waitCrashed,
  waitPaused,
} from "./campaign-terms.ts";
import { type Campaign, runCheckpoint, type Seated, solved } from "./round.ts";

type ActionMove = "examine" | "compare";
type Compare = Extract<ScheduledAction, { move: "compare" }>;
type Outcome = { readonly said: string } | { readonly refused: string };
type ActionRun = (
  turn: Turn,
  decided: ScheduledAction,
  begin: (named: JsonObject) => void,
  signal: AbortSignal | undefined,
  unlock: () => void,
) => Promise<Outcome>;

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

async function awaitExam(context: CampaignContext, bench: Bench, writing: { readonly done: Promise<void> }) {
  context.awaitingExam = (context.awaitingExam ?? 0) + 1;
  try {
    await bench.within(() => writing.done);
  } finally {
    context.awaitingExam = Math.max(0, (context.awaitingExam ?? 1) - 1);
  }
}

const settingFor = (context: CampaignContext, events: readonly LogEvent[]): AskedSetting =>
  context.setting ?? settingAsked(context.values, recordedSetting(events));

async function refreshCampaign(context: CampaignContext, bench: Bench): Promise<void> {
  const { campaign } = context;
  const packages = campaign.packages();
  const events = read(campaign.log, TRACE_KINDS);
  bench.tasks = taskSets(events).released.flatMap((version) => {
    const task = packages.get(version);
    return task === undefined ? [] : [{ version, task: publicView(task) }];
  });
  layPractice(bench.home, bench.tasks);
  const { dir } = await resolveCheckpoint(campaign, "--reference", PROMOTED);
  bench.reference = { dir, harness: await openHarness(dir) };
  seedSavedHarnesses(bench.home, bench.request.states, events, bench.parent);
}

function actionTurn(context: CampaignContext) {
  let turn = turnOf(context);
  const words = pendingSignals(turn.events).filter(({ word }) => word === "budget");
  if (words.length > 0) {
    context.opening = opened(context.log, context.values, context.paid, words);
    turn = turnOf(context);
  }
  return { turn, decided: nextAction(turn.events, turn.plan) };
}

function actionTool(context: CampaignContext, bench: Bench, move: ActionMove, run: ActionRun): AgentTool {
  return tool({
    name: move,
    description: {
      examine:
        "Ask a separate Examiner to write tasks under the fixed exam. It returns at once and writes beside you while you edit and practise, growing a thin frontier pool without waiting; the campaign's facts say how many of its tasks the gate has admitted. A comparison is won on tasks the reference fails in some solve, or where the objective tells two valid answers apart.",
      compare:
        "Freeze harness/ and compare it with the current reference on fresh held-out solves, also while an Examiner session writes: tasks it holds out later join the next comparison. Where a comparison began and has not reported, it goes on under its original terms. Where the host owes the starter comparison that follows a promotion, this call runs that instead and harness/ is compared at the next one. A comparison that reads a step against the reference promotes the harness it froze. When fresh tasks are needed before comparing (after a promotion, a thin pool, or high overlap with the prior no-step), it waits for any running Examiner session or wakes one first.",
    }[move],
    parameters: Type.Object({}),
    execute: async (_args, _api, execution) => runAction(context, bench, move, run, execution.abortSignal),
  });
}

const COMPARE_SKIP = new Set([...CALL_KINDS].filter((kind) => kind !== "solve.call"));

async function runAction(
  context: CampaignContext,
  bench: Bench,
  move: ActionMove,
  run: ActionRun,
  signal: AbortSignal | undefined,
): Promise<ReturnType<typeof text>> {
  const label = move.replaceAll("_", " ");
  const halt = (message: string) => {
    bench.halt.abort();
    return text(message);
  };
  const aborted = () => signal?.aborted === true;
  if (aborted()) return text("The campaign has been stopped by the host.");
  const writing = context.examining;
  if (move === "examine" && writing != null) {
    return text(`Examiner session ${writing.session} is still writing.`);
  }
  if (move === "compare") await bench.practising;
  if (bench.fatal !== null) return text(PRACTICE_FAULT);
  let unlock = () => {};
  if (move === "compare") {
    const done = Promise.withResolvers<void>();
    const previous = context.releasing;
    context.releasing = done.promise;
    unlock = () => done.resolve();
    if (previous !== undefined) await bench.within(() => previous);
  }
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
    if (move !== "examine" && pendingSignals(turn.events).some(({ word }) => word === "tasks")) {
      return text("Other tasks are to be written before another action: examine does that.");
    }
    const named = decided.move === move;
    let begun: number | null = null;
    const begin = (made: JsonObject) => {
      begun = read(context.log).length + 1;
      context.used += 1;
      moved(context.log, { move, code: named ? decided.code : LED, why: named ? decided.why : CHOSE }, made);
    };
    return await bench.within(async () => {
      try {
        const outcome = await run(turn, decided, begin, signal, unlock);
        if ("refused" in outcome) return text(outcome.refused);
        await waitCrashed(context.log, host);
        return text(outcome.said);
      } catch (error) {
        if (await waitOut(context.log, error, host?.sleep)) {
          return text(
            `The provider's limit ended the ${label} action, and the host has waited it out: call ${move} again.`,
          );
        }
        if (begun === null || read(context.log).length <= begun) {
          return text(
            error instanceof Refused
              ? `The host refused the ${label} action: ${error.message}`
              : `The host refused the ${label} action; choose another action.`,
          );
        }
        context.failed = { move, why: errorMessage(error) };
        bench.halt.abort();
        return text(`The host could not complete the ${label} action. The campaign has been stopped.`);
      }
    });
  } finally {
    unlock();
  }
}

const examineAction =
  (context: CampaignContext, bench: Bench): ActionRun =>
  async (turn, decided, begin) => {
    if (starterOwed(turn.events) && decided.move === "compare" && decided.fresh === "starter") {
      return {
        refused:
          "The promoted reference already holds enough post-promotion tasks for its owed starter comparison; call compare to run it.",
      };
    }
    const { seats } = context;
    if (seats.seated !== solved && seats.examine === undefined) {
      return { refused: "This campaign has no Examiner seat, so the host cannot write more tasks." };
    }
    const launchPass = (
      passTurn: Turn,
      passDecided: ScheduledAction,
      passBegin: (named: JsonObject) => void,
    ) => {
      const session = nextId(passTurn.events, "x");
      const run = examinerRun(passTurn, session, "write");
      passBegin({
        session,
        ...keyIfDefined(
          "answers",
          passDecided.move === "examine" && passDecided.answers ? [...passDecided.answers] : undefined,
        ),
      });
      const { promise: onRecord, resolve } = Promise.withResolvers<void>();
      const examiner = context.examiner ?? conversing(seats.examine ?? examine);
      context.examiner = examiner;
      const work = runExamine({
        campaign: context.campaign,
        setting: settingFor(context, passTurn.events),
        id: session,
        examiner: run.examiner,
        tasks: run.tasks,
        session: (request, wall) => examiner.session({ ...request, opened: resolve }, wall),
        kill: AbortSignal.any([
          bench.halt.signal,
          ...(bench.request.kill === undefined ? [] : [bench.request.kill]),
        ]),
      }).then(() => refreshCampaign(context, bench));
      return { session, run, work, onRecord };
    };
    let heldBefore = new Set(taskSets(turn.events).held);
    const first = launchPass(turn, decided, begin);
    await Promise.race([first.work, first.onRecord]);
    const done = first.work
      .then(async () => {
        let lastSession = first.session;
        for (;;) {
          halted(context, bench);
          await waitCrashed(context.log, context.seats.host);
          if (context.failed !== null || bench.halt.signal.aborted || context.used >= context.maxMoves) break;
          const current = actionTurn(context);
          const nowHeld = taskSets(current.turn.events).held;
          const added = nowHeld.some((version) => !heldBefore.has(version));
          if (
            !added ||
            boundedPause(current.turn.events, context.began) ||
            !starterOwed(current.turn.events) ||
            current.decided.move !== "examine"
          ) {
            break;
          }
          heldBefore = new Set(nowHeld);
          const next = launchPass(current.turn, current.decided, (made) => {
            context.used += 1;
            moved(
              context.log,
              { move: "examine", code: current.decided.code, why: current.decided.why },
              made,
            );
          });
          lastSession = next.session;
          await next.work;
        }
        await releasePendingPractice(
          context,
          `Examiner session ${lastSession} beside the conversation ended`,
          bench,
        );
      })
      .catch(async (error: unknown) => {
        if (await waitOut(context.log, error, context.seats.host?.sleep)) return;
        context.failed = { move: "examine", why: errorMessage(error) };
        bench.halt.abort();
      })
      .then(async () => {
        context.examining = null;
        if ((context.awaitingExam ?? 0) === 0 && context.failed === null && !bench.halt.signal.aborted) {
          await bench.steer(`Background Examiner finished:\n${statusOf(context, bench)}`);
        }
      });
    context.examining = { session: first.session, done };
    return {
      said: `Examiner session ${first.session} is writing tasks beside this conversation${first.run.tasks === undefined ? "" : `, and stops once it holds ${plural(first.run.tasks, "task")}`}${starterOwed(turn.events) ? "; a compare waits for this session to end. Once the owed starter comparison confirms, the host releases any practice owed." : ". Once it ends the host releases any practice owed since the last reading."}`,
    };
  };

export function releasePendingPractice(
  context: CampaignContext,
  cause: string,
  bench?: Bench,
): Promise<boolean> {
  const release = Promise.resolve(context.releasing).then(() => releaseOnce(context, cause, bench));
  context.releasing = release.then(
    () => {},
    () => {},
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
  const due = practiceDue(turn.events, turn.plan.practice, turn.plan.wanted.level, turn.plan.wanted.target);
  if (due === null) return false;
  if ((await prepared(context, due.to, comparing)) !== 0) throw new Error("the practice release was refused");
  if (bench !== undefined) await refreshCampaign(context, bench);
  if (taskSets(read(context.log, TRACE_KINDS)).released.length === before) return false;
  context.used += 1;
  moved(context.log, {
    move: "prepare",
    code: "practice",
    why: `${due.said}, and ${cause}: the host releases the practice owed`,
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
    contractHash: () => contractHash(context.campaign.contract),
    hasExaminer: context.seats.seated === solved || context.seats.examine !== undefined,
    examiningSession: context.examining?.session ?? null,
  });
}

async function topUpForCompare(
  context: CampaignContext,
  bench: Bench,
  examineRun: ActionRun,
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
    writing != null &&
    ("needsTasks" in checked.named ||
      starterOwed(checked.turn.events) ||
      poolOf(checked.turn.events).frontier.length <
        poweredFloor(checked.turn.plan.wanted.level, checked.turn.plan.wanted.target))
  ) {
    await awaitExam(context, bench, writing);
    if (stopped()) return;
    checked = await probe();
    if (checked === null) return;
  }
  const hasExaminer = context.seats.seated === solved || context.seats.examine !== undefined;
  if (
    !hasExaminer ||
    context.examining != null ||
    context.used + 1 >= context.maxMoves ||
    boundedPause(checked.turn.events, context.began)
  ) {
    return;
  }
  const { turn, named } = checked;
  const wantsMore =
    "needsTasks" in named ||
    pendingSignals(turn.events).some(({ word }) => word === "tasks") ||
    (!("refused" in named) &&
      supplyRun(turn.events, turn.plan) < turn.plan.patience &&
      poolOf(turn.events).frontier.length < poweredFloor(turn.plan.wanted.level, turn.plan.wanted.target));
  if (!wantsMore) return;
  await runAction(context, bench, "examine", examineRun, signal);
  const started = context.examining;
  if (started != null) await awaitExam(context, bench, started);
}

const compareTool = (context: CampaignContext, bench: Bench, examineRun: ActionRun): AgentTool => {
  const base = actionTool(context, bench, "compare", async (turn, decided, begin, signal, unlock) => {
    const named = await comparedOf(context, bench, turn, decided);
    if ("refused" in named) return named;
    const built = comparisonOf(named.move, turn);
    const { session } = built;
    if (named.froze !== undefined) {
      append(context.log, "build.checkpoint", { session: bench.request.id, harness: named.froze });
    }
    await runCheckpoint({
      ...built,
      campaign: context.campaign,
      setting: settingFor(context, turn.events),
      seated: context.held,
      kill: signal,
      admitted: () =>
        begin({
          ...built.moved,
          code: named.move.code,
          why: named.move.why,
        }),
    });
    unlock();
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
    if (ablated) {
      if (context.examining != null) await awaitExam(context, bench, context.examining);
      bench.halt.abort();
    } else if (promoted.length === 0) {
      await releasePendingPractice(context, `comparison ${session} reported`, bench);
    }
    return {
      said: [
        ...(tallied ? [] : ["The comparison has no tally yet."]),
        ...(starterRead === undefined
          ? []
          : [`Starter split (aggregate): ${originSplitSummary(starterRead)}.`]),
        ...(isHighToolErrorRate(armErrors.reference.errors, armErrors.reference.calls) ||
        isHighToolErrorRate(armErrors.candidate.errors, armErrors.candidate.calls)
          ? [
              `Solver tool-call errors (aggregate): reference ${fmtArm(armErrors.reference)}, candidate ${fmtArm(armErrors.candidate)}.`,
            ]
          : []),
        ...(named.note === "" ? [] : [named.note]),
        ...promoted,
      ].join("\n"),
    };
  });
  return {
    ...base,
    execute: async (args, api, execution) => {
      await topUpForCompare(context, bench, examineRun, execution.abortSignal);
      return await base.execute(args, api, execution);
    },
  };
};

async function applyPendingPromotions(context: CampaignContext, bench: Bench): Promise<string[]> {
  const canSettle = (m: ScheduledAction): m is Extract<ScheduledAction, { move: "promote" | "revert" }> =>
    (m.move === "promote" || m.move === "revert") && context.used < context.maxMoves;
  const { decided } = actionTurn(context);
  if (!canSettle(decided)) return [];
  if (decided.move === "promote" && context.opening.attended) {
    console.log(awaitsOperator(context.values.name ?? "", decided.harness));
    return [];
  }
  if (context.examining != null) await awaitExam(context, bench, context.examining);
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

function halted(context: CampaignContext, bench: Bench) {
  const reading = actionTurn(context);
  const { decided } = reading;
  const waits = decided.move === "promote" && context.opening.attended;
  if (context.used >= context.maxMoves || decided.move === "end" || decided.code === "bound" || waits) {
    bench.halt.abort();
  }
  return reading;
}

const statusOf = (context: CampaignContext, bench: Bench): string =>
  formatCampaignStatus(halted(context, bench).turn, context.examining?.session);

export function campaignTools(
  context: CampaignContext,
  opening: "starts-examiner" | "starts-nothing" = "starts-nothing",
): NonNullable<BuildRequest["campaign"]> {
  return (bench) => {
    const examineRun = examineAction(context, bench);
    const examining = actionTool(context, bench, "examine", examineRun);
    const promoting = (made: AgentTool): AgentTool => ({
      ...made,
      execute: async (args, api, execution) => {
        const before = lastPromoted(read(context.log, TRACE_KINDS));
        const result = await made.execute(args, api, execution);
        if (
          result.kind !== undefined ||
          bench.halt.signal.aborted ||
          lastPromoted(read(context.log, TRACE_KINDS)) === before ||
          context.examining != null ||
          actionTurn(context).decided.move !== "examine"
        ) {
          return result;
        }
        const started = await examining.execute({}, api, execution);
        return { ...result, output: [...(result.output ?? []), ...(started.output ?? [])] };
      },
    });
    return {
      start: async () =>
        opening === "starts-examiner"
          ? textsOf((await runAction(context, bench, "examine", examineRun, undefined)).output ?? []).join(
              "\n",
            )
          : "",
      tools: [
        ...[examining, promoting(compareTool(context, bench, examineRun))].map((made) =>
          endingWith(made, () => statusOf(context, bench)),
        ),
        waitTool(
          "Wait for the Examiner session writing beside this conversation to end, on the host's time, and return the campaign's facts; at once where none is writing.",
          async () => {
            const writing = context.examining;
            if (writing != null) await awaitExam(context, bench, writing);
            return statusOf(context, bench);
          },
        ),
        tool({
          name: "campaign_status",
          description: "Read the campaign's counts.",
          parameters: Type.Object({}),
          execute: async () => text(statusOf(context, bench)),
        }),
      ],
      hook: () => statusOf(context, bench),
      halts: () => {
        halted(context, bench);
      },
      closing: async () => {
        if (context.examining != null) await awaitExam(context, bench, context.examining);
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
    `Moves without a gain since the last step: ${String(sinceStep)} of the patience's ${String(patienceOf(events))}. A move here is a candidate harness compared with room left to gain, counted once however often it is compared, or a revert since the last promotion.`,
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
  if (!draftExpectsDeliverables(events)) return null;
  const practiceIds = new Set(practiceRan(events).map(({ id }) => id));
  const { verdicts, withFiles } = deliverablesSummary(events, practiceIds);
  if (verdicts === 0 || withFiles > 0) return null;
  return `Deliverables: drafted exam expects files, but 0 of ${plural(verdicts, "practice verdict")} captured deliverables.`;
}

export function formatCampaignStatus(
  turn: Pick<Turn, "events" | "plan">,
  writing: string | undefined,
  now?: string,
): string {
  const sets = taskSets(turn.events);
  const frontier = poolOf(turn.events).frontier.length;
  const tallies = formatComparisonHistory(campaignOf(turn.events).steps);
  const idle = idleOf(turn.events) - 1;
  const decided = writing === undefined ? nextAction(turn.events, turn.plan) : null;
  const owedStarter = decided !== null && starterOwed(turn.events) ? decided : null;
  const starterNotice =
    owedStarter === null
      ? null
      : owedStarter.move === "compare" && owedStarter.fresh === "starter"
        ? "Promoted reference owes its starter comparison on the new tasks; call compare to run it before building further."
        : owedStarter.move === "examine"
          ? "Promoted reference owes a starter comparison and still needs more post-promotion tasks; call examine before comparing."
          : null;
  const thinPool =
    writing === undefined && starterNotice === null && isUnderpoweredPool(frontier, turn.plan.wanted.target)
      ? `Scorable frontier pool is thin (${plural(frontier, "task")}); examine writes in parallel before comparing.`
      : null;
  const headroom =
    starterNotice === null && thinPool === null && decided?.move === "examine" && decided.code === "no-room"
      ? headroomStatus(turn.events)
      : "room";
  const lowHeadroom =
    headroom === "room"
      ? null
      : headroom === "too-hard"
        ? "Last comparison produced no valid answer on either harness; examine writes replacement tasks in parallel before comparing."
        : "Last comparison left too little scoring headroom for the reference; examine writes fresh tasks in parallel before comparing.";
  const missingFiles = deliverableNotice(turn.events);
  return [
    `Campaign facts: ${plural(sets.held.length, "held-out task")}, ${plural(sets.released.length, "practice task")}.`,
    ...(starterNotice === null ? [] : [starterNotice]),
    ...(thinPool === null ? [] : [thinPool]),
    ...(lowHeadroom === null ? [] : [lowHeadroom]),
    ...(missingFiles === null ? [] : [missingFiles]),
    ...(turn.plan.left == null
      ? []
      : [
          `Campaign budget: ${turn.plan.left.dollars.toFixed(2)} dollars left; ${String(turn.plan.left.reserve)} reserved for a solve.`,
        ]),
    tallies.length === 0
      ? `No comparison has a tally yet.${firstFacts(turn.plan, sets.released.length)}`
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
