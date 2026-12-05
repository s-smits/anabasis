/**
 * Campaign status and incremental event pulse (`bun run runs pulse` and `bun run runs status`):
 *
 *   bun run runs pulse [<part of a name> ...] [--every 290] [--state .ana/runs-pulse.json]
 *     [--here] [--ack <token>]
 *   bun run runs status [--all]
 */
import { type EventKind, type LogEvent, read as readEvents } from "#src/kernel/log.ts";
import { endingOf } from "#src/kernel/reports.ts";
import { degradations, traceKind } from "#src/kernel/trace.ts";
import { billedAll } from "#src/kernel/meter.ts";
import { solvesIn } from "#src/kernel/solves.ts";
import { DAY_MS, HOUR_MS } from "#src/meta/clock.ts";
import { sha256 } from "#src/meta/digest.ts";
import { existsSync, readFileSync, rmSync, statfsSync } from "#src/meta/filesystem.ts";
import { mainTree } from "#src/meta/git.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { isNumber, isString } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { availableParallelism, loadavg } from "#src/meta/os.ts";
import { basename, resolve } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { plural } from "#src/meta/text.ts";
import { hostsOf } from "./host-config.ts";
import {
  lastLaunch,
  launchedIn,
  type Life,
  lifeOf,
  runReason,
  type RunState,
  runState,
  stateOf,
  unlaunchedSeed,
} from "./receipt.ts";
import {
  ARCHIVE,
  archiveOf,
  campaignsIn,
  everyRun,
  fileStat,
  HERE,
  isCampaign,
  logEvents,
  Misused,
  openComparisons,
  processes,
  readLog,
  remember,
  type Run,
  runs,
  withinDeadline,
  writers,
} from "./registry.ts";
import { asked, hosts } from "./snapshots.ts";
import {
  climbAt,
  dollars,
  DRIVER,
  ENDED,
  EVENT_FORMATTERS,
  minutes,
  openingCommand,
  progressOf,
  PROMOTED,
  promotionsOf,
  REPORTED,
  short,
  TRIGGER_AT,
  triggerOf,
  word,
} from "./summary.ts";
import { firstComparisonDelay } from "./view.ts";

interface Seen {
  readonly lines: number;
  readonly open: boolean;
  readonly quiet: boolean;
  readonly heldOff?: boolean;
  readonly due?: boolean | string;
  readonly state?: string;
}
interface Look {
  readonly state: RunState;
  readonly status: string;
  readonly said: readonly string[];
  readonly seen: Seen;
}
interface Memory {
  readonly freeGiB: number | null;
  readonly logs: Record<string, Seen>;
  readonly acks?: Readonly<Record<string, string>>;
  readonly down?: readonly string[];
}

const RECENT_MS = DAY_MS;
const NEWEST = 3;
const GIB = 2 ** 30;
const BEGAN = "comparison.started";
const STARTS: ReadonlySet<string> = new Set(["build.started", "exam.started", BEGAN]);
const LOAD_WAIT_MS = 15 * 60_000;
const PEERS_MS = 33_000;
const ACK_LINE = /^ack ([0-9a-f]+)$/;

const count = (log: readonly LogEvent[], kind: EventKind) => log.filter((e) => e.kind === kind).length;

function standing(run: Run, log: readonly LogEvent[]) {
  const solves = solvesIn(log);
  const begun = launchedIn(run, log);
  const start = Math.max(
    0,
    log.findLastIndex(({ kind }) => STARTS.has(kind)),
  );
  const solved = log.findLastIndex(({ kind }) => kind === "solve.started");
  const work = log.slice(Math.max(start, solved));
  const led = log.some(({ kind }) => kind === "campaign.opened");
  const end: EventKind = led ? ENDED : log[start]?.kind === "exam.started" ? "exam.finished" : run.end;
  const running = solves.filter(({ finished, started }) => finished === null && started >= begun).length;
  const ended = log.at(-1)?.kind === ENDED || (running === 0 && count(work, end) > 0);
  return { solves, start, work, end, running, begun, ended };
}
type Standing = ReturnType<typeof standing>;

function stage(log: readonly LogEvent[], { start, work, running }: Standing, open: boolean): string {
  const report = work.findLast(({ kind }) => kind === REPORTED);
  if (report !== undefined) return `${open ? "" : "closed, "}reported ${word(report.data.reading)}`;
  if (!open) return "closed";
  const since = log.slice(start);
  const session = (["build", "exam"] as const).find(
    (role) => log[start]?.kind === `${role}.started` && count(since, `${role}.finished`) === 0,
  );
  if (session !== undefined) return `${session} turn ${String(count(since, traceKind(session, "turn")))}`;
  return running > 0 ? "solving" : "working";
}

