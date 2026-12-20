import { CALL_KINDS, type EventKind, eventsOf, type LogEvent, logIndexOf } from "../kernel/log.ts";
import { lastReports, referenceOf } from "../kernel/reports.ts";
import { TRACE_ROLES, traceKind, unfinished } from "../kernel/trace.ts";
import { asNumber, asNumbers, isNumber, isString } from "../meta/json-shape.ts";
import { plural } from "../meta/text.ts";
import { epochsOf, retainedPromotedDigests, starterAction, starterIn } from "./climb.ts";

export const PAUSE = "pause";
export const ABLATION_AFTER = "ablation";
export const ABLATION = { comparisons: 4, promotions: 2 } as const;
export const PAUSE_STOP_WINDOW_MS = 180_000;
export const SIGNAL_KINDS = ["stop", "tasks", "budget"] as const;
export type SignalKind = (typeof SIGNAL_KINDS)[number];
export interface ControlSignal {
  readonly at: number;
  readonly kind: SignalKind;
  readonly why: string;
  readonly dollars: number | null;
}

const PAUSE_AFTER = {
  next: ["solve.finished", ...CALL_KINDS],
  compacted: TRACE_ROLES.map((role) => traceKind(role, "compacted")),
  reported: ["comparison.reported"],
  promoted: ["harness.promoted"],
  examined: ["exam.finished"],
  finished: ["build.finished"],
} as const satisfies Record<string, readonly EventKind[]>;
const ANSWER_KINDS: readonly EventKind[] = ["campaign.ended", "campaign.move", "campaign.opened"];
const RESUMED_KINDS: ReadonlySet<EventKind> = new Set([
  "campaign.opened",
  "campaign.ended",
  "comparison.started",
  "build.started",
  "build.turn",
  "exam.started",
  "draft.started",
  "solve.started",
]);

export function pauseKindsOf(after: string): readonly EventKind[] {
  const words = after.split("|");
  const isWord = (word: string): word is keyof typeof PAUSE_AFTER => Object.hasOwn(PAUSE_AFTER, word);
  if (!words.every(isWord) || (words.length > 1 && words.includes("next"))) {
    throw new Error(`--after takes ${Object.keys(PAUSE_AFTER).join(", ")}, or several but next joined by |`);
  }
  return [...new Set(words.flatMap((word) => PAUSE_AFTER[word]))];
}

export const pauseCountOf = (
  events: readonly LogEvent[],
  kinds: readonly EventKind[],
  upTo = events.length - 1,
): number =>
  kinds.reduce(
    (sum, kind) =>
      sum +
      (kind === "comparison.reported"
        ? eventsOf(events, kind, upTo).filter(
            ({ event: { data } }) =>
              data.abandoned !== true && (isString(data.session) || isString(data.comparison)),
          ).length
        : eventsOf(events, kind, upTo).length),
    0,
  );

const starterOf = (
  events: readonly LogEvent[],
  reports: ReturnType<typeof lastReports>,
  upTo = events.length - 1,
): string | null => starterIn(events, upTo) ?? reports.map(({ data }) => data.starter).find(isString) ?? null;

export function pendingAfterReport(events: readonly LogEvent[], upTo = events.length - 1): string[] {
  const [reports, reference, last] = [
    lastReports(events, "current", upTo),
    referenceOf(events, upTo),
    epochsOf(events, false, upTo).at(-1),
  ];
  const starter = starterOf(events, reports, upTo);
  const since = last?.from ?? 0;
  const pending: string[] = [];
  if (
    reference !== null &&
    reports.some(
      ({ index, data }) =>
        index >= since &&
        data.old === reference &&
        isString(data.fresh) &&
        data.fresh !== reference &&
        data.fresh !== starter &&
        data.reading === "step",
    )
  ) {
    pending.push("the promotion of a reported step");
  }
  const action = starterAction(last);
  if (action === "check") pending.push("a starter comparison that tallies a task under the newest promotion");
  if (action === "revert") pending.push("the revert of an unconfirmed promotion");
  return pending;
}

export function pausePointReached(
  events: readonly LogEvent[],
  after: string,
  base: number,
  upTo = events.length - 1,
): boolean {
  if (pauseCountOf(events, pauseKindsOf(after), upTo) <= base) return false;
  return after !== "reported" || pendingAfterReport(events, upTo).length === 0;
}

