#!/usr/bin/env bun
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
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
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { availableParallelism, tmpdir } from "#src/meta/os.ts";
import { dirname, join, resolve } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { capturedExecPath } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import { PER_TEST_WALL_MS } from "#tools/runtime/test-suite.ts";
import {
  answeredBy,
  cleanLocalTestEnv,
  collectMutantTasks,
  type FileCoverage,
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
  readonly jobs?: number | undefined;
  readonly local?: number | undefined;
  readonly stopAtKill: boolean;
  readonly seconds: number;
  readonly deadline: number;
  readonly clones: string;
}

const ANSWERED_SHARE = 0.1;
const CLONE_MARKER = ".ana-mutate-clone";
const BUN_TAIL_BAIL =
  /(?:^|\n)Ran \d+ tests? across \d+ files?\. [^\n]+\nBailed out after [1-9]\d* failures?$/u;
const BUN_TAIL_COUNTS =
  /(?:^|\n) *(\d+) pass\n(?: *\d+ (?:skip|todo)\n)* *(\d+) fail(?:\n *(\d+) errors?)?(?:\n *\d+ expect\(\) calls)?\nRan (\d+) tests? across \d+ files?\. [^\n]+$/u;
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

function copyTree(root: string, dest: string, ignored: ReadonlySet<string>, hasGit: boolean): void {
  const base = resolve(root);
  const prefix = `${base}/`;
  const keep = (src: string): boolean => {
    const rel = src.startsWith(prefix) ? src.slice(prefix.length) : "";
    return rel === "" || (!ignored.has(rel) && !ignored.has(`${rel}/`));
  };
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(base)) {
    if (name !== ".git" && !ignored.has(name) && !ignored.has(`${name}/`)) {
      cpSync(join(base, name), join(dest, name), { recursive: true, verbatimSymlinks: true, filter: keep });
    }
  }
  if (hasGit) {
    gitMaybe(dest, "init", "-q");
    gitMaybe(dest, "add", "-A");
    gitMaybe(dest, ...GIT_COMMIT);
  }
}

function prepareClones(root: string, clonesPrefix: string, count: number): string[] {
  const listedIgn = gitMaybe(
    root,
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
  );
  const ignored = new Set([
    "node_modules",
    "node_modules/",
    "packages/ui/node_modules",
    "packages/ui/node_modules/",
    ...(listedIgn ?? "").split("\0").filter(Boolean),
  ]);
  const hasGit = gitMaybe(root, "rev-parse", "--absolute-git-dir") !== null;
  const clones = Array.from({ length: count }, (_, i) => `${clonesPrefix}.clone-${String(i)}`);
  for (const [i, clone] of clones.entries()) {
    if (existsSync(clone) && !existsSync(join(clone, CLONE_MARKER))) {
      throw new Error(`refusing to remove existing non-clone path: ${clone}`);
    }
    rmSync(clone, { recursive: true, force: true });
    if (i === 0) {
      copyTree(root, clone, ignored, hasGit);
      writeFileSync(join(clone, CLONE_MARKER), "ana-mutate-clone\n");
      if (existsSync(join(clone, ".git", "info"))) {
        appendFileSync(join(clone, ".git", "info", "exclude"), `${CLONE_MARKER}\n`);
      }
    } else if (clones[0] !== undefined) {
      cpSync(clones[0], clone, { recursive: true, verbatimSymlinks: true });
    }
  }
  for (const rel of ["node_modules", join("packages", "ui", "node_modules")]) {
    const target = resolve(root, rel);
    if (!existsSync(target)) continue;
    for (const clone of clones) {
      const link = join(clone, rel);
      if (existsSync(dirname(link)) && !existsSync(link)) symlinkSync(target, link);
    }
  }
  return clones;
}

