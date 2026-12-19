// no fix
import { defineRule, type ESTree } from "@oxlint/plugins";
import type { RuleExample } from "../../rule-examples.ts";
import { identifierName, isNamedMember, propertyName } from "../shared.ts";

const FUNCTION_SCOPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

function isAbortSignalAny(node: ESTree.Expression | null | undefined): boolean {
  if (node == null) return false;
  if (node.type === "ConditionalExpression") {
    return isAbortSignalAny(node.consequent) || isAbortSignalAny(node.alternate);
  }
  return (
    node.type === "CallExpression" &&
    isNamedMember(node.callee) &&
    identifierName(node.callee.object) === "AbortSignal" &&
    propertyName(node.callee) === "any"
  );
}

function isAbortListenerCall(node: ESTree.CallExpression): string | null {
  if (!isNamedMember(node.callee) || propertyName(node.callee) !== "addEventListener") return null;
  const signal = identifierName(node.callee.object);
  const [eventArg] = node.arguments;
  if (signal === null || eventArg?.type !== "Literal" || eventArg.value !== "abort") return null;
  return signal;
}

function isPromiseRace(node: ESTree.CallExpression): boolean {
  return (
    isNamedMember(node.callee) &&
    identifierName(node.callee.object) === "Promise" &&
    propertyName(node.callee) === "race"
  );
}

function isGuardExpression(node: ESTree.Node): boolean {
  for (let cur: ESTree.Node = node; cur.parent !== null; cur = cur.parent) {
    const { parent } = cur;
    if (parent.type === "IfStatement" && parent.test === cur) return true;
    if (parent.type === "ConditionalExpression" && parent.test === cur) return true;
    if (parent.type === "LogicalExpression" && parent.left === cur) return true;
    if (
      parent.type === "UnaryExpression" ||
      parent.type === "BinaryExpression" ||
      parent.type === "LogicalExpression"
    ) {
      continue;
    }
    return false;
  }
  return false;
}

function enclosingBlock(node: ESTree.Node): ESTree.Node | null {
  for (let cur: ESTree.Node | null = node.parent; cur !== null; cur = cur.parent) {
    if (cur.type === "BlockStatement" || cur.type === "Program") return cur;
  }
  return null;
}

function nearestFunction(node: ESTree.Node): ESTree.Node | null {
  for (let cur: ESTree.Node | null = node.parent; cur !== null; cur = cur.parent) {
    if (FUNCTION_SCOPES.has(cur.type) || cur.type === "Program") return cur;
  }
  return null;
}

function isInsidePromiseRace(node: ESTree.Node): ESTree.CallExpression | null {
  for (let cur: ESTree.Node | null = node.parent; cur !== null; cur = cur.parent) {
    if (cur.type === "CallExpression" && isPromiseRace(cur)) return cur;
  }
  return null;
}

function declaredIn(
  node: ESTree.Node,
  signal: string,
  compositeSignals: ReadonlyMap<ESTree.Node, ReadonlyMap<string, number>>,
): { readonly block: ESTree.Node; readonly declAt: number } | null {
  for (let cur: ESTree.Node | null = node.parent; cur !== null; cur = cur.parent) {
    if (cur.type === "BlockStatement" || cur.type === "Program") {
      const declAt = compositeSignals.get(cur)?.get(signal);
      if (declAt !== undefined) return { block: cur, declAt };
    }
  }
  return null;
}

export const requireAbortRaceGuardRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require an already-aborted guard before racing on a local AbortSignal.any() listener, because abort listeners never replay a prior abort.",
      examples: [
        {
          before:
            'const stop = AbortSignal.any([a, b]);\nawait Promise.race([work, new Promise((r) => stop.addEventListener("abort", r))]);',
          after:
            'const stop = AbortSignal.any([a, b]);\nif (stop.aborted) return;\nawait Promise.race([work, new Promise((r) => stop.addEventListener("abort", r))]);',
        },
      ] satisfies RuleExample[],
    },
    messages: {
      missingAbortGuard:
        "Abort listener on `{{signal}}` does not fire if `{{signal}}` is already aborted before `Promise.race` starts. Check `if ({{signal}}.aborted)` before racing.",
    },
  },
  createOnce(context) {
    const compositeSignals = new Map<ESTree.Node, Map<string, number>>();
    const guards = new Map<ESTree.Node, Map<string, number[]>>();
    const races = new Map<ESTree.Node, number[]>();
    const listeners: {
      readonly block: ESTree.Node;
      readonly declAt: number;
      readonly signal: string;
      readonly node: ESTree.CallExpression;
      readonly inlineRace: ESTree.CallExpression | null;
      readonly listenerFn: ESTree.Node | null;
    }[] = [];

    const recordGuard = (owner: ESTree.Node | null, signal: string, pos: number) => {
      if (owner === null) return;
      const bySignal = guards.get(owner) ?? new Map<string, number[]>();
      const list = bySignal.get(signal) ?? [];
      list.push(pos);
      bySignal.set(signal, list);
      guards.set(owner, bySignal);
    };

    return {
      VariableDeclarator(node) {
        const name = identifierName(node.id);
        if (name === null || !isAbortSignalAny(node.init)) return;
        const block = enclosingBlock(node);
        if (block === null) return;
        const map = compositeSignals.get(block) ?? new Map<string, number>();
        map.set(name, node.range[0]);
        compositeSignals.set(block, map);
      },
      MemberExpression(node) {
        if (propertyName(node) !== "aborted" || !isGuardExpression(node)) return;
        const name = identifierName(node.object);
        if (name === null) return;
        const owner = nearestFunction(node);
        recordGuard(owner, name, node.range[0]);
      },
      CallExpression(node) {
        if (isNamedMember(node.callee) && propertyName(node.callee) === "throwIfAborted") {
          const name = identifierName(node.callee.object);
          if (name !== null) recordGuard(nearestFunction(node), name, node.range[0]);
          return;
        }
        if (isPromiseRace(node)) {
          const owner = nearestFunction(node);
          if (owner !== null) {
            const list = races.get(owner) ?? [];
            list.push(node.range[0]);
            races.set(owner, list);
          }
          return;
        }
        const signal = isAbortListenerCall(node);
        if (signal === null) return;
        const decl = declaredIn(node, signal, compositeSignals);
        if (decl === null) return;
        listeners.push({
          block: decl.block,
          declAt: decl.declAt,
          signal,
          node,
          inlineRace: isInsidePromiseRace(node),
          listenerFn: nearestFunction(node),
        });
      },
      "Program:exit"() {
        for (const { block, declAt, signal, node, inlineRace, listenerFn } of listeners) {
          const declFn = nearestFunction(block) ?? block;
          const raceAt = inlineRace?.range[0] ?? (races.get(declFn) ?? []).find((pos) => pos > node.range[0]);
          if (raceAt === undefined || raceAt < declAt) continue;
          const outerGuards = guards.get(declFn)?.get(signal) ?? [];
          const hasOuterGuard = outerGuards.some((pos) => pos > declAt && pos < raceAt);
          const hasInlineGuard =
            inlineRace !== null &&
            listenerFn !== null &&
            listenerFn !== declFn &&
            (guards.get(listenerFn)?.get(signal) ?? []).some(
              (pos) => pos > inlineRace.range[0] && pos < node.range[0],
            );
          if (!hasOuterGuard && !hasInlineGuard) {
            context.report({ node, messageId: "missingAbortGuard", data: { signal } });
          }
        }
        compositeSignals.clear();
        guards.clear();
        races.clear();
        listeners.length = 0;
      },
    };
  },
});
