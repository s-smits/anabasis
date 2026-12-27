import { handworkOf, summarizeSolvePrograms } from "../kernel/call-programs.ts";
import {
  differenceOf,
  type ObjectiveRule,
  objectiveScoreDelta,
  type Paired,
  testOf,
  TIE_TOLERANCE,
  unsolved,
  validTied,
} from "../kernel/compare.ts";
import { codeObjective, type Contract, hasJudge } from "../kernel/contract.ts";
import type { LogEvent } from "../kernel/log.ts";
import { poolOf, type practiceRecords } from "../kernel/reports.ts";
import type { Ending } from "../kernel/solve.ts";
import type { Solve, verdictsOf } from "../kernel/solves.ts";
import { type Call, isHighToolErrorRate } from "../kernel/trace.ts";
import { objectiveOf, scoresOf } from "../kernel/verify.ts";
import { asNumber, asRecord, isNumber, isString } from "../meta/json-shape.ts";
import { clockText, mean, plural, pushTo } from "../meta/text.ts";
import { short } from "../campaign/admission.ts";
import { tokensWritten } from "../campaign/summary.ts";
import { measuredClause } from "./prompt.ts";
import type { PracticeTask } from "./session.ts";

interface Against {
  readonly rule: ObjectiveRule;
  readonly author: number | null;
  readonly itemAuthors: Readonly<Record<string, number>> | null;
  readonly codeItems: readonly string[];
}

type Verdicts = ReturnType<typeof verdictsOf>;

const BAND_EDGES = [TIE_TOLERANCE, 0.03, 0.06, 0.12, 0.25, 0.5, 0.9] as const;
const UNIT_RULE: ObjectiveRule = { direction: "higher", scale: "unit" };
const MAX_REPEATED_DEFS = 6;
const MAX_WAITS = 3;
const percent = (share: number): string => String(Math.round(share * 100));
const dirOf = (gain: number) => (Math.abs(gain) < TIE_TOLERANCE ? "tied" : gain > 0 ? "ahead" : "behind");

function bandSize(at: number): string {
  const [lower, upper] = [BAND_EDGES[at] ?? TIE_TOLERANCE, BAND_EDGES[at + 1]];
  return upper === undefined ? `${percent(lower)}% or more` : `${percent(lower)} to ${percent(upper)}%`;
}

function bandOf(rule: ObjectiveRule, author: number, measure: number): string {
  const gain = objectiveScoreDelta(rule, measure, author);
  const at = BAND_EDGES.findLastIndex((edge) => Math.abs(gain) >= edge);
  return at === -1 ? "level" : `${bandSize(at)} ${gain > 0 ? "better" : "worse"}`;
}

export function againstOf(
  events: readonly LogEvent[],
  contract: Pick<Contract, "objective">,
): (version: string) => Against | null {
  const rule = codeObjective(contract.objective);
  if (rule === undefined || hasJudge(contract.objective)) return () => null;
  const codeItems = (rule.items ?? []).map(({ id }) => id);
  const { bests, bestScores } = poolOf(events);
  return (version) => ({
    rule,
    author: bests.get(version) ?? null,
    itemAuthors: bestScores.get(version) ?? null,
    codeItems,
  });
}

export const endingText = (ending: Ending): string =>
  ending.outcome === "pass"
    ? "pass"
    : ending.outcome === "non-result"
      ? `no result (${ending.kind})`
      : ending.outcome === "flagged"
        ? "flagged (the solver judged the task malformed)"
        : `fail (${ending.kind === "broken-harness" ? `broken harness: ${ending.reason}` : ending.kind})`;

const ownScore = (scores: Readonly<Record<string, number>> | null, id: string) =>
  scores !== null && Object.hasOwn(scores, id) ? scores[id] : undefined;

