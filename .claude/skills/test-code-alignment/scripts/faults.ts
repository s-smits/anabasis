import { hashJsonValue } from "#src/meta/digest.ts";
import { readFileSync } from "#src/meta/filesystem.ts";
import { join } from "#src/meta/path.ts";
import { countBy } from "#src/meta/text.ts";
import * as ts from "typescript5";

export interface Fault {
  readonly id: string;
  readonly file: string;
  readonly line: number;
  readonly label: string;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly fn: string;
  readonly code: string;
  readonly source: string;
  readonly sealed: boolean;
}

export interface NamedFunction {
  readonly file: string;
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly declLine: number;
  readonly endLine: number;
  readonly body: { readonly start: number; readonly end: number; readonly block: boolean };
}

export const scriptKindOf = (file: string) => (file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
export const lineOf = (tree: ts.SourceFile, pos: number) => tree.getLineAndCharacterOfPosition(pos).line + 1;

export const MODULE = "<module>";

export function scopeWithin(node: ts.Node, outer: string, tree: ts.SourceFile): string {
  if (!ts.isFunctionLike(node) && !ts.isClassLike(node)) {
    if (outer !== MODULE || !ts.isVariableDeclaration(node) || node.initializer === undefined) return outer;
    const named = ts.isFunctionLike(node.initializer) || ts.isClassLike(node.initializer);
    return named ? outer : node.name.getText(tree);
  }
  const { parent } = node;
  const named = ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent) ? parent : node;
  const name = ts.isConstructorDeclaration(node)
    ? "constructor"
    : ts.getNameOfDeclaration(named)?.getText(tree);
  const kind = ts.isGetAccessor(node) ? "get " : ts.isSetAccessor(node) ? "set " : "";
  if (name === undefined) return outer;
  return `${outer === MODULE ? "" : `${outer}.`}${kind}${name}`;
}

