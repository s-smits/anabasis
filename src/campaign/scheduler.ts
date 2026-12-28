import { unadmitted } from "../kernel/acceptance.ts";
import { poweredFloor } from "../kernel/compare.ts";
import { eventsOf, type LogEvent, REFERENCE_KINDS } from "../kernel/log.ts";
import { freshPractice, headroomStatus, INTERRUPTED, pendingDecision, poolOf } from "../kernel/reports.ts";
import { nonRetryableProvider } from "../kernel/solve.ts";
import { taskSets } from "../kernel/task.ts";
import { asArray, isString, numberOf, textOf } from "../meta/json-shape.ts";
import { plural } from "../meta/text.ts";
import { fixedIn, judgingLeft, NO_LABELS, rejections, solvesUnder } from "./comparison.ts";
import { awaitingPromotion, draftRecord, openingOf } from "./opening.ts";
import { ROOM, sessionsWithoutRoom } from "./room.ts";
import {
  campaignState,
  crashedRun,
  type Ending,
  heldOut,
  type Plan,
  type ScheduledAction,
  sessionInterrupted,
  short,
} from "./admission.ts";

const PROMOTED = "harness.promoted";
export const DEFECTS_AFTER_FREEZE = "draft audit found defects after freeze";
export const INSTRUMENT_MISMATCH = "audited exam instrument differs from current staged instrument";

type CampaignState = ReturnType<typeof campaignState>;
type Move<Each = ScheduledAction> = Each extends unknown ? Omit<Each, "code"> : never;

const DRAFTS = 3;
export const CRASHES_IN_A_ROW = DRAFTS;

const end = (ending: Ending, why: string) => ({ move: "end" as const, ending, why });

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
        const marksOnly = unfinishedMarksOnly(state);
        if (marksOnly !== null) return { ...marksOnly, code: "unfinished" };
      }
      return ended;
    },
  },
  { code: "unfinished", move: unfinished },
  { code: "decision", move: decision },
  { code: "tasks", move: tasks },
  { code: "step", move: pendingPromotion },
  { code: "no-room", move: noRoom },
  { code: "build", move: (state) => ({ move: "build", why: buildsOn(state) }) },
];

export function nextAction(events: readonly LogEvent[], plan: Plan): ScheduledAction {
  const state = campaignState(events, plan);
  for (const row of ROWS) {
    const named = row.move(state);
    if (named !== null) return { ...named, code: named.code ?? row.code };
  }
  throw new Error("the decision table's last row names a move for every log");
}

function idleSessions({ events }: CampaignState): number {
  const since = pendingDecision(events)?.after ?? -1;
  const usable = new Set<unknown>([...poolOf(events).frontier, ...taskSets(events).released]);
  for (const { event } of eventsOf(events, "referee.repair").toReversed())
    if (usable.has(event.data.to)) usable.add(event.data.from);
  let idle = 0;
  for (const { index, event } of eventsOf(events, "exam.finished")) {
    if (index <= since) continue;
    if (asArray(event.data.held).some((version) => usable.has(version))) idle = 0;
    else if (heldOut(event.data) || !sessionInterrupted(event)) idle += 1;
  }
  return idle;
}

function examine(state: CampaignState, why: string): Move {
  const idle = idleSessions(state);
  return idle < state.plan.patience
    ? { move: "examine", why }
    : end("exam", `${plural(idle, "Examiner session")} in a row added no evaluation tasks: ${why}`);
}

function stop({ events, plan, signals }: CampaignState): Move | null {
  const stopped = signals.find(({ kind }) => kind === "stop");
  if (stopped === undefined) {
    return plan.promotions === null || eventsOf(events, PROMOTED).length < plan.promotions
      ? null
      : end("operator", `reached operator promotion cap (${plural(plan.promotions, "promotion")})`);
  }
  return {
    ...end("operator", `stopped by operator signal${stopped.why === "" ? "" : `: ${stopped.why}`}`),
    answers: signals.filter(({ at }) => at <= stopped.at).map(({ at }) => at),
  };
}

