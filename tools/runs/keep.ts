import type { LogEvent } from "#src/kernel/log.ts";
import { nonRetryableProvider } from "#src/kernel/solve.ts";
import { requestedModels, traced, type TraceRole } from "#src/kernel/trace.ts";
import { HOUR_MS } from "#src/meta/clock.ts";
import { isNumber, isString } from "#src/meta/json-shape.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { envRunsFile } from "./host-config.ts";
import {
  allowedLogins,
  asGathered,
  atCap,
  billsLogin,
  fiveHourWith,
  liveEverywhere,
  plainOnly,
  readNotClosed,
  room,
  seatModels,
  startRefusal,
} from "./logins.ts";
import type { Env, readLogins } from "./logins.ts";
import { checkStart, lastRun, leaveKeeper, rerun, said, start, stop, WAIT_HOURS } from "./manage.ts";
import type { Started, StartGuard } from "./manage.ts";
import {
  effectiveEndedOf,
  GOES_ON,
  launchedIn,
  launchOf,
  lifeOf,
  type Live,
  payerOf,
  type RunState,
  stateOf,
} from "./receipt.ts";
import { keepers, logEvents, Misused, processes, type Run, runNamed, writers } from "./registry.ts";
import { standingWaits, type WaitOwner } from "./wait-fold.ts";

export type Turn = "watch" | "move" | "continue" | "done";

interface LaunchRef {
  readonly at: string | null;
  readonly pid: number | null;
  readonly login: string | undefined;
  readonly flags: readonly string[];
}

interface MoveSnapshot {
  readonly turn: Turn;
  readonly launch: LaunchRef;
  readonly waitUntil: number | null;
  readonly pids: readonly number[] | null;
}

interface TurnContext {
  readonly events: readonly LogEvent[];
  readonly flags: readonly string[];
  readonly launched: number;
  readonly now: number;
  readonly waitMs: number;
}

const sameLaunch = (a: LaunchRef, b: LaunchRef): boolean =>
  a.at === b.at && a.pid === b.pid && a.login === b.login;
const samePids = (a: readonly number[] | null, b: readonly number[] | null): boolean =>
  a === null || b === null || (a.length === b.length && a.every((pid, idx) => pid === b[idx]));
const ownsWriters = (launch: LaunchRef, pids: readonly number[] | null): boolean =>
  pids === null ||
  (isNumber(launch.pid) &&
    Number.isInteger(launch.pid) &&
    launch.pid > 0 &&
    pids.length > 0 &&
    pids.every((pid) => pid === launch.pid));

const turnUnchanged = (
  before: MoveSnapshot,
  fresh: { readonly turn: Turn; readonly waitUntil: number | null },
  hands: Pick<Hands, "last" | "writers">,
): boolean =>
  fresh.turn === before.turn &&
  sameLaunch(hands.last(), before.launch) &&
  samePids(hands.writers(), before.pids) &&
  (before.turn !== "move" ||
    (ownsWriters(before.launch, hands.writers()) && fresh.waitUntil === before.waitUntil));

interface Hands {
  readonly events: () => readonly LogEvent[];
  readonly stands: (events: readonly LogEvent[], now: number, afterMove: boolean) => RunState;
  readonly launched: (events: readonly LogEvent[]) => number;
  readonly last: () => LaunchRef;
  readonly writers: () => readonly number[] | null;
  readonly fleet: () => Promise<{ live: Live[]; unasked: string[] }>;
  readonly read: typeof readLogins;
  readonly checkStart: (login: string | undefined, flags: readonly string[]) => Promise<void>;
  readonly stop: (pids: readonly number[] | null) => Promise<void>;
  readonly start: (login: string | undefined, guard: StartGuard) => Promise<Started>;
  readonly say: (line: string) => void;
  readonly clock: () => number | null;
  readonly env: Env;
}

const LOOK_MS = 60_000;
const ASK_MS = 10 * 60_000;
const BARREN = 3;
const SEAT_ROLE: Readonly<Record<TraceRole, "builder" | "examiner" | "reviewer" | "solver">> = {
  build: "builder",
  exam: "examiner",
  draft: "examiner",
  referee: "reviewer",
  solve: "solver",
};

function refusalOnClaudeLogin(events: readonly LogEvent[], why: string, flags: readonly string[]): boolean {
  if (!billsLogin(events, flags)) return false;
  if (/disabled Claude subscription access/u.test(why)) return true;
  const asked = requestedModels(events);
  const models = seatModels(events, flags);
  const endedAt = events.findLastIndex(({ kind }) => kind === "campaign.ended");
  for (const event of (endedAt === -1 ? events : events.slice(0, endedAt)).toReversed()) {
    if (event.kind === "campaign.ended") break;
    const err = event.data.error;
    if (!event.kind.endsWith(".turn") || !isString(err) || !nonRetryableProvider(err) || !why.includes(err)) {
      continue;
    }
    const turn = traced(event, 0);
    const model = turn === null ? undefined : (asked.get(turn.id) ?? models[SEAT_ROLE[turn.seat]]);
    if (model !== undefined) return model.startsWith("claude/");
  }
  return false;
}

