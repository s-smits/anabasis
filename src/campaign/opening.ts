import type { CheckerExtension, Draft } from "../examiner/draft.ts";
import { type Checker, checkerDigest, type Control, unadmitted } from "../kernel/acceptance.ts";
import { textFiles } from "../kernel/answer-files.ts";
import { codeObjective, hasJudge, type Objective } from "../kernel/contract.ts";
import type { Limits } from "../kernel/condition.ts";
import {
  CALL_KINDS,
  eventsOf,
  type LogEvent,
  read,
  readCompact,
  readFirstOfKind,
  TRACE_KINDS,
} from "../kernel/log.ts";
import { type Cap, maxStalledRoundsOf } from "../kernel/reports.ts";
import { billedAll } from "../kernel/meter.ts";
import { SIZE } from "../kernel/size.ts";
import { exampleId } from "../kernel/task.ts";
import type { Task } from "../kernel/verify.ts";
import { existsSync } from "../meta/filesystem.ts";
import { decodedJsonText, parseJsonAs } from "../meta/json-runtime.ts";
import {
  asArray,
  asRecord,
  asString,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  textOf,
} from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { dirname, join } from "../meta/path.ts";
import { compareCodeUnits, hashJsonValue } from "../meta/stable-json.ts";
import type { Plan } from "./state.ts";

export interface Recorded {
  readonly solver: { readonly model: string; readonly effort: string; readonly window?: number } | null;
  readonly minutes: number;
  readonly modelTurns: number | null;
  readonly target: number;
  readonly solves: number;
}

export const LIMITS = {
  wallSeconds: 1800,
  modelTurns: 50,
  turns: 24,
  shellDefaultSeconds: 300,
  shellMaxSeconds: 900,
  concurrency: 4,
} as const satisfies Limits;

const SETTING = "campaign.setting";

export const draftRecord = (events: readonly LogEvent[]): JsonObject | null =>
  asRecord(eventsOf(events, "exam.drafted").at(-1)?.event.data.draft);

export function draftOf(events: readonly LogEvent[]): Draft | null {
  const draft = draftRecord(events);
  return draft === null ? null : parseJsonAs<Draft>(draft);
}

export const DRAFT_NOTES_HEADING = "Notes, which refuse nothing alone:";
export const COMPACTED_OPENING_CUE = "Context compacted. Opening record and limits for this ask:";

