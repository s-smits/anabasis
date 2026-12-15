import { refuseNamingHome } from "#src/builder/store.ts";
import { checkRuleIds, type Draft, draftOf, isPythonEvaluator } from "#src/examiner/draft.ts";
import { type Control, readChecker, type ToolAvailability } from "#src/kernel/acceptance.ts";
import { type ControlFile, textFiles } from "#src/kernel/answer-files.ts";
import {
  codeObjective,
  type Contract,
  contractHash,
  type Objective,
  objectiveLine,
} from "#src/kernel/contract.ts";
import { read, TRACE_KINDS } from "#src/kernel/log.ts";
import type { TaskPackage } from "#src/kernel/task.ts";
import {
  applicableTruthChecks,
  CHECK_PROGRAM_CONTRACT,
  checkProgramVersion,
  HOST_TOOLS_FILE,
  objectiveOf,
  openVerifier,
  readBrief,
  resolveVerifierTool,
  type Task,
  verifierToolsDigest,
} from "#src/kernel/verify.ts";
import {
  BRIEF_FILE,
  CHECK_BRIEF,
  CONTROLS_FILE,
  EVALUATOR_FILE,
  EVALUATOR_PY_FILE,
  TASKS_FILE,
  TOOL_TREE_DIR,
} from "#src/meta/bundle-layout.ts";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import type { JsonObject, JsonValue } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { isSafePathSegment } from "#src/meta/path-segment.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { toolTreeSearchDirs } from "#src/sandbox/isolation.ts";
import { type PublicResource, publicResource } from "#src/tools/answer.ts";

interface Staged {
  readonly bundle: string;
  readonly checks: string;
}

interface PackBrief {
  readonly domain: string;
  readonly scope?: string;
  readonly conventions?: string;
  readonly ruleDecisions: readonly (JsonObject & { id: string; statement: string; visibility: string })[];
  readonly truthChecks: readonly { assertion: string; execution: { publicInputPaths: string[] } }[];
  readonly objective?: Objective;
}

interface PackControls {
  readonly accept: readonly { taskId: string; artifact: JsonValue; files?: ControlFile[] }[];
  readonly baseline?: readonly { taskId: string; artifact: JsonValue; files?: ControlFile[] }[];
  readonly reject: readonly {
    taskId: string;
    artifact: JsonValue;
    files?: ControlFile[];
    expectedCheckId: string;
  }[];
}

const NAMED = 16;
const BATTERY_FILES = new Set(["tasks.json", "controls.json"]);

export const exampleId = (index: number): string => `ex-${String(index + 1).padStart(3, "0")}`;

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
    taskId: string,
    answer: JsonValue,
    files: ControlFile[] | undefined,
    refusedBy: string | null,
  ): Control => ({
    taskId,
    answer,
    refusedBy,
    ...keyIfDefined("files", files && textFiles(files)),
  });
  return [
    ...accept.map(({ taskId, artifact, files }) => toControl(taskId, artifact, files, null)),
    ...baseline.map(({ taskId, artifact, files }) => ({
      ...toControl(taskId, artifact, files, null),
      baseline: true as const,
    })),
    ...reject.map(({ taskId, artifact, files, expectedCheckId }) =>
      toControl(taskId, artifact, files, expectedCheckId),
    ),
  ];
}

export const contractOf = (brief: PackBrief, answerFormat: JsonValue | undefined): Contract => ({
  ...keyIfDefined("answerFormat", answerFormat),
  conventions: brief.conventions ?? "",
  rules: brief.ruleDecisions.filter((rule) => rule.visibility === "public"),
  scope: brief.scope ?? brief.domain,
  ...keyIfDefined("objective", brief.objective),
});

export function packageOf(checks: string, task: Task): TaskPackage {
  const cited = applicableTruthChecks(readBrief(checks), task).flatMap((check) => check.citedDecisionIds);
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
      brief.objective === undefined
        ? []
        : [
            {
              ...brief.objective,
              ...keyIfDefined(
                "items",
                brief.objective.items?.map(({ id, weight, kind }) => ({
                  id,
                  weight,
                  ...keyIfDefined("kind", kind),
                })),
              ),
              statement: objectiveLine(brief.objective),
            },
          ],
    ],
    [
      "public-validity-rules",
      brief.truthChecks.map((check) => ({
        assertion: check.assertion,
        publicInputPaths: check.execution.publicInputPaths,
      })),
    ],
    [
      "public-rule-decisions",
      brief.ruleDecisions
        .filter((decision) => decision.visibility === "public")
        .map((row) => pick(row, ["id", "visibility", "statement", "source", "families", "publicInputPaths"])),
    ],
  ];
  return named.flatMap(([name, content]) => (content.length > 0 ? [publicResource(name, content)] : []));
}

const examStaged = (dir: string, draft: Draft): Staged => {
  const root = join(dir, "exams", hashJsonValue(draft).slice(0, NAMED));
  return { bundle: join(root, "bundle"), checks: join(root, "checks") };
};

