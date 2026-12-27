import type { Draft } from "../examiner/draft.ts";
import { unadmitted } from "../kernel/acceptance.ts";
import { SIZE } from "../kernel/compare.ts";
import type { Limits } from "../kernel/solves.ts";
import { hasJudge, type Objective } from "../kernel/contract.ts";
import {
  CALL_KINDS,
  type EventKind,
  eventsOf,
  type LogEvent,
  logIndexOf,
  read,
  readCompact,
} from "../kernel/log.ts";
import { billedAll } from "../kernel/meter.ts";
import { type Cap, freshIncumbent, lastReports, maxStalledRoundsOf, referenceOf } from "../kernel/reports.ts";
import { existsSync } from "../meta/filesystem.ts";
import { parseJsonAs } from "../meta/json-runtime.ts";
import {
  asNumber,
  asNumbers,
  asRecord,
  asString,
  isNumber,
  isString,
  type JsonObject,
  keyIfDefined,
  textOf,
} from "../meta/json-shape.ts";
import { dirname, join } from "../meta/path.ts";
import { hashJsonValue } from "../meta/digest.ts";
import type { Plan } from "./admission.ts";
import { TRACE_ROLES, traceKind, unfinished } from "../kernel/trace.ts";
import { plural } from "../meta/text.ts";
import { epochSlices, starterIn } from "./climb.ts";

export interface Recorded {
  readonly solver: { readonly model: string; readonly effort: string; readonly window?: number } | null;
  readonly minutes: number;
  readonly modelTurns: number | null;
  readonly target: number;
  readonly solves: number;
}
export interface AgentConfig {
  readonly model: string;
  readonly effort: string;
}
export interface Opening {
  readonly project: string | null;
  readonly budget: Cap | null;
  readonly patience: number;
  readonly seats: Readonly<Record<(typeof AGENT_ROLES)[number], AgentConfig | null>>;
  readonly attended: boolean;
  readonly judged: boolean;
  readonly externalWebSearch?: true | undefined;
  readonly prompt: string | null;
  readonly seedDir?: string | undefined;
  readonly solver: AgentConfig | null;
  readonly terms: Terms;
}
export interface ControlSignal {
  readonly at: number;
  readonly kind: SignalKind;
  readonly why: string;
  readonly dollars: number | null;
}

export const LIMITS = {
  wallSeconds: 1800,
  modelTurns: 50,
  turns: 24,
  shellDefaultSeconds: 300,
  shellMaxSeconds: 900,
  concurrency: 4,
} as const satisfies Limits;
export const TERMS = ["level", "minutes", "turns", "practice", "promotions"] as const;
export type Terms = Readonly<Partial<Record<(typeof TERMS)[number], string>>>;
export const AGENT_ROLES = ["builder", "examiner", "reviewer"] as const;
export const DRAFT_NOTES_HEADING = "Notes, which refuse nothing alone:";
export const COMPACTED_OPENING_CUE = "Context compacted. Opening record and limits for this ask:";
export const PAUSE = "pause";
export const ABLATION_AFTER = "ablation";
export const PRE_SOLVES = "pre-solves";
export const ABLATION_COMPARISONS = 2;
export const PAUSE_STOP_WINDOW_MS = 180_000;
export const SIGNAL_KINDS = ["stop", "tasks", "budget"] as const;
export type SignalKind = (typeof SIGNAL_KINDS)[number];

const SETTING = "campaign.setting";
const FLYING = new Map<string, number>();
const PAUSE_AFTER = {
  next: ["solve.finished", ...CALL_KINDS],
  compacted: TRACE_ROLES.map((role) => traceKind(role, "compacted")),
  reported: ["comparison.reported"],
  promoted: ["harness.promoted"],
  examined: ["exam.finished"],
  finished: ["build.finished"],
  [PRE_SOLVES]: ["campaign.move"],
} as const satisfies Record<string, readonly EventKind[]>;
const ANSWER_KINDS: readonly EventKind[] = ["campaign.ended", "campaign.move", "campaign.opened"];
const RESUMED_KINDS: readonly EventKind[] = [
  "campaign.opened",
  "campaign.ended",
  "comparison.started",
  "build.started",
  "build.turn",
  "exam.started",
  "draft.started",
  "solve.started",
];

