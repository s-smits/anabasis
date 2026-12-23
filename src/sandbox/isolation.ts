import { TOOL_HOST_DIR, TOOL_TREE_DIR, TOOL_TREE_ENV } from "../meta/bundle-layout.ts";
import { compareCodeUnits, sha256 } from "../meta/digest.ts";
import {
  containsPath,
  existsSync,
  lstatSync,
  posixContainsPath,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { isString, keyIfDefined, keyIfNotNull } from "../meta/json-shape.ts";
import { availableParallelism, tmpdir } from "../meta/os.ts";
import { basename, dirname, join, relative, resolve } from "../meta/path.ts";
import { capturedExecPath, type RuntimePlatform, runtimeProcess } from "../meta/process.ts";
import {
  bwrapCommandArgs,
  LINUX_BWRAP_ID,
  type LinuxBwrapRuntime,
  linuxBwrapSupport,
  nodeRuntimeReadRoots,
  type ToolOverlay,
} from "./linux-bwrap.ts";
import {
  DARWIN_SEATBELT_ID,
  darwinCommandProfile,
  type DarwinSeatbeltRuntime,
  darwinSeatbeltSupport,
} from "./darwin-seatbelt.ts";
import type { SandboxSupport } from "./policy.ts";
import {
  ancestorDirectories,
  canonicalForms,
  canonicalRoots,
  closedHome,
  darwinToolchainInstallRoots,
  hostToolchainEnv,
  toolchainPathDirs,
  userTempRules,
} from "./toolchain.ts";

interface OsIsolationRuntime extends LinuxBwrapRuntime, DarwinSeatbeltRuntime {
  platform?: RuntimePlatform;
}

function osIsolationSupport(runtime: OsIsolationRuntime = {}): SandboxSupport {
  const platform = runtime.platform ?? runtimeProcess.platform;
  if (platform === "darwin") return darwinSeatbeltSupport(runtime);
  if (platform === "linux") return linuxBwrapSupport(runtime);
  return { unsupported: "no OS isolation mechanism is available on this platform" };
}

export const HOST_SOLVE_ISOLATION_PROFILE_ID = "harness-host-solve-isolated";

export interface SolveIsolationPolicy {
  profileId: typeof HOST_SOLVE_ISOLATION_PROFILE_ID;
  policyHash: string;
  deniedReadRoots: string[];
  allowedReadRoots: string[];
  mechanismPath: string;
  mechanismId: string;
  network: boolean;
}

export function solveIsolationPolicy(input: {
  repoRoot: string;
  otherTrees?: readonly string[];
  packRoots?: readonly string[];
  runtime?: OsIsolationRuntime;
  readAllowRoots?: readonly string[];
  network?: boolean;
}): SolveIsolationPolicy | { unsupported: string } {
  const support = osIsolationSupport(input.runtime);
  if ("unsupported" in support) return support;
  const home = closedHome();
  if (home === undefined) {
    return { unsupported: "HOME is a relative path, so the wall cannot name the home it closes" };
  }
  const reads = canonicalRoots([
    input.repoRoot,
    ...(input.otherTrees ?? []),
    ...(input.packRoots ?? []),
    home,
  ]);
  const sharedTmp = canonicalRoots([tmpdir(), ...userTempRules().shared]);
  const allowedReads = canonicalRoots([...nodeRuntimeReadRoots(), ...(input.readAllowRoots ?? [])]).filter(
    (path) =>
      reads.some((root) => posixContainsPath(path, root)) ||
      sharedTmp.some((root) => posixContainsPath(path, root)),
  );
  const network = input.network ?? true;
  const identity = {
    profileId: HOST_SOLVE_ISOLATION_PROFILE_ID,
    mechanism: { path: support.mechanismPath, sha256: support.mechanismDigest },
    default: support.mechanismId === DARWIN_SEATBELT_ID ? "deny" : "allow",
    deniedReads: reads,
    deniedWrites: reads,
    allowedReads,
  };
  return {
    profileId: HOST_SOLVE_ISOLATION_PROFILE_ID,
    policyHash: sha256(capturedJsonStringify(network ? identity : { ...identity, network })),
    deniedReadRoots: reads,
    allowedReadRoots: allowedReads,
    mechanismPath: support.mechanismPath,
    mechanismId: support.mechanismId,
    network,
  };
}

const TOOL_TREE_BIN_DIRS = new Set(["bin", "shims", "sbin"]);
const TOOL_TREE_MAX_DEPTH = 5;
const TOOL_TREE_MAX_DIRS = 4000;

interface CommandIsolationPolicy {
  overlay?: ToolOverlay;
  profile: string | null;
  mechanismPath: string;
  network: boolean;
  scratchRoots: string[];
  stagedRoots: string[];
  readAllowRoots: string[];
  readDenies: string[];
  environment: Record<string, string> & { readonly PATH: string };
}

interface CommandDirectories {
  root: string;
  staged: string;
  home: string;
  temp: string;
  toolTree: string | null;
  overlay?: ToolOverlay;
  toolBuild: string | null;
  toolBuildWrite: string | null;
}

export function toolTreeSearchDirs(toolTree: string): string[] {
  const found: string[] = [join(toolTree, "bin")].filter(existsSync);
  const queue: { dir: string; depth: number }[] = [{ dir: toolTree, depth: 0 }];
  for (let visited = 0; visited < TOOL_TREE_MAX_DIRS && visited < queue.length; visited += 1) {
    const next = queue[visited];
    if (next === undefined) break;
    const { dir, depth } = next;
    if (TOOL_TREE_BIN_DIRS.has(basename(dir)) && !found.includes(dir)) found.push(dir);
    if (depth >= TOOL_TREE_MAX_DEPTH) continue;
    try {
      const children = readdirSync(dir, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() &&
            entry.name !== "node_modules" &&
            entry.name !== "__pycache__" &&
            !(depth === 0 && entry.name === TOOL_HOST_DIR),
        )
        .map((entry) => join(dir, entry.name));
      for (const child of children.toSorted(compareCodeUnits)) queue.push({ dir: child, depth: depth + 1 });
    } catch {
      // Skip unreadable directories.
    }
  }
  return found;
}

export function toolTreeEnv(toolTree: string | null, source?: string): string | undefined {
  if (toolTree === null) return undefined;
  const envFile = join(toolTree, TOOL_TREE_ENV);
  return source !== undefined || lstatSync(envFile, { throwIfNoEntry: false })?.isFile() === true
    ? envFile
    : undefined;
}

export function toolchainSearchDirs(toolTree: string | null, toolBuild: string | null = null): string[] {
  const own = toolTree === null ? [] : toolTreeSearchDirs(toolTree);
  const built = toolBuild === null ? [] : toolTreeSearchDirs(toolBuild);
  return [...new Set([...own, ...built])];
}

function commandSearchPath(toolTree: string | null, toolBuild: string | null, source?: string): string {
  const own =
    source === undefined || toolTree === null
      ? toolchainSearchDirs(toolTree, toolBuild)
      : [
          join(toolTree, "bin"),
          ...toolTreeSearchDirs(source).map((path) => join(toolTree, relative(source, path))),
          ...toolchainSearchDirs(null, toolBuild),
        ];
  return [...new Set([...own, dirname(realpathSync.native(capturedExecPath)), ...toolchainPathDirs()])].join(
    ":",
  );
}

export const toolCliDir = (staged: string): string => join(staged, "tool-cli");

function commandIsolationEnvironment(
  dirs: CommandDirectories,
): Record<string, string> & { readonly PATH: string } {
  const cli = toolCliDir(dirs.staged);
  const path = commandSearchPath(dirs.toolTree, dirs.toolBuild, dirs.overlay?.lower);
  return {
    ...hostToolchainEnv(),
    PATH: existsSync(cli) ? `${cli}:${path}` : path,
    HOME: dirs.home,
    TMPDIR: dirs.temp,
    TEMP: dirs.temp,
    TMP: dirs.temp,
    MPLCONFIGDIR: join(dirs.temp, "mpl"),
    XDG_CACHE_HOME: join(dirs.home, ".cache"),
    XDG_CONFIG_HOME: join(dirs.home, ".config"),
    XDG_DATA_HOME: join(dirs.home, ".local", "share"),
    PYTHONPYCACHEPREFIX: join(dirs.temp, "pycache"),
    GIT_CEILING_DIRECTORIES: canonicalRoots([
      dirs.root,
      ...(dirs.toolBuildWrite === null ? [] : [dirname(dirs.toolBuildWrite)]),
    ]).join(":"),
    LANG: "en_US.UTF-8",
    MPLBACKEND: "Agg",
    PIP_BREAK_SYSTEM_PACKAGES: "1",
    UV_VENV_RELOCATABLE: "1",
    OMP_NUM_THREADS: "1",
    OPENBLAS_NUM_THREADS: "1",
    MKL_NUM_THREADS: "1",
    VECLIB_MAXIMUM_THREADS: "1",
    NUMEXPR_NUM_THREADS: "1",
    BLIS_NUM_THREADS: "1",
    RAYON_NUM_THREADS: "1",
    ANA_SOLVE_CPUS: String(Math.max(1, Math.floor(availableParallelism() / 4))),
    ...keyIfNotNull("ANA_TOOLCHAIN", dirs.toolTree),
    ...keyIfNotNull("ANA_TOOLCHAIN_BUILD", dirs.toolBuildWrite ?? dirs.toolBuild),
    ...keyIfDefined("ANA_HARNESS_DOCS", dirs.toolTree === null ? undefined : join(dirs.toolTree, "docs")),
  };
}

function commandReadAllows(
  base: SolveIsolationPolicy,
  readDenies: readonly string[],
  dirs: Pick<CommandDirectories, "root" | "toolTree">,
  extraDenies: readonly string[] = [],
) {
  const coveredDenies = [...readDenies, ...extraDenies];
  const covered = canonicalRoots([
    ...base.allowedReadRoots,
    ...nodeRuntimeReadRoots(),
    ...darwinToolchainInstallRoots(),
  ]).filter((path) => coveredDenies.some((root) => posixContainsPath(path, root)));
  const { toolTree } = dirs;
  const tree = toolTree === null || !existsSync(toolTree) ? null : resolve(toolTree);
  const inRoot = tree !== null && canonicalForms(dirs.root).some((root) => containsPath(tree, root));
  const escapes = inRoot && !containsPath(realpathSync(tree), realpathSync(dirs.root));
  const own = tree === null || escapes || tree === join(dirs.root, TOOL_TREE_DIR) ? [] : canonicalForms(tree);
  const inside = (dir: string) => readDenies.some((root) => dir !== root && posixContainsPath(dir, root));
  const manifests = own.flatMap((path) => ancestorDirectories(path).filter(inside));
  return {
    roots: [...new Set([...covered, ...own])].toSorted(),
    manifests: [...new Set(manifests)].toSorted().map((dir) => join(dir, "package.json")),
  };
}

export function commandIsolationPolicy(
  base: SolveIsolationPolicy,
  dirs: CommandDirectories,
): CommandIsolationPolicy {
  const shared = {
    mechanismPath: base.mechanismPath,
    network: base.network,
    scratchRoots: canonicalRoots([dirs.home, dirs.temp, dirs.toolBuildWrite].filter(isString)),
    stagedRoots: canonicalRoots([dirs.staged, dirs.toolBuild].filter(isString)),
    environment: commandIsolationEnvironment(dirs),
  };
  if (base.mechanismId !== LINUX_BWRAP_ID) {
    if (dirs.toolTree === join(dirs.root, TOOL_TREE_DIR))
      shared.scratchRoots.push(...canonicalForms(dirs.root).map((root) => join(root, TOOL_TREE_DIR)));
    const { profile, readAllows } = darwinCommandProfile(
      base,
      shared.scratchRoots,
      shared.stagedRoots,
      (denied, temporary) => commandReadAllows(base, denied, dirs, temporary),
    );
    return { ...shared, profile, readAllowRoots: readAllows, readDenies: [] };
  }
  const readDenies = [...new Set([...base.deniedReadRoots, tmpdir(), "/tmp", "/var/tmp", "/run"])].toSorted();
  return {
    ...shared,
    profile: null,
    ...keyIfDefined("overlay", dirs.toolTree === null ? undefined : dirs.overlay),
    readAllowRoots: [
      ...new Set([...commandReadAllows(base, readDenies, dirs).roots, ...canonicalRoots([dirs.root])]),
    ].toSorted(),
    readDenies,
  };
}

export const shellQuote = (value: string): string => `'${value.replaceAll("'", String.raw`'\''`)}'`;

export const stageCommandIsolation = (
  policy: CommandIsolationPolicy,
  profileFile: string,
  command: string,
): string =>
  `exec ${isolatedArgv(policy, profileFile, ["/bin/bash", "-c", command]).map(shellQuote).join(" ")}`;

const BWRAP_WRITABLE_TMP = new Set(["/tmp", "/var/tmp"]);

export function isolatedArgv(
  policy: CommandIsolationPolicy,
  profileFile: string,
  argv: readonly string[],
): string[] {
  if (policy.profile === null) {
    const remounts = [
      "/",
      ...policy.readDenies.filter(
        (deny) =>
          !BWRAP_WRITABLE_TMP.has(deny) && !policy.scratchRoots.some((root) => posixContainsPath(root, deny)),
      ),
    ];
    return [policy.mechanismPath, ...bwrapCommandArgs({ ...policy, remounts }), ...argv];
  }
  rmSync(profileFile, { force: true });
  writeFileSync(profileFile, `${policy.profile}\n`, { mode: 0o400 });
  return [policy.mechanismPath, "-f", profileFile, ...argv];
}
