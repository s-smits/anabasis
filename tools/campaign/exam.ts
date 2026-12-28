import { type SlotContent, writeSlot } from "#src/audit/probe.ts";
import { examStaged, stagedExamOf } from "#src/campaign/opening.ts";
import { checkCouldNotRun } from "#src/kernel/solve.ts";
import { calibrationsOf, writtenTasks } from "#src/kernel/solves.ts";
import { canonicalFamily } from "#src/kernel/reports.ts";
import { hashJsonValue } from "#src/meta/digest.ts";
import { refuseNamingHome } from "#src/builder/store.ts";
import type { Draft } from "#src/examiner/draft.ts";
import { referenceTrial } from "#src/examiner/record.ts";
import { PLAIN_ANSWERS } from "#src/examiner/shell.ts";
import { type Control, liveChecker, readChecker, type ToolAvailability } from "#src/kernel/acceptance.ts";
import { type ControlFile, readAnswerFiles, textFiles } from "#src/kernel/answer-files.ts";
import {
  type Contract,
  contractHash,
  hasJudge,
  objectiveLine,
  publicContractHash,
} from "#src/kernel/contract.ts";
import { read, TRACE_KINDS } from "#src/kernel/log.ts";
import { exampleId, type TaskPackage, taskVersion } from "#src/kernel/task.ts";
import {
  type Brief,
  CHECK_PROGRAM_CONTRACT,
  checkProgramVersion,
  HOST_TOOLS_FILE,
  openVerifier,
  readBrief,
  resolveVerifierTool,
  type Task,
  type Verifier,
} from "#src/kernel/verify.ts";
import {
  BRIEF_FILE,
  CHECK_BRIEF,
  CONTROLS_FILE,
  EVALUATOR_FILE,
  TASKS_FILE,
  TOOL_TREE_DIR,
} from "#src/meta/bundle-layout.ts";
import {
  copyTree,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { type JsonObject, type JsonValue, keyIfDefined, textOf } from "#src/meta/json-shape.ts";
import { basename, dirname, isSafePathSegment, join } from "#src/meta/path.ts";
import { errorMessage } from "#src/meta/process.ts";
import { toolTreeSearchDirs } from "#src/sandbox/isolation.ts";
import { type PublicResource, publicResource } from "#src/tools/answer.ts";

type Staged = { readonly bundle: string; readonly checks: string };
interface PackBrief extends Brief {
  readonly domain: string;
  readonly scope?: string;
  readonly conventions?: string;
  readonly ruleDecisions: readonly (JsonObject & { id: string; statement: string; visibility: string })[];
  readonly truthChecks: (Brief["truthChecks"][number] & { readonly assertion: string })[];
}
type ControlRow = { taskId: string; artifact: JsonValue; files?: ControlFile[] };
type PackControls = {
  readonly accept: readonly ControlRow[];
  readonly baseline?: readonly ControlRow[];
  readonly reject: readonly (ControlRow & { expectedCheckId: string })[];
};

const BATTERY_FILES = new Set(["tasks.json", "controls.json"]);

export { exampleId };

export function checkProgram(bundle: string, to: string): string {
  const partial = `${to}.partial`;
  rmSync(partial, { recursive: true, force: true });
  cpSync(join(bundle, "correctness-model"), partial, {
    recursive: true,
    filter: (path) => !BATTERY_FILES.has(basename(path)),
  });
  renameSync(partial, to);
  return to;
}

export const readPack = (bundle: string, checks?: string): { brief: PackBrief; tasks: Task[] } => ({
  brief: parseJsonAs<PackBrief>(
    readFileSync(checks === undefined ? join(bundle, BRIEF_FILE) : join(checks, CHECK_BRIEF), "utf8"),
  ),
  tasks: parseJsonAs<Task[]>(readFileSync(join(bundle, TASKS_FILE), "utf8")),
});

export function toolOnPath(bundle: string): (toolId: string) => ToolAvailability {
  const tools = join(bundle, ".toolchain");
  return (toolId) => resolveVerifierTool(tools, toolId)?.kind ?? false;
}

export function packControls(bundle: string): Control[] {
  const {
    accept,
    baseline = [],
    reject,
  } = parseJsonAs<PackControls>(readFileSync(join(bundle, CONTROLS_FILE), "utf8"));
  const toControl = (
    { taskId, artifact, files }: PackControls["accept"][number],
    refusedBy: string | null,
  ): Control => ({
    taskId,
    answer: artifact,
    refusedBy,
    ...keyIfDefined("files", files && textFiles(files)),
  });
  return [
    ...accept.map((row) => toControl(row, null)),
    ...baseline.map((row) => ({ ...toControl(row, null), baseline: true as const })),
    ...reject.map((row) => toControl(row, row.expectedCheckId)),
  ];
}

export const contractOf = (brief: PackBrief): Contract => ({
  conventions: brief.conventions ?? "",
  rules: brief.ruleDecisions.filter((rule) => rule.visibility === "public"),
  scope: brief.scope ?? brief.domain,
  ...keyIfDefined("objective", brief.objective),
});

export function packageOf(checks: string, task: Task, brief = readBrief(checks)): TaskPackage {
  const cited = brief.truthChecks.flatMap((check) => check.citedDecisionIds);
  return { ...task, ruleIds: [...new Set(cited)], checks };
}

export function sweepResources(brief: PackBrief): PublicResource[] {
  const pick = (row: JsonObject, keys: readonly string[]): JsonObject =>
    Object.fromEntries(keys.flatMap((key) => (row[key] === undefined ? [] : [[key, row[key]]])));
  const named: [string, JsonValue[]][] = [
    [
      "public-scope",
      brief.scope === undefined && brief.conventions === undefined
        ? []
        : [{ domain: brief.domain, scope: brief.scope ?? "", conventions: brief.conventions ?? "" }],
    ],
    [
      "public-objective",
      brief.objective === undefined || brief.objective.items !== undefined
        ? []
        : [{ ...brief.objective, statement: objectiveLine(brief.objective) }],
    ],
    [
      "public-rule-decisions",
      brief.ruleDecisions
        .filter((decision) => decision.visibility === "public")
        .map((row) => pick(row, ["id", "visibility", "statement", "source"])),
    ],
  ];
  return named.flatMap(([name, content]) => (content.length > 0 ? [publicResource(name, content)] : []));
}

export { stagedExamOf };

function stageTools(bundle: string, draft: Draft, sourceHome?: string): void {
  const toolchain = join(bundle, TOOL_TREE_DIR);
  if (sourceHome !== undefined) {
    const homeTools = join(sourceHome, TOOL_TREE_DIR);
    const homeStat = lstatSync(homeTools, { throwIfNoEntry: false });
    if (homeStat !== undefined) {
      if (!homeStat.isDirectory()) {
        throw new Error(`${TOOL_TREE_DIR} in your drafting home must be a directory, not a file or symlink`);
      }
      const homeBinStat = lstatSync(join(homeTools, "bin"), { throwIfNoEntry: false });
      if (homeBinStat !== undefined && !homeBinStat.isDirectory()) {
        throw new Error(".toolchain/bin in your drafting home must be a directory, not a file or symlink");
      }
    }
    const sameTree =
      homeStat !== undefined &&
      lstatSync(toolchain, { throwIfNoEntry: false })?.isDirectory() === true &&
      realpathSync(homeTools) === realpathSync(toolchain);
    if (!sameTree) rmSync(toolchain, { recursive: true, force: true });
    if (homeStat !== undefined) {
      if (!sameTree) copyTree(homeTools, toolchain);
      refuseNamingHome(toolchain, sourceHome, TOOL_TREE_DIR);
    }
  }
  const binDir = join(toolchain, "bin");
  const binStat = lstatSync(binDir, { throwIfNoEntry: false });
  if (binStat !== undefined && !binStat.isDirectory()) {
    throw new Error(".toolchain/bin in your drafting home must be a directory, not a file or symlink");
  }
  mkdirSync(binDir, { recursive: true });
  const stagedPath = toolTreeSearchDirs(toolchain).join(":");
  const engines = [
    ...new Set([...draft.checks.flatMap(({ tools }) => tools ?? []), ...(draft.objectiveTools ?? [])]),
  ].filter(isSafePathSegment);
  for (const engine of engines) {
    const binEntry = join(binDir, engine);
    const entryStat = lstatSync(binEntry, { throwIfNoEntry: false });
    if (entryStat?.isSymbolicLink() === true && !existsSync(binEntry)) {
      throw new Error(`.toolchain/bin/${engine} is a broken symlink`);
    }
    if (entryStat?.isFile() === true && (entryStat.mode & 0o111) === 0) {
      throw new Error(`.toolchain/bin/${engine} is not executable (run chmod +x)`);
    }
  }
  const hostOnly = engines.filter((engine) => Bun.which(engine, { PATH: stagedPath }) === null);
  const hostFile = join(toolchain, HOST_TOOLS_FILE);
  rmSync(hostFile, { force: true });
  writeFileSync(hostFile, `${capturedJsonStringify({ origin: "draft", tools: hostOnly }, null, 2)}\n`);
}

export function stageExam(dir: string, draft: Draft, sourceHome?: string): Staged {
  const { bundle, checks } = examStaged(dir, draft);
  if (existsSync(checks)) {
    if (sourceHome !== undefined) stageTools(bundle, draft, sourceHome);
    return { bundle, checks };
  }
  const model = join(bundle, "correctness-model");
  mkdirSync(model, { recursive: true });
  stageTools(bundle, draft, sourceHome);
  const brief = {
    correctnessContract: CHECK_PROGRAM_CONTRACT,
    ...keyIfDefined("submittedDir", draft.submittedDir),
    domain: draft.domain,
    scope: draft.scope,
    conventions: draft.conventions,
    ruleDecisions: draft.rules.map((rule) => ({ ...rule, visibility: "public" })),
    truthChecks: draft.checks.map(({ id, rule, rules, assertion, tools }) => {
      const safe = (tools ?? []).filter(isSafePathSegment);
      return {
        id,
        assertion,
        citedDecisionIds: [...new Set([rule, ...(rules ?? [])])],
        execution: keyIfDefined("requiredToolIds", safe.length > 0 ? safe : undefined),
      };
    }),
    ...keyIfDefined("objective", draft.objective),
    ...keyIfDefined("objectiveTools", draft.objective === undefined ? undefined : draft.objectiveTools),
    artifactSchema: [],
    designRuleConstants: [],
  };
  const rowOf = ({ task, answer, files }: Draft["accept"][number]) => ({
    taskId: exampleId(task),
    artifact: answer,
    ...keyIfDefined("files", files),
  });
  const controls = {
    accept: draft.accept.map(rowOf),
    ...keyIfDefined("baseline", draft.baseline?.map(rowOf)),
    reject: draft.reject.map((row) => ({ ...rowOf(row), expectedCheckId: row.check })),
  };
  for (const [file, value] of [
    [CHECK_BRIEF, brief],
    ["tasks.json", draft.tasks.map((task, index) => ({ taskId: exampleId(index), ...task }))],
    ["controls.json", controls],
  ] as const) {
    writeFileSync(join(model, file), `${capturedJsonStringify(value, null, 2)}\n`);
  }
  writeFileSync(join(model, EVALUATOR_FILE), draft.evaluator);
  checkProgram(bundle, checks);
  return { bundle, checks };
}

type Exam = Staged & { readonly log: string; readonly otherTrees?: readonly string[] };

function openExam({ bundle, checks, otherTrees }: Omit<Exam, "log">) {
  const tools = join(bundle, TOOL_TREE_DIR);
  const verify = openVerifier({ checks, tools, otherTrees });
  const pack = readPack(bundle, checks);
  const contract = contractOf(pack.brief);
  const program = checkProgramVersion(checks);
  if (verify.identity?.checks !== hashJsonValue(program))
    throw new Error("check program changed while opening verifier");
  const checker = { contract: contractHash(contract), ...verify.identity };
  return { ...pack, bundle, checks, tools, verify, checker, contract, program };
}

type OpenExam = ReturnType<typeof openExam>;

export function auditedExam(log: string, id: string): PublicExam | undefined {
  const exam = join(dirname(log), "exams", id);
  const checks = join(exam, "checks");
  if (!existsSync(checks)) return undefined;
  const { brief, tasks } = readPack(join(exam, "bundle"), checks);
  return { checks, contract: contractOf(brief), tasks };
}

async function controlsOf(seen: OpenExam, width: number) {
  const { bundle, checks, tools, verify, checker, contract, tasks, brief } = seen;
  const controls = packControls(bundle);
  const reading = await readChecker({
    verify,
    brief,
    contract,
    tasks,
    controls,
    found: toolOnPath(dirname(tools)),
    width,
  });
  const after = liveChecker(contract, { checks, tools });
  if (after.checks !== checker.checks || after.tools !== checker.tools)
    throw new Error("exam instrument (contract, checks, or verifier tools) changed during checker read");
  return { checks, contract, tasks, controls, verify, reading };
}

function uniformDeliverablesNote(controls: readonly Control[]): string[] {
  const accepts = controls.filter(({ refusedBy, baseline }) => refusedBy === null && baseline !== true);
  if (accepts.length < 2) return [];
  const sets = accepts.map(({ files = [] }) =>
    files
      .map(({ path }) => path)
      .toSorted()
      .join("\0"),
  );
  if (sets[0] === "" || new Set(sets).size !== 1) return [];
  const listed = (accepts[0]?.files ?? [])
    .map(({ path }) => path)
    .toSorted()
    .join(", ");
  return [
    `[uniform-deliverables] Every accept control delivers the same file set (${listed}). If the domain spans varied tasks, confirm the evaluator and scope allow other deliverables and goals.`,
  ];
}

export async function draftReading(dir: string, draft: Draft, width: number, sourceHome?: string) {
  try {
    const exam = openExam(stageExam(dir, draft, sourceHome));
    const result = await controlsOf(exam, width);
    const notes = [...result.reading.notes, ...uniformDeliverablesNote(result.controls)];
    return {
      faults: result.reading.faults,
      read: { ...result, reading: { ...result.reading, notes }, bundle: exam.bundle, checker: exam.checker },
    };
  } catch (error) {
    return { faults: [`the check program could not be put to its controls: ${errorMessage(error)}`] };
  }
}

type PublicExam = Pick<OpenExam, "contract" | "checks" | "tasks">;

interface PlainAnswer {
  readonly key: string;
  readonly inputHash: string;
  readonly task: Task;
  readonly plain: SlotContent;
  readonly valid: boolean;
  readonly said: string | undefined;
}

export function plainAnswers(log: string) {
  const kept: PlainAnswer[] = [];
  const heard = new Map<string, string>();
  const attempted = new Set<string>();
  const sameFamily = (one: Task, other: Task) =>
    canonicalFamily(one.family) === canonicalFamily(other.family);
  const keyOf = (contract: Contract, { publicInput }: Task) =>
    hashJsonValue({ contract: publicContractHash(contract), publicInput });
  return {
    hasTried(task: Task): boolean {
      return heard.has(hashJsonValue(task.publicInput));
    },
    hasAttempted(task: Task): boolean {
      const inputHash = hashJsonValue(task.publicInput);
      return heard.has(inputHash) || attempted.has(inputHash);
    },
    keep({ contract, checks, tasks }: PublicExam, from: number, home?: string): string[] {
      const events = read(log, TRACE_KINDS);
      const batch = calibrationsOf(events).filter(({ started }) => started >= from);
      const { answers, lines } = referenceTrial(events, batch);
      const settled = new Set(
        batch
          .filter(
            ({ ending }) => ending !== null && (ending.outcome !== "non-result" || checkCouldNotRun(ending)),
          )
          .map(({ start }) => textOf(start.task)),
      );
      const currentContract = contractHash(contract);
      const brief = readBrief(checks);
      const program = checkProgramVersion(checks);
      for (const task of tasks) {
        const inputHash = hashJsonValue(task.publicInput);
        const line = lines.get(task.taskId);
        if (line !== undefined) {
          attempted.add(inputHash);
          if (settled.has(task.taskId)) heard.set(inputHash, line);
        }
        const currentVersion = taskVersion(packageOf(checks, task, brief), program);
        for (const ans of answers.filter(({ taskId }) => taskId === task.taskId)) {
          const matched = ans.contract === currentContract && ans.version === currentVersion;
          kept.unshift({
            key: matched ? keyOf(contract, task) : `${ans.contract}:${ans.version}`,
            inputHash,
            task,
            plain: { answer: ans.answer, files: readAnswerFiles(log, ans.files) },
            valid: ans.valid,
            said: ans.line,
          });
        }
      }
      if (home !== undefined) {
        rmSync(join(home, PLAIN_ANSWERS), { recursive: true, force: true });
        for (const task of tasks) {
          const inputHash = hashJsonValue(task.publicInput);
          const current = kept.find((one) => one.inputHash === inputHash);
          if (current !== undefined) writeSlot(join(home, PLAIN_ANSWERS, task.taskId), current.plain);
        }
      }
      if (lines.size === 0) return [];
      return tasks.map((task) => {
        const fresh = lines.get(task.taskId);
        if (fresh !== undefined) return fresh;
        const prior = heard.get(hashJsonValue(task.publicInput));
        return prior === undefined
          ? `${task.taskId}: not tried`
          : `${task.taskId}: input unchanged since last try (${prior.replace(/^[^:]+:\s*/u, "")})`;
      });
    },
    of({ contract, tasks }: PublicExam) {
      const keys = tasks.map((task) => keyOf(contract, task));
      return tasks.flatMap((task, i) => {
        const same = kept.find(({ key }) => key === keys[i]);
        const refused = kept.filter(({ key, valid }) => !valid && !keys.includes(key));
        const found =
          same ?? refused.find((one) => one.task.taskId === task.taskId && sameFamily(one.task, task));
        if (found === undefined) return [];
        const { said, plain } = found;
        const when =
          same === undefined
            ? "when tried on an earlier version of these files"
            : `when tried, by the keys${hasJudge(contract.objective) ? " and points" : ""} of that version`;
        return [
          { ...plain, taskId: task.taskId, ...(said === undefined ? {} : { said: `${when}, ${said}` }) },
        ];
      });
    },
  };
}

export function taskCheckers(exam: Exam) {
  const { log } = exam;
  const base = openExam(exam);
  const standing = () => hashJsonValue(checkProgramVersion(base.checks));
  const match = (digest = base.checker.checks, now?: string) => {
    if (digest !== base.checker.checks || (now ?? standing()) !== base.checker.checks)
      throw new Error("Unknown or changed task checker");
  };
  const route: Verifier = (task, ...args) => {
    if (task.checker !== undefined) match(task.checker);
    return base.verify(task, ...args);
  };
  const pack = (task: Task) => {
    match(task.checker);
    return packageOf(base.checks, task, base.brief);
  };
  const { brief, contract, checker, tasks } = base;
  const verify = Object.assign(route, base.verify);
  function packages() {
    const now = standing();
    match(undefined, now);
    return new Map(
      [...tasks, ...writtenTasks(read(log, TRACE_KINDS))].map((task) => {
        match(task.checker, now);
        const entry = packageOf(base.checks, task, base.brief);
        return [taskVersion(entry, base.program), entry];
      }),
    );
  }
  return { brief, contract, checker, tasks, verify, pack, packages };
}
