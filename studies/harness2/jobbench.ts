/**
 * Harness²'s k=1 path on JobBench with Claude Code as executor and improver, ported to TypeScript
 * (`h2/`, from Harness² at 1cfe254 with the fork's Claude Code commits; Apache-2.0, Google LLC) so
 * a sweep of ours can be set beside the pilot's Python one. Run `bun studies/harness2/jobbench.ts
 * sweep --tasks <profession/taskN,...> --out <dir> --sections <sections.json> --jb <checkout>
 * [--dry-run] --yes`. Each profession is one stream, run beside the others, each task reading the
 * library its earlier tasks left (`h2/recursion.ts`). A sweep is paid, so it asks for `--yes`;
 * `--dry-run` prints the plan with no model call. `--jb` (or `HARNESS2_JB_REPO`) names the
 * job-bench-eval checkout, whose `eval/judge.py` extractor runs under its `.venv`. Local change:
 * the extractor runs synchronously, so an evidence build holds the other streams' timers. Not
 * ported: other substrates, report rendering, k > 1 with its selector, the judge (`score.ts` runs
 * judge.py), and completion marks that reuse a rollout.
 */
import { treeContent } from "#src/meta/digest.ts";
import {
  closeSync,
  cpSync,
  existsSync,
  linkSync,
  lockExclusiveSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { isNumber, isRecord, isString, type JsonObject, type JsonValue } from "#src/meta/json-shape.ts";
import { basename, dirname, join, resolve, sep } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { capturedExecPath, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { validateTaskId } from "#tools/runs/bench-contract.ts";
import { assertSealedProfessionsAllowed, reserveSweepProfessions } from "./confirm-seal.ts";
import { assertContainedStorePath, withMetaLock } from "./score-guard.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { type Agent, type Claude, improve, renderEvents, rollout, type RolloutBinding } from "./h2/claude.ts";
import type { Evidence } from "./h2/context.ts";
import { Library } from "./h2/library.ts";
import { prompt, readSections } from "./h2/prompts.ts";
import { pyDumps, pyLen, pyLstrip, pySlice, splitLines, walkFiles } from "./h2/py.ts";
import { type Bench, DeadRollout, NAMESPACE, runDomain } from "./h2/recursion.ts";

const PILOT = { model: "claude-opus-5-5", effort: "high", budgetUsd: "5", timeoutS: 3600 };
const BASE_HARNESS = new URL("./h2/base", import.meta.url).pathname;
export const MAX_CHARS_PER_FILE = 200_000;
/** judge.py's `SQLITE_EXTS`: a database's text is never cut. */
const SQLITE_EXTS = new Set(["db", "sqlite", "sqlite3"]);
const VISION = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const MAX_VISION = 8;
const JOBS = ["propose INV", "propose DOM", "aggregate", "experience"] as const;
/** `config.SCRUB_ENV`: what the extractor's child never sees. */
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
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "SLACK_BOT_TOKEN",
  "SLACK_WEBHOOK_URL",
  "JIRA_API_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
];
export const NO_INLINE_IMAGES = `import re
_convert = mod.convert_file_to_text
mod.convert_file_to_text = lambda path: re.sub(r"data:image/[\\w.+-]+;base64,[A-Za-z0-9+/=]+", "embedded-image", str(_convert(path)))
`;
/**
 * `_EXTRACT_DRIVER` of `harness2/benchmarks/jobbench.py`, but for `NO_INLINE_IMAGES`: each base64
 * image a converter inlines (mammoth's `.docx` markdown) reads as a placeholder before the character
 * cut, which a chart's bytes otherwise fill, hiding the text after it.
 */
const EXTRACT_DRIVER = `import importlib.util, json, sys
from pathlib import Path

judge_py, run_dir = sys.argv[1], Path(sys.argv[2])
spec = importlib.util.spec_from_file_location("_jb_judge_extractor", judge_py)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
${NO_INLINE_IMAGES}files = {}
for f in sorted(p for p in run_dir.rglob("*") if p.is_file() and not p.is_symlink()):
    rel = str(f.relative_to(run_dir))
    try:
        files[rel] = str(mod.convert_file_to_text(f))
    except Exception as exc:                       # per-file tool failure, recorded in place
        files[rel] = f"(extraction failed: {type(exc).__name__}: {exc})"
print(json.dumps({
    "files": files,
    "flat": str(mod.extract_all_file_contents(run_dir)),
    "images": [str(p) for p in mod.collect_image_paths(run_dir)],
}))
`;

interface Extract {
  readonly files: ReadonlyMap<string, string>;
  readonly flat: string;
  readonly images: readonly string[];
}

const OPTIONS = {
  tasks: { type: "string" },
  out: { type: "string" },
  sections: { type: "string" },
  jb: { type: "string" },
  "dry-run": { type: "boolean" },
  yes: { type: "boolean" },
} as const;

/**
 * The fork's `os.environ` less `drop`: this environment plus what the fork's Python adds,
 * `config.py`'s Vertex region and PEP 538's UTF-8 locale where the inherited one is C.
 */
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

/** `_raw_extract`: each file read as text, the fallback when judge.py cannot run. */
function rawExtract(dir: string): Extract {
  const files = new Map<string, string>();
  const parts: string[] = [];
  const images: string[] = [];
  for (const rel of walkFiles(dir)) {
    const path = join(dir, rel);
    const name = rel.split("/").at(-1) ?? rel;
    if (name.lastIndexOf(".") > 0 && VISION.has(name.slice(name.lastIndexOf(".") + 1).toLowerCase())) {
      images.push(path);
    }
    const text = readFileSync(path, "utf8");
    files.set(rel, text);
    const clipped =
      pyLen(text) <= MAX_CHARS_PER_FILE
        ? text
        : `${pySlice(text, 0, MAX_CHARS_PER_FILE)}\n... [Content truncated at ${MAX_CHARS_PER_FILE} characters]`;
    parts.push(`=== FILE: ${name} ===\n${clipped}\n`);
  }
  return { files, flat: parts.join("\n"), images: images.slice(0, MAX_VISION) };
}

function judgeExtract(jb: string, dir: string, pythonBin?: string): Extract | null {
  const judge = join(jb, "eval", "judge.py");
  if (!existsSync(judge)) return null;
  const venv = join(jb, ".venv", "bin", "python");
  const python =
    pythonBin !== undefined && existsSync(pythonBin) ? pythonBin : existsSync(venv) ? venv : "python3";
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
  const files = new Map(
    Object.entries(doc.files).flatMap(([rel, text]) => (isString(text) ? [[rel, text]] : [])),
  );
  if ([...files.values()].some((text) => text.startsWith("[ERROR:") && text.includes("not available"))) {
    return null;
  }
  const images = Array.isArray(doc.images) ? doc.images.filter((path) => isString(path)) : [];
  return { files, flat: isString(doc.flat) ? doc.flat : "", images };
}

/**
 * The files whose text judge.py's `extract_all_file_contents` cuts (`ext not in SQLITE_EXTS and
 * len(content) > MAX_CHARS_PER_FILE`), each with its length in Python's characters; `limit` stands
 * for `MAX_CHARS_PER_FILE` where a rejudging sets a wider cut. Null where the judge's reader did
 * not run, so a cut nobody could count is not read as none.
 */
export function cutOf(
  jb: string,
  dir: string,
  limit = MAX_CHARS_PER_FILE,
  pythonBin?: string,
): { file: string; chars: number }[] | null {
  const read = judgeExtract(jb, dir, pythonBin);
  if (read === null) return null;
  return [...read.files].flatMap(([file, text]) => {
    const name = file.split("/").at(-1) ?? file;
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
    const chars = pyLen(text);
    return chars > limit && !SQLITE_EXTS.has(ext) ? [{ file, chars }] : [];
  });
}

function hasNestedSymlink(dir: string): boolean {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) return true;
    if (entry.isDirectory() && hasNestedSymlink(full)) return true;
  }
  return false;
}

