import type { OAuthCredential } from "@earendil-works/pi-ai";
import { existsSync, readFileSync } from "../../meta/filesystem.ts";
import { capturedJsonParse } from "../../meta/json-runtime.ts";
import { asRecord, isNumber, isString } from "../../meta/json-shape.ts";
import { homedir } from "../../meta/os.ts";
import { join } from "../../meta/path.ts";

export type CodexAuthState = "ready" | "expired" | "missing" | "invalid";

export const CODEX_AUTH = "auth.json";
export const CODEX_AUTH_ENV = "CODEX_AUTH_TOKEN_JSON";
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

const codexAuthFile = () => join(Bun.env.CODEX_HOME ?? join(homedir(), ".codex"), CODEX_AUTH);
const inlineCodexAuth = () => {
  const raw = Bun.env[CODEX_AUTH_ENV];
  return raw !== undefined && raw.trim() !== "" ? raw : null;
};

export const hasCodexAuth = (): boolean => inlineCodexAuth() !== null || existsSync(codexAuthFile());

function parseCodexAuth(
  raw: string,
  source: string,
): { credential: OAuthCredential; account: string | null } {
  const tokens = asRecord(asRecord(capturedJsonParse(raw))?.tokens);
  const [access, refresh] = [tokens?.access_token, tokens?.refresh_token];
  if (!isString(access) || !isString(refresh)) throw new Error(`${source} holds no ChatGPT login`);
  const claims = asRecord(
    capturedJsonParse(Buffer.from(access.split(".")[1] ?? "", "base64url").toString("utf8")),
  );
  if (!isNumber(claims?.exp)) throw new Error(`${source}: the access token carries no expiry`);
  const auth = asRecord(claims["https://api.openai.com/auth"]);
  const profile = asRecord(claims["https://api.openai.com/profile"]);
  const account =
    [
      tokens?.account_id,
      auth?.chatgpt_account_id,
      auth?.chatgpt_user_id,
      claims.sub,
      claims.email,
      profile?.email,
    ]
      .find((v): v is string => isString(v) && v.trim() !== "")
      ?.trim() ?? null;
  return { credential: { type: "oauth", access, refresh, expires: claims.exp * 1000 }, account };
}

export function codexCredential(): OAuthCredential {
  const inline = inlineCodexAuth();
  const file = codexAuthFile();
  if (inline === null) return parseCodexAuth(readFileSync(file, "utf8"), file).credential;
  const env = parseCodexAuth(inline, CODEX_AUTH_ENV);
  if (env.account === null || !existsSync(file)) return env.credential;
  try {
    const disk = parseCodexAuth(readFileSync(file, "utf8"), file);
    return disk.account === env.account && disk.credential.expires > env.credential.expires
      ? disk.credential
      : env.credential;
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
