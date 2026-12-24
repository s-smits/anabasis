import { isLoginVariable } from "#src/agent/backends/antigravity-auth.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rm,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe, gitText } from "#src/meta/git.ts";
import { keyIfDefined } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { dirname, join, resolve } from "#src/meta/path.ts";
import { killProcessGroupId, runCaptured, runTextSyncOrThrow } from "#src/meta/subprocess.ts";
import { claimRoot, SUITE_SCRATCH_ROOT } from "#src/sandbox/policy.ts";
import { NOT_FOR_TESTS, PER_TEST_WALL_MS, TEST_COMMAND } from "#tools/runtime/test-suite.ts";
import { boxable, boxVerdict, inBox, memoryKills, shutIn } from "./box.ts";
import { fileOf } from "./notebook.ts";

const SCRUB_ENV = new Set([
  "ANA_LOCAL",
  "ANA_ENTERED_BY",
  "ANA_ANTIGRAVITY_CLI",
  "ANA_HOSTS",
  "EVAL_RUNNER",
  "ANA_RUN_HOSTS",
  "ANA_RUNNER_SPARE_HELD",
  "ANA_REMOTE_HOSTS",
  ...NOT_FOR_TESTS,
]);
const PROVIDER_CLIS = ["agy", "claude", "codex"];
const DEPENDENCIES = ["node_modules", join("packages", "ui", "node_modules")];
const LONGEST_MS = 300_000;
export const SPARE_MS = 30_000;
const BUN_TAIL_BAIL =
  /(?:^|\n)Ran [1-9]\d* tests? across [1-9]\d* files?\. [^\n]+\nBailed out after [1-9]\d* failures?$/u;
const BUN_TAIL_COUNTS =
  /(?:^|\n) *(\d+) pass\n((?: *\d+ (?:skip|todo)\n)*)(?: *\d+ filtered out\n)? *(\d+) fail(?:\n *(\d+) errors?)?(?:\n *\d+ expect\(\) calls)?\nRan (\d+) tests? across (\d+) files?\. [^\n]+(?:\nBailed out after [1-9]\d* failures?)?$/u;
const BUN_ERROR_LINE = /(?:^|\n) *[1-9]\d* errors?(?:\n|$)/u;

export function cleanTestEnv(scratch: string): Record<string, string> {
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  for (const cli of PROVIDER_CLIS) symlinkSync("/usr/bin/false", join(bin, cli));
  return {
    ...Object.fromEntries(
      Object.entries(Bun.env).flatMap(([k, v]) =>
        v !== undefined && !SCRUB_ENV.has(k) && !isLoginVariable(k) ? [[k, v]] : [],
      ),
    ),
    TMPDIR: scratch,
    CODEX_HOME: scratch,
    PATH: `${bin}:${Bun.env.PATH ?? ""}`,
    ANA_RUNNER_ACTIVE: "1",
    ANA_CHECK_HOST: "here",
  };
}

