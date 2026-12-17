import { backends } from "#src/agent/backends/models.ts";
import { needsStarterCheck } from "#src/campaign/climb.ts";
import { nextAction, supplyRun } from "#src/campaign/scheduler.ts";
import { sessionEnded } from "#src/campaign/state.ts";
import { decidedLine, type ScheduledAction } from "#src/campaign/move.ts";
import { AGENT_ROLES, type Opening, openingOf } from "#src/campaign/opening.ts";
import { boundedPause, pendingSignals } from "#src/campaign/signal.ts";
import { keepCutNotes, keepPractised } from "#src/builder/session.ts";
import { draftOf } from "#src/examiner/draft.ts";
import { unadmitted } from "#src/kernel/acceptance.ts";
import { append, type LogEvent, read } from "#src/kernel/log.ts";
import { endedData, endedOf, poolOf } from "#src/kernel/reports.ts";
import { solverLast } from "#src/kernel/solves.ts";
import { cutSessions } from "#src/kernel/trace.ts";
import { comparisonFloor, isUnderpoweredPool, sizeLines } from "#src/kernel/size.ts";
import { existsSync, mkdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { hold, release } from "#src/meta/holder.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, asString, isString, type JsonObject } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { dirname, join } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { asError, errorMessage } from "#src/meta/runtime-values.ts";
import { tavilySearchTools } from "#src/tools/web-search.ts";
import { waitOut } from "#src/solver/run.ts";
import { runAccept } from "../eval/accept.ts";
import { runExamine } from "../eval/examine.ts";
import { runDraft } from "../eval/draft.ts";
import {
  activePauseSince,
  hostPython,
  lastLaunch,
  launchIndexOf,
  nextRun,
  writeReceipt,
} from "../runs/receipt.ts";
import { standing } from "../runs/registry.ts";
import {
  type AskedSetting,
  campaignLog,
  firstRecord,
  keepSetting,
  LIMITS,
  modelNamed,
  openCampaign,
  packNamed,
  recordedSetting,
  REPO,
  settingAsked,
  sweepOptions,
  treeFault,
} from "./campaign.ts";
import { type CampaignContext, campaignTools, releasePendingPractice } from "./campaign-actions.ts";
import {
  awaitsOperator,
  checkAblationPause,
  comparisonOf,
  examinerRun,
  flagsHelp,
  flagsOf,
  HOST,
  moved,
  nextId,
  opened,
  prepared,
  promoteMade,
  gated as queued,
  revertMade,
  sharedOf,
  turnOf,
  waitCrashed,
  waitPaused,
} from "./campaign-terms.ts";
import type { Seats, Turn, Values } from "./campaign-terms.ts";
import { runClose } from "./close.ts";
import { type Campaign, runCheckpoint, runSession, SESSION_OPTIONS, solved } from "./round.ts";

const ENDED = "campaign.ended";

type Made = Extract<
  ScheduledAction,
  { move: "draft" | "accept" | "prepare" | "examine" | "compare" | "promote" | "revert" }
>;

async function goesOn(log: string, from: number, error: Error, host: Seats["host"]): Promise<boolean> {
  if (await waitOut(log, error, host?.sleep)) return true;
  const crashed = read(log)
    .slice(from)
    .some((event) => sessionEnded(event) && event.data.ended === "crashed");
  if (crashed) await waitCrashed(log, host);
  return crashed;
}

async function make(
  decided: Made,
  turn: Turn,
  name: string,
  log: string,
  setting: AskedSetting,
): Promise<void> {
  const { events, opening, values, seats } = turn;
  const begin = (named: JsonObject) => moved(log, decided, named);
  const open = () =>
    turn.campaign === null
      ? openCampaign({ ...packNamed(values), ...setting.named })
      : Promise.resolve(turn.campaign);
  if (decided.move === "accept") {
    begin(keyIfDefined("admitted", turn.plan.admits.length > 0 ? [...turn.plan.admits] : undefined));
    await runAccept(await open(), {
      admit: turn.plan.admits,
      authored: !opening.attended,
      judge: opening.judged,
      freeze: !opening.attended,
    });
    return;
  }
  if (decided.move === "prepare") {
    begin({});
    await prepared(turn, values.practice === undefined ? undefined : Number(values.practice));
    return;
  }
  if (decided.move === "promote") {
    await promoteMade(log, decided);
    return;
  }
  if (decided.move === "revert") {
    revertMade(log, decided);
    return;
  }
  if (decided.move === "examine") {
    const id = nextId(events, "x");
    const { examiner, tasks } = examinerRun(turn, id, "write");
    begin({ session: id, ...keyIfDefined("answers", decided.answers?.slice()) });
    await runExamine({ campaign: await open(), setting, id, examiner, tasks, session: seats.examine });
    return;
  }
  if (decided.move === "draft") {
    if (seats.seated !== solved && seats.draft === undefined) {
      throw new Error(`a rehearsal seats no Examiner, and the campaign needs one: ${decided.why}`);
    }
    const session = nextId(events, "d");
    const run = examinerRun(turn, session, "draft");
    begin({ session });
    await runDraft({
      name,
      id: session,
      examiner: run.examiner,
      setting,
      session: seats.draft,
      audit: seats.audit,
    });
    return;
  }
  const built = comparisonOf(decided, turn);
  begin(built.moved);
  await runCheckpoint({ ...built, campaign: await open(), setting, seated: turn.held });
}

function examLines(
  events: readonly LogEvent[],
  name: string,
  values: Values,
  ending: string,
  faults: "printed" | "unprinted",
): string[] {
  if (ending !== "exam") return [];
  const nameFlag = `--name ${name}`;
  const faulted = events.findLast(({ kind }) => kind === "checker.read")?.data.faults;
  const found = Array.isArray(faulted) ? faulted.filter(isString) : [];
  const authored = unadmitted(events, undefined, "author");
  const judged = unadmitted(events, undefined, "judge");
  return [
    ...(faults === "printed" ? [] : found.map((fault) => `fault: ${fault}`)),
    ...(authored.length === 0
      ? []
      : [
          `to admit the checks their author's own computation decides, which is the operator's word for each: bun tools/campaign/harness-builder.ts ${nameFlag} --admit ${authored.join(",")}`,
        ]),
    ...(judged.length === 0
      ? []
      : [
          values.hitl === true
            ? `to admit the judged rubric items (${judged.join(", ")}) under --hitl, freeze via accept.ts: bun tools/eval/accept.ts ${nameFlag} --admit-judge --freeze (or resume with --no-hitl and a first-party --reviewer)`
            : `to admit the judged rubric items (${judged.join(", ")}), resume with a first-party --reviewer: bun tools/campaign/harness-builder.ts ${nameFlag} --reviewer <first-party-model>`,
        ]),
  ];
}

export async function endCut(log: string): Promise<void> {
  const events = read(log);
  const builder = events.find(({ kind }) => kind === "build.started")?.data;
  for (const { of, session, ...spent } of cutSessions(events)) {
    if (of === "build") {
      if (builder?.durable === true && builder.session === session) continue;
      keepCutNotes(log, session);
      await keepPractised(log, session, join(dirname(log), "states"));
    }
    append(log, `${of}.finished`, { session, ended: "killed", crash: null, ...spent });
  }
}

async function closeOut(
  log: string,
  name: string,
  values: Values,
  campaign: Campaign | null,
  decided: Extract<ScheduledAction, { move: "end" }>,
): Promise<void> {
  const events = read(log);
  if (decided.answers !== undefined || endedOf(events)?.ending !== decided.ending) {
    append(
      log,
      ENDED,
      endedData(events, {
        ending: decided.ending,
        why: decided.why,
        ...keyIfDefined("answers", decided.answers),
      }),
    );
  }
  if (values.handover !== undefined && campaign !== null) {
    await runClose({ campaign, name, to: values.handover });
  }
}

async function converse(
  context: CampaignContext,
  named: Exclude<ScheduledAction, { move: "end" }>,
): Promise<Extract<ScheduledAction, { move: "end" }> | null> {
  const { log, values, seats } = context;
  const turn = turnOf(context);
  const { cap, reviewer, pastStop } = sharedOf(turn);
  const session = "b-1";
  await releasePendingPractice(context, "a Builder conversation opens");
  moved(
    log,
    {
      move: "build",
      code: "led",
      why: `the Builder's campaign conversation, where the table named ${named.move}`,
    },
    { session },
  );
  try {
    const startExaminer =
      named.move === "examine" ||
      (named.move === "build" &&
        (seats.seated === solved || seats.examine !== undefined) &&
        isUnderpoweredPool(poolOf(turn.events).frontier.length, turn.plan.wanted.target) &&
        supplyRun(turn.events, turn.plan) < turn.plan.patience);
    await runSession({
      campaign: context.campaign,
      setting: context.setting ?? settingAsked(values, recordedSetting(turn.events)),
      cap,
      session,
      builder: turn.opening.seats.builder,
      reviewer,
      minutes: Number(values.minutes ?? SESSION_OPTIONS.minutes.default),
      turns: Number(values.turns ?? SESSION_OPTIONS.turns.default),
      practiceSolves: Number(SESSION_OPTIONS["practice-solves"].default),
      pastStop,
      seated: context.held,
      campaignTools: campaignTools(context, startExaminer ? "starts-examiner" : "starts-nothing"),
    });
  } catch (error) {
    const failed = read(log).findLast(
      ({ kind, data }) => (kind === "build.started" || kind === "build.finished") && data.session === session,
    );
    if ((failed?.data.ended === "crashed" || failed?.data.durable === true) && context.failed === null) {
      const why = `Builder ${session} crashed: ${asString(failed.data.crash) ?? errorMessage(error)}`;
      return { move: "end", ending: "environment", code: "failed", why };
    }
    if (
      failed === undefined &&
      context.failed === null &&
      (await waitOut(log, asError(error), seats.host?.sleep))
    ) {
      return null;
    }
    append(log, ENDED, { ending: "environment", why: errorMessage(error), move: "build" });
    throw error;
  }
  if (context.failed !== null) {
    const { move, why } = context.failed;
    append(log, ENDED, { ending: "environment", why, move });
    return { move: "end", ending: "environment", code: "failed", why };
  }
  return null;
}

function builderEnding(events: readonly LogEvent[]): Extract<ScheduledAction, { move: "end" }> | undefined {
  const last = events.findLast(({ kind }) => kind === "build.started" || kind === "build.finished");
  if (last === undefined || (last.kind === "build.started" && last.data.durable === true)) return;
  const { ended } = last.data;
  if (ended === "crashed" || ended === "killed" || last.kind === "build.started") {
    return {
      move: "end",
      ending: "environment",
      code: "failed",
      why: "The Builder conversation was interrupted and cannot be reopened.",
    };
  }
  return {
    move: "end",
    ending: "finished",
    code: "finished",
    why:
      ended === "turns" || ended === "wall"
        ? `The Builder reached its ${ended === "turns" ? "turn" : "time"} limit`
        : "The campaign's Builder conversation has ended.",
  };
}

function settingOf(log: string, given: Values): AskedSetting {
  const events = read(log);
  const recorded = recordedSetting(events);
  const solver = recorded === null ? openingOf(events)?.solver : undefined;
  const asked = settingAsked(
    {
      solver: given.solver ?? solver?.model,
      "solver-effort": given["solver-effort"] ?? solver?.effort,
      "solver-window": given["solver-window"],
      "solve-minutes": given["solve-minutes"],
      "solve-model-turns": given["solve-model-turns"],
      target: given.target,
      solves: given.solves,
    },
    recorded,
  );
  const unrecorded = firstRecord(asked, asked.named, solverLast(events));
  if (unrecorded !== undefined) throw new Error(unrecorded);
  return asked;
}

async function served(opening: Opening, paid: "paid" | "scripted", named?: string): Promise<void> {
  if (paid === "scripted") return;
  const models = backends(sweepOptions());
  const roles = [
    ...AGENT_ROLES.map((name) => [name, opening.seats[name]?.model] as const),
    ["solver", named ?? opening.solver?.model] as const,
  ];
  for (const [role, model] of roles) {
    if (model !== undefined && (await models.getAuth(modelNamed(model))) === undefined) {
      throw new Error(
        `the ${role}'s ${model}: its provider holds no credential in this environment, so every call would end a provider non-result; set its key in the process environment, or in a file named with bun --env-file=<file>, since Bun loads none by itself here`,
      );
    }
  }
  if (opening.externalWebSearch === true) {
    for (const model of [
      opening.seats.builder?.model,
      opening.seats.examiner?.model,
      named ?? opening.solver?.model,
    ]) {
      if (model !== undefined) tavilySearchTools(modelNamed(model).provider, true);
    }
  }
}

async function runMade(
  decided: Made,
  turn: Turn,
  ctx: { readonly name: string; readonly log: string; readonly from: number; readonly setting: AskedSetting },
): Promise<Made["move"] | null> {
  const { name, log, from, setting } = ctx;
  try {
    await make(decided, turn, name, log, setting);
    if (read(log).length <= from + 1) {
      throw new Error(`the move changed nothing in ${log}: made again it would change nothing again`);
    }
  } catch (error) {
    if (await goesOn(log, from, asError(error), turn.seats.host)) return null;
    if (read(log).length > from) {
      append(log, ENDED, { ending: "environment", why: errorMessage(error), move: decided.move });
    }
    throw error;
  }
  await waitCrashed(log, turn.seats.host);
  return decided.move;
}

function keepReceipt(log: string, args: readonly string[]): void {
  mkdirSync(dirname(log), { recursive: true });
  writeReceipt(log, nextRun(log), {
    at: new Date().toISOString(),
    pid: runtimeProcess.pid,
    flags: [...args],
    envFile: null,
    ...standing(REPO),
    load: HOST.load(),
    cores: HOST.cores,
    bun: runtimeProcess.versions.bun,
    ...keyIfDefined("login", runtimeProcess.env.ANA_LOGIN),
    python: hostPython(),
  });
}

function checkLaunch(given: Values, paid: "paid" | "scripted"): { name: string; most: number } {
  const manifest = join(REPO, "package.json");
  const record = asRecord(capturedJsonParse(readFileSync(manifest, "utf8")));
  const pins = { packageManager: record?.packageManager, "engines.bun": asRecord(record?.engines)?.bun };
  if (pins.packageManager !== `bun@${Bun.version}` || pins["engines.bun"] !== Bun.version) {
    throw new Error(`${manifest}: ${capturedJsonStringify(pins)} must pin the executing Bun ${Bun.version}`);
  }
  const refusedTree = paid === "paid" ? treeFault(REPO) : null;
  if (refusedTree !== null) {
    if (given["dry-run"]) console.error(`a real run here is refused: ${refusedTree}`);
    else throw new Error(refusedTree);
  }
  const { name } = given;
  if (name === undefined) throw new Error("name --name, the campaign");
  const most = given.moves === undefined ? Number.POSITIVE_INFINITY : Number(given.moves);
  if (Number.isNaN(most) || most < 0) {
    throw new Error(`--moves ${String(given.moves)}: the moves to make are a number`);
  }
  return { name, most };
}

async function runLockedCampaign(
  log: string,
  name: string,
  dryRun: boolean,
  run: (lockNow: () => void) => Promise<ScheduledAction>,
): Promise<ScheduledAction> {
  const lock = join(dirname(log), "campaign.lock");
  let locked = false;
  const acquire = (): void => {
    if (dryRun || locked) return;
    mkdirSync(dirname(lock), { recursive: true });
    if (!hold(lock)) {
      throw new Error(`campaign ${name} is already held by another live harness-builder process`);
    }
    locked = true;
  };
  if (existsSync(dirname(log))) acquire();
  try {
    return await run(acquire);
  } finally {
    if (locked) release(lock);
  }
}

const DEFAULT_SEATS: Seats = { seated: solved };

function launchSupersededAction(name: string, log: string): ScheduledAction | null {
  const expectedLaunch = runtimeProcess.env.ANA_EXPECTED_LAUNCH;
  if (expectedLaunch === undefined) return null;
  const currentLaunch = lastLaunch(log)?.at ?? "";
  const currentEvents = existsSync(log) ? read(log) : [];
  const launched = launchIndexOf(log, currentEvents);
  if (
    currentLaunch === expectedLaunch &&
    activePauseSince(currentEvents, launched, Date.now(), runtimeProcess.env.ANA_AFTER_MOVE === "1") === null
  ) {
    return null;
  }
  const why = "launch superseded by newer run or active pause";
  console.log(`${name}: ${why}; leaving stopped`);
  return { move: "end", ending: "stop", why, code: "superseded" };
}

function needsBuilder(requested: ScheduledAction, events: readonly LogEvent[]): boolean {
  return (
    requested.move === "build" ||
    (requested.move === "examine" && requested.answers === undefined && !needsStarterCheck(events))
  );
}

function checkSize({ target, level }: Turn["plan"]["wanted"], paid: "paid" | "scripted"): void {
  const size = sizeLines(target, level);
  for (const line of size) console.log(line);
  const floor = comparisonFloor(level);
  if (paid === "paid" && target < floor) {
    throw new Error(`${size[0] ?? ""}: name a --target of at least ${String(floor)}`);
  }
}

export async function harnessBuilder(
  args: readonly string[],
  seats: Seats = DEFAULT_SEATS,
): Promise<ScheduledAction> {
  const given = flagsOf(args);
  const paid = seats.seated === solved ? "paid" : "scripted";
  const { name, most } = checkLaunch(given, paid);
  const log = campaignLog(name);
  return await runLockedCampaign(log, name, given["dry-run"], async (lockNow) => {
    let campaign: Campaign | null = null;
    settingOf(log, given);
    const preview = opened(log, { ...given, "dry-run": true }, paid);
    lockNow();
    const superseded = given["dry-run"] ? null : launchSupersededAction(name, log);
    if (superseded !== null) return superseded;
    const setting = settingOf(log, given);
    await served(preview, paid, given.solver);
    let opening = opened(log, given, paid);
    const began = read(log).length;
    if (paid === "paid" && !given["dry-run"]) keepReceipt(log, args);
    if (!given["dry-run"]) await endCut(log);
    const values: Values = { ...given, ...opening.terms };
    const held = queued({ ...seats, loaded: values.loaded }, log, began);
    let last: ScheduledAction["move"] | null = null;
    for (let made = 0; ; ) {
      let events = read(log);
      const totals = pendingSignals(events).filter(({ kind }) => kind === "budget");
      if (totals.length > 0) {
        opening = opened(log, values, paid, totals);
        events = read(log);
      }
      campaign ??=
        draftOf(events) === null ? null : await openCampaign({ ...packNamed(values), ...setting.named });
      const shared = { log, values, opening, seats, held };
      const turn = turnOf({ ...shared, campaign });
      const { plan } = turn;
      if (made === 0) {
        checkSize(plan.wanted, paid);
        if (!values["dry-run"]) keepSetting(log, setting);
      }
      const from = read(log).length;
      const requested = nextAction(events, plan);
      const active = made < most && !values["dry-run"];
      if (active && !["end", "promote", "revert"].includes(requested.move)) {
        if (
          !(requested.move === "compare" && requested.id !== undefined) &&
          checkAblationPause(log, values) !== null
        ) {
          return requested;
        }
        const waited = await waitPaused(log, began, campaign?.limits.wallSeconds ?? LIMITS.wallSeconds, {
          host: seats.host,
        });
        if (boundedPause(waited ? read(log) : events, began)) return requested;
        if (waited) continue;
      }
      if (!active && boundedPause(events, began)) return requested;
      const completed = builderEnding(events);
      const decided = completed && needsBuilder(requested, events) ? completed : requested;
      console.log(`\n${active ? `move ${String(made + 1)}` : "next"} · ${decidedLine(decided)}`);
      if (decided.move === "end") {
        const faults = last === "accept" ? "printed" : "unprinted";
        for (const line of examLines(events, name, values, decided.ending, faults)) console.log(line);
        if (!values["dry-run"]) await closeOut(log, name, values, campaign, decided);
        return decided;
      }
      if (!active) return decided;
      if (decided.move === "build" || (decided.move === "examine" && !completed)) {
        campaign ??= await openCampaign({ ...packNamed(values), ...setting.named });
        const context: CampaignContext = {
          ...shared,
          campaign,
          setting,
          paid,
          maxMoves: most,
          used: made,
          failed: null,
          began,
        };
        const left = await converse(context, decided);
        [made, { opening }] = [context.used, context];
        if (left === null) continue;
        console.log(`\nnext · ${decidedLine(left)}`);
        await closeOut(log, name, values, campaign, left);
        return left;
      }
      if (decided.move === "promote" && opening.attended) {
        console.log(awaitsOperator(name, decided.harness));
        return decided;
      }
      if (decided.move === "examine" && seats.seated !== solved && seats.examine === undefined)
        return decided;
      last = await runMade(decided, turn, { name, log, from, setting });
      if (decided.move === "draft") campaign = null;
      made += 1;
    }
  });
}

if (import.meta.main) {
  if (Bun.argv.includes("--help")) {
    console.log(`bun tools/campaign/harness-builder.ts --name <name> ...\n${flagsHelp()}`);
  } else {
    await harnessBuilder(Bun.argv.slice(2));
  }
}
