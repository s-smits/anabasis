/**
 * Start, continue, pause, and stop campaigns and release sandboxes.
 *
 *   bun --env-file=<file> run runs launch <name> [--login N] [--yes]
 *     -- <the campaign command's flags but --name>
 *   bun --env-file=<file> run runs continue <name> [--at <commit>] [--login N] [--budget N]
 *     [--after <word>[|<word>...]] [--yes] [-- <flags>]
 *   bun run runs pause <name> [--after <word>[|<word>...]] [--eval] [--yes]
 *   bun run runs stop <name> ... [--yes]
 */
import { keepCutNotes, sessionDirs, spent } from "#src/builder/session.ts";
import { EXAMINE } from "#src/campaign/admission.ts";
import { starterOwed } from "#src/campaign/climb.ts";
import {
  PAUSE,
  pauseCountOf,
  pauseKindsOf,
  pausePointReached,
  pauseSince,
  pauseWaitMs,
  unpromotedStep,
} from "#src/campaign/signal.ts";
import { examinerDirs } from "#src/examiner/shell.ts";
import { append, type LogEvent } from "#src/kernel/log.ts";
import { endedData, endingOf } from "#src/kernel/reports.ts";
import { examinerSessions } from "#src/kernel/solves.ts";
import { unfinished } from "#src/kernel/trace.ts";
import { existsSync, mkdirSync, openSync, statSync } from "#src/meta/filesystem.ts";
import { isString } from "#src/meta/json-shape.ts";
import { keysIf } from "#src/meta/optional-key.ts";
import { dirname, join } from "#src/meta/path.ts";
import { capturedExecPath, capturedSpawn, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import {
  decodeOutput,
  processGroupExists,
  runSync,
  runTextSyncOrThrow,
  terminateAndReapProcessGroupId,
} from "#src/meta/subprocess.ts";
import { releaseRoot } from "#src/sandbox/sandbox-root.ts";
import { type SolveDirs, solveDirs } from "#src/tools/command.ts";
import { LIMITS } from "../campaign/campaign.ts";
import { recordedSetting } from "../campaign/setting.ts";
import { installAt, publishedAt } from "./code.ts";
import { allowedLogins, type Env, NUMBERED, roomToStart, TOKEN, tokenOf } from "./logins.ts";
import { lastLaunch, launchRun } from "./receipt.ts";
import {
  BUILDER,
  campaignOf,
  DRAFT,
  everyRun,
  flagOf,
  isCampaign,
  keeperLogPath,
  keepers,
  KEEPING,
  logEvents,
  Misused,
  openComparisons,
  processes,
  type Run,
  runNamed,
  type Running,
  runsAs,
  standing,
  waiters,
  writers,
} from "./registry.ts";
import { seedCut } from "./seed.ts";
import { GOES_ON, launchedIn, payerOf, runState } from "./state.ts";

export const WAIT_HOURS = "0.25";
export type Started = "writing" | "running" | "gone";

const DROPPED = ["--name", "--budget"];
const LOOK_MS = 5000;
const STEP_MS = 1000;

export function family(table: string, pid: number): number[] {
  const started = new Map<number, number[]>();
  for (const row of table.trim().split("\n")) {
    const [child = 0, parent = 0] = row.trim().split(/\s+/).map(Number);
    started.set(parent, [...(started.get(parent) ?? []), child]);
  }
  const found = [pid];
  for (const next of found) found.push(...(started.get(next) ?? []));
  return found;
}

export function unreleasedSandboxes(run: Pick<Run, "path" | "seed">): (SolveDirs & { build?: string })[] {
  const events = logEvents(run.path).slice(run.seed === true ? seedCut(dirname(run.path)) : 0);
  const seats = unfinished(events).flatMap(({ of, id }) => {
    if (!isString(id)) return [];
    if (of === "solve") return [solveDirs(id)];
    return of === "build" ? [{ ...sessionDirs(run.path, id), build: id }] : [];
  });
  return [
    ...seats,
    ...[...examinerSessions(events)].filter(isString).map((id) => examinerDirs(run.path, id)),
  ];
}

function afterStop(run: Run, ran: readonly string[]): string {
  if (runsAs(ran, [EXAMINE, DRAFT])) {
    return "An Examiner session's id names one session: the next takes another --session";
  }
  if (runsAs(ran, [BUILDER])) {
    return "A campaign goes on from its log under the same name, and the session it was inside has spent its id";
  }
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
): Promise<{ readonly count: number; readonly controller: boolean }> {
  const table = runTextSyncOrThrow(["ps", "-axo", "pid=,ppid="]);
  const found = writers(run, running);
  let controller = false;
  for (const { pid, args } of found) {
    const pids = family(table, pid);
    console.log(
      `${run.name} in ${run.tree}: pid ${String(pid)} and the ${String(pids.length - 1)} it started`,
    );
    if (!yes) continue;
    const left = await stopProcessTree(pid, table);
    if (left > 0) console.log(`  ⚠ ${String(left)} of them would not end`);
    console.log(`  stopped. ${afterStop(run, args)}`);
    controller ||= runsAs(args, [BUILDER]);
  }
  return { count: found.length, controller };
}

export function recordStop(run: Run): boolean {
  const events = logEvents(run.path);
  if (
    events.length === 0 ||
    endingOf(events) !== null ||
    pauseSince(events, launchedIn(run, events)) !== undefined
  ) {
    return false;
  }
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
  for (const { root, build } of left) {
    try {
      if (build !== undefined) keepCutNotes(run.path, build);
      await releaseRoot(root);
    } catch (error) {
      kept++;
      console.log(`  ⚠ ${errorMessage(error)}`);
    }
  }
  console.log(kept === 0 ? "  released" : `  released but ${String(kept)}`);
  return left.length;
}

export async function stop(args: readonly string[], { record = false } = {}): Promise<void> {
  const { values, positionals: names } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { yes: { type: "boolean", default: false } },
  });
  if (names.length === 0) throw new Misused();
  const named = names.map((name) => runNamed(name));
  const running = processes();
  let acted = 0;
  for (const run of named) {
    for (const pid of keepers(run.name, running)) {
      acted += 1;
      if (values.yes) {
        await terminateAndReapProcessGroupId(pid);
        console.log(`  its keeper, pid ${String(pid)}, ended`);
      } else {
        console.log(`${run.name} in ${run.tree}: keeper pid ${String(pid)}`);
      }
    }
  }
  const stoppedControllers = new Set<string>();
  for (const run of named) {
    const ended = await endWriters(run, running, values.yes);
    acted += ended.count;
    if (record && values.yes && ended.controller) stoppedControllers.add(run.name);
  }
  if (acted === 0) console.log("none of these is running");
  const left = processes();
  for (const run of named) {
    if (stoppedControllers.has(run.name) && writers(run, left).length === 0 && recordStop(run)) {
      console.log(`  ${run.name}: recorded campaign.ended (stop)`);
    }
    acted += await release(run, left, values.yes ? "release" : "describe");
  }
  if (acted > 0 && !values.yes) console.log("nothing is ended or released without --yes");
}

