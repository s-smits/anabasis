#!/usr/bin/env bun
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { countsLine } from "#skills/main/print.ts";
import { LOG_FILE, type LogEvent, read } from "#src/kernel/log.ts";
import { billedBetween } from "#src/kernel/meter.ts";
import { heldAtGate } from "#src/kernel/task.ts";
import { callsOf, tracesIn } from "#src/kernel/trace.ts";
import { MINUTE_MS } from "#src/meta/clock.ts";
import {
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitText } from "#src/meta/git.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { type JsonObject, asRecord, isNumber, isString } from "#src/meta/json-shape.ts";
import { availableParallelism, loadavg } from "#src/meta/os.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { capturedExecPath, capturedSpawn, runtimeProcess } from "#src/meta/process.ts";
import { processGroupExists } from "#src/meta/subprocess.ts";
import { countBy } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import { seats as seatFlags } from "#tools/runs/fresh.ts";
import { codeLine, loginEnv, release, seedCut, stopProcessTree } from "#tools/runs/manage.ts";
import { BUILDER, CAMPAIGNS, SEED_FILE, processes } from "#tools/runs/registry.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { compareSeats, composePrompt, pairSeats } from "./seat-tools.ts";
import { runTraceVerb } from "./trace-forks.ts";

const USAGE = `usage:
  live-seat.ts start --tree <worktree> --name sim-<what> --out <prefix> --cap <dollars> --minutes <n>
    [--login N] [--model <one>|<b>,<e>,<r>,<s>] [--effort <lmhx x4>] [--mention <text>]... -- <command> <its flags>
  live-seat.ts read --seat <prefix> | --log <path> --from <event> [--mention <text>]... [--json]
  live-seat.ts stop <prefix>...
  live-seat.ts compare <prefix>... [--gates N]
  live-seat.ts pairs <control>,<arm>... [--gates N]
  live-seat.ts calls [--role exam|draft|build|referee|solve|all] <log or campaign folder>...
  live-seat.ts forks <run or log> [--role draft|exam|build|all] [--all]
  live-seat.ts cut --from <run or dir> --tree <worktree> --name sim-<what> --session <id> --at-turn <k> [--json]
  live-seat.ts trace (--seat <prefix> | --log <path> [--from <event>]) [--session <id>] | trace <before> <after>
  live-seat.ts prompt --tree <worktree> --name sim-<what> -- tools/eval/examine.ts|draft.ts|tools/campaign/harness-builder.ts|session.ts <its flags>`;

const OPTIONS = {
  tree: "abs",
  name: "text",
  out: "abs",
  cap: "text",
  minutes: "int",
  login: "text",
  model: "text",
  effort: "text",
  seat: "abs",
  log: "abs",
  from: "text",
  session: "text",
  "at-turn": "int",
  role: "text",
  all: "flag",
  mention: "list",
  json: "flag",
  gates: "int",
} as const;

const POLL_MS = 5000;
const QUIET_TICKS = 60;
const WRAPPER_GRACE_MS = 30_000;
const SESSION_STARTS = new Set<string>(["exam.started", "draft.started", "build.started"]);
const SESSION_ENDS = new Set<string>(["exam.finished", "draft.finished", "build.finished"]);

export interface Reading {
  readonly events: readonly [number, number];
  readonly minutes: number;
  readonly billed: number;
  readonly sessions: readonly string[];
  readonly ended: readonly string[];
  readonly drafted: number;
  readonly audits: Readonly<Record<string, number>>;
  readonly frozen: number;
  readonly checkpoints: number;
  readonly practice: { readonly started: number; readonly finished: number };
  readonly promotions: number;
  readonly reverts: number;
  readonly campaignEnded: readonly string[];
  readonly comparisons: readonly string[];
  readonly reported: number;
  readonly solves: { readonly started: number; readonly finished: number };
  readonly rulings: Readonly<Record<string, number>>;
  readonly proposed: number;
  readonly gates: Readonly<Record<string, number>>;
  readonly held: number;
  readonly calls: Readonly<Record<string, number>>;
  readonly mentions: Readonly<Record<string, number>>;
}

export interface KeptSeat {
  readonly tree: string;
  readonly name: string;
  readonly log: string;
  readonly from: number;
  readonly pid: number | null;
  readonly wrapper: number | null;
  readonly commit: string;
  readonly command: readonly string[];
}

const admissionWord = (data: JsonObject): string => (isString(data.outcome) ? data.outcome : "unknown");
const ratio = ({ finished, started }: { readonly finished: number; readonly started: number }) =>
  `${String(finished)}/${String(started)}`;
