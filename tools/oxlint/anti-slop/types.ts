import type { ESTree } from "@oxlint/plugins";
import { lexicalTypeParameterNames, walkVisitorChildren } from "./shared.ts";
import type { VisitorKeys } from "./shared.ts";

interface TypeBinding {
  readonly alias: ESTree.TSTypeAliasDeclaration | null;
  readonly name: string;
  readonly scope: ESTree.Node;
}

type ResolvingAliases = ReadonlySet<ESTree.TSTypeAliasDeclaration>;

interface Substitution {
  readonly resolvingAliases: ResolvingAliases;
  readonly substitutions: Substitutions;
  readonly type: ESTree.TSType;
}

type Substitutions = ReadonlyMap<string, Substitution>;
type AliasMap = ReadonlyMap<string, ESTree.TSType>;
type ResolvedTypeMatcher = (type: ESTree.TSType, matches: (child: ESTree.TSType) => boolean) => boolean;

export interface TypeAliasEnvironment {
  readonly aliases: readonly ESTree.TSTypeAliasDeclaration[];
  readonly bindingsByName: ReadonlyMap<string, readonly TypeBinding[]>;
  readonly visitorKeys: VisitorKeys;
}

export interface TypeEnvironment {
  readonly interfaces: ReadonlyMap<string, readonly ESTree.TSInterfaceDeclaration[]>;
  readonly typeAliases: TypeAliasEnvironment;
}

interface ResolvedType {
  readonly type: ESTree.TSType;
  readonly substitutions: AliasMap;
}

interface UnsafeDictionary {
  readonly kind: "unsafe-dictionary";
  readonly unsafeValue: "any" | "empty-object" | "object" | "union" | "unknown";
}

interface Step {
  readonly type: ESTree.TSType;
  readonly substitutions: AliasMap;
  readonly visited: ReadonlySet<string>;
}

type Resolution =
  | { readonly kind: "step"; readonly step: Step }
  | { readonly kind: "builtin"; readonly name: string }
  | { readonly kind: "interface"; readonly declarations: readonly ESTree.TSInterfaceDeclaration[] }
  | { readonly kind: "opaque" };

const SCOPE_KINDS = new Set(["Program", "BlockStatement", "TSModuleBlock", "StaticBlock", "SwitchStatement"]);
const NAMED_DECLS = new Set([
  "TSInterfaceDeclaration",
  "TSEnumDeclaration",
  "ClassDeclaration",
  "ClassExpression",
]);
const BUILT_INS = new Set([
  "Record",
  "Readonly",
  "Partial",
  "Required",
  "Pick",
  "Omit",
  "PropertyKey",
  "NonNullable",
]);
const TRANSPARENT_WRAPPERS = new Set(["Readonly", "Partial", "Required", "NonNullable"]);
const BROAD_KEY_KEYWORDS = new Set(["TSStringKeyword", "TSNumberKeyword", "TSSymbolKeyword", "TSAnyKeyword"]);
const KEYWORD_ESCAPES = new Map<string, "any" | "object" | "unknown">([
  ["TSAnyKeyword", "any"],
  ["TSObjectKeyword", "object"],
  ["TSUnknownKeyword", "unknown"],
]);
const OPAQUE: Resolution = { kind: "opaque" };
const environmentsByProgram = new WeakMap<ESTree.Program, TypeAliasEnvironment>();

function enclosingTypeScope(node: ESTree.Node): ESTree.Node {
  if (node.type === "ClassExpression") return node;
  let current: ESTree.Node | null = node.parent;
  while (current !== null) {
    if (SCOPE_KINDS.has(current.type)) return current;
    current = current.parent;
  }
  return node;
}

function declaredTypeBinding(node: ESTree.Node): {
  readonly alias: ESTree.TSTypeAliasDeclaration | null;
  readonly name: string;
} | null {
  if (node.type === "TSTypeAliasDeclaration") return { alias: node, name: node.id.name };
  if (NAMED_DECLS.has(node.type) && "id" in node && node.id?.type === "Identifier") {
    return { alias: null, name: node.id.name };
  }
  if (
    node.type === "ImportSpecifier" ||
    node.type === "ImportDefaultSpecifier" ||
    node.type === "ImportNamespaceSpecifier"
  ) {
    return { alias: null, name: node.local.name };
  }
  return null;
}

