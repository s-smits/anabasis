import * as ts from "typescript5";
import manifest from "../../package.json" with { type: "json" };
import { dirname, join } from "../../src/meta/path.ts";
import { pushTo } from "../../src/meta/tally.ts";
import type { TreeFinding } from "./tree-findings.ts";

interface ImportedBinding {
  readonly home: string;
  readonly name: string;
}

interface ImportGraph {
  readonly prodReaders: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
  readonly testReaders: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
  readonly reexported: ReadonlyMap<string, ReadonlySet<string>>;
  readonly starProd: ReadonlySet<string>;
  readonly starTest: ReadonlySet<string>;
}

interface MutableImportGraph {
  readonly prodReaders: Map<string, Map<string, Set<string>>>;
  readonly testReaders: Map<string, Map<string, Set<string>>>;
  readonly reexported: Map<string, Set<string>>;
  readonly starProd: Set<string>;
  readonly starTest: Set<string>;
}

interface ExportedDecl {
  readonly name: string;
  readonly exposure: ts.Node;
  readonly node: ts.Identifier;
  readonly role: "callable" | "other";
}

const K = ts.SyntaxKind;
const TEST_PATH =
  /(?:^|\/)(?:test|tests|__tests__|__mocks__|fixtures?)\/|\.(?:test|spec|bun-tests)\.|test-support\./u;
const OPTED_OUT = /@ts-nocheck|@generated\b|\bauto-?generated\b|\bdo not edit\b|^\/\/\s*vendored from\s+\S/iu;
const DECLARATION_FILE = /\.d\.[cm]?ts$/u;
const ALIASES: readonly (readonly [string, string])[] = Object.entries(manifest.imports).map(
  ([key, target]) => [key.slice(0, -1), target.slice(2, -1)] as const,
);
const WRAPPER_KINDS = new Set([
  K.ParenthesizedExpression,
  K.AsExpression,
  K.SatisfiesExpression,
  K.NonNullExpression,
  K.TypeAssertionExpression,
]);
const INLINE_FROM = /\bfrom\s*["'][^"'\n]*?((?:src|tools|packages|studies)\/[\w./-]+\.(?:ts|tsx|mts))["']/gu;

export const isTestPath = (path: string): boolean => TEST_PATH.test(path);

const lineOf = (file: ts.SourceFile, node: ts.Node): number =>
  file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

const endLineOf = (file: ts.SourceFile, node: ts.Node): number =>
  file.getLineAndCharacterOfPosition(node.getEnd()).line + 1;

const isFunctionValue = (node: ts.Node | undefined): boolean =>
  node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));

const hasModifier = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((one) => one.kind === kind);

function bare(node: ts.Expression): ts.Expression {
  let at = node;
  while (WRAPPER_KINDS.has(at.kind)) {
    // SAFETY: every kind in `WRAPPER_KINDS` carries `.expression: ts.Expression`.
    at = (at as ts.ParenthesizedExpression).expression;
  }
  return at;
}

export function parsedSources(files: ReadonlyMap<string, string>): Map<string, ts.SourceFile> {
  const out = new Map<string, ts.SourceFile>();
  for (const [path, text] of files) {
    if (DECLARATION_FILE.test(path)) continue;
    const kind = path.endsWith("x")
      ? ts.ScriptKind.TSX
      : /\.[cm]?js$/u.test(path)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
    out.set(path, ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind));
  }
  return out;
}