export const draftRecord = (events: readonly LogEvent[]): JsonObject | null =>
  asRecord(eventsOf(events, "exam.drafted").at(-1)?.event.data.draft);
export const draftOf = (events: readonly LogEvent[]): Draft | null => {
  const draft = draftRecord(events);
  return draft === null ? null : parseJsonAs<Draft>(draft);
};
export const draftObjectiveOf = (events: readonly LogEvent[]): Objective | undefined => {
  const obj = asRecord(draftRecord(events)?.objective);
  return obj === null ? undefined : parseJsonAs<Objective>(obj);
};
export const examStaged = (dir: string, draft: Draft) => {
  const root = join(dir, "exams", hashJsonValue(draft).slice(0, 16));
  return { bundle: join(root, "bundle"), checks: join(root, "checks") };
};

export function stagedExamOf(log: string, events = read(log, (kind) => kind !== "exam.drafted")) {
  const draft = draftOf(events);
  if (draft === null) return null;
  const staged = examStaged(dirname(log), draft);
  if (!existsSync(staged.checks))
    throw new Error(`the campaign's drafted exam is not staged at ${staged.checks}`);
  return { ...staged, draft };
}

export function recordedSetting(events: readonly LogEvent[]): Recorded | null {
  const data = eventsOf(events, SETTING).at(-1)?.event.data;
  if (data === undefined) return null;
  const { solver, minutes, modelTurns, target, solves } = parseJsonAs<
    Omit<Recorded, "solves"> & Partial<Recorded>
  >(data);
  const lastSolves = asNumber(eventsOf(events, "comparison.started").at(-1)?.event.data.solves);
  return { solver, minutes, modelTurns, target, solves: solves ?? lastSolves ?? SIZE.solves };
}

export const inFlight = (log: string): number => FLYING.get(log) ?? 0;
export const budgetLeft = (events: readonly LogEvent[], opening = openingOf(events)): Cap | null =>
  opening?.budget == null
    ? null
    : { dollars: opening.budget.dollars - billedAll(events), reserve: opening.budget.reserve };
export class BudgetExhausted extends Error {
  constructor() {
    super("campaign budget exhausted");
  }
}
export const affords = (log: string, count: number): boolean => {
  const left = budgetLeft(readCompact(log, CALL_KINDS));
  return left === null || left.dollars >= (inFlight(log) + count) * left.reserve;
};
export async function flying<T>(log: string, run: () => Promise<T>): Promise<T> {
  FLYING.set(log, inFlight(log) + 1);
  try {
    return await run();
  } finally {
    FLYING.set(log, inFlight(log) - 1);
  }
}

export const comparedReusedTasks = (events: readonly LogEvent[]): boolean =>
  eventsOf(events, "campaign.opened").length > 0 && !freshIncumbent(events);

export function assertContinuable(events: readonly LogEvent[]): void {
  if (comparedReusedTasks(events))
    throw new Error("this campaign compared harnesses on reused tasks: it can be read, and a new one opened");
  if (eventsOf(events, "checker.admitted").length > 0)
    throw new Error("this campaign used later-admitted checkers: it can be read, and a new one opened");
}

export function openingOf(events: readonly LogEvent[], upTo = events.length): Opening | null {
  const data = eventsOf(events, "campaign.opened", upTo).at(-1)?.event.data;
  if (data === undefined) return null;
  const budget = asRecord(data.budget);
  const seats = asRecord(data.seats);
  const agentConfig = (named: JsonObject | null): AgentConfig | null =>
    isString(named?.model) && isString(named.effort) ? { model: named.model, effort: named.effort } : null;
  const roleConfig = (name: (typeof AGENT_ROLES)[number]) => agentConfig(asRecord(seats?.[name]));
  const terms = asRecord(data.terms);
  return {
    project: asString(data.project),
    budget:
      isNumber(budget?.dollars) && isNumber(budget.reserve)
        ? { dollars: budget.dollars, reserve: budget.reserve }
        : null,
    patience: maxStalledRoundsOf(events),
    seats: {
      builder: roleConfig("builder"),
      examiner: roleConfig("examiner"),
      reviewer: roleConfig("reviewer"),
    },
    attended: data.attended === true,
    judged: data.judged === true,
    ...(data.externalWebSearch === true ? { externalWebSearch: true } : {}),
    prompt: asString(data.prompt),
    ...(isString(data.seedDir) ? { seedDir: data.seedDir } : {}),
    solver: agentConfig(asRecord(data.solver)),
    terms: Object.fromEntries(
      TERMS.flatMap((term) => (isString(terms?.[term]) ? [[term, terms[term]]] : [])),
    ),
  };
}

