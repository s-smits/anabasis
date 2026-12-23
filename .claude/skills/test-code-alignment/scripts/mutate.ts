#!/usr/bin/env bun
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import {
  appendFileSync,
  containsPath,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe } from "#src/meta/git.ts";
import { hold, release } from "#src/meta/subprocess.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import { isString, keyIfDefined, keysIf } from "#src/meta/json-shape.ts";
import { availableParallelism, tmpdir } from "#src/meta/os.ts";
import { errorMessage, runtimeProcess } from "#src/meta/process.ts";
import { dirname, join, resolve } from "#src/meta/path.ts";
import { boxOnly, inBox } from "./box.ts";
import { collectMutantTasks, mutantIds } from "./faults.ts";
import {
  type Entered,
  type FleetJob,
  isCompleteResult,
  type LocalBatchOutcome,
  mutantsAtOnce,
  runFleetMutants,
} from "./fleet.ts";
import { report } from "./report.ts";
import {
  type BaselineStore,
  loadBaselineStore,
  mutationScratch,
  prepareClones,
  readBatchStdin,
  resetOwnedClone,
  runBunTest,
  runOrderedSuites,
  saveBaselineStore,
} from "./local-runner.ts";
import { suiteSelector, suitesOf } from "./reach.ts";
import {
  changedLines,
  indexActiveSuites,
  learn,
  linesOf,
  normRel,
  orderSuitesForMutant,
  parseLcov,
  type Result,
  resultsOf,
  spawnerGatesFor,
  verdictOf,
  type Yields,
} from "./shared.ts";

export interface Job extends FleetJob {
  readonly ids?: ReadonlySet<string>;
}
interface Settings {
  readonly fleet?: boolean | undefined;
  readonly exclude?: ReadonlySet<string> | undefined;
  readonly jobs?: number | undefined;
  readonly local?: number | undefined;
  readonly stopAtKill: boolean;
  readonly seconds: number;
  readonly deadline: number;
  readonly clones: string;
  readonly temporaryClones?: boolean;
  readonly baselineCache?: string | undefined;
  readonly reuseCommit?: string | undefined;
  readonly stream?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly seen?: readonly Result[];
  readonly yields?: Yields;
}
interface LocalContext {
  readonly realRoot: string;
  readonly clones: readonly string[];
  readonly maxConcurrency: number;
  readonly staticReach: ReadonlyMap<string, ReadonlySet<string>>;
  readonly spawners: ReadonlySet<string>;
  readonly gates: ReadonlyMap<string, readonly unknown[]>;
  readonly originals: Map<string, string>;
  readonly yields: Yields;
  readonly baselines: BaselineStore;
  readonly inflight: Map<string, Promise<void>>;
  // SAFETY: a suite in here was not run unmutated, so its failure counts only once that run passes.
  readonly presumed: Set<string>;
}

const [SEED_SUITES, WAVE_SUITES] = [2, 6];
const TURN_MS = 5 * 60_000;

const stopped = ({ deadline, signal }: Settings): boolean =>
  Date.now() >= deadline || signal?.aborted === true;

function provenFirst({ yields }: LocalContext, { file, suites }: Job) {
  const kills = (name: string) => yields.get(`${file}\0${name}`)?.kills ?? 0;
  return Object.entries(suites).toSorted(([a], [b]) => kills(b) - kills(a));
}

function safeNorm(root: string, file: string, realRoot: string): string {
  const norm = normRel(root, file, realRoot);
  if (norm.startsWith("..") || !containsPath(resolve(realRoot, norm), realRoot)) {
    throw new Error(`mutant file escapes worktree: ${file}`);
  }
  return norm;
}

