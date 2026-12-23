#!/usr/bin/env bun
import { type CommandArgs, countsLine, runCommand } from "#skills/main/cli.ts";
import { LOG_FILE, type LogEvent, read } from "#src/kernel/log.ts";
import { billedBetween } from "#src/kernel/meter.ts";
import { heldAtGate } from "#src/kernel/task.ts";
import { callsOf, tracesIn } from "#src/kernel/trace.ts";
import { countBy, MINUTE_MS, plural } from "#src/meta/text.ts";
import {
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  replaceFile,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitText } from "#src/meta/git.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import {
  asNumber,
  asRecord,
  asString,
  isNumber,
  isString,
  type JsonObject,
  keyIfDefined,
  textOf,
} from "#src/meta/json-shape.ts";
import { availableParallelism, loadavg } from "#src/meta/os.ts";
import { capturedExecPath, capturedSpawn, errorMessage, runtimeProcess } from "#src/meta/process.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { processGroupExists } from "#src/meta/subprocess.ts";
import { codeLine, loginEnv, release, seedCut, stopProcessTree } from "#tools/runs/manage.ts";
import { seatFlagsOf } from "#tools/runs/receipt.ts";
import { bunFault, CAMPAIGNS, DRAFT, processes, SEED_FILE } from "#tools/runs/registry.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { runCut } from "./cut.ts";
import { runDebrief } from "./debrief.ts";
import {
  compareSeats,
  composePrompt,
  prepareSeatCommand,
  ratioText,
  requireLogins,
  seatedSolver,
} from "./seat-tools.ts";
import { runTraceVerb } from "./trace-forks.ts";

const USAGE = `usage:
  live-seat.ts start --tree <worktree> --name sim-<what> --out <prefix> --cap <dollars> --minutes <n>
    [--login N] [--model opus|sonnet|gpt|astra|gpt-6.2-sol|gpt-6.3-astra|<provider>/<id>|<b>,<e>,<r>,<s>]
    [--effort low|medium|high|xhigh|<lmhx x4>] [--debrief "<custom target>"] [--mention <text>]... -- <command> <its flags>
  live-seat.ts read --seat <prefix> | --log <path> --from <event> [--mention <text>]... [--json]
  live-seat.ts stop <prefix>...
  live-seat.ts compare <prefix>...
  live-seat.ts calls [--role exam|draft|build|referee|solve|all] <log or campaign folder>...
  live-seat.ts forks <run or log> [--role draft|exam|all]
  live-seat.ts cut --from <run or dir> --tree <worktree> --name sim-<what> [--json]
    --before <tool>[#<n>] [--session <id>] | --session <id> --at-turn <k> | --before <session or comparison>
    [--nudge "<our task is now ...>"]
  live-seat.ts trace (--seat <prefix> | --log <path> [--from <event>]) [--session <id>] | trace <before> <after>
  live-seat.ts debrief (--seat <prefix> | --log <path> [--from <event>]) [--target "<custom target>"]
    [--session <id>] [--model <m>] [--effort <e>] [--login N] [--out <prefix>] [--dry-run]
  live-seat.ts prompt|actor --tree <worktree> --name sim-<what> [--model ...] [--effort ...] -- tools/eval/examine.ts|draft.ts|tools/campaign/harness-builder.ts|session.ts <its flags>`;

const OPTIONS = {
  tree: "abs",
  name: "text",
  out: "abs",
  cap: "text",
  minutes: "int",
  login: "text",
  model: "text",
  effort: "text",
  debrief: "text",
  target: "text",
  "dry-run": "flag",
  seat: "abs",
  log: "abs",
  from: "text",
  session: "text",
  "at-turn": "int",
  before: "text",
  nudge: "text",
  role: "text",
  mention: "list",
  json: "flag",
} as const;

const TICK_MS = 1000;
const POLL_MS = 5000;
const ERR_LINES = 10;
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
  readonly trial: { readonly started: number; readonly finished: number };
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
  readonly debriefTarget?: string | undefined;
}

