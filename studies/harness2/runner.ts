import {
  appendFileSync,
  assertContainedNoSymlink,
  cpSync,
  existsSync,
  hasSymlinkInTree,
  isContainedRealDir,
  isContainedRegularFile,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "#src/meta/filesystem.ts";
import { tmpdir } from "#src/meta/os.ts";
import { capturedExecPath, capturedSpawn, runtimeProcess } from "#src/meta/process.ts";
import { dirname, join } from "#src/meta/path.ts";
import {
  killProcessGroupId,
  runSync,
  SECRET_ENV_NAME,
  terminateAndReapProcessGroupId,
} from "#src/meta/subprocess.ts";

export interface RunnerConfig {
  readonly model: string;
  readonly effort: string;
  readonly budgetUsd: string;
  readonly timeoutS: number;
  readonly env: Readonly<Record<string, string>>;
}

export interface RolloutAgent {
  readonly argv: (
    ask: Readonly<Record<"prompt" | "treeDir" | "workspace" | "traj", string>> & {
      readonly budgetUsd?: string | undefined;
    },
  ) => string[];
  readonly seen: (traj: string) => {
    readonly turns: number;
    readonly subtype: string;
    readonly tools: number;
    readonly costUsd: number | null;
    readonly abort?: string | undefined;
  };
}

export interface RolloutPlace {
  readonly jb: string;
  readonly store: string;
  readonly task: string;
  readonly label: string;
  readonly maxTaskBudgetUsd?: number | undefined;
  readonly stopOnUnknownCost?: boolean | undefined;
  readonly maxRefusals?: number | undefined;
  readonly onDispatch?: (() => void) | undefined;
}

export const REFUSED = "refused";
export const MAX_CHARS_PER_FILE = 200_000;
const EXTRA_SCRUB = new Set([
  "AWS_ACCESS_KEY_ID",
  "AWS_BEARER_TOKEN_BEDROCK",
  "SLACK_WEBHOOK_URL",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
]);

export const SCRUB = {
  includes: (key: string): boolean => SECRET_ENV_NAME.test(key) || EXTRA_SCRUB.has(key),
};

const PILOT = { model: "claude-opus-5-5", effort: "high", budgetUsd: "5", timeoutS: 3600 } as const;
const NESTED = new Set(["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"]);
const TASK_FOLDER = "task_folder";
const ROLLOUT_ATTEMPTS = 2;
const DEFAULT_MAX_REFUSALS = 3;
const GRACE_MS = 30_000;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/task\d+$/u;
const FLOAT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u;
const DISPATCH_LINE_RE = /^\[[\d:]+\] run .+ attempt (\d+)(?: cap_usd=(\S+))? -> /gmu;
const ATTEMPT_LINE_RE =
  /^\[(\d\d):(\d\d):(\d\d)\] attempt (\d+): rc=-?\d+ result=(\S*) turns=\d+ tools=\d+ cost_usd=(\S+)/gmu;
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

export function validateTaskId(task: string): void {
  if (!TASK_ID_RE.test(task) || task.includes("..")) {
    throw new Error(`malformed JobBench task id '${task}' (expected '<profession>/task<N>')`);
  }
}

export function parseRolloutLog(
  store: string,
  task: string,
  label: string,
): {
  readonly usd: number;
  readonly reservedUsd: number;
  readonly costValid: boolean;
  readonly attempts: number;
  readonly ran: boolean;
  readonly seconds: number | null;
  readonly lastResult: string;
} {
  const dir = join(store, ".harness2-logs");
  if (!isContainedRealDir(store, dir)) {
    return {
      usd: 0,
      reservedUsd: 0,
      costValid: true,
      attempts: 0,
      ran: false,
      seconds: null,
      lastResult: "",
    };
  }
  const prefix = `hevo_${task.replace("/", "_")}_${label}_`;
  const logs = readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && /^\d{8}_\d{6}\.log$/u.test(name.slice(prefix.length)))
    .toSorted();
  let usd = 0;
  let reservedUsd = 0;
  let costValid = true;
  let lastAttempts: { clock: number[]; result: string }[] = [];
  let lastText = "";
  for (const name of logs) {
    const file = join(dir, name);
    if (!isContainedRegularFile(dir, file)) continue;
    const text = readFileSync(file, "utf8");
    const parsed: { clock: number[]; result: string }[] = [];
    const closedAttempts = new Set<number>();
    for (const match of text.matchAll(ATTEMPT_LINE_RE)) {
      const attemptNo = Number(match[4]);
      if (Number.isInteger(attemptNo)) closedAttempts.add(attemptNo);
      const rawUsd = match[6] ?? "";
      const val = FLOAT_RE.test(rawUsd) ? Number(rawUsd) : Number.NaN;
      if (!Number.isFinite(val) || val < 0) costValid = false;
      else usd += val;
      parsed.push({ clock: match.slice(1, 4).map(Number), result: match[5] ?? "" });
    }
    for (const open of text.matchAll(DISPATCH_LINE_RE)) {
      if (closedAttempts.has(Number(open[1]))) continue;
      const rawCap = open[2] ?? "";
      const capVal = FLOAT_RE.test(rawCap) ? Number(rawCap) : Number.NaN;
      if (Number.isFinite(capVal) && capVal >= 0) reservedUsd += capVal;
      else costValid = false;
    }
    lastAttempts = parsed;
    lastText = text;
  }
  const stampMatch = /(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)\.log$/u
    .exec(logs.at(-1) ?? "")
    ?.slice(1)
    .map(Number);
  const end = lastAttempts.at(-1)?.clock;
  let seconds: number | null = null;
  if (stampMatch !== undefined && end !== undefined) {
    const [year = 0, month = 1, day = 1, ...clock] = stampMatch;
    const at = (hms: readonly number[]): number =>
      new Date(year, month - 1, day, hms[0] ?? 0, hms[1] ?? 0, hms[2] ?? 0).getTime() / 1000;
    seconds = (at(end) - at(clock) + 86_400) % 86_400;
  }
  const closed = /^\[[\d:]+\] (?:output -> |NO OUTPUT for )/mu.test(lastText);
  const lastResult = lastAttempts.at(-1)?.result ?? "";
  const ran = closed && lastResult !== "" && lastResult !== "None" && lastResult !== "refused";
  return { usd, reservedUsd, costValid, attempts: lastAttempts.length, ran, seconds, lastResult };
}

