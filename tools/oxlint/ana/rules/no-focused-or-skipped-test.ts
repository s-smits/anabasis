// no fix
import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import type { RuleExample } from "../../rule-examples.ts";
import { identifierName, isNamedMember, isTestFile } from "../shared.ts";

const TEST_RUNNERS = new Set(["describe", "it", "test"]);
const FORBIDDEN_MODIFIERS = new Set(["only", "skip", "todo"]);
const EXPECT_MODIFIERS = new Set(["not", "resolves", "rejects"]);

function runnerModifier(
  callee: ESTree.Expression,
): { readonly runner: string; readonly modifier: string } | null {
  let modifier: string | null = null;
  let current: ESTree.Expression = callee;
  while (isNamedMember(current)) {
    const prop = identifierName(current.property);
    if (prop !== null && FORBIDDEN_MODIFIERS.has(prop)) modifier = prop;
    current = current.object;
  }
  const runner = identifierName(current);
  return runner !== null && modifier !== null && TEST_RUNNERS.has(runner) ? { runner, modifier } : null;
}

function isExpectCall(node: ESTree.Expression): boolean {
  if (node.type !== "CallExpression") return false;
  if (node.callee.type === "Identifier") return node.callee.name === "expect";
  return (
    isNamedMember(node.callee) &&
    identifierName(node.callee.object) === "expect" &&
    identifierName(node.callee.property) === "soft"
  );
}

function isBareExpectExpression(node: ESTree.Expression): boolean {
  let current = node.type === "AwaitExpression" ? node.argument : node;
  while (isNamedMember(current) && EXPECT_MODIFIERS.has(identifierName(current.property) ?? "")) {
    current = current.object;
  }
  return isExpectCall(current);
}

export const noFocusedOrSkippedTestRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Forbid focused (.only), unconditionally skipped (.skip/.todo), and matcher-less expect() calls in test suites.",
      examples: [
        {
          before: 'it.only("checks score", () => { expect(1).toBe(1); });',
          after: 'it("checks score", () => { expect(1).toBe(1); });',
          path: "test/example.test.ts",
        },
        {
          before: 'it("checks score", () => { expect(1); });',
          after: 'it("checks score", () => { expect(1).toBe(1); });',
          path: "test/example.test.ts",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      focusedOrSkipped:
        "`{{runner}}.{{modifier}}()` silently omits tests while the suite exits zero. Remove `.{{modifier}}`, or use `.skipIf(condition)` for an explicit platform guard.",
      bareExpect:
        "`expect(...)` with no matcher asserts nothing and always passes. Chain a matcher such as `.toBe(...)` or `.toEqual(...)`.",
    },
  },
  createOnce(context) {
    return {
      before: () => isTestFile(context.filename),
      CallExpression(node) {
        const hit = runnerModifier(node.callee);
        if (hit !== null) {
          context.report({ node: node.callee, messageId: "focusedOrSkipped", data: hit });
        }
      },
      ExpressionStatement(node) {
        if (isBareExpectExpression(node.expression)) {
          context.report({ node: node.expression, messageId: "bareExpect" });
        }
      },
    };
  },
});
