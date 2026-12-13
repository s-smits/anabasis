import { dirname, join, relative } from "#src/meta/path.ts";
import { within } from "#tools/runtime/gate.ts";
import * as ts from "typescript5";

const ARRAY_SPAWNS = new Set([
  "spawn",
  "spawnSync",
  "capturedSpawn",
  "runSync",
  "runCaptured",
  "runTextSync",
  "runTextSyncOrThrow",
  "runTextOrThrow",
]);
const TWO_ARG_SPAWNS = new Set(["execFileSync", "execTextSync", "spawnTextSync"]);

const SPAWN_CALLS = new Set([
  ...ARRAY_SPAWNS,
  ...TWO_ARG_SPAWNS,
  "runScript",
  "runScriptAsync",
  "capturedExecPath",
  "child_process",
]);
export const SPAWN_HINT_RE = new RegExp(`\\b(?:${[...SPAWN_CALLS].join("|")})\\b`, "u");

function registration(node: ts.CallExpression) {
  if (ts.isCallExpression(node.parent) && node.parent.expression === node) return false;
  let head = node.expression;
  while (ts.isCallExpression(head) || ts.isPropertyAccessExpression(head)) head = head.expression;
  return ts.isIdentifier(head) && /^(?:it|test|describe)$/u.test(head.text);
}

const staticStr = (node: ts.Node): string | null =>
  ts.isStringLiteralLike(node) && !node.text.includes("\n") ? node.text : null;

const calleeName = (expr: ts.Expression): string | null =>
  ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text : null;

function collectJoinArgPaths(node: ts.CallExpression, out: string[]): void {
  const name = calleeName(node.expression);
  if (name !== "join" && name !== "resolve") return;
  let parts: string[] = [];
  for (const arg of node.arguments) {
    const lit = staticStr(arg);
    if (lit !== null) parts.push(lit);
    else if (parts.length > 0) {
      out.push(parts.join("/"));
      parts = [];
    }
  }
  if (parts.length > 0) out.push(parts.join("/"));
}

function singleFileChecker(tree: ts.SourceFile): ts.TypeChecker {
  const host: ts.CompilerHost = {
    getSourceFile: (name) => (name === tree.fileName ? tree : undefined),
    writeFile: () => undefined,
    getDefaultLibFileName: () => "",
    useCaseSensitiveFileNames: () => true,
    getCanonicalFileName: (name) => name,
    getCurrentDirectory: () => "",
    getNewLine: () => "\n",
    fileExists: (name) => name === tree.fileName,
    readFile: () => undefined,
  };
  return ts
    .createProgram([tree.fileName], { noLib: true, noResolve: true, allowJs: true, types: [] }, host)
    .getTypeChecker();
}

function cmdFromObject(obj: ts.ObjectLiteralExpression): readonly ts.Node[] {
  const explicit = obj.properties.flatMap<ts.Node>((prop) => {
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "cmd") return [prop];
    if (
      ts.isPropertyAssignment(prop) &&
      ((ts.isIdentifier(prop.name) && prop.name.text === "cmd") ||
        (ts.isStringLiteral(prop.name) && prop.name.text === "cmd"))
    ) {
      return [prop.initializer];
    }
    return [];
  });
  return explicit.length > 0
    ? explicit
    : obj.properties.filter(ts.isSpreadAssignment).map((prop) => prop.expression);
}

function commandArgsOf(call: ts.CallExpression, name: string): readonly ts.Expression[] {
  if (ARRAY_SPAWNS.has(name)) return call.arguments[0] === undefined ? [] : [call.arguments[0]];
  if (TWO_ARG_SPAWNS.has(name)) return call.arguments.slice(0, 2);
  return call.arguments.filter((arg) => !ts.isObjectLiteralExpression(arg));
}

function enclosingFnSymbol(param: ts.ParameterDeclaration, checker: ts.TypeChecker): ts.Symbol | undefined {
  const fn = param.parent;
  if (ts.isFunctionDeclaration(fn) && fn.name !== undefined) return checker.getSymbolAtLocation(fn.name);
  if (
    (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) &&
    ts.isVariableDeclaration(fn.parent) &&
    ts.isIdentifier(fn.parent.name)
  ) {
    return checker.getSymbolAtLocation(fn.parent.name);
  }
  return undefined;
}

