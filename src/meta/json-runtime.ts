import { sha256 } from "./digest.ts";
import { asRecord, isRecord, isString, type JsonObject, type JsonValue } from "./json-shape.ts";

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

export function hashJsonBytes(value: unknown): string {
  return sha256(capturedJsonStringify(value) ?? "undefined");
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

export function resolveJsonPath(
  root: JsonValue,
  path: string,
): { found: boolean; value: JsonValue | undefined } {
  const tokens = jsonPathTokens(path);
  if (tokens === null) return { found: false, value: undefined };
  let value: JsonValue | undefined = root;
  for (const token of tokens) {
    if (token.startsWith("[") && Array.isArray(value) && Object.hasOwn(value, token.slice(1, -1))) {
      value = value[Number(token.slice(1, -1))];
    } else if (token.startsWith(".") && isRecord(value) && Object.hasOwn(value, token.slice(1))) {
      value = value[token.slice(1)];
    } else return { found: false, value: undefined };
  }
  return { found: true, value };
}

export function resolveJsonPointer(root: JsonValue | undefined, pointer: string): JsonValue | undefined {
  if (pointer === "") return root;
  if (!pointer.startsWith("/")) return undefined;
  let value: JsonValue | undefined = root;
  for (const raw of pointer.slice(1).split("/")) {
    const token = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(value)) {
      const idx = /^(?:0|[1-9]\d*)$/u.test(token) ? Number(token) : -1;
      if (idx < 0 || idx >= value.length) return undefined;
      value = value[idx];
    } else if (isRecord(value) && Object.hasOwn(value, token)) value = value[token];
    else return undefined;
  }
  return value;
}

function patchJsonPath(
  current: JsonValue | undefined,
  tokens: readonly string[],
  value: JsonValue,
): JsonValue {
  const [head, ...rest] = tokens;
  if (head === undefined) return structuredClone(value);
  if (Array.isArray(current)) {
    const index = Number(head.slice(1, -1));
    return current.with(index, patchJsonPath(current[index], rest, value));
  }
  const record = asRecord(current) ?? {};
  return { ...record, [head.slice(1)]: patchJsonPath(record[head.slice(1)], rest, value) };
}

export function withReplacedField(answer: JsonValue, path: string, value: JsonValue): JsonValue {
  const tokens = jsonPathTokens(path);
  if (tokens === null || !resolveJsonPath(answer, path).found) {
    throw new Error(`${path} is not an existing field of the answer`);
  }
  return patchJsonPath(answer, tokens, value);
}