export function rerun(flags: readonly string[], budget: string | undefined): string[] {
  const kept = flags.filter(
    (flag, at) =>
      !DROPPED.includes(flags[at - 1] ?? "") &&
      !DROPPED.some((dropped) => flag === dropped || flag.startsWith(`${dropped}=`)),
  );
  return budget === undefined ? kept : [...kept, "--budget", budget];
}

export function loginEnv(env: Env, login: string | undefined) {
  const kept = Object.fromEntries(Object.entries(env).filter(([key]) => !NUMBERED.test(key)));
  if (login === undefined) return kept;
  const token = tokenOf(env, login);
  if (token === undefined) {
    throw new Error(
      `${TOKEN}${login} is not set: run the verb under bun --env-file=<the file that holds it>`,
    );
  }
  return { ...kept, [TOKEN]: token, ANA_LOGIN: login };
}

export function heldBy(events: readonly LogEvent[], after: string, base: number): string[] {
  const kinds = pauseKindsOf(after);
  const open = new Set(unfinished(events).map(({ of }) => of));
  const held = (holds: boolean, what: string) => (holds ? [what] : []);
  const more = held(
    pauseCountOf(events, kinds) <= base,
    `one more ${kinds.join(" or ")}, past ${String(base)}`,
  );
  if (after === "next") return [...more, ...held(open.has("solve"), "its open solves")];
  const pendingStep = after === "reported" && unpromotedStep(events);
  const unread = after === "reported" && starterOwed(events);
  const led = events.slice(events.findLastIndex(({ kind }) => kind === "build.started"));
  return [
    ...more,
    ...held(pendingStep, "the promotion of a reported step"),
    ...held(unread, "a starter comparison that tallies a task under the newest promotion"),
    ...held(open.has("exam") || open.has("draft"), "the open Examiner session or draft"),
    ...held(openComparisons(events).length > 0, "the open comparison"),
    ...held(!unfinished(led).every(({ of }) => of === "build"), "the open solve or Referee reading"),
  ];
}

