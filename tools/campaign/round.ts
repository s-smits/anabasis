import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { antigravityVendor, servedByAntigravity } from "#src/agent/backends/antigravity-auth.ts";
import { servedByClaude } from "#src/agent/backends/claude.ts";
import { admitComparison, admitSession, Refused, stopRule } from "#src/campaign/admission.ts";
import { fixedIn, judgeWeightsFor, predicted, type Report } from "#src/campaign/comparison.ts";
import { type AgentConfig, openingOf } from "#src/campaign/opening.ts";
import { comparisonsOf } from "#src/campaign/state.ts";
import { starterTarget } from "#src/campaign/climb.ts";
import { checkpoint, refuseTerms, scoredSet, SCREEN_MIN_TASKS, SCREEN_TASKS } from "#src/campaign/round.ts";
import type { CheckpointRequest, Judging } from "#src/campaign/round.ts";
import { build, type BuildRequest, type Practised, sessionOnce } from "#src/builder/session.ts";
import { publicView } from "#src/solver/prompt.ts";
import type { AuditorConfig } from "#src/audit/auditor.ts";
import type { RubricLane } from "#src/examiner/draft.ts";
import {
  DEFAULT_LEVEL,
  type ObjectiveRule,
  scoresIn,
  type StepTest,
  stepTestIn,
  testedSet,
  testOf,
} from "#src/kernel/compare.ts";
import { codeObjective, type Contract, hasJudge, publicContractHash } from "#src/kernel/contract.ts";
import { eventsOf, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { priceKey } from "#src/kernel/meter.ts";
import {
  type Cap,
  capHolds,
  freshIncumbent,
  pendingDecision,
  poolOf,
  publicDraw,
  referenceOf,
} from "#src/kernel/reports.ts";
import { solverLast } from "#src/kernel/solves.ts";
import { readBrief } from "#src/kernel/verify.ts";
import { type TaskPackage, taskSets } from "#src/kernel/task.ts";
import { asNumber, asRecord, isString } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { plural } from "#src/meta/text.ts";
import { median } from "#src/meta/tally.ts";
import {
  campaignLog,
  commandSeconds,
  firstRecord,
  keepSetting,
  modelNamed,
  openCampaign,
  PACK_OPTIONS,
  PROMOTED,
  recordedSetting,
  resolveCheckpoint,
  SETTING_OPTIONS,
  settingAsked,
  starter,
  stayAwake,
} from "./campaign.ts";
import type { AskedSetting, Kept } from "./campaign.ts";

export type Campaign = Awaited<ReturnType<typeof openCampaign>>;
type Reviewers = ReturnType<Campaign["reviewers"]>;

export interface Seats {
  readonly solve: (
    task: TaskPackage,
    harness: Kept,
    kill: AbortSignal | undefined,
    comparison?: string,
  ) => Promise<Practised>;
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
  reference: { type: "string", default: PROMOTED },
  reviewer: { type: "string" },
  "reviewer-effort": { type: "string", default: "high" },
  target: { type: "string" },
  level: { type: "string", default: String(DEFAULT_LEVEL) },
  defects: { type: "string", default: "3" },
  cap: { type: "string" },
  reserve: { type: "string", default: "3" },
  predict: { type: "string" },
  "past-stop": { type: "string" },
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
  "past-stop": COMPARISON_OPTIONS["past-stop"],
  "practice-solves": { type: "string", default: "24" },
  minutes: { type: "string", default: "1440" },
  turns: { type: "string", default: "300" },
  parent: { type: "string", default: "latest" },
} as const;

type Apart = "versions" | "aside" | "short" | "disputed" | "withdrawn";

// SAFETY: an effort is one of pi's levels, and a backend refuses one it does not serve.
const effortNamed = (flag: string) => flag as ThinkingLevel;
const trimmed = (flag: string | undefined): string | undefined => {
  const said = flag?.trim() ?? "";
  return said === "" ? undefined : said;
};

function objectiveNamed(campaign: Pick<Campaign, "checks">): ObjectiveRule | undefined {
  const objective = codeObjective(readBrief(campaign.checks).objective);
  return objective === undefined
    ? undefined
    : { direction: objective.direction, ...keyIfDefined("scale", objective.scale) };
}

function reviewersNamed(campaign: Campaign, seat: AgentConfig | null): Reviewers | null {
  return seat === null
    ? null
    : campaign.reviewers(campaign.reader(modelNamed(seat.model), effortNamed(seat.effort)));
}

export function packaged(campaign: Campaign): (version: string) => TaskPackage {
  let packages = campaign.packages();
  return (version) => {
    const task = packages.get(version) ?? (packages = campaign.packages()).get(version);
    if (task === undefined) {
      throw new Error(`task ${version} is in the log and in neither the pack nor a proposal`);
    }
    return task;
  };
}

export function releasedPractice(events: readonly LogEvent[], packageOf: (version: string) => TaskPackage) {
  return taskSets(events).released.map((version) => ({ version, task: publicView(packageOf(version)) }));
}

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
  const setting = settingAsked(values, recordedSetting(read(campaignLog(pack.name), TRACE_KINDS)));
  const campaign = await openCampaign({ ...pack, ...setting.named });
  const unrecorded =
    seats === "paid"
      ? firstRecord(
          setting,
          {
            solver: { model: priceKey(campaign.test.model), effort: campaign.test.effort },
            limits: setting.named.limits,
          },
          solverLast(read(campaign.log, TRACE_KINDS)),
        )
      : undefined;
  if (unrecorded !== undefined) throw new Error(unrecorded);
  return { cap, setting, campaign, reviewer };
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
  readonly pastStop?: string | undefined;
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
  const judged = hasJudge(campaign.contract.objective);
  const isStarterRead = candidate.digest === starterKept.digest;
  const effectiveTarget =
    isStarterRead && old.digest === referenceOf(trace)
      ? starterTarget(trace, input.level, setting.target, judged)
      : setting.target;
  const fixed = fixedIn(trace, id);
  const freshOnly = freshIncumbent(trace);
  const tasks =
    fixed?.tasks ??
    (freshOnly
      ? poolOf(trace).frontier.slice(0, effectiveTarget)
      : scoredSet(trace, effectiveTarget, publicContractHash(campaign.contract)).tasks);
  if (fixed === null && freshOnly) {
    const pending = pendingDecision(trace);
    if (comparisonsOf(trace).some((row) => row.report === null))
      throw new Refused("Resume the registered comparison first.");
    if (
      pending?.old !== old.digest ||
      pending.fresh !== candidate.digest ||
      old.digest !== (referenceOf(trace) ?? starterKept.digest) ||
      isStarterRead ||
      tasks.length < setting.target
    )
      throw new Refused("The decision needs the frozen pair and a full draw of newly authored tasks.");
    if (input.level !== Number(openingOf(trace)?.terms.level ?? DEFAULT_LEVEL))
      throw new Refused("Use the promotion level fixed at campaign opening.");
  }
  const screen =
    !freshOnly && !isStarterRead && tasks.length >= SCREEN_MIN_TASKS && setting.solves >= 2
      ? SCREEN_TASKS
      : undefined;
  const request: CheckpointRequest = {
    log: campaign.log,
    id,
    old,
    fresh: candidate,
    starter: starterKept,
    tasks: fixed?.tasks ?? (screen === undefined ? tasks : publicDraw(trace, tasks, id)),
    solves: setting.solves,
    level: input.level,
    objective: objectiveNamed(campaign),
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
    judge: judges === null ? undefined : judgingOf(campaign.contract, judges, packageOf),
    ...keyIfDefined("kill", kill),
  };
  const notes = admitComparison(campaign.log, {
    id,
    wanted: {
      target: effectiveTarget,
      solves: setting.solves,
      level: input.level,
      builds: false,
      cap: cap ?? null,
      pastStop: trimmed(input.pastStop),
      judged: request.judge !== undefined,
    },
    seats: seats.paid ? "paid" : "scripted",
    own: () => {
      if (old.digest === candidate.digest) {
        throw new Error(
          `--reference ${reference} and --new ${fresh} name one harness, ${old.digest}: there is nothing to compare${fresh === "latest" ? " until a Builder session has left a harness" : ""}. A harness is read against itself beside every comparison`,
        );
      }
      refuseTerms(request, { log: campaign.log, id });
    },
  });
  for (const note of notes) console.log(`· ${note}`);
  admitted?.();
  keepSetting(campaign.log, setting);
  stayAwake();
  const report = await checkpoint(request);
  const events = read(campaign.log, TRACE_KINDS);
  const started = eventsOf(events, "comparison.started").findLast(({ event }) => event.data.session === id);
  const said = predicted(events, id);
  console.log(JSON.stringify(report, null, 2));
  console.log(JSON.stringify(stopRule(events), null, 2));
  for (const line of [
    ...reportLines(report, stepTestIn(started?.event.data)),
    ...(said === null ? [] : [`predicted before the first solve: ${said}`, `read: ${report.reading}`]),
  ]) {
    console.log(line);
  }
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
  readonly pastStop?: string | undefined;
  readonly seated?: Seated;
  readonly campaignTools?: BuildRequest["campaign"] | undefined;
}) {
  const { campaign, setting, cap, session, seated = solved } = input;
  const events = read(campaign.log, TRACE_KINDS);
  const prior = events.find(({ kind, data }) => kind === "build.started" && data.session === session)?.data;
  const began = prior?.parent;
  const limits = asRecord(prior?.limits);
  const [parent, reference] = await Promise.all([
    resolveCheckpoint(campaign, "--parent", isString(began) ? began : (input.parent ?? "latest")),
    resolveCheckpoint(campaign, "--reference", PROMOTED),
  ]);
  const seats = seated(campaign, { builder: input.builder?.model, reference: reference.dir });
  if (seats.builder === null) throw new Error("name --builder");
  const packageOf = packaged(campaign);
  const reviewers = reviewersNamed(campaign, input.reviewer);
  const seconds = asNumber(limits?.wallSeconds) ?? input.minutes * 60;
  const request: BuildRequest = {
    id: session,
    parent: parent.dir,
    reference: reference.dir,
    states: campaign.states,
    memory: campaign.memory,
    tasks: releasedPractice(events, packageOf),
    contract: campaign.contract,
    resources: campaign.resources,
    ...seats.builder,
    effort: effortNamed(input.builder?.effort ?? SESSION_OPTIONS["builder-effort"].default),
    limits: {
      ...setting.named.limits,
      wallSeconds: seconds,
      turns: asNumber(limits?.turns) ?? input.turns,
      practiceSolves: asNumber(limits?.practiceSolves) ?? input.practiceSolves,
      ...commandSeconds(seconds),
    },
    solve: setting.named.limits,
    solver: { model: priceKey(campaign.test.model), effort: campaign.test.effort },
    log: campaign.log,
    repoRoot: campaign.repo,
    ...keyIfDefined("externalWebSearch", openingOf(events)?.externalWebSearch),
    otherTrees: campaign.trees,
    practiceReviewer: seats.practiceReviewer ?? reviewers?.practiceReviewer,
    practise: (task, dir, digest, kill) => seats.solve(packageOf(task.version), { dir, digest }, kill),
    auditor:
      reviewers === null
        ? undefined
        : (solve, task, kill) => reviewers.auditor(solve, packageOf(task.version), kill),
  };
  for (const note of admitSession(campaign.log, {
    id: session,
    wanted: { cap: cap ?? null, pastStop: trimmed(input.pastStop), practiceSolves: input.practiceSolves },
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
      : `session ${session} left harness ${kept.digest}: tools/campaign/checkpoint.ts --new latest compares it`,
  );
  return kept;
}

const rounded = (share: number) => String(Math.round(1000 * share) / 1000);
const percent = (share: number) => `${String(Math.round(100 * share))}%`;

function stepTestLines(test: Report["scored"] | Report["frontier"], method: StepTest = "wilcoxon"): string[] {
  if (test?.falseRate === undefined) return [];
  const share = test.detectable ?? null;
  const stepped = testOf(scoresIn(test), method);
  const untied = stepped.wins + stepped.losses;
  const name = method === "sign" ? "sign" : "Wilcoxon signed-rank";
  const weighting =
    method === "sign" ? "each untied task counts equally" : "each untied task is weighted by its signed rank";
  return [
    `paired ${name} test over ${plural(untied + stepped.ties, "scored task")} (${String(untied)} untied): at 80% power this detects ${share === null ? "no share of them" : `a harness winning ${percent(share)} of them`}`,
    `at these margins, equal harnesses trigger a false step ${String(Math.round(1000 * test.falseRate) / 10)}% of the time (capped by alpha)`,
    `p = ${rounded(stepped.p)}: ${weighting}${stepped.losses === 0 && untied > 0 ? ` (when every untied task is won, p = 0.5^${String(untied)} = ${rounded(0.5 ** untied)})` : ""}`,
  ];
}

export function reportLines(
  {
    valid,
    objective,
    scored = null,
    frontier,
    noise,
    turns = null,
    points = null,
    ...apart
  }: Pick<Report, "valid" | "objective" | "frontier" | "noise"> &
    Partial<Pick<Report, "scored" | "turns" | "points" | Apart>>,
  method: StepTest = "wilcoxon",
): string[] {
  if (valid === null) return [];
  const both = Object.values(turns ?? {}).flatMap(({ old, fresh }) =>
    old === null || fresh === null ? [] : [{ old, fresh }],
  );
  const took = (side: "old" | "fresh") => String(median(both.map((each) => each[side])));
  const aa =
    noise === null
      ? []
      : noise.judging === "omitted"
        ? [
            `reference A/A control (judging omitted; code-only across ${plural(noise.wins + noise.losses + noise.ties, "scored task")}, ${String(noise.wins + noise.losses)} untied; excluded from A/A false-positive rate)`,
          ]
        : [
            `reference A/A control (mirrored halves of reference solves across ${plural(noise.wins + noise.losses + noise.ties, "scored task")}, ${String(noise.wins + noise.losses)} untied):`,
            `  tie share ${noise.wins + noise.losses + noise.ties === 0 ? "none" : percent(noise.ties / (noise.wins + noise.losses + noise.ties))}: fraction of tasks tied at half the rollouts per side`,
            `  flip rate ${noise.flips === null ? "none" : percent(noise.flips)}: how often two reference solves of the same task disagree on validity`,
            `  80% detectable shift: ${(noise.detectable ?? null) === null ? "none (too few untied tasks to power the A/A check)" : `detects a half winning ${percent(noise.detectable ?? 0)} of untied tasks at alpha`}`,
          ];
  return [
    ...stepTestLines(testedSet(scored, frontier), method),
    ...aa,
    ...accounted(apart),
    `each harness by itself, as how many tasks had ${valid.old.map((_, count) => String(count)).join(", ")} valid answers in ${String(valid.old.length - 1)} solves (a count of tasks a column, not a share):`,
    `  at its limits: reference ${valid.old.join("/")}, new ${valid.fresh.join("/")}`,
    ...(points === null
      ? []
      : [
          `over the tallied tasks, the new harness scored ${points.validity > 0 ? `+${String(points.validity)}` : String(points.validity)} validity and ${points.objective > 0 ? `+${String(points.objective)}` : String(points.objective)} objective points, a task's score running from -1000 to 1000`,
        ]),
    ...(objective === null ? [] : [`the objective: ${objective.direction} is better`]),
    ...(both.length === 0
      ? []
      : [
          `the median turns of a valid answer, over the ${plural(both.length, "task")} both answered: reference ${took("old")}, new ${took("fresh")} (reported, in no test)`,
        ]),
  ];
}

function accounted({
  versions,
  aside = [],
  short = [],
  disputed = [],
  withdrawn = [],
}: Partial<Pick<Report, Apart>>): string[] {
  if (versions === undefined) return [];
  const out: readonly (readonly [readonly string[], string])[] = [
    [aside, "excluded pending human review of a rejection"],
    [short.filter((task) => !aside.includes(task)), "short of solves"],
    [disputed, "disputed"],
    [withdrawn, "withdrawn mid-run"],
  ];
  const drew = new Set([...versions, ...aside, ...short, ...disputed, ...withdrawn]).size;
  const left = out.flatMap(([tasks, why]) => (tasks.length === 0 ? [] : [`${String(tasks.length)} ${why}`]));
  return [
    `scored ${String(versions.length)} of ${plural(drew, "drawn task")}${left.length === 0 ? "" : ` (${left.join(", ")})`}: the test uses scored tasks. Headroom uses complete attempts per arm, capped by scored coverage`,
  ];
}

export function solved(
  campaign: Parameters<Seated>[0],
  { builder }: Parameters<Seated>[1],
): ReturnType<Seated> {
  return {
    builder: builder === undefined ? null : { model: modelNamed(builder), models: campaign.seat },
    solve: (task, harness, kill, comparison) =>
      campaign.solveOnce(task, harness, campaign.test, kill, comparison),
    setting: campaign.setting(campaign.test),
    paid: true,
  };
}

const FIRST_PARTY_VENDORS = new Map<string, string>(
  (
    [
      ["alibaba", ["qwen"]],
      ["anthropic", ["claude", "claude-code"]],
      ["cohere", []],
      ["deepseek", ["deepseek-ai"]],
      ["google", ["google-gemini-cli"]],
      ["meta", ["meta-llama"]],
      ["minimax", ["minimax-cn"]],
      ["mistral", ["mistralai"]],
      ["moonshot", ["kimi-coding", "moonshotai", "moonshotai-cn"]],
      ["openai", ["codex", "openai-codex"]],
      ["xai", ["x-ai"]],
      ["zai", ["z-ai"]],
    ] as const
  ).flatMap(([vendor, aliases]) => [[vendor, vendor], ...aliases.map((alias) => [alias, vendor] as const)]),
);

export function modelVendor(name: string): string | null {
  const normalize = (raw: string): string | null => {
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
    if (servedByAntigravity(parts[0] ?? "")) return antigravityVendor(parts.slice(1).join("/"));
    return normalize(parts[parts.length >= 3 ? 1 : 0] ?? "");
  }
}

export const knownReviewer = (reviewer: string): boolean => modelVendor(reviewer) !== null;
export const rubricLaneOf = (reviewer: string | undefined): RubricLane =>
  reviewer !== undefined && knownReviewer(reviewer) ? "judged" : "code-only";

export function assertKnownReviewer(reviewer: string, prefix = ""): void {
  if (knownReviewer(reviewer)) return;
  throw new Error(
    `${prefix}the reviewer ${reviewer} routes to an unknown vendor; name a first-party reviewer`,
  );
}

function judgingOf(
  contract: Contract,
  reviewers: Reviewers,
  packageOf: (version: string) => TaskPackage,
): Judging | undefined {
  const weights = judgeWeightsFor(contract.objective);
  if (weights === undefined) return undefined;
  return {
    weights,
    reviewer: reviewers.reviewer,
    pair: (version, asked, kill) => reviewers.pair(packageOf(version), asked, kill),
  };
}
