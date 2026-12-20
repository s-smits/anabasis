import { unadmitted } from "../kernel/acceptance.ts";
import { minUnanimousTasks } from "../kernel/compare.ts";
import { isReferenceChange, type LogEvent } from "../kernel/log.ts";
import {
  freshIncumbent,
  headroomStatus,
  INTERRUPTED,
  pendingDecision,
  poolOf,
  releaseOrder,
} from "../kernel/reports.ts";
import { nonRetryableProvider } from "../kernel/solve.ts";
import { comparisonFloor, poweredFloor } from "../kernel/size.ts";
import { taskSets } from "../kernel/task.ts";
import { isNumber, isString } from "../meta/json-shape.ts";
import { draftOf } from "../examiner/draft.ts";
import { plural } from "../meta/text.ts";
import { epochsOf, needsStarterCheck, starterAction, tasksByEpoch } from "./climb.ts";
import { openingOf } from "./opening.ts";
import { campaignState, crashedRun, heldOut, type Plan, referenceRoom, sessionInterrupted } from "./state.ts";
import { type Ending, type ScheduledAction, short } from "./move.ts";
import { pendingSignals } from "./signal.ts";

const PROMOTED = "harness.promoted";
const SHORT_OF_TASKS = ["no-held", "held-short"] as const;
const WANTS_TASKS = "need more evaluation tasks before comparing";
const BUILDS_AND_ASKS = "Builder continues and requests new tasks";
export const DEFECTS_AFTER_FREEZE = "draft audit found defects after freeze";
export const INSTRUMENT_MISMATCH = "audited exam instrument differs from current staged instrument";
const wantsTasks = ({ refused }: CampaignState): boolean => SHORT_OF_TASKS.some((code) => refused.has(code));

type CampaignState = ReturnType<typeof campaignState>;
type Move<Each = ScheduledAction> = Each extends unknown ? Omit<Each, "code"> : never;
type Reading = CampaignState["reports"][number];

const ROWS: readonly {
  readonly code: string;
  readonly move: (state: CampaignState) => (Move & { readonly code?: string }) | null;
}[] = [
  { code: "stop", move: stop },
  { code: "exam", move: exam },
  {
    code: "bound",
    move: (state) => {
      const ended = bound(state);
      if (ended?.move === "end" && ended.ending === "budget") {
        const pending = pendingPromotion(state);
        if (pending !== null) return { ...pending, code: "step" };
        const reverted = unconfirmedRevert(state);
        if (reverted !== null) return { ...reverted, code: "revert" };
      }
      return ended;
    },
  },
  { code: "unfinished", move: unfinished },
  { code: "decision", move: decision },
  { code: "tasks", move: tasks },
  { code: "step", move: pendingPromotion },
  { code: "revert", move: unconfirmedRevert },
  { code: "no-room", move: noRoom },
  { code: "unread", move: (state) => (wantsTasks(state) ? null : uncomparedTasks(state)) },
  {
    code: "build",
    move: (state) => {
      const { read } = state;
      if (wantsTasks(state)) {
        return (
          outOfPatience(state, "tasks", WANTS_TASKS) ?? {
            move: "build",
            why: `${WANTS_TASKS}: ${BUILDS_AND_ASKS}`,
          }
        );
      }
      return read?.report.reading === "not-scored"
        ? { move: "build", why: `comparison ${read.id} scored no tasks: ${BUILDS_AND_ASKS}` }
        : { move: "build", why: buildsOn(state) };
    },
  },
];

const DRAFTS = 3;
export const CRASHES_IN_A_ROW = DRAFTS;

const end = (ending: Ending, why: string) => ({ move: "end" as const, ending, why });
const compare = (why: string, fresh = "latest"): Move => ({
  move: "compare",
  fresh,
  reference: "promoted",
  why,
});

export function nextAction(events: readonly LogEvent[], plan: Plan): ScheduledAction {
  const state = campaignState(events, plan);
  for (const row of ROWS) {
    const named = row.move(state);
    if (named === null) continue;
    return { ...named, code: named.code ?? row.code };
  }
  throw new Error("the decision table's last row names a move for every log");
}

