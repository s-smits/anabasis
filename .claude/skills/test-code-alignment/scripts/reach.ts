#!/usr/bin/env bun
import { gitMaybe } from "#src/meta/git.ts";
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import {
  containsPath,
  existsSync,
  mkdirSync,
  posixContainsPath,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, isString } from "#src/meta/json-shape.ts";
import { errorMessage } from "#src/meta/process.ts";
import { dirname, join, relative, resolve } from "#src/meta/path.ts";
import { compareCodeUnits } from "#src/meta/digest.ts";
import { byFrequency } from "#src/meta/text.ts";
import { treeFindings } from "#tools/oxlint/tree-findings.ts";
import { isTestPath } from "#tools/oxlint/tree-ast.ts";
import { within } from "#tools/runtime/gate.ts";
import {
  type EnteredFiles,
  type EnteredMap,
  joinEntered,
  mapEntered,
  runMarked,
  testsOf,
} from "./entered.ts";
import { orphanBlocks } from "./reverse.ts";
import { changedLines, functionsOf, indexSuites, type NamedFunction, productionSpawners } from "./shared.ts";

type ReachBucket = "entered" | "answered" | "unentered" | "listed";
interface FunctionReach {
  readonly fn: NamedFunction;
  readonly bucket: ReachBucket;
}
interface LedgerRow {
  readonly path: string;
  readonly name: string;
  readonly kind: string;
  readonly reason: string;
}

const CONFIG_FILE = ".claude/skills/test-code-alignment/reach-config.json";
const LEDGER = ".claude/skills/test-code-alignment/answered-reach.tsv";
const TEST_FILE_RE = /\.(?:test|spec|bun-tests)\.[cm]?[jt]sx?$/u;
const SOURCE_FILE_RE = /\.[cm]?tsx?$/u;
const ANSWER_KINDS = new Set(["spawn-boundary", "live-only", "os-only"]);

interface ReachConfig {
  readonly roots: readonly string[];
  readonly exclude: readonly string[];
  readonly suites: readonly string[];
  readonly strict: readonly string[];
}
const FALLBACK_CONFIG: ReachConfig = { roots: ["src"], exclude: [], suites: ["test"], strict: ["src"] };
const REACH_CONFIG_KEYS = new Set(["roots", "exclude", "suites", "strict"]);
const nonBlankStrings = (value: unknown, min = 0): readonly string[] | null => {
  if (!Array.isArray(value) || value.length < min) return null;
  const out = value.filter((v): v is string => isString(v) && /\S/u.test(v));
  return out.length === value.length ? out : null;
};

function parseReachConfig(raw: unknown): ReachConfig | null {
  const rec = asRecord(raw);
  if (rec === null || Object.keys(rec).some((k) => !REACH_CONFIG_KEYS.has(k))) return null;
  const roots = nonBlankStrings(rec.roots, 1);
  const exclude = rec.exclude === undefined ? [] : nonBlankStrings(rec.exclude);
  const suites = rec.suites === undefined ? FALLBACK_CONFIG.suites : nonBlankStrings(rec.suites, 1);
  const strict = rec.strict === undefined ? roots : nonBlankStrings(rec.strict);
  return roots !== null && exclude !== null && suites !== null && strict !== null
    ? { roots, exclude, suites, strict }
    : null;
}

const fnKey = (path: string, name: string) => `${path}\0${name}`;
const compartmentOf = (file: string) =>
  dirname(file)
    .split("/")
    .slice(0, file.startsWith("packages/") ? 4 : 2)
    .join("/");