function collectTypeBindings(
  node: ESTree.Node,
  visitorKeys: VisitorKeys,
  bindingsByName: Map<string, TypeBinding[]>,
  aliases: ESTree.TSTypeAliasDeclaration[],
): void {
  const declared = declaredTypeBinding(node);
  if (declared !== null) {
    const bindings = bindingsByName.get(declared.name) ?? [];
    bindings.push({ ...declared, scope: enclosingTypeScope(node) });
    bindingsByName.set(declared.name, bindings);
    if (declared.alias !== null) aliases.push(declared.alias);
  }
  walkVisitorChildren(node, visitorKeys, (child) =>
    collectTypeBindings(child, visitorKeys, bindingsByName, aliases),
  );
}

export function createTypeAliasEnvironment(
  program: ESTree.Program,
  visitorKeys: VisitorKeys,
): TypeAliasEnvironment {
  const cached = environmentsByProgram.get(program);
  if (cached !== undefined) return cached;
  const bindingsByName = new Map<string, TypeBinding[]>();
  const aliases: ESTree.TSTypeAliasDeclaration[] = [];
  collectTypeBindings(program, visitorKeys, bindingsByName, aliases);
  const environment = { aliases, bindingsByName, visitorKeys };
  environmentsByProgram.set(program, environment);
  return environment;
}

function ancestorDistance(ancestor: ESTree.Node, node: ESTree.Node): number | null {
  let current: ESTree.Node | null = node;
  for (let distance = 0; current !== null; distance += 1) {
    if (current === ancestor) return distance;
    current = current.parent;
  }
  return null;
}

function nearestTypeBindings(
  name: string,
  use: ESTree.Node,
  environment: TypeAliasEnvironment,
): readonly TypeBinding[] {
  let nearestDistance = Number.POSITIVE_INFINITY;
  let nearest: TypeBinding[] = [];
  for (const candidate of environment.bindingsByName.get(name) ?? []) {
    const distance = ancestorDistance(candidate.scope, use);
    if (distance === null || distance > nearestDistance) continue;
    if (distance === nearestDistance) {
      nearest.push(candidate);
      continue;
    }
    nearestDistance = distance;
    nearest = [candidate];
  }
  return nearest;
}

export function visibleTypeAlias(
  name: string,
  use: ESTree.Node,
  environment: TypeAliasEnvironment,
): ESTree.TSTypeAliasDeclaration | null {
  if (lexicalTypeParameterNames(use, environment.visitorKeys).has(name)) return null;
  const bindings = nearestTypeBindings(name, use, environment);
  return bindings.length === 1 ? (bindings[0]?.alias ?? null) : null;
}

export const hasVisibleTypeBinding = (
  name: string,
  use: ESTree.Node,
  environment: TypeAliasEnvironment,
): boolean =>
  lexicalTypeParameterNames(use, environment.visitorKeys).has(name) ||
  nearestTypeBindings(name, use, environment).length > 0;

export const typeReferenceName = (type: ESTree.TSTypeReference): string | null =>
  type.typeName.type === "Identifier" ? type.typeName.name : null;

function aliasSubstitutions(
  alias: ESTree.TSTypeAliasDeclaration,
  reference: ESTree.TSTypeReference,
  base: Substitutions,
  baseResolving: ResolvingAliases,
  aliasResolving: ResolvingAliases,
): Substitutions | null {
  const typeArguments = reference.typeArguments?.params ?? [];
  const next = new Map<string, Substitution>();
  for (const [index, parameter] of (alias.typeParameters?.params ?? []).entries()) {
    const explicit = typeArguments[index];
    const argument = explicit ?? parameter.default;
    if (argument === null) return null;
    const isDefault = explicit === undefined;
    next.set(parameter.name.name, {
      type: argument,
      substitutions: new Map(isDefault ? next : base),
      resolvingAliases: isDefault ? aliasResolving : baseResolving,
    });
  }
  return next;
}

export function resolvedTypeMatches(
  type: ESTree.TSType,
  environment: TypeAliasEnvironment,
  matcher: ResolvedTypeMatcher,
): boolean {
  const evaluate = (
    current: ESTree.TSType,
    substitutions: Substitutions,
    resolvingAliases: ResolvingAliases,
  ): boolean => {
    if (current.type === "TSTypeReference") {
      const name = typeReferenceName(current);
      if (name !== null) {
        const substitution = substitutions.get(name);
        if (substitution !== undefined && (current.typeArguments?.params.length ?? 0) === 0) {
          return evaluate(substitution.type, substitution.substitutions, substitution.resolvingAliases);
        }
        const alias = visibleTypeAlias(name, current, environment);
        if (alias !== null && !resolvingAliases.has(alias)) {
          const nextResolving = new Set([...resolvingAliases, alias]);
          const next = aliasSubstitutions(alias, current, substitutions, resolvingAliases, nextResolving);
          if (next !== null) return evaluate(alias.typeAnnotation, next, nextResolving);
        }
      }
    }
    return matcher(current, (child) => evaluate(child, substitutions, resolvingAliases));
  };
  return evaluate(type, new Map(), new Set());
}

