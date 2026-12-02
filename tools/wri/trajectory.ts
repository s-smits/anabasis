/**
 * How far each campaign had got at each hour, on the few rulers its runs share:
 *
 *   bun tools/wri/wri.ts trajectory --log <log>[,<log>...] [--grades <report>[,<report>]] [--hours 2,4,8]
 *
 * Each run reads as step functions of its work hours, cut at one set of hours, so a race to the first
 * comparison and a stall after it both show; a run that had stopped by an hour reads `.` there, since
 * an ended run is censored, not flat. The channels stay apart and none is a verdict: the climb, the
 * lead over the Starter (the one opponent the runs share), the reference's weight in guide lines and
 * its own programs (`ownFiles`, so an installed interpreter does not swamp them), the exam load, and
 * with `--grades` the median task grade. A read's lead falls by construction as tasks that did not
 * choose the harness join it. Work hours subtract every recorded wait and any half-hour silence, so
 * they are a lower bound.
 */
import { epochsOf, starterIn } from "#src/campaign/climb.ts";
import { DIGEST } from "#src/campaign/names.ts";
import { type HarnessSize, nonblank, ownFiles } from "#src/harness/files.ts";
import { scoresIn, testOf } from "#src/kernel/compare.ts";
import { eventsOf, type LogEvent } from "#src/kernel/log.ts";
import { activeClockOf } from "#src/kernel/meter.ts";
import { lastReports } from "#src/kernel/reports.ts";
import { practiceRan } from "#src/kernel/solves.ts";
import { AGENT_DIR, GUIDE_FILE } from "#src/meta/bundle-layout.ts";
import { HOUR_MS } from "#src/meta/clock.ts";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "#src/meta/filesystem.ts";
import { mainTree } from "#src/meta/git.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { dirname, isAbsolute, join, resolve } from "#src/meta/path.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { median } from "#src/meta/tally.ts";
import { printed } from "#src/meta/text.ts";
import { pairedArmsOf, readJudgedStore, type SolverTier } from "../runs/bench.ts";
import { type Bench, benchesForRoot } from "../runs/host-config.ts";
import { domainOf, packOf, recordsHere } from "../runs/registry.ts";
import { type Lane, LANES_FILE, lanesOf } from "./findings.ts";

export const HOURS = [2, 4, 6, 8, 12, 16, 24] as const;
const GUIDE_PATH = `${AGENT_DIR}${GUIDE_FILE}`;

type Grades = ReadonlyMap<string, number>;
interface Side {
  readonly turns: number;
  readonly valid: number;
  readonly results: number;
}
interface Reading {
  readonly session: string;
  readonly hour: number;
  readonly took: number | null;
  readonly reading: string;
  readonly tally: string;
  readonly each: number;
  readonly lead: number | null;
  readonly aa: string;
  readonly starter: Side | null;
  readonly built: Side | null;
  readonly grade: number | null;
}
interface Promotion {
  readonly harness: string;
  readonly hour: number;
  readonly read: boolean;
  readonly confirmed: number | null;
}
interface Trajectory {
  readonly name: string;
  readonly opened: string;
  readonly elapsed: number;
  readonly work: number;
  readonly ending: string | null;
  readonly cut: string | null;
  readonly candidate: number | null;
  readonly readings: readonly Reading[];
  readonly promotions: readonly Promotion[];
  readonly starter: string | null;
}

const clockOf = activeClockOf;

const num = (value: JsonValue | undefined) => (isNumber(value) ? value : 0);

