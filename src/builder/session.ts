import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Api, AssistantMessage, Model, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import { conditionsOf, type Limits } from "../kernel/condition.ts";
import { type Contract, publicContract } from "../kernel/contract.ts";
import { append, CALL_KINDS, eventsOf, isReferenceChange, read, TRACE_KINDS } from "../kernel/log.ts";
import type { LogEvent } from "../kernel/log.ts";
import { billedParts, priceKey } from "../kernel/meter.ts";
import { checkCouldNotRun, type Ending } from "../kernel/solve.ts";
import { type Cap, INTERRUPTED } from "../kernel/reports.ts";
import { ownedBy } from "../kernel/trace.ts";
import { ended as endedSolves, practiceRan, solvesIn } from "../kernel/solves.ts";
import { taskStates } from "../kernel/task.ts";
import { TOOL_TREE_DIR } from "../meta/bundle-layout.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  replaceFile,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { asNumber, asRecord, asString, isString } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { basename, dirname, join, relative } from "../meta/path.ts";
import { errorMessage } from "../meta/runtime-values.ts";
import { tavilySearchTools } from "../tools/web-search.ts";
import type { AuditFinding } from "../audit/auditor.ts";
import { networkReach, sandboxBase, solveDirs } from "../tools/command.ts";
import type { CommandSandbox, SolveDirs } from "../tools/command.ts";
import type { PublicResource } from "../tools/answer.ts";
import { sandboxedEnv } from "../tools/env.ts";
import { openHarness } from "../harness/open.ts";
import { opened as openedInput, type PublicTask, publicView, taskFiles } from "../solver/prompt.ts";
import { HARNESS_ACCOUNT } from "../harness/starter.ts";
import { solve, type SolveRequest } from "../solver/run.ts";
import { servedByAntigravity } from "../agent/backends/antigravity-auth.ts";
import { type AgentRun, type AgentSpec, type AgentTool, runAgent, sessionClock } from "../agent/session.ts";
import { HOST_SOLVE_ISOLATION_PROFILE_ID } from "../sandbox/base.ts";
import { claimRoot, endHolders } from "../sandbox/sandbox-root.ts";
import { budgetLeft, openingOf } from "../campaign/opening.ts";
import { campaignOf } from "../campaign/summary.ts";
import {
  comparisonProgramUsage,
  copyHarness,
  dropUnlinked,
  harnessNow,
  type HarnessSnapshot,
  HOME_TOOL_TREE,
  seedSavedHarnesses,
  snapshot,
} from "./store.ts";
import { retainTextHeadTail } from "../../vendor/claude-mem/text-truncation.ts";
import {
  continuation,
  firstMessage,
  formatComparisonHistory,
  formatPracticeFailures,
  formatSessionStart,
  MODE_PROMPTS,
  systemPrompt,
  usedLine,
} from "./prompt.ts";
import type { Solver, Used } from "./prompt.ts";
import {
  type Bench,
  COMPACTED_OPENING_CUE,
  endingWith,
  finishTool,
  hasPractice,
  listedPractice,
  practiceLeft,
  practiceTool,
  sandboxedTools,
  traceTool,
} from "./tools.ts";

const BUILD_FINISHED = "build.finished";

const BUILD_STARTED = "build.started";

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
  readonly memory: string;
  readonly tasks: readonly PracticeTask[];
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
  readonly packRoots?: readonly string[] | undefined;
  readonly practise: (
    task: PracticeTask,
    harness: string,
    digest: string,
    kill: AbortSignal,
  ) => Promise<Practised>;
  readonly auditor?:
    | ((solve: string, task: PracticeTask, kill: AbortSignal) => Promise<AuditFinding>)
    | undefined;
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

const ENDINGS = ["finished", "killed", "wall", "crashed", "turns"] as const;

