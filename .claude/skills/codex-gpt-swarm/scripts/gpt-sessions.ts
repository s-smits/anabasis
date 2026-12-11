#!/usr/bin/env bun
import { runCommand } from "#skills/main/cli.ts";
import type { CommandArgs } from "#skills/main/cli.ts";
import { MINUTE_MS } from "#src/meta/clock.ts";
import { sha256 } from "#src/meta/digest.ts";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, isBoolean, isNumber, isString } from "#src/meta/json-shape.ts";
import type { JsonObject, JsonValue } from "#src/meta/json-shape.ts";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "#src/meta/path.ts";
import { capturedExecPath, capturedSpawn, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { processGroupExists } from "#src/meta/subprocess.ts";

export interface Session {
  name: string;
  prompt: string;
  workdir: string;
  sandbox: string;
  ownedPaths: string[];
  effort: string | null;
}
interface SessionRecord {
  name: string;
  workdir: string;
  sandbox: string;
  ownedPaths: string[];
  effort?: string | null;
  promptSha256: string;
}
interface LaunchRecord {
  type: typeof LAUNCH_TYPE;
  model: string;
  reasoningEffort: string;
  serviceTier: string;
  search: boolean;
  runtime: { bunVersion: string; bunExecutable: string };
  maxActive: number;
  startIntervalMs: number;
  retries: number;
  outputDir: string;
  startedAt: string;
  sessions: SessionRecord[];
}
interface AttemptEnd {
  exitCode: number | null;
  signal: string | null;
  spawnError: string | null;
  from: { events: number; stderr: number };
}
interface SessionResult {
  name: string;
  status: "completed" | "failed";
  exitCode: number | null;
  signal: string | null;
  error: string | null;
  failureKind: "spawn" | "rate-limit" | null;
  threadId: string | null;
  attempts: number;
  durationMs: number;
  startedAt: string;
  finishedAt: string;
  reportPath: string;
  eventPath: string;
  stderrPath: string;
}
type Summary = Omit<LaunchRecord, "sessions" | "type"> & {
  type: typeof SUMMARY_TYPE;
  finishedAt: string;
  reportsPath: string;
  sessions: SessionResult[];
};
interface Policy {
  maxActive: number;
  startIntervalMs: number;
  retries: number;
}
interface Execution {
  launch: LaunchRecord;
  sessions: Session[];
  policy: Policy;
  codex: string;
  environment: { env: Record<string, string | undefined>; runtime: LaunchRecord["runtime"] };
}

const USAGE = `Usage: gpt-sessions.ts --manifest <abs json> --output-dir <abs new dir> [--codex-bin …] [--model gpt-6-luna|gpt-6.1-sol] [--reasoning-effort …] [--max-active …] [--start-interval-ms …] [--retries …]
       gpt-sessions.ts --retry <abs output dir> [--codex-bin …] [--max-active …] [--start-interval-ms …] [--retries …]
       gpt-sessions.ts --drain <abs output dir>`;
const OPTIONS = {
  manifest: "abs",
  retry: "abs",
  drain: "abs",
  "output-dir": "abs",
  "codex-bin": "abs",
  model: "text",
  "reasoning-effort": "text",
  "max-active": "int",
  "start-interval-ms": "int",
  retries: "int",
} as const;
const MODE_OPTIONS: ReadonlyMap<string, readonly string[]> = new Map([
  [
    "manifest",
    ["output-dir", "codex-bin", "model", "reasoning-effort", "max-active", "start-interval-ms", "retries"],
  ],
  ["retry", ["codex-bin", "max-active", "start-interval-ms", "retries"]],
  ["drain", []],
]);
const MODELS: ReadonlyMap<string, { efforts: readonly string[]; effort: string }> = new Map([
  ["gpt-6-luna", { efforts: ["high", "xhigh", "max"], effort: "max" }],
  ["gpt-6.1-sol", { efforts: ["low", "medium", "high", "xhigh"], effort: "medium" }],
]);
const [DEFAULT_MODEL, SERVICE_TIER, READ_ONLY] = ["gpt-6-luna", "priority", "read-only"] as const;
const [LAUNCH_TYPE, SUMMARY_TYPE, SUMMARY_FILE, LAUNCH_FILE] = [
  "gpt_sessions.launch",
  "gpt_sessions.completed",
  "summary.json",
  "launch.json",
] as const;
const SANDBOXES = new Set([READ_ONLY, "workspace-write"]);
const MANIFEST_FIELDS = new Set([
  "workdir",
  "instructionsFile",
  "instructions",
  "sandbox",
  "search",
  "sessions",
]);
const SESSION_FIELDS = new Set(["name", "task", "workdir", "sandbox", "ownedPaths", "effort"]);
const NAME = /^[a-z][a-z0-9_]{0,47}$/u;
const THREAD_STARTED = /^\{"type":"thread\.started","thread_id":"(?<part>[\w-]{8,128})"/mu;
const RATE_LIMIT = /(?:\b429\b|too many requests|(?:rate|usage).?limit)/iu;
const CODEX_CANDIDATES = ["/Applications/ChatGPT.app/Contents/Resources/codex", "/opt/homebrew/bin/codex"];
const RESUME_PROMPT =
  "This session stopped before it ended. Continue the task from where it stopped, and end with the complete report the task asks for, repeating any part of it you already gave.";

const oneOf = (vs: readonly string[]) =>
  vs.length < 3 ? vs.join(" or ") : `${vs.slice(0, -1).join(", ")}, or ${vs.at(-1) ?? ""}`;
const removeFile = async (p: string) => {
  if (existsSync(p)) await Bun.file(p).delete();
};
const sessionPaths = (outputDir: string, name: string) => ({
  promptPath: join(outputDir, `${name}.prompt.md`),
  eventPath: join(outputDir, `${name}.jsonl`),
  stderrPath: join(outputDir, `${name}.stderr.log`),
  reportPath: join(outputDir, `${name}.md`),
  resultPath: join(outputDir, `${name}.result.json`),
});
const bytesOf = (p: string) => (existsSync(p) ? readFileSync(p) : new Uint8Array());
const textOf = (p: string, from = 0) => new TextDecoder().decode(bytesOf(p).subarray(from));
const writeWhole = (p: string, text: string) => {
  writeFileSync(`${p}.tmp`, text, { mode: 0o600 });
  renameSync(`${p}.tmp`, p);
};
const writeRecord = (
  p: string,
  value: LaunchRecord | SessionResult | Summary | { bytes: number; updatedAt: string },
) => writeWhole(p, `${capturedJsonStringify(value, null, 2)}\n`);
const threadIdOf = (eventPath: string) => THREAD_STARTED.exec(textOf(eventPath))?.[1] ?? null;
const readResult = (outputDir: string, name: string): SessionResult | null => {
  const path = sessionPaths(outputDir, name).resultPath;
  return existsSync(path) ? parseJsonAs<SessionResult>(readFileSync(path, "utf8")) : null;
};

function readLaunch(outputDir: string): LaunchRecord {
  const path = join(outputDir, LAUNCH_FILE);
  const launch = existsSync(path) ? parseJsonAs<LaunchRecord | null>(readFileSync(path, "utf8")) : null;
  if (launch?.type !== LAUNCH_TYPE || !Array.isArray(launch.sessions)) {
    throw new Error(`not a launch directory of gpt-sessions: ${outputDir}`);
  }
  return launch;
}

function printable(text: string): string {
  return Array.from(Bun.stripANSI(text).replaceAll("\r\n", "\n").replaceAll("\r", "\n"))
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return (
        code === 9 ||
        code === 10 ||
        (code >= 0x20 &&
          !(code >= 0x7f && code <= 0x9f) &&
          !(code >= 0x202a && code <= 0x202e) &&
          !(code >= 0x2066 && code <= 0x2069))
      );
    })
    .join("");
}

