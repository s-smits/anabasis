import { compareCodeUnits } from "#src/meta/digest.ts";
import {
  containsPath,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "#src/meta/filesystem.ts";
import { addedLines, gitMaybe, gitOutput, mainTree } from "#src/meta/git.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString } from "#src/meta/json-shape.ts";
import { dirname, join, relative, resolve } from "#src/meta/path.ts";
import { within } from "#tools/runtime/gate.ts";
import * as ts from "typescript5";
import { scriptKindOf } from "./faults.ts";

const CONFIG_FILE = ".claude/skills/test-code-alignment/reach-config.json";
export const TEST_FILE_RE = /\.(?:test|spec|bun-tests)\.[cm]?[jt]sx?$/u;
const SOURCE_FILE_RE = /\.[cm]?tsx?$/u;

export interface ReachConfig {
  readonly roots: readonly string[];
  readonly exclude: readonly string[];
  readonly suites: readonly string[];
  readonly strict: readonly string[];
}
const FALLBACK_CONFIG: ReachConfig = { roots: ["src"], exclude: [], suites: ["test"], strict: ["src"] };
const REACH_CONFIG_KEYS = new Set(["roots", "exclude", "suites", "strict"]);
const nonBlankStrings = (value: unknown, min = 0): readonly string[] | null => {
  if (!Array.isArray(value) || value.length < min) return null;
  const out = value.filter((v): v is string => isString(v) && /\S/u.test(v));
  return out.length === value.length ? out : null;
};

function parseReachConfig(raw: unknown): ReachConfig | null {
  const rec = asRecord(raw);
  if (rec === null || Object.keys(rec).some((k) => !REACH_CONFIG_KEYS.has(k))) return null;
  const roots = nonBlankStrings(rec.roots, 1);
  const exclude = rec.exclude === undefined ? [] : nonBlankStrings(rec.exclude);
  const suites = rec.suites === undefined ? FALLBACK_CONFIG.suites : nonBlankStrings(rec.suites, 1);
  const strict = rec.strict === undefined ? roots : nonBlankStrings(rec.strict);
  return roots !== null && exclude !== null && suites !== null && strict !== null
    ? { roots, exclude, suites, strict }
    : null;
}

export function readConfig(root: string): ReachConfig {
  const rel = (entry: string) => {
    const trimmed = entry.trim().replaceAll("\\", "/");
    const abs = resolve(root, trimmed);
    const target = existsSync(abs) ? realpathSync(abs) : abs;
    if (
      trimmed.startsWith("/") ||
      target === root ||
      !containsPath(abs, root) ||
      !containsPath(target, root)
    ) {
      throw new Error(`unsafe relative path in reach config: ${entry}`);
    }
    return relative(root, target).replaceAll("\\", "/");
  };
  const file = join(root, CONFIG_FILE);
  const parsed = existsSync(file)
    ? parseReachConfig(capturedJsonParse(readFileSync(file, "utf8")))
    : FALLBACK_CONFIG;
  if (parsed === null) throw new Error(`invalid reach config: ${file}`);
  return {
    roots: parsed.roots.map(rel),
    exclude: parsed.exclude.map((p) =>
      p
        .trim()
        .replaceAll("\\", "/")
        .replace(/^(?:\.\/)+/u, ""),
    ),
    suites: parsed.suites.map(rel),
    strict: parsed.strict.map(rel),
  };
}

export function walkFiles(root: string, rel: string, match: RegExp): string[] {
  const full = join(root, rel);
  if (!existsSync(full)) return [];
  const real = realpathSync(full);
  if (!containsPath(real, root)) throw new Error(`path escapes worktree: ${rel}`);
  const stat = statSync(real);
  if (stat.isFile()) return match.test(rel) ? [rel] : [];
  if (!stat.isDirectory()) return [];
  return readdirSync(real, { withFileTypes: true })
    .toSorted((a, b) => compareCodeUnits(a.name, b.name))
    .flatMap((e) => {
      if (["node_modules", ".git", "dist"].includes(e.name)) return [];
      const child = rel === "" ? e.name : `${rel}/${e.name}`;
      return e.isDirectory() ? walkFiles(root, child, match) : e.isFile() && match.test(child) ? [child] : [];
    });
}

export function normalizeTarget(root: string, entry: string): string {
  const abs = resolve(root, entry);
  if (!existsSync(abs)) throw new Error(`target path does not exist: ${entry}`);
  const real = realpathSync(abs);
  if (!containsPath(real, root)) throw new Error(`target path escapes worktree: ${entry}`);
  return real === root ? "" : relative(root, real).replaceAll("\\", "/");
}

export function targetFiles(root: string, asked: readonly string[], config: ReachConfig) {
  const prefixes =
    asked.length === 0
      ? config.roots.filter((e) => existsSync(join(root, e)))
      : asked.map((e) => normalizeTarget(root, e));
  const excluded = config.exclude.map((pattern) => new Bun.Glob(pattern));
  const explicitFiles = new Set(
    asked.length === 0 ? [] : prefixes.filter((p) => p !== "" && statSync(join(root, p)).isFile()),
  );
  const files = [
    ...new Set(
      prefixes.flatMap((p) =>
        walkFiles(root, p, SOURCE_FILE_RE).filter(
          (f) =>
            !f.endsWith(".d.ts") &&
            !TEST_FILE_RE.test(f) &&
            (explicitFiles.has(f) || !excluded.some((glob) => glob.match(f))),
        ),
      ),
    ),
  ].toSorted(compareCodeUnits);
  return { files, prefixes, excluded };
}

export function timingsOf(tree: string): ReadonlyMap<string, number> {
  const dirs = [tree];
  try {
    const main = mainTree(tree);
    if (main !== tree) dirs.unshift(main);
  } catch {
    dirs.length = 1;
  }
  const out = new Map<string, number>();
  for (const dir of dirs) {
    try {
      const files =
        asRecord(
          asRecord(capturedJsonParse(readFileSync(join(dir, "test/.test-timings.json"), "utf8")))?.files,
        ) ?? {};
      for (const [file, ms] of Object.entries(files)) if (isNumber(ms)) out.set(file, ms);
    } catch {
      continue;
    }
  }
  return out;
}

export function changedLines(root: string, base: string) {
  if (base.startsWith("-") || gitMaybe(root, "rev-parse", "--verify", `${base}^{commit}`) === null) {
    throw new Error(`invalid --diff base: ${base}`);
  }
  const lines: Map<string, Set<number> | undefined> = addedLines(root, "--no-renames", "--relative", base);
  for (const file of gitOutput(root, "ls-files", "-z", "--others", "--exclude-standard").split("\0")) {
    if (file !== "") lines.set(file, undefined);
  }
  return lines;
}

export function remembered<T>(make: (key: string) => T): (key: string) => T {
  const known = new Map<string, T>();
  return (key) => {
    const value = known.get(key) ?? make(key);
    known.set(key, value);
    return value;
  };
}

function textsIn(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  const texts: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      if (!ts.isPropertyAssignment(node.parent) || node.parent.name !== node) texts.push(node.text);
    } else if (ts.isCallExpression(node)) {
      const parts = node.arguments.map((arg) => (ts.isStringLiteralLike(arg) ? arg.text : "\n"));
      if (/\b(?:join|resolve)$/u.test(node.expression.getText(tree)))
        texts.push(
          ...parts
            .join("/")
            .split("\n")
            .map((path) => path.replaceAll(/^\/|\/$/gu, "")),
        );
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return texts;
}

const SCRIPT = /\.sh$|^\.githooks\//u;
const QUOTED_PATH = /(?<=^|["'`/])[\w.@-]+(?:\/[\w.@-]+)*(?=$|["'`;])/gmu;

// SAFETY: a file leads to what it imports and to every program whose path stands in its text, so a test that starts a program is known to reach it; what it enters there, its marks say.
export function pathGraph(root: string) {
  const listed = gitOutput(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0");
  const known = new Set(listed.filter((path) => SCRIPT.test(path) || SOURCE_FILE_RE.test(path)));
  const folders = new Set(
    [...known].flatMap((path) => path.split("/").map((_, at, parts) => parts.slice(0, at).join("/"))),
  );
  const starts = remembered((file): readonly string[] => {
    const text = existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8") : "";
    if (SCRIPT.test(file)) return [...known].filter((path) => path !== file && text.includes(path));
    const names = new Set(textsIn(file, text).flatMap((each) => each.match(QUOTED_PATH) ?? []));
    const endsOf = (path: string) => {
      const parts = path.split("/");
      return [join(dirname(file), path), ...parts.map((_, at) => parts.slice(at).join("/"))];
    };
    const ends = [...names].flatMap(endsOf);
    const inside = [dirname(file), ...ends.filter((path) => path.includes("/") && folders.has(path))];
    const paths = [...ends, ...inside.flatMap((folder) => [...names].map((name) => join(folder, name)))];
    return [...new Set(paths)].filter((path) => path !== file && known.has(path));
  });
  const leadsTo = remembered((file): ReadonlySet<string> => {
    const reached = new Set([file]);
    for (const each of reached)
      for (const next of [...within(root, each, 1), ...starts(each)]) reached.add(next);
    return reached;
  });
  return { starts, leadsTo };
}
export type PathGraph = ReturnType<typeof pathGraph>;

export const discoverSuites = (root: string, dirs: readonly string[]) =>
  [...new Set(dirs.flatMap((dir) => walkFiles(root, dir, TEST_FILE_RE)))].toSorted(compareCodeUnits);

export function filesInScope(tree: string, asked: readonly string[] = []): readonly string[] {
  const root = realpathSync(tree);
  return targetFiles(root, asked, readConfig(root)).files;
}
