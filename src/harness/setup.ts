import { TOOL_TREE_ENV, TOOL_TREE_SETUP } from "../meta/bundle-layout.ts";
import { hashJsonValue, pathsUnder, statEntries } from "../meta/digest.ts";
import {
  containsPath,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readHeadSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  withAsyncFileLock,
  writeFileSync,
} from "../meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, asString, isNumber, isString, keyIfDefined } from "../meta/json-shape.ts";
import { homedir } from "../meta/os.ts";
import { dirname, isAbsolute, join, normalize, resolve } from "../meta/path.ts";
import { errorMessage, runtimeProcess } from "../meta/process.ts";
import { decodeOutput, runSync } from "../meta/subprocess.ts";
import { hasText, plural, textOr } from "../meta/text.ts";
import { shellQuote } from "../sandbox/isolation.ts";
import {
  darwinToolchainInstallRoots,
  hostScratch,
  pinnedPythonDir,
  releaseRoot,
  solveDirsAt,
} from "../sandbox/policy.ts";
import { runSandboxed, sandboxBase } from "../tools/command.ts";
import { entriesContent, sourceTreeContent } from "./programs.ts";

const [SETUP_CACHE_VERSION, READY_FILE, GEN_DIR_RE, DEFAULT_SETUP_TIMEOUT, OUTPUT_TAIL_BYTES] = [
  1,
  ".ana-setup.json",
  /^b-[0-9a-f]{12}$/u,
  180,
  16_384,
] as const;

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

export function toolTreeSetup(toolTree: string | null): string | null {
  if (toolTree === null) return null;
  const candidate = join(toolTree, TOOL_TREE_SETUP);
  const stat = lstatSync(candidate, { throwIfNoEntry: false });
  return stat !== undefined && !stat.isSymbolicLink() && stat.isFile() && (stat.mode & 0o111) !== 0
    ? candidate
    : null;
}

export function setupFault(toolTree: string): string | null {
  const candidate = join(toolTree, TOOL_TREE_SETUP);
  const stat = lstatSync(candidate, { throwIfNoEntry: false });
  if (stat === undefined) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) return `${TOOL_TREE_SETUP} must be a regular executable file`;
  const fileFault = checkSetupScript(candidate, stat.mode, (file) => {
    const syntax = bashSyntaxFault(file);
    return syntax === null ? null : `${TOOL_TREE_SETUP}: ${syntax}`;
  });
  if (fileFault !== null) return fileFault;
  const binaries = pathsUnder(toolTree).flatMap((path) => {
    const full = join(toolTree, path);
    const why = lstatSync(full).isFile() ? compiledBinaryFault(readBinaryHead(full)) : null;
    return why === null ? [] : [`${path} (${why})`];
  });
  return binaries.length === 0
    ? null
    : `commits compiled binaries alongside ${TOOL_TREE_SETUP} (${binaries.slice(0, 5).join(", ")}): keep .toolchain/ portable source and build into $ANA_TOOLCHAIN_BUILD`;
}

function toolchainBuildCacheRoot(): string {
  const envRoot = Bun.env.ANA_TOOLCHAIN_CACHE?.trim();
  return hasText(envRoot) ? resolve(envRoot) : join(homedir(), ".cache", "anabasis", "toolchain");
}

function detectedPythonVersion(): string {
  if (cachedPythonVersion !== undefined) return cachedPythonVersion;
  const pinned = join(pinnedPythonDir(homedir()), "python3");
  for (const exe of existsSync(pinned) ? [pinned, "python3"] : ["python3"]) {
    const ran = runSync([exe, "--version"], { timeout: 5000 });
    const text = ran.exitCode === 0 ? decodeOutput(ran.stdout).trim() || decodeOutput(ran.stderr).trim() : "";
    if (text !== "") return (cachedPythonVersion = text);
  }
  return (cachedPythonVersion = "none");
}

