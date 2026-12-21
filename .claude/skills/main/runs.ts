import { climbReportData, starterIn, validityOf } from "#src/campaign/climb.ts";
import { comparisonsOf } from "#src/campaign/admission.ts";
import { draftObjectiveOf, openingOf, recordedSetting } from "#src/campaign/opening.ts";
import { frozenChecker } from "#src/kernel/acceptance.ts";
import { hasJudge } from "#src/kernel/contract.ts";
import { isReferenceSaturated, type Paired, remainingCodeHeadroom, type Tally } from "#src/kernel/compare.ts";
import {
  CALL_KINDS,
  type EventKind,
  eventsOf,
  type LogEvent,
  readCompact,
  TRACE_KINDS,
} from "#src/kernel/log.ts";
import { billedBetween, sessionMeter } from "#src/kernel/meter.ts";
import { endingOf, lastReports, pairsReported, poolOf } from "#src/kernel/reports.ts";
import { OPENING, writersOf } from "#src/kernel/solves.ts";
import { requestedModels, traced, type TraceRole } from "#src/kernel/trace.ts";
import { HOUR_MS } from "#src/meta/clock.ts";
import { existsSync } from "#src/meta/filesystem.ts";
import { gitMaybe } from "#src/meta/git.ts";
import {
  asRecord,
  asString,
  isNumber,
  isString,
  type JsonValue,
  numberOf,
  textOf,
} from "#src/meta/json-shape.ts";
import { keyIfNotNull } from "#src/meta/optional-key.ts";
import { dirname, join, relative, sep } from "#src/meta/path.ts";
import { errorMessage } from "#src/meta/process.ts";
import { mean, median } from "#src/meta/tally.ts";
import { parseReceiptTimestamp, ranWith, receipts } from "#tools/runs/receipt.ts";
import { campaignOriginKey, domainOf, packOf, SEED_FILE } from "#tools/runs/registry.ts";
import { promotionsOf } from "#tools/runs/summary.ts";
import { firstComparisonDelay } from "#tools/runs/view.ts";
import { activeClockOf, campaignLogs, canonicalPath, type Found, overloadOf, rehearsed } from "./logs.ts";
import { MISSING } from "./cli.ts";
import { summed } from "./stats.ts";

const TURN_KINDS: readonly EventKind[] = [...TRACE_KINDS].filter((kind) => !CALL_KINDS.has(kind));
const LIVE_MS = 2 * HOUR_MS;

export function firstComparisonSaturation(
  events: readonly LogEvent[],
  reported: readonly { readonly pairs: readonly Paired[] }[],
  bests: ReadonlyMap<string, number> = poolOf(events).bests,
) {
  const writers = writersOf(events);
  const firstByTask = new Map<
    string,
    { readonly writer: string; readonly saturated: boolean; readonly headroom: number | null }
  >();
  let totalSaturated = 0;
  for (const { pairs } of reported) {
    for (const pair of pairs) {
      if (firstByTask.has(pair.task)) continue;
      const best = bests.get(pair.task);
      const saturated = isReferenceSaturated(pair, best);
      if (saturated) totalSaturated += 1;
      firstByTask.set(pair.task, {
        writer: writers.get(pair.task) ?? OPENING,
        saturated,
        headroom: remainingCodeHeadroom(pair, "old", best)?.headroom ?? null,
      });
    }
  }
  const byWriter = new Map(
    [...Map.groupBy([...firstByTask.values()], ({ writer }) => writer)].map(([writer, rows]) => {
      const headrooms = rows.flatMap(({ headroom }) => (headroom === null ? [] : [headroom]));
      return [
        writer,
        {
          saturated: rows.filter(({ saturated }) => saturated).length,
          total: rows.length,
          meanHeadroom: mean(headrooms),
          headroomCount: headrooms.length,
        },
      ] as const;
    }),
  );
  return { totalFirst: firstByTask.size, totalSaturated, byWriter };
}
const OPENED = {
  build: "builder",
  exam: "examiner",
  draft: "examiner",
  referee: "reviewer",
  solve: "solver",
} as const satisfies Record<TraceRole, string>;

