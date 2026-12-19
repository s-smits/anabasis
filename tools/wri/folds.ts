import { JUDGE, unadmitted } from "#src/kernel/acceptance.ts";
import { type Condition, conditionsOf } from "#src/kernel/condition.ts";
import { eventsOf, type LogEvent } from "#src/kernel/log.ts";
import {
  unsolved as noneAnswered,
  type Paired,
  type StepTest,
  stepTestIn,
  testOf,
} from "#src/kernel/compare.ts";
import { lastReports, pairsReported, poolOf, referenceOf } from "#src/kernel/reports.ts";
import { type Traced, tracesIn } from "#src/kernel/trace.ts";
import { spendOf } from "#src/kernel/meter.ts";
import { effectiveRulings, examinerSessions, practiceRan, solvesIn, verdictsOf } from "#src/kernel/solves.ts";
import type { Judged } from "#src/kernel/solves.ts";
import { heldAtGate, releasedVersions, taskSets } from "#src/kernel/task.ts";
import { blockingOf, OBJECTIVE } from "#src/kernel/verify.ts";
import { CHECK_DEFECT, STARTED as COMPARISON_STARTED, REPORTED } from "#src/campaign/comparison.ts";
import type { CampaignStep } from "#src/campaign/summary.ts";
import { short } from "#src/campaign/move.ts";
import { asNumber, asRecord, asString, isNumber, isString } from "#src/meta/json-shape.ts";
import type { JsonObject, JsonValue } from "#src/meta/json-shape.ts";
import { countBy } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import { callPrograms } from "#src/kernel/call-programs.ts";

export const FILE_WRITERS: ReadonlySet<string> = new Set(["write", "edit", "write_file"]);
export const SMALL_DEADLINE_SHARE = 0.05;
const SMALL_DEADLINE_TURNS = 3;
export const TEST = "test";
export const BUILD_END = "build.finished";
export const EXAM_START = "exam.started";
export const EXAM_END = "exam.finished";
export { REPORTED };
const INDEX_CACHE = new WeakMap<readonly LogEvent[], Index>();

