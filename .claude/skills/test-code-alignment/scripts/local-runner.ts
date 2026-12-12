import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  replaceFile,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe, gitText } from "#src/meta/git.ts";
import { capturedJsonParse, capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, type JsonObject } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { tmpdir } from "#src/meta/os.ts";
import { dirname, isAbsolute, join, resolve } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { capturedExecPath, runtimeProcess } from "#src/meta/process.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import { PER_TEST_WALL_MS } from "#tools/runtime/test-suite.ts";
import { cleanLocalTestEnv, type FileCoverage } from "./shared.ts";

const BUN_TAIL_BAIL =
  /(?:^|\n)Ran [1-9]\d* tests? across [1-9]\d* files?\. [^\n]+\nBailed out after [1-9]\d* failures?$/u;
const BUN_TAIL_COUNTS =
  /(?:^|\n) *(\d+) pass\n((?: *\d+ (?:skip|todo)\n)*) *(\d+) fail(?:\n *(\d+) errors?)?(?:\n *\d+ expect\(\) calls)?\nRan (\d+) tests? across (\d+) files?\. [^\n]+(?:\nBailed out after [1-9]\d* failures?)?$/u;
const BUN_ERROR_LINE = /(?:^|\n) *[1-9]\d* errors?(?:\n|$)/u;
const exactPath = (p: string) => (/^\.{0,2}\//u.test(p) ? p : `./${p}`);

export function parseBunVerdict(
  exitCode: number | null,
  stderr: string,
  expectedFiles?: number,
  grouped = (expectedFiles ?? 1) > 1,
): boolean | null {
  if (exitCode === null) return null;
  const tail = stderr.replaceAll("\r\n", "\n").trimEnd();
  const counts = BUN_TAIL_COUNTS.exec(tail);
  if (counts === null) {
    return exitCode !== 0 && !BUN_ERROR_LINE.test(tail) && BUN_TAIL_BAIL.test(tail) ? true : null;
  }
  const [pass, skipLines, fail, errors, ran, files] = [
    Number(counts[1]),
    counts[2] ?? "",
    Number(counts[3]),
    Number(counts[4] ?? "0"),
    Number(counts[5]),
    Number(counts[6]),
  ];
  const skipped = [...skipLines.matchAll(/(\d+)\s+(?:skip|todo)/gu)].reduce((s, m) => s + Number(m[1]), 0);
  const minFiles = expectedFiles ?? 1;
  if (ran <= 0 || files < 1 || errors > 0) return null;
  if (exitCode === 0) {
    if (grouped && (skipped > 0 || pass < minFiles)) return null;
    return pass > 0 && fail === 0 && pass + skipped === ran && files >= minFiles ? false : null;
  }
  return fail > 0 && pass + skipped + fail <= ran ? true : null;
}

export async function runBunTest(
  cwd: string,
  paths: readonly string[],
  seconds: number,
  maxConcurrency: number,
  opts: {
    readonly flags?: readonly string[];
    readonly signal?: AbortSignal | undefined;
    readonly expectedFiles?: number | undefined;
    readonly grouped?: boolean | undefined;
  } = {},
): Promise<{ readonly said: boolean | null; readonly stderr: string }> {
  const runTmp = mkdtempSync(join(tmpdir(), "ana-mutate-tmp-"));
  try {
    const argv = [
      capturedExecPath,
      "test",
      "--bail",
      `--max-concurrency=${String(maxConcurrency)}`,
      `--timeout=${String(PER_TEST_WALL_MS)}`,
      ...(opts.flags ?? []),
      ...paths.map(exactPath),
    ];
    const ran = await runCaptured(argv, {
      cwd,
      env: cleanLocalTestEnv(runTmp),
      timeout: seconds * 1000,
      ...keyIfDefined("signal", opts.signal),
    });
    return {
      said: parseBunVerdict(ran.exitCode, ran.stderr, opts.expectedFiles, opts.grouped),
      stderr: ran.stderr,
    };
  } finally {
    rmSync(runTmp, { recursive: true, force: true });
  }
}

export async function runOrderedSuites(req: {
  readonly clone: string;
  readonly ordered: readonly (readonly [string, readonly string[]])[];
  readonly killed: Record<string, boolean | null>;
  readonly times: ReadonlyMap<string, number>;
  readonly maxConcurrency: number;
  readonly stopAtKill: boolean;
  readonly seconds: number;
  readonly deadline: number;
  readonly signal?: AbortSignal | undefined;
  readonly soloHead: number;
  readonly waveSize: number;
  readonly onVerdict: (suite: string, killed: boolean) => void;
}): Promise<boolean> {
  const runSolo = async (entries: readonly (readonly [string, readonly string[]])[]) => {
    for (const [name, paths] of entries) {
      if (Date.now() >= req.deadline) return "deadline" as const;
      const remaining = Math.max(1, Math.ceil((req.deadline - Date.now()) / 1000));
      const budget = Math.min(req.seconds, remaining, 30 + Math.ceil((req.times.get(name) ?? 0) / 100));
      const { said } = await runBunTest(req.clone, paths, budget, req.maxConcurrency, {
        signal: req.signal,
        expectedFiles: paths.length,
        grouped: false,
      });
      if (req.signal?.aborted === true) return "deadline" as const;
      req.killed[name] = said;
      if (said !== null) req.onVerdict(name, said);
      if (said === true && req.stopAtKill) return "killed" as const;
    }
    return "next" as const;
  };
  if (!req.stopAtKill || req.ordered.length <= 1) return (await runSolo(req.ordered)) === "deadline";
  const headStep = await runSolo(req.ordered.slice(0, req.soloHead));
  if (headStep !== "next") return headStep === "deadline";
  const tail = req.ordered.slice(req.soloHead);
  for (let i = 0; i < tail.length; i += req.waveSize) {
    if (Date.now() >= req.deadline) return true;
    const chunk = tail.slice(i, i + req.waveSize);
    if (chunk.length === 1) {
      const step = await runSolo(chunk);
      if (step !== "next") return step === "deadline";
      continue;
    }
    const allPaths = chunk.flatMap(([, paths]) => paths);
    const remaining = Math.max(1, Math.ceil((req.deadline - Date.now()) / 1000));
    const est = chunk.reduce((sum, [name]) => sum + (req.times.get(name) ?? 0), 0);
    const budget = Math.min(req.seconds, remaining, 30 + Math.ceil(est / 100));
    const { said, stderr } = await runBunTest(req.clone, allPaths, budget, Math.max(req.maxConcurrency, 4), {
      signal: req.signal,
      expectedFiles: allPaths.length,
      grouped: true,
    });
    if (req.signal?.aborted === true) return true;
    if (said === false) {
      for (const [name] of chunk) {
        req.killed[name] = false;
        req.onVerdict(name, false);
      }
      continue;
    }
    const suspect = said === true ? chunk.find(([, ps]) => ps.some((p) => stderr.includes(p))) : undefined;
    const prioritized = suspect === undefined ? chunk : [suspect, ...chunk.filter((e) => e !== suspect)];
    const step = await runSolo(prioritized);
    if (step !== "next") return step === "deadline";
  }
  return false;
}

const CLONE_MARKER = ".ana-mutate-clone";
const CLONE_MAGIC = "ana-mutate-clone:";
const GIT_COMMIT = [
  "-c",
  "user.email=mutate@local",
  "-c",
  "user.name=mutate",
  "-c",
  "commit.gpgsign=false",
  "commit",
  "--no-verify",
  "-q",
  "-m",
  "clone",
];

function assertOwnedClone(clone: string, realRoot: string): boolean {
  const st = lstatSync(clone, { throwIfNoEntry: false });
  if (st === undefined) return false;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`refusing non-directory or symlink clone path: ${clone}`);
  }
  const realClone = realpathSync(clone);
  if (containsPath(realRoot, realClone)) {
    throw new Error(`refusing clone path containing source root: ${clone}`);
  }
  const markerPath = join(clone, CLONE_MARKER);
  const markerSt = lstatSync(markerPath, { throwIfNoEntry: false });
  if (markerSt?.isFile() !== true || !readFileSync(markerPath, "utf8").startsWith(CLONE_MAGIC)) {
    throw new Error(`refusing to remove existing non-clone path: ${clone}`);
  }
  const gitSt = lstatSync(join(clone, ".git"), { throwIfNoEntry: false });
  if (gitSt !== undefined && !gitSt.isDirectory()) {
    throw new Error(`refusing clone path with linked or non-directory .git: ${clone}`);
  }
  const top = gitMaybe(clone, "rev-parse", "--show-toplevel");
  if (gitSt !== undefined) {
    if (top === null || realpathSync(top) !== realClone) {
      throw new Error(`refusing clone path with inconsistent git root: ${clone}`);
    }
  } else if (top !== null) {
    throw new Error(`refusing clone path inside foreign git worktree: ${clone}`);
  }
  return true;
}

