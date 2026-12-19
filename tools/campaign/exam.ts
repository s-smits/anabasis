import { Check } from "typebox/value";
import type { AuditorConfig } from "#src/audit/auditor.ts";
import { draftContentDigest, formatDraftFinding, reviewDraft } from "#src/audit/draft-audit.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { proposalsOf, writtenTasks } from "#src/kernel/history.ts";
import { requireBetweenDraws } from "#src/kernel/reports.ts";
import { sha256 } from "#src/meta/digest.ts";
import { refuseNamingHome } from "#src/builder/store.ts";
import {
  CHECKER_EXTENSION,
  type CheckerExtension,
  checkerFields,
  checkRuleIds,
  type Draft,
  draftFaults,
  draftOf,
  isPythonEvaluator,
  type RubricLane,
} from "#src/examiner/draft.ts";
import {
  authoredFaults,
  checkerDigest,
  type Control,
  frozenChecker,
  liveChecker,
  readChecker,
  type ToolAvailability,
} from "#src/kernel/acceptance.ts";
import { type ControlFile, textFiles } from "#src/kernel/answer-files.ts";
import { type Contract, contractHash, objectiveLine, publicObjective } from "#src/kernel/contract.ts";
import { append, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { type TaskPackage, taskVersion } from "#src/kernel/task.ts";
import {
  applicableTruthChecks,
  type Brief,
  CHECK_PROGRAM_CONTRACT,
  checkProgramVersion,
  decided,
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
import { isString, type JsonObject, type JsonValue } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { isSafePathSegment } from "#src/meta/path-segment.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { hashJsonValue, requireJsonValue } from "#src/meta/stable-json.ts";
import { toolTreeSearchDirs } from "#src/sandbox/isolation.ts";
import { type PublicResource, publicResource } from "#src/tools/answer.ts";

interface Staged {
  readonly bundle: string;
  readonly checks: string;
}

interface PackBrief extends Brief {
  readonly domain: string;
  readonly scope?: string;
  readonly conventions?: string;
  readonly ruleDecisions: readonly (JsonObject & { id: string; statement: string; visibility: string })[];
  readonly truthChecks: (Brief["truthChecks"][number] & { readonly assertion: string })[];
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

export function packageOf(checks: string, task: Task, brief = readBrief(checks)): TaskPackage {
  const cited = applicableTruthChecks(brief, task).flatMap((check) => check.citedDecisionIds);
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
        : [{ ...publicObjective(brief.objective), statement: objectiveLine(brief.objective) }],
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

export function stagedExamOf(log: string, events = read(log, TRACE_KINDS)) {
  const draft = draftOf(events);
  if (draft === null) return null;
  const staged = examStaged(dirname(log), draft);
  if (!existsSync(staged.checks)) {
    throw new Error(`the campaign's drafted exam is not staged at ${staged.checks}`);
  }
  return { ...staged, draft };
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

interface Exam extends Staged {
  readonly log: string;
  readonly draft: Draft;
  readonly events: readonly LogEvent[];
  readonly packRoots?: readonly string[];
  readonly otherTrees?: readonly string[];
}

function openExam(
  staged: Staged,
  draft: Draft,
  environment: Pick<Exam, "bundle" | "otherTrees" | "packRoots"> = staged,
) {
  const { bundle, checks } = staged;
  const { otherTrees, packRoots } = environment;
  const tools = join(environment.bundle, TOOL_TREE_DIR);
  const verify = openVerifier({ checks, tools, otherTrees, packRoots });
  const pack = readPack(bundle, checks);
  const contract = contractOf(pack.brief, draft.answerFormat);
  const program = checkProgramVersion(checks);
  if (verify.identity?.checks !== hashJsonValue(program))
    throw new Error("check program changed while opening verifier");
  const checker = { contract: contractHash(contract), ...verify.identity };
  return { ...pack, bundle, checks, tools, verify, checker, contract, program };
}

type OpenExam = ReturnType<typeof openExam>;

async function controlsOf(seen: OpenExam, width: number, extension = false) {
  const { bundle, checks, tools, verify, checker, contract, tasks, brief } = seen;
  const controls = packControls(bundle);
  const reading = await readChecker({
    verify: extension ? (task, answer, _signal, files) => decided(verify, task, answer, files) : verify,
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

export async function draftReading(dir: string, draft: Draft, width: number, sourceHome?: string) {
  try {
    const exam = openExam(stageExam(dir, draft, sourceHome), draft);
    const result = await controlsOf(exam, width);
    return { faults: result.reading.faults, read: { ...result, bundle: exam.bundle, checker: exam.checker } };
  } catch (error) {
    return { faults: [`the check program could not be put to its controls: ${errorMessage(error)}`] };
  }
}

function authority(events: readonly LogEvent[]) {
  requireBetweenDraws(events);
  const opening = openingOf(events);
  const frozen = frozenChecker(events);
  if (!opening || opening.attended || !frozen)
    throw new Error("Checker extensions require an authorised unattended frozen exam.");
  const { admitted, faults, despite } = events.findLast((e) => e.kind === "contract.frozen")?.data ?? {};
  if (faults !== undefined || despite !== undefined || !Array.isArray(admitted))
    throw new Error("Missing clean checker approval");
  return { opening, frozen, admitted: new Set(admitted.filter(isString)) };
}

function extensionOf(exam: Exam, source: CheckerExtension, lane?: RubricLane) {
  const { baseline: _baseline, ...shared } = exam.draft;
  const draft = { ...shared, ...checkerFields(source) };
  if (lane) {
    const faults = draftFaults(draft, lane, 2);
    if (faults.length > 0) throw new Error(faults.join("\n"));
  }
  const seen = openExam(stageExam(dirname(exam.log), draft), draft, exam);
  if (seen.program[isPythonEvaluator(draft) ? EVALUATOR_PY_FILE : EVALUATOR_FILE] !== sha256(draft.evaluator))
    throw new Error("Unapproved or changed checker");
  return seen;
}

function requireApproval(base: OpenExam, seen: OpenExam, session: string, prior: readonly LogEvent[]) {
  const { admitted, frozen } = authority(prior);
  const audit = prior.findLast((e) => e.kind === "referee.draft" && e.data.session === session)?.data;
  const instrument = checkerDigest(seen.checker);
  if (
    frozen.contract !== seen.checker.contract ||
    frozen.tools !== seen.checker.tools ||
    frozen.checks !== base.checker.checks ||
    audit?.verdict !== "sound" ||
    isString(audit.error) ||
    !Array.isArray(audit.probeRows) ||
    audit.probeRows.length === 0 ||
    base.brief.truthChecks.some((c) => !admitted.has(c.id)) ||
    audit.instrumentDigest !== instrument ||
    audit.draftDigest !== draftContentDigest(instrument, seen.tasks, packControls(seen.bundle))
  )
    throw new Error("Unapproved or changed checker");
}

export function taskCheckers(exam: Exam) {
  const { log, events } = exam;
  const base = openExam(exam, exam.draft, exam);
  const known = new Map<string | undefined, OpenExam>([[undefined, base]]);
  function resolve(digest: string | undefined) {
    const selected = known.get(digest);
    if (!selected || hashJsonValue(checkProgramVersion(selected.checks)) !== selected.checker.checks)
      throw new Error("Unknown or changed task checker");
    return selected;
  }
  for (const [index, event] of events.entries()) {
    const { kind, data } = event;
    if (kind === "checker.admitted") {
      const { source, digest, session } = data;
      if (!Check(CHECKER_EXTENSION, source) || session !== `checker-${hashJsonValue(source)}`)
        throw new Error("Invalid checker admission");
      const seen = extensionOf(exam, source);
      if (digest !== seen.checker.checks || known.has(digest)) throw new Error("Invalid or changed checker");
      requireApproval(base, seen, session, events.slice(0, index));
      known.set(digest, seen);
    }
    if (kind === "task.proposed" && (known.size > 1 || data.checker !== undefined)) {
      const row = proposalsOf([event])[0];
      const task = row?.task;
      const seen = known.get(task?.checker);
      if (!seen) throw new Error("Unknown task checker");
      if (!task || row.version !== taskVersion(packageOf(seen.checks, task, seen.brief), seen.program))
        throw new Error("Task version does not match its checker");
    }
  }
  const route: Verifier = (task, ...args) =>
    (task.checker === undefined ? base : resolve(task.checker)).verify(task, ...args);
  const pack = (task: Task) => {
    const seen = resolve(task.checker);
    return packageOf(seen.checks, task, seen.brief);
  };
  async function admit(
    reader: AuditorConfig,
    repoRoot: string,
    source: string | CheckerExtension,
    signal: AbortSignal,
  ) {
    const { opening, admitted } = authority(read(log, TRACE_KINDS));
    if (isString(source)) return resolve(source).checker.checks;
    const seen = extensionOf(exam, source, opening.judged ? "judged" : "code-only");
    const digest = seen.checker.checks;
    if (known.has(digest)) return resolve(digest).checker.checks;
    if (digest === base.checker.checks) throw new Error("Use the opening checker without an extension.");
    const { reading, ...target } = await controlsOf(seen, 2, true);
    const errors = [...reading.faults, ...authoredFaults(reading.checks, admitted)];
    if (errors.length > 0) throw new Error(errors.join("\n"));
    const session = `checker-${hashJsonValue(source)}`;
    const review = await reviewDraft(
      { ...reader, kill: signal },
      {
        ...target,
        log,
        session,
        prompt: opening.prompt ?? "",
        notes: reading.notes,
        canJudge: opening.judged,
        sandbox: {
          repoRoot,
          otherTrees: exam.otherTrees ?? [],
          engines: { checks: seen.checks, tools: seen.tools },
        },
      },
    );
    if (review.verdict !== "sound")
      throw new Error([review.summary, ...review.findings.map((x) => formatDraftFinding(x))].join("\n"));
    signal.throwIfAborted();
    requireApproval(base, seen, session, read(log, TRACE_KINDS));
    if (!known.has(digest)) {
      append(log, "checker.admitted", { session, digest, source: requireJsonValue(source) });
      known.set(digest, seen);
    }
    return digest;
  }
  const { brief, contract, checker, tasks } = base;
  const verify = Object.assign(route, base.verify);
  function packages() {
    const snapshot = new Map<string | undefined, OpenExam>();
    return new Map(
      [...tasks, ...writtenTasks(read(log, TRACE_KINDS))].map((task) => {
        const seen = snapshot.get(task.checker) ?? resolve(task.checker);
        snapshot.set(task.checker, seen);
        const entry = packageOf(seen.checks, task, seen.brief);
        return [taskVersion(entry, seen.program), entry];
      }),
    );
  }
  return { brief, contract, checker, tasks, verify, pack, packages, admit };
}