const shortDigest = (value: unknown) => (isString(value) ? value.slice(0, 8) : "?");
const textOf = (value: unknown) => (isString(value) ? value : JSON.stringify(value));

export function readingOf(events: readonly LogEvent[], from: number, mentions: readonly string[]): Reading {
  const stretch = events.slice(from);
  const of = (kind: string) => stretch.flatMap((event) => (event.kind === kind ? [event.data] : []));
  const admissions = of("task.gate");
  const traces = tracesIn(stretch);
  const calls = [...callsOf(traces, "exam"), ...callsOf(traces, "draft"), ...callsOf(traces, "build")];
  const [first, last] = [stretch[0]?.at, stretch.at(-1)?.at];
  const comparisons = of("comparison.started").flatMap(({ session }) => (isString(session) ? [session] : []));
  const compIds = new Set(comparisons);
  const compSolves = new Set(
    of("solve.started").flatMap(({ solve, comparison }) =>
      isString(solve) && isString(comparison) && compIds.has(comparison) ? [solve] : [],
    ),
  );
  const practiceSolves = new Set<string>();
  let openBuilds = 0;
  for (const { kind, data } of stretch) {
    if (kind === "build.started") openBuilds += 1;
    else if (kind === "build.finished") openBuilds = Math.max(0, openBuilds - 1);
    else if (
      kind === "solve.started" &&
      openBuilds > 0 &&
      isString(data.solve) &&
      !isString(data.comparison)
    ) {
      practiceSolves.add(data.solve);
    }
  }
  const finishedSolves = of("solve.finished");
  return {
    events: [from, events.length],
    minutes:
      first === undefined || last === undefined ? 0 : (Date.parse(last) - Date.parse(first)) / MINUTE_MS,
    billed: billedBetween(events, from),
    sessions: stretch.flatMap(({ kind, data }) =>
      SESSION_STARTS.has(kind) && isString(data.session) ? [data.session] : [],
    ),
    ended: stretch.flatMap(({ kind, data }) =>
      SESSION_ENDS.has(kind) && isString(data.ended) ? [data.ended] : [],
    ),
    drafted: of("exam.drafted").length,
    audits: countBy(of("referee.draft"), ({ verdict }) => (isString(verdict) ? verdict : "unknown")),
    frozen: of("contract.frozen").length,
    checkpoints: of("build.checkpoint").length,
    practice: {
      started: practiceSolves.size,
      finished: finishedSolves.filter(({ solve }) => isString(solve) && practiceSolves.has(solve)).length,
    },
    promotions: of("harness.promoted").length,
    reverts: of("harness.reverted").length,
    campaignEnded: of("campaign.ended").flatMap(({ ending }) => (isString(ending) ? [ending] : [])),
    comparisons,
    reported: of("comparison.reported").length,
    solves: {
      started: compSolves.size,
      finished: finishedSolves.filter(({ solve }) => isString(solve) && compSolves.has(solve)).length,
    },
    rulings: countBy(of("referee.finding"), ({ ruling }) => (isString(ruling) ? ruling : "unknown")),
    proposed: of("task.proposed").length,
    gates: countBy(admissions, admissionWord),
    held: admissions.filter(({ outcome }) => heldAtGate(outcome)).length,
    calls: countBy(calls, ({ tool }) => tool),
    mentions: Object.fromEntries(
      mentions.map((text) => [
        text,
        calls.filter(({ args }) => capturedJsonStringify(args).includes(text)).length,
      ]),
    ),
  };
}

