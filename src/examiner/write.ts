import { type Static, Type } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import { openingOf } from "../campaign/opening.ts";
import { fellShort, hasScale, measuredFrontier, plainTries } from "../campaign/room.ts";
import { probeWitnessFiles } from "../kernel/acceptance.ts";
import { type AnswerFile, keepAnswerFiles } from "../kernel/answer-files.ts";
import type { Contract } from "../kernel/contract.ts";
import { contentOf, proposalsOf, writtenTasks } from "../kernel/solves.ts";
import {
  append,
  CALL_KINDS,
  eachEvent,
  type EventKind,
  eventsOf,
  type LogEvent,
  logIndexOf,
  readCompact,
  TRACE_KINDS,
} from "../kernel/log.ts";
import { canonicalFamily, requireBetweenDraws, shownFamiliesOf } from "../kernel/reports.ts";
import {
  packageGate as checkPackage,
  publicInputIdentity,
  releasedVersions,
  type TaskPackage,
  taskSets,
  taskVersion,
} from "../kernel/task.ts";
import {
  formatFailureDetails,
  formatScores,
  objectiveOf,
  scoresOf,
  type Task,
  type Verifier,
  type VerifyResult,
} from "../kernel/verify.ts";
import { decodedJsonText } from "../meta/json-runtime.ts";
import {
  asNumber,
  asRecord,
  asString,
  asStrings,
  isNumber,
  isRecord,
  isString,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
  keysIf,
} from "../meta/json-shape.ts";
import { pooled } from "../meta/subprocess.ts";
import { errorMessage } from "../meta/process.ts";
import { hasText } from "../meta/text.ts";
import { hashJsonValue } from "../meta/digest.ts";
import { text, tool } from "../tools/answer.ts";
import { TEXT_FILES, type Witness, witnessFingerprints, witnessOf } from "./draft.ts";
import { AIM, type Aim, CLIMB, forecast, SOUND_ROOM } from "./difficulty.ts";
import { type CheckRow, firstMessage, type SolveBudget, systemPrompt, wakeMessage } from "./prompt.ts";
import { measured, plainWork, reviewsOf, taskHistory } from "./record.ts";
import { type ExaminerRuntime, fromHome, PLAIN_ANSWERS, showPlainWork, syncExamHome } from "./shell.ts";

const TASK_CONTENT: ReadonlySet<EventKind> = new Set(["task.proposed", "task.feasible"]);

function readExaminerEvents(log: string, skip: ReadonlySet<EventKind>): LogEvent[] {
  const events = readCompact(log, skip);
  const full = new Map<number, LogEvent>();
  eachEvent(
    log,
    (event, index) => {
      full.set(index, event);
    },
    (kind) => !TASK_CONTENT.has(kind),
  );
  return full.size === 0 ? events : events.map((event, i) => full.get(logIndexOf(event, i)) ?? event);
}

interface Terms {
  readonly id: string;
  readonly log: string;
  readonly limits: { readonly wallSeconds: number; readonly turns: number; readonly puts: number };
  readonly contract: Contract;
  readonly checks: readonly CheckRow[];
  readonly tasks: readonly Task[];
  readonly wanted: number;
  readonly pack: (task: Task) => TaskPackage;
  readonly budget: SolveBudget | null;
  readonly verify: Verifier | null;
  readonly requireWitness?: boolean | undefined;
  readonly written?: () => void;
}

interface Desk {
  request: Terms;
  readonly stop: AbortSignal;
  readonly within: <T>(work: () => Promise<T>) => Promise<T>;
  proposed: number;
  issued: number;
  readonly seen: Map<string, "now" | "earlier">;
  readonly pending: Map<string, { readonly id: string; readonly witness?: Witness }>;
  readonly aims: Map<string, Aim>;
  readonly planted: Set<string>;
  readonly heard: Map<string, keyof typeof HEARD>;
  held: string[];
  refused: string[];
  readonly refreshOpening: () => string;
  readonly home: string | undefined;
}

