import { dirname, join, relative } from "#src/meta/path.ts";
import { pushTo } from "#src/meta/text.ts";
import { within } from "#tools/runtime/gate.ts";
import * as ts from "typescript5";

function registration(node: ts.CallExpression) {
  if (ts.isCallExpression(node.parent) && node.parent.expression === node) return false;
  let head = node.expression;
  while (ts.isCallExpression(head) || ts.isPropertyAccessExpression(head)) head = head.expression;
  return ts.isIdentifier(head) && /^(?:it|test|describe)$/u.test(head.text);
}

function targetSymbol(checker: ts.TypeChecker, part: ts.Node): ts.Symbol | undefined {
  return ts.isShorthandPropertyAssignment(part)
    ? checker.getShorthandAssignmentValueSymbol(part)
    : checker.getSymbolAtLocation(part);
}

function assignedTargets(node: ts.Node, out: ts.Node[]): void {
  if (ts.isParenthesizedExpression(node)) assignedTargets(node.expression, out);
  else if (ts.isArrayLiteralExpression(node)) {
    for (const el of node.elements) assignedTargets(el, out);
  } else if (ts.isObjectLiteralExpression(node)) {
    for (const prop of node.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) out.push(prop);
      else if (ts.isPropertyAssignment(prop)) assignedTargets(prop.initializer, out);
      else if (ts.isSpreadAssignment(prop)) assignedTargets(prop.expression, out);
    }
  } else if (ts.isSpreadElement(node)) assignedTargets(node.expression, out);
  else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    assignedTargets(node.left, out);
  } else out.push(node);
}

function resolvesLive(root: string, fromDir: string, spec: string, live: ReadonlySet<string>): boolean {
  try {
    const path = relative(root, Bun.resolveSync(spec, fromDir)).replaceAll("\\", "/");
    return (
      !path.startsWith("..") && [...within(root, path, Number.POSITIVE_INFINITY)].some((f) => live.has(f))
    );
  } catch {
    return false;
  }
}

export function orphanBlocks(root: string, suites: readonly string[], live: ReadonlySet<string>) {
  const program = ts.createProgram(
    suites.map((s) => join(root, s)),
    { noLib: true, noResolve: true, allowJs: true, types: [] },
  );
  const checker = program.getTypeChecker();
  const blocks: string[] = [];
  for (const suite of suites) {
    const tree = program.getSourceFile(join(root, suite));
    if (!tree) continue;
    const fromDir = dirname(tree.fileName);
    const linked = new Set<ts.Node>();
    for (const stmt of tree.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        stmt.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword &&
        resolvesLive(root, fromDir, stmt.moduleSpecifier.text, live)
      ) {
        linked.add(stmt);
      }
    }
    const writes = new Map<ts.Symbol, ts.Expression[]>();
    const assignments = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const targets: ts.Node[] = [];
        assignedTargets(node.left, targets);
        for (const part of targets) {
          const symbol = targetSymbol(checker, part);
          if (symbol) pushTo(writes, symbol, node.right);
        }
      }
      ts.forEachChild(node, assignments);
    };
    assignments(tree);
    const connects = (node: ts.Node, seen: Set<ts.Node>): boolean => {
      if (seen.has(node) || ts.isTypeNode(node)) return false;
      seen.add(node);
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] !== undefined &&
        ts.isStringLiteralLike(node.arguments[0]) &&
        resolvesLive(root, fromDir, node.arguments[0].text, live)
      ) {
        return true;
      }
      if (ts.isIdentifier(node) || ts.isShorthandPropertyAssignment(node)) {
        const sym = targetSymbol(checker, node);
        if (sym && writes.get(sym)?.some((rhs) => connects(rhs, seen)) === true) return true;
        for (const decl of sym?.declarations ?? []) {
          const imp = ts.findAncestor(decl, ts.isImportDeclaration);
          if (imp !== undefined) {
            if (linked.has(imp)) return true;
            continue;
          }
          if (ts.isBindingElement(decl)) {
            const varDecl = ts.findAncestor(decl, ts.isVariableDeclaration);
            if (varDecl?.initializer !== undefined && connects(varDecl.initializer, seen)) return true;
          }
          if (connects(decl, seen)) return true;
        }
      }
      if (
        ts.isStringLiteralLike(node) &&
        (live.has(node.text) || live.has(join(dirname(suite), node.text)))
      ) {
        return true;
      }
      return ts.forEachChild(node, (c) => connects(c, seen) || undefined) ?? false;
    };
    const registrationConnects = (call: ts.CallExpression): boolean => {
      const seen = new Set<ts.Node>();
      if (connects(call.expression, seen)) return true;
      return call.arguments.some(
        (arg, index) =>
          !(index === 0 && (ts.isStringLiteralLike(arg) || ts.isTemplateExpression(arg))) &&
          connects(arg, seen),
      );
    };
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && registration(node) && !registrationConnects(node)) {
        blocks.push(`${suite}:${String(tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1)}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  return blocks;
}