async function runBaselineGroup(
  ctx: LocalContext,
  clone: string,
  group: readonly (readonly [string, readonly string[]])[],
  withCov: boolean,
  settings: Settings,
): Promise<void> {
  if (group.length === 0 || stopped(settings)) return;
  const solo = group.length === 1;
  const coverage = withCov ? await mutationScratch("lcov") : null;
  const covDir = coverage?.path ?? null;
  const t0 = Date.now();
  try {
    const { said } = await runBunTest(
      clone,
      group,
      { ...settings, maxConcurrency: ctx.maxConcurrency },
      covDir,
    );
    if (said === false) {
      const perSuite = Math.max(1, Math.ceil((Date.now() - t0) / group.length));
      const info = covDir === null ? "" : join(covDir, "lcov.info");
      const parsed = info !== "" && existsSync(info) ? parseLcov(clone, [readFileSync(info, "utf8")]) : null;
      const covForSuite =
        parsed === null || solo
          ? parsed
          : new Map(
              [...parsed].map(([file, cov]) => [
                file,
                {
                  lines: new Map([...cov.lines].filter(([, hits]) => hits === 0)),
                  anyHit: false,
                  allHit: false,
                },
              ]),
            );
      for (const [name] of group) {
        ctx.baselines.times.set(name, perSuite);
        if (covForSuite !== null) ctx.baselines.lcov.set(name, covForSuite);
      }
      return;
    }
    if (solo && group[0] !== undefined) {
      ctx.baselines.failed.set(group[0][0], said === true ? "failed" : "no verdict");
      return;
    }
  } finally {
    await coverage?.release();
  }
  for (const entry of group) await runBaselineGroup(ctx, clone, [entry], withCov, settings);
}

async function baselineWave(
  ctx: LocalContext,
  clone: string,
  wave: readonly (readonly [string, readonly string[]])[],
  settings: Settings,
  spawned: "measured" | "presumed" = "measured",
): Promise<void> {
  const waiting: Promise<void>[] = [];
  const fresh: (readonly [string, readonly string[]])[] = [];
  for (const entry of wave) {
    const [name, paths] = entry;
    if (ctx.baselines.times.has(name) || ctx.baselines.failed.has(name)) continue;
    const active = ctx.inflight.get(name);
    if (active !== undefined) waiting.push(active);
    else if (!paths.every((p) => existsSync(join(clone, p)))) ctx.baselines.failed.set(name, "no verdict");
    else if (spawned === "presumed" && ctx.spawners.has(name)) {
      ctx.presumed.add(name);
    } else fresh.push(entry);
  }
  if (fresh.length > 0) {
    const work = (async () => {
      try {
        for (const withCov of [true, false]) {
          const group = fresh.filter(([name]) => ctx.spawners.has(name) !== withCov);
          await runBaselineGroup(ctx, clone, group, withCov, settings);
        }
      } finally {
        for (const [name] of fresh) ctx.inflight.delete(name);
      }
    })();
    for (const [name] of fresh) ctx.inflight.set(name, work);
    waiting.push(work);
  }
  await Promise.all(waiting);
}

async function ensureBaselines(
  ctx: LocalContext,
  suites: ReadonlyMap<string, readonly string[]>,
  settings: Settings,
): Promise<void> {
  const missing = [...suites].filter(
    ([name]) => !ctx.baselines.times.has(name) && !ctx.baselines.failed.has(name),
  );
  if (missing.length === 0) return;
  const queue = missing.values();
  const settled = await Promise.allSettled(
    ctx.clones.map(async (clone) => {
      for (const entry of queue) {
        if (stopped(settings)) return;
        await baselineWave(ctx, clone, [entry], settings);
      }
    }),
  );
  saveBaselineStore(ctx.baselines);
  const failed = settled.find((one): one is PromiseRejectedResult => one.status === "rejected");
  if (failed !== undefined) throw failed.reason;
}

