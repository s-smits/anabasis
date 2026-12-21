import { frozenChecker } from "../kernel/acceptance.ts";
import { comparisonFloor, sizeLines } from "../kernel/compare.ts";
import {
  append,
  CALL_KINDS,
  type EventKind,
  eventsOf,
  type LogEvent,
  readCompact,
  TRACE_KINDS,
} from "../kernel/log.ts";
import {
  activePromotionAt,
  type Cap,
  freshIncumbent,
  headroomStatus,
  INTERRUPTED,
  lastReports,
  latestBuilt,
  maxStalledRoundsOf,
  poolOf,
  referenceOf,
} from "../kernel/reports.ts";
import { countedSolves, ended } from "../kernel/solves.ts";
import { asArray, asString, isNumber, isString, type JsonObject, numberOf } from "../meta/json-shape.ts";
import { plural } from "../meta/text.ts";
import { epochsOf, starterAction, starterTarget } from "./climb.ts";
import { draftObjectiveOf, judgedModeOf } from "./opening.ts";
import { pendingSignals } from "./signal.ts";

export interface Supply {
  readonly held: number;
  readonly released: number;
  readonly faults: number | null;
  readonly frozen: boolean;
  readonly billed: number | null;
  readonly pairCost?: number | undefined;
  readonly stop: ReturnType<typeof stopRule>;
}

interface CompareRequest {
  readonly target: number;
  readonly solves: number;
  readonly level: number;
  readonly builds: boolean;
  readonly cap: Cap | null;
  readonly pastStop?: string | undefined;
  readonly judged?: boolean | "tie-break";
}

export const JUDGE_PAIR_PRIOR_DOLLARS = 0.75;

function maxJudgePairsPerTask(solves: number): number {
  return solves + (solves % 2 === 0 ? solves / 2 : 0);
}

export function judgePairCost(events: readonly LogEvent[]): number {
  let billed = 0;
  let completed = 0;
  for (const {
    event: { data },
  } of eventsOf(events, "referee.pair")) {
    if (!isNumber(data.billed) || data.billed <= 0) continue;
    billed += data.billed;
    if (isNumber(data.judge)) completed += 1;
  }
  return completed === 0 ? JUDGE_PAIR_PRIOR_DOLLARS : billed / completed;
}

type CompareLimits = Pick<CompareRequest, "target" | "level" | "solves" | "cap" | "pastStop" | "judged">;

interface SessionRequest extends Pick<CompareRequest, "cap" | "pastStop"> {
  readonly practiceSolves?: number | undefined;
}

type BackendMode = "paid" | "scripted";

interface Starting {
  readonly id: string;
  readonly wanted: CompareRequest;
  readonly seats: BackendMode;
  readonly own: () => void;
}

interface Admission {
  readonly refusals: readonly string[];
  readonly notes: readonly string[];
}

export const EXAMINE = "tools/eval/examine.ts";
const STARTED = "comparison.started";
const UNREAD =
  "the campaign's checker has never been read: run tools/eval/accept.ts, which puts every control and the do-nothing answer to the checks and says what each check has been seen to do";
const UNFROZEN =
  "exam checker is not frozen: freeze via tools/eval/accept.ts --freeze before spending on solves";
const UNRELEASED = "no task is released: the Builder has nothing to practise on";
const holding = (rows: readonly (readonly [boolean, string])[]) =>
  rows.flatMap(([holds, text]) => (holds ? [text] : []));

export function billedRate(solves: ReturnType<typeof ended>): number | null {
  const bills = solves.flatMap(({ end }) => (isNumber(end.billed) ? [end.billed] : []));
  return bills.length === 0 ? null : bills.reduce((sum, bill) => sum + bill, 0) / bills.length;
}

