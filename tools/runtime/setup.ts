import { antigravityAuthStatus } from "../../src/agent/backends/antigravity-auth.ts";
import type { AntigravityAuthState } from "../../src/agent/backends/antigravity-auth.ts";
import { codexAuthStatus } from "../../src/agent/backends/codex-auth.ts";
import type { CodexAuthState } from "../../src/agent/backends/codex-auth.ts";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "../../src/meta/filesystem.ts";
import { gitMaybe } from "../../src/meta/git.ts";
import { capturedJsonParse } from "../../src/meta/json-runtime.ts";
import { asRecord, isString } from "../../src/meta/json-shape.ts";
import { join } from "../../src/meta/path.ts";
import { capturedExecPath, capturedSpawn, parseArgs, runtimeProcess } from "../../src/meta/process.ts";
import { runSync, zeroExitText } from "../../src/meta/subprocess.ts";
import { hasText } from "../../src/meta/text.ts";
import type { Env } from "../runs/logins.ts";

export type WallStatus =
  | "darwin"
  | "linux-ready"
  | "missing-bwrap"
  | "apparmor-restricted"
  | "unsupported"
  | "passed";
type BinaryStatus = "ok" | "missing";

export interface SetupProbe {
  readonly bunVersion: string;
  readonly bunPin: string | null;
  readonly wall: WallStatus;
  readonly deps: BinaryStatus;
  readonly hooks: "enabled" | "unset";
  readonly envFile: BinaryStatus;
  readonly claudeOAuth: readonly string[];
  readonly codexAuth: CodexAuthState;
  readonly antigravityAuth: AntigravityAuthState;
  readonly anthropicApiKey: BinaryStatus;
  readonly geminiApiKey: BinaryStatus;
  readonly openrouterApiKey: BinaryStatus;
  readonly rg: BinaryStatus;
  readonly python3: BinaryStatus;
}

interface SetupRow {
  readonly component: string;
  readonly state: "ok" | "optional" | "missing";
  readonly detail: string;
}

interface SetupReport {
  readonly ready: boolean;
  readonly rows: readonly SetupRow[];
  readonly actions: readonly string[];
}

const REPO_ROOT = join(import.meta.dir, "../..");
const CLAUDE_TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";
const NUMBERED_CLAUDE_TOKEN = /^CLAUDE_CODE_OAUTH_TOKEN(?:\d+)$/u;
const AGENT_ENV_MARKERS = [
  "CLAUDECODE",
  "AGENT",
  "REPL_ID",
  "ANTIGRAVITY_AGENT",
  "CURSOR_AGENT",
  "CODEX_SANDBOX",
  "CODEX_THREAD_ID",
] as const;
const OAUTH_PREFIX = "sk-ant-oat";
const WALL_DETAIL = {
  passed: "passed (test/walled-env.test.ts)",
  darwin: "macOS Seatbelt (run --apply to test)",
  "linux-ready": "Linux bubblewrap ready (run --apply to test)",
  "missing-bwrap": "missing bubblewrap (bwrap not on PATH)",
  "apparmor-restricted":
    "AppArmor blocks unprivileged userns (kernel.apparmor_restrict_unprivileged_userns=1)",
  unsupported: "unsupported OS (Anabasis requires macOS or Linux)",
} satisfies Record<WallStatus, string>;
const CODEX_DETAIL = {
  ready: "ready (ChatGPT login present)",
  expired: "present (access token expired; refreshes on use or run `codex login`)",
  missing: "absent (optional unless using openai-codex/<model>)",
  invalid: "unreadable (run `codex login` if using openai-codex/<model>)",
} satisfies Record<CodexAuthState, string>;
const ANTIGRAVITY_DETAIL = {
  ready: "ready (`agy` signed in)",
  unauthenticated: "present but not signed in (run `agy` interactively if using antigravity/<model>)",
  missing: "absent (optional unless using antigravity/<model>)",
  invalid: "unreadable (verify `agy usage --json` if using antigravity/<model>)",
} satisfies Record<AntigravityAuthState, string>;
const USAGE_TEXT = [
  "usage: bun run setup [--apply | --token]",
  "  (default)  check local prerequisites and configured seat credentials without spending",
  "  --apply    install frozen dependencies, enable git hooks, create .env if absent, run wall test",
  "  --token",
  "             in your own interactive terminal: run claude setup-token, save to .env (0600), verify usage",
].join("\n");

export function readBunPin(root: string): string | null {
  try {
    const manifest = asRecord(capturedJsonParse(readFileSync(join(root, "package.json"), "utf8")));
    const manager = manifest?.packageManager;
    const engine = asRecord(manifest?.engines)?.bun;
    return isString(manager) && isString(engine) && manager === `bun@${engine}` ? engine : null;
  } catch {
    return null;
  }
}

