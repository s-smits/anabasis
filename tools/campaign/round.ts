import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { antigravityVendor, servedByAntigravity } from "#src/agent/backends/antigravity-auth.ts";
import { servedByClaude } from "#src/agent/backends/claude.ts";
import {
  admitComparison,
  admitSession,
  comparisonsOf,
  Refused,
  stopRule,
  supplyOf,
  tasksAfforded,
} from "#src/campaign/admission.ts";
import { fixedIn, judgeWeightsFor, predicted, type Report } from "#src/campaign/comparison.ts";
import { type AgentConfig, assertContinuable, flying, openingOf } from "#src/campaign/opening.ts";
import { type TaskTrial, tryWritten } from "#src/campaign/room.ts";
import { checkpoint, type CheckpointRequest, refuseTerms, scoredSet } from "#src/campaign/round.ts";
import { build, type BuildRequest, type Practised, sessionOnce } from "#src/builder/session.ts";
import { publicView } from "#src/solver/prompt.ts";
import type { AuditorConfig } from "#src/audit/auditor.ts";
import { reviewWritten } from "#src/audit/batch.ts";
import { markedLines } from "#src/examiner/record.ts";
import {
  DEFAULT_LEVEL,
  poweredFloor,
  scoresIn,
  screenOf,
  type StepTest,
  stepTestIn,
  testedSet,
  testOf,
} from "#src/kernel/compare.ts";
import { codeObjective, hasJudge, publicContractHash } from "#src/kernel/contract.ts";
import { CALL_KINDS, eventsOf, type LogEvent, read, readCompact, TRACE_KINDS } from "#src/kernel/log.ts";
import { priceKey } from "#src/kernel/meter.ts";
import { type Cap, capHolds, pendingDecision, referenceOf } from "#src/kernel/reports.ts";
import { calibrationsOf, marksOf, passed } from "#src/kernel/solves.ts";
import { type TaskPackage, taskSets } from "#src/kernel/task.ts";
import { asRecord, keyIfDefined, numberOf, textOf } from "#src/meta/json-shape.ts";
import { errorMessage } from "#src/meta/process.ts";
import { costText, hasText, median, percent, plural } from "#src/meta/text.ts";
import {
  type AskedSetting,
  campaignLog,
  commandSeconds,
  keepSetting,
  type Kept,
  modelNamed,
  openCampaign,
  PACK_OPTIONS,
  recordedSetting,
  REFERENCE,
  resolveCheckpoint,
  SETTING_OPTIONS,
  settingAsked,
  starter,
  stayAwake,
} from "./campaign.ts";

export type Campaign = Awaited<ReturnType<typeof openCampaign>>;
type Reviewers = ReturnType<Campaign["reviewers"]>;

export interface Seats {
  readonly solve: (
    task: TaskPackage,
    harness: Kept,
    kill: AbortSignal | undefined,
    comparison?: string,
  ) => Promise<Practised>;
  readonly plain?: Seats["solve"];
  readonly setting: string;
  readonly builder: Pick<BuildRequest, "model" | "models"> | null;
  readonly practiceReviewer?: AuditorConfig;
  readonly judge?: AuditorConfig;
  readonly paid?: true;
}

export type Seated = (
  campaign: Campaign,
  given: { readonly builder: string | undefined; readonly reference: string },
) => Seats;

export const COMPARISON_OPTIONS = {
  reference: { type: "string", default: REFERENCE },
  reviewer: { type: "string" },
  "reviewer-effort": { type: "string", default: "high" },
  target: { type: "string" },
  level: { type: "string", default: String(DEFAULT_LEVEL) },
  defects: { type: "string", default: "3" },
  cap: { type: "string" },
  reserve: { type: "string", default: "3" },
  predict: { type: "string" },
} as const;

export const SESSION_OPTIONS = {
  ...PACK_OPTIONS,
  session: { type: "string" },
  builder: { type: "string" },
  "builder-effort": { type: "string", default: "high" },
  ...SETTING_OPTIONS,
  target: COMPARISON_OPTIONS.target,
  reviewer: COMPARISON_OPTIONS.reviewer,
  "reviewer-effort": COMPARISON_OPTIONS["reviewer-effort"],
  cap: COMPARISON_OPTIONS.cap,
  reserve: COMPARISON_OPTIONS.reserve,
  "practice-solves": { type: "string", default: "24" },
  minutes: { type: "string", default: "1440" },
  turns: { type: "string", default: "300" },
  parent: { type: "string", default: "latest" },
} as const;

