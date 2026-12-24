import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { AgentTool } from "../agent/session.ts";
import { openingOf } from "../campaign/opening.ts";
import { type AnswerFile, keepAnswerFiles, textFiles } from "../kernel/answer-files.ts";
import { answerFormatFault, type Contract, isWorkspaceContract } from "../kernel/contract.ts";
import { deliverableAnomalies } from "../kernel/extract.ts";
import { acceptedAnswers, contentOf, proposalsOf, writtenTasks } from "../kernel/history.ts";
import { append, CALL_KINDS, type EventKind, eventsOf, type LogEvent, read } from "../kernel/log.ts";
import { pendingDecision, poolOf, releasedFamiliesOf, requireBetweenDraws } from "../kernel/reports.ts";
import {
  packageGate as checkPackage,
  releasedVersions,
  type TaskPackage,
  taskSets,
  taskVersion,
} from "../kernel/task.ts";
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
import { CHECKER_EXTENSION, type CheckerExtension, TEXT_FILES } from "./draft.ts";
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
  readonly admitChecker?: (source: string | CheckerExtension, signal: AbortSignal) => Promise<string>;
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
  readonly pending: Map<
    string,
    { readonly id: string; readonly checker?: string; readonly witness?: Witness }
  >;
  readonly tried: Map<string, TriedTask>;
  readonly planted: Set<string>;
  held: string[];
  refused: string[];
  readonly refreshOpening: () => string;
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
const INSTANCE = Type.Object({ ...SPELLED, ...INLINE_WITNESS });
const GIVEN = Type.Union([INSTANCE, Type.Object({ reference: NAMED })], {
  description:
    "An instance in the shape of the existing tasks (optionally with inline witness answer/files), or its checked reference.",
});
const PLANTED =
  "it carries, whole, an answer that passed try_answer. Remove complete answer files or values from public input and hidden fields. Supply them separately as the witness.";
const PLANTED_TEXT_MIN_BYTES = 64;

function carries(value: JsonValue, planted: ReadonlySet<string>): boolean {
  if (planted.has(hashJsonValue(value))) return true;
  const inner = Array.isArray(value) ? value : isRecord(value) ? Object.values(value) : [];
  return inner.some((each) => carries(each, planted));
}

function instanceOf(taskId: string, given: Static<typeof INSTANCE>, checker?: string): Task {
  return {
    taskId,
    ...keyIfDefined("checker", checker),
    family: given.family,
    // SAFETY: update_taskset arguments are JSON values parsed by the provider runtime.
    publicInput: given.public_input as JsonValue,
    // SAFETY: update_taskset hidden field is a JSON value parsed by the provider runtime.
    hidden: decodedJsonText((given.hidden ?? null) as JsonValue),
  };
}