export function planOf(
  events: readonly LogEvent[],
  beside: {
    readonly unprepared: boolean;
    readonly level: number;
    readonly target?: number | undefined;
    readonly solves?: number | undefined;
    readonly admits?: readonly string[] | undefined;
    readonly practice?: number | undefined;
    readonly currentInstrument?: string | undefined;
  },
  opening: Opening | null = openingOf(events),
): Plan {
  const recorded = eventsOf(events, SETTING).at(-1)?.event.data ?? {};
  const attended = opening?.attended === true;
  const cap = Number(opening?.terms.promotions);
  return {
    patience: maxStalledRoundsOf(events),
    unprepared: beside.unprepared,
    wanted: {
      target: isNumber(recorded.target) ? recorded.target : (beside.target ?? SIZE.tasks),
      level: beside.level,
      solves: isNumber(recorded.solves) ? recorded.solves : (beside.solves ?? SIZE.solves),
      judged: hasJudge(draftObjectiveOf(events)),
    },
    left: budgetLeft(events, opening),
    ...(opening === null ? {} : { budget: opening.budget?.dollars ?? null }),
    prompted: opening?.prompt != null,
    admits: [
      ...new Set([
        ...(beside.admits ?? []),
        ...(attended ? [] : unadmitted(events, undefined, "author")),
        ...(opening?.judged === true ? unadmitted(events, undefined, "judge") : []),
      ]),
    ],
    practice: beside.practice ?? null,
    promotions: Number.isInteger(cap) && cap > 0 ? cap : null,
    attended,
    ...keyIfDefined("currentInstrument", beside.currentInstrument),
  };
}

export function pauseKindsOf(after: string): readonly EventKind[] {
  const words = after.split("|");
  const isWord = (word: string): word is keyof typeof PAUSE_AFTER => Object.hasOwn(PAUSE_AFTER, word);
  if (!words.every(isWord) || (words.length > 1 && words.includes("next")))
    throw new Error(`--after takes ${Object.keys(PAUSE_AFTER).join(", ")}, or several but next joined by |`);
  return [...new Set(words.flatMap((word) => PAUSE_AFTER[word]))];
}

export const pauseCountOf = (
  events: readonly LogEvent[],
  kinds: readonly EventKind[],
  upTo = events.length,
): number =>
  eventsOf(events, kinds, upTo).filter(({ index, event: { kind, data } }) => {
    if (kind !== "campaign.move") return true;
    return (
      data.move === "compare" &&
      !eventsOf(events, "comparison.started", index).some(({ event }) => event.data.session === data.session)
    );
  }).length;

export function awaitingPromotion(events: readonly LogEvent[], upTo = events.length): string[] {
  const [reference, starter] = [referenceOf(events, upTo), starterIn(events, upTo)];
  if (reference === null) return [];
  const epoch = epochSlices(events, lastReports(events, "current", upTo), upTo).at(-1);
  return (epoch?.reports ?? []).flatMap(({ data: { old, fresh, reading } }) =>
    reading === "step" && old === reference && isString(fresh) && fresh !== reference && fresh !== starter
      ? [fresh]
      : [],
  );
}

export const awaitsReport = (after: string): boolean => after.split("|").includes("reported");

export const promotesSoon = (events: readonly LogEvent[], upTo = events.length): boolean =>
  openingOf(events, upTo)?.attended !== true && awaitingPromotion(events, upTo).length > 0;

export const pausePointReached = (
  events: readonly LogEvent[],
  after: string,
  base: number,
  upTo = events.length,
): boolean =>
  pauseCountOf(events, pauseKindsOf(after), upTo) > base &&
  !(awaitsReport(after) && promotesSoon(events, upTo));

const asksAblation = ({ event: { kind, data } }: ReturnType<typeof eventsOf>[number]) =>
  kind === "campaign.word" && data.word === PAUSE && data.after === ABLATION_AFTER;