function toolchainCacheKey(toolTree: string) {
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

export const solverToolsIdentity = (
  harnessDigest: string,
  build: Pick<ToolchainBuild, "outputDigest">,
): string =>
  build.outputDigest === null ? harnessDigest : `${harnessDigest}+build:${build.outputDigest.slice(0, 16)}`;

const forbiddenSetupRoots = (
  options: Pick<MaterializeOptions, "repoRoot" | "otherTrees" | "packRoots">,
  realTree: string,
  scratchRoot?: string,
): string[] =>
  [
    options.repoRoot,
    ...(scratchRoot === undefined ? [] : [scratchRoot]),
    ...(options.otherTrees ?? []),
    ...(options.packRoots ?? []),
  ]
    .filter(existsSync)
    .map((p) => realpathSync(p))
    .concat(realTree);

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
): ToolchainBuild | null {
  const readyFile = join(cacheDir, READY_FILE);
  if (!isPlainEntry(cacheDir, "dir") || !isPlainEntry(readyFile, "file")) return null;
  try {
    const parsed = asRecord(capturedJsonParse(readFileSync(readyFile, "utf8")));
    const outputDigest = asString(parsed?.outputDigest);
    if (
      parsed === null ||
      parsed.version !== SETUP_CACHE_VERSION ||
      parsed.key !== key ||
      parsed.treeDigest !== treeDigest ||
      !isString(parsed.dir) ||
      !GEN_DIR_RE.test(parsed.dir) ||
      !isNumber(parsed.durationMs) ||
      !READY_STRING_FIELDS.every((field) => isString(parsed[field])) ||
      outputDigest === null ||
      outputDigest === ""
    ) {
      return null;
    }
    const buildDir = join(cacheDir, parsed.dir);
    if (!isPlainEntry(buildDir, "dir") || verifyBuildTree(buildDir, forbidden) !== outputDigest) return null;
    return { buildDir, outputDigest, cached: true, durationMs: 0 };
  } catch {
    return null;
  }
}

const RUNTIME_SYMLINK_ROOTS =
  "/usr /bin /sbin /lib /lib64 /opt/homebrew /opt/zerobrew /Library/Frameworks /System/Library/Frameworks".split(
    " ",
  );

const externalSymlinkRoots = (): string[] =>
  [...RUNTIME_SYMLINK_ROOTS, ...darwinToolchainInstallRoots()]
    .filter(existsSync)
    .map((root) => realpathSync(root));

export const allowedExternalSymlinkTarget = (
  target: string,
  forbidden: readonly string[],
  allowed: readonly string[] = externalSymlinkRoots(),
): boolean =>
  !forbidden.some((root) => containsPath(target, root)) && allowed.some((root) => containsPath(target, root));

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
  return hashJsonValue(entriesContent(entries));
}

