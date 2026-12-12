#!/usr/bin/env bun
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe } from "#src/meta/git.ts";
import { hold, release } from "#src/meta/holder.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import { isString } from "#src/meta/json-shape.ts";
import { keyIfDefined, keysIf } from "#src/meta/optional-key.ts";
import { availableParallelism, tmpdir } from "#src/meta/os.ts";
import { dirname, join, resolve } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { isCompleteResult, type LocalBatchOutcome, runFleetMutants } from "./fleet.ts";
import {
  type BaselineStore,
  loadBaselineStore,
  prepareClones,
  readBatchStdin,
  resetOwnedClone,
  runBunTest,
  runOrderedSuites,
  saveBaselineStore,
} from "./local-runner.ts";
import {
  answeredBy,
  collectMutantTasks,
  indexActiveSuites,
  LEDGER,
  linesOf,
  mutantsOf,
  normRel,
  orderSuitesForMutant,
  parseLcov,
  type Result,
  resultsOf,
  spawnerGatesFor,
  survivorClusters,
  verdictOf,
} from "./shared.ts";

export interface Job {
  readonly file: string;
  readonly out: string;
  readonly suites: Readonly<Record<string, readonly string[]>>;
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
  readonly baselineCache?: string | undefined;
  readonly reuseCommit?: string | undefined;
  readonly stream?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}
interface LocalContext {
  readonly realRoot: string;
  readonly clones: readonly string[];
  readonly maxConcurrency: number;
  readonly staticReach: ReadonlyMap<string, ReadonlySet<string>>;
  readonly spawners: ReadonlySet<string>;
  readonly gates: ReadonlyMap<string, readonly unknown[]>;
  readonly originals: Map<string, string>;
  readonly yields: Map<string, { runs: number; kills: number }>;
  readonly baselines: BaselineStore;
  readonly inflight: Map<string, Promise<void>>;
}

const ANSWERED_SHARE = 0.1;
const [SEED_SUITES, WAVE_SUITES] = [2, 6];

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
  if (group.length === 0 || Date.now() >= settings.deadline) return;
  const solo = group.length === 1;
  const allPaths = group.flatMap(([, paths]) => paths);
  const covDir = withCov ? mkdtempSync(join(tmpdir(), "ana-mutate-lcov-")) : null;
  const flags = covDir === null ? [] : ["--coverage", "--coverage-reporter=lcov", `--coverage-dir=${covDir}`];
  const t0 = Date.now();
  let ok = false;
  try {
    const budget = Math.min(
      settings.seconds,
      Math.max(1, Math.ceil((settings.deadline - Date.now()) / 1000)),
    );
    const { said } = await runBunTest(
      clone,
      allPaths,
      budget,
      solo ? ctx.maxConcurrency : Math.max(ctx.maxConcurrency, 4),
      { flags, signal: settings.signal, expectedFiles: allPaths.length, grouped: !solo },
    );
    if (said === false) {
      ok = true;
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
    } else if (solo && group[0] !== undefined) {
      ctx.baselines.failed.set(group[0][0], said === true ? "failed" : "no verdict");
    }
  } finally {
    if (covDir !== null) rmSync(covDir, { recursive: true, force: true });
  }
  if (!ok && !solo) {
    for (const entry of group) await runBaselineGroup(ctx, clone, [entry], withCov, settings);
  }
}