type Apart = "versions" | "aside" | "short" | "disputed" | "withdrawn";

// SAFETY: an effort is one of pi's levels, and a backend refuses one it does not serve.
const effortNamed = (flag: string) => flag as ThinkingLevel;
const trimmed = (flag: string | undefined) => {
  const clean = flag?.trim();
  return hasText(clean) ? clean : undefined;
};
const reviewersNamed = (campaign: Campaign, seat: AgentConfig | null): Reviewers | null =>
  seat === null
    ? null
    : campaign.reviewers(campaign.reader(modelNamed(seat.model), effortNamed(seat.effort)));
export const taskReviewOf = (campaign: Campaign, seat: AgentConfig | null, seated?: AuditorConfig) =>
  (seated === undefined ? reviewersNamed(campaign, seat) : campaign.reviewers(seated))?.reviewTasks;

const markerOf = (campaign: Campaign, { judge }: Seats, seat: AgentConfig | null): Reviewers | null =>
  hasJudge(campaign.contract.objective)
    ? (reviewersNamed(campaign, seat) ?? (judge === undefined ? null : campaign.reviewers(judge)))
    : null;

export function practiceMarkOf(
  campaign: Campaign,
  marker: Reviewers | null,
  session: string,
): BuildRequest["markPractice"] {
  if (marker === null) return undefined;
  const packageOf = packaged(campaign);
  return async (version, solve, kill) => {
    const task = packageOf(version);
    if (!marksOf(readCompact(campaign.log, TRACE_KINDS)).has(solve))
      await flying(campaign.log, () => marker.mark(task, { comparison: session, solve, shown: true }, kill));
    return markedLines(readCompact(campaign.log, TRACE_KINDS), campaign.contract.objective, task, solve);
  };
}

export function trialOf(campaign: Campaign, seats: Seats, seat: AgentConfig | null): TaskTrial | undefined {
  const { plain } = seats;
  const marker = markerOf(campaign, seats, seat);
  if (plain === undefined || (marker === null && hasJudge(campaign.contract.objective))) return undefined;
  const packageOf = packaged(campaign);
  return async (version, session, kill = new AbortController().signal) => {
    const task = packageOf(version);
    if (marker !== null) {
      const events = readCompact(campaign.log, TRACE_KINDS);
      const marks = marksOf(events);
      const unmarked = calibrationsOf(events).find(
        ({ id, ending, under }) => under.task === version && passed({ ending }) === true && !marks.has(id),
      );
      if (unmarked !== undefined) {
        await flying(campaign.log, () =>
          marker.mark(task, { comparison: session, solve: unmarked.id }, kill),
        );
        return;
      }
    }
    const { solve, ending } = await plain(task, await starter(campaign), kill, session);
    if (marker === null || ending.outcome !== "pass") return;
    await flying(campaign.log, () => marker.mark(task, { comparison: session, solve }, kill));
  };
}

export function tryingBeside(
  { log, contract }: Pick<Campaign, "log" | "contract">,
  {
    named,
    target,
  }: { readonly named: { readonly limits: { readonly concurrency: number } }; readonly target: number },
  trial: TaskTrial | undefined,
  kill?: AbortSignal,
) {
  const { objective } = contract;
  const { concurrency } = named.limits;
  let running: Promise<void> | null = null;
  let [failed, left] = [false, false];
  const leaving = () => left;
  const run = async () => {
    try {
      await tryWritten({ log, objective, target, trial, concurrency, leaving }, kill);
    } catch (error) {
      failed = true;
      console.error(`tries beside the Examiner stopped, and the host repeats them: ${errorMessage(error)}`);
    } finally {
      running = null;
    }
  };
  return {
    look: () => {
      if (!failed && !left) running ??= run();
    },
    settled: async () => {
      left = true;
      await running;
    },
  };
}

export const readyNewTasks = async (
  { log, contract }: Pick<Campaign, "log" | "contract">,
  {
    named,
    target,
  }: { readonly named: { readonly limits: { readonly concurrency: number } }; readonly target: number },
  { tryTask, reviewTasks }: Pick<BuildRequest, "tryTask" | "reviewTasks">,
  kill?: AbortSignal,
): Promise<boolean> => {
  const { objective } = contract;
  const { concurrency } = named.limits;
  for (let worked = false; ; worked = true) {
    const tried = await tryWritten({ log, objective, target, trial: tryTask, concurrency }, kill);
    const reviewed = await reviewWritten({ log, objective }, reviewTasks, kill);
    if (!tried && !reviewed) return worked;
  }
};

