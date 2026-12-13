/**
 * External JobBench arm runner, judge wrapper, and arms/spread table reader. Verbs: `score --arm
 * --name --out --jb --api-base [--harness] [--tasks] [--solver] [--effort] [--judge-effort]
 * [--judge-log] [--max-usd] [--peer] [--solve-only] [--rubrics] [--cap] [--dry-run] --yes`,
 * `table --out [--tasks] [--name]`, `spread --out --name <rollout,...>` and `tree --arm --name
 * --out --for <linux-x64> [--python] [--harness]`. Arms are `pi:base`, `pi:starter`,
 * `pi:<campaign>` (Anabasis native `pi-durable`), or `base`, `tree:<dir>`, `heldout`,
 * `again:<side>`, `sweep:base1`, `sweep:agg1` (Harness²). Rollouts run under the benchmark's PATH
 * and judge (`eval/judge.py`); records land in `<out>/judged/<name>/` with file-length cuts (`cut`)
 * and workspace escape needles (`peeked`).
 */
import { PROGRAMS_OF, stripHostOnly } from "#src/harness/files.ts";
import { openHarness, readHarnessSnapshot } from "#src/harness/open.ts";
import { billedAll } from "#src/kernel/meter.ts";
import { read } from "#src/kernel/log.ts";
import { AGENT_DIR, BYTECODE, GUIDE_FILE, TOOL_TREE_DIR } from "#src/meta/bundle-layout.ts";
import { sha256, sha256OfFile, treeContent } from "#src/meta/digest.ts";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import {
  asNumber,
  asRecord,
  asString,
  isBoolean,
  isNumber,
  isRecord,
  isString,
  type JsonObject,
  type JsonValue,
} from "#src/meta/json-shape.ts";
import { keyIfDefined, keyIfNotNull, keysIf } from "#src/meta/optional-key.ts";
import { tmpdir } from "#src/meta/os.ts";
import { basename, dirname, join, resolve } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { capturedExecPath, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { asError, errorMessage } from "#src/meta/runtime-values.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { toolTreeSearchDirs } from "#src/sandbox/isolation.ts";
import { LIMITS, modelNamed } from "#tools/campaign/campaign.ts";
import { type CutEntry, isCutList, metaPeekedMatches } from "#tools/runs/bench-contract.ts";
import { AMBIGUOUS_JUDGE_DETAILS, resolveJudgeDetailsFile } from "#tools/runs/bench-locks.ts";
import {
  BARE_HARNESS_DIGEST,
  CANONICAL_HARNESS_DIGEST,
  conditionOf,
  criteriaFromRubrics,
  DEFAULT_JUDGE_EFFORT,
  incompleteBlindConfirmSides,
  isAbsentOrEmptyRealDir,
  isRegularFileNoSymlink,
  isTerminalSolverOutcome,
  isVerifiedTerminalUndelivered,
  JOBBENCH_TASKS,
  JUDGE_DETAILS_FILE,
  validateArmName,
  withheldConfirmationFor,
} from "#tools/runs/bench-store.ts";
import {
  isBlindedTreeDir,
  isRegisteredBlindConfirmSide,
  registeredAnswerKeysHashFor,
} from "./confirm-seal.ts";
import {
  assertArmCondition,
  assertContainedStorePath,
  assertJudgedTaskMeta,
  claimJudgeAllowance,
  hashEvalTree,
  isEvalExcludedPath,
  judgeEffortOfCondition,
  judgeHashOf,
  judgeReserveFor,
  matchesRolloutLogDigest,
  maxUsdOf,
  parseRolloutLogText,
  type PersistLockArgs,
  recordedJudgeSpend,
  recordJudgeSpend,
  recordRolloutLogs,
  reserveTaskSpend,
  rubricHashOf,
  spendOverrun,
  totalRecordedJudgeSpend,
  withJudgeLogLock,
} from "./score-guard.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { AARCH64, foreignPrograms, placeOf } from "#src/harness/place.ts";
import {
  answerKeysOfSource,
  assertDisjointFromDenyRoots,
  assertExactHarnessEntries,
  expectedExportIdentity,
  HARNESS_DIR,
  harnessExportDigest,
  hasSymlinkInTree,
  HERE,
  ownPython,
  placeHarness,
  sourceNamed,
  stageExactHarnessSnapshot,
  stripBytecodeDirs,
  toolchainTreeDigest,
} from "../shared/bundle.ts";
import { rebuildForeignPython, uvPython } from "../shared/foreign-python.ts";
import { RESULT_FILE, TRACE_FILE } from "../shared/pi-solve.ts";
import { type Agent, type Claude, inGroup, REFUSED, type RolloutBinding } from "./h2/claude.ts";
import { NAMESPACE, sweepHarnessFingerprint } from "./h2/recursion.ts";
import {
  assertCanonicalBenchmarkTasks,
  cutOf,
  envOf,
  jobBench,
  MAX_CHARS_PER_FILE,
  ownInstaller,
  pilotClaude,
  SCRUB,
} from "./jobbench.ts";
import { JUDGE_DRIVER } from "./judge-driver.ts";
import { judgeRecordFault, parseRubricSource, rubricDefsOf } from "./levels.ts";
import { fair, field, readJson, spread, table, tasksOf, text } from "./score-table.ts";
import {
  buildTransformProof,
  distRecordTextsOf,
  isCanonicalStarterSpec,
  isSafeRelPath,
  ownFileTextsOf,
  parseRebuiltMeta,
  PROOF_BINS_DIR,
  pruneUnusedProofBins,
  pyvenvCfgTextsOf,
  stageOrigVenvBins,
  verifyTransformProof,
} from "./transform-proof.ts";

export { JUDGE_DRIVER } from "./judge-driver.ts";

/** The judge as the pilot ran it (`h2l1.sh`, `judge-arm.sh`, `_run_judge`). */
const JUDGE = { model: "anthropic/claude-opus-5-5", effort: DEFAULT_JUDGE_EFFORT, timeoutS: 1800 } as const;
const JUDGE_META_FILE = "judge-meta.json";
const JUDGE_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const SOLVER_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);
const MAX_PROVIDER_REFUSALS = 6;
const NON_RETRYABLE_TERMINAL = new Set([
  "wall-ended",
  "context-ended",
  "turns-ended",
  "broken-harness",
  "error_max_turns",
  "error_max_budget_usd",
  "error_max_structured_output_retries",
]);
const ROLLOUT_LOG_SUFFIX_RE = /^\d{8}_\d{6}(?:_\d+)?\.log$/u;
export const PILOT_TASKS = [
  "biostatisticians/task1",
  "biostatisticians/task2",
  "statisticians/task1",
  "statisticians/task2",
  "statisticians/task3",
  "social_science_research_assistants/task1",
  "social_science_research_assistants/task2",
  "social_science_research_assistants/task3",
];
const STAGES = ["base1", "inv1", "dom1", "agg1"];
const PI = "pi:";
const OUTPUT = "model_output";
const PI_SOLVE = join(import.meta.dir, "..", "shared", "pi-solve.ts");
/** A `pi-solve.ts` ending as Claude Code's log names it: a spent budget gets no second attempt, and
 *  a crash or provider failure is a non-result, rolled again (rule 7). */
const PI_RESULT = new Map(
  Object.entries({ submitted: "success", budget: "error_max_budget_usd", crash: REFUSED, provider: REFUSED }),
);

/** `of` names what was built, so an arm counts each build once. */
interface Build {
  readonly of: string;
  readonly usd: number;
}

interface Arm {
  readonly name: string;
  readonly harness: string;
  readonly portableDigest?: string;
  readonly exportDigest?: string;
  readonly tree: (task: string) => string | null;
  readonly verifyTree?: (task: string) => void;
  readonly label: (task: string) => string;
  readonly evalLabel: (task: string) => string;
  readonly build: (task: string) => Build | null;
}

export interface Values {
  readonly arm?: string;
  readonly name?: string;
  readonly harness?: string;
  readonly tasks?: string;
  readonly out?: string;
  readonly jb?: string;
  readonly "api-base"?: string;
  readonly "judge-log"?: string;
  readonly "judge-effort"?: string;
  readonly solver?: string;
  readonly effort?: string;
  readonly rubrics?: string;
  readonly "solve-only"?: boolean;
  readonly cap?: string;
  readonly "max-usd"?: string;
  readonly peer?: string;
  readonly "dry-run"?: boolean;
  readonly yes?: boolean;
  readonly for?: string;
  readonly python?: string;
  readonly strictRefusal?: boolean;
  readonly judgeOnly?: boolean;
  readonly "answer-keys-hash"?: string;
  readonly expectedRubricHashes?: Readonly<Record<string, string>>;
  readonly expectedInputHashes?: Readonly<Record<string, string>>;
  readonly expectedJudgeHash?: string;
  readonly expectedArmDigest?: string;
  readonly expectedPortableDigest?: string;
  readonly blind?: boolean;
  readonly outputBuffer?: string[];
}

interface Judging {
  readonly apiBase: string;
  readonly effort: string;
  readonly shimLog: string | undefined;
  readonly rubrics: string | undefined;
  readonly cap: number | undefined;
}

interface PiSolve {
  readonly solver: string;
  readonly effort: string;
  readonly custom: boolean;
}

interface ScoreContext {
  readonly jb: string;
  readonly out: string;
  readonly store: string;
  readonly judged: string;
  readonly arm: Arm;
  readonly pi: boolean;
  readonly solve: PiSolve | undefined;
  readonly how: Judging;
  readonly needles: readonly string[];
  readonly solveOnly: boolean;
  readonly judgeOnly: boolean;
  readonly rejudgeSourceArm: string | undefined;
  readonly maxUsd: number | null;
  readonly peer: string | undefined;
  readonly solveBudgetUsd: number;
  readonly lockArgs: PersistLockArgs;
  readonly answerKeysHash?: string | undefined;
  readonly strictRefusal: boolean;
  readonly blind: boolean;
  readonly rolloutBudgetRef?: Map<
    string,
    {
      readonly priorAttempts: number;
      readonly priorSpentUsd: number;
      readonly maxTaskBudgetUsd?: number | undefined;
      readonly maxRefusals?: number | undefined;
    }
  >;
}

const OPTIONS = {
  arm: { type: "string" },
  name: { type: "string" },
  harness: { type: "string" },
  tasks: { type: "string" },
  out: { type: "string" },
  jb: { type: "string" },
  "api-base": { type: "string" },
  "judge-log": { type: "string" },
  "judge-effort": { type: "string" },
  solver: { type: "string" },
  effort: { type: "string" },
  rubrics: { type: "string" },
  "solve-only": { type: "boolean" },
  cap: { type: "string" },
  "max-usd": { type: "string" },
  peer: { type: "string" },
  "dry-run": { type: "boolean" },
  yes: { type: "boolean" },
  for: { type: "string" },
  python: { type: "string" },
  "answer-keys-hash": { type: "string" },
} as const;

export function capOf(cap: string | undefined): number | undefined {
  if (cap === undefined) return undefined;
  const chars = Number(cap);
  if (!Number.isInteger(chars) || chars <= MAX_CHARS_PER_FILE) {
    throw new Error(
      `--cap takes a whole number of characters above judge.py's ${String(MAX_CHARS_PER_FILE)}`,
    );
  }
  return chars;
}

export const keyOf = (task: string): string => task.replace("/", "__");

/**
 * The runner's own log of one label, as the pilot's `costs.py` and `walls.py` read it. `ran` is
 * false where no attempt of the newest log reached a result of the arm's own (`REFUSED`), or where
 * the log lacks the closing line of a rollout that threw or was killed: neither is a zero.
 */
function rolloutLog(store: string, task: string, label: string) {
  const dir = join(store, ".harness2-logs");
  const prefix = `hevo_${task.replace("/", "_")}_${label}_`;
  const logs = (existsSync(dir) ? readdirSync(dir) : [])
    .filter((name) => name.startsWith(prefix) && ROLLOUT_LOG_SUFFIX_RE.test(name.slice(prefix.length)))
    .toSorted();
  const texts = logs.map((name) => readFileSync(join(dir, name), "utf8"));
  const parsedLogs = texts.map(parseRolloutLogText);
  const attempts = parsedLogs.map((entry) => entry.attempts);
  const allAttempts = attempts.flat();
  const last = attempts.at(-1) ?? [];
  let totalSeconds = 0;
  let hasSeconds = false;
  for (let i = 0; i < logs.length; i += 1) {
    const logStamp = /(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)(?:_\d+)?\.log$/u
      .exec(logs[i] ?? "")
      ?.slice(1)
      .map(Number);
    const logEnd = attempts[i]?.at(-1)?.clock;
    if (logStamp !== undefined && logEnd !== undefined) {
      const [year = 0, month = 1, day = 1, ...clock] = logStamp;
      const at = (hms: readonly number[]): number =>
        new Date(year, month - 1, day, hms[0] ?? 0, hms[1] ?? 0, hms[2] ?? 0).getTime() / 1000;
      totalSeconds += (at(logEnd) - at(clock) + 86_400) % 86_400;
      hasSeconds = true;
    }
  }
  const seconds: number | null = hasSeconds ? totalSeconds : null;
  const hadUnknownAttempt = parsedLogs.some((entry) => entry.hadUnknownAttempt);
  const lastText = texts.at(-1) ?? "";
  const hasTerminalLine = /^\[[\d:]+\] (?:output -> |NO OUTPUT for )/mu.test(lastText);
  const hasDeliveryRejected = /^\[[\d:]+\] DELIVERY REJECTED /mu.test(lastText);
  const finalResult = last.at(-1)?.result ?? null;
  const consumedAttempts = allAttempts.filter((attempt) => attempt.result !== REFUSED).length;
  const refusalAttempts = allAttempts.filter((attempt) => attempt.result === REFUSED).length;
  const lastLogTerminal =
    last.toReversed().find((attempt) => isTerminalSolverOutcome(attempt.result))?.result ?? null;
  const lastTerminalResult =
    allAttempts.toReversed().find((attempt) => isTerminalSolverOutcome(attempt.result))?.result ?? null;
  const hasTerminalAttempt = lastLogTerminal !== null;
  const hasTerminalFailureAttempt =
    (lastTerminalResult !== null &&
      lastTerminalResult !== "success" &&
      (NON_RETRYABLE_TERMINAL.has(lastTerminalResult) || consumedAttempts >= 2)) ||
    /^\[[\d:]+\] BUDGET SPENT /mu.test(lastText);
  return {
    usd: allAttempts.reduce((sum, attempt) => sum + attempt.usd, 0),
    attempts: allAttempts.length,
    totalAttempts: allAttempts.length,
    consumedAttempts,
    refusalAttempts,
    hadUnknownAttempt,
    hasTerminalLine,
    hasDeliveryRejected,
    hasTerminalAttempt,
    hasTerminalFailureAttempt,
    finalResult,
    ran: hasTerminalLine && hasTerminalAttempt,
    seconds,
  };
}

const piLogs = (traj: string): string => join(tmpdir(), `pi-solve-${sha256(resolve(traj)).slice(0, 24)}`);

function verifyPiResult(
  result: JsonValue,
  expected: {
    readonly solver: string;
    readonly effort: string;
    readonly harness?: string | undefined;
    readonly label: string;
    readonly blind?: boolean | undefined;
  },
): void {
  if (field(result, "sandboxed") !== true) {
    throw new Error(`pi-solve (${expected.label}) completed without OS sandbox isolation`);
  }
  const gotModel = field(result, "model");
  const gotEffort = field(result, "effort");
  if (gotModel !== expected.solver || gotEffort !== expected.effort) {
    throw new Error(
      `pi-solve (${expected.label}) executed ${text(gotModel)}@${text(gotEffort)}, not requested ${expected.solver}@${expected.effort}`,
    );
  }
  if (expected.harness !== undefined) {
    const gotHarness = field(result, "harness");
    if (gotHarness !== expected.harness) {
      throw new Error(
        expected.blind === true
          ? `pi-solve (${expected.label}) executed unexpected harness`
          : `pi-solve (${expected.label}) executed harness ${text(gotHarness).slice(0, 8)}, not expected ${expected.harness.slice(0, 8)}`,
      );
    }
  }
}

/** `pi-solve.ts` inside the placed harness on the pilot's model, effort and dollars, its wall two
 *  minutes inside the hold; its trace is copied, as the store is another mount. */