export const cleanPastedToken = (raw: string): string =>
  Array.from(raw.replaceAll("\u001B[200~", "").replaceAll("\u001B[201~", ""))
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code > 32 && code !== 127 && !/\s/u.test(ch);
    })
    .join("");

export function feedHiddenInput(
  buffer: string,
  chunk: string,
): { readonly buffer: string; readonly outcome: "continue" | "submit" | "cancel" } {
  if (chunk.includes("\u0003") || chunk.includes("\u0004")) return { buffer, outcome: "cancel" };
  if (chunk === "\r" || chunk === "\n") return { buffer: cleanPastedToken(buffer), outcome: "submit" };
  let next = buffer;
  for (const ch of chunk.replaceAll("\u001B[200~", "").replaceAll("\u001B[201~", "")) {
    next = ch === "\u007F" || ch === "\b" ? next.slice(0, -1) : next + ch;
  }
  return { buffer: next, outcome: "continue" };
}

export function upsertEnvValue(existing: string, key: string, value: string): string {
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const escaped = key.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
  const pattern = new RegExp(String.raw`^\s*(?:export\s+)?${escaped}=`, "u");
  let replaced = false;
  const kept: string[] = [];
  for (const line of existing.split(/\r?\n/u)) {
    if (!pattern.test(line)) kept.push(line);
    else if (!replaced) {
      kept.push(`${key}=${value}`);
      replaced = true;
    }
  }
  if (replaced) return kept.join(eol);
  const suffix = existing.length === 0 || existing.endsWith("\n") ? "" : eol;
  return `${existing}${suffix}${key}=${value}${eol}`;
}

export function tokenCommandRefusal(terminal: "tty" | "non-tty", env: Env): string | null {
  const marker = AGENT_ENV_MARKERS.find((name) => hasText(env[name]));
  if (marker !== undefined) {
    return `refused under ${marker}: run \`bun run setup --token\` in your own terminal so the token never enters a session transcript`;
  }
  return terminal === "non-tty"
    ? "refused without an interactive terminal: run `bun run setup --token` directly in your own terminal"
    : null;
}

export function assessSetup(probe: SetupProbe): SetupReport {
  const bunOk = probe.bunPin !== null && probe.bunVersion === probe.bunPin;
  const wallOk = probe.wall === "darwin" || probe.wall === "linux-ready" || probe.wall === "passed";
  const depsOk = probe.deps === "ok";
  const hasClaude = probe.claudeOAuth.length > 0;
  const hasCodex = probe.codexAuth === "ready" || probe.codexAuth === "expired";
  const hasAntigravity = probe.antigravityAuth === "ready";
  const hasAnyCredential =
    hasClaude ||
    hasCodex ||
    hasAntigravity ||
    probe.anthropicApiKey === "ok" ||
    probe.geminiApiKey === "ok" ||
    probe.openrouterApiKey === "ok";
  const apiKeys = [
    ...(probe.anthropicApiKey === "ok" ? ["ANTHROPIC_API_KEY"] : []),
    ...(probe.geminiApiKey === "ok" ? ["GEMINI_API_KEY"] : []),
    ...(probe.openrouterApiKey === "ok" ? ["OPENROUTER_API_KEY"] : []),
  ];
  const rows: SetupRow[] = [
    {
      component: "Bun",
      state: bunOk ? "ok" : "missing",
      detail:
        probe.bunPin === null
          ? `${probe.bunVersion} (package.json pin unreadable)`
          : bunOk
            ? `${probe.bunVersion} (matches pin)`
            : `${probe.bunVersion} (pin is ${probe.bunPin})`,
    },
    { component: "OS wall", state: wallOk ? "ok" : "missing", detail: WALL_DETAIL[probe.wall] },
    {
      component: "Dependencies",
      state: depsOk ? "ok" : "missing",
      detail: depsOk ? "installed (bundled Claude Code binary present)" : "missing or incomplete",
    },
    {
      component: "Git hooks",
      state: probe.hooks === "enabled" ? "ok" : "optional",
      detail: probe.hooks === "enabled" ? ".githooks" : "unset (run `bun run hooks:install` to contribute)",
    },
    {
      component: "Env file",
      state: probe.envFile === "ok" ? "ok" : "optional",
      detail: probe.envFile === "ok" ? ".env present" : ".env absent (created by --apply)",
    },
    {
      component: "Claude OAuth",
      state: hasClaude ? "ok" : hasAnyCredential ? "optional" : "missing",
      detail: hasClaude
        ? `set (${probe.claudeOAuth.join(", ")}); verify with \`bun run runs usage\``
        : "unset (run `bun run setup --token` in your terminal)",
    },
    { component: "Codex login", state: hasCodex ? "ok" : "optional", detail: CODEX_DETAIL[probe.codexAuth] },
    {
      component: "Antigravity CLI",
      state: hasAntigravity ? "ok" : "optional",
      detail: ANTIGRAVITY_DETAIL[probe.antigravityAuth],
    },
    {
      component: "API keys",
      state: apiKeys.length > 0 ? "ok" : "optional",
      detail:
        apiKeys.length > 0
          ? `set (${apiKeys.join(", ")})`
          : "unset (ANTHROPIC_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY)",
    },
    {
      component: "Tools",
      state: probe.rg === "ok" && probe.python3 === "ok" ? "ok" : "optional",
      detail: `rg: ${probe.rg}, python3: ${probe.python3}`,
    },
  ];
  const actions: string[] = [
    ...(!bunOk && probe.bunPin !== null
      ? [`Install pinned Bun: curl -fsSL https://bun.com/install | bash -s "bun-v${probe.bunPin}"`]
      : []),
    ...(probe.wall === "missing-bwrap" ? ["Install bubblewrap: sudo apt-get install -y bubblewrap"] : []),
    ...(probe.wall === "apparmor-restricted"
      ? ["Allow unprivileged userns: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0"]
      : []),
    ...(!depsOk || probe.hooks === "unset" || probe.envFile === "missing"
      ? ["Apply local setup and test OS wall: bun run setup --apply"]
      : []),
    ...(hasAnyCredential ? [] : ["Configure a Claude login in your terminal: bun run setup --token"]),
  ];
  return { ready: bunOk && wallOk && depsOk && hasAnyCredential, rows, actions };
}

