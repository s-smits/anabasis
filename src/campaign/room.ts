import { solveScore } from "../kernel/compare.ts";
import type { Objective } from "../kernel/contract.ts";
import { append, eventsOf, type LogEvent, readCompact, TRACE_KINDS } from "../kernel/log.ts";
import { poolOf } from "../kernel/reports.ts";
import { calibrationsOf, marksOf, passed, proposalsOf, verdictsOf } from "../kernel/solves.ts";
import { ROOM_GATE } from "../kernel/task.ts";
import { checkCouldNotRun, servedByAnother } from "../kernel/solve.ts";
import { objectiveOf } from "../kernel/verify.ts";
import { asString } from "../meta/json-shape.ts";
import { asError } from "../meta/process.ts";
import { pooled } from "../meta/subprocess.ts";
import { plural } from "../meta/text.ts";
import { judgeWeightsFor } from "./comparison.ts";
import { affords } from "./opening.ts";

export type TaskTrial = (version: string, session: string, kill: AbortSignal | undefined) => Promise<void>;

export const ROOM = { below: 0.9, solvedShare: 0.25 } as const;
const GATE = "task.gate";
const TRIES = 2;
const SUBSTITUTED = 3;

export const hasScale = (objective: Objective | undefined): boolean =>
  judgeWeightsFor(objective) !== undefined ||
  (objective?.scale === "unit" && objective.direction === "higher");

export const codeGatedRoom = (objective: Objective | undefined): boolean =>
  hasScale(objective) && judgeWeightsFor(objective)?.code !== 0;

export function plainTries(events: readonly LogEvent[], objective: Objective | undefined) {
  const judge = judgeWeightsFor(objective);
  const [verdicts, marks] = [verdictsOf(events), marksOf(events)];
  const tries = new Map<string, { readonly solve: string; readonly score: number }>();
  if (!hasScale(objective)) return tries;
  for (const { id, ending, under } of calibrationsOf(events)) {
    const valid = passed({ ending });
    if (valid === null || tries.has(under.task)) continue;
    const code = objectiveOf(verdicts.get(id)?.checker);
    const whole = valid ? solveScore(judge, code, marks.get(id)?.share ?? null) : 0;
    if (whole === null) continue;
    tries.set(under.task, { solve: id, score: valid && judge?.code !== 0 ? (code ?? whole) : whole });
  }
  if (judge?.code !== 0) {
    for (const { event } of eventsOf(events, "referee.repair")) {
      const [from, to] = [asString(event.data.from), asString(event.data.to)];
      if (event.data.pointsOnly !== true || from === null || to === null || tries.has(to)) continue;
      const carried = tries.get(from);
      if (carried !== undefined) tries.set(to, carried);
    }
  }
  return tries;
}

export const fellShort = (
  events: readonly LogEvent[],
  objective: Objective | undefined,
): Map<string, string> =>
  new Map(
    [...plainTries(events, objective)].flatMap(([version, { solve, score }]) =>
      score < ROOM.below ? [[version, solve] as const] : [],
    ),
  );

const newTasks = (events: readonly LogEvent[]): readonly string[] => poolOf(events).frontier;

function solvedByPlain(events: readonly LogEvent[], objective: Objective | undefined, target: number) {
  const tries = plainTries(events, objective);
  const solved = newTasks(events).flatMap((version) => {
    const tried = tries.get(version);
    return tried === undefined || tried.score < ROOM.below ? [] : [{ version, score: tried.score }];
  });
  return solved.toSorted((a, b) => a.score - b.score).slice(Math.floor(target * ROOM.solvedShare));
}

export function measuredFrontier(
  events: readonly LogEvent[],
  objective: Objective | undefined,
  target: number,
): { readonly tried: ReadonlySet<string>; readonly standing: ReadonlySet<string> } {
  const tries = plainTries(events, objective);
  const excess = new Set(solvedByPlain(events, objective, target).map(({ version }) => version));
  const tried = new Set(tries.keys());
  const standing = new Set([...tried].filter((version) => !excess.has(version)));
  return { tried, standing };
}

export async function tryWritten(
  {
    log,
    objective,
    target,
    trial,
    concurrency,
    leaving,
  }: {
    readonly log: string;
    readonly objective: Objective | undefined;
    readonly target: number;
    readonly trial: TaskTrial | undefined;
    readonly concurrency: number;
    readonly leaving?: () => boolean;
  },
  kill?: AbortSignal,
): Promise<boolean> {
  if (trial === undefined || !hasScale(objective)) return false;
  const stopped = () => kill?.aborted === true || leaving?.() === true || !affords(log, 1);
  const tries = new Map<string, number>();
  let returned = false;
  let cause: Error | undefined;
  const attempt = async (version: string, session: string | null) => {
    if (stopped()) return;
    tries.set(version, (tries.get(version) ?? 0) + 1);
    if (session === null) return;
    await trial(version, session, kill).catch((error: unknown) => {
      cause = asError(error);
      console.error(`the plain agent's try of a new task stopped: ${cause.message}`);
    });
  };
  for (;;) {
    const events = readCompact(log, TRACE_KINDS);
    const tried = plainTries(events, objective);
    const open = newTasks(events).filter((version) => !tried.has(version));
    const writer = new Map(proposalsOf(events).map(({ version, session }) => [version, session]));
    const refuse = (version: string, reason: string) => {
      append(log, GATE, { version, gate: ROOM_GATE, outcome: "refused", reason });
      append(log, "task.state", { version, state: "refused", session: asString(writer.get(version)) });
    };
    for (const { version, score } of solvedByPlain(events, objective, target)) {
      returned = true;
      refuse(
        version,
        `No room: the plain agent, with no harness, already does this work well (${score.toFixed(2)} of 1${judgeWeightsFor(objective)?.code === 0 ? "" : " by code"} on its first try)`,
      );
    }
    if (open.length === 0) return tries.size > 0 || returned;
    if (stopped()) return tries.size > 0;
    const calibrated = calibrationsOf(events);
    const crashed = new Set(
      calibrated.flatMap(({ ending, under }) => (checkCouldNotRun(ending) ? [under.task] : [])),
    );
    const latest = new Map(calibrated.map(({ ending, under }) => [under.task, ending]));
    const unserved = new Set(
      [...latest].flatMap(([task, ending]) => (servedByAnother(ending) ? [task] : [])),
    );
    if (tries.size >= SUBSTITUTED && [...tries.keys()].every((version) => unserved.has(version)))
      throw new Error(
        `another model answered all ${String(tries.size)} new tasks in place of the plain agent's`,
      );
    const spent = open.filter(
      (version) => tries.get(version) === TRIES || (tries.has(version) && unserved.has(version)),
    );
    const silent = spent.filter((version) => !crashed.has(version) && !unserved.has(version));
    for (const version of spent)
      if (crashed.has(version)) refuse(version, "The scorer broke down on the plain agent's answer");
      else if (unserved.has(version)) refuse(version, "The provider answers this task with another model");
    if (silent.length === 0 && spent.length > 0) continue;
    if (silent.length > 0) {
      const said =
        silent.flatMap((version) => asString(latest.get(version)?.reason) ?? [])[0] ?? cause?.message;
      throw new Error(
        `the plain agent brought no result on ${plural(silent.length, "new task")} in ${String(TRIES)} tries${said === undefined ? "" : `: ${said}`}`,
        { cause },
      );
    }
    await pooled(open, concurrency, (version) => attempt(version, asString(writer.get(version))));
  }
}
