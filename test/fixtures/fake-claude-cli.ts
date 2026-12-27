import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface Sent {
  type: string;
  priority?: string;
  request_id?: string;
  request?: { subtype?: string };
}

const home = Bun.env.HOME ?? "";
if (home === "") throw new Error("the fake Claude Code CLI needs HOME");
const launch = join(home, "launch.jsonl");
let usages = 0;
if (existsSync(join(home, "outlive"))) {
  const state = join(home, "Library", "Caches");
  const writing = setInterval(() => {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "late"), "");
  }, 5);
  process.stdin.on("end", () => {
    setTimeout(() => clearInterval(writing), 1000);
  });
}

function usage(): { subtype: "success"; response: unknown } | { subtype: "error"; error: string } | null {
  const script = join(home, "usage.jsonl");
  const line = existsSync(script) ? readFileSync(script, "utf8").split("\n")[usages] : undefined;
  usages += 1;
  // SAFETY: a test's own script, one JSON object a line.
  const read = JSON.parse(line === undefined || line.trim() === "" ? "{}" : line) as {
    error?: string;
    silent?: boolean;
  };
  if (read.silent === true) return null;
  return read.error === undefined
    ? { subtype: "success", response: read }
    : { subtype: "error", error: read.error };
}

function record(
  entry: { stdin: Sent } | { argv: string[]; env: NodeJS.ProcessEnv; cwd: string; secret?: string },
): void {
  appendFileSync(launch, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
}

function answer(line: string): void {
  // SAFETY: the Agent SDK writes one JSON message per line to the CLI's stdin.
  const message = JSON.parse(line) as Sent;
  record({ stdin: message });
  if (message.type === "control_request") {
    const answered =
      message.request?.subtype === "get_usage" ? usage() : { subtype: "success", response: {} };
    if (answered === null) return;
    const response = { ...answered, request_id: message.request_id };
    process.stdout.write(`${JSON.stringify({ type: "control_response", response })}\n`);
  } else if (message.type === "user" && message.priority !== "next") {
    if (existsSync(join(home, "leave"))) {
      process.stdin.destroy();
      return;
    }
    process.stdout.write(readFileSync(join(home, "replay.jsonl"), "utf8"));
    const delayed = join(home, "delayed.jsonl");
    if (existsSync(delayed)) {
      const row = readFileSync(delayed, "utf8");
      const project = join(home, "claude-config", "projects", "seat");
      mkdirSync(project, { recursive: true });
      setTimeout(() => appendFileSync(join(project, "11111111-2222-3333-4444-555555555555.jsonl"), row), 40);
    }
  }
}

const secretFd = Number(
  Bun.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR ?? Bun.env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR ?? "",
);
const secret = Number.isInteger(secretFd) && secretFd >= 3 ? readFileSync(secretFd, "utf8") : undefined;
if (existsSync(join(home, "stderr-crash"))) {
  throw new Error(`auth failed for ${secret ?? "none"}: detail-42`);
}
record({
  argv: process.argv.slice(2),
  env: Bun.env,
  cwd: process.cwd(),
  ...(secret === undefined ? {} : { secret }),
});
let pending = "";
process.stdin.on("data", (chunk: Buffer) => {
  pending += chunk.toString("utf8");
  const lines = pending.split("\n");
  pending = lines.pop() ?? "";
  for (const line of lines) if (line.trim() !== "") answer(line);
});