export const solved: Seated = (campaign, { builder }) => ({
  builder: builder === undefined ? null : { model: modelNamed(builder), models: campaign.seat },
  solve: (task, harness, kill, comparison) =>
    campaign.solveOnce(task, harness, campaign.test, kill, comparison),
  plain: (task, harness, kill, comparison) =>
    campaign.solveOnce(task, harness, { ...campaign.test, side: "calibrate" }, kill, comparison),
  setting: campaign.setting(campaign.test),
  paid: true,
});

export function packaged(campaign: Campaign): (version: string) => TaskPackage {
  let packages = campaign.packages();
  return (version) => {
    const task = packages.get(version) ?? (packages = campaign.packages()).get(version);
    if (task === undefined)
      throw new Error(`task ${version} is in the log and in neither the pack nor a proposal`);
    return task;
  };
}

export const releasedPractice = (events: readonly LogEvent[], packageOf: (version: string) => TaskPackage) =>
  taskSets(events).released.map((version) => ({ version, task: publicView(packageOf(version)) }));

export function capRead(cap: string, reserve: string): Cap {
  const named = { dollars: Number(cap), reserve: Number(reserve) };
  if (!capHolds(named)) {
    throw new Error(
      `--cap ${cap} --reserve ${reserve}: a cap and its reserve are dollars as plain numbers, each above nothing, as --cap 40 --reserve 3`,
    );
  }
  return named;
}

export function capNamed(
  values: { readonly cap?: string | undefined; readonly reserve: string },
  seats: "paid" | "scripted",
): Cap | undefined {
  if (values.cap !== undefined) return capRead(values.cap, values.reserve);
  if (seats === "scripted") return undefined;
  throw new Error(
    "name --cap, the billed dollars this comparison may hold: no solve starts that would take it past them, and a comparison the cap cuts short reads not-scored",
  );
}

export function refereeNamed(
  values: { readonly reviewer?: string | undefined; readonly "reviewer-effort": string },
  seats: "paid" | "scripted",
): AgentConfig | null {
  if (values.reviewer !== undefined) return { model: values.reviewer, effort: values["reviewer-effort"] };
  if (seats === "scripted") return null;
  throw new Error("name --reviewer, the Referee that rules each rejection before it counts");
}

export async function campaignFor(
  values: Parameters<typeof capNamed>[0] &
    Parameters<typeof refereeNamed>[0] &
    Parameters<typeof settingAsked>[0],
  pack: Parameters<typeof openCampaign>[0],
  seated: Seated,
) {
  const seats = seated === solved ? "paid" : "scripted";
  const cap = capNamed(values, seats);
  const reviewer = refereeNamed(values, seats);
  const events = readCompact(campaignLog(pack.name), TRACE_KINDS);
  assertContinuable(events);
  const setting = settingAsked(values, recordedSetting(events));
  return { cap, setting, campaign: await openCampaign({ ...pack, ...setting.named }), reviewer };
}

function refuseUnpaired(
  trace: readonly LogEvent[],
  asked: { readonly level: number; readonly target: number; readonly tasks: number },
  pair: { readonly old: string; readonly fresh: string; readonly starter: string },
): void {
  const pending = pendingDecision(trace);
  if (comparisonsOf(trace).some((row) => row.report === null))
    throw new Refused("Resume the registered comparison first.");
  const paired =
    pair.old === (referenceOf(trace) ?? pair.starter) &&
    pair.fresh !== pair.starter &&
    pending?.old === pair.old &&
    pending.fresh === pair.fresh;
  if (!paired || asked.tasks < poweredFloor(asked.level, asked.target))
    throw new Refused("The decision needs the frozen pair and a powered draw of newly authored tasks.");
  if (asked.level !== Number(openingOf(trace)?.terms.level ?? DEFAULT_LEVEL))
    throw new Refused("Use the promotion level fixed at campaign opening.");
}

