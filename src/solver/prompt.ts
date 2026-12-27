import type { Limits } from "../kernel/solves.ts";
import { INLINE_INPUT_BYTES, instructionOf } from "../kernel/task.ts";
import { opened, taskFiles } from "../kernel/answer-files.ts";
import { boundText, plural } from "../meta/text.ts";
import { GUIDE_FILE, INSTRUCTION_FILE } from "../meta/bundle-layout.ts";
import { sha256 } from "../meta/digest.ts";
import { mkdirSync, writeFileSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, isString, type JsonValue } from "../meta/json-shape.ts";
import { dirname, join } from "../meta/path.ts";
import type { PublicResource } from "../tools/answer.ts";
import { INSTALLER_NOTE, type NetworkReach, reserveSeconds } from "../tools/command.ts";
import type { DirCount, HarnessCapabilities, ModuleSummary, ProgramSummary } from "../harness/programs.ts";

export interface PublicTask {
  readonly taskId: string;
  readonly family: string;
  readonly publicInput: JsonValue;
}

interface PromptEnvelope {
  readonly guide: string | null;
  readonly capabilities?: HarnessCapabilities | undefined;
  readonly addendum: string;
  readonly environment: string;
}

export interface SolvePromptContext {
  readonly guide: string | null;
  readonly wallSeconds: number;
  readonly limits: Pick<Limits, "shellDefaultSeconds" | "shellMaxSeconds" | "modelTurns">;
  readonly capabilities?: HarnessCapabilities | undefined;
  readonly network: NetworkReach;
}

export const NUDGE = "Finish the task with the available tools, then submit your answer.";
export const INDEX_BYTES = 12_288;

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

function duty({ wallSeconds, limits }: SolvePromptContext): string {
  const budget = `${String(Math.round(wallSeconds / 60))} minutes${
    limits.modelTurns === undefined ? "" : ` and ${plural(limits.modelTurns, "turn")}`
  }`;
  const given = `Limit: ${budget} (usage is appended to tool results; unsubmitted work is lost at the limit).`;
  return [
    "Complete the task with the available tools and submit one answer meeting every requirement; write complete working files, not fragments.",
    `Requirements are in ${INSTRUCTION_FILE}.`,
    "Write deliverables in your working directory and call submit (captures created or modified files).",
    given,
  ].join(" ");
}

const dirList = (items: readonly DirCount[]): string =>
  items.map(({ dir, count }) => `\`${dir}\` (${String(count)})`).join(", ");

function programEntriesOf(capabilities: HarnessCapabilities): readonly ProgramSummary[] {
  if (capabilities.programIndex !== undefined) return capabilities.programIndex;
  return capabilities.programs.map((name) => ({ name, summary: null }));
}

function moduleEntriesOf(capabilities: HarnessCapabilities): readonly ModuleSummary[] {
  if (capabilities.moduleIndex !== undefined) return capabilities.moduleIndex;
  return capabilities.libraries
    .filter((rel) => rel.startsWith("lib/") && rel.endsWith(".py") && !rel.endsWith("/__init__.py"))
    .map((path) => ({ name: path.slice(4, -3).replaceAll("/", "."), path, summary: null, defs: [] }));
}

function otherLibDirsOf(capabilities: HarnessCapabilities): readonly DirCount[] {
  if (capabilities.otherLibraryDirs !== undefined) return capabilities.otherLibraryDirs;
  const rest = capabilities.libraries.filter((rel) => !(rel.startsWith("lib/") && rel.endsWith(".py")));
  return [...Map.groupBy(rest, (rel) => dirname(rel))].map(([dir, files]) => ({
    dir: dir === "." ? "." : `${dir}/`,
    count: files.length,
  }));
}

