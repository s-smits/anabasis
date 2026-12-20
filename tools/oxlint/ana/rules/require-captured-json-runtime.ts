import { defineRule } from "@oxlint/plugins";
import type { RuleExample } from "#tools/oxlint/rule-examples.ts";
import { calleeName, importTracker, isOneOf, isTestFile, isUnder } from "../shared.ts";

const CAPTURED = new Map([
  [
    "JSON.parse",
    { binding: "capturedJsonParse", advice: ", or parseJsonAs<T> when the bytes have a declared contract" },
  ],
  ["JSON.stringify", { binding: "capturedJsonStringify", advice: "" }],
]);
const MODULE = "src/meta/json-runtime.ts";

export const requireCapturedJsonRuntimeRule = defineRule({
  meta: {
    type: "problem",
    fixable: "code",
    docs: {
      description:
        "Read JSON through capturedJsonParse/parseJsonAs in src, vendor, tools and skills, and write JSON through capturedJsonStringify in src and vendor.",
      examples: [
        {
          before: "const event = JSON.parse(line);",
          after:
            'import { capturedJsonParse } from "./meta/json-runtime.ts";\nconst event = capturedJsonParse(line);',
        },
        {
          before: "const line = `${JSON.stringify(event)}\\n`;",
          after:
            'import { capturedJsonStringify } from "./meta/json-runtime.ts";\nconst line = `${capturedJsonStringify(event)}\\n`;',
        },
      ] satisfies RuleExample[],
    },
    messages: {
      ambient:
        "`{{global}}` is the ambient global (returning `any` on parse and replaceable by loaded modules). Import {{binding}}{{advice}} from src/meta/json-runtime.ts.",
    },
  },
  createOnce(context) {
    const imports = importTracker("json-runtime.ts", MODULE);
    let parseOnly = false;
    return {
      before: () => {
        if (isTestFile(context.filename) || isOneOf(context.filename, [MODULE])) return false;
        const full = isUnder(context.filename, "src") || isUnder(context.filename, "vendor");
        parseOnly = !full;
        return full || isUnder(context.filename, "tools") || isUnder(context.filename, ".claude");
      },
      Program: (node) => imports.read(node),
      CallExpression(node) {
        const spelled = calleeName(node) ?? "";
        if (parseOnly && spelled !== "JSON.parse") return;
        const captured = CAPTURED.get(spelled);
        if (captured === undefined) return;
        context.report({
          node: node.callee,
          messageId: "ambient",
          data: { global: spelled, binding: captured.binding, advice: captured.advice },
          fix: (fixer) => [
            fixer.replaceText(node.callee, captured.binding),
            imports.fix(fixer, captured.binding, context.filename),
          ],
        });
      },
    };
  },
});
