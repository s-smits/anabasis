#!/usr/bin/env bun
import { runCommand } from "#skills/main/cli.ts";
import { compareCodeUnits } from "#src/meta/digest.ts";
import { existsSync, posixContainsPath, readFileSync } from "#src/meta/filesystem.ts";
import { gitText } from "#src/meta/git.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { dirname, join, resolve } from "#src/meta/path.ts";
import { byFrequency } from "#src/meta/text.ts";
import { isTestPath } from "#tools/oxlint/tree-ast.ts";
import { treeFindings } from "#tools/oxlint/tree-findings.ts";
import { functionsOf, type NamedFunction } from "./faults.ts";
import { markStale, onFrozenTree, type Round } from "./fleet.ts";
import { type MarkBook, openMarks } from "./marks.ts";
import { versionsOf } from "./notebook.ts";
import { orphanBlocks } from "./reverse.ts";
import {
  changedLines,
  discoverSuites,
  pathGraph,
  readConfig,
  targetFiles,
  TEST_FILE_RE,
  walkFiles,
} from "./scope.ts";

type Bucket = "entered" | "answered" | "open" | "allowed";
interface Row {
  readonly path: string;
  readonly name: string;
}

const LEDGER = ".claude/skills/test-code-alignment/answered-reach.tsv";
const ANSWER_KINDS = new Set(["spawn-boundary", "live-only", "os-only"]);

const keyOf = (path: string, name: string) => `${path}\0${name}`;

function readLedger(root: string): ReadonlyMap<string, Row> {
  const rows = new Map<string, Row>();
  if (!existsSync(join(root, LEDGER))) return rows;
  const [, ...lines] = readFileSync(join(root, LEDGER), "utf8").split(/\r?\n/u);
  for (const line of lines.filter((each) => each.trim() !== "")) {
    const [path = "", name = "", kind = "", reason = "", ...more] = line
      .split("\t")
      .map((part) => part.trim());
    const valid = path !== "" && name !== "" && reason !== "" && more.length === 0 && ANSWER_KINDS.has(kind);
    if (!valid) throw new Error(`${LEDGER}: invalid row: ${line}`);
    if (rows.has(keyOf(path, name))) throw new Error(`${LEDGER}: ${path} ${name} stands there twice`);
    rows.set(keyOf(path, name), { path, name });
  }
  return rows;
}

const countsOf = (found: readonly { readonly bucket: Bucket }[]) => {
  const counts = { entered: 0, answered: 0, open: 0, allowed: 0 };
  for (const { bucket } of found) counts[bucket] += 1;
  return counts;
};

function said({ entered, ...rest }: ReturnType<typeof countsOf>): string {
  const all = entered + rest.answered + rest.open + rest.allowed;
  const others = Object.entries(rest).flatMap(([bucket, count]) =>
    count === 0 ? [] : [`, ${String(count)} ${bucket}`],
  );
  const share = all === 0 ? "" : ` (${((entered / all) * 100).toFixed(1)}%)`;
  return `${String(entered)} of ${String(all)}${share}${others.join("")}`;
}

