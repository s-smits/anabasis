import { Type } from "typebox";
import type { AgentTool } from "../agent/session.ts";
import { fixedIn } from "../campaign/comparison.ts";
import { openingOf } from "../campaign/opening.ts";
import { comparisonsOf } from "../campaign/state.ts";
import { type AnswerFile, keepAnswerFiles, textFiles } from "../kernel/answer-files.ts";
import { answerFormatFault, type Contract, isWorkspaceContract } from "../kernel/contract.ts";
import { deliverableAnomalies } from "../kernel/extract.ts";
import { acceptedAnswers, contentOf, proposalsOf, writtenTasks } from "../kernel/history.ts";
import { append, CALL_KINDS, type EventKind, eventsOf, type LogEvent, read } from "../kernel/log.ts";
import { activePromotionAt, lastReports, poolOf, releasedFamiliesOf } from "../kernel/reports.ts";
import { EXAMINE_BATCH } from "../kernel/size.ts";
import { packageGate as checkPackage, type TaskPackage, taskSets, taskVersion } from "../kernel/task.ts";
import type { Task, Verifier, VerifyResult } from "../kernel/verify.ts";
import { formatFailureDetails, formatScores, objectiveOf, scoresOf } from "../kernel/verify.ts";
import { lstatSync, mkdirSync, replaceFile, rmSync } from "../meta/filesystem.ts";
import { capturedJsonStringify, decodedJsonText } from "../meta/json-runtime.ts";
import { isNumber, isRecord, isString, type JsonObject, type JsonValue } from "../meta/json-shape.ts";
import { keyIfDefined, keysIf } from "../meta/optional-key.ts";
import { join } from "../meta/path.ts";
import { isSafePathSegment } from "../meta/path-segment.ts";
import { pooled } from "../meta/pool.ts";
import { errorMessage } from "../meta/runtime-values.ts";
import { compareCodeUnits, hashJsonValue } from "../meta/stable-json.ts";
import { plural } from "../meta/text.ts";
import { text, tool } from "../tools/answer.ts";
import { TEXT_FILES } from "./draft.ts";
import { type CheckRow, firstMessage, type SolveBudget, systemPrompt, wakeMessage } from "./prompt.ts";
import { measured, reviewsOf, taskHistory } from "./record.ts";
import { type ExaminerRuntime, fromHome } from "./shell.ts";

const OPENING_KINDS: ReadonlySet<EventKind> = new Set(
  [...CALL_KINDS].filter((kind) => kind !== "solve.call"),
);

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

interface Witness {
  readonly answer: JsonValue;
  readonly files?: readonly AnswerFile[];
}

interface TriedTask {
  readonly instance: Task;
  readonly best?: Witness & { readonly measure: number | null };
}

interface Desk {
  request: Terms;
  readonly stop: AbortSignal;
  readonly within: <T>(work: () => Promise<T>) => Promise<T>;
  proposed: number;
  readonly seen: Map<string, "now" | "earlier">;
  readonly pending: Map<string, { readonly id: string; readonly witness?: Witness }>;
  readonly tried: Map<string, TriedTask>;
  readonly planted: Set<string>;
  held: string[];
  refused: string[];
  replaced: number;
  wrapUp: number | null;
  readonly refreshOpening: () => void;
  readonly home: string | undefined;
}

interface Lent {
  readonly stop?: AbortSignal;
  readonly within?: Desk["within"];
  readonly home?: string | undefined;
}

const TASK_ADMISSION = "task.gate";
const SPELLED = {
  family: Type.String({ minLength: 1 }),
  public_input: Type.Unknown(),
  hidden: Type.Unknown({ description: "Null when the task has none." }),
};
const NAMED = Type.String({ description: "The instance reference returned by try_answer in this session." });
const INLINE_WITNESS = {
  answer: Type.Optional(
    Type.Unknown({ description: "Optional witness answer JSON (only when answer_format is declared)." }),
  ),
  files: TEXT_FILES,
};
const GIVEN = Type.Union(
  [Type.Object({ ...SPELLED, ...INLINE_WITNESS }), Type.Object({ reference: NAMED })],
  {
    description:
      "An instance in the shape of the existing tasks (optionally with inline witness answer/files), or its checked reference.",
  },
);
const PLANTED =
  "it carries, whole, an answer that passed try_answer in this session: a planted answer is for try_answer alone, and no task holds one, in its public input or its hidden values";