function settle(
  name: string,
  outputDir: string,
  end: AttemptEnd,
  run: { attempts: number; startedAt: Date },
): SessionResult {
  const paths = sessionPaths(outputDir, name);
  const reported = existsSync(paths.reportPath);
  const completed = end.exitCode === 0 && reported;
  let failureKind: SessionResult["failureKind"] = null;
  if (!completed) {
    if (end.spawnError === null) {
      const events = textOf(paths.eventPath, end.from.events)
        .split("\n")
        .filter((l) => l.startsWith('{"type":"error"') || l.startsWith('{"type":"turn.failed"'));
      if (RATE_LIMIT.test([textOf(paths.stderrPath, end.from.stderr), ...events].join("\n"))) {
        failureKind = "rate-limit";
      }
    } else {
      failureKind = "spawn";
    }
  }
  const error =
    end.spawnError === null
      ? failureKind === "rate-limit"
        ? "Codex session was rate limited"
        : end.exitCode === 0 && !reported
          ? "Codex exited successfully without writing a report"
          : null
      : printable(end.spawnError);
  const finishedAt = new Date();
  return {
    name,
    status: completed ? "completed" : "failed",
    exitCode: end.exitCode,
    signal: end.signal,
    error,
    failureKind,
    threadId: threadIdOf(paths.eventPath),
    attempts: run.attempts,
    durationMs: finishedAt.getTime() - run.startedAt.getTime(),
    startedAt: run.startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    reportPath: paths.reportPath,
    eventPath: paths.eventPath,
    stderrPath: paths.stderrPath,
  };
}

