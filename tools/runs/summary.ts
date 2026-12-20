import {
  type climbReportData,
  epochsOf,
  retainedPromotedDigests,
  standingEpochs,
  starterReads,
} from "#src/campaign/climb.ts";
import { REPORTED } from "#src/campaign/comparison.ts";
import { ABLATION, isAblationPaused } from "#src/campaign/signal.ts";
import {
  isStepResult,
  scoresIn,
  type StepTest,
  stepTestIn,
  type Tally,
  testOf,
} from "#src/kernel/compare.ts";
import { type EventKind, eventsOf, type LogEvent } from "#src/kernel/log.ts";
import { effectiveEndedOf, lastReports } from "#src/kernel/reports.ts";
import { comparisonFloor, minSignificantTallies, sizeLines } from "#src/kernel/size.ts";
import { HOUR_MS } from "#src/meta/clock.ts";
import {
  asArray,
  asRecord,
  isBoolean,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  numberOf,
} from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { plural } from "#src/meta/text.ts";

export { REPORTED };
export const PROMOTED = "harness.promoted";
export const ENDED = "campaign.ended";
const DIGEST_CHARS = 8;

export const TRIGGER_AT = { firstPromotion: 1, ceilingPromotions: 5, hours: 12 } as const;
export const DRIVER = ".claude/skills/run-improvement-campaign/scripts/wri2p2.ts";

export interface Promotion {
  readonly incumbentOnly?: true;
  readonly digest: string;
  readonly read: {
    readonly session: string;
    readonly tally: Tally;
    readonly confirmed: boolean;
    readonly writtenAfter?: Tally;
  } | null;
}

export interface Progress {
  readonly live: boolean;
  readonly promotions: number;
  readonly compared: number;
  readonly allTied: boolean;
  readonly ending: string | null;
  readonly hours: number;
  readonly ablationPaused?: boolean;
}

export const minutes = (ms: number): string => `${String(Math.round(ms / 60_000))}m`;
export const dollars = (value: number): string => `$${value.toFixed(2)}`;
export const short = (value: unknown) =>
  isString(value) ? value.replaceAll(/\s+/gu, " ").slice(0, 160) : "";
export const word = (value: unknown): string => (isString(value) || isNumber(value) ? String(value) : "?");
const sized = (value: JsonValue | undefined) => asArray(value).length;
const cost = (data: JsonObject) =>
  `${isNumber(data.seconds) ? ` in ${minutes(data.seconds * 1000)}` : ""}${isNumber(data.billed) ? `, ${dollars(data.billed)}` : ""}`;

export function reportLine(data: JsonObject, method: StepTest = stepTestIn(data)): string {
  const [settled, scored, aside, level] = [
    asRecord(data.settled),
    asRecord(data.scored),
    sized(data.aside),
    numberOf(data.level, 0.02),
  ];
  const tally =
    scored !== null && isNumber(scored.wins) && isNumber(scored.losses) && isNumber(scored.ties)
      ? ` ${String(scored.wins)}-${String(scored.losses)}-${String(scored.ties)}`
      : "";
  let head: string;
  if (settled !== null)
    head = `◆ manually adjudicated as ${word(data.reading)}${tally}: ${word(settled.labelled)} labelled, ${word(settled.defects)} check defects`;
  else if (data.capped === true)
    head = `⚠ reported ${word(data.reading)}${tally}: budget cap cut ${scored === null ? "comparison short" : "starter solves short (test retained)"}`;
  else if (aside > 0) {
    const counted = asRecord(data.counted);
    const countedMethod = stepTestIn(counted ?? undefined, stepTestIn(scored ?? undefined, method));
    const flips =
      data.reading === "step" &&
      counted !== null &&
      !isStepResult(scoresIn(counted), level, countedMethod, counted.vetoed === true);
    head = `⚠ reported ${word(data.reading)}${tally} (${plural(aside, "task")} set aside awaiting operator labels${flips ? `; with their rejections counted it reads ${word(counted.wins)}-${word(counted.losses)}-${word(counted.ties)}, no step` : ""})`;
  } else head = `${data.reading === "not-scored" ? "⚠" : "◆"} reported ${word(data.reading)}${tally}`;
  const informative = asRecord(asRecord(data.valid)?.informative)?.old;
  const floor = comparisonFloor(level);
  const noise = asRecord(data.noise);
  const aaMethod = stepTestIn(noise ?? undefined, method);
  const scores = Array.isArray(noise?.differences) ? scoresIn(noise) : undefined;
  const aa = scores === undefined ? null : testOf(scores, aaMethod);
  const omittedAa = noise?.judging === "omitted";
  const clears =
    scores !== undefined && !omittedAa && isStepResult(scores, level, aaMethod, noise?.vetoed === true);
  const parts = [
    isNumber(informative)
      ? `supply ${String(informative)}/${word(data.tasks)} informative (floor ${String(floor)})`
      : "",
    aa === null
      ? ""
      : `A/A ${String(aa.wins)}-${String(aa.losses)}-${String(aa.ties)}${clears ? " false positive" : omittedAa ? " (judging omitted)" : ""}`,
  ].filter(Boolean);
  const flag = clears || (isNumber(informative) && informative < floor);
  return `${flag ? head.replace(/^◆/u, "⚠") : head}${parts.map((p) => ` · ${p}`).join("")}`;
}

