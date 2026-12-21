import type { Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
  defineTool,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { type TSchema, Type } from "typebox";
import { usesExternalWebSearch } from "../agent/backends/antigravity-auth.ts";
import { type AgentTool, textsOf } from "../agent/session.ts";
import {
  ANSWER_FILE,
  ANSWER_FORMAT_FILE,
  type AnswerFile,
  BEFORE_SUBMIT_NUDGE_PREFIX,
  capturedBuffers,
  DELIVERABLES,
  isReservedWorkspacePath,
} from "../kernel/answer-files.ts";
import { answerFormatFault, type Contract, isWorkspaceContract } from "../kernel/contract.ts";
import { boundText, hasText, plural } from "../meta/text.ts";
import { canonicalJson, compareCodeUnits, hashJsonValue, sha256 } from "../meta/digest.ts";
import { capturedJsonParse, capturedJsonStringify } from "../meta/json-runtime.ts";
import {
  asRecord,
  isString,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
  textOf,
} from "../meta/json-shape.ts";
import { isSafePathSegment, join } from "../meta/path.ts";
import { asError, errorMessage, runtimeProcess } from "../meta/process.ts";
import type { Api, ImageContent, Model } from "@earendil-works/pi-ai";
import {
  type BashToolInput,
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
  imageLimits,
  type ImageProcessor,
} from "@earendil-works/pi-durable/tools";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { CODING_TOOLS } from "../meta/bundle-layout.ts";
import { mkdirSync, replaceFile, writeFileSync } from "../meta/filesystem.ts";
import CLI from "./ana-tool.py" with { type: "text" };
import { shellQuote, toolCliDir } from "../sandbox/isolation.ts";
import { type CommandSandbox, heldSeconds } from "./command.ts";

export interface PublicResource {
  readonly name: string;
  readonly content: JsonValue;
  readonly digest: string;
}

export interface Desk {
  submitted: JsonValue | undefined;
  files?: readonly AnswerFile[];
  flagged: string | undefined;
}

const ANSWER_MAX_BYTES = 1024 * 1024;
const RESULT = { bytes: 50 * 1024 - 512, lines: 2000 - 2 };
const SKIP_DIRS = new Set(
  "node_modules __pycache__ venv .git .venv .cache .npm .bun .local .config .pi .codex .claude .tmp .pytest_cache .mypy_cache .ruff_cache".split(
    " ",
  ),
);
const HOST_DOTFILES = new Set(
  ".DS_Store .bashrc .profile .bash_profile .zshenv .zshrc .zprofile .wget-hsts .python_history .lesshst .bash_history .sh_history .node_repl_history .sqlite_history".split(
    " ",
  ),
);
const submitParameters = (workspace: boolean) =>
  Type.Object({
    malformed: Type.Optional(
      Type.String({
        description: `Only for a malformed task: why no answer could meet it as posed. ${
          workspace ? "Workspace files are then not submitted." : `${ANSWER_FILE} is then not read.`
        }`,
      }),
    ),
  });

export const ENVIRONMENT_NOTES = Type.Optional(
  Type.Array(Type.String({ minLength: 1 }), {
    description: "Optional short notes on host, sandbox, or API friction encountered.",
  }),
);

export const environmentNotesOf = (notes: readonly string[] | undefined): readonly string[] | undefined =>
  notes !== undefined && notes.length > 0 ? notes : undefined;

export const openDesk = (): Desk => ({ submitted: undefined, flagged: undefined });

export const publicResource = (name: string, content: JsonValue): PublicResource => ({
  name,
  content,
  digest: sha256(canonicalJson({ schema: "public-resource/v1", name, content })),
});

function answerIn(bytes: Uint8Array, contract: Contract): { answer: JsonValue } | { fault: string } {
  if (bytes.length > ANSWER_MAX_BYTES)
    return { fault: `is larger than the ${String(ANSWER_MAX_BYTES)} bytes an answer may hold` };
  let answer: JsonValue;
  try {
    answer = capturedJsonParse(Buffer.from(bytes).toString("utf8"));
  } catch (error) {
    return { fault: `is not JSON: ${errorMessage(error)}` };
  }
  const fault = answerFormatFault(contract.answerFormat, answer);
  return fault === null ? { answer } : { fault: `does not follow the answer format: ${fault}` };
}

async function readBoundedFile(
  env: ExecutionEnv,
  path: string,
  limit: number,
  options: { readonly strict: boolean; readonly size?: number },
  context: Context,
): Promise<
  | { readonly bytes: Uint8Array }
  | { readonly missing?: true; readonly skipped?: true; readonly fault: string }
> {
  const tooBig = () => ({ fault: `${path} is larger than the ${String(limit)} bytes allowed` });
  if (options.strict && options.size !== undefined && options.size > limit) return tooBig();
  const opened = await env.openBinaryReader(path, options.strict ? { noFollow: true } : undefined, context);
  if (!opened.ok) {
    const { code, message: fault } = opened.error;
    return code === "not_found"
      ? { missing: true, fault }
      : code === "permission_denied"
        ? { skipped: true, fault }
        : { fault };
  }
  try {
    const info = await opened.value.info(context);
    if (!info.ok) return { fault: info.error.message };
    if (info.value.kind !== "file") return { fault: `${path} is not a regular file` };
    if (options.strict && info.value.size > limit) return tooBig();
    const read = await opened.value.read(0, options.strict ? limit + 1 : limit, context);
    if (!read.ok) return { fault: read.error.message };
    return options.strict && read.value.length > limit ? tooBig() : { bytes: read.value };
  } finally {
    await opened.value.close(context);
  }
}

interface WalkState {
  readonly env: ExecutionEnv;
  readonly context: Context;
  readonly rootMode: boolean;
  readonly workspace: boolean;
  readonly rootCanonical: string | null;
  readonly seeded: Readonly<Record<string, string>>;
  readonly files: { readonly path: string; readonly bytes: Uint8Array }[];
  remaining: number;
}

async function walkDir(state: WalkState, fsDir: string, prefix: string): Promise<string | null> {
  const listed = await state.env.listDir(fsDir, state.context);
  if (!listed.ok) {
    return state.rootMode && listed.error.code === "permission_denied" ? null : listed.error.message;
  }
  const entries = listed.value.toSorted((a, b) => compareCodeUnits(a.name, b.name));
  for (const { name, kind, size } of entries) {
    if (
      state.rootMode &&
      (SKIP_DIRS.has(name) ||
        (prefix === "" && (HOST_DOTFILES.has(name) || (!state.workspace && isReservedWorkspacePath(name)))))
    ) {
      continue;
    }
    if (name.includes("\\")) return `${name} holds a backslash, which no deliverable path may`;
    const rel = prefix === "" ? name : `${prefix}/${name}`;
    const fsPath = `${fsDir}/${name}`;
    if (kind === "directory") {
      if (state.rootCanonical !== null) {
        const info = await state.env.fileInfo(fsPath, state.context);
        const real =
          info.ok && info.value.kind === "directory"
            ? await state.env.canonicalPath(fsPath, state.context)
            : null;
        if (real?.ok !== true || real.value !== `${state.rootCanonical}/${rel}`)
          return `${rel} is a symlink or is not a regular file or directory`;
      }
      const fault = await walkDir(state, fsPath, rel);
      if (fault !== null) return fault;
    } else if (kind === "file") {
      const isSeeded = state.rootMode && state.seeded[rel] !== undefined;
      const read = await readBoundedFile(
        state.env,
        fsPath,
        isSeeded ? DELIVERABLES.bytes : state.remaining,
        { strict: true, size },
        state.context,
      );
      if ("fault" in read) {
        if (state.rootMode && read.skipped === true) continue;
        return read.fault;
      }
      if (isSeeded && sha256(read.bytes) === state.seeded[rel]) continue;
      if (read.bytes.length > state.remaining)
        return `${fsPath} is larger than the ${String(state.remaining)} bytes allowed`;
      if (state.files.length >= DELIVERABLES.count)
        return `the folder holds more than ${String(DELIVERABLES.count)} files`;
      state.remaining -= read.bytes.length;
      state.files.push({ path: rel, bytes: read.bytes });
    } else if (!state.rootMode) {
      return `${rel} is a symlink or is not a regular file or directory`;
    }
  }
  return null;
}

async function captureDeliverables(
  env: ExecutionEnv,
  seeded: Readonly<Record<string, string>>,
  workspace: boolean,
  context: Context,
): Promise<{ readonly files: readonly AnswerFile[] } | { readonly fault: string }> {
  let useFolder = false;
  let rootCanonical: string | null = null;
  if (!workspace) {
    const folder = await env.fileInfo(DELIVERABLES.folder, context);
    if (folder.ok) {
      if (folder.value.kind !== "directory") {
        return { fault: `${DELIVERABLES.folder} is a symlink or is not a directory` };
      }
      const entries = await env.listDir(DELIVERABLES.folder, context);
      if (!entries.ok) return { fault: entries.error.message };
      if (entries.value.length > 0) {
        const real = await env.canonicalPath(DELIVERABLES.folder, context);
        if (!real.ok) return { fault: real.error.message };
        useFolder = true;
        rootCanonical = real.value;
      }
    } else if (folder.error.code !== "not_found") {
      return { fault: folder.error.message };
    }
  }
  const state: WalkState = {
    env,
    context,
    rootMode: !useFolder,
    workspace,
    rootCanonical,
    seeded,
    files: [],
    remaining: DELIVERABLES.bytes,
  };
  const fault = await walkDir(state, useFolder ? DELIVERABLES.folder : ".", "");
  return fault === null ? { files: capturedBuffers(state.files) } : { fault };
}

const MAX_HOOK_NUDGES = 2;
const BEFORE_SUBMIT_SECONDS = 30;

export const BEFORE_SUBMIT = {
  seconds: BEFORE_SUBMIT_SECONDS,
  bytes: 4096,
  nudgePrefix: BEFORE_SUBMIT_NUDGE_PREFIX,
  format: (exitCode: number | null, output: string): string | null => {
    if (exitCode === 0) return null;
    const { shown } = boundText(output.trim(), BEFORE_SUBMIT.bytes);
    return shown === "" ? `hook exited with status ${String(exitCode ?? "unknown")}` : shown;
  },
  run: async (
    env: Pick<ExecutionEnv, "exec">,
    command: string,
    context: Context,
    timeout = BEFORE_SUBMIT_SECONDS,
  ): Promise<string | null> => {
    let out = "";
    try {
      const res = await env.exec(
        command,
        {
          timeout,
          onOutput: (chunk) => {
            if (out.length < BEFORE_SUBMIT.bytes * 2) out += chunk;
          },
        },
        context,
      );
      if (context.abortSignal?.aborted === true) throw new Error("The solve was cancelled.");
      return res.ok ? BEFORE_SUBMIT.format(res.value.exitCode, out) : null;
    } catch (error) {
      if (context.abortSignal?.aborted === true) throw error;
      return null;
    }
  },
  gate: (
    beforeSubmit: ((context: Context) => Promise<string | null>) | undefined,
    remainingTurns?: () => number | undefined,
    remainingWallSeconds?: () => number | undefined,
  ) => {
    const warnings = new Set<string>();
    return async (context: Context): Promise<ToolExecutionResult | null> => {
      if (
        beforeSubmit === undefined ||
        warnings.size >= MAX_HOOK_NUDGES ||
        (remainingTurns?.() ?? 2) <= 1 ||
        (remainingWallSeconds?.() ?? BEFORE_SUBMIT.seconds + 1) <= BEFORE_SUBMIT.seconds
      )
        return null;
      const notice = await beforeSubmit(context);
      if (context.abortSignal?.aborted === true) throw new Error("The solve was cancelled.");
      if (notice === null || warnings.has(notice)) return null;
      warnings.add(notice);
      return text(
        `${BEFORE_SUBMIT.nudgePrefix} (check ${String(warnings.size)} of ${String(MAX_HOOK_NUDGES)}):\n${notice}\nAddress any real issue and call submit again.`,
      );
    };
  },
} as const;

async function deletedSeeded(
  env: ExecutionEnv,
  seeded: Readonly<Record<string, string>>,
  context: Context,
): Promise<string[]> {
  const removed: string[] = [];
  for (const path of Object.keys(seeded).toSorted(compareCodeUnits)) {
    const info = await env.fileInfo(path, context);
    if (!info.ok && info.error.code === "not_found") removed.push(path);
  }
  return removed;
}

async function readSubmittedAnswer(
  env: ExecutionEnv,
  contract: Contract,
  seeded: Readonly<Record<string, string>>,
  context: Context,
): Promise<
  { readonly answer: JsonValue; readonly files: readonly AnswerFile[] } | { readonly blocked: string }
> {
  const workspace = isWorkspaceContract(contract);
  const captured = await captureDeliverables(env, seeded, workspace, context);
  if ("fault" in captured) {
    return { blocked: `Submit blocked: submission could not be read: ${captured.fault}` };
  }
  if (workspace) {
    const deleted = await deletedSeeded(env, seeded, context);
    const answer: JsonObject = {
      files: captured.files.map(({ path }) => path),
      ...keyIfDefined("deleted", deleted.length > 0 ? deleted : undefined),
    };
    return { answer, files: captured.files };
  }
  const raw = await readBoundedFile(env, ANSWER_FILE, ANSWER_MAX_BYTES + 1, { strict: false }, context);
  if ("fault" in raw) {
    return {
      blocked:
        raw.missing === true
          ? `Submit blocked: there is no ${ANSWER_FILE} in your working directory. Write your answer there as JSON, in the format ${ANSWER_FORMAT_FILE} gives, then submit again.`
          : `Submit blocked: submission could not be read: ${raw.fault}`,
    };
  }
  const read = answerIn(raw.bytes, contract);
  return "fault" in read
    ? { blocked: `Submit blocked: ${ANSWER_FILE} ${read.fault}` }
    : { answer: read.answer, files: captured.files };
}

export function submitTool(
  desk: Desk,
  contract: Contract,
  seeded: Readonly<Record<string, string>> = {},
  beforeSubmit?: (context: Context) => Promise<string | null>,
  budget?: {
    readonly remainingTurns?: () => number | undefined;
    readonly remainingWallSeconds?: () => number | undefined;
  },
): AgentTool {
  const workspace = isWorkspaceContract(contract);
  const pause = BEFORE_SUBMIT.gate(beforeSubmit, budget?.remainingTurns, budget?.remainingWallSeconds);
  let pending: Promise<unknown> = Promise.resolve();
  const tail = `at most ${String(DELIVERABLES.count)} files and ${String(DELIVERABLES.bytes)} bytes in total, refusing ${
    workspace ? "" : `symlinks in ${DELIVERABLES.folder}/, `
  }special files and excess files or bytes with a reason. An accepted submit ends the task and returns no verdict. If you judge the task malformed, so that no answer could meet it as posed, give malformed instead, saying why: that ends the task with no answer read.`;
  const runSubmit = async (
    { malformed }: { readonly malformed?: string | undefined },
    api: ToolExecutionApi,
    context: Context,
  ): Promise<ToolExecutionResult> => {
    if (context.abortSignal?.aborted === true) throw new Error("The solve was cancelled.");
    if (desk.submitted !== undefined) return ending(text("Submitted."));
    const why = malformed?.trim() ?? "";
    desk.flagged ??= why === "" ? undefined : why;
    if (desk.flagged !== undefined) return ending(text("Flagged."));
    const { env } = api;
    if (env === undefined) throw new Error("submit requires an execution environment");
    const paused = await pause(context);
    if (paused !== null) return paused;
    const prepared = await readSubmittedAnswer(env, contract, seeded, context);
    if ("blocked" in prepared) return text(prepared.blocked);
    if (prepared.files.length > 0) desk.files = prepared.files;
    desk.submitted = prepared.answer;
    return ending(text("Submitted.", { answerDigest: hashJsonValue(prepared.answer) }));
  };
  return tool({
    name: "submit",
    description: workspace
      ? `Submit your completed workspace files. Submit captures regular files you created or modified in your working directory, ${tail}`
      : `Send ${ANSWER_FILE} from your working directory as your answer. It holds the answer as JSON, in the format ${ANSWER_FORMAT_FILE} gives. A file that does not is refused with the reason, and you may submit again. Submit also captures regular deliverable files you wrote or modified in your working directory (or under ${DELIVERABLES.folder}/ when that folder is used), ${tail}`,
    parameters: submitParameters(workspace),
    execute: (args, api, context) => {
      const next = pending.then(() => runSubmit(args, api, context));
      pending = next.catch(() => undefined);
      return next;
    },
  });
}

export function tool<Parameters extends TSchema>(definition: ToolRegistration<Parameters>): AgentTool {
  return defineTool({
    ...definition,
    execute: async (args, api, context) => {
      const result = await definition.execute(args, api, context);
      if (result.kind !== undefined) return result;
      const output = result.output ?? [{ type: "text" as const, text: api.retainedOutput().text }];
      const value = textsOf(output).join("");
      if (Buffer.byteLength(value) <= RESULT.bytes && value.split("\n").length <= RESULT.lines) {
        return result;
      }
      const shown = await capped(value, definition.name, api, context);
      const first = output.findIndex((part) => part.type === "text");
      const kept = output.filter((part, at) => part.type !== "text" || at === first);
      return {
        ...result,
        output: kept.map((part) => (part.type === "text" ? { ...part, text: shown } : part)),
      };
    },
  });
}

export function text(value: string, details: JsonObject | null = null): ToolExecutionResult {
  return { output: [{ type: "text", text: value }], details: copyJson(details) };
}

async function capped(value: string, name: string, api: ToolExecutionApi, context: Context): Promise<string> {
  const lines = RESULT.lines - 2;
  const head = boundText(value, Math.floor((RESULT.bytes * 3) / 4), "head", Math.floor((lines * 3) / 4)).text;
  const tail = boundText(value, Math.floor(RESULT.bytes / 4), "tail", Math.floor(lines / 4)).text;
  const file = await spill(value, name, api, context);
  return `${head}\n\n[Left out here: all but the first ${String(Buffer.byteLength(head))} and the last ${String(Buffer.byteLength(tail))} of ${plural(Buffer.byteLength(value), "byte")}.${file === undefined ? "" : ` The full file is at ${file}.`}]\n\n${tail}`;
}

async function spill(value: string, name: string, api: ToolExecutionApi, context: Context) {
  const { env } = api;
  if (env === undefined) return;
  const created = await env.createTempFile(
    { prefix: isSafePathSegment(name) ? `${name}-` : "", suffix: ".log" },
    context,
  );
  if (!created.ok) return;
  const info = await env.fileInfo(created.value, context);
  if (
    info.ok &&
    info.value.kind === "symlink" &&
    !(await env.remove(created.value, { force: true }, context)).ok
  )
    return;
  return (await env.writeFile(created.value, value, context)).ok ? created.value : undefined;
}

export function ending<Result extends ToolExecutionResult>(result: Result): Result {
  return { ...result, control: { terminate: true } };
}

export function endingWith(each: AgentTool, line: (id: string) => string | Promise<string>): AgentTool {
  return {
    ...each,
    execute: async (args, api, context) => {
      try {
        const result = await each.execute(args, api, context);
        if (result.kind !== undefined || result.control?.terminate === true) return result;
        const note = await line(api.callId);
        if (note === "") return result;
        const output = result.output ?? [{ type: "text" as const, text: api.retainedOutput().text }];
        return { ...result, output: [...output, { type: "text", text: note }] };
      } catch (error) {
        const note = await line(api.callId);
        throw new Error(note === "" ? errorMessage(error) : `${errorMessage(error)}\n\n${note}`, {
          cause: error,
        });
      }
    },
  };
}

export function sendMessage<const Target extends string>(options: {
  readonly recipients: readonly [Target, ...Target[]];
  readonly description: string;
  readonly deliver: (to: Target, message: string) => void | Promise<void>;
  readonly finish?: boolean;
}): AgentTool {
  const { recipients, deliver } = options;
  return tool({
    name: "send_message",
    description: options.description,
    parameters: Type.Object({
      to: Type.Optional(
        Type.Union(
          recipients.map((name) => Type.Literal(name)),
          { default: recipients[0] },
        ),
      ),
      message: Type.String({ pattern: "\\S" }),
    }),
    execute: async ({ to = recipients[0], message }) => {
      await deliver(to, message.trim());
      const result = text("Message submitted.");
      return options.finish === true ? ending(result) : result;
    },
  });
}

const TAVILY_URL = "https://api.tavily.com/search";
const SEARCH_TIMEOUT_MS = 20_000;
const MAX_SEARCH_RESULT_BYTES = 8000;
const MAX_SEARCH_SNIPPET_BYTES = 1000;

const WEB_SEARCH_PARAMETERS = Type.Object({
  query: Type.String({ description: "Search query." }),
  max_results: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 10, description: "Number of results to return (default 5)." }),
  ),
  search_depth: Type.Optional(
    Type.Union([Type.Literal("basic"), Type.Literal("advanced")], {
      description: "Search depth (default basic).",
    }),
  ),
  topic: Type.Optional(
    Type.Union([Type.Literal("general"), Type.Literal("news")], {
      description: "Search topic (default general).",
    }),
  ),
});

