import type { Limits } from "../kernel/solves.ts";
import { claimRoot, solveDirs } from "../sandbox/policy.ts";
import type { Api, AssistantMessage, Model, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { answerFormatFault, type Contract, isWorkspaceContract } from "../kernel/contract.ts";
import { type AnswerFile, DELIVERABLES, keepAnswerFiles } from "../kernel/answer-files.ts";
import { append, CALL_KINDS, readCompact } from "../kernel/log.ts";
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
import type { Task, Verifier } from "../kernel/verify.ts";
import { clockText } from "../meta/text.ts";
import { lstatSync } from "../meta/filesystem.ts";
import { asRecord, asStrings, isString, type JsonValue, keyIfDefined, numberOf } from "../meta/json-shape.ts";
import { availableParallelism, loadavg } from "../meta/os.ts";
import { errorMessage } from "../meta/process.ts";
import { join } from "../meta/path.ts";
import { CLAUDE_RESPONSE_MODELS } from "../agent/backends/claude.ts";
import { type AgentRun, type AgentTool, runAgent } from "../agent/session.ts";
import { shellQuote } from "../sandbox/isolation.ts";
import {
  BEFORE_SUBMIT,
  codingTools,
  openDesk,
  type PublicResource,
  selectedCodingTools,
  submitHookCommand,
  submitTool,
  tavilySearchTools,
} from "../tools/answer.ts";
import { sandboxedEnv } from "../tools/env.ts";
import {
  type CommandSandbox,
  networkReach,
  type NetworkReach,
  sandboxBase,
  type SolveClock,
  solverSandbox,
  usedSeconds,
} from "../tools/command.ts";
import { beforeSubmitHook, type Harness, harnessCapabilities, openHarness } from "../harness/programs.ts";
import { materializeToolchain } from "../harness/setup.ts";
import { pathsUnder, sha256OfFile, treeStamp } from "../meta/digest.ts";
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
  const events = readCompact(log, CALL_KINDS);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event === undefined) continue;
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
      (kind === "comparison.reported" && isString(data.session)) ||
      (kind === "referee.draft" && data.verdict !== "skipped") ||
      (kind === "solve.finished" && asRecord(data.ending)?.outcome !== "non-result") ||
      numberOf(data.billed) > 0 ||
      numberOf(asRecord(data.usage)?.totalTokens) > 0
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
    responseModels: [
      ...new Set(
        run.turns.flatMap((turn) => [
          ...(turn.responseModel === undefined ? [] : [turn.responseModel]),
          ...(turn.diagnostics ?? []).flatMap((d) =>
            d.type === CLAUDE_RESPONSE_MODELS ? asStrings(asRecord(d.details)?.models) : [],
          ),
        ]),
      ),
    ],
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
const rethrowAs =
  (Ctor: typeof BrokenHarness | typeof BuildDrift) =>
  (error: unknown): never => {
    throw new Ctor(errorMessage(error));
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
  }).catch(rethrowAs(request.toolBuild !== undefined ? BuildDrift : BrokenHarness));
  if (
    request.toolBuild !== undefined &&
    (built.buildDir !== request.toolBuild.dir || built.outputDigest !== request.toolBuild.outputDigest)
  ) {
    throw new BuildDrift("toolchain build output changed after condition registration");
  }
  const commandSandbox = solverSandbox({
    base,
    dirs,
    toolTree: harness.toolTree,
    toolBuild: built.buildDir,
    limits: request.limits,
    clock,
  });
  return {
    built,
    sandbox: commandSandbox,
    capabilities: harnessCapabilities(request.harness, harness, built.buildDir),
  };
}

