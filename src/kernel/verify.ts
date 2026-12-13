import { CHECK_BRIEF, EVALUATOR_FILE, EVALUATOR_PY_FILE } from "../meta/bundle-layout.ts";
import { boundText } from "../meta/bounded-text.ts";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "../meta/filesystem.ts";
import { sha256, sha256OfFile, treeContent } from "../meta/digest.ts";
import { jsonPathTokens } from "../meta/json-evidence.ts";
import { capturedJsonParse, capturedJsonStringify, parseJsonAs } from "../meta/json-runtime.ts";
import {
  asRecord,
  isBoolean,
  isNumber,
  isRecord,
  isString,
  type JsonValue,
  recordOf,
  unitScore,
} from "../meta/json-shape.ts";
import { dirname, join, resolve } from "../meta/path.ts";
import { isSafePathSegment } from "../meta/path-segment.ts";
import { capturedExecPath, capturedSpawn } from "../meta/process.ts";
import { errorMessage } from "../meta/runtime-values.ts";
import { compareCodeUnits, hashJsonValue } from "../meta/stable-json.ts";
import { killProcessGroupId, terminateAndReapProcessGroupId } from "../meta/subprocess.ts";
import { containsPath } from "../meta/path-containment.ts";
import { commandIsolationPolicy, isolatedArgv, toolTreeSearchDirs } from "../sandbox/isolation.ts";
import { hostFolder, releaseRoot } from "../sandbox/sandbox-root.ts";
import { solveIsolationPolicy, type SolveIsolationPolicy } from "../sandbox/base.ts";
import { closedHome, hostScratch, toolchainPathDirs } from "../sandbox/policy.ts";
import type { CellInput, CellResult, CheckInput, CheckResult } from "./check-child.ts";
import { codeObjective, type Objective, rubricFaults, type RubricItem } from "./contract.ts";
import { type AnswerFile, fileRowBytes } from "./answer-files.ts";
import { keyIfDefined } from "../meta/optional-key.ts";

interface CheckExecution {
  families: "all" | string[];
  artifactPaths: string[];
  publicInputPaths: string[];
  filePaths?: string[];
  hidden: "none" | "required" | "whole";
  requiredToolIds?: [string, ...string[]];
  evidence: { kind: "authored" } | { kind: "external"; requiredToolIds: [string, ...string[]] };
}

interface BriefTruthCheck {
  id: string;
  citedDecisionIds: string[];
  execution: CheckExecution;
}

export interface Brief {
  correctnessContract: string;
  truthChecks: BriefTruthCheck[];
  objective?: Objective;
  objectiveTools?: readonly string[];
}

interface PublicTask<PublicInput> {
  taskId: string;
  family: string;
  publicInput: PublicInput;
}

export interface EvaluationRequest {
  publicTask: PublicTask<JsonValue>;
  artifact: JsonValue;
  hidden: JsonValue;
  files?: readonly AnswerFile[];
  dir?: string;
}

export const CHECK_PROGRAM_CONTRACT = "check-program/v1";

export type Task = PublicTask<JsonValue> & {
  readonly hidden: JsonValue;
};

export interface VerifierTree {
  readonly checks: string;
  readonly tools: string;
}

export interface Engine {
  readonly name: string;
  readonly path: string;
  readonly sha256: string;
  readonly external: boolean;
}

interface Closed {
  readonly otherTrees?: readonly string[] | undefined;
  readonly packRoots?: readonly string[] | undefined;
  readonly checkMs?: number | undefined;
}

export type VerifyResult =
  | {
      readonly kind: "pass";
      readonly objective?: number;
      readonly scores?: Readonly<Record<string, number>>;
    }
  | {
      readonly kind: "fail";
      readonly blocking: readonly string[];
      readonly details?: Readonly<Record<string, string>>;
    }
  | { readonly kind: "faulty"; readonly check: string; readonly reason: string }
  | { readonly kind: "non-result"; readonly reason: string };

interface VerifierIdentity {
  readonly checks: string;
  readonly tools: string;
}

export type Verifier = ((
  task: Task,
  answer: JsonValue | undefined,
  signal?: AbortSignal,
  files?: readonly AnswerFile[],
) => Promise<VerifyResult>) & { readonly identity?: VerifierIdentity };

