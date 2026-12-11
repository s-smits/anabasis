#!/usr/bin/env bun
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { appendFileSync, existsSync, readFileSync, realpathSync, rmSync } from "#src/meta/filesystem.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import { keyIfDefined, keysIf } from "#src/meta/optional-key.ts";
import { availableParallelism } from "#src/meta/os.ts";
import { join } from "#src/meta/path.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { type Place, spread } from "#tools/runs/host-config.ts";
import { closeProbeContext, initProbeFromBase, type ProbeMutant, probeSuite } from "./probe.ts";
import { applyMutant, type RemoteHost, restoreMutant, verdict, workersFor } from "./remote.ts";
import {
  BATCH_SIZE,
  createTargetStore,
  ensureItemBaseline,
  estMsOf,
  failingTarget,
  packByMs,
  type PlaceState,
  runPool,
  SLOW_SUITE_MS,
  type SuiteEntry,
  type TargetSuite,
  type WorkerSlot,
} from "./runner.ts";
import {
  answeredBy,
  collectMutantTasks,
  indexActiveSuites,
  LEDGER,
  linesOf,
  mutantsOf,
  normRel,
  orderSuitesForMutant,
  type Result,
  resultsOf,
  spawnerGatesFor,
  survivorClusters,
  timingsOf,
  verdictOf,
} from "./shared.ts";
import {
  baselineOptsOf,
  bumpYield,
  canProbeFile,
  createStealHub,
  drainOwnerPool,
  filterRunnable,
  helpSteal,
  parallelFlags,
  poolHasWork,
  qualifyPlace,
  type ReachMeta,
  runVerifyBatch,
  splitVerifyChunks,
  type StealHub,
  type StealPool,
  type SuiteRunContext,
} from "./verify.ts";

export { answeredBy, LEDGER, resultsOf, verdictOf };

export interface Job {
  readonly file: string;
  readonly out: string;
  readonly suites: Readonly<Record<string, readonly string[]>>;
  readonly ids?: ReadonlySet<string>;
}
interface Settings {
  readonly fleet: boolean;
  readonly jobs: number | undefined;
  readonly local: number | undefined;
  readonly stopAtKill: boolean;
  readonly seconds: number;
  readonly deadline: number;
  readonly clones: string;
  readonly exclude?: ReadonlySet<string>;
}

const [ANSWERED_SHARE, PROBE_LIMIT, CHUNK_CAP_MS] = [0.1, 2, 20_000];

async function runChunk(
  run: SuiteRunContext,
  chunk: readonly TargetSuite[],
  controller: AbortController,
  runOne: (suite: TargetSuite, signal?: AbortSignal) => Promise<"killed" | "next" | "elsewhere" | "aborted">,
): Promise<"killed" | "elsewhere" | null> {
  if (chunk.length === 1 && chunk[0] !== undefined) {
    const step = await runOne(chunk[0], controller.signal);
    return step === "killed" || step === "elsewhere" ? step : null;
  }
  const budget = Math.min(
    run.settings.seconds,
    Math.max(60, 30 + Math.ceil(chunk.reduce((sum, s) => sum + s.ms, 0) / 100)),
  );
  const allPaths = chunk.flatMap((s) => s.paths);
  const { said, output } = await verdict(
    run.worker,
    allPaths,
    budget,
    run.worker.away ? [] : parallelFlags(allPaths.length, run.spare()),
    controller.signal,
  );
  if (controller.signal.aborted) return null;
  if (said === "elsewhere") return "elsewhere";
  if (said === false) {
    for (const { name } of chunk) {
      run.killed[name] = false;
      bumpYield(run.yields, run.file, run.fn, name, false);
    }
    return null;
  }
  const hitPath = said === true ? failingTarget(allPaths, output).path : null;
  const suspect = hitPath === null ? null : (chunk.find((s) => s.paths.includes(hitPath)) ?? null);
  for (const s of suspect === null ? chunk : [suspect, ...chunk.filter((x) => x !== suspect)]) {
    const step = await runOne(s, controller.signal);
    if (step === "aborted") return null;
    if (step === "killed" || step === "elsewhere") return step;
  }
  return null;
}

