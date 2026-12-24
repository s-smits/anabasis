import { isRecord, isString, type JsonObject, type JsonValue } from "./json-shape.ts";

const freeze = Object.freeze.bind(Object);
const defineProperty = Object.defineProperty.bind(Object);

const nativeJsonParse = JSON.parse.bind(JSON);
export const capturedJsonParse: (text: string) => JsonValue = nativeJsonParse;
export const capturedJsonStringify: <T>(
  value: T,
  replacer?: null,
  space?: string | number,
) => undefined extends T ? string | undefined : string = JSON.stringify.bind(JSON);

export function decodedJsonText(value: JsonValue): JsonValue {
  if (!isString(value)) return value;
  try {
    return capturedJsonParse(value);
  } catch {
    return value;
  }
}

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- `T` is the caller's declared contract, narrowed once here for every reader of a log or a pack
export function parseJsonAs<T>(source: string | JsonObject): T {
  // SAFETY: `T` is the caller's declared contract for these JSON bytes or parsed object.
  return (isString(source) ? nativeJsonParse(source) : source) as T;
}

export function lockJsonGlobals(): void {
  for (const value of [Array, Array.prototype, JSON, Object]) freeze(value);
  for (const name of ["Array", "JSON", "Object"] as const) {
    defineProperty(globalThis, name, { value: globalThis[name], writable: false, configurable: false });
  }
}

const JSON_PATH_TOKEN = /^\$|\.[A-Za-z_][A-Za-z0-9_-]*|\[(?:0|[1-9]\d*)\]|\[(?:'[^'\\]+'|"[^"\\]+")\]/gu;
const QUOTED_STEP = /^\[['"]/u;

export function jsonPathTokens(path: string): string[] | null {
  const tokens = path.match(JSON_PATH_TOKEN);
  if (tokens?.[0] !== "$" || tokens.join("") !== path) return null;
  return tokens.slice(1).map((token) => (QUOTED_STEP.test(token) ? `.${token.slice(2, -2)}` : token));
}

const fieldOf = (value: JsonValue | undefined, name: string): JsonValue | undefined =>
  isRecord(value) && Object.hasOwn(value, name) ? value[name] : undefined;

export function resolveJsonPath(root: JsonValue, path: string): JsonValue | undefined {
  const tokens = jsonPathTokens(path);
  if (tokens === null) return undefined;
  let value: JsonValue | undefined = root;
  for (const token of tokens) {
    if (!token.startsWith("[")) value = fieldOf(value, token.slice(1));
    else value = Array.isArray(value) ? value[Number(token.slice(1, -1))] : undefined;
  }
  return value;
}

export function resolveJsonPointer(root: JsonValue | undefined, pointer: string): JsonValue | undefined {
  const [before, ...names] = pointer.split("/");
  if (before !== "") return undefined;
  let value = root;
  for (const name of names) {
    value = Array.isArray(value)
      ? value[Number(name)]
      : fieldOf(value, name.replaceAll("~1", "/").replaceAll("~0", "~"));
  }
  return value;
}