function printReport(log: string, id: string, report: Report): void {
  const events = readCompact(log, TRACE_KINDS);
  const started = eventsOf(events, "comparison.started").findLast(({ event }) => event.data.session === id);
  const said = predicted(events, id);
  console.log(JSON.stringify(report, null, 2));
  console.log(JSON.stringify(stopRule(events), null, 2));
  for (const line of [
    ...reportLines(report, report.scored?.test ?? stepTestIn(started?.event.data)),
    ...(said === null ? [] : [`predicted before the first solve: ${said}`, `read: ${report.reading}`]),
  ]) {
    console.log(line);
  }
}

export async function runCheckpoint(input: {
  readonly campaign: Campaign;
  readonly setting: AskedSetting;
  readonly cap: Cap | undefined;
  readonly id: string;
  readonly reference: string;
  readonly fresh: string;
  readonly level: number;
  readonly defects: number;
  readonly reviewer: AgentConfig | null;
  readonly predict?: string | undefined;
  readonly seated?: Seated;
  readonly kill?: AbortSignal | undefined;
  readonly admitted?: (() => void) | undefined;
}): Promise<Report> {
  const { campaign, setting, cap, id, reference, fresh, seated = solved, kill, admitted } = input;
  if (kill?.aborted === true) throw new Error(`comparison ${id} was stopped before it began`);
  const [old, candidate] = await Promise.all([
    resolveCheckpoint(campaign, "--reference", reference),
    resolveCheckpoint(campaign, "--new", fresh),
  ]);
  const reviewers = reviewersNamed(campaign, input.reviewer);
  const seats = seated(campaign, { builder: undefined, reference: old.dir });
  const packageOf = packaged(campaign);
  const judges = reviewers ?? (seats.judge === undefined ? null : campaign.reviewers(seats.judge));
  if (seats.paid && hasJudge(campaign.contract.objective)) {
    if (judges === null) {
      throw new Error("name --reviewer: a paid judged comparison needs a first-party judging reviewer");
    }
    assertKnownReviewer(judges.reviewer);
  }
  const starterKept = await starter(campaign);
  const trace = read(campaign.log, TRACE_KINDS);
  const fixed = fixedIn(trace, id);
  const judgeWeights = judgeWeightsFor(campaign.contract.objective);
  const judge =
    judges === null || judgeWeights === undefined
      ? undefined
      : {
          weights: judgeWeights,
          reviewer: judges.reviewer,
          mark: (version: string, asked: Parameters<typeof judges.mark>[1], signal: AbortSignal) =>
            judges.mark(packageOf(version), asked, signal),
        };
  const wanted = {
    target: setting.target,
    solves: setting.solves,
    level: input.level,
    cap: cap ?? null,
    judged: judge !== undefined,
  };
  const tasks =
    fixed?.tasks ??
    scoredSet(
      trace,
      tasksAfforded(supplyOf(readCompact(campaign.log, CALL_KINDS)), wanted),
      publicContractHash(campaign.contract),
    ).tasks;
  if (fixed === null)
    refuseUnpaired(
      trace,
      { level: input.level, target: setting.target, tasks: tasks.length },
      { old: old.digest, fresh: candidate.digest, starter: starterKept.digest },
    );
  const screen = screenOf(tasks.length, setting.solves);
  const briefObj = codeObjective(campaign.contract.objective);
  const request: CheckpointRequest = {
    log: campaign.log,
    id,
    old,
    fresh: candidate,
    starter: starterKept,
    tasks,
    solves: setting.solves,
    level: input.level,
    objective:
      briefObj === undefined
        ? undefined
        : { direction: briefObj.direction, ...keyIfDefined("scale", briefObj.scale) },
    defects: input.defects,
    cap,
    prediction: trimmed(input.predict),
    ...keyIfDefined("screen", screen),
    concurrency: setting.named.limits.concurrency,
    solve: (version, harness, comparison, signal) =>
      seats.solve(packageOf(version), harness, signal, comparison),
    setting: seats.setting,
    auditor:
      reviewers === null
        ? undefined
        : (solve, version, signal) => reviewers.auditor(solve, packageOf(version), signal),
    judge,
    ...keyIfDefined("kill", kill),
  };
  const notes = admitComparison(campaign.log, {
    id,
    wanted,
    seats: seats.paid ? "paid" : "scripted",
    own: () => {
      refuseTerms(request, { log: campaign.log, id });
    },
  });
  for (const note of notes) console.log(`· ${note}`);
  admitted?.();
  keepSetting(campaign.log, setting);
  stayAwake();
  const report = await checkpoint(request);
  printReport(campaign.log, id, report);
  return report;
}

