import { compared, fixedIn, NO_LABELS, UNSETTLED } from "#src/campaign/comparison.ts";
import { checkerDigest } from "#src/kernel/acceptance.ts";
import type { EventKind, LogEvent } from "#src/kernel/log.ts";
import { ranUnder } from "#src/kernel/solves.ts";
import { asRecord, type JsonObject } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import { lay } from "./lay.ts";
import { roundSolves } from "./logged-round.ts";

export const [HEAD, STARTER] = ["a".repeat(40), "1".repeat(64)];
const AT = "2026-12-09T00:00:00.000Z";
export const CHECKER = { contract: "c-hash", checks: "k-hash", tools: "t-hash" };
export const MODELS = {
  claude: "claude/claude-opus-5-5",
  "openai-codex": "openai-codex/gpt-6.3-astra",
  antigravity: "antigravity/gemini-4-neon",
  openrouter: "openrouter/deepseek/deepseek-v4.1-flash-1017",
  faux: "faux/sim-model",
};

export type Outcomes = Readonly<Record<string, string>>;
export interface Campaign {
  readonly recorded: readonly LogEvent[];
  readonly clock: (minute: number) => void;
  readonly emit: (kind: EventKind, data: JsonObject) => void;
  readonly compare: (
    session: string,
    pair: readonly [string, string],
    outcomes: Outcomes,
    stopped?: "not-scored" | "check-defects",
  ) => void;
  readonly promote: (harness: string, from: string) => void;
}
export interface ProofRun {
  readonly family?: keyof typeof MODELS;
  readonly model?: string;
  readonly confirmed?: number;
  readonly domain?: string;
  readonly project?: string;
  readonly at?: string;
  readonly receipt?: {
    readonly commit?: string;
    readonly at?: string | undefined;
    readonly dirty?: boolean | undefined;
  } | null;
  readonly promoted?: readonly string[];
  readonly after?: Outcomes;
  readonly tail?: (campaign: Campaign) => void;
  readonly edits?: Partial<Record<EventKind, (data: JsonObject) => JsonObject | null>>;
  readonly settle?: (log: string, recorded: readonly LogEvent[]) => void;
}

export const spelled = (prefix: string, ...each: readonly string[]): Outcomes =>
  Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => [`${prefix}-${String(i)}`, each[i % each.length] ?? ""]),
  );
export const harnessOf = (nth: number) => String(nth + 1).repeat(64);
export const solvesOf = (
  recorded: readonly LogEvent[],
  session: string,
  harness: string,
  outcome: string,
): string[] =>
  ranUnder(recorded).flatMap(({ id, start, under, ending }) =>
    start.comparison === session && under.harness === harness && ending?.outcome === outcome ? [id] : [],
  );

export function proposed(emit: Campaign["emit"], tasks: readonly string[], session: string): void {
  for (const version of tasks) {
    const task = { taskId: version, family: "f", publicInput: {}, hidden: null };
    emit("task.proposed", { version, taskId: version, task, session });
    emit("task.gate", { version, gate: 1, outcome: "passed" });
  }
}

export function writeProofRun(dir: string, run: ProofRun = {}): string {
  const { family = "claude", confirmed = 1, domain = "buffer", promoted = ["PF PP"], at = AT } = run;
  const model = run.model ?? MODELS[family];
  const recorded: LogEvent[] = [];
  let now = Date.parse(at);
  const emit: Campaign["emit"] = (kind, data) => {
    recorded.push({ at: new Date(now).toISOString(), kind, data });
    now += 2;
  };
  const compare: Campaign["compare"] = (session, [old, fresh], outcomes, stopped) => {
    const { events, terms } = roundSolves(session, [old, fresh], outcomes);
    const { setting, solves, versions: tasks } = terms;
    const known = new Set(recorded.map(({ data }) => data.version));
    proposed(
      emit,
      tasks.filter((task) => !known.has(task)),
      `x-${session}`,
    );
    const started = { session, old, fresh, starter: STARTER, level: 0.02, setting, solves };
    for (const { kind, data } of events) if (kind === "condition.recorded") emit(kind, data);
    emit("comparison.started", { ...started, tasks });
    for (const { kind, data } of events.filter((one) => one.kind !== "condition.recorded")) {
      emit(kind, data);
      if (asRecord(data.ending)?.kind === "rejected")
        emit("referee.finding", { solve: data.solve ?? "", ruling: "solver-fail" });
    }
    const fixed = fixedIn(recorded, session);
    if (fixed === null) throw new Error("missing fixture comparison terms");
    const { reading, versions, scored, noise } = compared(recorded, fixed, NO_LABELS);
    emit("comparison.reported", {
      ...started,
      settled: UNSETTLED,
      ...(stopped === undefined
        ? {
            reading,
            versions,
            scored: { differences: scored.differences },
            noise: noise === null ? null : { differences: noise.differences, judging: noise.judging },
          }
        : { reading: stopped, versions: [], scored: null, noise: null }),
    });
  };
  const promote: Campaign["promote"] = (harness, from) => emit("harness.promoted", { harness, from });
  const seat = { model, effort: "high" };
  emit("campaign.opened", {
    project: run.project ?? domain,
    prompt: domain,
    seats: { builder: seat, examiner: seat, reviewer: seat },
    solver: { ...seat, effort: "medium" },
  });
  emit("referee.draft", {
    session: "d-1",
    verdict: "sound",
    instrumentDigest: checkerDigest(CHECKER),
    model,
  });
  emit("exam.drafted", { session: "d-1", draft: { checks: [{ id: "c0" }] } });
  emit("checker.read", { ...CHECKER, rows: [{ id: "c0", instrument: "author" }], admitted: ["c0"] });
  emit("contract.frozen", { ...CHECKER, admitted: ["c0"] });
  for (let nth = 1; nth <= confirmed; nth += 1) {
    const [from, next, tag] = [harnessOf(nth - 1), harnessOf(nth), String(nth)];
    compare(`g-${tag}a`, [from, next], spelled(`p-${tag}`, ...promoted));
    promote(next, from);
    compare(`g-${tag}s`, [next, STARTER], run.after ?? spelled(`c-${tag}`, "PP FF"));
  }
  const clock = (minute: number): void => {
    now = Date.parse(at) + minute * 60_000;
  };
  run.tail?.({ recorded, clock, emit, compare, promote });
  const written = recorded.flatMap((event) => {
    const edit = run.edits?.[event.kind];
    const data = edit === undefined ? event.data : edit(event.data);
    return data === null ? [] : [JSON.stringify({ ...event, data })];
  });
  const receipt = JSON.stringify({ at, commit: HEAD, dirty: false, ...run.receipt });
  lay(dir, {
    "log.jsonl": `${written.join("\n")}\n`,
    ...(run.receipt === null ? {} : { "launch-run-1.json": receipt }),
  });
  run.settle?.(join(dir, "log.jsonl"), recorded);
  return dir;
}