export function unpromoted(events: readonly LogEvent[], plan: Plan, harness: string): string | null {
  return readStep(campaignState(events, plan), harness)
    ? null
    : `harness ${short(harness)} has not beaten the reference harness in a comparison yet`;
}

function heldOutAfter(events: readonly LogEvent[], after: number): number {
  const held = new Set(poolOf(events).frontier);
  return tasksByEpoch(events.slice(after + 1))
    .flat()
    .filter((version) => held.has(version)).length;
}

function enoughWrittenSince(
  state: CampaignState,
  reading: Reading,
  floor = minUnanimousTasks(state.plan.wanted.level),
): boolean {
  const { events } = state;
  const promotedAt = events.findLastIndex(({ kind }) => isReferenceChange(kind));
  const since = heldOutAfter(events, Math.max(reading.at, promotedAt));
  return since >= floor && !wantsTasks(state);
}

function stalledRounds({ events, reports, reference }: CampaignState) {
  const read = Math.max(...reports.map(({ at }) => at));
  const compared = reports.map(({ id, old, report, reported }) => ({
    at: reported,
    id,
    gain: report.reading !== "not-scored" && (old !== reference || headroomStatus(report) === "open"),
  }));
  const gatedAt = new Map(
    events.flatMap(({ kind, data }, at) => (kind === "task.gate" ? [[data.version, at] as const] : [])),
  );
  const eligible = new Set([...poolOf(events).frontier, ...taskSets(events).released]);
  const examined = events.flatMap((event, at) => {
    if (event.kind !== "exam.finished") return [];
    const wrote = heldOut(event.data);
    const held: readonly unknown[] = Array.isArray(event.data.held) ? event.data.held : [];
    const lastGate = Math.max(
      ...held.map((version) => (isString(version) ? (gatedAt.get(version) ?? at) : at)),
    );
    const passed = wrote ? lastGate < read : sessionInterrupted(event);
    const gain = held.some((version) => isString(version) && eligible.has(version));
    return passed ? [] : [{ at, id: null, gain }];
  });
  const frozen = pendingDecision(events);
  const readings =
    frozen === null
      ? [...compared, ...examined].toSorted((one, other) => one.at - other.at)
      : examined.filter(({ at }) => at > frozen.after);
  return readings.slice(readings.findLastIndex(({ gain }) => gain) + 1);
}

function attemptsIn(run: ReturnType<typeof stalledRounds>): number {
  return run.length - Number(isString(run[0]?.id));
}

export function supplyRun(events: readonly LogEvent[], plan: Plan): number {
  return attemptsIn(stalledRounds(campaignState(events, plan)));
}

function outOfPatience(state: CampaignState, wants: "tasks" | "room", why: string): Move | null {
  const run = stalledRounds(state);
  if (attemptsIn(run) < state.plan.patience) return null;
  const ids = run.flatMap(({ id }) => (id === null ? [] : [id]));
  const idle = plural(run.length - ids.length, "Examiner session");
  const summary =
    ids.length === 0
      ? `${idle} in a row added no evaluation tasks`
      : `${plural(run.length, "round")} in a row left too little scoring headroom: ${ids.length === 1 ? "comparison" : "comparisons"} ${ids.join(", ")} left the reference too little headroom${ids.length === run.length ? "" : ` and ${idle} added no evaluation tasks`}`;
  return wants === "tasks"
    ? end("exam", `${summary} (${why}): Examiner could not produce valid tasks`)
    : end("no-room", `${summary} (${why}): Examiner could not create tasks with scoring headroom`);
}

function examine(state: CampaignState, wants: "tasks" | "room", why: string): Move {
  return outOfPatience(state, wants, why) ?? { move: "examine", why };
}

function stop({ events, plan }: CampaignState): Move | null {
  const signals = pendingSignals(events);
  const stopped = signals.find(({ kind }) => kind === "stop");
  if (stopped === undefined) {
    const promoted = events.filter(({ kind }) => kind === PROMOTED).length;
    return plan.promotions === null || promoted < plan.promotions
      ? null
      : end("operator", `reached operator promotion cap (${plural(plan.promotions, "promotion")})`);
  }
  return {
    ...end("operator", `stopped by operator signal${stopped.why === "" ? "" : `: ${stopped.why}`}`),
    answers: signals.filter(({ at }) => at <= stopped.at).map(({ at }) => at),
  };
}