function tell(
  found: readonly { readonly fn: NamedFunction; readonly bucket: Bucket }[],
  rows: { readonly stale: readonly Row[]; readonly redundant: readonly Row[] },
  json: boolean,
): number {
  const inBucket = (wanted: Bucket) =>
    found
      .filter(({ bucket }) => bucket === wanted)
      .map(({ fn: { file, declLine: line, name } }) => ({ file, line, name }));
  const [open, allowed] = [inBucket("open"), inBucket("allowed")];
  const areaOf = ({ fn }: { readonly fn: NamedFunction }) =>
    dirname(fn.file)
      .split("/")
      .slice(0, fn.file.startsWith("packages/") ? 4 : 2)
      .join("/");
  const areas = [...Map.groupBy(found, areaOf)]
    .map(([area, own]) => [area, countsOf(own)] as const)
    .toSorted(([a, x], [b, y]) => y.open - x.open || compareCodeUnits(a, b));
  const settle = open.length + rows.stale.length + rows.redundant.length;
  if (json) {
    const totals = { functions: found.length, ...countsOf(found) };
    console.log(
      capturedJsonStringify({ totals, components: Object.fromEntries(areas), open, allowed, ...rows }),
    );
    return Number(settle > 0);
  }
  console.log(`functions a test enters: ${said(countsOf(found))}`);
  for (const [area, counts] of areas) console.log(`  ${area}: ${said(counts)}`);
  if (open.length > 0)
    console.log("\nopen: delete it, repair the fixture that stops short of it, or widen a test");
  for (const [file, own] of byFrequency(open, (fn) => fn.file))
    console.log(`  ${file}: ${own.map(({ name, line }) => `${name}:${String(line)}`).join(", ")}`);
  for (const [why, own] of [
    ["its function is gone", rows.stale],
    ["its function needs none", rows.redundant],
  ] as const)
    for (const { path, name } of own) console.log(`remove this answer, ${why}: ${path}  ${name}`);
  console.log(settle === 0 ? "\nnothing to settle" : `\n${String(settle)} to settle`);
  return Number(settle > 0);
}

function functionReach(
  tree: string,
  marks: MarkBook,
  asked: { readonly paths: readonly string[]; readonly base: string | null; readonly json: boolean },
): number {
  const config = readConfig(tree);
  const { files, prefixes, excluded } = targetFiles(tree, asked.paths, config);
  const lines = asked.base === null ? null : changedLines(tree, asked.base);
  const seen = files.filter((file) => lines === null || lines.has(file));
  const known = new Map(seen.map((file) => [file, functionsOf(tree, file)] as const));
  const functions = [...known].flatMap(([file, own]) => {
    const changed = lines?.get(file);
    const touched = ({ declLine, endLine }: NamedFunction) =>
      changed === undefined || [...changed].some((line) => line >= declLine && line <= endLine);
    return own.filter(touched);
  });
  const ledger = readLedger(tree);
  const isStrict = (file: string) => config.strict.some((root) => posixContainsPath(file, root));
  const metIn = new Set(
    [...known]
      .filter(([file, own]) => own.some(({ name }) => marks.entered(file, name)))
      .map(([file]) => file),
  );
  const redundant: Row[] = [];
  const found = functions.map((fn): { fn: NamedFunction; bucket: Bucket } => {
    const answer = ledger.get(keyOf(fn.file, fn.name));
    const met = marks.entered(fn.file, fn.name);
    if (!met && (isStrict(fn.file) || !metIn.has(fn.file)))
      return { fn, bucket: answer === undefined ? "open" : "answered" };
    if (answer !== undefined) redundant.push(answer);
    return { fn, bucket: met ? "entered" : "allowed" };
  });
  const live = new Set([...known.values()].flat().map(({ file, name }) => keyOf(file, name)));
  const stale = [...ledger.values()].filter(({ path, name }) => {
    const inside = prefixes.some((prefix) => prefix === "" || posixContainsPath(path, prefix));
    if (!inside) return asked.paths.length === 0;
    if (!existsSync(join(tree, path)) || excluded.some((glob) => glob.match(path))) return true;
    return known.has(path) && !live.has(keyOf(path, name));
  });
  return tell(found, { stale, redundant }, asked.json);
}