const WRAP_UP_TURNS = 2;
const PLANTED_TEXT_MIN_BYTES = 64;
const SUPPLIED = "Target already met; call retire_tasks to drop saturated tasks, or call finish.";

function carries(value: JsonValue, planted: ReadonlySet<string>): boolean {
  if (planted.has(hashJsonValue(value))) return true;
  const inner = Array.isArray(value) ? value : isRecord(value) ? Object.values(value) : [];
  return inner.some((each) => carries(each, planted));
}

function instanceOf(
  taskId: string,
  given: {
    readonly family: string;
    readonly public_input: unknown;
    readonly hidden: unknown;
  },
): Task {
  return {
    taskId,
    family: given.family,
    // SAFETY: propose_tasks arguments are JSON values parsed by the provider runtime.
    publicInput: given.public_input as JsonValue,
    // SAFETY: propose_tasks hidden field is a JSON value parsed by the provider runtime.
    hidden: decodedJsonText((given.hidden ?? null) as JsonValue),
  };
}

function heldAs(request: Terms, events: readonly LogEvent[], candidate: Task): Task | undefined {
  const content = contentOf(candidate);
  return [...writtenTasks(events), ...request.tasks].find((task) => contentOf(task) === content);
}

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

function tried(verdict: VerifyResult): string {
  if (verdict.kind === "pass") return "Every applicable check passed this answer.";
  if (verdict.kind === "fail") {
    return `Refused by ${verdict.blocking.join(", ") || "no check: the answer was missing"}${formatFailureDetails(verdict)}.`;
  }
  if (verdict.kind === "faulty") return `Check ${verdict.check} could not decide: ${verdict.reason}`;
  return `The checks could not run: ${verdict.reason}`;
}

const SKIP_NON_FAMILY = (kind: EventKind) => kind !== "task.proposed" && kind !== "task.state";

function refusalOf(
  contract: Contract,
  task: TaskPackage,
  planted: ReadonlySet<string>,
  releasedFamilies: ReadonlySet<string>,
): string | null {
  if (task.family !== "" && releasedFamilies.has(task.family)) {
    return `family "${task.family}" was already released for practice; held-out tasks must use a new family`;
  }
  if (carries([task.publicInput, task.hidden], planted)) return PLANTED;
  const packaged = checkPackage(contract, task);
  return packaged.outcome === "refused" ? packaged.reason : null;
}

type EvaluatedDraft =
  | { readonly kind: "skip"; readonly line: string }
  | { readonly kind: "retry"; readonly content: string; readonly line: string }
  | {
      readonly kind: "refused";
      readonly content: string;
      readonly instance: Task;
      readonly version: string;
      readonly reason: string;
    }
  | {
      readonly kind: "passed";
      readonly content: string;
      readonly instance: Task;
      readonly version: string;
      readonly verified?: { readonly verdict: VerifyResult; readonly witness: Witness };
    };

type PreparedWitness =
  | { readonly ok: true; readonly witness: Witness }
  | { readonly ok: false; readonly reason: string };

