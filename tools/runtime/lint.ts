import { byFrequency } from "../../src/meta/tally.ts";
import { plural } from "../../src/meta/text.ts";
import { existsSync } from "../../src/meta/filesystem.ts";
import { parseJsonAs } from "../../src/meta/json-runtime.ts";
import { runtimeProcess } from "../../src/meta/process.ts";
import { runSync, zeroExitText } from "../../src/meta/subprocess.ts";
import {
  ledgerOnDisk,
  siteExcerpt,
  siteId,
  staleLedgerProblems,
  TREE_RULE_PREFIX,
  unanswerable,
} from "../oxlint/not-slop-ledger.ts";
import { PLUGINS } from "../oxlint/plugins.ts";
import { renderedExamples, ruleExamples } from "../oxlint/rule-examples.ts";

const ROOTS = ["src", "tools", "vendor", "test", "packages", ".claude", "studies"];
const ROOT = new URL("../..", import.meta.url).pathname;
export const OXLINT_BINARY = "node_modules/oxlint/bin/oxlint";
const OPTIONAL_PLUGINS = new Set(PLUGINS.keys());
const DISABLE_RULES = /(?:oxlint|eslint)-disable(?:-next-line|-line)?\b(.*?)(?:--|\*\/|$)/su;
const SITES_CACHE = "ana/lint-sites.json";

export interface Diagnostic {
  message: string;
  code?: string;
  severity: string;
  help?: string;
  filename: string;
  labels?: { span: { offset: number; length: number; line: number; column: number } }[];
}

export interface LintSite {
  id: string;
  rule: string;
  path: string;
  line: number;
  excerpt: string;
}

export function tsgolintPath(): string {
  const platform = `${runtimeProcess.platform}-${runtimeProcess.arch}`;
  const specifier = `@oxlint-tsgolint/${platform}/tsgolint`;
  try {
    return Bun.resolveSync(specifier, import.meta.dir);
  } catch {
    throw new Error(
      `the type-aware rules need ${specifier}, which this install does not carry. ` +
        `Add the platform package for ${platform} or run one frozen install.`,
    );
  }
}

export async function oxlintDiagnostics(
  args: readonly string[],
): Promise<{ diagnostics: Diagnostic[]; exitCode: number }> {
  const child = Bun.spawn({
    cmd: [runtimeProcess.execPath, OXLINT_BINARY, "-f", "json", ...args],
    cwd: ROOT,
    env: { ...Bun.env, OXLINT_TSGOLINT_PATH: tsgolintPath() },
    stdout: "pipe",
    stderr: "inherit",
  });
  const text = await new Response(child.stdout).text();
  const exitCode = await child.exited;
  if (!text.startsWith("{")) throw new Error(`oxlint produced no json (exit ${exitCode})`);
  return { diagnostics: parseJsonAs<{ diagnostics: Diagnostic[] }>(text).diagnostics, exitCode };
}

function ruleOf(diagnostic: Diagnostic): string {
  const match = /^([\w-]+)\(([\w-]+)\)$/u.exec(diagnostic.code ?? "");
  return match === null ? (diagnostic.code ?? "") : `${match[1]}/${match[2]}`;
}

export function lintSite(diagnostic: Diagnostic, bytes: Uint8Array): LintSite | null {
  const rule = ruleOf(diagnostic);
  if (unanswerable(rule) !== null) return null;
  const span = diagnostic.labels?.[0]?.span;
  const decoder = new TextDecoder();
  const line = span === undefined ? "" : (decoder.decode(bytes).split("\n")[span.line - 1] ?? "");
  const head =
    span === undefined
      ? ""
      : (decoder.decode(bytes.subarray(span.offset, span.offset + span.length)).split("\n")[0] ?? "");
  const path = diagnostic.filename;
  return {
    id: siteId(rule, [{ path, text: `${line}\n${head}` }]),
    rule,
    path,
    line: span?.line ?? 0,
    excerpt: siteExcerpt([{ path, text: line }]),
  };
}

