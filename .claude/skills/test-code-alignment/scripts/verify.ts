import type { Host, Place } from "#tools/runs/host-config.ts";
import { type ProbeContext, probeLocalSeed, resolveProbePlan } from "./probe.ts";
import { applyMutant, openRemoteHost, type RemoteHost, restoreMutant, verdict } from "./remote.ts";
import {
  baselineItems,
  type createTargetStore,
  ensureItemBaseline,
  estMsOf,
  failingTarget,
  fastestEntry,
  packByMs,
  type PlaceState,
  runBaselineItems,
  seedEntries,
  type SuiteCov,
  type SuiteEntry,
  type TargetSuite,
  type WorkerSlot,
} from "./runner.ts";
import type { SpawnerGate } from "./shared.ts";

export interface SuiteRunContext {
  readonly worker: WorkerSlot;
  readonly base: WorkerSlot | null;
  readonly file: string;
  readonly fn: string;
  readonly killed: Record<string, boolean | null>;
  readonly yields: Map<string, { readonly runs: number; readonly kills: number }>;
  readonly settings: { readonly stopAtKill: boolean; readonly seconds: number };
  readonly runTarget: ReturnType<typeof createTargetStore>;
  readonly spare: () => number;
  readonly burst: () => number;
  readonly remaining: () => number;
  readonly unstarted: () => number;
  readonly hasLiveLocal: () => boolean;
  readonly mutantSource: { readonly text: string; readonly original: string };
}

export interface ReachMeta {
  readonly timings: ReadonlyMap<string, number>;
  readonly staticReach: ReadonlyMap<string, ReadonlySet<string>>;
  readonly spawners: ReadonlySet<string>;
  readonly spawnerGates?: ReadonlyMap<string, readonly SpawnerGate[]>;
  readonly totalSuites: number;
  readonly sharedCov: Map<string, SuiteCov>;
  readonly sharedTimes: Map<string, number | null>;
  readonly lazyDemand: Map<string, number>;
  readonly probeCtx: ProbeContext | null;
}

export interface StealPool {
  readonly place: Place;
  readonly state: PlaceState;
  readonly ctx: SuiteRunContext;
  readonly meta: ReachMeta;
  readonly slowChunks: SuiteEntry[][];
  readonly fastChunks: SuiteEntry[][];
  readonly controller: AbortController;
  outcome: "killed" | "survived" | "elsewhere";
  activeHelpers: number;
  readonly onFinish: () => void;
}

export interface StealHub {
  readonly pools: StealPool[];
  readonly notify: () => void;
  readonly wait: () => Promise<void>;
}

const [STEAL_CHUNK_MS, STEAL_CHUNK_SIZE, SLOW_STEAL_MS] = [5000, 6, 15_000];

export const parallelFlags = (files: number, workers: number): readonly string[] =>
  files > 1 && workers > 1 ? [`--parallel=${String(Math.min(files, workers))}`] : [];

export const bumpYield = (
  yields: Map<string, { readonly runs: number; readonly kills: number }>,
  file: string,
  fn: string,
  name: string,
  hit: boolean,
) => {
  for (const key of [`${file}\0${name}`, `${file}\0${fn}\0${name}`]) {
    const p = yields.get(key) ?? { runs: 0, kills: 0 };
    yields.set(key, { runs: p.runs + 1, kills: p.kills + Number(hit) });
  }
};

const yieldKillsOf = (ctx: SuiteRunContext, name: string) =>
  (ctx.yields.get(`${ctx.file}\0${ctx.fn}\0${name}`)?.kills ?? 0) +
  (ctx.yields.get(`${ctx.file}\0${name}`)?.kills ?? 0);

export const baselineOptsOf = (ctx: SuiteRunContext, meta: ReachMeta) => ({
  seconds: ctx.settings.seconds,
  spawners: meta.spawners,
  totalSuites: meta.totalSuites,
  runVerdict: verdict,
  sharedCov: meta.sharedCov,
  sharedTimes: meta.sharedTimes,
});

