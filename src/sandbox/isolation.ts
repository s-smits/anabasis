import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../meta/filesystem.ts";
import { availableParallelism, tmpdir } from "../meta/os.ts";
import { containsPath } from "../meta/path-containment.ts";
import { basename, dirname, join, relative, resolve } from "../meta/path.ts";
import { capturedExecPath } from "../meta/process.ts";
import { compareCodeUnits } from "../meta/stable-json.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { TOOL_HOST_DIR, TOOL_TREE_DIR, TOOL_TREE_ENV } from "../meta/bundle-layout.ts";
import { bwrapCommandArgs, LINUX_BWRAP_ID, nodeRuntimeReadRoots, type ToolOverlay } from "./linux-bwrap.ts";
import { covers, moveBlockingRules, sbRule, seatbeltBaseRules } from "./darwin-seatbelt.ts";
import type { SolveIsolationPolicy } from "./base.ts";
import {
  ancestorDirectories,
  canonicalForms,
  canonicalRoots,
  darwinToolchainInstallRoots,
  type EnvValues,
  hostRoots,
  hostToolchainEnv,
  toolchainPathDirs,
  traversalMetadataRules,
  userTempRules,
} from "./policy.ts";

interface CommandIsolationEnvironment extends EnvValues {
  PATH: string;
  HOME: string;
  TMPDIR: string;
  TEMP: string;
  TMP: string;
  MPLCONFIGDIR: string;
  XDG_CACHE_HOME: string;
  XDG_CONFIG_HOME: string;
  XDG_DATA_HOME: string;
  PYTHONPYCACHEPREFIX: string;
  LANG: string;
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
  environment: CommandIsolationEnvironment;
}

interface CommandDirectories {
  root: string;
  staged: string;
  home: string;
  temp: string;
  toolTree?: string | null;
  overlay?: ToolOverlay;
  toolBuild?: string | null;
  toolBuildWrite?: string | null;
}

export function toolTreeSearchDirs(toolTree: string): string[] {
  if (!existsSync(toolTree)) return [];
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

function commandSearchPath(
  toolTree: string | null,
  toolBuild: string | null = null,
  source?: string,
  executable: string = capturedExecPath,
  fallback: readonly string[] = toolchainPathDirs(),
): string {
  const own =
    source === undefined || toolTree === null
      ? toolchainSearchDirs(toolTree, toolBuild)
      : [
          join(toolTree, "bin"),
          ...toolTreeSearchDirs(source).map((path) => join(toolTree, relative(source, path))),
          ...toolchainSearchDirs(null, toolBuild),
        ];
  return [...new Set([...own, dirname(realpathSync.native(executable)), ...fallback])].join(":");
}

export const toolCliDir = (staged: string): string => join(staged, "tool-cli");

function commandIsolationEnvironment(dirs: CommandDirectories): CommandIsolationEnvironment {
  const buildDir = dirs.toolBuildWrite ?? dirs.toolBuild ?? undefined;
  const cli = toolCliDir(dirs.staged);
  const path = commandSearchPath(dirs.toolTree ?? null, dirs.toolBuild ?? null, dirs.overlay?.lower);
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
    ...keyIfDefined("ANA_TOOLCHAIN", dirs.toolTree ?? undefined),
    ...keyIfDefined("ANA_TOOLCHAIN_BUILD", buildDir),
    ...keyIfDefined(
      "ANA_HARNESS_DOCS",
      dirs.toolTree === null || dirs.toolTree === undefined ? undefined : join(dirs.toolTree, "docs"),
    ),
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
  ]).filter((path) => coveredDenies.some((root) => covers(root, path)));
  const toolTree = dirs.toolTree ?? null;
  const tree = toolTree === null || !existsSync(toolTree) ? null : resolve(toolTree);
  const inRoot = tree !== null && canonicalForms(dirs.root).some((root) => containsPath(tree, root));
  const escapes = inRoot && !containsPath(realpathSync(tree), realpathSync(dirs.root));
  const own = tree === null || escapes || tree === join(dirs.root, TOOL_TREE_DIR) ? [] : canonicalForms(tree);
  const inside = (dir: string) => readDenies.some((root) => dir !== root && covers(root, dir));
  const manifests = own.flatMap((path) => ancestorDirectories(path).filter(inside));
  return {
    roots: [...new Set([...covered, ...own])].toSorted(),
    manifests: [...new Set(manifests)].toSorted().map((dir) => join(dir, "package.json")),
  };
}

