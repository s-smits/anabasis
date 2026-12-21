import { frozenChecker } from "../kernel/acceptance.ts";
import { comparisonFloor, sizeLines } from "../kernel/compare.ts";
import {
  append,
  CALL_KINDS,
  type EventKind,
  eventsOf,
  type LogEvent,
  readCompact,
  REFERENCE_KINDS,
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
import { draftObjectiveOf, judgedModeOf, pendingSignals } from "./opening.ts";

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
export type Ending =
  | "budget"
  | "stop"
  | "exam"
  | "no-room"
  | "environment"
  | "operator"
  | "control"
  | "finished";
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
  | { readonly move: "revert"; readonly why: string; readonly harness: string }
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

export const JUDGE_PAIR_PRIOR_DOLLARS = 0.75;
export const EXAMINE = "tools/eval/examine.ts";
export const DIGEST = /^[0-9a-f]{64}$/u;
export const short = (digest: string): string => digest.slice(0, 8);
const STARTED = "comparison.started";
const UNREAD =
  "the campaign's checker has never been read: run tools/eval/accept.ts, which puts every control and the do-nothing answer to the checks and says what each check has been seen to do";
const UNFROZEN =
  "exam checker is not frozen: freeze via tools/eval/accept.ts --freeze before spending on solves";
const UNRELEASED = "no task is released: the Builder has nothing to practise on";
const SESSION_FINISHED_KINDS: readonly EventKind[] = ["build.finished", "exam.finished", "draft.finished"];
const SESSION_TURN_KINDS: readonly EventKind[] = ["build.turn", "exam.turn", "draft.turn"];
const MOVE_SAY: Readonly<Partial<Record<ScheduledAction["move"], string>>> = {
  draft: "Examiner drafts the exam",
  accept: "audit the exam checker",
  prepare: "prepare and release practice tasks",
  examine: "wake Examiner",
  build: "run Builder",
};
const NAMING: readonly (readonly [EventKind, readonly string[]])[] = [
  ["build.started", ["parent"]],
  ["harness.version", ["parent", "version"]],
  ["build.finished", ["harness"]],
  ["build.checkpoint", ["harness"]],
  ["harness.imported", ["harness"]],
  ["comparison.started", ["starter", "old", "fresh"]],
  ["harness.promoted", ["harness"]],
  ["harness.reverted", ["harness", "from"]],
];
const NAMING_FIELDS = new Map<EventKind, readonly string[]>(NAMING);
const NAMING_KINDS: readonly EventKind[] = NAMING.map(([kind]) => kind);
const holding = (rows: readonly (readonly [boolean, string])[]) =>
  rows.flatMap(([holds, text]) => (holds ? [text] : []));
const alreadyStarted = (events: readonly LogEvent[], id: string, kind: typeof STARTED | "build.started") =>
  eventsOf(events, kind).some(({ event }) => event.data.session === id);

export class Refused extends Error {}

export function judgePairCost(events: readonly LogEvent[]): number {
  let [billed, completed] = [0, 0];
  for (const {
    event: { data },
  } of eventsOf(events, "referee.pair")) {
    if (!isNumber(data.billed) || data.billed <= 0) continue;
    billed += data.billed;
    if (isNumber(data.judge)) completed += 1;
  }
  return completed === 0 ? JUDGE_PAIR_PRIOR_DOLLARS : billed / completed;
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
      data.reading !== "not-scored" &&
      asArray(data.versions).length > 0 &&
      (data.reading === "step" || headroomStatus(data) === "open")
      ? [data]
      : [];
  });
  const lastStep = moves.findLastIndex((data) => data.reading === "step");
  const sinceStep =
    new Set(moves.slice(lastStep + 1).map((data) => data.fresh)).size +
    (lastStep === -1 ? reverts.length : 0);
  return { sinceStep, stop: sinceStep >= maxStalledRoundsOf(events) };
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