type Meter = ReturnType<typeof sessionMeter>;

export interface Promotion {
  readonly nth: number;
  readonly harness: string;
  readonly confirmed: boolean | null;
  readonly elapsed: number;
  readonly active: number;
  readonly epochElapsed: number;
  readonly epochActive: number;
  readonly epochUnloaded: number;
  readonly dollars: number;
  readonly comparisons: number;
  readonly tally: string;
}

export interface Run {
  readonly name: string;
  readonly host: string;
  readonly release: string;
  readonly domain: string;
  readonly openingProject: string | null;
  readonly originKey: string | null;
  readonly eventCount: number;
  readonly pack: string;
  readonly solverFamily: string;
  readonly solverLabel: string | null;
  readonly setting: string;
  readonly hasSetting: boolean;
  readonly seeded: boolean;
  readonly cores: number | null;
  readonly load: number | null;
  readonly solveSeconds: number | null;
  readonly launched: number;
  readonly last: number;
  readonly elapsed: number;
  readonly active: number;
  readonly unloaded: number;
  readonly live: boolean;
  readonly firstCompared: number | null;
  readonly firstReported: number | null;
  readonly firstAdmissible: number | null;
  readonly compared: number;
  readonly promotions: readonly Promotion[];
  readonly retainedPromotions: number;
  readonly reverts: number;
  readonly dollars: number;
  readonly repriced: number | null;
  readonly unpriced: string | null;
  readonly scored: number;
  readonly room: number;
  readonly stepped: number;
  readonly onValidity: number;
  readonly reads: number;
  readonly confirmed: number;
  readonly afterGains: number;
  readonly after: Tally;
  readonly saturation: { readonly saturated: number; readonly total: number };
  readonly controls: number;
  readonly aaSteps: number;
  readonly aaValidityControls: number;
  readonly aaValiditySteps: number;
  readonly aaObjectiveControls: number;
  readonly aaObjectiveSteps: number;
  readonly aaLevels: readonly number[];
  readonly ending: string;
  readonly logPath: string;
  readonly starterHarness: string | null;
  readonly checkpoints: number;
  readonly latestHarness: string | null;
  readonly promotedHarness: string | null;
}

interface Asked {
  readonly home: string | null;
  readonly since: string;
  readonly names?: readonly string[];
  readonly has?: readonly string[];
  readonly holds?: readonly string[];
  readonly repo: string;
  readonly until?: number;
  readonly localOnly?: boolean;
}

interface Cut {
  readonly until?: number | undefined;
  readonly age?: number;
  readonly activeAge?: number;
}

const hours = (ms: number) => ms / HOUR_MS;
const numeral = (value: JsonValue | undefined) => (isNumber(value) ? String(value) : "?");
export const rungsOf = (run: Run): Promotion[] => run.promotions.slice(1);

function releasesOf(repo: string): { name: string; at: number }[] {
  const lines = gitMaybe(
    repo,
    "for-each-ref",
    "--sort=creatordate",
    "--format=%(creatordate:iso-strict) %(refname:short)",
    "refs/tags/v*",
  );
  return (lines ?? "").split("\n").flatMap((line) => {
    const [date = "", name = ""] = line.split(" ");
    return /^v\d/u.test(name) ? [{ name, at: Date.parse(date) }] : [];
  });
}

function judgedLabel(events: readonly LogEvent[], opening: ReturnType<typeof openingOf>): string {
  const drafted = draftObjectiveOf(events);
  const judged =
    drafted !== undefined ? hasJudge(drafted) && frozenChecker(events) !== null : opening?.judged === true;
  if (!judged) return "";
  const reviewer = opening?.seats.reviewer ?? null;
  return reviewer === null ? " judged" : ` judged(${reviewer.model.replace(/^claude\//u, "")})`;
}

