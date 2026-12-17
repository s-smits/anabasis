import { Type } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import { append, CALL_KINDS, eventsOf, type LogEvent, read, TRACE_KINDS } from "../kernel/log.ts";
import { summarizeSolvePrograms } from "../kernel/call-programs.ts";
import { checkCouldNotRun, type Ending } from "../kernel/solve.ts";
import { limitsIn } from "../kernel/condition.ts";
import { codeObjective, type Contract } from "../kernel/contract.ts";
import {
  callList,
  callText,
  closingOf,
  failedCallPreviews,
  isHighToolErrorRate,
  traceOf,
} from "../kernel/trace.ts";
import { type FileManifest, readAnswerFiles } from "../kernel/answer-files.ts";
import { answerImages, extract, type Extracted, formatDeliveredFiles, headOf } from "../kernel/extract.ts";
import { billedParts } from "../kernel/meter.ts";
import {
  effectiveRulings,
  isExcludedRejection,
  passed,
  practiceRan,
  rejected,
  solvesIn,
  verdictsOf,
} from "../kernel/solves.ts";
import { objectiveOf, scoresOf } from "../kernel/verify.ts";
import { differenceOf, gapBasis, objectiveScoreDelta, testOf, TIE_TOLERANCE } from "../kernel/compare.ts";
import type { ObjectiveRule } from "../kernel/compare.ts";
import { poolOf } from "../kernel/reports.ts";
import { taskStates } from "../kernel/task.ts";
import { clockText, SECOND_MS } from "../meta/clock.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, isNumber, isString, type JsonValue } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { pooled } from "../meta/pool.ts";
import { mean } from "../meta/tally.ts";
import { asError, errorMessage } from "../meta/runtime-values.ts";
import { plural } from "../meta/text.ts";
import { ending as endSession, ENVIRONMENT_NOTES, environmentNotesOf, text, tool } from "../tools/answer.ts";
import { CODING_TOOLS, codingTools, prepareImage } from "../tools/coding.ts";
import type { CommandSandbox, NetworkReach } from "../tools/command.ts";
import { installedPrograms } from "../harness/programs.ts";
import { affords, BudgetExhausted, budgetLeft, inFlight as solvesInFlight } from "../campaign/opening.ts";
import {
  checkTool,
  exactPracticeSummaryFrom,
  type Freezing,
  harnessNow,
  type HarnessSnapshot,
  practiceRecords,
  snapshot,
} from "./store.ts";
import { measuredClause, replicateDivergence, sandboxNotice } from "./prompt.ts";
import type { Listed, ModePrompts } from "./prompt.ts";
import type { BuildRequest, PracticeTask } from "./session.ts";

export interface Bench extends Freezing {
  readonly request: BuildRequest;
  readonly staged?: string | undefined;
  readonly modePrompts: ModePrompts;
  tasks: readonly PracticeTask[];
  reference: HarnessSnapshot;
  readonly parent: string;
  spent: number;
  readonly faulty: Set<string>;
  readonly faults: string[];
  readonly halt: AbortController;
  readonly kill: AbortSignal;
  practising: Promise<void>;
  steer: (content: string) => Promise<void>;
  readonly within: <T>(action: () => Promise<T>) => Promise<T>;
  fatal: Error | null;
  note: string | null;
  environmentNotes?: readonly string[];
  readonly shown: Map<"broken" | "unread", Set<string>>;
}

type Unmeasured = (digest: string) => Promise<string | null>;

interface Against {
  readonly rule: ObjectiveRule;
  readonly author: number | null;
  readonly itemAuthors: Readonly<Record<string, number>> | null;
  readonly codeItems: readonly string[];
}

interface FoldedPractice {
  readonly records: ReturnType<typeof practiceRecords>["records"];
  readonly verdicts: ReturnType<typeof verdictsOf>;
  readonly solves: ReadonlyMap<string, ReturnType<typeof solvesIn>[number]>;
}

const BAND_EDGES = [TIE_TOLERANCE, 0.03, 0.06, 0.12, 0.25, 0.5, 0.9] as const;
const UNIT_RULE: ObjectiveRule = { direction: "higher", scale: "unit" };
const EMPTY_RECORD: { readonly solves: readonly string[]; readonly passed: number } = {
  solves: [],
  passed: 0,
};
const percent = (share: number): string => String(Math.round(share * 100));

function bandOf(rule: ObjectiveRule, author: number, measure: number): string {
  const gain = objectiveScoreDelta(rule, measure, author);
  const at = BAND_EDGES.findLastIndex((edge) => Math.abs(gain) >= edge);
  return at === -1 ? "level" : `${bandSize(at)} ${gain > 0 ? "better" : "worse"}`;
}

