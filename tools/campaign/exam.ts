import type { AuditorConfig } from "#src/audit/auditor.ts";
import { formatDraftFinding, persistedDraftDefects, reviewDraft } from "#src/audit/draft-audit.ts";
import { type SlotContent, writeSlot } from "#src/audit/probe.ts";
import { affords, examStaged, openingOf, stagedExamOf } from "#src/campaign/opening.ts";
import { proposalsOf, writtenTasks } from "#src/kernel/solves.ts";
import { canonicalFamily, requireBetweenDraws } from "#src/kernel/reports.ts";
import { hashJsonValue, requireJsonValue, sha256 } from "#src/meta/digest.ts";
import { refuseNamingHome } from "#src/builder/store.ts";
import {
  admittedExtensions,
  auditRecordFault,
  type CheckerExtension,
  checkerFields,
  type Draft,
  draftContentDigest,
  draftFaults,
  isPythonEvaluator,
  type RubricLane,
  trialText,
} from "#src/examiner/draft.ts";
import { measured, referenceTrial } from "#src/examiner/record.ts";
import {
  authoredFaults,
  checkerDigest,
  type Control,
  frozenChecker,
  liveChecker,
  readChecker,
  type ToolAvailability,
} from "#src/kernel/acceptance.ts";
import { type ControlFile, readAnswerFiles, textFiles } from "#src/kernel/answer-files.ts";
import { TIE_TOLERANCE } from "#src/kernel/compare.ts";
import {
  codeObjective,
  type Contract,
  contractHash,
  isWorkspaceContract,
  objectiveLine,
  publicContractHash,
  publicObjective,
} from "#src/kernel/contract.ts";
import { append, eventsOf, type LogEvent, read, readCompact, TRACE_KINDS } from "#src/kernel/log.ts";
import { exampleId, type TaskPackage, taskVersion } from "#src/kernel/task.ts";
import {
  applicableTruthChecks,
  type Brief,
  CHECK_PROGRAM_CONTRACT,
  checkProgramVersion,
  decided,
  decides,
  formatFailureDetails,
  HOST_TOOLS_FILE,
  objectiveOf,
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
import { isString, type JsonObject, type JsonValue, keyIfDefined } from "#src/meta/json-shape.ts";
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
    taskId: string,
    answer: JsonValue,
    files: ControlFile[] | undefined,
    refusedBy: string | null,
  ): Control => ({ taskId, answer, refusedBy, ...keyIfDefined("files", files && textFiles(files)) });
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
        citedDecisionIds: [...new Set([rule, ...(rules ?? [])])],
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

type Exam = Staged & {
  readonly log: string;
  readonly draft: Draft;
  readonly events: readonly LogEvent[];
  readonly packRoots?: readonly string[];
  readonly otherTrees?: readonly string[];
};

type ExamEnv = Pick<Exam, "bundle" | "otherTrees" | "packRoots">;

function openExam(staged: Staged, draft: Draft, environment: ExamEnv = staged) {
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
  const { admitted, faults, despite } = eventsOf(events, "contract.frozen").at(-1)?.event.data ?? {};
  if (faults !== undefined || despite !== undefined || !Array.isArray(admitted))
    throw new Error("Missing clean checker approval");
  return { opening, frozen, admitted: new Set(admitted.filter(isString)) };
}

