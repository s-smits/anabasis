#!/usr/bin/env bun
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { campaignLogs, namedLogs, rehearsed } from "#skills/main/logs.ts";
import { formatTally } from "#skills/main/print.ts";
import { summed } from "#skills/main/stats.ts";
import {
  aloneOf,
  POST_PROMOTION_OUTCOMES,
  postPromotionOutcome,
  starterReads,
  TASK_COHORTS,
} from "#src/campaign/climb.ts";
import type { Split, StarterRead, TaskCohort } from "#src/campaign/climb.ts";
import { calledBy, namesOf } from "#src/campaign/names.ts";
import { isSignificant, signedRanks, type StepTest, type Tally, testOf } from "#src/kernel/compare.ts";
import { type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { poolOf } from "#src/kernel/reports.ts";
import { solvesIn } from "#src/kernel/solves.ts";
import { isString } from "#src/meta/json-shape.ts";
import { plural } from "#src/meta/text.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { sideGap } from "#tools/wri/pairs.ts";

interface StepCount {
  readonly free: number;
  readonly draws: bigint;
  readonly confirm: bigint;
}

interface Composition {
  readonly slices: readonly { writer: string; tally: Tally; alone: string }[];
  readonly draws: StepCount | null;
  readonly after: number;
  readonly fixed: readonly number[];
}

const USAGE = `usage:
  bun .claude/skills/comparison-reading/scripts/starter-reads.ts <log | folder | name>... [--tasks]
  bun .claude/skills/comparison-reading/scripts/starter-reads.ts --log <log>... [--tasks]
  bun .claude/skills/comparison-reading/scripts/starter-reads.ts --all [--since <date>] [--name <part>] [--tasks]`;
const OPTIONS = { all: "flag", since: "text", name: "text", log: "list", tasks: "flag" } as const;
const LEGEND = [
  "Tallies are the reference's wins, losses and ties against the starter, and margins its task scores against the starter's, in points (thousandths).",
  "Sign draws hold every task not written after the promotion as scored and give each untied task written after either sign; each counts as the read's own test would read it (the paired sign-flip test, at the level the report records).",
  "A slice is the tasks one Examiner session wrote that a read scored as written after. It went to a side by majority where that side won more of its untied tasks, and by step where it alone reads a step for that side at the read's level.",
];
const SHORT: Readonly<Record<TaskCohort, string>> = {
  selection: "chosen",
  "prior-unseen": "before",
  "post-promotion": "after",
};
const signedPoints = (points: number) => `${points > 0 ? "+" : ""}${String(Math.round(points))}`;

function waysTo(sizes: readonly number[]): bigint[] {
  let ways = [1n];
  for (const size of sizes) {
    const next = Array.from({ length: ways.length + size }, () => 0n);
    for (const [at, count] of ways.entries()) {
      next[at] = (next[at] ?? 0n) + count;
      next[at + size] = (next[at + size] ?? 0n) + count;
    }
    ways = next;
  }
  return ways;
}

function signsFor(sizes: readonly number[], goal: number): number[] {
  const reach = [new Set([0])];
  for (const size of sizes) {
    const last = reach.at(-1) ?? new Set<number>();
    reach.push(new Set([...last, ...[...last].map((one) => one + size)]));
  }
  const signs: number[] = [];
  let left = goal;
  for (let at = sizes.length - 1; at >= 0; at -= 1) {
    const size = sizes[at] ?? 0;
    const plus = left >= size && (reach[at]?.has(left - size) ?? false);
    signs.unshift(plus ? size : -size);
    if (plus) left -= size;
  }
  return signs;
}

export function stepCount(
  fixed: readonly number[],
  free: readonly number[],
  level: number,
  method: StepTest = "wilcoxon",
): StepCount {
  const fixedCount = fixed.filter((one) => one !== 0).length;
  const sizes = free.filter((one) => one !== 0).map(Math.abs);
  const freeRanks =
    method === "sign"
      ? sizes.map(() => 1)
      : signedRanks([...fixed, ...sizes])
          .slice(fixedCount)
          .map(Math.abs);
  const ways = waysTo(freeRanks);
  const totals = ways.flatMap((count, total) => (count > 0n ? [total] : []));
  const steps = (total: number) =>
    isSignificant(
      [...fixed, ...signsFor(freeRanks, total).map((rank, at) => Math.sign(rank) * (sizes[at] ?? 0))],
      level,
      method,
    );
  let [low, high] = [0, totals.length];
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (steps(totals[middle] ?? 0)) high = middle;
    else low = middle + 1;
  }
  const confirm = ways.slice(totals[low] ?? ways.length).reduce((sum, count) => sum + count, 0n);
  return { free: sizes.length, draws: 2n ** BigInt(sizes.length), confirm };
}

