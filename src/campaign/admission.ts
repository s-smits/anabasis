import { frozenChecker } from "../kernel/acceptance.ts";
import { comparisonFloor, poweredFloor, sizeLines } from "../kernel/compare.ts";
import {
  CALL_KINDS,
  type EventKind,
  eventsOf,
  type LogEvent,
  readCompact,
  TRACE_KINDS,
} from "../kernel/log.ts";
import { billedBetween } from "../kernel/meter.ts";
import {
  activePromotionAt,
  type Cap,
  INTERRUPTED,
  lastReports,
  latestBuilt,
  maxStalledRoundsOf,
  pendingDecision,
  poolOf,
  referenceOf,
} from "../kernel/reports.ts";
import { countedSolves, ended } from "../kernel/solves.ts";
import { asArray, asString, isNumber, isString, type JsonObject, numberOf } from "../meta/json-shape.ts";
import { plural } from "../meta/text.ts";
import { pendingSignals } from "./opening.ts";

export interface Supply {
  readonly held: number;
  readonly released: number;
  readonly faults: number | null;
  readonly frozen: boolean;
  readonly billed: number | null;
  readonly markCost: number;
  readonly roundSetup: number;
  readonly stop: ReturnType<typeof stopRule>;
}
interface CompareRequest {
  readonly target: number;
  readonly solves: number;
  readonly level: number;
  readonly cap: Cap | null;
  readonly judged: boolean;
  readonly freshRound?: boolean;
}
export interface Plan {
  readonly patience: number;
  readonly unprepared: boolean;
  readonly practice: number | null;
  readonly wanted: Pick<CompareRequest, "target" | "level" | "solves" | "judged">;
  readonly prompted: boolean;
  readonly admits: readonly string[];
  readonly left: { readonly dollars: number; readonly reserve: number } | null;
  readonly budget?: number | null;
  readonly promotions: number | null;
  readonly attended?: boolean;
  readonly currentInstrument?: string;
}
export type Ending =
  "budget" | "stop" | "exam" | "no-room" | "environment" | "operator" | "control" | "finished";
export type ScheduledAction = (
  | { readonly move: "draft"; readonly why: string }
  | { readonly move: "accept"; readonly why: string }
  | { readonly move: "prepare"; readonly why: string }
  | { readonly move: "build"; readonly why: string }
  | { readonly move: "examine"; readonly why: string; readonly answers?: readonly number[] }
  | {
      readonly move: "compare";
      readonly why: string;
      readonly fresh: string;
      readonly reference: string;
      readonly id?: string;
    }
  | { readonly move: "promote"; readonly why: string; readonly harness: string }
  | {
      readonly move: "end";
      readonly why: string;
      readonly ending: Ending;
      readonly answers?: readonly number[];
    }
) & { readonly code: string };
export type Called = (harness: string) => string;

type Compared = { readonly id: string; readonly at: number; readonly old: string; readonly fresh: string } & (
  | { readonly report: JsonObject; readonly reported: number }
  | { readonly report: null; readonly reported: null }
);
type ReportedComparison = Compared & { readonly report: JsonObject; readonly reported: number };

export const JUDGING_PRIOR_DOLLARS = 0.2;
export const EXAMINE = "tools/eval/examine.ts";
export const DIGEST = /^[0-9a-f]{64}$/u;
export const short = (digest: string): string => digest.slice(0, 8);
const STARTED = "comparison.started";
const UNREAD =
  "the campaign's checker has never been read: run tools/eval/accept.ts, which puts every control and the do-nothing answer to the checks and says what each check has been seen to do";
const UNFROZEN =
  "exam checker is not frozen: freeze via tools/eval/accept.ts --freeze before spending on solves";
const UNRELEASED = "no task is released: the Builder has nothing to practise on";
export const SESSION_FINISHED_KINDS: readonly EventKind[] = [
  "build.finished",
  "exam.finished",
  "draft.finished",
];
const SESSION_TURN_KINDS: readonly EventKind[] = ["build.turn", "exam.turn", "draft.turn"];
const MOVE_SAY: Readonly<Partial<Record<ScheduledAction["move"], string>>> = {
  draft: "Examiner drafts the exam",
  accept: "audit the exam checker",
  prepare: "prepare and release practice tasks",
  examine: "wake Examiner",
  build: "run Builder",
};
const NAMING = new Map<EventKind, readonly string[]>([
  ["build.started", ["parent"]],
  ["harness.version", ["version"]],
  ["build.finished", ["harness"]],
  ["build.checkpoint", ["harness"]],
  ["harness.imported", ["harness"]],
  ["comparison.started", ["starter", "old", "fresh"]],
  ["harness.promoted", ["harness"]],
  ["harness.reverted", ["harness", "from"]],
]);
const holding = (rows: readonly (readonly [boolean, string])[]) =>
  rows.flatMap(([holds, text]) => (holds ? [text] : []));
