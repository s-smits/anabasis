#!/usr/bin/env bun
import { runCommand } from "#skills/main/cli.ts";
import type { CommandArgs } from "#skills/main/cli.ts";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe } from "#src/meta/git.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import { keyIfDefined, keysIf } from "#src/meta/optional-key.ts";
import { tmpdir } from "#src/meta/os.ts";
import { join, resolve } from "#src/meta/path.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import {
  checkHost,
  checkPlaces,
  fleetPlaces,
  namedPlaces,
  NO_VERDICT,
  placeEnv,
  spread,
} from "#tools/runs/host-config.ts";
import type { Place } from "#tools/runs/host-config.ts";
import { within } from "#tools/runtime/gate.ts";
import { PER_TEST_WALL_MS } from "#tools/runtime/test-suite.ts";
import {
  cleanLocalTestEnv,
  mutantsOf,
  normRel,
  parseLcov,
  suiteSpawns,
  survivorClusters,
  timingsOf,
} from "./shared.ts";

interface Result {
  readonly id: string;
  readonly file: string;
  readonly line: number;
  readonly label: string;
  readonly killed: Record<string, boolean | null>;
}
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
interface Worker {
  readonly place: Place;
  readonly clone: string;
  readonly away: boolean;
}
interface RunnableSuite {
  readonly name: string;
  readonly paths: readonly string[];
  readonly ms: number;
}
interface BaselineOpts {
  readonly seats: readonly Worker[];
  readonly suites: ReadonlyMap<string, readonly string[]>;
  readonly seconds: number;
  readonly timings: ReadonlyMap<string, number>;
  readonly spawners: ReadonlySet<string>;
  readonly coverage: Map<string, ReadonlyMap<string, ReadonlySet<number>>>;
}

const VERDICT = /\n *\d+ (?<kind>pass|fail)|\nBailed out after \d+ failures?/u;
export const LEDGER = ".claude/skills/test-code-alignment/answered-survivors.tsv";
const [ANSWERED_SHARE, BATCH_SIZE, PROBE_LIMIT, SLOW_SUITE_MS] = [0.1, 8, 3, 5000];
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
const exact = (p: string) => (/^\.{0,2}\//u.test(p) ? p : `./${p}`);
const placeSuffix = (s: Worker) => (s.place.remote === undefined ? "" : ` on ${s.place.remote}`);
const chunkOf = <T>(xs: readonly T[], n: number) =>
  Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));

const linesOf = (path: string) =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
export const resultsOf = (path: string) => linesOf(path).map((line) => parseJsonAs<Result>(line));

export function verdictOf({ killed }: Result): "killed" | "survived" | "unread" {
  const vs = Object.values(killed);
  return vs.includes(true) ? "killed" : vs.length > 0 && vs.every((v) => v === false) ? "survived" : "unread";
}

export function answeredBy(ledger: string, sourceOf: (file: string, line: number) => string) {
  const rows = new Set(ledger.split("\n").map((r) => r.split("\t").slice(0, 3).join("\t")));
  return ({ file, line, label }: Result) =>
    [label, "*"].some((k) => rows.has([file, k, sourceOf(file, line).trim()].join("\t")));
}