export function supplyOf(events: readonly LogEvent[]): Supply {
  const { frontier, released } = poolOf(events);
  const reading = eventsOf(events, "checker.read").at(-1)?.event.data.faults;
  return {
    held: frontier.length,
    released,
    faults: Array.isArray(reading) ? reading.length : null,
    frozen: frozenChecker(events) !== null,
    billed: billedRate(ended(countedSolves(events))),
    pairCost: judgePairCost(events),
    stop: stopRule(events),
  };
}

export function stopRule(events: readonly LogEvent[]): { sinceStep: number; stop: boolean } {
  const activeAt = activePromotionAt(events);
  const reportAt = new Map(lastReports(events).map((report) => [report.index, report.data]));
  const timeline = eventsOf(events, ["harness.promoted", "harness.reverted", "comparison.reported"]);
  const after =
    activeAt === null ? timeline : timeline.slice(timeline.findIndex(({ index }) => index === activeAt));
  const reverts = after.flatMap(({ event: { kind } }, at) => (kind === "harness.reverted" ? [at] : []));
  const moves = after.slice(reverts.at(-1)).flatMap(({ index }) => {
    const data = reportAt.get(index);
    return data !== undefined &&
      data.fresh !== data.starter &&
      data.reading !== "not-scored" &&
      asArray(data.versions).length > 0 &&
      (data.reading === "step" || headroomStatus(data) === "open")
      ? [data]
      : [];
  });
  const lastStep = moves.findLastIndex((data) => data.reading === "step");
  const candidates = new Set(moves.slice(lastStep + 1).map((data) => data.fresh));
  const sinceStep = candidates.size + (lastStep === -1 ? reverts.length : 0);
  return { sinceStep, stop: sinceStep >= maxStalledRoundsOf(events) };
}

function sizeOf(supply: Supply, wanted: Pick<CompareRequest, "target" | "level" | "solves" | "judged">) {
  const scored = Math.min(wanted.target, supply.held);
  const floor = comparisonFloor(wanted.level);
  const pairs =
    wanted.judged === true || wanted.judged === "tie-break" ? maxJudgePairsPerTask(wanted.solves) : 0;
  const judging = pairs * (supply.pairCost ?? JUDGE_PAIR_PRIOR_DOLLARS) * scored;
  return { scored, floor, test: 2 * scored * wanted.solves, judging };
}

function stopVerdict({ stop }: Supply, pastStop: string | undefined) {
  const after = `${String(stop.sinceStep)} candidate harnesses compared with room left to gain, and reverts,`;
  return {
    refuses: stop.stop && pastStop === undefined,
    why: `${after} in a row since the last promotion showed no improvement (patience limit reached under --patience). Pass --past-stop "<why>" to continue anyway`,
    notes: holding([
      [
        stop.stop && pastStop !== undefined,
        `continuing past the patience stop rule (${after} since the last promotion): ${String(pastStop)}`,
      ],
    ]),
  };
}

export function refusals(supply: Supply, wanted: CompareLimits) {
  const { scored, floor, test, judging } = sizeOf(supply, wanted);
  const { cap } = wanted;
  const [size = ""] = sizeLines(scored, wanted.level);
  const price = supply.billed === null ? null : test * supply.billed + judging;
  const askForMore = `Wake Examiner to write more evaluation tasks (examine, or ${EXAMINE} manually)`;
  const stop = stopVerdict(supply, wanted.pastStop);
  const rows = [
    [
      "no-held",
      supply.held === 0,
      "no hidden evaluation tasks are available to score: wake Examiner to write them (examine), or import a pack via tools/campaign/prepare.ts",
    ],
    [
      "held-short",
      supply.held > 0 && scored < floor,
      `${size}. A paid comparison needs at least ${String(floor)} active evaluation tasks, leaving room for one disputed task and one tie. ${askForMore}${wanted.target < floor ? `. The --target of ${String(wanted.target)} is below ${String(floor)}` : ""}`,
    ],
    ["unread", supply.faults === null, `${UNREAD}. Cannot run a comparison before the checker is audited`],
    ["unfrozen", supply.faults !== null && !supply.frozen, UNFROZEN],
    [
      "cap-short",
      cap !== null && price !== null && cap.dollars < price,
      `budget cap of $${String(cap?.dollars.toFixed(2))} is below the estimated $${String(price?.toFixed(2))} needed for ${String(test)} comparison solves (based on mean spend so far): comparison would be cut short and unscored`,
    ],
    ["stopped", stop.refuses, stop.why],
  ] as const;
  return rows.flatMap(([code, holds, why]) => (holds ? [{ code, why }] : []));
}