const TASK_ADMISSION = "task.gate";
const CHECKED_AT_ONCE = 4;
const SPELLED = {
  family: Type.String({ minLength: 1 }),
  public_input: Type.Unknown(),
  hidden: Type.Unknown({ description: "What this task is scored from. No Solver sees it." }),
};
const INSTANCE = Type.Object(
  { ...SPELLED, files: TEXT_FILES, aim: AIM },
  { description: "A task within the frozen scope, with your own complete answer beside it as the witness." },
);
const PLANTED =
  "it carries, whole, an answer that passes. Remove complete answer files or values from public input and hidden fields. Supply them separately as the witness.";

function carries(value: JsonValue, planted: ReadonlySet<string>): boolean {
  if (planted.has(hashJsonValue(value))) return true;
  const inner = Array.isArray(value) ? value : isRecord(value) ? Object.values(value) : [];
  return inner.some((each) => carries(each, planted));
}

const instanceOf = (taskId: string, given: Static<typeof INSTANCE>): Task => ({
  taskId,
  family: given.family,
  // SAFETY: update_taskset arguments are JSON values parsed by the provider runtime.
  publicInput: given.public_input as JsonValue,
  // SAFETY: update_taskset hidden field is a JSON value parsed by the provider runtime.
  hidden: decodedJsonText((given.hidden ?? null) as JsonValue),
});

function measureOf(contract: Contract, verdict: VerifyResult): JsonObject {
  const declared = contract.objective;
  const measure = objectiveOf(verdict);
  if (declared === undefined || measure === null) return {};
  const { quantity, direction, scale } = declared;
  const scores = scoresOf(verdict);
  return {
    objective: {
      quantity,
      direction,
      ...keyIfDefined("scale", scale),
      measure,
      ...keyIfDefined("scores", scores === null ? undefined : { ...scores }),
    },
  };
}

export const feasibleOf = (
  log: string,
  contract: Contract,
  verdict: VerifyResult,
  answer: JsonValue,
  files: readonly AnswerFile[] = [],
): JsonObject => ({
  answer,
  ...keysIf(files.length > 0, () => ({ files: keepAnswerFiles(log, files).map((file) => ({ ...file })) })),
  ...measureOf(contract, verdict),
});

const refusedBy = (verdict: Extract<VerifyResult, { readonly kind: "fail" | "faulty" }>): string =>
  verdict.kind === "fail"
    ? `Refused by ${verdict.blocking.join(", ") || "no check: the answer was missing"}${formatFailureDetails(verdict)}.`
    : `Check ${verdict.check} could not decide: ${verdict.reason}`;

function measuredBy(contract: Contract, verdict: VerifyResult | undefined): string {
  const measure = contract.objective === undefined || verdict === undefined ? null : objectiveOf(verdict);
  if (measure === null || verdict === undefined) return "";
  const items = formatScores(scoresOf(verdict) ?? {}, (id, value) => `${id}=${measured(value)}`);
  return ` Your answer measures ${measured(measure)}${items === "" ? "" : ` (${items})`}.`;
}

const combinedSignal = (stop: AbortSignal, inner?: AbortSignal) =>
  inner === undefined ? stop : AbortSignal.any([stop, inner]);

function refusalOf(contract: Contract, task: TaskPackage, planted: ReadonlySet<string>): string | null {
  if (carries([task.publicInput, task.hidden], planted)) return PLANTED;
  const packaged = checkPackage(contract, task);
  return packaged.outcome === "refused" ? packaged.reason : null;
}

type EvaluatedDraft =
  | { readonly kind: "skip"; readonly line: string }
  | { readonly kind: "retry"; readonly content: string; readonly line: string }
  | {
      readonly kind: "refused" | "passed";
      readonly content: string;
      readonly instance: Task;
      readonly version: string;
      readonly reason?: string;
      readonly verified?: {
        readonly verdict: VerifyResult;
        readonly witness: Witness;
        readonly notes: readonly string[];
      };
    };

