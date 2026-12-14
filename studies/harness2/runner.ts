import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { isRecord, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { dirname, join } from "#src/meta/path.ts";
import { assertContainedNoSymlink, hasSymlinkInTree } from "#src/meta/path-containment.ts";
import { capturedExecPath, capturedSpawn, runtimeProcess } from "#src/meta/process.ts";
import {
  decodeOutput,
  killProcessGroupId,
  runSync,
  terminateAndReapProcessGroupId,
} from "#src/meta/subprocess.ts";
import { validateTaskId } from "#tools/runs/bench-store.ts";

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
export const NO_INLINE_IMAGES = `import re
_convert = mod.convert_file_to_text
mod.convert_file_to_text = lambda path: re.sub(r"data:image/[\\w.+-]+;base64,[A-Za-z0-9+/=]+", "embedded-image", str(_convert(path)))
`;
export const SCRUB = [
  "HARNESS2_JUDGE_API_KEY",
  "HARNESS2_BRIDGE_KEY",
  "HARNESS2_CODEX_API_KEY",
  "CODEX_AUTH_TOKEN_JSON",
  "HARNESS2_WB_CLAUDE_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "OPENROUTER_API_KEY",
  "TAVILY_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "SLACK_BOT_TOKEN",
  "SLACK_WEBHOOK_URL",
  "JIRA_API_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
] as const;

const PILOT = { model: "claude-opus-5-5", effort: "high", budgetUsd: "5", timeoutS: 3600 } as const;
const SQLITE_EXTS = new Set(["db", "sqlite", "sqlite3"]);
const NESTED = new Set(["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"]);
const TASK_FOLDER = "task_folder";
const ROLLOUT_ATTEMPTS = 2;
const DEFAULT_MAX_REFUSALS = 4;
const GRACE_MS = 30_000;
const EXTRACT_DRIVER = `import importlib.util, json, sys
from pathlib import Path

judge_py, run_dir = sys.argv[1], Path(sys.argv[2])
spec = importlib.util.spec_from_file_location("_jb_judge_extractor", judge_py)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
${NO_INLINE_IMAGES}files = {}
for f in sorted(p for p in run_dir.rglob("*") if p.is_file()):
    rel = str(f.relative_to(run_dir))
    try:
        files[rel] = str(mod.convert_file_to_text(f))
    except Exception as exc:
        files[rel] = f"(extraction failed: {type(exc).__name__}: {exc})"
print(json.dumps({"files": files}))
`;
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

export function envOf(drop: readonly string[]): Record<string, string> {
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

export function cutOf(
  jb: string,
  dir: string,
  limit = MAX_CHARS_PER_FILE,
): { file: string; chars: number }[] | null {
  const judge = join(jb, "eval", "judge.py");
  if (!existsSync(judge)) return null;
  const venv = join(jb, ".venv", "bin", "python");
  const python = existsSync(venv) ? venv : "python3";
  const ran = runSync([python, "-c", EXTRACT_DRIVER, judge, dir], {
    env: envOf(SCRUB),
    timeout: 900_000,
    maxBuffer: 1 << 30,
  });
  if (ran.exitCode !== 0) return null;
  let doc: JsonValue;
  try {
    doc = capturedJsonParse(decodeOutput(ran.stdout));
  } catch {
    return null;
  }
  if (!isRecord(doc) || !isRecord(doc.files)) return null;
  const entries = Object.entries(doc.files).flatMap(([rel, value]) =>
    isString(value) ? [[rel, value] as const] : [],
  );
  if (entries.some(([, value]) => value.startsWith("[ERROR:") && value.includes("not available")))
    return null;
  return entries.flatMap(([file, value]) => {
    const name = file.split("/").at(-1) ?? file;
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
    const chars = Array.from(value).length;
    return chars > limit && !SQLITE_EXTS.has(ext) ? [{ file, chars }] : [];
  });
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
  const st = lstatSync(dir, { throwIfNoEntry: false });
  return (
    st !== undefined &&
    !st.isSymbolicLink() &&
    st.isDirectory() &&
    readdirSync(dir).some((entry) => !entry.startsWith("."))
  );
}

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
  const finalDir = assertContainedNoSymlink(
    place.store,
    join(place.store, place.task, "model_output", place.label),
  );
  const trajDir = assertContainedNoSymlink(
    place.store,
    join(place.store, place.task, "model_traj", place.label),
  );
  const logFile = assertContainedNoSymlink(
    place.store,
    join(place.store, ".harness2-logs", `hevo_${name}_${place.label}_${stamp(new Date(), "file")}.log`),
  );
  rmSync(finalDir, { recursive: true, force: true });
  rmSync(trajDir, { recursive: true, force: true });
  mkdirSync(join(place.store, ".harness2-logs"), { recursive: true });
  mkdirSync(trajDir, { recursive: true });
  const log = (line: string): void => appendFileSync(logFile, `${line}\n`);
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
        log(
          `[${stamp(new Date(), "clock")}] BUDGET CAP REACHED ${place.task}; stopping before truncated attempt`,
        );
        break;
      }
      runSeq += 1;
      rmSync(join(workspace, TASK_FOLDER), { recursive: true, force: true });
      rmSync(output, { recursive: true, force: true });
      mkdirSync(output, { recursive: true });
      cpSync(taskDir, join(workspace, TASK_FOLDER), { recursive: true });
      const traj = join(
        trajDir,
        `${name}_${place.label}_attempt${String(runSeq)}_${stamp(new Date(), "file")}.jsonl`,
      );
      log(
        `[${stamp(new Date(), "clock")}] run ${place.task} (${place.label}) attempt ${String(runSeq)} -> ${traj}`,
      );
      const prompt = ROLLOUT_PROMPT.replaceAll("{task_folder}", join(workspace, TASK_FOLDER))
        .replaceAll("{output_dir}", output)
        .replaceAll("{workspace}", workspace);
      const code = await inGroup(
        agent.argv({ prompt, treeDir, workspace, traj, budgetUsd: config.budgetUsd }),
        {
          cwd: workspace,
          env: {
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
            ...Object.fromEntries(Object.entries(config.env).filter(([key]) => !NESTED.has(key))),
          },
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
      lastSubtype = seen.subtype;
      if (seen.costUsd !== null) billed += seen.costUsd;
      const costText = seen.costUsd === null ? "unknown" : seen.costUsd.toFixed(4);
      log(
        `[${stamp(new Date(), "clock")}] attempt ${String(runSeq)}: rc=${String(code)} result=${seen.subtype} turns=${String(seen.turns)} tools=${String(seen.tools)} cost_usd=${costText}`,
      );
      if (seen.subtype === REFUSED || seen.subtype === "None") refusals += 1;
      else solverAttempts += 1;
      if (seen.costUsd === null && place.stopOnUnknownCost === true) {
        log(`[${stamp(new Date(), "clock")}] UNKNOWN COST ${place.task}; not retrying`);
        break;
      }
      if (seen.subtype !== REFUSED && nonEmpty(output)) break;
      if (seen.subtype.startsWith("error_max_budget")) {
        log(`[${stamp(new Date(), "clock")}] BUDGET SPENT ${place.task}; not retrying`);
        break;
      }
      if (code === 124)
        log(`[${stamp(new Date(), "clock")}] TIMEOUT ${place.task} attempt ${String(runSeq)}`);
    }
    if (lastSubtype !== REFUSED && nonEmpty(output)) {
      if (hasSymlinkInTree(output)) {
        throw new Error(`${place.task} (${place.label}): output directory contains symbolic links`);
      }
      mkdirSync(finalDir, { recursive: true });
      for (const item of readdirSync(output)
        .toSorted()
        .filter((entry) => !entry.startsWith("."))) {
        cpSync(join(output, item), join(finalDir, item), { recursive: true });
      }
      log(`[${stamp(new Date(), "clock")}] output -> ${finalDir}`);
    } else log(`[${stamp(new Date(), "clock")}] NO OUTPUT for ${place.task} (${place.label})`);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
  return billed;
}
