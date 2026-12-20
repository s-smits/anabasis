import { retainTextHeadTail } from "../../vendor/claude-mem/text-truncation.ts";
import { compareCodeUnits, sha256OfFile } from "../meta/digest.ts";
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
  rm,
  symlinkSync,
  writeFileSync,
} from "../meta/filesystem.ts";
import {
  activeDeveloperBinDirs,
  held,
  hold,
  processTable,
  recordIn,
  release,
  take,
} from "../meta/subprocess.ts";
import { capturedJsonStringify, parseJsonAs } from "../meta/json-runtime.ts";
import { keyIfDefined } from "../meta/json-shape.ts";
import { homedir, tmpdir } from "../meta/os.ts";
import { runtimeProcess } from "../meta/process.ts";
import { basename, dirname, isAbsolute, isSafePathSegment, join, resolve } from "../meta/path.ts";
import type { ToolOverlay } from "./linux-bwrap.ts";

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

export const TOOLCHAIN_HOME_ROOTS =
  ".bun .cargo/bin .cargo/git .cargo/registry .deno .espressif .local/bin .local/lib .local/share/uv .nvm .platformio .pyenv .rustup Library/Arduino15 go".split(
    " ",
  );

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

export const canonicalRoots = (paths: readonly string[]): string[] =>
  [...new Set(paths.flatMap(canonicalForms))].toSorted();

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
      `(allow file-test-existence (regex (string-append #"^" ${under} #"/[^/]+$")))`,
      `(allow file-read* file-read-metadata file-test-existence file-write* (regex (string-append #"^" ${under} #"/${made}(/.*)?$")))`,
      `(allow file-read-metadata file-test-existence (literal ${capturedJsonStringify(root)}))`,
    ];
  });
  return { roots, shared: canonicalRoots(["/tmp", "/var/tmp", ...roots, ...cache]), rules };
}

export function toolchainPathDirs(): string[] {
  const home = closedHome();
  const pinned = home === undefined ? [] : [pinnedPythonDir(home)];
  const user = ["/usr/local/bin", "/opt/homebrew/bin", "/opt/zerobrew/bin"];
  const installed = darwinToolchainInstallRoots().flatMap(toolchainBins);
  const system = [...activeDeveloperBinDirs(), "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const scan = { onlyFiles: false, absolute: true, followSymlinks: true };
  const glob = (cwd: string) => [...new Bun.Glob("opt/python*/libexec/bin").scanSync({ ...scan, cwd })];
  const brewed = user.map(dirname).filter(existsSync).flatMap(glob).toSorted(compareCodeUnits);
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
  for (let current = dirname(path), parent = dirname(current); current !== "/" && current !== ".";) {
    ancestors.push(current);
    if (parent === current) break;
    [current, parent] = [parent, dirname(parent)];
  }
  return ancestors.toReversed();
}

export const surroundingSandbox = (env: OptionalEnvValues): boolean =>
  Object.hasOwn(env, "CODEX_SANDBOX") || Object.hasOwn(env, "HARNESS_INNER_UNSANDBOXED");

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

export const solveDirsAt = (root: string): SolveDirs => ({
  root,
  home: join(root, "home"),
  temp: join(root, "tmp"),
  staged: join(root, "staged"),
  host: hostFolder(root),
});

export const solveDirs = (id: string): SolveDirs =>
  solveDirsAt(join(BUILT_COMMAND_SCRATCH_ROOT, `solve-${id}`));

export const sessionDirs = (log: string, id: string): SolveDirs =>
  solveDirs(`build-${basename(dirname(log))}-${id}`);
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

export const keepCutNotes = (log: string, id: string): void =>
  keepMemory(sessionDirs(log, id).home, join(dirname(log), "memory"), id);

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

function hostFolder(root: string): string {
  return `${root}.host`;
}
const claimOf = (root: string): string => `${root}.owner`;
export function claim(root: string): boolean {
  return hold(claimOf(root));
}
export const claimed = (root: string): boolean => held(claimOf(root));

const there = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const occupied = (root: string): boolean => there(root) || there(hostFolder(root));

async function clearAbandoned(root: string): Promise<void> {
  const aside = `${root}.left-${crypto.randomUUID()}`;
  const pairs = (
    [
      [root, aside],
      [hostFolder(root), hostFolder(aside)],
    ] as const
  ).filter(([from]) => there(from));
  if (pairs.length === 0) return;
  endHolders(pairs.map(([from]) => from));
  claim(aside);
  try {
    for (const [from, to] of pairs) renameSync(from, to);
  } finally {
    await releaseRoot(aside).catch(() => undefined);
  }
}

export async function claimRoot(root: string): Promise<() => Promise<void>> {
  const at = resolve(root);
  mkdirSync(dirname(at), { recursive: true });
  // SAFETY: check occupancy under holder flock so unclaimed leftovers are never overwritten.
  const replaced = take(claimOf(at), "", (was) => was !== "" || !occupied(at));
  if (replaced === null) throw new Error(`EEXIST: ${at} is not free to claim`);
  try {
    if (replaced !== "") await clearAbandoned(at);
    mkdirSync(at, { mode: 0o700 });
  } catch (error) {
    // SAFETY: restore the prior dead claim under flock when files remain on disk.
    release(claimOf(at), occupied(at) ? replaced : "");
    throw error;
  }
  return () => releaseRoot(at);
}

export async function releaseRoot(root: string): Promise<void> {
  endHolders([root, hostFolder(root)]);
  await Promise.all([removeWhole(root), removeWhole(hostFolder(root))]);
  release(claimOf(root));
}

function latestWrite(root: string): number {
  const inside = (folder: string) => {
    try {
      return readdirSync(folder).map((name) => join(folder, name));
    } catch {
      return [];
    }
  };
  const tops = [root, hostFolder(root)].filter(existsSync);
  return Math.max(...tops.flatMap((top) => [top, ...inside(top)]).map((path) => lstatSync(path).mtimeMs));
}

export async function releaseLeft(
  parents: readonly string[],
  unclaimedBefore: number,
  act: "release" | "describe",
  spared: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const left: string[] = [];
  for (const parent of parents.filter(existsSync)) {
    const roots = new Set(
      readdirSync(parent).map((name) => join(parent, name.replace(/\.(?:host|owner|owner\.next)$/u, ""))),
    );
    for (const root of roots) {
      try {
        if (spared.has(root)) continue;
        if (recordIn(claimOf(root)) === "" ? latestWrite(root) >= unclaimedBefore : claimed(root)) continue;
        if (
          act === "release" &&
          take(claimOf(root), "", (was) => was !== "" || latestWrite(root) < unclaimedBefore) === null
        )
          continue;
        if (act === "release") await releaseRoot(root);
        left.push(root);
      } catch {
        // Ignore roots modified concurrently during the sweep.
      }
    }
  }
  return left;
}

export function chmodDirsSync(dir: string): void {
  chmodSync(dir, 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) chmodDirsSync(join(dir, entry.name));
  }
}

