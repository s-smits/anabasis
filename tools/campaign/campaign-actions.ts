import { auditPractice, practiceAdvice } from "#src/audit/practice.ts";
import { Type } from "typebox";
import { formatComparisonHistory } from "#src/builder/prompt.ts";
import { type BuildRequest, layPractice, openingFor, writeOpening } from "#src/builder/session.ts";
import {
  comparisonProgramUsage,
  exactPracticeSummary,
  seedSavedHarnesses,
  snapshot,
} from "#src/builder/store.ts";
import { type Bench, endingWith, PRACTICE_FAULT, practiceFeedback, traceTool } from "#src/builder/tools.ts";
import { Refused, stopRule } from "#src/campaign/admission.ts";
import { cohortSplitSummary, needsStarterCheck, starterReads } from "#src/campaign/climb.ts";
import { executedTasks, startOf } from "#src/campaign/comparison.ts";
import { type ScheduledAction, short } from "#src/campaign/move.ts";
import type { Opening } from "#src/campaign/opening.ts";
import { CRASHES_IN_A_ROW, nextAction, practiceDue } from "#src/campaign/scheduler.ts";
import { boundedPause, pendingSignals } from "#src/campaign/signal.ts";
import { comparisonsOf, crashedRun } from "#src/campaign/state.ts";
import { campaignOf, isTalliedComparison } from "#src/campaign/summary.ts";
import { draftOf } from "#src/examiner/draft.ts";
import { conversing, examine } from "#src/examiner/session.ts";
import { scanTaskLeaks } from "#src/harness/files.ts";
import { openHarness } from "#src/harness/open.ts";
import { publicContractHash } from "#src/kernel/contract.ts";
import {
  append,
  CALL_KINDS,
  countLogLines,
  eventsOf,
  type LogEvent,
  read,
  readCompact,
  TRACE_KINDS,
} from "#src/kernel/log.ts";
import { billedParts } from "#src/kernel/meter.ts";
import {
  canonicalFamily,
  freshIncumbent,
  maxStalledRoundsOf,
  pendingDecision,
  poolOf,
  promoted as promotedOf,
} from "#src/kernel/reports.ts";
import { isUnderpoweredPool, poweredFloor } from "#src/kernel/size.ts";
import { deliverablesSummary, ended as endedSolves, practiceRan, solvesIn } from "#src/kernel/solves.ts";
import { taskSets } from "#src/kernel/task.ts";
import { comparisonToolErrors, isHighToolErrorRate } from "#src/kernel/trace.ts";
import { asString, isString, type JsonObject, textOf } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { plural } from "#src/meta/text.ts";
import { waitOut } from "#src/solver/run.ts";
import { text, tool } from "#src/tools/answer.ts";
import { sendMessage } from "#src/tools/message.ts";
import { runExamine } from "../eval/examine.ts";
import { type AskedSetting, PROMOTED, resolveCheckpoint } from "./campaign.ts";
import {
  awaitsOperator,
  checkAblationPause,
  CHOSE,
  comparisonOf,
  examinedLine,
  examinerRun,
  headroomStatus,
  LED,
  minutesFrom,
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
import { type Campaign, packaged, releasedPractice, runCheckpoint, type Seated, solved } from "./round.ts";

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
  examining?: { session: string; readonly done: Promise<void>; awaited?: boolean } | null;
  releasing?: Promise<void>;
  reviewing?: Promise<void>;
  examiner?: ReturnType<typeof conversing>;
  queuedHints?: string[];
}

const COMPARE_SKIP = new Set([...CALL_KINDS].filter((k) => k !== "solve.call"));
const STOPPED = "The campaign has been stopped by the host.";
const hasExaminerSeat = (c: CampaignContext) => c.seats.seated === solved || c.seats.examine !== undefined;
const spent = (c: CampaignContext, b?: Bench) =>
  c.failed !== null || b?.halt.signal.aborted === true || c.used >= c.maxMoves;
