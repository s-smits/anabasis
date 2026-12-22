import { SyntaxKind } from "typescript/unstable/ast";
import { computeLineStarts, createScanner } from "typescript/unstable/ast/scanner";
import { AGENTS_MD } from "#src/meta/bundle-layout.ts";
import {
  containsPath,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe, gitOutput } from "#src/meta/git.ts";
import { dirname, isAbsolute, join, relative, resolve } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { nonblankLines } from "#src/meta/text.ts";
import { importsOf } from "../runtime/gate.ts";

function lineOf(lineStarts: number[], pos: number): number {
  let [lo, hi] = [0, lineStarts.length - 1];
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((lineStarts[mid] ?? 0) <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function longestFunction(text: string): { readonly lines: number; readonly name: string } {
  const scanner = createScanner(true, undefined, text);
  const lineStarts = computeLineStarts(text);
  const open: { startLine: number; depth: number; name: string }[] = [];
  const templateStack: number[] = [];
  let worst = { lines: 0, name: "" };
  let [braceDepth, parenDepth, lastEnd] = [0, 0, -1];
  let prevKind = SyntaxKind.Unknown;
  let lastNamed = "<anonymous>";
  let pending: { startLine: number; parenDepth: number; name: string } | null = null;
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    const end = scanner.getTokenEnd();
    if (end === lastEnd) {
      scanner.resetTokenState(end + 1);
      continue;
    }
    lastEnd = end;
    if (kind === SyntaxKind.TemplateHead) templateStack.push(braceDepth);
    if (kind === SyntaxKind.CloseBraceToken && braceDepth === templateStack.at(-1)) {
      kind = scanner.reScanTemplateToken(false);
      if (kind === SyntaxKind.TemplateTail) templateStack.pop();
    }
    if (kind === SyntaxKind.Identifier) {
      lastNamed = scanner.getTokenText();
      if (pending && prevKind === SyntaxKind.FunctionKeyword) pending.name = lastNamed;
    }
    if (kind === SyntaxKind.OpenParenToken) parenDepth += 1;
    else if (kind === SyntaxKind.CloseParenToken) parenDepth -= 1;
    if (kind === SyntaxKind.FunctionKeyword || kind === SyntaxKind.EqualsGreaterThanToken) {
      pending = { startLine: lineOf(lineStarts, scanner.getTokenStart()), parenDepth, name: lastNamed };
    } else if (kind !== SyntaxKind.OpenBraceToken && prevKind === SyntaxKind.EqualsGreaterThanToken) {
      pending = null;
    }
    if (kind === SyntaxKind.OpenBraceToken) {
      braceDepth += 1;
      if (pending?.parenDepth === parenDepth) {
        open.push({ startLine: pending.startLine, depth: braceDepth, name: pending.name });
        pending = null;
      }
    } else if (kind === SyntaxKind.CloseBraceToken) {
      const top = open.at(-1);
      if (top?.depth === braceDepth) {
        open.pop();
        const lines = lineOf(lineStarts, scanner.getTokenStart()) - top.startLine + 1;
        if (lines > worst.lines) worst = { lines, name: `${top.name}@${top.startLine}` };
      }
      braceDepth -= 1;
    }
    prevKind = kind;
  }
  return worst;
}

export const NEW_FILE_CEILING = 800;
export const NEW_FUNCTION_CEILING = 115;
export const AGENTS_MD_BYTE_CEILING = 24_000;

const SOURCE_ROOTS = ["src", "tools", "vendor", ".claude/skills"] as const;
const PRODUCTION_ROOTS = ["src", "vendor", "packages", "tools"] as const;
const SKILL_MAIN_ROOT = ".claude/skills/main";
const SKILL_MAIN = `${SKILL_MAIN_ROOT}/`;
const HELPER_ROOTS = [".claude/", "tools/wri/", "studies/", "test/"] as const;
const CHECK_CHILD = "src/kernel/check-child.ts";
const META_LAYER = "src/meta/";
const EXAM = ["src/examiner/", "src/audit/"];
const BUILD_AND_EXAM = ["src/builder/", ...EXAM, "src/campaign/"];
const CAMPAIGN = [...BUILD_AND_EXAM, "src/solver/"];
const LAYER_FORBIDDEN: readonly (readonly [string, readonly string[]])[] = [
  ["src/kernel/", CAMPAIGN],
  ["src/sandbox/", CAMPAIGN],
  ["src/solver/", BUILD_AND_EXAM],
  ["src/tools/", CAMPAIGN],
  ["src/builder/", EXAM],
  ["src/harness/", [...CAMPAIGN, "src/agent/", "src/kernel/"]],
  ["src/agent/", [...CAMPAIGN, "src/harness/"]],
];
const SOURCE_EXT = /\.[cm]?[jt]sx?$/u;
const PACKAGE_TEST = /^packages\/[^/]+\/test\//u;
export const AUTHORED_ROOTS = ["src", "tools", "packages/ui/src"] as const;

interface SourcePolicyFinding {
  check: "file-size" | "function-size" | "dependency-direction";
  path: string;
  detail: string;
}

const helperOf = (path: string): string | null =>
  HELPER_ROOTS.find((root) => path.startsWith(root)) ?? (PACKAGE_TEST.test(path) ? "test/" : null);

const boundaryOf = (file: string, imported: string): string | null => {
  if (file.startsWith(SKILL_MAIN)) return imported.startsWith(SKILL_MAIN) ? null : helperOf(imported);
  const helper = helperOf(imported);
  if (helper !== null) return helper;
  if (file === CHECK_CHILD && !imported.startsWith(META_LAYER)) return "offline-cell";
  if (file.startsWith(META_LAYER) && !imported.startsWith(META_LAYER)) return META_LAYER;
  for (const [layer, forbidden] of LAYER_FORBIDDEN) {
    if (file.startsWith(layer)) {
      return forbidden.find((target) => imported.startsWith(target)) ?? null;
    }
  }
  return null;
};

const production = (path: string): boolean =>
  SOURCE_EXT.test(path) &&
  PRODUCTION_ROOTS.some((root) => path.startsWith(`${root}/`)) &&
  helperOf(path) === null;

export const directionChecked = (path: string): boolean =>
  production(path) || (SOURCE_EXT.test(path) && path.startsWith(SKILL_MAIN));

export function breaches(
  files: readonly string[],
  graph: (file: string) => readonly string[],
): { file: string; imported: string; root: string }[] {
  return files.filter(directionChecked).flatMap((file) =>
    graph(file).flatMap((imported) => {
      const root = boundaryOf(file, imported);
      return root === null ? [] : [{ file, imported, root }];
    }),
  );
}

function isIgnoredPath(path: string, ignored: ReadonlySet<string>): boolean {
  for (let cur = path; ;) {
    if (ignored.has(cur)) return true;
    const parent = dirname(cur);
    if (parent === cur) return ignored.has(".");
    cur = parent;
  }
}

function ignoredInRepo(top: string, rels: Iterable<string>): ReadonlySet<string> {
  try {
    const listed = gitOutput(
      top,
      "ls-files",
      "-z",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "--",
      ...rels,
    );
    return new Set(
      listed
        .split("\0")
        .filter((entry) => entry !== "")
        .map((entry) => entry.replace(/\/+$/u, "")),
    );
  } catch {
    return new Set();
  }
}

function walkFiles(
  rel: string,
  base = ".",
  ignored: ReadonlySet<string> = new Set(),
  topRel: string | null = null,
  realBase?: string,
): string[] {
  if (topRel !== null && isIgnoredPath(topRel, ignored)) return [];
  const dir = base === "." ? rel : join(base, rel);
  const anchor = base === "." && isAbsolute(rel) ? dir : base;
  const rootReal = realBase ?? (existsSync(anchor) ? realpathSync(anchor) : resolve(anchor));
  let entries: string[];
  try {
    if (!containsPath(realpathSync(dir), rootReal)) return [];
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const name of entries.toSorted()) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const childTopRel = topRel === null ? null : join(topRel, name);
    const childRel = join(rel, name);
    const full = base === "." ? childRel : join(base, childRel);
    try {
      if (lstatSync(full).isSymbolicLink() && !containsPath(realpathSync(full), rootReal)) continue;
      if (!statSync(full).isDirectory()) {
        if (childTopRel === null || !isIgnoredPath(childTopRel, ignored)) files.push(childRel);
      } else if (!existsSync(join(full, ".git"))) {
        files.push(...walkFiles(childRel, base, ignored, childTopRel, rootReal));
      }
    } catch {
      continue;
    }
  }
  return files;
}

