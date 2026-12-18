import { draftOf } from "#src/examiner/draft.ts";
import { feasibleOf } from "#src/examiner/write.ts";
import { textFiles } from "#src/kernel/answer-files.ts";
import { publicContractHash } from "#src/kernel/contract.ts";
import { append, type EventKind, eventsOf, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { proposalsOf } from "#src/kernel/history.ts";
import { lastReports, poolOf, releaseOrder } from "#src/kernel/reports.ts";
import { SIZE, sizeLines } from "#src/kernel/size.ts";
import { ranUnder, solvesIn } from "#src/kernel/solves.ts";
import { admissionsOf, packageGate, taskSets, taskStates, taskVersion } from "#src/kernel/task.ts";
import { runLockedCampaign } from "./lock.ts";
import { basename, dirname } from "#src/meta/path.ts";
import { isString } from "#src/meta/json-shape.ts";
import { pooled } from "#src/meta/pool.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { openCampaign, PACK_OPTIONS, packNamed, recordedSetting, targetNamed } from "./campaign.ts";
import { exampleId } from "./exam.ts";
import { type Campaign, COMPARISON_OPTIONS } from "./round.ts";

type Recorder = (kind: EventKind, data: Parameters<typeof append>[2]) => void;

export const PRACTICE = 6;
const OPTIONS = {
  ...PACK_OPTIONS,
  practice: { type: "string", default: String(PRACTICE) },
  level: COMPARISON_OPTIONS.level,
  target: COMPARISON_OPTIONS.target,
  infeasible: { type: "string", multiple: true },
  note: { type: "string" },
} as const;

export function ungated(campaign: Pick<Campaign, "tasks" | "pack">, events: readonly LogEvent[]) {
  const gated = admissionsOf(events);
  const calibrated = new Set(
    ranUnder(events, solvesIn(events)).flatMap(({ under, start }) =>
      under.side === "calibrate" && isString(start.task) ? [start.task] : [],
    ),
  );
  return campaign.tasks
    .map(campaign.pack)
    .filter((task) => !gated.has(taskVersion(task)) && !calibrated.has(task.taskId));
}

async function verifyAccepted(
  campaign: Campaign,
  events: readonly LogEvent[],
  packages: ReadonlyMap<string, ReturnType<Campaign["pack"]>>,
  record: Recorder,
): Promise<boolean> {
  const accepted = Map.groupBy(
    (draftOf(events)?.accept ?? []).map(({ task, answer, files }) => ({
      taskId: exampleId(task),
      answer,
      files: textFiles(files ?? []),
    })),
    ({ taskId }) => taskId,
  );
  const [before, currentPool] = [taskSets(events), poolOf(events)];
  const pending = before.held.flatMap((version) => {
    const task = packages.get(version);
    const answers =
      task === undefined || currentPool.feasible.has(version) ? undefined : accepted.get(task.taskId);
    return task !== undefined && answers !== undefined && answers.length > 0
      ? [{ version, task, answers }]
      : [];
  });
  if (pending.length === 0) return false;
  const verified = await pooled(pending, 4, async ({ version, task, answers }) => {
    for (const { answer, files } of answers) {
      const verdict = await campaign.verify(task, answer, undefined, files);
      if (verdict.kind === "pass") return { version, task, verdict, answer, files };
    }
    return null;
  });
  for (const passed of verified) {
    if (passed === null) continue;
    record("task.feasible", {
      version: passed.version,
      ...feasibleOf(campaign.log, campaign.contract, passed.verdict, passed.answer, passed.files),
    });
    console.log(
      `${passed.task.taskId}: an accepted answer passes today's verifier, so a valid answer to it is on record`,
    );
  }
  return true;
}

function resolveHeld(events: readonly LogEvent[], ids: readonly string[]) {
  const held = new Set(taskSets(events).held);
  const versions = Map.groupBy(
    proposalsOf(events).filter((task) => held.has(task.version)),
    (task) => task.taskId,
  );
  const reported = new Set(lastReports(events, "all").map(({ session }) => session));
  const pending = eventsOf(events, "comparison.started").filter(
    ({ event: { data } }) => !isString(data.session) || !reported.has(data.session),
  );
  return [...new Set(ids)].map((taskId) => {
    const matches = new Set(versions.get(taskId)?.map(({ version }) => version));
    const [version] = matches;
    if (version === undefined)
      throw new Error(`${taskId} is no held-out task of this campaign, and only one is labelled`);
    if (matches.size !== 1) throw new Error(`${taskId} has multiple held versions. No label was applied.`);
    if (pending.some(({ event: { data } }) => !Array.isArray(data.tasks) || data.tasks.includes(version))) {
      throw new Error(`${taskId} may be in an unfinished comparison. No label was applied.`);
    }
    return { taskId, version };
  });
}

interface PrepareRequest {
  readonly campaign: Campaign;
  readonly practice: number;
  readonly level: number;
  readonly target?: string | undefined;
  readonly infeasible?: readonly string[] | undefined;
  readonly note?: string | undefined;
  readonly heldBack?: ((events: readonly LogEvent[]) => boolean) | undefined;
  readonly picked?: readonly (readonly [string, string])[] | undefined;
}

export async function runPrepare(input: PrepareRequest): Promise<number> {
  if ((input.infeasible?.length ?? 0) === 0) return await prepare(input);
  const { log } = input.campaign;
  return await runLockedCampaign(log, basename(dirname(log)), false, async (acquire) => {
    acquire();
    return await prepare(input);
  });
}

async function prepare(input: PrepareRequest): Promise<number> {
  const { campaign, practice, level, infeasible = [], note, heldBack = () => false } = input;
  if (!Number.isInteger(practice) || practice < 0) {
    throw new Error(`--practice ${String(practice)}: the practice tasks are a whole number`);
  }
  const { log, contract } = campaign;
  let events = read(log, TRACE_KINDS);
  const labels = infeasible.length === 0 ? [] : resolveHeld(events, infeasible);
  const record: Recorder = (kind, data) => {
    events.push(append(log, kind, data));
  };
  const [known, fresh] = [taskStates(events), labels.length > 0 ? [] : ungated(campaign, events)];
  let refused = 0;
  for (const task of fresh) {
    const version = taskVersion(task);
    if (!known.has(version)) record("task.proposed", { version, taskId: task.taskId, family: task.family });
    const packaged = packageGate(contract, task);
    record("task.gate", { version, gate: 1, ...packaged });
    if (packaged.outcome === "refused") {
      refused += 1;
      record("task.state", { version, state: "refused" });
      console.log(`${task.taskId}: refused: ${packaged.reason}`);
    }
  }
  if (fresh.length > 0) {
    console.log(
      `${String(fresh.length)} of the pack's tasks proposed: ${String(fresh.length - refused)} held out, ${String(refused)} refused`,
    );
  }
  const packages = campaign.packages();
  if (labels.length === 0 && (await verifyAccepted(campaign, events, packages, record)))
    events = read(log, TRACE_KINDS);
  const [before, currentPool] = [taskSets(events), poolOf(events)];
  const target = targetNamed(input.target ?? String(recordedSetting(events)?.target ?? SIZE.tasks));
  const pool = currentPool.frontier;
  const missing =
    infeasible.length > 0 || heldBack(events) ? 0 : Math.max(0, practice - before.released.length);
  const poolSet = new Set(pool);
  const limit = Math.min(missing, Math.floor(pool.length / 2));
  const picked =
    limit === 0
      ? []
      : input.picked === undefined
        ? releaseOrder(events, pool, limit, `${publicContractHash(contract)}:practice`)
        : input.picked.filter(([version]) => poolSet.has(version)).slice(0, limit);
  for (const [version, why] of picked) {
    record("task.state", { version, state: "released" });
    console.log(`${packages.get(version)?.taskId ?? version}${why} released for practice, and never scored`);
  }
  if (picked.length < missing) {
    console.log(
      `practice is ${String(missing - picked.length)} short of ${String(practice)}: a release takes whole families up to half of the ${String(pool.length)} held out, so that a comparison has tasks to score`,
    );
  }
  for (const { taskId, version } of labels) {
    record("task.state", {
      version,
      state: "refused",
      reason: `a person read the task as infeasible${note === undefined ? "" : `: ${note}`}`,
    });
    console.log(`${taskId}: refused as infeasible`);
  }
  const sets = taskSets(events);
  console.log(`${String(sets.held.length)} held out, ${String(sets.released.length)} released for practice`);
  for (const line of sizeLines(Math.min(target, poolOf(events).frontier.length), level)) console.log(line);
  return 0;
}

export async function prepareCommand(
  args: readonly string[],
  heldBack: (events: readonly LogEvent[]) => boolean = () => false,
): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: OPTIONS });
  const practice = Number(values.practice);
  if (!Number.isInteger(practice) || practice < 0) {
    throw new Error(`--practice ${values.practice}: the practice tasks are a whole number`);
  }
  return runPrepare({
    campaign: await openCampaign(packNamed(values)),
    practice,
    level: Number(values.level),
    target: values.target,
    infeasible: values.infeasible,
    note: values.note,
    heldBack,
  });
}

if (import.meta.main) runtimeProcess.exitCode = await prepareCommand(Bun.argv.slice(2));