async function runSuiteList(
  run: SuiteRunContext,
  runnable: readonly TargetSuite[],
  probeCount: number,
): Promise<"killed" | "survived" | "elsewhere"> {
  const { worker, base, file, fn, killed, yields, settings, runTarget, spare } = run;
  const runOne = async (suite: TargetSuite, signal?: AbortSignal) => {
    const budget = Math.min(settings.seconds, 30 + Math.ceil(suite.ms / 100));
    const said = await runTarget({ worker, base, file, fn }, suite, budget, signal);
    if (signal?.aborted === true) return "aborted" as const;
    if (said === "elsewhere") return "elsewhere" as const;
    killed[suite.name] = said;
    if (said !== null) bumpYield(yields, file, fn, suite.name, said);
    return said === true && settings.stopAtKill ? ("killed" as const) : ("next" as const);
  };
  if (!settings.stopAtKill) {
    let sawElsewhere = false;
    const limit = worker.away ? 1 : Math.min(runnable.length, spare());
    await runPool(runnable, limit, undefined, async (suite) => {
      if (!sawElsewhere && (await runOne(suite)) === "elsewhere") sawElsewhere = true;
    });
    return sawElsewhere ? "elsewhere" : "survived";
  }
  for (const s of runnable.slice(0, probeCount)) {
    const step = await runOne(s);
    if (step === "elsewhere" || step === "killed") return step;
  }
  const tail = runnable.slice(probeCount).toSorted((a, b) => a.ms - b.ms);
  if (tail.length === 0) return "survived";
  const chunks = packByMs(tail, (s) => s.ms, BATCH_SIZE, Math.min(CHUNK_CAP_MS, settings.seconds * 250));
  const controller = new AbortController();
  let outcome: "killed" | "survived" | "elsewhere" = "survived";
  const limit = worker.away ? 1 : Math.min(chunks.length, spare());
  await runPool(chunks, limit, controller.signal, async (chunk) => {
    const res = await runChunk(run, chunk, controller, runOne);
    if (res !== null) {
      outcome = res;
      controller.abort();
    }
  });
  return outcome;
}

async function runDeferredProbe(req: {
  readonly place: Place;
  readonly state: PlaceState;
  readonly slow: SuiteEntry;
  readonly ctx: SuiteRunContext;
  readonly norm: string;
  readonly mutant: { readonly id: string; readonly line: number; readonly fnOnly: boolean };
  readonly meta: ReachMeta;
  readonly controller: AbortController;
  readonly record: (res: "killed" | "survived" | "elsewhere") => void;
}): Promise<void> {
  const { place, state, slow, ctx, norm, mutant, meta, controller, record } = req;
  const [name, paths] = slow;
  const bOpts = baselineOptsOf(ctx, meta);
  const canProbeNarrow = ctx.worker.sameOs && canProbeFile(meta, name, norm);
  if (canProbeNarrow && meta.probeCtx !== null) {
    const res = await probeSuite(meta.probeCtx, name, paths, ctx.settings.seconds);
    if (res.ok) {
      state.times.set(name, res.elapsed);
      meta.sharedTimes.set(name, res.elapsed);
    } else {
      await ensureItemBaseline(place, state, { entries: [slow], cov: !meta.spawners.has(name) }, bOpts);
    }
  } else {
    await ensureItemBaseline(place, state, { entries: [slow], cov: !meta.spawners.has(name) }, bOpts);
  }
  if (controller.signal.aborted) return;
  if (state.unavailable !== null) return record("elsewhere");
  const [target] = filterRunnable({
    entries: [slow],
    state,
    worker: ctx.worker,
    norm,
    mutant,
    killed: ctx.killed,
    reach: meta,
  });
  if (target === undefined) return;
  if (target.probePlan !== undefined) {
    const budget = Math.min(ctx.settings.seconds, 30 + Math.ceil(target.ms / 100));
    const said = await ctx.runTarget(
      { worker: ctx.worker, base: ctx.base, file: ctx.file, fn: ctx.fn },
      target,
      budget,
      controller.signal,
    );
    if (controller.signal.aborted) return;
    if (said === "elsewhere") return record("elsewhere");
    ctx.killed[target.name] = said;
    if (said !== null) bumpYield(ctx.yields, ctx.file, ctx.fn, target.name, said);
    if (said === true) record("killed");
    return;
  }
  record(await runVerifyBatch({ place, state, entries: [slow], ctx, meta, controller, runner: ctx.worker }));
}

