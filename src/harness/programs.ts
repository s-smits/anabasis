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

interface Program {
  readonly name: string;
  readonly at: string;
  readonly account: string | null;
}

interface HarnessDoc {
  readonly name: string;
  readonly path: string;
  readonly bytes: number;
}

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

export function installedPrograms(toolTree: string | null, toolBuild: string | null = null): string[] {
  return [...programsAt(toolTree, toolBuild).keys()];
}

export function beforeSubmitHook(toolTree: string | null): string | null {
  return executableIn(toolTree, "hooks/before_submit");
}

export function executableIn(toolTree: string | null, path: string): string | null {
  if (toolTree === null) return null;
  const candidate = join(toolTree, path);
  try {
    const treeReal = realpathSync(toolTree);
    const real = realpathSync(candidate);
    return containsPath(real, treeReal) && canRun(real) ? candidate : null;
  } catch {
    return null;
  }
}

export function installedDocs(toolTree: string | null): HarnessDoc[] {
  if (toolTree === null) return [];
  const docsDir = join(toolTree, "docs");
  let treeReal: string;
  let docsReal: string;
  try {
    treeReal = realpathSync(toolTree);
    docsReal = realpathSync(docsDir);
    if (!containsPath(docsReal, treeReal) || !statSync(docsReal).isDirectory()) return [];
  } catch {
    return [];
  }
  const found: HarnessDoc[] = [];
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
        } else if (stat.isDirectory() && depth < 2) {
          walk(full, depth + 1);
        }
      } catch {
        continue;
      }
    }
  };
  walk(docsReal, 0);
  return found;
}

function accountAt(at: string, tree: string): string | null {
  try {
    const real = realpathSync(at);
    const closed = real.slice(tree.length).includes(`/${CORRECTNESS_MODEL_DIR}`);
    if (!statSync(real).isFile() || !containsPath(real, tree) || closed) return null;
    const head = readHeadSync(real, HEAD_BYTES).toString("utf8");
    const opening = head.includes(NUL) ? null : OPENING.exec(head.replace(SHEBANG, ""));
    const said = opening?.slice(1).find((part) => part !== undefined) ?? "";
    const text = said
      .split("\n")
      .map((line) => line.replace(MARK, ""))
      .join("\n")
      .trim();
    return text === "" ? null : text;
  } catch {
    return null;
  }
}

const SKIP_LIB_DIR = /^(?:node_modules|\.?venv|vendor|include|__pycache__)$/u;

