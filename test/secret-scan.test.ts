import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { gitText } from "../src/meta/git.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join as joinPath } from "../src/meta/path.ts";
import { scanText } from "../tools/secrets/rules.ts";
import { refusedPath, report, scanAdded } from "../tools/secrets/scan.ts";

const join = (...parts: string[]): string => parts.join("");
const b64url = (value: string): string =>
  new TextEncoder().encode(value).toBase64({ alphabet: "base64url", omitPadding: true });
const URL_CREDS = join("post", "gres", "://", "user", ":", "p4", "ss", "@", "db.host:5432/app");
const JWT = [b64url('{"alg":"HS256","typ":"JWT"}'), b64url('{"sub":"1234"}'), b64url("sig-fixture")].join(
  ".",
);
const GITHUB_PAT = ["ghp", "16C7e42F292c6912E7710c838347Ae178B4a"].join("_");
const SHORT_URL = join("post", "gres", "://", "u", ":", "p", "@", "example.test/db");

const MUST_FIRE: readonly (readonly [string, string])[] = [
  ["url-credentials", `DB: "${URL_CREDS}"`],
  ["json-web-token", `APP_JWT: "${JWT}"`],
  ["provider-key", `Authorization: Bearer ${join("sk-ant-api03-", "Xy7Qm2Lp9RtVw4Zc8Nb1Hj6Kd3Gs0Ge5")}`],
  ["provider-key", `const token = "${GITHUB_PAT}"`],
  ["aws-access-key-id", `aws: "${join("AKIA", "5J3KLMNOPQRSTUVW")}"`],
  ["private-key-block", join("-----BEGIN RSA PRIVATE ", "KEY-----")],
  ["secret-assignment", `const apiKey = ${JSON.stringify(join("9f8c2b1e4d7a", "6f3c0b5e8d1a", "2c4f6b9e"))}`],
  ["local-home-path", `const cwd = "${join("/", "Users", "/", "jdoe99", "/Developer/proj")}";`],
  ["local-home-path", `const cwd = "${join("/", "home", "/", "jdoe99", "/work/proj")}";`],
  ["local-home-path", `HOME="${join("/", "Users", "/", "bart99")}"`],
];

const MUST_NOT_FIRE: readonly string[] = [
  'apiKeyEnv: "OPENROUTER_API_KEY",',
  'ANTHROPIC_API_KEY: "ambient-key",',
  'native: { secret: "RAW-NATIVE-MARKER" }',
  `fixture("url ${SHORT_URL}")`,
  'OPENROUTER_API_KEY: "sk-or-fake000000000000",',
  "const token = process.env.ANTHROPIC_API_KEY;",
  'url: "https://api.example.com/v1"',
  `const demo = "${join("/", "Users", "/", "example", "/project")}";`,
  `const demo2 = "${join("/", "home", "/", "user", "/project")}";`,
  `const shared = "${join("/", "Users", "/", "Shared", "/data")}";`,
  `const nested = "/tmp/solve-\${seat}${join("/", "home", "/", "jdoe99", "/private")}";`,
];

describe("secret scan rules", () => {
  it("reports every credential shape, naming the rule that fired", () => {
    for (const [rule, line] of MUST_FIRE) {
      const hits = scanText("fixture.ts", line);
      expect(
        hits.map((h) => h.rule),
        line,
      ).toContain(rule);
    }
  });

  it("stays quiet on env var names, markers, and declared fakes", () => {
    for (const line of MUST_NOT_FIRE) {
      expect(scanText("fixture.ts", line), line).toEqual([]);
    }
    const shortName = scanText(
      "test/example.test.ts",
      `const edited = "${join("/", "Users", "/", "ed", "/work")}";`,
    );
    expect(shortName.map((h) => h.rule)).toEqual(["local-home-path"]);
    expect(shortName[0]?.masked).toContain('const edited = "/Users/[redacted 2 chars]/work"');
  });

  it("redacts before it bounds, so a credential across the display bound leaves no part behind", () => {
    const [hit] = scanText("fixture.ts", `const token = "${"a ".repeat(90)}${GITHUB_PAT}"`);
    expect(hit?.masked).not.toContain(GITHUB_PAT.slice(0, 4));
    expect(hit?.masked).toContain("bytes omitted]");
  });

  it("refuses a dotenv file by path, and admits its template", () => {
    expect(refusedPath(".env")).toBe(true);
    expect(refusedPath("tools/login/.env.local")).toBe(true);
    expect(refusedPath(".env.example")).toBe(false);
    expect(refusedPath(".env.runs.example")).toBe(false);
    expect(refusedPath(".env.runs")).toBe(true);
    expect(refusedPath("src/backends/env.ts")).toBe(false);
  });

  it("scans staged git additions, refusing dotenv files and formatting masked credential hits", () => {
    const repo = mkdtempSync(joinPath(tmpdir(), "ana-secret-scan-"));
    try {
      gitText(repo, "init", "-q");
      gitText(repo, "config", "user.name", "Test");
      gitText(repo, "config", "user.email", "test@example.com");
      writeFileSync(joinPath(repo, "clean.ts"), "export const ok = 1;\n");
      gitText(repo, "add", "clean.ts");
      gitText(repo, "commit", "-q", "-m", "init");

      writeFileSync(joinPath(repo, ".env"), "SECRET=1\n");
      writeFileSync(joinPath(repo, ".env.example"), "SECRET=placeholder\n");
      writeFileSync(joinPath(repo, "leak.ts"), `const pat = "${GITHUB_PAT}";\n`);
      gitText(repo, "add", ".env", ".env.example", "leak.ts");

      const { hits, refusedPaths } = scanAdded(["--cached"], repo);
      expect(refusedPaths).toEqual([".env"]);
      expect(hits.map(({ path, rule }) => [path, rule])).toEqual([["leak.ts", "provider-key"]]);
      const text = report(hits, refusedPaths);
      expect(text).toContain(".env: a dotenv file may not be committed");
      expect(text).toContain("leak.ts:1:");
      expect(text).not.toContain(GITHUB_PAT);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
