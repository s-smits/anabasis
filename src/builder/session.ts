import { HOST_SOLVE_ISOLATION_PROFILE_ID } from "../sandbox/isolation.ts";
import { conditionsOf, ended as endedSolves, type Limits, solvesIn } from "../kernel/solves.ts";
import { claimRoot, endHolders, sessionDirs, type SolveDirs } from "../sandbox/policy.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Api, AssistantMessage, Model, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import { type Contract, sharedContract } from "../kernel/contract.ts";
import {
  append,
  CALL_KINDS,
  eachEvent,
  eventsOf,
  isReferenceChange,
  type LogEvent,
  readCompact,
  TRACE_KINDS,
} from "../kernel/log.ts";
import { billedParts, priceKey } from "../kernel/meter.ts";
import { checkCouldNotRun, type Ending } from "../kernel/solve.ts";
import { type Cap, INTERRUPTED, spent } from "../kernel/reports.ts";
import { opened as openedInput, taskFiles } from "../kernel/answer-files.ts";
import { taskStates } from "../kernel/task.ts";
import { lstatSync, mkdirSync, readdirSync, replaceFile, rmSync, writeFileSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, asString, isString, keyIfDefined, numberOf } from "../meta/json-shape.ts";
import { dirname, join } from "../meta/path.ts";
import { errorMessage } from "../meta/process.ts";
import { plural } from "../meta/text.ts";
import type { AuditFinding, AuditorConfig } from "../audit/auditor.ts";
import type { TaskReview } from "../audit/batch.ts";
import type { TaskTrial } from "../campaign/room.ts";
import { type CommandSandbox, linkInput, networkReach, sandboxBase } from "../tools/command.ts";
import { endingWith, type PublicResource, tavilySearchTools } from "../tools/answer.ts";
import { sandboxedEnv } from "../tools/env.ts";
import { openHarness } from "../harness/programs.ts";
import { type PublicTask, publicView } from "../solver/prompt.ts";
import { HARNESS_ACCOUNT } from "../harness/starter.ts";
import { solve, type SolveRequest } from "../solver/run.ts";
import { servedByAntigravity } from "../agent/backends/antigravity-auth.ts";
import { type AgentRun, type AgentSpec, type AgentTool, runAgent, sessionClock } from "../agent/session.ts";
import { budgetLeft, COMPACTED_OPENING_CUE, type Opening, openingOf } from "../campaign/opening.ts";
import { short } from "../campaign/admission.ts";
import { campaignOf } from "../campaign/summary.ts";
import { taskFolder } from "./delivered.ts";
import {
  comparisonProgramUsageMap,
  copyHarness,
  dropUnlinked,
  type HarnessSnapshot,
  HOME_TOOL_TREE,
  lastPractice,
  practisedSnapshot,
  seedSavedHarnesses,
  snapshot,
} from "./store.ts";
import {
  continuation,
  firstMessage,
  formatComparisonHistory,
  formatPracticeFailures,
  MODE_PROMPTS,
  type Solver,
  systemPrompt,
  type Used,
  usedLine,
  workingLine,
} from "./prompt.ts";
import {
  type Bench,
  finishTool,
  layWork,
  listedPractice,
  practiceFeedback,
  practiceLeft,
  practiceTool,
  sandboxedTools,
  traceTool,
} from "./tools.ts";

const [BUILD_STARTED, BUILD_FINISHED] = ["build.started", "build.finished"] as const;
const abortSignals = (...signals: readonly (AbortSignal | undefined)[]) =>
  AbortSignal.any(signals.filter((signal): signal is AbortSignal => signal !== undefined));

export interface PracticeTask {
  readonly version: string;
  readonly task: PublicTask;
}

export interface Practised {
  readonly solve: string;
  readonly ending: Ending;
}

interface BuildLimits extends Limits {
  readonly practiceSolves: number;
}

type BuildClock = ReturnType<typeof sessionClock>;

