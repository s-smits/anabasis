import {
  AGENT_DIR,
  GUIDE_FILE,
  TOOL_HOST_DIR,
  TOOL_TREE_DIR,
  TOOLS_SPEC_FILE,
} from "../meta/bundle-layout.ts";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "../meta/json-runtime.ts";
import { containsPath } from "../meta/path-containment.ts";
import { asRecord, isString, type JsonValue } from "../meta/json-shape.ts";
import { basename, dirname, join, relative } from "../meta/path.ts";
import { hasWholeToken, nonblankLines } from "../meta/text.ts";
import { toolTreeSearchDirs } from "../sandbox/isolation.ts";
import { portableGuide } from "./starter.ts";

const INSTALLED =
  /(?:^|\/)(?:site-packages|dist-packages|node_modules|\.?venv|vendor|include|__pycache__)(?:\/|$)/u;
const SKIP_DIR = /^(?:node_modules|\.?venv|vendor|include|__pycache__)$/u;
const SITE_DIR = /^(?:site|dist)-packages$/u;
const INTERPRETER_HOME = /\/lib\/python\d[\d.]*\//u;
const PYTHON_LIB = /^python\d[\d.]*$/u;
const METADATA = /\.(?:dist-info|egg-info)$/u;
const PAST_NAME = /(?:-[^/]*)?\.(?:dist-info|egg-info)$/u;
const WHEEL_LIBS = /(?:^|\/)[^/]+\.libs\//u;
const MAX_WRITTEN_BYTES = 256 * 1024;
const GUIDE_PATH = `${AGENT_DIR}${GUIDE_FILE}`;
const HOST_PATH_RE = /(?:\/Users\/|\/home\/|\/opt\/homebrew\/|\/private\/tmp\/|\/var\/folders\/|\.ana\/)/gu;
const HOST_SHEBANG_RE = /^#!\s*\/(?:Users|home|opt\/homebrew|Library)\//u;
export const CAMPAIGN_FILE_RE =
  /public\/(?:task\.json|files\/|resources\/)|\b(?:answer-format\.json|answer\.json|publicInput|INSTRUCTION\.md)\b/gu;
export const PROGRAMS_OF = "programs-of:";
const SHELL_SHEBANG_RE = /^#!\s*(?:\/usr\/bin\/env\s+(?:-\S+\s+)*)?(?:\/[^\s]*\/)?(?:a|ba|da|z|k)?sh\b/u;
const SHELL_HEREDOC_RE = /<<-?\s*['"]?([A-Za-z0-9_.-]+)['"]?[^\n]*\n(?:[\s\S]*?\n)?\t*\1(?=\r?\n|$)/gu;
const SHELL_NOISE_RE = /'[^'\n]*'|"[^"\\\n]*(?:\\.[^"\\\n]*)*"|(?<=^|[\s;&|()])#[^\n]*/gu;
const SHELL_PREFIX_RE =
  /^(?:(?:then|else|elif|do|exec|command|!|env|[A-Za-z_]\w*=\S*|-(?:[uCS]|-unset|-chdir)\s+\S+|-\S+)\s+)*/u;
const PIP_INSTALL_RE =
  /^(?:(?:\S*\/)?uv\s+|(?:\S*\/)?python[\d.]*\s+-m\s+)?(?:\S*\/)?pip[\d.]*\s+install\b(?!.*\s--no-index\b)/u;
const UV_RUN_VALUE_OPT_RE =
  /^(?:-p|--python|-C|--directory|--project|--group|--extra|--only-group|--with-requirements|--with-editable|--index-url|--extra-index-url|--find-links|-f|--cache-dir|--env-file|-m|--module|--from|--resolution|--prerelease)$/u;

export const isBinPath = (rel: string): boolean =>
  rel.startsWith("bin/") || rel.startsWith("shims/") || rel.startsWith("sbin/");

const isShellSource = (path: string, text: string, executable: boolean): boolean =>
  path.endsWith(".sh") ||
  SHELL_SHEBANG_RE.test(text) ||
  (executable && (isBinPath(path) || path === "hooks/before_submit") && !text.startsWith("#!"));