async function runLazyRemaining(req: {
  readonly place: Place;
  readonly state: PlaceState;
  readonly unseeded: readonly SuiteEntry[];
  readonly ctx: SuiteRunContext;
  readonly norm: string;
  readonly mutant: { readonly id: string; readonly line: number; readonly fnOnly: boolean };
  readonly meta: ReachMeta;
  readonly hub: StealHub;
}): Promise<"killed" | "survived" | "elsewhere"> {
  const { place, state, unseeded, ctx, norm, mutant, meta, hub } = req;
  if (state.baseWorker === null) return "survived";
  const bOpts = baselineOptsOf(ctx, meta);
  const present: SuiteEntry[] = [];
  for (const entry of unseeded) {
    if (entry[1].every((p) => existsSync(join(ctx.worker.clone, p)))) present.push(entry);
    else if (!state.times.has(entry[0])) {
      await ensureItemBaseline(place, state, { entries: [entry], cov: false }, bOpts);
    }
  }
  const hasTime = (n: string) => state.times.has(n) || (ctx.worker.sameOs && meta.sharedTimes.has(n));
  const alreadyFiltered = filterRunnable({
    entries: present.filter(([n]) => hasTime(n)),
    state,
    worker: ctx.worker,
    norm,
    mutant,
    killed: ctx.killed,
    reach: meta,
  });
  const wantProbe: SuiteEntry[] = [];
  const runMutated: SuiteEntry[] = [];
  const narrowedReady: TargetSuite[] = [];
  for (const ts of alreadyFiltered) {
    if (ts.probePlan !== undefined) narrowedReady.push(ts);
    else runMutated.push([ts.name, ts.paths]);
  }
  const hasGates = (meta.spawnerGates?.get(norm)?.length ?? 0) > 0;
  for (const entry of present.filter(([n]) => !hasTime(n))) {
    const [name, ps] = entry;
    const canProbeNarrow = ctx.worker.sameOs && canProbeFile(meta, name, norm);
    const canLcovSkip =
      !meta.spawners.has(name) && (meta.staticReach.get(name)?.has(norm) === true || hasGates);
    if (canProbeNarrow && meta.probeCtx?.pending.has(name) === true) {
      wantProbe.push(entry);
      continue;
    }
    if (estMsOf(meta.timings, ps) >= SLOW_SUITE_MS && (canProbeNarrow || canLcovSkip)) {
      const seen = (meta.lazyDemand.get(name) ?? 0) + 1;
      meta.lazyDemand.set(name, seen);
      if (seen >= (canProbeNarrow ? 1 : 2) && ctx.remaining() > 1) {
        wantProbe.push(entry);
        continue;
      }
    }
    runMutated.push(entry);
  }
  if (narrowedReady.length > 0) {
    const fastStep = await runSuiteList(ctx, narrowedReady, narrowedReady.length);
    if (fastStep === "killed" || fastStep === "elsewhere") return fastStep;
  }
  const controller = new AbortController();
  let resolveHelpers = () => {};
  const { slowChunks, fastChunks } = splitVerifyChunks(runMutated, ctx, meta.timings);
  const pool: StealPool = {
    place,
    state,
    ctx,
    meta,
    slowChunks,
    fastChunks,
    controller,
    outcome: "survived",
    activeHelpers: 0,
    onFinish: () => {
      if (pool.activeHelpers === 0) resolveHelpers();
    },
  };
  const record = (res: "killed" | "survived" | "elsewhere") => {
    if (res === "survived") return;
    pool.outcome = res;
    controller.abort();
  };
  const waitHelpers = () =>
    new Promise<void>((done) => {
      resolveHelpers = done;
      if (pool.activeHelpers === 0) done();
    });
  const tasks: Promise<void>[] = [];
  if (poolHasWork(pool)) {
    hub.pools.push(pool);
    hub.notify();
    tasks.push(drainOwnerPool(pool, hub, record, waitHelpers));
  }
  if (wantProbe.length > 0) {
    tasks.push(
      runPool(wantProbe, Math.min(2, wantProbe.length), controller.signal, (slow) =>
        runDeferredProbe({ place, state, slow, ctx, norm, mutant, meta, controller, record }),
      ),
    );
  }
  await Promise.all(tasks);
  return pool.outcome;
}

