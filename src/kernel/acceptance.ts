// Comments are allowed in this file (exempt from ana/no-comments in .oxlintrc.json) so each acceptance rule stays explicit beside its code.
// Exam acceptance rules verified before freezing a drafted exam (`readChecker`, Rules 1-7)
// and across campaign admissions/continuity (Rules 8-9):
//   Rule 1  Control determinism & expected verdict (`controlFault`)
//   Rule 2  Check, objective & declared-tool coverage (`acceptance`)
//   Rule 3  Do-nothing schema rejection (`doNothingAnswer`, `doNothingFaults`)
//   Rule 4  Task-swap binding (`probeReading` -> `[unbound:<taskId>]`)
//   Rule 5  Hidden-value sensitivity (`probeReading` -> `[hidden]`)
//   Rule 6  Deliverable binding & integrity (`probeReading` -> `[files]`, `deliverableControlNotes` -> `[deliverable:*]`)
//   Rule 7  Baseline validity & rubric sensitivity (`baselineSensitivity`, `flatRubricNotes` -> `[baseline:*]`, `[flat:*]`, `[binary:*]`, `[unprobed:*]`)
//   Rule 8  Instrument & judge admission (`authoredFaults`, `unadmitted`)
//   Rule 9  Frozen contract & checker continuity (`frozenChecker`, `departure`)
import { Pointer } from "typebox/value";
import { asRecord, asString, isNumber, isString, type JsonValue, typeName } from "../meta/json-shape.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { basename, extname } from "../meta/path.ts";
import { pooled } from "../meta/pool.ts";
import { hashJsonValue } from "../meta/stable-json.ts";
import type { AnswerFile } from "./answer-files.ts";
import { deliverableAnomalies } from "./extract.ts";
import { objectiveScoreDelta, TIE_TOLERANCE } from "./compare.ts";
import { answerFormatFault, codeObjective, hasJudge, isWorkspaceContract } from "./contract.ts";
import type { Contract } from "./contract.ts";
import { eventsOf, type LogEvent } from "./log.ts";
import {
  applicableTruthChecks,
  decided,
  decides,
  faultyOf,
  formatFailureDetails,
  OBJECTIVE,
  objectiveOf,
  requiredToolsOf,
  scoresOf,
  spelled,
} from "./verify.ts";
import type { Brief, Task, Verifier, VerifyResult } from "./verify.ts";

const FLOOR = `${String(TIE_TOLERANCE * 100)}%`;

export const AUTHOR = "author";
export const DRAFT_TOOL = "draft:";
export const HOST_TOOL = "host:";
export const JUDGE = "judge";
const PACK_TOOL_RE = /^[A-Za-z0-9._-]+$/u;
export function isKnownInstrument(instrument: string): boolean {
  if (instrument === AUTHOR || instrument === JUDGE) return true;
  const parts = instrument.split(", ");
  if (parts.length === 0) return false;
  const kindOf = (part: string): "draft" | "host" | "pack" | null => {
    if (part.startsWith(DRAFT_TOOL)) return PACK_TOOL_RE.test(part.slice(DRAFT_TOOL.length)) ? "draft" : null;
    if (part.startsWith(HOST_TOOL)) return PACK_TOOL_RE.test(part.slice(HOST_TOOL.length)) ? "host" : null;
    return part !== AUTHOR && part !== JUDGE && PACK_TOOL_RE.test(part) ? "pack" : null;
  };
  const first = kindOf(parts[0] ?? "");
  return first !== null && parts.every((part) => kindOf(part) === first);
}
export const isAuthoredInstrument = (instrument: string): boolean =>
  instrument === AUTHOR ||
  instrument.startsWith(DRAFT_TOOL) ||
  instrument.startsWith(HOST_TOOL) ||
  !isKnownInstrument(instrument);

export function checkerDigest(checker: Checker): string {
  return hashJsonValue({
    contract: checker.contract,
    checks: checker.checks,
    tools: checker.tools ?? null,
  });
}

export interface Control {
  readonly taskId: string;
  readonly answer: JsonValue;
  readonly refusedBy: string | null;
  readonly baseline?: true;
  readonly files?: readonly AnswerFile[];
}

interface ControlAnswerRun extends Control {
  readonly task: Task;
  readonly verdicts: readonly [VerifyResult, VerifyResult];
}

