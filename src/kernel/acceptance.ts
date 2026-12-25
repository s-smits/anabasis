// Comments are allowed in this file (exempt from ana/no-comments in .oxlintrc.json) so each acceptance rule stays explicit beside its code.
// Exam acceptance rules verified before freezing a drafted exam (`readChecker`, Rules 1-7)
// and across campaign admissions/continuity (Rules 8-9):
//   Rule 1  Control determinism & expected verdict (`controlFault`)
//   Rule 2  Check, objective & declared-tool coverage (`acceptance`)
//   Rule 3  Do-nothing schema rejection (`doNothingAnswer`, `readChecker`)
//   Rule 4  Task-swap binding (`probeReading` -> `[unbound:<taskId>]`)
//   Rule 5  Hidden-value sensitivity (`probeReading` -> `[hidden]`)
//   Rule 6  Deliverable binding & integrity (`probeReading` -> `[files]`, `[unchecked-file:*]`, `readChecker` -> `[deliverable:*]`)
//   Rule 7  Baseline validity & rubric sensitivity (`rubricSensitivity` -> `[baseline:*]`, `[flat:*]`, `[baseline-item:*]`, `[binary:*]`, `[ceiling:*]`, `[unprobed:*]`)
//   Rule 8  Instrument & judge admission (`authoredFaults`, `unadmitted`)
//   Rule 9  Frozen contract & checker continuity (`frozenChecker`, `departure`)
import { capturedJsonStringify, resolveJsonPointer } from "../meta/json-runtime.ts";
import {
  asRecord,
  asString,
  asStrings,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
  numberOf,
  textOf,
  typeName,
} from "../meta/json-shape.ts";
import { basename, extname, isSafePathSegment } from "../meta/path.ts";
import { pooled } from "../meta/subprocess.ts";
import { hashJsonValue } from "../meta/digest.ts";
import { plural } from "../meta/text.ts";
import type { AnswerFile } from "./answer-files.ts";
import { objectiveScoreDelta, TIE_TOLERANCE } from "./compare.ts";
import {
  answerFormatFault,
  codeObjective,
  type Contract,
  contractHash,
  hasJudge,
  isWorkspaceContract,
} from "./contract.ts";
import { deliverableAnomalies } from "./extract.ts";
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
  remembering,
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

export const liveChecker = (contract: Contract, tree: VerifierTree) => ({
  contract: contractHash(contract),
  checks: hashJsonValue(checkProgramVersion(tree.checks)),
  tools: verifierToolsDigest(tree),
});

export const checkerDigest = ({ contract, checks, tools }: Checker): string =>
  hashJsonValue({ contract, checks, tools: tools ?? null });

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

function sameHiddenSchema(left: JsonValue | undefined, right: JsonValue | undefined): boolean {
  const [a, b] = [asRecord(left), asRecord(right)];
  if (a !== null && b !== null) {
    const [ka, kb] = [Object.keys(a).toSorted(), Object.keys(b).toSorted()];
    return ka.length === kb.length && ka.every((key, at) => key === kb[at]);
  }
  return typeName(left) === typeName(right);
}

const NO_FILES: readonly AnswerFile[] = [];
const when = <T>(holds: boolean, one: T): T[] => (holds ? [one] : []);

type SmallestFn = (inner: JsonValue | undefined) => JsonValue;
const DO_NOTHING_BY_TYPE: Readonly<Record<string, (held: JsonObject, smallest: SmallestFn) => JsonValue>> = {
  object: (held, smallest) => {
    const props = asRecord(held.properties) ?? {};
    const req = asStrings(held.required);
    return Object.fromEntries(req.map((name) => [name, smallest(props[name])]));
  },
  array: (held, smallest) => Array.from({ length: numberOf(held.minItems) }, () => smallest(held.items)),
  string: (held) => "x".repeat(numberOf(held.minLength)),
  number: (held) =>
    isNumber(held.minimum) ? held.minimum : isNumber(held.exclusiveMinimum) ? held.exclusiveMinimum + 1 : 0,
  boolean: () => false,
};

