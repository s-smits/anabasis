import { compareCodeUnits, sha256OfFile } from "../meta/digest.ts";
import { posixContainsPath, realpathSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { join } from "../meta/path.ts";
import { type SandboxSupport, SCRATCH_ROOTS, surroundingSandbox } from "./policy.ts";
import { ancestorDirectories, canonicalForms, userTempRules } from "./toolchain.ts";

export const DARWIN_SEATBELT_ID = "darwin-seatbelt/v1" as const;
const DARWIN_SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export interface DarwinSeatbeltRuntime {
  outerSandboxed?: boolean;
  sandboxExecPath?: string;
}

export function darwinSeatbeltSupport(runtime: DarwinSeatbeltRuntime): SandboxSupport {
  if (runtime.outerSandboxed ?? surroundingSandbox(Bun.env)) {
    return { unsupported: "a surrounding sandbox is not this wall and nested Seatbelt is unsupported" };
  }
  try {
    const mechanismPath = realpathSync.native(runtime.sandboxExecPath ?? DARWIN_SANDBOX_EXEC);
    return { mechanismId: DARWIN_SEATBELT_ID, mechanismPath, mechanismDigest: sha256OfFile(mechanismPath) };
  } catch {
    return { unsupported: "the Darwin Seatbelt executable is unavailable" };
  }
}

const MOVE_OPS = ["file-write-unlink", "file-write-create"] as const;

const sbRule = (verb: string, form: "subpath" | "literal", paths: readonly string[]): string[] =>
  paths.length === 0
    ? []
    : [`(${verb}`, ...paths.map((path) => `  (${form} ${capturedJsonStringify(path)})`), ")"];

const foldersAbove = (paths: readonly string[]): string[] =>
  [...new Set(paths.flatMap(ancestorDirectories))].filter((path) => path !== "/").toSorted(compareCodeUnits);

const traversalMetadataRules = (paths: readonly string[]): string[] =>
  foldersAbove(paths).map(
    (path) => `(allow file-read-metadata file-test-existence (literal ${capturedJsonStringify(path)}))`,
  );

const moveBlockingRules = (roots: readonly string[]): string[] =>
  MOVE_OPS.flatMap((op) => [
    `(deny ${op}`,
    ...roots.map((path) => `  (subpath ${capturedJsonStringify(path)})`),
    ...foldersAbove(roots).map((path) => `  (literal ${capturedJsonStringify(path)})`),
    ")",
  ]);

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

const READ_ALL = "file-read* file-read-metadata file-test-existence";
const READ_META = "file-read-metadata file-test-existence";
const UV_FILE_LOOKUPS = ["pyproject.toml", "uv.toml"];

export function darwinCommandProfile(
  base: { readonly deniedReadRoots: readonly string[]; readonly network: boolean },
  scratchRoots: readonly string[],
  stagedRoots: readonly string[],
  readAllowsOf: (
    denied: readonly string[],
    temporary: readonly string[],
  ) => { readonly roots: string[]; readonly manifests: string[] },
) {
  const closed = SCRATCH_ROOTS.flatMap(canonicalForms).toSorted(compareCodeUnits);
  const userTemp = userTempRules();
  const sharedTmp = userTemp.shared;
  const readDenies = [...new Set([...base.deniedReadRoots, ...closed])].toSorted();
  const { roots: readAllows, manifests } = readAllowsOf(readDenies, sharedTmp);
  const uvDirs = [...new Set(scratchRoots.flatMap(ancestorDirectories))].filter(
    (dir) =>
      [...closed, ...sharedTmp].some((root) => posixContainsPath(dir, root)) &&
      !base.deniedReadRoots.some((root) => posixContainsPath(dir, root)),
  );
  const uvVenvLookups = uvDirs.map((dir) => join(dir, ".venv"));
  const uvFileLookups = uvDirs.flatMap((dir) => UV_FILE_LOOKUPS.map((name) => join(dir, name)));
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
    ...sbRule(`allow ${READ_META}`, "literal", uvVenvLookups),
    ...sbRule(`allow ${READ_ALL}`, "literal", uvFileLookups),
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
