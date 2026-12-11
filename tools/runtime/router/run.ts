import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe, gitText } from "#src/meta/git.ts";
import { hostTool } from "#src/meta/host-tool.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber } from "#src/meta/json-shape.ts";
import type { JsonValue } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { dirname, join, resolve } from "#src/meta/path.ts";
import { capturedSpawn, processAnswers, runtimeProcess } from "#src/meta/process.ts";
import { errorCode, errorMessage } from "#src/meta/runtime-values.ts";
import { sshOptions } from "#src/meta/ssh.ts";
import { killProcessGroup, runCaptured, runTextSyncOrThrow } from "#src/meta/subprocess.ts";
import {
  benchesOf,
  checkHost,
  checkSlots,
  hostsOf,
  NO_VERDICT,
  ownName,
  quoted,
  RUNNER_SLOTS,
  shellPath,
  spread,
  sshCommand,
} from "../../runs/host-config.ts";
import type { Bench, Host } from "../../runs/host-config.ts";
import { minuteLoads } from "../../runs/load.ts";

const TASKS = ["test", "typecheck", "lint", "secrets", "gate"];
const LOCAL_IN_ALL = new Set(["secrets", "typecheck", "lint"]);
const FORWARDED = [
  "ANA_LINT_STRICT",
  "ANA_LINT_PATHS",
  "ANA_TEST_BAIL",
  "ANA_TEST_WORKERS",
  "ANA_TEST_HOST_LOAD",
  "ANA_CLIMB",
];
const EXIT = { usage: 2, unavailable: 69, noSlot: 75, interrupted: 130, noVerdict: 255 } as const;
const TASK_SCRIPT = join(import.meta.dir, "task.sh");
const EPOCH = "2000-01-01T00:00:00Z";
const IDENTITY = ["-c", "user.name=Runner Snapshot", "-c", "user.email=runner@snapshot.invalid"];
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const LINUX_TESTS = /platform\s*[!=]==\s*"linux"|osIsolationSupport\(/u;
const BUN_TIMES = "test/.test-timings.json";
const NEWEST_SHARE = 0.3;
const LEAST_CHUNK_MS = 20_000;
const CHROME_MAC = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const CHROME_PROBE = `[ -n "\${ANA_UI_CHROME:-}" ] && [ -x "$ANA_UI_CHROME" ] || [ -x "${CHROME_MAC}" ] || command -v google-chrome >/dev/null 2>&1 || command -v google-chrome-stable >/dev/null 2>&1`;

interface Ran {
  readonly status: number;
  readonly times: string;
}

interface Job {
  readonly root: string;
  readonly pin: string;
  readonly task: readonly string[];
  readonly wall: number;
}

interface Slot {
  readonly path: string;
  readonly number: number;
}

type Place = Host | undefined;

interface Queue {
  readonly place: Place;
  readonly folder: string;
  readonly count: number;
}

class Refusal extends Error {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

const heldByThisRunner = new Set<string>();
const say = (line: string): void => console.error(`runner: ${line}`);
const slotFolder = (place: Place): string => join(tmpdir(), "ana-runner", place?.ssh ?? "local");
const slotCapacity = (place: Place): number => (place === undefined ? 1 : checkSlots(place));
const queueOf = (place: Place): Queue => ({ place, folder: slotFolder(place), count: slotCapacity(place) });
const LOCAL_STATIC: Queue = {
  place: undefined,
  folder: join(tmpdir(), "ana-runner", "local-static"),
  count: 2,
};

const CALLER_ENV = (() => {
  const file = runtimeProcess.env.ANA_RUNNER_HOST_FILE;
  const read = file !== undefined && existsSync(file) ? readFileSync(file, "utf8") : "";
  const added = new Set([
    "ANA_RUNNER_HOST_FILE",
    ...[...read.matchAll(/^(?<part>[A-Z_][A-Z0-9_]*)=/gmu)].map(([, name]) => name),
  ]);
  return Object.fromEntries(Object.entries(runtimeProcess.env).filter(([name]) => !added.has(name)));
})();

function setting(name: string, fallback: number): number {
  const text = runtimeProcess.env[name] ?? "";
  if (text === "") return fallback;
  if (!/^\d+$/u.test(text)) {
    throw new Refusal(`${name} must be a non-negative integer, got '${text}'`, EXIT.usage);
  }
  return Number(text);
}

function listed(choice: string): { hosts: readonly Host[]; benches: readonly Bench[] } {
  try {
    return { hosts: hostsOf(), benches: benchesOf() };
  } catch (error) {
    if (choice === "") {
      say(`${errorMessage(error)}; runs here`);
      return { hosts: [], benches: [] };
    }
    throw new Refusal(`${errorMessage(error)}; ANA_CHECK_HOST=here runs the task here`, EXIT.usage);
  }
}

async function sshProbe(
  ssh: string,
  command: string,
  timeoutMs: number,
  capture: "pipe" | "ignore",
): Promise<{ readonly ok: boolean; readonly stdout: string }> {
  const child = capturedSpawn(["ssh", ...sshOptions(ssh), ssh, command], {
    detached: true,
    stdin: "ignore",
    stdout: capture,
    stderr: "ignore",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessGroup(child, "SIGKILL");
  }, timeoutMs);
  timer.unref();
  try {
    const [stdout, exitCode] = await Promise.all([
      capture === "pipe" ? new Response(child.stdout).text() : Promise.resolve(""),
      child.exited,
    ]);
    return { ok: !timedOut && exitCode === 0, stdout };
  } finally {
    clearTimeout(timer);
  }
}

async function armHolds(
  { name, ssh }: Host,
  benches: readonly Bench[],
  then: string,
  timeoutMs: number,
): Promise<boolean> {
  const asked = benches
    .filter((bench) => bench.host?.name === name)
    .map(async ({ sitting }) => {
      const { ok, stdout } = await sshProbe(ssh, `${shellPath(sitting)} status`, timeoutMs, "pipe");
      return !ok || stdout.split("\n")[0]?.trim() !== "idle";
    });
  const holds = (await Promise.all(asked)).some(Boolean);
  if (holds) say(`a benchmark's arm holds ${name}: ${then}`);
  return holds;
}

function slotOccupied(path: string, mode: "read" | "clean"): boolean {
  const live = (holder: string): boolean =>
    holder === String(runtimeProcess.pid)
      ? heldByThisRunner.has(path)
      : /^[1-9]\d*$/u.test(holder) && processAnswers(Number(holder));
  let linkTarget: string | null = null;
  try {
    linkTarget = readlinkSync(path);
  } catch {
    // Not a symlink.
  }
  if (linkTarget !== null) {
    if (live(linkTarget)) return true;
    if (mode === "clean") rmSync(path, { force: true });
    return false;
  }
  let held: string[] = [];
  try {
    held = readdirSync(path);
  } catch (error) {
    if (mode === "clean" && errorCode(error) === "ENOTDIR") rmSync(path, { force: true });
  }
  if (held.some(live)) return true;
  if (mode === "clean") {
    for (const dead of held) rmSync(join(path, dead), { recursive: true, force: true });
  }
  return false;
}

const busyCount = (folder: string, count: number): number =>
  Array.from({ length: count }, (_, at) => join(folder, `slot-${String(at + 1)}`)).filter((path) =>
    slotOccupied(path, "read"),
  ).length;

async function placesFor(
  shards: boolean,
): Promise<{ places: readonly Place[]; picked: boolean; linux: Host | null }> {
  const choice = checkHost()?.trim() ?? "";
  const here = { places: [undefined], picked: false, linux: null };
  if (choice === "here") return here;
  const { hosts, benches } = listed(choice);
  if (choice === "" && hosts.length === 0) return here;
  const waitMs = setting("ANA_RUNNER_PICK_WAIT", 5) * 1000;
  if (choice === "" || choice === "auto" || choice === "all") {
    const started = performance.now();
    const benched = new Set(benches.flatMap((b) => (b.host === undefined ? [] : [b.host.name])));
    const { order: read, silent } = await minuteLoads(
      [undefined, ...hosts.filter((host) => shards || !benched.has(host.name))],
      waitMs,
    );
    const linux = shards
      ? read.find(({ host, share, system }) => host !== undefined && system === "Linux" && share < 0.5)?.host
      : undefined;
    const ranked = read
      .filter(({ host }) => host === undefined || !benched.has(host.name))
      .map(({ label, host, share }) => {
        const slots = slotCapacity(host);
        const busy = busyCount(slotFolder(host), slots);
        return { label, host, share, busy, slots, score: share + busy / slots };
      })
      .toSorted((a, b) => a.score - b.score);
    const loads = ranked.map(
      ({ label, share, busy, slots }) =>
        `${label} ${share.toFixed(2)}${busy > 0 ? ` [${String(busy)}/${String(slots)}]` : ""}`,
    );
    const took = ((performance.now() - started) / 1000).toFixed(1);
    say(
      `auto: 1m load a core ${loads.join(", ") || "from none"}${
        silent.length === 0 ? "" : `; no answer from ${silent.join(", ")}`
      } (read in ${took}s)`,
    );
    const cool = choice === "all" ? ranked.filter(({ share }) => share < 0.5) : ranked;
    const kept = cool.length === 0 ? ranked.slice(0, 1) : cool;
    const spare =
      linux === undefined ||
      !benched.has(linux.name) ||
      !(await armHolds(linux, benches, "its Linux test files run on no Linux host", waitMs));
    return {
      places: kept.length === 0 ? [undefined] : kept.map(({ host }) => host),
      picked: true,
      linux: linux !== undefined && spare ? linux : null,
    };
  }
  const host = hosts.find((each) => each.name === choice || each.ssh === choice);
  if (host !== undefined) {
    const spare = runtimeProcess.env.ANA_RUNNER_SPARE_HELD === "1";
    const held = await armHolds(
      host,
      benches,
      spare ? "no check goes there now" : "running there because ANA_CHECK_HOST named it",
      waitMs,
    );
    if (held && spare) {
      throw new Refusal(`no task started on ${host.name}; an arm holds it`, EXIT.unavailable);
    }
    return { places: [host], picked: false, linux: null };
  }
  const names = hosts.map((each) => each.name).join(", ");
  throw new Refusal(
    `ANA_CHECK_HOST=${choice} names no host; write here, auto, all or one of: ${
      names === "" ? "none, since ANA_HOSTS lists no host" : names
    }`,
    EXIT.usage,
  );
}

function takeSlot(folder: string, count: number): Slot | null {
  const mine = String(runtimeProcess.pid);
  const claim = join(folder, `claim-${mine}`);
  for (let number = 1; number <= count; number++) {
    const path = join(folder, `slot-${String(number)}`);
    if (slotOccupied(path, "clean")) continue;
    mkdirSync(join(claim, mine), { recursive: true });
    try {
      renameSync(claim, path);
      heldByThisRunner.add(path);
      return { path: join(path, mine), number };
    } catch {
      // Another task took it between the two steps.
    }
  }
  rmSync(claim, { recursive: true, force: true });
  return null;
}

async function slotAmong(
  queues: readonly Queue[],
  order: "ranked" | "least-busy" = "ranked",
): Promise<{ place: Place; slot: Slot }> {
  for (const { folder } of queues) mkdirSync(folder, { recursive: true });
  const named = queues.map(({ place }) => place?.ssh ?? "local").join(" or ");
  const limit = setting("ANA_RUNNER_QUEUE_WAIT", 2400);
  for (let waited = 0; ; waited++) {
    const ordered =
      order === "least-busy"
        ? queues.toSorted(
            (a, b) => busyCount(a.folder, a.count) / a.count - busyCount(b.folder, b.count) / b.count,
          )
        : queues;
    for (const { place, folder, count } of ordered) {
      const slot = takeSlot(folder, count);
      if (slot !== null) return { place, slot };
    }
    if (waited >= limit) {
      throw new Refusal(`waited ${String(limit)}s for a slot on ${named}; no task started`, EXIT.noSlot);
    }
    if (waited % 15 === 14) say(`waiting for a slot on ${named} (${String(waited + 1)}s)`);
    await Bun.sleep(1000);
  }
}

function snapshot(root: string): string {
  const index = join(tmpdir(), `ana-runner-index-${String(runtimeProcess.pid)}`);
  const git = (...args: string[]): string =>
    runTextSyncOrThrow([hostTool("git"), "-C", root, ...args], {
      env: {
        ...runtimeProcess.env,
        GIT_INDEX_FILE: index,
        GIT_AUTHOR_DATE: EPOCH,
        GIT_COMMITTER_DATE: EPOCH,
      },
    }).trim();
  const head = gitMaybe(root, "rev-parse", "-q", "--verify", "HEAD^{commit}");
  try {
    try {
      copyFileSync(gitText(root, "rev-parse", "--path-format=absolute", "--git-path", "index"), index);
    } catch {
      // Fresh repository with no index yet.
    }
    git(
      "-c",
      "advice.addEmbeddedRepo=false",
      "add",
      "-A",
      "--",
      ".",
      ":(exclude,glob)**/.env",
      ":(exclude,glob)**/.env.*",
    );
    const tree = git("write-tree");
    if (head === null) return git(...IDENTITY, "commit-tree", tree, "-m", "runner snapshot");
    if (tree === gitText(root, "rev-parse", `${head}^{tree}`)) return head;
    const parents = gitText(root, "rev-parse", `${head}^@`)
      .split("\n")
      .flatMap((parent) => (parent === "" ? [] : ["-p", parent]));
    return git(...IDENTITY, "commit-tree", tree, ...parents, "-m", "runner snapshot");
  } finally {
    rmSync(index, { force: true });
  }
}

async function retried(what: string, step: () => Promise<string | null>): Promise<string | null> {
  const pause = setting("ANA_RUNNER_RETRY_DELAY", 5);
  for (let attempt = 1; ; attempt++) {
    const result = await step();
    if (result !== null || attempt === 3) return result;
    say(`${what} failed; retry ${String(attempt)} of 2 in ${String(attempt * pause)}s`);
    await Bun.sleep(attempt * pause * 1000);
  }
}

async function answer(cmd: string[], env?: Record<string, string | undefined>): Promise<string | null> {
  const result = await runCaptured(cmd, env === undefined ? {} : { env });
  if (result.exitCode === 0) return result.stdout.trim();
  if (result.stderr.trim() !== "") console.error(result.stderr.trimEnd());
  return null;
}

async function attached(cmd: string[], release: () => void): Promise<number> {
  const child = capturedSpawn(cmd, {
    detached: true,
    env: CALLER_ENV,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  const handlers = (["SIGHUP", "SIGINT", "SIGTERM"] as const).map((signal) => {
    const onSignal = (): void => {
      killProcessGroup(child, signal);
      release();
      queueMicrotask(() => runtimeProcess.exit(EXIT.interrupted));
    };
    runtimeProcess.on(signal, onSignal);
    return [signal, onSignal] as const;
  });
  try {
    return await child.exited;
  } finally {
    for (const [signal, onSignal] of handlers) runtimeProcess.off(signal, onSignal);
  }
}

const setUp = (host: Host, dir: string): string => `set -eu
d=${quoted(dir)}
mkdir -p "$d"
if [ "$(git -C "$d" rev-parse --git-dir 2>/dev/null || true)" != .git ]; then rm -rf "$d/.git"; git init -q "$d"; fi
objects="$(git -C ${shellPath(host.tree)} rev-parse --path-format=absolute --git-path objects 2>/dev/null || true)"
if [ -n "$objects" ]; then printf '%s\\n' "$objects" >"$d/.git/objects/info/alternates"; fi
rm -f "$d.status"
printf '%s' ${quoted(readFileSync(TASK_SCRIPT, "utf8"))} >"$d.task.sh"
df -Pk "$HOME" | awk 'NR == 2 { print $4 }'
git -C "$d" rev-parse -q --verify 'refs/runner/snapshot^{commit}' 2>/dev/null || true`;

function carried(root: string): string[] {
  const strict = gitMaybe(root, "config", "--type=bool", "--get", "ana.lintStrict") === "true" ? "1" : "";
  return FORWARDED.flatMap((name) => {
    const raw = runtimeProcess.env[name] ?? "";
    const value = raw === "" ? (name === "ANA_LINT_STRICT" ? strict : "") : raw;
    return value === "" ? [] : [`${name}=${quoted(value)}`];
  });
}

async function onHost(
  host: Host,
  slot: number,
  job: Job,
  release: () => void,
  commitOf: () => string,
): Promise<Ran> {
  const { root, pin } = job;
  if (pin === "") throw new Refusal(`${root} pins no Bun in package.json's packageManager`, EXIT.usage);
  const dir = `${RUNNER_SLOTS}/${ownName()}-slot-${String(slot)}`;
  const ssh = (...words: string[]): string[] => ["ssh", ...sshOptions(host.ssh), ...words];
  const setup = await retried("the slot's set-up", () => answer(ssh(host.ssh, setUp(host, dir))));
  if (setup === null) throw new Refusal(`${host.ssh} does not answer; no task started`, EXIT.unavailable);
  const [free = "", have = ""] = setup.split("\n");
  const least = setting("ANA_RUNNER_MIN_FREE_GB", 3);
  if (!/^\d+$/u.test(free) || Number(free) < least * 1024 * 1024) {
    throw new Refusal(
      `${host.ssh} reads '${free}' KiB free, and a task needs ${String(least)} GiB; no task started`,
      EXIT.unavailable,
    );
  }
  const commit = commitOf();
  if (have === commit) {
    say(`reused ${root} on ${host.ssh}, slot ${String(slot)}, as ${commit.slice(0, 9)}`);
  } else {
    const sent = await retried("the push", () =>
      answer(
        [
          hostTool("git"),
          "-C",
          root,
          "push",
          "--quiet",
          "--no-verify",
          "--force",
          `${host.ssh}:${dir}`,
          `${commit}:refs/runner/snapshot`,
        ],
        { ...runtimeProcess.env, GIT_SSH_COMMAND: sshCommand(host.ssh) },
      ),
    );
    if (sent === null) {
      throw new Refusal(`${host.ssh} did not take the tree; no task started`, EXIT.unavailable);
    }
    say(`sent ${root} to ${host.ssh}, slot ${String(slot)}, as ${commit.slice(0, 9)}`);
  }
  const prefix = `${root}/`;
  const remoteTask = job.task.map((arg) =>
    arg === root ? "." : arg.startsWith(prefix) ? arg.slice(prefix.length) || "." : arg,
  );
  const words = [
    ...carried(root),
    "/bin/bash --norc",
    ...[`${dir}.task.sh`, "host", dir, pin, String(job.wall), ...remoteTask].map(quoted),
    ...(runtimeProcess.stdout.isTTY ? [] : ["2>&1 | cat"]),
  ];
  let status = await attached(ssh("-tt", host.ssh, words.join(" ")), release);
  let times = "";
  if (status !== EXIT.noVerdict) {
    const bunTimes = quoted(`${dir}/${BUN_TIMES}`);
    const rewritten = `! cmp -s ${bunTimes} ${quoted(`${dir}.times`)} && cat ${bunTimes}`;
    const left = await retried("reading the status", () =>
      answer(ssh(host.ssh, `cat ${quoted(`${dir}.status`)} && { ${rewritten} || true; }`)),
    );
    const [first = "", ...rest] = (left ?? "").split("\n");
    status = /^\d+$/u.test(first) ? Number(first) : EXIT.noVerdict;
    times = rest.join("\n");
  }
  if (status === EXIT.noVerdict) {
    say(`the connection to ${host.ssh} dropped, or its task left no exit status, so this is no verdict`);
  }
  return { status, times };
}

async function inSlot(host: Place, slot: Slot, job: Job, commitOf: () => string): Promise<Ran> {
  const release = (): void => {
    rmSync(slot.path, { recursive: true, force: true });
    heldByThisRunner.delete(dirname(slot.path));
  };
  try {
    if (host === undefined) {
      const { root, pin, wall, task } = job;
      const times = join(root, BUN_TIMES);
      const written = (): string => (existsSync(times) ? readFileSync(times, "utf8") : "");
      const before = written();
      const status = await attached(
        ["/bin/bash", "--norc", TASK_SCRIPT, "here", root, pin, String(wall), ...task],
        release,
      );
      const after = written();
      return { status, times: after === before ? "" : after };
    }
    return await onHost(host, slot.number, job, release, commitOf);
  } finally {
    release();
  }
}

const numbersOf = (value: JsonValue | undefined): Record<string, number> =>
  Object.fromEntries(
    Object.entries(asRecord(value) ?? {}).flatMap(([name, ms]) => (isNumber(ms) ? [[name, ms]] : [])),
  );

function parsed(text: string): JsonValue {
  try {
    return capturedJsonParse(text);
  } catch {
    return null;
  }
}

function timesOf(store: string): Record<string, Record<string, number>> {
  const all = asRecord(existsSync(store) ? parsed(readFileSync(store, "utf8")) : null) ?? {};
  return Object.fromEntries(Object.entries(all).map(([place, files]) => [place, numbersOf(files)]));
}

function learn(store: string, place: string, files: readonly string[], text: string): void {
  const ran = numbersOf(asRecord(parsed(text))?.files);
  const times = timesOf(store);
  const mine = { ...times[place] };
  for (const file of files) {
    const ms = ran[file];
    const mean = mine[file];
    if (ms !== undefined) {
      mine[file] = Math.round(mean === undefined ? ms : mean + NEWEST_SHARE * (ms - mean));
    }
  }
  times[place] = mine;
  const next = `${store}.${String(runtimeProcess.pid)}`;
  writeFileSync(next, `${JSON.stringify(times)}\n`);
  renameSync(next, store);
}

function shardChunks(
  files: readonly string[],
  store: string,
  places: readonly Place[],
): { files: string[]; weight: number }[] {
  const running = new Set(places.map((host) => host?.name ?? ownName()));
  const means = Object.entries(timesOf(store)).flatMap(([place, each]) => (running.has(place) ? [each] : []));
  const meanOf = (file: string): number | null => {
    const seen = means.flatMap((each) => each[file] ?? []);
    return seen.length === 0 ? null : seen.reduce((sum, ms) => sum + ms, 0) / seen.length;
  };
  const known = files.flatMap((file) => meanOf(file) ?? []);
  const median = known.toSorted((a, b) => a - b)[Math.floor(known.length / 2)] ?? 1;
  const weight = (file: string): number => meanOf(file) ?? median;
  const total = files.reduce((sum, file) => sum + weight(file), 0);
  const slots = places.reduce((sum, host) => sum + slotCapacity(host), 0);
  const byTime = known.length === 0 ? files.length : Math.max(1, Math.floor(total / LEAST_CHUNK_MS));
  const count = Math.min(files.length, 2 * slots, byTime);
  const chunks: { files: string[]; weight: number }[] = Array.from({ length: count }, () => ({
    files: [],
    weight: 0,
  }));
  for (const file of files.toSorted((a, b) => weight(b) - weight(a))) {
    let lightest = chunks[0];
    for (const chunk of chunks.slice(1)) {
      if (lightest === undefined || chunk.weight < lightest.weight) lightest = chunk;
    }
    if (lightest === undefined) continue;
    lightest.files.push(file);
    lightest.weight += weight(file);
  }
  return chunks;
}

async function sharded(
  job: Job,
  places: readonly Place[],
  linux: Host | null,
  commitOf: () => string,
): Promise<number> {
  const [name = "test", ...named] = job.task;
  const files = (named.length > 0 ? named : ["test"]).flatMap((path) =>
    TEST_FILE.test(path)
      ? [path]
      : readdirSync(join(job.root, path), { recursive: true })
          .map(String)
          .filter((file) => TEST_FILE.test(file) && !file.split("/").includes("node_modules"))
          .map((file) => join(path, file)),
  );
  if (files.length === 0) throw new Refusal(`all: no test files in ${named.join(" ")}`, EXIT.usage);
  const store = join(
    gitText(job.root, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    "ana-test-times.json",
  );
  const chunks = shardChunks(files, store, places);
  const slots = places.reduce((sum, host) => sum + slotCapacity(host), 0);
  const onLinux =
    linux === null
      ? []
      : files.filter((file) => {
          const path = resolve(job.root, file);
          return existsSync(path) && LINUX_TESTS.test(readFileSync(path, "utf8"));
        });
  const where = places.map((host) => `${host?.name ?? ownName()} (${String(slotCapacity(host))})`).join(", ");
  say(
    `all: ${String(files.length)} test files in ${String(chunks.length)} chunks over ${where}${
      linux === null || onLinux.length === 0 ? "" : `, and ${String(onLinux.length)} again on ${linux.name}`
    }`,
  );
  const exits: number[] = [];
  const once = async (
    { place: host, slot }: { place: Place; slot: Slot },
    chunk: string[],
  ): Promise<number> => {
    const at = host?.name ?? ownName();
    let status: number;
    try {
      const ran = await inSlot(host, slot, { ...job, task: [name, ...chunk] }, commitOf);
      status = ran.status;
      if (!NO_VERDICT.has(status)) {
        try {
          learn(store, at, chunk, ran.times);
        } catch (error) {
          say(`all: the test times of ${at} went unrecorded: ${String(error)}`);
        }
      }
    } catch (error) {
      if (!(error instanceof Refusal) || !NO_VERDICT.has(error.code)) throw error;
      say(error.message);
      status = error.code;
    }
    if (NO_VERDICT.has(status)) say(`all: no verdict from ${at} on ${String(chunk.length)} files`);
    else {
      say(`all: ${String(chunk.length)} files on ${at} exited ${String(status)}`);
      exits.push(status);
    }
    return status;
  };
  let live = [...places];
  const [{ unrun }] = await Promise.all([
    spread([{ slots }], chunks, {
      run: async (chunk) => {
        while (live.length > 0) {
          const seat = await slotAmong(live.map(queueOf), "least-busy");
          if (!NO_VERDICT.has(await once(seat, chunk.files))) return "done";
          live = live.filter((each) => each !== seat.place);
        }
        return "elsewhere";
      },
    }),
    linux === null || onLinux.length === 0
      ? null
      : slotAmong([queueOf(linux)]).then(
          (seat) => once(seat, onLinux),
          (error: unknown) => {
            if (!(error instanceof Refusal)) throw error;
            say(`${error.message}; the other chunks' verdicts stand`);
          },
        ),
  ]);
  if (unrun.length > 0) {
    say(`all: ${String(unrun.length)} chunks found no place that gave a verdict`);
    return EXIT.noVerdict;
  }
  return exits.find((status) => status !== 0) ?? 0;
}

const needsChrome = (task: readonly string[]): boolean =>
  task[0] === "gate"
    ? !task.includes("--static")
    : task[0] === "test" &&
      task.slice(1).some((arg) => arg.includes("packages/ui") || /browser-[^/]*\.test\./u.test(arg));

async function hasChrome(place: Place, timeoutMs: number): Promise<boolean> {
  if (place === undefined) {
    const configured = runtimeProcess.env.ANA_UI_CHROME ?? "";
    if (configured !== "") return existsSync(configured);
    return existsSync(CHROME_MAC) || (await runCaptured(["/bin/sh", "-c", CHROME_PROBE])).exitCode === 0;
  }
  return (await sshProbe(place.ssh, CHROME_PROBE, timeoutMs, "ignore")).ok;
}

async function filterChromePlaces(places: readonly Place[]): Promise<readonly Place[]> {
  const waitMs = setting("ANA_RUNNER_PICK_WAIT", 5) * 1000;
  const checks = await Promise.all(
    places.map(async (place) => ({ place, ok: await hasChrome(place, waitMs) })),
  );
  const capable = checks.filter(({ ok }) => ok).map(({ place }) => place);
  if (capable.length === places.length) return places;
  const skipped = checks.filter(({ ok }) => !ok).map(({ place }) => place?.name ?? ownName());
  if (capable.length > 0) {
    say(`chrome: skipping ${skipped.join(", ")} (no Chrome installed)`);
    return capable;
  }
  if (await hasChrome(undefined, waitMs)) {
    say(`chrome: no selected host has Chrome (${skipped.join(", ")}); running locally`);
    return [undefined];
  }
  return places;
}

async function main(argv: readonly string[]): Promise<number> {
  const [root = "", pin = "", ...task] = argv;
  if (!TASKS.includes(task[0] ?? "")) {
    throw new Refusal(`usage: run.js <tree> <bun pin> {${TASKS.join("|")}} [arguments...]`, EXIT.usage);
  }
  const job: Job = { root, pin, task, wall: setting("ANA_RUNNER_WALL", 3600) || 3600 };
  const all = checkHost()?.trim() === "all";
  if (all && task[0] === "gate") {
    say("all: the gate leads here, and its test chunks go out");
    return await attached(
      ["/bin/bash", "--norc", TASK_SCRIPT, "lead", root, pin, String(job.wall), ...task],
      () => {},
    );
  }
  if (all && LOCAL_IN_ALL.has(task[0] ?? "")) {
    listed("all");
    const { slot } = await slotAmong([LOCAL_STATIC]);
    return (await inSlot(undefined, slot, job, () => "")).status;
  }
  const isPath = (arg: string): boolean =>
    TEST_FILE.test(arg) || statSync(join(root, arg), { throwIfNoEntry: false })?.isDirectory() === true;
  const shards = all && task[0] === "test" && task.slice(1).every(isPath);
  const { places: rawPlaces, picked, linux } = await placesFor(shards);
  const places = picked && needsChrome(task) ? await filterChromePlaces(rawPlaces) : rawPlaces;
  let commit: string | null = null;
  const commitOf = (): string => (commit ??= snapshot(root));
  if (shards) return await sharded(job, places, linux, commitOf);
  let remaining = [...places];
  for (;;) {
    const { place: host, slot } = await slotAmong(remaining.map(queueOf));
    if (picked) say(`auto: runs on ${host?.name ?? `${ownName()}, this machine`}`);
    try {
      const { status } = await inSlot(host, slot, job, commitOf);
      if (!NO_VERDICT.has(status) || !picked || host === undefined) return status;
      remaining = remaining.filter((each) => each !== host);
      if (remaining.length === 0) return status;
      say(`no verdict from ${host.name}; trying another place`);
    } catch (error) {
      if (!picked || !(error instanceof Refusal) || error.code !== EXIT.unavailable || host === undefined) {
        throw error;
      }
      remaining = remaining.filter((each) => each !== host);
      if (remaining.length === 0) throw error;
      say(`${error.message}; trying another place`);
    }
  }
}

try {
  runtimeProcess.exitCode = await main(runtimeProcess.argv.slice(2));
} catch (error) {
  if (!(error instanceof Refusal)) throw error;
  say(error.message);
  runtimeProcess.exitCode = error.code;
}