interface Idle {
  readonly taskId: string;
  readonly verdict: VerifyResult;
}

export type ToolAvailability = boolean | "pack" | "draft" | "host";

interface CheckReading {
  readonly id: string;
  readonly instrument: string;
  readonly missing: readonly string[];
  readonly passed: number;
  readonly refused: number;
  readonly named: number;
  readonly caught: number;
}

export interface Checker {
  readonly contract: string;
  readonly checks: string;
  readonly tools?: string;
}

export interface Read {
  readonly verify: Verifier;
  readonly brief: Brief;
  readonly contract: Contract;
  readonly tasks: readonly Task[];
  readonly controls: readonly Control[];
  readonly found: (toolId: string) => ToolAvailability;
  readonly width: number;
  readonly probes?: false;
}

interface Finding {
  readonly key: string;
  readonly text: string;
}

interface Probe {
  readonly run: ControlAnswerRun;
  readonly task: Task;
  readonly files: readonly AnswerFile[] | undefined;
  readonly sameSchema?: boolean;
  readonly side?: "before" | "after";
}

function sameHiddenSchema(left: JsonValue | undefined, right: JsonValue | undefined): boolean {
  const [a, b] = [asRecord(left), asRecord(right)];
  if (a !== null && b !== null) {
    const [ka, kb] = [Object.keys(a).toSorted(), Object.keys(b).toSorted()];
    return ka.length === kb.length && ka.every((key, at) => key === kb[at]);
  }
  return typeName(left) === typeName(right);
}

type SchemaHandler = (
  held: Record<string, JsonValue | undefined>,
  smallest: (inner: JsonValue | undefined) => JsonValue,
) => JsonValue;

const NO_FILES: readonly AnswerFile[] = [];
const when = <T>(holds: boolean, one: T): T[] => (holds ? [one] : []);

const BY_TYPE = new Map<string, SchemaHandler>([
  [
    "object",
    (held, smallest) => {
      const properties = asRecord(held.properties) ?? {};
      const required = Array.isArray(held.required) ? held.required.filter(isString) : [];
      return Object.fromEntries(required.map((name) => [name, smallest(properties[name])]));
    },
  ],
  [
    "array",
    (held, smallest) =>
      Array.from({ length: isNumber(held.minItems) ? held.minItems : 0 }, () => smallest(held.items)),
  ],
  ["string", (held) => "x".repeat(isNumber(held.minLength) ? held.minLength : 0)],
  [
    "number",
    (held) =>
      isNumber(held.minimum) ? held.minimum : isNumber(held.exclusiveMinimum) ? held.exclusiveMinimum + 1 : 0,
  ],
  ["boolean", () => false],
]);

// Acceptance Rule 3: synthesise the minimal schema-valid answer so checks must reject empty work.
function doNothingAnswer(
  schema: JsonValue | undefined,
  root: JsonValue | undefined = schema,
  following: readonly string[] = [],
): JsonValue {
  const held = asRecord(schema);
  if (held === null) return null;
  const smallest = (inner: JsonValue | undefined) => doNothingAnswer(inner, root, following);
  if (isString(held.$ref) && held.$ref.startsWith("#")) {
    return following.includes(held.$ref)
      ? null
      : doNothingAnswer(asRecord(Pointer.Get(root, held.$ref.slice(1))), root, [...following, held.$ref]);
  }
  if (held.const !== undefined) return held.const;
  if (Array.isArray(held.enum)) return held.enum[0] ?? null;
  const choice = [held.anyOf, held.oneOf].find((options) => Array.isArray(options));
  if (Array.isArray(choice)) return smallest(choice[0]);
  const rawType = Array.isArray(held.type) ? held.type[0] : held.type;
  const handler = BY_TYPE.get(rawType === "integer" ? "number" : isString(rawType) ? rawType : "");
  return handler === undefined ? null : handler(held, smallest);
}

