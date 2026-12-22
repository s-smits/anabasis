import type { CommandArgs } from "#skills/main/cli.ts";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { gitCaptured, gitMaybe, mainTree } from "#src/meta/git.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString, keyIfDefined, textOf } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import { homedir } from "#src/meta/os.ts";
import { capturedExecPath, capturedSpawn, errorMessage, runtimeProcess } from "#src/meta/process.ts";
import { compareCodeUnits } from "#src/meta/digest.ts";
import { killProcessGroup, runCaptured, sshOptions } from "#src/meta/subprocess.ts";
import { byFrequency, countBy } from "#src/meta/text.ts";
import {
  type Bench,
  benchesForRoot,
  type BoxEngine,
  checkHost,
  checkSlots,
  configuredRuntime,
  type Host,
  hostsFor,
  MUTATION_RUNS,
  ownBox,
  ownName,
  quoted,
  shellPath,
  snapshotTree,
  sshCommand,
} from "#tools/runs/host-config.ts";
import { boxBuild, boxEnd, boxImage, boxReady, boxRun, needsBox } from "./box.ts";
import {
  answeredBy,
  functionsOf,
  LEDGER,
  linesOf,
  mutantIds,
  mutantsOf,
  type Result,
  resultsOf,
  verdictOf,
  type Yields,
} from "./shared.ts";

export interface FleetJob {
  readonly file: string;
  readonly out: string;
  readonly suites: Readonly<Record<string, readonly string[]>>;
}

export interface FleetTask<J extends FleetJob> {
  readonly mutant: {
    readonly id: string;
    readonly file: string;
    readonly line: number;
    readonly label: string;
  };
  readonly job: J;
}

export interface LocalBatchOutcome {
  readonly completed: ReadonlySet<string>;
  readonly baselineFailed: ReadonlySet<string>;
  readonly timedOut: boolean;
}

interface Box {
  readonly engine: BoxEngine;
  readonly image: string;
}

interface RemoteWorker {
  readonly kind: "remote";
  readonly name: string;
  readonly host: Host;
  readonly system: string;
  readonly workers: number;
  readonly dir: string;
  readonly bun: string;
  readonly commit: string;
  readonly box: Box | null;
}

interface LocalWorker {
  readonly kind: "local";
  readonly name: "here";
  readonly system: string;
  readonly workers: number;
}

type Worker = LocalWorker | RemoteWorker;

const MIN_FREE_KIB = 3 * 1024 * 1024;
const SETUP_TIMEOUT_MS = 25_000;
const READY_TIMEOUT_MS = 120_000;
const BUILD_TIMEOUT_MS = 600_000;
const REMOTE_PATH = "$PATH:$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin";
const HERE = "here";
const SETUP_OK = "ANA_SETUP_OK";
const READY_OK = "ANA_READY_OK";
const RESULT_PREFIX = "@RESULT ";
const BASELINE_FAIL_PREFIX = "@BASELINE_FAIL ";
const DONE_PREFIX = "@DONE";
const DONE_LINE = /^@DONE (\d+) (\d+)$/u;

const onHost = (host: Host, script: string) =>
  host.name === HERE
    ? ["/bin/bash", "--norc", "-c", script]
    : ["ssh", ...sshOptions(host.ssh), host.ssh, `/bin/bash --norc -c ${quoted(script)}`];

function thisMachine(root: string, checks: number): Host[] {
  const box = checks === 0 ? undefined : ownBox(root);
  if (box === undefined) return [];
  return [{ name: HERE, ssh: HERE, tree: mainTree(root), bun: capturedExecPath, checks, box }];
}

const cleanupRemoteDir = (host: Host, relDir: string) =>
  runCaptured(
    onHost(
      host,
      `${host.box === undefined ? "" : `export PATH="${REMOTE_PATH}"; ${boxEnd(host.box, relDir)}; `}rm -rf "$HOME/${relDir}-side" "$HOME/${relDir}.probe" && rm -rf "$HOME/${relDir}"`,
    ),
    { timeout: 15_000 },
  ).catch(() => undefined);

