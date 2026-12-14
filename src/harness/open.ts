import { AGENT_DIR, BYTECODE, GUIDE_FILE, TOOL_TREE_DIR, TOOLS_SPEC_FILE } from "../meta/bundle-layout.ts";
import { entryContent, stampOf, statEntries, type treeContent } from "../meta/digest.ts";
import { existsSync, lstatSync, realpathSync, statSync } from "../meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, isRecord, isString, type JsonValue } from "../meta/json-shape.ts";
import { join, resolve } from "../meta/path.ts";
import { containsPath } from "../meta/path-containment.ts";
import { hashJsonValue } from "../meta/stable-json.ts";
import { plural } from "../meta/text.ts";
import { CODING_TOOLS } from "../tools/coding.ts";
import { portableGuide } from "./starter.ts";

export interface Harness {
  readonly guide: string | null;
  readonly presets: readonly string[];
  readonly toolTree: string | null;
  readonly digest: string;
}

const NO_TOOLS_MODULE =
  "// @bun\n\nvar createDomainHarness = () => ({\n  tools: []\n});\nexport {\n  createDomainHarness\n};\n";
const DEFAULT_SPEC = { presets: [...CODING_TOOLS], tools: [] };
const RACY_MS = 2000;
const TREES = new Map<string, { stamp: string; content: ReturnType<typeof treeContent> }>();

interface HarnessSnapshot {
  readonly spec: JsonValue;
  readonly guide: string | null;
  readonly tree:
    | readonly { readonly path: string; readonly mode: number; readonly content: string | null }[]
    | null;
}

function harnessDigestFromSnapshot(snapshot: HarnessSnapshot): string {
  return hashJsonValue({
    module: NO_TOOLS_MODULE,
    spec: snapshot.spec,
    guide: snapshot.guide,
    tree: snapshot.tree,
  });
}

export const BARE_HARNESS_DIGEST = harnessDigestFromSnapshot({
  spec: DEFAULT_SPEC,
  guide: null,
  tree: null,
});

async function readHarnessSnapshot(dir: string): Promise<HarnessSnapshot> {
  const root = realpathSync(dir);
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
  const toolchain = resolve(dir, TOOL_TREE_DIR);
  const tree = existsSync(toolchain) ? keptTreeContent(toolchain) : null;
  return { spec, guide, tree };
}

export async function openHarness(dir: string): Promise<Harness> {
  const hasAgent = statSync(join(dir, AGENT_DIR), { throwIfNoEntry: false })?.isDirectory() === true;
  const hasTree = lstatSync(join(dir, TOOL_TREE_DIR), { throwIfNoEntry: false }) !== undefined;
  if (!hasAgent && !hasTree) {
    throw new Error(`${dir} holds neither ${AGENT_DIR} nor ${TOOL_TREE_DIR}`);
  }
  const snapshot = await readHarnessSnapshot(dir);
  const fields = asRecord(snapshot.spec);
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
  const toolTree = snapshot.tree === null ? null : resolve(dir, TOOL_TREE_DIR);
  const read = portableGuide(snapshot.guide ?? "");
  return {
    guide: read.trim() === "" ? null : read,
    presets,
    toolTree,
    digest: harnessDigestFromSnapshot(snapshot),
  };
}

const isRacy = (stat: NonNullable<ReturnType<typeof lstatSync>>, now = Date.now()): boolean =>
  Math.abs(now - Number(stat.ctimeMs)) < RACY_MS;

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