function segmentFetches(raw: string): boolean {
  const line = raw.trim().replace(SHELL_PREFIX_RE, "");
  if (PIP_INSTALL_RE.test(line)) return true;
  const [head = "", sub = "", ...rest] = line.split(/\s+/u);
  const cmd = basename(head);
  if (cmd === "uvx" || (cmd === "uv" && sub === "tool" && rest[0] === "run")) return true;
  if (cmd !== "uv" || sub !== "run") return false;
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i] ?? "";
    if (tok === "--with" || tok.startsWith("--with=") || tok === "-w") return true;
    if (tok === "--" || !tok.startsWith("-")) return false;
    if (UV_RUN_VALUE_OPT_RE.test(tok)) i += 1;
  }
  return false;
}

const hasUnvendoredFetch = (text: string): boolean =>
  text
    .replaceAll(SHELL_HEREDOC_RE, "")
    .replaceAll(/\\\r?\n/gu, " ")
    .replaceAll(SHELL_NOISE_RE, " ")
    .split(/[;\n|&()`]+|\$\(/u)
    .some(segmentFetches);

export const isLibraryPath = (rel: string): boolean =>
  rel.includes("/") &&
  !isBinPath(rel) &&
  !rel.startsWith("docs/") &&
  !rel.startsWith("hooks/") &&
  !rel.startsWith(`${TOOL_HOST_DIR}/`);
const MIN_KEY_LEN = 4;
const WORD_RE = /[\p{L}\p{N}]+/gu;
const TOKEN_RE = /[\p{L}\p{N}_](?:[\p{L}\p{N}_.:-]*[\p{L}\p{N}_])?/gu;
export const QUOTE_WORDS = 6;
const RARE_TASKS = 2;

interface WrittenFile {
  readonly path: string;
  readonly text: string;
  readonly executable: boolean;
}

interface QuotedSpan {
  readonly path: string;
  readonly line: number;
  readonly text: string;
  readonly tasks: readonly string[];
}

interface TaskStrings {
  readonly name: string;
  readonly strings: readonly string[];
}

type MetadataMarks = ReadonlyMap<string, { readonly site: string; readonly name: string }>;

function resolved(path: string): string {
  const kept: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "..") kept.pop();
    else if (segment !== "." && segment !== "") kept.push(segment);
  }
  return kept.join("/");
}

function installedBy(marks: MetadataMarks, recordOf: (path: string) => string | null) {
  const paths = new Set<string>();
  const folders = new Set<string>();
  for (const [meta, { site, name }] of marks) {
    folders.add(meta);
    const record = recordOf(`${meta}RECORD`) ?? recordOf(`${meta}installed-files.txt`);
    if (record === null) {
      const tops = recordOf(`${meta}top_level.txt`)
        ?.split("\n")
        .filter((line) => line.trim() !== "") ?? [name];
      for (const top of tops) {
        folders.add(`${site}${top.trim()}/`);
        paths.add(`${site}${top.trim()}.py`);
      }
      continue;
    }
    const from = meta.endsWith(".egg-info/") ? meta : site;
    for (const line of record.split("\n")) {
      const entry = line.startsWith('"') ? line.slice(1, line.indexOf('"', 1)) : (line.split(",")[0] ?? "");
      if (entry.trim() !== "") paths.add(resolved(`${from}${entry}`));
    }
  }
  return { paths, folders: [...folders] };
}

function filterOwn(
  files: readonly { readonly path: string; readonly bytes: number }[],
  marks: MetadataMarks,
  recordOf: (path: string) => string | null,
): string[] {
  const installed = installedBy(marks, recordOf);
  const homes = [
    ...new Set(files.map(({ path }) => path.slice(0, path.search(INTERPRETER_HOME) + 1))),
  ].filter(Boolean);
  return files
    .filter(
      ({ path, bytes }) =>
        bytes <= MAX_WRITTEN_BYTES &&
        !INSTALLED.test(path) &&
        !homes.some((home) => path.startsWith(home)) &&
        !WHEEL_LIBS.test(path) &&
        !installed.paths.has(path) &&
        !installed.folders.some((folder) => path.startsWith(folder)),
    )
    .map(({ path }) => path);
}

function isInterpreterHome(dir: string): boolean {
  const lib = join(dir, "lib");
  if (!existsSync(lib) || !lstatSync(lib).isDirectory()) return false;
  return readdirSync(lib, { withFileTypes: true }).some(
    (entry) =>
      entry.isDirectory() && PYTHON_LIB.test(entry.name) && readdirSync(join(lib, entry.name)).length > 0,
  );
}

function dirMode(mode: "all" | "site" | "count", name: string, child: string): "all" | "site" | "count" {
  if (mode !== "all") return "count";
  if (SKIP_DIR.test(name) || name.endsWith(".libs") || METADATA.test(name) || isInterpreterHome(child)) {
    return "count";
  }
  return SITE_DIR.test(name) ? "site" : "all";
}

function walkTree(state: string, scope: "full" | "own") {
  const tree = join(state, TOOL_TREE_DIR);
  const empty: string[] = [];
  if (!existsSync(tree)) return { root: tree, paths: empty, brokenLinks: 0, treeFiles: 0 };
  const root = realpathSync(tree);
  const files: { path: string; bytes: number }[] = [];
  const marks = new Map<string, { readonly site: string; readonly name: string }>();
  let [brokenLinks, treeFiles] = [0, 0];
  const walk = (dir: string, prefix: string, mode: "all" | "site" | "count"): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      treeFiles += 1;
      if (entry.isDirectory()) {
        const child = join(dir, entry.name);
        if (mode !== "count" && METADATA.test(entry.name)) {
          const site = prefix === "" ? "" : `${prefix}/`;
          marks.set(`${site}${entry.name}/`, { site, name: entry.name.replace(PAST_NAME, "") });
        }
        const next = dirMode(mode, entry.name, child);
        if (next !== "count" || scope === "full") {
          walk(child, next === "count" ? "" : join(prefix, entry.name), next);
        }
      } else if (entry.isSymbolicLink() && !existsSync(join(dir, entry.name))) {
        brokenLinks += 1;
      } else if (mode === "all" && entry.isSymbolicLink()) {
        const target = realpathSync(join(dir, entry.name));
        if (target.startsWith(`${root}/`) && lstatSync(target).isFile()) {
          files.push({ path: join(prefix, entry.name), bytes: 0 });
        }
      } else if (mode === "all" && entry.isFile()) {
        files.push({ path: join(prefix, entry.name), bytes: lstatSync(join(dir, entry.name)).size });
      }
    }
  };
  walk(root, "", "all");
  const recordOf = (path: string) =>
    existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null;
  return { root, paths: filterOwn(files, marks, recordOf).toSorted(), brokenLinks, treeFiles };
}

export const ownFiles = (state: string): { readonly root: string; readonly paths: readonly string[] } =>
  walkTree(state, "own");

export function agentPath(dir: string, name: string): string | null {
  const file = join(dir, name);
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry === undefined) return null;
  if (!containsPath(realpathSync(file), realpathSync(dir)))
    throw new Error(`${name} links outside the harness`);
  if (name === TOOLS_SPEC_FILE && (!entry.isFile() || lstatSync(dirname(file)).isSymbolicLink()))
    throw new Error(`${name} must be a regular file in agent/`);
  return file;
}

export function toolSpec(dir: string): JsonValue | undefined {
  const file = agentPath(dir, TOOLS_SPEC_FILE);
  return file === null ? undefined : capturedJsonParse(readFileSync(file, "utf8"));
}

function writtenFiles(state: string) {
  const { root, paths, brokenLinks, treeFiles } = walkTree(state, "full");
  const written: WrittenFile[] = [];
  let lines = 0;
  for (const path of paths) {
    const file = join(root, path);
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) continue;
    const text = readFileSync(file, "utf8");
    lines += nonblankLines(text);
    written.push({ path, text, executable: (stat.mode & 0o111) !== 0 });
  }
  const guideFile = agentPath(state, GUIDE_PATH);
  const guide = guideFile === null ? null : readFileSync(guideFile, "utf8");
  if (guide !== null) written.push({ path: "guide", text: guide, executable: false });
  const tools = asRecord(toolSpec(state))?.tools;
  if (Array.isArray(tools) && tools.length > 0)
    written.push({ path: "tools", text: capturedJsonStringify(tools), executable: false });
  const size = existsSync(state) ? { guide: nonblankLines(guide ?? ""), files: paths.length, lines } : null;
  return { written, brokenLinks, treeFiles, size };
}

export function formatKeys(node: JsonValue | undefined): string[] {
  const held = asRecord(node);
  if (held === null) return [];
  const own = Object.entries(asRecord(held.properties) ?? {}).flatMap(([key, value]) => [
    ...(key.length >= MIN_KEY_LEN ? [key] : []),
    ...formatKeys(value),
  ]);
  const enums = Array.isArray(held.enum)
    ? held.enum.filter((value): value is string => isString(value) && value.length >= MIN_KEY_LEN)
    : [];
  return [...own, ...enums, ...formatKeys(held.items)];
}

const JSON_CLI_RE = /(?:\b(?:json\.loads?|JSON\.parse|answer_format)|--(?:spec|manifest|schema))\b/u;
const GENERIC_KEY_RE =
  /^(?:files?|paths?|outputs?|results?|items?|data|values?|text|name|status|answer|answers|entries|records?|summary|report|deliverables?|notes?)$/iu;

export function readHarnessFiles(
  stateDir: string,
  answerKeys: readonly string[],
  ruleIds: readonly string[],
) {
  const { written, brokenLinks, treeFiles, size } = writtenFiles(stateDir);
  const examKeys = [...new Set(answerKeys)];
  let [hostPaths, hostShebangs, plainBins] = [0, 0, 0];
  const campaignRefFiles: string[] = [];
  const coupledBins: string[] = [];
  const unvendoredFetchers: string[] = [];
  const specificKeys = examKeys.filter((key) => !GENERIC_KEY_RE.test(key));
  const minKeys = specificKeys.length === 0 ? 0 : examKeys.length >= 2 ? 2 : 1;
  for (const { path, text, executable } of written) {
    const hostOnly = path.startsWith(`${TOOL_HOST_DIR}/`);
    const codeFile = isBinPath(path) || isLibraryPath(path);
    hostPaths += (text.match(HOST_PATH_RE) ?? []).length;
    hostShebangs += Number(HOST_SHEBANG_RE.test(text));
    plainBins += Number((isBinPath(path) || hostOnly || path === "hooks/before_submit") && !executable);
    if (path !== "guide" && !hostOnly && text.search(CAMPAIGN_FILE_RE) >= 0) campaignRefFiles.push(path);
    if (
      !hostOnly &&
      (codeFile || path === "hooks/before_submit" || path.endsWith(".sh")) &&
      isShellSource(path, text, executable) &&
      hasUnvendoredFetch(text)
    ) {
      unvendoredFetchers.push(path);
    }
    if (!hostOnly && minKeys > 0 && codeFile && JSON_CLI_RE.test(text)) {
      const matched = examKeys.filter((key) => hasWholeToken(text, key));
      if (matched.length >= minKeys && matched.some((key) => !GENERIC_KEY_RE.test(key))) {
        coupledBins.push(path);
      }
    }
  }
  const guideEntry = written.find(({ path }) => path === "guide");
  const kept = guideEntry === undefined ? "" : portableGuide(guideEntry.text);
  const keptHostRefMatches = kept.match(CAMPAIGN_FILE_RE) ?? [];
  const keptHostRefNames = [...new Set(keptHostRefMatches)].toSorted();
  const keptFormatKeyNames = specificKeys.filter((key) => hasWholeToken(kept, key)).toSorted();
  const keptRuleIdNames = ruleIds.filter((id) => hasWholeToken(kept, id)).toSorted();
  return {
    written,
    brokenLinks,
    treeFiles,
    size,
    hasSplit: guideEntry !== undefined && kept.length < guideEntry.text.length,
    keptLines: nonblankLines(kept),
    keptHostRefs: keptHostRefMatches.length,
    keptHostRefNames,
    keptFormatKeys: keptFormatKeyNames.length,
    keptFormatKeyNames,
    keptRuleIds: keptRuleIdNames.length,
    keptRuleIdNames,
    hostPaths,
    hostShebangs,
    plainBins,
    campaignRefFiles: campaignRefFiles.toSorted(),
    coupledBins: coupledBins.toSorted(),
    unvendoredFetchers: unvendoredFetchers.toSorted(),
  };
}

export function harnessPortabilitySummary(info: ReturnType<typeof readHarnessFiles>) {
  const { guide, files: toolFiles, lines: toolLines } = info.size ?? { guide: 0, files: 0, lines: 0 };
  const ratio = toolLines === 0 ? "guide-only" : `${(guide / toolLines).toFixed(2)}x`;
  const hazards = info.hostPaths + info.hostShebangs + info.plainBins + info.brokenLinks;
  return { guide, toolFiles, toolLines, ratio, hazards, coupledBins: info.coupledBins };
}

const IMPORT_REF_RE =
  /(?:(?:^|['";\n])\s*(?:from\s+([\w]+)(?:\.|\s+import\b)|import\s+([\w.,\s]+?)(?=[;#\n'"]|$))|\s-m\s+([\w]+)\b|(?:require\s*\(|from\s+)['"][^'"\n]*(?:^|\/)([\w-]+)(?:\.[a-z]+)?['"])/gu;

function importedStems(text: string): Set<string> {
  const stems = new Set<string>();
  for (const [, fromMod, importList, pyMod, jsMod] of text.matchAll(IMPORT_REF_RE)) {
    if (fromMod !== undefined) stems.add(fromMod);
    if (pyMod !== undefined) stems.add(pyMod);
    if (jsMod !== undefined) stems.add(jsMod);
    if (importList !== undefined) {
      for (const part of importList.split(",")) {
        const [mod = ""] = part.trim().split(/[\s.]/u);
        if (mod !== "") stems.add(mod);
      }
    }
  }
  return stems;
}

function coupledModuleRefs(coupled: ReadonlySet<string>): {
  readonly tokens: readonly string[];
  readonly leafMods: readonly string[];
} {
  const tokens = new Set<string>();
  const leafMods = new Set<string>();
  for (const rel of coupled) {
    if (isBinPath(rel)) {
      tokens.add(rel);
      continue;
    }
    if (!isLibraryPath(rel)) continue;
    const fileName = basename(rel);
    const parts = rel.replace(/\.[^/.]+$/u, "").split("/");
    const base = parts.at(-1) ?? "";
    const isDunder = base === "__init__" || base === "__main__";
    const pkgParts = isDunder ? parts.slice(0, -1) : parts;
    tokens.add(rel);
    if (!isDunder) tokens.add(fileName);
    if (pkgParts.length >= 2) {
      tokens.add(pkgParts.join("."));
      tokens.add(pkgParts.slice(-2).join("."));
    }
    if (isDunder && pkgParts.length >= 2 && !/^(?:lib|src|python|helpers)$/u.test(pkgParts.at(-1) ?? "")) {
      tokens.add(pkgParts.at(-1) ?? "");
    }
    if (
      !isDunder &&
      parts.length === 2 &&
      /^(?:lib|src|python|helpers)$/u.test(parts[0] ?? "") &&
      base.length >= MIN_KEY_LEN &&
      !GENERIC_KEY_RE.test(base)
    ) {
      leafMods.add(base);
    }
  }
  return { tokens: [...tokens], leafMods: [...leafMods] };
}

function coupledFiles(harnessDir: string, answerKeys: readonly string[]): Set<string> {
  const info = readHarnessFiles(harnessDir, answerKeys, []);
  const coupled = new Set([...info.campaignRefFiles, ...info.coupledBins]);
  const candidates = info.written
    .filter(({ path }) => isBinPath(path) || isLibraryPath(path) || path === "hooks/before_submit")
    .map(({ path, text }) => ({ path, text, stems: importedStems(text) }));
  for (let changed = true; changed; ) {
    changed = false;
    const { tokens, leafMods } = coupledModuleRefs(coupled);
    for (const { path, text, stems } of candidates) {
      if (coupled.has(path)) continue;
      if (tokens.some((mod) => hasWholeToken(text, mod)) || leafMods.some((mod) => stems.has(mod))) {
        coupled.add(path);
        changed = true;
      }
    }
  }
  return coupled;
}

export function stripHostOnly(
  harnessDir: string,
  answerKeys: readonly string[] = [],
): { readonly removed: readonly string[]; readonly guideStripped: boolean } {
  const removed: string[] = [];
  let guideStripped = false;
  const guideFile = join(harnessDir, GUIDE_PATH);
  if (existsSync(guideFile)) {
    const guide = readFileSync(guideFile, "utf8");
    const kept = portableGuide(guide);
    if (kept.length < guide.length) {
      guideStripped = true;
      writeFileSync(guideFile, kept.trim() === "" ? "" : `${kept.trimEnd()}\n`);
    }
  }
  const tree = join(harnessDir, TOOL_TREE_DIR);
  if (!existsSync(tree)) return { removed, guideStripped };
  const root = realpathSync(tree);
  const campaignFiles = coupledFiles(harnessDir, answerKeys);
  const hostDir = join(root, TOOL_HOST_DIR);
  if (existsSync(hostDir)) {
    const entries = readdirSync(hostDir, { withFileTypes: true });
    if (entries.length === 0) {
      removed.push(TOOL_HOST_DIR);
    } else {
      for (const entry of entries) {
        removed.push(`${TOOL_HOST_DIR}/${entry.name}`);
      }
    }
    rmSync(hostDir, { recursive: true });
  }
  for (const rel of [...campaignFiles].toSorted()) {
    if (!isLibraryPath(rel) && rel !== "hooks/before_submit") continue;
    const full = join(root, rel);
    if (existsSync(full)) {
      rmSync(full);
      removed.push(rel);
    }
  }
  for (const dir of toolTreeSearchDirs(root)) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(root, full);
      const isCoupled = entry.isSymbolicLink()
        ? !existsSync(full) || campaignFiles.has(relative(root, realpathSync(full)))
        : entry.isFile() && campaignFiles.has(rel);
      if (isCoupled) {
        rmSync(full);
        removed.push(rel);
      }
    }
  }
  const spec = asRecord(toolSpec(harnessDir));
  if (Array.isArray(spec?.tools) && spec.tools.length > 0) {
    const tools = spec.tools.filter((row) => {
      const name = asRecord(row)?.name;
      return !(isString(name) && removed.includes(`bin/${name}`));
    });
    if (tools.length !== spec.tools.length) {
      writeFileSync(join(harnessDir, TOOLS_SPEC_FILE), capturedJsonStringify({ ...spec, tools }));
    }
  }
  return { removed: removed.toSorted(), guideStripped };
}

function stringsIn(value: JsonValue | undefined): string[] {
  if (isString(value)) return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  const record = asRecord(value);
  return record === null
    ? []
    : Object.entries(record).flatMap(([key, each]) => (key === "base64" ? [] : [key, ...stringsIn(each)]));
}

const URL_RE = /https?:\/\/\S+/gu;

const wordsOf = (text: string): string[] => text.replaceAll(URL_RE, " ").toLowerCase().match(WORD_RE) ?? [];

function bigramIndex(wanted: ReadonlySet<string> | null, length: number) {
  if (wanted === null || length < 2) return null;
  const pairs = new Map<string, Set<string>>();
  for (const span of wanted) {
    const [first = "", second = ""] = span.split(" ", 2);
    pairs.set(first, (pairs.get(first) ?? new Set()).add(second));
  }
  return pairs;
}

function spansOf(
  tasks: readonly TaskStrings[],
  length = QUOTE_WORDS,
  wanted: ReadonlySet<string> | null = null,
) {
  const spans = new Map<string, Set<string>>();
  if (wanted?.size === 0) return { spans, common: 0 };
  const pairs = bigramIndex(wanted, length);
  const streams = tasks.flatMap(({ name, strings }) => strings.map((text) => [name, wordsOf(text)] as const));
  for (const [name, words] of streams) {
    for (let from = 0; from + length <= words.length; from += 1) {
      if (pairs !== null && pairs.get(words[from] ?? "")?.has(words[from + 1] ?? "") !== true) continue;
      const span = words.slice(from, from + length).join(" ");
      if (wanted === null || wanted.has(span)) spans.set(span, (spans.get(span) ?? new Set()).add(name));
    }
  }
  const everyone = new Set(tasks.map(({ name }) => name)).size;
  const common = everyone < 2 ? [] : [...spans].filter(([, holders]) => holders.size === everyone);
  for (const [span] of common) spans.delete(span);
  return { spans, common: common.length };
}

function quotedSpans(
  path: string,
  text: string,
  spans: ReadonlyMap<string, ReadonlySet<string>>,
  length = QUOTE_WORDS,
): QuotedSpan[] {
  if (spans.size === 0) return [];
  const starts = new Set([...spans.keys()].map((span) => span.split(" ", 1)[0] ?? ""));
  const words = [...text.matchAll(WORD_RE)].map((match) => ({
    word: match[0].toLowerCase(),
    at: match.index,
  }));
  const plain = words.map(({ word }) => word);
  const hits: QuotedSpan[] = [];
  const tasks = new Set<string>();
  let from = -1;
  for (let at = 0; at <= plain.length; at += 1) {
    const holders =
      at + length <= plain.length && starts.has(plain[at] ?? "")
        ? spans.get(plain.slice(at, at + length).join(" "))
        : undefined;
    if (holders !== undefined) {
      from = from === -1 ? at : from;
      for (const task of holders) tasks.add(task);
    } else if (from !== -1) {
      const line = text.slice(0, words[from]?.at ?? 0).split("\n").length;
      const span = plain.slice(from, at - 1 + length).join(" ");
      hits.push({ path, line, text: span, tasks: [...tasks] });
      tasks.clear();
      from = -1;
    }
  }
  return hits;
}

const LEAK_MIN_TOKEN = 6;
const LEAK_PREFIX_CHARS = 8;
const LEAK_IDENTIFIER = /\d|[_.:]|^.+\p{Lu}/u;
const LEAK_HEX = /^[0-9a-f]{8,64}$/u;

type LeakKind = "id" | "family" | "phrase" | "public" | "version";

interface TaskLeakHit {
  readonly path: string;
  readonly line: number;
  readonly kind: LeakKind;
  readonly text: string;
  readonly tasks: readonly string[];
}

interface TaskLeakTarget {
  readonly version: string;
  readonly taskId: string | null;
  readonly family: string | null;
  readonly publicInput: JsonValue | undefined;
}

function buildLeakIndex(
  harnesses: readonly { readonly entries: readonly (readonly [string, string])[] }[],
  tasks: readonly TaskLeakTarget[],
) {
  const wantedWords = new Set<string>();
  const wantedSpans = new Set<string>();
  const unique = new Set(harnesses.flatMap(({ entries }) => entries.map(([, whole]) => whole)));
  for (const whole of unique) {
    for (const word of whole.match(TOKEN_RE) ?? []) {
      if ((word.length >= LEAK_MIN_TOKEN && LEAK_IDENTIFIER.test(word)) || LEAK_HEX.test(word)) {
        wantedWords.add(word);
      }
    }
    const words = wordsOf(whole);
    for (let from = 0; from + QUOTE_WORDS <= words.length; from += 1) {
      wantedSpans.add(words.slice(from, from + QUOTE_WORDS).join(" "));
    }
  }
  const tokens = new Map<string, { readonly kind: LeakKind; readonly tasks: Set<string> }>();
  const add = (kind: LeakKind, text: string, task: string) => {
    const token = tokens.get(text) ?? { kind, tasks: new Set<string>() };
    token.tasks.add(task);
    tokens.set(text, token);
  };
  const publics = new Map<string, Set<string>>();
  const families = new Map<string, Set<string>>();
  const versions = new Map<string, string>();
  const inputs: TaskStrings[] = [];
  const scanWords = new Set(wantedWords);
  for (const { taskId, family } of tasks) {
    if (taskId !== null) scanWords.add(taskId);
    if (family !== null) scanWords.add(family);
  }
  const hasKept = wantedWords.size > 0 || wantedSpans.size > 0;
  for (const { version, taskId, family, publicInput } of tasks) {
    const name = taskId ?? version.slice(0, LEAK_PREFIX_CHARS);
    versions.set(version, name);
    if (taskId !== null) add("id", taskId, name);
    if (family !== null) families.set(family, (families.get(family) ?? new Set()).add(name));
    if (!hasKept) continue;
    const strings = stringsIn(publicInput);
    inputs.push({ name, strings });
    for (const word of strings.flatMap((t) => t.match(TOKEN_RE) ?? []).filter((w) => scanWords.has(w))) {
      publics.set(word, (publics.get(word) ?? new Set()).add(name));
    }
  }
  const everyone = inputs.length;
  for (const [word, holders] of publics) {
    if (
      !tokens.has(word) &&
      word.length >= LEAK_MIN_TOKEN &&
      holders.size <= RARE_TASKS &&
      (everyone < 2 || holders.size < everyone) &&
      LEAK_IDENTIFIER.test(word)
    ) {
      for (const task of holders) add("public", word, task);
    }
  }
  const byPrefix = Map.groupBy(versions, ([version]) => version.slice(0, LEAK_PREFIX_CHARS));
  const escaped = (name: string) => name.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
  const bounded = (body: string) => new RegExp(`(?<![\\p{L}\\p{N}_-])${body}(?![\\p{L}\\p{N}_-])`, "iu");
  const familyRules = [...families].map(([family, holders]) => ({
    family,
    tasks: [...holders],
    rule: bounded(escaped(family)),
  }));
  const familyAny =
    familyRules.length === 0
      ? null
      : bounded(`(?:${familyRules.map(({ family }) => escaped(family)).join("|")})`);
  return {
    tokens,
    publics,
    versions,
    byPrefix,
    familyRules,
    familyAny,
    phrases: spansOf(inputs, QUOTE_WORDS, wantedSpans),
  };
}

export function scanTaskLeaks(
  harnesses: readonly { readonly digest: string; readonly entries: readonly (readonly [string, string])[] }[],
  tasks: readonly TaskLeakTarget[],
) {
  const index = buildLeakIndex(harnesses, tasks);
  const scanOne = (whole: string): Omit<TaskLeakHit, "path">[] => {
    const hits = whole.split("\n").flatMap((text, at): Omit<TaskLeakHit, "path">[] => {
      const line = at + 1;
      const words = [...new Set(text.match(TOKEN_RE))].flatMap((word): Omit<TaskLeakHit, "path">[] => {
        const token = index.tokens.get(word);
        const named = LEAK_HEX.test(word)
          ? (index.byPrefix.get(word.slice(0, LEAK_PREFIX_CHARS)) ?? []).filter(([v]) => v.startsWith(word))
          : [];
        return [
          ...(token === undefined ? [] : [{ line, kind: token.kind, text: word, tasks: [...token.tasks] }]),
          ...(named.length === 0
            ? []
            : [{ line, kind: "version" as const, text: word, tasks: named.map(([, task]) => task) }]),
        ];
      });
      const famHits =
        index.familyAny?.test(text) === true
          ? index.familyRules
              .filter(({ rule }) => rule.test(text))
              .map(({ family, tasks: famTasks }) => ({
                line,
                kind: "family" as const,
                text: family,
                tasks: famTasks,
              }))
          : [];
      return [...words, ...famHits];
    });
    return [
      ...hits,
      ...quotedSpans("", whole, index.phrases.spans).map(({ line, text, tasks: spanTasks }) => ({
        line,
        kind: "phrase" as const,
        text,
        tasks: spanTasks,
      })),
    ];
  };
  const byContent = new Map<string, Omit<TaskLeakHit, "path">[]>();
  const scanned = harnesses.map(({ digest, entries }) => ({
    digest,
    hits: entries.flatMap(([path, whole]) => {
      const cached = byContent.get(whole) ?? scanOne(whole);
      byContent.set(whole, cached);
      return cached.map((hit) => ({ path, ...hit }));
    }),
  }));
  return {
    scanned,
    ids: [...index.tokens.values()].filter((t) => t.kind === "id").length,
    versions: index.versions,
    familyCount: index.familyRules.length,
    publics: index.publics,
  };
}