const shortDigest = (value: unknown) => asString(value)?.slice(0, 8) ?? "?";
const shownOf = (value: unknown) => asString(value) ?? JSON.stringify(value);
const texts = (rows: readonly JsonObject[], key: string) =>
  rows.flatMap((row) => (isString(row[key]) ? [row[key]] : []));

export function readingOf(events: readonly LogEvent[], from: number, mentions: readonly string[]): Reading {
  const stretch = events.slice(from);
  const of = (kind: string) => stretch.flatMap((event) => (event.kind === kind ? [event.data] : []));
  const admissions = of("task.gate");
  const traces = tracesIn(stretch);
  const calls = (["exam", "draft", "build"] as const).flatMap((seat) => callsOf(traces, seat));
  const comparisons = texts(of("comparison.started"), "session");
  const compIds = new Set(comparisons);
  const compSolves = new Set<string>();
  const practiceSolves = new Set<string>();
  const drafts = new Set(texts(of("draft.started"), "session"));
  const trialSolves = new Set<string>();
  let openBuilds = 0;
  for (const { kind, data } of stretch) {
    if (kind === "build.started") openBuilds += 1;
    else if (kind === "build.finished") openBuilds = Math.max(0, openBuilds - 1);
    else if (kind === "solve.started" && isString(data.solve)) {
      if (isString(data.comparison) && compIds.has(data.comparison)) compSolves.add(data.solve);
      else if (isString(data.comparison) && drafts.has(data.comparison)) trialSolves.add(data.solve);
      else if (openBuilds > 0 && !isString(data.comparison)) practiceSolves.add(data.solve);
    }
  }
  const finished = new Set(texts(of("solve.finished"), "solve"));
  const countDone = (started: ReadonlySet<string>) => ({
    started: started.size,
    finished: [...started].filter((id) => finished.has(id)).length,
  });
  const [first, last] = [stretch[0]?.at, stretch.at(-1)?.at];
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
    audits: countBy(of("referee.draft"), ({ verdict }) => textOf(verdict, "unknown")),
    frozen: of("contract.frozen").length,
    trial: countDone(trialSolves),
    checkpoints: of("build.checkpoint").length,
    practice: countDone(practiceSolves),
    promotions: of("harness.promoted").length,
    reverts: of("harness.reverted").length,
    campaignEnded: texts(of("campaign.ended"), "ending"),
    comparisons,
    reported: of("comparison.reported").length,
    solves: countDone(compSolves),
    rulings: countBy(of("referee.finding"), ({ ruling }) => textOf(ruling, "unknown")),
    proposed: of("task.proposed").length,
    gates: countBy(admissions, ({ outcome }) => textOf(outcome, "unknown")),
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
  const buildParts = [
    `checkpoints ${String(r.checkpoints)}`,
    `practice ${ratioText(r.practice)}`,
    ...(r.promotions > 0 ? [`promoted ${String(r.promotions)}`] : []),
    ...(r.reverts > 0 ? [`reverted ${String(r.reverts)}`] : []),
  ];
  return [
    `events ${String(r.events[0])} to ${String(r.events[1])}, ${r.minutes.toFixed(0)} min, $${r.billed.toFixed(2)} billed`,
    ...(r.sessions.length > 0 || r.comparisons.length === 0
      ? [`sessions ${r.sessions.join(", ") || "none"}; ended ${r.ended.join(", ") || "none yet"}`]
      : []),
    ...(r.drafted > 0 || Object.keys(r.audits).length > 0 || r.frozen > 0
      ? [`exam drafted ${String(r.drafted)}, audits ${countsLine(r.audits)}, frozen ${String(r.frozen)}`]
      : []),
    ...(r.trial.started > 0 ? [`reference solves on the draft ${ratioText(r.trial)}`] : []),
    ...(r.checkpoints > 0 || r.practice.started > 0 || r.promotions > 0 || r.reverts > 0
      ? [`builder ${buildParts.join(", ")}`]
      : []),
    ...(r.comparisons.length > 0 || r.reported > 0
      ? [
          `comparisons ${r.comparisons.join(", ") || "none"} (reported ${String(r.reported)}), solves ${ratioText(r.solves)}, rulings ${countsLine(r.rulings)}`,
        ]
      : []),
    ...(r.proposed > 0 || Object.keys(r.gates).length > 0 || r.held > 0
      ? [
          `drafts proposed ${String(r.proposed)}, task admissions ${countsLine(r.gates)}; held ${String(r.held)}`,
        ]
      : []),
    ...(r.campaignEnded.length > 0 ? [`campaign ended ${r.campaignEnded.join(", ")}`] : []),
    `calls ${countsLine(r.calls)}`,
    ...Object.entries(r.mentions).map(([text, count]) => `calls naming ${text}: ${String(count)}`),
  ];
}