function solvesOf(events: readonly LogEvent[]) {
  const started = new Map<string, { comparison: string; task: string }>();
  const sides = new Map<string, { turns: number; valid: number; results: number }>();
  const opposed = new Map<string, Set<string>>();
  for (const {
    event: { kind, data },
  } of eventsOf(events, ["solve.started", "solve.finished"])) {
    if (kind === "solve.started") {
      if (isString(data.comparison) && isString(data.solve) && isString(data.task)) {
        started.set(data.solve, { comparison: data.comparison, task: data.task });
      }
      continue;
    }
    if (!isString(data.solve) || !isString(data.harness)) continue;
    const solve = started.get(data.solve);
    const outcome = asRecord(data.ending)?.outcome;
    if (solve === undefined || outcome === "non-result") continue;
    const side = `${solve.comparison}:${data.harness}`;
    const sum = sides.get(side) ?? { turns: 0, valid: 0, results: 0 };
    sum.turns += num(data.turns);
    sum.valid += Number(outcome === "pass");
    sum.results += 1;
    sides.set(side, sum);
    opposed.set(solve.comparison, (opposed.get(solve.comparison) ?? new Set<string>()).add(solve.task));
  }
  return { sides, opposed };
}

function sideOf(sides: ReadonlyMap<string, Side>, session: string, harness: unknown): Side | null {
  return isString(harness) ? (sides.get(`${session}:${harness}`) ?? null) : null;
}

function trajectoryOf(name: string, events: readonly LogEvent[], grades: Grades | null): Trajectory {
  const clock = clockOf(events);
  const starts = eventsOf(events, "comparison.started");
  const first = starts[0]?.event;
  const starter = starterIn(events);
  const { sides, opposed } = solvesOf(events);
  const hourOfSession = new Map<string, number>();
  const readings = lastReports(events).map(({ session, index, data }): Reading => {
    const hour = clock(events[index]?.at ?? "");
    hourOfSession.set(session, hour);
    const begun = starts.find(({ event: { data: of } }) => of.session === session)?.event;
    const { wins, losses, ties } = testOf(scoresIn(data.scored));
    const tallied = wins + losses + ties;
    const points = asRecord(data.points);
    const sum = num(points?.validity) + num(points?.objective);
    const each = tallied === 0 ? 0 : sum / tallied;
    const noise = testOf(scoresIn(data.noise));
    const starterFresh = data.fresh === starter;
    const starterOld = data.old === starter;
    const graded = [...(opposed.get(session) ?? [])].flatMap((task) => grades?.get(`${name}\t${task}`) ?? []);
    return {
      session,
      hour,
      took: begun === undefined ? null : hour - clock(begun.at),
      reading: isString(data.reading) ? data.reading : "",
      tally: `${String(wins)}-${String(losses)}-${String(ties)}`,
      each,
      lead: starterFresh ? -each : starterOld ? each : null,
      aa: `${String(noise.wins)}-${String(noise.losses)}-${String(noise.ties)}`,
      starter: starterFresh || starterOld ? sideOf(sides, session, starter) : null,
      built: sideOf(sides, session, starterFresh ? data.old : data.fresh),
      grade: graded.length === 0 ? null : median(graded),
    };
  });
  const promotions = epochsOf(events)
    .filter(({ reference }) => reference !== "starter")
    .map(({ reference: harness, from, starter_read, confirmed }) => ({
      harness,
      hour: clock(events[from]?.at ?? ""),
      read: starter_read !== null,
      confirmed:
        confirmed === true && starter_read !== null ? (hourOfSession.get(starter_read) ?? null) : null,
    }));
  const end = events.at(-1)?.at ?? "";
  const ending = eventsOf(events, "campaign.ended").at(-1)?.event.data.ending;
  const open = starts.at(-1)?.event.data.session;
  return {
    name,
    opened: events[0]?.at ?? "",
    elapsed: (Date.parse(end) - Date.parse(events[0]?.at ?? end)) / HOUR_MS,
    work: clock(end),
    ending: isString(ending) ? ending : null,
    cut: isString(open) && !hourOfSession.has(open) ? open : null,
    candidate: first === undefined ? null : clock(first.at),
    readings,
    promotions,
    starter,
  };
}

const unrecorded = (value: JsonValue | undefined): string => (isString(value) ? value : "unrecorded");

/** The guide and the programs a kept harness wrote, by path (the guide as `guide`), here so that
 *  `harness-versions.ts --lines` and `names.ts` read the one list a blind packet reads. */
