import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { gitCaptured, gitMaybe } from "#src/meta/git.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import { capturedSpawn, runtimeProcess } from "#src/meta/process.ts";
import { sshOptions } from "#src/meta/ssh.ts";
import { killProcessGroup, runCaptured } from "#src/meta/subprocess.ts";
import {
  type Bench,
  benchesForRoot,
  checkHost,
  checkSlots,
  configuredRuntime,
  type Host,
  hostsFor,
  ownName,
  quoted,
  shellPath,
  snapshotTree,
  sshCommand,
} from "#tools/runs/host-config.ts";
import type { Result } from "./shared.ts";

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

interface RemoteWorker {
  readonly kind: "remote";
  readonly name: string;
  readonly host: Host;
  readonly system: string;
  readonly workers: number;
  readonly dir: string;
  readonly bun: string;
  readonly commit: string;
}

interface LocalWorker {
  readonly kind: "local";
  readonly name: "here";
  readonly system: string;
  readonly workers: number;
}

type Worker = LocalWorker | RemoteWorker;

const CACHE_DIR = ".cache/ana-mutate";
const MIN_FREE_KIB = 3 * 1024 * 1024;
const SETUP_TIMEOUT_MS = 25_000;
const READY_TIMEOUT_MS = 120_000;
const REMOTE_PATH = "$PATH:$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin";
const SETUP_OK = "ANA_SETUP_OK";
const READY_OK = "ANA_READY_OK";
const RESULT_PREFIX = "@RESULT ";
const BASELINE_FAIL_PREFIX = "@BASELINE_FAIL ";
const DONE_PREFIX = "@DONE";
const DONE_LINE = /^@DONE (\d+) (\d+)$/u;

const remoteSsh = (host: Host, script: string) => [
  "ssh",
  ...sshOptions(host.ssh),
  host.ssh,
  `/bin/bash --norc -c ${quoted(script)}`,
];

const cleanupRemoteDir = (host: Host, relDir: string) =>
  runCaptured(
    remoteSsh(
      host,
      `rm -rf "$HOME/${relDir}" "$HOME/${relDir}-clones"* "$HOME/${relDir}-baselines.json" "$HOME/${relDir}.probe"`,
    ),
    { timeout: 15_000 },
  ).catch(() => undefined);

function pinnedBun(root: string): string {
  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) return "";
  try {
    const pkg = asRecord(capturedJsonParse(readFileSync(pkgPath, "utf8")));
    const pm = pkg !== null && isString(pkg.packageManager) ? pkg.packageManager : "";
    return /^bun@(?<ver>[^\s+]+)/u.exec(pm)?.groups?.ver ?? "";
  } catch {
    return "";
  }
}

