import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync } from "../../meta/filesystem.ts";
import { capturedJsonParse } from "../../meta/json-runtime.ts";
import { asArray, asRecord, isNumber, isString, type JsonObject, textOf } from "../../meta/json-shape.ts";
import { homedir, tmpdir } from "../../meta/os.ts";
import { runtimeProcess } from "../../meta/process.ts";
import { dirname, join } from "../../meta/path.ts";
import { decodeOutput, runSync, SECRET_ENV_NAME, splitSecretEnv } from "../../meta/subprocess.ts";
import { hasText } from "../../meta/text.ts";

export const CODEX = "openai-codex";
export const CODEX_AUTH = "auth.json";
export const CODEX_AUTH_ENV = "CODEX_AUTH_TOKEN_JSON";
export type CodexAuthState = "ready" | "expired" | "missing" | "invalid";
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const codexAuthFile = () => join(Bun.env.CODEX_HOME ?? join(homedir(), ".codex"), CODEX_AUTH);
const inlineCodexAuth = () => {
  const raw = Bun.env[CODEX_AUTH_ENV];
  return raw !== undefined && raw.trim() !== "" ? raw : null;
};
export const hasCodexAuth = (): boolean => inlineCodexAuth() !== null || existsSync(codexAuthFile());

function parseCodexAuth(raw: string, source: string) {
  const tokens = asRecord(asRecord(capturedJsonParse(raw))?.tokens) ?? {};
  const { access_token: access, refresh_token: refresh, account_id } = tokens;
  if (!isString(access) || !isString(refresh)) throw new Error(`${source} holds no ChatGPT login`);
  const claims = asRecord(
    capturedJsonParse(Buffer.from(access.split(".")[1] ?? "", "base64url").toString("utf8")),
  );
  if (!isNumber(claims?.exp)) throw new Error(`${source}: the access token carries no expiry`);
  const auth = asRecord(claims["https://api.openai.com/auth"]);
  const profile = asRecord(claims["https://api.openai.com/profile"]);
  const account =
    [account_id, auth?.chatgpt_account_id, auth?.chatgpt_user_id, claims.sub, claims.email, profile?.email]
      .find((v): v is string => isString(v) && v.trim() !== "")
      ?.trim() ?? null;
  return { credential: { type: "oauth" as const, access, refresh, expires: claims.exp * 1000 }, account };
}

export function codexCredential() {
  const inline = inlineCodexAuth();
  const file = codexAuthFile();
  if (inline === null) return parseCodexAuth(readFileSync(file, "utf8"), file).credential;
  const env = parseCodexAuth(inline, CODEX_AUTH_ENV);
  try {
    const disk = parseCodexAuth(readFileSync(file, "utf8"), file);
    const same = disk.account !== null && disk.account === env.account;
    return same && disk.credential.expires > env.credential.expires ? disk.credential : env.credential;
  } catch {
    return env.credential;
  }
}

export function codexAuthStatus(now = Date.now()): CodexAuthState {
  if (!hasCodexAuth()) return "missing";
  try {
    return codexCredential().expires - REFRESH_MARGIN_MS > now ? "ready" : "expired";
  } catch {
    return "invalid";
  }
}

export const ANTIGRAVITY_PROVIDER = "antigravity";
const CLI_ENV = "ANA_ANTIGRAVITY_CLI";
const USAGE_TIMEOUT_MS = 10_000;
const LOGIN_FOLDERS = [".gemini/antigravity-cli", "Library/Keychains", ".local/share/keyrings"];

export type AntigravityAuthState = "ready" | "unauthenticated" | "missing" | "invalid";

export function servedByAntigravity(provider: string): boolean {
  return provider === ANTIGRAVITY_PROVIDER;
}

const OWN_SEARCH = new Map([
  ["claude", "WebSearch"],
  ["claude-api", "WebSearch"],
  [CODEX, "web_search"],
  [ANTIGRAVITY_PROVIDER, "search_web"],
]);
export const usesExternalWebSearch = (provider: string): boolean => !OWN_SEARCH.has(provider);
export const webSearchOf = (provider: string, external: boolean | undefined): string | null =>
  OWN_SEARCH.get(provider) ?? (external === true ? "web_search" : null);

export function antigravityVendor(modelId: string): "google" | "anthropic" | null {
  return modelId.startsWith("gemini-") ? "google" : modelId.startsWith("claude-") ? "anthropic" : null;
}

export function antigravityExecutable(override?: string | null): string | null {
  if (override !== undefined) return hasText(override) ? override : null;
  const fromEnv = runtimeProcess.env[CLI_ENV]?.trim();
  return hasText(fromEnv) ? fromEnv : Bun.which("agy");
}

export function parseJsonObject(text: string): JsonObject | null {
  try {
    return asRecord(capturedJsonParse(text));
  } catch {
    return null;
  }
}

export const isLoginVariable = (name: string): boolean => SECRET_ENV_NAME.test(name);

export function antigravityEnv(
  overrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const { clean } = splitSecretEnv(runtimeProcess.env);
  return Object.fromEntries(
    Object.entries({ ...clean, ...overrides }).filter(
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
  const detail = `${textOf(parsed?.error)} ${stderr} ${stdout}`;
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
  const pattern = antigravityVendor(modelId) === "anthropic" ? /claude|gpt/iu : /gemini/iu;
  const resets = readAntigravityUsage(executable, env)
    .groups.filter((group) => pattern.test(textOf(group.name)))
    .flatMap((group) => asArray(group.buckets).map(asRecord))
    .filter((bucket) => isNumber(bucket?.remaining_fraction) && bucket.remaining_fraction <= 0)
    .map((bucket) => Date.parse(textOf(bucket?.reset_time)))
    .filter(Number.isFinite);
  const last = Math.max(...resets);
  return Number.isFinite(last) ? Math.ceil(last / 1000) : null;
}

export function stageAntigravityHome(realHome = homedir()) {
  const isolated = mkdtempSync(join(tmpdir(), "ana-agy-home-"));
  mkdirSync(join(isolated, ".gemini", "config"), { recursive: true });
  for (const kept of LOGIN_FOLDERS.filter((each) => existsSync(join(realHome, each)))) {
    mkdirSync(dirname(join(isolated, kept)), { recursive: true });
    symlinkSync(join(realHome, kept), join(isolated, kept));
  }
  return isolated;
}
