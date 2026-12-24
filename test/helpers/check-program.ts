import { EVALUATOR_FILE } from "#src/meta/bundle-layout.ts";
import { type JsonObject, keyIfDefined } from "#src/meta/json-shape.ts";
import { lay } from "./lay.ts";

interface Reads {
  readonly artifact?: string[];
  readonly input?: string[];
  readonly files?: string[];
  readonly tools?: string[];
  readonly hidden?: "none" | "required" | "whole";
}

export const check = (id: string, families: string | string[], reads: Reads = {}) => ({
  id,
  citedDecisionIds: ["R1"],
  execution: {
    families: families === "all" ? ("all" as const) : [families].flat(),
    artifactPaths: reads.artifact ?? [],
    publicInputPaths: reads.input ?? [],
    hidden: reads.hidden ?? ("none" as const),
    ...keyIfDefined("filePaths", reads.files),
    ...keyIfDefined("requiredToolIds", reads.tools),
    evidence: { kind: "authored" as const },
  },
});

export const briefOf = (truthChecks: readonly ReturnType<typeof check>[], extra: JsonObject = {}) => ({
  correctnessContract: "check-program/v1" as const,
  truthChecks: [...truthChecks],
  ...extra,
});

export function layProgram(
  folder: string,
  truthChecks: readonly ReturnType<typeof check>[],
  evaluator: string,
  extra: JsonObject = {},
  file = EVALUATOR_FILE,
): string {
  lay(folder, { "brief.json": JSON.stringify(briefOf(truthChecks, extra)), [file]: evaluator });
  return folder;
}