const failMove = (c: CampaignContext, b: Bench, move: string, error: unknown) => {
  c.failed = { move, why: errorMessage(error) };
  b.halt.abort();
};
const ENDING_MOVES: ReadonlySet<ScheduledAction["move"]> = new Set(["end", "promote", "revert"]);
const isEndingMove = (m: ScheduledAction["move"]) => ENDING_MOVES.has(m);

function releaseView(c: CampaignContext, ev: readonly LogEvent[]) {
  const { held, released } = taskSets(ev);
  const packageOf = packaged(c.campaign);
  return {
    held,
    released,
    packageOf,
    releasedFamilies: new Set(released.map((v) => canonicalFamily(packageOf(v).family))),
  };
}

async function examEnded(c: CampaignContext, b: Bench): Promise<void> {
  const { examining } = c;
  if (examining == null) return;
  examining.awaited = true;
  c.seats.onExamWait?.();
  await b.within(() => examining.done);
}

function actionTurn(c: CampaignContext) {
  let turn = turnOf(c);
  const words = pendingSignals(turn.events).filter(({ kind }) => kind === "budget");
  if (words.length > 0) {
    c.opening = opened(c.log, c.values, c.paid, words);
    turn = turnOf(c);
  }
  return { turn, decided: nextAction(turn.events, turn.plan) };
}

function halted(c: CampaignContext, b: Bench) {
  const reading = actionTurn(c);
  const { move } = reading.decided;
  if (
    (c.used >= c.maxMoves && c.examining == null) ||
    move === "end" ||
    (move === "promote" && c.opening.attended)
  )
    b.halt.abort();
  return reading;
}

const statusOf = (c: CampaignContext, b: Bench, omit = false) =>
  formatCampaignStatus(halted(c, b).turn, c.examining?.session, undefined, omit);

async function refreshCampaign(c: CampaignContext, b: Bench): Promise<void> {
  const { campaign } = c;
  const events = readCompact(campaign.log, TRACE_KINDS);
  const tasks = releasedPractice(events, packaged(campaign));
  layPractice({ home: b.home, sharedDir: b.sharedDir, tasks }, b.tasks);
  b.tasks = tasks;
  const { dir } = await resolveCheckpoint(campaign, "--reference", PROMOTED);
  b.reference = { dir, harness: await openHarness(dir) };
  seedSavedHarnesses(b.home, b.request.states, events, b.parent);
  writeOpening(b.home, [await openingFor(b), statusOf(c, b)].filter(Boolean).join("\n\n"));
}

async function releaseSpentPractice(c: CampaignContext, b: Bench, id: string, signal?: AbortSignal) {
  if (spent(c, b) || signal?.aborted === true) return null;
  const { turn, decided } = actionTurn(c);
  const { events: ev, plan } = turn;
  if (
    !freshIncumbent(ev) ||
    isEndingMove(decided.move) ||
    boundedPause(ev, c.began) ||
    (plan.practice ?? 0) <= 0
  )
    return null;
  const reportedAt = eventsOf(ev, "comparison.reported").findLast(
    ({ event }) => event.data.session === id,
  )?.index;
  const decidedAfter = ({ kind, data }: LogEvent) =>
    kind === "build.checkpoint" ||
    kind === "comparison.started" ||
    (kind === "exam.finished" && !["crashed", "killed", "stopped"].includes(textOf(data.ended)));
  if (reportedAt === undefined || ev.slice(reportedAt + 1).some(decidedAfter)) return null;
  const { held, released, packageOf, releasedFamilies } = releaseView(c, ev);
  const heldSet = new Set(held);
  const spentTasks = executedTasks(startOf(ev, id), ev[reportedAt]?.data);
  if (!spentTasks.some((v) => heldSet.has(v) && !releasedFamilies.has(canonicalFamily(packageOf(v).family))))
    return null;
  const why = `comparison ${id} reported; consider releasing an exhausted spent family for practice or retaining families to test further before the next freeze`;
  if ((await startBackgroundExaminer(c, b, signal, why)) !== null) await examEnded(c, b);
  const totalAfter = taskSets(readCompact(c.log, TRACE_KINDS)).released.length;
  return totalAfter > released.length
    ? `Examiner released ${plural(totalAfter - released.length, "spent practice task")} into shared/practice/ (${String(totalAfter)} total).`
    : null;
}