function suitePlanOf(
  entries: readonly (readonly [string, readonly string[]])[],
  norm: string,
  mutant: { readonly line: number; readonly fnOnly: boolean },
  ctx: LocalContext,
  killed: Record<string, boolean | null>,
) {
  const runnable: (readonly [string, readonly string[]])[] = [];
  for (const [name, paths] of entries) {
    if (ctx.baselines.failed.has(name)) {
      killed[name] = null;
      continue;
    }
    if (!ctx.baselines.times.has(name) && !ctx.presumed.has(name)) continue;
    const cov =
      !ctx.spawners.has(name) &&
      ctx.staticReach.get(name)?.has(norm) === true &&
      (ctx.gates.get(norm)?.length ?? 0) === 0
        ? ctx.baselines.lcov.get(name)?.get(norm)
        : undefined;
    if (cov?.lines.get(mutant.line) === 0) killed[name] = false;
    else runnable.push([name, paths]);
  }
  return runnable;
}

function classifyBaselines(
  activeJobs: ReadonlySet<Job>,
  baselines: BaselineStore,
  isolateFail: boolean,
  stream: boolean,
): Set<string> {
  const failedFiles = new Set<string>();
  for (const job of activeJobs) {
    const names = Object.keys(job.suites);
    if (!names.some((name) => baselines.times.has(name))) {
      const first = names[0] ?? "unnamed";
      const reason = baselines.failed.get(first) ?? "no verdict";
      if (!isolateFail) throw new Error(`baseline suite "${first}" did not pass unmutated (${reason})`);
      failedFiles.add(job.file);
      if (stream) console.log(`@BASELINE_FAIL ${job.file}\t${first}:${reason}`);
      continue;
    }
    for (const name of names) {
      const reason = baselines.failed.get(name);
      if (reason !== undefined && !baselines.warned.has(name)) {
        baselines.warned.add(name);
        console.error(`baseline suite "${name}" did not pass unmutated (${reason}); here skips it`);
      }
    }
  }
  return failedFiles;
}

function createLocalContext(
  root: string,
  realRoot: string,
  allTasks: ReturnType<typeof collectMutantTasks<Job>>,
  workers: number,
  settings: Settings & { readonly yields: Yields },
): LocalContext {
  const allSuites = new Map<string, readonly string[]>();
  for (const job of new Set(allTasks.map((task) => task.job))) {
    for (const [name, paths] of Object.entries(job.suites)) {
      const existing = allSuites.get(name);
      if (existing !== undefined && existing.join("\0") !== paths.join("\0")) {
        throw new Error(`conflicting suite definition for "${name}"`);
      }
      if (existing === undefined) allSuites.set(name, paths);
    }
  }
  const { staticReach, spawners } = indexActiveSuites(root, realRoot, allSuites);
  const mutantFiles = [...new Set(allTasks.map(({ mutant }) => safeNorm(root, mutant.file, realRoot)))];
  const gates = spawnerGatesFor(realRoot, mutantFiles);
  const clones = prepareClones(
    root,
    settings.clones,
    Math.min(allTasks.length, workers),
    settings.reuseCommit,
  );
  return {
    realRoot,
    clones,
    maxConcurrency: clones.length > 1 ? 2 : 4,
    staticReach,
    spawners,
    gates,
    originals: new Map(),
    yields: settings.yields,
    baselines: loadBaselineStore(settings.reuseCommit, settings.baselineCache, allSuites),
    inflight: new Map(),
    presumed: new Set(),
  };
}

async function seedJobBaselines(
  ctx: LocalContext,
  activeJobs: ReadonlySet<Job>,
  settings: Settings,
): Promise<void> {
  const initial = new Map<string, readonly string[]>();
  for (const job of activeJobs) {
    const entries = provenFirst(ctx, job);
    const pick = settings.stopAtKill ? entries.slice(0, SEED_SUITES) : entries;
    for (const [name, paths] of pick) if (!initial.has(name)) initial.set(name, paths);
  }
  await ensureBaselines(ctx, initial, settings);
  if (!settings.stopAtKill || stopped(settings)) return;
  const fallback = new Map<string, readonly string[]>();
  for (const { suites } of activeJobs) {
    const names = Object.keys(suites);
    if (!names.some((name) => ctx.baselines.times.has(name))) {
      for (const [name, paths] of Object.entries(suites)) if (!fallback.has(name)) fallback.set(name, paths);
    }
  }
  if (fallback.size > 0) await ensureBaselines(ctx, fallback, settings);
}

