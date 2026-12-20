import type { SolveDirs } from "#src/sandbox/policy.ts";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { type AssistantMessage, createModels, type ThinkingLevel } from "@earendil-works/pi-ai";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Type } from "typebox";
import { openrouter } from "#src/agent/backends/models.ts";
import { read } from "#src/kernel/log.ts";
import { unanswered } from "#src/kernel/solve.ts";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "#src/meta/filesystem.ts";
import { tmpdir } from "#src/meta/os.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { isString } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { join, resolve } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import {
  codingTools,
  directCodingTools,
  installToolCli,
  selectedCodingTools,
  submitHookCommand,
} from "#src/tools/coding.ts";
import { tavilySearchTools } from "#src/tools/web-search.ts";
import { BEFORE_SUBMIT, ending, text, tool } from "#src/tools/answer.ts";
import {
  type CommandSandbox,
  runSandboxed,
  sandboxBase,
  type SolveClock,
  solverSandbox,
} from "#src/tools/command.ts";
import { sandboxedEnv } from "#src/tools/env.ts";
import { CAMPAIGN_FILE_RE } from "#src/harness/files.ts";
import { openHarness } from "#src/harness/open.ts";
import { materializeToolchain } from "#src/harness/setup.ts";
import { beforeSubmitHook, harnessCapabilities } from "#src/harness/programs.ts";
import { NUDGE, promptEnvelope, sandboxEnvironment } from "#src/solver/prompt.ts";
import { removeWhole } from "#src/sandbox/sandbox-root.ts";
import { beforeSubmitRunner, initialFiles, startDeadline, timed } from "#src/solver/run.ts";
import { type AgentSpec, type AgentTool, runAgent } from "#src/agent/session.ts";
import { trajectoryOf } from "./atif.ts";
import { assertDisjointFromDenyRoots, assertExactHarnessEntries } from "./bundle.ts";
import { shellQuote, toolchainSearchDirs, toolTreeEnv } from "#src/sandbox/isolation.ts";
import { LIMITS, modelNamed, seatBackends, sweepOptions } from "#tools/campaign/campaign.ts";

export const TRACE_FILE = "pi-log.jsonl";
export const RESULT_FILE = "pi-result.json";
const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const CREDENTIAL = /TOKEN|API_KEY|SECRET|PASSWORD/u;
const CAMPAIGN_REF_RE = new RegExp(`\\binput\\.json\\b|${CAMPAIGN_FILE_RE.source}`, "u");

const OPTIONS = {
  harness: { type: "string" },
  instruction: { type: "string" },
  model: { type: "string" },
  "base-url": { type: "string" },
  key: { type: "string" },
  solver: { type: "string" },
  effort: { type: "string" },
  "model-turns": { type: "string" },
  "wall-minutes": { type: "string" },
  "budget-usd": { type: "string" },
  prompts: { type: "string" },
  logs: { type: "string" },
  sandbox: { type: "boolean" },
  deny: { type: "string", multiple: true },
  "deny-domain": { type: "string", multiple: true },
  "external-web-search": { type: "boolean" },
  "expected-build-digest": { type: "string" },
  "dry-run": { type: "boolean" },
} as const;

type Ending = "submitted" | "crash" | "budget" | ReturnType<typeof unanswered>["kind"];
type Route = Readonly<{ model: string; baseUrl: string; key: string }> | Readonly<{ solver: string }>;
type Served = Pick<AgentSpec, "model" | "models">;
type Asked = ReturnType<typeof asked>;
type StringOption = Exclude<
  keyof typeof OPTIONS,
  "dry-run" | "sandbox" | "deny" | "deny-domain" | "external-web-search"
>;