function walkRoots(roots: readonly string[], base = "."): string[] {
  const real = (path: string): string => (existsSync(path) ? realpathSync(path) : resolve(path));
  const baseTop = gitMaybe(base, "rev-parse", "--show-toplevel");
  const realBase = baseTop === null ? null : real(baseTop);
  const items = roots.flatMap((root) => {
    const full = base === "." ? root : join(base, root);
    if (!existsSync(full)) return [];
    const abs = real(full);
    const rawTop =
      !isAbsolute(root) && realBase !== null && containsPath(abs, realBase)
        ? realBase
        : gitMaybe(abs, "rev-parse", "--show-toplevel");
    const top = rawTop === null ? null : real(rawTop);
    return top !== null && containsPath(abs, top) ? [{ root, top, rel: relative(top, abs) || "." }] : [];
  });
  const scopeByRoot = new Map<string, { rel: string; ignored: ReadonlySet<string> }>();
  for (const [top, group] of Map.groupBy(items, (item) => item.top)) {
    const ignored = ignoredInRepo(top, new Set(group.map(({ rel }) => rel)));
    for (const { root, rel } of group) scopeByRoot.set(root, { rel, ignored });
  }
  return roots.flatMap((root) => {
    const scope = scopeByRoot.get(root);
    return scope === undefined ? walkFiles(root, base) : walkFiles(root, base, scope.ignored, scope.rel);
  });
}

