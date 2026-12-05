import { AGENT_DIR, GUIDE_FILE, TOOL_HOST_DIR, TOOL_TREE_DIR } from "../meta/bundle-layout.ts";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../meta/filesystem.ts";
import { asRecord, isString, type JsonValue } from "../meta/json-shape.ts";
import { join, relative } from "../meta/path.ts";
import { hasWholeToken } from "../meta/text.ts";
import { toolTreeSearchDirs } from "../sandbox/isolation.ts";
import { portableGuide, STARTER_GUIDE } from "./starter.ts";

const INSTALLED = /(^|\/)(site-packages|dist-packages|node_modules|\.?venv|vendor|include|__pycache__)(\/|$)/;
const SKIP_DIR = /^(?:node_modules|\.?venv|vendor|include|__pycache__)$/;
const SITE_DIR = /^(?:site|dist)-packages$/;
const INTERPRETER_HOME = /\/lib\/python\d[\d.]*\//;
const PYTHON_LIB = /^python\d[\d.]*$/;
const METADATA = /\.(?:dist-info|egg-info)$/;
const PAST_NAME = /(?:-[^/]*)?\.(?:dist-info|egg-info)$/;
const WHEEL_LIBS = /(^|\/)[^/]+\.libs\//;
const MAX_WRITTEN_BYTES = 256 * 1024;
const GUIDE_PATH = `${AGENT_DIR}${GUIDE_FILE}`;
const HOST_PATH_RE = /(?:\/Users\/|\/home\/|\/opt\/homebrew\/|\/private\/tmp\/|\/var\/folders\/|\.ana\/)/gu;
const HOST_SHEBANG_RE = /^#!\s*\/(?:Users|home|opt\/homebrew|Library)\//u;
export const CAMPAIGN_FILE_RE =
  /public\/(?:task\.json|files\/|resources\/)|\banswer-format\.json\b|\banswer\.json\b|\bpublicInput\b/gu;
export const PROGRAMS_OF = "programs-of:";
const HOST_REF_RE = new RegExp(`${CAMPAIGN_FILE_RE.source}|\\bsubmit\\b`, "gu");
const STARTER_PORTABLE = portableGuide(STARTER_GUIDE);
const MIN_KEY_LEN = 4;
const WORD_RE = /[\p{L}\p{N}]+/gu;
const TOKEN_RE = /[\p{L}\p{N}_](?:[\p{L}\p{N}_.:-]*[\p{L}\p{N}_])?/gu;
const TASK_CODE_RE = /^[A-Za-z][A-Za-z0-9_-]*[-_]\d{2,}$/;
export const QUOTE_WORDS = 6;
const BUILDER_QUOTE_WORDS = 8;
const RARE_TASKS = 2;

interface WrittenFile {
  readonly path: string;
  readonly text: string;
  readonly executable: boolean;
}

