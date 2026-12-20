import {
  AGENT_DIR,
  CODING_TOOLS,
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
import { asRecord, isString, type JsonValue, textOf } from "../meta/json-shape.ts";
import { basename, dirname, join, relative } from "../meta/path.ts";
import { hashJsonValue } from "../meta/stable-json.ts";
import { hasWholeToken, nonblankLines, plural } from "../meta/text.ts";
import { toolTreeSearchDirs } from "../sandbox/isolation.ts";

const HOST_ONLY_LINE = /(?:^|\r?\n)#{1,6}[ \t]+Validity and score[ \t]*(?:#+[ \t]*)?(?=\r?\n|$)/iu;

const NO_TOOLS_MODULE =
  "// @bun\n\nvar createDomainHarness = () => ({\n  tools: []\n});\nexport {\n  createDomainHarness\n};\n";
export const DEFAULT_SPEC = { presets: [...CODING_TOOLS], tools: [] };

export interface HarnessSnapshot {
  readonly spec: JsonValue;
  readonly guide: string | null;
  readonly tree:
    | readonly { readonly path: string; readonly mode: number; readonly content: string | null }[]
    | null;
}

export function harnessDigestFromSnapshot(snapshot: HarnessSnapshot): string {
  return hashJsonValue({
    module: NO_TOOLS_MODULE,
    spec: snapshot.spec,
    guide: snapshot.guide,
    tree: snapshot.tree,
  });
}

export const BARE_HARNESS_DIGEST = harnessDigestFromSnapshot({ spec: DEFAULT_SPEC, guide: null, tree: null });

export function portableGuide(guide: string): string {
  const match = HOST_ONLY_LINE.exec(guide);
  return match === null ? guide : guide.slice(0, match.index);
}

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
const JSON_CLI_RE = /(?:\b(?:json\.loads?|JSON\.parse|answer_format)|--(?:spec|manifest|schema))\b/u;
const GENERIC_KEY_RE =
  /^(?:files?|paths?|outputs?|results?|items?|data|values?|text|name|status|answer|answers|entries|records?|summary|report|deliverables?|notes?)$/iu;
const IMPORT_REF_RE =
  /(?:(?:^|['";\n])\s*(?:from\s+([\w]+)(?:\.|\s+import\b)|import\s+([\w.,\s]+?)(?=[;#\n'"]|$))|\s-m\s+([\w]+)\b|(?:require\s*\(|from\s+)['"][^'"\n]*(?:^|\/)([\w-]+)(?:\.[a-z]+)?['"])/gu;
const MIN_KEY_LEN = 4;
const WORD_RE = /[\p{L}\p{N}]+/gu;
const TOKEN_RE = /[\p{L}\p{N}_](?:[\p{L}\p{N}_.:-]*[\p{L}\p{N}_])?/gu;
const URL_RE = /https?:\/\/\S+/gu;
const LEAK_MIN_TOKEN = 6;
const LEAK_PREFIX_CHARS = 8;
const LEAK_IDENTIFIER = /\d|[_.:]|^.+\p{Lu}/u;
export const QUOTE_WORDS = 6;
const RARE_TASKS = 2;

export const isBinPath = (rel: string): boolean =>
  rel.startsWith("bin/") || rel.startsWith("shims/") || rel.startsWith("sbin/");

export const isLibraryPath = (rel: string): boolean =>
  rel.includes("/") &&
  !isBinPath(rel) &&
  !rel.startsWith("docs/") &&
  !rel.startsWith("hooks/") &&
  !rel.startsWith(`${TOOL_HOST_DIR}/`);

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

function resolved(path: string): string {
  const kept: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "..") kept.pop();
    else if (seg !== "." && seg !== "") kept.push(seg);
  }
  return kept.join("/");
}

function isInterpreterHome(dir: string): boolean {
  const lib = join(dir, "lib");
  return (
    existsSync(lib) &&
    lstatSync(lib).isDirectory() &&
    readdirSync(lib, { withFileTypes: true }).some(
      (e) => e.isDirectory() && PYTHON_LIB.test(e.name) && readdirSync(join(lib, e.name)).length > 0,
    )
  );
}

function walkTree(
  state: string,
  scope: "full" | "own",
): { root: string; paths: string[]; brokenLinks: number; treeFiles: number } {
  const tree = join(state, TOOL_TREE_DIR);
  if (!existsSync(tree)) return { root: tree, paths: [], brokenLinks: 0, treeFiles: 0 };
  const root = realpathSync(tree);
  const files: { path: string; bytes: number }[] = [];
  const marks = new Map<string, { site: string; name: string }>();
  let [brokenLinks, treeFiles] = [0, 0];
  const walk = (dir: string, prefix: string, mode: "all" | "site" | "count"): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      treeFiles += 1;
      const child = join(dir, e.name);
      if (e.isDirectory()) {
        if (mode !== "count" && METADATA.test(e.name)) {
          const site = prefix === "" ? "" : `${prefix}/`;
          marks.set(`${site}${e.name}/`, { site, name: e.name.replace(PAST_NAME, "") });
        }
        const next =
          mode !== "all" ||
          SKIP_DIR.test(e.name) ||
          e.name.endsWith(".libs") ||
          METADATA.test(e.name) ||
          isInterpreterHome(child)
            ? "count"
            : SITE_DIR.test(e.name)
              ? "site"
              : "all";
        if (next !== "count" || scope === "full")
          walk(child, next === "count" ? "" : join(prefix, e.name), next);
      } else if (e.isSymbolicLink() && !existsSync(child)) {
        brokenLinks += 1;
      } else if (mode === "all" && e.isSymbolicLink()) {
        const target = realpathSync(child);
        if (target.startsWith(`${root}/`) && lstatSync(target).isFile())
          files.push({ path: join(prefix, e.name), bytes: 0 });
      } else if (mode === "all" && e.isFile()) {
        files.push({ path: join(prefix, e.name), bytes: lstatSync(child).size });
      }
    }
  };
  walk(root, "", "all");
  const recordOf = (p: string) => (existsSync(join(root, p)) ? readFileSync(join(root, p), "utf8") : null);
  const installedPaths = new Set<string>();
  const installedFolders = new Set<string>();
  for (const [meta, { site, name }] of marks) {
    installedFolders.add(meta);
    const record = recordOf(`${meta}RECORD`) ?? recordOf(`${meta}installed-files.txt`);
    if (record === null) {
      for (const top of recordOf(`${meta}top_level.txt`)
        ?.split("\n")
        .filter((l) => l.trim() !== "") ?? [name]) {
        installedFolders.add(`${site}${top.trim()}/`);
        installedPaths.add(`${site}${top.trim()}.py`);
      }
      continue;
    }
    const from = meta.endsWith(".egg-info/") ? meta : site;
    for (const line of record.split("\n")) {
      const entry = line.startsWith('"') ? line.slice(1, line.indexOf('"', 1)) : (line.split(",")[0] ?? "");
      if (entry.trim() !== "") installedPaths.add(resolved(`${from}${entry}`));
    }
  }
  const folders = [...installedFolders];
  const homes = [
    ...new Set(files.map(({ path }) => path.slice(0, path.search(INTERPRETER_HOME) + 1))),
  ].filter(Boolean);
  const paths = files
    .filter(
      ({ path, bytes }) =>
        bytes <= MAX_WRITTEN_BYTES &&
        !INSTALLED.test(path) &&
        !homes.some((h) => path.startsWith(h)) &&
        !WHEEL_LIBS.test(path) &&
        !installedPaths.has(path) &&
        !folders.some((f) => path.startsWith(f)),
    )
    .map(({ path }) => path)
    .toSorted();
  return { root, paths, brokenLinks, treeFiles };
}