function normalizeWitness(
  contract: Contract,
  rawAnswer: unknown,
  rawFiles: Parameters<typeof textFiles>[0] | undefined,
): PreparedWitness {
  let files: AnswerFile[] | undefined;
  if (rawFiles !== undefined) {
    try {
      files = textFiles(rawFiles);
    } catch (error) {
      return { ok: false, reason: errorMessage(error) };
    }
  }
  if (isWorkspaceContract(contract) && rawAnswer !== undefined) {
    return {
      ok: false,
      reason:
        "Plain workspace exams submit files only (no answer JSON payload). Omit `answer` and pass your deliverable files under `files`.",
    };
  }
  const answer: JsonValue = isWorkspaceContract(contract)
    ? { files: (files ?? []).map(({ path }) => path).toSorted(compareCodeUnits) }
    : // SAFETY: a tool's arguments are JSON the provider parsed.
      ((rawAnswer ?? null) as JsonValue);
  const unformed = answerFormatFault(contract.answerFormat, answer);
  return unformed === null
    ? { ok: true, witness: { answer, ...keyIfDefined("files", files) } }
    : {
        ok: false,
        reason: `This answer does not follow the answer format, so a solver's answer like it is refused before any check reads it, and no check was run: ${unformed}`,
      };
}

function witnessFingerprints(contract: Contract, witness: Witness): string[] {
  if (!isWorkspaceContract(contract)) return [hashJsonValue(witness.answer)];
  return (witness.files ?? []).flatMap((file) => {
    const bytes =
      file.text !== undefined ? Buffer.byteLength(file.text) : Buffer.from(file.base64, "base64").length;
    return bytes >= PLANTED_TEXT_MIN_BYTES ? [hashJsonValue(file.text ?? file.base64)] : [];
  });
}

function recordBestWitness(
  desk: Desk,
  content: string,
  instance: Task,
  verdict: VerifyResult,
  witness: Witness,
): void {
  const measure = objectiveOf(verdict);
  const prior = desk.tried.get(content);
  const best = isBetterMeasure(desk.request.contract.objective?.direction, measure, prior?.best?.measure)
    ? { ...witness, measure }
    : prior?.best;
  desk.tried.set(content, { instance: prior?.instance ?? instance, ...keyIfDefined("best", best) });
  for (const digest of witnessFingerprints(desk.request.contract, witness)) desk.planted.add(digest);
}

async function evaluateDraft(
  desk: Desk,
  entry: { readonly instance: Task; readonly witness?: Witness },
  context: { readonly releasedFamilies: ReadonlySet<string>; readonly signal: AbortSignal },
): Promise<EvaluatedDraft> {
  const { request } = desk;
  const { instance } = entry;
  const content = contentOf(instance);
  const task = request.pack(instance);
  const version = taskVersion(task);
  const witness = entry.witness ?? desk.tried.get(content)?.best;
  const reason = refusalOf(request.contract, task, desk.planted, context.releasedFamilies);
  if (reason !== null) return { kind: "refused", content, instance, version, reason };
  if (request.verify === null || witness === undefined) {
    return { kind: "passed", content, instance, version };
  }
  const verifyFn = request.verify;
  const verdict = await Promise.try(() =>
    verifyFn(instance, witness.answer, context.signal, witness.files),
  ).catch((error: unknown): VerifyResult => ({ kind: "non-result", reason: errorMessage(error) }));
  if (verdict.kind === "non-result") {
    return {
      kind: "retry",
      content,
      line: `${instance.taskId}: verifier unavailable (${verdict.reason}); retry propose_tasks to reuse ${instance.taskId}.`,
    };
  }
  if (verdict.kind !== "pass") {
    return {
      kind: "refused",
      content,
      instance,
      version,
      reason: `author witness failed under ${instance.taskId}: ${tried(verdict)}`,
    };
  }
  return { kind: "passed", content, instance, version, verified: { verdict, witness } };
}

