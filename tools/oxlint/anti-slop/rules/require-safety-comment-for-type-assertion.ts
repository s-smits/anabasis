// no fix
import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import { asRecord, isString } from "#src/meta/json-shape.ts";
import type { JsonValue } from "#src/meta/json-shape.ts";
import { isTestFile } from "../../ana/shared.ts";
import { isSubstantiveSafetyComment } from "../../comment-ratchet.ts";
import type { RuleExample } from "../../rule-examples.ts";
import { isConstAssertion, matchingSafetyComments } from "../shared.ts";
import type { TypeAssertionNode } from "../shared.ts";

const DEFAULT_SAFETY_MARKERS = ["SAFETY"] as const;

function configuredSafetyMarkers(option: JsonValue | undefined): readonly string[] {
  const configured = asRecord(option)?.markers;
  if (!Array.isArray(configured)) return DEFAULT_SAFETY_MARKERS;
  const markers = configured.flatMap((m) => (isString(m) && m.trim().length > 0 ? [m.trim()] : []));
  return markers.length > 0 ? markers : DEFAULT_SAFETY_MARKERS;
}

const markerPattern = (markers: readonly string[]): RegExp =>
  new RegExp(
    String.raw`(?:^|\n)[ \t]*\*?[ \t]*(?:${markers.map((m) => m.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)).join("|")})\s*:\s*\S`,
    "u",
  );

function isDoubleAssertion(node: TypeAssertionNode): boolean {
  let inner: ESTree.Expression = node.expression;
  while (inner.type === "ParenthesizedExpression" || inner.type === "TSSatisfiesExpression") {
    inner = inner.expression;
  }
  return (inner.type === "TSAsExpression" || inner.type === "TSTypeAssertion") && !isConstAssertion(inner);
}

export const requireSafetyCommentForTypeAssertionRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require a substantive nearby SAFETY comment for every TypeScript type assertion except const assertions, and forbid double assertions in production code.",
      examples: [
        {
          before: "const kind = row.kind as ToolKind;",
          after:
            "// SAFETY: `KINDS.has(row.kind)` admitted the kind above.\nconst kind = row.kind as ToolKind;",
        },
        {
          before: "// SAFETY: as above.\nconst kind = row.kind as ToolKind;",
          after:
            "// SAFETY: `KINDS.has(row.kind)` admitted the kind above.\nconst kind = row.kind as ToolKind;",
        },
        {
          before: "// SAFETY: parsed payload matches Task.\nconst task = raw as unknown as Task;",
          after: "const task = isTask(raw) ? raw : null;",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      missingSafetyComment:
        "This type assertion has no `{{marker}}:` justification. State the checked invariant immediately before the assertion or its containing statement.",
      weakSafetyComment:
        "This `{{marker}}:` justification is too terse or refers back (`as above`). State the specific checked invariant in at least three words so the line stands on its own.",
      doubleAssertion:
        "This double type assertion (`as ... as ...`) bypasses TypeScript's overlap check. Narrow or parse the value at its boundary instead of casting through `unknown` or `any`.",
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
    const checkAssertion = (node: TypeAssertionNode) => {
      if (isConstAssertion(node)) return;
      if (!isTestFile(context.filename) && isDoubleAssertion(node)) {
        context.report({ node, messageId: "doubleAssertion" });
        return;
      }
      const markers = configuredSafetyMarkers(context.options?.[0]);
      const key = markers.join("\u0000");
      const pattern = patterns.get(key) ?? markerPattern(markers);
      patterns.set(key, pattern);
      const matched = matchingSafetyComments(context.sourceCode, node, pattern);
      const marker = markers[0] ?? DEFAULT_SAFETY_MARKERS[0];
      if (matched.length === 0) {
        context.report({ node, messageId: "missingSafetyComment", data: { marker } });
      } else if (
        markers.length === 1 &&
        marker === DEFAULT_SAFETY_MARKERS[0] &&
        !matched.some((comment) => isSubstantiveSafetyComment(comment.value))
      ) {
        context.report({ node, messageId: "weakSafetyComment", data: { marker } });
      }
    };
    return { TSAsExpression: checkAssertion, TSTypeAssertion: checkAssertion };
  },
});