export const ownFiles = (state: string): { readonly root: string; readonly paths: readonly string[] } =>
  walkTree(state, "own");

export function agentPath(dir: string, name: string): string | null {
  const file = join(dir, name);
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry === undefined) return null;
  if (!containsPath(realpathSync(file), realpathSync(dir)))
    throw new Error(`${name} links outside the harness`);
  if (name === TOOLS_SPEC_FILE && (!entry.isFile() || lstatSync(dirname(file)).isSymbolicLink())) {
    throw new Error(`${name} must be a regular file in agent/`);
  }
  return file;
}

export function toolSpec(dir: string): JsonValue | undefined {
  const file = agentPath(dir, TOOLS_SPEC_FILE);
  return file === null ? undefined : capturedJsonParse(readFileSync(file, "utf8"));
}

const PARAMETER_KEYS = new Set(["type", "description", "optional", "enum"]);

export function unknownToolSpecKeys(dir: string): string[] {
  const tools = asRecord(toolSpec(dir))?.tools;
  if (!Array.isArray(tools)) return [];
  return tools.flatMap((entry) => {
    const rec = asRecord(entry);
    const name = textOf(rec?.name);
    return Object.entries(asRecord(rec?.parameters) ?? {}).flatMap(([field, kind]) => {
      const extra = Object.keys(asRecord(kind) ?? {}).filter((key) => !PARAMETER_KEYS.has(key));
      return extra.length === 0 ? [] : [`${name}.${field}: ${extra.join(", ")}`];
    });
  });
}