export function parseLiterals(file: string, source: string) {
  const tree = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  let spawns = false;
  const spawnLines = new Set<number>();
  const [strings, joinedPaths, codeChunks]: [string[], string[], string[]] = [[], [], []];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isIdentifier(node) && SPAWN_CALLS.has(node.text)) spawns = true;
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      codeChunks.push(node.text);
      if (staticStr(node) !== null) strings.push(node.text);
    } else if (ts.isCallExpression(node)) {
      collectJoinArgPaths(node, joinedPaths);
      const callee = calleeName(node.expression);
      if (callee !== null && SPAWN_CALLS.has(callee)) {
        spawnLines.add(tree.getLineAndCharacterOfPosition(node.expression.getStart(tree)).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  const spawnLit = spawns ? spawnPathLiterals(tree) : { strings: [], joinedPaths: [] };
  return {
    spawns,
    spawnLines,
    strings,
    joinedPaths,
    spawnStrings: spawnLit.strings,
    spawnJoined: spawnLit.joinedPaths,
    codeChunks,
  };
}

function spawnPathLiterals(tree: ts.SourceFile) {
  const checker = singleFileChecker(tree);
  const callsByFn = new Map<ts.Symbol, ts.CallExpression[]>();
  const writesBySym = new Map<ts.Symbol, ts.Expression[]>();
  const spawnExprs: ts.Expression[] = [];
  const index = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name !== null && SPAWN_CALLS.has(name)) spawnExprs.push(...commandArgsOf(node, name));
      if (ts.isIdentifier(node.expression)) {
        const sym = checker.getSymbolAtLocation(node.expression);
        if (sym !== undefined) callsByFn.set(sym, [...(callsByFn.get(sym) ?? []), node]);
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const targets: ts.Node[] = [];
      assignedTargets(node.left, targets);
      for (const part of targets) {
        const sym = targetSymbol(checker, part);
        if (sym !== undefined) writesBySym.set(sym, [...(writesBySym.get(sym) ?? []), node.right]);
      }
    }
    ts.forEachChild(node, index);
  };
  index(tree);
  const [strings, joinedPaths]: [string[], string[]] = [[], []];
  const seen = new Set<ts.Node>();
  function collectParam(decl: ts.ParameterDeclaration): void {
    if (decl.initializer !== undefined) collect(decl.initializer);
    const fnSym = enclosingFnSymbol(decl, checker);
    const idx = decl.parent.parameters.indexOf(decl);
    if (fnSym === undefined || idx < 0) return;
    for (const call of callsByFn.get(fnSym) ?? []) {
      const passed =
        decl.dotDotDotToken !== undefined ? call.arguments.slice(idx) : call.arguments.slice(idx, idx + 1);
      for (const arg of passed) collect(arg);
    }
  }
  function collectSym(sym: ts.Symbol | undefined): void {
    if (sym === undefined) return;
    for (const rhs of writesBySym.get(sym) ?? []) collect(rhs);
    for (const decl of sym.declarations ?? []) {
      if (
        ts.isVariableDeclaration(decl) &&
        decl.initializer !== undefined &&
        !ts.isFunctionLike(decl.initializer)
      ) {
        collect(decl.initializer);
      } else if (ts.isParameter(decl)) collectParam(decl);
    }
  }
  function collect(node: ts.Node): void {
    if (seen.has(node) || ts.isTypeNode(node)) return;
    seen.add(node);
    if (ts.isObjectLiteralExpression(node)) {
      for (const child of cmdFromObject(node)) collect(child);
      return;
    }
    if (ts.isShorthandPropertyAssignment(node)) {
      collectSym(checker.getShorthandAssignmentValueSymbol(node));
      return;
    }
    const lit = staticStr(node);
    if (lit !== null) strings.push(lit);
    else if (ts.isCallExpression(node)) collectJoinArgPaths(node, joinedPaths);
    else if (ts.isIdentifier(node)) collectSym(checker.getSymbolAtLocation(node));
    ts.forEachChild(node, collect);
  }
  for (const expr of spawnExprs) collect(expr);
  return { strings, joinedPaths };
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
          if (symbol) writes.set(symbol, [...(writes.get(symbol) ?? []), node.right]);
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
