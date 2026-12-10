import type { OAuthCredential } from "@earendil-works/pi-ai";
import { existsSync, readFileSync } from "../../meta/filesystem.ts";
import { capturedJsonParse } from "../../meta/json-runtime.ts";
import { asRecord, isNumber, isString } from "../../meta/json-shape.ts";
import { homedir } from "../../meta/os.ts";
import { join } from "../../meta/path.ts";

export type CodexAuthState = "ready" | "expired" | "missing" | "invalid";

export const CODEX_AUTH = "auth.json";
export const CODEX_AUTH_ENV = "CODEX_AUTH_TOKEN_JSON";

function codexAuthFile(): string {
  return join(Bun.env.CODEX_HOME ?? join(homedir(), ".codex"), CODEX_AUTH);
}

function inlineCodexAuth(): string | null {
  const raw = Bun.env[CODEX_AUTH_ENV];
  return raw !== undefined && raw.trim() !== "" ? raw : null;
}

export function hasCodexAuth(): boolean {
  return inlineCodexAuth() !== null || existsSync(codexAuthFile());
}

export function codexCredential(): OAuthCredential {
  const inline = inlineCodexAuth();
  const source = inline === null ? codexAuthFile() : CODEX_AUTH_ENV;
  const raw = inline ?? readFileSync(source, "utf8");
  const tokens = asRecord(asRecord(capturedJsonParse(raw))?.tokens);
  const access = tokens?.access_token;
  const refresh = tokens?.refresh_token;
  if (!isString(access) || !isString(refresh)) throw new Error(`${source} holds no ChatGPT login`);
  const claims = asRecord(
    capturedJsonParse(Buffer.from(access.split(".")[1] ?? "", "base64url").toString("utf8")),
  );
  const expires = claims?.exp;
  if (!isNumber(expires)) throw new Error(`${source}: the access token carries no expiry`);
  return { type: "oauth", access, refresh, expires: expires * 1000 };
}

const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export function codexAuthStatus(now = Date.now()): CodexAuthState {
  if (!hasCodexAuth()) return "missing";
  try {
    return codexCredential().expires - REFRESH_MARGIN_MS > now ? "ready" : "expired";
  } catch {
    return "invalid";
  }
}
