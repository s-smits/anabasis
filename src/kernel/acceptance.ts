// Comments are allowed in this file (exempt from ana/no-comments in .oxlintrc.json) so each acceptance rule stays explicit beside its code.
// Exam acceptance rules verified before freezing a drafted exam (`readChecker`, Rules 1-7)
// and across campaign admissions/continuity (Rules 8-9):
//   Rule 1  Control determinism & expected verdict (`controlFault`)
//   Rule 2  Check, objective & declared-tool coverage (`acceptance`)
//   Rule 3  Do-nothing schema rejection (`doNothingAnswer`, `doNothingFaults`)
//   Rule 4  Task-swap binding (`probeReading` -> `[unbound:<taskId>]`)
//   Rule 5  Hidden-value sensitivity (`probeReading` -> `[hidden]`)
//   Rule 6  Deliverable binding & integrity (`probeReading` -> `[files]`, `deliverableControlNotes` -> `[deliverable:*]`, `[uniform-deliverables]`)
//   Rule 7  Baseline validity & rubric sensitivity (`rubricSensitivity` -> `[baseline:*]`, `[flat:*]`, `[baseline-item:*]`, `[binary:*]`, `[ceiling:*]`, `[unprobed:*]`)
//   Rule 8  Instrument & judge admission (`authoredFaults`, `unadmitted`)
//   Rule 9  Frozen contract & checker continuity (`frozenChecker`, `departure`)
import { Pointer } from "typebox/value";
import { asRecord, asString, isNumber, isString, type JsonValue, typeName } from "../meta/json-shape.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { basename, extname } from "../meta/path.ts";
import { isSafePathSegment } from "../meta/path-segment.ts";
import { pooled } from "../meta/pool.ts";
import { hashJsonValue } from "../meta/stable-json.ts";
import { plural } from "../meta/text.ts";
import type { AnswerFile } from "./answer-files.ts";
import { deliverableAnomalies } from "./extract.ts";
import { objectiveScoreDelta, TIE_TOLERANCE } from "./compare.ts";
import {
  answerFormatFault,
  codeObjective,
  type Contract,
  contractHash,
  hasJudge,
  isWorkspaceContract,
} from "./contract.ts";
import { eventsOf, type LogEvent } from "./log.ts";
import {
  applicableTruthChecks,
  type Brief,
  checkProgramVersion,
  decided,
  decides,
  faultyOf,
  formatFailureDetails,
  OBJECTIVE,
  objectiveOf,
  requiredToolsOf,
  scoresOf,
  spelled,
  type Task,
  type Verifier,
  verifierToolsDigest,
  type VerifierTree,
  type VerifyResult,
} from "./verify.ts";

const FLOOR = `${String(TIE_TOLERANCE * 100)}%`;

export const AUTHOR = "author";
export const DRAFT_TOOL = "draft:";
export const HOST_TOOL = "host:";
export const JUDGE = "judge";
const PACK_TOOL_RE = /^[A-Za-z0-9._-]+$/u;
export function isKnownInstrument(instrument: string): boolean {
  if (instrument === AUTHOR || instrument === JUDGE) return true;
  return instrument.split(", ").every((part) => {
    if (part === AUTHOR || part === JUDGE) return false;
    const prefix = [DRAFT_TOOL, HOST_TOOL].find((one) => part.startsWith(one));
    const name = prefix === undefined ? part : part.slice(prefix.length);
    return isSafePathSegment(name) && PACK_TOOL_RE.test(name);
  });
}
export const isAuthoredInstrument = (instrument: string): boolean =>
  instrument === AUTHOR ||
  !isKnownInstrument(instrument) ||
  instrument.split(", ").some((part) => part.startsWith(DRAFT_TOOL) || part.startsWith(HOST_TOOL));

export function liveChecker(contract: Contract, tree: VerifierTree) {
  return {
    contract: contractHash(contract),
    checks: hashJsonValue(checkProgramVersion(tree.checks)),
    tools: verifierToolsDigest(tree),
  };
}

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
  readonly base?: string;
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

