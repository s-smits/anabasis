import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitCaptured, gitMaybe, gitText, gitTextInEnv } from "#src/meta/git.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asNumber, asRecord, isBoolean, isNumber, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { keyIfDefined, keysIf } from "#src/meta/optional-key.ts";
import { tmpdir } from "#src/meta/os.ts";
import { join, resolve } from "#src/meta/path.ts";
import { capturedExecPath, capturedSpawn, runtimeProcess } from "#src/meta/process.ts";
import { sshOptions } from "#src/meta/ssh.ts";
import { killProcessGroup, runCaptured } from "#src/meta/subprocess.ts";
import {
  configuredRuntime,
  type Host,
  NO_VERDICT,
  ownName,
  type Place,
  placeEnv,
  quoted,
  shellPath,
  sshCommand,
} from "#tools/runs/host-config.ts";
import { PER_TEST_WALL_MS } from "#tools/runtime/test-suite.ts";
import { type ProbeContext, probeLocalSeed } from "./probe.ts";
import {
  baselineItems,
  copyClone,
  fastestEntry,
  type PlaceState,
  resolvePlaces,
  runBaselineItems,
  seedEntries,
  type SuiteCov,
  type SuiteEntry,
  type WorkerSlot,
} from "./runner.ts";
import { cleanLocalTestEnv } from "./shared.ts";

export interface RemoteRunResult {
  readonly said: boolean | null | "elsewhere";
  readonly output: string;
}

export interface RemoteHost {
  readonly host: Host;
  readonly write: (slot: number, file: string, text: string) => Promise<boolean>;
  readonly restore: (slot: number, file: string) => Promise<boolean>;
  readonly run: (
    slot: number,
    paths: readonly string[],
    flags: readonly string[],
    seconds: number,
    signal?: AbortSignal,
  ) => Promise<RemoteRunResult>;
  readonly close: () => Promise<void>;
}

