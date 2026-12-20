import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
} from "../meta/filesystem.ts";
import { homedir } from "../meta/os.ts";
import { dirname, isAbsolute, join } from "../meta/path.ts";
import { posixContainsPath } from "../meta/path-containment.ts";
import { asError, type RuntimePlatform } from "../meta/runtime-values.ts";
import { sha256OfFile } from "../meta/digest.ts";
import { capturedExecPath, runtimeProcess } from "../meta/process.ts";
import { boundText } from "../meta/bounded-text.ts";
import {
  BUILT_COMMAND_SCRATCH_ROOT,
  type OptionalEnvValues,
  type SandboxSupport,
  surroundingSandbox,
} from "./policy.ts";
import { chmodDirsSync } from "./sandbox-root.ts";

export const LINUX_BWRAP_ID = "linux-bwrap/v1" as const;

export interface LinuxBwrapRuntime {
  platform?: RuntimePlatform;
  bwrapPath?: string;
  outerSandboxed?: boolean;
}

const UNKNOWN_OPTION = /Unknown option (--[a-z0-9-]+)/u;

const ATTESTED_BWRAP = new Map<string, { metadata: string; mechanismDigest: string }>();

const BWRAP_CANDIDATES = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"] as const;

const TMPFS_BYTES = String(4 * 1024 ** 3);

const LINUX_SYSTEM_READ_ROOTS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt"] as const;

const USER_NAMESPACE_REFUSALS = [
  "loopback: Failed RTM_NEWADDR",
  "loopback: Failed RTM_NEWLINK",
  "setting up uid map: Permission denied",
  "No permissions to create a new namespace",
] as const;

function networkResolverReadPaths(): string[] {
  try {
    const target = realpathSync.native("/etc/resolv.conf");
    return target === "/etc/resolv.conf" || underSystemRoot(target) ? [] : [target];
  } catch {
    return [];
  }
}

function resolveBwrap(runtime: LinuxBwrapRuntime): string | null {
  if (runtime.bwrapPath !== undefined) return existsSync(runtime.bwrapPath) ? runtime.bwrapPath : null;
  const onPath = (Bun.env.PATH ?? "")
    .split(":")
    .filter((dir) => dir !== "" && isAbsolute(dir))
    .map((dir) => join(dir, "bwrap"))
    .find(existsSync);
  return onPath ?? BWRAP_CANDIDATES.find(existsSync) ?? null;
}

function underSystemRoot(path: string): boolean {
  return LINUX_SYSTEM_READ_ROOTS.some((root) => posixContainsPath(path, root));
}

export function nodeRuntimeReadRoots(): string[] {
  const roots = new Set<string>();
  const candidates = [capturedExecPath];
  try {
    candidates.push(realpathSync.native(capturedExecPath));
  } catch {
    // Ignore unresolvable executable paths.
  }
  const home = homedir();
  for (const exe of candidates) {
    const prefix = [dirname(dirname(exe)), dirname(exe), exe].find((dir) => dir !== home) ?? exe;
    if (prefix !== "" && !underSystemRoot(prefix) && existsSync(prefix)) roots.add(prefix);
  }
  return [...roots].toSorted();
}

function runBwrap(
  path: string,
  args: string[],
  env: OptionalEnvValues = Bun.env,
): { ok: true; stdout: string } | { ok: false; error: string } {
  try {
    const probe = Bun.spawnSync({ cmd: [path, ...args], env, timeout: 5000, stdout: "pipe", stderr: "pipe" });
    return probe.success && probe.exitedDueToTimeout !== true
      ? { ok: true, stdout: probe.stdout.toString() }
      : { ok: false, error: probe.stderr.toString() };
  } catch (error) {
    return { ok: false, error: asError(error).message };
  }
}

function classifyBwrapRefusal(stderr: string, bwrapPath?: string): string {
  const unknown = UNKNOWN_OPTION.exec(stderr);
  if (unknown !== null) {
    const probe = bwrapPath === undefined ? null : runBwrap(bwrapPath, ["--version"]);
    const version = probe?.ok === true ? (/bubblewrap\s+(\S+)/u.exec(probe.stdout)?.[1] ?? null) : null;
    const installed = version === null ? "" : ` (installed bubblewrap ${version})`;
    return `this bubblewrap does not support ${unknown[1]}${installed} — run sh tools/runtime/install-bubblewrap.sh for overlay support`;
  }
  if (USER_NAMESPACE_REFUSALS.some((signature) => stderr.includes(signature))) {
    return "bubblewrap could not create an unprivileged user namespace — the kernel may have user namespaces disabled";
  }
  const detail = stderr
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  return detail === undefined
    ? "bubblewrap refused its baseline policy"
    : `bubblewrap refused its baseline policy: ${boundText(detail, 200).shown}`;
}