function recordResult(outputDir: string, result: SessionResult): void {
  const report = existsSync(result.reportPath)
    ? printable(readFileSync(result.reportPath, "utf8")).trimEnd()
    : "(No report file was produced. Read the stderr and JSONL paths above.)";
  const section = [
    `## ${result.name}`,
    "",
    `Status: ${result.status}`,
    `Thread: ${result.threadId ?? "none"}`,
    `Duration: ${String(result.durationMs)} ms`,
    `JSONL: ${result.eventPath}`,
    `Stderr: ${result.stderrPath}`,
    ...(result.failureKind === null ? [] : [`Failure kind: ${result.failureKind}`]),
    ...(result.error === null ? [] : [`Error: ${result.error}`]),
    "",
    report,
    "",
    "",
  ].join("\n");
  appendFileSync(join(outputDir, "reports.md"), section, { mode: 0o600 });
  writeRecord(sessionPaths(outputDir, result.name).resultPath, result);
}

function writeSummary(launch: LaunchRecord): Summary {
  const sessions = launch.sessions.map(({ name }) => {
    const result = readResult(launch.outputDir, name);
    if (result === null) throw new Error(`session ${name} has no result in ${launch.outputDir}`);
    return result;
  });
  const summary: Summary = {
    ...launch,
    type: SUMMARY_TYPE,
    finishedAt: new Date().toISOString(),
    reportsPath: join(launch.outputDir, "reports.md"),
    sessions,
  };
  writeRecord(join(launch.outputDir, SUMMARY_FILE), summary);
  return summary;
}

async function drain(outputDir: string): Promise<void> {
  readLaunch(outputDir);
  const drainedPath = join(outputDir, ".drained.json");
  const drained = existsSync(drainedPath)
    ? asRecord(parseJsonAs<{ bytes: number }>(readFileSync(drainedPath, "utf8")))?.bytes
    : undefined;
  const bytes = bytesOf(join(outputDir, "reports.md"));
  const from = isNumber(drained) ? drained : 0;
  if (bytes.length <= from) return;
  await Bun.write(Bun.stdout, `${new TextDecoder().decode(bytes.subarray(from)).trimEnd()}\n`);
  writeRecord(drainedPath, { bytes: bytes.length, updatedAt: new Date().toISOString() });
}

function sessionOf(manifest: JsonObject, raw: JsonValue, at: string, instructions: string): Session {
  const row = asRecord(raw);
  if (row === null) throw new Error(`${at} must be an object`);
  const unsupported = Object.keys(row).filter((k) => !SESSION_FIELDS.has(k));
  if (unsupported.length > 0) throw new Error(`${at} has unsupported fields: ${unsupported.join(", ")}`);
  const { name, task, sandbox = manifest.sandbox ?? READ_ONLY, ownedPaths = [], effort = null } = row;
  if (!isString(name) || !NAME.test(name)) throw new Error(`${at}.name must match ${NAME.source}`);
  if (!isString(task) || task.trim() === "") throw new Error(`${at}.task must be non-empty text`);
  if (effort !== null && !isString(effort)) throw new Error(`${at}.effort must be text`);
  if (!isString(sandbox) || !SANDBOXES.has(sandbox)) {
    throw new Error(`${at}.sandbox must be read-only or workspace-write`);
  }
  if (
    !Array.isArray(ownedPaths) ||
    !ownedPaths.every((p) => isString(p) && p.trim() !== "" && !/[\0\r\n]/u.test(p))
  ) {
    throw new Error(`${at}.ownedPaths must list non-empty single-line paths`);
  }
  const paths = ownedPaths.filter(isString);
  const workdir = row.workdir ?? manifest.workdir;
  if (!isString(workdir) || !isAbsolute(workdir)) throw new Error(`${at}.workdir must be an absolute path`);
  if (sandbox !== READ_ONLY && paths.length === 0) {
    throw new Error(`write session ${name} must declare ownedPaths`);
  }
  const authority =
    sandbox === READ_ONLY
      ? "Authority: read-only. Do not edit files or change external state."
      : `Authority: workspace-write. You own only: ${paths.join(", ")}.\nOther agents may be editing the repository. Preserve their work and do not revert it.`;
  return {
    name,
    prompt: [instructions, task.trim(), authority].filter(Boolean).join("\n\n"),
    workdir: realpathSync(workdir),
    sandbox,
    ownedPaths: paths,
    effort,
  };
}

