/**
 * Event formatting, checkpoint triggers, and cross-host log/note search.
 *
 *   bun run runs search <pattern> [--regex] [--ignore-case] [--in logs|notes|all] [--max <chars>]
 */
import { CODEX_AUTH } from "#src/agent/backends/models.ts";
import { comparisonFloor } from "#src/campaign/admission.ts";
import { epochsOf, starterReads } from "#src/campaign/climb.ts";
import { isSignificant, scoresIn, type Tally, testOf } from "#src/kernel/compare.ts";
import { type EventKind, eventsOf, type LogEvent } from "#src/kernel/log.ts";
import { endingOf } from "#src/kernel/reports.ts";
import { smallestSteps, sizeLines } from "#src/kernel/size.ts";
import { HOUR_MS } from "#src/meta/clock.ts";
import { existsSync, lstatSync, mkdtempSync, realpathSync } from "#src/meta/filesystem.ts";
import { mainTree } from "#src/meta/git.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, isBoolean, isNumber, isString, type JsonObject } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { homedir, tmpdir } from "#src/meta/os.ts";
import { dirname, join } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import { plural } from "#src/meta/text.ts";
import { type Host, hostsOf } from "./host-config.ts";
import { everyRun, isCampaign, Misused } from "./registry.ts";
import { askedScript } from "./snapshots.ts";

export const REPORTED = "comparison.reported";
export const PROMOTED = "harness.promoted";
export const ENDED = "campaign.ended";
const DIGEST_CHARS = 8;

/** Decision points: each promotion from the first opens a prediction backtrack, up to the ceiling
 *  of five, and a run that has not promoted is looked at after twelve hours. */
export const TRIGGER_AT = { firstPromotion: 1, ceilingPromotions: 5, hours: 12 } as const;
export const DRIVER = ".claude/skills/run-improvement-campaign/scripts/wri2p2.ts";

/** One promotion in a campaign and its first scored starter confirmation comparison (`epochsOf`). */
export interface Promotion {
  readonly digest: string;
  readonly read: {
    readonly session: string;
    readonly tally: Tally;
    /** Whether the reference cleared the significance level against the starter (unbilled). */
    readonly confirmed: boolean;
    /** The tally over tasks written after the promotion (absent on older peer logs). */
    readonly writtenAfter?: Tally;
  } | null;
}

export interface Progress {
  readonly live: boolean;
  readonly promotions: number;
  readonly compared: number;
  /** Whether any scored comparison ended with every task tied. */
  readonly allTied: boolean;
  readonly ending: string | null;
  readonly hours: number;
}

export const minutes = (ms: number) => `${String(Math.round(ms / 60_000))}m`;
export const dollars = (value: number) => `$${value.toFixed(2)}`;
export const short = (value: unknown) => (isString(value) ? value.replaceAll(/\s+/g, " ").slice(0, 160) : "");
export const word = (value: unknown) => (isString(value) || isNumber(value) ? String(value) : "?");
const sized = (value: unknown) => (Array.isArray(value) ? value.length : 0);

const cost = (data: JsonObject) =>
  `${isNumber(data.seconds) ? ` in ${minutes(data.seconds * 1000)}` : ""}${isNumber(data.billed) ? `, ${dollars(data.billed)}` : ""}`;

/**
 * The supply and A/A parts of a `comparison.reported` line, flagged where supply is below its floor
 * or the A/A control clears.
 */
function factorsOf(data: JsonObject): { text: string; flag: boolean } {
  const informative = asRecord(asRecord(data.valid)?.informative)?.old;
  const level = isNumber(data.level) ? data.level : 0.02;
  const floor = comparisonFloor(level);
  const noise = asRecord(data.noise);
  const scores = Array.isArray(noise?.differences) ? scoresIn(noise) : undefined;
  const aa = scores === undefined ? null : testOf(scores);
  const clears = scores !== undefined && isSignificant(scores, level);
  const lowSupply = isNumber(informative) && informative < floor;
  const parts = [
    isNumber(informative)
      ? `supply ${String(informative)}/${word(data.tasks)} informative (floor ${String(floor)})`
      : "",
    aa === null
      ? ""
      : `A/A ${String(aa.wins)}-${String(aa.losses)}-${String(aa.ties)}${clears ? " false positive" : ""}`,
  ].filter((part) => part !== "");
  return {
    text: parts.map((part) => ` · ${part}`).join(""),
    flag: clears || lowSupply,
  };
}