const EPOCH = "2000-01-01T00:00:00Z";
const IDENTITY = ["-c", "user.name=Mutate Snapshot", "-c", "user.email=mutate@snapshot.invalid"];
const VERDICT = /\n *\d+ (pass|fail)|\nBailed out after \d+ failures?/u;
const MIN_FREE_KIB = 3 * 1024 * 1024;
const READY_WAIT_MS = 60_000;
const CACHE_DIR = ".cache/ana-mutate";
const exact = (p: string) => (/^\.{0,2}\//u.test(p) ? p : `./${p}`);

export function pinnedBun(root: string): string {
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

export function snapshotTree(root: string): string | null {
  if (gitMaybe(root, "rev-parse", "--git-dir") === null) return null;
  const index = join(tmpdir(), `ana-mutate-index-${String(runtimeProcess.pid)}-${crypto.randomUUID()}`);
  const gitEnv = {
    ...runtimeProcess.env,
    GIT_INDEX_FILE: index,
    GIT_AUTHOR_DATE: EPOCH,
    GIT_COMMITTER_DATE: EPOCH,
  };
  const git = (...args: string[]): string => gitTextInEnv(root, gitEnv, ...args);
  const head = gitMaybe(root, "rev-parse", "-q", "--verify", "HEAD^{commit}");
  try {
    const srcIndex = gitMaybe(root, "rev-parse", "--path-format=absolute", "--git-path", "index");
    if (srcIndex !== null && existsSync(srcIndex)) copyFileSync(srcIndex, index);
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
    if (head === null) return git(...IDENTITY, "commit-tree", tree, "-m", "mutate snapshot");
    if (tree === gitText(root, "rev-parse", `${head}^{tree}`)) return head;
    const parents = gitText(root, "rev-parse", `${head}^@`)
      .split("\n")
      .flatMap((parent) => (parent === "" ? [] : ["-p", parent]));
    return git(...IDENTITY, "commit-tree", tree, ...parents, "-m", "mutate snapshot");
  } finally {
    rmSync(index, { force: true });
  }
}

const setupScript = (host: Host, gitDir: string, pin: string): string => {
  const configured = configuredRuntime(host).bun;
  return `set -eu
d="$HOME/${gitDir}"
mkdir -p "$d"
probe="$d.probe"
rm -f "$probe"
printf '#!/bin/sh\\n' >"$probe"
chmod +x "$probe"
"$probe" &
p=$!
(sleep 5; kill -9 "$p") >/dev/null 2>&1 &
g=$!
disown "$g" 2>/dev/null || true
if ! wait "$p" 2>/dev/null; then
  kill -9 "$g" 2>/dev/null || true
  rm -f "$probe"
  exit 69
fi
kill -9 "$g" 2>/dev/null || true
rm -f "$probe"
if [ "$(git -C "$d" rev-parse --git-dir 2>/dev/null || true)" != .git ]; then rm -rf "$d/.git"; git init -q "$d"; fi
objects="$(git -C ${shellPath(host.tree)} rev-parse --path-format=absolute --git-path objects 2>/dev/null || true)"
if [ -n "$objects" ]; then printf '%s\\n' "$objects" >"$d/.git/objects/info/alternates"; fi
free="$(df -Pk "$HOME" | awk 'NR == 2 { print $4 }')"
have="$(git -C "$d" rev-parse -q --verify 'refs/mutate/base^{commit}' 2>/dev/null || true)"
bun_bin=""
if [ -n ${quoted(pin)} ] && [ -x "$HOME/.bun/releases/${pin}/bin/bun" ]; then bun_bin="$HOME/.bun/releases/${pin}/bin/bun"; fi
if [ -z "$bun_bin" ]; then
  cand=${shellPath(configured)}
  if [ -x "$cand" ]; then bun_bin="$cand"; else bun_bin="$(command -v bun 2>/dev/null || echo "$HOME/.bun/bin/bun")"; fi
fi
printf '%s\\n%s\\n%s\\n' "$free" "$have" "$bun_bin"`;
};

const WORKER_SCRIPT = String.raw`
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [runDir, baseDir, wallMsText] = process.argv.slice(2);
const wallMs = Number(wallMsText) || 60000;
const SCRUB = new Set(["ANA_HOSTS", "EVAL_RUNNER", "ANA_RUN_HOSTS", "ANA_RUNNER_SPARE_HELD", "CLAUDECODE", "AGENT", "REPL_ID", "GITHUB_ACTIONS"]);
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !SCRUB.has(k)));
const active = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const slotDir = (slot) => join(runDir, "slot-" + String(slot));
const killGroup = (child, sig) => {
  try { process.kill(-child.pid, sig); } catch {}
  try { child.kill(sig); } catch {}
};
const cleanup = () => {
  for (const entry of active.values()) {
    clearTimeout(entry.timer);
    killGroup(entry.child, "SIGKILL");
    if (entry.tmp) rmSync(entry.tmp, { recursive: true, force: true });
  }
  active.clear();
  rmSync(runDir, { recursive: true, force: true });
};
process.on("SIGTERM", () => { cleanup(); process.exit(0); });
process.on("SIGINT", () => { cleanup(); process.exit(0); });
const runOne = async (msg) => {
  const tmp = mkdtempSync(join(tmpdir(), "ana-mut-tmp-"));
  const cwd = slotDir(msg.slot);
  const env = { ...baseEnv, TMPDIR: tmp, ANA_RUNNER_ACTIVE: "1", ANA_CHECK_HOST: "here" };
  const argv = [process.execPath, "test", "--bail", "--max-concurrency=2", "--timeout=" + String(wallMs), ...msg.flags, ...msg.paths];
  const child = Bun.spawn(argv, { cwd, env, detached: true, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  let aborted = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(child, "SIGTERM");
    setTimeout(() => killGroup(child, "SIGKILL"), 2000).unref();
  }, Math.max(1000, (msg.seconds || 60) * 1000));
  const abort = () => {
    aborted = true;
    clearTimeout(timer);
    killGroup(child, "SIGTERM");
    setTimeout(() => killGroup(child, "SIGKILL"), 1500).unref();
  };
  active.set(msg.id, { child, timer, tmp, abort });
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    send({ id: msg.id, exitCode: timedOut || aborted ? null : code, output: err + "\n" + out });
  } catch (e) {
    send({ id: msg.id, exitCode: null, output: String(e) });
  } finally {
    clearTimeout(timer);
    active.delete(msg.id);
    rmSync(tmp, { recursive: true, force: true });
  }
};
send({ ready: true });
let buf = "";
for await (const chunk of process.stdin) {
  buf += Buffer.from(chunk).toString("utf8");
  for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.op === "write") {
      try { writeFileSync(join(slotDir(msg.slot), msg.file), msg.text); send({ id: msg.id, ok: true }); }
      catch (e) { send({ id: msg.id, ok: false, error: String(e) }); }
    } else if (msg.op === "restore") {
      try { copyFileSync(join(baseDir, msg.file), join(slotDir(msg.slot), msg.file)); send({ id: msg.id, ok: true }); }
      catch (e) { send({ id: msg.id, ok: false, error: String(e) }); }
    } else if (msg.op === "abort") {
      const target = active.get(msg.target);
      if (target) target.abort();
    } else if (msg.op === "run") {
      void runOne(msg);
    }
  }
}
cleanup();
`;

const launchScript = (opts: {
  readonly host: Host;
  readonly gitDir: string;
  readonly runDir: string;
  readonly depsDir: string;
  readonly bunBin: string;
  readonly slots: number;
}): string => {
  const { host, gitDir, runDir, depsDir, bunBin, slots } = opts;
  return `set -eu
export PATH="$(dirname ${quoted(bunBin)}):$HOME/.bun/bin:$HOME/.local/bin:$HOME/.local/share/ana-python/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
perf="$(sysctl -n hw.perflevel0.logicalcpu 2>/dev/null || true)"
if [ -n "$perf" ] && [ "$perf" -gt 0 ] 2>/dev/null; then export ANA_TEST_WORKERS="$perf"; fi
git_dir="$HOME/${gitDir}"
run_dir="$HOME/${runDir}"
deps_root="$HOME/${depsDir}"
tree=${shellPath(host.tree)}
rm -rf "$run_dir"
mkdir -p "$run_dir/base" "$deps_root"
git init -q "$run_dir/base"
printf '%s\\n' "$git_dir/.git/objects" >"$run_dir/base/.git/objects/info/alternates"
if [ -f "$git_dir/.git/objects/info/alternates" ]; then cat "$git_dir/.git/objects/info/alternates" >>"$run_dir/base/.git/objects/info/alternates"; fi
commit="$(git -C "$git_dir" rev-parse refs/mutate/base)"
git -C "$run_dir/base" checkout -q --force --detach "$commit"
nm=""
if [ -d "$tree/node_modules" ] && cmp -s "$run_dir/base/package.json" "$tree/package.json" && cmp -s "$run_dir/base/bun.lock" "$tree/bun.lock"; then
  nm="$tree/node_modules"
else
  lh="$(cat "$run_dir/base/package.json" "$run_dir/base/bun.lock" 2>/dev/null | cksum | awk '{print $1 "-" $2}')"
  cache="$deps_root/$lh"
  if [ ! -d "$cache/node_modules" ]; then
    tmpc="$deps_root/.tmp-$$"
    rm -rf "$tmpc"
    mkdir -p "$tmpc"
    cp "$run_dir/base/package.json" "$run_dir/base/bun.lock" "$tmpc/"
    (cd "$tmpc" && ${quoted(bunBin)} install --frozen-lockfile >/dev/null 2>&1)
    mv "$tmpc" "$cache" 2>/dev/null || rm -rf "$tmpc"
  fi
  nm="$cache/node_modules"
fi
ui_nm=""
if [ -f "$run_dir/base/packages/ui/package.json" ] && [ -d "$tree/packages/ui/node_modules" ] && cmp -s "$run_dir/base/packages/ui/bun.lock" "$tree/packages/ui/bun.lock"; then
  ui_nm="$tree/packages/ui/node_modules"
fi
cp_cmd="cp -a"
if [ "$(uname -s)" = "Darwin" ]; then cp_cmd="cp -cRp"; fi
i=0
while [ "$i" -lt ${String(slots)} ]; do
  s="$run_dir/slot-$i"
  $cp_cmd "$run_dir/base" "$s"
  if [ -d "$nm" ]; then ln -s "$nm" "$s/node_modules"; fi
  if [ -n "$ui_nm" ] && [ -d "$s/packages/ui" ]; then ln -s "$ui_nm" "$s/packages/ui/node_modules"; fi
  i=$((i + 1))
done
if [ -d "$nm" ]; then ln -s "$nm" "$run_dir/base/node_modules"; fi
worker="$run_dir/worker.mjs"
printf '%s' ${quoted(WORKER_SCRIPT)} >"$worker"
exec ${quoted(bunBin)} "$worker" "$run_dir" "$run_dir/base" ${String(PER_TEST_WALL_MS)}`;
};

type JsonRec = Readonly<Record<string, JsonValue>>;

function parseWorkerLine(line: string): JsonRec | null {
  try {
    return asRecord(capturedJsonParse(line));
  } catch {
    return null;
  }
}

async function pumpStdout(
  stream: ReadableStream<Uint8Array>,
  onMessage: (parsed: JsonRec) => void,
  onDone: () => void,
): Promise<void> {
  const [reader, dec] = [stream.getReader(), new TextDecoder()];
  let buf = "";
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      buf += dec.decode(part.value, { stream: true });
      for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        const parsed = line === "" ? null : parseWorkerLine(line);
        if (parsed !== null) onMessage(parsed);
      }
    }
  } finally {
    onDone();
  }
}

