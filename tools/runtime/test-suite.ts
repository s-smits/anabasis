import { boundText } from "../../src/meta/bounded-text.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  statSync,
} from "../../src/meta/filesystem.ts";
import { availableParallelism, loadavg } from "../../src/meta/os.ts";
import { processAnswers, runtimeProcess } from "../../src/meta/process.ts";
import { join, resolve } from "../../src/meta/path.ts";
import { compareCodeUnits } from "../../src/meta/stable-json.ts";
import {
  decodeOutput,
  interruptAndReapProcessGroup,
  killProcessGroup,
  runSync,
  terminateAndReapProcessGroupId,
} from "../../src/meta/subprocess.ts";
import { SUITE_SCRATCH_ROOT } from "../../src/sandbox/policy.ts";
import { claim, releaseRoot } from "../../src/sandbox/sandbox-root.ts";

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
const IDLE_WALL_SECONDS = 180;
const AGENT_MARKERS = new Set(["CLAUDECODE", "AGENT", "REPL_ID", "GITHUB_ACTIONS"]);
const GRACE_MS = 15_000;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

export const PER_TEST_WALL_MS = 60_000;

const COMMON_FLAGS = [
  "--max-concurrency=4",
  `--timeout=${String(PER_TEST_WALL_MS)}`,
  `--timings=${TIMINGS}`,
  "--update-timings",
  ...(Bun.env.ANA_TEST_BAIL === "1" ? ["--bail"] : []),
];

interface WalledRun {
  exitCode: number | null;
  reported: Set<string>;
  failed: Set<string>;
  interrupted: Set<string>;
  incomplete: Set<string>;
  inFlight: string | null;
  errors: number;
}

type Reason = "stands" | "already-failed" | "none-left" | "never-finished" | "unhandled-error";

let active: Bun.Subprocess | null = null;

const fileIdentity = (path: string): string => (existsSync(path) ? realpathSync(path) : path);

function hostLoad(): number {
  const pinned = Bun.env.ANA_TEST_HOST_LOAD;
  if (pinned === undefined) return loadavg()[0] ?? 0;
  if (!/^\d+(?:\.\d+)?$/u.test(pinned)) throw new Error("ANA_TEST_HOST_LOAD must be a non-negative number");
  return Number(pinned);
}

function workerCount(override: string | undefined): number {
  if (override !== undefined) {
    if (!/^[1-9]\d*$/u.test(override)) throw new Error("ANA_TEST_WORKERS must be a positive integer");
    return Number(override);
  }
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
  const command = [
    runtimeProcess.execPath,
    "test",
    `--parallel=${String(count)}`,
    "--no-isolate",
    ...COMMON_FLAGS,
  ];
  return requested.length === 0 ? [...command, "./test"] : [...command, ...requested];
}

async function describeTree(pid: number): Promise<number[]> {
  const ps = Bun.spawn(["ps", "-axo", "pid=,ppid=,%cpu=,args="], { stdout: "pipe", stderr: "ignore" });
  const rows = (await new Response(ps.stdout).text())
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/u));
  const parentOf = new Map(rows.map(([child, parent]) => [Number(child), Number(parent)]));
  const descendants = new Set<number>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [child, parent] of parentOf) {
      if (!descendants.has(child) && (parent === pid || descendants.has(parent))) {
        descendants.add(child);
        grew = true;
      }
    }
  }
  const lines = rows
    .filter(([child]) => descendants.has(Number(child)))
    .map((row) => boundText(row.toSpliced(1, 1).join(" "), 240).shown);
  console.error(`idle-wall: descendants when the wall fired (pid, %cpu, command):\n${lines.join("\n")}`);
  return [...descendants];
}

async function killStrays(pids: number[]): Promise<void> {
  const strays = pids.filter(processAnswers);
  for (const pid of strays) {
    try {
      runtimeProcess.kill(pid, "SIGKILL");
    } catch {
      // Stray may have exited between scan and kill.
    }
  }
  for (let elapsed = 0; elapsed < 500 && strays.some(processAnswers); elapsed += 10) await Bun.sleep(10);
  if (strays.length > 0) {
    console.error(
      `idle-wall: ended ${String(strays.length)} descendant(s) outside the group: ${strays.join(", ")}`,
    );
  }
  const survivors = strays.filter(processAnswers);
  if (survivors.length > 0) console.error(`idle-wall: descendants survived SIGKILL: ${survivors.join(", ")}`);
}

