import { existsSync, readFileSync, statSync } from "../../src/meta/filesystem.ts";
import { hostTool } from "../../src/meta/host-tool.ts";
import { keyIfDefined } from "../../src/meta/optional-key.ts";
import { runtimeProcess } from "../../src/meta/process.ts";
import { CAPTURE_MAX_BYTES, runTextSyncOrThrow } from "../../src/meta/subprocess.ts";
import { scanText, WAIVER } from "./rules.ts";
import type { SecretHit } from "./rules.ts";

const ENV_FILE = /(?:^|\/)\.env(?:\.|$)/u;
const ENV_TEMPLATE = /(?:^|\/)\.env\.(?:[\w-]+\.)?(?:example|sample|template|dist)$/u;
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

export const refusedPath = (path: string): boolean => ENV_FILE.test(path) && !ENV_TEMPLATE.test(path);
const scannable = (path: string): boolean => !SKIP_CONTENT.some((skip) => skip.test(path));

export function scanAdded(range: readonly string[], cwd?: string): ScanResult {
  const refusedPaths = git(["diff", ...range, "--name-only", "--diff-filter=ACMR"], cwd)
    .split("\n")
    .filter((path) => path !== "" && refusedPath(path));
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
    const hunk = /^@@ -\d+(?:,\d+)? \+(?<num>\d+)/u.exec(row);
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
  return { hits, refusedPaths: tracked.filter(refusedPath) };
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