function exam(state: CampaignState): Move | null {
  const { events, plan, supply, refused } = state;
  if (plan.prompted && draftOf(events) === null) return bound(state) ?? drafting(events);
  if (supply.frozen) return null;
  if (refused.has("unread") || supply.faults === 0) {
    const reviewer = openingOf(events)?.seats.reviewer;
    const error = unaudited(events, plan.currentInstrument, reviewer !== null && reviewer !== undefined);
    if (error !== null) {
      if (nonRetryableProvider(error)) {
        return end(
          "exam",
          `the reviewer refused the drafted exam's audit in a way no retry clears (${error}): the exam is not frozen unaudited and no solve is paid for. Open the campaign again with a reviewer whose login answers`,
        );
      }
      const bounded = bound(state);
      if (bounded !== null) return bounded;
      if (error === DEFECTS_AFTER_FREEZE) return drafting(events);
      const retries = recoveryAttempts(events);
      if (retries >= DRAFTS) {
        return end(
          "exam",
          `the reviewer's audit of the frozen draft failed ${plural(retries, "recovery attempt")} (${error}): the exam is not frozen unaudited`,
        );
      }
      return {
        move: "draft",
        why:
          error === INSTRUMENT_MISMATCH
            ? "re-auditing the standing draft after exam instrument drift"
            : "re-auditing the frozen draft after a retryable reviewer error",
      };
    }
    if (!refused.has("unread") && plan.attended === true) {
      return end(
        "exam",
        "checker audit passed with no faults and the exam is not frozen: freeze it via tools/eval/accept.ts --freeze before spending on solves",
      );
    }
    return {
      move: "accept",
      why: refused.has("unread")
        ? "checker has not been audited yet: running all control answers and the empty answer before spending on solves"
        : "checker read passed without freezing: completing freeze before spending on solves",
    };
  }
  if (supply.faults === null) return null;
  const admittedBefore = events.findLast(({ kind }) => kind === "checker.read")?.data.admitted;
  const newlyAdmitted = plan.admits.filter(
    (id) => !(Array.isArray(admittedBefore) && admittedBefore.includes(id)),
  );
  if (newlyAdmitted.length > 0) {
    return { move: "accept", why: `operator admitted ${newlyAdmitted.join(", ")}: re-auditing the checker` };
  }
  const undecided = unadmitted(events);
  return end(
    "exam",
    `checker audit found ${plural(supply.faults, "fault")} and the exam is not frozen: fix the checker or admit each check by name and freeze (tools/eval/accept.ts)${undecided.length === 0 ? "" : `. No installed engine checks ${undecided.join(", ")}, so operator approval is required: --admit ${undecided.join(",")}`}`,
  );
}

export function unaudited(
  events: readonly LogEvent[],
  currentInstrument?: string,
  requireAudit = false,
): string | null {
  const draftedAt = events.findLastIndex(({ kind }) => kind === "exam.drafted");
  const session = events[draftedAt]?.data.session;
  if (!isString(session)) return requireAudit ? "missing drafted exam session" : null;
  const isDraftAudit = ({ kind, data }: LogEvent) => kind === "referee.draft" && data.session === session;
  const sessionAudits = events.filter(isDraftAudit);
  const last = sessionAudits.at(-1)?.data;
  if (isString(last?.error)) return last.error;
  if (last?.verdict === "skipped") return isString(last.summary) ? last.summary : "draft audit skipped";
  const after = events.slice(draftedAt + 1).findLast(isDraftAudit)?.data;
  if (after?.verdict === "defects") return DEFECTS_AFTER_FREEZE;
  const qualifying = last;
  if (qualifying === undefined) {
    return requireAudit ? "the drafted exam has no independent audit" : null;
  }
  if (qualifying.verdict !== "sound") {
    return "the drafted exam's last independent audit did not return sound";
  }
  if (currentInstrument !== undefined && qualifying.instrumentDigest !== currentInstrument) {
    return INSTRUMENT_MISMATCH;
  }
  return null;
}