export function measuredText(
  verdicts: Verdicts,
  solve: string,
  against: Against | null,
  name: () => string,
): string {
  if (against === null) return "";
  const checker = verdicts.get(solve)?.checker;
  const measure = objectiveOf(checker);
  const overall =
    against.author === null || measure === null
      ? ""
      : ` Measured ${name()} against the author's answer on record: ${bandOf(against.rule, against.author, measure)}.`;
  const scores = scoresOf(checker);
  const parts = against.codeItems.flatMap((id) => {
    const score = ownScore(scores, id);
    const ref = ownScore(against.itemAuthors, id) ?? (against.rule.scale === "unit" ? 1 : undefined);
    return score === undefined || ref === undefined ? [] : [`${id} ${bandOf(UNIT_RULE, ref, score)}`];
  });
  return `${overall}${parts.length === 0 ? "" : ` Items (${against.itemAuthors === null ? "vs 1.0" : "vs author"}): ${parts.join(", ")}.`}`;
}

export function usedText(solve: Solve | undefined): string {
  if (solve?.end == null) return "";
  const { start, end } = solve;
  const { wallSeconds, modelTurns } = asRecord(start.limits) ?? {};
  if (!isNumber(end.seconds) || !isNumber(end.turns) || !isNumber(wallSeconds)) return "";
  const given = isNumber(modelTurns) ? ` of ${String(modelTurns)}` : "";
  const written = tokensWritten(end);
  const wrote = written === null ? "" : `, and wrote ${String(written)} tokens`;
  const cost = isNumber(end.billed) ? ` It cost $${end.billed.toFixed(2)}.` : "";
  return ` It took ${clockText(end.seconds)} of ${clockText(wallSeconds)} and ${plural(end.turns, "model turn")}${given}${wrote}.${cost}`;
}

export function callsText(calls: readonly Call[], programs: readonly string[]): string {
  if (calls.length === 0) return "";
  const failed = calls.flatMap(({ tool: name, isError }, at) =>
    isError ? [`#${String(at + 1)} ${name}`] : [],
  );
  const used = summarizeSolvePrograms(calls, programs).flatMap(
    ({ name, substantiveCalls, helpCalls, failedCalls, ambiguousFailedCalls }) => {
      if (substantiveCalls === 0 && helpCalls === 0) return [];
      const notes = [
        failedCalls > 0 && `${String(failedCalls)} failed`,
        ambiguousFailedCalls > 0 && `${String(ambiguousFailedCalls)} multi-cmd failed`,
      ].filter(isString);
      return [
        `${name} ${substantiveCalls > 0 ? String(substantiveCalls) : `${String(helpCalls)} help-only`}${notes.length === 0 ? "" : ` (${notes.join(", ")})`}`,
      ];
    },
  );
  const shown =
    programs.length === 0
      ? ""
      : ` Harness programs run: ${used.join(", ") || `none of ${String(programs.length)}`}.`;
  const errRate = isHighToolErrorRate(failed.length, calls.length)
    ? ` (${String(Math.round((100 * failed.length) / calls.length))}% error rate)`
    : "";
  return ` It made ${plural(calls.length, "tool call")}; failed: ${failed.join(", ") || "none"}${errRate}.${shown}`;
}

function itemDeltaText(
  verdicts: Verdicts,
  pair: { old: readonly string[]; fresh: readonly string[]; repeated: boolean },
  codeItems: readonly string[],
): string {
  const valsFor = (solves: readonly string[], item: string) =>
    solves.flatMap((id) => {
      const value = ownScore(scoresOf(verdicts.get(id)?.checker), item);
      return value === undefined ? [] : [value];
    });
  let fewest = Infinity;
  const parts = codeItems.flatMap((item) => {
    const [oldVals, freshVals] = [valsFor(pair.old, item), valsFor(pair.fresh, item)];
    const [oldVal, freshVal] = [mean(oldVals), mean(freshVals)];
    if (oldVal === null || freshVal === null) return [];
    fewest = Math.min(fewest, oldVals.length, freshVals.length);
    return [`${item} ${dirOf(objectiveScoreDelta(UNIT_RULE, freshVal, oldVal))}`];
  });
  return parts.length === 0
    ? ""
    : ` Items vs reference${pair.repeated && fewest < 2 ? " (under 2 valid observations per arm; weak evidence)" : ""}: ${parts.join(", ")}.`;
}

