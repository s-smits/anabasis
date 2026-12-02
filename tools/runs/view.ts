/**
 * Campaign inspection and reader replay across logs:
 *
 *   bun run runs view <name> [--level N] [--target N] [--practice N] [--past-stop "<why>"]
 *   bun run runs replay [<name> ...] [--holds <commit>]... [--has <text>]...
 */
import { type Static, Type } from "typebox";
import { comparisonFloor, refusals, supplyOf } from "#src/campaign/admission.ts";
import { epochsOf, starterReads } from "#src/campaign/climb.ts";
import { decidedLine, type ScheduledAction, short } from "#src/campaign/move.ts";
import { type Called, calledBy, namesOf } from "#src/campaign/names.ts";
import { openingOf, planOf } from "#src/campaign/opening.ts";
import { nextAction } from "#src/campaign/scheduler.ts";
import { askedOf, type Plan } from "#src/campaign/state.ts";
import { type Campaign, campaignOf, type Handover, openSteps } from "#src/campaign/summary.ts";
import { conditionsOf } from "#src/kernel/condition.ts";
import { writtenTasks } from "#src/kernel/history.ts";
import {
  eachEvent,
  type EventKind,
  eventsOf,
  type LogEvent,
  read as readEvents,
  TRACE_KINDS,
} from "#src/kernel/log.ts";
import { lastReports } from "#src/kernel/reports.ts";
import { taskSets } from "#src/kernel/task.ts";
import { type Call, traced } from "#src/kernel/trace.ts";
import { HOUR_MS, MINUTE_MS } from "#src/meta/clock.ts";
import { existsSync, statfsSync } from "#src/meta/filesystem.ts";
import { gitText, mainTree, worktrees } from "#src/meta/git.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { isString } from "#src/meta/json-shape.ts";
import { availableParallelism, loadavg } from "#src/meta/os.ts";
import { basename, join, resolve } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { runSync, zeroExitText } from "#src/meta/subprocess.ts";
import { plural } from "#src/meta/text.ts";
import { barLines, epochLine } from "../campaign/close.ts";
import { PRACTICE } from "../campaign/prepare.ts";
import { COMPARISON_OPTIONS } from "../campaign/round.ts";
import { controllersOf } from "./code.ts";
import { answerOf, asked, hosts } from "./hosts.ts";
import { askedIn, lastLaunch, ranWith, sources } from "./receipt.ts";
import { ARCHIVE, isCampaign, Misused, processes, runs, writers } from "./registry.ts";
import { readableAcross, readAcross } from "./snapshots.ts";
import { lifeOf, liveHere, runReason, runState, seatsIn } from "./state.ts";
import { dollars } from "./summary.ts";

const DELAY_FLAG_MS = 75 * MINUTE_MS;
const VIEW_OPTIONS = {
  level: { type: "string" },
  target: { type: "string" },
  practice: { type: "string" },
  "past-stop": { type: "string" },
} as const;
type ViewFlags = { readonly [Flag in keyof typeof VIEW_OPTIONS]?: string | undefined };

const SKIP_CLOSED: ReadonlySet<EventKind> = new Set(["solve.call", "referee.call"]);
const STANDINGS = [
  ["open", "open"],
  ["passed-once", "passed once"],
  ["repaired", "repaired"],
  ["failing-again", "failing again"],
] as const;

const row = (id: string, body: string) => `  ${id.padEnd(11)} ${body}`;

function stateOf(step: Exclude<Handover, { readonly step: "comparison" }>, now: number): string {
  if (step.ended !== null) return step.ended;
  if (step.cut) return "interrupted before completion (superseded by a later step)";
  const minutes = Math.max(0, Math.round((now - Date.parse(step.last)) / MINUTE_MS));
  return `active, ${plural(step.turns, "turn")}, last event at ${step.last.slice(11, 19)}Z (${plural(minutes, "minute")} ago)`;
}

