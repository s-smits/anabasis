// no fix
import { defineRule, type ESTree } from "@oxlint/plugins";
import type { RuleExample } from "#tools/oxlint/rule-examples.ts";
import { functionParameterBindingName, functionParameterTypeAnnotation } from "../shared.ts";
import { createTypeAliasEnvironment, resolvedTypeMatches, type TypeAliasEnvironment } from "../types.ts";

type ParameterOwner =
  | ESTree.ArrowFunctionExpression
  | ESTree.Function
  | ESTree.TSCallSignatureDeclaration
  | ESTree.TSConstructSignatureDeclaration
  | ESTree.TSConstructorType
  | ESTree.TSFunctionType
  | ESTree.TSMethodSignature;

const memberType = (member: ESTree.TSSignature): ESTree.TSType | null =>
  member.type === "TSPropertySignature" || member.type === "TSIndexSignature"
    ? (member.typeAnnotation?.typeAnnotation ?? null)
    : null;

export const noObjectParametersRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow object function parameters; inputs must use an owner-provided type and be parsed at their boundary.",
      examples: [
        {
          before: "export function tally(pairs: object[]): number {\n  return pairs.length;\n}",
          after: "export function tally(pairs: readonly Pair[]): number {\n  return pairs.length;\n}",
        },
        {
          before: "type Reader = (event: object) => void;",
          after: "type Reader = (event: LogEvent) => void;",
        },
        {
          before: "type Reader = (event: { readonly held: object }) => void;",
          after: "type Reader = (event: { readonly held: LogEvent }) => void;",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      objectParameter:
        "Parameter `{{parameter}}` uses the broad `object` type. Accept a named owner type; parse external input at its boundary before calling this function.",
    },
  },
  createOnce(context) {
    let environment: TypeAliasEnvironment | null = null;

    const resolvesToObject = (type: ESTree.TSType): boolean =>
      environment !== null &&
      resolvedTypeMatches(type, environment, (resolved, matches) => {
        if (resolved.type === "TSObjectKeyword") return true;
        if (resolved.type === "TSParenthesizedType") return matches(resolved.typeAnnotation);
        if (resolved.type === "TSArrayType") return matches(resolved.elementType);
        if (resolved.type === "TSTypeOperator") {
          return resolved.typeAnnotation !== undefined && matches(resolved.typeAnnotation);
        }
        if (resolved.type === "TSTupleType") {
          return resolved.elementTypes.some((el) =>
            matches(el.type === "TSOptionalType" || el.type === "TSRestType" ? el.typeAnnotation : el),
          );
        }
        if (resolved.type === "TSTypeLiteral") {
          return resolved.members.some((m) => {
            const declared = memberType(m);
            return declared !== null && matches(declared);
          });
        }
        if (resolved.type === "TSTypeReference") {
          const owner = resolved.typeName;
          if (owner.type === "Identifier" && (owner.name === "WeakMap" || owner.name === "WeakSet")) {
            return false;
          }
          return (resolved.typeArguments?.params ?? []).some(matches);
        }
        return (
          (resolved.type === "TSIntersectionType" || resolved.type === "TSUnionType") &&
          resolved.types.some(matches)
        );
      });

    const checkParameters = (node: ParameterOwner) => {
      for (const parameter of node.params) {
        const annotation = functionParameterTypeAnnotation(parameter);
        if (annotation == null || !resolvesToObject(annotation.typeAnnotation)) {
          continue;
        }
        context.report({
          node: annotation.typeAnnotation,
          messageId: "objectParameter",
          data: { parameter: functionParameterBindingName(parameter, context.sourceCode) },
        });
      }
    };

    return {
      Program(node) {
        environment = createTypeAliasEnvironment(node, context.sourceCode.visitorKeys);
      },
      ArrowFunctionExpression: checkParameters,
      FunctionDeclaration: checkParameters,
      FunctionExpression: checkParameters,
      TSCallSignatureDeclaration: checkParameters,
      TSConstructSignatureDeclaration: checkParameters,
      TSConstructorType: checkParameters,
      TSDeclareFunction: checkParameters,
      TSEmptyBodyFunctionExpression: checkParameters,
      TSFunctionType: checkParameters,
      TSMethodSignature: checkParameters,
    };
  },
});