function startLine(data: JsonObject): string {
  const head = `comparison ${word(data.session)} started`;
  if (!isNumber(data.level) || !isNumber(data.solves)) return `· ${head}`;
  const tasks = sized(data.tasks);
  const retained = sized(data.retained);
  const terms = [
    `${head}${isString(data.starter) && data.fresh === data.starter ? " against starter" : ""}`,
    `${plural(data.solves, "rollout")} per arm`,
    ...(retained > 0 ? [`${plural(retained, "task")} retained`] : []),
  ];
  return `${minSignificantTallies(tasks, data.level).length === 0 ? "⚠" : "·"} ${terms.join(", ")}: ${sizeLines(tasks, data.level)[0] ?? ""}`;
}

function draftCallLine(data: JsonObject): string | null {
  if (
    data.tool !== "draft_exam" ||
    !isString(data.text) ||
    !data.text.startsWith("The draft does not stand.")
  )
    return null;
  const session = word(data.session);
  const headroom =
    /\[headroom\] Unaided baseStarter already matched or saturated accept controls on (\d+\/\d+)/u.exec(
      data.text,
    );
  if (headroom !== null) return `⚠ draft ${session} headroom blocked (${headroom[1] ?? "?"} saturated)`;
  const first = data.text
    .split("\n")
    .find((line) => line.startsWith("- "))
    ?.slice(2);
  return `⚠ draft ${session} refused: ${short(first ?? data.text)}`;
}