export function told(r: Reading): string[] {
  const lines = [
    `events ${String(r.events[0])} to ${String(r.events[1])}, ${r.minutes.toFixed(0)} min, $${r.billed.toFixed(2)} billed`,
    `sessions ${r.sessions.join(", ") || "none"}; ended ${r.ended.join(", ") || "none yet"}`,
  ];
  if (r.drafted > 0 || Object.keys(r.audits).length > 0 || r.frozen > 0) {
    lines.push(
      `exam drafted ${String(r.drafted)}, audits ${countsLine(r.audits)}, frozen ${String(r.frozen)}`,
    );
  }
  if (r.checkpoints > 0 || r.practice.started > 0 || r.promotions > 0 || r.reverts > 0) {
    const parts = [
      `checkpoints ${String(r.checkpoints)}`,
      `practice ${ratio(r.practice)}`,
      ...(r.promotions > 0 ? [`promoted ${String(r.promotions)}`] : []),
      ...(r.reverts > 0 ? [`reverted ${String(r.reverts)}`] : []),
    ];
    lines.push(`builder ${parts.join(", ")}`);
  }
  if (r.comparisons.length > 0 || r.reported > 0) {
    lines.push(
      `comparisons ${r.comparisons.join(", ") || "none"} (reported ${String(r.reported)}), solves ${ratio(r.solves)}, rulings ${countsLine(r.rulings)}`,
    );
  }
  if (r.proposed > 0 || Object.keys(r.gates).length > 0 || r.held > 0) {
    lines.push(
      `drafts proposed ${String(r.proposed)}, task admissions ${countsLine(r.gates)}; held ${String(r.held)}`,
    );
  }
  if (r.campaignEnded.length > 0) lines.push(`campaign ended ${r.campaignEnded.join(", ")}`);
  lines.push(`calls ${countsLine(r.calls)}`);
  for (const [text, count] of Object.entries(r.mentions)) {
    lines.push(`calls naming ${text}: ${String(count)}`);
  }
  return lines;
}

const NEWS = {
  "task.gate": (data: JsonObject) => {
    const ran = asRecord(data.reference)?.ran;
    return `gate ${textOf(data.outcome)}, ${admissionWord(data)}${isNumber(ran) ? `, ${plural(ran, "solve")} ran` : ""}`;
  },
  "exam.drafted": () => "exam drafted",
  "referee.draft": (data: JsonObject) =>
    `draft audit ${textOf(data.verdict)}${isNumber(data.pass) ? ` pass ${String(data.pass)}` : ""}`,
  "referee.draft.refused": () => "draft audit refused",
  "contract.frozen": () => "contract frozen",
  "build.checkpoint": (data: JsonObject) => `checkpoint ${shortDigest(data.harness)}`,
  "harness.promoted": (data: JsonObject) => `promoted ${shortDigest(data.harness)}`,
  "harness.reverted": (data: JsonObject) => `reverted to ${shortDigest(data.harness)}`,
  "referee.finding": (data: JsonObject) => `ruling ${textOf(data.ruling)} on ${textOf(data.solve)}`,
  "referee.refused": (data: JsonObject) => `ruling refused on ${textOf(data.solve)}`,
  "comparison.reported": (data: JsonObject) => `${textOf(data.session)} reported ${textOf(data.reading)}`,
  "campaign.ended": (data: JsonObject) => `campaign ended ${textOf(data.ending)}`,
} satisfies Readonly<Record<string, (data: JsonObject) => string>>;

export function newsOf(events: readonly LogEvent[], from: number): string[] {
  return events.slice(from).flatMap(({ kind, data }) => {
    const format = Object.entries(NEWS).find(([key]) => key === kind)?.[1];
    if (format !== undefined) return [format(data)];
    return SESSION_ENDS.has(kind) ? [`${textOf(data.session)} ended ${textOf(data.ended)}`] : [];
  });
}

function seedLog(tree: string, name: string, die: CommandArgs["die"]): string {
  const folder = join(tree, CAMPAIGNS, name);
  if (!name.startsWith("sim-") || !existsSync(join(folder, SEED_FILE))) {
    die(`${folder} is no seed: a seat runs on sim-<what> with ${SEED_FILE} beside its log`);
  }
  const broken = ["checks", "exams", "states"].flatMap((part) =>
    existsSync(join(folder, part))
      ? readdirSync(join(folder, part), { recursive: true, withFileTypes: true }).flatMap((entry) => {
          const path = join(entry.parentPath, entry.name);
          return entry.isSymbolicLink() && !existsSync(path) ? [path] : [];
        })
      : [],
  );
  if (broken.length > 0) {
    die(
      `${folder} holds ${plural(broken.length, "link")} to nothing, ${broken[0] ?? ""} first: seed it on this host, or copy it with rsync -aL`,
    );
  }
  return join(folder, LOG_FILE);
}

const cutOf = (log: string) => (existsSync(join(dirname(log), SEED_FILE)) ? seedCut(dirname(log)) : null);

function keptSeat(seat: string, die: CommandArgs["die"]): KeptSeat {
  const kept = asRecord(capturedJsonParse(readFileSync(`${seat}.json`, "utf8")));
  const { tree, name, from, pid, wrapper, commit, command } = kept ?? {};
  if (!isString(tree) || !isString(name) || !isNumber(from)) die(`${seat}.json is no seat start kept`);
  return {
    tree,
    name,
    log: join(tree, CAMPAIGNS, name, LOG_FILE),
    from,
    pid: isNumber(pid) ? pid : null,
    wrapper: isNumber(wrapper) ? wrapper : null,
    commit: isString(commit) ? commit : "?",
    command: Array.isArray(command) ? command.filter(isString) : [],
  };
}