const turnsIn = (events: readonly LogEvent[]): number =>
  events.filter(({ kind, data }) => kind.endsWith(".turn") && data.stopReason !== "error").length;

function claudeWaitUntil({ events, flags, launched, now, waitMs }: TurnContext): number | null {
  if (!billsLogin(events, flags)) return null;
  const asked = requestedModels(events);
  const models = seatModels(events, flags);
  const isClaudeOwner = ({ role, id }: WaitOwner): boolean => {
    const model = (id === null ? undefined : asked.get(id)) ?? models[role];
    return model === undefined || model.startsWith("claude/");
  };
  const waits = standingWaits(events.slice(launched))
    .filter(
      ({ wait, owners }) =>
        wait.for === "provider" &&
        wait.until - now > waitMs &&
        (owners.length === 0 || owners.some(isClaudeOwner)),
    )
    .map(({ wait }) => wait.until);
  return waits.length === 0 ? null : Math.max(...waits);
}

function keeperTurnOf(
  state: RunState,
  ctx: TurnContext,
): { readonly turn: Turn; readonly moveUntil: number | null } {
  const builder = ctx.events.findLast(({ kind }) => kind === "build.started" || kind === "build.finished");
  if (state.kind !== "waiting" || state.draining === true) {
    const turn = turnOf(state, ctx.now, ctx.waitMs);
    return {
      turn: builder !== undefined && builder.data.durable !== true && turn === "continue" ? "done" : turn,
      moveUntil: null,
    };
  }
  if (builder !== undefined) {
    return { turn: "watch", moveUntil: null };
  }
  const moveUntil = claudeWaitUntil(ctx);
  return moveUntil === null ? { turn: "watch", moveUntil: null } : { turn: "move", moveUntil };
}

export function turnOf(state: RunState, now: number, waitMs: number): Turn {
  if (state.kind === "waiting") {
    return state.draining !== true && state.wait.for === "provider" && state.wait.until - now > waitMs
      ? "move"
      : "watch";
  }
  if (state.kind === "ended") return state.ending === GOES_ON ? "continue" : "done";
  if (state.kind === "stopped" && state.pause !== undefined) return "done";
  return state.kind === "kept" || state.kind === "stopped" ? "continue" : "watch";
}

export async function nextLogin(
  turn: Turn,
  { current, spent, billed }: { current: string | undefined; spent: ReadonlySet<string>; billed: boolean },
  roomy: () => Promise<readonly string[]>,
  full: (login: string) => Promise<boolean>,
): Promise<string | undefined | null> {
  if (!billed) return turn === "move" ? null : undefined;
  if (turn === "continue" && current !== undefined && !spent.has(current) && !(await full(current))) {
    return current;
  }
  return (await roomy())[0] ?? null;
}

export async function roomFor(
  logins: readonly string[],
  spent: ReadonlySet<string>,
  { live, unasked }: { live: readonly Live[]; unasked: readonly string[] },
  {
    read = readNotClosed,
    env = runtimeProcess.env,
    now = Date.now(),
  }: { read?: typeof readLogins; env?: Env; now?: number } = {},
): Promise<{ logins: string[]; why: string }> {
  if (unasked.length > 0) return { logins: [], why: "" };
  const out = new Set([...spent, ...atCap(env, logins, live)]);
  const readings = await read(
    logins.filter((login) => !out.has(login)),
    env,
  );
  const forecast = readings.map((reading) => ({
    login: reading.login,
    at: fiveHourWith(reading, live.filter((run) => run.login === reading.login).length, now),
  }));
  const over = forecast.filter(({ at }) => at !== null && at >= 100).map(({ login }) => login);
  const unread = forecast.filter(({ at }) => at === null).map(({ login }) => login);
  const reasons = [
    ...(over.length === 0 ? [] : [`login ${over.join(", ")} would reach five hours with this run added`]),
    ...(unread.length === 0 ? [] : [`login ${unread.join(", ")} could not be read`]),
  ];
  return { logins: room(readings, logins, new Set([...out, ...over, ...unread])), why: reasons.join("; ") };
}

export const keeperActed = (line: string): boolean =>
  /: (?:move|continue) (?:on login|without a login)|; left waiting$|(?:no seat took a model turn|non-retryable provider refusal[^:]*): kept no longer$/u.test(
    line,
  );

const doneLine = (name: string, state: RunState): string =>
  state.kind === "ended"
    ? `${name} ended on ${state.ending}: kept no longer`
    : state.kind === "stopped" && state.pause !== undefined
      ? `${name} paused (${state.pause.why}): kept no longer`
      : `${name} lost its Builder conversation: kept no longer`;