export interface BuildRequest {
  readonly id: string;
  readonly parent: string;
  readonly reference: string;
  readonly states: string;
  readonly tasks: readonly PracticeTask[];
  readonly sealedTasks?: readonly PracticeTask[] | undefined;
  readonly contract: Contract;
  readonly resources: readonly PublicResource[];
  readonly model: Model<Api>;
  readonly effort: ThinkingLevel;
  readonly limits: BuildLimits;
  readonly solve: Limits;
  readonly solver: Solver;
  readonly models: (home: string, shutdown: AbortSignal, cwd?: string, seat?: string) => Models;
  readonly log: string;
  readonly repoRoot: string;
  readonly externalWebSearch?: boolean | undefined;
  readonly otherTrees?: readonly string[] | undefined;
  readonly practise: (
    task: PracticeTask,
    harness: string,
    digest: string,
    kill: AbortSignal,
  ) => Promise<Practised>;
  readonly markPractice?:
    | ((
        version: string,
        asked: { readonly solve: string; readonly shown: boolean },
        kill: AbortSignal,
      ) => Promise<readonly string[]>)
    | undefined;
  readonly practiceReviewer?: AuditorConfig | undefined;
  readonly tryTask?: TaskTrial | undefined;
  readonly reviewTasks?: TaskReview | undefined;
  readonly auditor?:
    ((solve: string, task: PracticeTask, kill: AbortSignal) => Promise<AuditFinding>) | undefined;
  readonly cap?: Cap | undefined;
  readonly kill?: AbortSignal;
  readonly practiceWaitSeconds?: number;
  readonly campaign?: (bench: Bench) => {
    readonly tools: AgentTool[];
    readonly hook: (omitBudget?: boolean) => string;
    readonly halts?: () => void;
    readonly closing?: () => Promise<void>;
    readonly start?: () => Promise<string>;
    readonly waitForProvider?: (reason: string) => Promise<boolean>;
    readonly unmeasured?: (digest: string) => Promise<string | null>;
  };
}

export interface Built {
  readonly harness: string | null;
  readonly dir: string | null;
  readonly changed: boolean;
  readonly ended: "finished" | "wall" | "turns" | "killed" | "crashed" | "stopped";
}

export async function practised(request: SolveRequest): Promise<Practised> {
  const ending = await solve(request);
  const events = readCompact(request.log, TRACE_KINDS);
  const last = endedSolves(solvesIn(events).filter(({ id }) => id.startsWith(`${request.id}-`))).at(-1);
  const named = conditionsOf(events).get(request.condition)?.harness;
  const opened = last?.end.harness;
  if (isString(opened) && opened !== named) {
    throw new Error(
      `solve ${last?.id ?? ""} opened harness ${opened} under a condition that names ${named ?? "none"}`,
    );
  }
  return { solve: last?.id ?? request.id, ending };
}

export async function keepPractised(log: string, id: string, states: string): Promise<void> {
  const { digest, kept } = lastPractice(readCompact(log, TRACE_KINDS), id);
  const opened = await practisedSnapshot(states, digest);
  if (opened !== null && !kept)
    append(log, "build.checkpoint", { session: id, harness: opened.harness.digest });
}

export function practiceDocument(task: PublicTask) {
  const publicInput = openedInput(task.publicInput, `shared/practice/${taskFolder(task.taskId)}/files`);
  return {
    files: taskFiles(task.publicInput),
    json: capturedJsonStringify(publicView({ ...task, publicInput }), null, 2),
  };
}

export function publishShared(
  sharedDir: string,
  contract: Contract,
  resources: readonly PublicResource[],
): void {
  mkdirSync(sharedDir, { recursive: true });
  replaceFile(
    join(sharedDir, "contract.json"),
    `${capturedJsonStringify(sharedContract(contract), null, 2)}\n`,
  );
  replaceFile(join(sharedDir, "resources.json"), `${capturedJsonStringify(resources, null, 2)}\n`);
}

