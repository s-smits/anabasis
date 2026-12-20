import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { Limits } from "../kernel/condition.ts";
import { type Engine, engineReadRoots, pinnedEngines, type VerifierTree } from "../kernel/verify.ts";
import {
  chmodSync,
  cloneDirectory,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../meta/filesystem.ts";
import type { ToolOverlay } from "../sandbox/linux-bwrap.ts";
import { TOOL_TREE_DIR } from "../meta/bundle-layout.ts";
import { basename, dirname, join, resolve } from "../meta/path.ts";
import { retainTextHeadTail } from "../../vendor/claude-mem/text-truncation.ts";
import { runtimeProcess } from "../meta/process.ts";
import { errorMessage } from "../meta/runtime-values.ts";
import { claimRoot, endHolders, hostFolder } from "../sandbox/sandbox-root.ts";
import {
  commandIsolationPolicy,
  shellQuote,
  stageCommandIsolation,
  toolTreeEnv,
} from "../sandbox/isolation.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { BUILT_COMMAND_SCRATCH_ROOT } from "../sandbox/policy.ts";
import { solveIsolationPolicy, type SolveIsolationPolicy } from "../sandbox/base.ts";

export function linkInput(link: string, target: string | null): void {
  const prior = lstatSync(link, { throwIfNoEntry: false });
  if (prior?.isSymbolicLink() === true) {
    if (readlinkSync(link) === target) return;
    rmSync(link);
  } else if (prior !== undefined) renameSync(link, `${link}.local-${crypto.randomUUID()}`);
  if (target !== null) symlinkSync(target, link);
}

export interface SolveDirs {
  readonly root: string;
  readonly home: string;
  readonly temp: string;
  readonly staged: string;
  readonly host: string;
  readonly overlay?: ToolOverlay;
}

type ShellLimits = Pick<Limits, "shellDefaultSeconds" | "shellMaxSeconds">;

export interface CommandSandbox {
  readonly base: SolveIsolationPolicy;
  readonly dirs: SolveDirs;
  readonly toolTree: string | null;
  readonly toolBuild?: string | null | undefined;
  readonly limits: ShellLimits;
  readonly clock?: SolveClock | undefined;
}

interface SandboxPolicy {
  readonly repoRoot: string;
  readonly otherTrees?: readonly string[] | undefined;
  readonly packRoots?: readonly string[] | undefined;
  readonly readAllowRoots?: readonly string[] | undefined;
  readonly network?: boolean | undefined;
}

export interface ExaminerSandboxPolicy extends SandboxPolicy {
  readonly engines?: VerifierTree | undefined;
}

const SANDBOX_PROBES = new Map<string, Promise<string | null>>();
const SANDBOX_PROBE_MARK = "ANA-SANDBOX-PROBE";
const SANDBOX_PROBE_LIMITS = { shellDefaultSeconds: 20, shellMaxSeconds: 20 };

export type NetworkReach = "uv" | "pip" | "unreached";
export const INSTALLER_NOTE: Readonly<Record<Exclude<NetworkReach, "unreached">, string>> = {
  uv: " uv is installed, so use it for Python packages (`uv init`, `uv add`, `uv remove`, `uv run`, `uv tree`) rather than pip.",
  pip: " uv is not installed, so use pip for Python packages.",
};
export function networkSentence(network: NetworkReach): string {
  return network === "unreached"
    ? "It has no network access: a package index could not be reached from inside the sandbox when this process started, so nothing can be installed."
    : `It has network access: a package index was reached from inside the sandbox when this process started.${INSTALLER_NOTE[network]}`;
}
export const UNREACHED_MS = 10 * 60_000;
const REACH = new Map<string, { readonly at: number; readonly probe: Promise<NetworkReach> }>();
const COMPARISON_REACH = new Map<string, Promise<NetworkReach>>();
const REACH_MARK = "ANA-NETWORK-REACHED";
const UV_MARK = "ANA-UV-FOUND";
const REACH_COMMAND = `(curl -fsS -m 10 -o /dev/null https://pypi.org/simple/pip/ 2>/dev/null || python3 -c 'import urllib.request; urllib.request.urlopen("https://pypi.org/simple/pip/", timeout=10)' 2>/dev/null) && echo ${REACH_MARK} && command -v uv >/dev/null 2>&1 && echo ${UV_MARK}`;

export interface SolveClock {
  started: number | null;
  readonly seconds: number;
}

interface SandboxOptions {
  readonly onData: (data: Buffer, stream?: "stdout" | "stderr") => void;
  readonly signal?: AbortSignal | undefined;
  readonly timeout?: number | undefined;
  readonly bound?: number | undefined;
  readonly stage?: ((into: string) => void) | undefined;
  readonly envScript?: boolean | undefined;
  readonly cwd?: string | undefined;
  readonly toolBuildWrite?: string | undefined;
}

const SHELL = new NodeExecutionEnv({ cwd: "/", shellPath: "/bin/sh", shellEnv: {} });
let runSeq = 0;
const activeRuns = new Map<string, number>();

export function reserveSeconds(wallSeconds: number): number {
  return Math.min(60, Math.floor(wallSeconds / 8));
}

export function usedSeconds(clock: SolveClock | undefined, now = performance.now()): number | null {
  const started = clock?.started ?? null;
  return started === null ? null : (now - started) / 1000;
}

export function heldSeconds(
  timeout: number | undefined,
  { limits, clock }: Pick<CommandSandbox, "limits" | "clock">,
  now = performance.now(),
): { asked: number; seconds: number; nearEnd: boolean } {
  const asked = Math.max(1, Math.floor(timeout ?? limits.shellDefaultSeconds));
  const seconds = Math.min(asked, limits.shellMaxSeconds);
  const used = usedSeconds(clock, now);
  if (clock === undefined || used === null) return { asked, seconds, nearEnd: false };
  const left = Math.floor(clock.seconds - used - reserveSeconds(clock.seconds));
  return left > 0 && left < seconds
    ? { asked, seconds: left, nearEnd: true }
    : { asked, seconds, nearEnd: false };
}

export function solveDirs(id: string): SolveDirs {
  const root = join(BUILT_COMMAND_SCRATCH_ROOT, `solve-${id}`);
  return {
    root,
    home: join(root, "home"),
    temp: join(root, "tmp"),
    staged: join(root, "staged"),
    host: hostFolder(root),
  };
}

export const MEMORY_FILE = "MEMORY.md";
export const MEMORY_LIMIT = 10_000;

function boundedNote(text: string): string {
  if (text.length <= MEMORY_LIMIT) return text;
  const room = MEMORY_LIMIT - 40;
  const { head, tail } = retainTextHeadTail(text, (room * 2) / 3, room / 3);
  return `${head}\n[${String(text.length - head.length - tail.length)} characters cut here]\n${tail}`;
}

export function keepMemory(home: string, root: string, id: string): void {
  try {
    const file = join(home, MEMORY_FILE);
    const target = join(root, id);
    if (existsSync(target) || lstatSync(file, { throwIfNoEntry: false })?.isFile() !== true) return;
    const text = readFileSync(file, "utf8").trim();
    if (text === "") return;
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, MEMORY_FILE), `${boundedNote(text)}\n`);
  } catch {
    // Ignore note persistence failures so a round is never aborted over optional memory.
  }
}

