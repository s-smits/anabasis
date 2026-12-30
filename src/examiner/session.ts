import type { Api, AssistantMessage, Model, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { type AgentTool, runAgent, sessionClock } from "../agent/session.ts";
import { replaceFile } from "../meta/filesystem.ts";
import { budgetLeft, COMPACTED_OPENING_CUE } from "../campaign/opening.ts";
import { append, CALL_KINDS, readCompact, TRACE_KINDS } from "../kernel/log.ts";
import { priceKey, reportedShare, type Spent } from "../kernel/meter.ts";
import { Cancellation } from "../kernel/solve.ts";
import { examinerSessions } from "../kernel/solves.ts";
import { modelDrifted } from "../kernel/trace.ts";
import { boundText, hasText, plural } from "../meta/text.ts";
import { type JsonObject, keyIfDefined } from "../meta/json-shape.ts";
import { join } from "../meta/path.ts";
import { endingWith, ENVIRONMENT_NOTES, tavilySearchTools, text, tool } from "../tools/answer.ts";
import { waitOut } from "../solver/run.ts";
import { sandboxedEnv } from "../tools/env.ts";
import { drafting } from "./draft.ts";
import { type ExaminerRuntime, type ExaminerSandbox, examinerShell, inExaminerSandbox } from "./shell.ts";
import { writing } from "./write.ts";

type Clock = ReturnType<typeof sessionClock>;

interface SessionBase {
  readonly id: string;
  readonly model: Model<Api>;
  readonly effort: ThinkingLevel;
  readonly limits: { readonly wallSeconds: number; readonly turns: number; readonly puts: number };
  readonly models: (home: string, shutdown: AbortSignal, cwd?: string, seat?: string) => Models;
  readonly log: string;
  readonly externalWebSearch?: boolean | undefined;
  readonly kill?: AbortSignal;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly turning?: () => void;
  readonly practiceAdvice?: () => string;
  readonly rest?: ((examined: Examined) => Promise<Ask | null>) | undefined;
  readonly resumeWith?: string | undefined;
}

export type Ask = Extract<ExamRequest, { readonly mode: "write" }>;

export function withAdvice(prompt: string, request: SessionBase): string {
  const advice = request.practiceAdvice?.();
  return hasText(advice)
    ? `The Auditor, who attacks this exam and reads the Solver’s work on it, says:\n${advice}\n\n${prompt}`
    : prompt;
}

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
  readonly news?: () => string;
  readonly started: JsonObject;
  readonly tools: readonly AgentTool[];
  readonly enters: string;
  readonly nudge: string;
  readonly finish: string;
  readonly done: () => "stands" | "finished" | null;
  readonly supplied?: () => boolean;
  readonly counted: () => JsonObject;
  readonly result: () => Omit<Examined, "ended">;
  readonly ask?: (next: Ask) => string;
}

interface FinishReport {
  note: string | null;
  environmentNotes?: readonly string[] | undefined;
}

const NOTE_BYTES = 700;

const ENDINGS = ["stands", "finished", "supplied", "killed", "wall", "crashed", "turns"] as const;
function withinBudget(log: string, spent: AbortController): boolean {
  const left = budgetLeft(readCompact(log, CALL_KINDS));
  if (left === null || left.dollars >= left.reserve) return true;
  spent.abort(new Cancellation("campaign-budget"));
  return false;
}

function guardAsk(each: AgentTool, stopped: () => string | null): AgentTool {
  return {
    ...each,
    execute: async (args, api, context) => {
      const reason = stopped();
      if (reason !== null) return { ...text(reason), isError: true };
      return await each.execute(args, api, context);
    },
  };
}

