import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "#src/meta/filesystem.ts";
import { TOOL_TREE_ENV } from "#src/meta/bundle-layout.ts";
import { hostTool } from "#src/meta/host-tool.ts";
import { homedir, tmpdir } from "#src/meta/os.ts";
import { basename, dirname, join, normalize, relative } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { pinnedPythonDir } from "#src/sandbox/policy.ts";
import { AARCH64, foreignFiles, foreignPrograms, type Place } from "#src/harness/place.ts";

export interface PythonFor {
  readonly interpreter: (version: string) => string | null;
  readonly install: (target: string, requirement: string, python: string) => string | null;
}

export interface RebuiltDistributionTarget {
  readonly requirement: string;
  readonly python: string;
  readonly site: string;
}

interface Rebuilt {
  readonly interpreters: readonly string[];
  readonly distributions: readonly string[];
  readonly distributionTargets?: readonly RebuiltDistributionTarget[];
}

interface Distribution {
  readonly site: string;
  readonly requirement: string;
  readonly python: string | null;
  readonly named: boolean;
}

const SHARED_LIBRARY = /\.(?:so(?:\.\d+)*|dylib|dll|pyd)$/u;

const RECORD_PATH = /^(?:"((?:[^"]|"")*)"|([^,]*))/u;
export const MAX_ORIG_BIN_PROOF_BYTES = 64 * 1024 * 1024;

export class PlatformRefusal extends Error {}

