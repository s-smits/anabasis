import type { Api, AssistantMessage, Model, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Limits } from "../kernel/condition.ts";
import { answerFormatFault, type Contract, isWorkspaceContract } from "../kernel/contract.ts";
import { type AnswerFile, DELIVERABLES, keepAnswerFiles } from "../kernel/answer-files.ts";
import { append, read } from "../kernel/log.ts";
import { NOTHING_SPENT, priceKey } from "../kernel/meter.ts";
import {
  Cancellation,
  checkCouldNotRun,
  isBareProviderLimit,
  nonRetryableProvider,
  resetOf,
  unanswered,
} from "../kernel/solve.ts";
import type { Ending } from "../kernel/solve.ts";
import type { Task, Verifier } from "../kernel/verify.ts";
import { clockText } from "../meta/clock.ts";
import { lstatSync } from "../meta/filesystem.ts";
import { asRecord, isNumber, type JsonValue } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { availableParallelism, loadavg } from "../meta/os.ts";
import { join } from "../meta/path.ts";
import { errorMessage } from "../meta/runtime-values.ts";
import { type AgentRun, type AgentTool, runAgent } from "../agent/session.ts";
import { claimRoot, type ReleaseRoot } from "../sandbox/sandbox-root.ts";
import { BEFORE_SUBMIT, type Desk, openDesk, type PublicResource, submitTool } from "../tools/answer.ts";
import { codingTools, selectedCodingTools, submitHookCommand } from "../tools/coding.ts";
import { tavilySearchTools } from "../tools/web-search.ts";
import { sandboxedEnv } from "../tools/env.ts";
import {
  networkReach,
  runSandboxed,
  sandboxBase,
  solveDirs,
  solverSandbox,
  usedSeconds,
} from "../tools/command.ts";
import type { CommandSandbox, NetworkReach, SolveClock } from "../tools/command.ts";
import { type Harness, openHarness } from "../harness/open.ts";
import { materializeToolchain } from "../harness/setup.ts";
import { pathsUnder, sha256OfFile, treeStamp } from "../meta/digest.ts";
import { beforeSubmitHook, harnessCapabilities } from "../harness/programs.ts";
import { firstTurn, NUDGE, seededDigests, seedHome, systemPrompt } from "./prompt.ts";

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

export interface Deadline {
  readonly signal: AbortSignal;
  readonly onTurn: () => void;
  readonly onTool: (phase: "start" | "end") => void;
  readonly silentSeconds: number;
  readonly stop: () => void;
}

export interface DeadlineClock {
  readonly now: () => number;
  readonly after: (ms: number, onExpire: () => void) => () => void;
}

interface Used {
  readonly clock: SolveClock;
  readonly turns: () => number;
  readonly modelTurns: number | undefined;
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
  readonly silentSeconds: number;
  readonly turnsEnded: boolean;
  readonly moved: boolean;
  readonly movedReason?: string | undefined;
  readonly homeBytes: number | null;
  readonly network?: NetworkReach;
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
  kill?.addEventListener("abort", abort, { once: true });
  const timer = wait === undefined ? setTimeout(abort, ms) : undefined;
  try {
    await Promise.race([wait?.(ms) ?? stopped.promise, stopped.promise]);
  } finally {
    clearTimeout(timer);
    kill?.removeEventListener("abort", abort);
  }
}

const BARE_LIMIT_WAITS = [5 * 60_000, 10 * 60_000, 20 * 60_000] as const;