function reportHead(data: JsonObject): string {
  const settled = asRecord(data.settled);
  if (settled !== null) {
    return `◆ manually adjudicated as ${word(data.reading)}: ${word(settled.labelled)} labelled, ${word(settled.defects)} check defects`;
  }
  if (data.capped === true) {
    return `⚠ reported ${word(data.reading)}: budget cap cut ${asRecord(data.scored) === null ? "comparison short" : "starter solves short (test retained)"}`;
  }
  const aside = sized(data.aside);
  if (aside > 0) {
    const counted = asRecord(data.counted);
    const level = isNumber(data.level) ? data.level : 0.02;
    const flips = data.reading === "step" && counted !== null && !isSignificant(scoresIn(counted), level);
    return `⚠ reported ${word(data.reading)} (${plural(aside, "task")} set aside awaiting operator labels${flips ? `; with their rejections counted it reads ${word(counted.wins)}-${word(counted.losses)}-${word(counted.ties)}, no step` : ""})`;
  }
  return `${data.reading === "not-scored" ? "⚠" : "◆"} reported ${word(data.reading)}`;
}

function reportLine(data: JsonObject): string {
  const head = reportHead(data);
  const { text, flag } = factorsOf(data);
  return `${flag ? head.replace(/^◆/, "⚠") : head}${text}`;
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
  const mark = smallestSteps(tasks, data.level).length === 0 ? "⚠" : "·";
  return `${mark} ${terms.join(", ")}: ${sizeLines(tasks, data.level)[0] ?? ""}`;
}

/** Formatters for operator-relevant campaign events; absent kinds are routine trace events. */
export const EVENT_FORMATTERS: Partial<Record<EventKind, (data: JsonObject) => string | null>> = {
  "exam.drafted": (data) => {
    const draft = asRecord(data.draft);
    return `◆ exam drafted: ${plural(sized(draft?.checks), "check")}, ${plural(sized(draft?.tasks), "task")}`;
  },
  "exam.revised": (data) => `◆ exam revised (${word(data.kind)}): ${short(data.why)}`,
  "checker.read": (data) => {
    const faults = sized(data.faults);
    const nothing = asRecord(data.doNothing);
    const head = faults > 0 ? `⚠ checker audit found ${plural(faults, "fault")}` : "◆ checker audited";
    return `${head}: ${plural(sized(data.rows), "check")}, ${String(sized(data.admitted))} admitted, ${word(data.controls)} controls, do-nothing rejected on ${word(nothing?.rejected)}/${word(nothing?.tasks)} tasks`;
  },
  "contract.frozen": (data) => {
    const head =
      isNumber(data.faults) && data.faults > 0
        ? `⚠ contract frozen despite ${plural(data.faults, "fault")}`
        : "◆ contract frozen";
    return `${head} (${plural(sized(data.admitted), "check")} admitted)`;
  },
  "build.started": (data) => `· build ${word(data.session)} started on ${word(data.model)}`,
  "exam.started": (data) => `· exam ${word(data.session)} started on ${word(data.model)}`,
  "build.finished": (data) => {
    const harness = data.changed === true ? "modified harness" : "harness unchanged";
    const broken = short(data.broken);
    return `◆ build ended (${word(data.ended)})${isBoolean(data.changed) ? `, ${harness}` : ""}${broken === "" ? "" : `, broken: ${broken}`}${cost(data)}`;
  },
  "exam.finished": (data) => {
    const head = `◆ exam ${word(data.session)} ended${cost(data)}`;
    if (!isNumber(data.proposed)) return head;
    return `${head}: held out ${String(sized(data.held))}/${String(data.proposed)} proposed, ${String(sized(data.refused))} refused`;
  },
  "harness.version": (data) =>
    `· harness ${word(data.version).slice(0, DIGEST_CHARS)}${short(data.note) === "" ? "" : `: ${short(data.note)}`}`,
  "solve.finished": (data) => {
    const ending = asRecord(data.ending);
    if (ending?.outcome !== "non-result" || ending.cancelledBy === "admission") return null;
    return `⚠ solve returned non-result (${word(ending.kind)}): ${short(ending.reason)}`;
  },
  [ENDED]: (data) =>
    `◆ campaign ended (${word(data.ending)})${isString(data.successor) ? ` -> ${data.successor}` : ""}: ${short(data.why)}`,
  "campaign.waited": (data) =>
    isString(data.for)
      ? `⚠ waited ${isNumber(data.ms) ? minutes(data.ms) : "?"} for ${data.for}${isString(data.until) ? ` until ${data.until}` : ""}`
      : null,
  "referee.finding": (data) => `· Referee on ${word(data.task)}: ${short(data.reason)}`,
  "referee.draft": (data) =>
    `· Referee audited draft ${word(data.session)} (${word(data.verdict)}): ${short(data.summary)}`,
  "comparison.started": startLine,
  [REPORTED]: reportLine,
};