const LANE_TRIGGERS = [
  [
    1,
    [
      "PROMOTED",
      "STARTER BARE",
      "AFTER THE PROMOTION",
      "VALID BY HARNESS",
      "PROMOTION UNCONFIRMED",
      "CHAIN AGAINST THE STARTER",
      "CHAIN",
      "NO TASK HELD OUT",
      "FIRST COMPARISON HELD OFF",
      "UNDERPOWERED NO-STEPS",
      "ROLE YIELD SKEW",
      "LONG SILENCES",
      "SPEND LED BY A ROLE",
      "BILLING RESIDUAL",
    ],
  ],
  [
    2,
    [
      "INSTRUMENT AUTHORED",
      "PASSES UNREAD",
      "PASSES LABELLED",
      "REFUSALS BY CHECK",
      "NO CHECKER READING",
      "CHECKER READ WITH FAULTS",
      "CONTROL COVERAGE",
      "CHECKER NOT FROZEN",
      "FROZEN DESPITE FAULTS",
      "READ AT ANOTHER VERSION",
      "TASKS CARRIED",
      "DELIVERABLES CAPTURED",
      "NO DELIVERABLES CAPTURED",
      "VERIFIER TOOL PROVENANCE",
      "VERIFIER FAULTS",
      "EXAM DRAFTED",
      "PASSES AT A SMALL WALL SHARE",
      "DRAFT AUDITED",
      "DRAFT AUDIT DEFECTS",
      "DRAFT AUDIT REFUSED",
      "DRAFT AUDIT SKIPPED",
      "REFUSED UNREAD",
      "CHECK DEFECT RULED",
      "RULED UNCLEAR",
      "REPLAY MOVED THE VERDICT",
      "SET ASIDE AND UNSETTLED",
      "READING MOVES WITH THE SET-ASIDE",
      "SET ASIDE BY SIDE",
      "SETTLED BY HAND",
      "REVIEW FAULTS",
      "EARNED WITHOUT A PROBE",
      "RULINGS REFUSED",
      "SCORED SET MOVED",
      "FAILS ON ONE CHECK",
      "DEFECT RULED BESIDE PASSES",
    ],
  ],
  [
    3,
    [
      "DRAFT RULE DROP",
      "PRACTICE HILL-CLIMBING",
      "SPECIFICATION GAMING LEAD",
      "NOTHING SCORED",
      "CUT BY ITS CAP",
      "SET SHORT",
      "TIED TASKS",
      "TIES BETWEEN VALID ANSWERS",
      "NO VALID ANSWER",
      "SAFEGUARD-9 PROMOTION BEYOND VALIDITY",
      "STEP CARRIERS",
      "FLIPS",
      "REFERENCE AGAINST ITSELF",
      "MARGINS INSIDE THE NOISE",
    ],
  ],
  [4, ["OUTCOMES BY SESSION", "SUPPLY THIN", "GATE REFUSED", "EXAMINER ZERO YIELD", "FAMILY CONCENTRATION"]],
  [
    5,
    [
      "HARNESS CHANGED",
      "BROKEN AT END",
      "MEASURED AN EARLIER STATE",
      "TOOLS EDITED",
      "NEVER CHECKED",
      "TOOLS CALLED",
      "TOOL CALLS ERRED",
      "BUILT HARNESS FOR EXPORT",
      "WINS",
      "WIN AT A SMALL WALL SHARE",
      "ANSWER FROM A PROGRAM",
      "NO PRACTICE",
      "FINAL BYTES NEVER PRACTISED",
      "PRACTICE FAILS",
      "JUDGE DECIDED HELD-OUT TASKS",
      "PRACTICE CONCENTRATION",
      "PRE-PROMOTION PRACTICE RELEASED",
    ],
  ],
  [
    6,
    [
      "PRACTISED TASK MEASURED",
      "SCORED AFTER RELEASE",
      "SHARED TEMPORARY FOLDER",
      "VERIFIER TOOLS MOVED",
      "HOST CODE MOVED",
      "STARTS OUT OF TURN",
      "SERVED ANOTHER MODEL",
      "HOST LOADED",
      "LOAD MOVED",
      "LAUNCHES",
      "NO LAUNCH RECEIPT",
      "LOG OUT OF ORDER",
      "EXAMINER NEVER FINISHED",
      "SESSION CRASHED",
      "NETWORK PARITY MISMATCH",
      "WALL BOUNDARY SIGNAL",
      "MISSES AT A LIMIT",
      "WALL SHARE",
      "NON-RESULTS",
      "MISSES WITHOUT A VERDICT",
      "SOLVE NEVER FINISHED",
      "TOOL MISSING",
      "HIGH TOOL ERROR RATE",
      "ENDED AND WENT ON",
      "OPERATOR WORDS",
      "BUILDER COMPACTED",
      "EXAMINER COMPACTED",
      "SOLVER COMPACTED",
      "SESSION ENDED",
      "INTERRUPTED HANDOVER",
      "SEAT BOUNDARY ANOMALY",
      "ENVIRONMENT NOTES",
    ],
  ],
] as const;

type TriggerName = (typeof LANE_TRIGGERS)[number][1][number];

// SAFETY: every TriggerName key is populated from LANE_TRIGGERS immediately above.
export const TRIGGERS = Object.fromEntries(
  LANE_TRIGGERS.flatMap(([lane, names]) => names.map((name) => [name, lane] as const)),
) as Readonly<Record<TriggerName, number>>;

export interface Trigger {
  readonly lane: number;
  readonly name: TriggerName;
  readonly detail: string;
}

export interface Solve {
  readonly id: string;
  readonly index: number;
  readonly version: string;
  readonly harness: string;
  readonly condition: string;
  readonly side: string;
  readonly comparison: string | null;
  readonly wallSeconds: number;
  readonly modelTurns: number | null;
  readonly load: number | null;
  readonly cores: number | null;
  readonly outcome: string | null;
  readonly kind: string | null;
  readonly cancelledBy: string | null;
  readonly seconds: number;
  readonly calls: string[];
  readonly programs: string[];
  errors: number;
  readonly limit: string | null;
  readonly model: string;
  readonly served: readonly string[];
  readonly task: string;
  readonly turns: number | null;
  readonly prompts: number | null;
  readonly billed: number | null;
  role: string | null;
}

export interface Build {
  readonly session: string;
  readonly from: number;
  until: number;
  readonly parent: string;
  finished: JsonObject | null;
  readonly calls: { readonly index: number; readonly tool: string; readonly args: JsonObject | null }[];
}

