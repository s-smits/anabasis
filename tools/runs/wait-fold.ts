import type { LogEvent } from "#src/kernel/log.ts";
import { asString, isNumber, isString } from "#src/meta/json-shape.ts";

export interface Wait {
  readonly for: string;
  readonly until: number;
}
export interface WaitOwner {
  readonly role: "builder" | "examiner" | "reviewer" | "solver";
  readonly id: string;
}
interface StandingWait {
  readonly wait: Wait;
  readonly owner: WaitOwner | null;
}

const OWNER_FIELDS = [
  ["solve", "solver"],
  ["referee", "reviewer"],
  ["exam", "examiner"],
  ["build", "builder"],
] as const;
const solveOf = (attempt: string): string => attempt.replace(/-\d+$/u, "");

function ownerOf({ data }: LogEvent): WaitOwner | null {
  for (const [field, role] of OWNER_FIELDS) {
    const id = asString(data[field]);
    if (id !== null) return { role, id };
  }
  return null;
}

function goesOn(owner: WaitOwner | null, { kind, data }: LogEvent): boolean {
  if (owner === null || kind === "campaign.ended") return true;
  if (owner.role === "builder") return kind.startsWith("build.");
  if (owner.role === "examiner") return kind.startsWith("exam.") || kind.startsWith("draft.");
  if (kind === "comparison.reported" || kind === "build.finished") return true;
  return owner.role === "reviewer"
    ? data.reader === owner.id
    : kind === "solve.started" && solveOf(asString(data.solve) ?? "") === solveOf(owner.id);
}

export function standingWaits(launchEvents: readonly LogEvent[]): StandingWait[] {
  let waits: StandingWait[] = [];
  for (const event of launchEvents) {
    const { at, kind, data } = event;
    if (kind === "campaign.word" || kind.endsWith(".call")) continue;
    if (kind.endsWith(".turn") && data.stopReason === "error") continue;
    if (kind !== "campaign.waited") waits = waits.filter(({ owner }) => !goesOn(owner, event));
    else if (isString(data.for) && isNumber(data.ms)) {
      waits.push({ wait: { for: data.for, until: Date.parse(at) + data.ms }, owner: ownerOf(event) });
    }
  }
  return waits;
}

export const standingWait = (launchEvents: readonly LogEvent[]): Wait | null =>
  standingWaits(launchEvents)
    .map(({ wait }) => wait)
    .toSorted((a, b) => a.until - b.until)
    .at(-1) ?? null;
