import { boundText } from "#src/meta/text.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  statSync,
} from "#src/meta/filesystem.ts";
import { availableParallelism, loadavg } from "#src/meta/os.ts";
import { processAnswers, runtimeProcess } from "#src/meta/process.ts";
import { join, resolve } from "#src/meta/path.ts";
import { compareCodeUnits } from "#src/meta/digest.ts";
import {
  decodeOutput,
  interruptAndReapProcessGroup,
  killProcessGroup,
  runSync,
  terminateAndReapProcessGroupId,
} from "#src/meta/subprocess.ts";
import { claim, releaseRoot, SUITE_SCRATCH_ROOT } from "#src/sandbox/policy.ts";

const REPO_ROOT = join(import.meta.dir, "../..");
const TIMINGS = join(REPO_ROOT, "test/.test-timings.json");
const OPERAND_FLAGS = new Set([
  "-t",
  "--test-name-pattern",
  "--reporter-outfile",
  "--coverage-dir",
  "--path-ignore-patterns",
  "--timings",
  "--changed",
  "--preload",
  "-r",
  "--config",
  "--env-file",
  "--cwd",
]);
const positive = (name: string, text: string): number => {
  if (!/^[1-9]\d*$/u.test(text)) throw new Error(`${name} must be a positive integer`);
  return Number(text);
};
const IDLE_WALL_SECONDS = positive("ANA_TEST_IDLE_SECONDS", Bun.env.ANA_TEST_IDLE_SECONDS ?? "180");
export const NOT_FOR_TESTS: ReadonlySet<string> = new Set([
  "CLAUDECODE",
  "AGENT",
  "REPL_ID",
  "GITHUB_ACTIONS",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "ANA_HOSTS",
  "ANA_CHECK_HOSTS",
  "EVAL_RUNNER",
]);
const GRACE_MS = 15_000;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

export const PER_TEST_WALL_MS = 60_000;

export const TEST_COMMAND = [
  runtimeProcess.execPath,
  "--no-orphans",
  "test",
  "--preload",
  join(import.meta.dir, "keep-orphans.ts"),
];
const NAMES_TESTS = /^(?:-t|--test-name-pattern)/u;
const commonFlags = (requested: readonly string[]) => [
  "--max-concurrency=4",
  `--timeout=${String(PER_TEST_WALL_MS)}`,
  `--timings=${TIMINGS}`,
  ...(requested.some((argument) => NAMES_TESTS.test(argument)) ? [] : ["--update-timings"]),
  ...(Bun.env.ANA_TEST_BAIL === "1" ? ["--bail"] : []),
];

interface WalledRun {
  exitCode: number | null;
  reported: Set<string>;
  failed: Set<string>;
  unfinished: Set<string>;
  listed: boolean;
  inFlight: string | null;
  errors: number;
}

type Reason = "stands" | "already-failed" | "none-left" | "never-finished" | "unhandled-error";

let active: Bun.Subprocess | null = null;

const fileIdentity = (path: string): string => (existsSync(path) ? realpathSync(path) : path);

const hostLoad = (): number => loadavg()[0] ?? 0;

function workerCount(override: string | undefined): number {
  if (override !== undefined) return positive("ANA_TEST_WORKERS", override);
  const cores = availableParallelism();
  return Math.max(2, cores - 2 - Math.round(Math.max(0, hostLoad() - cores) / 2));
}

function testFilesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .toSorted((a, b) => compareCodeUnits(a.name, b.name))
    .flatMap((entry) => {
      if (entry.name === "node_modules" || entry.name === ".git") return [];
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return testFilesUnder(full);
      return entry.isFile() && TEST_FILE.test(entry.name) ? [full] : [];
    });
}

