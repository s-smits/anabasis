import { hashJsonValue } from "#src/meta/digest.ts";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { join } from "#src/meta/path.ts";
import { countBy } from "#src/meta/text.ts";
import * as ts from "typescript5";
import { lineOf, MODULE, scopeWithin, scriptKindOf } from "./shared.ts";

export interface Mutant {
  readonly id: string;
  readonly file: string;
  readonly line: number;
  readonly label: string;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly fn: string;
  readonly fnOnly: boolean;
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

export function mutantsOf(root: string, file: string): Mutant[] {
  if (file === MAC_ONLY) return [];
  const source = readFileSync(join(root, file), "utf8");
  const lines = source.split("\n");
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  const found: Omit<Mutant, "id">[] = [];
  const names: string[] = [];
  const visit = (node: ts.Node, fn: string, fnOnly: boolean): void => {
    if (inert(node)) return;
    for (const [start, end, text, label] of edits(node, tree)) {
      const line = lineOf(tree, start);
      names.push(hashJsonValue([fn, lines[line - 1]?.trim() ?? "", node.getText(tree), label]).slice(0, 10));
      found.push({ file, line, label, start, end, text, fn, fnOnly });
    }
    const scope = scopeWithin(node, fn, tree);
    ts.forEachChild(node, (child) => {
      const outside = !ts.isFunctionLike(node) || child === node.name;
      visit(child, ts.isFunctionLike(node) && outside ? fn : scope, outside ? fnOnly : true);
    });
  };
  visit(tree, MODULE, false);
  const [alike, seen] = [countBy(names, (name) => name), new Map<string, number>()];
  return found.map((one, at) => {
    const name = names[at] ?? "";
    const place = (seen.get(name) ?? 0) + 1;
    seen.set(name, place);
    const many = alike[name] ?? 1;
    const twin = many === 1 ? "" : `-${String(place)}of${String(many)}`;
    return { ...one, id: `${file}:${name}${twin}:${one.label}` };
  });
}

export const mutantsById = (root: string, file: string): ReadonlyMap<string, Mutant> =>
  new Map((existsSync(join(root, file)) ? mutantsOf(root, file) : []).map((one) => [one.id, one]));

export function mutantIds(root: string, file: string, lines?: ReadonlySet<number>) {
  return new Set(
    mutantsOf(root, file)
      .filter((m) => lines === undefined || lines.has(m.line))
      .map((m) => m.id),
  );
}

export function collectMutantTasks<
  J extends { readonly file: string; readonly out: string; readonly ids?: ReadonlySet<string> },
>(root: string, jobs: readonly J[]) {
  const tasks = jobs.flatMap((job) => {
    const mutants = mutantsOf(root, job.file).filter(({ id }) => job.ids?.has(id) ?? true);
    const wanted = [...(job.ids ?? [])].filter((id) => id.startsWith(`${job.file}:`));
    const stale = wanted.length - mutants.length;
    if (stale > 0) {
      console.error(
        `stale --only IDs in ${job.file}: ${String(stale)}/${String(wanted.length)} matched no current mutant (code moved since recorded)`,
      );
    }
    return mutants.map((mutant) => ({ mutant, job }));
  });
  if (tasks.length === 0 && jobs.some(({ ids }) => ids !== undefined && ids.size > 0)) {
    throw new Error("none of the IDs asked for is a mutant of these files, so nothing ran");
  }
  return tasks;
}