function pinnedBun(root: string): string {
  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) return "";
  try {
    const pkg = asRecord(capturedJsonParse(readFileSync(pkgPath, "utf8")));
    const pm = textOf(pkg?.packageManager);
    return /^bun@(?<ver>[^\s+]+)/u.exec(pm)?.groups?.ver ?? "";
  } catch {
    return "";
  }
}

function setupScript(
  host: Host,
  relDir: string,
  pin: string,
  benches: readonly Bench[],
  box: Box | null,
): string {
  const configured = configuredRuntime(host).bun;
  const holdChecks = benches
    .filter((bench) => (bench.host?.name ?? HERE) === host.name)
    .map(
      ({ sitting }) =>
        `st="$(${shellPath(sitting)} status 2>/dev/null | head -n1 || true)"\nif [ "$st" != "idle" ]; then exit 75; fi`,
    );
  return [
    "set -eu",
    ...holdChecks,
    ...(box === null ? [] : [`export PATH="${REMOTE_PATH}"`, ...boxReady(box.engine)]),
    `d="$HOME/${relDir}"`,
    'if [ -L "$d" ] || [ -e "$d" ]; then exit 73; fi',
    'mkdir -p "$d" "$d-side"',
    'probe="$d.probe"; rm -f "$probe"; printf \'#!/bin/sh\\n\' >"$probe"; chmod +x "$probe"',
    '"$probe" & p=$!; (sleep 5; kill -9 "$p") >/dev/null 2>&1 & g=$!; disown "$g" 2>/dev/null || true',
    'if ! wait "$p" 2>/dev/null; then kill -9 "$g" 2>/dev/null || true; rm -f "$probe"; exit 69; fi',
    'kill -9 "$g" 2>/dev/null || true; rm -f "$probe"',
    'git init -q "$d"',
    `objects="$(git -C ${shellPath(host.tree)} rev-parse --path-format=absolute --git-path objects 2>/dev/null || true)"`,
    'if [ -n "$objects" ]; then printf \'%s\\n\' "$objects" >"$d/.git/objects/info/alternates"; fi',
    'free="$(df -Pk "$HOME" | awk \'NR == 2 { print $4 }\')"',
    'bun_bin=""',
    `if [ -n ${quoted(pin)} ] && [ -x "$HOME/.bun/releases/${pin}/bin/bun" ]; then bun_bin="$HOME/.bun/releases/${pin}/bin/bun"; fi`,
    `if [ -z "$bun_bin" ]; then cand=${shellPath(configured)}; if [ -x "$cand" ]; then bun_bin="$cand"; else bun_bin="$(command -v bun 2>/dev/null || echo "$HOME/.bun/bin/bun")"; fi; fi`,
    'sys="$(uname -s 2>/dev/null || true)"',
    `printf '%s\\n%s\\n%s\\n${SETUP_OK}\\n' "$free" "$bun_bin" "$sys"`,
  ].join("\n");
}

function checkoutScript(
  host: Host,
  relDir: string,
  commit: string,
  bun: string,
  build: string | null,
): string {
  return [
    "set -eu",
    `export PATH="${REMOTE_PATH}"`,
    `d="$HOME/${relDir}"`,
    `tree=${shellPath(host.tree)}`,
    `bun_bin=${quoted(bun)}`,
    '[ ! -L "$d" ] && [ -d "$d/.git" ]',
    'cd "$d"',
    "git -c advice.detachedHead=false checkout -q --force --detach refs/mutate/base",
    `[ "$(git rev-parse HEAD)" = ${quoted(commit)} ]`,
    "git clean -ffdxq -e /node_modules -e /packages/ui/node_modules",
    ...(build === null
      ? [
          'for sub in "." "packages/ui"; do',
          '  pkg="$sub/package.json"; lock="$sub/bun.lock"; nm="$sub/node_modules"',
          '  if [ -f "$pkg" ] && [ -f "$lock" ]; then',
          '    if [ -d "$tree/$nm" ] && cmp -s "$pkg" "$tree/$pkg" && cmp -s "$lock" "$tree/$lock"; then',
          '      rm -rf "$nm"; ln -s "$tree/$nm" "$nm"',
          "    else",
          '      rm -rf "$nm"; "$bun_bin" install --frozen-lockfile --cwd "$sub" >/dev/null',
          "    fi",
          "  fi",
          "done",
        ]
      : [
          "rm -rf node_modules packages/ui/node_modules",
          "ln -s /opt/deps/node_modules node_modules",
          "ln -s /opt/deps/packages/ui/node_modules packages/ui/node_modules",
          build,
        ]),
    `printf '${READY_OK}\\n'`,
  ].join("\n");
}