function commitEvaluatedBatch(desk: Desk, evaluated: readonly EvaluatedDraft[]): string[] {
  const { log, id: session, contract } = desk.request;
  for (const entry of evaluated) {
    if (entry.kind === "passed" && entry.verified !== undefined) {
      for (const digest of witnessFingerprints(contract, entry.verified.witness)) desk.planted.add(digest);
    }
  }
  return evaluated.map((raw) => {
    const entry =
      raw.kind === "passed" && carries([raw.instance.publicInput, raw.instance.hidden], desk.planted)
        ? ({
            kind: "refused",
            content: raw.content,
            instance: raw.instance,
            version: raw.version,
            reason: PLANTED,
          } as const)
        : raw;
    if (entry.kind === "skip") return entry.line;
    if (entry.kind === "retry") {
      desk.seen.delete(entry.content);
      return entry.line;
    }
    desk.pending.delete(entry.content);
    const {
      version,
      instance: { taskId, family, publicInput, hidden },
    } = entry;
    append(log, "task.proposed", { version, taskId, session, task: { taskId, family, publicInput, hidden } });
    if (entry.kind === "refused") {
      append(log, TASK_ADMISSION, { version, gate: 1, outcome: "refused", reason: entry.reason });
      append(log, "task.state", { version, state: "refused", session });
      desk.refused.push(version);
      return `${taskId}: refused: ${entry.reason}`;
    }
    if (entry.verified !== undefined) {
      const { verdict, witness } = entry.verified;
      recordBestWitness(desk, entry.content, entry.instance, verdict, witness);
      append(log, "task.feasible", {
        version,
        session,
        ...feasibleOf(log, contract, verdict, witness.answer, witness.files),
      });
    }
    append(log, TASK_ADMISSION, { version, gate: 1, outcome: "passed" });
    desk.held.push(version);
    return `${taskId}: held out.`;
  });
}

const supplied = (desk: Desk): boolean => desk.held.length >= desk.request.wanted + desk.replaced;
const spent = (desk: Desk): boolean => desk.proposed >= desk.request.limits.puts;

function takeProposed(
  desk: Desk,
  given:
    | { readonly reference: string }
    | {
        readonly family: string;
        readonly public_input: unknown;
        readonly hidden: unknown;
        readonly answer?: unknown;
        readonly files?: Parameters<typeof textFiles>[0];
      },
  stop: AbortSignal,
): string | { readonly instance: Task; readonly witness?: Witness } {
  let base: Omit<Task, "taskId">;
  let witness: Witness | undefined;
  if ("reference" in given) {
    const checked = desk.tried.get(given.reference)?.instance;
    if (checked === undefined) {
      return `Unknown instance reference ${given.reference}. Known references: ${desk.tried.size === 0 ? "none" : [...desk.tried.keys()].join(", ")}.`;
    }
    base = checked;
  } else {
    if (given.answer !== undefined || given.files !== undefined) {
      const prepared = normalizeWitness(desk.request.contract, given.answer, given.files);
      if (!prepared.ok) return prepared.reason;
      witness = prepared.witness;
    }
    base = instanceOf("", given);
  }
  const content = contentOf(base);
  const before = desk.seen.get(content);
  if (before === "now") return "An instance proposed before was not taken again.";
  if (before === "earlier") return "An instance an earlier session wrote was not taken again.";
  const pending = desk.pending.get(content);
  const resolvedWitness = witness ?? pending?.witness;
  if (
    desk.request.requireWitness === true &&
    resolvedWitness === undefined &&
    desk.tried.get(content)?.best === undefined
  ) {
    return "Run a passing try_answer on this task before calling propose_tasks. You can also include an inline witness (answer/files) on the entry.";
  }
  if (pending === undefined && spent(desk)) {
    return "An instance was not taken: this session can propose no further task.";
  }
  if (stop.aborted) return "An instance was not taken: the session has ended.";
  desk.seen.set(content, "now");
  const taskId =
    pending?.id ??
    (() => {
      desk.proposed += 1;
      return `${desk.request.id}-${String(desk.proposed).padStart(3, "0")}`;
    })();
  desk.pending.set(content, { id: taskId, ...keyIfDefined("witness", resolvedWitness) });
  return { instance: { ...base, taskId }, ...keyIfDefined("witness", resolvedWitness) };
}

