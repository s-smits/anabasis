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
  rmSync,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { addedLines, gitMaybe } from "#src/meta/git.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isString } from "#src/meta/json-shape.ts";
import { keyIfDefined, keysIf } from "#src/meta/optional-key.ts";
import { join, resolve } from "#src/meta/path.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { compareCodeUnits } from "#src/meta/stable-json.ts";
import { within } from "#tools/runtime/gate.ts";
import { isCompleteResult } from "./fleet.ts";
import { type Job, runMutants } from "./mutate.ts";
import {
  answeredBy,
  indexSuites,
  LEDGER,
  mutantsOf,
  resultsOf,
  survivorClusters,
  verdictOf,
} from "./shared.ts";

const CAMPAIGN_SUITES = ["test/harness-builder.test.ts", "test/campaign-kill.test.ts", "test/climb.test.ts"];
const OWNERS = [
  "src/kernel/compare.ts",
  "src/kernel/reports.ts",
  "src/kernel/size.ts",
  "src/kernel/solve.ts",
  "src/campaign/scheduler.ts",
  "src/campaign/admission.ts",
  "src/campaign/climb.ts",
  "src/builder/prompt.ts",
  "src/audit/agreement.ts",
  "tools/campaign/campaign-actions.ts",
  "tools/campaign/campaign-terms.ts",
  "tools/campaign/harness-builder.ts",
] as const;
const EXTRA_SUITES = new Set(["tools/campaign/campaign-actions.ts", "tools/campaign/campaign-terms.ts"]);
const CORE_TIERS = [
  "src/kernel/",
  "src/campaign/",
  "src/audit/",
  "src/builder/",
  "src/examiner/",
  "src/harness/",
  "src/solver/",
  "src/sandbox/",
  "tools/campaign/",
  "src/",
] as const;

const tierOf = (file: string) => {
  const index = CORE_TIERS.findIndex((prefix) => file.startsWith(prefix));
  return index === -1 ? CORE_TIERS.length : index;
};
const slug = (owner: string) => owner.replaceAll("/", "_").replace(/\.ts$/u, "");
const stem = (owner: string, base: string | null) =>
  base === null ? slug(owner) : `${slug(owner)}.diff-${base.replaceAll("/", "_").slice(0, 9)}`;

function diffTargets(tree: string, base: string, head: string): Map<string, Set<string>> | null {
  let changed: Map<string, Set<number>>;
  try {
    changed = addedLines(tree, base, head, "--", "src", "tools");
  } catch {
    return null;
  }
  return new Map(
    [...changed].flatMap(([file, lines]) => {
      if (
        !file.endsWith(".ts") ||
        file.endsWith(".test.ts") ||
        statSync(join(tree, file), { throwIfNoEntry: false })?.isFile() !== true
      ) {
        return [];
      }
      const ids = mutantsOf(tree, file).flatMap(({ id, line }) => (lines.has(line) ? [id] : []));
      return ids.length === 0 ? [] : [[file, new Set(ids)] as const];
    }),
  );
}

export function planOf(tree: string, here: string, head: string, wanted: string | null) {
  const targets = wanted === null ? null : diffTargets(tree, wanted, head);
  if (wanted !== null && targets === null) {
    console.error(`nightly: base ${wanted.slice(0, 9)} is unreachable; running full owner sweep`);
  }
  const base = targets === null ? null : wanted;
  const owners =
    targets === null
      ? OWNERS.filter((owner) => existsSync(join(tree, owner)))
      : [...targets.keys()].toSorted(
          (a, b) =>
            tierOf(a) - tierOf(b) ||
            (targets.get(a)?.size ?? 0) - (targets.get(b)?.size ?? 0) ||
            compareCodeUnits(a, b),
        );
  const suiteIndex = indexSuites(tree);
  const [jobs, untested]: [Job[], [string, number][]] = [[], []];
  for (const owner of owners) {
    const ids = targets?.get(owner);
    const suites = suiteIndex.orderedFor(owner, EXTRA_SUITES.has(owner) ? CAMPAIGN_SUITES : []);
    if (suites.length === 0) {
      untested.push([owner, ids?.size ?? mutantsOf(tree, owner).length]);
      continue;
    }
    const prefix = join(here, stem(owner, base));
    const named = Object.fromEntries(
      suites.map((path) => [path.replaceAll(/^test\/|\.test\.ts$/gu, ""), [path]]),
    );
    writeFileSync(`${prefix}.suites.json`, JSON.stringify(named));
    if (ids !== undefined) writeFileSync(`${prefix}.ids.txt`, `${[...ids].join("\n")}\n`);
    jobs.push({ file: owner, out: `${prefix}.jsonl`, suites: named, ...keyIfDefined("ids", ids) });
  }
  return { base, jobs, untested };
}