export function formatReport(report: SetupReport): string {
  const width = Math.max(...report.rows.map((row) => row.component.length));
  const lines = report.rows.map(
    (row) => `${row.component.padEnd(width)}  ${row.state.padEnd(8)}  ${row.detail}`,
  );
  if (report.actions.length === 0) {
    lines.push(
      "",
      'Ready. Follow README.md ("Run it") to start a --dry-run campaign in a dedicated worktree.',
    );
  } else {
    lines.push(
      "",
      report.ready ? "Ready (recommended next):" : "Next:",
      ...report.actions.map((action) => `  - ${action}`),
    );
  }
  return lines.join("\n");
}

export function ensureEnvFile(root: string): string {
  const target = join(root, ".env");
  if (!existsSync(target)) {
    writeFileSync(target, readFileSync(join(root, ".env.example"), "utf8"), { mode: 0o600, flag: "wx" });
    chmodSync(target, 0o600);
  }
  return target;
}

export function writeEnvFileAtomic(root: string, key: string, value: string): string {
  const target = ensureEnvFile(root);
  const temp = join(root, `.env.tmp.${String(runtimeProcess.pid)}`);
  writeFileSync(temp, upsertEnvValue(readFileSync(target, "utf8"), key, value), { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, target);
  return target;
}

function probeSandbox(platform: string, wallCheck: "untested" | "passed"): WallStatus {
  if (wallCheck === "passed") return "passed";
  if (platform === "darwin") return "darwin";
  if (platform !== "linux") return "unsupported";
  if (Bun.which("bwrap") === null) return "missing-bwrap";
  return zeroExitText(runSync(["sysctl", "-n", "kernel.apparmor_restrict_unprivileged_userns"])) === "1"
    ? "apparmor-restricted"
    : "linux-ready";
}

async function probeDeps(root: string): Promise<BinaryStatus> {
  if (!existsSync(join(root, "node_modules"))) return "missing";
  try {
    (await import("../../src/agent/backends/claude.ts")).claudeExecutable();
    return "ok";
  } catch {
    return "missing";
  }
}

async function probeLocal(root: string, wallCheck: "untested" | "passed"): Promise<SetupProbe> {
  const { env } = runtimeProcess;
  const numbered = Object.entries(env)
    .flatMap(([key, value]) => (hasText(value) && NUMBERED_CLAUDE_TOKEN.test(key) ? [key] : []))
    .toSorted();
  return {
    bunVersion: Bun.version,
    bunPin: readBunPin(root),
    wall: probeSandbox(runtimeProcess.platform, wallCheck),
    deps: await probeDeps(root),
    hooks: gitMaybe(root, "config", "core.hooksPath") === ".githooks" ? "enabled" : "unset",
    envFile: existsSync(join(root, ".env")) ? "ok" : "missing",
    claudeOAuth: hasText(env[CLAUDE_TOKEN]) ? [CLAUDE_TOKEN, ...numbered] : numbered,
    codexAuth: codexAuthStatus(),
    antigravityAuth: antigravityAuthStatus(),
    anthropicApiKey: hasText(env.ANTHROPIC_API_KEY) ? "ok" : "missing",
    geminiApiKey: hasText(env.GEMINI_API_KEY) ? "ok" : "missing",
    openrouterApiKey: hasText(env.OPENROUTER_API_KEY) ? "ok" : "missing",
    rg: Bun.which("rg") === null ? "missing" : "ok",
    python3: Bun.which("python3") === null ? "missing" : "ok",
  };
}

const runStep = (cmd: readonly string[], root: string, env: Env = runtimeProcess.env): Promise<number> =>
  capturedSpawn([...cmd], { cwd: root, env, stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited;

async function applyLocal(root: string): Promise<number> {
  const pin = readBunPin(root);
  if (pin === null) {
    console.error("package.json has no matching packageManager/engines.bun pin.");
    return 1;
  }
  if (Bun.version !== pin) {
    console.error(
      `Bun ${Bun.version} does not match pinned ${pin}. Install it first:\n  curl -fsSL https://bun.com/install | bash -s "bun-v${pin}"`,
    );
    return 1;
  }
  ensureEnvFile(root);
  const steps: readonly (readonly [string, readonly string[], Env | undefined])[] = [
    ["install frozen dependencies", [capturedExecPath, "install", "--frozen-lockfile"], undefined],
    ["enable git hooks", [capturedExecPath, "run", "hooks:install"], undefined],
    [
      "run local OS wall test",
      [capturedExecPath, "run", "test", "--", "test/walled-env.test.ts"],
      { ...runtimeProcess.env, ANA_CHECK_HOST: "here" },
    ],
  ];
  for (const [label, cmd, env] of steps) {
    console.log(`==> ${label}`);
    const code = await runStep(cmd, root, env);
    if (code !== 0) return code;
  }
  console.log(`\n${formatReport(assessSetup(await probeLocal(root, "passed")))}`);
  return 0;
}

async function readHiddenToken(): Promise<string | null> {
  const { stdin, stdout } = runtimeProcess;
  stdout.write("Paste the token (input hidden, then press Enter): ");
  stdin.setRawMode(true);
  stdin.resume();
  try {
    return await new Promise<string | null>((resolve) => {
      let buffer = "";
      function onData(chunk: Buffer) {
        const step = feedHiddenInput(buffer, chunk.toString("utf8"));
        buffer = step.buffer;
        if (step.outcome === "cancel") {
          stdin.off("data", onData);
          resolve(null);
        } else if (step.outcome === "submit") {
          stdin.off("data", onData);
          resolve(step.buffer);
        }
      }
      stdin.on("data", onData);
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
    stdout.write("\n");
  }
}

async function configureToken(root: string): Promise<number> {
  const refused = tokenCommandRefusal(runtimeProcess.stdin.isTTY ? "tty" : "non-tty", runtimeProcess.env);
  if (refused !== null) {
    console.error(refused);
    return 1;
  }
  const binary =
    Bun.which("claude") ??
    (existsSync(join(root, "node_modules"))
      ? (await import("../../src/agent/backends/claude.ts")).claudeExecutable()
      : null);
  if (binary === null) {
    console.error(
      "Neither `claude` nor installed dependencies were found; run `bun run setup --apply` first.",
    );
    return 1;
  }
  console.log("Running `claude setup-token` to open browser authentication...");
  const authCode = await runStep([binary, "setup-token"], root);
  if (authCode !== 0) return authCode;
  const token = await readHiddenToken();
  if (token === null || token === "") {
    console.error("No token saved; .env was not modified.");
    return 1;
  }
  if (!token.startsWith(OAUTH_PREFIX)) {
    console.error(`Expected a token starting with ${OAUTH_PREFIX}; .env was not modified.`);
    return 1;
  }
  writeEnvFileAtomic(root, CLAUDE_TOKEN, token);
  console.log(`Saved ${CLAUDE_TOKEN} to .env (mode 0600). Checking with \`bun run runs usage\`...`);
  const { [CLAUDE_TOKEN]: _stale, ...freshEnv } = runtimeProcess.env;
  return await runStep([capturedExecPath, "run", "runs", "usage"], root, freshEnv);
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      apply: { type: "boolean", default: false },
      token: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE_TEXT);
    return 0;
  }
  if (values.apply && values.token) {
    console.error("pass either --apply or --token, not both");
    return 1;
  }
  if (values.token) return await configureToken(REPO_ROOT);
  if (values.apply) return await applyLocal(REPO_ROOT);
  const report = assessSetup(await probeLocal(REPO_ROOT, "untested"));
  console.log(formatReport(report));
  return report.ready ? 0 : 1;
}

if (import.meta.main) runtimeProcess.exitCode = await main();