async function runSingleMutant(req: {
  readonly root: string;
  readonly realRoot: string;
  readonly place: Place;
  readonly worker: WorkerSlot;
  readonly state: PlaceState;
  readonly verifyBase: WorkerSlot | null;
  readonly mutant: ReturnType<typeof collectMutantTasks>[number]["mutant"];
  readonly job: Job;
  readonly original: string;
  readonly yields: Map<string, { readonly runs: number; readonly kills: number }>;
  readonly settings: Settings;
  readonly runTarget: ReturnType<typeof createTargetStore>;
  readonly meta: ReachMeta;
  readonly hub: StealHub;
  readonly spare: () => number;
  readonly burst: () => number;
  readonly remaining: () => number;
  readonly unstarted: () => number;
  readonly hasLiveLocal: () => boolean;
}): Promise<"elsewhere" | Record<string, boolean | null>> {
  const { root, realRoot, place, worker, state, mutant, job, original, yields, settings, meta, hub } = req;
  const mutated = original.slice(0, mutant.start) + mutant.text + original.slice(mutant.end);
  if (!(await applyMutant(worker, mutant.file, mutated))) return "elsewhere";
  const killed: Record<string, boolean | null> = Object.fromEntries(
    Object.keys(job.suites).map((n) => [n, null]),
  );
  const allEntries = Object.entries(job.suites);
  const effectiveTimes = worker.sameOs ? new Map([...meta.sharedTimes, ...state.times]) : state.times;
  const { baselined, rankOf } = orderSuitesForMutant({
    entries: allEntries,
    times: effectiveTimes,
    yields,
    file: mutant.file,
    fn: mutant.fn,
    stopAtKill: settings.stopAtKill,
  });
  const baselinedNames = new Set(baselined.map(([n]) => n));
  const unseeded = allEntries.filter(([n]) => !baselinedNames.has(n));
  const norm = normRel(root, mutant.file, realRoot);
  const runnable = filterRunnable({ entries: baselined, state, worker, norm, mutant, killed, reach: meta });
  const proven = runnable.filter(({ name }) => rankOf(name) <= 1).length;
  const probeCount = proven > 0 ? proven : Math.min(PROBE_LIMIT, runnable.length);
  const ctx: SuiteRunContext = {
    worker,
    base: req.verifyBase,
    file: mutant.file,
    fn: mutant.fn,
    killed,
    yields,
    settings,
    runTarget: req.runTarget,
    spare: req.spare,
    burst: req.burst,
    remaining: req.remaining,
    unstarted: req.unstarted,
    hasLiveLocal: req.hasLiveLocal,
    mutantSource: { text: mutated, original },
  };
  let failedElsewhere = false;
  try {
    let step = await runSuiteList(ctx, runnable, probeCount);
    if (step === "survived" && unseeded.length > 0 && settings.stopAtKill && state.baseWorker !== null) {
      step = await runLazyRemaining({ place, state, unseeded, ctx, norm, mutant, meta, hub });
    }
    if (step === "elsewhere") {
      failedElsewhere = true;
      return "elsewhere";
    }
  } finally {
    if (!failedElsewhere) await restoreMutant(worker, mutant.file, original);
  }
  return killed;
}

