export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { [key: string]: JsonValue };

declare global {
  interface ArrayConstructor {
    // oxlint-disable-next-line typescript/method-signature-style -- an overload merged into the library's `ArrayConstructor`, which a property would redeclare
    isArray(arg: unknown): arg is readonly unknown[];
  }
}

export type JsonObject = Record<string, JsonValue>;

export type OpenRecord = Record<string, unknown>;

type Callable = (...args: never[]) => void;

const UNIT_SCORE_EPS = 1e-9;

export function isString(value: unknown): value is string {
  return typeof value === "string";
}

export function isNumber(value: unknown): value is number {
  return typeof value === "number";
}

export function unitScore(value: number): number | null {
  if (!Number.isFinite(value) || value < -UNIT_SCORE_EPS || value > 1 + UNIT_SCORE_EPS) return null;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

export function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

export function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

export function isRecord(value: unknown): value is JsonObject {
  return isObject(value) && !Array.isArray(value);
}

export function asRecord(value: unknown): JsonObject | null {
  return isRecord(value) ? value : null;
}

export function asString(value: unknown): string | null {
  return isString(value) ? value : null;
}

export function asNumber(value: unknown): number | null {
  return isNumber(value) ? value : null;
}

export function recordOf<T>(
  value: unknown,
  read: (entry: JsonValue) => T | null,
  strict = false,
): Readonly<Record<string, T>> | null {
  const record = asRecord(value);
  if (record === null) return null;
  const out: Record<string, T> = {};
  let count = 0;
  for (const [key, entry] of Object.entries(record)) {
    const parsed = read(entry);
    if (parsed === null) {
      if (strict) return null;
      continue;
    }
    out[key] = parsed;
    count += 1;
  }
  return count > 0 ? out : null;
}

export function isFunction(value: unknown): value is Callable {
  return typeof value === "function";
}

function jsonKind(value: unknown): "null" | "array" | "object" | "boolean" | "number" | "string" | null {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (isRecord(value)) return "object";
  if (isBoolean(value)) return "boolean";
  if (isNumber(value)) return "number";
  if (isString(value)) return "string";
  return null;
}

export function typeName(value: unknown): string {
  if (value === undefined) return "undefined";
  return jsonKind(value) ?? (isFunction(value) ? "function" : "bigint or symbol");
}

const JSON_PATH_TOKEN = /^\$|\.[A-Za-z_][A-Za-z0-9_-]*|\[(?:0|[1-9]\d*)\]|\[(?:'[^'\\]+'|"[^"\\]+")\]/g;
const QUOTED_STEP = /^\[['"]/;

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
