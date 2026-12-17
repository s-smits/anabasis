import { ExecutionError, FileError, LineScanner } from "@earendil-works/pi-durable/env";
import type {
  BinaryReader,
  DirReader,
  ExecutionEnv,
  ExecutionErrorCode,
  FileErrorCode,
  FileInfo,
  Result,
  ShellExecOptions,
  ShellExecResult,
  ShellOutputSkip,
  TextLine,
  TextLineReader,
} from "@earendil-works/pi-durable/env";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "../meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "../meta/json-runtime.ts";
import { isString } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { dirname, join, resolve } from "../meta/path.ts";
import { capturedExecPath, capturedSpawn } from "../meta/process.ts";
import { asError } from "../meta/runtime-values.ts";
import { terminateAndReapProcessGroupId } from "../meta/subprocess.ts";
import { commandIsolationPolicy, isolatedArgv, shellQuote, toolTreeEnv } from "../sandbox/isolation.ts";
import { type CommandSandbox, heldSeconds, runSandboxed } from "./command.ts";

type Context = Parameters<ExecutionEnv["exists"]>[1];
type Wire<T> = Result<T, { code: string; message: string; spillPath?: string }>;
type Frame<T> = { text: string; stream: "stdout" | "stderr"; skipped?: ShellOutputSkip } | { done: Wire<T> };
interface Snapshot {
  info: FileInfo;
  bytes: string;
}

const MAX_BYTES = 16 * 1024 * 1024;
const FILE_CODES = [
  "aborted",
  "not_found",
  "permission_denied",
  "not_directory",
  "is_directory",
  "invalid",
  "not_supported",
] as const satisfies readonly FileErrorCode[];
const EXEC_CODES = [
  "aborted",
  "timeout",
  "shell_unavailable",
  "spawn_error",
  "callback_error",
] as const satisfies readonly ExecutionErrorCode[];
const QUEUES = new WeakMap<CommandSandbox, Promise<void>>();
const ENV_FILES = ["decode.js", "index.js", "line-scan.js", "node-watch.js", "node.js"];
const WORKER_SCRIPT = "worker.mjs";
let envSources: readonly (readonly [string, string])[] | undefined;

const WORKER = String.raw`
import { readFileSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { NodeExecutionEnv } from "./node.js";
const send = (frame) => {
  const data = Buffer.from(JSON.stringify(frame) + "\n");
  for (let offset = 0; offset < data.length;) offset += writeSync(1, data, offset, data.length - offset);
};
const formatDone = (result) => {
  if (result.ok) return result;
  const { code, message, spillPath } = result.error ?? {};
  return { ok: false, error: { code: code ?? "unknown", message: String(message), ...(spillPath ? { spillPath } : {}) } };
};
const tooLarge = { ok: false, error: { code: "invalid", message: "File exceeds the 16 MiB read bound; read parts with exec" } };
async function runFileOp(env, { op, args, content, max }) {
  const context = {};
  if (op === "snapshot") {
    const opened = await env.openBinaryReader(args[0], args[1], context);
    if (!opened.ok) return opened;
    try {
      const info = await opened.value.info(context);
      if (!info.ok) return info;
      if (info.value.size > max) return tooLarge;
      const bytes = await opened.value.read(0, info.value.size, context);
      return bytes.ok ? { ok: true, value: { info: info.value, bytes: Buffer.from(bytes.value).toString("base64") } } : bytes;
    } finally {
      await opened.value.close(context);
    }
  }
  if (op === "lines" || op === "readTextFile" || op === "readTextLines") {
    const probe = await env.openBinaryReader(args[0], undefined, context);
    if (!probe.ok) return probe;
    await probe.value.close(context);
    if (op !== "lines") return env[op](...args, context);
    const opened = await env.openTextLineReader(args[0], context);
    if (!opened.ok) return opened;
    try {
      const value = [];
      for (let size = 0; size <= max;) {
        const line = await opened.value.readLine(context);
        if (!line.ok) return line;
        if (line.value === undefined) return { ok: true, value };
        value.push(line.value);
        size += line.value.text.length;
      }
      return tooLarge;
    } finally {
      await opened.value.close(context);
    }
  }
  if (op === "createTempDir") {
    return env.createTempDir(args[0] ?? undefined, context);
  }
  if (op === "writeFile" || op === "appendFile") {
    return env[op](args[0], Buffer.from(content ?? "", "base64"), context);
  }
  return env[op](...args, context);
}
if (process.argv[2] === "--exec") {
  const { args, cwd, envScript } = JSON.parse(readFileSync("request", "utf8"));
  const shellEnv = envScript ? { ...process.env, BASH_ENV: envScript } : undefined;
  const env = new NodeExecutionEnv({ cwd, shellPath: "/bin/bash", ...(shellEnv ? { shellEnv } : {}) });
  const result = await env
    .exec(args[0], { ...args[1], onOutput: (text, _context, info) => send({ text, ...info }) }, {})
    .catch((error) => ({ ok: false, error }));
  send({ done: formatDone(result) });
} else {
  const env = new NodeExecutionEnv({ cwd: process.cwd(), shellPath: "/bin/bash" });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line === "") continue;
    const req = JSON.parse(line);
    env.cwd = req.cwd;
    const result = await runFileOp(env, req).catch((error) => ({ ok: false, error }));
    send({ done: formatDone(result) });
  }
}
`;

