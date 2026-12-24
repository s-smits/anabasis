import { existsSync, mkdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { gitMaybe } from "#src/meta/git.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString, keyIfDefined } from "#src/meta/json-shape.ts";
import { basename, join } from "#src/meta/path.ts";
import { capturedSpawn, errorMessage } from "#src/meta/process.ts";
import { killProcessGroup, runCaptured, sshOptions } from "#src/meta/subprocess.ts";
import {
  type Bench,
  benchesForRoot,
  checkHost,
  type Host,
  hostsFor,
  remoteHostsFor,
  snapshotTree,
} from "#tools/runs/host-config.ts";
import {
  armHolds,
  busyCount,
  prepareSlot,
  queueOf,
  Refusal,
  releaseSlot,
  type Slot,
  takeSlot,
  taskOn,
} from "#tools/runtime/router/slot.ts";
import { barredFrom, boxable, hostKind, type HostKind, hostKindOf } from "./box.ts";
import type { Entered, TestNames } from "./entered.ts";
import type { Result, Yields } from "./shared.ts";
import { TYPES } from "./types.ts";

type Timings = Readonly<Record<string, number>>;

export interface FleetJob {
  readonly file: string;
  readonly out: string;
  readonly suites: Readonly<Record<string, readonly string[]>>;
  readonly entered?: Entered;
  readonly names?: TestNames | undefined;
  readonly tries?: number;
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
  readonly passedOn: Set<string>;
  readonly name: string;
  readonly host: Host;
  readonly workers: number;
  readonly is: HostKind;
}

interface LocalWorker {
  readonly kind: "local";
  readonly name: "here";
  readonly workers: number;
}

type Worker = LocalWorker | RemoteWorker;

const kindOf = (worker: Worker): HostKind => (worker.kind === "local" ? hostKind() : worker.is);
const isBoxed = (worker: Worker): boolean => kindOf(worker) === "box";

const ANSWER_MS = 25_000;
const HERE = "here";
const RESULT_PREFIX = "@RESULT ";
const BASELINE_FAIL_PREFIX = "@BASELINE_FAIL ";
export const UNMUTATED_FAILURE = "did not pass unmutated";
const DONE_PREFIX = "@DONE";
const DONE_LINE = /^@DONE (\d+) (\d+)$/u;

const NONE: ReadonlySet<string> = new Set();

const manifestOf = (root: string): string => {
  const path = join(root, "package.json");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};

const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";

const TURN_MS = 1500;
const FAULT_LINES = 4;
// SAFETY: a host whose input ends stops its tests and cleans its folder itself; a slot freed before that is given to a check that then shares the folder.
const WIND_DOWN_MS = 10_000;

export const mutantsAtOnce = (cores: number): number => Math.min(4, Math.max(1, Math.floor(cores / 2)));

function takeFreeSlot({ host }: RemoteWorker): Slot | null {
  const { folder, count } = queueOf(host);
  mkdirSync(folder, { recursive: true });
  const slot = takeSlot(folder, count);
  // SAFETY: a batch can hold its slot for minutes, so on a host with two or more a run gives the last free one back.
  if (slot === null || count === 1 || busyCount(folder, count) < count) return slot;
  releaseSlot(slot);
  return null;
}

async function joinFleet(host: Host, benches: readonly Bench[]): Promise<RemoteWorker | string> {
  if (await armHolds(host, benches, "no mutant goes there", ANSWER_MS)) return "a benchmark holds it";
  const { exitCode, stdout, stderr } = await runCaptured(
    [
      "ssh",
      ...sshOptions(host.ssh),
      host.ssh,
      "if [ `uname` != Linux ]; then echo mac; elif command -v bwrap >/dev/null; then echo box; else echo bare; fi; getconf _NPROCESSORS_ONLN",
    ],
    { timeout: ANSWER_MS },
  );
  const [said, cores] = stdout.trim().split("\n");
  const is = hostKindOf(said);
  if (exitCode !== 0 || is === undefined) return `no answer: ${firstLine(stderr)}`;
  return {
    kind: "remote",
    passedOn: new Set(),
    name: host.name,
    host,
    workers: mutantsAtOnce(Number(cores)),
    is,
  };
}

export function takeFleetBatch<J extends FleetJob>(
  queue: FleetTask<J>[],
  worker: { readonly name: string; readonly workers: number },
  totalWorkers: number,
  ineligible: ReadonlySet<string>,
): FleetTask<J>[] {
  const canTake = (item: FleetTask<J>): boolean => !ineligible.has(`${worker.name}\0${item.job.file}`);
  const firstIdx = queue.findIndex(canTake);
  if (firstIdx === -1) return [];
  const share = Math.ceil((queue.length * worker.workers) / (totalWorkers * 2));
  const cap = Math.max(worker.workers, Math.min(worker.workers * 24, share));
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
  if (result.killed[TYPES] === true) return true;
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

function batchInput<J extends FleetJob>(
  commit: string,
  batch: readonly FleetTask<J>[],
  yields: Yields,
  timings: Timings,
) {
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
    commit,
    watchStdin: true,
    timings,
    yields: [...yields].filter(([key, { kills }]) => kills > 0 && byFile.has(key.split("\0", 1)[0] ?? "")),
    names: batch.find(({ job }) => job.names !== undefined)?.job.names,
    jobs: [...byFile.values()].map(({ job, mutants }) => ({
      file: job.file,
      suites: job.suites,
      ...keyIfDefined("entered", job.entered),
      ...keyIfDefined("tries", job.tries),
      ids: [...mutants.keys()],
    })),
  })}\n`;
  return { byFile, payload };
}

async function runRemoteBatch<J extends FleetJob>(req: {
  readonly worker: RemoteWorker;
  readonly slot: Slot;
  readonly tree: { readonly root: string; readonly pin: string; readonly commit: string };
  readonly batch: readonly FleetTask<J>[];
  readonly stopAtKill: boolean;
  readonly seconds: number;
  readonly deadline: number;
  readonly yields: Yields;
  readonly timings: Timings;
  readonly signal: AbortSignal;
  readonly recordResult: (job: J, result: Result) => void;
}) {
  const { worker, slot, tree, batch, stopAtKill, seconds, deadline, yields, signal, recordResult } = req;
  const dir = await prepareSlot(worker.host, slot, tree, () => tree.commit);
  if (signal.aborted) return { completed: NONE, baselineFailed: NONE, ok: false };
  const { byFile, payload } = batchInput(tree.commit, batch, yields, req.timings);
  const side = `../${basename(dir)}.mutate`;
  const flags = `--batch-stdin --stream --local ${String(worker.workers)} --timeout ${String(seconds)}`;
  const words = [
    `.claude/skills/test-code-alignment/scripts/mutate.ts run . ${flags}`.split(" "),
    ["--clones", `${side}/clones`, "--health-cache", `${side}/health.json`],
    stopAtKill ? ["--stop-at-kill"] : [],
    Number.isFinite(deadline) ? ["--until", new Date(deadline).toISOString()] : [],
  ].flat();
  const wall = Number.isFinite(deadline)
    ? Math.ceil(Math.max(1000, deadline - Date.now()) / 1000) + 60
    : 86_400;
  const { ssh } = worker.host;
  const child = capturedSpawn(["ssh", ...sshOptions(ssh), ssh, taskOn(dir, tree.pin, wall, words)], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  let windDown: ReturnType<typeof setTimeout> | undefined;
  const stopChild = () => {
    Promise.resolve(child.stdin.end()).catch(() => undefined);
    windDown ??= setTimeout(() => killProcessGroup(child, "SIGKILL"), WIND_DOWN_MS);
  };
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
    const [warnings = [], rest = []] = [true, false].map((warns) =>
      errText.split("\n").filter((line) => line.includes(UNMUTATED_FAILURE) === warns),
    );
    for (const line of warnings.filter((one) => !worker.passedOn.has(one))) {
      worker.passedOn.add(line);
      console.error(`${worker.name}: ${line}`);
    }
    const fault = rest.filter((line) => line.trim() !== "").slice(-FAULT_LINES);
    if (!sawDone || completed.size === 0) for (const line of fault) console.error(`${worker.name}: ${line}`);
    if (streamState.protocolError === true || (sawDone && !countsOk)) {
      return { completed: new Set<string>(), baselineFailed: new Set<string>(), ok: false };
    }
    for (const { job, result } of pending) recordResult(job, result);
    return { completed, baselineFailed, ok: sawDone && code === 0 };
  } finally {
    signal.removeEventListener("abort", stopChild);
    if (timer !== null) clearTimeout(timer);
    clearTimeout(windDown);
    await Promise.resolve(child.stdin.end()).catch(() => undefined);
    killProcessGroup(child, "SIGKILL");
  }
}

async function fleetWorkers(
  root: string,
  localWorkers: number,
  deadline: number,
  exclude: ReadonlySet<string> | undefined,
): Promise<Worker[]> {
  const workers: Worker[] = localWorkers > 0 ? [{ kind: "local", name: "here", workers: localWorkers }] : [];
  const peers =
    (checkHost()?.trim() ?? "") === HERE
      ? []
      : [...hostsFor(root), ...(boxable(root) ? remoteHostsFor(root) : [])];
  const candidates =
    Date.now() < deadline && gitMaybe(root, "rev-parse", "--git-dir") !== null
      ? peers.filter((host) => exclude?.has(host.name) !== true && exclude?.has(host.ssh) !== true)
      : [];
  if (candidates.length > 0) {
    const benches = benchesForRoot(root);
    const ready = await Promise.all(candidates.map((host) => joinFleet(host, benches)));
    for (const [at, remote] of ready.entries()) {
      if (isString(remote)) console.error(`${candidates[at]?.name ?? ""} sits out: ${remote}`);
      else workers.push(remote);
    }
  }
  if (workers.length === 0) {
    throw new Error("no mutation workers available (all hosts unavailable or excluded)");
  }
  console.error(
    `mutants run on ${workers.map((w) => `${w.name} (${String(w.workers)}${isBoxed(w) ? ", boxed" : ""})`).join(", ")} at once`,
  );
  return workers;
}

async function runBatch<J extends FleetJob>(
  req: Pick<
    FleetRequest<J>,
    "stopAtKill" | "seconds" | "deadline" | "yields" | "timings" | "signal" | "recordResult" | "runLocal"
  >,
  given: {
    readonly worker: Worker;
    readonly slot: Slot | null;
    readonly tree: Parameters<typeof runRemoteBatch<J>>[0]["tree"];
    readonly batch: readonly FleetTask<J>[];
  },
) {
  const { worker, slot, tree, batch } = given;
  if (worker.kind === "local") {
    const { completed, baselineFailed, timedOut } = await req.runLocal(batch);
    const idle = completed.size === 0 && baselineFailed.size === 0 && !timedOut;
    if (idle) console.error(`${worker.name} made no progress on batch, so takes no more mutants`);
    return { completed, baselineFailed, leaves: idle || timedOut };
  }
  if (slot === null) throw new Error(`${worker.name}: a batch without a slot`);
  try {
    const { completed, baselineFailed, ok } = await runRemoteBatch({ ...req, worker, slot, tree, batch });
    const leaves = !ok && completed.size === 0;
    if (leaves) console.error(`${worker.name} gave no verdict, so takes no more mutants`);
    return { completed, baselineFailed, leaves };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(`${worker.name}: ${error.message}, so takes no more mutants`);
    return { completed: NONE, baselineFailed: NONE, leaves: true };
  } finally {
    releaseSlot(slot);
  }
}

interface FleetRequest<J extends FleetJob> {
  readonly root: string;
  readonly tasks: readonly FleetTask<J>[];
  readonly localWorkers: number;
  readonly guarded: ReadonlySet<string>;
  readonly stopAtKill: boolean;
  readonly seconds: number;
  readonly deadline: number;
  readonly exclude?: ReadonlySet<string> | undefined;
  readonly yields: Yields;
  readonly timings: Timings;
  readonly signal: AbortSignal;
  readonly runLocal: (batch: readonly FleetTask<J>[]) => Promise<LocalBatchOutcome>;
  readonly recordResult: (job: J, result: Result) => void;
}

export async function runFleetMutants<J extends FleetJob>(
  req: FleetRequest<J>,
): Promise<{ readonly read: number; readonly unrun: number }> {
  const { root, tasks, guarded, deadline, signal } = req;
  const workers = await fleetWorkers(root, req.localWorkers, deadline, req.exclude);
  const tree = {
    root,
    pin: /"packageManager"\s*:\s*"bun@(?<pin>[^"+]+)/u.exec(manifestOf(root))?.groups?.pin ?? "",
    commit: workers.some(({ kind }) => kind === "remote") ? snapshotTree(root, "mutate snapshot") : "",
  };
  const expected = new Set(tasks.map((task) => task.mutant.id));
  const doneIds = new Set<string>();
  const queue = [...tasks];
  const live = new Set<Worker>(workers);
  const boxedFiles = tasks.flatMap(({ job }) => (guarded.has(job.file) ? [job.file] : []));
  const ineligible = new Set(
    workers.flatMap((w) =>
      tasks.flatMap(({ job: { file } }) =>
        barredFrom(kindOf(w), file, guarded) === null ? [] : [`${w.name}\0${file}`],
      ),
    ),
  );
  if (boxedFiles.length > 0 && !workers.some(isBoxed)) {
    console.error(
      `${String(boxedFiles.length)} mutants stay unrun: they may run only in a box, and no box takes part`,
    );
  }
  const waiters: (() => void)[] = [];
  const wake = () => {
    while (waiters.length > 0) waiters.pop()?.();
  };
  let inFlight = 0;
  const settled = await Promise.allSettled(
    workers.map(async (worker) => {
      while (Date.now() < deadline && live.has(worker) && !signal.aborted) {
        const wanted =
          worker.kind === "remote" && queue.some(({ job }) => !ineligible.has(`${worker.name}\0${job.file}`));
        const slot = wanted ? takeFreeSlot(worker) : null;
        if (wanted && slot === null) {
          await Bun.sleep(TURN_MS);
          continue;
        }
        const totalW = [...live].reduce((sum, w) => sum + w.workers, 0);
        const batch = takeFleetBatch(queue, worker, totalW, ineligible);
        if (batch.length === 0) {
          if (slot !== null) releaseSlot(slot);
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
        try {
          const { completed, baselineFailed, leaves } = await runBatch(req, { worker, slot, tree, batch });
          if (leaves) live.delete(worker);
          for (const id of completed) if (expected.has(id)) doneIds.add(id);
          for (const file of baselineFailed) ineligible.add(`${worker.name}\0${file}`);
          const remaining = batch.filter((item) => !completed.has(item.mutant.id));
          if (remaining.length > 0 && Date.now() < deadline) queue.unshift(...remaining);
        } finally {
          inFlight -= 1;
          wake();
        }
        // SAFETY: a check that waits for a slot looks every second, so it goes before the next batch.
        if (worker.kind === "remote") await Bun.sleep(TURN_MS);
      }
      wake();
    }),
  );
  const failed = settled.find((one): one is PromiseRejectedResult => one.status === "rejected");
  if (failed !== undefined) throw failed.reason;
  return { read: doneIds.size, unrun: Math.max(0, expected.size - doneIds.size) };
}