export function sessionsOf(manifest: JsonObject): Session[] {
  const extra = Object.keys(manifest).filter((k) => !MANIFEST_FIELDS.has(k));
  if (extra.length > 0) throw new Error(`manifest has unsupported fields: ${extra.join(", ")}`);
  const { sessions: rows, instructions = "", instructionsFile = null } = manifest;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("manifest must contain at least one session");
  }
  if (!isString(instructions)) throw new Error("instructions must be text");
  if (instructionsFile !== null && (!isString(instructionsFile) || !isAbsolute(instructionsFile))) {
    throw new Error("instructionsFile must be an absolute path");
  }
  const shared = [
    instructionsFile === null ? "" : readFileSync(instructionsFile, "utf8").trim(),
    instructions.trim(),
  ]
    .filter(Boolean)
    .join("\n\n");
  const [names, tasks] = [new Set<string>(), new Set<string>()];
  return rows.map((raw, i) => {
    const session = sessionOf(manifest, raw, `sessions[${String(i)}]`, shared);
    const { task } = asRecord(raw) ?? {};
    if (!isString(task)) throw new Error(`session ${session.name} has no task`);
    if (names.has(session.name)) throw new Error(`duplicate session name: ${session.name}`);
    if (tasks.has(task.trim())) throw new Error(`session ${session.name} repeats an earlier session's task`);
    names.add(session.name);
    tasks.add(task.trim());
    return session;
  });
}

function policyOf(args: CommandArgs, count: number): Policy {
  const maxActive = args.int("max-active") ?? Math.max(count, 1);
  const startIntervalMs = args.int("start-interval-ms") ?? (count > 1 ? 1000 : 0);
  const retries = args.int("retries") ?? 1;
  if (maxActive < 1) throw new Error("--max-active must be a positive integer");
  if (startIntervalMs < 0 || startIntervalMs > MINUTE_MS) {
    throw new Error(`--start-interval-ms must be an integer from 0 to ${String(MINUTE_MS)}`);
  }
  if (retries < 0 || retries > 5) throw new Error("--retries must be an integer from 0 to 5");
  return { maxActive: Math.min(maxActive, count), startIntervalMs, retries };
}

function codexBinary(explicit: string | null): string {
  const wanted = explicit ?? CODEX_CANDIDATES.find((p) => Bun.which(p) !== null) ?? "codex";
  const found = Bun.which(wanted);
  if (found === null) throw new Error(`no executable Codex at ${wanted}`);
  return found;
}

function holdOutput(outputDir: string): () => Promise<void> {
  const path = join(outputDir, "launcher.pid");
  const holder = existsSync(path) ? Number(readFileSync(path, "utf8").trim()) : 0;
  if (processGroupExists(holder)) {
    throw new Error(`the launcher for ${outputDir} is still running as pid ${String(holder)}`);
  }
  writeWhole(path, `${String(runtimeProcess.pid)}\n`);
  return () => removeFile(path);
}

function sessionEnvironment(outputDir: string): Execution["environment"] {
  const bunExecutable = realpathSync(capturedExecPath);
  const [bunDirectory, shellDirectory] = [dirname(bunExecutable), join(outputDir, "shell-env")];
  mkdirSync(shellDirectory, { recursive: true, mode: 0o700 });
  writeWhole(join(shellDirectory, ".zshenv"), 'export PATH="$CODEX_GPT_BUN_DIR:$PATH"\n');
  return {
    env: {
      ...Bun.env,
      PATH: [bunDirectory, Bun.env.PATH].filter(Boolean).join(delimiter),
      ZDOTDIR: shellDirectory,
      CODEX_GPT_BUN_DIR: bunDirectory,
      CODEX_GPT_SESSION: "1",
    },
    runtime: { bunVersion: Bun.version, bunExecutable },
  };
}