const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";

const SETUP_FAULTS: Readonly<Record<number, string>> = {
  69: "new programs do not start",
  71: "the container engine asked for does not run there",
  73: "its run folder exists already",
  75: "a benchmark holds it",
};

const LEFT_UNTOUCHED: ReadonlySet<number | null> = new Set([71, 73, 75]);

const setupFault = ({ exitCode, stderr }: { readonly exitCode: number | null; readonly stderr: string }) =>
  SETUP_FAULTS[exitCode ?? -1] ?? `setup gave no answer: ${firstLine(stderr)}`;

async function prepareRemote(req: {
  readonly host: Host;
  readonly root: string;
  readonly commit: string;
  readonly pin: string;
  readonly benches: readonly Bench[];
  readonly runTag: string;
}): Promise<RemoteWorker | string> {
  const { host, root, commit, pin, benches, runTag } = req;
  const relDir = `${MUTATION_RUNS}/${runTag}`;
  const boxed = needsBox(root);
  if (boxed && host.box === undefined) return "no box is asked for there";
  const box = boxed && host.box !== undefined ? { engine: host.box, image: boxImage(root, pin) } : null;
  const abandon = async (why: string) => {
    await cleanupRemoteDir(host, relDir);
    return why;
  };
  const setup = await runCaptured(onHost(host, setupScript(host, relDir, pin, benches, box)), {
    timeout: SETUP_TIMEOUT_MS,
  });
  const lines = setup.stdout.trim().split("\n");
  if (LEFT_UNTOUCHED.has(setup.exitCode)) return setupFault(setup);
  if (setup.exitCode !== 0 || lines.at(-1) !== SETUP_OK) return abandon(setupFault(setup));
  const [freeText = "", bun = "", system = ""] = lines;
  if (!/^\d+$/u.test(freeText) || Number(freeText) < MIN_FREE_KIB || bun === "") {
    return abandon(bun === "" ? "no Bun" : `${(Number(freeText) / 1024 ** 2).toFixed(1)} GiB of disk free`);
  }
  const push = await gitCaptured(
    root,
    [
      "push",
      "--quiet",
      "--no-verify",
      "--force",
      host.name === HERE ? join(homedir(), relDir) : `${host.ssh}:${relDir}`,
      `${commit}:refs/mutate/base`,
    ],
    { env: { ...runtimeProcess.env, GIT_SSH_COMMAND: sshCommand(host.ssh) }, timeout: READY_TIMEOUT_MS },
  );
  if (push.exitCode !== 0) return abandon(`push failed: ${firstLine(push.stderr)}`);
  const build = box === null ? null : boxBuild(box.engine, box.image, pin);
  const ready = await runCaptured(onHost(host, checkoutScript(host, relDir, commit, bun, build)), {
    timeout: build === null ? READY_TIMEOUT_MS : BUILD_TIMEOUT_MS,
  });
  if (ready.exitCode !== 0 || ready.stdout.trim().split("\n").at(-1) !== READY_OK) {
    return abandon(`checkout failed: ${firstLine(ready.stderr)}`);
  }
  return {
    kind: "remote",
    name: host.name,
    host,
    system: box === null ? system : "Linux",
    workers: checkSlots(host),
    dir: relDir,
    bun,
    commit,
    box,
  };
}

const OS_OWNERS: ReadonlyMap<string, string> = new Map([
  ["src/sandbox/linux-bwrap.ts", "Linux"],
  ["src/sandbox/isolation.ts", "Darwin"],
]);