function bandSize(at: number): string {
  const [lower, upper] = [BAND_EDGES[at] ?? TIE_TOLERANCE, BAND_EDGES[at + 1]];
  return upper === undefined ? `${percent(lower)}% or more` : `${percent(lower)} to ${percent(upper)}%`;
}

function againstOf(events: readonly LogEvent[], contract: Contract): (version: string) => Against | null {
  const rule = codeObjective(contract.objective);
  if (rule === undefined) return () => null;
  const codeItems = (rule.items ?? []).map(({ id }) => id);
  const { bests, bestScores } = poolOf(events);
  return (version) => {
    const [author, itemAuthors] = [bests.get(version) ?? null, bestScores.get(version) ?? null];
    return author === null && !(codeItems.length > 0 && rule.scale === "unit")
      ? null
      : { rule, author, itemAuthors, codeItems };
  };
}

function endingText(ending: Ending): string {
  if (ending.outcome === "pass") return "pass";
  if (ending.outcome === "non-result") return `no result (${ending.kind})`;
  if (ending.outcome === "flagged") return "flagged (the solver judged the task malformed)";
  return `fail (${ending.kind === "broken-harness" ? `broken harness: ${ending.reason}` : ending.kind})`;
}

function itemBandsText(against: Against, scores: Readonly<Record<string, number>> | null): string {
  if (scores === null) return "";
  const source = against.itemAuthors === null ? "vs 1.0" : "vs author";
  const parts = against.codeItems.flatMap((id) => {
    const score = Object.hasOwn(scores, id) ? scores[id] : undefined;
    const ref =
      against.itemAuthors !== null && Object.hasOwn(against.itemAuthors, id)
        ? against.itemAuthors[id]
        : against.rule.scale === "unit"
          ? 1
          : undefined;
    return score === undefined || ref === undefined ? [] : [`${id} ${bandOf(UNIT_RULE, ref, score)}`];
  });
  return parts.length === 0 ? "" : ` Items (${source}): ${parts.join(", ")}.`;
}

function measuredText(
  verdicts: ReturnType<typeof verdictsOf>,
  solve: string,
  against: Against | null,
  name: () => string,
) {
  if (against === null) return "";
  const checker = verdicts.get(solve)?.checker;
  const measure = objectiveOf(checker);
  const overall =
    against.author === null || measure === null
      ? ""
      : ` Measured ${name()} against the author's answer on record: ${bandOf(against.rule, against.author, measure)}.`;
  return `${overall}${itemBandsText(against, scoresOf(checker))}`;
}

export function hasPractice(
  bench: Pick<Bench, "tasks" | "reference">,
  events: readonly LogEvent[],
  harness: string,
): boolean {
  const { records } = practiceRecords(events, {
    digest: harness,
    referenceDigest: bench.reference.harness.digest,
  });
  return bench.tasks.some(({ version }) => (records.get(version)?.get(harness)?.solves.length ?? 0) > 0);
}

function usedText(solves: ReadonlyMap<string, ReturnType<typeof solvesIn>[number]>, solve: string): string {
  const { start, end } = solves.get(solve) ?? {};
  const limits = limitsIn(start?.limits);
  if (!isNumber(end?.seconds) || !isNumber(end.turns) || limits === null) return "";
  const given = limits.modelTurns === undefined ? "" : ` of ${String(limits.modelTurns)}`;
  const tokens = asRecord(end.tokens);
  const count = (value: JsonValue | undefined) => (isNumber(value) ? value : 0);
  const readTokens = count(tokens?.input) + count(tokens?.cacheRead) + count(tokens?.cacheWrite);
  const counted =
    tokens === null
      ? ""
      : `, and read ${String(readTokens)} tokens and wrote ${String(count(tokens.output))}`;
  return ` It took ${clockText(end.seconds)} of ${clockText(limits.wallSeconds)} and ${plural(end.turns, "model turn")}${given}${counted}.`;
}

