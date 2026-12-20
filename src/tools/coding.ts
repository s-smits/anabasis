import type { Api, ImageContent, Model } from "@earendil-works/pi-ai";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
  imageLimits,
} from "@earendil-works/pi-durable/tools";
import type { BashToolInput, ImageProcessor } from "@earendil-works/pi-durable/tools";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { Type } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import { CODING_TOOLS } from "../meta/bundle-layout.ts";
import { asRecord, type JsonObject } from "../meta/json-shape.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { mkdirSync, replaceFile, writeFileSync } from "../meta/filesystem.ts";
import { join } from "../meta/path.ts";
import CLI from "./ana-tool.py" with { type: "text" };
import { shellQuote, toolCliDir } from "../sandbox/isolation.ts";
import { asError } from "../meta/runtime-values.ts";
import { type CommandSandbox, heldSeconds } from "./command.ts";

export { CODING_TOOLS };
export type ProgramTool = Pick<AgentTool, "name" | "description" | "parameters">;
type CodingTool = (typeof CODING_TOOLS)[number];

let processor: Promise<ImageProcessor> | undefined;
const images: ImageProcessor = {
  prepare: async (bytes, mimeType, limits) =>
    (await (processor ??= createNodePiImages())).prepare(bytes, mimeType, limits),
};

export async function prepareImage(
  bytes: Uint8Array,
  path: string,
  model: Model<Api>,
): Promise<ImageContent | null> {
  const [mimeType = ""] = Bun.file(path).type.split(";");
  if (!model.input.includes("image") || !mimeType.startsWith("image/")) return null;
  const prepared = await images.prepare(bytes, mimeType, imageLimits(model));
  return prepared === undefined ? null : { type: "image", data: prepared.data, mimeType: prepared.mimeType };
}

const NEAR_END =
  "\n\nThe command was cut because the solve's time is nearly up, so that its result reaches you while you can still act on it.";

export function selectedCodingTools(presets: readonly string[]): CodingTool[] {
  const served: readonly string[] = CODING_TOOLS;
  const other = presets.filter((name) => !served.includes(name));
  if (other.length > 0) {
    throw new Error(
      `a solve serves pi's coding tools as presets (${CODING_TOOLS.join(", ")}), not ${other.join(", ")}`,
    );
  }
  return CODING_TOOLS.filter((name) => presets.includes(name));
}

function assembleCodingTools(
  bash: AgentTool,
  selected: readonly CodingTool[],
  programs: readonly ProgramTool[],
): AgentTool[] {
  const wanted = new Set<string>(selected);
  const tools: AgentTool[] = [createReadTool({ images }), bash, createEditTool(), createWriteTool()];
  const selectedTools = tools.filter((each) => wanted.has(each.name));
  for (const program of programs) {
    selectedTools.push({
      ...bash,
      ...program,
      execute: (args: JsonObject, api, context) =>
        bash.execute(
          { command: `"$ANA_TOOLCHAIN/bin/${program.name}" ${shellQuote(capturedJsonStringify(args))}` },
          api,
          context,
        ),
    });
  }
  return selectedTools;
}

function extractOptions({ name, description, parameters }: ProgramTool) {
  const schema = asRecord(parameters);
  const fields = Object.entries(asRecord(schema?.properties) ?? {});
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
  const natural = fields.map(([property]) =>
    property
      .replaceAll(/([A-Z])([A-Z][a-z])/gu, "$1-$2")
      .replaceAll(/([a-z0-9])([A-Z])/gu, "$1-$2")
      .toLowerCase()
      .replaceAll(/[_-]+/gu, "-")
      .replaceAll(/^-|-$/gu, ""),
  );
  const claimed = new Set(natural);
  const used = new Set(["help"]);
  const options = fields.map(([property, field], i) => {
    const base = natural[i] ?? property;
    let cliName = base;
    let suffix = 2;
    while (used.has(cliName) || (cliName !== base && claimed.has(cliName))) {
      cliName = `${base}-${String(suffix++)}`;
    }
    used.add(cliName);
    const { type, description: help, enum: choices } = asRecord(field) ?? {};
    return { property, cliName, required: required.has(property), type, description: help, choices };
  });
  return { name, description, options };
}

export function submitHookCommand(
  staged: string,
  hook: string,
  inputs: Readonly<Record<string, string>> | undefined,
): string {
  if (inputs === undefined) return shellQuote(hook);
  mkdirSync(staged, { recursive: true });
  const manifest = join(staged, "inputs.json");
  replaceFile(manifest, capturedJsonStringify(inputs));
  return `ANA_INPUTS=${shellQuote(manifest)} ${shellQuote(hook)}`;
}

export function installToolCli(staged: string, tools: readonly ProgramTool[]): string {
  const bin = toolCliDir(staged);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "ana-tool"), CLI, { mode: 0o755 });
  replaceFile(join(bin, "tools.json"), capturedJsonStringify(tools.map(extractOptions)));
  return bin;
}

export function codingTools(
  sandbox: CommandSandbox,
  selected: readonly CodingTool[],
  programs: readonly ProgramTool[] = [],
): AgentTool[] {
  if (programs.length > 0 && selected.includes("bash")) installToolCli(sandbox.dirs.staged, programs);
  return assembleCodingTools(bashTool(sandbox), selected, programs);
}

export function directCodingTools(
  selected: readonly CodingTool[],
  commandPrefix?: string,
  programs: readonly ProgramTool[] = [],
): AgentTool[] {
  return assembleCodingTools(
    createBashTool(commandPrefix === undefined ? {} : { commandPrefix }),
    selected,
    programs,
  );
}

function timeoutClause(
  asked: number,
  seconds: number,
  { shellDefaultSeconds, shellMaxSeconds }: CommandSandbox["limits"],
): string {
  if (seconds < shellMaxSeconds) {
    return `\n\nThe host allows ${String(shellMaxSeconds)} s for one command, and ${String(shellDefaultSeconds)} s when you pass none, so there is more time to ask for.`;
  }
  if (asked > shellMaxSeconds) {
    return `\n\nYour ${String(asked)} s is above the ${String(shellMaxSeconds)} s the host allows one command, so it ran as ${String(seconds)} s, the most there is.`;
  }
  return `\n\nThat is the whole ${String(shellMaxSeconds)} s the host allows one command.`;
}

function bashTool(sandbox: CommandSandbox): AgentTool {
  const pi = createBashTool();
  return {
    ...pi,
    parameters: Type.Object({
      command: Type.String({ description: "Bash command to execute" }),
      timeout: Type.Optional(
        Type.Number({
          description: `Timeout in seconds (1 to ${String(sandbox.limits.shellMaxSeconds)}; ${String(sandbox.limits.shellDefaultSeconds)} when omitted)`,
        }),
      ),
    }),
    execute: async (args: BashToolInput, api, context) => {
      const { asked, seconds, nearEnd } = heldSeconds(args.timeout, sandbox);
      try {
        return await pi.execute({ ...args, timeout: seconds }, api, context);
      } catch (error) {
        const cause = asError(error);
        if (!cause.message.startsWith("Command timed out after ")) throw error;
        throw new Error(
          `Command timed out after ${String(seconds)} seconds${
            nearEnd ? NEAR_END : timeoutClause(asked, seconds, sandbox.limits)
          }`,
          { cause: error },
        );
      }
    },
  };
}