async function confirmSuspect(req: {
  readonly place: Place;
  readonly state: PlaceState;
  readonly suspect: SuiteEntry;
  readonly soloAlready: boolean;
  readonly ctx: SuiteRunContext;
  readonly meta: ReachMeta;
  readonly runner: WorkerSlot;
  readonly signal: AbortSignal;
}): Promise<"killed" | "broken" | "survived" | "elsewhere" | "aborted"> {
  const { place, state, suspect, soloAlready, ctx, meta, runner, signal } = req;
  const [name, paths] = suspect;
  if (!state.times.has(name)) {
    await ensureItemBaseline(
      place,
      state,
      { entries: [suspect], cov: !meta.spawners.has(name) },
      baselineOptsOf(ctx, meta),
    );
  }
  if (signal.aborted) return "aborted";
  if (state.unavailable !== null) return "elsewhere";
  if (state.times.get(name) === null) return "broken";
  if (soloAlready) {
    ctx.killed[name] = true;
    return "killed";
  }
  const ms = state.times.get(name) ?? 0;
  const budget = Math.min(ctx.settings.seconds, 30 + Math.ceil(ms / 100));
  const said = await ctx.runTarget(
    { worker: runner, base: ctx.base, file: ctx.file, fn: ctx.fn },
    { name, paths, ms },
    budget,
    signal,
  );
  if (signal.aborted) return "aborted";
  if (said === "elsewhere") return "elsewhere";
  ctx.killed[name] = said;
  return said === true ? "killed" : "survived";
}

export function canProbeFile(
  reach: {
    readonly staticReach: ReadonlyMap<string, ReadonlySet<string>>;
    readonly spawners: ReadonlySet<string>;
    readonly spawnerGates?: ReadonlyMap<string, readonly SpawnerGate[]>;
    readonly probeCtx: ProbeContext | null;
  },
  name: string,
  norm: string,
): boolean {
  if (reach.probeCtx === null) return false;
  if (reach.staticReach.get(name)?.has(norm) === true) {
    return !reach.probeCtx.sandboxedFiles.has(norm) || !reach.spawners.has(name);
  }
  if (!reach.probeCtx.spawnerBacked.has(norm)) return false;
  const gates = reach.spawnerGates?.get(norm);
  return (
    gates !== undefined &&
    gates.length > 0 &&
    gates.every(({ host }) => reach.staticReach.get(name)?.has(host) === true)
  );
}

export function filterRunnable(req: {
  readonly entries: readonly SuiteEntry[];
  readonly state: PlaceState;
  readonly worker: WorkerSlot;
  readonly norm: string;
  readonly mutant: { readonly id: string; readonly line: number; readonly fnOnly: boolean };
  readonly killed: Record<string, boolean | null>;
  readonly reach: {
    readonly staticReach: ReadonlyMap<string, ReadonlySet<string>>;
    readonly spawners: ReadonlySet<string>;
    readonly spawnerGates?: ReadonlyMap<string, readonly SpawnerGate[]>;
    readonly sharedCov: Map<string, SuiteCov>;
    readonly sharedTimes: Map<string, number | null>;
    readonly probeCtx: ProbeContext | null;
  };
}): TargetSuite[] {
  const { entries, state, worker, norm, mutant, killed, reach } = req;
  const out: TargetSuite[] = [];
  for (const [name, paths] of entries) {
    const ms = state.times.get(name) ?? (worker.sameOs ? (reach.sharedTimes.get(name) ?? null) : null);
    if (ms === null) continue;
    if (worker.sameOs && reach.probeCtx !== null && canProbeFile(reach, name, norm)) {
      const plan = resolveProbePlan({
        ctx: reach.probeCtx,
        suiteName: name,
        normFile: norm,
        isSpawner: reach.spawners.has(name),
        mutantId: mutant.id,
        paths,
      });
      if (plan === "skip") {
        killed[name] = false;
        continue;
      }
      if (plan !== "unprobed") {
        out.push({ name, paths, ms, ...(plan === "full" ? {} : { probePlan: plan }) });
        continue;
      }
    }
    const covMap = worker.away ? (worker.sameOs ? reach.sharedCov : undefined) : state.coverage;
    const suiteCov = covMap?.get(name);
    const cov = suiteCov?.get(norm);
    const directSkip =
      reach.staticReach.get(name)?.has(norm) === true &&
      cov !== undefined &&
      (cov.unhit.has(mutant.line) || (mutant.fnOnly && !cov.anyHit));
    const gates = reach.spawnerGates?.get(norm);
    const spawnerSkip =
      !directSkip &&
      reach.staticReach.get(name)?.has(norm) !== true &&
      gates !== undefined &&
      gates.length > 0 &&
      gates.every(({ host, lines }) => {
        if (reach.staticReach.get(name)?.has(host) !== true || lines.size === 0) return false;
        const hostCov = suiteCov?.get(host);
        return hostCov !== undefined && [...lines].every((line) => hostCov.unhit.has(line));
      });
    if (!reach.spawners.has(name) && (directSkip || spawnerSkip)) {
      killed[name] = false;
    } else {
      out.push({ name, paths, ms });
    }
  }
  return out;
}

