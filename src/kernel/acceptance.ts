// Comments are allowed in this file (exempt from ana/no-comments in .oxlintrc.json) so each acceptance rule stays explicit beside its code.
// Exam acceptance rules verified before freezing a drafted exam (`readChecker`, Rules 1-7)
// and across campaign admissions/continuity (Rules 8-9):
//   Rule 1  Control determinism & expected verdict (`controlFault`)
//   Rule 2  Check, objective & declared-tool coverage (`acceptance`)
//   Rule 3  Do-nothing schema rejection (`doNothingAnswer`, `readChecker`)
//   Rule 4  Task-swap binding (`probeReading` -> `[unbound:<taskId>]`)
//   Rule 5  Hidden-value sensitivity (`probeReading` -> `[hidden]`)
//   Rule 6  Deliverable binding & integrity (`probeReading` -> `[files]`, `[unchecked-file:*]`, `[unchecked-values:*]`, `readChecker` -> `[deliverable:*]`)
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
import { type AnswerFile, textFiles } from "./answer-files.ts";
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

interface Probe {
  readonly run: ControlAnswerRun;
  readonly task: Task;
  readonly answer?: JsonValue;
  readonly files: readonly AnswerFile[] | undefined;
  readonly sameSchema?: boolean;
  readonly side?: "before" | "after";
  readonly base?: string;
  readonly unchecked?: { readonly kind: "file" | "values"; readonly path: string };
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
  const kind = rawType === "integer" ? "number" : isString(rawType) ? rawType : "";
  switch (kind) {
    case "object": {
      const props = asRecord(held.properties) ?? {};
      const req = Array.isArray(held.required) ? held.required.filter(isString) : [];
      return Object.fromEntries(req.map((name) => [name, smallest(props[name])]));
    }
    case "array":
      return Array.from({ length: isNumber(held.minItems) ? held.minItems : 0 }, () => smallest(held.items));
    case "string":
      return "x".repeat(isNumber(held.minLength) ? held.minLength : 0);
    case "number":
      return isNumber(held.minimum)
        ? held.minimum
        : isNumber(held.exclusiveMinimum)
          ? held.exclusiveMinimum + 1
          : 0;
    case "boolean":
      return false;
    default:
      return null;
  }
}

const UNIT_HIGHER = { direction: "higher", scale: "unit" } as const;
const SPECIALIST_CEILING = 0.8;
const firstVerdict = ({ verdicts: [first] }: ControlAnswerRun) => first;

const ceilingNotes = (id: string, acceptScores: readonly number[]): readonly string[] =>
  acceptScores.length > 0 && Math.max(...acceptScores) < SPECIALIST_CEILING
    ? [
        `[ceiling:${id}] Code rubric item ${id} peaked at ${String(Math.max(...acceptScores))} across specialist accept controls (< ${String(SPECIALIST_CEILING)} on [0, 1]). Verify that nonlinear scaling (such as 1/(1+r)) or irreducible single-draw noise is not compressing reachable headroom.`,
      ]
    : [];

