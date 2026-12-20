import { boundText } from "../../src/meta/bounded-text.ts";
import { existsSync, readFileSync, statSync } from "../../src/meta/filesystem.ts";
import { hostTool } from "../../src/meta/host-tool.ts";
import { keyIfDefined } from "../../src/meta/optional-key.ts";
import { isPrivateEnvPath } from "../../src/meta/path-segment.ts";
import { runtimeProcess } from "../../src/meta/process.ts";
import { CAPTURE_MAX_BYTES, runTextSyncOrThrow } from "../../src/meta/subprocess.ts";

interface SecretRule {
  id: string;
  what: string;
  pattern: RegExp;
  valueGroup?: number;
  ignoreValue?: (value: string) => boolean;
}

const PLACEHOLDER =
  /fake|dummy|example|sample|placeholder|redacted|scrubbed|changeme|change-me|secret|password|passwd|hunter2|deadbeef|foo|bar|baz|todo|xxx|1234|test|\bnone\b|\bnull\b|\byour\b|your[-_]|\.\.\.|\$\{|\{\{|<[A-Za-z]/iu;
const PLACEHOLDER_USER =
  /^(?:example|user|someone|other|you|me|dev|host|test|demo|alice|bob|x|runner|ubuntu|ci|root|shared|ignored)$/iu;
const REPEATED = /(?<char>.)\k<char>{5,}/u;

const RULES: readonly SecretRule[] = [
  {
    id: "url-credentials",
    what: "credentials embedded in a URL",
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@"']+:([^/\s@"']{4,})@/giu,
    valueGroup: 1,
  },
  {
    id: "json-web-token",
    what: "a JSON Web Token",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
  },
  {
    id: "provider-key",
    what: "a provider API key or access token",
    pattern:
      /\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|glpat|xox[baprs]|shpat|dop_v1)[-_][A-Za-z0-9_-]{12,}/gu,
  },
  {
    id: "aws-access-key-id",
    what: "an AWS access key id",
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/gu,
  },
  { id: "google-api-key", what: "a Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/gu },
  {
    id: "private-key-block",
    what: "a private key block",
    pattern: /-----BEGIN (?:RSA |DSA |EC |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/gu,
  },
  {
    id: "secret-assignment",
    what: "a credential-named field assigned a literal",
    pattern:
      /["'`]?\b([A-Za-z0-9_-]*(?:api[_-]?key|apikey|secret|token|passwd|password|credential|private[_-]?key)[A-Za-z0-9_-]*)["'`]?\s*[:=]\s*["'`]([^"'`\n]{8,})["'`]/giu,
    valueGroup: 2,
  },
  {
    id: "local-home-path",
    what: "a machine-local home directory path",
    pattern: /(?<=^|[\s"'`=:(,;])\/(?:Users|home)\/([A-Za-z0-9._-]+)(?=[/"'`\s:;,)\]}]|$)/gu,
    valueGroup: 1,
    ignoreValue: (value) => PLACEHOLDER_USER.test(value),
  },
];

const WAIVER = "secret-scan-allow";

interface SecretHit {
  path: string;
  line: number;
  rule: string;
  what: string;
  masked: string;
}

function isWordy(value: string): boolean {
  if (!/^[A-Za-z][A-Za-z_\-. ]*$/u.test(value)) return false;
  if (value !== value.toLowerCase() && value !== value.toUpperCase()) return false;
  return value.length < 16 || /[-_. ]/u.test(value);
}

function scanLine(path: string, line: number, text: string): SecretHit[] {
  if (text.includes(WAIVER)) return [];
  const hits: SecretHit[] = [];
  for (const rule of RULES) {
    for (const match of text.matchAll(rule.pattern)) {
      const value = match[rule.valueGroup ?? 0] ?? "";
      const ignored =
        rule.ignoreValue?.(value) ?? (PLACEHOLDER.test(value) || REPEATED.test(value) || isWordy(value));
      if (ignored) continue;
      const whole = match[0] ?? value;
      const mask = `[redacted ${value.length} chars]`;
      const redacted = whole ? text.replaceAll(whole, value ? whole.replace(value, mask) : mask) : text;
      hits.push({ path, line, rule: rule.id, what: rule.what, masked: boundText(redacted, 200).shown });
    }
  }
  return hits;
}

export function scanText(path: string, text: string): SecretHit[] {
  return text
    .split("\n")
    .flatMap((line, index) => scanLine(path, index + 1, line.length > 4000 ? line.slice(0, 4000) : line));
}

const SKIP_CONTENT = [/\.lock$/u, /\.min\.js$/u, /\.map$/u];

interface ScanResult {
  hits: SecretHit[];
  refusedPaths: string[];
}

const git = (args: string[], cwd?: string): string =>
  runTextSyncOrThrow([hostTool("git"), "-c", "core.quotePath=false", ...args], {
    ...keyIfDefined("cwd", cwd),
    maxBuffer: CAPTURE_MAX_BYTES,
  });

const scannable = (path: string): boolean => !SKIP_CONTENT.some((skip) => skip.test(path));

export function scanAdded(range: readonly string[], cwd?: string): ScanResult {
  const refusedPaths = git(["diff", ...range, "--name-only", "--diff-filter=ACMR"], cwd)
    .split("\n")
    .filter(isPrivateEnvPath);
  const diff = git(["diff", ...range, "--unified=0", "--no-color", "--diff-filter=ACMR"], cwd);
  const hits: SecretHit[] = [];
  let path = "";
  let line = 0;
  for (const row of diff.split("\n")) {
    if (row.startsWith("+++ ")) {
      const named = row.slice(4).trim();
      path = named === "/dev/null" ? "" : named.replace(/^b\//u, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/u.exec(row);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (!row.startsWith("+")) continue;
    if (path && scannable(path)) {
      for (const hit of scanText(path, row.slice(1))) hits.push({ ...hit, line });
    }
    line += 1;
  }
  return { hits, refusedPaths };
}

function scanTree(): ScanResult {
  const tracked = git(["ls-files"]).split("\n").filter(Boolean);
  const hits: SecretHit[] = [];
  for (const path of tracked.filter(scannable)) {
    if (!existsSync(path) || !statSync(path).isFile()) continue;
    const text = readFileSync(path, "utf8");
    if (!text.includes("\0")) hits.push(...scanText(path, text));
  }
  return { hits, refusedPaths: tracked.filter(isPrivateEnvPath) };
}

export function report(hits: SecretHit[], refusedPaths: string[]): string {
  return [
    ...refusedPaths.map((path) => `  ${path}: a dotenv file may not be committed — it is a credential store`),
    ...hits.flatMap((hit) => [`  ${hit.path}:${hit.line}: ${hit.what} (${hit.rule})`, `    ${hit.masked}`]),
  ].join("\n");
}

function main(): void {
  const staged = Bun.argv.includes("--staged");
  const { hits, refusedPaths } = staged ? scanAdded(["--cached"]) : scanTree();
  const subject = staged ? "the staged change" : "the tracked tree";
  if (hits.length === 0 && refusedPaths.length === 0) {
    console.log(`secret scan: ${subject} carries no credential-shaped literal`);
    return;
  }
  console.error(`secret scan: ${hits.length + refusedPaths.length} finding(s) in ${subject}`);
  console.error(`${report(hits, refusedPaths)}\n`);
  console.error(
    [
      "Remove the value, or — if it is a fixture — make it obviously not a credential:",
      "assemble it from parts at run time, or add the word `fake` to it. A line that must",
      `keep its literal shape carries \`${WAIVER}\` in a comment, stating the decision in the diff.`,
      "A value that leaves the machine is public.",
    ].join("\n"),
  );
  runtimeProcess.exitCode = 1;
}

if (Bun.argv[1]?.endsWith("scan.ts") === true) main();
