#!/usr/bin/env bun
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { printed } from "#skills/main/print.ts";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  replaceFile,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { addedLines, gitMaybe, gitText } from "#src/meta/git.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isString } from "#src/meta/json-shape.ts";
import { keysIf } from "#src/meta/optional-key.ts";
import { join, resolve } from "#src/meta/path.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { compareCodeUnits } from "#src/meta/stable-json.ts";
import { within } from "#tools/runtime/gate.ts";
import { isCompleteResult } from "./fleet.ts";
import { clustersOf } from "./mutation-report.ts";
import { type Job, runMutants } from "./mutate.ts";
import { alignmentScope, suiteSelector } from "./reach.ts";
import { answeredBy, LEDGER, mutantIds, mutantsOf, resultsOf, verdictOf } from "./shared.ts";

const slug = (owner: string) => owner.replaceAll("/", "_").replace(/\.ts$/u, "");
const stem = (owner: string, base: string | null) =>
  base === null ? slug(owner) : `${slug(owner)}.diff-${base.replaceAll("/", "_").slice(0, 9)}`;

export function planOf(
  tree: string,
  here: string,
  head: string,
  wanted: string | null,
  scope = alignmentScope(tree),
) {
  let changes: Map<string, Set<number>> | null = null;
  if (wanted !== null) {
    try {
      changes = addedLines(tree, "--no-renames", wanted, head);
    } catch {
      console.error(`nightly: base ${wanted.slice(0, 9)} is unreachable; running full owner sweep`);
    }
  }
  const base = changes === null ? null : wanted;
  const tracked = new Set(gitText(tree, "ls-files", "-z").split("\0"));
  const { suitesFor, suiteMap } = suiteSelector(tree, scope.files);
  const [jobs, untested]: [PlannedJob[], [string, number][]] = [[], []];
  for (const owner of scope.files) {
    if (!tracked.has(owner) || (changes !== null && !changes.has(owner))) continue;
    const ids = mutantIds(tree, owner, changes?.get(owner));
    if (ids.size === 0) continue;
    const named = suitesFor(owner);
    if (Object.keys(named).length === 0) {
      untested.push([owner, ids.size]);
      continue;
    }
    const prefix = join(here, stem(owner, base));
    writeFileSync(`${prefix}.suites.json`, JSON.stringify(named));
    if (changes !== null) writeFileSync(`${prefix}.ids.txt`, `${[...ids].join("\n")}\n`);
    jobs.push({ file: owner, out: `${prefix}.jsonl`, suites: named, ids });
  }
  if (changes !== null) jobs.sort((a, b) => a.ids.size - b.ids.size || compareCodeUnits(a.file, b.file));
  return { base, jobs, untested, suiteMap };
}

type PlannedJob = Job & { readonly ids: ReadonlySet<string> };

function priorRuns(
  tree: string,
  state: string,
  head: string,
  plan: ReturnType<typeof planOf>,
  commits: readonly (string | undefined)[],
) {
  const sources = new Map<string, Set<string>>();
  for (const commit of new Set(commits)) {
    if (commit === undefined || commit === head) continue;
    const dir = join(state, commit);
    if (!existsSync(dir)) continue;
    const diff = gitMaybe(tree, "diff", "--no-renames", "--name-only", "-z", commit, head, "--");
    if (diff === null) continue;
    const changed = new Set(diff.split("\0").filter(Boolean));
    if (["bun.lock", "package.json", "tsconfig.json"].some((file) => changed.has(file))) continue;
    const tests = new Set(plan.jobs.flatMap((job) => Object.values(job.suites).flat()));
    for (const test of tests) {
      if (!within(tree, test, Number.POSITIVE_INFINITY).isDisjointFrom(changed)) changed.add(test);
    }
    for (const file of changed) {
      for (const test of plan.suiteMap.get(file) ?? []) changed.add(test);
    }
    sources.set(dir, changed);
  }
  return sources;
}