export function takeFleetBatch<J extends FleetJob>(
  queue: FleetTask<J>[],
  worker: { readonly name: string; readonly system: string; readonly workers: number },
  totalWorkers: number,
  ineligible: ReadonlySet<string>,
  liveSystems: ReadonlySet<string>,
): FleetTask<J>[] {
  const canTake = (item: FleetTask<J>): boolean => {
    if (ineligible.has(`${worker.name}\0${item.job.file}`)) return false;
    const pref = OS_OWNERS.get(item.job.file);
    return pref === undefined || pref === worker.system || !liveSystems.has(pref);
  };
  const firstIdx = queue.findIndex(canTake);
  if (firstIdx === -1) return [];
  const cap = Math.max(
    Math.max(8, worker.workers * 4),
    Math.min(worker.workers * 24, Math.ceil((queue.length * worker.workers) / Math.max(1, totalWorkers * 2))),
  );
  const picked: FleetTask<J>[] = [];
  const primaryFile = queue[firstIdx]?.job.file;
  const take = (sameFile: boolean) => {
    for (let i = 0; i < queue.length && picked.length < cap;) {
      const item = queue[i];
      if (item === undefined) break;
      if ((!sameFile || item.job.file === primaryFile) && canTake(item)) {
        picked.push(item);
        queue.splice(i, 1);
      } else {
        i += 1;
      }
    }
  };
  take(true);
  if (picked.length < 8) take(false);
  return picked;
}

function asValidResult(raw: unknown): Result | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  if (!isString(rec.id) || !isString(rec.file) || !isNumber(rec.line) || !isString(rec.label)) return null;
  const killedRec = asRecord(rec.killed);
  if (killedRec === null) return null;
  const killed: Record<string, boolean | null> = {};
  for (const [k, v] of Object.entries(killedRec)) {
    if (v !== true && v !== false && v !== null) return null;
    killed[k] = v;
  }
  const fn = isString(rec.fn) ? rec.fn : undefined;
  return { id: rec.id, file: rec.file, line: rec.line, label: rec.label, ...keyIfDefined("fn", fn), killed };
}

export function isCompleteResult(
  result: Result,
  expectedSuites: readonly string[],
  stopAtKill = true,
): boolean {
  const allowed = new Set(expectedSuites);
  const keys = Object.keys(result.killed);
  if (keys.length === 0 || keys.some((k) => !allowed.has(k))) return false;
  if (stopAtKill && Object.values(result.killed).some((v) => v === true)) return true;
  return expectedSuites.every((suite) => Object.hasOwn(result.killed, suite));
}

interface StreamState<J extends FleetJob> {
  readonly completed: Set<string>;
  readonly baselineFailed: Set<string>;
  readonly resultFiles?: Set<string>;
  readonly stopAtKill: boolean;
  readonly recordResult: (job: J, result: Result) => void;
  doneCounts?: { readonly tested: number; readonly unrun: number } | undefined;
  protocolError?: boolean | undefined;
}

export function handleStreamLine<J extends FleetJob>(
  line: string,
  byFile: ReadonlyMap<
    string,
    {
      readonly job: J;
      readonly mutants: ReadonlyMap<string, { readonly line: number; readonly label: string }>;
    }
  >,
  state: StreamState<J>,
): boolean {
  if (line === DONE_PREFIX || line.startsWith(`${DONE_PREFIX} `) || line.startsWith(`${DONE_PREFIX}\t`)) {
    const doneMatch = DONE_LINE.exec(line);
    if (doneMatch === null || state.doneCounts !== undefined) {
      state.protocolError = true;
      return false;
    }
    state.doneCounts = { tested: Number(doneMatch[1]), unrun: Number(doneMatch[2]) };
    return true;
  }
  if (line.startsWith(BASELINE_FAIL_PREFIX)) {
    const file = line.slice(BASELINE_FAIL_PREFIX.length).split("\t", 1)[0] ?? "";
    if (state.doneCounts !== undefined || !byFile.has(file) || state.resultFiles?.has(file) === true) {
      state.protocolError = true;
      return false;
    }
    state.baselineFailed.add(file);
    return false;
  }
  if (!line.startsWith(RESULT_PREFIX)) return false;
  if (state.doneCounts !== undefined) {
    state.protocolError = true;
    return false;
  }
  let raw: unknown;
  try {
    raw = capturedJsonParse(line.slice(RESULT_PREFIX.length));
  } catch {
    state.protocolError = true;
    return false;
  }
  const parsed = asValidResult(raw);
  if (parsed === null) {
    state.protocolError = true;
    return false;
  }
  const entry = byFile.get(parsed.file);
  const expected = entry?.mutants.get(parsed.id);
  if (
    entry === undefined ||
    expected === undefined ||
    state.baselineFailed.has(parsed.file) ||
    parsed.line !== expected.line ||
    parsed.label !== expected.label ||
    !isCompleteResult(parsed, Object.keys(entry.job.suites), state.stopAtKill) ||
    state.completed.has(parsed.id)
  ) {
    state.protocolError = true;
    return false;
  }
  state.recordResult(entry.job, parsed);
  state.completed.add(parsed.id);
  state.resultFiles?.add(parsed.file);
  return false;
}