const stopWordCount = (events: readonly LogEvent[]): number =>
  events.filter(
    ({ kind, data }) => kind === "campaign.word" && (data.word === "stop" || data.word === "pause"),
  ).length;

const moveActive = (
  pending: { readonly launch: LaunchRef; readonly stopWords: number } | null,
  launch: LaunchRef,
  events: readonly LogEvent[],
): boolean =>
  pending !== null && sameLaunch(launch, pending.launch) && stopWordCount(events) === pending.stopWords;

export function keeperOf(name: string, pool: () => Promise<readonly string[]>, waitMs: number, hands: Hands) {
  const spentUntil = new Map<string, number>();
  let [barren, worked, waitedOn, askAt] = [0, -1, "", 0];
  let pendingMove: { readonly launch: LaunchRef; readonly stopWords: number } | null = null;
  const act = (now: number, what: string) => hands.say(`${new Date(now).toISOString()} ${name}: ${what}`);
  const finish = (state: RunState): true => {
    pendingMove = null;
    hands.say(doneLine(name, state));
    return true;
  };
  const readTurn = (
    events: readonly LogEvent[],
    flags: readonly string[],
    now: number,
    afterMove: boolean,
  ) => {
    const state = hands.stands(events, now, afterMove);
    return {
      state,
      ...keeperTurnOf(state, { events, flags, launched: hands.launched(events), now, waitMs }),
    };
  };
  const stopForMove = async (
    writerPids: readonly number[] | null,
    launchBefore: LaunchRef,
    freshNow: number,
  ): Promise<"go" | "watch" | "done"> => {
    await hands.stop(writerPids);
    if (!sameLaunch(hands.last(), launchBefore)) return "watch";
    const afterEvents = hands.events();
    pendingMove = { launch: launchBefore, stopWords: stopWordCount(afterEvents) };
    const { state: afterState, turn: afterTurn } = readTurn(
      afterEvents,
      launchBefore.flags,
      hands.clock() ?? freshNow,
      true,
    );
    if (afterTurn === "done") {
      finish(afterState);
      return "done";
    }
    return afterTurn === "watch" ? "watch" : "go";
  };
  return async (now: number): Promise<boolean> => {
    const events = hands.events();
    const launchBefore = hands.last();
    const resumingMove = moveActive(pendingMove, launchBefore, events);
    if (!resumingMove) pendingMove = null;
    const { state, turn, moveUntil } = readTurn(events, launchBefore.flags, now, resumingMove);
    if (turn === "done") return finish(state);
    if (turn === "watch") {
      [waitedOn, askAt] = ["", 0];
      return false;
    }
    const { login: current, flags } = launchBefore;
    const writerPids = hands.writers();
    if (turn === "move" && !ownsWriters(launchBefore, writerPids)) return false;
    const logins = await pool();
    if (turn === "move" && current !== undefined && moveUntil !== null) {
      spentUntil.set(current, moveUntil);
    }
    const ended = effectiveEndedOf(events);
    if (turn === "continue" && ended?.ending === GOES_ON && nonRetryableProvider(ended.why)) {
      if (current === undefined || !refusalOnClaudeLogin(events, ended.why, flags)) {
        act(now, "non-retryable provider refusal outside the Claude login: kept no longer");
        return true;
      }
      spentUntil.set(current, Number.POSITIVE_INFINITY);
    }
    for (const [login, at] of spentUntil) if (at <= now) spentUntil.delete(login);
    if (now < askAt) return false;
    const spent = new Set(spentUntil.keys());
    let fleet: Awaited<ReturnType<Hands["fleet"]>> | undefined;
    const counted = async () => (fleet ??= await hands.fleet());
    let why = "";
    const target = await nextLogin(
      turn,
      { current, spent, billed: logins.length > 0 && billsLogin(events, flags) },
      async () => {
        const found = await roomFor(logins, spent, await counted(), {
          read: hands.read,
          env: hands.env,
          now,
        });
        ({ why } = found);
        return found.logins;
      },
      async (login) => startRefusal(hands.env, payerOf(login, flags), "here", await counted(), name) !== null,
    );
    let refusal =
      target === null ? null : startRefusal(hands.env, payerOf(target, flags), "here", await counted(), name);
    if (turn === "move" && target !== null && refusal === null) {
      try {
        await hands.checkStart(target, flags);
      } catch (error) {
        refusal = errorMessage(error);
      }
    }
    if (target === null || refusal !== null) {
      if (target === null && logins.length > 0 && logins.every((l) => spentUntil.get(l) === Infinity)) {
        act(now, "non-retryable provider refusal on every login: kept no longer");
        return true;
      }
      const reason = refusal ?? (why === "" ? "no login to go on with" : why);
      if (reason !== waitedOn) act(now, `${reason}; left waiting`);
      [waitedOn, askAt] = [reason, now + ASK_MS];
      return false;
    }
    const freshNow = hands.clock() ?? now;
    const latest = hands.events();
    const freshLaunch = hands.last();
    const freshResumingMove = moveActive(pendingMove, freshLaunch, latest);
    const fresh = readTurn(latest, freshLaunch.flags, freshNow, freshResumingMove);
    if (fresh.turn === "done") return finish(fresh.state);
    if (
      !turnUnchanged(
        { turn, launch: launchBefore, waitUntil: moveUntil, pids: writerPids },
        { turn: fresh.turn, waitUntil: fresh.moveUntil },
        hands,
      )
    ) {
      return false;
    }
    [waitedOn, askAt] = ["", 0];
    const turns = turnsIn(latest);
    barren = turn === "continue" && turns === worked ? barren + 1 : 0;
    worked = turns;
    if (barren >= BARREN) {
      act(freshNow, `went on ${String(BARREN)} times and no seat took a model turn: kept no longer`);
      return true;
    }
    act(freshNow, `${turn} ${target === undefined ? "without a login" : `on login ${target}`}`);
    try {
      if (turn === "move") {
        const after = await stopForMove(writerPids, launchBefore, freshNow);
        if (after !== "go") return after === "done";
      }
      await hands.start(target, {
        expectedLaunchAt: launchBefore.at,
        afterMove: turn === "move" || freshResumingMove,
      });
    } catch (error) {
      hands.say(`  ${errorMessage(error)}`);
    }
    return false;
  };
}