function sizeOf(supply: Supply, wanted: Pick<CompareRequest, "target" | "level" | "solves" | "judged">) {
  const scored = Math.min(wanted.target, supply.held);
  const floor = comparisonFloor(wanted.level);
  const pairs =
    wanted.judged === true || wanted.judged === "tie-break"
      ? wanted.solves + (wanted.solves % 2 === 0 ? wanted.solves / 2 : 0)
      : 0;
  return {
    scored,
    floor,
    test: 2 * scored * wanted.solves,
    judging: pairs * (supply.pairCost ?? JUDGE_PAIR_PRIOR_DOLLARS) * scored,
  };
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

export function refusals(supply: Supply, wanted: Omit<CompareRequest, "builds">) {
  const { scored, floor, test, judging } = sizeOf(supply, wanted);
  const { cap } = wanted;
  const [size = ""] = sizeLines(scored, wanted.level);
  const price = supply.billed === null ? null : test * supply.billed + judging;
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
      `${size}. A paid comparison needs at least ${String(floor)} active evaluation tasks, leaving room for one disputed task and one tie. Wake Examiner to write more evaluation tasks (examine, or ${EXAMINE} manually)${wanted.target < floor ? `. The --target of ${String(wanted.target)} is below ${String(floor)}` : ""}`,
    ],
    ["unread", supply.faults === null, `${UNREAD}. Cannot run a comparison before the checker is audited`],
    ["unfrozen", supply.faults !== null && !supply.frozen, UNFROZEN],
    ["stopped", stop.refuses, stop.why],
  ] as const;
  return [
    ...rows.flatMap(([code, holds, why]) => (holds ? [{ code, why }] : [])),
    ...(cap !== null && price !== null && cap.dollars < price
      ? [
          {
            code: "cap-short" as const,
            why: `budget cap of $${cap.dollars.toFixed(2)} is below the estimated $${price.toFixed(2)} needed for ${String(test)} comparison solves (based on mean spend so far): comparison would be cut short and unscored`,
          },
        ]
      : []),
  ];
}

const faultNote = (supply: Supply): readonly [boolean, string] => [
  (supply.faults ?? 0) > 0 && !supply.frozen,
  `checker audit found ${String(supply.faults)} fault(s) and the exam is not frozen: rejections may be checker bugs (tools/eval/accept.ts)`,
];

function admitStart(
  log: string,
  start: {
    readonly id: string;
    readonly kind: typeof STARTED | "build.started";
    readonly own?: () => void;
    readonly pastStop?: string | undefined;
  },
  decide: (supply: Supply) => { readonly refusals: readonly string[]; readonly notes: readonly string[] },
): string[] {
  const events = readCompact(log, CALL_KINDS);
  if (alreadyStarted(events, start.id, start.kind)) return [];
  const supply = supplyOf(events);
  const { refusals: refused, notes } = decide(supply);
  if (refused.length > 0) throw new Refused(refused.join("\n"));
  start.own?.();
  if (
    supply.stop.stop &&
    start.pastStop !== undefined &&
    !eventsOf(events, "stop.overridden").some(({ event }) => event.data.session === start.id)
  )
    append(log, "stop.overridden", {
      session: start.id,
      reason: start.pastStop,
      sinceStep: supply.stop.sinceStep,
    });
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
  return admitStart(log, { id, kind: STARTED, own, pastStop: wanted.pastStop }, (supply) => {
    const { scored, test, judging } = sizeOf(supply, wanted);
    const { cap } = wanted;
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
        ...holding([[wanted.builds && supply.released === 0, UNRELEASED], faultNote(supply)]),
        ...(cap !== null && afforded < test
          ? [
              `The $${String(cap.dollars)} cap reserves $${String(cap.reserve)} per solve (${plural(afforded, "solve")} guaranteed${judging > 0 ? ` beside ~$${judging.toFixed(2)} for judging` : ""}) against ${String(test)} scheduled solves${wanted.builds ? " (after the Builder session shares the same cap)" : ""}; the comparison will finish unscorable unless solves bill well below reserve.`,
            ]
          : []),
        ...stopVerdict(supply, wanted.pastStop).notes,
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
    readonly wanted: Pick<CompareRequest, "cap" | "pastStop"> & {
      readonly practiceSolves?: number | undefined;
    };
    readonly seats: "paid" | "scripted";
  },
): string[] {
  if (seats === "scripted") return [];
  return admitStart(log, { id, kind: "build.started", pastStop: wanted.pastStop }, (supply) => {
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
        ...holding([[supply.released === 0, UNRELEASED], faultNote(supply)]),
        ...(cap !== null && afforded !== null && practiceSolves !== undefined && afforded < practiceSolves
          ? [
              `the cap of $${String(cap.dollars)} holds a reserve of $${String(cap.reserve)} for ${String(afforded)} practice solves, and the session's limit is ${String(practiceSolves)}: the Builder is told the fewer, which falls by less than one a solve while solves bill under their reserve`,
            ]
          : []),
        ...stop.notes,
      ],
    };
  });
}

