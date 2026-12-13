import { objectiveScoreDelta, TIE_TOLERANCE } from "../kernel/compare.ts";
import type { Objective } from "../kernel/contract.ts";
import { contentOf, writtenTasks } from "../kernel/history.ts";
import { CALL_KINDS, type LogEvent, read } from "../kernel/log.ts";
import { feasibleBestOf, releasedFamiliesOf } from "../kernel/reports.ts";
import { type TaskPackage, taskSets, taskVersion } from "../kernel/task.ts";
import { formatScores, objectiveOf, scoresOf, type Task, type VerifyResult } from "../kernel/verify.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { plural } from "../meta/text.ts";

type ContrastOutcome = "discriminated" | "flat" | "inverted";

export interface ContrastEntry {
  readonly outcome: ContrastOutcome;
  readonly draft?: Task;
}

export type ResolvedInstance =
  | { readonly kind: "draft"; readonly instance: Task }
  | { readonly kind: "exam"; readonly instance: Task; readonly version: string }
  | { readonly kind: "ambiguous"; readonly instance: Task; readonly ids: readonly string[] };

interface ContrastHost {
  readonly request: {
    readonly id: string;
    readonly log: string;
    readonly tasks: readonly Task[];
    readonly pack: (task: Task) => TaskPackage;
  };
  readonly answered: ReadonlyMap<string, { readonly measure: number | null }>;
  readonly contrasts: Map<string, ContrastEntry>;
  readonly seen: ReadonlyMap<string, "now" | "earlier">;
}

export const NO_SPECIALIST =
  "No passing specialist try_answer with an objective is on record for this instance yet; run try_answer without contrast: true first to compare scores (no proof recorded).";

const isInExam = (sets: ReturnType<typeof taskSets>, version: string): boolean =>
  sets.held.includes(version) || sets.released.includes(version) || sets.states.get(version) === "disputed";

export function resolveInstance(
  request: ContrastHost["request"],
  events: readonly LogEvent[],
  sets: ReturnType<typeof taskSets>,
  candidate: Task,
  content: string,
): ResolvedInstance {
  const seen = new Set<string>();
  const active: { readonly task: Task; readonly version: string }[] = [];
  for (const task of [...writtenTasks(events), ...request.tasks]) {
    if (seen.has(task.taskId) || contentOf(task) !== content) continue;
    seen.add(task.taskId);
    const version = taskVersion(request.pack(task));
    if (isInExam(sets, version)) active.push({ task, version });
  }
  const [only] = active;
  if (only === undefined) return { kind: "draft", instance: candidate };
  if (active.length === 1) return { kind: "exam", instance: only.task, version: only.version };
  return { kind: "ambiguous", instance: only.task, ids: active.map(({ task }) => task.taskId) };
}

export function instanceIdentity(
  askId: string,
  host: Pick<ContrastHost, "seen">,
  resolved: Exclude<ResolvedInstance, { readonly kind: "ambiguous" }>,
  content: string,
): string {
  return resolved.kind === "exam"
    ? `${askId}:exam:${resolved.version}`
    : `${askId}:draft:${host.seen.has(content) ? "seen" : "new"}:${content}`;
}

export function specialistMeasureOf(
  host: Pick<ContrastHost, "answered">,
  events: readonly LogEvent[],
  resolved: Exclude<ResolvedInstance, { readonly kind: "ambiguous" }>,
  content: string,
): number | null {
  return resolved.kind === "exam"
    ? feasibleBestOf(events, resolved.version)
    : (host.answered.get(content)?.measure ?? null);
}

