const TOKEN_CHAR = /[A-Za-z0-9_-]/u;

export function hasText(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && value !== "";
}

export const nonblankLines = (body: string): number =>
  body.split("\n").filter((line) => line.trim() !== "").length;

export function plural(count: number, noun: string, many = `${noun}s`): string {
  return `${String(count)} ${count === 1 ? noun : many}`;
}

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
