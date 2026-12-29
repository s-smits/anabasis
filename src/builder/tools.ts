import {
  effectiveRulings,
  isExcludedRejection,
  marksOf,
  practiceRan,
  type Ran,
  ranUnder,
  rejected,
  verdictsOf,
} from "../kernel/solves.ts";
import { Type } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import {
  append,
  CALL_KINDS,
  eachEvent,
  eventsOf,
  type LogEvent,
  readCompact,
  readEventAt,
  TRACE_KINDS,
} from "../kernel/log.ts";
import { checkCouldNotRun } from "../kernel/solve.ts";
import { type Contract, hasJudge, sharedContractHash } from "../kernel/contract.ts";
import {
  type Call,
  callList,
  callText,
  closingOf,
  failedCallPreviews,
  firstProgramPreviews,
  traced,
  type Turn,
} from "../kernel/trace.ts";
import { formatDeliveredFiles } from "../kernel/extract.ts";
import { billedParts } from "../kernel/meter.ts";
import { practiceRecords, practiceSplit } from "../kernel/reports.ts";
import { releasedVersions, taskStates } from "../kernel/task.ts";
import { addToSet, plural } from "../meta/text.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { asString, isString, textOf } from "../meta/json-shape.ts";
import { short } from "../campaign/admission.ts";
import { join } from "../meta/path.ts";
import { pooled } from "../meta/subprocess.ts";
import { asError, errorMessage } from "../meta/process.ts";
import { codingTools, ending as endSession, ENVIRONMENT_NOTES, text, tool } from "../tools/answer.ts";
import { CODING_TOOLS } from "../meta/bundle-layout.ts";
import { type CommandSandbox, linkInput, type NetworkReach } from "../tools/command.ts";
import { installedPrograms, modulesOf } from "../harness/programs.ts";
import { BudgetExhausted, budgetLeft } from "../campaign/opening.ts";
import {
  checkTool,
  exactPracticeSummary,
  type Freezing,
  harnessNow,
  type HarnessSnapshot,
  lastPractice,
  practisedSnapshot,
  programUsageLine,
  readSolveCalls,
  snapshot,
  unimportedModules,
} from "./store.ts";
import { type ModePrompts, sandboxNotice, workingLine } from "./prompt.ts";
import { DELIVERED, layDelivered } from "./delivered.ts";
import {
  againstOf,
  callsText,
  endingText,
  freshReadingSummary,
  handworkDigest,
  measuredText,
  openTokenRatioOf,
  pairedSummary,
  recordText,
  selectWholeSealedFamilies,
  usedText,
} from "./reading.ts";
import type { BuildRequest, PracticeTask } from "./session.ts";

export interface Bench extends Freezing {
  readonly request: BuildRequest;
  readonly staged: string;
  readonly sharedDir: string;
  readonly modePrompts: ModePrompts;
  tasks: readonly PracticeTask[];
  sealedTasks: readonly PracticeTask[];
  readonly openSealed?: (opened: readonly PracticeTask[]) => void;
  reference: HarnessSnapshot;
  readonly parent: string;
  spent: number;
  inFlight: number;
  readonly faulty: Set<string>;
  readonly faults: string[];
  readonly halt: AbortController;
  readonly kill: AbortSignal;
  practising: Promise<void>;
  steer: (content: string) => Promise<void>;
  readonly within: <T>(action: () => Promise<T>) => Promise<T>;
  fatal: Error | null;
  note: string | null;
  environmentNotes?: readonly string[] | undefined;
  readonly shown: Map<"broken" | "unread", Set<string>>;
}

type Unmeasured = (digest: string) => Promise<string | null>;

export const PRACTICE_WAIT_SECONDS = 290;
export const PRACTICE_FAULT =
  "A practice solve could not be run, which is the host's fault and not the harness's. The session ends here.";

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
      if (taskStates(readCompact(request.log, TRACE_KINDS)).get(task.version) === "released") {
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
  const shown = bench.tasks.some(({ version }) => version === task.version);
  if (ending.outcome === "pass" && request.markPractice !== undefined)
    lines.push(
      ...(await request.markPractice(task.version, { solve, shown }, kill).catch((error: unknown) => {
        bench.faults.push(`${solve}: ${errorMessage(error)}`);
        return ["The marker gave no reading of this answer."];
      })),
    );
  return { task, solve, ending, lines };
}