function asked(args: readonly string[]) {
  const { values } = parseArgs({ args: [...args], options: OPTIONS });
  const need = (name: StringOption) => {
    const value = values[name];
    if (value === undefined || value === "") throw new Error(`pi-solve needs --${name}`);
    return value;
  };
  const count = (name: StringOption) => {
    const value = Number(need(name));
    if (!Number.isInteger(value) || value <= 0) throw new Error(`--${name} is a whole number above 0`);
    return value;
  };
  const budget = Number(values["budget-usd"]);
  if (values["budget-usd"] !== undefined && (!Number.isFinite(budget) || !(budget > 0))) {
    throw new Error("--budget-usd is finite dollars above 0");
  }
  const harness = need("harness");
  const route: Route =
    values.solver === undefined
      ? { model: need("model"), baseUrl: need("base-url"), key: need("key") }
      : { solver: values.solver };
  return {
    harness,
    instruction: readFileSync(need("instruction"), "utf8"),
    route,
    // SAFETY: pi refuses a level its catalogue entry does not map, on the first call.
    effort: need("effort") as ThinkingLevel,
    modelTurns: values["model-turns"] === undefined ? undefined : count("model-turns"),
    wallSeconds: count("wall-minutes") * 60,
    budgetUsd: values["budget-usd"] === undefined ? undefined : budget,
    prompts: count("prompts"),
    logs: need("logs"),
    sandbox: values.sandbox === true,
    denyRoots: (values.deny ?? []).filter(Boolean).map((entry) => resolve(entry)),
    denyDomains: (values["deny-domain"] ?? []).map((entry) => entry.trim()).filter(Boolean),
    externalWebSearch: values["external-web-search"] === true,
    expectedBuildDigest:
      values["expected-build-digest"] !== undefined && values["expected-build-digest"] !== ""
        ? values["expected-build-digest"]
        : undefined,
    dryRun: values["dry-run"] === true,
  };
}

function duty(ask: Asked, guide: string | null): string {
  return [
    "Complete the task the first message gives with the available tools; the method is yours to choose.",
    "For source code or files, write complete working files, not fragments or descriptions.",
    "Your work is graded as the working directory and the files the task names stand when the task ends, by checks you cannot see; call submit when it is complete.",
    ...(guide !== null && CAMPAIGN_REF_RE.test(guide)
      ? [
          "This task has no input.json, public/ folder, or answer.json: the first message is the whole task, and the files you leave are the answer, whatever a guide says of them.",
        ]
      : []),
    ask.modelTurns === undefined
      ? `The case has ${String(Math.round(ask.wallSeconds / 60))} minutes of solve time. Every tool result ends with how much of it is used. When it runs out the task ends with the files as they stand.`
      : `The case has ${String(Math.round(ask.wallSeconds / 60))} minutes of solve time and ${String(ask.modelTurns)} turns of yours, a turn being one reply of yours with the tool calls in it. Every tool result ends with how much of both is used. When either runs out the task ends with the files as they stand.`,
  ].join(" ");
}

function submitTool(
  said: { submitted: boolean },
  beforeSubmit?: (context: Context) => Promise<string | null>,
  remainingTurns?: () => number | undefined,
  remainingWallSeconds?: () => number | undefined,
): AgentTool {
  const pause = BEFORE_SUBMIT.gate(beforeSubmit, remainingTurns, remainingWallSeconds);
  return tool({
    name: "submit",
    description: "End the task: the working directory and the files the task names are graded as they stand.",
    parameters: Type.Object({}),
    execute: async (_args, _api, context) => {
      const paused = await pause(context);
      if (paused !== null) return paused;
      said.submitted = true;
      return ending(text("Submitted."));
    },
  });
}

function throughProxy(route: Extract<Route, { model: string }>): Served {
  const provider = openrouter();
  const listed = provider.getModels().find(({ id }) => id === route.model);
  if (listed === undefined) throw new Error(`OpenRouter as the backends serve it has no ${route.model}`);
  const model = { ...listed, baseUrl: route.baseUrl };
  const models = createModels({
    authContext: {
      env: async (name) => (name === "OPENROUTER_API_KEY" ? route.key : undefined),
      fileExists: async () => false,
    },
  });
  models.setProvider({ ...provider, getModels: () => [model], getAllModels: () => [model] });
  return { model, models: () => models };
}

export function keyless(names: readonly string[]): Record<string, undefined> {
  return Object.fromEntries(names.filter((name) => CREDENTIAL.test(name)).map((name) => [name, undefined]));
}

async function solve(ask: Asked) {
  const root = mkdtempSync(join(tmpdir(), "ana-sb-"));
  try {
    return await rollout(ask, root);
  } finally {
    await removeWhole(root);
  }
}