interface VerifySandbox {
  readonly tree: VerifierTree;
  readonly program: readonly (readonly [string, Buffer])[];
  readonly toolMap: Readonly<Record<string, string>>;
  readonly toolsDigest: string;
  readonly base: SolveIsolationPolicy | { readonly unsupported: string };
  readonly checkMs: number;
}

export const OBJECTIVE: BriefTruthCheck = {
  id: "objective",
  citedDecisionIds: [],
  execution: {
    families: "all",
    artifactPaths: ["$"],
    filePaths: ["$"],
    publicInputPaths: ["$"],
    hidden: "whole",
    evidence: { kind: "authored" },
  },
};

export const HOST_TOOLS_FILE = "host-tools.json";

interface ResolvedVerifierTool {
  readonly kind: "pack" | "draft" | "host";
  readonly path: string;
  readonly sha256: string;
}

const CHECK_CHILD = join(import.meta.dir, "check-child.ts");
const CHECK_CHILD_SOURCES = [import.meta.dir, resolve(import.meta.dir, "..", "meta")];
const REPO = resolve(import.meta.dir, "..", "..");
const CHECKS_AT_ONCE = 4;
const DETAIL_MAX_BYTES = 500;
export const PER_CHECK_MS = 120_000;

export function objectiveOf(verdict: VerifyResult | null | undefined): number | null {
  return verdict?.kind === "pass" ? (verdict.objective ?? null) : null;
}

export function scoresOf(verdict: VerifyResult | null | undefined): Readonly<Record<string, number>> | null {
  return verdict?.kind === "pass" ? (verdict.scores ?? null) : null;
}

export function validScores(raw: JsonValue | undefined): Readonly<Record<string, number>> | null {
  return recordOf(raw, (val) => (isNumber(val) ? unitScore(val) : null), true);
}

export function formatScores(
  scores: Readonly<Record<string, number>>,
  entry: (id: string, value: number) => string = (id, value) => `${id}=${String(value)}`,
  separator = ", ",
): string {
  return Object.entries(scores)
    .toSorted(([a], [b]) => compareCodeUnits(a, b))
    .map(([id, value]) => entry(id, value))
    .join(separator);
}

export function blockingOf(verdict: VerifyResult | null | undefined): readonly string[] {
  return verdict?.kind === "fail" ? verdict.blocking : [];
}

export function formatFailureDetails(verdict: VerifyResult | null | undefined): string {
  if (verdict?.kind !== "fail" || verdict.details === undefined) return "";
  const lines = Object.entries(verdict.details)
    .toSorted(([a], [b]) => compareCodeUnits(a, b))
    .map(([id, detail]) => `${id}: ${detail}`);
  return lines.length === 0 ? "" : ` (${lines.join("; ")})`;
}

export function faultyOf(
  verdict: VerifyResult | null | undefined,
): { readonly check: string; readonly reason: string } | null {
  return verdict?.kind === "faulty" ? { check: verdict.check, reason: verdict.reason } : null;
}

export function decides(verdict: VerifyResult): verdict is Extract<VerifyResult, { kind: "pass" | "fail" }> {
  return verdict.kind === "pass" || verdict.kind === "fail";
}

export function spelled(verdict: VerifyResult): string {
  if (verdict.kind === "fail") return `fail ${[...verdict.blocking].toSorted().join(",")}`;
  if (verdict.kind === "faulty") return `faulty ${verdict.check}: ${verdict.reason}`;
  if (verdict.kind === "pass") {
    if (verdict.objective === undefined) return "pass";
    if (verdict.scores === undefined) return `pass ${String(verdict.objective)}`;
    return `pass ${String(verdict.objective)} [${formatScores(verdict.scores, undefined, ",")}]`;
  }
  return `non-result ${verdict.reason}`;
}

function hostManifestIn(toolsDir: string): { readonly draft: boolean; readonly tools: ReadonlySet<string> } {
  const manifest = join(toolsDir, HOST_TOOLS_FILE);
  if (!existsSync(manifest)) return { draft: false, tools: new Set() };
  const parsed = asRecord(parseJsonAs<JsonValue>(readFileSync(manifest, "utf8")));
  const listed = Array.isArray(parsed?.tools) ? parsed.tools : [];
  return {
    draft: parsed?.origin === "draft",
    tools: new Set(listed.filter((entry): entry is string => isString(entry) && isSafePathSegment(entry))),
  };
}