async function runSetupBuild(
  realTree: string,
  cacheDir: string,
  meta: ReturnType<typeof toolchainCacheKey>,
  options: MaterializeOptions,
): Promise<ToolchainBuild> {
  const { key, treeDigest, python } = meta;
  const started = performance.now();
  const dirs = solveDirsAt(hostScratch("ana-setup-"));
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
    const marker = {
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

const EMPTY_BUILD: ToolchainBuild = { buildDir: null, outputDigest: null, cached: false, durationMs: 0 };

export async function materializeToolchain(
  toolTree: string | null,
  options: MaterializeOptions,
): Promise<ToolchainBuild> {
  if (toolTree === null) return EMPTY_BUILD;
  const fault = setupFault(toolTree);
  if (fault !== null) throw new Error(fault);
  if (toolTreeSetup(toolTree) === null) return EMPTY_BUILD;
  const realTree = realpathSync(toolTree);
  const cacheRoot = resolve(options.cacheRoot ?? toolchainBuildCacheRoot());
  mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  const meta = toolchainCacheKey(realTree);
  const { key, treeDigest } = meta;
  const cacheDir = join(cacheRoot, key);
  const forbidden = forbiddenSetupRoots(options, realTree);
  const warm = readReadyMarker(cacheDir, key, treeDigest, forbidden);
  if (warm !== null) return warm;
  const timeout = options.timeoutSeconds ?? DEFAULT_SETUP_TIMEOUT;
  return await withAsyncFileLock(
    join(cacheRoot, `.lock-${key}`),
    async () =>
      readReadyMarker(cacheDir, key, treeDigest, forbidden) ??
      (await runSetupBuild(realTree, cacheDir, meta, options)),
    { signal: options.signal, deadlineMs: Date.now() + timeout * 1000 },
  );
}

const MACOS_HOST_ROOT =
  /(?:^|[\s"'=:(]|-[IL])(\/(?:Users|opt\/homebrew|usr\/local\/Cellar|Library|Applications|Volumes|System|var\/folders|private\/(?:var|tmp))\/[^\s"'`:;)]*)/gu;
const OS_GUARD = /\b(?:uname|OSTYPE|Darwin)\b/u;
const PATH_GUARD = /\[\s*-[defx]\s+["']?(\/[^\s"'\]]+)/gu;

export const UNAME_PLACES = new Map([
  ["Linux x86_64", "linux-x64"],
  ["Linux aarch64", "linux-arm64"],
  ["Darwin arm64", "darwin-arm64"],
  ["Darwin x86_64", "darwin-x64"],
]);

export const AARCH64 = 183;
const [X86_64, MACHO_X86_64, MACHO_ARM64, MAX_FAT_ARCHS, ELF_MAGIC] = [
  62, 0x01_00_00_07, 0x01_00_00_0c, 32, 0x7f_45_4c_46,
];
const MACHO_MAGICS = new Set([0xfe_ed_fa_ce, 0xfe_ed_fa_cf, 0xce_fa_ed_fe, 0xcf_fa_ed_fe]);
const FAT_MAGICS = new Set([0xca_fe_ba_be, 0xca_fe_ba_bf]);
const MACHO_64_MAGICS = new Set([0xcf_fa_ed_fe, 0xfe_ed_fa_cf]);
const SHELL_SHEBANG_RE = /^#!\s*(?:\/usr\/bin\/env\s+(?:-\S+\s+)*)?(?:\/[^\s]*\/)?(?:ba|da|a)?sh\b/u;

export type Place = Readonly<{
  name: string;
  mac: boolean;
  machine: number;
  roots: readonly string[] | null;
  python?: string;
}>;

const CONTAINER: Place = {
  name: "a Linux x86-64 container",
  mac: false,
  machine: X86_64,
  roots: ["/usr/", "/bin/"],
};

export function placeOf(named: string, name = named): Place {
  const [platform = "", arch = ""] = named.split("-");
  if (!["darwin", "linux"].includes(platform) || !["arm64", "x64"].includes(arch)) {
    throw new Error(`'${named}' names no machine: darwin or linux, then arm64 or x64, as linux-x64`);
  }
  return { name, mac: platform === "darwin", machine: arch === "arm64" ? AARCH64 : X86_64, roots: null };
}

export function foreignTreeFiles(tree: string, place: Place = CONTAINER): { path: string; why: string }[] {
  if (!existsSync(tree)) return [];
  const foreign: { path: string; why: string }[] = [];
  const setupStat = lstatSync(join(tree, TOOL_TREE_SETUP), { throwIfNoEntry: false });
  const hasSetup = setupStat !== undefined && !setupStat.isSymbolicLink() && setupStat.isFile();
  if (setupStat?.isDirectory() === true) {
    foreign.push({ path: TOOL_TREE_SETUP, why: `${TOOL_TREE_SETUP} must be a regular executable file` });
  }
  for (const path of pathsUnder(tree)) {
    const full = join(tree, path);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(full);
      const to = normalize(join(dirname(path), target));
      if (isAbsolute(target) || to === ".." || to.startsWith("../")) {
        foreign.push({ path, why: `a link to ${target}, outside the tree` });
      } else if (path === TOOL_TREE_ENV || path === TOOL_TREE_SETUP) {
        foreign.push({ path, why: `${path} must be a regular file` });
      }
    } else if (stat.isFile()) {
      let why: string | null;
      if (path === TOOL_TREE_ENV) why = foreignEnv(full, place);
      else if (path === TOOL_TREE_SETUP)
        why = checkSetupScript(
          full,
          stat.mode,
          (file) => foreignEnv(file, place),
          (head) => foreignHead(head, place),
        );
      else {
        const head = readBinaryHead(full);
        why = (hasSetup ? compiledBinaryFault(head) : null) ?? foreignHead(head, place);
      }
      if (why !== null) foreign.push({ path, why });
    }
  }
  return foreign;
}

function stripShellComment(line: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === null && ch === "\\") i += 1;
    else if (quote === null && (ch === "'" || ch === '"')) quote = ch;
    else if (ch === quote) quote = null;
    else if (quote === null && ch === "#" && (i === 0 || /\s/u.test(line[i - 1] ?? ""))) {
      return line.slice(0, i);
    }
  }
  return line;
}

export function bashSyntaxFault(file: string): string | null {
  const parsed = runSync(["/bin/bash", "-n", file], { timeout: 5000 });
  if (parsed.exitCode === null || parsed.signal !== null) return "could not check bash syntax";
  if (parsed.exitCode === 0) return null;
  const detail = textOr(decodeOutput(parsed.stderr).trim().split("\n").at(0), "syntax error");
  return `a bash syntax error: ${detail}`;
}

function foreignEnv(full: string, place: Place): string | null {
  const syntax = bashSyntaxFault(full);
  if (syntax !== null || place.mac) return syntax;
  const active = readFileSync(full, "utf8").split("\n").map(stripShellComment).join("\n");
  if (OS_GUARD.test(active)) return null;
  const guarded = [...active.matchAll(PATH_GUARD)].map((match) => (match[1] ?? "").replace(/\/+$/u, ""));
  const unguarded = [...active.matchAll(MACOS_HOST_ROOT)]
    .map((match) => (match[1] ?? "").replace(/\/+$/u, ""))
    .some((path) => !guarded.some((root) => path === root || path.startsWith(`${root}/`)));
  return unguarded ? "references a macOS host path" : null;
}

function readBinaryHead(full: string): Buffer {
  return readHeadSync(full, 8 + MAX_FAT_ARCHS * 32);
}

function fatMachoInfo(head: Buffer, magic: number): readonly [count: number, stride: number] | null {
  if (!FAT_MAGICS.has(magic) || head.length < 8) return null;
  const [count, stride] = [head.readUInt32BE(4), magic === 0xca_fe_ba_bf ? 32 : 20];
  return count > 0 && count <= MAX_FAT_ARCHS && head.length >= 8 + count * stride ? [count, stride] : null;
}

function machoFault(head: Buffer, magic: number, place: Place): string | null {
  const fat = fatMachoInfo(head, magic);
  if (FAT_MAGICS.has(magic) && fat === null) return null;
  if (!place.mac) return "a Mach-O binary";
  const wantCpu = place.machine === AARCH64 ? MACHO_ARM64 : MACHO_X86_64;
  if (fat !== null) {
    for (let i = 0; i < fat[0]; i += 1) if (head.readUInt32BE(8 + i * fat[1]) === wantCpu) return null;
  } else if (
    MACHO_64_MAGICS.has(magic) &&
    head.length >= 8 &&
    (magic === 0xcf_fa_ed_fe ? head.readUInt32LE(4) : head.readUInt32BE(4)) === wantCpu
  ) {
    return null;
  }
  return "a Mach-O binary for another architecture";
}

function checkSetupScript(
  full: string,
  mode: number,
  onShell: (file: string) => string | null,
  onOther?: (head: Buffer) => string | null,
): string | null {
  if ((mode & 0o111) === 0) return `${TOOL_TREE_SETUP} must be executable (chmod +x)`;
  const head = readBinaryHead(full);
  const bin = compiledBinaryFault(head);
  if (bin !== null) return bin;
  const text = head.toString("latin1");
  return !text.startsWith("#!") || SHELL_SHEBANG_RE.test(text) ? onShell(full) : (onOther?.(head) ?? null);
}

function compiledBinaryFault(head: Buffer): string | null {
  if (head.length < 4) return null;
  const magic = head.readUInt32BE(0);
  if (MACHO_MAGICS.has(magic) || fatMachoInfo(head, magic) !== null)
    return "a Mach-O binary inside a setup-managed source tree";
  return magic === ELF_MAGIC ? "an ELF binary inside a setup-managed source tree" : null;
}

export function formatForeignFiles(tree: string | null, detail = ""): string | null {
  const foreign = tree === null ? [] : foreignTreeFiles(tree);
  if (foreign.length === 0) return null;
  const shown = foreign
    .slice(0, 4)
    .map(({ path, why }) => `${path}: ${why}`)
    .join(", ");
  return `Cross-OS portability (linux-x64): ${plural(foreign.length, "file")}${detail} (${shown}${foreign.length > 4 ? `, +${String(foreign.length - 4)} more` : ""}).`;
}

function foreignHead(head: Buffer, place: Place = CONTAINER): string | null {
  const magic = head.length >= 4 ? head.readUInt32BE(0) : 0;
  if (MACHO_MAGICS.has(magic) || FAT_MAGICS.has(magic)) return machoFault(head, magic, place);
  if (magic === ELF_MAGIC && head.length >= 20) {
    const machine = head.readUInt16LE(18);
    return place.mac || machine !== place.machine ? `an ELF binary for machine ${String(machine)}` : null;
  }
  const text = head.toString("latin1");
  if (place.roots === null || !text.startsWith("#!")) return null;
  const interpreter = text.slice(2).trimStart().split(/\s/u, 1)[0] ?? "";
  return place.roots.some((root) => interpreter.startsWith(root))
    ? null
    : `its interpreter ${interpreter} is a host path`;
}