// Acceptance Rule 7: flag code rubric items that stay flat (< TIE_TOLERANCE) or collapse to 0/1 cliffs.
function flatRubricNotes(brief: Brief, groups: readonly (readonly VerifyResult[])[]): Finding[] {
  const valuesIn = (list: readonly VerifyResult[], id: string): number[] =>
    list.flatMap((verdict) => {
      const value = scoresOf(verdict)?.[id];
      return value === undefined ? [] : [value];
    });
  return (codeObjective(brief.objective)?.items ?? []).flatMap(({ id }) => {
    const spans = groups
      .map((group) => valuesIn(group, id))
      .filter((values) => values.length >= 2)
      .map((values) => Math.max(...values) - Math.min(...values));
    if (spans.length === 0) return [];
    const seen = groups.flatMap((group) => valuesIn(group, id));
    const span = Math.max(...spans);
    const binaryOnly =
      seen.length >= 4 &&
      span >= TIE_TOLERANCE &&
      seen.every((value) => value <= TIE_TOLERANCE || value >= 1 - TIE_TOLERANCE);
    return [
      ...when(span < TIE_TOLERANCE, {
        key: `flat:${id}`,
        text: `Code rubric item ${id} varied by < ${FLOOR} (near ${String(seen[0])}) across ${String(seen.length)} probes. Fix: ensure ${id} discriminates quality across controls and perturbations.`,
      }),
      ...when(binaryOnly, {
        key: `binary:${id}`,
        text: `Code rubric item ${id} returned only 0 or 1 across ${String(seen.length)} probes. Fix: use smooth partial credit on [0, 1] instead of a binary cliff.`,
      }),
    ];
  });
}

interface Probed {
  readonly run: ControlAnswerRun;
  readonly verdict: VerifyResult;
  readonly sameSchema?: boolean;
  readonly side?: "before" | "after";
}

// Acceptance Rule 7: each passing baseline control must score strictly below its paired specialist
// accept control by at least TIE_TOLERANCE on the code objective.
function baselineSensitivity(
  brief: Brief,
  accepted: readonly ControlAnswerRun[],
  baselines: readonly ControlAnswerRun[],
): {
  readonly faults: readonly Finding[];
  readonly pairs: readonly { readonly specialist: ControlAnswerRun; readonly base: ControlAnswerRun }[];
} {
  const rule = brief.objective ?? { direction: "higher" };
  const acceptByTask = new Map(accepted.map((run) => [run.taskId, run]));
  const pairs = baselines.flatMap((base) => {
    const specialist = acceptByTask.get(base.taskId);
    return specialist === undefined ? [] : [{ specialist, base }];
  });
  if (codeObjective(brief.objective) === undefined) return { faults: [], pairs };
  const faults = pairs.flatMap(({ specialist, base }) => {
    const [acceptObj, baseObj] = [objectiveOf(specialist.verdicts[0]), objectiveOf(base.verdicts[0])];
    return when(objectiveScoreDelta(rule, acceptObj, baseObj) < TIE_TOLERANCE, {
      key: `baseline:${base.taskId}`,
      text: `Baseline control for ${base.taskId} scored within ${FLOOR} of (or above) the accept control (${String(baseObj)} vs ${String(acceptObj)}). Fix: calibrate objective/scores so specialist work clearly beats baseline work.`,
    });
  });
  return { faults, pairs };
}

function decoyFile(dir: string, name: string): AnswerFile {
  const body = "_ana_decoy_corrupt\n";
  return { path: `${dir}/${name}`, base64: Buffer.from(body).toString("base64"), text: body };
}

function matchedDecoyBases(files: readonly AnswerFile[], dir: string): readonly string[] {
  const existing = new Set(files.map(({ path }) => path));
  return [...new Set(files.map(({ path }) => basename(path)))].filter(
    (name) => !existing.has(`${dir}/${name}`),
  );
}

function duplicateVariantsFor(
  files: readonly AnswerFile[],
): readonly { readonly side: "before" | "after"; readonly files: readonly AnswerFile[] }[] {
  const before = matchedDecoyBases(files, "_ana_decoy_a").map((name) => decoyFile("_ana_decoy_a", name));
  const after = matchedDecoyBases(files, "_ana_decoy_b").map((name) => decoyFile("_ana_decoy_b", name));
  return [
    ...(before.length === 0 ? [] : [{ side: "before" as const, files: [...before, ...files] }]),
    ...(after.length === 0 ? [] : [{ side: "after" as const, files: [...files, ...after] }]),
  ];
}