export async function practised(request: SolveRequest): Promise<Practised> {
  const ending = await solve(request);
  const events = read(request.log, TRACE_KINDS);
  const last = endedSolves(solvesIn(events).filter(({ id }) => id.startsWith(`${request.id}-`))).at(-1);
  const named = conditionsOf(events).get(request.condition)?.harness;
  const opened = last?.end.harness;
  if (named !== undefined && isString(opened) && opened !== named) {
    throw new Error(`solve ${last?.id ?? ""} opened harness ${opened} under a condition that names ${named}`);
  }
  return { solve: last?.id ?? request.id, ending };
}

async function lastPractice(events: readonly LogEvent[], id: string, states: string) {
  const mine = events.filter(ownedBy(events, id));
  const runs = practiceRan(mine);
  const earlierHarnesses = new Set(
    events.flatMap(({ kind, data }) =>
      kind === BUILD_STARTED ? [data.parent] : isReferenceChange(kind) ? [data.harness] : [],
    ),
  );
  const since = mine.findLastIndex(({ kind }) => kind === "build.checkpoint");
  const last = runs.findLast(({ under }) => !earlierHarnesses.has(under.harness));
  if (last === undefined) return { runs, opened: null };
  const digest = last.under.harness;
  const dir = join(states, digest);
  const harness = await openHarness(dir).catch(() => null);
  const opened = harness?.digest === digest ? { dir, harness } : null;
  const kept =
    last.started <= since ||
    mine.some(({ kind, data }) => kind === "build.checkpoint" && data.harness === digest);
  return { runs, opened, kept };
}

export async function keepPractised(log: string, id: string, states: string): Promise<void> {
  const { opened, kept } = await lastPractice(read(log, TRACE_KINDS), id, states);
  if (opened !== null && !kept)
    append(log, "build.checkpoint", { session: id, harness: opened.harness.digest });
}

export const MEMORY_FILE = "MEMORY.md";
export const MEMORY_LIMIT = 10_000;

function boundedNote(text: string): string {
  if (text.length <= MEMORY_LIMIT) return text;
  const room = MEMORY_LIMIT - 40;
  const { head, tail } = retainTextHeadTail(text, (room * 2) / 3, room / 3);
  return `${head}\n[${String(text.length - head.length - tail.length)} characters cut here]\n${tail}`;
}

export function keepMemory(home: string, root: string, id: string): void {
  try {
    const file = join(home, MEMORY_FILE);
    const target = join(root, id);
    if (existsSync(target) || lstatSync(file, { throwIfNoEntry: false })?.isFile() !== true) return;
    const text = readFileSync(file, "utf8").trim();
    if (text === "") return;
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, MEMORY_FILE), `${boundedNote(text)}\n`);
  } catch {
    // Ignore note persistence failures so a round is never aborted over optional memory.
  }
}

export function keepCutNotes(log: string, id: string): void {
  keepMemory(sessionDirs(log, id).home, join(dirname(log), "memory"), id);
}

function swapDirectory(target: string, next: string, old: string): void {
  if (existsSync(target)) renameSync(target, old);
  rmSync(target, { force: true });
  renameSync(next, target);
  rmSync(old, { recursive: true, force: true });
}

function linkPublicEntry(home: string, name: string, target: string): void {
  const [link, rel] = [join(home, name), relative(home, target)];
  if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() === true && readlinkSync(link) === rel) {
    return;
  }
  rmSync(link, { recursive: true, force: true });
  symlinkSync(rel, link);
}

function writePracticeTree(into: string, tasks: readonly PracticeTask[]): void {
  mkdirSync(into, { recursive: true });
  for (const { task } of tasks) {
    const slug = task.taskId.replaceAll(/[^A-Za-z0-9._-]+/gu, "-");
    const files = taskFiles(task.publicInput);
    const shown =
      files.size === 0
        ? task
        : { ...task, publicInput: openedInput(task.publicInput, `practice/${slug}/files`) };
    writeFileSync(join(into, `${slug}.json`), `${capturedJsonStringify(publicView(shown), null, 2)}\n`);
    for (const [path, bytes] of files) {
      const dest = join(into, slug, "files", path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bytes);
    }
  }
}