// Acceptance Rule 3: synthesise the minimal schema-valid answer so checks must reject empty work.
function doNothingAnswer(
  schema: JsonValue | undefined,
  root: JsonValue | undefined = schema,
  following: readonly string[] = [],
): JsonValue {
  const held = asRecord(schema);
  if (held === null) return null;
  const smallest: SmallestFn = (inner) => doNothingAnswer(inner, root, following);
  if (isString(held.$ref) && held.$ref.startsWith("#")) {
    return following.includes(held.$ref)
      ? null
      : doNothingAnswer(asRecord(resolveJsonPointer(root, held.$ref.slice(1))), root, [
          ...following,
          held.$ref,
        ]);
  }
  if (held.const !== undefined) return held.const;
  if (Array.isArray(held.enum)) return held.enum[0] ?? null;
  const choice = [held.anyOf, held.oneOf].find((options) => Array.isArray(options));
  if (Array.isArray(choice)) return smallest(choice[0]);
  const rawType = Array.isArray(held.type) ? held.type[0] : held.type;
  const kind = rawType === "integer" ? "number" : textOf(rawType);
  return DO_NOTHING_BY_TYPE[kind]?.(held, smallest) ?? null;
}

const UNIT_HIGHER = { direction: "higher", scale: "unit" } as const;
const SPECIALIST_CEILING = 0.8;
const PROBES_AT_ONCE = 4;
const SIDES = ["before", "after"] as const;
type Side = (typeof SIDES)[number];
const decoyDir = (side: Side, kind: "decoy" | "unrelated") =>
  `${side === "before" ? "00" : "zz"}_ana_${kind}`;
const firstVerdict = ({ verdicts: [first] }: ControlAnswerRun) => first;

const ceilingNote = (id: string, acceptScores: readonly number[]): string[] => {
  const peak = acceptScores.length === 0 ? null : Math.max(...acceptScores);
  return when(
    peak !== null && peak < SPECIALIST_CEILING,
    `[ceiling:${id}] Code rubric item ${id} peaked at ${String(peak)} across specialist accept controls (< ${String(SPECIALIST_CEILING)} on [0, 1]). Verify that nonlinear scaling (such as 1/(1+r)) or irreducible single-draw noise is not compressing reachable headroom.`,
  );
};

function itemSensitivityNotes(
  id: string,
  seen: readonly number[],
  drops: readonly number[],
  hasPairs: boolean,
  acceptScores: readonly number[],
): string[] {
  const span = objectiveScoreDelta(UNIT_HIGHER, Math.max(...seen), Math.min(...seen));
  const [pairSpan, maxDrop] = [Math.max(...drops.map(Math.abs)), Math.max(...drops)];
  const flatDetail = hasPairs
    ? pairSpan >= 0 && pairSpan < TIE_TOLERANCE
      ? `(max ${String(pairSpan)}) across ${plural(drops.length, "paired control")}`
      : null
    : seen.length >= 2 && span < TIE_TOLERANCE
      ? `(near ${String(Math.min(...seen))}) across ${String(seen.length)} probes`
      : null;
  const binaryOnly =
    seen.length >= 4 &&
    span >= TIE_TOLERANCE &&
    seen.every((value) => value <= TIE_TOLERANCE || value >= 1 - TIE_TOLERANCE);
  return [
    ...when(
      flatDetail !== null,
      `[flat:${id}] Code rubric item ${id} varied by < ${FLOOR} ${flatDetail ?? ""}. Fix: ensure ${id} discriminates quality across controls and perturbations.`,
    ),
    ...when(
      hasPairs && pairSpan >= TIE_TOLERANCE && maxDrop < TIE_TOLERANCE,
      `[baseline-item:${id}] Code rubric item ${id} never favoured specialist over baseline by >= ${FLOOR} across ${plural(drops.length, "paired control")} (max drop ${String(maxDrop)}). Verify whether ${id} reflects a trade-off or an inverted item.`,
    ),
    ...when(
      binaryOnly,
      `[binary:${id}] Code rubric item ${id} stayed within ${FLOOR} of 0 or 1 across ${String(seen.length)} probes. Fix: use smooth partial credit on [0, 1] instead of a binary cliff.`,
    ),
    ...ceilingNote(id, acceptScores),
  ];
}

