// no fix
import { defineRule, type ESTree } from "@oxlint/plugins";
import { isBoolean, isNumber, isString } from "#src/meta/json-shape.ts";
import type { RuleExample } from "#tools/oxlint/rule-examples.ts";
import { inlineFunctionArgument, isTestFile } from "../shared.ts";

function isResolveCall(statement: ESTree.Statement, resolveName: string): boolean {
  const expr =
    statement.type === "ExpressionStatement"
      ? statement.expression
      : statement.type === "ReturnStatement"
        ? statement.argument
        : null;
  return (
    expr?.type === "CallExpression" && expr.callee.type === "Identifier" && expr.callee.name === resolveName
  );
}

function localBindingsOf(statements: readonly ESTree.Statement[]): Set<string> {
  const local = new Set<string>();
  for (const statement of statements) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const decl of statement.declarations) {
      if (decl.id.type === "Identifier") local.add(decl.id.name);
    }
  }
  return local;
}

function isSentinelAssignment(statement: ESTree.Statement, local: ReadonlySet<string>): boolean {
  if (statement.type !== "ExpressionStatement") return false;
  const expr = statement.expression;
  if (expr.type !== "AssignmentExpression" || expr.operator !== "=") return false;
  if (
    expr.right.type !== "Literal" ||
    !(isBoolean(expr.right.value) || isNumber(expr.right.value) || isString(expr.right.value))
  ) {
    return false;
  }
  if (expr.left.type === "Identifier") return !local.has(expr.left.name);
  if (expr.left.type === "MemberExpression" && expr.left.object.type === "Identifier") {
    return !local.has(expr.left.object.name);
  }
  return false;
}

function setTimeoutCallIn(expr: ESTree.Expression | null | undefined): ESTree.CallExpression | null {
  if (expr == null) return null;
  if (expr.type === "CallExpression") {
    if (expr.callee.type === "Identifier" && expr.callee.name === "setTimeout") return expr;
    if (expr.callee.type === "MemberExpression") return setTimeoutCallIn(expr.callee.object);
  }
  return null;
}

function findTimedSentinel(
  body: ESTree.FunctionBody | ESTree.Expression,
  resolveName: string,
): ESTree.CallExpression | null {
  const statements =
    body.type === "BlockStatement" ? body.body : [{ type: "ExpressionStatement" as const, expression: body }];
  for (const statement of statements) {
    const exprs: (ESTree.Expression | null | undefined)[] =
      statement.type === "ExpressionStatement"
        ? [statement.expression]
        : statement.type === "VariableDeclaration"
          ? statement.declarations.map((d) => d.init)
          : [];
    for (const expr of exprs) {
      const call = setTimeoutCallIn(expr);
      if (call === null) continue;
      const callback = call.arguments[0];
      if (
        callback === undefined ||
        (callback.type !== "ArrowFunctionExpression" && callback.type !== "FunctionExpression") ||
        callback.body?.type !== "BlockStatement"
      ) {
        continue;
      }
      const inner = callback.body.body;
      const local = localBindingsOf(inner);
      if (
        inner.length >= 2 &&
        inner.some((s) => isSentinelAssignment(s, local)) &&
        inner.some((s) => isResolveCall(s, resolveName))
      ) {
        return call;
      }
    }
  }
  return null;
}

export const noTimedTestSentinelRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Never use setTimeout in a test promise to flip a sentinel flag and resolve; settle explicitly with Promise.withResolvers().",
      examples: [
        {
          before:
            "let awaited = false;\nconst done = new Promise<void>((resolve) => {\n  setTimeout(() => { awaited = true; resolve(); }, 20);\n});",
          after:
            "let awaited = false;\nconst { promise: done, resolve } = Promise.withResolvers<void>();\nconst finish = () => { awaited = true; resolve(); };",
          path: "test/example.test.ts",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      timedSentinel:
        "This test uses `setTimeout` inside `new Promise` to flip a sentinel flag and resolve. Replace the guessed delay with `Promise.withResolvers()` settled by the lifecycle event under test.",
    },
  },
  createOnce(context) {
    return {
      before: () => isTestFile(context.filename),
      NewExpression(node) {
        if (node.callee.type !== "Identifier" || node.callee.name !== "Promise") return;
        const executor = inlineFunctionArgument(node);
        const firstParam = executor?.params[0];
        if (executor === null || firstParam?.type !== "Identifier") return;
        const hit = findTimedSentinel(executor.body, firstParam.name);
        if (hit !== null) context.report({ node: hit, messageId: "timedSentinel" });
      },
    };
  },
});