export function envOf(
  drop: readonly string[] | { readonly includes: (key: string) => boolean },
): Record<string, string> {
  const own = runtimeProcess.env;
  const ctype = [own.LC_CTYPE, own.LANG].find((value) => (value ?? "") !== "") ?? "C";
  const coerced = (own.LC_ALL ?? "") === "" && ["C", "POSIX"].includes(ctype) ? { LC_CTYPE: "C.UTF-8" } : {};
  return Object.fromEntries(
    Object.entries({ GOOGLE_CLOUD_LOCATION: "global", ...own, ...coerced }).flatMap(([key, value]) =>
      value === undefined || drop.includes(key) ? [] : [[key, value]],
    ),
  );
}

export function pilotConfig(jb: string): RunnerConfig {
  const venv = join(jb, ".venv");
  return {
    ...PILOT,
    env: {
      ...envOf([]),
      PATH: [join(venv, "bin"), dirname(capturedExecPath), runtimeProcess.env.PATH ?? ""].join(":"),
      VIRTUAL_ENV: venv,
    },
  };
}

export function ownInstaller(python: string): string | null {
  if (runSync([python, "-m", "pip", "--version"]).exitCode === 0) return null;
  const made = runSync([python, "-m", "ensurepip", "--default-pip"]);
  return made.exitCode === 0 ? `pip added for ${python}` : `${python} has no pip, and ensurepip gave none`;
}

export class SignalAbortError extends Error {
  readonly signal: NodeJS.Signals;
  readonly exitCode: number;
  constructor(signal: NodeJS.Signals) {
    super(`stopped by ${signal}`);
    this.name = "SignalAbortError";
    this.signal = signal;
    this.exitCode = signal === "SIGINT" ? 130 : 143;
  }
}