function darwinCommandProfile(
  base: SolveIsolationPolicy,
  scratchRoots: string[],
  stagedRoots: string[],
  dirs: Pick<CommandDirectories, "root" | "toolTree">,
) {
  const closed = hostRoots();
  const userTemp = userTempRules();
  const sharedTmp = userTemp.shared;
  const readDenies = [...new Set([...base.deniedReadRoots, ...closed])].toSorted();
  const { roots: readAllows, manifests } = commandReadAllows(base, readDenies, dirs, sharedTmp);
  const profile = [
    ...seatbeltBaseRules(base),
    '(deny process-exec* (literal "/bin/launchctl"))',
    "(allow file-read*)",
    ...(base.network
      ? [
          "(allow network*)",
          '(deny network-outbound (remote unix-socket (path-regex #"^/")))',
          '(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
        ]
      : []),
    ...scratchRoots.flatMap((root) => [
      `(allow network-bind (local unix-socket (subpath ${capturedJsonStringify(root)})))`,
      `(allow network-outbound (remote unix-socket (subpath ${capturedJsonStringify(root)})))`,
    ]),
    ...sbRule("deny file-read* file-read-metadata file-write*", "subpath", sharedTmp),
    ...userTemp.rules,
    `(allow file-read* file-read-metadata file-write* (require-all (regex #"^/private/tmp/diff[.]${"[A-Za-z0-9]".repeat(8)}$") (vnode-type REGULAR-FILE)))`,
    ...sbRule("allow file-read-metadata", "literal", ["/tmp", "/private/tmp"]),
    ...sbRule("deny file-read*", "subpath", readDenies),
    ...traversalMetadataRules(readAllows),
    ...sbRule("allow file-read* file-read-metadata", "subpath", readAllows),
    ...sbRule("allow file-read* file-read-metadata", "literal", manifests),
    ...sbRule("deny file-read* file-read-metadata file-write*", "subpath", closed),
    ...moveBlockingRules(base.deniedReadRoots),
    ...sbRule("allow file-read* file-read-metadata", "subpath", [...scratchRoots, ...stagedRoots]),
    ...sbRule("allow file-write* file-write-create file-write-unlink", "subpath", scratchRoots),
    ...sbRule("deny file-write*", "subpath", stagedRoots),
    ...traversalMetadataRules([...scratchRoots, ...stagedRoots]),
    ...sbRule("allow file-write*", "literal", [
      "/dev/stdout",
      "/dev/stderr",
      "/dev/null",
      "/dev/tty",
      "/dev/dtracehelper",
      "/dev/autofs_nowait",
    ]),
    String.raw`(allow file-write* (regex #"^/dev/fd/[0-9]+$"))`,
    "",
  ].join("\n");
  return { profile, readAllows };
}

export function commandIsolationPolicy(
  base: SolveIsolationPolicy,
  dirs: CommandDirectories,
): CommandIsolationPolicy {
  const writeRoots =
    dirs.toolBuildWrite === undefined || dirs.toolBuildWrite === null
      ? [dirs.home, dirs.temp]
      : [dirs.home, dirs.temp, dirs.toolBuildWrite];
  const roStaged =
    dirs.toolBuild === undefined || dirs.toolBuild === null || dirs.toolBuild === dirs.toolBuildWrite
      ? [dirs.staged]
      : [dirs.staged, dirs.toolBuild];
  const shared = {
    mechanismPath: base.mechanismPath,
    network: base.network,
    scratchRoots: canonicalRoots(writeRoots),
    stagedRoots: canonicalRoots(roStaged),
    environment: commandIsolationEnvironment(dirs),
  };
  if (base.mechanismId !== LINUX_BWRAP_ID) {
    if (dirs.toolTree === join(dirs.root, TOOL_TREE_DIR))
      shared.scratchRoots.push(...canonicalForms(dirs.root).map((root) => join(root, TOOL_TREE_DIR)));
    const { profile, readAllows } = darwinCommandProfile(base, shared.scratchRoots, shared.stagedRoots, dirs);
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

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", String.raw`'\''`)}'`;
}

export function stageCommandIsolation(
  policy: CommandIsolationPolicy,
  profileFile: string,
  command: string,
): string {
  return `exec ${isolatedArgv(policy, profileFile, ["/bin/bash", "-c", command]).map(shellQuote).join(" ")}`;
}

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
        (deny) => !BWRAP_WRITABLE_TMP.has(deny) && !policy.scratchRoots.some((root) => covers(deny, root)),
      ),
    ];
    return [policy.mechanismPath, ...bwrapCommandArgs({ ...policy, remounts }), ...argv];
  }
  rmSync(profileFile, { force: true });
  writeFileSync(profileFile, `${policy.profile}\n`, { mode: 0o400 });
  return [policy.mechanismPath, "-f", profileFile, ...argv];
}