function renderToolkit(
  capabilities: HarnessCapabilities,
  detail: "full" | "summaries" | "names",
): string | null {
  const programs = programEntriesOf(capabilities);
  const modules = moduleEntriesOf(capabilities);
  const otherDirs = otherLibDirsOf(capabilities);
  const thirdParty = capabilities.thirdPartyBins ?? [];
  const lines: string[] = [];
  if (capabilities.editable === true) {
    lines.push(
      "You may edit tools under `$ANA_TOOLCHAIN` for this task. Calls use your edits immediately. Registered names and parameters stay fixed.",
    );
  }
  const regNote =
    capabilities.registered === true
      ? `Registered tools also accept one JSON argument on PATH: \`"$ANA_TOOLCHAIN/bin/NAME" '{"field": "value"}'\`.`
      : "";
  if (programs.length > 0) {
    const suffix = regNote === "" ? "" : ` ${regNote}`;
    if (detail === "names") {
      lines.push(
        `Programs on PATH (\`NAME --help\` shows arguments): ${programs.map(({ name }) => `\`${name}\``).join(", ")}.${suffix}`,
      );
    } else {
      lines.push(
        [
          `Programs on PATH (\`NAME --help\` shows arguments):${suffix}`,
          ...programs.map(({ name, summary }) =>
            summary === null ? `- \`${name}\`` : `- \`${name}\`: ${summary}`,
          ),
        ].join("\n"),
      );
    }
  } else if (regNote !== "") {
    lines.push(regNote);
  }
  if (thirdParty.length > 0) lines.push(`Other executables on PATH: ${dirList(thirdParty)}.`);
  if (modules.length > 0) {
    const importNote =
      "Python modules (import by name in working scripts; keep scratch in `$TMPDIR`; when a request asks for standalone delivered code, copy the needed package folder cleanly beside it):";
    if (detail === "names") {
      lines.push(`${importNote} ${modules.map(({ name }) => `\`${name}\``).join(", ")}.`);
    } else {
      lines.push(
        [
          importNote,
          ...modules.map(({ name, summary, defs }) => {
            const head = summary === null ? `- \`${name}\`` : `- \`${name}\`: ${summary}`;
            const sigs =
              detail === "full" && defs.length > 0 ? ` ${defs.map((d) => `\`${d}\``).join(", ")}` : "";
            return `${head}${sigs}`;
          }),
        ].join("\n"),
      );
    }
  }
  const envNotes = [
    ...(capabilities.envScript ? ["`$ANA_TOOLCHAIN/env.sh` is sourced automatically (`BASH_ENV`)."] : []),
    ...(capabilities.hasBuild
      ? ["Per-machine build artifacts are read-only under `$ANA_TOOLCHAIN_BUILD`."]
      : []),
  ];
  if (envNotes.length > 0) lines.push(envNotes.join(" "));
  if (otherDirs.length > 0) lines.push(`Other files under \`$ANA_TOOLCHAIN\`: ${dirList(otherDirs)}.`);
  if (capabilities.docs.length > 0) {
    lines.push(
      `Reference docs (\`$ANA_HARNESS_DOCS\`): ${capabilities.docs.map((name) => `\`${name}\``).join(", ")}.`,
    );
  }
  return lines.length === 0 ? null : `<harness_toolkit>\n${lines.join("\n\n")}\n</harness_toolkit>`;
}

function harnessCapabilitiesBlock(capabilities: HarnessCapabilities | undefined): string | null {
  if (capabilities === undefined) return null;
  for (const detail of ["full", "summaries", "names"] as const) {
    const rendered = renderToolkit(capabilities, detail);
    if (rendered === null || Buffer.byteLength(rendered, "utf8") <= INDEX_BYTES || detail === "names") {
      return rendered;
    }
  }
  return null;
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
    `<environment>\n${env}\n</environment>`,
  ].join("\n\n");
};

export const systemPrompt = (context: SolvePromptContext): string =>
  promptEnvelope({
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
): void {
  const files = taskFiles(publicInput);
  for (const [path, bytes] of files) {
    const target = join(home, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  writeFileSync(join(home, INSTRUCTION_FILE), workspaceInstruction(publicInput, resources), "utf8");
}
