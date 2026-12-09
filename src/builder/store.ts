import { Type } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import { callPrograms } from "../kernel/call-programs.ts";
import type { Contract } from "../kernel/contract.ts";
import { type LogEvent, read } from "../kernel/log.ts";
import { practiceRan } from "../kernel/solves.ts";
import { traceOf } from "../kernel/trace.ts";
import type { PublicTask } from "../solver/prompt.ts";
import { CORRECTNESS_MODEL_DIR, TOOL_HOST_DIR, TOOL_TREE_DIR, TOOL_TREE_ENV } from "../meta/bundle-layout.ts";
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
} from "../meta/filesystem.ts";
import { containsPath } from "../meta/path-containment.ts";
import { basename, dirname, join, relative, resolve } from "../meta/path.ts";
import { asRecord, isString } from "../meta/json-shape.ts";
import { asError, errorMessage } from "../meta/runtime-values.ts";
import { countBy } from "../meta/tally.ts";
import { plural } from "../meta/text.ts";
import { toolTreeEnv } from "../sandbox/isolation.ts";
import {
  formatKeys,
  harnessPortabilitySummary,
  namedTasks,
  ownFiles,
  readHarnessFiles,
} from "../harness/files.ts";
import { type Harness, openHarness, pathsUnder, treeStamp } from "../harness/open.ts";
import { bashSyntaxFault } from "../harness/place.ts";
import { installedDocs, installedPrograms } from "../harness/programs.ts";
import { writeStarter } from "../harness/starter.ts";
import { text, tool } from "../tools/answer.ts";
import { selectedCodingTools } from "../tools/coding.ts";
import { type CommandSandbox, runSandboxed } from "../tools/command.ts";
import { short } from "../campaign/move.ts";
import { namesOf } from "../campaign/names.ts";

export interface HarnessSnapshot {
  readonly dir: string;
  readonly harness: Harness;
}

export interface Freezing {
  readonly request: { readonly states: string };
  readonly home: string;
  tree: { readonly stamp: string; readonly dir: string } | null;
  opened: HarnessSnapshot | null;
}

export const HOME_TOOL_TREE = `harness/${TOOL_TREE_DIR}`;

const LINKED_TREE_BYTES = 100 * 1024 * 1024;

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
      path === TOOL_TREE_ENV || ((stat.mode & 0o111) !== 0 && readHeadSync(full, 2).toString() === "#!");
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

function campaignTies(dir: string, files = readHarnessFiles(dir, [], [])): string[] {
  const guideRefs = files.keptHostRefNames.filter((name) => name !== "submit");
  return [
    ...(existsSync(join(dir, TOOL_TREE_DIR, TOOL_HOST_DIR)) ? [`.toolchain/${TOOL_HOST_DIR}/`] : []),
    ...files.campaignRefFiles.map((file) => `.toolchain/${file}`),
    ...(guideRefs.length > 0 ? [`the guide (${guideRefs.join(", ")})`] : []),
  ];
}

function refuseCampaignFiles(dir: string): void {
  const coupled = campaignTies(dir);
  if (coupled.length > 0) {
    throw new Error(
      `harness/ ties ${coupled.join(", ")} to this campaign, which exported harnesses cannot follow: they meet workspaces without this campaign's task and answer files, so each program takes the files it reads as arguments and the guide names none of them`,
    );
  }
}

export async function snapshot(bench: Freezing): Promise<HarnessSnapshot> {
  return await frozen(bench, ({ dir, harness }) => {
    refuseCampaignFiles(dir);
    const kept = join(dirname(dir), harness.digest);
    try {
      renameSync(dir, kept);
    } catch (error) {
      if (!existsSync(kept)) throw error;
    }
    bench.opened = {
      dir: kept,
      harness: { ...harness, toolTree: harness.toolTree === null ? null : join(kept, TOOL_TREE_DIR) },
    };
    return bench.opened;
  });
}

export async function harnessNow(bench: Freezing): Promise<string | Error> {
  return await frozen(bench, ({ dir, harness }) => {
    refuseCampaignFiles(dir);
    return harness.digest;
  }).catch(asError);
}

interface Checkable extends Freezing {
  readonly request: { readonly states: string; readonly log: string; readonly contract: Contract };
  readonly reference: HarnessSnapshot;
  readonly tasks: readonly { readonly task: PublicTask }[];
}

const LIST_FORMAT = new Intl.ListFormat("en", { style: "long", type: "conjunction" });
const listText = (parts: readonly string[]) => LIST_FORMAT.format(parts);

function countPhrases(rows: readonly (readonly [number, string, string?, (readonly string[])?])[]): string[] {
  return rows.flatMap(([count, unit, suffix = "", names = []]) => {
    if (count === 0) return [];
    const detail =
      names.length === 0
        ? ""
        : ` (${names.slice(0, 6).join(", ")}${names.length > 6 ? `, +${String(names.length - 6)} more` : ""})`;
    return [`${plural(count, unit)}${suffix}${detail}`];
  });
}