function initSharedRun(req: {
  readonly root: string;
  readonly activeJobs: readonly Job[];
  readonly workers: readonly WorkerSlot[];
  readonly baseClone: string | null;
  readonly clonesPrefix: string;
  readonly mutants: readonly ProbeMutant[];
}) {
  const { root, activeJobs, workers, baseClone, clonesPrefix, mutants } = req;
  const realRoot = realpathSync(root);
  const originals = new Map(activeJobs.map(({ file }) => [file, readFileSync(join(root, file), "utf8")]));
  const suites = new Map(activeJobs.flatMap((job) => Object.entries(job.suites)));
  const spawnerGates = spawnerGatesFor(
    realRoot,
    activeJobs.map(({ file }) => normRel(root, file, realRoot)),
  );
  const probeCtx = initProbeFromBase({
    root,
    realRoot,
    baseClone,
    clonesPrefix,
    mutants,
    originals,
    spawnerGates,
  });
  const meta: ReachMeta = {
    timings: timingsOf(realRoot),
    ...indexActiveSuites(root, realRoot, suites),
    spawnerGates,
    totalSuites: suites.size,
    sharedCov: new Map(),
    sharedTimes: new Map(),
    lazyDemand: new Map(),
    probeCtx,
  };
  const verifyBase: WorkerSlot | null =
    baseClone === null ? null : { place: { slots: 1 }, clone: baseClone, away: false, sameOs: true };
  const sharedBase: PlaceState | null =
    verifyBase === null
      ? null
      : {
          times: new Map(),
          coverage: new Map(),
          pending: new Map(),
          baseWorker: verifyBase,
          unavailable: null,
        };
  return {
    realRoot,
    originals,
    suites,
    meta,
    verifyBase,
    sharedBase,
    localSlots: workers.filter((w) => !w.away).length,
    states: new Map<Place, PlaceState>(),
    yields: new Map<string, { readonly runs: number; readonly kills: number }>(),
  };
}

export async function runMutants(root: string, jobs: readonly Job[], settings: Settings) {
  const done = new Map(jobs.map(({ out }) => [out, new Set(resultsOf(out).map(({ id }) => id))]));
  const held = [...done.values()].reduce((sum, ids) => sum + ids.size, 0);
  const tasks = collectMutantTasks(root, jobs, done);
  if (tasks.length === 0) return { read: 0, held, unrun: 0 };
  const activeJobs = [...new Set(tasks.map(({ job }) => job))];
  const { places, workers, baseClone, hostByName, commit, pin } = await workersFor(root, settings);
  const { realRoot, originals, suites, meta, verifyBase, sharedBase, localSlots, states, yields } =
    initSharedRun({
      root,
      activeJobs,
      workers,
      baseClone,
      clonesPrefix: settings.clones,
      mutants: tasks.map(({ mutant }) => mutant),
    });
  const runTarget = createTargetStore(root, verdict);
  const firstRemote = places.find((p) => p.remote !== undefined);
  const bgAbort = new AbortController();
  const [livePlaces, openRemotes, bgTasks]: [Set<Place>, RemoteHost[], Promise<void>[]] = [new Set(), [], []];
  let [unstartedTasks, remainingTasks, read] = [tasks.length, tasks.length, 0];
  const hub = createStealHub();
  const spare = () => Math.max(1, localSlots - Math.min(localSlots, remainingTasks) + 1);
  const burst = () =>
    remainingTasks <= 1 ? Math.max(localSlots, Math.min(6, Math.floor(availableParallelism() / 2))) : spare();
  const qualifyArgs = {
    root,
    sharedBase,
    localSlots,
    suites,
    settings,
    meta,
    states,
    hostByName,
    commit,
    pin,
    openRemotes,
    bgTasks,
    bgSignal: bgAbort.signal,
  };
  const runMutantArgs = {
    root,
    realRoot,
    verifyBase,
    yields,
    settings,
    runTarget,
    meta,
    hub,
    spare,
    burst,
    remaining: () => remainingTasks,
    unstarted: () => unstartedTasks,
    hasLiveLocal: () => places.some((p) => p.remote === undefined && livePlaces.has(p)),
  };
  try {
    const { unrun, refused } = await spread(places, tasks, {
      qualify: async ({ place }) => {
        const placeSeats = workers.filter((w) => w.place === place);
        const why = await qualifyPlace({
          ...qualifyArgs,
          place,
          placeSeats,
          primaryRemote: place === firstRemote,
        });
        if (why === null) livePlaces.add(place);
        return why;
      },
      halt: () => Date.now() >= settings.deadline,
      run: async ({ mutant, job }, { place, index }) => {
        const [worker, state] = [workers[index], states.get(place)];
        if (worker === undefined || state === undefined) throw new Error(`no copy for seat ${String(index)}`);
        unstartedTasks -= 1;
        const killed = await runSingleMutant({
          ...runMutantArgs,
          place,
          worker,
          state,
          mutant,
          job,
          original: originals.get(mutant.file) ?? "",
        });
        if (killed === "elsewhere") {
          unstartedTasks += 1;
          livePlaces.delete(place);
          hub.notify();
          console.error(`${place.remote ?? "here"} gave no verdict, so takes no more mutants`);
          return "elsewhere";
        }
        const { id, file, line, label } = mutant;
        appendFileSync(job.out, `${JSON.stringify({ id, file, line, label, killed })}\n`);
        remainingTasks -= 1;
        read += 1;
        hub.notify();
        await helpSteal({
          worker,
          place,
          hub,
          livePlaces,
          shouldContinue: () => unstartedTasks === 0 && remainingTasks > 0 && Date.now() < settings.deadline,
        });
        return "done";
      },
    });
    if (refused.length === places.length) throw new Error(refused.join("\n"));
    for (const why of refused) console.error(`${why}; it takes no mutants`);
    return { read, held, unrun: unrun.length };
  } finally {
    bgAbort.abort();
    hub.notify();
    await Promise.allSettled([...openRemotes.map((r) => r.close()), ...bgTasks]);
    closeProbeContext(meta.probeCtx);
    if (baseClone !== null) rmSync(baseClone, { recursive: true, force: true });
  }
}