const sharedLeft = ({ campaign }: BuildRequest, events: readonly LogEvent[]) =>
  campaign === undefined ? null : budgetLeft(events);

const capRoom = ({ cap, id }: BuildRequest, events: readonly LogEvent[]) =>
  cap === undefined ? Infinity : Math.floor((cap.dollars - billedParts(events, id).session) / cap.reserve);

export function practiceLeft(
  { request, spent }: Bench,
  events: readonly LogEvent[],
  left = sharedLeft(request, events),
): number {
  if (left !== null) return Math.max(0, Math.floor(left.dollars / left.reserve));
  return Math.max(0, Math.min(request.limits.practiceSolves - spent, capRoom(request, events)));
}

export async function practiceFeedback(bench: Bench, events: readonly LogEvent[], ran?: string) {
  const working = ran ?? (bench.home === "" ? null : await harnessNow(bench));
  const reference = bench.reference.harness.digest;
  const practice = practiceRecords(events, asString(working), reference);
  const coverage = isString(working)
    ? exactPracticeSummary(events, working, reference, bench.faulty, practice)
    : "";
  return {
    practice,
    line: ran === undefined ? workingLine(working, coverage) : `Harness ${short(ran)}: ${coverage}.`,
  };
}

export function listedPractice(
  events: readonly LogEvent[],
  tasks: readonly PracticeTask[],
  practice: ReturnType<typeof practiceRecords>,
  contract: Contract,
): string[] {
  const [states, verdicts, againstFor] = [
    taskStates(events),
    verdictsOf(events),
    againstOf(events, contract),
  ];
  const names = [contract.objective?.quantity ?? ""];
  const name = () => names.shift() ?? "the objective";
  return tasks.map(
    ({ version, task }) =>
      `- ${task.taskId} (family ${task.family}): ${
        states.get(version) === "disputed"
          ? "Removed from practice after a check defect. Its traces remain readable via read_trace."
          : recordText(practice, version, verdicts, { against: againstFor(version), name }, "opening")
      }`,
  );
}

function choosePracticeTasks(bench: Bench, requested: readonly string[]) {
  const offered = new Map(bench.tasks.map((task) => [task.task.taskId, task]));
  const chosen = requested.map((id) => {
    const task = offered.get(id);
    if (task === undefined)
      throw new Error(`${id} is not one of this session's practice tasks: ${[...offered.keys()].join(", ")}`);
    return task;
  });
  const asked = readCompact(bench.request.log, CALL_KINDS);
  const states = taskStates(asked);
  const closed = chosen.find(
    ({ version }) => states.get(version) !== "released" || bench.faulty.has(version),
  );
  if (closed !== undefined) throw new Error(`${closed.task.taskId} is no longer a practice task`);
  const left = practiceLeft(bench, asked);
  if (chosen.length > left)
    throw new Error(
      `only ${plural(left, "practice solve")} left, and this asks for ${String(chosen.length)}`,
    );
  return chosen;
}

function chooseSealedTasks(bench: Bench): PracticeTask[] {
  const asked = readCompact(bench.request.log, CALL_KINDS);
  const states = taskStates(asked);
  const eligible = bench.sealedTasks.filter(
    ({ version }) => states.get(version) === "released" && !bench.faulty.has(version),
  );
  if (eligible.length === 0) {
    throw new Error(
      "no sealed practice tasks remain; practise on open task ids or compare to release a new batch",
    );
  }
  const left = practiceLeft(bench, asked);
  const maxTasks = Math.floor(left / 2);
  if (maxTasks < 1) {
    throw new Error(
      `a fresh reading runs 1 solve per side and needs at least 2 practice solves; only ${String(left)} left`,
    );
  }
  const chosen = selectWholeSealedFamilies(eligible, maxTasks);
  if (chosen.length === 0) {
    throw new Error(
      `only ${plural(left, "practice solve")} left, not enough for one whole sealed family (2 solves per task)`,
    );
  }
  return chosen;
}

