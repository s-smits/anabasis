import { isString, type JsonObject } from "#src/meta/json-shape.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { join } from "#src/meta/path.ts";
import { lay } from "./lay.ts";

const FAKE = join(import.meta.dir, "..", "fixtures", "fake-claude-cli.ts");
export const SID = "11111111-2222-3333-4444-555555555555";
export const SERVED = "claude-haiku-4-5-20251001";

export function claudeProgram(folder: string): string {
  lay(folder, { claude: [`#!/bin/sh\nexec '${runtimeProcess.execPath}' '${FAKE}' "$@"\n`, 0o755] });
  return join(folder, "claude");
}

export const lines = (...rows: readonly (JsonObject | string)[]): string =>
  `${rows.map((row) => (isString(row) ? row.trimEnd() : JSON.stringify(row))).join("\n")}\n`;

export const said = (id: string, content: readonly JsonObject[], message: JsonObject = {}): JsonObject => ({
  type: "assistant",
  uuid: id,
  sessionId: SID,
  session_id: SID,
  parent_tool_use_id: null,
  message: { id, model: SERVED, content, usage: {}, ...message },
});

const event = (told: JsonObject): JsonObject => ({ type: "stream_event", session_id: SID, event: told });

export const ends = (stop_reason: string, usage: JsonObject = {}): string =>
  lines(event({ type: "message_delta", delta: { stop_reason }, usage }), event({ type: "message_stop" }));

export const result = (total_cost_usd: number): JsonObject => ({
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: SID,
  result: "ok",
  modelUsage: {},
  total_cost_usd,
});