export function contrastReply(given: {
  readonly host: ContrastHost;
  readonly coded: Objective;
  readonly beforeIdentity: string;
  readonly candidate: Task;
  readonly content: string;
  readonly verdict: VerifyResult;
  readonly isRefusedDraft: (task: Task, releasedFamilies: ReadonlySet<string>) => boolean;
  readonly isStillEligibleDraft: (task: Task, releasedFamilies: ReadonlySet<string>) => boolean;
}): string {
  const { host, coded, beforeIdentity, candidate, content, verdict, isRefusedDraft, isStillEligibleDraft } =
    given;
  if (verdict.kind === "fail") {
    return " Contrast answer did not pass validity, so it does not test objective discrimination (specialist proof unchanged).";
  }
  if (verdict.kind !== "pass") {
    return " Contrast verification was inconclusive, so it does not test objective discrimination (specialist proof unchanged).";
  }
  const contrastMeasure = objectiveOf(verdict);
  if (contrastMeasure === null) {
    return " Contrast answer produced no objective measure (specialist proof unchanged).";
  }
  const afterEvents = read(host.request.log, CALL_KINDS);
  const afterResolved = resolveInstance(host.request, afterEvents, taskSets(afterEvents), candidate, content);
  if (afterResolved.kind === "ambiguous") {
    return ` Multiple active exam tasks share this content (${afterResolved.ids.join(", ")}); contrast cannot identify one authoritative specialist score (no proof recorded).`;
  }
  if (instanceIdentity(host.request.id, host, afterResolved, content) !== beforeIdentity) {
    return " Instance state changed while contrast was running; re-run contrast: true on the current instance (specialist proof unchanged).";
  }
  const specialistMeasure = specialistMeasureOf(host, afterEvents, afterResolved, content);
  if (specialistMeasure === null) return ` ${NO_SPECIALIST}`;
  const delta = objectiveScoreDelta(coded, contrastMeasure, specialistMeasure);
  const outcome: ContrastOutcome =
    delta <= -TIE_TOLERANCE ? "discriminated" : delta >= TIE_TOLERANCE ? "inverted" : "flat";
  const releasedFamilies = releasedFamiliesOf(afterEvents);
  const inactiveDraft =
    afterResolved.kind === "draft" &&
    (host.seen.has(content) || isRefusedDraft(afterResolved.instance, releasedFamilies));
  if (inactiveDraft) host.contrasts.delete(content);
  else {
    host.contrasts.set(content, {
      outcome,
      ...keyIfDefined("draft", afterResolved.kind === "draft" ? afterResolved.instance : undefined),
    });
  }
  for (const [key, entry] of host.contrasts) {
    if (
      key !== content &&
      entry.draft !== undefined &&
      (host.seen.has(key) || !isStillEligibleDraft(entry.draft, releasedFamilies))
    ) {
      host.contrasts.delete(key);
    }
  }
  const signed = delta > 0 ? `+${String(delta)}` : String(delta);
  const floor = String(TIE_TOLERANCE);
  const tail = inactiveDraft
    ? "inactive or gate-refused draft not tallied; specialist proof unchanged"
    : "specialist proof unchanged";
  const itemScores = formatScores(scoresOf(verdict) ?? {});
  const items = itemScores === "" ? "" : `; ${itemScores}`;
  const pair = `contrast ${String(contrastMeasure)} vs specialist ${String(specialistMeasure)}${items}`;
  const note =
    outcome === "discriminated"
      ? ` Contrast vs specialist: comparison delta ${signed} (worse by >= ${floor}; ${pair}; ${tail}).`
      : outcome === "inverted"
        ? ` Warning: contrast beat specialist (comparison delta ${signed}; ${pair}; ${tail}).`
        : ` Warning: contrast stayed within comparison tie floor ${floor} (comparison delta ${signed}; ${pair}; ${tail}).`;
  if (host.contrasts.size < 2) return note;
  const counts = { discriminated: 0, flat: 0, inverted: 0 };
  for (const { outcome: kind } of host.contrasts.values()) counts[kind] += 1;
  return `${note}\nAsk contrasts (latest passing contrast per active instance, ${plural(host.contrasts.size, "instance")}): ${String(counts.discriminated)} discriminated, ${String(counts.flat)} flat, ${String(counts.inverted)} inverted.`;
}