function restoreCloneTarget(
  clone: string,
  realClone: string,
  targetPath: string,
  original: string,
  file: string,
): void {
  let safe: boolean;
  try {
    safe =
      lstatSync(clone, { throwIfNoEntry: false })?.isDirectory() === true &&
      realpathSync(clone) === realClone &&
      containsPath(realpathSync(dirname(targetPath)), realClone);
  } catch {
    safe = false;
  }
  if (!safe) {
    if (lstatSync(clone, { throwIfNoEntry: false }) !== undefined) {
      renameSync(clone, `${clone}.broken-${crypto.randomUUID().slice(0, 8)}`);
    }
    throw new Error(`clone topology changed during mutation: ${file}`);
  }
  const targetSt = lstatSync(targetPath, { throwIfNoEntry: false });
  if (targetSt !== undefined && !targetSt.isFile()) rmSync(targetPath, { recursive: true, force: true });
  writeFileSync(targetPath, original);
  if (existsSync(join(clone, ".git")) && (gitMaybe(clone, "status", "--porcelain") ?? "") !== "") {
    resetOwnedClone(clone);
  }
}

async function runMutantOnClone(req: {
  readonly clone: string;
  readonly ctx: LocalContext;
  readonly job: Job;
  readonly norm: string;
  readonly mutant: ReturnType<typeof collectMutantTasks<Job>>[number]["mutant"];
  readonly original: string;
  readonly settings: Settings;
}): Promise<{ readonly killed: Record<string, boolean | null>; readonly hitDeadline: boolean }> {
  const { clone, ctx, norm, mutant, original, settings } = req;
  const who = req.job.entered?.[mutant.fn];
  const allEntries = Object.entries(req.job.suites).filter(([name]) => who?.includes(name) !== false);
  const job = { ...req.job, suites: Object.fromEntries(allEntries) };
  const targetPath = join(clone, norm);
  const realClone = realpathSync(clone);
  const inClone = () => existsSync(targetPath) && containsPath(realpathSync(targetPath), realClone);
  const writeSafe = (content: string) => {
    if (!inClone()) throw new Error(`mutant target escapes clone: ${mutant.file}`);
    writeFileSync(targetPath, content);
  };
  const mutated = original.slice(0, mutant.start) + mutant.text + original.slice(mutant.end);
  const killed: Record<string, boolean | null> = Object.fromEntries(
    Object.keys(req.job.suites).map((name) => [name, name in job.suites ? null : false]),
  );
  const tested = new Set<string>();
  const passesUnmutated = async (entry: readonly [string, readonly string[]]) => {
    if (!ctx.baselines.times.has(entry[0])) {
      writeSafe(original);
      await baselineWave(ctx, clone, [entry], settings);
      saveBaselineStore(ctx.baselines);
      writeSafe(mutated);
    }
    return ctx.baselines.times.has(entry[0]);
  };
  const runWave = async (entries: readonly (readonly [string, readonly string[]])[], soloHead: number) => {
    const runnable = suitePlanOf(entries, norm, mutant, ctx, killed);
    const ordered = orderSuitesForMutant({
      entries: runnable,
      times: ctx.baselines.times,
      yields: ctx.yields,
      file: mutant.file,
      fn: mutant.fn,
      stopAtKill: settings.stopAtKill,
    });
    if (ordered.length === 0) return false;
    return await runOrderedSuites({
      clone,
      ordered,
      killed,
      times: ctx.baselines.times,
      maxConcurrency: ctx.maxConcurrency,
      stopAtKill: settings.stopAtKill,
      seconds: settings.seconds,
      deadline: settings.deadline,
      signal: settings.signal,
      soloHead,
      waveSize: WAVE_SUITES,
      passesUnmutated,
    });
  };
  writeSafe(mutated);
  try {
    const initial = allEntries.filter(
      ([name]) => ctx.baselines.times.has(name) || ctx.baselines.failed.has(name) || ctx.presumed.has(name),
    );
    for (const [name] of initial) tested.add(name);
    if (await runWave(initial, SEED_SUITES)) return { killed, hitDeadline: true };
    while (settings.stopAtKill && !Object.values(killed).includes(true)) {
      const pending = provenFirst(ctx, job).filter(([name]) => !tested.has(name));
      if (pending.length === 0) break;
      const wave = pending.slice(0, WAVE_SUITES);
      writeSafe(original);
      await baselineWave(ctx, clone, wave, settings, "presumed");
      saveBaselineStore(ctx.baselines);
      if (stopped(settings)) return { killed, hitDeadline: true };
      writeSafe(mutated);
      for (const [name] of wave) tested.add(name);
      if (await runWave(wave, 0)) return { killed, hitDeadline: true };
    }
    return { killed, hitDeadline: false };
  } finally {
    restoreCloneTarget(clone, realClone, targetPath, original, mutant.file);
  }
}