function report(args: CommandArgs, results: readonly string[]): number {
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
  const stale = ledger.slice(1).filter((r) => {
    const [f = "", , src = ""] = r.split("\t");
    return !sourceOf(f).some((l) => l.trim() === src);
  });
  for (const r of stale) {
    console.error(`ledger row matches no line of its file: ${r.split("\t").slice(0, 3).join("  ")}`);
  }
  const before = args.value("before");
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
  if (rest.length === 0) return args.die(USAGE);
  if (sub === "list") {
    for (const file of rest) console.log(`${file}\t${String(mutantsOf(first, file).length)}`);
    return;
  }
  if (sub !== "run") return args.die(USAGE);
  const out = args.required("out");
  const suites = parseJsonAs<Record<string, string[]>>(readFileSync(args.required("suites"), "utf8"));
  const only = args.value("only");
  const ids = only === null ? undefined : new Set(linesOf(only));
  const deadline = args.time("until") ?? Number.POSITIVE_INFINITY;
  const exclude = new Set(args.list("exclude").flatMap((item) => item.split(",").filter(Boolean)));
  const [jobs, local, seconds] = [
    args.int("jobs") ?? undefined,
    args.int("local") ?? undefined,
    args.int("timeout") ?? 300,
  ];
  if (jobs !== undefined && jobs <= 0) args.die(`--jobs must be positive: ${String(jobs)}`);
  if (local !== undefined && local < 0) args.die(`--local must be non-negative: ${String(local)}`);
  if (seconds <= 0) args.die(`--timeout must be positive: ${String(seconds)}`);
  let ran: Awaited<ReturnType<typeof runMutants>>;
  try {
    ran = await runMutants(
      first,
      rest.map((file) => ({ file, out, suites, ...keyIfDefined("ids", ids) })),
      {
        fleet: args.flag("fleet"),
        jobs,
        local,
        stopAtKill: args.flag("stop-at-kill"),
        seconds,
        deadline,
        clones: args.value("clones") ?? out,
        ...keysIf(exclude.size > 0, () => ({ exclude })),
      },
    );
  } catch (error) {
    return args.die(errorMessage(error));
  }
  console.log(`${String(ran.read)} mutants run, ${String(ran.held)} held before`);
  if (ran.unrun > 0) {
    const why =
      Date.now() >= deadline ? ` at ${new Date(deadline).toISOString()}` : ", since no place gave a verdict";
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
