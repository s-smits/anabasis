import { type EventKind, eventsOf, type LogEvent } from "../kernel/log.ts";
import { isString } from "../meta/json-shape.ts";

export type Ending =
  | "budget"
  | "stop"
  | "exam"
  | "no-room"
  | "environment"
  | "operator"
  | "control"
  | "finished";

export type ScheduledAction = (
  | { readonly move: "draft"; readonly why: string }
  | { readonly move: "accept"; readonly why: string }
  | { readonly move: "prepare"; readonly why: string }
  | { readonly move: "examine"; readonly why: string; readonly answers?: readonly number[] }
  | { readonly move: "build"; readonly why: string }
  | {
      readonly move: "compare";
      readonly why: string;
      readonly fresh: string;
      readonly reference: string;
      readonly id?: string;
    }
  | { readonly move: "promote"; readonly why: string; readonly harness: string }
  | { readonly move: "revert"; readonly why: string; readonly harness: string }
  | {
      readonly move: "end";
      readonly why: string;
      readonly ending: Ending;
      readonly answers?: readonly number[];
    }
) & { readonly code: string };

export const short = (digest: string): string => digest.slice(0, 8);

const MOVE_SAY: Readonly<Partial<Record<ScheduledAction["move"], string>>> = {
  draft: "Examiner drafts the exam",
  accept: "audit the exam checker",
  prepare: "prepare and release practice tasks",
  examine: "wake Examiner",
  build: "run Builder",
};

export function decidedLine(decided: ScheduledAction): string {
  const named = (harness: string) => (harness === "starter" ? "the Starter Pack" : short(harness));
  const what =
    MOVE_SAY[decided.move] ??
    (decided.move === "compare"
      ? `compare ${named(decided.fresh)} against ${named(decided.reference)}`
      : decided.move === "promote"
        ? `promote harness ${short(decided.harness)}`
        : decided.move === "revert"
          ? `revert reference to ${named(decided.harness)}`
          : `campaign ends (${decided.move === "end" ? decided.ending : ""})`);
  return `${what}: ${decided.why}`;
}

export type Called = (harness: string) => string;

const NAMING: Readonly<Partial<Record<EventKind, readonly string[]>>> = {
  "build.started": ["parent"],
  "harness.version": ["parent", "version"],
  "build.finished": ["harness"],
  "build.checkpoint": ["harness"],
  "harness.imported": ["harness"],
  "comparison.started": ["starter", "old", "fresh"],
  "harness.promoted": ["harness"],
  "harness.reverted": ["harness", "from"],
};

export const DIGEST = /^[0-9a-f]{64}$/u;

function letters(nth: number): string {
  const rest = Math.floor(nth / 26);
  const last = String.fromCodePoint(65 + (nth % 26));
  return rest === 0 ? last : `${letters(rest - 1)}${last}`;
}

const NAMING_KINDS: readonly EventKind[] = [
  "build.started",
  "harness.version",
  "build.finished",
  "build.checkpoint",
  "harness.imported",
  "comparison.started",
  "harness.promoted",
  "harness.reverted",
];

export function namesOf(events: readonly LogEvent[]): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  let next = 1;
  for (const {
    event: { kind, data },
  } of eventsOf(events, NAMING_KINDS)) {
    for (const field of NAMING[kind] ?? []) {
      const digest = data[field];
      if (!isString(digest) || !DIGEST.test(digest) || names.has(digest)) continue;
      if (field === "starter" || (kind === "build.started" && field === "parent")) names.set(digest, "A");
      else {
        names.set(digest, letters(next));
        next += 1;
      }
    }
  }
  return names;
}

export function calledBy(names: ReadonlyMap<string, string>): Called {
  return (harness) => {
    const letter = names.get(harness);
    if (letter !== undefined) return `${letter} (${short(harness)})`;
    return DIGEST.test(harness) ? short(harness) : harness;
  };
}