function callsText(events: readonly LogEvent[], solve: string, programs: readonly string[]): string {
  const { calls } = traceOf(events, "solve", solve);
  if (calls.length === 0) return "";
  const failed = calls.flatMap(({ tool: name, isError }, at) =>
    isError ? [`#${String(at + 1)} ${name}`] : [],
  );
  const used = summarizeSolvePrograms(calls, programs).flatMap(
    ({ name, substantiveCalls, helpCalls, failedCalls, ambiguousFailedCalls }) => {
      if (substantiveCalls === 0 && helpCalls === 0) return [];
      const count = substantiveCalls > 0 ? String(substantiveCalls) : `${String(helpCalls)} help-only`;
      const notes = [
        ...(failedCalls > 0 ? [`${String(failedCalls)} failed`] : []),
        ...(ambiguousFailedCalls > 0 ? [`${String(ambiguousFailedCalls)} multi-cmd failed`] : []),
      ];
      return [`${name} ${count}${notes.length === 0 ? "" : ` (${notes.join(", ")})`}`];
    },
  );
  const shown =
    programs.length === 0
      ? ""
      : ` Harness programs run: ${used.length === 0 ? `none of ${String(programs.length)}` : used.join(", ")}.`;
  const errRate = isHighToolErrorRate(failed.length, calls.length)
    ? ` (${String(Math.round((100 * failed.length) / calls.length))}% error rate)`
    : "";
  return ` It made ${plural(calls.length, "tool call")}; failed: ${failed.join(", ") || "none"}${errRate}.${shown}`;
}

async function practise(bench: Bench, task: PracticeTask, kept: HarnessSnapshot, kill: AbortSignal) {
  const { request } = bench;
  const { solve, ending } = await request.practise(task, kept.dir, kept.harness.digest, kill);
  const lines: string[] = [];
  if (checkCouldNotRun(ending)) {
    bench.faulty.add(task.version);
    lines.push("The task's own check could not run on this answer: the task leaves this session's practice.");
  }
  if (rejected(ending) && request.auditor !== undefined) {
    const finding = await request.auditor(solve, task, kill).catch((error: unknown) => {
      bench.faults.push(`${solve}: ${errorMessage(error)}`);
      return null;
    });
    if (finding?.ruling === "check-defect") {
      if (taskStates(read(request.log, TRACE_KINDS)).get(task.version) === "released") {
        append(request.log, "task.state", {
          version: task.version,
          state: "disputed",
          session: request.id,
          solve,
        });
      }
      lines.push("The task leaves practice.");
    }
  }
  return { task, solve, ending, lines };
}

export function practiceLeft({ request, spent }: Bench, events: readonly LogEvent[]): number {
  const left = request.campaign === undefined ? null : budgetLeft(events);
  if (left !== null) return Math.max(0, Math.floor(left.dollars / left.reserve));
  const counted = request.limits.practiceSolves - spent;
  if (request.cap === undefined) return counted;
  const sessionSpent = billedParts(events, request.id).session;
  return Math.max(
    0,
    Math.min(counted, Math.floor((request.cap.dollars - sessionSpent) / request.cap.reserve)),
  );
}

const measuresOf = (
  verdicts: ReturnType<typeof verdictsOf>,
  solves: readonly string[],
  against: Against | null,
) =>
  against?.author === undefined || against.author === null
    ? []
    : solves
        .flatMap((id) => objectiveOf(verdicts.get(id)?.checker) ?? [])
        .map((m) => bandOf(against.rule, against.author ?? 0, m));

export function listedPractice(
  events: readonly LogEvent[],
  tasks: readonly PracticeTask[],
  { parent, reference }: { readonly parent: string; readonly reference: string },
  contract: Contract,
): Listed[] {
  const states = taskStates(events);
  const verdicts = verdictsOf(events);
  const { records } = practiceRecords(events, { digest: parent, referenceDigest: reference });
  const againstFor = againstOf(events, contract);
  return tasks.map(({ version, task }) => {
    const kept = records.get(version)?.get(parent) ?? EMPTY_RECORD;
    const against = againstFor(version);
    const measures = measuresOf(verdicts, kept.solves, against);
    const ref = reference !== parent ? (records.get(version)?.get(reference) ?? EMPTY_RECORD) : EMPTY_RECORD;
    return {
      taskId: task.taskId,
      family: task.family,
      left: states.get(version) === "disputed",
      solves: [...kept.solves],
      passed: kept.passed,
      ...keyIfDefined("measures", measures.length > 0 ? measures : undefined),
      ...keyIfDefined(
        "reference",
        ref.solves.length > 0
          ? {
              digest: reference,
              solves: [...ref.solves],
              passed: ref.passed,
              measures: measuresOf(verdicts, ref.solves, against),
            }
          : undefined,
      ),
    };
  });
}

const dirOf = (gain: number) => (Math.abs(gain) < TIE_TOLERANCE ? "tied" : gain > 0 ? "ahead" : "behind");

