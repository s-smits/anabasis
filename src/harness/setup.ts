import { TOOL_TREE_SETUP } from "../meta/bundle-layout.ts";
import { pathsUnder } from "../meta/digest.ts";
import {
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
import { capturedJsonParse, capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, isNumber, isString } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { homedir } from "../meta/os.ts";
import { join, resolve } from "../meta/path.ts";
import { containsPath } from "../meta/path-containment.ts";
import { runtimeProcess } from "../meta/process.ts";
import { errorMessage } from "../meta/runtime-values.ts";
import { hashJsonValue } from "../meta/stable-json.ts";
import { decodeOutput, runSync } from "../meta/subprocess.ts";
import { shellQuote } from "../sandbox/isolation.ts";
import { darwinToolchainInstallRoots, hostScratch, pinnedPythonDir } from "../sandbox/policy.ts";
import { hostFolder, releaseRoot } from "../sandbox/sandbox-root.ts";
import { runSandboxed, sandboxBase, type SolveDirs } from "../tools/command.ts";
import { sourceTreeContent } from "./open.ts";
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
  return envRoot !== undefined && envRoot !== ""
    ? resolve(envRoot)
    : join(homedir(), ".cache", "anabasis", "toolchain");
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

function buildOutputDigest(buildDir: string): string {
  return hashJsonValue(sourceTreeContent(buildDir));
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

function readReadyMarker(
  cacheDir: string,
  key: string,
  treeDigest: string,
  forbidden: readonly string[],
): { readonly marker: ReadyMarker; readonly buildDir: string } | null {
  const dirStat = lstatSync(cacheDir, { throwIfNoEntry: false });
  if (dirStat === undefined || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
  const readyFile = join(cacheDir, READY_FILE);
  const fileStat = lstatSync(readyFile, { throwIfNoEntry: false });
  if (fileStat === undefined || fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
  try {
    const parsed = asRecord(capturedJsonParse(readFileSync(readyFile, "utf8")));
    if (
      parsed === null ||
      parsed.version !== SETUP_CACHE_VERSION ||
      parsed.key !== key ||
      !isString(parsed.dir) ||
      !GEN_DIR_RE.test(parsed.dir) ||
      parsed.treeDigest !== treeDigest ||
      !isString(parsed.outputDigest) ||
      parsed.outputDigest === "" ||
      !isString(parsed.platform) ||
      !isString(parsed.arch) ||
      !isString(parsed.python) ||
      !isNumber(parsed.durationMs) ||
      !isString(parsed.createdAt)
    ) {
      return null;
    }
    const buildDir = join(cacheDir, parsed.dir);
    const genStat = lstatSync(buildDir, { throwIfNoEntry: false });
    if (genStat === undefined || genStat.isSymbolicLink() || !genStat.isDirectory()) return null;
    if (buildOutputDigest(buildDir) !== parsed.outputDigest) return null;
    assertContainedBuildTree(buildDir, forbidden);
    return {
      buildDir,
      marker: {
        version: parsed.version,
        key: parsed.key,
        dir: parsed.dir,
        treeDigest: parsed.treeDigest,
        outputDigest: parsed.outputDigest,
        platform: parsed.platform,
        arch: parsed.arch,
        python: parsed.python,
        durationMs: parsed.durationMs,
        createdAt: parsed.createdAt,
      },
    };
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

export function allowedExternalSymlinkTarget(target: string, forbidden: readonly string[]): boolean {
  if (forbidden.some((root) => containsPath(target, root))) return false;
  const allowed = [...RUNTIME_SYMLINK_ROOTS, ...darwinToolchainInstallRoots()];
  return allowed.some((root) => existsSync(root) && containsPath(target, realpathSync(root)));
}

function assertContainedBuildTree(buildDir: string, forbidden: readonly string[]): void {
  const realRoot = realpathSync(buildDir);
  for (const rel of pathsUnder(realRoot)) {
    const full = join(realRoot, rel);
    const stat = lstatSync(full);
    if (!stat.isSymbolicLink()) continue;
    let target: string;
    try {
      target = realpathSync(full);
    } catch {
      throw new Error(`toolchain setup created dangling symlink ${rel}`);
    }
    if (!containsPath(target, realRoot) && !allowedExternalSymlinkTarget(target, forbidden)) {
      throw new Error(`toolchain setup created symlink ${rel} escaping build cache`);
    }
  }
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
      {
        base,
        dirs,
        toolTree: realTree,
        limits: { shellDefaultSeconds: timeout, shellMaxSeconds: timeout },
      },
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
    assertContainedBuildTree(genDir, forbidden);
    const outputDigest = buildOutputDigest(genDir);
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
