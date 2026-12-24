import { Type } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import { summarizeSolvePrograms } from "../kernel/call-programs.ts";
import type { Contract } from "../kernel/contract.ts";
import { settingId } from "../kernel/condition.ts";
import { eventsOf, isReferenceChange, type LogEvent, read } from "../kernel/log.ts";
import {
  effectiveRulings,
  ended,
  isExcludedRejection,
  passed,
  practiceRan,
  ranUnder,
  solvesIn,
} from "../kernel/solves.ts";
import { taskStates } from "../kernel/task.ts";
import { type Call, ownedBy, traced } from "../kernel/trace.ts";
import type { PublicTask } from "../solver/prompt.ts";
import {
  CORRECTNESS_MODEL_DIR,
  TOOL_HOST_DIR,
  TOOL_TREE_DIR,
  TOOL_TREE_ENV,
  TOOL_TREE_SETUP,
  TOOLS_SPEC_FILE,
} from "../meta/bundle-layout.ts";
import {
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
import { containsPath } from "../meta/path-containment.ts";
import { basename, dirname, join, relative, resolve } from "../meta/path.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, isString } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { pooled } from "../meta/pool.ts";
import { asError, errorMessage } from "../meta/runtime-values.ts";
import { hasWholeToken, nonblankLines, plural } from "../meta/text.ts";
import { shellQuote, toolCliDir, toolTreeEnv } from "../sandbox/isolation.ts";
import { formatKeys, isLibraryPath, readHarnessFiles, scanTaskLeaks, toolSpec } from "../harness/files.ts";
import { type Harness, openHarness } from "../harness/open.ts";
import { pathsUnder, treeStamp } from "../meta/digest.ts";
import { bashSyntaxFault, foreignTreeFiles } from "../harness/place.ts";
import { materializeToolchain, setupFault, solverToolsIdentity, toolTreeSetup } from "../harness/setup.ts";
import { beforeSubmitHook, formatBytes, installedDocs, installedPrograms } from "../harness/programs.ts";
import { writeStarter } from "../harness/starter.ts";
import { BEFORE_SUBMIT, text, tool } from "../tools/answer.ts";
import { CODING_TOOLS, installToolCli, selectedCodingTools, submitHookCommand } from "../tools/coding.ts";
import { type CommandSandbox, runSandboxed } from "../tools/command.ts";
import { short } from "../campaign/move.ts";
import { namesOf } from "../campaign/names.ts";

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

function refuseNonPortable(dir: string): void {
  const files = readHarnessFiles(dir, [], []);
  const coupled = campaignTies(dir, files);
  if (coupled.length > 0) {
    throw new Error(
      `harness/ ties ${coupled.join(", ")} to this campaign, which exported harnesses cannot follow: they meet workspaces without this campaign's task and answer files, so each program takes the files it reads as arguments and the guide names none of them`,
    );
  }
  if (files.unvendoredFetchers.length > 0) {
    const named = files.unvendoredFetchers.map((file) => `.toolchain/${file}`).join(", ");
    throw new Error(
      `harness/ runs unvendored package fetchers at solve time (${named}): vendor packages into .toolchain/ (for example via a relocatable .venv) instead of invoking uv run --with, uvx, or online pip install inside tool scripts`,
    );
  }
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

export async function snapshot(bench: Freezing, signal?: AbortSignal): Promise<HarnessSnapshot> {
  return await frozen(bench, async ({ dir, harness }) => {
    refuseNonPortable(dir);
    if (
      harness.toolTree !== null &&
      toolTreeSetup(harness.toolTree) !== null &&
      bench.request.repoRoot !== undefined
    ) {
      await materializeToolchain(harness.toolTree, {
        repoRoot: bench.request.repoRoot,
        otherTrees: bench.request.otherTrees,
        packRoots: bench.request.packRoots,
        ...keyIfDefined("signal", signal),
      });
    }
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
    refuseNonPortable(dir);
    return harness.digest;
  }).catch(asError);
}

interface Checkable extends Freezing {
  readonly request: Freezing["request"] & { readonly log: string; readonly contract: Contract };
  readonly reference: HarnessSnapshot;
  readonly tasks: readonly { readonly task: PublicTask }[];
  readonly faulty?: ReadonlySet<string>;
}

type PracticeRecord = { readonly solves: string[]; passed: number };

export function referenceAtStart(events: readonly LogEvent[]) {
  const changes = eventsOf(events, ["build.started", "harness.promoted", "harness.reverted"]).filter(
    ({ event }, i) => i === 0 || isReferenceChange(event.kind) || isString(event.data.reference),
  );
  return (started: number) => {
    const at = changes.findLast(({ index }) => index < started)?.event.data;
    return at?.harness ?? at?.reference ?? at?.parent;
  };
}

export function lastPractice(events: readonly LogEvent[], id: string) {
  const owns = ownedBy(events, id);
  const mine = events.filter((event) => isReferenceChange(event.kind) || owns(event));
  const runs = practiceRan(mine);
  const referenceAt = referenceAtStart(mine);
  const last = runs.findLast(({ started, finished, under }) => {
    if (finished === null) return false;
    const reference = referenceAt(started);
    return isString(reference) && under.harness !== reference;
  });
  const digest = last?.under.harness ?? null;
  const kept =
    last !== undefined &&
    eventsOf(mine, "build.checkpoint").some(
      ({ index, event }) => index >= last.started || event.data.harness === digest,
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

export function practiceRecords(
  events: readonly LogEvent[],
  digest?: string | null,
  referenceDigest?: string | null,
  setting?: string | null,
) {
  const stands = effectiveRulings(events);
  const records = new Map<string, Map<string, PracticeRecord>>();
  const referenceAt = referenceAtStart(events);
  const former = new Set(
    eventsOf(events, "harness.reverted")
      .map(({ event }) => event.data.from)
      .filter(isString),
  );
  const candidates = new Map<string, Map<string, PracticeRecord>>();
  const selected = new Map<string, string>();
  const history = new Map<string, Map<string, PracticeRecord>>();
  const states = taskStates(events);
  const finished = ended(practiceRan(events)).filter(
    ({ under }) => !states.has(under.task) || states.get(under.task) === "released",
  );
  const current = finished.findLast(
    ({ under }) => under.harness === digest || under.harness === referenceDigest,
  );
  const activeUnder = digest === undefined ? undefined : (current ?? finished.at(-1))?.under;
  const activeSetting = setting ?? (activeUnder === undefined ? null : settingId(activeUnder));
  let excluded = 0;
  for (const solve of finished) {
    const { harness, task } = solve.under;
    if (activeSetting !== null && settingId(solve.under) !== activeSetting) continue;
    if (solve.ending?.outcome === "non-result") continue;
    const pass = passed(solve);
    if (isExcludedRejection(events, solve, stands) || pass === null) {
      if (harness === digest) excluded += 1;
      continue;
    }
    const at = referenceAt(solve.started);
    const add = (index: typeof records) => {
      const byDigest = index.get(task) ?? new Map<string, PracticeRecord>();
      const held = byDigest.get(harness) ?? { solves: [], passed: 0 };
      held.solves.push(solve.id);
      if (pass) held.passed += 1;
      byDigest.set(harness, held);
      index.set(task, byDigest);
    };
    add(records);
    if (harness === referenceDigest) continue;
    if (at === harness && former.has(harness)) add(history);
    if (isString(at) && at !== harness) {
      add(candidates);
      if (selected.get(task) !== digest || !selected.has(task)) selected.set(task, harness);
    }
  }
  const candidateFor = (task: string, previous: boolean) => {
    const key = previous ? selected.get(task) : digest;
    if (!isString(key)) return null;
    const record = candidates.get(task)?.get(key);
    return record === undefined ? null : { digest: key, ...record };
  };
  return { records, excluded, finished, candidateFor, history, former, digest, referenceDigest };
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

export function comparisonProgramUsage(
  events: readonly LogEvent[],
  session: string,
  harness: string,
  states: string,
): string | null {
  const tree = join(states, harness, TOOL_TREE_DIR);
  if (!existsSync(tree)) return null;
  const programs = installedPrograms(tree);
  if (programs.length === 0) return null;
  const solves = ranUnder(events, solvesIn(events))
    .filter(
      (solve) =>
        solve.start.comparison === session &&
        solve.end !== null &&
        solve.under.harness === harness &&
        solve.under.side === "test" &&
        passed(solve) !== null,
    )
    .map(({ id }) => id);
  return programUsageLine(solveCalls(events, solves), solves, programs, "Programs run");
}

function namedTaskIds(
  written: readonly { readonly path: string; readonly text: string }[],
  tasks: readonly { readonly task: PublicTask }[],
): string[] {
  const ids = tasks.map(({ task: { taskId } }) => taskId).filter((id) => id !== "");
  if (ids.length === 0) return [];
  return written.flatMap(({ path, text: content }) => {
    const hits = ids.filter((id) => hasWholeToken(content, id)).toSorted();
    return hits.length === 0 ? [] : [`${path} names ${hits.join(", ")}`];
  });
}

function formatForeign(tree: string | null): string[] {
  const foreign = tree === null ? [] : foreignTreeFiles(tree);
  if (foreign.length === 0) return [];
  const shown = foreign.slice(0, 4).map(({ path, why }) => `${path}: ${why}`);
  const tail = foreign.length > 4 ? `, +${String(foreign.length - 4)} more` : "";
  return [
    `Cross-OS portability (linux-x64): ${plural(foreign.length, "file")} (${shown.join(", ")}${tail}).`,
  ];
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

function practiceLeakNotes(
  written: readonly { readonly path: string; readonly text: string }[],
  tasks: readonly { readonly task: PublicTask }[],
): string[] {
  if (tasks.length < 2 || written.length === 0) return [];
  const entries = written.map(({ path, text: body }) => [path, body] as const);
  const targets = tasks.map(({ task }, index) => ({
    version: task.taskId || `p-${String(index)}`,
    taskId: task.taskId || null,
    family: task.family || null,
    publicInput: task.publicInput,
  }));
  const hits = (scanTaskLeaks([{ digest: "current", entries }], targets).scanned[0]?.hits ?? []).filter(
    ({ kind, tasks: matched }) =>
      kind === "phrase" ||
      (kind === "public" && matched.length < tasks.length && (tasks.length > 4 || matched.length === 1)),
  );
  if (hits.length === 0) return [];
  const shown = hits
    .slice(0, 4)
    .map(({ path, line, tasks: matched }) => `${path}:${String(line)} (${matched.join(",")})`);
  const extra = hits.length > 4 ? `, +${String(hits.length - 4)} more` : "";
  return [
    `Practice-task literals in harness (${plural(hits.length, "hit")}: ${shown.join("; ")}${extra}): generalise instead of hardcoding practice schemas or phrasing.`,
  ];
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
  const ties = campaignTies(dir, info);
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
  const events = read(bench.request.log, (kind) => kind.endsWith(".turn"));
  const ref = bench.reference.harness.digest;
  const practice = practiceRecords(events, harness.digest, ref);
  const exactSummary = exactPracticeSummary(events, harness.digest, ref, bench.faulty, practice);
  const exactSolves = [...practice.records.values()].flatMap(
    (byHarness) => byHarness.get(harness.digest)?.solves ?? [],
  );
  const calls = solveCalls(events, exactSolves);
  return [
    "The harness opens.",
    harness.tools.length > 0 &&
      `Solver tools: ${harness.tools.map(({ name }) => name).join(", ")}. Definitions: ${formatBytes(Buffer.byteLength(capturedJsonStringify(harness.tools)))} of JSON. Check ana-tool <name> --help against the current implementation.`,
    `Programs: ${programs.join(", ") || "none"}.`,
    (libraries.length > 0 || envScript) &&
      `Libraries: ${libraries.slice(0, 8).join(", ") || "none"}${libraries.length > 8 ? `, +${String(libraries.length - 8)} more` : ""}${envScript ? " (env.sh auto-sourced)" : ""}.`,
    ...hookLine(calls, exactSolves, hook),
    docs.length > 0 && `Docs: ${docs.join(", ")}.`,
    programUsageLine(calls, exactSolves, programs),
    harness.guide === null
      ? "Guide: none."
      : `Guide: ${plural(nonblankLines(harness.guide), "line")} (${formatBytes(Buffer.byteLength(harness.guide, "utf8"))})${info.hasSplit ? ` (text after "Validity and score" is ignored)` : ""}.`,
    env,
    bins.length > 0 && `Startup check (clean PYTHONPATH): ${bins.join("; ")}.`,
    ...formatForeign(harness.toolTree),
    faults.length > 0 && `Tree faults: ${faults.join(", ")}.`,
    info.unvendoredFetchers.length > 0 &&
      `Practice and comparisons refuse unvendored package fetchers (${info.unvendoredFetchers.join(", ")}): vendor packages into .toolchain/ instead of running uv run --with, uvx, or online pip install at solve time.`,
    guideCoupling.length > 0 &&
      `Advisory (non-blocking): guide names campaign ${guideCoupling.join(" and ")}; keep BUILT_AGENTS.md portable to unseen domain tasks.`,
    info.coupledBins.length > 0 &&
      `Advisory (non-blocking in campaign; stripped on external export): programs parsing campaign answer keys (${info.coupledBins.join(", ")}): exported harnesses run without this exam's schema.`,
    ties.length > 0 && `Practice and comparisons refuse it: it ties ${ties.join(", ")} to this campaign.`,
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
      const out = Buffer.concat(chunks).toString("utf8");
      const line = out
        .split("\n")
        .map((each) => each.trim())
        .find((each) => BIN_SMOKE_ERR_RE.test(each));
      if (line !== undefined) return `${target.label}: ${line.slice(0, 140)}`;
      if (exitCode !== 126 && exitCode !== 127) return null;
      const last =
        out
          .split("\n")
          .findLast((each) => each.trim() !== "")
          ?.trim() ?? `exit ${String(exitCode)}`;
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
  const target = sandbox.toolBuild !== undefined && sandbox.toolBuild !== null ? envFile : label;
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
  const match = new RegExp(`^${ENV_CHECK_MARKER}(\\d+)$`, "mu").exec(output);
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
        const built =
          harness.toolTree !== null &&
          toolTreeSetup(harness.toolTree) !== null &&
          bench.request.repoRoot !== undefined
            ? await materializeToolchain(harness.toolTree, {
                repoRoot: bench.request.repoRoot,
                otherTrees: bench.request.otherTrees,
                packRoots: bench.request.packRoots,
                signal: context.abortSignal,
              })
            : null;
        const checkSandbox =
          built !== null && built.buildDir !== null
            ? { ...sandbox, toolTree: harness.toolTree, toolBuild: built.buildDir }
            : sandbox;
        const env = await checkEnvScript(checkSandbox, harness.toolTree, context.abortSignal);
        const bins = await checkBinSmoke(checkSandbox, bench.home, harness, context.abortSignal);
        return text(checkSummary(bench, { harness, dir, toolBuild: built?.buildDir ?? null, env, bins }));
      }),
  });
}
