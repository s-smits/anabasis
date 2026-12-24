// no fix
import { defineRule, type ESTree } from "@oxlint/plugins";
import { asString, isString } from "#src/meta/json-shape.ts";
import {
  type KeyedNode as AnyNode,
  functionParameterTypeAnnotation,
  isNode,
  nodeFields,
} from "#tools/oxlint/anti-slop/shared.ts";
import type { RuleExample } from "#tools/oxlint/rule-examples.ts";
import { containsUnknownType } from "../shared.ts";

type Parameter = ESTree.ParamPattern;

const PROVING_NAME = /^(?:is|as|has|assert|ensure|require|validate|parse)[A-Z0-9]/u;
const PROVING_CALLS = new Set(["errorMessage", "errorCode"]);
const FUNCTION_TYPES = new Set(["ArrowFunctionExpression", "FunctionDeclaration", "FunctionExpression"]);
const NULL_OPS = new Set(["===", "!==", "==", "!="]);

interface BodyEvidence {
  proved: Set<string>;
  aliases: { from: string; to: string }[];
  calls: { argument: string; callee: string; index: number }[];
}

interface UnknownParameter {
  index: number;
  name: string | null;
  annotation: ESTree.TSTypeAnnotation;
}

interface Analysed {
  callableAs: string | null;
  parameters: UnknownParameter[];
  predicateOn: string | null;
  evidence: BodyEvidence;
}

const idName = (value: unknown): string | null =>
  isNode(value) && value.type === "Identifier" ? asString(value.name) : null;

const isNullish = (value: unknown): boolean =>
  isNode(value) && (value.type === "Literal" ? value.value === null : idName(value) === "undefined");

function walkOwnBody(root: AnyNode, visit: (node: AnyNode) => void): void {
  visit(root);
  for (const [key, child] of Object.entries(root)) {
    if (key === "parent") continue;
    for (const item of Array.isArray(child) ? child : [child]) {
      if (isNode(item) && !FUNCTION_TYPES.has(item.type)) walkOwnBody(item, visit);
    }
  }
}

function parameterName(parameter: Parameter): string | null {
  if (parameter.type === "TSParameterProperty") return parameterName(parameter.parameter);
  if (parameter.type === "AssignmentPattern") return parameterName(parameter.left);
  if (parameter.type === "RestElement") return parameterName(parameter.argument);
  return idName(parameter);
}

function callTarget(node: AnyNode): string | null {
  const { callee } = node;
  if (!isNode(callee)) return null;
  if (callee.type === "Identifier") return asString(callee.name);
  if (callee.type !== "MemberExpression" || callee.computed) return null;
  return isNode(callee.property) ? asString(callee.property.name) : null;
}

function readBody(body: AnyNode): BodyEvidence {
  const evidence: BodyEvidence = { proved: new Set(), aliases: [], calls: [] };
  walkOwnBody(body, (node) => {
    if (node.type === "UnaryExpression" && node.operator === "typeof") {
      const name = idName(node.argument);
      if (name !== null) evidence.proved.add(name);
    } else if (node.type === "BinaryExpression") {
      const op = node.operator;
      const left = idName(node.left);
      const right = idName(node.right);
      if (op === "instanceof" && left !== null) evidence.proved.add(left);
      if (op === "in" && right !== null) evidence.proved.add(right);
      if (isString(op) && NULL_OPS.has(op)) {
        if (left !== null && isNullish(node.right)) evidence.proved.add(left);
        if (right !== null && isNullish(node.left)) evidence.proved.add(right);
      }
    } else if (node.type === "CallExpression") {
      const callee = callTarget(node);
      if (callee === null) return;
      const proves = PROVING_NAME.test(callee) || PROVING_CALLS.has(callee);
      const args = Array.isArray(node.arguments) ? node.arguments : [];
      for (const [index, argument] of args.entries()) {
        const name = idName(argument);
        if (name === null) continue;
        if (proves) evidence.proved.add(name);
        else evidence.calls.push({ argument: name, callee, index });
      }
    } else if (node.type === "VariableDeclarator") {
      const to = idName(node.id);
      if (to === null || !isNode(node.init)) return;
      walkOwnBody(node.init, (inner) => {
        const from = idName(inner);
        if (from !== null && from !== to) evidence.aliases.push({ from, to });
      });
    }
  });
  return evidence;
}

function typePredicateName(node: AnyNode): string | null {
  const ret = node.returnType;
  const ann = isNode(ret) ? ret.typeAnnotation : null;
  return isNode(ann) && ann.type === "TSTypePredicate" ? idName(ann.parameterName) : null;
}

export const noUnprovenUnknownParameterRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow `unknown` parameters except where the function proves the value: a type predicate, a narrowing guard, or a value handed to another prover.",
      examples: [
        {
          before:
            "function appendCompleted(path: string, value: unknown): void {\n  appendFileSync(path, capturedJsonStringify(value));\n}",
          after:
            "function appendCompleted(path: string, value: JsonValue): void {\n  appendFileSync(path, capturedJsonStringify(value));\n}",
        },
        {
          before: "function taskIdOf(value: unknown): string {\n  return (value as Task).id;\n}",
          after:
            "function taskIdOf(value: unknown): string | null {\n  return isRecord(value) && isString(value.id) ? value.id : null;\n}",
        },
        {
          before: "function given(value: unknown): boolean {\n  return Boolean(value);\n}",
          after: "function given(value: unknown): boolean {\n  return value !== undefined;\n}",
        },
        {
          before: "export const reader = { size(value: unknown) { return String(value).length; } };",
          after: "export const reader = { size(value: string) { return value.length; } };",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      unproven:
        "Parameter `{{parameter}}` arrives as `unknown` and this function never proves it. Declare the type it already has, or guard the value here so the `unknown` states a real question.",
    },
  },
  createOnce(context) {
    const analysed: Analysed[] = [];
    const byName = new Map<string, Analysed>();
    const bodiless: UnknownParameter[] = [];
    const named = new Map<number, string>();

    const unknownParameters = (params: readonly Parameter[]): UnknownParameter[] =>
      params.flatMap((parameter, index) => {
        const annotation = functionParameterTypeAnnotation(parameter);
        if (
          annotation === null ||
          annotation === undefined ||
          !containsUnknownType(annotation.typeAnnotation)
        ) {
          return [];
        }
        const name = parameterName(parameter);
        return name === "cause" ? [] : [{ index, name, annotation }];
      });

    const pushBodiless = (node: AnyNode, parameters: UnknownParameter[]): void => {
      const predicateOn = typePredicateName(node);
      for (const parameter of parameters) {
        if (parameter.name === null || parameter.name !== predicateOn) bodiless.push(parameter);
      }
    };

    const collect = (node: AnyNode, callableAs: string | null) => {
      const parameters = unknownParameters(
        /* SAFETY: every node type routed here carries an ESTree parameter list. */ node.params as Parameter[],
      );
      if (parameters.length === 0) return;
      if (!isNode(node.body)) {
        pushBodiless(node, parameters);
        return;
      }
      const entry: Analysed = {
        callableAs,
        parameters,
        predicateOn: typePredicateName(node),
        evidence: readBody(node.body),
      };
      analysed.push(entry);
      if (callableAs !== null) byName.set(callableAs, entry);
    };

    const checkBodiless = (node: ESTree.Node & { params: Parameter[] }) =>
      pushBodiless(nodeFields(node), unknownParameters(node.params));

    return {
      Program: () => {
        analysed.length = 0;
        bodiless.length = 0;
        byName.clear();
        named.clear();
      },
      VariableDeclarator(node) {
        const { init } = node;
        if (
          node.id.type === "Identifier" &&
          (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression")
        ) {
          named.set(init.start, node.id.name);
        }
      },
      ArrowFunctionExpression: (node) => collect(nodeFields(node), named.get(node.start) ?? null),
      FunctionExpression: (node) => collect(nodeFields(node), named.get(node.start) ?? null),
      FunctionDeclaration: (node) => collect(nodeFields(node), node.id?.name ?? null),
      TSCallSignatureDeclaration: checkBodiless,
      TSConstructSignatureDeclaration: checkBodiless,
      TSConstructorType: checkBodiless,
      TSDeclareFunction: checkBodiless,
      TSEmptyBodyFunctionExpression: checkBodiless,
      TSFunctionType: checkBodiless,
      TSMethodSignature: checkBodiless,
      "Program:exit": () => {
        for (let pass = 0; pass < analysed.length + 1; pass += 1) {
          let moved = false;
          for (const entry of analysed) {
            const { proved, aliases, calls } = entry.evidence;
            for (const { from, to } of aliases) {
              if (!proved.has(to) || proved.has(from)) continue;
              proved.add(from);
              moved = true;
            }
            for (const { argument, callee, index } of calls) {
              const target = byName.get(callee);
              if (target === undefined || proved.has(argument)) continue;
              const param = target.parameters.find((c) => c.index === index);
              if (param !== undefined && (param.name === null || !target.evidence.proved.has(param.name))) {
                continue;
              }
              proved.add(argument);
              moved = true;
            }
          }
          if (!moved) break;
        }
        const report = (name: string | null, annotation: ESTree.TSTypeAnnotation) =>
          context.report({
            node: annotation.typeAnnotation,
            messageId: "unproven",
            data: { parameter: name ?? "(destructured)" },
          });
        for (const { name, annotation } of bodiless) report(name, annotation);
        for (const entry of analysed) {
          for (const { name, annotation } of entry.parameters) {
            if (name === null || (entry.predicateOn !== name && !entry.evidence.proved.has(name))) {
              report(name, annotation);
            }
          }
        }
      },
    };
  },
});