async function evaluateDraft(
  desk: Desk,
  entry: { readonly instance: Task; readonly witness?: Witness },
  signal: AbortSignal,
): Promise<EvaluatedDraft> {
  const { request } = desk;
  const { instance, witness } = entry;
  const packed = request.pack(instance);
  const [content, version] = [contentOf(instance), taskVersion(packed)];
  const refused = (reason: string): EvaluatedDraft => ({
    kind: "refused",
    content,
    instance,
    version,
    reason,
  });
  const reason = refusalOf(request.contract, packed, desk.planted);
  if (reason !== null) return refused(reason);
  if (shownFamiliesOf(readCompact(request.log, TRACE_KINDS)).has(canonicalFamily(instance.family)))
    return refused("the Builder has read the points of this kind of work; set another kind");
  if (request.verify === null || witness === undefined) return { kind: "passed", content, instance, version };
  const verifyFn = request.verify;
  const verdict = await Promise.try(() => verifyFn(instance, witness.answer, signal, witness.files)).catch(
    (error: unknown): VerifyResult => ({ kind: "non-result", reason: errorMessage(error) }),
  );
  const retry = (why: string): EvaluatedDraft => ({
    kind: "retry",
    content,
    line: `${instance.taskId}: verifier unavailable (${why}); retry update_taskset to reuse ${instance.taskId}.`,
  });
  if (verdict.kind === "non-result") return retry(verdict.reason);
  if (verdict.kind !== "pass")
    return refused(`author witness failed under ${instance.taskId}: ${refusedBy(verdict)}`);
  const probed = await probeWitnessFiles({
    contract: request.contract,
    verify: verifyFn,
    task: instance,
    witness,
    verdict,
    signal,
  });
  return probed.retry !== null
    ? retry(probed.retry)
    : probed.fault !== null
      ? refused(probed.fault)
      : { kind: "passed", content, instance, version, verified: { verdict, witness, notes: probed.notes } };
}

function commitEvaluatedBatch(desk: Desk, evaluated: readonly EvaluatedDraft[]): string[] {
  const { log, id: session, contract } = desk.request;
  for (const entry of evaluated) {
    if (entry.kind === "passed" && entry.verified !== undefined) {
      for (const digest of witnessFingerprints(entry.verified.witness)) desk.planted.add(digest);
    }
  }
  return evaluated.map((raw) => {
    if (raw.kind === "skip") return raw.line;
    if (raw.kind === "retry") {
      desk.seen.delete(raw.content);
      return raw.line;
    }
    const reason =
      raw.kind === "refused"
        ? (raw.reason ?? PLANTED)
        : carries([raw.instance.publicInput, raw.instance.hidden], desk.planted)
          ? PLANTED
          : null;
    desk.pending.delete(raw.content);
    const {
      version,
      instance: { taskId, family, publicInput, hidden },
    } = raw;
    append(log, "task.proposed", {
      version,
      taskId,
      session,
      task: { taskId, family, publicInput, hidden },
      ...keyIfDefined("aim", desk.aims.get(raw.content)),
    });
    if (reason !== null) {
      desk.seen.delete(raw.content);
      append(log, TASK_ADMISSION, { version, gate: 1, outcome: "refused", reason });
      append(log, "task.state", { version, state: "refused", session });
      desk.refused.push(version);
      return `${taskId}: refused: ${reason}`;
    }
    if (raw.verified !== undefined) {
      const { verdict, witness } = raw.verified;
      append(log, "task.feasible", {
        version,
        session,
        ...feasibleOf(log, contract, verdict, witness.answer, witness.files),
      });
    }
    append(log, TASK_ADMISSION, { version, gate: 1, outcome: "passed" });
    desk.held.push(version);
    return [
      `${taskId}: held out.${measuredBy(contract, raw.verified?.verdict)}`,
      ...(raw.verified?.notes ?? []),
    ].join("\n");
  });
}