export function writtenIn(state: string): Map<string, string> {
  const { root, paths } = ownFiles(state);
  const found = new Map(paths.map((path) => [path, join(root, path)]));
  if (existsSync(join(state, GUIDE_PATH))) found.set("guide", join(state, GUIDE_PATH));
  return found;
}

/** Sorted content-addressed harness digests kept under `statesDir`, empty when absent. */
export function keptStates(statesDir: string): string[] {
  if (!existsSync(statesDir)) return [];
  return readdirSync(statesDir)
    .filter((entry) => DIGEST.test(entry))
    .toSorted();
}

/** The unified diff of what a harness wrote, from `parent` (a state folder, or none) to `version`,
 *  one context line a hunk. */
export function diffOf(
  parent: string,
  version: string,
  filesOf: (state: string) => ReadonlyMap<string, string> = writtenIn,
): string[] {
  const old = existsSync(parent) ? filesOf(parent) : new Map<string, string>();
  const fresh = filesOf(version);
  const link = (file: string | undefined) =>
    file !== undefined && lstatSync(file).isSymbolicLink() ? `-> ${readlinkSync(file)}` : null;
  return [...new Set([...old.keys(), ...fresh.keys()])].toSorted().flatMap((path) => {
    const [before, after] = [link(old.get(path)), link(fresh.get(path))];
    if (before !== null || after !== null) {
      // A link reads as the name it points to, never as its target's text a second time.
      if (before === after) return [];
      return [
        `--- parent/${path}`,
        `+++ version/${path}`,
        ...(before === null ? [] : [`-${before}`]),
        ...(after === null ? [] : [`+${after}`]),
      ];
    }
    const { stdout } = runSync([
      "diff",
      "-U1",
      "--label",
      `parent/${path}`,
      "--label",
      `version/${path}`,
      old.get(path) ?? "/dev/null",
      fresh.get(path) ?? "/dev/null",
    ]);
    const text = decodeOutput(stdout).trimEnd();
    return text === "" ? [] : text.split("\n");
  });
}

/** How the campaign came to hold `digest`, and the parent the log records for it: the one reader of
 *  a version's parent, which `harness-versions.ts` and the lane 14 packets both call, since reading
 *  `harness.version` alone gives a led session's checkpoints the starter for a parent. */
export function madeOf(events: readonly LogEvent[], digest: string, starter: string) {
  const version = eventsOf(events, "harness.version").find(({ event: { data } }) => data.version === digest)
    ?.event.data;
  if (isString(version?.parent)) {
    const note = isString(version.note) ? `${version.note.split(/\s+/).length}-word note` : "no note";
    return {
      made: `session ${unrecorded(version.session)} from ${version.parent.slice(0, 8)}, ${note}`,
      parent: version.parent,
    };
  }
  const imported = eventsOf(events, "harness.imported").find(({ event: { data } }) => data.harness === digest)
    ?.event.data;
  if (imported !== undefined) return { made: `imported from ${unrecorded(imported.from)}`, parent: null };
  const checkpoint = eventsOf(events, "build.checkpoint").find(
    ({ event: { data } }) => data.harness === digest,
  );
  const session = checkpoint?.event.data.session;
  const before =
    checkpoint === undefined
      ? []
      : eventsOf(events, ["build.checkpoint", "build.started"]).filter(
          ({ index, event: { data } }) => index < checkpoint.index && data.session === session,
        );
  const parent =
    before.findLast(({ event }) => event.kind === "build.checkpoint")?.event.data.harness ??
    before.findLast(({ event }) => event.kind === "build.started")?.event.data.parent;
  if (isString(parent)) {
    return { made: `checkpoint of session ${unrecorded(session)} from ${parent.slice(0, 8)}`, parent };
  }
  if (digest === starter) {
    return { made: "the Starter Built Harness as this checkout writes it", parent: null };
  }
  if (practiceRan(events).some(({ under }) => under.harness === digest)) {
    return { made: "a state its Builder practised and never froze", parent: null };
  }
  return {
    made: "no record of its making: a stored sweep's harness, a starter of another checkout, or a programs-of control",
    parent: null,
  };
}