function compositionOf(each: StarterRead): Composition {
  const after = each.rows.filter(({ cohort }) => cohort === "post-promotion");
  const slices = [...Map.groupBy(after, ({ writer }) => writer)].map(([writer, rows]) => {
    const margins = rows.map(({ margin }) => margin);
    const { wins, losses, ties } = testOf(margins, each.test);
    return {
      writer,
      tally: { wins, losses, ties },
      alone: postPromotionOutcome(margins, each.level, each.test),
    };
  });
  const fixed = each.rows.filter(({ cohort }) => cohort !== "post-promotion").map(({ margin }) => margin);
  const draws = each.levelled
    ? stepCount(
        fixed,
        after.map(({ margin }) => margin),
        each.level,
        each.test,
      )
    : null;
  return { slices, draws, after: after.length, fixed };
}

const cohortLine = (cohort: TaskCohort, { whole, validity, rest }: Split) =>
  `  ${cohort}: ${formatTally(whole)}; validity differed ${formatTally(validity)}; validity tied ${formatTally(rest)}`;

const majorityOf = ({ wins, losses }: Tally) =>
  wins > losses ? "the reference" : losses > wins ? "the starter" : "neither";

function marginLine(each: StarterRead): string {
  const all = each.rows.reduce((sum, { margin }) => sum + Math.abs(margin), 0);
  const parts = TASK_COHORTS.map((cohort) => {
    const own = each.rows.filter((row) => row.cohort === cohort);
    const net = own.reduce((sum, { margin }) => sum + margin, 0);
    const absolute = own.reduce((sum, { margin }) => sum + Math.abs(margin), 0);
    const share = all === 0 ? "" : `, ${String(Math.round((100 * absolute) / all))}%`;
    return `${SHORT[cohort]} net ${signedPoints(net)} abs ${String(Math.round(absolute))}${share}`;
  });
  return `  margin by cohort (share of the read's absolute ${String(Math.round(all))}): ${parts.join("; ")}`;
}

function drawLine(each: StarterRead, { draws, after, fixed }: Composition): string {
  if (draws === null) return "  the report records no level, so no sign draw is counted";
  const others = draws.confirm > 0n ? "confirm" : "do not confirm";
  if (after === 0) return `  no task written after was scored; the other tasks alone ${others}`;
  if (draws.free === 0) {
    return `  all ${String(after)} tasks written after tied, so no sign draw; the other tasks alone ${others}`;
  }
  const tied = stepCount(fixed, [], each.level, each.test).confirm > 0n ? "confirm" : "do not confirm";
  return `  sign draws of the ${String(draws.free)} untied tasks written after: ${String(draws.confirm)} of ${String(draws.draws)} confirm at ${String(each.level)}; with every one tied, the other tasks alone ${tied}`;
}

function readLines(each: StarterRead, called: (digest: string) => string): string[] {
  const composition = compositionOf(each);
  return [
    `${each.session}: reference ${called(each.reference)} on the old side, starter ${called(each.starter)} on the new; tallies are the reference's wins, losses and ties`,
    `  stored ${formatTally(each.stored)}, ${each.confirmed ? "a step, confirmed" : "no step"} at ${each.levelled ? String(each.level) : "a level not recorded"}; on the tasks written after alone, ${each.after}`,
    ...TASK_COHORTS.map((cohort) => cohortLine(cohort, each.cohorts[cohort])),
    ...each.authors.map(({ session, tally }) => `  written by ${session}: ${formatTally(tally)}`),
    marginLine(each),
    drawLine(each, composition),
    ...composition.slices.map(
      ({ writer, tally, alone }) =>
        `  written after, by ${writer}: ${formatTally(tally)}; by majority ${majorityOf(tally)}; alone ${alone}`,
    ),
  ];
}

function taskLines(
  each: StarterRead,
  endings: ReadonlyMap<string, string>,
  bests: ReadonlyMap<string, number>,
): string[] {
  const side = (ids: readonly string[] | undefined, valid: readonly boolean[]) =>
    ids === undefined
      ? "not recorded"
      : ids
          .map((id, at) => {
            const ending = endings.get(id) ?? "not recorded";
            return ending === "pass" && valid[at] === false ? "pass settled wrong" : ending;
          })
          .join(",");
  const ratio = (pair: StarterRead["rows"][number]["pair"], of: "old" | "fresh") => {
    if (pair.objective === undefined) return "-";
    const found = sideGap([pair], of, bests).ratio;
    return found === null ? "-" : found.toFixed(2);
  };
  return [
    `  ${each.session} by task: task, cohort, writer, reference solves, starter solves, reference against starter, reference/best, starter/best`,
    ...each.rows.map(({ task, cohort, writer, margin, pair }) =>
      [
        `   ${task.slice(0, 8)}`,
        SHORT[cohort],
        writer,
        side(pair.solves?.old, pair.old),
        side(pair.solves?.fresh, pair.fresh),
        signedPoints(margin),
        ratio(pair, "old"),
        ratio(pair, "fresh"),
      ].join("  "),
    ),
  ];
}