export function promotionsOf(events: readonly LogEvent[]): Promotion[] {
  const reads = starterReads(events);
  return epochsOf(events)
    .slice(1)
    .map(({ reference, starter_read: session, starter_tally: tally, confirmed }) => {
      const after = reads.find((each) => each.session === session)?.origins["written after"].whole;
      return {
        digest: reference.slice(0, DIGEST_CHARS),
        read:
          session === null || tally === null
            ? null
            : { session, tally, confirmed: confirmed === true, ...keyIfDefined("writtenAfter", after) },
      };
    });
}

/**
 * Lines for promotions and starter confirmations beyond `seen`, flagging unconfirmed promotions and
 * checkpoints ready for backtracking or pause.
 */
export function climbed(
  row: { readonly name: string; readonly promotions: readonly Promotion[] },
  seen: { readonly promotions: number; readonly reads: readonly string[] },
): { line: string; look: boolean }[] {
  const lines = row.promotions.flatMap(({ digest, read }, at) => {
    const nth = String(at + 1);
    const promoted =
      at < seen.promotions
        ? []
        : [
            {
              line: `promotion ${nth}, harness ${digest}${read === null ? " (waiting for Starter Pack check on fresh tasks before pausing)" : ""}`,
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
  } of eventsOf(log, [PROMOTED, REPORTED])) {
    if (at < from) continue;
    before ??= promotionsOf(log.slice(0, at));
    if (kind === REPORTED && before.length === 0) continue;
    const promotions = promotionsOf(log.slice(0, at + 1));
    const reads = before.flatMap(({ read }) => (read === null ? [] : [read.session]));
    const lines = climbed({ name, promotions }, { promotions: before.length, reads });
    if (lines.length > 0) {
      found.set(
        at,
        lines.map(({ line, look }) => `${look ? "⚠" : "◆"} ${line}`),
      );
    }
    before = promotions;
  }
  return found;
}

export function progressOf<Run extends { readonly live: boolean }>(
  seen: Run,
  events: readonly LogEvent[],
  now: number,
): Run & Progress {
  const last = events.at(-1);
  const opened = Date.parse(events[0]?.at ?? "");
  const reported = eventsOf(events, REPORTED);
  return {
    ...seen,
    promotions: eventsOf(events, PROMOTED).length,
    compared: reported.length,
    // A comparison that scored nothing tested nothing, so its empty tally is no tie.
    allTied: reported.some(({ event: { data } }) => {
      const scored = asRecord(data.scored);
      return data.reading !== "not-scored" && scored?.wins === 0 && scored.losses === 0;
    }),
    ending: endingOf(events),
    hours: Number.isNaN(opened) ? 0 : ((seen.live ? now : Date.parse(last?.at ?? "")) - opened) / HOUR_MS,
  };
}

/**
 * The reason `row` has reached a decision point or investigation trigger, or null while it should
 * go on unattended.
 */
export function triggerOf(row: Progress): string | null {
  if (row.promotions >= TRIGGER_AT.firstPromotion) return plural(row.promotions, "promotion");
  if (row.allTied) return "all tasks tied in comparison";
  if (row.hours >= TRIGGER_AT.hours) return `${row.hours.toFixed(1)} h since opening`;
  if (!row.live && row.compared > 0 && row.ending !== "revise") {
    return `closed${row.ending === null ? "" : ` (${row.ending})`}`;
  }
  return null;
}

/** The UTC time (rounded up to the second) at which a live run reaches its 12 h clock bound. */
export const clockTurns = (row: Pick<Progress, "hours">, now: number): string =>
  new Date(Math.ceil((now + (TRIGGER_AT.hours - row.hours) * HOUR_MS) / 1000) * 1000)
    .toISOString()
    .replace(".000Z", "Z");

/** The command that advances a triggered run: pause if live, open an investigation if stopped. */
export const openingCommand = (run: { readonly name: string; readonly live: boolean }, on = ""): string =>
  run.live ? `bun run runs ${on}pause ${run.name} --after reported --yes` : `bun ${DRIVER} open ${run.name}`;

interface Match {
  readonly path: string;
  readonly line: number;
  readonly text: string;
  readonly at: number;
}
interface SearchResult {
  readonly matches: readonly Match[];
}
interface Query {
  readonly pattern: string;
  readonly regex: boolean;
  readonly ignoreCase: boolean;
}
interface SearchDependencies {
  readonly hosts?: readonly Host[];
  readonly local?: (query: Query, scope: string) => Promise<SearchResult>;
  readonly transport?: typeof askedScript;
  readonly print?: (text: string) => void;
}

const SEARCH_SCRIPT = "tools/runs/summary.ts";
const SEARCH_DEADLINE = 30_000;
const SEARCH_EXCLUDED = [
  "node_modules",
  ".git",
  ".env*",
  ".accounts",
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  "*credential*",
  "*secret*",
  "*token*",
  "*password*",
  "*passwd*",
  "*oauth*",
  CODEX_AUTH,
  "id_*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.keystore",
  "*.kdbx",
  ".netrc",
  ".npmrc",
  ".bunfig.toml",
];
const EXCLUSION_GLOBS = SEARCH_EXCLUDED.map((pattern) => new Bun.Glob(pattern));
const SEARCH_OPTIONS = {
  regex: { type: "boolean", default: false },
  "ignore-case": { type: "boolean", default: false },
  in: { type: "string", default: "all" },
  max: { type: "string", default: "20000" },
} as const;

const permittedPath = (path: string): boolean =>
  !path.split(/[\\/]/).some((part) => EXCLUSION_GLOBS.some((glob) => glob.match(part.toLowerCase())));

const checkedQuery = (query: Query): void => {
  if (query.pattern.includes("\n")) throw new Error("search takes a single-line pattern");
};

function searchRootsOf(scope: string): string[] {
  const repo = runtimeProcess.cwd();
  const main = mainTree(repo);
  const logs =
    scope === "notes"
      ? []
      : everyRun(repo)
          .filter(isCampaign)
          .map((run) => dirname(run.path));
  const notes = scope === "logs" ? [] : [join(main, "notes"), join(main, "docs")];
  return [...logs, ...notes].filter(existsSync);
}

function rgPath(): string {
  const found = Bun.which("rg") ?? Bun.which("rg", { PATH: join(homedir(), ".local", "bin") });
  if (found === null) throw new Error("rg is not installed on this host");
  return found;
}

export async function searchLocal(query: Query, roots: readonly string[]): Promise<SearchResult> {
  checkedQuery(query);
  const safePaths = roots.filter(
    (path) => permittedPath(path) && permittedPath(realpathSync(path)) && !lstatSync(path).isSymbolicLink(),
  );
  const safeRoots = safePaths.filter(
    (path) => !safePaths.some((parent) => parent !== path && path.startsWith(`${parent}/`)),
  );
  if (safeRoots.length === 0) return { matches: [] };
  const {
    stdout: output,
    stderr: errors,
    exitCode: code,
  } = await runCaptured(
    [
      rgPath(),
      "--json",
      "--hidden",
      "--no-ignore",
      "--no-config",
      "--color=never",
      "--crlf",
      ...SEARCH_EXCLUDED.flatMap((glob) => ["--iglob", `!${glob}`]),
      ...(query.regex ? [] : ["--fixed-strings"]),
      ...(query.ignoreCase ? ["--ignore-case"] : []),
      "--",
      query.pattern,
      ...safeRoots,
    ],
    { timeout: SEARCH_DEADLINE },
  );
  if (code !== 0 && code !== 1) throw new Error(errors.trim() || "rg search failed or timed out");
  const matches: Match[] = [];
  for (const row of output.split("\n").filter((line) => line !== "")) {
    const event = parseJsonAs<{
      type: string;
      data: {
        path: { text?: string };
        lines: { text?: string };
        line_number: number;
        submatches: readonly { start: number }[];
      };
    }>(row);
    if (event.type !== "match") continue;
    const { path, lines, line_number: line, submatches } = event.data;
    if (path.text === undefined || lines.text === undefined) throw new Error("rg returned non-UTF-8 text");
    const at = Buffer.from(lines.text)
      .subarray(0, submatches[0]?.start ?? 0)
      .toString().length;
    matches.push({ path: path.text, line, text: lines.text.replace(/\r?\n$/, ""), at });
  }
  return { matches };
}

async function displaySearch(
  results: readonly { host: string; result?: SearchResult; error?: string }[],
  max: number,
  print: (text: string) => void,
): Promise<void> {
  const whole: string[] = [];
  const shown: string[] = [];
  let [characters, shownMatches] = [0, 0];
  let cut = false;
  for (const { host, result, error } of results) {
    print(
      `${host}: ${result === undefined ? `search failed (${error ?? "unavailable or timed out"})` : `${String(result.matches.length)} found`}`,
    );
    for (const match of result?.matches ?? []) {
      const prefix = `${host} ${match.path}:${match.line}: `;
      whole.push(`${prefix}${match.text}\n`);
      const start = Math.max(0, match.at - 100);
      const from = match.text.length <= 300 ? 0 : start;
      const window = match.text.length <= 300 ? match.text : match.text.slice(from, from + 298);
      const text = `${from > 0 ? "…" : ""}${window}${from + window.length < match.text.length ? "…" : ""}`;
      const row = `${prefix}${text}\n`;
      cut ||= text !== match.text;
      if (characters + row.length <= max) {
        shown.push(row);
        characters += row.length;
        shownMatches += 1;
      } else cut = true;
    }
  }
  if (shown.length > 0) print(shown.join("").slice(0, -1));
  if (!cut) return;
  const file = join(mkdtempSync(join(tmpdir(), "ana-search-")), "matches.log");
  const full = whole.join("");
  await Bun.write(file, full);
  print(
    `shown ${shownMatches}/${whole.length} matches, ${characters}/${full.length} characters; full output: ${file}`,
  );
}

export async function search(args: readonly string[], dependencies: SearchDependencies = {}): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    options: SEARCH_OPTIONS,
    allowPositionals: true,
  });
  const [pattern, extra] = positionals;
  const scope = values.in;
  const max = Number(values.max);
  if (pattern === undefined || extra !== undefined || !["logs", "notes", "all"].includes(scope)) {
    throw new Misused();
  }
  if (!Number.isSafeInteger(max) || max < 1) throw new Error("--max takes a positive integer");
  const query = { pattern, regex: values.regex, ignoreCase: values["ignore-case"] };
  checkedQuery(query);
  const targets = dependencies.hosts ?? hostsOf();
  const local =
    dependencies.local ?? ((asked: Query, within: string) => searchLocal(asked, searchRootsOf(within)));
  const here = Promise.resolve()
    .then(() => local(query, scope))
    .then(
      (result) => ({ host: "here", result }),
      (error: unknown) => ({ host: "here", error: errorMessage(error) }),
    );
  const remoteArgs = [
    "--in",
    scope,
    ...(query.regex ? ["--regex"] : []),
    ...(query.ignoreCase ? ["--ignore-case"] : []),
    "--",
    pattern,
  ];
  const away = Promise.all(
    targets.map(async (host) => {
      try {
        const [reply] = await (dependencies.transport ?? askedScript)(
          SEARCH_SCRIPT,
          remoteArgs,
          [host],
          "configured",
        );
        if (reply?.lines === null || reply?.lines === undefined) return { host: host.name };
        return { host: host.name, result: parseJsonAs<SearchResult>(reply.lines.join("\n")) };
      } catch (error) {
        return { host: host.name, error: errorMessage(error) };
      }
    }),
  );
  const [own, peers] = await Promise.all([here, away]);
  const results = [own, ...peers];
  await displaySearch(results, max, dependencies.print ?? console.log);
  if ("error" in own || !results.some((one) => "result" in one)) runtimeProcess.exitCode = 1;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    options: SEARCH_OPTIONS,
    allowPositionals: true,
  });
  const pattern = positionals[0];
  if (pattern === undefined) throw new Error("search needs a pattern");
  console.log(
    JSON.stringify(
      await searchLocal(
        { pattern, regex: values.regex, ignoreCase: values["ignore-case"] },
        searchRootsOf(values.in),
      ),
    ),
  );
}