function practiceOutcome({ objective }: Contract, pair: Paired, diff: number): string {
  if (!hasJudge(objective)) return dirOf(diff);
  if (unsolved(pair)) return "Neither valid, quality unassessed";
  if (!validTied(pair)) return `Validity ${dirOf(diff)}, quality unassessed`;
  if (codeObjective(objective) !== undefined) return `Code ${dirOf(diff)}, qualitative work unassessed`;
  return pair.old.every(Boolean)
    ? "Both valid, quality unassessed"
    : "Equal validity rates, quality unassessed";
}

const passedIn = (solves: ReadonlyMap<string, Solve>) => (id: string) =>
  solves.get(id)?.ending?.outcome === "pass";

export function pairedSummary(
  context: {
    readonly contract: Contract;
    readonly tasks: readonly PracticeTask[];
    readonly referenceDigest: string;
    readonly faulty: ReadonlySet<string>;
  },
  folded: {
    readonly practice: ReturnType<typeof practiceRecords>;
    readonly verdicts: Verdicts;
    readonly solves: ReadonlyMap<string, Solve>;
  },
  under: "harness" | "reference",
) {
  const [refDigest, { practice }, digests] = [context.referenceDigest, folded, new Set<string>()];
  const { objective } = context.contract;
  const rule = codeObjective(objective);
  const codeItems = (rule?.items ?? []).map(({ id }) => id);
  const passOf = passedIn(folded.solves);
  const measureOf = (id: string) => objectiveOf(folded.verdicts.get(id)?.checker);
  const pairOf = (task: string, old: readonly string[], fresh: readonly string[]) => ({
    task,
    old: old.map(passOf),
    fresh: fresh.map(passOf),
    ...(rule === undefined
      ? {}
      : { objective: { ...rule, old: old.map(measureOf), fresh: fresh.map(measureOf) } }),
  });
  const pairs = new Map<string, { old: string[]; fresh: string[]; result: string; repeated: boolean }>();
  const [repeatedDiffs, singleDiffs, aaDiffs]: [number[], number[], number[]] = [[], [], []];
  for (const { version } of context.tasks) {
    if (context.faulty.has(version)) continue;
    const candidate = practice.candidateFor(version, under === "reference");
    const old = practice.records.get(version)?.get(refDigest)?.solves ?? [];
    if (candidate === null || old.length === 0) continue;
    digests.add(candidate.digest);
    const [fresh, repeated] = [candidate.solves, old.length >= 2 && candidate.solves.length >= 2];
    const pair = pairOf(version, old, fresh);
    const diff = differenceOf(pair);
    (repeated ? repeatedDiffs : singleDiffs).push(diff);
    pairs.set(version, { old, fresh, result: practiceOutcome(context.contract, pair, diff), repeated });
    if (old.length >= 2) {
      aaDiffs.push(
        differenceOf(
          pairOf(
            version,
            old.filter((_, i) => i % 2 === 0),
            old.filter((_, i) => i % 2 === 1),
          ),
        ),
      );
    }
  }
  const taskIds = new Map(context.tasks.map(({ version, task }) => [version, task.taskId]));
  const all = [...pairs.entries()];
  const billedPairs = all.map(([version, p]) => ({
    version,
    fresh: p.fresh.map((id) => folded.solves.get(id)?.end?.billed),
    old: p.old.map((id) => folded.solves.get(id)?.end?.billed),
  }));
  const priced = billedPairs.every(({ fresh, old }) => fresh.every(isNumber) && old.every(isNumber));
  const taskMeans = priced
    ? billedPairs.map(({ version, fresh, old }) => ({
        version,
        fresh: mean(fresh.filter(isNumber)) ?? 0,
        old: mean(old.filter(isNumber)) ?? 0,
      }))
    : [];
  const [cost, against] = priced
    ? [mean(taskMeans.map(({ fresh }) => fresh)), mean(taskMeans.map(({ old }) => old))]
    : [null, null];
  const dearerTasks = taskMeans.flatMap(({ version, fresh, old }) =>
    fresh - old > 1e-9 ? [taskIds.get(version) ?? version] : [],
  );
  const prefix = "Paired vs reference";
  const scope = !hasJudge(objective)
    ? ""
    : rule === undefined
      ? "Validity only. Quality unassessed. "
      : "Validity and code only. Qualitative work unassessed. ";
  const tally = (label: string, values: readonly number[]) => {
    const { wins, losses, ties } = testOf(values);
    return `${label}: ${String(wins)} won, ${String(losses)} lost, ${String(ties)} ${scope && rule === undefined ? "level on validity" : "tied"}`;
  };
  const summary = [
    repeatedDiffs.length === 0
      ? `${prefix}: no repeated pairs yet`
      : tally(`${prefix} across ${plural(repeatedDiffs.length, "repeated task")}`, repeatedDiffs),
    singleDiffs.length > 0 &&
      tally(
        `provisional across ${plural(singleDiffs.length, "task")} (unreplicated on at least one arm)`,
        singleDiffs,
      ),
    aaDiffs.length > 0 &&
      tally(`reference against itself on ${plural(aaDiffs.length, "repeated task")}`, aaDiffs),
    cost !== null &&
      against !== null &&
      `mean cost of a solve on these tasks $${cost.toFixed(2)} vs $${against.toFixed(2)}${
        dearerTasks.length > 0
          ? ` (dearer on ${String(dearerTasks.length)} of ${String(all.length)}: ${dearerTasks.join(", ")})`
          : ""
      }`,
  ].filter(Boolean);
  return {
    lineFor: (version: string) => {
      const entry = pairs.get(version);
      return entry === undefined
        ? ""
        : `${prefix}: ${entry.result}${entry.repeated ? "" : " (under 2 solves per arm; weak evidence)"}.${itemDeltaText(folded.verdicts, entry, codeItems)}`;
    },
    summary: digests.size === 1 ? `${scope}${summary.join("; ")}.` : scope.trim(),
  };
}