function proposeTool(desk: Desk): AgentTool {
  return tool(
    fromHome(desk.home, {
      name: "propose_tasks",
      description:
        "Put task instances to the host's gate, optionally carrying an inline witness (answer/files) to verify and propose in one call. The gate verifies package shape and any author witness under the task's final id. Of each it says held out, or refused with its reason. No solver is put to it there.",
      parameters: Type.Object({
        tasks: Type.Array(GIVEN, { minItems: 1 }),
      }),
      execute: async (args, _api, context) => {
        context.abortSignal?.throwIfAborted();
        const signal = desk.stop;
        if (supplied(desk)) throw new Error(SUPPLIED);
        if (spent(desk) && desk.pending.size === 0) {
          throw new Error("This session can propose no further task. Call finish.");
        }
        const instances = args.tasks.map((given) => takeProposed(desk, given, signal));
        const used = `${String(desk.proposed)} of ${plural(desk.request.limits.puts, "draft")} put to the gate in this session.`;
        const verifySignal =
          context.abortSignal === undefined ? signal : AbortSignal.any([signal, context.abortSignal]);
        const heldBefore = desk.held.length;
        const releasedFamilies = releasedFamiliesOf(read(desk.request.log, SKIP_NON_FAMILY));
        const evaluated = await desk.within(() =>
          pooled(
            instances,
            4,
            async (entry): Promise<EvaluatedDraft> =>
              isString(entry)
                ? { kind: "skip", line: entry }
                : evaluateDraft(desk, entry, { releasedFamilies, signal: verifySignal }),
          ),
        );
        const lines = commitEvaluatedBatch(desk, evaluated);
        if (desk.held.length > heldBefore) desk.refreshOpening();
        const said = `${lines.join("\n")}\n${used}`;
        if (!supplied(desk)) {
          const credits = desk.replaced > 0 ? `, ${plural(desk.replaced, "replacement credit")}` : "";
          const remaining = Math.max(0, desk.request.limits.puts - desk.proposed);
          const next =
            spent(desk) && desk.pending.size === 0
              ? "Draft limit reached for this session. Call finish."
              : `Target not yet met. (${String(desk.held.length)} held in this ask${credits}; ${plural(remaining, "proposal")} remaining.)`;
          return text(`${said}\n\n${next}`);
        }
        desk.wrapUp = WRAP_UP_TURNS;
        const hasCompared = lastReports(read(desk.request.log, CALL_KINDS)).length > 0;
        const done = hasCompared
          ? "Call retire_tasks to drop any remaining saturated or broken tasks, or call finish."
          : "Call finish.";
        return text(`${said}\n\nTarget met (${String(desk.held.length)} held out). ${done}`);
      },
    }),
  );
}