function toolLookup(toolsDir: string) {
  return {
    toolPath: toolTreeSearchDirs(toolsDir).join(":"),
    hostPath: toolchainPathDirs().join(":"),
    manifest: hostManifestIn(toolsDir),
  };
}

export function resolveVerifierTool(
  toolsDir: string,
  name: string,
  lookup = toolLookup(toolsDir),
): ResolvedVerifierTool | null {
  if (!isSafePathSegment(name)) return null;
  const packBin = Bun.which(name, { PATH: lookup.toolPath });
  const bin =
    packBin ?? (lookup.manifest.tools.has(name) ? Bun.which(name, { PATH: lookup.hostPath }) : null);
  if (bin === null) return null;
  return {
    kind: packBin === null ? "host" : lookup.manifest.draft ? "draft" : "pack",
    path: bin,
    sha256: sha256OfFile(realpathSync(bin)),
  };
}

export function requiredToolsOf(execution: CheckExecution): readonly string[] {
  return execution.evidence.kind === "external"
    ? execution.evidence.requiredToolIds
    : (execution.requiredToolIds ?? []);
}

const declaredTools = (brief: Brief) => [
  ...new Set([
    ...brief.truthChecks.flatMap(({ execution }) => requiredToolsOf(execution)),
    ...(brief.objectiveTools ?? []),
  ]),
];

export function pinnedEngines({ checks, tools }: VerifierTree): Engine[] {
  const lookup = toolLookup(tools);
  const toolsReal = existsSync(tools) ? realpathSync(tools) : null;
  return declaredTools(readBrief(checks)).flatMap((name) => {
    const resolved = resolveVerifierTool(tools, name, lookup);
    if (resolved === null) return [];
    const external = toolsReal === null || !containsPath(realpathSync(resolved.path), toolsReal);
    return [{ name, path: resolved.path, sha256: resolved.sha256, external }];
  });
}

export function verifierToolsDigest({ checks, tools }: VerifierTree): string {
  const engines = pinnedEngines({ checks, tools });
  const hasTools = tools !== "" && existsSync(tools);
  const tree = hasTools ? treeContent(tools) : [];
  return (hasTools && existsSync(join(tools, HOST_TOOLS_FILE))) || engines.some(({ external }) => external)
    ? hashJsonValue([tree, engines.map(({ name, sha256: digest }) => [name, digest])])
    : hashJsonValue(tree);
}

export function applicableTruthChecks(brief: Brief, task: { family: string }): BriefTruthCheck[] {
  if (brief.correctnessContract !== CHECK_PROGRAM_CONTRACT) {
    throw new Error("unsupported-correctness-contract");
  }
  return brief.truthChecks.filter(
    (check) => check.execution.families === "all" || check.execution.families.includes(task.family),
  );
}

function projectPaths(value: JsonValue, paths: readonly string[][]): JsonValue {
  if (paths.some((path) => path.length === 0)) return value;
  const below = (key: string) => paths.flatMap((path) => (path[0] === key ? [path.slice(1)] : []));
  if (Array.isArray(value)) {
    return value.map((child, index) => {
      const selected = below(`[${index}]`);
      return selected.length === 0 ? null : projectPaths(child, selected);
    });
  }
  if (!isRecord(value)) return null;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, child]) => {
      const selected = below(`.${key}`);
      return selected.length === 0 ? [] : [[key, projectPaths(child, selected)]];
    }),
  );
}

function projectJsonPaths(value: JsonValue, paths: readonly string[]): JsonValue {
  const parsed = paths.map((path) => {
    const segments = jsonPathTokens(path);
    if (segments === null) throw new Error(`invalid declared JSON path: ${path}`);
    return segments;
  });
  return projectPaths(value, parsed);
}