// Acceptance Rule 7: enforce aggregate baseline separation (allowing per-item trade-offs) and flag
// code rubric items that stay flat, never favour specialist across paired controls, collapse to 0/1 cliffs,
// cap specialist controls below SPECIALIST_CEILING, or go unprobed.
function rubricSensitivity(
  brief: Brief,
  accepted: readonly ControlAnswerRun[],
  baselines: readonly ControlAnswerRun[],
  verdicts: readonly VerifyResult[],
): { readonly faults: readonly string[]; readonly notes: readonly string[] } {
  const coded = codeObjective(brief.objective);
  if (coded === undefined) return { faults: [], notes: [] };
  const acceptsByTask = Map.groupBy(accepted, ({ taskId }) => taskId);
  const baselinesByTask = Map.groupBy(baselines, ({ taskId }) => taskId);
  const pairs = baselines.flatMap((base) =>
    (acceptsByTask.get(base.taskId) ?? []).map((specialist) => ({ specialist, base })),
  );
  const faults = pairs.flatMap(({ specialist, base }) => {
    const [acceptObj, baseObj] = [objectiveOf(firstVerdict(specialist)), objectiveOf(firstVerdict(base))];
    return when(
      objectiveScoreDelta(coded, acceptObj, baseObj) < TIE_TOLERANCE,
      `[baseline:${base.taskId}] Baseline control for ${base.taskId} scored within ${FLOOR} of (or above) the accept control (${String(baseObj)} vs ${String(acceptObj)}). Fix: leave the solver a decision on which specialist work clearly beats it, never a weaker baseline.`,
    );
  });
  const interior =
    coded.scale === "unit" && coded.direction === "higher"
      ? [...baselinesByTask].flatMap(([taskId, candidates]) => {
          const vals = candidates.map((run) => objectiveOf(firstVerdict(run)));
          return when(
            !vals.some((v) => v !== null && v > 0.05 && v < 0.95),
            `[baseline-interior:${taskId}] Baseline control for ${taskId} scored ${String(vals[0])}, outside 0.05 to 0.95. Above it, the strongest ordinary answer already solves the example by code. Below it, a tight cutoff may hide how good the work is: consider a smooth linear span.`,
          );
        })
      : [];
  const items = coded.items ?? [];
  if (items.length === 0 || accepted.length === 0) return { faults, notes: interior };
  const unprobed = pairs.length === 0 && !verdicts.some(({ kind }) => kind === "pass");
  const pool = [...accepted.map(firstVerdict), ...baselines.map(firstVerdict), ...verdicts];
  const notes = items.flatMap(({ id }) => {
    const acceptScores = accepted.flatMap((run) => scoresOf(firstVerdict(run))?.[id] ?? []);
    if (unprobed) {
      return [
        `[unprobed:${id}] No perturbation probe passed validity to test whether code rubric item ${id} varies across valid answers. Supply a baseline control or probe realistic within-tolerance variations before freezing.`,
        ...ceilingNote(id, acceptScores),
      ];
    }
    const seen = pool.flatMap((verdict) => scoresOf(verdict)?.[id] ?? []);
    const drops = pairs.flatMap(({ specialist, base }) => {
      const [s, b] = [scoresOf(firstVerdict(specialist))?.[id], scoresOf(firstVerdict(base))?.[id]];
      return s === undefined || b === undefined ? [] : [objectiveScoreDelta(UNIT_HIGHER, s, b)];
    });
    return itemSensitivityNotes(id, seen, drops, pairs.length > 0, acceptScores);
  });
  return { faults, notes: [...interior, ...notes] };
}

type BaseProbe = {
  readonly run: ControlAnswerRun;
  readonly task: Task;
  readonly answer?: JsonValue;
  readonly files: readonly AnswerFile[] | undefined;
};
type Probe =
  | (BaseProbe & { readonly kind: "swap" })
  | (BaseProbe & { readonly kind: "stripped" })
  | (BaseProbe & { readonly kind: "hidden"; readonly sameSchema: boolean })
  | (BaseProbe & { readonly kind: "single"; readonly omittedPath: string })
  | (BaseProbe & { readonly kind: "duplicate"; readonly side: Side; readonly base: string });
