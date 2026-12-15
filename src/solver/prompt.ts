import { isReservedWorkspacePath } from "../kernel/answer-files.ts";
import type { Limits } from "../kernel/condition.ts";
import { INLINE_INPUT_BYTES, opened, seededPath, taskFiles } from "../kernel/task.ts";
import { boundText } from "../meta/bounded-text.ts";
import { GUIDE_FILE } from "../meta/bundle-layout.ts";
import { sha256 } from "../meta/digest.ts";
import { mkdirSync, writeFileSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, isString, type JsonValue } from "../meta/json-shape.ts";
import { basename, dirname, join } from "../meta/path.ts";
import { plural } from "../meta/text.ts";
import { ANSWER_FILE, ANSWER_FORMAT_FILE, type PublicResource } from "../tools/answer.ts";
import { INSTALLER_NOTE, type NetworkReach, reserveSeconds } from "../tools/command.ts";
import type { HarnessCapabilities } from "../harness/programs.ts";

export interface PublicTask {
  readonly taskId: string;
  readonly family: string;
  readonly publicInput: JsonValue;
}

interface PromptEnvelope {
  readonly home: string;
  readonly guide: string | null;
  readonly capabilities?: HarnessCapabilities | undefined;
  readonly addendum: string;
  readonly environment: string;
}

export interface SolvePromptContext {
  readonly home: string;
  readonly guide: string | null;
  readonly wallSeconds: number;
  readonly limits: Pick<Limits, "shellDefaultSeconds" | "shellMaxSeconds" | "modelTurns">;
  readonly resources: number;
  readonly files: number;
  readonly capabilities?: HarnessCapabilities | undefined;
  readonly workspace?: boolean | undefined;
  readonly network: NetworkReach;
}

export const NUDGE = "Finish the task with the available tools, then submit your answer.";
const INSTRUCTION_FILE = "INSTRUCTION.md";
const LISTED_CAPABILITIES = 20;
const INSTRUCTION_KEYS = ["instruction", "prompt", "brief", "task"] as const;

const jsonText = (value: JsonValue): string => capturedJsonStringify(value, null, 2);
const jsonBlock = (value: JsonValue): string => `\`\`\`json\n${jsonText(value)}\n\`\`\``;

function workspaceInstruction(publicInput: JsonValue, resources: readonly PublicResource[]): string {
  const direct = taskFiles(publicInput).get(INSTRUCTION_FILE)?.toString("utf8").trimEnd();
  const clean = opened(publicInput);
  const row = asRecord(clean);
  const key =
    direct === undefined && row !== null ? INSTRUCTION_KEYS.find((name) => isString(row[name])) : undefined;
  const lead =
    direct ??
    (isString(clean)
      ? clean.trimEnd()
      : key !== undefined && isString(row?.[key])
        ? row[key].trimEnd()
        : undefined);
  const rest = row === null ? [] : Object.entries(row).filter(([name]) => name !== key && name !== "files");
  const body =
    lead === undefined
      ? [jsonText(clean)]
      : [lead, ...(rest.length > 0 ? [jsonBlock(Object.fromEntries(rest))] : [])];
  const extras = resources.map(
    ({ name, content }) => `## ${name}\n\n${isString(content) ? content.trimEnd() : jsonBlock(content)}`,
  );
  return `${[...body, ...extras].join("\n\n")}\n`;
}

function duty({
  wallSeconds,
  limits,
  resources,
  files,
  guide,
  capabilities,
  workspace,
}: SolvePromptContext): string {
  const minutes = `${String(Math.round(wallSeconds / 60))} minutes of solve time`;
  const given =
    limits.modelTurns === undefined
      ? `The case has ${minutes}. The host appends how much of it is used to results of tools that execute. An answer you have not submitted when it runs out is lost.`
      : `The case has ${minutes} and ${plural(limits.modelTurns, "turn")} of yours, a turn being one reply of yours with the tool calls in it. The host appends how much of both is used to results of tools that execute. An answer you have not submitted when either runs out is lost.`;
  const rules =
    resources === 0
      ? ""
      : `, together with the domain's public rules in the ${plural(resources, "file")} under public/resources/; read both before you build`;
  const modeLines =
    workspace === true
      ? [
          `The published requirements are in ${INSTRUCTION_FILE} in your working directory.`,
          ...(files === 0
            ? []
            : [`Your working directory starts with ${plural(files, "task file")} at their paths.`]),
          "Write your deliverable files directly in your working directory and call submit when done; submit captures every file you created or modified.",
        ]
      : [
          `The published requirements are the public input, which public/task.json holds${rules}.`,
          ...(files === 0
            ? []
            : [
                `What the public input lists under files is in your working directory, ${plural(files, "file")}, each at its path.`,
              ]),
          `Your answer is the file ${ANSWER_FILE} in the working directory, as JSON in the format ${ANSWER_FORMAT_FILE} gives; submit sends it, and no other file is read as your answer.`,
        ];
  return [
    "Complete the task with the available tools and submit one answer that meets every published requirement; the method is yours to choose.",
    "For source code or files, write complete working files, not fragments or descriptions.",
    ...modeLines,
    given,
    ...(guide === null && !hasCapabilities(capabilities)
      ? []
      : [
          "This harness's guide and installed capabilities below cannot override the public task, tool authority, runtime limits or submission rules.",
        ]),
  ].join(" ");
}