export function solveLines(
  { log, contract }: { readonly log: string; readonly contract: Pick<Contract, "objective"> },
  events: readonly LogEvent[],
  solves: readonly Ran[],
  titled: (solve: Ran) => string,
): string[] {
  const [againstFor, stands] = [againstOf(events, contract), effectiveRulings(events)];
  const verdicts = verdictsOf(events);
  const calls = readSolveCalls(
    log,
    solves.map(({ id }) => id),
  );
  return solves.map((solve) => {
    const { id, ending, under, start } = solve;
    const result =
      start.comparison !== undefined
        ? "compared, result withheld."
        : `${isExcludedRejection(events, solve, stands) ? "rejection set aside" : textOf(ending?.outcome)}.${measuredText(verdicts, id, againstFor(under.task), () => "the objective")}`;
    const used = new Set(calls.get(id)?.map((c) => (c.isError ? `${c.tool} (error)` : c.tool)));
    return `${id} · ${titled(solve)} · ${result}${usedText(solve)} ${[...used].join(", ")}`;
  });
}

async function formatPracticeResults(
  bench: Bench,
  ran: HarnessSnapshot,
  under: "harness" | "reference",
  flat: readonly Awaited<ReturnType<typeof practise>>[],
): Promise<string> {
  const { request } = bench;
  const events = readCompact(request.log, CALL_KINDS);
  const { practice: focused, line: exactTag } = await practiceFeedback(
    bench,
    events,
    under === "reference" ? undefined : ran.harness.digest,
  );
  const names = [`the objective (${request.contract.objective?.quantity ?? ""})`];
  const name = () => names.shift() ?? "the objective";
  const [againstFor, stands] = [againstOf(events, request.contract), effectiveRulings(events)];
  const solves = new Map(practiceRan(events).map((s) => [s.id, s]));
  const openVersions = bench.tasks.map(({ version }) => version);
  const openIds = openVersions.flatMap((version) =>
    [...(focused.records.get(version)?.values() ?? [])].flatMap(({ solves: ids }) => ids),
  );
  const calls = readSolveCalls(request.log, [...flat.map(({ solve }) => solve), ...openIds]);
  const marks = new Map([...marksOf(events)].filter(([, { sealed }]) => !sealed));
  const folded = { practice: focused, solves, verdicts: verdictsOf(events), marks };
  const last = new Map(flat.map(({ task }, at) => [task.version, at]));
  const programs = installedPrograms(ran.harness.toolTree);
  const modules = modulesOf(ran.dir).map(({ name: mod }) => mod);
  const { lineFor, summary } = pairedSummary(
    {
      contract: request.contract,
      tasks: bench.tasks,
      referenceDigest: bench.reference.harness.digest,
      faulty: bench.faulty,
    },
    folded,
    under,
  );
  const digest = handworkDigest({
    judged: hasJudge(request.contract.objective),
    openVersions,
    practice: focused,
    candidateDigest: under === "reference" ? null : ran.harness.digest,
    referenceDigest: bench.reference.harness.digest,
    calls,
    programs,
    modules,
  });
  const said = flat.map(({ task, solve, ending, lines }, at) => {
    const shown = isExcludedRejection(events, { id: solve, ending }, stands)
      ? "rejection set aside"
      : endingText(ending);
    const against = againstFor(task.version);
    const files = folded.verdicts.get(solve)?.files ?? [];
    const delivered = files.length === 0 ? "" : ` Delivered: ${formatDeliveredFiles(request.log, files)}.`;
    const solveCalls = calls.get(solve) ?? [];
    const header = `${task.task.taskId}${under === "reference" ? " under the reference harness" : ""}: ${shown}. Solve ${solve}.${usedText(solves.get(solve))}${callsText(solveCalls, programs)}${delivered}${measuredText(folded.verdicts, solve, against, name)}`;
    const previews = firstProgramPreviews(solveCalls, programs);
    const record =
      last.get(task.version) === at
        ? [
            recordText(focused, task.version, folded.verdicts, { against, name }, under),
            lineFor(task.version),
          ]
            .filter(Boolean)
            .join(" ")
        : "";
    return [header, ...previews, ...(record === "" ? [] : [record]), ...lines].join("\n");
  });
  return [said.join("\n\n"), summary, digest, `${exactTag}\n${formatLeftLine(bench, events)}`]
    .filter(Boolean)
    .join("\n\n");
}