async function runLocalBatch(req: {
  readonly root: string;
  readonly ctx: LocalContext;
  readonly batch: ReturnType<typeof collectMutantTasks<Job>>;
  readonly settings: Settings;
  readonly isolateBaselineFail: boolean;
  readonly recordResult: (job: Job, result: Result) => void;
}): Promise<LocalBatchOutcome> {
  const { root, ctx, batch, settings, isolateBaselineFail, recordResult } = req;
  const timedOutOutcome = (): LocalBatchOutcome => ({
    completed: new Set(),
    baselineFailed: new Set(),
    timedOut: true,
  });
  if (stopped(settings)) return timedOutOutcome();
  const began = Date.now();
  const activeJobs = new Set(batch.map(({ job }) => job));
  await seedJobBaselines(ctx, activeJobs, settings);
  if (stopped(settings)) return timedOutOutcome();
  const baselineFailed = classifyBaselines(
    activeJobs,
    ctx.baselines,
    isolateBaselineFail,
    settings.stream === true,
  );
  const runnableTasks = batch.filter(({ job }) => !baselineFailed.has(job.file));
  const completed = new Set<string>();
  let [cursor, timedOut] = [0, false];
  const settled = await Promise.allSettled(
    ctx.clones.map(async (clone) => {
      for (;;) {
        if (stopped(settings)) {
          timedOut = true;
          return;
        }
        if (settings.stream === true && completed.size > 0 && Date.now() - began >= TURN_MS) return;
        const item = runnableTasks[cursor];
        cursor += 1;
        if (item === undefined) return;
        const { mutant, job } = item;
        const norm = safeNorm(root, mutant.file, ctx.realRoot);
        const original = ctx.originals.get(norm) ?? readFileSync(join(ctx.realRoot, norm), "utf8");
        ctx.originals.set(norm, original);
        const { killed, hitDeadline } = await runMutantOnClone({
          clone,
          ctx,
          job,
          norm,
          mutant,
          original,
          settings,
        });
        if (hitDeadline || stopped(settings)) {
          timedOut = true;
          return;
        }
        recordResult(job, {
          id: mutant.id,
          file: mutant.file,
          line: mutant.line,
          label: mutant.label,
          fn: mutant.fn,
          killed,
        });
        completed.add(mutant.id);
      }
    }),
  );
  const failed = settled.find((one): one is PromiseRejectedResult => one.status === "rejected");
  if (failed !== undefined) throw failed.reason;
  return { completed, baselineFailed, timedOut };
}

const BOX_ONLY =
  "it ends processes, deletes folders or hands such code its input, so its mutants run only in a box; add --fleet to use one that takes part";