const PUBLIC_PY_MODULE = /^[A-Za-z]\w*$/u;
const MAX_BIN_SOURCE_BYTES = 262_144;

function ownPythonModules(dir: string): string[] {
  return [
    ...new Set(
      ownFiles(dir).paths.flatMap((path) => {
        if (!path.endsWith(".py") || path.startsWith("bin/") || path.startsWith(`${TOOL_HOST_DIR}/`)) {
          return [];
        }
        const base = basename(path, ".py");
        const name = base === "__init__" ? basename(dirname(path)) : base;
        return PUBLIC_PY_MODULE.test(name) ? [name] : [];
      }),
    ),
  ].toSorted();
}

function toolArgsOf(
  calls: readonly ReturnType<typeof traceOf>["calls"][number][],
  fields: Readonly<Record<string, string>>,
): string[] {
  return calls.flatMap(({ tool: name, args }) => {
    const field = fields[name];
    const value = field === undefined ? undefined : asRecord(args)?.[field];
    if (isString(value)) return [value];
    return Array.isArray(value)
      ? value.flatMap((entry) => {
          const next = asRecord(entry)?.newText;
          return isString(next) ? [next] : [];
        })
      : [];
  });
}

function binSourcesOf(tree: string, called: ReadonlySet<string>): string[] {
  const binDir = join(tree, "bin");
  return [...called].flatMap((name) => {
    const file = join(binDir, name);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    return stat?.isFile() === true && stat.size <= MAX_BIN_SOURCE_BYTES ? [readFileSync(file, "utf8")] : [];
  });
}

function unusedPracticeLine<T>(
  label: string,
  items: readonly string[],
  runs: readonly T[],
  has: (run: T, name: string) => boolean,
  used: (run: T, name: string) => boolean,
): string[] {
  const unused = items.flatMap((name) => {
    const eligible = runs.filter((run) => has(run, name));
    return eligible.length > 0 && !eligible.some((run) => used(run, name))
      ? [`${name} 0/${String(eligible.length)}`]
      : [];
  });
  return unused.length === 0 ? [] : [`${label}: ${unused.join(", ")}.`];
}

function programUsageLine(
  programs: readonly string[],
  runs: readonly {
    readonly presentPrograms: ReadonlySet<string>;
    readonly called: ReadonlySet<string>;
    readonly failedByProgram: Readonly<Record<string, number>>;
  }[],
): string[] {
  if (programs.length === 0) return [];
  const tallies = programs.map((name) => {
    const eligible = runs.filter(({ presentPrograms }) => presentPrograms.has(name));
    return {
      name,
      total: eligible.length,
      used: eligible.filter(({ called }) => called.has(name)).length,
      failed: eligible.reduce((sum, { failedByProgram }) => sum + (failedByProgram[name] ?? 0), 0),
    };
  });
  const groups = Map.groupBy(tallies, ({ used }) => (used > 0 ? "ran" : "unused"));
  const listed = (group: "ran" | "unused") =>
    (groups.get(group) ?? [])
      .map(({ name, total, used, failed }) =>
        total === 0
          ? `${name} (unpractised)`
          : `${name} ${String(used)}/${String(total)}${failed === 0 ? "" : ` (${plural(failed, "failed call")})`}`,
      )
      .join(", ") || "none";
  return [`Practice use: ${listed("ran")}. Unused in practice: ${listed("unused")}.`];
}

function practiceUsageLines(
  events: readonly LogEvent[],
  states: string,
  reference: string,
  wanted: {
    readonly programs: readonly string[];
    readonly modules: readonly string[];
    readonly docs: readonly string[];
  },
): string[] {
  const { programs, modules, docs } = wanted;
  const ran = practiceRan(events).filter(({ under }) => under.harness !== reference);
  if (ran.length === 0) return [];
  const runs = ran.map(({ id, under }) => {
    const state = join(states, under.harness);
    const tree = join(state, TOOL_TREE_DIR);
    const calls = traceOf(events, "solve", id).calls;
    const called = new Set(calls.flatMap((call) => callPrograms(call).programs));
    const failedByProgram = countBy(
      calls.flatMap((call) => (call.isError ? [...new Set(callPrograms(call).programs)] : [])),
      (prog) => prog,
    );
    return {
      presentPrograms: new Set(installedPrograms(tree)),
      presentModules: new Set(ownPythonModules(state)),
      presentDocs: new Set(installedDocs(tree).map(({ name }) => name)),
      called,
      failedByProgram,
      moduleSources: [
        ...toolArgsOf(calls, { bash: "command", write: "content", edit: "edits" }),
        ...binSourcesOf(tree, called),
      ],
      docTexts: toolArgsOf(calls, { read: "path", bash: "command" }),
    };
  });
  return [
    ...programUsageLine(programs, runs),
    ...unusedPracticeLine(
      "Unused Python modules in practice",
      modules,
      runs,
      ({ presentModules }, name) => presentModules.has(name),
      ({ moduleSources }, name) => {
        const importRe = new RegExp(`(?:\\b(?:import|from)\\s+${name}\\b|-m\\s+${name}\\b)`, "u");
        return moduleSources.some((source) => importRe.test(source));
      },
    ),
    ...unusedPracticeLine(
      "Unused docs in practice",
      docs,
      runs,
      ({ presentDocs }, name) => presentDocs.has(name),
      ({ docTexts }, name) => docTexts.some((each) => each.includes(name)),
    ),
  ];
}

