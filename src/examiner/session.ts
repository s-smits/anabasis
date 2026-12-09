import type { Api, AssistantMessage, Model, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { type AgentTool, sessionClock, runAgent } from "../agent/session.ts";
import { COMPACTED_OPENING_CUE, endingWith } from "../builder/tools.ts";
import { replaceFile } from "../meta/filesystem.ts";
import { budgetLeft } from "../campaign/opening.ts";
import { append, CALL_KINDS, read, TRACE_KINDS } from "../kernel/log.ts";
import { priceKey, reportedShare, type Spent } from "../kernel/meter.ts";
import { Cancellation } from "../kernel/solve.ts";
import { examinerSessions } from "../kernel/solves.ts";
import { sameServedModel } from "../kernel/trace.ts";
import { boundText } from "../meta/bounded-text.ts";
import type { JsonObject } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { join } from "../meta/path.ts";
import { hasText, plural } from "../meta/text.ts";
import { ending, text, tool } from "../tools/answer.ts";
import { walledEnv } from "../tools/env.ts";
import { drafting } from "./draft.ts";
import { examinerShell, inExaminerSandbox, type Wall, type Walls } from "./shell.ts";
import { writing } from "./write.ts";

type Clock = ReturnType<typeof sessionClock>;

interface Sitting {
  readonly id: string;
  readonly model: Model<Api>;
  readonly effort: ThinkingLevel;
  readonly limits: {
    readonly wallSeconds: number;
    readonly turns: number;
    readonly puts: number;
  };
  readonly models: (home: string, shutdown: AbortSignal, cwd?: string, seat?: string) => Models;
  readonly log: string;
  readonly kill?: AbortSignal;
  readonly opened?: () => void;
  readonly rest?: ((examined: Examined) => Promise<Ask | null>) | undefined;
  readonly resumeWith?: string | undefined;
}

export type Ask = Extract<ExamRequest, { readonly mode: "write" }>;

type Rest = (ended: "finished" | "supplied") => Promise<string | null>;

type DraftTerms = { readonly mode: "draft" } & Omit<Parameters<typeof drafting>[0], keyof Sitting>;
type WriteTerms = { readonly mode: "write" } & Omit<Parameters<typeof writing>[0], keyof Sitting>;

export type ExamRequest = Sitting & (DraftTerms | WriteTerms);

export interface Examined {
  readonly ended: (typeof ENDINGS)[number] | "stopped";
  readonly puts: number;
  readonly held: readonly string[];
  readonly refused: readonly string[];
}

export type Session<M extends ExamRequest["mode"]> = (
  request: Extract<ExamRequest, { readonly mode: M }>,
  wall?: Wall,
) => Promise<Examined>;

interface Mode {
  readonly kind: "exam" | "draft";
  readonly system: string;
  readonly opening: string;
  readonly started: JsonObject;
  readonly tools: readonly AgentTool[];
  readonly enters: string;
  readonly nudge: string;
  readonly finish: string;
  readonly done: () => "stands" | "supplied" | null;
  readonly supplied?: () => boolean;
  readonly onTurn?: () => void;
  readonly counted: () => JsonObject;
  readonly result: () => Omit<Examined, "ended">;
  readonly ask?: (next: Ask) => string;
}

interface Said {
  note: string | null;
  environmentNotes?: readonly string[];
}

const ENDINGS = ["stands", "finished", "supplied", "killed", "wall", "crashed", "turns"] as const;
function withinBudget(log: string, spent: AbortController): boolean {
  const left = budgetLeft(read(log, CALL_KINDS));
  if (left === null || left.dollars >= left.reserve) return true;
  spent.abort(new Cancellation("campaign-budget"));
  return false;
}

function guardAsk(
  each: AgentTool,
  stopped: () => string | null,
  autoRest?: () => Promise<string | null> | undefined,
): AgentTool {
  return {
    ...each,
    execute: async (args, api, context) => {
      const reason = stopped();
      if (reason !== null) return text(reason);
      const out = await each.execute(args, api, context);
      const resting = autoRest?.();
      if (resting === undefined) return out;
      const woken = await resting;
      const body = (out.output ?? []).map((part) => (part.type === "text" ? part.text : "")).join("\n");
      return woken === null
        ? ending(text(`${body}\n\nTarget met. The session ends here.`))
        : text(`${body}\n\n${woken}`);
    },
  };
}

function finishTool(mode: Mode, said: Said, rest: Rest): AgentTool {
  return tool({
    name: "finish",
    description: mode.finish,
    parameters: Type.Object({
      note: Type.String({ minLength: 1 }),
      environment_notes: Type.Optional(
        Type.Array(Type.String({ minLength: 1 }), {
          description: "Optional short notes on host, sandbox, or API friction encountered.",
        }),
      ),
    }),
    execute: async (args) => {
      said.note = boundText(args.note, 700).shown;
      if (args.environment_notes !== undefined && args.environment_notes.length > 0) {
        said.environmentNotes = args.environment_notes;
      }
      const reason = mode.supplied?.() === true ? "supplied" : "finished";
      const woken = mode.result().held.length === 0 ? null : await rest(reason);
      return woken === null ? ending(text("Finished.")) : text(woken);
    },
  });
}

async function examining(
  request: Sitting,
  modeOf: (stop: AbortSignal, within: Clock["within"], rest: Rest) => Mode,
  walls: Walls | undefined,
): Promise<Examined> {
  let began = walls?.began ?? performance.now();
  const spent = new AbortController();
  let current: Sitting = request;
  let [from, billed] = [0, 0];
  let reported: number | null = 0;
  const ownReported = (total: number | null) => {
    const own = reportedShare(total, reported);
    reported = total;
    return own;
  };
  let soFar: (() => Promise<Spent>) | undefined;
  const timed = new AbortController();
  const clocked = () => {
    const own = sessionClock(began, current.limits.wallSeconds);
    own.signal.addEventListener("abort", () => timed.abort(own.signal.reason));
    return own;
  };
  let clock = clocked();
  const { log, model } = request;
  const caller = new AbortController();
  const cancel = () => {
    const reason: unknown = current.kill?.reason;
    caller.abort(reason instanceof Cancellation ? reason : new Cancellation("caller"));
  };
  let watchedKill: AbortSignal | undefined;
  const watchKill = (kill: AbortSignal | undefined) => {
    watchedKill?.removeEventListener("abort", cancel);
    watchedKill = kill;
    kill?.addEventListener("abort", cancel, { once: true });
    if (kill?.aborted === true) cancel();
  };
  watchKill(request.kill);
  const env = walls === undefined ? undefined : walledEnv(walls.shell);
  try {
    const stops = [timed.signal, spent.signal, caller.signal];
    const said: Said = { note: null };
    const turns: AssistantMessage[] = [];
    const closeAsk = (ended: Examined["ended"], spend: JsonObject): Examined => {
      append(log, `${mode.kind}.finished`, {
        session: current.id,
        ended,
        note: said.note,
        ...keyIfDefined("environmentNotes", said.environmentNotes),
        ...mode.counted(),
        ...spend,
        seconds: (performance.now() - began) / 1000,
      });
      return { ended, ...mode.result() };
    };
    const start = () =>
      append(log, `${mode.kind}.started`, {
        session: current.id,
        ...keyIfDefined("conversation", current === request ? undefined : request.id),
        model: priceKey(model),
        effort: request.effort,
        ...mode.started,
      });
    let rested: Examined | null = null;
    let drifted = false;
    const rest: Rest = async (ended) => {
      const asking = mode.ask;
      if (drifted || request.rest === undefined || asking === undefined) return null;
      clock.close();
      const now = await soFar?.();
      const total = Math.max(billed, now?.billed ?? 0);
      const dollars = total - billed;
      billed = total;
      const result = closeAsk(ended, {
        crash: null,
        turns: turns.length - from,
        billed: dollars,
        reportedCost: ownReported(now?.reportedCost ?? null),
      });
      walls?.keep(current.id);
      const closed = AbortSignal.any([spent.signal, caller.signal]);
      const next = await Promise.race([
        request.rest(result),
        new Promise<null>((resolve) => {
          closed.addEventListener("abort", () => resolve(null), { once: true });
        }),
      ]);
      if (next === null || closed.aborted) {
        rested = result;
        return null;
      }
      [current, from, began] = [next, turns.length, performance.now()];
      askEpoch += 1;
      compacted = false;
      watchKill(next.kill);
      said.note = null;
      delete said.environmentNotes;
      clock = clocked();
      const woken = asking(next);
      if (walls !== undefined) replaceFile(join(walls.shell.dirs.home, "opening.md"), `${mode.opening}\n`);
      start();
      next.opened?.();
      return woken;
    };
    const mode = modeOf(AbortSignal.any(stops), async (action) => await clock.within(action), rest);
    if (walls !== undefined) replaceFile(join(walls.shell.dirs.home, "opening.md"), `${mode.opening}\n`);
    start();
    request.opened?.();
    let lastCall: string | undefined;
    let [compacted, askEpoch, turnEpoch] = [false, 0, 0];
    const used = (call: string) => {
      if (call !== lastCall) return "";
      const minutes = `${String(Math.floor(clock.seconds() / 60))} of ${plural(Math.round(current.limits.wallSeconds / 60), "minute")}`;
      const putsLeft = Math.max(0, current.limits.puts - mode.result().puts);
      const putsUnit = mode.kind === "draft" ? "draft" : "proposal";
      const opening = compacted ? `\n\n${COMPACTED_OPENING_CUE}\n\n${mode.opening}` : "";
      compacted = false;
      return `Turn ${String(turns.length - from)} of ${String(current.limits.turns)}; ${minutes} used; ${plural(putsLeft, putsUnit)} left.${opening}`;
    };
    const shell = await examinerShell(walls?.shell, mode.enters);
    const stopReason = () => {
      if (rested !== null) return "The previous ask ended and the session is closing.";
      if (turnEpoch !== askEpoch) {
        return "The previous ask ended and the host moved to a new ask; act on the wake message above.";
      }
      return null;
    };
    const autoRest = () => (mode.done() === "supplied" ? rest("supplied") : undefined);
    const tools = [
      ...[...mode.tools, ...shell].map((each) => guardAsk(endingWith(each, used), stopReason, autoRest)),
      guardAsk(finishTool(mode, said, rest), stopReason),
    ];
    let running = 0;
    const sat = await runAgent({
      models: request.models,
      ...keyIfDefined("home", walls === undefined ? undefined : join(walls.shell.dirs.host, "model")),
      ...keyIfDefined("cwd", walls?.shell.dirs.home),
      id: request.id,
      model,
      effort: request.effort,
      system: mode.system,
      opening: request.resumeWith ?? mode.opening,
      tools,
      ...keyIfDefined("env", env),
      trace: { log, of: mode.kind, as: () => current.id },
      before: () => {
        if (!withinBudget(log, spent)) throw new Error("the campaign budget has no reserve left");
      },
      turns,
      over: () => {
        if (rested !== null || said.note !== null) return true;
        if (mode.done() === "supplied" && request.rest !== undefined) return false;
        return mode.done() !== null || turns.length - from >= current.limits.turns;
      },
      next: async () => {
        if (rested !== null || said.note !== null) return null;
        if (mode.done() === "supplied") return request.rest === undefined ? null : await rest("supplied");
        if (mode.done() !== null || turns.length - from >= current.limits.turns) return null;
        return mode.supplied?.() === true
          ? "Target met. Call retire_tasks to drop any saturated or broken tasks, or call finish."
          : `You have not called finish. ${mode.nudge}, or call finish.`;
      },
      onTurn: (message) => {
        turnEpoch = askEpoch;
        mode.onTurn?.();
        if (hasText(message.responseModel) && !sameServedModel(message.responseModel, model.id)) {
          drifted = true;
        }
        lastCall = message.content
          .flatMap((part) =>
            part.type === "toolCall" && tools.some(({ name }) => name === part.name) ? [part.id] : [],
          )
          .at(-1);
      },
      onTool: (phase) => {
        running += phase === "start" ? 1 : -1;
      },
      onCompact: () => {
        compacted = true;
      },
      spending: (now) => {
        soFar = now;
      },
      stops,
    });
    if (rested !== null) return rested;
    const by = {
      [mode.done() ?? (said.note !== null && mode.supplied?.() === true ? "supplied" : "none")]: true,
      finished: said.note !== null && mode.supplied?.() !== true,
      killed: caller.signal.aborted,
      wall: clock.signal.aborted,
      crashed: sat.crash !== null,
      turns: turns.length - from >= current.limits.turns,
    };
    const ended = ENDINGS.find((reason) => by[reason] === true) ?? "stopped";
    return closeAsk(ended, {
      crash: sat.crash,
      ...keyIfDefined("running", ended === "crashed" ? running : undefined),
      ...sat.spent,
      turns: turns.length - from,
      billed: Math.max(0, sat.spent.billed - billed),
      reportedCost: ownReported(sat.spent.reportedCost),
    });
  } finally {
    clock.close();
    await env?.cleanup(BACKGROUND_CONTEXT).catch(() => undefined);
    watchedKill?.removeEventListener("abort", cancel);
  }
}

export async function examine(request: ExamRequest, wall?: Wall): Promise<Examined> {
  if (request.kill?.aborted === true) throw new Error(`session ${request.id} was stopped before it began`);
  if (examinerSessions(read(request.log, TRACE_KINDS)).has(request.id)) {
    throw new Error(`session ${request.id} is in the log already; a session's id names one session`);
  }
  const seated = async (walls?: Walls) =>
    examining(
      request,
      (stop, within) =>
        request.mode === "draft"
          ? drafting(request, within, walls?.shell.dirs.home)
          : writing(request, walls, { stop, within, home: walls?.shell.dirs.home }),
      walls,
    );
  if (wall === undefined) return await seated();
  const walled = request.mode === "draft" ? { ...wall, engines: undefined } : wall;
  return await inExaminerSandbox(request, walled, seated);
}

export function conversing(sitting: Session<"write">) {
  let live: {
    settle: (examined: Examined) => void;
    wake: ((ask: Ask | null) => void) | null;
    readonly conversed: Promise<Examined>;
  } | null = null;
  const session: Session<"write"> = async (request, wall) => {
    const answered = Promise.withResolvers<Examined>();
    if (live?.wake != null) {
      const { wake } = live;
      [live.settle, live.wake] = [answered.resolve, null];
      wake(request);
      return await Promise.race([answered.promise, live.conversed]);
    }
    const rest = async (examined: Examined) => {
      own.settle(examined);
      return await new Promise<Ask | null>((resolve) => {
        own.wake = resolve;
      });
    };
    const own: NonNullable<typeof live> = {
      settle: answered.resolve,
      wake: null,
      conversed: sitting({ ...request, rest }, wall).finally(() => {
        own.wake = null;
        if (live === own) live = null;
      }),
    };
    live = own;
    return await Promise.race([answered.promise, own.conversed]);
  };
  const close = async () => {
    live?.wake?.(null);
    await live?.conversed.catch(() => undefined);
  };
  return { session, close };
}