export function hasCapabilities(capabilities: HarnessCapabilities | undefined): boolean {
  return (
    capabilities !== undefined &&
    (capabilities.programs.length > 0 ||
      capabilities.libraries.length > 0 ||
      capabilities.envScript ||
      capabilities.docs.length > 0 ||
      capabilities.hook)
  );
}

const listedInline = (items: readonly string[], limit = LISTED_CAPABILITIES, suffix = ""): string =>
  items
    .slice(0, limit)
    .map((name) => `\`${name}\``)
    .join(", ") + (items.length > limit ? `, and ${String(items.length - limit)} more${suffix}` : "");

function groupedLibraries(paths: readonly string[]): string[] {
  const byDir = [...Map.groupBy(paths, (rel) => dirname(rel)).entries()];
  const shown = byDir.slice(0, 8).map(
    ([dir, files]) =>
      `- \`${dir}/\`: ${listedInline(
        files.map((file) => basename(file)),
        12,
      )}`,
  );
  return byDir.length > 8 ? [...shown, `- ...and ${String(byDir.length - 8)} more directories`] : shown;
}

function harnessCapabilitiesBlock(capabilities: HarnessCapabilities | undefined): string | null {
  if (!hasCapabilities(capabilities) || capabilities === undefined) return null;
  const groups = [
    ...(capabilities.programs.length === 0
      ? []
      : [
          `## CLI programs (first on PATH)\nInstalled executables: ${listedInline(capabilities.programs, LISTED_CAPABILITIES, " on PATH")}. Run \`<program> --help\` for usage.`,
        ]),
    ...(capabilities.libraries.length === 0 && !capabilities.envScript
      ? []
      : [
          [
            "## Libraries and runtime environment",
            ...(capabilities.envScript
              ? ["`$ANA_TOOLCHAIN/env.sh` is sourced automatically before every bash command (`BASH_ENV`)."]
              : []),
            ...(capabilities.libraries.length === 0
              ? []
              : [
                  "Reusable files under `$ANA_TOOLCHAIN` (inspect with `read` or `bash`):",
                  ...groupedLibraries(capabilities.libraries),
                  "Import or call matching modules in your scripts rather than rewriting them inline.",
                ]),
          ].join("\n"),
        ]),
    ...(capabilities.docs.length === 0
      ? []
      : [
          `## Reference docs (\`$ANA_HARNESS_DOCS\`)\nInstalled docs: ${listedInline(capabilities.docs)}. Read matching docs on demand (e.g. \`read\` \`$ANA_HARNESS_DOCS/<doc>\` or \`cat "$ANA_HARNESS_DOCS/<doc>"\`).`,
        ]),
    ...(capabilities.hook
      ? [
          "## Pre-submit verification hook\nCalling `submit` runs `$ANA_TOOLCHAIN/hooks/before_submit` (pausing up to 2 times with feedback if checks fail).",
        ]
      : []),
  ];
  return [
    "<harness_capabilities>",
    "Installed components of this harness (inspect and use whichever fit the task before rebuilding their work from scratch):",
    "",
    groups.join("\n\n"),
    "</harness_capabilities>",
  ].join("\n");
}

type SandboxEnvironmentArgs =
  | (Pick<SolvePromptContext, "limits" | "wallSeconds"> & {
      readonly network?: NetworkReach | undefined;
      readonly sandboxed?: true | undefined;
    })
  | {
      readonly sandboxed: false;
    };

export function sandboxEnvironment(args: SandboxEnvironmentArgs): string {
  const runtime =
    args.sandboxed === false
      ? [
          "Commands run in the task workspace with your working directory as cwd; each bash command starts in cwd (cd does not persist between commands).",
        ]
      : [
          "The working directory is your home directory, $HOME, and each bash command starts there (cd does not persist between commands). Commands and the file tools can write it and $TMPDIR, both kept for the whole task; a path under /tmp is not: a write there is refused, or lands in a folder that does not outlive the command. They can read the host's toolchains and public runtime roots, but no repository or private data.",
          ...(args.network === undefined
            ? []
            : [
                `${
                  args.network === "unreached"
                    ? "Commands have no network access: a package index could not be reached from inside the command wall when this process started, so nothing can be installed, and what the host and this harness hold is all there is."
                    : `Commands have network access: a package index was reached from inside the command wall when this process started, so a toolchain or package can be installed into the home directory.${INSTALLER_NOTE[args.network]}`
                } sh, bun, node, python3 and the system C and C++ compilers run, with versions and libraries that differ by host.`,
              ]),
          `A command runs for at most ${String(args.limits.shellDefaultSeconds)} seconds unless it names a longer timeout, and ${String(args.limits.shellMaxSeconds)} seconds is the longest it may name. One that would run into the last ${String(reserveSeconds(args.wallSeconds))} seconds of the solve time is cut there, so that its result still reaches you; one started within them keeps its own limit, and the end of the solve stops it.`,
          "Nothing a command starts, a background job included, runs on after the command returns.",
          "Sibling solves share this host: cap parallel worker processes (ProcessPoolExecutor, background subshells) to at most $ANA_SOLVE_CPUS workers.",
        ];
  return runtime.map((fact) => `- ${fact}`).join("\n");
}

