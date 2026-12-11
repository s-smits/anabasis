#!/usr/bin/env bun
import { runCommand } from "#skills/main/cli.ts";
import type { CommandArgs } from "#skills/main/cli.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { addedLines, gitMaybe } from "#src/meta/git.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { availableParallelism, tmpdir } from "#src/meta/os.ts";
import { basename, dirname, join, relative, resolve } from "#src/meta/path.ts";
import { capturedExecPath } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { compareCodeUnits } from "#src/meta/stable-json.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import { within } from "#tools/runtime/gate.ts";
import * as ts from "typescript5";
import { cleanLocalTestEnv, functionsOf } from "./shared.ts";
import type { NamedFunction } from "./shared.ts";

interface FileCoverage {
  readonly lines: Map<number, number>;
  anyHit: boolean;
  allHit: boolean;
}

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

interface ParsedLiterals {
  readonly spawns: boolean;
  readonly strings: readonly string[];
  readonly joinedPaths: readonly string[];
}

const DEFAULT_ROOTS = ["src", "tools"] as const;
const LEDGER = ".claude/skills/test-code-alignment/answered-reach.tsv";
const ANSWER_KINDS = new Set(["spawn-boundary", "live-only", "os-only"]);
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const SOURCE_FILE_RE = /\.[cm]?tsx?$/u;
const SPAWN_CALL_RE =
  /^(?:spawn|spawnSync|capturedSpawn|runSync|runCaptured|runTextSyncOrThrow|runTextOrThrow|execFileSync|execTextSync|spawnTextSync|runScript|runScriptAsync)$/u;
const ENTRYPOINT_RE = /^#!|\bimport\.meta\.main\b|\b(?:Bun|runtimeProcess)\.argv\b|\beslintCompatPlugin\b/u;

const fnKey = (path: string, name: string): string => `${path}\0${name}`;
const compartmentOf = (file: string): string => file.split("/").slice(0, 2).join("/");
const scriptKindOf = (file: string): ts.ScriptKind =>
  file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;

const matchesPathTail = (literal: string, target: string): boolean =>
  literal === target || literal.endsWith(`/${target}`);

function collectJoinPaths(node: ts.CallExpression, out: string[]): void {
  const callee = ts.isPropertyAccessExpression(node.expression)
    ? node.expression.name.text
    : ts.isIdentifier(node.expression)
      ? node.expression.text
      : "";
  if (callee !== "join" && callee !== "resolve") return;
  const parts: string[] = [];
  for (const arg of node.arguments) {
    if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
      if (!arg.text.includes("\n")) parts.push(arg.text);
    } else if (parts.length > 0) {
      out.push(parts.join("/"));
      parts.length = 0;
    }
  }
  if (parts.length > 0) out.push(parts.join("/"));
}

function parseLiterals(file: string, source: string): ParsedLiterals {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  let spawns = false;
  const strings: string[] = [];
  const joinedPaths: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isIdentifier(node) && SPAWN_CALL_RE.test(node.text)) spawns = true;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (!node.text.includes("\n")) strings.push(node.text);
    } else if (ts.isCallExpression(node)) {
      collectJoinPaths(node, joinedPaths);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return { spawns, strings, joinedPaths };
}

function literalsMentionFile(parsed: ParsedLiterals, file: string): boolean {
  if (!parsed.spawns) return false;
  const hasTail = (target: string) =>
    parsed.strings.some((s) => matchesPathTail(s, target)) ||
    parsed.joinedPaths.some((p) => matchesPathTail(p, target));
  const dir = dirname(file);
  return hasTail(file) || (dir !== "." && parsed.strings.includes(basename(file)) && hasTail(dir));
}

function readLedger(root: string): { readonly rows: LedgerRow[]; readonly byKey: Map<string, LedgerRow> } {
  const file = join(root, LEDGER);
  const byKey = new Map<string, LedgerRow>();
  const rows: LedgerRow[] = [];
  if (!existsSync(file)) return { rows, byKey };
  for (const [index, rawLine] of readFileSync(file, "utf8").split("\n").entries()) {
    const raw = rawLine.replace(/\r$/u, "");
    const line = raw.trim();
    if (line === "" || (index === 0 && line.startsWith("path\t"))) continue;
    const parts = raw.split("\t");
    if (parts.length !== 4) {
      throw new Error(`${LEDGER}:${String(index + 1)}: expected 4 tab-separated columns`);
    }
    const [path = "", name = "", kind = "", reason = ""] = parts.map((part) => part.trim());
    if (path === "" || name === "" || reason === "" || !ANSWER_KINDS.has(kind)) {
      throw new Error(`${LEDGER}:${String(index + 1)}: invalid row (${kind})`);
    }
    const key = fnKey(path, name);
    if (byKey.has(key)) {
      throw new Error(`${LEDGER}:${String(index + 1)}: duplicate entry for ${path} ${name}`);
    }
    const row: LedgerRow = { path, name, kind, reason };
    rows.push(row);
    byKey.set(key, row);
  }
  return { rows, byKey };
}