function matchedControlFilesFor(
  files: readonly AnswerFile[],
  side: "before" | "after",
): readonly AnswerFile[] {
  const dir = side === "before" ? "_ana_decoy_a" : "_ana_decoy_b";
  const ctrlDir = side === "before" ? "_ana_unrelated_a" : "_ana_unrelated_b";
  const extras = matchedDecoyBases(files, dir).map((name, i) =>
    decoyFile(ctrlDir, `extra_${String(i)}${extname(name)}`),
  );
  return side === "before" ? [...files, ...extras] : [...extras, ...files];
}

function duplicateFileFaults(
  duplicates: readonly Probed[],
  unrelatedCheck: readonly Probed[],
  gain: (run: ControlAnswerRun, verdict: VerifyResult) => number,
): Finding[] {
  const seen = new Set<string>();
  return duplicates.flatMap(({ run, verdict, side }) => {
    if (verdict.kind === "faulty" || side === undefined || seen.has(run.taskId)) return [];
    if (verdict.kind !== "fail" && Math.abs(gain(run, verdict)) < TIE_TOLERANCE) return [];
    const control = unrelatedCheck.find((one) => one.run === run && one.side === side);
    const toleratesExtra =
      control?.verdict.kind === "pass" && Math.abs(gain(control.run, control.verdict)) < TIE_TOLERANCE;
    if (!toleratesExtra) return [];
    seen.add(run.taskId);
    const decoyDir = side === "before" ? "_ana_decoy_a" : "_ana_decoy_b";
    return [
      {
        key: `duplicate-file:${run.taskId}`,
        text: `Accept control for ${run.taskId} failed or shifted by >= ${FLOOR} when an unrelated nested file with the same basename (${decoyDir}/${basename(run.files?.[0]?.path ?? "file")}) was present. Fix: look up deliverables by exact canonical path rather than positional, suffix, or basename-map search.`,
      },
    ];
  });
}