function opens(bench: Checkable, harness: Harness, dir: string, envIssue: string | null = null): string {
  const { contract } = bench.request;
  const presets = selectedCodingTools(harness.presets);
  const programs = installedPrograms(harness.toolTree);
  const docs = installedDocs(harness.toolTree).map(({ name }) => name);
  const ruleIds = [...new Set(contract.rules.map(({ id }) => id).filter((id) => id !== ""))];
  const info = readHarnessFiles(dir, [...new Set(formatKeys(contract.answerFormat))], ruleIds);
  const { guide, toolFiles, toolLines, ratio } = harnessPortabilitySummary(info);
  const guideLine =
    harness.guide === null
      ? "Guide: none."
      : `Guide: ${plural(guide, "line")}${info.hasSplit ? `, of which solvers read only the ${String(info.keptLines)} before its "Validity and score" heading (text after it is ignored)` : ""} (${ratio}).`;
  const fileIssues = countPhrases([
    [info.hostPaths, "path", " to this machine"],
    [info.hostShebangs, "host-specific shebang"],
    [info.plainBins, "non-executable file", " in bin/"],
    [info.brokenLinks, "broken link"],
  ]);
  const ties = campaignTies(dir, info);
  const guideIssues = countPhrases([
    [info.keptHostRefs, "host reference", "", info.keptHostRefNames],
    [info.keptRuleIds, "rule id", "", info.keptRuleIdNames],
    [info.keptFormatKeys, "answer field", "", info.keptFormatKeyNames],
  ]);
  const mentions = namedTasks(
    info.written,
    bench.tasks.map(({ task }) => task),
  );
  const traceEvents = read(bench.request.log, (kind) => kind.endsWith(".turn"));
  const usageLines = practiceUsageLines(traceEvents, bench.request.states, bench.reference.harness.digest, {
    programs,
    modules: ownPythonModules(dir),
    docs,
  });
  return [
    "The harness opens.",
    `pi's tools: ${presets.join(", ") || "none"}.`,
    `Programs: ${programs.join(", ") || "none"}.`,
    ...(docs.length === 0 ? [] : [`Docs: ${docs.join(", ")}.`]),
    ...usageLines,
    guideLine,
    ...(toolFiles > 0
      ? [`Your files under .toolchain/: ${plural(toolFiles, "file")}, ${plural(toolLines, "line")}.`]
      : []),
    ...(envIssue === null ? [] : [envIssue]),
    ...(programs.length > 0 && !presets.includes("bash")
      ? ["The solver has no shell, so it can run none of the programs itself."]
      : []),
    ...(fileIssues.length > 0 ? [`Files in harness/ carry ${listText(fileIssues)}.`] : []),
    ...(guideIssues.length > 0
      ? [`The guide names ${listText(guideIssues)}; campaign solves and exported harnesses read it alike.`]
      : []),
    ...(info.coupledBins.length > 0
      ? [
          `Programs parsing campaign answer keys (${info.coupledBins.join(", ")}): exported harnesses run without this exam's schema.`,
        ]
      : []),
    ...(ties.length > 0
      ? [`Practice and comparisons refuse it: it ties ${ties.join(", ")} to this campaign.`]
      : []),
    ...(mentions.length > 0 ? [`Matches a practice task: ${mentions.join("; ")}.`] : []),
  ].join("\n");
}

const ENV_CHECK_MARKER = "ANA_ENV_CHECK_STATUS=";

async function checkEnvScript(wall: CommandSandbox, toolTree: string | null): Promise<string | null> {
  if (toolTreeEnv(toolTree) === undefined) return null;
  const chunks: Buffer[] = [];
  const label = `harness/.toolchain/${TOOL_TREE_ENV}`;
  try {
    await runSandboxed(wall, `source "${label}"; printf '\\n${ENV_CHECK_MARKER}%d\\n' "$?"`, {
      onData: (data) => chunks.push(data),
      timeout: 15,
      envScript: false,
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

export function checkTool(bench: Checkable, wall: CommandSandbox): AgentTool {
  return tool({
    name: "check_harness",
    description:
      "Validate harness/ (free): tools, programs, guide size, leaks, env.sh, and practice matches.",
    parameters: Type.Object({}),
    execute: async () =>
      await frozen(bench, async ({ dir, harness }) => {
        const envIssue = await checkEnvScript(wall, harness.toolTree);
        return text(opens(bench, harness, dir, envIssue));
      }),
  });
}