export function canonicalBenchmarkTasks(
  jb: string,
  options: { readonly requireRubrics?: boolean } = {},
): string[] {
  const { requireRubrics = true } = options;
  const tasksRoot = join(jb, "dataset", "main");
  const rootStat = lstatSync(tasksRoot, { throwIfNoEntry: false });
  if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
  const realRoot = realpathSync(tasksRoot);
  return readdirSync(tasksRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .flatMap((profession) =>
      readdirSync(join(tasksRoot, profession.name), { withFileTypes: true })
        .filter((task) => {
          if (!task.isDirectory() || task.isSymbolicLink()) return false;
          const id = `${profession.name}/${task.name}`;
          try {
            validateTaskId(id);
          } catch {
            return false;
          }
          const taskDir = join(tasksRoot, profession.name, task.name);
          if (!containsPath(realpathSync(taskDir), realRoot)) return false;
          const inputDir = join(taskDir, "task_folder");
          const inputStat = lstatSync(inputDir, { throwIfNoEntry: false });
          if (
            inputStat === undefined ||
            inputStat.isSymbolicLink() ||
            !inputStat.isDirectory() ||
            !containsPath(realpathSync(inputDir), realRoot) ||
            hasNestedSymlink(inputDir)
          ) {
            return false;
          }
          const instructions = join(inputDir, "TASK_INSTRUCTIONS.txt");
          const instStat = lstatSync(instructions, { throwIfNoEntry: false });
          if (instStat === undefined || instStat.isSymbolicLink() || !instStat.isFile()) return false;
          if (!requireRubrics) return true;
          const rubricFile = join(taskDir, "RUBRICS.json");
          const rubricStat = lstatSync(rubricFile, { throwIfNoEntry: false });
          return rubricStat !== undefined && !rubricStat.isSymbolicLink() && rubricStat.isFile();
        })
        .map((task) => `${profession.name}/${task.name}`),
    )
    .toSorted();
}

export function assertCanonicalBenchmarkTasks(
  jb: string,
  tasks: readonly string[],
  options: { readonly requireRubrics?: boolean } = {},
): void {
  const canonical = new Set(canonicalBenchmarkTasks(jb, options));
  for (const task of tasks) {
    if (!canonical.has(task)) {
      throw new Error(
        `task '${task}' does not match an exact canonical benchmark task directory under ${join(jb, "dataset", "main")}`,
      );
    }
  }
}

export function jobBench(
  jb: string,
  store: string,
  claude: Claude,
  agent?: Agent,
  options?: {
    readonly storeRoot?: string | undefined;
    readonly expectedInputHashes?: Readonly<Record<string, string>> | undefined;
    readonly rolloutBinding?: (() => Omit<RolloutBinding, "inputDigest"> | undefined) | undefined;
    readonly rolloutBudget?:
      | ((
          task: string,
          label: string,
        ) =>
          | {
              readonly priorAttempts?: number | undefined;
              readonly priorSpentUsd?: number | undefined;
              readonly maxTaskBudgetUsd?: number | undefined;
              readonly maxRefusals?: number | undefined;
            }
          | undefined)
      | undefined;
    readonly stopOnUnknownCost?: boolean | undefined;
  },
): Omit<Bench, "sections"> & { cache: Map<string, Extract> } {
  const { storeRoot, expectedInputHashes, rolloutBinding, rolloutBudget, stopOnUnknownCost } = options ?? {};
  const rootBoundary =
    storeRoot ?? (basename(resolve(store)) === "dataset" ? dirname(resolve(store)) : store);
  const dataset = (task: string): string => {
    validateTaskId(task);
    return join(jb, "dataset", "main", task, "task_folder");
  };
  const cache = new Map<string, Extract>();
  const extract = (dir: string): Extract => {
    const key = resolve(dir);
    const hit = cache.get(key) ?? judgeExtract(jb, key) ?? rawExtract(key);
    cache.set(key, hit);
    return hit;
  };
  const isDir = (dir: string): boolean => statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
  const evidence: Evidence = {
    taskPrompt: (task) => readFileSync(join(dataset(task), "TASK_INSTRUCTIONS.txt"), "utf8"),
    taskFiles: (task) => (isDir(dataset(task)) ? dataset(task) : null),
    trajectory: (runDir) => {
      const parts = runDir.split(sep);
      const at = parts.indexOf("model_output");
      if (at < 2) throw new Error(`${runDir} is not a JobBench model_output run directory`);
      const [task, label] = [parts.slice(at - 2, at).join("/"), parts.at(-1) ?? ""];
      const dir = join(store, task, "model_traj", label);
      const newest = (isDir(dir) ? readdirSync(dir).filter((name) => name.endsWith(".jsonl")) : [])
        .map((name) => join(dir, name))
        .toSorted((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
      return newest === undefined ? `(no trajectory for ${task} @ ${label})` : renderEvents(newest);
    },
    files: (runDir) => (isDir(runDir) ? extract(runDir).files : new Map()),
    images: (runDir) => (isDir(runDir) ? extract(runDir).images : []),
    text: (runDir) => (isDir(runDir) ? extract(runDir).flat : ""),
  };
  const seed = (task: string): string => {
    const dest = join(store, task, "task_folder");
    const src = dataset(task);
    if (!isDir(src)) throw new Error(`dataset task inputs missing: ${src}`);
    assertContainedStorePath(rootBoundary, store);
    assertContainedStorePath(rootBoundary, join(store, task), { createDir: true });
    assertContainedStorePath(rootBoundary, dest, { allowMissingLeaf: true });
    const expected = expectedInputHashes?.[task];
    const destStat = lstatSync(dest, { throwIfNoEntry: false });
    if (destStat !== undefined) {
      if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
        throw new Error(`${dest}: cached task_folder is symlinked or not a real directory`);
      }
      const destDigest = hashJsonValue(treeContent(dest));
      const srcDigest = hashJsonValue(treeContent(src));
      if (expected !== undefined && destDigest !== expected) {
        throw new Error(`${dest}: cached task_folder disagrees with registered inputs`);
      }
      if (destDigest !== srcDigest) {
        throw new Error(`${dest}: cached task_folder disagrees with source dataset ${src}`);
      }
      return destDigest;
    }
    const tmp = join(store, task, `.task_folder.tmp.${String(runtimeProcess.pid)}-${String(Date.now())}`);
    assertContainedStorePath(rootBoundary, tmp, { allowMissingLeaf: true });
    rmSync(tmp, { recursive: true, force: true });
    cpSync(src, tmp, { recursive: true });
    const stagedDigest = hashJsonValue(treeContent(tmp));
    if (expected !== undefined && stagedDigest !== expected) {
      rmSync(tmp, { recursive: true, force: true });
      throw new Error(`${src}: staged task inputs disagree with registered preflight digest`);
    }
    try {
      renameSync(tmp, dest);
      return stagedDigest;
    } catch (error) {
      rmSync(tmp, { recursive: true, force: true });
      assertContainedStorePath(rootBoundary, dest);
      const racedStat = lstatSync(dest, { throwIfNoEntry: false });
      if (racedStat === undefined || racedStat.isSymbolicLink() || !racedStat.isDirectory()) throw error;
      const racedDigest = hashJsonValue(treeContent(dest));
      if (expected !== undefined && racedDigest !== expected) {
        throw new Error(`${dest}: concurrently seeded task_folder disagrees with registered inputs`, {
          cause: error,
        });
      }
      if (racedDigest !== stagedDigest) {
        throw new Error(`${dest}: concurrently seeded task_folder disagrees with source dataset ${src}`, {
          cause: error,
        });
      }
      return racedDigest;
    }
  };
  return {
    evidence,
    baseHarness: BASE_HARNESS,
    cache,
    async execute(task, harnessDir, runId, onDispatch) {
      const label = runId.replaceAll("/", "__");
      const out = join(store, task, "model_output", label);
      const traj = join(store, task, "model_traj", label);
      assertContainedStorePath(rootBoundary, store);
      assertContainedStorePath(rootBoundary, join(store, task));
      assertContainedStorePath(rootBoundary, dirname(out));
      assertContainedStorePath(rootBoundary, dirname(traj));
      const outStat = lstatSync(out, { throwIfNoEntry: false });
      if (outStat?.isSymbolicLink() === true) {
        throw new Error(`${out}: refusing to remove symlinked model_output target`);
      }
      const inputDigest = seed(task);
      rmSync(out, { recursive: true, force: true });
      cache.delete(resolve(out));
      // `jb_claude_runner.py`'s settings but its task, label and store, which reached the solver's
      // commands through its environment: the arm's name and the folder holding every arm's
      // deliverables.
      const runner = {
        MODEL_ID: claude.model,
        EFFORT: claude.effort,
        MAX_BUDGET_USD: claude.budgetUsd,
      };
      const env = { ...claude.env, ...runner, TIMEOUT_PER_TASK: String(claude.timeoutS), MAX_RETRIES: "2" };
      const bindingBase = rolloutBinding?.();
      const budgetState = rolloutBudget?.(task, label);
      const usd = await rollout(
        {
          store,
          storeRoot: rootBoundary,
          task,
          label,
          ...(bindingBase === undefined ? {} : { binding: { ...bindingBase, inputDigest } }),
          ...(onDispatch === undefined ? {} : { onDispatch }),
          ...(stopOnUnknownCost === true ? { stopOnUnknownCost: true } : {}),
          ...(budgetState?.priorAttempts === undefined ? {} : { priorAttempts: budgetState.priorAttempts }),
          ...(budgetState?.priorSpentUsd === undefined ? {} : { priorSpentUsd: budgetState.priorSpentUsd }),
          ...(budgetState?.maxTaskBudgetUsd === undefined
            ? {}
            : { maxTaskBudgetUsd: budgetState.maxTaskBudgetUsd }),
          ...(budgetState?.maxRefusals === undefined ? {} : { maxRefusals: budgetState.maxRefusals }),
        },
        harnessDir ?? BASE_HARNESS,
        { ...claude, env },
        agent,
      );
      const postOutStat = lstatSync(out, { throwIfNoEntry: false });
      if (
        postOutStat !== undefined &&
        !postOutStat.isSymbolicLink() &&
        postOutStat.isDirectory() &&
        readdirSync(out).some((entry) => !entry.startsWith("."))
      ) {
        assertContainedStorePath(rootBoundary, out);
        return { runDir: out, usd };
      }
      const handoffStat = lstatSync(`${out}.rollout.json`, { throwIfNoEntry: false });
      if (handoffStat !== undefined && !handoffStat.isSymbolicLink() && handoffStat.isFile()) {
        assertContainedStorePath(rootBoundary, `${out}.rollout.json`, { leafKind: "file" });
        throw new DeadRollout(
          `JobBench produced no deliverables for ${task} @ ${label} (terminal solver failure; handoff recorded for deterministic zero grade)`,
          usd,
        );
      }
      const traced =
        isDir(traj) &&
        readdirSync(traj).some(
          (name) =>
            name.endsWith(".jsonl") &&
            splitLines(readFileSync(join(traj, name), "utf8")).some((line) => pyLstrip(line).startsWith("{")),
        );
      throw new DeadRollout(
        `JobBench produced no output for ${task} @ ${label} (${traced ? "trajectory without deliverables" : "dead agent"}: proxy/auth/binary) -- left UNMARKED so the next attempt re-rolls instead of serving an empty rollout as evidence`,
        usd,
      );
    },
    improve: async (call) =>
      await improve(
        { ...call, tries: 2 },
        { ...claude, env: envOf([]) },
        join(dirname(store), "adapt", "_audit", NAMESPACE),
        dirname(store),
      ),
  };
}

/**
 * The pilot's settings and this environment with `_run_runner`'s PATH, the judge's interpreter
 * first. `VIRTUAL_ENV` is added so a `uv pip install` naming no interpreter takes the one `python3`
 * starts.
 */
export function pilotClaude(jb: string): Claude {
  const venv = join(jb, ".venv");
  return {
    bin: "claude",
    ...PILOT,
    env: {
      ...envOf([]),
      PATH: [join(venv, "bin"), dirname(capturedExecPath), runtimeProcess.env.PATH ?? ""].join(":"),
      VIRTUAL_ENV: venv,
    },
  };
}

/**
 * A venv uv made holds no pip, and a `pip` further down the PATH is another interpreter's;
 * `ensurepip` is the interpreter's own and reads no network.
 */
export function ownInstaller(python: string): string | null {
  if (runSync([python, "-m", "pip", "--version"]).exitCode === 0) return null;
  const made = runSync([python, "-m", "ensurepip", "--default-pip"]);
  return made.exitCode === 0 ? `pip added for ${python}` : `${python} has no pip, and ensurepip gave none`;
}

function streamsOf(list: string): Map<string, string[]> {
  const streams = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const task of list
    .split(",")
    .map((each) => each.trim())
    .filter((each) => each !== "")
    .toSorted()) {
    validateTaskId(task);
    if (seen.has(task)) throw new Error(`duplicate task '${task}' in --tasks`);
    seen.add(task);
    const domain = task.split("/")[0] ?? "";
    streams.set(domain, [...(streams.get(domain) ?? []), task]);
  }
  return new Map([...streams].toSorted(([a], [b]) => (a < b ? -1 : 1)));
}

/** `_check_identity`: a second sweep into one directory must be the same experiment. */
let identitySeq = 0;

function holdIdentity(out: string, dir: string, identity: JsonObject): void {
  assertContainedStorePath(out, dir, { createDir: true });
  const path = join(dir, "config.json");
  assertContainedStorePath(out, path, { leafKind: "file", allowMissingLeaf: true });
  const payload = `${pyDumps(identity, { indent: 2 })}\n`;
  const part = join(dir, `.config.json.part-${String(runtimeProcess.pid)}-${String(++identitySeq)}`);
  assertContainedStorePath(out, part, { leafKind: "file", allowMissingLeaf: true });
  writeFileSync(part, payload, { flag: "wx" });
  try {
    linkSync(part, path);
    return;
  } catch (error) {
    if (!isRecord(error) || error.code !== "EEXIST") throw error;
  } finally {
    rmSync(part, { force: true });
  }
  assertContainedStorePath(out, path, { leafKind: "file" });
  if (readFileSync(path, "utf8") !== payload) {
    throw new Error(`${path} belongs to different models or tasks; choose a new --out for a new experiment`);
  }
}

async function sweep(values: {
  tasks?: string;
  out?: string;
  sections?: string;
  jb?: string;
  "dry-run"?: boolean;
  yes?: boolean;
}): Promise<void> {
  const jb = values.jb ?? runtimeProcess.env.HARNESS2_JB_REPO ?? "";
  if (values.tasks === undefined || values.out === undefined || values.sections === undefined || jb === "") {
    throw new Error("sweep needs --tasks, --out, --sections and --jb (or HARNESS2_JB_REPO)");
  }
  const streams = streamsOf(values.tasks);
  const sections = readSections(values.sections);
  const out = resolve(values.out);
  const tasks = [...streams.values()].flat();
  assertCanonicalBenchmarkTasks(jb, tasks, { requireRubrics: false });
  for (const task of tasks) {
    const instrFile = join(jb, "dataset", "main", task, "task_folder", "TASK_INSTRUCTIONS.txt");
    const instrStat = lstatSync(instrFile, { throwIfNoEntry: false });
    if (instrStat === undefined || instrStat.isSymbolicLink() || !instrStat.isFile()) {
      throw new Error(`${task}: no TASK_INSTRUCTIONS.txt under ${jb}/dataset/main`);
    }
  }
  const runsRoot = join(out, "adapt");
  const identity = {
    executor: PILOT.model,
    improver: PILOT.model,
    effort: PILOT.effort,
    budget_usd: PILOT.budgetUsd,
    tasks,
    sections,
  };
  const announce = () => {
    console.log(
      `jb-cc k=1 on ${PILOT.model} (effort ${PILOT.effort}, $${PILOT.budgetUsd} a rollout): ${tasks.length} tasks in ${streams.size} streams`,
    );
    console.log(
      `  each task: 4 rollouts (base1, inv1, dom1, agg1) and 3 sessions (inv1, dom1, agg1), then experience.agg1`,
    );
    console.log(`  prompts: ${JOBS.map((job) => `${job} ${pyLen(prompt(job, sections))} chars`).join(", ")}`);
    console.log(`  writes: ${join(out, "adapt")}, ${join(out, "dataset")}, ${join(out, "library")}`);
  };
  if (values["dry-run"] === true) {
    withMetaLock(out, () => {
      assertSealedProfessionsAllowed(out, NAMESPACE, tasks, undefined);
    });
    announce();
    return;
  }
  if (values.yes !== true) {
    withMetaLock(out, () => {
      assertSealedProfessionsAllowed(out, NAMESPACE, tasks, undefined);
    });
    announce();
    throw new Error(
      "a sweep starts paid claude sessions; --yes is the operator's word for it, --dry-run checks without one",
    );
  }
  const expDir = join(runsRoot, NAMESPACE);
  const libDir = join(out, "library", "jb", "k1-cc", "agg");
  withMetaLock(out, () => {
    assertSealedProfessionsAllowed(out, NAMESPACE, tasks, undefined);
    assertContainedStorePath(out, runsRoot, { createDir: true });
    assertContainedStorePath(out, libDir, { createDir: true });
    assertContainedStorePath(out, join(runsRoot, "_sweeps"), { allowMissingLeaf: true });
    holdIdentity(out, expDir, identity);
    reserveSweepProfessions(out, tasks);
  });
  const sweepLockPath = join(expDir, ".sweep.lock");
  assertContainedStorePath(out, sweepLockPath, { leafKind: "file", allowMissingLeaf: true });
  const sweepLockFd = openSync(sweepLockPath, "a");
  try {
    lockExclusiveSync(sweepLockFd);
    announce();
    const claude = pilotClaude(jb);
    const bench = { ...jobBench(jb, join(out, "dataset"), claude), sections };
    const started = new Date().toISOString();
    const domains = await Promise.all(
      [...streams].map(
        async ([domain, list]) => await runDomain(bench, domain, list, runsRoot, new Library(libDir, domain)),
      ),
    );
    const finished = new Date();
    const record = {
      benchmark: "jb",
      substrate: "cc",
      k: 1,
      modes: ["agg"],
      seed: null,
      tag: "",
      domain_order: [...streams.keys()],
      max_tasks: null,
      only_tasks: tasks,
      started_at: started,
      finished_at: finished.toISOString(),
      n_domains: streams.size,
      domains,
    };
    const sweepsDir = join(runsRoot, "_sweeps");
    assertContainedStorePath(out, sweepsDir, { createDir: true });
    const stamp = finished.toISOString().replaceAll(/[-:]|\.\d+/gu, "");
    const reportPath = join(sweepsDir, `${NAMESPACE}-${stamp}.json`);
    assertContainedStorePath(out, reportPath, { leafKind: "file", allowMissingLeaf: true });
    const part = `${reportPath}.part-${String(runtimeProcess.pid)}`;
    assertContainedStorePath(out, part, { leafKind: "file", allowMissingLeaf: true });
    writeFileSync(part, `${pyDumps(record, { indent: 2 })}\n`, { flag: "wx" });
    renameSync(part, reportPath);
    const failed = domains.reduce((sum, domain) => sum + (isNumber(domain.failed) ? domain.failed : 0), 0);
    if (failed > 0) runtimeProcess.exitCode = 1;
  } finally {
    closeSync(sweepLockFd);
  }
}

async function main(args: readonly string[]): Promise<void> {
  const [verb, ...rest] = args;
  if (verb !== "sweep") {
    throw new Error(
      "usage: jobbench.ts sweep --tasks <profession/taskN,...> --out <dir> --sections <file> --jb <dir> [--dry-run] --yes",
    );
  }
  const { values } = parseArgs({ args: [...rest], options: OPTIONS, strict: true });
  await sweep(values);
}

if (import.meta.main) await main(Bun.argv.slice(2));
