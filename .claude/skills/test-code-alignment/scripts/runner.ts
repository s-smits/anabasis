import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe } from "#src/meta/git.ts";
import { availableParallelism } from "#src/meta/os.ts";
import { join } from "#src/meta/path.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import {
  benchesForRoot,
  checkHost,
  checkPlaces,
  checkSlots,
  fleetPlaces,
  type Host,
  hostsFor,
  namedPlaces,
  type Place,
} from "#tools/runs/host-config.ts";
import { liveLoads } from "#tools/runs/load.ts";
import type { ProbeStep } from "./probe.ts";
import type { RemoteHost } from "./remote.ts";
import { parseLcov } from "./shared.ts";

export interface TargetSuite {
  readonly name: string;
  readonly paths: readonly string[];
  readonly ms: number;
  readonly probePlan?: readonly ProbeStep[];
}
export type SuiteCov = ReadonlyMap<string, { readonly unhit: ReadonlySet<number>; readonly anyHit: boolean }>;
export type SuiteEntry = readonly [string, readonly string[]];
export interface BaselineItem {
  readonly entries: readonly SuiteEntry[];
  readonly cov: boolean;
}
export interface WorkerSlot {
  readonly place: Place;
  readonly clone: string;
  readonly away: boolean;
  readonly sameOs: boolean;
  remoteHost?: RemoteHost;
  remoteSlot?: number;
}
export interface PlaceState {
  readonly times: Map<string, number | null>;
  readonly coverage: Map<string, SuiteCov>;
  readonly pending: Map<string, Promise<void>>;
  readonly baseWorker: WorkerSlot | null;
  unavailable: string | null;
}
type VerdictOutcome = {
  readonly said: boolean | null | "elsewhere";
  readonly output: string;
};
export type RunVerdict = (
  worker: WorkerSlot,
  paths: readonly string[],
  seconds: number,
  flags?: readonly string[],
  signal?: AbortSignal,
) => Promise<VerdictOutcome>;
interface KillerEntry {
  readonly path: string;
  readonly pattern: string | null;
  kills: number;
  misses: number;
  blacklisted: boolean;
}
interface TargetState {
  readonly root: string;
  readonly runVerdict: RunVerdict;
  readonly multiCache: Map<string, boolean>;
  readonly targets: Map<string, KillerEntry[]>;
  readonly splitMisses: Map<string, number>;
  readonly isolated: Map<string, boolean>;
  readonly isoPending: Map<string, Promise<boolean>>;
}
interface RunCtx {
  readonly worker: WorkerSlot;
  readonly base: WorkerSlot;
  readonly file: string;
  readonly fn: string;
}