function scanRequest(requested: readonly string[]) {
  let cwd = REPO_ROOT;
  const fileIndexes: number[] = [];
  let operand = false;
  for (const [index, argument] of requested.entries()) {
    if (operand) {
      operand = false;
      continue;
    }
    if (argument === "--cwd") cwd = resolve(REPO_ROOT, requested[index + 1] ?? ".");
    if (argument.startsWith("--cwd=")) cwd = resolve(REPO_ROOT, argument.slice(6));
    if (OPERAND_FLAGS.has(argument)) {
      operand = true;
      continue;
    }
    if (argument.startsWith("-") || !argument.includes("/") || /[*?[\]{}()|\\^$+]/u.test(argument)) continue;
    if (
      TEST_FILE.test(argument) ||
      statSync(resolve(cwd, argument), { throwIfNoEntry: false })?.isDirectory() === true
    ) {
      fileIndexes.push(index);
    }
  }
  return { cwd, fileIndexes };
}

function requestedFiles(requested: readonly string[]): string[] {
  const { cwd, fileIndexes } = scanRequest(requested);
  return fileIndexes.flatMap((index) => {
    const file = requested[index] ?? "";
    const full = resolve(cwd, file);
    if (!existsSync(full)) throw new Error(`requested test file does not exist: ${file}`);
    return statSync(full).isDirectory() ? testFilesUnder(full).map(fileIdentity) : [fileIdentity(full)];
  });
}

function testCommand(requested: readonly string[], workers: string | undefined): string[] {
  requestedFiles(requested);
  const browsers = workers === undefined && requested.some((path) => path.includes("packages/ui/test"));
  const count = browsers ? Math.min(4, workerCount(workers)) : workerCount(workers);
  const command = [...TEST_COMMAND, `--parallel=${String(count)}`, "--no-isolate", ...commonFlags(requested)];
  return [...command, ...requested];
}

function processRows(): string[][] {
  const listed = decodeOutput(runSync(["ps", "-axo", "pid=,ppid=,%cpu=,args="]).stdout);
  return listed
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/u));
}

function descendantsOf(pid: number): string[][] {
  const rows = processRows();
  const found = new Set([String(pid)]);
  for (let before = 0; before < found.size;) {
    before = found.size;
    for (const [child = "", parent = ""] of rows) if (found.has(parent)) found.add(child);
  }
  return rows.filter(([child = ""]) => found.has(child) && Number(child) !== pid);
}

function end(rows: readonly string[][]): void {
  for (const pid of rows.map(([first]) => Number(first)).filter((one) => one > 1)) {
    try {
      runtimeProcess.kill(pid, "SIGKILL");
    } catch {
      // Process may have exited since the scan.
    }
  }
}

async function killStrays(rows: readonly string[][]): Promise<void> {
  const answers = ([pid]: readonly string[]) => processAnswers(Number(pid));
  const pidsOf = (some: readonly string[][]) => some.map(([pid]) => pid).join(", ");
  const strays = rows.filter(answers);
  end(strays);
  for (let elapsed = 0; elapsed < 500 && strays.some(answers); elapsed += 10) await Bun.sleep(10);
  if (strays.length > 0) {
    console.error(
      `idle-wall: ended ${String(strays.length)} descendant(s) outside the group: ${pidsOf(strays)}`,
    );
  }
  const survivors = strays.filter(answers);
  if (survivors.length > 0) console.error(`idle-wall: descendants survived SIGKILL: ${pidsOf(survivors)}`);
}

const endNaming = (roots: readonly string[]): void =>
  end(
    processRows().filter(
      ([pid, ...rest]) =>
        Number(pid) !== runtimeProcess.pid && roots.some((root) => rest.slice(2).join(" ").includes(root)),
    ),
  );

