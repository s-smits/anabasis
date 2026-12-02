import type { ESTree } from "@oxlint/plugins";

// oxlint-disable-next-line typescript/consistent-type-definitions -- a type alias stays assignable to the plugin's visitor, whose index signature an interface does not meet
type StatementLists = {
  Program: (node: ESTree.Program) => void;
  BlockStatement: (node: ESTree.BlockStatement) => void;
  SwitchCase: (node: ESTree.SwitchCase) => void;
};

type LiteralValue = Extract<ESTree.Node, { type: "Literal" }>["value"];
type NamedBinding = ESTree.VariableDeclarator & { id: ESTree.BindingIdentifier; init: ESTree.Expression };

export function isNamedMember(
  node: ESTree.Node,
): node is ESTree.StaticMemberExpression | ESTree.PrivateFieldExpression {
  return node.type === "MemberExpression" && !node.computed;
}

export function identifierName(node: ESTree.Node | null | undefined): string | null {
  return node?.type === "Identifier" ? node.name : null;
}

export function bindingName(node: ESTree.Node | null | undefined): string | null {
  return node?.type === "AssignmentPattern" ? bindingName(node.left) : identifierName(node);
}

export function propertyName(node: ESTree.Node | null | undefined): string | null {
  return node?.type === "MemberExpression" && !node.computed ? identifierName(node.property) : null;
}

export function memberObject(node: ESTree.Node | null | undefined): ESTree.Node | null {
  return node?.type === "MemberExpression" ? node.object : null;
}

export function plainAssignment(
  statement: ESTree.Node | null | undefined,
): ESTree.AssignmentExpression | null {
  const expression = statement?.type === "ExpressionStatement" ? statement.expression : null;
  return expression?.type === "AssignmentExpression" && expression.operator === "=" ? expression : null;
}

/**
 * A regular expression the runtime cannot build holds null too, so a test for the `null` literal
 * reads `raw` instead.
 */
export function literalValue(node: ESTree.Node | null | undefined): LiteralValue | undefined {
  return node?.type === "Literal" ? node.value : undefined;
}

export function declaredBy(statement: ESTree.Node): ESTree.Node {
  const exported =
    statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration";
  if (!exported) return statement;
  return statement.declaration ?? statement;
}

export function isConstDeclaration(
  node: ESTree.Node,
): node is ESTree.VariableDeclaration & { kind: "const" } {
  return node.type === "VariableDeclaration" && node.kind === "const";
}

export const bindsName = (node: ESTree.VariableDeclarator): node is NamedBinding =>
  node.id.type === "Identifier" && node.init !== null;

export function isOneArgumentCall(
  node: ESTree.Node,
): node is ESTree.CallExpression & { arguments: [ESTree.Argument] } {
  return node.type === "CallExpression" && node.arguments.length === 1;
}

export function inlineFunctionArgument(node: ESTree.CallExpression | ESTree.NewExpression): {
  params: readonly ESTree.ParamPattern[];
  body: ESTree.FunctionBody | ESTree.Expression;
} | null {
  const [callback] = node.arguments;
  if (callback === undefined) return null;
  if (callback.type !== "ArrowFunctionExpression" && callback.type !== "FunctionExpression") return null;
  if (callback.body === null) return null;
  return { params: callback.params, body: callback.body };
}

export function everyStatementList(scan: (body: readonly ESTree.Statement[]) => void): StatementLists {
  return {
    Program: (node) => scan(node.body),
    BlockStatement: (node) => scan(node.body),
    SwitchCase: (node) => scan(node.consequent),
  };
}