function isReusableClone(clone: string, realRoot: string, reuseCommit: string): boolean {
  if (!assertOwnedClone(clone, realRoot)) return false;
  if (readFileSync(join(clone, CLONE_MARKER), "utf8").trim() !== `${CLONE_MAGIC}${reuseCommit}`) {
    return false;
  }
  return lstatSync(join(clone, ".git"), { throwIfNoEntry: false })?.isDirectory() === true;
}

export function resetOwnedClone(clone: string): void {
  gitText(clone, "reset", "--hard", "-q", "HEAD");
  gitText(
    clone,
    "clean",
    "-ffdxq",
    "-e",
    CLONE_MARKER,
    "-e",
    "node_modules",
    "-e",
    "packages/ui/node_modules",
  );
}

function copyTree(
  realRoot: string,
  dest: string,
  ignored: ReadonlySet<string>,
  hasGit: boolean,
  stamp: string,
): void {
  const prefix = `${realRoot}/`;
  const keep = (src: string): boolean => {
    const rel = src.startsWith(prefix) ? src.slice(prefix.length) : "";
    if (rel !== "" && (ignored.has(rel) || ignored.has(`${rel}/`))) return false;
    const stat = lstatSync(src, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() === true) {
      try {
        return !isAbsolute(readlinkSync(src)) && containsPath(realpathSync(src), realRoot);
      } catch {
        return false;
      }
    }
    return true;
  };
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, CLONE_MARKER), `${CLONE_MAGIC}preparing\n`);
  for (const name of readdirSync(realRoot)) {
    if (name !== ".git" && !ignored.has(name) && !ignored.has(`${name}/`)) {
      cpSync(join(realRoot, name), join(dest, name), {
        recursive: true,
        verbatimSymlinks: true,
        filter: keep,
      });
    }
  }
  if (hasGit) {
    gitText(dest, "init", "-q");
    if (existsSync(join(dest, ".git", "info"))) {
      appendFileSync(join(dest, ".git", "info", "exclude"), `${CLONE_MARKER}\n`);
    }
    gitText(dest, "add", "-A");
    gitText(dest, ...GIT_COMMIT);
  }
  writeFileSync(join(dest, CLONE_MARKER), stamp);
}