function itemDeltaText(
  verdicts: ReturnType<typeof verdictsOf>,
  pair: { readonly old: readonly string[]; readonly fresh: readonly string[]; readonly repeated: boolean },
  codeItems: readonly string[],
): string {
  const valsFor = (solves: readonly string[], item: string) =>
    solves.flatMap((id) => {
      const scores = scoresOf(verdicts.get(id)?.checker);
      return scores !== null && Object.hasOwn(scores, item) && scores[item] !== undefined
        ? [scores[item]]
        : [];
    });
  let weak = false;
  const parts = codeItems.flatMap((item) => {
    const [oldVals, freshVals] = [valsFor(pair.old, item), valsFor(pair.fresh, item)];
    const [oldVal, freshVal] = [mean(oldVals), mean(freshVals)];
    if (oldVal === null || freshVal === null) return [];
    if (oldVals.length < 2 || freshVals.length < 2) weak = true;
    return [`${item} ${dirOf(objectiveScoreDelta(UNIT_RULE, freshVal, oldVal))}`];
  });
  if (parts.length === 0) return "";
  const note = pair.repeated && weak ? " (under 2 valid observations per arm; weak evidence)" : "";
  return ` Items vs reference${note}: ${parts.join(", ")}.`;
}

function pairedSummary(
  bench: Pick<Bench, "request" | "tasks" | "reference" | "faulty">,
  events: readonly LogEvent[],
  folded: FoldedPractice,
  opts: {
    readonly candidate: string | null;
    readonly under: "harness" | "reference";
  },
) {
  const { candidate, under } = opts;
  const refDigest = bench.reference.harness.digest;
  if (candidate === null || candidate === refDigest) {
    return { lineFor: (_version: string) => "", summary: "" };
  }
  const states = taskStates(events);
  const rule = codeObjective(bench.request.contract.objective);
  const codeItems = (rule?.items ?? []).map(({ id }) => id);
  const passOf = (id: string) => folded.solves.get(id)?.ending?.outcome === "pass";
  const measureOf = (id: string) => objectiveOf(folded.verdicts.get(id)?.checker);
  const pairDiff = (task: string, old: readonly string[], fresh: readonly string[]) =>
    differenceOf({
      task,
      old: old.map(passOf),
      fresh: fresh.map(passOf),
      ...(rule === undefined
        ? {}
        : { objective: { ...rule, old: old.map(measureOf), fresh: fresh.map(measureOf) } }),
    });
  const diffs = new Map<
    string,
    { readonly diff: number; readonly repeated: boolean; readonly items: string }
  >();
  const aaDiffs: number[] = [];
  for (const { version } of bench.tasks) {
    if (states.get(version) === "disputed" || bench.faulty.has(version)) continue;
    const byHarness = folded.records.get(version);
    const [oldSolves, freshSolves] = [
      byHarness?.get(refDigest)?.solves ?? [],
      byHarness?.get(candidate)?.solves ?? [],
    ];
    if (oldSolves.length === 0 || freshSolves.length === 0) continue;
    const repeated = oldSolves.length >= 2 && freshSolves.length >= 2;
    diffs.set(version, {
      diff: pairDiff(version, oldSolves, freshSolves),
      repeated,
      items: itemDeltaText(folded.verdicts, { old: oldSolves, fresh: freshSolves, repeated }, codeItems),
    });
    if (oldSolves.length >= 2) {
      aaDiffs.push(
        pairDiff(
          version,
          oldSolves.filter((_, i) => i % 2 === 0),
          oldSolves.filter((_, i) => i % 2 === 1),
        ),
      );
    }
  }
  const repeatedDiffs = [...diffs.values()].filter(({ repeated }) => repeated).map(({ diff }) => diff);
  const singleDiffs = [...diffs.values()].filter(({ repeated }) => !repeated).map(({ diff }) => diff);
  const prefix = under === "reference" ? "Harness/ as last practised vs reference" : "Paired vs reference";
  const formatTally = (values: readonly number[]) => {
    const { wins, losses, ties } = testOf(values);
    return `${String(wins)} won, ${String(losses)} lost, ${String(ties)} tied`;
  };
  const aa =
    aaDiffs.length === 0
      ? ""
      : `; reference against itself on ${plural(aaDiffs.length, "repeated task")}: ${formatTally(aaDiffs)}`;
  const provisional =
    singleDiffs.length === 0
      ? ""
      : `; provisional across ${plural(singleDiffs.length, "task")} (unreplicated on at least one arm): ${formatTally(singleDiffs)}`;
  const head =
    repeatedDiffs.length === 0
      ? `${prefix}: no repeated pairs yet`
      : `${prefix} across ${plural(repeatedDiffs.length, "repeated task")}: ${formatTally(repeatedDiffs)}`;
  return {
    lineFor: (version: string) => {
      const entry = diffs.get(version);
      return entry === undefined
        ? ""
        : `${prefix}: ${dirOf(entry.diff)}${entry.repeated ? "" : " (under 2 solves per arm; weak evidence)"}.${entry.items}`;
    },
    summary: diffs.size === 0 ? "" : `${head}${provisional}${aa}.`,
  };
}