// Acceptance Rules 4-7: task-swap, hidden-swap, deliverable-strip, baseline separation, and rubric sensitivity probes.
async function probeReading(
  given: Read,
  runs: readonly ControlAnswerRun[],
): Promise<{ readonly faults: readonly Finding[]; readonly notes: readonly Finding[] }> {
  const { tasks, brief, width } = given;
  const rule = brief.objective ?? { direction: "higher" };
  const judged = hasJudge(brief.objective);
  const accepted = runs.filter(
    ({ refusedBy, baseline, verdicts: [first] }) =>
      refusedBy === null && baseline !== true && first.kind === "pass",
  );
  const baselines = runs.filter(
    ({ refusedBy, baseline, verdicts: [first] }) =>
      refusedBy === null && baseline === true && first.kind === "pass",
  );
  const ownOf = ({ verdicts: [own] }: ControlAnswerRun) => own;
  const gain = (run: ControlAnswerRun, verdict: VerifyResult) =>
    verdict.kind === "pass"
      ? objectiveScoreDelta(rule, objectiveOf(verdict), objectiveOf(ownOf(run)))
      : Number.NEGATIVE_INFINITY;
  const blind = (results: readonly Probed[]) =>
    results.length > 0 && results.every(({ run, verdict }) => Math.abs(gain(run, verdict)) < TIE_TOLERANCE);
  const probe = (run: ControlAnswerRun, over: Omit<Partial<Probe>, "run"> = {}): Probe => ({
    run,
    task: run.task,
    files: run.files,
    ...over,
  });
  const probed = async (probes: readonly Probe[]): Promise<Probed[]> =>
    (
      await pooled(probes, width, async ({ run, task, files, sameSchema, side }) => ({
        run,
        verdict: await given.verify(task, run.answer, undefined, files),
        ...(sameSchema === undefined ? {} : { sameSchema }),
        ...(side === undefined ? {} : { side }),
      }))
    ).filter(({ verdict }) => verdict.kind !== "non-result");
  const others = (run: ControlAnswerRun, as: (other: Task) => Task | null): Probe[] =>
    tasks.flatMap((other) => {
      const task = other.taskId === run.taskId ? null : as(other);
      return task === null ? [] : [probe(run, { task })];
    });
  const hiddenOf = (task: Task) => capturedJsonStringify(task.hidden ?? null);
  const filed = accepted.filter(({ files }) => files !== undefined && files.length > 0);
  const duplicateProbes = filed.flatMap((run) =>
    duplicateVariantsFor(run.files ?? []).map(({ side, files }) => probe(run, { files, side })),
  );

  const [swaps, hidden, stripped, duplicates] = await Promise.all([
    // Rule 4: task-swap binding.
    probed(accepted.flatMap((run) => others(run, (other) => other))),
    // Rule 5: hidden-value sensitivity.
    probed(
      tasks.every(({ hidden: one }) => one !== null)
        ? accepted.flatMap((run) =>
            tasks.flatMap((other) =>
              other.taskId === run.taskId || hiddenOf(other) === hiddenOf(run.task)
                ? []
                : [
                    probe(run, {
                      task: { ...run.task, hidden: other.hidden },
                      sameSchema: sameHiddenSchema(other.hidden, run.task.hidden),
                    }),
                  ],
            ),
          )
        : [],
    ),
    // Rule 6: deliverable binding.
    probed(filed.map((run) => probe(run, { files: NO_FILES }))),
    // Rule 6: nested duplicate-basename invariance (catches positional/suffix/basename-map lookup).
    probed(duplicateProbes),
  ]);
  const shiftedDupes = duplicates.filter(
    ({ run, verdict, side }) =>
      side !== undefined &&
      verdict.kind !== "faulty" &&
      (verdict.kind === "fail" || Math.abs(gain(run, verdict)) >= TIE_TOLERANCE),
  );
  const unrelatedCheck =
    shiftedDupes.length === 0
      ? []
      : await probed(
          shiftedDupes.map(({ run, side }) => {
            const matchedSide = side ?? "before";
            return probe(run, {
              files: matchedControlFilesFor(run.files ?? [], matchedSide),
              side: matchedSide,
            });
          }),
        );
  const duplicateFaults = duplicateFileFaults(duplicates, unrelatedCheck, gain);

  const byRun = Map.groupBy(swaps, ({ run }) => run);
  const { faults: baseFaults, pairs: baselinePairs } = baselineSensitivity(brief, accepted, baselines);
  const verdicts = [swaps, hidden, stripped].flat().map(({ verdict }) => verdict);
  const faultyFindings = (groups: readonly (readonly [string, readonly Probed[]])[]): Finding[] =>
    groups.flatMap(([kind, group]) => {
      const seen = new Set<string>();
      return group.flatMap(({ verdict }) => {
        if (verdict.kind !== "faulty") return [];
        const key = `probe-faulty:${kind}:${verdict.check}`;
        if (seen.has(key)) return [];
        seen.add(key);
        return [
          {
            key,
            text: `Check ${verdict.check} faulted during ${kind} probe (${verdict.reason}). Fix: return false (for checks) or the worst-case score (for objective/scores) when expected fields, keys, or files are missing or mismatched instead of throwing or falling back by position.`,
          },
        ];
      });
    });
  const sameSchemaHidden = hidden.filter(({ sameSchema }) => sameSchema === true);
  const diffSchemaHidden = hidden.filter(({ sameSchema }) => sameSchema !== true);
  const probeFaults = faultyFindings([
    ["task-swap", swaps],
    ["stripped-files", stripped],
    ["duplicate-file", duplicates],
    ["hidden-swap", sameSchemaHidden],
  ]);
  const probePassed = verdicts.some(({ kind }) => kind === "pass");
  const faultKeys = new Set(probeFaults.map(({ key }) => key));
  // Cross-schema hidden swaps can legitimately carry different hidden keys, so keep throws advisory.
  const hiddenFaultNotes = faultyFindings([["hidden-swap", diffSchemaHidden]]).filter(
    ({ key }) => !faultKeys.has(key),
  );
  const hiddenBlind = blind(hidden);
  return {
    faults: [
      ...probeFaults,
      ...duplicateFaults,
      // Rule 7: baseline specialist separation.
      ...baseFaults,
      // Rule 4: accept control passes every other example task.
      ...accepted.flatMap((run) => {
        const own = byRun.get(run) ?? [];
        return when(own.length > 0 && own.every(({ verdict }) => verdict.kind === "pass"), {
          key: `unbound:${run.taskId}`,
          text: `Accept control for ${run.taskId} passed every other example task. Fix: bind checks to publicTask/hidden so another task's answer fails.`,
        });
      }),
      // Rule 5: hidden-swap blindness (blocking on offline exams).
      ...when(!judged && hiddenBlind, {
        key: "hidden",
        text: `Swapping hidden values across examples left every accept control passing within ${FLOOR} of its objective. Fix: read request.hidden in checks or code objective, or set hidden: null if unused.`,
      }),
      // Rule 6: deliverable blindness.
      ...when(blind(stripped), {
        key: "files",
        text: `Removing all deliverable files left every accept control passing within ${FLOOR} of its objective. Fix: verify required request.files in checks/objective, or drop deliverable files from the contract.`,
      }),
    ],
    notes: [
      ...hiddenFaultNotes,
      // Rule 7: code rubric sensitivity (flat / binary / unprobed).
      ...(probePassed
        ? flatRubricNotes(brief, [[...accepted.map(ownOf), ...baselines.map(ownOf), ...verdicts]])
        : baselinePairs.length > 0
          ? flatRubricNotes(
              brief,
              baselinePairs.map(({ specialist, base }) => [ownOf(specialist), ownOf(base)]),
            )
          : accepted.length === 0
            ? []
            : (codeObjective(brief.objective)?.items ?? []).map(({ id }) => ({
                key: `unprobed:${id}`,
                text: `No perturbation probe passed validity to test whether code rubric item ${id} varies across valid answers. Supply a baseline control or probe realistic within-tolerance variations before freezing.`,
              }))),
      // Rule 5: hidden-swap blindness (advisory on judged exams).
      ...when(judged && hiddenBlind, {
        key: "hidden",
        text: "Swapping hidden values did not move offline checks or code objective; verify hidden values are actually used by judged criteria.",
      }),
    ],
  };
}