function consecutiveBareWaits(log: string): number {
  let count = 0;
  for (const event of read(log).toReversed()) {
    const { kind, data } = event;
    if (kind === "campaign.waited") {
      if (data.for !== "provider") continue;
      if (data.estimated === true) {
        count += 1;
        continue;
      }
      break;
    }
    if (
      kind === "campaign.ended" ||
      kind === "exam.drafted" ||
      kind === "comparison.reported" ||
      (kind === "referee.draft" && data.verdict !== "skipped") ||
      (kind === "solve.finished" && asRecord(data.ending)?.outcome !== "non-result") ||
      (isNumber(data.billed) && data.billed > 0) ||
      (isNumber(asRecord(data.usage)?.totalTokens) && Number(asRecord(data.usage)?.totalTokens) > 0)
    ) {
      break;
    }
  }
  return count;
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
  const reset = resetOf(text, now);
  const bare = reset === null && isBareProviderLimit(text);
  const bareAttempt = bare ? consecutiveBareWaits(log) : 0;
  const bareMs = bare ? BARE_LIMIT_WAITS[bareAttempt] : undefined;
  const until = bareMs === undefined ? reset : new Date(now.getTime() + bareMs);
  const ms = bareMs ?? (until === null ? 0 : until.getTime() - now.getTime() + 60_000);
  if (until === null || ms <= 0 || kill?.aborted === true) return false;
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
  return true;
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
    ) {
      if (request.kill?.aborted === true) return ending;
      continue;
    }
    if (reruns === RERUNS || (ending.kind === "provider" && nonRetryableProvider(ending.reason))) {
      return ending;
    }
    const delay = 30_000 * 2 ** reruns;
    reruns += 1;
    await waiting(delay, request.kill, wait);
    if (request.kill?.aborted === true) return ending;
  }
}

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
    responseModels: [...new Set(run.turns.flatMap((turn) => turn.responseModel ?? []))],
    harness: run.harness,
    homeBytes: run.homeBytes,
    ...keyIfDefined("network", run.network),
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
const brokenHarness = (error: unknown): never => {
  throw new BrokenHarness(errorMessage(error));
};
const buildDrift = (error: unknown): never => {
  throw new BuildDrift(errorMessage(error));
};

async function openSolverRuntime(
  request: SolveRequest,
  harness: Harness,
  base: CommandSandbox["base"],
  dirs: CommandSandbox["dirs"],
  clock: SolveClock,
) {
  const built = await materializeToolchain(harness.toolTree, {
    repoRoot: request.repoRoot,
    otherTrees: request.otherTrees,
    packRoots: request.packRoots,
    signal: request.kill,
  }).catch(request.toolBuild !== undefined ? buildDrift : brokenHarness);
  if (
    request.toolBuild !== undefined &&
    (built.buildDir !== request.toolBuild.dir || built.outputDigest !== request.toolBuild.outputDigest)
  ) {
    buildDrift(new Error("toolchain build output changed after condition registration"));
  }
  const commandSandbox = solverSandbox({
    base,
    dirs,
    toolTree: harness.toolTree,
    toolBuild: built.buildDir,
    limits: request.limits,
    clock,
  });
  const capabilities = harnessCapabilities(request.harness, harness, built.buildDir);
  return { built, commandSandbox, capabilities };
}