export function createTypeEnvironment(program: ESTree.Program, visitorKeys: VisitorKeys): TypeEnvironment {
  const interfaces = new Map<string, ESTree.TSInterfaceDeclaration[]>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? (statement.declaration ?? null)
        : statement;
    if (declaration?.type !== "TSInterfaceDeclaration") continue;
    const list = interfaces.get(declaration.id.name) ?? [];
    list.push(declaration);
    interfaces.set(declaration.id.name, list);
  }
  return { interfaces, typeAliases: createTypeAliasEnvironment(program, visitorKeys) };
}

function unwrapTransparentType(type: ESTree.TSType): ESTree.TSType {
  let current = type;
  while (
    current.type === "TSParenthesizedType" ||
    (current.type === "TSTypeOperator" && current.operator === "readonly")
  ) {
    current = current.typeAnnotation;
  }
  return current;
}

function isUnappliedReferenceTo(type: ESTree.TSType, name: string): boolean {
  const unwrapped = unwrapTransparentType(type);
  return (
    unwrapped.type === "TSTypeReference" &&
    typeReferenceName(unwrapped) === name &&
    (unwrapped.typeArguments === null || unwrapped.typeArguments.params.length === 0)
  );
}

function resolvedSubstitutionArgument(
  type: ESTree.TSType,
  base: AliasMap,
  resolving: ReadonlySet<string> = new Set(),
): ESTree.TSType {
  const unwrapped = unwrapTransparentType(type);
  if (unwrapped.type !== "TSTypeReference") return type;
  const name = typeReferenceName(unwrapped);
  const substitution = name === null || resolving.has(name) ? undefined : base.get(name);
  return substitution === undefined
    ? type
    : resolvedSubstitutionArgument(substitution, base, new Set([...resolving, name ?? ""]));
}

function aliasSubstitution(
  alias: ESTree.TSTypeAliasDeclaration,
  type: ESTree.TSTypeReference,
  base: AliasMap,
): AliasMap | null {
  const typeArguments = type.typeArguments?.params ?? [];
  const next = new Map(base);
  for (const [index, parameter] of (alias.typeParameters?.params ?? []).entries()) {
    const argument = typeArguments[index] ?? parameter.default;
    if (argument === null) return null;
    next.set(parameter.name.name, resolvedSubstitutionArgument(argument, next));
  }
  return next;
}

function resolveReference(
  reference: ESTree.TSTypeReference,
  environment: TypeEnvironment,
  from: Step,
): Resolution {
  const name = typeReferenceName(reference);
  if (name === null) return OPAQUE;
  const substitution = from.substitutions.get(name);
  if (substitution !== undefined) {
    return isUnappliedReferenceTo(substitution, name)
      ? OPAQUE
      : { kind: "step", step: { ...from, type: substitution } };
  }
  if (BUILT_INS.has(name) && !hasVisibleTypeBinding(name, reference, environment.typeAliases)) {
    if (!TRANSPARENT_WRAPPERS.has(name)) return { kind: "builtin", name };
    const wrapped = reference.typeArguments?.params[0];
    return wrapped === undefined ? OPAQUE : { kind: "step", step: { ...from, type: wrapped } };
  }
  const declarations = environment.interfaces.get(name);
  if (declarations !== undefined) return { kind: "interface", declarations };
  const alias = visibleTypeAlias(name, reference, environment.typeAliases);
  if (alias === null || from.visited.has(name)) return OPAQUE;
  const substitutions = aliasSubstitution(alias, reference, from.substitutions);
  if (substitutions === null) return OPAQUE;
  return {
    kind: "step",
    step: { type: alias.typeAnnotation, substitutions, visited: new Set([...from.visited, name]) },
  };
}

function isBroadMappedKey(
  type: ESTree.TSType | null,
  environment: TypeEnvironment,
  substitutions: AliasMap,
): boolean {
  if (type === null) return false;
  let state: Step = { type, substitutions, visited: new Set() };
  for (;;) {
    const unwrapped = unwrapTransparentType(state.type);
    if (BROAD_KEY_KEYWORDS.has(unwrapped.type)) return true;
    if (unwrapped.type === "TSUnionType") {
      const currentSubstitutions = state.substitutions;
      return unwrapped.types.some((member) => isBroadMappedKey(member, environment, currentSubstitutions));
    }
    if (unwrapped.type !== "TSTypeReference") return false;
    const resolution = resolveReference(unwrapped, environment, state);
    if (resolution.kind === "builtin") return resolution.name === "PropertyKey";
    if (resolution.kind !== "step") return false;
    state = resolution.step;
  }
}