export function recordText(
  practice: ReturnType<typeof practiceRecords>,
  version: string,
  verdicts: Verdicts,
  ctx: { readonly against: Against | null; readonly name: () => string },
  view: "opening" | "harness" | "reference",
): string {
  const { referenceDigest, digest, records, history, former } = practice;
  const candidate = practice.candidateFor(version, view !== "harness");
  const reference = isString(referenceDigest) ? records.get(version)?.get(referenceDigest) : undefined;
  const show = (role: string, record: { solves: string[]; passed: number }) => {
    const { against } = ctx;
    const author = against?.author ?? null;
    const bands =
      against === null || author === null
        ? []
        : record.solves
            .flatMap((id) => objectiveOf(verdicts.get(id)?.checker) ?? [])
            .map((m) => bandOf(against.rule, author, m));
    return `${role}: passed ${String(record.passed)} of ${String(record.solves.length)}${measuredClause(ctx.name, bands)}.${view === "opening" ? ` Solves: ${record.solves.join(", ")}.` : ""}`;
  };
  const role = view === "harness" ? "Practised" : candidate?.digest === digest ? "Working" : "Previous";
  return [
    candidate === null
      ? "No candidate practice."
      : show(
          `${role} candidate ${short(candidate.digest)}${former.has(candidate.digest) ? " (former reference)" : ""}`,
          candidate,
        ),
    reference === undefined ? "No reference practice." : show("Reference", reference),
    ...(view === "opening"
      ? [...(history.get(version) ?? [])].map(([k, r]) => show(`Former reference ${short(k)}`, r))
      : []),
  ].join(" ");
}

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;
const ratioText = (fresh: number | null, old: number | null): string | null =>
  fresh !== null && old !== null && old > 0 ? `x${(fresh / old).toFixed(2)}` : null;

