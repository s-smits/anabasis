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