function parseBunVerdict(exitCode: number | null, stderr: string): boolean | null {
  if (exitCode === null) return null;
  const tail = stderr.replaceAll("\r\n", "\n").trimEnd();
  if (exitCode !== 0 && BUN_TAIL_BAIL.test(tail)) return true;
  const counts = BUN_TAIL_COUNTS.exec(tail);
  if (counts === null) return null;
  const [pass, fail, errors, ran] = [
    Number(counts[1]),
    Number(counts[2]),
    Number(counts[3] ?? "0"),
    Number(counts[4]),
  ];
  if (exitCode === 0) return pass > 0 && fail === 0 && errors === 0 && ran > 0 ? false : null;
  return fail > 0 || errors > 0 ? true : null;
}

async function runBunTest(
  cwd: string,
  paths: readonly string[],
  seconds: number,
  flags: readonly string[] = [],
): Promise<boolean | null> {
  const runTmp = mkdtempSync(join(tmpdir(), "ana-mutate-tmp-"));
  try {
    const argv = [
      capturedExecPath,
      "test",
      "--bail",
      "--max-concurrency=4",
      `--timeout=${String(PER_TEST_WALL_MS)}`,
      ...flags,
      ...paths.map(exact),
    ];
    const ran = await runCaptured(argv, { cwd, env: cleanLocalTestEnv(runTmp), timeout: seconds * 1000 });
    return parseBunVerdict(ran.exitCode, ran.stderr);
  } finally {
    rmSync(runTmp, { recursive: true, force: true });
  }
}

async function runBaselines(
  clones: readonly string[],
  suites: ReadonlyMap<string, readonly string[]>,
  spawners: ReadonlySet<string>,
  seconds: number,
  deadline: number,
) {
  const times = new Map<string, number>();
  const failed = new Map<string, "failed" | "no verdict">();
  const lcov = new Map<string, Map<string, FileCoverage>>();
  const entries = [...suites];
  let cursor = 0;
  await Promise.all(
    clones.map(async (clone) => {
      for (;;) {
        if (Date.now() >= deadline) return;
        const entry = entries[cursor];
        cursor += 1;
        if (entry === undefined) return;
        const [name, paths] = entry;
        if (!paths.every((p) => existsSync(join(clone, p)))) {
          failed.set(name, "no verdict");
          continue;
        }
        const covDir = spawners.has(name) ? null : mkdtempSync(join(tmpdir(), "ana-mutate-lcov-"));
        const flags =
          covDir === null ? [] : ["--coverage", "--coverage-reporter=lcov", `--coverage-dir=${covDir}`];
        const t0 = Date.now();
        try {
          const budget = Math.min(seconds, Math.max(1, Math.ceil((deadline - Date.now()) / 1000)));
          const said = await runBunTest(clone, paths, budget, flags);
          if (said === false) {
            times.set(name, Date.now() - t0);
            const info = covDir === null ? "" : join(covDir, "lcov.info");
            if (info !== "" && existsSync(info))
              lcov.set(name, parseLcov(clone, [readFileSync(info, "utf8")]));
          } else {
            failed.set(name, said === true ? "failed" : "no verdict");
          }
        } finally {
          if (covDir !== null) rmSync(covDir, { recursive: true, force: true });
        }
      }
    }),
  );
  return { times, failed, lcov };
}

function suitePlanOf(
  job: Job,
  norm: string,
  mutant: { readonly line: number; readonly fnOnly: boolean },
  ctx: {
    readonly failed: ReadonlyMap<string, string>;
    readonly spawners: ReadonlySet<string>;
    readonly staticReach: ReadonlyMap<string, ReadonlySet<string>>;
    readonly gates: ReadonlyMap<string, readonly unknown[]>;
    readonly lcov: ReadonlyMap<string, ReadonlyMap<string, FileCoverage>>;
  },
) {
  const killed: Record<string, boolean | null> = {};
  const runnable: (readonly [string, readonly string[]])[] = [];
  for (const [name, paths] of Object.entries(job.suites)) {
    if (ctx.failed.has(name)) {
      killed[name] = null;
      continue;
    }
    const cov =
      !ctx.spawners.has(name) &&
      ctx.staticReach.get(name)?.has(norm) === true &&
      (ctx.gates.get(norm)?.length ?? 0) === 0
        ? ctx.lcov.get(name)?.get(norm)
        : undefined;
    if (cov?.lines.get(mutant.line) === 0) {
      killed[name] = false;
    } else {
      runnable.push([name, paths]);
    }
  }
  return { killed, runnable };
}