function recoveryAttempts(events: readonly LogEvent[]): number {
  const draftedAt = events.findLastIndex(({ kind }) => kind === "exam.drafted");
  const session = events[draftedAt]?.data.session;
  return events
    .slice(draftedAt + 1)
    .filter(
      ({ kind, data }) =>
        kind === "draft.finished" ||
        (kind === "referee.draft" &&
          data.session === session &&
          (isString(data.error) || data.verdict === "skipped")),
    ).length;
}

function drafting(events: readonly LogEvent[]): Move {
  const draftsPut = ({ tries }: LogEvent["data"]) => (isNumber(tries) ? tries : 0);
  const sessions = events.filter(
    ({ kind, data }) => kind === "draft.finished" && (!INTERRUPTED.has(data.ended) || draftsPut(data) > 0),
  );
  const tries = sessions.reduce((sum, { data }) => sum + draftsPut(data), 0);
  if (sessions.length < DRAFTS) {
    return {
      move: "draft",
      why:
        sessions.length === 0
          ? "campaign has no exam yet: Examiner will draft the rules, checks, rubric, and initial examples"
          : `${plural(tries, "draft")} across ${plural(sessions.length, "session")} failed validation (${String(DRAFTS - sessions.length)} left)`,
    };
  }
  return end(
    "exam",
    `exam was not accepted: ${plural(tries, "draft")} across ${plural(sessions.length, "session")} failed validation`,
  );
}

function bound(state: CampaignState): Move | null {
  const { events, plan, refused, supply, read, all } = state;
  const { left } = plan;
  if (left !== null && left.dollars < left.reserve) {
    return end(
      "budget",
      `$${left.dollars.toFixed(2)} of the campaign's budget are left, and one solve is held at $${String(left.reserve)}`,
    );
  }
  const crashes = crashedRun(events);
  if (crashes.count >= CRASHES_IN_A_ROW) {
    return end(
      "environment",
      `${plural(crashes.count, "session")} in a row crashed (${crashes.crash ?? "no provider reason"}): no tasks were added and no harness changed. Re-run by campaign name once the provider recovers`,
    );
  }
  if (refused.has("stopped")) {
    return end(
      "stop",
      `${plural(supply.stop.sinceStep, "comparison")} in a row showed no improvement (patience limit: ${String(plan.patience)})`,
    );
  }
  if (read?.report.reading === "check-defects") {
    return end(
      "exam",
      `comparison ${read.id} stopped on its check defects: the check program needs its author before more is spent`,
    );
  }
  if (read?.report.reading === "not-scored" && read.report.capped === true) {
    return end("budget", `comparison ${read.id} hit its dollar cap before scoring any tasks`);
  }
  return refused.has("cap-short") && all.every(({ report }) => report !== null)
    ? end(
        "budget",
        `$${left?.dollars.toFixed(2) ?? ""} of the campaign's budget are left, below what the next comparison's test costs at what its finished solves billed each`,
      )
    : null;
}

function requestedTasks(state: CampaignState): Move | null {
  const asked = pendingSignals(state.events).find(({ kind }) => kind === "tasks");
  if (asked !== undefined && pendingPromotion(state) === null) {
    return {
      move: "examine",
      why: `operator requested new tasks${asked.why === "" ? "" : `: ${asked.why}`}`,
      answers: [asked.at],
    };
  }
  return null;
}

function decision(state: CampaignState): Move | null {
  const pair = pendingDecision(state.events);
  if (pair === null) return null;
  const asked = requestedTasks(state);
  if (asked !== null) return asked;
  const missing = shortBy(state);
  const powered = poweredFloor(state.plan.wanted.level, state.plan.wanted.target);
  if (missing > 0 && !(state.supply.held >= powered && attemptsIn(stalledRounds(state)) > 0)) {
    return examine(
      state,
      "tasks",
      `write ${plural(missing, "new task")} for the frozen candidate and incumbent`,
    );
  }
  return {
    move: "compare",
    fresh: pair.fresh,
    reference: pair.old,
    why:
      missing > 0
        ? `decide promotion on ${plural(state.supply.held, "newly written task")} after Examiner stalled`
        : "decide promotion on newly written tasks",
  };
}

