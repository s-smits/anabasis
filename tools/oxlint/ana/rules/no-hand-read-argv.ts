// no fix
import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import type { RuleExample } from "../../rule-examples.ts";
import {
  argumentOf,
  calleeName,
  forwardingTracker,
  identifierName,
  isNamedMember,
  isOneOf,
  isTestFile,
  isUnder,
} from "../shared.ts";

const OWNER = ".claude/skills/main/cli.ts";
const ARGV_OWNERS = new Set(["Bun", "process", "runtimeProcess"]);
const LIBRARY = /(?:^|\/)main\/cli(?:\.ts)?$/u;

const isArgv = (node: ESTree.MemberExpression): boolean =>
  !node.computed &&
  node.property.type === "Identifier" &&
  node.property.name === "argv" &&
  node.object.type === "Identifier" &&
  ARGV_OWNERS.has(node.object.name);

const isExecutable = (argv: ESTree.MemberExpression): boolean =>
  argv.parent.type === "MemberExpression" &&
  argv.parent.object === argv &&
  argv.parent.computed &&
  argv.parent.property.type === "Literal" &&
  argv.parent.property.value === 0;

function sliceCall(argv: ESTree.MemberExpression): ESTree.CallExpression | null {
  const member = argv.parent;
  if (!isNamedMember(member) || member.object !== argv || identifierName(member.property) !== "slice") {
    return null;
  }
  const call = member.parent;
  return call.type === "CallExpression" && call.callee === member ? call : null;
}

export const noHandReadArgvRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Parse a skill script's arguments through .claude/skills/main/cli.ts.",
      examples: [
        {
          before: "const [campaign] = Bun.argv.slice(2);\nprintStatus(campaign);",
          after:
            'import { runCommand } from "#skills/main/cli.ts";\n\nconst spec = { name: "status", usage: "status <campaign>", positionals: 1 };\nif (import.meta.main) await runCommand(spec, ({ positionals }) => printStatus(positionals[0]));',
          path: ".claude/skills/run-management/scripts/status.ts",
        },
        {
          before: 'const json = Bun.argv.includes("--json");',
          after:
            'import { runCommand } from "#skills/main/cli.ts";\n\nconst spec = { name: "status", usage: "status [--json]", options: { json: "flag" } } as const;\nif (import.meta.main) await runCommand(spec, ({ flag }) => printStatus(flag("json")));',
          path: ".claude/skills/run-management/scripts/status.ts",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      handRead:
        "`{{read}}` reads the process arguments by hand. Declare them in a runCommand spec from .claude/skills/main/cli.ts, so a misspelled flag refuses instead of being ignored.",
    },
  },
  createOnce(context) {
    let library = new Set<string>();
    let reads: ESTree.MemberExpression[] = [];
    const local = forwardingTracker();
    const isLibrary = (name: string): boolean => library.has(name);

    return {
      before: () =>
        isUnder(context.filename, ".claude/skills") &&
        !isTestFile(context.filename) &&
        !isOneOf(context.filename, [OWNER]),
      Program(program) {
        library = new Set();
        for (const statement of program.body) {
          if (statement.type !== "ImportDeclaration" || !LIBRARY.test(statement.source.value)) continue;
          for (const specifier of statement.specifiers) library.add(specifier.local.name);
        }
        local.reset();
        reads = [];
      },
      FunctionDeclaration: (node) => local.declareFunction(node),
      VariableDeclarator: (node) => local.declareBinding(node),
      CallExpression: (node) => local.call(node),
      MemberExpression(node) {
        if (isArgv(node) && !isExecutable(node)) reads.push(node);
      },
      "Program:exit": () => {
        for (const argv of reads) {
          const slice = sliceCall(argv);
          const target = slice === null ? null : argumentOf(slice);
          const callee = target === null ? null : calleeName(target.call);
          if (target !== null && callee !== null && local.reaches(callee, target.index, isLibrary)) continue;
          const indexed =
            argv.parent.type === "MemberExpression" && !isNamedMember(argv.parent) ? argv.parent : argv;
          context.report({
            node: argv,
            messageId: "handRead",
            data: { read: context.sourceCode.getText(slice ?? indexed) },
          });
        }
      },
    };
  },
});