const searchFailure = (message: string) => ({ ...text(message), isError: true });

function webSearchTool(
  apiKey: string,
  endpoint = TAVILY_URL,
  excludeDomains: readonly string[] = [],
): AgentTool {
  return tool({
    name: "web_search",
    description:
      "Search the public web for domain documentation, libraries, algorithms, or standards via Tavily.",
    parameters: WEB_SEARCH_PARAMETERS,
    execute: async ({ query, max_results = 5, search_depth = "basic", topic = "general" }, _api, context) => {
      const cleaned = query.trim();
      if (cleaned === "") return searchFailure("web_search: query must be non-empty.");
      try {
        const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: capturedJsonStringify({
            query: cleaned,
            max_results,
            search_depth,
            topic,
            include_answer: false,
            ...(excludeDomains.length > 0 ? { exclude_domains: excludeDomains } : {}),
          }),
          signal:
            context.abortSignal === undefined ? timeout : AbortSignal.any([timeout, context.abortSignal]),
        });
        const body = await response.text();
        if (!response.ok)
          return searchFailure(`web_search failed (HTTP ${String(response.status)}): ${body.slice(0, 200)}`);
        const items = asRecord(capturedJsonParse(body))?.results;
        if (!Array.isArray(items)) return searchFailure("web_search: invalid results.");
        if (items.length === 0) return text(`web_search: no results for "${cleaned}".`);
        const formatted = items.flatMap((entry, index) => {
          const item = asRecord(entry);
          if (item === null) return [];
          const [title, url] = [textOf(item.title).trim(), textOf(item.url).trim()];
          const content = isString(item.content)
            ? boundText(item.content.replaceAll(/\s+/gu, " ").trim(), MAX_SEARCH_SNIPPET_BYTES, "head").text
            : "";
          return [title, url, content].some(hasText)
            ? [`${String(index + 1)}. ${title}\n   ${url}\n   ${content}`]
            : [];
        });
        return formatted.length === 0
          ? searchFailure("web_search: invalid results.")
          : text(boundText(formatted.join("\n\n"), MAX_SEARCH_RESULT_BYTES, "head").text);
      } catch (error) {
        return searchFailure(`web_search error: ${errorMessage(error)}`);
      }
    },
  });
}