export async function runVerifyBatch(req: {
  readonly place: Place;
  readonly state: PlaceState;
  readonly entries: readonly SuiteEntry[];
  readonly ctx: SuiteRunContext;
  readonly meta: ReachMeta;
  readonly controller: AbortController;
  readonly runner: WorkerSlot;
  readonly allowParallel?: boolean;
}): Promise<"killed" | "survived" | "elsewhere"> {
  const { place, state, ctx, meta, controller, runner, allowParallel = false } = req;
  const workers = !allowParallel || runner.away ? 1 : ctx.burst();
  const todo = req.entries.toSorted(
    ([an, a], [bn, b]) =>
      yieldKillsOf(ctx, bn) - yieldKillsOf(ctx, an) || estMsOf(meta.timings, a) - estMsOf(meta.timings, b),
  );
  while (todo.length > 0 && !controller.signal.aborted) {
    const allPaths = todo.flatMap(([, ps]) => ps);
    const { said, output } = await verdict(
      runner,
      allPaths,
      ctx.settings.seconds,
      parallelFlags(allPaths.length, workers),
      controller.signal,
    );
    if (controller.signal.aborted) return "survived";
    if (said === "elsewhere") return "elsewhere";
    if (said === false) {
      for (const [name] of todo) {
        ctx.killed[name] = false;
        bumpYield(ctx.yields, ctx.file, ctx.fn, name, false);
      }
      return "survived";
    }
    const hitPath = said === true ? failingTarget(allPaths, output).path : null;
    const suspect =
      todo.length === 1 && said === true
        ? (todo[0] ?? null)
        : hitPath === null
          ? null
          : (todo.find(([, ps]) => ps.includes(hitPath)) ?? null);
    if (suspect !== null) {
      const check = await confirmSuspect({
        place,
        state,
        suspect,
        soloAlready: todo.length === 1,
        ctx,
        meta,
        runner,
        signal: controller.signal,
      });
      if (check === "aborted") return "survived";
      if (check === "killed" || check === "elsewhere") {
        if (check === "killed") bumpYield(ctx.yields, ctx.file, ctx.fn, suspect[0], true);
        return check;
      }
      const idx = todo.indexOf(suspect);
      if (idx !== -1) todo.splice(idx, 1);
      if (check === "broken") continue;
    }
    for (const entry of todo) {
      const check = await confirmSuspect({
        place,
        state,
        suspect: entry,
        soloAlready: false,
        ctx,
        meta,
        runner,
        signal: controller.signal,
      });
      if (check === "aborted") return "survived";
      if (check === "killed" || check === "elsewhere") {
        if (check === "killed") bumpYield(ctx.yields, ctx.file, ctx.fn, entry[0], true);
        return check;
      }
    }
    return "survived";
  }
  return "survived";
}

export function splitVerifyChunks(
  entries: readonly SuiteEntry[],
  ctx: SuiteRunContext,
  timings: ReadonlyMap<string, number>,
): { readonly slowChunks: SuiteEntry[][]; readonly fastChunks: SuiteEntry[][] } {
  const [slow, fast]: [SuiteEntry[], SuiteEntry[]] = [[], []];
  for (const e of entries) {
    if (yieldKillsOf(ctx, e[0]) === 0 && estMsOf(timings, e[1]) >= SLOW_STEAL_MS) slow.push(e);
    else fast.push(e);
  }
  slow.sort(([, a], [, b]) => estMsOf(timings, b) - estMsOf(timings, a));
  fast.sort(
    ([an, a], [bn, b]) =>
      yieldKillsOf(ctx, bn) - yieldKillsOf(ctx, an) || estMsOf(timings, a) - estMsOf(timings, b),
  );
  const fastChunks = packByMs(
    fast,
    ([, ps]) => Math.max(250, estMsOf(timings, ps)),
    STEAL_CHUNK_SIZE,
    STEAL_CHUNK_MS,
  );
  return { slowChunks: slow.map((e) => [e]), fastChunks };
}

