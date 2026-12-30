import { conditionsOf, writtenTasks } from "#src/kernel/solves.ts";
import {
  type Called,
  calledBy,
  compareRequestOf,
  decidedLine,
  namesOf,
  type Plan,
  refusals,
  type ScheduledAction,
  short,
  supplyOf,
} from "#src/campaign/admission.ts";
import { climbReportData, starterIn } from "#src/campaign/climb.ts";
import {
  comparedReusedTasks,
  draftObjectiveOf,
  isAblationPaused,
  openingOf,
  planOf,
} from "#src/campaign/opening.ts";
import { hasScale, plainTries, ROOM } from "#src/campaign/room.ts";
import { nextAction } from "#src/campaign/scheduler.ts";
import { type Campaign, campaignOf, type CampaignStep, openSteps } from "#src/campaign/summary.ts";
import { formatHarnessInventory, latestHarnessInventory } from "#src/harness/programs.ts";
import { DEFAULT_LEVEL, poweredFloor, SIZE } from "#src/kernel/compare.ts";
import {
  eachEvent,
  type EventKind,
  eventsOf,
  type LogEvent,
  readCompact,
  TRACE_KINDS,
} from "#src/kernel/log.ts";
import { lastReports, poolOf } from "#src/kernel/reports.ts";
import { taskSets } from "#src/kernel/task.ts";
import { traced } from "#src/kernel/trace.ts";
import { costText, HOUR_MS, MINUTE_MS, plural, tallyText } from "#src/meta/text.ts";
import { gitText } from "#src/meta/git.ts";
import { isString, numberOf } from "#src/meta/json-shape.ts";
import { dirname, join, resolve } from "#src/meta/path.ts";
import { errorMessage, runtimeProcess } from "#src/meta/process.ts";
import { askedIn, lastLaunch, lifeOf, ranWith, runReason, runState, sources } from "./receipt.ts";
import { processes } from "./registry.ts";
import { readableAcross, readAcross } from "./snapshots.ts";
import { dollars } from "./summary.ts";
import { argsOf, Misused } from "./host-config.ts";

const DEFAULT_PRACTICE = "6";
const DELAY_FLAG_MS = 75 * MINUTE_MS;
const VIEW_OPTIONS = {
  level: { type: "string" },
  target: { type: "string" },
  practice: { type: "string" },
} as const;
type ViewFlags = { readonly [Flag in keyof typeof VIEW_OPTIONS]?: string | undefined };
const SKIP_CLOSED: ReadonlySet<EventKind> = new Set(["solve.call", "referee.call"]);
const ADMISSIBLE_KINDS: readonly EventKind[] = [
  "campaign.opened",
  "campaign.setting",
  "campaign.move",
  "campaign.word",
  "campaign.waited",
  "campaign.ended",
  "checker.read",
  "checker.admitted",
  "contract.frozen",
  "task.proposed",
  "task.feasible",
  "task.gate",
  "task.state",
];
const row = (id: string, body: string) => `  ${id.padEnd(11)} ${body}`;

function stateOf(step: Exclude<CampaignStep, { readonly step: "comparison" }>, now: number): string {
  if (step.ended !== null) return step.ended;
  if (step.cut) return "interrupted before completion (superseded by a later step)";
  const mins = Math.max(0, Math.round((now - Date.parse(step.last)) / MINUTE_MS));
  return `active, ${plural(step.turns, "turn")}, last event at ${step.last.slice(11, 19)}Z (${plural(mins, "minute")} ago)`;
}

