#!/usr/bin/env bun
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import {
  containsPath,
  existsSync,
  mkdirSync,
  mkdtempSync,
  posixContainsPath,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isString } from "#src/meta/json-shape.ts";
import { availableParallelism, tmpdir } from "#src/meta/os.ts";
import { errorMessage } from "#src/meta/process.ts";
import { dirname, join, relative, resolve } from "#src/meta/path.ts";
import { pooled, runCaptured } from "#src/meta/subprocess.ts";
import { compareCodeUnits } from "#src/meta/digest.ts";
import { byFrequency } from "#src/meta/text.ts";
import { treeFindings } from "#tools/oxlint/tree-findings.ts";
import { isTestPath } from "#tools/oxlint/tree-ast.ts";
import { within } from "#tools/runtime/gate.ts";
import { TEST_COMMAND } from "#tools/runtime/test-suite.ts";
import { orphanBlocks } from "./reverse.ts";
import {
  changedLines,
  cleanLocalTestEnv,
  type FileCoverage,
  functionsOf,
  indexSuites,
  type NamedFunction,
  parseLcov,
  productionSpawners,
  timingsOf,
} from "./shared.ts";

type ReachBucket = "entered" | "answered" | "unentered" | "spawn-only" | "inline-arrow";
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
const ENTRYPOINT_RE = /^#!|\bimport\.meta\.main\b|\b(?:Bun|runtimeProcess)\.argv\b|\beslintCompatPlugin\b/u;

interface ReachConfig {
  readonly roots: readonly string[];
  readonly exclude: readonly string[];
  readonly suites: readonly string[];
}
const FALLBACK_CONFIG: ReachConfig = { roots: ["src"], exclude: [], suites: ["test"] };
const REACH_CONFIG_KEYS = new Set(["roots", "exclude", "suites"]);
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
  return roots !== null && exclude !== null && suites !== null ? { roots, exclude, suites } : null;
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

function workerCount() {
  const envW = Number(Bun.env.ANA_TEST_WORKERS);
  return Number.isInteger(envW) && envW > 0
    ? envW
    : Math.max(2, Math.min(6, Math.floor(availableParallelism() / 2)));
}

async function collectLcov(
  root: string,
  suites: readonly string[],
  timeout: number,
  saveTo: string | null,
  single = false,
) {
  const covDir = mkdtempSync(join(tmpdir(), "ana-reach-cov-"));
  const requested = suites.map((s) => (s.startsWith("./") ? s : `./${s}`));
  try {
    const runTmp = join(covDir, "tmp");
    mkdirSync(runTmp, { recursive: true });
    const argv = [
      ...TEST_COMMAND,
      ...(single ? [] : [`--parallel=${String(workerCount())}`]),
      "--max-concurrency=4",
      "--timeout=60000",
      "--coverage",
      "--coverage-reporter=lcov",
      `--coverage-dir=${covDir}`,
      ...requested,
    ];
    const ran = await runCaptured(argv, {
      cwd: root,
      env: cleanLocalTestEnv(runTmp),
      timeout: timeout * 1000,
    });
    const lcovPath = join(covDir, "lcov.info");
    if (ran.exitCode !== 0) {
      const why = ran.signal === null ? `exit ${String(ran.exitCode)}` : `signal ${ran.signal}`;
      throw new Error(
        `test run failed (${why}) ${requested.join(", ")}:\n${(ran.stderr || ran.stdout).trim().split("\n").slice(-20).join("\n")}`,
      );
    }
    if (!existsSync(lcovPath)) throw new Error("test run succeeded but produced no lcov.info");
    const text = readFileSync(lcovPath, "utf8");
    if (saveTo !== null) {
      mkdirSync(dirname(saveTo), { recursive: true });
      writeFileSync(saveTo, text);
    }
    return text;
  } finally {
    rmSync(covDir, { recursive: true, force: true });
  }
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
  coverage: ReadonlyMap<string, FileCoverage>,
  spawnReachable: ReadonlySet<string>,
  ledger: ReadonlyMap<string, LedgerRow>,
) {
  const redundant: LedgerRow[] = [];
  const results = functions.map((fn): FunctionReach => {
    const answered = ledger.get(fnKey(fn.file, fn.name));
    const fileCov = coverage.get(fn.file);
    let bucket: ReachBucket;
    if (fileCov === undefined || !fileCov.anyHit) {
      bucket = spawnReachable.has(fn.file) ? "spawn-only" : "unentered";
    } else {
      let observed = false;
      let hit = false;
      for (let line = fn.firstBodyLine; line <= fn.endLine && !hit; line += 1) {
        const hits = fileCov.lines.get(line);
        observed ||= hits !== undefined;
        hit = (hits ?? 0) > 0;
      }
      bucket = hit
        ? "entered"
        : fn.ambiguousSigLine
          ? fileCov.allHit
            ? "entered"
            : "inline-arrow"
          : !observed && fileCov.allHit
            ? "entered"
            : "unentered";
    }
    if (bucket !== "unentered" && answered !== undefined) redundant.push(answered);
    if (bucket === "unentered" && answered !== undefined) bucket = "answered";
    return { fn, bucket };
  });
  return { results, redundant };
}