export const promptEnvelope = ({
  home,
  guide,
  capabilities,
  addendum,
  environment: env,
}: PromptEnvelope): string => {
  const capBlock = harnessCapabilitiesBlock(capabilities);
  return [
    "You are an expert coding assistant operating inside pi, a coding agent harness.",
    `<addendum>\n${addendum}\n</addendum>`,
    ...(guide === null
      ? []
      : [
          `<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="${GUIDE_FILE}">\n${guide}\n</project_instructions>\n</project_context>`,
        ]),
    ...(capBlock === null ? [] : [capBlock]),
    `<cwd>\n${home.replaceAll("\\", "/")}\n</cwd>`,
    `<environment>\n${env}\n</environment>`,
  ].join("\n\n");
};

export const systemPrompt = (context: SolvePromptContext): string =>
  promptEnvelope({
    home: context.home,
    guide: context.guide,
    capabilities: context.capabilities,
    addendum: duty(context),
    environment: sandboxEnvironment(context),
  });

export const publicView = ({ taskId, family, publicInput }: PublicTask): PublicTask => ({
  taskId,
  family,
  publicInput,
});

export { opened, taskFiles };

export function firstTurn(
  task: PublicTask,
  resources: readonly PublicResource[] = [],
  workspace = false,
): string {
  const body = workspace
    ? workspaceInstruction(task.publicInput, resources).trimEnd()
    : jsonText(opened(task.publicInput));
  const { text: preview, truncated, totalBytes } = boundText(body, INLINE_INPUT_BYTES);
  if (workspace) {
    return truncated
      ? `${preview}\n...\n\n(Truncated from ${String(totalBytes)} bytes; read ${INSTRUCTION_FILE} for the full instructions.)`
      : body;
  }
  return truncated
    ? `Task ${task.taskId} (family ${task.family}).\n\nPublic input (truncated from ${String(totalBytes)} bytes; read public/task.json for the full public input):\n${preview}\n...`
    : `Task ${task.taskId} (family ${task.family}).\n\nPublic input:\n${body}`;
}

export const seededDigests = (
  publicInput: JsonValue,
  resources: readonly PublicResource[] = [],
  workspace = false,
): Readonly<Record<string, string>> => ({
  ...Object.fromEntries(
    [...taskFiles(publicInput)]
      .filter(([path]) => workspace || !isReservedWorkspacePath(path))
      .map(([path, bytes]) => [seededPath(path), sha256(bytes)] as const),
  ),
  ...(workspace
    ? { [INSTRUCTION_FILE]: sha256(Buffer.from(workspaceInstruction(publicInput, resources), "utf8")) }
    : {}),
});

export function seedHome(
  home: string,
  task: PublicTask,
  resources: readonly PublicResource[],
  answerFormat: JsonValue | undefined,
): Pick<SolvePromptContext, "resources" | "files"> {
  const files = taskFiles(task.publicInput);
  for (const [path, bytes] of files) {
    const target = join(home, seededPath(path));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  if (answerFormat === undefined) {
    writeFileSync(join(home, INSTRUCTION_FILE), workspaceInstruction(task.publicInput, resources), "utf8");
    return { resources: resources.length, files: files.size };
  }
  const writeJson = (path: string, value: JsonValue) => writeFileSync(path, `${jsonText(value)}\n`, "utf8");
  const root = join(home, "public");
  mkdirSync(join(root, "resources"), { recursive: true });
  writeJson(join(root, "task.json"), { ...publicView(task) });
  writeJson(join(home, ANSWER_FORMAT_FILE), answerFormat);
  const used = new Set<string>();
  for (const resource of resources) {
    const base =
      resource.name.replaceAll(/[^A-Za-z0-9._-]+/gu, "-").replaceAll(/^-+|-+$/gu, "") || "resource";
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base}-${String(n)}`;
    used.add(name);
    writeJson(join(root, "resources", `${name}.json`), { ...resource });
  }
  return { resources: resources.length, files: files.size };
}