function readConfig(root: string, customPath: string | null): ReachConfig {
  const rel = (entry: string) => {
    const trimmed = entry.trim().replaceAll("\\", "/");
    const abs = resolve(root, trimmed);
    const target = existsSync(abs) ? realpathSync(abs) : abs;
    if (
      trimmed.startsWith("/") ||
      target === root ||
      !containsPath(abs, root) ||
      !containsPath(target, root)
    ) {
      throw new Error(`unsafe relative path in reach config: ${entry}`);
    }
    return relative(root, target).replaceAll("\\", "/");
  };
  const file = customPath === null ? join(root, CONFIG_FILE) : resolve(customPath);
  const present = existsSync(file) && statSync(file).isFile();
  if (!present && customPath !== null) throw new Error(`reach config is not a readable file: ${customPath}`);
  const parsed = present ? parseReachConfig(capturedJsonParse(readFileSync(file, "utf8"))) : FALLBACK_CONFIG;
  if (parsed === null) throw new Error(`invalid reach config: ${file}`);
  return {
    roots: parsed.roots.map(rel),
    exclude: parsed.exclude.map((p) =>
      p
        .trim()
        .replaceAll("\\", "/")
        .replace(/^(?:\.\/)+/u, ""),
    ),
    suites: parsed.suites.map(rel),
    strict: parsed.strict.map(rel),
  };
}

function walkFiles(root: string, rel: string, match: RegExp): string[] {
  const full = join(root, rel);
  if (!existsSync(full)) return [];
  const real = realpathSync(full);
  if (!containsPath(real, root)) throw new Error(`path escapes worktree: ${rel}`);
  const stat = statSync(real);
  if (stat.isFile()) return match.test(rel) ? [rel] : [];
  if (!stat.isDirectory()) return [];
  return readdirSync(real, { withFileTypes: true })
    .toSorted((a, b) => compareCodeUnits(a.name, b.name))
    .flatMap((e) => {
      if (["node_modules", ".git", "dist"].includes(e.name)) return [];
      const child = rel === "" ? e.name : `${rel}/${e.name}`;
      return e.isDirectory() ? walkFiles(root, child, match) : e.isFile() && match.test(child) ? [child] : [];
    });
}

function normalizeTarget(root: string, entry: string): string {
  const abs = resolve(root, entry);
  if (!existsSync(abs)) throw new Error(`target path does not exist: ${entry}`);
  const real = realpathSync(abs);
  if (!containsPath(real, root)) throw new Error(`target path escapes worktree: ${entry}`);
  return real === root ? "" : relative(root, real).replaceAll("\\", "/");
}

function targetFiles(root: string, asked: readonly string[], config: ReachConfig) {
  const prefixes =
    asked.length === 0
      ? config.roots.filter((e) => existsSync(join(root, e)))
      : asked.map((e) => normalizeTarget(root, e));
  const excluded = config.exclude.map((pattern) => new Bun.Glob(pattern));
  const explicitFiles = new Set(
    asked.length === 0 ? [] : prefixes.filter((p) => p !== "" && statSync(join(root, p)).isFile()),
  );
  const files = [
    ...new Set(
      prefixes.flatMap((p) =>
        walkFiles(root, p, SOURCE_FILE_RE).filter(
          (f) =>
            !f.endsWith(".d.ts") &&
            !TEST_FILE_RE.test(f) &&
            (explicitFiles.has(f) || !excluded.some((glob) => glob.match(f))),
        ),
      ),
    ),
  ].toSorted(compareCodeUnits);
  return { files, prefixes, excluded };
}

function expandSubtreeSpawnClosure(root: string, entries: Iterable<string>): Set<string> {
  const reachable = new Set<string>();
  for (const entry of entries) {
    const dir = dirname(entry);
    const inDir = (dep: string) => (dir === "." ? !dep.includes("/") : dep.startsWith(`${dir}/`));
    const seen = new Set<string>();
    for (const queue = [entry]; queue.length > 0;) {
      const next = queue.pop();
      if (next === undefined || seen.has(next)) continue;
      seen.add(next);
      reachable.add(next);
      for (const dep of within(root, next, 1)) if (inDir(dep) && !seen.has(dep)) queue.push(dep);
    }
  }
  return reachable;
}

