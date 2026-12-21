import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { AgentTool } from "../agent/session.ts";
import { openingOf } from "../campaign/opening.ts";
import { probeWitnessFiles } from "../kernel/acceptance.ts";
import { type AnswerFile, keepAnswerFiles } from "../kernel/answer-files.ts";
import { type Contract, isWorkspaceContract } from "../kernel/contract.ts";
import { deliverableAnomalies } from "../kernel/extract.ts";
import { contentOf, hasAcceptedAnswer, proposalsOf, writtenTasks } from "../kernel/solves.ts";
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
import {
  canonicalFamily,
  pendingDecision,
  poolOf,
  releasedFamiliesOf,
  requireBetweenDraws,
} from "../kernel/reports.ts";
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
import { isNumber, isRecord, isString, type JsonObject, type JsonValue } from "../meta/json-shape.ts";
import { keyIfDefined, keysIf } from "../meta/optional-key.ts";
import { pooled } from "../meta/pool.ts";
import { errorMessage } from "../meta/process.ts";
import { hashJsonValue } from "../meta/stable-json.ts";
import { text, tool } from "../tools/answer.ts";
import {
  CHECKER_EXTENSION,
  normalizeWitness,
  TEXT_FILES,
  type Witness,
  witnessFingerprints,
} from "./draft.ts";
import { type CheckRow, firstMessage, type SolveBudget, systemPrompt, wakeMessage } from "./prompt.ts";
import { measured, reviewsOf, taskHistory } from "./record.ts";
import { type ExaminerRuntime, fromHome, syncExamHome } from "./shell.ts";

const OPENING_KINDS: ReadonlySet<EventKind> = new Set(
  [...CALL_KINDS].filter((kind) => kind !== "solve.call"),
);

function readExaminerEvents(log: string, skip: ReadonlySet<EventKind>): LogEvent[] {
  const events = readCompact(log, skip);
  const full = new Map<number, LogEvent>();
  eachEvent(
    log,
    (event, index) => {
      full.set(index, event);
    },
    (kind) => kind !== "task.proposed" && kind !== "task.feasible",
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
  readonly admitChecker?: (
    source: string | Static<typeof CHECKER_EXTENSION>,
    signal: AbortSignal,
  ) => Promise<string>;
  readonly pack: (task: Task) => TaskPackage;
  readonly budget: SolveBudget | null;
  readonly verify: Verifier | null;
  readonly requireWitness?: boolean | undefined;
}

type TriedTask = { readonly instance: Task; readonly best?: Witness & { readonly measure: number | null } };

interface Desk {
  request: Terms;
  readonly stop: AbortSignal;
  readonly within: <T>(work: () => Promise<T>) => Promise<T>;
  proposed: number;
  issued: number;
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

const trialKey = (task: Omit<Task, "taskId">, content = contentOf(task)) =>
  task.checker === undefined ? content : hashJsonValue([content, task.checker]);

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

const combinedSignal = (stop: AbortSignal, inner?: AbortSignal) =>
  inner === undefined ? stop : AbortSignal.any([stop, inner]);

const releasedFamilyFault = (family: string, released: ReadonlySet<string>): string | null => {
  const key = canonicalFamily(family);
  return key !== "" && released.has(key)
    ? `family "${family}" was already released for practice; held-out tasks must use a new family`
    : null;
};

function refusalOf(
  contract: Contract,
  task: TaskPackage,
  planted: ReadonlySet<string>,
  releasedFamilies: ReadonlySet<string>,
): string | null {
  const released = releasedFamilyFault(task.family, releasedFamilies);
  if (released !== null) return released;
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

function recordBestWitness(
  desk: Desk,
  content: string,
  instance: Task,
  verdict: VerifyResult,
  witness: Witness,
): void {
  const [measure, previous] = [objectiveOf(verdict), desk.tried.get(content)?.best];
  const prev = previous?.measure;
  const better =
    prev == null ||
    (measure !== null &&
      (desk.request.contract.objective?.direction === "lower" ? measure <= prev : measure >= prev));
  desk.tried.set(content, { instance, ...keyIfDefined("best", better ? { ...witness, measure } : previous) });
  for (const digest of witnessFingerprints(desk.request.contract, witness)) desk.planted.add(digest);
}

async function evaluateDraft(
  desk: Desk,
  entry: { readonly instance: Task; readonly witness?: Witness },
  releasedFamilies: ReadonlySet<string>,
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
  const reason = refusalOf(request.contract, packed, desk.planted, releasedFamilies);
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
    return refused(`author witness failed under ${instance.taskId}: ${tried(verdict)}`);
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
      instance: { taskId, family, publicInput, hidden, checker },
    } = raw;
    append(log, "task.proposed", {
      version,
      taskId,
      session,
      ...keyIfDefined("checker", checker),
      task: { taskId, family, publicInput, hidden },
    });
    if (reason !== null) {
      append(log, TASK_ADMISSION, { version, gate: 1, outcome: "refused", reason });
      append(log, "task.state", { version, state: "refused", session });
      desk.refused.push(version);
      return `${taskId}: refused: ${reason}`;
    }
    if (raw.verified !== undefined) {
      const { verdict, witness } = raw.verified;
      recordBestWitness(desk, trialKey(raw.instance, raw.content), raw.instance, verdict, witness);
      append(log, "task.feasible", {
        version,
        session,
        ...feasibleOf(log, contract, verdict, witness.answer, witness.files),
      });
    }
    append(log, TASK_ADMISSION, { version, gate: 1, outcome: "passed" });
    desk.held.push(version);
    const notes = raw.verified?.notes ?? [];
    return notes.length === 0 ? `${taskId}: held out.` : `${taskId}: held out.\n${notes.join("\n")}`;
  });
}