function faultNote(supply: Supply): readonly [boolean, string] {
  return [
    (supply.faults ?? 0) > 0 && !supply.frozen,
    `checker audit found ${String(supply.faults)} fault(s) and the exam is not frozen: rejections may be checker bugs (tools/eval/accept.ts)`,
  ];
}

function comparisonAdmission(supply: Supply, wanted: CompareRequest): Admission {
  const { scored, test, judging } = sizeOf(supply, wanted);
  const { cap, pastStop } = wanted;
  const afforded = cap === null ? test : Math.max(0, Math.floor((cap.dollars - judging) / cap.reserve));
  return {
    refusals: [
      ...holding([
        [cap === null, "no --cap is set: comparisons require a dollar cap to prevent unbounded spend"],
      ]),
      ...refusals(supply, wanted).map(({ why }) => why),
    ],
    notes: [
      `${String(supply.held)} held-out · ${String(supply.released)} practice · ${String(scored)} ready to score`,
      ...sizeLines(scored, wanted.level),
      ...holding([
        [wanted.builds && supply.released === 0, UNRELEASED],
        faultNote(supply),
        [
          cap !== null && afforded < test,
          `The $${String(cap?.dollars)} cap reserves $${String(cap?.reserve)} per solve (${plural(afforded, "solve")} guaranteed${judging > 0 ? ` beside ~$${judging.toFixed(2)} for judging` : ""}) against ${String(test)} scheduled solves${wanted.builds ? " (after the Builder session shares the same cap)" : ""}; the comparison will finish unscorable unless solves bill well below reserve.`,
        ],
      ]),
      ...stopVerdict(supply, pastStop).notes,
    ],
  };
}

function sessionAdmission(supply: Supply, wanted: SessionRequest): Admission {
  const { cap, pastStop, practiceSolves } = wanted;
  const afforded = cap === null ? null : Math.floor(cap.dollars / cap.reserve);
  const stop = stopVerdict(supply, pastStop);
  return {
    refusals: holding([
      [
        cap === null,
        "no --cap is named: a session is launched under a dollar cap, and no practice solve starts that a reserve for it would take past the cap",
      ],
      [
        supply.released > 0 && supply.faults === null,
        `${UNREAD}. A practice solve is judged by the same checks, and a Builder builds on what they reject`,
      ],
      [!supply.frozen, UNFROZEN],
      [stop.refuses, stop.why],
    ]),
    notes: [
      `${String(supply.released)} released for practice · no comparison follows this session: tools/campaign/checkpoint.ts compares what the campaign's sessions leave`,
      ...holding([
        [supply.released === 0, UNRELEASED],
        faultNote(supply),
        [
          afforded !== null && practiceSolves !== undefined && afforded < practiceSolves,
          `the cap of $${String(cap?.dollars)} holds a reserve of $${String(cap?.reserve)} for ${String(afforded)} practice solves, and the session's limit is ${String(practiceSolves)}: the Builder is told the fewer, which falls by less than one a solve while solves bill under their reserve`,
        ],
      ]),
      ...stop.notes,
    ],
  };
}

const alreadyStarted = (events: readonly LogEvent[], id: string, kind: typeof STARTED | "build.started") =>
  eventsOf(events, kind).some(({ event }) => event.data.session === id);

export class Refused extends Error {}

