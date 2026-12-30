import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { Draft } from "#src/examiner/draft.ts";
import { examine } from "#src/examiner/session.ts";
import { append, LOG_FILE } from "#src/kernel/log.ts";
import { mkdirSync } from "#src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import type { JsonObject } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import type { Seats } from "#tools/campaign/campaign-terms.ts";
import { exampleId } from "#tools/campaign/exam.ts";
import { AIM, answered, control, HANDED, handed, pythonCheck } from "./examiner-seat.ts";

export const INSTRUCTION = `Write six times the base to ${HANDED}.`;
const TOOL_USE = { stopReason: "toolUse" } as const;

export const OPENED_FROM = [
  "--prompt",
  "Multiply a base by six.",
  "--solver",
  "claude/claude-opus-5-5",
] as const;
const SOLVER = { model: "claude/claude-opus-5-5", effort: "medium" };

export type Step =
  | readonly [string, JsonObject]
  | { readonly error: string }
  | { readonly together: readonly (readonly [string, JsonObject])[] }
  | {
      readonly wait: (
        context: TranscriptContext,
      ) => Promise<readonly [string, JsonObject] | { readonly error: string } | null>;
    };

export interface FixtureTask {
  readonly taskId: string;
  readonly family: string;
  readonly publicInput: { readonly instruction: string; readonly base: number };
  readonly hidden: { readonly seed: number };
}

export const fixtureTasks = (count: number): FixtureTask[] =>
  Array.from({ length: count }, (_, index) => ({
    taskId: exampleId(index),
    family: `fixture-${String(index + 1)}`,
    publicInput: { instruction: INSTRUCTION, base: index + 2 },
    hidden: { seed: 1 },
  }));

export const gradedOf = (tasks: readonly FixtureTask[]) =>
  tasks.map(({ taskId, publicInput }) => ({
    taskId,
    ...answered(String(publicInput.base * 6)),
    refusedBy: null,
  }));

export function scriptedModel(calls: readonly Step[], asked = 0, provider = "faux") {
  const faux = fauxProvider({
    provider,
    models: [
      { id: "script", contextWindow: 200_000, cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } },
    ],
  });
  faux.setResponses([
    ...calls.map((call) =>
      "error" in call
        ? fauxAssistantMessage("", { stopReason: "error", errorMessage: call.error })
        : "together" in call
          ? fauxAssistantMessage(
              call.together.map(([name, args]) => fauxToolCall(name, args)),
              TOOL_USE,
            )
          : "wait" in call
            ? async (context: TranscriptContext) => {
                const next = await call.wait(context);
                if (next === null) return fauxAssistantMessage("Nothing further.");
                return "error" in next
                  ? fauxAssistantMessage("A part.", { stopReason: "error", errorMessage: next.error })
                  : fauxAssistantMessage(fauxToolCall(...next), TOOL_USE);
              }
            : fauxAssistantMessage(fauxToolCall(call[0], call[1]), TOOL_USE),
    ),
    ...Array.from({ length: asked }, () => fauxAssistantMessage("The script holds no further call.")),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  return { model: faux.getModel(), models: () => models, rest: undefined };
}

export const FINISH_IDLE: readonly [string, JsonObject] = ["finish", { note: "Nothing further." }];

export const proposing = (
  count: number,
  from = 0,
  asked: JsonObject = {},
  witness: JsonObject = handed("12"),
): readonly [string, JsonObject] => [
  "update_taskset",
  {
    add: Array.from({ length: count }, (_, n) => ({
      family: `written-${String(n + from)}`,
      public_input: {
        instruction: INSTRUCTION,
        ...asked,
        base: 2,
        rehearsal_copy: { of: "ex-001", n: n + from },
      },
      hidden: null,
      aim: AIM,
      ...witness,
    })),
  },
];

export function supplying(count: number, asked?: JsonObject): NonNullable<Seats["examine"]> {
  let from = 0;
  return (request, wall) => {
    const batch = proposing(count, from, asked);
    from += count;
    return examine({ ...request, ...scriptedModel([batch, FINISH_IDLE]) }, wall);
  };
}

export const fixtureDraft = (tasks: readonly FixtureTask[], witnessed = tasks.length): Draft => ({
  domain: "Fixture products",
  scope: "A task gives a base and asks for six times it.",
  conventions: "The answer is a decimal string without a sign.",
  rules: [
    { id: "R1", statement: "The answer is the base times six.", source: "A fixture: no field states it." },
  ],
  evaluatorLanguage: "python",
  submittedDir: "submitted",
  checks: [{ id: "check-product", rule: "R1", assertion: "The answer is six times the base." }],
  evaluator: pythonCheck('given == str(public["base"] * 6)'),
  tasks: tasks.map(({ family, publicInput, hidden }) => ({ family, publicInput, hidden })),
  accept: tasks
    .slice(0, witnessed)
    .map(({ publicInput }, task) => ({ task, ...control(String(publicInput.base * 6)) })),
  reject: [{ task: 0, ...control("13"), check: "check-product" }],
});

export function layOutPack(folder: string, tasks: readonly FixtureTask[], witnessed?: number): void {
  layOutDraft(folder, fixtureDraft(tasks, witnessed));
}

export function layOutDraft(folder: string, draft: Draft): void {
  mkdirSync(folder, { recursive: true });
  append(join(folder, LOG_FILE), "campaign.opened", {
    freshIncumbent: true,
    prompt: OPENED_FROM[1],
    solver: SOLVER,
  });
  append(join(folder, LOG_FILE), "exam.drafted", {
    session: "d-1",
    draft: parseJsonAs<JsonObject>(capturedJsonStringify(draft)),
  });
}