function readLedger(root: string) {
  const file = join(root, LEDGER);
  const rows: LedgerRow[] = [];
  const byKey = new Map<string, LedgerRow>();
  if (!existsSync(file)) return { rows, byKey };
  for (const [i, rawLine] of readFileSync(file, "utf8").split("\n").entries()) {
    const raw = rawLine.replace(/\r$/u, "");
    const line = raw.trim();
    if (line === "" || (i === 0 && line.startsWith("path\t"))) continue;
    const parts = raw.split("\t");
    if (parts.length !== 4) throw new Error(`${LEDGER}:${String(i + 1)}: expected 4 tab-separated columns`);
    const [path = "", name = "", kind = "", reason = ""] = parts.map((p) => p.trim());
    if (!path || !name || !reason || !ANSWER_KINDS.has(kind)) {
      throw new Error(`${LEDGER}:${String(i + 1)}: invalid row (${kind})`);
    }
    const key = fnKey(path, name);
    if (byKey.has(key)) throw new Error(`${LEDGER}:${String(i + 1)}: duplicate entry for ${path} ${name}`);
    const row = { path, name, kind, reason };
    rows.push(row);
    byKey.set(key, row);
  }
  return { rows, byKey };
}

function classifyFunctions(
  functions: readonly NamedFunction[],
  entered: EnteredFiles,
  ledger: ReadonlyMap<string, LedgerRow>,
  strict: readonly string[],
) {
  const redundant: LedgerRow[] = [];
  const results = functions.map((fn): FunctionReach => {
    const [answered, file] = [ledger.get(fnKey(fn.file, fn.name)), entered[fn.file]];
    const met = testsOf(file, fn.name) !== undefined;
    if (!met && (file === undefined || strict.some((root) => posixContainsPath(fn.file, root))))
      return { fn, bucket: answered === undefined ? "unentered" : "answered" };
    if (answered !== undefined) redundant.push(answered);
    return { fn, bucket: met ? "entered" : "listed" };
  });
  return { results, redundant };
}

function countBuckets(results: readonly FunctionReach[]): Record<ReachBucket, number> {
  const counts: Record<ReachBucket, number> = { entered: 0, answered: 0, unentered: 0, listed: 0 };
  for (const row of results) counts[row.bucket] += 1;
  return counts;
}

const fmtCounts = (c: Record<ReachBucket, number>) => {
  const all = c.entered + c.unentered + c.listed;
  const share = all === 0 ? "unmeasured" : `${((c.entered / all) * 100).toFixed(1)}%`;
  return `${String(c.entered)}/${String(all)} (${share})`;
};
const fmtDetail = (c: Record<ReachBucket, number>) =>
  `(answered=${String(c.answered)}, unentered=${String(c.unentered)}${c.listed === 0 ? "" : `, listed=${String(c.listed)}`})`;