const room = (desk: Desk): number => desk.request.limits.puts - desk.proposed;

function takeProposed(
  desk: Desk,
  given: Static<typeof INSTANCE>,
  { releasedInputs }: Pick<ReturnType<typeof chooseTasks>, "releasedInputs">,
): string | { readonly instance: Task; readonly witness?: Witness } {
  let witness: Witness | undefined;
  try {
    witness = given.files === undefined ? undefined : witnessOf(given.files);
  } catch (error) {
    return errorMessage(error);
  }
  const base = instanceOf("", given);
  const content = contentOf(base);
  if (releasedInputs.has(publicInputIdentity(base.publicInput)))
    return "These inputs were released for practice.";
  const before = desk.seen.get(content);
  if (before !== undefined)
    return `An instance ${before === "now" ? "proposed before" : "an earlier session wrote"} was not taken again.`;
  const pending = desk.pending.get(content);
  const carried = keyIfDefined("witness", witness ?? pending?.witness);
  if (desk.request.requireWitness === true && carried.witness === undefined)
    return "Add your own complete answer to this task as its witness, under `files`.";
  if (pending === undefined && room(desk) === 0)
    return "An instance was not taken: this session can propose no further task.";
  desk.seen.set(content, "now");
  desk.aims.set(content, given.aim);
  if (!pending) [desk.proposed, desk.issued] = [desk.proposed + 1, desk.issued + 1];
  const taskId = pending?.id ?? `${desk.request.id}-${String(desk.issued).padStart(3, "0")}`;
  desk.pending.set(content, { id: taskId, ...carried });
  return { instance: { ...base, taskId }, ...carried };
}

function triesOf({ request: { log, contract }, held }: Desk) {
  const events = readCompact(log, CALL_KINDS);
  const states = taskSets(events).states;
  const standing = held.filter((version) => states.get(version) === "held");
  const { objective } = contract;
  const [tries, short] = [plainTries(events, objective), fellShort(events, objective)];
  return { events, states, standing, tries, short };
}

const aimOf = (data: JsonObject): Aim | null => {
  const aim = asRecord(data.aim);
  return isNumber(aim?.rung) && isString(aim.slip) ? { rung: aim.rung, slip: aim.slip } : null;
};

function aimsAgainstTries(
  proposed: readonly JsonObject[],
  { tries, short, states }: Pick<ReturnType<typeof triesOf>, "tries" | "short" | "states">,
): string[] {
  const aimed = proposed.flatMap((data) => {
    const [aim, version] = [aimOf(data), asString(data.version) ?? ""];
    const stands = short.has(version) && states.get(version) !== "refused";
    return aim === null || !tries.has(version) ? [] : [{ rung: aim.rung, stands }];
  });
  const said = Object.entries(Object.groupBy(aimed, ({ rung }) => rung)).map(
    ([rung, all = []]) =>
      `rung ${rung}, ${String(all.filter(({ stands }) => stands).length)} of ${String(all.length)}`,
  );
  return said.length === 0
    ? []
    : [`Tasks that stand because the plain agent fell short: ${said.join("; ")}.`];
}

const HEARD = {
  back: "went back.",
  short: "stays: the plain agent fell short on it.",
  easy: "stays for now as one of the easier tasks: the plain agent already does it well.",
} as const;