async function practiceWaitNotice(before: readonly LogEvent[], after: readonly LogEvent[], b: Bench) {
  const total = taskSets(after).released.length;
  const rel = needsStarterCheck(after) ? 0 : total - taskSets(before).released.length;
  const updates = [
    practiceAdvice(after, "builder") && "Practice advice arrived while compare waited.",
    ...(endedSolves(practiceRan(after)).length > endedSolves(practiceRan(before)).length
      ? ["In-flight practice solves finished while compare waited.", (await practiceFeedback(b, after)).line]
      : []),
    rel > 0 &&
      `Examiner finished a batch and released ${plural(rel, "new practice task")} into shared/practice/ (${String(total)} total).`,
  ].filter(Boolean);
  return updates.length === 0
    ? null
    : [...updates, "Review the updates or call compare again to measure harness/ as it stands."].join(" ");
}

function unreleasedHintLeak(c: CampaignContext, message: string): string | null {
  const { held, released, packageOf, releasedFamilies } = releaseView(c, readCompact(c.log, TRACE_KINDS));
  const relSet = new Set(released);
  const unreleased = held.flatMap((v) => (relSet.has(v) ? [] : [{ version: v, ...packageOf(v) }]));
  const hit = scanTaskLeaks(
    [{ digest: "hint", entries: [["message", message]] }],
    unreleased,
    false,
  ).scanned[0]?.hits.find(
    ({ kind, text: m }) =>
      kind === "id" || kind === "phrase" || (kind === "family" && !releasedFamilies.has(canonicalFamily(m))),
  );
  return hit === undefined ? null : `${hit.kind} "${hit.text}"`;
}

function launchExamPass(c: CampaignContext, b: Bench, passTurn: Turn, passDec: ScheduledAction) {
  const id = nextId(passTurn.events, "x");
  const { examiner: ex, tasks } = examinerRun(passTurn, id, "write");
  const named = passDec.move === "examine";
  c.used += 1;
  moved(
    c.log,
    { move: "examine", code: named ? passDec.code : LED, why: named ? passDec.why : CHOSE },
    {
      session: id,
      ...keyIfDefined("answers", named && passDec.answers !== undefined ? [...passDec.answers] : undefined),
    },
  );
  const { promise: onRecord, resolve } = Promise.withResolvers<void>();
  const examiner = c.examiner ?? conversing(c.seats.examine ?? examine);
  c.examiner = examiner;
  c.queuedHints ??= [];
  const hints = c.queuedHints;
  hints.length = 0;
  const messaging = sendMessage({
    recipients: ["builder"],
    description:
      "Send the Builder one transferable observation grounded solely in the public contract or released practice; omit unreleased task IDs, families, traps, thresholds, answers, scores, private checks, and judge criteria. One-way only.",
    deliver: (_, message) => {
      const leak = unreleasedHintLeak(c, message);
      if (leak !== null)
        throw new Error(
          `Message names unreleased held-out ${leak}; ground it in public rules or released practice.`,
        );
      hints.push(message);
    },
  });
  const work = runExamine({
    campaign: c.campaign,
    setting: c.setting,
    id,
    examiner: ex,
    tasks,
    requireWitness: c.seats.examine === undefined,
    kill: b.request.kill === undefined ? b.halt.signal : AbortSignal.any([b.halt.signal, b.request.kill]),
    session: (req, wall) =>
      examiner.session({ ...req, opened: resolve, messaging }, wall && { ...wall, sharedDir: b.sharedDir }),
  })
    .then(async () => {
      for (const message of hints.splice(0)) {
        if (unreleasedHintLeak(c, message) === null) await b.steer(`Examiner hint (optional):\n${message}`);
      }
      return refreshCampaign(c, b);
    })
    .finally(() => {
      hints.length = 0;
    });
  return { session: id, work, onRecord, held: new Set(taskSets(passTurn.events).held) };
}

