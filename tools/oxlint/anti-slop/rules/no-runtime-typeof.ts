// no fix
import { defineRule, type ESTree } from "@oxlint/plugins";
import { isString } from "#src/meta/json-shape.ts";
import type { RuleExample } from "#tools/oxlint/rule-examples.ts";
import { isRepresentationOwner, REPRESENTATION_OWNER } from "../shared.ts";

const ESTABLISHED = new Map([
  ["string", "TSStringKeyword"],
  ["number", "TSNumberKeyword"],
  ["boolean", "TSBooleanKeyword"],
  ["object", "TSObjectKeyword"],
]);
const EQUALITY = new Set(["===", "!==", "==", "!="]);

function isExistenceProbe(node: ESTree.UnaryExpression): boolean {
  const { parent } = node;
  if (parent.type !== "BinaryExpression" || !EQUALITY.has(parent.operator)) return false;
  const other = parent.left === node ? parent.right : parent.left;
  return other.type === "Literal" && other.value === "undefined";
}

function excludesNull(returned: ESTree.Node, tested: ESTree.Node, name: string): boolean {
  return (
    returned.type === "LogicalExpression" &&
    returned.left === tested &&
    returned.operator === "&&" &&
    returned.right.type === "BinaryExpression" &&
    returned.right.operator === "!==" &&
    returned.right.left.type === "Identifier" &&
    returned.right.left.name === name &&
    returned.right.right.type === "Literal" &&
    returned.right.right.value === null
  );
}

function namesFunctionType(type: ESTree.TSType, program: ESTree.Program): boolean {
  if (type.type === "TSFunctionType") return true;
  if (type.type !== "TSTypeReference" || type.typeName.type !== "Identifier") return false;
  const { name } = type.typeName;
  return program.body.some((statement) => {
    const decl = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    return (
      decl?.type === "TSTypeAliasDeclaration" &&
      decl.id.name === name &&
      decl.typeAnnotation.type === "TSFunctionType"
    );
  });
}

function isOwnedPrimitivePredicate(
  node: ESTree.UnaryExpression,
  filename: string,
  program: ESTree.Program,
): boolean {
  if (!isRepresentationOwner(filename) || node.argument.type !== "Identifier") return false;
  const comparison = node.parent;
  if (comparison.type !== "BinaryExpression" || comparison.left !== node) return false;
  const answer =
    comparison.operator === "===" && comparison.right.type === "Literal" ? comparison.right.value : null;
  if (!isString(answer)) return false;
  const { name } = node.argument;
  const returned = answer === "object" ? comparison.parent : comparison;
  if (answer === "object" && !excludesNull(returned, comparison, name)) return false;
  const ret = returned.parent;
  const block = ret?.type === "ReturnStatement" ? ret.parent : null;
  const fn =
    block?.type === "BlockStatement" && block.body.length === 1 && block.parent.type === "FunctionDeclaration"
      ? block.parent
      : null;
  if (fn === null) return false;
  const [param, ...rest] = fn.params;
  if (
    rest.length > 0 ||
    param?.type !== "Identifier" ||
    param.name !== name ||
    param.typeAnnotation?.typeAnnotation.type !== "TSUnknownKeyword"
  ) {
    return false;
  }
  const predicate = fn.returnType?.typeAnnotation;
  if (
    predicate?.type !== "TSTypePredicate" ||
    predicate.asserts ||
    predicate.parameterName.type !== "Identifier" ||
    predicate.parameterName.name !== name
  ) {
    return false;
  }
  const named = predicate.typeAnnotation?.typeAnnotation;
  if (named === undefined) return false;
  return answer === "function" ? namesFunctionType(named, program) : ESTABLISHED.get(answer) === named.type;
}

export const noRuntimeTypeofRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow runtime typeof checks; external values must be decoded into meaningful types at their I/O boundary.",
      examples: [
        {
          before: 'if (typeof event.billed === "number") total += event.billed;',
          after:
            'import { isNumber } from "#src/meta/json-shape.ts";\nif (isNumber(event.billed)) total += event.billed;',
        },
        {
          before: 'const reason = typeof ending.reason === "string" ? ending.reason : "unknown";',
          after:
            'import { isString } from "#src/meta/json-shape.ts";\nconst reason = isString(ending.reason) ? ending.reason : "unknown";',
        },
        {
          before:
            'export function isHeld(value: unknown): value is object {\n  return typeof value === "object";\n}',
          after:
            'export function isHeld(value: unknown): value is object {\n  return typeof value === "object" && value !== null;\n}',
          path: "src/meta/json-shape.ts",
        },
        {
          before:
            'export function isCall(value: unknown): value is object {\n  return typeof value === "function";\n}',
          after:
            'type Call = () => void;\nexport function isCall(value: unknown): value is Call {\n  return typeof value === "function";\n}',
          path: "src/meta/json-shape.ts",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      runtimeTypeof:
        "A `typeof` check narrows a representation without establishing its contract. Parse input at its I/O boundary with the predicates {{owner}} owns, then branch on the domain value.",
    },
  },
  createOnce(context) {
    return {
      UnaryExpression(node) {
        if (
          node.operator === "typeof" &&
          !isExistenceProbe(node) &&
          !isOwnedPrimitivePredicate(node, context.filename, context.sourceCode.ast)
        ) {
          context.report({ node, messageId: "runtimeTypeof", data: { owner: REPRESENTATION_OWNER } });
        }
      },
    };
  },
});
