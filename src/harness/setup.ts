import { TOOL_TREE_SETUP } from "../meta/bundle-layout.ts";
import { statEntries } from "../meta/digest.ts";
import {
  containsPath,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  withAsyncFileLock,
  writeFileSync,
} from "../meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify, parseJsonAs } from "../meta/json-runtime.ts";
import { asRecord, isNumber, isString } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { homedir } from "../meta/os.ts";
import { errorMessage, runtimeProcess } from "../meta/process.ts";
import { join, resolve } from "../meta/path.ts";
import { hashJsonValue } from "../meta/stable-json.ts";
import { decodeOutput, runSync } from "../meta/subprocess.ts";
import { hasText } from "../meta/text.ts";
import { shellQuote } from "../sandbox/isolation.ts";
import {
  darwinToolchainInstallRoots,
  hostScratch,
  pinnedPythonDir,
  type SolveDirs,
} from "../sandbox/policy.ts";
import { hostFolder, releaseRoot } from "../sandbox/sandbox-root.ts";
import { runSandboxed, sandboxBase } from "../tools/command.ts";
import { keptEntriesContent, sourceTreeContent } from "./programs.ts";
import { setupFileFault, setupSourceBinaries } from "./place.ts";

const SETUP_CACHE_VERSION = 1;
const READY_FILE = ".ana-setup.json";
const GEN_DIR_RE = /^b-[0-9a-f]{12}$/u;
const DEFAULT_SETUP_TIMEOUT = 180;
const OUTPUT_TAIL_BYTES = 16_384;

let cachedPythonVersion: string | undefined;

interface ToolchainBuild {
  readonly buildDir: string | null;
  readonly outputDigest: string | null;
  readonly cached: boolean;
  readonly durationMs: number;
}

interface MaterializeOptions {
  readonly repoRoot: string;
  readonly otherTrees?: readonly string[] | undefined;
  readonly packRoots?: readonly string[] | undefined;
  readonly readAllowRoots?: readonly string[] | undefined;
  readonly network?: boolean | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly cacheRoot?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

interface ReadyMarker {
  readonly version: number;
  readonly key: string;
  readonly dir: string;
  readonly treeDigest: string;
  readonly outputDigest: string;
  readonly platform: string;
  readonly arch: string;
  readonly python: string;
  readonly durationMs: number;
  readonly createdAt: string;
}

export function toolTreeSetup(toolTree: string | null): string | null {
  if (toolTree === null) return null;
  const candidate = join(toolTree, TOOL_TREE_SETUP);
  const stat = lstatSync(candidate, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o111) === 0) {
    return null;
  }
  return candidate;
}

export function setupFault(toolTree: string): string | null {
  const fileFault = setupFileFault(toolTree);
  if (fileFault !== null) return fileFault;
  if (toolTreeSetup(toolTree) === null) return null;
  const binaries = setupSourceBinaries(toolTree);
  if (binaries.length === 0) return null;
  const shown = binaries
    .slice(0, 5)
    .map(({ path, why }) => `${path} (${why})`)
    .join(", ");
  return `commits compiled binaries alongside ${TOOL_TREE_SETUP} (${shown}): keep .toolchain/ portable source and build into $ANA_TOOLCHAIN_BUILD`;
}

function toolchainBuildCacheRoot(): string {
  const envRoot = Bun.env.ANA_TOOLCHAIN_CACHE?.trim();
  return hasText(envRoot) ? resolve(envRoot) : join(homedir(), ".cache", "anabasis", "toolchain");
}

function detectedPythonVersion(): string {
  if (cachedPythonVersion !== undefined) return cachedPythonVersion;
  const pinned = join(pinnedPythonDir(homedir()), "python3");
  const candidates = existsSync(pinned) ? [pinned, "python3"] : ["python3"];
  for (const exe of candidates) {
    const ran = runSync([exe, "--version"], { timeout: 5000 });
    if (ran.exitCode === 0) {
      const text = decodeOutput(ran.stdout).trim() || decodeOutput(ran.stderr).trim();
      if (text !== "") {
        cachedPythonVersion = text;
        return text;
      }
    }
  }
  cachedPythonVersion = "none";
  return cachedPythonVersion;
}

function toolchainCacheKey(toolTree: string): {
  readonly key: string;
  readonly treeDigest: string;
  readonly python: string;
} {
  const treeDigest = hashJsonValue(sourceTreeContent(realpathSync(toolTree)));
  const python = detectedPythonVersion();
  const key = hashJsonValue({
    setupVersion: SETUP_CACHE_VERSION,
    platform: runtimeProcess.platform,
    arch: runtimeProcess.arch,
    python,
    treeDigest,
  }).slice(0, 32);
  return { key, treeDigest, python };
}