async function pauseAt(run: Run, after: string, by: string, ready?: () => Promise<boolean>): Promise<void> {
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
      : `${run.name}: waiting for ${kinds.join(", ")} past ${String(base)}, with nothing but the Builder's conversation open${after === "reported" ? " and no promotion left unread against the starter" : ""}`,
  );
  const preArm = after === "next" || ready === undefined;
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
    const late = after === "next" && Date.now() > patience;
    const rests = () => heldBy(logEvents(run.path), after, base).length === 0;
    if (late || (grown !== size && rests())) {
      if (after === "next") return stop([run.name, "--yes"]);
      if (ready !== undefined && !(await ready())) return;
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
  await roomToStart(payerOf(login, flags), "here", run.name, stands);
  return { commit, target };
}

export async function checkStart(
  run: Run,
  flags: readonly string[],
  { login, at }: { login: string | undefined; at?: string | undefined },
): Promise<void> {
  const { commit, target } = await startable(run, flags, {
    login,
    at,
    stands: "nothing was stopped or started",
  });
  if (target === commit) dryRun(run, flags, loginEnv(runtimeProcess.env, login), commit);
}

export async function start(
  run: Run,
  flags: readonly string[],
  login: string | undefined,
  at: string | undefined,
): Promise<Started> {
  const env = loginEnv(runtimeProcess.env, login);
  if (writers(run, processes()).length > 0) return "writing";
  const kept = keepers(run.name).length > 0 ? "and its keeper goes on" : "and has no keeper";
  const stands = `${run.name} is not running ${kept}; nothing was started`;
  const { commit, target } = await startable(run, flags, { login, at, stands });
  const open = target === commit ? [] : openComparisons(logEvents(run.path));
  if (open.length > 0) {
    throw new Error(
      `comparison ${open.join(", ")} began and has not reported: it goes on at ${commit.slice(0, 9)}`,
    );
  }
  installAt(run.tree, target);
  const command = dryRun(run, flags, env, target);
  mkdirSync(dirname(run.path), { recursive: true });
  const { pid, err } = launchRun(["nice", "-n", "19", ...command], run.path, { cwd: run.tree, env });
  await Bun.sleep(3000);
  const alive = processGroupExists(pid);
  console.log(
    `${run.name} in ${run.tree} at ${target.slice(0, 9)}: pid ${String(pid)}, ${alive ? "running" : "gone"}; ${err}`,
  );
  if (!alive) runtimeProcess.exitCode = 1;
  return alive ? "running" : "gone";
}