const alreadyStarted = (events: readonly LogEvent[], id: string, kind: typeof STARTED | "build.started") =>
  eventsOf(events, kind).some(({ event }) => event.data.session === id);

export class Refused extends Error {}

export function judgingCost(events: readonly LogEvent[]): number {
  let [billed, completed] = [0, 0];
  for (const {
    event: { data },
  } of eventsOf(events, ["referee.pair", "referee.marks"])) {
    if (!isNumber(data.billed) || data.billed <= 0) continue;
    billed += data.billed;
    if (isNumber(data.judge) || isNumber(data.share)) completed += 1;
  }
  return completed === 0 ? JUDGING_PRIOR_DOLLARS : billed / completed;
}

export function billedRate(solves: ReturnType<typeof ended>): number | null {
  const bills = solves.flatMap(({ end }) => (isNumber(end.billed) ? [end.billed] : []));
  return bills.length === 0 ? null : bills.reduce((sum, bill) => sum + bill, 0) / bills.length;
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
      !(data.reading === "not-scored" && data.capped === true)
      ? [data]
      : [];
  });
  const lastStep = moves.findLastIndex((data) => data.reading === "step");
  const sinceStep = moves.length - 1 - lastStep + (lastStep === -1 ? reverts.length : 0);
  return { sinceStep, stop: sinceStep >= maxStalledRoundsOf(events) };
}

function roundSetupCost(events: readonly LogEvent[]): number {
  const reports = comparisonsOf(events).filter((each): each is ReportedComparison => each.report !== null);
  const prev = reports.at(-1);
  if (prev === undefined) return 0;
  const from =
    reports.length >= 2
      ? (reports.at(-2)?.reported ?? -1) + 1
      : (eventsOf(events, "contract.frozen").at(-1)?.index ?? -1) + 1;
  const prior = billedBetween(events, from, prev.at);
  const spentSince = billedBetween(events, prev.reported + 1);
  return Math.max(0, prior - spentSince);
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
    markCost: judgingCost(events),
    roundSetup: roundSetupCost(events),
    stop: stopRule(events),
  };
}

function priceOf(
  {
    billed,
    reserve,
    markCost,
  }: { readonly billed: number; readonly reserve: number; readonly markCost: number },
  { solves, judged }: CompareRequest,
  tasks: number,
): number {
  const test = 2 * tasks * solves;
  const judging = judged ? test * markCost : 0;
  return test * billed + judging + Math.max(0, reserve - billed - judging);
}

export function tasksAfforded({ held, billed, markCost }: Supply, wanted: CompareRequest): number {
  const { target, level, cap } = wanted;
  let tasks = Math.min(target, held);
  if (cap === null || billed === null) return tasks;
  const least = poweredFloor(level, target);
  while (tasks > least && priceOf({ ...cap, billed, markCost }, wanted, tasks) > cap.dollars) tasks -= 1;
  return tasks;
}

const stopped = ({ stop }: Supply) =>
  [
    stop.stop,
    `${String(stop.sinceStep)} comparisons and reverts in a row since the last promotion showed no improvement (patience limit reached). Relaunch with a higher --patience to continue`,
  ] as const;