async function rollout(ask: Asked, root: string) {
  const cwd = runtimeProcess.cwd();
  const baseEnv = keyless(Object.keys(runtimeProcess.env));
  const clock: SolveClock = { started: null, seconds: ask.wallSeconds };
  try {
    assertExactHarnessEntries(ask.harness);
    if (ask.sandbox) {
      assertDisjointFromDenyRoots(realpathSync(cwd), [ask.harness], "workspace");
      assertDisjointFromDenyRoots(realpathSync(ask.harness), [cwd], ask.harness);
    }
    assertDisjointFromDenyRoots(realpathSync(ask.harness), ask.denyRoots, ask.harness);
  } catch (error) {
    return { ending: "broken-harness", reason: errorMessage(error) };
  }
  const harness = await openHarness(ask.harness).catch((error: unknown) => errorMessage(error));
  if (isString(harness)) return { ending: "broken-harness", reason: harness };
  const built = await materializeToolchain(harness.toolTree, {
    repoRoot: REPO_ROOT,
    otherTrees: ask.denyRoots,
  }).catch((error: unknown) => errorMessage(error));
  if (isString(built)) {
    return {
      ending: ask.expectedBuildDigest !== undefined ? "build-drift" : "broken-harness",
      reason: built,
    };
  }
  if (ask.expectedBuildDigest !== undefined && built.outputDigest !== ask.expectedBuildDigest) {
    return {
      ending: "build-drift",
      reason: `toolchain build digest changed (expected ${ask.expectedBuildDigest}, got ${built.outputDigest ?? "none"})`,
    };
  }
  const toolBuild = built.buildDir;
  const path = toolchainSearchDirs(harness.toolTree, toolBuild);
  const envScript = toolTreeEnv(harness.toolTree);
  const said = { submitted: false };
  const capabilities = harnessCapabilities(ask.harness, harness, toolBuild);
  const toolCli = capabilities.toolCli === true;
  const selected = selectedCodingTools(harness.presets);
  const visiblePrograms = capabilities.programs;
  const prompt = promptEnvelope({
    home: cwd,
    guide: harness.guide,
    capabilities: ask.sandbox ? capabilities : { ...capabilities, editable: false },
    addendum: duty(ask, harness.guide),
    environment: sandboxEnvironment(
      ask.sandbox ? { sandboxed: true, limits: LIMITS, wallSeconds: ask.wallSeconds } : { sandboxed: false },
    ),
  });
  const { route } = ask;
  const named = "solver" in route ? route.solver : route.model;
  const served: Served =
    "solver" in route
      ? {
          model: modelNamed(route.solver),
          models: (home, shutdown, seatCwd) => seatBackends(sweepOptions(home, undefined, shutdown, seatCwd)),
        }
      : throughProxy(route);
  const searchTools = tavilySearchTools(served.model.provider, ask.externalWebSearch, ask.denyDomains);
  const dirs: SolveDirs = {
    root: join(root, "solve"),
    home: cwd,
    temp: join(root, "solve", "tmp"),
    staged: join(root, "solve", "staged"),
    host: join(root, "host"),
  };
  const sandbox = ask.sandbox
    ? solverSandbox({
        base: await sandboxBase(dirs, { repoRoot: REPO_ROOT, otherTrees: ask.denyRoots }, "pi-solve"),
        dirs,
        toolTree: harness.toolTree,
        toolBuild,
        limits: LIMITS,
        clock,
      })
    : null;
  if (sandbox === null && toolCli) path.unshift(installToolCli(dirs.staged, harness.tools));
  const prefix = path.length === 0 ? undefined : `export PATH=${shellQuote(path.join(":"))}:"$PATH"`;
  if (ask.dryRun) {
    const network = sandbox?.base.network ?? true;
    const found =
      sandbox === null
        ? resolved(prefix, visiblePrograms)
        : await resolvedSandboxed(sandbox, visiblePrograms, harness.toolTree);
    const tools = [
      ...selected,
      ...harness.tools.map((entry) => entry.name),
      ...searchTools.map((entry) => entry.name),
      "submit",
    ];
    const proxy =
      "solver" in route
        ? null
        : await fetch(new URL("/health", route.baseUrl)).then(
            async (response) => ({ status: response.status, body: await response.text() }),
            (error: unknown) => ({ status: null, body: errorMessage(error) }),
          );
    return {
      ending: "dry-run",
      harness: harness.digest,
      model: named,
      effort: ask.effort,
      sandboxed: ask.sandbox,
      network,
      tools,
      prompt,
      found,
      ...keyIfDefined("toolBuild", toolBuild ?? undefined),
      ...keyIfDefined("buildDigest", built.outputDigest ?? undefined),
      proxy,
    };
  }
  const turns: AssistantMessage[] = [];
  const remainingTurns = () => (ask.modelTurns === undefined ? undefined : ask.modelTurns - turns.length);
  const remainingWallSeconds = () =>
    clock.started === null ? undefined : clock.seconds - (performance.now() - clock.started) / 1000;
  let env: ExecutionEnv;
  let defined: AgentTool[];
  if (sandbox !== null) {
    env = sandboxedEnv(sandbox);
    const runHook = beforeSubmitRunner(sandbox, env);
    defined = [
      ...codingTools(sandbox, selected, harness.tools),
      ...searchTools,
      submitTool(said, runHook, remainingTurns, remainingWallSeconds),
    ];
  } else {
    const directInputs = initialFiles(cwd);
    const directEnv = new NodeExecutionEnv({
      cwd,
      shellPath: "/bin/bash",
      shellEnv: {
        ...baseEnv,
        MPLBACKEND: "Agg",
        ...keyIfDefined("BASH_ENV", envScript),
        ...keyIfDefined("ANA_TOOLCHAIN", harness.toolTree ?? undefined),
        ...keyIfDefined("ANA_TOOLCHAIN_BUILD", toolBuild ?? undefined),
        ...keyIfDefined(
          "ANA_HARNESS_DOCS",
          harness.toolTree === null ? undefined : join(harness.toolTree, "docs"),
        ),
      },
    });
    env = directEnv;
    const runHook =
      harness.toolTree === null
        ? undefined
        : async (context: Context): Promise<string | null> => {
            const liveHook = beforeSubmitHook(harness.toolTree);
            if (liveHook === null) return null;
            const left =
              clock.started === null
                ? BEFORE_SUBMIT.seconds
                : Math.max(
                    1,
                    Math.min(
                      BEFORE_SUBMIT.seconds,
                      Math.floor(clock.seconds - (performance.now() - clock.started) / 1000),
                    ),
                  );
            let hookCmd: string;
            try {
              hookCmd = submitHookCommand(dirs.staged, liveHook, directInputs);
            } catch {
              return null;
            }
            const cmd = prefix === undefined ? hookCmd : `${prefix}\n${hookCmd}`;
            return await BEFORE_SUBMIT.run(directEnv, cmd, context, left);
          };
    defined = [
      ...directCodingTools(selected, prefix, harness.tools),
      ...searchTools,
      submitTool(said, runHook, remainingTurns, remainingWallSeconds),
    ];
  }
  const started = performance.now();
  clock.started = started;
  const deadline = startDeadline(ask.wallSeconds);
  const tools = defined.map((entry) =>
    timed(entry, { clock, turns: () => turns.length, modelTurns: ask.modelTurns }),
  );
  const log = join(ask.logs, TRACE_FILE);
  let prompts = 1;
  const budget = new AbortController();
  const bound = ask.budgetUsd ?? Infinity;
  if (bound <= 0) budget.abort();
  let readSpend: (() => Promise<Awaited<ReturnType<typeof runAgent>>["spent"]>) | undefined;
  const checkBudget = async (): Promise<void> => {
    if (budget.signal.aborted || !Number.isFinite(bound)) return;
    const turnUsd = turns.reduce((sum, turn) => sum + turn.usage.cost.total, 0);
    if (turnUsd >= bound) return budget.abort();
    if (readSpend === undefined) return;
    try {
      const live = await readSpend();
      if (Math.max(turnUsd, live.billed, live.reportedCost ?? 0) >= bound) budget.abort();
    } catch {
      budget.abort();
    }
  };
  let crash: string | null = null;
  let spent: Awaited<ReturnType<typeof runAgent>>["spent"];
  try {
    const ran = await runAgent({
      ...served,
      cwd,
      id: "pi-solve",
      effort: ask.effort,
      system: prompt,
      opening: ask.instruction,
      tools,
      env,
      toolTree: sandbox?.dirs.overlay ?? sandbox?.toolTree ?? harness.toolTree,
      toolCliStaging: toolCli ? dirs.staged : undefined,
      toolBuild,
      trace: { log, of: "solve" },
      turns,
      most: ask.modelTurns,
      before: checkBudget,
      spending: (readNow) => {
        readSpend = readNow;
      },
      onTurn: () => {
        deadline.onTurn();
        checkBudget().catch(() => undefined);
      },
      onCompact: () => {
        checkBudget().catch(() => undefined);
      },
      onTool: deadline.onTool,
      over: () => said.submitted,
      next: async () => {
        if (said.submitted || prompts >= ask.prompts) return null;
        prompts += 1;
        return NUDGE;
      },
      stops: [deadline.signal, budget.signal],
    });
    crash = ran.thrown;
    spent = ran.spent;
  } finally {
    deadline.stop();
    await env.cleanup?.(BACKGROUND_CONTEXT).catch(() => undefined);
  }
  const trajectory = trajectoryOf(read(log), "solve", "pi-solve", {
    name: "anabasis",
    version: harness.digest,
    model: named,
  });
  writeFileSync(join(ask.logs, "trajectory.json"), `${capturedJsonStringify(trajectory, null, 2)}\n`);
  const endingKind: Ending =
    crash !== null
      ? "crash"
      : said.submitted
        ? "submitted"
        : budget.signal.aborted
          ? "budget"
          : unanswered({
              wallEnded: deadline.signal.aborted,
              silentSeconds: deadline.silentSeconds,
              turnsEnded: turns.length >= (ask.modelTurns ?? Infinity),
              last: turns.at(-1),
            }).kind;
  return {
    ending: endingKind,
    crash,
    harness: harness.digest,
    ...keyIfDefined("buildDigest", built.outputDigest ?? undefined),
    model: named,
    effort: ask.effort,
    sandboxed: ask.sandbox,
    prompts,
    seconds: (performance.now() - started) / 1000,
    ...spent,
  };
}