export function sessionDirs(log: string, id: string): SolveDirs {
  return solveDirs(`build-${basename(dirname(log))}-${id}`);
}

export function keepCutNotes(log: string, id: string): void {
  keepMemory(sessionDirs(log, id).home, join(dirname(log), "memory"), id);
}

export function solverSandbox(sandbox: CommandSandbox): CommandSandbox {
  const { dirs } = sandbox;
  if (sandbox.toolTree === null) return sandbox;
  const lower = realpathSync(sandbox.toolTree);
  const toolTree = join(dirs.root, TOOL_TREE_DIR);
  if (runtimeProcess.platform === "darwin") {
    cloneDirectory(lower, toolTree);
    return { ...sandbox, toolTree };
  }
  const overlay = { lower, target: toolTree, upper: join(dirs.host, "upper"), work: join(dirs.host, "work") };
  for (const dir of [toolTree, overlay.upper, overlay.work]) mkdirSync(dir);
  return { ...sandbox, toolTree, dirs: { ...dirs, overlay } };
}

export function makeSolveDirs(dirs: SolveDirs): void {
  for (const dir of [dirs.home, dirs.temp, dirs.staged, dirs.host]) mkdirSync(dir, { recursive: true });
}

export async function sandboxBase(
  dirs: SolveDirs,
  policy: SandboxPolicy,
  who: string,
): Promise<SolveIsolationPolicy> {
  makeSolveDirs(dirs);
  const otherTrees = policy.otherTrees ?? [];
  const base = solveIsolationPolicy({
    repoRoot: policy.repoRoot,
    otherTrees,
    packRoots: policy.packRoots ?? [],
    readAllowRoots: policy.readAllowRoots ?? [],
    ...keyIfDefined("network", policy.network),
  });
  if ("unsupported" in base) throw new Error(`this host cannot sandbox ${who}: ${base.unsupported}`);
  const tested =
    SANDBOX_PROBES.get(base.policyHash) ??
    probeSandbox(
      { base, dirs, toolTree: null, limits: SANDBOX_PROBE_LIMITS },
      policy.repoRoot,
      otherTrees[0],
    );
  SANDBOX_PROBES.set(base.policyHash, tested);
  const probeError = await tested;
  if (probeError !== null) {
    if (SANDBOX_PROBES.get(base.policyHash) === tested) SANDBOX_PROBES.delete(base.policyHash);
    throw new Error(`the sandbox does not hold on this host, so ${who} is not started:\n${probeError}`);
  }
  return base;
}