export function ablationPause(events: readonly LogEvent[]): string | null {
  const already = eventsOf(events, "campaign.word").some(
    ({ event: { data } }) => data.word === PAUSE && data.after === ABLATION_AFTER,
  );
  if (already || pendingAfterReport(events).length > 0) return null;
  const reports = lastReports(events);
  const starter = starterOf(events, reports);
  const candidates = reports.filter(({ data }) => starter === null || data.fresh !== starter).length;
  const promoted = retainedPromotedDigests(events).length;
  if (promoted >= ABLATION.promotions)
    return `--ablation (${plural(promoted, "promotion")} in ${plural(reports.length, "comparison")})`;
  if (candidates >= ABLATION.comparisons)
    return `--ablation (${plural(reports.length, "comparison")}, ${plural(promoted, "promotion")})`;
  return null;
}

export function isAblationPaused(events: readonly LogEvent[]): boolean {
  const ablationAt =
    eventsOf(events, "campaign.word").findLast(
      ({ event: { data } }) => data.word === PAUSE && data.after === ABLATION_AFTER,
    )?.index ?? -1;
  if (ablationAt === -1) return false;
  const resumed = eventsOf(events, [...RESUMED_KINDS]).some(({ index }) => index > ablationAt);
  const durable = eventsOf(events, "build.started")[0]?.event.data.durable === true;
  return !resumed && !unfinished(events).some(({ of }) => of === "exam" || (of === "build" && !durable));
}

function pauseReachedAt(
  events: readonly LogEvent[],
  event: LogEvent,
  index: number,
  upTo = events.length - 1,
) {
  const { after, base } = event.data;
  if (after === ABLATION_AFTER)
    return { reached: Date.parse(event.at), reachedIndex: index, bounded: true, immediate: true as const };
  if (!isString(after) || after === "next" || !isNumber(base))
    return { reached: Date.parse(event.at), reachedIndex: index, bounded: false };
  let kinds: readonly EventKind[];
  try {
    kinds = pauseKindsOf(after);
  } catch {
    return { reached: Date.parse(event.at), reachedIndex: index, bounded: true };
  }
  if (!pausePointReached(events, after, base, upTo)) return null;
  let [reachedAt, reachedIndex] = [event.at, index];
  const affectKinds: readonly EventKind[] =
    after === "reported" ? [...kinds, "harness.promoted", "harness.reverted"] : kinds;
  for (const step of eventsOf(events, affectKinds, upTo).toReversed()) {
    if (step.index <= index) break;
    if (!pausePointReached(events, after, base, step.index - 1)) {
      reachedAt = step.event.at;
      reachedIndex = step.index;
      break;
    }
  }
  return { reached: Date.parse(reachedAt), reachedIndex, bounded: true };
}

export const pauseWaitMs = (wallSeconds: number): number => wallSeconds * 1000 + 60_000;

export function reachedPausesSince(events: readonly LogEvent[], since: number, upTo = events.length - 1) {
  const hits: ({ readonly event: LogEvent } & NonNullable<ReturnType<typeof pauseReachedAt>>)[] = [];
  for (const { event, index } of eventsOf(events, "campaign.word", upTo).toReversed()) {
    if (logIndexOf(event, index) < since) break;
    if (event.data.word !== PAUSE) continue;
    const hit = pauseReachedAt(events, event, index, upTo);
    if (hit !== null) hits.push({ event, ...hit });
  }
  return hits;
}

export const boundedPause = (events: readonly LogEvent[], since: number): boolean =>
  reachedPausesSince(events, since).some(({ bounded }) => bounded) &&
  !pendingSignals(events).some(({ kind }) => kind === "stop");

export const pauseSince = (
  events: readonly LogEvent[],
  since: number,
  upTo = events.length - 1,
): LogEvent | undefined => reachedPausesSince(events, since, upTo)[0]?.event;

export function paused(
  events: readonly LogEvent[],
  since: number,
  now: number,
  wallSeconds: number,
): boolean {
  for (const found of reachedPausesSince(events, since)) {
    if (found.immediate === true) continue;
    if (now - found.reached < (found.bounded ? PAUSE_STOP_WINDOW_MS : pauseWaitMs(wallSeconds) + 60_000))
      return true;
  }
  return false;
}

export function pendingSignals(events: readonly LogEvent[]): ControlSignal[] {
  const signals = eventsOf(events, "campaign.word").flatMap(({ index, event }) => {
    const kind = SIGNAL_KINDS.find((each) => each === event.data.word);
    return kind === undefined
      ? []
      : [
          {
            at: logIndexOf(event, index),
            kind,
            why: isString(event.data.why) ? event.data.why : "",
            dollars: asNumber(event.data.dollars),
          },
        ];
  });
  const acknowledged = new Set(
    ANSWER_KINDS.flatMap((kind) =>
      eventsOf(events, kind).flatMap(({ event: { data } }) => asNumbers(data.answers)),
    ),
  );
  return signals.filter(({ at }) => !acknowledged.has(at));
}