async function exitedWithin(
  child: Bun.Subprocess,
  ms: number,
  stop?: { readonly stopped: () => boolean; readonly wake: Promise<void> },
): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (
    child.exitCode === null &&
    child.signalCode === null &&
    stop?.stopped() !== true &&
    Date.now() < deadline
  ) {
    await Promise.race([
      child.exited,
      Bun.sleep(Math.min(1000, deadline - Date.now())),
      ...(stop === undefined ? [] : [stop.wake]),
    ]);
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
    onSpawned?: (() => void) | undefined;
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
  let stoppedBy: NodeJS.Signals | null = null;
  const wake = Promise.withResolvers<void>();
  const onStop = (signal: NodeJS.Signals) => {
    stoppedBy ??= signal;
    killProcessGroupId(child.pid, "SIGTERM");
    wake.resolve();
  };
  runtimeProcess.on("SIGTERM", onStop);
  runtimeProcess.on("SIGINT", onStop);
  try {
    try {
      options.onSpawned?.();
    } catch (error) {
      await terminateAndReapProcessGroupId(child.pid);
      await child.exited;
      throw error;
    }
    const exited = await exitedWithin(child, options.timeoutS * 1000, {
      stopped: () => stoppedBy !== null,
      wake: wake.promise,
    });
    if (stoppedBy !== null) {
      if (child.exitCode === null && child.signalCode === null) await exitedWithin(child, GRACE_MS);
      await terminateAndReapProcessGroupId(child.pid);
      await child.exited;
      throw new SignalAbortError(stoppedBy);
    }
    if (exited) return await child.exited;
    killProcessGroupId(child.pid, "SIGTERM");
    await exitedWithin(child, GRACE_MS);
    await terminateAndReapProcessGroupId(child.pid);
    await child.exited;
    return 124;
  } finally {
    runtimeProcess.off("SIGTERM", onStop);
    runtimeProcess.off("SIGINT", onStop);
  }
}

export const solverEnv = ({ env }: RunnerConfig): Record<string, string> => ({
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
  ...Object.fromEntries(Object.entries(env).filter(([key]) => !NESTED.has(key))),
});

const nonEmpty = (dir: string): boolean =>
  isContainedRealDir(dirname(dir), dir) && readdirSync(dir).some((entry) => !entry.startsWith("."));

