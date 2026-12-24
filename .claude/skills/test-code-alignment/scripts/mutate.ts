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
import { availableParallelism, cpus, tmpdir } from "#src/meta/os.ts";
import { errorMessage, runtimeProcess } from "#src/meta/process.ts";
import { basename, dirname, join, resolve } from "#src/meta/path.ts";
import { barredFrom, boxOnly, inBox } from "./box.ts";
import { type EnteredMap, onlyThese, testsOf, withoutPassersBy } from "./entered.ts";
import { collectMutantTasks, mutantIds } from "./faults.ts";
import {
  type FleetJob,
  isCompleteResult,
  type LocalBatchOutcome,
  mutantsAtOnce,
  runFleetMutants,
  UNMUTATED_FAILURE,
} from "./fleet.ts";
import { report } from "./report.ts";
import {
  type BatchStdinPayload,
  type Health,
  type HealthStore,
  healthStore,
  mutationScratch,
  prepareClones,
  readBatchStdin,
  resetOwnedClone,
  runBunTest,
  runOrderedSuites,
  type SuiteGroup,
} from "./local-runner.ts";
import { suiteSelector, suitesOf } from "./reach.ts";
import {
  changedLines,
  learn,
  linesOf,
  normRel,
  orderSuitesForMutant,
  type Result,
  resultsOf,
  timingsOf,
  verdictOf,
  type Yields,
} from "./shared.ts";
import { refusedByTypes, TYPES } from "./types.ts";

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
  readonly healthCache?: string | undefined;
  readonly timings?: Readonly<Record<string, number>> | undefined;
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
  readonly originals: Map<string, string>;
  readonly yields: Yields;
  readonly times: ReadonlyMap<string, number>;
  readonly health: HealthStore;
}

const [SEED_SUITES, WAVE_SUITES] = [2, 6];
const [QUICK_TRIES, QUICK_MS] = [SEED_SUITES + WAVE_SUITES, 5000];
const TURN_MS = 5 * 60_000;

const stopped = ({ deadline, signal }: Settings): boolean =>
  Date.now() >= deadline || signal?.aborted === true;

function safeNorm(root: string, file: string, realRoot: string): string {
  const norm = normRel(root, file, realRoot);
  if (norm.startsWith("..") || !containsPath(resolve(realRoot, norm), realRoot)) {
    throw new Error(`mutant file escapes worktree: ${file}`);
  }
  return norm;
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
    originals: new Map(),
    yields: settings.yields,
    times: new Map(
      [...allSuites].flatMap(([name, paths]) => {
        const each = paths.flatMap((path) => settings.timings?.[path] ?? []);
        return each.length === paths.length ? [[name, each.reduce((sum, ms) => sum + ms, 0)] as const] : [];
      }),
    ),
    health: healthStore(settings.reuseCommit, settings.healthCache),
  };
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
  if (existsSync(join(clone, ".git"))) resetOwnedClone(clone);
}

function quickest(
  ordered: SuiteGroup,
  { times, yields }: Pick<LocalContext, "times" | "yields">,
  { file, fn }: Pick<Result, "file" | "fn">,
) {
  const msOf = (name: string) => times.get(name) ?? 0;
  const own = basename(file, ".ts");
  const fast = ordered.filter(
    ([name]) =>
      msOf(name) <= QUICK_MS ||
      basename(name) === own ||
      (yields.get(`${file}\0${fn ?? ""}\0${name}`)?.kills ?? 0) > 0,
  );
  return fast.length > 0 ? fast : ordered.toSorted(([a], [b]) => msOf(a) - msOf(b)).slice(0, 1);
}

