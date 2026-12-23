import { defineRule, type ESTree } from "@oxlint/plugins";
import type { RuleExample } from "#tools/oxlint/rule-examples.ts";
import { subpathAlias } from "#tools/oxlint/ana/shared.ts";

export const preferSubpathImportRule = defineRule({
  meta: {
    type: "suggestion",
    fixable: "code",
    docs: {
      description: "Spell an import that climbs two or more directories through its subpath alias.",
      examples: [
        {
          before: 'import { join } from "../../src/meta/path.ts";',
          after: 'import { join } from "#src/meta/path.ts";',
          path: "tools/runtime/lint.ts",
        },
        {
          before: 'const { receipts } = await import("../../../../tools/runs/receipt.ts");',
          after: 'const { receipts } = await import("#tools/runs/receipt.ts");',
          path: ".claude/skills/oracle-handover/scripts/open-pulls.ts",
        },
        {
          before: 'export * from "../../src/meta/path.ts";',
          after: 'export * from "#src/meta/path.ts";',
          path: "tools/runtime/lint.ts",
        },
        {
          before: 'export type Row = import("../../src/kernel/log.ts").LogEvent;',
          after: 'export type Row = import("#src/kernel/log.ts").LogEvent;',
          path: "tools/runtime/lint.ts",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      climbing:
        'Import "{{alias}}" rather than "{{specifier}}": this package maps it to the same file, and the alias reads the same from every depth.',
    },
    schema: [
      {
        type: "object",
        properties: { relativeOnly: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
    defaultOptions: [{ relativeOnly: [] }],
  },
  createOnce(context) {
    function check(source: ESTree.Node): void {
      const option = context.options?.[0];
      const listed = option instanceof Object && !Array.isArray(option) ? option.relativeOnly : undefined;
      const spelled = context.sourceCode.getText(source);
      const specifier = spelled.slice(1, -1);
      const alias = subpathAlias(
        context.filename,
        specifier,
        Array.isArray(listed) ? listed.map(String) : [],
      );
      if (alias === null) return;
      context.report({
        node: source,
        messageId: "climbing",
        data: { alias, specifier },
        fix: (fixer) => fixer.replaceText(source, spelled.charAt(0) + alias + spelled.charAt(0)),
      });
    }

    return {
      ImportDeclaration: ({ source }) => check(source),
      ExportAllDeclaration: ({ source }) => check(source),
      ExportNamedDeclaration({ source }) {
        if (source !== null) check(source);
      },
      TSImportType: ({ source }) => check(source),
      ImportExpression({ source }) {
        if (source.type === "Literal") check(source);
      },
    };
  },
});
