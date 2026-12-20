import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "../../meta/filesystem.ts";
import { capturedJsonParse } from "../../meta/json-runtime.ts";
import { asNumber, asRecord, asString, type JsonObject } from "../../meta/json-shape.ts";
import { homedir, tmpdir } from "../../meta/os.ts";
import { dirname, join } from "../../meta/path.ts";
import { runtimeProcess } from "../../meta/process.ts";
import { decodeOutput, runSync } from "../../meta/subprocess.ts";
import { hasText } from "../../meta/text.ts";

export const ANTIGRAVITY_PROVIDER = "antigravity";
const CLI_ENV = "ANA_ANTIGRAVITY_CLI";
const USAGE_TIMEOUT_MS = 10_000;
const LOGIN_VARIABLE = /_(?:KEY|OAUTH_TOKEN\d*|AUTH_TOKEN_JSON)$/u;

export type AntigravityAuthState = "ready" | "unauthenticated" | "missing" | "invalid";

export function servedByAntigravity(provider: string): boolean {
  return provider === ANTIGRAVITY_PROVIDER;
}

export function usesExternalWebSearch(provider: string): boolean {
  return provider !== "claude" && provider !== "claude-api" && !servedByAntigravity(provider);
}

export function antigravityVendor(modelId: string): "google" | "anthropic" | null {
  return modelId.startsWith("gemini-") ? "google" : modelId.startsWith("claude-") ? "anthropic" : null;
}

export function antigravityExecutable(override?: string | null): string | null {
  if (override !== undefined) return hasText(override) ? override : null;
  const fromEnv = runtimeProcess.env[CLI_ENV]?.trim();
  return hasText(fromEnv) ? fromEnv : Bun.which("agy");
}

export function parseJsonObject(text: string): JsonObject | null {
  if (text === "") return null;
  try {
    return asRecord(capturedJsonParse(text));
  } catch {
    return null;
  }
}

export const isLoginVariable = (name: string): boolean => LOGIN_VARIABLE.test(name);

export function antigravityEnv(
  overrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const inherited = Object.entries(runtimeProcess.env).filter(([name]) => !isLoginVariable(name));
  return Object.fromEntries(
    Object.entries({ ...Object.fromEntries(inherited), ...overrides }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

function readAntigravityUsage(
  executable: string | null,
  env?: Parameters<typeof antigravityEnv>[0],
): { readonly state: AntigravityAuthState; readonly groups: readonly JsonObject[] } {
  if (executable === null) return { state: "missing", groups: [] };
  const result = runSync([executable, "usage", "--json"], {
    env: antigravityEnv(env),
    timeout: USAGE_TIMEOUT_MS,
  });
  const stdout = decodeOutput(result.stdout).trim();
  const stderr = decodeOutput(result.stderr).trim();
  if (result.exitCode === null && /not found|ENOENT|cannot find/iu.test(stderr)) {
    return { state: "missing", groups: [] };
  }
  const parsed = parseJsonObject(stdout);
  if (result.exitCode === 0 && parsed?.status === "SUCCESS") {
    const rawGroups = asRecord(asRecord(parsed.command)?.data)?.groups;
    const groups = Array.isArray(rawGroups)
      ? rawGroups.map(asRecord).filter((entry): entry is JsonObject => entry !== null)
      : [];
    return { state: "ready", groups };
  }
  const detail = `${asString(parsed?.error) ?? ""} ${stderr} ${stdout}`;
  const state: AntigravityAuthState =
    /auth(?:entication)?\s+required|not\s+authenticated|sign\s+in|log\s*in/iu.test(detail)
      ? "unauthenticated"
      : "invalid";
  return { state, groups: [] };
}

export function antigravityAuthStatus(executable?: string | null): AntigravityAuthState {
  return readAntigravityUsage(antigravityExecutable(executable)).state;
}

export function antigravityDepletedResetUnix(
  modelId: string,
  executable: string,
  env?: Parameters<typeof antigravityEnv>[0],
): number | null {
  const read = readAntigravityUsage(executable, env);
  if (read.state !== "ready") return null;
  const pattern = antigravityVendor(modelId) === "anthropic" ? /claude|gpt/iu : /gemini/iu;
  const latest = read.groups
    .filter((group) => pattern.test(asString(group.name) ?? ""))
    .flatMap((group) => (Array.isArray(group.buckets) ? group.buckets : []))
    .map(asRecord)
    .filter(
      (bucket): bucket is JsonObject => bucket !== null && (asNumber(bucket.remaining_fraction) ?? 1) <= 0,
    )
    .map((bucket) => Date.parse(asString(bucket.reset_time) ?? ""))
    .filter(Number.isFinite)
    .toSorted((a, b) => b - a)[0];
  return latest === undefined ? null : Math.ceil(latest / 1000);
}

export function stageAntigravityHome(): { readonly home: string; readonly cleanup: () => void } {
  const realHome = homedir();
  const isolated = mkdtempSync(join(tmpdir(), "ana-agy-home-"));
  mkdirSync(join(isolated, ".gemini", "config"), { recursive: true });
  const linkIfPresent = (...segments: readonly string[]) => {
    const source = join(realHome, ...segments);
    if (!existsSync(source)) return;
    const target = join(isolated, ...segments);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(source, target);
  };
  linkIfPresent(".gemini", "antigravity-cli");
  if (runtimeProcess.platform === "darwin") linkIfPresent("Library", "Keychains");
  if (runtimeProcess.platform === "linux") linkIfPresent(".local", "share", "keyrings");
  return {
    home: isolated,
    cleanup: () => {
      rmSync(isolated, { recursive: true, force: true });
    },
  };
}
