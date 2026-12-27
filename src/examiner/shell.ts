import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { TSchema } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import { writeSlot } from "../audit/probe.ts";
import { DELIVERABLES, readAnswerFiles } from "../kernel/answer-files.ts";
import { type Engine, objectiveOf, scoresOf, type Task } from "../kernel/verify.ts";
import { eventsOf, readCompact, TRACE_KINDS } from "../kernel/log.ts";
import {
  containsPath,
  copyTree,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  replaceFile,
  rmSync,
  statSync,
} from "../meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "../meta/json-runtime.ts";
import { isRecord, isString, type JsonObject, type JsonValue, keyIfDefined } from "../meta/json-shape.ts";
import { dirname, join, resolve } from "../meta/path.ts";
import { availableParallelism } from "../meta/os.ts";
import { errorMessage, warn } from "../meta/process.ts";
import { EXAMINER_HOMES, examinerDirs, snapshotHome } from "../sandbox/policy.ts";
import {
  type CommandSandbox,
  type ExaminerSandboxPolicy,
  inExamSandbox,
  linkInput,
  networkReach,
  networkSentence,
} from "../tools/command.ts";
import { codingTools } from "../tools/answer.ts";
import type { plainWork, reviewsOf, taskHistory } from "./record.ts";
import { installedPrograms } from "../harness/programs.ts";

const FROM_FILE =
  'Any JSON value may be given as { "from_file": "<path>" } relative to your home (e.g. "text": { "from_file": "a.csv" } loads raw UTF-8 text including .json files, "base64": { "from_file": "a.xlsx" } loads raw bytes as base64, other .json files load as JSON, and other files load as UTF-8 text).';

const EXAMINER_LIMITS = { shellDefaultSeconds: 300, shellMaxSeconds: 900 };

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

const linked = (shell: CommandSandbox, name: string): boolean =>
  lstatSync(join(shell.dirs.home, name), { throwIfNoEntry: false })?.isSymbolicLink() === true;

export async function examinerShell(shell: CommandSandbox | undefined, enters: string): Promise<AgentTool[]> {
  if (shell === undefined) return [];
  const network = await networkReach(shell);
  const engines = installedPrograms(shell.toolTree);
  const hasSeeds = existsSync(join(shell.dirs.home, "seeds"));
  const seedNote = hasSeeds
    ? " seeds/ holds read-only unlabeled public workspaces for domain realism (author original tasks; never copy tasks verbatim)."
    : "";
  const sharedNote = linked(shell, "shared")
    ? " shared/ holds the read-only public contract, resources and released practice tasks."
    : "";
  const checksNote = linked(shell, "checks")
    ? " checks/ holds the frozen check program, read-only: run it on answers of your own before you hand a task in."
    : "";
  const sandboxNote = ` The command runs in your home directory, which holds what earlier Examiner sessions of this campaign left there and is kept for the next. It can write there and $TMPDIR, which is kept for the whole session; a path under /tmp is not: a write there is refused, or lands in a folder that does not outlive the command. It can read the host's own toolchains and public runtime roots, but no repository or private data. ${networkSentence(network)}${engines.length === 0 ? "" : ` The engines the exam's checks run are installed, and run by name: ${engines.join(", ")}. They compute; update_taskset runs the checks on the answer you send with a task.`}${checksNote}${seedNote}${sharedNote} Parallelize independent task or witness computations up to $ANA_SOLVE_CPUS workers, and submit tasks in batches to update_taskset where convenient. Nothing a command starts runs on after it returns. ${enters}.`;
  return codingTools(shell, ["bash", "read", "write"]).map((each) =>
    each.name === "bash" ? { ...each, description: `${each.description}${sandboxNote}` } : each,
  );
}

export async function inExaminerSandbox<T>(
  { log, id }: { readonly log: string; readonly id: string },
  sandbox: ExaminerSandbox,
  run: (runtime: ExaminerRuntime) => Promise<T>,
): Promise<T> {
  const began = performance.now();
  const dirs = examinerDirs(log, id);
  const { keep, seedDir, sharedDir, engines } = sandbox;
  const readonlyLinks = [
    ...(engines?.checks === undefined ? [] : ([["checks", realpathSync(engines.checks)]] as const)),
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
    {
      dirs,
      sandbox: policy,
      who: "an Examiner",
      limits: EXAMINER_LIMITS,
      cpus: Math.min(availableParallelism(), Math.max(2, Math.floor(availableParallelism() / 2))),
    },
    async ({ shell, pinned }) => {
      const { home } = dirs;
      if (keep !== undefined && existsSync(keep)) copyTree(keep, home);
      const linkReadonly = () => {
        for (const [name, target] of readonlyLinks) linkInput(join(home, name), target);
      };
      linkReadonly();
      const kept = (sessionId: string) => {
        if (keep === undefined) return;
        for (const [name] of readonlyLinks) linkInput(join(home, name), null);
        rmSync(keep, { recursive: true, force: true });
        copyTree(home, keep);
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
      kept(isString(ended?.session) ? ended.session : id);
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
      `from_file names ${path}, which is not valid UTF-8: give a binary file as "base64": { "from_file": "${path}" }`,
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

export const PLAIN_ANSWERS = "plain-answers";

export function showPlainWork(
  home: string,
  log: string,
  { tasks }: Pick<NonNullable<ReturnType<typeof plainWork>>, "tasks">,
): void {
  const into = join(home, PLAIN_ANSWERS);
  rmSync(into, { recursive: true, force: true });
  for (const { taskId, tries } of tasks) {
    mkdirSync(join(into, taskId), { recursive: true });
    for (const [nth, { files }] of tries.entries())
      writeSlot(join(into, taskId, String(nth + 1)), { files: readAnswerFiles(log, files) });
    const scores = tries.map(({ kind, checker, marked }) => ({
      valid: kind === "pass",
      ...keyIfDefined("handedIn", kind === null ? false : undefined),
      computed: objectiveOf(checker),
      items: scoresOf(checker),
      ...(marked === undefined
        ? {}
        : { points: { share: marked.share, marks: marked.marks.map((one) => ({ ...one })) } }),
    }));
    replaceFile(join(into, taskId, "scores.json"), `${capturedJsonStringify(scores, null, 2)}\n`);
  }
}

export function syncExamHome(
  home: string | undefined,
  tasks: readonly Task[],
  state: {
    readonly metrics: ReturnType<typeof taskHistory>["metrics"];
    readonly reviews: ReturnType<typeof reviewsOf>;
    readonly opening: string;
    readonly shown: readonly Task[];
  },
): void {
  if (home === undefined) return;
  replaceFile(join(home, "metrics.json"), `${capturedJsonStringify(state.metrics, null, 2)}\n`);
  replaceFile(join(home, "reviews.json"), `${capturedJsonStringify(state.reviews, null, 2)}\n`);
  replaceFile(join(home, "opening.md"), `${state.opening}\n`);
  const tasksDir = join(home, "tasks");
  const stat = lstatSync(tasksDir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) rmSync(tasksDir);
  mkdirSync(tasksDir, { recursive: true });
  for (const { taskId } of state.shown) rmSync(join(tasksDir, `${taskId}.json`), { force: true });
  for (const { taskId, family, publicInput, hidden, checker } of tasks) {
    replaceFile(
      join(tasksDir, `${taskId}.json`),
      `${capturedJsonStringify({ taskId, family, publicInput, hidden, checker }, null, 2)}\n`,
    );
  }
}