function retireTool(desk: Desk): AgentTool {
  return tool({
    name: "retire_tasks",
    description:
      "Retire held-out tasks that are broken, show wide reference replicate variance, or no longer leave useful headroom on validity or rubric scores so comparisons focus on harder, cleaner tasks. Retired tasks stay in the log for past comparisons; same-epoch retirements credit replacement room up to a full batch via propose_tasks.",
    parameters: Type.Object({
      tasks: Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        description: "Task ids to retire from the active held-out pool.",
      }),
      reason: Type.String({ minLength: 1, description: "Brief domain reason: broken, or no headroom." }),
    }),
    execute: async (args) => {
      const events = read(desk.request.log, CALL_KINDS);
      const sets = taskSets(events);
      const promotedAt = activePromotionAt(events);
      const sameEpoch = new Set(
        eventsOf(promotedAt === null ? events : events.slice(promotedAt), "task.proposed").flatMap(
          ({ event: { data } }) => (isString(data.version) ? [data.version] : []),
        ),
      );
      const running = comparisonsOf(events).filter(({ report }) => report === null);
      const drawn = new Set(running.flatMap(({ id }) => fixedIn(events, id)?.tasks ?? []));
      const byId = new Map(
        proposalsOf(events).flatMap(({ taskId, version }) =>
          taskId === null ? [] : [[taskId, version] as const],
        ),
      );
      const retired: string[] = [];
      const skipped: string[] = [];
      for (const taskId of new Set(args.tasks)) {
        const version = byId.get(taskId);
        if (version === undefined) {
          skipped.push(`${taskId}: unknown task`);
        } else if (drawn.has(version)) {
          skipped.push(`${taskId}: drawn into a comparison still running`);
        } else if (sets.states.get(version) === "held") {
          append(desk.request.log, "task.state", {
            version,
            state: "refused",
            by: "examiner",
            reason: args.reason,
          });
          const own = desk.held.includes(version);
          desk.held = desk.held.filter((kept) => kept !== version);
          const replacementCap = Math.min(
            desk.request.limits.puts,
            Math.max(desk.request.wanted, EXAMINE_BATCH),
          );
          if (!own && sameEpoch.has(version) && desk.request.wanted + desk.replaced < replacementCap) {
            desk.replaced += 1;
          }
          retired.push(taskId);
        } else {
          skipped.push(`${taskId}: not an active held-out task`);
        }
      }
      if (retired.length > 0) {
        if (!supplied(desk)) desk.wrapUp = null;
        desk.refreshOpening();
      }
      const remaining = poolOf(read(desk.request.log, CALL_KINDS)).frontier.length;
      return text(
        [
          retired.length === 0
            ? "Retired no tasks."
            : `Retired ${plural(retired.length, "task")}: ${retired.join(", ")}.`,
          ...skipped.map((line) => `Skipped ${line}.`),
          `${plural(remaining, "active frontier task")} remain.`,
        ].join("\n"),
      );
    },
  });
}

function isBetterMeasure(
  direction: "lower" | "higher" | undefined,
  measure: number | null,
  previous: number | null | undefined,
): boolean {
  if (previous === undefined || previous === null) return true;
  if (measure === null) return false;
  return direction === "lower" ? measure <= previous : measure >= previous;
}

function recordPassedTry(given: {
  readonly desk: Desk;
  readonly events: readonly LogEvent[];
  readonly instance: Task;
  readonly content: string;
  readonly verdict: VerifyResult;
  readonly witness: Witness;
}): void {
  const { desk, events, instance, content, verdict, witness } = given;
  const { log, contract } = desk.request;
  recordBestWitness(desk, content, instance, verdict, witness);
  const version = taskVersion(desk.request.pack(instance));
  const sets = taskSets(events);
  const inExam =
    sets.held.includes(version) || sets.released.includes(version) || sets.states.get(version) === "disputed";
  if (
    inExam &&
    (!poolOf(events).feasible.has(version) ||
      acceptedAnswers(events, version).length === 0 ||
      "objective" in measureOf(contract, verdict))
  ) {
    append(log, "task.feasible", {
      version,
      session: desk.request.id,
      ...feasibleOf(log, contract, verdict, witness.answer, witness.files),
    });
  }
}

function tryDiagnostics(files: readonly AnswerFile[] | undefined): string {
  if (files === undefined || files.length === 0) return "";
  const anomalies = files.flatMap((file) => {
    const issues = deliverableAnomalies(file);
    return issues.length === 0 ? [] : [`${file.path} (${issues.join(", ")})`];
  });
  return anomalies.length === 0 ? "" : `\nDeliverable anomalies: ${anomalies.join("; ")}.`;
}

