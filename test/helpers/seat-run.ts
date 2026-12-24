import { type AgentSpec, runAgent } from "#src/agent/session.ts";

type Named = Pick<AgentSpec, "models" | "id" | "model">;

export const runSeat = async (spec: Named & Partial<AgentSpec>) =>
  await runAgent({
    effort: "medium",
    system: "You are a seat.",
    opening: "Begin.",
    tools: [],
    turns: [],
    stops: [],
    ...spec,
  });
