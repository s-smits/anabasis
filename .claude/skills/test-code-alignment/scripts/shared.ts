import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { join } from "#src/meta/path.ts";
import { compareCodeUnits } from "#src/meta/stable-json.ts";
import * as ts from "typescript5";

export interface NamedFunction {
  readonly file: string;
  readonly name: string;
  readonly declLine: number;
  readonly firstBodyLine: number;
  readonly endLine: number;
  readonly ambiguousSigLine: boolean;
}

export interface SurvivorCluster {
  readonly file: string;
  readonly fn: string;
  readonly declLine: number;
  readonly survived: number;
  readonly fileSurvived: number;
  readonly fileTotal: number;
  readonly commitR: boolean;
}

const SCRUB_LOCAL_ENV = new Set([
  "ANA_HOSTS",
  "EVAL_RUNNER",
  "ANA_RUN_HOSTS",
  "ANA_RUNNER_SPARE_HELD",
  "CLAUDECODE",
  "AGENT",
  "REPL_ID",
  "GITHUB_ACTIONS",
]);

export const cleanLocalTestEnv = (runTmp: string): Record<string, string> => ({
  ...Object.fromEntries(
    Object.entries(Bun.env).flatMap(([k, v]) => (v !== undefined && !SCRUB_LOCAL_ENV.has(k) ? [[k, v]] : [])),
  ),
  TMPDIR: runTmp,
  ANA_RUNNER_ACTIVE: "1",
  ANA_CHECK_HOST: "here",
});

const lineOf = (tree: ts.SourceFile, pos: number): number => tree.getLineAndCharacterOfPosition(pos).line + 1;
const scriptKindOf = (file: string): ts.ScriptKind =>
  file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;

function unwrapInit(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isParenthesizedExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function arrowSpan(tree: ts.SourceFile, declNode: ts.Node, init: ts.ArrowFunction | ts.FunctionExpression) {
  const declLine = lineOf(tree, declNode.getStart(tree));
  const sigEndLine = ts.isArrowFunction(init)
    ? lineOf(tree, init.equalsGreaterThanToken.getEnd())
    : lineOf(tree, init.body.getStart(tree));
  const bodyStart = lineOf(tree, init.body.getStart(tree));
  const endLine = lineOf(tree, init.body.getEnd());
  if (ts.isBlock(init.body)) {
    const first = init.body.statements[0];
    const afterSig = init.body.statements.find((stmt) => lineOf(tree, stmt.getStart(tree)) > sigEndLine);
    const firstBodyLine = afterSig === undefined ? bodyStart + 1 : lineOf(tree, afterSig.getStart(tree));
    const ambiguousSigLine =
      first === undefined || lineOf(tree, first.getStart(tree)) <= sigEndLine || firstBodyLine > endLine;
    return { declLine, firstBodyLine, endLine, ambiguousSigLine };
  }
  const firstBodyLine = bodyStart > sigEndLine ? bodyStart : sigEndLine + 1;
  return { declLine, firstBodyLine, endLine, ambiguousSigLine: bodyStart <= sigEndLine };
}

export function functionsOf(root: string, file: string): NamedFunction[] {
  const source = readFileSync(join(root, file), "utf8");
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  const found: NamedFunction[] = [];
  const pushBlock = (name: string, declNode: ts.Node, body: ts.Block): void => {
    const declLine = lineOf(tree, declNode.getStart(tree));
    const firstStmt = body.statements[0];
    const firstBodyLine =
      firstStmt === undefined ? lineOf(tree, body.getStart(tree)) : lineOf(tree, firstStmt.getStart(tree));
    found.push({
      file,
      name,
      declLine,
      firstBodyLine,
      endLine: lineOf(tree, body.getEnd()),
      ambiguousSigLine: false,
    });
  };
  const visit = (node: ts.Node, className: string | null, fnScope: string | null): void => {
    if (ts.isFunctionDeclaration(node) && node.body !== undefined) {
      const name = `${fnScope === null ? "" : `${fnScope}.`}${node.name?.text ?? "<default>"}`;
      pushBlock(name, node, node.body);
      ts.forEachChild(node, (child) => visit(child, className, name));
      return;
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const nextClass = node.name?.text ?? `<class>@${String(lineOf(tree, node.getStart(tree)))}`;
      ts.forEachChild(node, (child) => visit(child, nextClass, null));
      return;
    }
    if (
      className !== null &&
      ts.isClassLike(node.parent) &&
      (ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node) ||
        ts.isConstructorDeclaration(node)) &&
      node.body !== undefined
    ) {
      const member = ts.isConstructorDeclaration(node)
        ? "constructor"
        : ts.isGetAccessorDeclaration(node)
          ? `get ${node.name.getText(tree)}`
          : ts.isSetAccessorDeclaration(node)
            ? `set ${node.name.getText(tree)}`
            : node.name.getText(tree);
      const name = `${className}.${member}`;
      pushBlock(name, node, node.body);
      ts.forEachChild(node, (child) => visit(child, className, name));
      return;
    }
    if (
      className !== null &&
      ts.isClassLike(node.parent) &&
      ts.isPropertyDeclaration(node) &&
      node.initializer !== undefined
    ) {
      const init = unwrapInit(node.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        const name = `${className}.${node.name.getText(tree)}`;
        found.push({ file, name, ...arrowSpan(tree, node, init) });
        ts.forEachChild(init, (child) => visit(child, className, name));
        return;
      }
    } else if (ts.isVariableStatement(node) && node.parent === tree) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer !== undefined) {
          const init = unwrapInit(decl.initializer);
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
            const name = decl.name.text;
            found.push({ file, name, ...arrowSpan(tree, decl, init) });
            ts.forEachChild(init, (child) => visit(child, className, name));
            continue;
          }
        }
        ts.forEachChild(decl, (child) => visit(child, className, fnScope));
      }
      return;
    }
    ts.forEachChild(node, (child) => visit(child, className, fnScope));
  };
  visit(tree, null, null);
  return found;
}

export function survivorClusters(
  root: string,
  survived: readonly { readonly file: string; readonly line: number }[],
  totalsByFile: ReadonlyMap<string, number>,
): SurvivorCluster[] {
  const byFile = Map.groupBy(survived, (row) => row.file);
  const out: SurvivorCluster[] = [];
  for (const [file, rows] of byFile) {
    const fns = existsSync(join(root, file)) ? functionsOf(root, file) : [];
    const ownerOf = (line: number): NamedFunction | undefined =>
      fns
        .filter((fn) => line >= fn.declLine && line <= fn.endLine)
        .toSorted((a, b) => a.endLine - a.declLine - (b.endLine - b.declLine))[0];
    const fileTotal = totalsByFile.get(file) ?? rows.length;
    const byFn = Map.groupBy(rows, (row) => ownerOf(row.line)?.name ?? "<module>");
    for (const [fn, group] of byFn) {
      const declLine = Math.min(...group.map((row) => ownerOf(row.line)?.declLine ?? row.line));
      const commitR =
        group.length >= 5 ||
        rows.length >= 10 ||
        (rows.length >= 2 && fileTotal > 0 && rows.length / fileTotal >= 0.2);
      out.push({ file, fn, declLine, survived: group.length, fileSurvived: rows.length, fileTotal, commitR });
    }
  }
  return out.toSorted(
    (a, b) => b.survived - a.survived || compareCodeUnits(a.file, b.file) || a.declLine - b.declLine,
  );
}