export const EVENT_FORMATTERS: Partial<Record<EventKind, (data: JsonObject) => string | null>> = {
  "exam.drafted": (d) => {
    const draft = asRecord(d.draft);
    return `◆ exam drafted: ${plural(sized(draft?.checks), "check")}, ${plural(sized(draft?.tasks), "task")}`;
  },
  "exam.revised": (d) => `◆ exam revised (${word(d.kind)}): ${short(d.why)}`,
  "checker.read": (d) => {
    const faults = sized(d.faults);
    const nothing = asRecord(d.doNothing);
    return `${faults > 0 ? `⚠ checker audit found ${plural(faults, "fault")}` : "◆ checker audited"}: ${plural(sized(d.rows), "check")}, ${String(sized(d.admitted))} admitted, ${word(d.controls)} controls, do-nothing rejected on ${word(nothing?.rejected)}/${word(nothing?.tasks)} tasks`;
  },
  "checker.admitted": (d) => {
    const faults = sized(d.faults);
    return `${faults > 0 ? `⚠ checker admitted with ${plural(faults, "fault")}` : "◆ checker admitted"} ${word(d.digest).slice(0, DIGEST_CHARS)} (${word(d.language)}): ${plural(sized(d.checks), "check")}, ${String(sized(d.admitted))} admitted, ${word(d.controls)} controls`;
  },
  "contract.frozen": (d) =>
    `${numberOf(d.faults) > 0 ? `⚠ contract frozen despite ${plural(numberOf(d.faults), "fault")}` : "◆ contract frozen"} (${plural(sized(d.admitted), "check")} admitted)`,
  "draft.started": (d) => `· draft ${word(d.session)} started on ${word(d.model)}`,
  "draft.call": draftCallLine,
  "draft.finished": (d) => `◆ draft ${word(d.session)} ended (${word(d.ended)})${cost(d)}`,
  "build.started": (d) => `· build ${word(d.session)} started on ${word(d.model)}`,
  "exam.started": (d) => `· exam ${word(d.session)} started on ${word(d.model)}`,
  "build.finished": (d) => {
    const broken = short(d.broken);
    return `◆ build ended (${word(d.ended)})${isBoolean(d.changed) ? `, ${d.changed ? "modified harness" : "harness unchanged"}` : ""}${broken === "" ? "" : `, broken: ${broken}`}${cost(d)}`;
  },
  "exam.finished": (d) => {
    const head = `◆ exam ${word(d.session)} ended${cost(d)}`;
    return isNumber(d.proposed)
      ? `${head}: held out ${String(sized(d.held))}/${String(d.proposed)} proposed, ${String(sized(d.refused))} refused`
      : head;
  },
  "harness.version": (d) =>
    `· harness ${word(d.version).slice(0, DIGEST_CHARS)}${short(d.note) === "" ? "" : `: ${short(d.note)}`}`,
  "harness.reverted": (d) =>
    `⚠ harness reverted to ${word(d.harness).slice(0, DIGEST_CHARS)} (from ${word(d.from).slice(0, DIGEST_CHARS)})`,
  "solve.finished": (d) => {
    const ending = asRecord(d.ending);
    return ending?.outcome === "non-result" && ending.cancelledBy !== "admission"
      ? `⚠ solve returned non-result (${word(ending.kind)}): ${short(ending.reason)}`
      : null;
  },
  [ENDED]: (d) =>
    `◆ campaign ended (${word(d.ending)})${isString(d.successor) ? ` -> ${d.successor}` : ""}: ${short(d.why)}`,
  "campaign.waited": (d) =>
    isString(d.for)
      ? `⚠ waited ${isNumber(d.ms) ? minutes(d.ms) : "?"} for ${d.for}${isString(d.until) ? ` until ${d.until}` : ""}`
      : null,
  "referee.finding": (d) =>
    d.ruling === "check-defect" || d.ruling === "unclear"
      ? `⚠ Referee ruled ${word(d.ruling)} on ${word(d.task)}: ${short(d.reason)}`
      : `· Referee on ${word(d.task)}: ${short(d.reason)}`,
  "referee.refused": (d) => `⚠ Referee refused on ${word(d.task)}: ${short(d.why ?? d.reason)}`,
  "referee.draft": (d) =>
    `${d.verdict === "sound" ? "◆" : "⚠"} Referee audited draft ${word(d.session)} (${word(d.verdict)}): ${short(d.summary)}`,
  "referee.draft.refused": (d) =>
    `⚠ Referee draft audit refused on ${word(d.session)}: ${short(d.why ?? d.reason)}`,
  "comparison.started": startLine,
  [REPORTED]: reportLine,
};

function promotionsAt(
  events: readonly LogEvent[],
  upTo = events.length - 1,
  climb: ReturnType<typeof climbReportData> | null = null,
): Promotion[] {
  const standing = standingEpochs(
    events,
    climb === null ? epochsOf(events, false, upTo) : climb.epochs,
    upTo,
  );
  const reads =
    climb !== null
      ? climb.reads
      : standing.some((epoch) => epoch.starter_read !== null)
        ? starterReads(events, upTo)
        : [];
  return standing.map(
    ({ reference, starter_read: session, starter_tally: tally, confirmed, incumbentOnly }) => {
      const after = reads.find((each) => each.session === session)?.cohorts["post-promotion"].whole;
      return {
        digest: reference.slice(0, DIGEST_CHARS),
        ...keyIfDefined("incumbentOnly", incumbentOnly),
        read:
          session === null || tally === null
            ? null
            : { session, tally, confirmed: confirmed === true, ...keyIfDefined("writtenAfter", after) },
      };
    },
  );
}

export const promotionsOf = (
  events: readonly LogEvent[],
  climb: ReturnType<typeof climbReportData> | null = null,
): Promotion[] => promotionsAt(events, events.length - 1, climb);