function resolveImport(from: string, specifier: string, files: ReadonlySet<string>): string | undefined {
  const alias = ALIASES.find(([key]) => specifier.startsWith(key));
  const base = alias
    ? alias[1] + specifier.slice(alias[0].length)
    : specifier.startsWith(".")
      ? join(dirname(from), specifier)
      : undefined;
  if (base === undefined) return undefined;
  const stem = base.replace(/\.m?js$/u, "");
  return [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${base}/index.ts`, `${base}/index.tsx`].find(
    (one) => files.has(one),
  );
}

function importsOf(
  path: string,
  file: ts.SourceFile,
  files: ReadonlySet<string>,
): Map<string, ImportedBinding> {
  const bound = new Map<string, ImportedBinding>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const home = resolveImport(path, statement.moduleSpecifier.text, files);
    const clause = statement.importClause;
    if (home === undefined || clause === undefined) continue;
    if (clause.name !== undefined) bound.set(clause.name.text, { home, name: "default" });
    const bindings = clause.namedBindings;
    if (bindings === undefined) continue;
    if (ts.isNamespaceImport(bindings)) bound.set(bindings.name.text, { home, name: "*" });
    else {
      for (const el of bindings.elements) {
        bound.set(el.name.text, { home, name: (el.propertyName ?? el.name).text });
      }
    }
  }
  return bound;
}

function recordEdge(graph: MutableImportGraph, from: string, home: string, name: string): void {
  if (from === home) return;
  const test = isTestPath(from);
  if (name === "*") {
    (test ? graph.starTest : graph.starProd).add(home);
    return;
  }
  const map = test ? graph.testReaders : graph.prodReaders;
  const byName = map.get(home) ?? new Map<string, Set<string>>();
  const set = byName.get(name) ?? new Set<string>();
  set.add(from);
  byName.set(name, set);
  map.set(home, byName);
}

function recordImportDecl(node: ts.ImportDeclaration, add: (specifier: string, name: string) => void): void {
  if (!ts.isStringLiteral(node.moduleSpecifier)) return;
  const specifier = node.moduleSpecifier.text;
  const clause = node.importClause;
  if (clause?.name !== undefined) add(specifier, "default");
  const bindings = clause?.namedBindings;
  if (bindings === undefined) return;
  if (ts.isNamespaceImport(bindings)) {
    add(specifier, "*");
    return;
  }
  for (const el of bindings.elements) add(specifier, (el.propertyName ?? el.name).text);
}

function recordExportDecl(node: ts.ExportDeclaration, add: (specifier: string, name: string) => void): void {
  if (node.moduleSpecifier === undefined || !ts.isStringLiteral(node.moduleSpecifier)) return;
  const specifier = node.moduleSpecifier.text;
  if (node.exportClause !== undefined && ts.isNamedExports(node.exportClause)) {
    for (const el of node.exportClause.elements) add(specifier, (el.propertyName ?? el.name).text);
    return;
  }
  add(specifier, "*");
}

function recordDynamicEdge(node: ts.Node, add: (specifier: string, name: string) => void): void {
  if (
    ts.isImportTypeNode(node) &&
    ts.isLiteralTypeNode(node.argument) &&
    ts.isStringLiteral(node.argument.literal)
  ) {
    add(node.argument.literal.text, "*");
  } else if (
    ts.isCallExpression(node) &&
    node.expression.kind === K.ImportKeyword &&
    node.arguments[0] !== undefined &&
    ts.isStringLiteral(node.arguments[0])
  ) {
    add(node.arguments[0].text, "*");
  }
}

export function buildImportGraph(parsed: ReadonlyMap<string, ts.SourceFile>): ImportGraph {
  const paths = new Set(parsed.keys());
  const graph: MutableImportGraph = {
    prodReaders: new Map(),
    testReaders: new Map(),
    reexported: new Map(),
    starProd: new Set(),
    starTest: new Set(),
  };
  for (const [path, file] of parsed) {
    const addImport = (specifier: string, name: string): void => {
      const home = resolveImport(path, specifier, paths);
      if (home !== undefined) recordEdge(graph, path, home, name);
    };
    const addReexport = (specifier: string, name: string): void => {
      const home = resolveImport(path, specifier, paths);
      if (home === undefined) return;
      recordEdge(graph, path, home, name);
      const forwarded = graph.reexported.get(home) ?? new Set<string>();
      forwarded.add(name);
      graph.reexported.set(home, forwarded);
    };
    const testFile = isTestPath(path);
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) recordImportDecl(node, addImport);
      else if (ts.isExportDeclaration(node)) recordExportDecl(node, addReexport);
      else {
        recordDynamicEdge(node, addImport);
        if (
          testFile &&
          ts.isStringLiteralLike(node) &&
          !ts.isImportDeclaration(node.parent) &&
          !ts.isExportDeclaration(node.parent)
        ) {
          for (const [, target = ""] of node.text.matchAll(INLINE_FROM)) {
            if (paths.has(target)) graph.starTest.add(target);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return graph;
}

const fileOptedOut = (file: ts.SourceFile): boolean =>
  OPTED_OUT.test(file.text.slice(0, file.statements[0]?.getStart(file)));

function localExportAliases(file: ts.SourceFile) {
  const aliases = new Map<string, { name: string; exposure: ts.Node }[]>();
  const add = (local: string, name: string, exposure: ts.Node) => pushTo(aliases, local, { name, exposure });
  for (const statement of file.statements) {
    if (ts.isExportAssignment(statement) && statement.isExportEquals !== true) {
      const value = bare(statement.expression);
      if (ts.isIdentifier(value)) add(value.text, "default", statement);
    }
    if (
      !ts.isExportDeclaration(statement) ||
      statement.moduleSpecifier !== undefined ||
      statement.exportClause === undefined ||
      !ts.isNamedExports(statement.exportClause)
    ) {
      continue;
    }
    for (const el of statement.exportClause.elements) {
      const local = (el.propertyName ?? el.name).text;
      add(local, el.name.text, el.name);
    }
  }
  return aliases;
}

function exportedDecls(file: ts.SourceFile): ExportedDecl[] {
  const seen = new Set<string>();
  const out: ExportedDecl[] = [];
  const aliases = localExportAliases(file);
  const add = (
    node: ts.Identifier,
    visibility: "direct" | "default" | "aliased",
    role: "callable" | "other",
  ): void => {
    const name = visibility === "default" ? "default" : node.text;
    const direct = visibility === "aliased" ? [] : [{ name, exposure: node }];
    for (const { name: exportedName, exposure } of [...direct, ...(aliases.get(node.text) ?? [])]) {
      if (seen.has(exportedName)) continue;
      seen.add(exportedName);
      out.push({ name: exportedName, exposure, node, role });
    }
  };
  for (const statement of file.statements) {
    const visibility = hasModifier(statement, K.ExportKeyword)
      ? hasModifier(statement, K.DefaultKeyword)
        ? "default"
        : "direct"
      : "aliased";
    if (
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isEnumDeclaration(statement)
    ) {
      if (statement.name !== undefined) {
        const role =
          ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) ? "callable" : "other";
        add(statement.name, visibility, role);
      }
      continue;
    }
    if (!ts.isVariableStatement(statement)) continue;
    for (const one of statement.declarationList.declarations) {
      if (!ts.isIdentifier(one.name)) continue;
      const role =
        one.initializer !== undefined && isFunctionValue(bare(one.initializer)) ? "callable" : "other";
      add(one.name, visibility, role);
    }
  }
  return out;
}

function selfUses(file: ts.SourceFile, name: string, declNode: ts.Identifier): number {
  let count = 0;
  const walk = (node: ts.Node): void => {
    if (node === declNode) return;
    if (ts.isIdentifier(node) && node.text === name) {
      const { parent } = node;
      const ignored =
        ts.isExportSpecifier(parent) ||
        ts.isExportAssignment(parent) ||
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isPropertySignature(parent) && parent.name === node);
      if (!ignored) count += 1;
    }
    ts.forEachChild(node, walk);
  };
  walk(file);
  return count;
}

export function deadExports(
  owned: ReadonlyMap<string, ts.SourceFile>,
  graph: ImportGraph,
  before?: ReadonlyMap<string, string>,
): TreeFinding[] {
  const rows: TreeFinding[] = [];
  const prior = parsedSources(before ?? new Map());
  for (const [path, file] of owned) {
    if (isTestPath(path) || fileOptedOut(file)) continue;
    const previous = prior.get(path);
    const known = new Set(previous === undefined ? [] : exportedDecls(previous).map((decl) => decl.name));
    const declarations = exportedDecls(file);
    for (const decl of declarations) {
      const prod = graph.starProd.has(path) ? 1 : (graph.prodReaders.get(path)?.get(decl.name)?.size ?? 0);
      const tests = graph.starTest.has(path) ? 1 : (graph.testReaders.get(path)?.get(decl.name)?.size ?? 0);
      if (prod > 0) continue;
      const line = lineOf(file, decl.exposure);
      const used = selfUses(file, decl.node.text, decl.node) > 0;
      if (tests === 0) {
        rows.push({
          kind: "no-unused-export",
          path,
          line,
          detail: declarations.some((other) => other !== decl && other.node === decl.node)
            ? `\`${decl.name}\` has no importers. Remove only this export and keep the other names.`
            : used
              ? `\`${decl.name}\` has local references only. Remove the export and keep the declaration.`
              : `\`${decl.name}\` has no references. Check for side effects before deleting the declaration.`,
        });
      } else if (decl.role === "callable") {
        if (used && (previous === undefined || known.has(decl.name))) continue;
        const testFiles = [...(graph.testReaders.get(path)?.get(decl.name) ?? [])].toSorted();
        const who =
          testFiles.length === 1
            ? (testFiles[0] ?? "tests")
            : tests === 1
              ? "1 test file"
              : `${String(tests)} test files`;
        rows.push({
          kind: "no-test-only-export",
          stagedOnly: used,
          path,
          line,
          detail: `\`${decl.name}\` ${used ? "is newly exposed to" : "is unused in its own module and imported only by"} ${who}`,
        });
      }
    }
  }
  return rows;
}

