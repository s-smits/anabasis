import { Type } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import {
  binScriptModules,
  handworkOf,
  importedModulesIn,
  summarizeSolvePrograms,
} from "../kernel/call-programs.ts";
import type { Contract } from "../kernel/contract.ts";
import { eachEvent, eventsOf, type LogEvent, readCompact, TRACE_KINDS } from "../kernel/log.ts";
import { practiceRecords, referenceAtStart } from "../kernel/reports.ts";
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
  copyTree,
  existsSync,
  hasEscapingSymlinkInTree,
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
import { capturedJsonParse, capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, isString, keyIfDefined } from "../meta/json-shape.ts";
import { asError, errorMessage } from "../meta/process.ts";
import { hasText, mean, nonblankLines, plural, pushTo, shortList } from "../meta/text.ts";
import { shellQuote, toolTreeEnv } from "../sandbox/isolation.ts";
import {
  isBinPath,
  isLibraryPath,
  namedTaskIds,
  ownFiles,
  readHarnessFiles,
  toolSpec,
} from "../harness/files.ts";
import {
  firstSummaryLine,
  formatBytes,
  type Harness,
  installedDocs,
  installedPrograms,
  modulesOf,
  type ModuleSummary,
  openHarness,
  programsOf,
} from "../harness/programs.ts";
import { pathsUnder, treeStamp } from "../meta/digest.ts";
import {
  bashSyntaxFault,
  formatForeignFiles,
  hasSetup,
  materializeToolchain,
  setupFault,
  solverToolsIdentity,
} from "../harness/setup.ts";
import { writeStarter } from "../harness/starter.ts";
import { selectedCodingTools, text, tool } from "../tools/answer.ts";
import { captureSandboxed, type CommandSandbox } from "../tools/command.ts";
import { namesOf, short } from "../campaign/admission.ts";

export interface HarnessSnapshot {
  readonly dir: string;
  readonly harness: Harness;
}