const spent = (desk: Desk): boolean => desk.proposed >= desk.request.limits.puts;

function prepareInline(
  desk: Desk,
  given: Exclude<Static<typeof GIVEN>, { readonly reference: string }>,
  checker?: string,
): string | { readonly base: Omit<Task, "taskId">; readonly content: string; readonly witness?: Witness } {
  let witness: Witness | undefined;
  if (given.answer !== undefined || given.files !== undefined) {
    const prepared = normalizeWitness(desk.request.contract, given.answer, given.files);
    if (!prepared.ok) return prepared.reason;
    witness = prepared.witness;
  }
  const base = instanceOf("", given, checker);
  return { base, content: contentOf(base), ...keyIfDefined("witness", witness) };
}

function takeProposed(
  desk: Desk,
  given: Static<typeof GIVEN>,
  ctx: {
    readonly stop: AbortSignal;
    readonly releasedInputs: ReadonlySet<string>;
    readonly checker?: string | undefined;
  },
): string | { readonly instance: Task; readonly witness?: Witness } {
  let base: Omit<Task, "taskId">;
  let content: string;
  let witness: Witness | undefined;
  if ("reference" in given) {
    const checked = desk.tried.get(given.reference)?.instance;
    if (checked === undefined)
      return `Unknown instance reference ${given.reference}. Known references: ${desk.tried.size === 0 ? "none" : [...desk.tried.keys()].join(", ")}.`;
    if (ctx.checker !== undefined && checked.checker !== ctx.checker)
      return "The reference uses another checker.";
    base = checked;
    content = contentOf(base);
  } else {
    const checked = prepareInline(desk, given, ctx.checker);
    if (isString(checked)) return checked;
    ({ base, content, witness } = checked);
  }
  if (ctx.releasedInputs.size > 0 && ctx.releasedInputs.has(publicInputIdentity(base.publicInput)))
    return "These inputs were released for practice.";
  const before = desk.seen.get(content);
  if (before !== undefined)
    return `An instance ${before === "now" ? "proposed before" : "an earlier session wrote"} was not taken again.`;
  const pending = desk.pending.get(content);
  const resolvedWitness = witness ?? (pending?.checker === base.checker ? pending?.witness : undefined);
  const activeWitness = resolvedWitness ?? desk.tried.get(trialKey(base, content))?.best;
  if ((desk.request.requireWitness === true || base.checker !== undefined) && activeWitness === undefined)
    return "Run a passing try_answer on this task before calling update_taskset. You can also include an inline witness (answer/files) on the entry.";
  if (pending === undefined && spent(desk))
    return "An instance was not taken: this session can propose no further task.";
  if (ctx.stop.aborted) return "An instance was not taken: the session has ended.";
  desk.seen.set(content, "now");
  if (!pending) [desk.proposed, desk.issued] = [desk.proposed + 1, desk.issued + 1];
  const taskId = pending?.id ?? `${desk.request.id}-${String(desk.issued).padStart(3, "0")}`;
  desk.pending.set(content, {
    id: taskId,
    ...keyIfDefined("checker", base.checker),
    ...keyIfDefined("witness", resolvedWitness),
  });
  return { instance: { ...base, taskId }, ...keyIfDefined("witness", activeWitness) };
}