function stepLine(step: CampaignStep, now: number, called: Called): string {
  if (step.step === "examiner") {
    return row(
      step.id,
      `Examiner session (${stateOf(step, now)}): ${String(step.proposed)} proposed, ${String(step.held)} added to eval pool, ${String(step.refused)} refused · ${dollars(step.billed)}`,
    );
  }
  if (step.step === "builder") {
    const result =
      step.changed && step.harness !== null ? `produced ${called(step.harness)}` : "harness unchanged";
    return row(
      step.id,
      `Builder session (${stateOf(step, now)}): from ${called(step.parent ?? "")}${step.ended === null ? "" : `, ${result}`}, ${plural(step.practiceSolves, "practice solve")} · ${dollars(step.billed)}`,
    );
  }
  const { tally, valid, rulings, grain } = step;
  const outcome =
    step.reading === null
      ? `no report yet (${step.cut ? "interrupted" : "in progress"}): ${plural(step.solved, "solve")} finished, ${String(step.begun - step.solved)} ${step.cut ? "cut" : "open"}`
      : `${tally === null ? "no tasks scored" : `${String(tally.wins)} won, ${String(tally.losses)} lost, ${String(tally.ties)} tied for ${called(step.fresh)}`} (outcome: ${step.reading}${step.dearer ? ", blocked by its cost" : step.thrifty === true ? ", cheaper, no loss seen" : ""})`;
  const ruled = (["solver-fail", "check-defect", "unclear"] as const).flatMap((r) =>
    rulings[r] > 0 ? [`${plural(rulings[r], "rejection")} ruled ${r}`] : [],
  );
  return row(
    step.id,
    [
      `comparison ${called(step.fresh)} vs ${called(step.old)} on ${plural(step.tasks, "task")}, ${String(step.solves)} rollouts per arm at alpha=${String(step.level)}: ${outcome}`,
      grain !== null &&
        grain.largest >= 2 &&
        `${String(grain.largest)} of ${plural(grain.of, "tallied frontier task")} in one family`,
      step.practised !== null &&
        `practised kinds ${tallyText(step.practised.returning)}, new kinds ${tallyText(step.practised.fresh)}`,
      valid !== null &&
        `valid answers per task (${valid.old.map((_, i) => String(i)).join("/")}): reference ${valid.old.join("/")}, candidate ${valid.fresh.join("/")}`,
      step.points !== null &&
        `score delta (candidate minus reference): validity ${String(step.points.validity)}, objective ${String(step.points.objective)}`,
      step.aside > 0 && `${plural(step.aside, "task")} set aside awaiting operator labels`,
      ruled.length > 0 && ruled.join(", "),
      step.means !== null && costText({ old: step.means.old.billed, fresh: step.means.fresh.billed }),
      dollars(step.billed),
    ]
      .filter(Boolean)
      .join(" · "),
  );
}

export function viewLines(name: string, campaign: Campaign, now: number, called: Called = short): string[] {
  const { supply, fails } = campaign;
  const checker =
    supply.faults === null
      ? "checker not yet audited"
      : `checker audited, ${plural(supply.faults, "fault")}, ${supply.frozen ? "frozen" : "not frozen"}`;
  return [
    name,
    row(
      "setup",
      `${String(supply.held)} held-out · ${String(supply.released)} practice · ${checker} · reference: ${campaign.reference === null ? "Starter Pack" : called(campaign.reference)}`,
    ),
    ...campaign.steps.map((step) => stepLine(step, now, called)),
    ...fails.map((fail) =>
      row("practice", `${fail.solve} · ${called(fail.harness)} · ${fail.kind ?? "failed"}`),
    ),
  ];
}

function safeLevel(raw: string): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LEVEL;
}

export function planOn(events: readonly LogEvent[], values: ViewFlags = {}): Plan {
  const opening = openingOf(events);
  const term = (flag: "level" | "practice", fallback: string) =>
    values[flag] ?? opening?.terms[flag] ?? fallback;
  return planOf(
    events,
    {
      unprepared: opening?.prompt == null && eventsOf(events, "task.proposed").length === 0,
      level: safeLevel(term("level", String(DEFAULT_LEVEL))),
      target: values.target === undefined ? undefined : Number(values.target),
      practice: Number(term("practice", DEFAULT_PRACTICE)),
    },
    opening,
  );
}

export const decidedOn = (events: readonly LogEvent[], values: ViewFlags = {}): ScheduledAction | null =>
  comparedReusedTasks(events) ? null : nextAction(events, planOn(events, values));

function harnessSummaryRow(
  logPath: string,
  campaign: Campaign,
  events: readonly LogEvent[],
  called: Called,
): string | null {
  const found = latestHarnessInventory(
    join(dirname(logPath), "states"),
    [campaign.latest, campaign.reference],
    starterIn(events),
  );
  return found === null
    ? null
    : row("harness", `${called(found.digest)} · ${formatHarnessInventory(found.inventory)}`);
}

