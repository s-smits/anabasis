import { asRecord, isRecord, type JsonValue } from "./json-shape.ts";

interface ResolveJsonPathResult {
  found: boolean;
  value: JsonValue | undefined;
}

const JSON_PATH_TOKEN = /^\$|\.[A-Za-z_][A-Za-z0-9_-]*|\[(?:0|[1-9]\d*)\]|\[(?:'[^'\\]+'|"[^"\\]+")\]/gu;
const QUOTED_STEP = /^\[['"]/u;

export function jsonPathTokens(path: string): string[] | null {
  const tokens = path.match(JSON_PATH_TOKEN);
  if (tokens?.[0] !== "$" || tokens.join("") !== path) return null;
  return tokens.slice(1).map((token) => (QUOTED_STEP.test(token) ? `.${token.slice(2, -2)}` : token));
}

export function resolveJsonPath(root: JsonValue, path: string): ResolveJsonPathResult {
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
  const key = head.slice(1);
  return { ...record, [key]: patchJsonPath(record[key], rest, value) };
}

export function withReplacedField(answer: JsonValue, path: string, value: JsonValue): JsonValue {
  const tokens = jsonPathTokens(path);
  if (tokens === null || !resolveJsonPath(answer, path).found) {
    throw new Error(`${path} is not an existing field of the answer`);
  }
  return patchJsonPath(answer, tokens, value);
}