export function climbed(
  row: { readonly name: string; readonly promotions: readonly Promotion[] },
  seen: { readonly promotions: number; readonly reads: readonly string[] },
): { line: string; look: boolean }[] {
  const lines = row.promotions.flatMap(({ digest, read, incumbentOnly }, at) => {
    const nth = String(at + 1);
    const promoted =
      at < seen.promotions
        ? []
        : [
            {
              line: `promotion ${nth}, harness ${digest}${incumbentOnly === true ? " (fresh incumbent comparison)" : read === null ? " (waiting for Starter Pack check on fresh tasks before pausing)" : ""}`,
              look: false,
            },
          ];
    if (read === null || seen.reads.includes(read.session)) return promoted;
    const { wins, losses, ties } = read.tally;
    const after = read.writtenAfter;
    return [
      ...promoted,
      {
        line: `Starter Pack check ${read.session} for promotion ${nth} (${digest}): ${read.confirmed ? "confirmed" : "not confirmed"} (${String(wins)}-${String(losses)}-${String(ties)}${after === undefined ? "" : `; fresh post-promotion tasks ${String(after.wins)}-${String(after.losses)}-${String(after.ties)}`})`,
        look: !read.confirmed,
      },
    ];
  });
  const read = row.promotions.filter((one) => one.read !== null).length;
  if (read === 0 || read !== row.promotions.length || read <= seen.reads.length) return lines;
  const action =
    read >= TRIGGER_AT.ceilingPromotions
      ? `ready to pause, ${plural(read, "promotion")} checked (ceiling reached)`
      : `ready to pause or continue, ${plural(read, "promotion")} checked (backtrack predictions, up to ${String(TRIGGER_AT.ceilingPromotions)})`;
  return [...lines, { line: `${action}: bun run runs pause ${row.name} --yes`, look: true }];
}

export function climbAt(name: string, log: readonly LogEvent[], from: number): Map<number, string[]> {
  const found = new Map<number, string[]>();
  let before: Promotion[] | null = null;
  for (const {
    index: at,
    event: { kind },
  } of eventsOf(log, [PROMOTED, "harness.reverted", REPORTED])) {
    if (at < from) continue;
    before ??= promotionsAt(log, at - 1);
    if (kind === REPORTED && before.length === 0) continue;
    const promotions = promotionsAt(log, at);
    const reads = before.flatMap(({ read }) => (read === null ? [] : [read.session]));
    const lines = climbed({ name, promotions }, { promotions: before.length, reads });
    if (lines.length > 0)
      found.set(
        at,
        lines.map(({ line, look }) => `${look ? "⚠" : "◆"} ${line}`),
      );
    before = promotions;
  }
  return found;
}

export function progressOf<Run extends { readonly live: boolean }>(
  seen: Run,
  events: readonly LogEvent[],
  now: number,
): Run & Progress {
  const opened = Date.parse(events[0]?.at ?? "");
  const reported = lastReports(events);
  return {
    ...seen,
    promotions: retainedPromotedDigests(events).length,
    compared: reported.length,
    allTied: reported.some(({ data }) => {
      const scored = asRecord(data.scored);
      return data.reading !== "not-scored" && scored?.wins === 0 && scored.losses === 0;
    }),
    ending: effectiveEndedOf(events)?.ending ?? null,
    ablationPaused: isAblationPaused(events),
    hours: Number.isNaN(opened)
      ? 0
      : ((seen.live ? now : Date.parse(events.at(-1)?.at ?? "")) - opened) / HOUR_MS,
  };
}

export function triggerOf(row: Progress): string | null {
  if (row.ablationPaused === true) return "ablation pause";
  if (row.promotions >= TRIGGER_AT.firstPromotion) return plural(row.promotions, "promotion");
  if (row.allTied) return "all tasks tied in comparison";
  if (row.compared >= ABLATION.comparisons) return `${plural(row.compared, "comparison")} with 0 promotions`;
  if (row.hours >= TRIGGER_AT.hours) return `${row.hours.toFixed(1)} h since opening`;
  if (!row.live && row.compared > 0 && row.ending !== "revise")
    return `closed${row.ending === null ? "" : ` (${row.ending})`}`;
  return null;
}

export const clockTurns = (row: Pick<Progress, "hours">, now: number): string =>
  new Date(Math.ceil((now + (TRIGGER_AT.hours - row.hours) * HOUR_MS) / 1000) * 1000)
    .toISOString()
    .replace(".000Z", "Z");

export const openingCommand = (run: { readonly name: string; readonly live: boolean }, on = ""): string =>
  run.live ? `bun run runs ${on}pause ${run.name} --after reported --yes` : `bun ${DRIVER} open ${run.name}`;