function stepLine(step: Handover, now: number, called: Called): string {
  if (step.step === "examiner") {
    return row(
      step.id,
      `Examiner session (${stateOf(step, now)}): ${String(step.proposed)} proposed, ${String(step.held)} added to eval pool, ${String(step.refused)} refused · ${dollars(step.billed)}`,
    );
  }
  if (step.step === "builder") {
    const result =
      step.changed && step.harness !== null ? `produced ${called(step.harness)}` : "harness unchanged";
    const lineage = `from ${called(step.parent ?? "")}${step.ended === null ? "" : `, ${result}`}`;
    return row(
      step.id,
      `Builder session (${stateOf(step, now)}): ${lineage}, ${plural(step.practiceSolves, "practice solve")} · ${dollars(step.billed)}`,
    );
  }
  const { tally, valid, rulings, grain, repeat } = step;
  const inFlight = `${plural(step.solved, "solve")} finished, ${String(step.begun - step.solved)} ${step.cut ? "cut" : "open"}`;
  const outcome =
    step.reading === null
      ? `no report yet (${step.cut ? "interrupted" : "in progress"}): ${inFlight}`
      : `${tally === null ? "no tasks scored" : `${String(tally.wins)} won, ${String(tally.losses)} lost, ${String(tally.ties)} tied for ${called(step.fresh)}`} (outcome: ${step.reading})`;
  const ruled = (["solver-fail", "check-defect", "unclear"] as const).flatMap((ruling) =>
    rulings[ruling] > 0 ? [`${plural(rulings[ruling], "rejection")} ruled ${ruling}`] : [],
  );
  return row(
    step.id,
    [
      `comparison ${called(step.fresh)} vs ${called(step.old)} on ${plural(step.tasks, "task")}, ${String(step.solves)} rollouts per arm at alpha=${String(step.level)}: ${outcome}`,
      grain !== null &&
        grain.largest >= 2 &&
        `${String(grain.largest)} of ${plural(grain.of, "tallied frontier task")} in one family`,
      repeat !== null &&
        `${String(repeat.tasks)} of ${plural(step.tasks, "task")} also drawn by ${repeat.with}`,
      valid !== null &&
        `valid answers per task (${valid.old.map((_, index) => String(index)).join("/")}): reference ${valid.old.join("/")}, candidate ${valid.fresh.join("/")}`,
      step.points !== null &&
        `score delta (candidate minus reference): validity ${String(step.points.validity)}, objective ${String(step.points.objective)}`,
      step.aside > 0 && `${plural(step.aside, "task")} set aside awaiting operator labels`,
      ruled.length > 0 && ruled.join(", "),
      dollars(step.billed),
    ]
      .filter(Boolean)
      .join(" · "),
  );
}

export function viewLines(name: string, campaign: Campaign, now: number, called: Called = short): string[] {
  const { supply, fails } = campaign;
  const checker =
    supply.faults === null
      ? "checker not yet audited"
      : `checker audited, ${plural(supply.faults, "fault")}, ${supply.frozen ? "frozen" : "not frozen"}`;
  const standing = STANDINGS.flatMap(([state, label]) => {
    const found = fails.filter((fail) => fail.standing === state).length;
    return found === 0 ? [] : [`${String(found)} ${label}`];
  });
  return [
    name,
    row(
      "setup",
      `${String(supply.held)} held-out · ${String(supply.released)} practice · ${checker} · reference: ${campaign.reference === null ? "Starter Pack" : called(campaign.reference)}`,
    ),
    ...campaign.steps.map((step) => stepLine(step, now, called)),
    ...(fails.length === 0
      ? []
      : [row("practice", `${plural(fails.length, "failed practice solve")}: ${standing.join(", ")}`)]),
  ];
}

export function decidedOn(events: readonly LogEvent[], values: ViewFlags = {}): ScheduledAction {
  return nextAction(events, planOn(events, values));
}

export function planOn(events: readonly LogEvent[], values: ViewFlags = {}): Plan {
  const opening = openingOf(events);
  const term = (flag: "level" | "practice", fallback: string) =>
    values[flag] ?? opening?.terms[flag] ?? fallback;
  const { target } = values;
  return planOf(
    events,
    {
      unprepared: opening?.prompt == null && eventsOf(events, "task.proposed").length === 0,
      level: Number(term("level", COMPARISON_OPTIONS.level.default)),
      target: target === undefined ? undefined : Number(target),
      pastStop: values["past-stop"],
      practice: Number(term("practice", String(PRACTICE))),
    },
    opening,
  );
}