// Acceptance Rule 3: minimal schema-valid answer must fail every example task.
export function doNothingFaults(idle: readonly Idle[]): string[] {
  return idle.flatMap(({ taskId, verdict }) =>
    when(
      verdict.kind !== "fail",
      `Minimal schema-valid answer was not rejected on ${taskId} (${spelled(verdict)}). Fix: tighten checks so a trivial/empty answer fails every task.`,
    ),
  );
}

// Acceptance Rule 1: each control is deterministic across two runs and matches its expected verdict.
function controlFault({
  taskId,
  refusedBy,
  baseline,
  verdicts: [first, second],
}: ControlAnswerRun): string | null {
  const named =
    baseline === true
      ? `Baseline control for ${taskId}`
      : refusedBy === null
        ? `Accept control for ${taskId}`
        : `Reject control for ${taskId}`;
  if (spelled(first) !== spelled(second)) {
    return `${named} returned ${spelled(first)} then ${spelled(second)} on identical input. Fix: remove non-determinism from the check program.`;
  }
  if (refusedBy === null) {
    return first.kind === "pass"
      ? null
      : `${named} failed (${spelled(first)}${formatFailureDetails(first)}). Fix: repair the ${baseline === true ? "baseline" : "accept"} control or over-strict check.`;
  }
  return first.kind === "fail" && first.blocking.includes(refusedBy)
    ? null
    : `${named} was not refused by ${refusedBy} (${spelled(first)}${formatFailureDetails(first)}). Fix: make ${refusedBy} catch this violation or fix the reject control.`;
}

