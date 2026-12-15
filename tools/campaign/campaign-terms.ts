import { STARTED, startOf } from "#src/campaign/comparison.ts";
import { needsStarterCheck, starterIn } from "#src/campaign/climb.ts";
import { type ScheduledAction, short } from "#src/campaign/move.ts";
import {
  affords,
  AGENT_ROLES,
  BudgetExhausted,
  flying,
  inFlight,
  openingOf,
  planOf,
  TERMS,
} from "#src/campaign/opening.ts";
import type { AgentConfig, Opening } from "#src/campaign/opening.ts";
import { frontierOverlap, OVERLAP_LIMIT } from "#src/campaign/round.ts";
import { CRASHES_IN_A_ROW, supplyRun, tasksToAskFor } from "#src/campaign/scheduler.ts";
import { ABLATION_AFTER, ablationPause, type ControlSignal, PAUSE, paused } from "#src/campaign/signal.ts";
import { comparisonsOf, crashedRun, type Plan, sessionInterrupted } from "#src/campaign/state.ts";
import { draftOf } from "#src/examiner/draft.ts";
import type { Session } from "#src/examiner/session.ts";
import { checkerDigest, frozenChecker } from "#src/kernel/acceptance.ts";
import { hasJudge } from "#src/kernel/contract.ts";
import { append, CALL_KINDS, eachEvent, eventsOf, read, TRACE_KINDS } from "#src/kernel/log.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import {
  type Cap,
  lastReports,
  latestBuilt,
  MAX_STALLED_ROUNDS,
  referenceOf,
  headroomStatus as reportHeadroomStatus,
} from "#src/kernel/reports.ts";
import { SIZE } from "#src/kernel/size.ts";
import { mkdirSync, readFileSync, statSync } from "#src/meta/filesystem.ts";
import { asRecord, isNumber, isString, type JsonObject } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { availableParallelism, loadavg } from "#src/meta/os.ts";
import { dirname, resolve } from "#src/meta/path.ts";
import { parseArgs } from "#src/meta/process.ts";
import { sameJsonValue } from "#src/meta/stable-json.ts";
import { waiting, waitOut } from "#src/solver/run.ts";
import type { DraftAuditor } from "../eval/draft.ts";
import {
  FORK_OPTIONS,
  openCampaign,
  PACK_OPTIONS,
  packNamed,
  projectOf,
  SETTING_OPTIONS,
} from "./campaign.ts";
import { PRACTICE, runPrepare, ungated } from "./prepare.ts";
import { runPromote } from "./promote.ts";
import {
  assertKnownReviewer,
  capRead,
  COMPARISON_OPTIONS,
  knownReviewer,
  SESSION_OPTIONS,
  solved,
} from "./round.ts";
import type { Campaign, Seated } from "./round.ts";

export interface Host {
  readonly load: () => number;
  readonly cores: number;
  readonly waitMs: number;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
}

export const HOST: Host = {
  load: () => loadavg()[0] ?? 0,
  cores: availableParallelism(),
  waitMs: 30_000,
};

const LOOKS = 60;
const PAUSE_POLL_MS = 5000;
const NETWORK_WAITS_MS = [60_000, 300_000];
const NETWORK =
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ENETUNREACH|ETIMEDOUT|ConnectionRefused|FailedToOpenSocket|Cloudflare)\b/u;
const WAITED = "campaign.waited";
const SCRIPTED_HOST: Host = { load: () => 0, cores: 1, waitMs: 1000 };

function isPaused(log: string, began: number, now: number, wallSeconds: number): boolean {
  let hasPause = false;
  eachEvent(
    log,
    ({ data }, index) => {
      if (index >= began && data.word === PAUSE) hasPause = true;
    },
    (kind) => kind !== "campaign.word",
  );
  return hasPause && paused(read(log), began, now, wallSeconds);
}

