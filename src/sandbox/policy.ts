import { retainTextHeadTail } from "../../vendor/claude-mem/text-truncation.ts";
import { sha256OfFile } from "../meta/digest.ts";
import {
  chmodSync,
  cloneFile,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "../meta/filesystem.ts";
import { activeDeveloperBinDirs } from "../meta/host-tool.ts";
import { capturedJsonStringify, parseJsonAs } from "../meta/json-runtime.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { homedir, tmpdir } from "../meta/os.ts";
import { basename, dirname, isAbsolute, join, resolve } from "../meta/path.ts";
import { isSafePathSegment } from "../meta/path-segment.ts";
import { runtimeProcess } from "../meta/process.ts";
import { compareCodeUnits } from "../meta/stable-json.ts";
import type { ToolOverlay } from "./linux-bwrap.ts";
import { claim, hostFolder } from "./sandbox-root.ts";

export type EnvValues = Record<string, string>;

export type OptionalEnvValues = Record<string, string | undefined>;

export interface SandboxSupport {
  ok: boolean;
  reason: string | null;
  mechanismPath: string;
  mechanismDigest: string | null;
}

const darwinAnswers = new Map<string, string | undefined>();

export const BUILT_COMMAND_SCRATCH_ROOT = join(tmpdir(), "ana-built-bash");

const HOST_SCRATCH_ROOT = join(tmpdir(), "ana-host");

export const SCRATCH_ROOTS: readonly string[] = [BUILT_COMMAND_SCRATCH_ROOT, HOST_SCRATCH_ROOT];

export const SUITE_SCRATCH_ROOT = join(tmpdir(), "ana-test-suite");

export const TOOLCHAIN_HOME_ROOTS = [
  ".bun",
  ".cargo/bin",
  ".cargo/git",
  ".cargo/registry",
  ".deno",
  ".espressif",
  ".local/bin",
  ".local/lib",
  ".local/share/uv",
  ".nvm",
  ".platformio",
  ".pyenv",
  ".rustup",
  "Library/Arduino15",
  "go",
];

export function hostRoots(): string[] {
  return SCRATCH_ROOTS.flatMap(canonicalForms).toSorted(compareCodeUnits);
}

export function hostScratch(prefix: string): string {
  mkdirSync(HOST_SCRATCH_ROOT, { recursive: true, mode: 0o700 });
  const folder = mkdtempSync(join(HOST_SCRATCH_ROOT, prefix));
  claim(folder);
  return folder;
}

export function canonicalForms(path: string): string[] {
  const abs = resolve(path);
  try {
    const real = realpathSync.native(abs);
    return real === abs ? [abs] : [abs, real];
  } catch {
    return [abs];
  }
}

export function canonicalRoots(paths: readonly string[]): string[] {
  return [...new Set(paths.flatMap(canonicalForms))].toSorted();
}

export function darwinToolchainInstallRoots(): string[] {
  const home = closedHome();
  const homeRoots =
    home === undefined
      ? []
      : [...TOOLCHAIN_HOME_ROOTS.map((rel) => join(home, rel)), dirname(pinnedPythonDir(home))];
  return ["/usr/local", ...homeRoots].filter(existsSync).toSorted(compareCodeUnits);
}

export const toolchainBins = (root: string): string[] =>
  basename(root) === "bin" ? [root] : [join(root, "bin"), join(root, "shims")];

function darwinAnswer(...command: string[]): string | undefined {
  if (runtimeProcess.platform !== "darwin") return undefined;
  const asked = command.join(" ");
  if (!darwinAnswers.has(asked)) {
    const probe = Bun.spawnSync(command, { stdout: "pipe", stderr: "ignore" });
    const found = probe.exitCode === 0 ? probe.stdout.toString().trim() : "";
    darwinAnswers.set(asked, found === "" ? undefined : found);
  }
  return darwinAnswers.get(asked);
}

export function userTempRules(): { roots: string[]; shared: string[]; rules: string[] } {
  const confRoots = (name: string) => {
    const confstr = darwinAnswer("/usr/bin/getconf", name)?.replace(/\/$/u, "");
    return confstr === undefined ? [] : canonicalForms(confstr);
  };
  const [roots, cache] = [confRoots("DARWIN_USER_TEMP_DIR"), confRoots("DARWIN_USER_CACHE_DIR")];
  const made = `([^/]+[.]${"[A-Za-z0-9]".repeat(10)}|tmp${"[a-z0-9_]".repeat(8)})`;
  const rules = roots.flatMap((root) => {
    const under = `(regex-quote ${capturedJsonStringify(root)})`;
    return [
      `(allow file-read* file-read-metadata file-write* (require-all (regex (string-append #"^" ${under} #"/[^/]+$")) (vnode-type REGULAR-FILE)))`,
      `(allow file-read* file-read-metadata file-write* (regex (string-append #"^" ${under} #"/${made}(/.*)?$")))`,
      `(allow file-read-metadata (literal ${capturedJsonStringify(root)}))`,
    ];
  });
  return { roots, shared: canonicalRoots(["/tmp", "/var/tmp", ...roots, ...cache]), rules };
}

export function toolchainPathDirs(): string[] {
  const user = ["/usr/local/bin", "/opt/homebrew/bin", "/opt/zerobrew/bin"];
  const installed = darwinToolchainInstallRoots().flatMap(toolchainBins);
  const system = [...activeDeveloperBinDirs(), "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const scan = { onlyFiles: false, absolute: true, followSymlinks: true };
  const glob = (cwd: string) => [...new Bun.Glob("opt/python*/libexec/bin").scanSync({ ...scan, cwd })];
  const brewed = user.map(dirname).filter(existsSync).flatMap(glob).toSorted(compareCodeUnits);
  const home = closedHome();
  const pinned = home === undefined ? [] : [pinnedPythonDir(home)];
  return [...new Set([...pinned, ...user, ...brewed.toReversed(), ...installed, ...system])].filter(
    existsSync,
  );
}

export function closedHome(): string | undefined {
  const home = homedir();
  return isAbsolute(home) ? home : undefined;
}

export function pinnedPythonDir(home: string): string {
  return join(home, ".local", "share", "ana-python", "bin");
}

export function hostToolchainEnv(): { RUSTUP_HOME?: string; SDKROOT?: string } {
  const [sdk, home] = [darwinAnswer("/usr/bin/xcrun", "--show-sdk-path"), closedHome()];
  const rustup = home === undefined ? undefined : join(home, ".rustup");
  return {
    ...keyIfDefined("SDKROOT", sdk),
    ...keyIfDefined("RUSTUP_HOME", rustup !== undefined && existsSync(rustup) ? rustup : undefined),
  };
}

export function ancestorDirectories(path: string): string[] {
  const ancestors: string[] = [];
  for (let current = dirname(path), parent = dirname(current); current !== "/" && current !== "."; ) {
    ancestors.push(current);
    if (parent === current) break;
    [current, parent] = [parent, dirname(parent)];
  }
  return ancestors.toReversed();
}

export function traversalMetadataRules(paths: string[]): string[] {
  const ancestors = [...new Set(paths.flatMap(ancestorDirectories))]
    .filter((path) => path !== "/")
    .toSorted(compareCodeUnits);
  return ancestors.map((path) => `(allow file-read-metadata (literal ${capturedJsonStringify(path)}))`);
}

export function surroundingSandbox(env: OptionalEnvValues): boolean {
  return Object.hasOwn(env, "CODEX_SANDBOX") || Object.hasOwn(env, "HARNESS_INNER_UNSANDBOXED");
}

export interface SolveDirs {
  readonly root: string;
  readonly home: string;
  readonly temp: string;
  readonly staged: string;
  readonly host: string;
  readonly overlay?: ToolOverlay;
}

export const MEMORY_FILE = "MEMORY.md";
export const MEMORY_LIMIT = 10_000;
export const EXAMINER_HOMES = "examiner-homes";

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

export function sessionDirs(log: string, id: string): SolveDirs {
  return solveDirs(`build-${basename(dirname(log))}-${id}`);
}

export const examinerDirs = (log: string, id: string): SolveDirs =>
  solveDirs(`exam-${basename(dirname(log))}-${id}`);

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

export function keepCutNotes(log: string, id: string): void {
  keepMemory(sessionDirs(log, id).home, join(dirname(log), "memory"), id);
}

const OBJECTS = "objects";
const SKIP_HOME_DIRS: ReadonlySet<string> = new Set(
  "node_modules .bundle-snapshots __pycache__ .git .cache .cargo .local .matplotlib Library build .venv venv target .pio dist .pytest_cache".split(
    " ",
  ),
);

const isPrivateName = (name: string): boolean =>
  name === ".env" || name.startsWith(".env.") || name.endsWith(".env") || name === "auth.json";

type HomeEntry =
  | { readonly path: string; readonly kind: "dir" }
  | { readonly path: string; readonly kind: "symlink"; readonly target: string }
  | { readonly path: string; readonly kind: "file"; readonly sha256: string; readonly mode: number };

function writeAtomic(path: string, write: (temp: string) => void): void {
  const temp = `${path}.${String(runtimeProcess.pid)}.tmp`;
  write(temp);
  renameSync(temp, path);
}

function walkHome(root: string, prefix: string, objects: string, out: HomeEntry[]): void {
  for (const name of readdirSync(join(root, prefix)).toSorted(compareCodeUnits)) {
    if (isPrivateName(name)) continue;
    const path = prefix === "" ? name : `${prefix}/${name}`;
    const full = join(root, path);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) out.push({ path, kind: "symlink", target: readlinkSync(full) });
    else if (stat.isDirectory() && !SKIP_HOME_DIRS.has(name)) {
      out.push({ path, kind: "dir" });
      walkHome(root, path, objects, out);
    } else if (stat.isFile()) {
      const sha256 = sha256OfFile(full);
      const blob = join(objects, sha256);
      if (!existsSync(blob)) writeAtomic(blob, (temp) => cloneFile(full, temp));
      out.push({ path, kind: "file", sha256, mode: stat.mode & 0o777 });
    }
  }
}

function manifestPath(store: string, session: string): string {
  if (!isSafePathSegment(session)) throw new Error(`unsafe examiner home snapshot id: ${session}`);
  return join(store, `${session}.json`);
}

export function snapshotHome(home: string, store: string, session: string): void {
  const manifest = manifestPath(store, session);
  if (!existsSync(home)) return;
  const objects = join(store, OBJECTS);
  mkdirSync(objects, { recursive: true });
  const entries: HomeEntry[] = [];
  walkHome(home, "", objects, entries);
  writeAtomic(manifest, (temp) => writeFileSync(temp, `${capturedJsonStringify({ session, entries })}\n`));
}

export function restoreHome(store: string, session: string, target: string): boolean {
  const manifest = manifestPath(store, session);
  if (!existsSync(manifest)) return false;
  const { entries } = parseJsonAs<{ readonly entries: readonly HomeEntry[] }>(readFileSync(manifest, "utf8"));
  mkdirSync(target, { recursive: true });
  for (const entry of entries) {
    const dest = join(target, entry.path);
    if (entry.kind === "dir") mkdirSync(dest, { recursive: true });
    else if (entry.kind === "symlink") symlinkSync(entry.target, dest);
    else {
      cloneFile(join(store, OBJECTS, entry.sha256), dest);
      chmodSync(dest, entry.mode);
    }
  }
  return true;
}
