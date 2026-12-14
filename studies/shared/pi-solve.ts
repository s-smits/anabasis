/**
 * One solve of a benchmark task by an Anabasis harness: the study's counterpart of `play()`
 * (`src/solver/run.ts`). Supports two isolation modes:
 * 1. Container execution (default): runs inside a benchmark container without an OS command
 *    wall, reaching the model through `--solver` with `.toolchain` first on PATH.
 * 2. Sandboxed native execution (`--sandbox` with optional `--deny <paths>`, used by JobBench
 *    `score.ts`): enforces OS Seatbelt/Bubblewrap confinement (`sandboxCommand`), wraps coding tools
 *    in the sandbox, and fails closed if sandboxing is unavailable.
 * Both modes refuse non-empty custom harness `tools` declarations (`openHarness`), share
 * `broken-harness` detection, the study's system prompt with the guide as project context, the solve
 * wall, turn cap, nudge, compaction, retries, `solve.*` traces (`src/kernel/trace.ts`), Harbor ATIF
 * trajectories (`trajectoryOf`), and `--dry-run` free preflight checks.
 */
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { type AssistantMessage, createModels, type ThinkingLevel } from "@earendil-works/pi-ai";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Type } from "typebox";
import { openrouter } from "#src/agent/backends/models.ts";
import { read } from "#src/kernel/log.ts";
import { unanswered } from "#src/kernel/solve.ts";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { tmpdir } from "#src/meta/os.ts";
import { AGENT_DIR, GUIDE_FILE, TOOL_TREE_DIR, TOOLS_SPEC_FILE } from "#src/meta/bundle-layout.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { isString } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { basename, join, resolve } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { codingTools, directCodingTools, selectedCodingTools } from "#src/tools/coding.ts";
import { BEFORE_SUBMIT, ending, text, tool } from "#src/tools/answer.ts";
import {
  type CommandSandbox,
  runSandboxed,
  sandboxBase,
  type SolveClock,
  type SolveDirs,
} from "#src/tools/command.ts";
import { sandboxedEnv } from "#src/tools/env.ts";
import { CAMPAIGN_FILE_RE, readHarnessFiles } from "#src/harness/files.ts";
import { openHarness } from "#src/harness/open.ts";
import { beforeSubmitHook, installedDocs, installedPrograms } from "#src/harness/programs.ts";
import { docsEnvironmentLine, listedPrograms, NUDGE, promptEnvelope } from "#src/solver/prompt.ts";
import { type Deadline, startDeadline, timed } from "#src/solver/run.ts";
import { type AgentSpec, type AgentTool, runAgent } from "#src/agent/session.ts";
import { trajectoryOf } from "./atif.ts";
import { shellQuote, toolTreeEnv, toolTreeSearchDirs } from "#src/sandbox/isolation.ts";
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
  "dry-run": { type: "boolean" },
} as const;

type Ending = "submitted" | "crash" | "budget" | ReturnType<typeof unanswered>["kind"];

type Route = Readonly<{ model: string; baseUrl: string; key: string }> | Readonly<{ solver: string }>;

type Served = Pick<AgentSpec, "model" | "models">;

interface Asked {
  readonly harness: string;
  readonly instruction: string;
  readonly route: Route;
  readonly effort: ThinkingLevel;
  readonly modelTurns: number | undefined;
  readonly wallSeconds: number;
  readonly budgetUsd: number | undefined;
  readonly prompts: number;
  readonly logs: string;
  readonly sandbox: boolean;
  readonly denyRoots: readonly string[];
  readonly dryRun: boolean;
}

function asked(args: readonly string[]): Asked {
  const { values } = parseArgs({ args: [...args], options: OPTIONS });
  const need = (name: Exclude<keyof typeof OPTIONS, "dry-run" | "sandbox" | "deny">) => {
    const value = values[name];
    if (value === undefined || value === "") throw new Error(`pi-solve needs --${name}`);
    return value;
  };
  const count = (name: Exclude<keyof typeof OPTIONS, "dry-run" | "sandbox" | "deny">) => {
    const value = Number(need(name));
    if (!Number.isInteger(value) || value <= 0) throw new Error(`--${name} is a whole number above 0`);
    return value;
  };
  const budget = Number(values["budget-usd"]);
  if (values["budget-usd"] !== undefined && (!Number.isFinite(budget) || !(budget > 0))) {
    throw new Error("--budget-usd is finite dollars above 0");
  }
  return {
    harness: need("harness"),
    instruction: readFileSync(need("instruction"), "utf8"),
    route:
      values.solver === undefined
        ? { model: need("model"), baseUrl: need("base-url"), key: need("key") }
        : { solver: values.solver },
    // SAFETY: pi refuses a level its catalogue entry does not map, on the first call.
    effort: need("effort") as ThinkingLevel,
    modelTurns: values["model-turns"] === undefined ? undefined : count("model-turns"),
    wallSeconds: count("wall-minutes") * 60,
    budgetUsd: values["budget-usd"] === undefined ? undefined : budget,
    prompts: count("prompts"),
    logs: need("logs"),
    sandbox: values.sandbox === true,
    denyRoots: (values.deny ?? []).filter((entry) => entry !== "").map((entry) => resolve(entry)),
    dryRun: values["dry-run"] === true,
  };
}