const trialKey = (task: Omit<Task, "taskId">) =>
  task.checker === undefined ? contentOf(task) : hashJsonValue([contentOf(task), task.checker]);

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
  const previous = desk.tried.get(content)?.best;
  const best = isBetterMeasure(desk.request.contract.objective?.direction, measure, previous?.measure)
    ? { ...witness, measure }
    : previous;
  desk.tried.set(content, { instance, ...keyIfDefined("best", best) });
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
  const witness = entry.witness ?? desk.tried.get(trialKey(instance))?.best;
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
      line: `${instance.taskId}: verifier unavailable (${verdict.reason}); retry update_taskset to reuse ${instance.taskId}.`,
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
    append(log, "task.proposed", {
      version,
      taskId,
      session,
      ...keyIfDefined("checker", entry.instance.checker),
      task: { taskId, family, publicInput, hidden },
    });
    if (entry.kind === "refused") {
      append(log, TASK_ADMISSION, { version, gate: 1, outcome: "refused", reason: entry.reason });
      append(log, "task.state", { version, state: "refused", session });
      desk.refused.push(version);
      return `${taskId}: refused: ${entry.reason}`;
    }
    if (entry.verified !== undefined) {
      const { verdict, witness } = entry.verified;
      recordBestWitness(desk, trialKey(entry.instance), entry.instance, verdict, witness);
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

const spent = (desk: Desk): boolean => desk.proposed >= desk.request.limits.puts;

function takeProposed(
  desk: Desk,
  given: Static<typeof GIVEN>,
  stop: AbortSignal,
  releasedInputs: ReadonlySet<string>,
  checker?: string,
): string | { readonly instance: Task; readonly witness?: Witness } {
  let base: Omit<Task, "taskId">;
  let witness: Witness | undefined;
  if ("reference" in given) {
    const checked = desk.tried.get(given.reference)?.instance;
    if (checked === undefined) {
      return `Unknown instance reference ${given.reference}. Known references: ${desk.tried.size === 0 ? "none" : [...desk.tried.keys()].join(", ")}.`;
    }
    if (checker !== undefined && checked.checker !== checker) return "The reference uses another checker.";
    base = checked;
  } else {
    if (given.answer !== undefined || given.files !== undefined) {
      const prepared = normalizeWitness(desk.request.contract, given.answer, given.files);
      if (!prepared.ok) return prepared.reason;
      witness = prepared.witness;
    }
    base = instanceOf("", given, checker);
  }
  if (releasedInputs.size > 0 && releasedInputs.has(hashJsonValue(base.publicInput)))
    return "These inputs were released for practice.";
  const content = contentOf(base);
  const before = desk.seen.get(content);
  if (before === "now") return "An instance proposed before was not taken again.";
  if (before === "earlier") return "An instance an earlier session wrote was not taken again.";
  const pending = desk.pending.get(content);
  const resolvedWitness = witness ?? (pending?.checker === base.checker ? pending?.witness : undefined);
  if (
    (desk.request.requireWitness === true || base.checker !== undefined) &&
    resolvedWitness === undefined &&
    desk.tried.get(trialKey(base))?.best === undefined
  ) {
    return "Run a passing try_answer on this task before calling update_taskset. You can also include an inline witness (answer/files) on the entry.";
  }
  if (pending === undefined && spent(desk)) {
    return "An instance was not taken: this session can propose no further task.";
  }
  if (stop.aborted) return "An instance was not taken: the session has ended.";
  desk.seen.set(content, "now");
  if (!pending) desk.proposed += 1;
  const taskId = pending?.id ?? `${desk.request.id}-${String(desk.proposed).padStart(3, "0")}`;
  desk.pending.set(content, {
    id: taskId,
    ...keyIfDefined("checker", base.checker),
    ...keyIfDefined("witness", resolvedWitness),
  });
  return { instance: { ...base, taskId }, ...keyIfDefined("witness", resolvedWitness) };
}

function chooseTasks(
  events: readonly LogEvent[],
  known: readonly Task[],
  remove: readonly string[],
  practice: readonly string[],
) {
  requireBetweenDraws(events);
  const { held, states } = taskSets(events);
  const eligible = new Set(held);
  const proposals = proposalsOf(events);
  const rows = proposals.filter((t) => eligible.has(t.version));
  const byId = Map.groupBy(rows, (t) => t.taskId);
  const select = (ids: readonly string[]) =>
    ids.map((id) => {
      const found = byId.get(id) ?? [];
      if (found.length !== 1 || !found[0]) {
        const matches = proposals.filter((t) => t.taskId === id);
        const state = matches.length === 1 && matches[0] ? states.get(matches[0].version) : null;
        throw new Error(
          `${id} is ${state ?? "unknown or ambiguous"}. Choose a unique held task ID from metrics.json.`,
        );
      }
      return found[0];
    });
  const removed = select(remove);
  const selected = select(practice);
  const families = new Set(
    selected
      .map((t) => t.family)
      .filter(isString)
      .filter(Boolean),
  );
  const released = rows.filter((t) => selected.includes(t) || (t.family !== null && families.has(t.family)));
  if (removed.some((t) => released.includes(t)))
    throw new Error("A task cannot be discarded and released with its family together.");
  const exposed = new Set(
    eventsOf(events, "task.state").flatMap(({ event }) => releasedVersions(event.data)),
  );
  for (const row of released) exposed.add(row.version);
  const inputOf = (row: (typeof proposals)[number]) => {
    const task = row.task ?? known.find((t) => t.taskId === row.taskId);
    if (!task) throw new Error(`Cannot check public inputs for ${row.version}.`);
    return hashJsonValue(task.publicInput);
  };
  const releasedInputs = new Set(proposals.filter((t) => exposed.has(t.version)).map(inputOf));
  if (released.length > 0) {
    for (const row of rows) {
      if (!exposed.has(row.version) && !removed.includes(row) && releasedInputs.has(inputOf(row)))
        throw new Error(
          `${row.taskId ?? row.version} has the same public input. Remove or release it in this call.`,
        );
    }
  }
  const releasedFamilies = releasedFamiliesOf(events, new Map(proposals.map((t) => [t.version, t.family])));
  for (const family of families) releasedFamilies.add(family);
  return { removed, released, releasedFamilies, releasedInputs };
}

function updateTaskset(desk: Desk): AgentTool {
  const extensions = desk.request.admitChecker !== undefined;
  const selector = Type.Union([Type.String({ minLength: 1 }), CHECKER_EXTENSION]);
  const hint = extensions
    ? " Optional checker selects an admitted digest for the batch or supplies an evaluator in the original language with audit-only examples and controls. The frozen rules and tools apply. New code needs acceptance and audit."
    : "";
  const ids = Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, uniqueItems: true }));
  return tool(
    fromHome(desk.home, {
      name: "update_taskset",
      description: `Edit the exam in one call. add accepts new tasks with inline witnesses or try_answer references. remove takes task IDs to discard privately. practice takes task IDs and publishes their whole families, public inputs only. Omitted tasks stay. Accepted additions stand. If any addition fails, existing tasks stay private and unchanged. Read metrics.json for IDs and reference outcomes. Admission runs no Solver.${hint}`,
      parameters: Type.Object(
        {
          add: Type.Optional(Type.Array(GIVEN, { minItems: 1 })),
          remove: ids,
          practice: ids,
          ...(extensions ? { checker: Type.Optional(selector) } : {}),
        },
        { minProperties: 1, additionalProperties: false },
      ),
      execute: async ({ add = [], remove = [], practice = [], checker }, _api, context) => {
        const signal =
          context.abortSignal === undefined ? desk.stop : AbortSignal.any([desk.stop, context.abortSignal]);
        signal.throwIfAborted();
        const { log, id: session, admitChecker } = desk.request;
        const events = read(log, OPENING_KINDS);
        const { removed, released, releasedFamilies, releasedInputs } = chooseTasks(
          events,
          desk.request.tasks,
          remove,
          practice,
        );
        if (add.length > 0 && spent(desk) && desk.pending.size === 0)
          throw new Error("This session can propose no further task. Call finish.");
        let selected: string | undefined;
        if (checker !== undefined) {
          if (!admitChecker || add.length === 0 || !Check(selector, checker))
            throw new Error("Supply a checker only with new tasks on an enabled exam.");
          selected = await desk.within(() => admitChecker(checker, signal));
        }
        const instances = add.map((given) => takeProposed(desk, given, signal, releasedInputs, selected));
        const evaluated = await desk.within(() =>
          pooled(
            instances,
            4,
            async (entry): Promise<EvaluatedDraft> =>
              isString(entry)
                ? { kind: "skip", line: entry }
                : evaluateDraft(desk, entry, { releasedFamilies, signal }),
          ),
        );
        signal.throwIfAborted();
        if (extensions) requireBetweenDraws(read(log, OPENING_KINDS));
        const before = desk.held.length;
        const lines = commitEvaluatedBatch(desk, evaluated);
        if (selected !== undefined) lines.unshift(`Checker: ${selected}`);
        const complete = desk.held.length === before + add.length;
        if (!complete && removed.length + released.length > 0)
          lines.push("Existing tasks unchanged because some additions failed.");
        for (const [state, tasks] of [
          ["refused", removed],
          ["released", released],
        ] as const) {
          if (!complete || tasks.length === 0) continue;
          const versions = tasks.map((row) => row.version);
          append(log, "task.state", { versions, state, session });
          desk.held = desk.held.filter((version) => !versions.includes(version));
          lines.push(
            `${state === "refused" ? "Discarded" : "Released for practice"} ${tasks.map((t) => t.taskId).join(", ")}.`,
          );
        }
        const health = desk.refreshOpening();
        lines.push(
          `${String(desk.proposed)} of ${plural(desk.request.limits.puts, "draft")} put to the gate in this session.`,
          health,
        );
        if (spent(desk) && desk.pending.size === 0)
          lines.push("Draft limit reached. You can still remove tasks or release practice.");
        return text(lines.filter(Boolean).join("\n"));
      },
    }),
  );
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
  const anomalies = (files ?? []).flatMap((file) => {
    const issues = deliverableAnomalies(file);
    return issues.length === 0 ? [] : [`${file.path} (${issues.join(", ")})`];
  });
  return anomalies.length === 0 ? "" : `\nDeliverable anomalies: ${anomalies.join("; ")}.`;
}

