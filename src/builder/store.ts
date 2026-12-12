import { Type } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import { callPrograms } from "../kernel/call-programs.ts";
import type { Contract } from "../kernel/contract.ts";
import { type LogEvent, read } from "../kernel/log.ts";
import { effectiveRulings, ended, isExcludedRejection, passed, practiceRan } from "../kernel/solves.ts";
import { taskStates } from "../kernel/task.ts";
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
import { keyIfDefined } from "../meta/optional-key.ts";
import { asError, errorMessage } from "../meta/runtime-values.ts";
import { countBy } from "../meta/tally.ts";
import { hasWholeToken, plural } from "../meta/text.ts";
import { shellQuote, toolTreeEnv } from "../sandbox/isolation.ts";
import { formatKeys, readHarnessFiles, scanTaskLeaks } from "../harness/files.ts";
import { type Harness, openHarness } from "../harness/open.ts";
import { pathsUnder, treeStamp } from "../meta/digest.ts";
import { bashSyntaxFault, foreignTreeFiles } from "../harness/place.ts";
import { beforeSubmitHook, installedDocs, installedPrograms } from "../harness/programs.ts";
import { writeStarter } from "../harness/starter.ts";
import { BEFORE_SUBMIT, text, tool } from "../tools/answer.ts";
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
  const guideRefs = files.keptHostRefNames;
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
  readonly faulty?: ReadonlySet<string>;
}

type PracticeRecord = { readonly solves: string[]; passed: number };

export function practiceRecords(
  events: readonly LogEvent[],
  focus?: { readonly digest: string; readonly referenceDigest: string | null },
): {
  readonly records: Map<string, Map<string, PracticeRecord>>;
  readonly excluded: number;
} {
  const stands = effectiveRulings(events);
  const records = new Map<string, Map<string, PracticeRecord>>();
  let excluded = 0;
  for (const solve of ended(practiceRan(events))) {
    const { harness, task } = solve.under;
    if (focus !== undefined && harness !== focus.digest && harness !== focus.referenceDigest) continue;
    if (solve.ending?.outcome === "non-result") continue;
    const pass = passed(solve);
    if (isExcludedRejection(events, solve, stands) || pass === null) {
      if (harness === focus?.digest) excluded += 1;
      continue;
    }
    const forTask = records.get(task) ?? new Map<string, PracticeRecord>();
    records.set(task, forTask);
    const held = forTask.get(harness) ?? { solves: [], passed: 0 };
    held.solves.push(solve.id);
    if (pass) held.passed += 1;
    forTask.set(harness, held);
  }
  return { records, excluded };
}

const practiceRuns = (events: readonly LogEvent[], reference: string) =>
  ended(practiceRan(events)).filter(
    ({ under, ending }) => under.harness !== reference && ending?.outcome !== "non-result",
  );