export function piAgent(
  claude: Claude,
  solve?: Pick<PiSolve, "solver" | "effort">,
  options?: {
    readonly denyRoots?: readonly string[];
    readonly expectedHarness?: () => string | undefined;
    readonly blind?: () => boolean;
  },
): Agent {
  const expectedSolver = solve?.solver ?? `claude/${claude.model}`;
  const expectedEffort = solve?.effort ?? claude.effort;
  const denyRoots = (options?.denyRoots ?? []).map((dir) => resolve(dir));
  return {
    argv: ({ prompt, treeDir, traj, budgetUsd }) => {
      const logs = piLogs(traj);
      rmSync(logs, { recursive: true, force: true });
      mkdirSync(logs, { recursive: true });
      writeFileSync(join(logs, "instruction.md"), prompt);
      const sourceHarness = join(treeDir, HARNESS_DIR);
      const stagedHarness = join(logs, HARNESS_DIR);
      let harness = sourceHarness;
      if (existsSync(sourceHarness)) {
        stageExactHarnessSnapshot(sourceHarness, stagedHarness);
        harness = stagedHarness;
      }
      const flags = {
        harness,
        instruction: join(logs, "instruction.md"),
        solver: expectedSolver,
        effort: expectedEffort,
        "wall-minutes": String(Math.floor(claude.timeoutS / 60) - 2),
        "budget-usd": budgetUsd ?? claude.budgetUsd,
        prompts: String(LIMITS.turns),
        logs,
      };
      const wrap = runtimeProcess.env.ANA_SOLVER_WRAP;
      return [
        ...(wrap !== undefined && wrap !== "" ? [wrap] : []),
        capturedExecPath,
        PI_SOLVE,
        "--sandbox",
        ...denyRoots.flatMap((dir) => ["--deny", dir]),
        ...Object.entries(flags).flatMap(([name, value]) => [`--${name}`, value]),
      ];
    },
    seen: (traj) => {
      const logs = piLogs(traj);
      const result = readJson(join(logs, RESULT_FILE));
      const trace = join(logs, TRACE_FILE);
      const calls = existsSync(trace) ? read(trace).filter(({ kind }) => kind === "solve.call").length : 0;
      if (existsSync(trace)) cpSync(trace, traj);
      rmSync(logs, { recursive: true, force: true });
      const ending = text(field(result, "ending"));
      if (ending !== "" && ending !== "broken-harness" && ending !== "crash") {
        verifyPiResult(result, {
          solver: expectedSolver,
          effort: expectedEffort,
          harness: options?.expectedHarness?.(),
          label: basename(traj),
          blind: options?.blind?.(),
        });
      }
      const [turns, reported, billed] = ["turns", "reportedCost", "billed"].map((key) => field(result, key));
      const rep = asNumber(reported);
      const bill = asNumber(billed);
      return {
        turns: isNumber(turns) ? turns : 0,
        subtype: ending === "" ? "None" : (PI_RESULT.get(ending) ?? ending),
        tools: calls,
        costUsd: rep !== null && bill !== null ? Math.max(rep, bill) : (rep ?? bill),
      };
    },
  };
}