function carryForward(tree: string, sources: ReadonlyMap<string, Set<string>>, job: PlannedJob) {
  if (sources.size === 0) return;
  const reach = within(tree, job.file, Number.POSITIVE_INFINITY);
  const suites = Object.keys(job.suites);
  const have = new Set(
    resultsOf(job.out)
      .filter((r) => verdictOf(r) !== "unread" && isCompleteResult(r, suites, true))
      .map(({ id }) => id),
  );
  const name = slug(job.file);
  for (const [dir, changed] of sources) {
    if (!reach.isDisjointFrom(changed)) continue;
    const stale = Object.entries(job.suites).flatMap(([suite, paths]) =>
      paths.some((path) => changed.has(path)) ? [suite] : [],
    );
    const rows = readdirSync(dir)
      .filter((f) => f === `${name}.jsonl` || (f.startsWith(`${name}.diff-`) && f.endsWith(".jsonl")))
      .flatMap((f) => resultsOf(join(dir, f)));
    for (const row of rows) {
      if (!job.ids.has(row.id) || have.has(row.id) || verdictOf(row) === "unread") continue;
      for (const key of stale) row.killed[key] = null;
      if (verdictOf(row) === "unread" || !isCompleteResult(row, suites, true)) continue;
      have.add(row.id);
      appendFileSync(job.out, `${JSON.stringify(row)}\n`);
    }
  }
}

function deadlineOf(clock: string | null): number {
  if (clock === null) return Number.POSITIVE_INFINITY;
  const [hours = Number.NaN, minutes = Number.NaN] = clock.split(":").map(Number);
  const at = new Date();
  at.setHours(hours, minutes, 0, 0);
  if (at.getTime() <= Date.now()) at.setDate(at.getDate() + 1);
  return at.getTime();
}

type Rows = ReturnType<typeof resultsOf>;

function survivorReader(tree: string, commit: string, historical = false) {
  const sources = new Map<string, string[]>();
  const sourceOf = (file: string, line: number) => {
    const lines = sources.get(file) ?? (gitMaybe(tree, "show", `${commit}:${file}`) ?? "").split("\n");
    sources.set(file, lines);
    return lines[line - 1] ?? "";
  };
  const answered = answeredBy(
    gitMaybe(tree, "show", `${commit}:${LEDGER}`) ?? "",
    sourceOf,
    historical ? null : (file) => (existsSync(join(tree, file)) ? mutantsOf(tree, file) : []),
  );
  return (rows: Rows) =>
    rows.flatMap((row) => {
      if (verdictOf(row) !== "survived" || answered(row)) return [];
      const what = `${row.label}  ${sourceOf(row.file, row.line).trim()}`;
      return [
        {
          ...row,
          key: `${row.file}  ${what}`,
          detail: `${row.file}:${String(row.line)}  ${what}`,
        },
      ];
    });
}