function tasks(state: CampaignState): Move | null {
  const { events, plan, supply, all, waiting } = state;
  if (plan.unprepared) {
    return {
      move: "prepare",
      why: "task pack has new tasks not yet in the log: validating and adding them to the evaluation pool",
    };
  }
  if (taskSets(events).held.length + supply.released === 0) {
    return examine(state, "tasks", "no evaluation tasks exist yet");
  }
  if (
    freshIncumbent(events) &&
    supply.released === 0 &&
    (plan.practice ?? 0) > 0 &&
    all.length === 0 &&
    !events.some((event) => event.kind === "exam.finished" && !sessionInterrupted(event))
  )
    return examine(state, "tasks", "Examiner chooses the first practice families");
  if (
    supply.released === 0 &&
    supply.held >= 2 &&
    practiceDue(events, plan.practice, plan.wanted.level, plan.wanted.target) !== null
  ) {
    return {
      move: "prepare",
      why: "no practice tasks have been released yet: releasing initial practice tasks",
    };
  }
  const asked = requestedTasks(state);
  if (asked !== null) return asked;
  const missing = all.length > 0 || freshIncumbent(events) ? 0 : shortBy(state);
  if (missing === 0) return null;
  const notYetCompared =
    waiting === null
      ? "no comparison has run yet"
      : `harness ${short(waiting)} has not been compared under the current settings`;
  return examine(
    state,
    "tasks",
    `need ${plural(missing, "more evaluation task")} before the first comparison and initial practice release (${notYetCompared}): waking Examiner to write more`,
  );
}

export function tasksToAskFor(events: readonly LogEvent[], plan: Plan): number {
  return shortBy(campaignState(events, plan));
}

function shortBy({ plan, supply, all, events }: CampaignState): number {
  const promoted = events.findLastIndex(({ kind }) => isReferenceChange(kind));
  if (freshIncumbent(events)) {
    return pendingDecision(events) === null ? 0 : Math.max(0, plan.wanted.target - supply.held);
  }
  if (needsStarterCheck(events)) {
    return Math.max(0, plan.wanted.target - heldOutAfter(events, promoted));
  }
  const practice = Math.max(0, (plan.practice ?? 0) - releasedSince(events, promoted).length);
  const floor =
    all.length === 0
      ? poweredFloor(plan.wanted.level, plan.wanted.target)
      : Math.max(plan.wanted.target, comparisonFloor(plan.wanted.level));
  return Math.max(0, practice + floor - supply.held);
}

function unfinished({ all }: CampaignState): Move | null {
  const open = all.find(({ report }) => report === null);
  return open === undefined
    ? null
    : {
        move: "compare",
        id: open.id,
        fresh: open.fresh,
        reference: open.old,
        why: `comparison ${open.id} is still in progress: resuming from the log`,
      };
}

function readStep({ events, reports, reference, starter }: CampaignState, harness: string): boolean {
  const promotedAt = events.findLastIndex(({ kind }) => isReferenceChange(kind));
  return (
    harness !== reference &&
    harness !== starter &&
    reference !== null &&
    reports.some(
      ({ at, fresh, old, report }) =>
        at > promotedAt &&
        fresh === harness &&
        old === reference &&
        report.reading === "step" &&
        report.screened !== true &&
        (!freshIncumbent(events) || report.capped !== true),
    )
  );
}

function unconfirmedRevert({ events, reference, starter }: CampaignState): Move | null {
  const epochs = epochsOf(events);
  const current = epochs.at(-1);
  if (starterAction(current) !== "revert" || reference === null || starter === null) return null;
  const target =
    epochs.findLast((epoch) => epoch.confirmed === true && epoch.reference !== reference)?.reference ??
    starter;
  return {
    move: "revert",
    harness: target,
    why: `promoted harness ${short(reference)} did not beat the Starter Pack on fresh tasks in ${current?.starter_read ?? "its Starter Pack check"}: reverting reference to ${target === starter ? "the Starter Pack" : short(target)}`,
  };
}

