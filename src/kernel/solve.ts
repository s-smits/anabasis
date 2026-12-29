import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isString, type JsonObject, keyIfDefined } from "../meta/json-shape.ts";

type CancellationOrigin = "session-wall" | "campaign-budget" | "caller" | "invocation" | "admission";

export type Ending =
  | { readonly outcome: "pass" }
  | {
      readonly outcome: "fail";
      readonly kind: "rejected" | "wall-ended" | "turns-ended" | "context-ended" | "no-answer";
    }
  | { readonly outcome: "fail"; readonly kind: "broken-harness"; readonly reason: string }
  | { readonly outcome: "flagged"; readonly reason: string }
  | {
      readonly outcome: "non-result";
      readonly kind: "provider" | "sandbox-crash" | "moved-files" | "check" | "verifier";
      readonly reason: string;
      readonly served?: string;
    }
  | {
      readonly outcome: "non-result";
      readonly kind: "killed";
      readonly reason: string;
      readonly cancelledBy?: CancellationOrigin;
    };

interface LastTurn {
  readonly stopReason?: string | undefined;
  readonly errorMessage?: string | undefined;
}

export const SILENT_SECONDS = 10 * 60;

export class Cancellation extends Error {
  readonly cancelledBy: CancellationOrigin;

  constructor(cancelledBy: CancellationOrigin) {
    super(`work cancelled by ${cancelledBy}`);
    this.cancelledBy = cancelledBy;
  }
}

export function checkCouldNotRun(ending: JsonObject | null): boolean {
  return ending?.outcome === "non-result" && ending.kind === "check";
}

export const servedByAnother = (ending: JsonObject | null): boolean =>
  ending?.outcome === "non-result" && isString(ending.served);

export function windowEnded(last: LastTurn): boolean {
  const { stopReason, errorMessage } = last;
  if (stopReason === "length") return true;
  // SAFETY: without a context window `isContextOverflow` reads only `stopReason`, `errorMessage`, and `provider`.
  return isContextOverflow({ stopReason, errorMessage } as AssistantMessage);
}

function providerFailed(last: LastTurn): boolean {
  return last.stopReason === "error" && !windowEnded(last);
}

export function nonRetryableProvider(reason: string): boolean {
  return /disabled Claude subscription access|Provider is not configured|requires more credits|model is not supported|only reads the Codex CLI's login|holds no ChatGPT login|access token carries no expiry|authentication token (?:is|has) expired|Credential store (?:read|modify) failed|Antigravity CLI.*not found|authentication required|not recognized as a known model/iu.test(
    reason,
  );
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const UNIT_MS = new Map([
  ["ms", 1],
  ["s", 1000],
  ["m", 60_000],
  ["h", 3_600_000],
  ["d", 86_400_000],
]);
const BARE_LIMIT =
  /\b(?:usage limit has been reached|rate[\s_-]+limit(?:ed|[\s_-]+(?:exceeded|reached|error))|too many requests)\b/iu;

function delayOf(text: string, now: Date): Date | null {
  const seconds = /\b(?:resets_in_seconds|retry-after)"?\s*[:=]\s*(\d+)/iu.exec(text)?.[1];
  if (seconds !== undefined) return new Date(now.getTime() + Number(seconds) * 1000);
  const phrase =
    /\b(?:try again|retry) in\s+(?:~|about\s+)?((?:\d+(?:\.\d+)?\s*[a-z]+[\s,]*(?:and\s+)?)+)/iu.exec(
      text,
    )?.[1];
  if (phrase === undefined) return null;
  let ms = 0;
  for (const [, amount = "", unitWord = ""] of phrase.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/giu)) {
    const lower = unitWord.toLowerCase();
    const unit = UNIT_MS.get(
      lower === "ms" || lower.startsWith("mil") ? "ms" : lower.startsWith("mi") ? "m" : (lower[0] ?? ""),
    );
    if (unit === undefined) return null;
    ms += Number(amount) * unit;
  }
  return new Date(now.getTime() + Math.ceil(ms));
}

export function resetOf(text: string, now: Date): Date | null {
  if (!/(?:\b|_)(?:limit|quota|resource_exhausted)(?:\b|_)/iu.test(text)) return null;
  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\b/u.exec(text)?.[1];
  if (iso !== undefined) {
    const at = Date.parse(iso);
    if (Number.isFinite(at)) return new Date(at);
  }
  const unix = /(?:limit reached\||\bresets_at"?\s*[:=]\s*)(\d{10})\b/iu.exec(text)?.[1];
  if (unix !== undefined) return new Date(Number(unix) * 1000);
  const delayed = delayOf(text, now);
  if (delayed !== null) return delayed;
  const clock =
    /\breset[s]?\b\D{0,24}?(?:\b([a-z]{3})[a-z]*\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)+)\))?/iu.exec(
      text,
    );
  if (clock === null) return null;
  const [, named, date, h = "", m = "0", half, zone] = clock;
  const hour = Number(h);
  const dated = named === undefined ? undefined : MONTHS.indexOf(named.toLowerCase());
  if (dated === -1 || Number(m) > 59 || (half === undefined ? hour > 23 : hour < 1 || hour > 12)) return null;
  try {
    const format = new Intl.DateTimeFormat("en-US", {
      ...keyIfDefined("timeZone", zone),
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
    const wall = (instant: number) => {
      const parts = format.formatToParts(instant);
      const part = (type: string) => Number(parts.find((one) => one.type === type)?.value);
      const [year, month, day] = [part("year"), part("month") - 1, part("day")];
      const offset =
        Date.UTC(year, month, day, part("hour"), part("minute")) - Math.floor(instant / 60_000) * 60_000;
      return { year, month, day, offset };
    };
    const { year, month, day, offset } = wall(now.getTime());
    const wraps = dated !== undefined && month - dated > 6;
    const local = Date.UTC(
      wraps ? year + 1 : year,
      dated ?? month,
      dated === undefined ? day : Number(date),
      half === undefined ? hour : (hour % 12) + (half.toLowerCase() === "pm" ? 12 : 0),
      Number(m),
    );
    const at = local - wall(local - offset).offset;
    return new Date(at > now.getTime() || dated !== undefined ? at : at + 86_400_000);
  } catch {
    return null;
  }
}

export function isBareProviderLimit(text: string): boolean {
  return BARE_LIMIT.test(text) && !nonRetryableProvider(text);
}

export function waitableProviderReason(text: string, now: Date): boolean {
  return resetOf(text, now) !== null || isBareProviderLimit(text);
}

export function unanswered(stopped: {
  readonly wallEnded: boolean;
  readonly silentSeconds: number | null;
  readonly turnsEnded: boolean;
  readonly last: LastTurn | undefined;
}): Extract<Ending, { readonly kind: string }> {
  const { last, silentSeconds } = stopped;
  if (silentSeconds !== null && silentSeconds >= SILENT_SECONDS) {
    const minutes = String(Math.floor(silentSeconds / 60));
    return {
      outcome: "non-result",
      kind: "provider",
      reason: `the model sent nothing for ${minutes} minutes`,
    };
  }
  if (stopped.wallEnded) return { outcome: "fail", kind: "wall-ended" };
  if (last !== undefined && providerFailed(last)) {
    const reason = last.errorMessage ?? "the provider failed the turn";
    return { outcome: "non-result", kind: "provider", reason };
  }
  if (last !== undefined && windowEnded(last)) return { outcome: "fail", kind: "context-ended" };
  return { outcome: "fail", kind: stopped.turnsEnded ? "turns-ended" : "no-answer" };
}