async function runOrderedSuites(req: {
  readonly clone: string;
  readonly ordered: readonly (readonly [string, readonly string[]])[];
  readonly killed: Record<string, boolean | null>;
  readonly times: ReadonlyMap<string, number>;
  readonly settings: Settings;
  readonly onVerdict: (suite: string, killed: boolean) => void;
}): Promise<boolean> {
  let stopped = false;
  for (const [name, paths] of req.ordered) {
    if (stopped) {
      req.killed[name] = null;
      continue;
    }
    if (Date.now() >= req.settings.deadline) return true;
    const remaining = Math.max(1, Math.ceil((req.settings.deadline - Date.now()) / 1000));
    const budget = Math.min(
      req.settings.seconds,
      remaining,
      30 + Math.ceil((req.times.get(name) ?? 0) / 100),
    );
    const said = await runBunTest(req.clone, paths, budget);
    req.killed[name] = said;
    if (said !== null) req.onVerdict(name, said);
    if (said === true && req.settings.stopAtKill) stopped = true;
  }
  return false;
}

function checkBaselines(
  activeJobs: ReadonlySet<Job>,
  times: ReadonlyMap<string, number>,
  failed: ReadonlyMap<string, string>,
): void {
  const warned = new Set<string>();
  for (const job of activeJobs) {
    const names = Object.keys(job.suites);
    if (!names.some((name) => times.has(name))) {
      const first = names[0] ?? "unnamed";
      throw new Error(
        `baseline suite "${first}" did not pass unmutated (${failed.get(first) ?? "no verdict"})`,
      );
    }
    for (const name of names) {
      const reason = failed.get(name);
      if (reason !== undefined && !warned.has(name)) {
        warned.add(name);
        console.error(`baseline suite "${name}" did not pass unmutated (${reason}); here skips it`);
      }
    }
  }
}