function newTries(desk: Desk): string[] {
  const tried = triesOf(desk);
  const { events, states, tries, short } = tried;
  const proposed = eventsOf(events, "task.proposed").map(({ event: { data } }) => data);
  const byVersion = new Map(proposed.map((data) => [data.version, data]));
  const reasons = new Map(
    eventsOf(events, TASK_ADMISSION).map(({ event: { data } }) => [data.version, asString(data.reason)]),
  );
  const news = desk.held.flatMap((version) => {
    const back = states.get(version) === "refused";
    if (!back && !tries.has(version)) return [];
    const how = back ? "back" : short.has(version) ? "short" : "easy";
    if (desk.heard.get(version) === how) return [];
    desk.heard.set(version, how);
    const data = byVersion.get(version) ?? {};
    const [taskId, aim] = [asString(data.taskId) ?? version, aimOf(data)];
    const said = [
      `${taskId} ${HEARD[how]}`,
      back ? reasons.get(version) : null,
      aim === null ? null : forecast(aim),
      tries.has(version)
        ? `Its work is in \`${PLAIN_ANSWERS}/${taskId}/\`. ${short.has(version) ? SOUND_ROOM : CLIMB}`
        : null,
    ];
    return [said.flatMap((part) => (hasText(part) ? [part.replace(/[^.!?]$/u, "$&.")] : [])).join(" ")];
  });
  return news.length === 0 ? [] : [...news, ...aimsAgainstTries(proposed, tried)];
}

function newsOf(desk: Desk): string {
  const lines = newTries(desk);
  if (lines.length > 0) desk.refreshOpening();
  return lines.join("\n");
}

function chooseTasks(
  { request: { log, tasks, contract }, held: own, heard }: Desk,
  remove: readonly string[],
) {
  const events = readExaminerEvents(log, CALL_KINDS);
  requireBetweenDraws(events);
  const { held, states } = taskSets(events);
  const [eligible, proposals] = [new Set(held), proposalsOf(events)];
  const byId = Map.groupBy(proposals, (t) => t.taskId);
  const reviewed = new Set(
    eventsOf(events, "referee.batch").flatMap(({ event: { data } }) => asStrings(data.reviewed)),
  );
  const confirmed = reviewed.intersection(fellShort(events, contract.objective));
  const wentBack = ({ version }: { readonly version: string }) =>
    own.includes(version) && heard.get(version) !== "back" && states.get(version) === "refused";
  const removed = remove.flatMap((id) => {
    const matches = byId.get(id) ?? [];
    const found = matches.filter((t) => eligible.has(t.version));
    if (found.length === 0 && matches.some(wentBack)) return [];
    if (found.length === 1 && found[0]) {
      if (!confirmed.has(found[0].version)) return [found[0]];
      throw new Error(
        `${id} stays: the Auditor has confirmed where the plain agent fell short on it. If it is flawed, say so when you finish.`,
      );
    }
    const state = matches.length === 1 && matches[0] ? states.get(matches[0].version) : null;
    throw new Error(
      `${id} is ${state ?? "unknown or ambiguous"}. Choose a unique held task ID from metrics.json.`,
    );
  });
  const exposed = new Set(
    eventsOf(events, "task.state").flatMap(({ event }) => releasedVersions(event.data)),
  );
  const releasedInputs = new Set(
    proposals
      .filter((t) => exposed.has(t.version))
      .map((row) => {
        const task = row.task ?? tasks.find((t) => t.taskId === row.taskId);
        if (!task) throw new Error(`Cannot check public inputs for ${row.version}.`);
        return publicInputIdentity(task.publicInput);
      }),
  );
  return { removed, releasedInputs };
}

