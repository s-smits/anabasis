import type { RuleDocs } from "@oxlint/plugins";
import { isRecord, isString } from "../../src/meta/json-shape.ts";
import { PLUGINS } from "./plugins.ts";

export interface RuleExample {
  readonly before: string;
  readonly after: string;
  readonly path?: string;
}

function examplesIn(docs: RuleDocs | undefined): RuleExample[] {
  const examples = docs?.examples;
  if (!Array.isArray(examples)) return [];
  return examples.flatMap((example) => {
    if (!isRecord(example) || !isString(example.before) || !isString(example.after)) return [];
    const { before, after, path } = example;
    return [isString(path) ? { before, after, path } : { before, after }];
  });
}

export function ruleExamples(): Map<string, RuleExample[]> {
  return new Map(
    [...PLUGINS].flatMap(([name, plugin]) =>
      Object.entries(plugin.rules).map(([rule, { meta }]) => [`${name}/${rule}`, examplesIn(meta?.docs)]),
    ),
  );
}

const indented = (text: string): string[] => text.split("\n").map((line) => `      ${line}`);

export const renderedExamples = (rule: string, examples: readonly RuleExample[]): string[] => [
  `  ${rule}, for example:`,
  ...examples.flatMap(({ before, after }) => [
    "    reported:",
    ...indented(before),
    "    passes:",
    ...indented(after),
  ]),
];