export function refusals(supply: Supply, wanted: CompareRequest) {
  const { cap } = wanted;
  const { billed, markCost } = supply;
  const [scored, floor, least] = [
    Math.min(wanted.target, supply.held),
    comparisonFloor(wanted.level),
    poweredFloor(wanted.level, wanted.target),
  ];
  const setup = wanted.freshRound === true ? supply.roundSetup : 0;
  const test = cap === null || billed === null ? null : priceOf({ ...cap, billed, markCost }, wanted, least);
  const [size = ""] = sizeLines(scored, wanted.level);
  const rows = [
    [
      "no-held",
      supply.held === 0,
      "no hidden evaluation tasks are available to score: wake Examiner to write them (examine), or import a pack via tools/campaign/prepare.ts",
    ],
    [
      "held-short",
      supply.held > 0 && scored < floor,
      `${size}. A paid comparison needs at least ${String(floor)} active evaluation tasks, leaving room for one disputed task and one tie. Wake Examiner to write more evaluation tasks (examine, or ${EXAMINE} manually)${wanted.target < floor ? `. The --target of ${String(wanted.target)} is below ${String(floor)}` : ""}`,
    ],
    ["unread", supply.faults === null, `${UNREAD}. Cannot run a comparison before the checker is audited`],
    ["unfrozen", supply.faults !== null && !supply.frozen, UNFROZEN],
    ["stopped", ...stopped(supply)],
  ] as const;
  return [
    ...rows.flatMap(([code, holds, why]) => (holds ? [{ code, why }] : [])),
    ...(cap !== null && test !== null && cap.dollars < test + setup
      ? [
          {
            code: "cap-short" as const,
            why:
              setup > 0
                ? `budget cap of $${cap.dollars.toFixed(2)} is below the estimated $${(test + setup).toFixed(2)} needed for another round ($${setup.toFixed(2)} prior pre-comparison spend plus $${test.toFixed(2)} for a comparison of ${plural(least, "task")})`
                : `budget cap of $${cap.dollars.toFixed(2)} is below the estimated $${test.toFixed(2)} needed for a comparison of ${plural(least, "task")} (based on mean spend so far): comparison would be cut short and unscored`,
          },
        ]
      : []),
  ];
}

function admitStart(
  log: string,
  start: { readonly id: string; readonly kind: typeof STARTED | "build.started"; readonly own?: () => void },
  decide: (supply: Supply) => { readonly refusals: readonly string[]; readonly notes: readonly string[] },
): string[] {
  const events = readCompact(log, CALL_KINDS);
  if (alreadyStarted(events, start.id, start.kind)) return [];
  const supply = supplyOf(events);
  const { refusals: refused, notes } = decide(supply);
  if (refused.length > 0) throw new Refused(refused.join("\n"));
  start.own?.();
  return [...notes];
}

export function admitComparison(
  log: string,
  {
    id,
    wanted,
    seats,
    own,
  }: {
    readonly id: string;
    readonly wanted: CompareRequest;
    readonly seats: "paid" | "scripted";
    readonly own: () => void;
  },
): string[] {
  if (seats === "scripted") {
    if (!alreadyStarted(readCompact(log, TRACE_KINDS), id, STARTED)) own();
    return [];
  }
  return admitStart(log, { id, kind: STARTED, own }, (supply) => {
    const { cap } = wanted;
    const scored = tasksAfforded(supply, wanted);
    const test = 2 * scored * wanted.solves;
    const judging = wanted.judged ? test * supply.markCost : 0;
    const afforded = cap === null ? test : Math.max(0, Math.floor((cap.dollars - judging) / cap.reserve));
    return {
      refusals: [
        ...(cap === null
          ? ["no --cap is set: comparisons require a dollar cap to prevent unbounded spend"]
          : []),
        ...refusals(supply, wanted).map(({ why }) => why),
      ],
      notes: [
        `${String(supply.held)} held-out · ${String(supply.released)} practice · ${String(scored)} ready to score`,
        ...sizeLines(scored, wanted.level),
        ...(cap !== null && afforded < test
          ? [
              `The $${String(cap.dollars)} cap reserves $${String(cap.reserve)} per solve (${plural(afforded, "solve")} guaranteed${judging > 0 ? ` beside ~$${judging.toFixed(2)} for judging` : ""}) against ${String(test)} scheduled solves; the comparison will finish unscorable unless solves bill well below reserve.`,
            ]
          : []),
      ],
    };
  });
}

export function admitSession(
  log: string,
  {
    id,
    wanted,
    seats,
  }: {
    readonly id: string;
    readonly wanted: Pick<CompareRequest, "cap"> & { readonly practiceSolves?: number | undefined };
    readonly seats: "paid" | "scripted";
  },
): string[] {
  if (seats === "scripted") return [];
  return admitStart(log, { id, kind: "build.started" }, (supply) => {
    const { cap, practiceSolves } = wanted;
    const afforded = cap === null ? null : Math.floor(cap.dollars / cap.reserve);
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
        stopped(supply),
      ]),
      notes: [
        `${String(supply.released)} released for practice · no comparison follows this session`,
        ...holding([[supply.released === 0, UNRELEASED]]),
        ...(cap !== null && afforded !== null && practiceSolves !== undefined && afforded < practiceSolves
          ? [
              `the cap of $${String(cap.dollars)} holds a reserve of $${String(cap.reserve)} for ${String(afforded)} practice solves, and the session's limit is ${String(practiceSolves)}: the Builder is told the fewer, which falls by less than one a solve while solves bill under their reserve`,
            ]
          : []),
      ],
    };
  });
}