function setupScript(host: Host, relDir: string, pin: string, benches: readonly Bench[]): string {
  const configured = configuredRuntime(host).bun;
  const holdChecks = benches
    .filter((bench) => bench.host?.name === host.name)
    .map(
      ({ sitting }) =>
        `st="$(${shellPath(sitting)} status 2>/dev/null | head -n1 || true)"\nif [ "$st" != "idle" ]; then exit 75; fi`,
    );
  return [
    "set -eu",
    ...holdChecks,
    `d="$HOME/${relDir}"`,
    'if [ -L "$d" ] || [ -e "$d" ]; then exit 73; fi',
    'mkdir -p "$d"',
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

function checkoutScript(host: Host, relDir: string, commit: string, bun: string): string {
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
    `printf '${READY_OK}\\n'`,
  ].join("\n");
}

async function prepareRemote(req: {
  readonly host: Host;
  readonly root: string;
  readonly commit: string;
  readonly pin: string;
  readonly benches: readonly Bench[];
  readonly runTag: string;
}): Promise<RemoteWorker | null> {
  const { host, root, commit, pin, benches, runTag } = req;
  const relDir = `${CACHE_DIR}/runs/${runTag}`;
  const setup = await runCaptured(remoteSsh(host, setupScript(host, relDir, pin, benches)), {
    timeout: SETUP_TIMEOUT_MS,
  });
  const lines = setup.stdout.trim().split("\n");
  if (setup.exitCode !== 0 || lines.at(-1) !== SETUP_OK) return null;
  const [freeText = "", bun = "", system = ""] = lines;
  if (!/^\d+$/u.test(freeText) || Number(freeText) < MIN_FREE_KIB || bun === "") {
    await cleanupRemoteDir(host, relDir);
    return null;
  }
  const push = await gitCaptured(
    root,
    ["push", "--quiet", "--no-verify", "--force", `${host.ssh}:${relDir}`, `${commit}:refs/mutate/base`],
    { env: { ...runtimeProcess.env, GIT_SSH_COMMAND: sshCommand(host.ssh) }, timeout: READY_TIMEOUT_MS },
  );
  if (push.exitCode !== 0) {
    await cleanupRemoteDir(host, relDir);
    return null;
  }
  const ready = await runCaptured(remoteSsh(host, checkoutScript(host, relDir, commit, bun)), {
    timeout: READY_TIMEOUT_MS,
  });
  if (ready.exitCode !== 0 || ready.stdout.trim().split("\n").at(-1) !== READY_OK) {
    await cleanupRemoteDir(host, relDir);
    return null;
  }
  return {
    kind: "remote",
    name: host.name,
    host,
    system,
    workers: checkSlots(host),
    dir: relDir,
    bun,
    commit,
  };
}

function osAffinity(file: string): "Linux" | "Darwin" | null {
  if (file.includes("linux-bwrap")) return "Linux";
  if (file.includes("darwin-seatbelt")) return "Darwin";
  return null;
}

export function takeFleetBatch<J extends FleetJob>(
  queue: FleetTask<J>[],
  worker: { readonly name: string; readonly system: string; readonly workers: number },
  totalWorkers: number,
  ineligible: ReadonlySet<string>,
  liveSystems: ReadonlySet<string>,
): FleetTask<J>[] {
  const canTake = (item: FleetTask<J>): boolean => {
    if (ineligible.has(`${worker.name}\0${item.job.file}`)) return false;
    const pref = osAffinity(item.job.file);
    return pref === null || pref === worker.system || !liveSystems.has(pref);
  };
  const firstIdx = queue.findIndex(canTake);
  if (firstIdx === -1) return [];
  const cap = Math.max(
    Math.max(8, worker.workers * 4),
    Math.min(worker.workers * 24, Math.ceil((queue.length * worker.workers) / Math.max(1, totalWorkers * 2))),
  );
  const picked: FleetTask<J>[] = [];
  const primaryFile = queue[firstIdx]?.job.file;
  for (let i = 0; i < queue.length && picked.length < cap; ) {
    const item = queue[i];
    if (item === undefined) break;
    if (item.job.file === primaryFile && canTake(item)) {
      picked.push(item);
      queue.splice(i, 1);
    } else {
      i += 1;
    }
  }
  if (picked.length < 8) {
    for (let i = 0; i < queue.length && picked.length < cap; ) {
      const item = queue[i];
      if (item === undefined) break;
      if (canTake(item)) {
        picked.push(item);
        queue.splice(i, 1);
      } else {
        i += 1;
      }
    }
  }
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
  return { id: rec.id, file: rec.file, line: rec.line, label: rec.label, killed };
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

export function handleStreamLine<J extends FleetJob>(
  line: string,
  byFile: ReadonlyMap<
    string,
    {
      readonly job: J;
      readonly mutants: ReadonlyMap<string, { readonly line: number; readonly label: string }>;
    }
  >,
  state: {
    readonly completed: Set<string>;
    readonly baselineFailed: Set<string>;
    readonly resultFiles?: Set<string>;
    readonly stopAtKill: boolean;
    readonly recordResult: (job: J, result: Result) => void;
    doneCounts?: { readonly tested: number; readonly unrun: number } | undefined;
    protocolError?: boolean | undefined;
  },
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
  readonly recordResult: (job: J, result: Result) => void;
}): Promise<{
  readonly completed: ReadonlySet<string>;
  readonly baselineFailed: ReadonlySet<string>;
  readonly ok: boolean;
}> {
  const { worker, batch, stopAtKill, seconds, deadline, recordResult } = req;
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
    `"$HOME/${worker.dir}-clones"`,
    "--baseline-cache",
    `"$HOME/${worker.dir}-baselines.json"`,
    ...(stopAtKill ? ["--stop-at-kill"] : []),
    ...(Number.isFinite(deadline) ? ["--until", quoted(new Date(deadline).toISOString())] : []),
  ];
  const caffeinate = worker.system === "Darwin" ? "caffeinate -i " : "";
  const cmd = `set -eu; export PATH="${REMOTE_PATH}"; cd "$HOME/${worker.dir}"; exec ${caffeinate}${quoted(worker.bun)} .claude/skills/test-code-alignment/scripts/mutate.ts ${flags.join(" ")}`;
  const child = capturedSpawn(remoteSsh(worker.host, cmd), {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  const stopChild = () => killProcessGroup(child, "SIGKILL");
  runtimeProcess.on("SIGINT", stopChild);
  runtimeProcess.on("SIGTERM", stopChild);
  const pending: { readonly job: J; readonly result: Result }[] = [];
  const completed = new Set<string>();
  const baselineFailed = new Set<string>();
  const resultFiles = new Set<string>();
  const streamState: {
    readonly completed: Set<string>;
    readonly baselineFailed: Set<string>;
    readonly resultFiles: Set<string>;
    readonly stopAtKill: boolean;
    readonly recordResult: (job: J, result: Result) => void;
    doneCounts?: { readonly tested: number; readonly unrun: number } | undefined;
    protocolError?: boolean | undefined;
  } = {
    completed,
    baselineFailed,
    resultFiles,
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
  try {
    const errPromise = new Response(child.stderr).text();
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
    const tail = `${buf}${decoder.decode()}`.trim();
    if (tail !== "" && handleStreamLine(tail, byFile, streamState)) sawDone = true;
    const [errText, code] = await Promise.all([errPromise, child.exited]);
    const countsOk =
      streamState.doneCounts !== undefined &&
      streamState.doneCounts.tested === completed.size &&
      streamState.doneCounts.tested + streamState.doneCounts.unrun === batch.length &&
      (completed.size > 0 || baselineFailed.size > 0);
    const ok = sawDone && code === 0 && countsOk && streamState.protocolError !== true;
    if (!ok) {
      if (!sawDone && errText.trim() !== "") {
        console.error(`${worker.name}: ${errText.trim().split("\n")[0] ?? ""}`);
      }
      return { completed: new Set(), baselineFailed: new Set(), ok: false };
    }
    for (const { job, result } of pending) recordResult(job, result);
    return { completed, baselineFailed, ok: true };
  } finally {
    runtimeProcess.off("SIGINT", stopChild);
    runtimeProcess.off("SIGTERM", stopChild);
    if (timer !== null) clearTimeout(timer);
    await Promise.resolve(child.stdin.end()).catch(() => undefined);
    killProcessGroup(child, "SIGKILL");
  }
}

export async function runFleetMutants<J extends FleetJob>(req: {
  readonly root: string;
  readonly tasks: readonly FleetTask<J>[];
  readonly localWorkers: number;
  readonly stopAtKill: boolean;
  readonly seconds: number;
  readonly deadline: number;
  readonly exclude?: ReadonlySet<string> | undefined;
  readonly runLocal: (batch: readonly FleetTask<J>[]) => Promise<LocalBatchOutcome>;
  readonly recordResult: (job: J, result: Result) => void;
}): Promise<{ readonly read: number; readonly unrun: number }> {
  const { root, tasks, localWorkers, stopAtKill, seconds, deadline, exclude, runLocal, recordResult } = req;
  const localSystem = runtimeProcess.platform === "darwin" ? "Darwin" : "Linux";
  const workers: Worker[] =
    localWorkers > 0 ? [{ kind: "local", name: "here", system: localSystem, workers: localWorkers }] : [];
  const remotes: RemoteWorker[] = [];
  const allowRemote =
    Date.now() < deadline &&
    (checkHost()?.trim() ?? "") !== "here" &&
    gitMaybe(root, "rev-parse", "--git-dir") !== null;
  if (allowRemote) {
    const candidates = hostsFor(root).filter(
      (host) => !(exclude?.has(host.name) === true || exclude?.has(host.ssh) === true),
    );
    if (candidates.length > 0) {
      const [commit, pin, benches] = [
        snapshotTree(root, "mutate snapshot"),
        pinnedBun(root),
        benchesForRoot(root),
      ];
      const runTag = `${ownName()}-${String(runtimeProcess.pid)}-${crypto.randomUUID().slice(0, 8)}`;
      const ready = await Promise.all(
        candidates.map((host) => prepareRemote({ host, root, commit, pin, benches, runTag })),
      );
      for (const remote of ready) {
        if (remote !== null) {
          remotes.push(remote);
          workers.push(remote);
        }
      }
    }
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
        while (Date.now() < deadline && live.has(worker)) {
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