function tokenRatiosForTools(
  candSolves: readonly {
    readonly task: string;
    readonly tokens: number | null;
    readonly used: ReadonlySet<string>;
  }[],
  refTokensByTask: ReadonlyMap<string, number>,
  names: readonly string[],
): string[] {
  const lines: string[] = [];
  for (const name of names) {
    const matched = candSolves.flatMap(({ task, tokens, used }) => {
      const ref = refTokensByTask.get(task);
      return used.has(name) && tokens !== null && ref !== undefined && ref > 0 ? [{ tokens, ref }] : [];
    });
    if (matched.length === 0) continue;
    const [candMean, refMean] = [mean(matched.map((m) => m.tokens)), mean(matched.map((m) => m.ref))];
    const ratio = ratioText(candMean, refMean);
    if (ratio !== null) {
      lines.push(
        `- solves using ${name} wrote ${ratio} the reference's tokens on the same tasks (${String(matched.length)})`,
      );
    }
  }
  return lines;
}

export function handworkDigest(input: {
  readonly openVersions: readonly string[];
  readonly practice: ReturnType<typeof practiceRecords>;
  readonly candidateDigest: string | null;
  readonly referenceDigest: string;
  readonly solves: ReadonlyMap<string, Solve>;
  readonly calls: ReadonlyMap<string, readonly Call[]>;
  readonly programs: readonly string[];
  readonly modules: readonly string[];
}): string | null {
  const { openVersions, practice, candidateDigest, referenceDigest, solves, calls, programs, modules } =
    input;
  const collect = (digest: string | null) =>
    digest === null
      ? []
      : openVersions.flatMap((version) =>
          (practice.records.get(version)?.get(digest)?.solves ?? []).map((id) => {
            const list = calls.get(id) ?? [];
            const work = handworkOf(list, modules);
            const progs = summarizeSolvePrograms(list, programs)
              .filter(({ substantiveCalls }) => substantiveCalls > 0)
              .map(({ name }) => name);
            return { id, task: version, work, progs, tokens: tokensWritten(solves.get(id)?.end ?? {}) };
          }),
        );
  const cand = collect(candidateDigest === referenceDigest ? null : candidateDigest);
  const ref = collect(referenceDigest);
  const primary = cand.length > 0 ? cand : ref;
  if (primary.length === 0) return null;
  const [candKb, refKb] = [
    mean(cand.map(({ work }) => work.writtenBytes)),
    mean(ref.map(({ work }) => work.writtenBytes)),
  ];
  const defsByTask = new Map<string, Set<string>>();
  const waits: { readonly ms: number; readonly label: string }[] = [];
  let [failed, total] = [0, 0];
  for (const row of primary) {
    failed += row.work.failedCalls;
    total += row.work.totalCalls;
    if (row.work.longestWait !== null) waits.push(row.work.longestWait);
    for (const def of row.work.defs) {
      const set = defsByTask.get(def) ?? new Set<string>();
      set.add(row.task);
      defsByTask.set(def, set);
    }
  }
  const repeatedDefs = [...defsByTask]
    .filter(([, tasks]) => tasks.size >= 2)
    .toSorted((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))
    .slice(0, MAX_REPEATED_DEFS)
    .map(([def, tasks]) => `${def} (${plural(tasks.size, "task")})`);
  const topWaits = waits
    .toSorted((a, b) => b.ms - a.ms)
    .slice(0, MAX_WAITS)
    .map(({ ms, label }) => `${String(Math.round(ms / 1000))} s ${label}`);
  const toolkitParts = [
    ...programs.map(
      (name) =>
        `${name} ran in ${String(primary.filter((r) => r.progs.includes(name)).length)} of ${String(primary.length)}`,
    ),
    ...modules.map(
      (mod) =>
        `module ${mod} imported in ${String(primary.filter((r) => r.work.importedModules.includes(mod)).length)} of ${String(primary.length)}`,
    ),
  ];
  const refTokens = new Map<string, number>();
  for (const [task, rows] of Map.groupBy(ref, (r) => r.task)) {
    const avg = mean(rows.map((r) => r.tokens).filter(isNumber));
    if (avg !== null) refTokens.set(task, avg);
  }
  const tokenLines = tokenRatiosForTools(
    cand.map((r) => ({
      task: r.task,
      tokens: r.tokens,
      used: new Set([...r.progs, ...r.work.importedModules]),
    })),
    refTokens,
    [...programs, ...modules],
  );
  const head =
    cand.length > 0
      ? `What the Solver still did by hand on open tasks (harness: ${plural(cand.length, "solve")}, reference: ${String(ref.length)}):`
      : `What the reference Solver did by hand on open tasks (${plural(ref.length, "solve")}):`;
  return [
    head,
    cand.length > 0
      ? `- code written: ${kb(candKb ?? 0)} a solve${refKb === null ? "" : `, reference ${kb(refKb)}`}`
      : `- code written: ${kb(refKb ?? 0)} a solve`,
    repeatedDefs.length > 0 && `- written again on several tasks: ${repeatedDefs.join(", ")}`,
    topWaits.length > 0 && `- longest waits: ${topWaits.join(", ")}`,
    total > 0 && `- failed calls: ${String(failed)} of ${String(total)}`,
    toolkitParts.length > 0 && `- your toolkit: ${toolkitParts.join("; ")}`,
    ...tokenLines,
  ]
    .filter(isString)
    .join("\n");
}