const DELIVERABLE_CODE_RE = /\bfiles\s*[.[]|deliverables\b|workspace\b/u;
const SUBMITTED_CODE_RE =
  /(?:["'}`]\s*\/\s*["']?submitted\b|(?:\bdir["']?\]|\.dir\b)\)?\s*(?:,|\/)\s*["']submitted["'/])/u;

export function draftDeliverableInfo(events: readonly LogEvent[]) {
  const draft = draftRecord(events);
  const countFiles = (list: JsonValue | undefined) =>
    asArray(list).filter((e) => asArray(asRecord(e)?.files).length > 0).length;
  return {
    evaluatorUsesFiles:
      draft !== null &&
      ((isString(draft.domain) && draft.answerFormat === undefined) ||
        (isString(draft.evaluator) &&
          (DELIVERABLE_CODE_RE.test(draft.evaluator) ||
            (draft.submittedDir === "submitted" && SUBMITTED_CODE_RE.test(draft.evaluator))))),
    acceptWithFiles: countFiles(draft?.accept),
    rejectWithFiles: countFiles(draft?.reject),
  };
}

export function draftExpectsDeliverables(events: readonly LogEvent[]): boolean {
  const info = draftDeliverableInfo(events);
  return info.evaluatorUsesFiles || info.acceptWithFiles > 0 || info.rejectWithFiles > 0;
}

export function examStaged(dir: string, draft: Draft): { readonly bundle: string; readonly checks: string } {
  const root = join(dir, "exams", hashJsonValue(draft).slice(0, 16));
  return { bundle: join(root, "bundle"), checks: join(root, "checks") };
}

export function stagedExamOf(log: string, events = read(log, TRACE_KINDS)) {
  const draft = draftOf(events);
  if (draft === null) return null;
  const staged = examStaged(dirname(log), draft);
  if (!existsSync(staged.checks)) {
    throw new Error(`the campaign's drafted exam is not staged at ${staged.checks}`);
  }
  return { ...staged, draft };
}

export const draftObjectiveOf = (events: readonly LogEvent[]): Objective | undefined => {
  const obj = asRecord(draftRecord(events)?.objective);
  return obj === null ? undefined : parseJsonAs<Objective>(obj);
};

export function recordedSetting(events: readonly LogEvent[]): Recorded | null {
  const { solver, minutes, turns, modelTurns, target, solves } =
    eventsOf(events, SETTING).at(-1)?.event.data ?? {};
  const by = asRecord(solver);
  if (isNumber(turns) && turns !== LIMITS.turns)
    throw new Error(
      `the campaign's setting was recorded with ${String(turns)} prompts a solve, and this source gives every solve ${String(LIMITS.turns)}: no tally on record speaks for it. Run it from the commit it was recorded at`,
    );
  if (!isNumber(minutes) || !isNumber(target) || (modelTurns !== null && !isNumber(modelTurns))) return null;
  const hasSolver =
    isString(by?.model) && isString(by.effort) && (by.window === undefined || isNumber(by.window));
  if (solver !== null && !hasSolver) return null;
  const lastSolves = eventsOf(events, "comparison.started").at(-1)?.event.data.solves;
  return {
    solver:
      isString(by?.model) && isString(by.effort)
        ? {
            model: by.model,
            effort: by.effort,
            ...keyIfDefined("window", isNumber(by.window) ? by.window : undefined),
          }
        : null,
    minutes,
    modelTurns,
    target,
    solves: isNumber(solves) ? solves : isNumber(lastSolves) ? lastSolves : SIZE.solves,
  };
}

export interface AgentConfig {
  readonly model: string;
  readonly effort: string;
}
export interface Opening {
  readonly project: string | null;
  readonly budget: Cap | null;
  readonly patience: number;
  readonly seats: Readonly<Record<(typeof AGENT_ROLES)[number], AgentConfig | null>>;
  readonly attended: boolean;
  readonly judged: boolean;
  readonly externalWebSearch?: true | undefined;
  readonly prompt: string | null;
  readonly seedDir?: string | undefined;
  readonly solver: AgentConfig | null;
  readonly terms: Terms;
}

export const TERMS = ["level", "minutes", "turns", "practice", "promotions"] as const;
export type Terms = Readonly<Partial<Record<(typeof TERMS)[number], string>>>;

export const AGENT_ROLES = ["builder", "examiner", "reviewer"] as const;
const FLYING = new Map<string, number>();

export function inFlight(log: string): number {
  return FLYING.get(log) ?? 0;
}

export function budgetLeft(events: readonly LogEvent[], opening = openingOf(events)): Cap | null {
  const budget = opening?.budget;
  return budget == null ? null : { dollars: budget.dollars - billedAll(events), reserve: budget.reserve };
}

export class BudgetExhausted extends Error {
  constructor() {
    super("campaign budget exhausted");
  }
}

export function affords(log: string, count: number): boolean {
  const left = budgetLeft(readCompact(log, CALL_KINDS));
  return left === null || left.dollars >= (inFlight(log) + count) * left.reserve;
}

export async function flying<T>(log: string, run: () => Promise<T>): Promise<T> {
  FLYING.set(log, inFlight(log) + 1);
  try {
    return await run();
  } finally {
    FLYING.set(log, inFlight(log) - 1);
  }
}

export function openingOf(events: readonly LogEvent[], upTo = events.length - 1): Opening | null {
  const data = eventsOf(events, "campaign.opened", upTo).at(-1)?.event.data;
  if (data === undefined) return null;
  const budget = asRecord(data.budget);
  const agentConfig = (named: JsonObject | null): AgentConfig | null =>
    isString(named?.model) && isString(named.effort) ? { model: named.model, effort: named.effort } : null;
  const roleConfig = (name: (typeof AGENT_ROLES)[number]) =>
    agentConfig(asRecord(asRecord(data.seats)?.[name]));
  const terms = asRecord(data.terms);
  return {
    project: asString(data.project),
    budget:
      isNumber(budget?.dollars) && isNumber(budget.reserve)
        ? { dollars: budget.dollars, reserve: budget.reserve }
        : null,
    patience: maxStalledRoundsOf(events),
    seats: {
      builder: roleConfig("builder"),
      examiner: roleConfig("examiner"),
      reviewer: roleConfig("reviewer"),
    },
    attended: data.attended === true,
    judged: data.judged === true,
    ...(data.externalWebSearch === true ? { externalWebSearch: true } : {}),
    prompt: asString(data.prompt),
    ...(isString(data.seedDir) ? { seedDir: data.seedDir } : {}),
    solver: agentConfig(asRecord(data.solver)),
    terms: Object.fromEntries(
      TERMS.flatMap((term) => {
        const named = terms?.[term];
        return isString(named) ? [[term, named]] : [];
      }),
    ),
  };
}

export function readOpeningProject(path: string): string | null {
  const opened = readFirstOfKind(path, "campaign.opened");
  const first = opened === null ? null : (openingOf([opened])?.project ?? null);
  if (first !== null || opened === null) return first;
  return openingOf(read(path, (k) => k !== "campaign.opened"))?.project ?? null;
}

export function planOf(
  events: readonly LogEvent[],
  beside: {
    readonly unprepared: boolean;
    readonly level: number;
    readonly target?: number | undefined;
    readonly pastStop?: string | undefined;
    readonly admits?: readonly string[] | undefined;
    readonly practice?: number | undefined;
    readonly currentInstrument?: string | undefined;
  },
  opening: Opening | null = openingOf(events),
): Plan {
  const recorded = eventsOf(events, SETTING).at(-1)?.event.data;
  const named = recorded?.target;
  const cap = Number(opening?.terms.promotions);
  const autoAuthor = opening?.attended === true ? [] : unadmitted(events, undefined, "author");
  const autoJudge = opening?.judged === true ? unadmitted(events, undefined, "judge") : [];
  const draftedObj = draftObjectiveOf(events);
  const judgedMode = !hasJudge(draftedObj)
    ? undefined
    : codeObjective(draftedObj) === undefined
      ? true
      : ("tie-break" as const);
  return {
    patience: maxStalledRoundsOf(events),
    unprepared: beside.unprepared,
    wanted: {
      target: isNumber(named) ? named : (beside.target ?? SIZE.tasks),
      level: beside.level,
      solves: isNumber(recorded?.solves) ? recorded.solves : SIZE.solves,
      ...keyIfDefined("judged", judgedMode),
    },
    left: budgetLeft(events, opening),
    prompted: opening?.prompt != null,
    pastStop: beside.pastStop ?? null,
    admits: [...new Set([...(beside.admits ?? []), ...autoAuthor, ...autoJudge])],
    practice: beside.practice ?? null,
    promotions: Number.isInteger(cap) && cap > 0 ? cap : null,
    attended: opening?.attended === true,
    ...keyIfDefined("currentInstrument", beside.currentInstrument),
  };
}

const EXTENSION_KEYS = new Set([
  "evaluator",
  "accept_controls",
  "baseline_controls",
  "reject_controls",
  "tasks",
]);

const isNonEmptyStr = (v: unknown): v is string => isString(v) && v.length > 0;
const isTextFile = (v: unknown): boolean => {
  const r = asRecord(v);
  return r !== null && isNonEmptyStr(r.path) && isString(r.text);
};
const isControlFileEntry = (v: unknown): boolean => {
  const r = asRecord(v);
  if (r === null || !isNonEmptyStr(r.path)) return false;
  return (
    isString(r.text) || isNonEmptyStr(r.base64) || (Array.isArray(r.entries) && r.entries.every(isTextFile))
  );
};
const isControlRow = (v: unknown, needCheck: boolean): boolean => {
  const r = asRecord(v);
  return (
    r !== null &&
    isNumber(r.task) &&
    Number.isInteger(r.task) &&
    r.task >= 0 &&
    (r.files === undefined || (Array.isArray(r.files) && r.files.every(isControlFileEntry))) &&
    (!needCheck || isString(r.check))
  );
};

function isCheckerExtension(value: unknown): value is CheckerExtension {
  const rec = asRecord(value);
  if (rec === null || Object.keys(rec).some((k) => !EXTENSION_KEYS.has(k))) return false;
  const ev = rec.evaluator;
  const validEv = isNonEmptyStr(ev) || (asRecord(ev) !== null && isNonEmptyStr(asRecord(ev)?.from_file));
  const validTasks =
    Array.isArray(rec.tasks) &&
    rec.tasks.length >= 2 &&
    rec.tasks.every((item) => {
      const t = asRecord(item);
      return (
        t !== null &&
        isString(t.family) &&
        /\S/u.test(t.family) &&
        Object.hasOwn(t, "public_input") &&
        Object.hasOwn(t, "hidden")
      );
    });
  return (
    validEv &&
    validTasks &&
    Array.isArray(rec.accept_controls) &&
    rec.accept_controls.every((c) => isControlRow(c, false)) &&
    (rec.baseline_controls === undefined ||
      (Array.isArray(rec.baseline_controls) && rec.baseline_controls.every((c) => isControlRow(c, false)))) &&
    Array.isArray(rec.reject_controls) &&
    rec.reject_controls.every((c) => isControlRow(c, true))
  );
}

export function checkerFields(args: CheckerExtension) {
  const controlOf = ({ task, answer, files }: CheckerExtension["accept_controls"][number]) => ({
    task,
    // SAFETY: a tool's arguments are JSON the provider parsed.
    answer:
      answer === undefined
        ? { files: (files ?? []).map(({ path }) => path).toSorted(compareCodeUnits) }
        : (answer as JsonValue),
    ...keyIfDefined("files", files),
  });
  return {
    evaluator: textOf(args.evaluator),
    tasks: args.tasks.map(({ family, public_input, hidden }) => ({
      family,
      // SAFETY: draft_exam task public_input and hidden are JSON values resolved by fromHome.
      publicInput: public_input as JsonValue,
      // SAFETY: draft_exam task hidden field is a JSON value resolved by fromHome above.
      hidden: decodedJsonText((hidden ?? null) as JsonValue),
    })),
    accept: args.accept_controls.map(controlOf),
    ...keyIfDefined("baseline", args.baseline_controls?.map(controlOf)),
    reject: args.reject_controls.map((row) => ({ ...controlOf(row), check: row.check })),
  };
}

export const draftContentDigest = (
  instrument: string,
  tasks: readonly Task[],
  controls: readonly Control[],
): string =>
  hashJsonValue({
    instrument,
    tasks,
    accept: controls.filter((c) => c.refusedBy === null && c.baseline !== true),
  });

export function auditRecordFault(
  prior: readonly LogEvent[],
  want: { readonly session: string; readonly instrument: string; readonly draftDigest: string },
  before = prior.length,
): string | null {
  const audit = eventsOf(prior, "referee.draft").findLast(
    ({ index, event }) => index < before && event.data.session === want.session,
  )?.event.data;
  if (
    audit?.verdict !== "sound" ||
    isString(audit.error) ||
    !Array.isArray(audit.probeRows) ||
    audit.probeRows.length === 0 ||
    audit.instrumentDigest !== want.instrument ||
    audit.draftDigest !== want.draftDigest
  )
    return "Unapproved or changed checker";
  return null;
}

export function admittedExtensions(events: readonly LogEvent[], frozen: Checker, frozenAt: number) {
  const admitted = new Map<
    string,
    {
      readonly index: number;
      readonly session: string;
      readonly digest: string;
      readonly source: CheckerExtension;
    }
  >();
  for (const {
    index,
    event: { kind, data },
  } of eventsOf(events, ["checker.admitted", "task.proposed"])) {
    if (kind === "checker.admitted") {
      const { source, digest, session } = data;
      if (index <= frozenAt || !isString(digest) || !isCheckerExtension(source))
        return { fault: "invalid checker admission", admitted };
      if (session !== `checker-${hashJsonValue(source)}` || admitted.has(digest))
        return { fault: "duplicate or mismatched checker admission", admitted };
      const instrument = checkerDigest({
        contract: frozen.contract,
        checks: digest,
        ...keyIfDefined("tools", frozen.tools),
      });
      const fields = checkerFields(source);
      const tasks: Task[] = fields.tasks.map((task, idx) => ({ taskId: exampleId(idx), ...task }));
      const controls: Control[] = fields.accept.map(({ task, answer, files }) => ({
        taskId: exampleId(task),
        answer,
        refusedBy: null,
        ...keyIfDefined("files", files && textFiles(files)),
      }));
      const draftDigest = draftContentDigest(instrument, tasks, controls);
      const fault = auditRecordFault(events, { session, instrument, draftDigest }, index);
      if (fault !== null) return { fault: `${fault} (${digest.slice(0, 8)})`, admitted };
      admitted.set(digest, { index, session, digest, source });
    } else if (isString(data.checker) && data.checker !== frozen.checks && !admitted.has(data.checker)) {
      return { fault: `unadmitted task checker (${data.checker.slice(0, 8)})`, admitted };
    }
  }
  return { fault: null, admitted };
}

export const checkerExtensionFault = (
  events: readonly LogEvent[],
  frozen: Checker,
  frozenAt: number,
): string | null => admittedExtensions(events, frozen, frozenAt).fault;
