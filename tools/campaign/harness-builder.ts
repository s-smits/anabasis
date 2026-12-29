import { backends } from "#src/agent/backends/models.ts";
import { CRASHES_IN_A_ROW, nextAction } from "#src/campaign/scheduler.ts";
import { decidedLine, type ScheduledAction } from "#src/campaign/admission.ts";
import {
  AGENT_ROLES,
  boundedPause,
  draftRecord,
  type Opening,
  openingOf,
  pendingSignals,
} from "#src/campaign/opening.ts";
import { keepPractised } from "#src/builder/session.ts";
import { unadmitted } from "#src/kernel/acceptance.ts";
import {
  append,
  CALL_KINDS,
  countLogLines,
  eventsOf,
  type LogEvent,
  readCompact,
  TRACE_KINDS,
} from "#src/kernel/log.ts";
import { endedData, endedOf, pendingDecision } from "#src/kernel/reports.ts";
import { isBareProviderLimit, nonRetryableProvider, windowEnded } from "#src/kernel/solve.ts";
import { cutSessions } from "#src/kernel/trace.ts";
import { comparisonFloor, sizeLines } from "#src/kernel/compare.ts";
import { existsSync, mkdirSync } from "#src/meta/filesystem.ts";
import { asString, asStrings, type JsonObject, keyIfDefined } from "#src/meta/json-shape.ts";
import { dirname, join } from "#src/meta/path.ts";
import { asError, errorMessage, runtimeProcess } from "#src/meta/process.ts";
import { loadSecretStdin } from "#src/meta/subprocess.ts";
import { tavilySearchTools } from "#src/tools/answer.ts";
import { rested } from "#src/solver/run.ts";
import { runAccept } from "../eval/accept.ts";
import { runExamine } from "../eval/examine.ts";
import { runDraft } from "../eval/draft.ts";
import {
  activePauseSince,
  hostPython,
  lastLaunch,
  launchOf,
  nextRun,
  writeReceipt,
} from "../runs/receipt.ts";
import { bunFault, standing } from "../runs/registry.ts";
import {
  type AskedSetting,
  campaignLog,
  keepSetting,
  LIMITS,
  modelNamed,
  openCampaign,
  packNamed,
  recordedSetting,
  REPO,
  runLockedCampaign,
  settingAsked,
  sweepOptions,
  treeFault,
} from "./campaign.ts";
import { type CampaignContext, campaignTools, releasePendingPractice } from "./campaign-actions.ts";
import {
  awaitsOperator,
  checkAblationPause,
  comparisonOf,
  crashedSeat,
  examinerRun,
  flagsHelp,
  flagsOf,
  HOST,
  isNetworkError,
  moved,
  nextId,
  opened,
  prepared,
  promoteMade,
  gated as queued,
  type Seats,
  sharedOf,
  type Turn,
  turnOf,
  type Values,
  waitCrashed,
  waitedFor,
  waitPaused,
} from "./campaign-terms.ts";
import { runClose } from "./close.ts";
import {
  type Campaign,
  readyNewTasks,
  runCheckpoint,
  runSession,
  SESSION_OPTIONS,
  solved,
  taskReviewOf,
  trialOf,
  tryingBeside,
} from "./round.ts";

const ENDED = "campaign.ended";

type Made = Extract<
  ScheduledAction,
  { move: "draft" | "accept" | "prepare" | "examine" | "compare" | "promote" }
>;

async function goesOn(log: string, from: number, error: Error, host: Seats["host"]): Promise<boolean> {
  const seat = crashedSeat(readCompact(log, null).slice(from));
  if (await waitedFor(log, error, host, seat)) return true;
  const crashed = Object.keys(seat).length > 0;
  if (crashed) await waitCrashed(log, host);
  return crashed;
}

interface Making {
  readonly name: string;
  readonly log: string;
  readonly from: number;
  readonly began: number;
  readonly setting: AskedSetting;
}

const atPause = ({ log, began }: Making) => boundedPause(readCompact(log, TRACE_KINDS), began);