export async function scratchFor(kind: string) {
  if (runtimeProcess.platform === "linux") {
    if (lstatSync(SUITE_SCRATCH_ROOT, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
      throw new Error("refusing symlinked test scratch");
    }
    const path = join(SUITE_SCRATCH_ROOT, `ana-mutate-${kind}-${crypto.randomUUID()}`);
    return { path, release: await claimRoot(path) };
  }
  const path = realpathSync(mkdtempSync(join(tmpdir(), `ana-mutate-${kind}-`)));
  // SAFETY: what a test left behind may write here while the folder goes; a folder that stays is no reason to lose the host.
  const release = async () => {
    for (let tries = 0; tries < 3 && existsSync(path); tries += 1) {
      if (tries > 0) await Bun.sleep(500);
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  };
  return { path, release };
}

function isOwnCopy(copy: string, commit: string): boolean {
  // SAFETY: a fault can replace its copy or that copy's `.git` by a link to another repository, or name another work tree in it, and a reset would then empty that.
  const own = [copy, join(copy, ".git")].every(
    (path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true,
  );
  return own && gitMaybe(copy, "rev-parse", "--show-toplevel", "HEAD") === `${realpathSync(copy)}\n${commit}`;
}

export function cleanCopy(tree: string, commit: string, copy: string): void {
  if (isOwnCopy(copy, commit)) {
    gitText(copy, "reset", "--hard", "-q", "HEAD");
    gitText(copy, "clean", "-ffdxq", ...DEPENDENCIES.flatMap((path) => ["-e", path]));
  } else {
    rmSync(copy, { recursive: true, force: true });
    mkdirSync(copy, { recursive: true });
    gitText(copy, "init", "-q");
    const objects = gitText(tree, "rev-parse", "--path-format=absolute", "--git-path", "objects");
    const further = join(objects, "info", "alternates");
    // SAFETY: a box hides the folder a frozen tree stands in, so the copy names the repository behind it as well.
    writeFileSync(
      join(copy, ".git", "objects", "info", "alternates"),
      `${objects}\n${existsSync(further) ? readFileSync(further, "utf8") : ""}`,
    );
    gitText(copy, "checkout", "-q", "--detach", commit);
  }
  for (const path of DEPENDENCIES) {
    const [from, to] = [join(tree, path), join(copy, path)];
    if (existsSync(from) && existsSync(dirname(to)) && !existsSync(to)) symlinkSync(realpathSync(from), to);
  }
}

export function verdictOf(exitCode: number | null, stderr: string, files = 1, named = 0): boolean | null {
  if (exitCode === null) return null;
  const tail = stderr.replaceAll("\r\n", "\n").trimEnd();
  const counts = BUN_TAIL_COUNTS.exec(tail);
  if (counts === null) {
    return exitCode !== 0 && !BUN_ERROR_LINE.test(tail) && BUN_TAIL_BAIL.test(tail) ? true : null;
  }
  const [pass, fail, errors, ran, seen] = [1, 3, 4, 5, 6].map((at) => Number(counts[at] ?? "0"));
  const skipped = [...(counts[2] ?? "").matchAll(/\d+/gu)].reduce((sum, [each]) => sum + Number(each), 0);
  if (pass === undefined || fail === undefined || ran === undefined || seen === undefined) return null;
  if (ran === 0 || seen === 0 || errors !== 0) return null;
  if (exitCode !== 0) return fail > 0 && pass + skipped + fail <= ran ? true : null;
  // SAFETY: a name that changes from run to run finds no test, and a test that did not run passed nothing.
  if (ran < named || (files > 1 && (skipped > 0 || pass < files))) return null;
  return pass > 0 && fail === 0 && pass + skipped === ran && seen >= files ? false : null;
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

export async function runTests(
  copy: string,
  tests: readonly string[],
  limits: {
    readonly ms: number;
    readonly spareMs: number;
    readonly only?: string | undefined;
    readonly named?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  },
) {
  const timeout = Math.min(LONGEST_MS, limits.spareMs + limits.ms * 10);
  const scratch = await scratchFor("tmp");
  const folders = [copy, scratch.path].flatMap((path) => [resolve(path), realpathSync(path)]);
  const boxed = inBox() && boxable(copy);
  try {
    const argv = [
      ...TEST_COMMAND,
      "--bail",
      "--max-concurrency=4",
      `--timeout=${String(Math.min(PER_TEST_WALL_MS, Math.ceil(timeout * 0.6)))}`,
      ...(limits.only === undefined ? [] : ["-t", limits.only]),
      ...tests.map((test) => `./${fileOf(test)}`),
    ];
    const [kills, began] = [memoryKills(), performance.now()];
    const ran = await runCaptured(shutIn(argv, [copy, scratch.path], boxed), {
      cwd: copy,
      env: cleanTestEnv(scratch.path),
      timeout,
      ...keyIfDefined("signal", limits.signal),
    });
    const ended = boxed ? boxVerdict(ran.exitCode, kills, memoryKills()) : undefined;
    const cut = ended === undefined && ran.exitCode === null && performance.now() - began >= timeout;
    const said =
      ended === undefined ? verdictOf(ran.exitCode, ran.stderr, tests.length, limits.named) : ended;
    return { said, cut, stderr: ran.stderr };
  } finally {
    endOrphansOf(folders);
    await scratch.release();
  }
}