export function freshReadingSummary(input: {
  readonly digest: string;
  readonly contract: Contract;
  readonly pairs: readonly {
    readonly version: string;
    readonly freshSolve: string;
    readonly oldSolve: string;
    readonly freshPassed: boolean;
    readonly oldPassed: boolean;
  }[];
  readonly solves: ReadonlyMap<string, Solve>;
  readonly verdicts: Verdicts;
  readonly calls: ReadonlyMap<string, readonly Call[]>;
  readonly programs: readonly string[];
  readonly modules: readonly string[];
  readonly unimportedOf?: ((direct: ReadonlySet<string>) => readonly string[]) | undefined;
  readonly openTokenRatio: number | null;
}): string {
  const {
    digest,
    contract,
    pairs,
    solves,
    verdicts,
    calls,
    programs,
    modules,
    unimportedOf,
    openTokenRatio,
  } = input;
  const n = pairs.length;
  const [freshValid, oldValid] = [
    pairs.filter((p) => p.freshPassed).length,
    pairs.filter((p) => p.oldPassed).length,
  ];
  const metric = (pick: (solve: Solve | undefined) => number | null) => {
    const freshVals = pairs.map((p) => pick(solves.get(p.freshSolve))).filter(isNumber);
    const oldVals = pairs.map((p) => pick(solves.get(p.oldSolve))).filter(isNumber);
    return freshVals.length === n && oldVals.length === n ? ratioText(mean(freshVals), mean(oldVals)) : null;
  };
  const perTaskTok = pairs.flatMap((p) => {
    const [f, o] = [
      tokensWritten(solves.get(p.freshSolve)?.end ?? {}),
      tokensWritten(solves.get(p.oldSolve)?.end ?? {}),
    ];
    return f !== null && o !== null && o > 0 ? [f / o] : [];
  });
  const tokRatio = metric((s) => tokensWritten(s?.end ?? {}));
  const tokSpan =
    perTaskTok.length > 0
      ? ` (${Math.min(...perTaskTok).toFixed(2)} to ${Math.max(...perTaskTok).toFixed(2)})`
      : "";
  const timeRatio = metric((s) => asNumber(s?.end?.seconds));
  const costRatio = metric((s) => asNumber(s?.end?.billed));
  const freshWorks = pairs.map((p) => handworkOf(calls.get(p.freshSolve) ?? [], modules));
  const oldWorks = pairs.map((p) => handworkOf(calls.get(p.oldSolve) ?? [], modules));
  const handRatio = ratioText(
    mean(freshWorks.map((w) => w.writtenBytes)),
    mean(oldWorks.map((w) => w.writtenBytes)),
  );
  const progCounts = programs.flatMap((name) => {
    const hit = pairs.filter((p) =>
      summarizeSolvePrograms(calls.get(p.freshSolve) ?? [], [name]).some((r) => r.substantiveCalls > 0),
    ).length;
    return hit > 0 ? [`${name} ran in ${String(hit)} of ${String(n)}`] : [];
  });
  const modHits = modules.map(
    (mod) => [mod, freshWorks.filter((w) => w.importedModules.includes(mod)).length] as const,
  );
  const modCounts = modHits.flatMap(([mod, hit]) =>
    hit > 0 ? [`module ${mod} imported in ${String(hit)} of ${String(n)}`] : [],
  );
  const unimported = unimportedOf?.(new Set(modHits.flatMap(([mod, hit]) => (hit > 0 ? [mod] : [])))) ?? [];
  const rule = hasJudge(contract.objective) ? undefined : codeObjective(contract.objective);
  const codeLine =
    rule === undefined
      ? null
      : (() => {
          const diffs = pairs.map((p) =>
            differenceOf({
              task: p.version,
              old: [p.oldPassed],
              fresh: [p.freshPassed],
              objective: {
                ...rule,
                old: [objectiveOf(verdicts.get(p.oldSolve)?.checker)],
                fresh: [objectiveOf(verdicts.get(p.freshSolve)?.checker)],
              },
            }),
          );
          const { wins, losses, ties } = testOf(diffs);
          return `Code vs reference: ${String(wins)} ahead, ${String(losses)} behind, ${String(ties)} level.`;
        })();
  const stats = [
    `valid ${String(freshValid)}/${String(n)} against ${String(oldValid)}/${String(n)}`,
    tokRatio !== null && `tokens ${tokRatio}${tokSpan}`,
    timeRatio !== null && `time ${timeRatio}`,
    costRatio !== null && `cost ${costRatio}`,
    handRatio !== null && `code by hand ${handRatio}`,
    ...progCounts,
    ...modCounts,
    unimported.length > 0 && `modules not imported: ${unimported.join(", ")}`,
  ].filter(isString);
  return [
    `Fresh reading of ${short(digest)} on ${plural(n, "task")} you had not seen, one solve per side:`,
    `${stats.join("; ")}.${openTokenRatio === null ? "" : ` On open tasks the same harness wrote x${openTokenRatio.toFixed(2)} tokens.`}`,
    codeLine,
    "These tasks are now open in shared/practice/.",
  ]
    .filter(isString)
    .join("\n");
}