export function layPractice(
  { home, sharedDir, tasks }: Pick<Bench, "sharedDir" | "tasks"> & { readonly home?: string | undefined },
  previous: readonly PracticeTask[] = [],
): void {
  const into = join(sharedDir, "practice");
  mkdirSync(into, { recursive: true });
  const published = new Set(previous.map(({ version }) => version));
  const stale = new Set(readdirSync(into));
  for (const { version, task } of tasks) {
    const slug = taskFolder(task.taskId);
    stale.delete(`${slug}.json`);
    stale.delete(slug);
    if (published.has(version)) continue;
    const { files, json } = practiceDocument(task);
    rmSync(join(into, slug), { recursive: true, force: true });
    for (const [path, bytes] of files) {
      const dest = join(into, slug, "files", path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bytes);
    }
    replaceFile(join(into, `${slug}.json`), `${json}\n`);
  }
  for (const name of stale) rmSync(join(into, name), { recursive: true });
  if (home !== undefined) linkInput(join(home, "shared"), sharedDir);
}

async function makeBench(request: BuildRequest, parent: string, began: number, staged: string, home = "") {
  const reference = { dir: request.reference, harness: await openHarness(request.reference) };
  const clock = sessionClock(began, request.limits.wallSeconds);
  const [halt, end] = [new AbortController(), new AbortController()];
  const early: string[] = [];
  const bench: Bench = {
    request,
    modePrompts: MODE_PROMPTS[request.campaign === undefined ? "host" : "builder"],
    tasks: request.tasks,
    sealedTasks: request.sealedTasks ?? [],
    openSealed: (opened) => {
      if (opened.length === 0) return;
      const openedSet = new Set(opened.map(({ version }) => version));
      const nextTasks = [
        ...bench.tasks,
        ...opened.filter((t) => !bench.tasks.some((o) => o.version === t.version)),
      ];
      layPractice({ home: bench.home, sharedDir: bench.sharedDir, tasks: nextTasks }, bench.tasks);
      bench.tasks = nextTasks;
      bench.sealedTasks = bench.sealedTasks.filter(({ version }) => !openedSet.has(version));
      layWork(bench);
    },
    reference,
    home,
    staged,
    sharedDir: join(staged, "shared"),
    parent,
    tree: null,
    shown: new Map(),
    spent: 0,
    inFlight: 0,
    faulty: new Set(),
    faults: [],
    halt,
    kill: abortSignals(clock.signal, halt.signal, end.signal, request.kill),
    practising: Promise.resolve(),
    steer: async (content) => {
      early.push(content);
    },
    fatal: null,
    note: null,
    within: clock.within,
  };
  return { bench, clock, end, early };
}