function testReach(tree: string, marks: MarkBook | null, json: boolean): number {
  const config = readConfig(tree);
  const missing = config.suites.find((dir) => !existsSync(join(tree, dir)));
  if (missing !== undefined) throw new Error(`configured suite path does not exist: ${missing}`);
  const configured = discoverSuites(tree, config.suites);
  if (configured.length === 0) throw new Error("no test found in the configured paths");
  const suites = discoverSuites(tree, [...config.suites, "test", "packages/ui/test"]);
  const targets = new Set(targetFiles(tree, [], config).files);
  const dead = new Set(
    treeFindings(tree)
      .filter(({ kind }) => kind === "no-test-only-module" || kind === "no-unused-module")
      .map(({ path }) => path),
  );
  const roots = [...config.roots, "tools", ".claude/skills", "studies", "src", "packages/ui/src"];
  const files = targetFiles(tree, [], { ...config, roots, exclude: [] }).files.filter(
    (file) => !isTestPath(file) && !dead.has(file),
  );
  const support = walkFiles(tree, "test/helpers", /\.[cm]?[jt]sx?$/u).filter((f) => !TEST_FILE_RE.test(f));
  const graph = pathGraph(tree);
  const readersOf = (wanted: readonly string[]) =>
    new Set(suites.filter((suite) => wanted.some((file) => graph.leadsTo(suite).has(file))));
  const isTool = (file: string) => file.startsWith("tools/") || file.startsWith(".claude/skills/");
  const connected = readersOf(files);
  const scoped = readersOf(files.filter((file) => targets.has(file)));
  const product = readersOf(files.filter((file) => !isTool(file)));
  const used = new Set([...connected].flatMap((suite) => [...graph.leadsTo(suite)]));
  const report = {
    disconnected: suites.filter((suite) => !connected.has(suite)),
    tooling: suites.filter((suite) => connected.has(suite) && !product.has(suite)),
    outside: suites.filter((suite) => product.has(suite) && !scoped.has(suite)),
    helpers: support.filter((file) => !used.has(file)),
    blocks: orphanBlocks(
      tree,
      suites,
      new Set([...files, ...support.filter((file) => files.some((each) => graph.leadsTo(file).has(each)))]),
    ),
  };
  const coverage = marks === null ? [] : configured.map(marks.coverageOf);
  if (json) console.log(capturedJsonStringify({ suites: suites.length, ...report, coverage }));
  else {
    for (const [label, paths] of Object.entries(report))
      for (const path of paths) console.log(`${label}\t${path}`);
    for (const { suite, functions, alone } of coverage)
      console.log(`${suite}\tenters ${String(functions)} functions, ${String(alone.length)} alone`);
  }
  return Number(report.disconnected.length + report.helpers.length > 0);
}

async function marksFor(round: Round, home: string, paths: readonly string[]): Promise<MarkBook> {
  const marks = openMarks(round.tree, home, paths, versionsOf(round.tree));
  const files = new Set(targetFiles(round.tree, paths, readConfig(round.tree)).files);
  await markStale(round, marks, files, true);
  const failed = marks.stale(files, true);
  if (failed.length > 0) throw new Error(`these tests gave no marks, for they fail: ${failed.join(", ")}`);
  return marks;
}

if (import.meta.main) {
  await runCommand(
    {
      name: "reach",
      usage:
        "usage: reach.ts <tree> [path]... [--diff <base>] [--json] [--exclude <host>]...\n       reach.ts <tree> (--orphan-tests | --reverse) [--json]",
      options: { diff: "text", exclude: "list", "orphan-tests": "flag", reverse: "flag", json: "flag" },
      positionals: [1, Number.POSITIVE_INFINITY],
    },
    async (args) => {
      const [tree = ".", ...paths] = args.positionals;
      const [json, diff, orphans, reverse] = [
        args.flag("json"),
        args.value("diff"),
        args.flag("orphan-tests"),
        args.flag("reverse"),
      ];
      if ((orphans || reverse) && (paths.length > 0 || diff !== null || (orphans && reverse)))
        return args.die("--orphan-tests and --reverse read the whole tree, each on its own", 2);
      const home = gitText(resolve(tree), "rev-parse", "--show-toplevel");
      if (orphans) return testReach(home, null, json);
      const base = diff === null ? null : gitText(home, "rev-parse", "--verify", `${diff}^{commit}`);
      return onFrozenTree(home, { exclude: args.list("exclude"), until: null }, async (round) => {
        const marks = await marksFor(round, home, paths);
        return reverse
          ? testReach(round.tree, marks, json)
          : functionReach(round.tree, marks, { paths, base, json });
      });
    },
  );
}