export function solverToolsIdentity(
  harnessDigest: string,
  build: Pick<ToolchainBuild, "outputDigest">,
): string {
  return build.outputDigest === null
    ? harnessDigest
    : `${harnessDigest}+build:${build.outputDigest.slice(0, 16)}`;
}

function forbiddenSetupRoots(
  options: Pick<MaterializeOptions, "repoRoot" | "otherTrees" | "packRoots">,
  realTree: string,
  scratchRoot?: string,
): string[] {
  return [
    ...(existsSync(options.repoRoot) ? [realpathSync(options.repoRoot)] : []),
    ...(scratchRoot !== undefined && existsSync(scratchRoot) ? [realpathSync(scratchRoot)] : []),
    realTree,
    ...(options.otherTrees ?? []).filter(existsSync).map((p) => realpathSync(p)),
    ...(options.packRoots ?? []).filter(existsSync).map((p) => realpathSync(p)),
  ];
}

const isPlainEntry = (path: string, kind: "dir" | "file"): boolean => {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return (
    stat !== undefined && !stat.isSymbolicLink() && (kind === "dir" ? stat.isDirectory() : stat.isFile())
  );
};

const READY_STRING_FIELDS = ["outputDigest", "platform", "arch", "python", "createdAt"] as const;

function readReadyMarker(
  cacheDir: string,
  key: string,
  treeDigest: string,
  forbidden: readonly string[],
): { readonly marker: ReadyMarker; readonly buildDir: string } | null {
  const readyFile = join(cacheDir, READY_FILE);
  if (!isPlainEntry(cacheDir, "dir") || !isPlainEntry(readyFile, "file")) return null;
  try {
    const parsed = asRecord(capturedJsonParse(readFileSync(readyFile, "utf8")));
    if (
      parsed === null ||
      parsed.version !== SETUP_CACHE_VERSION ||
      parsed.key !== key ||
      parsed.treeDigest !== treeDigest ||
      !isString(parsed.dir) ||
      !GEN_DIR_RE.test(parsed.dir) ||
      !isNumber(parsed.durationMs) ||
      !READY_STRING_FIELDS.every((field) => isString(parsed[field])) ||
      parsed.outputDigest === ""
    ) {
      return null;
    }
    const buildDir = join(cacheDir, parsed.dir);
    if (!isPlainEntry(buildDir, "dir") || verifyBuildTree(buildDir, forbidden) !== parsed.outputDigest) {
      return null;
    }
    return { buildDir, marker: parseJsonAs<ReadyMarker>(parsed) };
  } catch {
    return null;
  }
}

const RUNTIME_SYMLINK_ROOTS = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/opt/homebrew",
  "/opt/zerobrew",
  "/Library/Frameworks",
  "/System/Library/Frameworks",
] as const;

const externalSymlinkRoots = (): string[] =>
  [...RUNTIME_SYMLINK_ROOTS, ...darwinToolchainInstallRoots()]
    .filter(existsSync)
    .map((root) => realpathSync(root));

export function allowedExternalSymlinkTarget(
  target: string,
  forbidden: readonly string[],
  allowed: readonly string[] = externalSymlinkRoots(),
): boolean {
  if (forbidden.some((root) => containsPath(target, root))) return false;
  return allowed.some((root) => containsPath(target, root));
}

function verifyBuildTree(buildDir: string, forbidden: readonly string[]): string {
  const realRoot = realpathSync(buildDir);
  const entries = statEntries(realRoot);
  let allowed: readonly string[] | undefined;
  for (const { path: rel, full, stat } of entries) {
    if (!stat.isSymbolicLink()) continue;
    let target: string;
    try {
      target = realpathSync(full);
    } catch {
      throw new Error(`toolchain setup created dangling symlink ${rel}`);
    }
    if (!containsPath(target, realRoot)) {
      allowed ??= externalSymlinkRoots();
      if (!allowedExternalSymlinkTarget(target, forbidden, allowed)) {
        throw new Error(`toolchain setup created symlink ${rel} escaping build cache`);
      }
    }
  }
  return hashJsonValue(keptEntriesContent(realRoot, entries));
}

function scratchSetupDirs(): SolveDirs {
  const root = hostScratch("ana-setup-");
  return {
    root,
    home: join(root, "home"),
    temp: join(root, "tmp"),
    staged: join(root, "staged"),
    host: hostFolder(root),
  };
}

