import {
  AGENT_DIR,
  BYTECODE,
  CODING_TOOLS,
  CORRECTNESS_MODEL_DIR,
  GUIDE_FILE,
  TOOL_TREE_DIR,
  TOOLS_SPEC_FILE,
  WITHDRAWN_COMMAND,
  WITHDRAWN_HOOKS,
} from "../meta/bundle-layout.ts";
import { compareCodeUnits, entryContent, statEntries } from "../meta/digest.ts";
import {
  accessSync,
  constants,
  containsPath,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readHeadSync,
  realpathSync,
  statSync,
} from "../meta/filesystem.ts";
import {
  asRecord,
  isBoolean,
  isString,
  type JsonObject,
  type JsonValue,
  keysIf,
  textOf,
} from "../meta/json-shape.ts";
import { basename, dirname, join, relative, resolve } from "../meta/path.ts";
import { hasWholeToken, nonblankLines, plural } from "../meta/text.ts";
import { toolchainSearchDirs, toolTreeEnv } from "../sandbox/isolation.ts";
import type { ProgramTool } from "../tools/answer.ts";
import {
  agentPath,
  DEFAULT_SPEC,
  harnessDigestFromSnapshot,
  type HarnessSnapshot,
  isBinPath,
  isLibraryPath,
  ownFiles,
  portableGuide,
  toolSpec,
} from "./files.ts";

export interface Harness {
  readonly guide: string | null;
  readonly tools: readonly ProgramTool[];
  readonly presets: readonly string[];
  readonly toolTree: string | null;
  readonly digest: string;
}

const PARAMETER_TYPES = new Map<string, JsonObject>([
  ...["string", "number", "integer", "boolean"].map((type): readonly [string, JsonObject] => [
    type,
    { type },
  ]),
  ["string[]", { type: "array", items: { type: "string" } }],
]);
const IDENTIFIER = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u;
const TOOL_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,44}$/u;
const PARAMETER_KEYS = new Set(["type", "description", "optional", "enum"]);