function probePrograms(programs: readonly string[]): string[] {
  return programs.map((name) => `command -v ${shellQuote(name)} || echo ${shellQuote(`missing: ${name}`)}`);
}

function resolved(prefix: string | undefined, programs: readonly string[]): string {
  return decodeOutput(
    runSync([
      "bash",
      "-c",
      [...(prefix === undefined ? [] : [prefix]), ...probePrograms(programs)].join("; "),
    ]).stdout,
  );
}

async function resolvedSandboxed(
  sandbox: CommandSandbox,
  programs: readonly string[],
  source: string | null,
): Promise<string> {
  if (programs.length === 0) return "";
  let out = "";
  const { exitCode } = await runSandboxed(sandbox, probePrograms(programs).join("; "), {
    timeout: 30,
    onData: (chunk, stream) => {
      if (stream !== "stderr") out += chunk.toString("utf8");
    },
  });
  if (exitCode !== 0) throw new Error(`pi-solve --sandbox dry-run probe exited ${String(exitCode)}`);
  const tree = sandbox.toolTree;
  return source === null || tree === null
    ? out
    : out
        .split("\n")
        .map((line) => (line.startsWith(`${tree}/`) ? source + line.slice(tree.length) : line))
        .join("\n");
}

if (import.meta.main) {
  const ask = asked(Bun.argv.slice(2));
  const result = await solve(ask).catch((error: unknown) => ({
    ending: "crash",
    crash: errorMessage(error),
  }));
  writeFileSync(join(ask.logs, RESULT_FILE), `${capturedJsonStringify(result, null, 2)}\n`);
  const detail =
    "crash" in result && isString(result.crash)
      ? result.crash
      : "reason" in result && isString(result.reason)
        ? result.reason
        : null;
  if (detail !== null) console.error(`pi-solve: ${result.ending}: ${detail}`);
  console.log(`pi-solve: ${result.ending}`);
  runtimeProcess.exitCode = 0;
}