export async function inExamSandbox<T>(
  given: {
    readonly dirs: SolveDirs;
    readonly sandbox: ExaminerSandboxPolicy;
    readonly who: string;
    readonly limits: ShellLimits;
  },
  run: (runtime: { readonly shell: CommandSandbox; readonly pinned: readonly Engine[] }) => Promise<T>,
): Promise<T> {
  const { dirs, sandbox, who, limits } = given;
  const { engines } = sandbox;
  const pinned = engines === undefined ? [] : pinnedEngines(engines);
  const reopened =
    engines === undefined || pinned.length === 0
      ? (sandbox.readAllowRoots ?? [])
      : [
          ...(sandbox.readAllowRoots ?? []),
          engines.tools,
          ...engineReadRoots(
            engines.tools,
            pinned.map(({ path }) => path),
          ),
        ];
  const tree = join(dirs.staged, "engines");
  const release = await claimRoot(dirs.root);
  try {
    const base = await sandboxBase(dirs, { ...sandbox, readAllowRoots: reopened }, who);
    for (const { name, path } of pinned) {
      const runs = join(tree, "bin", name);
      await Bun.write(runs, `#!/bin/sh\nexec ${shellQuote(path)} "$@"\n`);
      chmodSync(runs, 0o755);
    }
    const shell: CommandSandbox = { base, dirs, toolTree: pinned.length === 0 ? null : tree, limits };
    return await run({ shell, pinned });
  } finally {
    await release();
  }
}

export async function probeSandbox(
  sandbox: CommandSandbox,
  repoRoot: string,
  sibling?: string,
): Promise<string | null> {
  let folder: string | null = null;
  try {
    const manifest = join(resolve(repoRoot), "package.json");
    let canary = manifest;
    if (!existsSync(manifest)) {
      folder = mkdtempSync(join(resolve(repoRoot), ".ana-sandbox-probe-"));
      canary = join(folder, "canary.txt");
      writeFileSync(canary, `${SANDBOX_PROBE_MARK}\n`, { mode: 0o600 });
    }
    const theirs = sibling === undefined ? null : join(resolve(sibling), "package.json");
    const reads = [{ name: "repository canary", path: canary }];
    if (theirs !== null && existsSync(theirs)) {
      reads.push({ name: "other worktree's package.json", path: theirs });
    }
    const written = join(sandbox.dirs.staged, "probe");
    const command = [
      ...reads.map(
        ({ name, path }) =>
          `if cat ${shellQuote(path)} >/dev/null 2>&1; then echo ${shellQuote(`${name}: read`)}; else echo ${shellQuote(`${name}: refused`)}; fi`,
      ),
      `if true 2>/dev/null > ${shellQuote(written)}; then echo 'host folder: written'; else echo 'host folder: refused'; fi`,
      "cat brought > own && cat own || echo 'own folder: not written and read back'",
    ].join("\n");
    let out = "";
    const { exitCode } = await runSandboxed(sandbox, command, {
      onData: (data) => {
        out += data.toString();
      },
      stage: (into) => writeFileSync(join(into, "brought"), `${SANDBOX_PROBE_MARK}\n`),
    });
    const lines = out.trim().split("\n");
    const refused = [...reads.map(({ name }) => name), "host folder"].every((name) =>
      lines.includes(`${name}: refused`),
    );
    return refused && lines.includes(SANDBOX_PROBE_MARK) ? null : `${out.trim()}\nexit ${String(exitCode)}`;
  } catch (error) {
    return `the sandbox probe did not run: ${errorMessage(error)}`;
  } finally {
    if (folder !== null) rmSync(folder, { recursive: true, force: true });
    rmSync(join(sandbox.dirs.staged, "probe"), { force: true });
  }
}