function summarize(
  results: readonly FunctionReach[],
  files: readonly string[],
  map: ReadonlyMap<string, readonly string[]>,
  audit: { readonly stale: readonly LedgerRow[]; readonly redundant: readonly LedgerRow[] },
  opts: { readonly unenteredOnly: boolean; readonly suitesMap: boolean; readonly json: boolean },
): number {
  const counts = countBuckets(results);
  const unentered = results.filter(({ bucket }) => bucket === "unentered");
  const byArea = (area: (file: string) => string) => {
    const grouped = Map.groupBy(results, ({ fn }) => area(fn.file));
    return [...new Set(files.map(area))]
      .map((name) => [name, countBuckets(grouped.get(name) ?? [])] as const)
      .toSorted(([a, x], [b, y]) => y.unentered - x.unentered || compareCodeUnits(a, b));
  };
  const compartments = byArea(compartmentOf);
  const exit = Number(unentered.length + audit.stale.length + audit.redundant.length > 0);
  if (opts.json) {
    const fnRef = ({ fn }: FunctionReach) => ({ file: fn.file, line: fn.declLine, name: fn.name });
    const rowRef = ({ path, name }: LedgerRow) => ({ file: path, name });
    console.log(
      capturedJsonStringify({
        totals: { functions: results.length, ...counts },
        compartments: Object.fromEntries(compartments),
        unentered: unentered.map(fnRef),
        stale: audit.stale.map(rowRef),
        redundant: audit.redundant.map(rowRef),
        ...(opts.suitesMap ? { suites: Object.fromEntries(map) } : {}),
      }),
    );
    return exit;
  }
  if (opts.unenteredOnly) {
    for (const { fn } of unentered) console.log(`${fn.file}:${String(fn.declLine)}\t${fn.name}`);
    for (const r of audit.stale) console.error(`stale answered-reach: ${r.path}\t${r.name}`);
    for (const r of audit.redundant) console.error(`redundant answered-reach: ${r.path}\t${r.name}`);
    return exit;
  }
  console.log(
    `reach: ${fmtCounts(counts)} checkable functions entered across ${String(files.length)} files ${fmtDetail(counts)}`,
  );
  const areaOf = (f: string) => f.split("/", f.startsWith("packages/") ? 2 : 1).join("/");
  const roots = byArea(areaOf);
  for (const [title, groups] of [
    ["", roots],
    ["by compartment:", compartments],
  ] as const) {
    if (groups.length < 2 || (title === "" && files.some((f) => !f.includes("/")))) continue;
    if (title !== "") console.log(`\n${title}`);
    for (const [area, c] of groups) console.log(`  ${area}: ${fmtCounts(c)} ${fmtDetail(c)}`);
  }
  if (unentered.length > 0) {
    const clusters = byFrequency(unentered, ({ fn }) => fn.file);
    console.log(
      `\nunentered clusters (${String(unentered.length)} across ${String(clusters.length)} files):`,
    );
    for (const [f, g] of clusters) {
      console.log(
        `  ${f} (${String(g.length)}): ${g.map(({ fn }) => `${fn.name}:${String(fn.declLine)}`).join(", ")}`,
      );
    }
  }
  for (const [title, rows] of [
    ["stale answered-reach rows", audit.stale],
    ["redundant answered-reach rows (already covered)", audit.redundant],
  ] as const) {
    if (rows.length > 0) {
      console.log(`\n${title}:`);
      for (const r of rows) console.log(`  ${r.path}  ${r.name}`);
    }
  }
  if (opts.suitesMap) {
    console.log("\nfile -> suites:");
    for (const f of files) console.log(`  ${f}: ${(map.get(f) ?? []).join(", ") || "(none)"}`);
  }
  return exit;
}

function suiteGraph(
  root: string,
  activeSuites: readonly string[],
  repoFiles: readonly string[],
  files: readonly string[],
) {
  const reach = indexSuites(root, activeSuites);
  const byFile = new Map(repoFiles.map((f) => [f, reach.byFile(f)] as const));
  const ofFile = (f: string) => byFile.get(f) ?? { direct: [], spawned: [] };
  const entrySuites = new Map<string, string[]>();
  const merge = (m: Map<string, string[]>, k: string, xs: readonly string[]) => {
    if (xs.length > 0) m.set(k, [...new Set([...(m.get(k) ?? []), ...xs])]);
  };
  for (const f of repoFiles) merge(entrySuites, f, ofFile(f).spawned);
  for (const [child, hosts] of productionSpawners(root, repoFiles)) {
    merge(
      entrySuites,
      child,
      hosts.flatMap((h) => Object.values(ofFile(h)).flat()),
    );
  }
  const spawnedSubtreeSuites = new Map<string, string[]>();
  for (const [entry, suites] of entrySuites) {
    for (const dep of within(root, entry, Number.POSITIVE_INFINITY)) merge(spawnedSubtreeSuites, dep, suites);
  }
  const suiteMap = new Map(
    files.map((f) => {
      const { direct, spawned } = ofFile(f);
      return [f, [...new Set([...direct, ...spawned, ...(spawnedSubtreeSuites.get(f) ?? [])])]] as const;
    }),
  );
  return { reach, suiteMap };
}

