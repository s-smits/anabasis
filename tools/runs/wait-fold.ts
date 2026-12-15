import type { LogEvent } from "#src/kernel/log.ts";
import { waitableProviderReason } from "#src/kernel/solve.ts";
import { sessionIdField } from "#src/kernel/trace.ts";
import { asRecord, asString, isNumber, isString } from "#src/meta/json-shape.ts";

export interface Wait {
  readonly for: string;
  readonly until: number;
}
export interface WaitOwner {
  readonly role: "builder" | "examiner" | "reviewer" | "solver";
  readonly id: string | null;
}
interface StandingWait {
  readonly wait: Wait;
  readonly since: number;
  readonly owners: readonly WaitOwner[];
}
type WaitScope = "comparison" | "build" | "exam" | "pool";
type WaitKind = "solve" | "referee" | "exam" | "ambiguous" | "pool" | "serial";
interface TrackedWait {
  readonly kind: WaitKind;
  readonly key: string;
  readonly scope: WaitScope;
  readonly owners: readonly WaitOwner[];
  readonly solves: Set<string>;
  readonly prior: Set<string>;
  exam: boolean;
  wait: Wait;
  since: number;
  order: number;
}

interface WaitFoldState {
  readonly attempts: Map<string, Set<string>>;
  readonly comparisonBases: Set<string>;
  readonly unmatched: Set<string>;
  readonly phases: Set<WaitScope>;
  waits: TrackedWait[];
  lastKind: LogEvent["kind"] | null;
}

const WAIT_BOUND_MS = 60 * 60_000;
const REFEREE_ENDS = new Set(["referee.finding", "referee.draft", "referee.brief", "referee.pair"]);
const SOLVE_KINDS = new Set(["solve.started", "solve.turn", "solve.compacted", "solve.finished", "verdict"]);
const POOL_ENTER = new Set(["solve.started", "referee.turn", "referee.finding", "comparison.started"]);
const REFEREE_ID = sessionIdField("referee");
const ALL_ENDS = "comparison,build,exam,pool";
const COMP_ENDS = "comparison,build,pool";

const owner = (role: WaitOwner["role"], id: string | null = null): WaitOwner => ({ role, id });
const solveBaseOf = (solve: string): string => solve.replace(/-\d+$/u, "");

function phaseOf(k: string): readonly ["comparison" | "build" | "exam", boolean] | null {
  if (k === "build.started" || k === "build.finished") return ["build", k === "build.started"];
  if (k === "comparison.started" || k === "comparison.reported") {
    return ["comparison", k === "comparison.started"];
  }
  if (k === "exam.started" || k === "draft.started") return ["exam", true];
  return k === "exam.finished" || k === "draft.finished" ? ["exam", false] : null;
}

function waitOf({ at, kind, data }: LogEvent): Wait | null {
  if (kind !== "campaign.waited" || !isString(data.for)) return null;
  const started = Date.parse(at);
  const parsed = isString(data.until) ? Date.parse(data.until) : Number.NaN;
  const byMs = isNumber(data.ms) && Number.isFinite(data.ms) && data.ms > 0 ? started + data.ms : Number.NaN;
  if (!Number.isFinite(parsed)) {
    return { for: data.for, until: Number.isFinite(byMs) ? byMs : started + WAIT_BOUND_MS };
  }
  const until = Number.isFinite(byMs) ? Math.max(parsed, Math.min(byMs, parsed + 5 * 60_000)) : parsed;
  return { for: data.for, until };
}

function endedScopesOf({ kind, data }: LogEvent): string | null {
  if (kind === "campaign.ended") return ALL_ENDS;
  if (kind === "harness.promoted" || kind === "harness.reverted") return COMP_ENDS;
  const phase = phaseOf(kind)?.[0];
  if (phase !== undefined) return phase === "exam" ? "exam" : phase === "build" ? "build,pool" : COMP_ENDS;
  if (kind !== "campaign.move") return null;
  const move = asString(data.move);
  if (move === "prepare") return null;
  if (move === "examine" || move === "draft") return "exam";
  if (move === "build") return "build,pool";
  return move === "compare" || move === "promote" || move === "revert" ? COMP_ENDS : ALL_ENDS;
}