export function ablationPause(events: readonly LogEvent[]): string | null {
  if (eventsOf(events, "campaign.word").some(asksAblation) || promotesSoon(events)) return null;
  const reports = lastReports(events);
  const starter = starterIn(events);
  const candidates = reports.filter(
    ({ data }) =>
      (data.reading === "step" || data.reading === "no-step") && (starter === null || data.fresh !== starter),
  ).length;
  return candidates >= ABLATION_COMPARISONS ? `--ablation (${plural(reports.length, "comparison")})` : null;
}

export function isAblationPaused(events: readonly LogEvent[]): boolean {
  const last = eventsOf(events, ["campaign.word", ...RESUMED_KINDS]).findLast(
    (each) => each.event.kind !== "campaign.word" || asksAblation(each),
  );
  if (last?.event.kind !== "campaign.word") return false;
  const durable = eventsOf(events, "build.started")[0]?.event.data.durable === true;
  return !unfinished(events).some(({ of }) => of === "exam" || (of === "build" && !durable));
}

function pauseReachedAt(
  events: readonly LogEvent[],
  event: LogEvent,
  index: number,
  upTo = events.length,
): {
  readonly reached: number;
  readonly reachedIndex: number;
  readonly bounded: boolean;
  readonly immediate?: true;
} | null {
  const { after, base } = event.data;
  const baseHit = { reached: Date.parse(event.at), reachedIndex: index };
  if (after === ABLATION_AFTER) return { ...baseHit, bounded: true, immediate: true as const };
  if (!isString(after) || after === "next" || !isNumber(base)) return { ...baseHit, bounded: false };
  let kinds: readonly EventKind[];
  try {
    kinds = pauseKindsOf(after);
  } catch {
    return { ...baseHit, bounded: true };
  }
  if (!pausePointReached(events, after, base, upTo)) return null;
  const affectKinds: readonly EventKind[] = awaitsReport(after)
    ? [...kinds, "harness.promoted", "harness.reverted"]
    : kinds;
  const step = eventsOf(events, affectKinds, upTo).findLast(
    ({ index: at }) => at > index && !pausePointReached(events, after, base, at - 1),
  );
  return step === undefined
    ? { ...baseHit, bounded: true }
    : { reached: Date.parse(step.event.at), reachedIndex: step.index, bounded: true };
}

export const pauseWaitMs = (wallSeconds: number): number => wallSeconds * 1000 + 60_000;

export function reachedPausesSince(events: readonly LogEvent[], since: number, upTo = events.length) {
  const hits: ({ readonly event: LogEvent } & NonNullable<ReturnType<typeof pauseReachedAt>>)[] = [];
  for (const { event, index } of eventsOf(events, "campaign.word", upTo).toReversed()) {
    if (logIndexOf(event, index) < since) break;
    if (event.data.word !== PAUSE) continue;
    const hit = pauseReachedAt(events, event, index, upTo);
    if (hit !== null) hits.push({ event, ...hit });
  }
  return hits;
}

export const boundedPause = (events: readonly LogEvent[], since: number): boolean =>
  reachedPausesSince(events, since).some(({ bounded }) => bounded) &&
  !pendingSignals(events).some(({ kind }) => kind === "stop");

export const paused = (
  events: readonly LogEvent[],
  since: number,
  now: number,
  wallSeconds: number,
): boolean =>
  reachedPausesSince(events, since).some(
    (found) =>
      found.immediate !== true &&
      now - found.reached < (found.bounded ? PAUSE_STOP_WINDOW_MS : pauseWaitMs(wallSeconds) + 60_000),
  );

export function pendingSignals(events: readonly LogEvent[]): ControlSignal[] {
  const acknowledged = new Set(
    eventsOf(events, ANSWER_KINDS).flatMap(({ event: { data } }) => asNumbers(data.answers)),
  );
  return eventsOf(events, "campaign.word").flatMap(({ index, event }) => {
    const kind = SIGNAL_KINDS.find((each) => each === event.data.word);
    const at = logIndexOf(event, index);
    return kind === undefined || acknowledged.has(at)
      ? []
      : [{ at, kind, why: textOf(event.data.why), dollars: asNumber(event.data.dollars) }];
  });
}
