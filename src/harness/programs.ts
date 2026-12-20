import {
  AGENT_DIR,
  BYTECODE,
  CODING_TOOLS,
  CORRECTNESS_MODEL_DIR,
  GUIDE_FILE,
  TOOL_TREE_DIR,
  TOOLS_SPEC_FILE,
} from "../meta/bundle-layout.ts";
import { entryContent, pathsUnder, stampOf, statEntries, type treeContent } from "../meta/digest.ts";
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
import { asRecord, isBoolean, isString, type JsonObject, type JsonValue } from "../meta/json-shape.ts";
import { keysIf } from "../meta/optional-key.ts";
import { dirname, join, relative, resolve } from "../meta/path.ts";
import { compareCodeUnits } from "../meta/stable-json.ts";
import { nonblankLines, plural } from "../meta/text.ts";
import { toolchainSearchDirs, toolTreeEnv } from "../sandbox/isolation.ts";
import type { ProgramTool } from "../tools/coding.ts";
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

const RACY_MS = 2000;
const TREES = new Map<string, { stamp: string; content: ReturnType<typeof treeContent> }>();
const PARAMETER_TYPES = new Map<string, JsonObject>([
  ["string", { type: "string" }],
  ["number", { type: "number" }],
  ["integer", { type: "integer" }],
  ["boolean", { type: "boolean" }],
  ["string[]", { type: "array", items: { type: "string" } }],
]);
const IDENTIFIER = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u;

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

function executableIn(toolTree: string | null, path: string): string | null {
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
    ...preferred.filter((d): d is string => d != null && d !== "" && d !== exclude),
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

function programTools(declared: readonly JsonValue[], tree: string | null): ProgramTool[] {
  const names = new Set<string>([
    ...CODING_TOOLS,
    "ana-tool",
    "submit",
    "web_search",
    "WebSearch",
    "before_submit",
  ]);
  return declared.map((entry) => {
    const { name, description, parameters } = asRecord(entry) ?? {};
    if (
      !isString(name) ||
      !IDENTIFIER.test(name) ||
      names.has(name) ||
      Object.hasOwn(Object.prototype, name)
    ) {
      throw new Error(
        `${TOOLS_SPEC_FILE} needs distinct tool names matching ${IDENTIFIER.source} without replacing built-ins`,
      );
    }
    names.add(name);
    const fields = asRecord(parameters);
    if (!isString(description) || description.trim() === "" || fields === null) {
      throw new Error(`${TOOLS_SPEC_FILE} needs a description and parameters for ${name}`);
    }
    if (executableIn(tree, `bin/${name}`) === null)
      throw new Error(`${TOOLS_SPEC_FILE} needs an executable at ${TOOL_TREE_DIR}/bin/${name}`);
    const keys = Object.keys(fields).toSorted(compareCodeUnits);
    const properties = keys.map((field) => {
      const kind = fields[field];
      const parameter = asRecord(kind);
      const type = parameter?.type ?? kind;
      const schema = isString(type) ? PARAMETER_TYPES.get(type) : undefined;
      if (!IDENTIFIER.test(field) || Object.hasOwn(Object.prototype, field) || schema === undefined) {
        throw new Error(`${TOOLS_SPEC_FILE} has an invalid parameter ${field} for ${name}`);
      }
      if (parameter === null) return [field, schema] as const;
      const { description: help, optional = false } = parameter;
      if (!isString(help) || help.trim() === "" || !isBoolean(optional)) {
        throw new Error(
          `${TOOLS_SPEC_FILE} has an invalid description or optional flag for ${name}.${field}`,
        );
      }
      const choices = parameter.enum;
      if (
        choices !== undefined &&
        (type !== "string" ||
          !Array.isArray(choices) ||
          choices.length === 0 ||
          !choices.every(isString) ||
          new Set(choices).size !== choices.length)
      ) {
        throw new Error(`${TOOLS_SPEC_FILE} needs distinct string choices for ${name}.${field}`);
      }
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
  const tree = existsSync(toolchain) ? keptTreeContent(toolchain) : null;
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
  const read = portableGuide(snapshot.guide ?? "");
  return {
    guide: read.trim() === "" ? null : read,
    presets,
    tools: programTools(declared, toolTree),
    toolTree,
    digest: harnessDigestFromSnapshot(snapshot),
  };
}

const isRacy = (stat: NonNullable<ReturnType<typeof lstatSync>>, now = Date.now()): boolean =>
  Math.abs(now - Number(stat.ctimeMs)) < RACY_MS;

const entriesContent = (entries: ReturnType<typeof statEntries>) =>
  entries.filter(({ path }) => !BYTECODE.test(path)).map(entryContent);

export function sourceTreeContent(toolTree: string) {
  return entriesContent(statEntries(realpathSync(toolTree)));
}

function keptTreeContent(toolTree: string) {
  const real = realpathSync(toolTree);
  const entries = statEntries(real);
  const stamp = stampOf(entries);
  const now = Date.now();
  const racy = entries.some(({ stat }) => isRacy(stat, now));
  const kept = racy ? undefined : TREES.get(real);
  if (kept?.stamp === stamp) return kept.content;
  const content = entriesContent(entries);
  if (!racy) TREES.set(real, { stamp, content });
  return content;
}