function totalLines(reads: readonly StarterRead[], campaigns?: number): string[] {
  const of = (cohort: TaskCohort, part: keyof Split) =>
    summed(reads.map(({ cohorts }) => cohorts[cohort][part]));
  const compositions = reads.map(compositionOf);
  const counted = compositions.flatMap(({ draws }) => (draws === null ? [] : [draws]));
  const expected = counted.reduce((sum, { confirm, draws }) => sum + Number(confirm) / Number(draws), 0);
  const slices = compositions.flatMap(({ slices: own }) => own);
  const majority = (side: string) => slices.filter(({ tally }) => majorityOf(tally) === side).length;
  const alone = (reading: string) => slices.filter((slice) => slice.alone === reading).length;
  const over = campaigns === undefined ? "" : ` in ${plural(campaigns, "campaign")}`;
  return [
    `${plural(reads.length, "starter read")}${over}, ${String(reads.filter(({ confirmed }) => confirmed).length)} confirmed; ${aloneOf(reads)}; on unseen tasks, ${POST_PROMOTION_OUTCOMES.map((one) => `${one} ${String(reads.filter(({ unseenTasks }) => unseenTasks.outcome === one).length)}`).join(", ")}`,
    ...TASK_COHORTS.map((cohort) =>
      cohortLine(cohort, {
        whole: of(cohort, "whole"),
        validity: of(cohort, "validity"),
        rest: of(cohort, "rest"),
      }),
    ),
    `  sign draws: over the ${plural(counted.length, "read")} with a recorded level, the share of draws that confirm sums to ${expected.toFixed(2)}, against ${String(reads.filter(({ confirmed, levelled }) => confirmed && levelled).length)} of them confirmed`,
    `  ${plural(slices.length, "slice")} written after: by majority to the reference ${String(majority("the reference"))}, to the starter ${String(majority("the starter"))}, to neither ${String(majority("neither"))}; alone ${POST_PROMOTION_OUTCOMES.map((one) => `${one} ${String(alone(one))}`).join(", ")}`,
  ];
}

function campaignLines(
  events: readonly LogEvent[],
  reads: readonly StarterRead[],
  rows: "tasks" | "reads",
): string[] {
  const tasks = rows === "tasks";
  const called = calledBy(namesOf(events));
  const endings = tasks
    ? new Map(
        solvesIn(events).map(({ id, ending }) => {
          const kind = ending?.kind ?? ending?.outcome;
          return [id, isString(kind) ? kind : "not recorded"];
        }),
      )
    : new Map<string, string>();
  const bests = tasks ? poolOf(events).bests : new Map<string, number>();
  return [
    ...reads.flatMap((each) => [
      ...readLines(each, called),
      ...(tasks ? taskLines(each, endings, bests) : []),
    ]),
    ...totalLines(reads),
  ];
}

export function starterLines(events: readonly LogEvent[], rows: "tasks" | "reads" = "reads"): string[] {
  const reads = starterReads(events);
  if (reads.length === 0 && !events.some(({ kind }) => kind === "harness.promoted")) {
    return ["no promotion in this log, so no starter read"];
  }
  return [...LEGEND, ...campaignLines(events, reads, rows)];
}

if (import.meta.main) {
  await runCommand(
    { name: "starter-reads", usage: USAGE, options: OPTIONS, positionals: [0, 100] },
    async (args: CommandArgs) => {
      const named = [...args.positionals, ...args.list("log")];
      const rows = args.flag("tasks") ? "tasks" : "reads";
      if (args.flag("all") === named.length > 0) args.die("name one campaign or more, or pass --all");
      if (named.length === 1) {
        console.log(starterLines(read(await logAcross(named[0] ?? ""), TRACE_KINDS), rows).join("\n"));
        return;
      }
      const part = args.value("name") ?? "";
      const match = part === "" ? null : (name: string) => name.includes(part);
      const logs = args.flag("all")
        ? await campaignLogs(null, [], args.value("since") ?? "", match)
        : await namedLogs(named);
      const kept = new Map<string, StarterRead>();
      const campaigns = new Set<string>();
      const lines: string[] = [];
      for (const { name, path } of logs) {
        const events = read(path, TRACE_KINDS);
        if (args.flag("all") && rehearsed(events)) continue;
        const own = starterReads(events).filter(({ key }) => !kept.has(key));
        for (const each of own) kept.set(each.key, each);
        if (own.length === 0) continue;
        campaigns.add(name);
        lines.push(name, ...campaignLines(events, own, rows));
      }
      console.log(
        [...LEGEND, ...lines, "all of them", ...totalLines([...kept.values()], campaigns.size)].join("\n"),
      );
    },
  );
}
