// no fix
import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import { walkVisitorChildren } from "../../anti-slop/shared.ts";
import type { VisitorKeys } from "../../anti-slop/shared.ts";
import type { RuleExample } from "../../rule-examples.ts";
import { identifierName, inlineFunctionArgument, isCallable, isNamedMember } from "../shared.ts";

const PREDICATE_METHODS = new Set([
  "filter",
  "find",
  "findLast",
  "findIndex",
  "findLastIndex",
  "some",
  "every",
]);
const MUTATIONS = new Set(["add", "set", "delete", "push", "pop", "shift", "unshift", "splice", "clear"]);

function firstMutation(root: ESTree.Node, visitorKeys: VisitorKeys): string | null {
  let found: string | null = null;
  const walk = (node: ESTree.Node): void => {
    if (found !== null || isCallable(node)) return;
    if (node.type === "CallExpression" && isNamedMember(node.callee)) {
      const name = identifierName(node.callee.property);
      if (name !== null && MUTATIONS.has(name)) {
        found = name;
        return;
      }
    }
    walkVisitorChildren(node, visitorKeys, walk);
  };
  walk(root);
  return found;
}

export const noSideEffectInPredicateRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "A predicate that mutates a collection is a loop wearing an array method's name.",
      examples: [
        {
          before: "const unique = tasks.filter((task) => !seen.has(task.id) && seen.add(task.id));",
          after: "const unique = [...new Map(tasks.map((task) => [task.id, task])).values()];",
        },
        {
          before:
            'const passed = solves.filter((solve) => {\n  if (solve.ending !== "pass") failed.push(solve);\n  return solve.ending === "pass";\n});',
          after: "const { pass = [], fail = [] } = Object.groupBy(solves, (solve) => solve.ending);",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      mutates:
        "This `.{{method}}()` predicate calls `.{{mutation}}()`, so the walk builds state while it answers. Deduplication is `new Map(xs.map((x) => [key, x]))`; a walk that really does two things is a loop.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const { callee } = node;
        if (!isNamedMember(callee) || !PREDICATE_METHODS.has(identifierName(callee.property) ?? "")) return;
        const predicate = inlineFunctionArgument(node);
        if (predicate === null) return;
        const found = firstMutation(predicate.body, context.sourceCode.visitorKeys);
        if (found !== null) {
          context.report({
            node: callee.property,
            messageId: "mutates",
            data: { method: callee.property.name, mutation: found },
          });
        }
      },
    };
  },
});