async function make(decided: Made, turn: Turn, ctx: Making): Promise<void> {
  const { name, log, setting } = ctx;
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
  const pair = pendingDecision(events);
  let tries: ReturnType<typeof tryingBeside> | undefined;
  if (
    pair !== null &&
    (decided.move === "examine" || (decided.move === "compare" && decided.id === undefined))
  ) {
    const campaign = await open();
    const { reviewer } = sharedOf(turn);
    const held = turn.held(campaign, { builder: undefined, reference: pair.old });
    const tryTask = trialOf(campaign, held, reviewer);
    const reviewTasks = taskReviewOf(campaign, reviewer, held.practiceReviewer);
    if (await readyNewTasks(campaign, setting, { tryTask, reviewTasks })) return;
    tries = tryingBeside(campaign, setting, tryTask);
  }
  if (decided.move === "examine") {
    const id = nextId(events, "x");
    const { examiner, tasks } = examinerRun(turn, id, "write");
    begin({ session: id, ...keyIfDefined("answers", decided.answers?.slice()) });
    await runExamine({ campaign: await open(), setting, id, examiner, tasks, tries, session: seats.examine });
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
  if (atPause(ctx)) return;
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
  const faulted = eventsOf(events, "checker.read").at(-1)?.event.data.faults;
  const found = asStrings(faulted);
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
  const events = readCompact(log, null);
  const builder = eventsOf(events, "build.started")[0]?.event.data;
  for (const { of, session, ...spent } of cutSessions(events)) {
    if (of === "build") {
      if (builder?.durable === true && builder.session === session) continue;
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
  const events = readCompact(log, CALL_KINDS);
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

function reopenableTurn(
  events: readonly LogEvent[],
  session: string,
  began: number,
  thrown: string,
): { readonly error: string; readonly streak: number } | null {
  const turns = eventsOf(events, "build.turn").filter(({ event }) => event.data.session === session);
  const last = turns.at(-1);
  if (last === undefined || last.index < began) return null;
  const error = asString(last.event.data.error);
  const bareExhausted =
    error !== null &&
    isBareProviderLimit(error) &&
    events
      .slice(began)
      .some(
        ({ kind, data }) => kind === "campaign.waited" && data.for === "provider" && data.estimated === true,
      );
  if (
    last.event.data.stopReason !== "error" ||
    error === null ||
    error === "" ||
    error !== thrown ||
    bareExhausted ||
    nonRetryableProvider(error) ||
    windowEnded({ stopReason: "error", errorMessage: error })
  )
    return null;
  const cleared = events.findLastIndex(
    ({ kind, data }) => kind === ENDED || (kind === "campaign.waited" && data.for === "provider"),
  );
  const recent = turns.filter(({ index }) => index > cleared);
  const good = recent.findLastIndex(
    ({ event: { data } }) =>
      data.stopReason !== "error" && data.stopReason !== "aborted" && asString(data.error) === null,
  );
  const streak = recent.length - good - 1;
  return streak > 0 && streak < CRASHES_IN_A_ROW ? { error, streak } : null;
}

async function converse(
  context: CampaignContext,
  named: Exclude<ScheduledAction, { move: "end" }>,
): Promise<Extract<ScheduledAction, { move: "end" }> | null> {
  const { log, values, seats } = context;
  const turn = turnOf(context);
  const { cap, reviewer } = sharedOf(turn);
  const session = "b-1";
  const began = readCompact(log, CALL_KINDS).length;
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
    await runSession({
      campaign: context.campaign,
      setting: context.setting,
      cap,
      session,
      builder: turn.opening.seats.builder,
      reviewer,
      minutes: Number(values.minutes ?? SESSION_OPTIONS.minutes.default),
      turns: Number(values.turns ?? SESSION_OPTIONS.turns.default),
      practiceSolves: Number(SESSION_OPTIONS["practice-solves"].default),
      seated: context.held,
      campaignTools: campaignTools(context),
    });
  } catch (error) {
    const events = readCompact(log, CALL_KINDS);
    const failed = events.findLast(
      ({ kind, data }) => (kind === "build.started" || kind === "build.finished") && data.session === session,
    );
    if ((failed?.data.ended === "crashed" || failed?.data.durable === true) && context.failed === null) {
      const reopen =
        failed.data.durable === true ? reopenableTurn(events, session, began, errorMessage(error)) : null;
      if (reopen !== null) {
        const sleep = seats.host?.sleep ?? (seats.seated === solved ? undefined : async () => {});
        const host = seats.host === undefined ? { ...HOST, sleep } : { ...seats.host, sleep };
        if (await waitedFor(log, reopen.error, host, { build: session })) return null;
        if (!isBareProviderLimit(reopen.error) && !isNetworkError(reopen.error)) {
          await rested(reopen.error, reopen.streak - 1, undefined, sleep);
          return null;
        }
      }
      const why = `Builder ${session} crashed: ${asString(failed.data.crash) ?? errorMessage(error)}`;
      return failedBuilder(why);
    }
    if (
      failed === undefined &&
      context.failed === null &&
      (await waitedFor(log, asError(error), seats.host, { build: session }))
    ) {
      return null;
    }
    append(log, ENDED, { ending: "environment", why: errorMessage(error), move: "build" });
    throw error;
  }
  if (context.failed !== null) {
    const { move, why } = context.failed;
    append(log, ENDED, { ending: "environment", why, move });
    return failedBuilder(why);
  }
  return null;
}

function failedBuilder(why: string) {
  return { move: "end", ending: "environment", code: "failed", why } as const;
}

function builderEnding(events: readonly LogEvent[]) {
  const last = eventsOf(events, ["build.started", "build.finished"]).at(-1)?.event;
  if (last === undefined || (last.kind === "build.started" && last.data.durable === true)) return;
  const { ended } = last.data;
  if (ended === "crashed" || ended === "killed" || last.kind === "build.started")
    return failedBuilder("The Builder conversation was interrupted and cannot be reopened.");
  const why =
    ended === "turns" || ended === "wall"
      ? `The Builder reached its ${ended === "turns" ? "turn" : "time"} limit`
      : "The campaign's Builder conversation has ended.";
  return { move: "end", ending: "finished", code: "finished", why } as const;
}

function settingOf(log: string, given: Values): AskedSetting {
  const events = readCompact(log, CALL_KINDS);
  const recorded = recordedSetting(events);
  const solver = recorded === null ? openingOf(events)?.solver : undefined;
  return settingAsked(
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

async function runMade(decided: Made, turn: Turn, ctx: Making): Promise<Made["move"] | null> {
  const { log, from } = ctx;
  try {
    await make(decided, turn, ctx);
    const added = readCompact(log, null).slice(from);
    if (added.every(({ kind }) => kind === "campaign.move") && !atPause(ctx)) {
      throw new Error(`the move changed nothing in ${log}: made again it would change nothing again`);
    }
  } catch (error) {
    if (await goesOn(log, from, asError(error), turn.seats.host)) return null;
    if (countLogLines(log) > from) {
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
  const wrongBun = bunFault(REPO);
  if (wrongBun !== null) throw new Error(wrongBun);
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

const DEFAULT_SEATS: Seats = { seated: solved };

function launchSupersededAction(name: string, log: string): ScheduledAction | null {
  const expectedLaunch = runtimeProcess.env.ANA_EXPECTED_LAUNCH;
  if (expectedLaunch === undefined) return null;
  const currentLaunch = lastLaunch(log)?.at ?? "";
  const currentEvents = existsSync(log) ? readCompact(log, null) : [];
  const launched = launchOf(log, currentEvents).index;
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
    (requested.move === "examine" && requested.answers === undefined && pendingDecision(events) === null)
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
    const began = countLogLines(log);
    if (paid === "paid" && !given["dry-run"]) keepReceipt(log, args);
    if (!given["dry-run"]) await endCut(log);
    const values: Values = { ...given, ...opening.terms };
    const held = queued({ ...seats, loaded: values.loaded }, log, began);
    let last: ScheduledAction["move"] | null = null;
    for (let made = 0; ;) {
      let events = readCompact(log, CALL_KINDS);
      const totals = pendingSignals(events).filter(({ kind }) => kind === "budget");
      if (totals.length > 0) {
        opening = opened(log, values, paid, totals);
        events = readCompact(log, CALL_KINDS);
      }
      campaign ??=
        draftRecord(events) === null ? null : await openCampaign({ ...packNamed(values), ...setting.named });
      const shared = { log, values, opening, seats, held };
      const turn = turnOf({ ...shared, campaign });
      const { plan } = turn;
      if (made === 0) {
        checkSize(plan.wanted, paid);
        if (!values["dry-run"]) keepSetting(log, setting);
      }
      const from = countLogLines(log);
      const requested = nextAction(events, plan);
      const active = made < most && !values["dry-run"];
      const pausable = !active || !["end", "promote"].includes(requested.move);
      if (active && pausable) {
        if (!("id" in requested) && checkAblationPause(log, values) !== null) return requested;
        const wallSeconds = campaign?.limits.wallSeconds ?? LIMITS.wallSeconds;
        if (await waitPaused(log, began, wallSeconds, { host: seats.host })) continue;
      }
      if (pausable && boundedPause(events, began)) return requested;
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
      const led = decided.move === "examine" && !completed && pendingDecision(events) === null;
      if (decided.move === "build" || led) {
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
          over: new AbortController(),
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
      last = await runMade(decided, turn, { name, log, from, began, setting });
      if (decided.move === "draft") campaign = null;
      made += 1;
    }
  });
}

if (import.meta.main) {
  loadSecretStdin();
  if (Bun.argv.includes("--help")) {
    console.log(`bun tools/campaign/harness-builder.ts --name <name> ...\n${flagsHelp()}`);
  } else {
    await harnessBuilder(Bun.argv.slice(2));
  }
}