function tryTool(desk: Desk): AgentTool {
  return tool(
    fromHome(desk.home, {
      name: "try_answer",
      description:
        "Run the checks on a candidate instance with your answer, returning check verdicts and an instance reference for update_taskset (you may call try_answer multiple times in one turn). A try enters no task in the exam; passing answers are kept for the Referee.",
      parameters: Type.Object({
        ...SPELLED,
        ...(desk.request.admitChecker === undefined
          ? {}
          : { checker: Type.Optional(Type.String({ minLength: 1 })) }),
        answer: Type.Optional(
          Type.Unknown({
            description: "Answer JSON (required only when the domain declares answer_format).",
          }),
        ),
        files: TEXT_FILES,
      }),
      execute: async (args, _api, context) => {
        const { verify, contract, log, admitChecker, tasks } = desk.request;
        if (!verify) throw new Error("No verifier for this exam.");
        if (args.checker !== undefined && (!admitChecker || !isString(args.checker)))
          throw new Error("Select an admitted checker.");
        const candidate = instanceOf("try", args, args.checker);
        const prepared = normalizeWitness(contract, args.answer, args.files);
        const events = read(log, CALL_KINDS);
        const content = trialKey(candidate);
        const matches = (task: Task) => trialKey(task) === content;
        const instance = writtenTasks(events).find(matches) ?? tasks.find(matches) ?? candidate;
        const admission = () => {
          const refused = refusalOf(
            contract,
            desk.request.pack(instance),
            desk.planted,
            releasedFamiliesOf(events),
          );
          return refused === null ? "" : `The gate would refuse this instance: ${refused}\n`;
        };
        if (context.abortSignal?.aborted === true) throw new Error("The session has ended.");
        if (!prepared.ok) {
          return text(`${admission()}${prepared.reason}`);
        }
        const { witness } = prepared;
        const verifySignal =
          context.abortSignal === undefined ? desk.stop : AbortSignal.any([desk.stop, context.abortSignal]);
        const verdict = await desk.within(() =>
          verify(instance, witness.answer, verifySignal, witness.files),
        );
        let coverageNote = "";
        if (verdict.kind === "pass") {
          recordPassedTry({ desk, events, instance, content, verdict, witness });
          coverageNote = tryDiagnostics(witness.files);
        } else desk.tried.set(content, { ...desk.tried.get(content), instance });
        const { objective } = measureOf(contract, verdict);
        const itemScores = formatScores(scoresOf(verdict) ?? {}, (id, value) => `${id}=${measured(value)}`);
        const measure =
          isRecord(objective) && isNumber(objective.measure)
            ? ` By the objective it measures ${measured(objective.measure)}${itemScores === "" ? "" : ` (${itemScores})`}.`
            : "";
        return text(
          `${admission()}${tried(verdict)}${measure}${coverageNote}\nInstance reference: ${content}.`,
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
  tasks: readonly Task[],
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
  const stat = lstatSync(tasksDir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) rmSync(tasksDir, { force: true });
  mkdirSync(tasksDir, { recursive: true });
  const current = new Set<string>();
  for (const { taskId, family, publicInput, hidden, checker } of tasks) {
    if (!isSafePathSegment(taskId)) continue;
    const name = `${taskId}.json`;
    current.add(name);
    replaceFile(
      join(tasksDir, name),
      `${capturedJsonStringify({ taskId, family, publicInput, hidden, checker }, null, 2)}\n`,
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
    syncExamHome(home, tasks, { history, reviews, opening, hostTasks });
    return { opening, health: history.health, wake: history.wake ?? history, refused: history.refused };
  };
  let askSince: number | undefined;
  let told = openedOn(request, before).opening;
  const desk: Desk = {
    request,
    stop,
    within,
    home,
    proposed: 0,
    seen: new Map(
      [...request.tasks, ...admittedDrafts(before)].map((task) => [contentOf(task), "earlier"] as const),
    ),
    pending: new Map(),
    tried: new Map(),
    planted: new Set(),
    held: [],
    refused: [],
    refreshOpening: () => {
      const state = openedOn(desk.request, read(desk.request.log, OPENING_KINDS));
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
    tools: [updateTaskset(desk), ...(request.verify === null ? [] : [tryTool(desk)])],
    enters: "Nothing in your home enters the exam: a task enters it through update_taskset alone",
    nudge: "Propose further tasks",
    finish:
      "Finish when further tasks would add little. In the private note to the operator, give the task ID and reproduction for any defect in admitted work.",
    done: () => null,
    supplied: () => desk.request.wanted > 0 && desk.held.length >= desk.request.wanted,
    counted: () => ({ proposed: desk.proposed, held: desk.held, refused: desk.refused }),
    result: () => ({ puts: desk.proposed, held: desk.held, refused: desk.refused }),
    ask: (next: Terms) => {
      desk.pending.clear();
      Object.assign(desk, { request: next, proposed: 0, held: [], refused: [] });
      const events = read(next.log, OPENING_KINDS);
      if (pendingDecision(events) !== null) desk.tried.clear();
      const since = events.findLastIndex(({ kind }) => kind === "exam.started");
      askSince = since;
      const { opening, wake } = openedOn(next, events, since);
      told = opening;
      return wakeMessage(wake, next.limits);
    },
  };
}