async function attachWorker(
  host: Host,
  cmd: readonly string[],
): Promise<{ readonly remote: RemoteHost } | { readonly error: string }> {
  const child = capturedSpawn([...cmd], { detached: true, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const pending = new Map<number, (msg: JsonRec | null) => void>();
  let [nextId, dead, settled, errText] = [1, false, false, ""];
  let resolveReady: (ok: boolean) => void = () => {};
  const ready = new Promise<boolean>((done) => {
    resolveReady = done;
  });
  const finishReady = (ok: boolean) => {
    if (settled) return;
    settled = true;
    resolveReady(ok);
  };
  const failAll = () => {
    if (dead) return;
    dead = true;
    finishReady(false);
    for (const done of pending.values()) done(null);
    pending.clear();
  };
  const readErr = (async () => {
    const [reader, dec] = [child.stderr.getReader(), new TextDecoder()];
    for (let p = await reader.read(); !p.done; p = await reader.read()) {
      if (errText.length < 2000) errText += dec.decode(p.value, { stream: true });
    }
  })();
  const readOut = pumpStdout(
    child.stdout,
    (parsed) => {
      if (parsed.ready === true) finishReady(true);
      else if (isNumber(parsed.id)) {
        const waiter = pending.get(parsed.id);
        if (waiter !== undefined) {
          pending.delete(parsed.id);
          waiter(parsed);
        }
      }
    },
    failAll,
  );
  child.exited.then(failAll, failAll);
  const timer = setTimeout(() => {
    if (!settled) {
      killProcessGroup(child, "SIGTERM");
      failAll();
    }
  }, READY_WAIT_MS);
  const ok = await ready;
  clearTimeout(timer);
  if (!ok) {
    killProcessGroup(child, "SIGKILL");
    await Promise.allSettled([readErr, readOut]);
    return { error: `${host.name} worker did not start: ${errText.trim() || "closed"}` };
  }
  const sendLine = (obj: JsonRec): boolean => {
    if (dead) return false;
    try {
      Promise.resolve(child.stdin.write(`${capturedJsonStringify(obj)}\n`)).catch(failAll);
      return true;
    } catch {
      failAll();
      return false;
    }
  };
  const request = (payload: JsonRec, signal?: AbortSignal): Promise<JsonRec | null> => {
    if (dead || signal?.aborted === true) return Promise.resolve(null);
    const id = nextId;
    nextId += 1;
    return new Promise((done) => {
      let abortTimer: ReturnType<typeof setTimeout> | null = null;
      const onAbort = () => {
        if (!pending.has(id)) return;
        sendLine({ id: 0, op: "abort", target: id });
        abortTimer = setTimeout(() => {
          if (pending.delete(id)) done(null);
        }, 2500);
      };
      const finish = (msg: JsonRec | null) => {
        if (abortTimer !== null) clearTimeout(abortTimer);
        signal?.removeEventListener("abort", onAbort);
        done(msg);
      };
      pending.set(id, finish);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (!sendLine({ ...payload, id })) {
        pending.delete(id);
        finish(null);
      }
    });
  };
  return {
    remote: {
      host,
      write: async (slot, file, text) => {
        const res = await request({ op: "write", slot, file, text });
        return res !== null && isBoolean(res.ok) && res.ok;
      },
      restore: async (slot, file) => {
        const res = await request({ op: "restore", slot, file });
        return res !== null && isBoolean(res.ok) && res.ok;
      },
      run: async (slot, paths, flags, seconds, signal) => {
        const res = await request({ op: "run", slot, paths: [...paths], flags: [...flags], seconds }, signal);
        if (signal?.aborted === true) return { said: null, output: "" };
        if (res === null) return { said: "elsewhere", output: "" };
        const output = isString(res.output) ? res.output : "";
        const exitCode = asNumber(res.exitCode);
        if (exitCode === null) return { said: null, output };
        return { said: VERDICT.test(output) ? exitCode !== 0 : null, output };
      },
      close: async () => {
        if (!dead) {
          try {
            await child.stdin.end();
          } catch {
            failAll();
          }
        }
        const killTimer = setTimeout(() => killProcessGroup(child, "SIGKILL"), 3000);
        await Promise.allSettled([child.exited, readOut, readErr]);
        clearTimeout(killTimer);
      },
    },
  };
}

export async function openRemoteHost(req: {
  readonly root: string;
  readonly host: Host;
  readonly slots: number;
  readonly commit: string;
  readonly pin: string;
}): Promise<{ readonly remote: RemoteHost } | { readonly error: string }> {
  const { root, host, slots, commit, pin } = req;
  const tag = ownName();
  const [gitDir, depsDir] = [`${CACHE_DIR}/${tag}/git`, `${CACHE_DIR}/${tag}/deps`];
  const runDir = `${CACHE_DIR}/${tag}/run-${String(runtimeProcess.pid)}-${crypto.randomUUID().slice(0, 8)}`;
  const sshBase = ["ssh", ...sshOptions(host.ssh), host.ssh];
  const setup = await runCaptured(
    [...sshBase, `/bin/bash --norc -c ${quoted(setupScript(host, gitDir, pin))}`],
    { timeout: 25_000 },
  );
  if (setup.exitCode !== 0) {
    return { error: `${host.name} setup failed (exit ${String(setup.exitCode ?? "timeout")})` };
  }
  const [free = "", have = "", bunBin = ""] = setup.stdout.trim().split("\n");
  if (!/^\d+$/u.test(free) || Number(free) < MIN_FREE_KIB) {
    return { error: `${host.name} has insufficient free disk (${free} KiB)` };
  }
  if (bunBin === "") return { error: `${host.name} has no executable bun` };
  if (have !== commit) {
    const push = await gitCaptured(
      root,
      ["push", "--quiet", "--no-verify", "--force", `${host.ssh}:${gitDir}`, `${commit}:refs/mutate/base`],
      { env: { ...runtimeProcess.env, GIT_SSH_COMMAND: sshCommand(host.ssh) }, timeout: 60_000 },
    );
    if (push.exitCode !== 0) {
      return { error: `${host.name} did not take the snapshot: ${push.stderr.trim() || "push failed"}` };
    }
  }
  const cmd = [
    ...sshBase,
    `/bin/bash --norc -c ${quoted(launchScript({ host, gitDir, runDir, depsDir, bunBin, slots }))}`,
  ];
  return attachWorker(host, cmd);
}

export async function applyMutant(worker: WorkerSlot, file: string, text: string): Promise<boolean> {
  if (worker.remoteHost !== undefined && worker.remoteSlot !== undefined) {
    return worker.remoteHost.write(worker.remoteSlot, file, text);
  }
  writeFileSync(join(worker.clone, file), text);
  return true;
}

export async function restoreMutant(worker: WorkerSlot, file: string, original: string): Promise<void> {
  if (worker.remoteHost !== undefined && worker.remoteSlot !== undefined) {
    await worker.remoteHost.restore(worker.remoteSlot, file);
    return;
  }
  writeFileSync(join(worker.clone, file), original);
}

export async function workersFor(
  root: string,
  settings: {
    readonly fleet: boolean;
    readonly jobs: number | undefined;
    readonly local: number | undefined;
    readonly clones: string;
    readonly exclude?: ReadonlySet<string>;
  },
) {
  const { places, here, hostSystem, hostByName, localSystem } = await resolvePlaces(root, settings);
  const listedIgn = gitMaybe(
    root,
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
  );
  const ignored = new Set(["node_modules", "node_modules/", ...(listedIgn ?? "").split("\0")]);
  const gitDir = gitMaybe(root, "rev-parse", "--absolute-git-dir");
  const commit = hostByName.size > 0 && gitDir !== null ? snapshotTree(root) : null;
  const pin = commit === null ? "" : pinnedBun(root);
  let template: string | null = null;
  const workers: WorkerSlot[] = places
    .flatMap((p) => Array.from({ length: p.slots }, () => p))
    .map((place, i) => {
      const away = !here.includes(place);
      const direct = away && commit !== null && place.remote !== undefined && hostByName.has(place.remote);
      const clone = direct ? root : `${settings.clones}.clone-${String(i)}`;
      const sameOs =
        !away ||
        (localSystem !== "" && place.remote !== undefined && hostSystem.get(place.remote) === localSystem);
      if (!direct) {
        rmSync(clone, { recursive: true, force: true });
        if (!away && template !== null) {
          cpSync(template, clone, { recursive: true, verbatimSymlinks: true });
        } else {
          copyClone(root, clone, { ignored, gitDir, away });
          if (!away) template = clone;
        }
      }
      return { place, clone, away, sameOs };
    });
  const needsBase = template !== null || workers.some((w) => w.sameOs);
  let baseClone: string | null = null;
  if (needsBase) {
    baseClone = `${settings.clones}.base`;
    rmSync(baseClone, { recursive: true, force: true });
    if (template !== null) cpSync(template, baseClone, { recursive: true, verbatimSymlinks: true });
    else copyClone(root, baseClone, { ignored, gitDir, away: false });
  }
  const modules = resolve(root, "node_modules");
  if (existsSync(modules)) {
    for (const w of workers) {
      if (!w.away) symlinkSync(modules, join(w.clone, "node_modules"));
    }
    if (baseClone !== null) symlinkSync(modules, join(baseClone, "node_modules"));
  }
  return { places, workers, baseClone, hostByName, commit, pin };
}

export async function verdict(
  worker: WorkerSlot,
  paths: readonly string[],
  seconds: number,
  flags: readonly string[] = [],
  signal?: AbortSignal,
): Promise<RemoteRunResult> {
  if (worker.remoteHost !== undefined && worker.remoteSlot !== undefined) {
    return worker.remoteHost.run(worker.remoteSlot, paths.map(exact), flags, seconds, signal);
  }
  const argv = [
    worker.away ? "bun" : capturedExecPath,
    "test",
    "--bail",
    "--max-concurrency=4",
    `--timeout=${String(PER_TEST_WALL_MS)}`,
    ...flags,
    ...paths.map(exact),
  ];
  const runTmp = worker.away ? null : mkdtempSync(join(tmpdir(), "ana-mutate-tmp-"));
  try {
    const ran = await runCaptured(argv, {
      cwd: worker.clone,
      env: worker.away
        ? {
            ...Bun.env,
            ...placeEnv(worker.place),
            ANA_RUNNER_WALL: String(seconds),
          }
        : cleanLocalTestEnv(runTmp ?? tmpdir()),
      ...keysIf(!worker.away, () => ({ timeout: seconds * 1000 })),
      ...keyIfDefined("signal", signal),
    });
    const output = worker.away ? `${ran.stderr}\n${ran.stdout}` : ran.stderr;
    if (worker.away && NO_VERDICT.has(ran.exitCode ?? 0)) {
      return { said: "elsewhere", output };
    }
    if (ran.exitCode === null) return { said: null, output };
    return { said: VERDICT.test(ran.stdout + ran.stderr) ? ran.exitCode !== 0 : null, output };
  } finally {
    if (runTmp !== null) rmSync(runTmp, { recursive: true, force: true });
  }
}

async function attachRemoteSeats(req: {
  readonly root: string;
  readonly host: Host;
  readonly seats: readonly WorkerSlot[];
  readonly commit: string;
  readonly pin: string;
  readonly openRemotes: RemoteHost[];
}): Promise<string | null> {
  const { root, host, seats, commit, pin, openRemotes } = req;
  const opened = await openRemoteHost({ root, host, slots: seats.length, commit, pin });
  if ("error" in opened) return opened.error;
  openRemotes.push(opened.remote);
  for (const [i, seat] of seats.entries()) {
    seat.remoteHost = opened.remote;
    seat.remoteSlot = i;
  }
  return null;
}

function initPlaceState(away: boolean, sameOs: boolean, sharedBase: PlaceState | null): PlaceState {
  if (!away && sharedBase !== null) return sharedBase;
  if (sameOs && sharedBase !== null) {
    return {
      times: sharedBase.times,
      coverage: sharedBase.coverage,
      pending: sharedBase.pending,
      baseWorker: sharedBase.baseWorker,
      unavailable: null,
    };
  }
  return {
    times: new Map<string, number | null>(),
    coverage: new Map<string, SuiteCov>(),
    pending: new Map<string, Promise<void>>(),
    baseWorker: null,
    unavailable: null,
  };
}

async function seedPlaceBaseline(req: {
  readonly away: boolean;
  readonly sameOs: boolean;
  readonly lazy: boolean;
  readonly sharedBase: PlaceState | null;
  readonly state: PlaceState;
  readonly seed: readonly SuiteEntry[];
  readonly remainingSeed: readonly SuiteEntry[];
  readonly all: readonly SuiteEntry[];
  readonly seedSeats: readonly WorkerSlot[];
  readonly suitesSize: number;
  readonly seconds: number;
  readonly meta: {
    readonly timings: ReadonlyMap<string, number>;
    readonly spawners: ReadonlySet<string>;
    readonly sharedCov: Map<string, SuiteCov>;
    readonly sharedTimes: Map<string, number | null>;
  };
}): Promise<string[]> {
  const { away, sameOs, lazy, sharedBase, state, seed, remainingSeed, all, seedSeats, meta } = req;
  const runOpts = {
    seconds: req.seconds,
    spawners: meta.spawners,
    canRetry: req.suitesSize > 1,
    runVerdict: verdict,
    ...(!away ? { sharedCov: meta.sharedCov, sharedTimes: meta.sharedTimes } : {}),
  };
  const targetState: PlaceState =
    away && sameOs && sharedBase !== null
      ? { ...initPlaceState(true, false, null), baseWorker: sharedBase.baseWorker }
      : state;
  const { failed } =
    remainingSeed.length === 0
      ? { failed: [] }
      : await runBaselineItems(
          seedSeats,
          baselineItems({
            entries: remainingSeed,
            clone: seedSeats[0]?.clone ?? "",
            away,
            timings: meta.timings,
            spawners: meta.spawners,
            forceSingle: !away && lazy,
          }),
          targetState,
          runOpts,
        );
  if (targetState !== state) {
    state.unavailable = targetState.unavailable;
    for (const [k, v] of targetState.times) if (!state.times.has(k)) state.times.set(k, v);
  }
  const baseSeat = state.baseWorker;
  if (lazy && !away && state.unavailable === null && failed.length === seed.length && baseSeat !== null) {
    const rest = all.filter(([n]) => !state.times.has(n));
    const retry = await runBaselineItems(
      seedSeats,
      baselineItems({
        entries: rest,
        clone: baseSeat.clone,
        away: false,
        timings: meta.timings,
        spawners: meta.spawners,
        forceSingle: false,
      }),
      state,
      runOpts,
    );
    failed.push(...retry.failed);
  }
  return failed;
}

export async function qualifyPlace(req: {
  readonly root: string;
  readonly place: Place;
  readonly placeSeats: readonly WorkerSlot[];
  readonly sharedBase: PlaceState | null;
  readonly localSlots: number;
  readonly primaryRemote: boolean;
  readonly suites: ReadonlyMap<string, readonly string[]>;
  readonly settings: { readonly stopAtKill: boolean; readonly seconds: number };
  readonly meta: {
    readonly timings: ReadonlyMap<string, number>;
    readonly spawners: ReadonlySet<string>;
    readonly sharedCov: Map<string, SuiteCov>;
    readonly sharedTimes: Map<string, number | null>;
    readonly probeCtx: ProbeContext | null;
  };
  readonly states: Map<Place, PlaceState>;
  readonly hostByName: ReadonlyMap<string, Host>;
  readonly commit: string | null;
  readonly pin: string;
  readonly openRemotes: RemoteHost[];
  readonly bgTasks: Promise<void>[];
  readonly bgSignal?: AbortSignal | undefined;
}): Promise<string | null> {
  const { root, place, placeSeats, sharedBase, localSlots, suites, settings, meta, states } = req;
  const [away, sameOs] = [placeSeats[0]?.away === true, placeSeats[0]?.sameOs === true];
  const liveHost = place.remote === undefined ? undefined : req.hostByName.get(place.remote);
  if (away && liveHost !== undefined && req.commit !== null) {
    const err = await attachRemoteSeats({
      root,
      host: liveHost,
      seats: placeSeats,
      commit: req.commit,
      pin: req.pin,
      openRemotes: req.openRemotes,
    });
    if (err !== null) return err;
  }
  const state = initPlaceState(away, sameOs, sharedBase);
  states.set(place, state);
  const all = [...suites.entries()];
  const lazy = settings.stopAtKill && suites.size > 4 && state.baseWorker !== null;
  const seed = lazy
    ? away && (localSlots > 0 || !req.primaryRemote)
      ? fastestEntry(all, meta.timings)
      : seedEntries(all, meta.timings, meta.spawners, Math.min(6, Math.max(4, placeSeats.length)))
    : all;
  const baseSeat = state.baseWorker;
  const seedSeats =
    !away && baseSeat !== null ? Array.from({ length: placeSeats.length }, () => baseSeat) : placeSeats;
  const remainingSeed =
    !away && meta.probeCtx !== null
      ? await probeLocalSeed({
          probeCtx: meta.probeCtx,
          seed,
          all,
          lazy,
          seats: placeSeats.length,
          seconds: settings.seconds,
          timings: meta.timings,
          times: state.times,
          sharedTimes: meta.sharedTimes,
          bgTasks: req.bgTasks,
          bgSignal: req.bgSignal,
        })
      : [...seed];
  const failed = await seedPlaceBaseline({
    away,
    sameOs,
    lazy,
    sharedBase,
    state,
    seed,
    remainingSeed,
    all,
    seedSeats,
    suitesSize: suites.size,
    seconds: settings.seconds,
    meta,
  });
  if (state.unavailable !== null) return state.unavailable;
  if (failed.length === (lazy && away ? seed.length : suites.size)) return failed[0] ?? null;
  for (const why of failed) console.error(`${why}; ${place.remote ?? "here"} skips it`);
  return null;
}
