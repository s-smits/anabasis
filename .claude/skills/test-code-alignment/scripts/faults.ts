import { hashJsonValue } from "#src/meta/digest.ts";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { join } from "#src/meta/path.ts";
import { countBy } from "#src/meta/text.ts";
import * as ts from "typescript5";
import { lineOf, scriptKindOf } from "./shared.ts";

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

function edits(node: ts.Node, tree: ts.SourceFile): [number, number, string, string][] {
  const at = (n: ts.Node) => n.getStart(tree);
  const text = (n: ts.Node) => n.getText(tree);
  if (ts.isBinaryExpression(node)) {
    const op = text(node.operatorToken);
    const to = SWAPS[op];
    return to === undefined
      ? []
      : [[at(node.operatorToken), node.operatorToken.getEnd(), to, `${op} -> ${to}`]];
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return [[at(node), at(node.operand), "", "drop !"]];
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
    const to = String(node.kind !== ts.SyntaxKind.TrueKeyword);
    return [[at(node), node.getEnd(), to, `${text(node)} -> ${to}`]];
  }
  if (
    ts.isNumericLiteral(node) &&
    !standsForNone(node) &&
    Number.isFinite(Number(node.text.replaceAll("_", "")))
  ) {
    const value = Number(node.text.replaceAll("_", ""));
    const to = String(value < 10 ? value + 1 : 2 * value);
    return [[at(node), node.getEnd(), `(${to})`, `${node.text} -> ${to}`]];
  }
  if (ts.isIfStatement(node)) return [[at(node), node.getEnd(), ";", "delete if"]];
  if (ts.isConditionalExpression(node)) {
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

function isPureInit(node: ts.Node): boolean {
  if (
    ts.isCallExpression(node) ||
    ts.isNewExpression(node) ||
    ts.isTaggedTemplateExpression(node) ||
    ts.isAwaitExpression(node) ||
    ts.isYieldExpression(node) ||
    ts.isDeleteExpression(node) ||
    ts.isFunctionLike(node) ||
    ts.isPostfixUnaryExpression(node) ||
    (ts.isPrefixUnaryExpression(node) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) ||
    (ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
  ) {
    return false;
  }
  return ts.forEachChild(node, (child) => (isPureInit(child) ? undefined : false)) ?? true;
}

function privateFnOnlyConsts(tree: ts.SourceFile): ReadonlySet<string> {
  const candidates = new Set<string>();
  for (const stmt of tree.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
    const exported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true;
    if (!isConst || exported) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer !== undefined && isPureInit(decl.initializer)) {
        candidates.add(decl.name.text);
      }
    }
  }
  if (candidates.size === 0) return candidates;
  const usedTop = new Set<string>();
  const scanTop = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) {
      if (node.name !== undefined) scanTop(node.name);
      return;
    }
    if (ts.isIdentifier(node) && candidates.has(node.text)) {
      const parent = node.parent;
      const isDeclName = ts.isVariableDeclaration(parent) && parent.name === node;
      const isPropKey =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node);
      if (!isDeclName && !isPropKey) usedTop.add(node.text);
    }
    ts.forEachChild(node, scanTop);
  };
  scanTop(tree);
  return new Set([...candidates].filter((name) => !usedTop.has(name)));
}

export function mutantsOf(root: string, file: string): Mutant[] {
  const source = readFileSync(join(root, file), "utf8");
  const lines = source.split("\n");
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  const fnConsts = privateFnOnlyConsts(tree);
  const found: Omit<Mutant, "id">[] = [];
  const names: string[] = [];
  const pathOf = (node: ts.SignatureDeclaration | ts.ClassLikeDeclaration, outer: string): string => {
    const { parent } = node;
    const named = ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent) ? parent : node;
    const name = ts.isConstructorDeclaration(node)
      ? "constructor"
      : ts.getNameOfDeclaration(named)?.getText(tree);
    const kind = ts.isGetAccessor(node) ? "get " : ts.isSetAccessor(node) ? "set " : "";
    if (name === undefined) return outer;
    return `${outer === "<module>" ? "" : `${outer}.`}${kind}${name}`;
  };
  const visit = (node: ts.Node, fn: string, fnOnly: boolean): void => {
    if (inert(node)) return;
    const nextFnOnly =
      fnOnly ||
      (ts.isVariableDeclaration(node) &&
        ts.isVariableDeclarationList(node.parent) &&
        ts.isVariableStatement(node.parent.parent) &&
        node.parent.parent.parent === tree &&
        ts.isIdentifier(node.name) &&
        fnConsts.has(node.name.text));
    for (const [start, end, text, label] of edits(node, tree)) {
      const line = lineOf(tree, start);
      names.push(hashJsonValue([fn, lines[line - 1]?.trim() ?? "", node.getText(tree), label]).slice(0, 10));
      found.push({ file, line, label, start, end, text, fn, fnOnly: nextFnOnly });
    }
    if (ts.isFunctionLike(node)) {
      const innerFn = pathOf(node, fn);
      ts.forEachChild(node, (child) => {
        const isComputedName = child === node.name;
        visit(child, isComputedName ? fn : innerFn, isComputedName ? nextFnOnly : true);
      });
      return;
    }
    const wraps =
      fn === "<module>" &&
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      !ts.isFunctionLike(node.initializer) &&
      !ts.isClassLike(node.initializer);
    const owner = wraps ? node.name.getText(tree) : ts.isClassLike(node) ? pathOf(node, fn) : fn;
    ts.forEachChild(node, (child) => visit(child, owner, nextFnOnly));
  };
  visit(tree, "<module>", false);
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
