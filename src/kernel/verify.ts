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
import { cachedSha256OfFile, sha256, sha256OfFile, treeContent } from "../meta/digest.ts";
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

type SubmittedDir = "submitted" | "deliverables";
const SUBMITTED_DIRS = new Set<string>(["submitted", "deliverables"]);

export interface Brief {
  correctnessContract: string;
  submittedDir?: SubmittedDir;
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

export type Task = PublicTask<JsonValue> & { readonly checker?: string; readonly hidden: JsonValue };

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
  | { readonly kind: "pass"; readonly objective?: number; readonly scores?: Readonly<Record<string, number>> }
  | {
      readonly kind: "fail";
      readonly blocking: readonly string[];
      readonly details?: Readonly<Record<string, string>>;
    }
  | { readonly kind: "faulty"; readonly check: string; readonly reason: string }
  | { readonly kind: "non-result"; readonly reason: string };

export type Verifier = ((
  task: Task,
  answer: JsonValue | undefined,
  signal?: AbortSignal,
  files?: readonly AnswerFile[],
) => Promise<VerifyResult>) & { readonly identity?: VerifierTree };

interface VerifySandbox {
  readonly tree: VerifierTree;
  readonly program: readonly (readonly [string, Buffer])[];
  readonly toolMap: Readonly<Record<string, string>>;
  readonly toolsDigest: string;
  readonly base: SolveIsolationPolicy | { readonly unsupported: string };
  readonly checkMs: number;
  readonly submittedDir: SubmittedDir;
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
export const [HOST_TOOLS_FILE, PER_CHECK_MS] = ["host-tools.json", 120_000] as const;
const [CHECK_CHILD, CHECK_CHILD_PY, REPO, CHECKS_AT_ONCE, DETAIL_MAX_BYTES] = [
  join(import.meta.dir, "check-child.ts"),
  join(import.meta.dir, "check-child.py"),
  resolve(import.meta.dir, "..", ".."),
  4,
  500,
] as const;
const CHECK_CHILD_SOURCES = [import.meta.dir, resolve(import.meta.dir, "..", "meta")];

export const objectiveOf = (verdict: VerifyResult | null | undefined): number | null =>
  verdict?.kind === "pass" ? (verdict.objective ?? null) : null;

export const scoresOf = (
  verdict: VerifyResult | null | undefined,
): Readonly<Record<string, number>> | null => (verdict?.kind === "pass" ? (verdict.scores ?? null) : null);

export const validScores = (raw: JsonValue | undefined): Readonly<Record<string, number>> | null =>
  recordOf(raw, (val) => (isNumber(val) ? unitScore(val) : null), true);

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

export const blockingOf = (verdict: VerifyResult | null | undefined): readonly string[] =>
  verdict?.kind === "fail" ? verdict.blocking : [];

export function formatFailureDetails(verdict: VerifyResult | null | undefined): string {
  if (verdict?.kind !== "fail" || verdict.details === undefined) return "";
  const lines = Object.entries(verdict.details)
    .toSorted(([a], [b]) => compareCodeUnits(a, b))
    .map(([id, detail]) => `${id}: ${detail}`);
  return lines.length === 0 ? "" : ` (${lines.join("; ")})`;
}

export const faultyOf = (
  verdict: VerifyResult | null | undefined,
): { readonly check: string; readonly reason: string } | null =>
  verdict?.kind === "faulty" ? { check: verdict.check, reason: verdict.reason } : null;

export const decides = (verdict: VerifyResult): verdict is Extract<VerifyResult, { kind: "pass" | "fail" }> =>
  verdict.kind === "pass" || verdict.kind === "fail";

export function spelled(verdict: VerifyResult): string {
  if (verdict.kind === "fail") return `fail ${[...verdict.blocking].toSorted().join(",")}`;
  if (verdict.kind === "faulty") return `faulty ${verdict.check}: ${verdict.reason}`;
  if (verdict.kind === "non-result") return `non-result ${verdict.reason}`;
  if (verdict.objective === undefined) return "pass";
  return verdict.scores === undefined
    ? `pass ${String(verdict.objective)}`
    : `pass ${String(verdict.objective)} [${formatScores(verdict.scores, undefined, ",")}]`;
}

function toolLookup(toolsDir: string) {
  const manifest = join(toolsDir, HOST_TOOLS_FILE);
  const parsed = existsSync(manifest)
    ? asRecord(parseJsonAs<JsonValue>(readFileSync(manifest, "utf8")))
    : null;
  const listed = Array.isArray(parsed?.tools) ? parsed.tools : [];
  return {
    toolPath: toolTreeSearchDirs(toolsDir).join(":"),
    hostPath: toolchainPathDirs().join(":"),
    draft: parsed?.origin === "draft",
    tools: new Set(listed.filter((entry): entry is string => isString(entry) && isSafePathSegment(entry))),
  };
}

export function resolveVerifierTool(
  toolsDir: string,
  name: string,
  lookup = toolLookup(toolsDir),
): { readonly kind: "pack" | "draft" | "host"; readonly path: string; readonly sha256: string } | null {
  if (!isSafePathSegment(name)) return null;
  const packBin = Bun.which(name, { PATH: lookup.toolPath });
  const bin = packBin ?? (lookup.tools.has(name) ? Bun.which(name, { PATH: lookup.hostPath }) : null);
  return bin === null
    ? null
    : {
        kind: packBin === null ? "host" : lookup.draft ? "draft" : "pack",
        path: bin,
        sha256: cachedSha256OfFile(realpathSync(bin)),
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

export function pinnedEngines({ checks, tools }: VerifierTree, brief = readBrief(checks)): Engine[] {
  const lookup = toolLookup(tools);
  const toolsReal = existsSync(tools) ? realpathSync(tools) : null;
  return declaredTools(brief).flatMap((name) => {
    const resolved = resolveVerifierTool(tools, name, lookup);
    if (resolved === null) return [];
    const external = toolsReal === null || !containsPath(realpathSync(resolved.path), toolsReal);
    return [{ name, path: resolved.path, sha256: resolved.sha256, external }];
  });
}

function toolsDigestOf(tools: string, engines: readonly Engine[]): string {
  const hasTools = tools !== "" && existsSync(tools);
  const tree = hasTools ? treeContent(tools) : [];
  return (hasTools && existsSync(join(tools, HOST_TOOLS_FILE))) || engines.some(({ external }) => external)
    ? hashJsonValue([tree, engines.map(({ name, sha256: digest }) => [name, digest])])
    : hashJsonValue(tree);
}

export const verifierToolsDigest = (tree: VerifierTree): string =>
  toolsDigestOf(tree.tools, pinnedEngines(tree));

export function applicableTruthChecks(brief: Brief, task: { family: string }): BriefTruthCheck[] {
  if (brief.correctnessContract !== CHECK_PROGRAM_CONTRACT) {
    throw new Error("unsupported-correctness-contract");
  }
  return brief.truthChecks.filter(
    (check) => check.execution.families === "all" || check.execution.families.includes(task.family),
  );
}

function projectJsonPaths(value: JsonValue, rawPaths: readonly string[]): JsonValue {
  const walk = (node: JsonValue, paths: readonly string[][]): JsonValue => {
    if (paths.some((p) => p.length === 0)) return node;
    const below = (key: string) => paths.flatMap((p) => (p[0] === key ? [p.slice(1)] : []));
    if (Array.isArray(node)) {
      return node.map((child, i) => {
        const next = below(`[${i}]`);
        return next.length === 0 ? null : walk(child, next);
      });
    }
    if (!isRecord(node)) return null;
    return Object.fromEntries(
      Object.entries(node).flatMap(([k, child]) => {
        const next = below(`.${k}`);
        return next.length === 0 ? [] : [[k, walk(child, next)]];
      }),
    );
  };
  return walk(
    value,
    rawPaths.map((p) => {
      const segs = jsonPathTokens(p);
      if (segs === null) throw new Error(`invalid declared JSON path: ${p}`);
      return segs;
    }),
  );
}

export function checkEvaluationRequest(
  check: BriefTruthCheck,
  request: EvaluationRequest,
): EvaluationRequest {
  const { execution } = check;
  const hidden =
    execution.hidden === "whole"
      ? request.hidden
      : execution.hidden === "none" || !Array.isArray(request.hidden)
        ? []
        : request.hidden.filter((row: unknown) => isRecord(row) && row.checkId === check.id);
  if (
    execution.hidden === "required" &&
    (!Array.isArray(hidden) ||
      hidden.length !== 1 ||
      !isRecord(hidden[0]) ||
      !Object.hasOwn(hidden[0], "expectation"))
  ) {
    throw new Error(`check-hidden-operand-missing: ${check.id}`);
  }
  return {
    ...keyIfDefined(
      "files",
      execution.filePaths === undefined
        ? undefined
        : (request.files ?? []).filter(
            (file) => execution.filePaths?.some((path) => path === "$" || path === file.path) === true,
          ),
    ),
    artifact: projectJsonPaths(request.artifact, execution.artifactPaths),
    publicTask: {
      taskId: request.publicTask.taskId,
      family: request.publicTask.family,
      publicInput: projectJsonPaths(request.publicTask.publicInput, execution.publicInputPaths),
    },
    hidden,
  };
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
  if (brief.submittedDir !== undefined && !SUBMITTED_DIRS.has(brief.submittedDir)) {
    throw new Error(`unsupported submittedDir: ${capturedJsonStringify(brief.submittedDir)}`);
  }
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
  const program = checkProgramFiles(tree.checks).map((f) => [f, readFileSync(join(tree.checks, f))] as const);
  const briefEntry = program.find(([f]) => f === CHECK_BRIEF);
  if (briefEntry === undefined) throw new Error(`check program missing ${CHECK_BRIEF}`);
  const brief = parseBrief(briefEntry[1].toString("utf8"));
  const checksDigest = hashJsonValue(Object.fromEntries(program.map(([f, bytes]) => [f, sha256(bytes)])));
  const scored = codeObjective(brief.objective);
  const [firstTool, ...moreTools] = brief.objectiveTools ?? [];
  const objective: BriefTruthCheck | null =
    scored === undefined
      ? null
      : firstTool === undefined
        ? OBJECTIVE
        : { ...OBJECTIVE, execution: { ...OBJECTIVE.execution, requiredToolIds: [firstTool, ...moreTools] } };
  const engines = pinnedEngines(tree, brief);
  const toolsDigest = toolsDigestOf(tree.tools, engines);
  if (verifierToolsDigest(tree) !== toolsDigest)
    throw new Error("verifier tools changed while opening verifier");
  const sandbox: VerifySandbox = {
    tree,
    program,
    toolMap: Object.fromEntries(engines.map(({ name, path }) => [name, path])),
    toolsDigest,
    base: solveIsolationPolicy({
      repoRoot: REPO,
      otherTrees: given.otherTrees ?? [],
      packRoots: given.packRoots ?? [],
      readAllowRoots: [
        ...CHECK_CHILD_SOURCES,
        ...engineReadRoots(
          tree.tools,
          engines.map(({ path }) => path),
        ),
      ],
      network: false,
    }),
    checkMs: given.checkMs ?? PER_CHECK_MS,
    submittedDir: brief.submittedDir ?? "deliverables",
  };
  const verifyFn: Verifier = async (task, answer, signal, files) => {
    if (answer === undefined) return { kind: "fail", blocking: [] };
    const checks = applicableTruthChecks(brief, task);
    if (checks.length === 0)
      return { kind: "faulty", check: "brief", reason: `no check applies to family ${task.family}` };
    const ran = await runCell(sandbox, {
      checks,
      objective,
      ...keyIfDefined("objectiveScale", scored?.scale),
      ...keyIfDefined("rubricItems", scored?.items),
      request: { publicTask: task, artifact: answer, hidden: task.hidden, ...keyIfDefined("files", files) },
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
    if (blocking.length > 0)
      return {
        kind: "fail",
        blocking,
        ...keyIfDefined("details", Object.keys(details).length > 0 ? details : undefined),
      };
    if (ran.measured === null) return { kind: "pass" };
    return (
      stopVerdict(OBJECTIVE.id, ran.measured) ?? {
        kind: "pass",
        ...keyIfDefined("objective", "value" in ran.measured ? ran.measured.value : undefined),
        ...keyIfDefined("scores", "value" in ran.measured ? ran.measured.scores : undefined),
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

const isWholePath = (paths: readonly string[]): boolean => paths.length === 1 && paths[0] === "$";

function stageTree(
  root: string,
  entries: readonly (readonly [string, Buffer | string])[],
): Map<string, string> {
  const staged = new Map<string, string>();
  for (const [rel, data] of entries) {
    const target = resolve(root, rel);
    if (!containsPath(target, root)) continue;
    mkdirSync(dirname(target), { recursive: true });
    if (isString(data)) {
      try {
        linkSync(data, target);
      } catch {
        copyFileSync(data, target);
      }
    } else {
      writeFileSync(target, data);
      staged.set(rel, target);
    }
  }
  return staged;
}

function workspaceFileEntries(publicInput: JsonValue): (readonly [string, Buffer])[] {
  const raw = asRecord(publicInput)?.files;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): (readonly [string, Buffer])[] => {
    const row = asRecord(entry);
    const bytes = row !== null && isString(row.path) ? fileRowBytes(row) : null;
    return row !== null && isString(row.path) && bytes !== null ? [[row.path, bytes]] : [];
  });
}

const jsonBuf = (data: JsonValue | PublicTask<JsonValue>): Buffer =>
  Buffer.from(`${capturedJsonStringify(data)}\n`, "utf8");

function stageSharedFiles(evalRoot: string, req: EvaluationRequest, submittedDir: SubmittedDir) {
  const dir = join(evalRoot, "shared");
  const { taskId, family, publicInput } = req.publicTask;
  const json = stageTree(dir, [
    ["input.json", jsonBuf({ taskId, family, publicInput })],
    ["answer.json", jsonBuf(req.artifact ?? null)],
    ["hidden.json", jsonBuf(req.hidden ?? null)],
  ]);
  return {
    dir,
    json,
    workspace: stageTree(join(dir, "workspace"), workspaceFileEntries(publicInput)),
    submitted: stageTree(
      join(dir, submittedDir),
      (req.files ?? []).map((f): readonly [string, Buffer] => [f.path, Buffer.from(f.base64, "base64")]),
    ),
    submittedDir,
  };
}

function inputOf(
  check: BriefTruthCheck,
  request: EvaluationRequest,
  dir: string,
  shared: ReturnType<typeof stageSharedFiles>,
): CheckInput {
  const { execution } = check;
  const flags = [
    isWholePath(execution.publicInputPaths),
    isWholePath(execution.artifactPaths),
    execution.hidden === "whole",
  ] as const;
  const projected = flags.every(Boolean) ? null : checkEvaluationRequest(check, request);
  const link = (sub: string, rels: readonly string[], sources: ReadonlyMap<string, string>) =>
    rels.flatMap((r): (readonly [string, string])[] => {
      const s = sources.get(r);
      return s === undefined ? [] : [[`${sub}/${r}`, s]];
    });
  const vals = [
    projected?.publicTask ?? null,
    projected?.artifact ?? null,
    projected?.hidden ?? null,
  ] as const;
  const ws = flags[0]
    ? [...shared.workspace.keys()]
    : workspaceFileEntries(vals[0]?.publicInput ?? null).map(([r]) => r);
  const files =
    execution.filePaths?.flatMap(() => []) === undefined
      ? null
      : (request.files ?? []).flatMap((f, i) =>
          execution.filePaths?.some((p) => p === "$" || p === f.path) === true ? [[i, f.path] as const] : [],
        );
  stageTree(dir, [
    ...(["input.json", "answer.json", "hidden.json"] as const).map(
      (n, i): readonly [string, Buffer | string] => [
        n,
        (flags[i] === true ? shared.json.get(n) : undefined) ?? jsonBuf(vals[i] ?? null),
      ],
    ),
    ...link("workspace", ws, shared.workspace),
    ...(files === null
      ? []
      : link(
          shared.submittedDir,
          files.map(([, p]) => p),
          shared.submitted,
        )),
  ]);
  return {
    checkId: check.id,
    dir,
    tools: requiredToolsOf(execution),
    ...keyIfDefined(
      "fileIndices",
      files?.map(([i]) => i),
    ),
    shared: flags,
  };
}

function heldCheck(runningDir: string): string | null {
  if (!existsSync(runningDir)) return null;
  let held: { readonly seq: number; readonly checkId: string } | null = null;
  for (const name of readdirSync(runningDir)) {
    if (!name.endsWith(".run")) continue;
    try {
      const [rawSeq, checkId = ""] = readFileSync(join(runningDir, name), "utf8").split("\n");
      const seq = Number(rawSeq);
      if (Number.isFinite(seq) && checkId !== "" && (held === null || seq < held.seq)) {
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
  const cellMs =
    (Math.ceil(checks.length / CHECKS_AT_ONCE) + Math.ceil((rubricItems?.length ?? 1) / CHECKS_AT_ONCE) + 1) *
    sandbox.checkMs;
  let child: Bun.Subprocess | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let abort: (() => void) | null = null;
  try {
    const [runningDir, copy, evalRoot] = [
      join(dirs.temp, ".ana-running"),
      join(dirs.staged, "program"),
      join(dirs.staged, "eval"),
    ];
    for (const dir of [dirs.home, runningDir, dirs.host]) mkdirSync(dir, { recursive: true });
    stageTree(copy, sandbox.program);
    const shared = stageSharedFiles(evalRoot, request, sandbox.submittedDir);
    const sentinel = `ANA_CELL_${crypto.randomUUID()}_${crypto.randomUUID()}`;
    const isPython = sandbox.program.some(([f]) => f === EVALUATOR_PY_FILE);
    const input: CellInput = {
      program: join(copy, isPython ? EVALUATOR_PY_FILE : EVALUATOR_FILE),
      sentinel,
      tools: sandbox.toolMap,
      toolCeilingMs: sandbox.checkMs,
      checkMs: sandbox.checkMs,
      width: CHECKS_AT_ONCE,
      sharedDir: shared.dir,
      ...keyIfDefined("files", request.files),
      checks: checks.map((check, i) => inputOf(check, request, join(evalRoot, `c-${String(i)}`), shared)),
      objective: objective === null ? null : inputOf(objective, request, join(evalRoot, "objective"), shared),
      ...keyIfDefined("objectiveScale", objectiveScale),
      ...keyIfDefined("rubricItems", rubricItems),
      running: runningDir,
    };
    const policy = commandIsolationPolicy(base, { ...dirs, toolTree: sandbox.tree.tools });
    const runner = isPython
      ? [Bun.which("python3", { PATH: policy.environment.PATH }) ?? "python3", "-B", CHECK_CHILD_PY]
      : [capturedExecPath, CHECK_CHILD];
    const process = capturedSpawn({
      cmd: isolatedArgv(policy, join(dirs.host, "check.sb"), runner),
      cwd: dirs.home,
      env: policy.environment,
      detached: true,
      stdin: new TextEncoder().encode(capturedJsonStringify(input)),
      stdout: "pipe",
      stderr: "pipe",
    });
    child = process;
    type CellStop = { readonly nonResult: string } | { readonly held: string; readonly reason: string };
    const stopped = Promise.withResolvers<CellStop>();
    const halt = (outcome: CellStop) => {
      killProcessGroupId(process.pid, "SIGKILL");
      stopped.resolve(outcome);
    };
    timer = setTimeout(() => {
      const held = heldCheck(input.running);
      halt(
        held === null
          ? { nonResult: `the cell ran past ${String(cellMs)} ms` }
          : { held, reason: `the check timed out, holding the cell past ${String(cellMs)} ms` },
      );
    }, cellMs);
    abort = () => halt({ nonResult: "the verifier was cancelled" });
    signal?.addEventListener("abort", abort, { once: true });
    const outcome = await Promise.race([
      Promise.all([
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
        process.exited,
      ]).then(([stdout, stderr, exitCode]) => ({ stdout, stderr, exitCode })),
      stopped.promise,
    ]);
    if ("nonResult" in outcome || "held" in outcome) return outcome;
    const postDrift = toolsIntact(sandbox);
    if (postDrift !== null) return { nonResult: postDrift };
    const { stdout, stderr, exitCode } = outcome;
    const parsed = readCellOutput(stdout, sentinel, checks.length, objectiveScale, rubricItems);
    if (parsed !== null) return parsed;
    const held = isPython ? heldCheck(input.running) : null;
    const tail = `exited ${String(exitCode)} without a result: ${stderr.slice(held !== null && exitCode !== 0 ? -500 : -2000).trim()}`;
    return held !== null && exitCode !== 0
      ? { held, reason: `the check ${tail}` }
      : { nonResult: `the cell ${tail}` };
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

function readMeasured(
  raw: JsonValue | undefined,
  objectiveScale?: "unit",
  rubricItems?: readonly RubricItem[],
) {
  const rec = asRecord(raw);
  if (rubricItems !== undefined && rubricItems.length > 0) {
    const scoreRec = asRecord(rec?.scores);
    if (
      scoreRec === null ||
      Object.keys(scoreRec).length !== rubricItems.length ||
      !rubricItems.every((i) => i.kind !== "judge")
    ) {
      return undecided(raw);
    }
    const maxW = Math.max(...rubricItems.map(({ weight }) => weight));
    if (!Number.isFinite(maxW) || maxW <= 0) return undecided(raw);
    const scores: Record<string, number> = {};
    let [weighted, totalW] = [0, 0];
    for (const item of rubricItems) {
      const val = Object.hasOwn(scoreRec, item.id) ? scoreRec[item.id] : undefined;
      const norm = isNumber(val) ? unitScore(val) : null;
      if (norm === null) return undecided(raw);
      scores[item.id] = norm;
      const w = item.weight / maxW;
      weighted += w * norm;
      totalW += w;
    }
    const mean = totalW > 0 ? unitScore(weighted / totalW) : null;
    return mean === null ? undecided(raw) : { value: mean, scores };
  }
  const value = rec?.value;
  if (!isNumber(value) || !Number.isFinite(value)) return undecided(raw);
  if (objectiveScale !== "unit") return { value: value === 0 ? 0 : value };
  const norm = unitScore(value);
  return norm === null ? undecided(raw) : { value: norm };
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
  let written: ReturnType<typeof asRecord>;
  try {
    written = asRecord(capturedJsonParse(stdout.slice(at + marker.length).split("\n", 1)[0] ?? ""));
  } catch {
    return null;
  }
  const listed = Array.isArray(written?.results) ? written.results : [];
  const results = listed.flatMap((each): CheckResult[] => {
    const rec = asRecord(each);
    const rawDetail = isString(rec?.detail) ? rec.detail.trim() : "";
    const detail = rawDetail === "" ? undefined : boundText(rawDetail, DETAIL_MAX_BYTES).shown;
    const item = isBoolean(rec?.passed)
      ? { passed: rec.passed, ...keyIfDefined("detail", detail) }
      : undecided(each);
    return item === null ? [] : [item];
  });
  const measured = readMeasured(written?.measured, objectiveScale, rubricItems);
  return listed.length !== count ||
    results.length !== count ||
    (written?.measured !== null && measured === null)
    ? null
    : { results, measured };
}