export async function session(
  request: BuildRequest,
  dirs: Pick<SolveDirs, "home" | "host" | "staged"> & { readonly store?: string },
  walled: (bench: Bench) => AgentTool[],
  env?: ExecutionEnv,
): Promise<Built> {
  const { log, model } = request;
  const searchTools = tavilySearchTools(model.provider, request.externalWebSearch);
  const began = performance.now();
  const parent = await openHarness(request.parent);
  const { store } = dirs;
  const before = readCompact(log, TRACE_KINDS);
  const prior = eventsOf(before, BUILD_STARTED)[0]?.event.data;
  const wanted = {
    durable: true,
    session: request.id,
    parent: parent.digest,
    model: priceKey(model),
    effort: request.effort,
  };
  const continues =
    store !== undefined &&
    eventsOf(before, BUILD_FINISHED).length === 0 &&
    Object.entries(wanted).every(([field, value]) => prior?.[field] === value);
  if (prior !== undefined && !continues) {
    throw new Error("This campaign already opened its Builder conversation. The host cannot start another.");
  }
  const states = taskStates(before);
  const exam = [...request.tasks, ...(request.sealedTasks ?? [])].find(
    ({ version }) => states.get(version) !== "released",
  );
  if (exam !== undefined) {
    throw new Error(
      `task ${exam.task.taskId} is ${states.get(exam.version) ?? "not proposed"}, and a Builder practises on released tasks only`,
    );
  }
  const { limits } = request;
  if (prior === undefined) {
    copyHarness(request.parent, join(dirs.home, "harness"));
    writeFileSync(join(dirs.home, "HARNESS.md"), HARNESS_ACCOUNT);
    seedSavedHarnesses(dirs.home, request.states, before, parent.digest);
  }
  const { practiceSolves, ...sessionLimits } = limits;
  const boundedByBudget = request.campaign !== undefined && openingOf(before)?.budget != null;
  let last: LogEvent["data"] | undefined;
  let hasSucceededTurn = false;
  if (prior !== undefined) {
    eachEvent(
      log,
      (event) => {
        if (event.data.activeSeconds !== undefined) last = event.data;
        if (
          (event.kind === "build.call" && event.data.tool !== "steer") ||
          (event.kind === "build.turn" &&
            event.data.stopReason !== "error" &&
            event.data.stopReason !== "aborted" &&
            !isString(event.data.error))
        )
          hasSucceededTurn = true;
      },
      (kind) => kind !== "build.turn" && kind !== "build.call",
    );
  }
  const active = await makeBench(
    request,
    parent.digest,
    began - 1000 * numberOf(last?.activeSeconds),
    dirs.staged,
    dirs.home,
  );
  publishShared(active.bench.sharedDir, request.contract, request.resources);
  layPractice(active.bench);
  layWork(active.bench);
  if (prior === undefined) {
    append(log, BUILD_STARTED, {
      ...keyIfDefined("durable", store === undefined ? undefined : true),
      session: request.id,
      parent: parent.digest,
      reference: active.bench.reference.harness.digest,
      tasks: request.tasks.map(({ version }) => version),
      model: priceKey(model),
      effort: request.effort,
      limits: {
        ...sessionLimits,
        ...keyIfDefined("practiceSolves", boundedByBudget ? undefined : practiceSolves),
      },
    });
  } else {
    const { runs } = lastPractice(before, request.id);
    active.bench.spent = runs.length;
    for (const { ending, under } of runs) if (checkCouldNotRun(ending)) active.bench.faulty.add(under.task);
  }
  const persistence =
    store === undefined
      ? undefined
      : { dir: store, offset: hasSucceededTurn ? numberOf(last?.turn) : 0, elapsed: active.clock.seconds };
  if (last?.tool === "finish" && last.isError === false) {
    const args = asRecord(last.args);
    active.bench.note = asString(args?.note)?.trim() ?? null;
    const notes = args?.environment_notes;
    if (Array.isArray(notes) && notes.every(isString)) active.bench.environmentNotes = notes;
  }
  return await converse(active, dirs.host, persistence, (b) => [...walled(b), ...searchTools], env);
}

export function writeOpening(home: string, content: string): void {
  if (home !== "") replaceFile(join(home, "opening.md"), `${content}\n`);
}

export async function openingFor(bench: Bench, preview?: Room): Promise<string> {
  const { request } = bench;
  const recorded = readCompact(request.log, CALL_KINDS);
  const room = preview ?? roomIn(bench, recorded);
  const campaign = campaignOf(recorded);
  const { practice, line: working } = await practiceFeedback(bench, recorded);
  const reference = bench.reference.harness.digest;
  const change = recorded.findLast(({ kind }) => isReferenceChange(kind));
  const restored = change?.kind === "harness.reverted" ? "Restored reference" : "Reference";
  const comparisonUsage = comparisonProgramUsageMap(
    recorded,
    campaign.steps.flatMap((step) => (step.step === "comparison" ? [step] : [])),
    request.states,
    request.log,
  );
  return firstMessage(
    request.contract,
    [
      ...listedPractice(recorded, bench.tasks, practice, request.contract),
      ...(bench.sealedTasks.length === 0
        ? []
        : [
            `(${plural(bench.sealedTasks.length, "sealed unseen task")} available via practice({ fresh: true }) — 1 solve per side, totals only, then opens into shared/practice/)`,
          ]),
    ],
    {
      ...request.limits,
      practiceSolves: room.practiceLeft,
      ...(room.dollarsLeft !== undefined ? { sharedBudget: true } : {}),
      solver: request.solver,
      solve: request.solve,
    },
    {
      brief: openingOf(recorded)?.prompt ?? null,
      start: `${working} ${restored} ${short(reference)}. Original parent ${short(bench.parent)}.`,
      fails: formatPracticeFailures(
        campaign.fails,
        new Map(bench.tasks.map(({ version, task }) => [version, task.taskId])),
      ),
      comparisons: formatComparisonHistory(campaign.steps, comparisonUsage),
    },
  );
}

