const TOKEN_CHAR = /[A-Za-z0-9_-]/u;

export function hasText(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && value !== "";
}

export function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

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

interface BoundedText {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalBytes: number;
  readonly shown: string;
}

const encoder = new TextEncoder();

function partOfLine(line: string, maxBytes: number, keep: "head" | "tail"): string {
  let [bytes, length] = [0, 0];
  for (const point of keep === "head" ? line : Array.from(line).toReversed()) {
    bytes += encoder.encode(point).byteLength;
    if (bytes > maxBytes) break;
    length += point.length;
  }
  return keep === "head" ? line.slice(0, length) : line.slice(line.length - length);
}

function linesWithin(text: string, maxBytes: number, maxLines: number, keep: "head" | "tail"): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  let bytes = 0;
  for (const line of keep === "head" ? lines : lines.toReversed()) {
    if (kept.length >= maxLines) break;
    const size = encoder.encode(line).byteLength + (kept.length === 0 ? 0 : 1);
    if (bytes + size > maxBytes) {
      if (kept.length === 0) kept.push(partOfLine(line, maxBytes, keep));
      break;
    }
    kept.push(line);
    bytes += size;
  }
  return (keep === "head" ? kept : kept.toReversed()).join("\n");
}

export function boundText(
  text: string,
  maxBytes: number,
  keep: "head" | "tail" = "head",
  maxLines = Number.POSITIVE_INFINITY,
): BoundedText {
  const whole = text.trim();
  const totalBytes = encoder.encode(whole).byteLength;
  const kept = linesWithin(whole, maxBytes, maxLines, keep);
  const bounded = keep === "head" ? kept.trimEnd() : kept.trimStart();
  const truncated = bounded.length < whole.length;
  if (!truncated) return { text: bounded, truncated, totalBytes, shown: bounded };
  const omitted = `[…${plural(totalBytes - encoder.encode(bounded).byteLength, "byte")} omitted]`;
  const shown =
    bounded === "" ? omitted : keep === "head" ? `${bounded} ${omitted}` : `${omitted} ${bounded}`;
  return { text: bounded, truncated, totalBytes, shown };
}