function admitStart(
  log: string,
  start: {
    readonly id: string;
    readonly kind: Parameters<typeof alreadyStarted>[2];
    readonly own: (() => void) | null;
  },
  pastStop: string | undefined,
  decide: (supply: Supply) => Admission & { readonly supply: Supply },
): string[] {
  const events = readCompact(log, CALL_KINDS);
  const { id, kind, own } = start;
  if (alreadyStarted(events, id, kind)) return [];
  const { supply, refusals: refused, notes } = decide(supplyOf(events));
  if (refused.length > 0) throw new Refused(refused.join("\n"));
  if (own !== null) own();
  const overridden = eventsOf(events, "stop.overridden").some(({ event }) => event.data.session === id);
  if (supply.stop.stop && pastStop !== undefined && !overridden) {
    append(log, "stop.overridden", { session: id, reason: pastStop, sinceStep: supply.stop.sinceStep });
  }
  return [...notes];
}

export function admitComparison(log: string, starting: Starting): string[] {
  const { id, wanted, seats, own } = starting;
  if (seats === "scripted") {
    if (!alreadyStarted(readCompact(log, TRACE_KINDS), id, STARTED)) own();
    return [];
  }
  return admitStart(log, { id, kind: STARTED, own }, wanted.pastStop, (supply) => ({
    supply,
    ...comparisonAdmission(supply, wanted),
  }));
}

export function admitSession(
  log: string,
  {
    id,
    wanted,
    seats,
  }: { readonly id: string; readonly wanted: SessionRequest; readonly seats: BackendMode },
): string[] {
  if (seats === "scripted") return [];
  return admitStart(log, { id, kind: "build.started", own: null }, wanted.pastStop, (supply) => ({
    supply,
    ...sessionAdmission(supply, wanted),
  }));
}

export interface Plan {
  readonly patience: number;
  readonly unprepared: boolean;
  readonly practice: number | null;
  readonly wanted: Pick<CompareRequest, "target" | "level" | "solves" | "judged">;
  readonly pastStop: string | null;
  readonly prompted: boolean;
  readonly admits: readonly string[];
  readonly left: { readonly dollars: number; readonly reserve: number } | null;
  readonly promotions: number | null;
  readonly attended?: boolean;
  readonly currentInstrument?: string;
}

type Compared = { readonly id: string; readonly at: number; readonly old: string; readonly fresh: string } & (
  | { readonly report: JsonObject; readonly reported: number }
  | { readonly report: null; readonly reported: null }
);
type ReportedComparison = Compared & { readonly report: JsonObject; readonly reported: number };

const SESSION_FINISHED_KINDS: readonly EventKind[] = ["build.finished", "exam.finished", "draft.finished"];
const SESSION_TURN_KINDS: readonly EventKind[] = ["build.turn", "exam.turn", "draft.turn"];

export function comparisonsOf(events: readonly LogEvent[]): Compared[] {
  const reports = new Map(lastReports(events).map((report) => [report.session, report]));
  const begun = new Map<string, Compared>();
  for (const { index: at, event } of eventsOf(events, "comparison.started")) {
    const { session, old, fresh, ladder } = event.data;
    if (!isString(session) || !isString(old) || !isString(fresh) || ladder === true) continue;
    const last = reports.get(session);
    begun.set(session, {
      id: session,
      at,
      old,
      fresh,
      ...(last === undefined
        ? { report: null, reported: null }
        : { report: last.data, reported: last.index }),
    });
  }
  return [...begun.values()].toSorted((one, other) => one.at - other.at);
}

export function referenceRoom(reports: readonly Compared[], reference: string | null) {
  const last = reports.findLast(
    (each): each is ReportedComparison =>
      each.report !== null && (each.old === reference || each.fresh === reference),
  );
  if (last === undefined) return null;
  const side = last.old === reference ? "old" : "fresh";
  return { last, side, status: headroomStatus(last.report, side) } as const;
}

export const sessionEnded = ({ kind, data }: LogEvent): boolean =>
  kind.endsWith(".finished") && isString(data.session);
export const heldOut = (data: JsonObject): boolean => asArray(data.held).length > 0;
export const sessionInterrupted = (event: LogEvent): boolean =>
  sessionEnded(event) && INTERRUPTED.has(event.data.ended) && !heldOut(event.data);