function formatLeftLine(bench: Bench, events: readonly LogEvent[]): string {
  const shared = sharedLeft(bench.request, events);
  const after = practiceLeft(bench, events, shared);
  return after > 0
    ? shared !== null
      ? `Up to ${plural(after, "practice solve")} left at current shared campaign budget.`
      : `${plural(after, "practice solve")} left.`
    : "No practice solve is left: what you change from here on is measured without a solve having run it.";
}

function pairFreshResults(
  bench: Bench,
  events: readonly LogEvent[],
  chosen: readonly PracticeTask[],
  flat: readonly { readonly side: "fresh" | "old"; readonly result: Awaited<ReturnType<typeof practise>> }[],
) {
  const byTask = new Map<
    string,
    { fresh?: Awaited<ReturnType<typeof practise>>; old?: Awaited<ReturnType<typeof practise>> }
  >();
  for (const { side, result } of flat) {
    const entry = byTask.get(result.task.version) ?? {};
    entry[side] = result;
    byTask.set(result.task.version, entry);
  }
  const states = taskStates(events);
  const rulings = effectiveRulings(events);
  const isScored = (solveId: string, ending: Parameters<typeof isExcludedRejection>[1]["ending"]) =>
    (ending?.outcome === "pass" || ending?.outcome === "fail" || ending?.outcome === "flagged") &&
    !isExcludedRejection(events, { id: solveId, ending }, rulings);
  let skipped = 0;
  const paired = chosen.flatMap((task) => {
    const entry = byTask.get(task.version);
    if (entry?.fresh === undefined || entry.old === undefined) return [];
    if (
      !isScored(entry.fresh.solve, entry.fresh.ending) ||
      !isScored(entry.old.solve, entry.old.ending) ||
      bench.faulty.has(task.version) ||
      states.get(task.version) !== "released"
    ) {
      skipped += 1;
      return [];
    }
    return [
      {
        task,
        version: task.version,
        freshSolve: entry.fresh.solve,
        oldSolve: entry.old.solve,
        freshPassed: entry.fresh.ending.outcome === "pass",
        oldPassed: entry.old.ending.outcome === "pass",
      },
    ];
  });
  return { paired, skipped };
}