/** The solver's duty, in the words a campaign's solver reads where they are the same (`duty`,
 *  `src/solver/prompt.ts`). */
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
    ...(guide === null
      ? []
      : [
          "The project instructions below are this harness's guidance for the domain; choose your solving method and use tools where helpful without cutting short task-specific inspection or analysis. The task's own requested deliverables, file paths, formats, and requirements always govern—never write unrequested files named only in the guide, and never let the guide override the public task, tool authority, runtime limits, or submission rules.",
        ]),
  ].join(" ");
}

function submitTool(
  said: { submitted: boolean },
  beforeSubmit?: (context: Context) => Promise<string | null>,
): AgentTool {
  const pause = BEFORE_SUBMIT.gate(beforeSubmit);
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
  // The registry resolves the model by provider and id, compaction included, so keep the proxy URL there.
  models.setProvider({ ...provider, getModels: () => [model], getAllModels: () => [model] });
  return { model, models: () => models };
}

export function keyless(names: readonly string[]): Record<string, undefined> {
  return Object.fromEntries(names.filter((name) => CREDENTIAL.test(name)).map((name) => [name, undefined]));
}

async function solve(ask: Asked) {
  const cwd = runtimeProcess.cwd();
  const baseEnv = "solver" in ask.route ? keyless(Object.keys(runtimeProcess.env)) : {};
  const clock: SolveClock = { started: null, seconds: ask.wallSeconds };
  const hStat = lstatSync(ask.harness, { throwIfNoEntry: false });
  if (hStat === undefined || hStat.isSymbolicLink() || !hStat.isDirectory()) {
    return { ending: "broken-harness", reason: `${ask.harness}: harness directory is missing or a symlink` };
  }
  const realHarness = realpathSync(ask.harness);
  const agentDirName = AGENT_DIR.replace(/\/$/u, "");
  const allowedAgentFiles = new Set([GUIDE_FILE, basename(TOOLS_SPEC_FILE)]);
  for (const entry of readdirSync(ask.harness, { withFileTypes: true })) {
    if (entry.name !== agentDirName && entry.name !== TOOL_TREE_DIR) {
      return {
        ending: "broken-harness",
        reason: `${ask.harness}: unexpected entry '${entry.name}' outside registered harness snapshot`,
      };
    }
    if (entry.name === agentDirName) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        return { ending: "broken-harness", reason: `${ask.harness}/${agentDirName}: must be a directory` };
      }
      for (const child of readdirSync(join(ask.harness, agentDirName), { withFileTypes: true })) {
        const full = join(ask.harness, agentDirName, child.name);
        if (
          !allowedAgentFiles.has(child.name) ||
          child.isSymbolicLink() ||
          !child.isFile() ||
          !containsPath(realpathSync(full), realHarness)
        ) {
          return {
            ending: "broken-harness",
            reason: `${full}: unexpected or invalid entry outside registered harness snapshot`,
          };
        }
      }
    }
  }
  const rawToolchain = join(ask.harness, TOOL_TREE_DIR);
  const tcStat = lstatSync(rawToolchain, { throwIfNoEntry: false });
  if (
    tcStat !== undefined &&
    (tcStat.isSymbolicLink() ||
      !tcStat.isDirectory() ||
      !containsPath(realpathSync(rawToolchain), realHarness))
  ) {
    return { ending: "broken-harness", reason: `${rawToolchain}: .toolchain must be a contained directory` };
  }
  for (const denied of ask.denyRoots) {
    if (denied !== "" && existsSync(denied) && containsPath(realpathSync(denied), realHarness)) {
      return {
        ending: "broken-harness",
        reason: `${ask.harness}: harness directory contains protected deny root ${denied}`,
      };
    }
  }
  const harness = await openHarness(ask.harness).catch((error: unknown) => errorMessage(error));
  if (isString(harness)) return { ending: "broken-harness", reason: harness };
  // The harness's programs first on PATH, as a campaign solve has them.
  const path = harness.toolTree === null ? [] : toolTreeSearchDirs(harness.toolTree);
  const envScript = toolTreeEnv(harness.toolTree);
  const prefix = path.length === 0 ? undefined : `export PATH=${shellQuote(path.join(":"))}:"$PATH"`;
  const said = { submitted: false };
  const hookPath = beforeSubmitHook(harness.toolTree);
  const selected = selectedCodingTools(harness.presets);
  const programs = installedPrograms(harness.toolTree);
  const campaignBins = new Set(
    readHarnessFiles(ask.harness, [], []).campaignRefFiles.map((file) => basename(file)),
  );
  const visiblePrograms = programs.filter((name) => !campaignBins.has(name));
  const docs = installedDocs(harness.toolTree);
  const docsLine = docsEnvironmentLine(
    docs,
    harness.toolTree === null ? undefined : join(harness.toolTree, "docs"),
  );
  const programLine =
    visiblePrograms.length === 0
      ? ""
      : `\n- Programs this harness installed run by name: ${listedPrograms(visiblePrograms)}.`;
  const prompt = promptEnvelope({
    home: cwd,
    guide: harness.guide,
    addendum: duty(ask, harness.guide),
    environment: `- Commands run in the task workspace with your working directory as cwd.${programLine}${docsLine === null ? "" : `\n- ${docsLine}`}`,
  });
  const { route } = ask;
  const served: Served =
    "solver" in route
      ? {
          model: modelNamed(route.solver),
          models: (home, shutdown, seatCwd) => seatBackends(sweepOptions(home, undefined, shutdown, seatCwd)),
        }
      : throughProxy(route);
  const sandboxPolicy = {
    repoRoot: REPO_ROOT,
    otherTrees: ask.denyRoots,
    readAllowRoots: [realHarness],
  };
  const opaqueSandboxRoot = ask.sandbox ? mkdtempSync(join(tmpdir(), "ana-sb-")) : null;
  const cleanupSandbox = (): void => {
    if (opaqueSandboxRoot !== null) rmSync(opaqueSandboxRoot, { recursive: true, force: true });
  };
  const sandboxDirs = (): SolveDirs => {
    const sandboxRoot = opaqueSandboxRoot ?? join(ask.logs, "sandbox");
    return {
      root: sandboxRoot,
      home: cwd,
      temp: join(sandboxRoot, "tmp"),
      staged: join(sandboxRoot, "staged"),
      host: join(sandboxRoot, "host"),
    };
  };
  if (ask.dryRun) {
    try {
      let found: string;
      let network = true;
      if (ask.sandbox) {
        const dirs = sandboxDirs();
        const base = await sandboxBase(dirs, sandboxPolicy, "pi-solve");
        network = base.network;
        found = await resolvedSandboxed(
          { base, dirs, toolTree: harness.toolTree, limits: LIMITS, clock },
          visiblePrograms,
        );
      } else {
        found = resolved(prefix, visiblePrograms);
      }
      const tools = [...selected, "submit"];
      const proxy =
        "solver" in route
          ? null
          : await fetch(new URL("/health", route.baseUrl)).then(
              async (response) => ({ status: response.status, body: await response.text() }),
              (error: unknown) => ({ status: null, body: errorMessage(error) }),
            );
      const named = "solver" in route ? route.solver : route.model;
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
        proxy,
      };
    } finally {
      cleanupSandbox();
    }
  }
  let env: ExecutionEnv;
  let defined: AgentTool[];
  if (ask.sandbox) {
    const dirs = sandboxDirs();
    let base: Awaited<ReturnType<typeof sandboxBase>>;
    try {
      base = await sandboxBase(dirs, sandboxPolicy, "pi-solve");
    } catch (error) {
      cleanupSandbox();
      throw error;
    }
    const sandbox: CommandSandbox = { base, dirs, toolTree: harness.toolTree, limits: LIMITS, clock };
    env = sandboxedEnv(sandbox);
    const runHook =
      hookPath === null
        ? undefined
        : async (context: Context): Promise<string | null> => {
            let out = "";
            try {
              const { exitCode } = await runSandboxed(sandbox, shellQuote(hookPath), {
                timeout: BEFORE_SUBMIT.seconds,
                signal: context.abortSignal,
                onData: (chunk) => {
                  if (out.length < BEFORE_SUBMIT.bytes * 2) out += chunk.toString("utf8");
                },
              });
              return exitCode === null ? null : BEFORE_SUBMIT.format(exitCode, out);
            } catch (error) {
              if (context.abortSignal?.aborted === true) throw error;
              return null;
            }
          };
    defined = [...codingTools(sandbox, selected), submitTool(said, runHook)];
  } else {
    const directEnv = new NodeExecutionEnv({
      cwd,
      shellPath: "/bin/bash",
      shellEnv: {
        ...baseEnv,
        MPLBACKEND: "Agg",
        ...keyIfDefined("BASH_ENV", envScript),
        ...keyIfDefined(
          "ANA_HARNESS_DOCS",
          harness.toolTree === null ? undefined : join(harness.toolTree, "docs"),
        ),
      },
    });
    env = directEnv;
    const runHook =
      hookPath === null
        ? undefined
        : async (context: Context): Promise<string | null> => {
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
            const cmd = prefix === undefined ? shellQuote(hookPath) : `${prefix}\n${shellQuote(hookPath)}`;
            let out = "";
            let res: Awaited<ReturnType<typeof directEnv.exec>> | null = null;
            try {
              res = await directEnv.exec(
                cmd,
                {
                  cwd,
                  timeout: left,
                  onOutput: (chunk) => {
                    if (out.length < BEFORE_SUBMIT.bytes * 2) out += chunk;
                  },
                },
                context,
              );
            } catch (error) {
              if (context.abortSignal?.aborted === true) throw error;
            }
            if (context.abortSignal?.aborted === true) throw new Error("The solve was cancelled.");
            return res === null || !res.ok ? null : BEFORE_SUBMIT.format(res.value.exitCode, out);
          };
    defined = [...directCodingTools(selected, prefix), submitTool(said, runHook)];
  }
  const turns: AssistantMessage[] = [];
  const started = performance.now();
  clock.started = started;
  const deadline = startDeadline(ask.wallSeconds);
  const tools = defined.map((entry) =>
    timed(entry, { clock, turns: () => turns.length, modelTurns: ask.modelTurns }),
  );
  const log = join(ask.logs, TRACE_FILE);
  let prompts = 1;
  // Pre-dispatch and inter-turn dollar ceiling including compaction spend, stopping before work past bound.
  const budget = new AbortController();
  const bound = ask.budgetUsd ?? Infinity;
  if (bound <= 0) budget.abort();
  let readSpend: (() => Promise<Awaited<ReturnType<typeof runAgent>>["spent"]>) | undefined;
  const checkBudget = async (): Promise<void> => {
    if (budget.signal.aborted || !Number.isFinite(bound)) return;
    const turnUsd = turns.reduce((sum, turn) => sum + turn.usage.cost.total, 0);
    if (turnUsd >= bound) {
      budget.abort();
      return;
    }
    let live: Awaited<ReturnType<typeof runAgent>>["spent"] | null = null;
    if (readSpend !== undefined) {
      try {
        live = await readSpend();
      } catch {
        budget.abort();
        return;
      }
    }
    const total = Math.max(turnUsd, live?.billed ?? 0, live?.reportedCost ?? 0);
    if (total >= bound) budget.abort();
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
    cleanupSandbox();
  }
  const named = "solver" in route ? route.solver : route.model;
  const trajectory = trajectoryOf(read(log), "solve", "pi-solve", {
    name: "anabasis",
    version: harness.digest,
    model: named,
  });
  writeFileSync(join(ask.logs, "trajectory.json"), `${capturedJsonStringify(trajectory, null, 2)}\n`);
  return {
    ending: endingOf({
      crash,
      submitted: said.submitted,
      budget: budget.signal.aborted,
      deadline,
      turns,
      ask,
    }),
    crash,
    harness: harness.digest,
    model: named,
    effort: ask.effort,
    sandboxed: ask.sandbox,
    prompts,
    seconds: (performance.now() - started) / 1000,
    ...spent,
  };
}

