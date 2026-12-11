#!/usr/bin/env bun
import { runCommand } from "#skills/main/cli.ts";
import type { CommandArgs } from "#skills/main/cli.ts";
import { formatOf, MISSING, money, printed } from "#skills/main/print.ts";
import { loadRuns, rungsOf } from "#skills/main/runs.ts";
import type { Run } from "#skills/main/runs.ts";
import { formatBytes, latestHarnessInventory } from "#src/harness/programs.ts";
import { eachEvent } from "#src/kernel/log.ts";
import { isString } from "#src/meta/json-shape.ts";
import { dirname, join } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { mean } from "#src/meta/tally.ts";
import { MEASURES, valued } from "./trend.ts";

const SINCE = "2026-10-01";
const LAST = 20;
const USAGE = `usage:
  bun --env-file=.env.runs .claude/skills/promotion-tuner/scripts/table.ts
    [--since <date>] [--name <part of a campaign>]... [--rows recent|runs|promotions|cost|releases|harnesses]
    [--last <n>]
    [--has <text>]... [--holds <commit>]... [--format md|tsv] [--runs <dir>]

--since   campaigns whose last event is at or after this date; ${SINCE} by default
--name    these campaigns only, matched by part of the name (repeatable)
--rows    recent (default): live runs and the latest finished runs that promoted; runs: one row a
          run; promotions: one row a promotion; cost: one row a run, its dollars repriced on one meter;
          releases: one row a release the runs launched after, its A/As pooled against the honesty bar;
          harnesses: one row a run, its latest kept harness's programs, lib lines, docs and guide size
--last    how many finished runs recent lists, ${String(LAST)} by default
--has     only runs whose every launch ran with code that holds this text (repeatable)
--holds   only runs whose every launch holds this commit (repeatable)
--format  md (default) or tsv
--runs    the campaigns under this folder only, read without the hosts' registry or an env file`;
const OPTIONS = {
  since: "text",
  name: "list",
  rows: "text",
  last: "int",
  has: "list",
  holds: "list",
  format: "text",
  runs: "abs",
} as const;
const ACTIVE = "active h";
const UNLOADED = "unloaded h";
const FIRST_PROMOTION = "1st promotion h";
const ROW_MODES = ["recent", "runs", "promotions", "cost", "releases", "harnesses"] as const;
const HONESTY = [MEASURES.aa, MEASURES.aaValidity, MEASURES.aaObjective];
const COUNTED = [
  MEASURES.perComparison,
  MEASURES.confirmed,
  MEASURES.after,
  MEASURES.room,
  MEASURES.onValidity,
  ...HONESTY,
];
const RELEASE_HEAD = ["launched after", "runs", ...HONESTY.map(({ name }) => name)];
const RUN_HEAD = [
  "run",
  "host",
  "release",
  "setting",
  "cores",
  "load/core",
  "solve s",
  "elapsed h",
  ACTIVE,
  UNLOADED,
  "1st compared h",
  "1st reported h",
  "promotions",
  FIRST_PROMOTION,
  "$",
  ...COUNTED.map(({ name }) => name),
  "ending",
];
const RECENT_HEAD = [
  "run",
  "state",
  "release",
  "setting",
  "host",
  "elapsed h",
  `${FIRST_PROMOTION} (set-up)`,
  "promotions",
  "h a rung",
  `${ACTIVE} a rung`,
  `${UNLOADED} a rung`,
  "$ a rung",
  "h per promotion (setup included)",
];
const COST_HEAD = [
  "run",
  "launched",
  "setting",
  "state",
  "promotions",
  "confirmed",
  "recorded $",
  "repriced $",
  "repriced/recorded",
  "recorded $ a promotion",
  "repriced $ a promotion",
  "repriced $ a confirmed promotion",
];
const PROMOTION_HEAD = [
  "run",
  "promotion",
  "elapsed h",
  ACTIVE,
  "epoch h",
  `epoch ${ACTIVE}`,
  `epoch ${UNLOADED}`,
  "epoch $",
  "comparisons",
  "won-lost-tied",
];
const HARNESS_HEAD = [
  "run",
  "setting",
  "state",
  "ckpts",
  "promos",
  "bin",
  "lib (f/L)",
  "docs",
  "guide",
  "programs",
];
const HARNESS_PROGRAMS_RE = /^Programs:\s*(?<rest>.+)\.$/mu;
const HARNESS_DOCS_RE = /^Docs:\s*(?<rest>.+)\.$/mu;
const HARNESS_GUIDE_RE = /^Guide:\s*(?<num>\d+)\s+lines?\b/mu;
const CAVEAT = [
  "A rung is a promotion after set-up (the first promotion), which takes longer and is read apart; a live run is listed whatever it has promoted.",
  "Hours are on the log's own clock; active hours subtract every recorded wait (provider, network, load).",
  "Unloaded hours also take out the share of each stretch an overloaded host could not serve (1 - cores/load), as if the run were CPU-bound: an upper bound on what load cost, an estimate.",
  "One run is one draw, and the spread between runs is wide: trend.ts sets groups of runs against it, and results are never compared across settings.",
];
const REPRICED =
  "Repriced: every recorded turn at today's list prices through today's seat meter, the one measure every run shares; it leaves out a backend's excess over its turns (compactions, retries), which only runs from #563 on record, so repriced/recorded just under 1 on a newer run is that excess.";
