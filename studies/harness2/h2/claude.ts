import { errorMessage } from "#src/meta/runtime-values.ts";
import {
  appendFileSync,
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { isNumber, isRecord, isString, type JsonObject, type JsonValue } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { basename, dirname, join, relative, resolve } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { capturedSpawn, runtimeProcess } from "#src/meta/process.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { killProcessGroupId, terminateAndReapProcessGroupId } from "#src/meta/subprocess.ts";
import { sha256, sha256OfFile, treeContent } from "#src/meta/digest.ts";
import { isTerminalSolverOutcome } from "#tools/runs/bench-store.ts";
import { hasSymlinkInTree } from "../../shared/bundle.ts";
import { pyDumps, pyLen, pySlice, pyStr, pyStrip, splitLines, truthy, walkFiles } from "./py.ts";
import { installTree } from "./tree.ts";

export interface Claude {
  readonly bin: string;
  readonly model: string;
  readonly effort: string;
  readonly budgetUsd: string;
  readonly timeoutS: number;
  readonly env: Readonly<Record<string, string>>;
}

export interface RolloutBinding {
  readonly arm: string;
  readonly harness: string;
  readonly portableHarness?: string | undefined;
  readonly condition: string;
  readonly inputDigest?: string | undefined;
}

export interface RolloutPlace {
  readonly store: string;
  readonly storeRoot?: string | undefined;
  readonly task: string;
  readonly label: string;
  readonly binding?: RolloutBinding | undefined;
  readonly onDispatch?: (() => void) | undefined;
  readonly stopOnUnknownCost?: boolean | undefined;
  readonly priorAttempts?: number | undefined;
  readonly priorSpentUsd?: number | undefined;
  readonly maxTaskBudgetUsd?: number | undefined;
  readonly maxRefusals?: number | undefined;
}

export interface Reply {
  readonly text: string;
  readonly costUsd: number;
  readonly attempts: number;
  readonly workspace: string | null;
}

export const REFUSED = "refused";

export interface Agent {
  readonly stage?: (treeDir: string, workspace: string) => void;
  readonly argv: (
    ask: Readonly<Record<"prompt" | "treeDir" | "workspace" | "traj", string>> & {
      readonly budgetUsd?: string | undefined;
    },
  ) => string[];
  readonly seen: (traj: string) => Omit<ReturnType<typeof summarize>, "costUsd"> & {
    readonly costUsd: number | null;
  };
}

const IMPROVER_EFFORT = "high";
const IMPROVER_SCRUB = new Set([
  "HARNESS2_JUDGE_API_KEY",
  "HARNESS2_BRIDGE_KEY",
  "HARNESS2_CODEX_API_KEY",
  "HARNESS2_WB_CLAUDE_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "SLACK_BOT_TOKEN",
  "SLACK_WEBHOOK_URL",
  "JIRA_API_TOKEN",
]);
const NESTED = new Set(["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"]);
const TASK_FOLDER = "task_folder";
const OBS_TRUNC = 50_000;
const MAX_CHARS = 8_000_000;
const ARGS_TRUNC = 2000;
const ROLLOUT_ATTEMPTS = 2;
const GRACE_MS = 30_000;
const ROLLOUT_PROMPT = `=== TASK FOLDER ===
{task_folder}

=== INSTRUCTIONS ===
1. Read the TASK_INSTRUCTIONS.txt file in the task folder above
2. Based on the Reference Files section in TASK_INSTRUCTIONS.txt, read the corresponding files from the same task folder using appropriate tools.
3. Complete the task as specified in TASK_INSTRUCTIONS.txt
4. Only save the final deliverables to the output directory specified below. Do not save any intermediate or temporary files.

=== OUTPUT DIRECTORY ===
{output_dir}

IMPORTANT:
- All reference files are in the task folder: {task_folder}
- Only save the final deliverables to the output directory {output_dir}. Do not save any intermediate or temporary files.
- You MUST only access files within {workspace} or search online for new reference files if you find needed. Do NOT access any files or directories in this system outside of this path.
- If you encounter ambiguous or conflicting information, analyze the conflict, explain your reasoning, and justify the approach you choose.
- If a file cannot be read directly (e.g., .xlsx, .docx, .db, .pptx), use appropriate tools, MCP servers, or code to extract and process its contents.`;

function truncated(chars: number): string {
  return `…(+${chars} chars — render truncation)`;
}

function clip(value: JsonValue | undefined, limit: number): string {
  const text = (value === undefined || value === null ? "" : pyStr(value)).replaceAll("\0", "");
  const length = pyLen(text);
  return limit <= 0 || length <= limit ? text : pySlice(text, 0, limit) + truncated(length - limit);
}

function count(value: JsonValue | undefined): number {
  if (!truthy(value)) return 0;
  if (Array.isArray(value)) return value.length;
  return isRecord(value) ? Object.keys(value).length : pyLen(pyStr(value));
}

function resultText(content: JsonValue | undefined): string {
  if (isString(content)) return content;
  if (!Array.isArray(content)) {
    return content === undefined || content === null ? "" : pyDumps(content, { ascii: "raw" });
  }
  return content
    .flatMap((block) => {
      if (isString(block)) return [block];
      if (!isRecord(block)) return [];
      if (block.type === "text") return [truthy(block.text) ? pyStr(block.text) : ""];
      return block.type === "image" ? ["(image)"] : [];
    })
    .join("\n");
}

function toolArgs(name: string, input: JsonValue | undefined): string {
  if (isRecord(input)) {
    if (name === "Bash" && isString(input.command)) return input.command;
    if (Object.keys(input).every((key) => key === "file_path") && isString(input.file_path)) {
      return input.file_path;
    }
  }
  return input === undefined || input === null ? "" : pyDumps(input, { ascii: "raw" });
}

export function parseEvents(path: string): JsonObject[] {
  const events: JsonObject[] = [];
  for (const raw of splitLines(readFileSync(path, "utf8").replaceAll("\0", ""))) {
    const line = pyStrip(raw);
    if (!line.startsWith("{")) continue;
    try {
      const event = capturedJsonParse(line);
      if (isRecord(event) && isString(event.type)) events.push(event);
    } catch {
      // A line that is not JSON is junk in Python too.
    }
  }
  return events;
}

function texts(value: JsonValue | undefined): string {
  return truthy(value) ? pyStr(value) : "";
}

function systemLine(event: JsonObject): string | null {
  if (event.subtype === "init") {
    return `[HARNESS] session init | model=${pyStr(event.model)} | skills=${count(event.skills)} agents=${count(event.agents)}`;
  }
  if (event.subtype === "compact_boundary") return "[HARNESS] context compacted";
  if (event.subtype !== "hook_response") return null;
  const out = [event.output, event.stdout, event.stderr].find((value) => truthy(value)) ?? "";
  const name = [event.hook_name, event.hook_event].find((value) => truthy(value)) ?? "";
  const tail = pyStrip(pyStr(out)) === "" ? "" : `: ${clip(out, OBS_TRUNC)}`;
  return `[HARNESS] hook ${pyStr(name)} exit=${pyStr(event.exit_code)}${tail}`;
}

function blockLines(event: JsonObject, sub: string): string[] {
  const message = isRecord(event.message) ? event.message : {};
  const { content } = message;
  if (event.type === "user" && isString(content)) {
    return pyStrip(content) === "" ? [] : [`${sub}[USER] ${clip(content, OBS_TRUNC)}`];
  }
  if (!Array.isArray(content)) return [];
  return content.flatMap((block): string[] => {
    if (!isRecord(block)) return [];
    if (event.type === "assistant") {
      if (block.type === "text" && pyStrip(texts(block.text)) !== "") {
        return [`${sub}[ASSISTANT] ${clip(block.text, OBS_TRUNC)}`];
      }
      if (block.type === "thinking" && pyStrip(texts(block.thinking)) !== "") {
        return [`${sub}[THINKING] ${clip(block.thinking, OBS_TRUNC)}`];
      }
      if (block.type !== "tool_use") return [];
      const name = texts(block.name) || "tool";
      return [`${sub}[ACTION] ${name}(${clip(toolArgs(name, block.input), ARGS_TRUNC)})`];
    }
    if (block.type === "tool_result") {
      return [
        `${sub}[${truthy(block.is_error) ? "OBSERVATION ERROR" : "OBSERVATION"}] ${clip(resultText(block.content), OBS_TRUNC)}`,
      ];
    }
    return block.type === "text" && pyStrip(texts(block.text)) !== ""
      ? [`${sub}[USER] ${clip(block.text, OBS_TRUNC)}`]
      : [];
  });
}

function resultLines(event: JsonObject): string[] {
  const usage = isRecord(event.usage) ? event.usage : {};
  const line = `[HARNESS] session ${pyStr(event.subtype)} | turns=${pyStr(event.num_turns)} cost_usd=${pyStr(event.total_cost_usd)} | tokens in=${pyStr(usage.input_tokens)} cache_read=${pyStr(usage.cache_read_input_tokens)} cache_write=${pyStr(usage.cache_creation_input_tokens)} out=${pyStr(usage.output_tokens)}`;
  if (!truthy(event.is_error)) return [line];
  return [line, `[ERROR] ${clip(truthy(event.result) ? event.result : event.subtype, 1000)}`];
}

export function renderEvents(path: string): string {
  let events: JsonObject[];
  try {
    events = parseEvents(path);
  } catch (error) {
    return `(failed to read trajectory: ${errorMessage(error)})`;
  }
  const lines = events.flatMap((event): string[] => {
    const sub = truthy(event.parent_tool_use_id) ? "[SUBAGENT] " : "";
    if (event.type === "system") return [systemLine(event) ?? []].flat();
    if (event.type === "assistant" || event.type === "user") return blockLines(event, sub);
    return event.type === "result" ? resultLines(event) : [];
  });
  const rendered = pyStrip(lines.join("\n"));
  if (rendered === "") return "(no parseable events in trajectory)";
  const length = pyLen(rendered);
  return length > MAX_CHARS
    ? `${pySlice(rendered, 0, MAX_CHARS)}\n${truncated(length - MAX_CHARS)}`
    : rendered;
}

export function summarize(path: string): {
  turns: number;
  subtype: string;
  tools: number;
  costUsd: number | null;
} {
  let events: JsonObject[];
  try {
    events = parseEvents(path);
  } catch {
    events = [];
  }
  let tools = 0;
  let result: JsonObject = {};
  for (const event of events) {
    const message = isRecord(event.message) ? event.message : {};
    if (event.type === "assistant" && Array.isArray(message.content)) {
      tools += message.content.filter((block) => isRecord(block) && block.type === "tool_use").length;
    } else if (event.type === "result") result = event;
  }
  const rawCost = result.total_cost_usd;
  return {
    turns: isNumber(result.num_turns) ? Math.trunc(result.num_turns) : 0,
    subtype:
      truthy(result.is_error) && ["success", "error_during_execution"].includes(pyStr(result.subtype))
        ? REFUSED
        : pyStr(result.subtype),
    tools,
    costUsd: isNumber(rawCost) && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null,
  };
}

async function exitedWithin(child: Bun.Subprocess, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    await Promise.race([child.exited, Bun.sleep(Math.min(1000, deadline - Date.now()))]);
  }
  return child.exitCode !== null || child.signalCode !== null;
}

