import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "../meta/filesystem.ts";
import { activeDeveloperBinDirs } from "../meta/host-tool.ts";
import { basename, dirname, isAbsolute, join, resolve } from "../meta/path.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { homedir, tmpdir } from "../meta/os.ts";
import { runtimeProcess } from "../meta/process.ts";
import { compareCodeUnits } from "../meta/stable-json.ts";
import { claim } from "./sandbox-root.ts";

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