function settingOf(events: readonly LogEvent[]): string {
  const opening = openingOf(events);
  const judged = judgedLabel(events, opening);
  const kept = recordedSetting(events);
  if (kept === null) return `no setting${judged}`;
  const { solver, minutes, modelTurns, target, solves } = kept;
  const effective = solver ?? opening?.solver ?? null;
  const window = solver?.window === undefined ? "" : `@${String(solver.window)}`;
  const by =
    effective === null
      ? "the cycle's solver"
      : `${effective.model.replace(/^claude\//u, "")}/${effective.effort}${window}`;
  return `${by} ${String(minutes)}m ${modelTurns === null ? "unlimited" : String(modelTurns)}t ${String(target)}x${String(solves)}${judged}`;
}

function machineOf(events: readonly LogEvent[]) {
  const seconds = eventsOf(events, "solve.finished").flatMap(({ event: { data } }) =>
    isNumber(data.seconds) ? [data.seconds] : [],
  );
  const loads = eventsOf(events, "solve.started").flatMap(({ event: { data } }) => {
    const first = Array.isArray(data.load) ? data.load[0] : undefined;
    return isNumber(first) && isNumber(data.cores) && data.cores > 0 ? [first / data.cores] : [];
  });
  return { solveSeconds: median(seconds), load: median(loads) };
}

function tallyOf(
  events: readonly LogEvent[],
  comparisons: ReturnType<typeof comparisonsOf>,
  index: number,
): string {
  const { harness, from } = events[index]?.data ?? {};
  const reports = eventsOf(events, "comparison.reported");
  const readings = comparisons.flatMap(({ id, at, fresh, old }) => {
    if (at >= index || fresh !== harness || (from !== undefined && old !== from)) return [];
    const last = reports.findLast(
      ({ index: atReport, event }) => atReport < index && event.data.session === id,
    );
    return last === undefined ? [] : [last.event.data];
  });
  const scored = asRecord(
    (readings.findLast(({ reading }) => reading === "step") ?? readings.at(-1))?.scored,
  );
  if (scored === null) return MISSING;
  const p = isNumber(scored.p) ? ` p ${scored.p.toFixed(4)}` : "";
  return `${numeral(scored.wins)}-${numeral(scored.losses)}-${numeral(scored.ties)}${p}`;
}

function heldOf(
  events: readonly LogEvent[],
  comparisons: ReturnType<typeof comparisonsOf>,
  reads: ReturnType<typeof climbReportData>["reads"],
) {
  const starter = starterIn(events);
  return {
    after: summed(reads.map(({ cohorts }) => cohorts["post-promotion"].whole)),
    compared: comparisons.filter(
      ({ report, old, fresh }) => report !== null && fresh !== old && fresh !== starter,
    ).length,
  };
}

function validitySteps(events: readonly LogEvent[], comparisons: ReturnType<typeof comparisonsOf>) {
  const freshBy = new Map(comparisons.map(({ id, fresh }) => [id, fresh]));
  return lastReports(events).map(({ session, data }) => {
    const valid = asRecord(data.valid);
    const points = asRecord(data.points);
    const fresh = freshBy.get(session) ?? textOf(data.fresh);
    return {
      fresh,
      reading: asString(data.reading),
      valid: Array.isArray(valid?.old) ? { old: valid.old.map((each) => numberOf(each)) } : null,
      points: isNumber(points?.validity) ? { validity: points.validity } : null,
    };
  });
}

async function meters(): Promise<(name: string) => Meter> {
  const [{ backends }, { modelNamed, sweepOptions }] = await Promise.all([
    import("#src/agent/backends/models.ts"),
    import("#tools/campaign/campaign.ts"),
  ]);
  const held = new Map<string, Meter>();
  const models = backends(sweepOptions());
  return (name) => {
    const found = held.get(name);
    if (found !== undefined) return found;
    const meter = sessionMeter(modelNamed(name));
    meter.catalogue(models);
    held.set(name, meter);
    return meter;
  };
}