function mergeLcov(root: string, texts: readonly string[]): Map<string, FileCoverage> {
  const realRoot = realpathSync(root);
  const merged = new Map<string, FileCoverage>();
  for (const text of texts) {
    let current: FileCoverage | undefined;
    let [recFnf, recFnh, sawFnh, recDaHit] = [0, 0, false, false];
    const finish = () => {
      if (current === undefined) return;
      if (recFnf > 0 && recFnh >= recFnf) current.allHit = true;
      if (!sawFnh && recDaHit) current.anyHit = true;
    };
    for (const rawRow of text.split("\n")) {
      const row = rawRow.replace(/\r$/u, "");
      if (row.startsWith("SF:")) {
        finish();
        const abs = resolve(root, row.slice(3).trim());
        const norm = relative(realRoot, existsSync(abs) ? realpathSync(abs) : abs).replaceAll("\\", "/");
        current = merged.get(norm) ?? { lines: new Map(), anyHit: false, allHit: false };
        merged.set(norm, current);
        [recFnf, recFnh, sawFnh, recDaHit] = [0, 0, false, false];
      } else if (current === undefined) {
        continue;
      } else if (row.startsWith("DA:")) {
        const [lineText = "", hitsText = ""] = row.slice(3).split(",");
        const [line, hits] = [Number(lineText), Number(hitsText)];
        if (lineText !== "" && hitsText !== "" && Number.isFinite(line) && Number.isFinite(hits)) {
          current.lines.set(line, (current.lines.get(line) ?? 0) + hits);
          recDaHit ||= hits > 0;
        }
      } else if (row.startsWith("FNF:")) {
        const fnf = Number(row.slice(4));
        if (Number.isFinite(fnf)) recFnf = fnf;
      } else if (row.startsWith("FNH:")) {
        const fnh = Number(row.slice(4));
        if (Number.isFinite(fnh)) {
          sawFnh = true;
          recFnh = fnh;
          current.anyHit ||= fnh > 0;
        }
      } else if (row === "end_of_record") {
        finish();
        current = undefined;
      }
    }
    finish();
  }
  return merged;
}

function walkFiles(root: string, rel: string, match: RegExp): string[] {
  const full = join(root, rel);
  if (!existsSync(full)) return [];
  const stat = statSync(full);
  if (stat.isFile()) return match.test(rel) ? [rel] : [];
  if (!stat.isDirectory()) return [];
  return readdirSync(full, { withFileTypes: true })
    .toSorted((a, b) => compareCodeUnits(a.name, b.name))
    .flatMap((entry) => {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") return [];
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) return walkFiles(root, child, match);
      return entry.isFile() && match.test(child) ? [child] : [];
    });
}

function normalizePath(root: string, entry: string): string {
  const abs = resolve(root, entry);
  if (!existsSync(abs)) throw new Error(`target path does not exist: ${entry}`);
  const rel = relative(root, realpathSync(abs)).replaceAll("\\", "/");
  if (rel === ".." || rel.startsWith("../")) throw new Error(`target path escapes worktree: ${entry}`);
  return rel === "." ? "" : rel;
}

function targetFiles(
  root: string,
  asked: readonly string[],
): { readonly files: string[]; readonly prefixes: string[] } {
  const prefixes =
    asked.length === 0
      ? DEFAULT_ROOTS.filter((entry) => existsSync(join(root, entry)))
      : asked.map((entry) => normalizePath(root, entry));
  const files = [
    ...new Set(
      prefixes.flatMap((prefix) =>
        walkFiles(root, prefix, SOURCE_FILE_RE).filter(
          (file) => !file.endsWith(".d.ts") && !TEST_FILE_RE.test(file),
        ),
      ),
    ),
  ].toSorted(compareCodeUnits);
  return { files, prefixes };
}