export async function view(args: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: VIEW_OPTIONS,
  });
  const [name] = positionals;
  if (name === undefined) throw new Misused();
  const run = await readAcross(name);
  const reader = gitText(resolve(import.meta.dir, "../.."), "rev-parse", "--short=9", "HEAD");
  const launched = lastLaunch(run.path)?.commit.slice(0, 9) ?? "no receipt";
  console.log(`reader ${reader}; last launch ${launched}; decision table uses this checkout`);
  const running = processes();
  const events = readEvents(run.path, lifeOf(run, running).writing ? undefined : SKIP_CLOSED);
  for (const line of await runReason(run, runState(run, events, running))) console.log(line);
  const campaign = campaignOf(events);
  const called = calledBy(namesOf(events));
  const successor = eventsOf(events, "campaign.ended").at(-1)?.event.data.successor;
  const lineage = isString(successor) ? [row("successor", successor)] : [];
  const lines = viewLines(name, campaign, Date.now(), called);
  const open = openSteps(campaign.steps);
  const decided = decidedOn(events, values);
  const reads = starterReads(events);
  const climb = epochsOf(events).map((epoch) => `  ${epochLine(epoch, called, reads)}`);
  console.log(
    [
      ...lines.slice(0, 2),
      ...lineage,
      ...lines.slice(2),
      "Climb summary",
      ...climb,
      ...barLines(events).map((bar) => `  ${bar}`),
      open.length === 0 ? "Next step" : `Next step (with ${open.join(", ")} still open)`,
      `  ${decidedLine(decided)}`,
    ].join("\n"),
  );
}

export function waitedIn(waits: readonly Call[], from: string, to: string): number {
  const [start, end] = [Date.parse(from), Date.parse(to)];
  let total = 0;
  for (const { at, ms } of waits) {
    const [began, ended] = [Date.parse(at) - (ms ?? 0), Date.parse(at)];
    total += Math.max(0, Math.min(end, ended) - Math.max(start, began));
  }
  return total / HOUR_MS;
}

export const builderWaits = (events: readonly LogEvent[]): Call[] =>
  eventsOf(events, "build.call").flatMap(({ index, event }) => {
    if (event.data.tool !== "wait") return [];
    const call = traced(event, index);
    return call?.part === "call" ? [call] : [];
  });

export function poolOn(events: readonly LogEvent[], upTo: number) {
  const prefix = events.slice(0, upTo);
  const supply = supplyOf(prefix);
  const codes = refusals(supply, askedOf(planOn(prefix))).map(({ code }) => code);
  const refused = codes.length === 0 ? "none" : codes.join(", ");
  return {
    open: codes.length === 0,
    text: `${String(supply.held)} held out, ${String(supply.released)} released · admission blockers: ${refused}`,
  };
}

export function firstComparisonDelay(events: readonly LogEvent[]) {
  const first = eventsOf(events, "comparison.started")[0]?.index ?? -1;
  const end = first === -1 ? events.length : first;
  let [checkerRead, gates, floor] = [false, 0, comparisonFloor(Number(COMPARISON_OPTIONS.level.default))];
  let index = -1;
  for (let at = 0; at < end; at += 1) {
    const event = events[at];
    if (event === undefined) continue;
    const { kind, data } = event;
    if (kind === "checker.read") checkerRead = true;
    else if (kind === "task.gate" && data.outcome !== "refused") gates += 1;
    else if (kind === "campaign.opened") {
      const level = Number(openingOf([event])?.terms.level ?? COMPARISON_OPTIONS.level.default);
      if (Number.isFinite(level) && level > 0) floor = comparisonFloor(level);
    }
    if (checkerRead && gates >= floor && /^(task|campaign)\./.test(kind) && poolOn(events, at + 1).open) {
      index = at;
      break;
    }
  }
  if (index === -1) return null;
  const from = events[index]?.at ?? "";
  const to = events[first === -1 ? events.length - 1 : first]?.at ?? from;
  const hours = (Date.parse(to) - Date.parse(from)) / HOUR_MS;
  const summary = `${hours.toFixed(2)} h ${first === -1 ? "to log end (no comparison started)" : "until first comparison started"}, ${waitedIn(builderWaits(events), from, to).toFixed(2)} h inside Builder waits`;
  return { index, summary, hours, long: hours * HOUR_MS >= DELAY_FLAG_MS };
}

function replayed(path: string): string {
  const events: LogEvent[] = [];
  let total = 0;
  eachEvent(path, (event) => {
    total += 1;
    if (!TRACE_KINDS.has(event.kind)) events.push(event);
  });
  const sets = taskSets(events);
  const revised = eventsOf(events, "exam.revised").at(-1)?.event.data.kind;
  return [
    `${String(total)} events`,
    `${String(conditionsOf(events).size)} conditions`,
    `${String(sets.held.length)} held out, ${String(sets.released.length)} released`,
    `${String(writtenTasks(events).length)} written by a session`,
    `${String(lastReports(events).length)} compared`,
    ...(isString(revised) ? [`revised (${revised})`] : []),
  ].join(" · ");
}