function recordText(
  folded: FoldedPractice,
  version: string,
  roles: readonly (readonly [string | null, string])[],
  ctx: { readonly against: Against | null; readonly name: () => string },
) {
  const named = new Map<string, string[]>();
  for (const [digest, role] of roles) {
    if (digest !== null) named.set(digest, [...(named.get(digest) ?? []), role]);
  }
  return [...named]
    .map(
      ([digest, roleNames]) => [roleNames, folded.records.get(version)?.get(digest) ?? EMPTY_RECORD] as const,
    )
    .filter(([, kept]) => kept.solves.length > 0)
    .map(([[role, ...also], kept], index) => {
      const which = `${role ?? ""}${also.length > 0 ? `, which is also ${also.join(" and ")}` : ""}`;
      const measured = measuredClause(ctx.name, measuresOf(folded.verdicts, kept.solves, ctx.against));
      return `${index === 0 ? "Record under" : "Under"} ${which}: ${index === 0 ? "passed " : ""}${String(kept.passed)} of ${String(kept.solves.length)}${measured}.`;
    })
    .join(" ");
}

function choosePracticeTasks(bench: Bench, requested: readonly string[]) {
  const offered = new Map(bench.tasks.map((task) => [task.task.taskId, task]));
  const unknown = requested.find((id) => !offered.has(id));
  if (unknown !== undefined) {
    throw new Error(
      `${unknown} is not one of this session's practice tasks: ${[...offered.keys()].join(", ")}`,
    );
  }
  const chosen = requested.flatMap((id) => offered.get(id) ?? []);
  const asked = read(bench.request.log, CALL_KINDS);
  const states = taskStates(asked);
  const closed = chosen.find(
    ({ version }) => states.get(version) !== "released" || bench.faulty.has(version),
  );
  if (closed !== undefined) throw new Error(`${closed.task.taskId} is no longer a practice task`);
  const left = practiceLeft(bench, asked);
  if (chosen.length > left) {
    throw new Error(
      `only ${plural(left, "practice solve")} left, and this asks for ${String(chosen.length)}`,
    );
  }
  return chosen;
}

export const PRACTICE_WAIT_SECONDS = 290;
export const PRACTICE_FAULT =
  "A practice solve could not be run, which is the host's fault and not the harness's. The session ends here.";

function formatPracticeResults(
  bench: Bench,
  runCtx: {
    readonly ran: HarnessSnapshot;
    readonly under: "harness" | "reference";
    readonly candidateDigest: string | null;
  },
  flat: readonly Awaited<ReturnType<typeof practise>>[],
): string {
  const { ran, under, candidateDigest } = runCtx;
  const { request } = bench;
  const events = read(
    request.log,
    (kind) => kind.endsWith(".turn") || (kind.endsWith(".call") && kind !== "solve.call"),
  );
  const refDigest = bench.reference.harness.digest;
  const roles = [
    [under === "reference" ? null : ran.harness.digest, "this harness"],
    [refDigest, "the reference harness"],
    [under === "reference" ? candidateDigest : null, "harness/ as last practised"],
    [bench.parent, "the harness you started from"],
  ] as const;
  const names = [`the objective (${request.contract.objective?.quantity ?? ""})`];
  const name = () => names.shift() ?? "the objective";
  const againstFor = againstOf(events, request.contract);
  const stands = effectiveRulings(events);
  const solves = new Map(solvesIn(events).map((s) => [s.id, s]));
  const focused = practiceRecords(events, {
    digest: candidateDigest ?? ran.harness.digest,
    referenceDigest: refDigest,
  });
  const folded = { records: focused.records, verdicts: verdictsOf(events), solves };
  const last = new Map(flat.map(({ task }, at) => [task.version, at]));
  const programs = installedPrograms(ran.harness.toolTree);
  const { lineFor, summary } = pairedSummary(bench, events, folded, {
    candidate: candidateDigest,
    under,
  });
  const said = flat.map(({ task, solve, ending, lines }, at) => {
    const shown = isExcludedRejection(events, { id: solve, ending }, stands)
      ? "rejection set aside"
      : endingText(ending);
    const against = againstFor(task.version);
    const files = folded.verdicts.get(solve)?.files ?? [];
    const delivered = files.length === 0 ? "" : ` Delivered: ${formatDeliveredFiles(request.log, files)}.`;
    const header = `${task.task.taskId}${under === "reference" ? " under the reference harness" : ""}: ${shown}. Solve ${solve}.${usedText(solves, solve)}${callsText(events, solve, programs)}${delivered}${measuredText(folded.verdicts, solve, against, name)}`;
    const record =
      last.get(task.version) === at
        ? [
            recordText(folded, task.version, roles, { against, name }),
            lineFor(task.version),
            replicateDivergence(
              (folded.records.get(task.version)?.get(ran.harness.digest)?.solves ?? []).flatMap((id) => {
                const done = folded.solves.get(id);
                const pass = done === undefined ? null : passed(done);
                return pass === null ? [] : [{ passed: pass, files: folded.verdicts.get(id)?.files ?? [] }];
              }),
            ),
          ]
            .filter((part) => part !== "")
            .join(" ")
        : "";
    return [header, ...(record === "" ? [] : [record]), ...lines].join("\n");
  });
  const budgetEvents =
    request.cap === undefined && request.campaign === undefined ? events : read(request.log, CALL_KINDS);
  const after = practiceLeft(bench, budgetEvents);
  const shared = request.campaign !== undefined && budgetLeft(budgetEvents) !== null;
  const exactTag =
    candidateDigest === null
      ? ""
      : `${under === "reference" ? "Last practised harness" : "Harness"} ${candidateDigest.slice(0, 8)}: ${exactPracticeSummaryFrom(events, { digest: candidateDigest, referenceDigest: refDigest, faulty: bench.faulty, practice: focused })}.\n`;
  return `${said.join("\n\n")}${summary === "" ? "" : `\n\n${summary}`}\n\n${exactTag}${
    after > 0
      ? shared
        ? `Up to ${plural(after, "practice solve")} left at current shared campaign budget.`
        : `${plural(after, "practice solve")} left.`
      : "No practice solve is left: what you change from here on is measured without a solve having run it."
  }`;
}