function updateTaskset(desk: Desk): AgentTool {
  const ids = Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, uniqueItems: true }));
  return tool(
    fromHome(desk.home, {
      name: "update_taskset",
      description: `Edit the exam. add takes tasks, each with your own complete answer as its witness, runs the checks on that answer and tells you its score. remove discards task IDs privately. If additions fail, accepted ones stand and existing tasks stay unchanged. See metrics.json for IDs and reference outcomes.`,
      parameters: Type.Object(
        { add: Type.Optional(Type.Array(INSTANCE, { minItems: 1 })), remove: ids },
        { minProperties: 1, additionalProperties: false },
      ),
      execute: async ({ add = [], remove = [] }, _api, context) => {
        const signal = combinedSignal(desk.stop, context.abortSignal);
        signal.throwIfAborted();
        const { log, id: session } = desk.request;
        const { removed, ...known } = chooseTasks(desk, remove);
        let evaluated: EvaluatedDraft[];
        const priorPending = new Set(desk.pending.keys());
        const instances = add.map((given) => takeProposed(desk, given, known));
        try {
          evaluated = await desk.within(() =>
            pooled(instances, CHECKED_AT_ONCE, async (entry): Promise<EvaluatedDraft> =>
              isString(entry) ? { kind: "skip", line: entry } : evaluateDraft(desk, entry, signal),
            ),
          );
          signal.throwIfAborted();
          requireBetweenDraws(readCompact(log, TRACE_KINDS));
        } catch (error) {
          for (const entry of instances) {
            if (isString(entry)) continue;
            const content = contentOf(entry.instance);
            desk.seen.delete(content);
            if (!priorPending.has(content) && desk.pending.delete(content)) desk.proposed -= 1;
          }
          throw error;
        }
        const before = desk.held.length;
        const lines = commitEvaluatedBatch(desk, evaluated);
        const { states } = triesOf(desk);
        const going = removed.filter(({ version }) => states.get(version) === "held");
        if (going.length > 0) {
          const named = going.map((t) => t.taskId).join(", ");
          if (desk.held.length === before + add.length) {
            const versions = going.map((row) => row.version);
            append(log, "task.state", { versions, state: "refused", session });
            desk.held = desk.held.filter((version) => !versions.includes(version));
            lines.push(`Discarded ${named}.`);
          } else {
            lines.push(`Kept ${named} unchanged because some additions failed.`);
          }
        }
        lines.push(...newTries(desk));
        desk.request.written?.();
        const health = desk.refreshOpening();
        lines.push(
          `${String(desk.proposed)} proposed in this session (room for ${String(room(desk))} more).`,
          health,
        );
        if (room(desk) === 0) lines.push("Draft limit reached. You can still remove tasks.");
        return text(lines.filter(Boolean).join("\n"));
      },
    }),
  );
}

const startedOn = (asked: Terms, pinned: ExaminerRuntime["pinned"] = []) => ({
  limits: {
    wallSeconds: asked.limits.wallSeconds,
    turns: asked.limits.turns,
    proposals: asked.limits.puts,
    tasks: asked.wanted,
  },
  checks: asked.checks.map(({ id }) => id),
  examples: asked.tasks.map(({ taskId }) => taskId),
  engines: pinned.map(({ name, sha256: digest }) => ({ name, sha256: digest })),
});

const liveTriesOn = (asked: Terms): boolean =>
  asked.written !== undefined && hasScale(asked.contract.objective);

function isSupplied(desk: Desk): boolean {
  if (desk.request.wanted <= 0) return false;
  const { events, standing } = triesOf(desk);
  if (!liveTriesOn(desk.request)) return standing.length >= desk.request.wanted;
  const target =
    asNumber(eventsOf(events, "campaign.setting").at(-1)?.event.data.target) ?? desk.request.wanted;
  const { standing: ready } = measuredFrontier(events, desk.request.contract.objective, target);
  return standing.filter((version) => ready.has(version)).length >= desk.request.wanted;
}