interface LiveWorker {
  readonly send: (line: string) => Promise<void>;
  readonly nextLine: () => Promise<string | null>;
  readonly close: () => Promise<void>;
}

function stageWorkerDir(sandbox: CommandSandbox): string {
  const dir = join(sandbox.dirs.staged, "env-worker");
  const script = join(dir, WORKER_SCRIPT);
  if (existsSync(script)) return script;
  if (envSources === undefined) {
    const src = dirname(Bun.fileURLToPath(import.meta.resolve("@earendil-works/pi-durable/env")));
    envSources = ENV_FILES.map((name) => [name, readFileSync(join(src, name), "utf8")] as const);
  }
  mkdirSync(dir, { recursive: true });
  for (const [name, source] of envSources) writeFileSync(join(dir, name), source);
  writeFileSync(script, WORKER);
  return script;
}

function startFileWorker(sandbox: CommandSandbox, onExit?: () => void): LiveWorker {
  const { dirs } = sandbox;
  for (const dir of [dirs.home, dirs.temp, dirs.staged, dirs.host]) mkdirSync(dir, { recursive: true });
  const script = stageWorkerDir(sandbox);
  const basePolicy = commandIsolationPolicy(sandbox.base, {
    ...dirs,
    toolTree: sandbox.toolTree,
    toolBuild: sandbox.toolBuild ?? null,
  });
  const policy = {
    ...basePolicy,
    environment: { ...basePolicy.environment, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
  };
  const argv = isolatedArgv(policy, join(dirs.host, "env-file.sb"), [
    capturedExecPath,
    "--no-env-file",
    script,
  ]);
  const proc = capturedSpawn(argv, {
    cwd: dirs.home,
    env: policy.environment,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    detached: true,
  });
  let closed = false;
  proc.exited.then(
    () => {
      if (!closed) onExit?.();
    },
    () => undefined,
  );
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffered = "";
  const nextLine = async (): Promise<string | null> => {
    for (;;) {
      const nl = buffered.indexOf("\n");
      if (nl !== -1) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        return line;
      }
      const chunk = await reader.read();
      if (chunk.done) return null;
      buffered += decoder.decode(chunk.value, { stream: true });
      if (buffered.length > MAX_BYTES * 2) throw new Error("A worker frame exceeds the transport bound");
    }
  };
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await Promise.resolve(proc.stdin.end()).catch(() => undefined);
    await reader.cancel().catch(() => undefined);
    await terminateAndReapProcessGroupId(proc.pid).catch(() => undefined);
    await proc.exited.catch(() => undefined);
  };
  const send = async (line: string): Promise<void> => {
    await Promise.resolve(proc.stdin.write(line));
    await proc.stdin.flush();
  };
  return { send, nextLine, close };
}