function poolOf(file: string, env: Env): () => Promise<readonly string[]> {
  const named = async () => {
    const match = /^ANA_LOGINS=(?:'([^']*)'|"([^"]*)"|([^\s#]*))/mu.exec(
      await Bun.file(file)
        .text()
        .catch(() => ""),
    );
    return match?.[1] ?? match?.[2] ?? match?.[3];
  };
  const follows = named().then((first) => first === env.ANA_LOGINS);
  let last = env.ANA_LOGINS;
  return async () => {
    if (!(await follows)) return allowedLogins(env);
    last = (await named()) ?? last;
    return allowedLogins({ ...env, ANA_LOGINS: last });
  };
}

async function keepGoing(run: Run, pool: () => Promise<readonly string[]>, waitMs: number): Promise<void> {
  const look = keeperOf(run.name, pool, waitMs, {
    events: () => logEvents(run.path),
    stands: (events, now, afterMove) => {
      const running = processes();
      const { index, at } = launchOf(run, events);
      const life = lifeOf(run, running);
      return stateOf(events, afterMove ? { ...life, afterMove: true } : life, now, index, at);
    },
    launched: (events) => launchedIn(run, events),
    last: () => {
      const { at, pid, login, flags } = lastRun(run);
      return { at, pid, login, flags };
    },
    writers: () => writers(run, processes()).map(({ pid }) => pid),
    fleet: async () => asGathered(await liveEverywhere()),
    read: readNotClosed,
    checkStart: (login, flags) => checkStart(run, rerun(flags, undefined), { login, at: undefined }),
    stop: (pids) => stop([run.name, "--yes"], { pids }),
    start: (login, guard) =>
      start(run, rerun(lastRun(run).flags, undefined), { login, at: undefined, guard }),
    say: (line) => console.log(line),
    clock: () => Date.now(),
    env: runtimeProcess.env,
  });
  while (!(await look(Date.now()))) await Bun.sleep(LOOK_MS);
}

export async function keep(args: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      logins: { type: "string" },
      "wait-hours": { type: "string", default: WAIT_HOURS },
      yes: { type: "boolean", default: false },
      here: { type: "boolean", default: false },
    },
  });
  const [name] = positionals;
  if (name === undefined) throw new Misused();
  const named = values.logins?.split(",").filter((login) => login !== "");
  const logins = named ?? allowedLogins(runtimeProcess.env);
  const run = runNamed(name);
  if (
    logins.length === 0 &&
    !plainOnly(runtimeProcess.env) &&
    billsLogin(logEvents(run.path), lastRun(run).flags)
  ) {
    throw new Error("no allowed Claude login: name --logins, set ANA_LOGINS or CLAUDE_CODE_OAUTH_TOKEN");
  }
  if (values.here) {
    const pool = named === undefined ? poolOf(envRunsFile(run.tree), runtimeProcess.env) : async () => named;
    return keepGoing(run, pool, Number(values["wait-hours"]) * HOUR_MS);
  }
  if (keepers(name).length > 0) throw new Error(`${name} is kept already`);
  if (!values.yes) return said(run, `would be kept going on logins ${logins.join(", ")}`);
  leaveKeeper(run, named, values["wait-hours"]);
}