function tryTool(desk: Desk, verify: Verifier): AgentTool {
  const { log, contract } = desk.request;
  return tool(
    fromHome(desk.home, {
      name: "try_answer",
      description:
        "Run the checks on a candidate instance with your answer, returning check verdicts and an instance reference for propose_tasks (you may call try_answer multiple times in one turn). A try enters no task in the exam; passing answers are kept for the Referee.",
      parameters: Type.Object({
        ...SPELLED,
        answer: Type.Optional(
          Type.Unknown({
            description: "Answer JSON (required only when the domain declares answer_format).",
          }),
        ),
        files: TEXT_FILES,
      }),
      execute: async (args, _api, context) => {
        const candidate = instanceOf("try", args);
        const prepared = normalizeWitness(contract, args.answer, args.files);
        const events = read(log, CALL_KINDS);
        const content = contentOf(candidate);
        const instance = heldAs(desk.request, events, candidate) ?? candidate;
        const refused = refusalOf(
          contract,
          desk.request.pack(instance),
          new Set(),
          releasedFamiliesOf(events),
        );
        const admission = refused === null ? "" : `The gate would refuse this instance: ${refused}\n`;
        if (context.abortSignal?.aborted === true) throw new Error("The session has ended.");
        if (!prepared.ok) {
          return text(`${admission}${prepared.reason}`);
        }
        const { witness } = prepared;
        const verifySignal =
          context.abortSignal === undefined ? desk.stop : AbortSignal.any([desk.stop, context.abortSignal]);
        const verdict = await desk.within(() =>
          verify(instance, witness.answer, verifySignal, witness.files),
        );
        const prior = desk.tried.get(content);
        desk.tried.set(content, { instance, ...keyIfDefined("best", prior?.best) });
        if (verdict.kind === "pass") {
          recordPassedTry({ desk, events, instance, content, verdict, witness });
        }
        const coverageNote = verdict.kind === "pass" ? tryDiagnostics(witness.files) : "";
        const { objective } = measureOf(contract, verdict);
        const itemScores = formatScores(scoresOf(verdict) ?? {}, (id, value) => `${id}=${measured(value)}`);
        const measure =
          isRecord(objective) && isNumber(objective.measure)
            ? ` By the objective it measures ${measured(objective.measure)}${itemScores === "" ? "" : ` (${itemScores})`}.`
            : "";
        return text(
          `${admission}${tried(verdict)}${measure}${coverageNote}\nInstance reference: ${content}.`,
        );
      },
    }),
  );
}

function admittedDrafts(events: readonly LogEvent[]): Task[] {
  const admissions = new Set(eventsOf(events, TASK_ADMISSION).map(({ event }) => event.data.version));
  return proposalsOf(events).flatMap(({ version, task }) =>
    task !== null && admissions.has(version) ? [task] : [],
  );
}

function syncExamHome(
  home: string | undefined,
  asked: Terms,
  events: readonly LogEvent[],
  state: {
    readonly history: ReturnType<typeof taskHistory>;
    readonly reviews: ReturnType<typeof reviewsOf>;
    readonly opening: string;
    readonly hostTasks: Set<string>;
  },
): void {
  if (home === undefined) return;
  replaceFile(join(home, "metrics.json"), `${capturedJsonStringify(state.history.metrics, null, 2)}\n`);
  replaceFile(join(home, "reviews.json"), `${capturedJsonStringify(state.reviews, null, 2)}\n`);
  replaceFile(join(home, "opening.md"), `${state.opening}\n`);
  const tasksDir = join(home, "tasks");
  let stat: ReturnType<typeof lstatSync> | null;
  try {
    stat = lstatSync(tasksDir);
  } catch {
    stat = null;
  }
  if (stat !== null && !stat.isDirectory()) rmSync(tasksDir, { force: true });
  mkdirSync(tasksDir, { recursive: true });
  const allTasks = new Map(
    [...asked.tasks, ...writtenTasks(events)].map((task) => [task.taskId, task] as const),
  );
  const current = new Set<string>();
  for (const { taskId, family, publicInput, hidden } of allTasks.values()) {
    if (!isSafePathSegment(taskId)) continue;
    const name = `${taskId}.json`;
    current.add(name);
    replaceFile(
      join(tasksDir, name),
      `${capturedJsonStringify({ taskId, family, publicInput, hidden }, null, 2)}\n`,
    );
  }
  for (const name of state.hostTasks) {
    if (!current.has(name)) rmSync(join(tasksDir, name), { force: true });
  }
  state.hostTasks.clear();
  for (const name of current) state.hostTasks.add(name);
}