export function tavilySearchTools(
  provider: string,
  enabled = false,
  excludeDomains: readonly string[] = [],
  endpoint = TAVILY_URL,
): AgentTool[] {
  if (!enabled || !usesExternalWebSearch(provider)) return [];
  const apiKey = runtimeProcess.env.TAVILY_API_KEY?.trim();
  if (!hasText(apiKey)) {
    throw new Error("--external-web-search requires TAVILY_API_KEY in the environment");
  }
  return [webSearchTool(apiKey, endpoint, excludeDomains)];
}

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
  if (other.length > 0)
    throw new Error(
      `a solve serves pi's coding tools as presets (${CODING_TOOLS.join(", ")}), not ${other.join(", ")}`,
    );
  return CODING_TOOLS.filter((name) => presets.includes(name));
}

function assembleCodingTools(
  bash: AgentTool,
  selected: readonly CodingTool[],
  programs: readonly ProgramTool[],
): AgentTool[] {
  const wanted = new Set<string>(selected);
  return [
    ...[createReadTool({ images }), bash, createEditTool(), createWriteTool()].filter((each) =>
      wanted.has(each.name),
    ),
    ...programs.map((program) => ({
      ...bash,
      ...program,
      execute: (args: JsonObject, api: ToolExecutionApi, context: Context) =>
        bash.execute(
          { command: `"$ANA_TOOLCHAIN/bin/${program.name}" ${shellQuote(capturedJsonStringify(args))}` },
          api,
          context,
        ),
    })),
  ];
}

function extractOptions({ name, description, parameters }: ProgramTool) {
  const schema = asRecord(parameters) ?? {};
  const fields = Object.entries(asRecord(schema.properties) ?? {});
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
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

export const directCodingTools = (
  selected: readonly CodingTool[],
  commandPrefix?: string,
  programs: readonly ProgramTool[] = [],
): AgentTool[] =>
  assembleCodingTools(
    createBashTool(commandPrefix === undefined ? {} : { commandPrefix }),
    selected,
    programs,
  );

const timeoutClause = (
  asked: number,
  seconds: number,
  { shellDefaultSeconds, shellMaxSeconds }: CommandSandbox["limits"],
): string =>
  seconds < shellMaxSeconds
    ? `\n\nThe host allows ${String(shellMaxSeconds)} s for one command, and ${String(shellDefaultSeconds)} s when you pass none, so there is more time to ask for.`
    : asked > shellMaxSeconds
      ? `\n\nYour ${String(asked)} s is above the ${String(shellMaxSeconds)} s the host allows one command, so it ran as ${String(seconds)} s, the most there is.`
      : `\n\nThat is the whole ${String(shellMaxSeconds)} s the host allows one command.`;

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