export function layPractice(
  home: string,
  tasks: readonly PracticeTask[],
  options?: { readonly staged?: string | undefined; readonly contract?: Contract | undefined },
): void {
  const { staged, contract } = options ?? {};
  if (staged !== undefined) {
    const [folder, next, old] = [
      join(staged, "public"),
      join(staged, ".public-next"),
      join(staged, ".public-old"),
    ];
    for (const path of [next, old]) rmSync(path, { recursive: true, force: true });
    writePracticeTree(join(next, "practice"), tasks);
    if (contract !== undefined) {
      writeFileSync(
        join(next, "contract.json"),
        `${capturedJsonStringify(publicContract(contract), null, 2)}\n`,
      );
    }
    swapDirectory(folder, next, old);
    linkPublicEntry(home, "practice", join(folder, "practice"));
    if (contract !== undefined) linkPublicEntry(home, "contract.json", join(folder, "contract.json"));
    return;
  }
  const [folder, next, old] = [
    join(home, "practice"),
    join(home, ".practice-next"),
    join(home, ".practice-old"),
  ];
  for (const path of [next, old]) rmSync(path, { recursive: true, force: true });
  writePracticeTree(next, tasks);
  swapDirectory(folder, next, old);
  if (contract !== undefined) {
    replaceFile(join(home, "contract.json"), `${capturedJsonStringify(publicContract(contract), null, 2)}\n`);
  }
}