export function writing(
  request: Terms,
  runtime: Pick<ExaminerRuntime, "pinned"> | undefined,
  { stop = new AbortController().signal, within = (work) => work(), home }: Lent = {},
) {
  const { verify } = request;
  const before = read(request.log, OPENING_KINDS);
  const hostTasks = new Set<string>();
  const openedOn = (asked: Terms, events: readonly LogEvent[], wakeAfter?: number) => {
    const known = new Set(asked.tasks.map(({ taskId }) => taskId));
    const tasks = [...asked.tasks, ...writtenTasks(events).filter(({ taskId }) => !known.has(taskId))];
    const reviews = reviewsOf(events);
    const history = taskHistory(events, tasks, undefined, wakeAfter, reviews);
    const opening = firstMessage(asked.contract, asked.checks, history, asked.limits, {
      brief: openingOf(events)?.prompt ?? null,
      budget: asked.budget,
    });
    syncExamHome(home, asked, events, { history, reviews, opening, hostTasks });
    return { opening, wake: history.wake ?? history, refused: history.refused };
  };
  let askSince: number | undefined;
  let told = openedOn(request, before).opening;
  const desk: Desk = {
    request,
    stop,
    within,
    home,
    proposed: 0,
    seen: new Map(admittedDrafts(before).map((task) => [contentOf(task), "earlier"] as const)),
    pending: new Map(),
    tried: new Map(),
    planted: new Set(),
    held: [],
    refused: [],
    replaced: 0,
    wrapUp: null,
    refreshOpening: () => {
      told = openedOn(desk.request, read(desk.request.log, OPENING_KINDS)).opening;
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
            const events = read(desk.request.log, OPENING_KINDS);
            const { opening, wake, refused } = openedOn(desk.request, events, askSince);
            told = opening;
            return [
              `Ask ${desk.request.id}: ${String(desk.held.length)} held out, ${String(desk.proposed)} of ${plural(desk.request.limits.puts, "draft")} put to the gate.`,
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
      const asked = desk.request;
      return {
        limits: {
          wallSeconds: asked.limits.wallSeconds,
          turns: asked.limits.turns,
          proposals: asked.limits.puts,
          tasks: asked.wanted,
        },
        checks: asked.checks.map(({ id }) => id),
        examples: asked.tasks.map(({ taskId }) => taskId),
        engines: (runtime?.pinned ?? []).map(({ name, sha256 }) => ({ name, sha256 })),
      };
    },
    tools: [proposeTool(desk), retireTool(desk), ...(verify === null ? [] : [tryTool(desk, verify)])],
    enters: "Nothing in your home enters the exam: a task enters it through propose_tasks alone",
    nudge: "Propose further tasks",
    finish: "End the session, with a sentence or two for the log on what you wrote.",
    done: (): "supplied" | null => (supplied(desk) && desk.wrapUp === 0 ? "supplied" : null),
    supplied: (): boolean => supplied(desk),
    onTurn: (): void => {
      if (desk.wrapUp !== null && supplied(desk)) desk.wrapUp = Math.max(0, desk.wrapUp - 1);
    },
    counted: () => ({ proposed: desk.proposed, held: desk.held, refused: desk.refused }),
    result: () => ({ puts: desk.proposed, held: desk.held, refused: desk.refused }),
    ask: (next: Terms) => {
      desk.pending.clear();
      Object.assign(desk, {
        request: next,
        proposed: 0,
        held: [],
        refused: [],
        replaced: 0,
        wrapUp: null,
      });
      const events = read(next.log, OPENING_KINDS);
      const since = events.findLastIndex(({ kind }) => kind === "exam.started");
      askSince = since;
      const { opening, wake } = openedOn(next, events, since);
      told = opening;
      return wakeMessage(wake, next.limits);
    },
  };
}