export function writing(
  request: Terms,
  runtime: Pick<ExaminerRuntime, "pinned"> | undefined,
  {
    stop = new AbortController().signal,
    within = (work) => work(),
    home,
  }: {
    readonly stop?: AbortSignal;
    readonly within?: Desk["within"];
    readonly home?: string | undefined;
  } = {},
) {
  const before = readExaminerEvents(request.log, CALL_KINDS);
  let shown: readonly Task[] = [];
  let plainShown: string | undefined;
  const openedOn = (asked: Terms, events: readonly LogEvent[], wakeAfter?: number) => {
    const known = new Set(asked.tasks.map(({ taskId }) => taskId));
    const tasks = [...asked.tasks, ...writtenTasks(events).filter(({ taskId }) => !known.has(taskId))];
    const reviews = reviewsOf(events);
    const liveObjective = liveTriesOn(asked) ? asked.contract.objective : undefined;
    const history = taskHistory(events, tasks, { wakeAfter, reviews, liveObjective });
    const opening = firstMessage(asked.contract, asked.checks, history, asked.limits, {
      brief: openingOf(events)?.prompt ?? null,
      budget: asked.budget,
    });
    syncExamHome(home, tasks, { metrics: history.metrics, reviews, opening, shown });
    shown = tasks;
    const plain = home === undefined ? null : plainWork(events);
    if (home !== undefined && plain !== null && plain.session !== plainShown) {
      showPlainWork(home, asked.log, plain);
      plainShown = plain.session;
    }
    return { opening, health: history.health, wake: history.wake ?? history, refused: history.refused };
  };
  let askSince: number | undefined;
  let told = openedOn(request, before).opening;
  const admissions = new Set(eventsOf(before, TASK_ADMISSION).map(({ event }) => event.data.version));
  const admitted = proposalsOf(before).flatMap(({ version, task }) =>
    task && admissions.has(version) ? [task] : [],
  );
  const desk: Desk = {
    request,
    stop,
    within,
    home,
    proposed: 0,
    issued: 0,
    seen: new Map([...request.tasks, ...admitted].map((task) => [contentOf(task), "earlier"] as const)),
    pending: new Map(),
    aims: new Map(),
    planted: new Set(),
    heard: new Map(),
    held: [],
    refused: [],
    refreshOpening: () => {
      const state = openedOn(desk.request, readExaminerEvents(desk.request.log, CALL_KINDS));
      told = state.opening;
      return state.health;
    },
  };
  return {
    kind: "exam" as const,
    system: systemPrompt(request.contract.objective),
    get opening(): string {
      return told;
    },
    ...(home === undefined
      ? {}
      : {
          compacted: () => {
            const events = readExaminerEvents(desk.request.log, CALL_KINDS);
            const { opening, wake, refused } = openedOn(desk.request, events, askSince);
            told = opening;
            return [
              `Ask ${desk.request.id}: ${String(triesOf(desk).standing.length)} held out, ${String(desk.proposed)} proposed (room for ${String(room(desk))} more).`,
              wake.latestComparison,
              wake.reviews,
              wake.promoted,
              refused.length === 0
                ? null
                : `Unresolved refused drafts:\n${refused.map((line) => `- ${line}`).join("\n")}`,
              "Full frozen contract and exam files are current in your home: opening.md, reviews.json, metrics.json, and tasks/<id>.json.",
            ]
              .filter(isString)
              .join("\n\n");
          },
        }),
    get started() {
      return startedOn(desk.request, runtime?.pinned);
    },
    tools: [updateTaskset(desk)],
    news: () => newsOf(desk),
    enters: "Nothing in your home enters the exam: a task enters it through update_taskset alone",
    nudge: "Update the task set",
    finish:
      "Finish when the target is met and you would sign every held task, or when you cannot write another sound one. In the private note to the operator, give the task ID and reproduction for any defect in admitted work.",
    done: () => null,
    supplied: () => isSupplied(desk),
    counted: () => ({ proposed: desk.proposed, held: desk.held, refused: desk.refused }),
    result: () => ({ puts: desk.proposed, held: desk.held, refused: desk.refused }),
    ask: (next: Terms) => {
      desk.pending.clear();
      Object.assign(desk, { request: next, proposed: 0, issued: 0, held: [], refused: [] });
      const events = readExaminerEvents(next.log, CALL_KINDS);
      const since = eventsOf(events, "exam.started").at(-1)?.index ?? -1;
      askSince = since;
      const { opening, wake } = openedOn(next, events, since);
      told = opening;
      return wakeMessage(wake, next.limits);
    },
  };
}