function extensionOf(exam: Exam, source: CheckerExtension, lane: RubricLane | null = null) {
  const { baseline: _baseline, ...shared } = exam.draft;
  const draft = { ...shared, ...checkerFields(source) };
  if (lane !== null) {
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
  const instrument = checkerDigest(seen.checker);
  const draftDigest = draftContentDigest(instrument, seen.tasks, packControls(seen.bundle));
  if (
    frozen.contract !== seen.checker.contract ||
    frozen.tools !== seen.checker.tools ||
    frozen.checks !== base.checker.checks ||
    base.brief.truthChecks.some((c) => !admitted.has(c.id)) ||
    auditRecordFault(prior, { session, instrument, draftDigest }) !== null
  )
    throw new Error("Unapproved or changed checker");
}

interface CheckerAudit {
  readonly reader: AuditorConfig;
  readonly repoRoot: string;
  readonly trial?: (seen: OpenExam, signal: AbortSignal) => Promise<void>;
  readonly home?: string;
}

type PublicExam = Pick<OpenExam, "contract" | "tasks">;

const SHOWN = "plain-answers";
function clearShown(home: string | undefined): void {
  if (home !== undefined) rmSync(join(home, SHOWN), { recursive: true, force: true });
}

interface PlainAnswer {
  readonly key: string;
  readonly task: Task;
  readonly plain: SlotContent;
  valid: boolean;
  measure: number | null;
  said: string | undefined;
}

export function plainAnswers(log: string) {
  const kept: PlainAnswer[] = [];
  const sameFamily = (one: Task, other: Task) =>
    canonicalFamily(one.family) === canonicalFamily(other.family);
  const keyOf = (contract: Contract, { publicInput }: Task) =>
    hashJsonValue({ contract: publicContractHash(contract), publicInput });
  return {
    keep({ contract, tasks }: PublicExam, from: number, home?: string): string[] {
      const { answers, lines } = referenceTrial(read(log, TRACE_KINDS), from);
      for (const task of tasks)
        for (const { answer, files, valid, measure } of answers.filter(
          ({ taskId }) => taskId === task.taskId,
        ))
          kept.unshift({
            key: keyOf(contract, task),
            task,
            plain: { answer, files: readAnswerFiles(log, files) },
            valid,
            measure,
            said: valid ? undefined : lines.get(task.taskId),
          });
      clearShown(home);
      const latest = new Map(kept.map(({ task, plain }) => [task.taskId, plain] as const).toReversed());
      if (home !== undefined)
        for (const [taskId, answered] of latest)
          writeSlot(join(home, SHOWN, taskId), answered, isWorkspaceContract(contract));
      return lines.size === 0 ? [] : tasks.map(({ taskId }) => lines.get(taskId) ?? `${taskId}: not tried`);
    },
    async remark(
      { contract, tasks, verify }: Pick<OpenExam, "contract" | "tasks" | "verify">,
      signal?: AbortSignal,
    ) {
      const moved: string[] = [];
      const shown = (valid: boolean, measure: number | null) =>
        valid ? `valid${measure === null ? "" : ` at ${measured(measure)}`}` : "refused";
      for (const one of kept) {
        const task = tasks.find((each) => keyOf(contract, each) === one.key);
        if (task === undefined) continue;
        const verdict = await verify(task, one.plain.answer, signal, one.plain.files);
        if (!decides(verdict)) continue;
        const [valid, measure] = [verdict.kind === "pass", objectiveOf(verdict)];
        if (valid === one.valid && Math.abs((measure ?? 0) - (one.measure ?? 0)) < TIE_TOLERANCE) continue;
        const line = `${task.taskId}: the same answer was ${shown(one.valid, one.measure)} and is ${shown(valid, measure)} under the changed checker${formatFailureDetails(verdict)}`;
        moved.push(line);
        Object.assign(one, { valid, measure, said: valid ? undefined : line });
      }
      return moved;
    },
    untried({ contract, tasks }: PublicExam) {
      const graded = codeObjective(contract.objective)?.items !== undefined;
      const room = kept.filter(
        ({ valid, measure }) => valid && !(graded && (measure ?? 0) >= 1 - TIE_TOLERANCE),
      );
      return tasks.filter(
        (task) =>
          !kept.some(({ key }) => key === keyOf(contract, task)) &&
          !room.some((one) => sameFamily(one.task, task)),
      );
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
        const when = same === undefined ? "when tried on an earlier version of these files" : "when tried";
        return [
          { ...plain, taskId: task.taskId, ...(said === undefined ? {} : { said: `${when}, ${said}` }) },
        ];
      });
    },
    clear(home?: string) {
      kept.length = 0;
      clearShown(home);
    },
  };
}

async function tryExamples(
  log: string,
  plain: ReturnType<typeof plainAnswers>,
  seen: OpenExam,
  signal: AbortSignal,
  { trial, home }: CheckerAudit,
) {
  const told = await plain.remark(seen, signal);
  const tasks = plain.untried(seen);
  if (trial !== undefined && tasks.length > 0 && affords(log, tasks.length)) {
    const from = read(log, TRACE_KINDS).length;
    const untried = { ...seen, tasks };
    await trial(untried, signal);
    signal.throwIfAborted();
    told.push(...plain.keep(untried, from, home));
  }
  if (told.length > 0)
    throw new Error(
      `${trialText(told)}\nNothing is admitted yet. Revise the checker where this shows a problem, or send the same one again to go on to the review.`,
    );
  return plain.of(seen);
}

function priorReview(log: string, { tasks, contract }: OpenExam, digest: string) {
  const events = readCompact(log, TRACE_KINDS);
  const { exam, summary, latest, earlier, draftDigest } = persistedDraftDefects(events);
  const priorFindings = latest.map((x) => formatDraftFinding(x));
  if (draftDigest === digest)
    throw new Error(["The checker did not change since its last review.", ...priorFindings].join("\n"));
  const root = join(dirname(log), "exams", exam ?? "");
  const checks = join(root, "checks");
  if (!existsSync(checks)) return {};
  const pack = readPack(join(root, "bundle"), checks);
  const families = new Set(pack.tasks.map(({ family }) => canonicalFamily(family)));
  if (!tasks.every(({ family }) => families.has(canonicalFamily(family)))) return {};
  return { previous: { checks, contract, tasks: pack.tasks, summary }, priorFindings, earlier };
}

