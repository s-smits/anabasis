import { compareCodeUnits } from "../meta/digest.ts";
import { existsSync, readdirSync, realpathSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { keyIfDefined } from "../meta/json-shape.ts";
import { homedir } from "../meta/os.ts";
import { basename, dirname, isAbsolute, join, resolve } from "../meta/path.ts";
import { runtimeProcess } from "../meta/process.ts";
import { activeDeveloperBinDirs } from "../meta/subprocess.ts";

const darwinAnswers = new Map<string, string | undefined>();

export const TOOLCHAIN_HOME_ROOTS =
  ".bun .cargo/bin .cargo/git .cargo/registry .deno .espressif .local/bin .local/lib .local/share/uv .nvm .platformio .pyenv .rustup Library/Arduino15 go".split(
    " ",
  );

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

const present = (path: string): boolean => isAbsolute(path) && existsSync(path);

export function darwinToolchainInstallRoots(): string[] {
  const home = homedir();
  const homeRoots = TOOLCHAIN_HOME_ROOTS.map((rel) => join(home, rel));
  return ["/usr/local", ...homeRoots, dirname(pinnedPythonDir(home))]
    .filter(present)
    .toSorted(compareCodeUnits);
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
  const user = ["/usr/local/bin", "/opt/homebrew/bin", "/opt/zerobrew/bin"];
  const installed = darwinToolchainInstallRoots().flatMap(toolchainBins);
  const system = [...activeDeveloperBinDirs(), "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const brewed = user
    .map((bin) => join(dirname(bin), "opt"))
    .filter(existsSync)
    .flatMap((opt) =>
      readdirSync(opt).flatMap((name) =>
        name.startsWith("python") ? [join(opt, name, "libexec", "bin")] : [],
      ),
    )
    .toSorted(compareCodeUnits);
  const pinned = pinnedPythonDir(homedir());
  return [...new Set([pinned, ...user, ...brewed.toReversed(), ...installed, ...system])].filter(present);
}

export function closedHome(): string | undefined {
  const home = homedir();
  return isAbsolute(home) ? home : undefined;
}
export function pinnedPythonDir(home: string): string {
  return join(home, ".local", "share", "ana-python", "bin");
}

export function hostToolchainEnv(): { RUSTUP_HOME?: string; SDKROOT?: string } {
  const rustup = join(homedir(), ".rustup");
  return {
    ...keyIfDefined("SDKROOT", darwinAnswer("/usr/bin/xcrun", "--show-sdk-path")),
    ...keyIfDefined("RUSTUP_HOME", present(rustup) ? rustup : undefined),
  };
}

export function ancestorDirectories(path: string): string[] {
  const above: string[] = [];
  for (let at = dirname(resolve(path)); at !== "/"; at = dirname(at)) above.unshift(at);
  return above;
}