export async function runMutants(root: string, jobs: readonly Job[], settings: Settings) {
  const realRoot = realpathSync(root);
  const done = new Map<string, Set<string>>();
  for (const { out } of jobs) {
    if (!done.has(out)) {
      done.set(
        out,
        new Set(
          resultsOf(out)
            .filter((r) => verdictOf(r) !== "unread")
            .map(({ id }) => id),
        ),
      );
    }
  }
  const held = [...done.values()].reduce((sum, ids) => sum + ids.size, 0);
  const tasks = collectMutantTasks(root, jobs, done);
  if (tasks.length === 0) return { read: 0, held, unrun: 0 };
  const requested =
    settings.local ?? settings.jobs ?? Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2)));
  if (requested <= 0) throw new Error("no local workers available (--local must be positive)");
  const clones = prepareClones(root, settings.clones, Math.min(tasks.length, requested));
  if (Date.now() >= settings.deadline) return { read: 0, held, unrun: tasks.length };
  const activeJobs = new Set(tasks.map(({ job }) => job));
  const allSuites = new Map<string, readonly string[]>();
  for (const { suites } of activeJobs) {
    for (const [name, paths] of Object.entries(suites)) if (!allSuites.has(name)) allSuites.set(name, paths);
  }
  const { staticReach, spawners } = indexActiveSuites(root, realRoot, allSuites);
  const gates = spawnerGatesFor(realRoot, [
    ...new Set(tasks.map(({ mutant }) => normRel(root, mutant.file, realRoot))),
  ]);
  const { times, failed, lcov } = await runBaselines(
    clones,
    allSuites,
    spawners,
    settings.seconds,
    settings.deadline,
  );
  if (Date.now() >= settings.deadline) return { read: 0, held, unrun: tasks.length };
  checkBaselines(activeJobs, times, failed);
  const [originals, yields] = [new Map<string, string>(), new Map<string, { runs: number; kills: number }>()];
  const bumpYield = (file: string, fn: string, suite: string, killed: boolean) => {
    for (const key of [`${file}\0${suite}`, `${file}\0${fn}\0${suite}`]) {
      const cur = yields.get(key) ?? { runs: 0, kills: 0 };
      cur.runs += 1;
      if (killed) cur.kills += 1;
      yields.set(key, cur);
    }
  };
  let [cursor, read] = [0, 0];
  await Promise.all(
    clones.map(async (clone) => {
      for (;;) {
        if (Date.now() >= settings.deadline) return;
        const item = tasks[cursor];
        cursor += 1;
        if (item === undefined) return;
        const { mutant, job } = item;
        const norm = normRel(root, mutant.file, realRoot);
        if (norm.startsWith("..") || !containsPath(resolve(realRoot, norm), realRoot)) {
          throw new Error(`mutant file escapes worktree: ${mutant.file}`);
        }
        const original = originals.get(norm) ?? readFileSync(join(realRoot, norm), "utf8");
        originals.set(norm, original);
        const { killed, runnable } = suitePlanOf(job, norm, mutant, {
          failed,
          spawners,
          staticReach,
          gates,
          lcov,
        });
        const ordered = orderSuitesForMutant({
          entries: runnable,
          times,
          yields,
          file: mutant.file,
          fn: mutant.fn,
          stopAtKill: settings.stopAtKill,
        }).baselined;
        const targetPath = join(clone, norm);
        if (!existsSync(targetPath) || !containsPath(realpathSync(targetPath), realpathSync(clone))) {
          throw new Error(`mutant target escapes clone: ${mutant.file}`);
        }
        writeFileSync(targetPath, original.slice(0, mutant.start) + mutant.text + original.slice(mutant.end));
        let timedOut = false;
        try {
          timedOut = await runOrderedSuites({
            clone,
            ordered,
            killed,
            times,
            settings,
            onVerdict: (suite, verdict) => bumpYield(mutant.file, mutant.fn, suite, verdict),
          });
        } finally {
          writeFileSync(targetPath, original);
        }
        if (timedOut) return;
        appendFileSync(
          job.out,
          `${JSON.stringify({ id: mutant.id, file: mutant.file, line: mutant.line, label: mutant.label, killed } satisfies Result)}\n`,
        );
        read += 1;
      }
    }),
  );
  return { read, held, unrun: tasks.length - read };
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
  const stale = ledger.slice(1).filter((r) => {
    const [f = "", , src = ""] = r.split("\t");
    return !sourceOf(f).some((l) => l.trim() === src);
  });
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
  "       mutate.ts run <worktree> <file>... --out <jsonl> --suites <json> [--jobs N] [--local N] [--only <ids>] [--stop-at-kill] [--timeout s] [--until <time>] [--clones <prefix>]",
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
  const [jobs, local, seconds] = [
    args.int("jobs") ?? undefined,
    args.int("local") ?? undefined,
    args.int("timeout") ?? 300,
  ];
  if (jobs !== undefined && jobs <= 0) args.die(`--jobs must be positive: ${String(jobs)}`);
  if (local !== undefined && local <= 0) args.die(`--local must be positive: ${String(local)}`);
  if (seconds <= 0) args.die(`--timeout must be positive: ${String(seconds)}`);
  let ran: Awaited<ReturnType<typeof runMutants>>;
  try {
    ran = await runMutants(
      first,
      rest.map((file) => ({ file, out, suites, ...keyIfDefined("ids", ids) })),
      {
        jobs,
        local,
        stopAtKill: args.flag("stop-at-kill"),
        seconds,
        deadline,
        clones: args.value("clones") ?? out,
      },
    );
  } catch (error) {
    return args.die(errorMessage(error));
  }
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