const isEffectivelyEmptyMember = (member: ESTree.TSSignature): boolean =>
  member.type === "TSPropertySignature" &&
  member.optional &&
  member.typeAnnotation !== null &&
  unwrapTransparentType(member.typeAnnotation.typeAnnotation).type === "TSNeverKeyword";

function isEffectivelyEmptyInterface(declarations: readonly ESTree.TSInterfaceDeclaration[]): boolean {
  const [type] = declarations;
  return (
    declarations.length === 1 &&
    type?.extends.length === 0 &&
    (type.body.body.length === 0 || type.body.body.every(isEffectivelyEmptyMember))
  );
}

function unsafeDirectValue(
  type: ESTree.TSType,
  environment: TypeEnvironment,
  substitutions: AliasMap,
): UnsafeDictionary["unsafeValue"] | null {
  let state: Step = { type, substitutions, visited: new Set() };
  for (;;) {
    const unwrapped = unwrapTransparentType(state.type);
    const keyword = KEYWORD_ESCAPES.get(unwrapped.type);
    if (keyword !== undefined) return keyword;
    if (unwrapped.type === "TSTypeLiteral") {
      const empty = unwrapped.members.length === 0 || unwrapped.members.every(isEffectivelyEmptyMember);
      return empty ? "empty-object" : null;
    }
    const currentSubstitutions = state.substitutions;
    const nested = (member: ESTree.TSType) => unsafeDirectValue(member, environment, currentSubstitutions);
    if (unwrapped.type === "TSUnionType") {
      return unwrapped.types.some((member) => nested(member) !== null) ? "union" : null;
    }
    if (unwrapped.type === "TSIntersectionType") {
      const members = unwrapped.types.map(nested);
      if (members.includes("any")) return "any";
      return members.every((member) => member !== null) ? (members[0] ?? null) : null;
    }
    if (unwrapped.type !== "TSTypeReference") return null;
    const resolution = resolveReference(unwrapped, environment, state);
    if (resolution.kind === "interface") {
      return isEffectivelyEmptyInterface(resolution.declarations) ? "empty-object" : null;
    }
    if (resolution.kind !== "step") return null;
    state = resolution.step;
  }
}

function dictionaryValueTypes(
  type: ESTree.TSType,
  environment: TypeEnvironment,
  substitutions: AliasMap,
): readonly ResolvedType[] {
  let state: Step = { type, substitutions, visited: new Set() };
  for (;;) {
    const unwrapped = unwrapTransparentType(state.type);
    if (unwrapped.type === "TSTypeLiteral") {
      const currentSubstitutions = state.substitutions;
      return unwrapped.members.flatMap((member) =>
        member.type === "TSIndexSignature"
          ? [{ type: member.typeAnnotation.typeAnnotation, substitutions: currentSubstitutions }]
          : [],
      );
    }
    if (unwrapped.type === "TSMappedType") {
      return unwrapped.typeAnnotation !== null &&
        isBroadMappedKey(unwrapped.constraint, environment, state.substitutions)
        ? [{ type: unwrapped.typeAnnotation, substitutions: state.substitutions }]
        : [];
    }
    if (unwrapped.type !== "TSTypeReference") return [];
    const resolution = resolveReference(unwrapped, environment, state);
    if (resolution.kind === "builtin") {
      if (resolution.name === "Record") {
        const value = unwrapped.typeArguments?.params[1];
        return value === undefined ? [] : [{ type: value, substitutions: state.substitutions }];
      }
      if (resolution.name !== "Pick" && resolution.name !== "Omit") return [];
      const source = unwrapped.typeArguments?.params[0];
      return source === undefined ? [] : dictionaryValueTypes(source, environment, state.substitutions);
    }
    if (resolution.kind !== "step") return [];
    state = resolution.step;
  }
}

export function classifyUnsafeDictionaryValue(
  valueType: ESTree.TSType,
  environment: TypeEnvironment,
): UnsafeDictionary | null {
  const unsafeValue = unsafeDirectValue(valueType, environment, new Map());
  return unsafeValue === null ? null : { kind: "unsafe-dictionary", unsafeValue };
}

export function classifyUnsafeDictionary(
  type: ESTree.TSType,
  environment: TypeEnvironment,
): UnsafeDictionary | null {
  for (const valueType of dictionaryValueTypes(type, environment, new Map())) {
    const unsafeValue = unsafeDirectValue(valueType.type, environment, valueType.substitutions);
    if (unsafeValue !== null) return { kind: "unsafe-dictionary", unsafeValue };
  }
  return null;
}
