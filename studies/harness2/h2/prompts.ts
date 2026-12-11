import { readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { isRecord, isString } from "#src/meta/json-shape.ts";
import { pyStrip } from "./py.ts";

type Field = "work" | "inv_levers" | "dom_levers" | "yardstick" | "domain_guidance";
export type Sections = Readonly<Record<Field, string>>;
export type Job = "propose INV" | "propose DOM" | "aggregate" | "experience";

const TEMPLATES = new Map(
  readFileSync(new URL("./prompts.txt", import.meta.url), "utf8")
    .split(/^=== (?<rest>.+)\n/mu)
    .slice(1)
    .flatMap((part, index, parts) => (index % 2 === 0 ? [[part, parts[index + 1] ?? ""] as const] : [])),
);

export function readSections(path: string): Sections {
  const doc = capturedJsonParse(readFileSync(path, "utf8"));
  const field = (name: Field): string => {
    const value = isRecord(doc) ? doc[name] : undefined;
    if (!isString(value) || pyStrip(value) === "") throw new Error(`${path} needs a non-empty "${name}"`);
    return pyStrip(value);
  };
  return {
    work: field("work"),
    inv_levers: field("inv_levers"),
    dom_levers: field("dom_levers"),
    yardstick: field("yardstick"),
    domain_guidance: field("domain_guidance"),
  };
}

export function prompt(job: Job, sections: Sections): string {
  const fills = new Map([
    ...Object.entries(sections),
    ["surface", (TEMPLATES.get("surface") ?? "").slice(0, -1)],
  ]);
  const text = (TEMPLATES.get(job) ?? "").replaceAll(
    /\{\{(?<word>\w+)\}\}/gu,
    (slot, name: string) => fills.get(name) ?? slot,
  );
  return `${pyStrip(text.replaceAll(/\n{3,}/gu, "\n\n"))}\n`;
}