function codexArgs(s: Session, launch: LaunchRecord, reportPath: string, threadId: string | null): string[] {
  const ownsAll =
    s.sandbox === READ_ONLY ||
    s.ownedPaths.some((p) => {
      const owned = resolve(s.workdir, p);
      return existsSync(owned) && realpathSync(owned) === s.workdir;
    });
  const search = launch.search ? ["--search"] : [];
  const shared = [
    "--model",
    launch.model,
    "--config",
    `model_reasoning_effort="${s.effort ?? launch.reasoningEffort}"`,
    "--config",
    `service_tier="${launch.serviceTier}"`,
    ...(ownsAll ? ["--skip-git-repo-check"] : []),
  ];
  const output = ["--json", "--output-last-message", reportPath];
  return threadId === null
    ? [...search, "exec", ...shared, "--sandbox", s.sandbox, ...output, "-"]
    : [
        ...search,
        "exec",
        "resume",
        ...shared,
        "--config",
        `sandbox_mode="${s.sandbox}"`,
        ...output,
        threadId,
        "-",
      ];
}

async function attempt(session: Session, run: Execution, threadId: string | null): Promise<AttemptEnd> {
  const paths = sessionPaths(run.launch.outputDir, session.name);
  await removeFile(paths.reportPath);
  const [eventFd, stderrFd] = [openSync(paths.eventPath, "a", 0o600), openSync(paths.stderrPath, "a", 0o600)];
  const from = { events: Bun.file(paths.eventPath).size, stderr: Bun.file(paths.stderrPath).size };
  try {
    const child = capturedSpawn({
      cmd: [run.codex, ...codexArgs(session, run.launch, paths.reportPath, threadId)],
      cwd: session.workdir,
      env: run.environment.env,
      stdin: new Blob([threadId === null ? session.prompt : RESUME_PROMPT]),
      stdout: eventFd,
      stderr: stderrFd,
    });
    await child.exited;
    return {
      exitCode: child.exitCode,
      signal: child.signalCode === null ? null : String(child.signalCode),
      spawnError: null,
      from,
    };
  } catch (error) {
    return { exitCode: null, signal: null, spawnError: errorMessage(error), from };
  } finally {
    closeSync(eventFd);
    closeSync(stderrFd);
  }
}

async function execute(run: Execution): Promise<number> {
  const { outputDir, model, reasoningEffort, serviceTier } = run.launch;
  const { maxActive, startIntervalMs, retries } = run.policy;
  const sessionCount = run.sessions.length;
  console.log(
    capturedJsonStringify({
      type: "gpt_sessions.started",
      outputDir,
      sessionCount,
      model,
      reasoningEffort,
      serviceTier,
      runtime: run.environment.runtime,
      maxActive,
      startIntervalMs,
      retries,
    }),
  );
  const queue = run.sessions.values();
  let [nextStart, settled] = [0, 0];
  const worker = async (): Promise<void> => {
    for (const session of queue) {
      let startedAt: Date | null = null;
      let result: SessionResult;
      let attempts = 0;
      do {
        const at = Math.max(Date.now(), nextStart);
        nextStart = at + startIntervalMs;
        if (at > Date.now()) await Bun.sleep(at - Date.now());
        startedAt ??= new Date();
        attempts += 1;
        const end = await attempt(session, run, threadIdOf(sessionPaths(outputDir, session.name).eventPath));
        result = settle(session.name, outputDir, end, { attempts, startedAt });
      } while (result.status !== "completed" && attempts <= retries);
      recordResult(outputDir, result);
      settled += 1;
      console.log(
        capturedJsonStringify({
          type: "gpt_session.finished",
          name: result.name,
          status: result.status,
          failureKind: result.failureKind,
          attempts: result.attempts,
          remainingCount: sessionCount - settled,
        }),
      );
    }
  };
  await Promise.all(Array.from({ length: maxActive }, worker));
  const summary = writeSummary(run.launch);
  const completedCount = summary.sessions.filter((r) => r.status === "completed").length;
  const failedCount = summary.sessions.length - completedCount;
  console.log(
    capturedJsonStringify({
      type: SUMMARY_TYPE,
      outputDir,
      summaryPath: join(outputDir, SUMMARY_FILE),
      completedCount,
      failedCount,
      rateLimitedCount: summary.sessions.filter((r) => r.failureKind === "rate-limit").length,
    }),
  );
  return failedCount === 0 ? 0 : 1;
}