export function optionalFinding(diagnostic: Diagnostic, bytes: Uint8Array): boolean {
  const plugin = /^([\w-]+)\(/u.exec(diagnostic.code ?? "")?.[1];
  if (plugin !== undefined) return OPTIONAL_PLUGINS.has(plugin);
  const span = diagnostic.labels?.[0]?.span;
  if (span === undefined) return false;
  const text = new TextDecoder().decode(bytes.subarray(span.offset, span.offset + span.length));
  const rules = (DISABLE_RULES.exec(text)?.[1] ?? text).split(/[\s,]+/u).filter(Boolean);
  return rules.length > 0 && rules.every((rule) => OPTIONAL_PLUGINS.has(rule.split("/")[0] ?? ""));
}

export async function withSites(
  diagnostics: readonly Diagnostic[],
): Promise<{ diagnostic: Diagnostic; site: LintSite | null; optional: boolean }[]> {
  const files = new Map<string, Promise<Uint8Array>>();
  return Promise.all(
    diagnostics.map(async (diagnostic) => {
      const bytes = files.get(diagnostic.filename) ?? Bun.file(`${ROOT}/${diagnostic.filename}`).bytes();
      files.set(diagnostic.filename, bytes);
      const text = await bytes;
      return { diagnostic, site: lintSite(diagnostic, text), optional: optionalFinding(diagnostic, text) };
    }),
  );
}

function rendered(diagnostic: Diagnostic, site: LintSite | null): string {
  const span = diagnostic.labels?.[0]?.span;
  const at = `${diagnostic.filename}:${span?.line ?? 0}:${span?.column ?? 0}`;
  const what =
    diagnostic.code === undefined ? `${diagnostic.severity}:` : `${diagnostic.severity} ${diagnostic.code}:`;
  const help = diagnostic.help === undefined ? "" : ` help: ${diagnostic.help}`;
  return `${at}: ${what} ${diagnostic.message}${help}${site === null ? "" : ` [not-slop ${site.id}]`}`;
}

export function examplesFor(diagnostics: readonly Diagnostic[]): string[] {
  if (diagnostics.length === 0) return [];
  const examples = ruleExamples();
  const blocks = [...new Set(diagnostics.map(ruleOf))].flatMap((rule) => {
    const pairs = examples.get(rule) ?? [];
    return pairs.length === 0 ? [] : [renderedExamples(rule, pairs)];
  });
  return blocks.length === 0
    ? []
    : ["What each rule above reports, and a shape that passes it:", ...blocks.flat()];
}

export const strictByConfig = (cwd: string): boolean =>
  zeroExitText(runSync(["git", "config", "--type=bool", "--get", "ana.lintStrict"], { cwd })) === "true";

export const sitesCachePath = (): string | null =>
  zeroExitText(
    runSync(["git", "rev-parse", "--path-format=absolute", "--git-path", SITES_CACHE], { cwd: ROOT }),
  );

function lintRoots(): readonly string[] {
  if (existsSync(`${ROOT}/packages/ui/node_modules`)) return ROOTS;
  console.error("lint: packages/ui has no node_modules, so a whole-tree run leaves it out. bun run ui:deps");
  return ROOTS.filter((root) => root !== "packages");
}

async function main(): Promise<number> {
  const explicit = Bun.env.ANA_LINT_PATHS?.split("\n").filter(Boolean) ?? [];
  const roots = explicit.length > 0 ? ROOTS : lintRoots();
  const args = Bun.argv.slice(2);
  const strict = args.includes("--strict") || Bun.env.ANA_LINT_STRICT === "1" || strictByConfig(ROOT);
  const extra = args.filter((argument) => argument !== "--strict");
  const flags = [
    "--type-aware",
    "--deny-warnings",
    "--report-unused-disable-directives",
    ...(explicit.length > 0 ? ["--no-error-on-unmatched-pattern", ...explicit] : roots),
  ];
  if (extra.some((argument) => argument === "-f" || argument.startsWith("--format"))) {
    const cmd = [runtimeProcess.execPath, OXLINT_BINARY, ...flags, ...extra];
    const env = { ...Bun.env, OXLINT_TSGOLINT_PATH: tsgolintPath() };
    return Bun.spawnSync({ cmd, cwd: ROOT, env, stdout: "inherit", stderr: "inherit" }).exitCode ?? 1;
  }
  const { diagnostics, exitCode } = await oxlintDiagnostics([...flags, ...extra]);
  const ledger = await ledgerOnDisk(ROOT);
  const answered = new Set(ledger.answers.map((answer) => answer.id));
  const found = await withSites(diagnostics);
  const unanswered = found.filter(({ site }) => site === null || !answered.has(site.id));
  const shown = strict ? unanswered : unanswered.filter(({ optional }) => !optional);
  const optional = unanswered.length - shown.length;
  const linted = (path: string): boolean =>
    extra.length === 0 &&
    (explicit.length > 0 ? explicit.includes(path) : roots.some((root) => path.startsWith(`${root}/`)));
  const seen = new Set(found.flatMap(({ site }) => (site === null ? [] : [site.id])));
  const problems = strict
    ? staleLedgerProblems(
        ledger,
        seen,
        (answer) => !answer.rule.startsWith(TREE_RULE_PREFIX) && linted(answer.path),
      )
    : [];
  const cache = sitesCachePath();
  const sites = unanswered.flatMap(({ site }) => (site === null ? [] : [site]));
  if (cache !== null) await Bun.write(cache, JSON.stringify(sites));
  const groups = byFrequency(shown, ({ diagnostic }) => ruleOf(diagnostic) || diagnostic.severity);
  const failed = shown.length + problems.length > 0;
  const code = diagnostics.length === 0 && exitCode !== 0 ? exitCode : Number(failed);
  const summary = [
    `lint: ${code === 0 ? "passed" : "failed"}`,
    plural(shown.length, "diagnostic"),
    ...groups.map(([rule, rows]) => `${rule} ${String(rows.length)}`),
    ...(problems.length > 0 ? [plural(problems.length, "ledger problem")] : []),
    ...(found.length > unanswered.length ? [`${String(found.length - unanswered.length)} answered`] : []),
    ...(optional > 0 ? [`${String(optional)} optional (use --strict)`] : []),
  ];
  console.log(
    [
      ...groups.flatMap(([, rows]) => rows.map(({ diagnostic, site }) => rendered(diagnostic, site))),
      ...problems,
      ...examplesFor(shown.map(({ diagnostic }) => diagnostic)),
      ...(strict && sites.length > 0
        ? ['Record a checked exception with bun run not-slop -- answer <id> "<reason>".']
        : []),
      summary.join(", "),
    ].join("\n"),
  );
  return code;
}

if (import.meta.main) runtimeProcess.exit(await main());