export interface Freezing {
  readonly request: {
    readonly states: string;
    readonly repoRoot?: string | undefined;
    readonly otherTrees?: readonly string[] | undefined;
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
  const own = resolve(state, TOOL_TREE_DIR);
  const examDirectory = basename(CORRECTNESS_MODEL_DIR);
  const tree = parentToolTree(state);
  copyTree(state, into, (each) => resolve(each) !== own && basename(each) !== examDirectory);
  if (tree === null) return;
  if (trees === undefined || !treeOverLimit(tree)) {
    copyTree(tree, join(into, TOOL_TREE_DIR));
    return;
  }
  mkdirSync(trees, { recursive: true });
  const shared = join(trees, basename(tree));
  if (!existsSync(shared)) {
    copyTree(tree, `${shared}.part`);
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
  if (Array.isArray(tools)) {
    const neutral = tools.map((entry) => {
      const row = asRecord(entry);
      if (row === null) return entry;
      const label = isString(row.name) && row.name.trim() !== "" ? row.name : "program";
      const params = asRecord(row.parameters);
      const parameters =
        params === null
          ? undefined
          : Object.fromEntries(
              Object.entries(params).map(([param, spec]) => {
                const detail = asRecord(spec);
                return [param, detail === null ? spec : { ...detail, description: `Parameter ${param}.` }];
              }),
            );
      return {
        ...row,
        description: `Installed program ${label}.`,
        ...(parameters === undefined ? {} : { parameters }),
      };
    });
    writeFileSync(
      join(into, TOOLS_SPEC_FILE),
      capturedJsonStringify({ presets: CODING_TOOLS, tools: neutral }),
    );
  }
  copyTree(tree, join(into, TOOL_TREE_DIR));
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
    const bytes = checked ? readFileSync(full) : "";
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
    copyTree(real, dir);
    refuseNamingHome(dir, bench.home, HOME_TOOL_TREE);
    if (hasEscapingSymlinkInTree(dir))
      throw new Error(`${HOME_TOOL_TREE} holds a link that points outside it: copy the file in instead`);
    const envFile = join(dir, TOOL_TREE_ENV);
    const envStat = lstatSync(envFile, { throwIfNoEntry: false });
    if (envStat !== undefined) {
      if (!envStat.isFile()) throw new Error(`${join(HOME_TOOL_TREE, TOOL_TREE_ENV)} must be a regular file`);
      const syntax = bashSyntaxFault(envFile);
      if (syntax !== null) throw new Error(`${join(HOME_TOOL_TREE, TOOL_TREE_ENV)}: ${syntax}`);
    }
    const setupIssue = setupFault(dir);
    if (setupIssue !== null) throw new Error(`${HOME_TOOL_TREE}/${setupIssue}`);
  } catch (error) {
    rmSync(dir, { recursive: true });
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
    copyTree(source, dir, (each) => resolve(each) !== own);
    if (tree !== null) symlinkSync(join("..", basename(tree)), join(dir, TOOL_TREE_DIR));
    return dir;
  } catch (error) {
    rmSync(dir, { recursive: true });
    throw error;
  }
}

async function openedCopy(bench: Freezing): Promise<HarnessSnapshot> {
  const { states } = bench.request;
  mkdirSync(states, { recursive: true });
  let dir: string | null = null;
  try {
    dir = stagedState(join(bench.home, "harness"), states, keptTree(bench), "freezing-");
    refuseNamingHome(dir, bench.home, "harness");
    const harness = await openHarness(dir);
    selectedCodingTools(harness.presets);
    return { dir, harness };
  } catch (error) {
    if (dir !== null) rmSync(dir, { recursive: true });
    const why = errorMessage(error).replaceAll(dir ?? realpathSync(states), "harness");
    throw new Error(`the harness does not open: ${why}`, { cause: error });
  }
}

async function frozen<T>(bench: Freezing, use: (kept: HarnessSnapshot) => T | Promise<T>): Promise<T> {
  const kept = await openedCopy(bench);
  try {
    return await use(kept);
  } finally {
    rmSync(kept.dir, { recursive: true, force: true });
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

function portabilityIssues(dir: string, files: ReturnType<typeof readHarnessFiles>) {
  const ties = campaignTies(dir, files).join(", ");
  const fetchers = files.unvendoredFetchers.join(", ");
  const rows: readonly (readonly [boolean, string, string])[] = [
    [
      ties !== "",
      `harness/ ties ${ties} to this campaign, which exported harnesses cannot follow: they meet workspaces without this campaign's task and answer files, so each program takes the files it reads as arguments and the guide names none of them`,
      `Practice and comparisons refuse it: it ties ${ties} to this campaign.`,
    ],
    [
      fetchers !== "",
      `harness/ runs unvendored package fetchers at solve time (${files.unvendoredFetchers.map((file) => `.toolchain/${file}`).join(", ")}): vendor packages into .toolchain/ (for example with uv pip install --target .toolchain/lib) instead of invoking uv run --with, uvx, or online pip install inside tool scripts`,
      `Practice and comparisons refuse unvendored package fetchers (${fetchers}): vendor packages into .toolchain/ instead of running uv run --with, uvx, or online pip install at solve time.`,
    ],
  ];
  return rows.flatMap(([holds, refuse, summary]) => (holds ? [{ refuse, summary }] : []));
}

function refuseNonPortable(dir: string): void {
  const [first] = portabilityIssues(dir, readHarnessFiles(dir, [], []));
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
  hasSetup(toolTree) && bench.request.repoRoot !== undefined
    ? materializeToolchain(toolTree, {
        repoRoot: bench.request.repoRoot,
        otherTrees: bench.request.otherTrees,
        ...keyIfDefined("signal", signal),
      })
    : Promise.resolve(null);

export async function snapshot(bench: Freezing, signal?: AbortSignal): Promise<HarnessSnapshot> {
  return await frozen(bench, async ({ dir, harness }) => {
    refuseNonPortable(dir);
    await buildToolchain(bench, harness.toolTree, signal);
    const kept = join(dirname(dir), harness.digest);
    if (!existsSync(kept)) renameSync(dir, kept);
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

export function lastPractice(events: readonly LogEvent[], id: string) {
  const owners = ownersOf(events);
  const runs = practiceRan(events).filter((solve) => owners.get(solve.id)?.by === id);
  const referenceAt = referenceAtStart(events, events.length, id);
  const last = runs.findLast(({ started, finished, under }) => {
    if (finished === null) return false;
    const reference = referenceAt(started);
    return isString(reference) && under.harness !== reference;
  });
  const digest = last?.under.harness ?? null;
  const keptSince = (from?: number) =>
    eventsOf(events.slice(from), "build.checkpoint").flatMap(({ event: { data } }) =>
      data.session === id ? [data.harness] : [],
    );
  const kept = keptSince(last?.started).length > 0 || keptSince().includes(digest);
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
  eachEvent(
    log,
    (event, index) => {
      const call = traced(event, index);
      if (call?.part === "call" && wanted.has(call.id)) pushTo(found, call.id, call);
    },
    (kind) => kind !== "solve.call",
  );
  return found;
}

const listed = (label: string, items: readonly string[], between = ", ") =>
  items.length === 0 ? null : `${label}: ${items.join(between)}.`;

export function programUsageLine(
  tries: readonly (readonly Call[])[],
  programs: readonly string[],
  label = "Practice tasks that ran each program, in any revision",
): string | null {
  if (programs.length === 0 || tries.length === 0) return null;
  const [used, help, unseen]: [string[], string[], string[]] = [[], [], []];
  const runs = tries.flatMap((calls) => summarizeSolvePrograms(calls, programs));
  for (const [name, rows] of Map.groupBy(runs, (row) => row.name)) {
    let [direct, helped, failed, ambiguous] = [0, 0, 0, 0];
    for (const row of rows) {
      if (row.substantiveCalls > 0) direct += 1;
      if (row.helpCalls > 0) helped += 1;
      failed += row.failedCalls;
      ambiguous += row.ambiguousFailedCalls;
    }
    const notes = [
      failed > 0 && plural(failed, "failed call"),
      ambiguous > 0 && plural(ambiguous, "multi-cmd failed call"),
    ].filter(Boolean);
    (direct > 0 ? used : helped > 0 ? help : unseen).push(
      `${name} ${String(direct || helped)}/${String(tries.length)}${notes.length === 0 ? "" : ` (${notes.join(", ")})`}`,
    );
  }
  return [
    `${label}: ${used.join(", ") || "none"}.`,
    listed("Help-only", help),
    listed("No direct call observed", unseen),
  ]
    .filter(Boolean)
    .join(" ");
}

const LIB_READ_BYTES = 64 * 1024;
const NUL = String.fromCodePoint(0);

function readOwnText(root: string, rel: string): string {
  try {
    const real = realpathSync(join(root, rel));
    if (!containsPath(real, root)) return "";
    const content = readHeadSync(real, LIB_READ_BYTES).toString("utf8");
    return content.includes(NUL) ? "" : content;
  } catch {
    return "";
  }
}

const packageOfModule = (rel: string, name: string): string | undefined => {
  if (rel.endsWith("/__init__.py")) return name;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : undefined;
};

export function unimportedModules(
  stateDir: string,
  moduleList: readonly ModuleSummary[],
  direct: ReadonlySet<string>,
): string[] {
  if (moduleList.length === 0) return [];
  const modules = moduleList.map(({ name }) => name);
  const { root, paths } = ownFiles(stateDir);
  const reached = new Set<string>(direct);
  const libDeps = new Map<string, readonly string[]>();
  const byPath = new Map(moduleList.map(({ path, name }) => [path, name]));
  if (root !== "") {
    for (const rel of paths) {
      if (isBinPath(rel)) {
        for (const mod of binScriptModules(readOwnText(root, rel), modules, byPath)) reached.add(mod);
      } else if (isLibraryPath(rel)) {
        const name = byPath.get(rel);
        if (name !== undefined) {
          libDeps.set(name, importedModulesIn(readOwnText(root, rel), modules, packageOfModule(rel, name)));
        }
      }
    }
    for (const mod of reached) {
      for (const dep of libDeps.get(mod) ?? []) reached.add(dep);
    }
  }
  return modules.filter((mod) => !reached.has(mod));
}

export function comparisonProgramUsageMap(
  events: readonly LogEvent[],
  steps: readonly { readonly id: string; readonly fresh: string }[],
  states: string,
  log: string,
): Map<string, string> {
  const ran = ranUnder(events, solvesIn(events)).filter(
    (solve) => solve.under.side === "test" && passed(solve) !== null,
  );
  const runs = steps.map(({ id, fresh }) => {
    const stateDir = join(states, fresh);
    return {
      id,
      stateDir,
      programs: installedPrograms(join(stateDir, TOOL_TREE_DIR)),
      moduleList: modulesOf(stateDir),
      solves: ran.filter(({ start, under }) => start.comparison === id && under.harness === fresh),
    };
  });
  const calls = readSolveCalls(
    log,
    runs.flatMap(({ solves }) => solves.map((solve) => solve.id)),
  );
  return new Map(
    runs.flatMap(({ id, stateDir, programs, moduleList, solves }) => {
      const tries = solves.map((solve) => calls.get(solve.id) ?? []);
      const usage = programUsageLine(tries, programs, "Programs run");
      const modules = moduleList.map(({ name }) => name);
      const works = tries.map((list) => handworkOf(list, modules));
      const writtenKb = mean(works.map((w) => w.writtenBytes));
      const failed = works.reduce((sum, w) => sum + w.failedCalls, 0);
      const total = works.reduce((sum, w) => sum + w.totalCalls, 0);
      const hits = modules.map(
        (mod) => [mod, works.filter((w) => w.importedModules.includes(mod)).length] as const,
      );
      const modUsage = hits.flatMap(([mod, hit]) =>
        hit > 0 ? [`${mod} ${String(hit)}/${String(tries.length)}`] : [],
      );
      const unimported =
        tries.length === 0
          ? []
          : unimportedModules(
              stateDir,
              moduleList,
              new Set(hits.flatMap(([mod, hit]) => (hit > 0 ? [mod] : []))),
            );
      const totals =
        tries.length === 0
          ? null
          : [
              writtenKb !== null && `code written ${((writtenKb ?? 0) / 1024).toFixed(1)} KB/solve`,
              total > 0 && `failed calls ${String(failed)}/${String(total)}`,
              modUsage.length > 0 && `modules imported: ${modUsage.join(", ")}`,
              unimported.length > 0 && `modules not imported: ${unimported.join(", ")}`,
            ]
              .filter(isString)
              .join("; ");
      const line = [usage, totals === "" || totals === null ? null : `Handwork totals: ${totals}.`]
        .filter(isString)
        .join(" ");
      return line === "" ? [] : [[id, line] as const];
    }),
  );
}

function checkSummary(
  bench: Checkable,
  checked: {
    readonly harness: Harness;
    readonly dir: string;
    readonly toolBuild: string | null;
    readonly env: string | null;
    readonly moduleCheck: string | null;
  },
): string {
  const { harness, dir, env, moduleCheck } = checked;
  const programs = installedPrograms(harness.toolTree, checked.toolBuild);
  const docs = installedDocs(harness.toolTree).map(({ name }) => name);
  const ruleIds = [...new Set(bench.request.contract.rules.map(({ id }) => id).filter((id) => id !== ""))];
  const info = readHarnessFiles(dir, [], ruleIds);
  const libraries = info.written
    .filter(({ path }) => isLibraryPath(path))
    .map(({ path }) => path)
    .toSorted();
  const envScript = toolTreeEnv(harness.toolTree) !== undefined;
  const ownMods = modulesOf(dir);
  const registered = new Set(harness.tools.map(({ name }) => name));
  const ownBinNames = new Set(
    info.written.filter(({ path }) => path.startsWith("bin/")).map(({ path }) => basename(path)),
  );
  const noSummary = [
    ...programsOf(dir)
      .filter(
        ({ name, account }) =>
          ownBinNames.has(name) && !registered.has(name) && firstSummaryLine(account) === null,
      )
      .map(({ name }) => name),
    ...ownMods.filter(({ summary }) => summary === null).map(({ name }) => `module ${name}`),
  ];
  const events = readCompact(bench.request.log, TRACE_KINDS);
  const portability = portabilityIssues(dir, info).map(({ summary }) => summary);
  const faults = [
    info.hostShebangs > 0 && plural(info.hostShebangs, "host-specific shebang"),
    info.plainBins > 0 && `${plural(info.plainBins, "non-executable file")} in bin/`,
    info.brokenLinks > 0 && plural(info.brokenLinks, "broken link"),
  ].filter(isString);
  const mentions = namedTaskIds(info.written, bench.tasks);
  const ref = bench.reference.harness.digest;
  const practice = practiceRecords(events, harness.digest, ref);
  const exactSummary = exactPracticeSummary(events, harness.digest, ref, bench.faulty, practice);
  const tried = [...practice.records.values()]
    .map((all) => [...all].flatMap(([digest, { solves }]) => (digest === ref ? [] : solves)))
    .filter(({ length }) => length > 0);
  const calls = readSolveCalls(bench.request.log, tried.flat());
  const tries = tried.map((solves) => solves.flatMap((solve) => calls.get(solve) ?? []));
  const toolBytes = harness.tools.length === 0 ? 0 : Buffer.byteLength(capturedJsonStringify(harness.tools));
  const guideBytes = Buffer.byteLength(harness.guide ?? "", "utf8");
  const opening = Math.ceil((toolBytes + guideBytes) / 4);
  return [
    "The harness opens.",
    harness.tools.length > 0 &&
      `Solver tools: ${harness.tools.map(({ name }) => name).join(", ")}. Definitions: ${formatBytes(toolBytes)} of JSON, loaded on every turn.`,
    `Programs: ${programs.join(", ") || "none"}.`,
    (libraries.length > 0 || envScript) &&
      `Libraries: ${shortList(libraries, 8) || "none"}${envScript ? " (env.sh auto-sourced)" : ""}.`,
    listed("No summary", noSummary),
    listed("Docs", docs),
    programUsageLine(tries, programs),
    harness.guide === null
      ? "Guide: none."
      : `Guide: ${plural(nonblankLines(harness.guide), "line")} (${formatBytes(guideBytes)})${info.hasSplit ? ` (text after "Validity and score" is ignored)` : ""}.`,
    opening !== 0 && `Opening overhead: ~${String(opening)} tokens/turn (guide + tool schemas).`,
    env,
    moduleCheck,
    formatForeignFiles(harness.toolTree),
    listed("Tree faults", faults),
    ...portability,
    info.keptRuleIdNames.length > 0 &&
      `Advisory (non-blocking): guide names campaign rule ids (${info.keptRuleIdNames.join(", ")}); keep BUILT_AGENTS.md portable to unseen domain tasks.`,
    listed("Names a practice task id", mentions, "; "),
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
    const reference = compare ? byHarness.get(referenceDigest) : undefined;
    const repeated = [candidate, reference].every((side) => side !== undefined && side.solves.length >= 2);
    if (repeated && faulty?.has(task) !== true) replicated += 1;
  }
  if (solves === 0 && excluded === 0) return "0 practice solves on these exact bytes";
  const parts = [
    `${plural(solves, "practice solve")} across ${plural(tasks, "task")}`,
    ...(compare ? [`${plural(replicated, "replicated pair")} vs reference`] : []),
    ...(excluded === 0 ? [] : [`${String(excluded)} excluded`]),
  ];
  return `${parts.join(", ")} on these exact bytes`;
}

const ENV_CHECK_SECONDS = 15;
const MOD_IMPORT_SCRIPT =
  "import importlib, json, sys; bad = []\nfor m in json.loads(sys.argv[1]):\n try: importlib.import_module(m)\n except Exception as e: bad.append(f'{m}: {type(e).__name__}: {e}')\nprint(json.dumps(bad))";

async function checkModuleImports(
  sandbox: CommandSandbox,
  dir: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const mods = modulesOf(dir).map(({ name }) => name);
  if (mods.length === 0) return null;
  const cmd = `cd "$TMPDIR" && python3 -c ${shellQuote(MOD_IMPORT_SCRIPT)} ${shellQuote(capturedJsonStringify(mods))}`;
  try {
    const { output, exitCode } = await captureSandboxed(sandbox, cmd, { timeout: ENV_CHECK_SECONDS, signal });
    if (exitCode !== 0)
      return `Module import check failed (exit ${String(exitCode)}): ${output.trim().slice(0, 200)}`;
    const lastLine = output.trim().split("\n").at(-1) ?? "[]";
    const parsed: unknown = capturedJsonParse(lastLine);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return `Library import faults: ${parsed.map(String).join("; ")}.`;
  } catch (error) {
    return `Module import check failed: ${errorMessage(error)}.`;
  }
}

async function checkEnvScript(
  sandbox: CommandSandbox,
  toolTree: string | null,
  signal?: AbortSignal,
): Promise<string | null> {
  const envFile = toolTreeEnv(toolTree);
  if (envFile === undefined) return null;
  const label = `harness/.toolchain/${TOOL_TREE_ENV}`;
  let output: string;
  try {
    ({ output } = await captureSandboxed(
      sandbox,
      `source ${shellQuote(sandbox.toolBuild != null ? envFile : label)}; printf '\\n${ENV_CHECK_MARKER}%d\\n' "$?"`,
      { timeout: ENV_CHECK_SECONDS, envScript: false, signal },
    ));
  } catch (error) {
    return `${label} failed while sourced: ${errorMessage(error)}.`;
  }
  const [said = "", status] = output.split(ENV_CHECK_RE);
  if (status === undefined)
    return `${label} exited early when sourced, which silences subsequent shell commands.`;
  if (status === "0") return null;
  const last = said.trim().split("\n").at(-1);
  return `${label} returned status ${status} when sourced${hasText(last) ? `: ${last}` : ""}.`;
}

export function checkTool(bench: Checkable, sandbox: CommandSandbox): AgentTool {
  return tool({
    name: "check_harness",
    description:
      "Validate harness/ (free): open/freeze check, env.sh, installed programs & docs, practice use, portability, and campaign coupling.",
    parameters: Type.Object({}),
    execute: async (_args, _api, context) =>
      await frozen(bench, async ({ dir, harness }) => {
        const built = await buildToolchain(bench, harness.toolTree, context.abortSignal);
        const checkSandbox =
          built?.buildDir != null
            ? { ...sandbox, toolTree: harness.toolTree, toolBuild: built.buildDir }
            : sandbox;
        const env = await checkEnvScript(checkSandbox, harness.toolTree, context.abortSignal);
        const moduleCheck =
          harness.toolTree === null ? null : await checkModuleImports(checkSandbox, dir, context.abortSignal);
        context.abortSignal?.throwIfAborted();
        return text(
          checkSummary(bench, { harness, dir, toolBuild: built?.buildDir ?? null, env, moduleCheck }),
        );
      }),
  });
}
