// no fix
import { defineRule, type ESTree } from "@oxlint/plugins";
import type { RuleExample } from "#tools/oxlint/rule-examples.ts";
import { identifierName, isNamedMember, propertyName } from "../shared.ts";

const FUNCTION_SCOPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

function signalKey(node: ESTree.Node | null | undefined): string | null {
  if (node == null) return null;
  if (node.type === "ChainExpression") return signalKey(node.expression);
  if (node.type === "Identifier") return node.name;
  if (isNamedMember(node)) {
    const base = signalKey(node.object);
    const prop = propertyName(node);
    return base !== null && prop !== null ? `${base}.${prop}` : null;
  }
  return null;
}

function isAbortListenerCall(node: ESTree.CallExpression): string | null {
  if (!isNamedMember(node.callee) || propertyName(node.callee) !== "addEventListener") return null;
  const signal = signalKey(node.callee.object);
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
    if (parent.type === "ChainExpression") continue;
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

function ownerFunction(node: ESTree.Node, inlineRace: ESTree.CallExpression | null): ESTree.Node | null {
  return inlineRace !== null ? nearestFunction(inlineRace) : nearestFunction(node);
}

export const requireAbortRaceGuardRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require an already-aborted guard before racing on an AbortSignal listener, because abort listeners never replay a prior abort.",
      examples: [
        {
          before:
            'async function wait(stop: AbortSignal, work: Promise<void>) {\n  await Promise.race([work, new Promise((r) => stop.addEventListener("abort", r))]);\n}',
          after:
            'async function wait(stop: AbortSignal, work: Promise<void>) {\n  if (stop.aborted) return;\n  await Promise.race([work, new Promise((r) => stop.addEventListener("abort", r))]);\n}',
        },
      ] satisfies RuleExample[],
    },
    messages: {
      missingAbortGuard:
        "Abort listener on `{{signal}}` does not fire if `{{signal}}` is already aborted before `Promise.race` starts. Check `if ({{signal}}.aborted)` before racing.",
    },
  },
  createOnce(context) {
    const guards = new Map<ESTree.Node, Map<string, number[]>>();
    const races = new Map<ESTree.Node, number[]>();
    const listeners: {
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
      MemberExpression(node) {
        if (propertyName(node) !== "aborted" || !isGuardExpression(node)) return;
        const name = signalKey(node.object);
        if (name !== null) recordGuard(nearestFunction(node), name, node.range[0]);
      },
      CallExpression(node) {
        if (isNamedMember(node.callee) && propertyName(node.callee) === "throwIfAborted") {
          const name = signalKey(node.callee.object);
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
        listeners.push({
          signal,
          node,
          inlineRace: isInsidePromiseRace(node),
          listenerFn: nearestFunction(node),
        });
      },
      "Program:exit"() {
        for (const { signal, node, inlineRace, listenerFn } of listeners) {
          const raceOwner = ownerFunction(node, inlineRace);
          if (raceOwner === null) continue;
          const raceAt =
            inlineRace?.range[0] ?? (races.get(raceOwner) ?? []).find((pos) => pos > node.range[0]);
          if (raceAt === undefined) continue;
          const hasOuterGuard = (guards.get(raceOwner)?.get(signal) ?? []).some((pos) => pos < raceAt);
          const hasInlineGuard =
            listenerFn !== null &&
            listenerFn !== raceOwner &&
            (guards.get(listenerFn)?.get(signal) ?? []).some((pos) => pos < node.range[0]);
          if (!hasOuterGuard && !hasInlineGuard) {
            context.report({ node, messageId: "missingAbortGuard", data: { signal } });
          }
        }
        guards.clear();
        races.clear();
        listeners.length = 0;
      },
    };
  },
});
