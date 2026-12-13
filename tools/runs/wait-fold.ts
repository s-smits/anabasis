import type { LogEvent } from "#src/kernel/log.ts";
import { sessionIdField } from "#src/kernel/trace.ts";
import { asRecord, asString, isNumber, isString } from "#src/meta/json-shape.ts";
import { waitableProviderReason } from "#src/solver/run.ts";

export interface Wait {
  readonly for: string;
  readonly until: number;
}

type WaitRole = "builder" | "examiner" | "reviewer" | "solver";

export interface WaitOwner {
  readonly role: WaitRole;
  readonly id?: string;
}

interface StandingWait {
  readonly wait: Wait;
  readonly since: number;
  readonly owners: readonly WaitOwner[];
}

const WAIT_BOUND_MS = 60 * 60_000;
const REFEREE_END_KINDS = new Set(["referee.finding", "referee.draft", "referee.brief", "referee.pair"]);
const SOLVE_PROGRESS_KINDS = new Set([
  "solve.started",
  "solve.turn",
  "solve.compacted",
  "solve.finished",
  "verdict",
]);
const POOL_ENTER_KINDS = new Set(["solve.started", "referee.turn", "referee.finding", "comparison.started"]);
const REFEREE_ID_FIELD = sessionIdField("referee");

type WaitScope = "comparison" | "build" | "exam" | "pool";

const ALL_WAIT_SCOPES: ReadonlySet<WaitScope> = new Set(["comparison", "build", "exam", "pool"]);
const COMPARISON_END_SCOPES: ReadonlySet<WaitScope> = new Set(["comparison", "build", "pool"]);
const BUILD_END_SCOPES: ReadonlySet<WaitScope> = new Set(["build", "pool"]);
const EXAM_END_SCOPES: ReadonlySet<WaitScope> = new Set(["exam"]);

interface TrackedWait {
  wait: Wait;
  readonly scope: WaitScope;
  since: number;
  order: number;
  readonly owners?: readonly WaitOwner[];
}

interface TrackedSolveWait extends TrackedWait {
  readonly priorAttempts: ReadonlySet<string>;
}

interface AmbiguousWait extends TrackedWait {
  readonly solveCandidates: Set<string>;
  readonly priorAttempts: Set<string>;
  includesExam: boolean;
}

interface WaitFoldState {
  readonly attemptsByBase: Map<string, Set<string>>;
  readonly comparisonBases: Set<string>;
  readonly unmatchedProviderBases: Set<string>;
  readonly solveWaits: Map<string, TrackedSolveWait>;
  readonly refereeWaits: Map<string, TrackedWait>;
  readonly ambiguousWaits: AmbiguousWait[];
  readonly poolWaits: TrackedWait[];
  examWait: TrackedWait | null;
  serialWait: TrackedWait | null;
  lastNonWaitKind: LogEvent["kind"] | null;
  inBuild: boolean;
  inComparison: boolean;
  inExam: boolean;
  inConcurrentPool: boolean;
}

const solveBaseOf = (solve: string): string => solve.replace(/-\d+$/u, "");

function waitOf({ at, kind, data }: LogEvent): Wait | null {
  if (kind !== "campaign.waited" || !isString(data.for)) return null;
  const started = Date.parse(at);
  const parsedUntil = isString(data.until) ? Date.parse(data.until) : Number.NaN;
  const byMs = isNumber(data.ms) && Number.isFinite(data.ms) && data.ms > 0 ? started + data.ms : Number.NaN;
  const until = Number.isFinite(parsedUntil)
    ? Number.isFinite(byMs)
      ? Math.max(parsedUntil, Math.min(byMs, parsedUntil + 5 * 60_000))
      : parsedUntil
    : Number.isFinite(byMs)
      ? byMs
      : started + WAIT_BOUND_MS;
  return { for: data.for, until };
}

function isWaitableProviderNonResult(event: LogEvent): boolean {
  const ending = asRecord(event.data.ending);
  if (ending?.outcome !== "non-result" || ending.kind !== "provider") return false;
  if (!isString(ending.reason)) return true;
  const at = Date.parse(event.at);
  return waitableProviderReason(ending.reason, Number.isFinite(at) ? new Date(at) : new Date());
}