function writeReport(pass: {
  readonly survivors: ReturnType<typeof survivorReader>;
  readonly tree: string;
  readonly state: string;
  readonly here: string;
  readonly head: string;
  readonly base: string | null;
  readonly prevFull: string | null;
  readonly jobs: readonly Job[];
  readonly untested: readonly (readonly [string, number])[];
  readonly unfinished: readonly string[];
}) {
  const { tree, state, here, head, base, prevFull, jobs, untested, unfinished } = pass;
  const byJob = jobs.map((job) => ({ file: job.file, rows: resultsOf(job.out) }));
  const now = byJob.flatMap(({ rows }) => rows);
  const openNow = pass.survivors(now);
  const openByFile = Map.groupBy(openNow, ({ file }) => file);
  const tally = (rows: Rows, kind: string) => rows.filter((row) => verdictOf(row) === kind).length;
  const table = byJob.map(({ file, rows }) => {
    const open = openByFile.get(file)?.length ?? 0;
    return [
      `\`${file}\``,
      ...[tally(rows, "killed"), tally(rows, "survived") - open, open, tally(rows, "unread")].map(String),
    ];
  });
  const left = new Map<string, number>();
  if (base === null && prevFull !== null) {
    const before = jobs.flatMap(({ file }) => resultsOf(join(state, prevFull, `${slug(file)}.jsonl`)));
    for (const { key } of survivorReader(tree, prevFull, true)(before))
      left.set(key, (left.get(key) ?? 0) + 1);
  }
  const added =
    base === null && prevFull === null
      ? openNow
      : Object.values(Object.groupBy(openNow, ({ key }) => key)).flatMap((g = []) =>
          g.slice(left.get(g[0]?.key ?? "") ?? 0),
        );
  const recheck = [
    ...added.map(({ id }) => id),
    ...now.filter((row) => verdictOf(row) === "unread").map(({ id }) => id),
  ];
  const idsFile = join(
    here,
    base === null ? "survivors.ids.txt" : `survivors.diff-${base.slice(0, 9)}.ids.txt`,
  );
  if (recheck.length > 0) writeFileSync(idsFile, `${recheck.join("\n")}\n`);
  else rmSync(idsFile, { force: true });
  const clusters = clustersOf(tree, openNow);
  const since = base ?? prevFull;
  const lines = [
    base === null
      ? `# Nightly mutation at ${head.slice(0, 9)}`
      : `# Nightly diff mutation at ${head.slice(0, 9)} (since ${base.slice(0, 9)})`,
    "",
    "The source files and exclusions follow reach-config.json. Simplify dense clusters before extending a boundary test.",
    printed(["owner", "killed", "answered", "survived", "unread"], table),
    "",
    ...untested.map(([owner, count]) => `No nearby test: \`${owner}\` (${String(count)} mutants)`),
    ...unfinished.map(
      (owner) =>
        `Unfinished, resumes next run: \`${owner}\` (deadline, or no place gave a verdict; see the log)`,
    ),
    since === null
      ? "No earlier complete pass to compare."
      : `New survivors since ${since.slice(0, 9)}: ${String(added.length)}`,
    ...(recheck.length > 0 ? [`Recheck IDs (\`mutate.ts run --only\`): \`${idsFile}\``] : []),
    ...(clusters.length > 0
      ? [
          "",
          "## Survivor clusters",
          "",
          printed(
            ["file", "function", "survived", "file share", "route", "operators"],
            clusters.map((c) => [
              `\`${c.file}\``,
              `\`${c.fn}:${String(c.line)}\``,
              String(c.count),
              c.share,
              c.route,
              c.operators.replaceAll("|", "\\|"),
            ]),
          ),
          "",
        ]
      : []),
    ...added.map(({ detail }) => `- \`${detail}\``),
  ];
  writeFileSync(join(here, "report.md"), `${lines.join("\n")}\n`);
  return { total: now.length, survived: openNow.length, added: added.length, unread: tally(now, "unread") };
}

function readMarker(path: string, scope: string) {
  try {
    const record = asRecord(capturedJsonParse(readFileSync(path, "utf8")));
    return record?.scope === scope && isString(record.commit)
      ? { commit: record.commit, full: isString(record.full) ? record.full : record.commit }
      : null;
  } catch {
    return null;
  }
}

function restoreDirtyOutputs(preRun: ReadonlyMap<string, string | null>): void {
  for (const [outPath, prior] of preRun) {
    if (prior === null) rmSync(outPath, { force: true });
    else writeFileSync(outPath, prior);
  }
}

