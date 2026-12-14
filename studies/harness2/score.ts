/**
 * Native pi-durable JobBench arm runner, judge wrapper, tree exporter/provisioner, and table reader.
 * Verbs: `score`, `table`, `spread`, `tree`, `provision`.
 */
import { PROGRAMS_OF, stripHostOnly } from "#src/harness/files.ts";
import { openHarness } from "#src/harness/open.ts";
import { foreignPrograms, placeOf } from "#src/harness/place.ts";
import { read } from "#src/kernel/log.ts";
import { billedAll } from "#src/kernel/meter.ts";
import { AGENT_DIR, GUIDE_FILE, TOOL_TREE_DIR } from "#src/meta/bundle-layout.ts";
import { sha256, sha256OfFile, treeContent } from "#src/meta/digest.ts";
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  replaceFile,
  rmSync,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { isNumber, isRecord, isString, type JsonObject } from "#src/meta/json-shape.ts";
import { keyIfDefined, keyIfNotNull, keysIf } from "#src/meta/optional-key.ts";
import { tmpdir } from "#src/meta/os.ts";
import { basename, dirname, join, resolve } from "#src/meta/path.ts";
import {
  assertContainedNoSymlink,
  hasEscapingSymlinkInTree,
  isContainedRealDir,
  isContainedRegularFile,
} from "#src/meta/path-containment.ts";
import { capturedExecPath, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { LIMITS, modelNamed } from "#tools/campaign/campaign.ts";
import {
  type ConditionLock,
  conditionOf,
  criteriaFromRubrics,
  hasFailedReasonPrefix,
  isFailedReasonText,
  isTerminalSolverOutcome,
  JOBBENCH_TASKS,
  JUDGE_DETAILS_FILE,
  parseRolloutLog,
  readBlindRegistry,
  readJudgedStore,
  redactBlindText,
  validateArmName,
  validateTaskId,
  withheldConfirmationFor,
  writeConditionLock,
} from "#tools/runs/bench-store.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import {
  answerKeysOfSource,
  assertExactHarnessEntries,
  HARNESS_DIR,
  harnessExportDigest,
  HERE,
  ownPython,
  placeHarness,
  sourceNamed,
  stripBytecodeDirs,
  toolchainTreeDigest,
} from "../shared/bundle.ts";
import { rebuildForeignPython, uvPython } from "../shared/foreign-python.ts";
import { RESULT_FILE, TRACE_FILE } from "../shared/pi-solve.ts";
import {
  cutOf,
  envOf,
  inGroup,
  MAX_CHARS_PER_FILE,
  NO_INLINE_IMAGES,
  ownInstaller,
  pilotConfig,
  REFUSED,
  rollout,
  type RolloutAgent,
  type RunnerConfig,
  SCRUB,
} from "./runner.ts";
import { field, readJson, spread, table, tasksOf, text } from "./score-table.ts";

const JUDGE = { model: "anthropic/claude-opus-5-5", effort: "medium", timeoutS: 1800 } as const;
const JUDGE_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const JUDGE_DRIVER = `import importlib.util, sys

judge_py, cap = sys.argv[1], int(sys.argv[2])
spec = importlib.util.spec_from_file_location("_jb_judge_wider", judge_py)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
${NO_INLINE_IMAGES}mod.MAX_CHARS_PER_FILE = cap
sys.argv = [judge_py, *sys.argv[3:]]
mod.main()
`;
const PI = "pi:";
const OUTPUT = "model_output";
const PI_SOLVE = join(import.meta.dir, "..", "shared", "pi-solve.ts");
const PI_RESULT = new Map(
  Object.entries({ submitted: "success", budget: "error_max_budget_usd", crash: REFUSED, provider: REFUSED }),
);

interface Build {
  readonly of: string;
  readonly usd: number;
}

interface Arm {
  readonly name: string;
  readonly harness: string;
  readonly portableHarness?: string | undefined;
  readonly exportDigest?: string | undefined;
  readonly tree: string | null;
  readonly label: (task: string) => string;
  readonly build: Build | null;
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
  readonly tree?: string;
}

export interface ScoreControl {
  readonly allowBlindSide?: boolean;
  readonly blindSecrets?: readonly string[];
  readonly budgetArms?: readonly string[];
  readonly budgetTasks?: readonly string[];
}

interface Judging {
  readonly apiBase: string;
  readonly effort: string;
  readonly shimLog: string | undefined;
  readonly rubrics: string | undefined;
  readonly cap: number | undefined;
  readonly judgeHash: string;
}

interface PiSolve {
  readonly solver: string;
  readonly effort: string;
  readonly custom: boolean;
}

interface SpendTracker {
  readonly maxUsd: number | undefined;
  readonly spent: () => number;
  readonly remaining: () => number | undefined;
  readonly hasUnknownCost: () => boolean;
  readonly setInFlightJudgeUsd: (usd: number) => void;
}