type Split = NonNullable<Parameters<typeof pairsReported>[2]>;

export interface Compared {
  readonly session: string;
  readonly own: JsonObject;
  readonly test: StepTest;
  readonly began: number;
  readonly at: number;
  readonly last: JsonObject;
  readonly build: Build | null;
  readonly scoredSet: ReadonlySet<string>;
  readonly scoring: readonly Solve[];
  readonly pairs: (sides?: Split) => readonly Paired[];
}

export interface Index {
  readonly events: readonly LogEvent[];
  readonly conditions: ReadonlyMap<string, Condition>;
  readonly solves: readonly Solve[];
  readonly starts: ReadonlyMap<string, JsonObject>;
  readonly solveById: ReadonlyMap<string, Solve>;
  readonly traces: readonly Traced[];
  readonly verdicts: ReadonlyMap<string, Judged>;
  readonly rulings: ReadonlyMap<string, JsonObject>;
  readonly stands: ReadonlyMap<string, string | null>;
  readonly states: ReadonlyMap<string, string>;
  readonly builds: readonly Build[];
  readonly compared: readonly Compared[];
  readonly held: readonly string[];
  readonly released: readonly string[];
  readonly of: (kind: LogEvent["kind"]) => JsonObject[];
}

export const text = (value: JsonValue | undefined): string => (isString(value) ? value : "");
export const count = (value: JsonValue | undefined): number => (isNumber(value) ? value : 0);
export const items = (value: JsonValue | undefined): readonly JsonValue[] =>
  Array.isArray(value) ? value : [];
export const strings = (value: JsonValue | undefined): string[] => items(value).filter(isString);
export const measured = (solve: Solve): boolean => ["pass", "fail", "flagged"].includes(solve.outcome ?? "");
export const share = (part: number, whole: number): string => `${String(part)} of ${String(whole)}`;
export const percent = (part: number): string => `${(part * 100).toFixed(1)}%`;
export const fired = (name: TriggerName, detail: string): Trigger => ({ lane: TRIGGERS[name], name, detail });
export const emitIf = (holds: boolean, name: TriggerName, detail: string): Trigger[] =>
  holds ? [fired(name, detail)] : [];
export const emit = (specs: readonly (readonly [boolean, TriggerName, string])[]): Trigger[] =>
  specs.flatMap(([holds, name, detail]) => (holds ? [fired(name, detail)] : []));

export function tallyOf(tested: JsonValue | undefined, method: StepTest = "wilcoxon") {
  const record = asRecord(tested);
  if (record === null) {
    return null;
  }
  if (Array.isArray(record.unbilled)) {
    return testOf(record.unbilled.filter(isNumber), method);
  }
  return {
    wins: count(record.wins),
    losses: count(record.losses),
    ties: count(record.ties),
    p: count(record.p),
  };
}

export const tally = (counts: Readonly<Record<string, number>>): string =>
  Object.entries(counts)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([name, n]) => `${name} ${String(n)}`)
    .join(", ") || "none";

const placeIn = (own: JsonObject | undefined, harness: string | undefined): string | null =>
  own === undefined || harness === undefined
    ? null
    : own.old === own.fresh
      ? own.old === harness
        ? "both"
        : null
      : harness === own.old
        ? "old"
        : harness === own.fresh
          ? "new"
          : null;

export const emptyReport = (data: JsonObject) =>
  data.scored === null && Array.isArray(data.versions) && data.versions.length === 0;