const joinSections = (...parts: readonly (string | undefined)[]) => parts.filter(Boolean).join("\n\n");

type CampaignHooks = ReturnType<NonNullable<BuildRequest["campaign"]>>;

function builderTools(
  bench: Bench,
  baseTools: readonly AgentTool[],
  campaign: CampaignHooks | undefined,
): AgentTool[] {
  return [
    ...baseTools,
    practiceTool(bench),
    traceTool(bench),
    finishTool(bench, campaign?.unmeasured),
    ...(campaign?.tools ?? []),
  ];
}

type Room = Omit<Used, "turns" | "seconds">;

function roomIn(bench: Bench, events: readonly LogEvent[], opening?: Opening): Room {
  const remaining = bench.request.campaign === undefined ? null : budgetLeft(events, opening);
  return {
    practiceLeft: practiceLeft(bench, events, remaining),
    ...keyIfDefined("dollarsLeft", remaining === null ? undefined : Math.max(0, remaining.dollars)),
    ...keyIfDefined("reserve", remaining === null ? undefined : remaining.reserve),
  };
}

export async function building(request: BuildRequest, preview?: { opening: Opening; advice: string }) {
  const parent = await openHarness(request.parent);
  const dirs = sessionDirs(request.log, request.id);
  const { bench, clock } = await makeBench(request, parent.digest, performance.now(), dirs.staged);
  clock.close();
  const campaign = request.campaign?.(bench);
  const room = roomIn(bench, readCompact(request.log, CALL_KINDS), preview?.opening);
  const first = await openingFor(bench, room);
  const sandbox: CommandSandbox = {
    base: {
      profileId: HOST_SOLVE_ISOLATION_PROFILE_ID,
      policyHash: "",
      deniedReadRoots: [],
      allowedReadRoots: [],
      mechanismPath: "",
      mechanismId: "",
      network: true,
    },
    dirs,
    toolTree: join(dirs.home, HOME_TOOL_TREE),
    limits: request.limits,
  };
  const tools = builderTools(
    bench,
    [
      ...sandboxedTools(bench, sandbox, "uv"),
      ...tavilySearchTools(request.model.provider, request.externalWebSearch),
    ],
    campaign,
  );
  return {
    system: systemPrompt(bench.modePrompts, request.contract.objective),
    opening: joinSections(first, preview?.advice, campaign?.hook()),
    tools: tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
    nudge: continuation(
      { turns: 0, seconds: clock.seconds(), ...room },
      request.limits,
      workingLine(null, ""),
      bench.modePrompts,
    ),
    finish: bench.modePrompts.finish,
  };
}