// Acceptance Rule 2: every check passes and refuses controls, catches its named rejects, and resolves declared tools.
function acceptance(
  brief: Brief,
  byId: ReadonlyMap<string, Task>,
  runs: readonly ControlAnswerRun[],
  found: (toolId: string) => ToolAvailability,
): { readonly checks: readonly CheckReading[]; readonly faults: readonly string[] } {
  const graded = runs.map(({ task, verdicts: [verdict] }) => ({ task, verdict }));
  const toolInfo = (tools: readonly string[]) => {
    const pack = tools.filter((tool) => found(tool) === true || found(tool) === "pack");
    const staged = tools.filter((tool) => found(tool) === "draft");
    const host = tools.filter((tool) => found(tool) === "host");
    return {
      instrument:
        pack.join(", ") ||
        staged.map((tool) => `${DRAFT_TOOL}${tool}`).join(", ") ||
        host.map((tool) => `${HOST_TOOL}${tool}`).join(", ") ||
        AUTHOR,
      missing: tools.filter((tool) => found(tool) === false),
    };
  };
  const applicable = new Map(
    [...byId.values()].map((task) => [
      task.taskId,
      new Set(applicableTruthChecks(brief, task).map(({ id }) => id)),
    ]),
  );
  const checks: CheckReading[] = [
    ...brief.truthChecks.map(({ id, execution }) => {
      const seen = graded.filter(
        ({ task, verdict }) => decides(verdict) && applicable.get(task.taskId)?.has(id) === true,
      );
      const refused = seen.filter(({ verdict }) => verdict.kind === "fail" && verdict.blocking.includes(id));
      const naming = runs.filter((run) => run.refusedBy === id);
      return {
        id,
        ...toolInfo(requiredToolsOf(execution)),
        passed: seen.length - refused.length,
        refused: refused.length,
        named: naming.length,
        caught: naming.filter(({ verdicts: [first] }) => first.kind === "fail" && first.blocking.includes(id))
          .length,
      };
    }),
    ...(codeObjective(brief.objective) === undefined
      ? []
      : [
          {
            id: OBJECTIVE.id,
            ...toolInfo(brief.objectiveTools ?? []),
            passed: graded.filter(({ verdict }) => objectiveOf(verdict) !== null).length,
            refused: 0,
            named: 0,
            caught: 0,
          },
        ]),
  ];
  const unrun = new Map<string, string>();
  for (const { verdict } of graded) {
    const fault = faultyOf(verdict);
    if (fault !== null && !unrun.has(fault.check)) unrun.set(fault.check, fault.reason);
  }
  const faults = [
    ...runs.flatMap((run) => controlFault(run) ?? []),
    ...checks.flatMap(({ id, missing, passed, refused, caught }) => {
      const missingFaults = missing.map(
        (tool) => `${id} names ${tool}, which is not on the verifier's tool path`,
      );
      const err = unrun.get(id);
      if (err !== undefined) {
        return [
          ...missingFaults,
          id === OBJECTIVE.id
            ? `${id} could not be measured on a valid answer: ${err}`
            : `${id} could not run on an answer, so what it refuses and passes is not read: ${err}`,
        ];
      }
      const detail =
        id === OBJECTIVE.id
          ? when(passed === 0, `${id} has measured nothing in this reading`)
          : [
              ...when(refused === 0, `${id} has refused nothing in this reading`),
              ...when(passed === 0, `${id} has let nothing pass in this reading`),
              ...when(refused > 0 && caught === 0, `${id} has refused no reject control that names it`),
            ];
      return [...missingFaults, ...detail];
    }),
  ];
  const judged = (brief.objective?.items ?? []).flatMap(({ id, kind }) =>
    kind === "judge"
      ? [{ id, instrument: JUDGE, missing: [], passed: 0, refused: 0, named: 0, caught: 0 }]
      : [],
  );
  return { checks: [...checks, ...judged], faults };
}

// Acceptance Rule 6: inspect specialist accept deliverables for mechanical anomalies (corrupt archives, NaN, uncached formulas).
function deliverableControlNotes(runs: readonly ControlAnswerRun[]): Finding[] {
  return runs.flatMap(({ taskId, refusedBy, baseline, files = [] }) => {
    if (refusedBy !== null || baseline === true) return [];
    return files.flatMap((file) => {
      const issues = deliverableAnomalies(file);
      return issues.length === 0
        ? []
        : [
            {
              key: `deliverable:${taskId}:${file.path}`,
              text: `Accept control deliverable ${file.path} for ${taskId} has ${issues.join(", ")}. Verify deliverable integrity and checks before freezing.`,
            },
          ];
    });
  });
}