async function startBackgroundExaminer(
  c: CampaignContext,
  b: Bench,
  signal: AbortSignal | undefined,
  practiceWhy?: string,
) {
  if (!hasExaminerSeat(c) || c.examining != null || spent(c, b) || signal?.aborted === true) return null;
  const { turn, decided } = actionTurn(c);
  if (
    decided.move === "end" ||
    boundedPause(turn.events, c.began) ||
    (needsStarterCheck(turn.events) && decided.move === "compare" && decided.fresh === "starter")
  )
    return null;
  const beforeCount = countLogLines(c.log);
  let pass = launchExamPass(
    c,
    b,
    turn,
    practiceWhy === undefined ? decided : { move: "examine", code: "practice", why: practiceWhy },
  );
  try {
    await Promise.race([pass.work, pass.onRecord]);
  } catch (error) {
    if (await waitOut(c.log, error, c.seats.host?.sleep, new Date(), { exam: pass.session }))
      return "The provider's limit ended Examiner, and the host waited it out.";
    if (practiceWhy === undefined && countLogLines(c.log) <= beforeCount + 1)
      return "The host could not start Examiner.";
    failMove(c, b, "examine", error);
    return "The host could not complete Examiner. The campaign has been stopped.";
  }
  const done = (async () => {
    try {
      for (;;) {
        await pass.work;
        halted(c, b);
        await waitCrashed(c.log, c.seats.host);
        if (practiceWhy !== undefined || spent(c, b)) break;
        const cur = actionTurn(c);
        const ev = cur.turn.events;
        const prev = pass.held;
        if (
          cur.decided.move !== "examine" ||
          (!needsStarterCheck(ev) && pendingDecision(ev) === null) ||
          boundedPause(ev, c.began) ||
          taskSets(ev).held.every((v) => prev.has(v))
        )
          break;
        pass = launchExamPass(c, b, cur.turn, cur.decided);
        if (c.examining) c.examining.session = pass.session;
      }
      if (practiceWhy === undefined)
        await releasePendingPractice(c, `Examiner session ${pass.session} beside the conversation ended`, b);
    } catch (error) {
      if (await waitOut(c.log, error, c.seats.host?.sleep, new Date(), { exam: pass.session })) return;
      failMove(c, b, "examine", error);
    } finally {
      const awaited = c.examining?.awaited === true;
      c.examining = null;
      if (!awaited && c.failed === null && !b.halt.signal.aborted)
        await b.steer(`Background Examiner finished:\n${statusOf(c, b)}`);
    }
  })();
  c.examining = { session: pass.session, done };
  return `Examiner session ${pass.session} is writing tasks beside this conversation.`;
}

export function releasePendingPractice(c: CampaignContext, cause: string, b?: Bench): Promise<boolean> {
  const release = Promise.resolve(c.releasing).then(async () => {
    if (spent(c, b)) return false;
    const { turn, decided } = actionTurn(c);
    const { events: ev, plan } = turn;
    if (isEndingMove(decided.move) || boundedPause(ev, c.began)) return false;
    const before = taskSets(ev).released.length;
    const seed = publicContractHash(c.campaign.contract);
    const due = (list: readonly LogEvent[]) =>
      practiceDue(list, plan.practice, plan.wanted.level, plan.wanted.target, `${seed}:practice`);
    const sel = due(ev) === null ? null : due(read(c.log, TRACE_KINDS));
    if (sel === null) return false;
    if ((await prepared(c, sel.to, sel.picked)) !== 0) throw new Error("the practice release was refused");
    if (b !== undefined) await refreshCampaign(c, b);
    if (taskSets(readCompact(c.log, TRACE_KINDS)).released.length === before) return false;
    const why = `${sel.said}, and ${cause}: the host releases the practice owed`;
    c.used += 1;
    moved(c.log, { move: "prepare", code: "practice", why });
    return true;
  });
  const settle = () => undefined;
  c.releasing = release.then(settle, settle);
  return release;
}
async function comparedOf(
  c: CampaignContext,
  b: Bench,
  { events, plan }: Turn,
  decided: ScheduledAction,
  signal?: AbortSignal,
) {
  if (decided.move === "compare" && (decided.id !== undefined || decided.code === "decision"))
    return { move: decided, note: "" } as const;
  if (decided.code === "decision")
    return { refused: "The frozen candidate awaits newly written tasks.", needsTasks: true } as const;
  let working: string;
  try {
    working = (await snapshot(b, signal)).harness.digest;
  } catch (error) {
    return { refused: `harness/ cannot be compared: ${errorMessage(error)}` } as const;
  }
  return selectComparison({
    events,
    plan,
    decided,
    working,
    reference: b.reference.harness.digest,
    contractHash: () => publicContractHash(c.campaign.contract),
    hasExaminer: hasExaminerSeat(c),
    examiningSession: c.examining?.session ?? null,
  });
}