async function launchSessions(source: string, args: CommandArgs): Promise<number> {
  const chosen = args.value("model") ?? DEFAULT_MODEL;
  const spec = MODELS.get(chosen);
  if (spec === undefined) throw new Error(`--model must be one of ${oneOf([...MODELS.keys()])}`);
  const reasoningEffort = args.value("reasoning-effort") ?? spec.effort;
  if (!spec.efforts.includes(reasoningEffort)) {
    throw new Error(`--reasoning-effort must be one of ${oneOf(spec.efforts)}`);
  }
  const manifest = asRecord(parseJsonAs<JsonValue>(readFileSync(source, "utf8")));
  if (manifest === null) throw new Error("--manifest must hold a JSON object");
  const sessions = sessionsOf(manifest);
  for (const { name, effort } of sessions) {
    if (effort !== null && !spec.efforts.includes(effort)) {
      throw new Error(`session ${name}: effort must be one of ${oneOf(spec.efforts)} for ${chosen}`);
    }
  }
  const { search = true } = manifest;
  if (!isBoolean(search)) throw new Error("search must be true or false");
  const [policy, codex, explicit] = [
    policyOf(args, sessions.length),
    codexBinary(args.value("codex-bin")),
    args.required("output-dir"),
  ];
  if (existsSync(explicit)) throw new Error("--output-dir must not already exist");
  const outputDir = join(realpathSync(dirname(explicit)), basename(explicit));
  mkdirSync(outputDir, { mode: 0o700 });
  const release = holdOutput(outputDir);
  try {
    const environment = sessionEnvironment(outputDir);
    const launch: LaunchRecord = {
      type: LAUNCH_TYPE,
      model: chosen,
      reasoningEffort,
      serviceTier: SERVICE_TIER,
      search,
      runtime: environment.runtime,
      ...policy,
      outputDir,
      startedAt: new Date().toISOString(),
      sessions: sessions.map(
        ({ prompt, ...row }): SessionRecord => ({ ...row, promptSha256: sha256(prompt) }),
      ),
    };
    for (const { name, prompt } of sessions) writeWhole(sessionPaths(outputDir, name).promptPath, prompt);
    writeRecord(join(launch.outputDir, LAUNCH_FILE), launch);
    return await execute({ launch, sessions, policy, codex, environment });
  } finally {
    await release();
  }
}

async function retry(outputDir: string, args: CommandArgs): Promise<number> {
  const [launch, release] = [readLaunch(outputDir), holdOutput(outputDir)];
  try {
    const sessions = launch.sessions
      .filter(({ name }) => readResult(outputDir, name)?.status !== "completed")
      .map((row): Session => {
        const { promptPath } = sessionPaths(outputDir, row.name);
        const prompt = existsSync(promptPath) ? readFileSync(promptPath, "utf8") : "";
        if (sha256(prompt) !== row.promptSha256) {
          throw new Error(`${promptPath} is absent or differs from the prompt launch.json records`);
        }
        const { name, workdir, sandbox, ownedPaths, effort = null } = row;
        return { name, prompt, workdir, sandbox, ownedPaths, effort };
      });
    await removeFile(join(outputDir, SUMMARY_FILE));
    return await execute({
      launch,
      sessions,
      policy: policyOf(args, sessions.length),
      codex: codexBinary(args.value("codex-bin")),
      environment: sessionEnvironment(outputDir),
    });
  } finally {
    await release();
  }
}

async function main(args: CommandArgs): Promise<number> {
  const modes = [...MODE_OPTIONS.keys()].filter((m) => args.value(m) !== null);
  const [mode] = modes;
  if (modes.length !== 1 || mode === undefined) {
    throw new Error("choose exactly one of --manifest, --retry or --drain");
  }
  const allowed = MODE_OPTIONS.get(mode) ?? [];
  const stray = Object.keys(OPTIONS).flatMap((n) =>
    n !== mode && !allowed.includes(n) && args.value(n) !== null ? [`--${n}`] : [],
  );
  if (stray.length > 0) throw new Error(`--${mode} does not take ${stray.join(" or ")}`);
  const target = args.required(mode);
  if (mode === "drain") {
    await drain(target);
    return 0;
  }
  return mode === "retry" ? retry(target, args) : launchSessions(target, args);
}

if (import.meta.main) await runCommand({ name: "gpt-sessions", usage: USAGE, options: OPTIONS }, main);
