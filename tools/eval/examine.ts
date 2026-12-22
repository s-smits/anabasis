import type { AuditorConfig } from "#src/audit/auditor.ts";
import { practiceAdvice } from "#src/audit/draft-audit.ts";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { layPractice, publishShared } from "#src/builder/session.ts";
import { type AgentConfig, openingOf } from "#src/campaign/opening.ts";
import { examine, type Session } from "#src/examiner/session.ts";
import { scanTaskLeaks } from "#src/harness/files.ts";
import { eventsOf, type LogEvent, read, readCompact, TRACE_KINDS } from "#src/kernel/log.ts";
import { EXAMINE_BATCH } from "#src/kernel/compare.ts";
import { canonicalFamily } from "#src/kernel/reports.ts";
import { taskSets, taskStates } from "#src/kernel/task.ts";
import { mkdtempSync, rmSync } from "#src/meta/filesystem.ts";
import { keyIfDefined } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { dirname, join } from "#src/meta/path.ts";
import { parseArgs } from "#src/meta/process.ts";
import { sendMessage } from "#src/tools/answer.ts";
import {
  type AskedSetting,
  campaignLog,
  FORK_OPTIONS,
  hostSession,
  modelNamed,
  openCampaign,
  PACK_OPTIONS,
  packNamed,
  recordedSetting,
  REPO,
  seatFork,
  SETTING_OPTIONS,
  settingAsked,
  stayAwake,
} from "../campaign/campaign.ts";
import { type Campaign, packaged, releasedPractice } from "../campaign/round.ts";
import { referenceTrialOf, type Scripted } from "./draft.ts";

const EXAMINE_OPTIONS = {
  ...PACK_OPTIONS,
  session: { type: "string" },
  examiner: { type: "string" },
  "examiner-effort": { type: "string", default: "high" },
  tasks: { type: "string", default: String(EXAMINE_BATCH) },
  proposals: { type: "string", default: "36" },
  minutes: { type: "string", default: "240" },
  turns: { type: "string", default: "200" },
  ...SETTING_OPTIONS,
  ...FORK_OPTIONS,
  target: { type: "string" },
} as const;

export function releaseView(campaign: Campaign, events: readonly LogEvent[]) {
  const { held, released } = taskSets(events);
  const packageOf = packaged(campaign);
  return {
    held,
    released,
    packageOf,
    releasedFamilies: new Set(released.map((v) => canonicalFamily(packageOf(v).family))),
  };
}

export function unreleasedHintLeak(campaign: Campaign, message: string): string | null {
  const events = readCompact(campaign.log, TRACE_KINDS);
  const { held, packageOf, releasedFamilies } = releaseView(campaign, events);
  const unreleased = held.map((version) => ({ version, ...packageOf(version) }));
  const criteria = (campaign.contract.objective?.items ?? []).flatMap((item) =>
    item.kind === "judge" ? [item.criterion] : [],
  );
  const hit = scanTaskLeaks(
    [{ digest: "hint", entries: [["message", message]] }],
    [...unreleased, { version: "judge", taskId: null, family: null, publicInput: criteria }],
    false,
  ).scanned[0]?.hits.find(
    ({ kind, text: m }) =>
      kind === "id" || kind === "phrase" || (kind === "family" && !releasedFamilies.has(canonicalFamily(m))),
  );
  return hit === undefined ? null : `${hit.kind} "${hit.text}"`;
}

export const builderHints = (campaign: Campaign, deliver: (message: string) => void) =>
  sendMessage({
    recipients: ["builder"],
    description:
      "Send the Builder one transferable observation grounded solely in the public contract or released practice; omit unreleased task IDs, families, traps, thresholds, answers, scores, private checks, and judge criteria. One-way only.",
    deliver: (_, message) => {
      const leak = unreleasedHintLeak(campaign, message);
      if (leak !== null)
        throw new Error(
          `Message names unreleased held-out ${leak}; ground it in public rules or released practice.`,
        );
      deliver(message);
    },
  });