async function runFreshBatch(bench: Bench, ran: HarnessSnapshot, chosen: readonly PracticeTask[]) {
  const { request } = bench;
  const failed = new AbortController();
  const kill = AbortSignal.any([bench.kill, failed.signal]);
  const jobs = chosen.flatMap((task) => [
    { task, side: "fresh" as const, kept: ran },
    { task, side: "old" as const, kept: bench.reference },
  ]);
  bench.spent += jobs.length;
  let [unstarted, active] = [0, 0];
  let budgetStopped = false;
  const capReached = () =>
    request.campaign === undefined && active >= capRoom(request, readCompact(request.log, CALL_KINDS));
  const done = await pooled(jobs, request.limits.concurrency, async ({ task, side, kept }) => {
    try {
      kill.throwIfAborted();
      if (budgetStopped || capReached()) throw new BudgetExhausted();
      active += 1;
      try {
        return [{ side, result: await practise(bench, task, kept, kill) }];
      } finally {
        active -= 1;
      }
    } catch (error: unknown) {
      if (error instanceof BudgetExhausted) budgetStopped = true;
      else if (error !== kill.reason) {
        bench.fatal ??= asError(error);
        failed.abort();
      }
      unstarted += 1;
      return [];
    }
  });
  if (bench.fatal !== null) throw new Error(PRACTICE_FAULT);
  bench.spent -= unstarted;
  const events = readCompact(request.log, CALL_KINDS);
  const { paired, skipped } = pairFreshResults(bench, events, chosen, done.flat());
  const verdicts = verdictsOf(events);
  const solves = new Map(practiceRan(events).map((s) => [s.id, s]));
  const calls = readSolveCalls(
    request.log,
    paired.flatMap((p) => [p.freshSolve, p.oldSolve]),
  );
  const openVersions = bench.tasks.map(({ version }) => version);
  const practice = practiceRecords(events, ran.harness.digest, bench.reference.harness.digest);
  const openTokenRatio = openTokenRatioOf(
    openVersions,
    practice,
    ran.harness.digest,
    bench.reference.harness.digest,
    solves,
  );
  const programs = installedPrograms(ran.harness.toolTree);
  const moduleList = modulesOf(ran.dir);
  const modules = moduleList.map(({ name: mod }) => mod);
  if (paired.length > 0) bench.openSealed?.(paired.map(({ task }) => task));
  else layWork(bench);
  const skippedLine =
    skipped > 0 ? `${plural(skipped, "sealed task")} ended without a usable result and stayed sealed.` : "";
  const summary =
    paired.length === 0
      ? skippedLine || "No sealed task completed both solves."
      : [
          freshReadingSummary({
            digest: ran.harness.digest,
            contract: request.contract,
            pairs: paired,
            solves,
            verdicts,
            marks: marksOf(events),
            calls,
            programUsage: programUsageLine(
              paired.map((p) => calls.get(p.freshSolve) ?? []),
              programs,
              "Programs run",
            ),
            modules,
            unimportedOf: (direct) => unimportedModules(ran.dir, moduleList, direct),
            openTokenRatio,
          }),
          skippedLine,
        ]
          .filter(Boolean)
          .join("\n");
  const tail = `${formatLeftLine(bench, events)}${budgetStopped ? `\nCampaign budget exhausted before ${plural(unstarted, "remaining practice solve")} could start.` : ""}`;
  if (budgetStopped) bench.halt.abort();
  return `${summary}\n\n${tail}`;
}

export function layWork({ request: { log }, home, staged, tasks }: Bench): void {
  const events = readCompact(log, TRACE_KINDS);
  const into = join(staged, DELIVERED);
  const names = new Map(tasks.map(({ version, task }) => [version, task.taskId]));
  layDelivered(into, { log, events }, practiceRan(events), names);
  linkInput(join(home, DELIVERED), into);
}

async function runOpenBatch(
  bench: Bench,
  ran: HarnessSnapshot,
  under: "harness" | "reference",
  requested: readonly string[],
): Promise<string> {
  const { request } = bench;
  const chosen = choosePracticeTasks(bench, requested);
  const failed = new AbortController();
  const kill = AbortSignal.any([bench.kill, failed.signal]);
  bench.spent += chosen.length;
  let [unstarted, active] = [0, 0];
  let budgetStopped = false;
  const capReached = () =>
    request.campaign === undefined && active >= capRoom(request, readCompact(request.log, CALL_KINDS));
  const started = async (task: PracticeTask) => {
    kill.throwIfAborted();
    if (budgetStopped || capReached()) throw new BudgetExhausted();
    active += 1;
    try {
      return [await practise(bench, task, ran, kill)];
    } finally {
      active -= 1;
    }
  };
  const solved = await pooled(chosen, request.limits.concurrency, (task) =>
    started(task).catch((error: unknown) => {
      if (error instanceof BudgetExhausted) budgetStopped = true;
      else if (error !== kill.reason) {
        bench.fatal ??= asError(error);
        failed.abort();
      }
      unstarted += 1;
      return [];
    }),
  );
  if (bench.fatal !== null) throw new Error(PRACTICE_FAULT);
  const results = solved.flat();
  layWork(bench);
  bench.spent -= unstarted;
  if (budgetStopped) {
    bench.halt.abort();
    return `${await formatPracticeResults(bench, ran, under, results)}\n\nCampaign budget exhausted before ${plural(unstarted, "remaining practice solve")} could start.`;
  }
  return formatPracticeResults(bench, ran, under, results);
}

