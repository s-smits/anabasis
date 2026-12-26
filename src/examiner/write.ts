import { type Static, Type } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import { openingOf } from "../campaign/opening.ts";
import { probeWitnessFiles } from "../kernel/acceptance.ts";
import { type AnswerFile, keepAnswerFiles } from "../kernel/answer-files.ts";
import { type Contract, isWorkspaceContract } from "../kernel/contract.ts";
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
import { canonicalFamily, requireBetweenDraws } from "../kernel/reports.ts";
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
  isRecord,
  isString,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
  keysIf,
} from "../meta/json-shape.ts";
import { pooled } from "../meta/subprocess.ts";
import { errorMessage } from "../meta/process.ts";
import { hashJsonValue } from "../meta/digest.ts";
import { text, tool } from "../tools/answer.ts";
import { normalizeWitness, TEXT_FILES, type Witness, witnessFingerprints } from "./draft.ts";
import { type CheckRow, firstMessage, type SolveBudget, systemPrompt, wakeMessage } from "./prompt.ts";
import { measured, plainWork, reviewsOf, taskHistory } from "./record.ts";
import { type ExaminerRuntime, fromHome, showPlainWork, syncExamHome } from "./shell.ts";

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
}

interface Desk {
  request: Terms;
  readonly stop: AbortSignal;
  readonly within: <T>(work: () => Promise<T>) => Promise<T>;
  proposed: number;
  issued: number;
  readonly seen: Map<string, "now" | "earlier">;
  readonly pending: Map<string, { readonly id: string; readonly witness?: Witness }>;
  readonly planted: Set<string>;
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
  {
    ...SPELLED,
    answer: Type.Optional(
      Type.Unknown({ description: "Your own answer as JSON, only when answer_format is declared." }),
    ),
    files: TEXT_FILES,
  },
  {
    description:
      "An instance in the shape of the existing tasks, with your own complete answer beside it as the witness.",
  },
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
      for (const digest of witnessFingerprints(contract, entry.verified.witness)) desk.planted.add(digest);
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
    append(log, "task.proposed", { version, taskId, session, task: { taskId, family, publicInput, hidden } });
    if (reason !== null) {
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

function prepareInline(
  desk: Desk,
  given: Static<typeof INSTANCE>,
): string | { readonly base: Omit<Task, "taskId">; readonly content: string; readonly witness?: Witness } {
  let witness: Witness | undefined;
  if (given.answer !== undefined || given.files !== undefined) {
    const prepared = normalizeWitness(desk.request.contract, given.answer, given.files);
    if (!prepared.ok) return prepared.reason;
    witness = prepared.witness;
  }
  const base = instanceOf("", given);
  return { base, content: contentOf(base), ...keyIfDefined("witness", witness) };
}

function resolvedEntry(desk: Desk, given: Static<typeof INSTANCE>, releasedInputs: ReadonlySet<string>) {
  const checked = prepareInline(desk, given);
  if (isString(checked)) return checked;
  const { base, content, witness } = checked;
  if (releasedInputs.has(publicInputIdentity(base.publicInput)))
    return "These inputs were released for practice.";
  const before = desk.seen.get(content);
  if (before !== undefined)
    return `An instance ${before === "now" ? "proposed before" : "an earlier session wrote"} was not taken again.`;
  return { base, content, witness, pending: desk.pending.get(content) };
}

function takeProposed(
  desk: Desk,
  given: Static<typeof INSTANCE>,
  releasedInputs: ReadonlySet<string>,
): string | { readonly instance: Task; readonly witness?: Witness } {
  const ready = resolvedEntry(desk, given, releasedInputs);
  if (isString(ready)) return ready;
  const { base, content, witness, pending } = ready;
  const carried = keyIfDefined("witness", witness ?? pending?.witness);
  if (desk.request.requireWitness === true && carried.witness === undefined)
    return "Add your own complete answer to this task as its witness: `files`, or `answer` where answer_format is declared.";
  if (pending === undefined && room(desk) === 0)
    return "An instance was not taken: this session can propose no further task.";
  desk.seen.set(content, "now");
  if (!pending) [desk.proposed, desk.issued] = [desk.proposed + 1, desk.issued + 1];
  const taskId = pending?.id ?? `${desk.request.id}-${String(desk.issued).padStart(3, "0")}`;
  desk.pending.set(content, { id: taskId, ...carried });
  return { instance: { ...base, taskId }, ...carried };
}

function chooseTasks({ log, tasks }: Terms, remove: readonly string[], practice: readonly string[]) {
  const events = readExaminerEvents(log, CALL_KINDS);
  requireBetweenDraws(events);
  const { held, states } = taskSets(events);
  const [eligible, proposals] = [new Set(held), proposalsOf(events)];
  const rows = proposals.filter((t) => eligible.has(t.version));
  const byId = Map.groupBy(proposals, (t) => t.taskId);
  const select = (id: string) => {
    const matches = byId.get(id) ?? [];
    const found = matches.filter((t) => eligible.has(t.version));
    if (found.length === 1 && found[0]) return found[0];
    const state = matches.length === 1 && matches[0] ? states.get(matches[0].version) : null;
    throw new Error(
      `${id} is ${state ?? "unknown or ambiguous"}. Choose a unique held task ID from metrics.json.`,
    );
  };
  if (practice.some((id) => remove.includes(id)))
    throw new Error("Choose either remove or practice for each task ID.");
  const removed = remove.map(select);
  const selected = practice.map(select);
  const family = (t: (typeof rows)[number]) => canonicalFamily(t.family ?? "");
  const families = new Set(selected.map(family).filter(Boolean));
  const released = rows.filter(
    (t) => !removed.includes(t) && (selected.includes(t) || families.has(family(t))),
  );
  const exposed = new Set(
    eventsOf(events, "task.state").flatMap(({ event }) => releasedVersions(event.data)),
  );
  for (const row of released) exposed.add(row.version);
  const published = proposals.filter((t) => exposed.has(t.version));
  const inputOf = (row: (typeof rows)[number]) => {
    const task = row.task ?? tasks.find((t) => t.taskId === row.taskId);
    if (!task) throw new Error(`Cannot check public inputs for ${row.version}.`);
    return publicInputIdentity(task.publicInput);
  };
  const releasedInputs = new Set(published.map(inputOf));
  if (released.length > 0) {
    const dup = rows.find(
      (row) => !exposed.has(row.version) && !removed.includes(row) && releasedInputs.has(inputOf(row)),
    );
    if (dup !== undefined)
      throw new Error(
        `${dup.taskId ?? dup.version} has the same public input. Remove or release it in this call.`,
      );
  }
  return { removed, released, leaving: new Set(released.map(family).filter(Boolean)), releasedInputs };
}

function updateTaskset(desk: Desk): AgentTool {
  const ids = Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, uniqueItems: true }));
  return tool(
    fromHome(desk.home, {
      name: "update_taskset",
      description: `Edit the exam. add takes tasks, each with your own complete answer as its witness, runs the checks on that answer and tells you its score. remove discards task IDs privately. practice takes task IDs and shares their families' public inputs except those in remove. Everything held in the family leaves evaluation, and a task written later may return to it. If additions fail, accepted ones stand and existing tasks stay unchanged. See metrics.json for IDs and reference outcomes.`,
      parameters: Type.Object(
        { add: Type.Optional(Type.Array(INSTANCE, { minItems: 1 })), remove: ids, practice: ids },
        { minProperties: 1, additionalProperties: false },
      ),
      execute: async ({ add = [], remove = [], practice = [] }, _api, context) => {
        const signal = combinedSignal(desk.stop, context.abortSignal);
        signal.throwIfAborted();
        const { log, id: session } = desk.request;
        const { removed, released, leaving, releasedInputs } = chooseTasks(desk.request, remove, practice);
        for (const { family } of add) {
          if (leaving.has(canonicalFamily(family)))
            throw new Error(
              `This call releases "${family}" for practice. Add its new task in the next call.`,
            );
        }
        let evaluated: EvaluatedDraft[];
        const priorPending = new Set(desk.pending.keys());
        const instances = add.map((given) => takeProposed(desk, given, releasedInputs));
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
        const complete = desk.held.length === before + add.length;
        for (const [state, tasks] of [
          ["refused", removed],
          ["released", released],
        ] as const) {
          if (tasks.length === 0) continue;
          const named = tasks.map((t) => t.taskId).join(", ");
          if (!complete) {
            lines.push(`Kept ${named} unchanged because some additions failed.`);
            continue;
          }
          const versions = tasks.map((row) => row.version);
          append(log, "task.state", { versions, state, session });
          desk.held = desk.held.filter((version) => !versions.includes(version));
          lines.push(`${state === "refused" ? "Discarded" : "Released for practice"} ${named}.`);
        }
        const health = desk.refreshOpening();
        lines.push(
          `${String(desk.proposed)} proposed in this session (room for ${String(room(desk))} more).`,
          health,
        );
        if (room(desk) === 0)
          lines.push("Draft limit reached. You can still remove tasks or release practice.");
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
    const history = taskHistory(events, tasks, { wakeAfter, reviews });
    const opening = firstMessage(asked.contract, asked.checks, history, asked.limits, {
      brief: openingOf(events)?.prompt ?? null,
      budget: asked.budget,
    });
    syncExamHome(home, tasks, { metrics: history.metrics, reviews, opening, shown });
    shown = tasks;
    const plain = home !== undefined && isWorkspaceContract(asked.contract) ? plainWork(events) : null;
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
    planted: new Set(),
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
    system: systemPrompt(request.contract.objective, isWorkspaceContract(request.contract)),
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
              `Ask ${desk.request.id}: ${String(desk.held.length)} held out, ${String(desk.proposed)} proposed (room for ${String(room(desk))} more).`,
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
    enters: "Nothing in your home enters the exam: a task enters it through update_taskset alone",
    nudge: "Update the task set",
    finish:
      "Finish when the target is met and you would sign every held task, or when you cannot write another sound one. In the private note to the operator, give the task ID and reproduction for any defect in admitted work.",
    done: () => null,
    supplied: () => desk.request.wanted > 0 && desk.held.length >= desk.request.wanted,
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