function checkPublicInputs(
  check: BriefTruthCheck,
  request: Pick<EvaluationRequest, "artifact" | "publicTask" | "files">,
): Pick<EvaluationRequest, "artifact" | "publicTask" | "files"> {
  return {
    ...keyIfDefined(
      "files",
      check.execution.filePaths === undefined
        ? undefined
        : (request.files ?? []).filter(
            (file) => check.execution.filePaths?.some((path) => path === "$" || path === file.path) === true,
          ),
    ),
    artifact: projectJsonPaths(request.artifact, check.execution.artifactPaths),
    publicTask: {
      taskId: request.publicTask.taskId,
      family: request.publicTask.family,
      publicInput: projectJsonPaths(request.publicTask.publicInput, check.execution.publicInputPaths),
    },
  };
}

export function checkEvaluationRequest(
  check: BriefTruthCheck,
  request: EvaluationRequest,
): EvaluationRequest {
  if (check.execution.hidden === "whole") {
    return { ...checkPublicInputs(check, request), hidden: request.hidden };
  }
  const hidden =
    check.execution.hidden === "none" || !Array.isArray(request.hidden)
      ? []
      : request.hidden.filter((row: unknown) => isRecord(row) && row.checkId === check.id);
  if (
    check.execution.hidden === "required" &&
    (hidden.length !== 1 || !isRecord(hidden[0]) || !Object.hasOwn(hidden[0], "expectation"))
  ) {
    throw new Error(`check-hidden-operand-missing: ${check.id}`);
  }
  return { ...checkPublicInputs(check, request), hidden };
}

export function checkProgramFiles(checks: string): string[] {
  const walk = (under: string): string[] =>
    readdirSync(join(checks, under), { withFileTypes: true })
      .toSorted((one, other) => compareCodeUnits(one.name, other.name))
      .flatMap((entry) => {
        const path = under === "" ? entry.name : `${under}/${entry.name}`;
        if (entry.isDirectory()) return walk(path);
        if (entry.isFile()) return [path];
        throw new Error(`the check program's ${path} is neither a file nor a directory`);
      });
  return walk("").toSorted(compareCodeUnits);
}

export function checkProgramVersion(checks: string): Record<string, string> {
  return Object.fromEntries(
    checkProgramFiles(checks).map((file) => [file, sha256OfFile(join(checks, file))]),
  );
}

function parseBrief(raw: string): Brief {
  const brief = parseJsonAs<Brief>(raw);
  if (brief.truthChecks.some((check) => check.id === OBJECTIVE.id)) {
    throw new Error(`a check is named ${OBJECTIVE.id}, which names the objective`);
  }
  const [fault] = rubricFaults(
    brief.objective,
    brief.truthChecks.map(({ id }) => id),
  );
  if (fault !== undefined) throw new Error(fault);
  return brief;
}

export function readBrief(checks: string): Brief {
  return parseBrief(readFileSync(join(checks, CHECK_BRIEF), "utf8"));
}

export function engineReadRoots(
  tools: string,
  paths: readonly string[],
  home: string | undefined = closedHome(),
): string[] {
  if (home === undefined) return [];
  const canonicalTools = existsSync(tools) ? realpathSync(tools) : null;
  return [
    ...new Set(
      paths.flatMap((path) => {
        const real = realpathSync(path);
        const insideTools = canonicalTools !== null && containsPath(real, canonicalTools);
        if (!containsPath(real, home) || insideTools) return [];
        return [
          [dirname(dirname(real)), dirname(real)].find((dir) => dir !== home && containsPath(dir, home)) ??
            real,
        ];
      }),
    ),
  ];
}

const stopVerdict = (
  id: string,
  outcome: CheckResult | NonNullable<CellResult["measured"]>,
): VerifyResult | null =>
  "nonResult" in outcome
    ? { kind: "non-result", reason: `${id}: ${outcome.nonResult}` }
    : "faulty" in outcome
      ? { kind: "faulty", check: id, reason: outcome.faulty }
      : null;