type Probed<P extends BaseProbe = Probe> = P & { readonly verdict: VerifyResult };
type Unchanged = (probe: Probed<BaseProbe>) => boolean;

const withDecoy = (files: readonly AnswerFile[], side: Side, dir: string, name: string): AnswerFile[] => {
  const decoy: AnswerFile = {
    path: `${dir}/${name}`,
    base64: Buffer.from("_ana_decoy_corrupt\n").toString("base64"),
    text: "_ana_decoy_corrupt\n",
  };
  return side === "before" ? [decoy, ...files] : [...files, decoy];
};

function singleFileOmissions(
  run: { readonly answer: JsonValue; readonly files?: readonly AnswerFile[] },
  workspace: boolean,
): { readonly files: readonly AnswerFile[]; readonly answer?: JsonValue; readonly omittedPath: string }[] {
  const files = run.files ?? [];
  if (files.length <= 1) return [];
  const rec = asRecord(run.answer);
  return files.map((target, at) => {
    const next = files.filter((_, i) => i !== at);
    const nextAnswer =
      workspace && Array.isArray(rec?.files)
        ? { ...rec, files: next.map(({ path }) => path).toSorted() }
        : undefined;
    return { files: next, ...keyIfDefined("answer", nextAnswer), omittedPath: target.path };
  });
}

const withinGap = (
  rule: { readonly direction: "lower" | "higher"; readonly scale?: "unit" } | undefined,
  baseline: number | null | undefined,
  other: VerifyResult,
  twoSided = false,
): boolean => {
  if (other.kind !== "pass") return false;
  const delta = objectiveScoreDelta(rule ?? { direction: "higher" }, baseline, objectiveOf(other));
  return (twoSided ? Math.abs(delta) : delta) < TIE_TOLERANCE;
};

export async function probeWitnessFiles(input: {
  readonly contract: Contract;
  readonly verify: Verifier;
  readonly task: Task;
  readonly witness: { readonly answer: JsonValue; readonly files?: readonly AnswerFile[] };
  readonly verdict: VerifyResult;
  readonly signal: AbortSignal;
}): Promise<{
  readonly fault: string | null;
  readonly retry: string | null;
  readonly notes: readonly string[];
}> {
  const { contract, verify, task, witness, verdict, signal } = input;
  if (!isWorkspaceContract(contract) || (witness.files ?? []).length === 0)
    return { fault: null, retry: null, notes: [] };
  const coded = codeObjective(contract.objective);
  const stillPasses = (other: VerifyResult) => withinGap(coded, objectiveOf(verdict), other);
  const empty = await verify(task, { files: [] }, signal, []);
  if (empty.kind === "non-result") return { fault: null, retry: empty.reason, notes: [] };
  if (empty.kind === "pass")
    return {
      fault: `[files:${task.taskId}] A submission without any file passes the checks. They are frozen, so give the hidden value the required files in the form they read.`,
      retry: null,
      notes: [],
    };
  const probed = await pooled(singleFileOmissions(witness, true), PROBES_AT_ONCE, async (probe) => ({
    probe,
    res: await verify(task, probe.answer ?? witness.answer, signal, probe.files),
  }));
  const nonResult = probed.find(({ res }) => res.kind === "non-result");
  if (nonResult?.res.kind === "non-result") return { fault: null, retry: nonResult.res.reason, notes: [] };
  const notes = probed.flatMap(({ probe, res }) =>
    when(
      stillPasses(res),
      `[unchecked-file:${task.taskId}:${probe.omittedPath}] Removing ${probe.omittedPath} left checks passing without losing ${FLOOR}; if this file is required, check its presence and non-empty content.`,
    ),
  );
  return { fault: null, retry: null, notes };
}

