import { Type } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import { append, CALL_KINDS, eventsOf, type LogEvent, read, TRACE_KINDS } from "../kernel/log.ts";
import { summarizeSolvePrograms } from "../kernel/call-programs.ts";
import { limitsIn } from "../kernel/condition.ts";
import { checkCouldNotRun, type Ending } from "../kernel/solve.ts";
import { codeObjective, type Contract, hasJudge } from "../kernel/contract.ts";
import {
  type Call,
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
  practiceRan,
  rejected,
  type Solve,
  verdictsOf,
} from "../kernel/solves.ts";
import { objectiveOf, scoresOf } from "../kernel/verify.ts";
import {
  differenceOf,
  gapBasis,
  objectiveScoreDelta,
  testOf,
  TIE_TOLERANCE,
  unsolved,
  validTied,
} from "../kernel/compare.ts";
import type { ObjectiveRule, Paired } from "../kernel/compare.ts";
import { poolOf } from "../kernel/reports.ts";
import { releasedVersions, taskStates } from "../kernel/task.ts";
import { clockText, SECOND_MS } from "../meta/clock.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, asString, isNumber, isString, type JsonValue } from "../meta/json-shape.ts";
import { short } from "../campaign/move.ts";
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
  exactPracticeSummary,
  type Freezing,
  harnessNow,
  type HarnessSnapshot,
  lastPractice,
  practiceRecords,
  practisedSnapshot,
  snapshot,
  solveCalls,
} from "./store.ts";
import {
  measuredClause,
  passingComparison,
  replicateDivergence,
  sandboxNotice,
  workingLine,
} from "./prompt.ts";
import type { ModePrompts } from "./prompt.ts";
import type { BuildRequest, PracticeTask } from "./session.ts";

export interface Bench extends Freezing {
  readonly request: BuildRequest;
  readonly staged: string;
  readonly sharedDir: string;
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
  readonly practice: ReturnType<typeof practiceRecords>;
  readonly verdicts: ReturnType<typeof verdictsOf>;
  readonly solves: ReadonlyMap<string, Solve>;
}

const BAND_EDGES = [TIE_TOLERANCE, 0.03, 0.06, 0.12, 0.25, 0.5, 0.9] as const;
const UNIT_RULE: ObjectiveRule = { direction: "higher", scale: "unit" };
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