export function openVerifier(given: VerifierTree & Closed): Verifier {
  const tree: VerifierTree = { checks: resolve(given.checks), tools: resolve(given.tools) };
  const program = checkProgramFiles(tree.checks).map(
    (file) => [file, readFileSync(join(tree.checks, file))] as const,
  );
  const briefEntry = program.find(([file]) => file === CHECK_BRIEF);
  if (briefEntry === undefined) throw new Error(`check program missing ${CHECK_BRIEF}`);
  const brief = parseBrief(briefEntry[1].toString("utf8"));
  const checksDigest = hashJsonValue(
    Object.fromEntries(program.map(([file, bytes]) => [file, sha256(bytes)])),
  );
  const scored = codeObjective(brief.objective);
  const [firstTool, ...moreTools] = brief.objectiveTools ?? [];
  const objective: BriefTruthCheck | null =
    scored === undefined
      ? null
      : firstTool === undefined
        ? OBJECTIVE
        : { ...OBJECTIVE, execution: { ...OBJECTIVE.execution, requiredToolIds: [firstTool, ...moreTools] } };
  const toolsDigest = verifierToolsDigest(tree);
  const lookup = toolLookup(tree.tools);
  const resolvedTools = declaredTools(brief).flatMap((name) => {
    const resolved = resolveVerifierTool(tree.tools, name, lookup);
    return resolved === null ? [] : [[name, resolved.path, resolved.sha256] as const];
  });
  if (verifierToolsDigest(tree) !== toolsDigest) {
    throw new Error("verifier tools changed while opening verifier");
  }
  const sandbox: VerifySandbox = {
    tree,
    program,
    toolMap: Object.fromEntries(resolvedTools.map(([name, path]) => [name, path])),
    toolsDigest,
    base: solveIsolationPolicy({
      repoRoot: REPO,
      otherTrees: given.otherTrees ?? [],
      packRoots: given.packRoots ?? [],
      readAllowRoots: [
        ...CHECK_CHILD_SOURCES,
        ...engineReadRoots(
          tree.tools,
          resolvedTools.map(([, path]) => path),
        ),
      ],
      network: false,
    }),
    checkMs: given.checkMs ?? PER_CHECK_MS,
  };
  const verifyFn: Verifier = async (task, answer, signal, files) => {
    if (answer === undefined) return { kind: "fail", blocking: [] };
    const request = {
      publicTask: task,
      artifact: answer,
      hidden: task.hidden,
      ...keyIfDefined("files", files),
    };
    const checks = applicableTruthChecks(brief, task);
    if (checks.length === 0) {
      return { kind: "faulty", check: "brief", reason: `no check applies to family ${task.family}` };
    }
    const ran = await runCell(sandbox, {
      checks,
      objective,
      ...keyIfDefined("objectiveScale", scored?.scale),
      ...keyIfDefined("rubricItems", scored?.items),
      request,
      signal,
    });
    if ("nonResult" in ran) return { kind: "non-result", reason: ran.nonResult };
    if ("held" in ran) return { kind: "faulty", check: ran.held, reason: ran.reason };
    const blocking: string[] = [];
    const details: Record<string, string> = {};
    for (const [index, result] of ran.results.entries()) {
      const { id } = checks[index] ?? OBJECTIVE;
      const stopped = stopVerdict(id, result);
      if (stopped !== null) return stopped;
      if ("passed" in result && !result.passed) {
        blocking.push(id);
        if (result.detail !== undefined) details[id] = result.detail;
      }
    }
    if (blocking.length > 0) {
      return {
        kind: "fail",
        blocking,
        ...keyIfDefined("details", Object.keys(details).length > 0 ? details : undefined),
      };
    }
    const { measured } = ran;
    if (measured === null) return { kind: "pass" };
    return (
      stopVerdict(OBJECTIVE.id, measured) ?? {
        kind: "pass",
        ...keyIfDefined("objective", "value" in measured ? measured.value : undefined),
        ...keyIfDefined("scores", "value" in measured ? measured.scores : undefined),
      }
    );
  };
  return Object.assign(verifyFn, { identity: { checks: checksDigest, tools: toolsDigest } });
}

export async function decided(
  verify: Verifier,
  task: Task,
  answer: JsonValue | undefined,
  files?: readonly AnswerFile[],
) {
  const verdict = await verify(task, answer, undefined, files);
  if (verdict.kind === "non-result") {
    throw new Error(`the verifier could not decide ${task.taskId}: ${verdict.reason}`);
  }
  return verdict;
}

interface SharedFiles {
  readonly workspace: ReadonlyMap<string, string>;
  readonly deliverables: ReadonlyMap<string, string>;
}