export function crashedRun(events: readonly LogEvent[]) {
  const endedAt = eventsOf(events, "campaign.ended").at(-1)?.index ?? -1;
  const waitedAt =
    eventsOf(events, "campaign.waited").findLast(({ event: { data } }) => data.for === "provider")?.index ??
    -1;
  const since = Math.max(endedAt, waitedAt);
  const endedList = eventsOf(events, SESSION_FINISHED_KINDS).filter(
    ({ index, event }) => index > since && sessionEnded(event),
  );
  const crashed = new Set(
    endedList.flatMap(({ event: { data } }) => (data.ended === "crashed" ? [data.session] : [])),
  );
  if (crashed.size === 0) return { count: 0, crash: null };
  const firstTurn = new Map<string, number>();
  for (const {
    index,
    event: { data },
  } of eventsOf(events, SESSION_TURN_KINDS)) {
    if (index <= since || !isString(data.session) || isString(data.error) || crashed.has(data.session)) {
      continue;
    }
    if (!firstTurn.has(data.session)) firstTurn.set(data.session, index);
  }
  const back = Math.max(since, ...firstTurn.values());
  const sessions = endedList
    .flatMap(({ index, event }) => (index > back && event.data.ended !== "stopped" ? [event] : []))
    .toReversed();
  const kept = new Set(
    eventsOf(events, "build.checkpoint").flatMap(({ index, event: { data } }) =>
      index > since ? [data.session] : [],
    ),
  );
  const moved = (data: JsonObject) =>
    heldOut(data) ||
    numberOf(data.tries) > 0 ||
    (data.changed === true && (data.ended !== "crashed" || kept.has(data.session)));
  const whole = sessions.findIndex(({ data }) => data.ended !== "crashed" || moved(data));
  const [last] = sessions;
  return {
    count: whole === -1 ? sessions.length : whole,
    crash: last?.data.ended === "crashed" ? asString(last.data.crash) : null,
  };
}

export const compareRequestOf = (plan: Plan, target = plan.wanted.target) => ({
  ...plan.wanted,
  target,
  cap: plan.left,
  pastStop: plan.pastStop ?? undefined,
});

export function campaignState(events: readonly LogEvent[], plan: Plan) {
  const supply = supplyOf(events);
  const all = comparisonsOf(events);
  const reports = all.filter((each): each is ReportedComparison => each.report !== null);
  const reference = referenceOf(events);
  const starter = reports.map(({ report }) => report.starter).find(isString) ?? null;
  const latest = latestBuilt(events);
  const waiting = latest === reference ? null : latest;
  const last = reports.at(-1);
  const starterComparison =
    last?.fresh === starter && last.old === reference && starter !== reference ? last : undefined;
  const pair = reports.findLast(({ fresh, old }) => fresh === waiting && old === reference);
  const read = waiting === null ? starterComparison : pair;
  const fresh = freshIncumbent(events);
  const refAt = eventsOf(events, ["harness.promoted", "harness.reverted"]).at(-1)?.index ?? -1;
  const epochs = fresh ? [] : epochsOf(events, false);
  const starterCheck = !fresh && starterAction(epochs.at(-1)) === "check";
  const judged: CompareRequest["judged"] =
    plan.wanted.judged ?? judgedModeOf(draftObjectiveOf(events)) ?? false;
  const target = starterTarget(starterCheck, plan.wanted.level, plan.wanted.target, judged !== false);
  return {
    events,
    plan,
    supply,
    fresh,
    refAt,
    epochs,
    starterCheck,
    signals: pendingSignals(events),
    refused: new Set<string>(
      refusals(supply, { ...compareRequestOf(plan, target), judged }).map(({ code }) => code),
    ),
    all,
    reports,
    reference,
    starter,
    latest,
    waiting,
    read: read === undefined ? null : { ...read, starterComparison: waiting === null },
  };
}
