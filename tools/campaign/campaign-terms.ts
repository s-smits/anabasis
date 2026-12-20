import { STARTED, startOf } from "#src/campaign/comparison.ts";
import { needsStarterCheck, starterIn } from "#src/campaign/climb.ts";
import { type ScheduledAction, short } from "#src/campaign/move.ts";
import {
  affords,
  AGENT_ROLES,
  BudgetExhausted,
  draftObjectiveOf,
  draftRecord,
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
import { comparisonsOf, crashedRun, type Plan, referenceRoom, sessionEnded } from "#src/campaign/state.ts";
import type { Session } from "#src/examiner/session.ts";
import { checkerDigest, frozenChecker } from "#src/kernel/acceptance.ts";
import { hasJudge } from "#src/kernel/contract.ts";
import {
  append,
  CALL_KINDS,
  countLogLines,
  eachEvent,
  eventsOf,
  readCompact,
  TRACE_KINDS,
} from "#src/kernel/log.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import {
  type Cap,
  freshIncumbent,
  latestBuilt,
  MAX_STALLED_ROUNDS,
  poolOf,
  referenceOf,
} from "#src/kernel/reports.ts";
import { poweredFloor, SIZE } from "#src/kernel/size.ts";
import { heldAtGate } from "#src/kernel/task.ts";
import { mkdirSync, readFileSync, statSync } from "#src/meta/filesystem.ts";
import { asRecord, asString, isNumber, isString, type JsonObject } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { availableParallelism, loadavg } from "#src/meta/os.ts";
import { dirname, resolve } from "#src/meta/path.ts";
import { parseArgs } from "#src/meta/process.ts";
import { sameJsonValue } from "#src/meta/stable-json.ts";
import { plural } from "#src/meta/text.ts";
import { waiting, type WaitingSeat, waitOut } from "#src/solver/run.ts";
import type { DraftAuditor } from "../eval/draft.ts";
import { openCampaign, PACK_OPTIONS, packNamed, projectOf, SETTING_OPTIONS } from "./campaign.ts";
import { PRACTICE, prepare, ungated } from "./prepare.ts";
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

export const HOST: Host = { load: () => loadavg()[0] ?? 0, cores: availableParallelism(), waitMs: 30_000 };

const LOOKS = 60;
const PAUSE_POLL_MS = 5000;
const NETWORK_WAITS_MS = [60_000, 300_000] as const;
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
  return hasPause && paused(readCompact(log, TRACE_KINDS), began, now, wallSeconds);
}