export function practiceTool(bench: Bench): AgentTool {
  const { request } = bench;
  let inFlight = 0;
  return tool({
    name: "practice",
    description: `Run practice tasks with harness/ (or \`under: "reference"\`) under measured solver and limits: ending, time/turns/tokens, tool/program counts, delivered files, solve id for read_trace, records, objective band vs author (level within ${percent(TIE_TOLERANCE)}%, or ${BAND_EDGES.map((_, at) => bandSize(at)).join(", ")} ${gapBasis(bench.request.contract.objective)}), and paired won/lost/tied against reference on tasks with at least 2 solves per arm (pairs with under 2 solves per arm are labeled weak evidence). Broken harnesses spend nothing.`,
    parameters: Type.Object({
      tasks: Type.Array(Type.String(), { minItems: 1, description: "Practice task ids." }),
      under: Type.Optional(
        Type.Union([Type.Literal("harness"), Type.Literal("reference")], {
          description: "harness/ (default) or reference.",
        }),
      ),
    }),
    execute: async (args) => {
      choosePracticeTasks(bench, args.tasks);
      const under = args.under ?? "harness";
      const queued = inFlight > 0;
      inFlight += 1;
      const prior = bench.practising;
      const freezing = under === "reference" ? null : snapshot(bench, false, bench.kill);
      let steerOnFinish = false;
      const run = prior
        .then(async () => {
          const frozen = freezing === null ? null : await freezing;
          if (bench.fatal !== null) throw new Error(PRACTICE_FAULT);
          if (bench.note !== null || bench.kill.aborted) throw new Error("The session has ended.");
          const chosen = choosePracticeTasks(bench, args.tasks);
          const ran = frozen ?? bench.reference;
          if (frozen !== null) bench.opened = frozen;
          const candidateDigest =
            under === "reference" ? (bench.opened?.harness.digest ?? null) : ran.harness.digest;
          const failed = new AbortController();
          const kill = AbortSignal.any([bench.kill, failed.signal]);
          bench.spent += chosen.length;
          let [unstarted, budgetStopped, active] = [0, 0, 0];
          const skip = (budget: boolean) => {
            unstarted += 1;
            if (budget) budgetStopped += 1;
            return [];
          };
          const budgetOut = () =>
            request.campaign !== undefined
              ? solvesInFlight(request.log) === 0 && !affords(request.log, 1)
              : request.cap !== undefined &&
                billedParts(read(request.log, CALL_KINDS), request.id).session +
                  request.cap.reserve * (active + 1) >
                  request.cap.dollars;
          const solved = await pooled(chosen, request.limits.concurrency, async (task) => {
            if (bench.fatal !== null) return [];
            if (kill.aborted || budgetStopped > 0 || budgetOut()) return skip(!kill.aborted);
            active += 1;
            try {
              return [await practise(bench, task, ran, kill)];
            } catch (error) {
              if (error instanceof BudgetExhausted || error === kill.reason) {
                return skip(error instanceof BudgetExhausted);
              }
              bench.fatal ??= asError(error);
              failed.abort();
              return [];
            } finally {
              active -= 1;
            }
          });
          if (bench.fatal !== null) throw new Error(PRACTICE_FAULT);
          const results = solved.flat();
          if (unstarted > 0) bench.spent -= unstarted;
          if (budgetStopped > 0) {
            bench.halt.abort();
            if (results.length === 0)
              throw new Error("No practice solve could start: campaign budget exhausted.");
            return `${formatPracticeResults(bench, { ran, under, candidateDigest }, results)}\n\nCampaign budget exhausted before ${plural(unstarted, "remaining practice solve")} could start.`;
          }
          if (unstarted > 0) throw new Error("The session has ended.");
          return formatPracticeResults(bench, { ran, under, candidateDigest }, results);
        })
        .finally(() => {
          inFlight -= 1;
        });
      const tail = run.then(
        (late) => (steerOnFinish ? bench.steer(`Practice begun earlier has finished:\n${late}`) : undefined),
        (error: unknown) =>
          steerOnFinish ? bench.steer(`Practice begun earlier failed: ${errorMessage(error)}`) : undefined,
      );
      bench.practising = tail.catch(() => undefined).then(() => undefined);
      if (freezing !== null) await freezing;
      const keepWorking =
        "Continue independent work now, or end your turn with plain text (without bash sleep) to wait until its results arrive.";
      if (queued) {
        steerOnFinish = true;
        return text(`Practice queued behind an in-flight batch. ${keepWorking}`);
      }
      const seconds = request.practiceWaitSeconds ?? PRACTICE_WAIT_SECONDS;
      const cutoff = Promise.withResolvers<null>();
      const timer = setTimeout(() => cutoff.resolve(null), seconds * SECOND_MS);
      const done = await Promise.race([run, cutoff.promise]).finally(() => clearTimeout(timer));
      if (done !== null) return text(done);
      steerOnFinish = true;
      return text(`Practice is still running after ${String(seconds)} s. ${keepWorking}`);
    },
  });
}