function scopeOf(s: WaitFoldState, solve: string | null): WaitScope {
  if ((solve !== null && s.comparisonBases.has(solve)) || s.phases.has("comparison")) return "comparison";
  if (s.phases.has("build")) return "build";
  return s.phases.has("exam") ? "exam" : "pool";
}

const solveOwnerOf = (s: WaitFoldState, base: string, explicit: string | null = null): WaitOwner =>
  owner("solver", explicit ?? [...(s.attempts.get(base) ?? [])].at(-1) ?? null);

function recordAmbiguous(s: WaitFoldState, stamp: { wait: Wait; since: number; order: number }): boolean {
  const scope = s.phases.has("comparison") ? "comparison" : s.phases.has("build") ? "build" : "pool";
  const exam = s.phases.has("exam") && s.lastKind !== "solve.finished";
  const fresh = s.unmatched.size > 0;
  const hit = s.waits.find((e) => e.kind === "ambiguous" && e.scope === scope && (!fresh || e.exam === exam));
  if (!fresh && hit === undefined) return false;
  const prior = new Set([...s.unmatched].flatMap((b) => [...(s.attempts.get(b) ?? [])]));
  if (hit !== undefined) {
    const { until } = stamp.wait;
    if (until > hit.wait.until || (until === hit.wait.until && stamp.order > hit.order)) {
      [hit.wait, hit.since, hit.order] = [stamp.wait, stamp.since, stamp.order];
    }
    hit.exam ||= exam;
    for (const base of s.unmatched) hit.solves.add(base);
    for (const id of prior) hit.prior.add(id);
  } else {
    const solves = new Set(s.unmatched);
    s.waits.push({ kind: "ambiguous", key: "", ...stamp, scope, owners: [], solves, prior, exam });
  }
  s.unmatched.clear();
  return true;
}

function recordWaitEvent(s: WaitFoldState, event: LogEvent, order: number): void {
  const wait = waitOf(event);
  const stamp = wait === null ? null : { wait, since: Date.parse(event.at), order };
  const put = (kind: WaitKind, key: string, scope: WaitScope, owners: readonly WaitOwner[]) => {
    const i = kind === "pool" ? -1 : s.waits.findIndex((e) => e.kind === kind && e.key === key);
    if (i !== -1) s.waits.splice(i, 1);
    if (stamp === null) return;
    const solves = new Set(kind === "solve" ? [key] : []);
    const prior = new Set(kind === "solve" ? s.attempts.get(key) : []);
    s.waits.push({ kind, key, ...stamp, scope, owners, solves, prior, exam: kind === "exam" });
  };
  const rawSolve = asString(event.data.solve);
  const solve = rawSolve === null ? null : solveBaseOf(rawSolve);
  const referee = asString(event.data.referee);
  const exam = asString(event.data.exam);
  if (solve !== null) {
    s.unmatched.delete(solve);
    put("solve", solve, scopeOf(s, solve), [solveOwnerOf(s, solve, rawSolve)]);
  } else if (referee !== null) put("referee", referee, scopeOf(s, null), [owner("reviewer", referee)]);
  else if (exam !== null) put("exam", "", "exam", [owner("examiner", exam)]);
  else if (stamp !== null) {
    if (s.lastKind === "exam.finished" || s.lastKind === "draft.finished") {
      put("exam", "", "exam", [owner("examiner")]);
    } else if (s.lastKind === "build.finished") put("serial", "", "pool", [owner("builder")]);
    else if (s.unmatched.size === 1 && (s.lastKind === "solve.finished" || !s.phases.has("exam"))) {
      const [base] = s.unmatched;
      if (base !== undefined) {
        s.unmatched.delete(base);
        put("solve", base, scopeOf(s, base), [solveOwnerOf(s, base)]);
      }
    } else if (!recordAmbiguous(s, stamp)) {
      if (s.phases.has("exam")) put("exam", "", "exam", [owner("examiner")]);
      else if (s.phases.has("pool")) {
        const peer = s.phases.has("comparison") ? owner("reviewer") : owner("builder");
        const owners = s.phases.has("comparison") || s.phases.has("build") ? [owner("solver"), peer] : [];
        put("pool", "", scopeOf(s, null), owners);
      } else put("serial", "", "pool", s.phases.has("build") ? [owner("builder")] : []);
    }
  }
}

