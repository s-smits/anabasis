import { Type } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import { boundText } from "../meta/bounded-text.ts";
import { capturedJsonParse, capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, isString } from "../meta/json-shape.ts";
import { errorMessage } from "../meta/runtime-values.ts";
import { text, tool } from "./answer.ts";

const TAVILY_URL = "https://api.tavily.com/search";
const TIMEOUT_MS = 20_000;
const MAX_RESULT_BYTES = 8000;
const MAX_SNIPPET_BYTES = 1000;

const PARAMETERS = Type.Object({
  query: Type.String({ description: "Search query." }),
  max_results: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 10, description: "Number of results to return (default 5)." }),
  ),
  search_depth: Type.Optional(
    Type.Union([Type.Literal("basic"), Type.Literal("advanced")], {
      description: "Search depth (default basic).",
    }),
  ),
  topic: Type.Optional(
    Type.Union([Type.Literal("general"), Type.Literal("news")], {
      description: "Search topic (default general).",
    }),
  ),
});

export function webSearchTool(apiKey: string, endpoint = TAVILY_URL): AgentTool {
  return tool({
    name: "web_search",
    description:
      "Search the public web for domain documentation, libraries, algorithms, or standards via Tavily.",
    parameters: PARAMETERS,
    execute: async ({ query, max_results, search_depth, topic }, _api, context) => {
      const cleaned = query.trim();
      if (cleaned === "") return text("web_search: query must be non-empty.");
      try {
        const signal =
          context.abortSignal === undefined
            ? AbortSignal.timeout(TIMEOUT_MS)
            : AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), context.abortSignal]);
        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: capturedJsonStringify({
            query: cleaned,
            max_results: max_results ?? 5,
            search_depth: search_depth ?? "basic",
            topic: topic ?? "general",
            include_answer: false,
          }),
          signal,
        });
        const body = await response.text();
        if (!response.ok) {
          return text(`web_search failed (HTTP ${String(response.status)}): ${body.slice(0, 200)}`);
        }
        const parsed = asRecord(capturedJsonParse(body));
        const items = Array.isArray(parsed?.results) ? parsed.results : [];
        if (items.length === 0) return text(`web_search: no results for "${cleaned}".`);
        const formatted = items.flatMap((entry, index) => {
          const item = asRecord(entry);
          if (item === null) return [];
          const title = isString(item.title) ? item.title.trim() : "";
          const url = isString(item.url) ? item.url.trim() : "";
          const content = isString(item.content)
            ? boundText(item.content.replaceAll(/\s+/gu, " ").trim(), MAX_SNIPPET_BYTES, "head").text
            : "";
          return [`${String(index + 1)}. ${title}\n   ${url}\n   ${content}`];
        });
        return text(boundText(formatted.join("\n\n"), MAX_RESULT_BYTES, "head").text);
      } catch (error) {
        return text(`web_search error: ${errorMessage(error)}`);
      }
    },
  });
}