async function topUpForCompare(
  c: CampaignContext,
  b: Bench,
  signal: AbortSignal | undefined,
  before: readonly LogEvent[],
) {
  await b.practising;
  await c.reviewing;
  const probe = async () => {
    if (signal?.aborted === true || c.failed !== null || b.fatal !== null) return null;
    const r = actionTurn(c);
    if (r.decided.move === "end" || (r.decided.move === "compare" && r.decided.id !== undefined)) return null;
    return { ...r, named: await comparedOf(c, b, r.turn, r.decided, signal) };
  };
  if (freshIncumbent(before) && pendingDecision(before) === null) {
    await examEnded(c, b);
    const ch = await probe();
    if (ch === null || !("move" in ch.named) || ch.named.move.fresh === "starter") return;
    const notice = await practiceWaitNotice(before, ch.turn.events, b);
    if (notice !== null) return notice;
    append(c.log, "build.checkpoint", {
      session: b.request.id,
      harness: ch.named.move.fresh,
      incumbent: b.reference.harness.digest,
    });
  } else if (c.examining != null) {
    const ch = await probe();
    if (
      ch !== null &&
      ("move" in ch.named ||
        ch.named.needsTasks === true ||
        ch.decided.move === "examine" ||
        poolOf(ch.turn.events).frontier.length <
          poweredFloor(ch.turn.plan.wanted.level, ch.turn.plan.wanted.target))
    )
      await examEnded(c, b);
  }
  for (let pass = 0; pass < 2; pass += 1) {
    const ch = await probe();
    if (ch === null || c.used + 1 >= c.maxMoves) return;
    const ev0 = ch.turn.events;
    if (ch.named.needsTasks !== true && !pendingSignals(ev0).some(({ kind }) => kind === "tasks")) return;
    const frontier = poolOf(ev0).frontier;
    const started = await startBackgroundExaminer(c, b, signal);
    if (started === null) return;
    await examEnded(c, b);
    const { events } = turnOf(c);
    const ended = eventsOf(events, "exam.finished").findLast(({ index }) => index >= ev0.length)?.event.data
      .ended;
    if (ended === undefined || boundedPause(events, c.began)) return;
    if (!poolOf(events).frontier.some((v) => !frontier.includes(v))) {
      if (ended === "crashed") continue;
      if (ended === "killed" || ended === "stopped") return;
      return releaseStalledCheckpoint(c, b, signal);
    }
  }
}

function releaseStalledCheckpoint(c: CampaignContext, b: Bench, signal?: AbortSignal) {
  if (c.failed !== null || signal?.aborted === true) return;
  const { turn, decided } = actionTurn(c);
  const { events: ev, plan } = turn;
  const pending = pendingDecision(ev);
  const ready = poolOf(ev).frontier.length;
  const min = poweredFloor(plan.wanted.level, plan.wanted.target);
  if (decided.move === "end" || !freshIncumbent(ev) || pending === null || ready >= min) return;
  append(c.log, "build.checkpoint", {
    session: b.request.id,
    incumbent: pending.old,
    harness: null,
    reason: `stalled partial draw (${plural(ready, "task")} ready, need at least ${String(min)})`,
  });
  return `The host could not gather enough newly written tasks for a comparison (${plural(ready, "task")} ready, need at least ${String(min)}); the frozen candidate checkpoint has been released so you can keep editing harness/ and call compare again.`;
}