function pendingPromotion(state: CampaignState): Move | null {
  const { reports, reference, waiting } = state;
  if (waiting !== null && readStep(state, waiting)) {
    return {
      move: "promote",
      harness: waiting,
      why: `harness ${short(waiting)} cleared the promotion threshold`,
    };
  }
  const earlier = reports.toReversed().flatMap(({ old, fresh }) => (old === reference ? [fresh] : []));
  const pending = earlier.find((harness) => harness !== waiting && readStep(state, harness));
  return pending === undefined
    ? null
    : {
        move: "promote",
        harness: pending,
        why: `harness ${short(pending)} cleared the promotion threshold and has not been promoted yet; later candidate harnesses will be evaluated against it once promoted`,
      };
}

function postPromotionSupply(state: CampaignState, owed: boolean, needed: number): Move | null {
  const { events, reference } = state;
  const promotedAt = events.findLastIndex(({ kind }) => isReferenceChange(kind));
  if (promotedAt === -1 || events[promotedAt]?.kind === "harness.reverted") return null;
  const since = events.slice(promotedAt);
  const interrupted = new Set(since.filter(sessionInterrupted).map(({ data }) => data.session));
  const asked = since.some(
    ({ kind, data }) =>
      (kind === "exam.started" || kind === "exam.finished") &&
      isString(data.session) &&
      !interrupted.has(data.session),
  );
  const writtenAfter = heldOutAfter(events, promotedAt);
  if (asked && (!owed || writtenAfter >= needed)) return null;
  const why = asked
    ? `harness ${short(reference ?? "")} was promoted with ${plural(writtenAfter, "new task")} (need at least ${String(needed)} new tasks before re-testing against the Starter Pack): waking Examiner for more`
    : `harness ${short(reference ?? "")} was promoted: waking Examiner to write new, harder tasks before re-testing it against the Starter Pack`;
  return examine(state, "tasks", why);
}

function noRoom(state: CampaignState): Move | null {
  const { reports, reference, events } = state;
  if (freshIncumbent(events)) {
    const since = events.findLastIndex(({ kind }) => isReferenceChange(kind));
    const scored = reports.filter(
      ({ at, report }) =>
        at > since && (report.reading === "step" || report.reading === "no-step") && report.screened !== true,
    );
    const closed = scored.slice(scored.findLastIndex(({ report }) => headroomStatus(report) === "open") + 1);
    const reason = closed.every(({ report }) => headroomStatus(report) === "unsolvable")
      ? "recorded no valid reference answer"
      : "left too little scoring headroom";
    return closed.length >= state.plan.patience
      ? end(
          "no-room",
          `${plural(closed.length, "comparison")} in a row ${reason} (${closed.map(({ id }) => id).join(", ")}): Examiner could not create tasks with scoring headroom`,
        )
      : null;
  }
  const room = referenceRoom(reports, reference);
  const owed = needsStarterCheck(events);
  const needed = poweredFloor(state.plan.wanted.level, state.plan.wanted.target);
  if (
    room === null ||
    enoughWrittenSince(state, room.last, owed ? needed : minUnanimousTasks(state.plan.wanted.level))
  ) {
    return null;
  }
  const { last, side, status } = room;
  if (status === "open") return postPromotionSupply(state, owed, needed);
  const why =
    status === "unsolvable"
      ? `comparison ${last.id} recorded no valid reference answer: waking Examiner to write new tasks`
      : side === "old"
        ? `comparison ${last.id} left too little scoring headroom for the reference harness: waking Examiner to write new tasks`
        : `harness ${short(reference ?? "")} is the current reference${owed ? " (waiting to be re-tested against the Starter Pack)" : ""} and comparison ${last.id} left too little scoring headroom for it: waking Examiner to write harder tasks`;
  return examine(state, "room", why);
}