export function weightOf(state: string): HarnessSize | null {
  if (!existsSync(state)) return null;
  const guideFile = join(state, GUIDE_PATH);
  const { root, paths } = ownFiles(state);
  const lines = paths.reduce((sum, path) => sum + nonblank(readFileSync(join(root, path), "utf8")), 0);
  return {
    guide: existsSync(guideFile) ? nonblank(readFileSync(guideFile, "utf8")) : 0,
    files: paths.length,
    lines,
  };
}

/** The task grades of a grading report: its `task` rows, anything else passed over. */
export function gradesIn(text: string): Grades {
  const tasks = new Map<string, number>();
  for (const line of text.split("\n")) {
    const [graded, run, id, grade] = line.split("\t");
    const value = Number(grade);
    if (graded !== "task" || run === undefined || id === undefined) continue;
    if (grade !== undefined && Number.isFinite(value)) tasks.set(`${run}\t${id}`, value);
  }
  return tasks;
}

const fixed = (value: number | null, places = 1) => (value === null ? "-" : value.toFixed(places));

function longestGap({ promotions, work }: Pick<Trajectory, "promotions" | "work">): number {
  const marks = [0, ...promotions.map(({ hour }) => hour), work];
  return Math.max(...marks.slice(1).map((mark, nth) => mark - (marks[nth] ?? 0)));
}

function referenceAt(
  { promotions, starter }: Pick<Trajectory, "promotions" | "starter">,
  hour: number,
): string | null {
  return promotions.findLast((one) => one.hour <= hour)?.harness ?? starter;
}

function byHour(
  runs: readonly Trajectory[],
  hours: readonly number[],
  at: (run: Trajectory, hour: number) => string,
) {
  return printed(
    ["run", ...hours.map((hour) => `${String(hour)} h`), "at its end"],
    runs.map((run) => [
      run.name,
      ...hours.map((hour) => (hour > run.work ? "." : at(run, hour))),
      at(run, run.work),
    ]),
  );
}

function stretchesOf(runs: readonly Trajectory[]): string {
  return printed(
    [
      "run",
      "opened",
      "ending",
      "elapsed h",
      "work h",
      "first candidate",
      "first read",
      "promotions at",
      "confirmed",
      "second gap over first",
      "less its starter reads",
      "longest gap",
      "since the last",
    ],
    runs.map((run) => {
      const [first, second] = run.promotions.map(({ hour }) => hour);
      const last = run.promotions.at(-1)?.hour ?? 0;
      const count = (of: (one: Promotion) => boolean) => run.promotions.filter(of).length;
      // A starter comparison in the gap is owed by the host, and no candidate needs it.
      const owed = run.readings.filter(
        ({ lead, hour }) => lead !== null && hour > (first ?? 0) && hour <= (second ?? 0),
      );
      const gap = (less: number) =>
        first === undefined || second === undefined ? "-" : fixed((second - first - less) / first);
      return [
        run.name,
        run.opened.slice(5, 16),
        run.ending ?? (run.cut === null ? "none" : `none, cut in ${run.cut}`),
        fixed(run.elapsed),
        fixed(run.work),
        fixed(run.candidate),
        fixed(run.readings[0]?.hour ?? null),
        run.promotions.map(({ hour }) => fixed(hour)).join(", ") || "none",
        `${String(count(({ confirmed }) => confirmed !== null))} confirmed, ${String(count(({ read }) => read))} read, ${String(count(({ read }) => !read))} never read`,
        gap(0),
        gap(owed.reduce((sum, { took }) => sum + (took ?? 0), 0)),
        fixed(longestGap(run)),
        fixed(run.work - last),
      ];
    }),
  );
}