function dryRun(run: Run, flags: readonly string[], env: ReturnType<typeof loginEnv>, at: string) {
  const d2 = "tools/d2/harness-builder.ts";
  const script = existsSync(join(run.tree, BUILDER))
    ? BUILDER
    : existsSync(join(run.tree, d2))
      ? d2
      : BUILDER;
  const command = [capturedExecPath, script, "--name", run.name, ...flags];
  const dry = runSync([...command, "--dry-run"], { cwd: run.tree, env });
  console.log(decodeOutput(dry.stdout).trim().split("\n").slice(-4).join("\n"));
  if (dry.exitCode !== 0) {
    console.error(decodeOutput(dry.stderr).trimEnd());
    throw new Error(`the dry run at ${at.slice(0, 9)} refused: nothing was started`);
  }
  return command;
}

export function leaveKeeper(run: Run, logins: readonly string[] | undefined, waitHours: string): void {
  if (keepers(run.name).length > 0) return;
  const out = keeperLogPath(run);
  const child = capturedSpawn(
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
      detached: true,
      stdin: "ignore",
      stdout: openSync(out, "a"),
      stderr: openSync(out, "a"),
    },
  );
  child.unref();
  console.log(`${run.name}: kept by pid ${String(child.pid)}; ${out}`);
}

export function keepsItself(env: Env, login: string | undefined): boolean {
  return env.ANA_KEEP !== "off" && login !== undefined && allowedLogins(env).some((other) => other !== login);
}

async function launchRunKeeper(
  run: Run,
  flags: readonly string[],
  { login, at }: { login: string | undefined; at: string | undefined },
): Promise<void> {
  const started = await start(run, flags, login, at);
  if (started === "writing") throw new Error(`${run.name} is already being written in ${run.tree}`);
  if (started === "running" && keepsItself(runtimeProcess.env, login)) {
    leaveKeeper(run, undefined, WAIT_HOURS);
  }
}

export function lastRun(run: Run) {
  const kept = lastLaunch(run.path);
  if (kept === undefined) throw new Error(`no run of the campaign command beside ${run.path} kept its flags`);
  return kept;
}

export const said = (run: Run, what: string) =>
  console.log(`${run.name} in ${run.tree}: ${what}; nothing is done without --yes`);

export async function launch(args: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { login: { type: "string" }, yes: { type: "boolean", default: false } },
  });
  const [name, ...flags] = positionals;
  if (name === undefined || flags.some((flag) => flag === "--name" || flag.startsWith("--name="))) {
    throw new Misused();
  }
  const held = everyRun().find((run) => run.name.toLowerCase() === name.toLowerCase() && isCampaign(run));
  if (held !== undefined) {
    throw new Error(`${name} names a campaign in ${dirname(held.path)}: go on with it by runs continue`);
  }
  const run = campaignOf(runtimeProcess.cwd(), name);
  if (!values.yes) return said(run, `would start ${BUILDER} ${flags.join(" ")}`);
  await launchRunKeeper(run, flags, { login: values.login, at: undefined });
}

export async function continueRun(args: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      at: { type: "string" },
      login: { type: "string" },
      budget: { type: "string" },
      after: { type: "string" },
      yes: { type: "boolean", default: false },
    },
  });
  const [name, ...given] = positionals;
  if (name === undefined) throw new Misused();
  if (values.after !== undefined) pauseKindsOf(values.after);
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
      if (ending !== GOES_ON && events.length > armed) return `ended on ${ending} during the wait`;
      const asked = kept?.commit === (target ?? commit) && kept.login === login;
      return asked &&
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
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { after: { type: "string" }, yes: { type: "boolean", default: false } },
  });
  const [name] = positionals;
  if (name === undefined) throw new Misused();
  const after = values.after ?? "next";
  pauseKindsOf(after);
  const run = runNamed(name);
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
