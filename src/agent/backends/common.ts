import type {
  Api,
  AssistantMessage,
  Model,
  TextContent,
  Tool,
  ToolResultMessage,
  Usage,
} from "@earendil-works/pi-ai";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type CallToolRequest,
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { Spent } from "../../kernel/meter.ts";
import { asRecord, type JsonObject, keyIfDefined } from "../../meta/json-shape.ts";

export const QUIET_MS = 30 * 60_000;
export const NATIVE_TOOL = "native-tool";

export function pushDiagnostic(turn: AssistantMessage, type: string, details: JsonObject): void {
  turn.diagnostics = [...(turn.diagnostics ?? []), { type, timestamp: Date.now(), details }];
}

const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

export const usageOf = (input = 0, output = 0, cacheRead = 0, reasoning = 0) => ({
  input,
  output,
  cacheRead,
  cacheWrite: 0,
  totalTokens: input + output + cacheRead,
  reasoning,
  cost: { ...NO_COST },
});

const USAGE_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const;
const COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;

export function addUsage(into: Usage, usage: Usage): void {
  for (const field of USAGE_FIELDS) into[field] += usage[field];
  for (const field of COST_FIELDS) into.cost[field] += usage.cost[field];
  for (const field of ["cacheWrite1h", "reasoning"] as const) {
    if (usage[field] !== undefined) into[field] = (into[field] ?? 0) + usage[field];
  }
}

export const emptyTurn = (model: Model<Api>, responseModel?: string): AssistantMessage => ({
  role: "assistant",
  content: [],
  api: model.api,
  provider: model.provider,
  model: model.id,
  ...keyIfDefined("responseModel", responseModel),
  usage: usageOf(),
  stopReason: "stop",
  timestamp: Date.now(),
});

export function finishAgentRun(
  stops: readonly AbortSignal[],
  turns: readonly AssistantMessage[],
  thrown: string | null,
  spent: Spent,
) {
  const cut = stops.some((stop) => stop.aborted);
  const last = turns.at(-1);
  return {
    cut,
    thrown,
    crash: cut
      ? null
      : (thrown ??
        (last?.stopReason === "error" ? (last.errorMessage ?? "the provider failed the turn") : null)),
    spent,
  };
}

export type ToolAnswer = Pick<ToolResultMessage, "content" | "isError">;

export const refused = (text: string): { content: TextContent[]; isError: boolean } => ({
  content: [{ type: "text", text }],
  isError: true,
});

export function toolServer<T extends Pick<Tool, "name" | "description" | "parameters">>(
  name: string,
  tools: readonly T[],
  answer: (tool: T, params: CallToolRequest["params"]) => Promise<ToolAnswer>,
): McpServer {
  const server = new McpServer({ name, version: "1.0.0" }, { capabilities: { tools: {} } });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const listed = tools.map(({ name: tool, description, parameters }) => ({
    name: tool,
    description,
    inputSchema: { type: "object" as const, ...asRecord(parameters) },
    _meta: { "anthropic/maxResultSizeChars": 500_000 },
  }));
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listed }));
  server.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const tool = byName.get(params.name);
    if (tool === undefined) return refused(`Unknown tool: ${params.name}`);
    const { content, isError } = await answer(tool, params);
    return { content, isError };
  });
  return server;
}