async function runProbes(given: Read, accepted: readonly ControlAnswerRun[], unchanged: Unchanged) {
  const { tasks, width } = given;
  const verify = remembering(given.verify);
  const runBatch = async <P extends BaseProbe>(probes: readonly P[]): Promise<Probed<P>[]> =>
    (
      await pooled(probes, width, async (probe) => ({
        ...probe,
        verdict: await verify(probe.task, probe.answer ?? probe.run.answer, undefined, probe.files),
      }))
    ).filter(({ verdict }) => verdict.kind !== "non-result");
  const others = (run: ControlAnswerRun) => tasks.filter((other) => other.taskId !== run.taskId);
  const hiddenOf = (task: Task) => capturedJsonStringify(task.hidden ?? null);
  const filed = accepted.filter(({ files }) => files !== undefined && files.length > 0);
  const workspace = isWorkspaceContract(given.contract);
  const duplicateProbes: Probe[] = filed.flatMap((run) => {
    const files = run.files ?? [];
    const existing = new Set(files.map(({ path }) => path));
    const bases = [...new Set(files.map(({ path }) => basename(path)))];
    return SIDES.flatMap((side) => {
      const dir = decoyDir(side, "decoy");
      return bases
        .filter((base) => !existing.has(`${dir}/${base}`))
        .map((base) => ({
          kind: "duplicate" as const,
          run,
          task: run.task,
          side,
          base,
          files: withDecoy(files, side, dir, base),
        }));
    });
  });
  const primary = await runBatch<Probe>([
    ...accepted.flatMap((run) =>
      others(run).map((task) => ({ kind: "swap" as const, run, task, files: run.files })),
    ),
    ...(tasks.every(({ hidden }) => hidden !== null)
      ? accepted.flatMap((run) =>
          others(run)
            .filter((other) => hiddenOf(other) !== hiddenOf(run.task))
            .map((other) => ({
              kind: "hidden" as const,
              run,
              task: { ...run.task, hidden: other.hidden },
              files: run.files,
              sameSchema: sameHiddenSchema(other.hidden, run.task.hidden),
            })),
        )
      : []),
    ...filed.map((run) => ({ kind: "stripped" as const, run, task: run.task, files: NO_FILES })),
    ...filed.flatMap((run) =>
      singleFileOmissions(run, workspace).map((probe) => ({
        kind: "single" as const,
        run,
        task: run.task,
        ...probe,
      })),
    ),
    ...duplicateProbes,
  ]);
  const byKind = <K extends Probe["kind"]>(kind: K) =>
    primary.filter((p): p is Probed<Extract<Probe, { readonly kind: K }>> => p.kind === kind);
  const [swaps, hidden, stripped, singleStripped, duplicates] = [
    byKind("swap"),
    byKind("hidden"),
    byKind("stripped"),
    byKind("single"),
    byKind("duplicate"),
  ];
  const tripped = duplicates.filter((probe) => probe.verdict.kind !== "faulty" && !unchanged(probe));
  const unrelated = await runBatch(
    tripped.flatMap((origin) =>
      SIDES.map((side) => ({
        origin,
        run: origin.run,
        task: origin.task,
        files: withDecoy(
          origin.run.files ?? [],
          side,
          decoyDir(side, "unrelated"),
          `extra_0${extname(origin.base)}`,
        ),
      })),
    ),
  );
  const seenDup = new Set<string>();
  const duplicateFaults = unrelated.flatMap((probe) => {
    const { run, side, base } = probe.origin;
    if (seenDup.has(run.taskId) || !unchanged(probe)) return [];
    seenDup.add(run.taskId);
    return [
      `[duplicate-file:${run.taskId}] Accept control for ${run.taskId} failed or shifted by >= ${FLOOR} when an unrelated nested file with the same basename (${decoyDir(side, "decoy")}/${base}) was present. Fix: look up deliverables by exact canonical path rather than positional, suffix, or basename-map search.`,
    ];
  });
  return { swaps, hidden, stripped, singleStripped, duplicates, duplicateFaults };
}

