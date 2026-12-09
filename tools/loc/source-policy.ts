import { SyntaxKind } from "typescript/unstable/ast";
import { computeLineStarts, createScanner } from "typescript/unstable/ast/scanner";
import { existsSync, readFileSync, readdirSync, statSync } from "../../src/meta/filesystem.ts";
import { join } from "../../src/meta/path.ts";
import { runtimeProcess } from "../../src/meta/process.ts";
import { importsOf } from "../runtime/gate.ts";
import sourcePolicy from "./source-policy.json" with { type: "json" };

interface TokenFacts {
  literals: Set<string>;
  calls: Set<string>;
  worstFunction: { lines: number; name: string };
  functionCount: number;
  spans: { name: string; start: number; end: number }[];
}

const LITERAL_KINDS = new Set<SyntaxKind>([
  SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead,
  SyntaxKind.TemplateMiddle,
  SyntaxKind.TemplateTail,
]);

function lineOf(lineStarts: number[], pos: number): number {
  let [lo, hi] = [0, lineStarts.length - 1];
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((lineStarts[mid] ?? 0) <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

export function scanTokens(text: string): TokenFacts {
  const scanner = createScanner(true, undefined, text);
  const lineStarts = computeLineStarts(text);
  const literals = new Set<string>();
  const calls = new Set<string>();
  const spans: { name: string; start: number; end: number }[] = [];
  const open: { startLine: number; depth: number; name: string }[] = [];
  const templateStack: number[] = [];
  let worst = { lines: 0, name: "" };
  let [functionCount, braceDepth, parenDepth, lastEnd] = [0, 0, 0, -1];
  let [prevKind, prevPrevKind] = [SyntaxKind.Unknown, SyntaxKind.Unknown];
  let [prevIdentifier, lastNamedIdentifier] = ["", "<anonymous>"];
  let pending: { startLine: number; parenDepth: number; name: string } | null = null;
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    const end = scanner.getTokenEnd();
    if (end === lastEnd) {
      scanner.resetTokenState(end + 1);
      continue;
    }
    lastEnd = end;
    if (kind === SyntaxKind.TemplateHead) templateStack.push(braceDepth);
    if (
      kind === SyntaxKind.CloseBraceToken &&
      templateStack.length > 0 &&
      braceDepth === templateStack.at(-1)
    ) {
      kind = scanner.reScanTemplateToken(false);
      if (kind === SyntaxKind.TemplateTail) templateStack.pop();
    }
    if (LITERAL_KINDS.has(kind)) literals.add(scanner.getTokenValue());
    if (kind === SyntaxKind.Identifier) {
      prevIdentifier = scanner.getTokenText();
      lastNamedIdentifier = prevIdentifier;
      if (pending && prevKind === SyntaxKind.FunctionKeyword) pending.name = prevIdentifier;
    }
    if (kind === SyntaxKind.OpenParenToken) {
      if (prevKind === SyntaxKind.Identifier && prevPrevKind !== SyntaxKind.FunctionKeyword) {
        calls.add(prevIdentifier);
      }
      parenDepth += 1;
    } else if (kind === SyntaxKind.CloseParenToken) {
      parenDepth -= 1;
    }
    if (kind === SyntaxKind.FunctionKeyword || kind === SyntaxKind.EqualsGreaterThanToken) {
      pending = {
        startLine: lineOf(lineStarts, scanner.getTokenStart()),
        parenDepth,
        name: lastNamedIdentifier,
      };
    } else if (
      pending &&
      kind !== SyntaxKind.OpenBraceToken &&
      prevKind === SyntaxKind.EqualsGreaterThanToken
    ) {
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
        functionCount += 1;
        const endLine = lineOf(lineStarts, scanner.getTokenStart());
        spans.push({ name: top.name, start: top.startLine, end: endLine });
        const lines = endLine - top.startLine + 1;
        if (lines > worst.lines) worst = { lines, name: `${top.name}@${top.startLine}` };
      }
      braceDepth -= 1;
    }
    [prevPrevKind, prevKind] = [prevKind, kind];
  }
  return { literals, calls, worstFunction: worst, functionCount, spans };
}

export function countNonBlank(text: string): number {
  let n = 0;
  for (const line of text.split("\n")) {
    if (line.trim() !== "") n += 1;
  }
  return n;
}

export const NEW_FILE_CEILING = 800;
export const NEW_FUNCTION_CEILING = 115;
export const AGENTS_MD_BYTE_CEILING = 24_000;
export const AGENTS_MD = "AGENTS.md";

const SOURCE_ROOTS = ["src", "tools", "vendor", ".claude/skills"] as const;
const PRODUCTION_ROOTS = ["src", "vendor", "packages", "tools"] as const;
const SKILL_MAIN_ROOT = ".claude/skills/main";
const SKILL_MAIN = `${SKILL_MAIN_ROOT}/`;
const HELPER_ROOTS = [".claude/", "tools/wri/", "studies/", "test/"] as const;
const CHECK_CHILD = "src/kernel/check-child.ts";
const META_LAYER = "src/meta/";
const ISOLATED_LAYERS = ["src/kernel/", "src/sandbox/"] as const;
const FORBIDDEN_FROM_ISOLATED = [
  "src/builder/",
  "src/examiner/",
  "src/audit/",
  "src/solver/",
  "src/campaign/",
] as const;
const SOURCE_EXT = /\.[cm]?[jt]sx?$/u;
const PACKAGE_TEST = /^packages\/[^/]+\/test\//u;
export const AUTHORED_ROOTS = ["src", "tools", "packages/ui/src"] as const;