function status(run: Run, log: readonly LogEvent[], stand: Standing, open: boolean, now: number): string {
  const { solves } = stand;
  const said = ["pass", "fail", "flagged", "non-result"].flatMap((outcome) => {
    const n = solves.filter(({ ending }) => ending?.outcome === outcome).length;
    return n === 0 ? [] : [`${String(n)} ${outcome}`];
  });
  const unfinished = solves.filter(({ finished }) => finished === null).length;
  const running = open ? stand.running : 0;
  if (running > 0) said.push(`${String(running)} running`);
  if (unfinished > running) said.push(`${String(unfinished - running)} unfinished`);
  const promoted = count(log, PROMOTED);
  if (promoted > 0) {
    const confirmed = promotionsOf(log).filter(({ read }) => read?.confirmed === true).length;
    said.push(`${String(promoted)} promoted, ${String(confirmed)} confirmed`);
  }
  const last = log.at(-1);
  return [
    `${run.name}${run.seed === true ? " (a seed)" : ""}  ${stage(log, stand, open)}`,
    `solves ${said.join(", ") || "none"}`,
    dollars(billedAll(log)),
    last === undefined ? "no events" : `${minutes(now - Date.parse(last.at))} since the last event`,
  ].join(" · ");
}

function troubles(log: readonly LogEvent[], from: number): string[] {
  const fresh = log.slice(from);
  const lines: string[] = [];
  const loaded = fresh.flatMap(({ kind, data }) =>
    kind === "campaign.waited" && !isString(data.for) && isNumber(data.ms) && data.ms > LOAD_WAIT_MS
      ? [data]
      : [],
  );
  const longest = loaded.toSorted((a, b) => Number(b.ms) - Number(a.ms))[0];
  if (longest !== undefined) {
    lines.push(
      `⚠ ${plural(loaded.length, "solve")} waited over ${minutes(LOAD_WAIT_MS)} for the load, the longest ${minutes(Number(longest.ms))} at load ${isNumber(longest.load) ? longest.load.toFixed(1) : "?"} on ${word(longest.cores)} cores`,
    );
  }
  const errors = fresh.flatMap((e) =>
    e.kind.endsWith(".turn") && isString(e.data.error) ? [e.data.error] : [],
  );
  if (errors.length > 0) {
    lines.push(`⚠ ${plural(errors.length, "failed turn")}: ${[...new Set(errors)].map(short).join("; ")}`);
  }
  const others = degradations(log, from);
  if (others.length > 0) {
    const served = others.reduce((s, r) => s + r.turns, 0);
    const which = [...new Set(others.map((r) => `${r.served} for ${r.asked}`))];
    lines.push(`⚠ ${plural(served, "turn")} served by another model: ${which.join("; ")}`);
  }
  return lines;
}

function folded(
  events: readonly { readonly line: string | null; readonly below: readonly string[] }[],
  lines: readonly string[],
): string[] {
  const heads: readonly { readonly line: string; readonly below: readonly string[] }[] = [
    ...events.flatMap(({ line, below }) => (line === null ? [] : [{ line, below }])),
    ...lines.map((line) => ({ line, below: [] })),
  ];
  const alike = Map.groupBy(heads, ({ line, below }, at) => (below.length === 0 ? line : at));
  return [...alike.values()].flatMap((same) =>
    same
      .slice(0, 1)
      .flatMap(({ line, below }) => [
        same.length === 1 ? line : `${line} (×${String(same.length)})`,
        ...below.map((one) => `  ${one}`),
      ]),
  );
}

function formatStateChanges(
  before: Seen | undefined,
  state: RunState,
  stand: Standing,
  open: boolean,
  now: number,
): string[] {
  const lines: string[] = [];
  if (state.kind === "quiet" && before?.quiet !== true) {
    lines.push(`⚠ quiet for ${minutes(now - state.since)}`);
  }
  if (state.kind !== "quiet" && before?.quiet === true) lines.push("· not quiet any more");
  if (before?.open === true && !open && !stand.ended) {
    lines.push(
      state.kind === "stopped" && state.pause !== undefined
        ? `· stopped by a pause left at ${state.pause.at} (${state.pause.why}) before ${stand.end}`
        : `⚠ the process is gone before ${stand.end}`,
    );
  }
  return lines;
}