const NEWS: Readonly<Record<string, (data: JsonObject) => string>> = {
  "task.gate": (data) => {
    const ran = asRecord(data.reference)?.ran;
    return `gate ${shownOf(data.outcome)}, ${textOf(data.outcome, "unknown")}${isNumber(ran) ? `, ${plural(ran, "solve")} ran` : ""}`;
  },
  "exam.drafted": () => "exam drafted",
  "referee.draft": (data) =>
    `draft audit ${shownOf(data.verdict)}${isNumber(data.pass) ? ` pass ${String(data.pass)}` : ""}`,
  "referee.draft.refused": () => "draft audit refused",
  "contract.frozen": () => "contract frozen",
  "build.checkpoint": (data) => `checkpoint ${shortDigest(data.harness)}`,
  "harness.version": (data) => `harness ${shortDigest(data.version)}`,
  "harness.promoted": (data) => `promoted ${shortDigest(data.harness)}`,
  "harness.reverted": (data) => `reverted to ${shortDigest(data.harness)}`,
  "referee.finding": (data) => `ruling ${shownOf(data.ruling)} on ${shownOf(data.solve)}`,
  "referee.refused": (data) => `ruling refused on ${shownOf(data.solve)}`,
  "comparison.reported": (data) => `${shownOf(data.session)} reported ${shownOf(data.reading)}`,
  "campaign.ended": (data) => `campaign ended ${shownOf(data.ending)}`,
};