const copiedFileLimits: Readonly<Record<string, number>> = sourcePolicy.copiedFileLimits;
const refusedLiterals: ReadonlySet<string> = new Set(sourcePolicy.refusedLiterals);
const refusedCalls: ReadonlySet<string> = new Set(sourcePolicy.refusedCalls);

interface SourcePolicyFinding {
  check:
    | "file-size"
    | "function-size"
    | "literal-cut"
    | "call-cut"
    | "stale-copy-limit"
    | "dependency-direction";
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
  if (ISOLATED_LAYERS.some((layer) => file.startsWith(layer))) {
    return FORBIDDEN_FROM_ISOLATED.find((layer) => imported.startsWith(layer)) ?? null;
  }
  return null;
};

const production = (path: string): boolean =>
  SOURCE_EXT.test(path) &&
  PRODUCTION_ROOTS.some((root) => path.startsWith(`${root}/`)) &&
  helperOf(path) === null;

export const directionChecked = (path: string): boolean =>
  production(path) || (SOURCE_EXT.test(path) && path.startsWith(SKILL_MAIN));

export function breaches(files: readonly string[], graph: (file: string) => readonly string[]) {
  return files.filter(directionChecked).flatMap((file) =>
    graph(file).flatMap((imported) => {
      const root = boundaryOf(file, imported);
      return root === null ? [] : [{ file, imported, root }];
    }),
  );
}

function walkFiles(root: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const name of entries.toSorted()) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const path = join(root, name);
    if (!statSync(path).isDirectory()) files.push(path);
    else if (!existsSync(join(path, ".git"))) files.push(...walkFiles(path));
  }
  return files;
}

export function corpus(roots: readonly string[], suffixes: readonly string[]): Map<string, string> {
  const files = new Map<string, string>();
  for (const root of roots) {
    for (const path of walkFiles(root)) {
      if (suffixes.some((suffix) => path.endsWith(suffix))) files.set(path, readFileSync(path, "utf8"));
    }
  }
  return files;
}

function sizeFindings(path: string, text: string, copiedLimit?: number): SourcePolicyFinding[] {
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
  const fileLimit = copiedLimit ?? NEW_FILE_CEILING;
  const lines = countNonBlank(text);
  if (lines > fileLimit && !(copiedLimit === undefined && path.endsWith(".md"))) {
    findings.push({ check: "file-size", path, detail: `${lines} nonblank lines exceeds ${fileLimit}` });
  }
  if (copiedLimit === undefined && /\.tsx?$/.test(path)) {
    const worst = scanTokens(text).worstFunction;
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

function cutFindings(path: string, text: string): SourcePolicyFinding[] {
  if (!/\.tsx?$/.test(path)) return [];
  const facts = scanTokens(text);
  return [
    ...[...refusedLiterals].flatMap((literal) =>
      facts.literals.has(literal)
        ? [{ check: "literal-cut" as const, path, detail: `reintroduces ${JSON.stringify(literal)}` }]
        : [],
    ),
    ...[...refusedCalls].flatMap((call) =>
      facts.calls.has(call) ? [{ check: "call-cut" as const, path, detail: `reintroduces ${call}()` }] : [],
    ),
  ];
}

export function sourceTextFindings(path: string, text: string): SourcePolicyFinding[] {
  return [...sizeFindings(path, text, copiedFileLimits[path]), ...cutFindings(path, text)];
}

function staleCopyLimits(read: (path: string) => string | null): SourcePolicyFinding[] {
  return Object.keys(copiedFileLimits).flatMap((path): SourcePolicyFinding[] => {
    const text = read(path);
    if (text === null) {
      return [
        {
          check: "stale-copy-limit",
          path,
          detail: "copied-file ceiling names a file that no longer exists",
        },
      ];
    }
    return sizeFindings(path, text).length === 0
      ? [
          {
            check: "stale-copy-limit",
            path,
            detail: `${countNonBlank(text)} nonblank lines and no function over ${NEW_FUNCTION_CEILING}: the ceiling exempts nothing`,
          },
        ]
      : [];
  });
}

function sourcePolicyFindings(): SourcePolicyFinding[] {
  const cwd = runtimeProcess.cwd();
  const paths = SOURCE_ROOTS.flatMap(walkFiles);
  const onDisk = new Set(paths);
  return [
    ...paths.flatMap((path) => sourceTextFindings(path, readFileSync(path, "utf8"))),
    ...(existsSync(AGENTS_MD) ? sourceTextFindings(AGENTS_MD, readFileSync(AGENTS_MD, "utf8")) : []),
    ...staleCopyLimits((path) => (onDisk.has(path) ? readFileSync(path, "utf8") : null)),
    ...breaches([...PRODUCTION_ROOTS, SKILL_MAIN_ROOT].flatMap(walkFiles), (file) =>
      importsOf(cwd, file),
    ).map(({ file, imported, root }) => ({
      check: "dependency-direction" as const,
      path: file,
      detail: `imports ${imported} (${root})`,
    })),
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