async function nightly(args: CommandArgs, rawTree: string): Promise<number> {
  const [tree, state] = [realpathSync(resolve(rawTree)), args.required("state")];
  const head = gitMaybe(tree, "rev-parse", "HEAD") ?? args.die(`${tree} is not a git tree`);
  const status = gitMaybe(tree, "status", "--porcelain");
  if (status === null || status !== "") {
    args.die(`refusing dirty working tree at ${tree}; commit or clean changes before running nightly`);
  }
  const pinned = args.value("diff");
  if (pinned !== null && args.flag("full")) args.die("--diff and --full cannot be combined");
  const resolved =
    pinned === null || pinned.startsWith("-")
      ? null
      : gitMaybe(tree, "rev-parse", "--verify", `${pinned}^{commit}`);
  if (pinned !== null && resolved === null) args.die(`--diff ${pinned}: not a reachable commit in ${tree}`);
  const survivors = survivorReader(tree, head);
  const [donePath, here] = [join(state, "done.json"), join(state, head)];
  const scope = alignmentScope(tree);
  const done = readMarker(donePath, scope.key);
  const attempted = join(state, "attempt.json");
  const stored = done?.commit ?? null;
  const fallback =
    stored === null || gitMaybe(tree, "merge-base", "--is-ancestor", stored, head) !== null
      ? stored
      : (gitMaybe(tree, "merge-base", "origin/main", head) ?? stored);
  mkdirSync(here, { recursive: true });
  const reportPath = join(here, "report.md");
  const plan = planOf(tree, here, head, args.flag("full") ? null : (resolved ?? fallback), scope);
  const { base, jobs, untested } = plan;
  if (
    base !== null &&
    jobs.length + untested.length === 0 &&
    pinned === null &&
    stored === head &&
    existsSync(reportPath)
  ) {
    console.log(`${head.slice(0, 9)}: 0 diff mutants since ${base.slice(0, 9)}; ${reportPath}`);
    return 0;
  }
  const sources = priorRuns(tree, state, head, plan, [
    done?.commit,
    done?.full,
    readMarker(attempted, scope.key)?.commit,
  ]);
  for (const job of jobs) carryForward(tree, sources, job);
  const preRun = new Map(
    jobs.map((job) => [job.out, existsSync(job.out) ? readFileSync(job.out, "utf8") : null] as const),
  );
  const [timeoutArg, localArg] = [args.int("timeout"), args.int("local")];
  if (timeoutArg !== null && timeoutArg <= 0) args.die(`--timeout must be positive: ${String(timeoutArg)}`);
  if (localArg !== null && localArg < 0) args.die(`--local must be non-negative: ${String(localArg)}`);
  const exclude = new Set(args.list("exclude").flatMap((item) => item.split(",").filter(Boolean)));
  const deadline = deadlineOf(args.value("until"));
  if (jobs.length > 0 && Date.now() < deadline) {
    replaceFile(attempted, JSON.stringify({ scope: scope.key, commit: head }));
    try {
      await runMutants(tree, jobs, {
        fleet: true,
        local: localArg ?? undefined,
        stopAtKill: true,
        seconds: timeoutArg ?? 900,
        deadline,
        clones: join(state, "clone"),
        ...keysIf(exclude.size > 0, () => ({ exclude })),
      });
    } catch (error) {
      console.error(`nightly: ${errorMessage(error)}`);
    }
  }
  const cleanHead =
    gitMaybe(tree, "rev-parse", "HEAD") === head && gitMaybe(tree, "status", "--porcelain") === "";
  if (!cleanHead) {
    restoreDirtyOutputs(preRun);
    console.error(`nightly: working tree or HEAD changed during run at ${tree}; discarding dirty rows`);
    return 3;
  }
  const unfinished = jobs.flatMap(({ file, out, ids, suites }) => {
    const suiteNames = Object.keys(suites);
    const got = new Set(
      resultsOf(out)
        .filter((row) => verdictOf(row) !== "unread" && isCompleteResult(row, suiteNames, true))
        .map(({ id }) => id),
    );
    return [...ids].some((id) => !got.has(id)) ? [file] : [];
  });
  const complete = unfinished.length === 0 && untested.length === 0;
  const prevFull = done?.full ?? null;
  const stats = writeReport({
    tree,
    state,
    here,
    head,
    base,
    prevFull,
    jobs,
    untested,
    unfinished,
    survivors,
  });
  if (complete && stats.unread === 0 && pinned === null) {
    replaceFile(
      donePath,
      JSON.stringify({ scope: scope.key, commit: head, full: base === null ? head : (prevFull ?? base) }),
    );
  }
  console.log(
    `${head.slice(0, 9)}: ${String(stats.total)} mutants, ${String(stats.survived)} survived (${String(stats.added)} new), ${String(stats.unread)} unread; ${untested.length > 0 ? `${String(untested.length)} owners lack suites` : complete ? "complete" : "resumes next run"}; ${reportPath}`,
  );
  return complete && stats.added === 0 && stats.unread === 0 ? 0 : 3;
}

if (import.meta.main) {
  await runCommand(
    {
      name: "nightly",
      usage:
        "usage: nightly.ts <tree> --state <dir> [--until HH:MM] [--timeout s] [--diff <base>] [--full] [--local N] [--exclude <host>]...",
      options: {
        state: "text",
        until: "text",
        timeout: "int",
        diff: "text",
        full: "flag",
        local: "int",
        exclude: "list",
      },
      positionals: 1,
    },
    async (args: CommandArgs) => nightly(args, args.positionals[0] ?? ""),
  );
}