async function runMutantOnClone(req: {
  readonly clone: string;
  readonly ctx: LocalContext;
  readonly job: Job;
  readonly norm: string;
  readonly mutant: ReturnType<typeof collectMutantTasks<Job>>[number]["mutant"];
  readonly original: string;
  readonly settings: Settings;
}) {
  const { clone, ctx, job, norm, mutant, original, settings } = req;
  const who = testsOf(job.entered, mutant.fn);
  const all = Object.entries(job.suites);
  const entries = all.flatMap(([name, paths]): SuiteGroup => {
    if (who === undefined) return [[name, paths]];
    const met = who.some((by) => paths.includes(by.split("#")[0] ?? by));
    return met ? [[name, paths, onlyThese(who, paths, job.names)]] : [];
  });
  const targetPath = join(clone, norm);
  const realClone = realpathSync(clone);
  const writeSafe = (content: string) => {
    if (!existsSync(targetPath) || !containsPath(realpathSync(targetPath), realClone))
      throw new Error(`mutant target escapes clone: ${mutant.file}`);
    writeFileSync(targetPath, content);
  };
  const mutated = original.slice(0, mutant.start) + mutant.text + original.slice(mutant.end);
  const killed: Record<string, boolean | null> = Object.fromEntries(all.map(([name]) => [name, false]));
  for (const [name] of entries) killed[name] = null;
  const limits = {
    maxConcurrency: ctx.maxConcurrency,
    seconds: settings.seconds,
    deadline: settings.deadline,
    signal: settings.signal,
  };
  const note = (name: string, paths: readonly string[], health: Health, said = "") => {
    const why = /^\(fail\) .*/mu.exec(said)?.[0] ?? "";
    if (ctx.health.of(paths) === undefined && health !== "passes")
      console.error(`suite "${name}" ${UNMUTATED_FAILURE} (${health}); here skips it ${why}`.trim());
    ctx.health.set(paths, health);
  };
  for (const [name, paths] of entries)
    if (ctx.health.of(paths) === undefined && !paths.every((path) => existsSync(join(clone, path))))
      note(name, paths, "no verdict");
  const passesUnmutated = async ([name, paths, only]: SuiteGroup[number]) => {
    const part = only === undefined ? paths : [...paths, only];
    if (ctx.health.of(part) === undefined && !stopped(settings)) {
      restoreCloneTarget(clone, realClone, targetPath, original, mutant.file);
      const run = () => runBunTest(clone, [[name, paths, only]], limits);
      const first = await run();
      const { said, stderr } = first.said === null && !stopped(settings) ? await run() : first;
      if (stopped(settings)) return false;
      const health = said === null ? "no verdict" : said ? "failed" : "passes";
      if (only === undefined) note(name, paths, health, stderr);
      else ctx.health.set(part, health);
      writeSafe(mutated);
    }
    return ctx.health.of(part) === "passes";
  };
  const ordered = orderSuitesForMutant({
    entries: entries.filter(([, paths]) => (ctx.health.of(paths) ?? "passes") === "passes"),
    times: ctx.times,
    yields: ctx.yields,
    file: mutant.file,
    fn: mutant.fn,
    stopAtKill: settings.stopAtKill,
  });
  writeSafe(mutated);
  try {
    const hitDeadline = await runOrderedSuites({
      ...limits,
      clone,
      ordered: job.tries === undefined ? ordered : quickest(ordered, ctx, mutant).slice(0, job.tries),
      killed,
      times: ctx.times,
      stopAtKill: settings.stopAtKill,
      soloHead: SEED_SUITES,
      waveSize: WAVE_SUITES,
      passesUnmutated,
    });
    const sick = entries.map(([, paths]) => ctx.health.of(paths) ?? "passes");
    const unfit =
      entries.length > 0 && !sick.includes("passes") ? `${entries[0]?.[0] ?? ""}:${sick[0] ?? ""}` : null;
    return { killed, hitDeadline, unfit };
  } finally {
    restoreCloneTarget(clone, realClone, targetPath, original, mutant.file);
  }
}