export function comparisonsOf(events: readonly LogEvent[]): Compared[] {
  const reports = new Map(lastReports(events).map((report) => [report.session, report]));
  const begun = new Map<string, Compared>();
  for (const {
    index: at,
    event: {
      data: { session, old, fresh, ladder },
    },
  } of eventsOf(events, STARTED)) {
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
  const since = Math.max(
    eventsOf(events, "campaign.ended").at(-1)?.index ?? -1,
    eventsOf(events, "campaign.waited").findLast(({ event: { data } }) => data.for === "provider")?.index ??
      -1,
  );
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
    if (
      index > since &&
      isString(data.session) &&
      !isString(data.error) &&
      !crashed.has(data.session) &&
      !firstTurn.has(data.session)
    )
      firstTurn.set(data.session, index);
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
  pastStop: plan.pastStop ?? undefined,
});

export function campaignState(events: readonly LogEvent[], plan: Plan) {
  const [supply, all, reference, latest, fresh] = [
    supplyOf(events),
    comparisonsOf(events),
    referenceOf(events),
    latestBuilt(events),
    freshIncumbent(events),
  ];
  const reports = all.filter((each): each is ReportedComparison => each.report !== null);
  const starter = reports.map(({ report }) => report.starter).find(isString) ?? null;
  const waiting = latest === reference ? null : latest;
  const last = reports.at(-1);
  const read =
    waiting === null
      ? last?.fresh === starter && last.old === reference && starter !== reference
        ? last
        : undefined
      : reports.findLast(({ fresh: cand, old }) => cand === waiting && old === reference);
  const refAt = eventsOf(events, REFERENCE_KINDS).at(-1)?.index ?? -1;
  const epochs = fresh ? [] : epochsOf(events, false);
  const starterCheck = !fresh && starterAction(epochs.at(-1)) === "check";
  const judged = plan.wanted.judged ?? judgedModeOf(draftObjectiveOf(events)) ?? false;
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

export function decidedLine(decided: ScheduledAction): string {
  const named = (harness: string) => (harness === "starter" ? "the Starter Pack" : short(harness));
  const what =
    MOVE_SAY[decided.move] ??
    (decided.move === "compare"
      ? `compare ${named(decided.fresh)} against ${named(decided.reference)}`
      : decided.move === "promote"
        ? `promote harness ${short(decided.harness)}`
        : decided.move === "revert"
          ? `revert reference to ${named(decided.harness)}`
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
  } of eventsOf(events, NAMING_KINDS)) {
    for (const field of NAMING_FIELDS.get(kind) ?? []) {
      const digest = data[field];
      if (!isString(digest) || !DIGEST.test(digest) || names.has(digest)) continue;
      if (field === "starter" || (kind === "build.started" && field === "parent")) names.set(digest, "A");
      else names.set(digest, letters(next++));
    }
  }
  return names;
}

export const calledBy =
  (names: ReadonlyMap<string, string>): Called =>
  (harness) => {
    const letter = names.get(harness);
    return letter !== undefined
      ? `${letter} (${short(harness)})`
      : DIGEST.test(harness)
        ? short(harness)
        : harness;
  };
