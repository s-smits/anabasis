import type { Draft } from "../examiner/draft.ts";
import { unadmitted } from "../kernel/acceptance.ts";
import { SIZE } from "../kernel/compare.ts";
import type { Limits } from "../kernel/solves.ts";
import { codeObjective, hasJudge, type Objective } from "../kernel/contract.ts";
import {
  CALL_KINDS,
  eachEvent,
  type EventKind,
  eventsOf,
  type LogEvent,
  logIndexOf,
  read,
  readCompact,
} from "../kernel/log.ts";
import { billedAll } from "../kernel/meter.ts";
import { type Cap, lastReports, maxStalledRoundsOf, referenceOf } from "../kernel/reports.ts";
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
  keyIfNotNull,
  textOf,
} from "../meta/json-shape.ts";
import { dirname, join } from "../meta/path.ts";
import { hashJsonValue } from "../meta/digest.ts";
import type { Plan } from "./admission.ts";
import { TRACE_ROLES, traceKind, unfinished } from "../kernel/trace.ts";
import { plural } from "../meta/text.ts";
import { epochsOf, retainedPromotedDigests, starterAction, starterIn } from "./climb.ts";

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
export const ABLATION = { comparisons: 4, promotions: 2 } as const;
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
  const { solver, minutes, turns, modelTurns, target, solves } =
    eventsOf(events, SETTING).at(-1)?.event.data ?? {};
  const by = asRecord(solver);
  if (isNumber(turns) && turns !== LIMITS.turns)
    throw new Error(
      `the campaign's setting was recorded with ${String(turns)} prompts a solve, and this source gives every solve ${String(LIMITS.turns)}: no tally on record speaks for it. Run it from the commit it was recorded at`,
    );
  if (!isNumber(minutes) || !isNumber(target) || (modelTurns !== null && !isNumber(modelTurns))) return null;
  const parsedSolver =
    isString(by?.model) && isString(by.effort) && (by.window === undefined || isNumber(by.window))
      ? { model: by.model, effort: by.effort, ...keyIfNotNull("window", asNumber(by.window)) }
      : null;
  if (solver !== null && parsedSolver === null) return null;
  const lastSolves = eventsOf(events, "comparison.started").at(-1)?.event.data.solves;
  return {
    solver: parsedSolver,
    minutes,
    modelTurns,
    target,
    solves: isNumber(solves) ? solves : isNumber(lastSolves) ? lastSolves : SIZE.solves,
  };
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