function linkInto(source: string, target: string): void {
  mkdirSync(dirname(target), { recursive: true });
  try {
    linkSync(source, target);
  } catch {
    copyFileSync(source, target);
  }
}

function stageSharedFiles(evalRoot: string, request: EvaluationRequest): SharedFiles {
  const workspace = new Map<string, string>();
  const deliverables = new Map<string, string>();
  const rawWorkspace = asRecord(request.publicTask.publicInput)?.files;
  if (Array.isArray(rawWorkspace)) {
    const wsRoot = join(evalRoot, "shared", "workspace");
    for (const entry of rawWorkspace) {
      const row = asRecord(entry);
      if (row === null || !isString(row.path)) continue;
      const bytes = fileRowBytes(row);
      const target = resolve(wsRoot, row.path);
      if (bytes === null || !containsPath(target, wsRoot)) continue;
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
      workspace.set(row.path, target);
    }
  }
  if (request.files !== undefined && request.files.length > 0) {
    const delivRoot = join(evalRoot, "shared", "deliverables");
    for (const file of request.files) {
      const target = resolve(delivRoot, file.path);
      if (!containsPath(target, delivRoot)) continue;
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, Buffer.from(file.base64, "base64"));
      deliverables.set(file.path, target);
    }
  }
  return { workspace, deliverables };
}

function stageEvalDir(dir: string, request: EvaluationRequest, shared: SharedFiles): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "input.json"), `${capturedJsonStringify(request.publicTask, null, 2)}\n`);
  writeFileSync(join(dir, "answer.json"), `${capturedJsonStringify(request.artifact ?? null, null, 2)}\n`);
  writeFileSync(join(dir, "hidden.json"), `${capturedJsonStringify(request.hidden ?? null, null, 2)}\n`);
  const projectedFiles = asRecord(request.publicTask.publicInput)?.files;
  if (Array.isArray(projectedFiles) && shared.workspace.size > 0) {
    const wsDir = join(dir, "workspace");
    let created = false;
    for (const entry of projectedFiles) {
      const row = asRecord(entry);
      if (row === null || !isString(row.path) || fileRowBytes(row) === null) continue;
      const source = shared.workspace.get(row.path);
      const target = resolve(wsDir, row.path);
      if (source === undefined || !containsPath(target, wsDir)) continue;
      if (!created) {
        mkdirSync(wsDir, { recursive: true });
        created = true;
      }
      linkInto(source, target);
    }
  }
  if (request.files !== undefined && request.files.length > 0) {
    const delivDir = join(dir, "deliverables");
    mkdirSync(delivDir, { recursive: true });
    for (const file of request.files) {
      const source = shared.deliverables.get(file.path);
      const target = resolve(delivDir, file.path);
      if (source !== undefined && containsPath(target, delivDir)) linkInto(source, target);
    }
  }
  return dir;
}

const inputOf = (
  check: BriefTruthCheck,
  request: EvaluationRequest,
  dir: string,
  shared: SharedFiles,
): CheckInput => {
  const projected = checkEvaluationRequest(check, request);
  return {
    checkId: check.id,
    request: { ...projected, dir: stageEvalDir(dir, projected, shared) },
    tools: requiredToolsOf(check.execution),
  };
};

function heldCheck(runningDir: string): string | null {
  if (!existsSync(runningDir)) return null;
  let held: { readonly seq: number; readonly checkId: string } | null = null;
  for (const name of readdirSync(runningDir)) {
    if (!name.endsWith(".run")) continue;
    try {
      const [rawSeq, checkId = ""] = readFileSync(join(runningDir, name), "utf8").split("\n");
      const seq = Number(rawSeq);
      if (Number.isFinite(seq) && checkId !== "" && (held === null || seq > held.seq)) {
        held = { seq, checkId };
      }
    } catch {
      // Marker removed between readdir and read.
    }
  }
  return held?.checkId ?? null;
}

function toolsIntact(sandbox: VerifySandbox): string | null {
  try {
    return verifierToolsDigest(sandbox.tree) === sandbox.toolsDigest
      ? null
      : "verifier tools changed after opening";
  } catch (error) {
    return `verifier tools unreadable after opening: ${errorMessage(error)}`;
  }
}