function linkNodeModules(root: string, clones: readonly string[]): void {
  for (const rel of ["node_modules", join("packages", "ui", "node_modules")]) {
    const target = resolve(root, rel);
    if (!existsSync(target)) continue;
    const real = realpathSync(target);
    for (const clone of clones) {
      const link = join(clone, rel);
      if (existsSync(dirname(link)) && !existsSync(link)) symlinkSync(real, link);
    }
  }
}

export function prepareClones(
  root: string,
  clonesPrefix: string,
  count: number,
  reuseCommit?: string,
): string[] {
  const realRoot = realpathSync(resolve(root));
  const clones = Array.from({ length: count }, (_, i) => `${clonesPrefix}.clone-${String(i)}`);
  if (reuseCommit !== undefined && clones.every((clone) => isReusableClone(clone, realRoot, reuseCommit))) {
    for (const clone of clones) {
      try {
        resetOwnedClone(clone);
      } catch (error) {
        renameSync(clone, `${clone}.broken-${crypto.randomUUID().slice(0, 8)}`);
        throw error;
      }
    }
    linkNodeModules(root, clones);
    return clones;
  }
  const listedIgn = gitMaybe(
    root,
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
  );
  const ignored = new Set([
    "node_modules",
    "node_modules/",
    "packages/ui/node_modules",
    "packages/ui/node_modules/",
    ...(listedIgn ?? "").split("\0").filter(Boolean),
  ]);
  const hasGit = gitMaybe(root, "rev-parse", "--absolute-git-dir") !== null;
  const stamp = `${CLONE_MAGIC}${reuseCommit ?? "fresh"}\n`;
  for (const [i, clone] of clones.entries()) {
    if (assertOwnedClone(clone, realRoot)) rmSync(clone, { recursive: true, force: true });
    if (i === 0) {
      copyTree(realRoot, clone, ignored, hasGit, stamp);
    } else if (clones[0] !== undefined) {
      mkdirSync(clone, { recursive: true });
      writeFileSync(join(clone, CLONE_MARKER), `${CLONE_MAGIC}preparing\n`);
      cpSync(clones[0], clone, {
        recursive: true,
        verbatimSymlinks: true,
        filter: (src) => !src.endsWith(`/${CLONE_MARKER}`),
      });
      writeFileSync(join(clone, CLONE_MARKER), stamp);
    }
  }
  linkNodeModules(root, clones);
  return clones;
}

export interface BaselineStore {
  readonly commit: string | undefined;
  readonly cachePath: string | undefined;
  readonly paths: ReadonlyMap<string, readonly string[]>;
  readonly cached: Readonly<Record<string, CachedSuite>>;
  readonly times: Map<string, number>;
  readonly failed: Map<string, "failed" | "no verdict">;
  readonly lcov: Map<string, Map<string, FileCoverage>>;
  readonly warned: Set<string>;
}

interface CachedSuite {
  readonly ms: number;
  readonly zero?: Readonly<Record<string, readonly number[]>>;
}

const suiteCacheKey = (name: string, paths: readonly string[]) =>
  `${name}\0${[...paths].toSorted().join("\0")}`;

