import type { EventKind, LogEvent } from "#src/kernel/log.ts";
import type { JsonObject } from "#src/meta/json-shape.ts";

export const logged = (at: string, kind: EventKind, data: JsonObject): LogEvent => ({ at, kind, data });