export function comparisonsOf(events: readonly LogEvent[]): Compared[] {
  const reports = new Map(lastReports(events).map((report) => [report.session, report]));
  return eventsOf(events, STARTED).flatMap(({ index: at, event: { data } }) => {
    const { session, old, fresh, ladder } = data;
    if (!isString(session) || !isString(old) || !isString(fresh) || ladder === true) return [];
    const last = reports.get(session);
    return {
      id: session,
      at,
      old,
      fresh,
      ...(last === undefined
        ? { report: null, reported: null }
        : { report: last.data, reported: last.index }),
    };
  });
}

export const heldOut = (data: JsonObject): boolean => asArray(data.held).length > 0;
export const sessionInterrupted = ({ data }: LogEvent): boolean =>
  INTERRUPTED.has(data.ended) && !heldOut(data);

export function crashedRun(events: readonly LogEvent[]) {
  const cleared = events.findLastIndex(
    ({ kind, data }) => kind === "campaign.ended" || (kind === "campaign.waited" && data.for === "provider"),
  );
  const recent = events.slice(cleared + 1);
  const finished = eventsOf(recent, SESSION_FINISHED_KINDS);
  const crashed = new Set(
    finished.flatMap(({ event: { data } }) => (data.ended === "crashed" ? [data.session] : [])),
  );
  const working = new Map<unknown, number>();
  for (const { index, event } of eventsOf(recent, SESSION_TURN_KINDS).toReversed()) {
    const { session, error } = event.data;
    if (!isString(error) && !crashed.has(session)) working.set(session, index);
  }
  const back = Math.max(...working.values());
  const sessions = finished
    .flatMap(({ index, event }) => (index > back && event.data.ended !== "stopped" ? [event] : []))
    .toReversed();
  const kept = new Set(eventsOf(recent, "build.checkpoint").map(({ event }) => event.data.session));
  const whole = sessions.findIndex(
    ({ data }) =>
      data.ended !== "crashed" ||
      heldOut(data) ||
      numberOf(data.tries) > 0 ||
      (data.changed === true && kept.has(data.session)),
  );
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
});

export function campaignState(events: readonly LogEvent[], plan: Plan) {
  const [supply, all, reference, latest] = [
    supplyOf(events),
    comparisonsOf(events),
    referenceOf(events),
    latestBuilt(events),
  ];
  const reports = all.filter((each): each is ReportedComparison => each.report !== null);
  const waiting = latest === reference ? null : latest;
  const read =
    waiting === null
      ? null
      : (reports.findLast(({ fresh: cand, old }) => cand === waiting && old === reference) ?? null);
  const freshRound = pendingDecision(events) === null && reports.length > 0;
  return {
    events,
    plan,
    supply,
    signals: pendingSignals(events),
    refused: new Set<string>(
      refusals(supply, { ...compareRequestOf(plan), freshRound }).map(({ code }) => code),
    ),
    all,
    reports,
    waiting,
    read,
  };
}

export function decidedLine(decided: ScheduledAction): string {
  const what =
    MOVE_SAY[decided.move] ??
    (decided.move === "compare"
      ? `compare ${short(decided.fresh)} against ${short(decided.reference)}`
      : decided.move === "promote"
        ? `promote harness ${short(decided.harness)}`
        : `campaign ends (${decided.move === "end" ? decided.ending : ""})`);
  return `${what}: ${decided.why}`;
}

function letters(nth: number): string {
  const rest = Math.floor(nth / 26);
  const last = String.fromCodePoint(65 + (nth % 26));
  return rest === 0 ? last : `${letters(rest - 1)}${last}`;
}

export function namesOf(events: readonly LogEvent[]): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  let next = 1;
  for (const {
    event: { kind, data },
  } of eventsOf(events, [...NAMING.keys()])) {
    for (const field of NAMING.get(kind) ?? []) {
      const digest = data[field];
      if (!isString(digest) || !DIGEST.test(digest) || names.has(digest)) continue;
      if (field === "starter" || field === "parent") names.set(digest, "A");
      else names.set(digest, letters(next++));
    }
  }
  return names;
}

export const calledBy =
  (names: ReadonlyMap<string, string>): Called =>
  (harness) => {
    const letter = names.get(harness);
    return letter === undefined ? short(harness) : `${letter} (${short(harness)})`;
  };
