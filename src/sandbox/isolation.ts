import { TOOL_HOST_DIR, TOOL_TREE_DIR, TOOL_TREE_ENV } from "../meta/bundle-layout.ts";
import { compareCodeUnits, sha256, sha256OfFile } from "../meta/digest.ts";
import {
  containsPath,
  existsSync,
  lstatSync,
  posixContainsPath,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { keyIfDefined, keyIfNotNull } from "../meta/json-shape.ts";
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
  ancestorDirectories,
  canonicalForms,
  canonicalRoots,
  closedHome,
  darwinToolchainInstallRoots,
  hostToolchainEnv,
  type SandboxSupport,
  SCRATCH_ROOTS,
  surroundingSandbox,
  toolchainPathDirs,
  userTempRules,
} from "./policy.ts";

const DARWIN_SEATBELT_ID = "darwin-seatbelt/v1" as const;
const DARWIN_SANDBOX_EXEC = "/usr/bin/sandbox-exec";

interface DarwinSeatbeltRuntime {
  platform?: RuntimePlatform;
  sandboxExecPath?: string;
  outerSandboxed?: boolean;
}

const SEATBELT_DIGESTS = new Map<string, string>();

function darwinSeatbeltSupport(runtime: DarwinSeatbeltRuntime = {}): SandboxSupport {
  const sandboxExecPath = runtime.sandboxExecPath ?? DARWIN_SANDBOX_EXEC;
  const unavailable = (reason: string): SandboxSupport => ({
    ok: false,
    reason,
    mechanismPath: sandboxExecPath,
    mechanismDigest: null,
  });
  if ((runtime.platform ?? runtimeProcess.platform) !== "darwin") {
    return unavailable("Darwin Seatbelt is unavailable on this platform");
  }
  if (runtime.outerSandboxed ?? surroundingSandbox(Bun.env)) {
    return unavailable("a surrounding sandbox is not this wall and nested Seatbelt is unsupported");
  }
  try {
    const mechanismPath = realpathSync.native(sandboxExecPath);
    if (!statSync(mechanismPath).isFile()) throw new Error("not a file");
    const mechanismDigest = SEATBELT_DIGESTS.get(mechanismPath) ?? sha256OfFile(mechanismPath);
    SEATBELT_DIGESTS.set(mechanismPath, mechanismDigest);
    return { ok: true, reason: null, mechanismPath, mechanismDigest };
  } catch {
    return unavailable("the Darwin Seatbelt executable is unavailable");
  }
}

type OsIsolationRuntime = DarwinSeatbeltRuntime & LinuxBwrapRuntime;