export async function runExamine(input: {
  readonly campaign: Campaign;
  readonly setting: AskedSetting;
  readonly id: string;
  readonly examiner: AgentConfig;
  readonly tasks?: number | undefined;
  readonly proposals?: number;
  readonly minutes?: number;
  readonly turns?: number;
  readonly fork?: Parameters<typeof seatFork>[3] | undefined;
  readonly session?: Session<"write"> | undefined;
  readonly requireWitness?: boolean | undefined;
  readonly checkerReviewer?: AuditorConfig;
  readonly solver?: Scripted["solver"];
  readonly kill?: AbortSignal | undefined;
}): Promise<void> {
  const { campaign, setting, id, examiner, session = examine, checkerReviewer, kill } = input;
  const tasks = input.tasks ?? Number(EXAMINE_OPTIONS.tasks.default);
  const proposals = input.proposals ?? Number(EXAMINE_OPTIONS.proposals.default);
  const minutes = input.minutes ?? Number(EXAMINE_OPTIONS.minutes.default);
  const turns = input.turns ?? Number(EXAMINE_OPTIONS.turns.default);
  const requireWitness = input.requireWitness ?? input.session === undefined;
  if (kill?.aborted === true) throw new Error(`session ${id} was stopped before it began`);
  const beforeEvents = read(campaign.log);
  const opening = openingOf(beforeEvents);
  const before = taskStates(beforeEvents);
  const model = modelNamed(examiner.model);
  const forked = input.fork === undefined ? null : seatFork(campaign.log, "exam", model, input.fork);
  const liveReviewer = opening !== null && !opening.attended ? opening.seats.reviewer : null;
  const readerFor =
    checkerReviewer !== undefined
      ? () => checkerReviewer
      : liveReviewer === null
        ? null
        : () =>
            // SAFETY: effort is a pi thinking level; unsupported values are rejected by the backend.
            campaign.reader(modelNamed(liveReviewer.model), liveReviewer.effort as ThinkingLevel);
  const admitChecker =
    readerFor === null
      ? undefined
      : (source: Parameters<Campaign["admit"]>[0], signal: AbortSignal, home?: string) =>
          campaign.admit(source, signal, {
            ...keyIfDefined("home", home),
            reader: readerFor(),
            repoRoot: REPO,
            ...(requireWitness ? { trial: referenceTrialOf(campaign.log, id, setting, input.solver) } : {}),
          });
  stayAwake();
  const shared = forked === null ? null : mkdtempSync(join(tmpdir(), "ana-shared-"));
  if (shared !== null) {
    publishShared(join(shared, "shared"), campaign.contract, campaign.resources);
    const released = releasedPractice(beforeEvents, packaged(campaign));
    layPractice({ home: shared, sharedDir: join(shared, "shared"), tasks: released });
  }
  const examined = await session(
    {
      id,
      mode: "write",
      practiceAdvice: () => practiceAdvice(read(campaign.log), "examiner"),
      verify: campaign.verify,
      ...keyIfDefined("admitChecker", admitChecker),
      requireWitness,
      budget: {
        modelTurns: setting.named.limits.modelTurns ?? null,
        minutes: setting.named.limits.wallSeconds / 60,
        solves: setting.solves,
      },
      contract: campaign.contract,
      checks: campaign.brief.truthChecks.map((check) => ({
        id: check.id,
        assertion: check.assertion ?? "",
        families: check.execution.families,
      })),
      tasks: [...campaign.packages()].flatMap(([v, t]) => (before.get(v) === "refused" ? [] : [t])),
      pack: campaign.pack,
      model,
      // SAFETY: effort is a pi thinking level; unsupported values are rejected by the backend.
      effort: examiner.effort as ThinkingLevel,
      limits: { wallSeconds: minutes * 60, turns, puts: proposals },
      wanted: tasks,
      models: forked === null ? campaign.seat : hostSession({ cacheTtl: "1h", ...forked.seat }),
      log: campaign.log,
      ...keyIfDefined("externalWebSearch", opening?.externalWebSearch),
      messaging: builderHints(campaign, () => undefined),
      ...keyIfDefined("resumeWith", forked?.resumeWith),
      ...keyIfDefined("kill", kill),
    },
    {
      repoRoot: REPO,
      otherTrees: campaign.trees,
      engines: { checks: campaign.checks, tools: join(campaign.bundle, ".toolchain") },
      keep: join(dirname(campaign.log), "examiner-home"),
      ...keyIfDefined("seedDir", opening?.seedDir),
      ...(shared === null ? {} : { sharedDir: join(shared, "shared") }),
    },
  ).finally(() => {
    if (shared !== null) rmSync(shared, { recursive: true, force: true });
  });
  const events = readCompact(campaign.log, TRACE_KINDS);
  const sets = taskSets(events);
  const note = eventsOf(events, "exam.finished").findLast(({ event }) => event.data.session === id)?.event
    .data.note;
  const out = {
    ended: examined.ended,
    note,
    held: examined.held.length,
    refused: examined.refused.length,
    campaign: { held: sets.held.length, released: sets.released.length },
  };
  console.log(JSON.stringify(out, null, 2));
}

export async function examineCommand(
  args: readonly string[],
  session: Session<"write"> = examine,
  kill?: AbortSignal,
): Promise<void> {
  const { values } = parseArgs({ args: [...args], options: EXAMINE_OPTIONS, allowNegative: true });
  const { session: id, examiner } = values;
  if (id === undefined || examiner === undefined) throw new Error("name --session and --examiner");
  if (kill?.aborted === true) throw new Error(`session ${id} was stopped before it began`);
  const pack = packNamed(values, ", --session and --examiner");
  const setting = settingAsked(values, recordedSetting(readCompact(campaignLog(pack.name), TRACE_KINDS)));
  await runExamine({
    campaign: await openCampaign({ ...pack, ...setting.named }),
    setting,
    id,
    examiner: { model: examiner, effort: values["examiner-effort"] },
    tasks: Number(values.tasks),
    proposals: Number(values.proposals),
    minutes: Number(values.minutes),
    turns: Number(values.turns),
    fork: values,
    ...(session === examine ? {} : { session }),
    kill,
  });
}

if (import.meta.main) await examineCommand(Bun.argv.slice(2));
