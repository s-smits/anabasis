import type { ESTree, Fix, Fixer } from "@oxlint/plugins";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isString } from "#src/meta/json-shape.ts";
import { dirname, join, relative, sep } from "#src/meta/path.ts";
import config from "../../../.oxlintrc.json" with { type: "json" };

type Callable = ESTree.Function | ESTree.ArrowFunctionExpression;

interface CallSite {
  node: ESTree.CallExpression;
  callee: string;
  identifiers: ReadonlyMap<number, string>;
  within: readonly Callable[];
}

const ROOTS = ["/src/", "/tools/", "/vendor/", "/test/", "/packages/", "/studies/", "/.claude/"];

const RELATIVE_ONLY = config.rules["anti-slop/prefer-subpath-import"].flatMap((entry) =>
  entry instanceof Object ? entry.relativeOnly : [],
);

function repoRelative(filename: string): string {
  const posix = filename.replaceAll("\\", "/").replace(/^.*\/\.claude\/worktrees\/[^/]+\//u, "/");
  let earliest = -1;
  for (const root of ROOTS) {
    const at = posix.indexOf(root);
    if (at !== -1 && (earliest === -1 || at < earliest)) earliest = at;
  }
  return earliest === -1 ? posix : posix.slice(earliest + 1);
}

export function isTestFile(filename: string): boolean {
  const path = repoRelative(filename);
  return path.startsWith("test/") || /^packages\/[^/]+\/test\//u.test(path) || path.includes(".test.");
}

export function isOneOf(filename: string, owners: readonly string[]): boolean {
  return owners.includes(repoRelative(filename));
}

export function isUnder(filename: string, directory: string): boolean {
  return repoRelative(filename).startsWith(directory.endsWith("/") ? directory : `${directory}/`);
}

interface Alias {
  readonly prefix: string;
  readonly tree: string;
}

interface PackageScope {
  readonly root: string;
  readonly aliases: readonly Alias[];
}

const KEY = /^(?<part>#[^*]*)\*$/u;
const TARGET = /^\.\/(?<part>[^*]*)\*$/u;
const CLIMB = /^(?:\.\.\/){3,}/u;
const scopes = new Map<string, PackageScope | null>();

function aliasesOf(manifestText: string): Alias[] {
  const imports = asRecord(asRecord(capturedJsonParse(manifestText))?.imports);
  if (imports === null) return [];
  return Object.entries(imports)
    .flatMap(([key, target]) => {
      const prefix = KEY.exec(key)?.[1];
      const tree = isString(target) ? TARGET.exec(target)?.[1] : undefined;
      return prefix === undefined || tree === undefined ? [] : [{ prefix, tree }];
    })
    .toSorted((a, b) => b.tree.length - a.tree.length);
}

function scopeOf(directory: string): PackageScope | null {
  const known = scopes.get(directory);
  if (known !== undefined) return known;
  const manifest = join(directory, "package.json");
  const parent = dirname(directory);
  const scope = existsSync(manifest)
    ? { root: directory, aliases: aliasesOf(readFileSync(manifest, "utf8")) }
    : parent === directory
      ? null
      : scopeOf(parent);
  scopes.set(directory, scope);
  return scope;
}

export function subpathAlias(
  filename: string,
  specifier: string,
  relativeOnly: readonly string[] = [],
): string | null {
  if (!CLIMB.test(specifier)) return null;
  const scope = scopeOf(dirname(filename));
  if (scope === null || scope.aliases.length === 0) return null;
  const from = relative(scope.root, filename).split(sep).join("/");
  if (relativeOnly.some((tree) => from.startsWith(tree.endsWith("/") ? tree : `${tree}/`))) return null;
  const target = from.split("/").slice(0, -1);
  for (const segment of specifier.split("/")) {
    if (segment === "..") {
      if (target.pop() === undefined) return null;
    } else if (segment !== ".") {
      target.push(segment);
    }
  }
  const path = target.join("/");
  const alias = scope.aliases.find(({ tree }) => path.startsWith(tree));
  return alias === undefined ? null : alias.prefix + path.slice(alias.tree.length);
}

export function importSpecifier(filename: string, target: string): string {
  const from = repoRelative(filename).split("/").slice(0, -1);
  const to = target.split("/");
  let shared = 0;
  while (shared < from.length && shared < to.length && from[shared] === to[shared]) shared += 1;
  const up = "../".repeat(from.length - shared);
  const rel = (up === "" ? "./" : up) + to.slice(shared).join("/");
  return subpathAlias(filename, rel, RELATIVE_ONLY) ?? rel;
}

export function importTracker(module: string, target: string) {
  let lastNamed: ESTree.ImportSpecifier | null = null;
  let bound = new Set<string>();
  let first: ESTree.Node | null = null;

  return {
    read(program: ESTree.Program): void {
      lastNamed = null;
      bound = new Set();
      first = program.body[0] ?? null;
      for (const statement of program.body) {
        if (
          statement.type !== "ImportDeclaration" ||
          statement.importKind === "type" ||
          (statement.source.value !== module && !statement.source.value.endsWith(`/${module}`))
        ) {
          continue;
        }
        for (const spec of statement.specifiers) {
          if (spec.type === "ImportSpecifier") {
            lastNamed = spec;
            if (spec.importKind !== "type") bound.add(spec.local.name);
          }
        }
      }
    },
    fix(fixer: Fixer, names: string | readonly string[], filename: string): Fix | null {
      const missing = [names].flat().filter((name) => !bound.has(name));
      if (missing.length === 0) return null;
      for (const name of missing) bound.add(name);
      const list = missing.join(", ");
      if (lastNamed !== null) return fixer.insertTextAfter(lastNamed, `, ${list}`);
      if (first === null) return null;
      return fixer.insertTextBefore(
        first,
        `import { ${list} } from "${importSpecifier(filename, target)}";\n`,
      );
    },
  };
}

export const isNamedMember = (
  node: ESTree.Node,
): node is ESTree.StaticMemberExpression | ESTree.PrivateFieldExpression =>
  node.type === "MemberExpression" && !node.computed;

export const identifierName = (node: ESTree.Node | null | undefined): string | null =>
  node?.type === "Identifier" ? node.name : null;

export const bindingName = (node: ESTree.Node | null | undefined): string | null =>
  node?.type === "AssignmentPattern" ? bindingName(node.left) : identifierName(node);

export const propertyName = (node: ESTree.Node | null | undefined): string | null =>
  node?.type === "MemberExpression" && !node.computed ? identifierName(node.property) : null;

export const isOneArgumentCall = (
  node: ESTree.Node,
): node is ESTree.CallExpression & { arguments: [ESTree.Argument] } =>
  node.type === "CallExpression" && node.arguments.length === 1;

export function inlineFunctionArgument(node: ESTree.CallExpression | ESTree.NewExpression): {
  params: readonly ESTree.ParamPattern[];
  body: ESTree.FunctionBody | ESTree.Expression;
} | null {
  const [callback] = node.arguments;
  if (
    callback === undefined ||
    (callback.type !== "ArrowFunctionExpression" && callback.type !== "FunctionExpression") ||
    callback.body === null
  ) {
    return null;
  }
  return { params: callback.params, body: callback.body };
}

export function containsUnknownType(type: ESTree.TSType): boolean {
  if (type.type === "TSUnknownKeyword") return true;
  if (type.type === "TSParenthesizedType") return containsUnknownType(type.typeAnnotation);
  return type.type === "TSUnionType" && type.types.some(containsUnknownType);
}

export function isCallable(node: ESTree.Node | null | undefined): node is Callable {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}

export function calleeName(call: ESTree.CallExpression): string | null {
  const { callee } = call;
  if (callee.type === "Identifier") return callee.name;
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.property.type === "Identifier"
  ) {
    return `${callee.object.name}.${callee.property.name}`;
  }
  return null;
}

export function argumentOf(value: ESTree.Node): { call: ESTree.CallExpression; index: number } | null {
  let at: ESTree.Node = value;
  for (let { parent } = at; parent !== null; parent = at.parent) {
    const through =
      (parent.type === "ConditionalExpression" && parent.test !== at) || parent.type === "LogicalExpression";
    if (!through) break;
    at = parent;
  }
  const call = at.parent;
  if (call?.type !== "CallExpression") return null;
  const passed: readonly ESTree.Node[] = call.arguments;
  const index = passed.indexOf(at);
  return index === -1 ? null : { call, index };
}

export function forwardingTracker() {
  const functions = new Map<string, Callable>();
  const calls: CallSite[] = [];

  function reaches(
    name: string,
    index: number,
    target: (name: string) => boolean,
    seen: Set<string>,
  ): boolean {
    if (target(name)) return true;
    const fn = functions.get(name);
    const parameter = bindingName(fn?.params[index]);
    if (fn === undefined || parameter === null || seen.has(name)) return false;
    seen.add(name);
    return calls.some(
      (site) =>
        site.within.includes(fn) &&
        [...site.identifiers].some(
          ([at, argument]) => argument === parameter && reaches(site.callee, at, target, seen),
        ),
    );
  }

  return {
    reset(): void {
      functions.clear();
      calls.length = 0;
    },
    declareFunction(node: ESTree.Function): void {
      if (node.id !== null) functions.set(node.id.name, node);
    },
    declareBinding(node: ESTree.VariableDeclarator): void {
      if (node.id.type === "Identifier" && node.init !== null && isCallable(node.init)) {
        functions.set(node.id.name, node.init);
      }
    },
    call(node: ESTree.CallExpression): void {
      const callee = calleeName(node);
      if (callee === null) return;
      const identifiers = new Map<number, string>();
      for (const [at, argument] of node.arguments.entries()) {
        if (argument.type === "Identifier") identifiers.set(at, argument.name);
      }
      const within: Callable[] = [];
      for (let at: ESTree.Node | null = node.parent; at !== null; at = at.parent) {
        if (isCallable(at)) within.push(at);
      }
      calls.push({ node, callee, identifiers, within });
    },
    reaches: (name: string, index: number, target: (name: string) => boolean): boolean =>
      reaches(name, index, target, new Set()),
  };
}

const wordsOf = (name: string): string[] =>
  name
    .replaceAll(/(?<part>[a-z0-9])(?<part2>[A-Z])/gu, "$1 $2")
    .replaceAll("_", " ")
    .toLowerCase()
    .split(" ")
    .filter(Boolean);

function fits(name: string, parameter: string): boolean {
  const have = wordsOf(name);
  const want = wordsOf(parameter);
  if (want.length === 0 || want.length > have.length) return false;
  const offset = have.length - want.length;
  return want.every((word, k) => have[k] === word) || want.every((word, k) => have[offset + k] === word);
}

function pointerOf(name: string | null, own: string | null, params: readonly (string | null)[]) {
  if (name === null || own === null || fits(name, own)) return null;
  const named = params.flatMap((param, j) => (param !== null && fits(name, param) ? [j] : []));
  return named.length === 1 ? (named[0] ?? null) : null;
}

export function crossings(names: readonly (string | null)[], params: readonly (string | null)[]): number[][] {
  const pointers = names.map((name, i) => pointerOf(name, params[i] ?? null, params));
  const found: number[][] = [];
  const seen = new Set<number>();
  for (let start = 0; start < pointers.length; start += 1) {
    const cycle: number[] = [];
    let at: number | null = start;
    while (at !== null && !seen.has(at) && !cycle.includes(at)) {
      cycle.push(at);
      at = pointers[at] ?? null;
    }
    for (const one of cycle) seen.add(one);
    const back = at === null ? -1 : cycle.indexOf(at);
    const crossing = back === -1 ? [] : cycle.slice(back);
    const crossed = crossing.map((i) => params[i] ?? "");
    const nested = crossed.some((one, i) => crossed.some((other, j) => i !== j && fits(one, other)));
    if (crossing.length > 1 && !nested) found.push(crossing);
  }
  return found;
}