function exam(state: CampaignState): Move | null {
  const { events, plan, supply } = state;
  if (plan.prompted && draftRecord(events) === null) return bound(state) ?? drafting(events);
  if (supply.frozen) return null;
  const unread = supply.faults === null;
  if (unread || supply.faults === 0) {
    const error = unaudited(events, plan.currentInstrument, openingOf(events)?.seats.reviewer != null);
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
      return retries >= DRAFTS
        ? end(
            "exam",
            `the reviewer's audit of the frozen draft failed ${plural(retries, "recovery attempt")} (${error}): the exam is not frozen unaudited`,
          )
        : { move: "draft", why: `re-auditing the frozen draft: ${error}` };
    }
    if (!unread && plan.attended === true) {
      return end(
        "exam",
        "checker audit passed with no faults and the exam is not frozen: freeze it via tools/eval/accept.ts --freeze before spending on solves",
      );
    }
    return {
      move: "accept",
      why: "the exam is not frozen yet: auditing its checker with all control answers and the empty answer, then freezing it before spending on solves",
    };
  }
  const admittedBefore = eventsOf(events, "checker.read").at(-1)?.event.data.admitted;
  const newlyAdmitted = plan.admits.filter((id) => !asArray(admittedBefore).includes(id));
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
  const drafted = eventsOf(events, "exam.drafted").at(-1);
  if (drafted === undefined) return requireAudit ? "missing drafted exam session" : null;
  const { session } = drafted.event.data;
  const audit = eventsOf(events, "referee.draft").findLast(({ event }) => event.data.session === session);
  if (audit === undefined) return requireAudit ? "the drafted exam has no independent audit" : null;
  const last = audit.event.data;
  if (last.verdict === "defects" && audit.index > drafted.index)
    return isString(last.error) && nonRetryableProvider(last.error) ? last.error : DEFECTS_AFTER_FREEZE;
  if (isString(last.error)) return last.error;
  if (last.verdict === "skipped") return textOf(last.summary, "draft audit skipped");
  if (last.verdict !== "sound") return "the drafted exam's last independent audit did not return sound";
  return currentInstrument !== undefined && last.instrumentDigest !== currentInstrument
    ? INSTRUMENT_MISMATCH
    : null;
}

function recoveryAttempts(events: readonly LogEvent[]): number {
  const at = events.findLastIndex(({ kind }) => kind === "exam.drafted");
  const session = events[at]?.data.session;
  return events
    .slice(at + 1)
    .filter(({ kind, data }) =>
      data.session === session
        ? kind === "referee.draft" && (isString(data.error) || data.verdict === "skipped")
        : kind === "draft.finished",
    ).length;
}

function drafting(events: readonly LogEvent[]): Move {
  const draftsPut = ({ tries }: LogEvent["data"]) => numberOf(tries);
  const sessions = eventsOf(events, "draft.finished").filter(
    ({ event: { data } }) => !INTERRUPTED.has(data.ended) || draftsPut(data) > 0,
  );
  const tries = sessions.reduce((sum, { event: { data } }) => sum + draftsPut(data), 0);
  return sessions.length < DRAFTS
    ? {
        move: "draft",
        why:
          sessions.length === 0
            ? "campaign has no exam yet: Examiner will draft the rules, checks, rubric, and initial examples"
            : `${plural(tries, "draft")} across ${plural(sessions.length, "session")} failed validation (${String(DRAFTS - sessions.length)} left)`,
      }
    : end(
        "exam",
        `exam was not accepted: ${plural(tries, "draft")} across ${plural(sessions.length, "session")} failed validation`,
      );
}

function raisedCap(events: readonly LogEvent[], at: number, budget?: number | null): boolean {
  const before = openingOf(events, at)?.budget?.dollars;
  const now = budget === undefined ? openingOf(events)?.budget?.dollars : (budget ?? undefined);
  return before !== undefined && (now === undefined || now > before);
}