function countBuckets(results: readonly FunctionReach[]): Record<ReachBucket, number> {
  const counts: Record<ReachBucket, number> = {
    entered: 0,
    answered: 0,
    unentered: 0,
    "spawn-only": 0,
    "inline-arrow": 0,
  };
  for (const row of results) counts[row.bucket] += 1;
  return counts;
}

const fmtCounts = (c: Record<ReachBucket, number>) => {
  const ch = c.entered + c.unentered;
  return ch === 0
    ? "0/0 (unmeasured)"
    : `${String(c.entered)}/${String(ch)} (${((c.entered / ch) * 100).toFixed(1)}%)`;
};
const fmtDetail = (c: Record<ReachBucket, number>) =>
  `(answered=${String(c.answered)}, unentered=${String(c.unentered)}, spawn-only=${String(c["spawn-only"])}, inline-arrow=${String(c["inline-arrow"])})`;

function summarize(
  results: readonly FunctionReach[],
  files: readonly string[],
  map: ReadonlyMap<string, readonly string[]>,
  audit: { readonly stale: readonly LedgerRow[]; readonly redundant: readonly LedgerRow[] },
  opts: { readonly unenteredOnly: boolean; readonly suitesMap: boolean; readonly json: boolean },
): number {
  const counts = countBuckets(results);
  const unentered = results.filter(({ bucket }) => bucket === "unentered");
  const inlineArrows = results.filter(({ bucket }) => bucket === "inline-arrow");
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
        inlineArrows: inlineArrows.map(fnRef),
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
  fullSpawnClosure = false,
) {
  const reach = indexSuites(root, activeSuites);
  const byFile = new Map(repoFiles.map((f) => [f, reach.byFile(f)] as const));
  const ofFile = (f: string) => byFile.get(f) ?? { direct: [], spawned: [] };
  const prodSpawners = productionSpawners(root, repoFiles);
  const [spawnedEntries, entrySuites] = [new Set<string>(), new Map<string, string[]>()];
  const merge = (m: Map<string, string[]>, k: string, xs: readonly string[]) => {
    if (xs.length > 0) m.set(k, [...new Set([...(m.get(k) ?? []), ...xs])]);
  };
  for (const f of repoFiles) {
    const { direct, spawned } = ofFile(f);
    if (
      spawned.length > 0 &&
      (fullSpawnClosure || direct.length === 0 || ENTRYPOINT_RE.test(readFileSync(join(root, f), "utf8")))
    ) {
      spawnedEntries.add(f);
      merge(entrySuites, f, spawned);
    }
  }
  for (const [child, hosts] of prodSpawners) {
    merge(
      entrySuites,
      child,
      hosts.flatMap((h) => Object.values(ofFile(h)).flat()),
    );
  }
  const spawnedSubtreeSuites = new Map<string, string[]>();
  for (const [entry, suites] of entrySuites) {
    const deps = fullSpawnClosure
      ? within(root, entry, Number.POSITIVE_INFINITY)
      : expandSubtreeSpawnClosure(root, [entry]);
    for (const dep of deps) merge(spawnedSubtreeSuites, dep, suites);
  }
  const suiteMap = new Map(
    files.map((f) => {
      const { direct, spawned } = ofFile(f);
      return [f, [...new Set([...direct, ...spawned, ...(spawnedSubtreeSuites.get(f) ?? [])])]] as const;
    }),
  );
  return { reach, prodSpawners, spawnedEntries, suiteMap };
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

const QUICK_MS = 5000;

export function suiteSelector(root: string, files = alignmentScope(root).files) {
  const tree = realpathSync(root);
  const suites = discoverSuites(tree, readConfig(tree, null).suites);
  const { reach, suiteMap } = suiteGraph(tree, suites, files, files, true);
  for (const entry of files) {
    const named = reach.namedBy(entry);
    if (named.length === 0) continue;
    for (const dep of expandSubtreeSpawnClosure(tree, [entry])) {
      const known = suiteMap.get(dep);
      if (known !== undefined) suiteMap.set(dep, [...new Set([...known, ...named])]);
    }
  }
  const ordered = (file: string) => reach.orderedFor(file, suiteMap.get(file));
  const suitesFor = (file: string) => suitesOf(ordered(file));
  const timings = timingsOf(tree);
  const quickFor = (file: string) =>
    suitesOf(ordered(file).filter((suite) => (timings.get(suite) ?? 0) <= QUICK_MS));
  return { suitesFor, quickFor, suiteMap };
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
  const suiteDirs = [...new Set(config.suites)].filter((s) => walkFiles(root, s, TEST_FILE_RE).length > 0);
  const activeSuites =
    askedSuites.length > 0
      ? askedSuites.map((s) => {
          const rel = normalizeTarget(root, s);
          if (!statSync(join(root, rel)).isFile()) throw new Error(`--suites target is not a file: ${s}`);
          return rel;
        })
      : discoverSuites(root, suiteDirs);
  const repoFiles =
    paths.length === 0 ? allTargets : [...new Set([...targetFiles(root, [], config).files, ...files])];
  const { prodSpawners, spawnedEntries, suiteMap } = suiteGraph(root, activeSuites, repoFiles, files);
  const selected =
    askedSuites.length > 0
      ? activeSuites
      : base !== null || paths.length > 0
        ? [...new Set(files.flatMap((f) => suiteMap.get(f) ?? []))].toSorted(compareCodeUnits)
        : [];
  const noRun =
    allFunctions.length === 0 ||
    activeSuites.length === 0 ||
    ((base !== null || paths.length > 0) && askedSuites.length === 0 && selected.length === 0);
  return {
    prefixes,
    excluded,
    suiteDirs,
    files,
    parsedByFile,
    allFunctions,
    prodSpawners,
    spawnedEntries,
    suiteMap,
    selected,
    noRun,
  };
}

async function runReach(args: CommandArgs): Promise<number> {
  const [worktree = ".", ...paths] = args.positionals;
  const resolvedTree = resolve(worktree);
  if (!existsSync(resolvedTree) || !statSync(resolvedTree).isDirectory()) {
    return args.die(`worktree is not a directory: ${worktree}`);
  }
  const root = realpathSync(resolvedTree);
  const base = args.value("diff");
  const timeout = args.int("timeout") ?? 300;
  if (timeout <= 0) return args.die(`--timeout must be positive: ${String(timeout)}`);
  const [lcovPaths, askedSuites, saveTo, configPath] = [
    args.list("lcov"),
    args.list("suites"),
    args.value("save-lcov"),
    args.value("config"),
  ];
  if (lcovPaths.length > 0 && (askedSuites.length > 0 || saveTo !== null)) {
    return args.die("--lcov cannot be combined with --suites or --save-lcov");
  }
  try {
    const config = readConfig(root, configPath);
    if (args.flag("reverse") || args.flag("orphan-tests")) {
      if (
        (args.flag("reverse") && args.flag("orphan-tests")) ||
        paths.length > 0 ||
        base !== null ||
        askedSuites.length > 0 ||
        lcovPaths.length > 0 ||
        saveTo !== null ||
        args.flag("suites-map") ||
        args.flag("unentered")
      )
        return args.die("reverse reach needs a full tree and fresh per-suite coverage");
      return await reverseReach(root, config, args.flag("reverse") ? timeout : null, args.flag("json"));
    }
    const plan = planReach(root, paths, base, askedSuites, config);
    if (lcovPaths.length === 0 && plan.noRun && saveTo !== null) {
      return args.die("cannot write --save-lcov when no suites run");
    }
    const lcovTexts =
      lcovPaths.length > 0
        ? lcovPaths.map((p) => {
            const abs = resolve(p);
            if (!existsSync(abs)) throw new Error(`LCOV file does not exist: ${p}`);
            return readFileSync(abs, "utf8");
          })
        : plan.noRun
          ? []
          : [
              await collectLcov(
                root,
                plan.selected.length > 0 ? plan.selected : plan.suiteDirs,
                timeout,
                saveTo,
              ),
            ];
    const coverage = parseLcov(root, lcovTexts);
    for (const [child, hosts] of plan.prodSpawners) {
      if (hosts.some((h) => coverage.get(h)?.anyHit === true)) plan.spawnedEntries.add(child);
    }
    const ledger = readLedger(root);
    const { results, redundant } = classifyFunctions(
      plan.allFunctions,
      coverage,
      expandSubtreeSpawnClosure(root, plan.spawnedEntries),
      ledger.byKey,
    );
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
    return summarize(
      results,
      plan.files,
      plan.suiteMap,
      { stale, redundant },
      { unenteredOnly: args.flag("unentered"), suitesMap: args.flag("suites-map"), json: args.flag("json") },
    );
  } catch (error) {
    return args.die(errorMessage(error));
  }
}

async function suiteLines(
  root: string,
  suites: readonly string[],
  live: ReadonlySet<string>,
  timeout: number,
) {
  const owners = new Map<string, string | null>();
  const rows = await pooled(suites, workerCount(), async (suite) => {
    const text = await collectLcov(root, [suite], timeout, null, true);
    let lines = 0;
    for (const [file, cov] of parseLcov(root, [text])) {
      if (!live.has(file)) continue;
      for (const [line, hits] of cov.lines) {
        if (hits === 0) continue;
        const key = fnKey(file, String(line));
        owners.set(key, owners.has(key) ? null : suite);
        lines++;
      }
    }
    return { suite, lines, unique: 0 };
  });
  const bySuite = new Map(rows.map((row) => [row.suite, row]));
  for (const owner of owners.values()) {
    const row = owner === null ? undefined : bySuite.get(owner);
    if (row !== undefined) row.unique++;
  }
  return rows;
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
  const { reach, suiteMap } = suiteGraph(root, [...suites, ...support], files, files, true);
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
  const coverage = timeout === null ? [] : await suiteLines(root, configured, new Set(files), timeout);
  const report = { suites: suites.length, disconnected, tooling, outside, helpers, blocks, coverage };
  if (json) console.log(capturedJsonStringify(report));
  else {
    console.log(`reverse: ${String(suites.length)} suites, ${String(coverage.length)} measured`);
    for (const [label, paths] of Object.entries({ disconnected, tooling, outside, helpers, blocks }))
      for (const path of paths) console.log(`${label}\t${path}`);
    for (const { suite, lines, unique } of coverage)
      console.log(
        `${lines === 0 ? "zero-production" : unique === 0 ? "zero-unique" : "covered"}\t${suite}\t${String(lines)} lines\t${String(unique)} unique`,
      );
  }
  return Number(disconnected.length + helpers.length > 0);
}

if (import.meta.main) {
  await runCommand(
    {
      name: "reach",
      usage:
        "usage: reach.ts <worktree> [path]... [--reverse | --orphan-tests] [--config <file>] [--diff <base>] [--lcov <file>]... [--save-lcov <file>] [--suites <file>]... [--suites-map] [--unentered] [--json] [--timeout s]",
      options: {
        reverse: "flag",
        "orphan-tests": "flag",
        config: "text",
        diff: "text",
        lcov: "list",
        "save-lcov": "text",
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