export function taskCheckers(exam: Exam) {
  const { log, events } = exam;
  const base = openExam(exam, exam.draft, exam);
  const known = new Map<string | undefined, OpenExam>([
    [undefined, base],
    [base.checker.checks, base],
  ]);
  const plain = plainAnswers(log);
  function resolve(digest: string | undefined) {
    const selected = known.get(digest);
    if (!selected || hashJsonValue(checkProgramVersion(selected.checks)) !== selected.checker.checks)
      throw new Error("Unknown or changed task checker");
    return selected;
  }
  const hasExtensions =
    eventsOf(events, "checker.admitted").length > 0 ||
    eventsOf(events, "task.proposed").some(({ event }) => event.data.checker !== undefined);
  if (hasExtensions) {
    const frozenAt = eventsOf(events, "contract.frozen").at(-1)?.index ?? -1;
    const frozen = frozenChecker(events);
    if (frozen === null) throw new Error("Unapproved or changed checker");
    const { fault, admitted } = admittedExtensions(events, frozen, frozenAt);
    if (fault !== null) throw new Error(fault);
    for (const { index, session, digest, source } of admitted.values()) {
      const seen = extensionOf(exam, source);
      if (digest !== seen.checker.checks) throw new Error("Invalid or changed checker");
      requireApproval(base, seen, session, events.slice(0, index));
      known.set(digest, seen);
    }
    for (const { event } of eventsOf(events, "task.proposed")) {
      const row = proposalsOf([event])[0];
      const task =
        event.data.task === undefined && event.data.checker === undefined
          ? base.tasks.find((t) => t.taskId === row?.taskId && t.family === row.family)
          : row?.task;
      const seen = known.get(task?.checker);
      if (!seen) throw new Error("Unknown task checker");
      if (!task || row?.version !== taskVersion(packageOf(seen.checks, task, seen.brief), seen.program))
        throw new Error("Task version does not match its checker");
    }
  }
  const route: Verifier = (task, ...args) =>
    (task.checker === undefined ? base : resolve(task.checker)).verify(task, ...args);
  const pack = (task: Task) => {
    const seen = resolve(task.checker);
    return packageOf(seen.checks, task, seen.brief);
  };
  async function admit(source: string | CheckerExtension, signal: AbortSignal, audit: CheckerAudit) {
    const { opening, admitted } = authority(readCompact(log, TRACE_KINDS));
    if (isString(source)) return resolve(source).checker.checks;
    const seen = extensionOf(exam, source, opening.judged ? "judged" : "code-only");
    const digest = seen.checker.checks;
    if (digest === base.checker.checks) throw new Error("Use the opening checker without an extension.");
    if (known.has(digest)) return resolve(digest).checker.checks;
    const { reading, ...target } = await controlsOf(seen, 2, true);
    const errors = [...reading.faults, ...authoredFaults(reading.checks, admitted)];
    if (errors.length > 0) throw new Error(errors.join("\n"));
    const session = `checker-${hashJsonValue(source)}`;
    const instrument = checkerDigest(seen.checker);
    const draftDigest = draftContentDigest(instrument, target.tasks, target.controls);
    if (auditRecordFault(readCompact(log, TRACE_KINDS), { session, instrument, draftDigest }) !== null) {
      const tried = await tryExamples(log, plain, seen, signal, audit);
      const review = await reviewDraft(
        { ...audit.reader, kill: signal },
        {
          ...target,
          tried,
          ...priorReview(log, seen, draftDigest),
          log,
          session,
          prompt: opening.prompt ?? "",
          notes: [
            "Checker extension. Assess only the new work against the frozen contract. Put limits of the contract itself in `summary`.",
            ...reading.notes,
          ],
          canJudge: opening.judged,
          sandbox: {
            repoRoot: audit.repoRoot,
            otherTrees: exam.otherTrees ?? [],
            engines: { checks: seen.checks, tools: seen.tools },
          },
        },
      );
      if (review.verdict !== "sound")
        throw new Error([review.summary, ...review.findings.map((x) => formatDraftFinding(x))].join("\n"));
    }
    signal.throwIfAborted();
    const latest = readCompact(log, TRACE_KINDS);
    requireApproval(base, seen, session, latest);
    const recorded = eventsOf(latest, "checker.admitted").some(({ event }) => event.data.digest === digest);
    if (!recorded) append(log, "checker.admitted", { session, digest, source: requireJsonValue(source) });
    plain.clear(audit.home);
    known.set(digest, seen);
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
