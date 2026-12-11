import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";
import { isRecord, isString } from "#src/meta/json-shape.ts";
import type { OpenRecord } from "#src/meta/json-shape.ts";
import { isOneOf } from "../ana/shared.ts";

export type KeyedNode = ESTree.Node & OpenRecord;
export type VisitorKeys = Readonly<Record<string, readonly string[]>>;
export type TypeAssertionNode = ESTree.TSAsExpression | ESTree.TSTypeAssertion;

export const REPRESENTATION_OWNER = "src/meta/json-shape.ts";

const COMMENT_OWNER_KINDS = new Set([
  "DoWhileStatement",
  "ExpressionStatement",
  "ForInStatement",
  "ForOfStatement",
  "ForStatement",
  "IfStatement",
  "PropertyDefinition",
  "ReturnStatement",
  "SwitchStatement",
  "ThrowStatement",
  "VariableDeclaration",
  "WhileStatement",
]);

export const isConstAssertion = (node: TypeAssertionNode): boolean =>
  node.typeAnnotation.type === "TSTypeReference" &&
  node.typeAnnotation.typeName.type === "Identifier" &&
  node.typeAnnotation.typeName.name === "const";

export function matchingSafetyComments(
  sourceCode: SourceCode,
  node: TypeAssertionNode,
  pattern: RegExp,
): ESTree.Comment[] {
  const text = sourceCode.getText();
  const found = new Set<ESTree.Comment>(
    sourceCode
      .getAllComments()
      .filter(
        (c) =>
          c.end <= node.start && pattern.test(c.value) && /^[\s(]*$/u.test(text.slice(c.end, node.start)),
      ),
  );
  const addBefore = (owner: ESTree.Node): void => {
    for (const c of sourceCode.getCommentsBefore(owner)) {
      if (c.end <= node.start && pattern.test(c.value)) found.add(c);
    }
  };
  for (let current: ESTree.Node = node; ; current = current.parent) {
    addBefore(current);
    if (COMMENT_OWNER_KINDS.has(current.type)) {
      const { parent } = current;
      if (parent.type === "ExportNamedDeclaration" && parent.declaration === current) addBefore(parent);
      break;
    }
    if (current.parent.type === "Program") break;
  }
  return [...found];
}

export const isNode = (value: unknown): value is KeyedNode => isRecord(value) && isString(value.type);

export const nodeFields = (node: ESTree.Node): KeyedNode => (isRecord(node) ? node : { ...node });

export function walkVisitorChildren(
  node: ESTree.Node,
  visitorKeys: VisitorKeys,
  visit: (child: ESTree.Node) => void,
): void {
  const fields = nodeFields(node);
  for (const key of visitorKeys[node.type] ?? []) {
    const value = fields[key];
    if (isNode(value)) visit(value);
    else if (Array.isArray(value)) {
      for (const child of value) {
        if (isNode(child)) visit(child);
      }
    }
  }
}

export const isRepresentationOwner = (filename: string): boolean => isOneOf(filename, [REPRESENTATION_OWNER]);

export function resolveVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference,
): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

export function functionParameterTypeAnnotation(
  parameter: ESTree.ParamPattern,
): ESTree.TSTypeAnnotation | null | undefined {
  if (parameter.type === "TSParameterProperty") return functionParameterTypeAnnotation(parameter.parameter);
  if (parameter.type === "RestElement") {
    return parameter.typeAnnotation ?? functionParameterTypeAnnotation(parameter.argument);
  }
  if (parameter.type === "AssignmentPattern") {
    return parameter.typeAnnotation ?? functionParameterTypeAnnotation(parameter.left);
  }
  return parameter.typeAnnotation;
}

export function functionParameterBindingName(parameter: ESTree.ParamPattern, sourceCode: SourceCode): string {
  if (parameter.type === "TSParameterProperty") {
    return functionParameterBindingName(parameter.parameter, sourceCode);
  }
  if (parameter.type === "AssignmentPattern") {
    return functionParameterBindingName(parameter.left, sourceCode);
  }
  if (parameter.type === "RestElement") return functionParameterBindingName(parameter.argument, sourceCode);
  if (parameter.type === "Identifier") return parameter.name;
  const sourceText = sourceCode.getText(parameter);
  const annotationStart = parameter.typeAnnotation?.start;
  return annotationStart === undefined
    ? sourceText
    : sourceText.slice(0, annotationStart - parameter.start).trimEnd();
}

function collectInferNames(node: ESTree.Node, visitorKeys: VisitorKeys, names: Set<string>): void {
  if (node.type === "TSInferType") names.add(node.typeParameter.name.name);
  walkVisitorChildren(node, visitorKeys, (child) => collectInferNames(child, visitorKeys, names));
}

export function lexicalTypeParameterNames(node: ESTree.Node, visitorKeys: VisitorKeys): ReadonlySet<string> {
  const names = new Set<string>();
  let descendant: ESTree.Node = node;
  let current: ESTree.Node | null = node;
  while (current.type !== "Program") {
    if ("typeParameters" in current) {
      for (const parameter of current.typeParameters?.params ?? []) names.add(parameter.name.name);
    }
    if (
      current.type === "TSMappedType" &&
      (descendant === current.nameType || descendant === current.typeAnnotation)
    ) {
      names.add(current.key.name);
    }
    if (current.type === "TSConditionalType" && descendant === current.trueType) {
      collectInferNames(current.extendsType, visitorKeys, names);
    }
    descendant = current;
    current = current.parent;
  }
  return names;
}