export async function view(args: readonly string[]): Promise<void> {
  const { values, positionals } = argsOf(args, VIEW_OPTIONS);
  const [name] = positionals;
  if (name === undefined) throw new Misused();
  const run = await readAcross(name);
  const reader = gitText(resolve(import.meta.dir, "../.."), "rev-parse", "--short=9", "HEAD");
  console.log(
    `reader ${reader}; last launch ${lastLaunch(run.path)?.commit.slice(0, 9) ?? "no receipt"}; decision table uses this checkout`,
  );
  const running = processes();
  const events = readCompact(run.path, lifeOf(run, running).writing ? null : SKIP_CLOSED);
  for (const line of await runReason(run, runState(run, events, running))) console.log(line);
  const campaign = campaignOf(events);
  const called = calledBy(namesOf(events));
  const successor = eventsOf(events, "campaign.ended").at(-1)?.event.data.successor;
  const lines = viewLines(name, campaign, Date.now(), called);
  const open = openSteps(campaign.steps);
  const climb = climbReportData(events);
  const { barLines, epochLine } = await import("../campaign/close.ts");
  const harnessLine = harnessSummaryRow(run.path, campaign, events, called);
  const decided = decidedOn(events, values);
  console.log(
    [
      ...lines.slice(0, 2),
      ...(harnessLine === null ? [] : [harnessLine]),
      ...(isString(successor) ? [row("successor", successor)] : []),
      ...lines.slice(2),
      "Climb summary",
      ...climb.epochs.map((epoch) => `  ${epochLine(epoch, called, climb.reads)}`),
      ...barLines(events, climb).map((bar) => `  ${bar}`),
      `${isAblationPaused(events) ? "Rests on --ablation, going on needs the operator's word. After that" : "Next step"}${open.length === 0 ? "" : ` (with ${open.join(", ")} still open)`}`,
      `  ${decided === null ? "none: this campaign compared harnesses on reused tasks, so it can only be read" : decidedLine(decided)}`,
    ].join("\n"),
  );
}

export function examSupply(events: readonly LogEvent[]) {
  if (eventsOf(events, "contract.frozen").length === 0) return null;
  const objective = draftObjectiveOf(events);
  const tries = plainTries(events, objective);
  const hard = (version: string) => {
    const tried = tries.get(version);
    return tried !== undefined && tried.score < ROOM.below;
  };
  const { frontier } = poolOf(events);
  const round = eventsOf(events, "comparison.started").at(-1)?.index ?? 0;
  const repaired = new Set(eventsOf(events, "referee.repair").map(({ event }) => event.data.from));
  const tried = eventsOf(events.slice(round), "task.proposed").flatMap(({ event: { data } }) =>
    isString(data.session) && isString(data.version) && !repaired.has(data.version)
      ? [data.version].filter((version) => tries.has(version))
      : [],
  );
  const { level, target } = planOn(events).wanted;
  return {
    round,
    scaled: hasScale(objective),
    held: frontier.length,
    needed: poweredFloor(level, target),
    hard: frontier.filter(hard).length,
    untried: frontier.filter((version) => !tries.has(version)).length,
    tried: tried.length,
    short: tried.filter(hard).length,
  };
}

function firstAdmissibleIndex(events: readonly LogEvent[], end: number): number {
  let [checkerRead, gates, level] = [false, 0, DEFAULT_LEVEL];
  let [target, since]: [number, number] = [SIZE.tasks, -1];
  for (const { index: at, event } of eventsOf(events, ADMISSIBLE_KINDS, end - 1)) {
    const { kind, data } = event;
    if (kind === "checker.read") checkerRead = true;
    else if (kind === "task.gate" && data.outcome !== "refused") gates += 1;
    else if (kind === "campaign.opened") level = safeLevel(openingOf([event])?.terms.level ?? "");
    else if (kind === "campaign.setting" && numberOf(data.target) > 0) target = numberOf(data.target);
    const floor = poweredFloor(level, Math.min(target, SIZE.tasks));
    if (!checkerRead || gates < floor) continue;
    const prefix = events.slice(0, at + 1);
    const supply = supplyOf(prefix);
    const ready = supply.held >= floor && refusals(supply, compareRequestOf(planOn(prefix))).length === 0;
    if (!ready) since = -1;
    else if (since === -1) since = at;
  }
  return since;
}