async function executeSolve(
  request: SolveRequest,
  id: string,
  searchTools: readonly AgentTool[],
): Promise<SolveRun & { readonly spent: AgentRun["spent"]; readonly released: Promise<void> }> {
  const { limits } = request;
  const dirs = solveDirs(id);
  let env: ExecutionEnv | undefined;
  let deadline: Deadline | null = null;
  const desk = openDesk();
  const before = treeStamp(request.harness);
  const turns: AssistantMessage[] = [];
  let spentOn: AgentRun["spent"] | null = null;
  let release: ReleaseRoot | null = null;
  let homeBytes: number | null;
  let released: Promise<void> = Promise.resolve();
  let crash: string | null = null;
  let broken: string | null = null;
  let buildMoved: string | null = null;
  let digest: string | null = null;
  let network: NetworkReach | undefined;
  let prompts = 0;
  try {
    release = await claimRoot(dirs.root);
    const base = await sandboxBase(
      dirs,
      { repoRoot: request.repoRoot, otherTrees: request.otherTrees, packRoots: request.packRoots },
      "a solve",
    );
    const seeded = seedHome(dirs.home, request.task, request.resources, request.contract.answerFormat);
    const clock: SolveClock = { started: null, seconds: limits.wallSeconds };
    const harness = await openHarness(request.harness).catch(brokenHarness);
    digest = harness.digest;
    const { built, commandSandbox, capabilities } = await openSolverRuntime(
      request,
      harness,
      base,
      dirs,
      clock,
    );
    const defined = await Promise.resolve()
      .then(() => solverTools(request, harness, commandSandbox, desk, searchTools))
      .catch(brokenHarness);
    network = await networkReach(commandSandbox, { ...keyIfDefined("comparison", request.comparison) });
    const prompt = systemPrompt({
      home: dirs.home,
      guide: harness.guide,
      wallSeconds: limits.wallSeconds,
      limits,
      ...seeded,
      capabilities,
      workspace: isWorkspaceContract(request.contract),
      network,
    });
    prompts = 1;
    clock.started = performance.now();
    const timer = startDeadline(limits.wallSeconds);
    deadline = timer;
    const used = { clock, turns: () => turns.length, modelTurns: limits.modelTurns };
    const tools = defined.map((tool) => timed(tool, used));
    env = sandboxedEnv(commandSandbox);
    const run = await runAgent({
      models: request.models,
      home: join(dirs.host, "model"),
      cwd: dirs.home,
      id,
      model: request.model,
      effort: request.effort,
      system: prompt,
      opening: firstTurn(request.task, request.resources, isWorkspaceContract(request.contract)),
      tools,
      env,
      toolTree: commandSandbox.dirs.overlay ?? commandSandbox.toolTree,
      toolCliStaging: capabilities.toolCli === true ? dirs.staged : undefined,
      toolBuild: built.buildDir,
      trace: { log: request.log, of: "solve" },
      turns,
      most: limits.modelTurns,
      onTurn: timer.onTurn,
      onTool: timer.onTool,
      over: () => desk.submitted !== undefined || desk.flagged !== undefined,
      next: async () => {
        if (desk.submitted !== undefined || desk.flagged !== undefined || prompts >= limits.turns) {
          return null;
        }
        prompts += 1;
        return NUDGE;
      },
      stops: [timer.signal, request.kill],
    });
    crash = run.thrown;
    spentOn = run.spent;
  } catch (error) {
    if (error instanceof BuildDrift) buildMoved = error.message;
    else if (error instanceof BrokenHarness) broken = error.message;
    else crash = errorMessage(error);
  } finally {
    deadline?.stop();
    await env?.cleanup(BACKGROUND_CONTEXT).catch(() => undefined);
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
    wallEnded: deadline?.signal.aborted ?? false,
    silentSeconds: deadline?.silentSeconds ?? 0,
    turnsEnded: limits.modelTurns !== undefined && turns.length >= limits.modelTurns,
    moved: treeStamp(request.harness) !== before || buildMoved !== null,
    ...keyIfDefined("movedReason", buildMoved ?? undefined),
    homeBytes,
    ...keyIfDefined("network", network),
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

export function startDeadline(seconds: number, clock: DeadlineClock = PROCESS_CLOCK): Deadline {
  const controller = new AbortController();
  const startedAt = clock.now();
  let lastActivity = startedAt;
  let running = 0;
  let silentSeconds = 0;
  let cancel: () => void = () => {};
  const arm = (ms: number): (() => void) =>
    clock.after(ms, () => {
      const left = seconds * 1000 - (clock.now() - startedAt);
      if (left > 0) {
        cancel = arm(left);
        return;
      }
      if (running === 0) silentSeconds = (clock.now() - lastActivity) / 1000;
      controller.abort();
    });
  cancel = arm(seconds * 1000);
  return {
    signal: controller.signal,
    onTurn: () => {
      lastActivity = clock.now();
    },
    onTool: (phase) => {
      running += phase === "start" ? 1 : -1;
      lastActivity = clock.now();
    },
    get silentSeconds() {
      return silentSeconds;
    },
    stop: () => cancel(),
  };
}

export function timed(tool: AgentTool, { clock, turns, modelTurns }: Used): AgentTool {
  const line = () =>
    `[Solve time used: ${clockText(usedSeconds(clock) ?? 0)} of ${clockText(clock.seconds)}${
      modelTurns === undefined ? "" : `. Turn ${String(turns())} of ${String(modelTurns)}`
    }]`;
  return {
    ...tool,
    execute: async (args, api, context) => {
      try {
        const result = await tool.execute(args, api, context);
        if (result.output === undefined) {
          api.output(`\n${line()}`);
          return result;
        }
        return { ...result, output: [...result.output, { type: "text", text: line() }] };
      } catch (error) {
        api.output(`\n${line()}`);
        throw error;
      }
    },
  };
}

function initialFiles(home: string): Record<string, string> | undefined {
  const inputs = new Map<string, string>();
  let bytes = 0;
  let entries = 0;
  try {
    for (const path of new Bun.Glob("**").scanSync({ cwd: home, dot: true, onlyFiles: false })) {
      if (++entries > DELIVERABLES.count) return undefined;
      const full = join(home, path);
      const stat = lstatSync(full);
      if (stat.isDirectory()) continue;
      bytes += stat.size;
      if (!stat.isFile() || bytes > DELIVERABLES.bytes) return undefined;
      inputs.set(path, sha256OfFile(full));
    }
    return Object.fromEntries(inputs);
  } catch {
    return undefined;
  }
}

export function beforeSubmitRunner(
  installed: boolean,
  sandbox: CommandSandbox,
  seeded?: Readonly<Record<string, string>>,
): ((context: Context) => Promise<string | null>) | undefined {
  if (!installed || sandbox.toolTree === null) return undefined;
  const { home, staged } = sandbox.dirs;
  const command = submitHookCommand(
    staged,
    join(sandbox.toolTree, "hooks/before_submit"),
    seeded ?? initialFiles(home),
  );
  return async (context) => {
    let out = "";
    try {
      const { exitCode } = await runSandboxed(sandbox, command, {
        timeout: BEFORE_SUBMIT.seconds,
        signal: context.abortSignal,
        onData: (data) => {
          if (out.length < BEFORE_SUBMIT.bytes * 2) out += data.toString("utf8");
        },
      });
      return BEFORE_SUBMIT.format(exitCode, out);
    } catch (error) {
      if (context.abortSignal?.aborted === true) throw error;
      return null;
    }
  };
}

function solverTools(
  request: {
    readonly contract: Contract;
    readonly task: Task;
    readonly resources: readonly PublicResource[];
  },
  harness: Harness,
  sandbox: CommandSandbox,
  desk: Desk,
  searchTools: readonly AgentTool[],
): AgentTool[] {
  const workspace = isWorkspaceContract(request.contract);
  const digests = seededDigests(request.task.publicInput, request.resources, workspace);
  const hook = beforeSubmitRunner(
    beforeSubmitHook(harness.toolTree) !== null,
    sandbox,
    workspace ? digests : undefined,
  );
  return [
    ...codingTools(sandbox, selectedCodingTools(harness.presets), harness.tools),
    ...searchTools,
    submitTool(desk, request.contract, digests, hook),
  ];
}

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
    if (verdict?.kind === "non-result") {
      return { outcome: "non-result", kind: "verifier", reason: verdict.reason };
    }
    if (verdict?.kind === "faulty") {
      return { outcome: "non-result", kind: "check", reason: `${verdict.check}: ${verdict.reason}` };
    }
    return verdict?.kind === "pass" ? { outcome: "pass" } : { outcome: "fail", kind: "rejected" };
  }
  if (run.flagged !== undefined) return { outcome: "flagged", reason: run.flagged };
  if (run.crash !== null) return { outcome: "non-result", kind: "sandbox-crash", reason: run.crash };
  if (run.broken !== null) return { outcome: "fail", kind: "broken-harness", reason: run.broken };
  return unanswered({
    wallEnded: run.wallEnded,
    silentSeconds: run.silentSeconds,
    turnsEnded: run.turnsEnded,
    last: run.turns.at(-1),
  });
}

function bytesUnder(dir: string): number | null {
  try {
    return pathsUnder(dir).reduce((total, path) => total + lstatSync(join(dir, path)).size, 0);
  } catch {
    return null;
  }
}