export interface HarnessSize {
  readonly guide: number;
  readonly files: number;
  readonly lines: number;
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

export const nonblank = (body: string): number =>
  body.split("\n").filter((line) => line.trim() !== "").length;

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

function writtenFiles(state: string) {
  const { root, paths, brokenLinks, treeFiles } = walkTree(state, "full");
  const guideFile = join(state, GUIDE_PATH);
  const entries = [
    ...paths.map((path) => [path, join(root, path)] as const),
    ...(existsSync(guideFile) ? [["guide", guideFile] as const] : []),
  ];
  const written: WrittenFile[] = [];
  let [guide, lines] = [0, 0];
  for (const [path, file] of entries) {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) continue;
    const text = readFileSync(file, "utf8");
    if (path === "guide") guide = nonblank(text);
    else lines += nonblank(text);
    written.push({ path, text, executable: (stat.mode & 0o111) !== 0 });
  }
  const size = existsSync(state) ? { guide, files: paths.length, lines } : null;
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

export function readHarnessFiles(
  stateDir: string,
  answerKeys: readonly string[],
  ruleIds: readonly string[],
) {
  const { written, brokenLinks, treeFiles, size } = writtenFiles(stateDir);
  const examKeys = answerKeys.filter((key) => !hasWholeToken(STARTER_PORTABLE, key));
  let [hostPaths, hostShebangs, plainBins] = [0, 0, 0];
  const campaignRefFiles: string[] = [];
  const coupledBins: string[] = [];
  for (const { path, text, executable } of written) {
    const hostOnly = path.startsWith(`${TOOL_HOST_DIR}/`);
    hostPaths += (text.match(HOST_PATH_RE) ?? []).length;
    hostShebangs += Number(HOST_SHEBANG_RE.test(text));
    plainBins += Number((path.startsWith("bin/") || hostOnly) && !executable);
    if (path !== "guide" && !hostOnly && text.search(CAMPAIGN_FILE_RE) >= 0) campaignRefFiles.push(path);
    if (
      !hostOnly &&
      path.startsWith("bin/") &&
      JSON_CLI_RE.test(text) &&
      examKeys.filter((key) => hasWholeToken(text, key)).length >= 2
    ) {
      coupledBins.push(path);
    }
  }
  const guideEntry = written.find(({ path }) => path === "guide");
  const kept = guideEntry === undefined ? "" : portableGuide(guideEntry.text);
  const keptHostRefMatches = kept.match(HOST_REF_RE) ?? [];
  const keptHostRefNames = [...new Set(keptHostRefMatches)].toSorted();
  const keptFormatKeyNames = examKeys.filter((key) => hasWholeToken(kept, key)).toSorted();
  const keptRuleIdNames = ruleIds.filter((id) => hasWholeToken(kept, id)).toSorted();
  return {
    written,
    brokenLinks,
    treeFiles,
    size,
    hasSplit: guideEntry !== undefined && kept.length < guideEntry.text.length,
    keptLines: nonblank(kept),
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
  };
}

export function harnessPortabilitySummary(info: ReturnType<typeof readHarnessFiles>) {
  const { guide, files: toolFiles, lines: toolLines } = info.size ?? { guide: 0, files: 0, lines: 0 };
  const ratio = toolLines === 0 ? "guide-only" : `${(guide / toolLines).toFixed(2)}x`;
  const hazards = info.hostPaths + info.hostShebangs + info.plainBins + info.brokenLinks;
  return { guide, toolFiles, toolLines, ratio, hazards, coupledBins: info.coupledBins };
}

export function stripHostOnly(harnessDir: string): { readonly removed: readonly string[] } {
  const removed: string[] = [];
  const guideFile = join(harnessDir, GUIDE_PATH);
  if (existsSync(guideFile)) {
    const guide = readFileSync(guideFile, "utf8");
    const kept = portableGuide(guide);
    if (kept.length < guide.length) {
      writeFileSync(guideFile, kept.trim() === "" ? "" : `${kept.trimEnd()}\n`);
    }
  }
  const tree = join(harnessDir, TOOL_TREE_DIR);
  if (!existsSync(tree)) return { removed };
  const root = realpathSync(tree);
  const campaignFiles = new Set(readHarnessFiles(harnessDir, [], []).campaignRefFiles);
  const hostDir = join(root, TOOL_HOST_DIR);
  if (existsSync(hostDir)) {
    for (const entry of readdirSync(hostDir, { withFileTypes: true })) {
      removed.push(`${TOOL_HOST_DIR}/${entry.name}`);
    }
    rmSync(hostDir, { recursive: true });
  }
  for (const dir of toolTreeSearchDirs(root)) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(root, full);
      const isTarget = entry.isSymbolicLink()
        ? !existsSync(full) || campaignFiles.has(relative(root, realpathSync(full)))
        : entry.isFile() && campaignFiles.has(rel);
      if (isTarget) {
        rmSync(full);
        removed.push(rel);
      }
    }
  }
  return { removed: removed.toSorted() };
}

function stringsIn(value: JsonValue | undefined): string[] {
  if (isString(value)) return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  const record = asRecord(value);
  return record === null
    ? []
    : Object.entries(record).flatMap(([key, each]) => (key === "base64" ? [key] : [key, ...stringsIn(each)]));
}

const wordsOf = (text: string): string[] => text.toLowerCase().match(WORD_RE) ?? [];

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

