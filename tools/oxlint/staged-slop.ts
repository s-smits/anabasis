import { boundText } from "../../src/meta/bounded-text.ts";
import { addedLines, gitMaybe } from "../../src/meta/git.ts";
import { resolve } from "../../src/meta/path.ts";
import { runtimeProcess } from "../../src/meta/process.ts";
import { runTextSyncOrThrow } from "../../src/meta/subprocess.ts";
import { renderedExamples } from "./rule-examples.ts";
import { TREE_FINDING_ARGUMENTS, TREE_FINDING_EXAMPLES, treeFindings } from "./tree-findings.ts";
import type { TreeSite } from "./tree-findings.ts";

const PRINTED = 8;
const git = (args: readonly string[]): string => runTextSyncOrThrow(["git", ...args]);
const where = (site: TreeSite): string => `${site.path}${site.line === 0 ? "" : `:${site.line}`}`;
const answer = (site: TreeSite): string =>
  site.stagedOnly === true
    ? "Keep the helper private and test its production entry point."
    : `bun run not-slop -- answer ${site.id} "<why it is not slop>"`;

function changedLines(): Map<string, { lines: Set<number>; added: boolean }> {
  const staged = git(["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"])
    .split("\0")
    .filter(Boolean);
  const added = new Set(git(["diff", "--cached", "--name-only", "-z", "--diff-filter=A"]).split("\0"));
  const parsed =
    staged.length === 0
      ? new Map<string, Set<number>>()
      : addedLines(runtimeProcess.cwd(), "HEAD", "--", ...staged.map((path) => `:(literal)${path}`));
  return new Map(
    staged.map((path) => [path, { lines: parsed.get(path) ?? new Set<number>(), added: added.has(path) }]),
  );
}

function touches(site: TreeSite, changed: ReturnType<typeof changedLines>): boolean {
  if (site.line === 0) return changed.get(site.path)?.added === true;
  return (site.places ?? [{ path: site.path, line: site.line, end: site.line }]).some((place) =>
    [...(changed.get(place.path)?.lines ?? [])].some((line) => place.line <= line && line <= place.end),
  );
}

function report(touched: readonly TreeSite[], elsewhere: readonly TreeSite[]): string {
  const head = git(["rev-parse", "--short=9", "HEAD"]).trim();
  const sites = touched.map((site, index) =>
    [
      `## ${index + 1}. ${site.kind} — ${where(site)}`,
      "",
      site.detail,
      "",
      ...(site.places === undefined
        ? []
        : [`Places: ${site.places.map((p) => `${p.path}:${p.line}–${p.end}`).join(", ")}`, ""]),
      `Why this shape is slop: ${TREE_FINDING_ARGUMENTS[site.kind]}`,
      "",
      `    ${answer(site)}`,
    ].join("\n"),
  );
  const rest = elsewhere.map((site) => `- ${site.kind} ${where(site)} [${site.id}] ${site.detail}`);
  return [
    `# Slop report, ${new Date().toISOString()}, on HEAD ${head}`,
    "",
    `${touched.length} sites touch the lines this commit changes; ${elsewhere.length} more sit elsewhere in the files it stages.`,
    "",
    ...sites.flatMap((text) => [text, ""]),
    ...(rest.length === 0
      ? []
      : ["## Elsewhere in the staged files, not on a changed line", "", ...rest, ""]),
  ].join("\n");
}

function message(first: TreeSite, touched: readonly TreeSite[], log: string): string {
  const top = touched.slice(0, PRINTED);
  const shown = top.map(
    (site, index) =>
      `  ${index + 1}. ${site.kind} ${where(site)} [${site.id}]\n     ${boundText(site.detail, 110).shown}`,
  );
  const more = touched.length > PRINTED ? [`  … and ${touched.length - PRINTED} more in the report.`] : [];
  const examples = [...new Set(top.map((site) => site.kind))].flatMap((kind) =>
    renderedExamples(kind, TREE_FINDING_EXAMPLES[kind]),
  );
  return [
    `slop: ${touched.length} ${touched.length === 1 ? "site touches" : "sites touch"} lines this commit changes.`,
    ...shown,
    ...more,
    ...examples,
    `Full report, with why each shape counts as slop: ${log}`,
    "Fix and stage the change. The report lists any sites that accept a reason in tools/oxlint/not-slop.tsv.",
    `  ${answer(first)}`,
  ].join("\n");
}

const changed = changedLines();
const before = new Map(
  [...changed]
    .filter(([path]) => /\.[cm]?[jt]sx?$/u.test(path))
    .map(([path, change]) => [path, change.added ? "" : (gitMaybe(".", "show", `HEAD:${path}`) ?? "")]),
);
const sites = treeFindings(".", before).filter((site) =>
  (site.places ?? [site]).some((place) => changed.has(place.path)),
);
const touched = sites.filter((site) => touches(site, changed));
const [first] = touched;
if (first !== undefined) {
  const log = resolve(git(["rev-parse", "--git-path", "ana/slop-report.md"]).trim());
  await Bun.write(
    log,
    report(
      touched,
      sites.filter((site) => !touched.includes(site)),
    ),
  );
  console.error(message(first, touched, log));
  runtimeProcess.exitCode = 1;
}