async function applyPendingPromotions(c: CampaignContext, b: Bench): Promise<string[]> {
  const canSettle = (m: ScheduledAction): m is Extract<ScheduledAction, { move: "promote" | "revert" }> =>
    (m.move === "promote" || m.move === "revert") && c.used < c.maxMoves;
  const { decided } = actionTurn(c);
  if (!canSettle(decided)) return [];
  if (decided.move === "promote" && c.opening.attended) {
    console.log(awaitsOperator(c.values.name ?? "", decided.harness));
    return [];
  }
  await examEnded(c, b);
  const owed = actionTurn(c).decided;
  if (!canSettle(owed)) return [];
  c.used += 1;
  if (owed.move === "revert") revertMade(c.log, owed);
  else await promoteMade(c.log, owed);
  await refreshCampaign(c, b);
  return [
    owed.move === "revert"
      ? `The starter comparison did not confirm the promoted reference, so the host reverted the campaign's reference to ${short(owed.harness)}. Your edits remain in harness/.`
      : `Harness ${short(owed.harness)} read a step against the reference, and the host has made it the campaign's reference.`,
  ];
}

function reviewPendingPractice(c: CampaignContext, b: Bench) {
  const { practiceReviewer: reviewer, repoRoot, otherTrees, packRoots, contract } = b.request;
  if (reviewer === undefined || spent(c, b)) return;
  const { turn, decided } = actionTurn(c);
  const { events } = turn;
  const comparison = comparisonsOf(events).at(-1);
  if (
    decided.move === "end" ||
    decided.move === "promote" ||
    boundedPause(events, c.began) ||
    comparison?.reported == null ||
    starterReads(events).some((e) => e.session === comparison.id)
  )
    return;
  const full = readCompact(c.log, null);
  const comp = comparisonsOf(full).at(-1);
  if (comp?.reported == null) return;
  c.reviewing = auditPractice({
    log: c.log,
    events: full,
    comparison: comp,
    repoRoot,
    otherTrees,
    packRoots,
    contract,
    reviewer,
    tasks: b.tasks,
    sharedDir: b.sharedDir,
    trace: traceTool(b),
    signal: b.kill,
    steer: (m) => b.steer(m),
  }).catch((error: unknown) => failMove(c, b, "build", error));
}

async function settleCompare(
  c: CampaignContext,
  b: Bench,
  id: string,
  note: string,
  signal: AbortSignal | undefined,
) {
  const ev = readCompact(c.log, COMPARE_SKIP);
  const step = campaignOf(ev).steps.findLast((e) => e.id === id);
  const tallied = isTalliedComparison(step);
  const starterRead = starterReads(ev).find((e) => e.session === id);
  const { reference: ref, candidate: cand } = comparisonToolErrors(ev, id);
  const fmt = (e: number, n: number) =>
    n === 0 ? "0/0" : `${String(e)}/${String(n)} (${String(Math.round((100 * e) / n))}%)`;
  const promoted = await applyPendingPromotions(c, b);
  let [examNote, practiceNote]: [string | null, string | null] = [null, null];
  const pauseHit =
    checkAblationPause(c.log, c.values) !== null || boundedPause(readCompact(c.log, TRACE_KINDS), c.began);
  if (actionTurn(c).decided.move !== "end" && pauseHit) {
    await examEnded(c, b);
    b.halt.abort();
  } else {
    await releasePendingPractice(c, `comparison ${id} reported`, b);
    if (tallied) practiceNote = await releaseSpentPractice(c, b, id, signal);
    await refreshCampaign(c, b);
    if (tallied && starterRead === undefined) reviewPendingPractice(c, b);
    if (actionTurn(c).decided.move === "examine") examNote = await startBackgroundExaminer(c, b, signal);
  }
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
          comparisonProgramUsage(ev, id, digest, c.campaign.states),
        ]),
    !tallied && "The comparison has no tally yet.",
    starterRead !== undefined && `Starter split (aggregate): ${cohortSplitSummary(starterRead)}.`,
    errs,
    note || null,
    ...promoted,
    practiceNote,
    examNote,
  ]
    .filter(isString)
    .join("\n");
}