function finishTool(
  mode: Mode,
  finish: FinishReport,
  queueRest: (ended: "finished" | "supplied") => void,
): AgentTool {
  return tool({
    name: "finish",
    description: mode.finish,
    parameters: Type.Object({ note: Type.String({ minLength: 1 }), environment_notes: ENVIRONMENT_NOTES }),
    execute: async (args) => {
      finish.note = boundText(args.note, NOTE_BYTES).shown;
      finish.environmentNotes = args.environment_notes;
      queueRest(mode.supplied?.() === true ? "supplied" : "finished");
      return text("Finished.");
    },
  });
}

function openAsks(first: SessionBase, start: number) {
  const [timed, caller] = [new AbortController(), new AbortController()];
  const begin = (current: SessionBase, from: number, began: number) => {
    const clock = sessionClock(began, current.limits.wallSeconds);
    clock.signal.addEventListener("abort", () => timed.abort(clock.signal.reason));
    return { current, from, clock, compacted: false };
  };
  let ask = begin(first, 0, start);
  const cancel = () => caller.abort(ask.current.kill?.reason);
  const watch = () => {
    const { kill } = ask.current;
    kill?.addEventListener("abort", cancel);
    if (kill?.aborted === true) cancel();
  };
  const leave = () => {
    ask.clock.close();
    ask.current.kill?.removeEventListener("abort", cancel);
  };
  watch();
  return {
    timed: timed.signal,
    caller: caller.signal,
    get now() {
      return ask;
    },
    next: (current: SessionBase, from: number) => {
      leave();
      ask = begin(current, from, performance.now());
      watch();
    },
    leave,
  };
}

async function askedNext(
  rest: NonNullable<SessionBase["rest"]>,
  examined: Examined,
  closing: readonly AbortSignal[],
) {
  const closed = AbortSignal.any([...closing]);
  if (closed.aborted) return null;
  const next = await Promise.race([
    rest(examined),
    new Promise<null>((resolve) => {
      closed.addEventListener("abort", () => resolve(null));
    }),
  ]);
  return closed.aborted ? null : next;
}

function askCycle(given: {
  readonly request: SessionBase;
  readonly mode: Mode;
  readonly asks: ReturnType<typeof openAsks>;
  readonly turns: readonly AssistantMessage[];
  readonly finish: FinishReport;
  readonly closing: readonly AbortSignal[];
  readonly keep: ((session: string) => void) | undefined;
}) {
  const { request, mode, asks, turns, finish, closing, keep } = given;
  const { log, rest } = request;
  const { ask: asking } = mode;
  let billed = 0;
  let reported: number | null = 0;
  let soFar: (() => Promise<Spent>) | undefined;
  let rested: Examined | null = null;
  let pending: "finished" | "supplied" | null = null;
  let drifted: string | null = null;
  const start = () =>
    append(log, `${mode.kind}.started`, {
      session: asks.now.current.id,
      ...keyIfDefined("conversation", asks.now.current === request ? undefined : request.id),
      model: priceKey(request.model),
      effort: request.effort,
      ...mode.started,
    });
  const close = (
    ended: Examined["ended"],
    crash: string | null,
    spent: Pick<Spent, "billed" | "reportedCost"> & Partial<Pick<Spent, "tokens">>,
  ): Examined => {
    const { current, from, clock } = asks.now;
    append(log, `${mode.kind}.finished`, {
      session: current.id,
      ended,
      note: finish.note,
      ...keyIfDefined("environmentNotes", finish.environmentNotes),
      ...mode.counted(),
      crash,
      ...spent,
      turns: turns.length - from,
      billed: Math.max(0, spent.billed - billed),
      reportedCost: reportedShare(spent.reportedCost, reported),
      seconds: (performance.now() - clock.began) / 1000,
    });
    billed = Math.max(billed, spent.billed);
    reported = spent.reportedCost;
    return { ended, ...mode.result() };
  };
  return {
    start,
    close,
    drift: (served: string) => {
      drifted ??= served;
    },
    get drifted() {
      return drifted;
    },
    spending: (now: () => Promise<Spent>) => {
      soFar = now;
    },
    get rested() {
      return rested;
    },
    get pending() {
      return pending !== null;
    },
    queue: (ended: "finished" | "supplied") => {
      if (drifted === null && rest !== undefined && asking !== undefined) pending ??= ended;
    },
    refusal: (): string | null =>
      rested !== null
        ? "The previous ask ended and the session is closing."
        : pending !== null
          ? "The previous ask ended; any further work waits for the next ask."
          : drifted !== null
            ? `The provider served ${drifted} instead of ${request.model.id}; the session is closing.`
            : null,
    rest: async (): Promise<string | null> => {
      const ended = pending;
      pending = null;
      if (ended === null || rest === undefined || asking === undefined || soFar === undefined) return null;
      asks.now.clock.close();
      const { billed: total, reportedCost } = await soFar();
      const examined = close(ended, null, { billed: total, reportedCost });
      keep?.(asks.now.current.id);
      const next = await askedNext(rest, examined, closing);
      if (next === null) {
        rested = examined;
        return null;
      }
      asks.next(next, turns.length);
      finish.note = null;
      delete finish.environmentNotes;
      const woken = withAdvice(asking(next), next);
      start();
      return woken;
    },
  };
}