// Acceptance Rules 4-7: task-swap, hidden-swap, deliverable-strip, baseline separation, and rubric sensitivity probes.
async function probeReading(
  given: Read,
  runs: readonly ControlAnswerRun[],
): Promise<{ readonly faults: readonly string[]; readonly notes: readonly string[] }> {
  const { brief } = given;
  const passing = Map.groupBy(
    runs.filter(({ refusedBy, verdicts: [first] }) => refusedBy === null && first.kind === "pass"),
    ({ baseline }) => baseline === true,
  );
  const accepted = passing.get(false) ?? [];
  const baselines = passing.get(true) ?? [];
  const coded = codeObjective(brief.objective);
  const judged = hasJudge(brief.objective);
  const judgeOnly = judged && coded === undefined;
  const unchanged: Unchanged = ({ run, verdict }) =>
    withinGap(brief.objective, objectiveOf(firstVerdict(run)), verdict, true);
  const blind = (results: readonly Probed[]) => results.length > 0 && results.every(unchanged);
  const { swaps, hidden, stripped, singleStripped, duplicates, duplicateFaults } = await runProbes(
    given,
    accepted,
    unchanged,
  );
  const byRun = Map.groupBy(swaps, ({ run }) => run);
  const ownScore = new Map(accepted.map((r) => [r.taskId, objectiveOf(firstVerdict(r))] as const));
  const unboundSwap = (run: ControlAnswerRun) => {
    const own = byRun.get(run) ?? [];
    return (
      own.length > 0 && own.every(({ task, verdict }) => withinGap(coded, ownScore.get(task.taskId), verdict))
    );
  };
  const singleByRun = Map.groupBy(singleStripped, ({ run }) => run);
  const verdicts = [swaps, hidden, stripped, singleStripped].flat().map(({ verdict }) => verdict);
  const rubric = rubricSensitivity(brief, accepted, baselines, verdicts);
  const seenFaults = new Set<string>();
  const faultyFrom = (groups: readonly (readonly [string, readonly Probed[]])[]): string[] =>
    groups.flatMap(([kind, group]) =>
      group.flatMap(({ verdict }) => {
        if (verdict.kind !== "faulty") return [];
        const tag = `[probe-faulty:${kind}:${verdict.check}]`;
        if (seenFaults.has(tag)) return [];
        seenFaults.add(tag);
        return [
          `${tag} Check ${verdict.check} faulted during ${kind} probe (${verdict.reason}). Fix: return false (for checks) or the worst-case score (for objective/scores) when expected fields, keys, or files are missing or mismatched instead of throwing or falling back by position.`,
        ];
      }),
    );
  const probeFaults = faultyFrom([
    ["task-swap", swaps],
    ["stripped-files", stripped],
    ["stripped-single-file", singleStripped],
    ["duplicate-file", duplicates],
    ["hidden-swap", hidden.filter(({ sameSchema }) => sameSchema)],
  ]);
  const hiddenFaultNotes = faultyFrom([["hidden-swap", hidden.filter(({ sameSchema }) => !sameSchema)]]);
  const unbound = accepted.filter(unboundSwap);
  const hiddenBlind = blind(hidden);
  return {
    faults: [
      ...probeFaults,
      ...duplicateFaults,
      ...rubric.faults,
      ...(judgeOnly
        ? []
        : unbound.map(
            ({ taskId }) =>
              `[unbound:${taskId}] Accept control for ${taskId} passed every other example task${coded === undefined ? "" : ` without losing ${FLOOR} on the objective`}. Fix: bind checks${coded === undefined ? "" : " or code scoring"} to publicTask/hidden so another task's answer ${coded === undefined ? "fails" : "loses credit"}.`,
          )),
      ...when(
        !judged && hiddenBlind,
        `[hidden] Swapping hidden values across examples left every accept control passing within ${FLOOR} of its objective. Fix: read request.hidden in checks or code objective, or set hidden: null if unused.`,
      ),
      ...when(
        blind(stripped),
        `[files] Removing all deliverable files left every accept control passing within ${FLOOR} of its objective. Fix: verify required request.files in checks/objective, or drop deliverable files from the contract.`,
      ),
    ],
    notes: [
      ...hiddenFaultNotes,
      ...accepted.flatMap((run) =>
        [
          ...new Set((singleByRun.get(run) ?? []).filter(unchanged).map(({ omittedPath }) => omittedPath)),
        ].map(
          (path) =>
            `[unchecked-file:${run.taskId}:${path}] Removing deliverable ${path} from ${run.taskId} left checks passing within ${FLOOR} of its objective. If the task requires this file, verify its presence and non-empty content independently of any judgement of quality.`,
        ),
      ),
      ...(judgeOnly
        ? unbound.map(
            ({ taskId }) =>
              `[unbound:${taskId}] Accept control for ${taskId} passed validity on every other example task; verify checks enforce task-specific public rules.`,
          )
        : []),
      ...rubric.notes,
      ...when(
        judged && hiddenBlind,
        "[hidden] Swapping hidden values did not move offline checks; verify hidden values are actually used by judged criteria.",
      ),
    ],
  };
}

