import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { TSchema } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import { DELIVERABLES } from "../kernel/answer-files.ts";
import type { Engine, Task } from "../kernel/verify.ts";
import { eventsOf, readCompact, TRACE_KINDS } from "../kernel/log.ts";
import { sha256OfFile } from "../meta/digest.ts";
import {
  chmodSync,
  cloneFile,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  replaceFile,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "../meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "../meta/json-runtime.ts";
import { isRecord, isString, type JsonObject, type JsonValue } from "../meta/json-shape.ts";
import { basename, dirname, join, resolve } from "../meta/path.ts";
import { containsPath } from "../meta/path-containment.ts";
import { isSafePathSegment } from "../meta/path-segment.ts";
import { runtimeProcess, warn } from "../meta/process.ts";
import { errorMessage } from "../meta/runtime-values.ts";
import { compareCodeUnits } from "../meta/stable-json.ts";
import { inExamSandbox, linkInput, networkReach, networkSentence, solveDirs } from "../tools/command.ts";
import type { CommandSandbox, ExaminerSandboxPolicy, SolveDirs } from "../tools/command.ts";
import { codingTools } from "../tools/coding.ts";
import type { reviewsOf, taskHistory } from "./record.ts";
import { installedPrograms } from "../harness/programs.ts";

const FROM_FILE =
  'Any JSON value may be given as { "from_file": "<path>" } relative to your home (e.g. "text": { "from_file": "a.csv" } loads raw UTF-8 text including .json files, "base64": { "from_file": "a.xlsx" } loads raw bytes as base64, other .json files load as JSON, and other files load as UTF-8 text).';

export interface ExaminerSandbox extends ExaminerSandboxPolicy {
  readonly keep?: string | undefined;
  readonly seedDir?: string | undefined;
  readonly sharedDir?: string | undefined;
}

export interface ExaminerRuntime {
  readonly shell: CommandSandbox;
  readonly pinned: readonly Engine[];
  readonly began: number;
  readonly keep: (sessionId: string) => void;
}

export const examinerDirs = (log: string, id: string): SolveDirs =>
  solveDirs(`exam-${basename(dirname(log))}-${id}`);

export async function examinerShell(shell: CommandSandbox | undefined, enters: string): Promise<AgentTool[]> {
  if (shell === undefined) return [];
  const network = await networkReach(shell);
  const engines = installedPrograms(shell.toolTree);
  const hasSeeds = existsSync(join(shell.dirs.home, "seeds"));
  const hasShared = lstatSync(join(shell.dirs.home, "shared"), { throwIfNoEntry: false })?.isSymbolicLink();
  const seedNote = hasSeeds
    ? " seeds/ holds read-only unlabeled public workspaces for domain realism (author original tasks; never copy tasks verbatim)."
    : "";
  const sharedNote =
    hasShared === true
      ? " shared/ holds the read-only public contract, resources and released practice tasks."
      : "";
  const sandboxNote = ` The command runs in your home directory, which holds what earlier Examiner sessions of this campaign left there and is kept for the next. It can write there and $TMPDIR, which is kept for the whole session; a path under /tmp is not: a write there is refused, or lands in a folder that does not outlive the command. It can read the host's own toolchains and public runtime roots, but no repository or private data. ${networkSentence(network)}${engines.length === 0 ? "" : ` The engines the exam's checks run are installed, and run by name: ${engines.join(", ")}. They compute; try_answer and update_taskset (with an inline witness) run the checks on an answer.`}${seedNote}${sharedNote} Nothing a command starts runs on after it returns. ${enters}.`;
  return codingTools(shell, ["bash", "read", "write"]).map((each) =>
    each.name === "bash" ? { ...each, description: `${each.description}${sandboxNote}` } : each,
  );
}

export const EXAMINER_HOMES = "examiner-homes";

export async function inExaminerSandbox<T>(
  { log, id }: { readonly log: string; readonly id: string },
  sandbox: ExaminerSandbox,
  run: (runtime: ExaminerRuntime) => Promise<T>,
): Promise<T> {
  const began = performance.now();
  const dirs = examinerDirs(log, id);
  const { keep, seedDir, sharedDir } = sandbox;
  const readonlyLinks = [
    ...(seedDir === undefined ? [] : ([["seeds", realpathSync(seedDir)]] as const)),
    ...(sharedDir === undefined ? [] : ([["shared", realpathSync(sharedDir)]] as const)),
  ];
  const policy: ExaminerSandboxPolicy =
    readonlyLinks.length === 0
      ? sandbox
      : {
          ...sandbox,
          readAllowRoots: [...(sandbox.readAllowRoots ?? []), ...readonlyLinks.map(([, target]) => target)],
        };
  return inExamSandbox(
    { dirs, sandbox: policy, who: "an Examiner", limits: { shellDefaultSeconds: 300, shellMaxSeconds: 900 } },
    async ({ shell, pinned }) => {
      const { home } = dirs;
      const carry = { recursive: true, verbatimSymlinks: true } as const;
      if (keep !== undefined && existsSync(keep)) cpSync(keep, home, carry);
      const linkReadonly = () => {
        for (const [name, target] of readonlyLinks) linkInput(join(home, name), target);
      };
      linkReadonly();
      const kept = (sessionId: string) => {
        if (keep === undefined) return;
        for (const [name] of readonlyLinks) linkInput(join(home, name), null);
        rmSync(keep, { recursive: true, force: true });
        cpSync(home, keep, carry);
        try {
          snapshotHome(home, join(dirname(keep), EXAMINER_HOMES), sessionId);
        } catch (error) {
          warn(`examiner home snapshot skipped for ${sessionId}: ${errorMessage(error)}`);
        }
        linkReadonly();
      };
      const result = await run({ shell, pinned, began, keep: kept });
      const ended = eventsOf(readCompact(log, TRACE_KINDS), ["exam.finished", "draft.finished"]).at(-1)?.event
        .data;
      if (!(ended?.ended === "crashed" && Number(ended.running) > 0)) {
        kept(isString(ended?.session) ? ended.session : id);
      }
      return result;
    },
  );
}

export function fromHome<Parameters extends TSchema>(
  home: string | undefined,
  definition: ToolRegistration<Parameters>,
): ToolRegistration<Parameters> {
  const expand = (value: JsonValue, field = "", deep = 0): JsonValue => {
    if (Array.isArray(value)) return value.map((item) => expand(item, "", deep));
    if (isString(value) && /^\s*\{\s*"from_file"\s*:\s*"[^"\\]+"\s*\}\s*$/u.test(value)) {
      return expand(parseJsonAs<JsonValue>(value), field, deep);
    }
    if (!isRecord(value)) return value;
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "from_file") {
      if (!isString(value.from_file)) {
        throw new Error('from_file must be a relative path string, e.g. { "from_file": "path/to/file" }');
      }
      if (deep === 4) {
        throw new Error(`from_file names ${value.from_file} from a file 4 files deep: give it inline`);
      }
      if (field === "base64") return homeFile(home, value.from_file, "base64");
      if (field === "text") return homeFile(home, value.from_file, "raw");
      return expand(homeFile(home, value.from_file, "json"), field, deep + 1);
    }
    return Object.fromEntries(keys.map((key) => [key, expand(value[key] ?? null, key, deep)]));
  };
  return {
    ...definition,
    description: home === undefined ? definition.description : `${definition.description} ${FROM_FILE}`,
    prepareArguments: (spelled) => {
      // SAFETY: a call's arguments are the JSON object the provider parsed, and a file holds JSON.
      const args = expand(spelled as JsonValue) as JsonObject;
      try {
        validateToolArguments(definition, {
          type: "toolCall",
          id: "",
          name: definition.name,
          arguments: args,
        });
      } catch (error) {
        const [faults = ""] = errorMessage(error).split("\n\nReceived arguments:");
        throw new Error(faults, { cause: error });
      }
      // SAFETY: just checked against the tool's schema, which pi checks and coerces it by again.
      return args as ReturnType<NonNullable<ToolRegistration<Parameters>["prepareArguments"]>>;
    },
  };
}

