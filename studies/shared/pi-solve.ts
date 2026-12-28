import { endHolders, removeWhole, type SolveDirs } from "#src/sandbox/policy.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, ThinkingLevel } from "@earendil-works/pi-ai";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Type } from "typebox";
import { unanswered } from "#src/kernel/solve.ts";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "#src/meta/filesystem.ts";
import { tmpdir } from "#src/meta/os.ts";
import { errorMessage, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { isString, keyIfDefined } from "#src/meta/json-shape.ts";
import { join, resolve } from "#src/meta/path.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import {
  codingTools,
  directCodingTools,
  ending,
  selectedCodingTools,
  tavilySearchTools,
  text,
  tool,
} from "#src/tools/answer.ts";
import {
  type CommandSandbox,
  networkReach,
  runSandboxed,
  sandboxBase,
  type SolveClock,
  solverSandbox,
} from "#src/tools/command.ts";
import { sandboxedEnv } from "#src/tools/env.ts";
import { CAMPAIGN_FILE_RE } from "#src/harness/files.ts";
import { harnessCapabilities, openHarness } from "#src/harness/programs.ts";
import { materializeToolchain } from "#src/harness/setup.ts";
import { NUDGE, promptEnvelope, sandboxEnvironment } from "#src/solver/prompt.ts";
import { startDeadline, timed } from "#src/solver/run.ts";
import { webSearchOf } from "#src/agent/backends/antigravity-auth.ts";
import { type AgentTool, runAgent } from "#src/agent/session.ts";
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
  solver: { type: "string" },
  effort: { type: "string" },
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
  const budgetUsd = values["budget-usd"] === undefined ? undefined : Number(values["budget-usd"]);
  if (budgetUsd !== undefined && (!Number.isFinite(budgetUsd) || !(budgetUsd > 0)))
    throw new Error("--budget-usd is finite dollars above 0");
  const harness = need("harness");
  return {
    harness,
    instruction: readFileSync(need("instruction"), "utf8"),
    solver: need("solver"),
    // SAFETY: pi refuses a level its catalogue entry does not map, on the first call.
    effort: need("effort") as ThinkingLevel,
    wallSeconds: count("wall-minutes") * 60,
    budgetUsd,
    prompts: count("prompts"),
    logs: need("logs"),
    sandbox: values.sandbox === true,
    denyRoots: (values.deny ?? []).filter(Boolean).map((entry) => resolve(entry)),
    denyDomains: (values["deny-domain"] ?? []).map((entry) => entry.trim()).filter(Boolean),
    externalWebSearch: values["external-web-search"] === true,
    expectedBuildDigest:
      values["expected-build-digest"] === undefined || values["expected-build-digest"] === ""
        ? undefined
        : values["expected-build-digest"],
    dryRun: values["dry-run"] === true,
  };
}

function duty(ask: Asked, guide: string | null): string {
  const mins = String(Math.round(ask.wallSeconds / 60));
  return [
    "Complete the task the first message gives with the available tools; the method is yours to choose.",
    "For source code or files, write complete working files, not fragments or descriptions.",
    "Your work is graded as the working directory and the files the task names stand when the task ends, by checks you cannot see; call submit when it is complete.",
    ...(guide !== null && CAMPAIGN_REF_RE.test(guide)
      ? [
          "This task has no input.json, public/ folder, or answer.json: the first message is the whole task, and the files you leave are the answer, whatever a guide says of them.",
        ]
      : []),
    `The case has ${mins} minutes of solve time. Every tool result ends with how much of it is used. When it runs out the task ends with the files as they stand.`,
  ].join(" ");
}