export async function rebuildForeignPython(
  tree: string,
  place: Place,
  python: PythonFor,
): Promise<Rebuilt | null> {
  if (!existsSync(tree)) return null;
  const found = await foreignFiles(tree, place);
  const foreign = found.map(({ path }) => path);
  const owners = await distributionsIn(tree);
  const carried = new Set(
    [...new Bun.Glob("**/lib/python[0-9].*/os.py").scanSync({ cwd: tree, dot: true })].map((os) =>
      basename(dirname(os)).slice("python".length),
    ),
  );
  const minorOf = ({ named, python: own }: Distribution) =>
    named || own === null || carried.has(own) ? own : (place.python ?? own);
  const retargeted = [...new Set(owners.values())].filter((one) => minorOf(one) !== one.python);
  if (foreign.length === 0 && retargeted.length === 0) return null;
  const distributions = new Set<Distribution>(retargeted);
  const prefixes = new Map<string, string[]>();
  const unowned: string[] = [];
  for (const { path, why } of found) {
    const distribution = owners.get(path);
    const prefix = distribution === undefined ? prefixOf(tree, path) : null;
    if (distribution !== undefined) distributions.add(distribution);
    else if (prefix === null) unowned.push(`${path} (${why})`);
    else prefixes.set(prefix, [...(prefixes.get(prefix) ?? []), path]);
  }
  const interpreters = [...prefixes].map(([prefix, files]) => interpreterFor(tree, prefix, files, python));
  const refused = [
    ...unowned.map((entry) =>
      entry.startsWith(`${TOOL_TREE_ENV} (`)
        ? entry
        : `${entry}, which no Python distribution or interpreter in the tree installed`,
    ),
    ...interpreters.flatMap(({ refused: why }) => why),
    ...foreign.flatMap((path) => {
      const owner = owners.get(path);
      if (owner === undefined) return [];
      return inFolder(path, owner)
        ? []
        : [
            `${path}, a compiled program of ${owner.requirement} outside its package folders, which a reinstall does not put back`,
          ];
    }),
    ...[...distributions].flatMap(({ requirement, python: version }) =>
      version === null ? [`${requirement}, whose Python version neither its folder nor its wheel names`] : [],
    ),
  ];
  if (refused.length > 0) throw refusal(place, refused);
  const stage = mkdtempSync(join(tmpdir(), "ana-foreign-python-"));
  try {
    const staged = [...distributions].map((one, index) => {
      const into = join(stage, String(index));
      return { one, into, why: python.install(into, one.requirement, minorOf(one) ?? "") };
    });
    const missing = staged.flatMap(({ one, why }) =>
      why === null ? [] : [`no build of ${one.requirement} (${why})`],
    );
    if (missing.length > 0) throw refusal(place, missing);
    for (const one of interpreters) one.apply();
    for (const { one, into } of staged) {
      for (const [path, owner] of owners) {
        if (owner === one && inFolder(path, one)) rmSync(join(tree, path), { force: true });
      }
      cpSync(into, join(tree, one.site), {
        recursive: true,
        verbatimSymlinks: true,
        filter: (from) => from !== join(into, "bin"),
      });
    }
    await foreignPrograms(tree, place);
    const distributionTargets = staged
      .map(({ one }) => ({
        requirement: one.requirement,
        python: minorOf(one) ?? "",
        site: one.site,
      }))
      .toSorted((a, b) => a.site.localeCompare(b.site) || a.requirement.localeCompare(b.requirement));
    return {
      interpreters: interpreters.map(({ named }) => named),
      distributions: [...new Set(staged.map(({ one }) => one.requirement))].toSorted(),
      ...(distributionTargets.length > 0 ? { distributionTargets } : {}),
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function inFolder(path: string, { site }: Distribution) {
  const inside = relative(site, path);
  return !inside.startsWith("../") && !inside.startsWith("bin/");
}

export async function packageFolders(tree: string) {
  const folders = new Map<string, Set<string>>();
  for (const { site, python } of new Set((await distributionsIn(tree)).values())) {
    const minors = folders.get(site) ?? new Set<string>();
    if (python !== null) minors.add(python);
    folders.set(site, minors);
  }
  return [...folders]
    .map(([site, minors]) => ({ site, pythons: [...minors].toSorted() }))
    .toSorted((a, b) => a.site.localeCompare(b.site));
}

async function distributionsIn(tree: string): Promise<Map<string, Distribution>> {
  const owners = new Map<string, Distribution>();
  for await (const record of new Bun.Glob("**/*.dist-info/RECORD").scan({ cwd: tree, dot: true })) {
    const info = dirname(record);
    const site = dirname(info);
    const folder = basename(info, ".dist-info");
    const cut = folder.lastIndexOf("-");
    const wheel = existsSync(join(tree, info, "WHEEL"))
      ? readFileSync(join(tree, info, "WHEEL"), "utf8")
      : "";
    const named = /python(\d)\.(\d+)/u.exec(site);
    const [, major, minor] = named ?? /^Tag: cp(\d)(\d+)-/mu.exec(wheel) ?? [];
    const distribution = {
      site,
      requirement: `${folder.slice(0, cut)}==${folder.slice(cut + 1)}`,
      python: major === undefined || minor === undefined ? null : `${major}.${minor}`,
      named: named !== null,
    };
    for (const row of readFileSync(join(tree, record), "utf8").split("\n")) {
      const [, quoted, plain] = RECORD_PATH.exec(row) ?? [];
      const listed = quoted?.replaceAll('""', '"') ?? plain ?? "";
      if (listed !== "") owners.set(normalize(join(site, listed)), distribution);
    }
  }
  return owners;
}

function prefixOf(tree: string, path: string): string | null {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    if (libraryOf(join(tree, dir)) !== null || venvOf(join(tree, dir)) !== null) return dir;
    if (dir === "." || dir === "/") return null;
  }
}

function venvOf(prefix: string): string | null {
  const cfg = join(prefix, "pyvenv.cfg");
  if (!existsSync(cfg)) return null;
  return (
    /^version(?:_info)?\s*=\s*(\d+\.\d+(?:\.\d+)?)(?![0-9])/mu.exec(readFileSync(cfg, "utf8"))?.[1] ?? null
  );
}

function libraryOf(prefix: string): string | null {
  const [os] = new Bun.Glob("lib/python[0-9].*/os.py").scanSync({ cwd: prefix });
  return os === undefined ? null : basename(dirname(os));
}

function interpreterFor(tree: string, prefix: string, files: readonly string[], python: PythonFor) {
  const at = join(tree, prefix);
  const lib = libraryOf(at);
  const venv = lib === null ? venvOf(at) : null;
  const library = lib ?? `python${(venv ?? "").split(".").slice(0, 2).join(".")}`;
  const header = join(at, "include", library, "patchlevel.h");
  const patch = existsSync(header)
    ? /PY_VERSION\s+"([^"]+)"/u.exec(readFileSync(header, "utf8"))?.[1]
    : undefined;
  const version = patch ?? venv ?? library.slice("python".length);
  const named = `${prefix} (CPython ${version})`;
  const host = python.interpreter(version);
  if (host === null) {
    return {
      named,
      refused: [`${named}, as uv installs no CPython ${version} built for it`],
      apply: () => undefined,
    };
  }
  const modules = `${join(prefix, "lib", library)}/`;
  const own = (file: string) =>
    SHARED_LIBRARY.test(file) && (!file.startsWith(modules) || file.startsWith(`${modules}lib-dynload/`));
  const standIns = files.map((file) => {
    const executable = join(host, "bin", basename(file));
    return { file, from: existsSync(executable) ? executable : null };
  });
  const lacking = standIns.filter(({ file, from }) => from === null && !own(file)).map(({ file }) => file);
  const oversized = standIns
    .filter(({ file, from }) => {
      if (from === null) return false;
      const st = lstatSync(join(tree, file), { throwIfNoEntry: false });
      return st !== undefined && !st.isSymbolicLink() && st.isFile() && st.size > MAX_ORIG_BIN_PROOF_BYTES;
    })
    .map(({ file }) => file);
  const apply = () => {
    for (const { file } of standIns) rmSync(join(tree, file));
    if (venv !== null) rmSync(join(at, "pyvenv.cfg"));
    const theirs = join(host, "lib", library, "site-packages");
    cpSync(join(host, "lib"), join(at, "lib"), {
      recursive: true,
      force: false,
      verbatimSymlinks: true,
      filter: (from) => from !== theirs,
    });
    for (const { file, from } of standIns) {
      if (from !== null) copyFileSync(from, join(tree, file));
    }
  };
  return {
    named,
    refused: [
      ...lacking.map(
        (file) => `${file}, a program of ${named} that this machine's CPython has no file named for`,
      ),
      ...oversized.map((file) => `${file}, a binary of ${named} exceeding the 64 MiB transform-proof limit`),
    ],
    apply,
  };
}

