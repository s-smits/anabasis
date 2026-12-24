import { draftOf } from "../examiner/draft.ts";
import { codeObjective, hasJudge } from "../kernel/contract.ts";
import { CALL_KINDS, type EventKind, eventsOf, type LogEvent, read } from "../kernel/log.ts";
import { type Cap, maxStalledRoundsOf } from "../kernel/reports.ts";
import { billedAll } from "../kernel/meter.ts";
import { SIZE } from "../kernel/size.ts";
import { unadmitted } from "../kernel/acceptance.ts";
import { asRecord, asString, isNumber, isString, type JsonObject } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import type { Plan } from "./state.ts";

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

export const TERMS = ["level", "minutes", "turns", "practice", "promotions"] as const;
export type Terms = Readonly<Partial<Record<(typeof TERMS)[number], string>>>;

export const AGENT_ROLES = ["builder", "examiner", "reviewer"] as const;
const SETTING = "campaign.setting";
const FLYING = new Map<string, number>();

const UNBILLED: ReadonlySet<EventKind> = new Set([
  ...CALL_KINDS,
  "verdict",
  "condition.recorded",
  "exam.drafted",
  "exam.revised",
  "checker.admitted",
  "task.proposed",
  "task.feasible",
  "task.gate",
  "task.state",
]);

export function inFlight(log: string): number {
  return FLYING.get(log) ?? 0;
}

export function budgetLeft(events: readonly LogEvent[], opening = openingOf(events)): Cap | null {
  const budget = opening?.budget;
  return budget === null || budget === undefined
    ? null
    : { dollars: budget.dollars - billedAll(events), reserve: budget.reserve };
}

export class BudgetExhausted extends Error {
  constructor() {
    super("campaign budget exhausted");
  }
}

export function affords(log: string, count: number): boolean {
  const left = budgetLeft(read(log, UNBILLED));
  return left === null || left.dollars >= (inFlight(log) + count) * left.reserve;
}

export async function flying<T>(log: string, run: () => Promise<T>): Promise<T> {
  FLYING.set(log, inFlight(log) + 1);
  try {
    return await run();
  } finally {
    FLYING.set(log, inFlight(log) - 1);
  }
}

export function openingOf(events: readonly LogEvent[]): Opening | null {
  const data = eventsOf(events, "campaign.opened").at(-1)?.event.data;
  if (data === undefined) return null;
  const budget = asRecord(data.budget);
  const agentConfig = (named: JsonObject | null): AgentConfig | null =>
    isString(named?.model) && isString(named.effort) ? { model: named.model, effort: named.effort } : null;
  const roleConfig = (name: (typeof AGENT_ROLES)[number]) =>
    agentConfig(asRecord(asRecord(data.seats)?.[name]));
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
      TERMS.flatMap((term) => {
        const named = terms?.[term];
        return isString(named) ? [[term, named]] : [];
      }),
    ),
  };
}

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
  const recorded = eventsOf(events, SETTING).at(-1)?.event.data;
  const named = recorded?.target;
  const cap = Number(opening?.terms.promotions);
  const autoAuthor = opening?.attended === true ? [] : unadmitted(events, undefined, "author");
  const autoJudge = opening?.judged === true ? unadmitted(events, undefined, "judge") : [];
  const draftedObj = draftOf(events)?.objective;
  const judgedMode = !hasJudge(draftedObj)
    ? undefined
    : codeObjective(draftedObj) === undefined
      ? true
      : ("tie-break" as const);
  return {
    patience: maxStalledRoundsOf(events),
    unprepared: beside.unprepared,
    wanted: {
      target: isNumber(named) ? named : (beside.target ?? SIZE.tasks),
      level: beside.level,
      solves: isNumber(recorded?.solves) ? recorded.solves : SIZE.solves,
      ...keyIfDefined("judged", judgedMode),
    },
    left: budgetLeft(events, opening),
    prompted: opening?.prompt !== null && opening?.prompt !== undefined,
    pastStop: beside.pastStop ?? null,
    admits: [...new Set([...(beside.admits ?? []), ...autoAuthor, ...autoJudge])],
    practice: beside.practice ?? null,
    promotions: Number.isInteger(cap) && cap > 0 ? cap : null,
    attended: opening?.attended === true,
    ...keyIfDefined("currentInstrument", beside.currentInstrument),
  };
}
