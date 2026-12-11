// no fix
import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import type { RuleExample } from "../../rule-examples.ts";
import { inlineFunctionArgument } from "../shared.ts";

function soleExpression(body: ESTree.FunctionBody | ESTree.Expression): ESTree.Expression | null {
  if (body.type !== "BlockStatement") return body;
  const [statement] = body.body;
  if (body.body.length !== 1 || statement === undefined) return null;
  if (statement.type === "ExpressionStatement") return statement.expression;
  return statement.type === "ReturnStatement" ? statement.argument : null;
}

function resolvesExecutor(callback: ESTree.Argument | undefined, resolveName: string): boolean {
  if (callback === undefined) return false;
  if (callback.type === "Identifier") return callback.name === resolveName;
  if (callback.type !== "ArrowFunctionExpression" && callback.type !== "FunctionExpression") return false;
  const inner = callback.body === null ? null : soleExpression(callback.body);
  return (
    inner?.type === "CallExpression" &&
    inner.arguments.length === 0 &&
    inner.callee.type === "Identifier" &&
    inner.callee.name === resolveName
  );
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
          before: "await new Promise((resolve) => setTimeout(() => resolve(), 50));",
          after: "await Bun.sleep(50);",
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
        const firstParam = executor?.params[0];
        if (firstParam?.type === "Identifier" && resolvesExecutor(call.arguments[0], firstParam.name)) {
          context.report({ node, messageId: "fixedPause" });
        }
      },
    };
  },
});