function programUsageLine(
  events: readonly LogEvent[],
  states: string,
  ran: ReturnType<typeof practiceRuns>,
  programs: readonly string[],
): string[] {
  if (programs.length === 0 || ran.length === 0) return [];
  const runs = ran.map(({ id, under }) => {
    const { calls } = traceOf(events, "solve", id);
    return {
      present: new Set(installedPrograms(join(states, under.harness, TOOL_TREE_DIR))),
      called: new Set(calls.flatMap((call) => callPrograms(call).programs)),
      failed: countBy(
        calls.flatMap((call) => (call.isError ? [...new Set(callPrograms(call).programs)] : [])),
        (prog) => prog,
      ),
    };
  });
  const tallies = programs.map((name) => {
    const eligible = runs.filter(({ present }) => present.has(name));
    return {
      name,
      total: eligible.length,
      used: eligible.filter(({ called }) => called.has(name)).length,
      failed: eligible.reduce((sum, { failed }) => sum + (failed[name] ?? 0), 0),
    };
  });
  const format = (group: readonly (typeof tallies)[number][]) =>
    group
      .map(({ name, total, used, failed }) =>
        total === 0
          ? `${name} (unpractised)`
          : `${name} ${String(used)}/${String(total)}${failed === 0 ? "" : ` (${plural(failed, "failed call")})`}`,
      )
      .join(", ") || "none";
  const used = tallies.filter((each) => each.used > 0);
  const unused = tallies.filter((each) => each.used === 0);
  return [`Practice use: ${format(used)}. Unused in practice: ${format(unused)}.`];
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
  events: readonly LogEvent[],
  states: string,
  runs: ReturnType<typeof practiceRuns>,
  hook: string | null,
): string[] {
  if (hook === null) return [];
  const ran = runs.filter(
    ({ under }) => beforeSubmitHook(join(states, under.harness, TOOL_TREE_DIR)) !== null,
  );
  if (ran.length === 0) return ["Hooks: before_submit."];
  const nudged = ran.filter(({ id }) =>
    traceOf(events, "solve", id).calls.some(
      (call) => call.tool === "submit" && call.text.startsWith(BEFORE_SUBMIT.nudgePrefix),
    ),
  ).length;
  return [`Hooks: before_submit (${String(nudged)}/${String(ran.length)} nudged in practice).`];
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
  harness: Harness,
  dir: string,
  runtime: { readonly env: string | null; readonly bins: readonly string[] },
): string {
  const programs = installedPrograms(harness.toolTree);
  const hook = beforeSubmitHook(harness.toolTree);
  const docs = installedDocs(harness.toolTree).map(({ name }) => name);
  const info = readHarnessFiles(dir, [...new Set(formatKeys(bench.request.contract.answerFormat))], []);
  const ties = campaignTies(dir, info);
  const faults = [
    ...(info.hostShebangs > 0 ? [plural(info.hostShebangs, "host-specific shebang")] : []),
    ...(info.plainBins > 0 ? [`${plural(info.plainBins, "non-executable file")} in bin/ or hooks/`] : []),
    ...(info.brokenLinks > 0 ? [plural(info.brokenLinks, "broken link")] : []),
  ];
  const mentions = namedTaskIds(info.written, bench.tasks);
  const leaks = practiceLeakNotes(info.written, bench.tasks);
  const events = read(bench.request.log, (kind) => kind.endsWith(".turn"));
  const exactSummary = exactPracticeSummary(
    events,
    harness.digest,
    bench.reference.harness.digest,
    bench.faulty,
  );
  const runs =
    hook === null && programs.length === 0 ? [] : practiceRuns(events, bench.reference.harness.digest);
  const guideLines = info.size?.guide ?? 0;
  return [
    "The harness opens.",
    `Programs: ${programs.join(", ") || "none"}.`,
    ...hookLine(events, bench.request.states, runs, hook),
    ...(docs.length === 0 ? [] : [`Docs: ${docs.join(", ")}.`]),
    ...programUsageLine(events, bench.request.states, runs, programs),
    harness.guide === null
      ? "Guide: none."
      : `Guide: ${plural(guideLines, "line")}${info.hasSplit ? ` (text after "Validity and score" is ignored)` : ""}.`,
    ...(runtime.env === null ? [] : [runtime.env]),
    ...(runtime.bins.length === 0 ? [] : [`Startup check (clean PYTHONPATH): ${runtime.bins.join("; ")}.`]),
    ...formatForeign(harness.toolTree),
    ...(faults.length > 0 ? [`Tree faults: ${faults.join(", ")}.`] : []),
    ...(info.unvendoredFetchers.length > 0
      ? [
          `Unvendored package fetchers (${info.unvendoredFetchers.join(", ")}): vendor packages into .toolchain/ instead of running uv run --with or pip install at solve time.`,
        ]
      : []),
    ...(info.coupledBins.length > 0
      ? [
          `Advisory (non-blocking in campaign; stripped on external export): programs parsing campaign answer keys (${info.coupledBins.join(", ")}): exported harnesses run without this exam's schema.`,
        ]
      : []),
    ...(ties.length > 0
      ? [`Practice and comparisons refuse it: it ties ${ties.join(", ")} to this campaign.`]
      : []),
    ...(mentions.length > 0 ? [`Names a practice task id: ${mentions.join("; ")}.`] : []),
    ...leaks,
    `Digest: ${harness.digest.slice(0, 8)} (${exactSummary}).`,
  ].join("\n");
}