export function newsOf(events: readonly LogEvent[], from: number): string[] {
  return events.slice(from).flatMap(({ kind, data }) => {
    const format = Object.hasOwn(NEWS, kind) ? NEWS[kind] : undefined;
    if (format !== undefined) return [format(data)];
    return SESSION_ENDS.has(kind) ? [`${shownOf(data.session)} ended ${shownOf(data.ended)}`] : [];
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

const noteOf = (seat: string): string =>
  existsSync(`${seat}.stopped`) ? readFileSync(`${seat}.stopped`, "utf8").trim() : "";

const cutOf = (log: string) => (existsSync(join(dirname(log), SEED_FILE)) ? seedCut(dirname(log)) : null);

function keptSeat(seat: string, die: CommandArgs["die"]): KeptSeat {
  const kept = asRecord(capturedJsonParse(readFileSync(`${seat}.json`, "utf8")));
  const [tree, name, from] = [asString(kept?.tree), asString(kept?.name), asNumber(kept?.from)];
  if (tree === null || name === null || from === null) die(`${seat}.json is no seat start kept`);
  return {
    tree,
    name,
    log: join(tree, CAMPAIGNS, name, LOG_FILE),
    from,
    pid: asNumber(kept?.pid),
    wrapper: asNumber(kept?.wrapper),
    commit: textOf(kept?.commit, "?"),
    command: Array.isArray(kept?.command) ? kept.command.filter(isString) : [],
    ...keyIfDefined("debriefTarget", asString(kept?.debriefTarget) ?? undefined),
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
  return {
    log,
    from:
      parsed ??
      cutOf(log) ??
      args.die("--from is required with --log outside a seed: the event the seat began at"),
  };
}

async function releaseSeed(tree: string, name: string, log: string): Promise<void> {
  if (!existsSync(tree) || !existsSync(log) || !existsSync(join(dirname(log), SEED_FILE))) return;
  await release(
    { name, tree: realpathSync(tree), path: log, end: "comparison.reported", seed: true },
    processes(),
    "release",
  );
}

async function runPostStartDebrief(input: {
  readonly out: string;
  readonly log: string;
  readonly from: number;
  readonly command: readonly string[];
  readonly target: string;
  readonly stopLabel: string;
  readonly login: string | undefined;
}): Promise<void> {
  const { out, log, from, command, target, stopLabel, login } = input;
  const debriefPath = `${out}.debrief.md`;
  try {
    const ran = await runDebrief({
      log,
      from,
      command,
      target,
      stopped: stopLabel,
      ...keyIfDefined("login", login),
      outPath: debriefPath,
      summaryLines: (events, startFrom) => told(readingOf(events, startFrom, [])),
    });
    const note = ran.crash === null ? "" : ` [crash: ${ran.crash}]`;
    console.log(`debrief ($${ran.billed.toFixed(2)})${note}: ${debriefPath}`);
  } catch (error) {
    const msg = errorMessage(error);
    writeFileSync(debriefPath, `# Post-simulation debrief failed\n\n${msg}\n`);
    console.error(`debrief failed: ${msg}`);
  }
}

function cautions(seat: {
  readonly tree: string;
  readonly log: string;
  readonly from: number;
  readonly edited: boolean;
}): string[] {
  const { tree, log, from, edited } = seat;
  const [[load1 = 0], cores] = [loadavg(), availableParallelism()];
  const past = from - seedCut(dirname(log));
  return [
    codeLine(tree, dirname(log)),
    ...(edited ? ["⚠ the tree has uncommitted edits: its commit alone does not name what runs"] : []),
    ...(past > 0 ? [`⚠ the seed already ran ${plural(past, "event")} past its cut`] : []),
    ...(load1 > cores
      ? [`⚠ host 1m load ${load1.toFixed(1)} on ${String(cores)} cores: wall times may stretch`]
      : []),
  ];
}

async function watch(seat: {
  readonly pid: number;
  readonly out: string;
  readonly log: string;
  readonly from: number;
  readonly cap: number;
  readonly minutes: number;
}): Promise<string | null> {
  const { pid, out, log, from, cap, minutes } = seat;
  const began = Date.now();
  let [seen, lastSize, billed, quiet] = [from, -1, 0, 0];
  let limit: string | null = null;
  while (processGroupExists(pid)) {
    let slept = 0;
    do {
      await Bun.sleep(TICK_MS);
      slept += TICK_MS;
    } while (slept < POLL_MS && processGroupExists(pid) && noteOf(out) === "");
    const { size } = statSync(log);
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
    const elapsed = (Date.now() - began) / MINUTE_MS;
    if (quiet >= QUIET_TICKS) {
      console.log(`${elapsed.toFixed(0)} min, $${billed.toFixed(2)}`);
      quiet = 0;
    }
    if (noteOf(out) === "" && (billed >= cap || elapsed > minutes)) {
      limit =
        billed >= cap
          ? `its cap, $${billed.toFixed(2)} of $${String(cap)}`
          : `its ${String(minutes)} minutes`;
      writeFileSync(`${out}.stopped`, limit);
    }
    if (noteOf(out) !== "") await stopProcessTree(pid);
  }
  return limit;
}

async function start(args: CommandArgs, command: readonly string[]): Promise<number> {
  const [tree, name, out] = [args.required("tree"), args.required("name"), args.required("out")];
  const [cap, minutes] = [
    Number(args.required("cap")),
    args.int("minutes") ?? args.die("--minutes is required"),
  ];
  if (!Number.isFinite(cap) || cap <= 0) args.die("--cap is a number of dollars above 0");
  if (command.length === 0) args.die("name the command after --");
  if (args.value("target") !== null) {
    args.die('start takes --debrief "<custom target>", not --target');
  }
  const rawDebrief = args.value("debrief");
  const debriefTarget = rawDebrief === null ? undefined : rawDebrief.trim();
  if (rawDebrief !== null && debriefTarget === "") {
    args.die("--debrief must be a non-empty simulation target description");
  }
  if (existsSync(`${out}.json`)) {
    args.die(`${out} already holds a seat: read it with --seat, or start this one under another --out`);
  }
  const closed = noteOf(out);
  if (closed !== "") args.die(`${out} was stopped (${closed}): its round is read; seat under another --out`);
  const wrongBun = bunFault(tree);
  if (wrongBun !== null) args.die(wrongBun);
  const log = seedLog(tree, name, args.die);
  const initialEvents = read(log);
  const fullCommand = prepareSeatCommand({
    model: args.value("model"),
    effort: args.value("effort"),
    cap,
    command,
    events: initialEvents,
    die: args.die,
  });
  const login = args.value("login") ?? undefined;
  const env = { ...loginEnv(runtimeProcess.env, login), ANA_CHECK_HOST: "here" };
  const solver = seatedSolver(fullCommand, initialEvents);
  const { examiner } = seatFlagsOf(fullCommand);
  if (
    args.value("model") !== null &&
    command[0]?.endsWith(DRAFT) === true &&
    solver !== null &&
    solver.split("/", 1)[0] !== examiner?.split("/", 1)[0]
  )
    args.die(
      `the draft's reference trial runs the seed's solver ${solver}: name --examiner and --reviewer after -- instead of --model to accept that, or cut from another run`,
    );
  requireLogins(solver === null ? fullCommand : ["--solver", solver, ...fullCommand], env, args.die);
  const from = initialEvents.length;
  const commit = gitText(tree, "rev-parse", "--short=9", "HEAD");
  const edited = gitText(tree, "status", "--porcelain", "--untracked-files=no") !== "";
  for (const line of cautions({ tree, log, from, edited })) console.log(line);
  const child = capturedSpawn(["nice", "-n", "10", capturedExecPath, ...fullCommand, "--name", name], {
    cwd: tree,
    env,
    detached: true,
    stdin: "ignore",
    stdout: openSync(`${out}.out`, "w"),
    stderr: openSync(`${out}.err`, "w"),
  });
  const halts = (["SIGHUP", "SIGINT", "SIGTERM"] as const).map(
    (signal) => [signal, () => writeFileSync(`${out}.stopped`, `${signal} to its start`)] as const,
  );
  for (const [signal, halt] of halts) runtimeProcess.on(signal, halt);
  let limit: string | null = null;
  try {
    replaceFile(
      `${out}.json`,
      `${capturedJsonStringify({ tree, name, commit, edited, command: fullCommand, from, pid: child.pid, wrapper: runtimeProcess.pid, at: new Date().toISOString(), ...keyIfDefined("debriefTarget", debriefTarget) }, null, 2)}\n`,
    );
    console.log(`${name} at ${commit}: pid ${String(child.pid)}, from event ${String(from)}; ${out}.err`);
    limit = await watch({ pid: child.pid, out, log, from, cap, minutes });
  } finally {
    if (processGroupExists(child.pid)) await stopProcessTree(child.pid);
    for (const [signal, halt] of halts) runtimeProcess.off(signal, halt);
    await releaseSeed(tree, name, log);
  }
  const [note, code] = [noteOf(out), await child.exited];
  const failed = note === "" && code !== 0;
  const stopLabel =
    note === "" ? `ended by itself${failed ? ` with exit ${String(code)}` : ""}` : `stopped at ${note}`;
  console.log(`${name} ${stopLabel}`);
  if (failed) {
    console.log(readFileSync(`${out}.err`, "utf8").trimEnd().split("\n").slice(-ERR_LINES).join("\n"));
  }
  console.log(told(readingOf(read(log), from, args.list("mention"))).join("\n"));
  if (debriefTarget !== undefined) {
    if (note !== "" && note !== limit) {
      console.log(`debrief skipped on manual stop; run live-seat.ts debrief --seat ${out} if wanted`);
    } else {
      await runPostStartDebrief({
        out,
        log,
        from,
        command: fullCommand,
        target: debriefTarget,
        stopLabel,
        login,
      });
    }
  }
  return note === "" && !failed ? 0 : 1;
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

async function debriefVerb(args: CommandArgs, rest: readonly string[]): Promise<number> {
  if (rest.length > 0) args.die("debrief takes no positional arguments");
  const stretch = stretchOf(args);
  const seatPrefix = args.value("seat");
  const kept = seatPrefix === null ? null : keptSeat(seatPrefix, args.die);
  const log = await logAcross(stretch.log);
  if (!existsSync(log)) args.die(`${log} does not exist`);
  const target = (
    args.value("target") ??
    args.value("debrief") ??
    kept?.debriefTarget ??
    args.die('name --target "<custom simulation target>" (or pass --debrief when starting the seat)')
  ).trim();
  if (target === "") args.die("--target must be a non-empty simulation target description");
  const stoppedNote = seatPrefix === null ? "" : noteOf(seatPrefix);
  const stopped = stoppedNote !== "" ? `stopped (${stoppedNote})` : "completed";
  const outPrefix = args.value("out") ?? seatPrefix;
  const outPath = outPrefix === null ? null : `${outPrefix}.debrief.md`;
  let ran: Awaited<ReturnType<typeof runDebrief>>;
  try {
    ran = await runDebrief({
      log,
      from: stretch.from,
      ...keyIfDefined("command", kept?.command),
      target,
      stopped,
      sessionFilter: args.value("session"),
      modelOverride: args.value("model"),
      effortOverride: args.value("effort"),
      ...keyIfDefined("login", args.value("login") ?? undefined),
      outPath,
      dryRun: args.flag("dry-run"),
      summaryLines: (events, startFrom) => told(readingOf(events, startFrom, [])),
    });
  } catch (error) {
    return args.die(errorMessage(error));
  }
  if (args.flag("dry-run")) {
    console.log(
      [
        `debrief dry-run: seat ${ran.seat.seat}${ran.seat.session === null ? "" : ` (${ran.seat.session})`}, model ${ran.seat.model ?? "?"}, effort ${ran.seat.effort}`,
        `=== SYSTEM\n${ran.prompt.system}`,
        `=== OPENING\n${ran.prompt.opening}`,
      ].join("\n\n"),
    );
    return 0;
  }
  if (ran.outPath !== null) {
    console.log(`debrief ($${ran.billed.toFixed(2)}): ${ran.outPath}`);
  }
  if (ran.markdown !== null) console.log(ran.markdown);
  return ran.crash === null ? 0 : 1;
}

async function main(args: CommandArgs): Promise<number> {
  const [verb, ...rest] = args.positionals;
  const readSeat = (seat: string) => keptSeat(seat, args.die);
  if (verb === "start") return start(args, rest);
  if (verb === "stop") return stop(args, rest);
  if (verb === "compare") return compareSeats(rest, readSeat, readingOf, args.die);
  if (verb === "cut") return runCut(args);
  if (verb === "calls" || verb === "forks" || verb === "trace") {
    return runTraceVerb(verb, args, rest, { cutOf, readSeat, stretch: () => stretchOf(args) });
  }
  if (verb === "debrief") return debriefVerb(args, rest);
  if (verb === "prompt" || verb === "actor") {
    const [tree, name] = [args.required("tree"), args.required("name")];
    const log = seedLog(tree, name, args.die);
    return composePrompt({
      tree,
      name,
      log,
      mode: verb,
      command: prepareSeatCommand({
        model: args.value("model"),
        effort: args.value("effort"),
        command: rest,
        events: read(log),
        die: args.die,
      }),
      die: args.die,
    });
  }
  if (verb !== "read") {
    return args.die(
      `the verb is start, read, stop, compare, calls, forks, cut, trace, debrief, prompt or actor, not ${verb ?? "none"}`,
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
