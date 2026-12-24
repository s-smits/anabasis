// no fix
import { defineRule } from "@oxlint/plugins";
import type { RuleExample } from "#tools/oxlint/rule-examples.ts";
import { calleeName } from "../shared.ts";

export const noMathRandomRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Forbid unseeded Math.random(); use a seeded PRNG, mkdtempSync, or crypto.randomUUID.",
      examples: [
        {
          before: "const dir = join(tmpdir(), `demo-${Math.random().toString(36).slice(2)}`);",
          after: 'const dir = mkdtempSync(join(tmpdir(), "demo-"));',
        },
        {
          before: "const pick = Math.random() < 0.5;",
          after: "const pick = nextSeeded(state) < 0.5;",
          path: "test/example.test.ts",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      unseededRandom:
        "`Math.random()` makes behaviour and tests non-reproducible. Use a deterministic seeded generator for sampling/property tests, `mkdtempSync` for temp paths, or `crypto.randomUUID()` for opaque ids.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (calleeName(node) === "Math.random") {
          context.report({ node, messageId: "unseededRandom" });
        }
      },
    };
  },
});