async function converse(
  { bench, clock, end, early }: Awaited<ReturnType<typeof makeBench>>,
  host: string,
  persistence: AgentSpec["persistence"],
  sandboxed: (bench: Bench) => AgentTool[],
  env: ExecutionEnv | undefined,
): Promise<Built> {
  const { request } = bench;
  const { log, limits, model } = request;
  const campaign = request.campaign?.(bench);
  const turns: AssistantMessage[] = [];
  const offset = persistence?.offset ?? 0;
  const used = (count = offset + turns.length): Used => ({
    turns: count,
    seconds: clock.seconds(),
    ...roomIn(bench, readCompact(log, CALL_KINDS)),
  });
  let toldAt: number | undefined;
  let compacted = false;
  const refreshedOpening = async () => {
    compacted = false;
    const refreshed = joinSections(await openingFor(bench), campaign?.hook(true));
    writeOpening(bench.home, refreshed);
    return joinSections(COMPACTED_OPENING_CUE, refreshed);
  };
  const footer = async (name: string) => {
    if (toldAt === turns.length && name !== "compare") return "";
    toldAt = turns.length;
    return joinSections(
      usedLine(used(offset + Math.max(0, turns.length - 1)), limits),
      compacted ? await refreshedOpening() : undefined,
    );
  };
  const tools = builderTools(bench, sandboxed(bench), campaign).map((each) =>
    endingWith(each, () => footer(each.name)),
  );
  const halted = () => {
    campaign?.halts?.();
    if (
      campaign === undefined &&
      request.cap !== undefined &&
      billedParts(readCompact(log, CALL_KINDS), request.id).session >= request.cap.dollars
    ) {
      bench.halt.abort();
    }
    if (bench.halt.signal.aborted) throw new Error("The session has ended at a bound.");
  };
  const closing = () =>
    clock.within(async () => {
      await campaign?.closing?.();
    });
  try {
    const started = bench.note === null ? await campaign?.start?.() : undefined;
    const fullOpening = joinSections(await openingFor(bench), started, campaign?.hook());
    writeOpening(bench.home, fullOpening);
    const sat = await runAgent({
      models: request.models,
      home: join(host, "model"),
      cwd: bench.home,
      id: request.id,
      model,
      effort: request.effort,
      system: systemPrompt(bench.modePrompts, request.contract.objective),
      persistence,
      opening:
        offset === 0
          ? fullOpening
          : `Continue in the same workspace.\n${fullOpening}\n${usedLine(used(), limits)}`,
      tools,
      ...keyIfDefined("env", env),
      toolTree: join(bench.home, HOME_TOOL_TREE),
      trace: { log, of: "build" },
      before: halted,
      afterTools: async () => (early.length === 0 ? null : early.splice(0).join("\n\n")),
      waitForProvider: campaign?.waitForProvider,
      turns,
      most: limits.turns - offset,
      over: () => bench.note !== null || bench.fatal !== null,
      next: async () => {
        await bench.practising;
        const waiting = early.splice(0);
        if (compacted) return joinSections(await refreshedOpening(), ...waiting);
        const hook = campaign?.hook(true);
        const { line } = await practiceFeedback(bench, readCompact(log, TRACE_KINDS));
        return joinSections(continuation(used(), limits, line, bench.modePrompts), hook, ...waiting);
      },
      onCompact: () => {
        compacted = true;
      },
      steer: (send) => {
        bench.steer = send;
      },
      stops: [clock.signal, bench.halt.signal, request.kill],
    });
    if (bench.note === null) end.abort();
    await bench.practising;
    await closing();
    return await finishSession(bench, sat, clock, turns.length + offset, persistence !== undefined);
  } catch (error) {
    await closing();
    throw error;
  } finally {
    clock.close();
  }
}

async function finishSession(
  bench: Bench,
  sat: AgentRun,
  clock: BuildClock,
  turns: number,
  resumable: boolean,
): Promise<Built> {
  const { request } = bench;
  const { log, limits } = request;
  const crash = (sat.cut ? null : sat.thrown) ?? bench.fatal?.message ?? sat.crash;
  const ending = (): Built["ended"] =>
    bench.fatal !== null
      ? "crashed"
      : bench.note !== null
        ? "finished"
        : request.kill?.aborted === true
          ? "killed"
          : clock.signal.aborted
            ? "wall"
            : crash !== null
              ? "crashed"
              : turns >= limits.turns
                ? "turns"
                : "stopped";
  const leftOpen = (ended: Built["ended"]): Built | null => {
    if (!resumable || !["crashed", "killed", "stopped"].includes(ended)) return null;
    if (crash !== null) throw bench.fatal ?? new Error(crash);
    return { harness: null, dir: null, changed: false, ended };
  };
  const open = leftOpen(ending());
  if (open !== null) return open;
  let frozen: HarnessSnapshot | null;
  let broken: string | null = null;
  try {
    frozen = await snapshot(bench, abortSignals(clock.signal, bench.halt.signal, request.kill));
  } catch (error) {
    broken = errorMessage(error);
    frozen = await practisedSnapshot(
      request.states,
      lastPractice(readCompact(log, TRACE_KINDS), request.id).digest,
    );
  } finally {
    clock.close();
  }
  const ended = resumable && broken !== null && request.kill?.aborted === true ? "killed" : ending();
  const cut = leftOpen(ended);
  if (cut !== null) return cut;
  if (bench.tree !== null) dropUnlinked(request.states, bench.tree.dir);
  const changed = frozen !== null && frozen.harness.digest !== bench.parent;
  if (frozen !== null && changed) {
    append(log, "harness.version", {
      version: frozen.harness.digest,
      parent: bench.parent,
      session: request.id,
      note: bench.note,
    });
  }
  if (INTERRUPTED.has(ended)) await keepPractised(log, request.id, request.states);
  append(log, BUILD_FINISHED, {
    session: request.id,
    ended,
    harness: frozen?.harness.digest ?? null,
    changed,
    broken,
    crash,
    ...sat.spent,
    turns,
    practiceSolves: bench.spent,
    faultyChecks: [...bench.faulty],
    reviewFaults: bench.faults,
    ...keyIfDefined("environmentNotes", bench.environmentNotes),
    seconds: (performance.now() - clock.began) / 1000,
  });
  if (bench.fatal !== null) throw bench.fatal;
  return {
    harness: frozen?.harness.digest ?? null,
    dir: changed ? (frozen?.dir ?? null) : null,
    changed,
    ended,
  };
}