function startWall(child: Bun.Subprocess, state: { lastOutputAt: number; walled: boolean }) {
  let cleanup: Promise<void> = Promise.resolve();
  const ticker = setInterval(() => {
    const busy = hostLoad();
    const wall = Math.round(IDLE_WALL_SECONDS * Math.max(1, busy / availableParallelism()));
    if (state.walled || performance.now() - state.lastOutputAt < wall * 1000) return;
    state.walled = true;
    clearInterval(ticker);
    cleanup = (async () => {
      console.error(
        `idle-wall: no output for ${String(wall)} s at a load average of ${busy.toFixed(1)} on ${String(availableParallelism())} cores; interrupting the test run.`,
      );
      const descendants = descendantsOf(child.pid);
      const lines = descendants.map((row) => boundText(row.toSpliced(1, 1).join(" "), 240).shown);
      console.error(`idle-wall: descendants when the wall fired (pid, %cpu, command):\n${lines.join("\n")}`);
      if (!(await interruptAndReapProcessGroup(child, GRACE_MS))) {
        console.error("idle-wall: some process in the group survived SIGKILL.");
      }
      await killStrays(descendants);
    })().catch((cause: unknown) => {
      killProcessGroup(child, "SIGKILL");
      console.error("idle-wall: cleanup failed", cause);
    });
  }, 1000);
  return { stop: () => clearInterval(ticker), settled: () => cleanup };
}