function osIsolationSupport(runtime: OsIsolationRuntime = {}) {
  const platform = runtime.platform ?? runtimeProcess.platform;
  if (platform === "darwin") return { mechanismId: DARWIN_SEATBELT_ID, ...darwinSeatbeltSupport(runtime) };
  if (platform === "linux") return { mechanismId: LINUX_BWRAP_ID, ...linuxBwrapSupport(runtime) };
  return {
    ok: false,
    reason: "no OS isolation mechanism is available on this platform",
    mechanismId: "none",
    mechanismPath: "",
    mechanismDigest: null,
  };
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
  if (!support.ok || support.mechanismDigest === null) {
    return { unsupported: support.reason ?? "the OS isolation mechanism is unavailable" };
  }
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

const MOVE_OPS = ["file-write-unlink", "file-write-create"] as const;

const sbRule = (verb: string, form: "subpath" | "literal", paths: readonly string[]): string[] =>
  paths.length === 0
    ? []
    : [`(${verb}`, ...paths.map((path) => `  (${form} ${capturedJsonStringify(path)})`), ")"];

const traversalMetadataRules = (paths: readonly string[]): string[] =>
  [...new Set(paths.flatMap(ancestorDirectories))]
    .filter((path) => path !== "/")
    .toSorted(compareCodeUnits)
    .map((path) => `(allow file-read-metadata file-test-existence (literal ${capturedJsonStringify(path)}))`);

function moveBlockingRules(protectedRoots: readonly string[]): string[] {
  const roots = [...new Set(protectedRoots)].toSorted();
  if (roots.length === 0) return [];
  const ancestors = [...new Set(roots.flatMap(ancestorDirectories))]
    .filter((path) => path !== "/")
    .toSorted();
  return MOVE_OPS.flatMap((op) => [
    `(deny ${op}`,
    ...roots.map((path) => `  (subpath ${capturedJsonStringify(path)})`),
    ...ancestors.map((path) => `  (literal ${capturedJsonStringify(path)})`),
    ")",
  ]);
}

const SEATBELT_MACH_SERVICES = [
  "com.apple.audio.systemsoundserver",
  "com.apple.distributed_notifications@Uv3",
  "com.apple.FontObjectsServer",
  "com.apple.fonts",
  "com.apple.logd",
  "com.apple.lsd.mapdb",
  "com.apple.PowerManagement.control",
  "com.apple.system.logger",
  "com.apple.system.notification_center",
  "com.apple.system.opendirectoryd.libinfo",
  "com.apple.system.opendirectoryd.membership",
  "com.apple.bsd.dirhelper",
  "com.apple.securityd.xpc",
  "com.apple.coreservices.launchservicesd",
];
const SEATBELT_IOCTL_DEVS = [
  "/dev/null",
  "/dev/zero",
  "/dev/random",
  "/dev/urandom",
  "/dev/dtracehelper",
  "/dev/tty",
];
const SEATBELT_WRITE_DEVS = [
  "/dev/stdout",
  "/dev/stderr",
  "/dev/null",
  "/dev/tty",
  "/dev/dtracehelper",
  "/dev/autofs_nowait",
];

const SEATBELT_HEAD = `(version 1)
(deny default)
(allow process-exec)
(allow process-fork)
(allow process-info* (target same-sandbox))
(allow signal (target same-sandbox))
(allow mach-priv-task-port (target same-sandbox))
(allow user-preference-read)
(allow mach-lookup
${SEATBELT_MACH_SERVICES.map((name) => `  (global-name "${name}")`).join("\n")}`;
const SEATBELT_TAIL = `  (global-name "com.apple.SecurityServer")
)
(allow ipc-posix-shm)
(allow ipc-posix-sem)
(allow iokit-open
  (iokit-registry-entry-class "IOSurfaceRootUserClient")
  (iokit-registry-entry-class "RootDomainUserClient")
  (iokit-user-client-class "IOSurfaceSendRight")
)
(allow iokit-get-properties)
(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))
(allow sysctl*)
(allow distributed-notification-post)
${SEATBELT_IOCTL_DEVS.map((dev) => `(allow file-ioctl (literal "${dev}"))`).join("\n")}
(allow file-ioctl file-read-data file-write-data (require-all (literal "/dev/null") (vnode-type CHARACTER-DEVICE)))`;

const seatbeltBaseRules = ({ network }: { network: boolean }): string[] => [
  SEATBELT_HEAD,
  ...(network
    ? ['  (global-name "com.apple.trustd.agent")', '  (global-name "com.apple.TrustEvaluationAgent")']
    : []),
  SEATBELT_TAIL,
];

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
      ...(dirs.toolBuildWrite == null ? [] : [dirname(dirs.toolBuildWrite)]),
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

const READ_ALL = "file-read* file-read-metadata file-test-existence";
const UV_PARENT_LOOKUPS = [".venv", "pyproject.toml", "uv.toml"];

function darwinCommandProfile(
  base: SolveIsolationPolicy,
  scratchRoots: string[],
  stagedRoots: string[],
  dirs: Pick<CommandDirectories, "root" | "toolTree">,
) {
  const closed = SCRATCH_ROOTS.flatMap(canonicalForms).toSorted(compareCodeUnits);
  const userTemp = userTempRules();
  const sharedTmp = userTemp.shared;
  const readDenies = [...new Set([...base.deniedReadRoots, ...closed])].toSorted();
  const { roots: readAllows, manifests } = commandReadAllows(base, readDenies, dirs, sharedTmp);
  const uvLookups = [...new Set(scratchRoots.flatMap(ancestorDirectories))]
    .filter((dir) => closed.some((root) => posixContainsPath(dir, root)))
    .flatMap((dir) => UV_PARENT_LOOKUPS.map((name) => join(dir, name)));
  const profile = [
    ...seatbeltBaseRules(base),
    '(deny process-exec* (literal "/bin/launchctl"))',
    "(allow file-read* file-test-existence)",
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
    ...sbRule(`deny ${READ_ALL} file-write*`, "subpath", sharedTmp),
    ...userTemp.rules,
    `(allow file-read* file-read-metadata file-write* (require-all (regex #"^/private/tmp/diff[.]${"[A-Za-z0-9]".repeat(8)}$") (vnode-type REGULAR-FILE)))`,
    `(allow file-test-existence (regex #"^(/private)?/tmp/diff[.]${"[A-Za-z0-9]".repeat(8)}$"))`,
    ...sbRule("allow file-read-metadata file-test-existence", "literal", ["/tmp", "/private/tmp"]),
    ...sbRule("deny file-read* file-test-existence", "subpath", readDenies),
    ...traversalMetadataRules(readAllows),
    ...sbRule(`allow ${READ_ALL}`, "subpath", readAllows),
    ...sbRule(`allow ${READ_ALL}`, "literal", manifests),
    ...sbRule(`deny ${READ_ALL} file-write*`, "subpath", closed),
    ...sbRule(`allow ${READ_ALL}`, "literal", uvLookups),
    ...moveBlockingRules(base.deniedReadRoots),
    ...sbRule(`allow ${READ_ALL}`, "subpath", [...scratchRoots, ...stagedRoots]),
    ...sbRule("allow file-write* file-write-create file-write-unlink", "subpath", scratchRoots),
    ...sbRule("deny file-write*", "subpath", stagedRoots),
    ...traversalMetadataRules([...scratchRoots, ...stagedRoots]),
    ...sbRule("allow file-write*", "literal", SEATBELT_WRITE_DEVS),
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
    dirs.toolBuildWrite == null ? [dirs.home, dirs.temp] : [dirs.home, dirs.temp, dirs.toolBuildWrite];
  const roStaged =
    dirs.toolBuild == null || dirs.toolBuild === dirs.toolBuildWrite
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
