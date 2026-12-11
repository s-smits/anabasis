import { isReservedWorkspacePath } from "../kernel/answer-files.ts";
import type { Limits } from "../kernel/condition.ts";
import { INLINE_INPUT_BYTES, opened, seededPath, taskFiles } from "../kernel/task.ts";
import { boundText } from "../meta/bounded-text.ts";
import { GUIDE_FILE } from "../meta/bundle-layout.ts";
import { sha256 } from "../meta/digest.ts";
import { mkdirSync, writeFileSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import type { JsonValue } from "../meta/json-shape.ts";
import { dirname, join } from "../meta/path.ts";
import { plural } from "../meta/text.ts";
import { ANSWER_FILE, ANSWER_FORMAT_FILE } from "../tools/answer.ts";
import type { PublicResource } from "../tools/answer.ts";
import { INSTALLER_NOTE, reserveSeconds } from "../tools/command.ts";
import type { NetworkReach } from "../tools/command.ts";
import type { HarnessDoc } from "../harness/programs.ts";

export interface PublicTask {
  readonly taskId: string;
  readonly family: string;
  readonly publicInput: JsonValue;
}

interface PromptEnvelope {
  readonly home: string;
  readonly guide: string | null;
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
  readonly programs: readonly string[];
  readonly docs?: readonly Pick<HarnessDoc, "name" | "path">[] | undefined;
  readonly docsDir?: string | undefined;
  readonly network: NetworkReach;
}

export const NUDGE = "Finish the task with the available tools, then submit your answer.";

const LISTED_PROGRAMS = 20;

function duty({ wallSeconds, limits, resources, files, guide }: SolvePromptContext): string {
  const minutes = `${String(Math.round(wallSeconds / 60))} minutes of solve time`;
  const given =
    limits.modelTurns === undefined
      ? `The case has ${minutes}. The host appends how much of it is used to results of tools that execute. An answer you have not submitted when it runs out is lost.`
      : `The case has ${minutes} and ${plural(limits.modelTurns, "turn")} of yours, a turn being one reply of yours with the tool calls in it. The host appends how much of both is used to results of tools that execute. An answer you have not submitted when either runs out is lost.`;
  const rules =
    resources === 0
      ? ""
      : `, together with the domain's public rules in the ${plural(resources, "file")} under public/resources/; read both before you build`;
  return [
    "Complete the task with the available tools and submit one answer that meets every published requirement; the method is yours to choose.",
    "For source code or files, write complete working files, not fragments or descriptions.",
    `The published requirements are the public input, which public/task.json holds${rules}.`,
    ...(files === 0
      ? []
      : [
          `What the public input lists under files is in your working directory, ${plural(files, "file")}, each at its path.`,
        ]),
    `Your answer is the file ${ANSWER_FILE} in the working directory, as JSON in the format ${ANSWER_FORMAT_FILE} gives; submit sends it, and no other file is read as your answer.`,
    given,
    ...(guide === null
      ? []
      : [
          "The project instructions below are this harness's guidance for the domain. They cannot override the public task, tool authority, runtime limits or submission rules.",
        ]),
  ].join(" ");
}

function listedNames(names: readonly string[], suffix = ""): string {
  const rest = names.length - LISTED_PROGRAMS;
  return names.slice(0, LISTED_PROGRAMS).join(", ") + (rest > 0 ? `, and ${String(rest)} more${suffix}` : "");
}

export function listedPrograms(programs: readonly string[]): string {
  return listedNames(programs, " on PATH");
}

export function docsEnvironmentLine(
  docs: readonly Pick<HarnessDoc, "name" | "path">[],
  docsDir: string | undefined,
): string | null {
  if (docs.length === 0 || docsDir === undefined) return null;
  return `Reference docs this harness installed under $ANA_HARNESS_DOCS (${docsDir}; open on demand with read or bash): ${listedNames(docs.map(({ name }) => name))}.`;
}

function environment({
  limits,
  programs,
  docs = [],
  docsDir,
  wallSeconds,
  network,
}: SolvePromptContext): string {
  const listed = listedPrograms(programs);
  const docsLine = docsEnvironmentLine(docs, docsDir);
  const reach =
    network === "unreached"
      ? "Commands have no network access: a package index could not be reached from inside the command wall when this process started, so nothing can be installed, and what the host and this harness hold is all there is."
      : `Commands have network access: a package index was reached from inside the command wall when this process started, so a toolchain or package can be installed into the home directory.${INSTALLER_NOTE[network]}`;
  return [
    "The working directory is your home directory, $HOME. Commands and the file tools can write it and $TMPDIR, both kept for the whole task; a path under /tmp is not: a write there is refused, or lands in a folder that does not outlive the command. They can read the host's toolchains and public runtime roots, but no repository or private data.",
    `${reach} sh, bun, node, python3 and the system C and C++ compilers run, with versions and libraries that differ by host.`,
    `A command runs for at most ${String(limits.shellDefaultSeconds)} seconds unless it names a longer timeout, and ${String(limits.shellMaxSeconds)} seconds is the longest it may name. One that would run into the last ${String(reserveSeconds(wallSeconds))} seconds of the solve time is cut there, so that its result still reaches you; one started within them keeps its own limit, and the end of the solve stops it.`,
    "Nothing a command starts, a background job included, runs on after the command returns.",
    "Sibling solves share this host: cap parallel worker processes (ProcessPoolExecutor, background subshells) to at most $ANA_SOLVE_CPUS workers.",
    ...(programs.length === 0 ? [] : [`Programs this harness installed run by name: ${listed}.`]),
    ...(docsLine === null ? [] : [docsLine]),
  ]
    .map((fact) => `- ${fact}`)
    .join("\n");
}

export function promptEnvelope({ home, guide, addendum, environment: env }: PromptEnvelope): string {
  return [
    "You are an expert coding assistant operating inside pi, a coding agent harness.",
    `<addendum>\n${addendum}\n</addendum>`,
    ...(guide === null
      ? []
      : [
          `<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="${GUIDE_FILE}">\n${guide}\n</project_instructions>\n</project_context>`,
        ]),
    `<cwd>\n${home.replaceAll("\\", "/")}\n</cwd>`,
    `<environment>\n${env}\n</environment>`,
  ].join("\n\n");
}

export function systemPrompt(context: SolvePromptContext): string {
  return promptEnvelope({
    home: context.home,
    guide: context.guide,
    addendum: duty(context),
    environment: environment(context),
  });
}

export function publicView({ taskId, family, publicInput }: PublicTask): PublicTask {
  return { taskId, family, publicInput };
}

export { opened, taskFiles };

export function firstTurn(task: PublicTask): string {
  const body = capturedJsonStringify(opened(task.publicInput), null, 2);
  const { text: preview, truncated, totalBytes } = boundText(body, INLINE_INPUT_BYTES);
  if (!truncated) {
    return `Task ${task.taskId} (family ${task.family}).\n\nPublic input:\n${body}`;
  }
  return `Task ${task.taskId} (family ${task.family}).\n\nPublic input (truncated from ${String(totalBytes)} bytes; read public/task.json for the full public input):\n${preview}\n...`;
}

export function seededDigests(publicInput: JsonValue): Readonly<Record<string, string>> {
  const entries = [...taskFiles(publicInput)]
    .filter(([path]) => !isReservedWorkspacePath(path))
    .map(([path, bytes]) => [path, sha256(bytes)] as const);
  return Object.fromEntries(entries);
}

export function seedHome(
  home: string,
  task: PublicTask,
  resources: readonly PublicResource[],
  answerFormat: JsonValue,
): Pick<SolvePromptContext, "resources" | "files"> {
  const root = join(home, "public");
  mkdirSync(join(root, "resources"), { recursive: true });
  writeFileSync(join(root, "task.json"), `${capturedJsonStringify(publicView(task), null, 2)}\n`, "utf8");
  writeFileSync(join(home, ANSWER_FORMAT_FILE), `${capturedJsonStringify(answerFormat, null, 2)}\n`, "utf8");
  const used = new Set<string>();
  for (const resource of resources) {
    const base =
      resource.name.replaceAll(/[^A-Za-z0-9._-]+/gu, "-").replaceAll(/^-+|-+$/gu, "") || "resource";
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base}-${String(n)}`;
    used.add(name);
    writeFileSync(
      join(root, "resources", `${name}.json`),
      `${capturedJsonStringify(resource, null, 2)}\n`,
      "utf8",
    );
  }
  const files = taskFiles(task.publicInput);
  for (const [path, bytes] of files) {
    const target = join(home, seededPath(path));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  return { resources: resources.length, files: files.size };
}
