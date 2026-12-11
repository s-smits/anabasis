// no fix
import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import type { RuleExample } from "../../rule-examples.ts";
import { isOneOf, isTestFile, isUnder } from "../shared.ts";

const TREES = [".claude/skills", "src", "tools/runs", "tools/campaign", "tools/eval", "tools/wri"];
const OWNER = "src/meta/git.ts";
const SPAWNERS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync"]);

const isGitLiteral = (node: ESTree.Node | null | undefined): boolean =>
  node?.type === "Literal" && node.value === "git";

const isCommandPosition = (array: ESTree.ArrayExpression): boolean =>
  (array.parent.type === "CallExpression" && array.parent.arguments.includes(array)) ||
  (array.parent.type === "Property" && array.parent.value === array) ||
  (array.parent.type === "VariableDeclarator" && array.parent.init === array);

export const noHandSpelledGitRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Run git through the tree's owner, not a hand-spelled subprocess.",
      examples: [
        {
          before:
            'const head = Bun.spawnSync(["git", "-C", repo, "rev-parse", "HEAD"]).stdout.toString().trim();',
          after:
            'import { gitText } from "#src/meta/git.ts";\n\nconst head = gitText(repo, "rev-parse", "HEAD");',
        },
        {
          before: 'const dirty = (await $`git -C ${repo} status --porcelain`.text()) !== "";',
          after:
            'import { gitText } from "#src/meta/git.ts";\n\nconst dirty = gitText(repo, "status", "--porcelain") !== "";',
        },
      ] satisfies RuleExample[],
    },
    messages: {
      spelled:
        "This spells a git subprocess by hand. Ask gitOutput, gitText or gitMaybe from src/meta/git.ts, which resolves the executable through hostTool and bounds the capture.",
    },
  },
  createOnce(context) {
    const report = (node: ESTree.Node): void => context.report({ node, messageId: "spelled" });
    return {
      before: () =>
        !isTestFile(context.filename) &&
        !isOneOf(context.filename, [OWNER]) &&
        TREES.some((tree) => isUnder(context.filename, tree)),
      CallExpression(node) {
        if (!isGitLiteral(node.arguments[0])) return;
        const { callee } = node;
        const name =
          callee.type === "Identifier"
            ? callee.name
            : callee.type === "MemberExpression" && callee.property.type === "Identifier"
              ? callee.property.name
              : null;
        if ((callee.type === "Identifier" && name === "hostTool") || (name !== null && SPAWNERS.has(name))) {
          report(node);
        }
      },
      ArrayExpression(node) {
        if (isGitLiteral(node.elements[0]) && isCommandPosition(node)) report(node);
      },
      TaggedTemplateExpression(node) {
        const head = node.quasi.quasis[0]?.value.cooked ?? "";
        if (node.tag.type === "Identifier" && node.tag.name === "$" && /^\s*git(?:\s|$)/u.test(head)) {
          report(node);
        }
      },
    };
  },
});