function comparisonsOf(run: Trajectory): string {
  const sideCell = (side: Side | null) =>
    side === null
      ? "-"
      : `${fixed(side.turns / Math.max(side.results, 1))}, ${String(side.valid)}/${String(side.results)}`;
  return [
    `#### ${run.name}`,
    printed(
      [
        "comparison",
        "work h",
        "took",
        "reading",
        "tally",
        "A/A",
        "points a task",
        "lead over the Starter",
        "Starter turns, valid",
        "built turns, valid",
        "median task grade",
      ],
      run.readings.map((one) => [
        one.session,
        fixed(one.hour),
        fixed(one.took),
        one.reading,
        one.tally,
        one.aa,
        fixed(one.each, 0),
        fixed(one.lead, 0),
        sideCell(one.starter),
        sideCell(one.built),
        fixed(one.grade),
      ]),
    ),
  ].join("\n");
}

export function trajectoryText(
  campaigns: readonly { readonly name: string; readonly log: string; readonly events: readonly LogEvent[] }[],
  options: {
    readonly grades: Grades | null;
    readonly hours: readonly number[];
  },
): string {
  const { grades, hours } = options;
  const runs = campaigns.map(({ name, events }) => trajectoryOf(name, events, grades));
  runs.sort((a, b) => Date.parse(a.opened) - Date.parse(b.opened));
  const weights = new Map<string, HarnessSize | null>();
  const weight = (run: Trajectory, harness: string | null) => {
    if (harness === null) return null;
    const log = campaigns.find(({ name }) => name === run.name)?.log ?? "";
    const id = `${run.name}\t${harness}`;
    if (!weights.has(id)) weights.set(id, weightOf(join(dirname(log), "states", harness)));
    return weights.get(id) ?? null;
  };
  const climbed = byHour(runs, hours, (run, hour) => {
    const by = run.promotions.filter((one) => one.hour <= hour);
    return `${String(by.length)} (${String(by.filter(({ confirmed }) => confirmed !== null && confirmed <= hour).length)})`;
  });
  const led = byHour(runs, hours, (run, hour) =>
    fixed(run.readings.findLast((one) => one.hour <= hour && one.lead !== null)?.lead ?? null, 0),
  );
  const weighed = byHour(runs, hours, (run, hour) => {
    const of = weight(run, referenceAt(run, hour));
    return of === null ? "?" : `${String(of.guide)}/${String(of.files)}/${String(of.lines)}`;
  });
  return [
    "Runs of different commits on different tasks, described side by side: only a comparison on one set of tasks says which harness is better. `.` means the run had stopped by that hour.",
    "### Stretches, in work hours",
    stretchesOf(runs),
    "### Promotions by the hour, confirmed in brackets",
    climbed,
    "### Points a task over the Starter, the last read by the hour",
    led,
    "### The reference's weight by the hour: guide lines / own program files / their lines",
    weighed,
    "### Each comparison",
    ...runs.map(comparisonsOf),
  ].join("\n\n");
}

const DOMAIN_EXTENSIONS_DIR = ".wri/domains";
export const DEFAULT_MIN_PROMO = 1;
const MIN_CUSTOM_LANE = 21;
const MAX_CUSTOM_LANE = 99;

interface DomainConfig {
  readonly minPromo?: number;
  readonly bench?: string;
  readonly store?: string;
}

interface PairedArm {
  readonly arm: string;
  readonly baselineArm: string;
  readonly builtTier: SolverTier;
  readonly baselineTier: SolverTier;
  readonly harness: string;
  readonly runtime: string;
  readonly tasks: number;
}

export interface DomainReadiness {
  readonly campaign: string;
  readonly log: string;
  readonly pack: string;
  readonly domain: string;
  readonly promotions: number;
  readonly minPromo: number;
  readonly meetsMinPromo: boolean;
  readonly evalsActive: boolean;
  readonly promotedDigests: readonly string[];
  readonly bench: Bench | null;
  readonly store: string | null;
  readonly pairedArm: PairedArm | null;
  readonly extensionDirs: readonly string[];
  readonly customLanes: readonly Lane[];
  readonly ablationNeeded: boolean;
  readonly ablationCommand: string | null;
}

