import type { JsonValue } from "#src/meta/json-shape.ts";
import { BARE_HARNESS_DIGEST } from "#tools/runs/bench-store.ts";
import { lay } from "./lay.ts";

type Fields = Readonly<Record<string, JsonValue | undefined>>;
export const BUILT_DIGEST = "a".repeat(64);
export const taskKey = (task: string): string => task.replace("/", "__");

export function judgedStore(store: string) {
  const under = (arm: string, task: string, folder: string): string =>
    `dataset/${task}/${folder}/${folder === "eval_result" ? "eval_" : ""}${arm}__${taskKey(task)}`;
  return {
    store,
    put: (arm: string, task: string, more: Fields = {}, file = taskKey(task)): void => {
      const tier = /^(?:base|starter)(?=-)/u.exec(arm)?.[0];
      const record = {
        arm,
        task,
        label: `${arm}__${taskKey(task)}`,
        harness: tier === undefined ? BUILT_DIGEST : BARE_HARNESS_DIGEST,
        points: tier === undefined ? 8 : 5,
        total: 10,
        solveUsd: 1,
        judgeUsd: 1,
        cut: [],
        peeked: [],
        delivered: true,
        build: { of: tier ?? "jobstat-run", usd: 0 },
        ...more,
      };
      lay(store, { [`judged/${arm}/${file}.json`]: JSON.stringify(record) });
    },
    rubrics: (arm: string, task: string, rubrics: JsonValue, name = "judge_judge.json"): void =>
      lay(store, { [`${under(arm, task, "eval_result")}/${name}`]: JSON.stringify({ rubrics }) }),
    commands: (arm: string, task: string, commands: readonly string[]): void =>
      lay(store, {
        [`${under(arm, task, "model_traj")}/attempt1.jsonl`]: commands
          .map((command) => JSON.stringify({ kind: "solve.call", data: { tool: "bash", args: { command } } }))
          .join("\n"),
      }),
    withholds: (side: string, tasks: readonly string[]): void =>
      lay(store, {
        [`comparisons/${side}/terms.json`]: JSON.stringify({ id: side, confirm: true, sides: [side], tasks }),
      }),
  };
}
