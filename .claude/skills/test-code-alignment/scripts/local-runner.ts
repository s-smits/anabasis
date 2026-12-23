import {
  appendFileSync,
  containsPath,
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
  rm,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe, gitText } from "#src/meta/git.ts";
import { capturedJsonStringify, decodedJsonText, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, keyIfDefined } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { dirname, isAbsolute, isPrivateEnvPath, join, resolve } from "#src/meta/path.ts";
import { killProcessGroupId, runCaptured, runTextSyncOrThrow } from "#src/meta/subprocess.ts";
import { claimRoot, SUITE_SCRATCH_ROOT } from "#src/sandbox/policy.ts";
import { PER_TEST_WALL_MS, TEST_COMMAND } from "#tools/runtime/test-suite.ts";
import { boxable, boxVerdict, inBox, memoryKills, shutIn } from "./box.ts";
import type { Entered, TestNames } from "./entered.ts";
import { cleanLocalTestEnv, UNMEASURED_MS } from "./shared.ts";

const BUN_TAIL_BAIL =
  /(?:^|\n)Ran [1-9]\d* tests? across [1-9]\d* files?\. [^\n]+\nBailed out after [1-9]\d* failures?$/u;
const BUN_TAIL_COUNTS =
  /(?:^|\n) *(\d+) pass\n((?: *\d+ (?:skip|todo)\n)*)(?: *\d+ filtered out\n)? *(\d+) fail(?:\n *(\d+) errors?)?(?:\n *\d+ expect\(\) calls)?\nRan (\d+) tests? across (\d+) files?\. [^\n]+(?:\nBailed out after [1-9]\d* failures?)?$/u;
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

export type SuiteGroup = readonly (readonly [string, readonly string[], (string | undefined)?])[];
interface TestLimits {
  readonly maxConcurrency: number;
  readonly seconds: number;
  readonly deadline: number;
  readonly signal?: AbortSignal | undefined;
  readonly times?: ReadonlyMap<string, number>;
}