interface ReadinessOptions {
  readonly campaign: string;
  readonly log: string;
  readonly events: readonly LogEvent[];
  readonly repo: string;
  readonly minPromo?: number | undefined;
  readonly benchName?: string | undefined;
  readonly armName?: string | undefined;
  readonly withEvals?: boolean | undefined;
  readonly benches?: readonly Bench[] | undefined;
  readonly extensionsRoot?: string | undefined;
  readonly storeOverride?: string | undefined;
}

export function packMatches(pack: string, pattern: string): boolean {
  return pack === pattern || pack.startsWith(`${pattern}-`);
}

function readDomainConfig(dir: string): DomainConfig {
  const file = join(dir, "config.json");
  if (!existsSync(file)) return {};
  const raw = asRecord(capturedJsonParse(readFileSync(file, "utf8")));
  if (raw === null) throw new Error(`${file}: expected a JSON object`);
  const { minPromo, bench, store } = raw;
  if (minPromo !== undefined && (!isNumber(minPromo) || !Number.isSafeInteger(minPromo) || minPromo < 0)) {
    throw new Error(`${file}: minPromo takes a non-negative integer`);
  }
  if (bench !== undefined && (!isString(bench) || bench === "")) {
    throw new Error(`${file}: bench takes a non-empty string`);
  }
  if (store !== undefined && (!isString(store) || store === "")) {
    throw new Error(`${file}: store takes a non-empty string`);
  }
  return {
    ...keyIfDefined("minPromo", minPromo),
    ...keyIfDefined("bench", bench),
    ...keyIfDefined("store", store),
  };
}

function readCustomLanes(dir: string, seen: Set<number>): Lane[] {
  const file = join(dir, LANES_FILE);
  if (!existsSync(file)) return [];
  const parsed = lanesOf(readFileSync(file, "utf8"));
  for (const lane of parsed) {
    if (lane.number < MIN_CUSTOM_LANE || lane.number > MAX_CUSTOM_LANE) {
      throw new Error(
        `${file}: lane ${String(lane.number)} must use a 2-digit number in ${String(MIN_CUSTOM_LANE)}–${String(MAX_CUSTOM_LANE)}`,
      );
    }
    if (seen.has(lane.number)) throw new Error(`${file}: duplicate custom lane ${String(lane.number)}`);
    seen.add(lane.number);
  }
  return parsed;
}

export function findPairedArm(
  store: string,
  promotedDigests: readonly string[],
  explicitArm?: string,
): PairedArm | null {
  const digestRank = new Map(promotedDigests.map((digest, index) => [digest, index]));
  const matches = pairedArmsOf(readJudgedStore(store)).flatMap((pair) => {
    if (pair.runtime !== pair.baselineRuntime) return [];
    if (explicitArm !== undefined && pair.arm !== explicitArm) return [];
    const rank = digestRank.get(pair.harness);
    if (explicitArm === undefined && rank === undefined) return [];
    return [
      {
        arm: pair.arm,
        baselineArm: pair.baselineArm,
        builtTier: pair.builtTier,
        baselineTier: pair.baselineTier,
        harness: pair.harness,
        runtime: pair.runtime,
        tasks: pair.sharedTasks.length,
        rank: rank ?? -1,
      },
    ];
  });
  matches.sort((one, other) => {
    if (other.rank !== one.rank) return other.rank - one.rank;
    const onePi = one.runtime === "pi-durable" ? 1 : 0;
    const otherPi = other.runtime === "pi-durable" ? 1 : 0;
    if (otherPi !== onePi) return otherPi - onePi;
    if (other.tasks !== one.tasks) return other.tasks - one.tasks;
    const oneBare = one.baselineTier === "bareSolver" ? 1 : 0;
    const otherBare = other.baselineTier === "bareSolver" ? 1 : 0;
    if (otherBare !== oneBare) return otherBare - oneBare;
    return one.arm.localeCompare(other.arm);
  });
  const [best] = matches;
  if (best === undefined) return null;
  const { rank: _rank, ...paired } = best;
  return paired;
}