// Acceptance Rule 1: each control is deterministic across two runs and matches its expected verdict.
function controlFault({
  taskId,
  refusedBy,
  baseline,
  verdicts: [first, second],
}: ControlAnswerRun): string | null {
  const named = `${baseline === true ? "Baseline" : refusedBy === null ? "Accept" : "Reject"} control for ${taskId}`;
  if (spelled(first) !== spelled(second))
    return `${named} returned ${spelled(first)} then ${spelled(second)} on identical input. Fix: remove non-determinism from the check program.`;
  if (refusedBy === null)
    return first.kind === "pass"
      ? null
      : `${named} failed (${spelled(first)}${formatFailureDetails(first)}). Fix: repair the ${baseline === true ? "baseline" : "accept"} control or over-strict check.`;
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
    const missing: string[] = [];
    const byKind: Record<"pack" | "draft" | "host", string[]> = { pack: [], draft: [], host: [] };
    const prefix = { pack: "", draft: DRAFT_TOOL, host: HOST_TOOL } as const;
    for (const tool of new Set(tools)) {
      const kind = found(tool);
      if (kind === false) missing.push(tool);
      else {
        const bucket = kind === true ? "pack" : kind;
        byKind[bucket].push(`${prefix[bucket]}${tool}`);
      }
    }
    return { instrument: [...byKind.pack, ...byKind.draft, ...byKind.host].join(", ") || AUTHOR, missing };
  };
  const blocked = (verdict: VerifyResult, id: string) =>
    verdict.kind === "fail" && verdict.blocking.includes(id);
  const zero = { refused: 0, named: 0, caught: 0 } as const;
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
      const refused = seen.filter(({ verdict }) => blocked(verdict, id));
      const naming = runs.filter((run) => run.refusedBy === id);
      return {
        id,
        ...toolInfo(requiredToolsOf(execution)),
        passed: seen.length - refused.length,
        refused: refused.length,
        named: naming.length,
        caught: naming.filter(({ verdicts: [first] }) => blocked(first, id)).length,
      };
    }),
    ...when(codeObjective(brief.objective) !== undefined, {
      id: OBJECTIVE.id,
      ...toolInfo(brief.objectiveTools ?? []),
      passed: graded.filter(({ verdict }) => objectiveOf(verdict) !== null).length,
      ...zero,
    }),
  ];
  const unrun = new Map<string, string>();
  for (const { verdict } of graded) {
    const fault = faultyOf(verdict);
    if (fault !== null && !unrun.has(fault.check)) unrun.set(fault.check, fault.reason);
  }
  const faults = [
    ...runs.flatMap((run) => controlFault(run) ?? []),
    ...checks.flatMap(({ id, missing, passed, refused, caught }) => {
      const err = unrun.get(id);
      const isObj = id === OBJECTIVE.id;
      const own =
        err !== undefined
          ? [
              isObj
                ? `${id} could not be measured on a valid answer: ${err}`
                : `${id} could not run on an answer, so what it refuses and passes is not read: ${err}`,
            ]
          : isObj
            ? when(passed === 0, `${id} has measured nothing in this reading`)
            : [
                ...when(refused === 0, `${id} has refused nothing in this reading`),
                ...when(passed === 0, `${id} has let nothing pass in this reading`),
                ...when(refused > 0 && caught === 0, `${id} has refused no reject control that names it`),
              ];
      return [
        ...missing.map((tool) => `${id} names ${tool}, which is not on the verifier's tool path`),
        ...own,
      ];
    }),
  ];
  const judged = (brief.objective?.items ?? []).flatMap(({ id, kind }) =>
    kind === "judge" ? [{ id, instrument: JUDGE, missing: [], passed: 0, ...zero }] : [],
  );
  return { checks: [...checks, ...judged], faults };
}

