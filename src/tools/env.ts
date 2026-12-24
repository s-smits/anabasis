import {
  type BinaryReader,
  type DirReader,
  type ExecutionEnv,
  ExecutionError,
  type ExecutionErrorCode,
  FileError,
  type FileErrorCode,
  type FileInfo,
  LineScanner,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type ShellOutputSkip,
} from "@earendil-works/pi-durable/env";
import { copyFileSync, mkdirSync, writeFileSync } from "../meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "../meta/json-runtime.ts";
import { isString, keyIfDefined } from "../meta/json-shape.ts";
import { dirname, join, resolve } from "../meta/path.ts";
import { asError, capturedExecPath, capturedSpawn } from "../meta/process.ts";
import {
  createLineReader,
  lineBuffer,
  raceTimed,
  terminateAndReapProcessGroupId,
} from "../meta/subprocess.ts";
import { commandIsolationPolicy, isolatedArgv, shellQuote, toolTreeEnv } from "../sandbox/isolation.ts";
import { type CommandSandbox, heldSeconds, makeSolveDirs, runSandboxed } from "./command.ts";

type Context = Parameters<ExecutionEnv["exists"]>[1];
type Wire<T> = Result<T, { code: string; message: string; spillPath?: string }>;
type Frame<T> = { text: string; stream: "stdout" | "stderr"; skipped?: ShellOutputSkip } | { done: Wire<T> };
interface Snapshot {
  info: FileInfo;
  bytes: string;
}

const MAX_BYTES = 16 * 1024 * 1024;
const FRAME = { maxBytes: 2 * MAX_BYTES, overflow: "A worker frame exceeds the transport bound" };
const EXEC_GRACE_SECONDS = 10;
const NO_RESULT = "The worker ended without a result";
const UTF8_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });
const wireErr = (code: string, message: string): Wire<never> => ({ ok: false, error: { code, message } });
const FILE_CODES: readonly FileErrorCode[] = [
  "aborted",
  "not_found",
  "permission_denied",
  "not_directory",
  "is_directory",
  "invalid",
  "not_supported",
];
const EXEC_CODES: readonly ExecutionErrorCode[] = [
  "aborted",
  "timeout",
  "shell_unavailable",
  "spawn_error",
  "callback_error",
];
const QUEUES = new WeakMap<CommandSandbox, Promise<void>>();
const ENV_FILES = ["decode.js", "index.js", "line-scan.js", "node-watch.js", "node.js"];

const WORKER = String.raw`
import { readFileSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { NodeExecutionEnv } from "./node.js";
const send = (frame) => {
  const data = Buffer.from(JSON.stringify(frame) + "\n");
  for (let offset = 0; offset < data.length;) offset += writeSync(1, data, offset, data.length - offset);
};
const formatDone = (r) => r.ok ? r : { ok: false, error: { code: r.error?.code ?? "unknown", message: String(r.error?.message), ...(r.error?.spillPath ? { spillPath: r.error.spillPath } : {}) } };
const tooLarge = { ok: false, error: { code: "invalid", message: "File exceeds the 16 MiB read bound; read parts with exec" } };
async function runFileOp(env, { op, args, content, max }) {
  const ctx = {};
  if (op === "snapshot") {
    const opened = await env.openBinaryReader(args[0], args[1], ctx);
    if (!opened.ok) return opened;
    try {
      const info = await opened.value.info(ctx);
      if (!info.ok) return info;
      if (info.value.size > max) return tooLarge;
      const bytes = await opened.value.read(0, info.value.size, ctx);
      return bytes.ok ? { ok: true, value: { info: info.value, bytes: Buffer.from(bytes.value).toString("base64") } } : bytes;
    } finally { await opened.value.close(ctx); }
  }
  if (op === "readTextLines") {
    const probe = await env.openBinaryReader(args[0], undefined, ctx);
    if (!probe.ok) return probe;
    await probe.value.close(ctx);
    return env.readTextLines(...args, ctx);
  }
  if (op === "writeFile" || op === "appendFile") return env[op](args[0], Buffer.from(content ?? "", "base64"), ctx);
  return env[op](...args.map((arg) => arg ?? undefined), ctx);
}
if (process.argv[2] === "--exec") {
  const { args, cwd, envScript } = JSON.parse(readFileSync("request", "utf8"));
  const env = new NodeExecutionEnv({ cwd, shellPath: "/bin/bash", ...(envScript ? { shellEnv: { ...process.env, BASH_ENV: envScript } } : {}) });
  const result = await env.exec(args[0], { ...args[1], onOutput: (text, _c, info) => send({ text, ...info }) }, {}).catch((error) => ({ ok: false, error }));
  send({ done: formatDone(result) });
} else {
  const env = new NodeExecutionEnv({ cwd: process.cwd(), shellPath: "/bin/bash" });
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (line === "") continue;
    const req = JSON.parse(line);
    env.cwd = req.cwd;
    send({ done: formatDone(await runFileOp(env, req).catch((error) => ({ ok: false, error }))) });
  }
}
`;