export function openTokenRatioOf(
  openVersions: readonly string[],
  practice: ReturnType<typeof practiceRecords>,
  candidateDigest: string,
  referenceDigest: string,
  solves: ReadonlyMap<string, Solve>,
): number | null {
  const [cand, ref]: [number[], number[]] = [[], []];
  for (const version of openVersions) {
    const cSolves = practice.records.get(version)?.get(candidateDigest)?.solves ?? [];
    const rSolves = practice.records.get(version)?.get(referenceDigest)?.solves ?? [];
    const cMean = mean(cSolves.map((id) => tokensWritten(solves.get(id)?.end ?? {})).filter(isNumber));
    const rMean = mean(rSolves.map((id) => tokensWritten(solves.get(id)?.end ?? {})).filter(isNumber));
    if (cMean !== null && rMean !== null && rMean > 0) {
      cand.push(cMean);
      ref.push(rMean);
    }
  }
  const [cm, rm] = [mean(cand), mean(ref)];
  return cm !== null && rm !== null && rm > 0 ? cm / rm : null;
}

export function selectWholeSealedFamilies(sealed: readonly PracticeTask[], maxTasks: number): PracticeTask[] {
  const byFamily = new Map<string, PracticeTask[]>();
  for (const item of sealed) pushTo(byFamily, item.task.family.trim().toLowerCase(), item);
  const chosen: PracticeTask[] = [];
  for (const group of byFamily.values()) {
    if (chosen.length + group.length <= maxTasks) chosen.push(...group);
  }
  return chosen;
}