const TEST_CALL_RE = /\b(?:it|test)(?:\.(?:only|skip|concurrent|todo|each))?\s*\(/gu;
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/gu;
const FAIL_LINE_RE = /^(?:\(fail\) |\(error\) |error:|# Unhandled error)/u;
const FAIL_LABEL_RE = /^\(fail\) (?<label>.+?)(?: \[\d+(?:\.\d+)?m?s\])?$/u;
export const [BATCH_SIZE, SLOW_SUITE_MS, BASE_BATCH_MS, UNKNOWN_EST_MS] = [8, 5000, 10_000, 2500];
const [TARGET_MIN_MS, MAX_TARGETS, LOAD_WAIT_MS] = [250, 3, 5000];
const GIT_COMMIT = [
  "-c",
  "user.email=mutate@local",
  "-c",
  "user.name=mutate",
  "-c",
  "commit.gpgsign=false",
  "commit",
  "--no-verify",
  "-q",
  "-m",
  "clone",
];

export function copyClone(
  root: string,
  dest: string,
  opts: { readonly ignored: ReadonlySet<string>; readonly gitDir: string | null; readonly away: boolean },
) {
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(root)) {
    if (name === ".git") {
      if (opts.away && opts.gitDir !== null) writeFileSync(join(dest, name), `gitdir: ${opts.gitDir}\n`);
    } else if (!opts.ignored.has(name) && !opts.ignored.has(`${name}/`)) {
      cpSync(join(root, name), join(dest, name), { recursive: true, verbatimSymlinks: true });
    }
  }
  if (!opts.away && opts.gitDir !== null) {
    gitMaybe(dest, "init", "-q");
    gitMaybe(dest, "add", "-A");
    gitMaybe(dest, ...GIT_COMMIT);
  }
}

export function slotsForLoad(baseSlots: number, busy: number): number {
  if (busy <= 0.25) return Math.min(6, Math.max(4, baseSlots * 3));
  if (busy <= 0.5) return Math.min(5, Math.max(3, baseSlots * 2));
  if (busy <= 0.75) return Math.max(2, baseSlots);
  if (busy < 0.9) return 1;
  return 0;
}

async function loadAwarePlaces(
  root: string,
  opts: { readonly excluded: ReadonlySet<string>; readonly local: number | undefined },
) {
  const known = hostsFor(root);
  let benches: ReturnType<typeof benchesForRoot>;
  try {
    benches = benchesForRoot(root);
  } catch {
    benches = [];
  }
  const benched = new Set(benches.flatMap((b) => (b.host === undefined ? [] : [b.host.name])));
  const eligible = known.filter((h) => !opts.excluded.has(h.name) && !benched.has(h.name));
  if (eligible.length === 0) return null;
  const { order, silent } = await liveLoads([undefined, ...eligible], LOAD_WAIT_MS);
  const answeringRemotes = order.filter((r) => r.host !== undefined);
  if (answeringRemotes.length === 0) return null;
  const localRead = order.find((r) => r.host === undefined);
  const localSystem = localRead?.system ?? "";
  const hostSystem = new Map(
    answeringRemotes.flatMap((r) => (r.host === undefined ? [] : [[r.host.name, r.system] as const])),
  );
  const hostByName = new Map(
    answeringRemotes.flatMap((r) => (r.host === undefined ? [] : [[r.host.name, r.host] as const])),
  );
  const remotes: Place[] = answeringRemotes.flatMap((r) => {
    const slots = r.host === undefined ? 0 : slotsForLoad(checkSlots(r.host), r.busy);
    return r.host !== undefined && slots > 0 ? [{ remote: r.host.name, slots }] : [];
  });
  const localBase = Math.max(2, Math.floor(availableParallelism() / 4));
  const localSlots = opts.local ?? (localRead === undefined ? 0 : slotsForLoad(localBase, localRead.busy));
  const here: Place[] = localSlots > 0 ? [{ slots: localSlots }] : [];
  let places = [...here, ...remotes];
  if (places.length === 0) {
    const cool = order.find((r) => r.host !== undefined || opts.local !== 0);
    if (cool === undefined) return null;
    const one: Place = cool.host === undefined ? { slots: 1 } : { remote: cool.host.name, slots: 1 };
    places = [one];
    if (one.remote === undefined) here.push(one);
  }
  const quiet = silent.length === 0 ? "" : ` (offline: ${silent.join(", ")})`;
  console.error(`mutants run on ${namedPlaces(places)} at once${quiet}`);
  return { places, here, hostSystem, hostByName, localSystem };
}

export async function resolvePlaces(
  root: string,
  opts: {
    readonly fleet: boolean;
    readonly jobs: number | undefined;
    readonly local: number | undefined;
    readonly exclude?: ReadonlySet<string>;
  },
) {
  const excluded = opts.exclude ?? new Set<string>();
  const explicit = checkHost()?.trim() ?? "";
  const named = !opts.fleet && !["", "here"].includes(explicit);
  if (named && excluded.has(explicit)) throw new Error(`--exclude excludes the selected host ${explicit}`);
  if ((opts.fleet || explicit === "") && opts.jobs === undefined) {
    try {
      const live = await loadAwarePlaces(root, { excluded, local: opts.local });
      if (live !== null) return live;
    } catch (error) {
      throw new Error(
        `${errorMessage(error)}; ANA_CHECK_HOST=here without --fleet runs every suite on this machine`,
        { cause: error },
      );
    }
  }
  let listed: readonly Place[];
  try {
    listed = (opts.fleet ? fleetPlaces : checkPlaces)(root, opts.jobs).filter(
      ({ remote }) => remote === undefined || !excluded.has(remote),
    );
  } catch (error) {
    throw new Error(
      `${errorMessage(error)}; ANA_CHECK_HOST=here without --fleet runs every suite on this machine`,
      { cause: error },
    );
  }
  const routed = (p: Place) => p.remote !== undefined || named;
  const remotes = listed.filter(routed);
  const here: readonly Place[] =
    opts.local === undefined
      ? remotes.length === 0
        ? listed
        : []
      : opts.local > 0
        ? [{ slots: opts.local }]
        : [];
  const places = [...here, ...remotes];
  if (places.length === 0) throw new Error("no check places remain after --exclude / --local");
  if (places.some(({ remote }) => remote !== undefined)) {
    console.error(`mutants run on ${namedPlaces(places)} at once`);
  }
  return {
    places,
    here,
    hostSystem: new Map<string, string>(),
    hostByName: new Map<string, Host>(),
    localSystem: "",
  };
}

const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;
const placeSuffix = (s: WorkerSlot) => (s.place.remote === undefined ? "" : ` on ${s.place.remote}`);
const isoKey = (suite: string, paths: readonly string[], flags: readonly string[]) =>
  `${suite}\0${paths.join(",")}\0${flags.join("\0")}`;
export const estMsOf = (timings: ReadonlyMap<string, number>, paths: readonly string[]) =>
  paths.reduce((sum, p) => sum + (timings.get(p.replace(/^\.\//u, "")) ?? 0), 0);

export function packByMs<T>(
  items: readonly T[],
  msOf: (item: T) => number,
  maxCount: number,
  capMs: number,
): T[][] {
  const chunks: T[][] = [];
  let cur: T[] = [];
  let sum = 0;
  for (const item of items) {
    const ms = msOf(item);
    if (cur.length > 0 && (cur.length >= maxCount || sum + ms > capMs)) {
      chunks.push(cur);
      cur = [];
      sum = 0;
    }
    cur.push(item);
    sum += ms;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

export function shardByWeight<T>(items: readonly T[], weightOf: (item: T) => number, buckets: number): T[][] {
  if (buckets <= 1 || items.length <= 1) return [[...items]];
  const count = Math.min(buckets, items.length);
  const out: T[][] = Array.from({ length: count }, () => []);
  const loads = Array.from({ length: count }, () => 0);
  const sorted = items.toSorted((a, b) => weightOf(b) - weightOf(a));
  for (const item of sorted) {
    let best = 0;
    for (let i = 1; i < count; i += 1) {
      if ((loads[i] ?? 0) < (loads[best] ?? 0)) best = i;
    }
    out[best]?.push(item);
    loads[best] = (loads[best] ?? 0) + Math.max(100, weightOf(item));
  }
  return out.filter((group) => group.length > 0);
}

export async function runPool<T>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal | undefined,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const count = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (!isAborted(signal)) {
        const next = items[cursor];
        cursor += 1;
        if (next === undefined) return;
        await task(next);
      }
    }),
  );
}

export function fastestEntry(
  entries: readonly SuiteEntry[],
  timings: ReadonlyMap<string, number>,
): readonly SuiteEntry[] {
  const sorted = entries.toSorted(([, a], [, b]) => {
    const [am, bm] = [estMsOf(timings, a), estMsOf(timings, b)];
    return (am > 0 ? am : UNKNOWN_EST_MS) - (bm > 0 ? bm : UNKNOWN_EST_MS);
  });
  return sorted[0] === undefined ? [] : [sorted[0]];
}

export function seedEntries(
  entries: readonly SuiteEntry[],
  timings: ReadonlyMap<string, number>,
  spawners: ReadonlySet<string>,
  count: number,
) {
  const [first, ...rest] = entries;
  if (first === undefined) return [];
  const byFast = ([, a]: SuiteEntry, [, b]: SuiteEntry) => {
    const [am, bm] = [estMsOf(timings, a), estMsOf(timings, b)];
    return (am > 0 ? am : UNKNOWN_EST_MS) - (bm > 0 ? bm : UNKNOWN_EST_MS);
  };
  const fastClean = rest
    .filter(([n, ps]) => !spawners.has(n) && estMsOf(timings, ps) < SLOW_SUITE_MS)
    .toSorted(byFast);
  if (fastClean.length > 0 || !spawners.has(first[0])) return [first, ...fastClean].slice(0, count);
  const fastAny = rest.filter(([, ps]) => estMsOf(timings, ps) < SLOW_SUITE_MS).toSorted(byFast);
  return [first, ...fastAny].slice(0, count);
}

async function runBaselineItem(
  seat: WorkerSlot,
  item: BaselineItem,
  seconds: number,
  canRetry: () => boolean,
  runVerdict: RunVerdict,
) {
  const dir = `${seat.clone}.cov-${crypto.randomUUID()}`;
  const flags = item.cov ? ["--coverage", "--coverage-reporter=lcov", `--coverage-dir=${dir}`] : [];
  const runOnce = async () => {
    if (item.cov) rmSync(dir, { recursive: true, force: true });
    const t0 = Date.now();
    const { said } = await runVerdict(
      seat,
      item.entries.flatMap(([, ps]) => ps),
      seconds,
      flags,
    );
    return { said, elapsed: Date.now() - t0 };
  };
  try {
    let res = await runOnce();
    if (item.entries.length === 1 && res.said !== false && res.said !== "elsewhere" && canRetry()) {
      res = await runOnce();
    }
    const cov: SuiteCov | null =
      res.said === false && item.cov && existsSync(join(dir, "lcov.info"))
        ? new Map(
            [...parseLcov(seat.clone, [readFileSync(join(dir, "lcov.info"), "utf8")])].map(
              ([f, { lines, anyHit }]) => [
                f,
                { unhit: new Set([...lines].flatMap(([l, h]) => (h === 0 ? [l] : []))), anyHit },
              ],
            ),
          )
        : null;
    return { ...res, cov };
  } finally {
    if (item.cov) rmSync(dir, { recursive: true, force: true });
  }
}

export function baselineItems(opts: {
  readonly entries: readonly SuiteEntry[];
  readonly clone: string;
  readonly away: boolean;
  readonly timings: ReadonlyMap<string, number>;
  readonly spawners: ReadonlySet<string>;
  readonly forceSingle: boolean;
  readonly fastFirst?: boolean;
}): BaselineItem[] {
  const { entries, clone, away, timings, spawners, forceSingle, fastFirst = false } = opts;
  if (forceSingle) return entries.map((e) => ({ entries: [e], cov: !away && !spawners.has(e[0]) }));
  const [singles, batchCov, batchNoCov]: [SuiteEntry[], SuiteEntry[], SuiteEntry[]] = [[], [], []];
  for (const entry of entries) {
    const [name, paths] = entry;
    const missing = !paths.every((p) => existsSync(join(clone, p)));
    if (entries.length <= 4 || missing || estMsOf(timings, paths) >= SLOW_SUITE_MS) singles.push(entry);
    else (away || spawners.has(name) ? batchNoCov : batchCov).push(entry);
  }
  const batchMs = ([, ps]: SuiteEntry) => {
    const ms = estMsOf(timings, ps);
    return ms > 0 ? ms : UNKNOWN_EST_MS;
  };
  const pack = (list: readonly SuiteEntry[], cov: boolean): BaselineItem[] =>
    packByMs(list, batchMs, BATCH_SIZE, BASE_BATCH_MS).map((group) => ({ entries: group, cov }));
  const singleItems = singles
    .toSorted(([, a], [, b]) =>
      fastFirst ? estMsOf(timings, a) - estMsOf(timings, b) : estMsOf(timings, b) - estMsOf(timings, a),
    )
    .map((e): BaselineItem => ({ entries: [e], cov: !away && !spawners.has(e[0]) }));
  const batched = [...pack(batchCov, true), ...pack(batchNoCov, false)];
  return fastFirst ? [...batched, ...singleItems] : [...singleItems, ...batched];
}

export async function runBaselineItems(
  seats: readonly WorkerSlot[],
  queue: BaselineItem[],
  state: PlaceState,
  opts: {
    readonly seconds: number;
    readonly spawners: ReadonlySet<string>;
    readonly canRetry: boolean;
    readonly runVerdict: RunVerdict;
    readonly sharedCov?: Map<string, SuiteCov>;
    readonly sharedTimes?: Map<string, number | null>;
  },
) {
  const retries: BaselineItem[] = [];
  const failed: string[] = [];
  const drain = async (work: BaselineItem[]) => {
    const canRetry = () => opts.canRetry && state.unavailable === null;
    await Promise.all(
      seats.map(async (seat) => {
        for (let item = work.shift(); item !== undefined && state.unavailable === null; item = work.shift()) {
          const res = await runBaselineItem(seat, item, opts.seconds, canRetry, opts.runVerdict);
          if (res.said === "elsewhere") {
            work.length = 0;
            state.unavailable = `baseline suite "${item.entries[0]?.[0] ?? ""}" did not pass unmutated (no verdict)${placeSuffix(seat)}`;
          } else if (res.said === false) {
            const each =
              item.entries.length === 1
                ? res.elapsed
                : Math.max(1, Math.round(res.elapsed / item.entries.length));
            for (const [n] of item.entries) {
              state.times.set(n, each);
              opts.sharedTimes?.set(n, each);
              if (res.cov !== null) {
                state.coverage.set(n, res.cov);
                opts.sharedCov?.set(n, res.cov);
              }
            }
          } else if (item.entries.length > 1) {
            for (const e of item.entries) {
              retries.push({ entries: [e], cov: !seat.away && !opts.spawners.has(e[0]) });
            }
          } else {
            const [name = ""] = item.entries[0] ?? [];
            state.times.set(name, null);
            opts.sharedTimes?.set(name, null);
            failed.push(
              `baseline suite "${name}" did not pass unmutated (${res.said === true ? "failed" : "no verdict"})${placeSuffix(seat)}`,
            );
          }
        }
      }),
    );
  };
  await drain(queue);
  if (state.unavailable === null && retries.length > 0) await drain(retries);
  return { failed };
}

export async function ensureItemBaseline(
  place: Place,
  state: PlaceState,
  item: BaselineItem,
  opts: {
    readonly seconds: number;
    readonly spawners: ReadonlySet<string>;
    readonly totalSuites: number;
    readonly runVerdict: RunVerdict;
    readonly sharedCov?: Map<string, SuiteCov>;
    readonly sharedTimes?: Map<string, number | null>;
  },
) {
  const base = state.baseWorker;
  if (base === null) return;
  const fresh = item.entries.filter(([n]) => !state.times.has(n) && !state.pending.has(n));
  if (fresh.length > 0) {
    let release = () => {};
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    for (const [n] of fresh) state.pending.set(n, done);
    try {
      const { failed } = await runBaselineItems([base], [{ entries: fresh, cov: item.cov }], state, {
        seconds: opts.seconds,
        spawners: opts.spawners,
        canRetry: opts.totalSuites > 1,
        runVerdict: opts.runVerdict,
        ...(opts.sharedCov === undefined ? {} : { sharedCov: opts.sharedCov }),
        ...(opts.sharedTimes === undefined ? {} : { sharedTimes: opts.sharedTimes }),
      });
      for (const why of failed) console.error(`${why}; ${place.remote ?? "here"} skips it`);
    } finally {
      for (const [n] of fresh) state.pending.delete(n);
      release();
    }
  }
  const waits = item.entries.flatMap(([n]) => {
    const p = state.pending.get(n);
    return p === undefined ? [] : [p];
  });
  if (waits.length > 0) await Promise.all(waits);
}

function isMultiTestFile(state: TargetState, path: string | undefined): boolean {
  if (path === undefined) return false;
  const cached = state.multiCache.get(path);
  if (cached !== undefined) return cached;
  const abs = join(state.root, path);
  let count = 0;
  if (existsSync(abs)) {
    for (const _ of readFileSync(abs, "utf8").matchAll(TEST_CALL_RE)) {
      count += 1;
      if (count >= 2) break;
    }
  }
  const multi = count >= 2;
  state.multiCache.set(path, multi);
  return multi;
}

export function failingTarget(
  paths: readonly string[],
  output: string,
): { readonly path: string | null; readonly pattern: string | null } {
  const lines = output.split("\n");
  const normalized = paths.map((p) => [p.replace(/^\.\//u, ""), p] as const);
  const byHeader = new Map<string, string>(normalized.map(([rel, orig]) => [`${rel}:`, orig]));
  let active: string | null = null;
  let failedAt = -1;
  let pattern: string | null = null;
  for (const [i, raw] of lines.entries()) {
    const trimmed = raw.trim();
    const headerPath = byHeader.get(trimmed);
    if (headerPath !== undefined && failedAt === -1) active = headerPath;
    if (failedAt === -1 && FAIL_LINE_RE.test(trimmed)) failedAt = i;
    const match = FAIL_LABEL_RE.exec(trimmed);
    if (match !== null) {
      const label = match.groups?.label?.trim() ?? "";
      if (label !== "" && label.length <= 400) {
        pattern = `^${label
          .split(" > ")
          .map((part) => part.replace(REGEX_META_RE, "\\$&"))
          .join("(?: > | )")}$`;
      }
      if (failedAt === -1) failedAt = i;
      break;
    }
  }
  if (failedAt !== -1) {
    for (const raw of lines.slice(failedAt + 1)) {
      const hit = normalized.find(([rel]) => {
        const at = raw.indexOf(`${rel}:`);
        return at === 0 || (at > 0 && ["/", "(", " "].includes(raw[at - 1] ?? ""));
      });
      if (hit !== undefined) return { path: hit[1], pattern };
    }
  }
  return { path: active, pattern };
}

function recordKill(
  state: TargetState,
  who: { readonly file: string; readonly fn: string; readonly suite: string },
  paths: readonly string[],
  output: string,
): void {
  const hit = failingTarget(paths, output);
  const path = hit.path ?? (paths.length === 1 ? (paths[0] ?? null) : null);
  if (path === null) return;
  const upsert = (key: string, pattern: string | null) => {
    const list = state.targets.get(key) ?? [];
    const cur = list.find((e) => e.path === path && e.pattern === pattern);
    if (cur !== undefined) cur.kills += 1;
    else list.push({ path, pattern, kills: 1, misses: 0, blacklisted: false });
    list.sort((a, b) => b.kills - a.kills || a.misses - b.misses);
    state.targets.set(key, list);
  };
  upsert(`${who.file}\0${who.fn}\0${who.suite}`, hit.pattern);
  if (paths.length > 1) upsert(`${who.file}\0*\0${who.suite}`, null);
}

async function verifyIsolated(
  state: TargetState,
  req: {
    readonly base: WorkerSlot;
    readonly suite: string;
    readonly paths: readonly string[];
    readonly flags: readonly string[];
    readonly budget: number;
  },
): Promise<boolean> {
  const key = isoKey(req.suite, req.paths, req.flags);
  const cached = state.isolated.get(key);
  if (cached !== undefined) return cached;
  const inflight = state.isoPending.get(key);
  if (inflight !== undefined) return inflight;
  const run = state
    .runVerdict(req.base, req.paths, req.budget, req.flags)
    .then((res) => {
      const ok = res.said === false;
      state.isolated.set(key, ok);
      return ok;
    })
    .finally(() => {
      state.isoPending.delete(key);
    });
  state.isoPending.set(key, run);
  return run;
}

async function tryPatterns(
  state: TargetState,
  ctx: RunCtx,
  suite: TargetSuite,
  attempt: {
    readonly killerPath: string;
    readonly entries: readonly (KillerEntry & { readonly pattern: string })[];
    readonly budget: number;
    readonly signal: AbortSignal | undefined;
  },
): Promise<boolean | null | "elsewhere" | "fallback"> {
  const { killerPath, entries, budget, signal } = attempt;
  const firstPat = entries[0]?.pattern;
  if (firstPat === undefined) return "fallback";
  const combined = entries.length === 1 ? firstPat : `(?:${entries.map((e) => e.pattern).join("|")})`;
  const flags = ["-t", combined];
  if (state.isolated.get(isoKey(suite.name, [killerPath], flags)) === false) return "fallback";
  const res = await state.runVerdict(ctx.worker, [killerPath], budget, flags, signal);
  if (res.said === "elsewhere" || isAborted(signal)) return res.said;
  if (res.said === true) {
    if (
      await verifyIsolated(state, { base: ctx.base, suite: suite.name, paths: [killerPath], flags, budget })
    ) {
      recordKill(state, { file: ctx.file, fn: ctx.fn, suite: suite.name }, [killerPath], res.output);
      return true;
    }
    for (const e of entries) e.blacklisted = true;
    return "fallback";
  }
  for (const e of entries) e.misses += 1;
  return "fallback";
}

async function tryMultiSplit(
  state: TargetState,
  ctx: RunCtx,
  suite: TargetSuite,
  attempt: { readonly killerPath: string; readonly budget: number; readonly signal: AbortSignal | undefined },
): Promise<boolean | null | "elsewhere" | "fallback"> {
  const { killerPath, budget, signal } = attempt;
  if (suite.paths.length <= 1 || state.isolated.get(isoKey(suite.name, [killerPath], [])) === false) {
    return "fallback";
  }
  const first = await state.runVerdict(ctx.worker, [killerPath], budget, [], signal);
  if (first.said === "elsewhere" || isAborted(signal)) return first.said;
  if (first.said === true) {
    if (
      await verifyIsolated(state, {
        base: ctx.base,
        suite: suite.name,
        paths: [killerPath],
        flags: [],
        budget,
      })
    ) {
      recordKill(state, { file: ctx.file, fn: ctx.fn, suite: suite.name }, [killerPath], first.output);
      return true;
    }
    return "fallback";
  }
  if (first.said !== false) return "fallback";
  const rest = suite.paths.filter((p) => p !== killerPath);
  const second = await state.runVerdict(ctx.worker, rest, budget, [], signal);
  if (second.said === "elsewhere" || isAborted(signal)) return second.said;
  if (second.said === false) return false;
  if (
    second.said === true &&
    (await verifyIsolated(state, { base: ctx.base, suite: suite.name, paths: rest, flags: [], budget }))
  ) {
    recordKill(state, { file: ctx.file, fn: ctx.fn, suite: suite.name }, rest, second.output);
    return true;
  }
  return second.said === null ? null : "fallback";
}

async function tryProbePlan(
  state: TargetState,
  ctx: RunCtx,
  suite: TargetSuite,
  attempt: {
    readonly plan: readonly ProbeStep[];
    readonly budget: number;
    readonly signal: AbortSignal | undefined;
  },
): Promise<boolean | null | "elsewhere" | "fallback"> {
  const { plan, budget, signal } = attempt;
  for (const step of plan) {
    const flags = step.pattern === null ? [] : ["-t", step.pattern];
    if (state.isolated.get(isoKey(suite.name, [step.path], flags)) === false) return "fallback";
    const res = await state.runVerdict(ctx.worker, [step.path], budget, flags, signal);
    if (res.said === "elsewhere" || isAborted(signal)) return res.said;
    if (res.said === true) {
      const hitPat = step.pattern === null ? null : failingTarget([step.path], res.output).pattern;
      const verifyFlags = hitPat !== null ? ["-t", hitPat] : flags;
      if (
        await verifyIsolated(state, {
          base: ctx.base,
          suite: suite.name,
          paths: [step.path],
          flags: verifyFlags,
          budget,
        })
      ) {
        return true;
      }
      return "fallback";
    }
    if (res.said !== false) return "fallback";
  }
  return false;
}

export function createTargetStore(root: string, runVerdict: RunVerdict) {
  const state: TargetState = {
    root,
    runVerdict,
    multiCache: new Map(),
    targets: new Map(),
    splitMisses: new Map(),
    isolated: new Map(),
    isoPending: new Map(),
  };
  return async (
    ctx: {
      readonly worker: WorkerSlot;
      readonly base: WorkerSlot | null;
      readonly file: string;
      readonly fn: string;
    },
    suite: TargetSuite,
    budget: number,
    signal: AbortSignal | undefined,
  ): Promise<boolean | null | "elsewhere"> => {
    const { worker, base, file, fn } = ctx;
    const { name, paths, ms, probePlan } = suite;
    if (probePlan !== undefined && base !== null && (!worker.away || worker.sameOs)) {
      const probeOut = await tryProbePlan(state, { worker, base, file, fn }, suite, {
        plan: probePlan,
        budget,
        signal,
      });
      if (probeOut !== "fallback") return probeOut;
    }
    const eligible =
      (!worker.away || worker.sameOs) &&
      base !== null &&
      (paths.length > 1 || (ms >= TARGET_MIN_MS && isMultiTestFile(state, paths[0])));
    if (!eligible || base === null) return (await runVerdict(worker, paths, budget, [], signal)).said;
    const fnList = state.targets.get(`${file}\0${fn}\0${name}`) ?? [];
    const fileList = paths.length > 1 ? (state.targets.get(`${file}\0*\0${name}`) ?? []) : [];
    const chosen = [...fnList, ...fileList].find((e) => !e.blacklisted && paths.includes(e.path));
    if (chosen !== undefined) {
      const patEntries = fnList
        .filter(
          (e): e is KillerEntry & { readonly pattern: string } =>
            e.path === chosen.path &&
            e.pattern !== null &&
            !e.blacklisted &&
            e.kills > 0 &&
            e.kills * 2 >= e.misses &&
            state.isolated.get(isoKey(name, [chosen.path], ["-t", e.pattern])) !== false,
        )
        .slice(0, MAX_TARGETS);
      const localCtx = { worker, base, file, fn };
      const patOut = await tryPatterns(state, localCtx, suite, {
        killerPath: chosen.path,
        entries: patEntries,
        budget,
        signal,
      });
      if (patOut !== "fallback") return patOut;
      const fnKey = `${file}\0${fn}\0${name}`;
      if (fnList.length > 0 || (state.splitMisses.get(fnKey) ?? 0) < 2) {
        const splitOut = await tryMultiSplit(state, localCtx, suite, {
          killerPath: chosen.path,
          budget,
          signal,
        });
        if (splitOut !== "fallback") {
          if (fnList.length === 0 && splitOut === false) {
            state.splitMisses.set(fnKey, (state.splitMisses.get(fnKey) ?? 0) + 1);
          }
          return splitOut;
        }
      }
    }
    const full = await runVerdict(worker, paths, budget, [], signal);
    if (full.said === true) recordKill(state, { file, fn, suite: name }, paths, full.output);
    return full.said;
  };
}