interface Left {
  readonly kept: { readonly dir: string; readonly digest: string } | null;
  readonly broken: string | null;
}

async function left(
  events: readonly LogEvent[],
  request: BuildRequest,
  parent: string,
): Promise<Left | undefined> {
  const started = eventsOf(events, BUILD_STARTED).find(({ event }) => event.data.session === request.id)
    ?.event.data;
  const finished = eventsOf(events, BUILD_FINISHED).findLast(({ event }) => event.data.session === request.id)
    ?.event.data;
  if (started === undefined) return undefined;
  if (started.parent !== parent) {
    throw new Error(`session ${request.id} started from another harness than ${request.parent}`);
  }
  const why = spent(events, request.id);
  if (why !== null) throw new Error(why);
  const broken = asString(finished?.broken);
  if (finished?.changed !== true || !isString(finished.harness)) return { kept: null, broken };
  const dir = join(request.states, finished.harness);
  if ((await openHarness(dir)).digest !== finished.harness) {
    throw new Error(`${dir} is not the harness session ${request.id} froze`);
  }
  return { kept: { dir, digest: finished.harness }, broken };
}

export async function sessionOnce(
  request: BuildRequest,
  builder?: (request: BuildRequest) => Promise<Built>,
): Promise<Left> {
  const parent = (await openHarness(request.parent)).digest;
  const existing = await left(readCompact(request.log, TRACE_KINDS), request, parent);
  if (existing !== undefined) return existing;
  await (builder ?? build)(request);
  const built = await left(readCompact(request.log, TRACE_KINDS), request, parent);
  if (built === undefined) throw new Error(`session ${request.id} ran and left no record in the log`);
  return built;
}

export async function build(request: BuildRequest): Promise<Built> {
  const scratch = sessionDirs(request.log, request.id);
  const release = await claimRoot(scratch.root);
  const root = join(dirname(request.log), "builder-work");
  try {
    const durable = request.campaign !== undefined && !servedByAntigravity(request.model.provider);
    const dirs = {
      ...scratch,
      ...(durable
        ? {
            root,
            home: join(root, "home"),
            staged: join(root, "staged"),
            store: join(dirname(request.log), "builder-pi"),
          }
        : {}),
    };
    endHolders(root);
    if (
      durable &&
      lstatSync(dirs.home, { throwIfNoEntry: false })?.isDirectory() !== true &&
      readCompact(request.log, TRACE_KINDS).some(({ kind }) => kind === BUILD_STARTED)
    ) {
      throw new Error("The recorded Builder workspace is missing.");
    }
    const sandbox: CommandSandbox = {
      base: await sandboxBase(
        dirs,
        { repoRoot: request.repoRoot, otherTrees: [...(request.otherTrees ?? []), dirname(request.log)] },
        "a Builder",
      ),
      dirs,
      toolTree: join(dirs.home, HOME_TOOL_TREE),
      limits: request.limits,
    };
    const network = await networkReach(sandbox);
    const env = sandboxedEnv(sandbox);
    try {
      return await session(request, dirs, (bench) => sandboxedTools(bench, sandbox, network), env);
    } finally {
      await env.cleanup(BACKGROUND_CONTEXT).catch(() => undefined);
    }
  } finally {
    endHolders(root);
    await release();
  }
}