export function stagedExamOf(log: string): Staged | null {
  const draft = draftOf(read(log, TRACE_KINDS));
  if (draft === null) return null;
  const staged = examStaged(dirname(log), draft);
  if (!existsSync(staged.checks)) {
    throw new Error(`the campaign's drafted exam is not staged at ${staged.checks}`);
  }
  return staged;
}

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
    rmSync(toolchain, { recursive: true, force: true });
    if (homeStat !== undefined) {
      cpSync(homeTools, toolchain, { recursive: true, verbatimSymlinks: true });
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
  const hidden = draft.tasks.some((task) => task.hidden !== null) ? "whole" : "none";
  const brief = {
    correctnessContract: CHECK_PROGRAM_CONTRACT,
    domain: draft.domain,
    scope: draft.scope,
    conventions: draft.conventions,
    ruleDecisions: draft.rules.map((rule) => ({ ...rule, visibility: "public" })),
    truthChecks: draft.checks.map(({ id, rule, rules, assertion, tools }) => {
      const safe = (tools ?? []).filter(isSafePathSegment);
      return {
        id,
        assertion,
        citedDecisionIds: checkRuleIds({ rule, rules }),
        execution: {
          families: "all",
          artifactPaths: ["$"],
          filePaths: ["$"],
          publicInputPaths: ["$"],
          hidden,
          ...keyIfDefined("requiredToolIds", safe.length > 0 ? safe : undefined),
          evidence: { kind: "authored" },
        },
      };
    }),
    ...keyIfDefined("objective", draft.objective),
    ...keyIfDefined("objectiveTools", draft.objective === undefined ? undefined : draft.objectiveTools),
    artifactSchema: [],
    designRuleConstants: [],
  };
  const controls = {
    accept: draft.accept.map(({ task, answer, files }) => ({
      taskId: exampleId(task),
      artifact: answer,
      ...keyIfDefined("files", files),
    })),
    ...keyIfDefined(
      "baseline",
      draft.baseline?.map(({ task, answer, files }) => ({
        taskId: exampleId(task),
        artifact: answer,
        ...keyIfDefined("files", files),
      })),
    ),
    reject: draft.reject.map(({ task, answer, files, check }) => ({
      taskId: exampleId(task),
      artifact: answer,
      ...keyIfDefined("files", files),
      expectedCheckId: check,
    })),
  };
  for (const [file, value] of [
    [CHECK_BRIEF, brief],
    ["tasks.json", draft.tasks.map((task, index) => ({ taskId: exampleId(index), ...task }))],
    ["controls.json", controls],
  ] as const) {
    writeFileSync(join(model, file), `${capturedJsonStringify(value, null, 2)}\n`);
  }
  writeFileSync(join(model, isPythonEvaluator(draft) ? EVALUATOR_PY_FILE : EVALUATOR_FILE), draft.evaluator);
  checkProgram(bundle, checks);
  return { bundle, checks };
}

export function unitBaselineInteriorFaults(
  contract: Contract,
  tasks: readonly Task[],
  runs: Awaited<ReturnType<typeof readChecker>>["runs"],
): string[] {
  const coded = codeObjective(contract.objective);
  if (coded?.scale !== "unit" || coded.direction !== "higher") return [];
  const isInterior = (val: number | null | undefined): boolean =>
    val !== null && val !== undefined && val > 0.05 && val < 0.95;
  const baseByTask = Map.groupBy(
    runs.filter((run) => run.baseline === true && run.verdicts[0].kind === "pass"),
    ({ taskId }) => taskId,
  );
  return tasks.flatMap(({ taskId }) => {
    const candidates = baseByTask.get(taskId) ?? [];
    if (candidates.length === 0) return [];
    const ok = candidates.some(({ verdicts: [first] }) => isInterior(objectiveOf(first)));
    return ok
      ? []
      : [
          `[baseline-interior:${taskId}] Baseline control for ${taskId} scored outside the (0.05, 0.95) interior (${String(objectiveOf(candidates[0]?.verdicts[0]))}); supply a partial-credit baseline scoring between 0.05 and 0.95 and replace tight cutoffs with smooth linear spans.`,
        ];
  });
}

export async function draftReading(dir: string, draft: Draft, width: number, sourceHome?: string) {
  try {
    const { bundle, checks } = stageExam(dir, draft, sourceHome);
    const tools = join(bundle, ".toolchain");
    const verify = openVerifier({ checks, tools });
    const captured = verify.identity;
    if (captured === undefined) throw new Error("verifier missing captured instrument identity");
    const pack = readPack(bundle, checks);
    const contract = contractOf(pack.brief, draft.answerFormat);
    const controls = packControls(bundle);
    const checker = {
      contract: contractHash(contract),
      checks: captured.checks,
      tools: captured.tools,
    };
    const brief = readBrief(checks);
    if (hashJsonValue(checkProgramVersion(checks)) !== checker.checks) {
      throw new Error("check program changed while opening verifier");
    }
    const reading = await readChecker({
      verify,
      brief,
      contract,
      tasks: pack.tasks,
      controls,
      found: toolOnPath(bundle),
      width,
    });
    const afterChecks = hashJsonValue(checkProgramVersion(checks));
    const afterTools = verifierToolsDigest({ checks, tools });
    const drift =
      afterChecks !== checker.checks || afterTools !== checker.tools
        ? ["exam instrument (contract, checks, or verifier tools) changed during checker read"]
        : [];
    const interior = unitBaselineInteriorFaults(contract, pack.tasks, reading.runs);
    const faults: readonly string[] = [...reading.faults, ...interior, ...drift];
    return {
      faults,
      read: {
        bundle,
        checker,
        reading,
        checks,
        checkIds: brief.truthChecks.map(({ id }) => id),
        contract,
        tasks: pack.tasks,
        controls,
        verify,
      },
    };
  } catch (error) {
    return { faults: [`the check program could not be put to its controls: ${errorMessage(error)}`] };
  }
}
