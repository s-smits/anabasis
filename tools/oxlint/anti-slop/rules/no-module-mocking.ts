// no fix
import { defineRule } from "@oxlint/plugins";
import type { ESTree, SourceCode } from "@oxlint/plugins";
import { isTestFile } from "../../ana/shared.ts";
import type { RuleExample } from "../../rule-examples.ts";
import { resolveVariable } from "../shared.ts";

const MODULE_MOCK_METHODS = new Set(["doMock", "mock", "unstable_mockModule"]);
const CLOCK_METHODS = new Set(["setSystemTime", "useFakeTimers"]);
const STEERING_GLOBALS = new Set(["Bun", "Date", "Math", "crypto", "globalThis", "performance", "process"]);
const OWN_MEMBERS = new Set(["env", "execPath", "exitCode"]);
const FRAMEWORK_SOURCES = new Map([
  ["vitest", "vi"],
  ["@jest/globals", "jest"],
]);

const importedName = (node: ESTree.Node): string | null =>
  node.type === "ImportSpecifier"
    ? node.imported.type === "Identifier"
      ? node.imported.name
      : node.imported.value
    : null;

function importOf(sourceCode: SourceCode, identifier: ESTree.IdentifierReference) {
  const def = resolveVariable(sourceCode, identifier)?.defs.find(
    (c) => c.type === "ImportBinding" && c.parent?.type === "ImportDeclaration",
  );
  return def?.parent?.type === "ImportDeclaration"
    ? { source: def.parent.source.value, node: def.node }
    : null;
}

const isBunTest = (sourceCode: SourceCode, expr: ESTree.Expression, name: string): boolean =>
  expr.type === "Identifier" &&
  importOf(sourceCode, expr)?.source === "bun:test" &&
  importedName(importOf(sourceCode, expr)?.node ?? expr) === name;

function isTestFrameworkObject(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
): expression is ESTree.IdentifierReference {
  if (expression.type !== "Identifier") return false;
  const named = expression.name === "vi" || expression.name === "jest";
  if (named && sourceCode.isGlobalReference(expression)) return true;
  const variable = resolveVariable(sourceCode, expression);
  if (variable === null || variable.defs.length === 0) return named;
  const binding = importOf(sourceCode, expression);
  if (binding === null) return false;
  const name = importedName(binding.node);
  return (
    FRAMEWORK_SOURCES.get(binding.source) === name ||
    (binding.source === "bun:test" && (name === "vi" || name === "jest"))
  );
}

function isSharedObject(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  if (expression.type !== "Identifier") return false;
  if (importOf(sourceCode, expression) !== null) return true;
  if (!STEERING_GLOBALS.has(expression.name)) return false;
  const variable = resolveVariable(sourceCode, expression);
  return variable === null || variable.defs.length === 0;
}

const literalName = (key: ESTree.Node): string | null => (key.type === "Literal" ? String(key.value) : null);

const memberName = (member: ESTree.MemberExpression): string | null =>
  !member.computed && member.property.type === "Identifier"
    ? member.property.name
    : literalName(member.property);

const replacesShared = (
  sourceCode: SourceCode,
  target: ESTree.Expression | undefined,
  key: string | null,
): boolean =>
  target !== undefined && key !== null && !OWN_MEMBERS.has(key) && isSharedObject(sourceCode, target);

const frameworkMethod = (sourceCode: SourceCode, callee: ESTree.Expression): string | null =>
  callee.type === "MemberExpression" && isTestFrameworkObject(sourceCode, callee.object)
    ? memberName(callee)
    : null;

function isMockCall(sourceCode: SourceCode, node: ESTree.CallExpression, filename: string): boolean {
  const { callee } = node;
  if (callee.type === "Super" || callee.type === "V8IntrinsicExpression") return false;
  if (
    callee.type === "Identifier" &&
    node.arguments.length > 0 &&
    isBunTest(sourceCode, callee, "setSystemTime")
  ) {
    return true;
  }
  const fw = frameworkMethod(sourceCode, callee);
  if (
    callee.type === "MemberExpression" &&
    ((memberName(callee) === "module" && isBunTest(sourceCode, callee.object, "mock")) ||
      (fw !== null &&
        (MODULE_MOCK_METHODS.has(fw) ||
          (CLOCK_METHODS.has(fw) && (fw === "useFakeTimers" || node.arguments.length > 0)))))
  ) {
    return true;
  }
  const [target, key] = node.arguments;
  if (target === undefined || target.type === "SpreadElement") return false;
  const test = isTestFile(filename);
  const objMethod =
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Object" &&
    (resolveVariable(sourceCode, callee.object)?.defs.length ?? 0) === 0
      ? memberName(callee)
      : null;
  if (test && objMethod === "assign") return isSharedObject(sourceCode, target);
  if (key === undefined) return false;
  const spies = (callee.type === "Identifier" && isBunTest(sourceCode, callee, "spyOn")) || fw === "spyOn";
  return (
    (spies || (test && objMethod === "defineProperty")) &&
    replacesShared(sourceCode, target, literalName(key))
  );
}

export const noModuleMockingRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow module mocking and replacing a module's or a shared global's members; tests must replace dependencies through real interfaces.",
      examples: [
        {
          path: "test/round.test.ts",
          before:
            'import { mock } from "bun:test";\nmock.module("#src/kernel/log.ts", () => ({ append: () => undefined }));',
          after:
            "const events: LogEvent[] = [];\nawait runRound(task, { append: (event: LogEvent) => events.push(event) });",
        },
        {
          path: "test/host.test.ts",
          before: 'import { spyOn } from "bun:test";\nspyOn(Date, "now").mockImplementation(() => 0);',
          after:
            "const idle = { load: () => 0, cores: 8, now: () => 0 };\nexpect(await waitForHost(idle)).toBe(0);",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      moduleMock:
        "Replace module mocking with dependency injection through a real interface, service layer, or faithful test implementation.",
    },
  },
  createOnce(context) {
    return {
      AssignmentExpression(node) {
        const { left } = node;
        if (
          left.type === "MemberExpression" &&
          isTestFile(context.filename) &&
          replacesShared(context.sourceCode, left.object, memberName(left))
        ) {
          context.report({ node, messageId: "moduleMock" });
        }
      },
      CallExpression(node) {
        if (isMockCall(context.sourceCode, node, context.filename)) {
          context.report({ node, messageId: "moduleMock" });
        }
      },
    };
  },
});