interface ScoreContext {
  readonly jb: string;
  readonly store: string;
  readonly judged: string;
  readonly arm: Arm;
  readonly solve: PiSolve | undefined;
  readonly how: Judging;
  readonly needles: readonly string[];
  readonly solveOnly: boolean;
  readonly blinded: boolean;
  readonly blindSecrets: readonly string[];
  readonly spend: SpendTracker;
  readonly config: RunnerConfig;
  readonly agent: RolloutAgent | undefined;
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
  tree: { type: "string" },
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

export function startJudgeBudgetProxy(
  upstreamBase: string,
  budget: {
    readonly remaining: () => number | undefined;
    readonly onSpend: (usd: number) => void;
    readonly externalSpent?: () => number;
  },
): {
  readonly url: string;
  readonly stop: () => void;
  readonly capped: () => boolean;
  readonly unknownCost: () => boolean;
} {
  let hitCap = false;
  let unknown = false;
  let queue: Promise<void> = Promise.resolve();
  const handle = async (req: Request): Promise<Response> => {
    const left = budget.remaining();
    if (left !== undefined && (left <= 0 || unknown)) {
      hitCap = true;
      return new Response(
        capturedJsonStringify({
          error: { message: unknown ? "unknown judge cost under budget cap" : "budget cap reached" },
        }),
        { status: 402, headers: { "content-type": "application/json" } },
      );
    }
    const reqUrl = new URL(req.url);
    const base = upstreamBase.endsWith("/") ? upstreamBase : `${upstreamBase}/`;
    const target = new URL(`${reqUrl.pathname.replace(/^\//u, "")}${reqUrl.search}`, base);
    const headers = new Headers(req.headers);
    headers.delete("host");
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
    const extBefore = budget.externalSpent?.() ?? 0;
    const upstream = await fetch(target, { method: req.method, headers, body });
    const raw = await upstream.arrayBuffer();
    const ct = upstream.headers.get("content-type") ?? "";
    let sawCost = false;
    if (ct.includes("application/json")) {
      try {
        const parsed = capturedJsonParse(new TextDecoder().decode(raw));
        const cost = field(parsed, "usage", "total_cost_usd") ?? field(parsed, "usage", "cost");
        if (isNumber(cost) && Number.isFinite(cost) && cost >= 0) {
          sawCost = true;
          if (cost > 0) budget.onSpend(cost);
        }
      } catch {
        // Non-JSON or streamed body: rely on shimLog or caller cap check.
      }
    }
    if (upstream.ok && !sawCost && (budget.externalSpent?.() ?? 0) <= extBefore) unknown = true;
    const respHeaders = new Headers(upstream.headers);
    respHeaders.delete("content-encoding");
    respHeaders.delete("content-length");
    respHeaders.delete("transfer-encoding");
    return new Response(raw, { status: upstream.status, headers: respHeaders });
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (budget.remaining() === undefined) return handle(req);
      const next = queue.then(() => handle(req));
      queue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  });
  return {
    url: `http://127.0.0.1:${String(server.port)}`,
    stop: () => {
      server.stop(true).catch(() => undefined);
    },
    capped: () => hitCap,
    unknownCost: () => unknown,
  };
}

const piLogs = (traj: string): string => join(tmpdir(), `pi-solve-logs-${basename(traj, ".jsonl")}`);

export function piAgent(
  config: RunnerConfig,
  solve?: Pick<PiSolve, "solver" | "effort">,
  denyRoots: readonly string[] = [],
): RolloutAgent {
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
        cpSync(sourceHarness, stagedHarness, { recursive: true, verbatimSymlinks: true });
        harness = stagedHarness;
      }
      const flags = {
        harness,
        instruction: join(logs, "instruction.md"),
        solver: solve?.solver ?? `claude/${config.model}`,
        effort: solve?.effort ?? config.effort,
        "wall-minutes": String(Math.floor(config.timeoutS / 60) - 2),
        "budget-usd": budgetUsd ?? config.budgetUsd,
        prompts: String(LIMITS.turns),
        logs,
      };
      const wrap = runtimeProcess.env.ANA_SOLVER_WRAP;
      const sandboxArgs =
        runtimeProcess.env.ANA_PI_SOLVE_UNSANDBOXED === "1"
          ? []
          : ["--sandbox", ...denyRoots.flatMap((root) => ["--deny", root])];
      return [
        ...(wrap !== undefined && wrap !== "" ? [wrap] : []),
        capturedExecPath,
        PI_SOLVE,
        ...Object.entries(flags).flatMap(([name, value]) => [`--${name}`, value]),
        ...sandboxArgs,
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
      const [turns, reported, billed] = ["turns", "reportedCost", "billed"].map((key) => field(result, key));
      const costUsd =
        isNumber(reported) && Number.isFinite(reported) && reported >= 0
          ? reported
          : isNumber(billed) && Number.isFinite(billed) && billed >= 0
            ? billed
            : null;
      return {
        turns: isNumber(turns) ? turns : 0,
        subtype: ending === "" ? "None" : (PI_RESULT.get(ending) ?? ending),
        tools: calls,
        costUsd,
      };
    },
  };
}