export async function inGroup(
  argv: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    stdin?: string;
    stdout: string;
    stderr: string;
    timeoutS: number;
    onSpawned?: () => void;
  },
): Promise<number> {
  const child = capturedSpawn([...argv], {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdin: options.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
    stdout: Bun.file(options.stdout),
    stderr: Bun.file(options.stderr),
  });
  try {
    options.onSpawned?.();
  } catch (error) {
    await terminateAndReapProcessGroupId(child.pid);
    await child.exited;
    throw error;
  }
  if (await exitedWithin(child, options.timeoutS * 1000)) return await child.exited;
  killProcessGroupId(child.pid, "SIGTERM");
  if (!(await exitedWithin(child, GRACE_MS))) await terminateAndReapProcessGroupId(child.pid);
  await child.exited;
  return 124;
}

function nonEmpty(dir: string): boolean {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  return (
    stat !== undefined &&
    !stat.isSymbolicLink() &&
    stat.isDirectory() &&
    readdirSync(dir).some((entry) => !entry.startsWith("."))
  );
}

function stamp(at: Date, form: "file" | "clock"): string {
  const two = (value: number): string => String(value).padStart(2, "0");
  const clock = `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
  if (form === "clock") return clock;
  return `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}_${clock.replaceAll(":", "")}`;
}

function claudeCode(claude: Claude): Agent {
  return {
    stage: installTree,
    argv: ({ prompt, workspace, budgetUsd }) => {
      const effectiveBudget = budgetUsd ?? claude.budgetUsd;
      return [
        claude.bin,
        "-p",
        prompt,
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-hook-events",
        "--dangerously-skip-permissions",
        "--setting-sources",
        "project",
        "--strict-mcp-config",
        "--no-session-persistence",
        "--add-dir",
        workspace,
        ...(claude.model === "" ? [] : ["--model", claude.model]),
        ...(claude.effort === "" ? [] : ["--effort", claude.effort]),
        ...(effectiveBudget === "" ? [] : ["--max-budget-usd", effectiveBudget]),
      ];
    },
    seen: summarize,
  };
}

function formatCostUsd(value: number): string {
  const full = value.toFixed(12).replace(/0+$/u, "");
  const dot = full.indexOf(".");
  if (dot === -1) return `${full}.0000`;
  const frac = full.slice(dot + 1);
  return frac.length < 4 ? `${full}${"0".repeat(4 - frac.length)}` : full;
}

const NON_RETRYABLE_TERMINAL = new Set([
  "wall-ended",
  "context-ended",
  "turns-ended",
  "broken-harness",
  "error_max_turns",
  "error_max_budget_usd",
  "error_max_structured_output_retries",
]);

function allocateRolloutLog(logDir: string, prefix: string, stampStr: string): string {
  mkdirSync(logDir, { recursive: true });
  for (let seq = 1; seq < 10_000; seq += 1) {
    const suffix = seq === 1 ? "" : `_${String(seq).padStart(4, "0")}`;
    const candidate = join(logDir, `${prefix}${stampStr}${suffix}.log`);
    try {
      const fd = openSync(candidate, "wx");
      closeSync(fd);
      return candidate;
    } catch (error) {
      if (isRecord(error) && error.code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error(`${logDir}: failed to allocate unique rollout log for ${prefix}`);
}

function assertContainedDirUnder(root: string, targetDir: string, create = false): void {
  const realRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const rel = relative(resolve(root), resolve(targetDir));
  if (rel.startsWith("..") || rel.startsWith("/")) {
    throw new Error(`${targetDir}: escapes store root ${root}`);
  }
  let cur = resolve(root);
  for (const part of rel === "" ? [] : rel.split("/")) {
    if (part === "" || part === ".") continue;
    cur = join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st !== undefined && (st.isSymbolicLink() || !st.isDirectory())) {
      throw new Error(`${cur}: refusing to traverse symlink or non-directory inside ${root}`);
    }
  }
  if (create) mkdirSync(targetDir, { recursive: true });
  if (existsSync(targetDir) && !containsPath(realpathSync(targetDir), realRoot)) {
    throw new Error(`${targetDir}: resolves outside store root ${root}`);
  }
}

function assertNotSymlinkLeaf(path: string): void {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st?.isSymbolicLink() === true) {
    throw new Error(`${path}: refusing symlink leaf during rollout`);
  }
}

function effectiveAttemptBudget(
  claudeBudget: string,
  remainingUsd: number,
  taskCap: number,
  perAttemptBudget: number,
  hasAttemptBudget: boolean,
): string {
  if (hasAttemptBudget) {
    return remainingUsd < perAttemptBudget ? formatCostUsd(remainingUsd) : claudeBudget;
  }
  return Number.isFinite(taskCap) ? formatCostUsd(remainingUsd) : claudeBudget;
}

function nextTrajFile(trajDir: string, name: string, label: string, attempt: number): string {
  const stampStr = stamp(new Date(), "file");
  let traj = join(trajDir, `${name}_${label}_attempt${attempt}_${stampStr}.jsonl`);
  for (let seq = 2; existsSync(traj); seq += 1) {
    traj = join(trajDir, `${name}_${label}_attempt${attempt}_${stampStr}_${seq}.jsonl`);
  }
  assertNotSymlinkLeaf(traj);
  return traj;
}

async function runRolloutAttempt(args: {
  readonly place: RolloutPlace;
  readonly treeDir: string;
  readonly taskDir: string;
  readonly trajDir: string;
  readonly name: string;
  readonly logFile: string;
  readonly log: (line: string) => void;
  readonly claude: Claude;
  readonly agent: Agent;
  readonly attempt: number;
  readonly effectiveBudgetUsd: string;
}): Promise<{
  readonly code: number;
  readonly seen: ReturnType<Agent["seen"]>;
  readonly deliveredWorkspace: string | null;
}> {
  const { place, treeDir, taskDir, trajDir, name, logFile, log, claude, agent, attempt, effectiveBudgetUsd } =
    args;
  const workspace = mkdtempSync(join(tmpdir(), "hevo_ws_cc", `${name}_`));
  let keepWorkspace = false;
  try {
    const output = join(workspace, "output");
    const wsTaskDir = join(workspace, TASK_FOLDER);
    mkdirSync(output, { recursive: true });
    cpSync(taskDir, wsTaskDir, { recursive: true });
    if (
      place.binding?.inputDigest !== undefined &&
      hashJsonValue(treeContent(wsTaskDir)) !== place.binding.inputDigest
    ) {
      throw new Error(
        `${place.task} (${place.label}): workspace task inputs changed before attempt ${attempt}`,
      );
    }
    agent.stage?.(treeDir, workspace);
    const traj = nextTrajFile(trajDir, name, place.label, attempt);
    const stderrFile = `${logFile}.stderr`;
    const stderrLogFile = `${logFile}.stderr.log`;
    assertNotSymlinkLeaf(stderrFile);
    assertNotSymlinkLeaf(stderrLogFile);
    const prompt = ROLLOUT_PROMPT.replaceAll("{task_folder}", wsTaskDir)
      .replaceAll("{output_dir}", output)
      .replaceAll("{workspace}", workspace);
    const argv = agent.argv({ prompt, treeDir, workspace, traj, budgetUsd: effectiveBudgetUsd });
    const code = await inGroup(argv, {
      cwd: workspace,
      env: {
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
        ...Object.fromEntries(Object.entries(claude.env).filter(([key]) => !NESTED.has(key))),
      },
      stdout: traj,
      stderr: stderrFile,
      timeoutS: claude.timeoutS,
      onSpawned: () => {
        place.onDispatch?.();
        log(
          `[${stamp(new Date(), "clock")}] run ${place.task} (${place.label}) attempt ${attempt} -> ${traj}`,
        );
      },
    });
    if (existsSync(stderrFile)) {
      assertNotSymlinkLeaf(stderrFile);
      assertNotSymlinkLeaf(stderrLogFile);
      const stderrBytes = readFileSync(stderrFile);
      if (stderrBytes.length > 0) appendFileSync(stderrLogFile, stderrBytes);
      rmSync(stderrFile);
    }
    const seen = agent.seen(traj);
    const costText = seen.costUsd === null ? "unknown" : formatCostUsd(seen.costUsd);
    log(
      `[${stamp(new Date(), "clock")}] attempt ${attempt}: rc=${code} result=${seen.subtype} turns=${seen.turns} tools=${seen.tools} cost_usd=${costText}`,
    );
    const unknownStopped =
      (seen.costUsd === null || seen.subtype === "None") && place.stopOnUnknownCost === true;
    const deliveredWorkspace =
      !unknownStopped && seen.subtype !== REFUSED && nonEmpty(output) ? workspace : null;
    if (deliveredWorkspace !== null) keepWorkspace = true;
    return { code, seen, deliveredWorkspace };
  } finally {
    if (!keepWorkspace) rmSync(workspace, { recursive: true, force: true });
  }
}

export async function rollout(
  place: RolloutPlace,
  treeDir: string,
  claude: Claude,
  agent: Agent = claudeCode(claude),
): Promise<number> {
  const root = place.storeRoot ?? place.store;
  const taskDir = join(place.store, place.task, TASK_FOLDER);
  const name = place.task.replaceAll("/", "_");
  const finalDir = join(place.store, place.task, "model_output", place.label);
  const trajDir = join(place.store, place.task, "model_traj", place.label);
  const logDir = join(place.store, ".harness2-logs");
  assertContainedDirUnder(root, place.store, true);
  assertContainedDirUnder(root, dirname(finalDir), true);
  assertContainedDirUnder(root, trajDir, true);
  assertContainedDirUnder(root, logDir, true);
  assertNotSymlinkLeaf(finalDir);
  const priorAttempts = Math.max(0, place.priorAttempts ?? 0);
  const maxAttempts = Math.max(0, ROLLOUT_ATTEMPTS - priorAttempts);
  if (maxAttempts === 0) {
    throw new Error(
      `${place.task} (${place.label}): rollout attempts exhausted (${String(priorAttempts)}/${String(ROLLOUT_ATTEMPTS)})`,
    );
  }
  const maxRefusals = place.maxRefusals === undefined ? ROLLOUT_ATTEMPTS : Math.max(0, place.maxRefusals);
  if (maxRefusals === 0) {
    throw new Error(`${place.task} (${place.label}): provider refusal allowance exhausted`);
  }
  const logPrefix = `hevo_${name}_${place.label}_`;
  const logFile = allocateRolloutLog(logDir, logPrefix, stamp(new Date(), "file"));
  const log = (line: string): void => appendFileSync(logFile, `${line}\n`);
  mkdirSync(join(tmpdir(), "hevo_ws_cc"), { recursive: true });
  let deliveredWorkspace: string | null = null;
  let billed = 0;
  let solverAttempts = 0;
  let totalRuns = 0;
  let refusalsInBatch = 0;
  let budgetExhausted = false;
  let nonRetryableTerminal = false;
  let lastSubtype = "None";
  let lastTerminalSubtype: string | null = null;
  const priorSpentUsd = Math.max(0, place.priorSpentUsd ?? 0);
  const perAttemptBudget = Number(claude.budgetUsd);
  const hasAttemptBudget =
    claude.budgetUsd !== "" && Number.isFinite(perAttemptBudget) && perAttemptBudget > 0;
  const taskCap =
    place.maxTaskBudgetUsd !== undefined
      ? Math.max(0, place.maxTaskBudgetUsd)
      : hasAttemptBudget
        ? ROLLOUT_ATTEMPTS * perAttemptBudget
        : Number.POSITIVE_INFINITY;
  try {
    while (solverAttempts < maxAttempts && refusalsInBatch < maxRefusals) {
      const remainingUsd = Math.max(0, taskCap - (priorSpentUsd + billed));
      if (Number.isFinite(taskCap) && remainingUsd <= 0) {
        budgetExhausted = true;
        log(`[${stamp(new Date(), "clock")}] BUDGET SPENT ${place.task}; not retrying`);
        break;
      }
      totalRuns += 1;
      const effectiveBudgetUsd = effectiveAttemptBudget(
        claude.budgetUsd,
        remainingUsd,
        taskCap,
        perAttemptBudget,
        hasAttemptBudget,
      );
      const ran = await runRolloutAttempt({
        place,
        treeDir,
        taskDir,
        trajDir,
        name,
        logFile,
        log,
        claude,
        agent,
        attempt: totalRuns,
        effectiveBudgetUsd,
      });
      const { code, seen } = ran;
      lastSubtype = seen.subtype;
      if (isTerminalSolverOutcome(seen.subtype)) lastTerminalSubtype = seen.subtype;
      if (seen.costUsd !== null) billed += seen.costUsd;
      if ((seen.costUsd === null || seen.subtype === "None") && place.stopOnUnknownCost === true) {
        log(`[${stamp(new Date(), "clock")}] UNKNOWN COST ${place.task}; not retrying`);
        break;
      }
      if (seen.subtype === REFUSED) {
        refusalsInBatch += 1;
        if (refusalsInBatch >= maxRefusals) break;
        continue;
      }
      solverAttempts += 1;
      if (ran.deliveredWorkspace !== null) {
        deliveredWorkspace = ran.deliveredWorkspace;
        break;
      }
      if (seen.subtype.startsWith("error_max_budget")) {
        budgetExhausted = true;
        log(`[${stamp(new Date(), "clock")}] BUDGET SPENT ${place.task}; not retrying`);
        break;
      }
      if (NON_RETRYABLE_TERMINAL.has(seen.subtype)) {
        nonRetryableTerminal = true;
        break;
      }
      if (code === 124) log(`[${stamp(new Date(), "clock")}] TIMEOUT ${place.task} attempt ${totalRuns}`);
    }
    const priorLogs = readdirSync(logDir)
      .filter(
        (entry) =>
          entry.startsWith(logPrefix) && /^\d{8}_\d{6}(?:_\d+)?\.log$/u.test(entry.slice(logPrefix.length)),
      )
      .toSorted()
      .filter((entry) => entry !== basename(logFile));
    const priorLogDigests = Object.fromEntries(
      priorLogs.map((entry) => [entry, sha256OfFile(join(logDir, entry))]),
    );
    const writeHandoff = (metaObj: JsonObject): void => {
      const metaPath = `${finalDir}.rollout.json`;
      assertContainedDirUnder(root, dirname(metaPath), true);
      assertNotSymlinkLeaf(metaPath);
      const metaPart = `${metaPath}.part-${String(runtimeProcess.pid)}`;
      assertNotSymlinkLeaf(metaPart);
      writeFileSync(metaPart, `${capturedJsonStringify(metaObj, null, 2)}\n`);
      renameSync(metaPart, metaPath);
    };
    const bindingFields =
      place.binding === undefined
        ? {}
        : {
            arm: place.binding.arm,
            harness: place.binding.harness,
            ...(place.binding.portableHarness === undefined
              ? {}
              : { portableHarness: place.binding.portableHarness }),
            condition: place.binding.condition,
            ...(place.binding.inputDigest === undefined ? {} : { inputDigest: place.binding.inputDigest }),
          };
    const effectiveTerminal = isTerminalSolverOutcome(lastSubtype) ? lastSubtype : lastTerminalSubtype;
    const retryBudgetSpent =
      nonRetryableTerminal ||
      budgetExhausted ||
      priorAttempts + solverAttempts >= ROLLOUT_ATTEMPTS ||
      (Number.isFinite(taskCap) && priorSpentUsd + billed >= taskCap);
    const output = deliveredWorkspace === null ? null : join(deliveredWorkspace, "output");
    if (output !== null && isTerminalSolverOutcome(lastSubtype) && nonEmpty(output)) {
      const items = readdirSync(output)
        .toSorted()
        .filter((entry) => !entry.startsWith("."));
      const linked = items.find((item) => hasSymlinkInTree(join(output, item)));
      if (linked !== undefined) {
        log(
          `[${stamp(new Date(), "clock")}] DELIVERY REJECTED ${place.task} (${place.label}): deliverable '${linked}' contains a symlink`,
        );
        throw new Error(`${place.task} (${place.label}): deliverable '${linked}' contains a symlink`);
      }
      const stageDir = `${finalDir}.part-${String(runtimeProcess.pid)}`;
      assertNotSymlinkLeaf(stageDir);
      assertNotSymlinkLeaf(finalDir);
      rmSync(stageDir, { recursive: true, force: true });
      mkdirSync(stageDir, { recursive: true });
      for (const item of items) {
        cpSync(join(output, item), join(stageDir, item), { recursive: true, verbatimSymlinks: true });
      }
      const outputDigest = hashJsonValue(treeContent(stageDir));
      const traceFiles = existsSync(trajDir) ? readdirSync(trajDir).toSorted() : [];
      const traceDigest = hashJsonValue(
        traceFiles.map((entry) => [entry, sha256OfFile(join(trajDir, entry))]),
      );
      const preTerminalLogDigest = sha256OfFile(logFile);
      const baseMeta: JsonObject = {
        task: place.task,
        label: place.label,
        delivered: true,
        result: lastSubtype,
        logFile: basename(logFile),
        preTerminalLogDigest,
        logDigest: preTerminalLogDigest,
        priorLogDigests,
        stageDir: basename(stageDir),
        ...bindingFields,
        outputDigest,
        traceCount: traceFiles.length,
        traceFiles,
        traceDigest,
      };
      const pendingPath = `${finalDir}.rollout.pending.json`;
      assertContainedDirUnder(root, dirname(pendingPath), true);
      assertNotSymlinkLeaf(pendingPath);
      const pendingPart = `${pendingPath}.part-${String(runtimeProcess.pid)}`;
      assertNotSymlinkLeaf(pendingPart);
      writeFileSync(pendingPart, `${capturedJsonStringify(baseMeta, null, 2)}\n`);
      renameSync(pendingPart, pendingPath);
      if (lstatSync(finalDir, { throwIfNoEntry: false })?.isDirectory() === true) {
        rmSync(finalDir, { recursive: true, force: true });
      }
      renameSync(stageDir, finalDir);
      writeHandoff(baseMeta);
      rmSync(pendingPath, { force: true });
      log(`[${stamp(new Date(), "clock")}] output -> ${finalDir}`);
      writeHandoff({ ...baseMeta, logDigest: sha256OfFile(logFile) });
    } else if (effectiveTerminal !== null && retryBudgetSpent) {
      assertNotSymlinkLeaf(finalDir);
      if (lstatSync(finalDir, { throwIfNoEntry: false })?.isDirectory() === true) {
        rmSync(finalDir, { recursive: true, force: true });
      }
      const traceFiles = existsSync(trajDir) ? readdirSync(trajDir).toSorted() : [];
      const traceDigest = hashJsonValue(
        traceFiles.map((entry) => [entry, sha256OfFile(join(trajDir, entry))]),
      );
      const preTerminalLogDigest = sha256OfFile(logFile);
      const baseMeta: JsonObject = {
        task: place.task,
        label: place.label,
        delivered: false,
        result: effectiveTerminal,
        logFile: basename(logFile),
        preTerminalLogDigest,
        logDigest: preTerminalLogDigest,
        priorLogDigests,
        ...bindingFields,
        outputDigest: null,
        traceCount: traceFiles.length,
        traceFiles,
        traceDigest,
      };
      writeHandoff(baseMeta);
      log(`[${stamp(new Date(), "clock")}] NO OUTPUT for ${place.task} (${place.label})`);
      writeHandoff({ ...baseMeta, logDigest: sha256OfFile(logFile) });
    } else log(`[${stamp(new Date(), "clock")}] NO OUTPUT for ${place.task} (${place.label})`);
  } finally {
    if (deliveredWorkspace !== null) rmSync(deliveredWorkspace, { recursive: true, force: true });
  }
  return billed;
}

export class ProposerError extends Error {
  readonly attempts: number;
  readonly costUsd: number;

  constructor(message: string, attempts: number, costUsd: number) {
    super(message);
    this.attempts = attempts;
    this.costUsd = costUsd;
    this.name = "ProposerError";
  }
}

function parsePayload(stdout: string): JsonObject {
  const text = pyStrip(stdout);
  if (text === "") return {};
  const tries = [
    text,
    ...splitLines(text)
      .toReversed()
      .map((line) => pyStrip(line))
      .filter((line) => line.startsWith("{") && line.endsWith("}")),
  ];
  const [first, last] = [text.indexOf("{"), text.lastIndexOf("}")];
  if (first >= 0 && first < last) tries.push(text.slice(first, last + 1));
  for (const candidate of tries) {
    try {
      const payload = capturedJsonParse(candidate);
      return isRecord(payload) ? payload : { result: text };
    } catch {
      // Python tries the next reading too.
    }
  }
  return { result: text };
}

export function callKey(label: string, mission: string, contextDir: string): string {
  const parts: (string | Uint8Array)[] = [label, mission, "", realpathSync(contextDir)];
  for (const rel of walkFiles(contextDir, ["__pycache__"])) {
    parts.push(rel, readFileSync(join(contextDir, rel)));
  }
  return sha256(Buffer.concat(parts.flatMap((part) => [Buffer.from(part), Buffer.from([0])]))).slice(0, 16);
}

export async function improve(
  call: { mission: string; contextDir: string; label: string; harvest: string | null; tries: number },
  claude: Claude,
  auditDir: string,
  storeRoot?: string,
): Promise<Reply> {
  const safe = `${call.label.replaceAll(/[^A-Za-z0-9_.-]+/gu, "_")}.${callKey(call.label, call.mission, call.contextDir)}`;
  const started = Date.now();
  let spent = 0;
  let last = "";
  const containRoot = storeRoot === undefined ? null : resolve(storeRoot);
  if (containRoot !== null) assertContainedDirUnder(containRoot, auditDir, true);
  else mkdirSync(auditDir, { recursive: true });
  const safeAuditFile = (filePath: string): string => {
    if (containRoot !== null) assertContainedDirUnder(containRoot, dirname(filePath), true);
    assertNotSymlinkLeaf(filePath);
    return filePath;
  };
  const audit = (text: string, meta: { ok: boolean; attempts: number; error: string }): void => {
    writeFileSync(safeAuditFile(join(auditDir, `${safe}.mission.md`)), call.mission);
    writeFileSync(safeAuditFile(join(auditDir, `${safe}.response.md`)), text);
    const wall = Math.round((Date.now() - started) / 100) / 10;
    const record = {
      label: call.label,
      ok: meta.ok,
      channel: "claude_cli",
      model: claude.model,
      effort: IMPROVER_EFFORT,
      attempts: meta.attempts,
      wall_s: wall,
      cost_usd: spent,
      error: meta.error,
    };
    writeFileSync(safeAuditFile(join(auditDir, `${safe}.meta.json`)), pyDumps(record, { indent: 2 }));
  };
  for (let attempt = 1; attempt <= call.tries; attempt += 1) {
    if (attempt > 1) await Bun.sleep(10_000 * (attempt - 1));
    const tmp = mkdtempSync(join(tmpdir(), "harness2-prop-"));
    try {
      if (existsSync(call.contextDir)) cpSync(call.contextDir, join(tmp, "context"), { recursive: true });
      const argv = [
        claude.bin,
        "--dangerously-skip-permissions",
        "-p",
        "--output-format",
        "json",
        "--model",
        claude.model,
        "--effort",
        IMPROVER_EFFORT,
        "--setting-sources",
        "project",
        "--settings",
        pyDumps({ claudeMdExcludes: ["**/context/**"] }),
        "--disable-slash-commands",
        "--strict-mcp-config",
        "--no-session-persistence",
      ];
      const kept = Object.entries(claude.env).filter(([key]) => !NESTED.has(key) && !IMPROVER_SCRUB.has(key));
      const env = { ...Object.fromEntries(kept), ANTHROPIC_MODEL: claude.model };
      const [stdout, stderr] = [join(tmp, ".stdout"), join(tmp, ".stderr")];
      const code = await inGroup(argv, {
        cwd: tmp,
        env,
        stdin: call.mission,
        stdout,
        stderr,
        timeoutS: claude.timeoutS,
      });
      if (code === 124) {
        last = `timeout after ${claude.timeoutS}s`;
        continue;
      }
      const payload = parsePayload(readFileSync(stdout, "utf8"));
      let text = pyStr(truthy(payload.result) ? payload.result : truthy(payload.text) ? payload.text : "");
      let error = "";
      if (
        truthy(payload.is_error) ||
        !(payload.subtype === undefined || payload.subtype === null || payload.subtype === "success")
      ) {
        error = `CLI error: ${pyStr(payload.subtype)} ${pySlice(text, 0, 200)}`;
        text = "";
      } else if (code !== 0 && pyStrip(text) === "") {
        error = `rc=${code}: ${pySlice(readFileSync(stderr, "utf8"), -300)}`;
      }
      spent += isNumber(payload.total_cost_usd) ? payload.total_cost_usd : 0;
      if (pyStrip(text) === "") {
        last = error || "empty reply";
        continue;
      }
      let workspace: string | null = null;
      if (call.harvest !== null && existsSync(join(tmp, call.harvest))) {
        workspace = join(auditDir, `${safe}.workspace`);
        if (containRoot !== null) assertContainedDirUnder(containRoot, workspace, false);
        assertNotSymlinkLeaf(workspace);
        rmSync(workspace, { recursive: true, force: true });
        cpSync(join(tmp, call.harvest), workspace, { recursive: true, verbatimSymlinks: true });
      }
      audit(text, { ok: true, attempts: attempt, error: "" });
      return { text, costUsd: spent, attempts: attempt, workspace };
    } catch (error) {
      last = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  audit("", { ok: false, attempts: call.tries, error: last });
  throw new ProposerError(`[${call.label}] claude_cli/${claude.model}: ${last}`, call.tries, spent);
}