export async function runMutants(root: string, jobs: readonly Job[], settings: Settings) {
  const realRoot = realpathSync(root);
  const prior = new Map<string, Map<string, Result>>();
  for (const { out } of jobs) {
    if (out !== "" && !prior.has(out)) prior.set(out, new Map(resultsOf(out).map((row) => [row.id, row])));
  }
  const selected = collectMutantTasks(root, jobs);
  const tasks = selected.filter(({ job, mutant }) => {
    const row = prior.get(job.out)?.get(mutant.id);
    if (settings.stopAtKill && row !== undefined && verdictOf(row) === "killed") return false;
    return (
      row === undefined ||
      verdictOf(row) === "unread" ||
      (!settings.stopAtKill && Object.values(row.killed).includes(null)) ||
      !isCompleteResult(row, Object.keys(job.suites), settings.stopAtKill)
    );
  });
  const held = selected.length - tasks.length;
  if (tasks.length === 0) {
    if (settings.stream === true) console.log("@DONE 0 0");
    return { read: 0, held, unrun: 0 };
  }
  const yields: Yields = new Map(settings.yields);
  for (const row of [...(settings.seen ?? []), ...[...prior.values()].flatMap((rows) => [...rows.values()])])
    learn(yields, row);
  const recordResult = (job: Job, result: Result) => {
    learn(yields, result);
    const line = JSON.stringify(result);
    if (settings.stream === true) console.log(`@RESULT ${line}`);
    else appendFileSync(job.out, `${line}\n`);
  };
  const cloneLock = `${settings.clones}.ana-mutate.lock`;
  const lockSt = lstatSync(cloneLock, { throwIfNoEntry: false });
  if (lockSt !== undefined && !lockSt.isSymbolicLink()) {
    throw new Error(`refusing non-lock path: ${cloneLock}`);
  }
  mkdirSync(dirname(cloneLock), { recursive: true });
  if (!hold(cloneLock, "mutate")) {
    throw new Error(`clone prefix is held by another mutation run: ${settings.clones}`);
  }
  let scratch: Awaited<ReturnType<typeof mutationScratch>> | undefined;
  const guarded = boxOnly(
    realRoot,
    jobs.map(({ file }) => file),
  );
  const openLocal = async (workers: number): Promise<LocalContext> => {
    if (settings.temporaryClones === true) scratch ??= await mutationScratch("workers");
    const clones = scratch === undefined ? settings.clones : join(scratch.path, "worker");
    return createLocalContext(root, realRoot, tasks, workers, { ...settings, clones, yields });
  };
  const defaultLocal = mutantsAtOnce(availableParallelism());
  try {
    if (settings.fleet === true) {
      const localWorkers = settings.local ?? settings.jobs ?? defaultLocal;
      if (localWorkers < 0) throw new Error("--local must be non-negative");
      let localCtx: LocalContext | null = null;
      const stop = new AbortController();
      const onStop = () => stop.abort();
      for (const name of ["SIGINT", "SIGTERM"] as const) runtimeProcess.on(name, onStop);
      const taskById = new Map(tasks.map((task) => [task.mutant.id, task] as const));
      const fleet = await runFleetMutants({
        root,
        tasks,
        localWorkers,
        guarded,
        stopAtKill: settings.stopAtKill,
        seconds: settings.seconds,
        deadline: settings.deadline,
        exclude: settings.exclude,
        yields,
        signal: stop.signal,
        recordResult,
        runLocal: async (batch) => {
          localCtx ??= await openLocal(localWorkers);
          const fullBatch = batch.flatMap(({ mutant }) => {
            const hit = taskById.get(mutant.id);
            return hit === undefined ? [] : [hit];
          });
          return runLocalBatch({
            root,
            ctx: localCtx,
            batch: fullBatch,
            settings: { ...settings, signal: stop.signal },
            isolateBaselineFail: true,
            recordResult,
          });
        },
      }).finally(() => {
        for (const name of ["SIGINT", "SIGTERM"] as const) runtimeProcess.off(name, onStop);
      });
      return { read: fleet.read, held, unrun: fleet.unrun };
    }
    const requested = settings.local ?? settings.jobs ?? defaultLocal;
    if (requested <= 0) throw new Error("no local workers available (--local must be positive)");
    const refused = new Set(tasks.map(({ job }) => job.file)).intersection(guarded);
    if (refused.size > 0 && !inBox()) throw new Error(`${[...refused].join(", ")}: ${BOX_ONLY}`);
    const outcome = await runLocalBatch({
      root,
      ctx: await openLocal(requested),
      batch: tasks,
      settings,
      isolateBaselineFail: settings.stream === true,
      recordResult,
    });
    const unrun = Math.max(0, tasks.length - outcome.completed.size);
    if (settings.stream === true) console.log(`@DONE ${String(outcome.completed.size)} ${String(unrun)}`);
    return { read: outcome.completed.size, held, unrun };
  } finally {
    release(cloneLock);
    await scratch?.release();
  }
}