export function exactPracticeSummary(
  events: readonly LogEvent[],
  digest: string,
  referenceDigest: string | null = null,
  faulty?: ReadonlySet<string>,
): string {
  const { records, excluded } = practiceRecords(events, { digest, referenceDigest });
  const states = taskStates(events);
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
      states.get(task) !== "disputed" &&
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
  toolTree: string | null,
  signal?: AbortSignal,
): Promise<string[]> {
  const aborted = () => signal?.aborted === true;
  if (toolTree === null || aborted()) return [];
  const binDir = join(home, HOME_TOOL_TREE, "bin");
  const bins = existsSync(binDir)
    ? readdirSync(binDir)
        .filter((name) => {
          const stat = lstatSync(join(binDir, name));
          return !stat.isDirectory() && (stat.isSymbolicLink() || (stat.mode & 0o111) !== 0);
        })
        .toSorted()
        .slice(0, BIN_SMOKE_CAP)
        .map((name) => ({
          label: `bin/${name}`,
          cmd: `d=$(mktemp -d "$TMPDIR/uv.XXXXXX") && trap 'rm -rf "$d"' EXIT && env -u PYTHONPATH UV_OFFLINE=1 UV_CACHE_DIR="$d" ${shellQuote(`./harness/.toolchain/bin/${name}`)} --help </dev/null >/dev/null`,
          timeoutNote: "on --help",
        }))
    : [];
  const targets = [
    ...bins,
    ...(beforeSubmitHook(toolTree) === null
      ? []
      : [
          {
            label: "hooks/before_submit",
            cmd: `d=$(mktemp -d "$TMPDIR/uv.XXXXXX") && w=$(mktemp -d "$TMPDIR/wk.XXXXXX") && trap 'rm -rf "$d" "$w"' EXIT && h="$PWD/harness/.toolchain/hooks/before_submit" && (cd "$w" && env -u PYTHONPATH UV_OFFLINE=1 UV_CACHE_DIR="$d" "$h") </dev/null >/dev/null`,
            timeoutNote: "on empty workspace",
          },
        ]),
  ];
  const issues: string[] = [];
  for (const target of targets) {
    if (aborted()) break;
    const chunks: Buffer[] = [];
    try {
      const { exitCode } = await runSandboxed(sandbox, target.cmd, {
        onData: (data) => {
          chunks.push(data);
        },
        timeout: BIN_SMOKE_TIMEOUT,
        envScript: false,
        ...keyIfDefined("signal", signal),
      });
      if (exitCode === 0) continue;
      const out = Buffer.concat(chunks).toString("utf8");
      const line = out
        .split("\n")
        .map((each) => each.trim())
        .find((each) => BIN_SMOKE_ERR_RE.test(each));
      if (line !== undefined) {
        issues.push(`${target.label}: ${line.slice(0, 140)}`);
      } else if (exitCode === 126 || exitCode === 127) {
        const last =
          out
            .split("\n")
            .findLast((each) => each.trim() !== "")
            ?.trim() ?? `exit ${String(exitCode)}`;
        issues.push(`${target.label}: ${last.slice(0, 140)}`);
      }
    } catch (error) {
      if (aborted()) break;
      const msg = errorMessage(error);
      const timed = /^timeout:(\d+)$/u.exec(msg);
      if (timed === null) {
        issues.push(`${target.label}: ${msg.slice(0, 140)}`);
      } else {
        const secs = Number(timed[1]);
        if (secs >= BIN_SMOKE_TIMEOUT) {
          issues.push(`${target.label}: timed out after ${String(secs)}s ${target.timeoutNote}`);
        }
      }
    }
  }
  return issues;
}

async function checkEnvScript(
  sandbox: CommandSandbox,
  toolTree: string | null,
  signal?: AbortSignal,
): Promise<string | null> {
  if (toolTreeEnv(toolTree) === undefined) return null;
  const chunks: Buffer[] = [];
  const label = `harness/.toolchain/${TOOL_TREE_ENV}`;
  try {
    await runSandboxed(sandbox, `source "${label}"; printf '\\n${ENV_CHECK_MARKER}%d\\n' "$?"`, {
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
        const env = await checkEnvScript(sandbox, harness.toolTree, context.abortSignal);
        const bins = await checkBinSmoke(sandbox, bench.home, harness.toolTree, context.abortSignal);
        return text(checkSummary(bench, harness, dir, { env, bins }));
      }),
  });
}
