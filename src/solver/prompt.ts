import type { Limits } from "../kernel/solves.ts";
import { INLINE_INPUT_BYTES, instructionOf, opened, taskFiles } from "../kernel/task.ts";
import { boundText, plural } from "../meta/text.ts";
import { GUIDE_FILE, INSTRUCTION_FILE } from "../meta/bundle-layout.ts";
import { sha256 } from "../meta/digest.ts";
import { mkdirSync, writeFileSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, isString, type JsonValue } from "../meta/json-shape.ts";
import { basename, dirname, join } from "../meta/path.ts";
import type { PublicResource } from "../tools/answer.ts";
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
  readonly files: number;
  readonly capabilities?: HarnessCapabilities | undefined;
  readonly network: NetworkReach;
}

export const NUDGE = "Finish the task with the available tools, then submit your answer.";
const LISTED_CAPABILITIES = 20;
const LISTED_FOLDERS = 8;
const LISTED_FILES = 12;

const jsonText = (value: JsonValue): string => capturedJsonStringify(value, null, 2);
const jsonBlock = (value: JsonValue): string => `\`\`\`json\n${jsonText(value)}\n\`\`\``;

function workspaceInstruction(publicInput: JsonValue, resources: readonly PublicResource[]): string {
  const { text: lead, key } = instructionOf(publicInput);
  const clean = opened(publicInput);
  const row = asRecord(clean);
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

function duty({ wallSeconds, limits, files }: SolvePromptContext): string {
  const budget = `${String(Math.round(wallSeconds / 60))} minutes${
    limits.modelTurns === undefined ? "" : ` and ${plural(limits.modelTurns, "turn")}`
  }`;
  const given = `Limit: ${budget} (usage is appended to tool results; unsubmitted work is lost at the limit).`;
  return [
    "Complete the task with the available tools and submit one answer meeting every requirement; write complete working files, not fragments.",
    `Requirements are in ${INSTRUCTION_FILE}${files === 0 ? "" : ` with ${plural(files, "task file")} in your working directory`}.`,
    "Write deliverables in your working directory and call submit (captures created or modified files).",
    given,
  ].join(" ");
}

const upTo = (limit: number, lines: readonly string[], rest: (left: number) => string): string[] =>
  lines.length > limit ? [...lines.slice(0, limit), rest(lines.length - limit)] : [...lines];

const listedInline = (items: readonly string[], limit = LISTED_CAPABILITIES): string =>
  upTo(
    limit,
    items.map((name) => `\`${name}\``),
    (left) => `and ${String(left)} more`,
  ).join(", ");

const groupedLibraries = (paths: readonly string[]): string[] =>
  upTo(
    LISTED_FOLDERS,
    [...Map.groupBy(paths, (rel) => dirname(rel))].map(
      ([dir, files]) =>
        `- \`${dir}/\`: ${listedInline(
          files.map((file) => basename(file)),
          LISTED_FILES,
        )}`,
    ),
    (left) => `- ...and ${String(left)} more directories`,
  );

function harnessCapabilitiesBlock(capabilities: HarnessCapabilities | undefined): string | null {
  if (capabilities === undefined) return null;
  const groups = [
    ...(capabilities.editable === true
      ? [
          "You may edit tools under `$ANA_TOOLCHAIN` for this task. Calls use your edits immediately. Registered names and parameters stay fixed.",
        ]
      : []),
    ...(capabilities.programs.length === 0
      ? []
      : [
          `Harness executables on PATH: ${listedInline(capabilities.programs)}. You can also use them in scripts and pipelines.${
            capabilities.registered === true
              ? ` There a registered tool takes its parameters as one JSON argument, without the ones you leave unset: \`"$ANA_TOOLCHAIN/bin/NAME" '{"field": "value"}'\`.`
              : ""
          }`,
        ]),
    ...(capabilities.libraries.length === 0 && !capabilities.envScript && !capabilities.hasBuild
      ? []
      : [
          [
            "## Libraries and runtime environment",
            ...(capabilities.envScript
              ? ["`$ANA_TOOLCHAIN/env.sh` is sourced automatically (`BASH_ENV`)."]
              : []),
            ...(capabilities.hasBuild
              ? ["Per-machine build artifacts are read-only under `$ANA_TOOLCHAIN_BUILD`."]
              : []),
            ...(capabilities.libraries.length === 0
              ? []
              : [
                  "Reusable files under `$ANA_TOOLCHAIN` (inspect with `read` or `bash`):",
                  ...groupedLibraries(capabilities.libraries),
                ]),
          ].join("\n"),
        ]),
    ...(capabilities.docs.length === 0
      ? []
      : [`## Reference docs (\`$ANA_HARNESS_DOCS\`)\nInstalled docs: ${listedInline(capabilities.docs)}.`]),
  ];
  return groups.length === 0
    ? null
    : `<harness_capabilities>\n${groups.join("\n\n")}\n</harness_capabilities>`;
}

type SandboxEnvironmentArgs =
  | (Pick<SolvePromptContext, "limits" | "wallSeconds"> & {
      readonly network?: NetworkReach | undefined;
      readonly sandboxed?: true | undefined;
    })
  | { readonly sandboxed: false };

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
  const guidance =
    guide === null && capBlock === null
      ? ""
      : " The harness below was built on other tasks of related kinds. Use what helps and leave the rest. Read for yourself the files your conclusion rests on, and if a tool contradicts your own check of them, trust your check. The task’s deliverables, tool permissions, limits and submission rules come before the guide.";
  return [
    "You are an expert coding assistant operating inside pi, a coding agent harness.",
    `<addendum>\n${addendum}${guidance}\n</addendum>`,
    ...(guide === null
      ? []
      : [
          `<project_context>\n<project_instructions path="${GUIDE_FILE}">\n${guide}\n</project_instructions>\n</project_context>`,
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

export { workspaceInstruction };

export function firstTurn(
  { publicInput }: Pick<PublicTask, "publicInput">,
  resources: readonly PublicResource[] = [],
): string {
  const body = workspaceInstruction(publicInput, resources).trimEnd();
  const { text: preview, truncated, totalBytes } = boundText(body, INLINE_INPUT_BYTES);
  return truncated
    ? `${preview}\n...\n\n(Truncated from ${String(totalBytes)} bytes; read ${INSTRUCTION_FILE} for the full instructions.)`
    : body;
}

export const seededDigests = (
  publicInput: JsonValue,
  resources: readonly PublicResource[],
): Readonly<Record<string, string>> => ({
  ...Object.fromEntries([...taskFiles(publicInput)].map(([path, bytes]) => [path, sha256(bytes)] as const)),
  [INSTRUCTION_FILE]: sha256(Buffer.from(workspaceInstruction(publicInput, resources), "utf8")),
});

export function seedHome(
  home: string,
  { publicInput }: Pick<PublicTask, "publicInput">,
  resources: readonly PublicResource[],
): Pick<SolvePromptContext, "files"> {
  const files = taskFiles(publicInput);
  for (const [path, bytes] of files) {
    const target = join(home, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  writeFileSync(join(home, INSTRUCTION_FILE), workspaceInstruction(publicInput, resources), "utf8");
  return { files: files.size };
}