class SandboxedEnv implements ExecutionEnv {
  readonly id: string;
  cwd: string;
  private readonly sandbox: CommandSandbox;
  private readonly lifetime = new AbortController();
  private worker: LiveWorker | null = null;

  constructor(sandbox: CommandSandbox) {
    this.sandbox = sandbox;
    this.cwd = sandbox.dirs.home;
    this.id = `sandbox:${sandbox.base.policyHash}:${sandbox.dirs.root}`;
  }

  private expandRoot(head: string): string | undefined {
    const { dirs, toolTree, toolBuild } = this.sandbox;
    switch (head) {
      case "~":
      case "$HOME":
      case "${HOME}":
        return dirs.home;
      case "$TMPDIR":
      case "${TMPDIR}":
        return dirs.temp;
      case "$ANA_TOOLCHAIN":
      case "${ANA_TOOLCHAIN}":
        return toolTree ?? undefined;
      case "$ANA_TOOLCHAIN_BUILD":
      case "${ANA_TOOLCHAIN_BUILD}":
        return toolBuild ?? undefined;
      case "$ANA_HARNESS_DOCS":
      case "${ANA_HARNESS_DOCS}":
        return toolTree === null ? undefined : join(toolTree, "docs");
      default:
        return undefined;
    }
  }

  private path(path: string): string {
    const slash = path.indexOf("/");
    const root = this.expandRoot(slash === -1 ? path : path.slice(0, slash));
    const expanded = root === undefined ? path : slash === -1 ? root : join(root, path.slice(slash + 1));
    return resolve(this.cwd, expanded);
  }

  private async serial<T>(work: () => Promise<T>): Promise<T> {
    const next = (QUEUES.get(this.sandbox) ?? Promise.resolve()).then(work);
    QUEUES.set(
      this.sandbox,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return await next;
  }

  private signal(context: Context): AbortSignal {
    return context.abortSignal === undefined
      ? this.lifetime.signal
      : AbortSignal.any([context.abortSignal, this.lifetime.signal]);
  }

  private aborted(context: Context, path?: string): Result<never, FileError> | undefined {
    return this.signal(context).aborted
      ? { ok: false, error: new FileError("aborted", "aborted", path) }
      : undefined;
  }

  private async dropWorker(): Promise<void> {
    const current = this.worker;
    this.worker = null;
    if (current !== null) await current.close();
  }

  private async callFile<T>(
    op: string,
    args: unknown[],
    context: Context,
    content?: string | Uint8Array,
  ): Promise<Wire<T>> {
    const signal = this.signal(context);
    return await this.serial<Wire<T>>(async () => {
      if (signal.aborted) return { ok: false, error: { code: "aborted", message: "aborted" } };
      const hadWorker = this.worker !== null;
      const openWorker = () => {
        const created = startFileWorker(this.sandbox, () => {
          if (this.worker === created) this.worker = null;
        });
        this.worker = created;
        return created;
      };
      const encoded =
        content === undefined
          ? undefined
          : Buffer.from(isString(content) ? Buffer.from(content, "utf8") : content).toString("base64");
      const payload = {
        op,
        args,
        cwd: this.cwd,
        max: MAX_BYTES,
        ...keyIfDefined("content", encoded),
      };
      const wire = `${capturedJsonStringify(payload)}\n`;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const active = this.worker ?? openWorker();
        const stopped = Promise.withResolvers<never>();
        const onAbort = () => stopped.reject(new Error("aborted"));
        const ms = Math.max(30_000, this.sandbox.limits.shellDefaultSeconds * 1000);
        const timer = setTimeout(
          () => stopped.reject(new Error(`timeout:${String(Math.round(ms / 1000))}`)),
          ms,
        );
        signal.addEventListener("abort", onAbort, { once: true });
        let sent = false;
        try {
          const line = await Promise.race([
            (async () => {
              await active.send(wire);
              sent = true;
              return await active.nextLine();
            })(),
            stopped.promise,
          ]);
          if (line === null) throw new Error("The worker ended without a result");
          const frame = parseJsonAs<Frame<T>>(line);
          if (!("done" in frame)) throw new Error("The worker sent an unexpected frame");
          if (this.sandbox.dirs.overlay !== undefined) await this.dropWorker();
          return frame.done;
        } catch (error) {
          await this.dropWorker();
          const cause = asError(error);
          const deadIdle =
            attempt === 0 &&
            hadWorker &&
            !signal.aborted &&
            (!sent || (op !== "appendFile" && cause.message === "The worker ended without a result"));
          if (deadIdle) continue;
          return { ok: false, error: { code: codeOf(cause, signal), message: cause.message } };
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
        }
      }
      return { ok: false, error: { code: "unknown", message: "The worker ended without a result" } };
    });
  }