const HEAD_BYTES = 4096;
const DEF_BYTES = 32 * 1024;
const MAX_SUMMARY_CHARS = 110;
const MAX_MODULE_DEFS = 6;
const MAX_SIG_CHARS = 50;
const NUL = String.fromCodePoint(0);
const SHEBANG = /^#!.*\n?/u;
const OPENING = /^\s*(?:((?:[ \t]*(?:#|\/\/).*\n?)+)|"""([\s\S]*?)"""|'''([\s\S]*?)'''|\/\*([\s\S]*?)\*\/)/u;
const MARK = /^[ \t]*(?:#|\/\/|\*) ?/u;
const PUBLIC_DEF = /^def ([A-Za-z][A-Za-z0-9_]*)\(([^)\n]*)\)/gmu;
const BOILERPLATE_HEAD = /^(?:SPDX-License-Identifier:|Copyright\b|-?\*-)/iu;
const GUIDE_PATH = `${AGENT_DIR}${GUIDE_FILE}`;
const MAX_NAMED_PROGRAMS = 8;
const DIGEST_DIR = /^[0-9a-f]{64}$/u;

export interface ProgramSummary {
  readonly name: string;
  readonly summary: string | null;
}

export interface ModuleSummary {
  readonly name: string;
  readonly path: string;
  readonly summary: string | null;
  readonly defs: readonly string[];
}

export interface DirCount {
  readonly dir: string;
  readonly count: number;
}

export interface HarnessCapabilities {
  readonly registered?: boolean;
  readonly editable?: boolean;
  readonly programs: readonly string[];
  readonly libraries: readonly string[];
  readonly envScript: boolean;
  readonly docs: readonly string[];
  readonly hasBuild: boolean;
  readonly programIndex?: readonly ProgramSummary[];
  readonly thirdPartyBins?: readonly DirCount[];
  readonly moduleIndex?: readonly ModuleSummary[];
  readonly otherLibraryDirs?: readonly DirCount[];
}

export interface HarnessInventory {
  readonly programs: readonly string[];
  readonly binLines: number;
  readonly libFiles: number;
  readonly libLines: number;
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

const isFolder = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

const isPythonBin = (dir: string): boolean => {
  try {
    const resolved = realpathSync(dir);
    return existsSync(join(dirname(resolved), "pyvenv.cfg")) || existsSync(join(resolved, "python3"));
  } catch {
    return false;
  }
};

function programsAt(toolTree: string | null, toolBuild: string | null = null) {
  const found = new Map<string, string>();
  const dirs = [
    ...(toolTree === null ? [] : toolchainSearchDirs(toolTree)),
    ...(toolBuild === null
      ? []
      : toolchainSearchDirs(null, toolBuild).filter((dir) => isFolder(dir) && !isPythonBin(dir))),
  ];
  for (const dir of dirs) {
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

function containedReal(path: string, root: string): string | null {
  try {
    const real = realpathSync(path);
    return containsPath(real, root) ? real : null;
  } catch {
    return null;
  }
}

function executableIn(toolTree: string | null, path: string): boolean {
  if (toolTree === null) return false;
  try {
    const real = realpathSync(join(toolTree, path));
    return containsPath(real, realpathSync(toolTree)) && canRun(real);
  } catch {
    return false;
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
    if (!containsPath(docsReal, treeReal)) return [];
  } catch {
    return [];
  }
  const found: { readonly name: string; readonly path: string; readonly bytes: number }[] = [];
  const walk = (dir: string, depth: number): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir).toSorted(compareCodeUnits);
    } catch {
      return;
    }
    for (const name of entries) {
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
    const real = containedReal(at, tree);
    if (real === null || real.slice(tree.length).includes(`/${CORRECTNESS_MODEL_DIR}`)) return null;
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

export function programsOf(stateDir: string) {
  const { root, paths } = ownFiles(stateDir);
  const library = paths.filter(isLibraryPath);
  return [...programsAt(join(stateDir, TOOL_TREE_DIR))].map(([name, at]) => {
    const beside = library.filter((path) => basename(path).replaceAll("_", "-").startsWith(`${name}.`));
    for (const path of [at, ...beside.map((file) => join(root, file))]) {
      const account = accountAt(path, root);
      if (account !== null) return { name, at, account };
    }
    return { name, at, account: null };
  });
}

export function firstSummaryLine(account: string | null): string | null {
  if (account === null) return null;
  const line = account
    .split("\n")
    .map((each) => each.trim())
    .find((each) => each !== "" && !BOILERPLATE_HEAD.test(each));
  if (line === undefined) return null;
  return line.length <= MAX_SUMMARY_CHARS ? line : `${line.slice(0, MAX_SUMMARY_CHARS - 3).trimEnd()}...`;
}

function publicPythonDefs(at: string, root: string): string[] {
  try {
    const real = containedReal(at, root);
    if (real === null || real.slice(root.length).includes(`/${CORRECTNESS_MODEL_DIR}`)) return [];
    const text = readHeadSync(real, DEF_BYTES).toString("utf8");
    if (text.includes(NUL)) return [];
    const found: string[] = [];
    for (const match of text.matchAll(PUBLIC_DEF)) {
      const [name = "", rawArgs = ""] = [match[1], match[2]];
      const args = rawArgs.replaceAll(/\s+/gu, " ").trim();
      const full = `${name}(${args})`;
      found.push(full.length <= MAX_SIG_CHARS ? full : `${name}(...)`);
      if (found.length >= MAX_MODULE_DEFS) break;
    }
    return found;
  } catch {
    return [];
  }
}

function moduleNameFor(libraryPath: string): string | null {
  if (!libraryPath.endsWith(".py")) return null;
  const underLib = libraryPath.startsWith("lib/") ? libraryPath.slice(4) : null;
  if (underLib === null) return null;
  const stem = underLib.slice(0, -3);
  const parts = stem.split("/");
  const clean = parts.at(-1) === "__init__" ? parts.slice(0, -1) : parts;
  return clean.length > 0 && clean.every((part) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(part))
    ? clean.join(".")
    : null;
}

export function modulesOf(stateDir: string): ModuleSummary[] {
  const { root, paths } = ownFiles(stateDir);
  if (root === "") return [];
  const byName = new Map<string, ModuleSummary>();
  for (const rel of paths.filter(isLibraryPath).toSorted(compareCodeUnits)) {
    const name = moduleNameFor(rel);
    if (name === null) continue;
    const full = join(root, rel);
    const summary = firstSummaryLine(accountAt(full, root));
    const defs = publicPythonDefs(full, root);
    if (rel.endsWith("/__init__.py") && summary === null && defs.length === 0) continue;
    if (!byName.has(name)) byName.set(name, { name, path: rel, summary, defs });
  }
  return [...byName.values()];
}

function groupDirCounts(paths: readonly string[]): DirCount[] {
  return [...Map.groupBy(paths, (rel) => dirname(rel))]
    .map(([dir, files]) => ({ dir: dir === "." ? "." : `${dir}/`, count: files.length }))
    .toSorted((a, b) => compareCodeUnits(a.dir, b.dir));
}

function externalBinsOf(
  toolTree: string,
  toolBuild: string | null,
  exclude: ReadonlySet<string>,
): DirCount[] {
  const rels: string[] = [];
  const treeReal = realpathSync(toolTree);
  const buildReal = toolBuild !== null && existsSync(toolBuild) ? realpathSync(toolBuild) : null;
  for (const [name, full] of programsAt(toolTree, toolBuild)) {
    if (exclude.has(name)) continue;
    const real = containedReal(full, treeReal);
    if (real !== null) {
      rels.push(relative(treeReal, real));
      continue;
    }
    if (buildReal !== null) {
      const built = containedReal(full, buildReal);
      if (built !== null) rels.push(join("$ANA_TOOLCHAIN_BUILD", relative(buildReal, built)));
    }
  }
  return groupDirCounts(rels);
}

export function harnessCapabilities(
  stateDir: string,
  { toolTree, tools, presets }: Pick<Harness, "toolTree" | "tools" | "presets">,
  toolBuild: string | null = null,
): HarnessCapabilities {
  if (toolTree === null || !existsSync(toolTree)) {
    return { programs: [], libraries: [], envScript: false, docs: [], hasBuild: false };
  }
  const bash = presets.includes("bash");
  const canRead = bash || presets.includes("read");
  const own = bash ? installedPrograms(toolTree) : [];
  const allPrograms = bash ? installedPrograms(toolTree, toolBuild) : [];
  const registeredNames = new Set(tools.map(({ name }) => name));
  const ownSet = new Set(
    ownFiles(stateDir)
      .paths.filter(isBinPath)
      .map((path) => basename(path)),
  );
  const ownSummaries = bash
    ? programsOf(stateDir)
        .filter(({ name }) => ownSet.has(name) && !registeredNames.has(name))
        .map(({ name, account }) => ({ name, summary: firstSummaryLine(account) }))
    : [];
  const libraries = canRead ? ownFiles(stateDir).paths.filter(isLibraryPath) : [];
  const moduleIndex = canRead ? modulesOf(stateDir) : [];
  const otherLibs = libraries.filter((rel) => moduleNameFor(rel) === null);
  const thirdPartyBins = bash
    ? externalBinsOf(toolTree, toolBuild, new Set([...ownSet, ...registeredNames]))
    : [];
  const otherLibraryDirs = groupDirCounts(otherLibs);
  return {
    editable:
      (bash || presets.includes("edit") || presets.includes("write")) && tools.length + own.length > 0,
    registered: bash && tools.length > 0,
    programs: allPrograms,
    libraries,
    envScript: toolTreeEnv(toolTree) !== undefined,
    docs: installedDocs(toolTree).map(({ name }) => name),
    hasBuild: toolBuild !== null,
    ...keysIf(allPrograms.length > 0, () => ({ programIndex: ownSummaries })),
    ...keysIf(thirdPartyBins.length > 0, () => ({ thirdPartyBins })),
    ...keysIf(libraries.length > 0, () => ({ moduleIndex })),
    ...keysIf(otherLibraryDirs.length > 0, () => ({ otherLibraryDirs })),
  };
}

function guideSize(stateDir: string): Pick<HarnessInventory, "guideLines" | "guideBytes"> {
  const guide = containedReal(join(stateDir, GUIDE_PATH), realpathSync(stateDir));
  const stat = guide === null ? undefined : statSync(guide);
  return guide !== null && stat?.isFile() === true
    ? { guideLines: nonblankLines(readFileSync(guide, "utf8")), guideBytes: stat.size }
    : { guideLines: null, guideBytes: 0 };
}

function linesOf(files: readonly { readonly full: string }[]): number {
  const texts = files.filter(({ full }) => !readHeadSync(full, HEAD_BYTES).includes(0));
  return nonblankLines(texts.map(({ full }) => readFileSync(full, "utf8")).join("\n"));
}

export function harnessInventory(stateDir: string): HarnessInventory | null {
  if (!isFolder(stateDir)) return null;
  const at = join(stateDir, TOOL_TREE_DIR);
  const tree = isFolder(at) ? realpathSync(at) : null;
  const files = tree === null ? [] : statEntries(tree).filter(({ stat }) => stat.isFile());
  const own = new Set(tree === null ? [] : ownFiles(stateDir).paths);
  const written = files.filter(({ path }) => own.has(path));
  const libraries = written.filter(({ path }) => isLibraryPath(path));
  const kept = files.filter(({ path }) => !BYTECODE.test(path));
  const docs = installedDocs(tree);
  return {
    programs: installedPrograms(tree),
    binLines: linesOf(written.filter(({ path }) => isBinPath(path))),
    libFiles: libraries.length,
    libLines: linesOf(libraries),
    docs: docs.map(({ name }) => name),
    docBytes: docs.reduce((sum, { bytes }) => sum + bytes, 0),
    ...guideSize(stateDir),
    treeFiles: kept.length,
    treeBytes: kept.reduce((sum, { stat }) => sum + stat.size, 0),
    linked: lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink() === true,
  };
}

export function latestHarnessInventory(
  statesDir: string,
  preferred: readonly (string | null | undefined)[] = [],
  exclude: string | null = null,
): { readonly digest: string; readonly inventory: HarnessInventory } | null {
  const candidates = [
    ...preferred.filter((d): d is string => d != null && d !== "" && d !== exclude),
    ...(existsSync(statesDir)
      ? readdirSync(statesDir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && DIGEST_DIR.test(e.name) && e.name !== exclude)
          .map((e) => ({ name: e.name, mtime: statSync(join(statesDir, e.name)).mtimeMs }))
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
    inv.libFiles > 0 && `${String(inv.libFiles)} lib (${String(inv.libLines)}L)`,
    inv.docs.length > 0 && `${plural(inv.docs.length, "doc")} (${formatBytes(inv.docBytes)})`,
    inv.guideLines === null
      ? "guide none"
      : `guide ${String(inv.guideLines)}L (${formatBytes(inv.guideBytes)})`,
  ]
    .filter(isString)
    .join(" · ");
}

function programTools(declared: readonly JsonValue[], tree: string | null): ProgramTool[] {
  const names = new Set<string>([...CODING_TOOLS, "submit", "web_search", "WebSearch", WITHDRAWN_COMMAND]);
  return declared.map((entry) => {
    const { name, description, parameters } = asRecord(entry) ?? {};
    if (
      !isString(name) ||
      !TOOL_NAME.test(name) ||
      name.startsWith("mcp__") ||
      names.has(name) ||
      Object.hasOwn(Object.prototype, name)
    )
      throw new Error(
        `${TOOLS_SPEC_FILE} needs distinct tool names of at most 45 letters, digits, _ or -, that start with a letter, not with mcp__, and replace no built-in: ${textOf(name)}`,
      );
    names.add(name);
    const fields = asRecord(parameters);
    if (!isString(description) || description.trim() === "" || fields === null)
      throw new Error(`${TOOLS_SPEC_FILE} needs a description and parameters for ${name}`);
    if (!executableIn(tree, `bin/${name}`))
      throw new Error(`${TOOLS_SPEC_FILE} needs an executable at ${TOOL_TREE_DIR}/bin/${name}`);
    const keys = Object.keys(fields).toSorted(compareCodeUnits);
    const properties = keys.map((field) => {
      const kind = fields[field];
      const parameter = asRecord(kind);
      const type = parameter?.type ?? kind;
      const schema = isString(type) ? PARAMETER_TYPES.get(type) : undefined;
      if (!IDENTIFIER.test(field) || Object.hasOwn(Object.prototype, field) || schema === undefined)
        throw new Error(`${TOOLS_SPEC_FILE} has an invalid parameter ${field} for ${name}`);
      if (parameter === null) return [field, schema] as const;
      const { description: help, optional, enum: choices } = parameter;
      const unknown = Object.keys(parameter).filter((key) => !PARAMETER_KEYS.has(key));
      if (unknown.length > 0)
        throw new Error(
          `${TOOLS_SPEC_FILE} has unknown keys ${unknown.join(", ")} for ${name}.${field}: use ${[...PARAMETER_KEYS].join(", ")}`,
        );
      if (!isString(help) || help.trim() === "" || !(optional === undefined || isBoolean(optional)))
        throw new Error(
          `${TOOLS_SPEC_FILE} has an invalid description or optional flag for ${name}.${field}`,
        );
      if (
        choices !== undefined &&
        (type !== "string" ||
          !Array.isArray(choices) ||
          choices.length === 0 ||
          !choices.every(isString) ||
          new Set(choices).size !== choices.length)
      )
        throw new Error(`${TOOLS_SPEC_FILE} needs distinct string choices for ${name}.${field}`);
      return [
        field,
        { ...schema, description: help, ...keysIf(choices !== undefined, () => ({ enum: choices })) },
      ] as const;
    });
    const required = keys.filter((key) => asRecord(fields[key])?.optional !== true);
    return {
      name,
      description,
      parameters: {
        type: "object",
        properties: Object.fromEntries(properties),
        ...keysIf(required.length > 0, () => ({ required })),
        additionalProperties: false,
      },
    };
  });
}

async function readHarnessSnapshot(dir: string): Promise<HarnessSnapshot> {
  const guideFile = agentPath(dir, `${AGENT_DIR}${GUIDE_FILE}`);
  const guide = guideFile === null ? null : await Bun.file(guideFile).text();
  const raw = toolSpec(dir);
  const spec = raw === undefined ? DEFAULT_SPEC : raw;
  const toolchain = resolve(dir, TOOL_TREE_DIR);
  const tree = existsSync(toolchain) ? sourceTreeContent(toolchain) : null;
  return { spec, guide, tree };
}

export async function openHarness(dir: string): Promise<Harness> {
  const hasAgent = statSync(join(dir, AGENT_DIR), { throwIfNoEntry: false })?.isDirectory() === true;
  const hasTree = lstatSync(join(dir, TOOL_TREE_DIR), { throwIfNoEntry: false }) !== undefined;
  if (!hasAgent && !hasTree) {
    throw new Error(`${dir} holds neither ${AGENT_DIR} nor ${TOOL_TREE_DIR}`);
  }
  const snapshot = await readHarnessSnapshot(dir);
  const fields = asRecord(snapshot.spec);
  const presets = Array.isArray(fields?.presets) && fields.presets.every(isString) ? fields.presets : null;
  const declared = Array.isArray(fields?.tools) ? fields.tools : null;
  if (presets === null || declared === null) {
    throw new Error(`${TOOLS_SPEC_FILE} needs presets and tools lists`);
  }
  const toolTree = snapshot.tree === null ? null : resolve(dir, TOOL_TREE_DIR);
  const withdrawn = [
    ...WITHDRAWN_HOOKS.filter((path) => executableIn(toolTree, path)),
    ...(hasWholeToken(snapshot.guide ?? "", WITHDRAWN_COMMAND)
      ? [`${WITHDRAWN_COMMAND} in ${GUIDE_FILE}`]
      : []),
  ];
  if (withdrawn.length > 0) {
    throw new Error(
      `${withdrawn.join(" and ")}: no solve runs this any more. Remove it, or use the harness at the commit that built it`,
    );
  }
  const read = portableGuide(snapshot.guide ?? "");
  return {
    guide: read.trim() === "" ? null : read,
    presets,
    tools: programTools(declared, toolTree),
    toolTree,
    digest: harnessDigestFromSnapshot(snapshot),
  };
}

export function entriesContent(entries: ReturnType<typeof statEntries>) {
  return entries.filter(({ path }) => !BYTECODE.test(path)).map(entryContent);
}

export function sourceTreeContent(toolTree: string) {
  return entriesContent(statEntries(realpathSync(toolTree)));
}