async function runSetupBuild(
  realTree: string,
  cacheDir: string,
  meta: ReturnType<typeof toolchainCacheKey>,
  options: MaterializeOptions,
): Promise<ToolchainBuild> {
  const { key, treeDigest, python } = meta;
  const started = performance.now();
  const dirs = scratchSetupDirs();
  const timeout = options.timeoutSeconds ?? DEFAULT_SETUP_TIMEOUT;
  const genName = `b-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const genDir = join(cacheDir, genName);
  let captured = "";
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    mkdirSync(genDir, { recursive: true, mode: 0o700 });
    const base = await sandboxBase(
      dirs,
      {
        repoRoot: options.repoRoot,
        otherTrees: options.otherTrees,
        packRoots: options.packRoots,
        network: options.network ?? true,
        readAllowRoots: [realTree, ...(options.readAllowRoots ?? [])],
      },
      "toolchain setup",
    );
    const { exitCode } = await runSandboxed(
      { base, dirs, toolTree: realTree, limits: { shellDefaultSeconds: timeout, shellMaxSeconds: timeout } },
      shellQuote(join(realTree, TOOL_TREE_SETUP)),
      {
        cwd: genDir,
        toolBuildWrite: genDir,
        envScript: false,
        timeout,
        ...keyIfDefined("signal", options.signal),
        onData: (chunk) => {
          captured = `${captured}${chunk.toString("utf8")}`.slice(-OUTPUT_TAIL_BYTES);
        },
      },
    );
    if (exitCode !== 0) {
      const tail = captured.trim().split("\n").slice(-8).join("\n");
      throw new Error(`toolchain setup exited ${String(exitCode)}${tail === "" ? "" : `:\n${tail}`}`);
    }
    if (hashJsonValue(sourceTreeContent(realTree)) !== treeDigest) {
      throw new Error("toolchain setup mutated the source .toolchain directory");
    }
    const forbidden = forbiddenSetupRoots(options, realTree, dirs.root);
    const outputDigest = verifyBuildTree(genDir, forbidden);
    const durationMs = Math.round(performance.now() - started);
    const marker: ReadyMarker = {
      version: SETUP_CACHE_VERSION,
      key,
      dir: genName,
      treeDigest,
      outputDigest,
      platform: runtimeProcess.platform,
      arch: runtimeProcess.arch,
      python,
      durationMs,
      createdAt: new Date().toISOString(),
    };
    const part = join(cacheDir, `${READY_FILE}.part-${String(runtimeProcess.pid)}`);
    writeFileSync(part, `${capturedJsonStringify(marker, null, 2)}\n`);
    renameSync(part, join(cacheDir, READY_FILE));
    return { buildDir: genDir, outputDigest, cached: false, durationMs };
  } catch (error) {
    rmSync(genDir, { recursive: true, force: true });
    throw new Error(`toolchain setup failed: ${errorMessage(error)}`, { cause: error });
  } finally {
    await releaseRoot(dirs.root);
  }
}

export async function materializeToolchain(
  toolTree: string | null,
  options: MaterializeOptions,
): Promise<ToolchainBuild> {
  if (toolTree === null) return { buildDir: null, outputDigest: null, cached: false, durationMs: 0 };
  const fault = setupFault(toolTree);
  if (fault !== null) throw new Error(fault);
  if (toolTreeSetup(toolTree) === null) {
    return { buildDir: null, outputDigest: null, cached: false, durationMs: 0 };
  }
  const realTree = realpathSync(toolTree);
  const cacheRoot = resolve(options.cacheRoot ?? toolchainBuildCacheRoot());
  mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  const meta = toolchainCacheKey(realTree);
  const { key, treeDigest } = meta;
  const cacheDir = join(cacheRoot, key);
  const forbidden = forbiddenSetupRoots(options, realTree);
  const warm = readReadyMarker(cacheDir, key, treeDigest, forbidden);
  if (warm !== null) {
    return { buildDir: warm.buildDir, outputDigest: warm.marker.outputDigest, cached: true, durationMs: 0 };
  }
  const timeout = options.timeoutSeconds ?? DEFAULT_SETUP_TIMEOUT;
  return await withAsyncFileLock(
    join(cacheRoot, `.lock-${key}`),
    async () => {
      const rechecked = readReadyMarker(cacheDir, key, treeDigest, forbidden);
      if (rechecked !== null) {
        return {
          buildDir: rechecked.buildDir,
          outputDigest: rechecked.marker.outputDigest,
          cached: true,
          durationMs: 0,
        };
      }
      return await runSetupBuild(realTree, cacheDir, meta, options);
    },
    { signal: options.signal, deadlineMs: Date.now() + timeout * 1000 },
  );
}