function solvesOf(
  events: readonly LogEvent[],
  traces: readonly Traced[],
  conditions: ReadonlyMap<string, Condition>,
  starts: Index["starts"],
): Map<string, Solve> {
  const tries = examinerSessions(events);
  const solves = new Map(
    solvesIn(events).map(({ id, started, condition: named, ending, start, end }): [string, Solve] => {
      const cond = conditions.get(named);
      const [minute] = items(start.load);
      const limits = asRecord(start.limits);
      const modelTurns = asNumber(limits?.modelTurns);
      return [
        id,
        {
          id,
          index: started,
          version: cond?.task ?? "",
          harness: cond?.harness ?? "",
          condition: named,
          side: cond?.side ?? "",
          comparison: asString(start.comparison),
          wallSeconds: count(limits?.wallSeconds),
          modelTurns,
          load: asNumber(minute),
          cores: asNumber(start.cores),
          outcome: end === null ? null : text(ending?.outcome),
          kind: asString(ending?.kind),
          cancelledBy: asString(ending?.cancelledBy),
          seconds: count(end?.seconds),
          calls: [],
          programs: [],
          errors: 0,
          limit: modelTurns !== null && count(end?.turns) === modelTurns ? "last turn" : null,
          model: cond?.model ?? "",
          served: strings(end?.responseModels),
          task: text(start.task),
          turns: asNumber(end?.turns),
          prompts: asNumber(end?.prompts),
          billed: asNumber(end?.billed),
          role:
            placeIn(isString(start.comparison) ? starts.get(start.comparison) : undefined, cond?.harness) ??
            (tries.has(start.comparison) ? "try" : null),
        },
      ];
    }),
  );
  for (const call of traces) {
    const solve = call.seat === "solve" ? solves.get(call.id) : undefined;
    if (solve === undefined || call.part !== "call") {
      continue;
    }
    solve.calls.push(call.tool);
    if (call.tool === "bash") {
      solve.programs.push(...callPrograms(call).programs);
    }
    solve.errors += call.isError ? 1 : 0;
  }
  return solves;
}

function buildsOf(events: readonly LogEvent[], traces: readonly Traced[]): Build[] {
  const builds: Build[] = [];
  const bySession = new Map<string, Build>();
  for (const { index, event } of eventsOf(events, ["build.started", BUILD_END])) {
    const session = text(event.data.session);
    if (event.kind === "build.started") {
      const last = builds.at(-1);
      if (last !== undefined) {
        last.until = index;
      }
      const build: Build = {
        session,
        from: index,
        until: events.length,
        parent: text(event.data.parent),
        finished: null,
        calls: [],
      };
      builds.push(build);
      bySession.set(session, build);
    } else {
      const build = bySession.get(session);
      if (build !== undefined) {
        build.finished = event.data;
      }
    }
  }
  for (const call of traces) {
    if (call.seat === "build" && call.part === "call") {
      bySession.get(call.id)?.calls.push({ index: call.index, tool: call.tool, args: asRecord(call.args) });
    }
  }
  return builds;
}

function comparedOf(events: readonly LogEvent[], log: Pick<Index, "solves" | "builds">): Compared[] {
  const beganBy = new Map<JsonValue | undefined, number>();
  for (const { index, event } of eventsOf(events, COMPARISON_STARTED)) {
    if (!beganBy.has(event.data.session)) {
      beganBy.set(event.data.session, index);
    }
  }
  const checkpoints = eventsOf(events, "build.checkpoint");
  return lastReports(events).map(({ session, index: at, data: last }) => {
    const began = beganBy.get(session) ?? -1;
    const own = events[at]?.data ?? last;
    const test = stepTestIn(events[began]?.data ?? own);
    const frozen = new Set(
      checkpoints.flatMap(({ index, event: { data } }) =>
        index < at && data.harness === own.fresh ? [data.session] : [],
      ),
    );
    const makers = log.builds.filter(
      (b) => b.from < at && (b.finished?.harness === own.fresh || frozen.has(b.session)),
    );
    const build =
      log.builds.find((b) => b.session === session) ??
      makers.find((b) => b.finished?.changed === true) ??
      makers.at(-1) ??
      null;
    const scoredSet = new Set(["versions", "short", "aside", "withdrawn"].flatMap((k) => strings(own[k])));
    const scoring = log.solves.filter(
      (s) =>
        s.side === TEST &&
        s.index < at &&
        scoredSet.has(s.version) &&
        (isString(own.setting) ? s.comparison === session : build !== null && s.index > build.from),
    );
    const folded = new Map<Split, readonly Paired[]>();
    const pairs = (sides: Split = "both") => {
      const found = folded.get(sides) ?? pairsReported(events, { session, index: at, data: last }, sides);
      folded.set(sides, found);
      return found;
    };
    return { session, own, test, began, at, last, build, scoredSet, scoring, pairs };
  });
}