const USAGE = [
  "usage: mutate.ts list <worktree> <file>... [--ids] [--diff <base>]",
  "       mutate.ts run <worktree> <file>... --out <jsonl> --suites <auto|quick|test.ts,...|json> [--diff <base>] [--fleet] [--exclude <host>]... [--jobs N] [--local N] [--only <ids>] [--entered <json>] [--stop-at-kill] [--timeout s] [--until <time>] [--clones <prefix>]",
  "       mutate.ts report <jsonl>... [--old <suite>] [--before <jsonl>] [--survivors | --clusters]",
].join("\n");

function selectionOf(root: string, source: string): (file: string) => Job["suites"] {
  if (source === "auto") return suiteSelector(root).suitesFor;
  if (source === "quick") return suiteSelector(root).quickFor;
  const paths = source.split(",").map((path) => path.trim());
  const suites = paths.every((path) => path.endsWith(".test.ts"))
    ? suitesOf(paths.map((path) => safeNorm(root, path, realpathSync(root))))
    : parseJsonAs<Job["suites"]>(readFileSync(source, "utf8"));
  return () => suites;
}

function askedJobs(
  args: CommandArgs,
  root: string,
  files: readonly string[],
  out: string,
  changedIds: ((file: string) => ReadonlySet<string>) | null,
): Job[] {
  const suitesFor = selectionOf(root, args.required("suites"));
  const [only, map] = [args.value("only"), args.value("entered")];
  const entered = map === null ? {} : parseJsonAs<Record<string, Entered>>(readFileSync(map, "utf8"));
  if (only !== null && !existsSync(only)) return args.die(`--only file does not exist: ${only}`);
  const ids = only === null ? undefined : new Set(linesOf(only).map((id) => id.replace(/^(?:\.\/)+/u, "")));
  return files.flatMap((file) => {
    const selected = changedIds === null ? ids : changedIds(file);
    if (selected?.size === 0) return [];
    const suites = suitesFor(file);
    if (Object.keys(suites).length === 0) return args.die(`no suites for ${file}`);
    return [
      { file, out, suites, ...keyIfDefined("entered", entered[file]), ...keyIfDefined("ids", selected) },
    ];
  });
}