export function domainReadinessOf(options: ReadinessOptions): DomainReadiness {
  const { campaign, log, events, repo } = options;
  const pack = packOf(campaign);
  const domain = domainOf(campaign);
  const promotedDigests = epochsOf(events).flatMap(({ promoted }) => (promoted === null ? [] : [promoted]));
  const promotions = promotedDigests.length;
  const extRoot = options.extensionsRoot ?? join(mainTree(repo), DOMAIN_EXTENSIONS_DIR);
  const extensionDirs = [...new Set([domain, pack])]
    .map((name) => join(extRoot, name))
    .filter((dir) => existsSync(dir));
  const seen = new Set<number>();
  const mergedConfig: { minPromo?: number; bench?: string; store?: string } = {};
  const customLanes: Lane[] = [];
  for (const dir of extensionDirs) {
    Object.assign(mergedConfig, readDomainConfig(dir));
    customLanes.push(...readCustomLanes(dir, seen));
  }
  const allBenches = options.benches ?? benchesForRoot(repo);
  const wantedBench = options.benchName ?? mergedConfig.bench;
  const bench =
    allBenches.find((one) =>
      wantedBench === undefined
        ? one.packs.some((pattern) => packMatches(pack, pattern))
        : one.name === wantedBench,
    ) ?? null;
  const minPromo = options.minPromo ?? mergedConfig.minPromo ?? bench?.minPromo ?? DEFAULT_MIN_PROMO;
  const meetsMinPromo = promotions >= minPromo;
  const evalsActive = meetsMinPromo || options.withEvals === true;
  const rawStore =
    options.storeOverride ?? mergedConfig.store ?? (bench === null ? null : recordsHere(bench));
  const store =
    rawStore === null ? null : isAbsolute(rawStore) ? rawStore : resolve(dirname(extRoot), rawStore);
  const pairedArm =
    store !== null && existsSync(store) ? findPairedArm(store, promotedDigests, options.armName) : null;
  const ablationNeeded = bench !== null && meetsMinPromo && pairedArm === null;
  const ablationCommand = ablationNeeded ? `bun run runs bench ${campaign}` : null;
  return {
    campaign,
    log,
    pack,
    domain,
    promotions,
    minPromo,
    meetsMinPromo,
    evalsActive,
    promotedDigests,
    bench,
    store,
    pairedArm,
    extensionDirs,
    customLanes,
    ablationNeeded,
    ablationCommand,
  };
}

export function formatDomainCheck(readiness: DomainReadiness): string {
  const lines = [
    `campaign: ${readiness.campaign}`,
    `domain: ${readiness.domain} (pack: ${readiness.pack})`,
    `promotions: ${String(readiness.promotions)} (minPromo: ${String(readiness.minPromo)} — ${readiness.meetsMinPromo ? "met" : "below threshold"})`,
    `benchmark: ${readiness.bench === null ? "none configured in EVAL_RUNNER" : `${readiness.bench.name} (store: ${readiness.store ?? "none"})`}`,
    `paired external arm: ${readiness.pairedArm === null ? "none found" : `${readiness.pairedArm.arm} (${readiness.pairedArm.builtTier}) vs ${readiness.pairedArm.baselineArm} (${readiness.pairedArm.baselineTier}, ${readiness.pairedArm.runtime}, harness ${readiness.pairedArm.harness.slice(0, 8)}, ${String(readiness.pairedArm.tasks)} tasks)`}`,
    `domain extensions: ${readiness.extensionDirs.length === 0 ? `none (optional gitignored path: ${DOMAIN_EXTENSIONS_DIR}/${readiness.domain}/)` : readiness.extensionDirs.join(", ")}`,
    `custom lanes active: ${readiness.customLanes.map((lane) => `${String(lane.number)} (${lane.title})`).join(", ") || "none"}`,
  ];
  if (readiness.ablationCommand !== null) lines.push(`next (ablate first): ${readiness.ablationCommand}`);
  return lines.join("\n");
}