function stretchOf(args: CommandArgs): { readonly log: string; readonly from: number } {
  const [seat, fromFlag] = [args.value("seat"), args.value("from")];
  if (seat !== null) {
    if (args.value("log") !== null || fromFlag !== null) {
      args.die("name a seat, or a log and an event, not both");
    }
    return keptSeat(seat, args.die);
  }
  const log = args.required("log");
  const parsed = fromFlag === null ? null : Number(fromFlag);
  if (parsed !== null && (!Number.isInteger(parsed) || parsed < 0)) {
    args.die(`--from ${fromFlag ?? ""}: expected a non-negative integer`);
  }
  const from =
    parsed ??
    cutOf(log) ??
    args.die("--from is required with --log outside a seed: the event the seat began at");
  return { log, from };
}

async function releaseSeed(tree: string, name: string, log: string): Promise<void> {
  if (!existsSync(tree) || !existsSync(log) || !existsSync(join(dirname(log), SEED_FILE))) return;
  await release(
    { name, tree: realpathSync(tree), path: log, end: "comparison.reported", seed: true },
    processes(),
    "release",
  );
}

function resolveStartSeats(args: CommandArgs, command: readonly string[]): readonly string[] {
  const stretch = command[0]?.endsWith(BUILDER) === true;
  if (!stretch) {
    return (args.value("model") ?? args.value("effort")) === null
      ? []
      : args.die("--model and --effort seat a stretch alone: name this command's own seat flags after --");
  }
  if (command.some((one) => /^--(?:builder|examiner|reviewer|solver)(?:-effort)?(?:=|$)/u.test(one))) {
    args.die("a stretch names its seats with --model and --effort alone, as runs fresh does");
  }
  const model =
    args.value("model") ?? args.die("name --model: one model, or four (Builder, Examiner, Referee, solver)");
  return seatFlags(model, args.value("effort") ?? undefined).seated;
}

async function start(args: CommandArgs, command: readonly string[]): Promise<number> {
  const [tree, name, out] = [args.required("tree"), args.required("name"), args.required("out")];
  const [cap, minutes] = [
    Number(args.required("cap")),
    args.int("minutes") ?? args.die("--minutes is required"),
  ];
  if (!Number.isFinite(cap) || cap <= 0) args.die("--cap is a number of dollars above 0");
  if (command.length === 0) args.die("name the command after --");
  const closed = existsSync(`${out}.stopped`) ? readFileSync(`${out}.stopped`, "utf8") : "";
  if (closed !== "") args.die(`${out} was stopped (${closed}): its round is read; seat under another --out`);
  const seated = resolveStartSeats(args, command);
  const log = seedLog(tree, name, args.die);
  console.log(codeLine(tree, dirname(log)));
  const [load1 = 0] = loadavg();
  const cores = availableParallelism();
  if (load1 > cores) {
    console.log(`⚠ host 1m load ${load1.toFixed(1)} on ${String(cores)} cores: wall times may stretch`);
  }
  const from = read(log).length;
  const env = { ...loginEnv(runtimeProcess.env, args.value("login") ?? undefined), ANA_CHECK_HOST: "here" };
  const child = capturedSpawn(["nice", "-n", "10", capturedExecPath, ...command, ...seated, "--name", name], {
    cwd: tree,
    env,
    detached: true,
    stdin: "ignore",
    stdout: openSync(`${out}.out`, "w"),
    stderr: openSync(`${out}.err`, "w"),
  });
  writeFileSync(`${out}.stopped`, "");
  child.unref();
  const commit = gitText(tree, "rev-parse", "--short=9", "HEAD");
  writeFileSync(
    `${out}.json`,
    `${capturedJsonStringify({ tree, name, commit, command, from, pid: child.pid, wrapper: runtimeProcess.pid, at: new Date().toISOString() }, null, 2)}\n`,
  );
  console.log(`${name} at ${commit}: pid ${String(child.pid)}, from event ${String(from)}; ${out}.err`);
  const began = Date.now();
  let [seen, lastSize, billed, quiet] = [from, statSync(log).size, 0, 0];
  let stopped: string | null = null;
  while (processGroupExists(child.pid)) {
    for (let slept = 0; slept < POLL_MS && processGroupExists(child.pid); slept += 1000) {
      await Bun.sleep(1000);
    }
    const size = statSync(log).size;
    let news: string[] = [];
    if (size !== lastSize) {
      lastSize = size;
      const events = read(log);
      billed = billedBetween(events, from);
      news = newsOf(events, seen);
      for (const line of news) console.log(`${line}, $${billed.toFixed(2)}`);
      seen = events.length;
    }
    quiet = news.length > 0 ? 0 : quiet + 1;
    const elapsed = (Date.now() - began) / 60_000;
    if (quiet >= QUIET_TICKS) {
      console.log(`${elapsed.toFixed(0)} min, $${billed.toFixed(2)}`);
      quiet = 0;
    }
    if (billed >= cap || elapsed > minutes) {
      stopped =
        billed >= cap
          ? `its cap, $${billed.toFixed(2)} of $${String(cap)}`
          : `its ${String(minutes)} minutes`;
      await stopProcessTree(child.pid);
    }
  }
  stopped ??= readFileSync(`${out}.stopped`, "utf8") || null;
  await releaseSeed(tree, name, log);
  console.log(stopped === null ? `${name} ended by itself` : `${name} stopped at ${stopped}`);
  console.log(told(readingOf(read(log), from, args.list("mention"))).join("\n"));
  return stopped === null ? 0 : 1;
}