export function functionsOf(root: string, file: string): NamedFunction[] {
  const tree = ts.createSourceFile(
    file,
    readFileSync(join(root, file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    scriptKindOf(file),
  );
  const found: NamedFunction[] = [];
  const visit = (node: ts.Node, outer: string): void => {
    const scope = scopeWithin(node, outer, tree);
    const body = ts.isFunctionLike(node) && "body" in node ? node.body : undefined;
    if (scope !== outer && body !== undefined) {
      const [start, end] = [node.getStart(tree), node.getEnd()];
      found.push({
        file,
        name: scope,
        start,
        end,
        declLine: lineOf(tree, start),
        endLine: lineOf(tree, end),
        body: { start: body.getStart(tree), end: body.getEnd(), block: ts.isBlock(body) },
      });
    }
    ts.forEachChild(node, (child) => visit(child, scope));
  };
  visit(tree, MODULE);
  const names = Map.groupBy(found, (fn) => fn.name);
  return found.map((fn) =>
    names.get(fn.name)?.length === 1 ? fn : { ...fn, name: `${fn.name}@${String(fn.start)}` },
  );
}

const SWAPS: Readonly<Record<string, string>> = {
  "<": "<=",
  "<=": "<",
  ">": ">=",
  ">=": ">",
  "===": "!==",
  "!==": "===",
  "&&": "||",
  "||": "&&",
  "+": "-",
  "-": "+",
  "??": "&&",
};
const WAITS_AND_SIZES_FROM = 1000;
const MAC_ONLY = "src/meta/darwin.ts";
const isSentence = (n: ts.Node): boolean =>
  ts.isParenthesizedExpression(n)
    ? isSentence(n.expression)
    : ts.isConditionalExpression(n)
      ? isSentence(n.whenTrue) && isSentence(n.whenFalse)
      : /\p{L}\S*\s+\S*\p{L}/u.test(
          ts.isTemplateExpression(n)
            ? [n.head, ...n.templateSpans.map(({ literal }) => literal)].map(({ text }) => text).join("0")
            : ts.isStringLiteralLike(n)
              ? n.text
              : "",
        );

const inert = (n: ts.Node) =>
  ts.isTypeNode(n) ||
  ts.isImportDeclaration(n) ||
  ts.isTemplateExpression(n) ||
  ts.isInterfaceDeclaration(n) ||
  ts.isTypeAliasDeclaration(n) ||
  (ts.isCallExpression(n) &&
    ts.isPropertyAccessExpression(n.expression) &&
    ts.isIdentifier(n.expression.expression) &&
    n.expression.expression.text === "console");

const standsForNone = (node: ts.NumericLiteral) => {
  const { parent } = node;
  if (node.text !== "1" || !ts.isPrefixUnaryExpression(parent)) return false;
  if (parent.operator !== ts.SyntaxKind.MinusToken) return false;
  const { parent: around } = parent;
  return (
    (ts.isBinaryExpression(around) &&
      around.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
      around.right === parent) ||
    (ts.isConditionalExpression(around) && around.condition !== parent)
  );
};

const holdsValue = (node: ts.Node) =>
  ts.isNumericLiteral(node) ||
  ts.isArrayLiteralExpression(node) ||
  ts.isObjectLiteralExpression(node) ||
  ts.isPropertyAssignment(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isPrefixUnaryExpression(node) ||
  ts.isBinaryExpression(node) ||
  ts.isCallExpression(node) ||
  ts.isNewExpression(node);

function isSetting(node: ts.NumericLiteral): boolean {
  let at: ts.Node = node;
  while (holdsValue(at)) at = at.parent;
  return ts.isVariableDeclaration(at) && ts.isSourceFile(at.parent.parent.parent);
}

const readsClock = (node: ts.Node): boolean =>
  (ts.isCallExpression(node) &&
    node.arguments.length === 0 &&
    /(?:\.now|^ownSeconds)$/u.test(node.expression.getText())) ||
  node.getChildren().some(readsClock);
const movesEdge = (op: string, to: string) => op === `${to}=` || to === `${op}=`;

const isForm = (node: ts.Node, { parent } = node): boolean =>
  ts.isCallExpression(parent)
    ? /stringify$/iu.test(parent.expression.getText()) && parent.arguments[0] !== node
    : ts.isPropertyAssignment(parent) &&
      ts.isCallExpression(parent.parent.parent) &&
      (parent.name.getText() === "flush" || /^Type\.\w+$/u.test(parent.parent.parent.expression.getText()));

function edits(node: ts.Node, tree: ts.SourceFile): [number, number, string, string][] {
  const at = (n: ts.Node) => n.getStart(tree);
  const text = (n: ts.Node) => n.getText(tree);
  if (ts.isBinaryExpression(node)) {
    const op = text(node.operatorToken);
    const to = SWAPS[op];
    return to === undefined || (movesEdge(op, to) && readsClock(node))
      ? []
      : [[at(node.operatorToken), node.operatorToken.getEnd(), to, `${op} -> ${to}`]];
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return [[at(node), at(node.operand), "", "drop !"]];
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
    if (isForm(node)) return [];
    const to = String(node.kind !== ts.SyntaxKind.TrueKeyword);
    return [[at(node), node.getEnd(), to, `${text(node)} -> ${to}`]];
  }
  if (ts.isNumericLiteral(node) && !standsForNone(node) && !isSetting(node) && !isForm(node)) {
    const value = Number(node.text);
    if (value >= WAITS_AND_SIZES_FROM) return [];
    const to = String(value < 10 ? value + 1 : 2 * value);
    return [[at(node), node.getEnd(), `(${to})`, `${node.text} -> ${to}`]];
  }
  if (ts.isIfStatement(node)) return [[at(node), node.getEnd(), ";", "delete if"]];
  if (ts.isConditionalExpression(node)) {
    if (isSentence(node)) return [];
    return [
      [
        at(node),
        node.getEnd(),
        `(${text(node.condition)}) ? (${text(node.whenFalse)}) : (${text(node.whenTrue)})`,
        "swap ?:",
      ],
    ];
  }
  const rows = ts.isArrayLiteralExpression(node) ? node.elements : [];
  const isRow = (e: ts.Expression) =>
    ts.isObjectLiteralExpression(e) && e.properties.some((p) => p.name?.getText(tree) === "code");
  if (rows.length < 3 || !rows.every(isRow)) return [];
  return rows.flatMap((one, i): [number, number, string, string][] => {
    const next = rows[i + 1];
    const del: [number, number, string, string] = [
      at(one),
      one.getEnd(),
      '{ code: "deleted", move: () => null }',
      `delete row ${String(i)}`,
    ];
    return next === undefined
      ? [del]
      : [
          del,
          [at(one), next.getEnd(), `${text(next)}, ${text(one)}`, `swap rows ${String(i)},${String(i + 1)}`],
        ];
  });
}

// SAFETY: a written return type keeps what a body does from changing any type outside it; a constructor and a parameter's default can still set one.
const seals = (node: ts.Node, child: ts.Node): boolean =>
  ts.isFunctionLike(node) &&
  !ts.isConstructorDeclaration(node) &&
  node.type !== undefined &&
  "body" in node &&
  child === node.body;

const unitOf = (node: ts.Node, tree: ts.SourceFile, outer: ts.Node | undefined) =>
  node.parent === tree || (outer !== undefined && outer === node.parent && ts.isClassLike(outer))
    ? node
    : outer;

export function faultsOf(root: string, file: string): Fault[] {
  if (file === MAC_ONLY) return [];
  const text = readFileSync(join(root, file), "utf8");
  const lines = text.split("\n");
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  const [found, codes] = [new Array<Fault>(), new Map<ts.Node, string>()];
  const codeOf = (unit: ts.Node) => {
    const code = codes.get(unit) ?? hashJsonValue(unit.getText(tree)).slice(0, 10);
    codes.set(unit, code);
    return code;
  };
  const visit = (node: ts.Node, fn: string, outer: ts.Node | undefined, sealed: boolean): void => {
    if (inert(node)) return;
    const unit = unitOf(node, tree, outer) ?? node;
    for (const [start, end, put, label] of edits(node, tree)) {
      const line = lineOf(tree, start);
      const source = lines[line - 1]?.trim() ?? "";
      const id = hashJsonValue([fn, source, node.getText(tree), label]).slice(0, 10);
      found.push({ id, file, line, label, start, end, text: put, fn, code: codeOf(unit), source, sealed });
    }
    const scope = scopeWithin(node, fn, tree);
    ts.forEachChild(node, (child) => {
      const outside = ts.isFunctionLike(node) && child === node.name;
      visit(child, outside ? fn : scope, unit, sealed || seals(node, child));
    });
  };
  ts.forEachChild(tree, (child) => visit(child, MODULE, undefined, false));
  const [alike, seen] = [countBy(found, ({ id }) => id), new Map<string, number>()];
  return found.map((one) => {
    const place = (seen.get(one.id) ?? 0) + 1;
    seen.set(one.id, place);
    const many = alike[one.id] ?? 1;
    const twin = many === 1 ? "" : `-${String(place)}of${String(many)}`;
    return { ...one, id: `${file}:${one.id}${twin}:${one.label}` };
  });
}