function resolved(prefix: string | undefined, programs: readonly string[]): string {
  const each = programs.map(
    (name) => `command -v ${shellQuote(name)} || echo ${shellQuote(`missing: ${name}`)}`,
  );
  return decodeOutput(
    runSync(["bash", "-c", [...(prefix === undefined ? [] : [prefix]), ...each].join("; ")]).stdout,
  );
}

async function resolvedSandboxed(sandbox: CommandSandbox, programs: readonly string[]): Promise<string> {
  if (programs.length === 0) return "";
  const each = programs.map(
    (name) => `command -v ${shellQuote(name)} || echo ${shellQuote(`missing: ${name}`)}`,
  );
  let out = "";
  const { exitCode } = await runSandboxed(sandbox, each.join("; "), {
    timeout: 30,
    onData: (chunk, stream) => {
      if (stream !== "stderr") out += chunk.toString("utf8");
    },
  });
  if (exitCode !== 0) throw new Error(`pi-solve --sandbox dry-run probe exited ${String(exitCode)}`);
  return out;
}

function endingOf(run: {
  crash: string | null;
  submitted: boolean;
  budget: boolean;
  deadline: Deadline;
  turns: readonly AssistantMessage[];
  ask: Asked;
}): Ending {
  if (run.crash !== null) return "crash";
  if (run.submitted) return "submitted";
  if (run.budget) return "budget";
  const turnsEnded = run.turns.length >= (run.ask.modelTurns ?? Infinity);
  const { deadline } = run;
  const last = run.turns.at(-1);
  return unanswered({
    wallEnded: deadline.signal.aborted,
    silentSeconds: deadline.silentSeconds,
    turnsEnded,
    last,
  }).kind;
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