const UNIT_HIGHER = { direction: "higher", scale: "unit" } as const;
const SPECIALIST_CEILING = 0.8;
const firstVerdict = ({ verdicts: [first] }: ControlAnswerRun) => first;

function ceilingNotes(id: string, acceptScores: readonly number[]): readonly Finding[] {
  const maxAccept = acceptScores.length === 0 ? null : Math.max(...acceptScores);
  return when(maxAccept !== null && maxAccept < SPECIALIST_CEILING, {
    key: `ceiling:${id}`,
    text: `Code rubric item ${id} peaked at ${String(maxAccept)} across specialist accept controls (< ${String(SPECIALIST_CEILING)} on [0, 1]). Verify that nonlinear scaling (such as 1/(1+r)) or irreducible single-draw noise is not compressing reachable headroom.`,
  });
}

function itemSensitivityNotes(
  id: string,
  seen: readonly number[],
  drops: readonly number[],
  hasPairs: boolean,
  acceptScores: readonly number[],
): Finding[] {
  const observedSpan =
    seen.length < 2 ? null : objectiveScoreDelta(UNIT_HIGHER, Math.max(...seen), Math.min(...seen));
  const pairSpan = drops.length === 0 ? null : Math.max(...drops.map(Math.abs));
  const maxDrop = drops.length === 0 ? null : Math.max(...drops);
  const flatNote = hasPairs
    ? pairSpan !== null && pairSpan < TIE_TOLERANCE
      ? [
          {
            key: `flat:${id}`,
            text: `Code rubric item ${id} varied by < ${FLOOR} (max ${String(pairSpan)}) across ${plural(drops.length, "paired control")}. Fix: ensure ${id} discriminates quality across controls and perturbations.`,
          },
        ]
      : []
    : observedSpan !== null && observedSpan < TIE_TOLERANCE
      ? [
          {
            key: `flat:${id}`,
            text: `Code rubric item ${id} varied by < ${FLOOR} (near ${String(Math.min(...seen))}) across ${String(seen.length)} probes. Fix: ensure ${id} discriminates quality across controls and perturbations.`,
          },
        ]
      : [];
  const binaryOnly =
    seen.length >= 4 &&
    observedSpan !== null &&
    observedSpan >= TIE_TOLERANCE &&
    seen.every((value) => value <= TIE_TOLERANCE || value >= 1 - TIE_TOLERANCE);
  return [
    ...flatNote,
    ...(hasPairs &&
    pairSpan !== null &&
    pairSpan >= TIE_TOLERANCE &&
    maxDrop !== null &&
    maxDrop < TIE_TOLERANCE
      ? [
          {
            key: `baseline-item:${id}`,
            text: `Code rubric item ${id} never favoured specialist over baseline by >= ${FLOOR} across ${plural(drops.length, "paired control")} (max drop ${String(maxDrop)}). Verify whether ${id} reflects a trade-off or an inverted item.`,
          },
        ]
      : []),
    ...when(binaryOnly, {
      key: `binary:${id}`,
      text: `Code rubric item ${id} stayed within ${FLOOR} of 0 or 1 across ${String(seen.length)} probes. Fix: use smooth partial credit on [0, 1] instead of a binary cliff.`,
    }),
    ...ceilingNotes(id, acceptScores),
  ];
}

type Probed = Omit<Probe, "task" | "files"> & { readonly verdict: VerifyResult };
type Gain = (run: ControlAnswerRun, verdict: VerifyResult) => number;