const HARNESS_NOTE =
  "Harnesses: bin and lib count authored nonblank lines only (excluding installed packages, bytecode and binaries); (log) means states/ was not fetched locally and counts came from the latest check_harness call.";

const tenths = (value: number | null | undefined): string =>
  value === null || value === undefined ? MISSING : value.toFixed(1);

const runRows = (runs: readonly Run[]) =>
  runs.map((run) => [
    run.name,
    run.host,
    run.release,
    run.setting,
    run.cores === null ? MISSING : String(run.cores),
    run.load === null ? MISSING : run.load.toFixed(2),
    tenths(run.solveSeconds),
    tenths(run.elapsed),
    tenths(run.active),
    tenths(run.unloaded),
    tenths(run.firstCompared),
    tenths(run.firstReported),
    String(run.promotions.length),
    tenths(run.promotions[0]?.elapsed),
    money(run.dollars),
    ...COUNTED.map((measure) => measure.counts([run])),
    run.live ? "live" : run.ending,
  ]);

const recentRows = (runs: readonly Run[]) =>
  runs.map((run) => {
    const rungs = rungsOf(run);
    const final = run.promotions.at(-1);
    return [
      run.name,
      run.live ? "live" : run.ending,
      run.release,
      run.setting,
      run.host,
      tenths(run.elapsed),
      tenths(run.promotions[0]?.elapsed),
      String(run.promotions.length),
      tenths(mean(rungs.map((rung) => rung.epochElapsed))),
      tenths(mean(rungs.map((rung) => rung.epochActive))),
      tenths(mean(rungs.map((rung) => rung.epochUnloaded))),
      money(mean(rungs.map((rung) => rung.dollars))),
      tenths(final === undefined ? null : final.elapsed / final.nth),
    ];
  });

function recentSummary(runs: readonly Run[]): string {
  const past = runs.filter((run) => !run.live);
  const medians = [MEASURES.firstPromotion, MEASURES.rung, MEASURES.rungDollars].map(
    (measure) => `${measure.name} ${valued(measure, past)}`,
  );
  return `Finished runs listed ${String(past.length)}, by their medians: ${medians.join(", ")}. Live runs: ${String(runs.length - past.length)}.`;
}

const promotionRows = (runs: readonly Run[]) =>
  runs.flatMap((run) =>
    run.promotions.map((promotion) => [
      run.name,
      promotion.nth === 1 ? "1 (set-up)" : String(promotion.nth),
      tenths(promotion.elapsed),
      tenths(promotion.active),
      tenths(promotion.epochElapsed),
      tenths(promotion.epochActive),
      tenths(promotion.epochUnloaded),
      money(promotion.dollars),
      String(promotion.comparisons),
      promotion.tally,
    ]),
  );

const releaseRows = (runs: readonly Run[]) =>
  [...Map.groupBy(runs, ({ release }) => release), ["every release", runs] as const].map(([release, own]) => [
    release,
    String(own.length),
    ...HONESTY.map((measure) => measure.counts(own)),
  ]);

const per = (dollars: number | null, count: number) =>
  money(dollars === null || count === 0 ? null : dollars / count);

const costRows = (runs: readonly Run[]) =>
  runs.map((run) => [
    run.name,
    new Date(run.launched).toISOString().slice(0, 10),
    run.setting,
    run.live ? "live" : run.ending,
    String(run.promotions.length),
    String(run.confirmed),
    money(run.dollars),
    run.repriced === null ? `? (${run.unpriced ?? ""})` : money(run.repriced),
    run.repriced === null || run.dollars === 0 ? MISSING : (run.repriced / run.dollars).toFixed(2),
    per(run.dollars, run.promotions.length),
    per(run.repriced, run.promotions.length),
    per(run.repriced, run.confirmed),
  ]);