export async function readChecker(given: Read) {
  const { verify, brief, tasks, width } = given;
  const byId = new Map(tasks.map((task) => [task.taskId, task]));
  const runs: ControlAnswerRun[] = await pooled(given.controls, width, async (control) => {
    const task = byId.get(control.taskId);
    if (task === undefined)
      throw new Error(`a control names ${control.taskId}, which the pack holds no task for`);
    const run = () => decided(verify, task, control.answer, control.files);
    return { ...control, task, verdicts: [await run(), await run()] };
  });
  const { answerFormat } = given.contract;
  const idle: JsonValue = isWorkspaceContract(given.contract) ? { files: [] } : doNothingAnswer(answerFormat);
  const unformed = answerFormat === undefined ? null : answerFormatFault(answerFormat, idle);
  const rejected =
    unformed === null
      ? await pooled(tasks, width, async (task) => ({
          taskId: task.taskId,
          verdict: await decided(verify, task, idle),
        }))
      : [];
  const idleFaults = rejected.flatMap(({ taskId, verdict }) =>
    when(
      verdict.kind !== "fail",
      `Minimal schema-valid answer was not rejected on ${taskId} (${spelled(verdict)}). Fix: tighten checks so a trivial/empty answer fails every task.`,
    ),
  );
  const { checks, faults } = acceptance(brief, byId, runs, given.found);
  const probed = given.probes === false ? { faults: [], notes: [] } : await probeReading(given, runs);
  // Acceptance Rule 6: inspect specialist accept deliverables for mechanical anomalies.
  const deliverableNotes = runs
    .filter(({ refusedBy, baseline }) => refusedBy === null && baseline !== true)
    .flatMap(({ taskId, files = [] }) =>
      files.flatMap((file) => {
        const issues = deliverableAnomalies(file);
        return when(
          issues.length > 0,
          `[deliverable:${taskId}:${file.path}] Accept control deliverable ${file.path} for ${taskId} has ${issues.join(", ")}. Verify deliverable integrity and checks before freezing.`,
        );
      }),
    );
  return {
    runs,
    checks,
    faults: [...faults, ...idleFaults, ...probed.faults],
    notes: [
      ...when(
        unformed !== null,
        `the do-nothing answer ${capturedJsonStringify(idle)} does not follow the answer format (${String(unformed)}), so the format refuses it before any check reads it: the host builds it from the schema's types, required properties, minimums, least lengths and counts, first enumerated or constant values, first choices and local references, and reads no other keyword`,
      ),
      ...probed.notes,
      ...deliverableNotes,
    ],
    idle,
    unformed,
    rejected,
    idleRejections: rejected.length - idleFaults.length,
  };
}

// Acceptance Rule 8: author-decided checks, host/drafted tools, and judge items wait for operator admission.
export function authoredFaults(checks: readonly CheckReading[], admitted: ReadonlySet<string>): string[] {
  return checks.flatMap(({ id, instrument }) => {
    if (admitted.has(id)) return [];
    if (instrument === JUDGE)
      return [
        `${id} is scored by a judging model and not by code: a campaign scores it only on the operator's word (--admit-judge)`,
      ];
    if (!isAuthoredInstrument(instrument)) return [];
    const why =
      instrument === AUTHOR
        ? `${id} is decided by its author's own computation and no installed instrument`
        : !isKnownInstrument(instrument)
          ? `${id} names unrecognised instrument ${instrument}`
          : instrument.startsWith(HOST_TOOL)
            ? `${id} runs host tool ${instrument.slice(HOST_TOOL.length)} rather than a pack-pinned instrument`
            : `${id} runs Examiner-staged ${instrument.slice(DRAFT_TOOL.length)} rather than a pack-pinned instrument`;
    return [`${why}: it stands on the operator's word alone (--admit ${id})`];
  });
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