function uncomparedTasks(state: CampaignState): Move | null {
  const { events, read, waiting, reference } = state;
  if (needsStarterCheck(events)) {
    const promotedAt = events.findLastIndex(({ kind }) => isReferenceChange(kind));
    const since = heldOutAfter(events, promotedAt);
    return compare(
      `Examiner set up ${plural(since, "new task")} for promoted harness ${short(reference ?? "")}: running the Starter Pack against it (prioritising the new tasks) to verify the gain holds on unseen tasks`,
      "starter",
    );
  }
  if (freshIncumbent(events) || waiting === null || read === null || !enoughWrittenSince(state, read))
    return null;
  const later = "and Examiner added new tasks since";
  if (read.report.reading === "not-scored") {
    return compare(`comparison ${read.id} scored no tasks, ${later}`);
  }
  const whatItLeft = {
    saturated: "left too little scoring headroom",
    unsolvable: "recorded no valid reference answer",
    open: null,
  }[headroomStatus(read.report)];
  return whatItLeft === null ? null : compare(`comparison ${read.id} ${whatItLeft}, ${later}`);
}

function buildsOn(state: CampaignState): string {
  const { read, waiting, reference } = state;
  if (read?.starterComparison === true) {
    return `Starter Pack check ${read.id} confirmed harness ${short(reference ?? "")} still has scoring headroom on new tasks: Builder continues`;
  }
  if (read !== null) {
    return `comparison ${read.id} showed no significant step despite available headroom: harness ${short(read.fresh)} did not beat the reference`;
  }
  if (waiting === null) return "no candidate harness differs from the current reference";
  return `harness ${short(waiting)} has not been compared yet: Builder will trigger a comparison when ready`;
}

function releasedSince(
  events: readonly LogEvent[],
  from: number,
  released = taskSets(events).released,
): string[] {
  const before = new Set(taskSets(events, from).released);
  return released.filter((version) => !before.has(version));
}

export function practiceDue(
  events: readonly LogEvent[],
  practice: number | null,
  level: number,
  target?: number,
  seed = "0",
): {
  readonly to: number;
  readonly said: string;
  readonly picked: readonly (readonly [string, string])[];
} | null {
  if (practice === null || freshIncumbent(events)) return null;
  if (starterAction(epochsOf(events).at(-1)) !== null) return null;
  const sets = taskSets(events);
  const released = sets.released.length;
  const seen = new Set<unknown>();
  let since = -1;
  let promotedAt = -1;
  for (const [at, { kind, data }] of events.entries()) {
    if (isReferenceChange(kind)) {
      since = at;
      promotedAt = at;
    } else if (kind === "comparison.reported" && !seen.has(data.session)) {
      seen.add(data.session);
      since = at;
    }
  }
  const releases = releasedSince(events, since, sets.released);
  const count = releases.length;
  let nonFrontier = 0;
  if (count !== 0) {
    const beforeSince = events.slice(0, since + 1);
    const heldAtSince = new Set(taskSets(beforeSince).held);
    const frontierAtSince = new Set(poolOf(beforeSince).frontier);
    nonFrontier = releases.filter(
      (version) => heldAtSince.has(version) && !frontierAtSince.has(version),
    ).length;
  }
  const { frontier } = poolOf(events);
  const reserve = target === undefined ? comparisonFloor(level) : poweredFloor(level, target);
  const allowance =
    released === 0 && promotedAt === -1 && frontier.length < reserve
      ? 1
      : Math.max(0, frontier.length - reserve - nonFrontier);
  const last = events.findLastIndex(
    ({ kind, data }, at) =>
      at <= since && (kind === PROMOTED || (kind === "task.state" && data.state === "released")),
  );
  const written = tasksByEpoch(events.slice(last + 1))
    .flat()
    .filter(
      (version) => sets.states.get(version) === "held" || sets.states.get(version) === "released",
    ).length;
  const baseline = promotedAt >= Math.max(0, last) ? 0 : 1;
  const newTasksLimit = Math.max(0, Math.max(baseline, Math.floor(written / 2)) - count);
  const owed = Math.min(Math.max(0, practice - count), allowance, newTasksLimit);
  if (owed === 0) return null;
  const picked = releaseOrder(events, frontier, Math.min(owed, Math.floor(frontier.length / 2)), seed);
  if (picked.length === 0) return null;
  return {
    to: released + owed,
    said: `${String(count)} of ${plural(practice, "practice task")} released${since === -1 ? "" : " since the last comparison"}`,
    picked,
  };
}
