import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { join } from "#src/meta/path.ts";
import { pyLen, pyStrip, splitLines, walkFiles } from "./py.ts";
import { treeHasNoGraderVerdicts } from "./context.ts";
import { alwaysOn, readTree, writeTree } from "./tree.ts";
import type { Tree } from "./tree.ts";

const LESSON_FILE = "EXPERIENCE.md";

export type Experience = Readonly<
  Partial<Record<"cue" | "lesson" | "evidence" | "confidence" | "edits", string>>
>;

export function hasExperience(experience: Experience): boolean {
  return [experience.cue, experience.lesson, experience.evidence].every(
    (value) => pyStrip(value ?? "") !== "",
  );
}

function inventory(tree: Tree): string {
  const counts = { skills: 0, sub_agents: 0, scripts: 0, hooks: 0 };
  for (const rel of tree.keys()) {
    if (rel.startsWith(".claude/skills/") && rel.endsWith("SKILL.md")) counts.skills += 1;
    else if (rel.startsWith("sub_agents/")) counts.sub_agents += 1;
    else if (rel.startsWith("scripts/")) counts.scripts += 1;
    else if (rel === ".claude/hooks.json") counts.hooks += 1;
  }
  const bits = Object.entries(counts).flatMap(([kind, n]) => (n > 0 ? [`${n} ${kind}`] : []));
  const chars = String(pyLen(alwaysOn(tree))).replaceAll(/\B(?=(?:\d{3})+(?!\d))/gu, ",");
  return `${(bits.length > 0 ? bits : ["always-on edits only"]).join(", ")}; ${chars} always-on chars`;
}

function field(path: string, name: string): string {
  if (!existsSync(path)) return "";
  const line = splitLines(readFileSync(path, "utf8")).find((row) => row.startsWith(`- **${name}**:`));
  return line === undefined ? "" : pyStrip(line.slice(line.indexOf(":") + 1));
}

export class Library {
  readonly dir: string;
  readonly domain: string;

  constructor(root: string, domain: string) {
    this.domain = domain;
    this.dir = join(root, pyStrip(domain.replaceAll(/\s*[/\\]\s*/gu, "__")) || "unknown");
  }

  contextDir(): string | null {
    const lessons = walkFiles(this.dir).some((rel) => rel.split("/").at(-1) === LESSON_FILE);
    return existsSync(join(this.dir, "INDEX.md")) && lessons ? this.dir : null;
  }

  entries(): string[] {
    const dir = join(this.dir, "harnesses");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => statSync(join(dir, name)).isDirectory())
      .toSorted();
  }

  retain(tasks: readonly string[]): void {
    const keep = new Set(tasks.map((task) => task.replaceAll("/", "__")));
    const drop = this.entries().filter((entry) => !keep.has(entry));
    for (const entry of drop) rmSync(join(this.dir, "harnesses", entry), { recursive: true, force: true });
    if (drop.length > 0) this.rebuildIndex();
  }

  add(
    task: string,
    harness: Tree,
    adoption: { why: string; label: string; runId: string; experience: Experience },
  ): void {
    const { why, label, runId, experience } = adoption;
    if (!hasExperience(experience)) return;
    treeHasNoGraderVerdicts(harness);
    treeHasNoGraderVerdicts(new Map([[LESSON_FILE, [...Object.values(experience), why].join("\n")]]));
    const dir = join(this.dir, "harnesses", task.replaceAll("/", "__"));
    rmSync(join(dir, "harness"), { recursive: true, force: true });
    writeTree(harness, join(dir, "harness"), "bare");
    const lines = [
      `# ${task}`,
      "",
      `- adopted: \`${label}\`${runId === "" ? "" : `  (run \`${runId}\`)`}`,
      `- components: ${inventory(harness)}`,
      "",
    ];
    if (pyStrip(why) !== "") {
      lines.push("## Why this was chosen", pyStrip(why), "");
    }
    if ((experience.edits ?? "") !== "") {
      lines.push("## What each edit did", pyStrip(experience.edits ?? ""), "");
    }
    if ((experience.lesson ?? "") !== "") {
      lines.push("## Transferable lesson");
      for (const key of ["cue", "lesson", "evidence", "confidence"] as const) {
        const value = experience[key] ?? "";
        if (value !== "") lines.push(`- **${key}**: ${pyStrip(value)}`);
      }
      lines.push("");
    }
    writeFileSync(join(dir, LESSON_FILE), lines.join("\n"));
    this.rebuildIndex();
  }

  rebuildIndex(): void {
    const rows = [
      `# Library — ${this.domain}`,
      "",
      "Each entry is an earlier task in THIS domain whose harness was chosen, stored with its FULL component tree and why it was picked. Browse this index, then open the entries that look relevant to the matter in front of you.",
      "",
    ];
    const names = this.entries();
    if (names.length === 0) rows.push("_(empty — this is the first task in this domain)_");
    for (const name of names) {
      const entry = join(this.dir, "harnesses", name);
      const cue = field(join(entry, LESSON_FILE), "cue");
      rows.push(
        `## \`harnesses/${name}/\``,
        `- harness: \`harnesses/${name}/harness/\` — ${inventory(readTree(join(entry, "harness")))}`,
        `- why:     \`harnesses/${name}/EXPERIENCE.md\``,
      );
      if (cue !== "") rows.push(`- cue:     ${cue}`);
      rows.push("");
    }
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, "INDEX.md"), rows.join("\n"));
  }
}