function chooseTasks(
  events: readonly LogEvent[],
  known: readonly Task[],
  remove: readonly string[],
  practice: readonly string[],
) {
  requireBetweenDraws(events);
  const { held, states } = taskSets(events);
  const [eligible, proposals] = [new Set(held), proposalsOf(events)];
  const rows = proposals.filter((t) => eligible.has(t.version));
  const byId = Map.groupBy(rows, (t) => t.taskId);
  const select = (ids: readonly string[]) =>
    ids.map((id) => {
      const found = byId.get(id) ?? [];
      if (found.length === 1 && found[0] !== undefined) return found[0];
      const matches = proposals.filter((t) => t.taskId === id);
      const state = matches.length === 1 && matches[0] !== undefined ? states.get(matches[0].version) : null;
      throw new Error(
        `${id} is ${state ?? "unknown or ambiguous"}. Choose a unique held task ID from metrics.json.`,
      );
    });
  const [removed, selected] = [select(remove), select(practice)];
  const families = new Set(selected.map((t) => canonicalFamily(t.family ?? "")).filter(Boolean));
  const released = rows.filter(
    (t) => selected.includes(t) || (t.family !== null && families.has(canonicalFamily(t.family))),
  );
  if (removed.some((t) => released.includes(t)))
    throw new Error("A task cannot be discarded and released with its family together.");
  const exposed = new Set([
    ...eventsOf(events, "task.state").flatMap(({ event }) => releasedVersions(event.data)),
    ...released.map((row) => row.version),
  ]);
  const inputOf = (row: (typeof proposals)[number]) => {
    const task = row.task ?? known.find((t) => t.taskId === row.taskId);
    if (!task) throw new Error(`Cannot check public inputs for ${row.version}.`);
    return publicInputIdentity(task.publicInput);
  };
  const releasedFamilies = new Set(
    [...releasedFamiliesOf(events, new Map(proposals.map((t) => [t.version, t.family]))), ...families].map(
      canonicalFamily,
    ),
  );
  const releasedInputs = new Set(proposals.filter((t) => exposed.has(t.version)).map(inputOf));
  if (released.length > 0) {
    const dup = rows.find(
      (row) => !exposed.has(row.version) && !removed.includes(row) && releasedInputs.has(inputOf(row)),
    );
    if (dup !== undefined)
      throw new Error(
        `${dup.taskId ?? dup.version} has the same public input. Remove or release it in this call.`,
      );
  }
  return { removed, released, releasedFamilies, releasedInputs };
}

function validateExtensionAdds(
  desk: Desk,
  add: readonly Static<typeof GIVEN>[],
  releasedFamilies: ReadonlySet<string>,
  releasedInputs: ReadonlySet<string>,
): void {
  const batchSeen = new Set<string>();
  const invalid = add.flatMap((given) => {
    if ("reference" in given)
      return ["New checker extensions require inline tasks with inline witnesses, not references."];
    const checked = prepareInline(desk, given);
    if (isString(checked)) return [checked];
    const { base, content, witness } = checked;
    if (releasedInputs.size > 0 && releasedInputs.has(publicInputIdentity(base.publicInput)))
      return ["These inputs were released for practice."];
    const pending = desk.pending.get(content);
    const hasPrior =
      (pending?.checker !== undefined && pending.witness !== undefined) ||
      [...desk.tried.values()].some(
        (e) => e.instance.checker !== undefined && contentOf(e.instance) === content && e.best !== undefined,
      );
    if (witness === undefined && !hasPrior)
      return ["New checker extensions require an inline witness (answer/files) on every added task."];
    const famFault = releasedFamilyFault(base.family, releasedFamilies);
    if (famFault !== null) return [famFault];
    if (desk.seen.has(content) || batchSeen.has(content))
      return ["An instance proposed before was not taken again."];
    batchSeen.add(content);
    return [];
  });
  if (invalid.length > 0) throw new Error(invalid.join("\n"));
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
        const signal = combinedSignal(desk.stop, context.abortSignal);
        signal.throwIfAborted();
        const { log, id: session, admitChecker } = desk.request;
        const events = readExaminerEvents(log, OPENING_KINDS);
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
          if (!isString(checker)) validateExtensionAdds(desk, add, releasedFamilies, releasedInputs);
          selected = await desk.within(() => admitChecker(checker, signal));
        }
        const priorPending = new Set(desk.pending.keys());
        const instances = add.map((given) =>
          takeProposed(desk, given, { stop: signal, releasedInputs, checker: selected }),
        );
        let evaluated: EvaluatedDraft[];
        try {
          evaluated = await desk.within(() =>
            pooled(
              instances,
              4,
              async (entry): Promise<EvaluatedDraft> =>
                isString(entry)
                  ? { kind: "skip", line: entry }
                  : evaluateDraft(desk, entry, releasedFamilies, signal),
            ),
          );
          signal.throwIfAborted();
          if (extensions) requireBetweenDraws(readCompact(log, TRACE_KINDS));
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
          `${String(desk.proposed)} proposed in this session (room for ${String(Math.max(0, desk.request.limits.puts - desk.proposed))} more).`,
          health,
        );
        if (spent(desk) && desk.pending.size === 0)
          lines.push("Draft limit reached. You can still remove tasks or release practice.");
        return text(lines.filter(Boolean).join("\n"));
      },
    }),
  );
}