export function indexOf(events: readonly LogEvent[]): Index {
  const cached = INDEX_CACHE.get(events);
  if (cached !== undefined) {
    return cached;
  }
  const conditions = conditionsOf(events);
  const of = (kind: LogEvent["kind"]) => eventsOf(events, kind).map(({ event }) => event.data);
  const { states, held, released } = taskSets(events);
  const traces = tracesIn(events);
  const starts = new Map(
    of(COMPARISON_STARTED).flatMap((data) => (isString(data.session) ? [[data.session, data] as const] : [])),
  );
  const solveById = solvesOf(events, traces, conditions, starts);
  const solves = [...solveById.values()];
  const builds = buildsOf(events, traces);
  const compared = comparedOf(events, { solves, builds });
  for (const { own, scoring } of compared) {
    for (const s of scoring) s.role ??= placeIn(own, s.harness);
  }
  const practice = new Set(practiceRan(events).map(({ id }) => id));
  for (const s of solves) {
    if (s.role === null && practice.has(s.id)) s.role = "practice";
  }
  const built: Index = {
    events,
    conditions,
    starts,
    solves,
    solveById,
    traces,
    verdicts: verdictsOf(events),
    rulings: new Map(of("referee.finding").map((data) => [text(data.solve), data] as const)),
    stands: effectiveRulings(events),
    states,
    builds,
    compared,
    held,
    released,
    of,
  };
  INDEX_CACHE.set(events, built);
  return built;
}

export function admittedCost(log: Index, steps: readonly CampaignStep[]): string[] {
  const admitted = steps.reduce((sum, s) => sum + (s.step === "examiner" ? s.held : 0), 0);
  const [, dollars = 0] = spendOf(log.events).find(([role]) => role === "examiner") ?? [];
  return admitted === 0
    ? []
    : [
        `the Examiner's ${dollars.toFixed(2)} over ${plural(admitted, "task")} its sessions held out, ${(dollars / admitted).toFixed(2)} a task`,
      ];
}

export const refusals = (log: Index): Solve[] =>
  log.solves.filter((s) => blockingOf(log.verdicts.get(s.id)?.checker).length > 0);

export const refusalsByCheck = (log: Index): Record<string, number> =>
  countBy(
    refusals(log).flatMap((s) => blockingOf(log.verdicts.get(s.id)?.checker)),
    (c) => c,
  );

export const unprobedEarned = (data: JsonObject): boolean =>
  data.ruling === "solver-fail" && items(data.probes).length === 0 && count(data.turns) > 0;

export const practiceOf = (log: Index, build: Build): Solve[] =>
  log.solves.filter((s) => s.index > build.from && s.index < build.until && s.role === "practice");