function clearOnEvent(s: WaitFoldState, { kind, data }: LogEvent, ended: string | null): void {
  const examTurn = kind === "exam.turn" || kind === "draft.turn";
  const readers = Array.isArray(data.readers) ? data.readers.filter(isString) : [];
  const refs =
    kind === "referee.turn" || REFEREE_ENDS.has(kind)
      ? new Set([asString(data[REFEREE_ID]), ...readers])
      : null;
  const solveId = SOLVE_KINDS.has(kind) ? asString(data.solve) : null;
  const solveBase = solveId === null ? null : solveBaseOf(solveId);
  if (kind === "solve.started" && solveBase !== null) s.unmatched.delete(solveBase);
  const kept: TrackedWait[] = [];
  for (const e of s.waits) {
    if (e.kind === "serial" || ended?.includes(e.scope) === true) continue;
    if (e.kind === "referee" && refs?.has(e.key) === true) continue;
    if (examTurn || ended?.includes("exam") === true) e.exam = false;
    if (solveId !== null && solveBase !== null && (kind === "solve.started" || !e.prior.has(solveId))) {
      e.solves.delete(solveBase);
    }
    if (e.kind === "pool" || e.kind === "referee" || e.solves.size > 0 || e.exam) kept.push(e);
  }
  s.waits = kept;
}

function advanceScope(s: WaitFoldState, event: LogEvent, ended: string | null): void {
  const { kind, data } = event;
  const solve = asString(data.solve);
  if (kind === "solve.started" && solve !== null) {
    const base = solveBaseOf(solve);
    s.attempts.set(base, (s.attempts.get(base) ?? new Set<string>()).add(solve));
    if (isString(data.comparison)) s.comparisonBases.add(base);
  } else if (kind === "solve.finished" && solve !== null) {
    const ending = asRecord(data.ending);
    const at = Date.parse(event.at);
    const waitable =
      !isString(ending?.reason) ||
      waitableProviderReason(ending.reason, Number.isFinite(at) ? new Date(at) : new Date());
    if (ending?.outcome === "non-result" && ending.kind === "provider" && waitable)
      s.unmatched.add(solveBaseOf(solve));
  }
  if (ended?.includes("pool") === true) {
    s.unmatched.clear();
    s.phases.delete("pool");
  }
  const phase = phaseOf(kind);
  if (phase !== null) s.phases[phase[1] ? "add" : "delete"](phase[0]);
  else if (kind === "campaign.ended") s.phases.clear();
  if (POOL_ENTER.has(kind)) s.phases.add("pool");
  s.lastKind = kind;
}

export function standingWaits(launchEvents: readonly LogEvent[]): StandingWait[] {
  const s: WaitFoldState = {
    attempts: new Map(),
    comparisonBases: new Set(),
    unmatched: new Set(),
    phases: new Set(),
    waits: [],
    lastKind: null,
  };
  for (const [order, event] of launchEvents.entries()) {
    if (event.kind === "campaign.word" || event.kind.endsWith(".call")) continue;
    if (event.kind.endsWith(".turn") && event.data.stopReason === "error") continue;
    if (event.kind === "campaign.waited") recordWaitEvent(s, event, order);
    else {
      const ended = endedScopesOf(event);
      clearOnEvent(s, event, ended);
      advanceScope(s, event, ended);
    }
  }
  return s.waits
    .toSorted((a, b) => a.order - b.order)
    .map((e) => ({
      wait: e.wait,
      since: e.since,
      owners:
        e.kind === "ambiguous"
          ? [...[...e.solves].map((b) => solveOwnerOf(s, b)), ...(e.exam ? [owner("examiner")] : [])]
          : e.owners,
    }));
}

export function standingWait(launchEvents: readonly LogEvent[]): StandingWait | null {
  let best: StandingWait | null = null;
  for (const cur of standingWaits(launchEvents)) {
    if (best === null || cur.wait.until >= best.wait.until) best = cur;
  }
  return best;
}