export async function runSession(input: {
  readonly campaign: Campaign;
  readonly setting: AskedSetting;
  readonly cap: Cap | undefined;
  readonly session: string;
  readonly parent?: string;
  readonly builder: AgentConfig | null;
  readonly reviewer: AgentConfig | null;
  readonly minutes: number;
  readonly turns: number;
  readonly practiceSolves: number;
  readonly seated?: Seated;
  readonly campaignTools?: BuildRequest["campaign"] | undefined;
}) {
  const { campaign, setting, cap, session, seated = solved } = input;
  const events = readCompact(campaign.log, TRACE_KINDS);
  const prior = eventsOf(events, "build.started").find(({ event }) => event.data.session === session)?.event
    .data;
  const began = prior?.parent;
  const limits = asRecord(prior?.limits);
  const [parent, reference] = await Promise.all([
    resolveCheckpoint(campaign, "--parent", textOf(began, input.parent ?? "latest")),
    resolveCheckpoint(campaign, "--reference", REFERENCE),
  ]);
  const seats = seated(campaign, { builder: input.builder?.model, reference: reference.dir });
  if (seats.builder === null) throw new Error("name --builder");
  const packageOf = packaged(campaign);
  const reviewers = reviewersNamed(campaign, input.reviewer);
  const seconds = numberOf(limits?.wallSeconds, input.minutes * 60);
  const request: BuildRequest = {
    id: session,
    parent: parent.dir,
    reference: reference.dir,
    states: campaign.states,
    tasks: releasedPractice(events, packageOf),
    contract: campaign.contract,
    resources: campaign.resources,
    ...seats.builder,
    effort: effortNamed(input.builder?.effort ?? SESSION_OPTIONS["builder-effort"].default),
    limits: {
      ...setting.named.limits,
      wallSeconds: seconds,
      turns: numberOf(limits?.turns, input.turns),
      practiceSolves: numberOf(limits?.practiceSolves, input.practiceSolves),
      ...commandSeconds(seconds),
    },
    solve: setting.named.limits,
    solver: { model: priceKey(campaign.test.model), effort: campaign.test.effort },
    log: campaign.log,
    repoRoot: campaign.repo,
    ...keyIfDefined("externalWebSearch", openingOf(events)?.externalWebSearch),
    otherTrees: campaign.trees,
    practiceReviewer: seats.practiceReviewer ?? reviewers?.practiceReviewer,
    tryTask: trialOf(campaign, seats, input.reviewer),
    reviewTasks: taskReviewOf(campaign, input.reviewer, seats.practiceReviewer),
    practise: (task, dir, digest, kill) => seats.solve(packageOf(task.version), { dir, digest }, kill),
    markPractice: practiceMarkOf(campaign, markerOf(campaign, seats, input.reviewer), session),
    auditor:
      reviewers === null
        ? undefined
        : (solve, task, kill) => reviewers.auditor(solve, packageOf(task.version), kill),
  };
  for (const note of admitSession(campaign.log, {
    id: session,
    wanted: { cap: cap ?? null, practiceSolves: input.practiceSolves },
    seats: seats.paid ? "paid" : "scripted",
  })) {
    console.log(`· ${note}`);
  }
  keepSetting(campaign.log, setting);
  stayAwake();
  if (input.campaignTools !== undefined) {
    await build({ ...request, cap, campaign: input.campaignTools });
    return null;
  }
  const { kept, broken } = await sessionOnce({ ...request, cap });
  console.log(JSON.stringify({ session, harness: kept?.digest ?? null, broken }, null, 2));
  console.log(
    kept === null
      ? `session ${session} left the harness it started from: there is nothing of it to compare`
      : `session ${session} left harness ${kept.digest}`,
  );
  return kept;
}

const rounded = (share: number) => String(Math.round(1000 * share) / 1000);