async function probeReach(sandbox: CommandSandbox): Promise<NetworkReach> {
  let out = "";
  await runSandboxed({ ...sandbox, toolTree: null, toolBuild: null }, REACH_COMMAND, {
    onData: (data) => {
      out += data.toString();
    },
    timeout: 30,
  }).catch(() => undefined);
  if (!out.includes(REACH_MARK)) return "unreached";
  return out.includes(UV_MARK) ? "uv" : "pip";
}

export async function networkReach(
  sandbox: CommandSandbox,
  {
    now = Date.now(),
    probe = probeReach,
    comparison,
  }: { now?: number; probe?: typeof probeReach; comparison?: string } = {},
): Promise<NetworkReach> {
  const key = sandbox.base.policyHash;
  if (comparison !== undefined) {
    const pinnedKey = `${comparison}\0${key}`;
    const pinned = COMPARISON_REACH.get(pinnedKey);
    if (pinned !== undefined) return pinned;
    const reading = networkReach(sandbox, { now, probe });
    COMPARISON_REACH.set(pinnedKey, reading);
    return reading;
  }
  const known = REACH.get(key);
  if (known !== undefined && (now - known.at < UNREACHED_MS || (await known.probe) !== "unreached")) {
    return known.probe;
  }
  const latest = REACH.get(key);
  if (latest !== undefined && latest !== known) return latest.probe;
  const current = { at: now, probe: probe(sandbox) };
  REACH.set(key, current);
  return current.probe;
}

function killGroup(group: number): void {
  try {
    runtimeProcess.kill(-group, "SIGKILL");
  } catch {
    // process group already exited
  }
}

export async function runSandboxed(
  sandbox: CommandSandbox,
  command: string,
  options: SandboxOptions,
): Promise<{ exitCode: number | null }> {
  const { dirs } = sandbox;
  for (const dir of [dirs.home, dirs.temp]) mkdirSync(dir, { recursive: true });
  let into: string | null = null;
  const rootKey = resolve(dirs.root);
  const tag = String((runSeq += 1));
  const leader = join(dirs.host, `leader-${tag}`);
  const profileFile = join(dirs.host, `command-${tag}.sb`);
  activeRuns.set(rootKey, (activeRuns.get(rootKey) ?? 0) + 1);
  try {
    if (options.stage !== undefined) {
      into = mkdtempSync(join(dirs.staged, "in-"));
      options.stage(into);
    }
    const basePolicy = commandIsolationPolicy(sandbox.base, {
      ...dirs,
      toolTree: sandbox.toolTree,
      toolBuild: sandbox.toolBuild ?? null,
      toolBuildWrite: options.toolBuildWrite ?? null,
    });
    const envScript =
      options.envScript === false
        ? {}
        : keyIfDefined("BASH_ENV", toolTreeEnv(sandbox.toolTree, dirs.overlay?.lower));
    const policy = { ...basePolicy, environment: { ...basePolicy.environment, ...envScript } };
    const line =
      into === null
        ? command
        : `w=$(mktemp -d "$TMPDIR/in.XXXXXX") || exit\ncp -R ${shellQuote(into)}/. "$w" && cd "$w" && {\n${command}\n}\ns=$?\ncd / && rm -rf "$w"\nexit $s`;
    const staged = stageCommandIsolation(policy, profileFile, line);
    const seconds = options.bound ?? heldSeconds(options.timeout, sandbox).seconds;
    const result = await SHELL.exec(
      `echo $$ > ${shellQuote(leader)}\n${staged}`,
      {
        cwd: options.cwd ?? dirs.home,
        onOutput: (text, _context, info) => options.onData(Buffer.from(text), info.stream),
        timeout: seconds,
        env: policy.environment,
        inheritEnv: false,
      },
      options.signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(options.signal, BACKGROUND_CONTEXT),
    );
    if (!result.ok) {
      if (result.error.code === "timeout") {
        throw new Error(`timeout:${String(seconds)}`, { cause: result.error });
      }
      throw result.error;
    }
    return { exitCode: result.value.exitCode };
  } finally {
    const remaining = (activeRuns.get(rootKey) ?? 1) - 1;
    if (remaining <= 0) activeRuns.delete(rootKey);
    else activeRuns.set(rootKey, remaining);
    const parsed = existsSync(leader) ? Number.parseInt(readFileSync(leader, "utf8"), 10) : Number.NaN;
    const group = Number.isInteger(parsed) && parsed > 1 ? parsed : undefined;
    if (remaining <= 0) {
      endHolders(dirs.root, { group, spareOwn: true });
    } else if (group !== undefined) {
      killGroup(group);
    }
    rmSync(leader, { force: true });
    rmSync(profileFile, { force: true });
    if (into !== null) rmSync(into, { recursive: true, force: true });
  }
}
