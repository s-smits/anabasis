// no fix
import { defineRule } from "@oxlint/plugins";
import { hasMinWords } from "#tools/oxlint/comment-markers.ts";
import type { RuleExample } from "#tools/oxlint/rule-examples.ts";

const DIRECTIVE =
  /^\s*(?:oxlint|eslint)-disable(?:-next-line|-line)?(?:\s+(?<rules>(?!--\s).*?))?(?:\s+--\s+(?<reason>.*))?\s*$/su;
const SLOP_RULE = /(?:^|[\s,])(?<rule>(?:ana|anti-slop)\/[\w-]+)/gu;

export const noInlineSlopAnswerRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Answer an ana or anti-slop finding in tools/oxlint/not-slop.tsv, and require a named core rule with a checkable `-- <reason>` on every inline disable comment.",
      examples: [
        {
          before:
            '// oxlint-disable-next-line anti-slop/no-runtime-typeof\nconst named = isString(value) ? value : "unnamed";',
          after: 'const named = isString(value) ? value : "unnamed";',
        },
        {
          before: "// oxlint-disable-next-line\nfor (const solve of solves) await settle(solve);",
          after:
            "// oxlint-disable-next-line no-await-in-loop -- each solve settles before the next starts\nfor (const solve of solves) await settle(solve);",
        },
        {
          before: "// oxlint-disable-next-line import/no-default-export\nexport default plugin;",
          after:
            "// oxlint-disable-next-line import/no-default-export -- Oxlint loads a JS plugin from its default export\nexport default plugin;",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      inlineAnswer:
        '{{rules}} answered by a disable comment, which outlives an edit to the line it excuses. Remove it, run bun run lint for the finding\'s id, and answer it with bun run not-slop -- answer <id> "<why>".',
      everyRule:
        'A disable comment that names no rule silences every rule, the ana and anti-slop ones among them. Name the core rule it answers, and answer a slop finding with bun run not-slop -- answer <id> "<why>".',
      missingReason:
        "This disable comment gives no checkable `-- <reason>` (at least three words). Fix the code, or state why this core rule does not apply here.",
    },
  },
  createOnce(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const directive = DIRECTIVE.exec(comment.value);
          if (directive === null) continue;
          const rules = directive.groups?.rules ?? "";
          if (rules.trim() === "") {
            context.report({ node: comment, messageId: "everyRule" });
            continue;
          }
          const named = [...rules.matchAll(SLOP_RULE)].map((match) => match.groups?.rule ?? "");
          if (named.length > 0) {
            context.report({ node: comment, messageId: "inlineAnswer", data: { rules: named.join(", ") } });
            continue;
          }
          const reason = directive.groups?.reason ?? "";
          if (!hasMinWords(reason)) {
            context.report({ node: comment, messageId: "missingReason" });
          }
        }
      },
    };
  },
});