  private async callExec(
    args: unknown[],
    context: Context,
    extra: {
      bound: number;
      onText: (frame: Extract<Frame<ShellExecResult>, { text: string }>) => void;
    },
  ): Promise<Wire<ShellExecResult>> {
    const signal = this.signal(context);
    return await this.serial<Wire<ShellExecResult>>(async () => {
      if (signal.aborted) return { ok: false, error: { code: "aborted", message: "aborted" } };
      const script = stageWorkerDir(this.sandbox);
      const bounded = new AbortController();
      let pending = "";
      let done: Wire<ShellExecResult> | undefined;
      let failure: Error | undefined;
      try {
        await runSandboxed(
          this.sandbox,
          `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 ${shellQuote(capturedExecPath)} --no-env-file ${shellQuote(script)} --exec`,
          {
            signal: AbortSignal.any([signal, bounded.signal]),
            bound: extra.bound,
            envScript: false,
            stage: (into) => {
              writeFileSync(
                join(into, "request"),
                capturedJsonStringify({
                  args,
                  cwd: this.cwd,
                  ...keyIfDefined(
                    "envScript",
                    toolTreeEnv(this.sandbox.toolTree, this.sandbox.dirs.overlay?.lower),
                  ),
                }),
              );
            },
            onData: (data, stream) => {
              if (bounded.signal.aborted || stream === "stderr") return;
              pending += data.toString("utf8");
              try {
                for (let end = pending.indexOf("\n"); end !== -1; end = pending.indexOf("\n")) {
                  const frame = parseJsonAs<Frame<ShellExecResult>>(pending.slice(0, end));
                  pending = pending.slice(end + 1);
                  if ("done" in frame) done = frame.done;
                  else extra.onText(frame);
                }
                if (pending.length > MAX_BYTES * 2) {
                  throw new Error("A worker frame exceeds the transport bound");
                }
              } catch (error) {
                failure = asError(error);
                bounded.abort();
              }
            },
          },
        );
      } catch (error) {
        failure ??= asError(error);
      }
      if (done !== undefined && failure === undefined) return done;
      const cause = failure ?? new Error("The worker ended without a result");
      return { ok: false, error: { code: codeOf(cause, signal), message: cause.message } };
    });
  }

  private async file<T>(
    op: string,
    path: string,
    args: unknown[],
    context: Context,
    content?: string | Uint8Array,
  ): Promise<Result<T, FileError>> {
    const absolute = this.path(path);
    const result = await this.callFile<T>(op, [absolute, ...args], context, content);
    return result.ok ? result : { ok: false, error: fileError(result.error, absolute) };
  }