function outputReader(cwd: string) {
  const run: Omit<WalledRun, "exitCode"> = {
    reported: new Set<string>(),
    failed: new Set<string>(),
    unfinished: new Set<string>(),
    listed: false,
    inFlight: null,
    errors: 0,
  };
  const norm = (p: string) =>
    fileIdentity(
      resolve(
        cwd,
        p
          .trim()
          .replace(/:$/u, "")
          .replace(/ \(\d+s\)$/u, "")
          .replaceAll("\\", "/"),
      ),
    );
  const scanLine = (line: string): void => {
    if (/^(?:Interrupted while still running:|\d+ file\(s\) had not started:$)/u.test(line)) {
      run.listed = true;
      return;
    }
    const named = run.listed
      ? /^ {2}\S+\.(?:test|spec)\.[cm]?[jt]sx?:?(?: \(\d+s\))?$/u.exec(line)?.[0]
      : undefined;
    const ended = named ?? /^✗ (.+?) \((?:worker crashed|aborted:|no live workers)/u.exec(line)?.[1];
    if (ended !== undefined) {
      run.unfinished.add(norm(ended));
      return;
    }
    if (/^\S+\.(?:test|spec)\.[cm]?[jt]sx?:$/u.test(line)) {
      run.inFlight = fileIdentity(resolve(cwd, line.slice(0, -1)));
      return;
    }
    if (run.inFlight === null || !/^\((?:pass|fail|skip|todo)\) /u.test(line)) {
      if (line.startsWith("# Unhandled error")) run.errors += 1;
      return;
    }
    run.reported.add(run.inFlight);
    if (line.startsWith("(fail) ")) run.failed.add(run.inFlight);
  };
  return { run, scanLine };
}

async function runSandboxed(command: string[], temporaryRoot: string, cwd: string): Promise<WalledRun> {
  const child = Bun.spawn(command, {
    cwd: REPO_ROOT,
    env: {
      ...Object.fromEntries(Object.entries(Bun.env).filter(([name]) => !NOT_FOR_TESTS.has(name))),
      ANA_TEST_TMPDIR: temporaryRoot,
    },
    stdin: "inherit",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  active = child;
  const state = { lastOutputAt: performance.now(), walled: false };
  let pending = "";
  const { run, scanLine } = outputReader(cwd);
  const relay = async (
    source: ReadableStream<Uint8Array>,
    sink: typeof Bun.stdout,
    holds: "results" | "output",
  ): Promise<void> => {
    const writer = sink.writer();
    for await (const chunk of source) {
      state.lastOutputAt = performance.now();
      await writer.write(chunk);
      await writer.flush();
      if (holds === "output") continue;
      const lines = (pending + new TextDecoder().decode(chunk)).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) scanLine(line);
    }
    if (holds === "results" && pending !== "") scanLine(pending);
    await writer.end();
  };
  const wall = startWall(child, state);
  try {
    await Promise.all([
      relay(child.stdout, Bun.stdout, "output"),
      relay(child.stderr, Bun.stderr, "results"),
    ]);
    const exitCode = await child.exited;
    wall.stop();
    return { ...run, exitCode: state.walled ? null : exitCode };
  } finally {
    wall.stop();
    await terminateAndReapProcessGroupId(child.pid);
    await wall.settled();
    if (active === child) active = null;
  }
}

function attribute(
  first: WalledRun,
  asked: readonly string[],
): { exitCode: number; because: Reason; subject: readonly string[] } {
  const fails = (because: Reason, subject: readonly string[] = []) => ({ exitCode: 1, because, subject });
  if (first.errors > 0) return fails("unhandled-error");
  if (first.exitCode !== null) return { exitCode: first.exitCode, because: "stands", subject: [] };
  if (first.failed.size > 0) return fails("already-failed", [...first.failed]);
  const remaining = [
    ...new Set([...first.unfinished, ...asked.filter((file) => !first.listed || !first.reported.has(file))]),
  ];
  return fails(remaining.length === 0 ? "none-left" : "never-finished", remaining);
}

async function main(): Promise<number> {
  mkdirSync(SUITE_SCRATCH_ROOT, { recursive: true });
  const temporaryRoot = mkdtempSync(`${SUITE_SCRATCH_ROOT}/`);
  claim(temporaryRoot);
  const roots = [temporaryRoot, realpathSync(temporaryRoot)];
  const given = Bun.argv.slice(2);
  const requested = given.length === 0 ? ["./test"] : given;
  const onSignal = (signal: NodeJS.Signals) => () => {
    const left = active === null ? [] : descendantsOf(active.pid);
    if (active !== null) killProcessGroup(active, signal);
    end(left);
    endNaming(roots);
    const exit = () => runtimeProcess.exit(130);
    releaseRoot(temporaryRoot).then(exit, exit);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    runtimeProcess.once(signal, onSignal(signal));
  }
  const relative = (files: Iterable<string>) =>
    [...files]
      .map((file) => (file.startsWith(`${REPO_ROOT}/`) ? file.slice(REPO_ROOT.length + 1) : file))
      .join(" ");
  try {
    const { cwd, fileIndexes } = scanRequest(requested);
    const first = await runSandboxed(testCommand(requested, Bun.env.ANA_TEST_WORKERS), temporaryRoot, cwd);
    const step = attribute(first, requestedFiles(requested));
    if (step.because !== "stands") {
      const silence = "the suite was ended by the idle wall";
      const said: Record<Exclude<Reason, "stands">, string> = {
        "already-failed": `idle-wall: error: ${silence}; ${String(step.subject.length)} file(s) had already failed: ${relative(step.subject)}`,
        "none-left": `idle-wall: error: ${silence} with no file left unfinished that it can name, so nothing can run again and there is no exit code to take as the verdict.`,
        "never-finished": `idle-wall: retrying ${String(step.subject.length)} unfinished file(s) one at a time in one fresh process: ${relative(step.subject)}`,
        "unhandled-error": `test-suite: error: ${String(first.errors)} error(s) printed outside any test, which running any file again cannot clear.`,
      };
      console.error(said[step.because]);
    }
    if (step.because !== "never-finished") return step.exitCode;
    const again = await runSandboxed(
      [
        ...TEST_COMMAND,
        ...commonFlags([...requested, ...step.subject]),
        ...requested.filter((_, index) => !fileIndexes.includes(index)),
        ...step.subject,
      ],
      temporaryRoot,
      cwd,
    );
    if (again.exitCode === null) {
      console.error("idle-wall: error: the rerun was ended by the idle wall named above.");
    }
    return attribute(again, []).exitCode;
  } finally {
    endNaming(roots);
    await releaseRoot(temporaryRoot).catch(() => {
      console.error(`test-suite: ${temporaryRoot} is still in use, and is left to the daily sweep`);
    });
  }
}

if (import.meta.main) runtimeProcess.exit(await main());