function dueNotice(
  name: string,
  live: boolean,
  log: readonly LogEvent[],
  before: Seen | undefined,
  now: number,
): { dueKey: boolean | string; line: string | null } {
  const progress = progressOf({ live }, log, now);
  const due = triggerOf(progress);
  if (due === null) return { dueKey: false, line: null };
  const dueKey = progress.promotions > 0 ? due : progress.allTied ? "tied" : live ? "hours" : "closed";
  if (
    before?.due === undefined ||
    before.due === dueKey ||
    (before.due === true && progress.promotions === 0)
  ) {
    return { dueKey, line: null };
  }
  const step = live ? `bun ${DRIVER} due` : openingCommand({ name, live });
  const label =
    live && progress.promotions > 0 && progress.promotions < TRIGGER_AT.ceilingPromotions
      ? "decision point"
      : "investigation due";
  return { dueKey, line: `⚠ ${label}, ${due}: ${step}` };
}

export function pulse(
  run: Run,
  log: readonly LogEvent[],
  life: Life,
  before: Seen | undefined,
  { now }: { readonly now: number },
): Look {
  const stand = standing(run, log);
  const state = stateOf(log, life, now, stand.begun);
  const open = life.writing;
  const from = before?.lines ?? (log.at(-1)?.kind === ENDED ? log.length - 1 : log.length);
  const climb = climbAt(run.name, log, from);
  const events = log.slice(from).map(({ kind, data }, nth) => {
    const climbed = climb.get(from + nth) ?? [];
    return {
      line: kind === PROMOTED ? (climbed[0] ?? null) : (EVENT_FORMATTERS[kind]?.(data) ?? null),
      below: kind === PROMOTED ? climbed.slice(1) : climbed,
    };
  });
  const lines = [...troubles(log, from), ...formatStateChanges(before, state, stand, open, now)];
  const read = isCampaign(run) && run.seed !== true;
  const due = read ? dueNotice(run.name, open || life.kept, log, before, now) : null;
  if (due?.line !== null && due?.line !== undefined) lines.push(due.line);
  const waits = read && open && before?.heldOff !== true && !log.some(({ kind }) => kind === BEGAN);
  const delay = waits ? firstComparisonDelay(log) : null;
  if (delay?.long === true) {
    lines.push(`⚠ first comparison admissible for ${delay.hours.toFixed(2)} h without starting`);
  }
  return {
    state,
    status: status(run, log, stand, open, now),
    said: [...folded(events, lines), ...events.flatMap(({ line, below }) => (line === null ? below : []))],
    seen: {
      ...before,
      lines: log.length,
      open,
      quiet: state.kind === "quiet",
      state: state.kind,
      ...keyIfDefined("due", due?.dueKey),
      ...keyIfDefined("heldOff", delay?.long === true ? true : undefined),
    },
  };
}

async function look(names: readonly string[], memory: Memory): Promise<{ lines: string[]; memory: Memory }> {
  const running = processes();
  const all = runs().map((run) => ({ run, life: lifeOf(run, running), before: memory.logs[run.path] }));
  const chosen = all
    .filter(({ run, life, before }) =>
      names.length > 0
        ? names.some((n) => run.name.includes(n))
        : life.writing || life.kept || before?.open === true,
    )
    .flatMap((each) => {
      const read = readLog(each.run.path);
      return read === null ? [] : [{ ...each, ...read }];
    });
  const now = Date.now();
  const disk = statfsSync(".");
  const free = Math.round((disk.bavail * disk.bsize) / GIB);
  const gained = memory.freeGiB === null ? 0 : free - memory.freeGiB;
  const since =
    memory.freeGiB === null ? "" : ` (${gained >= 0 ? "+" : ""}${String(gained)} since the last look)`;
  const head = `${new Date(now).toISOString().slice(11, 16)}Z ${String(all.filter(({ life }) => life.writing).length)} open · load ${(loadavg()[0] ?? 0).toFixed(1)} of ${String(availableParallelism())} cores · ${String(free)} GiB free${since}`;
  const logs: Record<string, Seen> = { ...memory.logs };
  const said: string[] = [];
  for (const { run, life, before, events } of chosen) {
    const one = pulse(run, events, life, before, { now });
    const reasons = before?.state === one.state.kind ? [] : await runReason(run, one.state);
    const lines = [...one.said, ...reasons];
    if (before === undefined || lines.length > 0) said.push(one.status, ...lines.map((l) => `  ${l}`));
    logs[run.path] = one.seen;
  }
  return { lines: said.length === 0 ? [] : [head, ...said], memory: { ...memory, freeGiB: free, logs } };
}