async function runRemoteBatch<J extends FleetJob>(req: {
  readonly worker: RemoteWorker;
  readonly batch: readonly FleetTask<J>[];
  readonly stopAtKill: boolean;
  readonly seconds: number;
  readonly deadline: number;
  readonly yields: Yields;
  readonly signal: AbortSignal;
  readonly recordResult: (job: J, result: Result) => void;
}) {
  const { worker, batch, stopAtKill, seconds, deadline, yields, signal, recordResult } = req;
  const byFile = new Map<
    string,
    { job: J; mutants: Map<string, { readonly line: number; readonly label: string }> }
  >();
  for (const { job, mutant } of batch) {
    const entry = byFile.get(job.file) ?? { job, mutants: new Map() };
    entry.mutants.set(mutant.id, { line: mutant.line, label: mutant.label });
    byFile.set(job.file, entry);
  }
  const payload = `${capturedJsonStringify({
    commit: worker.commit,
    watchStdin: true,
    yields: [...yields].filter(([key, { kills }]) => kills > 0 && byFile.has(key.split("\0", 1)[0] ?? "")),
    jobs: [...byFile.values()].map(({ job, mutants }) => ({
      file: job.file,
      suites: job.suites,
      ids: [...mutants.keys()],
    })),
  })}\n`;
  const flags = [
    "run",
    ".",
    "--batch-stdin",
    "--stream",
    "--local",
    String(worker.workers),
    "--timeout",
    String(seconds),
    "--clones",
    `"$HOME/${worker.dir}-side/clones"`,
    "--baseline-cache",
    `"$HOME/${worker.dir}-side/baselines.json"`,
    ...(stopAtKill ? ["--stop-at-kill"] : []),
    ...(Number.isFinite(deadline) ? ["--until", quoted(new Date(deadline).toISOString())] : []),
  ];
  const caffeinate = worker.system === "Darwin" ? "caffeinate -i " : "";
  const mutate = `.claude/skills/test-code-alignment/scripts/mutate.ts ${flags.join(" ")}`;
  const start =
    worker.box === null
      ? `exec ${caffeinate}${quoted(worker.bun)} ${mutate}`
      : boxRun(worker.box.engine, worker.box.image, worker.dir, `bun ${mutate}`);
  const cmd = `set -eu; export PATH="${REMOTE_PATH}"; cd "$HOME/${worker.dir}"\n${start}`;
  const child = capturedSpawn(onHost(worker.host, cmd), {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  const stopChild = () => killProcessGroup(child, "SIGKILL");
  signal.addEventListener("abort", stopChild);
  const pending: { readonly job: J; readonly result: Result }[] = [];
  const completed = new Set<string>();
  const baselineFailed = new Set<string>();
  const streamState: StreamState<J> = {
    completed,
    baselineFailed,
    resultFiles: new Set(),
    stopAtKill,
    recordResult: (job, result) => {
      pending.push({ job, result });
    },
  };
  let sawDone = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (Number.isFinite(deadline)) {
    const ms = Math.max(1000, deadline - Date.now() + 15_000);
    timer = setTimeout(() => killProcessGroup(child, "SIGTERM"), ms);
    timer.unref();
  }
  const exchange = async () => {
    await child.stdin.write(payload);
    await child.stdin.flush();
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
      for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (handleStreamLine(line, byFile, streamState)) sawDone = true;
      }
    }
  };
  try {
    const errPromise = new Response(child.stderr).text();
    await exchange().catch((error: unknown) => {
      console.error(`${worker.name}: ${errorMessage(error)}`);
      stopChild();
    });
    const [errText, code] = await Promise.all([errPromise, child.exited]);
    const countsOk =
      streamState.doneCounts !== undefined &&
      streamState.doneCounts.tested === completed.size &&
      streamState.doneCounts.tested + streamState.doneCounts.unrun === batch.length &&
      (completed.size > 0 || baselineFailed.size > 0);
    if (!sawDone && errText.trim() !== "") console.error(`${worker.name}: ${firstLine(errText)}`);
    if (streamState.protocolError === true || (sawDone && !countsOk)) {
      return { completed: new Set<string>(), baselineFailed: new Set<string>(), ok: false };
    }
    for (const { job, result } of pending) recordResult(job, result);
    return { completed, baselineFailed, ok: sawDone && code === 0 };
  } finally {
    signal.removeEventListener("abort", stopChild);
    if (timer !== null) clearTimeout(timer);
    await Promise.resolve(child.stdin.end()).catch(() => undefined);
    killProcessGroup(child, "SIGKILL");
  }
}