export async function removeWhole(root: string): Promise<void> {
  try {
    await rm(root, { recursive: true, force: true });
    return;
  } catch {
    chmodDirsSync(root);
  }
  await rm(root, { recursive: true, force: true });
}

interface EndHoldersOptions {
  readonly group?: number | undefined;
  readonly spareOwn?: boolean;
  readonly table?: typeof processTable;
}

export function endHolders(roots: string | readonly string[], options: EndHoldersOptions = {}): void {
  const { group, spareOwn = false, table = processTable } = options;
  if (runtimeProcess.platform !== "darwin") return;
  const real = (Array.isArray(roots) ? roots : [roots])
    .filter(existsSync)
    .map((root) => realpathSync.native(root));
  if (real.length === 0) return;
  const until = performance.now() + 1000;
  for (let settled = true; performance.now() < until;) {
    const holders = holdersOf(real, { group, spareOwn }, table());
    if (holders.length === 0 && settled) return;
    settled = holders.length === 0;
    for (const pid of holders) {
      try {
        runtimeProcess.kill(pid, "SIGKILL");
      } catch {
        // Process exited between listing and `SIGKILL`.
      }
    }
  }
}

function descendantsOf(table: ReturnType<typeof processTable>, seed: Iterable<number>): Set<number> {
  const found = new Set(seed);
  for (let size = -1; size !== found.size;) {
    size = found.size;
    for (const { pid, ppid } of table) if (found.has(ppid)) found.add(pid);
  }
  return found;
}

function holdersOf(
  roots: readonly string[],
  { group, spareOwn }: { readonly group: number | undefined; readonly spareOwn: boolean },
  rows: ReturnType<typeof processTable>,
): number[] {
  const inRoot = (path: string | null) =>
    path !== null && roots.some((root) => path === root || path.startsWith(`${root}/`));
  const table = rows.filter(({ pid }) => pid > 1 && pid !== runtimeProcess.pid);
  const spared = spareOwn
    ? descendantsOf(
        table,
        table
          .filter(
            (row) =>
              row.ppid === runtimeProcess.pid &&
              row.pid !== group &&
              row.pgid !== group &&
              !inRoot(row.program),
          )
          .map(({ pid }) => pid),
      )
    : new Set<number>();
  const active = spared.size === 0 ? table : table.filter(({ pid }) => !spared.has(pid));
  return [
    ...descendantsOf(
      active,
      active
        .filter((row) => row.pgid === group || inRoot(row.cwd) || inRoot(row.program))
        .map(({ pid }) => pid),
    ),
  ];
}
