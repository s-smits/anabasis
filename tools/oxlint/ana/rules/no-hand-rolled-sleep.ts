// no fix
import { defineRule, type ESTree } from "@oxlint/plugins";
import type { RuleExample } from "../../rule-examples.ts";
import { inlineFunctionArgument } from "../shared.ts";

function soleExpression(body: ESTree.FunctionBody | ESTree.Expression): ESTree.Expression | null {
  if (body.type !== "BlockStatement") return body;
  const [statement] = body.body;
  return body.body.length === 1 && statement?.type === "ExpressionStatement" ? statement.expression : null;
}

export const noHandRolledSleepRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "A fixed pause is a guess; wait on the condition or use Bun.sleep.",
      examples: [
        {
          before: "await new Promise((resolve) => setTimeout(resolve, resetAt - Date.now()));",
          after: "await Bun.sleep(resetAt - Date.now());",
        },
        {
          before:
            "worker.start();\nawait new Promise((resolve) => setTimeout(resolve, 50));\nexpect(worker.ready).toBe(true);",
          after:
            "const ready = Promise.withResolvers<void>();\nworker.start(() => ready.resolve());\nawait ready.promise;",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      fixedPause:
        "`new Promise((resolve) => setTimeout(resolve, …))` waits a guessed number of milliseconds. Wait on the condition — `Promise.withResolvers()` at the producer, or a poll with a deadline — or say it is a real clock with `Bun.sleep`.",
    },
  },
  createOnce(context) {
    return {
      NewExpression(node) {
        if (node.callee.type !== "Identifier" || node.callee.name !== "Promise") return;
        const executor = inlineFunctionArgument(node);
        const call = executor === null ? null : soleExpression(executor.body);
        if (call?.type !== "CallExpression" || call.callee.type !== "Identifier") return;
        if (call.callee.name !== "setTimeout") return;
        const [callback] = call.arguments;
        if (
          callback?.type === "Identifier" &&
          executor?.params.some((param) => param.type === "Identifier" && param.name === callback.name) ===
            true
        ) {
          context.report({ node, messageId: "fixedPause" });
        }
      },
    };
  },
});