export function gated(
  {
    seated,
    loaded,
    host = seated === solved ? HOST : SCRIPTED_HOST,
  }: { readonly seated: Seated; readonly host?: Host | undefined; readonly loaded: boolean },
  log: string,
  began = countLogLines(log),
): Seated {
  const clock = host.now ?? Date.now;
  return (campaign, given) => {
    const seats = seated(campaign, given);
    return {
      ...seats,
      solve: async (task, harness, kill, comparison) => {
        kill?.throwIfAborted();
        let [looks, load, ms] = [0, 0, 0];
        for (;;) {
          const [now, flown] = [loaded || looks >= LOOKS ? 0 : host.load(), inFlight(log)];
          const full =
            flown >= campaign.limits.concurrency ||
            (flown > 0 && !affords(log, 1)) ||
            isPaused(log, began, clock(), campaign.limits.wallSeconds);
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
        if (looks > 0)
          append(log, WAITED, {
            task: task.taskId,
            harness: harness.digest,
            ...keyIfDefined("comparison", comparison),
            load,
            cores: host.cores,
            ms,
          });
        kill?.throwIfAborted();
        if (!affords(log, 1)) throw new BudgetExhausted();
        return flying(log, () => seats.solve(task, harness, kill, comparison));
      },
    };
  };
}

export function crashedSeat(events: readonly LogEvent[]): WaitingSeat {
  const last = events.findLast((event) => sessionEnded(event) && event.data.ended === "crashed");
  const session = asString(last?.data.session);
  return session === null ? {} : { [last?.kind === "build.finished" ? "build" : "exam"]: session };
}

export async function waitCrashed(log: string, host: Host = HOST): Promise<void> {
  const events = readCompact(log, CALL_KINDS);
  const seat = crashedSeat(events);
  const { count, crash } = crashedRun(events);
  if ((await waitOut(log, crash, host.sleep, new Date(), seat)) || crash === null || !NETWORK.test(crash)) {
    return;
  }
  if (count === 0 || count >= CRASHES_IN_A_ROW) return;
  const ended = events.findLastIndex(
    ({ kind }) => kind === "exam.finished" || kind === "build.finished" || kind === "draft.finished",
  );
  if (eventsOf(events, WAITED).some(({ index, event: { data } }) => index > ended && data.for === "network"))
    return;
  const ms = count === 1 ? NETWORK_WAITS_MS[0] : NETWORK_WAITS_MS[1];
  console.log(
    `the network failed the last session: the campaign waits ${String(ms / 60_000)} minutes, then goes on`,
  );
  append(log, WAITED, { for: "network", ms, ...seat });
  await waiting(ms, undefined, host.sleep);
}

export function checkAblationPause(log: string, values: Pick<Values, "ablation">): string | null {
  if (!values.ablation) return null;
  const why = ablationPause(readCompact(log, TRACE_KINDS));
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
  const [waitMs, clock] = [Math.min(host.waitMs, PAUSE_POLL_MS), host.now ?? Date.now];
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
  readonly onExamWait?: () => void;
  readonly draft?: Session<"draft"> | undefined;
  readonly audit?: DraftAuditor | null | undefined;
  readonly host?: Host | undefined;
  readonly prepare?: typeof prepare | undefined;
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

type TurnSource = Pick<Turn, "values" | "opening" | "seats" | "held" | "campaign"> & { readonly log: string };

const DEFAULTS = { reserve: COMPARISON_OPTIONS.reserve.default, effort: "high" } as const;
const STR = { type: "string" } as const;
const BOOL = { type: "boolean", default: false } as const;
const OPT_BOOL = { type: "boolean" } as const;

const FLAG_SPECS = {
  name: [PACK_OPTIONS.name, "the campaign, and its folder .ana/d2/<name>; required"],
  project: "the project the campaign is filed under; required at its opening, kept after",
  prompt: "the operator's prompt, for a campaign whose Examiner drafts its exam",
  "prompt-file": "the operator's prompt, read from a file (see --prompt)",
  "seed-dir": "optional directory of unlabeled public workspaces mounted read-only as seeds/ for Examiner",
  budget: "the campaign's total in dollars; each move's cap is what is left of it",
  reserve: `what one solve is held at, in dollars; the campaign ends when less is left (${DEFAULTS.reserve})`,
  patience: `improvement patience (moves without a gain) and supply patience (readings without room) (${String(MAX_STALLED_ROUNDS)})`,
  builder: [SESSION_OPTIONS.builder, "the Builder's model"],
  "builder-effort": "the Builder's effort",
  examiner: "the Examiner's model",
  "examiner-effort": "the Examiner's effort",
  reviewer: [COMPARISON_OPTIONS.reviewer, "the Referee's model; a paid campaign needs one"],
  "reviewer-effort": "the Referee's effort",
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
  level: `one-sided p-value cutoff for a step (default ${COMPARISON_OPTIONS.level.default}, lower is stricter)`,
  minutes: "a Builder conversation's deadline in minutes of its own time (1440)",
  turns: "a Builder conversation's session turn limit (300)",
  practice: "initial practice guidance for the Examiner (whole families)",
  admit:
    "author-computed checks admitted by name under --hitl (judged items use tools/eval/accept.ts --admit-judge)",
  promotions: "the promotions after which the campaign ends on the operator's word; none to lift it (none)",
  moves: "the most campaign moves this run makes",
  handover: "a directory, outside the repository, to write what the campaign hands over at its end",
  loaded: [BOOL, "start solves without waiting for the host's load"],
  ablation: [BOOL, "pause cleanly once the campaign reaches 2 confirmed promotions or 4 comparisons"],
  "dry-run": [BOOL, "print the table's advice and make no move"],
  hitl: [
    OPT_BOOL,
    "the operator in the loop: freezing, admitting and promoting wait for the operator's word; kept until --no-hitl",
  ],
  "external-web-search": [
    OPT_BOOL,
    "Tavily web_search for non-Claude/Antigravity seats (needs TAVILY_API_KEY); kept once set",
  ],
  "past-stop": [COMPARISON_OPTIONS["past-stop"], "the operator's reason to go on past the stop rule, logged"],
} as const;

type FlagOptions = {
  [K in keyof typeof FLAG_SPECS]: (typeof FLAG_SPECS)[K] extends string
    ? typeof STR
    : (typeof FLAG_SPECS)[K][0];
};
// SAFETY: every entry of `FLAG_SPECS` is either a string (default `STR`) or a `[spec, help]` tuple.
const OPTIONS = Object.fromEntries(
  Object.entries(FLAG_SPECS).map(([name, entry]) => [name, isString(entry) ? STR : entry[0]]),
) as FlagOptions;

const OPENED = "campaign.opened";
export const MOVED = "campaign.move";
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
  picked?: readonly (readonly [string, string])[],
): Promise<number> {
  return (seats.prepare ?? prepare)({
    campaign: campaign ?? (await openCampaign(packNamed(values))),
    practice: practice ?? PRACTICE,
    level: Number(values.level),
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
  const from = referenceOf(readCompact(log, TRACE_KINDS)) ?? "starter";
  moved(log, owed, { harness: owed.harness });
  append(log, "harness.reverted", { harness: owed.harness, from, reason: owed.why });
}

export const flagsOf = (args: readonly string[]) =>
  parseArgs({ args: [...args], options: OPTIONS, allowNegative: true }).values;

export function flagsHelp(): string {
  const entries = Object.entries(FLAG_SPECS);
  const wide = Math.max(...entries.map(([named]) => named.length));
  return entries
    .map(([named, entry]) => `  --${named.padEnd(wide)}  ${isString(entry) ? entry : entry[1]}`)
    .join("\n");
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
  if (prompt === null)
    throw new Error(`give the prompt the campaign opens from with --prompt: ${log} holds none`);
  if (was !== null && was.prompt !== prompt && draftRecord(events) !== null)
    throw new Error(
      "the campaign's exam was drafted from another prompt than this command gives: a prompt names one campaign, and another takes a name of its own",
    );
  return prompt;
}

const openingRecord = (o: Opening, fresh: boolean): JsonObject => ({
  ...keyIfDefined("freshIncumbent", fresh || undefined),
  project: o.project,
  budget: o.budget === null ? null : { ...o.budget },
  patience: o.patience,
  seats: Object.fromEntries(AGENT_ROLES.map((r) => [r, o.seats[r] === null ? null : { ...o.seats[r] }])),
  ...keyIfDefined("attended", o.attended || undefined),
  ...keyIfDefined("judged", o.judged || undefined),
  ...keyIfDefined("externalWebSearch", o.externalWebSearch),
  ...keyIfDefined("prompt", o.prompt ?? undefined),
  ...keyIfDefined("seedDir", o.seedDir),
  ...keyIfDefined("solver", o.solver === null ? undefined : { ...o.solver }),
  terms: { ...o.terms },
});

function resolveBudget(
  values: Values,
  was: Opening | null,
  seats: "paid" | "scripted",
  heard: readonly ControlSignal[],
): Cap | null {
  const dollars = heard.at(-1)?.dollars ?? values.budget ?? was?.budget?.dollars;
  if (seats === "paid" && values.budget === undefined && was?.budget == null)
    throw new Error(
      "name --budget, the dollars this campaign may bill in all: each move is held to what is left of it, and the campaign ends where less is left than one solve is held at",
    );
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
  const events = readCompact(log, CALL_KINDS);
  const was = openingOf(events);
  const budget = resolveBudget(values, was, seats, heard);
  const prompt = resolvePrompt(values, was, log, events);
  const solver = seatOf(
    values.solver,
    values.solver === undefined ? undefined : values["solver-effort"],
    was?.solver,
  );
  if (solver === null)
    throw new Error(
      "name --solver: a campaign that opens from a prompt has no record to take its solver from",
    );
  const resolvedSeats: Opening["seats"] = {
    builder: seatOf(values.builder, values["builder-effort"], was?.seats.builder),
    examiner: seatOf(values.examiner, values["examiner-effort"], was?.seats.examiner),
    reviewer: seatOf(values.reviewer, values["reviewer-effort"], was?.seats.reviewer),
  };
  const began = events.findLast(({ kind, data }) => kind === STARTED && isNumber(data.level))?.data.level;
  if (isNumber(began) && values.level !== undefined && Number(values.level) !== began)
    throw new Error(
      `--level ${values.level}: the campaign's comparisons began at level ${String(began)}, and a term is never moved after a result. Drop the flag; another level is another campaign`,
    );
  const attended = values.hitl ?? was?.attended ?? false;
  const externalWebSearch = values["external-web-search"] ?? was?.externalWebSearch ?? false;
  if (
    was !== null &&
    externalWebSearch !== (was.externalWebSearch === true) &&
    events.some(({ kind }) => kind === STARTED || kind === "solve.started")
  )
    throw new Error(
      `--${externalWebSearch ? "" : "no-"}external-web-search: solves already began; changing it mid-campaign breaks comparability`,
    );
  const judged = !attended && resolvedSeats.reviewer !== null && knownReviewer(resolvedSeats.reviewer.model);
  const rawSeed = values["seed-dir"] ?? was?.seedDir;
  const seedDir = rawSeed === undefined ? undefined : resolve(rawSeed);
  if (seedDir !== undefined && statSync(seedDir, { throwIfNoEntry: false })?.isDirectory() !== true)
    throw new Error(`--seed-dir ${rawSeed}: not an existing directory`);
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
    if (resolvedSeats.reviewer === null)
      throw new Error("name --reviewer: a paid campaign needs a Referee to rule its rejections");
    if (frozenChecker(events) !== null && hasJudge(draftObjectiveOf(events)))
      assertKnownReviewer(resolvedSeats.reviewer.model);
  }
  counted(
    opening.patience,
    `--patience ${String(values.patience)}: the moves without a gain the campaign bears in a row`,
  );
  const cap = opening.terms.promotions;
  if (cap !== undefined && cap !== "none")
    counted(Number(cap), `--promotions ${cap}: the promotions before the campaign ends`);
  const record = openingRecord(
    opening,
    was === null ? resolvedSeats.examiner !== null : freshIncumbent(events),
  );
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

export function nextId(events: readonly LogEvent[], prefix: string): string {
  const taken = events.flatMap(({ data }) => {
    const id = isString(data.session) && data.session.startsWith(`${prefix}-`) ? data.session : "";
    const nth = Number(id.slice(prefix.length + 1));
    return Number.isInteger(nth) ? [nth] : [];
  });
  return `${prefix}-${String(Math.max(0, ...taken) + 1)}`;
}

export const sharedOf = ({ plan, opening, values, seats }: Turn) => ({
  cap:
    plan.left === null
      ? undefined
      : { dollars: Number(plan.left.dollars.toFixed(2)), reserve: plan.left.reserve },
  reviewer: seats.unreviewed === true ? null : opening.seats.reviewer,
  pastStop: values["past-stop"],
});

export function examinerRun(turn: Turn, session: string, kind: "draft" | "write") {
  const { examiner } = turn.opening.seats;
  if (turn.seats.seated === solved && examiner === null)
    throw new Error("name --examiner: the campaign needs an Examiner session");
  return {
    session,
    examiner: { model: examiner?.model ?? SCRIPTED, effort: examiner?.effort ?? DEFAULTS.effort },
    tasks: kind === "draft" ? undefined : tasksToAskFor(turn.events, turn.plan),
  };
}

type CompareMove = Extract<ScheduledAction, { move: "compare" }>;

export const readAgainst = (events: readonly LogEvent[], fresh: string, reference: string): boolean =>
  comparisonsOf(events).some((each) => each.fresh === fresh && each.old === reference);

export const headroomStatus = (
  events: readonly LogEvent[],
  reference = referenceOf(events) ?? starterIn(events),
): "saturated" | "unsolvable" | "open" => referenceRoom(comparisonsOf(events), reference)?.status ?? "open";

const shortOfTasks = (events: readonly LogEvent[], { wanted }: Plan): boolean =>
  poolOf(events).frontier.length < poweredFloor(wanted.level, wanted.target);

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
  | { readonly move: CompareMove; readonly froze?: string; readonly note: string; readonly needsTasks?: true }
  | { readonly refused: string; readonly needsTasks?: true } {
  const { events, plan, decided, working, reference, hasExaminer, examiningSession } = input;
  const latest = latestBuilt(events);
  const nextStep = (kind: string) =>
    examiningSession === null
      ? `${kind} are needed before comparing${kind === "Fresh tasks" ? " another candidate" : ""}.`
      : `Examiner session ${examiningSession} is still writing ${kind === "Fresh tasks" ? "tasks" : "post-promotion tasks"}.`;
  if (needsStarterCheck(events) && !(decided.move === "compare" && decided.fresh === "starter"))
    return {
      refused: `The promoted reference still owes a starter comparison before another candidate can be compared. ${nextStep("More post-promotion tasks")}`,
      needsTasks: true,
    };
  const scheduled =
    decided.move === "compare" &&
    (working === reference ||
      decided.fresh === "starter" ||
      (decided.fresh === "latest" && working === latest));
  if (!scheduled && working === reference)
    return { refused: "harness/ is the reference harness: there is nothing to compare until it changes." };
  if (freshIncumbent(events) && working === starterIn(events))
    return { refused: "The Starter Pack is the original baseline. Change harness/ before comparing." };
  if (!scheduled && readAgainst(events, working, reference))
    return {
      refused: `harness/ is harness ${short(working)}, which a comparison has read against the reference, and nothing in it has changed since: there is nothing new to compare. Between equal harnesses one comparison reads a step as often as its level, and a harness changed in little draws that chance again.`,
    };
  const mayAsk = hasExaminer && supplyRun(events, plan) < plan.patience;
  const supply = mayAsk && shortOfTasks(events, plan) ? { needsTasks: true as const } : {};
  if (scheduled) {
    const note =
      working === reference
        ? `harness/ is the reference harness, so the ${decided.fresh} harness was read against it.`
        : decided.fresh === "starter"
          ? "The table's comparison of the starter ran first: compare reads harness/ next."
          : "";
    return { move: decided, note, ...supply };
  }
  if (mayAsk) {
    const status =
      decided.move === "examine" && decided.code === "no-room" ? headroomStatus(events, reference) : "open";
    if (status !== "open")
      return {
        refused: `${status === "unsolvable" ? "The last comparison recorded no valid reference answer." : "The last comparison left too little scoring headroom for the reference harness."} ${nextStep("Fresh tasks")}`,
        needsTasks: true,
      };
    const repeat = freshIncumbent(events)
      ? null
      : frontierOverlap(events, plan.wanted.target, input.contractHash(), reference);
    if (repeat !== null && repeat.ratio >= OVERLAP_LIMIT)
      return {
        refused: `This comparison would draw ${String(repeat.overlap)} of ${String(repeat.total)} frontier tasks (${String(Math.round(repeat.ratio * 100))}%) already scored in comparison ${repeat.priorSession}. ${nextStep("Fresh tasks")}`,
        needsTasks: true,
      };
  }
  return {
    move: { move: "compare", code: LED, fresh: working, reference: "promoted", why: CHOSE },
    note: "",
    ...supply,
    ...keyIfDefined("froze", working === latest ? undefined : working),
  };
}

export function comparisonOf(decided: CompareMove, turn: Turn) {
  const { events, values } = turn;
  const { cap: sharedCap, reviewer, pastStop } = sharedOf(turn);
  const session = decided.id ?? nextId(events, "g");
  const start = decided.id === undefined ? null : (startOf(events, decided.id) ?? {});
  const startCap = asRecord(start?.cap);
  const level = start !== null && isNumber(start.level) ? start.level : Number(values.level);
  const cap: Cap | undefined =
    start === null
      ? sharedCap
      : isNumber(startCap?.dollars) && isNumber(startCap?.reserve)
        ? { dollars: startCap.dollars, reserve: startCap.reserve }
        : undefined;
  const predict = start !== null && isString(start.prediction) ? start.prediction : undefined;
  const { fresh, reference } = decided;
  return {
    session,
    id: session,
    fresh,
    reference,
    level,
    defects: Number(COMPARISON_OPTIONS.defects.default),
    cap,
    reviewer,
    predict,
    pastStop,
    moved: {
      session,
      reference,
      fresh,
      level,
      ...keyIfDefined("cap", cap && { ...cap }),
      ...keyIfDefined("predict", predict),
    } satisfies JsonObject,
  };
}

export function turnOf({ log, values, opening, seats, held, campaign }: TurnSource): Turn {
  const events = readCompact(log, CALL_KINDS);
  const admits = (values.admit ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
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
        level: Number(values.level),
        target: values.target === undefined ? undefined : Number(values.target),
        pastStop: values["past-stop"],
        admits,
        practice: values.practice === undefined ? PRACTICE : Number(values.practice),
        currentInstrument: campaign === null ? undefined : checkerDigest(campaign.checker),
      },
      opening,
    ),
  };
}

const EXAM_DONE: ReadonlySet<unknown> = new Set(["stands", "finished", "supplied"]);
const EXAM_END: Readonly<Record<string, string>> = {
  crashed: "crashed",
  killed: "was stopped",
  stopped: "was stopped",
};

export const minutesFrom = (from: string | undefined, to = new Date().toISOString()) =>
  plural(
    from === undefined ? 0 : Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 60_000)),
    "minute",
  );