const canSteal = (pool: StealPool, runner: WorkerSlot): boolean =>
  pool.fastChunks.length > 0 || (pool.slowChunks.length > 0 && (!runner.away || !pool.ctx.hasLiveLocal()));

function claimChunk(
  pool: StealPool,
  runner: WorkerSlot,
  deferSlow: boolean,
): { readonly chunk: SuiteEntry[]; readonly slow: boolean } | null {
  const preferSlow = !runner.away && pool.ctx.unstarted() === 0;
  if (preferSlow && pool.slowChunks.length > 0) {
    const chunk = pool.slowChunks.shift();
    if (chunk !== undefined) return { chunk, slow: true };
  }
  if (pool.fastChunks.length > 0) {
    const chunk = pool.fastChunks.shift();
    if (chunk !== undefined) return { chunk, slow: false };
  }
  if (pool.slowChunks.length > 0 && !deferSlow) {
    const chunk = pool.slowChunks.shift();
    if (chunk !== undefined) return { chunk, slow: true };
  }
  return null;
}

export const poolHasWork = (pool: StealPool): boolean =>
  pool.fastChunks.length > 0 || pool.slowChunks.length > 0;

export function createStealHub(): StealHub {
  let waiters: (() => void)[] = [];
  return {
    pools: [],
    notify: () => {
      const list = waiters;
      waiters = [];
      for (const wake of list) wake();
    },
    wait: () =>
      new Promise<void>((settle) => {
        waiters.push(settle);
      }),
  };
}

export async function drainOwnerPool(
  pool: StealPool,
  hub: StealHub,
  record: (res: "killed" | "survived" | "elsewhere") => void,
  waitHelpers: () => Promise<void>,
): Promise<void> {
  const { place, state, ctx, meta, controller } = pool;
  try {
    for (;;) {
      while (!controller.signal.aborted) {
        const taken = claimChunk(pool, ctx.worker, false);
        if (taken === null) break;
        record(
          await runVerifyBatch({
            place,
            state,
            entries: taken.chunk,
            ctx,
            meta,
            controller,
            runner: ctx.worker,
            allowParallel: pool.activeHelpers === 0 && !poolHasWork(pool),
          }),
        );
      }
      if (pool.activeHelpers === 0) break;
      await waitHelpers();
      if (controller.signal.aborted || !poolHasWork(pool)) break;
    }
  } finally {
    const idx = hub.pools.indexOf(pool);
    if (idx !== -1) hub.pools.splice(idx, 1);
    hub.notify();
  }
}

export async function helpSteal(req: {
  readonly worker: WorkerSlot;
  readonly place: Place;
  readonly hub: StealHub;
  readonly livePlaces: Set<Place>;
  readonly shouldContinue: () => boolean;
}): Promise<void> {
  const { worker, place, hub, livePlaces, shouldContinue } = req;
  while (shouldContinue() && livePlaces.has(place)) {
    const pool = hub.pools.find(
      (p) =>
        canSteal(p, worker) &&
        !p.controller.signal.aborted &&
        worker.sameOs === p.ctx.worker.sameOs &&
        p.state.unavailable === null,
    );
    if (pool === undefined) {
      await hub.wait();
      continue;
    }
    const taken = claimChunk(pool, worker, worker.away && pool.ctx.hasLiveLocal());
    if (taken === null) {
      await hub.wait();
      continue;
    }
    pool.activeHelpers += 1;
    let helperDead = false;
    const putBack = () => {
      (taken.slow ? pool.slowChunks : pool.fastChunks).unshift(taken.chunk);
      helperDead = true;
      livePlaces.delete(place);
      hub.notify();
    };
    try {
      if (!(await applyMutant(worker, pool.ctx.file, pool.ctx.mutantSource.text))) {
        putBack();
        break;
      }
      try {
        const res = await runVerifyBatch({
          place: pool.place,
          state: pool.state,
          entries: taken.chunk,
          ctx: pool.ctx,
          meta: pool.meta,
          controller: pool.controller,
          runner: worker,
        });
        if (res === "elsewhere") {
          putBack();
          break;
        }
        if (res === "killed") {
          pool.outcome = "killed";
          pool.controller.abort();
        }
      } finally {
        if (!helperDead) await restoreMutant(worker, pool.ctx.file, pool.ctx.mutantSource.original);
      }
    } finally {
      pool.activeHelpers -= 1;
      pool.onFinish();
    }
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
