// no fix
import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import { asRecord, isString, type JsonValue } from "#src/meta/json-shape.ts";
import type { RuleExample } from "../../rule-examples.ts";

type TypeAssertion = ESTree.TSAsExpression | ESTree.TSTypeAssertion;

const DEFAULT_SAFETY_MARKERS = ["SAFETY"] as const;
const COMMENT_OWNER_KINDS = new Set([
  "ExpressionStatement",
  "PropertyDefinition",
  "ReturnStatement",
  "ThrowStatement",
  "VariableDeclaration",
]);

const isConstAssertion = (node: TypeAssertion): boolean =>
  node.typeAnnotation.type === "TSTypeReference" &&
  node.typeAnnotation.typeName.type === "Identifier" &&
  node.typeAnnotation.typeName.name === "const";

function configuredSafetyMarkers(option: JsonValue | undefined): readonly string[] {
  const configured = asRecord(option)?.markers;
  if (!Array.isArray(configured)) return DEFAULT_SAFETY_MARKERS;
  const markers = configured.flatMap((m) => (isString(m) && m.trim().length > 0 ? [m.trim()] : []));
  return markers.length > 0 ? markers : DEFAULT_SAFETY_MARKERS;
}

const markerPattern = (markers: readonly string[]): RegExp =>
  new RegExp(
    String.raw`(?:^|[^\p{L}\p{N}_])(?:${markers.map((m) => m.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)).join("|")})\s*:\s*\S`,
    "u",
  );

const hasJustificationBefore = (
  sourceCode: SourceCode,
  owner: ESTree.Node,
  assertion: TypeAssertion,
  pattern: RegExp,
): boolean =>
  sourceCode.getCommentsBefore(owner).some((c) => c.end <= assertion.start && pattern.test(c.value));

function hasSafetyComment(sourceCode: SourceCode, node: TypeAssertion, pattern: RegExp): boolean {
  const text = sourceCode.getText();
  if (
    sourceCode
      .getAllComments()
      .some(
        (c) =>
          c.end <= node.start && pattern.test(c.value) && /^[\s(]*$/u.test(text.slice(c.end, node.start)),
      )
  ) {
    return true;
  }
  for (let current: ESTree.Node = node; ; current = current.parent) {
    if (hasJustificationBefore(sourceCode, current, node, pattern)) return true;
    if (COMMENT_OWNER_KINDS.has(current.type)) {
      const parent = current.parent;
      return (
        parent.type === "ExportNamedDeclaration" &&
        parent.declaration === current &&
        hasJustificationBefore(sourceCode, parent, node, pattern)
      );
    }
    if (current.parent.type === "Program") return false;
  }
}

export const requireSafetyCommentForTypeAssertionRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require a nearby SAFETY comment for every TypeScript type assertion except const assertions.",
      examples: [
        {
          before: "const kind = row.kind as ToolKind;",
          after:
            "// SAFETY: `KINDS.has(row.kind)` admitted the kind above.\nconst kind = row.kind as ToolKind;",
        },
        {
          before:
            "function keyed<K extends string, V>(key: K, value: V) {\n  return { [key]: value } as Key<K, V>;\n}",
          after:
            "function keyed<K extends string, V>(key: K, value: V) {\n  // SAFETY: built from `key` and `value` alone, so it holds exactly one key `K`.\n  return { [key]: value } as Key<K, V>;\n}",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      missingSafetyComment:
        "This type assertion has no `{{marker}}:` justification. State the checked invariant immediately before the assertion or its containing statement.",
    },
    schema: [
      {
        type: "object",
        properties: {
          markers: {
            type: "array",
            items: { type: "string", minLength: 1 },
            minItems: 1,
            uniqueItems: true,
          },
        },
        additionalProperties: false,
      },
    ],
    defaultOptions: [{ markers: ["SAFETY"] }],
  },
  createOnce(context) {
    const patterns = new Map<string, RegExp>();
    const checkAssertion = (node: TypeAssertion) => {
      if (isConstAssertion(node)) return;
      const markers = configuredSafetyMarkers(context.options?.[0]);
      const key = markers.join("\u0000");
      const pattern = patterns.get(key) ?? markerPattern(markers);
      patterns.set(key, pattern);
      if (!hasSafetyComment(context.sourceCode, node, pattern)) {
        context.report({
          node,
          messageId: "missingSafetyComment",
          data: { marker: markers[0] ?? DEFAULT_SAFETY_MARKERS[0] },
        });
      }
    };
    return { TSAsExpression: checkAssertion, TSTypeAssertion: checkAssertion };
  },
});