function bound(state: CampaignState): Move | null {
  const { events, plan, refused, supply, read, all, reports } = state;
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
  const faulty = reports
    .filter(({ report }) => !(report.reading === "not-scored" && report.capped === true))
    .slice(-2)
    .filter(({ report }) => report.reading === "check-defects" || report.reading === "not-scored");
  if (faulty.length === 2) {
    return end(
      "exam",
      `comparisons ${faulty.map(({ id }) => id).join(" and ")} both stopped without scoring (${faulty.map(({ report }) => textOf(report.reading)).join(", ")}): the exam needs its author before more is spent`,
    );
  }
  if (
    read?.report.reading === "not-scored" &&
    read.report.capped === true &&
    !raisedCap(events, read.at, plan.budget)
  ) {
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
  const asked = state.signals.find(({ kind }) => kind === "tasks");
  return asked !== undefined && pendingPromotion(state) === null
    ? {
        move: "examine",
        why: `operator requested new tasks${asked.why === "" ? "" : `: ${asked.why}`}`,
        answers: [asked.at],
      }
    : null;
}

const shortBy = ({ plan, supply, events }: CampaignState): number =>
  pendingDecision(events) === null ? 0 : Math.max(0, plan.wanted.target - supply.held);

function decision(state: CampaignState): Move | null {
  const pair = pendingDecision(state.events);
  if (pair === null) return null;
  const asked = requestedTasks(state);
  if (asked !== null) return asked;
  const missing = shortBy(state);
  if (missing > 0 && state.supply.held < poweredFloor(state.plan.wanted.level, state.plan.wanted.target)) {
    const spent = sessionsWithoutRoom(state.events);
    if (spent >= ROOM.sessions)
      return end(
        "no-room",
        `${plural(spent, "Examiner session")} for one candidate left only ${plural(state.supply.held, "new task")}: the plain agent already does the others well, or its gap there was the task's own fault`,
      );
    return examine(state, `write ${plural(missing, "new task")} for the frozen candidate and incumbent`);
  }
  return {
    move: "compare",
    fresh: pair.fresh,
    reference: pair.old,
    why: `decide promotion on ${plural(state.supply.held, "newly written task")}`,
  };
}

function tasks(state: CampaignState): Move | null {
  const { events, plan, supply, all } = state;
  if (plan.unprepared) {
    return {
      move: "prepare",
      why: "task pack has new tasks not yet in the log: validating and adding them to the evaluation pool",
    };
  }
  if (taskSets(events).held.length + supply.released === 0)
    return examine(state, "no evaluation tasks exist yet");
  if ((all.length === 0 || supply.released === 0) && freshPractice(events, plan.practice ?? 0).length > 0)
    return { move: "prepare", why: "initial practice tasks are still held: releasing them" };
  return requestedTasks(state);
}

export const tasksToAskFor = (events: readonly LogEvent[], plan: Plan): number =>
  shortBy(campaignState(events, plan));

function unfinishedMarksOnly(state: CampaignState): Move | null {
  const { events, plan, supply, all } = state;
  const { left } = plan;
  if (left === null) return null;
  const open = all.find(({ report }) => report === null);
  if (open === undefined) return null;
  const fixed = fixedIn(events, open.id);
  if (fixed === null) return null;
  const held = new Set(taskSets(events).held);
  const active = new Set(fixed.tasks.filter((task) => held.has(task)));
  if (rejections(events, fixed, NO_LABELS).some(({ task, ruling }) => ruling === null && active.has(task)))
    return null;
  const counted = Map.groupBy(
    solvesUnder(events, fixed).filter(({ counts }) => counts),
    ({ under }) => under.task,
  );
  const solvesDone = [...active].every((task) => {
    const row = counted.get(task) ?? [];
    return (
      row.filter(({ under }) => under.harness === fixed.old).length >= fixed.solves &&
      row.filter(({ under }) => under.harness === fixed.fresh).length >= fixed.solves
    );
  });
  if (!solvesDone) return null;
  const marks = fixed.judge === undefined ? 0 : judgingLeft(events, fixed).size;
  return marks === 0 || left.dollars >= marks * supply.markCost ? unfinished(state) : null;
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

function pendingPromotion({ events }: CampaignState): Move | null {
  const pending = awaitingPromotion(events).at(-1);
  return pending === undefined
    ? null
    : {
        move: "promote",
        harness: pending,
        why: `harness ${short(pending)} cleared the promotion threshold: later candidate harnesses will be evaluated against it`,
      };
}

function noRoom({ events, reports, plan }: CampaignState): Move | null {
  const refAt = eventsOf(events, REFERENCE_KINDS).at(-1)?.index ?? -1;
  const scored = reports.filter(
    ({ at, report }) =>
      at > refAt && (report.reading === "step" || report.reading === "no-step") && report.screened !== true,
  );
  const closed = scored.slice(scored.findLastIndex(({ report }) => headroomStatus(report) === "open") + 1);
  return closed.length >= plan.patience
    ? end(
        "no-room",
        `${plural(closed.length, "comparison")} in a row left no scoring headroom (${closed.map(({ id, report }) => `${id} ${headroomStatus(report)}`).join(", ")}): Examiner could not create tasks with scoring headroom`,
      )
    : null;
}

function buildsOn({ read, waiting }: CampaignState): string {
  if (read !== null) {
    return `comparison ${read.id} read ${textOf(read.report.reading)}, so harness ${short(read.fresh)} did not replace the reference: Builder continues`;
  }
  return waiting === null
    ? "no candidate harness differs from the current reference"
    : `harness ${short(waiting)} has not been compared yet: Builder will trigger a comparison when ready`;
}
