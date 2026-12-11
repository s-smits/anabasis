import { defineRule } from "@oxlint/plugins";
import type { ESTree, Fix, Fixer } from "@oxlint/plugins";
import type { RuleExample } from "../../rule-examples.ts";
import { importSpecifier, isTestFile, isUnder } from "../shared.ts";

const OWNER = new Map([
  ["node:fs", "filesystem.ts"],
  ["node:fs/promises", "filesystem.ts"],
  ["node:path", "path.ts"],
  ["node:os", "os.ts"],
  ["node:net", "network.ts"],
  ["node:module", "modules.ts"],
  ["node:assert/strict", "assert.ts"],
]);
const PROMISED = new Set(["mkdir", "mkdtemp", "readdir", "rm"]);

const movable = (node: ESTree.ImportDeclaration): boolean =>
  node.importKind !== "type" &&
  node.specifiers.length > 0 &&
  node.specifiers.every((s) => s.type === "ImportSpecifier" && s.importKind !== "type");

const askedFor = (spec: ESTree.ImportDeclarationSpecifier): string =>
  spec.type === "ImportSpecifier" ? ("name" in spec.imported ? spec.imported.name : spec.imported.value) : "";

export const requireMetaRuntimeImportRule = defineRule({
  meta: {
    type: "problem",
    fixable: "code",
    docs: {
      description: "Import host runtime capabilities from src/meta, which owns that surface.",
      examples: [
        {
          before: 'import { readFileSync } from "node:fs";\nconst text = readFileSync(logPath, "utf8");',
          after:
            'import { readFileSync } from "./meta/filesystem.ts";\nconst text = readFileSync(logPath, "utf8");',
        },
        {
          before:
            'import { dirname } from "./meta/path.ts";\nimport { join } from "node:path";\nconst logPath = join(dirname(root), "journal.jsonl");',
          after:
            'import { dirname, join } from "./meta/path.ts";\nconst logPath = join(dirname(root), "journal.jsonl");',
        },
      ] satisfies RuleExample[],
    },
    messages: {
      directBuiltin:
        'Import "{{builtin}}" through src/meta, which owns the runtime surface: re-export what this file needs from the module there that already wraps it, or add one beside them. A direct import is a second door isolation cannot close.',
    },
  },
  createOnce(context) {
    const metaImports = new Map<string, ESTree.ImportDeclaration>();

    function move(fixer: Fixer, node: ESTree.ImportDeclaration, owner: string): Fix | Fix[] | null {
      if (!movable(node)) return null;
      if (node.source.value === "node:fs" && node.specifiers.some((one) => PROMISED.has(askedFor(one)))) {
        return null;
      }
      const names = node.specifiers.map((s) => context.sourceCode.getText(s)).join(", ");
      const existing = metaImports.get(owner);
      if (existing === undefined) {
        return fixer.replaceText(
          node,
          `import { ${names} } from "${importSpecifier(context.filename, `src/meta/${owner}`)}";`,
        );
      }
      const last = existing.specifiers.at(-1);
      if (last === undefined) return null;
      const end = context.sourceCode.getText().charAt(node.end) === "\n" ? node.end + 1 : node.end;
      return [fixer.insertTextAfter(last, `, ${names}`), fixer.replaceTextRange([node.start, end], "")];
    }

    return {
      before: () => {
        metaImports.clear();
        return (
          !isUnder(context.filename, "src/meta") &&
          !isTestFile(context.filename) &&
          !isUnder(context.filename, ".claude")
        );
      },
      Program(node) {
        for (const statement of node.body) {
          if (statement.type !== "ImportDeclaration" || !movable(statement)) continue;
          const [, module] = /\/meta\/(?<module>[\w-]+\.ts)$/u.exec(statement.source.value) ?? [];
          if (module !== undefined) metaImports.set(module, statement);
        }
      },
      ImportDeclaration(node) {
        const source = node.source.value;
        if (!source.startsWith("node:")) return;
        const owner = OWNER.get(source);
        context.report({
          node: node.source,
          messageId: "directBuiltin",
          data: { builtin: source },
          fix: (fixer) => (owner === undefined ? null : move(fixer, node, owner)),
        });
      },
      ExportNamedDeclaration(node) {
        if (node.source?.value.startsWith("node:") === true) {
          context.report({
            node: node.source,
            messageId: "directBuiltin",
            data: { builtin: node.source.value },
          });
        }
      },
    };
  },
});