export function gated(
  {
    seated,
    loaded,
    host = seated === solved ? HOST : SCRIPTED_HOST,
  }: { readonly seated: Seated; readonly host?: Host | undefined; readonly loaded: boolean },
  log: string,
  began = read(log).length,
): Seated {
  const clock = host.now ?? Date.now;
  const pausing = (wallSeconds: number) => isPaused(log, began, clock(), wallSeconds);
  return (campaign, given) => {
    const seats = seated(campaign, given);
    return {
      ...seats,
      solve: async (task, harness, kill, comparison) => {
        kill?.throwIfAborted();
        if (inFlight(log) > 0 && !affords(log, 1)) {
          console.log(
            `a solve of ${task.taskId} waits for the campaign's reserve while others are in flight`,
          );
        }
        let [looks, load, ms] = [0, 0, 0];
        for (;;) {
          const [now, flown] = [loaded || looks >= LOOKS ? 0 : host.load(), inFlight(log)];
          const full =
            flown >= campaign.limits.concurrency ||
            (flown > 0 && !affords(log, 1)) ||
            pausing(campaign.limits.wallSeconds);
          if (kill?.aborted === true || (now <= host.cores && !full)) break;
          if (now > host.cores && (looks += 1) === 1) {
            load = now;
            console.log(
              `the host's load is ${load.toFixed(1)} on ${String(host.cores)} cores: a solve of ${task.taskId} waits until it is at or under them, at most half an hour, or pass --loaded`,
            );
          }
          const slept = clock();
          await waiting(host.waitMs, kill, host.sleep);
          if (now > host.cores) ms += clock() - slept;
        }
        if (looks > 0) {
          append(log, WAITED, {
            task: task.taskId,
            harness: harness.digest,
            ...keyIfDefined("comparison", comparison),
            load,
            cores: host.cores,
            ms,
          });
        }
        kill?.throwIfAborted();
        if (!affords(log, 1)) throw new BudgetExhausted();
        return flying(log, () => seats.solve(task, harness, kill, comparison));
      },
    };
  };
}

export async function waitCrashed(
  log: string,
  host: Host = HOST,
  scope?: { readonly exam?: string },
): Promise<void> {
  const events = read(log, CALL_KINDS);
  const { count, crash } = crashedRun(events);
  if ((await waitOut(log, crash, host.sleep, new Date(), scope)) || crash === null || !NETWORK.test(crash)) {
    return;
  }
  if (count === 0 || count >= CRASHES_IN_A_ROW) return;
  const ended = events.findLastIndex(
    ({ kind }) => kind === "exam.finished" || kind === "build.finished" || kind === "draft.finished",
  );
  if (events.slice(ended + 1).some(({ kind, data }) => kind === WAITED && data.for === "network")) return;
  const ms = NETWORK_WAITS_MS[Math.min(count, NETWORK_WAITS_MS.length) - 1] ?? 0;
  console.log(
    `the network failed the last session: the campaign waits ${String(ms / 60_000)} minutes, then goes on`,
  );
  append(log, WAITED, { for: "network", ms, ...keyIfDefined("exam", scope?.exam) });
  await waiting(ms, undefined, host.sleep);
}

export function checkAblationPause(log: string, values: Pick<Values, "ablation">): string | null {
  if (!values.ablation) return null;
  const why = ablationPause(read(log));
  if (why === null) return null;
  append(log, "campaign.word", { word: PAUSE, why, after: ABLATION_AFTER });
  console.log(`pausing on ${why}`);
  return why;
}

export async function waitPaused(
  log: string,
  began: number,
  wallSeconds: number,
  options: {
    readonly host?: Host | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly within?: (<T>(work: () => Promise<T>) => Promise<T>) | undefined;
  } = {},
): Promise<boolean> {
  const { host = HOST, signal, within = <T>(work: () => Promise<T>) => work() } = options;
  const waitMs = Math.min(host.waitMs, PAUSE_POLL_MS);
  const clock = host.now ?? Date.now;
  const shouldWait = () => signal?.aborted !== true && isPaused(log, began, clock(), wallSeconds);
  let waited = false;
  while (shouldWait()) {
    waited = true;
    await within(() => waiting(waitMs, signal, host.sleep));
  }
  return waited;
}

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
  "seed-dir": [
    STR,
    "optional directory of unlabeled public workspaces mounted read-only as seeds/ for Examiner",
  ],
  budget: [STR, "the campaign's total in dollars; each move's cap is what is left of it"],
  reserve: [
    STR,
    `what one solve is held at, in dollars; the campaign ends when less is left (${DEFAULTS.reserve})`,
  ],
  patience: [
    STR,
    `improvement patience (moves without a gain) and supply patience (readings without room) (${String(MAX_STALLED_ROUNDS)})`,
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
  target: [COMPARISON_OPTIONS.target, `frontier tasks a comparison scores (setting; ${String(SIZE.tasks)})`],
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
  ablation: [BOOL, "pause cleanly once the campaign reaches 2 confirmed promotions or 4 comparisons"],
  "dry-run": [BOOL, "print the table's advice and make no move"],
  hitl: [
    { type: "boolean" } as const,
    "the operator in the loop: freezing, admitting and promoting wait for the operator's word; kept until --no-hitl",
  ],
  "external-web-search": [
    { type: "boolean" } as const,
    "Tavily web_search for non-Claude/Antigravity seats (needs TAVILY_API_KEY); kept once set",
  ],
  "past-stop": [COMPARISON_OPTIONS["past-stop"], "the operator's reason to go on past the stop rule, logged"],
  "fork-from": [
    FORK_OPTIONS["fork-from"],
    "simulation seed only: Builder session or Claude .jsonl transcript to fork from",
  ],
  "at-turn": [FORK_OPTIONS["at-turn"], "simulation seed only: 1-based complete assistant turn to fork at"],
  nudge: [FORK_OPTIONS.nudge, "simulation seed only: opening message sent into the forked Builder"],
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
): LogEvent => append(log, MOVED, { move, code, why, ...named });