function repricedOf(events: readonly LogEvent[], meterOf: (name: string) => Meter) {
  const asked = requestedModels(events);
  const opening = openingOf(events);
  const seats = { ...opening?.seats, solver: opening?.solver ?? null };
  let total = 0;
  for (const { index, event } of eventsOf(events, TURN_KINDS)) {
    const turn = traced(event, index);
    if (turn?.part !== "turn" || turn.usage === null) continue;
    const model = asked.get(turn.id) ?? seats[OPENED[turn.seat]]?.model;
    if (model === undefined) return { repriced: null, unpriced: `no model for ${turn.seat}.turn` };
    const [provider = "", ...id] = model.split("/");
    try {
      total += meterOf(model).turn({
        provider,
        model: id.join("/"),
        ...keyIfNotNull("responseModel", turn.model),
        // SAFETY: a `*.turn` event's `usage` is the pi usage its seat recorded whole (`src/agent/session.ts`).
        usage: turn.usage as never,
      });
    } catch (error) {
      return { repriced: null, unpriced: errorMessage(error) };
    }
  }
  return { repriced: total, unpriced: null };
}

function maxAtOf(events: readonly LogEvent[]): string | null {
  let maxMs = Number.NEGATIVE_INFINITY;
  let maxAt: string | null = null;
  for (const event of events) {
    const ms = Date.parse(event.at);
    if (!Number.isNaN(ms) && ms > maxMs) {
      maxMs = ms;
      maxAt = event.at;
    }
  }
  return maxAt;
}

export function totalActiveHours(events: readonly LogEvent[]): number {
  const maxAt = maxAtOf(events);
  return maxAt === null ? 0 : activeClockOf(events)(maxAt);
}

function activePrefixOf(events: readonly LogEvent[], limitHours: number): LogEvent[] {
  const clock = activeClockOf(events);
  let end = 0;
  for (const [index, event] of events.entries()) {
    if (clock(event.at) <= limitHours + 1e-9) end = index + 1;
    else break;
  }
  return events.slice(0, end);
}

function cutOf(logged: readonly LogEvent[], { until, age = Infinity, activeAge = Infinity }: Cut) {
  const now = until ?? Date.now();
  const seen = until === undefined ? logged : logged.filter(({ at }) => Date.parse(at) <= until);
  const aged = Date.parse(seen[0]?.at ?? "") + age * HOUR_MS;
  const byAge = age === Infinity ? seen : seen.filter(({ at }) => Date.parse(at) <= aged);
  const events = activeAge === Infinity ? byAge : activePrefixOf(byAge, activeAge);
  const end = events.at(-1)?.at;
  const last =
    activeAge === Infinity && events.length < seen.length ? aged : end === undefined ? 0 : Date.parse(end);
  return { events, last, moment: Math.min(now, aged) };
}

const HARNESS_KINDS: readonly EventKind[] = [
  "build.checkpoint",
  "build.finished",
  "harness.promoted",
  "harness.version",
  "comparison.started",
];

function harnessesOf(events: readonly LogEvent[]) {
  const starter = starterIn(events);
  const seen = new Set<string>();
  let latest: string | null = null;
  for (const {
    event: { kind, data },
  } of eventsOf(events, HARNESS_KINDS)) {
    const raw =
      kind === "harness.version"
        ? [data.version]
        : kind === "comparison.started"
          ? [data.fresh, data.old]
          : [data.harness];
    for (const digest of raw) {
      if (isString(digest) && digest !== "" && digest !== starter) {
        seen.add(digest);
        latest = digest;
      }
    }
  }
  return { starterHarness: starter, checkpoints: seen.size, latestHarness: latest };
}

function saturationOf(events: readonly LogEvent[]) {
  const reported = lastReports(events).map((r) => ({ pairs: pairsReported(events, r, "both") }));
  if (reported.length === 0) return { saturated: 0, total: 0 };
  const { totalSaturated, totalFirst } = firstComparisonSaturation(events, reported);
  return { saturated: totalSaturated, total: totalFirst };
}

function firstReceiptOf(path: string) {
  try {
    return receipts(path)[0] ?? null;
  } catch {
    return null;
  }
}

function solverInfoOf(events: readonly LogEvent[], opening: ReturnType<typeof openingOf>) {
  const recorded = recordedSetting(events);
  const effective = recorded?.solver ?? opening?.solver ?? null;
  const solverFamily = effective === null ? "unknown" : (effective.model.split("/")[0] ?? "unknown");
  const solverLabel =
    effective === null ? null : `${effective.model.replace(/^claude\//u, "")}/${effective.effort}`;
  return { solverFamily, solverLabel, hasSetting: recorded !== null && effective !== null };
}

