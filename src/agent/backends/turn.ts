import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import { keyIfDefined, keysIf } from "../../meta/optional-key.ts";

export function usageOf(input = 0, output = 0, cacheRead = 0, reasoning = 0): Usage {
  return {
    input,
    output,
    cacheRead,
    cacheWrite: 0,
    totalTokens: input + output + cacheRead,
    ...keysIf(reasoning > 0, () => ({ reasoning })),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

const USAGE_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const;
const COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;

export function addUsage(into: Usage, usage: Usage): void {
  for (const field of USAGE_FIELDS) into[field] += usage[field];
  for (const field of COST_FIELDS) into.cost[field] += usage.cost[field];
  if (usage.cacheWrite1h !== undefined) into.cacheWrite1h = (into.cacheWrite1h ?? 0) + usage.cacheWrite1h;
  if (usage.reasoning !== undefined) into.reasoning = (into.reasoning ?? 0) + usage.reasoning;
}

export function emptyTurn(model: Model<Api>, responseModel?: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    ...keyIfDefined("responseModel", responseModel),
    usage: usageOf(),
    stopReason: "stop",
    timestamp: Date.now(),
  };
}
