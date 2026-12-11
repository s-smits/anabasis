import { boundText } from "../../src/meta/bounded-text.ts";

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
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@"']+:(?<secret>[^/\s@"']{4,})@/giu,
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
  {
    id: "google-api-key",
    what: "a Google API key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/gu,
  },
  {
    id: "private-key-block",
    what: "a private key block",
    pattern: /-----BEGIN (?:RSA |DSA |EC |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/gu,
  },
  {
    id: "secret-assignment",
    what: "a credential-named field assigned a literal",
    pattern:
      /["'`]?\b(?<name>[A-Za-z0-9_-]*(?:api[_-]?key|apikey|secret|token|passwd|password|credential|private[_-]?key)[A-Za-z0-9_-]*)["'`]?\s*[:=]\s*["'`](?<value>[^"'`\n]{8,})["'`]/giu,
    valueGroup: 2,
  },
  {
    id: "local-home-path",
    what: "a machine-local home directory path",
    pattern: /(?<=^|[\s"'`=:(,;])\/(?:Users|home)\/(?<user>[A-Za-z0-9._-]+)(?=[/"'`\s:;,)\]}]|$)/gu,
    valueGroup: 1,
    ignoreValue: (value) => PLACEHOLDER_USER.test(value),
  },
];

export const WAIVER = "secret-scan-allow";

export interface SecretHit {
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
