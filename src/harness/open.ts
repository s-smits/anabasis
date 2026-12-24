import { type TSchema, Type } from "typebox";
import { AGENT_DIR, BYTECODE, GUIDE_FILE, TOOL_TREE_DIR, TOOLS_SPEC_FILE } from "../meta/bundle-layout.ts";
import { entryContent, stampOf, statEntries, type treeContent } from "../meta/digest.ts";
import { existsSync, lstatSync, realpathSync, statSync } from "../meta/filesystem.ts";
import { asRecord, isBoolean, isString, type JsonValue } from "../meta/json-shape.ts";
import { keysIf } from "../meta/optional-key.ts";
import { join, resolve } from "../meta/path.ts";
import { compareCodeUnits, hashJsonValue } from "../meta/stable-json.ts";
import { CODING_TOOLS, type ProgramTool } from "../tools/coding.ts";
import { agentPath, toolSpec } from "./files.ts";
import { executableIn } from "./programs.ts";
import { portableGuide } from "./starter.ts";

export interface Harness {
  readonly guide: string | null;
  readonly tools: readonly ProgramTool[];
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

export const BARE_HARNESS_DIGEST = harnessDigestFromSnapshot({ spec: DEFAULT_SPEC, guide: null, tree: null });

const PARAMETER_TYPES = new Map<string, TSchema>([
  ["string", Type.String()],
  ["number", Type.Number()],
  ["integer", Type.Integer()],
  ["boolean", Type.Boolean()],
  ["string[]", Type.Array(Type.String())],
]);
const IDENTIFIER = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u;

function programTools(declared: readonly JsonValue[], tree: string | null): ProgramTool[] {
  const names = new Set<string>([
    ...CODING_TOOLS,
    "ana-tool",
    "submit",
    "web_search",
    "WebSearch",
    "before_submit",
  ]);
  return declared.map((entry) => {
    const { name, description, parameters } = asRecord(entry) ?? {};
    if (
      !isString(name) ||
      !IDENTIFIER.test(name) ||
      names.has(name) ||
      Object.hasOwn(Object.prototype, name)
    ) {
      throw new Error(
        `${TOOLS_SPEC_FILE} needs distinct tool names matching ${IDENTIFIER.source} without replacing built-ins`,
      );
    }
    names.add(name);
    const fields = asRecord(parameters);
    if (!isString(description) || description.trim() === "" || fields === null) {
      throw new Error(`${TOOLS_SPEC_FILE} needs a description and parameters for ${name}`);
    }
    if (executableIn(tree, `bin/${name}`) === null)
      throw new Error(`${TOOLS_SPEC_FILE} needs an executable at ${TOOL_TREE_DIR}/bin/${name}`);
    const keys = Object.keys(fields).toSorted(compareCodeUnits);
    const properties = keys.map((field) => {
      const kind = fields[field];
      const parameter = asRecord(kind);
      const type = parameter?.type ?? kind;
      const schema = isString(type) ? PARAMETER_TYPES.get(type) : undefined;
      if (!IDENTIFIER.test(field) || Object.hasOwn(Object.prototype, field) || schema === undefined) {
        throw new Error(`${TOOLS_SPEC_FILE} has an invalid parameter ${field} for ${name}`);
      }
      if (parameter === null) return [field, schema] as const;
      const { description: help, optional = false } = parameter;
      if (!isString(help) || help.trim() === "" || !isBoolean(optional)) {
        throw new Error(
          `${TOOLS_SPEC_FILE} has an invalid description or optional flag for ${name}.${field}`,
        );
      }
      const choices = parameter.enum;
      if (
        choices !== undefined &&
        (type !== "string" ||
          !Array.isArray(choices) ||
          choices.length === 0 ||
          !choices.every(isString) ||
          new Set(choices).size !== choices.length)
      ) {
        throw new Error(`${TOOLS_SPEC_FILE} needs distinct string choices for ${name}.${field}`);
      }
      return [
        field,
        { ...schema, description: help, ...keysIf(choices !== undefined, () => ({ enum: choices })) },
      ] as const;
    });
    const required = keys.filter((key) => asRecord(fields[key])?.optional !== true);
    return {
      name,
      description,
      parameters: {
        type: "object",
        properties: Object.fromEntries(properties),
        ...keysIf(required.length > 0, () => ({ required })),
        additionalProperties: false,
      },
    };
  });
}

async function readHarnessSnapshot(dir: string): Promise<HarnessSnapshot> {
  const guideFile = agentPath(dir, `${AGENT_DIR}${GUIDE_FILE}`);
  const guide = guideFile === null ? null : await Bun.file(guideFile).text();
  const raw = toolSpec(dir);
  const spec = raw === undefined ? DEFAULT_SPEC : raw;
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
  const toolTree = snapshot.tree === null ? null : resolve(dir, TOOL_TREE_DIR);
  const read = portableGuide(snapshot.guide ?? "");
  return {
    guide: read.trim() === "" ? null : read,
    presets,
    tools: programTools(declared, toolTree),
    toolTree,
    digest: harnessDigestFromSnapshot(snapshot),
  };
}

const isRacy = (stat: NonNullable<ReturnType<typeof lstatSync>>, now = Date.now()): boolean =>
  Math.abs(now - Number(stat.ctimeMs)) < RACY_MS;

const entriesContent = (entries: ReturnType<typeof statEntries>) =>
  entries.filter(({ path }) => !BYTECODE.test(path)).map(entryContent);

export function sourceTreeContent(toolTree: string) {
  return entriesContent(statEntries(realpathSync(toolTree)));
}

function keptTreeContent(toolTree: string) {
  const real = realpathSync(toolTree);
  const entries = statEntries(real);
  const stamp = stampOf(entries);
  const now = Date.now();
  const racy = entries.some(({ stat }) => isRacy(stat, now));
  const kept = racy ? undefined : TREES.get(real);
  if (kept?.stamp === stamp) return kept.content;
  const content = entriesContent(entries);
  if (!racy) TREES.set(real, { stamp, content });
  return content;
}