export function formatKeys(node: JsonValue | undefined): string[] {
  const held = asRecord(node);
  if (held === null) return [];
  const own = Object.entries(asRecord(held.properties) ?? {}).flatMap(([key, val]) => [
    ...(key.length >= MIN_KEY_LEN ? [key] : []),
    ...formatKeys(val),
  ]);
  const enums = Array.isArray(held.enum)
    ? held.enum.filter((v): v is string => isString(v) && v.length >= MIN_KEY_LEN)
    : [];
  return [...own, ...enums, ...formatKeys(held.items)];
}

export function readHarnessFiles(
  stateDir: string,
  answerKeys: readonly string[],
  ruleIds: readonly string[],
) {
  const { root, paths, brokenLinks, treeFiles } = walkTree(stateDir, "full");
  const written: { readonly path: string; readonly text: string; readonly executable: boolean }[] = [];
  let lines = 0;
  for (const path of paths) {
    const file = join(root, path);
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) continue;
    const text = readFileSync(file, "utf8");
    lines += nonblankLines(text);
    written.push({ path, text, executable: (stat.mode & 0o111) !== 0 });
  }
  const guideFile = agentPath(stateDir, GUIDE_PATH);
  const guide = guideFile === null ? null : readFileSync(guideFile, "utf8");
  if (guide !== null) written.push({ path: "guide", text: guide, executable: false });
  const tools = asRecord(toolSpec(stateDir))?.tools;
  if (Array.isArray(tools) && tools.length > 0)
    written.push({ path: "tools", text: capturedJsonStringify(tools), executable: false });
  const size = existsSync(stateDir)
    ? { guide: nonblankLines(guide ?? ""), files: paths.length, lines }
    : null;
  const examKeys = [...new Set(answerKeys)];
  const specificKeys = examKeys.filter((k) => !GENERIC_KEY_RE.test(k));
  const minKeys = specificKeys.length === 0 ? 0 : examKeys.length >= 2 ? 2 : 1;
  let [hostPaths, hostShebangs, plainBins] = [0, 0, 0];
  const [campaignRefFiles, coupledBins, unvendoredFetchers]: [string[], string[], string[]] = [[], [], []];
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
      const matched = examKeys.filter((k) => hasWholeToken(text, k));
      if (matched.length >= minKeys && matched.some((k) => !GENERIC_KEY_RE.test(k))) coupledBins.push(path);
    }
  }
  const kept = guide === null ? "" : portableGuide(guide);
  const keptHostRefMatches = kept.match(CAMPAIGN_FILE_RE) ?? [];
  const keptHostRefNames = [...new Set(keptHostRefMatches)].toSorted();
  const keptFormatKeyNames = specificKeys.filter((k) => hasWholeToken(kept, k)).toSorted();
  const keptRuleIdNames = ruleIds.filter((id) => hasWholeToken(kept, id)).toSorted();
  return {
    written,
    brokenLinks,
    treeFiles,
    size,
    hasSplit: guide !== null && kept.length < guide.length,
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
  return {
    guide,
    toolFiles,
    toolLines,
    ratio: toolLines === 0 ? "guide-only" : `${(guide / toolLines).toFixed(2)}x`,
    hazards: info.hostPaths + info.hostShebangs + info.plainBins + info.brokenLinks,
    coupledBins: info.coupledBins,
  };
}