function logCheckHarness(logPath: string) {
  let latest: string | null = null;
  eachEvent(logPath, ({ kind, data }) => {
    if (kind === "build.call" && data.tool === "check_harness" && isString(data.text)) {
      latest = data.text;
    }
  });
  if (latest === null) return null;
  const splitList = (raw: string | undefined): string[] =>
    raw === undefined || raw.trim() === "none"
      ? []
      : raw
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
  const programs = splitList(HARNESS_PROGRAMS_RE.exec(latest)?.[1]);
  const docs = splitList(HARNESS_DOCS_RE.exec(latest)?.[1]);
  const guideMatch = HARNESS_GUIDE_RE.exec(latest)?.[1];
  return { programs, docs, guideLines: guideMatch === undefined ? null : Number(guideMatch) };
}

function harnessRows(runs: readonly Run[]): string[][] {
  return runs.map((run) => {
    const state = run.live ? "live" : run.ending;
    const found = latestHarnessInventory(
      join(dirname(run.logPath), "states"),
      [run.latestHarness, run.promotedHarness],
      run.starterHarness,
    );
    if (found !== null) {
      const { inventory: inv } = found;
      return [
        run.name,
        run.setting,
        state,
        String(run.checkpoints),
        String(run.promotions.length),
        inv.programs.length === 0 ? "0" : `${String(inv.programs.length)} (${String(inv.binLines)}L)`,
        inv.libFiles === 0 ? MISSING : `${String(inv.libFiles)}f / ${String(inv.libLines)}L`,
        inv.docs.length === 0 ? "0" : `${String(inv.docs.length)} (${formatBytes(inv.docBytes)})`,
        inv.guideLines === null ? "none" : `${String(inv.guideLines)}L (${formatBytes(inv.guideBytes)})`,
        inv.programs.join(", ") || MISSING,
      ];
    }
    const logged = logCheckHarness(run.logPath);
    if (logged !== null) {
      return [
        run.name,
        run.setting,
        state,
        String(run.checkpoints),
        String(run.promotions.length),
        `${String(logged.programs.length)} (log)`,
        "log-only",
        logged.docs.length === 0 ? "0" : `${String(logged.docs.length)} (log)`,
        logged.guideLines === null ? "none" : `${String(logged.guideLines)}L`,
        logged.programs.join(", ") || MISSING,
      ];
    }
    return [
      run.name,
      run.setting,
      state,
      String(run.checkpoints),
      String(run.promotions.length),
      MISSING,
      MISSING,
      MISSING,
      MISSING,
      MISSING,
    ];
  });
}

async function main(args: CommandArgs): Promise<number> {
  const format = formatOf(args);
  const rows = args.value("rows") ?? "recent";
  const rowMode = ROW_MODES.find((mode) => mode === rows);
  if (rowMode === undefined) return args.die(`--rows takes ${ROW_MODES.join(", ")}; got ${rows}`);
  const [has, holds] = [args.list("has"), args.list("holds")];
  const since = args.value("since") ?? SINCE;
  const { runs, skipped } = await loadRuns(
    {
      home: args.value("runs"),
      since,
      names: args.list("name"),
      has,
      holds,
      repo: runtimeProcess.cwd(),
    },
    rowMode === "cost" ? "full" : "unpriced",
  );
  const newest = (list: readonly Run[]) => list.toSorted((a, b) => b.last - a.last);
  const listed = [
    ...newest(runs.filter((run) => run.live)),
    ...newest(runs.filter((run) => !run.live && run.promotions.length > 0)).slice(
      0,
      args.int("last") ?? LAST,
    ),
  ];
  const tables = {
    recent: () => printed(RECENT_HEAD, recentRows(listed), format),
    runs: () => printed(RUN_HEAD, runRows(runs), format),
    promotions: () => printed(PROMOTION_HEAD, promotionRows(runs), format),
    cost: () => printed(COST_HEAD, costRows(runs), format),
    releases: () => printed(RELEASE_HEAD, releaseRows(runs), format),
    harnesses: () => printed(HARNESS_HEAD, harnessRows(newest(runs)), format),
  } satisfies Record<(typeof ROW_MODES)[number], () => string>;
  console.log(tables[rowMode]());
  if (format === "tsv") return 0;
  if (rowMode === "recent") console.log(`\n${recentSummary(listed)}`);
  const only = has.length + holds.length > 0 ? `, only runs with ${[...has, ...holds].join(", ")}` : "";
  const promotions = runs.reduce((sum, run) => sum + run.promotions.length, 0);
  console.log(`\n${String(runs.length)} campaigns, ${String(promotions)} promotions, since ${since}${only}.`);
  console.log(
    (rowMode === "harnesses" ? [HARNESS_NOTE] : [...CAVEAT, ...(rowMode === "cost" ? [REPRICED] : [])]).join(
      "\n",
    ),
  );
  if (skipped.length > 0) console.log(`not read (${String(skipped.length)}): ${skipped.join("; ")}`);
  return 0;
}

if (import.meta.main) await runCommand({ name: "table", usage: USAGE, options: OPTIONS }, main);