function attestBwrap(bwrapPath: string): { mechanismDigest: string } | { refused: string } {
  const stat = statSync(bwrapPath);
  const metadata = [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
  const remembered = ATTESTED_BWRAP.get(bwrapPath);
  if (remembered?.metadata === metadata) return { mechanismDigest: remembered.mechanismDigest };
  mkdirSync(BUILT_COMMAND_SCRATCH_ROOT, { recursive: true, mode: 0o700 });
  const probeRoot = mkdtempSync(join(BUILT_COMMAND_SCRATCH_ROOT, "bwrap-attest-"));
  const [lower, upper, work, target] = [
    join(probeRoot, "lower"),
    join(probeRoot, "upper"),
    join(probeRoot, "work"),
    join(probeRoot, "target"),
  ] as const;
  try {
    for (const dir of [lower, upper, work, target]) mkdirSync(dir, { recursive: true });
    const canary = runBwrap(
      bwrapPath,
      [...bwrapOpenReadArgs(false), "--overlay-src", lower, "--overlay", upper, work, target, "/bin/true"],
      {},
    );
    if (!canary.ok) return { refused: classifyBwrapRefusal(canary.error, bwrapPath) };
  } finally {
    try {
      rmSync(probeRoot, { recursive: true, force: true });
    } catch {
      try {
        chmodDirsSync(probeRoot);
        rmSync(probeRoot, { recursive: true, force: true });
      } catch {
        // Ignore cleanup races on the attestation scratch directory.
      }
    }
  }
  const mechanismDigest = sha256OfFile(bwrapPath);
  ATTESTED_BWRAP.set(bwrapPath, { metadata, mechanismDigest });
  return { mechanismDigest };
}

export function linuxBwrapSupport(runtime: LinuxBwrapRuntime = {}): SandboxSupport {
  const unavailable = (reason: string): SandboxSupport => ({
    ok: false,
    reason,
    mechanismPath: runtime.bwrapPath ?? BWRAP_CANDIDATES[0],
    mechanismDigest: null,
  });
  if ((runtime.platform ?? runtimeProcess.platform) !== "linux") {
    return unavailable("Linux bubblewrap is unavailable on this platform");
  }
  if (runtime.outerSandboxed ?? surroundingSandbox(Bun.env)) {
    return unavailable("a surrounding sandbox is not this wall; bubblewrap refuses to nest");
  }
  const bwrapPath = resolveBwrap(runtime);
  if (bwrapPath === null) {
    return unavailable("bubblewrap (bwrap) is not installed — run sh tools/runtime/install-bubblewrap.sh");
  }
  try {
    const attested = attestBwrap(bwrapPath);
    return "refused" in attested
      ? unavailable(attested.refused)
      : { ok: true, reason: null, mechanismPath: bwrapPath, mechanismDigest: attested.mechanismDigest };
  } catch {
    return unavailable("the bubblewrap mechanism could not be attested");
  }
}

function bwrapEnvironmentArgs(environment: OptionalEnvValues): string[] {
  return Object.entries(environment)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .toSorted(([left], [right]) => (left < right ? -1 : 1))
    .flatMap(([name, value]) => {
      if (name === "" || /[=\0]/u.test(name) || value.includes("\0")) {
        throw new Error("the explicit Bubblewrap environment is invalid");
      }
      return ["--setenv", name, value];
    });
}

const bwrapBinds = (flag: "--ro-bind" | "--bind", paths: readonly string[]): string[] =>
  paths.flatMap((path) => [flag, path, path]);

function bwrapOpenReadArgs(network: boolean): string[] {
  return [
    ..."--die-with-parent --new-session --unshare-user --cap-drop ALL --disable-userns --unshare-ipc --unshare-uts --unshare-cgroup --unshare-pid".split(
      " ",
    ),
    ...(network ? [] : ["--unshare-net"]),
    ..."--clearenv --ro-bind / / --proc /proc --dev /dev".split(" "),
  ];
}

export interface ToolOverlay {
  readonly lower: string;
  readonly upper: string;
  readonly work: string;
  readonly target: string;
}

export function bwrapCommandArgs(options: {
  readonly network: boolean;
  readonly readDenies: readonly string[];
  readonly readAllowRoots: readonly string[];
  readonly scratchRoots: readonly string[];
  readonly stagedRoots: readonly string[];
  readonly remounts: readonly string[];
  readonly overlay?: ToolOverlay;
  readonly environment: OptionalEnvValues;
}): string[] {
  const { overlay } = options;
  return [
    ...bwrapOpenReadArgs(options.network),
    ...bwrapTmpfsDenies(options.readDenies),
    ...(options.network ? bwrapBinds("--ro-bind", networkResolverReadPaths()) : []),
    ...bwrapBinds("--ro-bind", options.readAllowRoots),
    ...bwrapBinds("--bind", options.scratchRoots),
    ...bwrapBinds("--ro-bind", options.stagedRoots),
    ...options.remounts.flatMap((path) => (existsSync(path) ? ["--remount-ro", path] : [])),
    ...(overlay === undefined
      ? []
      : ["--overlay-src", overlay.lower, "--overlay", overlay.upper, overlay.work, overlay.target]),
    ...bwrapEnvironmentArgs(options.environment),
  ];
}

export function bwrapTmpfsDenies(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const path of paths) {
    seen.add(path);
    try {
      if (lstatSync(path).isSymbolicLink()) {
        const real = realpathSync.native(path);
        if (!paths.some((other) => posixContainsPath(real, other))) seen.add(real);
      }
    } catch {
      // Missing path or dangling symlink; skipped below.
    }
  }
  return [...seen].flatMap((path) => {
    try {
      return statSync(path).isFile()
        ? ["--ro-bind", "/dev/null", path]
        : ["--size", TMPFS_BYTES, "--tmpfs", path];
    } catch {
      return [];
    }
  });
}