type FileWorker = ReturnType<typeof startFileWorker>;

const unsupported = (detail: string): Promise<Result<never, FileError>> =>
  Promise.resolve({ ok: false, error: new FileError("not_supported", detail) });
const codeOf = (cause: Error, signal: AbortSignal): "aborted" | "timeout" | "unknown" =>
  signal.aborted ? "aborted" : cause.message.startsWith("timeout:") ? "timeout" : "unknown";
const fileError = (error: { code: string; message: string }, path?: string): FileError =>
  new FileError(FILE_CODES.find((known) => known === error.code) ?? "unknown", error.message, path);

function stageWorker(sandbox: CommandSandbox): string {
  const dir = join(sandbox.dirs.staged, "env-worker");
  const src = dirname(Bun.fileURLToPath(import.meta.resolve("@earendil-works/pi-durable/env")));
  mkdirSync(dir, { recursive: true });
  for (const name of ENV_FILES) copyFileSync(join(src, name), join(dir, name));
  const script = join(dir, "worker.mjs");
  writeFileSync(script, WORKER);
  return script;
}

function startFileWorker(sandbox: CommandSandbox, script: string) {
  const { dirs } = sandbox;
  makeSolveDirs(dirs);
  const basePolicy = commandIsolationPolicy(sandbox.base, {
    ...dirs,
    toolTree: sandbox.toolTree,
    toolBuild: sandbox.toolBuild ?? null,
    toolBuildWrite: null,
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
  const { nextLine } = createLineReader(proc.stdout, FRAME);
  return {
    ended: () => proc.killed,
    ask: async (line: string, wait: Parameters<typeof raceTimed>[1]) => {
      await raceTimed(Promise.resolve(proc.stdin.write(line)), wait);
      await raceTimed(Promise.resolve(proc.stdin.flush()), wait);
      return await nextLine(wait);
    },
    close: async () => {
      await terminateAndReapProcessGroupId(proc.pid);
      await proc.exited;
    },
  };
}

class SandboxedEnv implements ExecutionEnv {
  readonly id: string;
  cwd: string;
  private readonly sandbox: CommandSandbox;
  private readonly lifetime = new AbortController();
  private readonly script: string;
  private worker: FileWorker | null = null;

  constructor(sandbox: CommandSandbox) {
    this.sandbox = sandbox;
    this.script = stageWorker(sandbox);
    this.cwd = sandbox.dirs.home;
    this.id = `sandbox:${sandbox.base.policyHash}:${sandbox.dirs.root}`;
  }

  private expandRoot(head: string): string | undefined {
    const { dirs, toolTree, toolBuild } = this.sandbox;
    const roots: readonly (readonly [string, string | null | undefined])[] = [
      ["HOME", dirs.home],
      ["TMPDIR", dirs.temp],
      ["ANA_TOOLCHAIN", toolTree],
      ["ANA_TOOLCHAIN_BUILD", toolBuild],
      ["ANA_HARNESS_DOCS", toolTree !== null ? join(toolTree, "docs") : undefined],
    ];
    const named = roots.find(([name]) => head === `$${name}` || head === `\${${name}}`);
    return head === "~" ? dirs.home : (named?.[1] ?? undefined);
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
    await current?.close();
  }

  private async callFile<T>(
    op: string,
    args: unknown[],
    context: Context,
    content?: string | Uint8Array,
  ): Promise<Wire<T>> {
    const signal = this.signal(context);
    return await this.serial<Wire<T>>(async () => {
      if (signal.aborted) return wireErr("aborted", "aborted");
      if (this.worker?.ended() !== false) this.worker = startFileWorker(this.sandbox, this.script);
      const encoded = content === undefined ? undefined : Buffer.from(content).toString("base64");
      const payload = { op, args, cwd: this.cwd, max: MAX_BYTES, ...keyIfDefined("content", encoded) };
      const seconds = Math.max(30, this.sandbox.limits.shellDefaultSeconds);
      try {
        const line = await this.worker.ask(`${capturedJsonStringify(payload)}\n`, {
          ms: seconds * 1000,
          signal,
          onAbort: "aborted",
          onTimeout: `timeout:${String(seconds)}`,
        });
        if (line === null) throw new Error(NO_RESULT);
        return parseJsonAs<{ done: Wire<T> }>(line).done;
      } catch (error) {
        await this.dropWorker();
        const cause = asError(error);
        return wireErr(codeOf(cause, signal), cause.message);
      }
    });
  }

  private async callExec(
    args: unknown[],
    context: Context,
    extra: { bound: number; onText: (frame: Extract<Frame<ShellExecResult>, { text: string }>) => void },
  ): Promise<Wire<ShellExecResult>> {
    const signal = this.signal(context);
    return await this.serial<Wire<ShellExecResult>>(async () => {
      if (this.sandbox.dirs.overlay !== undefined) await this.dropWorker();
      const bounded = new AbortController();
      const lines = lineBuffer(FRAME);
      let done: Wire<ShellExecResult> | undefined;
      let failure: Error | undefined;
      try {
        await runSandboxed(
          this.sandbox,
          `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 ${shellQuote(capturedExecPath)} --no-env-file ${shellQuote(this.script)} --exec`,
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
              if (failure !== undefined || stream === "stderr") return;
              try {
                lines.add(data.toString("utf8"));
                for (let line = lines.next(); line !== null; line = lines.next()) {
                  const frame = parseJsonAs<Frame<ShellExecResult>>(line);
                  if ("done" in frame) done = frame.done;
                  else extra.onText(frame);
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
      const cause = failure ?? new Error(NO_RESULT);
      return wireErr(codeOf(cause, signal), cause.message);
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

  absolutePath: ExecutionEnv["absolutePath"] = async (path, ctx) =>
    this.aborted(ctx) ?? { ok: true, value: this.path(path) };
  joinPath: ExecutionEnv["joinPath"] = async (parts, ctx) =>
    this.aborted(ctx) ?? { ok: true, value: join(...parts) };
  readBinaryFile: ExecutionEnv["readBinaryFile"] = async (path, ctx) => {
    const r = await this.snapshot(path, undefined, ctx);
    return r.ok ? { ok: true, value: r.value.bytes } : r;
  };
  readTextFile: ExecutionEnv["readTextFile"] = async (path, ctx) => {
    const r = await this.readBinaryFile(path, ctx);
    return r.ok ? { ok: true, value: UTF8_DECODER.decode(r.value) } : r;
  };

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
          try {
            const scanner = new LineScanner(range.startLine, range.endLine);
            scanner.push(bytes);
            return failure(ctx) ?? { ok: true, value: scanner.finish() };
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

  openTextLineReader: ExecutionEnv["openTextLineReader"] = () =>
    unsupported("The command sandbox has no streaming text line reader");
  readTextLines: ExecutionEnv["readTextLines"] = (p, opts, ctx) => this.file("readTextLines", p, [opts], ctx);
  writeFile: ExecutionEnv["writeFile"] = (p, data, ctx) => this.file("writeFile", p, [], ctx, data);
  appendFile: ExecutionEnv["appendFile"] = (p, data, ctx) => this.file("appendFile", p, [], ctx, data);
  truncateFile: ExecutionEnv["truncateFile"] = (p, size, ctx) => this.file("truncateFile", p, [size], ctx);
  flushFile: ExecutionEnv["flushFile"] = (p, ctx) => this.file("flushFile", p, [], ctx);
  flushDir: ExecutionEnv["flushDir"] = (p, ctx) => this.file("flushDir", p, [], ctx);
  renameFile: ExecutionEnv["renameFile"] = (src, dst, ctx) =>
    this.file("renameFile", src, [this.path(dst)], ctx);
  fileInfo: ExecutionEnv["fileInfo"] = (p, ctx) => this.file("fileInfo", p, [], ctx);
  listDir: ExecutionEnv["listDir"] = (p, ctx) => this.file("listDir", p, [], ctx);
  async openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
    const listed = await this.listDir(path, context);
    if (!listed.ok) return listed;
    const names = listed.value.map((entry) => entry.name);
    let closed = false;
    return {
      ok: true,
      value: {
        next: async (maxEntries, ctx) => {
          const refused = this.aborted(ctx, path);
          if (refused !== undefined) return refused;
          if (closed || !Number.isSafeInteger(maxEntries) || maxEntries <= 0)
            return { ok: false, error: new FileError("invalid", "Closed reader or invalid page size", path) };
          const now = await this.listDir(path, ctx);
          if (!now.ok) return now;
          const page = new Set(names.splice(0, maxEntries));
          const entries = now.value.filter(({ name }) => page.has(name));
          return { ok: true, value: { entries, done: names.length === 0 } };
        },
        close: async () => {
          closed = true;
        },
      },
    };
  }
  watch: ExecutionEnv["watch"] = () => unsupported("The command sandbox has no persistent watcher");
  canonicalPath: ExecutionEnv["canonicalPath"] = (p, ctx) => this.file("canonicalPath", p, [], ctx);
  exists: ExecutionEnv["exists"] = (p, ctx) => this.file("exists", p, [], ctx);
  createDir: ExecutionEnv["createDir"] = (p, opts, ctx) => this.file("createDir", p, [opts], ctx);
  remove: ExecutionEnv["remove"] = (p, opts, ctx) => this.file("remove", p, [opts], ctx);
  private async temp(op: string, args: unknown[], context: Context): Promise<Result<string, FileError>> {
    const result = await this.callFile<string>(op, args, context);
    return result.ok ? result : { ok: false, error: fileError(result.error) };
  }
  createTempDir: ExecutionEnv["createTempDir"] = (prefix, ctx) => this.temp("createTempDir", [prefix], ctx);
  createTempFile: ExecutionEnv["createTempFile"] = (opts, ctx) => this.temp("createTempFile", [opts], ctx);

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const { onOutput, ...rest } = options ?? {};
    const timeout = Math.min(
      rest.timeout ?? this.sandbox.limits.shellDefaultSeconds,
      heldSeconds(rest.timeout, this.sandbox).seconds,
    );
    let callbackError: Error | undefined;
    const result = await this.callExec(
      [
        isString(command) ? command : [...command],
        { ...rest, cwd: this.path(rest.cwd ?? this.cwd), timeout },
      ],
      context,
      {
        bound: timeout + EXEC_GRACE_SECONDS,
        onText: ({ text, ...info }) => {
          try {
            onOutput?.(text, context, info);
          } catch (error) {
            callbackError = asError(error);
            throw callbackError;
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
    await this.serial(() => this.dropWorker());
  }
}

export const sandboxedEnv = (sandbox: CommandSandbox): ExecutionEnv => new SandboxedEnv(sandbox);