function settle(state: string, ack: string): void {
  const pending = `${state}.pending`;
  if (!existsSync(pending)) return;
  try {
    const { token, memory } = parseJsonAs<{ token: string; memory: Memory }>(readFileSync(pending, "utf8"));
    if (token === ack) remember(state, capturedJsonStringify(memory));
  } catch {
    // Cut pending write is ignored.
  }
  rmSync(pending, { force: true });
}

async function pollPeerHosts(
  away: readonly { name: string; ask: ReturnType<typeof asked> }[],
  started: number,
  { acks = {}, down = [] }: Pick<Memory, "acks" | "down">,
): Promise<{ acks: Record<string, string>; down: string[]; unanswered: boolean }> {
  const tokens = { ...acks };
  const silent: string[] = [];
  let unanswered = false;
  for (const { name, ask } of away) {
    const [answer] = (await withinDeadline(ask, PEERS_MS - (performance.now() - started))) ?? [];
    const elapsed = ((answer?.elapsedMs ?? performance.now() - started) / 1000).toFixed(1);
    const lines = answer?.lines ?? null;
    if (lines === null) {
      unanswered = answer === undefined || unanswered;
      silent.push(name);
      if (!down.includes(name)) {
        console.log(`⚠ ${name} is offline: no answer in ${elapsed} s, said again once it answers`);
      }
      continue;
    }
    if (down.includes(name)) console.log(`⚠ ${name} is online again`);
    const token = ACK_LINE.exec(lines.at(-1) ?? "")?.[1];
    const said = token === undefined ? lines : lines.slice(0, -1);
    if (token === undefined) delete tokens[name];
    else tokens[name] = token;
    if (said.some((l) => l.trim() !== "")) console.log(`── ${name} (${elapsed} s)\n${said.join("\n")}`);
  }
  return { acks: tokens, down: silent, unanswered };
}

export async function watch(args: readonly string[]): Promise<void> {
  const { values, positionals: names } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      every: { type: "string" },
      state: { type: "string", default: ".ana/runs-pulse.json" },
      here: { type: "boolean", default: false },
      ack: { type: "string" },
      "no-readers": { type: "boolean", default: false },
      "no-embed": { type: "boolean", default: false },
    },
  });
  const every = values.every === undefined ? null : Number(values.every);
  if (every !== null && !(every > 0)) {
    throw new Misused(`--every takes a number of seconds above 0, not ${String(values.every)}`);
  }
  const cwd = runtimeProcess.cwd();
  const state = values.here ? resolve(mainTree(cwd), values.state) : values.state;
  const cursor = sha256(`${cwd}\n${values.state}`).slice(0, 24);
  for (;;) {
    const started = performance.now();
    if (values.ack !== undefined) settle(state, values.ack);
    const memory: Memory = existsSync(state)
      ? parseJsonAs<Memory>(readFileSync(state, "utf8"))
      : { freeGiB: null, logs: {} };
    const away = (values.here ? [] : hostsOf()).map((host) => ({
      name: host.name,
      ask: asked(
        [
          "pulse",
          ...names,
          "--here",
          "--state",
          `.ana/pulse/${cursor}.json`,
          "--ack",
          memory.acks?.[host.name] ?? "none",
        ],
        [host],
      ),
    }));
    const here = await look(names, memory);
    if (values.ack !== undefined && here.lines.length > 0) {
      const token = sha256(`${String(Date.now())}\n${String(runtimeProcess.pid)}`).slice(0, 16);
      remember(`${state}.pending`, capturedJsonStringify({ token, memory: here.memory }));
      console.log([...here.lines, `ack ${token}`].join("\n"));
    } else {
      if (here.lines.length > 0) {
        console.log(
          [...(values.here || hostsOf().length === 0 ? [] : ["── here"]), ...here.lines].join("\n"),
        );
      }
      remember(state, capturedJsonStringify(here.memory));
    }
    const { unanswered, ...peers } = await pollPeerHosts(away, started, memory);
    if (away.length > 0) remember(state, capturedJsonStringify({ ...here.memory, ...peers }));
    if (every === null && unanswered) runtimeProcess.exit(0);
    if (every === null) break;
    await Bun.sleep(every * 1000);
  }
}