export function firstComparisonDelay(events: readonly LogEvent[]) {
  const first = eventsOf(events, "comparison.started")[0]?.index ?? -1;
  const limit = first === -1 ? events.length : first;
  let index = firstAdmissibleIndex(events, limit);
  if (index === -1) return null;
  const openExam = eventsOf(events, "exam.started", index).at(-1);
  const examId = openExam?.event.data.session;
  if (isString(examId) && openExam !== undefined) {
    const finished = eventsOf(events, "exam.finished", limit - 1).filter(
      ({ event: { data } }) => data.session === examId,
    );
    if (!finished.some(({ index: at }) => at <= index)) {
      const doneAt = finished.find(({ index: at }) => at > index)?.index;
      if (doneAt !== undefined) index = doneAt;
      else if (
        first === -1 &&
        !eventsOf(events, "campaign.opened", limit - 1).some(({ index: at }) => at > openExam.index)
      ) {
        return null;
      }
    }
  }
  const [start, end] = [
    Date.parse(events[index]?.at ?? ""),
    Date.parse(events[first === -1 ? events.length - 1 : first]?.at ?? events[index]?.at ?? ""),
  ];
  let waitedMs = 0;
  for (const { index: at, event } of eventsOf(events, "build.call")) {
    if (event.data.tool !== "wait" && event.data.tool !== "compare") continue;
    const call = traced(event, at);
    if (call?.part !== "call") continue;
    const callEnd = Date.parse(call.at);
    waitedMs += Math.max(0, Math.min(end, callEnd) - Math.max(start, callEnd - (call.ms ?? 0)));
  }
  const [waited, hours] = [waitedMs / HOUR_MS, (end - start) / HOUR_MS];
  const summary = `${hours.toFixed(2)} h ${first === -1 ? "to log end (no comparison started)" : "until first comparison started"}, ${waited.toFixed(2)} h inside Builder waits`;
  return { index, summary, hours, long: Math.max(0, end - start - waitedMs) >= DELAY_FLAG_MS };
}

function replayed(path: string): string {
  let total = 0;
  const events: LogEvent[] = [];
  eachEvent(path, (event) => {
    total += 1;
    if (!TRACE_KINDS.has(event.kind)) events.push(event);
  });
  const sets = taskSets(events);
  const revised = eventsOf(events, "exam.revised").at(-1)?.event.data.kind;
  return [
    `${String(total)} events`,
    `${String(conditionsOf(events).size)} conditions`,
    `${String(sets.held.length)} held out, ${String(sets.released.length)} released`,
    `${String(writtenTasks(events).length)} written by a session`,
    `${String(lastReports(events).length)} compared`,
    ...(isString(revised) ? [`revised (${revised})`] : []),
  ].join(" · ");
}

export async function replay(args: readonly string[]): Promise<void> {
  const { asked: filter, names } = askedIn(args);
  const asks = filter.holds.length + filter.has.length > 0;
  const logs = (await readableAcross(names)).filter((run) => !asks || ranWith(run.path, run.tree, filter));
  let refused = 0;
  for (const run of logs) {
    try {
      console.log(`${run.name}${run.seed === true ? " (a seed)" : ""}  ${replayed(run.path)}`);
    } catch (error) {
      refused += 1;
      console.error(`⚠ ${run.name} in ${run.tree}: ${errorMessage(error)}`);
    }
  }
  console.log(`${String(logs.length - refused)} of ${String(logs.length)} logs read`);
  if (refused > 0) runtimeProcess.exitCode = 1;
}

export async function source(args: readonly string[]): Promise<void> {
  const { asked: query, names } = askedIn(args);
  if (names.length > 1) throw new Error("source takes at most one run name");
  const asks = query.holds.length + query.has.length > 0;
  const [name] = names;
  if (name !== undefined) {
    const run = await readAcross(name);
    if (!asks || ranWith(run.path, run.tree, query)) {
      console.log(sources(run.path, run.tree, query.holds).join("\n"));
    }
    return;
  }
  if (!asks) throw new Misused();
  for (const run of (await readableAcross()).filter((one) => ranWith(one.path, one.tree, query))) {
    console.log(run.name);
  }
}
