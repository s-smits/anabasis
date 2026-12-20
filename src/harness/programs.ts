import {
  AGENT_DIR,
  BYTECODE,
  CORRECTNESS_MODEL_DIR,
  GUIDE_FILE,
  TOOL_TREE_DIR,
} from "../meta/bundle-layout.ts";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readHeadSync,
  realpathSync,
  statSync,
} from "../meta/filesystem.ts";
import { containsPath } from "../meta/path-containment.ts";
import { dirname, join, relative } from "../meta/path.ts";
import { compareCodeUnits } from "../meta/stable-json.ts";
import { nonblankLines, plural } from "../meta/text.ts";
import { toolchainSearchDirs, toolTreeEnv } from "../sandbox/isolation.ts";
import { isBinPath, isLibraryPath, ownFiles } from "./files.ts";
import { pathsUnder } from "../meta/digest.ts";
import type { Harness } from "./open.ts";

const HEAD_BYTES = 4096;
const NUL = String.fromCodePoint(0);
const SHEBANG = /^#!.*\n?/u;
const OPENING = /^\s*(?:((?:[ \t]*(?:#|\/\/).*\n?)+)|"""([\s\S]*?)"""|'''([\s\S]*?)'''|\/\*([\s\S]*?)\*\/)/u;
const MARK = /^[ \t]*(?:#|\/\/|\*) ?/u;
const GUIDE_PATH = `${AGENT_DIR}${GUIDE_FILE}`;
const MAX_NAMED_PROGRAMS = 8;
const DIGEST_DIR = /^[0-9a-f]{64}$/u;
const SKIP_LIB_DIR = /^(?:node_modules|\.?venv|vendor|include|__pycache__)$/u;

export interface HarnessCapabilities {
  readonly toolCli?: boolean;
  readonly editable?: boolean;
  readonly programs: readonly string[];
  readonly libraries: readonly string[];
  readonly envScript: boolean;
  readonly docs: readonly string[];
  readonly hook: boolean;
  readonly hasBuild?: boolean;
}

export interface HarnessInventory {
  readonly programs: readonly string[];
  readonly binLines: number;
  readonly libFiles: number;
  readonly libLines: number;
  readonly hook: boolean;
  readonly docs: readonly string[];
  readonly docBytes: number;
  readonly guideLines: number | null;
  readonly guideBytes: number;
  readonly treeFiles: number;
  readonly treeBytes: number;
  readonly linked: boolean;
}

function canRun(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function programsAt(toolTree: string | null, toolBuild: string | null = null) {
  const found = new Map<string, string>();
  for (const dir of toolchainSearchDirs(toolTree, toolBuild)) {
    for (const name of readdirSync(dir).toSorted(compareCodeUnits)) {
      const path = join(dir, name);
      if (!found.has(name) && canRun(path)) found.set(name, path);
    }
  }
  return found;
}

export const installedPrograms = (toolTree: string | null, toolBuild: string | null = null): string[] => [
  ...programsAt(toolTree, toolBuild).keys(),
];

export const beforeSubmitHook = (toolTree: string | null): string | null =>
  executableIn(toolTree, "hooks/before_submit");

export function executableIn(toolTree: string | null, path: string): string | null {
  if (toolTree === null) return null;
  const candidate = join(toolTree, path);
  try {
    const real = realpathSync(candidate);
    return containsPath(real, realpathSync(toolTree)) && canRun(real) ? candidate : null;
  } catch {
    return null;
  }
}

export function installedDocs(
  toolTree: string | null,
): { readonly name: string; readonly path: string; readonly bytes: number }[] {
  if (toolTree === null) return [];
  const docsDir = join(toolTree, "docs");
  let [treeReal, docsReal] = ["", ""];
  try {
    [treeReal, docsReal] = [realpathSync(toolTree), realpathSync(docsDir)];
    if (!containsPath(docsReal, treeReal) || !statSync(docsReal).isDirectory()) return [];
  } catch {
    return [];
  }
  const found: { readonly name: string; readonly path: string; readonly bytes: number }[] = [];
  const walk = (dir: string, depth: number): void => {
    for (const name of readdirSync(dir).toSorted(compareCodeUnits)) {
      if (name.startsWith(".")) continue;
      const full = join(dir, name);
      try {
        const real = realpathSync(full);
        if (!containsPath(real, treeReal)) continue;
        const stat = statSync(real);
        if (stat.isFile()) {
          const rel = relative(docsReal, full);
          found.push({ name: rel, path: join(docsDir, rel), bytes: stat.size });
        } else if (stat.isDirectory() && depth < 2) walk(full, depth + 1);
      } catch {
        // Ignore broken symlinks or unreadable entries inside docs/.
      }
    }
  };
  walk(docsReal, 0);
  return found;
}

function accountAt(at: string, tree: string): string | null {
  try {
    const real = realpathSync(at);
    if (
      !statSync(real).isFile() ||
      !containsPath(real, tree) ||
      real.slice(tree.length).includes(`/${CORRECTNESS_MODEL_DIR}`)
    ) {
      return null;
    }
    const head = readHeadSync(real, HEAD_BYTES).toString("utf8");
    const said =
      (head.includes(NUL) ? null : OPENING.exec(head.replace(SHEBANG, "")))
        ?.slice(1)
        .find((p) => p !== undefined) ?? "";
    const text = said
      .split("\n")
      .map((l) => l.replace(MARK, ""))
      .join("\n")
      .trim();
    return text === "" ? null : text;
  } catch {
    return null;
  }
}

export function programsOf(toolTree: string | null) {
  const found = programsAt(toolTree);
  if (toolTree === null || found.size === 0) return [];
  const tree = realpathSync(toolTree);
  const dirs = new Map<string, readonly string[]>();
  const files = new Map<string, readonly string[]>();
  const list = (dir: string, kind: "dirs" | "files") => {
    const cache = kind === "dirs" ? dirs : files;
    const hit = cache.get(dir);
    if (hit !== undefined) return hit;
    let names: string[];
    try {
      const entries = readdirSync(dir);
      names =
        kind === "dirs"
          ? entries
              .filter((e) => !e.startsWith(".") && !SKIP_LIB_DIR.test(e) && isLibraryPath(`${e}/x`))
              .toSorted((a, b) => (a === "lib" ? -1 : b === "lib" ? 1 : compareCodeUnits(a, b)))
          : entries.toSorted(compareCodeUnits);
    } catch {
      names = kind === "dirs" ? ["lib"] : [];
    }
    cache.set(dir, names);
    return names;
  };
  return [...found].map(([name, at]) => {
    let account = accountAt(at, tree);
    if (account !== null) return { name, at, account };
    const parent = dirname(dirname(at));
    for (const dir of list(parent, "dirs")) {
      const beside = list(join(parent, dir), "files").find((f) =>
        f.replaceAll("_", "-").startsWith(`${name}.`),
      );
      if (beside !== undefined) account = accountAt(join(parent, dir, beside), tree);
      if (account !== null) break;
    }
    return { name, at, account };
  });
}

export function harnessCapabilities(
  stateDir: string,
  { toolTree, tools, presets }: Pick<Harness, "toolTree" | "tools" | "presets">,
  toolBuild: string | null = null,
): HarnessCapabilities {
  if (toolTree === null || !existsSync(toolTree)) {
    return { programs: [], libraries: [], envScript: false, docs: [], hook: false };
  }
  const bash = presets.includes("bash");
  const own = bash ? installedPrograms(toolTree) : [];
  return {
    editable:
      (bash || presets.includes("edit") || presets.includes("write")) && (tools.length > 0 || own.length > 0),
    toolCli: bash && tools.length > 0,
    programs: bash && toolBuild !== null ? installedPrograms(toolTree, toolBuild) : own,
    libraries: bash || presets.includes("read") ? ownFiles(stateDir).paths.filter(isLibraryPath) : [],
    envScript: toolTreeEnv(toolTree) !== undefined,
    docs: installedDocs(toolTree).map(({ name }) => name),
    hook: beforeSubmitHook(toolTree) !== null,
    ...(toolBuild === null ? {} : { hasBuild: true }),
  };
}

export function harnessInventory(stateDir: string): HarnessInventory | null {
  let root: string;
  try {
    root = realpathSync(stateDir);
    if (!statSync(root).isDirectory()) return null;
  } catch {
    return null;
  }
  let [guideLines, guideBytes]: [number | null, number] = [null, 0];
  try {
    const real = realpathSync(join(stateDir, GUIDE_PATH));
    const stat = containsPath(real, root) ? statSync(real) : null;
    if (stat?.isFile() === true)
      [guideLines, guideBytes] = [nonblankLines(readFileSync(real, "utf8")), stat.size];
  } catch {
    // Missing or unreadable guide file leaves guideLines null.
  }
  const tree = join(stateDir, TOOL_TREE_DIR);
  const treeStat = lstatSync(tree, { throwIfNoEntry: false });
  const linked = treeStat?.isSymbolicLink() === true;
  const realTree = treeStat !== undefined && existsSync(tree) ? realpathSync(tree) : null;
  const empty: HarnessInventory = {
    programs: [],
    binLines: 0,
    libFiles: 0,
    libLines: 0,
    hook: false,
    docs: [],
    docBytes: 0,
    guideLines,
    guideBytes,
    treeFiles: 0,
    treeBytes: 0,
    linked,
  };
  if (realTree === null || statSync(realTree, { throwIfNoEntry: false })?.isDirectory() !== true)
    return empty;
  const docEntries = installedDocs(tree);
  const { root: ownRoot, paths: ownPaths } = ownFiles(stateDir);
  let [binLines, libFiles, libLines, treeFiles, treeBytes] = [0, 0, 0, 0, 0];
  const textLines = (full: string) =>
    readHeadSync(full, HEAD_BYTES).includes(0) ? 0 : nonblankLines(readFileSync(full, "utf8"));
  for (const rel of ownPaths) {
    const full = join(ownRoot, rel);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) continue;
    if (isBinPath(rel)) binLines += textLines(full);
    else if (isLibraryPath(rel)) {
      libFiles += 1;
      libLines += textLines(full);
    }
  }
  for (const rel of pathsUnder(realTree)) {
    if (BYTECODE.test(rel)) continue;
    const stat = lstatSync(join(realTree, rel), { throwIfNoEntry: false });
    if (stat?.isFile() === true) {
      treeFiles += 1;
      treeBytes += stat.size;
    }
  }
  return {
    ...empty,
    programs: installedPrograms(tree),
    binLines,
    libFiles,
    libLines,
    hook: beforeSubmitHook(realTree) !== null,
    docs: docEntries.map(({ name }) => name),
    docBytes: docEntries.reduce((sum, { bytes }) => sum + bytes, 0),
    treeFiles,
    treeBytes,
  };
}

export function latestHarnessInventory(
  statesDir: string,
  preferred: readonly (string | null | undefined)[] = [],
  exclude: string | null = null,
): { readonly digest: string; readonly inventory: HarnessInventory } | null {
  const candidates = [
    ...preferred.filter((d): d is string => d !== null && d !== undefined && d !== "" && d !== exclude),
    ...(existsSync(statesDir)
      ? readdirSync(statesDir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && DIGEST_DIR.test(e.name) && e.name !== exclude)
          .map((e) => ({
            name: e.name,
            mtime: statSync(join(statesDir, e.name), { throwIfNoEntry: false })?.mtimeMs ?? 0,
          }))
          .toSorted((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name))
          .map((e) => e.name)
      : []),
  ];
  for (const digest of candidates) {
    const inventory = harnessInventory(join(statesDir, digest));
    if (inventory !== null) return { digest, inventory };
  }
  return null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatHarnessInventory(inv: HarnessInventory): string {
  const shown = inv.programs.slice(0, MAX_NAMED_PROGRAMS);
  const extra = inv.programs.length > shown.length ? `, +${String(inv.programs.length - shown.length)}` : "";
  const names = shown.length === 0 ? "" : `: ${shown.join(", ")}${extra}`;
  return [
    `${plural(inv.programs.length, "program")}${inv.binLines > 0 || names !== "" ? ` (${String(inv.binLines)}L${names})` : ""}`,
    ...(inv.libFiles > 0 ? [`${String(inv.libFiles)} lib (${String(inv.libLines)}L)`] : []),
    ...(inv.hook ? ["hook"] : []),
    ...(inv.docs.length > 0 ? [`${plural(inv.docs.length, "doc")} (${formatBytes(inv.docBytes)})`] : []),
    inv.guideLines === null
      ? "guide none"
      : `guide ${String(inv.guideLines)}L (${formatBytes(inv.guideBytes)})`,
  ].join(" · ");
}