export function corpus(
  roots: readonly string[],
  suffixes: readonly string[],
  base = ".",
): Map<string, string> {
  const files = new Map<string, string>();
  for (const path of walkRoots(roots, base)) {
    if (suffixes.some((suffix) => path.endsWith(suffix))) {
      files.set(path, readFileSync(base === "." ? path : join(base, path), "utf8"));
    }
  }
  return files;
}

export function sourceTextFindings(path: string, text: string): SourcePolicyFinding[] {
  const findings: SourcePolicyFinding[] = [];
  if (path === AGENTS_MD) {
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > AGENTS_MD_BYTE_CEILING) {
      findings.push({
        check: "file-size",
        path,
        detail: `${bytes} bytes exceeds ${AGENTS_MD_BYTE_CEILING} (per-file rule cap)`,
      });
    }
  }
  const lines = nonblankLines(text);
  if (lines > NEW_FILE_CEILING && !path.endsWith(".md")) {
    findings.push({
      check: "file-size",
      path,
      detail: `${lines} nonblank lines exceeds ${NEW_FILE_CEILING}`,
    });
  }
  if (/\.tsx?$/u.test(path)) {
    const worst = longestFunction(text);
    if (worst.lines > NEW_FUNCTION_CEILING) {
      findings.push({
        check: "function-size",
        path,
        detail: `${worst.name} is ${worst.lines} lines; ceiling ${NEW_FUNCTION_CEILING}`,
      });
    }
  }
  return findings;
}

function sourcePolicyFindings(): SourcePolicyFinding[] {
  const cwd = runtimeProcess.cwd();
  const paths = walkRoots(SOURCE_ROOTS);
  return [
    ...paths.flatMap((path) => sourceTextFindings(path, readFileSync(path, "utf8"))),
    ...(existsSync(AGENTS_MD) ? sourceTextFindings(AGENTS_MD, readFileSync(AGENTS_MD, "utf8")) : []),
    ...breaches(walkRoots([...PRODUCTION_ROOTS, SKILL_MAIN_ROOT]), (file) => importsOf(cwd, file)).map(
      ({ file, imported, root }) => ({
        check: "dependency-direction" as const,
        path: file,
        detail: `imports ${imported} (${root})`,
      }),
    ),
  ];
}

function main(): number {
  const findings = sourcePolicyFindings();
  if (findings.length === 0) {
    console.log("source-policy: all checks passed");
    return 0;
  }
  for (const finding of findings) {
    console.error(`${finding.check}: ${finding.path}: ${finding.detail}`);
  }
  console.error(`source-policy: FAILED — ${findings.length} finding(s)`);
  return 1;
}

if (Bun.argv[1]?.endsWith("source-policy.ts") === true) runtimeProcess.exit(main());