function workersFor(root: string, settings: Settings): { places: Place[]; workers: Worker[] } {
  const excluded = settings.exclude ?? new Set<string>();
  const explicit = checkHost()?.trim() ?? "";
  const named = !settings.fleet && !["", "here"].includes(explicit);
  if (named && excluded.has(explicit)) throw new Error(`--exclude excludes the selected host ${explicit}`);
  let listed: readonly Place[];
  try {
    listed = (settings.fleet ? fleetPlaces : checkPlaces)(root, settings.jobs).filter(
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
    settings.local === undefined
      ? remotes.length === 0
        ? listed
        : []
      : settings.local > 0
        ? [{ slots: settings.local }]
        : [];
  const places = [...here, ...remotes];
  if (places.length === 0) throw new Error("no check places remain after --exclude / --local");
  if (places.some(({ remote }) => remote !== undefined)) {
    console.error(`mutants run on ${namedPlaces(places)} at once`);
  }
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
  let template: string | null = null;
  const workers = places
    .flatMap((p) => Array.from({ length: p.slots }, () => p))
    .map((place, i) => {
      const [away, clone] = [!here.includes(place), `${settings.clones}.clone-${String(i)}`];
      rmSync(clone, { recursive: true, force: true });
      if (!away && template !== null) {
        cpSync(template, clone, { recursive: true, verbatimSymlinks: true });
      } else {
        mkdirSync(clone, { recursive: true });
        for (const name of readdirSync(root)) {
          if (name === ".git") {
            if (away && gitDir !== null) writeFileSync(join(clone, name), `gitdir: ${gitDir}\n`);
          } else if (!ignored.has(name) && !ignored.has(`${name}/`)) {
            cpSync(join(root, name), join(clone, name), { recursive: true, verbatimSymlinks: true });
          }
        }
        if (!away && gitDir !== null) {
          gitMaybe(clone, "init", "-q");
          gitMaybe(clone, "add", "-A");
          gitMaybe(clone, ...GIT_COMMIT);
        }
        if (!away) template = clone;
      }
      return { place, clone, away };
    });
  const modules = resolve(root, "node_modules");
  if (existsSync(modules)) {
    for (const w of workers) {
      if (!w.away) symlinkSync(modules, join(w.clone, "node_modules"));
    }
  }
  return { places, workers };
}

async function verdict(
  worker: Worker,
  paths: readonly string[],
  seconds: number,
  flags: readonly string[] = [],
) {
  const argv = [
    "bun",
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
        ? { ...Bun.env, ...placeEnv(worker.place), ANA_RUNNER_WALL: String(seconds) }
        : cleanLocalTestEnv(runTmp ?? tmpdir()),
      ...keysIf(!worker.away, () => ({ timeout: seconds * 1000 })),
    });
    if (worker.away && NO_VERDICT.has(ran.exitCode ?? 0)) {
      return { said: "elsewhere" as const, stderr: ran.stderr };
    }
    if (ran.exitCode === null) return { said: null, stderr: ran.stderr };
    return { said: VERDICT.test(ran.stdout + ran.stderr) ? ran.exitCode !== 0 : null, stderr: ran.stderr };
  } finally {
    if (runTmp !== null) rmSync(runTmp, { recursive: true, force: true });
  }
}

