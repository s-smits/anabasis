import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import { resolveVariable } from "../../anti-slop/shared.ts";
import type { RuleExample } from "../../rule-examples.ts";
import { importTracker, isOneArgumentCall, isOneOf } from "../shared.ts";

const OWNER = "src/meta/json-shape.ts";
const MODULE = "json-shape.ts";
const HELPERS = new Map([
  ["isString", "asString"],
  ["isNumber", "asNumber"],
  ["isRecord", "asRecord"],
]);

const isNullLiteral = (node: ESTree.Expression): boolean => node.type === "Literal" && node.value === null;

function isPureRead(node: ESTree.Expression): boolean {
  if (node.type === "Identifier") return true;
  if (node.type === "ChainExpression") return isPureRead(node.expression);
  if (node.type === "MemberExpression") {
    return (
      isPureRead(node.object) &&
      (!node.computed || node.property.type === "Literal" || node.property.type === "Identifier")
    );
  }
  return false;
}

function predicateCall(node: ESTree.Expression): {
  readonly callee: ESTree.IdentifierReference;
  readonly helper: string;
  readonly argument: ESTree.Expression;
} | null {
  if (!isOneArgumentCall(node) || node.callee.type !== "Identifier") return null;
  const helper = HELPERS.get(node.callee.name);
  const [argument] = node.arguments;
  if (helper === undefined || argument === undefined || argument.type === "SpreadElement") return null;
  return { callee: node.callee, helper, argument };
}

export const noHandRolledJsonNarrowRule = defineRule({
  meta: {
    type: "suggestion",
    fixable: "code",
    docs: {
      description:
        "Narrow JsonValue/unknown to string, number, or record via asString, asNumber, or asRecord.",
      examples: [
        {
          before: "const id = isString(data.id) ? data.id : null;",
          after: 'import { asString } from "./meta/json-shape.ts";\n\nconst id = asString(data.id);',
        },
        {
          before: "const billed = isNumber(end?.billed) ? end.billed : null;",
          after: 'import { asNumber } from "./meta/json-shape.ts";\n\nconst billed = asNumber(end?.billed);',
        },
      ] satisfies RuleExample[],
    },
    messages: {
      handRolled:
        "Use `{{owner}}({{subject}})` from `src/meta/json-shape.ts` instead of repeating a null-fallback ternary.",
    },
  },
  createOnce(context) {
    const imports = importTracker(MODULE, OWNER);
    return {
      before: () => !isOneOf(context.filename, [OWNER]),
      Program: (node) => imports.read(node),
      ConditionalExpression(node) {
        const [negated, expr]: readonly [boolean, ESTree.Expression] =
          node.test.type === "UnaryExpression" && node.test.operator === "!"
            ? [true, node.test.argument]
            : [false, node.test];
        const matched = predicateCall(expr);
        if (matched === null || !isPureRead(matched.argument)) return;
        const variable = resolveVariable(context.sourceCode, matched.callee);
        if (
          variable !== null &&
          !variable.defs.some(
            (def) =>
              def.type === "ImportBinding" &&
              def.parent?.type === "ImportDeclaration" &&
              (def.parent.source.value === MODULE || def.parent.source.value.endsWith(`/${MODULE}`)),
          )
        ) {
          return;
        }
        const kept = negated ? node.alternate : node.consequent;
        const fallback = negated ? node.consequent : node.alternate;
        if (!isNullLiteral(fallback)) return;
        const subject = context.sourceCode.getText(matched.argument);
        const keptText = context.sourceCode.getText(kept);
        if (keptText !== subject && keptText !== subject.replaceAll("?.[", "[").replaceAll("?.", ".")) return;
        context.report({
          node,
          messageId: "handRolled",
          data: { owner: matched.helper, subject },
          fix: (fixer) => [
            fixer.replaceText(node, `${matched.helper}(${subject})`),
            imports.fix(fixer, matched.helper, context.filename),
          ],
        });
      },
    };
  },
});