  private async snapshot(
    path: string,
    options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<{ info: FileInfo; bytes: Buffer }, FileError>> {
    const result = await this.file<Snapshot>("snapshot", path, [{ noFollow: options?.noFollow }], context);
    return result.ok
      ? { ok: true, value: { info: result.value.info, bytes: Buffer.from(result.value.bytes, "base64") } }
      : result;
  }

  async absolutePath(path: string, context: Context): Promise<Result<string, FileError>> {
    return this.aborted(context) ?? { ok: true, value: this.path(path) };
  }

  async joinPath(parts: string[], context: Context): Promise<Result<string, FileError>> {
    return this.aborted(context) ?? { ok: true, value: join(...parts) };
  }

  async readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
    const result = await this.snapshot(path, undefined, context);
    return result.ok ? { ok: true, value: result.value.bytes } : result;
  }

  async readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
    const result = await this.readBinaryFile(path, context);
    return result.ok
      ? { ok: true, value: new TextDecoder("utf-8", { ignoreBOM: true }).decode(result.value) }
      : result;
  }

  async openBinaryReader(
    path: string,
    options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    const result = await this.snapshot(path, options, context);
    if (!result.ok) return result;
    const { info, bytes } = result.value;
    let closed = false;
    const failure = (ctx: Context): Result<never, FileError> | undefined =>
      closed
        ? { ok: false, error: new FileError("invalid", "Reader is closed", path) }
        : this.aborted(ctx, path);
    return {
      ok: true,
      value: {
        info: async (ctx) => failure(ctx) ?? { ok: true, value: info },
        read: async (offset, length, ctx) =>
          failure(ctx) ??
          (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0
            ? { ok: false, error: new FileError("invalid", "Invalid offset or length", path) }
            : { ok: true, value: Uint8Array.from(bytes.subarray(offset, offset + length)) }),
        scanLines: async (range, ctx) => {
          const refused = failure(ctx);
          if (refused !== undefined) return refused;
          try {
            const scanner = new LineScanner(range.startLine, range.endLine);
            scanner.push(bytes);
            return { ok: true, value: scanner.finish() };
          } catch (cause) {
            return { ok: false, error: new FileError("invalid", "Invalid line range", path, asError(cause)) };
          }
        },
        close: async () => {
          closed = true;
        },
      },
    };
  }

  async openTextLineReader(path: string, context: Context): Promise<Result<TextLineReader, FileError>> {
    const result = await this.file<TextLine[]>("lines", path, [], context);
    if (!result.ok) return result;
    const lines = result.value;
    let index = 0;
    let closed = false;
    return {
      ok: true,
      value: {
        readLine: async (ctx) => {
          const aborted = this.aborted(ctx, path);
          if (aborted !== undefined) return aborted;
          if (closed) return { ok: false, error: new FileError("invalid", "Reader is closed", path) };
          const value = lines[index];
          index += 1;
          return { ok: true, value };
        },
        close: async () => {
          closed = true;
        },
      },
    };
  }

  async readTextLines(
    path: string,
    options: { maxLines?: number } | undefined,
    context: Context,
  ): Promise<Result<string[], FileError>> {
    return await this.file("readTextLines", path, [options ?? {}], context);
  }

  async writeFile(
    path: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    return await this.file("writeFile", path, [], context, content);
  }

  async appendFile(
    path: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    return await this.file("appendFile", path, [], context, content);
  }

  async truncateFile(path: string, size: number, context: Context): Promise<Result<void, FileError>> {
    return await this.file("truncateFile", path, [size], context);
  }

  async flushFile(path: string, context: Context): Promise<Result<void, FileError>> {
    return await this.file("flushFile", path, [], context);
  }

  async flushDir(path: string, context: Context): Promise<Result<void, FileError>> {
    return await this.file("flushDir", path, [], context);
  }

  async renameFile(
    sourcePath: string,
    destinationPath: string,
    context: Context,
  ): Promise<Result<void, FileError>> {
    return await this.file("renameFile", sourcePath, [this.path(destinationPath)], context);
  }

  async fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
    return await this.file("fileInfo", path, [], context);
  }

  async listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    return await this.file("listDir", path, [], context);
  }

  async openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
    const listed = await this.listDir(path, context);
    if (!listed.ok) return listed;
    const names = listed.value.map((entry) => entry.name);
    let index = 0;
    let closed = false;
    return {
      ok: true,
      value: {
        next: async (maxEntries, ctx) => {
          const refused = this.aborted(ctx, path);
          if (refused !== undefined) return refused;
          if (closed || !Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
            return { ok: false, error: new FileError("invalid", "Closed reader or invalid page size", path) };
          }
          if (index >= names.length) return { ok: true, value: { entries: [], done: true } };
          const now = await this.listDir(path, ctx);
          if (!now.ok) return now;
          const present = new Map(now.value.map((entry) => [entry.name, entry]));
          const entries: FileInfo[] = [];
          for (; index < names.length && entries.length < maxEntries; index++) {
            const entry = present.get(names[index] ?? "");
            if (entry !== undefined) entries.push(entry);
          }
          return { ok: true, value: { entries, done: index >= names.length } };
        },
        close: async () => {
          closed = true;
        },
      },
    };
  }

  async watch(): ReturnType<ExecutionEnv["watch"]> {
    return {
      ok: false,
      error: new FileError("not_supported", "The command sandbox has no persistent watcher"),
    };
  }

  async canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
    return await this.file("canonicalPath", path, [], context);
  }

  async exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
    return await this.file("exists", path, [], context);
  }

  async createDir(
    path: string,
    options: { recursive?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    return await this.file("createDir", path, [options ?? {}], context);
  }

  async remove(
    path: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    return await this.file("remove", path, [options ?? {}], context);
  }

  private async temp(op: string, args: unknown[], context: Context): Promise<Result<string, FileError>> {
    const result = await this.callFile<string>(op, args, context);
    return result.ok ? result : { ok: false, error: fileError(result.error) };
  }

  async createTempDir(prefix: string | undefined, context: Context): Promise<Result<string, FileError>> {
    return await this.temp("createTempDir", [prefix ?? null], context);
  }

  async createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    return await this.temp("createTempFile", [options ?? {}], context);
  }

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const { onOutput, ...rest } = options ?? {};
    const asked = Math.min(
      rest.timeout ?? this.sandbox.limits.shellDefaultSeconds,
      this.sandbox.limits.shellMaxSeconds,
    );
    const timeout = Math.min(asked, heldSeconds(asked, this.sandbox).seconds);
    let callbackError: Error | undefined;
    const outer = new AbortController();
    const result = await this.callExec(
      [
        isString(command) ? command : [...command],
        { ...rest, cwd: this.path(rest.cwd ?? this.cwd), timeout },
      ],
      { ...context, abortSignal: AbortSignal.any([this.signal(context), outer.signal]) },
      {
        bound: timeout + 10,
        onText: ({ text, ...info }) => {
          if (callbackError !== undefined) return;
          try {
            onOutput?.(text, context, info);
          } catch (error) {
            callbackError = asError(error);
            outer.abort();
          }
        },
      },
    );
    if (callbackError !== undefined) {
      return { ok: false, error: new ExecutionError("callback_error", callbackError.message, callbackError) };
    }
    if (result.ok) return result;
    const code = EXEC_CODES.find((known) => known === result.error.code) ?? "unknown";
    const failure = new ExecutionError(code, result.error.message);
    if (result.error.spillPath !== undefined) failure.spillPath = result.error.spillPath;
    return { ok: false, error: failure };
  }

  async cleanup(): Promise<void> {
    this.lifetime.abort();
    await this.dropWorker();
    await QUEUES.get(this.sandbox);
  }
}

export function sandboxedEnv(sandbox: CommandSandbox): ExecutionEnv {
  return new SandboxedEnv(sandbox);
}

function codeOf(cause: Error, signal: AbortSignal): "aborted" | "timeout" | "unknown" {
  if (signal.aborted) return "aborted";
  return cause.message.startsWith("timeout:") ? "timeout" : "unknown";
}

function fileError(error: { code: string; message: string }, path?: string): FileError {
  return new FileError(FILE_CODES.find((known) => known === error.code) ?? "unknown", error.message, path);
}