function itemSensitivityNotes(
  id: string,
  seen: readonly number[],
  drops: readonly number[],
  hasPairs: boolean,
  acceptScores: readonly number[],
): string[] {
  const observedSpan =
    seen.length < 2 ? null : objectiveScoreDelta(UNIT_HIGHER, Math.max(...seen), Math.min(...seen));
  const pairSpan = drops.length === 0 ? null : Math.max(...drops.map(Math.abs));
  const maxDrop = drops.length === 0 ? null : Math.max(...drops);
  const flatDetail = hasPairs
    ? pairSpan !== null && pairSpan < TIE_TOLERANCE
      ? `(max ${String(pairSpan)}) across ${plural(drops.length, "paired control")}`
      : null
    : observedSpan !== null && observedSpan < TIE_TOLERANCE
      ? `(near ${String(Math.min(...seen))}) across ${String(seen.length)} probes`
      : null;
  const binaryOnly =
    seen.length >= 4 &&
    observedSpan !== null &&
    observedSpan >= TIE_TOLERANCE &&
    seen.every((value) => value <= TIE_TOLERANCE || value >= 1 - TIE_TOLERANCE);
  return [
    ...when(
      flatDetail !== null,
      `[flat:${id}] Code rubric item ${id} varied by < ${FLOOR} ${flatDetail ?? ""}. Fix: ensure ${id} discriminates quality across controls and perturbations.`,
    ),
    ...when(
      hasPairs &&
        pairSpan !== null &&
        pairSpan >= TIE_TOLERANCE &&
        maxDrop !== null &&
        maxDrop < TIE_TOLERANCE,
      `[baseline-item:${id}] Code rubric item ${id} never favoured specialist over baseline by >= ${FLOOR} across ${plural(drops.length, "paired control")} (max drop ${String(maxDrop)}). Verify whether ${id} reflects a trade-off or an inverted item.`,
    ),
    ...when(
      binaryOnly,
      `[binary:${id}] Code rubric item ${id} stayed within ${FLOOR} of 0 or 1 across ${String(seen.length)} probes. Fix: use smooth partial credit on [0, 1] instead of a binary cliff.`,
    ),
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
): { readonly faults: readonly string[]; readonly notes: readonly string[] } {
  const coded = codeObjective(brief.objective);
  if (coded === undefined) return { faults: [], notes: [] };
  const acceptsByTask = Map.groupBy(accepted, ({ taskId }) => taskId);
  const pairs = baselines.flatMap((base) =>
    (acceptsByTask.get(base.taskId) ?? []).map((specialist) => ({ specialist, base })),
  );
  const faults = pairs.flatMap(({ specialist, base }) => {
    const [acceptObj, baseObj] = [objectiveOf(firstVerdict(specialist)), objectiveOf(firstVerdict(base))];
    return when(
      objectiveScoreDelta(coded, acceptObj, baseObj) < TIE_TOLERANCE,
      `[baseline:${base.taskId}] Baseline control for ${base.taskId} scored within ${FLOOR} of (or above) the accept control (${String(baseObj)} vs ${String(acceptObj)}). Fix: calibrate objective/scores so specialist work clearly beats baseline work.`,
    );
  });
  const items = coded.items ?? [];
  if (items.length === 0 || accepted.length === 0) return { faults, notes: [] };
  const unprobed = pairs.length === 0 && !verdicts.some(({ kind }) => kind === "pass");
  const pool = [...accepted.map(firstVerdict), ...baselines.map(firstVerdict), ...verdicts];
  const notes = items.flatMap(({ id }) => {
    const acceptScores = accepted.flatMap((run) => scoresOf(firstVerdict(run))?.[id] ?? []);
    if (unprobed) {
      return [
        `[unprobed:${id}] No perturbation probe passed validity to test whether code rubric item ${id} varies across valid answers. Supply a baseline control or probe realistic within-tolerance variations before freezing.`,
        ...ceilingNotes(id, acceptScores),
      ];
    }
    const seen = pool.flatMap((verdict) => scoresOf(verdict)?.[id] ?? []);
    const drops = pairs.flatMap(({ specialist, base }) => {
      const [s, b] = [scoresOf(firstVerdict(specialist))?.[id], scoresOf(firstVerdict(base))?.[id]];
      return s === undefined || b === undefined ? [] : [objectiveScoreDelta(UNIT_HIGHER, s, b)];
    });
    return itemSensitivityNotes(id, seen, drops, pairs.length > 0, acceptScores);
  });
  return { faults, notes };
}

const TABULAR_PATH_RE = /\.(?:csv|tsv)$/iu;
const NON_FIRST_NUM_RE = /(?<=[,;\t])[ \t]*-?(?:\d+\.\d+(?:e[+-]?\d+)?|\d{2,})(?=[ \t]*(?:[,;\t\r\n]|$))/giu;
const LAST_NUM_CELL_RE = /(?<=[,;\t])[ \t]*-?\d+(?:\.\d+)?(?:e[+-]?\d+)?(?=[ \t]*\r?$)/gimu;

export function deliverableProbes(
  files: readonly AnswerFile[],
  workspace: boolean,
  answer: JsonValue,
  includeSole = false,
): {
  readonly files: readonly AnswerFile[];
  readonly answer?: JsonValue;
  readonly unchecked: { readonly kind: "file" | "values"; readonly path: string };
}[] {
  const rec = asRecord(answer);
  const omit =
    files.length <= (includeSole ? 0 : 1)
      ? []
      : files.map((target, at) => {
          const next = files.filter((_, i) => i !== at);
          const nextAnswer =
            workspace && Array.isArray(rec?.files)
              ? { ...rec, files: next.map(({ path }) => path).toSorted() }
              : undefined;
          return {
            files: next,
            ...keyIfDefined("answer", nextAnswer),
            unchecked: { kind: "file" as const, path: target.path },
          };
        });
  const values = files.flatMap((file, at) => {
    const nl = file.text?.indexOf("\n") ?? -1;
    if (
      !TABULAR_PATH_RE.test(file.path) ||
      nl < 0 ||
      file.text === undefined ||
      !/[,;\t]/u.test(file.text.slice(0, nl))
    ) {
      return [];
    }
    const [head, body] = [file.text.slice(0, nl + 1), file.text.slice(nl + 1)];
    const variants = new Set(
      [body.replace(NON_FIRST_NUM_RE, "999"), body.replace(LAST_NUM_CELL_RE, "999")].filter(
        (mut) => mut !== body,
      ),
    );
    return [...variants].map((mut) => {
      const [nextFile = file] = textFiles([{ path: file.path, text: `${head}${mut}` }]);
      return { files: files.with(at, nextFile), unchecked: { kind: "values" as const, path: file.path } };
    });
  });
  return [...omit, ...values];
}

export function blindDeliverables(
  rule: Brief["objective"],
  baseVerdict: VerifyResult,
  probed: readonly {
    readonly unchecked?: { readonly kind: "file" | "values"; readonly path: string };
    readonly verdict: VerifyResult;
  }[],
): { readonly files: readonly string[]; readonly values: readonly string[] } {
  const baseObj = objectiveOf(baseVerdict);
  const objRule = rule ?? { direction: "higher" };
  const hits = (kind: "file" | "values") => [
    ...new Set(
      probed.flatMap(({ unchecked, verdict }) =>
        unchecked?.kind === kind &&
        verdict.kind === "pass" &&
        Math.abs(objectiveScoreDelta(objRule, objectiveOf(verdict), baseObj)) < TIE_TOLERANCE
          ? [unchecked.path]
          : [],
      ),
    ),
  ];
  const files = hits("file");
  return { files, values: hits("values").filter((path) => !files.includes(path)) };
}

const decoyFile = (dir: string, name: string): AnswerFile => ({
  path: `${dir}/${name}`,
  base64: Buffer.from("_ana_decoy_corrupt\n").toString("base64"),
  text: "_ana_decoy_corrupt\n",
});

const DECOY_DIR = { before: "00_ana_decoy", after: "zz_ana_decoy" } as const;
const UNRELATED_DIR = { before: "00_ana_unrelated", after: "zz_ana_unrelated" } as const;

function duplicateVariantsFor(files: readonly AnswerFile[]) {
  const existing = new Set(files.map(({ path }) => path));
  const bases = [...new Set(files.map(({ path }) => basename(path)))];
  return (["before", "after"] as const).flatMap((side) =>
    bases
      .filter((name) => !existing.has(`${DECOY_DIR[side]}/${name}`))
      .map((base) => {
        const decoy = decoyFile(DECOY_DIR[side], base);
        return { side, base, files: side === "before" ? [decoy, ...files] : [...files, decoy] };
      }),
  );
}

function duplicateFileFaults(
  duplicates: readonly Probed[],
  unrelatedCheck: readonly Probed[],
  gain: Gain,
): string[] {
  const seen = new Set<string>();
  return duplicates.flatMap(({ run, verdict, side, base }) => {
    if (verdict.kind === "faulty" || side === undefined || base === undefined || seen.has(run.taskId)) {
      return [];
    }
    if (verdict.kind !== "fail" && Math.abs(gain(run, verdict)) < TIE_TOLERANCE) return [];
    const toleratesExtra = unrelatedCheck.some(
      (c) =>
        c.run === run &&
        c.side === side &&
        c.base === base &&
        c.verdict.kind === "pass" &&
        Math.abs(gain(c.run, c.verdict)) < TIE_TOLERANCE,
    );
    if (!toleratesExtra) return [];
    seen.add(run.taskId);
    return [
      `[duplicate-file:${run.taskId}] Accept control for ${run.taskId} failed or shifted by >= ${FLOOR} when an unrelated nested file with the same basename (${DECOY_DIR[side]}/${base}) was present. Fix: look up deliverables by exact canonical path rather than positional, suffix, or basename-map search.`,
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
      await pooled(probes, width, async ({ task, answer, files, ...input }) => ({
        ...input,
        verdict: await given.verify(task, answer ?? input.run.answer, undefined, files),
      }))
    ).filter(({ verdict }) => verdict.kind !== "non-result");
  const others = (run: ControlAnswerRun) => tasks.filter((other) => other.taskId !== run.taskId);
  const hiddenOf = (task: Task) => capturedJsonStringify(task.hidden ?? null);
  const filed = accepted.filter(({ files }) => files !== undefined && files.length > 0);
  const workspace = isWorkspaceContract(given.contract);
  const hiddenProbes = tasks.every(({ hidden: one }) => one !== null)
    ? accepted.flatMap((run) =>
        others(run)
          .filter((o) => hiddenOf(o) !== hiddenOf(run.task))
          .map((o) =>
            probe(run, {
              task: { ...run.task, hidden: o.hidden },
              sameSchema: sameHiddenSchema(o.hidden, run.task.hidden),
            }),
          ),
      )
    : [];
  const [swaps, hidden, stripped, coverage, duplicates] = await Promise.all([
    probed(accepted.flatMap((run) => others(run).map((task) => probe(run, { task })))),
    probed(hiddenProbes),
    probed(filed.map((run) => probe(run, { files: NO_FILES }))),
    probed(
      filed.flatMap((run) =>
        deliverableProbes(run.files ?? [], workspace, run.answer).map((v) => probe(run, v)),
      ),
    ),
    probed(filed.flatMap((run) => duplicateVariantsFor(run.files ?? []).map((v) => probe(run, v)))),
  ]);
  const singleStripped = coverage.filter(({ unchecked }) => unchecked?.kind === "file");
  const controls = duplicates.flatMap(({ run, verdict, side, base }) => {
    if (side === undefined || base === undefined || verdict.kind === "faulty") return [];
    if (verdict.kind !== "fail" && Math.abs(gain(run, verdict)) < TIE_TOLERANCE) return [];
    return [true, false].map((sameSide) => {
      const target = sameSide ? side : side === "before" ? "after" : "before";
      const extra = decoyFile(UNRELATED_DIR[target], `extra_0${extname(base)}`);
      const list = run.files ?? [];
      return probe(run, { files: target === "before" ? [extra, ...list] : [...list, extra], side, base });
    });
  });
  const unrelated = controls.length === 0 ? [] : await probed(controls);
  return {
    swaps,
    hidden,
    stripped,
    singleStripped,
    coverage,
    duplicates,
    duplicateFaults: duplicateFileFaults(duplicates, unrelated, gain),
  };
}

// Acceptance Rules 4-7: task-swap, hidden-swap, deliverable-strip, baseline separation, and rubric sensitivity probes.
async function probeReading(
  given: Read,
  runs: readonly ControlAnswerRun[],
): Promise<{ readonly faults: readonly string[]; readonly notes: readonly string[] }> {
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
  const { swaps, hidden, stripped, singleStripped, coverage, duplicates, duplicateFaults } = await runProbes(
    given,
    accepted,
    gain,
  );
  const byRun = Map.groupBy(swaps, ({ run }) => run);
  const verdicts = [swaps, hidden, stripped, singleStripped].flat().map(({ verdict }) => verdict);
  const rubric = rubricSensitivity(brief, accepted, baselines, verdicts);
  const tagOf = (line: string) => line.slice(0, line.indexOf("]") + 1);
  const faultyFindings = (groups: readonly (readonly [string, readonly Probed[]])[]): string[] =>
    groups.flatMap(([kind, group]) => {
      const seen = new Set<string>();
      return group.flatMap(({ verdict }) => {
        if (verdict.kind !== "faulty") return [];
        const tag = `[probe-faulty:${kind}:${verdict.check}]`;
        if (seen.has(tag)) return [];
        seen.add(tag);
        return [
          `${tag} Check ${verdict.check} faulted during ${kind} probe (${verdict.reason}). Fix: return false (for checks) or the worst-case score (for objective/scores) when expected fields, keys, or files are missing or mismatched instead of throwing or falling back by position.`,
        ];
      });
    });
  const probeFaults = faultyFindings([
    ["task-swap", swaps],
    ["stripped-files", stripped],
    ["stripped-single-file", singleStripped],
    ["duplicate-file", duplicates],
    ["hidden-swap", hidden.filter(({ sameSchema }) => sameSchema === true)],
  ]);
  const faultTags = new Set(probeFaults.map(tagOf));
  // Cross-schema hidden swaps can legitimately carry different hidden keys, so keep throws advisory.
  const hiddenFaultNotes = faultyFindings([
    ["hidden-swap", hidden.filter(({ sameSchema }) => sameSchema !== true)],
  ]).filter((line) => !faultTags.has(tagOf(line)));
  const hiddenBlind = blind(hidden);
  const coverageByRun = Map.groupBy(coverage, ({ run }) => run);
  return {
    faults: [
      ...probeFaults,
      ...duplicateFaults,
      ...rubric.faults,
      ...accepted.flatMap((run) => {
        const own = byRun.get(run) ?? [];
        return when(
          own.length > 0 && own.every(({ verdict }) => verdict.kind === "pass"),
          `[unbound:${run.taskId}] Accept control for ${run.taskId} passed every other example task. Fix: bind checks to publicTask/hidden so another task's answer fails.`,
        );
      }),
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
      ...accepted.flatMap((run) => {
        const { files, values } = blindDeliverables(
          brief.objective,
          firstVerdict(run),
          coverageByRun.get(run) ?? [],
        );
        return [
          ...files.map(
            (path) =>
              `[unchecked-file:${run.taskId}:${path}] Removing deliverable ${path} from ${run.taskId} left checks passing within ${FLOOR} of its objective. Verify ${path} in checks/objective if computable, or confirm a judged criterion covers it.`,
          ),
          ...values.map(
            (path) =>
              `[unchecked-values:${run.taskId}:${path}] Perturbing data values in ${path} on ${run.taskId} left checks passing within ${FLOOR} of its objective. Add per-task hidden checkpoints for computable columns/stages in ${path}, or confirm a judged criterion covers it.`,
          ),
        ];
      }),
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
  const kind = baseline === true ? "Baseline" : refusedBy === null ? "Accept" : "Reject";
  const named = `${kind} control for ${taskId}`;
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
    ...when(codeObjective(brief.objective) !== undefined, {
      id: OBJECTIVE.id,
      ...toolInfo(brief.objectiveTools ?? []),
      passed: graded.filter(({ verdict }) => objectiveOf(verdict) !== null).length,
      refused: 0,
      named: 0,
      caught: 0,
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
      const missingFaults = missing.map(
        (tool) => `${id} names ${tool}, which is not on the verifier's tool path`,
      );
      const err = unrun.get(id);
      if (err !== undefined) {
        const msg =
          id === OBJECTIVE.id
            ? `${id} could not be measured on a valid answer: ${err}`
            : `${id} could not run on an answer, so what it refuses and passes is not read: ${err}`;
        return [...missingFaults, msg];
      }
      if (id === OBJECTIVE.id)
        return [...missingFaults, ...when(passed === 0, `${id} has measured nothing in this reading`)];
      return [
        ...missingFaults,
        ...when(refused === 0, `${id} has refused nothing in this reading`),
        ...when(passed === 0, `${id} has let nothing pass in this reading`),
        ...when(refused > 0 && caught === 0, `${id} has refused no reject control that names it`),
      ];
    }),
  ];
  const judged = (brief.objective?.items ?? []).flatMap(({ id, kind }) =>
    kind === "judge"
      ? [{ id, instrument: JUDGE, missing: [], passed: 0, refused: 0, named: 0, caught: 0 }]
      : [],
  );
  return { checks: [...checks, ...judged], faults };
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
    const why =
      instrument === AUTHOR
        ? `${id} is decided by its author's own computation and no installed instrument`
        : !isKnownInstrument(instrument)
          ? `${id} names unrecognised instrument ${instrument}`
          : instrument.startsWith(HOST_TOOL)
            ? `${id} runs host tool ${instrument.slice(HOST_TOOL.length)} rather than a pack-pinned instrument`
            : `${id} runs Examiner-staged ${instrument.slice(DRAFT_TOOL.length)} rather than a pack-pinned instrument`;
    return [
      ...when(
        isAuthoredInstrument(instrument) && !admitted.has(id),
        `${why}: it stands on the operator's word alone (--admit ${id})`,
      ),
      ...when(
        instrument === JUDGE && !admitted.has(id),
        `${id} is scored by a judging model and not by code: a campaign scores it only on the operator's word (--admit-judge)`,
      ),
    ];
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