// Acceptance Rule 7: enforce aggregate baseline separation (allowing per-item trade-offs) and flag
// code rubric items that stay flat, never favour specialist across paired controls, collapse to 0/1 cliffs,
// cap specialist controls below SPECIALIST_CEILING, or go unprobed.
function rubricSensitivity(
  brief: Brief,
  accepted: readonly ControlAnswerRun[],
  baselines: readonly ControlAnswerRun[],
  verdicts: readonly VerifyResult[],
): { readonly faults: readonly Finding[]; readonly notes: readonly Finding[] } {
  const coded = codeObjective(brief.objective);
  if (coded === undefined) return { faults: [], notes: [] };
  const acceptsByTask = Map.groupBy(accepted, ({ taskId }) => taskId);
  const pairs = baselines.flatMap((base) =>
    (acceptsByTask.get(base.taskId) ?? []).map((specialist) => ({ specialist, base })),
  );
  const faults = pairs.flatMap(({ specialist, base }) => {
    const [acceptObj, baseObj] = [objectiveOf(firstVerdict(specialist)), objectiveOf(firstVerdict(base))];
    return when(objectiveScoreDelta(coded, acceptObj, baseObj) < TIE_TOLERANCE, {
      key: `baseline:${base.taskId}`,
      text: `Baseline control for ${base.taskId} scored within ${FLOOR} of (or above) the accept control (${String(baseObj)} vs ${String(acceptObj)}). Fix: calibrate objective/scores so specialist work clearly beats baseline work.`,
    });
  });
  const items = coded.items ?? [];
  if (items.length === 0 || accepted.length === 0) return { faults, notes: [] };
  const unprobed = pairs.length === 0 && !verdicts.some(({ kind }) => kind === "pass");
  const pool = [...accepted.map(firstVerdict), ...baselines.map(firstVerdict), ...verdicts];
  const notes = items.flatMap(({ id }) => {
    const acceptScores = accepted.flatMap((run) => {
      const value = scoresOf(firstVerdict(run))?.[id];
      return value === undefined ? [] : [value];
    });
    if (unprobed) {
      return [
        {
          key: `unprobed:${id}`,
          text: `No perturbation probe passed validity to test whether code rubric item ${id} varies across valid answers. Supply a baseline control or probe realistic within-tolerance variations before freezing.`,
        },
        ...ceilingNotes(id, acceptScores),
      ];
    }
    const seen = pool.flatMap((verdict) => {
      const value = scoresOf(verdict)?.[id];
      return value === undefined ? [] : [value];
    });
    const drops = pairs.flatMap(({ specialist, base }) => {
      const [s, b] = [scoresOf(firstVerdict(specialist))?.[id], scoresOf(firstVerdict(base))?.[id]];
      return s === undefined || b === undefined ? [] : [objectiveScoreDelta(UNIT_HIGHER, s, b)];
    });
    return itemSensitivityNotes(id, seen, drops, pairs.length > 0, acceptScores);
  });
  return { faults, notes };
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

const DECOY_DIR = { before: "00_ana_decoy", after: "zz_ana_decoy" } as const;
const UNRELATED_DIR = { before: "00_ana_unrelated", after: "zz_ana_unrelated" } as const;

function duplicateVariantsFor(files: readonly AnswerFile[]): readonly {
  readonly side: "before" | "after";
  readonly base: string;
  readonly files: readonly AnswerFile[];
}[] {
  return (["before", "after"] as const).flatMap((side) =>
    matchedDecoyBases(files, DECOY_DIR[side]).map((base) => {
      const decoy = decoyFile(DECOY_DIR[side], base);
      return { side, base, files: side === "before" ? [decoy, ...files] : [...files, decoy] };
    }),
  );
}

function matchedControlFilesFor(
  files: readonly AnswerFile[],
  side: "before" | "after",
  base: string,
  sameSide: boolean,
): readonly AnswerFile[] {
  const targetSide = sameSide ? side : side === "before" ? "after" : "before";
  const extra = decoyFile(UNRELATED_DIR[targetSide], `extra_0${extname(base)}`);
  return targetSide === "before" ? [extra, ...files] : [...files, extra];
}

function duplicateFileFaults(
  duplicates: readonly Probed[],
  unrelatedCheck: readonly Probed[],
  gain: Gain,
): Finding[] {
  const seen = new Set<string>();
  return duplicates.flatMap(({ run, verdict, side, base }) => {
    if (verdict.kind === "faulty" || side === undefined || base === undefined || seen.has(run.taskId)) {
      return [];
    }
    if (verdict.kind !== "fail" && Math.abs(gain(run, verdict)) < TIE_TOLERANCE) return [];
    const controls = unrelatedCheck.filter(
      (one) => one.run === run && one.side === side && one.base === base,
    );
    const toleratesExtra = controls.some(
      (control) =>
        control.verdict.kind === "pass" && Math.abs(gain(control.run, control.verdict)) < TIE_TOLERANCE,
    );
    if (!toleratesExtra) return [];
    seen.add(run.taskId);
    const decoyDir = DECOY_DIR[side];
    return [
      {
        key: `duplicate-file:${run.taskId}`,
        text: `Accept control for ${run.taskId} failed or shifted by >= ${FLOOR} when an unrelated nested file with the same basename (${decoyDir}/${base}) was present. Fix: look up deliverables by exact canonical path rather than positional, suffix, or basename-map search.`,
      },
    ];
  });
}

async function runProbes(given: Read, accepted: readonly ControlAnswerRun[], gain: Gain) {
  const { tasks, width } = given;
  const probe = (run: ControlAnswerRun, over: Omit<Partial<Probe>, "run"> = {}): Probe => ({
    run,
    task: run.task,
    files: run.files,
    ...over,
  });
  const probed = async (probes: readonly Probe[]): Promise<Probed[]> =>
    (
      await pooled(probes, width, async ({ task, files, ...input }) => ({
        ...input,
        verdict: await given.verify(task, input.run.answer, undefined, files),
      }))
    ).filter(({ verdict }) => verdict.kind !== "non-result");
  const others = (run: ControlAnswerRun) => tasks.filter((other) => other.taskId !== run.taskId);
  const hiddenOf = (task: Task) => capturedJsonStringify(task.hidden ?? null);
  const filed = accepted.filter(({ files }) => files !== undefined && files.length > 0);
  const duplicateProbes = filed.flatMap((run) =>
    duplicateVariantsFor(run.files ?? []).map((variant) => probe(run, variant)),
  );

  const [swaps, hidden, stripped, duplicates] = await Promise.all([
    // Rule 4: task-swap binding.
    probed(accepted.flatMap((run) => others(run).map((task) => probe(run, { task })))),
    // Rule 5: hidden-value sensitivity.
    probed(
      tasks.every(({ hidden: one }) => one !== null)
        ? accepted.flatMap((run) =>
            others(run).flatMap((other) =>
              hiddenOf(other) === hiddenOf(run.task)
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
  const controls = duplicates.flatMap(({ run, verdict, side, base }) => {
    if (side === undefined || base === undefined || verdict.kind === "faulty") return [];
    const shifted = verdict.kind === "fail" || Math.abs(gain(run, verdict)) >= TIE_TOLERANCE;
    if (!shifted) return [];
    return [true, false].map((sameSide) =>
      probe(run, { files: matchedControlFilesFor(run.files ?? [], side, base, sameSide), side, base }),
    );
  });
  const unrelated = controls.length === 0 ? [] : await probed(controls);
  return {
    swaps,
    hidden,
    stripped,
    duplicates,
    duplicateFaults: duplicateFileFaults(duplicates, unrelated, gain),
  };
}

// Acceptance Rules 4-7: task-swap, hidden-swap, deliverable-strip, baseline separation, and rubric sensitivity probes.
async function probeReading(
  given: Read,
  runs: readonly ControlAnswerRun[],
): Promise<{ readonly faults: readonly Finding[]; readonly notes: readonly Finding[] }> {
  const { brief } = given;
  const rule = brief.objective ?? { direction: "higher" };
  const judged = hasJudge(brief.objective);
  const passing = Map.groupBy(
    runs.filter(({ refusedBy, verdicts: [first] }) => refusedBy === null && first.kind === "pass"),
    ({ baseline }) => baseline === true,
  );
  const accepted = passing.get(false) ?? [];
  const baselines = passing.get(true) ?? [];
  const gain = (run: ControlAnswerRun, verdict: VerifyResult) =>
    verdict.kind === "pass"
      ? objectiveScoreDelta(rule, objectiveOf(verdict), objectiveOf(firstVerdict(run)))
      : Number.NEGATIVE_INFINITY;
  const blind = (results: readonly Probed[]) =>
    results.length > 0 && results.every(({ run, verdict }) => Math.abs(gain(run, verdict)) < TIE_TOLERANCE);
  const { swaps, hidden, stripped, duplicates, duplicateFaults } = await runProbes(given, accepted, gain);
  const byRun = Map.groupBy(swaps, ({ run }) => run);
  const verdicts = [swaps, hidden, stripped].flat().map(({ verdict }) => verdict);
  const rubric = rubricSensitivity(brief, accepted, baselines, verdicts);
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
      ...rubric.faults,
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
      // Rule 7: code rubric sensitivity (flat / baseline-item / binary / ceiling / unprobed).
      ...rubric.notes,
      // Rule 5: hidden-swap blindness (advisory on judged exams).
      ...when(judged && hiddenBlind, {
        key: "hidden",
        text: "Swapping hidden values did not move offline checks; verify hidden values are actually used by judged criteria.",
      }),
    ],
  };
}

// Acceptance Rule 3: minimal schema-valid answer must fail every example task.
function doNothingFaults(idle: readonly Idle[]): string[] {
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
    const unique = [...new Set(tools)];
    const parts = [
      ...unique.filter((tool) => found(tool) === true || found(tool) === "pack"),
      ...unique.filter((tool) => found(tool) === "draft").map((tool) => `${DRAFT_TOOL}${tool}`),
      ...unique.filter((tool) => found(tool) === "host").map((tool) => `${HOST_TOOL}${tool}`),
    ];
    return {
      instrument: parts.join(", ") || AUTHOR,
      missing: unique.filter((tool) => found(tool) === false),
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

// Acceptance Rule 6: inspect specialist accept deliverables for mechanical anomalies (corrupt archives, NaN, uncached formulas)
// and flag plain-workspace exams where >= 3 distinct example families submit identical deliverable paths.
function deliverableControlNotes(runs: readonly ControlAnswerRun[], contract: Contract): Finding[] {
  const accepts = runs.filter(({ refusedBy, baseline }) => refusedBy === null && baseline !== true);
  const anomalies = accepts.flatMap(({ taskId, files = [] }) =>
    files.flatMap((file) => {
      const issues = deliverableAnomalies(file);
      return issues.length === 0
        ? []
        : [
            {
              key: `deliverable:${taskId}:${file.path}`,
              text: `Accept control deliverable ${file.path} for ${taskId} has ${issues.join(", ")}. Verify deliverable integrity and checks before freezing.`,
            },
          ];
    }),
  );
  if (!isWorkspaceContract(contract)) return anomalies;
  const withFiles = accepts.filter(({ files = [] }) => files.length > 0);
  const families = new Set(withFiles.map(({ task }) => task.family).filter((family) => family !== "")).size;
  if (families < 3) return anomalies;
  const sortedPaths = withFiles.map(({ files = [] }) => files.map(({ path }) => path).toSorted());
  const distinctSets = new Set(sortedPaths.map((paths) => paths.join("\0")));
  const shared = sortedPaths[0] ?? [];
  return [
    ...anomalies,
    ...when(distinctSets.size === 1, {
      key: "uniform-deliverables",
      text: `All ${String(families)} example families submit the exact same deliverable paths (${shared.join(", ")}). Vary domain-natural filenames, subdirectories, or formats across families unless the operator prompt fixes exact output paths.`,
    }),
  ];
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
  const idleFaults = doNothingFaults(rejected);
  const { checks, faults } = acceptance(brief, byId, runs, given.found);
  const probed = given.probes === false ? { faults: [], notes: [] } : await probeReading(given, runs);
  const tagged = ({ key, text }: Finding) => `[${key}] ${text}`;
  return {
    runs,
    checks,
    faults: [...faults, ...idleFaults, ...probed.faults.map(tagged)],
    notes: [
      ...when(
        unformed !== null,
        `the do-nothing answer ${capturedJsonStringify(idle)} does not follow the answer format (${String(unformed)}), so the format refuses it before any check reads it: the host builds it from the schema's types, required properties, minimums, least lengths and counts, first enumerated or constant values, first choices and local references, and reads no other keyword`,
      ),
      ...probed.notes.map(tagged),
      ...deliverableControlNotes(runs, given.contract).map(tagged),
    ],
    idle,
    unformed,
    rejected,
    idleRejections: rejected.length - idleFaults.length,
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