const discoverSuites = (root: string, dirs: readonly string[]) =>
  [...new Set(dirs.flatMap((dir) => walkFiles(root, dir, TEST_FILE_RE)))].toSorted(compareCodeUnits);

export function alignmentScope(rawRoot: string) {
  const root = realpathSync(rawRoot);
  const config = readConfig(root, null);
  return {
    files: targetFiles(root, [], config).files,
    key: capturedJsonStringify({ config, fullSpawnClosure: true }),
  };
}

export const suitesOf = (paths: readonly string[]): Record<string, readonly string[]> =>
  Object.fromEntries(paths.map((path) => [path.replaceAll(/^test\/|\.test\.ts$/gu, ""), [path]]));

export function suiteSelector(root: string, files = alignmentScope(root).files) {
  const tree = realpathSync(root);
  const suites = discoverSuites(tree, readConfig(tree, null).suites);
  const { reach, suiteMap } = suiteGraph(tree, suites, files, files);
  for (const entry of files) {
    const named = reach.namedBy(entry);
    if (named.length === 0) continue;
    for (const dep of expandSubtreeSpawnClosure(tree, [entry])) {
      const known = suiteMap.get(dep);
      if (known !== undefined) suiteMap.set(dep, [...new Set([...known, ...named])]);
    }
  }
  const suitesFor = (file: string) => suitesOf(reach.orderedFor(file, suiteMap.get(file)));
  return { suitesFor, suiteMap };
}

function planReach(
  root: string,
  paths: readonly string[],
  base: string | null,
  askedSuites: readonly string[],
  config: ReachConfig,
) {
  const { files: allTargets, prefixes, excluded } = targetFiles(root, paths, config);
  const selectedLines = base === null ? null : changedLines(root, base);
  const files = allTargets.filter((file) => selectedLines === null || selectedLines.has(file));
  const parsedByFile = new Map(files.map((f) => [f, functionsOf(root, f)] as const));
  const allFunctions = files.flatMap((f) => {
    const [changed, parsed] = [selectedLines?.get(f), parsedByFile.get(f) ?? []];
    return changed === undefined
      ? parsed
      : parsed.filter((fn) => [...changed].some((ln) => ln >= fn.declLine && ln <= fn.endLine));
  });
  const activeSuites =
    askedSuites.length > 0
      ? askedSuites.map((s) => {
          const rel = normalizeTarget(root, s);
          if (!statSync(join(root, rel)).isFile()) throw new Error(`--suites target is not a file: ${s}`);
          return rel;
        })
      : discoverSuites(root, config.suites);
  const repoFiles =
    paths.length === 0 ? allTargets : [...new Set([...targetFiles(root, [], config).files, ...files])];
  const { suiteMap } = suiteGraph(root, activeSuites, repoFiles, files);
  const scoped = askedSuites.length === 0 && (base !== null || paths.length > 0);
  const reaching = new Set(scoped ? files.flatMap((f) => suiteMap.get(f) ?? []) : activeSuites);
  const suites = allFunctions.length === 0 ? [] : activeSuites.filter((suite) => reaching.has(suite));
  return { prefixes, excluded, files, parsedByFile, allFunctions, suiteMap, suites };
}