const PAGE_BYTES = 16 * 1024;

function pageOf(extracted: Extracted, from: number): string {
  const bytes = Buffer.from(extracted.text);
  const start = Math.min(Math.floor(from), bytes.length);
  const end = Math.min(start + PAGE_BYTES, bytes.length);
  const more = end < bytes.length ? `; the next page is from ${String(end)}` : "";
  return [
    ...headOf(extracted),
    `bytes ${String(start)} to ${String(end)} of ${String(bytes.length)}${more}`,
    bytes.subarray(start, end).toString("utf8"),
  ].join("\n");
}

async function readDeliveredFile(
  bench: Bench,
  files: readonly FileManifest[],
  ask: { readonly solve: string; readonly path: string; readonly from: number },
) {
  const { solve, path, from } = ask;
  const exact = files.find((each) => each.path === path);
  const kept = exact ?? files.find((each) => path.startsWith(`${each.path}#`));
  if (kept === undefined) {
    const detail =
      files.length === 0
        ? "submitted answer is shown in read_trace without file"
        : `delivered: ${files.map((f) => f.path).join(", ")}`;
    throw new Error(`${solve} delivered no ${files.length === 0 ? "files" : `file ${path}`} (${detail})`);
  }
  const [delivered = { path: kept.path, base64: "" }] = readAnswerFiles(bench.request.log, [kept]);
  const visuals = answerImages(delivered);
  const hit = from === 0 ? visuals.find((each) => each.path === path) : undefined;
  const image = hit === undefined ? null : await prepareImage(hit.bytes, hit.path, bench.request.model);
  if (image !== null) {
    return { output: [{ type: "text" as const, text: path }, image] };
  }
  if (exact === undefined) throw new Error(`${solve} has no viewable image ${path}`);
  const refs = visuals.flatMap((each) => (each.path === delivered.path ? [] : [each.path]));
  return text(
    `${pageOf(extract(delivered), from)}${refs.length === 0 ? "" : `\nembedded images: ${refs.join(", ")}`}`,
  );
}

