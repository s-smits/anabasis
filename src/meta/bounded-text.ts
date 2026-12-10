import { boundOutput, utf8ByteLength } from "@earendil-works/chord/output";
import { plural } from "./text.ts";

interface BoundedText {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalBytes: number;
  readonly shown: string;
}

export function boundText(
  text: string,
  maxBytes: number,
  keep: "head" | "tail" = "head",
  maxLines = Number.POSITIVE_INFINITY,
): BoundedText {
  const whole = text.trim();
  const totalBytes = utf8ByteLength(whole);
  const kept = boundOutput(whole, { maxBytes, maxLines, retain: keep }).text;
  const bounded = keep === "head" ? kept.trimEnd() : kept.trimStart();
  const truncated = bounded.length < whole.length;
  if (!truncated) return { text: bounded, truncated, totalBytes, shown: bounded };
  const left = totalBytes - utf8ByteLength(bounded);
  const omitted = `[…${plural(left, "byte")} omitted]`;
  const shown =
    bounded === "" ? omitted : keep === "head" ? `${bounded} ${omitted}` : `${omitted} ${bounded}`;
  return { text: bounded, truncated, totalBytes, shown };
}