async function baselineWave(
  ctx: LocalContext,
  clone: string,
  wave: readonly (readonly [string, readonly string[]])[],
  settings: Settings,
): Promise<void> {
  const waiting: Promise<void>[] = [];
  const fresh: (readonly [string, readonly string[]])[] = [];
  for (const entry of wave) {
    const [name, paths] = entry;
    if (ctx.baselines.times.has(name) || ctx.baselines.failed.has(name)) continue;
    const active = ctx.inflight.get(name);
    if (active !== undefined) waiting.push(active);
    else if (!paths.every((p) => existsSync(join(clone, p)))) ctx.baselines.failed.set(name, "no verdict");
    else fresh.push(entry);
  }
  if (fresh.length > 0) {
    const nonSpawners = fresh.filter(([name]) => !ctx.spawners.has(name));
    const spawners = fresh.filter(([name]) => ctx.spawners.has(name));
    const work = (async () => {
      try {
        await runBaselineGroup(ctx, clone, nonSpawners, true, settings);
        await runBaselineGroup(ctx, clone, spawners, false, settings);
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
  let cursor = 0;
  const settled = await Promise.allSettled(
    ctx.clones.map(async (clone) => {
      for (;;) {
        if (Date.now() >= settings.deadline) return;
        const entry = missing[cursor];
        cursor += 1;
        if (entry === undefined) return;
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
    if (!ctx.baselines.times.has(name)) continue;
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
  settings: Settings,
): LocalContext {
  const allSuites = new Map<string, readonly string[]>();
  for (const { job } of allTasks) {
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
    yields: new Map(),
    baselines: loadBaselineStore(settings.reuseCommit, settings.baselineCache, allSuites),
    inflight: new Map(),
  };
}

async function seedJobBaselines(
  ctx: LocalContext,
  activeJobs: ReadonlySet<Job>,
  settings: Settings,
): Promise<void> {
  const initial = new Map<string, readonly string[]>();
  for (const { suites } of activeJobs) {
    const entries = Object.entries(suites);
    const pick = settings.stopAtKill ? entries.slice(0, SEED_SUITES) : entries;
    for (const [name, paths] of pick) if (!initial.has(name)) initial.set(name, paths);
  }
  await ensureBaselines(ctx, initial, settings);
  if (!settings.stopAtKill || Date.now() >= settings.deadline) return;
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
  readonly bumpYield: (file: string, fn: string, suite: string, killed: boolean) => void;
}): Promise<{ readonly killed: Record<string, boolean | null>; readonly hitDeadline: boolean }> {
  const { clone, ctx, job, norm, mutant, original, settings, bumpYield } = req;
  const targetPath = join(clone, norm);
  const realClone = realpathSync(clone);
  const inClone = () => existsSync(targetPath) && containsPath(realpathSync(targetPath), realClone);
  const writeSafe = (content: string) => {
    if (!inClone()) throw new Error(`mutant target escapes clone: ${mutant.file}`);
    writeFileSync(targetPath, content);
  };
  const mutated = original.slice(0, mutant.start) + mutant.text + original.slice(mutant.end);
  const allEntries = Object.entries(job.suites);
  const killed: Record<string, boolean | null> = Object.fromEntries(allEntries.map(([name]) => [name, null]));
  const tested = new Set<string>();
  const runWave = async (entries: readonly (readonly [string, readonly string[]])[], soloHead: number) => {
    const runnable = suitePlanOf(entries, norm, mutant, ctx, killed);
    const ordered = orderSuitesForMutant({
      entries: runnable,
      times: ctx.baselines.times,
      yields: ctx.yields,
      file: mutant.file,
      fn: mutant.fn,
      stopAtKill: settings.stopAtKill,
    }).baselined;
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
      onVerdict: (suite, verdict) => bumpYield(mutant.file, mutant.fn, suite, verdict),
    });
  };
  writeSafe(mutated);
  try {
    const initial = allEntries.filter(
      ([name]) => ctx.baselines.times.has(name) || ctx.baselines.failed.has(name),
    );
    for (const [name] of initial) tested.add(name);
    if (await runWave(initial, SEED_SUITES)) return { killed, hitDeadline: true };
    while (settings.stopAtKill && !Object.values(killed).includes(true)) {
      const pending = allEntries.filter(([name]) => !tested.has(name));
      if (pending.length === 0) break;
      const wave = pending.slice(0, WAVE_SUITES);
      writeSafe(original);
      await baselineWave(ctx, clone, wave, settings);
      saveBaselineStore(ctx.baselines);
      if (Date.now() >= settings.deadline) return { killed, hitDeadline: true };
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
  if (Date.now() >= settings.deadline) return timedOutOutcome();
  const activeJobs = new Set(batch.map(({ job }) => job));
  await seedJobBaselines(ctx, activeJobs, settings);
  if (Date.now() >= settings.deadline) return timedOutOutcome();
  const baselineFailed = classifyBaselines(
    activeJobs,
    ctx.baselines,
    isolateBaselineFail,
    settings.stream === true,
  );
  const runnableTasks = batch.filter(({ job }) => !baselineFailed.has(job.file));
  const bumpYield = (file: string, fn: string, suite: string, killed: boolean) => {
    for (const key of [`${file}\0${suite}`, `${file}\0${fn}\0${suite}`]) {
      const cur = ctx.yields.get(key) ?? { runs: 0, kills: 0 };
      cur.runs += 1;
      if (killed) cur.kills += 1;
      ctx.yields.set(key, cur);
    }
  };
  const completed = new Set<string>();
  let [cursor, timedOut] = [0, false];
  const settled = await Promise.allSettled(
    ctx.clones.map(async (clone) => {
      for (;;) {
        if (Date.now() >= settings.deadline) {
          timedOut = true;
          return;
        }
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
          bumpYield,
        });
        if (hitDeadline) {
          timedOut = true;
          return;
        }
        recordResult(job, {
          id: mutant.id,
          file: mutant.file,
          line: mutant.line,
          label: mutant.label,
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

export async function runMutants(root: string, jobs: readonly Job[], settings: Settings) {
  const realRoot = realpathSync(root);
  const done = new Map<string, Set<string>>();
  for (const { out, suites } of jobs) {
    if (out !== "" && !done.has(out)) {
      const suiteNames = Object.keys(suites);
      done.set(
        out,
        new Set(
          resultsOf(out)
            .filter((r) => verdictOf(r) !== "unread" && isCompleteResult(r, suiteNames, settings.stopAtKill))
            .map(({ id }) => id),
        ),
      );
    }
  }
  const held = [...done.values()].reduce((sum, ids) => sum + ids.size, 0);
  const tasks = collectMutantTasks(root, jobs, done);
  if (tasks.length === 0) {
    if (settings.stream === true) console.log("@DONE 0 0");
    return { read: 0, held, unrun: 0 };
  }
  const recordResult = (job: Job, result: Result) => {
    const line = JSON.stringify(result);
    if (settings.stream === true) console.log(`@RESULT ${line}`);
    else appendFileSync(job.out, `${line}\n`);
  };
  let cloneLock: string | null = null;
  const openLocal = (workers: number): LocalContext => {
    if (cloneLock === null) {
      const lock = `${settings.clones}.ana-mutate.lock`;
      const lockSt = lstatSync(lock, { throwIfNoEntry: false });
      if (lockSt !== undefined && !lockSt.isSymbolicLink()) {
        throw new Error(`refusing non-lock path: ${lock}`);
      }
      mkdirSync(dirname(lock), { recursive: true });
      if (!hold(lock, "mutate")) {
        throw new Error(`clone prefix is held by another mutation run: ${settings.clones}`);
      }
      cloneLock = lock;
    }
    return createLocalContext(root, realRoot, tasks, workers, settings);
  };
  const defaultLocal = Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2)));
  try {
    if (settings.fleet === true) {
      const localWorkers = settings.local ?? settings.jobs ?? defaultLocal;
      if (localWorkers < 0) throw new Error("--local must be non-negative");
      let localCtx: LocalContext | null = null;
      const taskById = new Map(tasks.map((task) => [task.mutant.id, task] as const));
      const fleet = await runFleetMutants({
        root,
        tasks,
        localWorkers,
        stopAtKill: settings.stopAtKill,
        seconds: settings.seconds,
        deadline: settings.deadline,
        exclude: settings.exclude,
        recordResult,
        runLocal: async (batch) => {
          localCtx ??= openLocal(localWorkers);
          const fullBatch = batch.flatMap(({ mutant }) => {
            const hit = taskById.get(mutant.id);
            return hit === undefined ? [] : [hit];
          });
          return runLocalBatch({
            root,
            ctx: localCtx,
            batch: fullBatch,
            settings,
            isolateBaselineFail: true,
            recordResult,
          });
        },
      });
      return { read: fleet.read, held, unrun: fleet.unrun };
    }
    const requested = settings.local ?? settings.jobs ?? defaultLocal;
    if (requested <= 0) throw new Error("no local workers available (--local must be positive)");
    const outcome = await runLocalBatch({
      root,
      ctx: openLocal(requested),
      batch: tasks,
      settings,
      isolateBaselineFail: settings.stream === true,
      recordResult,
    });
    const unrun = Math.max(0, tasks.length - outcome.completed.size);
    if (settings.stream === true) console.log(`@DONE ${String(outcome.completed.size)} ${String(unrun)}`);
    return { read: outcome.completed.size, held, unrun };
  } finally {
    if (cloneLock !== null) release(cloneLock);
  }
}

function report(args: CommandArgs, results: readonly string[]): number {
  for (const file of results) {
    if (!existsSync(file)) return args.die(`results file does not exist: ${file}`);
  }
  const before = args.value("before");
  if (before !== null && !existsSync(before)) return args.die(`--before file does not exist: ${before}`);
  const [old, rows, sources, ids] = [
    args.value("old"),
    results.flatMap(resultsOf),
    new Map<string, string[]>(),
    new Map<string, Set<string>>(),
  ];
  const sourceOf = (f: string) => {
    if (!sources.has(f)) sources.set(f, existsSync(f) ? readFileSync(f, "utf8").split("\n") : []);
    return sources.get(f) ?? [];
  };
  const ledger = linesOf(LEDGER);
  const answered = answeredBy(ledger.join("\n"), (f, l) => sourceOf(f)[l - 1] ?? "");
  const current = ({ file, id }: Result) => {
    if (!ids.has(file)) ids.set(file, new Set(existsSync(file) ? mutantsOf(".", file).map((m) => m.id) : []));
    return ids.get(file)?.has(id) === true;
  };
  const classify =
    old === null
      ? (r: Result) =>
          verdictOf(r) === "killed"
            ? "killed"
            : current(r)
              ? answered(r)
                ? "answered"
                : verdictOf(r)
              : "unread"
      : ({ killed }: Result) => {
          const others = new Set(Object.entries(killed).flatMap(([n, k]) => (n === old ? [] : [k])));
          const kept = others.has(true);
          return !kept && (killed[old] === null || killed[old] === undefined || others.has(null))
            ? "unread"
            : `${killed[old] === true ? "O" : "-"}${kept ? "N" : "-"}`;
        };
  const unanswered = rows.filter((r) => [old === null ? "survived" : "O-", "unread"].includes(classify(r)));
  const stale = ledger
    .slice(1)
    .filter((r) => !sourceOf(r.split("\t")[0] ?? "").some((l) => l.trim() === (r.split("\t")[2] ?? "")));
  for (const r of stale) {
    console.error(`ledger row matches no line of its file: ${r.split("\t").slice(0, 3).join("  ")}`);
  }
  const found = before === null ? 0 : resultsOf(before).filter((r) => verdictOf(r) !== "killed").length;
  const answers = rows.filter((r) => classify(r) === "answered").length;
  const overAnswered = before !== null && answers > found * ANSWERED_SHARE;
  if (overAnswered) {
    console.error(
      `${String(answers)} survivors answered of the ${String(found)} the pass found; fix all but ${String(Math.floor(found * ANSWERED_SHARE))}`,
    );
  }
  const open = Number(unanswered.length + stale.length > 0 || overAnswered);
  if (args.flag("survivors")) {
    for (const r of unanswered) console.log(r.id);
    return open;
  }
  if (args.flag("clusters")) {
    const totals = new Map([...Map.groupBy(rows, (r) => r.file)].map(([f, g]) => [f, g.length] as const));
    console.log("file  function  survived  route");
    for (const c of survivorClusters(
      ".",
      unanswered.filter((r) => classify(r) !== "unread"),
      totals,
    )) {
      console.log(
        `${c.file}  ${c.fn}:${String(c.declLine)}  ${String(c.survived)}  ${c.commitR ? "commit-r" : "widen"}`,
      );
    }
    return open;
  }
  const cols =
    old === null ? ["killed", "answered", "survived", "unread"] : ["ON", "O-", "-N", "--", "unread"];
  console.log(["file", ...cols].join("  "));
  for (const [f, g] of Map.groupBy(rows, (r) => r.file)) {
    console.log([f, ...cols.map((k) => String(g.filter((r) => classify(r) === k).length))].join("  "));
  }
  return open;
}

const USAGE = [
  "usage: mutate.ts list <worktree> <file>...",
  "       mutate.ts run <worktree> <file>... --out <jsonl> --suites <json> [--fleet] [--exclude <host>]... [--jobs N] [--local N] [--only <ids>] [--stop-at-kill] [--timeout s] [--until <time>] [--clones <prefix>]",
  "       mutate.ts report <jsonl>... [--old <suite>] [--before <jsonl>] [--survivors | --clusters]",
].join("\n");

async function runCli(args: CommandArgs): Promise<number | undefined> {
  const [sub = "", first = "", ...rest] = args.positionals;
  if (sub === "report") return report(args, [first, ...rest]);
  const batchStdin = args.flag("batch-stdin");
  if (!batchStdin && rest.length === 0) return args.die(USAGE);
  if (sub === "list") {
    for (const file of rest) console.log(`${file}\t${String(mutantsOf(first, file).length)}`);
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
  let signal: AbortSignal | undefined;
  let stopWatch = () => {};
  if (batchStdin) {
    const read = await readBatchStdin();
    const batch = read.payload;
    signal = read.signal;
    stopWatch = read.stopWatch;
    reuseCommit = isString(batch.commit) && batch.commit !== "" ? batch.commit : undefined;
    if (reuseCommit !== undefined && gitMaybe(first, "rev-parse", "HEAD") !== reuseCommit) {
      stopWatch();
      return args.die(`batch commit mismatch: expected ${reuseCommit}`);
    }
    clonesPrefix = args.value("clones") ?? join(tmpdir(), `ana-mutate-batch-${String(Bun.nanoseconds())}`);
    runJobs = batch.jobs.map((j) => ({
      file: j.file,
      out: "",
      suites: j.suites,
      ...keysIf(j.ids !== undefined, () => ({ ids: new Set(j.ids) })),
    }));
  } else {
    const out = args.required("out");
    const suites = parseJsonAs<Record<string, string[]>>(readFileSync(args.required("suites"), "utf8"));
    const only = args.value("only");
    const ids = only === null ? undefined : new Set(linesOf(only));
    clonesPrefix = args.value("clones") ?? out;
    runJobs = rest.map((file) => ({ file, out, suites, ...keyIfDefined("ids", ids) }));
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
      baselineCache: args.value("baseline-cache") ?? undefined,
      reuseCommit,
      stream,
      signal,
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
        out: "text",
        suites: "text",
        fleet: "flag",
        exclude: "list",
        jobs: "int",
        local: "int",
        only: "text",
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