export function traceTool(bench: Bench): AgentTool {
  return tool({
    name: "read_trace",
    description:
      "Inspect a practice solve: overview, one call (`call`), or a delivered file (`file`, paged from `from` bytes, with extracted text/tables and images).",
    parameters: Type.Object({
      solve: Type.String({ description: "Solve id." }),
      call: Type.Optional(Type.Number({ minimum: 1, description: "Call number." })),
      file: Type.Optional(Type.String({ description: "Delivered file path." })),
      from: Type.Optional(Type.Number({ minimum: 0, description: "Start byte offset." })),
    }),
    execute: async (args) => {
      const versions = new Set(bench.tasks.map(({ version }) => version));
      const events = read(
        bench.request.log,
        (kind) => (kind.endsWith(".turn") || kind.endsWith(".call")) && !kind.startsWith("solve."),
      );
      const ran = practiceRan(events).find(({ id }) => id === args.solve);
      const released =
        ran !== undefined &&
        (versions.has(ran.under.task) ||
          eventsOf(events, "task.state").some(
            ({ event: { data } }) => data.state === "released" && data.version === ran.under.task,
          ));
      if (ran === undefined || !released) {
        throw new Error(`${args.solve} is not a solve of one of this session's practice tasks`);
      }
      const { turns, calls } = traceOf(events, "solve", args.solve);
      if (args.call !== undefined) return text(callText(calls, args.call));
      const { answer, files = [] } = verdictsOf(events).get(args.solve) ?? {};
      if (args.file !== undefined) {
        return await readDeliveredFile(bench, files, {
          solve: args.solve,
          path: args.file,
          from: args.from ?? 0,
        });
      }
      const outcome = isExcludedRejection(events, ran)
        ? "rejection set aside"
        : isString(ran.ending?.outcome)
          ? `${ran.ending.outcome}${isString(ran.ending.kind) ? ` (${ran.ending.kind})` : ""}`
          : "not recorded";
      return text(
        [
          `ending: ${outcome}`,
          answer === undefined
            ? "no answer was submitted"
            : `submitted answer: ${capturedJsonStringify(answer)}`,
          `delivered files: ${files.length === 0 ? "none" : formatDeliveredFiles(bench.request.log, files)}`,
          `closing text: ${closingOf(turns) ?? "(none recorded)"}`,
          ...failedCallPreviews(calls),
          callList(calls),
        ].join("\n"),
      );
    },
  });
}

function rememberShown(shown: Bench["shown"], key: "broken" | "unread", value: string): boolean {
  const seen = shown.get(key) ?? new Set<string>();
  const fresh = !seen.has(value);
  shown.set(key, seen.add(value));
  return fresh;
}

async function finishNotice(bench: Bench, unmeasured?: Unmeasured): Promise<string | null> {
  const { shown } = bench;
  const again = "or call finish again to end the session as it is";
  const now = await harnessNow(bench);
  if (!isString(now)) {
    const why = errorMessage(now);
    if (!rememberShown(shown, "broken", why)) return null;
    const { unpractised, practised } = bench.modePrompts.broken;
    return `${why}. Left so, ${bench.opened === null ? unpractised : practised}. Mend it and call finish again, ${again}.`;
  }
  const unreadKey = `${now}@${bench.reference.harness.digest}`;
  const unread = shown.get("unread")?.has(unreadKey) === true ? null : ((await unmeasured?.(now)) ?? null);
  if (unread !== null) rememberShown(shown, "unread", unreadKey);
  return unread === null ? null : `${unread} Call finish again to end the conversation as it is.`;
}

export const COMPACTED_OPENING_CUE = "Context compacted. Opening record and limits for this ask:";

export function endingWith(each: AgentTool, line: (id: string) => string | Promise<string>): AgentTool {
  return {
    ...each,
    execute: async (args, api, context) => {
      try {
        const result = await each.execute(args, api, context);
        if (result.kind !== undefined || result.control?.terminate === true) return result;
        const note = await line(api.callId);
        if (note === "") return result;
        const output = result.output ?? [{ type: "text" as const, text: api.retainedOutput().text }];
        return { ...result, output: [...output, { type: "text", text: note }] };
      } catch (error) {
        const note = await line(api.callId);
        throw new Error(note === "" ? errorMessage(error) : `${errorMessage(error)}\n\n${note}`, {
          cause: error,
        });
      }
    },
  };
}

export function finishTool(bench: Bench, unmeasured?: Unmeasured): AgentTool {
  return tool({
    name: "finish",
    description: bench.modePrompts.finish,
    parameters: Type.Object({
      note: Type.String({ minLength: 1, maxLength: 700 }),
      environment_notes: ENVIRONMENT_NOTES,
    }),
    execute: async (args) => {
      const stands = await finishNotice(bench, unmeasured);
      if (stands !== null) throw new Error(`Not finished. ${stands}`);
      bench.note = args.note.trim();
      const notes = environmentNotesOf(args.environment_notes);
      if (notes !== undefined) bench.environmentNotes = notes;
      return endSession(text("Finished."));
    },
  });
}

export function sandboxedTools(bench: Bench, sandbox: CommandSandbox, network: NetworkReach): AgentTool[] {
  return [
    ...codingTools(sandbox, CODING_TOOLS).map((each) =>
      each.name === "bash" ? { ...each, description: `${each.description}${sandboxNotice(network)}` } : each,
    ),
    checkTool(bench, sandbox),
  ];
}