function stamp(at: Date, form: "file" | "clock"): string {
  const two = (value: number): string => String(value).padStart(2, "0");
  const clock = `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
  return form === "clock"
    ? clock
    : `${String(at.getFullYear())}${two(at.getMonth() + 1)}${two(at.getDate())}_${clock.replaceAll(":", "")}`;
}

function seedTaskFolder(jb: string, store: string, task: string): string {
  validateTaskId(task);
  const src = assertContainedNoSymlink(jb, join(jb, "dataset", "main", task, TASK_FOLDER));
  const dest = assertContainedNoSymlink(store, join(store, task, TASK_FOLDER));
  if (statSync(dest, { throwIfNoEntry: false })?.isDirectory() === true) return dest;
  if (statSync(src, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Error(`dataset task inputs missing: ${src}`);
  }
  if (hasSymlinkInTree(src)) throw new Error(`dataset task inputs contain symbolic links: ${src}`);
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = join(store, task, `.task_folder.tmp.${String(runtimeProcess.pid)}`);
  cpSync(src, tmp, { recursive: true });
  renameSync(tmp, dest);
  return dest;
}

export async function rollout(
  place: RolloutPlace,
  treeDir: string,
  config: RunnerConfig,
  agent: RolloutAgent,
): Promise<number> {
  const taskDir = seedTaskFolder(place.jb, place.store, place.task);
  const name = place.task.replaceAll("/", "_");
  const at = (...parts: string[]) => assertContainedNoSymlink(place.store, join(place.store, ...parts));
  const now = (form: "file" | "clock") => stamp(new Date(), form);
  const finalDir = at(place.task, "model_output", place.label);
  const trajDir = at(place.task, "model_traj", place.label);
  const logFile = at(".harness2-logs", `hevo_${name}_${place.label}_${now("file")}.log`);
  rmSync(finalDir, { recursive: true, force: true });
  rmSync(trajDir, { recursive: true, force: true });
  mkdirSync(join(place.store, ".harness2-logs"), { recursive: true });
  mkdirSync(trajDir, { recursive: true });
  const log = (line: string): void => appendFileSync(logFile, `[${now("clock")}] ${line}\n`);
  mkdirSync(join(tmpdir(), "hevo_ws_cc"), { recursive: true });
  const workspace = mkdtempSync(join(tmpdir(), "hevo_ws_cc", `${name}_`));
  const output = join(workspace, "output");
  const maxRefusals = place.maxRefusals ?? DEFAULT_MAX_REFUSALS;
  let billed = 0;
  let lastSubtype = "None";
  let runSeq = 0;
  let solverAttempts = 0;
  let refusals = 0;
  try {
    const attemptBudget = Number(config.budgetUsd);
    while (solverAttempts < ROLLOUT_ATTEMPTS && refusals < maxRefusals) {
      if (place.maxTaskBudgetUsd !== undefined && place.maxTaskBudgetUsd - billed < attemptBudget) {
        log(`BUDGET CAP REACHED ${place.task}; stopping before truncated attempt`);
        return billed;
      }
      runSeq += 1;
      rmSync(join(workspace, TASK_FOLDER), { recursive: true, force: true });
      rmSync(output, { recursive: true, force: true });
      mkdirSync(output, { recursive: true });
      cpSync(taskDir, join(workspace, TASK_FOLDER), { recursive: true });
      const traj = join(trajDir, `${name}_${place.label}_attempt${String(runSeq)}_${now("file")}.jsonl`);
      log(
        `run ${place.task} (${place.label}) attempt ${String(runSeq)} cap_usd=${config.budgetUsd} -> ${traj}`,
      );
      const prompt = ROLLOUT_PROMPT.replaceAll("{task_folder}", join(workspace, TASK_FOLDER))
        .replaceAll("{output_dir}", output)
        .replaceAll("{workspace}", workspace);
      const code = await inGroup(
        agent.argv({ prompt, treeDir, workspace, traj, budgetUsd: config.budgetUsd }),
        {
          cwd: workspace,
          env: solverEnv(config),
          stdout: traj,
          stderr: `${logFile}.stderr`,
          timeoutS: config.timeoutS,
          onSpawned: place.onDispatch,
        },
      );
      if (existsSync(`${logFile}.stderr`)) {
        appendFileSync(logFile, readFileSync(`${logFile}.stderr`));
        rmSync(`${logFile}.stderr`);
      }
      const seen = agent.seen(traj);
      const subtype = code === 124 && seen.subtype === "None" ? "wall-ended" : seen.subtype;
      lastSubtype = subtype;
      if (seen.costUsd !== null) billed += seen.costUsd;
      const costText = seen.costUsd === null ? "unknown" : seen.costUsd.toFixed(4);
      log(
        `attempt ${String(runSeq)}: rc=${String(code)} result=${subtype} turns=${String(seen.turns)} tools=${String(seen.tools)} cost_usd=${costText}`,
      );
      if (seen.abort !== undefined) throw new Error(seen.abort);
      if (subtype === REFUSED || subtype === "None") refusals += 1;
      else solverAttempts += 1;
      if (seen.costUsd === null && place.stopOnUnknownCost === true) {
        log(`UNKNOWN COST ${place.task}; not retrying`);
        break;
      }
      if (subtype !== REFUSED && nonEmpty(output)) break;
      if (subtype.startsWith("error_max_budget")) {
        log(`BUDGET SPENT ${place.task}; not retrying`);
        break;
      }
      if (code === 124) log(`TIMEOUT ${place.task} attempt ${String(runSeq)}`);
    }
    if (lastSubtype !== REFUSED && nonEmpty(output)) {
      if (hasSymlinkInTree(output))
        throw new Error(`${place.task} (${place.label}): output directory contains symbolic links`);
      mkdirSync(finalDir, { recursive: true });
      for (const item of readdirSync(output)
        .filter((entry) => !entry.startsWith("."))
        .toSorted()) {
        cpSync(join(output, item), join(finalDir, item), { recursive: true });
      }
      log(`output -> ${finalDir}`);
    } else log(`NO OUTPUT for ${place.task} (${place.label})`);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
  return billed;
}