export async function readChecker(given: Read) {
  const { verify, brief, tasks, width } = given;
  const byId = new Map(tasks.map((task) => [task.taskId, task]));
  const runs: ControlAnswerRun[] = await pooled(given.controls, width, async (control) => {
    const task = byId.get(control.taskId);
    if (task === undefined) {
      throw new Error(`a control names ${control.taskId}, which the pack holds no task for`);
    }
    const first = await decided(verify, task, control.answer, control.files);
    return {
      ...control,
      task,
      verdicts: [first, await decided(verify, task, control.answer, control.files)],
    };
  });
  const workspace = isWorkspaceContract(given.contract);
  const idle: JsonValue = workspace ? { files: [] } : doNothingAnswer(given.contract.answerFormat);
  const unformed = answerFormatFault(given.contract.answerFormat, idle);
  const rejected: Idle[] =
    unformed === null
      ? await pooled(tasks, width, async (task) => ({
          taskId: task.taskId,
          verdict: await decided(verify, task, idle),
        }))
      : [];
  const { checks, faults } = acceptance(brief, byId, runs, given.found);
  const probed = given.probes === false ? { faults: [], notes: [] } : await probeReading(given, runs);
  const tagged = ({ key, text }: Finding) => `[${key}] ${text}`;
  return {
    runs,
    checks,
    faults: [
      ...faults,
      ...(unformed === null ? doNothingFaults(rejected) : []),
      ...probed.faults.map(tagged),
    ],
    notes: [
      ...when(
        unformed !== null,
        `the do-nothing answer ${capturedJsonStringify(idle)} does not follow the answer format (${String(unformed)}), so the format refuses it before any check reads it: the host builds it from the schema's types, required properties, minimums, least lengths and counts, first enumerated or constant values, first choices and local references, and reads no other keyword`,
      ),
      ...probed.notes.map(tagged),
      ...deliverableControlNotes(runs).map(tagged),
    ],
    idle,
    unformed,
    rejected,
  };
}

// Acceptance Rule 8: author-decided checks, host/drafted tools, and judge items wait for operator admission.
export function authoredFaults(checks: readonly CheckReading[], admitted: ReadonlySet<string>): string[] {
  return checks.flatMap(({ id, instrument }) => [
    ...when(
      isAuthoredInstrument(instrument) && !admitted.has(id),
      instrument === AUTHOR
        ? `${id} is decided by its author's own computation and no installed instrument: it stands on the operator's word alone (--admit ${id})`
        : !isKnownInstrument(instrument)
          ? `${id} names unrecognised instrument ${instrument}: it stands on the operator's word alone (--admit ${id})`
          : instrument.startsWith(HOST_TOOL)
            ? `${id} runs host tool ${instrument.slice(HOST_TOOL.length)} rather than a pack-pinned instrument: it stands on the operator's word alone (--admit ${id})`
            : `${id} runs Examiner-staged ${instrument.slice(DRAFT_TOOL.length)} rather than a pack-pinned instrument: it stands on the operator's word alone (--admit ${id})`,
    ),
    ...when(
      instrument === JUDGE && !admitted.has(id),
      `${id} is scored by a judging model and not by code: a campaign scores it only on the operator's word (--admit-judge)`,
    ),
  ]);
}

export function unadmitted(
  events: readonly LogEvent[],
  admitted?: readonly unknown[],
  scope: "author" | "judge" = "author",
): string[] {
  const reading = eventsOf(events, "checker.read").at(-1)?.event.data;
  const kept = new Set(admitted ?? (Array.isArray(reading?.admitted) ? reading.admitted : []));
  const matches = scope === "judge" ? (value: string) => value === JUDGE : isAuthoredInstrument;
  return (Array.isArray(reading?.rows) ? reading.rows : []).flatMap((row) => {
    const { id, instrument } = asRecord(row) ?? {};
    return isString(id) && isString(instrument) && matches(instrument) && !kept.has(id) ? [id] : [];
  });
}

// Acceptance Rule 9: once frozen, a campaign refuses contract or check-program drift.
export function frozenChecker(events: readonly LogEvent[]): Checker | null {
  const data = eventsOf(events, "contract.frozen").at(-1)?.event.data;
  if (!isString(data?.contract) || !isString(data.checks)) return null;
  return {
    contract: data.contract,
    checks: data.checks,
    ...keyIfDefined("tools", asString(data.tools) ?? undefined),
  };
}

export function departure(events: readonly LogEvent[], own: Checker): string | null {
  const frozen = frozenChecker(events);
  if (frozen === null) return null;
  const moved = [
    ...when(frozen.contract !== own.contract, "contract"),
    ...when(frozen.checks !== own.checks, "check program"),
    ...when(
      frozen.tools !== undefined && own.tools !== undefined && frozen.tools !== own.tools,
      "verifier tools",
    ),
  ];
  return moved.length === 0
    ? null
    : `the log froze another ${moved.join(" and ")}; a changed checker takes a campaign of its own`;
}