function productionSpawners(root: string, repoFiles: readonly string[]): Map<string, string[]> {
  const byDir = Map.groupBy(repoFiles, dirname);
  const spawners = new Map<string, string[]>();
  for (const hostFile of repoFiles) {
    const siblings = byDir.get(dirname(hostFile)) ?? [];
    if (siblings.length < 2) continue;
    const parsed = parseLiterals(hostFile, readFileSync(join(root, hostFile), "utf8"));
    if (!parsed.spawns) continue;
    for (const candidate of siblings) {
      if (candidate !== hostFile && parsed.strings.includes(basename(candidate))) {
        spawners.set(candidate, [...(spawners.get(candidate) ?? []), hostFile]);
      }
    }
  }
  return spawners;
}

function expandSubtreeSpawnClosure(root: string, entries: Iterable<string>): Set<string> {
  const reachable = new Set<string>();
  for (const entry of entries) {
    const subtree = dirname(entry);
    const inSubtree = (dep: string): boolean =>
      subtree === "." ? !dep.includes("/") : dep.startsWith(`${subtree}/`);
    const seen = new Set<string>();
    for (const queue = [entry]; queue.length > 0; ) {
      const next = queue.pop();
      if (next === undefined || seen.has(next)) continue;
      seen.add(next);
      reachable.add(next);
      for (const dep of within(root, next, 1)) {
        if (inSubtree(dep) && !seen.has(dep)) queue.push(dep);
      }
    }
  }
  return reachable;
}

function suiteReach(root: string, suites: readonly string[]) {
  const imported = new Map<string, Set<string>>();
  const parsed = new Map<string, ParsedLiterals>();
  for (const suite of suites) {
    const seen = within(root, suite, Number.POSITIVE_INFINITY);
    seen.delete(suite);
    imported.set(suite, seen);
    parsed.set(suite, parseLiterals(suite, readFileSync(join(root, suite), "utf8")));
  }
  const byFile = (file: string) => ({
    direct: suites.filter((suite) => imported.get(suite)?.has(file) === true),
    spawned: suites.filter((suite) => {
      const lit = parsed.get(suite);
      return lit !== undefined && literalsMentionFile(lit, file);
    }),
  });
  return { byFile };
}

function classifyFunctions(
  functions: readonly NamedFunction[],
  coverage: ReadonlyMap<string, FileCoverage>,
  spawnReachable: ReadonlySet<string>,
  ledger: ReadonlyMap<string, LedgerRow>,
): { readonly results: FunctionReach[]; readonly redundant: LedgerRow[] } {
  const redundant: LedgerRow[] = [];
  const results = functions.map((fn): FunctionReach => {
    const answered = ledger.get(fnKey(fn.file, fn.name));
    const fileCov = coverage.get(fn.file);
    let bucket: ReachBucket;
    if (fileCov === undefined || !fileCov.anyHit) {
      bucket = spawnReachable.has(fn.file) ? "spawn-only" : "unentered";
    } else {
      const bodyHits = [...fileCov.lines.entries()].filter(
        ([line]) => line >= fn.firstBodyLine && line <= fn.endLine,
      );
      if (bodyHits.some(([, hits]) => hits > 0)) {
        bucket = "entered";
      } else if (fn.ambiguousSigLine) {
        bucket = fileCov.allHit ? "entered" : "inline-arrow";
      } else {
        bucket = bodyHits.length === 0 && fileCov.allHit ? "entered" : "unentered";
      }
    }
    if (bucket !== "unentered" && answered !== undefined) redundant.push(answered);
    if (bucket === "unentered" && answered !== undefined) bucket = "answered";
    return { fn, bucket };
  });
  return { results, redundant };
}

function staleLedgerRows(
  root: string,
  rows: readonly LedgerRow[],
  parsedByFile: ReadonlyMap<string, readonly NamedFunction[]>,
  scope: { readonly prefixes: readonly string[]; readonly isDiff: boolean; readonly fullTree: boolean },
): LedgerRow[] {
  const liveKeys = new Set(
    [...parsedByFile.values()].flatMap((fns) => fns.map((fn) => fnKey(fn.file, fn.name))),
  );
  return rows.filter((row) => {
    const underPrefix = scope.prefixes.some(
      (prefix) => prefix === "" || row.path === prefix || row.path.startsWith(`${prefix}/`),
    );
    if (!scope.fullTree && !underPrefix) return false;
    if (!existsSync(join(root, row.path))) return true;
    if (!underPrefix) return true;
    if (scope.isDiff && !parsedByFile.has(row.path)) return false;
    return !liveKeys.has(fnKey(row.path, row.name));
  });
}