function endedScopesOf({ kind, data }: LogEvent): ReadonlySet<WaitScope> | null {
  if (kind === "campaign.ended") return ALL_WAIT_SCOPES;
  if (
    kind === "comparison.started" ||
    kind === "comparison.reported" ||
    kind === "harness.promoted" ||
    kind === "harness.reverted"
  ) {
    return COMPARISON_END_SCOPES;
  }
  if (kind === "build.started" || kind === "build.finished") return BUILD_END_SCOPES;
  if (
    kind === "exam.started" ||
    kind === "exam.finished" ||
    kind === "draft.started" ||
    kind === "draft.finished"
  ) {
    return EXAM_END_SCOPES;
  }
  if (kind === "campaign.move") {
    const move = asString(data.move);
    if (move === "prepare") return null;
    if (move === "examine" || move === "draft") return EXAM_END_SCOPES;
    if (move === "build") return BUILD_END_SCOPES;
    if (move === "compare" || move === "promote" || move === "revert") return COMPARISON_END_SCOPES;
    return ALL_WAIT_SCOPES;
  }
  return null;
}

function waitScopeOf(state: WaitFoldState, solveOwner: string | null): WaitScope {
  if (solveOwner !== null && state.comparisonBases.has(solveOwner)) return "comparison";
  if (state.inComparison) return "comparison";
  if (state.inBuild) return "build";
  if (state.inExam) return "exam";
  return "pool";
}

function priorAttemptsOf(state: WaitFoldState, bases: Iterable<string>): Set<string> {
  const attempts = new Set<string>();
  for (const base of bases) {
    for (const id of state.attemptsByBase.get(base) ?? []) attempts.add(id);
  }
  return attempts;
}

function isLaterWait(candidate: Wait, order: number, existing: TrackedWait): boolean {
  return (
    candidate.until > existing.wait.until ||
    (candidate.until === existing.wait.until && order > existing.order)
  );
}

const latestAttemptOf = (state: WaitFoldState, base: string): string | undefined =>
  [...(state.attemptsByBase.get(base) ?? [])].at(-1);

const solveOwnerOf = (state: WaitFoldState, base: string, explicit?: string): WaitOwner => {
  const id = explicit ?? latestAttemptOf(state, base);
  return id === undefined ? { role: "solver" } : { role: "solver", id };
};

function poolOwnersOf(state: WaitFoldState): WaitOwner[] {
  const exam: WaitOwner[] = state.inExam ? [{ role: "examiner" }] : [];
  if (state.inComparison) return [{ role: "solver" }, { role: "reviewer" }, ...exam];
  if (state.inBuild) return [{ role: "solver" }, { role: "builder" }, ...exam];
  return exam;
}

function serialOwnersOf(state: WaitFoldState): WaitOwner[] {
  if (state.inBuild) return [{ role: "builder" }];
  if (state.inExam) return [{ role: "examiner" }];
  return [];
}

function recordAmbiguousWait(state: WaitFoldState, wait: Wait, since: number, order: number): boolean {
  const scope = state.inComparison ? "comparison" : state.inBuild ? "build" : "pool";
  const includesExam = state.inExam && state.lastNonWaitKind !== "solve.finished";
  if (state.unmatchedProviderBases.size > 0) {
    const existing = state.ambiguousWaits.find(
      (entry) => entry.scope === scope && entry.includesExam === includesExam,
    );
    if (existing !== undefined) {
      if (isLaterWait(wait, order, existing)) {
        existing.wait = wait;
        existing.since = since;
        existing.order = order;
      }
      for (const base of state.unmatchedProviderBases) {
        existing.solveCandidates.add(base);
        for (const id of state.attemptsByBase.get(base) ?? []) existing.priorAttempts.add(id);
      }
    } else {
      state.ambiguousWaits.push({
        wait,
        scope,
        since,
        order,
        solveCandidates: new Set(state.unmatchedProviderBases),
        priorAttempts: priorAttemptsOf(state, state.unmatchedProviderBases),
        includesExam,
      });
    }
    state.unmatchedProviderBases.clear();
    return true;
  }
  if (state.ambiguousWaits.length === 0) return false;
  const existing = state.ambiguousWaits.find((entry) => entry.scope === scope);
  if (existing === undefined) return false;
  if (isLaterWait(wait, order, existing)) {
    existing.wait = wait;
    existing.since = since;
    existing.order = order;
  }
  if (includesExam) existing.includesExam = true;
  return true;
}