async function runReach(args: CommandArgs): Promise<number> {
  const [worktree = ".", ...paths] = args.positionals;
  const resolvedTree = resolve(worktree);
  if (!existsSync(resolvedTree) || !statSync(resolvedTree).isDirectory()) {
    return args.die(`worktree is not a directory: ${worktree}`);
  }
  const root = realpathSync(resolvedTree);
  const base = args.value("diff");
  const timeout = args.int("timeout") ?? 900;
  if (timeout <= 0) return args.die(`--timeout must be positive: ${String(timeout)}`);
  const [saved, askedSuites, saveTo, configPath] = [
    args.list("entered"),
    args.list("suites"),
    args.value("save-entered"),
    args.value("config"),
  ];
  if (saved.length > 0 && (askedSuites.length > 0 || saveTo !== null)) {
    return args.die("--entered cannot be combined with --suites or --save-entered");
  }
  try {
    const config = readConfig(root, configPath);
    if (args.flag("reverse") || args.flag("orphan-tests")) {
      if (
        (args.flag("reverse") && args.flag("orphan-tests")) ||
        paths.length > 0 ||
        base !== null ||
        askedSuites.length > 0 ||
        saved.length > 0 ||
        saveTo !== null ||
        args.flag("suites-map") ||
        args.flag("unentered")
      )
        return args.die("reverse reach needs a full tree and a run of its own");
      return await reverseReach(root, config, args.flag("reverse") ? timeout : null, args.flag("json"));
    }
    const plan = planReach(root, paths, base, askedSuites, config);
    if (saved.length === 0 && plan.suites.length === 0 && saveTo !== null) {
      return args.die("cannot write --save-entered when no suites run");
    }
    const read = saved.map((path) => parseJsonAs<EnteredMap>(readFileSync(resolve(path), "utf8")).entered);
    const mapped = saveTo === null ? runMarked : mapEntered;
    const { entered, names, failed } =
      saved.length > 0 || plan.suites.length === 0
        ? { entered: joinEntered(read), names: {}, failed: null }
        : await mapped(root, plan.files, plan.suites, timeout);
    if (saveTo !== null) {
      mkdirSync(dirname(saveTo), { recursive: true });
      const map = { commit: gitMaybe(root, "rev-parse", "HEAD"), entered, names };
      writeFileSync(saveTo, `${capturedJsonStringify(map)}\n`);
    }
    const ledger = readLedger(root);
    const { results, redundant } = classifyFunctions(plan.allFunctions, entered, ledger.byKey, config.strict);
    const liveKeys = new Set(
      [...plan.parsedByFile.values()].flatMap((fns) => fns.map((fn) => fnKey(fn.file, fn.name))),
    );
    const stale = ledger.rows.filter((row) => {
      const inPrefix = plan.prefixes.some((p) => p === "" || posixContainsPath(row.path, p));
      const isExcluded = plan.excluded.some((glob) => glob.match(row.path));
      if (paths.length > 0 && !inPrefix) return false;
      if (!existsSync(join(root, row.path)) || !inPrefix || isExcluded) return true;
      return base !== null && !plan.parsedByFile.has(row.path)
        ? false
        : !liveKeys.has(fnKey(row.path, row.name));
    });
    const verdict = summarize(
      results,
      plan.files,
      plan.suiteMap,
      { stale, redundant },
      { unenteredOnly: args.flag("unentered"), suitesMap: args.flag("suites-map"), json: args.flag("json") },
    );
    return failed === null ? verdict : args.die(failed);
  } catch (error) {
    return args.die(errorMessage(error));
  }
}

async function suiteFunctions(
  root: string,
  suites: readonly string[],
  files: readonly string[],
  timeout: number,
) {
  const rows = new Map(suites.map((suite) => [suite, { suite, functions: 0, unique: 0 }]));
  const { entered, failed } = await runMarked(root, files, suites, timeout);
  if (failed !== null) throw new Error(failed);
  for (const by of Object.values(entered).flatMap((functions) => Object.values(functions)))
    for (const suite of by) {
      const row = rows.get(suite);
      if (row === undefined) continue;
      row.functions++;
      if (by.length === 1) row.unique++;
    }
  return [...rows.values()];
}

