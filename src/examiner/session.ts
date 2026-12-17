import type { Api, AssistantMessage, Model, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { type AgentTool, runAgent, sessionClock } from "../agent/session.ts";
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
import { ending, ENVIRONMENT_NOTES, environmentNotesOf, text, tool } from "../tools/answer.ts";
import { sandboxedEnv } from "../tools/env.ts";
import { tavilySearchTools } from "../tools/web-search.ts";
import { drafting } from "./draft.ts";
import { type ExaminerRuntime, type ExaminerSandbox, examinerShell, inExaminerSandbox } from "./shell.ts";
import { writing } from "./write.ts";

type Clock = ReturnType<typeof sessionClock>;

interface SessionBase {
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
  readonly externalWebSearch?: boolean | undefined;
  readonly kill?: AbortSignal;
  readonly opened?: () => void;
  readonly sendHint?: (hint: string) => Promise<void>;
  readonly rest?: ((examined: Examined) => Promise<Ask | null>) | undefined;
  readonly resumeWith?: string | undefined;
}

export type Ask = Extract<ExamRequest, { readonly mode: "write" }>;

type Rest = (ended: "finished" | "supplied") => Promise<string | null>;

type DraftTerms = { readonly mode: "draft" } & Omit<Parameters<typeof drafting>[0], keyof SessionBase>;
type WriteTerms = { readonly mode: "write" } & Omit<Parameters<typeof writing>[0], keyof SessionBase>;

export type ExamRequest = SessionBase & (DraftTerms | WriteTerms);

export interface Examined {
  readonly ended: (typeof ENDINGS)[number] | "stopped";
  readonly puts: number;
  readonly held: readonly string[];
  readonly refused: readonly string[];
}

export type Session<M extends ExamRequest["mode"]> = (
  request: Extract<ExamRequest, { readonly mode: M }>,
  sandbox?: ExaminerSandbox,
) => Promise<Examined>;

interface Mode {
  readonly kind: "exam" | "draft";
  readonly system: string;
  readonly opening: string;
  readonly compacted?: () => string;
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

interface FinishReport {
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

function guardAsk(each: AgentTool, stopped: () => string | null, onDone?: () => void): AgentTool {
  return {
    ...each,
    execute: async (args, api, context) => {
      const reason = stopped();
      if (reason !== null) return { ...text(reason), isError: true };
      const out = await each.execute(args, api, context);
      if (out.kind === undefined) onDone?.();
      return out;
    },
  };
}

function hintTool(current: () => SessionBase): AgentTool {
  return tool({
    name: "send_hint",
    description:
      "Send the Harness Builder a one-way hint when you see a recurring problem a reusable tool or method could solve. Explain the risk and how to recognise it on unfamiliar inputs. Keep task details, answers, scores, private checks and judging criteria out. The Builder cannot reply.",
    parameters: Type.Object({ hint: Type.String({ pattern: "\\S" }) }),
    execute: async ({ hint }) => {
      await current().sendHint?.(hint.trim());
      return text("Hint submitted.");
    },
  });
}

function finishTool(
  mode: Mode,
  finish: FinishReport,
  queueRest: (ended: "finished" | "supplied") => boolean,
): AgentTool {
  return tool({
    name: "finish",
    description: mode.finish,
    parameters: Type.Object({
      note: Type.String({ minLength: 1 }),
      environment_notes: ENVIRONMENT_NOTES,
    }),
    execute: async (args) => {
      finish.note = boundText(args.note, 700).shown;
      const notes = environmentNotesOf(args.environment_notes);
      if (notes !== undefined) finish.environmentNotes = notes;
      const reason = mode.supplied?.() === true ? "supplied" : "finished";
      const resting = mode.result().held.length > 0 && queueRest(reason);
      return resting ? text("Finished.") : ending(text("Finished."));
    },
  });
}

async function examining(
  request: SessionBase,
  modeOf: (stop: AbortSignal, within: Clock["within"]) => Mode,
  runtime: ExaminerRuntime | undefined,
  searchTools: readonly AgentTool[],
): Promise<Examined> {
  let began = runtime?.began ?? performance.now();
  const spent = new AbortController();
  let current: SessionBase = request;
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
  const env = runtime === undefined ? undefined : sandboxedEnv(runtime.shell);
  try {
    const stops = [timed.signal, spent.signal, caller.signal];
    const finish: FinishReport = { note: null };
    const turns: AssistantMessage[] = [];
    const mode = modeOf(AbortSignal.any(stops), async (action) => await clock.within(action));
    let compacted = false;
    const closeAsk = (ended: Examined["ended"], spend: JsonObject): Examined => {
      append(log, `${mode.kind}.finished`, {
        session: current.id,
        ended,
        note: finish.note,
        ...keyIfDefined("environmentNotes", finish.environmentNotes),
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
    let pendingRest: "finished" | "supplied" | null = null;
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
      runtime?.keep(current.id);
      const closed = AbortSignal.any([spent.signal, caller.signal]);
      if (closed.aborted) {
        rested = result;
        return null;
      }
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
      compacted = false;
      watchKill(next.kill);
      finish.note = null;
      delete finish.environmentNotes;
      clock = clocked();
      const woken = asking(next);
      start();
      next.opened?.();
      return woken;
    };
    if (runtime !== undefined && mode.kind === "draft") {
      replaceFile(join(runtime.shell.dirs.home, "opening.md"), `${mode.opening}\n`);
    }
    start();
    request.opened?.();
    let lastCall: string | undefined;
    const used = (call: string) => {
      if (call !== lastCall) return "";
      const minutes = `${String(Math.floor(clock.seconds() / 60))} of ${plural(Math.round(current.limits.wallSeconds / 60), "minute")}`;
      const putsLeft = Math.max(0, current.limits.puts - mode.result().puts);
      const putsUnit = mode.kind === "draft" ? "draft" : "proposal";
      const opening = compacted
        ? `\n\n${COMPACTED_OPENING_CUE}\n\n${mode.compacted?.() ?? mode.opening}`
        : "";
      compacted = false;
      return `Turn ${String(turns.length - from)} of ${String(current.limits.turns)}; ${minutes} used; ${plural(putsLeft, putsUnit)} left.${opening}`;
    };
    const shell = await examinerShell(runtime?.shell, mode.enters);
    const canRest = () => !drifted && request.rest !== undefined && mode.ask !== undefined;
    const queueRest = (ended: "finished" | "supplied") => {
      if (!canRest()) return false;
      pendingRest ??= ended;
      return true;
    };
    const stopReason = () => {
      if (rested !== null) return "The previous ask ended and the session is closing.";
      if (pendingRest !== null) {
        return "The previous ask ended; any further work waits for the next ask.";
      }
      return null;
    };
    const onDone = () => {
      if (mode.done() === "supplied") queueRest("supplied");
    };
    const hints = mode.kind === "exam" && request.sendHint !== undefined ? [hintTool(() => current)] : [];
    const tools = [
      ...[...mode.tools, ...shell, ...searchTools, ...hints].map((each) =>
        guardAsk(endingWith(each, used), stopReason, onDone),
      ),
      guardAsk(finishTool(mode, finish, queueRest), stopReason),
    ];
    let running = 0;
    const run = await runAgent({
      models: request.models,
      ...keyIfDefined("home", runtime === undefined ? undefined : join(runtime.shell.dirs.host, "model")),
      ...keyIfDefined("cwd", runtime?.shell.dirs.home),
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
        if (rested !== null || finish.note !== null) return true;
        if (mode.done() === "supplied" && canRest()) return false;
        return mode.done() !== null || turns.length - from >= current.limits.turns;
      },
      afterTools: async () => {
        if (pendingRest === null) return null;
        const reason = pendingRest;
        pendingRest = null;
        return await rest(reason);
      },
      next: async () => {
        if (rested !== null || finish.note !== null) return null;
        if (mode.done() === "supplied") return canRest() ? await rest("supplied") : null;
        if (mode.done() !== null || turns.length - from >= current.limits.turns) return null;
        return mode.supplied?.() === true
          ? "Target met. Call finish (or retire_tasks if any saturated or broken tasks remain)."
          : `You have not called finish. ${mode.nudge}, or call finish.`;
      },
      onTurn: (message) => {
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
      [mode.done() ?? (finish.note !== null && mode.supplied?.() === true ? "supplied" : "none")]: true,
      finished: finish.note !== null && mode.supplied?.() !== true,
      killed: caller.signal.aborted,
      wall: clock.signal.aborted,
      crashed: run.crash !== null,
      turns: turns.length - from >= current.limits.turns,
    };
    const ended = ENDINGS.find((reason) => by[reason] === true) ?? "stopped";
    return closeAsk(ended, {
      crash: run.crash,
      ...keyIfDefined("running", ended === "crashed" ? running : undefined),
      ...run.spent,
      turns: turns.length - from,
      billed: Math.max(0, run.spent.billed - billed),
      reportedCost: ownReported(run.spent.reportedCost),
    });
  } finally {
    clock.close();
    await env?.cleanup(BACKGROUND_CONTEXT).catch(() => undefined);
    watchedKill?.removeEventListener("abort", cancel);
  }
}

export async function examine(request: ExamRequest, sandbox?: ExaminerSandbox): Promise<Examined> {
  if (request.kill?.aborted === true) throw new Error(`session ${request.id} was stopped before it began`);
  if (examinerSessions(read(request.log, TRACE_KINDS)).has(request.id)) {
    throw new Error(`session ${request.id} is in the log already; a session's id names one session`);
  }
  const searchTools = tavilySearchTools(request.model.provider, request.externalWebSearch);
  const runSession = async (runtime?: ExaminerRuntime) =>
    examining(
      request,
      (stop, within) =>
        request.mode === "draft"
          ? drafting(request, within, runtime?.shell.dirs.home)
          : writing(request, runtime, { stop, within, home: runtime?.shell.dirs.home }),
      runtime,
      searchTools,
    );
  if (sandbox === undefined) return await runSession();
  const scoped = request.mode === "draft" ? { ...sandbox, engines: undefined } : sandbox;
  return await inExaminerSandbox(request, scoped, runSession);
}

export function conversing(start: Session<"write">): {
  session: Session<"write">;
  close: () => Promise<void>;
} {
  let live: {
    readonly slot: {
      settle: (examined: Examined) => void;
      wake: ((ask: Ask | null) => void) | null;
    };
    readonly conversed: Promise<Examined>;
  } | null = null;
  const session: Session<"write"> = async (request, sandbox) => {
    const answered = Promise.withResolvers<Examined>();
    if (live?.slot.wake !== null && live?.slot.wake !== undefined) {
      const { wake } = live.slot;
      [live.slot.settle, live.slot.wake] = [answered.resolve, null];
      wake(request);
      return await Promise.race([answered.promise, live.conversed]);
    }
    const slot: {
      settle: (examined: Examined) => void;
      wake: ((ask: Ask | null) => void) | null;
    } = { settle: answered.resolve, wake: null };
    const rest = async (examined: Examined) => {
      slot.settle(examined);
      return await new Promise<Ask | null>((resolve) => {
        slot.wake = resolve;
      });
    };
    const own: NonNullable<typeof live> = {
      slot,
      conversed: start({ ...request, rest }, sandbox).finally(() => {
        slot.wake = null;
        if (live === own) live = null;
      }),
    };
    live = own;
    return await Promise.race([answered.promise, own.conversed]);
  };
  const close = async () => {
    live?.slot.wake?.(null);
    await live?.conversed.catch(() => undefined);
  };
  return { session, close };
}