export function programsOf(toolTree: string | null): Program[] {
  const found = programsAt(toolTree);
  if (toolTree === null || found.size === 0) return [];
  const tree = realpathSync(toolTree);
  const directories = new Map<string, readonly string[]>();
  const files = new Map<string, readonly string[]>();
  const listing = (dir: string, kind: "dirs" | "files") => {
    const cache = kind === "dirs" ? directories : files;
    const cached = cache.get(dir);
    if (cached !== undefined) return cached;
    let names: string[];
    try {
      const entries = readdirSync(dir);
      names =
        kind === "dirs"
          ? entries
              .filter(
                (entry) => !entry.startsWith(".") && !SKIP_LIB_DIR.test(entry) && isLibraryPath(`${entry}/x`),
              )
              .toSorted((a, b) => (a === "lib" ? -1 : b === "lib" ? 1 : compareCodeUnits(a, b)))
          : entries.toSorted(compareCodeUnits);
    } catch {
      names = kind === "dirs" ? ["lib"] : [];
    }
    cache.set(dir, names);
    return names;
  };
  return [...found].map(([name, at]) => {
    const parent = dirname(dirname(at));
    let account = accountAt(at, tree);
    if (account !== null) return { name, at, account };
    for (const dir of listing(parent, "dirs")) {
      const lib = join(parent, dir);
      const beside = listing(lib, "files").find((file) => file.replaceAll("_", "-").startsWith(`${name}.`));
      if (beside !== undefined) account = accountAt(join(lib, beside), tree);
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
    libraries: tools.length === 0 ? ownFiles(stateDir).paths.filter(isLibraryPath) : [],
    envScript: toolTreeEnv(toolTree) !== undefined,
    docs: installedDocs(toolTree).map(({ name }) => name),
    hook: beforeSubmitHook(toolTree) !== null,
    ...(toolBuild === null ? {} : { hasBuild: true }),
  };
}

function textLines(full: string): number {
  const head = readHeadSync(full, HEAD_BYTES);
  if (head.includes(0)) return 0;
  return nonblankLines(readFileSync(full, "utf8"));
}

function guideSummary(stateDir: string, root: string): { guideLines: number | null; guideBytes: number } {
  const file = join(stateDir, GUIDE_PATH);
  try {
    const real = realpathSync(file);
    if (!containsPath(real, root)) return { guideLines: null, guideBytes: 0 };
    const stat = statSync(real);
    if (!stat.isFile()) return { guideLines: null, guideBytes: 0 };
    return { guideLines: nonblankLines(readFileSync(real, "utf8")), guideBytes: stat.size };
  } catch {
    return { guideLines: null, guideBytes: 0 };
  }
}

export function harnessInventory(stateDir: string): HarnessInventory | null {
  let root: string;
  try {
    root = realpathSync(stateDir);
    if (!statSync(root).isDirectory()) return null;
  } catch {
    return null;
  }
  const { guideLines, guideBytes } = guideSummary(stateDir, root);
  const tree = join(stateDir, TOOL_TREE_DIR);
  const treeStat = lstatSync(tree, { throwIfNoEntry: false });
  const linked = treeStat?.isSymbolicLink() === true;
  const realTree = treeStat !== undefined && existsSync(tree) ? realpathSync(tree) : null;
  if (realTree === null || statSync(realTree, { throwIfNoEntry: false })?.isDirectory() !== true) {
    return {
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
  }
  const programs = installedPrograms(tree);
  const hook = beforeSubmitHook(realTree) !== null;
  const docEntries = installedDocs(tree);
  const { root: ownRoot, paths: ownPaths } = ownFiles(stateDir);
  let [binLines, libFiles, libLines] = [0, 0, 0];
  for (const rel of ownPaths) {
    const full = join(ownRoot, rel);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) continue;
    if (isBinPath(rel)) {
      binLines += textLines(full);
    } else if (isLibraryPath(rel)) {
      libFiles += 1;
      libLines += textLines(full);
    }
  }
  let [treeFiles, treeBytes] = [0, 0];
  for (const rel of pathsUnder(realTree)) {
    if (BYTECODE.test(rel)) continue;
    const stat = lstatSync(join(realTree, rel), { throwIfNoEntry: false });
    if (stat?.isFile() === true) {
      treeFiles += 1;
      treeBytes += stat.size;
    }
  }
  return {
    programs,
    binLines,
    libFiles,
    libLines,
    hook,
    docs: docEntries.map(({ name }) => name),
    docBytes: docEntries.reduce((sum, { bytes }) => sum + bytes, 0),
    guideLines,
    guideBytes,
    treeFiles,
    treeBytes,
    linked,
  };
}

export function latestHarnessInventory(
  statesDir: string,
  preferred: readonly (string | null | undefined)[] = [],
  exclude: string | null = null,
): { readonly digest: string; readonly inventory: HarnessInventory } | null {
  for (const digest of preferred) {
    if (digest === null || digest === undefined || digest === "" || digest === exclude) continue;
    const inv = harnessInventory(join(statesDir, digest));
    if (inv !== null) return { digest, inventory: inv };
  }
  if (!existsSync(statesDir)) return null;
  const dirs = readdirSync(statesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && DIGEST_DIR.test(entry.name) && entry.name !== exclude)
    .map((entry) => ({
      digest: entry.name,
      mtime: statSync(join(statesDir, entry.name), { throwIfNoEntry: false })?.mtimeMs ?? 0,
    }))
    .toSorted((a, b) => b.mtime - a.mtime || a.digest.localeCompare(b.digest));
  for (const { digest } of dirs) {
    const inv = harnessInventory(join(statesDir, digest));
    if (inv !== null) return { digest, inventory: inv };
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
  const parts = [
    `${plural(inv.programs.length, "program")}${inv.binLines > 0 || names !== "" ? ` (${String(inv.binLines)}L${names})` : ""}`,
    ...(inv.libFiles > 0 ? [`${String(inv.libFiles)} lib (${String(inv.libLines)}L)`] : []),
    ...(inv.hook ? ["hook"] : []),
    ...(inv.docs.length > 0 ? [`${plural(inv.docs.length, "doc")} (${formatBytes(inv.docBytes)})`] : []),
    inv.guideLines === null
      ? "guide none"
      : `guide ${String(inv.guideLines)}L (${formatBytes(inv.guideBytes)})`,
  ];
  return parts.join(" · ");
}
