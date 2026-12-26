import { CHECK_BRIEF, EVALUATOR_FILE } from "../meta/bundle-layout.ts";
import { boundText } from "../meta/text.ts";
import {
  containsPath,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "../meta/filesystem.ts";
import { compareCodeUnits, hashJsonValue, sha256, sha256OfFile, treeContent } from "../meta/digest.ts";
import { capturedJsonParse, capturedJsonStringify, parseJsonAs } from "../meta/json-runtime.ts";
import {
  asRecord,
  isBoolean,
  isNumber,
  isString,
  type JsonValue,
  keyIfDefined,
  numberOf,
  recordOf,
  unitScore,
} from "../meta/json-shape.ts";
import { dirname, isSafePathSegment, join, resolve } from "../meta/path.ts";
import { withoutPoints } from "./points.ts";
import { capturedSpawn, errorMessage } from "../meta/process.ts";
import { terminateAndReapProcessGroupId } from "../meta/subprocess.ts";
import {
  commandIsolationPolicy,
  isolatedArgv,
  type SolveIsolationPolicy,
  solveIsolationPolicy,
  toolTreeSearchDirs,
} from "../sandbox/isolation.ts";
import { hostScratch, releaseRoot, solveDirsAt } from "../sandbox/policy.ts";
import { closedHome, toolchainPathDirs } from "../sandbox/toolchain.ts";
import { codeObjective, type Objective, rubricFaults, type RubricItem } from "./contract.ts";
import { type AnswerFile, publicInputFiles } from "./answer-files.ts";

interface BriefTruthCheck {
  id: string;
  citedDecisionIds: string[];
  execution: { requiredToolIds?: readonly string[] };
}
type SubmittedDir = "submitted" | "deliverables";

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
interface EvaluationRequest {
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

interface CheckInput {
  readonly checkId: string;
  readonly tools: readonly string[];
}
interface CellInput {
  readonly program: string;
  readonly sentinel: string;
  readonly tools: Readonly<Record<string, string>>;
  readonly toolCeilingMs: number;
  readonly checkMs: number;
  readonly width: number;
  readonly request: EvaluationRequest;
  readonly checks: readonly CheckInput[];
  readonly objective: CheckInput | null;
  readonly objectiveScale?: "unit";
  readonly rubricItems: readonly RubricItem[];
  readonly running: string;
}
type Undecided = { readonly nonResult: string } | { readonly faulty: string };
type CheckResult = { readonly passed: boolean; readonly detail?: string } | Undecided;
type Measure = { readonly value: number; readonly scores?: Readonly<Record<string, number>> } | Undecided;
interface CellResult {
  readonly results: readonly CheckResult[];
  readonly measured: Measure | null;
}

interface VerifySandbox {
  readonly tree: VerifierTree;
  readonly brief: Brief;
  readonly program: readonly (readonly [string, Buffer])[];
  readonly toolMap: Readonly<Record<string, string>>;
  readonly toolsDigest: string;
  readonly base: SolveIsolationPolicy | { readonly unsupported: string };
  readonly checkMs: number;
  readonly submittedDir: SubmittedDir;
}

export const OBJECTIVE: BriefTruthCheck = { id: "objective", citedDecisionIds: [], execution: {} };
export const [HOST_TOOLS_FILE, PER_CHECK_MS] = ["host-tools.json", 120_000] as const;
const [CHECK_CHILD, REPO, CHECKS_AT_ONCE, DETAIL_MAX_BYTES] = [
  join(import.meta.dir, "check-child.py"),
  resolve(import.meta.dir, "..", ".."),
  4,
  500,
] as const;

export const objectiveOf = (verdict: VerifyResult | null | undefined): number | null =>
  verdict?.kind === "pass" ? (verdict.objective ?? null) : null;
export const scoresOf = (
  verdict: VerifyResult | null | undefined,
): Readonly<Record<string, number>> | null => (verdict?.kind === "pass" ? (verdict.scores ?? null) : null);
export const validScores = (raw: JsonValue | undefined): Readonly<Record<string, number>> | null =>
  recordOf(raw, (val) => (isNumber(val) ? unitScore(val) : null), true);
export const blockingOf = (verdict: VerifyResult | null | undefined): readonly string[] =>
  verdict?.kind === "fail" ? verdict.blocking : [];
export const faultyOf = (
  verdict: VerifyResult | null | undefined,
): { readonly check: string; readonly reason: string } | null =>
  verdict?.kind === "faulty" ? { check: verdict.check, reason: verdict.reason } : null;
export const decides = (verdict: VerifyResult): verdict is Extract<VerifyResult, { kind: "pass" | "fail" }> =>
  verdict.kind === "pass" || verdict.kind === "fail";

export const formatScores = (
  scores: Readonly<Record<string, number>>,
  entry: (id: string, value: number) => string = (id, value) => `${id}=${String(value)}`,
  separator = ", ",
): string =>
  Object.entries(scores)
    .toSorted(([a], [b]) => compareCodeUnits(a, b))
    .map(([id, value]) => entry(id, value))
    .join(separator);

export function formatFailureDetails(verdict: VerifyResult | null | undefined): string {
  if (verdict?.kind !== "fail" || verdict.details === undefined) return "";
  const lines = Object.entries(verdict.details)
    .toSorted(([a], [b]) => compareCodeUnits(a, b))
    .map(([id, detail]) => `${id}: ${detail}`);
  return ` (${lines.join("; ")})`;
}

export function spelled(verdict: VerifyResult): string {
  if (verdict.kind === "fail") return `fail ${[...verdict.blocking].toSorted().join(",")}`;
  if (verdict.kind === "faulty") return `faulty ${verdict.check}: ${verdict.reason}`;
  if (verdict.kind === "non-result") return `non-result ${verdict.reason}`;
  if (verdict.objective === undefined) return "pass";
  const scores = verdict.scores === undefined ? "" : ` [${formatScores(verdict.scores, undefined, ",")}]`;
  return `pass ${String(verdict.objective)}${scores}`;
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
    tools: new Set(listed.filter(isString)),
  };
}

export function resolveVerifierTool(
  toolsDir: string,
  name: string,
  lookup = toolLookup(toolsDir),
): { readonly kind: "pack" | "draft" | "host"; readonly path: string; readonly sha256: string } | null {
  if (!isSafePathSegment(name)) return null;
  const packBin = Bun.which(name, { PATH: lookup.toolPath });
  const path = packBin ?? (lookup.tools.has(name) ? Bun.which(name, { PATH: lookup.hostPath }) : null);
  return path === null
    ? null
    : {
        kind: packBin === null ? "host" : lookup.draft ? "draft" : "pack",
        path,
        sha256: sha256OfFile(realpathSync(path)),
      };
}

export function pinnedEngines({ checks, tools }: VerifierTree, brief = readBrief(checks)): Engine[] {
  const lookup = toolLookup(tools);
  const toolsReal = existsSync(tools) ? realpathSync(tools) : null;
  const names = new Set([
    ...brief.truthChecks.flatMap(({ execution }) => execution.requiredToolIds ?? []),
    ...(brief.objectiveTools ?? []),
  ]);
  return [...names].flatMap((name) => {
    const resolved = resolveVerifierTool(tools, name, lookup);
    if (resolved === null) return [];
    const external = toolsReal === null || !containsPath(realpathSync(resolved.path), toolsReal);
    return [{ name, path: resolved.path, sha256: resolved.sha256, external }];
  });
}

function toolsDigestOf(tools: string, engines: readonly Engine[]): string {
  const tree = existsSync(tools) ? treeContent(tools) : [];
  return existsSync(join(tools, HOST_TOOLS_FILE)) || engines.some(({ external }) => external)
    ? hashJsonValue([tree, engines.map(({ name, sha256: digest }) => [name, digest])])
    : hashJsonValue(tree);
}

export const verifierToolsDigest = (tree: VerifierTree): string =>
  toolsDigestOf(tree.tools, pinnedEngines(tree));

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

export const checkProgramVersion = (checks: string): Record<string, string> =>
  Object.fromEntries(checkProgramFiles(checks).map((file) => [file, sha256OfFile(join(checks, file))]));

function parseBrief(raw: string): Brief {
  const brief = parseJsonAs<Brief>(raw);
  if (brief.correctnessContract !== CHECK_PROGRAM_CONTRACT)
    throw new Error("unsupported-correctness-contract");
  if (
    brief.submittedDir !== undefined &&
    brief.submittedDir !== "submitted" &&
    brief.submittedDir !== "deliverables"
  )
    throw new Error(`unsupported submittedDir: ${capturedJsonStringify(brief.submittedDir)}`);
  if (brief.truthChecks.some((check) => check.id === OBJECTIVE.id))
    throw new Error(`a check is named ${OBJECTIVE.id}, which names the objective`);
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

export function engineReadRoots(tools: string, paths: readonly string[], home: string | undefined): string[] {
  if (home === undefined) return [];
  const canonicalTools = existsSync(tools) ? realpathSync(tools) : null;
  return [
    ...new Set(
      paths.flatMap((path) => {
        const real = realpathSync(path);
        if (!containsPath(real, home) || (canonicalTools !== null && containsPath(real, canonicalTools)))
          return [];
        return [
          [dirname(dirname(real)), dirname(real)].find(
            (dir) => dir !== home && dir !== join(home, ".local") && containsPath(dir, home),
          ) ?? real,
        ];
      }),
    ),
  ];
}

const stopVerdict = (id: string, outcome: CheckResult | Measure): VerifyResult | null =>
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
  if (!program.some(([f]) => f === EVALUATOR_FILE))
    throw new Error(`check program missing ${EVALUATOR_FILE}`);
  const brief = parseBrief(briefEntry[1].toString("utf8"));
  const checksDigest = hashJsonValue(Object.fromEntries(program.map(([f, bytes]) => [f, sha256(bytes)])));
  const scored = codeObjective(brief.objective);
  const objective: BriefTruthCheck | null =
    scored === undefined
      ? null
      : { ...OBJECTIVE, execution: keyIfDefined("requiredToolIds", brief.objectiveTools) };
  const engines = pinnedEngines(tree, brief);
  const toolsDigest = toolsDigestOf(tree.tools, engines);
  const sandbox: VerifySandbox = {
    tree,
    brief,
    program,
    toolMap: Object.fromEntries(engines.map(({ name, path }) => [name, path])),
    toolsDigest,
    base: solveIsolationPolicy({
      repoRoot: REPO,
      ...keyIfDefined("otherTrees", given.otherTrees),
      ...keyIfDefined("packRoots", given.packRoots),
      readAllowRoots: [
        CHECK_CHILD,
        ...engineReadRoots(
          tree.tools,
          engines.map(({ path }) => path),
          closedHome(),
        ),
      ],
      network: false,
    }),
    checkMs: given.checkMs ?? PER_CHECK_MS,
    submittedDir: brief.submittedDir ?? "deliverables",
  };
  const verifyFn: Verifier = async (task, answer, signal, files) => {
    if (answer === undefined) return { kind: "fail", blocking: [] };
    const { truthChecks: checks } = brief;
    if (checks.length === 0) return { kind: "faulty", check: "brief", reason: "the brief names no check" };
    const { taskId, family, publicInput } = task;
    const ran = await runCell(sandbox, {
      checks,
      objective,
      ...keyIfDefined("objectiveScale", scored?.scale),
      rubricItems: scored?.items ?? [],
      request: {
        publicTask: { taskId, family, publicInput },
        artifact: answer,
        hidden: withoutPoints(task.hidden) ?? [],
        files: files ?? [],
      },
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
        ...("value" in measured
          ? { objective: measured.value, ...keyIfDefined("scores", measured.scores) }
          : {}),
      }
    );
  };
  return Object.assign(verifyFn, { identity: { checks: checksDigest, tools: toolsDigest } });
}

const VERDICTS = new Map<string, Promise<VerifyResult>>();

export function remembering(verify: Verifier): Verifier {
  const { identity } = verify;
  if (identity === undefined) return verify;
  return async (task, answer, signal, files) => {
    const asked = hashJsonValue([identity, task, answer ?? null, files ?? null]);
    const verdict = VERDICTS.get(asked) ?? verify(task, answer, signal, files);
    VERDICTS.set(asked, verdict);
    const settled = await verdict.then(
      ({ kind }) => kind === "pass" || kind === "fail",
      () => false,
    );
    if (!settled) VERDICTS.delete(asked);
    return await verdict;
  };
}

export async function decided(
  verify: Verifier,
  task: Task,
  answer: JsonValue | undefined,
  files?: readonly AnswerFile[],
) {
  const verdict = await verify(task, answer, undefined, files);
  if (verdict.kind === "non-result")
    throw new Error(`the verifier could not decide ${task.taskId}: ${verdict.reason}`);
  return verdict;
}

function stageTree(root: string, entries: readonly (readonly [string, Buffer])[]): void {
  for (const [rel, data] of entries) {
    const target = resolve(root, rel);
    if (!containsPath(target, root)) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
}

const inputOf = ({ id, execution }: BriefTruthCheck): CheckInput => ({
  checkId: id,
  tools: execution.requiredToolIds ?? [],
});

function heldCheck(running: string): string | null {
  const read = (existsSync(running) ? readdirSync(running) : []).flatMap((name) => {
    try {
      const [seq, checkId = ""] = readFileSync(join(running, name), "utf8").split("\n");
      return checkId === "" ? [] : [[Number(seq), checkId] as const];
    } catch {
      return [];
    }
  });
  const marks = new Map(read);
  return marks.get(Math.min(...marks.keys())) ?? null;
}

function toolsIntact(sandbox: VerifySandbox): string | null {
  try {
    return toolsDigestOf(sandbox.tree.tools, pinnedEngines(sandbox.tree, sandbox.brief)) ===
      sandbox.toolsDigest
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
    readonly rubricItems: readonly RubricItem[];
    readonly request: EvaluationRequest;
    readonly signal: AbortSignal | undefined;
  },
): Promise<CellResult | { readonly nonResult: string } | { readonly held: string; readonly reason: string }> {
  const { checks, objective, objectiveScale, rubricItems, request, signal } = run;
  const { base } = sandbox;
  if ("unsupported" in base) return { nonResult: `this host cannot sandbox a check: ${base.unsupported}` };
  const cellMs = (Math.ceil([...checks, ...rubricItems].length / CHECKS_AT_ONCE) + 2) * sandbox.checkMs;
  const late = AbortSignal.timeout(cellMs);
  const stop = signal === undefined ? late : AbortSignal.any([signal, late]);
  if (stop.aborted) return { nonResult: "the verifier was cancelled" };
  const dirs = solveDirsAt(hostScratch("cell-"));
  const { root } = dirs;
  let child: Bun.Subprocess | null = null;
  try {
    const [runningDir, copy, dir] = [
      join(dirs.temp, ".ana-running"),
      join(dirs.staged, "program"),
      join(dirs.staged, "task"),
    ];
    for (const each of [dirs.home, runningDir, dirs.host, dir]) mkdirSync(each, { recursive: true });
    stageTree(copy, sandbox.program);
    stageTree(join(dir, "workspace"), publicInputFiles(request.publicTask.publicInput));
    stageTree(
      join(dir, sandbox.submittedDir),
      (request.files ?? []).map(({ path, base64 }) => [path, Buffer.from(base64, "base64")] as const),
    );
    const sentinel = `ANA_CELL_${crypto.randomUUID()}_${crypto.randomUUID()}`;
    const input: CellInput = {
      program: join(copy, EVALUATOR_FILE),
      sentinel,
      tools: sandbox.toolMap,
      toolCeilingMs: sandbox.checkMs,
      checkMs: sandbox.checkMs,
      width: CHECKS_AT_ONCE,
      request: { ...request, dir },
      checks: checks.map(inputOf),
      objective: objective === null ? null : inputOf(objective),
      ...keyIfDefined("objectiveScale", objectiveScale),
      rubricItems,
      running: runningDir,
    };
    const policy = commandIsolationPolicy(base, {
      ...dirs,
      toolTree: sandbox.tree.tools,
      toolBuild: null,
      toolBuildWrite: null,
    });
    const runner = ["python3", "-B", "-X", "pycache_prefix=", CHECK_CHILD];
    const process = capturedSpawn({
      cmd: isolatedArgv(policy, join(dirs.host, "check.sb"), runner),
      cwd: dirs.home,
      env: policy.environment,
      detached: true,
      stdin: Buffer.from(capturedJsonStringify(input)),
      stdout: "pipe",
      stderr: "pipe",
    });
    child = process;
    type CellStop = { readonly nonResult: string } | { readonly held: string; readonly reason: string };
    const stopped = Promise.withResolvers<CellStop>();
    stop.addEventListener("abort", () => {
      if (!late.aborted) return stopped.resolve({ nonResult: "the verifier was cancelled" });
      const held = heldCheck(input.running);
      stopped.resolve(
        held === null
          ? { nonResult: `the cell ran past ${String(cellMs)} ms` }
          : { held, reason: `the check timed out, holding the cell past ${String(cellMs)} ms` },
      );
    });
    const outcome = await Promise.race([
      Promise.all([
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
        process.exited,
      ]).then(([stdout, stderr, exitCode]) => ({ stdout, stderr, exitCode })),
      stopped.promise,
    ]);
    const drift = toolsIntact(sandbox);
    if (drift !== null) return { nonResult: drift };
    if ("nonResult" in outcome || "held" in outcome) return outcome;
    const parsed = readCellOutput(outcome.stdout, sentinel, {
      count: checks.length,
      objectiveScale,
      rubricItems,
    });
    if (parsed !== null) return parsed;
    const held = heldCheck(input.running);
    const tail = `exited ${String(outcome.exitCode)} without a result: ${outcome.stderr.slice(held !== null ? -500 : -2000).trim()}`;
    return held !== null ? { held, reason: `the check ${tail}` } : { nonResult: `the cell ${tail}` };
  } catch (error) {
    return { nonResult: `the verifier could not run the checks: ${errorMessage(error)}` };
  } finally {
    if (child !== null) await terminateAndReapProcessGroupId(child.pid);
    await releaseRoot(root);
  }
}

const undecided = (value: unknown) => {
  const written = asRecord(value);
  return isString(written?.nonResult)
    ? { nonResult: written.nonResult }
    : isString(written?.faulty)
      ? { faulty: written.faulty }
      : null;
};

function readMeasured(
  raw: JsonValue | undefined,
  objectiveScale: "unit" | undefined,
  rubricItems: readonly RubricItem[],
) {
  const rec = asRecord(raw);
  if (rubricItems.length > 0) {
    const given = asRecord(rec?.scores);
    const maxW = Math.max(...rubricItems.map(({ weight }) => numberOf(weight)));
    const scores: Record<string, number> = {};
    let [weighted, totalW] = [0, 0];
    for (const { id, weight } of rubricItems) {
      const norm = unitScore(numberOf(given?.[id], Number.NaN));
      if (norm === null) return undecided(raw);
      scores[id] = norm;
      const share = numberOf(weight) / maxW;
      weighted += share * norm;
      totalW += share;
    }
    return { value: weighted / totalW, scores };
  }
  const value = numberOf(rec?.value, Number.NaN);
  if (!Number.isFinite(value)) return undecided(raw);
  const norm = objectiveScale === "unit" ? unitScore(value) : value === 0 ? 0 : value;
  return norm === null ? undecided(raw) : { value: norm };
}

function readCellOutput(
  stdout: string,
  sentinel: string,
  expect: {
    readonly count: number;
    readonly objectiveScale: "unit" | undefined;
    readonly rubricItems: readonly RubricItem[];
  },
): CellResult | null {
  const line = stdout.split(`\n${sentinel}\n`)[1]?.split("\n")[0] ?? "";
  let written: ReturnType<typeof asRecord>;
  try {
    written = asRecord(capturedJsonParse(line));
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
  const measured = readMeasured(written?.measured, expect.objectiveScale, expect.rubricItems);
  return results.length !== expect.count || (written?.measured !== null && measured === null)
    ? null
    : { results, measured };
}