function progressLine(mode: Mode, asks: ReturnType<typeof openAsks>, turns: number): string {
  const { now } = asks;
  const { limits } = now.current;
  const minutes = `${String(Math.floor(now.clock.seconds() / 60))} of ${plural(Math.round(limits.wallSeconds / 60), "minute")}`;
  const putsLeft = plural(limits.puts - mode.result().puts, mode.kind === "draft" ? "draft" : "proposal");
  const opening = now.compacted
    ? `\n\n${COMPACTED_OPENING_CUE}\n\n${mode.compacted?.() ?? mode.opening}`
    : "";
  now.compacted = false;
  return [
    mode.news?.(),
    `Turn ${String(turns - now.from)} of ${String(limits.turns)}; ${minutes} used; ${putsLeft} left.${opening}`,
  ]
    .filter(hasText)
    .join("\n");
}

async function examining(
  request: SessionBase,
  modeOf: (stop: AbortSignal, within: Clock["within"]) => Mode,
  runtime: ExaminerRuntime | undefined,
  searchTools: readonly AgentTool[],
): Promise<Examined> {
  const { log, model } = request;
  const spent = new AbortController();
  const asks = openAsks(request, runtime?.began ?? performance.now());
  const env = runtime === undefined ? undefined : sandboxedEnv(runtime.shell);
  try {
    const stops = [asks.timed, spent.signal, asks.caller];
    const finish: FinishReport = { note: null };
    const turns: AssistantMessage[] = [];
    const stopped = AbortSignal.any(stops);
    const mode = modeOf(stopped, async (action) => await asks.now.clock.within(action));
    const cycle = askCycle({
      request,
      mode,
      asks,
      turns,
      finish,
      closing: [spent.signal, asks.caller],
      keep: runtime?.keep,
    });
    const dirs = runtime?.shell.dirs;
    if (dirs !== undefined && mode.kind === "draft") {
      replaceFile(join(dirs.home, "opening.md"), `${mode.opening}\n`);
    }
    const initialPrompt = withAdvice(request.resumeWith ?? mode.opening, request);
    cycle.start();
    let lastCall: string | undefined;
    const used = (call: string) => (call === lastCall ? progressLine(mode, asks, turns.length) : "");
    const shell = await examinerShell(runtime?.shell, mode.enters);
    const tools = [
      ...[...mode.tools, ...shell, ...searchTools].map((each) =>
        guardAsk(endingWith(each, used), cycle.refusal),
      ),
      guardAsk(finishTool(mode, finish, cycle.queue), cycle.refusal),
    ];
    const outOfTurns = () => turns.length - asks.now.from >= asks.now.current.limits.turns;
    const askOver = () =>
      cycle.rested !== null ||
      cycle.drifted !== null ||
      finish.note !== null ||
      mode.done() !== null ||
      outOfTurns();
    const run = await runAgent({
      models: request.models,
      ...keyIfDefined("home", dirs === undefined ? undefined : join(dirs.host, "model")),
      ...keyIfDefined("cwd", dirs?.home),
      id: request.id,
      model,
      effort: request.effort,
      system: mode.system,
      opening: initialPrompt,
      tools,
      ...keyIfDefined("env", env),
      trace: { log, of: mode.kind, as: () => asks.now.current.id },
      before: () => {
        if (!withinBudget(log, spent)) throw new Error("the campaign budget has no reserve left");
        asks.now.current.turning?.();
      },
      waitForProvider: (reason) =>
        asks.now.clock.within(() =>
          waitOut(log, reason, request.sleep, new Date(), { kill: stopped, exam: asks.now.current.id }),
        ),
      turns,
      over: () => !cycle.pending && askOver(),
      afterTools: cycle.rest,
      next: async () => (askOver() ? null : `You have not called finish. ${mode.nudge}, or call finish.`),
      onTurn: (message) => {
        if (
          message.stopReason !== "error" &&
          hasText(message.responseModel) &&
          modelDrifted(model.provider, message.responseModel, model.id)
        )
          cycle.drift(message.responseModel);
        lastCall = message.content.flatMap((p) => (p.type === "toolCall" ? [p.id] : [])).at(-1);
      },
      onCompact: () => {
        asks.now.compacted = true;
      },
      spending: cycle.spending,
      stops,
    });
    if (cycle.rested !== null) return cycle.rested;
    const done = mode.done();
    const supplied = mode.supplied?.() === true;
    const driftCrash =
      cycle.drifted === null ? null : `provider served ${cycle.drifted} instead of ${model.id}`;
    const crash = run.crash ?? driftCrash;
    const by = {
      stands: driftCrash === null && done === "stands",
      finished: driftCrash === null && (done === "finished" || (finish.note !== null && !supplied)),
      supplied: driftCrash === null && finish.note !== null && supplied,
      killed: asks.caller.aborted,
      wall: asks.now.clock.signal.aborted,
      crashed: crash !== null,
      turns: outOfTurns(),
    };
    return cycle.close(ENDINGS.find((reason) => by[reason]) ?? "stopped", crash, run.spent);
  } finally {
    asks.leave();
    await env?.cleanup(BACKGROUND_CONTEXT).catch(() => undefined);
  }
}

