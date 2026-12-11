import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import type { RuleExample } from "../../rule-examples.ts";
import { importTracker, isOneArgumentCall, isOneOf, isUnder } from "../shared.ts";

const OWNER = "src/meta/runtime-values.ts";

export const noHandRolledErrorRenderRule = defineRule({
  meta: {
    type: "suggestion",
    fixable: "code",
    docs: {
      description: "Render a caught value through errorMessage or asError, which own that decision.",
      examples: [
        {
          before: "const reason = cause instanceof Error ? cause.message : String(cause);",
          after:
            'import { errorMessage } from "#src/meta/runtime-values.ts";\n\nconst reason = errorMessage(cause);',
        },
        {
          before: "throw cause instanceof Error ? cause : new Error(String(cause));",
          after: 'import { asError } from "#src/meta/runtime-values.ts";\n\nthrow asError(cause);',
        },
      ] satisfies RuleExample[],
    },
    messages: {
      handRolled:
        "`{{subject}} instanceof Error ? …` is `{{owner}}({{subject}})`. `src/meta/runtime-values.ts` owns what a caught value reads as, so that decision is made once rather than in every catch.",
    },
  },
  createOnce(context) {
    const imports = importTracker("runtime-values.ts", OWNER);
    const rendersSubject = (node: ESTree.Expression, subject: string): boolean =>
      isOneArgumentCall(node) &&
      node.callee.type === "Identifier" &&
      (node.callee.name === "String" || node.callee.name === "errorMessage") &&
      context.sourceCode.getText(node.arguments[0]) === subject;

    function reportAs(node: ESTree.ConditionalExpression, subject: string, owner: string): void {
      const report = { node, messageId: "handRolled" as const, data: { subject, owner } };
      if (node.test.type === "BinaryExpression" && node.test.left.type === "Identifier") {
        context.report({
          ...report,
          fix: (fixer) => [
            fixer.replaceText(node, `${owner}(${subject})`),
            imports.fix(fixer, owner, context.filename),
          ],
        });
      } else {
        context.report(report);
      }
    }

    return {
      before: () => !isOneOf(context.filename, [OWNER]) && !isUnder(context.filename, "packages/ui"),
      Program: (node) => imports.read(node),
      ConditionalExpression(node) {
        const { test, alternate } = node;
        if (
          test.type !== "BinaryExpression" ||
          test.operator !== "instanceof" ||
          test.right.type !== "Identifier" ||
          test.right.name !== "Error"
        ) {
          return;
        }
        const subject = context.sourceCode.getText(test.left);
        const consequent = context.sourceCode.getText(node.consequent);
        if (consequent === `${subject}.message` && rendersSubject(alternate, subject)) {
          reportAs(node, subject, "errorMessage");
          return;
        }
        if (alternate.type !== "NewExpression" || alternate.arguments.length !== 1) return;
        const [argument] = alternate.arguments;
        if (
          consequent === subject &&
          alternate.callee.type === "Identifier" &&
          alternate.callee.name === "Error" &&
          argument !== undefined &&
          argument.type !== "SpreadElement" &&
          rendersSubject(argument, subject)
        ) {
          reportAs(node, subject, "asError");
        }
      },
    };
  },
});