export function examinedLine(
  ev: readonly LogEvent[],
  writing: string | undefined,
  now?: string,
): string | null {
  const begun = ev.findLast(
    ({ kind, data }) => kind === MOVED && data.move === "examine" && isString(data.session),
  )?.data.session;
  if (!isString(begun)) return null;
  const ended = eventsOf(ev, "exam.finished").findLast(({ event }) => event.data.session === begun)?.event
    .data;
  if (begun === writing || ended === undefined) {
    const started = eventsOf(ev, "exam.started").find(({ event }) => event.data.session === begun);
    const held = plural(
      started === undefined
        ? 0
        : eventsOf(ev, "task.gate").filter(
            ({ index, event }) => index > started.index && heldAtGate(event.data.outcome),
          ).length,
      "task",
    );
    return begun === writing
      ? `Examiner session ${begun} is writing beside this conversation, ${minutesFrom(started?.event.at, now)}, and has had ${held} admitted so far.`
      : `Examiner session ${begun} stopped with the run of the campaign that began it, and had ${held} admitted.`;
  }
  const label = EXAM_DONE.has(ended.ended)
    ? "ended whole"
    : (EXAM_END[asString(ended.ended) ?? ""] ?? "ended at its limits");
  return `Examiner session ${begun} ${label}, and had ${plural(Array.isArray(ended.held) ? ended.held.length : 0, "task")} admitted.`;
}