async function runCell(
  sandbox: VerifySandbox,
  run: {
    readonly checks: readonly BriefTruthCheck[];
    readonly objective: BriefTruthCheck | null;
    readonly objectiveScale?: "unit";
    readonly rubricItems?: readonly RubricItem[];
    readonly request: EvaluationRequest;
    readonly signal: AbortSignal | undefined;
  },
): Promise<CellResult | { readonly nonResult: string } | { readonly held: string; readonly reason: string }> {
  const { checks, objective, objectiveScale, rubricItems, request, signal } = run;
  const { base } = sandbox;
  if (signal?.aborted === true) return { nonResult: "the verifier was cancelled" };
  if ("unsupported" in base) return { nonResult: `this host cannot sandbox a check: ${base.unsupported}` };
  const preDrift = toolsIntact(sandbox);
  if (preDrift !== null) return { nonResult: preDrift };
  const root = hostScratch("cell-");
  const dirs = {
    root,
    home: join(root, "home"),
    temp: join(root, "tmp"),
    staged: join(root, "staged"),
    host: hostFolder(root),
  };
  const itemWaves = Math.ceil((rubricItems?.length ?? 1) / CHECKS_AT_ONCE);
  const cellMs = (Math.ceil(checks.length / CHECKS_AT_ONCE) + itemWaves + 1) * sandbox.checkMs;
  let child: Bun.Subprocess | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let abort: (() => void) | null = null;
  try {
    for (const dir of [dirs.home, dirs.temp, dirs.host]) mkdirSync(dir, { recursive: true });
    const runningDir = join(dirs.temp, ".ana-running");
    mkdirSync(runningDir, { recursive: true });
    const copy = join(dirs.staged, "program");
    for (const [file, bytes] of sandbox.program) {
      mkdirSync(dirname(join(copy, file)), { recursive: true });
      writeFileSync(join(copy, file), bytes);
    }
    const evalRoot = join(dirs.staged, "eval");
    const shared = stageSharedFiles(evalRoot, request);
    const sentinel = `ANA_CELL_${crypto.randomUUID()}_${crypto.randomUUID()}`;
    const programFile = sandbox.program.some(([file]) => file === EVALUATOR_PY_FILE)
      ? EVALUATOR_PY_FILE
      : EVALUATOR_FILE;
    const input: CellInput = {
      program: join(copy, programFile),
      sentinel,
      tools: sandbox.toolMap,
      toolCeilingMs: sandbox.checkMs,
      checkMs: sandbox.checkMs,
      width: CHECKS_AT_ONCE,
      checks: checks.map((check, i) => inputOf(check, request, join(evalRoot, `c-${String(i)}`), shared)),
      objective: objective === null ? null : inputOf(objective, request, join(evalRoot, "objective"), shared),
      ...keyIfDefined("objectiveScale", objectiveScale),
      ...keyIfDefined("rubricItems", rubricItems),
      running: runningDir,
    };
    const policy = commandIsolationPolicy(base, { ...dirs, toolTree: sandbox.tree.tools });
    const process = capturedSpawn({
      cmd: isolatedArgv(policy, join(dirs.host, "check.sb"), [capturedExecPath, CHECK_CHILD]),
      cwd: dirs.home,
      env: policy.environment,
      detached: true,
      stdin: new TextEncoder().encode(capturedJsonStringify(input)),
      stdout: "pipe",
      stderr: "pipe",
    });
    child = process;
    const stopped = Promise.withResolvers<
      { readonly nonResult: string } | { readonly held: string; readonly reason: string }
    >();
    const stop = (reason: string) => {
      killProcessGroupId(process.pid, "SIGKILL");
      stopped.resolve({ nonResult: reason });
    };
    timer = setTimeout(() => {
      const held = heldCheck(input.running);
      if (held === null) return stop(`the cell ran past ${String(cellMs)} ms`);
      killProcessGroupId(process.pid, "SIGKILL");
      stopped.resolve({ held, reason: `the check timed out, holding the cell past ${String(cellMs)} ms` });
    }, cellMs);
    abort = () => stop("the verifier was cancelled");
    signal?.addEventListener("abort", abort, { once: true });
    const finished = Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]).then(([stdout, stderr, exitCode]) => ({ stdout, stderr, exitCode }));
    const outcome = await Promise.race([finished, stopped.promise]);
    if ("nonResult" in outcome || "held" in outcome) return outcome;
    const postDrift = toolsIntact(sandbox);
    if (postDrift !== null) return { nonResult: postDrift };
    const { stdout, stderr, exitCode } = outcome;
    return (
      readCellOutput(stdout, sentinel, checks.length, objectiveScale, rubricItems) ?? {
        nonResult: `the cell exited ${String(exitCode)} without a result: ${stderr.slice(-2000).trim()}`,
      }
    );
  } catch (error) {
    return { nonResult: `the verifier could not run the checks: ${errorMessage(error)}` };
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (abort !== null) signal?.removeEventListener("abort", abort);
    if (child !== null) await terminateAndReapProcessGroupId(child.pid);
    await releaseRoot(root);
  }
}

