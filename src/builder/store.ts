import { Type } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import { summarizeSolvePrograms } from "../kernel/call-programs.ts";
import type { Contract } from "../kernel/contract.ts";
import {
  eachEvent,
  eventsOf,
  isReferenceChange,
  type LogEvent,
  readCompact,
  TRACE_KINDS,
} from "../kernel/log.ts";
import { practiceRecords } from "../kernel/reports.ts";
import { passed, practiceRan, ranUnder, solvesIn } from "../kernel/solves.ts";
import { type Call, ownersOf, traced } from "../kernel/trace.ts";
import type { PublicTask } from "../solver/prompt.ts";
import {
  CODING_TOOLS,
  CORRECTNESS_MODEL_DIR,
  TOOL_HOST_DIR,
  TOOL_TREE_DIR,
  TOOL_TREE_ENV,
  TOOL_TREE_SETUP,
  TOOLS_SPEC_FILE,
} from "../meta/bundle-layout.ts";
import {
  containsPath,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readHeadSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../meta/filesystem.ts";
import { basename, dirname, join, relative, resolve } from "../meta/path.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, isString } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { pooled } from "../meta/pool.ts";
import { asError, errorMessage } from "../meta/process.ts";
import { nonblankLines, plural } from "../meta/text.ts";
import { pushTo } from "../meta/tally.ts";
import { shellQuote, toolCliDir, toolTreeEnv } from "../sandbox/isolation.ts";
import {
  formatKeys,
  isLibraryPath,
  namedTaskIds,
  practiceLeakNotes,
  readHarnessFiles,
  toolSpec,
  unknownToolSpecKeys,
} from "../harness/files.ts";
import {
  beforeSubmitHook,
  formatBytes,
  type Harness,
  installedDocs,
  installedPrograms,
  openHarness,
} from "../harness/programs.ts";
import { pathsUnder, treeStamp } from "../meta/digest.ts";
import { bashSyntaxFault, formatForeignFiles } from "../harness/place.ts";
import { materializeToolchain, setupFault, solverToolsIdentity, toolTreeSetup } from "../harness/setup.ts";
import { writeStarter } from "../harness/starter.ts";
import { BEFORE_SUBMIT, text, tool } from "../tools/answer.ts";
import { installToolCli, selectedCodingTools, submitHookCommand } from "../tools/coding.ts";
import { type CommandSandbox, runSandboxed } from "../tools/command.ts";
import { namesOf, short } from "../campaign/move.ts";

export interface HarnessSnapshot {
  readonly dir: string;
  readonly harness: Harness;
}

export interface Freezing {
  readonly request: {
    readonly states: string;
    readonly repoRoot?: string | undefined;
    readonly otherTrees?: readonly string[] | undefined;
    readonly packRoots?: readonly string[] | undefined;
  };
  readonly home: string;
  tree: { readonly stamp: string; readonly dir: string } | null;
}

export const HOME_TOOL_TREE = `harness/${TOOL_TREE_DIR}`;

const LINKED_TREE_BYTES = 100 * 1024 * 1024;
const ENV_CHECK_MARKER = "ANA_ENV_CHECK_STATUS=";
const ENV_CHECK_RE = new RegExp(`^${ENV_CHECK_MARKER}(\\d+)$`, "mu");

function treeOverLimit(tree: string): boolean {
  let bytes = 0;
  for (const path of pathsUnder(tree)) {
    bytes += lstatSync(join(tree, path)).size;
    if (bytes > LINKED_TREE_BYTES) return true;
  }
  return false;
}

export function copyHarness(state: string, into: string, trees?: string): void {
  const copy = { recursive: true, verbatimSymlinks: true } as const;
  const own = resolve(state, TOOL_TREE_DIR);
  const examDirectory = basename(CORRECTNESS_MODEL_DIR);
  const tree = parentToolTree(state);
  cpSync(state, into, {
    ...copy,
    filter: (each) => resolve(each) !== own && basename(each) !== examDirectory,
  });
  if (tree === null) return;
  if (trees === undefined || !treeOverLimit(tree)) {
    cpSync(tree, join(into, TOOL_TREE_DIR), copy);
    return;
  }
  mkdirSync(trees, { recursive: true });
  const shared = join(trees, basename(tree));
  if (!existsSync(shared)) {
    cpSync(tree, `${shared}.part`, copy);
    renameSync(`${shared}.part`, shared);
  }
  symlinkSync(relative(into, shared), join(into, TOOL_TREE_DIR));
}

export function seedSavedHarnesses(
  home: string,
  states: string,
  events: readonly LogEvent[],
  parent: string,
): void {
  mkdirSync(join(home, "kept"), { recursive: true });
  const trees = join(home, ".kept-trees");
  for (const digest of namesOf(events).keys()) {
    const state = join(states, digest);
    const into = join(home, "kept", short(digest));
    if (digest !== parent && existsSync(state) && !existsSync(into)) copyHarness(state, into, trees);
  }
}

export function parentToolTree(parent: string): string | null {
  const tree = join(parent, TOOL_TREE_DIR);
  if (!existsSync(tree)) return null;
  const real = realpathSync(tree);
  if (!containsPath(real, realpathSync(dirname(parent)))) {
    throw new Error(`${parent}: its ${TOOL_TREE_DIR} links outside the folder it lies in`);
  }
  return real;
}

export function writeProgramsControl(into: string, state: string, digest: string): void {
  const tree = parentToolTree(state);
  if (tree === null) {
    throw new Error(`${digest} installed no program, so the control for its programs is the starter itself`);
  }
  writeStarter(into);
  const tools = asRecord(toolSpec(state))?.tools;
  if (Array.isArray(tools) && tools.length > 0) {
    writeFileSync(join(into, TOOLS_SPEC_FILE), capturedJsonStringify({ presets: CODING_TOOLS, tools }));
  }
  cpSync(tree, join(into, TOOL_TREE_DIR), { recursive: true, verbatimSymlinks: true });
}

export function refuseNamingHome(dir: string, home: string, under: string): void {
  const forms = [...new Set([home, realpathSync(home)])];
  const named = pathsUnder(dir).filter((path) => {
    const full = join(dir, path);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) return forms.some((form) => readlinkSync(full).includes(form));
    if (!stat.isFile()) return false;
    const checked =
      path === TOOL_TREE_ENV ||
      path === TOOL_TREE_SETUP ||
      ((stat.mode & 0o111) !== 0 && readHeadSync(full, 2).toString() === "#!");
    if (!checked) return false;
    const bytes = readFileSync(full);
    return forms.some((form) => bytes.includes(form));
  });
  if (named.length > 0) {
    throw new Error(
      `${named.map((path) => join(under, path)).join(", ")} name your home, and frozen tools run from elsewhere: a launcher finds its files from its own path, as "$(dirname "$0")" does, and a link names its target relatively`,
    );
  }
}

