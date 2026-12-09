import { AGENT_DIR, BYTECODE, GUIDE_FILE, TOOLS_SPEC_FILE, TOOL_TREE_DIR } from "../meta/bundle-layout.ts";
import { sha256, sha256OfFile } from "../meta/digest.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "../meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, isRecord, isString } from "../meta/json-shape.ts";
import { join, resolve, containsPath } from "../meta/path.ts";
import { hashJsonValue } from "../meta/stable-json.ts";
import { plural } from "../meta/text.ts";
import { CODING_TOOLS } from "../tools/coding.ts";

const HOST_ONLY_LINE = /(?:^|\r?\n)#{1,6}[ \t]+Validity and score[ \t]*(?:#+[ \t]*)?(?=\r?\n|$)/iu;

export const EXAMPLE = {
  spec: { presets: [...CODING_TOOLS], tools: [] },
  guide: `# Operating Guide

## Programs
- Before submitting, run \`check-rota <rota.json> <limits.json>\`: checks each person's hour limit and prints one line per person. It tests hour limits and no other rule.

## Domain notes
Hours count by the shift's length in the task, not by its clock times. A rota that leaves a shift unassigned is not valid.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

A solver is pi's coding agent (${CODING_TOOLS.join(", ")}) behind a command wall. The host reads two paths under \`harness/\`:

- **\`.toolchain/\`**: executables in \`.toolchain/bin\` (or nested \`bin\`/\`shims\`/\`sbin\`) run by name first on \`PATH\`; organize supporting modules, packages, data, and docs however suits the domain. If \`.toolchain/env.sh\` exists, \`BASH_ENV\` sources it before every command—derive all paths relative to \`\${BASH_SOURCE%/*}\` (never hardcoded home paths). Prefer portable scripts and packages over host-compiled binaries so exported harnesses run on Linux too.
- **\`agent/BUILT_AGENTS.md\`**: optional operating guide loaded into every solve's system prompt (cannot override task, tools, limits, or submission). Put on-demand reference notes under \`.toolchain/docs/\`; the host lists them in every solve's environment so solvers can open them with \`read\` without bloating every turn.

## Workspace layout & portability

Campaign solves seed task input files directly in \`./\` (matching exported workspaces) alongside \`public/task.json\`, \`public/resources/\`, and \`public/answer-format.json\`. The solver writes deliverables in \`./\` (or \`deliverables/\` if asked), writes \`answer.json\`, and calls \`submit\`.

Exported workspaces carry none of the campaign-only paths (\`public/task.json\`, \`public/files/\`, \`public/resources/\`, \`answer-format.json\`, \`answer.json\`, \`publicInput\`). Practice and comparisons refuse a harness whose programs or guide reference them. Keep tools general, operating on workspace file paths, and keep the guide lean.

Worked guide:

\`\`\`markdown
${EXAMPLE.guide.trimEnd()}
\`\`\`
`;

export function portableGuide(guide: string): string {
  const match = HOST_ONLY_LINE.exec(guide);
  return match === null ? guide : guide.slice(0, match.index);
}

export function writeStarter(dir: string): void {
  mkdirSync(join(dir, AGENT_DIR), { recursive: true });
}

export interface Harness {
  readonly guide: string | null;
  readonly presets: readonly string[];
  readonly toolTree: string | null;
  readonly digest: string;
}

const NO_TOOLS_MODULE =
  "// @bun\n\nvar createDomainHarness = () => ({\n  tools: []\n});\nexport {\n  createDomainHarness\n};\n";
const DEFAULT_SPEC = { presets: [...CODING_TOOLS], tools: [] };
const FILE_HASH_CAP = 50_000;
const RACY_MS = 2000;
const FILE_HASHES = new Map<string, string>();
const TREES = new Map<string, { stamp: string; content: ReturnType<typeof treeContent> }>();

export async function openHarness(dir: string): Promise<Harness> {
  const root = realpathSync(dir);
  const hasAgent = statSync(join(dir, AGENT_DIR), { throwIfNoEntry: false })?.isDirectory() === true;
  const hasTree = lstatSync(join(dir, TOOL_TREE_DIR), { throwIfNoEntry: false }) !== undefined;
  if (!hasAgent && !hasTree) {
    throw new Error(`${dir} holds neither ${AGENT_DIR} nor ${TOOL_TREE_DIR}`);
  }
  const guideName = `${AGENT_DIR}${GUIDE_FILE}`;
  for (const name of [guideName, TOOLS_SPEC_FILE]) {
    const file = join(dir, name);
    if (existsSync(file) && !containsPath(realpathSync(file), root)) {
      throw new Error(`${name} links outside the harness`);
    }
  }
  const guideFile = join(dir, guideName);
  const guide = existsSync(guideFile) ? await Bun.file(guideFile).text() : null;
  const specFile = join(dir, TOOLS_SPEC_FILE);
  const spec = existsSync(specFile) ? capturedJsonParse(await Bun.file(specFile).text()) : DEFAULT_SPEC;
  const fields = asRecord(spec);
  const presets = Array.isArray(fields?.presets) && fields.presets.every(isString) ? fields.presets : null;
  const declared = Array.isArray(fields?.tools) ? fields.tools : null;
  if (presets === null || declared === null) {
    throw new Error(`${TOOLS_SPEC_FILE} needs presets and tools lists`);
  }
  if (declared.length > 0) {
    const names = declared.map((row) =>
      isRecord(row) && isString(row.name) ? row.name : capturedJsonStringify(row),
    );
    throw new Error(
      `${TOOLS_SPEC_FILE} declares ${plural(names.length, "tool")} (${names.join(", ")}): a harness gives its solver programs under ${TOOL_TREE_DIR}/bin and a guide, and its tools list stays empty`,
    );
  }
  const toolchain = resolve(dir, TOOL_TREE_DIR);
  const toolTree = existsSync(toolchain) ? toolchain : null;
  const tree = toolTree === null ? null : keptTreeContent(toolTree);
  const read = portableGuide(guide ?? "");
  return {
    guide: read.trim() === "" ? null : read,
    presets,
    toolTree,
    digest: hashJsonValue({ module: NO_TOOLS_MODULE, spec, guide, tree }),
  };
}

export function pathsUnder(dir: string): string[] {
  const glob = new Bun.Glob("**");
  return [...glob.scanSync({ cwd: dir, dot: true, onlyFiles: false, followSymlinks: false })].toSorted();
}

const isRacy = (stat: NonNullable<ReturnType<typeof lstatSync>>, now = Date.now()): boolean =>
  Math.abs(now - Number(stat.ctimeMs)) < RACY_MS;

function fileHash(full: string, stat: NonNullable<ReturnType<typeof lstatSync>>): string {
  if (isRacy(stat)) return sha256OfFile(full);
  const key = `${String(stat.dev)}:${String(stat.ino)}:${String(stat.size)}:${String(stat.mtimeMs)}:${String(stat.ctimeMs)}`;
  const cached = FILE_HASHES.get(key);
  if (cached !== undefined) return cached;
  const digest = sha256OfFile(full);
  if (FILE_HASHES.size >= FILE_HASH_CAP) FILE_HASHES.clear();
  FILE_HASHES.set(key, digest);
  return digest;
}

function statEntries(dir: string) {
  return pathsUnder(dir).map((path) => {
    const full = join(dir, path);
    return { path, full, stat: lstatSync(full) };
  });
}

function stampOf(entries: ReturnType<typeof statEntries>): string {
  return sha256(
    entries
      .map(
        ({ path, stat }) =>
          `${path}\0${String(stat.size)}\0${String(stat.mtimeMs)}\0${String(stat.ctimeMs)}\0${String(stat.mode)}\0${String(stat.ino)}`,
      )
      .join("\0\0"),
  );
}

function entryContent({ path, full, stat }: ReturnType<typeof statEntries>[number]) {
  return {
    path,
    mode: stat.mode,
    content: stat.isSymbolicLink() ? readlinkSync(full) : stat.isFile() ? fileHash(full, stat) : null,
  };
}

export function treeContent(dir: string) {
  return statEntries(dir).map(entryContent);
}

export function treeStamp(real: string): string {
  return stampOf(statEntries(real));
}

function keptTreeContent(toolTree: string) {
  const real = realpathSync(toolTree);
  const entries = statEntries(real);
  const stamp = stampOf(entries);
  const now = Date.now();
  const racy = entries.some(({ stat }) => isRacy(stat, now));
  const kept = racy ? undefined : TREES.get(real);
  if (kept?.stamp === stamp) return kept.content;
  const content = entries.filter(({ path }) => !BYTECODE.test(path)).map(entryContent);
  if (!racy) TREES.set(real, { stamp, content });
  return content;
}