export function againstOf(
  events: readonly LogEvent[],
  contract: Pick<Contract, "objective">,
): (version: string) => Against | null {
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

export function measuredText(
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

export function usedText(solve: Solve | undefined): string {
  const { start, end } = solve ?? {};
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

function callsText(calls: readonly Call[], programs: readonly string[]): string {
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

export function practiceLeft(
  { request, spent }: Bench,
  events: readonly LogEvent[],
  left = request.campaign === undefined ? null : budgetLeft(events),
): number {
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

export async function practiceFeedback(bench: Bench, events: readonly LogEvent[], ran?: string) {
  const working = ran ?? (bench.home === "" ? null : await harnessNow(bench));
  const reference = bench.reference.harness.digest;
  const practice = practiceRecords(events, asString(working), reference);
  const coverage = isString(working)
    ? exactPracticeSummary(events, working, reference, bench.faulty, practice)
    : "";
  const line = ran === undefined ? workingLine(working, coverage) : `Harness ${short(ran)}: ${coverage}.`;
  return { practice, line };
}

export function listedPractice(
  events: readonly LogEvent[],
  tasks: readonly PracticeTask[],
  practice: ReturnType<typeof practiceRecords>,
  contract: Contract,
): string[] {
  const states = taskStates(events);
  const verdicts = verdictsOf(events);
  const againstFor = againstOf(events, contract);
  const names = [contract.objective?.quantity ?? ""];
  const name = () => names.shift() ?? "the objective";
  return tasks.map(({ version, task }) => {
    const line =
      states.get(version) === "disputed"
        ? "Removed from practice after a check defect. Its traces remain readable via read_trace."
        : recordText(practice, version, verdicts, { against: againstFor(version), name }, "opening");
    return `- ${task.taskId} (family ${task.family}): ${line}`;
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

function practiceScope({ objective }: Contract): string {
  if (!hasJudge(objective)) return "";
  return codeObjective(objective) === undefined
    ? "Validity only. Quality unassessed. "
    : "Validity and code only. Qualitative work unassessed. ";
}

function practiceOutcome({ objective }: Contract, pair: Paired, diff: number): string {
  if (!hasJudge(objective)) return dirOf(diff);
  if (unsolved(pair)) return "Neither valid, quality unassessed";
  if (!validTied(pair)) return `Validity ${dirOf(diff)}, quality unassessed`;
  if (codeObjective(objective) !== undefined) return `Code ${dirOf(diff)}, qualitative work unassessed`;
  return pair.old.every(Boolean) && pair.fresh.every(Boolean)
    ? "Both valid, quality unassessed"
    : "Equal validity rates, quality unassessed";
}

function pairedSummary(
  bench: Pick<Bench, "request" | "tasks" | "reference" | "faulty">,
  events: readonly LogEvent[],
  folded: FoldedPractice,
  under: "harness" | "reference",
) {
  const refDigest = bench.reference.harness.digest;
  const { practice } = folded;
  const digests = new Set<string>();
  const states = taskStates(events);
  const rule = codeObjective(bench.request.contract.objective);
  const codeItems = (rule?.items ?? []).map(({ id }) => id);
  const passOf = (id: string) => folded.solves.get(id)?.ending?.outcome === "pass";
  const measureOf = (id: string) => objectiveOf(folded.verdicts.get(id)?.checker);
  const pairOf = (task: string, old: readonly string[], fresh: readonly string[]) => ({
    task,
    old: old.map(passOf),
    fresh: fresh.map(passOf),
    ...(rule === undefined
      ? {}
      : { objective: { ...rule, old: old.map(measureOf), fresh: fresh.map(measureOf) } }),
  });
  const pairs = new Map<string, { old: string[]; fresh: string[]; result: string; repeated: boolean }>();
  const repeatedDiffs: number[] = [];
  const singleDiffs: number[] = [];
  const aaDiffs: number[] = [];
  for (const { version } of bench.tasks) {
    if (states.get(version) === "disputed" || bench.faulty.has(version)) continue;
    const candidate = practice.candidateFor(version, under === "reference");
    const old = practice.records.get(version)?.get(refDigest)?.solves ?? [];
    if (candidate === null || old.length === 0) continue;
    digests.add(candidate.digest);
    const fresh = candidate.solves;
    const repeated = old.length >= 2 && fresh.length >= 2;
    const pair = pairOf(version, old, fresh);
    const diff = differenceOf(pair);
    const result = practiceOutcome(bench.request.contract, pair, diff);
    (repeated ? repeatedDiffs : singleDiffs).push(diff);
    pairs.set(version, { old, fresh, result, repeated });
    if (old.length >= 2) {
      aaDiffs.push(
        differenceOf(
          pairOf(
            version,
            old.filter((_, i) => i % 2 === 0),
            old.filter((_, i) => i % 2 === 1),
          ),
        ),
      );
    }
  }
  const passing = (ids: readonly string[]) =>
    ids.filter(passOf).map((id) => folded.solves.get(id)?.end ?? {});
  const prefix = "Paired vs reference";
  const scope = practiceScope(bench.request.contract);
  const tally = (label: string, values: readonly number[]) => {
    const { wins, losses, ties } = testOf(values);
    return `${label}: ${String(wins)} won, ${String(losses)} lost, ${String(ties)} ${scope && rule === undefined ? "level on validity" : "tied"}`;
  };
  const summary = [
    repeatedDiffs.length === 0
      ? `${prefix}: no repeated pairs yet`
      : tally(`${prefix} across ${plural(repeatedDiffs.length, "repeated task")}`, repeatedDiffs),
    singleDiffs.length > 0 &&
      tally(
        `provisional across ${plural(singleDiffs.length, "task")} (unreplicated on at least one arm)`,
        singleDiffs,
      ),
    aaDiffs.length > 0 &&
      tally(`reference against itself on ${plural(aaDiffs.length, "repeated task")}`, aaDiffs),
  ].filter(Boolean);
  return {
    lineFor: (version: string) => {
      const entry = pairs.get(version);
      return entry === undefined
        ? ""
        : `${prefix}: ${entry.result}${entry.repeated ? "" : " (under 2 solves per arm; weak evidence)"}.${itemDeltaText(folded.verdicts, entry, codeItems)}${passingComparison(passing(entry.fresh), passing(entry.old))}`;
    },
    summary: digests.size === 1 ? `${scope}${summary.join("; ")}.` : scope.trim(),
  };
}

function recordText(
  practice: ReturnType<typeof practiceRecords>,
  version: string,
  verdicts: ReturnType<typeof verdictsOf>,
  ctx: { readonly against: Against | null; readonly name: () => string },
  view: "opening" | "harness" | "reference",
) {
  const { referenceDigest, digest, records, history, former } = practice;
  const candidate = practice.candidateFor(version, view !== "harness");
  const reference = isString(referenceDigest) ? records.get(version)?.get(referenceDigest) : undefined;
  const show = (role: string, record: { solves: string[]; passed: number }) => {
    const measured = measuredClause(ctx.name, measuresOf(verdicts, record.solves, ctx.against));
    const ids = view === "opening" ? ` Solves: ${record.solves.join(", ")}.` : "";
    return `${role}: passed ${String(record.passed)} of ${String(record.solves.length)}${measured}.${ids}`;
  };
  const role = view === "harness" ? "Practised" : candidate?.digest === digest ? "Working" : "Previous";
  return [
    candidate === null
      ? "No candidate practice."
      : show(
          `${role} candidate ${short(candidate.digest)}${former.has(candidate.digest) ? " (former reference)" : ""}`,
          candidate,
        ),
    reference === undefined ? "No reference practice." : show("Reference", reference),
    ...(view === "opening"
      ? [...(history.get(version) ?? [])].map(([key, record]) =>
          show(`Former reference ${short(key)}`, record),
        )
      : []),
  ].join(" ");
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

async function formatPracticeResults(
  bench: Bench,
  ran: HarnessSnapshot,
  under: "harness" | "reference",
  flat: readonly Awaited<ReturnType<typeof practise>>[],
): Promise<string> {
  const { request } = bench;
  const events = read(
    request.log,
    (kind) => kind.endsWith(".turn") || (kind.endsWith(".call") && kind !== "solve.call"),
  );
  const { practice: focused, line: exactTag } = await practiceFeedback(
    bench,
    events,
    under === "reference" ? undefined : ran.harness.digest,
  );
  const names = [`the objective (${request.contract.objective?.quantity ?? ""})`];
  const name = () => names.shift() ?? "the objective";
  const againstFor = againstOf(events, request.contract);
  const stands = effectiveRulings(events);
  const solves = new Map(focused.finished.map((s) => [s.id, s]));
  const calls = solveCalls(
    events,
    flat.map(({ solve }) => solve),
  );
  const folded = { practice: focused, solves, verdicts: verdictsOf(events) };
  const last = new Map(flat.map(({ task }, at) => [task.version, at]));
  const programs = installedPrograms(ran.harness.toolTree);
  const { lineFor, summary } = pairedSummary(bench, events, folded, under);
  const said = flat.map(({ task, solve, ending, lines }, at) => {
    const shown = isExcludedRejection(events, { id: solve, ending }, stands)
      ? "rejection set aside"
      : endingText(ending);
    const against = againstFor(task.version);
    const files = folded.verdicts.get(solve)?.files ?? [];
    const delivered = files.length === 0 ? "" : ` Delivered: ${formatDeliveredFiles(request.log, files)}.`;
    const header = `${task.task.taskId}${under === "reference" ? " under the reference harness" : ""}: ${shown}. Solve ${solve}.${usedText(solves.get(solve))}${callsText(calls.get(solve) ?? [], programs)}${delivered}${measuredText(folded.verdicts, solve, against, name)}`;
    const record =
      last.get(task.version) === at
        ? [
            recordText(focused, task.version, folded.verdicts, { against, name }, under),
            lineFor(task.version),
            replicateDivergence(
              (focused.records.get(task.version)?.get(ran.harness.digest)?.solves ?? []).map((id) => ({
                passed: solves.get(id)?.ending?.outcome === "pass",
                files: folded.verdicts.get(id)?.files ?? [],
              })),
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
  return `${said.join("\n\n")}${summary === "" ? "" : `\n\n${summary}`}\n\n${exactTag}\n${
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
    description: `Run the measured solver with harness/ or \`under: "reference"\`. Returns solve IDs for read_trace, time, turns, tokens, calls, files and bands vs author (level within ${percent(TIE_TOLERANCE)}%, or ${BAND_EDGES.map((_, at) => bandSize(at)).join(", ")} ${gapBasis(bench.request.contract.objective)}). Practice compares validity and any code scores. If both answers pass and quality is uncertain, check a consequential claim in the delivered work against the public inputs. Both answers may share an error. A single solve on either side is weak evidence. Use \`check_harness\` for program use across solves. Broken harnesses spend nothing.`,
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
      const freezing = under === "reference" ? null : snapshot(bench, bench.kill);
      let steerOnFinish = false;
      const run = prior
        .then(async () => {
          const frozen = freezing === null ? null : await freezing;
          if (bench.fatal !== null) throw new Error(PRACTICE_FAULT);
          if (bench.note !== null || bench.kill.aborted) throw new Error("The session has ended.");
          const chosen = choosePracticeTasks(bench, args.tasks);
          const ran = frozen ?? bench.reference;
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
            return `${await formatPracticeResults(bench, ran, under, results)}\n\nCampaign budget exhausted before ${plural(unstarted, "remaining practice solve")} could start.`;
          }
          if (unstarted > 0) throw new Error("The session has ended.");
          return formatPracticeResults(bench, ran, under, results);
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
          eventsOf(events, "task.state").some(({ event: { data } }) =>
            releasedVersions(data).includes(ran.under.task),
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
    const { log, id, states } = bench.request;
    const fallback = await practisedSnapshot(states, lastPractice(read(log, TRACE_KINDS), id).digest);
    return `${why}. Left so, ${fallback === null ? unpractised : practised}. Mend it and call finish again, ${again}.`;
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