async function runCompare(c: CampaignContext, b: Bench, signal: AbortSignal | undefined) {
  const aborted = () => signal?.aborted === true;
  if (aborted()) return text(STOPPED);
  const before = readCompact(c.log, TRACE_KINDS);
  const notice = await b.within(() => topUpForCompare(c, b, signal, before));
  if (notice !== undefined) return text(notice);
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
    if (boundedPause(readCompact(c.log, TRACE_KINDS), c.began)) {
      b.halt.abort();
      return text("The campaign reached its operator pause point; no further action may start.");
    }
    const { turn, decided } = actionTurn(c);
    if (decided.move === "end") {
      b.halt.abort();
      return text(`The campaign is at its ${decided.ending} gate; no action may start.`);
    }
    const waitMsg = freshIncumbent(turn.events) ? null : await practiceWaitNotice(before, turn.events, b);
    if (waitMsg !== null) return text(waitMsg);
    if (pendingSignals(turn.events).some(({ kind }) => kind === "tasks"))
      return text("Other tasks are requested before another comparison, and none could be written.");
    let begun: number | null = null;
    const begin = (made: JsonObject) => {
      begun = countLogLines(c.log) + 1;
      c.used += 1;
      const named = decided.move === "compare";
      moved(
        c.log,
        { move: "compare", code: named ? decided.code : LED, why: named ? decided.why : CHOSE },
        made,
      );
    };
    return await within(async () => {
      try {
        const named = await comparedOf(c, b, turn, decided, signal);
        if ("refused" in named) return text(named.refused);
        const built = comparisonOf(named.move, turn);
        if (named.froze !== undefined)
          append(c.log, "build.checkpoint", { session: b.request.id, harness: named.froze });
        await runCheckpoint({
          ...built,
          campaign: c.campaign,
          setting: c.setting,
          seated: c.held,
          kill: signal,
          admitted: () => begin({ ...built.moved, code: named.move.code, why: named.move.why }),
        });
        done.resolve();
        await waitCrashed(c.log, host);
        return text(await settleCompare(c, b, built.session, named.note, signal));
      } catch (error) {
        if (await waitOut(c.log, error, host?.sleep, new Date(), { build: b.request.id }))
          return text(
            "The provider's limit ended the compare action, and the host has waited it out: call compare again.",
          );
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
  return pending === "" ? "" : `Practice Auditor (optional):\n${pending}`;
}

export function campaignTools(
  c: CampaignContext,
  opening: "starts-examiner" | "starts-nothing" = "starts-nothing",
): NonNullable<BuildRequest["campaign"]> {
  return (b) => {
    let comparing = false;
    const compare = endingWith(
      tool({
        name: "compare",
        description:
          "Freeze harness/ against the incumbent. Both harnesses solve newly written tasks. One comparison decides whether the candidate replaces the incumbent.",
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
        const pending = builderAdvice(c.log);
        const last = comparisonsOf(readCompact(c.log, TRACE_KINDS)).at(-1);
        const start =
          opening === "starts-examiner"
            ? await startBackgroundExaminer(c, b, undefined)
            : last?.reported != null
              ? await releaseSpentPractice(c, b, last.id)
              : null;
        reviewPendingPractice(c, b);
        return [pending, start].filter(Boolean).join("\n\n");
      },
      tools: [compare],
      waitForProvider: (reason) =>
        b.within(() =>
          waitOut(c.log, reason, c.seats.host?.sleep, new Date(), {
            ...keyIfDefined("kill", b.kill),
            build: b.request.id,
          }),
        ),
      hook: (omit = false) => statusOf(c, b, omit),
      halts: () => {
        halted(c, b);
      },
      closing: async () => {
        const { reviewing } = c;
        if (reviewing !== undefined) await b.within(() => reviewing);
        await examEnded(c, b);
        await c.examiner?.close();
      },
      unmeasured: async (digest) => {
        const ref = (await resolveCheckpoint(c.campaign, "--reference", PROMOTED)).digest;
        const { decided } = actionTurn(c);
        if (decided.move === "end" || (decided.move === "examine" && decided.code === "no-room")) return null;
        const ev = readCompact(c.log, TRACE_KINDS);
        if (digest === ref)
          return promotedOf(ev) === digest
            ? "harness/ is the harness last promoted, and no step past it has been tried."
            : null;
        if (readAgainst(ev, digest, ref)) return null;
        const w = c.examining?.session;
        return `No comparison has read harness/ as it stands against the reference, and finish leaves it unmeasured.${w === undefined ? "" : ` Examiner session ${w} is still writing tasks beside this conversation, and finish waits for it to end.`}`;
      },
    };
  };
}

export function formatCampaignStatus(
  { events: ev, plan: { wanted, practice, left } }: Pick<Turn, "events" | "plan">,
  writing: string | undefined,
  now?: string,
  omitBudget = false,
): string {
  const pool = poolOf(ev);
  const tallies = formatComparisonHistory(campaignOf(ev).steps);
  const fresh = freshIncumbent(ev);
  const starterOwed = needsStarterCheck(ev);
  const assess = !fresh && writing === undefined && !starterOwed;
  const headroom = assess ? headroomStatus(ev) : "open";
  const draft = draftOf(ev);
  const deliv =
    draft !== null && isString(draft.domain) && draft.answerFormat === undefined
      ? deliverablesSummary(ev, new Set(practiceRan(ev).map(({ id }) => id)))
      : null;
  const firstFacts =
    practice === null
      ? ""
      : ` Released for practice: ${String(pool.released)} of the ${plural(practice, "task")} the campaign names${pool.released > 0 && pool.released < practice ? `, and another only while more than ${String(poweredFloor(wanted.level, wanted.target))} tasks stay held out` : ""}.`;
  const last = comparisonsOf(ev).at(-1);
  const elapsed = (comparison: NonNullable<typeof last>) => {
    const { id, reported, at } = comparison;
    const end = reported ?? Math.max(at, ...solvesIn(ev, ev.length, id).map((s) => s.finished ?? s.started));
    return minutesFrom(ev[at]?.at, ev[end]?.at);
  };
  const { count } = crashedRun(ev);
  return [
    `Campaign facts: ${plural(pool.held, "held-out task")}, ${plural(pool.released, "practice task")}.`,
    starterOwed &&
      "Promoted reference awaits its starter comparison on post-promotion tasks (run first by the next compare). New practice releases wait for this check.",
    assess && isUnderpoweredPool(pool.frontier.length, wanted.target)
      ? `Scorable frontier pool is thin (${plural(pool.frontier.length, "task")}); Examiner tops it up automatically.`
      : headroom !== "open" &&
        `Last comparison ${headroom === "unsolvable" ? "recorded no valid reference answer" : "left too little scoring headroom for the reference"}; Examiner writes fresh tasks automatically.`,
    deliv !== null &&
      deliv.verdicts > 0 &&
      deliv.withFiles === 0 &&
      `Deliverables: drafted exam expects files, but 0 of ${plural(deliv.verdicts, "practice verdict")} captured deliverables.`,
    left !== null &&
      !omitBudget &&
      `Campaign budget: ${left.dollars.toFixed(2)} dollars left; ${String(left.reserve)} reserved for a solve.`,
    tallies.length === 0
      ? `No comparison has a tally yet.${fresh ? "" : firstFacts}`
      : `${plural(tallies.length, "comparison")} with a tally; the last:\n${tallies.at(-1) ?? ""}`,
    examinedLine(ev, writing, now),
    last &&
      `Comparison ${last.id} ${last.reported === null ? "has run" : "took"} ${elapsed(last)} and billed ${billedParts(ev, last.id).comparison.toFixed(2)} dollars.`,
    `Moves without a gain since the last step: ${String(stopRule(ev).sinceStep)} of the patience's ${String(maxStalledRoundsOf(ev))}. A move here is a candidate harness compared with room left to gain, counted once however often it is compared, or a revert since the last promotion.`,
    count > 0 &&
      `Sessions the provider failed in a row: ${String(count)} of the ${String(CRASHES_IN_A_ROW)} that end the campaign.`,
  ]
    .filter(isString)
    .join("\n");
}
