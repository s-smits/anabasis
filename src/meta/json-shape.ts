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
export function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}
export function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}
export const isRecord = (value: unknown): value is JsonObject => isObject(value) && !Array.isArray(value);
export const asRecord = (value: unknown): JsonObject | null => (isRecord(value) ? value : null);
export const asString = (value: unknown): string | null => (isString(value) ? value : null);
export const asNumber = (value: unknown): number | null => (isNumber(value) ? value : null);
export const textOf = (value: unknown, fallback = ""): string => (isString(value) ? value : fallback);
export const numberOf = (value: unknown, fallback = 0): number => (isNumber(value) ? value : fallback);
export const asArray = (value: JsonValue | undefined): readonly JsonValue[] =>
  Array.isArray(value) ? value : [];
export const asStrings = (value: unknown): string[] => (Array.isArray(value) ? value.filter(isString) : []);
export const asNumbers = (value: unknown): number[] => (Array.isArray(value) ? value.filter(isNumber) : []);

export function memoByArray<E, T>(compute: (items: readonly E[]) => T): (items: readonly E[]) => T {
  const cache = new WeakMap<
    readonly E[],
    { readonly length: number; readonly last: E | undefined; readonly value: T }
  >();
  return (items) => {
    const [last, hit] = [items.at(-1), cache.get(items)];
    if (hit?.length === items.length && hit.last === last) return hit.value;
    const value = compute(items);
    cache.set(items, { length: items.length, last, value });
    return value;
  };
}
export function isFunction(value: unknown): value is Callable {
  return typeof value === "function";
}

export function unitScore(value: number): number | null {
  if (!Number.isFinite(value) || value < -UNIT_SCORE_EPS || value > 1 + UNIT_SCORE_EPS) return null;
  return Math.min(1, Math.max(0, value));
}

export function deepFreeze(root: unknown): void {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    const node = Array.isArray(cur) ? cur : asRecord(cur);
    if (node === null || Object.isFrozen(node)) continue;
    Object.freeze(node);
    for (const child of Object.values(node)) if (isObject(child)) stack.push(child);
  }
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

export function typeName(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (isRecord(value)) return "object";
  if (isBoolean(value)) return "boolean";
  if (isNumber(value)) return "number";
  if (isString(value)) return "string";
  return isFunction(value) ? "function" : "bigint or symbol";
}

type Key<K extends string, V> = { [P in K]?: Exclude<V, null | undefined> };

function keyed<K extends string, V>(key: K, value: V) {
  // SAFETY: `{ [key]: value }` holds only key `K` with a caller-verified present `value`.
  return { [key]: value } as Key<K, V>;
}

export function keyIfDefined<K extends string, V>(key: K, value: V): Key<K, V> {
  return value === undefined ? {} : keyed(key, value);
}

export function keyIfNotNull<K extends string, V>(key: K, value: V): Key<K, V> {
  return value == null ? {} : keyed(key, value);
}

export function keysIf<T extends object>(condition: boolean, keys: () => T): Partial<T> {
  return condition ? keys() : {};
}
