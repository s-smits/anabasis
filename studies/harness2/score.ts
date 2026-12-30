import { usesExternalWebSearch } from "#src/agent/backends/antigravity-auth.ts";
import type { Models, ThinkingLevel } from "@earendil-works/pi-ai";
import { PROGRAMS_OF } from "#src/harness/files.ts";
import { harnessCapabilities, modulesOf, openHarness } from "#src/harness/programs.ts";
import { allowedExternalSymlinkTarget, hasSetup, materializeToolchain, placeOf } from "#src/harness/setup.ts";
import { toolchainSearchDirs } from "#src/sandbox/isolation.ts";
import { summarizeSolvePrograms } from "#src/kernel/call-programs.ts";
import { read } from "#src/kernel/log.ts";
import { billedAll } from "#src/kernel/meter.ts";
import { lastReports } from "#src/kernel/reports.ts";
import { AGENT_DIR, GUIDE_FILE, TOOL_TREE_DIR } from "#src/meta/bundle-layout.ts";
import { carriedTreeDigest, hashJsonValue, sha256, sha256OfFile } from "#src/meta/digest.ts";
import {
  appendFileSync,
  assertContainedNoSymlink,
  containsPath,
  cpSync,
  existsSync,
  hasEscapingSymlinkInTree,
  isContainedRealDir,
  isContainedRegularFile,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  replaceFile,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import {
  isNumber,
  isRecord,
  isString,
  type JsonObject,
  keyIfDefined,
  keyIfNotNull,
  keysIf,
} from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { capturedExecPath, errorMessage, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { basename, dirname, join, resolve } from "#src/meta/path.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { LIMITS, modelNamed } from "#tools/campaign/campaign.ts";
import {
  type ConditionLock,
  joinedConditionLock,
  readBlindRegistry,
  readConditionLock,
  validateArmName,
  withheldConfirmationFor,
  writeConditionLock,
} from "#tools/runs/bench-contract.ts";
import {
  conditionOf,
  criteriaFromRubrics,
  isTerminalSolverOutcome,
  JOBBENCH_TASKS,
  readJudgedStore,
} from "#tools/runs/bench-store.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import {
  assertExactHarnessEntries,
  HARNESS_DIR,
  HERE,
  ownPython,
  placeHarness,
  sourceNamed,
  stripBytecodeDirs,
  stripHostOnly,
} from "../shared/bundle.ts";
import { foreignPrograms, rebuildForeignPython, uvPython } from "../shared/foreign-python.ts";
import { RESULT_FILE, TRACE_FILE } from "../shared/pi-solve.ts";
import {
  DEFAULT_JUDGE_EFFORT,
  DEFAULT_JUDGE_MODEL,
  extractDeliverables,
  JUDGE_EFFORTS,
  judgeDeliverables,
  judgeDetailsFileFor,
  judgeHashOf,
  parseJudgeEffort,
  validateJudgeModel,
} from "./judge.ts";
import {
  envOf,
  inGroup,
  MAX_CHARS_PER_FILE,
  ownInstaller,
  parseRolloutLog,
  pilotConfig,
  REFUSED,
  rollout,
  type RolloutAgent,
  type RunnerConfig,
  SignalAbortError,
  solverEnv,
  validateTaskId,
} from "./runner.ts";
import { field, readJson, redactBlindText, spread, table, tasksOf, text } from "./score-table.ts";

const PI = "pi:";
const AGAIN = "again:";
const OUTPUT = "model_output";
const DENY_SEARCH_DOMAINS = ["huggingface.co", "hf.co"] as const;
const PI_SOLVE = join(import.meta.dir, "..", "shared", "pi-solve.ts");
const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const PI_RESULT = new Map(
  Object.entries({ submitted: "success", budget: "error_max_budget_usd", crash: REFUSED, provider: REFUSED }),
);

type Build = { readonly of: string; readonly usd: number };

interface Arm {
  readonly name: string;
  readonly harness: string;
  readonly againOf?: string | undefined;
  readonly portableHarness?: string | undefined;
  readonly exportDigest?: string | undefined;
  readonly tree: string | null;
  readonly label: (task: string) => string;
  readonly build: Build | null;
}

export type Values = Readonly<{
  [K in keyof typeof OPTIONS]?: (typeof OPTIONS)[K]["type"] extends "boolean" ? boolean : string;
}>;

export interface ScoreControl {
  readonly allowBlindSide?: boolean;
  readonly blindSecrets?: readonly string[];
  readonly budgetArms?: readonly string[];
  readonly budgetTasks?: readonly string[];
  readonly judgeModels?: Models;
  readonly extract?: typeof extractDeliverables;
}

interface Judging {
  readonly model: string;
  readonly effort: ThinkingLevel;
  readonly rubrics: string | undefined;
  readonly cap: number | undefined;
  readonly judgeHash: string;
  readonly models: Models | undefined;
  readonly extract: typeof extractDeliverables | undefined;
}

interface PiSolve {
  readonly solver: string;
  readonly effort: string;
  readonly custom: boolean;
  readonly externalWebSearch: boolean;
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
  "judge-model": { type: "string" },
  "judge-effort": { type: "string" },
  solver: { type: "string" },
  effort: { type: "string" },
  "external-web-search": { type: "boolean" },
  rubrics: { type: "string" },
  "solve-only": { type: "boolean" },
  cap: { type: "string" },
  "max-usd": { type: "string" },
  peer: { type: "string" },
  "dry-run": { type: "boolean" },
  exercise: { type: "boolean" },
  "accept-transfer": { type: "string" },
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

const piLogs = (traj: string): string => join(tmpdir(), `pi-solve-logs-${basename(traj, ".jsonl")}`);

export function piAgent(
  config: RunnerConfig,
  solve?: Pick<PiSolve, "solver" | "effort"> & { readonly externalWebSearch?: boolean },
  denyRoots: readonly string[] = [],
  expectedBuildDigest?: string,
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
        if (
          lstatSync(join(stagedHarness, TOOL_TREE_DIR), { throwIfNoEntry: false })?.isSymbolicLink() !== true
        ) {
          stripHostOnly(stagedHarness);
        }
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
        ...keyIfDefined("expected-build-digest", expectedBuildDigest),
      };
      const wrap = runtimeProcess.env.ANA_SOLVER_WRAP;
      const searchArgs = [
        ...DENY_SEARCH_DOMAINS.flatMap((domain) => ["--deny-domain", domain]),
        ...(solve?.externalWebSearch === true ? ["--external-web-search"] : []),
      ];
      const sandboxArgs =
        runtimeProcess.env.ANA_PI_SOLVE_UNSANDBOXED === "1"
          ? searchArgs
          : ["--sandbox", ...denyRoots.flatMap((root) => ["--deny", root]), ...searchArgs];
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
      if (ending === "build-drift") {
        return {
          turns: 0,
          subtype: "build_drift",
          tools: 0,
          costUsd: 0,
          abort: `pi-solve refused build drift: ${text(field(result, "reason"))}`,
        };
      }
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

export function piDry(
  config: RunnerConfig,
  tree: string,
  solve: Pick<PiSolve, "solver" | "effort" | "externalWebSearch">,
  denyRoots: readonly string[],
  expectedBuildDigest?: string,
): string {
  const scratch = mkdtempSync(join(tmpdir(), "pi-dry-"));
  const traj = join(scratch, `${basename(scratch)}.jsonl`);
  try {
    const argv = piAgent(config, solve, denyRoots, expectedBuildDigest).argv({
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
    const builtDir = text(field(result, "toolBuild")).trim();
    const realBuiltDir = builtDir === "" ? null : real(builtDir);
    const allowedBins = [
      ...toolchainSearchDirs(join(piLogs(traj), HARNESS_DIR, TOOL_TREE_DIR)),
      ...toolchainSearchDirs(join(tree, HARNESS_DIR, TOOL_TREE_DIR), builtDir === "" ? null : builtDir),
    ]
      .filter(existsSync)
      .map(real);
    if (allowedBins.length > 0) {
      const inBins = (path: string) => allowedBins.some((bin) => path === bin || path.startsWith(`${bin}/`));
      const escaped = found.filter((line) => {
        const parent = real(dirname(line));
        if (!inBins(parent)) return true;
        const target = real(line);
        if (inBins(target)) return false;
        const stat = lstatSync(line, { throwIfNoEntry: false });
        return !(
          stat?.isSymbolicLink() === true &&
          realBuiltDir !== null &&
          containsPath(parent, realBuiltDir) &&
          allowedExternalSymlinkTarget(target, [REPO_ROOT, ...denyRoots])
        );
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

const MOVED = `Your tools, libraries and guide were moved here from another machine. Do all of them work properly?

Test everything before real work depends on it. You have most of an hour, so leave nothing out for lack of time. Run every executable in .toolchain/bin/ (using --help and its CLI flags on small inputs) and import every module under .toolchain/lib/ (exercising at least one function on small data you make in this folder and in every file format they read). Stay with each executable until one call on sound input ends without an error: a refused input, a fault it was meant to find or a mistake in your own test script proves little. Follow the steps of your guide once from start to finish. Include a path with a space, a missing value and a wrong input, and check at least one result of each tool against a value you work out another way. Leave the installed files as they are.

Report back in \`report.md\` in this folder. Begin with the line \`Broken by the move: none\`, or name there every tool and function that fails because of this machine: a path, a missing program or library, another system or version. Then give one row for each tool and function: works or fails, the exact command and the exact error. List faults a tool would have on any machine apart from those, and name what you could not test. Then submit.`;

const LEGACY_PI_EFFORT = "high";
const VERDICT_FILE = "verdict.json";

export async function exercise(
  agent: RolloutAgent | undefined,
  { tree: treeDir, harness, exportDigest = harness }: Pick<Arm, "tree" | "harness" | "exportDigest">,
  config: RunnerConfig,
  out: string,
  options: { readonly buildDigest?: string | undefined; readonly acceptTransfer?: string | undefined } = {},
): Promise<void> {
  if (agent === undefined || treeDir === null) throw new Error("--exercise takes a native pi arm");
  const into = assertContainedNoSymlink(out, join(out, "exercised", exportDigest.slice(0, 16)));
  const [report, trace, verdictFile] = [
    join(into, "report.md"),
    join(into, `${basename(into)}.jsonl`),
    join(into, VERDICT_FILE),
  ];
  const prev = readJson(verdictFile);
  const sameDigests =
    isRecord(prev) &&
    prev.exportDigest === exportDigest &&
    (prev.buildDigest ?? undefined) === options.buildDigest;
  if (sameDigests && prev.cleared === true) {
    return console.log(`  the moved tools were cleared before: ${verdictFile}`);
  }
  const accepted = options.acceptTransfer?.trim() ?? "";
  if (sameDigests && accepted !== "") {
    replaceFile(verdictFile, `${capturedJsonStringify({ ...prev, acceptedReason: accepted }, null, 2)}\n`);
    return console.log(`  the moved tools were accepted with reason: ${accepted}`);
  }
  mkdirSync(into, { recursive: true });
  const workspace = mkdtempSync(join(tmpdir(), "ana-moved-"));
  try {
    const argv = agent.argv({ prompt: MOVED, treeDir, workspace, traj: trace, budgetUsd: config.budgetUsd });
    await inGroup(argv, {
      cwd: workspace,
      env: solverEnv(config),
      stdout: trace,
      stderr: join(into, "stderr.log"),
      timeoutS: config.timeoutS,
    });
    const { subtype, turns, costUsd } = agent.seen(trace);
    const currentReport = join(workspace, "report.md");
    const said = isContainedRegularFile(workspace, currentReport) ? readFileSync(currentReport, "utf8") : "";
    if (said !== "") cpSync(currentReport, report);
    else rmSync(report, { force: true });
    const okCalls =
      subtype === "success"
        ? read(trace).filter(({ kind, data }) => kind === "solve.call" && data.isError !== true)
        : [];
    const commands = okCalls
      .filter(({ data }) => data.tool === "bash")
      .map(({ data }) => text(field(data.args, "command")));
    const harnessDir = join(treeDir, HARNESS_DIR);
    const opened = await openHarness(harnessDir);
    const programs = harnessCapabilities(harnessDir, opened).programIndex.map(({ name }) => name);
    const parsed = summarizeSolvePrograms(
      okCalls.map(({ data }) => ({ tool: text(data.tool), args: data.args ?? null, isError: false })),
      programs,
    );
    const idle = parsed.filter(({ substantiveCalls }) => substantiveCalls === 0).map(({ name }) => name);
    const modules = modulesOf(harnessDir).map(({ name }) => name);
    const untestedLibraries = modules.filter((mod) => {
      const escaped = mod.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const re = new RegExp(`\\b(?:import|from)\\s+${escaped}\\b`, "u");
      return !commands.some((cmd) => re.test(cmd));
    });
    const cleared =
      subtype === "success" &&
      idle.length === 0 &&
      untestedLibraries.length === 0 &&
      /^Broken by the move: none\b/u.test(said.trimStart());
    replaceFile(
      verdictFile,
      `${capturedJsonStringify(
        {
          cleared,
          exportDigest,
          ...keyIfDefined("buildDigest", options.buildDigest),
          idle,
          untestedLibraries,
          ...(accepted !== "" ? { acceptedReason: accepted } : {}),
        },
        null,
        2,
      )}\n`,
    );
    console.log(`  the moved tools, tried in ${String(turns)} turns for $${String(costUsd)}:\n${said}`);
    if (!cleared && accepted === "")
      throw new Error(
        `the moved tools are not cleared (${subtype}; never ran cleanly: ${idle.join(", ") || "none"}${untestedLibraries.length === 0 ? "" : `; untested libraries: ${untestedLibraries.join(", ")}`}): read ${into}, repair the move, or pass --accept-transfer "<reason>"`,
      );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

async function exportPiTree(
  into: string,
  source: ReturnType<typeof sourceNamed>,
  place: ReturnType<typeof placeOf>,
): Promise<void> {
  const part = `${into}.part-${String(runtimeProcess.pid)}`;
  const hDir = join(part, HARNESS_DIR);
  try {
    const origin = await placeHarness(hDir, source);
    const harnessDigest = (await openHarness(hDir)).digest;
    const { guideStripped } = stripHostOnly(hDir);
    const toolTree = join(hDir, TOOL_TREE_DIR);
    const hasTools = existsSync(toolTree);
    const rebuilt =
      hasTools && !hasSetup(toolTree) ? await rebuildForeignPython(toolTree, place, uvPython(place)) : null;
    stripBytecodeDirs(hDir);
    if (hasTools) await foreignPrograms(toolTree, place);
    assertExactHarnessEntries(hDir);
    const portableHarness = (await openHarness(hDir)).digest;
    const toolchainDigest = hasTools ? carriedTreeDigest(toolTree) : null;
    const exportDigest = carriedTreeDigest(hDir);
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
          ...keyIfDefined("guideStripped", guideStripped ? true : undefined),
          ...keyIfNotNull("rebuilt", rebuilt === null ? null : { for: place.name, ...rebuilt }),
        },
        null,
        2,
      )}\n`,
    );
    renameSync(part, into);
  } catch (error) {
    rmSync(part, { recursive: true, force: true });
    throw error;
  }
}

async function validateExportedTree(
  into: string,
  place: ReturnType<typeof placeOf>,
  requireMetaFile: boolean,
) {
  if (hasEscapingSymlinkInTree(into)) throw new Error(`${into}: escaping symlink inside exported tree`);
  const metaPath = join(into, "export.json");
  if (requireMetaFile && !isContainedRegularFile(into, metaPath))
    throw new Error(`${into}: missing or symlinked export.json`);
  const record = readJson(metaPath);
  if (!isRecord(record) || record.mode !== "pi")
    throw new Error(
      `${into} is not a native pi tree (mode=${text(field(record, "mode")) || "claude"}); choose another --name`,
    );
  if (Array.isArray(record.stripped) && record.stripped.length > 0)
    throw new Error(
      `${into}: legacy stripped export (${record.stripped.map(String).join(", ")}); re-export cleanly`,
    );
  const hDir = join(into, HARNESS_DIR);
  assertExactHarnessEntries(hDir);
  const actualDigest = carriedTreeDigest(hDir);
  const exportDigest = isString(record.exportDigest) ? record.exportDigest : undefined;
  if (exportDigest !== undefined && actualDigest !== exportDigest)
    throw new Error(
      `${into}: exportDigest mismatch (${actualDigest.slice(0, 8)} vs ${exportDigest.slice(0, 8)})`,
    );
  const opened = await openHarness(hDir);
  const toolchain = "toolchain" in record ? record.toolchain : join(HARNESS_DIR, TOOL_TREE_DIR);
  const ownTree = isString(toolchain) ? assertContainedNoSymlink(into, join(into, toolchain)) : null;
  if (ownTree !== null) await foreignPrograms(ownTree, place);
  return { record, opened, ownTree, exportDigest: exportDigest ?? actualDigest };
}

export async function provisionTree(options: {
  readonly tree: string;
  readonly place: ReturnType<typeof placeOf>;
  readonly expectedHarness?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}): Promise<string> {
  const into = resolve(options.tree);
  if (!isContainedRealDir(dirname(into), into)) throw new Error(`${into}: tree must be a real directory`);
  const { record, opened, ownTree } = await validateExportedTree(into, options.place, true);
  const expected = options.expectedHarness;
  if (expected !== undefined && expected !== "") {
    if (expected.startsWith(PROGRAMS_OF)) {
      if (record.programsOf !== expected.slice(PROGRAMS_OF.length))
        throw new Error(`${into}: export.json programsOf disagrees with ${expected.slice(0, 20)}`);
      if (lstatSync(join(into, HARNESS_DIR, AGENT_DIR, GUIDE_FILE), { throwIfNoEntry: false }) !== undefined)
        throw new Error(`${into}: programs-of control tree cannot carry ${GUIDE_FILE}`);
    } else if (record.harness !== expected) {
      throw new Error(`${into}: export.json harness disagrees with ${expected.slice(0, 8)}`);
    }
  }
  const toolBuild = hasSetup(ownTree)
    ? (await materializeToolchain(ownTree, { repoRoot: REPO_ROOT })).buildDir
    : null;
  const py = await ownPython(into, options.env ?? envOf([]), [], toolBuild);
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
  const { record, opened, exportDigest } = await validateExportedTree(into, place, false);
  const digest = record.harness ?? opened.digest;
  const priced = `${into}.build.json`;
  let build: Build | null = null;
  if (existsSync(priced)) {
    const raw = readJson(priced);
    const [of, usd] = [field(raw, "of"), field(raw, "usd")];
    if (!isString(of) || !isNumber(usd)) throw new Error(`${priced} names no build`);
    build = { of, usd };
  }
  return {
    name,
    harness: isString(digest) ? digest : into,
    portableHarness: opened.digest,
    exportDigest,
    tree: into,
    build,
    label: (task) => `${name}__${keyOf(task)}`,
  };
}

async function armOf(values: Values, out: string, place = HERE): Promise<Arm> {
  const { arm = "", name = "" } = values;
  validateArmName(name);
  if (arm.startsWith(AGAIN)) {
    return {
      name,
      harness: arm,
      againOf: arm.slice(AGAIN.length),
      tree: null,
      label: (task) => `${name}__${keyOf(task)}`,
      build: null,
    };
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
    let usd = 0;
    if (from !== "starter" && from !== "base") {
      const events = read(await logAcross(from));
      const meta = readJson(join(into, "export.json"));
      const target = isRecord(meta) && isString(meta.harness) ? meta.harness : null;
      const last =
        target === null
          ? undefined
          : lastReports(events, "all").findLast(({ data }) => data.fresh === target || data.old === target);
      usd = billedAll(events, last === undefined ? events.length : last.index + 1);
    }
    const ofName = basename(from) === "log.jsonl" ? basename(dirname(from)) : basename(from);
    replaceFile(priced, `${capturedJsonStringify({ of: ofName, usd })}\n`);
  }
  return await exportedTreeArm(name, into, place);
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

function failedJudgeSpend(out: string, arm: string): { readonly total: number; readonly unknown: boolean } {
  const file = join(out, "judged", arm, FAILED_JUDGE_SPEND_FILE);
  if (!existsSync(file)) return { total: 0, unknown: false };
  let total = 0;
  let unknown = false;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const row = capturedJsonParse(line);
      const usd = field(row, "usd");
      if (usd === null) unknown = true;
      else if (isNumber(usd) && Number.isFinite(usd) && usd > 0) total += usd;
      else if (usd !== 0) unknown = true;
    } catch {
      unknown = true;
    }
  }
  return { total, unknown };
}

function recordFailedJudgeUsd(judged: string, task: string, usd: number, unknownCost: boolean): void {
  const validUsd = Number.isFinite(usd) && usd > 0;
  if (!validUsd && !unknownCost) return;
  mkdirSync(judged, { recursive: true });
  appendFileSync(
    join(judged, FAILED_JUDGE_SPEND_FILE),
    `${capturedJsonStringify({ task, usd: unknownCost ? null : usd })}\n`,
  );
}

function runtimeFields(solve: PiSolve | undefined, judgeModel: string, effort: string): JsonObject {
  return {
    ...keysIf(solve !== undefined, () => ({
      runtime: "pi-durable",
      ...(solve?.custom === true ? { solver: solve.solver, effort: solve.effort } : {}),
      ...(solve?.externalWebSearch === true ? { externalWebSearch: true } : {}),
    })),
    ...keysIf(judgeModel !== DEFAULT_JUDGE_MODEL, () => ({ judgeModel })),
    ...keysIf(effort !== DEFAULT_JUDGE_EFFORT, () => ({ judgeEffort: effort })),
  };
}

async function judgeTask(task: string, ctx: ScoreContext): Promise<string | null> {
  const { jb, store, judged, arm, solve, how, needles, spend } = ctx;
  const label = arm.label(task);
  const output = join(store, task, OUTPUT, label);
  const sourceRubrics = how.rubrics ?? join(jb, "dataset", "main", task, "RUBRICS.json");
  const rubric = snapshotRubric(judged, task, sourceRubrics);
  const log = parseRolloutLog(store, task, label);
  const ownTraj = join(store, task, "model_traj", label);
  const traj =
    !existsSync(ownTraj) && arm.againOf !== undefined
      ? join(store, task, "model_traj", `${arm.againOf}__${keyOf(task)}`)
      : ownTraj;
  const traces = existsSync(traj)
    ? readdirSync(traj).map((name) => readFileSync(join(traj, name), "utf8").toLowerCase())
    : [];
  const peeked = needles.filter((needle) => traces.some((trace) => trace.includes(needle.toLowerCase())));
  const hasOutput = existsSync(output) && readdirSync(output).length > 0;
  const common = {
    arm: arm.name,
    harness: arm.harness,
    ...keyIfDefined("portableHarness", arm.portableHarness),
    task,
    label,
    solveUsd: log.costValid ? log.usd : null,
    ...keyIfDefined("reservedUsd", log.reservedUsd > 0 ? log.reservedUsd : undefined),
    seconds: log.seconds,
    attempts: log.attempts,
    build: arm.build,
    peeked,
    rubricHash: rubric.hash,
    judgeHash: how.judgeHash,
    ...keyIfDefined("cap", how.cap),
    ...runtimeFields(solve, how.model, how.effort),
  };
  const writeRecord = (record: JsonObject, line: string): void => {
    mkdirSync(judged, { recursive: true });
    replaceFile(join(judged, `${keyOf(task)}.json`), `${capturedJsonStringify(record, null, 2)}\n`);
    console.log(ctx.blinded ? `${task}: [blinded]` : line);
  };
  if (!hasOutput && isTerminalSolverOutcome(log.lastResult)) {
    const rubricDoc = readJson(rubric.path);
    const rubricsArr = isRecord(rubricDoc) && Array.isArray(rubricDoc.rubrics) ? rubricDoc.rubrics : [];
    const total = rubricsArr.reduce<number>(
      (sum, entry) => sum + (isRecord(entry) && isNumber(entry.weight) ? entry.weight : 0),
      0,
    );
    writeRecord(
      {
        ...common,
        delivered: false,
        terminalOutcome: log.lastResult,
        points: 0,
        total,
        passed: 0,
        rubrics: rubricsArr.length,
        judgeUsd: 0,
        cut: [],
        outputHash: sha256("empty"),
      },
      `${task}: 0/${String(total)} (${log.lastResult}, no deliverable), $${log.usd.toFixed(4)} solved`,
    );
    return null;
  }
  const detailsPath = join(store, task, "eval_result", `eval_${label}`, judgeDetailsFileFor(how.model));
  const got = await judgeDeliverables({
    jb,
    outputDir: output,
    rubricsFile: rubric.path,
    detailsPath,
    evaluatedModel: label,
    judgeModel: how.model,
    effort: how.effort,
    cap: how.cap,
    spend,
    models: how.models,
    extract: how.extract,
  });
  if ("error" in got) {
    recordFailedJudgeUsd(judged, task, got.spentUsd, got.unknownCost);
    const note = got.error.startsWith("ERROR:") ? got.error : `ERROR: COULD NOT JUDGE (${got.error})`;
    console.log(ctx.blinded ? `${task}: not judged ([blinded])` : `${task}: not judged (${got.error})`);
    runtimeProcess.exitCode = 1;
    return ctx.blinded ? `ERROR: COULD NOT JUDGE (${task})` : `${task}: ${note}`;
  }
  const outputHash = existsSync(output) ? carriedTreeDigest(output) : sha256("empty");
  const criteria = criteriaFromRubrics(got.details.rubrics);
  const judgeMeta = {
    rubricHash: rubric.hash,
    judgeHash: how.judgeHash,
    outputHash,
    judgeModel: how.model,
    judgeEffort: how.effort,
    cap: how.cap ?? null,
    peeked,
    cut: got.cut.map((item) => ({ ...item })),
    usage: { ...got.usage },
    ...(got.retries > 0 ? { retries: got.retries, maxAttempts: got.maxAttempts } : {}),
  };
  replaceFile(`${got.detailsPath}.meta.json`, `${capturedJsonStringify(judgeMeta, null, 2)}\n`);
  const points = got.details.total_score ?? null;
  const total = got.details.max_score ?? null;
  const totalIn = got.usage.input + got.usage.cacheRead + got.usage.cacheWrite;
  const cacheNote = totalIn > 0 ? `, cache ${((100 * got.usage.cacheRead) / totalIn).toFixed(0)}%` : "";
  const judgeUsdNote = got.usd === null ? "" : `, $${got.usd.toFixed(4)} judged`;
  writeRecord(
    {
      ...common,
      delivered: hasOutput,
      ...keyIfDefined(
        "terminalOutcome",
        isTerminalSolverOutcome(log.lastResult) ? log.lastResult : undefined,
      ),
      points,
      total,
      passed: got.details.passed_count ?? null,
      rubrics: got.details.total_count ?? null,
      ...(criteria === null ? {} : { criteriaPassed: criteria[0], criteriaTotal: criteria[1] }),
      judgeUsd: got.usd,
      cut: got.cut.map((item) => ({ ...item })),
      outputHash,
    },
    `${task}: ${text(points)}/${text(total)}, $${log.usd.toFixed(4)} solved${judgeUsdNote}${cacheNote}`,
  );
  if (got.maxAttempts > 1) {
    return `WARNING: ${task} judged after ${String(got.maxAttempts)} tries (${String(got.retries)} ${got.retries === 1 ? "retry" : "retries"})`;
  }
  return null;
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
    let total =
      judgedRecords.reduce((sum, r) => sum + r.solveUsd + r.reservedUsd + r.judgeUsd, 0) + inFlightJudgeUsd;
    let unknown = judgedRecords.some((r) => !r.spendKnown);
    for (const a of arms) {
      const failed = failedJudgeSpend(out, a);
      total += failed.total;
      if (failed.unknown) unknown = true;
      for (const t of tasks) {
        if (judgedSet.has(`${a}\0${t}`)) continue;
        const log = parseRolloutLog(store, t, `${a}__${keyOf(t)}`);
        total += log.usd + log.reservedUsd;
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

function validatedScoreFlags(values: Values, judgeModels?: Models) {
  if (values.out === undefined || values.jb === undefined) {
    throw new Error("score needs --arm, --name, --out and --jb");
  }
  if (values.for !== undefined || values.python !== undefined) {
    throw new Error("--for and --python are the tree verb's; a rollout runs on this machine");
  }
  const cap = capOf(values.cap);
  if (cap !== undefined && !(values.arm ?? "").startsWith(AGAIN)) {
    throw new Error("--cap judges only an again: arm, so no official record is made under another cut");
  }
  const judgeModel = values["judge-model"] ?? DEFAULT_JUDGE_MODEL;
  validateJudgeModel(judgeModel, judgeModels);
  const effort = parseJudgeEffort(values["judge-effort"]);
  const pi = (values.arm ?? "").startsWith(PI);
  if ((values.solver !== undefined || values.effort !== undefined) && !pi) {
    throw new Error("--solver and --effort apply only to native pi: arms");
  }
  if (values["external-web-search"] === true && !pi) {
    throw new Error("--external-web-search applies only to native pi: arms");
  }
  if (values.solver !== undefined) modelNamed(values.solver);
  if (values.effort !== undefined && !JUDGE_EFFORTS.has(values.effort)) {
    throw new Error(`--effort takes one of ${[...JUDGE_EFFORTS.keys()].join(", ")}`);
  }
  const maxUsd = values["max-usd"] === undefined ? undefined : Number(values["max-usd"]);
  if (maxUsd !== undefined && (!Number.isFinite(maxUsd) || maxUsd <= 0)) {
    throw new Error("--max-usd takes a positive number of dollars");
  }
  if (values.peer !== undefined) validateArmName(values.peer);
  return {
    jb: resolve(values.jb),
    out: resolve(values.out),
    cap,
    judgeModel,
    effort,
    pi,
    maxUsd,
    peer: values.peer,
  };
}

async function runScoreTasks(tasks: readonly string[], ctx: ScoreContext): Promise<void> {
  const { jb, store, judged, arm, spend, config, agent } = ctx;
  const attemptBudget = Number(config.budgetUsd);
  const probes: string[] = [];
  let newlyJudged = 0;
  let rolloutsAttempted = 0;
  let rolloutsRefused = 0;
  const unknownBudgetStop = (task: string) => {
    if (spend.maxUsd === undefined || !spend.hasUnknownCost()) return false;
    console.log(`${task}: unknown solver cost under --max-usd ($${String(spend.maxUsd)}); stopping`);
    runtimeProcess.exitCode = 1;
    return true;
  };
  for (const task of tasks.filter((one) => !existsSync(join(judged, `${keyOf(one)}.json`)))) {
    if (unknownBudgetStop(task)) break;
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
      rolloutsAttempted += 1;
      try {
        await rollout(
          { jb, store, task, label, maxTaskBudgetUsd: left, stopOnUnknownCost: spend.maxUsd !== undefined },
          arm.tree,
          config,
          agent,
        );
      } catch (error) {
        if (error instanceof SignalAbortError) {
          runtimeProcess.exitCode = error.exitCode;
          throw error;
        }
        const msg = errorMessage(error);
        console.log(`${task}: ${ctx.blinded ? redactBlindText(msg, ctx.blindSecrets) : msg}`);
      }
    }
    if (unknownBudgetStop(task)) break;
    if (arm.tree !== null && !parseRolloutLog(store, task, label).ran) {
      rolloutsRefused += 1;
      console.log(`${task}: no rollout ended with a result, a non-result; scoring again rolls it again`);
      runtimeProcess.exitCode = 1;
      continue;
    }
    if (!ctx.solveOnly) {
      try {
        const probe = await judgeTask(task, ctx);
        if (probe !== null) probes.push(probe);
        if (existsSync(join(judged, `${keyOf(task)}.json`))) newlyJudged += 1;
      } catch (error) {
        const msg = errorMessage(error);
        const shown = ctx.blinded ? redactBlindText(msg, ctx.blindSecrets) : msg;
        console.log(`${task}: not judged (${shown})`);
        probes.push(ctx.blinded ? `ERROR: COULD NOT JUDGE (${task})` : `${task}: ERROR: ${shown}`);
        runtimeProcess.exitCode = 1;
      }
    }
  }
  if (rolloutsAttempted > 0 && rolloutsRefused === rolloutsAttempted && newlyJudged === 0) {
    runtimeProcess.exitCode = 2;
  }
  for (const line of probes) console.log(line);
}

function preflightExtractor(jb: string): void {
  const scratch = mkdtempSync(join(tmpdir(), "ana-extract-preflight-"));
  try {
    writeFileSync(join(scratch, "probe.txt"), "ok\n");
    extractDeliverables(jb, scratch);
    const xlrd = runSync([join(jb, ".venv", "bin", "python"), "-c", "import xlrd"], { timeout: 15_000 });
    if (xlrd.exitCode !== 0) {
      throw new Error(
        `judge venv at ${jb}/.venv is missing xlrd (required to extract .xls deliverables): ${decodeOutput(xlrd.stderr).trim()}`,
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function solverHashOf(): string {
  const lock = join(REPO_ROOT, "bun.lock");
  return hashJsonValue({
    src: carriedTreeDigest(join(REPO_ROOT, "src")),
    shared: carriedTreeDigest(join(REPO_ROOT, "studies", "shared")),
    runner: sha256OfFile(join(import.meta.dir, "runner.ts")),
    lock: existsSync(lock) ? sha256OfFile(lock) : null,
  });
}

function pythonPackagesPin(): string | undefined {
  const py = runtimeProcess.env.ANA_PYTHON?.trim() ?? "";
  const pkgs = (runtimeProcess.env.ANA_PYTHON_PACKAGES ?? "")
    .split(/[\s,]+/u)
    .filter(Boolean)
    .toSorted()
    .join(",");
  return py === "" && pkgs === "" ? undefined : `${py}|${pkgs}`;
}

function piSolveOf(
  source:
    | {
        readonly solver?: string | undefined;
        readonly effort?: string | undefined;
        readonly externalWebSearch?: boolean | undefined;
      }
    | undefined,
  config: RunnerConfig,
  requireExplicit: boolean,
): PiSolve | undefined {
  if (source === undefined) return undefined;
  const defaultSolver = `claude/${config.model}`;
  if (requireExplicit && (source.solver === undefined || source.effort === undefined)) {
    throw new Error("native pi: arms require explicit --solver <provider/model> and --effort <level>");
  }
  const solver = source.solver ?? defaultSolver;
  const effort = source.effort ?? LEGACY_PI_EFFORT;
  const provider = source.solver === undefined ? "claude" : modelNamed(source.solver).provider;
  return {
    solver,
    effort,
    custom: solver !== defaultSolver || effort !== LEGACY_PI_EFFORT,
    externalWebSearch: source.externalWebSearch === true && usesExternalWebSearch(provider),
  };
}

function buildConditionLock(args: {
  readonly arm: Arm;
  readonly solve: PiSolve | undefined;
  readonly pi: boolean;
  readonly sandboxed: boolean | undefined;
  readonly judgeModel: string;
  readonly effort: string;
  readonly cap: number | undefined;
  readonly maxUsd: number | undefined;
  readonly peer: string | undefined;
  readonly buildDigest: string | undefined;
  readonly out: string;
  readonly judgeHash: string;
  readonly transferAccepted: string | undefined;
  readonly rubrics: Readonly<Record<string, string>>;
}): ConditionLock {
  const { arm, solve, pi, sandboxed, judgeModel, effort, cap, maxUsd, peer, buildDigest, out } = args;
  return {
    arm: arm.name,
    harness: arm.harness,
    portableHarness: arm.portableHarness,
    mode: solve !== undefined ? "pi" : "claude",
    runtime: conditionOf(runtimeFields(solve, judgeModel, effort)),
    solver: solve?.solver,
    effort: solve?.effort,
    ...(solve?.externalWebSearch === true ? { externalWebSearch: true as const } : {}),
    ...(judgeModel !== DEFAULT_JUDGE_MODEL ? { judgeModel } : {}),
    judgeEffort: effort,
    cap,
    maxUsd,
    peer,
    exportDigest: arm.exportDigest,
    buildDigest,
    tree: arm.tree !== null && arm.tree !== join(out, "trees", arm.name) ? arm.tree : undefined,
    judgeHash: args.judgeHash,
    ...(pi ? { solverHash: solverHashOf(), pythonPackages: pythonPackagesPin(), sandboxed } : {}),
    ...keyIfDefined("transferAccepted", args.transferAccepted),
    rubrics: args.rubrics,
  };
}

export async function score(values: Values, control: ScoreControl = {}): Promise<void> {
  const run = async (): Promise<void> => {
    const { jb, out, cap, judgeModel, effort, pi, maxUsd, peer } = validatedScoreFlags(
      values,
      control.judgeModels,
    );
    if (values.name !== undefined && control.allowBlindSide !== true) {
      const withheld = withheldConfirmationFor(readBlindRegistry(out), values.name);
      if (withheld !== null) {
        throw new Error(
          `${values.name} belongs to blinded confirmation ${withheld}; run it only via compare.ts run --id ${withheld}`,
        );
      }
    }
    const [store, config] = [assertContainedNoSymlink(out, join(out, "dataset")), pilotConfig(jb)];
    const denyRoots = [out, jb];
    const arm = await armOf(values, out);
    const prevLock = arm.againOf === undefined ? null : readConditionLock(out, arm.againOf).lock;
    const solve = piSolveOf(
      pi
        ? { solver: values.solver, effort: values.effort, externalWebSearch: values["external-web-search"] }
        : prevLock?.mode === "pi"
          ? prevLock
          : undefined,
      config,
      pi,
    );
    const sandboxed = pi ? runtimeProcess.env.ANA_PI_SOLVE_UNSANDBOXED !== "1" : undefined;
    if (pi && values["dry-run"] !== true && values.yes === true && sandboxed !== true) {
      throw new Error("refusing unsandboxed scored pi: run (unset ANA_PI_SOLVE_UNSANDBOXED)");
    }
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
    let buildDigest: string | undefined;
    if (arm.tree !== null) {
      const ownTree = join(arm.tree, HARNESS_DIR, TOOL_TREE_DIR);
      const built = !hasSetup(ownTree)
        ? null
        : await materializeToolchain(ownTree, { repoRoot: REPO_ROOT, otherTrees: denyRoots });
      const toolBuild = built?.buildDir ?? null;
      buildDigest = built?.outputDigest ?? undefined;
      const own = await ownPython(arm.tree, config.env, denyRoots, toolBuild);
      if (own !== null && !blinded) console.log(`  tree ${basename(arm.tree)}: ${own}`);
    }
    const judged = assertContainedNoSymlink(out, join(out, "judged", arm.name));
    const judgeHash = judgeHashOf(jb);
    const rubrics = Object.fromEntries(
      tasks.map((task) => [
        task,
        sha256OfFile(values.rubrics ?? join(jb, "dataset", "main", task, "RUBRICS.json")),
      ]),
    );
    const rawAccept = values["accept-transfer"]?.trim() ?? "";
    const transferAccepted = rawAccept === "" ? undefined : rawAccept;
    const lock = buildConditionLock({
      arm,
      solve,
      pi,
      sandboxed,
      judgeModel,
      effort,
      cap,
      maxUsd,
      peer,
      buildDigest,
      out,
      judgeHash,
      transferAccepted,
      rubrics,
    });
    console.log(
      `arm ${arm.name}: ${blinded ? "[blinded]" : arm.harness}, ${String(tasks.length)} tasks into ${judged}`,
    );
    if (solve !== undefined && arm.tree !== null) {
      console.log(
        `  solve: ${solve.solver} at ${solve.effort} on pi-durable, inside the harness itself, $${config.budgetUsd} and ${String(config.timeoutS)} s an attempt, 2 attempts`,
      );
      const drySummary = piDry(config, arm.tree, solve, denyRoots, buildDigest);
      console.log(blinded ? "  pi-solve: preflight ok [blinded]" : drySummary);
    }
    console.log(
      `  judge: ${judgeModel} at ${effort}, native cached (5m), each file cut at ${String(cap ?? MAX_CHARS_PER_FILE)} characters${maxUsd === undefined ? "" : `, cap $${String(maxUsd)}`}`,
    );
    for (const task of tasks)
      console.log(
        `  ${task}: ${arm.label(task)} under ${blinded ? "[blinded]" : (arm.tree ?? "stored output")}`,
      );
    joinedConditionLock(out, arm.name, lock);
    if (values["dry-run"] === true) return;
    if (values.yes !== true)
      throw new Error("scoring starts paid sessions and judgements; --yes is the operator's word for it");
    const agent = !pi || solve === undefined ? undefined : piAgent(config, solve, denyRoots, buildDigest);
    if (values.exercise === true)
      return await exercise(agent, arm, config, out, { buildDigest, acceptTransfer: transferAccepted });
    mkdirSync(judged, { recursive: true });
    writeConditionLock(out, arm.name, lock);
    const installer = ownInstaller(python);
    if (installer !== null) console.log(`  installer: ${installer}`);
    if (values["solve-only"] !== true && control.extract === undefined) preflightExtractor(jb);
    await runScoreTasks(tasks, {
      jb,
      store,
      judged,
      arm,
      solve,
      how: {
        model: judgeModel,
        effort,
        rubrics: values.rubrics,
        cap,
        judgeHash,
        models: control.judgeModels,
        extract: control.extract,
      },
      needles: [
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
        "jobbench",
        "job bench",
      ],
      solveOnly: values["solve-only"] === true,
      blinded,
      blindSecrets: control.blindSecrets ?? [],
      spend: makeSpendTracker({
        out,
        store,
        armName: arm.name,
        peer,
        extraArms: control.budgetArms,
        tasks: [...new Set([...tasks, ...(control.budgetTasks ?? [])])],
        maxUsd,
      }),
      config,
      agent,
    });
  };
  let blindFailure: string | null = null;
  try {
    await run();
  } catch (error) {
    if (error instanceof SignalAbortError) {
      runtimeProcess.exitCode = error.exitCode;
      return;
    }
    if (control.blindSecrets !== undefined && control.blindSecrets.length > 0) {
      blindFailure = redactBlindText(errorMessage(error), control.blindSecrets);
    } else {
      throw error;
    }
  }
  if (blindFailure !== null) throw new Error(blindFailure);
}

const targetPlace = (forTarget: string, python: string | undefined) => {
  if (python !== undefined && !/^3\.\d+$/u.test(python)) {
    throw new Error("--python takes a minor, as 3.12");
  }
  return { ...placeOf(forTarget), ...keyIfDefined("python", python) };
};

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
    const arm = await armOf(values, resolve(values.out), targetPlace(values.for, values.python));
    console.log(`arm ${arm.name}: ${arm.harness}, for ${values.for}, under ${arm.tree ?? ""}`);
  } else if (verb === "provision" && values.tree !== undefined && values.for !== undefined) {
    console.log(
      await provisionTree({
        tree: values.tree,
        place: targetPlace(values.for, values.python),
        expectedHarness: values.harness,
      }),
    );
  } else {
    throw new Error("usage: score.ts score|table|spread|tree|provision ...");
  }
}

if (import.meta.main) await main(Bun.argv.slice(2));