function recordWaitEvent(state: WaitFoldState, event: LogEvent, order: number): void {
  const wait = waitOf(event);
  const since = Date.parse(event.at);
  const rawSolve = asString(event.data.solve);
  const solveOwner = rawSolve !== null ? solveBaseOf(rawSolve) : null;
  const refereeOwner = asString(event.data.referee);
  const examOwner = asString(event.data.exam);
  if (solveOwner !== null) {
    state.unmatchedProviderBases.delete(solveOwner);
    if (wait === null) state.solveWaits.delete(solveOwner);
    else {
      state.solveWaits.set(solveOwner, {
        wait,
        scope: waitScopeOf(state, solveOwner),
        since,
        order,
        owners: [solveOwnerOf(state, solveOwner, rawSolve ?? undefined)],
        priorAttempts: new Set(state.attemptsByBase.get(solveOwner)),
      });
    }
    return;
  }
  if (refereeOwner !== null) {
    if (wait === null) state.refereeWaits.delete(refereeOwner);
    else {
      state.refereeWaits.set(refereeOwner, {
        wait,
        scope: waitScopeOf(state, null),
        since,
        order,
        owners: [{ role: "reviewer", id: refereeOwner }],
      });
    }
    return;
  }
  if (examOwner !== null) {
    state.examWait =
      wait === null
        ? null
        : { wait, scope: "exam", since, order, owners: [{ role: "examiner", id: examOwner }] };
    return;
  }
  if (wait === null) return;
  if (state.lastNonWaitKind === "exam.finished" || state.lastNonWaitKind === "draft.finished") {
    state.examWait = { wait, scope: "exam", since, order, owners: [{ role: "examiner" }] };
    return;
  }
  if (state.lastNonWaitKind === "build.finished") {
    state.serialWait = { wait, scope: "pool", since, order, owners: [{ role: "builder" }] };
    return;
  }
  if (
    state.unmatchedProviderBases.size === 1 &&
    (state.lastNonWaitKind === "solve.finished" || !state.inExam)
  ) {
    const [base] = state.unmatchedProviderBases;
    if (base !== undefined) {
      state.unmatchedProviderBases.delete(base);
      state.solveWaits.set(base, {
        wait,
        scope: waitScopeOf(state, base),
        since,
        order,
        owners: [solveOwnerOf(state, base)],
        priorAttempts: new Set(state.attemptsByBase.get(base)),
      });
      return;
    }
  }
  if (recordAmbiguousWait(state, wait, since, order)) return;
  if (state.inExam) {
    state.examWait = { wait, scope: "exam", since, order, owners: [{ role: "examiner" }] };
    return;
  }
  if (state.inConcurrentPool) {
    state.poolWaits.push({
      wait,
      scope: waitScopeOf(state, null),
      since,
      order,
      owners: poolOwnersOf(state),
    });
    return;
  }
  state.serialWait = { wait, scope: "pool", since, order, owners: serialOwnersOf(state) };
}

function pruneAmbiguousWaits(waits: AmbiguousWait[], endedScopes: ReadonlySet<WaitScope> | null): void {
  for (let i = waits.length - 1; i >= 0; i -= 1) {
    const entry = waits[i];
    if (entry === undefined) continue;
    if (endedScopes?.has("exam") === true) entry.includesExam = false;
    if (endedScopes?.has(entry.scope) === true || (entry.solveCandidates.size === 0 && !entry.includesExam)) {
      waits.splice(i, 1);
    }
  }
}

function clearSupersededWaits(
  state: WaitFoldState,
  { kind, data }: LogEvent,
  endedScopes: ReadonlySet<WaitScope> | null,
): void {
  if (endedScopes !== null) {
    for (const [owner, entry] of state.solveWaits) {
      if (endedScopes.has(entry.scope)) state.solveWaits.delete(owner);
    }
    for (const [owner, entry] of state.refereeWaits) {
      if (endedScopes.has(entry.scope)) state.refereeWaits.delete(owner);
    }
    if (state.examWait !== null && endedScopes.has(state.examWait.scope)) state.examWait = null;
    for (let i = state.poolWaits.length - 1; i >= 0; i -= 1) {
      const entry = state.poolWaits[i];
      if (entry !== undefined && endedScopes.has(entry.scope)) state.poolWaits.splice(i, 1);
    }
  }
  if (kind === "exam.turn" || kind === "draft.turn") {
    state.examWait = null;
    for (const entry of state.ambiguousWaits) entry.includesExam = false;
  }
  if (kind === "referee.turn" || REFEREE_END_KINDS.has(kind)) {
    const reader = asString(data[REFEREE_ID_FIELD]);
    if (reader !== null) state.refereeWaits.delete(reader);
    if (Array.isArray(data.readers)) {
      for (const vote of data.readers) {
        if (isString(vote)) state.refereeWaits.delete(vote);
      }
    }
  }
  if (isString(data.solve) && SOLVE_PROGRESS_KINDS.has(kind)) {
    const base = solveBaseOf(data.solve);
    if (kind === "solve.started") state.unmatchedProviderBases.delete(base);
    const owned = state.solveWaits.get(base);
    if (owned !== undefined && (kind === "solve.started" || !owned.priorAttempts.has(data.solve))) {
      state.solveWaits.delete(base);
    }
    for (const entry of state.ambiguousWaits) {
      if (
        entry.solveCandidates.has(base) &&
        (kind === "solve.started" || !entry.priorAttempts.has(data.solve))
      ) {
        entry.solveCandidates.delete(base);
      }
    }
  }
  pruneAmbiguousWaits(state.ambiguousWaits, endedScopes);
}