function endNaming(roots: readonly string[]): void {
  for (const row of decodeOutput(runSync(["ps", "-axo", "pid=,args="]).stdout).split("\n")) {
    const [, pid = "", args = ""] = /^\s*(\d+)\s+(.*)$/u.exec(row) ?? [];
    if (Number(pid) === runtimeProcess.pid || !roots.some((root) => args.includes(root))) continue;
    try {
      runtimeProcess.kill(Number(pid), "SIGKILL");
    } catch {
      // Process may have exited since scan.
    }
  }
}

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
      const descendants = await describeTree(child.pid);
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
    interrupted: new Set<string>(),
    incomplete: new Set<string>(),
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
  let list: "running" | "not-started" | null = null;
  const scanLine = (line: string): void => {
    if (line.startsWith("Interrupted while still running:")) {
      list = "running";
      return;
    }
    if (/^\d+ file\(s\) had not started:$/u.test(line)) {
      list = "not-started";
      return;
    }
    if (list !== null && /^ {2}\S/u.test(line)) {
      (list === "running" ? run.interrupted : run.incomplete).add(norm(line));
      return;
    }
    list = null;
    const ended = /^✗ (.+?) \((worker crashed|aborted:|no live workers)/u.exec(line);
    if (ended !== null) {
      (ended[2] === "worker crashed" ? run.interrupted : run.incomplete).add(norm(ended[1] ?? ""));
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
      ...Object.fromEntries(Object.entries(Bun.env).filter(([name]) => !AGENT_MARKERS.has(name))),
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
): { rerun: readonly string[] | null; exitCode: number; because: Reason; subject: readonly string[] } {
  if (first.errors > 0) {
    return { rerun: null, exitCode: first.exitCode ?? 1, because: "unhandled-error", subject: [] };
  }
  if (first.exitCode !== null) {
    return { rerun: null, exitCode: first.exitCode, because: "stands", subject: [] };
  }
  if (first.failed.size > 0) {
    return { rerun: null, exitCode: 1, because: "already-failed", subject: [...first.failed] };
  }
  const remaining = [
    ...new Set([
      ...first.interrupted,
      ...first.incomplete,
      ...asked.filter((file) => !first.reported.has(file) || file === first.inFlight),
    ]),
  ];
  return remaining.length === 0
    ? { rerun: null, exitCode: 1, because: "none-left", subject: remaining }
    : { rerun: remaining, exitCode: 1, because: "never-finished", subject: remaining };
}

async function main(): Promise<number> {
  mkdirSync(SUITE_SCRATCH_ROOT, { recursive: true });
  const temporaryRoot = mkdtempSync(`${SUITE_SCRATCH_ROOT}/`);
  claim(temporaryRoot);
  const roots = [temporaryRoot, realpathSync(temporaryRoot)];
  const requested = Bun.argv.slice(2);
  const onSignal = (signal: NodeJS.Signals) => () => {
    if (active !== null) killProcessGroup(active, signal);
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
    const asked =
      requested.length === 0
        ? readdirSync(join(REPO_ROOT, "test"))
            .filter((name) => TEST_FILE.test(name))
            .toSorted(compareCodeUnits)
            .map((name) => fileIdentity(join(REPO_ROOT, "test", name)))
        : requestedFiles(requested);
    const step = attribute(first, asked);
    if (step.because !== "stands") {
      const silence = "the suite was ended by the idle wall";
      const interrupted = step.subject.filter((file) => first.interrupted.has(file)).length;
      const said: Record<Exclude<Reason, "stands">, string> = {
        "already-failed": `idle-wall: error: ${silence}; ${String(step.subject.length)} file(s) had already failed: ${relative(step.subject)}`,
        "none-left": `idle-wall: error: ${silence} with no file left unfinished that it can name, so nothing can run again and there is no exit code to take as the verdict.`,
        "never-finished": `idle-wall: retrying ${String(interrupted)} interrupted and ${String(step.subject.length - interrupted)} unfinished file(s) one at a time in one fresh process: ${relative(step.subject)}`,
        "unhandled-error": `test-suite: error: ${String(first.errors)} error(s) printed outside any test, which running any file again cannot clear.`,
      };
      console.error(said[step.because]);
    }
    if (step.rerun === null) return step.exitCode;
    const again = await runSandboxed(
      [
        runtimeProcess.execPath,
        "test",
        ...COMMON_FLAGS,
        ...requested.filter((_, index) => !fileIndexes.includes(index)),
        ...step.rerun,
      ],
      temporaryRoot,
      cwd,
    );
    if (again.exitCode === null) {
      console.error("idle-wall: error: the rerun was ended by the idle wall named above.");
    }
    return again.exitCode ?? 1;
  } finally {
    endNaming(roots);
    await releaseRoot(temporaryRoot).catch(() => {
      console.error(`test-suite: ${temporaryRoot} is still in use, and is left to the daily sweep`);
    });
  }
}

if (import.meta.main) runtimeProcess.exit(await main());