function carryForward(tree: string, state: string, head: string, earlier: ReadonlySet<string>, job: Job) {
  const reach = new Set(
    [job.file, ...Object.values(job.suites).flat()].flatMap((r) => [
      r,
      ...within(tree, r, Number.POSITIVE_INFINITY),
    ]),
  );
  const wanted = job.ids ?? new Set(mutantsOf(tree, job.file).map(({ id }) => id));
  const suites = Object.keys(job.suites);
  const have = new Set(
    resultsOf(job.out)
      .filter((r) => verdictOf(r) !== "unread" && isCompleteResult(r, suites, true))
      .map(({ id }) => id),
  );
  const name = slug(job.file);
  for (const commit of earlier) {
    const dir = join(state, commit);
    if (
      commit === head ||
      !existsSync(dir) ||
      gitMaybe(tree, "diff", "--quiet", commit, head, "--", ...reach) === null
    ) {
      continue;
    }
    const rows = readdirSync(dir)
      .filter((f) => f === `${name}.jsonl` || (f.startsWith(`${name}.diff-`) && f.endsWith(".jsonl")))
      .flatMap((f) => resultsOf(join(dir, f)));
    for (const row of rows) {
      if (
        !wanted.has(row.id) ||
        have.has(row.id) ||
        verdictOf(row) === "unread" ||
        !isCompleteResult(row, suites, true)
      ) {
        continue;
      }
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

function survivorsOf(tree: string, commit: string, rows: Rows) {
  const sources = new Map<string, string[]>();
  const sourceOf = (file: string, line: number) => {
    const lines = sources.get(file) ?? (gitMaybe(tree, "show", `${commit}:${file}`) ?? "").split("\n");
    sources.set(file, lines);
    return lines[line - 1] ?? "";
  };
  const answered = answeredBy(gitMaybe(tree, "show", `${commit}:${LEDGER}`) ?? "", sourceOf);
  return rows.flatMap((row) => {
    if (verdictOf(row) !== "survived" || answered(row)) return [];
    const what = `${row.label}  ${sourceOf(row.file, row.line).trim()}`;
    return [
      {
        id: row.id,
        file: row.file,
        line: row.line,
        key: `${row.file}  ${what}`,
        detail: `${row.file}:${String(row.line)}  ${what}`,
      },
    ];
  });
}

function writeReport(pass: {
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
  const openNow = survivorsOf(tree, head, now);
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
    for (const { key } of survivorsOf(tree, prevFull, before)) left.set(key, (left.get(key) ?? 0) + 1);
  }
  const added =
    base === null && prevFull === null
      ? []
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
  const totalsByFile = new Map([...Map.groupBy(now, (r) => r.file)].map(([f, g]) => [f, g.length] as const));
  const clusters = survivorClusters(tree, added, totalsByFile);
  const since = base ?? prevFull;
  const lines = [
    base === null
      ? `# Nightly mutation at ${head.slice(0, 9)}`
      : `# Nightly diff mutation at ${head.slice(0, 9)} (since ${base.slice(0, 9)})`,
    "",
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
            ["file", "function", "survived", "route"],
            clusters.map((c) => [
              `\`${c.file}\``,
              `\`${c.fn}:${String(c.declLine)}\``,
              String(c.survived),
              c.commitR ? "commit-r" : "widen",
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

function readDone(path: string) {
  try {
    const record = asRecord(capturedJsonParse(readFileSync(path, "utf8")));
    return isString(record?.commit)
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
  const [donePath, here] = [join(state, "done.json"), join(state, head)];
  const done = readDone(donePath);
  const stored = done?.commit ?? null;
  const fallback =
    stored === null || gitMaybe(tree, "merge-base", "--is-ancestor", stored, head) !== null
      ? stored
      : (gitMaybe(tree, "merge-base", "origin/main", head) ?? stored);
  mkdirSync(here, { recursive: true });
  const reportPath = join(here, "report.md");
  const { base, jobs, untested } = planOf(
    tree,
    here,
    head,
    args.flag("full") ? null : (resolved ?? fallback),
  );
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
  const earlier = new Set([done?.commit, done?.full].filter(isString));
  for (const job of jobs) carryForward(tree, state, head, earlier, job);
  const preRun = new Map(
    jobs.map((job) => [job.out, existsSync(job.out) ? readFileSync(job.out, "utf8") : null] as const),
  );
  const [timeoutArg, localArg] = [args.int("timeout"), args.int("local")];
  if (timeoutArg !== null && timeoutArg <= 0) args.die(`--timeout must be positive: ${String(timeoutArg)}`);
  if (localArg !== null && localArg < 0) args.die(`--local must be non-negative: ${String(localArg)}`);
  const exclude = new Set(args.list("exclude").flatMap((item) => item.split(",").filter(Boolean)));
  const deadline = deadlineOf(args.value("until"));
  if (jobs.length > 0 && Date.now() < deadline) {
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
    const wanted = ids ?? new Set(mutantsOf(tree, file).map(({ id }) => id));
    const suiteNames = Object.keys(suites);
    const got = new Set(
      resultsOf(out)
        .filter((row) => verdictOf(row) !== "unread" && isCompleteResult(row, suiteNames, true))
        .map(({ id }) => id),
    );
    return [...wanted].some((id) => !got.has(id)) ? [file] : [];
  });
  const complete = unfinished.length === 0;
  const prevFull = done?.full ?? null;
  const stats = writeReport({ tree, state, here, head, base, prevFull, jobs, untested, unfinished });
  if (complete && stats.unread === 0 && pinned === null && untested.length === 0) {
    writeFileSync(
      donePath,
      JSON.stringify({ commit: head, full: base === null ? head : (prevFull ?? base) }),
    );
  }
  console.log(
    `${head.slice(0, 9)}: ${String(stats.total)} mutants, ${String(stats.survived)} survived (${String(stats.added)} new), ${String(stats.unread)} unread; ${complete ? "complete" : "resumes next run"}; ${reportPath}`,
  );
  return complete && stats.added === 0 && stats.unread === 0 && untested.length === 0 ? 0 : 3;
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