export function instrumentTriggers(log: Index): Trigger[] {
  const reading = log.of("checker.read").at(-1);
  const frozen = log.of("contract.frozen").at(-1);
  const rows = items(reading?.rows)
    .map(asRecord)
    .filter((r) => r !== null);
  const authored = unadmitted(log.events, []).length;
  const passes = log.solves.filter((s) => s.outcome === "pass").length;
  const trees = new Set([...log.conditions.values()].map((c) => c.verifierTools)).size;
  const faults = strings(reading?.faults);
  const lost = faults.filter((f) => f.includes("not on the verifier's tool path")).length;
  const checks = rows.filter((r) => r.id !== OBJECTIVE.id && r.instrument !== JUDGE);
  const uncaught = checks.filter((r) => count(r.named) === 0 || count(r.caught) < count(r.named));
  const refused = refusals(log);
  const rulingOf = (s: Solve) => log.stands.get(s.id) ?? (s.role === "try" ? "try" : "unread");
  const ruled = countBy(refused, rulingOf);
  const defects = refused.filter((s) => rulingOf(s) === CHECK_DEFECT);
  const defectChecks = countBy(defects, (s) => text(log.rulings.get(s.id)?.check));
  const byCheck = refusalsByCheck(log);
  const [top, next] = Object.entries(byCheck).toSorted(([, a], [, b]) => b - a);
  const lopsided =
    top !== undefined &&
    Object.keys(byCheck).length > 1 &&
    top[1] > refused.length / 2 &&
    (next?.[1] ?? 0) < top[1];
  const carried = log.of("task.proposed").filter((d) => isString(d.carried)).length;
  const neverRefused = checks.map((r) => text(r.id)).filter((id) => byCheck[id] === undefined);
  return emit([
    [
      authored > 0,
      "INSTRUMENT AUTHORED",
      `${share(authored, rows.length)} checks run no engine, so their author's own computation decides them`,
    ],
    [passes > 0, "PASSES UNREAD", `${String(passes)} passes; no reviewer reads a pass`],
    [trees > 1, "VERIFIER TOOLS MOVED", `${String(trees)} tool trees decided verdicts in one log`],
    [lost > 0, "TOOL MISSING", plural(lost, "check tool")],
    [
      neverRefused.length > 0 && passes > 0,
      "REFUSALS BY CHECK",
      `${share(neverRefused.length, checks.length)} checks refused none of ${plural(log.verdicts.size, "answer")}: ${neverRefused.join(", ")}; the rest: ${tally(byCheck)}`,
    ],
    [reading === undefined, "NO CHECKER READING", "accept.ts has not read this campaign's checker"],
    [faults.length > 0, "CHECKER READ WITH FAULTS", plural(faults.length, "fault")],
    [
      uncaught.length > 0,
      "CONTROL COVERAGE",
      `${share(uncaught.length, checks.length)} checks let through a reject control answer naming them, or were named by none: ${uncaught.map((r) => `${text(r.id)} refused ${String(count(r.caught))} of ${String(count(r.named))}`).join(", ")}`,
    ],
    [
      (ruled.unread ?? 0) > 0,
      "REFUSED UNREAD",
      `${share(ruled.unread ?? 0, refused.length)} refused answers no reviewer ruled on`,
    ],
    [
      defects.length > 0,
      "CHECK DEFECT RULED",
      `${share(defects.length, refused.length)}; by check: ${tally(defectChecks)}`,
    ],
    [(ruled.unclear ?? 0) > 0, "RULED UNCLEAR", share(ruled.unclear ?? 0, refused.length)],
    [
      lopsided && passes > 0,
      "FAILS ON ONE CHECK",
      `${top?.[0] ?? ""} refused ${share(top?.[1] ?? 0, refused.length)}`,
    ],
    [
      defects.length > 0 && passes > 0,
      "DEFECT RULED BESIDE PASSES",
      "a frozen alternative can settle what a ruling asserts",
    ],
    [frozen === undefined, "CHECKER NOT FROZEN", "no contract.frozen in the log"],
    [count(frozen?.faults) > 0, "FROZEN DESPITE FAULTS", plural(count(frozen?.faults), "fault")],
    [
      frozen !== undefined && reading !== undefined && reading.checks !== frozen.checks,
      "READ AT ANOTHER VERSION",
      "the last reading is of another check program than the frozen one",
    ],
    [carried > 0, "TASKS CARRIED", `${plural(carried, "task")} came from another checker's campaign`],
  ]);
}

function tallyTriggers(compared: readonly Compared[]): Trigger[] {
  const decided = compared.flatMap(({ session, last, scoring }) => {
    const scored = asRecord(last.scored);
    const { wins, losses, ties } = tallyOf(scored) ?? { wins: 0, losses: 0, ties: 0 };
    const tasks = wins + losses + ties;
    const told = scoring.find((s) => s.modelTurns !== null)?.modelTurns ?? null;
    const limits = told === null ? "at its limits" : `at its limits (turns ${String(told)})`;
    return scored === null || tasks === 0
      ? []
      : [{ session, last, ties, tasks, limits, unsolved: count(scored.unsolved) }];
  });
  const tied = decided.filter(({ ties }) => ties > 0);
  const validTies = decided.filter(({ ties, unsolved, tasks }) => (ties - unsolved) * 2 > tasks);
  const byHarness = decided.flatMap(({ session, last, limits }) => {
    const valid = asRecord(last.valid);
    const side = (v: JsonValue | undefined) =>
      items(v)
        .map((e) => String(count(e)))
        .join("/");
    return valid === null
      ? []
      : [`${session}: reference ${side(valid.old)}, new ${side(valid.fresh)} ${limits}`];
  });
  return emit([
    [
      validTies.length > 0,
      "TIES BETWEEN VALID ANSWERS",
      validTies
        .map(({ session, ties, unsolved, tasks }) => `${session}: ${share(ties - unsolved, tasks)} tasks`)
        .join("; "),
    ],
    [
      tied.length > 0,
      "TIED TASKS",
      tied
        .map(
          ({ session, ties, tasks, unsolved }) =>
            `${session}: ${share(ties, tasks)}, ${String(unsolved)} of them with no valid answer`,
        )
        .join("; "),
    ],
    [byHarness.length > 0, "VALID BY HARNESS", byHarness.join(" · ")],
  ]);
}