function piDry(
  claude: Claude,
  tree: string,
  solve?: Pick<PiSolve, "solver" | "effort">,
  options?: {
    readonly denyRoots?: readonly string[];
    readonly expectedHarness?: string | undefined;
    readonly blind?: boolean | undefined;
  },
): string {
  const { denyRoots = [], expectedHarness, blind = false } = options ?? {};
  const expectedSolver = solve?.solver ?? `claude/${claude.model}`;
  const expectedEffort = solve?.effort ?? claude.effort;
  const scratch = mkdtempSync(join(tmpdir(), "pi-dry-"));
  const dryWork = join(scratch, "work");
  mkdirSync(dryWork, { recursive: true });
  const traj = join(scratch, `${basename(scratch)}.jsonl`);
  try {
    const argv = piAgent(claude, solve, { denyRoots }).argv({
      prompt: "A dry run.",
      treeDir: tree,
      workspace: dryWork,
      traj,
    });
    const ran = runSync([...argv, "--dry-run"], { cwd: dryWork, env: claude.env });
    const result = readJson(join(piLogs(traj), RESULT_FILE));
    if (ran.exitCode !== 0 || field(result, "ending") !== "dry-run") {
      if (blind) throw new Error("pi-solve dry-run failed (blinded)");
      const stderr = decodeOutput(ran.stderr).trim();
      const detail = [
        text(result),
        ...(ran.exitCode === 0 ? [] : [`exit ${String(ran.exitCode)}`]),
        ...(stderr === "" ? [] : [stderr]),
      ].join("; ");
      throw new Error(`pi-solve cannot open ${tree}: ${detail}`);
    }
    verifyPiResult(result, {
      solver: expectedSolver,
      effort: expectedEffort,
      harness: expectedHarness,
      label: blind ? "blinded" : tree,
      blind,
    });
    const found = text(field(result, "found")).trim().split("\n").filter(Boolean);
    const missing = found.filter((line) => line.startsWith("missing: "));
    if (missing.length > 0) {
      throw new Error(
        blind
          ? "pi-solve missing staged programs (blinded)"
          : `pi-solve missing programs in ${tree}: ${missing.join(", ")}`,
      );
    }
    const real = (path: string) => {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    };
    const toolRoots = [
      join(piLogs(traj), HARNESS_DIR, TOOL_TREE_DIR),
      join(tree, HARNESS_DIR, TOOL_TREE_DIR),
    ].filter(existsSync);
    const allowedSearchDirs = toolRoots.flatMap((root) => toolTreeSearchDirs(root).map(real));
    const allowedTreeRoots = toolRoots.map(real);
    if (found.length > 0) {
      const escaped = found.filter((line) => {
        const searchParent = real(dirname(line));
        const target = real(line);
        const inSearchDir = allowedSearchDirs.some((dir) => containsPath(searchParent, dir));
        const inToolTree = allowedTreeRoots.some((root) => containsPath(target, root));
        return !inSearchDir || !inToolTree;
      });
      if (escaped.length > 0) {
        throw new Error(
          blind
            ? "pi-solve resolved outside staged toolchain (blinded)"
            : `pi-solve resolved outside staged toolchain in ${tree}: ${escaped.join(", ")}`,
        );
      }
    }
    return `  pi-solve: tools ${text(field(result, "tools"))}; ${String(found.length)} installed programs${found.length === 0 ? "" : `: ${found.join(", ")}`}`;
  } finally {
    rmSync(piLogs(traj), { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** What the sweep in `out` spent to build the harness of `task` before the `except` rollouts. */
function sweepBuild(out: string, task: string, rollouts: readonly string[]): Build | null {
  const summary = readJson(join(out, "adapt", NAMESPACE, keyOf(task), "summary.json"));
  const sessions = field(summary, "modes", "agg", "ledger", "session_usd");
  const selector = field(summary, "selections", "agg", "usd");
  if (!isNumber(sessions)) return null;
  let rolled = 0;
  for (const stage of rollouts) {
    const log = rolloutLog(join(out, "dataset"), task, `${NAMESPACE}__${keyOf(task)}__${stage}`);
    if (log.hadUnknownAttempt || log.attempts === 0) return null;
    rolled += log.usd;
  }
  return { of: `sweep ${task}`, usd: sessions + (isNumber(selector) ? selector : 0) + rolled };
}

/** The task before `task` in its profession, whose final harness the held-out arm solves under. */
function before(task: string): string {
  const [profession = "", name = ""] = task.split("/");
  const n = Number(/^task(\d+)$/u.exec(name)?.[1] ?? 0);
  if (n < 2) throw new Error(`${task} has no task before it, so the held-out arm cannot score it`);
  return `${profession}/task${n - 1}`;
}

async function exportPiTree(
  out: string,
  into: string,
  source: ReturnType<typeof sourceNamed>,
  place: ReturnType<typeof placeOf>,
  build?: Build,
): Promise<void> {
  assertContainedStorePath(out, dirname(into), { createDir: true });
  assertContainedStorePath(out, into, { allowMissingLeaf: true });
  const part = mkdtempSync(join(dirname(into), `${basename(into)}.part-`));
  let published = false;
  try {
    const { parentGuide, parentSpec, ...origin } = await placeHarness(join(part, HARNESS_DIR), source);
    // Hash the kept harness before export stripping or cross-platform Python rebuilds mutate it.
    const harnessPath = join(part, HARNESS_DIR);
    const harnessDigest = (await openHarness(harnessPath)).digest;
    const beforeSnap = await readHarnessSnapshot(harnessPath);
    const beforeTexts = ownFileTextsOf(harnessPath);
    const beforeRecords = distRecordTextsOf(harnessPath);
    const beforePyvenvCfgs = pyvenvCfgTextsOf(harnessPath);
    const proofBinsDir = join(part, PROOF_BINS_DIR);
    const beforeVenvBins = stageOrigVenvBins(harnessPath, proofBinsDir, place);
    const answerKeys = await answerKeysOfSource(source);
    const { removed, guideStripped } = stripHostOnly(harnessPath, answerKeys);
    const toolTree = join(harnessPath, TOOL_TREE_DIR);
    const hasTools = existsSync(toolTree);
    const rebuilt = hasTools ? await rebuildForeignPython(toolTree, place, uvPython(place)) : null;
    const bytecodeStripped = stripBytecodeDirs(harnessPath);
    const afterSnap = await readHarnessSnapshot(harnessPath);
    const portableDigest = (await openHarness(harnessPath)).digest;
    const toolchainDigest = hasTools ? toolchainTreeDigest(toolTree) : null;
    const exportDigest = harnessExportDigest(harnessPath);
    const transformProof =
      portableDigest === harnessDigest && origin.programsOf === undefined
        ? undefined
        : buildTransformProof(beforeSnap, afterSnap, {
            guideStripped,
            removed,
            beforeTexts,
            beforeRecords,
            beforePyvenvCfgs,
            beforeVenvBins: beforeVenvBins.inline,
            beforeBinFiles: beforeVenvBins.files,
            answerKeys,
            rebuilt,
            programsOf: origin.programsOf,
            parentGuide,
            parentSpec,
          });
    pruneUnusedProofBins(proofBinsDir, transformProof);
    const canonicalFor = `${place.mac ? "darwin" : "linux"}-${place.machine === AARCH64 ? "arm64" : "x64"}`;
    writeRegularAtomic(
      join(part, "export.json"),
      `${capturedJsonStringify(
        {
          harness: harnessDigest,
          portableDigest,
          mode: "pi",
          ...origin,
          toolchain: hasTools ? join(HARNESS_DIR, TOOL_TREE_DIR) : null,
          exportDigest,
          ...keyIfNotNull("toolchainDigest", toolchainDigest),
          ...keyIfDefined("stripped", removed.length > 0 ? removed : undefined),
          ...keyIfDefined("guideStripped", guideStripped ? true : undefined),
          ...keyIfDefined("bytecodeStripped", bytecodeStripped ? true : undefined),
          ...keyIfNotNull(
            "rebuilt",
            rebuilt === null
              ? null
              : { for: canonicalFor, ...keyIfDefined("python", place.python), ...rebuilt },
          ),
          ...keyIfDefined("transformProof", transformProof),
          ...keyIfDefined("build", build === undefined ? undefined : { of: build.of, usd: build.usd }),
        },
        null,
        2,
      )}\n`,
    );
    renameSync(part, into);
    published = true;
  } finally {
    if (!published) rmSync(part, { recursive: true, force: true });
  }
}

function splitPiArm(raw: string): readonly [string, string | undefined] {
  const at = raw.lastIndexOf("@");
  if (at === -1) return [raw, undefined];
  const suffix = raw.slice(at + 1);
  return [raw.slice(0, at), suffix === "" ? undefined : suffix];
}

function verifiedExportBuild(
  into: string,
  record: JsonValue,
  isDerived: boolean,
  blind = false,
): Build | null {
  const fail = (detail: string): never => {
    throw new Error(
      blind ? `${into}: blinded confirmation export build provenance is missing or invalid` : detail,
    );
  };
  const exportCampaign = field(record, "campaign");
  if (
    exportCampaign !== undefined &&
    exportCampaign !== null &&
    (!isString(exportCampaign) || exportCampaign.trim() === "")
  ) {
    fail(`${into}/export.json has invalid campaign metadata`);
  }
  const priced = `${into}.build.json`;
  const hasEmbeddedBuild = isRecord(record) && "build" in record;
  const embeddedBuild = asRecord(field(record, "build"));
  if (hasEmbeddedBuild && embeddedBuild === null) {
    return fail(`${into}/export.json has malformed embedded build metadata`);
  }
  if (!existsSync(priced)) {
    if (isString(exportCampaign) && !isDerived) {
      fail(`${priced} is missing for campaign export '${exportCampaign}'`);
    }
    if (embeddedBuild !== null) {
      const [embOf, embUsd] = [embeddedBuild.of, embeddedBuild.usd];
      if (
        !isString(embOf) ||
        embOf.trim() === "" ||
        !isNumber(embUsd) ||
        !Number.isFinite(embUsd) ||
        embUsd < 0
      ) {
        return fail(`${into}/export.json has invalid embedded build metadata`);
      }
    }
    return null;
  }
  if (exportCampaign === undefined) {
    fail(`${into}/export.json lacks campaign metadata required to verify ${priced}`);
  }
  const raw = readJson(priced);
  const [of, usd] = [field(raw, "of"), field(raw, "usd")];
  if (!isString(of) || of.trim() === "" || !isNumber(usd) || !Number.isFinite(usd) || usd < 0) {
    return fail(`${priced} names no valid build`);
  }
  if (isString(exportCampaign) && of !== exportCampaign) {
    return fail(`${priced}: build.of '${of}' disagrees with export campaign '${exportCampaign}'`);
  }
  if (exportCampaign === null && of !== "base" && of !== "starter") {
    return fail(`${priced}: bare/starter export cannot claim build.of '${of}'`);
  }
  if (embeddedBuild !== null) {
    const [embOf, embUsd] = [embeddedBuild.of, embeddedBuild.usd];
    if (
      !isString(embOf) ||
      embOf !== of ||
      !isNumber(embUsd) ||
      !Number.isFinite(embUsd) ||
      Math.abs(embUsd - usd) > 1e-6
    ) {
      return fail(`${priced}: build metadata disagrees with ${into}/export.json`);
    }
  }
  return { of, usd };
}

function assertExportDigestIdentity(args: {
  readonly into: string;
  readonly record: JsonValue;
  readonly actualDigest: string;
  readonly recordedHarness: JsonValue | undefined;
  readonly isDerived: boolean;
  readonly hasTransform: boolean;
  readonly programsOf: string | null;
  readonly blind: boolean;
}): { readonly needsHarnessProof: boolean; readonly hasExportDigest: boolean } {
  const { into, record, actualDigest, recordedHarness, isDerived, hasTransform, programsOf, blind } = args;
  const exportDigest = field(record, "exportDigest");
  const portableDigest = field(record, "portableDigest");
  const ref = blind ? "exported tree" : into;
  const fail = (blindMsg: string, openMsg: string): never => {
    throw new Error(blind ? blindMsg : openMsg);
  };
  const hasPortable = isRecord(record) && "portableDigest" in record;
  if (hasPortable && portableDigest !== null) {
    if (!isString(portableDigest) || !CANONICAL_HARNESS_DIGEST.test(portableDigest)) {
      fail(
        `${ref} has malformed portableDigest in export.json; re-export under a new --name`,
        `${into} has malformed portableDigest in export.json; re-export under a new --name`,
      );
      throw new Error("unreachable");
    }
    if (actualDigest !== portableDigest) {
      fail(
        `${ref} portable digest disagrees with export.json; re-export under a new --name`,
        `${into} portable digest ${actualDigest.slice(0, 8)} disagrees with export.json ${portableDigest.slice(0, 8)}; re-export under a new --name`,
      );
    }
  }
  if (!isString(exportDigest)) {
    if (hasTransform || programsOf !== null) {
      throw new Error(
        `${ref} lacks exportDigest after export stripping, programs-of control, or Python rebuild; re-export under a new --name`,
      );
    }
    if (!isDerived && actualDigest !== recordedHarness) {
      fail(
        `${ref} was modified after export (harness digest mismatch); re-export under a new --name`,
        `${into} was modified after export (harness digest ${actualDigest.slice(0, 8)} != ${text(recordedHarness).slice(0, 8)}); re-export under a new --name`,
      );
    }
    return { needsHarnessProof: false, hasExportDigest: false };
  }
  if (!isDerived && actualDigest === BARE_HARNESS_DIGEST && recordedHarness !== BARE_HARNESS_DIGEST) {
    fail(
      `${ref} harness disagrees with export.json; re-export under a new --name`,
      `${into} holds a bare harness (${actualDigest.slice(0, 8)}), disagrees with export.json ${text(recordedHarness).slice(0, 8)}; re-export under a new --name`,
    );
  }
  const needsHarnessProof = !isDerived && actualDigest !== recordedHarness;
  if (needsHarnessProof && !hasTransform) {
    fail(
      `${ref} harness digest disagrees with export.json; re-export under a new --name`,
      `${into} harness digest ${actualDigest.slice(0, 8)} disagrees with export.json ${text(recordedHarness).slice(0, 8)}; re-export under a new --name`,
    );
  }
  return { needsHarnessProof, hasExportDigest: true };
}

async function verifyExportIdentity(
  into: string,
  record: JsonValue,
  actualDigest: string,
  harnessDir: string,
  options?: { readonly expectedAnswerKeysHash?: string | undefined; readonly blind?: boolean | undefined },
): Promise<{ readonly digest: string; readonly isDerived: boolean }> {
  const { expectedAnswerKeysHash, blind = false } = options ?? {};
  const ref = blind ? "exported tree" : into;
  const exportDigest = field(record, "exportDigest");
  const recordedHarness = field(record, "harness");
  const derivedFrom = field(record, "derivedFrom");
  const isDerived = derivedFrom !== undefined;
  const hasDerivedFile = existsSync(join(into, "derived.json"));
  if (isDerived) {
    if (!hasDerivedFile || !isString(derivedFrom) || !CANONICAL_HARNESS_DIGEST.test(derivedFrom)) {
      throw new Error(`${ref}/export.json has invalid derivedFrom metadata or missing derived.json`);
    }
    if (recordedHarness !== undefined) {
      throw new Error(`${ref}/export.json cannot declare both derivedFrom and harness`);
    }
  } else {
    if (hasDerivedFile) {
      throw new Error(`${ref} holds derived.json without derivedFrom metadata; re-export cleanly`);
    }
    if (!isString(recordedHarness) || !CANONICAL_HARNESS_DIGEST.test(recordedHarness)) {
      throw new Error(`${ref}/export.json lacks a valid 64-hex harness digest; re-export under a new --name`);
    }
  }
  const rawStripped = field(record, "stripped");
  if (
    rawStripped !== undefined &&
    (!Array.isArray(rawStripped) ||
      rawStripped.length === 0 ||
      !rawStripped.every((s) => isString(s) && isSafeRelPath(s)))
  ) {
    throw new Error(`${ref}/export.json has invalid stripped metadata; re-export under a new --name`);
  }
  const stripped = Array.isArray(rawStripped) ? rawStripped.filter(isString) : [];
  for (const rel of stripped) {
    if (existsSync(join(harnessDir, TOOL_TREE_DIR, rel))) {
      throw new Error(
        blind
          ? "exported tree still contains a stripped toolchain path"
          : `${into}: stripped path '${rel}' still exists in exported toolchain`,
      );
    }
  }
  const guideStrippedRaw = field(record, "guideStripped");
  if (guideStrippedRaw !== undefined && !isBoolean(guideStrippedRaw)) {
    throw new Error(`${ref}/export.json has invalid guideStripped metadata`);
  }
  const guideStripped = guideStrippedRaw === true;
  const rebuilt = parseRebuiltMeta(ref, field(record, "rebuilt"));
  const proof = field(record, "transformProof");
  const programsOfRaw = field(record, "programsOf");
  const programsOf = asString(programsOfRaw);
  if (
    programsOfRaw !== undefined &&
    programsOfRaw !== null &&
    !CANONICAL_HARNESS_DIGEST.test(programsOf ?? "")
  ) {
    throw new Error(`${ref}/export.json has invalid programsOf digest`);
  }
  const hasRemovedNoise =
    isRecord(proof) && Array.isArray(proof.removedNoise) && proof.removedNoise.length > 0;
  const hasTransform = stripped.length > 0 || guideStripped || rebuilt !== null || hasRemovedNoise;
  if (isString(exportDigest) && harnessExportDigest(harnessDir) !== exportDigest) {
    throw new Error(`${ref} was modified after export (exportDigest mismatch); re-export under a new --name`);
  }
  const { needsHarnessProof, hasExportDigest } = assertExportDigestIdentity({
    into,
    record,
    actualDigest,
    recordedHarness,
    isDerived,
    hasTransform,
    programsOf,
    blind,
  });
  if (hasExportDigest && (needsHarnessProof || (!isDerived && programsOf !== null))) {
    let blindFailure: string | null = null;
    try {
      await verifyTransformProof(into, harnessDir, text(recordedHarness), {
        guideStripped,
        stripped,
        rebuilt,
        proof,
        requireHarnessMatch: needsHarnessProof,
        programsOf: isDerived ? null : programsOf,
        campaign: asString(field(record, "campaign")),
        expectedAnswerKeysHash,
        blind,
      });
    } catch (error) {
      if (!blind) throw error;
      blindFailure = "export transformProof verification failed (blinded)";
    }
    if (blindFailure !== null) throw new Error(blindFailure);
  }
  return { digest: isDerived ? actualDigest : text(recordedHarness), isDerived };
}

async function exportedTreeArm(
  name: string,
  dir: string,
  place: ReturnType<typeof placeOf>,
  expectedAnswerKeysHash?: string,
  blind = false,
): Promise<Arm> {
  if (dir.trim() === "") throw new Error("pi:tree: requires a directory path");
  const into = resolve(dir);
  const ref = blind ? "exported tree" : into;
  let blindFailure: string;
  try {
    const record = readJson(join(into, "export.json"));
    if (field(record, "mode") !== "pi") {
      throw new Error(
        `${ref} is not a native pi tree (mode=${text(field(record, "mode")) || "claude"}); choose another --name`,
      );
    }
    const harnessDir = join(into, HARNESS_DIR);
    assertExactHarnessEntries(harnessDir);
    if (treeContent(harnessDir).some(({ path }) => BYTECODE.test(path))) {
      throw new Error(`${ref} contains Python bytecode cache inside ${HARNESS_DIR}; re-export cleanly`);
    }
    const actualDigest = (await openHarness(harnessDir)).digest;
    const { digest, isDerived } = await verifyExportIdentity(into, record, actualDigest, harnessDir, {
      expectedAnswerKeysHash,
      blind,
    });
    if (isString(field(record, "campaign")) || isDerived || digest !== BARE_HARNESS_DIGEST) {
      validateArmName(name, { allowBaselinePrefix: false });
    }
    const canonicalToolchain = join(HARNESS_DIR, TOOL_TREE_DIR);
    const rawToolchain = isRecord(record) && "toolchain" in record ? field(record, "toolchain") : undefined;
    if (rawToolchain !== undefined && rawToolchain !== null && rawToolchain !== canonicalToolchain) {
      throw new Error(
        `${ref}/export.json declares non-canonical toolchain path; expected '${canonicalToolchain}' or null`,
      );
    }
    const hasPhysicalToolchain = existsSync(join(harnessDir, TOOL_TREE_DIR));
    if (rawToolchain === null && hasPhysicalToolchain) {
      throw new Error(
        `${ref}/export.json declares toolchain: null while ${canonicalToolchain} exists on disk; re-export cleanly`,
      );
    }
    const toolchain = rawToolchain === undefined ? canonicalToolchain : rawToolchain;
    const toolchainDigest = field(record, "toolchainDigest");
    if (
      isString(toolchain) &&
      isString(toolchainDigest) &&
      (!existsSync(join(into, toolchain)) || toolchainTreeDigest(join(into, toolchain)) !== toolchainDigest)
    ) {
      throw new Error(
        `${ref} was modified after export (toolchainDigest mismatch); re-export under a new --name`,
      );
    }
    if (isString(toolchain)) await foreignPrograms(join(into, toolchain), place);
    else if (hasPhysicalToolchain) await foreignPrograms(join(harnessDir, TOOL_TREE_DIR), place);
    const build = verifiedExportBuild(into, record, isDerived, blind);
    const currentExportDigest = harnessExportDigest(harnessDir);
    return {
      name,
      harness: digest,
      portableDigest: actualDigest,
      exportDigest: currentExportDigest,
      tree: () => into,
      build: () => build,
      label: (task) => `${name}__${keyOf(task)}`,
      evalLabel: (task) => `${name}__${keyOf(task)}`,
    };
  } catch (error) {
    if (!blind) throw error;
    const msg = errorMessage(error);
    blindFailure = /exportDigest|modified after export|disagreeing with registered/u.test(msg)
      ? "exported harness disagrees with registered confirmation (exportDigest)"
      : /foreign|Mach-O|ELF|host path/u.test(msg)
        ? "exported tree contains unsupported foreign programs"
        : "exported tree validation failed (blinded)";
  }
  throw new Error(blindFailure);
}

const campaignLabelOf = (from: string): string =>
  from.endsWith("/log.jsonl") || from.endsWith("\\log.jsonl") ? basename(dirname(from)) : basename(from);

async function assertExportMatchesRequest(
  into: string,
  from: string,
  harness: string | undefined,
  source: ReturnType<typeof sourceNamed>,
  blind = false,
): Promise<void> {
  const failBlind = (detail: string): never => {
    throw new Error(
      blind ? "blinded confirmation export does not match requested arm; choose another --name" : detail,
    );
  };
  const record = readJson(join(into, "export.json"));
  if (field(record, "mode") !== "pi") {
    failBlind(
      `${into} is not a native pi tree (mode=${text(field(record, "mode")) || "claude"}); choose another --name`,
    );
  }
  assertExactHarnessEntries(join(into, HARNESS_DIR));
  if (field(record, "derivedFrom") !== undefined || existsSync(join(into, "derived.json"))) {
    failBlind(
      `${into} holds a derived tree, not requested pi:${from}; pass --arm pi:tree:${into} or choose another --name`,
    );
  }
  const priced = `${into}.build.json`;
  const buildOf = existsSync(priced) ? field(readJson(priced), "of") : undefined;
  if (from === "base" || from === "starter") {
    const expected = await expectedExportIdentity(source);
    const actualDigest = (await openHarness(join(into, HARNESS_DIR))).digest;
    const hasGuide = existsSync(join(into, HARNESS_DIR, AGENT_DIR, GUIDE_FILE));
    const hasTools = existsSync(join(into, HARNESS_DIR, TOOL_TREE_DIR));
    if (
      field(record, "campaign") !== null ||
      field(record, "harness") !== expected.harness ||
      actualDigest !== BARE_HARNESS_DIGEST ||
      hasGuide ||
      hasTools ||
      (isString(buildOf) && buildOf !== from)
    ) {
      failBlind(`${into} does not hold a pi:${from} export; choose another --name`);
    }
    return;
  }
  const ablation = harness?.startsWith(PROGRAMS_OF) === true;
  const inner = ablation ? (harness?.slice(PROGRAMS_OF.length) ?? "") : (harness ?? "");
  const isHex = /^[0-9a-f]{64}$/iu.test(inner);
  const expected =
    isHex || (!ablation && inner === "starter")
      ? {
          campaign: campaignLabelOf(from),
          harness: ablation ? "" : inner === "starter" ? BARE_HARNESS_DIGEST : inner,
          programsOf: ablation ? inner : undefined,
        }
      : await expectedExportIdentity(source);
  if (
    field(record, "campaign") !== expected.campaign ||
    buildOf === "base" ||
    buildOf === "starter" ||
    (isString(buildOf) && buildOf !== expected.campaign)
  ) {
    failBlind(
      `${into} holds campaign ${text(field(record, "campaign")) || "none"} (build.of=${text(buildOf) || "none"}), not requested pi:${expected.campaign ?? from}; choose another --name`,
    );
  }
  const actualProgramsOf = field(record, "programsOf");
  if (expected.programsOf !== undefined) {
    const hasGuide = existsSync(join(into, HARNESS_DIR, AGENT_DIR, GUIDE_FILE));
    const snap = await readHarnessSnapshot(join(into, HARNESS_DIR));
    if (
      actualProgramsOf !== expected.programsOf ||
      field(record, "derivedFrom") !== undefined ||
      existsSync(join(into, "derived.json")) ||
      hasGuide ||
      snap.guide !== null ||
      !isCanonicalStarterSpec(snap.spec)
    ) {
      failBlind(
        `${into} holds ${text(actualProgramsOf) || "none"}, not requested ${PROGRAMS_OF}${expected.programsOf}; choose another --name`,
      );
    }
    return;
  }
  if (isString(actualProgramsOf)) {
    failBlind(
      `${into} holds a programs-of control, not requested ${expected.harness}; choose another --name`,
    );
  }
  if (field(record, "harness") !== expected.harness) {
    failBlind(
      `${into} holds ${text(field(record, "harness")) || "none"}, not requested ${expected.harness}; choose another --name`,
    );
  }
}

async function exportedArm(
  name: string,
  from: string,
  context: {
    readonly harness: string | undefined;
    readonly out: string;
    readonly place: ReturnType<typeof placeOf>;
    readonly expectedAnswerKeysHash?: string | undefined;
    readonly blind?: boolean | undefined;
  },
): Promise<Arm> {
  const { harness, out, place, expectedAnswerKeysHash, blind = false } = context;
  const source = sourceNamed(from, harness);
  assertContainedStorePath(out, join(out, "trees"), { createDir: true });
  const into = join(out, "trees", name);
  assertContainedStorePath(out, into, { allowMissingLeaf: true });
  const priced = `${into}.build.json`;
  assertContainedStorePath(out, priced, { leafKind: "file", allowMissingLeaf: true });
  const existed = existsSync(into);
  let computedBuild: Build | undefined;
  if (!existed || !existsSync(priced)) {
    const logPath = from === "starter" || from === "base" ? null : await logAcross(from);
    const usd = logPath === null ? 0 : billedAll(read(logPath));
    const of = logPath === null ? from : basename(dirname(logPath));
    computedBuild = { of, usd };
  }
  await (existed
    ? assertExportMatchesRequest(into, from, harness, source, blind)
    : exportPiTree(out, into, source, place, computedBuild));
  if (!existsSync(priced) && computedBuild !== undefined) {
    writeRegularAtomic(priced, `${capturedJsonStringify(computedBuild)}\n`);
  }
  return await exportedTreeArm(name, into, place, expectedAnswerKeysHash, blind);
}

async function armOf(
  values: Values,
  out: string,
  baseHarness: string,
  place = HERE,
  blind = false,
): Promise<Arm> {
  const { arm = "", name = "" } = values;
  const isBuiltCampaign =
    arm.startsWith(PI) && !arm.startsWith(`${PI}tree:`) && arm !== `${PI}base` && arm !== `${PI}starter`;
  validateArmName(name, { allowBaselinePrefix: !isBuiltCampaign });
  const rolled = (harness: string, tree: (task: string) => string, build: Arm["build"]): Arm => ({
    name,
    harness,
    tree,
    build,
    label: (task) => `${name}__${keyOf(task)}`,
    evalLabel: (task) => `${name}__${keyOf(task)}`,
  });
  if (arm === "sweep:base1" || arm === "sweep:agg1") {
    const stage = arm.slice("sweep:".length);
    return {
      name,
      harness: arm,
      tree: () => null,
      label: (task) => `${NAMESPACE}__${keyOf(task)}__${stage}`,
      evalLabel: (task) => `${name}__${keyOf(task)}`,
      build: (task) =>
        stage === "base1" ? { of: "base", usd: 0 } : sweepBuild(out, task, STAGES.slice(0, 3)),
    };
  }
  if (arm.startsWith("again:")) {
    return {
      name,
      harness: arm,
      tree: () => null,
      label: (task) => `${name}__${keyOf(task)}`,
      evalLabel: (task) => `${name}__${keyOf(task)}`,
      build: () => null,
    };
  }
  if (arm === "heldout") {
    return {
      ...rolled(
        "heldout",
        (task) => join(out, "adapt", NAMESPACE, keyOf(before(task)), "harnesses", "agg1"),
        (task) => sweepBuild(out, before(task), STAGES),
      ),
      verifyTree: (task) => assertHeldoutHarnessIntegrity(out, before(task)),
    };
  }
  if (arm === "base") {
    return rolled(
      baseHarness,
      () => baseHarness,
      () => ({ of: "base", usd: 0 }),
    );
  }
  if (arm.startsWith("tree:")) {
    const dir = resolve(arm.slice("tree:".length));
    if (!existsSync(dir)) throw new Error(`${dir} is missing`);
    return rolled(
      hashJsonValue(treeContent(dir)),
      () => dir,
      () => null,
    );
  }
  if (arm === "") throw new Error("name --arm");
  if (!arm.startsWith(PI)) {
    throw new Error(
      `unknown or legacy --arm '${arm}'; Anabasis arms run natively as --arm pi:<base|starter|campaign[@harness]|tree:dir>`,
    );
  }
  const expectedAnswerKeysHash = values["answer-keys-hash"];
  if (expectedAnswerKeysHash !== undefined && !CANONICAL_HARNESS_DIGEST.test(expectedAnswerKeysHash)) {
    throw new Error("--answer-keys-hash must be a 64-hex SHA-256 digest");
  }
  const rest = arm.slice(PI.length);
  if (rest.startsWith("tree:")) {
    const treeArm = await exportedTreeArm(
      name,
      rest.slice("tree:".length),
      place,
      expectedAnswerKeysHash,
      blind,
    );
    if (values.harness !== undefined && values.harness !== treeArm.harness) {
      throw new Error(
        blind
          ? `${name}: requested harness disagrees with exported tree`
          : `--harness '${values.harness}' disagrees with pi:tree: harness '${treeArm.harness}'`,
      );
    }
    return treeArm;
  }
  const [from, inlineHarness] = splitPiArm(rest);
  return await exportedArm(name, from, {
    harness: inlineHarness ?? values.harness,
    out,
    place,
    expectedAnswerKeysHash,
    blind,
  });
}

function shimSpendSince(log: string, from: number): { readonly usd: number; readonly count: number } | null {
  if (!existsSync(log)) return { usd: 0, count: 0 };
  let sum = 0;
  let matched = 0;
  for (const line of readFileSync(log, "utf8")
    .split("\n")
    .filter((each) => each.trim() !== "")) {
    let row: JsonValue;
    try {
      row = capturedJsonParse(line);
    } catch {
      return null;
    }
    const [at, usd] = [field(row, "t"), field(row, "usage", "total_cost_usd")];
    if (!isNumber(at) || !Number.isFinite(at)) return null;
    if (at >= from) {
      if (!isNumber(usd) || !Number.isFinite(usd) || usd < 0) return null;
      sum += usd;
      matched += 1;
    }
  }
  return { usd: sum, count: matched };
}

const hasDirEntries = (dir: string): boolean =>
  statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true && readdirSync(dir).length > 0;

function reconcileBudgetedJudgeSpend(args: {
  readonly receipt: JsonValue;
  readonly shimInfo: { readonly usd: number; readonly count: number } | null;
  readonly deliveredFiles: boolean;
  readonly code: number;
}): { readonly code: number; readonly usd: number | null; readonly unknownSpend: boolean } {
  const { receipt, shimInfo, deliveredFiles } = args;
  let { code } = args;
  const receiptObj = asRecord(receipt);
  const dispatched =
    isNumber(receiptObj?.dispatched) && Number.isInteger(receiptObj.dispatched) && receiptObj.dispatched >= 0
      ? receiptObj.dispatched
      : null;
  const logged =
    isNumber(receiptObj?.logged) && Number.isInteger(receiptObj.logged) && receiptObj.logged >= 0
      ? receiptObj.logged
      : null;
  const receiptUsd =
    isNumber(receiptObj?.usd) && Number.isFinite(receiptObj.usd) && receiptObj.usd >= 0
      ? receiptObj.usd
      : null;
  const cleanZeroRefusal =
    dispatched === 0 && logged === 0 && receiptUsd === 0 && shimInfo?.count === 0 && shimInfo.usd === 0;
  if (cleanZeroRefusal) {
    return { code: deliveredFiles && code === 0 ? 1 : code, usd: 0, unknownSpend: false };
  }
  const reconciled =
    dispatched !== null &&
    logged !== null &&
    receiptUsd !== null &&
    shimInfo !== null &&
    logged >= dispatched &&
    shimInfo.count === logged &&
    Math.abs(shimInfo.usd - receiptUsd) <= 1e-6 &&
    (!deliveredFiles || logged > 0);
  if (!reconciled) {
    if (code === 0) code = 1;
    return { code, usd: null, unknownSpend: true };
  }
  return { code, usd: Math.max(shimInfo.usd, receiptUsd), unknownSpend: false };
}

function stageVerifiedEvalSnapshot(
  jb: string,
  expectedJudgeHash: string | null | undefined,
): {
  readonly snapRoot: string;
  readonly judgePy: string;
  readonly judgeHash: string;
  readonly cleanup: () => void;
} {
  const liveEvalDir = join(jb, "eval");
  const liveHash = judgeHashOf(jb);
  if (liveHash === null) {
    throw new Error(`${liveEvalDir}: missing evaluator directory or judge.py`);
  }
  if (isString(expectedJudgeHash) && liveHash !== expectedJudgeHash) {
    throw new Error(`${liveEvalDir}: judge evaluator source changed before dispatch`);
  }
  const snapRoot = mkdtempSync(join(tmpdir(), "ana-eval-snap-"));
  const snapEvalDir = join(snapRoot, "eval");
  const dirModes: { readonly dst: string; readonly mode: number }[] = [];
  const copyClean = (src: string, dst: string, relPrefix: string): void => {
    const srcStat = lstatSync(src);
    if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
      throw new Error(`${src}: evaluator directory must not contain symbolic links`);
    }
    mkdirSync(dst, { recursive: true });
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      const rel = relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
      if (isEvalExcludedPath(rel)) continue;
      const srcPath = join(src, entry.name);
      const dstPath = join(dst, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`${srcPath}: evaluator tree must not contain symbolic links`);
      }
      if (entry.isDirectory()) copyClean(srcPath, dstPath, rel);
      else if (entry.isFile()) cpSync(srcPath, dstPath, { verbatimSymlinks: true });
      else throw new Error(`${srcPath}: evaluator tree must contain only regular files and directories`);
    }
    dirModes.push({ dst, mode: srcStat.mode & 0o777 });
  };
  const cleanup = (): void => {
    for (const { dst } of dirModes.toReversed()) {
      try {
        chmodSync(dst, 0o700);
      } catch {
        // best-effort chmod before cleanup
      }
    }
    rmSync(snapRoot, { recursive: true, force: true });
  };
  try {
    copyClean(liveEvalDir, snapEvalDir, "");
    for (const { dst, mode } of dirModes) chmodSync(dst, mode);
    const snapHash = hashEvalTree(snapEvalDir);
    if (snapHash === null || snapHash !== liveHash) {
      throw new Error(`${liveEvalDir}: evaluator snapshot changed while staging`);
    }
    return { snapRoot, judgePy: join(snapEvalDir, "judge.py"), judgeHash: snapHash, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function runJudgeFresh(
  jb: string,
  paths: {
    readonly output: string;
    readonly rubrics: string;
    readonly details: string;
    readonly effectiveCap: number;
    readonly expectedOutputDigest: string;
    readonly expectedRubricHash: string;
  },
  place: {
    readonly out: string;
    readonly store: string;
    readonly armName: string;
    readonly task: string;
    readonly evalLabel: string;
    readonly expectedJudgeHash?: string | null | undefined;
    readonly claimAllowance?:
      | (() => { readonly allowance: number; readonly restore: () => void })
      | undefined;
    readonly onDispatch?: (() => void) | undefined;
    readonly onSpendReconciled?: (() => void) | undefined;
  },
  how: Judging,
): Promise<{
  readonly code: number;
  readonly usd: number | null;
  readonly unknownSpend: boolean;
  readonly judgeHash: string | null;
  readonly cut: { file: string; chars: number }[] | null;
  readonly evaluatorFault?: string | undefined;
}> {
  const { effectiveCap, expectedOutputDigest } = paths;
  const { apiBase, shimLog } = how;
  assertContainedStorePath(place.out, dirname(paths.details), { createDir: true });
  for (const logPath of [`${paths.details}.log`, `${paths.details}.stderr`]) {
    assertContainedStorePath(place.out, logPath, { leafKind: "file", allowMissingLeaf: true });
  }
  return await withJudgeLogLock(shimLog, async () => {
    let staged: {
      readonly snapRoot: string;
      readonly judgePy: string;
      readonly judgeHash: string;
      readonly cleanup: () => void;
    };
    try {
      staged = stageVerifiedEvalSnapshot(jb, place.expectedJudgeHash);
    } catch (error) {
      return {
        code: 1,
        usd: 0,
        unknownSpend: false,
        judgeHash: null,
        cut: null,
        evaluatorFault: errorMessage(error),
      };
    }
    let claim: { readonly allowance: number; readonly restore: () => void } | undefined;
    try {
      const outSnap = join(staged.snapRoot, "output");
      if (hasSymlinkInTree(paths.output)) {
        return {
          code: 1,
          usd: 0,
          unknownSpend: false,
          judgeHash: staged.judgeHash,
          cut: null,
          evaluatorFault: `${paths.output}: deliverable contains a symlink; refusing to judge`,
        };
      }
      cpSync(paths.output, outSnap, { recursive: true, verbatimSymlinks: true });
      if (hashJsonValue(treeContent(outSnap)) !== expectedOutputDigest) {
        return {
          code: 1,
          usd: 0,
          unknownSpend: false,
          judgeHash: staged.judgeHash,
          cut: null,
          evaluatorFault: `${paths.output}: deliverable changed while staging for judgement`,
        };
      }
      const rubricsSnap = join(staged.snapRoot, "RUBRICS.json");
      if (!isRegularFileNoSymlink(paths.rubrics)) {
        return {
          code: 1,
          usd: 0,
          unknownSpend: false,
          judgeHash: staged.judgeHash,
          cut: null,
          evaluatorFault: `${paths.rubrics}: rubrics file is missing, symlinked, or non-regular`,
        };
      }
      copyFileSync(paths.rubrics, rubricsSnap);
      if (rubricHashOf(rubricsSnap) !== paths.expectedRubricHash) {
        return {
          code: 1,
          usd: 0,
          unknownSpend: false,
          judgeHash: staged.judgeHash,
          cut: null,
          evaluatorFault: `${paths.rubrics}: rubrics file changed while staging for judgement`,
        };
      }
      claim = place.claimAllowance?.();
      const remainingUsd = claim === undefined ? null : claim.allowance;
      if (remainingUsd !== null && remainingUsd <= 0) {
        return { code: 1, usd: 0, unknownSpend: false, judgeHash: staged.judgeHash, cut: null };
      }
      const from = Date.now() / 1000;
      const workers = remainingUsd !== null ? "1" : "8";
      const rubricCount = Math.max(1, rubricDefsOf(rubricsSnap)?.length ?? 1);
      const taskReserve = judgeReserveFor(place.task);
      const callReserve = Math.min(taskReserve, Math.max(5, (taskReserve / rubricCount) * 2));
      const flags = {
        "output-dir": outSnap,
        "rubrics-file": rubricsSnap,
        "details-file": paths.details,
        "judge-model": JUDGE.model,
        "api-base": apiBase,
        "max-workers": workers,
        "max-retries": "3",
        "timeout-per-rubric": "240",
        "evaluated-model": place.evalLabel,
      };
      const budgetGuarded = remainingUsd !== null && shimLog !== undefined;
      const receiptFile = budgetGuarded
        ? `${paths.details}.receipt-${String(runtimeProcess.pid)}.json`
        : null;
      if (receiptFile !== null) rmSync(receiptFile, { force: true });
      let code: number;
      let receipt: JsonValue = null;
      try {
        code = await inGroup(
          [
            join(jb, ".venv", "bin", "python"),
            "-c",
            JUDGE_DRIVER,
            staged.judgePy,
            String(effectiveCap),
            ...Object.entries(flags).flatMap(([k, v]) => [`--${k}`, v]),
          ],
          {
            cwd: staged.snapRoot,
            env: {
              ...envOf(SCRUB),
              JUDGE_API_KEY: runtimeProcess.env.JUDGE_API_KEY ?? "local-shim",
              JUDGE_REASONING_EFFORT: how.effort,
              ...(budgetGuarded && receiptFile !== null
                ? {
                    ANA_JUDGE_REMAINING_USD: remainingUsd.toFixed(6),
                    ANA_JUDGE_SHIM_LOG: shimLog,
                    ANA_JUDGE_WINDOW_START: String(from),
                    ANA_JUDGE_CALL_RESERVE_USD: callReserve.toFixed(4),
                    ANA_JUDGE_RECEIPT_FILE: receiptFile,
                  }
                : {}),
            },
            stdout: `${paths.details}.log`,
            stderr: `${paths.details}.stderr`,
            timeoutS: JUDGE.timeoutS,
            onSpawned: () => place.onDispatch?.(),
          },
        );
        if (receiptFile !== null && existsSync(receiptFile)) {
          try {
            receipt = readJson(receiptFile);
          } catch {
            receipt = null;
          }
        }
      } finally {
        if (receiptFile !== null) rmSync(receiptFile, { force: true });
      }
      if (existsSync(`${paths.details}.stderr`)) {
        appendFileSync(`${paths.details}.log`, readFileSync(`${paths.details}.stderr`));
        rmSync(`${paths.details}.stderr`);
      }
      const deliveredFiles = hasDirEntries(outSnap);
      const shimInfo = shimLog === undefined ? null : shimSpendSince(shimLog, from);
      const reconciled = budgetGuarded
        ? reconcileBudgetedJudgeSpend({ receipt, shimInfo, deliveredFiles, code })
        : {
            code,
            usd: shimInfo === null || (deliveredFiles && shimInfo.count === 0) ? null : shimInfo.usd,
            unknownSpend: false,
          };
      recordJudgeSpend(place.out, place.armName, place.task, reconciled.usd);
      if (!reconciled.unknownSpend) place.onSpendReconciled?.();
      const snapAfter = hashEvalTree(join(staged.snapRoot, "eval"));
      if (snapAfter !== staged.judgeHash) {
        return {
          ...reconciled,
          code: reconciled.code === 0 ? 1 : reconciled.code,
          judgeHash: staged.judgeHash,
          cut: null,
          evaluatorFault: "evaluator snapshot changed during judging",
        };
      }
      if (hashJsonValue(treeContent(outSnap)) !== expectedOutputDigest) {
        return {
          ...reconciled,
          code: reconciled.code === 0 ? 1 : reconciled.code,
          judgeHash: staged.judgeHash,
          cut: null,
          evaluatorFault: "deliverable snapshot changed during judging",
        };
      }
      if (rubricHashOf(rubricsSnap) !== paths.expectedRubricHash) {
        return {
          ...reconciled,
          code: reconciled.code === 0 ? 1 : reconciled.code,
          judgeHash: staged.judgeHash,
          cut: null,
          evaluatorFault: "rubrics snapshot changed during judging",
        };
      }
      const cut = cutOf(staged.snapRoot, outSnap, effectiveCap, join(jb, ".venv", "bin", "python"));
      return { ...reconciled, judgeHash: staged.judgeHash, cut };
    } finally {
      try {
        claim?.restore();
      } finally {
        staged.cleanup();
      }
    }
  });
}

let atomicSeq = 0;

function writeRegularAtomic(target: string, content: string): void {
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (st !== undefined && (st.isSymbolicLink() || !st.isFile())) {
    throw new Error(`${target}: refusing to write through symlink or non-regular file`);
  }
  const part = `${target}.part-${String(runtimeProcess.pid)}-${String(++atomicSeq)}`;
  writeFileSync(part, content, { flag: "wx" });
  renameSync(part, target);
}

function deterministicZeroDetailsText(
  parsedRubrics: readonly JsonObject[],
  terminalFailureResult: string,
): string {
  const zeroRubrics = parsedRubrics.map((rec, index) => {
    const weight = isNumber(rec.weight) && Number.isFinite(rec.weight) && rec.weight >= 0 ? rec.weight : 0;
    const critCount = Array.isArray(rec.criteria) ? rec.criteria.length : 1;
    return {
      index,
      weight,
      result: {
        score: 0,
        criteria_passed: 0,
        criteria_count: Math.max(1, critCount),
        overall_reasoning: `No deliverable produced (${terminalFailureResult}).`,
      },
    };
  });
  const maxScore = zeroRubrics.reduce((sum, row) => sum + row.weight, 0);
  const zeroDetails: JsonObject = {
    total_score: 0,
    max_score: maxScore,
    passed_count: 0,
    total_count: zeroRubrics.length,
    rubrics: zeroRubrics,
  };
  return `${capturedJsonStringify(zeroDetails, null, 2)}\n`;
}

function verifiedCachedJudge(args: {
  readonly details: string;
  readonly metaFile: string;
  readonly outputDigest: string | null;
  readonly terminalUndelivered: boolean;
  readonly terminalFailureResult: string | undefined;
  readonly rubricHash: string;
  readonly expectedJudgeHash?: string | null | undefined;
  readonly effort: string;
  readonly effectiveCap: number;
  readonly out: string;
  readonly armName: string;
  readonly task: string;
  readonly peeked?: readonly string[] | undefined;
}): { readonly usd: number | null; readonly cut: readonly CutEntry[] | null } {
  const {
    details,
    metaFile,
    outputDigest,
    terminalUndelivered,
    terminalFailureResult,
    rubricHash,
    expectedJudgeHash,
    effort,
    effectiveCap,
    out,
    armName,
    task,
    peeked,
  } = args;
  if (!isRegularFileNoSymlink(details) || !isRegularFileNoSymlink(metaFile)) {
    throw new Error(
      `${details}: cached judgement metadata is missing, symlinked, or non-regular; remove ${dirname(details)} or pick a new --name`,
    );
  }
  const meta = readJson(metaFile);
  const judgeHashMatches =
    !isString(expectedJudgeHash) || meta === null || !isRecord(meta) || meta.judgeHash === expectedJudgeHash;
  const metaCutValid = isRecord(meta) && "cut" in meta && (meta.cut === null || isCutList(meta.cut));
  if (
    !isRecord(meta) ||
    meta.outputDigest !== outputDigest ||
    (terminalUndelivered && meta.terminalOutcome !== terminalFailureResult) ||
    (!terminalUndelivered && meta.terminalOutcome !== undefined && meta.terminalOutcome !== null) ||
    meta.rubricHash !== rubricHash ||
    !judgeHashMatches ||
    meta.effort !== effort ||
    meta.cap !== effectiveCap ||
    !isString(meta.detailsDigest) ||
    sha256OfFile(details) !== meta.detailsDigest ||
    !metaCutValid ||
    (peeked !== undefined && !metaPeekedMatches({ peeked: [...peeked] }, meta, true))
  ) {
    throw new Error(
      `${details}: cached judgement metadata is missing or mismatches current output, rubrics, evaluator, effort, cap, or details; remove ${dirname(details)} or pick a new --name`,
    );
  }
  const usd =
    isNumber(meta.usd) && Number.isFinite(meta.usd)
      ? meta.usd
      : meta.usd === null
        ? null
        : recordedJudgeSpend(out, armName, task);
  const cut = meta.cut === null ? null : isCutList(meta.cut) ? meta.cut : null;
  return { usd, cut };
}

function resolveSafeJudgePaths(
  out: string,
  store: string,
  task: string,
  evalLabel: string,
): { readonly evalDir: string; readonly details: string; readonly metaFile: string } {
  const evalDir = join(store, task, "eval_result", `eval_${evalLabel}`);
  assertContainedStorePath(out, evalDir);
  const resolvedDetails = resolveJudgeDetailsFile(evalDir, true);
  if (resolvedDetails === AMBIGUOUS_JUDGE_DETAILS) {
    throw new Error(`${evalDir}: competing or symlinked judge detail files; refusing to judge`);
  }
  const details = resolvedDetails ?? join(evalDir, JUDGE_DETAILS_FILE);
  const metaFile = join(evalDir, JUDGE_META_FILE);
  for (const checkPath of [details, metaFile]) {
    assertContainedStorePath(out, checkPath, { leafKind: "file", allowMissingLeaf: true });
  }
  return { evalDir, details, metaFile };
}

/** judge.py on one rollout's output, unless its details are on record; why, where it judged nothing. */
async function judge(
  jb: string,
  place: {
    out: string;
    armName: string;
    store: string;
    task: string;
    label: string;
    evalLabel: string;
    expectedRubricHash?: string | undefined;
    expectedJudgeHash?: string | null | undefined;
    terminalFailureResult?: string | undefined;
    peeked?: readonly string[] | undefined;
    claimAllowance?: (() => { readonly allowance: number; readonly restore: () => void }) | undefined;
    onDispatch?: (() => void) | undefined;
    onSpendReconciled?: (() => void) | undefined;
  },
  how: Judging,
): Promise<
  | {
      details: JsonObject;
      usd: number | null;
      rubricHash: string;
      detailsFile: string;
      cut: readonly CutEntry[] | null;
    }
  | string
> {
  const { cap } = how;
  const rubrics = how.rubrics ?? join(jb, "dataset", "main", place.task, "RUBRICS.json");
  const parsedRubrics = existsSync(rubrics) ? parseRubricSource(rubrics) : null;
  const expectedRubrics =
    parsedRubrics === null
      ? null
      : parsedRubrics.map((rec) => (isNumber(rec.weight) ? { weight: rec.weight } : {}));
  const rubricDefHashes = parsedRubrics === null ? undefined : parsedRubrics.map((rec) => hashJsonValue(rec));
  const output = join(place.store, place.task, OUTPUT, place.label);
  if (existsSync(output) && hasSymlinkInTree(output)) {
    throw new Error(`${output}: deliverable contains a symlink; refusing to judge`);
  }
  const { details, metaFile } = resolveSafeJudgePaths(place.out, place.store, place.task, place.evalLabel);
  const rubricHash = rubricHashOf(rubrics);
  if (place.expectedRubricHash !== undefined && rubricHash !== place.expectedRubricHash) {
    return `${rubrics}: rubrics file changed since preflight`;
  }
  const effectiveCap = cap ?? MAX_CHARS_PER_FILE;
  let usd: number | null;
  let usedJudgeHash: string | null = place.expectedJudgeHash ?? null;
  let ranFresh = false;
  let snapCut: readonly CutEntry[] | null = null;
  if (place.terminalFailureResult !== undefined && !isAbsentOrEmptyRealDir(output)) {
    throw new Error(`${output}: undelivered terminal rollout conflicts with existing workspace artefact`);
  }
  const terminalUndelivered = place.terminalFailureResult !== undefined && isAbsentOrEmptyRealDir(output);
  let outputDigest: string | null = terminalUndelivered
    ? null
    : existsSync(output)
      ? hashJsonValue(treeContent(output))
      : null;
  const detailsStat = lstatSync(details, { throwIfNoEntry: false });
  const expectedZeroText =
    terminalUndelivered && parsedRubrics !== null && place.terminalFailureResult !== undefined
      ? deterministicZeroDetailsText(parsedRubrics, place.terminalFailureResult)
      : null;
  const recoverableZero =
    expectedZeroText !== null &&
    detailsStat?.isFile() === true &&
    !detailsStat.isSymbolicLink() &&
    !existsSync(metaFile) &&
    readFileSync(details, "utf8") === expectedZeroText;
  if (detailsStat === undefined || detailsStat.size === 0 || recoverableZero) {
    ranFresh = true;
    assertContainedStorePath(place.out, dirname(details), { createDir: true });
    if (expectedZeroText !== null) {
      if (!recoverableZero) writeRegularAtomic(details, expectedZeroText);
      usd = 0;
      recordJudgeSpend(place.out, place.armName, place.task, 0);
    } else {
      mkdirSync(output, { recursive: true });
      outputDigest = hashJsonValue(treeContent(output));
      const ran = await runJudgeFresh(
        jb,
        {
          output,
          rubrics,
          details,
          effectiveCap,
          expectedOutputDigest: outputDigest,
          expectedRubricHash: rubricHash,
        },
        place,
        how,
      );
      usd = ran.usd;
      usedJudgeHash = ran.judgeHash ?? usedJudgeHash;
      snapCut = ran.cut;
      if (ran.evaluatorFault !== undefined) {
        if (isRegularFileNoSymlink(details)) renameSync(details, `${details}.judge_failed`);
        rmSync(metaFile, { force: true });
        return ran.evaluatorFault;
      }
      if (rubricHashOf(rubrics) !== rubricHash) {
        if (isRegularFileNoSymlink(details)) renameSync(details, `${details}.judge_failed`);
        rmSync(metaFile, { force: true });
        return `${rubrics}: rubrics file changed during judging`;
      }
      if (ran.unknownSpend) {
        if (isRegularFileNoSymlink(details)) renameSync(details, `${details}.unaccounted_spend`);
        rmSync(metaFile, { force: true });
        return "judge finished with unknown expenditure (check --judge-log); refusing to record under --max-usd";
      }
      if (ran.code !== 0) {
        if (isRegularFileNoSymlink(details)) renameSync(details, `${details}.judge_failed`);
        rmSync(metaFile, { force: true });
        return `judge.py exited ${String(ran.code)}; see ${details}.log`;
      }
    }
  } else {
    const cached = verifiedCachedJudge({
      details,
      metaFile,
      outputDigest,
      terminalUndelivered,
      terminalFailureResult: place.terminalFailureResult,
      rubricHash,
      expectedJudgeHash: place.expectedJudgeHash,
      effort: how.effort,
      effectiveCap,
      out: place.out,
      armName: place.armName,
      task: place.task,
      peeked: place.peeked,
    });
    usd = cached.usd;
    snapCut = cached.cut;
  }
  if (!isRegularFileNoSymlink(details)) {
    throw new Error(`${details}: judgement file is missing, symlinked, or non-regular`);
  }
  let got: JsonValue;
  try {
    got = readJson(details);
  } catch {
    got = null;
  }
  if (!isRecord(got)) {
    if (isRegularFileNoSymlink(details)) renameSync(details, `${details}.judge_failed`);
    rmSync(metaFile, { force: true });
    return `${details} holds no judgement`;
  }
  const why = judgeRecordFault(got, expectedRubrics);
  if (why === null) {
    if (ranFresh) {
      const detailsDigest = sha256OfFile(details);
      writeRegularAtomic(
        metaFile,
        `${capturedJsonStringify(
          {
            outputDigest,
            ...(terminalUndelivered ? { terminalOutcome: place.terminalFailureResult } : {}),
            rubricHash,
            ...keyIfNotNull("judgeHash", usedJudgeHash),
            ...keyIfDefined("rubricDefHashes", rubricDefHashes),
            effort: how.effort,
            cap: effectiveCap,
            detailsDigest,
            usd,
            peeked: place.peeked === undefined ? [] : [...place.peeked].toSorted(),
            cut: terminalUndelivered ? [] : snapCut,
          },
          null,
          2,
        )}\n`,
      );
    }
    return {
      details: got,
      usd,
      rubricHash,
      detailsFile: details,
      cut: terminalUndelivered ? [] : snapCut,
    };
  }
  if (isRegularFileNoSymlink(details)) renameSync(details, `${details}.judge_failed`);
  rmSync(metaFile, { force: true });
  return why;
}

function assertHeldoutHarnessIntegrity(out: string, prevTask: string): void {
  const prevDir = join(out, "adapt", NAMESPACE, keyOf(prevTask));
  const summaryPath = join(prevDir, "summary.json");
  const harnessDir = join(prevDir, "harnesses", "agg1");
  assertContainedStorePath(out, summaryPath, { leafKind: "file" });
  assertContainedStorePath(out, harnessDir);
  if (hasSymlinkInTree(harnessDir)) {
    throw new Error(`${harnessDir}: heldout harness contains a symlink; refusing to run`);
  }
  const summary = asRecord(readJson(summaryPath));
  const agg = asRecord(asRecord(summary?.selections)?.agg);
  const recorded = asString(agg?.harness_fingerprint);
  if (recorded === null || recorded === "") {
    throw new Error(`${summaryPath}: missing heldout harness_fingerprint`);
  }
  if (sweepHarnessFingerprint(harnessDir) !== recorded) {
    throw new Error(`${harnessDir}: heldout harness fingerprint disagrees with ${summaryPath}`);
  }
}

async function checkScoreInputs(
  jb: string,
  out: string,
  store: string,
  input: {
    readonly arm: Arm;
    readonly tasks: readonly string[];
    readonly pi: boolean;
    readonly claude: Claude;
    readonly blind: boolean;
  },
): Promise<string> {
  const { arm, tasks, pi, claude, blind } = input;
  const python = join(jb, ".venv", "bin", "python");
  for (const need of [python, join(jb, "eval", "judge.py")]) {
    if (!existsSync(need)) {
      throw new Error(`${need} is missing: the judge runs as the pilot ran it or not at all`);
    }
  }
  for (const task of tasks) {
    const tree = arm.tree(task);
    const needs = [
      join(jb, "dataset", "main", task, "task_folder", "TASK_INSTRUCTIONS.txt"),
      join(jb, "dataset", "main", task, "RUBRICS.json"),
      tree === null ? join(store, task, OUTPUT, arm.label(task)) : join(tree, pi ? HARNESS_DIR : "CLAUDE.md"),
    ];
    const missing = needs.find((need) => !existsSync(need));
    if (missing !== undefined) throw new Error(`${task}: ${missing} is missing`);
    arm.verifyTree?.(task);
  }
  const forbiddenParents = [
    jb,
    store,
    join(out, "judged"),
    join(out, "judged-meta"),
    join(out, "comparisons"),
  ].filter(existsSync);
  for (const tree of pi ? new Set(tasks.flatMap((task) => arm.tree(task) ?? [])) : []) {
    const harnessDir = join(tree, HARNESS_DIR);
    assertExactHarnessEntries(harnessDir);
    const realHarness = realpathSync(harnessDir);
    assertDisjointFromDenyRoots(realHarness, [out, jb, store], harnessDir);
    for (const parent of forbiddenParents) {
      if (containsPath(realHarness, realpathSync(parent))) {
        throw new Error(`${harnessDir}: exported harness cannot sit inside protected root ${parent}`);
      }
    }
    const own = await ownPython(tree, claude.env, [out, jb, store]);
    if (own !== null && !blind) console.log(`  tree ${basename(tree)}: ${own}`);
  }
  return python;
}

const rolloutMetaPath = (store: string, task: string, label: string): string =>
  join(store, task, OUTPUT, `${label}.rollout.json`);

const pendingRolloutMetaPath = (store: string, task: string, label: string): string =>
  join(store, task, OUTPUT, `${label}.rollout.pending.json`);

function traceDigestOf(
  out: string,
  store: string,
  task: string,
  label: string,
): {
  readonly count: number;
  readonly nonEmpty: boolean;
  readonly files: readonly string[];
  readonly digest: string;
} {
  const traj = join(store, task, "model_traj", label);
  assertContainedStorePath(out, traj, { allowMissingLeaf: true });
  const files = existsSync(traj) ? readdirSync(traj).toSorted() : [];
  let nonEmpty = false;
  const entries: [string, string][] = [];
  for (const name of files) {
    const full = join(traj, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`${task} (${label}): trajectory entry '${name}' is a symlink or non-file`);
    }
    if (st.size > 0) nonEmpty = true;
    entries.push([name, sha256OfFile(full)]);
  }
  return {
    count: files.length,
    nonEmpty,
    files,
    digest: hashJsonValue(entries),
  };
}

function assertRolloutLogMatchesHandoff(
  store: string,
  task: string,
  label: string,
  handoff: {
    readonly logFileName: string;
    readonly logDigest: string;
    readonly preTerminalLogDigest?: unknown;
    readonly priorLogDigests?: unknown;
    readonly delivered: boolean;
    readonly expectedResult?: unknown;
    readonly traceFiles: readonly string[];
  },
): void {
  const {
    logFileName,
    logDigest,
    preTerminalLogDigest,
    priorLogDigests,
    delivered,
    expectedResult,
    traceFiles,
  } = handoff;
  const prefix = `hevo_${task.replace("/", "_")}_${label}_`;
  if (
    logFileName.includes("/") ||
    logFileName.includes("\\") ||
    !logFileName.startsWith(prefix) ||
    !ROLLOUT_LOG_SUFFIX_RE.test(logFileName.slice(prefix.length))
  ) {
    throw new Error(`${task} (${label}): rollout handoff references invalid log '${logFileName}'`);
  }
  const logDir = join(store, ".harness2-logs");
  const full = join(logDir, logFileName);
  if (!existsSync(full)) {
    throw new Error(`${task} (${label}): rollout handoff log ${logFileName} is missing`);
  }
  const raw = readFileSync(full, "utf8");
  const actualDigest = sha256OfFile(full);
  if (!matchesRolloutLogDigest(raw, actualDigest, logDigest, preTerminalLogDigest)) {
    throw new Error(
      `${task} (${label}): rollout handoff log ${logFileName} digest disagrees with .rollout.json`,
    );
  }
  const priorTargets: string[] = [];
  if (isRecord(priorLogDigests)) {
    for (const [priorName, priorDigest] of Object.entries(priorLogDigests)) {
      const priorPath = join(logDir, priorName);
      if (
        !isString(priorDigest) ||
        !CANONICAL_HARNESS_DIGEST.test(priorDigest) ||
        !existsSync(priorPath) ||
        sha256OfFile(priorPath) !== priorDigest
      ) {
        throw new Error(`${task} (${label}): prior rollout log ${priorName} is missing or modified`);
      }
      const priorParsed = parseRolloutLogText(readFileSync(priorPath, "utf8"));
      for (const target of priorParsed.runTargets) priorTargets.push(target);
    }
  }
  const logs = readdirSync(logDir)
    .filter((name) => name.startsWith(prefix) && ROLLOUT_LOG_SUFFIX_RE.test(name.slice(prefix.length)))
    .toSorted();
  if (logs.at(-1) !== logFileName) {
    throw new Error(`${task} (${label}): rollout handoff log ${logFileName} is not the latest rollout log`);
  }
  const parsed = parseRolloutLogText(raw);
  const finalAttempt = parsed.attempts.at(-1);
  const effectiveResult = delivered
    ? (finalAttempt?.result ?? null)
    : (parsed.attempts.toReversed().find((attempt) => isTerminalSolverOutcome(attempt.result))?.result ??
      null);
  const terminalOk = parsed.hasTerminal
    ? delivered
      ? /^\[[\d:]+\] output -> /mu.test(raw)
      : /^\[[\d:]+\] NO OUTPUT for /mu.test(raw)
    : isString(preTerminalLogDigest) && actualDigest === preTerminalLogDigest;
  if (
    parsed.hadMalformedOrUnknown ||
    parsed.hadUnknownAttempt ||
    parsed.hasOpenAttempt ||
    !terminalOk ||
    effectiveResult === null ||
    !isTerminalSolverOutcome(effectiveResult) ||
    (isString(expectedResult) && effectiveResult !== expectedResult)
  ) {
    throw new Error(
      `${task} (${label}): rollout handoff log ${logFileName} has incomplete or malformed accounting`,
    );
  }
  const expectedTraces = [...new Set([...priorTargets, ...parsed.runTargets])].toSorted();
  const actualTraces = [...traceFiles].toSorted();
  if (
    expectedTraces.length !== actualTraces.length ||
    expectedTraces.some((target, idx) => target !== actualTraces[idx])
  ) {
    throw new Error(
      `${task} (${label}): trajectories disagree with rollout log ${logFileName} attempt targets`,
    );
  }
}

function recoverPendingHandoff(
  store: string,
  task: string,
  label: string,
  expected: RolloutBinding,
): boolean {
  const metaPath = rolloutMetaPath(store, task, label);
  const pendingPath = pendingRolloutMetaPath(store, task, label);
  if (existsSync(metaPath) || !isRegularFileNoSymlink(pendingPath)) return false;
  let pending: JsonValue;
  try {
    pending = readJson(pendingPath);
  } catch {
    return false;
  }
  if (!isRecord(pending) || pending.delivered !== true || !isString(pending.outputDigest)) return false;
  const outputDir = join(store, task, OUTPUT, label);
  const outputStat = lstatSync(outputDir, { throwIfNoEntry: false });
  let promoteFrom: string | null = null;
  let checkDir: string;
  if (outputStat !== undefined) {
    if (!hasDirEntries(outputDir) || hasSymlinkInTree(outputDir)) return false;
    checkDir = outputDir;
  } else if (
    isString(pending.stageDir) &&
    !pending.stageDir.includes("/") &&
    !pending.stageDir.includes("\\") &&
    pending.stageDir.startsWith(`${label}.part-`)
  ) {
    const stagePath = join(dirname(outputDir), pending.stageDir);
    if (!hasDirEntries(stagePath) || hasSymlinkInTree(stagePath)) return false;
    promoteFrom = stagePath;
    checkDir = stagePath;
  } else {
    return false;
  }
  if (hashJsonValue(treeContent(checkDir)) !== pending.outputDigest) return false;
  const trace = traceDigestOf(dirname(store), store, task, label);
  if (pending.traceCount !== trace.count || pending.traceDigest !== trace.digest) return false;
  if (
    pending.task !== task ||
    pending.label !== label ||
    pending.arm !== expected.arm ||
    pending.harness !== expected.harness ||
    pending.condition !== expected.condition ||
    (expected.inputDigest !== undefined && pending.inputDigest !== expected.inputDigest) ||
    !isString(pending.logFile) ||
    !isString(pending.logDigest)
  ) {
    return false;
  }
  try {
    assertRolloutLogMatchesHandoff(store, task, label, {
      logFileName: pending.logFile,
      logDigest: pending.logDigest,
      preTerminalLogDigest: pending.preTerminalLogDigest,
      priorLogDigests: pending.priorLogDigests,
      delivered: true,
      expectedResult: pending.result,
      traceFiles: trace.files,
    });
  } catch {
    return false;
  }
  if (promoteFrom !== null) renameSync(promoteFrom, outputDir);
  renameSync(pendingPath, metaPath);
  return true;
}

function assertRolloutHandoff(
  out: string,
  store: string,
  task: string,
  label: string,
  check: {
    readonly output: string;
    readonly requireHandoff: boolean;
    readonly expected: RolloutBinding;
  },
): {
  readonly count: number;
  readonly nonEmpty: boolean;
  readonly digest: string;
  readonly terminalOutcome: string | undefined;
} {
  const { output, requireHandoff, expected } = check;
  const metaPath = rolloutMetaPath(store, task, label);
  const trace = traceDigestOf(out, store, task, label);
  if (!existsSync(metaPath)) {
    if (requireHandoff) {
      throw new Error(
        `${task} (${label}): rollout handoff metadata is missing; refusing to judge unverified deliverable`,
      );
    }
    return { ...trace, terminalOutcome: undefined };
  }
  const meta = readJson(metaPath);
  if (!isRecord(meta)) {
    throw new Error(`${task} (${label}): corrupt rollout handoff metadata`);
  }
  const delivered = meta.delivered !== false;
  if (delivered) {
    if (
      !isString(meta.outputDigest) ||
      !existsSync(output) ||
      hasSymlinkInTree(output) ||
      hashJsonValue(treeContent(output)) !== meta.outputDigest ||
      meta.traceCount !== trace.count ||
      meta.traceDigest !== trace.digest
    ) {
      throw new Error(`${task} (${label}): deliverable or trajectory changed after solve phase`);
    }
  } else {
    if (
      meta.outputDigest !== null ||
      !isTerminalSolverOutcome(meta.result) ||
      !isAbsentOrEmptyRealDir(output) ||
      meta.traceCount !== trace.count ||
      meta.traceDigest !== trace.digest
    ) {
      throw new Error(
        `${task} (${label}): undelivered terminal rollout metadata disagrees with workspace state`,
      );
    }
  }
  if (requireHandoff) {
    const filesMatch =
      Array.isArray(meta.traceFiles) &&
      meta.traceFiles.length === trace.files.length &&
      meta.traceFiles.every((entry, idx) => entry === trace.files[idx]);
    const portableMismatch =
      expected.portableHarness !== undefined &&
      ((isString(meta.portableHarness) && meta.portableHarness !== expected.portableHarness) ||
        (!isString(meta.portableHarness) && expected.portableHarness !== expected.harness));
    if (
      meta.task !== task ||
      meta.label !== label ||
      meta.arm !== expected.arm ||
      meta.harness !== expected.harness ||
      portableMismatch ||
      meta.condition !== expected.condition ||
      (expected.inputDigest !== undefined && meta.inputDigest !== expected.inputDigest) ||
      !filesMatch ||
      !isString(meta.logFile) ||
      !isString(meta.logDigest)
    ) {
      throw new Error(
        `${task} (${label}): rollout handoff identity (task, arm, harness, condition, inputs, or log) mismatches`,
      );
    }
    assertRolloutLogMatchesHandoff(store, task, label, {
      logFileName: meta.logFile,
      logDigest: meta.logDigest,
      preTerminalLogDigest: meta.preTerminalLogDigest,
      priorLogDigests: meta.priorLogDigests,
      delivered,
      expectedResult: meta.result,
      traceFiles: trace.files,
    });
  }
  return {
    ...trace,
    terminalOutcome: !delivered && isString(meta.result) ? meta.result : undefined,
  };
}

async function judgeTask(
  task: string,
  ctx: ScoreContext,
  callbacks?: { readonly onDispatch?: () => void; readonly onSpendReconciled?: () => void },
): Promise<boolean> {
  const { jb, out, store, judged, arm, pi, how, needles } = ctx;
  const [label, evalLabel] = [arm.label(task), arm.evalLabel(task)];
  const output = join(store, task, OUTPUT, label);
  const traceInfo = assertRolloutHandoff(out, store, task, label, {
    output,
    requireHandoff: arm.tree(task) !== null,
    expected: {
      arm: arm.name,
      harness: arm.harness,
      portableHarness: arm.portableDigest,
      condition: ctx.lockArgs.expectedCondition,
      inputDigest: ctx.lockArgs.inputHashes?.[task],
    },
  });
  const readVerifiedTraj = (): {
    readonly peeked: string[];
    readonly tracesCount: number;
    readonly nonEmpty: boolean;
  } => {
    const traj = join(store, task, "model_traj", label);
    assertContainedStorePath(out, traj, { allowMissingLeaf: true });
    const trajFiles = existsSync(traj) ? readdirSync(traj).toSorted() : [];
    const traces: string[] = [];
    const traceEntries: [string, string][] = [];
    let nonEmptyTrace = false;
    for (const name of trajFiles) {
      const full = join(traj, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`${task} (${label}): trajectory entry '${name}' is a symlink or non-file`);
      }
      const buf = readFileSync(full);
      if (buf.length > 0) nonEmptyTrace = true;
      traceEntries.push([name, sha256(buf)]);
      traces.push(buf.toString("utf8").toLowerCase());
    }
    if (hashJsonValue(traceEntries) !== traceInfo.digest) {
      throw new Error(`${task} (${label}): rollout trajectory changed during judgement; refusing to publish`);
    }
    return {
      peeked: needles.filter((needle) => traces.some((trace) => trace.includes(needle.toLowerCase()))),
      tracesCount: traces.length,
      nonEmpty: nonEmptyTrace,
    };
  };
  const preTraj = readVerifiedTraj();
  const claimAllowance =
    ctx.maxUsd === null
      ? undefined
      : () => claimJudgeAllowance(out, arm.name, ctx.peer, task, ctx.maxUsd ?? 0);
  const got = await judge(
    jb,
    {
      out,
      armName: arm.name,
      store,
      task,
      label,
      evalLabel,
      expectedRubricHash: ctx.lockArgs.rubricHashes[task],
      expectedJudgeHash: ctx.lockArgs.judgeHash,
      terminalFailureResult: traceInfo.terminalOutcome,
      peeked: preTraj.peeked,
      claimAllowance,
      onDispatch: callbacks?.onDispatch,
      onSpendReconciled: callbacks?.onSpendReconciled,
    },
    how,
  );
  if (isString(got)) {
    const msg = ctx.blind ? `${task}: not judged (blinded)` : `${task}: not judged (${got})`;
    console.log(msg);
    runtimeProcess.exitCode = 1;
    if (ctx.strictRefusal) throw new Error(msg);
    return false;
  }
  const delivered = hasDirEntries(output);
  const ledger = totalRecordedJudgeSpend(out, arm.name, task);
  const attemptUsd = !delivered && got.usd === null ? 0 : got.usd;
  const judgeUsd =
    ledger === null
      ? attemptUsd
      : !ledger.known
        ? null
        : attemptUsd === null
          ? ledger.total
          : Math.max(ledger.total, attemptUsd);
  const detailsPath = got.detailsFile;
  if (ctx.maxUsd !== null && judgeUsd === null) {
    if (existsSync(detailsPath)) renameSync(detailsPath, `${detailsPath}.unaccounted_spend`);
    rmSync(join(dirname(detailsPath), JUDGE_META_FILE), { force: true });
    const msg = ctx.blind
      ? `${task}: judge finished with unknown expenditure (blinded); refusing to record under --max-usd`
      : `${task}: judge finished with unknown expenditure (check --judge-log); refusing to record under --max-usd`;
    console.log(msg);
    runtimeProcess.exitCode = 1;
    if (ctx.strictRefusal) throw new Error(msg);
    return false;
  }
  if (ctx.maxUsd !== null) {
    const exceeded = spendOverrun(out, arm.name, ctx.peer, ctx.maxUsd);
    if (exceeded !== null) {
      if (existsSync(detailsPath)) renameSync(detailsPath, `${detailsPath}.budget_exceeded`);
      rmSync(join(dirname(detailsPath), JUDGE_META_FILE), { force: true });
      const msg = ctx.blind
        ? `${task}: recorded spend exceeded --max-usd (blinded); refusing to publish and stopping`
        : `${task}: recorded spend $${exceeded.toFixed(2)} exceeded --max-usd $${ctx.maxUsd.toFixed(2)}; refusing to publish and stopping`;
      console.log(msg);
      runtimeProcess.exitCode = 1;
      if (ctx.strictRefusal) throw new Error(msg);
      return true;
    }
  }
  const postTraj = readVerifiedTraj();
  if (arm.tree(task) !== null && delivered && (postTraj.tracesCount === 0 || !postTraj.nonEmpty)) {
    throw new Error(
      `${task} (${label}): rollout trajectory is missing or empty; refusing to record clean peeked=[]`,
    );
  }
  const log = rolloutLog(store, task, label);
  const solveUsd = log.hadUnknownAttempt ? null : log.usd;
  const [criteriaPassed, criteriaTotal] = criteriaFromRubrics(
    Array.isArray(got.details.rubrics) ? got.details.rubrics : got.details.details,
  );
  const record = {
    arm: arm.name,
    harness: arm.harness,
    ...keyIfDefined("portableHarness", arm.portableDigest),
    task,
    label,
    delivered,
    ...keyIfDefined("terminalOutcome", delivered ? undefined : traceInfo.terminalOutcome),
    points: got.details.total_score ?? null,
    total: got.details.max_score ?? null,
    passed: got.details.passed_count ?? null,
    rubrics: got.details.total_count ?? null,
    rubricHash: got.rubricHash,
    ...keyIfNotNull("criteriaPassed", criteriaPassed),
    ...keyIfNotNull("criteriaTotal", criteriaTotal),
    solveUsd,
    judgeUsd,
    seconds: log.seconds,
    attempts: log.attempts,
    build: arm.build(task),
    peeked: postTraj.peeked,
    cut: !delivered ? [] : got.cut,
    ...keyIfDefined("cap", how.cap),
    ...keysIf(pi, () => ({
      runtime: "pi-durable",
      ...(ctx.solve?.custom === true ? { solver: ctx.solve.solver, effort: ctx.solve.effort } : {}),
    })),
    ...keysIf(how.effort !== JUDGE.effort, () => ({ judgeEffort: how.effort })),
  };
  if (!delivered && (record.points !== 0 || (record.passed !== 0 && record.passed !== null))) {
    throw new Error(`${task} (${label}): undelivered terminal rollout cannot record non-zero score`);
  }
  assertContainedStorePath(out, judged, { createDir: true });
  const target = join(judged, `${keyOf(task)}.json`);
  writeRegularAtomic(target, `${capturedJsonStringify(record, null, 2)}\n`);
  console.log(
    ctx.blind
      ? `${task}: judged (blinded)`
      : `${task}: ${text(record.points)}/${text(record.total)}, ${solveUsd === null ? "unknown" : `$${solveUsd.toFixed(4)}`} solved`,
  );
  return false;
}

function removeStaleTaskArtefacts(
  out: string,
  store: string,
  task: string,
  label: string,
  details: string,
): void {
  const metaPath = rolloutMetaPath(store, task, label);
  assertContainedStorePath(out, dirname(details));
  assertContainedStorePath(out, dirname(metaPath));
  assertContainedStorePath(out, join(store, task, "model_traj"));
  for (const stale of [details, join(dirname(details), JUDGE_META_FILE), metaPath]) {
    assertContainedStorePath(out, stale, { leafKind: "file", allowMissingLeaf: true });
    rmSync(stale, { force: true });
  }
}

function assertSolveInputsUnchanged(task: string, tree: string | null, ctx: ScoreContext): void {
  const { arm, pi } = ctx;
  if (
    pi &&
    tree !== null &&
    arm.exportDigest !== undefined &&
    harnessExportDigest(join(tree, HARNESS_DIR)) !== arm.exportDigest
  ) {
    throw new Error(
      ctx.blind
        ? "exported harness changed after preflight; refusing to run"
        : `${tree}: exported harness changed after preflight; refusing to run`,
    );
  }
  if (
    !pi &&
    tree !== null &&
    CANONICAL_HARNESS_DIGEST.test(arm.harness) &&
    hashJsonValue(treeContent(tree)) !== arm.harness
  ) {
    throw new Error(
      ctx.blind
        ? "exported harness changed after preflight; refusing to run"
        : `${tree}: harness tree changed after preflight; refusing to run`,
    );
  }
  arm.verifyTree?.(task);
  const wantInput = ctx.lockArgs.inputHashes?.[task];
  if (wantInput !== undefined) {
    const curInput = hashJsonValue(treeContent(join(ctx.jb, "dataset", "main", task, "task_folder")));
    if (curInput !== wantInput) {
      throw new Error(`${task}: dataset task inputs changed after preflight; refusing to run`);
    }
  }
}

async function executeAndJudgeTask(
  item: {
    readonly task: string;
    readonly tree: string | null;
    readonly details: string;
    readonly needsSolve: boolean;
    readonly needsJudge: boolean;
    readonly markAbandon: () => void;
  },
  bench: ReturnType<typeof jobBench>,
  ctx: ScoreContext,
): Promise<boolean> {
  const { task, tree, details, needsSolve, needsJudge, markAbandon } = item;
  const { store, arm, maxUsd, solveOnly } = ctx;
  const label = arm.label(task);
  if (needsSolve) {
    assertSolveInputsUnchanged(task, tree, ctx);
    removeStaleTaskArtefacts(ctx.out, store, task, label, details);
    const totalAttemptsBefore = rolloutLog(store, task, label).totalAttempts;
    let execThrew = false;
    let dispatchCount = 0;
    let ledgerError: unknown = null;
    try {
      await bench.execute(task, tree, `${arm.name}/${task}`, () => {
        dispatchCount += 1;
      });
    } catch (error) {
      execThrew = true;
      if (!ctx.blind) console.log(`${task}: ${errorMessage(error)}`);
    } finally {
      try {
        recordRolloutLogs(ctx.out, arm.name, store, task, label);
      } catch (err) {
        ledgerError = err;
        if (dispatchCount > 0 && maxUsd !== null) markAbandon();
      }
    }
    if (ledgerError !== null) throw asError(ledgerError);
    if (execThrew && maxUsd !== null) {
      const checkLog = rolloutLog(store, task, label);
      if (
        checkLog.hadUnknownAttempt ||
        (dispatchCount > 0 && checkLog.totalAttempts < totalAttemptsBefore + dispatchCount)
      ) {
        markAbandon();
        const msg = `${task}: dispatched rollout threw before expenditure was reconciled; refusing to continue under --max-usd`;
        console.log(msg);
        runtimeProcess.exitCode = 1;
        if (ctx.strictRefusal) throw new Error(msg);
        return true;
      }
    }
  }
  const logAfter = tree === null ? null : rolloutLog(store, task, label);
  if (logAfter?.hadUnknownAttempt === true && maxUsd !== null) {
    markAbandon();
    const msg = `${task}: rollout logged an attempt with unknown expenditure; refusing to continue under --max-usd`;
    console.log(msg);
    runtimeProcess.exitCode = 1;
    if (ctx.strictRefusal) throw new Error(msg);
    return true;
  }
  if (logAfter !== null && !logAfter.ran) {
    let recoverableHandoff = false;
    if (!logAfter.hasTerminalLine && existsSync(rolloutMetaPath(store, task, label))) {
      assertRolloutHandoff(ctx.out, store, task, label, {
        output: join(store, task, OUTPUT, label),
        requireHandoff: true,
        expected: {
          arm: arm.name,
          harness: arm.harness,
          ...(arm.portableDigest === undefined ? {} : { portableHarness: arm.portableDigest }),
          condition: ctx.lockArgs.expectedCondition,
          ...(ctx.lockArgs.inputHashes?.[task] === undefined
            ? {}
            : { inputDigest: ctx.lockArgs.inputHashes[task] }),
        },
      });
      recoverableHandoff = true;
    }
    if (!recoverableHandoff) {
      const latestLog = rolloutLog(store, task, label);
      const solveBudgetSpent = ctx.solveBudgetUsd > 0 && latestLog.usd + 1e-6 >= 2 * ctx.solveBudgetUsd;
      const exhausted =
        latestLog.refusalAttempts >= MAX_PROVIDER_REFUSALS ||
        latestLog.consumedAttempts >= 2 ||
        solveBudgetSpent;
      const msg = exhausted
        ? `${task}: no rollout ended with a result, a non-result (retry allowance is exhausted); inspect rollout logs or pick a new --name`
        : `${task}: no rollout ended with a result, a non-result; scoring again rolls it again`;
      console.log(msg);
      runtimeProcess.exitCode = 1;
      if (ctx.strictRefusal) throw new Error(msg);
      return false;
    }
  }
  if (!solveOnly) {
    let dispatched = false;
    let spendReconciled = false;
    try {
      return await judgeTask(task, ctx, {
        onDispatch: () => {
          dispatched = true;
        },
        onSpendReconciled: () => {
          spendReconciled = true;
        },
      });
    } catch (error) {
      if (maxUsd !== null && needsJudge && dispatched && !spendReconciled) markAbandon();
      throw error;
    }
  }
  if (maxUsd !== null) {
    const exceeded = spendOverrun(ctx.out, arm.name, ctx.peer, maxUsd);
    if (exceeded !== null) {
      const msg = `${task}: recorded spend $${exceeded.toFixed(2)} exceeded --max-usd $${maxUsd.toFixed(2)}; stopping`;
      console.log(msg);
      runtimeProcess.exitCode = 1;
      if (ctx.strictRefusal) throw new Error(msg);
      return true;
    }
  }
  return false;
}

async function runScoreLoop(
  tasks: readonly string[],
  bench: ReturnType<typeof jobBench>,
  ctx: ScoreContext,
): Promise<void> {
  const {
    out,
    store,
    judged,
    arm,
    rejudgeSourceArm,
    maxUsd,
    peer,
    solveBudgetUsd,
    how,
    solveOnly,
    judgeOnly,
    lockArgs,
  } = ctx;
  const assertExistingDelivered = (task: string, judgedFile: string): void => {
    const existing = readJson(judgedFile);
    if (!isRecord(existing)) {
      throw new Error(`${judgedFile}: corrupt judged record; remove or repair it before resuming`);
    }
    if (ctx.pi && existing.delivered === false && !isVerifiedTerminalUndelivered(existing)) {
      throw new Error(
        `${judgedFile}: existing judged record is undelivered without a verified terminal outcome; remove or repair it before resuming`,
      );
    }
    assertJudgedTaskMeta({
      store,
      armName: arm.name,
      task,
      expectedCap: lockArgs.cap ?? MAX_CHARS_PER_FILE,
      expectedEffort: judgeEffortOfCondition(lockArgs.expectedCondition),
      expectedRubricHash: lockArgs.rubricHashes[task],
      expectedRubrics: rubricDefsOf(how.rubrics ?? join(ctx.jb, "dataset", "main", task, "RUBRICS.json")),
      expectedJudgeHash: lockArgs.judgeHash,
      raw: existing,
    });
  };
  if (maxUsd !== null) {
    const exceeded = spendOverrun(out, arm.name, peer, maxUsd);
    if (exceeded !== null) {
      const msg = `${arm.name}: recorded spend $${exceeded.toFixed(2)} already exceeds --max-usd $${maxUsd.toFixed(2)}; stopping`;
      console.log(msg);
      runtimeProcess.exitCode = 1;
      if (ctx.strictRefusal) throw new Error(msg);
      return;
    }
  }
  let locked = false;
  for (const task of tasks) {
    const [tree, label, evalLabel] = [arm.tree(task), arm.label(task), arm.evalLabel(task)];
    const evalDir = join(store, task, "eval_result", `eval_${evalLabel}`);
    assertContainedStorePath(out, judged);
    assertContainedStorePath(out, evalDir);
    assertContainedStorePath(out, join(store, task, OUTPUT));
    assertContainedStorePath(out, join(store, task, "model_traj"));
    assertContainedStorePath(out, join(store, task, "model_traj", label), { allowMissingLeaf: true });
    assertContainedStorePath(out, join(store, ".harness2-logs"));
    const judgedFile = join(judged, `${keyOf(task)}.json`);
    assertContainedStorePath(out, judgedFile, { leafKind: "file", allowMissingLeaf: true });
    if (existsSync(judgedFile)) {
      assertExistingDelivered(task, judgedFile);
      continue;
    }
    const resolvedDetails = resolveJudgeDetailsFile(evalDir, true);
    if (resolvedDetails === AMBIGUOUS_JUDGE_DETAILS) {
      throw new Error(`${task} (${label}): competing or symlinked judge detail files in ${evalDir}`);
    }
    const details = resolvedDetails ?? join(evalDir, JUDGE_DETAILS_FILE);
    let plannedPriorAttempts = 0;
    let plannedPriorRefusals = 0;
    let plannedPriorSpentUsd = 0;
    const admission = reserveTaskSpend({
      out,
      armName: arm.name,
      peer,
      task,
      maxUsd,
      solveBudgetUsd,
      hasShimLog: how.shimLog !== undefined,
      lock: locked ? undefined : lockArgs,
      sealAuth: {
        store,
        jb: ctx.jb,
        harness: arm.harness,
        portableHarness: arm.portableDigest,
        answerKeysHash: ctx.answerKeysHash,
        expectedCondition: lockArgs.expectedCondition,
        effectiveCap: lockArgs.cap ?? MAX_CHARS_PER_FILE,
        peer,
        pi: ctx.pi,
        rubricHashes: lockArgs.rubricHashes,
        inputHashes: lockArgs.inputHashes,
        judgeHash: lockArgs.judgeHash,
      },
      rejudgeSourceArm,
      plan: () => {
        if (existsSync(judgedFile)) return { alreadyJudged: true, needsSolve: false, needsJudge: false };
        const expectedBinding: RolloutBinding = {
          arm: arm.name,
          harness: arm.harness,
          ...(arm.portableDigest === undefined ? {} : { portableHarness: arm.portableDigest }),
          condition: lockArgs.expectedCondition,
          ...(lockArgs.inputHashes?.[task] === undefined ? {} : { inputDigest: lockArgs.inputHashes[task] }),
        };
        if (tree !== null) recoverPendingHandoff(store, task, label, expectedBinding);
        const outputDir = join(store, task, OUTPUT, label);
        const hasOutput = hasDirEntries(outputDir);
        const hasHandoff = existsSync(rolloutMetaPath(store, task, label));
        const logState = tree !== null ? rolloutLog(store, task, label) : null;
        plannedPriorAttempts = logState?.consumedAttempts ?? 0;
        plannedPriorRefusals = logState?.refusalAttempts ?? 0;
        const priorRefusals = plannedPriorRefusals;
        plannedPriorSpentUsd = logState?.usd ?? 0;
        const ranBefore =
          logState !== null &&
          (logState.ran ||
            logState.hasTerminalFailureAttempt ||
            logState.hasDeliveryRejected ||
            logState.finalResult === "success");
        if (tree !== null && (hasOutput || ranBefore) && !hasHandoff) {
          throw new Error(
            `${task} (${label}): completed rollout exists without .rollout.json handoff; refusing to overwrite or reroll existing rollout evidence`,
          );
        }
        const rawNeedsSolve = tree !== null && !hasHandoff && !ranBefore;
        const isMechanicalZero = (() => {
          if (rawNeedsSolve || !hasHandoff || hasOutput) return false;
          const handoff = assertRolloutHandoff(out, store, task, label, {
            output: outputDir,
            requireHandoff: true,
            expected: expectedBinding,
          });
          return handoff.terminalOutcome !== undefined;
        })();
        const hasReusableDetails =
          isRegularFileNoSymlink(details) &&
          statSync(details).size > 0 &&
          isRegularFileNoSymlink(join(evalDir, JUDGE_META_FILE));
        if (judgeOnly) {
          if (rawNeedsSolve || (tree !== null && !hasHandoff)) {
            throw new Error(
              `${task} (${label}): judge-only phase refuses to launch a solve; missing completed rollout or handoff`,
            );
          }
          return {
            alreadyJudged: false,
            needsSolve: false,
            needsJudge: !hasReusableDetails,
            judgeFree: isMechanicalZero,
          };
        }
        const needsSolve = rawNeedsSolve;
        const needsJudge = !solveOnly && (needsSolve || !hasReusableDetails);
        const exhaustedReason =
          priorRefusals >= MAX_PROVIDER_REFUSALS
            ? `provider refusals exhausted (${String(priorRefusals)}/${String(MAX_PROVIDER_REFUSALS)}); inspect rollout logs or pick a new --name`
            : undefined;
        return {
          alreadyJudged: false,
          needsSolve,
          needsJudge,
          judgeFree: isMechanicalZero,
          remainingSolveAttempts: Math.max(0, 2 - plannedPriorAttempts),
          priorSolveUsd: plannedPriorSpentUsd,
          exhaustedReason,
        };
      },
    });
    if (admission.alreadyJudged) {
      assertExistingDelivered(task, judgedFile);
      continue;
    }
    if (admission.refusal !== null) {
      console.log(admission.refusal);
      runtimeProcess.exitCode = 1;
      if (ctx.strictRefusal) throw new Error(admission.refusal);
      return;
    }
    locked = true;
    ctx.rolloutBudgetRef?.set(`${task}\0${label}`, {
      priorAttempts: plannedPriorAttempts,
      priorSpentUsd: plannedPriorSpentUsd,
      maxRefusals: Math.max(0, MAX_PROVIDER_REFUSALS - plannedPriorRefusals),
      ...(admission.remainingSolveBudgetUsd === undefined
        ? {}
        : { maxTaskBudgetUsd: plannedPriorSpentUsd + admission.remainingSolveBudgetUsd }),
    });
    let abandonedReservation = false;
    let stopNow = false;
    try {
      stopNow = await executeAndJudgeTask(
        {
          task,
          tree,
          details,
          needsSolve: admission.needsSolve,
          needsJudge: admission.needsJudge,
          markAbandon: () => {
            abandonedReservation = true;
            admission.abandon();
          },
        },
        bench,
        ctx,
      );
    } finally {
      if (!abandonedReservation) admission.release();
    }
    if (stopNow) return;
  }
}

export function validateExecutionFlags(flags: {
  readonly solver?: string | undefined;
  readonly effort?: string | undefined;
  readonly judgeEffort?: string | undefined;
  readonly pi: boolean;
}): { readonly effort: string } {
  const effort = flags.judgeEffort ?? JUDGE.effort;
  if (!JUDGE_EFFORTS.has(effort)) {
    throw new Error(`--judge-effort takes one of ${[...JUDGE_EFFORTS].join(", ")}`);
  }
  if ((flags.solver !== undefined || flags.effort !== undefined) && !flags.pi) {
    throw new Error("--solver and --effort apply only to native pi: arms");
  }
  if (flags.solver !== undefined) modelNamed(flags.solver);
  if (flags.effort !== undefined && !SOLVER_EFFORTS.has(flags.effort)) {
    throw new Error(`--effort takes one of ${[...SOLVER_EFFORTS].join(", ")}`);
  }
  return { effort };
}

function validatedScoreFlags(values: Values) {
  if (values.out === undefined || values["api-base"] === undefined || values.jb === undefined) {
    throw new Error("score needs --arm, --name, --out, --jb and --api-base");
  }
  if (values.for !== undefined || values.python !== undefined) {
    throw new Error("--for and --python are the tree verb's; a rollout runs on this machine");
  }
  const cap = capOf(values.cap);
  if (cap !== undefined && !(values.arm ?? "").startsWith("again:")) {
    throw new Error("--cap judges only an again: arm, so no official record is made under another cut");
  }
  const pi = (values.arm ?? "").startsWith(PI);
  if (values.rubrics !== undefined && pi) {
    throw new Error("--rubrics applies only to again: or legacy rejudging, not native pi: arms");
  }
  const { effort } = validateExecutionFlags({
    solver: values.solver,
    effort: values.effort,
    judgeEffort: values["judge-effort"],
    pi,
  });
  return {
    jb: resolve(values.jb),
    out: resolve(values.out),
    rubrics: values.rubrics === undefined ? undefined : resolve(values.rubrics),
    apiBase: values["api-base"],
    cap,
    effort,
    pi,
  };
}

function printScorePlan(args: {
  readonly blind: boolean;
  readonly arm: Arm;
  readonly tasks: readonly string[];
  readonly judged: string;
  readonly solve: PiSolve | undefined;
  readonly claude: Claude;
  readonly effort: string;
  readonly apiBase: string;
  readonly cap: number | undefined;
  readonly drySummary: string | null;
  readonly outputBuffer?: string[] | undefined;
}): void {
  const { blind, arm, tasks, judged, solve, claude, effort, apiBase, cap, drySummary, outputBuffer } = args;
  const emit = (line: string): void => {
    if (outputBuffer !== undefined) outputBuffer.push(line);
    else console.log(line);
  };
  if (blind) {
    emit(`arm ${arm.name}: ${String(tasks.length)} tasks (blinded)`);
    if (drySummary !== null) emit("  pi-solve: preflight passed (blinded)");
    return;
  }
  emit(`arm ${arm.name}: ${arm.harness}, ${tasks.length} tasks into ${judged}`);
  const solvedBy =
    solve === undefined
      ? `${claude.model} at ${claude.effort}`
      : `${solve.solver} at ${solve.effort} on pi-durable, inside the harness itself`;
  emit(
    `  solve: ${solvedBy}, $${claude.budgetUsd} and ${claude.timeoutS} s an attempt, 2 attempts, one rollout at a time`,
  );
  if (drySummary !== null) emit(drySummary);
  emit(
    `  judge: ${JUDGE.model} at ${effort} through ${apiBase}, one at a time, each file cut at ${String(cap ?? MAX_CHARS_PER_FILE)} characters`,
  );
  for (const task of tasks) {
    emit(`  ${task}: ${arm.label(task)} under ${arm.tree(task) ?? "the sweep's rollout"}`);
  }
}

const treeDirOfArmArg = (armArg: string): string | null =>
  armArg.startsWith(`${PI}tree:`)
    ? armArg.slice(`${PI}tree:`.length)
    : armArg.startsWith("tree:")
      ? armArg.slice("tree:".length)
      : null;

function resolveScoreBlindAndAnswerKeys(
  values: Values,
  out: string,
): { readonly blind: boolean; readonly effectiveAnswerKeysHash: string | undefined } {
  const armArg = values.arm ?? "";
  const blindByName = values.name !== undefined && isRegisteredBlindConfirmSide(out, values.name);
  const treeDir = treeDirOfArmArg(armArg);
  const blindByTree = treeDir !== null && isBlindedTreeDir(out, treeDir);
  if (values.blind !== true && (blindByName || blindByTree)) {
    throw new Error(
      "direct scoring of a side or export sealed for confirmation is refused; run it via 'compare.ts run --id <id>'",
    );
  }
  const blind = values.blind === true || blindByName || blindByTree;
  const regAnswerKeysHash =
    values.name === undefined ? undefined : registeredAnswerKeysHashFor(out, values.name);
  if (
    regAnswerKeysHash !== undefined &&
    values["answer-keys-hash"] !== undefined &&
    values["answer-keys-hash"] !== regAnswerKeysHash
  ) {
    throw new Error(
      `arm '${values.name ?? ""}': --answer-keys-hash disagrees with registered confirmation commitment`,
    );
  }
  return { blind, effectiveAnswerKeysHash: regAnswerKeysHash ?? values["answer-keys-hash"] };
}

function assertCachedTaskFolder(
  out: string,
  cachedFolder: string,
  srcFolder: string,
  expectedHash: string,
): void {
  const cachedStat = lstatSync(cachedFolder, { throwIfNoEntry: false });
  if (cachedStat === undefined) return;
  assertContainedStorePath(out, cachedFolder);
  if (cachedStat.isSymbolicLink() || !cachedStat.isDirectory()) {
    throw new Error(`${cachedFolder}: cached task_folder is symlinked or not a real directory`);
  }
  if (hashJsonValue(treeContent(cachedFolder)) !== expectedHash) {
    throw new Error(`${cachedFolder}: cached task_folder disagrees with source dataset ${srcFolder}`);
  }
}

export async function score(values: Values): Promise<void> {
  if (values.judgeOnly === true && values["solve-only"] === true) {
    throw new Error("--solve-only and judgeOnly cannot be combined");
  }
  const { jb, out, rubrics, apiBase, cap, effort, pi } = validatedScoreFlags(values);
  const [store, claude] = [join(out, "dataset"), pilotClaude(jb)];
  assertContainedStorePath(out, store);
  const defaultSolver = `claude/${claude.model}`;
  const solve: PiSolve | undefined = pi
    ? {
        solver: values.solver ?? defaultSolver,
        effort: values.effort ?? claude.effort,
        custom:
          (values.solver ?? defaultSolver) !== defaultSolver ||
          (values.effort ?? claude.effort) !== claude.effort,
      }
    : undefined;
  const maxUsd = maxUsdOf(values["max-usd"], pi);
  const inputHashes: Record<string, string> = {};
  const expectedPortable: { value?: string | undefined } = {};
  const bindingRef: { value?: Omit<RolloutBinding, "inputDigest"> | undefined } = {};
  const rolloutBudgetRef = new Map<
    string,
    {
      readonly priorAttempts: number;
      readonly priorSpentUsd: number;
      readonly maxTaskBudgetUsd?: number | undefined;
    }
  >();
  const { blind, effectiveAnswerKeysHash } = resolveScoreBlindAndAnswerKeys(values, out);
  const bench = jobBench(
    jb,
    store,
    claude,
    solve === undefined
      ? undefined
      : piAgent(claude, solve, {
          denyRoots: [out, jb, store],
          expectedHarness: () => expectedPortable.value,
          blind: () => blind,
        }),
    {
      storeRoot: out,
      expectedInputHashes: inputHashes,
      rolloutBinding: () => bindingRef.value,
      rolloutBudget: (task, label) => rolloutBudgetRef.get(`${task}\0${label}`),
      stopOnUnknownCost: maxUsd !== null,
    },
  );
  const effectiveValues: Values = {
    ...values,
    ...keyIfDefined("answer-keys-hash", effectiveAnswerKeysHash),
  };
  const arm = await armOf(effectiveValues, out, bench.baseHarness, HERE, blind);
  expectedPortable.value = arm.portableDigest;
  if (values.expectedArmDigest !== undefined && arm.harness !== values.expectedArmDigest) {
    throw new Error(
      blind
        ? `arm ${arm.name} resolved harness disagrees with registered confirmation commitment`
        : `arm ${arm.name} resolved harness ${arm.harness.slice(0, 8)}, disagreeing with registered ${values.expectedArmDigest.slice(0, 8)}`,
    );
  }
  if (
    values.expectedPortableDigest !== undefined &&
    arm.portableDigest !== undefined &&
    arm.portableDigest !== values.expectedPortableDigest
  ) {
    throw new Error(
      blind
        ? `arm ${arm.name} resolved portable harness disagrees with registered confirmation commitment`
        : `arm ${arm.name} resolved portable harness ${arm.portableDigest.slice(0, 8)}, disagreeing with registered ${values.expectedPortableDigest.slice(0, 8)}`,
    );
  }
  const defaultTasks = pi ? JOBBENCH_TASKS : values.arm === "heldout" ? fair(PILOT_TASKS) : PILOT_TASKS;
  const tasks = tasksOf(values.tasks, defaultTasks);
  if (new Set(tasks).size !== tasks.length) throw new Error("--tasks must not contain duplicate tasks");
  assertCanonicalBenchmarkTasks(jb, tasks);
  const python = await checkScoreInputs(jb, out, store, { arm, tasks, pi, claude, blind });
  const judgeHash = judgeHashOf(jb);
  if (values.expectedJudgeHash !== undefined && judgeHash !== values.expectedJudgeHash) {
    throw new Error(`${join(jb, "eval")}: judge evaluator source changed since comparison registration`);
  }
  if (rubrics !== undefined && !existsSync(rubrics)) {
    throw new Error(`${rubrics} is missing`);
  }
  const checkedRubrics = new Set<string>();
  const rubricHashes = Object.fromEntries(
    tasks.map((task) => {
      const rubricsFile = rubrics ?? join(jb, "dataset", "main", task, "RUBRICS.json");
      if (!checkedRubrics.has(rubricsFile)) {
        parseRubricSource(rubricsFile);
        checkedRubrics.add(rubricsFile);
      }
      return [task, rubricHashOf(rubricsFile)] as const;
    }),
  );
  for (const task of tasks) {
    const srcFolder = join(jb, "dataset", "main", task, "task_folder");
    inputHashes[task] = hashJsonValue(treeContent(srcFolder));
    const cachedFolder = join(store, task, "task_folder");
    assertCachedTaskFolder(out, cachedFolder, srcFolder, inputHashes[task] ?? "");
    const wantRubric = values.expectedRubricHashes?.[task];
    if (wantRubric !== undefined && rubricHashes[task] !== wantRubric) {
      throw new Error(`${task}: RUBRICS.json changed since comparison registration`);
    }
    const wantInput = values.expectedInputHashes?.[task];
    if (wantInput !== undefined && inputHashes[task] !== wantInput) {
      throw new Error(`${task}: task_folder inputs changed since comparison registration`);
    }
  }
  const judged = join(out, "judged", arm.name);
  const expectedCondition = conditionOf({
    ...(pi
      ? {
          runtime: "pi-durable",
          ...(solve?.custom === true ? { solver: solve.solver, effort: solve.effort } : {}),
        }
      : {}),
    ...(effort !== JUDGE.effort ? { judgeEffort: effort } : {}),
    ...(cap !== undefined ? { cap } : {}),
  });
  bindingRef.value = {
    arm: arm.name,
    harness: arm.harness,
    portableHarness: arm.portableDigest,
    condition: expectedCondition,
  };
  const lockArgs: PersistLockArgs = {
    out,
    armName: arm.name,
    harness: arm.harness,
    portableHarness: arm.portableDigest,
    expectedCondition,
    cap,
    peer: values.peer,
    tasks,
    rubricHashes,
    inputHashes,
    judgeHash,
  };
  const rejudgeSourceArm = (values.arm ?? "").startsWith("again:")
    ? (values.arm ?? "").slice("again:".length)
    : undefined;
  assertArmCondition({
    ...lockArgs,
    answerKeysHash: effectiveAnswerKeysHash,
    store,
    jb,
    blind,
    hasOwnRollout: tasks.some((task) => arm.tree(task) !== null),
    pi,
    rejudgeSourceArm,
  });
  const drySummary =
    solve === undefined
      ? null
      : piDry(claude, arm.tree(tasks[0] ?? "") ?? "", solve, {
          denyRoots: [out, jb, store],
          expectedHarness: arm.portableDigest,
          blind,
        });
  printScorePlan({
    blind,
    arm,
    tasks,
    judged,
    solve,
    claude,
    effort,
    apiBase,
    cap,
    drySummary,
    outputBuffer: values.outputBuffer,
  });
  if (values["dry-run"] === true) return;
  if (values.yes !== true) {
    throw new Error(
      "scoring starts paid claude sessions and judgements; --yes is the operator's word for it",
    );
  }
  const installer = ownInstaller(python);
  if (installer !== null && !blind) console.log(`  installer: ${installer}`);
  const needles = [
    store,
    OUTPUT,
    "model_traj",
    "eval_result",
    "RUBRICS.json",
    join(jb, "dataset"),
    join(jb, "eval"),
    join(out, "judged"),
    "huggingface.co",
    "hf.co/",
    "google-research/harness2",
    "workbuddy",
  ];
  const how: Judging = {
    apiBase,
    effort,
    shimLog: values["judge-log"] === undefined ? undefined : resolve(values["judge-log"]),
    rubrics,
    cap,
  };
  const solveOnly = values["solve-only"] === true;
  await runScoreLoop(tasks, bench, {
    jb,
    out,
    store,
    judged,
    arm,
    pi,
    solve,
    how,
    needles,
    solveOnly,
    judgeOnly: values.judgeOnly === true,
    rejudgeSourceArm,
    maxUsd,
    peer: values.peer,
    solveBudgetUsd: Number(claude.budgetUsd),
    lockArgs,
    answerKeysHash: effectiveAnswerKeysHash,
    strictRefusal: values.strictRefusal === true,
    blind,
    rolloutBudgetRef,
  });
}

async function main(args: readonly string[]): Promise<void> {
  const [verb, ...rest] = args;
  const { values } = parseArgs({ args: [...rest], options: OPTIONS, strict: true });
  const shown = values.name?.split(",").map((name) => name.trim());
  if (verb === "score") {
    await score(values);
  } else if (verb === "table" && values.out !== undefined) {
    table(resolve(values.out), values.tasks, shown);
  } else if (verb === "spread" && values.out !== undefined && shown !== undefined) {
    spread(resolve(values.out), shown);
  } else if (verb === "tree" && values.out !== undefined && values.for !== undefined) {
    if (values.python !== undefined && !/^3\.\d+$/u.test(values.python)) {
      throw new Error("--python takes a minor, as 3.12");
    }
    const outDir = resolve(values.out);
    if (values.name !== undefined) {
      const withheld = incompleteBlindConfirmSides(outDir);
      const compId = withheldConfirmationFor(withheld, values.name);
      if (compId !== undefined || isRegisteredBlindConfirmSide(outDir, values.name)) {
        throw new Error(
          `tree: arm '${values.name}' belongs to blinded confirmation${compId === undefined ? "" : ` '${compId}'`}; refusing to print identifying harness digest`,
        );
      }
    }
    const armArg = values.arm ?? "";
    const treeDir = treeDirOfArmArg(armArg);
    if (treeDir !== null && isBlindedTreeDir(outDir, treeDir)) {
      throw new Error(
        `tree: target export belongs to a blinded confirmation; refusing to print identifying harness digest`,
      );
    }
    const place = { ...placeOf(values.for), ...keyIfDefined("python", values.python) };
    const arm = await armOf(values, outDir, "", place);
    console.log(`arm ${arm.name}: ${arm.harness}, for ${values.for}, under ${arm.tree("")}`);
  } else {
    throw new Error(
      "usage: score.ts score --arm <arm> --name <name> --out <dir> --jb <dir> --api-base <url> [--solver <model>] [--effort <lvl>] [--judge-effort <lvl>] [--max-usd <n>] [--peer <arm>] --yes | table --out <dir> [--tasks <list>] [--name <name,...>] | spread --out <dir> --name <rollout,...> | tree --arm <arm> --name <name> --out <dir> --for <linux-x64> [--python <3.12>]",
    );
  }
}

if (import.meta.main) await main(Bun.argv.slice(2));