export async function mutationScratch(kind: string) {
  if (runtimeProcess.platform === "linux") {
    if (lstatSync(SUITE_SCRATCH_ROOT, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
      throw new Error("refusing symlinked test scratch");
    }
    const path = join(SUITE_SCRATCH_ROOT, `ana-mutate-${kind}-${crypto.randomUUID()}`);
    return { path, release: await claimRoot(path) };
  }
  const path = mkdtempSync(join(tmpdir(), `ana-mutate-${kind}-`));
  return { path, release: () => rm(path, { recursive: true, force: true }) };
}

// SAFETY: only an orphan that names this disposable copy or its scratch is ended, so nothing of the operator's.
function endOrphansOf(folders: readonly string[]): void {
  for (const line of runTextSyncOrThrow(["ps", "-axo", "pid=,ppid=,args="]).split("\n")) {
    const pid = /^\s*(?<pid>\d+)\s+1\s/u.exec(line)?.groups?.pid;
    if (
      pid !== undefined &&
      folders.some((path) => ["/", " "].some((next) => `${line} `.includes(path + next)))
    ) {
      killProcessGroupId(Number(pid), "SIGKILL");
    }
  }
}

export async function runBunTest(cwd: string, group: SuiteGroup, limits: TestLimits) {
  const grouped = group.length > 1;
  const paths = group.flatMap(([, files]) => files);
  const maxConcurrency = grouped ? Math.max(limits.maxConcurrency, 4) : limits.maxConcurrency;
  const remaining = Math.max(1, Math.ceil((limits.deadline - Date.now()) / 1000));
  const estimate = group.reduce((sum, [name]) => sum + (limits.times?.get(name) ?? UNMEASURED_MS), 0);
  const allowed = Math.min(
    limits.seconds,
    limits.times === undefined ? Infinity : 30 + Math.ceil(estimate / 100),
  );
  const seconds = Math.min(allowed, remaining);
  const runTmp = await mutationScratch("tmp");
  const folders = [cwd, runTmp.path].flatMap((path) => [resolve(path), realpathSync(path)]);
  const boxed = inBox() && boxable(cwd);
  try {
    const argv = [
      ...TEST_COMMAND,
      "--bail",
      `--max-concurrency=${String(maxConcurrency)}`,
      `--timeout=${String(Math.min(PER_TEST_WALL_MS, allowed * 600))}`,
      ...group.flatMap((entry) => (entry[2] === undefined ? [] : ["-t", entry[2]])),
      ...paths.map(exactPath),
    ];
    const killsBefore = memoryKills();
    const ran = await runCaptured(shutIn(argv, [cwd, runTmp.path], boxed), {
      cwd,
      env: cleanLocalTestEnv(runTmp.path),
      timeout: seconds * 1000,
      ...keyIfDefined("signal", limits.signal),
    });
    const ended = boxed ? boxVerdict(ran.exitCode, killsBefore, memoryKills()) : undefined;
    const said =
      ended === undefined ? parseBunVerdict(ran.exitCode, ran.stderr, paths.length, grouped) : ended;
    return { said, stderr: ran.stderr, cut: ran.exitCode === null };
  } finally {
    endOrphansOf(folders);
    await runTmp.release();
  }
}

const MOST_CUTS = 2;

export async function runOrderedSuites(
  req: TestLimits & {
    readonly clone: string;
    readonly ordered: SuiteGroup;
    readonly killed: Record<string, boolean | null>;
    readonly times: ReadonlyMap<string, number>;
    readonly stopAtKill: boolean;
    readonly soloHead: number;
    readonly waveSize: number;
    readonly passesUnmutated: (entry: SuiteGroup[number]) => Promise<boolean>;
  },
): Promise<boolean> {
  let cuts = 0;
  const run = async (group: SuiteGroup) => {
    const ran = await runBunTest(req.clone, group, req);
    if (ran.cut) cuts += 1;
    return ran;
  };
  const verdictOf = async (entry: SuiteGroup[number]) => {
    const { said } = await run([entry]);
    return said === true && !(await req.passesUnmutated(entry)) ? null : said;
  };
  const runSolo = async (entries: SuiteGroup) => {
    for (const [name, paths, only] of entries) {
      if (Date.now() >= req.deadline) return "deadline" as const;
      if (cuts >= MOST_CUTS) return "hangs" as const;
      const before = cuts;
      const part = only === undefined ? null : await verdictOf([name, paths, only]);
      const verdict = part ?? (cuts > before ? null : await verdictOf([name, paths]));
      if (req.signal?.aborted === true) return "deadline" as const;
      req.killed[name] = verdict;
      if (verdict === true && req.stopAtKill) return "killed" as const;
    }
    return "next" as const;
  };
  if (!req.stopAtKill || req.ordered.length <= 1) return (await runSolo(req.ordered)) === "deadline";
  const headStep = await runSolo(req.ordered.slice(0, req.soloHead));
  if (headStep !== "next") return headStep === "deadline";
  const rest = req.ordered.slice(req.soloHead);
  const tail = rest.filter((entry) => entry[2] === undefined);
  for (let i = 0; i < tail.length; i += req.waveSize) {
    if (Date.now() >= req.deadline) return true;
    if (cuts >= MOST_CUTS) return false;
    const chunk = tail.slice(i, i + req.waveSize);
    if (chunk.length === 1) {
      const step = await runSolo(chunk);
      if (step !== "next") return step === "deadline";
      continue;
    }
    const { said, stderr } = await run(chunk);
    if (req.signal?.aborted === true) return true;
    if (said === false) {
      for (const [name] of chunk) req.killed[name] = false;
      continue;
    }
    const suspect = said === true ? chunk.find(([, ps]) => ps.some((p) => stderr.includes(p))) : undefined;
    const prioritized = suspect === undefined ? chunk : [suspect, ...chunk.filter((e) => e !== suspect)];
    const step = await runSolo(prioritized);
    if (step !== "next") return step === "deadline";
  }
  return (await runSolo(rest.filter((entry) => entry[2] !== undefined))) === "deadline";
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
  "-c",
  "maintenance.auto=false",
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
    if (isPrivateEnvPath(rel) || ignored.has(rel) || ignored.has(`${rel}/`)) return false;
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

export type Health = "passes" | "failed" | "no verdict";
export interface HealthStore {
  readonly of: (paths: readonly string[]) => Health | undefined;
  readonly set: (paths: readonly string[], health: Health) => void;
}

export function healthStore(commit: string | undefined, cachePath: string | undefined): HealthStore {
  const path = commit === undefined ? undefined : cachePath;
  const known = new Map<string, Health>();
  if (path !== undefined && existsSync(path)) {
    const held = asRecord(decodedJsonText(readFileSync(path, "utf8")));
    const suites = held?.commit === commit ? asRecord(held?.suites) : null;
    for (const [paths, health] of Object.entries(suites ?? {}))
      if (health === "passes" || health === "failed" || health === "no verdict") known.set(paths, health);
  }
  return {
    of: (paths) => known.get(paths.join("\0")),
    set: (paths, health) => {
      known.set(paths.join("\0"), health);
      if (path === undefined) return;
      mkdirSync(dirname(path), { recursive: true });
      replaceFile(path, `${capturedJsonStringify({ commit, suites: Object.fromEntries(known) })}\n`);
    },
  };
}

export interface BatchStdinPayload {
  readonly commit?: string;
  readonly watchStdin?: boolean;
  readonly yields?: readonly (readonly [string, { readonly runs: number; readonly kills: number }])[];
  readonly timings?: Readonly<Record<string, number>>;
  readonly names?: TestNames;
  readonly jobs: readonly {
    readonly file: string;
    readonly suites: Readonly<Record<string, readonly string[]>>;
    readonly entered?: Entered;
    readonly tries?: number;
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