function advanceWaitScope(
  state: WaitFoldState,
  event: LogEvent,
  endedScopes: ReadonlySet<WaitScope> | null,
): void {
  const { kind, data } = event;
  if (kind === "solve.started" && isString(data.solve)) {
    const base = solveBaseOf(data.solve);
    const set = state.attemptsByBase.get(base) ?? new Set<string>();
    set.add(data.solve);
    state.attemptsByBase.set(base, set);
    if (isString(data.comparison)) state.comparisonBases.add(base);
  }
  if (kind === "solve.finished" && isString(data.solve) && isWaitableProviderNonResult(event)) {
    state.unmatchedProviderBases.add(solveBaseOf(data.solve));
  }
  if (endedScopes?.has("pool") === true) {
    state.unmatchedProviderBases.clear();
    state.inConcurrentPool = false;
  }
  if (kind === "build.started") state.inBuild = true;
  else if (kind === "build.finished") state.inBuild = false;
  else if (kind === "comparison.started") state.inComparison = true;
  else if (kind === "comparison.reported") state.inComparison = false;
  else if (kind === "exam.started" || kind === "draft.started") state.inExam = true;
  else if (kind === "exam.finished" || kind === "draft.finished") state.inExam = false;
  else if (kind === "campaign.ended") {
    state.inBuild = false;
    state.inComparison = false;
    state.inExam = false;
  }
  if (POOL_ENTER_KINDS.has(kind)) state.inConcurrentPool = true;
  state.lastNonWaitKind = kind;
}

function activeEntries(
  launchEvents: readonly LogEvent[],
): (TrackedWait & { readonly resolvedOwners: readonly WaitOwner[] })[] {
  const state: WaitFoldState = {
    attemptsByBase: new Map(),
    comparisonBases: new Set(),
    unmatchedProviderBases: new Set(),
    solveWaits: new Map(),
    refereeWaits: new Map(),
    ambiguousWaits: [],
    poolWaits: [],
    examWait: null,
    serialWait: null,
    lastNonWaitKind: null,
    inBuild: false,
    inComparison: false,
    inExam: false,
    inConcurrentPool: false,
  };
  for (let order = 0; order < launchEvents.length; order += 1) {
    const event = launchEvents[order];
    if (event === undefined) continue;
    const { kind, data } = event;
    if (kind === "campaign.word" || kind.endsWith(".call")) continue;
    if (kind.endsWith(".turn") && data.stopReason === "error") continue;
    if (kind === "campaign.waited") {
      recordWaitEvent(state, event, order);
      continue;
    }
    state.serialWait = null;
    const endedScopes = endedScopesOf(event);
    clearSupersededWaits(state, event, endedScopes);
    advanceWaitScope(state, event, endedScopes);
  }
  const withOwners = (entry: TrackedWait) => ({ ...entry, resolvedOwners: entry.owners ?? [] });
  return [
    ...[...state.solveWaits.values()].map(withOwners),
    ...[...state.refereeWaits.values()].map(withOwners),
    ...state.ambiguousWaits.map((entry) => ({
      ...entry,
      resolvedOwners: [
        ...[...entry.solveCandidates].map((base) => solveOwnerOf(state, base)),
        ...(entry.includesExam ? [{ role: "examiner" as const }] : []),
      ],
    })),
    ...state.poolWaits.map(withOwners),
    ...(state.examWait === null ? [] : [withOwners(state.examWait)]),
    ...(state.serialWait === null ? [] : [withOwners(state.serialWait)]),
  ];
}

export const standingWaits = (launchEvents: readonly LogEvent[]): StandingWait[] =>
  activeEntries(launchEvents).map(({ wait, since, resolvedOwners }) => ({
    wait,
    since,
    owners: resolvedOwners,
  }));

export function standingWait(launchEvents: readonly LogEvent[]): StandingWait | null {
  let chosen: (TrackedWait & { readonly resolvedOwners: readonly WaitOwner[] }) | null = null;
  for (const entry of activeEntries(launchEvents)) {
    if (chosen === null || isLaterWait(entry.wait, entry.order, chosen)) chosen = entry;
  }
  return chosen === null ? null : { wait: chosen.wait, since: chosen.since, owners: chosen.resolvedOwners };
}
