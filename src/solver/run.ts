import type { Limits } from "../kernel/solves.ts";
import { claimRoot, solveDirs } from "../sandbox/policy.ts";
import type { Api, AssistantMessage, Model, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { answerFormatFault, type Contract, isWorkspaceContract } from "../kernel/contract.ts";
import { type AnswerFile, keepAnswerFiles } from "../kernel/answer-files.ts";
import { append, CALL_KINDS, type LogEvent, readCompact } from "../kernel/log.ts";
import { NOTHING_SPENT, priceKey } from "../kernel/meter.ts";
import {
  Cancellation,
  checkCouldNotRun,
  type Ending,
  isBareProviderLimit,
  nonRetryableProvider,
  resetOf,
  unanswered,
} from "../kernel/solve.ts";
import { sameServedModel } from "../kernel/trace.ts";
import type { Task, Verifier } from "../kernel/verify.ts";
import { clockText } from "../meta/text.ts";
import {
  asRecord,
  asStrings,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
  numberOf,
} from "../meta/json-shape.ts";
import { availableParallelism, loadavg } from "../meta/os.ts";
import { errorMessage } from "../meta/process.ts";
import { join } from "../meta/path.ts";
import { type AgentRun, type AgentTool, runAgent } from "../agent/session.ts";
import {
  codingTools,
  openDesk,
  type PublicResource,
  selectedCodingTools,
  submitTool,
  tavilySearchTools,
  withLine,
} from "../tools/answer.ts";
import { sandboxedEnv } from "../tools/env.ts";
import { solveHooks } from "../tools/hooks.ts";
import {
  type CommandSandbox,
  networkReach,
  type NetworkReach,
  sandboxBase,
  type SolveClock,
  solverSandbox,
  usedSeconds,
} from "../tools/command.ts";
import { type Harness, harnessCapabilities, openHarness } from "../harness/programs.ts";
import { materializeToolchain } from "../harness/setup.ts";
import { statEntries, treeStamp } from "../meta/digest.ts";
import { firstTurn, NUDGE, openedWith, seededDigests, seedHome, systemPrompt } from "./prompt.ts";

export interface SolveRequest {
  readonly id: string;
  readonly condition: string;
  readonly task: Task;
  readonly contract: Contract;
  readonly harness: string;
  readonly resources: readonly PublicResource[];
  readonly model: Model<Api>;
  readonly effort: ThinkingLevel;
  readonly limits: Limits;
  readonly models: (home: string, shutdown: AbortSignal, cwd?: string) => Models;
  readonly verify: Verifier;
  readonly log: string;
  readonly repoRoot: string;
  readonly externalWebSearch?: boolean | undefined;
  readonly otherTrees?: readonly string[] | undefined;
  readonly packRoots?: readonly string[] | undefined;
  readonly toolBuild?: { readonly dir: string; readonly outputDigest: string } | undefined;
  readonly comparison?: string;
  readonly kill?: AbortSignal;
}

export interface DeadlineClock {
  readonly now: () => number;
  readonly after: (ms: number, onExpire: () => void) => () => void;
}

export interface SolveRun {
  readonly crash: string | null;
  readonly broken: string | null;
  readonly harness: string | null;
  readonly turns: readonly AssistantMessage[];
  readonly prompts: number;
  readonly submitted: JsonValue | undefined;
  readonly files?: readonly AnswerFile[];
  readonly flagged: string | undefined;
  readonly wallEnded: boolean;
  readonly silentSeconds: number | null;
  readonly turnsEnded: boolean;
  readonly moved: boolean;
  readonly movedReason?: string | undefined;
  readonly homeBytes: number | null;
  readonly network?: NetworkReach;
  readonly hooks?: JsonObject;
}

const RERUNS = 3;
export async function waiting(
  ms: number,
  kill?: AbortSignal,
  wait?: (ms: number) => Promise<void>,
): Promise<void> {
  if (kill?.aborted === true) return;
  const stopped = Promise.withResolvers<void>();
  const abort = () => stopped.resolve();
  kill?.addEventListener("abort", abort);
  const timer = wait === undefined ? setTimeout(abort, ms) : undefined;
  try {
    await Promise.race([wait?.(ms) ?? stopped.promise, stopped.promise]);
  } finally {
    clearTimeout(timer);
    kill?.removeEventListener("abort", abort);
  }
}

const RESET_SLACK_MS = 60_000;
const BARE_LIMIT_WAITS = [5 * 60_000, 10 * 60_000, 20 * 60_000] as const;

const isEstimatedWait = ({ kind, data }: LogEvent): boolean =>
  kind === "campaign.waited" && data.for === "provider" && data.estimated === true;
const answeredAgain = (event: LogEvent): boolean => {
  const { kind, data } = event;
  return (
    (kind === "campaign.waited" && data.for === "provider" && !isEstimatedWait(event)) ||
    kind === "campaign.ended" ||
    kind === "exam.drafted" ||
    kind === "comparison.reported" ||
    (kind === "referee.draft" && data.verdict !== "skipped") ||
    (kind === "solve.finished" && asRecord(data.ending)?.outcome !== "non-result") ||
    numberOf(data.billed) > 0 ||
    numberOf(asRecord(data.usage)?.totalTokens) > 0
  );
};

function consecutiveBareWaits(log: string): number {
  const events = readCompact(log, CALL_KINDS);
  return events.slice(events.findLastIndex(answeredAgain) + 1).filter(isEstimatedWait).length;
}

export type WaitingSeat = Partial<Readonly<Record<"solve" | "referee" | "exam" | "build", string>>>;

export async function waitOut(
  log: string,
  cause: unknown,
  wait?: (ms: number) => Promise<void>,
  now = new Date(),
  { kill, ...owner }: WaitingSeat & { readonly kill?: AbortSignal } = {},
): Promise<boolean> {
  const text = errorMessage(cause);
  const stopped = () => kill?.aborted === true;
  const reset = resetOf(text, now);
  const bare = reset === null && isBareProviderLimit(text);
  const bareAttempt = consecutiveBareWaits(log);
  const bareMs = bare ? BARE_LIMIT_WAITS[bareAttempt] : undefined;
  const until = bareMs === undefined ? reset : new Date(now.getTime() + bareMs);
  if (until === null) return false;
  const ms = bareMs ?? until.getTime() - now.getTime() + RESET_SLACK_MS;
  if (until.getTime() + RESET_SLACK_MS <= now.getTime() || stopped()) return false;
  console.log(
    bareMs === undefined
      ? `the provider's limit resets at ${until.toISOString()}: the campaign waits for it, then goes on`
      : `the provider reported a limit with no reset time: waiting ${String(Math.round(ms / 60_000))}m before retrying (estimated ${String(bareAttempt + 1)}/${String(BARE_LIMIT_WAITS.length)})`,
  );
  append(log, "campaign.waited", {
    for: "provider",
    until: until.toISOString(),
    ms,
    ...(bareMs === undefined ? {} : { estimated: true }),
    ...owner,
  });
  await waiting(ms, kill, wait);
  return !stopped();
}

export async function rested(
  reason: string,
  reruns: number,
  kill?: AbortSignal,
  wait?: (ms: number) => Promise<void>,
): Promise<boolean> {
  if (reruns >= RERUNS || nonRetryableProvider(reason)) return false;
  await waiting(30_000 * 2 ** reruns, kill, wait);
  return kill?.aborted !== true;
}

export async function solve(request: SolveRequest, wait?: (ms: number) => Promise<void>): Promise<Ending> {
  const searchTools = tavilySearchTools(request.model.provider, request.externalWebSearch);
  for (let attempt = 1, reruns = 0; ; attempt++) {
    const attemptId = `${request.id}-${String(attempt)}`;
    const ending = await attemptSolve(request, attemptId, searchTools);
    const solveSide = ending.outcome === "non-result" && !checkCouldNotRun(ending);
    if (!solveSide) return ending;
    if (
      ending.kind === "provider" &&
      (await waitOut(request.log, ending.reason, wait, new Date(), {
        ...keyIfDefined("kill", request.kill),
        solve: attemptId,
      }))
    )
      continue;
    if (!(await rested(ending.reason, reruns, request.kill, wait))) return ending;
    reruns += 1;
  }
}

const servedModels = (turns: readonly AssistantMessage[]): string[] => [
  ...new Set(
    turns.flatMap((turn) => [
      ...asStrings([turn.responseModel]),
      ...(turn.diagnostics ?? []).flatMap(({ details }) => asStrings(asRecord(details)?.models)),
    ]),
  ),
];

const RENAMING = new Set(["openrouter", "antigravity", "local"]);

const substitute = (turns: readonly AssistantMessage[], model: Model<Api>): string | undefined =>
  RENAMING.has(model.provider)
    ? undefined
    : servedModels(turns.filter(({ stopReason }) => stopReason !== "error")).find(
        (served) => !sameServedModel(served, model.id),
      );

async function attemptSolve(
  request: SolveRequest,
  id: string,
  searchTools: readonly AgentTool[],
): Promise<Ending> {
  const { log, model } = request;
  const started = performance.now();
  append(log, "solve.started", {
    solve: id,
    condition: request.condition,
    task: request.task.taskId,
    model: priceKey(model),
    effort: request.effort,
    limits: request.limits,
    load: loadavg(),
    cores: availableParallelism(),
    ...keyIfDefined("comparison", request.comparison),
  });
  const run = await executeSolve(request, id, searchTools);
  const seconds = (performance.now() - started) / 1000;
  const [ending] = await Promise.all([judge(request, id, run), run.released]);
  append(request.log, "solve.finished", {
    solve: id,
    ending,
    ...run.spent,
    prompts: run.prompts,
    responseModels: servedModels(run.turns),
    harness: run.harness,
    homeBytes: run.homeBytes,
    ...keyIfDefined("network", run.network),
    ...keyIfDefined("hooks", run.hooks),
    seconds,
    load: loadavg(),
  });
  if (ending.outcome === "non-result" && ending.kind === "verifier") {
    throw new Error(
      `the verifier could not decide ${request.task.taskId}, so the run stops: ${ending.reason}`,
    );
  }
  return ending;
}

class BrokenHarness extends Error {}
class BuildDrift extends Error {}
const rethrowAs =
  (Ctor: typeof BrokenHarness | typeof BuildDrift) =>
  (error: unknown): never => {
    throw new Ctor(errorMessage(error));
  };

async function openSolverRuntime(
  request: SolveRequest,
  harness: Harness,
  seat: Pick<CommandSandbox, "base" | "dirs"> & {
    readonly clock: SolveClock;
    readonly turns: readonly AssistantMessage[];
  },
) {
  const { base, dirs, clock, turns } = seat;
  const built = await materializeToolchain(harness.toolTree, {
    repoRoot: request.repoRoot,
    otherTrees: request.otherTrees,
    packRoots: request.packRoots,
    signal: request.kill,
  }).catch(rethrowAs(request.toolBuild !== undefined ? BuildDrift : BrokenHarness));
  if (
    request.toolBuild !== undefined &&
    (built.buildDir !== request.toolBuild.dir || built.outputDigest !== request.toolBuild.outputDigest)
  ) {
    throw new BuildDrift("toolchain build output changed after condition registration");
  }
  const sandbox = solverSandbox({
    base,
    dirs,
    toolTree: harness.toolTree,
    toolBuild: built.buildDir,
    limits: request.limits,
    clock,
  });
  const capabilities = harnessCapabilities(request.harness, harness, built.buildDir);
  const env: ExecutionEnv = sandboxedEnv(sandbox);
  const hooks = solveHooks({
    env,
    installed: capabilities.hooks,
    home: dirs.home,
    staged: dirs.staged,
    clock,
    turnsLeft: () => (request.limits.modelTurns ?? Number.POSITIVE_INFINITY) - turns.length,
  });
  return { built, sandbox, capabilities, env, hooks };
}

async function solverTools(
  request: SolveRequest,
  harness: Harness,
  seat: {
    readonly desk: ReturnType<typeof openDesk>;
    readonly sandbox: CommandSandbox;
    readonly hooks: ReturnType<typeof solveHooks>;
    readonly searchTools: readonly AgentTool[];
  },
): Promise<AgentTool[]> {
  const { desk, sandbox, hooks, searchTools } = seat;
  const workspace = isWorkspaceContract(request.contract);
  const digests = seededDigests(request.task.publicInput, request.resources, workspace);
  return await Promise.resolve()
    .then(() => [
      ...codingTools(sandbox, selectedCodingTools(harness.presets), harness.tools).map(hooks.watched),
      ...searchTools,
      submitTool(desk, request.contract, digests, hooks.beforeSubmit),
    ])
    .catch(rethrowAs(BrokenHarness));
}

async function executeSolve(
  request: SolveRequest,
  id: string,
  searchTools: readonly AgentTool[],
): Promise<SolveRun & { readonly spent: AgentRun["spent"]; readonly released: Promise<void> }> {
  const { limits } = request;
  const dirs = solveDirs(id);
  const desk = openDesk();
  const before = treeStamp(request.harness);
  const turns: AssistantMessage[] = [];
  let runtime: Awaited<ReturnType<typeof openSolverRuntime>> | undefined;
  let deadline: ReturnType<typeof startDeadline> | null = null;
  let spentOn: AgentRun["spent"] | null = null;
  let release: (() => Promise<void>) | null = null;
  let homeBytes: number | null;
  let released: Promise<void> = Promise.resolve();
  let digest: string | null = null;
  let crash: string | null = null;
  let broken: string | null = null;
  let buildMoved: string | null = null;
  let [network, prompts]: [NetworkReach | undefined, number] = [undefined, 0];
  try {
    release = await claimRoot(dirs.root);
    const base = await sandboxBase(
      dirs,
      { repoRoot: request.repoRoot, otherTrees: request.otherTrees, packRoots: request.packRoots },
      "a solve",
    );
    const seeded = seedHome(dirs.home, request.task, request.resources, request.contract.answerFormat);
    const clock: SolveClock = { started: null, seconds: limits.wallSeconds };
    const harness = await openHarness(request.harness).catch(rethrowAs(BrokenHarness));
    digest = harness.digest;
    runtime = await openSolverRuntime(request, harness, { base, dirs, clock, turns });
    const { built, sandbox, capabilities, env, hooks } = runtime;
    const workspace = isWorkspaceContract(request.contract);
    const defined = await solverTools(request, harness, { desk, sandbox, hooks, searchTools });
    network = await networkReach(sandbox, keyIfDefined("comparison", request.comparison));
    const prompt = systemPrompt({
      home: dirs.home,
      guide: harness.guide,
      wallSeconds: limits.wallSeconds,
      limits,
      ...seeded,
      capabilities,
      workspace,
      network,
    });
    prompts = 1;
    clock.started = performance.now();
    const timer = startDeadline(limits.wallSeconds);
    deadline = timer;
    const used = { clock, turns: () => turns.length, modelTurns: limits.modelTurns };
    const stops = [timer.signal, ...(request.kill === undefined ? [] : [request.kill])];
    const found = await hooks.start(withAbortSignal(AbortSignal.any(stops), BACKGROUND_CONTEXT));
    const run = await runAgent({
      models: request.models,
      home: join(dirs.host, "model"),
      cwd: dirs.home,
      id,
      model: request.model,
      effort: request.effort,
      system: prompt,
      opening: openedWith(firstTurn(request.task, request.resources, workspace), found),
      tools: defined.map((tool) => timed(tool, used)),
      env,
      toolTree: sandbox.dirs.overlay ?? sandbox.toolTree,
      toolCliStaging: dirs.staged,
      toolBuild: built.buildDir,
      trace: { log: request.log, of: "solve" },
      turns,
      most: limits.modelTurns,
      onTurn: timer.onTurn,
      onTool: timer.onTool,
      over: () =>
        desk.submitted !== undefined || (desk.flagged ?? substitute(turns, request.model)) !== undefined,
      next: async () => {
        if (prompts >= limits.turns) return null;
        prompts += 1;
        return NUDGE;
      },
      stops,
    });
    crash = run.thrown;
    spentOn = run.spent;
  } catch (error) {
    if (error instanceof BuildDrift) buildMoved = error.message;
    else if (error instanceof BrokenHarness) broken = error.message;
    else crash = errorMessage(error);
  } finally {
    deadline?.stop();
    await runtime?.env.cleanup(BACKGROUND_CONTEXT).catch(() => undefined);
    homeBytes = bytesUnder(dirs.home);
    if (release !== null) released = release();
  }
  return {
    crash,
    broken,
    harness: digest,
    turns,
    prompts,
    spent: spentOn ?? NOTHING_SPENT,
    submitted: desk.submitted,
    ...keyIfDefined("files", desk.files),
    flagged: desk.flagged,
    wallEnded: deadline?.signal.aborted === true,
    silentSeconds: deadline?.silentSeconds ?? null,
    turnsEnded: limits.modelTurns !== undefined && turns.length >= limits.modelTurns,
    moved: treeStamp(request.harness) !== before || buildMoved !== null,
    ...keyIfDefined("movedReason", buildMoved ?? undefined),
    homeBytes,
    ...keyIfDefined("network", network),
    ...keyIfDefined("hooks", runtime?.hooks.figures()),
    released,
  };
}

const PROCESS_CLOCK: DeadlineClock = {
  now: () => performance.now(),
  after: (ms, onExpire) => {
    const timer = setTimeout(onExpire, ms);
    return () => clearTimeout(timer);
  },
};

export function startDeadline(seconds: number, clock: DeadlineClock = PROCESS_CLOCK) {
  const controller = new AbortController();
  const due = clock.now() + seconds * 1000;
  let [lastActivity, running] = [clock.now(), 0];
  let silentSeconds: number | null = null;
  let cancel: (() => void) | null = null;
  const arm = () => {
    cancel = clock.after(due - clock.now(), () => {
      if (clock.now() < due) return arm();
      if (running <= 0) silentSeconds = (clock.now() - lastActivity) / 1000;
      controller.abort();
    });
  };
  arm();
  return {
    signal: controller.signal,
    onTurn: () => {
      lastActivity = clock.now();
    },
    onTool: (phase: "start" | "end") => {
      running += phase === "start" ? 1 : -1;
      lastActivity = clock.now();
    },
    get silentSeconds() {
      return silentSeconds;
    },
    stop: () => cancel?.(),
  };
}

export function timed(
  tool: AgentTool,
  { clock, turns, modelTurns }: { clock: SolveClock; turns: () => number; modelTurns: number | undefined },
): AgentTool {
  const line = () =>
    `[Solve time used: ${clockText(usedSeconds(clock))} of ${clockText(clock.seconds)}${
      modelTurns === undefined ? "" : `. Turn ${String(turns())} of ${String(modelTurns)}`
    }]`;
  return {
    ...tool,
    execute: async (args, api, context) => {
      try {
        return withLine(await tool.execute(args, api, context), api, line());
      } catch (error) {
        api.output(`\n${line()}`);
        throw error;
      }
    },
  };
}

const bytesOf = (entries: ReturnType<typeof statEntries>): number =>
  entries.reduce((total, { stat }) => total + stat.size, 0);

const isAborted = (signal: AbortSignal | undefined): signal is AbortSignal => signal?.aborted === true;

const cancelledEnding = (kill: AbortSignal): Ending => ({
  outcome: "non-result",
  kind: "killed",
  reason: "the solve was cancelled",
  cancelledBy: kill.reason instanceof Cancellation ? kill.reason.cancelledBy : "caller",
});

export async function judge(request: SolveRequest, id: string, run: SolveRun): Promise<Ending> {
  if (isAborted(request.kill)) return cancelledEnding(request.kill);
  if (run.moved) {
    return {
      outcome: "non-result",
      kind: "moved-files",
      reason: run.movedReason ?? `${request.harness} changed during the solve`,
    };
  }
  const other = substitute(run.turns, request.model);
  if (other !== undefined)
    return {
      outcome: "non-result",
      kind: "provider",
      reason: `${other} answered in place of ${request.model.id}`,
    };
  if (run.submitted !== undefined) {
    const fault = answerFormatFault(request.contract.answerFormat, run.submitted);
    const verdict =
      fault === null ? await request.verify(request.task, run.submitted, request.kill, run.files) : null;
    if (verdict?.kind === "non-result" && isAborted(request.kill)) return cancelledEnding(request.kill);
    append(request.log, "verdict", {
      solve: id,
      task: request.task.taskId,
      answer: run.submitted,
      ...keyIfDefined(
        "files",
        run.files === undefined
          ? undefined
          : keepAnswerFiles(request.log, run.files).map((file) => ({ ...file })),
      ),
      ...(verdict ?? { kind: "fail", fault }),
    });
    if (verdict?.kind === "non-result")
      return { outcome: "non-result", kind: "verifier", reason: verdict.reason };
    if (verdict?.kind === "faulty")
      return { outcome: "non-result", kind: "check", reason: `${verdict.check}: ${verdict.reason}` };
    return verdict?.kind === "pass" ? { outcome: "pass" } : { outcome: "fail", kind: "rejected" };
  }
  if (run.flagged !== undefined) return { outcome: "flagged", reason: run.flagged };
  if (run.crash !== null) return { outcome: "non-result", kind: "sandbox-crash", reason: run.crash };
  if (run.broken !== null) return { outcome: "fail", kind: "broken-harness", reason: run.broken };
  return unanswered({ ...run, last: run.turns.at(-1) });
}

function bytesUnder(dir: string): number | null {
  try {
    return bytesOf(statEntries(dir));
  } catch {
    return null;
  }
}