export function taskTriggers(log: Index): Trigger[] {
  const proposed = log.of("task.proposed").filter((d) => isString(d.session));
  const written = new Set(proposed.map((d) => text(d.version)));
  const admissions = log.of("task.gate").filter((d) => d.gate === 1 && written.has(text(d.version)));
  const passed = admissions.filter((d) => heldAtGate(d.outcome)).length;
  const [out, late] = [new Set<string>(), new Set<string>()];
  for (const { event } of eventsOf(log.events, ["task.state", COMPARISON_STARTED])) {
    if (event.kind === "task.state" && event.data.state === "released") {
      for (const version of releasedVersions(event.data)) out.add(version);
    } else if (event.kind === COMPARISON_STARTED) {
      for (const t of strings(event.data.tasks)) {
        if (out.has(t)) late.add(t);
      }
    }
  }
  const reasons = countBy(
    admissions.filter((d) => d.outcome === "refused"),
    (d) => text(d.reason) || "unrecorded",
  );
  const scored = new Map(
    log.compared.flatMap((c) => c.pairs().map((p) => [p.task, noneAnswered(p)] as const)),
  );
  const unanswered = [...scored.values()].filter(Boolean).length;
  const [{ outcomes }, by] = [poolOf(log.events), short(referenceOf(log.events) ?? "none")];
  const done = log.solves.filter((s) => s.side === TEST && s.outcome === "pass");
  const quick = done.filter(
    (s) =>
      s.seconds < s.wallSeconds * SMALL_DEADLINE_SHARE && s.turns !== null && s.turns <= SMALL_DEADLINE_TURNS,
  );
  const sequences = new Set(quick.map((s) => s.calls.join(">"))).size;
  const heldSet = new Set(log.held);
  const examOpened = new Map<string, number>();
  for (const { index, event } of eventsOf(log.events, EXAM_START)) {
    const s = text(event.data.session);
    if (!examOpened.has(s)) {
      examOpened.set(s, index);
    }
  }
  const reportedAt = eventsOf(log.events, REPORTED).map(({ index }) => index);
  const heard = [...Map.groupBy(proposed, (d) => text(d.session))].flatMap(([session, tasks]) => {
    const said = countBy(
      tasks.filter((d) => heldSet.has(text(d.version))),
      (d) => outcomes.get(text(d.version)) ?? "not compared",
    );
    const opened = examOpened.get(session) ?? -1;
    const before = reportedAt.filter((at) => at < (opened < 0 ? log.events.length - 1 : opened)).length;
    return Object.keys(said).length === 0
      ? []
      : [`${session}, opened after ${plural(before, "report")}: ${tally(said)}`];
  });
  return [
    ...emit([
      [
        passed * 2 < admissions.length,
        "SUPPLY THIN",
        `${share(passed, admissions.length)} decided tasks passed task admission`,
      ],
      [Object.keys(reasons).length > 0, "GATE REFUSED", tally(reasons)],
      [
        late.size > 0,
        "SCORED AFTER RELEASE",
        [
          `${share(late.size, out.size)} released tasks scored after their release:`,
          ...[...late].map(short),
        ].join(" "),
      ],
      [
        unanswered > 0,
        "NO VALID ANSWER",
        `${share(unanswered, scored.size)} scored tasks have no valid answer from any harness`,
      ],
    ]),
    ...tallyTriggers(log.compared),
    ...emit([
      [
        done.length > 0 && quick.length * 2 > done.length,
        "PASSES AT A SMALL WALL SHARE",
        `${share(quick.length, done.length)} test-side passes, in ${plural(sequences, "call sequence")}`,
      ],
      [heard.length > 0, "OUTCOMES BY SESSION", `held, by ${by}: ${heard.join("; ")}`],
    ]),
  ];
}

export function heavyPracticeByBuild(log: Index, minRepeats: number) {
  return log.builds.map((build) => {
    const practice = practiceOf(log, build).filter((s) => s.harness !== build.parent);
    const entries = Object.entries(countBy(practice, (s) => s.version)).toSorted(([, a], [, b]) => b - a);
    return { build, practice, peak: entries[0]?.[1] ?? 0, heavy: entries.filter(([, n]) => n >= minRepeats) };
  });
}