export const onStatus = (run: Run, writing: "open" | "closed", age: number): boolean =>
  writing === "open" || (!unlaunchedSeed(run) && age <= RECENT_MS);

export async function closedOnStatus(live: readonly { readonly name: string }[]): Promise<string[]> {
  const [running, now, names] = [processes(), Date.now(), new Set(live.map(({ name }) => name))];
  const closed = await Promise.all(
    everyRun()
      .map((run) => ({ run, age: now - (fileStat(run.path)?.mtimeMs ?? 0) }))
      .filter(({ run, age }) => isCampaign(run) && !names.has(run.name) && onStatus(run, "closed", age))
      .toSorted((a, b) => a.age - b.age)
      .map(async ({ run, age }) => {
        const log = logEvents(run.path);
        const state = runState(run, log, running);
        const [why = state.kind] =
          state.kind === "ended" ? [`ended ${state.ending}`] : await runReason(run, state);
        return `  ${run.name} (${run.archived ?? HERE}) · login ${lastLaunch(run.path)?.login ?? "none"} · ${plural(count(log, PROMOTED), "promotion")} · ${minutes(age)} ago · ${why}`;
      }),
  );
  return closed.length === 0 ? [] : ["closed in the last day:", ...closed];
}

export async function runsStatus(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({ args: [...args], options: { all: { type: "boolean", default: false } } });
  const [running, now] = [processes(), Date.now()];
  const away = hostsOf().length > 0 ? hosts(args) : undefined;
  let [promoted, compared, quiet] = [0, 0, 0];
  for (const run of runs()) {
    const open = writers(run, running).length > 0;
    const at = fileStat(run.path)?.mtimeMs;
    if (at === undefined) continue;
    const age = now - at;
    if (!values.all && !onStatus(run, open ? "open" : "closed", age)) {
      if (!unlaunchedSeed(run)) quiet += 1;
      continue;
    }
    const log = logEvents(run.path);
    const kept = lastLaunch(run.path);
    const ending = endingOf(log);
    const comparing = openComparisons(log);
    const [steps, reads] = [count(log, PROMOTED), count(log, REPORTED)];
    [promoted, compared] = [promoted + steps, compared + reads];
    const where = [
      basename(run.tree),
      kept?.commit.slice(0, 9) ?? "",
      kept?.login === undefined ? "" : `login ${kept.login}`,
      comparing.length > 0 ? `comparing ${comparing.join(", ")}` : "",
      `${String(reads)} compared`,
      steps > 0 ? `* ${String(steps)}x promotion *` : "",
      open || ending === null ? "" : `ended ${ending}`,
      open || age > RECENT_MS ? "" : `off status in ${String(Math.ceil((RECENT_MS - age) / HOUR_MS))}h`,
    ];
    console.log(`${status(run, log, standing(run, log), open, now)}\n  ${where.filter(Boolean).join(" · ")}`);
  }
  console.log(`${plural(promoted, "promotion")} in ${plural(compared, "comparison")} over the runs shown`);
  const main = mainTree(runtimeProcess.cwd());
  const archive = campaignsIn(archiveOf(main, HERE), main).filter((r) => !unlaunchedSeed(r));
  const newest = archive
    .map((run) => ({ run, at: fileStat(run.path)?.mtimeMs }))
    .filter((each): each is { run: Run; at: number } => each.at !== undefined)
    .toSorted((a, b) => b.at - a.at)
    .slice(0, NEWEST)
    .map(({ run, at }) => {
      const steps = readEvents(run.path, (k) => k !== PROMOTED).length;
      return [
        run.name,
        `${String(Math.floor((now - at) / DAY_MS))}d`,
        steps > 0 ? `${String(steps)}x promotion` : "",
      ]
        .filter(Boolean)
        .join(" · ");
    });
  if (quiet > 0) console.log(`${plural(quiet, "closed run")} quiet over a day not shown: \`status --all\``);
  if (archive.length > 0) {
    console.log(
      `${plural(archive.length, "campaign")} in the archive (${ARCHIVE}), newest: ${newest.join("; ")}`,
    );
    console.log(
      "  `runs view <name>` reads one; `runs copy <name> --to <worktree>` brings one back to continue",
    );
  }
  await away;
}