function coupledFiles(harnessDir: string, answerKeys: readonly string[]): Set<string> {
  const info = readHarnessFiles(harnessDir, answerKeys, []);
  const coupled = new Set([...info.campaignRefFiles, ...info.coupledBins]);
  const candidates = info.written
    .filter(({ path }) => isBinPath(path) || isLibraryPath(path) || path === "hooks/before_submit")
    .map(({ path, text }) => {
      const stems = new Set<string>();
      for (const [, fromMod, importList, pyMod, jsMod] of text.matchAll(IMPORT_REF_RE)) {
        for (const m of [fromMod, pyMod, jsMod]) if (m !== undefined) stems.add(m);
        for (const part of (importList ?? "").split(",")) {
          const mod = part.trim().split(/[\s.]/u)[0] ?? "";
          if (mod !== "") stems.add(mod);
        }
      }
      return { path, text, stems };
    });
  for (let changed = true; changed; ) {
    changed = false;
    const [tokens, leafMods] = [new Set<string>(), new Set<string>()];
    for (const rel of coupled) {
      if (isBinPath(rel)) {
        tokens.add(rel);
        continue;
      }
      if (!isLibraryPath(rel)) continue;
      const parts = rel.replace(/\.[^/.]+$/u, "").split("/");
      const base = parts.at(-1) ?? "";
      const isDunder = base === "__init__" || base === "__main__";
      const pkg = isDunder ? parts.slice(0, -1) : parts;
      tokens.add(rel);
      if (!isDunder) tokens.add(basename(rel));
      if (pkg.length >= 2) {
        tokens.add(pkg.join("."));
        tokens.add(pkg.slice(-2).join("."));
      }
      const rootDir = /^(?:lib|src|python|helpers)$/u;
      if (isDunder && pkg.length >= 2 && !rootDir.test(pkg.at(-1) ?? "")) tokens.add(pkg.at(-1) ?? "");
      if (
        !isDunder &&
        parts.length === 2 &&
        rootDir.test(parts[0] ?? "") &&
        base.length >= MIN_KEY_LEN &&
        !GENERIC_KEY_RE.test(base)
      ) {
        leafMods.add(base);
      }
    }
    const [tokList, leafList] = [[...tokens], [...leafMods]];
    for (const { path, text, stems } of candidates) {
      if (
        !coupled.has(path) &&
        (tokList.some((m) => hasWholeToken(text, m)) || leafList.some((m) => stems.has(m)))
      ) {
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
    removed.push(
      ...(entries.length === 0 ? [TOOL_HOST_DIR] : entries.map((e) => `${TOOL_HOST_DIR}/${e.name}`)),
    );
    rmSync(hostDir, { recursive: true });
  }
  for (const rel of [...campaignFiles].toSorted()) {
    if ((isLibraryPath(rel) || rel === "hooks/before_submit") && existsSync(join(root, rel))) {
      rmSync(join(root, rel));
      removed.push(rel);
    }
  }
  for (const dir of toolTreeSearchDirs(root)) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      const rel = relative(root, full);
      const isCoupled = e.isSymbolicLink()
        ? !existsSync(full) || campaignFiles.has(relative(root, realpathSync(full)))
        : e.isFile() && campaignFiles.has(rel);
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

type LeakKind = "id" | "family" | "phrase" | "public";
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

function stringsIn(value: JsonValue | undefined): string[] {
  if (isString(value)) return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  const record = asRecord(value);
  return record === null
    ? []
    : Object.entries(record).flatMap(([k, v]) => (k === "base64" ? [] : [k, ...stringsIn(v)]));
}

const wordsOf = (text: string): string[] => text.replaceAll(URL_RE, " ").toLowerCase().match(WORD_RE) ?? [];

function matchPhrases(
  whole: string,
  spans: ReadonlyMap<string, ReadonlySet<string>>,
  starts: ReadonlySet<string>,
) {
  if (spans.size === 0) return [];
  const words = [...whole.matchAll(WORD_RE)].map((m) => ({ word: m[0].toLowerCase(), at: m.index }));
  const plain = words.map(({ word }) => word);
  const hits: Omit<TaskLeakHit, "path">[] = [];
  const tasks = new Set<string>();
  let from = -1;
  for (let at = 0; at <= plain.length; at += 1) {
    const holders =
      at + QUOTE_WORDS <= plain.length && starts.has(plain[at] ?? "")
        ? spans.get(plain.slice(at, at + QUOTE_WORDS).join(" "))
        : undefined;
    if (holders !== undefined) {
      from = from === -1 ? at : from;
      for (const t of holders) tasks.add(t);
    } else if (from !== -1) {
      const line = whole.slice(0, words[from]?.at ?? 0).split("\n").length;
      hits.push({
        line,
        kind: "phrase",
        text: plain.slice(from, at - 1 + QUOTE_WORDS).join(" "),
        tasks: [...tasks],
      });
      tasks.clear();
      from = -1;
    }
  }
  return hits;
}

export function scanTaskLeaks(
  harnesses: readonly { readonly digest: string; readonly entries: readonly (readonly [string, string])[] }[],
  tasks: readonly TaskLeakTarget[],
  dropCommon = true,
) {
  const [wantedWords, wantedSpans, spanStarts] = [new Set<string>(), new Set<string>(), new Set<string>()];
  for (const whole of new Set(harnesses.flatMap(({ entries }) => entries.map(([, body]) => body)))) {
    for (const w of whole.match(TOKEN_RE) ?? []) {
      if (w.length >= LEAK_MIN_TOKEN && LEAK_IDENTIFIER.test(w)) wantedWords.add(w);
    }
    const words = wordsOf(whole);
    for (let i = 0; i + QUOTE_WORDS <= words.length; i += 1) {
      spanStarts.add(words[i] ?? "");
      wantedSpans.add(words.slice(i, i + QUOTE_WORDS).join(" "));
    }
  }
  const tokens = new Map<string, { kind: LeakKind; tasks: Set<string> }>();
  const add = (kind: LeakKind, text: string, task: string) => {
    const token = tokens.get(text) ?? { kind, tasks: new Set<string>() };
    token.tasks.add(task);
    tokens.set(text, token);
  };
  const [publics, families, taskIds, phraseSpans] = [
    new Map<string, Set<string>>(),
    new Map<string, Set<string>>(),
    new Map<string, Set<string>>(),
    new Map<string, Set<string>>(),
  ];
  const versions = new Map<string, string>();
  const scanWords = new Set(wantedWords);
  for (const { taskId, family } of tasks) {
    if (taskId !== null) scanWords.add(taskId);
    if (family !== null) scanWords.add(family);
  }
  const hasKept = wantedWords.size > 0 || wantedSpans.size > 0;
  const taskNames = new Set<string>();
  for (const { version, taskId, family, publicInput } of tasks) {
    const name = taskId ?? version.slice(0, LEAK_PREFIX_CHARS);
    versions.set(version, name);
    if (taskId !== null) taskIds.set(taskId, (taskIds.get(taskId) ?? new Set()).add(name));
    if (family !== null) families.set(family, (families.get(family) ?? new Set()).add(name));
    if (!hasKept) continue;
    taskNames.add(name);
    for (const text of stringsIn(publicInput)) {
      for (const w of text.match(TOKEN_RE) ?? []) {
        if (scanWords.has(w)) publics.set(w, (publics.get(w) ?? new Set()).add(name));
      }
      if (wantedSpans.size === 0) continue;
      const words = wordsOf(text);
      for (let i = 0; i + QUOTE_WORDS <= words.length; i += 1) {
        if (!spanStarts.has(words[i] ?? "")) continue;
        const span = words.slice(i, i + QUOTE_WORDS).join(" ");
        if (wantedSpans.has(span)) phraseSpans.set(span, (phraseSpans.get(span) ?? new Set()).add(name));
      }
    }
  }
  if (dropCommon && taskNames.size >= 2) {
    for (const [span, holders] of phraseSpans) if (holders.size === taskNames.size) phraseSpans.delete(span);
  }
  for (const [word, holders] of publics) {
    if (
      !taskIds.has(word) &&
      !tokens.has(word) &&
      word.length >= LEAK_MIN_TOKEN &&
      holders.size <= RARE_TASKS &&
      (tasks.length < 2 || holders.size < tasks.length) &&
      LEAK_IDENTIFIER.test(word)
    ) {
      for (const t of holders) add("public", word, t);
    }
  }
  const esc = (s: string) => s.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
  const bounded = (body: string) => new RegExp(`(?<![\\p{L}\\p{N}_-])${body}(?![\\p{L}\\p{N}_-])`, "iu");
  const familyRules = [...families].map(([family, holders]) => ({
    family,
    tasks: [...holders],
    rule: bounded(esc(family)),
  }));
  const familyAny =
    familyRules.length === 0 ? null : bounded(`(?:${familyRules.map((f) => esc(f.family)).join("|")})`);
  const idEntries = [...taskIds].map(([id, holders]) => [id, [...holders]] as const);
  const phraseStarts = new Set([...phraseSpans.keys()].map((s) => s.split(" ", 1)[0] ?? ""));
  const scanOne = (whole: string): Omit<TaskLeakHit, "path">[] => [
    ...whole.split("\n").flatMap((text, at): Omit<TaskLeakHit, "path">[] => {
      const line = at + 1;
      const hits: Omit<TaskLeakHit, "path">[] = [];
      for (const [id, holders] of idEntries) {
        if (hasWholeToken(text, id)) hits.push({ line, kind: "id", text: id, tasks: holders });
      }
      for (const word of new Set(text.match(TOKEN_RE))) {
        const token = tokens.get(word);
        if (token !== undefined) hits.push({ line, kind: token.kind, text: word, tasks: [...token.tasks] });
      }
      if (familyAny?.test(text) === true) {
        for (const f of familyRules) {
          if (f.rule.test(text)) hits.push({ line, kind: "family", text: f.family, tasks: f.tasks });
        }
      }
      return hits;
    }),
    ...matchPhrases(whole, phraseSpans, phraseStarts),
  ];
  const byContent = new Map<string, Omit<TaskLeakHit, "path">[]>();
  const scanned = harnesses.map(({ digest, entries }) => ({
    digest,
    hits: entries.flatMap(([path, whole]) => {
      const cached = byContent.get(whole) ?? scanOne(whole);
      byContent.set(whole, cached);
      return cached.map((hit) => ({ path, ...hit }));
    }),
  }));
  return { scanned, ids: taskIds.size, versions, familyCount: familyRules.length, publics };
}

export function namedTaskIds(
  written: readonly { readonly path: string; readonly text: string }[],
  tasks: readonly { readonly task: { readonly taskId: string } }[],
): string[] {
  const ids = tasks.map(({ task: { taskId } }) => taskId).filter((id) => id !== "");
  if (ids.length === 0) return [];
  return written.flatMap(({ path, text: content }) => {
    const hits = ids.filter((id) => hasWholeToken(content, id)).toSorted();
    return hits.length === 0 ? [] : [`${path} names ${hits.join(", ")}`];
  });
}

export function practiceLeakNotes(
  written: readonly { readonly path: string; readonly text: string }[],
  tasks: readonly {
    readonly task: { readonly taskId: string; readonly family: string; readonly publicInput: JsonValue };
  }[],
): string[] {
  if (tasks.length < 2 || written.length === 0) return [];
  const entries = written.map(({ path, text: body }) => [path, body] as const);
  const targets = tasks.map(({ task }, index) => ({
    version: task.taskId || `p-${String(index)}`,
    taskId: task.taskId || null,
    family: task.family || null,
    publicInput: task.publicInput,
  }));
  const hits = (scanTaskLeaks([{ digest: "current", entries }], targets).scanned[0]?.hits ?? []).filter(
    ({ kind, tasks: matched }) =>
      kind === "phrase" ||
      (kind === "public" && matched.length < tasks.length && (tasks.length > 4 || matched.length === 1)),
  );
  if (hits.length === 0) return [];
  const shown = hits
    .slice(0, 4)
    .map(({ path, line, tasks: matched }) => `${path}:${String(line)} (${matched.join(",")})`);
  const extra = hits.length > 4 ? `, +${String(hits.length - 4)} more` : "";
  return [
    `Practice-task literals in harness (${plural(hits.length, "hit")}: ${shown.join("; ")}${extra}): generalise instead of hardcoding practice schemas or phrasing.`,
  ];
}
