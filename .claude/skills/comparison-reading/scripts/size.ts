#!/usr/bin/env bun
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { refusals, supplyOf } from "#src/campaign/admission.ts";
import { starterTarget, tasksByEpoch } from "#src/campaign/climb.ts";
import { scoredSet } from "#src/campaign/round.ts";
import { compareRequestOf } from "#src/campaign/state.ts";
import { frozenChecker } from "#src/kernel/acceptance.ts";
import {
  DEFAULT_LEVEL,
  isSignificant,
  minDetectableWinRate,
  minUnanimousTasks,
  power,
  type StepTest,
  testOf,
} from "#src/kernel/compare.ts";
import { familySizes } from "#src/kernel/history.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { lastReports, poolOf } from "#src/kernel/reports.ts";
import { comparisonFloor, minSignificantTallies, SIZE, sizeLines } from "#src/kernel/size.ts";
import { keyIfNotNull } from "#src/meta/optional-key.ts";
import { plural } from "#src/meta/text.ts";
import { logEvents } from "#tools/runs/registry.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { planOn } from "#tools/runs/view.ts";
import { testedOf } from "#tools/wri/promotion.ts";

const USAGE = `usage:
  bun .claude/skills/comparison-reading/scripts/size.ts [--level <n>] [--untied <n>] [--test wilcoxon|sign] [--scores <s,...> [--unbilled <s,...>]]
  bun .claude/skills/comparison-reading/scripts/size.ts --draw <log.jsonl | campaign name> [--target <n>] [--level <n>]`;
const OPTIONS = {
  level: "number",
  untied: "int",
  test: "text",
  scores: "text",
  unbilled: "text",
  draw: "text",
  target: "int",
} as const;
const pct = (share: number) => `${String(Math.round(1000 * share) / 10)}%`;

export function drawLines(
  events: readonly LogEvent[],
  values: { target?: number; level?: number } = {},
): string[] {
  const plan = planOn(events);
  const level = values.level ?? plan.wanted.level;
  const target = starterTarget(
    events,
    level,
    values.target ?? plan.wanted.target,
    plan.wanted.judged === true,
  );
  const contract = frozenChecker(events)?.contract ?? "";
  const pool = poolOf(events);
  const { tasks } = scoredSet(events, target, contract);
  const epochs = tasksByEpoch(events);
  const byEpoch = epochs
    .map((epoch, at) => ({ nth: at + 1, drawn: epoch.filter((t) => tasks.includes(t)).length }))
    .toReversed()
    .filter(({ drawn }) => drawn > 0);
  const before = lastReports(events).at(-1);
  const tested = new Set(before === undefined ? [] : testedOf(before.data).of);
  const { sizes, unnamed } = familySizes(events, tasks);
  const taskLabel = plural(unnamed + sizes.reduce((sum, s) => sum + s, 0), "task");
  const [largest] = sizes;
  const grain =
    largest === undefined
      ? `${taskLabel}, none of which names a family`
      : `${taskLabel} in ${String(sizes.length)} ${sizes.length === 1 ? "family" : "families"}, the largest ${String(largest)}${unnamed === 0 ? "" : `, and ${String(unnamed)} that name none`}`;
  const refused = refusals(supplyOf(events), { ...compareRequestOf(plan, target), level });
  return [
    `held-out pool: ${String(pool.frontier.length)} frontier`,
    `next comparison at target ${String(target)}: ${plural(tasks.length, "frontier task")}`,
    `the set's grain, naming no family: ${grain}`,
    ...(before === undefined
      ? []
      : [
          `of those tasks, ${String(tasks.filter((t) => tested.has(t)).length)} of ${String(tasks.length)} scored in the comparison before (${before.session})`,
        ]),
    `frontier by epoch, newest first: ${byEpoch.map(({ nth, drawn }) => `epoch ${String(nth)} of ${String(epochs.length)}: ${String(drawn)}`).join(", ") || "none from task admission"}`,
    `admission at level ${String(level)}: a floor of ${String(comparisonFloor(level))} frontier tasks; ${refused.length === 0 ? "no refusal" : `refused ${refused.map(({ code }) => code).join(", ")}`}`,
    ...sizeLines(tasks.length, level),
  ];
}

function numbersIn(text: string | null, name: string): number[] | null {
  if (text === null) return null;
  const nums = text.split(",").map(Number);
  if (nums.some((one) => !Number.isFinite(one))) {
    throw new Error(`--${name} must be numbers separated by commas`);
  }
  return nums;
}

if (import.meta.main) {
  await runCommand({ name: "size", usage: USAGE, options: OPTIONS }, async (args: CommandArgs) => {
    const drawTarget = args.value("draw");
    const level = args.number("level");
    if (level !== null && !(level > 0 && level < 1)) args.die("--level must be a number between 0 and 1");
    if (drawTarget !== null) {
      const target = args.int("target");
      console.log(
        drawLines(logEvents(await logAcross(drawTarget)), {
          ...keyIfNotNull("target", target),
          ...keyIfNotNull("level", level),
        }).join("\n"),
      );
      return;
    }
    const lv = level ?? DEFAULT_LEVEL;
    const untied = args.int("untied") ?? SIZE.tasks;
    if (untied < 0) args.die("--untied must not be negative");
    const scores = numbersIn(args.value("scores"), "scores");
    const unbilled = numbersIn(args.value("unbilled"), "unbilled");
    if (scores === null && unbilled !== null) args.die("--unbilled reads beside --scores");
    if (scores === null) {
      console.log(
        [
          `level ${String(lv)}: the smallest scored set that can clear significance is ${String(minUnanimousTasks(lv))} tasks, all won (minUnanimousTasks)`,
          `comparison admission asks for ${String(comparisonFloor(lv))} frontier tasks (comparisonFloor: unanimous sweep plus one excluded and one tie)`,
          ...sizeLines(untied, lv),
          `every tally that clears with equal margins on ${String(untied)} untied tasks: ${
            minSignificantTallies(untied, lv)
              .map(({ wins, losses }) => `${String(wins)}-${String(losses)}`)
              .join(", ") || "none"
          }`,
        ].join("\n"),
      );
      return;
    }
    if (unbilled !== null && unbilled.length !== scores.length) {
      throw new Error(
        `--unbilled holds ${String(unbilled.length)} scores and --scores ${String(scores.length)}`,
      );
    }
    const rawTest = args.value("test") ?? "wilcoxon";
    if (rawTest !== "wilcoxon" && rawTest !== "sign")
      args.die(`--test takes wilcoxon or sign; got ${rawTest}`);
    const method: StepTest = rawTest;
    const read = {
      ...testOf(scores, method),
      falseRate: power(scores, 0.5, lv, method),
      detectable: minDetectableWinRate(scores, lv, method),
    };
    const u = read.wins + read.losses;
    console.log(
      [
        `${String(read.wins)}-${String(read.losses)}-${String(read.ties)} on ${String(scores.length)} tasks, ${String(u)} untied (${method}): p ${read.p.toFixed(4)}, ${read.p <= lv ? "clears" : "does not clear"} ${String(lv)} on the full score`,
        `false rate between equal harnesses at these margins: ${pct(read.falseRate)}`,
        `detected four times in five at these margins: ${read.detectable === null ? "none: even every task won reads no step" : `${pct(read.detectable)} of the untied tasks won`}`,
        ...(unbilled === null
          ? []
          : [
              `with the unbilled scores: ${isSignificant(unbilled, lv, method) ? "step" : "no-step"} (isSignificant: a step is read on these alone)`,
            ]),
      ].join("\n"),
    );
  });
}