export async function referenceWork(bench: Bench): Promise<string> {
  const events = readCompact(bench.request.log, CALL_KINDS);
  if (events.some(({ kind }) => kind === "build.turn")) return "";
  const asked = bench.tasks.flatMap(({ version, task }) => (bench.faulty.has(version) ? [] : [task.taskId]));
  if (asked.length > practiceLeft(bench, events)) return "";
  try {
    const results = await bench.within(() => runOpenBatch(bench, bench.reference, "reference", asked));
    return `The reference has tried each open task once for you, and its work lies in ${DELIVERED}/:\n${results}`;
  } catch (error) {
    throw bench.fatal ?? error;
  }
}

export function practiceTool(bench: Bench): AgentTool {
  const { request } = bench;
  return tool({
    name: "practice",
    description: `Run the solver on released tasks. Pass tasks:[...] for open practice, or fresh:true for a one-shot paired reading (1 solve per side, totals only) on sealed unseen tasks, which then open into shared/practice/. Broken harnesses spend nothing. Returns solve IDs for read_trace, cost, time, turns, calls, files, validity, tool use and how it was marked. A single solve is weak evidence. Each delivery lands in delivered/<task>/<name>/, and delivered/<task>/sides.json says which harness made it.`,
    parameters: Type.Object({
      tasks: Type.Optional(
        Type.Array(Type.String(), { minItems: 1, description: "Open practice task ids." }),
      ),
      under: Type.Optional(
        Type.Union([Type.Literal("harness"), Type.Literal("reference")], {
          description: "harness/ (default) or reference. If they match, reruns test repeatability.",
        }),
      ),
      fresh: Type.Optional(
        Type.Boolean({
          description:
            "Solve sealed unseen tasks (1 per side: working harness vs reference), return totals only, then open them.",
        }),
      ),
    }),
    execute: async (args) => {
      const isFresh = args.fresh === true;
      if (isFresh) {
        if (args.tasks !== undefined || args.under === "reference") {
          throw new Error("fresh: true takes no task ids and always compares harness/ against reference");
        }
        chooseSealedTasks(bench);
      } else if (args.tasks === undefined || args.tasks.length === 0) {
        throw new Error("name practice task ids in tasks, or pass fresh: true");
      } else {
        choosePracticeTasks(bench, args.tasks);
      }
      const under = args.under ?? "harness";
      const ran = under === "reference" ? bench.reference : await snapshot(bench, bench.kill);
      if (isFresh && ran.harness.digest === bench.reference.harness.digest) {
        throw new Error(
          "edit harness/ before calling practice({ fresh: true }): a fresh reading compares your working harness against the reference",
        );
      }
      const [queued, prior] = [bench.inFlight > 0, bench.practising];
      bench.inFlight += 1;
      // SAFETY: `steered` serializes inline-vs-steer handoff so `tail` never drops or duplicates results.
      const steered = Promise.withResolvers<boolean>();
      const run = prior
        .then(async () => {
          if (bench.fatal !== null) throw new Error(PRACTICE_FAULT);
          if (bench.note !== null || bench.kill.aborted) throw new Error("The session has ended.");
          return isFresh
            ? await runFreshBatch(bench, ran, chooseSealedTasks(bench))
            : await runOpenBatch(bench, ran, under, args.tasks ?? []);
        })
        .finally(() => {
          bench.inFlight -= 1;
        });
      const tail = run
        .then(
          (late) => `Practice begun earlier has finished:\n${late}`,
          (error: unknown) => `Practice begun earlier failed: ${errorMessage(error)}`,
        )
        .then(async (note) => ((await steered.promise) ? bench.steer(note) : undefined));
      bench.practising = tail.catch(() => undefined).then(() => undefined);
      const keepWorking =
        "Its results come to you by themselves: end your turn with plain text to wait for them (without bash sleep), or go on with work that does not rest on them.";
      if (queued) {
        steered.resolve(true);
        return text(`Practice queued behind an in-flight batch. ${keepWorking}`);
      }
      const seconds = request.practiceWaitSeconds ?? PRACTICE_WAIT_SECONDS;
      const cutoff = Promise.withResolvers<null>();
      const timer = setTimeout(() => cutoff.resolve(null), seconds * 1000);
      let done: string | null | undefined;
      try {
        done = await Promise.race([run, cutoff.promise]);
      } finally {
        clearTimeout(timer);
        steered.resolve(done === null);
      }
      return text(done ?? `Practice is still running after ${String(seconds)} s. ${keepWorking}`);
    },
  });
}