async function makeBench(request: BuildRequest, parent: string, began: number, home = "", staged?: string) {
  const reference = { dir: request.reference, harness: await openHarness(request.reference) };
  const clock = sessionClock(began, request.limits.wallSeconds);
  const [halt, end] = [new AbortController(), new AbortController()];
  const early: string[] = [];
  const bench: Bench = {
    request,
    modePrompts: MODE_PROMPTS[request.campaign === undefined ? "host" : "builder"],
    tasks: request.tasks,
    reference,
    home,
    ...keyIfDefined("staged", staged),
    parent,
    tree: null,
    opened: null,
    shown: new Map(),
    spent: 0,
    faulty: new Set(),
    faults: [],
    halt,
    kill: AbortSignal.any([
      clock.signal,
      halt.signal,
      end.signal,
      ...(request.kill === undefined ? [] : [request.kill]),
    ]),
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
  dirs: Pick<SolveDirs, "home" | "host"> & { readonly staged?: string | undefined; readonly store?: string },
  walled: (bench: Bench) => AgentTool[],
  env?: ExecutionEnv,
): Promise<Built> {
  const { log, model } = request;
  const searchTools = tavilySearchTools(model.provider, request.externalWebSearch);
  const began = performance.now();
  const parent = await openHarness(request.parent);
  const { store } = dirs;
  const before = read(log, (kind) => CALL_KINDS.has(kind) && kind !== "build.call");
  const prior = before.find(({ kind }) => kind === BUILD_STARTED)?.data;
  if (
    prior !== undefined &&
    (store === undefined ||
      prior.durable !== true ||
      prior.session !== request.id ||
      prior.parent !== parent.digest ||
      prior.model !== priceKey(model) ||
      prior.effort !== request.effort ||
      before.some(({ kind }) => kind === BUILD_FINISHED))
  ) {
    throw new Error("This campaign already opened its Builder conversation. The host cannot start another.");
  }
  const states = taskStates(before);
  const exam = request.tasks.find(({ version }) => states.get(version) !== "released");
  if (exam !== undefined) {
    throw new Error(
      `task ${exam.task.taskId} is ${states.get(exam.version) ?? "not proposed"}, and a Builder practises on released tasks only`,
    );
  }
  const { limits } = request;
  if (prior === undefined) {
    copyHarness(request.parent, join(dirs.home, "harness"));
    writeFileSync(
      join(dirs.home, "resources.json"),
      `${capturedJsonStringify(request.resources, null, 2)}\n`,
    );
    writeFileSync(join(dirs.home, "HARNESS.md"), HARNESS_ACCOUNT);
    seedSavedHarnesses(dirs.home, request.states, before, parent.digest);
  }
  layPractice(dirs.home, request.tasks, { staged: dirs.staged, contract: request.contract });
  const { practiceSolves, ...sessionLimits } = limits;
  const openingBudget = openingOf(before)?.budget;
  const boundedByBudget =
    request.campaign !== undefined && openingBudget !== null && openingBudget !== undefined;
  if (prior === undefined)
    append(log, BUILD_STARTED, {
      ...keyIfDefined("durable", store === undefined ? undefined : true),
      session: request.id,
      parent: parent.digest,
      tasks: request.tasks.map(({ version }) => version),
      model: priceKey(model),
      effort: request.effort,
      limits: {
        ...sessionLimits,
        ...keyIfDefined("practiceSolves", boundedByBudget ? undefined : practiceSolves),
      },
    });
  const last = before.findLast(
    ({ kind, data }) => (kind === "build.turn" || kind === "build.call") && data.activeSeconds !== undefined,
  )?.data;
  const since = began - 1000 * (asNumber(last?.activeSeconds) ?? 0);
  const active = await makeBench(request, parent.digest, since, dirs.home, dirs.staged);
  const persistence =
    store === undefined
      ? undefined
      : { dir: store, offset: asNumber(last?.turn) ?? 0, elapsed: active.clock.seconds };
  if (last?.tool === "finish" && last.isError === false) {
    const args = asRecord(last.args);
    active.bench.note = asString(args?.note)?.trim() ?? null;
    const notes = args?.environment_notes;
    if (Array.isArray(notes) && notes.length > 0 && notes.every(isString))
      active.bench.environmentNotes = notes;
  }
  if (prior !== undefined) {
    const { runs, opened } = await lastPractice(before, request.id, request.states);
    active.bench.opened = opened;
    active.bench.spent = runs.length;
    for (const { ending, under } of runs) if (checkCouldNotRun(ending)) active.bench.faulty.add(under.task);
  }
  return await converse(active, dirs.host, persistence, (b) => [...walled(b), ...searchTools], env);
}

export function writeOpening(home: string, content: string): void {
  if (home !== "") replaceFile(join(home, "opening.md"), `${content}\n`);
}

export function openingFor(bench: Bench): string {
  const { request } = bench;
  const recorded = read(request.log, CALL_KINDS);
  const campaign = campaignOf(recorded);
  const began = eventsOf(recorded, BUILD_STARTED).findLast(
    ({ event: { data } }) => data.session === request.id,
  )?.index;
  const moved =
    began !== undefined && recorded.slice(began).some(({ kind }) => isReferenceChange(kind))
      ? " The reference harness has changed since this conversation began."
      : "";
  const comparedSteps = campaign.steps.flatMap((step) =>
    step.step === "comparison" && step.tally !== null ? [step] : [],
  );
  const withCalls = comparedSteps.some(({ fresh }) => existsSync(join(request.states, fresh, TOOL_TREE_DIR)))
    ? read(request.log, (kind) => kind.endsWith(".turn") || (kind.endsWith(".call") && kind !== "solve.call"))
    : null;
  const comparisonUsage =
    withCalls === null
      ? undefined
      : new Map(
          comparedSteps.flatMap(({ id, fresh }) => {
            const line = comparisonProgramUsage(withCalls, id, fresh, request.states);
            return line === null ? [] : [[id, line] as const];
          }),
        );
  return firstMessage(
    request.contract,
    listedPractice(
      recorded,
      bench.tasks,
      { parent: bench.parent, reference: bench.reference.harness.digest },
      request.contract,
    ),
    {
      ...request.limits,
      practiceSolves: practiceLeft(bench, recorded),
      ...(request.campaign !== undefined && budgetLeft(recorded) !== null ? { sharedBudget: true } : {}),
      solver: request.solver,
      solve: request.solve,
    },
    {
      start: `${formatSessionStart(campaign, bench.parent)}${moved}`,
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

export async function building(request: BuildRequest) {
  const parent = await openHarness(request.parent);
  const { bench, clock } = await makeBench(request, parent.digest, 0);
  clock.close();
  const campaign = request.campaign?.(bench);
  const first = openingFor(bench);
  const dirs = sessionDirs(request.log, request.id);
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
    opening: joinSections(first, campaign?.hook()),
    tools: tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
    nudge: continuation(
      { turns: 0, seconds: 0, practiceLeft: request.limits.practiceSolves, practised: null },
      request.limits,
      parent.digest,
      bench.modePrompts,
      "uncounted",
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
  const opening = () => openingFor(bench);
  const campaign = request.campaign?.(bench);
  const first = opening();
  const turns: AssistantMessage[] = [];
  const offset = persistence?.offset ?? 0;
  const used = async (moment: "during-tools" | "between-turns" = "between-turns"): Promise<Used> => {
    const events = request.cap === undefined && campaign === undefined ? [] : read(log, CALL_KINDS);
    const remaining = campaign === undefined ? null : budgetLeft(events);
    const working = await openHarness(join(bench.home, "harness")).then(
      ({ digest }) => digest,
      () => null,
    );
    return {
      turns: offset + turns.length - (moment === "during-tools" ? 1 : 0),
      seconds: clock.seconds(),
      practiceLeft: practiceLeft(bench, events),
      practised: working !== null && hasPractice(bench, read(log, TRACE_KINDS), working) ? working : null,
      ...keyIfDefined("dollarsLeft", remaining === null ? undefined : Math.max(0, remaining.dollars)),
      ...keyIfDefined("reserve", remaining === null ? undefined : remaining.reserve),
    };
  };
  let footerSent = false;
  let compacted = false;
  const footer = async (name: string) => {
    if (footerSent && name !== "compare") return "";
    footerSent = true;
    const hook = compacted ? campaign?.hook(true) : undefined;
    const cue = compacted
      ? `\n\n${COMPACTED_OPENING_CUE}\n\n${joinSections(campaign === undefined ? first : opening(), hook)}`
      : "";
    compacted = false;
    return `${usedLine(await used("during-tools"), limits)}${cue}`;
  };
  const tools = builderTools(bench, sandboxed(bench), campaign).map((each) =>
    endingWith(each, () => footer(each.name)),
  );
  const halted = () => {
    campaign?.halts?.();
    if (
      campaign === undefined &&
      request.cap !== undefined &&
      billedParts(read(log, CALL_KINDS), request.id).session >= request.cap.dollars
    ) {
      bench.halt.abort();
    }
    if (bench.halt.signal.aborted) throw new Error("The session has ended at a bound.");
  };
  const started = bench.note === null ? ((await campaign?.start?.()) ?? "") : "";
  const fullOpening = joinSections(first, started, campaign?.hook());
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
        : `Continue in the same workspace. Read opening.md for the current campaign state.\n${usedLine(await used(), limits)}`,
    tools,
    ...keyIfDefined("env", env),
    toolTree: join(bench.home, HOME_TOOL_TREE),
    toolCliStaging: bench.staged,
    trace: { log, of: "build" },
    before: halted,
    afterTools: async () => (early.length === 0 ? null : early.splice(0).join("\n\n")),
    waitForProvider: campaign?.waitForProvider,
    turns,
    most: limits.turns - offset,
    over: () => bench.note !== null || bench.fatal !== null,
    next: async () => {
      await bench.practising;
      const hook = campaign?.hook(true) ?? "";
      const harness = await harnessNow(bench);
      const practice =
        isString(harness) && hasPractice(bench, read(log, TRACE_KINDS), harness) ? "counted" : "uncounted";
      return joinSections(
        continuation(await used(), limits, harness, bench.modePrompts, practice),
        hook,
        ...early.splice(0),
      );
    },
    onTurn: () => {
      footerSent = false;
    },
    onCompact: () => {
      compacted = true;
    },
    steer: (send) => {
      bench.steer = send;
    },
    stops: [clock.signal, bench.halt.signal, request.kill],
  });
  try {
    if (bench.note === null) end.abort();
    await bench.practising;
    await clock.within(async () => {
      await campaign?.closing?.();
    });
    return await finishSession(bench, sat, clock, turns.length + offset, persistence !== undefined);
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
  const ending = (): Built["ended"] => {
    const by: Record<(typeof ENDINGS)[number], boolean> = {
      finished: bench.note !== null,
      killed: request.kill?.aborted === true,
      wall: clock.signal.aborted,
      crashed: crash !== null,
      turns: turns >= limits.turns,
    };
    return bench.fatal === null ? (ENDINGS.find((reason) => by[reason]) ?? "stopped") : "crashed";
  };
  const leftOpen = (ended: Built["ended"]): Built | null => {
    if (!resumable || (ended !== "crashed" && ended !== "killed" && ended !== "stopped")) return null;
    if (bench.fatal !== null) throw bench.fatal;
    if (crash !== null) throw new Error(crash);
    return { harness: null, dir: null, changed: false, ended };
  };
  const open = leftOpen(ending());
  if (open !== null) return open;
  let frozen: HarnessSnapshot | null;
  let broken: string | null = null;
  const stopSnapshot = AbortSignal.any([
    clock.signal,
    bench.halt.signal,
    ...(request.kill === undefined ? [] : [request.kill]),
  ]);
  try {
    frozen = await snapshot(bench, true, stopSnapshot);
  } catch (error) {
    broken = errorMessage(error);
    frozen = bench.opened;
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
  keepMemory(bench.home, request.memory, request.id);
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

export function spent(events: readonly LogEvent[], id: string): string | null {
  const mine = events.filter(({ data }) => data.session === id);
  if (!mine.some(({ kind }) => kind === BUILD_STARTED)) return null;
  const ended = mine.findLast(({ kind }) => kind === BUILD_FINISHED)?.data.ended;
  if (ended === undefined) {
    return `session ${id} started and never finished; a round does not run a second session under one id`;
  }
  return INTERRUPTED.has(ended)
    ? `session ${id} ${ended === "killed" ? "was killed" : "crashed"}, so what it froze is not compared`
    : null;
}

async function left(events: readonly LogEvent[], request: BuildRequest, parent: string) {
  const mine = events.filter(({ data }) => data.session === request.id);
  const started = mine.find(({ kind }) => kind === BUILD_STARTED)?.data;
  const finished = mine.findLast(({ kind }) => kind === BUILD_FINISHED)?.data;
  if (started === undefined) return;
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
) {
  const parent = (await openHarness(request.parent)).digest;
  if ((await left(read(request.log, TRACE_KINDS), request, parent)) === undefined) {
    await (builder ?? build)(request);
  }
  const built = await left(read(request.log, TRACE_KINDS), request, parent);
  if (built === undefined) throw new Error(`session ${request.id} ran and left no record in the log`);
  return built;
}

export function sessionDirs(log: string, id: string): SolveDirs {
  return solveDirs(`build-${basename(dirname(log))}-${id}`);
}

export async function build(request: BuildRequest): Promise<Built> {
  const scratch = sessionDirs(request.log, request.id);
  const release = await claimRoot(scratch.root);
  const root = join(dirname(request.log), "builder-work");
  try {
    const dirs =
      request.campaign === undefined || servedByAntigravity(request.model.provider)
        ? scratch
        : {
            ...scratch,
            root,
            home: join(root, "home"),
            staged: join(root, "staged"),
            store: join(dirname(request.log), "builder-pi"),
          };
    if (dirs !== scratch) endHolders(root);
    if (
      dirs !== scratch &&
      lstatSync(dirs.home, { throwIfNoEntry: false })?.isDirectory() !== true &&
      read(request.log, TRACE_KINDS).some(({ kind }) => kind === BUILD_STARTED)
    ) {
      throw new Error("The recorded Builder workspace is missing.");
    }
    const sandbox: CommandSandbox = {
      base: await sandboxBase(
        dirs,
        { repoRoot: request.repoRoot, otherTrees: request.otherTrees, packRoots: request.packRoots },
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
    if (request.campaign !== undefined) endHolders(root);
    await release();
  }
}