const undecided = (value: unknown) => {
  const written = asRecord(value);
  if (isString(written?.nonResult)) return { nonResult: written.nonResult };
  if (isString(written?.faulty)) return { faulty: written.faulty };
  return null;
};

function weightedRubric(
  raw: JsonValue | undefined,
  items: readonly RubricItem[],
): { readonly value: number; readonly scores: Readonly<Record<string, number>> } | null {
  const rec = asRecord(raw);
  if (rec === null || Object.keys(rec).length !== items.length) return null;
  const maxWeight = Math.max(...items.map(({ weight }) => weight));
  if (!Number.isFinite(maxWeight) || maxWeight <= 0) return null;
  const scores: Record<string, number> = {};
  let weighted = 0;
  let totalWeight = 0;
  for (const item of items) {
    const val = Object.hasOwn(rec, item.id) ? rec[item.id] : undefined;
    const norm = isNumber(val) ? unitScore(val) : null;
    if (norm === null) return null;
    scores[item.id] = norm;
    const scaled = item.weight / maxWeight;
    weighted += scaled * norm;
    totalWeight += scaled;
  }
  const mean = totalWeight > 0 ? unitScore(weighted / totalWeight) : null;
  return mean === null ? null : { value: mean, scores };
}

function readMeasured(
  raw: JsonValue | undefined,
  objectiveScale?: "unit",
  rubricItems?: readonly RubricItem[],
) {
  const rec = asRecord(raw);
  if (rubricItems !== undefined && rubricItems.length > 0) {
    return weightedRubric(rec?.scores, rubricItems) ?? undecided(raw);
  }
  const value = rec?.value;
  if (!isNumber(value) || !Number.isFinite(value)) return undecided(raw);
  if (objectiveScale === "unit") {
    const norm = unitScore(value);
    return norm === null ? undecided(raw) : { value: norm };
  }
  return { value: value === 0 ? 0 : value };
}

function readCellOutput(
  stdout: string,
  sentinel: string,
  count: number,
  objectiveScale?: "unit",
  rubricItems?: readonly RubricItem[],
): CellResult | null {
  const marker = `\n${sentinel}\n`;
  const at = stdout.lastIndexOf(marker);
  if (at === -1) return null;
  const line = stdout.slice(at + marker.length).split("\n", 1)[0] ?? "";
  let written: ReturnType<typeof asRecord>;
  try {
    written = asRecord(capturedJsonParse(line));
  } catch {
    return null;
  }
  const listed = Array.isArray(written?.results) ? written.results : [];
  const results = listed.flatMap((each): CheckResult[] => {
    const rec = asRecord(each);
    const passed = rec?.passed;
    const rawDetail = isString(rec?.detail) ? rec.detail.trim() : "";
    const detail = rawDetail === "" ? undefined : boundText(rawDetail, DETAIL_MAX_BYTES).shown;
    const item = isBoolean(passed) ? { passed, ...keyIfDefined("detail", detail) } : undecided(each);
    return item === null ? [] : [item];
  });
  const measured = readMeasured(written?.measured, objectiveScale, rubricItems);
  if (listed.length !== count || results.length !== count) return null;
  return written?.measured !== null && measured === null ? null : { results, measured };
}