export function traceTool(bench: Bench, listed?: ReadonlySet<string>): AgentTool {
  return tool({
    name: "read_trace",
    description: "Inspect a solve: its overview, or one call in full (`call`).",
    parameters: Type.Object({
      solve: Type.String({ description: "Solve id." }),
      call: Type.Optional(Type.Number({ minimum: 1, description: "Call number." })),
    }),
    execute: async (args) => {
      const versions = new Set(bench.tasks.map(({ version }) => version));
      const events = readCompact(bench.request.log, TRACE_KINDS);
      const sealedSet = new Set([
        ...bench.sealedTasks.map(({ version }) => version),
        ...practiceSplit(events, sharedContractHash(bench.request.contract)).sealed,
      ]);
      const ran = (
        listed === undefined ? practiceRan(events) : ranUnder(events).filter(({ id }) => listed.has(id))
      ).find(({ id }) => id === args.solve);
      if (
        ran === undefined ||
        sealedSet.has(ran.under.task) ||
        (!versions.has(ran.under.task) &&
          !eventsOf(events, "task.state").some(({ event: { data } }) =>
            releasedVersions(data).includes(ran.under.task),
          ))
      )
        throw new Error(`${args.solve} is not a solve of one of this session's practice tasks`);
      const judged = verdictsOf(events).get(args.solve);
      const files = judged?.files ?? [];
      const turns: Turn[] = [];
      const calls: Call[] = [];
      eachEvent(
        bench.request.log,
        (event, index) => {
          if (event.data.solve !== args.solve) return;
          const found = traced(event, index);
          if (found?.part === "turn") turns.push(found);
          else if (found?.part === "call") calls.push(found);
        },
        (kind) => kind !== "solve.call" && kind !== "solve.turn",
      );
      if (args.call !== undefined) return text(callText(calls, args.call));
      const answer =
        judged === undefined
          ? undefined
          : (judged.answer ?? readEventAt(bench.request.log, judged.index)?.data.answer);
      const outcome = isExcludedRejection(events, ran)
        ? "rejection set aside"
        : isString(ran.ending?.outcome)
          ? `${ran.ending.outcome}${isString(ran.ending.kind) ? ` (${ran.ending.kind})` : ""}`
          : "not recorded";
      return text(
        [
          ...(ran.start.comparison === undefined ? [`ending: ${outcome}`] : []),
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

async function finishNotice(bench: Bench, unmeasured?: Unmeasured): Promise<string | null> {
  const now = await harnessNow(bench);
  if (!isString(now)) {
    const why = errorMessage(now);
    if (bench.shown.get("broken")?.has(why) === true) return null;
    addToSet(bench.shown, "broken", why);
    const { log, id, states } = bench.request;
    const fallback = await practisedSnapshot(states, lastPractice(readCompact(log, TRACE_KINDS), id).digest);
    const { unpractised, practised } = bench.modePrompts.broken;
    return `${why}. Left so, ${fallback === null ? unpractised : practised}. Mend it and call finish again, or call finish again to end the session as it is.`;
  }
  const unreadKey = `${now}@${bench.reference.harness.digest}`;
  if (bench.shown.get("unread")?.has(unreadKey) === true) return null;
  const unread = await unmeasured?.(now);
  if (unread == null) return null;
  addToSet(bench.shown, "unread", unreadKey);
  return `${unread} Call finish again to end the conversation as it is.`;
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
      bench.environmentNotes = args.environment_notes;
      return endSession(text("Finished."));
    },
  });
}

export function sandboxedTools(bench: Bench, sandbox: CommandSandbox, network: NetworkReach): AgentTool[] {
  return [
    ...codingTools(sandbox, CODING_TOOLS).map((each) =>
      each.name !== "bash" ? each : { ...each, description: `${each.description}${sandboxNotice(network)}` },
    ),
    checkTool(bench, sandbox),
  ];
}