export async function replay(args: readonly string[]): Promise<void> {
  const { asked: filter, names } = askedIn(args);
  const asks = filter.holds.length + filter.has.length > 0;
  const logs = (await readableAcross(names)).filter(
    (run) => isCampaign(run) && (!asks || ranWith(run.path, run.tree, filter)),
  );
  let refused = 0;
  for (const run of logs) {
    try {
      console.log(`${run.name}${run.seed === true ? " (a seed)" : ""}  ${replayed(run.path)}`);
    } catch (error) {
      refused += 1;
      console.error(`⚠ ${run.name} in ${run.tree}: ${errorMessage(error)}`);
    }
  }
  console.log(`${String(logs.length - refused)} of ${String(logs.length)} logs read`);
  if (refused > 0) runtimeProcess.exitCode = 1;
}

export async function source(args: readonly string[]): Promise<void> {
  const { asked: query, names } = askedIn(args);
  if (names.length > 1) throw new Error("source takes at most one run name");
  const asks = query.holds.length + query.has.length > 0;
  const [name] = names;
  if (name !== undefined) {
    const run = await readAcross(name);
    if (!asks || ranWith(run.path, run.tree, query)) {
      console.log(sources(run.path, run.tree, query.holds).join("\n"));
    }
    return;
  }
  if (!asks) throw new Misused();
  for (const run of (await readableAcross()).filter(
    (one) => isCampaign(one) && ranWith(one.path, one.tree, query),
  )) {
    console.log(run.name);
  }
}

const MAYBE_NUMBER = Type.Union([Type.Number(), Type.Null()]);
const HEALTH = Type.Object({
  load: Type.Number(),
  cores: Type.Number(),
  performanceCores: MAYBE_NUMBER,
  charger: Type.String(),
  freeGiB: Type.Number(),
  freePct: Type.Number(),
  sizes: Type.Record(Type.String(), MAYBE_NUMBER),
  bun: Type.String(),
  commit: Type.String(),
  ready: Type.Boolean(),
  live: Type.Array(
    Type.Object({
      name: Type.String(),
      login: Type.Union([Type.String(), Type.Null()]),
      host: Type.String(),
    }),
  ),
  busiest: Type.Array(
    Type.Object({
      pid: Type.Number(),
      cpu: Type.Number(),
      command: Type.String(),
      run: Type.Union([Type.String(), Type.Null()]),
    }),
  ),
});
type Health = Static<typeof HEALTH>;

function probe(command: readonly string[]): string | null {
  try {
    return zeroExitText(runSync([...command], { timeout: 20_000 }));
  } catch {
    return null;
  }
}

function sizesHere(main: string, controllers: string): Record<string, number | null> {
  const areas = [
    { name: ".ana", paths: [join(main, ".ana")] },
    { name: "archive", paths: [join(main, ARCHIVE)] },
    { name: "controllers", paths: [controllers] },
    {
      name: "other worktrees",
      paths: worktrees(main).filter((tree) => tree !== main && !tree.startsWith(`${controllers}/`)),
    },
  ];
  return Object.fromEntries(
    areas.map((area) => {
      const paths = area.paths.filter(existsSync);
      const output = paths.length === 0 ? "" : probe(["du", "-sk", ...paths]);
      return [
        area.name,
        output === null
          ? null
          : output.split("\n").reduce((sum, line) => sum + Number(/^(\d+)\s/.exec(line)?.[1] ?? 0), 0),
      ];
    }),
  );
}

function processesHere(): Pick<Health, "live" | "busiest"> {
  const table = probe(["ps", "-axww", "-o", "pid=,ppid=,pcpu=,args="]);
  if (table === null) throw new Error("cannot inspect the busiest processes");
  const rows = table.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(.+)$/.exec(line);
    return match === null
      ? []
      : [
          {
            pid: Number(match[1]),
            parent: Number(match[2]),
            cpu: Number(match[3]),
            args: (match[4] ?? "").split(/\s+/),
          },
        ];
  });
  const running = processes(rows.map((proc) => `${String(proc.pid)} ${proc.args.join(" ")}`));
  const owners = new Map(
    runs().flatMap((run) => writers(run, running).map((writer) => [writer.pid, run.name] as const)),
  );
  for (const proc of rows) {
    const [seat] = seatsIn([proc], "here");
    if (seat !== undefined) owners.set(proc.pid, seat.name);
  }
  const parents = new Map(rows.map((proc) => [proc.pid, proc.parent]));
  const busiest = rows
    .toSorted((a, b) => b.cpu - a.cpu)
    .slice(0, 3)
    .map((proc) => {
      const seen = new Set<number>();
      let pid = proc.pid;
      while (!owners.has(pid) && parents.has(pid) && !seen.has(pid)) {
        seen.add(pid);
        pid = parents.get(pid) ?? 0;
      }
      return {
        pid: proc.pid,
        cpu: proc.cpu,
        command: basename(proc.args[0] ?? "?"),
        run: owners.get(pid) ?? null,
      };
    });
  return { live: liveHere("here", running), busiest };
}