export async function runFleetMutants<J extends FleetJob>(req: {
  readonly root: string;
  readonly tasks: readonly FleetTask<J>[];
  readonly localWorkers: number;
  readonly boxWorkers: number;
  readonly stopAtKill: boolean;
  readonly seconds: number;
  readonly deadline: number;
  readonly exclude?: ReadonlySet<string> | undefined;
  readonly yields: Yields;
  readonly signal: AbortSignal;
  readonly runLocal: (batch: readonly FleetTask<J>[]) => Promise<LocalBatchOutcome>;
  readonly recordResult: (job: J, result: Result) => void;
}): Promise<{ readonly read: number; readonly unrun: number }> {
  const {
    root,
    tasks,
    localWorkers,
    boxWorkers,
    stopAtKill,
    seconds,
    deadline,
    exclude,
    yields,
    signal,
    runLocal,
    recordResult,
  } = req;
  const localSystem = runtimeProcess.platform === "darwin" ? "Darwin" : "Linux";
  const workers: Worker[] =
    localWorkers > 0 ? [{ kind: "local", name: "here", system: localSystem, workers: localWorkers }] : [];
  const remotes: RemoteWorker[] = [];
  const peers = (checkHost()?.trim() ?? "") === HERE ? [] : hostsFor(root);
  const candidates =
    Date.now() < deadline && gitMaybe(root, "rev-parse", "--git-dir") !== null
      ? [...(needsBox(root) ? thisMachine(root, boxWorkers) : []), ...peers].filter(
          (host) => exclude?.has(host.name) !== true && exclude?.has(host.ssh) !== true,
        )
      : [];
  if (candidates.length > 0) {
    const commit = snapshotTree(root, "mutate snapshot");
    const pin = pinnedBun(root);
    const benches = benchesForRoot(root);
    const runTag = `${ownName()}-${String(runtimeProcess.pid)}-${crypto.randomUUID().slice(0, 8)}`;
    const ready = await Promise.all(
      candidates.map((host) => prepareRemote({ host, root, commit, pin, benches, runTag })),
    );
    for (const [at, remote] of ready.entries()) {
      if (isString(remote)) console.error(`${candidates[at]?.name ?? ""} sits out: ${remote}`);
      else remotes.push(remote);
    }
    workers.push(...remotes);
  }
  if (workers.length === 0) {
    throw new Error("no mutation workers available (all hosts unavailable or excluded)");
  }
  console.error(
    `mutants run on ${workers.map((w) => `${w.name} (${String(w.workers)})`).join(", ")} at once`,
  );
  const expected = new Set(tasks.map((task) => task.mutant.id));
  const doneIds = new Set<string>();
  const queue = [...tasks];
  const live = new Set<Worker>(workers);
  const ineligible = new Set<string>();
  const waiters: (() => void)[] = [];
  const wake = () => {
    while (waiters.length > 0) waiters.pop()?.();
  };
  let inFlight = 0;
  try {
    const settled = await Promise.allSettled(
      workers.map(async (worker) => {
        while (Date.now() < deadline && live.has(worker) && !signal.aborted) {
          const liveSystems = new Set([...live].map((w) => w.system));
          const totalW = [...live].reduce((sum, w) => sum + w.workers, 0);
          const batch = takeFleetBatch(queue, worker, totalW, ineligible, liveSystems);
          if (batch.length === 0) {
            if (inFlight === 0) {
              wake();
              return;
            }
            await new Promise<void>((done) => {
              waiters.push(done);
            });
            continue;
          }
          inFlight += 1;
          let completed: ReadonlySet<string>;
          let baselineFailed: ReadonlySet<string>;
          let stopWorker = false;
          try {
            if (worker.kind === "local") {
              const outcome = await runLocal(batch);
              ({ completed, baselineFailed, timedOut: stopWorker } = outcome);
              if (completed.size === 0 && baselineFailed.size === 0 && !stopWorker) {
                live.delete(worker);
                console.error(`${worker.name} made no progress on batch, so takes no more mutants`);
              }
            } else {
              const outcome = await runRemoteBatch({
                worker,
                batch,
                stopAtKill,
                seconds,
                deadline,
                yields,
                signal,
                recordResult,
              });
              ({ completed, baselineFailed } = outcome);
              if (!outcome.ok) {
                live.delete(worker);
                console.error(`${worker.name} gave no verdict, so takes no more mutants`);
              }
            }
            for (const id of completed) if (expected.has(id)) doneIds.add(id);
            for (const file of baselineFailed) ineligible.add(`${worker.name}\0${file}`);
            const remaining = batch.filter((item) => !completed.has(item.mutant.id));
            if (remaining.length > 0 && Date.now() < deadline) queue.unshift(...remaining);
          } finally {
            inFlight -= 1;
            wake();
          }
          if (stopWorker) return;
        }
        wake();
      }),
    );
    const failed = settled.find((one): one is PromiseRejectedResult => one.status === "rejected");
    if (failed !== undefined) throw failed.reason;
  } finally {
    await Promise.allSettled(remotes.map((w) => cleanupRemoteDir(w.host, w.dir)));
  }
  return { read: doneIds.size, unrun: Math.max(0, expected.size - doneIds.size) };
}