export function reportLines(
  report: Pick<Report, "valid" | "objective" | "frontier" | "noise"> &
    Partial<Pick<Report, "scored" | "turns" | "points" | "billed" | Apart>>,
  method: StepTest = "wilcoxon",
): string[] {
  const { valid, objective, scored = null, frontier, noise, turns, points = null, versions } = report;
  if (valid === null) return [];
  const test = testedSet(scored, frontier);
  const lines: string[] = [];
  if (test?.falseRate !== undefined) {
    const { wins, losses, ties, p } = testOf(scoresIn(test), method);
    const [untied, name] = [wins + losses, method === "sign" ? "sign" : "Wilcoxon signed-rank"];
    lines.push(
      `paired ${name} test over ${plural(untied + ties, "scored task")} (${String(untied)} untied): p = ${rounded(p)}, 80% detect ${percent(test.detectable ?? null)}, false rate ${String(Math.round(1000 * test.falseRate) / 10)}%`,
    );
  }
  if (noise !== null) {
    const [n, u] = [noise.wins + noise.losses + noise.ties, noise.wins + noise.losses];
    lines.push(
      noise.judging === "omitted"
        ? `reference A/A control (judging omitted; ${plural(n, "scored task")}, ${String(u)} untied; excluded from A/A rate)`
        : `reference A/A control (${plural(n, "scored task")}, ${String(u)} untied): ties ${percent(n === 0 ? null : noise.ties / n)}, flips ${percent(noise.flips)}, 80% detect ${percent(noise.detectable ?? null)}`,
    );
  }
  if (versions !== undefined) {
    const { aside = [], short = [], disputed = [], withdrawn = [] } = report;
    const note = (
      [
        [aside.length, "aside"],
        [short.filter((t) => !aside.includes(t)).length, "short"],
        [disputed.length, "disputed"],
        [withdrawn.length, "withdrawn"],
      ] as const
    ).flatMap(([n, k]) => (n > 0 ? [`${String(n)} ${k}`] : []));
    const drawn = new Set([...versions, ...aside, ...short, ...disputed, ...withdrawn]).size;
    lines.push(
      `scored ${String(versions.length)}/${plural(drawn, "drawn task")}${note.length === 0 ? "" : ` (${note.join(", ")})`}`,
    );
  }
  lines.push(
    `valid counts (0..${String(valid.old.length - 1)}): ref ${valid.old.join("/")}, new ${valid.fresh.join("/")}`,
  );
  if (points !== null) {
    const signed = (n: number) => (n > 0 ? `+${String(n)}` : String(n));
    lines.push(`points: ${signed(points.validity)} validity, ${signed(points.objective)} objective`);
  }
  if (objective !== null) lines.push(`objective: ${objective.direction} is better`);
  const cost = costText(report.billed ?? { old: null, fresh: null });
  if (cost !== null) lines.push(cost);
  const both = Object.values(turns ?? {}).filter(
    (r): r is { readonly old: number; readonly fresh: number } => r.old !== null && r.fresh !== null,
  );
  if (both.length > 0) {
    lines.push(
      `median valid turns (${plural(both.length, "task")}): ref ${String(median(both.map((r) => r.old)))}, new ${String(median(both.map((r) => r.fresh)))}`,
    );
  }
  return lines;
}

const FIRST_PARTY_VENDORS = new Map<string, string>(
  "alibaba:qwen,anthropic:claude|claude-code,cohere:,deepseek:deepseek-ai,google:google-gemini-cli,meta:meta-llama,minimax:minimax-cn,mistral:mistralai,moonshot:kimi-coding|moonshotai|moonshotai-cn,openai:codex|openai-codex,xai:x-ai,zai:z-ai"
    .split(",")
    .flatMap((entry) => {
      const [vendor = "", raw = ""] = entry.split(":");
      return [
        [vendor, vendor],
        ...(raw === "" ? [] : raw.split("|").map((alias) => [alias, vendor] as const)),
      ];
    }),
);

export function modelVendor(name: string): string | null {
  const normalize = (raw: string) => {
    const clean = raw.replace(/^~/u, "").toLowerCase();
    return servedByClaude(clean) ? "anthropic" : (FIRST_PARTY_VENDORS.get(clean) ?? null);
  };
  try {
    const model = modelNamed(name);
    if (servedByClaude(model.provider)) return "anthropic";
    if (servedByAntigravity(model.provider)) return antigravityVendor(model.id);
    return normalize(model.id.includes("/") ? (model.id.split("/")[0] ?? "") : model.provider);
  } catch {
    const parts = name.split("/");
    return servedByAntigravity(parts[0] ?? "")
      ? antigravityVendor(parts.slice(1).join("/"))
      : normalize(parts[parts.length >= 3 ? 1 : 0] ?? "");
  }
}

export function assertKnownReviewer(reviewer: string, prefix = ""): void {
  if (modelVendor(reviewer) === null) {
    throw new Error(
      `${prefix}the reviewer ${reviewer} routes to an unknown vendor; name a first-party reviewer`,
    );
  }
}