export function openingOf(events: readonly LogEvent[], upTo = events.length - 1): Opening | null {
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

export function readOpeningProject(path: string): string | null {
  let found: string | null = null;
  eachEvent(
    path,
    (event) => {
      found = asString(event.data.project);
      if (found !== null) return false;
    },
    (k) => k !== "campaign.opened",
  );
  return found;
}

export const judgedModeOf = (objective: Objective | undefined): true | "tie-break" | undefined =>
  !hasJudge(objective) ? undefined : codeObjective(objective) === undefined ? true : "tie-break";

export function planOf(
  events: readonly LogEvent[],
  beside: {
    readonly unprepared: boolean;
    readonly level: number;
    readonly target?: number | undefined;
    readonly pastStop?: string | undefined;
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
      solves: isNumber(recorded.solves) ? recorded.solves : SIZE.solves,
      ...keyIfDefined("judged", judgedModeOf(draftObjectiveOf(events))),
    },
    left: budgetLeft(events, opening),
    prompted: opening?.prompt != null,
    pastStop: beside.pastStop ?? null,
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
  upTo = events.length - 1,
): number =>
  kinds.reduce(
    (sum, kind) =>
      sum +
      (kind === "comparison.reported"
        ? eventsOf(events, kind, upTo).filter(
            ({ event: { data } }) =>
              data.abandoned !== true && (isString(data.session) || isString(data.comparison)),
          ).length
        : eventsOf(events, kind, upTo).length),
    0,
  );

const starterOf = (
  events: readonly LogEvent[],
  reports: ReturnType<typeof lastReports>,
  upTo = events.length - 1,
): string | null => starterIn(events, upTo) ?? reports.map(({ data }) => data.starter).find(isString) ?? null;

export function pendingAfterReport(events: readonly LogEvent[], upTo = events.length - 1): string[] {
  const [reports, reference, last] = [
    lastReports(events, "current", upTo),
    referenceOf(events, upTo),
    epochsOf(events, false, upTo).at(-1),
  ];
  const starter = starterOf(events, reports, upTo);
  const since = last?.from ?? 0;
  const action = starterAction(last);
  return [
    ...(reference !== null &&
    reports.some(
      ({ index, data }) =>
        index >= since &&
        data.old === reference &&
        isString(data.fresh) &&
        data.fresh !== reference &&
        data.fresh !== starter &&
        data.reading === "step",
    )
      ? ["the promotion of a reported step"]
      : []),
    ...(action === "check" ? ["a starter comparison that tallies a task under the newest promotion"] : []),
    ...(action === "revert" ? ["the revert of an unconfirmed promotion"] : []),
  ];
}

export const pausePointReached = (
  events: readonly LogEvent[],
  after: string,
  base: number,
  upTo = events.length - 1,
): boolean =>
  pauseCountOf(events, pauseKindsOf(after), upTo) > base &&
  (after !== "reported" || pendingAfterReport(events, upTo).length === 0);

export function ablationPause(events: readonly LogEvent[]): string | null {
  if (
    eventsOf(events, "campaign.word").some(
      ({ event: { data } }) => data.word === PAUSE && data.after === ABLATION_AFTER,
    ) ||
    pendingAfterReport(events).length > 0
  )
    return null;
  const reports = lastReports(events);
  const starter = starterOf(events, reports);
  const candidates = reports.filter(({ data }) => starter === null || data.fresh !== starter).length;
  const promoted = retainedPromotedDigests(events).length;
  if (promoted >= ABLATION.promotions)
    return `--ablation (${plural(promoted, "promotion")} in ${plural(reports.length, "comparison")})`;
  return candidates >= ABLATION.comparisons
    ? `--ablation (${plural(reports.length, "comparison")}, ${plural(promoted, "promotion")})`
    : null;
}

export function isAblationPaused(events: readonly LogEvent[]): boolean {
  const ablationAt =
    eventsOf(events, "campaign.word").findLast(
      ({ event: { data } }) => data.word === PAUSE && data.after === ABLATION_AFTER,
    )?.index ?? -1;
  if (ablationAt === -1 || eventsOf(events, RESUMED_KINDS).some(({ index }) => index > ablationAt))
    return false;
  const durable = eventsOf(events, "build.started")[0]?.event.data.durable === true;
  return !unfinished(events).some(({ of }) => of === "exam" || (of === "build" && !durable));
}

function pauseReachedAt(
  events: readonly LogEvent[],
  event: LogEvent,
  index: number,
  upTo = events.length - 1,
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
  let [reachedAt, reachedIndex] = [event.at, index];
  const affectKinds: readonly EventKind[] =
    after === "reported" ? [...kinds, "harness.promoted", "harness.reverted"] : kinds;
  for (const step of eventsOf(events, affectKinds, upTo).toReversed()) {
    if (step.index <= index) break;
    if (!pausePointReached(events, after, base, step.index - 1)) {
      [reachedAt, reachedIndex] = [step.event.at, step.index];
      break;
    }
  }
  return { reached: Date.parse(reachedAt), reachedIndex, bounded: true };
}

export const pauseWaitMs = (wallSeconds: number): number => wallSeconds * 1000 + 60_000;

export function reachedPausesSince(events: readonly LogEvent[], since: number, upTo = events.length - 1) {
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