export function dropUnlinked(states: string, dir: string): void {
  const named = join("..", basename(dir));
  const links = readdirSync(states).map((name) => join(states, name, TOOL_TREE_DIR));
  const linked = (link: string) =>
    lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() === true && readlinkSync(link) === named;
  if (!links.some(linked)) rmSync(dir, { recursive: true, force: true });
}

function keptTree(bench: Freezing): string | null {
  const own = join(bench.home, HOME_TOOL_TREE);
  const found = lstatSync(own, { throwIfNoEntry: false });
  if (found === undefined) return null;
  const real = found.isSymbolicLink() ? null : realpathSync(own);
  if (real === null || !containsPath(real, realpathSync(bench.home))) {
    throw new Error(
      `${HOME_TOOL_TREE} is a link, or lies outside your home: the programs are installed in the directory itself, which is copied whole when the harness is frozen`,
    );
  }
  const stamp = treeStamp(real);
  if (bench.tree?.stamp === stamp) return bench.tree.dir;
  if (bench.tree !== null) dropUnlinked(bench.request.states, bench.tree.dir);
  const dir = realpathSync(mkdtempSync(join(bench.request.states, "tree-")));
  try {
    cpSync(real, dir, { recursive: true, verbatimSymlinks: true });
    refuseNamingHome(dir, bench.home, HOME_TOOL_TREE);
    const envFile = join(dir, TOOL_TREE_ENV);
    const envStat = lstatSync(envFile, { throwIfNoEntry: false });
    if (envStat !== undefined) {
      if (envStat.isSymbolicLink() || !envStat.isFile()) {
        throw new Error(`${join(HOME_TOOL_TREE, TOOL_TREE_ENV)} must be a regular file`);
      }
      const syntax = bashSyntaxFault(envFile);
      if (syntax !== null) throw new Error(`${join(HOME_TOOL_TREE, TOOL_TREE_ENV)}: ${syntax}`);
    }
    const setupIssue = setupFault(dir);
    if (setupIssue !== null) throw new Error(`${HOME_TOOL_TREE}/${setupIssue}`);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  bench.tree = { stamp, dir };
  return dir;
}

export function stagedState(source: string, states: string, tree: string | null, prefix: string): string {
  mkdirSync(states, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(states, prefix)));
  try {
    const own = resolve(source, TOOL_TREE_DIR);
    cpSync(source, dir, { recursive: true, verbatimSymlinks: true, filter: (each) => resolve(each) !== own });
    if (!lstatSync(dir).isDirectory()) throw new Error("harness/ is not a directory");
    if (tree !== null) symlinkSync(join("..", basename(tree)), join(dir, TOOL_TREE_DIR));
    return dir;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

async function frozen<T>(bench: Freezing, use: (kept: HarnessSnapshot) => T | Promise<T>): Promise<T> {
  const { states } = bench.request;
  mkdirSync(states, { recursive: true });
  let dir: string | null = null;
  let opened = false;
  try {
    dir = stagedState(join(bench.home, "harness"), states, keptTree(bench), "freezing-");
    refuseNamingHome(dir, bench.home, "harness");
    const harness = await openHarness(dir);
    selectedCodingTools(harness.presets);
    opened = true;
    return await use({ dir, harness });
  } catch (error) {
    if (opened) throw error;
    const why = errorMessage(error).replaceAll(dir ?? realpathSync(states), "harness");
    throw new Error(`the harness does not open: ${why}`, { cause: error });
  } finally {
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
  }
}

function campaignTies(dir: string, files: ReturnType<typeof readHarnessFiles>): string[] {
  const guideRefs = files.keptHostRefNames;
  return [
    ...(existsSync(join(dir, TOOL_TREE_DIR, TOOL_HOST_DIR)) ? [`.toolchain/${TOOL_HOST_DIR}/`] : []),
    ...files.campaignRefFiles.map((file) => (file === "tools" ? TOOLS_SPEC_FILE : `.toolchain/${file}`)),
    ...(guideRefs.length > 0 ? [`the guide (${guideRefs.join(", ")})`] : []),
  ];
}

function portabilityIssues(
  dir: string,
  files: ReturnType<typeof readHarnessFiles>,
  tools: Harness["tools"],
): readonly { readonly refuse: string; readonly summary: string }[] {
  const issues: { readonly refuse: string; readonly summary: string }[] = [];
  const ties = campaignTies(dir, files);
  if (ties.length > 0) {
    const list = ties.join(", ");
    issues.push({
      refuse: `harness/ ties ${list} to this campaign, which exported harnesses cannot follow: they meet workspaces without this campaign's task and answer files, so each program takes the files it reads as arguments and the guide names none of them`,
      summary: `Practice and comparisons refuse it: it ties ${list} to this campaign.`,
    });
  }
  if (files.unvendoredFetchers.length > 0) {
    const named = files.unvendoredFetchers.map((file) => `.toolchain/${file}`).join(", ");
    issues.push({
      refuse: `harness/ runs unvendored package fetchers at solve time (${named}): vendor packages into .toolchain/ (for example via a relocatable .venv) instead of invoking uv run --with, uvx, or online pip install inside tool scripts`,
      summary: `Practice and comparisons refuse unvendored package fetchers (${files.unvendoredFetchers.join(", ")}): vendor packages into .toolchain/ instead of running uv run --with, uvx, or online pip install at solve time.`,
    });
  }
  const longTools = tools.filter((t) => t.name.length > 45).map((t) => t.name);
  if (longTools.length > 0) {
    const list = longTools.join(", ");
    issues.push({
      refuse: `harness/ declares tool names over 45 characters (${list}), which exceeds the 64-character MCP tool name limit`,
      summary: `Practice and comparisons refuse tool names over 45 characters (${list}).`,
    });
  }
  const extraKeys = unknownToolSpecKeys(dir);
  if (extraKeys.length > 0) {
    const list = extraKeys.join("; ");
    issues.push({
      refuse: `${TOOLS_SPEC_FILE} has unknown parameter keys (${list}); use type, description, optional, or enum`,
      summary: `Practice and comparisons refuse unknown parameter keys in ${TOOLS_SPEC_FILE} (${list}): use type, description, optional, or enum.`,
    });
  }
  return issues;
}

function refuseNonPortable(dir: string, tools: Harness["tools"]): void {
  const [first] = portabilityIssues(dir, readHarnessFiles(dir, [], []), tools);
  if (first !== undefined) throw new Error(first.refuse);
}

export async function resolveSolverTools(
  harness: { readonly dir: string; readonly digest: string },
  options: {
    readonly repoRoot: string;
    readonly otherTrees?: readonly string[];
    readonly signal?: AbortSignal;
  },
): Promise<{
  readonly solverTools: string;
  readonly toolBuild: { readonly dir: string; readonly outputDigest: string } | undefined;
}> {
  const toolTree = join(harness.dir, TOOL_TREE_DIR);
  if (toolTreeSetup(toolTree) === null) return { solverTools: harness.digest, toolBuild: undefined };
  const built = await materializeToolchain(toolTree, options);
  return {
    solverTools: solverToolsIdentity(harness.digest, built),
    toolBuild:
      built.buildDir !== null && built.outputDigest !== null
        ? { dir: built.buildDir, outputDigest: built.outputDigest }
        : undefined,
  };
}

const buildToolchain = (bench: Freezing, toolTree: string | null, signal?: AbortSignal) =>
  toolTree !== null && toolTreeSetup(toolTree) !== null && bench.request.repoRoot !== undefined
    ? materializeToolchain(toolTree, {
        repoRoot: bench.request.repoRoot,
        otherTrees: bench.request.otherTrees,
        packRoots: bench.request.packRoots,
        ...keyIfDefined("signal", signal),
      })
    : Promise.resolve(null);

export async function snapshot(bench: Freezing, signal?: AbortSignal): Promise<HarnessSnapshot> {
  return await frozen(bench, async ({ dir, harness }) => {
    refuseNonPortable(dir, harness.tools);
    await buildToolchain(bench, harness.toolTree, signal);
    const kept = join(dirname(dir), harness.digest);
    try {
      renameSync(dir, kept);
    } catch (error) {
      if (!existsSync(kept)) throw error;
    }
    return {
      dir: kept,
      harness: { ...harness, toolTree: harness.toolTree === null ? null : join(kept, TOOL_TREE_DIR) },
    };
  });
}

export async function harnessNow(bench: Freezing): Promise<string | Error> {
  return await frozen(bench, ({ dir, harness }) => {
    refuseNonPortable(dir, harness.tools);
    return harness.digest;
  }).catch(asError);
}

interface Checkable extends Freezing {
  readonly request: Freezing["request"] & { readonly log: string; readonly contract: Contract };
  readonly reference: HarnessSnapshot;
  readonly tasks: readonly { readonly task: PublicTask }[];
  readonly faulty?: ReadonlySet<string>;
}

export function lastPractice(events: readonly LogEvent[], id: string) {
  const owners = ownersOf(events);
  const runs = practiceRan(events).filter((solve) => owners.get(solve.id)?.by === id);
  const refChanges = eventsOf(events, ["build.started", "harness.promoted", "harness.reverted"])
    .filter(({ event: { kind, data } }) => isReferenceChange(kind) || data.session === id)
    .filter(({ event }, i) => i === 0 || isReferenceChange(event.kind) || isString(event.data.reference));
  const referenceAt = (started: number) => {
    const at = refChanges.findLast(({ index }) => index < started)?.event.data;
    return at?.harness ?? at?.reference ?? at?.parent;
  };
  const last = runs.findLast(({ started, finished, under }) => {
    if (finished === null) return false;
    const reference = referenceAt(started);
    return isString(reference) && under.harness !== reference;
  });
  const digest = last?.under.harness ?? null;
  const kept =
    last !== undefined &&
    eventsOf(events, "build.checkpoint").some(
      ({ index, event: { data } }) =>
        (!isString(data.session) || data.session === id) &&
        (index >= last.started || data.harness === digest),
    );
  return { runs, digest, kept };
}

export async function practisedSnapshot(
  states: string,
  digest: string | null,
): Promise<HarnessSnapshot | null> {
  if (digest === null) return null;
  const dir = join(states, digest);
  const harness = await openHarness(dir).catch(() => null);
  return harness?.digest === digest ? { dir, harness } : null;
}

export function readSolveCalls(log: string, solves: Iterable<string>) {
  const wanted = new Set(solves);
  const found = new Map<string, Call[]>();
  if (wanted.size === 0) return found;
  eachEvent(
    log,
    (event, index) => {
      if (!isString(event.data.solve) || !wanted.has(event.data.solve)) return;
      const call = traced(event, index);
      if (call?.part === "call") pushTo(found, call.id, call);
    },
    (kind) => kind !== "solve.call",
  );
  return found;
}

export function solveCalls(events: readonly LogEvent[], solves: Iterable<string>) {
  const wanted = new Set(solves);
  if (wanted.size === 0) return new Map<string, Call[]>();
  return Map.groupBy(
    eventsOf(events, "solve.call").flatMap(({ index, event }) => {
      if (!isString(event.data.solve) || !wanted.has(event.data.solve)) return [];
      const call = traced(event, index);
      return call?.part === "call" ? [call] : [];
    }),
    (call) => call.id,
  );
}

function programUsageLine(
  callsBySolve: ReadonlyMap<string, readonly Call[]>,
  solves: readonly string[],
  programs: readonly string[],
  label = "Practice use",
): string | null {
  if (programs.length === 0) return null;
  if (solves.length === 0)
    return label === "Practice use" ? "Practice use: no practice on this version." : null;
  const used: string[] = [];
  const help: string[] = [];
  const unseen: string[] = [];
  const runs = solves.map((id) => summarizeSolvePrograms(callsBySolve.get(id) ?? [], programs));
  for (const [name, rows] of Map.groupBy(runs.flat(), (row) => row.name)) {
    const direct = rows.filter((row) => row.substantiveCalls > 0).length;
    const helped = rows.filter((row) => row.helpCalls > 0).length;
    const failed = rows.reduce((sum, row) => sum + row.failedCalls, 0);
    const ambiguous = rows.reduce((sum, row) => sum + row.ambiguousFailedCalls, 0);
    const notes = [
      failed > 0 && plural(failed, "failed call"),
      ambiguous > 0 && plural(ambiguous, "multi-cmd failed call"),
    ].filter(Boolean);
    const target = direct > 0 ? used : helped > 0 ? help : unseen;
    target.push(
      `${name} ${String(direct || helped)}/${String(solves.length)}${notes.length === 0 ? "" : ` (${notes.join(", ")})`}`,
    );
  }
  return [
    `${label}: ${used.join(", ") || "none"}.`,
    help.length > 0 && `Help-only: ${help.join(", ")}.`,
    unseen.length > 0 && `No direct call observed: ${unseen.join(", ")}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

export function comparisonProgramUsageMap(
  events: readonly LogEvent[],
  steps: readonly { readonly id: string; readonly fresh: string }[],
  states: string,
  log?: string,
): Map<string, string> {
  const targets = steps.flatMap(({ id, fresh }) => {
    const tree = join(states, fresh, TOOL_TREE_DIR);
    const programs = existsSync(tree) ? installedPrograms(tree) : [];
    return programs.length === 0 ? [] : [{ id, fresh, programs }];
  });
  if (targets.length === 0) return new Map();
  const wantedByStep = new Map(targets.map(({ id, fresh }) => [id, fresh] as const));
  const solvesByStep = new Map<string, string[]>();
  const allSolves: string[] = [];
  for (const solve of ranUnder(events, solvesIn(events))) {
    const step = solve.start.comparison;
    if (
      isString(step) &&
      wantedByStep.get(step) === solve.under.harness &&
      solve.end !== null &&
      solve.under.side === "test" &&
      passed(solve) !== null
    ) {
      pushTo(solvesByStep, step, solve.id);
      allSolves.push(solve.id);
    }
  }
  const calls = log === undefined ? solveCalls(events, allSolves) : readSolveCalls(log, allSolves);
  return new Map(
    targets.flatMap(({ id, programs }) => {
      const line = programUsageLine(calls, solvesByStep.get(id) ?? [], programs, "Programs run");
      return line === null ? [] : [[id, line] as const];
    }),
  );
}

export function comparisonProgramUsage(
  events: readonly LogEvent[],
  session: string,
  harness: string,
  states: string,
): string | null {
  return comparisonProgramUsageMap(events, [{ id: session, fresh: harness }], states).get(session) ?? null;
}

function hookLine(
  calls: ReadonlyMap<string, readonly Call[]>,
  solves: readonly string[],
  hook: string | null,
): string[] {
  if (hook === null) return [];
  if (solves.length === 0) return ["Hooks: before_submit (no practice on this version)."];
  const nudged = solves.filter((id) =>
    (calls.get(id) ?? []).some(
      (call) => call.tool === "submit" && call.text.startsWith(BEFORE_SUBMIT.nudgePrefix),
    ),
  ).length;
  return [`Hooks: before_submit (${String(nudged)}/${String(solves.length)} nudged in practice).`];
}

function checkSummary(
  bench: Checkable,
  checked: {
    readonly harness: Harness;
    readonly dir: string;
    readonly toolBuild?: string | null;
    readonly env: string | null;
    readonly bins: readonly string[];
  },
): string {
  const { harness, dir, env, bins } = checked;
  const programs = installedPrograms(harness.toolTree, checked.toolBuild ?? null);
  const hook = beforeSubmitHook(harness.toolTree);
  const docs = installedDocs(harness.toolTree).map(({ name }) => name);
  const ruleIds = [...new Set(bench.request.contract.rules.map(({ id }) => id).filter((id) => id !== ""))];
  const info = readHarnessFiles(dir, [...new Set(formatKeys(bench.request.contract.answerFormat))], ruleIds);
  const libraries = info.written
    .filter(({ path }) => isLibraryPath(path))
    .map(({ path }) => path)
    .toSorted();
  const envScript = toolTreeEnv(harness.toolTree) !== undefined;
  const events = readCompact(bench.request.log, TRACE_KINDS);
  const portability = portabilityIssues(dir, info, harness.tools).map(({ summary }) => summary);
  const guideCoupling = [
    info.keptRuleIdNames.length > 0 && `rule ids (${info.keptRuleIdNames.join(", ")})`,
    info.keptFormatKeyNames.length > 0 && `answer keys (${info.keptFormatKeyNames.join(", ")})`,
  ].filter(isString);
  const faults = [
    info.hostShebangs > 0 && plural(info.hostShebangs, "host-specific shebang"),
    info.plainBins > 0 && `${plural(info.plainBins, "non-executable file")} in bin/ or hooks/`,
    info.brokenLinks > 0 && plural(info.brokenLinks, "broken link"),
  ].filter(isString);
  const mentions = namedTaskIds(info.written, bench.tasks);
  const leaks = practiceLeakNotes(info.written, bench.tasks);
  const ref = bench.reference.harness.digest;
  const practice = practiceRecords(events, harness.digest, ref);
  const exactSummary = exactPracticeSummary(events, harness.digest, ref, bench.faulty, practice);
  const exactSolves = [...practice.records.values()].flatMap(
    (byHarness) => byHarness.get(harness.digest)?.solves ?? [],
  );
  const calls = readSolveCalls(bench.request.log, exactSolves);
  const toolBytes = harness.tools.length === 0 ? 0 : Buffer.byteLength(capturedJsonStringify(harness.tools));
  const guideBytes = harness.guide === null ? 0 : Buffer.byteLength(harness.guide, "utf8");
  return [
    "The harness opens.",
    harness.tools.length > 0 &&
      `Solver tools: ${harness.tools.map(({ name }) => name).join(", ")}. Definitions: ${formatBytes(toolBytes)} of JSON. Check ana-tool <name> --help against the current implementation.`,
    `Programs: ${programs.join(", ") || "none"}.`,
    (libraries.length > 0 || envScript) &&
      `Libraries: ${libraries.slice(0, 8).join(", ") || "none"}${libraries.length > 8 ? `, +${String(libraries.length - 8)} more` : ""}${envScript ? " (env.sh auto-sourced)" : ""}.`,
    ...hookLine(calls, exactSolves, hook),
    docs.length > 0 && `Docs: ${docs.join(", ")}.`,
    programUsageLine(calls, exactSolves, programs),
    harness.guide === null
      ? "Guide: none."
      : `Guide: ${plural(nonblankLines(harness.guide), "line")} (${formatBytes(guideBytes)})${info.hasSplit ? ` (text after "Validity and score" is ignored)` : ""}.`,
    toolBytes + guideBytes > 0 &&
      `Opening overhead: ~${String(Math.ceil((toolBytes + guideBytes) / 4))} tokens/turn (guide + tool schemas).`,
    env,
    bins.length > 0 && `Startup check (clean PYTHONPATH): ${bins.join("; ")}.`,
    formatForeignFiles(harness.toolTree),
    faults.length > 0 && `Tree faults: ${faults.join(", ")}.`,
    ...portability,
    guideCoupling.length > 0 &&
      `Advisory (non-blocking): guide names campaign ${guideCoupling.join(" and ")}; keep BUILT_AGENTS.md portable to unseen domain tasks.`,
    info.coupledBins.length > 0 &&
      `Advisory (non-blocking in campaign; stripped on external export): programs parsing campaign answer keys (${info.coupledBins.join(", ")}): exported harnesses run without this exam's schema.`,
    mentions.length > 0 && `Names a practice task id: ${mentions.join("; ")}.`,
    ...leaks,
    `Digest: ${harness.digest.slice(0, 8)} (${exactSummary}).`,
  ]
    .filter(isString)
    .join("\n");
}

export function exactPracticeSummary(
  events: readonly LogEvent[],
  digest: string,
  referenceDigest: string | null,
  faulty?: ReadonlySet<string>,
  practice = practiceRecords(events, digest, referenceDigest),
): string {
  const { records, excluded } = practice;
  const compare = referenceDigest !== null && referenceDigest !== digest;
  let solves = 0;
  let tasks = 0;
  let replicated = 0;
  for (const [task, byHarness] of records) {
    const candidate = byHarness.get(digest);
    if (candidate === undefined) continue;
    tasks += 1;
    solves += candidate.solves.length;
    if (
      compare &&
      candidate.solves.length >= 2 &&
      faulty?.has(task) !== true &&
      (byHarness.get(referenceDigest)?.solves.length ?? 0) >= 2
    )
      replicated += 1;
  }
  if (solves + excluded === 0) return "0 practice solves on these exact bytes";
  const parts = [
    `${plural(solves, "practice solve")} across ${plural(tasks, "task")}`,
    ...(compare ? [`${plural(replicated, "replicated pair")} vs reference`] : []),
    ...(excluded === 0 ? [] : [`${String(excluded)} excluded`]),
  ];
  return `${parts.join(", ")} on these exact bytes`;
}

const BIN_SMOKE_ERR_RE =
  /(?:ModuleNotFoundError|ImportError|SyntaxError|syntax error|Cannot find (?:module|package)|command not found|bad interpreter|No solution found|Failed to (?:fetch|download))/u;
const BIN_SMOKE_CAP = 12;
const BIN_SMOKE_TIMEOUT = 5;

async function checkBinSmoke(
  sandbox: CommandSandbox,
  home: string,
  { toolTree, tools }: Harness,
  signal?: AbortSignal,
): Promise<string[]> {
  const aborted = () => signal?.aborted === true;
  if (toolTree === null || aborted()) return [];
  const build = sandbox.toolBuild ?? null;
  const tree = build === null ? join(home, HOME_TOOL_TREE) : toolTree;
  const binsIn = (base: string, prefix: string, native: Harness["tools"]) => {
    const dir = join(base, "bin");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => {
        const stat = lstatSync(join(dir, name));
        return !stat.isDirectory() && (stat.isSymbolicLink() || (stat.mode & 0o111) !== 0);
      })
      .toSorted()
      .map((name) => ({
        label: `${prefix}bin/${name}`,
        path: join(dir, name),
        arg: native.some((entry) => entry.name === name) ? "{}" : "--help",
      }));
  };
  const targets = [...binsIn(tree, "", tools), ...(build === null ? [] : binsIn(build, "build/", []))].slice(
    0,
    BIN_SMOKE_CAP,
  );
  const hook = beforeSubmitHook(tree);
  if (hook !== null) targets.push({ label: "hooks/before_submit", path: hook, arg: "" });
  const issues = await pooled(targets, 3, async (target): Promise<string | null> => {
    if (aborted()) return null;
    const chunks: Buffer[] = [];
    try {
      const program =
        target.path === hook ? submitHookCommand(sandbox.dirs.staged, hook, {}) : shellQuote(target.path);
      const cmd = `w=$(mktemp -d "$TMPDIR/wk.XXXXXX") && trap 'rm -rf "$w"' EXIT && mkdir "$w/cache" "$w/home" && (cd "$w/home" && env ${build === null ? "-u PYTHONPATH " : ""}UV_OFFLINE=1 PIP_NO_INDEX=1 PYTHONNOUSERSITE=1 UV_CACHE_DIR="$w/cache" ${program} ${target.arg}) </dev/null >/dev/null`;
      const { exitCode } = await runSandboxed(sandbox, cmd, {
        onData: (data) => {
          chunks.push(data);
        },
        timeout: BIN_SMOKE_TIMEOUT,
        envScript: build !== null,
        ...keyIfDefined("signal", signal),
      });
      if (exitCode === 0) return null;
      const lines = Buffer.concat(chunks).toString("utf8").split("\n");
      const line = lines.map((each) => each.trim()).find((each) => BIN_SMOKE_ERR_RE.test(each));
      if (line !== undefined) return `${target.label}: ${line.slice(0, 140)}`;
      if (exitCode !== 126 && exitCode !== 127) return null;
      const last = lines.findLast((each) => each.trim() !== "")?.trim() ?? `exit ${String(exitCode)}`;
      return `${target.label}: ${last.slice(0, 140)}`;
    } catch (error) {
      if (aborted()) return null;
      const msg = errorMessage(error);
      const timed = /^timeout:(\d+)$/u.exec(msg);
      if (timed === null) return `${target.label}: ${msg.slice(0, 140)}`;
      const secs = Number(timed[1]);
      return secs >= BIN_SMOKE_TIMEOUT
        ? `${target.label}: timed out after ${String(secs)}s on ${target.arg || "empty workspace"}`
        : null;
    }
  });
  return issues.filter((issue): issue is string => issue !== null);
}

async function checkEnvScript(
  sandbox: CommandSandbox,
  toolTree: string | null,
  signal?: AbortSignal,
): Promise<string | null> {
  const envFile = toolTreeEnv(toolTree);
  if (envFile === undefined) return null;
  const chunks: Buffer[] = [];
  const label = `harness/.toolchain/${TOOL_TREE_ENV}`;
  const target = sandbox.toolBuild != null ? envFile : label;
  try {
    await runSandboxed(sandbox, `source ${shellQuote(target)}; printf '\\n${ENV_CHECK_MARKER}%d\\n' "$?"`, {
      onData: (data) => {
        chunks.push(data);
      },
      timeout: 15,
      envScript: false,
      ...keyIfDefined("signal", signal),
    });
  } catch (error) {
    return `${label} failed while sourced: ${errorMessage(error)}.`;
  }
  const output = Buffer.concat(chunks).toString("utf8");
  const match = ENV_CHECK_RE.exec(output);
  if (match === null) {
    return `${label} exited early when sourced, which silences subsequent shell commands.`;
  }
  const code = Number(match[1]);
  if (code === 0) return null;
  const before = output.slice(0, match.index).trim().split("\n").at(-1) ?? "";
  return `${label} returned status ${String(code)} when sourced${before === "" ? "" : `: ${before}`}.`;
}

export function checkTool(bench: Checkable, sandbox: CommandSandbox): AgentTool {
  return tool({
    name: "check_harness",
    description:
      "Validate harness/ (free): open/freeze check, env.sh, installed programs & docs, practice use, portability, and campaign coupling.",
    parameters: Type.Object({}),
    execute: async (_args, _api, context) =>
      await frozen(bench, async ({ dir, harness }) => {
        if (harness.tools.length > 0 || existsSync(toolCliDir(sandbox.dirs.staged)))
          installToolCli(sandbox.dirs.staged, harness.tools);
        const built = await buildToolchain(bench, harness.toolTree, context.abortSignal);
        const checkSandbox =
          built?.buildDir != null
            ? { ...sandbox, toolTree: harness.toolTree, toolBuild: built.buildDir }
            : sandbox;
        const [env, bins] = await Promise.all([
          checkEnvScript(checkSandbox, harness.toolTree, context.abortSignal),
          checkBinSmoke(checkSandbox, bench.home, harness, context.abortSignal),
        ]);
        return text(checkSummary(bench, { harness, dir, toolBuild: built?.buildDir ?? null, env, bins }));
      }),
  });
}
