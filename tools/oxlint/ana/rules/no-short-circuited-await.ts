// no fix
import { defineRule, type ESTree } from "@oxlint/plugins";
import type { RuleExample } from "#tools/oxlint/rule-examples.ts";

const SCOPE_BOUNDARIES = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
  "StaticBlock",
]);

export const noShortCircuitedAwaitRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Never place an await expression on the right-hand side of `||=` or `&&=`, where short-circuiting silently skips the awaited effect.",
      examples: [
        {
          before: "acted ||= (await release(run)) > 0;",
          after: "const released = await release(run);\nacted ||= released > 0;",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      shortCircuitedAwait:
        "`{{operator}}` short-circuits its right-hand side and silently skips `await` once the target already satisfies the guard. Evaluate the `await` first, or use an explicit `if` when skipping is intended.",
    },
  },
  createOnce(context) {
    return {
      AwaitExpression(node) {
        let cur: ESTree.Node = node;
        for (let parent: ESTree.Node | null = cur.parent; parent !== null; parent = cur.parent) {
          if (SCOPE_BOUNDARIES.has(parent.type)) return;
          if (
            parent.type === "AssignmentExpression" &&
            (parent.operator === "||=" || parent.operator === "&&=") &&
            parent.right === cur
          ) {
            context.report({
              node: parent,
              messageId: "shortCircuitedAwait",
              data: { operator: parent.operator },
            });
            return;
          }
          cur = parent;
        }
      },
    };
  },
});
