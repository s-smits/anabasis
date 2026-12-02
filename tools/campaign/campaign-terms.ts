/**
 * Shared campaign flags, opening persistence, comparison selection, and move helpers for
 * `harness-builder.ts` and `campaign-actions.ts`.
 */
import { STARTED, startOf } from "#src/campaign/comparison.ts";
import { frontierOverlap, OVERLAP_LIMIT } from "#src/campaign/round.ts";
import { supplyRun, tasksToAskFor } from "#src/campaign/scheduler.ts";
import { comparisonsOf, cutShort, type Plan } from "#src/campaign/state.ts";
import { type ScheduledAction, short } from "#src/campaign/move.ts";
import { type Opening, openingOf, planOf, SEATS, type Seat, TERMS } from "#src/campaign/opening.ts";
import type { ControlSignal } from "#src/campaign/signal.ts";
import { draftOf } from "#src/examiner/draft.ts";
import type { Session } from "#src/examiner/session.ts";
import { frozenChecker } from "#src/kernel/acceptance.ts";
import { hasJudge } from "#src/kernel/contract.ts";
import { append, CALL_KINDS, eventsOf, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { type Cap, latestBuilt, PATIENCE, referenceOf } from "#src/kernel/reports.ts";
import { mkdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { asRecord, isNumber, isString, type JsonObject } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { dirname } from "#src/meta/path.ts";
import { parseArgs } from "#src/meta/process.ts";
import { sameJsonValue } from "#src/meta/stable-json.ts";
import { openCampaign, PACK_OPTIONS, packNamed, projectOf } from "./campaign.ts";
import type { Host } from "./host.ts";
import { PRACTICE, runPrepare, ungated } from "./prepare.ts";
import { runPromote } from "./promote.ts";
import type { DraftAuditor } from "../eval/draft.ts";
import {
  type Campaign,
  COMPARISON_OPTIONS,
  assertKnownReviewer,
  capRead,
  knownReviewer,
  SESSION_OPTIONS,
  type Seated,
  solved,
} from "./round.ts";
import { SETTING_OPTIONS } from "./setting.ts";

export interface Seats {
  readonly seated: Seated;
  readonly examine?: Session<"write"> | undefined;
  readonly draft?: Session<"draft"> | undefined;
  readonly audit?: DraftAuditor | null | undefined;
  readonly host?: Host | undefined;
  readonly prepare?: typeof runPrepare | undefined;
  readonly unreviewed?: boolean | undefined;
}

export interface Turn {
  readonly events: readonly LogEvent[];
  readonly plan: Plan;
  readonly opening: Opening;
  readonly values: Values;
  readonly seats: Seats;
  readonly held: Seated;
  readonly campaign: Campaign | null;
}

export type Values = ReturnType<typeof flagsOf>;

type TurnSource = Pick<Turn, "values" | "opening" | "seats" | "held" | "campaign"> & {
  readonly log: string;
};

const DEFAULTS = { reserve: COMPARISON_OPTIONS.reserve.default, effort: "high" } as const;
const STR = { type: "string" } as const;
const BOOL = { type: "boolean", default: false } as const;

const FLAG_SPECS = {
  name: [PACK_OPTIONS.name, "the campaign, and its folder .ana/d2/<name>; required"],
  project: [STR, "the project the campaign is filed under; required at its opening, kept after"],
  prompt: [STR, "the operator's prompt, for a campaign whose Examiner drafts its exam"],
  "prompt-file": [STR, "the operator's prompt, read from a file (see --prompt)"],
  budget: [STR, "the campaign's total in dollars; each move's cap is what is left of it"],
  reserve: [
    STR,
    `what one solve is held at, in dollars; the campaign ends when less is left (${DEFAULTS.reserve})`,
  ],
  patience: [
    STR,
    `improvement patience (moves without a gain) and supply patience (readings without room) (${String(PATIENCE)})`,
  ],
  builder: [SESSION_OPTIONS.builder, "the Builder's model"],
  "builder-effort": [STR, "the Builder's effort"],
  examiner: [STR, "the Examiner's model"],
  "examiner-effort": [STR, "the Examiner's effort"],
  reviewer: [COMPARISON_OPTIONS.reviewer, "the Referee's model; a paid campaign needs one"],
  "reviewer-effort": [STR, "the Referee's effort"],
  solver: [SETTING_OPTIONS.solver, "the solver's model: part of the setting, fixed once recorded"],
  "solver-effort": [SETTING_OPTIONS["solver-effort"], "the solver's effort (setting)"],
  "solver-window": [
    SETTING_OPTIONS["solver-window"],
    "the context at which the solver compacts, in tokens (setting)",
  ],
  "solve-minutes": [SETTING_OPTIONS["solve-minutes"], "a solve's deadline in minutes (setting)"],
  "solve-model-turns": [SETTING_OPTIONS["solve-model-turns"], "a solve's model turn limit (setting)"],
  target: [COMPARISON_OPTIONS.target, "frontier tasks a comparison scores (setting; 24)"],
  solves: [SETTING_OPTIONS.solves, "rollouts per arm on each scored task (setting; 2)"],
  level: [STR, "the step test's level: one reading at or under it promotes (0.02)"],
  minutes: [STR, "a Builder conversation's deadline in minutes of its own time (1440)"],
  turns: [STR, "a Builder conversation's session turn limit (300)"],
  practice: [STR, "practice tasks released after each reading or promotion, at most half of what is held"],
  admit: [
    STR,
    "author-computed checks admitted by name under --hitl (judged items use tools/eval/accept.ts --admit-judge)",
  ],
  promotions: [
    STR,
    "the promotions after which the campaign ends on the operator's word; none to lift it (none)",
  ],
  moves: [STR, "the most campaign moves this run makes"],
  handover: [STR, "a directory, outside the repository, to write what the campaign hands over at its end"],
  loaded: [BOOL, "start solves without waiting for the host's load"],
  "dry-run": [BOOL, "print the table's advice and make no move"],
  hitl: [
    { type: "boolean" } as const,
    "the operator in the loop: freezing, admitting and promoting wait for the operator's word; kept until --no-hitl",
  ],
  "past-stop": [COMPARISON_OPTIONS["past-stop"], "the operator's reason to go on past the stop rule, logged"],
} as const;

type FlagOptions = { [K in keyof typeof FLAG_SPECS]: (typeof FLAG_SPECS)[K][0] };
// SAFETY: every key of `FLAG_SPECS` carries its `parseArgs` option spec at index 0.
const OPTIONS = Object.fromEntries(
  Object.entries(FLAG_SPECS).map(([name, [spec]]) => [name, spec]),
) as FlagOptions;

const OPENED = "campaign.opened";
export const MOVED = "campaign.move";
export const IDLE = 3;
export const LED = "led";
export const CHOSE = "the Builder's own move in its campaign conversation";
const SCRIPTED = "claude/claude-opus-5-5";

export const moved = (
  log: string,
  { move, code, why }: Pick<ScheduledAction, "move" | "code" | "why">,
  named: JsonObject = {},
) => append(log, MOVED, { move, code, why, ...named });

export async function prepared(
  { seats, values, campaign }: Pick<Turn, "seats" | "values" | "campaign">,
  practice: number | undefined,
  heldBack?: (events: readonly LogEvent[]) => boolean,
): Promise<number> {
  return (seats.prepare ?? runPrepare)({
    campaign: campaign ?? (await openCampaign(packNamed(values))),
    practice: practice ?? PRACTICE,
    level: Number(values.level ?? COMPARISON_OPTIONS.level.default),
    heldBack,
  });
}

export const awaitsOperator = (name: string, harness: string): string =>
  `under --hitl a promotion is the operator's word: bun tools/campaign/promote.ts --name ${name} --harness ${harness} --yes, or run this command with --no-hitl`;

export async function promoteMade(
  log: string,
  owed: Extract<ScheduledAction, { move: "promote" }>,
): Promise<void> {
  moved(log, owed, { harness: owed.harness });
  await runPromote(log, owed.harness, "record");
}

export function revertMade(log: string, owed: Extract<ScheduledAction, { move: "revert" }>): void {
  const from = referenceOf(read(log, TRACE_KINDS)) ?? "starter";
  moved(log, owed, { harness: owed.harness });
  append(log, "harness.reverted", { harness: owed.harness, from, reason: owed.why });
}

export const flagsOf = (args: readonly string[]) =>
  parseArgs({ args: [...args], options: OPTIONS, allowNegative: true }).values;

export function flagsHelp(): string {
  const entries = Object.entries(FLAG_SPECS);
  const wide = Math.max(...entries.map(([named]) => named.length));
  return entries.map(([named, [, said]]) => `  --${named.padEnd(wide)}  ${said}`).join("\n");
}

const counted = (count: number, what: string): void => {
  if (!Number.isInteger(count) || count < 1) throw new Error(`${what} are a whole number of at least one`);
};

const seatOf = (
  model: string | undefined,
  effort: string | undefined,
  kept: Seat | null | undefined,
): Seat | null => {
  const named = model ?? kept?.model;
  return named === undefined ? null : { model: named, effort: effort ?? kept?.effort ?? DEFAULTS.effort };
};

export function opened(
  log: string,
  values: Values,
  seats: "paid" | "scripted",
  heard: readonly ControlSignal[] = [],
): Opening {
  const events = read(log, CALL_KINDS);
  const was = openingOf(events);
  const dollars = heard.at(-1)?.dollars ?? values.budget ?? was?.budget?.dollars;
  if (seats === "paid" && values.budget === undefined && was?.budget == null) {
    throw new Error(
      "name --budget, the dollars this campaign may bill in all: each move is held to what is left of it, and the campaign ends where less is left than one solve is held at",
    );
  }
  const budget =
    dollars === undefined
      ? null
      : capRead(String(dollars), values.reserve ?? String(was?.budget?.reserve ?? DEFAULTS.reserve));
  const file = values["prompt-file"];
  const givenPrompt = (
    values.prompt ?? (file === undefined ? undefined : readFileSync(file, "utf8"))
  )?.trim();
  if (givenPrompt === "") throw new Error("the prompt is empty");
  const prompt = givenPrompt ?? was?.prompt ?? null;
  if (prompt === null) {
    throw new Error(`give the prompt the campaign opens from with --prompt: ${log} holds none`);
  }
  const solver = seatOf(
    values.solver,
    values.solver === undefined ? undefined : values["solver-effort"],
    was?.solver,
  );
  if (solver === null) {
    throw new Error(
      "name --solver: a campaign that opens from a prompt has no record to take its solver from",
    );
  }
  if (was !== null && was.prompt !== prompt && draftOf(events) !== null) {
    throw new Error(
      "the campaign's exam was drafted from another prompt than this command gives: a prompt names one campaign, and another takes a name of its own",
    );
  }
  const resolvedSeats: Opening["seats"] = {
    builder: seatOf(values.builder, values["builder-effort"], was?.seats.builder),
    examiner: seatOf(values.examiner, values["examiner-effort"], was?.seats.examiner),
    reviewer: seatOf(values.reviewer, values["reviewer-effort"], was?.seats.reviewer),
  };
  const began = events.findLast(({ kind, data }) => kind === STARTED && isNumber(data.level))?.data.level;
  if (isNumber(began) && values.level !== undefined && Number(values.level) !== began) {
    throw new Error(
      `--level ${values.level}: the campaign's comparisons began at level ${String(began)}, and a term is never moved after a result. Drop the flag; another level is another campaign`,
    );
  }
  const attended = values.hitl ?? was?.attended ?? false;
  const judged = !attended && resolvedSeats.reviewer !== null && knownReviewer(resolvedSeats.reviewer.model);
  const opening: Opening = {
    project: projectOf(log, values.project, was),
    budget,
    patience: values.patience === undefined ? (was?.patience ?? PATIENCE) : Number(values.patience),
    seats: resolvedSeats,
    attended,
    judged,
    prompt,
    solver,
    terms: {
      level: COMPARISON_OPTIONS.level.default,
      ...was?.terms,
      ...Object.fromEntries(
        TERMS.flatMap((term) => (values[term] === undefined ? [] : [[term, values[term]]])),
      ),
      ...keyIfDefined("level", isNumber(began) ? String(began) : undefined),
    },
  };
  if (seats === "paid") {
    if (resolvedSeats.reviewer === null) {
      throw new Error("name --reviewer: a paid campaign needs a Referee to rule its rejections");
    }
    if (frozenChecker(events) !== null && hasJudge(draftOf(events)?.objective)) {
      assertKnownReviewer(resolvedSeats.reviewer.model);
    }
  }
  counted(
    opening.patience,
    `--patience ${String(values.patience)}: the moves without a gain the campaign bears in a row`,
  );
  const cap = opening.terms.promotions;
  if (cap !== undefined && cap !== "none") {
    counted(Number(cap), `--promotions ${cap}: the promotions before the campaign ends`);
  }
  const record: JsonObject = {
    project: opening.project,
    budget: opening.budget === null ? null : { ...opening.budget },
    patience: opening.patience,
    seats: Object.fromEntries(
      SEATS.map((each) => [each, opening.seats[each] === null ? null : { ...opening.seats[each] }]),
    ),
    ...keyIfDefined("attended", opening.attended || undefined),
    ...keyIfDefined("judged", opening.judged || undefined),
    ...keyIfDefined("prompt", opening.prompt ?? undefined),
    ...keyIfDefined("solver", opening.solver === null ? undefined : { ...opening.solver }),
    terms: { ...opening.terms },
  };
  const { answers: _heard, led: _led, ...kept } = events.findLast(({ kind }) => kind === OPENED)?.data ?? {};
  if (!values["dry-run"] && (heard.length > 0 || !sameJsonValue(kept, record))) {
    mkdirSync(dirname(log), { recursive: true });
    append(log, OPENED, {
      ...record,
      ...keyIfDefined("answers", heard.length === 0 ? undefined : heard.map(({ at }) => at)),
    });
  }
  return opening;
}

export function idleOf(events: readonly LogEvent[]): number {
  const since = events.slice((eventsOf(events, "campaign.ended").at(-1)?.index ?? -1) + 1);
  const counts = new Map<string, number>();
  for (const { data } of since) {
    if (isString(data.session)) counts.set(data.session, (counts.get(data.session) ?? 0) + 1);
  }
  const cut = new Set([
    ...since.filter(cutShort).map(({ data }) => data.session),
    ...[...counts].flatMap(([session, seen]) => (seen === 1 ? [session] : [])),
  ]);
  const moves = since.flatMap(({ kind, data }) => (kind === MOVED && !cut.has(data.session) ? [data] : []));
  return moves.length - 1 - moves.findLastIndex(({ move }) => move !== "build");
}

export function nextId(events: readonly LogEvent[], prefix: string): string {
  const taken = events.flatMap(({ data }) => {
    const id = isString(data.session) && data.session.startsWith(`${prefix}-`) ? data.session : "";
    const nth = Number(id.slice(prefix.length + 1));
    return Number.isInteger(nth) ? [nth] : [];
  });
  return `${prefix}-${String(Math.max(0, ...taken) + 1)}`;
}

export function sharedOf({ plan, opening, values, seats }: Turn): {
  readonly cap: Cap | undefined;
  readonly reviewer: Seat | null;
  readonly pastStop: string | undefined;
} {
  return {
    cap:
      plan.left == null
        ? undefined
        : { dollars: Number(plan.left.dollars.toFixed(2)), reserve: plan.left.reserve },
    reviewer: seats.unreviewed === true ? null : opening.seats.reviewer,
    pastStop: values["past-stop"],
  };
}

export function examinerRun(turn: Turn, session: string, kind: "draft" | "write") {
  const { examiner } = turn.opening.seats;
  if (turn.seats.seated === solved && examiner === null) {
    throw new Error("name --examiner: the campaign needs an Examiner session");
  }
  const wanting = kind === "draft" ? 0 : tasksToAskFor(turn.events, turn.plan);
  return {
    session,
    examiner: { model: examiner?.model ?? SCRIPTED, effort: examiner?.effort ?? DEFAULTS.effort },
    tasks: wanting > 0 ? wanting : undefined,
  };
}

type CompareMove = Extract<ScheduledAction, { move: "compare" }>;

export const readAgainst = (events: readonly LogEvent[], fresh: string, reference: string): boolean =>
  comparisonsOf(events).some((each) => each.fresh === fresh && each.old === reference);

export function selectComparison(input: {
  readonly events: readonly LogEvent[];
  readonly plan: Plan;
  readonly decided: ScheduledAction;
  readonly working: string;
  readonly reference: string;
  readonly contractHash: () => string;
  readonly hasExaminer: boolean;
  readonly examiningSession: string | null;
}):
  | { readonly move: CompareMove; readonly froze?: string; readonly note: string }
  | { readonly refused: string } {
  const { events, plan, decided, working, reference, hasExaminer, examiningSession } = input;
  const latest = latestBuilt(events);
  if (working === reference) {
    return decided.move === "compare"
      ? {
          move: decided,
          note: `harness/ is the reference harness, so the ${decided.fresh} harness was read against it.`,
        }
      : { refused: "harness/ is the reference harness: there is nothing to compare until it changes." };
  }
  if (decided.move === "compare" && decided.fresh === "starter") {
    return {
      move: decided,
      note: "The table's comparison of the starter ran first: compare reads harness/ next.",
    };
  }
  if (decided.move === "compare" && decided.fresh === "latest" && working === latest) {
    return { move: decided, note: "" };
  }
  if (readAgainst(events, working, reference)) {
    return {
      refused: `harness/ is harness ${short(working)}, which a comparison has read against the reference, and nothing in it has changed since: there is nothing new to compare. Between equal harnesses one comparison reads a step as often as its level, and a harness changed in little draws that chance again.`,
    };
  }
  if (hasExaminer && supplyRun(events, plan) < plan.patience) {
    const repeat = frontierOverlap(events, plan.wanted.target, input.contractHash(), reference);
    if (repeat !== null && repeat.ratio >= OVERLAP_LIMIT) {
      const nextStep =
        examiningSession === null
          ? "Call examine to hold out fresh tasks before comparing another candidate."
          : `Examiner session ${examiningSession} is already writing tasks; call wait before comparing another candidate.`;
      return {
        refused: `This comparison would draw ${String(repeat.overlap)} of ${String(repeat.total)} frontier tasks (${String(Math.round(repeat.ratio * 100))}%) already scored in comparison ${repeat.priorSession}. ${nextStep}`,
      };
    }
  }
  return {
    move: { move: "compare", code: LED, fresh: working, reference: "promoted", why: CHOSE },
    note: "",
    ...keyIfDefined("froze", working === latest ? undefined : working),
  };
}

export function comparisonOf(decided: CompareMove, turn: Turn) {
  const { events, values } = turn;
  const { cap: sharedCap, reviewer, pastStop } = sharedOf(turn);
  const session = decided.id ?? nextId(events, "g");
  const start = decided.id === undefined ? null : (startOf(events, decided.id) ?? {});
  const startCap = asRecord(start?.cap);
  const level =
    start !== null && isNumber(start.level)
      ? start.level
      : Number(values.level ?? COMPARISON_OPTIONS.level.default);
  const cap: Cap | undefined =
    start === null
      ? sharedCap
      : isNumber(startCap?.dollars) && isNumber(startCap?.reserve)
        ? { dollars: startCap.dollars, reserve: startCap.reserve }
        : undefined;
  const predict = start !== null && isString(start.prediction) ? start.prediction : undefined;
  return {
    session,
    id: session,
    fresh: decided.fresh,
    reference: decided.reference,
    level,
    defects: Number(COMPARISON_OPTIONS.defects.default),
    cap,
    reviewer,
    predict,
    pastStop,
    moved: {
      session,
      reference: decided.reference,
      fresh: decided.fresh,
      level,
      ...keyIfDefined("cap", cap === undefined ? undefined : { dollars: cap.dollars, reserve: cap.reserve }),
      ...keyIfDefined("predict", predict),
    } satisfies JsonObject,
  };
}

export function turnOf({ log, values, opening, seats, held, campaign }: TurnSource): Turn {
  const events = read(log);
  return {
    events,
    opening,
    values,
    seats,
    held,
    campaign,
    plan: planOf(
      events,
      {
        unprepared: campaign !== null && ungated(campaign, events).length > 0,
        level: Number(values.level ?? COMPARISON_OPTIONS.level.default),
        target: values.target === undefined ? undefined : Number(values.target),
        pastStop: values["past-stop"],
        admits: (values.admit ?? "").split(",").flatMap((id) => (id.trim() === "" ? [] : [id.trim()])),
        practice: values.practice === undefined ? PRACTICE : Number(values.practice),
      },
      opening,
    ),
  };
}