function failingSuite(chunk: readonly RunnableSuite[], stderr: string): RunnableSuite | null {
  const lines = stderr.split("\n");
  const byHeader = new Map<string, RunnableSuite>(
    chunk.flatMap((s) => s.paths.map((p): [string, RunnableSuite] => [`${p.replace(/^\.\//u, "")}:`, s])),
  );
  let active: RunnableSuite | null = null;
  let failedAt = -1;
  for (const [i, raw] of lines.entries()) {
    const t = raw.trim();
    active = byHeader.get(t) ?? active;
    if (/^(?:\(fail\) |\(error\) |error:|# Unhandled error)/u.test(t)) {
      failedAt = i;
      break;
    }
  }
  if (failedAt !== -1) {
    for (const raw of lines.slice(failedAt + 1)) {
      const hit = chunk.find((s) =>
        s.paths.some((p) => {
          const at = raw.indexOf(`${p.replace(/^\.\//u, "")}:`);
          return at === 0 || (at > 0 && ["/", "(", " "].includes(raw[at - 1] ?? ""));
        }),
      );
      if (hit !== undefined) return hit;
    }
  }
  return active;
}

async function runBaselineItem(
  seat: Worker,
  item: { readonly entries: readonly (readonly [string, readonly string[]])[]; readonly cov: boolean },
  seconds: number,
  canRetry: () => boolean,
) {
  const dir = `${seat.clone}.coverage`;
  const flags = item.cov ? ["--coverage", "--coverage-reporter=lcov", `--coverage-dir=${dir}`] : [];
  const runOnce = async () => {
    if (item.cov) rmSync(dir, { recursive: true, force: true });
    const t0 = Date.now();
    const { said } = await verdict(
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
    const idle =
      res.said === false && item.cov && existsSync(join(dir, "lcov.info"))
        ? new Map(
            [...parseLcov(seat.clone, [readFileSync(join(dir, "lcov.info"), "utf8")])].map(
              ([f, { lines }]) => [f, new Set([...lines].flatMap(([l, h]) => (h === 0 ? [l] : [])))],
            ),
          )
        : null;
    return { ...res, idle };
  } finally {
    if (item.cov) rmSync(dir, { recursive: true, force: true });
  }
}

async function baseline({ seats, suites, seconds, timings, spawners, coverage }: BaselineOpts) {
  type Entry = readonly [string, readonly string[]];
  interface QueueItem {
    readonly entries: readonly Entry[];
    readonly cov: boolean;
  }
  const [away, clone] = [seats[0]?.away === true, seats[0]?.clone ?? ""];
  const estMs = (ps: readonly string[]) =>
    ps.reduce((s, p) => s + (timings.get(p.replace(/^\.\//u, "")) ?? 0), 0);
  const [singles, batchCov, batchNoCov]: [Entry[], Entry[], Entry[]] = [[], [], []];
  for (const entry of suites) {
    const [name, paths] = entry;
    const missing = !paths.every((p) => existsSync(join(clone, p)));
    if (suites.size <= 4 || missing || estMs(paths) >= SLOW_SUITE_MS) {
      singles.push(entry);
    } else {
      (away || spawners.has(name) ? batchNoCov : batchCov).push(entry);
    }
  }
  const queue: QueueItem[] = [
    ...singles
      .toSorted(([, a], [, b]) => estMs(b) - estMs(a))
      .map((e): QueueItem => ({ entries: [e], cov: !away && !spawners.has(e[0]) })),
    ...chunkOf(batchCov, BATCH_SIZE).map((entries): QueueItem => ({ entries, cov: true })),
    ...chunkOf(batchNoCov, BATCH_SIZE).map((entries): QueueItem => ({ entries, cov: false })),
  ];
  const retries: QueueItem[] = [];
  const times = new Map<string, number | null>();
  const failed: string[] = [];
  let unavailable: string | null = null;
  const drain = async (work: QueueItem[]) => {
    const canBatch = () => suites.size > 1 && unavailable === null;
    await Promise.all(
      seats.map(async (seat) => {
        for (let item = work.shift(); item !== undefined && unavailable === null; item = work.shift()) {
          const res = await runBaselineItem(seat, item, seconds, canBatch);
          if (res.said === "elsewhere") {
            work.length = 0;
            unavailable = `baseline suite "${item.entries[0]?.[0] ?? ""}" did not pass unmutated (no verdict)${placeSuffix(seat)}`;
          } else if (res.said === false) {
            const each =
              item.entries.length === 1
                ? res.elapsed
                : Math.max(1, Math.round(res.elapsed / item.entries.length));
            for (const [n] of item.entries) {
              times.set(n, each);
              if (res.idle !== null) coverage.set(n, res.idle);
            }
          } else if (item.entries.length > 1) {
            for (const e of item.entries) {
              retries.push({ entries: [e], cov: !seat.away && !spawners.has(e[0]) });
            }
          } else {
            const [name = ""] = item.entries[0] ?? [];
            times.set(name, null);
            failed.push(
              `baseline suite "${name}" did not pass unmutated (${res.said === true ? "failed" : "no verdict"})${placeSuffix(seat)}`,
            );
          }
        }
      }),
    );
  };
  await drain(queue);
  if (unavailable === null && retries.length > 0) await drain(retries);
  return { times, failed, unavailable };
}

async function runSuiteList(
  run: {
    readonly worker: Worker;
    readonly file: string;
    readonly killed: Record<string, boolean | null>;
    readonly yields: Map<string, { readonly runs: number; readonly kills: number }>;
    readonly settings: Settings;
  },
  runnable: readonly RunnableSuite[],
  probeCount: number,
): Promise<"done" | "elsewhere"> {
  const { worker, file, killed, yields, settings } = run;
  const bump = (name: string, hit: boolean) => {
    const p = yields.get(`${file}\0${name}`) ?? { runs: 0, kills: 0 };
    yields.set(`${file}\0${name}`, { runs: p.runs + 1, kills: p.kills + Number(hit) });
  };
  const runOne = async ({ name, paths, ms }: RunnableSuite) => {
    const { said } = await verdict(worker, paths, Math.min(settings.seconds, 30 + Math.ceil(ms / 100)));
    if (said === "elsewhere") return "elsewhere" as const;
    killed[name] = said;
    if (said !== null) bump(name, said);
    return said === true && settings.stopAtKill ? ("killed" as const) : ("next" as const);
  };
  const runEach = async (list: readonly RunnableSuite[]) => {
    for (const s of list) {
      const step = await runOne(s);
      if (step !== "next") return step;
    }
    return "next" as const;
  };
  const lead = await runEach(settings.stopAtKill ? runnable.slice(0, probeCount) : runnable);
  if (lead === "elsewhere") return "elsewhere";
  if (lead === "killed" || !settings.stopAtKill) return "done";
  for (const chunk of chunkOf(
    runnable.slice(probeCount).toSorted((a, b) => a.ms - b.ms),
    BATCH_SIZE,
  )) {
    const budget = Math.min(
      settings.seconds,
      Math.max(60, 30 + Math.ceil(chunk.reduce((sum, s) => sum + s.ms, 0) / 100)),
    );
    const { said, stderr } =
      chunk.length === 1
        ? { said: null, stderr: "" }
        : await verdict(
            worker,
            chunk.flatMap((s) => s.paths),
            budget,
          );
    if (said === "elsewhere") return "elsewhere";
    if (said === false) {
      for (const { name } of chunk) {
        killed[name] = false;
        bump(name, false);
      }
      continue;
    }
    const suspect = said === true ? failingSuite(chunk, stderr) : null;
    if (suspect !== null) {
      const c = await runOne(suspect);
      if (c !== "next") return c === "elsewhere" ? "elsewhere" : "done";
    }
    const step = await runEach(suspect === null ? chunk : chunk.filter((s) => s !== suspect));
    if (step !== "next") return step === "elsewhere" ? "elsewhere" : "done";
  }
  return "done";
}

function indexActiveSuites(root: string, realRoot: string, suites: ReadonlyMap<string, readonly string[]>) {
  const [staticReach, spawners] = [new Map<string, ReadonlySet<string>>(), new Set<string>()];
  for (const [name, paths] of suites) {
    const normPaths = paths.map((p) => normRel(root, p, realRoot));
    staticReach.set(
      name,
      new Set(normPaths.flatMap((p) => [...within(realRoot, p, Number.POSITIVE_INFINITY)])),
    );
    if (suiteSpawns(realRoot, normPaths)) spawners.add(name);
  }
  return { staticReach, spawners };
}

export async function runMutants(root: string, jobs: readonly Job[], settings: Settings) {
  const done = new Map(jobs.map(({ out }) => [out, new Set(resultsOf(out).map(({ id }) => id))]));
  const held = [...done.values()].reduce((sum, ids) => sum + ids.size, 0);
  const tasks = jobs.flatMap((job) => {
    const mutants = mutantsOf(root, job.file);
    const wanted = [...(job.ids ?? [])].filter((id) => id.startsWith(`${job.file}:`));
    const current = new Set(mutants.map(({ id }) => id));
    const stale = wanted.filter((id) => !current.has(id)).length;
    if (stale > 0) {
      console.error(
        `stale --only IDs in ${job.file}: ${String(stale)}/${String(wanted.length)} matched no current mutant (code moved since recorded)`,
      );
    }
    return mutants
      .filter(({ id }) => done.get(job.out)?.has(id) !== true && (job.ids?.has(id) ?? true))
      .map((mutant) => ({ mutant, job }));
  });
  if (tasks.length === 0) return { read: 0, held, unrun: 0 };
  const activeJobs = [...new Set(tasks.map(({ job }) => job))];
  const { places, workers } = workersFor(root, settings);
  const realRoot = realpathSync(root);
  const originals = new Map(activeJobs.map(({ file }) => [file, readFileSync(join(root, file), "utf8")]));
  const suites = new Map(activeJobs.flatMap((job) => Object.entries(job.suites)));
  const timings = timingsOf(realRoot);
  const { staticReach, spawners } = indexActiveSuites(root, realRoot, suites);
  const took = new Map<Place, ReadonlyMap<string, number | null>>();
  const coverage = new Map<Place, Map<string, ReadonlyMap<string, ReadonlySet<number>>>>();
  const yields = new Map<string, { readonly runs: number; readonly kills: number }>();
  let read = 0;
  const { unrun, refused } = await spread(places, tasks, {
    qualify: async ({ place }) => {
      const placeCov = new Map<string, ReadonlyMap<string, ReadonlySet<number>>>();
      coverage.set(place, placeCov);
      const { times, failed, unavailable } = await baseline({
        seats: workers.filter((w) => w.place === place),
        suites,
        seconds: settings.seconds,
        timings,
        spawners,
        coverage: placeCov,
      });
      took.set(place, times);
      if (unavailable !== null) return unavailable;
      if (failed.length === suites.size) return failed[0] ?? null;
      for (const why of failed) console.error(`${why}; ${place.remote ?? "here"} skips it`);
      return null;
    },
    halt: () => Date.now() >= settings.deadline,
    run: async ({ mutant, job }, { place, index }) => {
      const worker = workers[index];
      if (worker === undefined) throw new Error(`no copy for seat ${String(index)}`);
      const [path, original] = [join(worker.clone, mutant.file), originals.get(mutant.file) ?? ""];
      writeFileSync(path, original.slice(0, mutant.start) + mutant.text + original.slice(mutant.end));
      const killed: Record<string, boolean | null> = Object.fromEntries(
        Object.keys(job.suites).map((n) => [n, null]),
      );
      const yieldOf = (n: string) => yields.get(`${mutant.file}\0${n}`) ?? { runs: 0, kills: 0 };
      const rank = (n: string) => (yieldOf(n).kills > 0 ? 0 : yieldOf(n).runs === 0 ? 1 : 2);
      const odds = (n: string) => {
        const { runs, kills } = yieldOf(n);
        return (kills + 0.1) / ((runs + 1) * Math.max(50, took.get(place)?.get(n) ?? 0));
      };
      const order = Object.entries(job.suites).toSorted(([a], [b]) =>
        settings.stopAtKill ? rank(a) - rank(b) || (rank(a) === 0 ? odds(b) - odds(a) : 0) : 0,
      );
      const [norm, placeCov] = [
        normRel(root, mutant.file, realRoot),
        worker.away ? undefined : coverage.get(place),
      ];
      const runnable: RunnableSuite[] = [];
      for (const [name, paths] of order) {
        const ms = took.get(place)?.get(name) ?? null;
        if (ms === null) continue;
        if (
          !spawners.has(name) &&
          staticReach.get(name)?.has(norm) === true &&
          placeCov?.get(name)?.get(norm)?.has(mutant.line) === true
        ) {
          killed[name] = false;
        } else {
          runnable.push({ name, paths, ms });
        }
      }
      const probeCount = Math.min(
        runnable.length,
        Math.max(PROBE_LIMIT, runnable.filter(({ name }) => rank(name) === 0).length),
      );
      try {
        if (
          (await runSuiteList(
            { worker, file: mutant.file, killed, yields, settings },
            runnable,
            probeCount,
          )) === "elsewhere"
        ) {
          console.error(`${place.remote ?? "here"} gave no verdict, so takes no more mutants`);
          return "elsewhere";
        }
      } finally {
        writeFileSync(path, original);
      }
      const { id, file, line, label } = mutant;
      appendFileSync(job.out, `${JSON.stringify({ id, file, line, label, killed })}\n`);
      read += 1;
      return "done";
    },
  });
  if (refused.length === places.length) throw new Error(refused.join("\n"));
  for (const why of refused) console.error(`${why}; it takes no mutants`);
  return { read, held, unrun: unrun.length };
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