async function isHalfIdle(): Promise<boolean> {
  const lead = () =>
    cpus()
      .flatMap(({ times: { idle, ...busy } }) => [idle, ...Object.values(busy).map((spent) => -spent)])
      .reduce((sum, each) => sum + each, 0);
  const before = lead();
  await Bun.sleep(1000);
  return lead() > before;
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
  const [baselineFailed, reported] = [new Set<string>(), new Set<string>()];
  const completed = new Set<string>();
  let [cursor, timedOut] = [0, false];
  const settled = await Promise.allSettled(
    ctx.clones.map(async (clone, nth) => {
      const waits = nth >= ctx.clones.length / 2;
      for (;;) {
        if (stopped(settings)) {
          timedOut = true;
          return;
        }
        if (settings.stream === true && completed.size > 0 && Date.now() - began >= TURN_MS) return;
        if (waits && cursor < batch.length && !(await isHalfIdle())) continue;
        const item = batch[cursor];
        cursor += 1;
        if (item === undefined) return;
        const { mutant, job } = item;
        if (baselineFailed.has(job.file)) continue;
        const norm = safeNorm(root, mutant.file, ctx.realRoot);
        const original = ctx.originals.get(norm) ?? readFileSync(join(ctx.realRoot, norm), "utf8");
        ctx.originals.set(norm, original);
        const { killed, hitDeadline, unfit } = await runMutantOnClone({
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
        if (baselineFailed.has(job.file)) continue;
        if (unfit !== null && !reported.has(job.file)) {
          if (!isolateBaselineFail) throw new Error(`suite ${UNMUTATED_FAILURE}: ${unfit}`);
          baselineFailed.add(job.file);
          if (settings.stream === true) console.log(`@BASELINE_FAIL ${job.file}\t${unfit}`);
          continue;
        }
        reported.add(job.file);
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

type Tasks = ReturnType<typeof collectMutantTasks<Job>>;

function stillOpen(selected: Tasks, prior: ReadonlyMap<string, Map<string, Result>>, stopAtKill: boolean) {
  return selected.filter(({ job, mutant }) => {
    const row = prior.get(job.out)?.get(mutant.id);
    if (row === undefined) return true;
    if (row.killed[TYPES] === true) return false;
    if (job.tries !== undefined || (stopAtKill && verdictOf(row) === "killed")) return false;
    return (
      verdictOf(row) === "unread" ||
      (!stopAtKill && Object.values(row.killed).includes(null)) ||
      !isCompleteResult(row, Object.keys(job.suites), stopAtKill)
    );
  });
}

async function allowedByTypes(root: string, open: Tasks, record: (job: Job, result: Result) => void) {
  if (!existsSync(join(root, "tsconfig.json"))) return open;
  const scratch = await mutationScratch("types");
  try {
    const [copy = ""] = prepareClones(root, join(scratch.path, "types"), 1);
    const refused = refusedByTypes(
      copy,
      open.map(({ mutant }) => mutant),
    );
    return open.filter(({ job, mutant: { id, file, line, label, fn } }) => {
      if (!refused.has(id)) return true;
      record(job, { id, file, line, label, fn, killed: { [TYPES]: true } });
      return false;
    });
  } finally {
    await scratch.release();
  }
}

const BOX_ONLY =
  "it ends processes, deletes folders or hands such code its input, so its mutants run only in a box; add --fleet to use one that takes part";

export async function runMutants(root: string, given: readonly Job[], settings: Settings) {
  const realRoot = realpathSync(root);
  const prior = new Map<string, Map<string, Result>>();
  for (const { out } of given) {
    if (out !== "" && !prior.has(out)) prior.set(out, new Map(resultsOf(out).map((row) => [row.id, row])));
  }
  const rows = [...(settings.seen ?? []), ...[...prior.values()].flatMap((each) => [...each.values()])];
  const earlier = [...new Map(rows.map((row) => [row.id, row])).values()];
  const timings = settings.timings ?? Object.fromEntries(timingsOf(root));
  const jobs = withoutPassersBy(given, earlier, timings);
  const selected = collectMutantTasks(root, jobs);
  const open = stillOpen(selected, prior, settings.stopAtKill);
  const held = selected.length - open.length;
  if (open.length === 0) {
    if (settings.stream === true) console.log("@DONE 0 0");
    return { read: 0, held, unrun: 0 };
  }
  const yields: Yields = new Map(settings.yields);
  for (const row of earlier) learn(yields, row);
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
  try {
    const guarded = boxOnly(
      realRoot,
      jobs.map(({ file }) => file),
    );
    const tasks = settings.stream === true ? open : await allowedByTypes(root, open, recordResult);
    const refused = open.length - tasks.length;
    const openLocal = async (workers: number): Promise<LocalContext> => {
      if (settings.temporaryClones === true) scratch ??= await mutationScratch("workers");
      const clones = scratch === undefined ? settings.clones : join(scratch.path, "worker");
      return createLocalContext(root, realRoot, tasks, workers, { ...settings, clones, yields, timings });
    };
    const defaultLocal = mutantsAtOnce(availableParallelism());
    if (tasks.length === 0) return { read: refused, held, unrun: 0 };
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
        timings,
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
      return { read: refused + fleet.read, held, unrun: fleet.unrun };
    }
    const requested = settings.local ?? settings.jobs ?? defaultLocal;
    if (requested <= 0) throw new Error("no local workers available (--local must be positive)");
    const barred = new Set(
      tasks.map(({ job }) => job.file).filter((file) => barredFrom(inBox(), file, guarded)),
    );
    if (barred.size > 0) {
      throw new Error(`${[...barred].join(", ")}: ${inBox() ? "only macOS runs this" : BOX_ONLY}`);
    }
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
    return { read: refused + outcome.completed.size, held, unrun };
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
  if (source === "auto" || source === "quick") return suiteSelector(root).suitesFor;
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
  const source = args.required("suites");
  const suitesFor = selectionOf(root, source);
  const tries = source === "quick" ? QUICK_TRIES : undefined;
  const [only, map] = [args.value("only"), args.value("entered")];
  const { commit, entered, names }: EnteredMap =
    map === null ? { commit: null, entered: {} } : parseJsonAs<EnteredMap>(readFileSync(map, "utf8"));
  if (map !== null && commit !== gitMaybe(root, "rev-parse", "HEAD"))
    return args.die(`--entered was made on commit ${String(commit)}, so it misses the tests written since`);
  if (only !== null && !existsSync(only)) return args.die(`--only file does not exist: ${only}`);
  const ids = only === null ? undefined : new Set(linesOf(only).map((id) => id.replace(/^(?:\.\/)+/u, "")));
  return files.flatMap((file) => {
    const selected = changedIds === null ? ids : changedIds(file);
    if (selected?.size === 0 || mutantIds(root, file).size === 0) return [];
    const suites = suitesFor(file);
    if (Object.keys(suites).length === 0) return args.die(`no suites for ${file}`);
    return [
      {
        file,
        out,
        suites,
        ...keyIfDefined("tries", tries),
        names,
        ...keyIfDefined("entered", entered[file]),
        ...keyIfDefined("ids", selected),
      },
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
  const healthCache = args.value("health-cache");
  let signal: AbortSignal | undefined;
  let yields: Yields | undefined;
  let timings: BatchStdinPayload["timings"];
  let stopWatch = () => {};
  if (batchStdin) {
    const read = await readBatchStdin();
    const batch = read.payload;
    signal = read.signal;
    yields = new Map(batch.yields);
    timings = batch.timings;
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
      names: batch.names,
      ...keyIfDefined("entered", j.entered),
      ...keyIfDefined("tries", j.tries),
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
      healthCache: healthCache === null ? undefined : resolve(healthCache),
      timings,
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
        "health-cache": "text",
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
