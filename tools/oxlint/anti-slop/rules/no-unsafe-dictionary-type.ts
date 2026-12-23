// no fix
import { defineRule, type ESTree } from "@oxlint/plugins";
import type { RuleExample } from "#tools/oxlint/rule-examples.ts";
import { isRepresentationOwner } from "../shared.ts";
import {
  classifyUnsafeDictionary,
  classifyUnsafeDictionaryValue,
  createTypeEnvironment,
  type TypeEnvironment,
  typeReferenceName,
  visibleTypeAlias,
} from "../types.ts";

const DICTIONARY_TYPE_KINDS = new Set([
  "TSTypeReference",
  "TSTypeLiteral",
  "TSMappedType",
  "TSParenthesizedType",
  "TSTypeOperator",
]);

const isDictionaryTypeNode = (node: ESTree.Node): node is ESTree.TSType =>
  DICTIONARY_TYPE_KINDS.has(node.type);

function isInsideTypeAliasDeclaration(node: ESTree.Node): boolean {
  for (let cur: ESTree.Node | null = node.parent; cur !== null && cur.type !== "Program"; cur = cur.parent) {
    if (cur.type === "TSTypeAliasDeclaration") return true;
  }
  return false;
}

function isInsideTypeParameterConstraint(node: ESTree.TSType): boolean {
  let child: ESTree.Node = node;
  for (let { parent } = child; parent.type !== "Program"; child = parent, parent = child.parent) {
    if (parent.type === "TSTypeParameter" && parent.constraint === child) return true;
  }
  return false;
}

function isPlainAliasConsumerUse(node: ESTree.TSType, environment: TypeEnvironment): boolean {
  if (node.type !== "TSTypeReference" || (node.typeArguments?.params.length ?? 0) > 0) return false;
  const name = typeReferenceName(node);
  return (
    name !== null &&
    visibleTypeAlias(name, node, environment.typeAliases) !== null &&
    !isInsideTypeAliasDeclaration(node)
  );
}

function shouldReportType(node: ESTree.TSType, environment: TypeEnvironment): boolean {
  if (
    isInsideTypeParameterConstraint(node) ||
    isPlainAliasConsumerUse(node, environment) ||
    classifyUnsafeDictionary(node, environment) === null
  ) {
    return false;
  }
  for (let cur: ESTree.Node | null = node.parent; cur.type !== "Program"; cur = cur.parent) {
    if (isDictionaryTypeNode(cur) && classifyUnsafeDictionary(cur, environment) !== null) return false;
  }
  return true;
}

function isOwnedOpenRecord(node: ESTree.TSType, filename: string): boolean {
  if (node.type !== "TSTypeReference" || typeReferenceName(node) !== "Record") return false;
  const alias = node.parent;
  if (alias.type !== "TSTypeAliasDeclaration" || alias.parent.type !== "ExportNamedDeclaration") return false;
  const [key, value, ...rest] = node.typeArguments?.params ?? [];
  return (
    rest.length === 0 &&
    key?.type === "TSStringKeyword" &&
    value?.type === "TSUnknownKeyword" &&
    isRepresentationOwner(filename)
  );
}

export const noUnsafeDictionaryTypeRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow object-dictionary contracts whose direct value type is unknown, any, object, {}, or a union/alias containing one of those escape hatches.",
      examples: [
        {
          before: "type Terms = Record<string, unknown>;",
          after: "type Terms = Record<string, string | number>;",
        },
        {
          before: "interface Opening {\n  readonly limits: { [limit: string]: any };\n}",
          after: "interface Opening {\n  readonly limits: Readonly<Record<string, number>>;\n}",
        },
        {
          before: "interface Limits {\n  readonly [limit: string]: unknown;\n}",
          after: "interface Limits {\n  readonly [limit: string]: number;\n}",
        },
        {
          before:
            "type Named<Value> = { [Key in string]: Value };\ntype Loose = Named<any>;\ntype Terms = Loose;",
          after:
            "type Named<Value> = { [Key in string]: Value };\ntype Counted = Named<number>;\ntype Terms = Counted;",
        },
        {
          before: "interface Limit {\n  readonly held?: never;\n}\ntype Limits = Record<string, Limit>;",
          after: "interface Limit {\n  readonly held?: number;\n}\ntype Limits = Record<string, Limit>;",
        },
        {
          before:
            "type Kept<List> = List extends readonly (infer Item)[] ? Record<string, Item | any> : never;",
          after: "type Kept<List> = List extends readonly (infer Item)[] ? Record<string, Item> : never;",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      unsafeDictionary:
        "This dictionary's {{value}} value type gives callers no concrete value contract. Use an owner/schema-derived value type; parse external payloads before insertion.",
    },
  },
  createOnce(context) {
    let environment: TypeEnvironment | null = null;
    const report = (node: ESTree.Node, value: string) =>
      context.report({ node, messageId: "unsafeDictionary", data: { value } });
    const reportIfUnsafe = (node: ESTree.TSType) => {
      if (
        environment === null ||
        !shouldReportType(node, environment) ||
        isOwnedOpenRecord(node, context.filename)
      ) {
        return;
      }
      const unsafe = classifyUnsafeDictionary(node, environment);
      if (unsafe !== null) report(node, unsafe.unsafeValue);
    };

    return {
      Program(node) {
        environment = createTypeEnvironment(node, context.sourceCode.visitorKeys);
      },
      TSTypeReference: reportIfUnsafe,
      TSTypeLiteral: reportIfUnsafe,
      TSMappedType: reportIfUnsafe,
      TSIndexSignature(node) {
        if (environment === null || node.parent.type === "TSTypeLiteral") return;
        const unsafe = classifyUnsafeDictionaryValue(node.typeAnnotation.typeAnnotation, environment);
        if (unsafe !== null) report(node, unsafe.unsafeValue);
      },
    };
  },
});