const ANSWERED_SHARE = 0.1;
type Site = Pick<Result, "id" | "file" | "line" | "label">;

export function clustersOf(
  root: string,
  survivors: readonly Site[],
  ids = new Map<string, Map<string, Site>>(),
) {
  return [...Map.groupBy(survivors, (r) => r.file)]
    .flatMap(([file, rows]) => {
      const fns = existsSync(join(root, file)) ? functionsOf(root, file) : [];
      const groups = Map.groupBy(rows, (row) => {
        const offset = Number(row.id.slice(file.length + 1).split(":")[0]);
        return fns.findLast((fn) => fn.start <= offset && offset < fn.end);
      });
      const total = ids.get(file)?.size ?? (existsSync(join(root, file)) ? mutantIds(root, file).size : 0);
      const dense = rows.length >= 10 || (rows.length >= 2 && total > 0 && rows.length / total >= 0.2);
      return [...groups].map(([owner, group]) => ({
        file,
        fn: owner?.name ?? "<module>",
        line: owner?.declLine ?? Math.min(...group.map((row) => row.line)),
        count: group.length,
        share: total === 0 ? "unknown" : `${String(rows.length)}/${String(total)}`,
        route: dense || group.length >= 5 ? "commit-r" : "review E2E path",
        operators: byFrequency(group, (row) => row.label)
          .map(([label, hits]) => `${label} ×${String(hits.length)}`)
          .join(", "),
        sites: group.toSorted(
          (a, b) => a.line - b.line || compareCodeUnits(a.label, b.label) || compareCodeUnits(a.id, b.id),
        ),
      }));
    })
    .toSorted(
      (a, b) =>
        b.count - a.count ||
        compareCodeUnits(a.file, b.file) ||
        a.line - b.line ||
        compareCodeUnits(a.fn, b.fn),
    );
}

function comparison({ killed }: Result, old: string) {
  const others = new Set(Object.entries(killed).flatMap(([n, k]) => (n === old ? [] : [k])));
  const kept = others.has(true);
  if (!kept && (killed[old] == null || others.has(null))) return "unread";
  return `${killed[old] === true ? "O" : "-"}${kept ? "N" : "-"}`;
}