function parseCachedLcov(covRec: JsonObject): Map<string, FileCoverage> {
  const fileMap = new Map<string, FileCoverage>();
  for (const [file, rawLines] of Object.entries(covRec)) {
    if (!Array.isArray(rawLines)) continue;
    const lines = new Map<number, number>();
    for (const line of rawLines) if (isNumber(line)) lines.set(line, 0);
    fileMap.set(file, { lines, anyHit: false, allHit: false });
  }
  return fileMap;
}

export function loadBaselineStore(
  commit: string | undefined,
  cachePath: string | undefined,
  paths: ReadonlyMap<string, readonly string[]>,
): BaselineStore {
  const cached: Record<string, CachedSuite> = {};
  const store: BaselineStore = {
    commit,
    cachePath,
    paths,
    cached,
    times: new Map(),
    failed: new Map(),
    lcov: new Map(),
    warned: new Set(),
  };
  if (commit === undefined || cachePath === undefined || !existsSync(cachePath)) return store;
  try {
    const raw = asRecord(capturedJsonParse(readFileSync(cachePath, "utf8")));
    const suites = raw?.commit === commit ? asRecord(raw.suites) : null;
    if (suites === null) return store;
    for (const [key, entry] of Object.entries(suites)) {
      const rec = asRecord(entry);
      if (rec === null || !isNumber(rec.ms)) continue;
      const covRec = asRecord(rec.zero);
      const zeroEntries =
        covRec === null
          ? []
          : Object.entries(covRec).flatMap(([file, nums]) =>
              Array.isArray(nums) ? [[file, nums.filter(isNumber)] as const] : [],
            );
      cached[key] = {
        ms: rec.ms,
        ...keyIfDefined("zero", zeroEntries.length === 0 ? undefined : Object.fromEntries(zeroEntries)),
      };
    }
    for (const [name, suitePaths] of paths) {
      const hit = cached[suiteCacheKey(name, suitePaths)];
      if (hit === undefined) continue;
      store.times.set(name, hit.ms);
      if (hit.zero !== undefined) store.lcov.set(name, parseCachedLcov(hit.zero));
    }
  } catch {
    return store;
  }
  return store;
}

export function saveBaselineStore(store: BaselineStore): void {
  if (store.commit === undefined || store.cachePath === undefined) return;
  const suites: Record<string, CachedSuite> = { ...store.cached };
  for (const [name, ms] of store.times) {
    const suitePaths = store.paths.get(name);
    if (suitePaths === undefined) continue;
    const fileMap = store.lcov.get(name);
    const zeroEntries =
      fileMap === undefined
        ? []
        : [...fileMap].flatMap(([file, cov]) => {
            const zeros = [...cov.lines].flatMap(([line, hits]) => (hits === 0 ? [line] : []));
            return zeros.length === 0 ? [] : [[file, zeros] as const];
          });
    const zero = zeroEntries.length === 0 ? undefined : Object.fromEntries(zeroEntries);
    suites[suiteCacheKey(name, suitePaths)] = { ms, ...keyIfDefined("zero", zero) };
  }
  mkdirSync(dirname(store.cachePath), { recursive: true });
  replaceFile(store.cachePath, `${capturedJsonStringify({ commit: store.commit, suites })}\n`);
}

export interface BatchStdinPayload {
  readonly commit?: string;
  readonly watchStdin?: boolean;
  readonly jobs: readonly {
    readonly file: string;
    readonly suites: Readonly<Record<string, readonly string[]>>;
    readonly ids?: readonly string[];
  }[];
}

export async function readBatchStdin(): Promise<{
  readonly payload: BatchStdinPayload;
  readonly stopWatch: () => void;
  readonly signal: AbortSignal;
}> {
  const reader = Bun.stdin.stream().getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += decoder.decode(chunk.value, { stream: true });
    const nl = buf.indexOf("\n");
    if (nl !== -1) {
      buf = buf.slice(0, nl);
      break;
    }
  }
  const payload = parseJsonAs<BatchStdinPayload>(buf);
  const controller = new AbortController();
  let finished = false;
  const onSig = () => controller.abort();
  runtimeProcess.on("SIGINT", onSig);
  runtimeProcess.on("SIGTERM", onSig);
  if (payload.watchStdin === true) {
    (async () => {
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
        }
      } catch {
        // Closed stdin triggers abort below.
      }
      if (!finished) controller.abort();
    })().catch(() => undefined);
  }
  return {
    payload,
    signal: controller.signal,
    stopWatch: () => {
      finished = true;
      runtimeProcess.off("SIGINT", onSig);
      runtimeProcess.off("SIGTERM", onSig);
      reader.cancel().catch(() => undefined);
    },
  };
}
