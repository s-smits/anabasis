import { plural } from "../meta/text.ts";
import { isSignificant, minSweep } from "./compare.ts";

interface Result {
  readonly wins: number;
  readonly losses: number;
}

export const SIZE = { tasks: 20, solves: 2 } as const;
export const EXAMINE_BATCH = SIZE.tasks;
export const MIN_POWERED_TASKS = 15;

const COMPARISON_MARGIN = 2;
const RESULTS_SHOWN = 3;

export const comparisonFloor = (level: number): number => minSweep(level) + COMPARISON_MARGIN;

export const poweredFloor = (level: number, target: number): number =>
  Math.max(comparisonFloor(level), Math.min(target, MIN_POWERED_TASKS));

export const isUnderpoweredPool = (tasks: number, target?: number): boolean =>
  tasks > 0 && tasks < MIN_POWERED_TASKS && (target === undefined || tasks < target);

export function howOftenValid(valid: readonly boolean[]): "every" | "some" | "none" {
  return valid.every(Boolean) ? "every" : valid.includes(true) ? "some" : "none";
}

function equalMargins(wins: number, losses: number): number[] {
  return [...Array.from({ length: wins }, () => 1), ...Array.from({ length: losses }, () => -1)];
}

export function smallestSteps(tasks: number, level: number): Result[] {
  const results: Result[] = [];
  let [wins, losses] = [1, 0];
  for (let total = 1; total <= tasks; total += 1) {
    if (isSignificant(equalMargins(wins, losses), level)) {
      results.push({ wins, losses });
      losses += 1;
    } else wins += 1;
  }
  return results;
}

export function sizeLines(tasks: number, level: number): string[] {
  const results = smallestSteps(tasks, level);
  const scored = `${tasks === 0 ? "no held-out task" : plural(tasks, "held-out task")} can be scored`;
  if (results.length === 0) {
    return [
      `${scored}, and at --level ${String(level)} a step takes ${String(minSweep(level))}, all won: this comparison cannot read a step`,
    ];
  }
  const said = results
    .slice(0, RESULTS_SHOWN)
    .map(({ wins, losses }) => `${String(wins)}-${String(losses)}`)
    .join(", ");
  return [
    `${scored}; at --level ${String(level)} the smallest results that read a step at equal margins are ${said}, each task won or lost by as many pairs`,
  ];
}