async function solverTools(
  request: SolveRequest,
  harness: Harness,
  seat: {
    readonly desk: ReturnType<typeof openDesk>;
    readonly sandbox: CommandSandbox;
    readonly env: ExecutionEnv;
    readonly clock: SolveClock;
    readonly turns: readonly AssistantMessage[];
    readonly searchTools: readonly AgentTool[];
  },
): Promise<AgentTool[]> {
  const { desk, sandbox, env, clock, turns, searchTools } = seat;
  const { modelTurns } = request.limits;
  const workspace = isWorkspaceContract(request.contract);
  const digests = seededDigests(request.task.publicInput, request.resources, workspace);
  return await Promise.resolve()
    .then(() => [
      ...codingTools(sandbox, selectedCodingTools(harness.presets), harness.tools),
      ...searchTools,
      submitTool(
        desk,
        request.contract,
        digests,
        beforeSubmitRunner(sandbox, env, workspace ? digests : undefined),
        {
          remainingTurns: () => (modelTurns === undefined ? undefined : modelTurns - turns.length),
          remainingWallSeconds: () => {
            const elapsed = usedSeconds(clock);
            return elapsed === null ? undefined : clock.seconds - elapsed;
          },
        },
      ),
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
  let env: ExecutionEnv | undefined;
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
    const { built, sandbox, capabilities } = await openSolverRuntime(request, harness, base, dirs, clock);
    const workspace = isWorkspaceContract(request.contract);
    const liveEnv = sandboxedEnv(sandbox);
    env = liveEnv;
    const seat = { desk, sandbox, env: liveEnv, clock, turns, searchTools };
    const defined = await solverTools(request, harness, seat);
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
    const run = await runAgent({
      models: request.models,
      home: join(dirs.host, "model"),
      cwd: dirs.home,
      id,
      model: request.model,
      effort: request.effort,
      system: prompt,
      opening: firstTurn(request.task, request.resources, workspace),
      tools: defined.map((tool) => timed(tool, used)),
      env,
      toolTree: sandbox.dirs.overlay ?? sandbox.toolTree,
      toolCliStaging: capabilities.toolCli === true ? dirs.staged : undefined,
      toolBuild: built.buildDir,
      trace: { log: request.log, of: "solve" },
      turns,
      most: limits.modelTurns,
      onTurn: timer.onTurn,
      onTool: timer.onTool,
      over: () => desk.submitted !== undefined || desk.flagged !== undefined,
      next: async () => {
        if (desk.submitted !== undefined || desk.flagged !== undefined || prompts >= limits.turns)
          return null;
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

export function startDeadline(seconds: number, clock: DeadlineClock = PROCESS_CLOCK) {
  const controller = new AbortController();
  const startedAt = clock.now();
  let [lastActivity, running, silentSeconds] = [startedAt, 0, 0];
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
    onTool: (phase: "start" | "end") => {
      running += phase === "start" ? 1 : -1;
      lastActivity = clock.now();
    },
    get silentSeconds() {
      return silentSeconds;
    },
    stop: () => cancel(),
  };
}

export function timed(
  tool: AgentTool,
  { clock, turns, modelTurns }: { clock: SolveClock; turns: () => number; modelTurns: number | undefined },
): AgentTool {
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

export function initialFiles(home: string): Record<string, string> | undefined {
  const inputs = new Map<string, string>();
  let bytes = 0;
  let entries = 0;
  try {
    for (const path of new Bun.Glob("**").scanSync({ cwd: home, dot: true, onlyFiles: false })) {
      if (path === ".git" || path.startsWith(".git/")) continue;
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

const LIVE_HOOK = 'h="$ANA_TOOLCHAIN/hooks/before_submit";[ -f "$h" ]&&[ -x "$h" ]&&exec "$h";exit 0';

export function beforeSubmitRunner(
  sandbox: CommandSandbox,
  env: ExecutionEnv,
  seeded?: Readonly<Record<string, string>>,
): ((context: Context) => Promise<string | null>) | undefined {
  if (sandbox.toolTree === null) return undefined;
  const inputs = seeded ?? initialFiles(sandbox.dirs.home);
  const command =
    inputs === undefined
      ? LIVE_HOOK
      : `${submitHookCommand(sandbox.dirs.staged, "true", inputs).replace(/ 'true'$/u, "")} /bin/sh -c ${shellQuote(LIVE_HOOK)}`;
  return async (context) => {
    const { overlay } = sandbox.dirs;
    const present =
      overlay === undefined
        ? beforeSubmitHook(sandbox.toolTree) !== null
        : beforeSubmitHook(overlay.lower) !== null ||
          lstatSync(join(overlay.upper, "hooks", "before_submit"), { throwIfNoEntry: false }) !== undefined;
    return present ? await BEFORE_SUBMIT.run(env, command, context) : null;
  };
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
    return pathsUnder(dir).reduce((total, path) => total + lstatSync(join(dir, path)).size, 0);
  } catch {
    return null;
  }
}