export async function examine(request: ExamRequest, sandbox?: ExaminerSandbox): Promise<Examined> {
  if (request.kill?.aborted === true) throw new Error(`session ${request.id} was stopped before it began`);
  if (examinerSessions(readCompact(request.log, TRACE_KINDS)).has(request.id)) {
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
  type Slot = { settle: (examined: Examined) => void; wake: ((ask: Ask | null) => void) | null };
  let live: { readonly slot: Slot; readonly conversed: Promise<Examined> } | null = null;
  const session: Session<"write"> = async (request, sandbox) => {
    const answered = Promise.withResolvers<Examined>();
    if (live?.slot.wake != null) {
      const { wake } = live.slot;
      [live.slot.settle, live.slot.wake] = [answered.resolve, null];
      wake(request);
      return await Promise.race([answered.promise, live.conversed]);
    }
    const slot: Slot = { settle: answered.resolve, wake: null };
    const rest = async (examined: Examined) => {
      slot.settle(examined);
      return await new Promise<Ask | null>((resolve) => {
        slot.wake = resolve;
      });
    };
    const conversed = start({ ...request, rest }, sandbox).finally(() => {
      slot.wake = null;
    });
    live = { slot, conversed };
    return await Promise.race([answered.promise, conversed]);
  };
  return {
    session,
    close: async () => {
      live?.slot.wake?.(null);
      await live?.conversed.catch(() => undefined);
    },
  };
}