export async function prepared(
  { seats, values, campaign }: Pick<Turn, "seats" | "values" | "campaign">,
  practice: number | undefined,
  heldBack?: (events: readonly LogEvent[]) => boolean,
  picked?: readonly (readonly [string, string])[],
): Promise<number> {
  return (seats.prepare ?? runPrepare)({
    campaign: campaign ?? (await openCampaign(packNamed(values))),
    practice: practice ?? PRACTICE,
    level: Number(values.level ?? COMPARISON_OPTIONS.level.default),
    heldBack,
    picked,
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
  kept: AgentConfig | null | undefined,
): AgentConfig | null => {
  const named = model ?? kept?.model;
  return named === undefined ? null : { model: named, effort: effort ?? kept?.effort ?? DEFAULTS.effort };
};

function resolvePrompt(
  values: Values,
  was: Opening | null,
  log: string,
  events: readonly LogEvent[],
): string {
  const file = values["prompt-file"];
  const given = (values.prompt ?? (file === undefined ? undefined : readFileSync(file, "utf8")))?.trim();
  if (given === "") throw new Error("the prompt is empty");
  const prompt = given ?? was?.prompt ?? null;
  if (prompt === null) {
    throw new Error(`give the prompt the campaign opens from with --prompt: ${log} holds none`);
  }
  if (was !== null && was.prompt !== prompt && draftOf(events) !== null) {
    throw new Error(
      "the campaign's exam was drafted from another prompt than this command gives: a prompt names one campaign, and another takes a name of its own",
    );
  }
  return prompt;
}

function openingRecord(opening: Opening): JsonObject {
  return {
    project: opening.project,
    budget: opening.budget === null ? null : { ...opening.budget },
    patience: opening.patience,
    seats: Object.fromEntries(
      AGENT_ROLES.map((each) => [each, opening.seats[each] === null ? null : { ...opening.seats[each] }]),
    ),
    ...keyIfDefined("attended", opening.attended || undefined),
    ...keyIfDefined("judged", opening.judged || undefined),
    ...keyIfDefined("externalWebSearch", opening.externalWebSearch),
    ...keyIfDefined("prompt", opening.prompt ?? undefined),
    ...keyIfDefined("seedDir", opening.seedDir),
    ...keyIfDefined("solver", opening.solver === null ? undefined : { ...opening.solver }),
    terms: { ...opening.terms },
  };
}

function resolveBudget(
  values: Values,
  was: Opening | null,
  seats: "paid" | "scripted",
  heard: readonly ControlSignal[],
): Cap | null {
  const dollars = heard.at(-1)?.dollars ?? values.budget ?? was?.budget?.dollars;
  if (
    seats === "paid" &&
    values.budget === undefined &&
    (was?.budget === null || was?.budget === undefined)
  ) {
    throw new Error(
      "name --budget, the dollars this campaign may bill in all: each move is held to what is left of it, and the campaign ends where less is left than one solve is held at",
    );
  }
  return dollars === undefined
    ? null
    : capRead(String(dollars), values.reserve ?? String(was?.budget?.reserve ?? DEFAULTS.reserve));
}

export function opened(
  log: string,
  values: Values,
  seats: "paid" | "scripted",
  heard: readonly ControlSignal[] = [],
): Opening {
  const events = read(log, CALL_KINDS);
  const was = openingOf(events);
  const budget = resolveBudget(values, was, seats, heard);
  const prompt = resolvePrompt(values, was, log, events);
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
  const externalWebSearch = values["external-web-search"] ?? was?.externalWebSearch ?? false;
  if (
    was !== null &&
    externalWebSearch !== (was.externalWebSearch === true) &&
    events.some(({ kind }) => kind === STARTED || kind === "solve.started")
  ) {
    throw new Error(
      `--${externalWebSearch ? "" : "no-"}external-web-search: solves already began; changing it mid-campaign breaks comparability`,
    );
  }
  const judged = !attended && resolvedSeats.reviewer !== null && knownReviewer(resolvedSeats.reviewer.model);
  const rawSeed = values["seed-dir"] ?? was?.seedDir;
  const seedDir = rawSeed === undefined ? undefined : resolve(rawSeed);
  if (seedDir !== undefined && statSync(seedDir, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Error(`--seed-dir ${rawSeed}: not an existing directory`);
  }
  const opening: Opening = {
    project: projectOf(log, values.project, was),
    budget,
    patience: values.patience === undefined ? (was?.patience ?? MAX_STALLED_ROUNDS) : Number(values.patience),
    seats: resolvedSeats,
    attended,
    judged,
    ...(externalWebSearch ? { externalWebSearch: true as const } : {}),
    prompt,
    ...keyIfDefined("seedDir", seedDir),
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
  const record = openingRecord(opening);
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
    ...since.filter(sessionInterrupted).map(({ data }) => data.session),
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
  readonly reviewer: AgentConfig | null;
  readonly pastStop: string | undefined;
} {
  return {
    cap:
      plan.left === null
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
  return {
    session,
    examiner: { model: examiner?.model ?? SCRIPTED, effort: examiner?.effort ?? DEFAULTS.effort },
    tasks: kind === "draft" ? undefined : tasksToAskFor(turn.events, turn.plan),
  };
}

type CompareMove = Extract<ScheduledAction, { move: "compare" }>;

export const readAgainst = (events: readonly LogEvent[], fresh: string, reference: string): boolean =>
  comparisonsOf(events).some((each) => each.fresh === fresh && each.old === reference);

export function headroomStatus(
  events: readonly LogEvent[],
  reference = referenceOf(events) ?? starterIn(events),
): "saturated" | "unsolvable" | "open" {
  const last = lastReports(events).findLast(({ data }) => data.old === reference || data.fresh === reference);
  if (last === undefined) return "open";
  return reportHeadroomStatus(last.data, last.data.old === reference ? "old" : "fresh");
}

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
  | { readonly refused: string; readonly needsTasks?: true } {
  const { events, plan, decided, working, reference, hasExaminer, examiningSession } = input;
  const latest = latestBuilt(events);
  if (needsStarterCheck(events) && !(decided.move === "compare" && decided.fresh === "starter")) {
    const nextStep =
      examiningSession === null
        ? "More post-promotion tasks are needed before comparing."
        : `Examiner session ${examiningSession} is still writing post-promotion tasks.`;
    return {
      refused: `The promoted reference still owes a starter comparison before another candidate can be compared. ${nextStep}`,
      needsTasks: true,
    };
  }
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
    const nextStep =
      examiningSession === null
        ? "Fresh tasks are needed before comparing another candidate."
        : `Examiner session ${examiningSession} is still writing tasks.`;
    if (decided.move === "examine" && decided.code === "no-room") {
      const status = headroomStatus(events, reference);
      if (status !== "open") {
        const why =
          status === "unsolvable"
            ? "The last comparison produced no valid answer on either harness."
            : "The last comparison left too little scoring headroom for the reference harness.";
        return { refused: `${why} ${nextStep}`, needsTasks: true };
      }
    }
    const repeat = frontierOverlap(events, plan.wanted.target, input.contractHash(), reference);
    if (repeat !== null && repeat.ratio >= OVERLAP_LIMIT) {
      return {
        refused: `This comparison would draw ${String(repeat.overlap)} of ${String(repeat.total)} frontier tasks (${String(Math.round(repeat.ratio * 100))}%) already scored in comparison ${repeat.priorSession}. ${nextStep}`,
        needsTasks: true,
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
        currentInstrument: campaign === null ? undefined : checkerDigest(campaign.checker),
      },
      opening,
    ),
  };
}