function runOf(
  found: Found,
  logged: readonly LogEvent[],
  tags: readonly { name: string; at: number }[],
  meterOf: ((name: string) => Meter) | null,
  cut: Cut = {},
): Run | null {
  if (rehearsed(logged)) return null;
  if (logged.length === 0 || openingOf(logged) === null) {
    throw new Error(`${found.name}: empty log or missing campaign.opened`);
  }
  const fullActive = totalActiveHours(logged);
  const { events, last, moment } = cutOf(logged, cut);
  const stamp = (at: number) => {
    const raw = events[at]?.at;
    return raw === undefined ? undefined : Date.parse(raw);
  };
  const first = stamp(0) ?? 0;
  const launch = firstReceiptOf(found.path);
  const launched = (launch === null ? null : parseReceiptTimestamp(launch.at)) ?? first;
  const tag = tags.findLast(({ at }) => at <= launched);
  const clock = activeClockOf(events);
  const overload = overloadOf(events);
  const activeAt = (to: number, from = first) =>
    Math.max(0, clock(new Date(to).toISOString()) - clock(new Date(from).toISOString()));
  const unloadedAt = (to: number, from = first) =>
    Math.max(0, activeAt(to, from) - hours(overload(from, to)));
  const comparisons = comparisonsOf(events);
  const indexes = eventsOf(events, "harness.promoted").map(({ index }) => index);
  const climb = climbReportData(events);
  const { epochs, reads: starter } = climb;
  const promotions = indexes.map((at, nth): Promotion => {
    const built = epochs.find((epoch) => epoch.to === at);
    const opened = epochs.find((epoch) => epoch.from === at);
    const start = built?.from ?? indexes[nth - 1] ?? 0;
    const [before = first, now = first] = [stamp(start), stamp(at)];
    const { harness } = events[at]?.data ?? {};
    return {
      nth: nth + 1,
      harness: textOf(harness),
      confirmed: (opened?.starter_tally ?? null) === null ? null : opened?.confirmed === true,
      elapsed: hours(now - first),
      active: activeAt(now),
      epochElapsed: hours(now - before),
      epochActive: activeAt(now, before),
      epochUnloaded: unloadedAt(now, before),
      dollars: billedBetween(events, start, at + 1),
      comparisons: built?.comparisons.length ?? 0,
      tally: tallyOf(events, comparisons, at),
    };
  });
  const firstOf = (kind: EventKind) => {
    const at = stamp(eventsOf(events, kind)[0]?.index ?? -1);
    return at === undefined ? null : hours(at - first);
  };
  const admissible = stamp(firstComparisonDelay(events)?.index ?? -1);
  const ended = endingOf(events);
  const noise = epochs[0]?.falsePromotion;
  const { starterHarness, checkpoints, latestHarness } = harnessesOf(events);
  const opening = openingOf(events);
  const openEvent = eventsOf(logged, "campaign.opened")[0];
  const originKey =
    openEvent === undefined ? null : campaignOriginKey(openEvent.event.at, opening?.project ?? null);
  const { solverFamily, solverLabel, hasSetting } = solverInfoOf(events, opening);
  const reverts = eventsOf(events, "harness.reverted").length;
  const retainedPromotions = promotionsOf(events, climb).length;
  const saturation = saturationOf(events);
  const logPath = canonicalPath(found.path);
  const maxEventAt = maxAtOf(events);
  const active =
    cut.activeAge !== undefined && Number.isFinite(cut.activeAge)
      ? Math.min(fullActive, cut.activeAge)
      : Math.max(activeAt(last), maxEventAt === null ? 0 : clock(maxEventAt));
  return {
    name: found.name,
    host: found.archived ?? "here",
    release: tag === undefined ? `before ${tags[0]?.name ?? "the first release"}` : `after ${tag.name}`,
    domain: domainOf(found.name),
    openingProject: opening?.project ?? null,
    originKey,
    eventCount: logged.length,
    pack: packOf(found.name),
    solverFamily,
    solverLabel,
    setting: settingOf(events),
    hasSetting,
    seeded: existsSync(join(dirname(logPath), SEED_FILE)),
    cores: launch?.cores ?? null,
    ...machineOf(events),
    launched,
    last,
    elapsed: hours(last - first),
    active,
    unloaded: unloadedAt(last),
    live: ended === null && moment - last < LIVE_MS,
    firstCompared: firstOf("comparison.started"),
    firstReported: firstOf("comparison.reported"),
    firstAdmissible: admissible === undefined ? null : hours(admissible - first),
    promotions,
    retainedPromotions,
    reverts,
    dollars: billedBetween(events, 0),
    ...(meterOf === null ? { repriced: null, unpriced: null } : repricedOf(events, meterOf)),
    ...validityOf(validitySteps(events, comparisons), events),
    ...heldOf(events, comparisons, starter),
    reads: epochs.filter(
      ({ nth, reverted, starter_tally }) => nth > 1 && reverted !== true && starter_tally !== null,
    ).length,
    confirmed: epochs.filter(
      ({ nth, reverted, confirmed }) => nth > 1 && reverted !== true && confirmed === true,
    ).length,
    afterGains: starter.filter(({ confirmed, after }) => confirmed && after === "gain").length,
    saturation,
    controls: noise?.controls ?? 0,
    aaSteps: noise?.errors ?? 0,
    aaValidityControls: noise?.byMeasure.validity.controls ?? 0,
    aaValiditySteps: noise?.byMeasure.validity.errors ?? 0,
    aaObjectiveControls: noise?.byMeasure.objective.controls ?? 0,
    aaObjectiveSteps: noise?.byMeasure.objective.errors ?? 0,
    aaLevels: noise?.levels ?? [],
    ending: ended ?? "no ending",
    logPath,
    starterHarness,
    checkpoints,
    latestHarness,
    promotedHarness: promotions.at(-1)?.harness ?? null,
  };
}