async function stop(args: CommandArgs, seats: readonly string[]): Promise<number> {
  if (seats.length === 0) args.die("name the seats' prefixes");
  let missed = 0;
  for (const seat of seats) {
    if (!existsSync(`${seat}.json`)) {
      writeFileSync(`${seat}.stopped`, "live-seat stop, before it was seated");
      console.log(`${basename(seat)} closed before it was seated: start refuses it`);
      continue;
    }
    const { tree, name, log, pid, wrapper } = keptSeat(seat, args.die);
    if (pid === null || !processGroupExists(pid)) {
      console.error(
        `${basename(seat)} has no process group running on this host: it ended, or runs elsewhere`,
      );
      await releaseSeed(tree, name, log);
      missed += 1;
      continue;
    }
    writeFileSync(`${seat}.stopped`, "live-seat stop");
    await stopProcessTree(pid);
    const starter = wrapper ?? 0;
    for (let waited = 0; waited < WRAPPER_GRACE_MS && processGroupExists(starter); waited += 1000) {
      await Bun.sleep(1000);
    }
    const lingered = processGroupExists(starter);
    if (lingered) runtimeProcess.kill(starter, "SIGTERM");
    await releaseSeed(tree, name, log);
    console.log(
      `${basename(seat)} stopped${lingered ? `, and its start (pid ${String(starter)}) ended` : ""}`,
    );
  }
  return missed === 0 ? 0 : 1;
}

async function main(args: CommandArgs): Promise<number> {
  const [verb, ...rest] = args.positionals;
  const readSeat = (seat: string) => keptSeat(seat, args.die);
  if (verb === "start") return start(args, rest);
  if (verb === "stop") return stop(args, rest);
  if (verb === "compare") return compareSeats(rest, args.int("gates"), readSeat, readingOf, args.die);
  if (verb === "pairs") return pairSeats(rest, args.int("gates"), readSeat, readingOf, args.die);
  if (verb === "calls" || verb === "forks" || verb === "cut" || verb === "trace") {
    return runTraceVerb(verb, args, rest, { cutOf, readSeat, stretch: () => stretchOf(args) });
  }
  if (verb === "prompt") {
    const [tree, name] = [args.required("tree"), args.required("name")];
    return composePrompt({ tree, name, log: seedLog(tree, name, args.die), command: rest, die: args.die });
  }
  if (verb !== "read") {
    return args.die(
      `the verb is start, read, stop, compare, pairs, calls, forks, cut, trace or prompt, not ${verb ?? "none"}`,
    );
  }
  if (rest.length > 0) args.die("read takes no command");
  const stretch = stretchOf(args);
  const log = await logAcross(stretch.log);
  if (!existsSync(log)) args.die(`${log} does not exist`);
  const result = readingOf(read(log), stretch.from, args.list("mention"));
  console.log(args.flag("json") ? capturedJsonStringify(result, null, 2) : told(result).join("\n"));
  return 0;
}

if (import.meta.main) {
  await runCommand({ name: "live-seat", usage: USAGE, options: OPTIONS, positionals: [1, 1000] }, main);
}