function homeFile(home: string | undefined, path: string, encoding: "raw" | "json" | "base64"): JsonValue {
  if (home === undefined)
    throw new Error(`from_file names ${path}, and this session has no home: give the value inline`);
  const root = realpathSync(home);
  const file = resolve(root, path);
  if (!containsPath(file, root))
    throw new Error(
      `from_file names ${path}, which lies outside your home: name a file under it, by its path relative to it`,
    );
  if (!existsSync(file)) throw new Error(`from_file names ${path}, and your home holds no such file`);
  const real = realpathSync(file);
  if (!containsPath(real, root))
    throw new Error(`from_file names ${path}, which links outside your home: name a file under it`);
  const stat = statSync(real);
  if (!stat.isFile()) throw new Error(`from_file names ${path}, which is not a regular file`);
  if (stat.size > DELIVERABLES.bytes)
    throw new Error(
      `from_file names ${path} (${String(stat.size)} bytes), over the ${String(DELIVERABLES.bytes)}-byte limit`,
    );
  if (encoding === "base64") return readFileSync(real).toString("base64");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(real));
  } catch (error) {
    throw new Error(
      `from_file names ${path}, which is not valid UTF-8 (use encoding: "base64" for binary files)`,
      { cause: error },
    );
  }
  if (encoding === "raw" || !/\.json$/iu.test(real)) return text;
  try {
    return parseJsonAs<JsonValue>(text);
  } catch (error) {
    throw new Error(`from_file names ${path}, which is not valid JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

const OBJECTS = "objects";
const SKIP_DIRS: ReadonlySet<string> = new Set(
  "node_modules .bundle-snapshots __pycache__ .git .cache .cargo .local .matplotlib Library build .venv venv target .pio dist .pytest_cache".split(
    " ",
  ),
);

const isPrivateName = (name: string): boolean =>
  name === ".env" || name.startsWith(".env.") || name.endsWith(".env") || name === "auth.json";

type HomeEntry =
  | { readonly path: string; readonly kind: "dir" }
  | { readonly path: string; readonly kind: "symlink"; readonly target: string }
  | { readonly path: string; readonly kind: "file"; readonly sha256: string; readonly mode: number };

function writeAtomic(path: string, write: (temp: string) => void): void {
  const temp = `${path}.${String(runtimeProcess.pid)}.tmp`;
  write(temp);
  renameSync(temp, path);
}

function walkHome(root: string, prefix: string, objects: string, out: HomeEntry[]): void {
  for (const name of readdirSync(join(root, prefix)).toSorted(compareCodeUnits)) {
    if (isPrivateName(name)) continue;
    const path = prefix === "" ? name : `${prefix}/${name}`;
    const full = join(root, path);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) out.push({ path, kind: "symlink", target: readlinkSync(full) });
    else if (stat.isDirectory() && !SKIP_DIRS.has(name)) {
      out.push({ path, kind: "dir" });
      walkHome(root, path, objects, out);
    } else if (stat.isFile()) {
      const sha256 = sha256OfFile(full);
      const blob = join(objects, sha256);
      if (!existsSync(blob)) writeAtomic(blob, (temp) => cloneFile(full, temp));
      out.push({ path, kind: "file", sha256, mode: stat.mode & 0o777 });
    }
  }
}

function manifestPath(store: string, session: string): string {
  if (!isSafePathSegment(session)) throw new Error(`unsafe examiner home snapshot id: ${session}`);
  return join(store, `${session}.json`);
}

export function snapshotHome(home: string, store: string, session: string): void {
  const manifest = manifestPath(store, session);
  if (!existsSync(home)) return;
  const objects = join(store, OBJECTS);
  mkdirSync(objects, { recursive: true });
  const entries: HomeEntry[] = [];
  walkHome(home, "", objects, entries);
  writeAtomic(manifest, (temp) => writeFileSync(temp, `${capturedJsonStringify({ session, entries })}\n`));
}

export function syncExamHome(
  home: string | undefined,
  tasks: readonly Task[],
  state: {
    readonly metrics: ReturnType<typeof taskHistory>["metrics"];
    readonly reviews: ReturnType<typeof reviewsOf>;
    readonly opening: string;
    readonly hostTasks: Set<string>;
  },
): void {
  if (home === undefined) return;
  replaceFile(join(home, "metrics.json"), `${capturedJsonStringify(state.metrics, null, 2)}\n`);
  replaceFile(join(home, "reviews.json"), `${capturedJsonStringify(state.reviews, null, 2)}\n`);
  replaceFile(join(home, "opening.md"), `${state.opening}\n`);
  const tasksDir = join(home, "tasks");
  const stat = lstatSync(tasksDir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) rmSync(tasksDir, { force: true });
  mkdirSync(tasksDir, { recursive: true });
  const current = new Set<string>();
  for (const { taskId, family, publicInput, hidden, checker } of tasks) {
    if (!isSafePathSegment(taskId)) continue;
    const name = `${taskId}.json`;
    current.add(name);
    replaceFile(
      join(tasksDir, name),
      `${capturedJsonStringify({ taskId, family, publicInput, hidden, checker }, null, 2)}\n`,
    );
  }
  for (const name of state.hostTasks) {
    if (!current.has(name)) rmSync(join(tasksDir, name), { force: true });
  }
  state.hostTasks.clear();
  for (const name of current) state.hostTasks.add(name);
}

export function restoreHome(store: string, session: string, target: string): boolean {
  const manifest = manifestPath(store, session);
  if (!existsSync(manifest)) return false;
  const { entries } = parseJsonAs<{ readonly entries: readonly HomeEntry[] }>(readFileSync(manifest, "utf8"));
  mkdirSync(target, { recursive: true });
  for (const entry of entries) {
    const dest = join(target, entry.path);
    if (entry.kind === "dir") mkdirSync(dest, { recursive: true });
    else if (entry.kind === "symlink") symlinkSync(entry.target, dest);
    else {
      cloneFile(join(store, OBJECTS, entry.sha256), dest);
      chmodSync(dest, entry.mode);
    }
  }
  return true;
}