async function collectLcov(
  root: string,
  suites: readonly string[],
  timeoutSeconds: number,
  saveTo: string | null,
): Promise<string> {
  const covDir = mkdtempSync(join(tmpdir(), "ana-reach-cov-"));
  const runTmp = join(covDir, "tmp");
  mkdirSync(runTmp, { recursive: true });
  const envWorkers = Number(Bun.env.ANA_TEST_WORKERS);
  const workers =
    Number.isInteger(envWorkers) && envWorkers > 0
      ? envWorkers
      : Math.max(1, Math.min(10, availableParallelism()));
  const requested =
    suites.length === 0 ? ["./test"] : suites.map((suite) => (suite.startsWith("./") ? suite : `./${suite}`));
  try {
    const argv = [
      capturedExecPath,
      "test",
      `--parallel=${String(workers)}`,
      "--no-isolate",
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
      timeout: timeoutSeconds * 1000,
    });
    const lcovPath = join(covDir, "lcov.info");
    if (ran.exitCode !== 0) {
      const why = ran.signal === null ? `exit ${String(ran.exitCode)}` : `signal ${ran.signal}`;
      throw new Error(
        `test run failed (${why}):\n${(ran.stderr || ran.stdout).trim().split("\n").slice(-20).join("\n")}`,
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

const pctOf = (entered: number, checkable: number): string =>
  checkable === 0 ? "100.0" : ((entered / checkable) * 100).toFixed(1);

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
  const compartments = [...new Set(files.map(compartmentOf))].toSorted(compareCodeUnits);
  const exit = unentered.length > 0 || audit.stale.length > 0 || audit.redundant.length > 0 ? 1 : 0;
  if (opts.json) {
    console.log(
      capturedJsonStringify({
        totals: { functions: results.length, ...counts },
        compartments: Object.fromEntries(
          compartments.map((area) => [
            area,
            countBuckets(results.filter(({ fn }) => compartmentOf(fn.file) === area)),
          ]),
        ),
        unentered: unentered.map(({ fn }) => ({ file: fn.file, line: fn.declLine, name: fn.name })),
        inlineArrows: inlineArrows.map(({ fn }) => ({ file: fn.file, line: fn.declLine, name: fn.name })),
        stale: audit.stale.map(({ path, name }) => ({ file: path, name })),
        redundant: audit.redundant.map(({ path, name }) => ({ file: path, name })),
        ...(opts.suitesMap ? { suites: Object.fromEntries(map) } : {}),
      }),
    );
    return exit;
  }
  if (opts.unenteredOnly) {
    for (const { fn } of unentered) console.log(`${fn.file}:${String(fn.declLine)}\t${fn.name}`);
    for (const row of audit.stale) console.error(`stale answered-reach: ${row.path}\t${row.name}`);
    for (const row of audit.redundant) console.error(`redundant answered-reach: ${row.path}\t${row.name}`);
    return exit;
  }
  const checkable = counts.entered + counts.unentered;
  console.log(
    `reach: ${String(counts.entered)}/${String(checkable)} (${pctOf(counts.entered, checkable)}%) checkable functions entered across ${String(files.length)} files` +
      ` (answered=${String(counts.answered)}, unentered=${String(counts.unentered)}, spawn-only=${String(counts["spawn-only"])}, inline-arrow=${String(counts["inline-arrow"])})`,
  );
  const roots = [...new Set(files.map((file) => file.split("/", 1)[0] ?? file))];
  if (roots.length > 1 && files.every((file) => file.includes("/"))) {
    for (const area of roots) {
      const c = countBuckets(results.filter(({ fn }) => (fn.file.split("/", 1)[0] ?? fn.file) === area));
      const ch = c.entered + c.unentered;
      console.log(
        `  ${area}: ${String(c.entered)}/${String(ch)} (${pctOf(c.entered, ch)}%)` +
          ` (answered=${String(c.answered)}, unentered=${String(c.unentered)}, spawn-only=${String(c["spawn-only"])}, inline-arrow=${String(c["inline-arrow"])})`,
      );
    }
  }
  if (compartments.length > 1) {
    const pad = Math.max(...compartments.map((c) => c.length));
    console.log("\nby compartment:");
    for (const area of compartments) {
      const c = countBuckets(results.filter(({ fn }) => compartmentOf(fn.file) === area));
      const ch = c.entered + c.unentered;
      const ratio = `${String(c.entered)}/${String(ch)}`.padStart(9);
      const pct = `${pctOf(c.entered, ch)}%`.padStart(6);
      console.log(
        `  ${area.padEnd(pad)}  ${ratio} (${pct})  ans=${String(c.answered).padStart(2)}  un=${String(c.unentered).padStart(3)}  spawn=${String(c["spawn-only"]).padStart(3)}  arrow=${String(c["inline-arrow"]).padStart(2)}`,
      );
    }
  }
  if (unentered.length > 0) {
    const clusters = [...Map.groupBy(unentered, ({ fn }) => fn.file).entries()].toSorted(
      ([fileA, a], [fileB, b]) => b.length - a.length || compareCodeUnits(fileA, fileB),
    );
    console.log(
      `\nunentered clusters (${String(unentered.length)} across ${String(clusters.length)} files):`,
    );
    for (const [file, group] of clusters) {
      const members = group.map(({ fn }) => `${fn.name}:${String(fn.declLine)}`).join(", ");
      console.log(`  ${file} (${String(group.length)}): ${members}`);
    }
  }
  if (audit.stale.length > 0) {
    console.log("\nstale answered-reach rows:");
    for (const row of audit.stale) console.log(`  ${row.path}  ${row.name}`);
  }
  if (audit.redundant.length > 0) {
    console.log("\nredundant answered-reach rows (already covered):");
    for (const row of audit.redundant) console.log(`  ${row.path}  ${row.name}`);
  }
  if (opts.suitesMap) {
    console.log("\nfile -> suites:");
    for (const file of files) {
      const own = map.get(file) ?? [];
      console.log(`  ${file}: ${own.length === 0 ? "(none)" : own.join(", ")}`);
    }
  }
  return exit;
}

function planReach(
  root: string,
  paths: readonly string[],
  base: string | null,
  askedSuites: readonly string[],
) {
  const { files: allTargets, prefixes } = targetFiles(root, paths);
  const diffLines = base === null ? null : addedLines(root, base);
  const untracked =
    base === null
      ? new Set<string>()
      : new Set(
          (gitMaybe(root, "ls-files", "--others", "--exclude-standard") ?? "").split("\n").filter(Boolean),
        );
  const files = allTargets.filter((file) => diffLines === null || diffLines.has(file) || untracked.has(file));
  const parsedByFile = new Map(files.map((file) => [file, functionsOf(root, file)] as const));
  const allFunctions = files.flatMap((file) => {
    const changed = diffLines?.get(file);
    const parsed = parsedByFile.get(file) ?? [];
    return changed === undefined
      ? parsed
      : parsed.filter((fn) => [...changed].some((ln) => ln >= fn.declLine && ln <= fn.endLine));
  });
  const uiTests = files.some((file) => file.startsWith("packages/ui/"))
    ? walkFiles(root, "packages/ui/test", TEST_FILE_RE)
    : [];
  const activeSuites =
    askedSuites.length > 0
      ? askedSuites.map((suite) => {
          const rel = normalizePath(root, suite);
          if (!statSync(join(root, rel)).isFile()) throw new Error(`--suites target is not a file: ${suite}`);
          return rel;
        })
      : [...walkFiles(root, "test", TEST_FILE_RE), ...uiTests];
  const reach = suiteReach(root, activeSuites);
  const repoFiles = [...new Set([...targetFiles(root, []).files, ...files])];
  const prodSpawners = productionSpawners(root, repoFiles);
  const spawnedEntries = new Set<string>();
  const entrySuites = new Map<string, string[]>();
  const mergeInto = (map: Map<string, string[]>, key: string, items: readonly string[]): void => {
    if (items.length > 0) map.set(key, [...new Set([...(map.get(key) ?? []), ...items])]);
  };
  for (const repoFile of repoFiles) {
    const { direct, spawned } = reach.byFile(repoFile);
    if (
      spawned.length > 0 &&
      (direct.length === 0 || ENTRYPOINT_RE.test(readFileSync(join(root, repoFile), "utf8")))
    ) {
      spawnedEntries.add(repoFile);
      mergeInto(entrySuites, repoFile, spawned);
    }
  }
  for (const [child, hosts] of prodSpawners) {
    mergeInto(
      entrySuites,
      child,
      hosts.flatMap((host) => Object.values(reach.byFile(host)).flat()),
    );
  }
  const spawnedSubtreeSuites = new Map<string, string[]>();
  for (const [entry, suites] of entrySuites) {
    for (const dep of expandSubtreeSpawnClosure(root, [entry])) mergeInto(spawnedSubtreeSuites, dep, suites);
  }
  const suiteMap = new Map(
    files.map((file) => {
      const { direct, spawned } = reach.byFile(file);
      return [
        file,
        [...new Set([...direct, ...spawned, ...(spawnedSubtreeSuites.get(file) ?? [])])],
      ] as const;
    }),
  );
  const selected =
    askedSuites.length > 0
      ? activeSuites
      : base !== null || paths.length > 0
        ? [...new Set(files.flatMap((file) => suiteMap.get(file) ?? []))].toSorted(compareCodeUnits)
        : [];
  const noRun =
    allFunctions.length === 0 ||
    ((base !== null || paths.length > 0) && askedSuites.length === 0 && selected.length === 0);
  return {
    prefixes,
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

if (import.meta.main) {
  await runCommand(
    {
      name: "reach",
      usage:
        "usage: reach.ts <worktree> [path]... [--diff <base>] [--lcov <file>]... [--save-lcov <file>] [--suites <file>]... [--suites-map] [--unentered] [--json] [--timeout s]",
      options: {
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
    async (args: CommandArgs) => {
      const [worktree = ".", ...paths] = args.positionals;
      const resolvedTree = resolve(worktree);
      if (!existsSync(resolvedTree) || !statSync(resolvedTree).isDirectory()) {
        return args.die(`worktree is not a directory: ${worktree}`);
      }
      const root = realpathSync(resolvedTree);
      const base = args.value("diff");
      if (
        base !== null &&
        (base.startsWith("-") || gitMaybe(root, "rev-parse", "--verify", `${base}^{commit}`) === null)
      ) {
        return args.die(`invalid --diff base: ${base}`);
      }
      const timeout = args.int("timeout") ?? 300;
      if (timeout <= 0) return args.die(`--timeout must be positive: ${String(timeout)}`);
      const [lcovPaths, askedSuites, saveTo] = [
        args.list("lcov"),
        args.list("suites"),
        args.value("save-lcov"),
      ];
      if (lcovPaths.length > 0 && (askedSuites.length > 0 || saveTo !== null)) {
        return args.die("--lcov cannot be combined with --suites or --save-lcov");
      }
      try {
        const plan = planReach(root, paths, base, askedSuites);
        if (lcovPaths.length === 0 && plan.noRun && saveTo !== null) {
          return args.die("cannot write --save-lcov when no suites run");
        }
        const lcovTexts =
          lcovPaths.length > 0
            ? lcovPaths.map((path) => {
                const abs = resolve(path);
                if (!existsSync(abs)) throw new Error(`LCOV file does not exist: ${path}`);
                return readFileSync(abs, "utf8");
              })
            : plan.noRun
              ? []
              : [await collectLcov(root, plan.selected, timeout, saveTo)];
        const coverage = mergeLcov(root, lcovTexts);
        for (const [child, hosts] of plan.prodSpawners) {
          if (hosts.some((host) => coverage.get(host)?.anyHit === true)) plan.spawnedEntries.add(child);
        }
        const ledger = readLedger(root);
        const { results, redundant } = classifyFunctions(
          plan.allFunctions,
          coverage,
          expandSubtreeSpawnClosure(root, plan.spawnedEntries),
          ledger.byKey,
        );
        const stale = staleLedgerRows(root, ledger.rows, plan.parsedByFile, {
          prefixes: plan.prefixes,
          isDiff: base !== null,
          fullTree: paths.length === 0,
        });
        return summarize(
          results,
          plan.files,
          plan.suiteMap,
          { stale, redundant },
          {
            unenteredOnly: args.flag("unentered"),
            suitesMap: args.flag("suites-map"),
            json: args.flag("json"),
          },
        );
      } catch (error) {
        return args.die(errorMessage(error));
      }
    },
  );
}
