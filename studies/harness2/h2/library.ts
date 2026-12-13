import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { join, relative, resolve } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { pyLen, pyStrip, splitLines, walkFiles } from "./py.ts";
import { treeHasNoGraderVerdicts } from "./context.ts";
import { alwaysOn, readTree, type Tree, writeTree } from "./tree.ts";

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

function assertLibraryContained(root: string, target: string, leafKind: "dir" | "file" = "dir"): void {
  const absRoot = resolve(root);
  const absTarget = resolve(target);
  const rootStat = lstatSync(absRoot, { throwIfNoEntry: false });
  if (rootStat !== undefined && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    throw new Error(`${absRoot}: library root must be a real directory`);
  }
  const rel = relative(absRoot, absTarget);
  if (rel.startsWith("..") || rel.startsWith("/")) {
    throw new Error(`${absTarget}: escapes library root ${absRoot}`);
  }
  const canonRoot = rootStat === undefined ? null : realpathSync(absRoot);
  const parts = rel === "" ? [] : rel.split("/");
  let cur = absRoot;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === undefined || part === "") continue;
    cur = join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st === undefined) continue;
    if (st.isSymbolicLink()) {
      throw new Error(`${cur}: refusing symlink inside library root ${absRoot}`);
    }
    const isLeaf = i === parts.length - 1;
    if (isLeaf && leafKind === "file") {
      if (!st.isFile()) throw new Error(`${cur}: expected regular file inside library root ${absRoot}`);
    } else if (!st.isDirectory()) {
      throw new Error(`${cur}: expected real directory inside library root ${absRoot}`);
    }
    if (canonRoot !== null && !containsPath(realpathSync(cur), canonRoot)) {
      throw new Error(`${cur}: resolves outside library root ${absRoot}`);
    }
  }
}

export class Library {
  readonly root: string;
  readonly dir: string;
  readonly domain: string;

  constructor(root: string, domain: string) {
    this.root = resolve(root);
    this.domain = domain;
    this.dir = join(this.root, pyStrip(domain.replaceAll(/\s*[/\\]\s*/gu, "__")) || "unknown");
  }

  contextDir(): string | null {
    assertLibraryContained(this.root, this.dir, "dir");
    const lessons = walkFiles(this.dir).some((rel) => rel.split("/").at(-1) === LESSON_FILE);
    return existsSync(join(this.dir, "INDEX.md")) && lessons ? this.dir : null;
  }

  entries(): string[] {
    const dir = join(this.dir, "harnesses");
    assertLibraryContained(this.root, dir, "dir");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => {
        const full = join(dir, name);
        const st = lstatSync(full, { throwIfNoEntry: false });
        if (st?.isSymbolicLink() === true) {
          throw new Error(`${full}: refusing symlink inside library root ${this.root}`);
        }
        return st?.isDirectory() === true;
      })
      .toSorted();
  }

  retain(tasks: readonly string[]): void {
    const keep = new Set(tasks.map((task) => task.replaceAll("/", "__")));
    const drop = this.entries().filter((entry) => !keep.has(entry));
    for (const entry of drop) {
      const target = join(this.dir, "harnesses", entry);
      assertLibraryContained(this.root, target, "dir");
      rmSync(target, { recursive: true, force: true });
    }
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
    const harnessDir = join(dir, "harness");
    const lessonPath = join(dir, LESSON_FILE);
    assertLibraryContained(this.root, harnessDir, "dir");
    assertLibraryContained(this.root, lessonPath, "file");
    rmSync(harnessDir, { recursive: true, force: true });
    writeTree(harness, harnessDir, "bare");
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
    writeFileSync(lessonPath, lines.join("\n"));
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
    const indexPath = join(this.dir, "INDEX.md");
    assertLibraryContained(this.root, indexPath, "file");
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(indexPath, rows.join("\n"));
  }
}
