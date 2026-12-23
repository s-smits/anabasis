import { compareCodeUnits } from "./digest.ts";

const TOKEN_CHAR = /[A-Za-z0-9_-]/u;
const NL = 0x0a;

export function hasText(value: string | null | undefined): value is string {
  return value != null && value !== "";
}

export const nonblankLines = (body: string): number =>
  body.split("\n").filter((line) => line.trim() !== "").length;

export function plural(count: number, noun: string, many = `${noun}s`): string {
  return `${String(count)} ${count === 1 ? noun : many}`;
}

export const shortList = (items: readonly string[], limit: number, between = ", "): string =>
  items.slice(0, limit).join(between) +
  (items.length > limit ? `, +${String(items.length - limit)} more` : "");

export const share = (part: number, whole: number): string => `${String(part)} of ${String(whole)}`;

export function tallyText({
  wins,
  losses,
  ties,
}: {
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
}): string {
  return `${String(wins)} won, ${String(losses)} lost, ${String(ties)} tied`;
}

export function textOr(value: string | null | undefined, fallback: string): string {
  return hasText(value) ? value : fallback;
}

export function hasWholeToken(haystack: string, needle: string): boolean {
  if (needle === "") return false;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    if (!TOKEN_CHAR.test(haystack.charAt(at - 1)) && !TOKEN_CHAR.test(haystack.charAt(at + needle.length))) {
      return true;
    }
  }
  return false;
}

export function percent(value: number | null): string {
  return value === null ? "none" : `${String(Math.round(value * 100))}%`;
}

export function printed(head: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (row: readonly string[]) => `| ${row.join(" | ")} |`;
  return [line(head), line(head.map(() => "---")), ...rows.map(line)].join("\n");
}

export function countBy<T>(values: readonly T[], key: (value: T) => string): Record<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) {
    const name = key(value);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return Object.fromEntries(counts);
}

export function byFrequency<T, K extends string>(values: readonly T[], key: (value: T) => K) {
  return [...Map.groupBy(values, key)].toSorted(
    ([a, left], [b, right]) => right.length - left.length || compareCodeUnits(a, b),
  );
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] ?? 0) + upper) / 2;
}

export const mean = (values: readonly number[]): number | null =>
  values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;

export function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

export function addToSet<K, V>(map: Map<K, Set<V>>, key: K, value: V): boolean {
  let set = map.get(key);
  if (set === undefined) map.set(key, (set = new Set()));
  if (set.has(value)) return false;
  set.add(value);
  return true;
}

function cutBytes(bytes: Buffer, most: number, head: boolean): Buffer {
  if (bytes.length <= most) return bytes;
  let at = head ? most : bytes.length - most;
  const line = head ? bytes.subarray(0, at).lastIndexOf(NL) : bytes.indexOf(NL, at - 1);
  if (line !== -1) at = line;
  while (((bytes[at] ?? 0) & 0xc0) === 0x80) at += head ? -1 : 1;
  return head ? bytes.subarray(0, at) : bytes.subarray(at);
}

export function boundText(
  text: string,
  maxBytes: number,
  keep: "head" | "tail" = "head",
  maxLines = Number.POSITIVE_INFINITY,
): {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalBytes: number;
  readonly shown: string;
} {
  const whole = text.trim().toWellFormed();
  const bytes = Buffer.from(whole, "utf8");
  const totalBytes = bytes.length;
  const head = keep === "head";
  const lines = cutBytes(bytes, maxBytes, head).toString().split("\n");
  const bounded = (head ? lines.slice(0, maxLines) : lines.slice(Math.max(0, lines.length - maxLines)))
    .join("\n")
    .trim();
  const truncated = bounded.length < whole.length;
  if (!truncated) return { text: bounded, truncated, totalBytes, shown: bounded };
  const left = totalBytes - Buffer.byteLength(bounded, "utf8");
  const omitted = `[…${plural(left, "byte")} omitted]`;
  const shown = bounded === "" ? omitted : head ? `${bounded} ${omitted}` : `${omitted} ${bounded}`;
  return { text: bounded, truncated, totalBytes, shown };
}

const SECOND_MS = 1000;
export const MINUTE_MS = 60 * SECOND_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

export function clockText(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(whole / 60))}:${String(whole % 60).padStart(2, "0")}`;
}