function refusal(place: Place, reasons: readonly string[]): PlatformRefusal {
  const shown = reasons.slice(0, 5).join("; ");
  return new PlatformRefusal(
    `the harness's programs cannot be made to run on ${place.name}: ${shown}${reasons.length > 5 ? `; and ${String(reasons.length - 5)} more` : ""}`,
  );
}

export function uvPython(place: Place): PythonFor {
  const uv = hostTool("uv");
  const arch = place.machine === AARCH64 ? "aarch64" : "x86_64";
  const platform = `${arch}-${place.mac ? "apple-darwin" : "unknown-linux-gnu"}`;
  const store = join(pinnedPythonDir(homedir()), "..", "versions");
  return {
    interpreter: (version) => {
      const key = `cpython-${version}-${place.mac ? "macos" : "linux"}-${arch}-${place.mac ? "none" : "gnu"}`;
      const { exitCode } = runSync([uv, "--no-config", "python", "install", "--no-bin", key], {
        env: { ...runtimeProcess.env, UV_PYTHON_INSTALL_DIR: store },
      });
      const prefix = join(store, key);
      return exitCode === 0 && libraryOf(prefix) !== null ? prefix : null;
    },
    install: (target, requirement, version) => {
      const { exitCode, stderr } = runSync([
        uv,
        "--no-config",
        "pip",
        "install",
        "--quiet",
        "--no-deps",
        "--only-binary",
        ":all:",
        "--target",
        target,
        "--python-version",
        version,
        "--python-platform",
        platform,
        requirement,
      ]);
      const said = decodeOutput(stderr).trim();
      if (exitCode === 0) return null;
      return said === "" ? `uv exited ${String(exitCode)}` : (said.split("\n").at(-1) ?? said);
    },
  };
}
