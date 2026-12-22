// no fix
import { defineRule, type ESTree } from "@oxlint/plugins";
import { isTestFile } from "#tools/oxlint/ana/shared.ts";
import { isSubstantiveSafetyComment, SAFETY_MARKER } from "#tools/oxlint/comment-ratchet.ts";
import type { RuleExample } from "#tools/oxlint/rule-examples.ts";
import { isConstAssertion, matchingSafetyComments, type TypeAssertionNode } from "../shared.ts";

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
        "This type assertion has no `SAFETY:` justification. State the checked invariant immediately before the assertion or its containing statement.",
      weakSafetyComment:
        "This `SAFETY:` justification is too terse or refers back (`as above`). State the specific checked invariant in at least three words so the line stands on its own.",
      doubleAssertion:
        "This double type assertion (`as ... as ...`) bypasses TypeScript's overlap check. Narrow or parse the value at its boundary instead of casting through `unknown` or `any`.",
    },
    schema: [],
  },
  createOnce(context) {
    const checkAssertion = (node: TypeAssertionNode) => {
      if (isConstAssertion(node)) return;
      if (!isTestFile(context.filename) && isDoubleAssertion(node)) {
        context.report({ node, messageId: "doubleAssertion" });
        return;
      }
      const matched = matchingSafetyComments(context.sourceCode, node, SAFETY_MARKER);
      if (matched.length === 0) context.report({ node, messageId: "missingSafetyComment" });
      else if (!matched.some((comment) => isSubstantiveSafetyComment(comment.value))) {
        context.report({ node, messageId: "weakSafetyComment" });
      }
    };
    return { TSAsExpression: checkAssertion, TSTypeAssertion: checkAssertion };
  },
});