async function runCli(args: CommandArgs): Promise<number | undefined> {
  const [sub = "", first = "", ...rest] = args.positionals;
  const diff = args.value("diff");
  if (sub !== "list" && args.flag("ids")) return args.die("--ids requires list");
  if (diff !== null && (sub === "report" || args.flag("batch-stdin") || args.value("only") !== null))
    return args.die("--diff needs list or run without --only");
  if (sub === "report") return report(args, [first, ...rest]);
  const batchStdin = args.flag("batch-stdin");
  if (!batchStdin && rest.length === 0) return args.die(USAGE);
  const changed = diff === null ? null : changedLines(first, diff);
  const selection = (file: string) =>
    changed !== null && !changed.has(file) ? new Set<string>() : mutantIds(first, file, changed?.get(file));
  const real = realpathSync(first);
  const files = [...new Set(rest.map((file) => safeNorm(first, file, real)))];
  if (sub === "list") {
    for (const file of files) {
      const ids = selection(file);
      if (args.flag("ids")) {
        for (const id of ids) console.log(id);
      } else console.log(`${file}\t${String(ids.size)}`);
    }
    return;
  }
  if (sub !== "run") return args.die(USAGE);
  const [fleet, stream] = [args.flag("fleet"), args.flag("stream")];
  const exclude = new Set(args.list("exclude").flatMap((item) => item.split(",").filter(Boolean)));
  const deadline = args.time("until") ?? Number.POSITIVE_INFINITY;
  const [jobs, local, seconds] = [
    args.int("jobs") ?? undefined,
    args.int("local") ?? undefined,
    args.int("timeout") ?? 300,
  ];
  if (jobs !== undefined && jobs <= 0) args.die(`--jobs must be positive: ${String(jobs)}`);
  if (local !== undefined && (fleet ? local < 0 : local <= 0)) {
    args.die(`--local must be ${fleet ? "non-negative" : "positive"}: ${String(local)}`);
  }
  if (seconds <= 0) args.die(`--timeout must be positive: ${String(seconds)}`);
  let runJobs: Job[];
  let reuseCommit: string | undefined;
  let clonesPrefix: string;
  const baselineCache = args.value("baseline-cache");
  let signal: AbortSignal | undefined;
  let yields: Yields | undefined;
  let stopWatch = () => {};
  if (batchStdin) {
    const read = await readBatchStdin();
    const batch = read.payload;
    signal = read.signal;
    yields = new Map(batch.yields);
    stopWatch = read.stopWatch;
    reuseCommit = isString(batch.commit) && batch.commit !== "" ? batch.commit : undefined;
    if (reuseCommit !== undefined && gitMaybe(first, "rev-parse", "HEAD") !== reuseCommit) {
      stopWatch();
      return args.die(`batch commit mismatch: expected ${reuseCommit}`);
    }
    clonesPrefix = resolve(
      args.value("clones") ?? join(tmpdir(), `ana-mutate-batch-${String(Bun.nanoseconds())}`),
    );
    runJobs = batch.jobs.map((j) => ({
      file: safeNorm(first, j.file, real),
      out: "",
      suites: j.suites,
      ...keyIfDefined("entered", j.entered),
      ...keysIf(j.ids !== undefined, () => ({ ids: new Set(j.ids) })),
    }));
  } else {
    const out = args.required("out");
    clonesPrefix = args.value("clones") ?? out;
    runJobs = askedJobs(args, first, files, out, changed === null ? null : selection);
  }
  let ran: Awaited<ReturnType<typeof runMutants>>;
  try {
    ran = await runMutants(first, runJobs, {
      fleet,
      ...keysIf(exclude.size > 0, () => ({ exclude })),
      jobs,
      local,
      stopAtKill: args.flag("stop-at-kill"),
      seconds,
      deadline,
      clones: clonesPrefix,
      temporaryClones: runtimeProcess.platform === "linux" && args.value("clones") === null,
      baselineCache: baselineCache === null ? undefined : resolve(baselineCache),
      reuseCommit,
      stream,
      signal,
      ...keyIfDefined("yields", yields),
    });
  } catch (error) {
    return args.die(errorMessage(error));
  } finally {
    stopWatch();
  }
  if (signal?.aborted === true) return 1;
  if (stream) return 0;
  console.log(`${String(ran.read)} mutants run, ${String(ran.held)} held before`);
  if (ran.unrun > 0) {
    const why =
      Date.now() >= deadline ? ` at ${new Date(deadline).toISOString()}` : ", since no worker gave a verdict";
    args.die(`${String(ran.unrun)} mutants left unrun${why}; run again`);
  }
}

if (import.meta.main) {
  await runCommand(
    {
      name: "mutate",
      usage: USAGE,
      options: {
        ids: "flag",
        diff: "text",
        out: "text",
        suites: "text",
        fleet: "flag",
        exclude: "list",
        jobs: "int",
        local: "int",
        only: "text",
        entered: "text",
        "stop-at-kill": "flag",
        timeout: "int",
        until: "time",
        clones: "text",
        "baseline-cache": "text",
        "batch-stdin": "flag",
        stream: "flag",
        old: "text",
        survivors: "flag",
        clusters: "flag",
        before: "text",
      },
      positionals: [2, Number.POSITIVE_INFINITY],
    },
    runCli,
  );
}