export function report(args: CommandArgs, results: readonly string[]): number {
  for (const file of results) {
    if (!existsSync(file)) return args.die(`results file does not exist: ${file}`);
  }
  const before = args.value("before");
  if (before !== null && !existsSync(before)) return args.die(`--before file does not exist: ${before}`);
  const [old, rows, sources, ids] = [
    args.value("old"),
    resultsOf(...results),
    new Map<string, string[]>(),
    new Map<string, Map<string, Site>>(),
  ];
  const sourceOf = (f: string) => {
    if (!sources.has(f)) sources.set(f, existsSync(f) ? readFileSync(f, "utf8").split("\n") : []);
    return sources.get(f) ?? [];
  };
  const ledger = linesOf(LEDGER);
  const staleIds = new Set<string>();
  const sitesOf = (file: string) => {
    const cached = ids.get(file);
    if (cached !== undefined) return cached;
    const sites = new Map((existsSync(file) ? mutantsOf(".", file) : []).map((m) => [m.id, m]));
    ids.set(file, sites);
    return sites;
  };
  const answered = answeredBy(
    ledger.join("\n"),
    (f, l) => sourceOf(f)[l - 1] ?? "",
    (file) => sitesOf(file).values(),
  );
  const current = ({ file, id, label, line }: Result) => {
    const site = sitesOf(file).get(id);
    if (site?.line === line && site.label === label) return true;
    staleIds.add(id);
    return false;
  };
  const classified = rows.map((row) => {
    const verdict = old === null ? verdictOf(row) : comparison(row, old);
    if (verdict === "O-" && !current(row)) return { row, verdict: "unread" };
    if (verdict !== "survived") return { row, verdict };
    return { row, verdict: !current(row) ? "unread" : answered(row) ? "answered" : verdict };
  });
  if (staleIds.size > 0)
    console.error(
      `${String(staleIds.size)} stale mutant IDs counted as unread. Regenerate with mutate.ts list --ids.`,
    );
  const loss = old === null ? "survived" : "O-";
  const unanswered = classified.filter(({ verdict }) => verdict === loss || verdict === "unread");
  const found = before === null ? 0 : resultsOf(before).filter((r) => verdictOf(r) === "survived").length;
  const answers = classified.filter(({ verdict }) => verdict === "answered").length;
  const overAnswered = before !== null && answers > found * ANSWERED_SHARE;
  if (overAnswered) {
    console.error(
      `${String(answers)} survivors answered of the ${String(found)} the pass found; fix all but ${String(Math.floor(found * ANSWERED_SHARE))}`,
    );
  }
  const open = Number(unanswered.length > 0 || overAnswered);
  if (args.flag("survivors")) {
    for (const { row } of unanswered) console.log(row.id);
    return open;
  }
  if (args.flag("clusters")) {
    const measured = classified.filter(({ verdict }) => verdict !== "unread").length;
    const survived = unanswered.flatMap(({ row, verdict }) => (verdict === loss ? [row] : []));
    console.log("file  function  survived  route  file share  operators");
    for (const c of clustersOf(".", survived, ids)) {
      console.log(
        `${c.file}  ${c.fn}:${String(c.line)}  ${String(c.count)}  ${c.route}  ${c.share}  ${c.operators}`,
      );
      for (const [line, group] of Map.groupBy(c.sites, (site) => site.line)) {
        console.log(
          `  ${String(line)} [${group.map((site) => site.label).join(", ")}] ${sourceOf(c.file)[line - 1]?.trim() ?? ""}`,
        );
      }
    }
    for (const { row, verdict } of unanswered)
      if (verdict === "unread") console.log(`${staleIds.has(row.id) ? "stale" : "unread"}  ${row.id}`);
    console.log(
      `${String(survived.length)}/${String(measured)} ${loss}, ${String(rows.length - measured)} unread`,
    );
    return open;
  }
  const cols =
    old === null ? ["killed", "answered", "survived", "unread"] : ["ON", "O-", "-N", "--", "unread"];
  console.log(["file", ...cols].join("  "));
  for (const [file, group] of byFrequency(classified, ({ row }) => row.file)) {
    const counts = countBy(group, ({ verdict }) => verdict);
    console.log([file, ...cols.map((k) => String(counts[k] ?? 0))].join("  "));
  }
  return open;
}