function rareCodes(tasks: readonly TaskStrings[], wanted: ReadonlySet<string> | null = null) {
  const codes = new Map<string, Set<string>>();
  if (wanted?.size === 0) return codes;
  for (const { name, strings } of tasks) {
    for (const token of strings.flatMap((text) => text.match(TOKEN_RE) ?? [])) {
      if (token !== name && (wanted === null ? TASK_CODE_RE.test(token) : wanted.has(token))) {
        codes.set(token, (codes.get(token) ?? new Set()).add(name));
      }
    }
  }
  return new Map([...codes].filter(([, holders]) => holders.size <= RARE_TASKS));
}

function codeHitsIn(path: string, text: string, codes: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  if (codes.size === 0) return [];
  const seen = new Set<string>();
  const hits: string[] = [];
  for (const [at, line] of text.split("\n").entries()) {
    for (const token of line.match(TOKEN_RE) ?? []) {
      if (seen.has(token)) continue;
      const holders = codes.get(token);
      if (holders === undefined) continue;
      seen.add(token);
      hits.push(`${path}:${String(at + 1)} uses code "${token}" from ${[...holders].toSorted().join(", ")}`);
    }
  }
  return hits;
}

export function namedTasks(
  written: readonly WrittenFile[],
  tasks: readonly { readonly taskId: string; readonly publicInput: JsonValue }[],
): string[] {
  if (written.length === 0 || tasks.length === 0) return [];
  const wantedSpans = new Set<string>();
  const wantedCodes = new Set<string>();
  for (const { text } of written) {
    const words = wordsOf(text);
    for (let from = 0; from + BUILDER_QUOTE_WORDS <= words.length; from += 1) {
      wantedSpans.add(words.slice(from, from + BUILDER_QUOTE_WORDS).join(" "));
    }
    for (const token of text.match(TOKEN_RE) ?? []) {
      if (TASK_CODE_RE.test(token)) wantedCodes.add(token);
    }
  }
  const inputs = tasks.map(({ taskId, publicInput }) => ({ name: taskId, strings: stringsIn(publicInput) }));
  const { spans } = spansOf(inputs, BUILDER_QUOTE_WORDS, wantedSpans);
  const rare = new Map([...spans].filter(([, holders]) => holders.size <= RARE_TASKS));
  const codes = rareCodes(inputs, wantedCodes);
  const found: string[] = [];
  for (const { path, text } of written) {
    const named = tasks
      .filter(({ taskId }) => taskId !== "" && hasWholeToken(text, taskId))
      .map(({ taskId }) => taskId)
      .toSorted();
    if (named.length > 0) found.push(`${path} names ${named.join(", ")}`);
    found.push(...codeHitsIn(path, text, codes));
    for (const hit of quotedSpans(path, text, rare, BUILDER_QUOTE_WORDS)) {
      found.push(`${path}:${String(hit.line)} quotes ${hit.tasks.toSorted().join(", ")} ("${hit.text}")`);
    }
  }
  return found;
}

const LEAK_MIN_TOKEN = 6;
const LEAK_RARE = 2;
const LEAK_PREFIX_CHARS = 8;
const LEAK_WORD = /[\p{L}\p{N}_](?:[\p{L}\p{N}_.:-]*[\p{L}\p{N}_])?/gu;
const LEAK_IDENTIFIER = /\d|[_.:]|^.+\p{Lu}/u;
const LEAK_HEX = /^[0-9a-f]{8,64}$/;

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
    for (const word of whole.match(LEAK_WORD) ?? []) {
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
    for (const word of strings.flatMap((t) => t.match(LEAK_WORD) ?? []).filter((w) => scanWords.has(w))) {
      publics.set(word, (publics.get(word) ?? new Set()).add(name));
    }
  }
  for (const [word, holders] of publics) {
    if (
      !tokens.has(word) &&
      word.length >= LEAK_MIN_TOKEN &&
      holders.size <= LEAK_RARE &&
      LEAK_IDENTIFIER.test(word)
    ) {
      for (const task of holders) add("public", word, task);
    }
  }
  const byPrefix = Map.groupBy(versions, ([version]) => version.slice(0, LEAK_PREFIX_CHARS));
  const escaped = (name: string) => name.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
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
      const words = [...new Set(text.match(LEAK_WORD))].flatMap((word): Omit<TaskLeakHit, "path">[] => {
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