function healthHere(): Health {
  const main = mainTree(runtimeProcess.cwd());
  const controllers = controllersOf(main);
  const disk = statfsSync(main);
  const commit = gitText(runtimeProcess.cwd(), "rev-parse", "HEAD");
  const power = probe(["pmset", "-g", "ac"]);
  const performanceCores = probe(["sysctl", "-n", "hw.perflevel0.physicalcpu"]);
  return {
    load: loadavg()[0] ?? 0,
    cores: availableParallelism(),
    performanceCores:
      performanceCores !== null && /^\d+$/.test(performanceCores) ? Number(performanceCores) : null,
    charger: power === null ? "not reported by this OS" : (/Wattage = \S+/.exec(power)?.[0] ?? "no charger"),
    freeGiB: (disk.bavail * disk.bsize) / 2 ** 30,
    freePct: (100 * disk.bavail) / Math.max(1, disk.blocks),
    sizes: sizesHere(main, controllers),
    bun: Bun.version,
    commit,
    ready:
      existsSync(join(runtimeProcess.cwd(), "node_modules")) &&
      (runtimeProcess.cwd() !== join(controllers, commit) ||
        existsSync(join(controllers, `${commit}.ready`))),
    ...processesHere(),
  };
}

function healthLines(reading: Health): string[] {
  return [
    `${reading.load > reading.cores ? "⚠ " : ""}load ${reading.load.toFixed(1)}/${String(reading.cores)} cores; performance cores ${String(reading.performanceCores ?? "not reported")}`,
    `charger: ${reading.charger.replaceAll(/\s+/g, " ")}`,
    `${reading.freePct < 10 ? "⚠ " : ""}disk ${reading.freeGiB.toFixed(1)} GiB free (${reading.freePct.toFixed(1)}%)`,
    `sizes: ${Object.entries(reading.sizes)
      .map(([name, size]) => `${name} ${size === null ? "unavailable" : `${(size / 1024).toFixed(1)} MiB`}`)
      .join("; ")}`,
    `Bun ${reading.bun}; controller ${reading.commit.slice(0, 9)} ${reading.ready ? "ready" : "not ready"}`,
    `live campaigns and seats: ${reading.live.map((run) => `${run.name}${run.login === null ? "" : ` (login ${run.login})`}`).join(", ") || "none"}`,
    ...reading.busiest.map(
      (proc) =>
        `cpu ${proc.cpu.toFixed(1)}% pid ${String(proc.pid)} ${proc.command}; run ${proc.run ?? "unassigned"}`,
    ),
  ];
}

export async function hostsHealth(args: readonly string[]): Promise<void> {
  if (!args.includes("--health")) return await hosts(args);
  const { values } = parseArgs({
    args: [...args],
    options: { health: { type: "boolean" }, here: { type: "boolean" } },
  });
  if (values.here === true) return console.log(capturedJsonStringify(healthHere()));
  const away = asked(["hosts", "--health", "--here"]);
  try {
    console.log(`── here\n${healthLines(healthHere()).join("\n")}`);
  } catch (error) {
    console.error(`here: health unavailable: ${errorMessage(error)}`);
    runtimeProcess.exitCode = 1;
  }
  for (const { host, lines, elapsedMs } of await away) {
    console.log(`── ${host.name} (${(elapsedMs / 1000).toFixed(1)} s)`);
    try {
      const reading = answerOf(HEALTH, lines);
      if (reading === null) throw new Error("no valid health answer");
      console.log(healthLines(reading).join("\n"));
    } catch (error) {
      console.error(`${host.name}: health unavailable: ${errorMessage(error)}`);
      runtimeProcess.exitCode = 1;
    }
  }
}