async function reverseReach(root: string, config: ReachConfig, timeout: number | null, json: boolean) {
  for (const dir of config.suites) {
    if (!existsSync(join(root, dir))) throw new Error(`configured suite path does not exist: ${dir}`);
  }
  const configured = discoverSuites(root, config.suites);
  if (configured.length === 0) throw new Error("no test suites found in configured suite paths");
  const suites = discoverSuites(root, [...config.suites, "test", "packages/ui/test"]);
  const targets = new Set(targetFiles(root, [], config).files);
  const dead = new Set(
    treeFindings(root)
      .filter((f) => f.kind === "no-test-only-module" || f.kind === "no-unused-module")
      .map((f) => f.path),
  );
  const files = targetFiles(root, [], {
    ...config,
    roots: [...config.roots, "tools", ".claude/skills", "studies", "src", "packages/ui/src"],
    exclude: [],
  }).files.filter((f) => !isTestPath(f) && !dead.has(f));
  const support = walkFiles(root, "test/helpers", /\.[cm]?[jt]sx?$/u).filter((f) => !TEST_FILE_RE.test(f));
  const { reach, suiteMap } = suiteGraph(root, [...suites, ...support], files, files);
  const users = new Map(support.map((f) => [f, Object.values(reach.byFile(f)).flat()]));
  const readers = (paths: Iterable<string>) => {
    const found = new Set(paths);
    for (const path of found) for (const user of users.get(path) ?? []) found.add(user);
    return found;
  };
  const connected = readers([...suiteMap.values()].flat());
  const scoped = readers(files.filter((f) => targets.has(f)).flatMap((f) => suiteMap.get(f) ?? []));
  const disconnected = suites.filter((s) => !connected.has(s));
  const nonTool = readers(
    files
      .filter((f) => !f.startsWith("tools/") && !f.startsWith(".claude/skills/"))
      .flatMap((f) => suiteMap.get(f) ?? []),
  );
  const tooling = suites.filter((s) => connected.has(s) && !nonTool.has(s));
  const outside = suites.filter((s) => nonTool.has(s) && !scoped.has(s));
  const used = new Set(suites.filter((s) => connected.has(s)));
  for (const user of used) for (const [helper, paths] of users) if (paths.includes(user)) used.add(helper);
  const helpers = support.filter((f) => !used.has(f));
  const blocks = orphanBlocks(root, suites, new Set([...files, ...connected]));
  const coverage = timeout === null ? [] : await suiteFunctions(root, configured, files, timeout);
  const report = { suites: suites.length, disconnected, tooling, outside, helpers, blocks, coverage };
  if (json) console.log(capturedJsonStringify(report));
  else {
    console.log(`reverse: ${String(suites.length)} suites, ${String(coverage.length)} measured`);
    for (const [label, paths] of Object.entries({ disconnected, tooling, outside, helpers, blocks }))
      for (const path of paths) console.log(`${label}\t${path}`);
    for (const { suite, functions, unique } of coverage)
      console.log(
        `${functions === 0 ? "zero-production" : unique === 0 ? "zero-unique" : "covered"}\t${suite}\t${String(functions)} functions\t${String(unique)} unique`,
      );
  }
  return Number(disconnected.length + helpers.length > 0);
}

if (import.meta.main) {
  await runCommand(
    {
      name: "reach",
      usage:
        "usage: reach.ts <worktree> [path]... [--reverse | --orphan-tests] [--config <file>] [--diff <base>] [--entered <json>]... [--save-entered <json>] [--suites <file>]... [--suites-map] [--unentered] [--json] [--timeout s]",
      options: {
        reverse: "flag",
        "orphan-tests": "flag",
        config: "text",
        diff: "text",
        entered: "list",
        "save-entered": "text",
        suites: "list",
        "suites-map": "flag",
        unentered: "flag",
        json: "flag",
        timeout: "int",
      },
      positionals: [1, Number.POSITIVE_INFINITY],
    },
    runReach,
  );
}