export function unusedReexports(
  owned: ReadonlyMap<string, ts.SourceFile>,
  graph: ImportGraph,
  allPaths: ReadonlySet<string>,
): TreeFinding[] {
  const rows: TreeFinding[] = [];
  for (const [path, file] of owned) {
    if (
      isTestPath(path) ||
      fileOptedOut(file) ||
      /(?:^|\/)index\.tsx?$/u.test(path) ||
      graph.starProd.has(path) ||
      graph.starTest.has(path)
    ) {
      continue;
    }
    const imported = importsOf(path, file, allPaths);
    const readFromHere = (name: string): boolean =>
      (graph.prodReaders.get(path)?.get(name)?.size ?? 0) > 0 ||
      (graph.testReaders.get(path)?.get(name)?.size ?? 0) > 0;
    for (const statement of file.statements) {
      if (
        !ts.isExportDeclaration(statement) ||
        statement.exportClause === undefined ||
        !ts.isNamedExports(statement.exportClause)
      ) {
        continue;
      }
      const from =
        statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier)
          ? statement.moduleSpecifier.text
          : null;
      if (from?.startsWith("node:") === true) continue;
      const unread = statement.exportClause.elements.flatMap((el) => {
        const local = (el.propertyName ?? el.name).text;
        const exported = el.name.text;
        return (from === null && !imported.has(local)) || readFromHere(exported) ? [] : [`\`${exported}\``];
      });
      if (unread.length === 0) continue;
      const line = lineOf(file, statement);
      const [verb, them] = unread.length === 1 ? ["is", "it"] : ["are", "them"];
      rows.push({
        kind: "no-unused-reexport",
        path,
        line,
        detail: `${unread.join(", ")} ${verb} re-exported here and no file imports ${them} from this module`,
        places: [{ path, line, end: endLineOf(file, statement) }],
      });
    }
  }
  return rows;
}
