import type { LogEvent } from "#src/kernel/log.ts";
import { tracesIn } from "#src/kernel/trace.ts";
import type { Call, TraceRole, Turn } from "#src/kernel/trace.ts";
import { asRecord, isNumber } from "#src/meta/json-shape.ts";
import type { JsonObject, JsonValue } from "#src/meta/json-shape.ts";

const ATIF_VERSION = "ATIF-v1.8";

interface Agent {
  readonly name: string;
  readonly version: string;
  readonly model: string | null;
}

const kept = (object: Record<string, JsonValue>): JsonObject =>
  Object.fromEntries(Object.entries(object).filter(([, value]) => value !== null));

function extraOf(object: Record<string, JsonValue>): JsonObject | null {
  const own = kept(object);
  return Object.keys(own).length === 0 ? null : own;
}

const count = (usage: JsonObject, key: string) => (isNumber(usage[key]) ? usage[key] : 0);

function metricsOf(turn: Turn): JsonObject | null {
  const { usage } = turn;
  if (usage === null) return null;
  const cacheRead = count(usage, "cacheRead");
  const cacheWrite = count(usage, "cacheWrite");
  return kept({
    prompt_tokens: count(usage, "input") + cacheRead + cacheWrite,
    completion_tokens: count(usage, "output"),
    cached_tokens: cacheRead,
    cost_usd: turn.billed,
    extra: { cache_write_tokens: cacheWrite },
  });
}

function stepOf(calls: readonly Call[], turn: Turn | null, stepId: number): JsonObject {
  const ids = calls.map((call) => call.callId ?? `call-${String(call.index)}`);
  const at = turn?.at ?? calls.at(-1)?.at ?? null;
  return kept({
    step_id: stepId,
    timestamp: at,
    source: "agent",
    model_name: turn?.model ?? null,
    message: turn?.text ?? "",
    tool_calls:
      calls.length === 0
        ? null
        : calls.map((call, n) => {
            const args = asRecord(call.args);
            return kept({
              tool_call_id: ids[n] ?? "",
              function_name: call.tool,
              arguments: args ?? {},
              extra: extraOf({ duration_ms: call.ms, arguments: args === null ? call.args : null }),
            });
          }),
    observation:
      calls.length === 0
        ? null
        : {
            results: calls.map((call, n) => ({
              source_call_id: ids[n] ?? "",
              content: call.text,
              extra: { is_error: call.isError },
            })),
          },
    metrics: turn === null ? null : metricsOf(turn),
    extra: extraOf({
      stop_reason: turn?.stopReason ?? null,
      error: turn?.error ?? null,
      unfinished: turn === null ? true : null,
    }),
  });
}

export function trajectoryOf(
  events: readonly LogEvent[],
  seat: TraceRole,
  id: string,
  agent: Agent,
): JsonObject {
  const steps: JsonObject[] = [];
  let pending: Call[] = [];
  let last: { readonly turn: Turn; readonly calls: Call[] } | null = null;
  let compacted = 0;
  const next = () => steps.length + 1;
  const flush = () => {
    if (last !== null) steps.push(stepOf(last.calls, last.turn, next()));
    last = null;
  };
  for (const part of tracesIn(events)) {
    if (part.seat !== seat || part.id !== id) continue;
    if (part.part === "call") {
      if (last !== null && part.turn !== null && part.turn === last.turn.turn) last.calls.push(part);
      else pending.push(part);
      continue;
    }
    flush();
    if (part.part === "turn") {
      last = { turn: part, calls: pending };
      pending = [];
      continue;
    }
    if (pending.length > 0) steps.push(stepOf(pending, null, next()));
    pending = [];
    compacted += part.billed;
    steps.push({
      step_id: next(),
      timestamp: part.at,
      source: "system",
      message: "The conversation was compacted.",
      extra: { compaction_cost_usd: part.billed },
    });
  }
  flush();
  if (pending.length > 0) steps.push(stepOf(pending, null, next()));
  const metrics = steps.flatMap((step) => {
    const own = asRecord(step.metrics);
    return own === null ? [] : [own];
  });
  const total = (key: string) => metrics.reduce((sum, own) => sum + count(own, key), 0);
  return {
    schema_version: ATIF_VERSION,
    session_id: id,
    agent: kept({ name: agent.name, version: agent.version, model_name: agent.model }),
    steps,
    final_metrics: {
      total_prompt_tokens: total("prompt_tokens"),
      total_completion_tokens: total("completion_tokens"),
      total_cached_tokens: total("cached_tokens"),
      total_cost_usd: total("cost_usd") + compacted,
      total_steps: steps.length,
    },
    extra: { seat },
  };
}
