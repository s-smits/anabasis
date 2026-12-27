import { examinerSessions, lastHost } from "#src/kernel/solves.ts";
import { EXAMINE } from "#src/campaign/admission.ts";
import { epochsOf } from "#src/campaign/climb.ts";
import {
  awaitsReport,
  isAblationPaused,
  LIMITS,
  PAUSE,
  pauseCountOf,
  pauseKindsOf,
  pausePointReached,
  pauseWaitMs,
  PRE_SOLVES,
  promotesSoon,
  recordedSetting,
} from "#src/campaign/opening.ts";
import { append, eventsOf, LOG_FILE, type LogEvent, readCompact, TRACE_KINDS } from "#src/kernel/log.ts";
import { endedData, lastReports, spent } from "#src/kernel/reports.ts";
import { taskSets } from "#src/kernel/task.ts";
import { unfinished } from "#src/kernel/trace.ts";
import {
  closeSync,
  containsPath,
  copyTree,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe, mainTree } from "#src/meta/git.ts";
import { capturedJsonParse, capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, isString, keysIf } from "#src/meta/json-shape.ts";
import { basename, dirname, join, resolve } from "#src/meta/path.ts";
import { capturedExecPath, errorMessage, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { compareCodeUnits } from "#src/meta/digest.ts";
import { pushTo } from "#src/meta/text.ts";
import {
  decodeOutput,
  processGroupExists,
  runSync,
  runTextSyncOrThrow,
  SECRET_STDIN_FLAG,
  spawnDetachedWithSecretStdin,
  splitSecretEnv,
  terminateAndReapProcessGroupId,
} from "#src/meta/subprocess.ts";
import {
  claim,
  EXAMINER_HOMES,
  examinerDirs,
  releaseRoot,
  restoreHome,
  sessionDirs,
  type SolveDirs,
  solveDirs,
} from "#src/sandbox/policy.ts";
import { argsOf, Misused, rawLocalForRoot } from "./host-config.ts";
import { type Env, keepsItself, NUMBERED, roomToStart, TOKEN, tokenOf } from "./logins.ts";
import {
  activePauseSince,
  effectiveEndedOf,
  GOES_ON,
  lastLaunch,
  launchOf,
  launchRun,
  payerOf,
  receipts,
  runState,
  supportsSecretStdin,
} from "./receipt.ts";
import {
  BUILDER,
  campaignOf,
  CAMPAIGNS,
  DRAFT,
  everyRun,
  flagOf,
  hostOf,
  installAt,
  keeperLogPath,
  keepers,
  KEEPING,
  logEvents,
  openComparisons,
  processes,
  publishedAt,
  type Run,
  runNamed,
  type Running,
  runsAs,
  SEED_FILE,
  standing,
  treeAt,
  waiters,
  wholeLines,
  writers,
} from "./registry.ts";
import { logAcross } from "./snapshots.ts";

export const WAIT_HOURS = "0.25";
export type Started = "writing" | "running" | "gone";

const DROPPED = ["--name", "--budget"];
const LOOK_MS = 5000;
const STEP_MS = 1000;
const SEED_SESSION_STARTS = new Set<unknown>(["build.started", "exam.started", "draft.started"]);
const SEED_CUT_BEFORE = new Set<unknown>([...SEED_SESSION_STARTS, "comparison.started"]);
const SEED_HOME_ENDS = new Set<unknown>(["exam.finished", "draft.finished"]);

export interface StartGuard {
  readonly expectedLaunchAt: string | null;
  readonly afterMove: boolean;
}
type SeedCut = { readonly before?: string | undefined; readonly events?: string | undefined };

export function family(table: string, pid: number): number[] {
  const started = new Map<number, number[]>();
  for (const row of table.trim().split("\n")) {
    const [child = 0, parent = 0] = row.trim().split(/\s+/u).map(Number);
    pushTo(started, parent, child);
  }
  const found = [pid];
  for (const next of found) found.push(...(started.get(next) ?? []));
  return found;
}

export function unreleasedSandboxes(run: Pick<Run, "path" | "seed">): SolveDirs[] {
  const all = logEvents(run.path);
  const events = run.seed === true ? all.slice(seedCut(dirname(run.path))) : all;
  const seats = unfinished(events).flatMap<SolveDirs>(({ of, id }) => {
    if (!isString(id)) return [];
    return of === "solve" ? [solveDirs(id)] : of === "build" ? [sessionDirs(run.path, id)] : [];
  });
  return [
    ...seats,
    ...[...examinerSessions(events)].filter(isString).map((id) => examinerDirs(run.path, id)),
  ];
}

function afterStop(run: Run, ran: readonly string[]): string {
  if (runsAs(ran, [EXAMINE, DRAFT]))
    return "An Examiner session's id names one session: the next takes another --session";
  if (runsAs(ran, [BUILDER]))
    return "Continue under the same campaign name to resume an unfinished durable Builder";
  const session = flagOf(ran, "--session");
  return (
    (session === undefined ? null : spent(logEvents(run.path), session)) ??
    "A round or a standalone comparison goes on from it when started again under the same id"
  );
}

export async function stopProcessTree(pid: number, table?: string): Promise<number> {
  const rows = table ?? runTextSyncOrThrow(["ps", "-axo", "pid=,ppid="]);
  let left = 0;
  for (const each of family(rows, pid)) left += (await terminateAndReapProcessGroupId(each)) ? 0 : 1;
  return left;
}

async function endWriters(
  run: Run,
  running: readonly Running[],
  yes: boolean,
  onlyPids: readonly number[] | null = null,
): Promise<{ readonly count: number; readonly controller: boolean; readonly survivors: number }> {
  const table = runTextSyncOrThrow(["ps", "-axo", "pid=,ppid="]);
  const allowed = onlyPids === null ? null : new Set(onlyPids);
  const found = writers(run, running).filter(({ pid }) => allowed === null || allowed.has(pid));
  let controller = false;
  let survivors = 0;
  for (const { pid, args } of found) {
    console.log(
      `${run.name} in ${run.tree}: pid ${String(pid)} and the ${String(family(table, pid).length - 1)} it started`,
    );
    if (!yes) continue;
    const left = await stopProcessTree(pid, table);
    if (left > 0) {
      survivors += left;
      console.log(`  ⚠ ${String(left)} of them would not end`);
    } else {
      console.log(`  stopped. ${afterStop(run, args)}`);
    }
    controller ||= runsAs(args, [BUILDER]);
  }
  return { count: found.length, controller, survivors };
}

export function recordStop(run: Run, now = Date.now()): boolean {
  const events = logEvents(run.path);
  if (
    events.length === 0 ||
    effectiveEndedOf(events) !== null ||
    activePauseSince(events, launchOf(run, events).index, now, true) !== null
  )
    return false;
  append(run.path, "campaign.ended", endedData(events, { ending: "stop", why: "runs stop" }));
  return true;
}

export async function release(
  run: Run,
  running: readonly Running[],
  act: "release" | "describe",
  open = unreleasedSandboxes(run),
): Promise<number> {
  if (writers(run, running).length > 0) return 0;
  const left = open.filter(({ root }) => existsSync(root));
  if (left.length === 0) return 0;
  console.log(
    `${run.name} in ${run.tree}: ${String(left.length)} root(s) its solves and sessions left behind`,
  );
  if (act === "describe") return left.length;
  let kept = 0;
  for (const { root } of left) {
    try {
      if (!claim(root)) throw new Error(`${root} is not free to claim`);
      await releaseRoot(root);
    } catch (error) {
      kept += 1;
      console.log(`  ⚠ ${errorMessage(error)}`);
    }
  }
  console.log(kept === 0 ? "  released" : `  released but ${String(kept)}`);
  return left.length;
}

export async function stop(
  args: readonly string[],
  {
    record = false,
    pids = null,
  }: { readonly record?: boolean; readonly pids?: readonly number[] | null } = {},
): Promise<void> {
  const { values, positionals: names } = argsOf(args, { yes: { type: "boolean", default: false } });
  if (names.length === 0) throw new Misused();
  const named = names.map((name) => runNamed(name));
  const running = processes();
  let acted = false;
  let survivors = 0;
  if (pids === null) {
    for (const run of named) {
      for (const pid of keepers(run.name, running)) {
        acted = true;
        if (!values.yes) {
          console.log(`${run.name} in ${run.tree}: keeper pid ${String(pid)}`);
          continue;
        }
        const ended = await terminateAndReapProcessGroupId(pid);
        if (!ended) survivors += 1;
        console.log(
          ended
            ? `  its keeper, pid ${String(pid)}, ended`
            : `  ⚠ its keeper, pid ${String(pid)}, would not end`,
        );
      }
    }
  }
  const stoppedControllers = new Set<string>();
  for (const run of named) {
    const ended = await endWriters(run, running, values.yes, pids);
    acted ||= ended.count > 0;
    survivors += ended.survivors;
    if (record && values.yes && ended.controller) stoppedControllers.add(run.name);
  }
  if (!acted) console.log("none of these is running");
  const left = processes();
  for (const run of named) {
    if (stoppedControllers.has(run.name) && writers(run, left).length === 0 && recordStop(run))
      console.log(`  ${run.name}: recorded campaign.ended (stop)`);
    const released = await release(run, left, values.yes ? "release" : "describe");
    acted ||= released > 0;
  }
  if (acted && !values.yes) console.log("nothing is ended or released without --yes");
  if (values.yes && survivors > 0) throw new Error(`${String(survivors)} process(es) did not end`);
}

export function rerun(flags: readonly string[], budget: string | undefined): string[] {
  const kept = flags.filter(
    (flag, at) =>
      !DROPPED.includes(flags[at - 1] ?? "") &&
      !DROPPED.some((dropped) => flag === dropped || flag.startsWith(`${dropped}=`)),
  );
  return budget === undefined ? kept : [...kept, "--budget", budget];
}

export function loginEnv(env: Env, login: string | undefined): { [k: string]: string | undefined } {
  const kept = Object.fromEntries(Object.entries(env).filter(([key]) => !NUMBERED.test(key)));
  if (login === undefined) return kept;
  const token = tokenOf(env, login);
  if (token === undefined)
    throw new Error(
      `${TOKEN}${login} is not set: run the verb under bun --env-file=<the file that holds it>`,
    );
  return { ...kept, [TOKEN]: token, ANA_LOGIN: login };
}

const awaited = (after: string): string[] =>
  pauseKindsOf(after).map((kind) => (kind === "campaign.move" ? "comparison about to solve" : kind));

function refuseOlderSource(run: Run, after: string): void {
  if (!after.split("|").includes(PRE_SOLVES)) return;
  const commit = lastLaunch(run.path)?.commit ?? "HEAD";
  const source = gitMaybe(run.tree, "show", `${commit}:src/campaign/opening.ts`);
  if (source?.includes(`"${PRE_SOLVES}"`) !== true) {
    throw new Error(
      `${run.name} runs older source, which reads ${PRE_SOLVES} as a pause already reached: once its Builder has frozen a candidate, name --after examined`,
    );
  }
}

export function heldBy(events: readonly LogEvent[], after: string, base: number): string[] {
  const kinds = pauseKindsOf(after);
  const open = new Set(unfinished(events).map(({ of }) => of));
  const held = (holds: boolean, what: string) => (holds ? [what] : []);
  const more = held(
    pauseCountOf(events, kinds) <= base,
    `one more ${awaited(after).join(" or ")}, past ${String(base)}`,
  );
  if (after === "next") return [...more, ...held(open.has("solve"), "its open solves")];
  const ledAt = eventsOf(events, "build.started").at(-1)?.index ?? -1;
  const ledStart = ledAt < 0 ? Math.max(0, events.length - 1) : ledAt;
  return [
    ...more,
    ...held(awaitsReport(after) && promotesSoon(events), "the promotion of a reported step"),
    ...held(open.has("exam") || open.has("draft"), "the open Examiner session or draft"),
    ...held(openComparisons(events).length > 0, "the open comparison"),
    ...held(
      !unfinished(events, events.length - 1, ledStart).every(({ of }) => of === "build"),
      "the open solve or Referee reading",
    ),
  ];
}

async function pauseAt(
  run: Run,
  after: string,
  by: string,
  ready: (() => Promise<boolean>) | null = null,
): Promise<void> {
  const kinds = pauseKindsOf(after);
  const waiting = waiters(run.name);
  if (waiting.length > 0) {
    throw new Error(`${run.name} already waits to stop in process ${waiting.join(", ")}`);
  }
  const events = logEvents(run.path);
  const base = pauseCountOf(events, kinds);
  const word = {
    word: PAUSE,
    why: `${by} --after ${after}`,
    ...keysIf(after !== "next", () => ({ after, base })),
  };
  const allowed = pauseWaitMs((recordedSetting(events)?.minutes ?? LIMITS.wallSeconds / 60) * 60);
  console.log(
    after === "next"
      ? `${run.name}: starting no further solve, and letting its open ones finish, ${String(allowed / 60_000)} minutes at most`
      : `${run.name}: waiting for ${awaited(after).join(", ")} past ${String(base)}, with nothing but the Builder's conversation open${awaitsReport(after) ? " and no reported step awaiting promotion" : ""}`,
  );
  const preArm = after === "next" || ready === null;
  let armedFor = "";
  const armLive = () => {
    const pids = writers(run, processes()).map(({ pid }) => pid);
    const launched = lastLaunch(run.path)?.pid;
    if (pids.length === 0 || (launched !== undefined && !pids.includes(launched))) return;
    const live = pids.map(String).toSorted().join(",");
    if (live !== armedFor) {
      append(run.path, "campaign.word", word);
      armedFor = live;
    }
  };
  if (preArm) armLive();
  const patience = Date.now() + allowed;
  let size = -1;
  const waits = () =>
    writers(run, processes()).length > 0 || (after !== "next" && keepers(run.name).length > 0);
  while (waits()) {
    if (preArm) armLive();
    const grown = statSync(run.path).size;
    const rests = () => heldBy(logEvents(run.path), after, base).length === 0;
    if ((after === "next" && Date.now() > patience) || (grown !== size && rests())) {
      if (after === "next") return stop([run.name, "--yes"]);
      if (ready !== null && !(await ready())) return;
      const stillRests = rests();
      if (stillRests && armedFor === "" && pausePointReached(logEvents(run.path), after, base)) {
        append(run.path, "campaign.word", word);
      }
      if (stillRests) return stop([run.name, "--yes"]);
    }
    size = grown;
    await Bun.sleep(after === "next" ? STEP_MS : LOOK_MS);
  }
  if (keepers(run.name).length > 0) return stop([run.name, "--yes"]);
  console.log(`${run.name} is not running`);
}

async function startable(
  run: Run,
  flags: readonly string[],
  { login, at, stands }: { login: string | undefined; at: string | undefined; stands: string },
) {
  const { commit, dirty } = standing(run.tree);
  if (dirty) throw new Error(`${run.tree} holds a change no commit names: a run's commit states its source`);
  const target = publishedAt(run.tree, at ?? commit);
  await roomToStart(payerOf(login, flags), "here", run.name, stands, !existsSync(run.path));
  return { commit, target };
}

function runEnv(login: string | undefined) {
  const base = loginEnv(runtimeProcess.env, login);
  const local = (base.ANA_LOCAL ?? "").trim() === "" ? rawLocalForRoot(runtimeProcess.cwd()) : undefined;
  return local === undefined ? base : { ...base, ANA_LOCAL: local };
}

export async function checkStart(
  run: Run,
  flags: readonly string[],
  { login, at }: { readonly login: string | undefined; readonly at: string | undefined },
): Promise<void> {
  const { commit, target } = await startable(run, flags, {
    login,
    at,
    stands: "nothing was stopped or started",
  });
  if (target === commit) dryRun(run, flags, runEnv(login), commit);
}

function launchSuperseded(run: Run, guard: StartGuard | null, ownPid: number | null = null): boolean {
  if (guard === null) return false;
  if (writers(run, processes()).length > 0) return true;
  const receipt = lastLaunch(run.path);
  if ((receipt?.at ?? null) !== guard.expectedLaunchAt && (ownPid === null || receipt?.pid !== ownPid)) {
    return true;
  }
  const latest = logEvents(run.path);
  return activePauseSince(latest, launchOf(run, latest).index, Date.now(), guard.afterMove) !== null;
}

export async function start(
  run: Run,
  flags: readonly string[],
  {
    login,
    at,
    guard,
  }: {
    readonly login: string | undefined;
    readonly at: string | undefined;
    readonly guard: StartGuard | null;
  },
): Promise<Started> {
  const env = runEnv(login);
  if (writers(run, processes()).length > 0) return "writing";
  const stands = `${run.name} is not running ${keepers(run.name).length > 0 ? "and its keeper goes on" : "and has no keeper"}; nothing was started`;
  const { commit, target } = await startable(run, flags, { login, at, stands });
  if (launchSuperseded(run, guard)) return "writing";
  const open = target === commit ? [] : openComparisons(logEvents(run.path));
  if (open.length > 0) {
    throw new Error(
      `comparison ${open.join(", ")} began and has not reported: it goes on at ${commit.slice(0, 9)}`,
    );
  }
  installAt(run.tree, target);
  const command = dryRun(run, flags, env, target);
  if (launchSuperseded(run, guard)) return "writing";
  mkdirSync(dirname(run.path), { recursive: true });
  const childEnv =
    guard === null
      ? env
      : {
          ...env,
          ANA_EXPECTED_LAUNCH: guard.expectedLaunchAt ?? "",
          ...(guard.afterMove ? { ANA_AFTER_MOVE: "1" } : {}),
        };
  const { pid, err } = await launchRun(["nice", "-n", "19", ...command], run.path, {
    cwd: run.tree,
    env: childEnv,
    secretStdin: supportsSecretStdin(run.tree),
  });
  await Bun.sleep(3000);
  const alive = processGroupExists(pid);
  if (!alive && launchSuperseded(run, guard, pid)) return "writing";
  console.log(
    `${run.name} in ${run.tree} at ${target.slice(0, 9)}: pid ${String(pid)}, ${alive ? "running" : "gone"}; ${err}`,
  );
  if (!alive) runtimeProcess.exitCode = 1;
  return alive ? "running" : "gone";
}

function dryRun(run: Run, flags: readonly string[], env: ReturnType<typeof loginEnv>, at: string) {
  const script =
    [BUILDER, "tools/d2/harness-builder.ts"].find((s) => existsSync(join(run.tree, s))) ?? BUILDER;
  const command = [capturedExecPath, script, "--name", run.name, ...flags];
  const { clean, secrets } = supportsSecretStdin(run.tree)
    ? splitSecretEnv(env)
    : { clean: env, secrets: {} };
  const hasSecrets = Object.keys(secrets).length > 0;
  const dry = runSync([...command, "--dry-run"], {
    cwd: run.tree,
    env: hasSecrets ? { ...clean, [SECRET_STDIN_FLAG]: "1" } : clean,
    ...(hasSecrets ? { input: `${capturedJsonStringify(secrets)}\n` } : {}),
  });
  console.log(decodeOutput(dry.stdout).trim().split("\n").slice(-4).join("\n"));
  if (dry.exitCode !== 0) {
    console.error(decodeOutput(dry.stderr).trimEnd());
    throw new Error(`the dry run at ${at.slice(0, 9)} refused: nothing was started`);
  }
  return command;
}

export async function leaveKeeper(
  run: Run,
  logins: readonly string[] | undefined,
  waitHours: string,
): Promise<void> {
  if (keepers(run.name).length > 0) return;
  const out = keeperLogPath(run);
  const fd = openSync(out, "a");
  try {
    const pid = await spawnDetachedWithSecretStdin(
      [
        capturedExecPath,
        join(import.meta.dir, "cli.ts"),
        "keep",
        run.name,
        ...(logins === undefined ? [] : ["--logins", logins.join(",")]),
        "--wait-hours",
        waitHours,
        KEEPING,
      ],
      {
        cwd: run.tree,
        env: { ...runtimeProcess.env, ANA_HOP: undefined },
        stdout: fd,
        stderr: fd,
        useSecretStdin: true,
      },
    );
    console.log(`${run.name}: kept by pid ${String(pid)}; ${out}`);
  } finally {
    closeSync(fd);
  }
}

async function launchRunKeeper(
  run: Run,
  flags: readonly string[],
  { login, at }: { login: string | undefined; at: string | undefined },
): Promise<void> {
  const started = await start(run, flags, { login, at, guard: null });
  if (started === "writing") throw new Error(`${run.name} is already being written in ${run.tree}`);
  if (started === "running" && keepsItself(runtimeProcess.env, login, flags))
    await leaveKeeper(run, undefined, WAIT_HOURS);
}

export function lastRun(run: Run) {
  const kept = lastLaunch(run.path);
  if (kept === undefined) throw new Error(`no run of the campaign command beside ${run.path} kept its flags`);
  return kept;
}

export const said = (run: Run, what: string): void =>
  console.log(`${run.name} in ${run.tree}: ${what}; nothing is done without --yes`);

export async function launch(args: readonly string[]): Promise<void> {
  const { values, positionals } = argsOf(args, {
    login: { type: "string" },
    yes: { type: "boolean", default: false },
  });
  const [name, ...flags] = positionals;
  if (name === undefined || flags.some((flag) => flag === "--name" || flag.startsWith("--name=")))
    throw new Misused();
  const held = everyRun().find((run) => run.name.toLowerCase() === name.toLowerCase());
  if (held !== undefined)
    throw new Error(`${name} names a campaign in ${dirname(held.path)}: go on with it by runs continue`);
  const run = campaignOf(runtimeProcess.cwd(), name);
  if (!values.yes) return said(run, `would start ${BUILDER} ${flags.join(" ")}`);
  await launchRunKeeper(run, flags, { login: values.login, at: undefined });
}

export const overInWait = (events: readonly LogEvent[], ending: string): string | null =>
  ending !== GOES_ON
    ? `ended on ${ending} during the wait`
    : isAblationPaused(events)
      ? "reached its --ablation pause"
      : null;

export async function continueRun(args: readonly string[]): Promise<void> {
  const { values, positionals } = argsOf(args, {
    at: { type: "string" },
    login: { type: "string" },
    budget: { type: "string" },
    after: { type: "string" },
    yes: { type: "boolean", default: false },
  });
  const [name, ...given] = positionals;
  if (name === undefined) throw new Misused();
  if (values.after !== undefined && pauseKindsOf(values.after).includes("campaign.move"))
    throw new Error(`continue does not wait for ${PRE_SOLVES}: runs pause --${PRE_SOLVES}, then continue`);
  const run = runNamed(name);
  const flags = rerun(given.length > 0 ? given : lastRun(run).flags, values.budget);
  const login = values.login ?? lastLaunch(run.path)?.login;
  const payer = login === undefined ? "the unnumbered login" : `login ${login}`;
  if (!values.yes) {
    const after = values.after === undefined ? "" : `after its next ${values.after}, `;
    return said(
      run,
      `would go on ${after}at ${values.at ?? "its commit"} on ${payer} with ${flags.join(" ")}`,
    );
  }
  const target = values.at === undefined ? undefined : publishedAt(run.tree, values.at);
  const { commit } = standing(run.tree);
  if (values.after === "next" && target !== undefined && target !== commit) {
    throw new Error(
      "--after next can stop the run inside a comparison, which --at another commit refuses: name reported or finished",
    );
  }
  if (values.after !== undefined) {
    await roomToStart(payerOf(login, flags), "here", run.name);
    if ((target ?? commit) === commit) dryRun(run, flags, loginEnv(runtimeProcess.env, login), commit);
    const armed = logEvents(run.path).length;
    const left = () => {
      const [events, running, kept] = [logEvents(run.path), processes(), lastLaunch(run.path)];
      const state = runState(run, events, running);
      const ending = state.kind === "ended" ? state.ending : GOES_ON;
      const over = events.length > armed ? overInWait(events, ending) : null;
      if (over !== null) return over;
      return kept?.commit === (target ?? commit) &&
        kept.login === login &&
        rerun(kept.flags, undefined).join(" ") === flags.join(" ") &&
        writers(run, running).length > 0
        ? `already runs on ${payer} at ${kept.commit.slice(0, 9)}`
        : null;
    };
    await pauseAt(run, values.after, `runs continue on ${payer}`, async () => {
      if (left() !== null) return false;
      await checkStart(run, flags, { login, at: target });
      return true;
    });
    const why = left();
    if (why !== null) return console.log(`${run.name} ${why}: nothing was stopped or started`);
  }
  await launchRunKeeper(run, flags, { login, at: target });
}

export async function pause(args: readonly string[]): Promise<void> {
  const { values, positionals } = argsOf(args, {
    after: { type: "string" },
    [PRE_SOLVES]: { type: "boolean", default: false },
    yes: { type: "boolean", default: false },
  });
  const [name] = positionals;
  if (name === undefined || (values.after !== undefined && values[PRE_SOLVES])) throw new Misused();
  const after = values[PRE_SOLVES] ? PRE_SOLVES : (values.after ?? "next");
  pauseKindsOf(after);
  const run = runNamed(name);
  refuseOlderSource(run, after);
  if (!values.yes) {
    const events = logEvents(run.path);
    const holds = heldBy(events, after, pauseCountOf(events, pauseKindsOf(after))).join(", and for ");
    return said(
      run,
      `would be stopped after its next ${after === "next" ? "step" : after}; it waits for ${holds}`,
    );
  }
  await pauseAt(run, after, "runs pause");
}

function prefixLineCount(lines: readonly string[], cut: SeedCut): number {
  if (cut.before !== undefined && cut.events !== undefined)
    throw new Error("name --before or --events, not both");
  if (cut.events !== undefined) {
    const count = Number(cut.events);
    if (!Number.isInteger(count) || count < 0 || count > lines.length)
      throw new Error(`--events ${cut.events}: the log holds ${String(lines.length)} events`);
    return count;
  }
  if (cut.before === undefined) return lines.length;
  const cutStart = lines.findIndex((line) => {
    const event = asRecord(capturedJsonParse(line));
    return SEED_CUT_BEFORE.has(event?.kind) && asRecord(event?.data)?.session === cut.before;
  });
  if (cutStart === -1) throw new Error(`the log holds no session or comparison ${cut.before}`);
  return cutStart;
}

export function seedCut(folder: string): number {
  return parseJsonAs<{ events: number }>(readFileSync(join(folder, SEED_FILE), "utf8")).events;
}

function seedLinesOf(from: string): string[] {
  const source = join(from, LOG_FILE);
  if (!existsSync(source)) throw new Error(`${from} holds no ${LOG_FILE}: name a campaign's folder`);
  return wholeLines(source).split("\n").slice(0, -1);
}

export function treeAsRan(from: string, cut: SeedCut, repo: string): string {
  const lines = seedLinesOf(from);
  const events = lines.slice(0, prefixLineCount(lines, cut)).map((line) => parseJsonAs<LogEvent>(line));
  const host = lastHost(events);
  const at = events.at(-1)?.at ?? "";
  const launches = receipts(join(from, LOG_FILE));
  const matched = launches.findLast((each) => compareCodeUnits(each.at, at) <= 0) ?? launches[0];
  const fits = (tree: string) =>
    host === undefined
      ? matched?.dirty === false && gitMaybe(tree, "rev-parse", "HEAD") === matched.commit
      : hostOf(tree) === host;
  const own = resolve(from, "..", "..", "..");
  const trees = new Set([
    ...(resolve(from, "..") === join(own, CAMPAIGNS) && own !== mainTree(repo) ? [own] : []),
    join(dirname(mainTree(repo)), `anabasis-${basename(from)}`),
  ]);
  const found = [...trees].find(fits) ?? (matched === undefined ? null : treeAt(repo, matched.commit));
  if (found !== null && fits(found)) return found;
  throw new Error(
    `no tree holds the code ${basename(from)} ran by event ${String(events.length)}, ${host?.slice(0, 8) ?? "before any condition"}`,
  );
}

function seedPointsOf(events: readonly LogEvent[]): string[] {
  const starterReads = new Set<unknown>(epochsOf(events).flatMap(({ starter_read }) => starter_read ?? []));
  const reports = new Map(lastReports(events).map((report) => [report.index, report.data.reading]));
  const solveOf = new Map(
    eventsOf(events, "referee.finding").map(({ event: { data } }) => [data.reader, data.solve] as const),
  );
  const readers = new Set<unknown>();
  return events.flatMap(({ kind, data }, index) => {
    const row = (...parts: unknown[]) => [[index, kind, ...parts].map(String).join(" ")];
    if (SEED_SESSION_STARTS.has(kind) || kind === "build.finished") return row(data.session);
    if (kind === "build.checkpoint") return row(data.session, data.harness);
    if (kind === "harness.promoted") return row(data.harness);
    if (kind === "harness.reverted") return row("reverted", data.harness);
    if (kind === "comparison.started") {
      return row(data.session, ...(starterReads.has(data.session) ? ["starter read"] : []));
    }
    if (reports.has(index)) return row(data.session, reports.get(index));
    if (kind !== "referee.turn" || readers.has(data.reader)) return [];
    readers.add(data.reader);
    return row("solve", solveOf.get(data.reader) ?? "with no finding");
  });
}

export function codeLine(tree: string, folder: string): string {
  const here = hostOf(tree);
  const ran = lastHost(readCompact(join(folder, LOG_FILE), TRACE_KINDS));
  if (here === undefined) return `code: ${tree} holds no host code to read`;
  if (ran === undefined) return `code: ${here.slice(0, 8)} here; the seed records no condition by its cut`;
  return `code: ${here.slice(0, 8)} here, ${ran === here ? "the code" : `not the ${ran.slice(0, 8)}`} its source ran at the cut`;
}

export function seedCampaign(from: string, to: string, cut: SeedCut) {
  if (existsSync(to)) throw new Error(`${to} is there already: a seed takes a name of its own`);
  const lines = seedLinesOf(from);
  const kept = prefixLineCount(lines, cut);
  mkdirSync(to, { recursive: true });
  try {
    writeFileSync(
      join(to, LOG_FILE),
      lines
        .slice(0, kept)
        .map((line) => `${line}\n`)
        .join(""),
    );
    const copy = (part: string) => {
      if (existsSync(join(from, part))) {
        copyTree(join(from, part), join(to, part));
      }
    };
    for (const part of ["exams", "states"]) copy(part);
    const events = readCompact(join(to, LOG_FILE), TRACE_KINDS);
    const last = eventsOf(events, ["exam.finished", "draft.finished"]).at(-1)?.event.data.session;
    const restored =
      isString(last) && restoreHome(join(from, EXAMINER_HOMES), last, join(to, "examiner-home"));
    if (
      !restored &&
      !lines.slice(kept).some((line) => SEED_HOME_ENDS.has(asRecord(capturedJsonParse(line))?.kind))
    ) {
      copy("examiner-home");
    }
    const origin = { from: resolve(from), events: kept, of: lines.length, before: cut.before ?? null };
    writeFileSync(join(to, SEED_FILE), `${capturedJsonStringify(origin, null, 2)}\n`);
    return { ...origin, sets: taskSets(events) };
  } catch (error) {
    rmSync(to, { recursive: true, force: true });
    throw error;
  }
}

export function snapshotCampaign(from: string, to: string) {
  const [source, target] = [resolve(from), resolve(to)];
  if (containsPath(source, target) || containsPath(target, source)) {
    throw new Error(`${to} holds the campaign ${from} or lies inside it: snapshot it elsewhere`);
  }
  rmSync(target, { recursive: true, force: true });
  const made = seedCampaign(from, to, {});
  for (const { session } of receipts(join(from, LOG_FILE))) {
    cpSync(join(from, `launch-${session}.json`), join(to, `launch-${session}.json`));
  }
  return made;
}

export async function seed(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      from: { type: "string" },
      name: { type: "string" },
      before: { type: "string" },
      events: { type: "string" },
      "as-ran": { type: "boolean", default: false },
      points: { type: "boolean", default: false },
    },
  });
  const { from, name, before, events, points } = values;
  if (from === undefined) throw new Misused();
  const sourceOf = async (depth: "record" | "whole") =>
    existsSync(from) ? from : dirname(await logAcross(from, depth));
  if (points) {
    console.log(seedPointsOf(logEvents(join(await sourceOf("record"), LOG_FILE))).join("\n"));
    return;
  }
  if (name === undefined) throw new Misused();
  const source = await sourceOf("whole");
  const repo = resolve(import.meta.dir, "..", "..");
  const tree = values["as-ran"] ? treeAsRan(source, { before, events }, repo) : repo;
  const { sets, ...made } = seedCampaign(source, join(tree, CAMPAIGNS, name), { before, events });
  console.log(
    `seeded ${name} from ${made.from}: ${String(made.events)} of ${String(made.of)} events${made.before === null ? "" : `, cut before session ${made.before}`}`,
  );
  console.log(
    `  ${String(sets.held.length)} held out, ${String(sets.released.length)} released for practice`,
  );
  if (tree !== repo) console.log(`  in ${tree}, which holds the code the run ran at the cut`);
  console.log(`  scripted  bun run runs rehearse ... --name ${name} --session <id>`);
  console.log(
    `  live      bun tools/campaign/harness-builder.ts ... --name ${name}, or a move's own command`,
  );
}
