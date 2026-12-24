import type { JsonValue } from "#src/meta/json-shape.ts";
import { lay } from "./lay.ts";

export const rubricOf = (rubric: string, weight: number, criterion: readonly string[] = ["c0"]) => ({
  rubric,
  weight,
  criterion: [...criterion],
});

export function jobBench(jb: string, tasks: Readonly<Record<string, JsonValue>>): string {
  const files = Object.entries(tasks).flatMap(([task, rubrics]): [string, string][] => [
    [`dataset/main/${task}/task_folder/TASK_INSTRUCTIONS.txt`, "Report."],
    [`dataset/main/${task}/RUBRICS.json`, JSON.stringify({ rubrics })],
  ]);
  lay(jb, {
    "eval/judge.py": "# extractor fixture\n",
    ".venv/bin/python": ["#!/bin/sh\nexit 0\n", 0o755],
    ...Object.fromEntries(files),
  });
  return jb;
}