function piDry(
  config: RunnerConfig,
  tree: string,
  solve: Pick<PiSolve, "solver" | "effort">,
  denyRoots: readonly string[],
): string {
  const scratch = mkdtempSync(join(tmpdir(), "pi-dry-"));
  const traj = join(scratch, `${basename(scratch)}.jsonl`);
  try {
    const argv = piAgent(config, solve, denyRoots).argv({
      prompt: "A dry run.",
      treeDir: tree,
      workspace: scratch,
      traj,
    });
    const ran = runSync([...argv, "--dry-run"], { cwd: scratch, env: config.env });
    const result = readJson(join(piLogs(traj), RESULT_FILE));
    if (field(result, "ending") !== "dry-run") {
      const stderr = decodeOutput(ran.stderr).trim();
      const detail = [
        text(result),
        ...(ran.exitCode === 0 ? [] : [`exit ${String(ran.exitCode)}`]),
        ...(stderr === "" ? [] : [stderr]),
      ].join("; ");
      throw new Error(`pi-solve cannot open ${tree}: ${detail}`);
    }
    const found = text(field(result, "found")).trim().split("\n").filter(Boolean);
    const missing = found.filter((line) => line.startsWith("missing: "));
    if (missing.length > 0) throw new Error(`pi-solve missing programs in ${tree}: ${missing.join(", ")}`);
    const real = (path: string) => {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    };
    const allowedBins = [
      join(piLogs(traj), HARNESS_DIR, TOOL_TREE_DIR, "bin"),
      join(tree, HARNESS_DIR, TOOL_TREE_DIR, "bin"),
    ]
      .filter(existsSync)
      .map(real);
    if (allowedBins.length > 0) {
      const escaped = found.filter((line) => {
        const target = real(line);
        return !allowedBins.some((bin) => target === bin || target.startsWith(`${bin}/`));
      });
      if (escaped.length > 0) {
        throw new Error(`pi-solve resolved outside staged .toolchain/bin in ${tree}: ${escaped.join(", ")}`);
      }
    }
    return `  pi-solve: tools ${text(field(result, "tools"))}; ${String(found.length)} installed programs${found.length === 0 ? "" : `: ${found.join(", ")}`}`;
  } finally {
    rmSync(piLogs(traj), { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function exportPiTree(
  into: string,
  source: ReturnType<typeof sourceNamed>,
  place: ReturnType<typeof placeOf>,
): Promise<void> {
  const part = `${into}.part-${String(runtimeProcess.pid)}`;
  const hDir = join(part, HARNESS_DIR);
  const origin = await placeHarness(hDir, source);
  // Hash the kept harness before export stripping or cross-platform Python rebuilds mutate it.
  const harnessDigest = (await openHarness(hDir)).digest;
  const { removed } = stripHostOnly(hDir, await answerKeysOfSource(source));
  const toolTree = join(hDir, TOOL_TREE_DIR);
  const hasTools = existsSync(toolTree);
  const rebuilt = hasTools ? await rebuildForeignPython(toolTree, place, uvPython(place)) : null;
  stripBytecodeDirs(hDir);
  if (hasTools) await foreignPrograms(toolTree, place);
  assertExactHarnessEntries(hDir);
  const portableHarness = (await openHarness(hDir)).digest;
  const toolchainDigest = hasTools ? toolchainTreeDigest(toolTree) : null;
  const exportDigest = harnessExportDigest(hDir);
  writeFileSync(
    join(part, "export.json"),
    `${capturedJsonStringify(
      {
        harness: harnessDigest,
        portableHarness,
        exportDigest,
        mode: "pi",
        ...origin,
        toolchain: hasTools ? join(HARNESS_DIR, TOOL_TREE_DIR) : null,
        ...keyIfNotNull("toolchainDigest", toolchainDigest),
        ...keyIfDefined("stripped", removed.length > 0 ? removed : undefined),
        ...keyIfNotNull("rebuilt", rebuilt === null ? null : { for: place.name, ...rebuilt }),
      },
      null,
      2,
    )}\n`,
  );
  renameSync(part, into);
}

export async function provisionTree(options: {
  readonly tree: string;
  readonly place: ReturnType<typeof placeOf>;
  readonly expectedHarness?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}): Promise<string> {
  const into = resolve(options.tree);
  if (!isContainedRealDir(dirname(into), into)) throw new Error(`${into}: tree must be a real directory`);
  if (hasEscapingSymlinkInTree(into)) throw new Error(`${into}: escaping symlink inside exported tree`);
  const metaPath = join(into, "export.json");
  if (!isContainedRegularFile(into, metaPath)) throw new Error(`${into}: missing or symlinked export.json`);
  const record = readJson(metaPath);
  if (!isRecord(record) || record.mode !== "pi") throw new Error(`${into}: export.json mode is not 'pi'`);
  const expected = options.expectedHarness;
  if (expected !== undefined && expected !== "") {
    if (expected.startsWith(PROGRAMS_OF)) {
      const parent = expected.slice(PROGRAMS_OF.length);
      if (record.programsOf !== parent) {
        throw new Error(`${into}: export.json programsOf disagrees with ${expected.slice(0, 20)}`);
      }
      if (
        lstatSync(join(into, HARNESS_DIR, AGENT_DIR, GUIDE_FILE), { throwIfNoEntry: false }) !== undefined
      ) {
        throw new Error(`${into}: programs-of control tree cannot carry ${GUIDE_FILE}`);
      }
    } else if (record.harness !== expected) {
      throw new Error(`${into}: export.json harness disagrees with ${expected.slice(0, 8)}`);
    }
  }
  const hDir = join(into, HARNESS_DIR);
  assertExactHarnessEntries(hDir);
  if (isString(record.exportDigest)) {
    const actual = harnessExportDigest(hDir);
    if (actual !== record.exportDigest) {
      throw new Error(
        `${into}: exportDigest mismatch (${actual.slice(0, 8)} vs ${record.exportDigest.slice(0, 8)})`,
      );
    }
  }
  const opened = await openHarness(hDir);
  const toolchain = "toolchain" in record ? field(record, "toolchain") : join(HARNESS_DIR, TOOL_TREE_DIR);
  if (isString(toolchain)) {
    await foreignPrograms(assertContainedNoSymlink(into, join(into, toolchain)), options.place);
  }
  const py = await ownPython(into, options.env ?? envOf([]));
  return `${basename(into)}: verified ${opened.digest.slice(0, 8)} for ${options.place.name}${py === null ? "" : ` (${py})`}`;
}

function splitPiArm(raw: string): readonly [string, string | undefined] {
  const at = raw.lastIndexOf("@");
  if (at === -1) return [raw, undefined];
  const suffix = raw.slice(at + 1);
  return [raw.slice(0, at), suffix === "" ? undefined : suffix];
}

async function exportedTreeArm(name: string, dir: string, place: ReturnType<typeof placeOf>): Promise<Arm> {
  if (dir.trim() === "") throw new Error("pi:tree: requires a directory path");
  const into = resolve(dir);
  if (hasEscapingSymlinkInTree(into)) throw new Error(`${into}: escaping symlink inside tree`);
  const record = readJson(join(into, "export.json"));
  if (field(record, "mode") !== "pi") {
    throw new Error(
      `${into} is not a native pi tree (mode=${text(field(record, "mode")) || "claude"}); choose another --name`,
    );
  }
  const hDir = join(into, HARNESS_DIR);
  assertExactHarnessEntries(hDir);
  const opened = await openHarness(hDir);
  const rawDigest = field(record, "exportDigest");
  const exportDigest = isString(rawDigest) ? rawDigest : undefined;
  if (exportDigest !== undefined && harnessExportDigest(hDir) !== exportDigest) {
    throw new Error(`${into}: exportDigest mismatch; refusing modified exported harness`);
  }
  const digest = field(record, "harness") ?? opened.digest;
  const toolchain =
    isRecord(record) && "toolchain" in record ? field(record, "toolchain") : join(HARNESS_DIR, TOOL_TREE_DIR);
  if (isString(toolchain)) await foreignPrograms(join(into, toolchain), place);
  const priced = `${into}.build.json`;
  const build = (() => {
    if (!existsSync(priced)) return null;
    const [of, usd] = [field(readJson(priced), "of"), field(readJson(priced), "usd")];
    if (!isString(of) || !isNumber(usd)) throw new Error(`${priced} names no build`);
    return { of, usd };
  })();
  return {
    name,
    harness: isString(digest) ? digest : into,
    portableHarness: opened.digest,
    exportDigest: exportDigest ?? harnessExportDigest(hDir),
    tree: into,
    build,
    label: (task) => `${name}__${keyOf(task)}`,
  };
}

async function armOf(values: Values, out: string, place = HERE): Promise<Arm> {
  const { arm = "", name = "" } = values;
  validateArmName(name);
  if (arm.startsWith("again:")) {
    return { name, harness: arm, tree: null, label: (task) => `${name}__${keyOf(task)}`, build: null };
  }
  if (arm === "") throw new Error("name --arm");
  if (!arm.startsWith(PI)) {
    throw new Error(
      `unknown or legacy --arm '${arm}'; Anabasis arms run natively as --arm pi:<base|starter|campaign[@harness]|tree:dir>`,
    );
  }
  const rest = arm.slice(PI.length);
  if (rest.startsWith("tree:")) return await exportedTreeArm(name, rest.slice("tree:".length), place);
  const [from, inlineHarness] = splitPiArm(rest);
  const source = sourceNamed(from, inlineHarness ?? values.harness);
  const into = assertContainedNoSymlink(out, join(out, "trees", name));
  if (!existsSync(into)) await exportPiTree(into, source, place);
  const priced = `${into}.build.json`;
  if (!existsSync(priced)) {
    const usd = from === "starter" || from === "base" ? 0 : billedAll(read(await logAcross(from)));
    const ofName = basename(from) === "log.jsonl" ? basename(dirname(from)) : from;
    replaceFile(priced, `${capturedJsonStringify({ of: ofName, usd })}\n`);
  }
  return await exportedTreeArm(name, into, place);
}

function unjudged(got: JsonObject): string | null {
  const rubrics = Array.isArray(got.rubrics) ? got.rubrics : Array.isArray(got.details) ? got.details : [];
  if (isString(got.error) && got.error.trim() !== "" && rubrics.length === 0) {
    return `judge error: ${got.error}`;
  }
  if (
    ["overall_reasoning", "reasoning", "error"].some(
      (key) => isFailedReasonText(got[key]) || text(got[key]).toLowerCase().includes("judge failed"),
    )
  ) {
    return "judge failed";
  }
  if (
    rubrics.some((entry) => {
      const row = isRecord(entry) ? entry : {};
      const res = isRecord(row.result) ? row.result : {};
      return hasFailedReasonPrefix(row, res);
    })
  ) {
    return "a rubric the judge never answered";
  }
  const count = got.total_count;
  return isNumber(count) && count > 0 && rubrics.length < count
    ? `partial: ${String(rubrics.length)}/${String(count)} rubrics`
    : null;
}

function shimDollars(log: string, from: number, to: number): number {
  if (!existsSync(log)) return 0;
  let sum = 0;
  for (const line of readFileSync(log, "utf8")
    .split("\n")
    .filter((each) => each.trim() !== "")) {
    const row = capturedJsonParse(line);
    const [at, usd] = [field(row, "t"), field(row, "usage", "total_cost_usd")];
    if (isNumber(at) && at >= from && at <= to && isNumber(usd) && Number.isFinite(usd) && usd >= 0)
      sum += usd;
  }
  return sum;
}

function snapshotRubric(
  judgedDir: string,
  task: string,
  sourcePath: string,
): { readonly path: string; readonly hash: string } {
  const dir = assertContainedNoSymlink(judgedDir, join(judgedDir, "rubrics"));
  mkdirSync(dir, { recursive: true });
  const snap = assertContainedNoSymlink(dir, join(dir, `${keyOf(task)}.json`));
  const raw = readFileSync(sourcePath);
  const hash = sha256(raw);
  if (existsSync(snap)) {
    const prevHash = sha256(readFileSync(snap));
    if (prevHash !== hash) {
      throw new Error(
        `${task}: RUBRICS.json changed since snapshot (${prevHash.slice(0, 8)} vs ${hash.slice(0, 8)})`,
      );
    }
    return { path: snap, hash };
  }
  replaceFile(snap, raw.toString("utf8"));
  return { path: snap, hash };
}

const FAILED_JUDGE_SPEND_FILE = ".failed-judge-usd.jsonl";

function failedJudgeUsd(out: string, arm: string): number {
  const file = join(out, "judged", arm, FAILED_JUDGE_SPEND_FILE);
  if (!existsSync(file)) return 0;
  let total = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const row = capturedJsonParse(line);
      const usd = field(row, "usd");
      if (isNumber(usd) && Number.isFinite(usd) && usd > 0) total += usd;
    } catch {
      continue;
    }
  }
  return total;
}

function recordFailedJudgeUsd(judged: string, task: string, usd: number): void {
  if (!Number.isFinite(usd) || usd <= 0) return;
  mkdirSync(judged, { recursive: true });
  appendFileSync(join(judged, FAILED_JUDGE_SPEND_FILE), `${capturedJsonStringify({ task, usd })}\n`);
}

function quarantineDetails(details: string, spendFile: string): void {
  if (existsSync(details)) {
    if (statSync(details).size > 0) renameSync(details, `${details}.judge_failed`);
    else rmSync(details, { force: true });
  }
  rmSync(spendFile, { force: true });
}

function readSavedJudgeUsd(spendFile: string): number | null {
  if (!existsSync(spendFile)) return null;
  const saved = field(readJson(spendFile), "usd");
  return isNumber(saved) && Number.isFinite(saved) && saved >= 0 ? saved : null;
}

async function judge(
  jb: string,
  place: { store: string; judged: string; task: string; label: string; rubricsFile: string },
  how: Judging,
  spend: SpendTracker,
): Promise<{ details: JsonObject; usd: number | null; detailsPath: string } | string> {
  const { apiBase, shimLog, cap } = how;
  const output = join(place.store, place.task, OUTPUT, place.label);
  const details = join(place.store, place.task, "eval_result", `eval_${place.label}`, JUDGE_DETAILS_FILE);
  const spendFile = `${details}.spend.json`;
  const judgePy = join(jb, "eval", "judge.py");
  let usd: number | null = readSavedJudgeUsd(spendFile);
  let attemptUsd = 0;
  let ranJudge = false;
  if (!existsSync(details) || statSync(details).size === 0) {
    const left = spend.remaining();
    if (left !== undefined && left <= 0)
      return `budget cap ($${String(spend.maxUsd)}) reached before judging`;
    mkdirSync(dirname(details), { recursive: true });
    mkdirSync(output, { recursive: true });
    const from = Date.now() / 1000;
    let proxySpent = 0;
    const shimNow = () => (shimLog === undefined ? 0 : shimDollars(shimLog, from, Date.now() / 1000));
    const syncInFlight = (): number => {
      const current = Math.max(proxySpent, shimNow());
      spend.setInFlightJudgeUsd(current);
      return current;
    };
    const proxy = startJudgeBudgetProxy(apiBase, {
      remaining: () => {
        syncInFlight();
        return spend.remaining();
      },
      onSpend: (cost) => {
        proxySpent += cost;
        syncInFlight();
      },
      externalSpent: shimNow,
    });
    ranJudge = true;
    let succeeded = false;
    try {
      const flags = {
        "output-dir": output,
        "rubrics-file": place.rubricsFile,
        "details-file": details,
        "judge-model": JUDGE.model,
        "api-base": proxy.url,
        "max-workers": spend.maxUsd === undefined ? "8" : "1",
        "max-retries": "3",
        "timeout-per-rubric": "240",
        "evaluated-model": place.label,
      };
      const code = await inGroup(
        [
          join(jb, ".venv", "bin", "python"),
          "-c",
          JUDGE_DRIVER,
          judgePy,
          String(cap ?? MAX_CHARS_PER_FILE),
          ...Object.entries(flags).flatMap(([k, v]) => [`--${k}`, v]),
        ],
        {
          cwd: jb,
          env: {
            ...envOf(SCRUB),
            JUDGE_API_KEY: runtimeProcess.env.JUDGE_API_KEY ?? "local-shim",
            JUDGE_REASONING_EFFORT: how.effort,
          },
          stdout: `${details}.log`,
          stderr: `${details}.stderr`,
          timeoutS: JUDGE.timeoutS,
        },
      );
      if (existsSync(`${details}.stderr`)) {
        appendFileSync(`${details}.log`, readFileSync(`${details}.stderr`));
        rmSync(`${details}.stderr`);
      }
      const shimDelta = shimNow();
      attemptUsd = Math.max(proxySpent, shimDelta);
      if (proxy.capped()) return `budget cap ($${String(spend.maxUsd)}) reached during judging`;
      if (spend.maxUsd !== undefined && proxy.unknownCost()) {
        return `unknown judge cost under --max-usd ($${String(spend.maxUsd)})`;
      }
      if (code !== 0) return `judge.py exited ${String(code)}; see ${details}.log`;
      usd = attemptUsd > 0 ? attemptUsd : proxy.unknownCost() ? null : 0;
      if (usd !== null) replaceFile(spendFile, `${capturedJsonStringify({ usd })}\n`);
      succeeded = true;
    } finally {
      proxy.stop();
      attemptUsd = Math.max(attemptUsd, proxySpent, shimNow());
      spend.setInFlightJudgeUsd(0);
      if (!succeeded) {
        if (attemptUsd > 0) recordFailedJudgeUsd(place.judged, place.task, attemptUsd);
        quarantineDetails(details, spendFile);
      }
    }
  }
  const got = readJson(details);
  if (!isRecord(got)) {
    if (ranJudge && attemptUsd > 0) recordFailedJudgeUsd(place.judged, place.task, attemptUsd);
    quarantineDetails(details, spendFile);
    return `${details} holds no judgement`;
  }
  const why = unjudged(got);
  if (why === null) return { details: got, usd, detailsPath: details };
  if (ranJudge && attemptUsd > 0) recordFailedJudgeUsd(place.judged, place.task, attemptUsd);
  quarantineDetails(details, spendFile);
  return why;
}

async function judgeTask(task: string, ctx: ScoreContext): Promise<void> {
  const { jb, store, judged, arm, solve, how, needles, spend } = ctx;
  const label = arm.label(task);
  const output = join(store, task, OUTPUT, label);
  const sourceRubrics = how.rubrics ?? join(jb, "dataset", "main", task, "RUBRICS.json");
  const rubric = snapshotRubric(judged, task, sourceRubrics);
  const log = parseRolloutLog(store, task, label);
  const traj = join(store, task, "model_traj", label);
  const traces = existsSync(traj)
    ? readdirSync(traj).map((name) => readFileSync(join(traj, name), "utf8").toLowerCase())
    : [];
  const peeked = needles.filter((needle) => traces.some((trace) => trace.includes(needle.toLowerCase())));
  const hasOutput = existsSync(output) && readdirSync(output).length > 0;
  if (!hasOutput && isTerminalSolverOutcome(log.lastResult)) {
    const rubricDoc = readJson(rubric.path);
    const rubricsArr = isRecord(rubricDoc) && Array.isArray(rubricDoc.rubrics) ? rubricDoc.rubrics : [];
    const total = rubricsArr.reduce<number>(
      (sum, entry) => sum + (isRecord(entry) && isNumber(entry.weight) ? entry.weight : 0),
      0,
    );
    const record = {
      arm: arm.name,
      harness: arm.harness,
      ...keyIfDefined("portableHarness", arm.portableHarness),
      task,
      label,
      delivered: false,
      terminalOutcome: log.lastResult,
      points: 0,
      total,
      passed: 0,
      rubrics: rubricsArr.length,
      solveUsd: log.costValid ? log.usd : null,
      judgeUsd: 0,
      seconds: log.seconds,
      attempts: log.attempts,
      build: arm.build,
      peeked,
      cut: [],
      rubricHash: rubric.hash,
      judgeHash: how.judgeHash,
      outputHash: sha256("empty"),
      ...keyIfDefined("cap", how.cap),
      ...keysIf(solve !== undefined, () => ({
        runtime: "pi-durable",
        ...(solve?.custom === true ? { solver: solve.solver, effort: solve.effort } : {}),
      })),
      ...keysIf(how.effort !== JUDGE.effort, () => ({ judgeEffort: how.effort })),
    };
    mkdirSync(judged, { recursive: true });
    replaceFile(join(judged, `${keyOf(task)}.json`), `${capturedJsonStringify(record, null, 2)}\n`);
    console.log(
      ctx.blinded
        ? `${task}: [blinded]`
        : `${task}: 0/${String(total)} (${log.lastResult}, no deliverable), $${log.usd.toFixed(4)} solved`,
    );
    return;
  }
  const got = await judge(jb, { store, judged, task, label, rubricsFile: rubric.path }, how, spend);
  if (isString(got)) {
    console.log(`${task}: not judged (${got})`);
    runtimeProcess.exitCode = 1;
    return;
  }
  const cut = cutOf(jb, output, how.cap);
  const outputHash = existsSync(output) ? hashJsonValue(treeContent(output)) : sha256("empty");
  const [criteriaPassed, criteriaTotal] = criteriaFromRubrics(got.details.rubrics);
  const judgeMeta = {
    rubricHash: rubric.hash,
    judgeHash: how.judgeHash,
    outputHash,
    judgeEffort: how.effort,
    cap: how.cap ?? null,
    peeked,
    cut,
  };
  replaceFile(`${got.detailsPath}.meta.json`, `${capturedJsonStringify(judgeMeta, null, 2)}\n`);
  const record = {
    arm: arm.name,
    harness: arm.harness,
    ...keyIfDefined("portableHarness", arm.portableHarness),
    task,
    label,
    delivered: hasOutput,
    ...keyIfDefined("terminalOutcome", isTerminalSolverOutcome(log.lastResult) ? log.lastResult : undefined),
    points: got.details.total_score ?? null,
    total: got.details.max_score ?? null,
    passed: got.details.passed_count ?? null,
    rubrics: got.details.total_count ?? null,
    ...keyIfNotNull("criteriaPassed", criteriaPassed),
    ...keyIfNotNull("criteriaTotal", criteriaTotal),
    solveUsd: log.costValid ? log.usd : null,
    judgeUsd: got.usd,
    seconds: log.seconds,
    attempts: log.attempts,
    build: arm.build,
    peeked,
    cut,
    rubricHash: rubric.hash,
    judgeHash: how.judgeHash,
    outputHash,
    ...keyIfDefined("cap", how.cap),
    ...keysIf(solve !== undefined, () => ({
      runtime: "pi-durable",
      ...(solve?.custom === true ? { solver: solve.solver, effort: solve.effort } : {}),
    })),
    ...keysIf(how.effort !== JUDGE.effort, () => ({ judgeEffort: how.effort })),
  };
  mkdirSync(judged, { recursive: true });
  replaceFile(join(judged, `${keyOf(task)}.json`), `${capturedJsonStringify(record, null, 2)}\n`);
  console.log(
    ctx.blinded
      ? `${task}: [blinded]`
      : `${task}: ${text(record.points)}/${text(record.total)}, $${log.usd.toFixed(4)} solved`,
  );
}

function makeSpendTracker(options: {
  readonly out: string;
  readonly store: string;
  readonly armName: string;
  readonly peer: string | undefined;
  readonly extraArms: readonly string[] | undefined;
  readonly tasks: readonly string[];
  readonly maxUsd: number | undefined;
}): SpendTracker {
  const { out, store, armName, peer, extraArms, tasks, maxUsd } = options;
  let inFlightJudgeUsd = 0;
  const arms = [...new Set([armName, ...(peer === undefined ? [] : [peer]), ...(extraArms ?? [])])];
  const snapshot = () => {
    const judgedRecords = readJudgedStore(out, { includeBlinded: true }).filter((r) => arms.includes(r.arm));
    const judgedSet = new Set(judgedRecords.map((r) => `${r.arm}\0${r.task}`));
    let total = judgedRecords.reduce((sum, r) => sum + r.solveUsd + r.judgeUsd, 0) + inFlightJudgeUsd;
    let unknown = judgedRecords.some((r) => !r.solveUsdKnown || !r.judgeUsdKnown);
    for (const a of arms) {
      total += failedJudgeUsd(out, a);
      for (const t of tasks) {
        if (judgedSet.has(`${a}\0${t}`)) continue;
        const log = parseRolloutLog(store, t, `${a}__${keyOf(t)}`);
        total += log.usd;
        if (!log.costValid) unknown = true;
      }
    }
    return { total, unknown };
  };
  return {
    maxUsd,
    spent: () => snapshot().total,
    remaining: () => (maxUsd === undefined ? undefined : maxUsd - snapshot().total),
    hasUnknownCost: () => snapshot().unknown,
    setInFlightJudgeUsd: (usd) => {
      inFlightJudgeUsd = usd;
    },
  };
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
  const effort = values["judge-effort"] ?? JUDGE.effort;
  if (!JUDGE_EFFORTS.has(effort)) {
    throw new Error(`--judge-effort takes one of ${[...JUDGE_EFFORTS].join(", ")}`);
  }
  const pi = (values.arm ?? "").startsWith(PI);
  if ((values.solver !== undefined || values.effort !== undefined) && !pi) {
    throw new Error("--solver and --effort apply only to native pi: arms");
  }
  if (values.solver !== undefined) modelNamed(values.solver);
  if (values.effort !== undefined && !JUDGE_EFFORTS.has(values.effort)) {
    throw new Error(`--effort takes one of ${[...JUDGE_EFFORTS].join(", ")}`);
  }
  const maxUsd = values["max-usd"] === undefined ? undefined : Number(values["max-usd"]);
  if (maxUsd !== undefined && (!Number.isFinite(maxUsd) || maxUsd <= 0)) {
    throw new Error("--max-usd takes a positive number of dollars");
  }
  if (values.peer !== undefined) validateArmName(values.peer);
  return {
    jb: resolve(values.jb),
    out: resolve(values.out),
    apiBase: values["api-base"],
    cap,
    effort,
    pi,
    maxUsd,
    peer: values.peer,
  };
}

async function runScoreTasks(tasks: readonly string[], ctx: ScoreContext): Promise<void> {
  const { jb, store, judged, arm, spend, config, agent } = ctx;
  const attemptBudget = Number(config.budgetUsd);
  for (const task of tasks.filter((one) => !existsSync(join(judged, `${keyOf(one)}.json`)))) {
    if (spend.maxUsd !== undefined && spend.hasUnknownCost()) {
      console.log(`${task}: unknown solver cost under --max-usd ($${String(spend.maxUsd)}); stopping`);
      runtimeProcess.exitCode = 1;
      break;
    }
    const left = spend.remaining();
    if (left !== undefined && left <= 0) {
      console.log(
        `${task}: budget cap ($${String(spend.maxUsd)}) reached ($${spend.spent().toFixed(2)} spent)`,
      );
      runtimeProcess.exitCode = 1;
      break;
    }
    const label = arm.label(task);
    if (arm.tree !== null && agent !== undefined && !parseRolloutLog(store, task, label).ran) {
      if (left !== undefined && left < attemptBudget) {
        console.log(
          `${task}: budget cap ($${String(spend.maxUsd)}) leaves $${left.toFixed(2)} < $${config.budgetUsd} per-attempt budget; stopping`,
        );
        runtimeProcess.exitCode = 1;
        break;
      }
      try {
        await rollout(
          { jb, store, task, label, maxTaskBudgetUsd: left, stopOnUnknownCost: spend.maxUsd !== undefined },
          arm.tree,
          config,
          agent,
        );
      } catch (error) {
        const msg = ctx.blinded
          ? redactBlindText(errorMessage(error), ctx.blindSecrets)
          : errorMessage(error);
        console.log(`${task}: ${msg}`);
      }
    }
    if (spend.maxUsd !== undefined && spend.hasUnknownCost()) {
      console.log(`${task}: unknown solver cost under --max-usd ($${String(spend.maxUsd)}); stopping`);
      runtimeProcess.exitCode = 1;
      break;
    }
    if (arm.tree !== null && !parseRolloutLog(store, task, label).ran) {
      console.log(`${task}: no rollout ended with a result, a non-result; scoring again rolls it again`);
      runtimeProcess.exitCode = 1;
      continue;
    }
    if (!ctx.solveOnly) await judgeTask(task, ctx);
  }
}

export async function score(values: Values, control: ScoreControl = {}): Promise<void> {
  const run = async (): Promise<void> => {
    const { jb, out, apiBase, cap, effort, pi, maxUsd, peer } = validatedScoreFlags(values);
    if (values.name !== undefined && control.allowBlindSide !== true) {
      const withheld = withheldConfirmationFor(readBlindRegistry(out), values.name);
      if (withheld !== null) {
        throw new Error(
          `${values.name} belongs to blinded confirmation ${withheld}; run it only via compare.ts run --id ${withheld}`,
        );
      }
    }
    const [store, config] = [join(out, "dataset"), pilotConfig(jb)];
    const defaultSolver = `claude/${config.model}`;
    const solve: PiSolve | undefined = pi
      ? {
          solver: values.solver ?? defaultSolver,
          effort: values.effort ?? config.effort,
          custom:
            (values.solver ?? defaultSolver) !== defaultSolver ||
            (values.effort ?? config.effort) !== config.effort,
        }
      : undefined;
    const denyRoots = [out, jb];
    const arm = await armOf(values, out);
    const tasks = tasksOf(values.tasks, JOBBENCH_TASKS);
    const python = join(jb, ".venv", "bin", "python");
    for (const need of [python, join(jb, "eval", "judge.py")]) {
      if (!existsSync(need))
        throw new Error(`${need} is missing: the judge runs as the pilot ran it or not at all`);
    }
    for (const task of tasks) {
      validateTaskId(task);
      const needs = [
        join(jb, "dataset", "main", task, "task_folder", "TASK_INSTRUCTIONS.txt"),
        join(jb, "dataset", "main", task, "RUBRICS.json"),
        arm.tree === null ? join(store, task, OUTPUT, arm.label(task)) : join(arm.tree, HARNESS_DIR),
      ];
      const missing = needs.find((need) => !existsSync(need));
      if (missing !== undefined) throw new Error(`${task}: ${missing} is missing`);
    }
    const blinded = (control.blindSecrets?.length ?? 0) > 0;
    if (arm.tree !== null) {
      const own = await ownPython(arm.tree, config.env, denyRoots);
      if (own !== null && !blinded) console.log(`  tree ${basename(arm.tree)}: ${own}`);
    }
    const judged = assertContainedNoSymlink(out, join(out, "judged", arm.name));
    const judgeHash = sha256OfFile(join(jb, "eval", "judge.py"));
    const runtime = conditionOf({
      ...(pi ? { runtime: "pi-durable" } : {}),
      ...(solve?.custom === true ? { solver: solve.solver, effort: solve.effort } : {}),
      ...(effort !== JUDGE.effort ? { judgeEffort: effort } : {}),
    });
    const rubrics: Record<string, string> = {};
    for (const task of tasks) {
      rubrics[task] = sha256OfFile(values.rubrics ?? join(jb, "dataset", "main", task, "RUBRICS.json"));
    }
    const lock: ConditionLock = {
      arm: arm.name,
      harness: arm.harness,
      portableHarness: arm.portableHarness,
      mode: pi ? "pi" : "claude",
      runtime,
      solver: solve?.solver,
      effort: solve?.effort,
      judgeEffort: effort,
      cap,
      maxUsd,
      peer,
      exportDigest: arm.exportDigest,
      tree: arm.tree !== null && arm.tree !== join(out, "trees", arm.name) ? arm.tree : undefined,
      judgeHash,
      rubrics,
    };
    console.log(
      blinded
        ? `arm ${arm.name}: [blinded], ${String(tasks.length)} tasks into ${judged}`
        : `arm ${arm.name}: ${arm.harness}, ${String(tasks.length)} tasks into ${judged}`,
    );
    if (solve !== undefined && arm.tree !== null) {
      console.log(
        `  solve: ${solve.solver} at ${solve.effort} on pi-durable, inside the harness itself, $${config.budgetUsd} and ${String(config.timeoutS)} s an attempt, 2 attempts`,
      );
      const drySummary = piDry(config, arm.tree, solve, denyRoots);
      console.log(blinded ? "  pi-solve: preflight ok [blinded]" : drySummary);
    }
    console.log(
      `  judge: ${JUDGE.model} at ${effort} through ${apiBase}, one at a time, each file cut at ${String(cap ?? MAX_CHARS_PER_FILE)} characters${maxUsd === undefined ? "" : `, cap $${String(maxUsd)}`}`,
    );
    for (const task of tasks) {
      console.log(
        `  ${task}: ${arm.label(task)} under ${blinded ? "[blinded]" : (arm.tree ?? "stored output")}`,
      );
    }
    if (values["dry-run"] === true) return;
    if (values.yes !== true) {
      throw new Error("scoring starts paid sessions and judgements; --yes is the operator's word for it");
    }
    mkdirSync(judged, { recursive: true });
    writeConditionLock(out, arm.name, lock);
    const installer = ownInstaller(python);
    if (installer !== null) console.log(`  installer: ${installer}`);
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
      shimLog: values["judge-log"],
      rubrics: values.rubrics,
      cap,
      judgeHash,
    };
    const spend = makeSpendTracker({
      out,
      store,
      armName: arm.name,
      peer,
      extraArms: control.budgetArms,
      tasks: [...new Set([...tasks, ...(control.budgetTasks ?? [])])],
      maxUsd,
    });
    const agent = solve === undefined ? undefined : piAgent(config, solve, denyRoots);
    const ctx: ScoreContext = {
      jb,
      store,
      judged,
      arm,
      solve,
      how,
      needles,
      solveOnly: values["solve-only"] === true,
      blinded,
      blindSecrets: control.blindSecrets ?? [],
      spend,
      config,
      agent,
    };
    await runScoreTasks(tasks, ctx);
  };
  let blindFailure: string | null = null;
  try {
    await run();
  } catch (error) {
    if (control.blindSecrets !== undefined && control.blindSecrets.length > 0) {
      blindFailure = redactBlindText(errorMessage(error), control.blindSecrets);
    } else {
      throw error;
    }
  }
  if (blindFailure !== null) throw new Error(blindFailure);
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
    const place = { ...placeOf(values.for), ...keyIfDefined("python", values.python) };
    const arm = await armOf(values, resolve(values.out), place);
    console.log(`arm ${arm.name}: ${arm.harness}, for ${values.for}, under ${arm.tree ?? ""}`);
  } else if (verb === "provision" && values.tree !== undefined && values.for !== undefined) {
    if (values.python !== undefined && !/^3\.\d+$/u.test(values.python)) {
      throw new Error("--python takes a minor, as 3.12");
    }
    const place = { ...placeOf(values.for), ...keyIfDefined("python", values.python) };
    console.log(await provisionTree({ tree: values.tree, place, expectedHarness: values.harness }));
  } else {
    throw new Error("usage: score.ts score|table|spread|tree|provision ...");
  }
}

if (import.meta.main) await main(Bun.argv.slice(2));