export function runFromEvents(
  found: Found,
  logged: readonly LogEvent[],
  repo: string,
  cut: Cut = {},
): Run | null {
  return runOf(found, logged, releasesOf(repo), null, cut);
}

export async function loadRuns(asked: Asked, mode: "full" | "unpriced" = "full") {
  const { home, names = [], has = [], holds = [], repo, until, localOnly = false } = asked;
  const tags = releasesOf(repo);
  const meterOf = mode === "full" ? await meters() : null;
  const skipped: string[] = [];
  const runs: Run[] = [];
  const logOf = new Map<Run, Found>();
  const cutCache = new Map<string, Run>();
  const at = (run: Run, age: number): Run => {
    const found = logOf.get(run);
    if (found === undefined || run.elapsed <= age) return run;
    const key = `${found.path}\0${String(age)}`;
    const cached = cutCache.get(key);
    if (cached !== undefined) return cached;
    const cut = runOf(found, readCompact(found.path, CALL_KINDS), tags, meterOf, { until, age }) ?? run;
    cutCache.set(key, cut);
    return cut;
  };
  const match = names.length > 0 ? (name: string) => names.some((part) => name.includes(part)) : null;
  const discovered = await campaignLogs(home, names, asked.since, match, { localOnly, repo });
  const seen = new Set<string>();
  for (const entry of discovered) {
    const path = canonicalPath(entry.path);
    if (seen.has(path)) continue;
    seen.add(path);
    const parts = home === null ? [] : relative(canonicalPath(home), path).split(sep);
    const found = parts.length === 3 ? { ...entry, path, archived: parts[0] ?? "here" } : { ...entry, path };
    if (has.length + holds.length > 0 && !ranWith(found.path, repo, { has, holds })) continue;
    try {
      const run = runOf(found, readCompact(found.path, CALL_KINDS), tags, meterOf, { until });
      if (run === null) continue;
      runs.push(run);
      logOf.set(run, found);
    } catch (error) {
      skipped.push(`${found.name}: ${errorMessage(error)}`);
    }
  }
  return { runs: runs.toSorted((a, b) => a.launched - b.launched), skipped, at };
}