const tryDiagnostics = (files: readonly AnswerFile[] | undefined): string => {
  const anomalies = (files ?? []).flatMap((f) => {
    const issues = deliverableAnomalies(f);
    return issues.length === 0 ? [] : [`${f.path} (${issues.join(", ")})`];
  });
  return anomalies.length === 0 ? "" : `\nDeliverable anomalies: ${anomalies.join("; ")}.`;
};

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
          : {
              checker: Type.Optional(
                Type.String({
                  minLength: 1,
                  description: "Already-admitted checker digest (submit new evaluators via update_taskset).",
                }),
              ),
            }),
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
        const events = readExaminerEvents(log, CALL_KINDS);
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
        if (!prepared.ok) return text(`${admission()}${prepared.reason}`);
        const { witness } = prepared;
        const verdict = await desk.within(() =>
          verify(instance, witness.answer, combinedSignal(desk.stop, context.abortSignal), witness.files),
        );
        let coverageNote = "";
        if (verdict.kind === "pass") {
          recordBestWitness(desk, content, instance, verdict, witness);
          const version = taskVersion(desk.request.pack(instance));
          const sets = taskSets(events);
          const inExam =
            sets.held.includes(version) ||
            sets.released.includes(version) ||
            sets.states.get(version) === "disputed";
          if (
            inExam &&
            (!poolOf(events).feasible.has(version) ||
              "objective" in measureOf(contract, verdict) ||
              !hasAcceptedAnswer(events, version, log))
          ) {
            append(log, "task.feasible", {
              version,
              session: desk.request.id,
              ...feasibleOf(log, contract, verdict, witness.answer, witness.files),
            });
          }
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
  const before = readExaminerEvents(request.log, OPENING_KINDS);
  const hostTasks = new Set<string>();
  const openedOn = (asked: Terms, events: readonly LogEvent[], wakeAfter?: number) => {
    const known = new Set(asked.tasks.map(({ taskId }) => taskId));
    const tasks = [...asked.tasks, ...writtenTasks(events).filter(({ taskId }) => !known.has(taskId))];
    const reviews = reviewsOf(events);
    const history = taskHistory(events, tasks, undefined, { wakeAfter, reviews });
    const opening = firstMessage(asked.contract, asked.checks, history, asked.limits, {
      brief: openingOf(events)?.prompt ?? null,
      budget: asked.budget,
    });
    syncExamHome(home, tasks, { metrics: history.metrics, reviews, opening, hostTasks });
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
    tried: new Map(),
    planted: new Set(),
    held: [],
    refused: [],
    refreshOpening: () => {
      const state = openedOn(desk.request, readExaminerEvents(desk.request.log, OPENING_KINDS));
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
            const events = readExaminerEvents(desk.request.log, OPENING_KINDS);
            const { opening, wake, refused } = openedOn(desk.request, events, askSince);
            told = opening;
            return [
              `Ask ${desk.request.id}: ${String(desk.held.length)} held out, ${String(desk.proposed)} proposed (room for ${String(Math.max(0, desk.request.limits.puts - desk.proposed))} more).`,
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
        engines: (runtime?.pinned ?? []).map(({ name, sha256: digest }) => ({ name, sha256: digest })),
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
      Object.assign(desk, { request: next, proposed: 0, issued: 0, held: [], refused: [] });
      const events = readExaminerEvents(next.log, OPENING_KINDS);
      if (pendingDecision(events) !== null) desk.tried.clear();
      const since = eventsOf(events, "exam.started").at(-1)?.index ?? -1;
      askSince = since;
      const { opening, wake } = openedOn(next, events, since);
      told = opening;
      return wakeMessage(wake, next.limits);
    },
  };
}