function submitTool(said: { submitted: boolean }): AgentTool {
  return tool({
    name: "submit",
    description: "End the task: the working directory and the files the task names are graded as they stand.",
    parameters: Type.Object({}),
    execute: async () => {
      said.submitted = true;
      return ending(text("Submitted."));
    },
  });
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
    return { ending: "broken-harness", reason: errorMessage(error), billed: 0 };
  }
  const harness = await openHarness(ask.harness).catch((error: unknown) => errorMessage(error));
  if (isString(harness)) return { ending: "broken-harness", reason: harness, billed: 0 };
  const built = await materializeToolchain(harness.toolTree, {
    repoRoot: REPO_ROOT,
    otherTrees: ask.denyRoots,
  }).catch((error: unknown) => errorMessage(error));
  if (isString(built)) {
    return {
      ending: ask.expectedBuildDigest !== undefined ? "build-drift" : "broken-harness",
      reason: built,
      billed: 0,
    };
  }
  if (ask.expectedBuildDigest !== undefined && built.outputDigest !== ask.expectedBuildDigest) {
    return {
      ending: "build-drift",
      reason: `toolchain build digest changed (expected ${ask.expectedBuildDigest}, got ${built.outputDigest ?? "none"})`,
      billed: 0,
    };
  }
  const toolBuild = built.buildDir;
  const path = toolchainSearchDirs(harness.toolTree, toolBuild);
  const envScript = toolTreeEnv(harness.toolTree);
  const said = { submitted: false };
  const capabilities = harnessCapabilities(ask.harness, harness, toolBuild);
  const selected = selectedCodingTools(harness.presets);
  const visiblePrograms = capabilities.programs;
  const model = modelNamed(ask.solver);
  const searchTools = tavilySearchTools(model.provider, ask.externalWebSearch, ask.denyDomains);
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
  const prompt = promptEnvelope({
    guide: harness.guide,
    capabilities: ask.sandbox ? capabilities : { ...capabilities, editable: false },
    addendum: duty(ask, harness.guide),
    environment: sandboxEnvironment({
      search: webSearchOf(model.provider, ask.externalWebSearch),
      ...(sandbox === null
        ? { sandboxed: false }
        : { limits: LIMITS, wallSeconds: ask.wallSeconds, network: await networkReach(sandbox) }),
    }),
  });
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
    return {
      ending: "dry-run",
      harness: harness.digest,
      model: ask.solver,
      effort: ask.effort,
      sandboxed: ask.sandbox,
      network,
      tools,
      prompt,
      found,
      ...keyIfDefined("toolBuild", toolBuild ?? undefined),
      ...keyIfDefined("buildDigest", built.outputDigest ?? undefined),
    };
  }
  const turns: AssistantMessage[] = [];
  const env: ExecutionEnv =
    sandbox === null
      ? new NodeExecutionEnv({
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
            ...keyIfDefined(
              "PYTHONPATH",
              harness.toolTree === null
                ? undefined
                : [join(harness.toolTree, "lib"), runtimeProcess.env.PYTHONPATH].filter(Boolean).join(":"),
            ),
          },
        })
      : sandboxedEnv(sandbox);
  const defined = [
    ...(sandbox === null
      ? directCodingTools(selected, prefix, harness.tools)
      : codingTools(sandbox, selected, harness.tools)),
    ...searchTools,
    submitTool(said),
  ];
  const started = performance.now();
  clock.started = started;
  const deadline = startDeadline(ask.wallSeconds);
  const tools = defined.map((entry) =>
    timed(entry, { clock, turns: () => turns.length, modelTurns: undefined }),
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
  const safeBudget = (): void => {
    checkBudget().catch(() => undefined);
  };
  const stops = [deadline.signal, budget.signal];
  let crash: string | null = null;
  let spent: Awaited<ReturnType<typeof runAgent>>["spent"];
  try {
    const ran = await runAgent({
      model,
      models: (home, shutdown, seatCwd) => seatBackends(sweepOptions(home, undefined, shutdown, seatCwd)),
      cwd,
      id: "pi-solve",
      effort: ask.effort,
      system: prompt,
      opening: ask.instruction,
      tools,
      env,
      toolTree: sandbox?.dirs.overlay ?? sandbox?.toolTree ?? harness.toolTree,
      toolBuild,
      trace: { log, of: "solve" },
      turns,
      before: checkBudget,
      spending: (readNow) => {
        readSpend = readNow;
      },
      onTurn: () => {
        deadline.onTurn();
        safeBudget();
      },
      onCompact: safeBudget,
      onTool: deadline.onTool,
      over: () => said.submitted,
      next: async () => {
        if (said.submitted || prompts >= ask.prompts) return null;
        prompts += 1;
        return NUDGE;
      },
      stops,
    });
    crash = ran.thrown;
    spent = ran.spent;
  } finally {
    deadline.stop();
    await env.cleanup?.(BACKGROUND_CONTEXT).catch(() => undefined);
    if (ask.sandbox) endHolders([dirs.root, dirs.home]);
  }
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
              turnsEnded: false,
              last: turns.at(-1),
            }).kind;
  return {
    ending: endingKind,
    crash,
    harness: harness.digest,
    ...keyIfDefined("buildDigest", built.outputDigest ?? undefined),
    model: ask.solver,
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
    billed: 0,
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
