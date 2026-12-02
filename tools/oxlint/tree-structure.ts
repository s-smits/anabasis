import * as ts from "typescript5";
import {
  bare,
  endLineOf,
  type ImportGraph,
  importsOf,
  isExported,
  isFunctionValue,
  isTestPath,
  lineOf,
  OPTED_OUT,
} from "./tree-ast.ts";
import type { TreeFinding } from "./tree-findings.ts";

interface ExportedDecl {
  readonly name: string;
  readonly localName: string;
  readonly node: ts.Identifier;
  readonly role: "callable" | "other";
}

const K = ts.SyntaxKind;

const isDefaultExport = (node: ts.Node): boolean =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((one) => one.kind === K.DefaultKeyword);

function fileOptedOut(file: ts.SourceFile): boolean {
  return OPTED_OUT.test(file.text.slice(0, file.statements[0]?.getStart(file)));
}

function localExportAliases(file: ts.SourceFile): Map<string, string[]> {
  const aliases = new Map<string, string[]>();
  for (const statement of file.statements) {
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
      const list = aliases.get(local);
      if (list === undefined) aliases.set(local, [el.name.text]);
      else list.push(el.name.text);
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
    const directNames = visibility === "default" ? ["default"] : visibility === "direct" ? [node.text] : [];
    for (const exportedName of [...directNames, ...(aliases.get(node.text) ?? [])]) {
      if (seen.has(exportedName)) continue;
      seen.add(exportedName);
      out.push({ name: exportedName, localName: node.text, node, role });
    }
  };
  for (const statement of file.statements) {
    const exportedKind = isDefaultExport(statement) ? "default" : "direct";
    const visibility = isExported(statement) ? exportedKind : "aliased";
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
      const parent = node.parent;
      const ignored =
        ts.isExportSpecifier(parent) ||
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

export function deadExports(owned: ReadonlyMap<string, ts.SourceFile>, graph: ImportGraph): TreeFinding[] {
  const rows: TreeFinding[] = [];
  for (const [path, file] of owned) {
    if (isTestPath(path) || fileOptedOut(file)) continue;
    for (const decl of exportedDecls(file)) {
      const prod = graph.starProd.has(path) ? 1 : (graph.prodReaders.get(path)?.get(decl.name)?.size ?? 0);
      const tests = graph.starTest.has(path) ? 1 : (graph.testReaders.get(path)?.get(decl.name)?.size ?? 0);
      if (prod > 0) continue;
      const line = lineOf(file, decl.node);
      if (tests === 0) {
        rows.push({
          kind: "no-unused-export",
          path,
          line,
          detail: `\`${decl.name}\` is exported and no other module imports it; drop \`export\` or delete it`,
        });
      } else if (decl.role === "callable" && selfUses(file, decl.localName, decl.node) === 0) {
        const testFiles = [...(graph.testReaders.get(path)?.get(decl.name) ?? [])].toSorted();
        const who =
          testFiles.length === 1
            ? (testFiles[0] ?? "tests")
            : tests === 1
              ? "1 test file"
              : `${String(tests)} test files`;
        rows.push({
          kind: "no-test-only-export",
          path,
          line,
          detail: `\`${decl.name}\` is unused in its own module and imported only by ${who}`,
        });
      }
    }
  }
  return rows;
}

function unusedReexportsIn(
  path: string,
  file: ts.SourceFile,
  graph: ImportGraph,
  allPaths: ReadonlySet<string>,
): TreeFinding[] {
  const imported = importsOf(path, file, allPaths);
  const readFromHere = (name: string): boolean =>
    (graph.prodReaders.get(path)?.get(name)?.size ?? 0) > 0 ||
    (graph.testReaders.get(path)?.get(name)?.size ?? 0) > 0;
  const rows: TreeFinding[] = [];
  for (const statement of file.statements) {
    if (!ts.isExportDeclaration(statement) || statement.exportClause === undefined) continue;
    if (!ts.isNamedExports(statement.exportClause)) continue;
    const from =
      statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier)
        ? statement.moduleSpecifier.text
        : null;
    if (from?.startsWith("node:") === true) continue;
    const unread = statement.exportClause.elements.flatMap((el) => {
      const local = (el.propertyName ?? el.name).text;
      const exported = el.name.text;
      if (from === null && !imported.has(local)) return [];
      return readFromHere(exported) ? [] : [`\`${exported}\``];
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
  return rows;
}

export function unusedReexports(
  owned: ReadonlyMap<string, ts.SourceFile>,
  graph: ImportGraph,
  allPaths: ReadonlySet<string>,
): TreeFinding[] {
  const rows: TreeFinding[] = [];
  for (const [path, file] of owned) {
    if (isTestPath(path) || fileOptedOut(file) || /(?:^|\/)index\.tsx?$/u.test(path)) continue;
    if (graph.starProd.has(path) || graph.starTest.has(path)) continue;
    rows.push(...unusedReexportsIn(path, file, graph, allPaths));
  }
  return rows;
}
